import { hubMessage, deliveryResult, notificationEvent, updatePayload } from './message.mjs'
import { blockingOrderKeys, deliveryOrderKeys, pendingBatches } from './conversation-updates.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_BATCH, DEFAULT_POST_TIMEOUT_MS } from './config.mjs'
import { createLarkSource, isMessageId, LarkError, SEARCH_TYPES } from './sources/lark-cli/index.mjs'
import { deliveryEvidence } from './orca-history.mjs'
import { ORCA_BATCH_LIMIT } from './orca-delivery.mjs'
import { channelNoticeId, matchesRoute } from './routes.mjs'
import { StateError, VERIFY_DELAY_MS } from './state.mjs'
import { DEFAULT_TOPIC_LIMIT } from './watch.mjs'

const LOOKBACK_MS = 60_000
const HOUR_LIMIT = 150
const MAX_RETRIES = 2
const MAX_BATCH = 50
const MAX_SOURCE_REQUESTS = 20
const DELIVERY_WINDOW_MS = 60_000
const CONCURRENT_CONVERSATIONS = 3
// An Orca batch is checked again, or resent when nothing reached Orca, 1 minute after it failed and then
// after another 2, 4, 8 and 16 minutes; after the fifth try it is left for review.
const ORCA_MAX_CHECKS = 5
export const SLEEP_GAP_MS = 15_000
export const WAKE_SETTLE_MS = 15_000
export const WAKE_EXPEDITE_COOLDOWN_MS = 120_000

export function createSleepWatcher({ now = Date.now, pause = sleep, gapMs = SLEEP_GAP_MS, onResume } = {}) {
  async function wait(ms, signal) {
    const delay = Math.max(0, ms)
    const before = now()
    await pause(delay, undefined, { signal })
    const overshoot = now() - before - delay
    if (overshoot >= gapMs) onResume?.(overshoot)
    return overshoot
  }
  return { wait }
}

export function createRouteWaiter(signal, { now = Date.now, pause = sleep, gapMs = SLEEP_GAP_MS, onResume } = {}) {
  let pending = false
  let controller
  function wake() {
    pending = true
    controller?.abort()
  }
  async function wait(ms) {
    signal.throwIfAborted()
    if (pending) {
      pending = false
      return 0
    }
    const delay = Math.max(0, ms)
    const before = now()
    controller = new AbortController()
    try {
      await pause(delay, undefined, { signal: AbortSignal.any([signal, controller.signal]) })
    } catch (error) {
      if (!controller.signal.aborted || signal.aborted) throw error
    } finally {
      controller = undefined
      pending = false
    }
    const overshoot = now() - before - delay
    if (overshoot >= gapMs) onResume?.(overshoot)
    return overshoot
  }
  return { wake, wait }
}


export { toEvent } from './sources/lark-cli/events.mjs'
export const isoTime = (time) => new Date(time).toISOString()

// Callback values belong to the local Orca delivery, including when a webhook retries.
function publicEvent(event) {
  if (event.type !== 'bot_card_action') return event
  const metadata = { ...event }
  delete metadata.action
  return metadata
}

function notificationPayload(events, overflow, primary) {
  if (events.length === 1 && !overflow) return events[0]
  const ordered = [...events].sort((left, right) => left.time.localeCompare(right.time))
  const first = primary ?? ordered[0]
  return {
    ...first,
    ...(overflow && { type: 'overflow', event_type: first.type }),
    count: ordered.length, messages: ordered,
    message_ids: ordered.map(({ message_id }) => message_id),
    first_time: ordered[0].time, last_time: ordered.at(-1).time,
    link: ordered.findLast(({ message_link }) => message_link)?.message_link
  }
}

export { createWebhook } from './wakers/webhook/index.mjs'

export function createChecker({
  lark, source: suppliedSource, state, post, signal, log, since = null, pageLimit = 1,
  watchLogin = false, now = Date.now, pause = sleep, watchChats = [], topicLimit = DEFAULT_TOPIC_LIMIT,
  routes = post ? [{ name: 'default', post }] : [], batch = DEFAULT_BATCH, backgroundDelivery = false,
  postTimeoutMs = DEFAULT_POST_TIMEOUT_MS, readHistory, onMention, onChatActivity, onDeliveryReady, onVerifyReady,
  wakeSettleMs = WAKE_SETTLE_MS, wakeCooldownMs = WAKE_EXPEDITE_COOLDOWN_MS
}) {
  const enabled = routes.length > 0
  const orcaEnabled = routes.some(({ orca }) => orca)
  if (enabled && !state) throw new StateError('投递需要可写状态。')
  const matchingRoutes = (event) => routes.filter((route) => matchesRoute(route, event))
  const matchNames = (event) => matchingRoutes(event).map(({ name }) => name)
  // Returns the messages this call queued for the first time.
  function admit(events, time, checkpoints = [], subscriptionCheckpoints = []) {
    const { unmatched, admitted, mentions } = state.admit(events, time, checkpoints, matchNames, now(), subscriptionCheckpoints)
    if (onMention) for (const event of mentions) onMention(event.chat_id, event.time)
    if (onChatActivity) {
      const chats = new Set()
      for (const item of events) {
        const chatId = item?.chat_id ?? item?.conversation?.chatId
        if (chatId) chats.add(chatId)
      }
      for (const chatId of chats) onChatActivity(chatId)
    }
    for (const { type, message_id } of unmatched) log(`${type} ${message_id} 没有匹配的路由。`)
    return admitted
  }
  const previewSeen = new Map()
  const source = suppliedSource ?? createLarkSource({ lark, state: enabled ? state : { get: state?.get,
    has: (id) => state?.has(id) || previewSeen.has(id) }, watchChats, topicLimit, log, enabled,
    includeOwnWatchedMessages: routes.some((route) => route.includeOwnWatchedMessages) })
  let baseline = since ?? state?.get('baseline') ?? null
  let cursor = since ?? state?.get('cursor') ?? null
  let loginExpiry = watchLogin ? state?.get('loginExpiry') : null
  let initialized = false
  let lastResumeAt = -Infinity
  const failedAt = new Map()
  const recoveryExpedited = new Set()
  const verificationTarget = ({ automationId, orca }) => orca ? `orca:${orca.bot}:${orca.chat ?? 'home'}` : automationId
  const isOrcaVerifyRoute = (route) => Boolean((route.replayOrca || route.waker?.id === 'orca-send') && verificationTarget(route))
  const canVerifyRoute = (route) => isOrcaVerifyRoute(route) || Boolean(route.automationId && (route.waker?.verify || readHistory))
  const routeBatch = (route) => ({ ...batch,
    maxMessages: Math.min(batch.maxMessages, route.waker?.capabilities.batch_max ?? (route.orca ? ORCA_BATCH_LIMIT : MAX_BATCH)) })
  const clearBatchTracking = (id) => {
    failedAt.delete(id)
    recoveryExpedited.delete(id)
  }

  function batchOrderSets(events) {
    const owner = state.get('identity')?.ownerId
    const blocking = new Set()
    const candidate = new Set()
    for (const event of events) {
      const message = hubMessage(event, owner)
      for (const key of blockingOrderKeys(message)) blocking.add(key)
      for (const key of deliveryOrderKeys(message)) candidate.add(key)
    }
    return { blocking, candidate }
  }

  function blockedKeysForRoute(route) {
    if (!canVerifyRoute(route)) return new Set()
    const keys = new Set()
    for (const batch of state.pendingVerificationBatches(route.name, verificationTarget(route), ORCA_MAX_CHECKS)) {
      for (const key of batchOrderSets(batch.events).blocking) keys.add(key)
    }
    return keys
  }

  function readyBatches(route) {
    const blocked = blockedKeysForRoute(route)
    const groups = pendingBatches(state.pending(route.name), routeBatch(route), state.get('identity')?.ownerId)
    if (!blocked.size) return groups
    return groups.filter(({ orderKeys }) => !orderKeys.some((key) => blocked.has(key)))
  }

  function pendingOrderIndex(route, target) {
    return state.pendingVerificationBatches(route.name, target, ORCA_MAX_CHECKS).map((batch) => ({
      id: batch.id, ...batchOrderSets(batch.events)
    }))
  }

  function hasEarlierPending(pending, batch) {
    const keys = batchOrderSets(batch.events).candidate
    if (!keys.size) return false
    for (const earlier of pending) {
      if (earlier.id >= batch.id) break
      for (const key of keys) if (earlier.blocking.has(key)) return true
    }
    return false
  }

  function removePending(pending, id) {
    const index = pending.findIndex((item) => item.id === id)
    if (index >= 0) pending.splice(index, 1)
  }

  function expediteOnDeliverySuccess(route, deliveredAt, attemptStartedAt) {
    if (!canVerifyRoute(route)) return 0
    const target = verificationTarget(route)
    const isOrca = isOrcaVerifyRoute(route)
    const updated = state.reschedulePendingBatches(route.name, target, (batch) => {
      if (batch.nextCheck <= deliveredAt) return null
      const anchor = Math.max(batch.from, failedAt.get(batch.id) ?? 0)
      // A concurrent send started before this batch failed does not prove recovery after that failure.
      if (attemptStartedAt < anchor) return null
      if (!isOrca) {
        const earliest = Math.max(deliveredAt, batch.from + VERIFY_DELAY_MS)
        return earliest < batch.nextCheck ? earliest : null
      }
      if (recoveryExpedited.has(batch.id) && deliveredAt < anchor + VERIFY_DELAY_MS) return null
      return deliveredAt
    }, ORCA_MAX_CHECKS)
    for (const { id } of updated) recoveryExpedited.add(id)
    if (updated.length) {
      log(`路由 ${route.name} 投递已恢复，提前唤醒 ${updated.length} 个待重投批次。`)
      onVerifyReady?.(route.name)
    }
    return updated.length
  }

  function onSystemResume(gapMs = 0) {
    if (!enabled) return { expedited: 0, deferred: 0, debounced: false }
    const at = now()
    const debounceMs = Math.min(wakeSettleMs, 5_000)
    if (at < lastResumeAt + debounceMs) return { expedited: 0, deferred: 0, debounced: true }
    lastResumeAt = at
    const settleAt = at + wakeSettleMs
    let expedited = 0
    let deferred = 0
    for (const route of routes) {
      if (!canVerifyRoute(route)) continue
      const target = verificationTarget(route)
      const cooldownMs = isOrcaVerifyRoute(route) ? wakeCooldownMs : VERIFY_DELAY_MS
      let routeExpedited = 0
      let routeDeferred = 0
      const updated = state.reschedulePendingBatches(route.name, target, (batch) => {
        if (batch.nextCheck < settleAt) {
          routeDeferred += 1
          return settleAt
        }
        const anchor = Math.max(batch.from, failedAt.get(batch.id) ?? 0)
        const earliest = Math.max(settleAt, anchor + cooldownMs)
        if (earliest < batch.nextCheck) {
          routeExpedited += 1
          return earliest
        }
        return null
      }, ORCA_MAX_CHECKS)
      expedited += routeExpedited
      deferred += routeDeferred
      if (updated.length) {
        const parts = []
        if (routeExpedited) parts.push(`提前重投 ${routeExpedited} 个退避批次`)
        if (routeDeferred) parts.push(`缓冲 ${routeDeferred} 个到期批次`)
        const gapText = gapMs > 0 ? `（休眠约 ${Math.round(gapMs / 1000)} 秒）` : ''
        log(`路由 ${route.name} 检测到系统唤醒${gapText}，${parts.join('，')}。`)
        onVerifyReady?.(route.name)
      }
    }
    return { expedited, deferred, debounced: false }
  }

  async function postRoute(route, payload, events) {
    const persist = route.orca ? (input) => state.prepareOrcaAttempt(route.name, events[0], input) : undefined
    if (!route.waker) return deliveryResult(await route.post(payload, events.map((event) => event.key ? notificationEvent(event) : event), persist))
    const account = state.get('identity')?.ownerId
    return route.waker.deliver({ route: route.name, messages: events.map((event) => hubMessage(event, account)),
      context: null, payload, persist })
  }

  async function tryDelivery(route, events, payload, quotaBatch, limit, update, deadline) {
    const { name, orca } = route
    const target = verificationTarget(route)
    let reason = '小时投递配额已用完'
    let attempted = false
    let ambiguous = false
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      signal.throwIfAborted()
      const attemptAt = now()
      if (attemptAt + postTimeoutMs > deadline || !state.beginAttempt(attemptAt, events, limit, attempt === 0, name,
        target && { automationId: target, payload })) break
      attempted = true
      if (quotaBatch && attempt === 0) log(`路由 ${name} 接近小时限额，合并提醒「还有 ${events.length} 条」。`)
      const result = await postRoute(route, payload, events)
      if (result.ok) {
        const deliveredAt = now()
        state.deliver(name, deliveredAt, events, source.deliveryCheckpoints, result.receipt)
        expediteOnDeliverySuccess(route, deliveredAt, attemptAt)
        return true
      }
      reason = result.reason
      if (orca) {
        const failedTime = now()
        const retryable = Boolean(result.request_id || result.unsent)
        // A request ID is checked again under that ID; a batch that never reached Orca is sent again later.
        const batchId = state.failVerification(name, events[0], retryable, failedTime + VERIFY_DELAY_MS, result)
        if (batchId && retryable) failedAt.set(batchId, failedTime)
        log(`路由 ${name} 投递未获 Accepted 回执（${reason}），共 ${events.length} 条${result.unsent ? '，稍后重新投递' : ''}。`)
        return false
      }
      ambiguous = result.ambiguous === true
      if (update || !result.retryable || attempt === MAX_RETRIES ||
          state.attempts(now(), name) >= limit || result.retryDelay > 4_000) break
      const delay = Math.max(500 * 2 ** attempt, result.retryDelay ?? 0)
      if (now() + delay + postTimeoutMs > deadline) break
      log(`路由 ${name} 投递失败（${reason}），${delay} 毫秒后重试。`)
      await pause(delay, undefined, { signal })
    }
    if (!attempted) return true
    if (target) {
      const failedTime = now()
      const batchId = state.failVerification(name, events[0], ambiguous, failedTime + VERIFY_DELAY_MS)
      if (batchId && ambiguous) failedAt.set(batchId, failedTime)
    }
    const next = target ? ambiguous ? '待核实' : '待确认' : '留在处理中'
    log(`路由 ${name} 投递失败（${reason}），${events.length} 条${next}。`)
    return false
  }

  async function drainRoute(route) {
    const { name } = route
    const limits = routeBatch(route)
    const canAggregate = matchesRoute(route, { type: 'overflow' })
    const deadline = now() + DELIVERY_WINDOW_MS
    const active = new Map()
    let failures = 0
    let rejected
    const activeConflicts = (group) => {
      if (active.has(group.key)) return true
      for (const { blockingKeys } of active.values()) {
        if (group.orderKeys.some((key) => blockingKeys.has(key))) return true
      }
      return false
    }
    while (true) {
      while (!rejected && active.size < CONCURRENT_CONVERSATIONS && now() + postTimeoutMs <= deadline) {
        const group = readyBatches(route).find((candidate) => !activeConflicts(candidate))
        if (!group) break
        const remaining = HOUR_LIMIT - state.attempts(now(), name)
        if (remaining <= 0) {
          const deferred = state.defer(name)
          if (deferred) log(`路由 ${name} 已达小时限额，新暂缓 ${deferred} 条。`)
          break
        }
        const { key, rows, update, deferred, dueAt, conversationKey } = group
        if (dueAt > now()) break
        const quotaBatch = !update && canAggregate && (remaining === 1 || deferred)
        const size = quotaBatch && !route.orca ? MAX_BATCH : limits.maxMessages
        const events = rows.slice(0, size).map(({ message }) => message)
        const wire = events.map((message) => publicEvent(notificationEvent(message)))
        const overflow = quotaBatch || (canAggregate && events.length > 1)
        const primary = conversationKey ? wire.find(({ type }) => type === 'mentioned' || type === 'bot_mentioned') : undefined
        const payload = update ? updatePayload(wire) : notificationPayload(wire, overflow, primary)
        if (conversationKey) {
          if (update) payload.messages = wire.toSorted((left, right) => left.time.localeCompare(right.time))
          if (wire[0].type.startsWith('bot_')) {
            payload.mark_route = name
            const previous = state.previousDelivery(name, conversationKey, verificationTarget(route))
            if (previous) payload.previous_delivery = previous
          }
        }
        const limit = !update && canAggregate && !quotaBatch ? HOUR_LIMIT - 1 : HOUR_LIMIT
        const blockingKeys = new Set(events.flatMap((message) => blockingOrderKeys(message)))
        const entry = { blockingKeys }
        entry.promise = tryDelivery(route, events, payload, quotaBatch, limit, update, deadline)
          .then((delivered) => { if (!delivered) failures += 1 }, (error) => { rejected ??= error })
          .finally(() => active.delete(key))
        active.set(key, entry)
        if (state.attempts(now(), name) >= limit) break
      }
      if (!active.size) break
      await Promise.race([...active.values()].map(({ promise }) => promise))
    }
    if (rejected) throw rejected
    return failures
  }

  async function deliverToRoutes(targets, deliver) {
    // Wait for every delivery before propagating an interruption or a state error.
    const results = await Promise.allSettled(targets.map(deliver))
    const failure = results.find(({ status }) => status === 'rejected')
    if (failure) throw failure.reason
    return results.reduce((total, { value }) => total + value, 0)
  }

  async function flush(targets = routes) {
    if (!enabled) return 0
    state.clearOldAttempts(now())
    return deliverToRoutes(targets, drainRoute)
  }

  function nextDeliveryAt(targets = routes) {
    let next = Infinity
    for (const route of targets) {
      const { name } = route
      const groups = readyBatches(route)
      if (!groups.length) continue
      if (state.attempts(now(), name) >= HOUR_LIMIT) {
        if (groups.some(({ rows }) => rows.some(({ deferred }) => !deferred))) return 0
        continue
      }
      next = Math.min(next, groups[0].dueAt)
    }
    return next
  }

  function start() {
    if (enabled) {
      const interrupted = state.settleInterrupted()
      if (interrupted) log(`发现 ${interrupted} 条处理中消息，已标待确认。`)
      if (orcaEnabled) state.settleInterruptedOrca(ORCA_MAX_CHECKS)
      for (const { name, automationId } of routes) {
        if (automationId) state.adoptInterrupted(name, automationId, now(), (event) =>
          event.type === 'chat_update' || event.type === 'thread_update' ? updatePayload([event]) : publicEvent(event))
      }
    }
  }

  async function replay(route, batch) {
    const { name } = route
    signal.throwIfAborted()
    const attemptAt = now()
    if (!state.beginReplay(attemptAt, name, batch, HOUR_LIMIT)) return 'deferred'
    const result = await postRoute(route, batch.payload, batch.events)
    if (result.ok) {
      const deliveredAt = now()
      state.deliver(name, deliveredAt, batch.events, source.deliveryCheckpoints)
      clearBatchTracking(batch.id)
      expediteOnDeliverySuccess(route, deliveredAt, attemptAt)
      log(`路由 ${name} 补投已送达 ${batch.events.length} 条。`)
      return 'delivered'
    }
    const failedTime = now()
    const ambiguous = result.ambiguous === true
    state.failVerification(name, batch.events[0], ambiguous, failedTime + VERIFY_DELAY_MS)
    if (ambiguous) failedAt.set(batch.id, failedTime)
    else clearBatchTracking(batch.id)
    log(`路由 ${name} 补投${ambiguous ? '结果待核实' : '失败'}，共 ${batch.events.length} 条。`)
    return ambiguous ? 'pending' : 'failed'
  }

  function historyFor(route, since) {
    return route.waker ? route.waker.verify(route, since) : readHistory(route.automationId, since)
  }

  async function verify(route) {
    const { name, automationId, replayOrca } = route
    if (replayOrca || route.waker?.id === 'orca-send') {
      const target = verificationTarget(route)
      const due = state.dueBatches(name, target, now()).sort((left, right) => left.id - right.id)
      if (!due.length) return
      const pending = pendingOrderIndex(route, target)
      let processed = 0
      let settled = false
      for (const batch of due) {
        if (processed >= CONCURRENT_CONVERSATIONS) break
        const { orcaUnsent: resend, orcaChecks: checks } = batch
        if (!resend && (!batch.orcaRequestId || !batch.orcaInput)) continue
        if (hasEarlierPending(pending, batch)) continue
        const attemptAt = now()
        if (!state.beginOrcaCheck(attemptAt, name, batch, HOUR_LIMIT, ORCA_MAX_CHECKS)) continue
        processed += 1
        // Nothing of an unsent batch reached Orca, so it is sent afresh; any other batch is only checked under its request ID.
        const result = resend ? await postRoute(route, batch.payload, batch.events) :
          route.waker ? await route.waker.verify(batch, batch.from) : await replayOrca(batch.orcaInput, batch.orcaRequestId)
        const action = resend ? '重新投递' : '重放核实'
        if (result.ok) {
          const deliveredAt = now()
          state.deliver(name, deliveredAt, batch.events, source.deliveryCheckpoints, result.receipt)
          clearBatchTracking(batch.id)
          removePending(pending, batch.id)
          settled = true
          expediteOnDeliverySuccess(route, deliveredAt, attemptAt)
          log(`路由 ${name} ${action}已获 Accepted 回执，共 ${batch.events.length} 条。`)
          continue
        }
        // A timeout or a request Orca still holds is checked again later, with a growing delay and a bounded count.
        const failedTime = now()
        const again = Boolean(result.ambiguous || result.request_id || result.unsent) && checks + 1 < ORCA_MAX_CHECKS
        const delay = VERIFY_DELAY_MS * 2 ** (checks + 1)
        state.failVerification(name, batch.events[0], again, failedTime + (again ? delay : 0), result)
        if (again) failedAt.set(batch.id, failedTime)
        else {
          clearBatchTracking(batch.id)
          removePending(pending, batch.id)
          settled = true
        }
        log(`路由 ${name} ${action}未获 Accepted 回执（${result.reason ?? '原因不明'}），共 ${batch.events.length} 条，` +
          `${again ? `${delay / 60_000} 分钟后再试（第 ${checks + 1}/${ORCA_MAX_CHECKS} 次）` : '留待人工核实'}。`)
      }
      if (settled) onDeliveryReady?.(name)
      return
    }
    if (!automationId || !(route.waker?.verify || readHistory)) return
    const due = state.dueBatches(name, automationId, now()).sort((left, right) => left.id - right.id)
    const late = state.lateBatches(name, automationId, now())
    if (!due.length && !late.length) return
    const history = await historyFor(route, Math.min(...[...due, ...late].map(({ from }) => from)))
    let settled = false
    for (const { message_id } of late) {
      if (!history?.received.has(message_id)) continue
      const createdAt = history.runTimes?.get(message_id)
      const note = createdAt ? `Orca Webhook 运行建档于 ${isoTime(createdAt)}` : 'Orca Webhook 运行记录包含该消息。'
      state.resolveFailure(name, message_id, 'verified', 'message-hub', note, now(), true)
    }
    for (const id of new Set(late.map((row) => row.id))) state.deferLateCheck(id, now() + VERIFY_DELAY_MS)
    const pending = due.length ? pendingOrderIndex(route, automationId) : []
    const replays = []
    for (const batch of due) {
      const evidence = deliveryEvidence(history, batch)
      if (evidence === 'received') {
        const deliveredAt = now()
        state.deliver(name, deliveredAt, batch.events, source.deliveryCheckpoints)
        clearBatchTracking(batch.id)
        removePending(pending, batch.id)
        settled = true
        expediteOnDeliverySuccess(route, deliveredAt, deliveredAt)
        log(`路由 ${name} 核实已送达 ${batch.events.length} 条。`)
      } else if (evidence === 'absent' && batch.resent) {
        state.failVerification(name, batch.events[0], false, now())
        clearBatchTracking(batch.id)
        removePending(pending, batch.id)
        settled = true
        log(`路由 ${name} 补投后核实未送达 ${batch.events.length} 条，留待人工检查。`)
      } else {
        state.deferVerification(batch.id, now() + VERIFY_DELAY_MS)
        if (evidence === 'absent' && !hasEarlierPending(pending, batch)) replays.push(batch)
      }
    }
    // Bound each sweep and give batches skipped by the delivery quota another chance later.
    await deliverToRoutes(replays.slice(0, CONCURRENT_CONVERSATIONS), async (batch) => {
      const outcome = await replay(route, batch)
      if (outcome === 'delivered' || outcome === 'failed') settled = true
      return 0
    })
    if (settled) onDeliveryReady?.(name)
  }

  async function replayHeld(route, batch) {
    if (!(route.waker?.verify || readHistory) || batch.automationId !== route.automationId) return 'unavailable'
    if (now() < batch.nextCheck) return 'waiting'
    const evidence = deliveryEvidence(await historyFor(route, batch.from), batch)
    if (evidence === 'received') state.deliver(route.name, now(), batch.events, source.deliveryCheckpoints)
    if (evidence !== 'absent') return evidence
    return replay(route, batch)
  }

  async function handleLoginExpiry(checked) {
    source.reset?.()
    const isNew = !loginExpiry
    if (isNew) {
      loginExpiry = { time: isoTime(checked) }
      if (enabled) state.set('loginExpiry', loginExpiry)
      log('飞书用户登录失效，暂停搜索，每 10 分钟复查。')
    }
    const payload = { type: 'login_expired', time: loginExpiry.time }
    await deliverNotice(payload, `login_expired:${loginExpiry.time}`, loginExpiry, isNew)
    return { complete: false, failures: 0, loginExpired: true }
  }

  function notify({ type, channel, reason }) {
    const payload = { type, channel, reason, time: isoTime(now()) }
    return deliverNotice(payload, channelNoticeId(payload))
  }

  async function deliverNotice(payload, id, expiry = {}, isNew = true) {
    const targets = matchingRoutes(payload)
    if (enabled && isNew && !targets.length) log(`${payload.type} 没有匹配的路由。`)
    await deliverToRoutes(targets, async (route) => {
      const { name, orca } = route
      const target = verificationTarget(route)
      signal.throwIfAborted()
      const attemptAt = now()
      if (!state.beginNotice(attemptAt, HOUR_LIMIT, name, expiry, id, payload, target)) return 0
      const event = { message_id: id }
      const result = await postRoute(route, payload, [event])
      if (result.ok) {
        const deliveredAt = now()
        state.deliver(name, deliveredAt, [event], undefined, result.receipt)
        expediteOnDeliverySuccess(route, deliveredAt, attemptAt)
      } else if (target) {
        const failedTime = now()
        const retryable = orca ? Boolean(result.request_id || result.unsent) : result.ambiguous === true
        const batchId = state.failVerification(name, event, retryable, failedTime + VERIFY_DELAY_MS, orca ? result : undefined)
        if (batchId && retryable) failedAt.set(batchId, failedTime)
      }
      const label = payload.type === 'login_expired' ? '登录失效' : '网页通道'
      log(`路由 ${name} ${label}提醒${result.ok ? '已送达' : '未获成功响应'}。`)
      return 0
    })
  }

  function recoverLogin() {
    if (!loginExpiry) return
    if (enabled) state.set('loginExpiry', null)
    loginExpiry = null
    log('飞书用户登录已恢复，继续搜索。')
  }

  async function pollRound(onRequest, canRequest, canPollSubscription) {
    signal.throwIfAborted()
    const started = now()
    const checked = Math.floor(started / 1000) * 1000
    if (enabled) state.subscriptions.prune(checked)
    let complete
    try {
      const auth = initialized ? await source.health() : await source.init()
      initialized = true
      const changed = source.watchGroups?.(orcaEnabled ? started : checked)
      if (changed) state.configureWatchGroups(changed.groups, changed.added, matchNames)
      if (cursor === null) {
        recoverLogin()
        baseline = cursor = orcaEnabled ? started : checked
        if (enabled) {
          state.initialize(baseline, { ownerId: auth.ownerId, appId: auth.appId })
          state.set('login', { status: 'local_ready', at: isoTime(checked) })
        }
        log(`首次游标 ${isoTime(cursor)}${enabled ? '' : '（预览）'}。`)
        return { complete: true, failures: 0 }
      }
      if (!source.scanning && checked <= cursor) {
        if (loginExpiry) return { complete: false, failures: 0, loginExpired: true }
      }
      const searched = source.scanning || checked > cursor
      const subscriptions = enabled ? state.subscriptions.list(checked) : []
      const round = { auth, checked, baseline, cursor, pageLimit, onRequest, canRequest, canPollSubscription, subscriptions }
      complete = true
      for (;;) {
        const { events, cursors } = await source.poll(round)
        if (cursors.done) break
        if (cursors.complete === false) complete = false
        if (enabled) admit(events, cursors.time, cursors.checkpoints, cursors.subscriptions)
        else for (const event of events) {
          log(`${event.id} ${event.sender.id} ${event.time}`)
          previewSeen.set(event.id, Date.parse(event.time))
        }
        if (cursors.time !== undefined) {
          cursor = cursors.time
          for (const [id, time] of previewSeen) if (time < cursor - LOOKBACK_MS) previewSeen.delete(id)
        }
        if (!cursors.more) break
      }
      if (searched && enabled) {
        state.set('login', { status: 'verified', at: isoTime(checked) })
      }
    } catch (error) {
      if (error instanceof LarkError) {
        const status = error.kind === 'invalid' ? (['setup', 'identity'].includes(error.outcome) ? error.outcome : 'transient') : error.kind
        if (enabled) state.set('login', { status: status === 'auth' ? 'invalid' : status,
          at: isoTime(checked), reason: error.message })
        if (watchLogin && error.kind === 'auth') return handleLoginExpiry(checked)
        if (loginExpiry && status === 'transient') {
          log(error.message)
          return { complete: false, failures: 0, loginExpired: true }
        }
      }
      throw error
    }
    recoverLogin()
    return { complete, failures: backgroundDelivery ? 0 : await flush() }
  }

  async function poll() {
    let requests = 0
    try {
      return await pollRound(() => { requests += 1 }, () => requests < MAX_SOURCE_REQUESTS,
        () => requests < MAX_SOURCE_REQUESTS - 2 * SEARCH_TYPES.length * pageLimit)
    } finally {
      log(`本轮飞书请求 ${requests} 次。`)
    }
  }

  async function reportLoginExpired(checked = now(), detail = null) {
    const status = detail?.errorKind === 'auth_scope' ? 'permissions' : 'invalid'
    if (enabled) {
      state.set('login', {
        status,
        at: isoTime(checked),
        ...(detail?.error ? { reason: detail.error } : {})
      })
    }
    if (detail?.errorKind === 'auth_scope') {
      return { complete: false, failures: 0, loginExpired: false, permissionsMissing: true }
    }
    if (!watchLogin) {
      return { complete: false, failures: 0, loginExpired: true }
    }
    return handleLoginExpiry(checked)
  }

  // Bot sources own no resources to close; the daemon still closes every checker before it reloads.
  return { start, poll, notify, flush, nextDeliveryAt, verify, replayHeld, onSystemResume, reportLoginExpired,
    close: () => source.close?.(),
    listen: source.listen && (() => source.listen(admit)) }
}

export function legacyReplayInfo(rows) {
  const events = rows.map(({ event }) => event)
  if (events.some(({ type, time, message_id }) =>
    !SEARCH_TYPES.includes(type) || !Number.isFinite(Date.parse(time)) || !isMessageId(message_id))) {
    throw new StateError('一次性合并补投只支持带有效编号和时间的点名与私聊。')
  }
  const payload = {
    ...notificationPayload(events, true),
    event_types: [...new Set(events.map(({ type }) => type))],
    resent: true,
    reason: '补发此前投递结果待确认的消息'
  }
  return {
    payload,
    from: Math.min(...rows.map(({ event, queuedAt }) => queuedAt ?? Date.parse(event.time))),
    nextCheck: Math.max(...rows.map(({ event, queuedAt }) => queuedAt ?? Date.parse(event.time))) + VERIFY_DELAY_MS
  }
}
