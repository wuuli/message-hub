import { checkWebhookTarget } from './wakers/webhook/index.mjs'
import { createLarkSource } from './sources/lark-cli/index.mjs'
import { connectionCheck } from './sources/lark-bot/index.mjs'
import { configure, readLocalConfig, sendingEnabled } from './config.mjs'
import { createLark, findLarkEntry, REQUIRED_SCOPES } from './lark.mjs'
import { describeSubscription } from './subscription-cli.mjs'
import { subscriptionProblem } from './subscription-orca.mjs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { manifest, packageRoot, updateRecord, versionPattern } from './installation.mjs'
import { resultSummary } from './updates.mjs'
import { orcaSendWaker } from './wakers/orca-send/index.mjs'
import { findOrcaEntry } from './orca-history.mjs'
import { checkChannels } from './channels.mjs'

export function verificationSummary({ pending = 0, held = 0, resent = 0, resentUnconfirmed = 0, resendFailed = 0 } = {}) {
  return `待核实 ${pending} 条，保留为合并补投 ${held} 条，核实后已补投 ${resent} 条，` +
    `补投后仍不明 ${resentUnconfirmed} 条，补投未送达 ${resendFailed} 条。`
}

export function supportedNode(version) {
  const match = /^v22\.(\d+)\.\d+$/.exec(version)
  return Boolean(match && Number(match[1]) >= 13)
}

export async function doctor({ root, signal, backgroundStatus, readLastRound, readBotConnection, readVerification, readSubscriptions, readUnexpectedErrors, readSendAudit,
  platform = process.platform, version = process.version, now = Date.now, resolveEntry = findLarkEntry, makeLark = createLark,
  makeOrcaWaker = orcaSendWaker }) {
  const checks = []
  function add(id, item, ok, next, details = {}) {
    checks.push({ id, item, ok, next, ...details })
  }

  const nodeOk = supportedNode(version)
  add('node', 'Node.js', nodeOk, nodeOk ? `${version} 可用。` : '请启用 Node.js 22.13 或更高的 22.x 版本。')

  let config
  let configPresent = false
  try {
    const local = readLocalConfig(root)
    configPresent = local !== undefined
    config = configure(local ?? {})
  } catch {
    configPresent = true
  }
  let lark
  try {
    lark = makeLark({ entry: resolveEntry(config?.entry), profile: config?.profile, signal })
  } catch {
    // Use fixed instructions, even if the error contains a path or command output.
  }
  add('lark_entry', 'lark-cli 入口', Boolean(lark), lark ? 'JS 入口可用。' :
    '请运行 npm i -g @larksuite/cli，或在本地配置 larkCliEntry。')

  let auth
  if (config?.botSource) {
    try {
      const { ok, next, ...details } = connectionCheck(await readBotConnection?.(), config.profile, now())
      add('bot_connection', '机器人消息连接', ok, next, details)
    } catch {
      add('bot_connection', '机器人消息连接', false, '无法读取本地连接记录。')
    }
    for (const [enabled, key, id, label] of [
      [config.botSource.docComments, 'botCommentConnection', 'bot_comment_connection', '文档评论连接'],
      [config.botSource.cardActions, 'botCardConnection', 'bot_card_connection', '卡片回调连接']
    ]) {
      if (!enabled) continue
      try {
        const { ok, next, status } = connectionCheck(await readBotConnection?.(key), config.profile, now())
        add(id, label, ok, next, { status })
      } catch {
        add(id, label, false, '无法读取本地连接记录。')
      }
    }
  } else {
    let authProblem
    if (lark && config) {
      try { auth = await createLarkSource({ lark }).health() } catch (error) { authProblem = error.kind }
      signal.throwIfAborted()
    }
    const authNext = auth ? (auth.canRefresh ? '本地登录可续期。' : '本地登录有效。') :
      !lark || !config ? '请先修复 CLI 入口和本地配置，再检查用户登录。' :
        authProblem === 'auth' ? '请发起飞书用户授权，并请用户在浏览器完成。' :
          '请在本地检查 lark-cli auth status --json；首次使用需初始化应用配置。'
    add('lark_auth', '飞书用户登录', Boolean(auth), authNext)

    const missingScopes = auth ? REQUIRED_SCOPES.filter((scope) => !auth.scopes?.includes(scope)) : null
    add('lark_scopes', '飞书只读权限', missingScopes?.length === 0,
      missingScopes === null ? '请先完成用户登录，再核对四项权限。' :
        missingScopes.length ? `缺少 ${missingScopes.join('、')}。请带上已有全部 scope 一起补授权。` : '四项权限齐全。',
      { missingScopes })
  }

  add('config', 'config.local.json', Boolean(configPresent && config), !config ? '请修正本地 JSON 配置。' :
    !configPresent ? '复制自动化卡片地址后运行 set-webhook --from-clipboard 创建。' : '配置存在且可读。')
  if (config) checks.push(...await checkChannels(config.plugins, { root, signal, platform, now }))
  if (config && !config.botSource) {
    const { enabled, trigger, bots, notifyRoute } = config.send
    const ready = sendingEnabled(config)
    const copyReady = config.routes.some((route) => route.name === notifyRoute && !route.error)
    const ok = !enabled || (ready && (trigger !== 'bots' || copyReady))
    add('send_policy', '网页发送', ok, `发送${ready ? '开启' : '关闭'}，触发档位 ${trigger}，白名单 ${new Set(bots.map((rule) => rule.bot)).size} 个 bot。` +
      (ok ? '' : '请核对插件开关和本人抄送路由。'))
    try {
      const count = await readSendAudit?.() ?? 0
      add('send_audit', '发送审计', count === 0, `结果不明 ${count} 条。`, { severity: 'warning', count })
    } catch {
      add('send_audit', '发送审计', false, '无法读取发送审计。')
    }
  }

  if (!config?.routes.length) {
    add('webhook', 'Webhook 路由', false, config ? '请配置至少一条路由。' : '请先修正本地 JSON 配置。')
  }
  for (const route of config?.routes ?? []) {
    if (route.orca) {
      const problem = route.error ?? await makeOrcaWaker({ entry: findOrcaEntry(config.orcaEntry), target: route.orca, signal }).check(route.orca)
      add('orca_target', `Orca bot 路由 ${route.name}`, !problem, problem ??
        (route.orca.chat ? '本机 Orca CLI 和指定会话可用。' : route.orca.inbox ? '本机 Orca CLI 和固定收件会话可用。' :
          route.orca.perConversation ? '本机 Orca CLI 可用，已读取会话列表。' : '本机 Orca CLI 可用，已解析当前 Home 会话。'))
    } else {
      const problem = checkWebhookTarget(route)
      add('webhook', `Webhook 路由 ${route.name}`, !problem, problem ?? '地址格式有效。')
    }
    try {
      const recovery = await readVerification?.(route.name, now())
      const stale = recovery?.stale ?? 0
      const verification = route.orca ? '已启用收据核实。' :
        route.automationId ? '已配置 Orca 自动化 ID。' : '未配置 Orca 自动化 ID，核实需人工处理。'
      add('delivery_verification', `投递核实 ${route.name}`, stale === 0,
        verification +
        `${verificationSummary(recovery)}${stale ? `${stale} 条已超过 10 分钟，请检查运行记录。` : ''}`,
        { severity: 'warning', recovery: recovery ?? null, automationConfigured: Boolean(route.automationId) })
    } catch {
      add('delivery_verification', `投递核实 ${route.name}`, false, '无法读取本地投递核实状态。')
    }
  }

  if (!config?.botSource && !config?.watchChats.length) {
    add('watch_chat', '监听群', Boolean(config), config ? '未配置监听群。' : '请先修正本地 JSON 配置。')
  }
  for (const [index, id] of (config?.watchChats ?? []).entries()) {
    let ok = false
    const canCheck = auth && !auth.canRefresh
    if (canCheck) {
      try { await lark.checkChat(id); ok = true } catch { signal.throwIfAborted() }
    }
    const next = ok ? '用户身份可读。' : !auth ? '请先完成飞书用户登录。' : auth.canRefresh ?
      '请等 message-hub 轮询续期后复查。' : '请检查该群的成员身份、读取权限及网络，再复查。'
    add('watch_chat', `监听群 #${index + 1}`, ok, next)
  }

  let lastDocPollAt = null
  let gcLastRunAt = null
  if (!config?.botSource && readSubscriptions && nodeOk) {
    try {
      const currentTime = now()
      const silentWarnDays = config?.subscriptionGc?.silentWarnDays ?? 30
      const result = await readSubscriptions(currentTime, { silentWarnDays })
      const subscriptions = result?.subscriptions ?? []
      const problems = result?.problems ?? []
      lastDocPollAt = result?.lastDocPollAt ?? null
      gcLastRunAt = result?.gcLastRunAt ?? result?.summary?.gcLastRunAt ?? null
      const summary = result?.summary ?? {
        byKind: {
          chat: subscriptions.filter((row) => row.kind === 'chat').length,
          thread: subscriptions.filter((row) => row.kind === 'thread').length,
          doc: subscriptions.filter((row) => row.kind === 'doc').length
        },
        byStatus: {
          active: subscriptions.length,
          paused: 0,
          expired: 0,
          retired_item_closed: 0,
          retired_target_gone: 0,
          retired_doc_inaccessible: 0
        },
        active: {
          total: subscriptions.length,
          chat: subscriptions.filter((row) => row.kind === 'chat').length,
          thread: subscriptions.filter((row) => row.kind === 'thread').length,
          doc: subscriptions.filter((row) => row.kind === 'doc').length
        },
        paused: 0,
        retiredPendingPurge: 0,
        expiring48h: 0,
        silent30d: 0,
        permanentNoTtl: subscriptions.filter((row) => row.expires_at == null).length,
        withErrors: 0,
        recentRetired7d: 0,
        gcLastRunAt
      }
      add('subscriptions', 'bot 订阅', true,
        `${subscriptions.length} 条（群 ${summary.byKind.chat}、话题 ${summary.byKind.thread}、文档 ${summary.byKind.doc}）。`,
        { count: subscriptions.length, ...summary })
      for (const row of subscriptions) add('subscription', '订阅明细', true, describeSubscription(row, currentTime))
      if (summary.expiring48h > 0) {
        add('subscription_expiring', '即将到期订阅', false,
          `${summary.expiring48h} 条订阅将在 48 小时内到期，请及时续期。`,
          { severity: 'warning', count: summary.expiring48h })
      }
      if (summary.silent30d > 0) {
        add('subscription_silent', '长期无活动订阅', false,
          `${summary.silent30d} 条活跃订阅已超过 ${silentWarnDays} 天无活动，仅作提醒，不会自动清理。`,
          { severity: 'warning', count: summary.silent30d, silentWarnDays })
      }
      for (const { bot, problem } of problems) {
        add('subscription_wake', `${bot} 订阅叫醒`, false, subscriptionProblem(problem), { severity: 'warning', problem })
      }
    } catch {
      add('subscriptions', 'bot 订阅', false, '无法读取 message-hub 订阅状态。')
    }
  }
  if (!config?.botSource && config) {
    const docPoll = config.docPoll
    add('doc_poll', '文档评论轮询', true,
      docPoll.enabled
        ? `已开启（每 ${docPoll.intervalSeconds} 秒），最近轮询 ${lastDocPollAt ?? '尚无记录'}。`
        : '未开启（默认关闭）。',
      { enabled: docPoll.enabled, intervalSeconds: docPoll.intervalSeconds, lastDocPollAt })
    const gc = config.subscriptionGc
    add('subscription_gc', '订阅自动巡检', true,
      gc.enabled
        ? `已开启（每 ${gc.intervalHours} 小时，默认 TTL ${gc.defaultTtlDays} 天），上次巡检 ${gcLastRunAt ?? '尚无记录'}。`
        : '已关闭。',
      { enabled: gc.enabled, intervalHours: gc.intervalHours, defaultTtlDays: gc.defaultTtlDays, gcLastRunAt })
  }

  if (platform === 'win32') {
    const { state: background, watchdog, priority = null } = backgroundStatus()
    add('background', 'Windows 后台任务', background === '运行中', background === '运行中' ? '正在运行。' :
      background === '未运行' ? '请运行 scripts/install-autostart.ps1。' : '请检查 Windows 任务计划程序。')
    add('task_priority', 'Windows 任务优先级', priority === 5, priority === 5 ? '5（正常）。' :
      `当前${priority === null ? '无法读取优先级' : `为 ${priority}`}，请用 scripts/install-autostart.ps1 重新注册为 5。`,
    { priority, severity: 'warning' })
    add('watchdog', 'Windows 看门狗', watchdog === true, watchdog ? '每 5 分钟触发。' :
      watchdog === null ? '无法读取触发器，请检查 Windows 任务计划程序。' :
        '缺少每 5 分钟触发器，请运行 scripts/install-autostart.ps1。', { configured: watchdog })
  } else {
    add('background', '后台任务', true, '此平台使用 node cli.mjs run 前台轮询。')
  }

  let lastRoundAt = null
  let roundNext = '请启动轮询或执行 node cli.mjs --once 建立首轮记录。'
  let recent = false
  if (!nodeOk) roundNext = '请先启用受支持的 Node.js，再读取轮询记录。'
  else if (!config?.botSource) {
    try {
      const time = await readLastRound()
      if (typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) &&
          Number.isFinite(Date.parse(time))) {
        lastRoundAt = time
        const age = now() - Date.parse(time)
        recent = age >= 0 && age <= (config?.intervalSeconds ?? 60) * 3000
        roundNext = recent ? `${time}。` : `${time}。请检查 message-hub 是否仍在轮询。`
      }
    } catch {
      roundNext = '无法读取轮询记录，请检查本地状态。'
    }
  }
  if (!config?.botSource) add('last_round', '最近一轮', recent, roundNext, { lastRoundAt })
  try {
    const count = await readUnexpectedErrors(now())
    add('unexpected_errors', '最近 24 小时意外错误', count === 0,
      `${count} 次。${count ? '详情见 .bridge/bridge.log 或轮转日志。' : ''}`, { severity: 'warning', count })
  } catch {
    add('unexpected_errors', '最近 24 小时意外错误', false, '无法读取本地日志。', { count: null })
  }
  const present = (entry) => typeof entry === 'string' && existsSync(join(packageRoot, entry))
  add('package', 'message-hub 安装入口', present(manifest.bin?.['message-hub']) && present(manifest.bin?.['message-hub-daemon']),
    '检查 CLI 和常驻进程入口。')
  const versionOk = versionPattern.test(manifest.version)
  add('version', '运行版本', versionOk, versionOk ? manifest.version : '版本无效。')
  add('channel', '更新通道', Boolean(config), config ? `${config.update.channel}，自动更新${config.update.enabled ? '开启' : '关闭'}。` : '请检查更新配置。')
  try {
    const record = updateRecord(root)
    add('update_result', '上次更新', !record.alarm && record.last?.result !== 'failed', resultSummary(record), { severity: 'warning' })
  } catch {
    add('update_result', '上次更新', false, '无法读取更新记录。', { severity: 'warning' })
  }
  add('mcp', 'MCP stdio 入口', present(manifest.bin?.['message-hub-mcp']) && existsSync(join(packageRoot, 'server.mjs')), 'message-hub-mcp')
  return { ok: checks.every((check) => check.ok), checks }
}
