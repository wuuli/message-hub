import { isChatId, SEARCH_TYPES } from './lark.mjs'

export const CHANNEL_EVENTS = ['channel_degraded', 'channel_login_expired']
export const USER_EVENT_TYPES = [...SEARCH_TYPES, 'overflow', 'chat_update', 'thread_update', 'login_expired', ...CHANNEL_EVENTS]
export const channelNoticeId = ({ type, channel, time }) => `${type}-${channel}-${Date.parse(time)}`
export const BOT_EVENT_TYPES = ['bot_mentioned', 'bot_direct_message', 'bot_topic_reply',
  'bot_doc_comment', 'bot_card_action', 'overflow']
export const EVENT_TYPES = [...new Set([...USER_EVENT_TYPES, ...BOT_EVENT_TYPES])]
const connectorHosts = new Set(['connector.orca.dev', 'connector.onorca.dev', 'hooks.orca.dev'])
export const isRouteName = (value) => typeof value === 'string' && /^[a-z0-9-]+$/.test(value)
export const isAutomationId = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
export const isOrcaBot = (value) => typeof value === 'string' && /^bot:[\p{L}\p{N}_. -]{1,128}$/u.test(value) &&
  value === value.trim()

export function parseWebhook(address) {
  if (typeof address !== 'string') return
  let url
  try { url = new URL(address.trim()) } catch { return }
  if (url && url.protocol === 'https:' && connectorHosts.has(url.hostname) &&
      !url.port && !url.username && !url.password && !url.search && !url.hash &&
      /^\/hooks\/wh_[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(url.pathname)) return url
}

export function configureRoutes(config, override) {
  const entries = config.routes === undefined ? [] : [...config.routes]
  const legacy = Boolean(config.webhookUrl?.trim())
  const explicitDefault = entries.some((entry) => entry?.name === 'default')
  if (legacy || (!explicitDefault && override?.trim())) {
    entries.push({ name: 'default', webhookUrl: config.webhookUrl, automationId: config.defaultAutomationId })
  }

  const names = new Map()
  for (const entry of entries) {
    const name = entry?.name
    names.set(name, (names.get(name) ?? 0) + 1)
  }
  return entries.map((entry, index) => {
    const { name, types, chats, excludeChats, automationId, orcaBot, orcaChat, includeOwnWatchedMessages,
      orcaChatPerConversation, orcaInboxChat } = entry ?? {}
    const orca = orcaBot !== undefined || orcaChat !== undefined || includeOwnWatchedMessages !== undefined ||
      orcaChatPerConversation !== undefined || orcaInboxChat !== undefined
    const validName = isRouteName(name)
    const validTypes = types === undefined || (Array.isArray(types) && types.every((type) => EVENT_TYPES.includes(type)))
    const validChats = chats === undefined || (Array.isArray(chats) && chats.every(isChatId))
    const validExcludeChats = excludeChats === undefined || (Array.isArray(excludeChats) && excludeChats.every(isChatId))
    const address = name === 'default' && override !== undefined ? override : entry?.webhookUrl
    const webhookUrl = orca ? undefined : parseWebhook(address)
    const canVerify = address === entry?.webhookUrl || webhookUrl?.href === parseWebhook(entry?.webhookUrl)?.href
    let error
    if (!validName) error = 'name 必须由小写字母、数字和连字符组成。'
    else if (names.get(name) > 1) error = 'name 重复。'
    else if (!validTypes) error = 'types 必须是由已知事件类型组成的数组。'
    else if (!validChats) error = 'chats 必须是由飞书群聊编号组成的数组。'
    else if (!validExcludeChats) error = 'excludeChats 必须是由飞书群聊编号组成的数组。'
    else if (orca) {
      if (!isOrcaBot(orcaBot)) error = 'orcaBot 必须是 bot:<名称或 ID>。'
      else if (orcaChat !== undefined && !isAutomationId(orcaChat)) error = 'orcaChat 必须是 Orca 会话的 UUID。'
      else if (entry.webhookUrl || automationId !== undefined) error = 'Orca bot 路由不能同时配置 Webhook 或自动化。'
      else if (includeOwnWatchedMessages !== undefined && typeof includeOwnWatchedMessages !== 'boolean') {
        error = 'includeOwnWatchedMessages 必须是布尔值。'
      } else if (orcaChatPerConversation !== undefined && typeof orcaChatPerConversation !== 'boolean') {
        error = 'orcaChatPerConversation 必须是布尔值。'
      } else if (orcaChatPerConversation === true && orcaChat !== undefined) {
        error = 'orcaChatPerConversation 不能与 orcaChat 同时配置。'
      } else if (orcaInboxChat !== undefined && !isAutomationId(orcaInboxChat)) {
        error = 'orcaInboxChat 必须是 Orca 会话的 UUID。'
      } else if (orcaInboxChat !== undefined && (orcaChat !== undefined || orcaChatPerConversation === true)) {
        error = 'orcaInboxChat 不能与 orcaChat 或 orcaChatPerConversation 同时配置。'
      }
    }
    else if (automationId !== undefined && !isAutomationId(automationId)) error = 'automationId 必须是 Orca 自动化的 UUID。'
    else if (!webhookUrl && !(name === 'default' && override?.trim() === '')) {
      error = '请填入 Orca 复制的 HTTPS 地址。'
    }
    return {
      name: validName ? name : `（第 ${index + 1} 条）`, webhookUrl, error,
      ...(orca && { orca: { bot: orcaBot, chat: isAutomationId(orcaChat) ? orcaChat.toLowerCase() : undefined,
        ...(orcaChatPerConversation === true && { perConversation: true }),
        ...(isAutomationId(orcaInboxChat) && { inbox: orcaInboxChat.toLowerCase() }) },
        includeOwnWatchedMessages: includeOwnWatchedMessages === true }),
      ...(!orca && canVerify && isAutomationId(automationId) && { automationId: automationId.toLowerCase() }),
      types: validTypes ? types && [...new Set(types)] : null,
      chats: validChats ? chats && [...new Set(chats)] : null,
      excludeChats: validExcludeChats ? excludeChats && [...new Set(excludeChats)] : null
    }
  }).filter((route) => route.webhookUrl || route.orca || route.error)
}

export function matchesRoute(route, event) {
  const type = event.kind === 'direct' ? 'direct_message' : event.kind === 'watched' ? 'chat_update' : event.kind ?? event.type
  const chatId = event.conversation?.parent ?? event.conversation?.id ?? event.chat_id
  const { ownWatched } = event
  return (!route.types || route.types.includes(type)) &&
    (chatId === undefined || !route.chats || route.chats.includes(chatId)) &&
    (chatId === undefined || !route.excludeChats || !route.excludeChats.includes(chatId)) &&
    (!ownWatched || route.includeOwnWatchedMessages)
}
