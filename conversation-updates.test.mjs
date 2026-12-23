import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChecker } from './bridge.mjs'
import { configure, InputError } from './config.mjs'
import { executeOperation } from './operations.mjs'
import { createOrcaDelivery } from './orca-delivery.mjs'
import { matchesRoute } from './routes.mjs'
import { openState } from './state.mjs'
import { parseMarkArgs } from './status-reactions.mjs'

const signal = new AbortController().signal
const sources = [{ id: 'feishu', type: 'lark-bot', profile: 'fixture' }]
const start = Date.parse('2026-01-01T00:00:00Z')
const event = (id, type = 'bot_topic_reply', thread = 'omt_fakeA') => ({
  type, chat_id: 'oc_fakeGroup', thread_id: thread, message_id: `om_${id}`,
  time: new Date(start).toISOString(), message_link: `https://example.invalid/${id}`
})

function fixture(t, settings = { sources }, routes = [{ name: 'first' }]) {
  const root = mkdtempSync(join(tmpdir(), 'message-hub-batches-'))
  const directory = join(root, '.bridge')
  const config = { ...settings, routes: routes.map(({ name }) => ({ name, orcaBot: `bot:${name}` })) }
  writeFileSync(join(root, 'config.local.json'), JSON.stringify(config))
  const posts = []
  const targets = routes.map((route) => ({
    ...route,
    async post(payload) {
      posts.push([route.name, payload])
      return { ok: true, receipt: { requestId: 'fixture', messageId: `msg_${posts.length}` } }
    }
  }))
  let now = start
  let state
  let checker
  function restart() {
    state?.close()
    state = openState(directory, true)
    checker = createChecker({ state, routes: targets, now: () => now, signal, log() {}, batch: configure(settings).batch })
    checker.start()
  }
  restart()
  t.after(() => {
    state.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    posts, restart, get state() { return state },
    verify: () => checker.verify(targets[0]),
    admit(...events) {
      state.admit(events, undefined, [], (input) => targets.filter((route) => matchesRoute(route, input)).map(({ name }) => name), now)
    },
    due: () => checker.nextDeliveryAt() - start,
    flushAt(ms) {
      now = start + ms
      return checker.flush()
    },
    async mark(...args) {
      let output
      // The automatic acknowledgement is already present before the bot runs mark doing.
      const lark = { appId: async () => 'fixture', listReactions: async () => [
        { operatorType: 'app', operatorId: 'fixture', id: 'fixture-reaction' }
      ], deleteReaction: async () => {} }
      await executeOperation(parseMarkArgs(['mark', ...args]), {
        root, signal, larkClient: () => lark, print: (text) => { output = JSON.parse(text) }
      })
      return output
    }
  }
}

test('the window defaults to live bot events and preserves an explicit zero quiet time', async (t) => {
  assert.equal(configure({}).batch.conversationMs, 0)
  assert.equal(configure({ sources }).batch.conversationMs, 8000)
  for (const value of [-1, 61, 0.5, null, '8']) {
    assert.throws(() => configure({ conversationWindowSeconds: value }), InputError)
  }
  const h = fixture(t, { sources, batchQuietSeconds: 0 })
  h.admit(event('instant'))
  await h.flushAt(0)
  assert.equal(h.posts.length, 1)
  const legacy = fixture(t, { sources, conversationWindowSeconds: 0 })
  legacy.admit(event('one'), event('two', 'bot_mentioned'))
  assert.equal(legacy.due(), 75_000)
  await legacy.flushAt(75_000)
  assert.equal(legacy.posts.length, 2)
})

test('a mixed burst survives restart with its original deadline, links and independent recipient filters', async (t) => {
  const h = fixture(t, { sources }, [{ name: 'all' }, { name: 'mentions', types: ['bot_mentioned'] }])
  const first = event('first')
  const next = event('next', 'bot_mentioned')
  h.admit(first, event('other', 'bot_topic_reply', 'omt_fakeB'))
  await h.flushAt(1000)
  h.admit(next)
  assert.equal(h.due(), 3000)
  h.restart()
  await h.flushAt(2999)
  h.admit(first, next, event('last'))
  assert.equal(h.posts.length, 0)
  await h.flushAt(3000)
  const [[route, batch], [other, single]] = h.posts
  assert.deepEqual([route, other], ['all', 'mentions'])
  assert.equal(batch.type, 'overflow')
  assert.equal(batch.event_type, 'bot_mentioned')
  assert.deepEqual(batch.message_ids, ['om_first', 'om_next', 'om_last'])
  assert.deepEqual(batch.messages.map((item) => item.message_link), [first.message_link, next.message_link, event('last').message_link])
  assert.equal(single.message_id, next.message_id)
  assert.equal(h.due(), 8000)
  await h.flushAt(8000)
  assert.equal(h.posts[2][1].message_id, 'om_other')
  h.restart()
  h.admit(first, next)
  await h.flushAt(90_000)
  assert.equal(h.posts.length, 3)
})

test('group, direct, reply chains and separate chats keep independent fixed deadlines', async (t) => {
  const h = fixture(t, { sources, conversationWindowSeconds: 6 })
  const plain = (id) => event(id, 'bot_mentioned', null)
  h.admit(plain('a'), plain('b'), { ...plain('c'), chat_id: 'oc_fakeOther' },
    event('d', 'bot_direct_message'), event('e', 'bot_direct_message', 'omt_fakeOther'),
    { ...plain('reply'), root_id: 'om_root' })
  await h.flushAt(1999)
  assert.equal(h.posts.length, 0)
  await h.flushAt(2000)
  assert.deepEqual(h.posts.map(([, p]) => p.message_ids ?? [p.message_id]),
    [['om_a', 'om_b'], ['om_c'], ['om_d', 'om_e'], ['om_reply']])
  h.admit(event('f'))
  await h.flushAt(7999)
  h.admit(event('g'))
  assert.equal(h.due(), 8000)
  await h.flushAt(8000)
  assert.deepEqual(h.posts.at(-1)[1].message_ids, ['om_f', 'om_g'])
})

test('mixed user updates preserve mention tracking, update checkpoints and every original link', async (t) => {
  const h = fixture(t, { conversationWindowSeconds: 10 }, [{ name: 'first', types: ['mentioned', 'thread_update', 'chat_update'] }])
  h.admit(event('reply', 'thread_update'), event('mention', 'mentioned'), event('watched', 'chat_update'))
  await h.flushAt(2000)
  assert.equal(h.posts.length, 1)
  assert.equal(h.posts[0][1].type, 'mentioned')
  assert.equal(h.state.get('trackedTopics')[0].threadId, 'omt_fakeA')
  assert.equal(h.state.get('lastThreadUpdate'), new Date(start + 2000).toISOString())
  assert.equal(h.state.get('lastChatUpdate'), h.state.get('lastThreadUpdate'))
  const updates = [event('x', 'thread_update'), event('y', 'thread_update')]
  h.admit(...updates)
  await h.flushAt(12_000)
  assert.equal(h.posts[1][1].type, 'thread_update')
  assert.deepEqual(h.posts[1][1].messages.map((item) => item.message_link), updates.map((item) => item.message_link))
})

test('explicit marks follow the selected recipient across restart until each original message is done', async (t) => {
  const h = fixture(t, { sources }, ['first', 'second'].map((name) => ({ name, orca: { bot: `bot:${name}` } })))
  h.admit(event('one'), event('two'))
  await h.flushAt(8000)
  assert.deepEqual((await h.mark('doing', '--message', 'om_one')).routeRequired, ['om_one'])
  await h.mark('doing', '--message', 'om_one,om_two', '--route', 'first')
  await h.mark('done', '--message', 'om_one', '--route', 'first')
  await h.mark('done', '--message', 'om_two', '--route', 'first', '--dry-run')
  h.restart()
  h.admit(event('three'), event('four'), event('other', 'bot_topic_reply', 'omt_fakeB'))
  await h.flushAt(16_000)
  const followUps = h.posts.filter(([, payload]) => payload.previous_delivery)
  assert.equal(followUps.length, 1)
  const [[name, payload]] = followUps
  assert.equal(name, 'first')
  assert.equal(payload.mark_route, 'first')
  assert.deepEqual(payload.previous_delivery, { message_id: 'om_two', orca_message_id: 'msg_1' })
  assert.deepEqual(payload.message_ids, ['om_three', 'om_four'])
  await h.mark('done', '--message', 'om_two', '--route', 'first')
  h.admit(event('five'))
  await h.flushAt(24_000)
  assert.ok(h.posts.slice(-2).every(([, item]) => !item.previous_delivery))
})

test('a final quota slot combines only its conversation and retains deferred rows', async (t) => {
  const h = fixture(t, { sources, batchMaxMessages: 2 })
  for (let i = 0; i < 149; i++) h.state.beginAttempt(start, [], 150, false, 'first')
  h.admit(event('a'), event('b', 'bot_mentioned'), event('c'), event('d', 'bot_topic_reply', 'omt_fakeB'))
  await h.flushAt(0)
  assert.equal(h.posts.length, 1)
  assert.equal(h.posts[0][1].type, 'overflow')
  assert.deepEqual(h.posts[0][1].message_ids, ['om_a', 'om_b', 'om_c'])
  assert.equal(h.state.counts('first').deferred, 1)
  h.restart()
  await h.flushAt(3_600_000)
  assert.deepEqual(h.posts[1][1].message_ids, ['om_d'])
})

test('recovery verifies a frozen mixed batch by request ID while new replies form the next batch', async (t) => {
  const sent = []
  const verified = []
  const waker = {
    id: 'orca-send', capabilities: { batch_max: 10 },
    async deliver({ payload, persist }) {
      sent.push(payload)
      if (sent.length > 1) return { ok: true }
      persist({ requestId: 'fixture-request', text: 'fixture' })
      throw new Error('interrupted')
    },
    async verify(batch) {
      verified.push(batch.orcaRequestId)
      assert.deepEqual(batch.payload.message_ids, ['om_before', 'om_mention'])
      return { ok: true, receipt: { requestId: batch.orcaRequestId } }
    }
  }
  const h = fixture(t, { sources }, [{ name: 'first', orca: { bot: 'bot:fixture' }, waker }])
  const original = [event('before'), event('mention', 'bot_mentioned')]
  h.admit(...original)
  await assert.rejects(h.flushAt(2000), /interrupted/)
  h.restart()
  h.admit(...original, event('after'))
  // The newer reply waits behind the interrupted earlier batch in the same thread.
  await h.flushAt(62_000)
  assert.equal(sent.length, 1)
  await h.verify()
  await h.flushAt(62_000)
  h.restart()
  await h.verify()
  assert.deepEqual(verified, ['fixture-request'])
  assert.equal(sent.length, 2)
  assert.equal(sent[1].message_id, 'om_after')
  assert.equal(h.state.counts('first').delivered, 3)
})

test('both Agent Send and handoff include the prior delivery, route, IDs and links once', async () => {
  const chat = '11111111-2222-3333-4444-555555555555'
  const events = [event('one'), event('two')]
  for (const inbox of [undefined, chat]) {
    let text
    const delivery = createOrcaDelivery({ signal, timeout: 4000, target: { bot: 'bot:fixture', inbox },
      readMessages: async () => [], invoke: async (_, args) => {
        if (args[0] === 'bot') return { stdout: JSON.stringify({ result: { chats: [{ id: chat, home: true }] }, ok: true }) }
        text = args.find((arg) => /^--(text|body)=/.test(arg)).slice(7)
        const result = inbox ? { message: { to_handle: `orca_session_id:${chat}` } } :
          { status: 'accepted', receipt: { orcaSessionId: chat, requestId: chat, delivery: 'admitted_queued' } }
        return { stdout: JSON.stringify({ ok: true, result }) }
      } })
    const result = await delivery.post({ type: 'overflow', mark_route: 'first',
      previous_delivery: { message_id: 'om_prior', orca_message_id: 'msg_previous' } }, events)
    assert.equal(result.ok, true)
    assert.match(text, /追加更新.*om_prior.*msg_previous/)
    assert.match(text, /--route first/)
    for (const item of events) {
      assert.equal(text.split(item.message_id).length, 2)
      assert.ok(text.includes(item.message_link))
    }
  }
})
