import { createLarkSource } from './sources/lark-cli/index.mjs'
import { connectionCheck } from './sources/lark-bot/index.mjs'
import { buildDocBaseline } from './sources/lark-cli/doc-comments.mjs'
import { inboxWaker } from './wakers/orca-inbox/index.mjs'
import { createDirectWaker } from './wakers/orca-direct/index.mjs'
import { runDocPollCycle } from './doc-poll.mjs'
import { exportDocSubs, importDocSubs } from './doc-migration.mjs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { configure, InputError, readLocalConfig } from './config.mjs'
import { doctor, verificationSummary } from './doctor.mjs'
import { createLark, findLarkEntry, LarkError } from './lark.mjs'
import { recentUnexpectedErrors } from './log.mjs'
import { findOrcaEntry } from './orca-history.mjs'
import { createOrcaDelivery } from './orca-delivery.mjs'
import { BOT_EVENT_TYPES, isAutomationId, USER_EVENT_TYPES } from './routes.mjs'
import {
  canonicalizeDocFilter, isDocInput, isDocToken, mergeDocFilter, parseDocInput
} from './sources/lark-cli/targets.mjs'
import { describeSubscription, resolveSubscription, resolveSubscriptionTypes } from './subscription-cli.mjs'
import { createSubscriptionOrca, subscriptionProblem } from './subscription-orca.mjs'
import { defaultExpiresAt, formatSchemaV1Item } from './subscriptions.mjs'
import { runSubscriptionGc } from './subscription-gc.mjs'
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
    const subscriptions = state?.subscriptions.query({ now, status: 'active' }) ?? []
    print(`bot 订阅 ${subscriptions.length} 条`)
    for (const row of subscriptions) print(`  ${describeSubscription(row, now)}`)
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
  directWakerClient = (config, signal) => createDirectWaker({ entry: findOrcaEntry(config.orcaEntry), signal }),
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
      readSubscriptions: (now, opts) => readState((state) => {
        if (!state) return { subscriptions: [], problems: [], summary: null, lastDocPollAt: null, gcLastRunAt: null }
        const gcLastRunAt = state.get('lastSubscriptionGcAt') ?? null
        const lastDocPollAt = state.get('lastDocPollAt') ?? null
        const silentWarnDays = opts?.silentWarnDays ?? 30
        return {
          subscriptions: state.subscriptions.query({ now, status: 'active' }),
          problems: state.subscriptions.problems(),
          summary: state.subscriptions.summary(now, { silentWarnDays, gcLastRunAt }),
          lastDocPollAt,
          gcLastRunAt
        }
      }),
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
  if (command === 'find-user') {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('机器人来源不支持用户搜索。')
    const lark = larkClient(config, signal)
    const { users, hasMore } = await lark.findUsers(args.query)
    if (args.json) {
      print(JSON.stringify({ users, hasMore }, null, 2))
      return
    }
    const clean = (value) => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/https?:\/\/\S+/gi, '（链接已隐藏）')
    for (const user of users) {
      const dm = user.p2pChatId ? `已有私聊 ${user.p2pChatId}` : '暂无私聊'
      print(`${user.openId}\t${clean(user.name) || '（无名称）'}\t${user.department ? clean(user.department) : '部门未知'}\t${user.email ? clean(user.email) : '邮箱不可见'}\t${dm}`)
    }
    if (!users.length) print('未找到匹配的用户，请换个关键词。')
    if (hasMore) print('还有其他候选，请缩小关键词。')
    return
  }
  if (command === 'find-dm') {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('机器人来源不支持私聊定位。')
    const lark = larkClient(config, signal)
    const result = await lark.findDirectChat(args.userId)
    if (args.json) {
      print(JSON.stringify(result, null, 2))
      return
    }
    const clean = (value) => String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/https?:\/\/\S+/gi, '（链接已隐藏）')
    if (result.user) {
      print(`用户：${clean(result.user.name) || '（无名称）'}（${result.user.openId}）${result.user.department ? `，${clean(result.user.department)}` : ''}${result.user.email ? `，${clean(result.user.email)}` : ''}`)
    } else {
      print(`用户：${args.userId}（未在通讯录查到详情）`)
    }
    if (result.exists) {
      print(`私聊编号：${result.chatId}（${result.hasHistory ? `已有历史消息，最近 ${result.lastMessageAt ?? '时间未知'}` : '空私聊，暂无历史消息'}）`)
    } else {
      print(`私聊编号：尚未创建（可直接通过 send --to-user ${args.userId} 发起首次私聊）`)
    }
    return
  }
  if (['wake', 'sub', 'sub-show', 'sub-update', 'sub-pause', 'sub-resume', 'unsub', 'subs', 'gc', 'inbox',
    'doc-poll', 'import-doc-subs', 'export-doc-subs'].includes(command)) {
    const config = configure(readLocalConfig(root) ?? {})
    if (config.botSource) throw new InputError('机器人来源不支持轮询订阅。')
    const actor = mcp ? 'mcp' : 'cli'
    const extractBotUuid = (selector) => {
      if (typeof selector !== 'string') return null
      const trimmed = selector.trim()
      const stripped = trimmed.startsWith('bot:') ? trimmed.slice(4) : trimmed
      return isAutomationId(stripped) ? stripped.toLowerCase() : null
    }
    const extractOfflineDocToken = (raw) => {
      if (!raw) return null
      const trimmed = raw.trim()
      if (isDocToken(trimmed)) return trimmed
      const parsed = parseDocInput(trimmed)
      return parsed.docToken ?? parsed.wikiToken
    }

    if (command === 'subs') {
      let botId = null
      if (!args.allBots) {
        botId = extractBotUuid(args.bot)
        if (!botId) {
          const bot = await orcaClient(config, signal).identify(args.bot)
          botId = bot.id
        }
      }
      const docToken = extractOfflineDocToken(args.doc)
      const state = openState(stateDirectory, false, false)
      try {
        const now = Date.now()
        const filter = {
          botId,
          kind: args.kind,
          status: args.status,
          docToken,
          itemNumber: args.item,
          silentWarnDays: config.subscriptionGc.silentWarnDays
        }
        if (args.json) {
          const payload = state?.subscriptions
            ? state.subscriptions.snapshotPayload(now, filter)
            : { schemaVersion: 1, source: 'message-hub', generatedAt: new Date(now).toISOString(), subscriptions: [] }
          print(JSON.stringify(payload, null, 2))
        } else {
          const rows = state?.subscriptions?.query({ now, ...filter }) ?? []
          print(rows.map((row) => describeSubscription(row, now)).join('\n') || '暂无订阅。')
        }
      } finally {
        state?.close()
      }
      return
    }

    if (command === 'sub-show') {
      let botId = null
      if (!args.allBots) {
        botId = extractBotUuid(args.bot)
        if (!botId) {
          const bot = await orcaClient(config, signal).identify(args.bot)
          botId = bot.id
        }
      }
      const state = openState(stateDirectory, false, false)
      try {
        const now = Date.now()
        const row = state?.subscriptions?.findByIdOrLegacy(args.target, botId)
        if (!row) throw new InputError('未找到对应的订阅。')
        if (args.json) {
          const base = formatSchemaV1Item(row, now, { silentWarnDays: config.subscriptionGc.silentWarnDays })
          const detail = {
            ...base,
            types: row.types,
            note: row.note,
            ...(row.kind === 'doc' ? {
              sheetId: row.sheet_id ?? null,
              docFilter: row.filter_json ? canonicalizeDocFilter(JSON.parse(row.filter_json)) : {},
              includeFields: row.include_fields_json ? JSON.parse(row.include_fields_json) : null
            } : {}),
            itemClosedSince: row.item_closed_since != null ? new Date(row.item_closed_since).toISOString() : null,
            consecutiveDocErrors: row.consecutive_doc_errors ?? 0,
            consecutiveDeliveryErrors: row.consecutive_delivery_errors ?? 0,
            lastErrorKind: row.last_error_kind ?? null
          }
          print(JSON.stringify(detail, null, 2))
        } else {
          print(describeSubscription(row, now))
        }
      } finally {
        state?.close()
      }
      return
    }

    if (command === 'gc') {
      const settings = {
        ...config.subscriptionGc,
        ...(args.purgeDays != null ? { purgeAfterDays: args.purgeDays } : {}),
        ...(args.silentDays != null ? { silentWarnDays: args.silentDays } : {})
      }
      const state = openState(stateDirectory, !args.dryRun, false)
      let orca = null
      try { orca = orcaClient(config, signal) } catch { orca = null }
      try {
        const now = Date.now()
        const report = state
          ? await runSubscriptionGc({ state, orca, settings, now, dryRun: Boolean(args.dryRun), actor })
          : {
              dryRun: Boolean(args.dryRun),
              at: new Date(now).toISOString(),
              expired: [],
              itemClosedMarked: [],
              itemReopenedCleared: [],
              retiredItemClosed: [],
              retiredTargetGone: [],
              purged: [],
              inboxPurgedCount: 0,
              auditPurgedCount: 0,
              expiring48h: [],
              silent30d: []
            }
        if (args.json) {
          print(JSON.stringify(report, null, 2))
        } else {
          const prefix = report.dryRun ? '[演练] ' : ''
          print(`${prefix}订阅巡检完成：到期 ${report.expired.length}，事项完结退订 ${report.retiredItemClosed.length}，` +
            `目标失效熔断 ${report.retiredTargetGone.length}，归档清理 ${report.purged.length}，` +
            `48h 内临期 ${report.expiring48h.length}，${settings.silentWarnDays} 天无活动 ${report.silent30d.length}。`)
        }
      } finally {
        state?.close()
      }
      return
    }

    if (command === 'doc-poll') {
      const state = openState(stateDirectory, !args.dryRun, false)
      try {
        if (!state) {
          const empty = {
            ok: true,
            checkedAt: isoTime(Date.now()),
            dryRun: Boolean(args.dryRun),
            totalActiveDocSubs: 0,
            polledCount: 0,
            authFailure: null,
            results: []
          }
          if (args.json) print(JSON.stringify(empty, null, 2))
          else print('文档轮询完成：暂无有效文档订阅。')
          return 0
        }
        const lark = larkClient(config, signal)
        const directWaker = args.dryRun ? null : directWakerClient(config, signal)
        const report = await runDocPollCycle({
          state,
          lark,
          directWaker,
          config,
          signal,
          subSelector: args.subId ?? null,
          dryRun: Boolean(args.dryRun),
          manual: true,
          actor
        })
        if (args.json) {
          print(JSON.stringify(report, null, 2))
        } else {
          const mode = args.dryRun ? '（演练）' : ''
          const delivered = report.results.filter(({ status: st }) => st === 'delivered').length
          const dryMatched = report.results.filter(({ status: st }) => st === 'dry_run_match').length
          const failed = report.results.filter(({ status: st }) => st === 'delivery_failed' || st === 'read_error').length
          if (report.authFailure) {
            print(`文档轮询${mode}因飞书鉴权异常中止：${report.authFailure.error}`)
          } else {
            print(`文档轮询${mode}完成：共检查 ${report.polledCount} 条，${args.dryRun ? `命中 ${dryMatched}` : `投递 ${delivered}`}，失败 ${failed}。`)
          }
        }
        return report.authFailure ? 2 : 0
      } finally {
        state?.close()
      }
    }

    if (command === 'import-doc-subs') {
      const state = openState(stateDirectory, !args.dryRun, false)
      try {
        let orca = null
        try { orca = orcaClient(config, signal) } catch { orca = null }
        const report = await importDocSubs({
          store: state?.subscriptions ?? null,
          fromDir: args.from,
          orca,
          includeInactive: Boolean(args.includeInactive),
          syncCursors: Boolean(args.syncCursors),
          dryRun: Boolean(args.dryRun),
          now: Date.now(),
          actor: mcp ? 'mcp' : 'import',
          silentWarnDays: config.subscriptionGc.silentWarnDays
        })
        if (args.json) {
          print(JSON.stringify(report, null, 2))
        } else {
          const mode = args.dryRun ? '（演练）' : ''
          print(`文档订阅导入${mode}完成：扫描 ${report.scanned}，符合 ${report.eligible}，新增 ${report.inserted}，同步 ${report.synced}，跳过 ${report.skippedExisting}，非活跃跳过 ${report.skippedInactive}，错误 ${report.errors}。`)
        }
        return report.ok ? 0 : 1
      } finally {
        state?.close()
      }
    }

    if (command === 'export-doc-subs') {
      const state = openState(stateDirectory, false, false)
      try {
        const report = exportDocSubs({
          store: state?.subscriptions ?? null,
          toDir: args.to,
          includeInactive: Boolean(args.includeInactive),
          dryRun: Boolean(args.dryRun)
        })
        if (args.json) {
          print(JSON.stringify(report, null, 2))
        } else {
          const mode = args.dryRun ? '（演练）' : ''
          print(`文档订阅导出${mode}完成：共导出 ${report.exported} 条至 ${report.toDir}。`)
        }
        return 0
      } finally {
        state?.close()
      }
    }

    if (command === 'sub') {
      const looksDoc = Boolean(args.isDocFlag || isDocInput(args.target, args.docType))
      const botUuid = extractBotUuid(args.bot)
      const bot = looksDoc && args.deliveryOn && botUuid
        ? { id: botUuid, name: null }
        : await orcaClient(config, signal).identify(args.bot)
      const state = openState(stateDirectory, true, false)
      try {
        const store = state.subscriptions
        if (!looksDoc && !store.registered(bot.id)) throw new InputError('请先运行 wake 登记固定会话自动化。')
        let lark = null
        if (!looksDoc) lark = larkClient(config, signal)
        else { try { lark = larkClient(config, signal) } catch { lark = null } }
        const target = await resolveSubscription(args.target, lark, Date.now(), {
          docType: args.docType,
          docTitle: args.docTitle,
          sheetId: args.sheetId
        })
        if (target.kind !== 'doc') {
          if (!store.registered(bot.id)) throw new InputError('请先运行 wake 登记固定会话自动化。')
          if (args.docFilter || args.docType || args.docTitle || args.sheetId || args.noBaseline || args.includeFields) {
            throw new InputError('文档过滤参数仅适用于云文档订阅。')
          }
          if (args.deliveryOn || args.deliveryChat || args.extraNote || args.notifyType) {
            throw new InputError('--on、--chat、--notify-type、--extra-note 仅适用于直达投递（云文档）订阅。')
          }
        }
        const now = Date.now()
        const expiresAt = args.untilMode === 'default'
          ? defaultExpiresAt(now, config.subscriptionGc.defaultTtlDays)
          : args.untilMode === 'none'
            ? null
            : args.expiresAt
        if (expiresAt !== null && !(expiresAt > now)) throw new InputError('订阅到期时间必须晚于当前时间。')
        const docFilter = target.kind === 'doc'
          ? canonicalizeDocFilter({
              excludeAiMarkedReplies: true,
              ...(args.docFilter ?? {}),
              ...(args.noBaseline ? { noBaseline: true } : {})
            })
          : null
        const types = resolveSubscriptionTypes(target.kind, args.types, docFilter ?? {})
        let doc = target.kind === 'doc'
          ? { ...target.doc, filter: docFilter ?? {}, includeFields: args.includeFields ?? null }
          : null
        let lastCheckedAt = null
        if (target.kind === 'doc' && !args.noBaseline) {
          if (lark && typeof lark.run === 'function') {
            try {
              const runLark = (cmdArgs, opts = {}) =>
                lark.run(opts.operation ?? 'doc.baseline', cmdArgs, { signal: opts.signal ?? signal, timeoutMs: opts.timeoutMs })
              const baseline = await buildDocBaseline({ docState: doc }, { runLark, nowMs: now, signal })
              doc = {
                ...doc,
                seenCommentIds: baseline.seenCommentIds ?? [],
                seenReplyIds: baseline.seenReplyIds ?? [],
                replyEditSnapshot: baseline.replyEditSnapshot ?? null,
                docSnapshot: baseline.docSnapshot ?? null,
                shareSnapshot: baseline.shareSnapshot ?? null,
                bodyRevisionState: baseline.bodyRevisionState ?? null,
                reactionSnapshot: baseline.reactionSnapshot ?? null,
                cellSnapshot: baseline.cellSnapshot ?? null
              }
              lastCheckedAt = now
            } catch {
              doc = { ...doc, filter: { ...(doc.filter ?? {}), baselinePending: true } }
            }
          } else {
            doc = { ...doc, filter: { ...(doc.filter ?? {}), baselinePending: true } }
          }
        }
        const id = store.add(bot.id, {
          ...target,
          botName: bot.name,
          types,
          expiresAt,
          note: args.note,
          deliveryMode: target.kind === 'doc' ? 'direct_handoff' : 'inbox_wake',
          deliveryOn: args.deliveryOn ?? null,
          deliveryChat: target.kind === 'doc'
            ? (args.deliveryChat !== undefined ? args.deliveryChat : (args.deliveryItem != null ? null : 'home'))
            : null,
          deliveryItem: args.deliveryItem ?? null,
          notifyType: args.notifyType ?? 'handoff',
          extraNote: args.extraNote ?? null,
          lastCheckedAt,
          doc
        }, now, { actor })
        if (args.json) {
          const row = store.findByIdOrLegacy(id)
          print(JSON.stringify(formatSchemaV1Item(row, now, { silentWarnDays: config.subscriptionGc.silentWarnDays }), null, 2))
        } else {
          print(`已订阅 #${id}。`)
        }
      } finally {
        state?.close()
      }
      return
    }

    if (command === 'sub-update' || command === 'sub-pause' || command === 'sub-resume' || command === 'unsub') {
      const botId = extractBotUuid(args.bot) ?? (await orcaClient(config, signal).identify(args.bot)).id
      const state = openState(stateDirectory, true, false)
      try {
        const store = state.subscriptions
        const now = Date.now()
        if (command === 'sub-update') {
          const current = store.findByIdOrLegacy(args.target, botId)
          if (!current) throw new InputError('未找到该 bot 的对应订阅。')
          if (current.kind !== 'doc' && (args.docTitle !== undefined || args.sheetId !== undefined ||
              args.includeFields !== undefined || args.docFilter !== undefined)) {
            throw new InputError('文档过滤参数仅适用于云文档订阅。')
          }
          let types = args.types !== undefined ? resolveSubscriptionTypes(current.kind, args.types) : undefined
          if (types === undefined && current.kind === 'doc' && args.docFilter !== undefined) {
            const watchKeys = ['watchBodyEdits', 'watchBodyRevisions', 'watchShares', 'watchReactions', 'watchCells']
            if (watchKeys.some((key) => Object.hasOwn(args.docFilter, key))) {
              const existingFilter = current.filter_json ? JSON.parse(current.filter_json) : {}
              const mergedFilter = mergeDocFilter(existingFilter, args.docFilter)
              const nextSet = new Set(Array.isArray(current.types) && current.types.length
                ? current.types
                : ['doc_comment', 'doc_reply'])
              if (mergedFilter.watchBodyEdits || mergedFilter.watchBodyRevisions) nextSet.add('doc_body')
              else nextSet.delete('doc_body')
              if (mergedFilter.watchShares) nextSet.add('doc_share')
              else nextSet.delete('doc_share')
              if (mergedFilter.watchReactions) nextSet.add('doc_reaction')
              else nextSet.delete('doc_reaction')
              if (mergedFilter.watchCells) nextSet.add('doc_cell')
              else nextSet.delete('doc_cell')
              types = nextSet.size ? [...nextSet] : ['doc_comment', 'doc_reply']
            }
          }
          const hasExpiresAt = args.untilMode !== 'keep'
          const updated = store.update(botId, args.target, {
            hasExpiresAt,
            expiresAt: hasExpiresAt ? args.expiresAt : undefined,
            touch: args.touch,
            note: args.note,
            types,
            deliveryItem: args.deliveryItem,
            clearItem: args.clearItem,
            deliveryChat: args.deliveryChat,
            deliveryOn: args.deliveryOn,
            clearOn: args.clearOn,
            notifyType: args.notifyType,
            extraNote: args.extraNote,
            docTitle: args.docTitle,
            sheetId: args.sheetId,
            filterPatch: args.docFilter,
            includeFields: args.includeFields
          }, now, { actor })
          if (args.json) {
            print(JSON.stringify(formatSchemaV1Item(updated, now, { silentWarnDays: config.subscriptionGc.silentWarnDays }), null, 2))
          } else {
            print(`已更新订阅 #${updated.id}。`)
          }
        } else if (command === 'sub-pause') {
          const { changed, subscription } = store.pause(botId, args.target, now, { actor })
          if (args.json) {
            print(JSON.stringify(formatSchemaV1Item(subscription, now, { silentWarnDays: config.subscriptionGc.silentWarnDays }), null, 2))
          } else {
            print(changed ? `已暂停订阅 #${subscription.id}。` : `订阅 #${subscription.id} 已处于暂停状态。`)
          }
        } else if (command === 'sub-resume') {
          const hasExpiresAt = args.untilMode !== 'keep'
          const { subscription } = store.resume(botId, args.target, {
            hasExpiresAt,
            expiresAt: hasExpiresAt ? args.expiresAt : undefined,
            note: args.note,
            clearItem: args.clearItem
          }, now, { actor })
          if (args.json) {
            print(JSON.stringify(formatSchemaV1Item(subscription, now, { silentWarnDays: config.subscriptionGc.silentWarnDays }), null, 2))
          } else {
            print(`已恢复订阅 #${subscription.id}。`)
          }
        } else {
          if (!store.remove(botId, args.target, now, { actor })) throw new InputError('未找到该 bot 的有效订阅。')
          if (args.json) print(JSON.stringify({ ok: true, target: args.target }))
          else print('已退订。')
        }
      } finally {
        state?.close()
      }
      return
    }

    const orca = orcaClient(config, signal)
    const bot = await orca.identify(args.bot)
    const state = openState(stateDirectory, true, false)
    try {
      const store = state.subscriptions
      if (command === 'wake') {
        const sessionId = await inboxWaker(orca).check({ bot, automationId: args.target })
        store.register(bot.id, bot.name, args.target, sessionId, Date.now())
        print('固定会话自动化已登记。')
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
