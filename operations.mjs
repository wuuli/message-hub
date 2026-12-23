import { createLarkSource } from './sources/lark-cli/index.mjs'
import { connectionCheck } from './sources/lark-bot/index.mjs'
import { inboxWaker } from './wakers/orca-inbox/index.mjs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { configure, InputError, readLocalConfig } from './config.mjs'
import { doctor, verificationSummary } from './doctor.mjs'
import { createLark, findLarkEntry, LarkError } from './lark.mjs'
import { recentUnexpectedErrors } from './log.mjs'
import { findOrcaEntry } from './orca-history.mjs'
import { createOrcaDelivery } from './orca-delivery.mjs'
import { BOT_EVENT_TYPES, USER_EVENT_TYPES } from './routes.mjs'
import { describeSubscription, resolveSubscription } from './subscription-cli.mjs'
import { createSubscriptionOrca, subscriptionProblem } from './subscription-orca.mjs'
import { openState } from './state.mjs'
import { acknowledgeUpdate } from './updates.mjs'
import { markStatus } from './status-reactions.mjs'
import { executeSend, localActor } from './send.mjs'

const isoTime = (time) => new Date(time).toISOString()
const receiptText = ({ requestId, messageId }) =>
  requestId ? `Orca Accepted，requestId ${requestId}${messageId ? `，messageId ${messageId}` : ''}` :
    `Orca 投递回执 ${messageId}`
const loginLabels = {
  local_ready: '本地登录可用', verified: '搜索已验证', invalid: '登录失效',
  permissions: '只读权限不足', transient: '查询失败', setup: '本机 CLI 不可用', identity: '身份不匹配'
}
const countLabels = {
  queued: '待投递', deferred: '限速待合并', processing: '处理中', delivered: '已送达', unconfirmed: '待确认'
}

export function validateRoutes(routes) {
  const invalid = routes.find(({ error }) => error)
  if (invalid) throw new InputError(`${invalid.orca ? 'Orca bot' : 'Webhook'} 配置无效（路由 ${invalid.name}）。${invalid.error}`)
}

export function backgroundStatus() {
  if (process.platform !== 'win32') return { state: '不可用', watchdog: null }
  const powershell = process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const query = String.raw`
    try { $task = Get-ScheduledTask -TaskName $env:FEISHU_BRIDGE_TASK -TaskPath '\' -ErrorAction Stop }
    catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { exit 0 }; exit 4 }
    $watchdog = $task.Triggers | Where-Object {
      $_.Enabled -and $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.StartBoundary -and
      !$_.EndBoundary -and $_.Repetition.Interval -eq 'PT5M' -and !$_.Repetition.Duration
    }
    Write-Output $task.Settings.Priority
    exit ([int]($task.State -eq 'Running') + 2 * [int][bool]$watchdog)
  `
  const { status, stdout } = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', query], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, FEISHU_BRIDGE_TASK: process.env.FEISHU_BRIDGE_TASK || 'FeishuAtMeBridge' }
  })
  if (status === null || status < 0 || status > 3) return { state: '不可用', watchdog: null }
  const priority = /^\d+$/.test(stdout?.trim()) ? Number(stdout.trim()) : null
  return { state: status & 1 ? '运行中' : '未运行', watchdog: Boolean(status & 2), priority }
}

async function status(state, config, signal, print, larkClient) {
  const now = Date.now()
  if (config.botSource) {
    print(`后台任务 ${backgroundStatus().state}，机器人消息连接 ${connectionCheck(state?.get('botConnection'), config.profile, now).next}`)
    const backfill = state?.get('botBackfill')
    if (backfill?.profile === config.profile) {
      const labels = { pending: '等待或执行中', complete: '已完成', failed: '读取不完整，可重复提交同一时间段' }
      print(`手动回补 ${isoTime(backfill.start)} 至 ${isoTime(backfill.end)}，${labels[backfill.status]}`)
    }
    if (config.botSource.docComments) {
      print(`文档评论连接 ${connectionCheck(state?.get('botCommentConnection'), config.profile, now).next}`)
    }
    if (config.botSource.cardActions) {
      print(`卡片回调连接 ${connectionCheck(state?.get('botCardConnection'), config.profile, now).next}`)
    }
  } else {
    const lastRoundAt = state?.get('lastRoundAt')
    print(`后台任务 ${backgroundStatus().state}，最后一轮 ${lastRoundAt ?? '尚无记录'}`)
    const cursor = state?.get('cursor')
    print(`游标 ${cursor == null ? '未设置' : isoTime(cursor)}`)
    const topics = (state?.get('trackedTopics') ?? []).filter(({ expiresAt }) => expiresAt > now)
    print(`监听群聊 ${config.watchChats.length} 个`)
    print(`跟踪话题 ${topics.length} 个`)
    print(`最近 chat_update ${state?.get('lastChatUpdate') ?? '尚无记录'}`)
    print(`最近 thread_update ${state?.get('lastThreadUpdate') ?? '尚无记录'}`)
    const subscriptions = state?.subscriptions.list(now) ?? []
    print(`bot 订阅 ${subscriptions.length} 条`)
    for (const row of subscriptions) print(`  ${describeSubscription(row)}`)
    for (const { bot, problem } of state?.subscriptions.problems() ?? []) {
      print(`  ${bot} ${subscriptionProblem(problem)}`)
    }
  }
  for (const row of state?.resolutionCounts() ?? []) {
    print(`路由 ${row.route}，${row.outcome === 'closed' ? '人工结案' : '已核实送达'} ${row.count} 条。`)
  }
  if (!config.routes.length) print('Webhook 未配置')
  for (const { name, types, chats, excludeChats, error, automationId, orca } of config.routes) {
    const counts = state?.counts(name) ?? {}
    const summary = Object.entries(countLabels).map(([key, label]) => `${label} ${counts[key] ?? 0} 条`)
    const typeLabel = types === null ? '无效' : (types ?? (config.botSource ? BOT_EVENT_TYPES : USER_EVENT_TYPES)).join(', ') || '无'
    const chatLabel = chats === null ? '无效' : chats === undefined ? '不限（0 个筛选群）' : `${chats.length} 个`
    const excludeLabel = excludeChats === null ? '，排除群 无效'
      : excludeChats === undefined ? '' : `，排除群 ${excludeChats.length} 个`
    const lastDelivery = state?.get(`lastDelivery:${name}`) ?? '尚无记录'
    print(`路由 ${name} ${error ? '无效' : '已配置'}，类型 ${typeLabel}，群 ${chatLabel}${excludeLabel}，最近送达 ${lastDelivery}，${summary.join('，')}`)
    const recovery = state?.verificationCounts(name, now) ?? {}
    if (automationId || orca || Object.values(recovery).some(Boolean)) {
      print(`  ${verificationSummary(recovery)}`)
    }
  }
  validateRoutes(config.routes)
  if (config.botSource) return
  const last = state?.get('login')
  if (last) print(`上次检查 ${last.at} ${loginLabels[last.status]}${last.reason ? `。${last.reason}` : ''}`)
  try {
    const lark = larkClient(config, signal)
    const auth = await lark.auth()
    print(`本地飞书登录${auth.canRefresh ? '可续期' : '有效'}`)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof LarkError) {
      print(error.message)
      return 1
    }
    throw error
  }
}

export async function executeOperation(args, { root, signal, print = console.log,
  larkClient = (config, signal) => createLark({ entry: findLarkEntry(config.entry), profile: config.profile, signal, bot: Boolean(config.botSource) }),
  orcaClient = (config, signal) => createSubscriptionOrca({ entry: findOrcaEntry(config.orcaEntry), signal }),
  sendOptions, mcp = false }) {
  const { command } = args
  const stateDirectory = join(root, '.bridge')
  const logPath = join(stateDirectory, 'bridge.log')
  if (command === 'send' || command === 'sends') {
    const result = await executeSend(args, { ...sendOptions, root, signal, larkClient, orcaClient, mcp })
    print(JSON.stringify(result))
    if (command === 'send') {
      const status = result.recall_status ?? result.status
      if (status === 'unknown') return 2
      if (status === 'failed') return 1
    }
    return
  }
  if (command === 'reconcile' || (command === 'status' && args.target)) {
    const state = openState(stateDirectory, command === 'reconcile', false)
    try {
      if (command === 'reconcile') {
        const changed = state.resolveFailure(args.route, args.target, args.outcome, localActor(), args.note, Date.now())
        print(changed ? '已逐条登记对账结果。' : '已有相同对账记录。')
      } else {
        const receipt = state?.orcaReceipt(args.route, args.target)
        if (receipt) { print(receiptText(receipt)); return }
        const row = state?.resolution(args.route, args.target)
        if (!row) { print('没有该消息的对账记录。'); return }
        const note = row.note.replace(/\b(?:om|oc|ou|omt)_[a-zA-Z0-9]+|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '[编号已隐藏]')
        print(`${row.outcome === 'closed' ? '人工结案' : '已核实送达'}，${isoTime(row.at_ms)}，${row.actor}，${note}`)
      }
    } finally { state?.close() }
    return
  }
  if (command === 'doctor') {
    async function readState(read) {
      const state = openState(stateDirectory)
      try { return read(state) } finally { state?.close() }
    }
    const result = await doctor({ root, signal, backgroundStatus,
      readSendAudit: () => readState((state) => state?.sends.unknownCount() ?? 0),
      readBotConnection: (key = 'botConnection') => readState((state) => state?.get(key)),
      readLastRound: () => readState((state) => state?.get('lastRoundAt')),
      readVerification: (route, now) => readState((state) => state?.verificationCounts(route, now)),
      readSubscriptions: (now) => readState((state) => ({
        subscriptions: state?.subscriptions.list(now) ?? [], problems: state?.subscriptions.problems() ?? []
      })),
      readUnexpectedErrors: (now) => recentUnexpectedErrors(logPath, now)
    })
    if (args.json) print(JSON.stringify(result, null, 2))
    else {
      for (const { item, ok, next, severity } of result.checks) {
        print(`${ok ? '✓' : severity === 'warning' ? '⚠' : '✗'} ${item}：${next}`)
      }
      print(result.ok ? '总评：检查通过。' : '总评：请处理标记为 ✗ 或 ⚠ 的项目后复查。')
    }
    return result.ok ? 0 : 1
  }
  if (command === 'find-chat') {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('机器人来源不支持用户群搜索。')
    const lark = larkClient(config, signal)
    const { candidates, hasMore } = await createLarkSource({ lark }).resolve(args.query)
    for (const { id, name, members } of candidates) {
      const label = name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/https?:\/\/\S+/gi, '（链接已隐藏）')
      print(`${id}\t${label}\t${members === null ? '人数不可见' : `${members} 人`}`)
    }
    if (!candidates.length) print('未找到可见的群，请换个群名关键词。')
    if (hasMore) print('还有其他候选，请缩小群名关键词。')
    return
  }
  if (['wake', 'sub', 'unsub', 'subs', 'inbox'].includes(command)) {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('机器人来源不支持轮询订阅。')
    const orca = orcaClient(config, signal)
    const bot = await orca.identify(args.bot)
    const state = openState(stateDirectory, command !== 'subs', false)
    try {
      const store = state?.subscriptions
      if (command === 'wake') {
        const sessionId = await inboxWaker(orca).check({ bot, automationId: args.target })
        store.register(bot.id, bot.name, args.target, sessionId, Date.now())
        print('固定会话自动化已登记。')
      } else if (command === 'sub') {
        if (!store.registered(bot.id)) throw new InputError('请先运行 wake 登记固定会话自动化。')
        const lark = larkClient(config, signal)
        const target = await resolveSubscription(args.target, lark, Date.now())
        const now = Date.now()
        if (args.expiresAt <= now) throw new InputError('订阅到期时间必须晚于当前时间。')
        const id = store.add(bot.id, { ...args, ...target }, now)
        print(`已订阅 #${id}。`)
      } else if (command === 'unsub') {
        if (!store.remove(bot.id, Number(args.target), Date.now())) throw new InputError('未找到该 bot 的有效订阅。')
        print('已退订。')
      } else if (command === 'subs') {
        const rows = store?.list(Date.now(), bot.id) ?? []
        print(rows.map(describeSubscription).join('\n') || '暂无订阅。')
      } else {
        print(JSON.stringify(store.take(bot.id, Date.now()), null, 2))
      }
    } finally {
      state?.close()
    }
    return
  }
  if (command === 'ack-update') {
    acknowledgeUpdate(root)
    print('更新告警已确认。')
    return
  }
  const config = configure(readLocalConfig(root) ?? {})
  if (command === 'test-delivery') {
    const route = config.routes.find(({ name }) => name === args.route)
    if (!route?.orca || route.error) throw new InputError('请选择已配置的 Orca bot 路由。')
    const { post, replay } = createOrcaDelivery({
      entry: findOrcaEntry(config.orcaEntry), target: route.orca, signal, timeout: config.postTimeoutMs
    })
    const state = openState(stateDirectory, true, false)
    const key = `orcaTest:${randomUUID()}`
    let input
    try {
      const at = isoTime(Date.now())
      let result = await post({ type: 'delivery_test' }, [], (prepared) => {
        input = prepared
        state.set(key, { at, route: route.name, status: 'sending' })
      })
      const requestId = result.requestId ?? result.receipt?.requestId
      if (result.requestId) {
        state.set(key, { at, route: route.name, status: 'replaying', requestId })
        result = await replay(input, requestId)
      }
      state.set(key, { at, route: route.name, status: result.ok ? 'accepted' : 'unconfirmed', requestId, receipt: result.receipt })
      if (!result.ok) throw new InputError(result.reason)
      print(receiptText(result.receipt))
    } finally {
      state.close()
    }
    return
  }
  if (command === 'mark') {
    if (!config.botSource) throw new InputError('mark 需要 lark-bot 来源：表情以该实例的机器人身份添加和撤下。')
    if (args.route && !config.routes.some(({ name }) => name === args.route)) throw new InputError('请指定已配置的路由。')
    const { doingReaction: doing, doneReaction: done } = config.botSource
    const result = await markStatus({ lark: larkClient(config, signal), ...args, doing, done, signal })
    const marked = result.messages.filter(({ ok }) => ok).map(({ message_id }) => message_id)
    if (!args.dryRun && marked.length && config.batch.conversationMs && config.routes.length) {
      const state = openState(stateDirectory, true, false)
      try {
        const ambiguous = state.recordMarks(args.action, marked, args.route)
        if (ambiguous.length) {
          result.routeRequired = ambiguous
          result.routeNote = '这些消息匹配多条路由。请带 --route 重试，以便在本地关联追加更新。'
        }
      } finally { state.close() }
    }
    print(JSON.stringify(result, null, 2))
    return result.ok ? 0 : 1
  }
  if (command === 'status') {
    const state = openState(stateDirectory)
    try { return await status(state, config, signal, print, larkClient) } finally { state?.close() }
  }
  if (!['read', 'context'].includes(command)) throw new InputError('未知的本机操作。')
  const lark = larkClient(config, signal)
  const source = createLarkSource({ lark })
  const messages = command === 'read' ? await source.read(args.ids) : await source.context(args.target)
  print(JSON.stringify(messages, null, 2))
}
