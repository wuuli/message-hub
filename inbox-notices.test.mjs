import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrcaDelivery, orcaSendWaker } from './orca-delivery.mjs'

const signal = new AbortController().signal
const botId = '11111111-2222-3333-4444-555555555555'
const bot = `bot:${botId}`
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const home = uuid(1)
const homeTwo = uuid(4)
const inbox = uuid(2)
const pinned = uuid(3)
const requestId = uuid(10)

// Records the read-only `bot chats` lookup and the receipt-verified `agent send`.
// `chats` is the open-chat list Orca reports (closed chats are filtered out upstream).
function harness({ chats = [{ id: home, home: true }, { id: inbox }], throwChats = false, timeoutFirstAgent = false } = {}) {
  const calls = []
  const agentSends = []
  const logs = []
  let agentCount = 0

  const invoke = async (_entry, args) => {
    calls.push(args)
    if (args[0] === 'bot') {
      if (throwChats) throw new Error('orca chats unavailable')
      return { stdout: JSON.stringify({ ok: true, result: { chats } }) }
    }
    assert.equal(args[0], 'agent')
    const sessionId = args[args.indexOf('--id') + 1].split(':')[1]
    const text = args.find((arg) => arg.startsWith('--text=')).slice('--text='.length)
    const retryAt = args.indexOf('--retry-request')
    const retryRequestId = retryAt >= 0 ? args[retryAt + 1] : undefined
    agentSends.push({ sessionId, text, retryRequestId })
    if (timeoutFirstAgent && agentCount === 0 && !retryRequestId) {
      agentCount += 1
      throw Object.assign(new Error('timeout'), {
        stdout: JSON.stringify({ ok: false, error: { code: 'runtime_timeout', data: { orchestrationRequestId: requestId } } })
      })
    }
    const receiptRequestId = retryRequestId ?? requestId
    return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { orcaSessionId: sessionId, requestId: receiptRequestId, delivery: 'admitted_queued', messageId: 'msg_1' } } }) }
  }

  function delivery(target, extra = {}) {
    return createOrcaDelivery({ entry: 'orca', target, signal, timeout: 4000, invoke, log: (line) => logs.push(line), ...extra })
  }

  return { calls, agentSends, logs, invoke, delivery }
}

const persistCapture = () => {
  const inputs = []
  return { inputs, persist: (input) => inputs.push(input) }
}

test('delivery_test goes to the open fixed inbox via Agent Send, not Home', async () => {
  const h = harness()
  const { post } = h.delivery({ bot, inbox })
  const captured = persistCapture()
  const result = await post({ type: 'delivery_test' }, [], captured.persist)

  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, inbox)
  assert.equal(result.receipt.delivery, 'admitted_queued')
  assert.equal(h.agentSends.length, 1)
  assert.equal(h.agentSends[0].sessionId, inbox)
  assert.match(h.agentSends[0].text, /投递测试，忽略即可/)
  // The durable replay form names the inbox session and keeps the rendered text.
  assert.deepEqual(captured.inputs, [{ sessionId: inbox, text: h.agentSends[0].text }])
  assert.deepEqual(h.calls.map((args) => args[0]), ['bot', 'agent'])
})

test('send_receipt, login_expired and every CHANNEL_EVENT notice go to the open inbox', async () => {
  const cases = [
    { type: 'send_receipt', payload: { type: 'send_receipt', send_id: 'send_1', chat_id: 'oc_owner', message_id: 'om_9', bot_count: 2, excerpt: 'hello' },
      events: [], match: /已发送至 oc_owner，发送编号 send_1/ },
    { type: 'login_expired', payload: { type: 'login_expired', time: '2026-12-24T08:00:00.000Z' },
      events: [{ message_id: 'login_expired:2026-12-24T08:00:00.000Z' }], match: /飞书用户登录自 2026-12-24T08:00:00\.000Z 起失效/ },
    { type: 'channel_degraded', payload: { type: 'channel_degraded', channel: 'web', reason: 'protocol', time: '2026-12-24T08:01:00.000Z' },
      events: [{ message_id: 'channel_degraded-web-1766563260000' }], match: /网页通道已降级（protocol）/ },
    { type: 'channel_login_expired', payload: { type: 'channel_login_expired', channel: 'web', reason: 'auth', time: '2026-12-24T08:02:00.000Z' },
      events: [{ message_id: 'channel_login_expired-web-1766563320000' }], match: /网页通道登录失效（auth）/ }
  ]
  for (const c of cases) {
    const h = harness()
    const { post } = h.delivery({ bot, inbox })
    const result = await post(c.payload, c.events)
    assert.equal(result.ok, true, c.type)
    assert.equal(result.receipt.orcaSessionId, inbox, c.type)
    assert.equal(h.agentSends.length, 1, c.type)
    assert.equal(h.agentSends[0].sessionId, inbox, c.type)
    assert.match(h.agentSends[0].text, c.match, c.type)
    assert.deepEqual(h.calls.map((args) => args[0]), ['bot', 'agent'], c.type)
  }
})

test('an ambiguous inbox delivery_test replays under the same request and session', async () => {
  const h = harness({ timeoutFirstAgent: true })
  const { post, replay } = h.delivery({ bot, inbox })
  const captured = persistCapture()
  const first = await post({ type: 'delivery_test' }, [], captured.persist)

  assert.equal(first.ok, false)
  assert.equal(first.requestId, requestId)
  assert.equal(h.agentSends.length, 1)
  assert.equal(h.agentSends[0].retryRequestId, undefined)

  const input = captured.inputs[0]
  const replayed = await replay(JSON.parse(JSON.stringify(input)), first.requestId)
  assert.equal(replayed.ok, true)
  assert.equal(replayed.receipt.orcaSessionId, inbox)
  assert.equal(h.agentSends.length, 2)
  assert.equal(h.agentSends[1].sessionId, inbox)
  assert.equal(h.agentSends[1].retryRequestId, requestId)
  assert.equal(h.agentSends[1].text, h.agentSends[0].text)
})

test('a closed inbox falls back to the unique Home chat and logs the reroute', async () => {
  const h = harness({ chats: [{ id: home, home: true }] })
  const { post } = h.delivery({ bot, inbox })
  const captured = persistCapture()
  const result = await post({ type: 'delivery_test' }, [], captured.persist)

  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, home)
  assert.equal(h.agentSends[0].sessionId, home)
  assert.equal(captured.inputs[0].sessionId, home)
  assert.match(h.logs.join('\n'), /固定收件 Orca 会话不可用，改投 Home/)
})

test('closed inbox plus a unique Home also reroutes status notices to Home', async () => {
  const h = harness({ chats: [{ id: home, home: true }] })
  const { post } = h.delivery({ bot, inbox })
  const result = await post({ type: 'channel_degraded', channel: 'web', reason: 'network', time: '2026-12-24T08:00:00.000Z' },
    [{ message_id: 'channel_degraded-web-1' }])
  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, home)
  assert.equal(h.agentSends[0].sessionId, home)
})

test('a closed inbox with no unique Home returns an explicit unsent failure instead of guessing', async () => {
  for (const chats of [[], [{ id: home, home: false }], [{ id: home, home: true }, { id: homeTwo, home: true }]]) {
    const h = harness({ chats })
    const { post } = h.delivery({ bot, inbox })
    const result = await post({ type: 'delivery_test' }, [])
    assert.equal(result.ok, false)
    assert.equal(result.unsent, true)
    assert.match(result.reason, /未找到目标 Orca 会话/)
    assert.equal(h.agentSends.length, 0)
  }
})

test('an unreadable chat list reports a retryable unsent failure', async () => {
  const h = harness({ throwChats: true })
  const waker = orcaSendWaker({ entry: 'orca', target: { bot, inbox }, signal, timeout: 4000, invoke: h.invoke })
  const result = await waker.deliver({ payload: { type: 'delivery_test' }, messages: [] })
  assert.equal(result.ok, false)
  assert.equal(result.unsent, true)
  assert.match(result.reason, /无法查询目标 Orca 会话/)
})

test('per-conversation routes keep delivery_test and status notices on Home', async () => {
  const h = harness()
  const conversations = { get: () => undefined, set: () => true }
  const { post } = h.delivery({ bot, perConversation: true }, { conversations })
  const payloads = [
    { type: 'delivery_test' },
    { type: 'send_receipt', send_id: 's', chat_id: 'c', bot_count: 1 },
    { type: 'login_expired', time: '2026-12-24T08:00:00.000Z' },
    { type: 'channel_degraded', channel: 'web', reason: 'protocol', time: '2026-12-24T08:00:00.000Z' }
  ]
  for (const payload of payloads) {
    const callsBefore = h.agentSends.length
    const result = await post(payload, payload.type === 'delivery_test' ? [] : [{ message_id: payload.type }])
    assert.equal(result.ok, true, payload.type)
    assert.equal(result.receipt.orcaSessionId, home, payload.type)
    assert.equal(h.agentSends.length, callsBefore + 1, payload.type)
    assert.equal(h.agentSends.at(-1).sessionId, home, payload.type)
  }
})

test('a pinned orcaChat and a bot-only route keep resolving their existing sessions', async () => {
  const pinnedHarness = harness({ chats: [{ id: home, home: true }, { id: pinned }] })
  const pinnedResult = await pinnedHarness.delivery({ bot, chat: pinned }).post({ type: 'delivery_test' }, [])
  assert.equal(pinnedResult.receipt.orcaSessionId, pinned)
  assert.equal(pinnedHarness.agentSends[0].sessionId, pinned)

  const homeHarness = harness({ chats: [{ id: home, home: true }] })
  const homeResult = await homeHarness.delivery({ bot }).post({ type: 'delivery_test' }, [])
  assert.equal(homeResult.receipt.orcaSessionId, home)
  assert.equal(homeHarness.agentSends[0].sessionId, home)
})
