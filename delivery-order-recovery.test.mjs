import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createChecker, createRouteWaiter, createSleepWatcher,
  SLEEP_GAP_MS, WAKE_EXPEDITE_COOLDOWN_MS, WAKE_SETTLE_MS
} from './bridge.mjs'
import { LarkError } from './lark.mjs'
import { hubMessage } from './message.mjs'
import { orcaSendWaker } from './orca-delivery.mjs'
import { configureRoutes } from './routes.mjs'
import { openState, VERIFY_DELAY_MS } from './state.mjs'

const signal = new AbortController().signal
const MINUTE = 60_000
const botId = '11111111-2222-3333-4444-555555555555'
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const homeChat = uuid(1)
const inboxChat = uuid(2)
const automationId = uuid(9)
const owner = 'ou_owner'

function dmEvent(id, chat = 'oc_dm_a', time = 0) {
  return {
    type: 'direct_message',
    chat_id: chat,
    message_id: `om_${id}`,
    sender_open_id: `ou_${chat}`,
    time: new Date(Date.parse('2026-12-20T10:00:00.000Z') + time).toISOString(),
    message_link: `https://example.invalid/${id}`
  }
}

function groupEvent(id, { type = 'mentioned', chat = 'oc_group_a', thread, root, time = 0 } = {}) {
  return {
    type,
    chat_id: chat,
    message_id: `om_${id}`,
    ...(thread && { thread_id: thread }),
    ...(root && { root_id: root }),
    sender_open_id: 'ou_sender',
    time: new Date(Date.parse('2026-12-20T10:00:00.000Z') + time).toISOString(),
    message_link: `https://example.invalid/${id}`
  }
}

function orcaHarness(t, { types, wakeSettleMs = WAKE_SETTLE_MS, wakeCooldownMs = WAKE_EXPEDITE_COOLDOWN_MS } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-order-orca-'))
  const clock = { time: Date.parse('2026-12-20T10:00:00.000Z') }
  const sent = []
  const verified = []
  const logs = []
  const deliveryWakes = []
  const verifyWakes = []
  let failNext = new Map()
  let failVerify = new Map()
  let onDeliver = null
  let state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const [config] = configureRoutes({
    routes: [{ name: 'orca-main', orcaBot: `bot:${botId}`, orcaInboxChat: inboxChat, ...(types && { types }) }]
  })
  const waker = {
    id: 'orca-send',
    capabilities: { batch_max: 10 },
    async deliver({ payload, messages, persist }) {
      const ids = payload.message_ids ?? (payload.message_id ? [payload.message_id] : [payload.type])
      const key = ids[0]
      if (onDeliver) {
        const custom = await onDeliver({ payload, messages, persist, key })
        if (custom) return custom
      }
      const mode = failNext.get(key)
      if (mode) {
        if (typeof mode === 'object' && mode.remaining > 1) mode.remaining -= 1
        else failNext.delete(key)
        const kind = typeof mode === 'object' ? mode.kind : mode
        if (kind === 'timeout') {
          const reqId = `req_${key}`
          persist({ requestId: reqId, text: key })
          return { ok: false, retryable: true, ambiguous: true, request_id: reqId, reason: 'Orca 命令超时' }
        }
        if (kind === 'unsent') {
          return { ok: false, retryable: true, ambiguous: true, unsent: true, reason: '飞书原文读取失败。' }
        }
        return { ok: false, retryable: false, ambiguous: false, reason: 'permanent failure' }
      }
      sent.push({ key, ids, payload, at: clock.time })
      return { ok: true, receipt: { requestId: `ok_${sent.length}`, messageId: `msg_${sent.length}` } }
    },
    async verify(batch) {
      const ids = batch.payload.message_ids ?? (batch.payload.message_id ? [batch.payload.message_id] : [batch.payload.type])
      const key = ids[0]
      verified.push({ id: batch.id, key, requestId: batch.orcaRequestId, at: clock.time })
      const mode = failVerify.get(key)
      if (mode) {
        if (typeof mode === 'object' && mode.remaining > 1) mode.remaining -= 1
        else failVerify.delete(key)
        const kind = typeof mode === 'object' ? mode.kind : mode
        if (kind === 'permanent') return { ok: false, retryable: false, ambiguous: false, reason: 'hard fail' }
        return { ok: false, retryable: true, ambiguous: true, request_id: batch.orcaRequestId, reason: 'Orca 仍在处理原请求' }
      }
      sent.push({ key, ids, payload: batch.payload, at: clock.time, via: 'verify' })
      return { ok: true, receipt: { requestId: batch.orcaRequestId, messageId: `msg_${sent.length}` } }
    }
  }
  const route = { ...config, waker }
  let pendingEvents = []
  function build() {
    const source = {
      init: async () => ({ ownerId: owner }),
      health: async () => ({ ownerId: owner }),
      async poll() {
        const events = pendingEvents
        pendingEvents = []
        return { events, cursors: { time: clock.time, more: false } }
      }
    }
    const checker = createChecker({
      state, source, signal, routes: [route], now: () => clock.time,
      log: (line) => logs.push(line),
      postTimeoutMs: 4000,
      batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 },
      onDeliveryReady: (name) => deliveryWakes.push({ name, at: clock.time }),
      onVerifyReady: (name) => verifyWakes.push({ name, at: clock.time }),
      wakeSettleMs,
      wakeCooldownMs
    })
    checker.start()
    return checker
  }
  let checker = build()
  return {
    clock, route, sent, verified, logs, deliveryWakes, verifyWakes,
    failNext, failVerify,
    setOnDeliver: (fn) => { onDeliver = fn },
    get checker() { return checker },
    get state() { return state },
    admit(...events) {
      state.admit(events.map((e) => hubMessage(e, owner)), undefined, [], () => [route.name], clock.time)
    },
    receive(...events) {
      pendingEvents.push(...events.map((e) => hubMessage(e, owner)))
    },
    restart() {
      state.close()
      state = openState(directory, true)
      checker = build()
      return checker
    }
  }
}

test('same-conversation newer message waits behind pending Orca batch while other conversations deliver immediately', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  // M1 in DM A times out and enters pending verification.
  h.failNext.set('om_m1', 'timeout')
  h.admit(dmEvent('m1', 'oc_dm_a', 1000))
  await h.checker.flush()
  assert.equal(h.sent.length, 0)
  assert.equal(h.state.counts('orca-main').unconfirmed, 1)

  // M2 in DM A and M3 in DM B arrive while M1 is pending.
  h.clock.time += 10_000
  h.admit(dmEvent('m2', 'oc_dm_a', 11_000), dmEvent('m3', 'oc_dm_b', 12_000))
  await h.checker.flush()

  // M3 (DM B) delivered immediately; M2 (DM A) is held back behind M1.
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m3'])
  assert.equal(h.state.counts('orca-main').queued, 1)
  assert.equal(h.checker.nextDeliveryAt(), Infinity)

  // M3's delivery after M1's failure also expedited M1's verification and woke verify!
  assert.equal(h.verifyWakes.length, 1)
  assert.equal(h.state.dueBatches('orca-main', `orca:bot:${botId}:home`, h.clock.time).length, 1)

  // Survives restart: M2 stays blocked until verify settles M1.
  h.restart()
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m3'])

  // Verify settles M1 -> wakes delivery -> flush delivers M2 in strict order (M1 before M2).
  await h.checker.verify(h.route)
  assert.equal(h.deliveryWakes.length, 1)
  assert.ok(h.checker.nextDeliveryAt() <= h.clock.time)
  await h.checker.flush()

  assert.deepEqual(h.sent.map((item) => item.key), ['om_m3', 'om_m1', 'om_m2'])
  assert.deepEqual(h.verified.map((item) => item.requestId), ['req_om_m1'])
  assert.equal(h.state.counts('orca-main').delivered, 3)
})

test('top-level group message blocks same-group messages and replies rooted at it, without blocking other threads', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  // Top-level message om_root in group A fails as unsent.
  h.failNext.set('om_root', 'unsent')
  h.admit(groupEvent('root', { type: 'chat_update', chat: 'oc_group_a', time: 1000 }))
  await h.checker.flush()
  assert.equal(h.sent.length, 0)

  h.clock.time += 5000
  h.admit(
    // Same group top-level message -> must wait
    groupEvent('top2', { type: 'chat_update', chat: 'oc_group_a', time: 6000 }),
    // Reply to om_root carrying both thread_id and root_id -> must wait
    groupEvent('reply_root', { type: 'thread_update', chat: 'oc_group_a', thread: 'omt_new', root: 'om_root', time: 7000 }),
    // Reply to om_root carrying only root_id -> must wait
    groupEvent('reply_root_only', { type: 'mentioned', chat: 'oc_group_a', root: 'om_root', time: 8000 }),
    // Unrelated thread in the same group -> must NOT be blocked
    groupEvent('other_thread', { type: 'thread_update', chat: 'oc_group_a', thread: 'omt_other', root: 'om_old', time: 9000 })
  )
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_other_thread'])

  // Settle om_root (expedited by om_other_thread's delivery) -> all blocked same-conversation items unlock.
  await h.checker.verify(h.route)
  await h.checker.flush()
  const order = h.sent.map((item) => item.key)
  assert.equal(order[0], 'om_other_thread')
  assert.equal(order[1], 'om_root')
  assert.deepEqual(new Set(order.slice(2)), new Set(['om_top2', 'om_reply_root', 'om_reply_root_only']))
})

test('doc comments and card actions order within their own thread/card without blocking unrelated items', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  const comment = (id, commentId) => ({
    type: 'bot_doc_comment',
    message_id: `om_${id}`,
    file_token: 'doc_1',
    file_type: 'docx',
    comment_id: commentId,
    reply_id: `reply_${id}`,
    notice_type: 'add_reply',
    sender_open_id: 'ou_user',
    time: new Date(h.clock.time).toISOString()
  })
  const card = (id, cardId) => ({
    type: 'bot_card_action',
    chat_id: 'oc_group_card',
    message_id: `om_${id}`,
    card_message_id: cardId,
    action: { value: id },
    sender_open_id: 'ou_user',
    time: new Date(h.clock.time).toISOString()
  })

  h.failNext.set('om_c1', 'timeout')
  h.failNext.set('om_k1', 'timeout')
  h.admit(comment('c1', 'cmt_1'), card('k1', 'card_1'))
  await h.checker.flush()
  assert.equal(h.sent.length, 0)

  h.clock.time += 2000
  h.admit(comment('c2', 'cmt_1'), comment('c3', 'cmt_2'), card('k2', 'card_1'), card('k3', 'card_2'))
  await h.checker.flush()
  assert.deepEqual(new Set(h.sent.map((item) => item.key)), new Set(['om_c3', 'om_k3']))

  await h.checker.verify(h.route)
  await h.checker.flush()
  const keys = h.sent.map((item) => item.key)
  assert.ok(keys.indexOf('om_c1') < keys.indexOf('om_c2'))
  assert.ok(keys.indexOf('om_k1') < keys.indexOf('om_k2'))
})

test('exhausted Orca retries transition to failed and automatically unblock queued same-conversation messages', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  h.failNext.set('om_m1', 'timeout')
  h.failVerify.set('om_m1', { kind: 'pending', remaining: 10 })
  h.admit(dmEvent('m1', 'oc_dm_a', 1000))
  await h.checker.flush()

  h.admit(dmEvent('m2', 'oc_dm_a', 2000))
  await h.checker.flush()
  assert.equal(h.sent.length, 0)

  // First 4 verify checks keep M1 pending -> M2 stays blocked.
  for (let i = 0; i < 4; i += 1) {
    h.clock.time += 16 * MINUTE
    await h.checker.verify(h.route)
    await h.checker.flush()
    assert.equal(h.sent.length, 0)
  }

  // 5th check exhausts ORCA_MAX_CHECKS -> batch becomes failed, waking delivery and unblocking M2.
  h.clock.time += 32 * MINUTE
  await h.checker.verify(h.route)
  assert.equal(h.deliveryWakes.length, 1)
  assert.equal(h.state.verificationCounts('orca-main', h.clock.time).resendFailed, 1)
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m2'])
})

test('in-flight 5th Orca check still blocks same-conversation messages until it finishes or fails after restart', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  h.failNext.set('om_m1', 'timeout')
  h.failVerify.set('om_m1', { kind: 'pending', remaining: 4 })
  h.admit(dmEvent('m1', 'oc_dm_a', 1000))
  await h.checker.flush()
  h.admit(dmEvent('m2', 'oc_dm_a', 2000))

  for (let i = 0; i < 4; i += 1) {
    h.clock.time += 16 * MINUTE
    await h.checker.verify(h.route)
  }

  // Pause the 5th check mid-flight while orca_checks === 5 and m.status === 'processing'.
  let releaseCheck
  const checkStarted = new Promise((resolve) => {
    const origVerify = h.route.waker.verify
    h.route.waker.verify = async (batch) => {
      resolve()
      await new Promise((done) => { releaseCheck = done })
      return origVerify(batch)
    }
  })

  h.clock.time += 32 * MINUTE
  const verifyPromise = h.checker.verify(h.route)
  await checkStarted

  // While the 5th check is in-flight, M2 must still be blocked!
  assert.equal(h.checker.nextDeliveryAt(), Infinity)
  await h.checker.flush()
  assert.equal(h.sent.length, 0)

  // Let the 5th check succeed -> M1 delivers, then M2 unlocks and delivers second.
  releaseCheck()
  await verifyPromise
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m1', 'om_m2'])
})

test('system notices neither block nor get blocked by conversation traffic, and successful notices trigger recovery', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  // Pending channel_degraded notice must NOT block normal DM delivery.
  h.failNext.set('channel_degraded', 'timeout')
  await h.checker.notify({ type: 'channel_degraded', channel: 'web', reason: 'network' })
  h.clock.time += 5000
  h.admit(dmEvent('m1', 'oc_dm_a', 5000))
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m1'])

  // Settle the channel notice.
  await h.checker.verify(h.route)
  assert.equal(h.sent.at(-1).key, 'channel_degraded')

  // Reverse: pending DM batch must NOT block a channel_degraded notice, and notice success expedites DM retry.
  h.clock.time += 5000
  h.failNext.set('om_m2', 'timeout')
  h.admit(dmEvent('m2', 'oc_dm_a', 10_000))
  await h.checker.flush()
  assert.equal(h.state.dueBatches('orca-main', `orca:bot:${botId}:home`, h.clock.time).length, 0)

  h.clock.time += 5000
  await h.checker.notify({ type: 'channel_degraded', channel: 'web', reason: 'protocol' })
  assert.equal(h.sent.at(-1).key, 'channel_degraded')
  // Successful notice proved route connectivity and expedited om_m2.
  assert.equal(h.state.dueBatches('orca-main', `orca:bot:${botId}:home`, h.clock.time).length, 1)
})

test('webhook route with automationId preserves per-conversation order and unblocks on delivered, failed, closed or held', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-order-webhook-'))
  const state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const clock = { time: Date.parse('2026-12-20T10:00:00.000Z') }
  const delivered = []
  const deliveryWakes = []
  let failIds = new Set(['om_w1', 'om_w3'])
  let historyReceived = new Set()
  const route = {
    name: 'hook',
    automationId,
    async post(payload) {
      const id = payload.message_id ?? payload.message_ids?.[0]
      if (failIds.has(id)) return { ok: false, retry: false, ambiguous: true, reason: 'timeout' }
      delivered.push(id)
      return { ok: true }
    }
  }
  const checker = createChecker({
    state,
    source: { init: async () => ({ ownerId: owner }), health: async () => ({ ownerId: owner }), poll: async () => ({ events: [], cursors: { done: true } }) },
    routes: [route],
    signal,
    now: () => clock.time,
    log() {},
    batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 },
    readHistory: async () => ({ received: historyReceived, oldestAt: 0 }),
    onDeliveryReady: (name) => deliveryWakes.push(name)
  })
  checker.start()

  // Scenario A: w1 ambiguous -> blocks w2 (same DM), allows w_other (other DM); w1 replay delivers -> unblocks w2.
  state.admit([dmEvent('w1', 'oc_dm_1', 1000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  state.admit([dmEvent('w2', 'oc_dm_1', 2000), dmEvent('w_other', 'oc_dm_2', 3000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  assert.deepEqual(delivered, ['om_w_other'])

  failIds.delete('om_w1')
  clock.time += VERIFY_DELAY_MS
  await checker.verify(route)
  assert.equal(deliveryWakes.length, 1)
  await checker.flush()
  assert.deepEqual(delivered, ['om_w_other', 'om_w1', 'om_w2'])

  // Scenario B: w3 ambiguous, replay also fails -> terminal failed + manual closed -> unblocks w4.
  clock.time += 1000
  state.admit([dmEvent('w3', 'oc_dm_1', 70_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  state.admit([dmEvent('w4', 'oc_dm_1', 71_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  assert.deepEqual(delivered, ['om_w_other', 'om_w1', 'om_w2'])

  // First verify replays w3 (fails ambiguously -> resent=1, pending); second verify confirms absent -> failed!
  clock.time += VERIFY_DELAY_MS
  await checker.verify(route)
  await checker.flush()
  assert.deepEqual(delivered, ['om_w_other', 'om_w1', 'om_w2'])

  clock.time += VERIFY_DELAY_MS
  await checker.verify(route)
  state.resolveFailure('hook', 'om_w3', 'closed', 'tester', 'manual close', clock.time)
  await checker.flush()
  assert.deepEqual(delivered, ['om_w_other', 'om_w1', 'om_w2', 'om_w4'])

  // Scenario C: held replay batch does NOT block newer messages in the same conversation.
  clock.time += 1000
  const w5 = dmEvent('w5', 'oc_dm_1', 200_000)
  state.admit([w5], undefined, [], () => ['hook'], clock.time)
  state.beginAttempt(clock.time, [w5], 150, true, 'hook')
  state.settleInterrupted()
  const rows = state.selectLegacyReplay('hook', [6])
  state.holdReplay('hook', { automationId, payload: w5, from: clock.time, nextCheck: clock.time + VERIFY_DELAY_MS }, rows)
  state.admit([dmEvent('w6', 'oc_dm_1', 201_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  assert.equal(delivered.at(-1), 'om_w6')

  // Scenario D: webhook route recovery expedites batches deferred past from + VERIFY_DELAY_MS while respecting the 60s window.
  clock.time += 1000
  failIds.add('om_w7')
  const w7Start = clock.time
  state.admit([dmEvent('w7', 'oc_dm_3', 210_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  // Immediately after failure (before from + VERIFY_DELAY_MS), another chat delivering keeps nextCheck at w7Start + 60s.
  clock.time += 5000
  state.admit([dmEvent('w_probe1', 'oc_dm_4', 215_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  assert.equal(state.dueBatches('hook', automationId, clock.time).length, 0)
  // After history was temporarily unavailable and deferred w7 beyond w7Start + 60s, a new delivery expedites it immediately.
  clock.time = w7Start + VERIFY_DELAY_MS
  const [w7Batch] = state.dueBatches('hook', automationId, clock.time)
  state.deferVerification(w7Batch.id, clock.time + 300_000)
  clock.time += 5000
  state.admit([dmEvent('w_probe2', 'oc_dm_4', 300_000)], undefined, [], () => ['hook'], clock.time)
  await checker.flush()
  assert.equal(state.dueBatches('hook', automationId, clock.time).length, 1)
})

test('plain webhook route without automationId serializes in-flight same-conversation batches without permanent deadlock', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-order-plain-hook-'))
  const state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const clock = { time: Date.parse('2026-12-20T10:00:00.000Z') }
  const started = []
  const finished = []
  let releaseFirst
  const firstInFlight = new Promise((resolve) => {
    // Route has no automationId (cannot auto-verify).
    const route = {
      name: 'plain',
      async post(payload) {
        const id = payload.message_id
        started.push(id)
        if (id === 'om_p1') {
          resolve()
          await new Promise((done) => { releaseFirst = done })
          finished.push(id)
          return { ok: false, retry: false, ambiguous: false, reason: 'http 500' }
        }
        finished.push(id)
        return { ok: true }
      }
    }
    t.plainRoute = route
  })
  const checker = createChecker({
    state,
    source: { init: async () => ({ ownerId: owner }), health: async () => ({ ownerId: owner }), poll: async () => ({ events: [], cursors: { done: true } }) },
    routes: [t.plainRoute],
    signal,
    now: () => clock.time,
    log() {},
    batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 1 }
  })
  checker.start()

  // Two messages in DM A (batch max 1 -> two separate sends) plus one in DM B.
  state.admit([
    dmEvent('p1', 'oc_dm_a', 1000),
    dmEvent('p2', 'oc_dm_a', 2000),
    dmEvent('p_other', 'oc_dm_b', 3000)
  ], undefined, [], () => ['plain'], clock.time)
  const flushPromise = checker.flush()
  await firstInFlight
  // While p1 is in-flight, p_other (DM B) can start concurrently, while p2 (DM A) must NOT start concurrently.
  assert.ok(!started.includes('om_p2'))
  releaseFirst()
  await flushPromise
  // Once p1 finishes (even with permanent failure on a non-verified webhook), p2 unlocks and delivers with no deadlock.
  assert.deepEqual(finished.filter((id) => id !== 'om_p_other'), ['om_p1', 'om_p2'])
  assert.ok(finished.includes('om_p_other'))
})

test('incident replay: post-wake shock is buffered, M2 waits behind backed-off M1, M3 expedites M1 then M2 follows in order', async (t) => {
  const h = orcaHarness(t, { wakeSettleMs: WAKE_SETTLE_MS, wakeCooldownMs: WAKE_EXPEDITE_COOLDOWN_MS })
  await h.checker.poll()

  // M1 fails initial send before sleep.
  h.failNext.set('om_m1', 'timeout')
  h.failVerify.set('om_m1', { kind: 'pending', remaining: 3 })
  h.admit(dmEvent('m1', 'oc_dm_a', 0))
  await h.checker.flush()

  // Drive M1 through 3 failed checks -> 8m backoff, then lid opens during short DarkWake.
  for (const minutes of [1, 2, 4]) {
    h.clock.time += minutes * MINUTE
    await h.checker.verify(h.route)
  }
  // Now M1 is in 8m backoff (next_check_ms = now + 8m).
  // M2 arrives in the SAME DM while M1 is backed off -> M2 waits behind M1.
  h.clock.time += 30_000
  h.admit(dmEvent('m2', 'oc_dm_a', 500_000))
  await h.checker.flush()
  assert.equal(h.sent.length, 0)

  // M3 arrives in ANOTHER DM -> delivers immediately, proving connectivity recovered and expediting M1!
  h.clock.time += 5000
  h.admit(dmEvent('m3', 'oc_dm_b', 505_000))
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m3'])
  assert.equal(h.verifyWakes.length, 1)

  // Verify immediately runs expedited M1 -> succeeds -> wakes delivery -> flush immediately sends M2!
  await h.checker.verify(h.route)
  assert.equal(h.deliveryWakes.length, 1)
  await h.checker.flush()
  assert.deepEqual(h.sent.map((item) => item.key), ['om_m3', 'om_m1', 'om_m2'])
})

test('connectivity recovery ignores concurrent pre-failure sends and throttles repeated failures on the same batch', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  // Start Conversation B BEFORE Conversation A fails, finish B AFTER A fails -> must NOT expedite A.
  let releaseB
  const bStarted = new Promise((resolve) => {
    h.setOnDeliver(async ({ key, persist }) => {
      if (key === 'om_b0') {
        resolve()
        await new Promise((done) => { releaseB = done })
        h.sent.push({ key, at: h.clock.time })
        return { ok: true, receipt: { requestId: 'ok_b0', messageId: 'msg_b0' } }
      }
      if (key === 'om_a1') {
        h.clock.time += 2000
        persist({ requestId: 'req_a1', text: 'a1' })
        return { ok: false, retryable: true, ambiguous: true, request_id: 'req_a1', reason: 'timeout' }
      }
      return null
    })
  })

  h.admit(dmEvent('b0', 'oc_dm_b', 0), dmEvent('a1', 'oc_dm_a', 1000))
  const flushPromise = h.checker.flush()
  await bStarted
  releaseB()
  await flushPromise
  h.setOnDeliver(null)

  const target = `orca:bot:${botId}:home`
  assert.equal(h.state.dueBatches('orca-main', target, h.clock.time).length, 0)
  assert.equal(h.verifyWakes.length, 0)

  // Now push a1 into 4m backoff, then send a fresh B1 started AFTER a1 failed -> expedites a1 once.
  h.failVerify.set('om_a1', { kind: 'pending', remaining: 10 })
  h.clock.time += VERIFY_DELAY_MS
  await h.checker.verify(h.route) // check 1 -> 2m backoff
  h.clock.time += 2 * MINUTE
  await h.checker.verify(h.route) // check 2 -> 4m backoff
  assert.equal(h.state.dueBatches('orca-main', target, h.clock.time).length, 0)

  h.clock.time += 5000
  h.admit(dmEvent('b1', 'oc_dm_b', 200_000))
  await h.checker.flush()
  assert.equal(h.state.dueBatches('orca-main', target, h.clock.time).length, 1)

  // Expedited check 3 runs and fails AGAIN (8m backoff). Another success 5s later must NOT re-expedite immediately!
  await h.checker.verify(h.route)
  assert.equal(h.verified.length, 3)
  h.clock.time += 5000
  h.admit(dmEvent('b2', 'oc_dm_b', 205_000))
  await h.checker.flush()
  assert.equal(h.state.dueBatches('orca-main', target, h.clock.time).length, 0)

  // After VERIFY_DELAY_MS (60s) cooldown, a new success CAN expedite check 4 (still 7m ahead of 8m backoff).
  h.clock.time += VERIFY_DELAY_MS
  h.admit(dmEvent('b3', 'oc_dm_b', 265_000))
  await h.checker.flush()
  assert.equal(h.state.dueBatches('orca-main', target, h.clock.time).length, 1)
})

test('onSystemResume buffers due batches against post-wake shock, expedites long backoff, and resists wake jitter', async (t) => {
  const h = orcaHarness(t, { wakeSettleMs: WAKE_SETTLE_MS, wakeCooldownMs: WAKE_EXPEDITE_COOLDOWN_MS })
  await h.checker.poll()
  const target = `orca:bot:${botId}:home`

  // Batch 1: fail and enter 1m backoff, then sleep past its due time -> wake must BUFFER by wakeSettleMs (15s).
  h.failNext.set('om_due', 'unsent')
  h.admit(dmEvent('due', 'oc_dm_due', 1000))
  await h.checker.flush()

  // Simulate 90s OS sleep: om_due would have been due at +60s, right at wake (+90s).
  h.clock.time += 90_000
  const wake1 = h.checker.onSystemResume(89_000)
  assert.deepEqual(wake1, { expedited: 0, deferred: 1, debounced: false })
  // Immediate duplicate wake from another waiter loop is debounced.
  assert.equal(h.checker.onSystemResume(89_000).debounced, true)
  // At wake + 1s (before settle window), verify does NOT waste a retry!
  h.clock.time += 1000
  await h.checker.verify(h.route)
  assert.equal(h.sent.length, 0)
  // After wakeSettleMs (15s), om_due retries and succeeds!
  h.clock.time += WAKE_SETTLE_MS - 1000
  await h.checker.verify(h.route)
  assert.deepEqual(h.sent.map((item) => item.key), ['om_due'])

  // Batch 2: drive into 16m backoff (4 failed checks), then simulate wake jitter and real wake.
  h.failNext.set('om_long', 'timeout')
  h.failVerify.set('om_long', { kind: 'pending', remaining: 4 })
  h.admit(dmEvent('long', 'oc_dm_long', 200_000))
  await h.checker.flush()
  for (const minutes of [1, 2, 4, 8]) {
    h.clock.time += minutes * MINUTE
    await h.checker.verify(h.route)
  }
  const fail4At = h.clock.time
  // Now in 16m backoff (next_check_ms = fail4At + 16m).
  // Rapid sleep/wake jitter 20s later cannot pull it earlier than fail4At + wakeCooldownMs (2m).
  h.clock.time = fail4At + 20_000
  const wake2 = h.checker.onSystemResume(19_000)
  assert.deepEqual(wake2, { expedited: 1, deferred: 0, debounced: false })
  assert.equal(h.state.pendingVerificationBatches('orca-main', target, 5)[0].nextCheck, fail4At + WAKE_EXPEDITE_COOLDOWN_MS)

  // Another rapid wake 30s later changes nothing (does not bypass cooldown or burn checks).
  h.clock.time = fail4At + 50_000
  const wake3 = h.checker.onSystemResume(29_000)
  assert.deepEqual(wake3, { expedited: 0, deferred: 0, debounced: false })
  await h.checker.verify(h.route)
  assert.equal(h.verified.length, 4)

  // Once cooldown elapses (2m instead of 16m!), verify runs the 5th check and succeeds!
  h.clock.time = fail4At + WAKE_EXPEDITE_COOLDOWN_MS
  await h.checker.verify(h.route)
  assert.equal(h.verified.length, 5)
  assert.equal(h.sent.at(-1).key, 'om_long')
  assert.equal(h.state.counts('orca-main').delivered, 2)
})

test('sleep watcher and route waiter detect sleep overshoot and support immediate wake without false resume', async () => {
  let time = 1000
  const resumes = []
  const pause = async (ms, _value, { signal: waitSignal } = {}) => {
    if (waitSignal?.aborted) throw waitSignal.reason
    time += ms + nextExtra
    nextExtra = 0
  }
  let nextExtra = 0
  const watcher = createSleepWatcher({ now: () => time, pause, onResume: (gap) => resumes.push(gap) })
  await watcher.wait(1000, signal)
  assert.deepEqual(resumes, [])
  nextExtra = SLEEP_GAP_MS
  await watcher.wait(1000, signal)
  assert.deepEqual(resumes, [SLEEP_GAP_MS])

  // Route waiter: wake() before wait returns immediately; wake() during wait aborts cleanly with no false resume.
  const routeResumes = []
  let releasePause
  const waiter = createRouteWaiter(signal, {
    now: () => time,
    pause: (ms, _value, { signal: waitSignal }) => new Promise((resolve, reject) => {
      const onAbort = () => reject(waitSignal.reason)
      waitSignal.addEventListener('abort', onAbort, { once: true })
      releasePause = () => {
        waitSignal.removeEventListener('abort', onAbort)
        time += ms + nextExtra
        nextExtra = 0
        resolve()
      }
    }),
    onResume: (gap) => routeResumes.push(gap)
  })
  waiter.wake()
  assert.equal(await waiter.wait(1000), 0)
  assert.deepEqual(routeResumes, [])

  const pendingWait = waiter.wait(1000)
  time += 50
  waiter.wake()
  assert.ok((await pendingWait) < 0)
  assert.deepEqual(routeResumes, [])

  // Real sleep overshoot on route waiter triggers onResume.
  const sleepWait = waiter.wait(1000)
  nextExtra = SLEEP_GAP_MS + 5000
  releasePause()
  assert.equal(await sleepWait, SLEEP_GAP_MS + 5000)
  assert.deepEqual(routeResumes, [SLEEP_GAP_MS + 5000])
})

test('end-to-end wake + ordering respects HOUR_LIMIT and ORCA_MAX_CHECKS with real orcaSendWaker', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-order-limit-'))
  const state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const clock = { time: Date.parse('2026-12-20T10:00:00.000Z') }
  let failReads = 10
  const sends = []
  const [config] = configureRoutes({
    routes: [{ name: 'bot-route', orcaBot: `bot:${botId}`, orcaInboxChat: inboxChat, types: ['bot_direct_message'] }]
  })
  const waker = orcaSendWaker({
    entry: 'orca',
    target: config.orca,
    signal,
    timeout: 4000,
    invoke: async (_entry, args) => {
      if (args[0] === 'bot') {
        return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: homeChat, home: true }, { id: inboxChat }] } }) }
      }
      sends.push(args)
      return { stdout: JSON.stringify({ ok: true, result: { message: { id: `msg_${sends.length}`, to_handle: `orca_session_id:${inboxChat}` } } }) }
    },
    readMessages: async (ids) => {
      if (failReads > 0) {
        failReads -= 1
        throw new LarkError('temporary read error')
      }
      return ids.map((id) => ({ message_id: id, msg_type: 'text', content: JSON.stringify({ text: id }), sender: { id: 'ou_a', name: 'User' } }))
    },
    readChat: async () => ({ name: 'DM', topic: false, known: true })
  })
  const route = { ...config, waker }
  const checker = createChecker({
    state,
    source: { init: async () => ({ ownerId: owner }), health: async () => ({ ownerId: owner }), poll: async () => ({ events: [], cursors: { done: true } }) },
    routes: [route],
    signal,
    now: () => clock.time,
    log() {},
    batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 }
  })
  checker.start()

  // Exhaust 149 of 150 hourly attempts, then fail M1 on attempt #150.
  for (let i = 0; i < 149; i += 1) state.beginAttempt(clock.time, [], 150, false, 'bot-route')
  state.admit([hubMessage({ ...dmEvent('m1', 'oc_dm_a', 1000), type: 'bot_direct_message' }, owner)], undefined, [], () => ['bot-route'], clock.time)
  await checker.flush()
  assert.equal(state.attempts(clock.time, 'bot-route'), 150)

  // Wake expedition runs, schedules M1 after settle, but HOUR_LIMIT still blocks verify until the hour rolls over!
  clock.time += 3 * MINUTE
  checker.onSystemResume(180_000)
  clock.time += WAKE_SETTLE_MS
  failReads = 0
  await checker.verify(route)
  assert.equal(sends.length, 0)
  assert.equal(state.counts('bot-route').unconfirmed, 1)

  // Once the hourly window expires, M1 retries and succeeds once.
  clock.time += 60 * MINUTE
  await checker.verify(route)
  assert.equal(sends.length, 1)
  assert.equal(state.counts('bot-route').delivered, 1)
})

test('legacy state with two pre-existing pending batches in one conversation verifies strictly in batch ID order', async (t) => {
  const h = orcaHarness(t)
  await h.checker.poll()

  // Simulate two pre-existing pending batches for the same DM where the newer batch has an earlier next_check_ms.
  const e1 = dmEvent('legacy1', 'oc_dm_legacy', 1000)
  const e2 = dmEvent('legacy2', 'oc_dm_legacy', 2000)
  h.admit(e1)
  h.failNext.set('om_legacy1', 'timeout')
  await h.checker.flush()

  // Bypass readyBatches via direct state calls to recreate pre-upgrade DB state with two pending batches.
  h.admit(e2)
  const target = `orca:bot:${botId}:home`
  h.state.beginAttempt(h.clock.time + 1000, [hubMessage(e2, owner)], 150, true, 'orca-main', { automationId: target, payload: e2 })
  h.state.prepareOrcaAttempt('orca-main', hubMessage(e2, owner), { requestId: 'req_legacy2', text: 'legacy2' })
  // Make newer batch #2 due EARLIER than older batch #1!
  h.state.failVerification('orca-main', hubMessage(e2, owner), true, h.clock.time + 30_000, { request_id: 'req_legacy2' })

  // At +30s only batch #2 is due, but batch #1 is still pending -> batch #2 must NOT overtake batch #1!
  h.clock.time += 30_000
  await h.checker.verify(h.route)
  assert.equal(h.verified.length, 0)

  // At +60s BOTH are due -> batch #1 verifies first, then batch #2 verifies second in the same sweep!
  h.clock.time += 30_000
  await h.checker.verify(h.route)
  assert.deepEqual(h.verified.map((item) => item.key), ['om_legacy1', 'om_legacy2'])
  assert.deepEqual(h.sent.map((item) => item.key), ['om_legacy1', 'om_legacy2'])
})
