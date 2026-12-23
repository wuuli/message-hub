import { hubMessage } from './message.mjs'

const urgent = new Set(['mentioned', 'direct', 'bot_mentioned', 'bot_direct_message'])
const updates = new Set(['watched', 'thread_update'])
const urgentWaitMs = 2000

// The ledger already partitions rows by recipient route. Keep other event families
// (in particular document comments) on their own debounce policy.
export function conversationId({ source, kind, conversation }) {
  if (!urgent.has(kind) && !updates.has(kind) && kind !== 'bot_topic_reply') return
  if (!conversation?.id) return
  return JSON.stringify([source, conversation.kind, conversation.parent, conversation.id])
}

// Keys that must wait behind an earlier unsettled batch on the same route.
// System notices (such as login_expired or channel_*) return an empty list so they
// neither block nor get blocked by conversation traffic.
export function deliveryOrderKeys(message) {
  const { source, kind, conversation } = message
  const primary = conversationId(message)
  if (primary) {
    const keys = [primary]
    if (conversation.kind === 'thread' && message.thread && message.root && message.root !== message.thread) {
      keys.push(JSON.stringify([source, 'thread', conversation.parent, message.root]))
    }
    return keys
  }
  if (kind === 'bot_doc_comment' && conversation?.parent && conversation?.id) {
    return [JSON.stringify([source, 'doc_comment', conversation.parent, conversation.id])]
  }
  if (kind === 'bot_card_action' && conversation?.id && message.card?.card_message_id) {
    return [JSON.stringify([source, 'bot_card_action', conversation.parent, conversation.id, message.card.card_message_id])]
  }
  return []
}

// Keys blocked by an unsettled earlier message, including replies rooted at a pending group or thread message.
export function blockingOrderKeys(message) {
  const keys = deliveryOrderKeys(message)
  const chatId = message.conversation?.kind === 'group' ? message.conversation.id :
    message.conversation?.kind === 'thread' ? message.conversation.parent : null
  if (keys.length && chatId && message.id) {
    const replyKey = JSON.stringify([message.source, 'thread', chatId, message.id])
    if (!keys.includes(replyKey)) keys.push(replyKey)
  }
  return keys
}

export function pendingBatches(rows, { quietMs, maxWaitMs, maxMessages, conversationMs }, account) {
  const groups = new Map()
  for (const row of rows) {
    const message = hubMessage(row.event, account)
    const { kind, conversation, source } = message
    const conversationKey = conversationMs > 0 && conversationId(message)
    const key = conversationKey || JSON.stringify([source, kind, conversation.parent, conversation.id, message.card?.card_message_id])
    if (!groups.has(key)) groups.set(key, { key, rows: [], conversationKey })
    groups.get(key).rows.push({ ...row, message })
  }
  for (const group of groups.values()) {
    const { rows } = group
    const batch = rows.slice(0, maxMessages)
    group.orderKeys = [...new Set(rows.flatMap(({ message }) => deliveryOrderKeys(message)))]
    group.update = batch.every(({ message }) => updates.has(message.kind))
    group.deferred = rows.some(({ deferred }) => deferred)
    const first = rows[0].queuedAt
    group.dueAt = rows.length >= maxMessages || group.deferred || first === null ? 0 :
      Math.min(first + maxWaitMs, rows.at(-1).queuedAt + quietMs)
    if (group.conversationKey) {
      const priority = batch.find(({ message }) => urgent.has(message.kind))
      group.dueAt = Math.min(group.dueAt, first + conversationMs,
        priority ? priority.queuedAt + urgentWaitMs : Infinity)
    }
  }
  return [...groups.values()].sort((left, right) => left.dueAt - right.dueAt ||
    Number(left.update) - Number(right.update))
}
