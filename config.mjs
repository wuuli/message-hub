import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isChatId, isOpenId } from './lark.mjs'
import { configureRoutes, isOrcaBot, isRouteName } from './routes.mjs'
import { DEFAULT_TOPIC_LIMIT } from './watch.mjs'
import { isAbsolute } from 'node:path'

export class InputError extends Error {}
export const DEFAULT_BATCH = { quietMs: 75_000, maxWaitMs: 90_000, maxMessages: 10 }
export const DEFAULT_POST_TIMEOUT_MS = 20_000
export const DEFAULT_DOC_POLL = {
  enabled: false,
  intervalSeconds: 300,
  maxConcurrency: 1,
  perSubTimeoutSeconds: 30
}
export const DEFAULT_SUBSCRIPTION_GC = {
  enabled: true,
  intervalHours: 6,
  defaultTtlDays: 14,
  itemClosedGraceDays: 3,
  docErrorThreshold: 5,
  deliveryErrorThreshold: 5,
  purgeAfterDays: 30,
  silentWarnDays: 30,
  auditRetentionDays: 90
}
// Feishu's "On it" reaction: the bot has the message and is working on it.
export const DEFAULT_ACK_REACTION = 'OnIt'
// The reaction `mark done` leaves once the bot has finished with a message.
export const DEFAULT_DONE_REACTION = 'DONE'
const isEmojiType = (value) => typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value)

export function readLocalConfig(root) {
  return readConfigFile(join(root, 'config.local.json'), 'config.local.json', true)
}

function readConfigFile(path, label, optional = false) {
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined
    throw new InputError(`无法读取 ${label}，请检查文件和 JSON 格式。`)
  }
  if (config === null || Array.isArray(config) || typeof config !== 'object') {
    throw new InputError(`${label} 必须是一个 JSON 对象。`)
  }
  return config
}

function configurePlugins(plugins = []) {
  if (!Array.isArray(plugins) || plugins.length > 1) throw new InputError('plugins 仅支持一个内置网页通道插件。')
  return plugins.map((entry) => {
    const { name, enabled = false, options = {} } = entry ?? {}
    const keys = name === 'web' ? ['receive', 'send'] : ['receive', 'send', 'python', 'bridge', 'home', 'timeoutMs']
    const validBridge = name === 'web' ||
      (typeof options.python === 'string' && Boolean(options.python.trim()) &&
       typeof options.bridge === 'string' && typeof options.home === 'string' &&
       isAbsolute(options.bridge) && isAbsolute(options.home) &&
       (options.timeoutMs === undefined || (Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0)))
    if (!['web', 'larkagentx'].includes(name) || typeof enabled !== 'boolean' || !options || typeof options !== 'object' ||
        Array.isArray(options) || !validBridge || Object.keys(entry).some((key) => !['name', 'enabled', 'options'].includes(key)) ||
        Object.entries(options).some(([key, value]) => !keys.includes(key) ||
          (['receive', 'send'].includes(key) && typeof value !== 'boolean'))) {
      throw new InputError('网页插件需要布尔值 enabled、options.receive 和 options.send。')
    }
    const defaultReceive = name === 'larkagentx' && enabled
    return { name, enabled, options: { receive: defaultReceive, send: false, ...options } }
  })
}

const defaultLimits = { perMinute: 2, perHour: 20, perChatPerHour: 10, maxChars: 2000 }
const positive = (value) => Number.isSafeInteger(value) && value > 0
const nonNegative = (value) => Number.isSafeInteger(value) && value >= 0
const inRange = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max
const record = (value) => value && typeof value === 'object' && !Array.isArray(value)

function configureDocPoll(input = {}) {
  const keys = Object.keys(DEFAULT_DOC_POLL)
  if (!record(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new InputError('docPoll 配置无效。')
  }
  const merged = { ...DEFAULT_DOC_POLL, ...input }
  if (typeof merged.enabled !== 'boolean' ||
      !inRange(merged.intervalSeconds, 10, 86_400) ||
      !inRange(merged.maxConcurrency, 1, 10) ||
      !inRange(merged.perSubTimeoutSeconds, 5, 300)) {
    throw new InputError('docPoll 需要有效的 enabled、intervalSeconds、maxConcurrency 和 perSubTimeoutSeconds。')
  }
  return merged
}

function configureSubscriptionGc(input = {}) {
  const keys = Object.keys(DEFAULT_SUBSCRIPTION_GC)
  if (!record(input) || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new InputError('subscriptionGc 配置无效。')
  }
  const merged = { ...DEFAULT_SUBSCRIPTION_GC, ...input }
  if (typeof merged.enabled !== 'boolean' ||
      !inRange(merged.intervalHours, 1, 168) ||
      !inRange(merged.defaultTtlDays, 1, 365) ||
      !inRange(merged.itemClosedGraceDays, 0, 365) ||
      !inRange(merged.docErrorThreshold, 1, 100) ||
      !inRange(merged.deliveryErrorThreshold, 1, 100) ||
      !inRange(merged.purgeAfterDays, 1, 365) ||
      !inRange(merged.silentWarnDays, 1, 365) ||
      !inRange(merged.auditRetentionDays, 1, 3650) ||
      !nonNegative(merged.itemClosedGraceDays)) {
    throw new InputError('subscriptionGc 配置参数超出有效范围。')
  }
  return merged
}

function configureSend(input = {}) {
  const keys = ['enabled', 'trigger', 'transport', 'bots', 'limits', 'keepTextDays', 'notifyRoute']
  if (!record(input) || Object.keys(input).some((key) => !keys.includes(key))) throw new InputError('send 配置无效。')
  const { enabled = false, trigger = 'owner', transport = 'web', bots = [], limits = {},
    keepTextDays = 90, notifyRoute = 'default' } = input
  if (typeof enabled !== 'boolean' || !['owner', 'bots'].includes(trigger) || !['web', 'larkagentx'].includes(transport) ||
      !Array.isArray(bots) || !isRouteName(notifyRoute) || keepTextDays !== 90 || !record(limits) ||
      Object.entries(limits).some(([key, value]) => !Object.hasOwn(defaultLimits, key) || !positive(value))) {
    throw new InputError('请检查发送开关、触发档位、传输、抄送路由和限额。')
  }
  const rules = bots.map((rule) => {
    const { bot, chats, actions, perHour = 5, threadReplyOnly = false, onlyMentionBot } = rule ?? {}
    const fields = ['bot', 'chats', 'actions', 'perHour', 'threadReplyOnly', 'onlyMentionBot']
    if (!isOrcaBot(bot) || Object.keys(rule).some((key) => !fields.includes(key)) ||
        !Array.isArray(chats) || !chats.length || !chats.every(isChatId) || !positive(perHour) ||
        !Array.isArray(actions) || !actions.length || !actions.every((item) => ['send', 'reply', 'mention-bot'].includes(item)) ||
        typeof threadReplyOnly !== 'boolean' || (threadReplyOnly && (!actions.includes('reply') || actions.includes('send'))) ||
        (onlyMentionBot !== undefined && (!isOpenId(onlyMentionBot) || !actions.includes('mention-bot')))) {
      throw new InputError('发送白名单需要 bot、群编号、允许的动作和有效的每小时限额。')
    }
    return { bot, chats, actions, perHour, threadReplyOnly, onlyMentionBot }
  })
  return { enabled, trigger, transport, bots: rules, notifyRoute, limits: { ...defaultLimits, ...limits }, keepTextDays }
}

export function sendingEnabled(config) {
  return config.send.enabled && config.plugins.some(({ name, enabled, options }) =>
    name === config.send.transport && enabled && options.send)
}

export function configure(config, override = process.env.ORCA_WEBHOOK_URL) {
  let botSource
  if (config.sources !== undefined) {
    const source = Array.isArray(config.sources) && config.sources.length === 1 && config.sources[0]
    const bot = source?.type === 'lark-bot'
    const keys = bot ? ['id', 'type', 'profile', 'allowedChats', 'includeDirect', 'followTopics', 'ackReaction',
      'doneReaction', 'docComments', 'cardActions', 'recheckSeconds'] : ['id', 'type', 'profile']
    if (!source || source.id !== 'feishu' || (!bot && source.type !== 'lark-cli') ||
        Object.keys(source).some((key) => !keys.includes(key)) ||
        (source.profile !== undefined && typeof source.profile !== 'string') ||
        (source.profile !== undefined && config.larkProfile !== undefined && source.profile !== config.larkProfile)) {
      throw new InputError('sources 只支持一个 feishu 来源，类型为 lark-cli 或 lark-bot。')
    }
    if (bot) {
      if (!source.profile?.trim() || source.profile !== source.profile.trim() || /^-|[\p{Cc}]/u.test(source.profile)) {
        throw new InputError('lark-bot 需要明确指定 profile。')
      }
      if (source.allowedChats !== undefined && (!Array.isArray(source.allowedChats) || !source.allowedChats.every(isChatId))) {
        throw new InputError('allowedChats 必须是飞书群聊编号数组。')
      }
      if (source.includeDirect !== undefined && typeof source.includeDirect !== 'boolean') {
        throw new InputError('includeDirect 必须是布尔值。')
      }
      if (source.followTopics !== undefined && typeof source.followTopics !== 'boolean') {
        throw new InputError('followTopics 必须是布尔值。')
      }
      const reaction = source.ackReaction
      if (reaction !== undefined && typeof reaction !== 'boolean' && !isEmojiType(reaction)) {
        throw new InputError('ackReaction 必须是布尔值或飞书表情类型（emoji_type）。')
      }
      const doingReaction = typeof reaction === 'string' ? reaction : DEFAULT_ACK_REACTION
      const doneReaction = source.doneReaction ?? DEFAULT_DONE_REACTION
      if (!isEmojiType(doneReaction) || doneReaction === doingReaction) {
        throw new InputError('doneReaction 必须是飞书表情类型（emoji_type），且不能与处理中表情相同。')
      }
      if (source.docComments !== undefined && typeof source.docComments !== 'boolean') {
        throw new InputError('docComments 必须是布尔值。')
      }
      if (source.cardActions !== undefined && typeof source.cardActions !== 'boolean') {
        throw new InputError('cardActions 必须是布尔值。')
      }
      if (source.recheckSeconds !== undefined && (!Number.isInteger(source.recheckSeconds) ||
          source.recheckSeconds < 60 || source.recheckSeconds > 3600)) {
        throw new InputError('recheckSeconds 必须是 60 至 3600 之间的整数。')
      }
      if (config.watchChats?.length) throw new InputError('lark-bot 不支持 watchChats，请用 allowedChats 限定群聊。')
      botSource = { ...source, ackReaction: reaction === true ? DEFAULT_ACK_REACTION : reaction || undefined,
        doingReaction, doneReaction }
      override = undefined
    }
    config = { ...config, larkProfile: source.profile ?? config.larkProfile }
  }
  const intervalSeconds = config.intervalSeconds ?? 60
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 3600) {
    throw new InputError('intervalSeconds 必须是 5 至 3600 之间的整数。')
  }
  for (const key of ['webhookUrl', 'larkCliEntry', 'larkProfile', 'orcaCliEntry']) {
    if (config[key] != null && typeof config[key] !== 'string') {
      throw new InputError(`config.local.json 的 ${key} 必须是字符串。`)
    }
  }
  const watchChats = config.watchChats === undefined ? [] : config.watchChats
  if (!Array.isArray(watchChats) || !watchChats.every(isChatId)) {
    throw new InputError('watchChats 必须是由飞书群聊编号组成的数组。')
  }
  const topicLimit = config.maxTrackedTopics ?? DEFAULT_TOPIC_LIMIT
  if (!Number.isSafeInteger(topicLimit) || topicLimit < 1) {
    throw new InputError('maxTrackedTopics 必须是正整数。')
  }
  if (config.routes !== undefined && !Array.isArray(config.routes)) {
    throw new InputError('routes 必须是路由数组。')
  }
  const quiet = config.batchQuietSeconds ?? DEFAULT_BATCH.quietMs / 1000
  const maxWait = config.batchMaxWaitSeconds ?? DEFAULT_BATCH.maxWaitMs / 1000
  const maxMessages = config.batchMaxMessages ?? DEFAULT_BATCH.maxMessages
  const { conversationWindowSeconds = botSource ? 8 : 0 } = config
  if (!Number.isInteger(conversationWindowSeconds) || conversationWindowSeconds < 0 || conversationWindowSeconds > 60) {
    throw new InputError('conversationWindowSeconds 必须是 0 至 60 之间的整数。')
  }
  if (!Number.isInteger(quiet) || quiet < 0 || quiet > 3600) {
    throw new InputError('batchQuietSeconds 必须是 0 至 3600 之间的整数。')
  }
  if (!Number.isInteger(maxWait) || maxWait < quiet || maxWait > 3600) {
    throw new InputError('batchMaxWaitSeconds 必须是静默秒数至 3600 之间的整数。')
  }
  if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 50) {
    throw new InputError('batchMaxMessages 必须是 1 至 50 之间的整数。')
  }
  const postTimeout = config.postTimeoutSeconds ?? DEFAULT_POST_TIMEOUT_MS / 1000
  if (!Number.isInteger(postTimeout) || postTimeout < 1 || postTimeout > 45) {
    throw new InputError('postTimeoutSeconds 必须是 1 至 45 之间的整数。')
  }
  const update = config.update ?? {}
  const channel = update.channel ?? 'latest'
  const registry = update.registry
  if (typeof update !== 'object' || Array.isArray(update) ||
      (update.enabled !== undefined && typeof update.enabled !== 'boolean') || !['latest', 'beta', 'next'].includes(channel)) {
    throw new InputError('update 需要有效的 enabled 和 latest / beta / next 通道。')
  }
  if (registry !== undefined && !(typeof registry === 'string' && isAbsolute(registry))) {
    const url = typeof registry === 'string' && URL.parse(registry)
    if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
        url.username || url.password || url.search || url.hash) throw new InputError('更新源需要 HTTPS 地址或本地绝对目录。')
  }
  const plugins = configurePlugins(config.plugins)
  if (botSource && plugins.some(({ enabled }) => enabled)) throw new InputError('网页插件仅支持 lark-cli 用户来源。')
  return {
    plugins,
    send: configureSend(config.send),
    docPoll: configureDocPoll(config.docPoll),
    subscriptionGc: configureSubscriptionGc(config.subscriptionGc),
    ...(botSource && { botSource }),
    update: { enabled: update.enabled ?? false, channel, registry },
    routes: configureRoutes(config, override),
    intervalSeconds, watchChats: [...new Set(watchChats)], topicLimit,
    batch: { quietMs: quiet * 1000, maxWaitMs: maxWait * 1000, maxMessages, conversationMs: conversationWindowSeconds * 1000 },
    entry: config.larkCliEntry, profile: config.larkProfile, orcaEntry: config.orcaCliEntry || undefined,
    postTimeoutMs: postTimeout * 1000
  }
}

export function editConfig(root, lock, edit, { create = true } = {}) {
  try {
    const current = readLocalConfig(root)
    if (!current && !create) return
    const config = current ?? readConfigFile(join(root, 'config.example.json'), 'config.example.json', true) ??
      readConfigFile(new URL('./config.example.json', import.meta.url), 'config.example.json')
    // Keep the raw keys, including fields that this version does not interpret.
    edit(config)
    configure(config)
    const path = join(root, 'config.local.json')
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, path)
    } finally {
      try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  } finally {
    lock.close()
  }
}
