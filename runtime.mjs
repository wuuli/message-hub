import { executeOperation, validateRoutes } from './operations.mjs'
import { checkForUpdate, deliveryGate } from './updates.mjs'
import { dataRoot } from './installation.mjs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { configure, InputError, readLocalConfig } from './config.mjs'
import { createLark, findLarkEntry, isChatId, isMessageId, isOpenId, isThreadId, LarkError } from './lark.mjs'
import { createBotSource, heartbeatMs } from './sources/lark-bot/index.mjs'
import { createCommentReader } from './sources/lark-bot/comment-details.mjs'
import { appendLog, appendUnexpectedError, logLine } from './log.mjs'
import { createOrcaHistory, deliveryEvidence, findOrcaEntry } from './orca-history.mjs'
import { orcaSendWaker } from './wakers/orca-send/index.mjs'
import { createDirectWaker } from './wakers/orca-direct/index.mjs'
import { webhookWaker } from './wakers/webhook/index.mjs'
import { EVENT_TYPES, isAutomationId, isRouteName } from './routes.mjs'
import { addChat, parseChat, removeChat, setAutomation, setWebhook } from './setup.mjs'
import { parseSubscriptionArgs, subscriptionUsage } from './subscription-cli.mjs'
import { createSubscriptionOrca, wakeSubscriptions } from './subscription-orca.mjs'
import { runSubscriptionGc } from './subscription-gc.mjs'
import { runDocPollCycle } from './doc-poll.mjs'
import { markUsage, parseMarkArgs } from './status-reactions.mjs'
import { createPollWake, loadChannels, runChannel } from './channels.mjs'
import { parseSendArgs, sendUsage } from './send-cli.mjs'

const isoTime = (time) => new Date(time).toISOString()
import { StateError } from './state.mjs'
let webhookUrls = []

const root = dataRoot()
const stateDirectory = join(root, '.bridge')
const logPath = join(stateDirectory, 'bridge.log')
const expiredLoginInterval = 10 * 60 * 1000
const maxUnexpectedRounds = 5
class PollFailureLimitError extends Error {}
const usage = `用法：
  node cli.mjs --once [--dry-run [--since 时间]] | run | status | doctor [--json]
  node cli.mjs backfill --from 起始时间 --to 结束时间
  node cli.mjs web login | web logout | web reset
  node cli.mjs web bind <群编号或定位链接>
  node cli.mjs set-webhook --from-clipboard [--clear-clipboard] [--automation-id UUID] [--route 名称 [--types 类型,...] [--chats 群编号,...]]
  node cli.mjs set-automation --route 名称 --automation-id UUID
  node cli.mjs test-delivery --route 名称
  node cli.mjs resend-old --route 名称 --rows 行号,... [--dry-run | --hold | --check]
  node cli.mjs reconcile <完整消息编号> --route 名称 (--verified 证据 | --closed 原因)
  node cli.mjs status <完整消息编号> --route 名称
  node cli.mjs add-chat <群编号或定位链接> [--route 名称]
  node cli.mjs remove-chat <群编号或定位链接>
  node cli.mjs find-chat --query <关键词> | find-user --query <关键词> [--json] | find-dm --user <用户编号> [--json]
  node cli.mjs read <消息编号...> | context <群或话题编号> | ack-update${markUsage}${subscriptionUsage}${sendUsage}`
export const operationNames = [
  'wake', 'sub', 'sub-show', 'sub-update', 'sub-pause', 'sub-resume', 'unsub', 'subs', 'gc', 'inbox',
  'doc-poll', 'import-doc-subs', 'export-doc-subs',
  'read', 'context', 'doctor', 'status', 'find-chat', 'find-user', 'find-dm', 'ack-update', 'reconcile'
]

export function readArgs(args) {
  if (args[0] === 'backfill') {
    const parseTime = (value) => {
      const match = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.exec(value)
      const time = Date.parse(value)
      if (!match || !Number.isFinite(time) || time < 0 || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
        throw new InputError('回补需要带时区的 ISO 8601 时间。')
      }
      return time
    }
    if (args.length !== 5 || args[1] !== '--from' || args[3] !== '--to') throw new InputError(usage)
    const start = parseTime(args[2])
    const end = parseTime(args[4])
    if (start >= end || end > Date.now()) throw new InputError('回补起点须早于终点，终点须为当前或以往时间。')
    return { command: 'backfill', start, end }
  }
  if (args.length === 3 && args[0] === 'web' && args[1] === 'bind') {
    return { command: 'web', action: 'bind', chatId: parseChat(args[2]) }
  }
  if (args.length === 2 && args[0] === 'web' && ['login', 'logout', 'reset'].includes(args[1])) {
    return { command: 'web', action: args[1] }
  }
  const send = parseSendArgs(args)
  if (send) return send
  if (args.length === 3 && args[0] === 'test-delivery' && args[1] === '--route' && isRouteName(args[2])) {
    return { command: args[0], route: args[2] }
  }
  if (isMessageId(args[1]) && args[2] === '--route' && isRouteName(args[3])) {
    const [command, target, , route, flag, value] = args
    if (command === 'status' && args.length === 4) return { command, target, route }
    if (command === 'reconcile' && args.length === 6 && ['--verified', '--closed'].includes(flag)) {
      const note = value.trim()
      if (!note || note.length > 512 || /[\p{Cc}\p{Cf}]|:\/\/|(?:Bearer|Basic)\s+\S+|(?:token|secret|password)\s*[:=]|npm_[\w-]{12,}/iu.test(note)) {
        throw new InputError('请提供 1 至 512 字的单行证据或原因，请勿填写链接、凭据或正文。')
      }
      return { command, target, route, outcome: flag.slice(2), note }
    }
  }
  if (args[0] === 'read' && args.length > 1 && args.length <= 51 && args.slice(1).every(isMessageId)) return { command: 'read', ids: args.slice(1) }
  if (args[0] === 'context' && args.length === 2 && (isChatId(args[1]) || isThreadId(args[1]))) return { command: 'context', target: args[1] }
  const subscription = parseSubscriptionArgs(args)
  if (subscription) return subscription
  const mark = parseMarkArgs(args)
  if (mark) return mark
  if (args.length === 1 && ['run', 'status', 'ack-update', 'doctor', '--once', '--help', '-h'].includes(args[0])) {
    return { command: args[0] }
  }
  if (args.length === 2 && args[0] === 'doctor' && args[1] === '--json') {
    return { command: 'doctor', json: true }
  }
  if (args[0] === 'set-webhook') {
    const flags = new Map()
    for (let i = 1; i < args.length; i += 1) {
      const flag = args[i]
      if (flags.has(flag)) throw new InputError(usage)
      if (['--from-clipboard', '--clear-clipboard'].includes(flag)) flags.set(flag, true)
      else if (['--route', '--types', '--chats', '--automation-id'].includes(flag) && args[i + 1] && !args[i + 1].startsWith('--')) {
        flags.set(flag, args[++i])
      } else throw new InputError(usage)
    }
    const route = flags.get('--route')
    const automationId = flags.get('--automation-id')
    const types = flags.get('--types')?.split(',').map((type) => type.trim())
    const chats = flags.get('--chats')?.split(',').map((chat) => chat.trim())
    if (!flags.has('--from-clipboard') || (route !== undefined && !isRouteName(route)) ||
        (automationId !== undefined && !isAutomationId(automationId)) ||
        ((types || chats) && !route) || types?.some((type) => !EVENT_TYPES.includes(type)) ||
        chats?.some((chat) => !isChatId(chat))) throw new InputError(usage)
    return { command: args[0], route, types, chats, automationId, clearClipboard: flags.has('--clear-clipboard') }
  }
  if (args[0] === 'set-automation' && args.length === 5 && args[1] === '--route' &&
      isRouteName(args[2]) && args[3] === '--automation-id' && isAutomationId(args[4])) {
    return { command: args[0], route: args[2], automationId: args[4] }
  }
  if (args[0] === 'resend-old' && [5, 6].includes(args.length) && args[1] === '--route' &&
      isRouteName(args[2]) && args[3] === '--rows' && /^\d+(,\d+){0,49}$/.test(args[4]) &&
      (args.length === 5 || ['--dry-run', '--hold', '--check'].includes(args[5]))) {
    const rows = args[4].split(',').map(Number)
    if (rows.every((row) => Number.isSafeInteger(row) && row > 0) && new Set(rows).size === rows.length) {
      return { command: args[0], route: args[2], rows, mode: args[5] }
    }
  }
  if (args[0] === 'add-chat' || args[0] === 'remove-chat') {
    const route = args[3]
    if (args.length === 2 || (args[0] === 'add-chat' && args.length === 4 && args[2] === '--route' && isRouteName(route))) {
      return { command: args[0], chatId: parseChat(args[1]), route }
    }
  }
  if (args.length === 3 && args[0] === 'find-chat' && args[1] === '--query') {
    const query = args[2].trim()
    if (query && [...query].length <= 64) return { command: args[0], query }
    throw new InputError('请输入 1 至 64 字的群名关键词。')
  }
  if (args[0] === 'find-user') {
    const flags = new Map()
    for (let i = 1; i < args.length; i += 1) {
      const flag = args[i]
      if (flags.has(flag)) throw new InputError(usage)
      if (flag === '--json') flags.set(flag, true)
      else if (flag === '--query' && typeof args[i + 1] === 'string') flags.set(flag, args[++i])
      else throw new InputError(usage)
    }
    const query = flags.get('--query')?.trim() ?? ''
    if (!query || [...query].length > 50) throw new InputError('请输入 1 至 50 字的用户关键词或邮箱。')
    return { command: 'find-user', query, json: flags.has('--json') }
  }
  if (args[0] === 'find-dm') {
    const flags = new Map()
    for (let i = 1; i < args.length; i += 1) {
      const flag = args[i]
      if (flags.has(flag)) throw new InputError(usage)
      if (flag === '--json') flags.set(flag, true)
      else if (flag === '--user' && typeof args[i + 1] === 'string') flags.set(flag, args[++i])
      else throw new InputError(usage)
    }
    const userId = flags.get('--user')
    if (!isOpenId(userId)) throw new InputError('请提供有效的飞书用户编号（ou_...）。')
    return { command: 'find-dm', userId, json: flags.has('--json') }
  }
  if (args.length === 2 && args[0] === 'run' && args[1] === '--scheduled') {
    return { command: 'run', scheduled: true }
  }
  if (args[0] === '--once' && args[1] === '--dry-run') {
    if (args.length === 2) return { command: '--once', dryRun: true }
    if (args.length === 4 && args[2] === '--since') {
      const since = Date.parse(args[3])
      if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(args[3]) &&
          Number.isFinite(since) && since >= 0 && since <= Date.now()) {
        return { command: '--once', dryRun: true, since: Math.floor(since / 1000) * 1000 }
      }
      throw new InputError('--since 需要一个带时区的 ISO 8601 时间，且不能晚于当前时间。')
    }
  }
  throw new InputError(usage)
}

function makeLogger(writable) {
  return (message) => {
    const line = logLine(Date.now(), message)
    if (writable) appendLog(logPath, line)
    console.log(line)
  }
}

function expectedFailure(error) {
  return error instanceof InputError || error instanceof LarkError || error instanceof PollFailureLimitError ||
    error instanceof StateError
}

function logUnexpected(error, consecutive) {
  try { appendUnexpectedError(logPath, error, webhookUrls, consecutive) } catch {
    console.error('无法将意外错误详情写入 .bridge/bridge.log。')
  }
}

function reportFailure(error, signal, report = console.error) {
  let message
  if (signal.aborted) {
    message = '检查器已停止。'
    process.exitCode = 130
  } else {
    const expected = expectedFailure(error)
    if (!expected) logUnexpected(error)
    message = expected ? error.message : '检查器无法读取或更新本地状态。'
    process.exitCode = 1
  }
  try { report(message) } catch { console.error(message) }
}

async function main(argv, signal) {
  const args = readArgs(argv)
  const { command, dryRun, since, scheduled } = args
  if (command === '--help' || command === '-h') {
    console.log(usage)
    return
  }
  if (command === 'web') {
    if (args.action === 'bind') {
      const config = configure(readLocalConfig(root) ?? {})
      if (!config.plugins.some(({ enabled, options }) => enabled && (options.receive || options.send))) {
        throw new InputError('请先启用网页接收或发送。')
      }
      const { bindChat } = await import('./channels/web/index.mjs')
      const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
      console.log(await bindChat(args.chatId, { root, signal, lark }))
      return
    }
    if (args.action === 'login') {
      const config = configure(readLocalConfig(root) ?? {})
      if (!config.plugins.some(({ enabled }) => enabled)) throw new InputError('请先启用内置 web 插件。')
    }
    const { manageAccount } = await import('./channels/web/index.mjs')
    console.log(await manageAccount(args.action, { root, signal }))
    return
  }
  // test-delivery and mark write outside the hub, so they stay CLI-only and are not MCP tools.
  if (['test-delivery', 'mark', 'send', 'sends'].includes(command) || operationNames.includes(command)) {
    process.exitCode = await executeOperation(args, { root, signal }) ?? 0
    return
  }
  const localState = await import('./state.mjs')
  const { lockRunner, lockConfiguration, openState } = localState
  const lockConfig = () => lockConfiguration(stateDirectory)
  if (command === 'backfill') {
    const config = configure(readLocalConfig(root) ?? {})
    validateRoutes(config.routes)
    if (!config.botSource || !config.routes.length) throw new InputError('回补需要 lark-bot 来源和投递路由。')
    const state = openState(stateDirectory, true, false)
    try {
      state.queueBotBackfill(config.profile, args.start, args.end)
      console.log(`已登记回补 ${isoTime(args.start)} 至 ${isoTime(args.end)}，由运行中的机器人执行。用 status 查看结果。`)
    } finally {
      state.close()
    }
    return
  }
  if (command === 'set-webhook') {
    const { message, exitCode } = setWebhook({ root, lockConfig, ...args })
    console.log(message)
    process.exitCode = exitCode
    return
  }
  if (command === 'set-automation') {
    setAutomation({ root, lockConfig, ...args })
    console.log(`路由 ${args.route} 的 Orca 自动化已配置。`)
    return
  }
  if (command === 'resend-old') {
    const { createChecker, createWebhook, legacyReplayInfo } = await import('./bridge.mjs')
    const config = configure(readLocalConfig(root) ?? {})
    webhookUrls = config.routes.map(({ webhookUrl }) => webhookUrl).filter(Boolean)
    const selected = config.routes.find(({ name }) => name === args.route)
    if (!selected?.automationId || selected.error) throw new InputError('请先为目标路由设置 Orca 自动化 ID。')
    const { mode } = args
    const writable = mode !== '--dry-run' && mode !== '--check'
    const state = openState(stateDirectory, writable)
    if (!state) throw new StateError('缺少本地投递状态。')
    try {
      const rows = state.selectLegacyReplay(selected.name, args.rows)
      const info = legacyReplayInfo(rows)
      if (mode === '--dry-run') {
        const { count, event_types, first_time, last_time } = info.payload
        console.log(JSON.stringify({ count, event_types, first_time, last_time }))
        return
      }
      if (mode === '--check') {
        const readHistory = createOrcaHistory({ entry: findOrcaEntry(config.orcaEntry), signal, log: console.log })
        const history = await readHistory(selected.automationId, info.from)
        const events = rows.map(({ event }) => event)
        const evidence = deliveryEvidence(history, { events, from: info.from })
        console.log(JSON.stringify({ evidence, matched: history && events.filter(({ message_id }) => history.received.has(message_id)).length,
          oldestAt: Number.isFinite(history?.oldestAt) ? isoTime(history.oldestAt) : null }))
        if (evidence !== 'absent') process.exitCode = 2
        return
      }
      const id = state.holdReplay(selected.name, { ...info, automationId: selected.automationId }, rows)
      if (mode === '--hold') {
        console.log(`已保留 ${rows.length} 条消息用于一次合并补投。`)
        return
      }
      const log = makeLogger(true)
      const route = {
        ...selected, post: createWebhook(selected.webhookUrl, signal, fetch, Date.now, config.postTimeoutMs)
      }
      const checker = createChecker({ state, routes: [route], signal, log, watchChats: config.watchChats,
        topicLimit: config.topicLimit, readHistory: createOrcaHistory({ entry: findOrcaEntry(config.orcaEntry), signal, log })
      })
      const result = await checker.replayHeld(route, state.heldBatch(id))
      const labels = {
        delivered: '已送达', pending: '待核实', failed: '失败', received: '已在 Orca 找到',
        partial: '只找到部分消息', uncovered: '运行记录未覆盖完整投递时间', unavailable: '运行记录不可用',
        waiting: '仍在等待核实窗口', deferred: '本小时投递配额已用完'
      }
      console.log(`合并补投${labels[result]}。`)
      if (result !== 'delivered') process.exitCode = 2
    } finally {
      state.close()
    }
    return
  }
  if (command === 'remove-chat') {
    removeChat({ root, lockConfig, ...args })
    console.log('监听群已移除。')
    return
  }
  if (command === 'add-chat') {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('请在机器人来源的 allowedChats 中配置群聊。')
    const lark = createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal })
    await addChat({ root, lockConfig, lark, ...args })
    console.log('监听群已添加。')
    return
  }
  const runnerLock = command === 'run' ? lockRunner(stateDirectory) : null
  let state
  let checker
  let writable
  try {
    const config = configure(readLocalConfig(root) ?? {})
    webhookUrls = config.routes.map(({ webhookUrl }) => webhookUrl).filter(Boolean)
    validateRoutes(config.routes)
    if (config.botSource && (command !== 'run' || !config.routes.length)) {
      throw new InputError('机器人来源需要配置投递路由并使用 run，无法单次轮询。')
    }
    console.log(`Webhook ${config.routes.some(({ webhookUrl }) => webhookUrl) ? '已配置' : '未配置'}`)
    if (config.routes.some(({ orca }) => orca)) console.log('Orca bot 路由已配置。')
    if (scheduled && !config.routes.length) throw new InputError('后台任务需要配置投递路由。')
    writable = !dryRun && config.routes.length > 0
    if (!writable && command !== 'status' && !dryRun) console.log('本次仅预览。')
    state = openState(stateDirectory, writable, writable && !runnerLock)
    const log = makeLogger(writable)
    if (scheduled) log('后台任务已启动。')
    const runtime = new AbortController()
    const runSignal = AbortSignal.any([signal, runtime.signal])
    const entry = findLarkEntry(config.entry)
    const lark = createLark({ entry, profile: config.profile, signal: runSignal, log, bot: Boolean(config.botSource) })
    const source = config.botSource && createBotSource({ entry, config: config.botSource, lark, state, signal: runSignal, log })
    if (source) await source.init()
    else if (state?.get('identity')?.type === 'lark-bot') throw new InputError('此数据目录属于机器人来源。')
    const { createChecker, createRouteWaiter, createSleepWatcher, createWebhook } = await import('./bridge.mjs')
    const readDocComment = config.botSource?.docComments ? createCommentReader(lark) : null
    const readComment = readDocComment && ((event, readSignal) => readDocComment(event, state.get('identity')?.ownerId, readSignal))
    const readHistory = createOrcaHistory({ entry: findOrcaEntry(config.orcaEntry), signal: runSignal, log })
    const routes = writable ? config.routes.map(({ webhookUrl, ...route }) => {
      if (!route.orca) return { ...route, waker: webhookWaker(createWebhook(webhookUrl, runSignal, fetch, Date.now, config.postTimeoutMs), readHistory) }
      const waker = orcaSendWaker({
        entry: findOrcaEntry(config.orcaEntry), target: route.orca, readMessages: lark.readDeliveryMessages, readComment,
        signal: runSignal, timeout: config.postTimeoutMs, log,
        ...(route.orca.inbox && { readChat: lark.chatInfo }),
        ...(route.orca.perConversation && { readChat: lark.chatInfo, conversations: {
          get: (key) => state.orcaConversationChat(route.name, key),
          set: (key, chatId, expected) => state.setOrcaConversationChat(route.name, key, chatId, expected, Date.now())
        } })
      })
      return { ...route, waker }
    }) : []
    let observeMention
    let observeChatActivity
    const deliverWaiters = new Map()
    const verifyWaiters = new Map()
    checker = createChecker({
      lark, source, state, routes, signal: runSignal, log, since, pageLimit: command === '--once' ? 3 : 1,
      onMention(chatId, time) {
        try { observeMention?.(chatId, time) } catch { log('网页漏推统计暂不可用。') }
      },
      onChatActivity(chatId) {
        try { observeChatActivity?.(chatId) } catch {}
      },
      onDeliveryReady: (name) => deliverWaiters.get(name)?.wake(),
      onVerifyReady: (name) => verifyWaiters.get(name)?.wake(),
      watchLogin: command === 'run', watchChats: config.watchChats, topicLimit: config.topicLimit,
      batch: config.batch, backgroundDelivery: command === 'run', postTimeoutMs: config.postTimeoutMs,
      readHistory
    })
    const subscriptionOrca = writable && !source && createSubscriptionOrca({ entry: findOrcaEntry(config.orcaEntry), signal: runSignal })
    checker.start()
    if (command === '--once') {
      const result = await checker.poll()
      while (Number.isFinite(checker.nextDeliveryAt())) {
        await sleep(Math.max(0, checker.nextDeliveryAt() - Date.now()), undefined, { signal: runSignal })
        result.failures += await checker.flush()
      }
      await Promise.all(routes.map(checker.verify))
      while (Number.isFinite(checker.nextDeliveryAt())) {
        await sleep(Math.max(0, checker.nextDeliveryAt() - Date.now()), undefined, { signal: runSignal })
        result.failures += await checker.flush()
      }
      if (writable) {
        const delay = state.subscriptions.nextInitialWake() - Date.now()
        if (delay > 0 && delay <= 1000) await sleep(delay, undefined, { signal: runSignal })
        await wakeSubscriptions(state.subscriptions, subscriptionOrca)
      }
      if (writable) state.set('lastRoundAt', isoTime(Date.now()))
      if (!result.complete) log('可用 run 继续读取分页。')
      if (!result.complete || result.failures) process.exitCode = 1
      return
    }
    const gate = deliveryGate()
    const { active, checks } = await loadChannels(writable ? config.plugins : [])
    for (const check of checks) if (!check.ok) log(check.next)
    const wakePoll = createPollWake(runSignal)
    const notify = (payload) => gate.deliver(() => checker.notify(payload))
    const onResume = (overshoot) => checker.onSystemResume(overshoot)
    const pollWaiter = createSleepWatcher({ onResume })
    for (const { name } of routes) {
      deliverWaiters.set(name, createRouteWaiter(runSignal, { onResume }))
      verifyWaiters.set(name, createRouteWaiter(runSignal, { onResume }))
    }
    let switched = false
    async function poll() {
      const intervalMs = source ? heartbeatMs : config.intervalSeconds * 1000
      let consecutive = 0
      let pruneAt = 0
      while (!runSignal.aborted) {
        const started = Date.now()
        if (writable && !source && started >= pruneAt) {
          state.sends.prune(started)
          pruneAt = started + 3_600_000
        }
        let loginExpired = false
        try {
          if (source) source.heartbeat()
          else loginExpired = Boolean((await checker.poll()).loginExpired)
          consecutive = 0
        } catch (error) {
          runSignal.throwIfAborted()
          if (error instanceof LarkError && (error.kind === 'transient' || (error.kind === 'invalid' && error.outcome !== 'identity' && error.outcome !== 'setup'))) {
            log(error.message)
            consecutive = 0
          } else {
            if (expectedFailure(error) ||
                (typeof error?.code === 'string' && error.code.startsWith('ERR_SQLITE_'))) throw error
            consecutive += 1
            logUnexpected(error, consecutive)
            if (consecutive >= maxUnexpectedRounds) {
              throw new PollFailureLimitError(`轮询连续 ${maxUnexpectedRounds} 轮遇到意外错误，检查器已退出。`)
            }
          }
        }
        if (!source && consecutive === 0 && writable && !runSignal.aborted) state.set('lastRoundAt', isoTime(Date.now()))
        if (config.update.enabled && await checkForUpdate({ root, settings: config.update, gate, signal: runSignal, log })) {
          switched = true
          runtime.abort()
          return
        }
        const interval = loginExpired ? expiredLoginInterval : intervalMs
        if (active.length) await wakePoll.wait(started, interval, loginExpired)
        else await pollWaiter.wait(Math.max(0, started + interval - Date.now()), runSignal)
      }
    }
    async function deliver(route) {
      const waiter = deliverWaiters.get(route.name)
      while (!runSignal.aborted) {
        const delay = checker.nextDeliveryAt([route]) - Date.now()
        if (delay <= 0 && !gate.paused) await gate.deliver(() => checker.flush([route]))
        else await waiter.wait(gate.paused ? 1000 : Math.min(1000, delay))
      }
    }
    async function verify(route) {
      const waiter = verifyWaiters.get(route.name)
      while (!runSignal.aborted) {
        await gate.deliver(() => checker.verify(route))
        await waiter.wait(1000)
      }
    }
    async function wake() {
      while (!runSignal.aborted) {
        await gate.deliver(() => wakeSubscriptions(state.subscriptions, subscriptionOrca))
        await sleep(1000, undefined, { signal: runSignal })
      }
    }
    async function gcLoop() {
      const intervalMs = config.subscriptionGc.intervalHours * 3_600_000
      while (!runSignal.aborted) {
        const now = Date.now()
        const lastIso = state.get('lastSubscriptionGcAt')
        const lastMs = typeof lastIso === 'string' && Number.isFinite(Date.parse(lastIso)) ? Date.parse(lastIso) : 0
        const remaining = lastMs + intervalMs - now
        if (remaining > 0) {
          await sleep(Math.min(remaining, 60_000), undefined, { signal: runSignal })
          continue
        }
        await gate.deliver(async () => {
          try {
            await runSubscriptionGc({
              state,
              orca: subscriptionOrca,
              settings: config.subscriptionGc,
              now: Date.now(),
              dryRun: false,
              actor: 'daemon',
              log
            })
          } catch (error) {
            runSignal.throwIfAborted()
            logUnexpected(error, 0)
          }
        })
        await sleep(60_000, undefined, { signal: runSignal })
      }
    }
    async function docPoll() {
      const docIntervalMs = config.docPoll.intervalSeconds * 1000
      const directWaker = createDirectWaker({ entry: findOrcaEntry(config.orcaEntry), signal: runSignal })
      while (!runSignal.aborted) {
        const started = Date.now()
        let authExpired = false
        await gate.deliver(async () => {
          try {
            const report = await runDocPollCycle({
              state,
              lark,
              directWaker,
              config,
              signal: runSignal,
              dryRun: false,
              manual: false,
              actor: 'daemon',
              log,
              onAuthExpired: (checked, detail) => checker.reportLoginExpired(checked, detail)
            })
            authExpired = Boolean(report.authFailure)
          } catch (error) {
            runSignal.throwIfAborted()
            logUnexpected(error, 0)
          }
        })
        const waitMs = authExpired ? expiredLoginInterval : Math.max(0, started + docIntervalMs - Date.now())
        await sleep(waitMs, undefined, { signal: runSignal })
      }
    }
    const loops = [poll(), ...active.map((entry) => runChannel(entry, {
      root, signal: runSignal, state, lark, log, hint: wakePoll.hint, notify, watchChats: config.watchChats,
      observeMentions(listener) { observeMention = listener },
      observeChatActivity(listener) { observeChatActivity = listener }
    })), ...routes.map(deliver), ...routes.filter(({ automationId, orca }) => automationId || orca).map(verify),
      ...(checker.listen ? [checker.listen()] : writable
        ? [
            wake(),
            ...(config.subscriptionGc.enabled ? [gcLoop()] : []),
            ...(config.docPoll.enabled ? [docPoll()] : [])
          ]
        : [])]
    try {
      await Promise.all(loops)
      if (switched) return 'reload'
    } catch (error) {
      if (!switched) throw error
      return 'reload'
    } finally {
      runtime.abort()
      await Promise.allSettled(loops)
    }
  } catch (error) {
    if (scheduled || (writable && state)) reportFailure(error, signal, makeLogger(true))
    else throw error
  } finally {
    try {
      checker?.close()
      state?.close()
    } finally {
      runnerLock?.close()
    }
  }
}

export async function runCli(argv, signal) {
  try { return await main(argv, signal) } catch (error) { reportFailure(error, signal) }
}
