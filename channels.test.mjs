import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChecker } from './bridge.mjs'
import { checkChannels, createPollWake, loadChannels, runChannel } from './channels.mjs'
import { configure } from './config.mjs'
import { appendUnexpectedError } from './log.mjs'
import { createOrcaHistory } from './orca-history.mjs'
import { openState } from './state.mjs'

const enabled = [{ name: 'web', enabled: true, options: { receive: true } }]
const signal = new AbortController().signal

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-channel-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('channel imports are opt-in, versioned and offline, doctor isolates failures', async () => {
  let imported = 0
  const plugin = {
    apiVersion: 2,
    start() { assert.fail('offline check must not start a listener') },
    doctor() { throw new Error('private error') }
  }
  const registry = new Map([['web', () => { imported++; return plugin }]])
  const { plugins } = configure({ plugins: [{ name: 'web' }] })
  assert.deepEqual(plugins[0].options, { receive: false, send: false })
  assert.deepEqual(await loadChannels(plugins, registry), { active: [], checks: [] })
  assert.equal(imported, 0)
  assert.throws(() => configure({ plugins: [{ name: 'web', enabled: 'true' }] }))
  assert.throws(() => configure({ plugins: [{ name: 'web', module: 'untrusted' }] }))
  assert.throws(() => configure({ plugins: [...enabled, ...enabled] }))
  const incompatible = await loadChannels(enabled, registry)
  assert.equal(incompatible.active.length, 0)
  assert.equal(incompatible.checks[0].ok, false)
  plugin.apiVersion = 1
  const checks = await checkChannels(enabled, {}, registry)
  assert.deepEqual(checks.map(({ ok }) => ok), [true, false])
  assert.doesNotMatch(JSON.stringify(checks), /private error/)
  assert.equal((await loadChannels(enabled)).active.length, 1)
})

test('hints wake a sleeping poll, coalesce bursts, respect cooldown, retry the index and preserve auth backoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const wake = createPollWake(signal)
  let polls = 0
  function wait(interval = 60_000, suspended = false) {
    return wake.wait(Date.now(), interval, suspended).then(() => { polls++ })
  }
  const first = wait()
  t.mock.timers.tick(1000)
  wake.hint('chat', 'bad')
  wake.hint('mentioned')
  wake.hint('direct_message')
  await new Promise(setImmediate)
  t.mock.timers.tick(8999)
  await new Promise(setImmediate)
  assert.equal(polls, 0)
  t.mock.timers.tick(1)
  await first
  const second = wait()
  t.mock.timers.tick(9999)
  await new Promise(setImmediate)
  assert.equal(polls, 1)
  t.mock.timers.tick(1)
  await second
  const third = wait()
  t.mock.timers.tick(20_000)
  wake.hint('chat', 'oc_test')
  await third
  const fourth = wait()
  t.mock.timers.tick(15_000)
  await fourth
  wake.hint('mentioned')
  const auth = wait(600_000, true)
  t.mock.timers.tick(599_999)
  await new Promise(setImmediate)
  assert.equal(polls, 4)
  t.mock.timers.tick(1)
  await auth
})

test('early polls share one rolling hourly budget, and regular polls still run', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const wake = createPollWake(signal)
  for (let index = 0; index < 120; index++) {
    wake.hint('mentioned')
    const next = wake.wait(Date.now(), 60_000)
    t.mock.timers.tick(10_000)
    await next
  }
  wake.hint('mentioned')
  let complete = false
  const limited = wake.wait(Date.now(), 60_000).then(() => { complete = true })
  t.mock.timers.tick(59_999)
  await new Promise(setImmediate)
  assert.equal(complete, false)
  t.mock.timers.tick(1)
  await limited
  t.mock.timers.tick(2_340_000)
  wake.hint('mentioned')
  const next = wake.wait(Date.now(), 60_000)
  t.mock.timers.tick(10_000)
  await next
})

test('channel errors keep polling alive and send metadata-only notices through matching routes with receipts', async (t) => {
  let state
  t.after(() => state?.close())
  state = openState(fixture(t), true)
  const delivered = []
  const logs = []
  const log = (line) => logs.push(line)
  const now = () => 1_000_000
  const routes = ['channel_degraded', 'channel_login_expired', 'mentioned'].map((type) => ({
    name: type, types: [type], automationId: 'test', post(payload) {
      delivered.push({ type, payload })
      return { ok: true }
    }
  }))
  const source = {
    init: async () => ({}),
    health: async () => ({}),
    poll: async () => ({
      events: [{ type: 'chat_update', chat_id: 'oc_activity', message_id: 'om_act1', time: new Date(now()).toISOString(), sender: { id: 'ou_other' } }],
      cursors: { time: now(), complete: true, more: false }
    })
  }
  const activeChats = []
  const checker = createChecker({ routes, log, signal, state, now, since: 999_000, source, onChatActivity: (chatId) => activeChats.push(chatId) })
  const plugin = {
    async start(ctx) {
      assert.equal(ctx.lark.addReaction, undefined)
      assert.equal(ctx.routes, undefined)
      ctx.kv('binding').set('cursor', 42)
      assert.equal(ctx.kv('binding').get('cursor'), 42)
      assert.equal(state.get('cursor'), null)
      ctx.log('mapping')
      ctx.log('private error')
      await ctx.notify('mentioned', 'private error')
      await ctx.notify('channel_login_expired', 'auth')
      throw new Error('private error')
    }
  }
  await runChannel({ ...enabled[0], plugin }, { state, signal, log, lark: { addReaction() {} }, notify: checker.notify })
  assert.equal((await checker.poll()).complete, true)
  assert.deepEqual(activeChats, ['oc_activity'])
  assert.equal(delivered.length, 2)
  assert.doesNotMatch(JSON.stringify([logs, delivered]), /private error/)
  assert.ok(logs.some((line) => line.includes('通道异常（mapping）')))
  assert.ok(logs.some((line) => line.includes('通道异常（protocol）')))
  for (const { type, payload } of delivered) {
    assert.deepEqual(payload, { type, channel: 'web', reason: type === 'channel_degraded' ? 'protocol' : 'auth',
      time: new Date(now()).toISOString() })
    assert.equal(state.attempts(now(), type), 1)
    const event = { source: 'webhook', event: 'call', text: JSON.stringify(payload) }
    const history = createOrcaHistory({ signal, log, now, invoke: async () => ({
      stdout: JSON.stringify({ ok: true, result: { runs: [{ automationId: 'test', createdAt: now(), event }], nextCursor: null } })
    }) })
    assert.ok((await history('test', now())).received.has(`${type}-web-${now()}`))
  }
})

test('unexpected error details redact web credentials, including complete cookie headers', (t) => {
  const path = join(fixture(t), 'errors.log')
  const error = new Error('session=marker ticket=marker access_key=marker passport_web_did=marker swp_csrf_token=marker\n' +
    'Cookie: arbitrary=marker; other=marker\n{"appKey":"marker"}')
  appendUnexpectedError(path, error, [])
  assert.doesNotMatch(readFileSync(path, 'utf8'), /marker/)
})
