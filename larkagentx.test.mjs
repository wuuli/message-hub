import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { channelStore, checkChannels, runChannel } from './channels.mjs'
import { createBridge, createReceiveStream, createTransport, LarkAgentXError, requestTarget } from './channels/larkagentx/adapter.mjs'
import { start as startLarkAgentX } from './channels/larkagentx/index.mjs'
import {
  BIND_FAIL_COOLDOWN_MS, BIND_LONG_COOLDOWN_MS, channelHealth, createBindings, createReceiver,
  failureCooldown, validBinding
} from './channels/larkagentx/receive.mjs'
import { configure, sendingEnabled } from './config.mjs'
import { createOrcaHistory } from './orca-history.mjs'
import { openState } from './state.mjs'

const options = { python: 'python', bridge: resolve('verify', 'bridge.py'), home: resolve('verify', 'home') }

function stubBridgeSpawn(requests, result = { internal_id: '42' }) {
  return function spawnProcess(_command, _args, _spawnOptions) {
    const listeners = new Map()
    const stdout = { on(_event, fn) { listeners.set('stdout', fn) } }
    const stderr = { on() {} }
    const stdin = { end(input) {
      requests.push(JSON.parse(input))
      listeners.get('stdout')?.(Buffer.from(JSON.stringify({ ok: true, result })))
      listeners.get('close')?.(0)
    } }
    return { stdout, stderr, stdin, on(event, fn) { listeners.set(event, fn) }, kill() {} }
  }
}

function stubBridgeError(reason, code = 0) {
  return function spawnProcess() {
    const listeners = new Map()
    const stdout = { on(_event, fn) { listeners.set('stdout', fn) } }
    const stderr = { on() {} }
    const stdin = { end() {
      listeners.get('stdout')?.(Buffer.from(JSON.stringify({ ok: false, reason })))
      listeners.get('close')?.(code)
    } }
    return { stdout, stderr, stdin, on(event, fn) { listeners.set(event, fn) }, kill() {} }
  }
}

test('configuration selects one local LarkAgentX plugin and requires matching transport', () => {
  const configured = configure({ plugins: [{ name: 'larkagentx', enabled: true, options: { send: true, ...options } }],
    send: { enabled: true, transport: 'larkagentx' } })
  assert.equal(configured.plugins[0].name, 'larkagentx')
  assert.equal(configured.send.transport, 'larkagentx')
  assert.equal(sendingEnabled(configured), true)

  const mismatched = configure({ plugins: [{ name: 'larkagentx', enabled: true, options: { send: true, ...options } }],
    send: { enabled: true, transport: 'web' } })
  assert.equal(sendingEnabled(mismatched), false)
})

test('LarkAgentX bridge uses one redacted JSON request and classifies failures', async () => {
  const calls = []
  const bridge = createBridge(options, {
    spawnProcess(command, args, spawnOptions) {
      calls.push({ command, args, env: spawnOptions.env })
      const listeners = new Map()
      const stdout = { on(_event, fn) { listeners.set('stdout', fn) } }
      const stderr = { on() {} }
      const stdin = { end(input) {
        const request = JSON.parse(input)
        assert.equal(request.op, 'status')
        listeners.get('stdout')?.(Buffer.from(JSON.stringify({ ok: true, result: { ready: true } })))
        listeners.get('close')?.(0)
      } }
      return {
        stdout, stderr, stdin,
        on(event, fn) {
          listeners.set(event, fn)
          if (event === 'error') listeners.set('error', fn)
        },
        kill() {}
      }
    }
  })
  const result = await bridge.request('status')
  const child = calls[0]
  assert.equal(bridge.config.home, options.home)
  assert.deepEqual(result, { ready: true })
  assert.equal(child.command, options.python)
  assert.deepEqual(child.args, [options.bridge])
  assert.equal(child.env.LARKX_HOME, options.home)
  assert.equal(child.env.PYTHONUTF8, '1')
  assert.equal(child.env.PYTHONIOENCODING, 'utf-8')
})

test('LarkAgentX plugin doctor passes options through checkChannels and requires ready credentials', async () => {
  const plugins = configure({
    plugins: [{ name: 'larkagentx', enabled: true, options: { receive: false, send: true, ...options } }]
  }).plugins
  const requests = []
  const readyChecks = await checkChannels(plugins, {
    signal: new AbortController().signal,
    spawnProcess: stubBridgeSpawn(requests, { version: '2.1.0', ready: true })
  })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].op, 'status')
  assert.deepEqual(readyChecks.map(({ id, ok }) => ({ id, ok })), [
    { id: 'larkagentx_plugin', ok: true },
    { id: 'larkagentx_bridge', ok: true },
    { id: 'larkagentx_channel', ok: true }
  ])

  const unreadyChecks = await checkChannels(plugins, {
    signal: new AbortController().signal,
    spawnProcess: stubBridgeSpawn([], { version: '2.1.0', ready: false })
  })
  assert.equal(unreadyChecks.find(({ id }) => id === 'larkagentx_bridge')?.ok, false)

  const failedChecks = await checkChannels(plugins, {
    signal: new AbortController().signal,
    spawnProcess: stubBridgeError('auth')
  })
  assert.equal(failedChecks.find(({ id }) => id === 'larkagentx_bridge')?.ok, false)
  assert.doesNotMatch(JSON.stringify(failedChecks), /bridge\.py|verify/i)
})

test('LarkAgentX transport sends sender evidence without credentials or message bodies', async () => {
  const requests = []
  const lark = {
    async chatInfo() { return { name: 'fixture-group' } },
    async latestMetadata() { return { message_position: '7', create_time: '1700000000000' } },
    async readContext(target) {
      if (target === 'oc_fixture') {
        return [
          { message_id: 'om_bot', chat_id: 'oc_fixture', create_time: '1699999999000', message_position: '6',
            sender: { id: 'ou_helper' }, deleted: false, body: { content: JSON.stringify({ text: 'bot' }) } }
        ]
      }
      return [
        { message_id: 'om_fixture', chat_id: 'oc_fixture', create_time: '1700000000200', message_position: '-3',
          sender: { id: 'ou_owner' }, parent_id: 'om_parent', thread_id: 'omt_fixture', deleted: false,
          body: { content: JSON.stringify({ text: '@_user_1 hello' }) },
          mentions: [{ id: 'ou_helper', name: 'Helper', key: '@_user_1' }] }
      ]
    },
    async messageMetadata() { return { message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '7', create_time: '1700000000000' } }
  }
  const transport = createTransport({ options, lark, now: () => 1700000000100, spawnProcess: stubBridgeSpawn(requests) })
  const result = await transport.send({ cid: 'cid_fixture', text: 'hello', in_thread: true,
    chat_id: 'oc_fixture', parent_id: 'om_parent', thread_id: 'omt_fixture', owner_id: 'ou_owner',
    bots: [{ id: 'ou_helper', name: 'Helper' }] })
  assert.deepEqual(result, { status: 'sent', internalId: '42', messageId: 'om_fixture' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].op, 'send')
  assert.equal(requests[0].row.target.chat.open_id, 'oc_fixture')
  assert.equal(requests[0].row.target.parent.open_id, 'om_parent')
  assert.equal(requests[0].row.target.mentions[0].is_bot, true)
  assert.deepEqual(requests[0].row.target.mentions[0].evidence, { kind: 'sender', position: 6, time: 1699999999000 })
  assert.doesNotMatch(JSON.stringify(requests[0]), /cookie|token|credentials/i)
})

test('LarkAgentX transport maps definite bridge failures to failed and uncertain failures to unknown', async () => {
  const lark = {
    async chatInfo() { return { name: 'fixture-group' } },
    async latestMetadata() { return { message_position: '7', create_time: '1700000000000' } },
    async readContext() { return [] },
    async messageMetadata() { return { message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '7', create_time: '1700000000000' } }
  }
  const row = { cid: 'cid_fail', text: '', in_thread: true, chat_id: 'oc_fixture',
    parent_id: 'om_parent', thread_id: 'omt_fixture', owner_id: 'ou_owner', bots: [] }
  for (const reason of ['mapping', 'auth', 'rate', 'rejected']) {
    const transport = createTransport({ options, lark, spawnProcess: stubBridgeError(reason) })
    assert.deepEqual(await transport.send(row), { status: 'failed', reason })
  }
  for (const reason of ['network', 'protocol']) {
    const transport = createTransport({ options, lark, spawnProcess: stubBridgeError(reason) })
    assert.deepEqual(await transport.send(row), { status: 'unknown' })
  }
  const brokenLark = { ...lark, async chatInfo() { throw new Error('lookup failed') } }
  const preSend = createTransport({ options, lark: brokenLark, spawnProcess: stubBridgeSpawn([]) })
  assert.deepEqual(await preSend.send(row), { status: 'failed', reason: 'mapping' })
})

test('requestTarget falls back to positive-position mention evidence across parent and chat context', async () => {
  const calls = []
  const lark = {
    async chatInfo() { return { name: 'fixture-group' } },
    async latestMetadata() { return { message_position: '50', create_time: '1700000050000' } },
    async messageMetadata() {
      return {
        message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '48', create_time: '1700000048000',
        mentions: [{ id: 'cli_botapp', name: 'Helper' }], deleted: false
      }
    },
    async readContext(target) {
      calls.push(target)
      if (target === 'omt_fixture') {
        return [
          { message_id: 'om_reply', chat_id: 'oc_fixture', message_position: '-3', create_time: '1700000049000',
            sender: { id: 'ou_helper' }, deleted: false,
            mentions: [{ id: 'ou_helper', name: 'Helper', key: '@_user_1' }] }
        ]
      }
      return [
        { message_id: 'om_chat', chat_id: 'oc_fixture', message_position: '49', create_time: '1700000049500',
          msg_type: 'text', sender: { id: 'ou_owner' }, deleted: false,
          mentions: [{ id: 'ou_helper', name: 'Helper', key: '@_user_1' }] }
      ]
    }
  }
  const target = await requestTarget({
    chat_id: 'oc_fixture', parent_id: 'om_parent', thread_id: 'omt_fixture',
    bots: [{ id: 'ou_helper', name: 'Helper' }], users: []
  }, lark)
  assert.deepEqual(calls, ['oc_fixture', 'omt_fixture'])
  assert.deepEqual(target.mentions, [{
    open_id: 'ou_helper', name: 'Helper', is_bot: true,
    evidence: { kind: 'mention', position: 48, time: 1700000048000 }
  }])

  // When parent only carries a cli_ id without a name, chat context supplies the positive-position mention.
  lark.messageMetadata = async () => ({
    message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '48', create_time: '1700000048000',
    mentions: [{ id: 'cli_botapp' }], deleted: false
  })
  const fromChat = await requestTarget({
    chat_id: 'oc_fixture', parent_id: 'om_parent', thread_id: 'omt_fixture',
    bots: [{ id: 'ou_helper', name: 'Helper' }], users: []
  }, lark)
  assert.deepEqual(fromChat.mentions[0].evidence, { kind: 'mention', position: 49, time: 1700000049500 })
})

test('backfill matches mention-only empty-text messages via body.content within clock skew window', async () => {
  const requests = []
  const lark = {
    async chatInfo() { return { name: 'fixture-group' } },
    async latestMetadata() { return { message_position: '10', create_time: '1700000010000' } },
    async messageMetadata() { return { message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '10', create_time: '1700000010000' } },
    async readContext(target) {
      if (target === 'oc_fixture') {
        return [{
          message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '10', create_time: '1700000010000',
          msg_type: 'text', sender: { id: 'ou_owner' }, deleted: false,
          mentions: [{ id: 'ou_helper', name: 'Helper', key: '@_user_1' }]
        }]
      }
      return [
        {
          message_id: 'om_extra', chat_id: 'oc_fixture', create_time: '1700000019000', message_position: '-3',
          sender: { id: 'ou_owner' }, parent_id: 'om_parent', thread_id: 'omt_fixture', deleted: false,
          body: { content: JSON.stringify({ text: '@_user_1 extra text' }) },
          mentions: [{ id: 'cli_helper', name: 'Helper', key: '@_user_1' }]
        },
        {
          message_id: 'om_exact', chat_id: 'oc_fixture', create_time: '1700000018000', message_position: '-3',
          sender: { id: 'ou_owner' }, parent_id: 'om_parent', thread_id: 'omt_fixture', deleted: false,
          body: { content: JSON.stringify({ text: '@_user_1' }) },
          mentions: [{ id: 'cli_helper', name: 'Helper', key: '@_user_1' }]
        }
      ]
    }
  }
  const transport = createTransport({ options, lark, now: () => 1700000020000, spawnProcess: stubBridgeSpawn(requests) })
  const result = await transport.send({
    cid: 'cid_empty', text: '', in_thread: true,
    chat_id: 'oc_fixture', parent_id: 'om_parent', thread_id: 'omt_fixture', owner_id: 'ou_owner',
    bots: [{ id: 'ou_helper', name: 'Helper' }]
  })
  assert.deepEqual(result, { status: 'sent', internalId: '42', messageId: 'om_exact' })
})

test('Orca history recognizes larkagentx channel notices', async () => {
  const now = () => 1_000_000
  const payload = { type: 'channel_degraded', channel: 'larkagentx', reason: 'unsupported', time: new Date(now()).toISOString() }
  const event = { source: 'webhook', event: 'call', text: JSON.stringify(payload) }
  const history = createOrcaHistory({ signal: new AbortController().signal, log() {}, now, invoke: async () => ({
    stdout: JSON.stringify({ ok: true, result: { runs: [{ automationId: 'test', createdAt: now(), event }], nextCursor: null } })
  }) })
  assert.ok((await history('test', now())).received.has(`channel_degraded-larkagentx-${now()}`))
})

test('bridge errors expose only a stable category', () => {
  const error = new LarkAgentXError('mapping', 'private detail')
  assert.equal(error.kind, 'mapping')
  assert.equal(error.message, 'private detail')
  assert.doesNotMatch(error.kind, /cookie|token|html/i)
})

function tempRoot(t, beforeRemove) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-lx-'))
  t.after(async () => {
    await beforeRemove?.()
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function makeFakeChild(onRequest) {
  const child = new EventEmitter()
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  let killed = false
  child.stdout = stdout
  child.stderr = stderr
  child.stdin = {
    end(input) {
      queueMicrotask(() => onRequest(JSON.parse(input), {
        emit(obj) { stdout.emit('data', Buffer.from(JSON.stringify(obj) + '\n')) },
        raw(text) { stdout.emit('data', Buffer.from(text)) },
        close(code = 0) { child.emit('close', code) }
      }))
    }
  }
  child.kill = () => {
    if (killed) return
    killed = true
    queueMicrotask(() => child.emit('close', 1))
  }
  return child
}

test('larkagentx defaults receive to true when enabled and honors explicit receive: false', () => {
  const enabledDefault = configure({
    plugins: [{ name: 'larkagentx', enabled: true, options: { send: true, ...options } }]
  })
  assert.equal(enabledDefault.plugins[0].options.receive, true)

  const killSwitch = configure({
    plugins: [{ name: 'larkagentx', enabled: true, options: { receive: false, send: true, ...options } }]
  })
  assert.equal(killSwitch.plugins[0].options.receive, false)

  const disabled = configure({
    plugins: [{ name: 'larkagentx', enabled: false, options: { ...options } }]
  })
  assert.equal(disabled.plugins[0].options.receive, false)

  const webPlugin = configure({
    plugins: [{ name: 'web', enabled: true, options: { send: true } }]
  })
  assert.equal(webPlugin.plugins[0].options.receive, false)
})

test('larkagentx receive stream emits Wake-Hints, binds watched chats with 24h TTL, and never stores bodies', async (t) => {
  let state
  let runPromise
  const controller = new AbortController()
  const root = tempRoot(t, async () => {
    controller.abort()
    await runPromise?.catch(() => {})
    state?.close()
  })
  state = openState(join(root, '.bridge'), true)
  let current = 1_700_000_000_000
  const now = () => current
  const store = channelStore(state, 'larkagentx', 'receive')
  const hints = []
  const bindCalls = []
  let mentionObserver = null

  const lark = {
    auth: async () => ({ ownerId: 'ou_owner', appId: 'cli_fixture' }),
    chatInfo: async (chatId) => ({ name: chatId === 'oc_watched' ? 'Watched Group' : 'Sub Group' }),
    latestMetadata: async (chatId) => ({
      chat_id: chatId,
      message_position: chatId === 'oc_watched' ? '12' : '25',
      create_time: '1700000000000',
      deleted: false
    })
  }

  // Add an active subscription so watchedChats covers watchChats + trackedTopics + subscriptions.
  const subBotId = '00000000-0000-4000-8000-000000000001'
  state.subscriptions.register(subBotId, 'bot-a', 'auto-1', 'sess-1', current)
  state.subscriptions.add(subBotId, {
    kind: 'chat',
    target: 'oc_sub',
    chatId: 'oc_sub',
    botName: 'bot-a',
    types: ['chat_update'],
    expiresAt: current + 3_600_000
  }, current)

  let streamEmitter = null
  const spawnProcess = () => makeFakeChild((req, io) => {
    if (req.op === 'bind_chat') {
      bindCalls.push(req.chat)
      const internal = req.chat.open_id === 'oc_watched' ? '7001' : '7002'
      io.emit({ ok: true, result: { internal_id: internal } })
      io.close(0)
      return
    }
    assert.equal(req.op, 'listen')
    streamEmitter = io
    io.emit({ event: 'connected', user_id: '90001', region: 'cn' })
  })

  runPromise = runChannel(
    { name: 'larkagentx', plugin: { apiVersion: 1, start: (ctx) => startLarkAgentX({ ...ctx, now, spawnProcess, heartbeatMs: 60_000, syncIntervalMs: 60_000 }) },
      options: { receive: true, send: true, ...options } },
    {
      root, signal: controller.signal, state, lark,
      watchChats: ['oc_watched'],
      hint: (kind, target) => hints.push({ kind, target }),
      notify: async () => {},
      log: () => {},
      observeMentions: (fn) => { mentionObserver = fn }
    }
  )

  for (let i = 0; i < 30 && bindCalls.length < 2; i++) await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(bindCalls.map((c) => c.open_id).sort(), ['oc_sub', 'oc_watched'])
  assert.equal(validBinding(store.get('bindings').oc_watched, current), true)
  assert.equal(validBinding(store.get('bindings').oc_sub, current), true)

  // Emit metadata events (including an extra body field that must be stripped at the adapter boundary)
  streamEmitter.emit({
    event: 'message', chat_id: '7001', chat_type: 'group', from_id: '90002',
    at_me: true, create_time: 1700000001, msg_id: '101', text: 'secret body must not be stored'
  })
  streamEmitter.emit({
    event: 'message', chat_id: '8888', chat_type: 'p2p', from_id: '90003',
    at_me: false, create_time: 1700000002, msg_id: '102'
  })
  // Self DM must NOT trigger direct_message wake hint
  streamEmitter.emit({
    event: 'message', chat_id: '8888', chat_type: 'p2p', from_id: '90001',
    at_me: false, create_time: 1700000003, msg_id: '103'
  })
  // Bound subscribed chat triggers chat wake hint
  streamEmitter.emit({
    event: 'message', chat_id: '7002', chat_type: 'group', from_id: '90004',
    at_me: false, create_time: 1700000004, msg_id: '104'
  })
  // Unbound non-@me group message is ignored
  streamEmitter.emit({
    event: 'message', chat_id: '9999', chat_type: 'group', from_id: '90004',
    at_me: false, create_time: 1700000005, msg_id: '105'
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(hints, [
    { kind: 'mentioned', target: undefined },
    { kind: 'chat', target: 'oc_watched' },
    { kind: 'direct_message', target: undefined },
    { kind: 'chat', target: 'oc_sub' }
  ])
  // observeMentions matches second-precision create_time against ms ISO timestamp without logging a miss
  mentionObserver('oc_watched', new Date(1700000001250).toISOString())
  assert.equal((store.get('misses') ?? []).length, 0)
  // Unmatched mention records a miss
  mentionObserver('oc_watched', new Date(1700000099000).toISOString())
  assert.equal((store.get('misses') ?? []).length, 1)

  // Verify doctor reports connected larkagentx_channel health
  const health = channelHealth(store, current, true)
  assert.equal(health.ok, true)
  assert.match(health.next, /已连接.*有效群绑定 2 个/)

  // Verify no message body entered SQLite state
  assert.doesNotMatch(JSON.stringify(store.get('bindings')), /secret body/)
  assert.equal(store.get('ignored'), 2)

  // 24h expiry invalidates binding and verifyNext re-verifies it
  current += 86_400_001
  assert.equal(validBinding(store.get('bindings').oc_watched, current), false)
  const bridge = createBridge(options, { spawnProcess })
  const bindings = createBindings({ store, lark, bridge, now })
  assert.equal(await bindings.verifyNext(), true)
  assert.equal(validBinding(store.get('bindings').oc_watched, current), true)

  // N2 regression: failed or expired bindings removed from watched chats are pruned by syncWatched
  // so fallback counts recover cleanly.
  store.update('bindings', (all) => ({
    ...all,
    oc_removed_fail: { failedAt: current, reason: 'no_anchor', attempts: 1 },
    oc_removed_expired: { id: '7099', ownerId: 'ou_owner', appId: 'cli_fixture', at: current - 86_400_001 }
  }))
  store.set('connection', { status: 'connected', at: current })
  const partial = channelHealth(store, current, true)
  assert.equal(partial.ok, true)
  assert.match(partial.next, /已绑定 1\/4 个监听群，其余 3 个由 60s 轮询兜底/)
  await bindings.syncWatched(['oc_watched', 'oc_sub'])
  assert.equal(store.get('bindings').oc_removed_fail, undefined)
  assert.equal(store.get('bindings').oc_removed_expired, undefined)
  assert.equal(validBinding(store.get('bindings').oc_watched, current), true)
  assert.equal(validBinding(store.get('bindings').oc_sub, current), true)
  const recovered = channelHealth(store, current, true)
  assert.equal(recovered.ok, true)
  assert.match(recovered.next, /待重新绑定 0 个/)

  controller.abort()
  await runPromise
})

test('larkagentx receive warns once on AuthExpired and stops reconnecting', async (t) => {
  let state
  const root = tempRoot(t, () => state?.close())
  state = openState(join(root, '.bridge'), true)
  const store = channelStore(state, 'larkagentx', 'receive')
  const notices = []
  let spawns = 0
  const spawnProcess = () => {
    spawns += 1
    return makeFakeChild((_req, io) => {
      io.emit({ event: 'error', reason: 'auth' })
      io.close(1)
    })
  }
  await startLarkAgentX({
    options: { receive: true, ...options },
    signal: new AbortController().signal,
    kv: (ns) => channelStore(state, 'larkagentx', ns),
    watched: () => false,
    watchedChats: () => [],
    lark: {},
    hint: () => {},
    notify: async (type, reason) => notices.push({ type, reason }),
    log: () => {},
    pause: async () => { assert.fail('must not reconnect after AuthExpired') },
    spawnProcess
  })
  assert.equal(spawns, 1)
  assert.deepEqual(notices, [{ type: 'channel_login_expired', reason: 'auth' }])
  const health = channelHealth(store, Date.now(), true)
  assert.equal(health.ok, false)
  assert.match(health.next, /登录已过期/)
})

test('larkagentx receive trips circuit breaker on 429 rate limit or 5 consecutive failures', async (t) => {
  let state
  const root = tempRoot(t, () => state?.close())
  state = openState(join(root, '.bridge'), true)
  const store = channelStore(state, 'larkagentx', 'receive')

  // Case 1: immediate breaker on 429 (rate)
  const rateNotices = []
  let rateSpawns = 0
  await startLarkAgentX({
    options: { receive: true, ...options },
    signal: new AbortController().signal,
    kv: (ns) => channelStore(state, 'larkagentx', ns),
    watched: () => false,
    watchedChats: () => [],
    lark: {},
    hint: () => {},
    notify: async (type, reason) => rateNotices.push({ type, reason }),
    log: () => {},
    pause: async () => { assert.fail('rate breaker should not retry') },
    spawnProcess: () => {
      rateSpawns += 1
      return makeFakeChild((_req, io) => {
        io.emit({ event: 'error', reason: 'rate' })
        io.close(1)
      })
    }
  })
  assert.equal(rateSpawns, 1)
  assert.deepEqual(rateNotices, [{ type: 'channel_degraded', reason: 'rate' }])
  assert.match(channelHealth(store, Date.now(), true).next, /已熔断（rate）/)

  // Case 2: 5 consecutive network drops with controlled backoff -> breaker
  const netNotices = []
  const delays = []
  let netSpawns = 0
  await startLarkAgentX({
    options: { receive: true, ...options },
    signal: new AbortController().signal,
    kv: (ns) => channelStore(state, 'larkagentx', ns),
    watched: () => false,
    watchedChats: () => [],
    lark: {},
    hint: () => {},
    notify: async (type, reason) => netNotices.push({ type, reason }),
    log: () => {},
    pause: async (ms) => { delays.push(ms) },
    spawnProcess: () => {
      netSpawns += 1
      return makeFakeChild((_req, io) => { io.close(1) })
    }
  })
  assert.equal(netSpawns, 5)
  assert.deepEqual(delays, [2000, 5000, 15000, 30000])
  assert.deepEqual(netNotices, [{ type: 'channel_degraded', reason: 'network' }])
})

test('larkagentx transport handles empty P2P DM, markdown post backfill, and unknown/timeout failures', async () => {
  const requests = []
  let createdChat = null
  const lark = {
    async getUser(id) {
      return { openId: id, name: 'Alice', email: 'alice@example.com', department: 'Eng', p2pChatId: createdChat }
    },
    async findDirectChat(id) {
      return { user: { openId: id, name: 'Alice' }, chatId: createdChat, exists: Boolean(createdChat), hasHistory: false }
    },
    async latestMetadata() { return undefined },
    async readContext(target) {
      if (target !== 'oc_newdm') return []
      return [{
        message_id: 'om_md1',
        chat_id: 'oc_newdm',
        create_time: '1700000010500',
        sender: { id: 'ou_owner' },
        deleted: false,
        msg_type: 'post',
        body: {
          content: JSON.stringify({
            zh_cn: {
              title: '',
              content: [[{ tag: 'text', text: 'Title ' }, { tag: 'text', text: 'bold item' }]]
            }
          })
        }
      }]
    }
  }
  const spawnOk = () => makeFakeChild((req, io) => {
    requests.push(req)
    createdChat = 'oc_newdm'
    io.emit({ ok: true, result: { internal_id: '555' } })
    io.close(0)
  })
  const transport = createTransport({ options, lark, now: () => 1700000010000, spawnProcess: spawnOk })
  const res = await transport.send({
    cid: 'cid_dm_md',
    text: '# Title\n**bold item**',
    format: 'markdown',
    chat_type: 'p2p',
    chat_id: '',
    target_user_id: 'ou_alice',
    target_user_name: 'Alice',
    in_thread: false,
    owner_id: 'ou_owner',
    bots: [],
    users: []
  })
  assert.deepEqual(res, { status: 'sent', internalId: '555', messageId: 'om_md1', chatId: 'oc_newdm' })
  assert.equal(requests[0].row.cid, 'cid_dm_md')
  assert.equal(requests[0].row.format, 'markdown')
  assert.equal(requests[0].row.target.kind, 'p2p')
  assert.equal(requests[0].row.target.chat.latest, null)
  assert.equal(requests[0].row.target.user.open_id, 'ou_alice')

  // Bridge returning reason='unknown', invalid JSON, or hanging timeout all strictly yield status='unknown'
  for (const spawn of [
    stubBridgeError('unknown'),
    () => makeFakeChild((_req, io) => { io.raw('not-json\n'); io.close(0) }),
    () => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.stdin = { end() {} }
      child.kill = () => {}
      return child
    }
  ]) {
    const t2 = createTransport({ options: { ...options, timeoutMs: 30 }, lark, now: () => 1700000010000, spawnProcess: spawn })
    assert.deepEqual(await t2.send({
      cid: 'cid_uncertain', text: 'hi', format: 'text', chat_type: 'p2p',
      chat_id: '', target_user_id: 'ou_alice', target_user_name: 'Alice',
      in_thread: false, owner_id: 'ou_owner', bots: [], users: []
    }), { status: 'unknown' })
  }
})

test('larkagentx bindings apply long backoff for empty or repeated mapping failures, clear on chat activity, and keep doctor green when partially bound', async (t) => {
  let state
  const root = tempRoot(t, () => state?.close())
  state = openState(join(root, '.bridge'), true)
  const store = channelStore(state, 'larkagentx', 'receive')
  let clock = 1_700_000_000_000
  const now = () => clock
  const attempts = new Map()
  const logs = []
  let emptyHasMessage = false
  let bridgeRejectFailChat = true

  const lark = {
    auth: async () => ({ ownerId: 'ou_owner', appId: 'cli_fixture' }),
    chatInfo: async (chatId) => ({ name: `Group ${chatId}` }),
    latestMetadata: async (chatId) => {
      attempts.set(chatId, (attempts.get(chatId) ?? 0) + 1)
      if (chatId === 'oc_empty' && !emptyHasMessage) return undefined
      return { chat_id: chatId, message_position: '10', create_time: String(clock), deleted: false }
    }
  }
  const bridge = {
    async request(op, payload) {
      assert.equal(op, 'bind_chat')
      const id = payload.chat.open_id
      if (id === 'oc_fail' && bridgeRejectFailChat) throw new LarkAgentXError('mapping', 'mapping failed')
      return { internal_id: id === 'oc_ok' ? '7001' : id === 'oc_empty' ? '7002' : '7003' }
    }
  }
  const bindings = createBindings({
    store,
    lark,
    bridge,
    now,
    createError: (kind, message) => new LarkAgentXError(kind, message)
  })

  // First sync: oc_empty -> no_anchor (6h backoff), oc_fail -> mapping attempt 1 (5m backoff)
  await bindings.syncWatched(['oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  assert.deepEqual(logs, ['mapping', 'mapping'])
  assert.equal(store.get('bindings').oc_empty.reason, 'no_anchor')
  assert.equal(failureCooldown(store.get('bindings').oc_empty), BIND_LONG_COOLDOWN_MS)
  assert.equal(store.get('bindings').oc_fail.reason, 'mapping')
  assert.equal(store.get('bindings').oc_fail.attempts, 1)
  assert.equal(failureCooldown(store.get('bindings').oc_fail), BIND_FAIL_COOLDOWN_MS)

  // When watched > 0 and bound === 0, channelHealth must report ok=false
  store.set('connection', { status: 'connected', at: clock })
  const zeroBound = channelHealth(store, clock, true)
  assert.equal(zeroBound.ok, false)
  assert.match(zeroBound.next, /已绑定 0\/2 个监听群，其余 2 个由 60s 轮询兜底/)

  // After 5 minutes: oc_empty stays backed off (no retry), oc_fail retries once and escalates to 6h backoff
  clock += BIND_FAIL_COOLDOWN_MS
  await bindings.syncWatched(['oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  assert.equal(attempts.get('oc_empty'), 1)
  assert.equal(attempts.get('oc_fail'), 2)
  assert.equal(store.get('bindings').oc_fail.attempts, 2)
  assert.equal(failureCooldown(store.get('bindings').oc_fail), BIND_LONG_COOLDOWN_MS)

  // After another 10 minutes: neither oc_empty nor oc_fail is retried
  clock += 10 * 60_000
  await bindings.syncWatched(['oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  assert.equal(attempts.get('oc_empty'), 1)
  assert.equal(attempts.get('oc_fail'), 2)

  // Adding one bound chat (oc_ok): channelHealth reports ok=true with fallback summary (1/3 bound, 2 fallback)
  await bindings.syncWatched(['oc_ok', 'oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  store.set('connection', { status: 'connected', at: clock })
  const partialHealth = channelHealth(store, clock, true)
  assert.equal(partialHealth.ok, true)
  assert.match(partialHealth.next, /已绑定 1\/3 个监听群，其余 2 个由 60s 轮询兜底/)

  // Exceeding 3 misses in 24h still forces ok=false even when bound > 0
  store.set('misses', [clock - 4000, clock - 3000, clock - 2000, clock - 1000])
  assert.equal(channelHealth(store, clock, true).ok, false)
  store.set('misses', [])

  // clearFailed is a no-op for valid bindings, and immediately clears backed-off chats on new activity
  assert.equal(bindings.clearFailed('oc_ok'), false)
  assert.equal(bindings.clearFailed('oc_empty'), true)
  assert.equal(bindings.clearFailed('oc_empty'), false)
  emptyHasMessage = true
  await bindings.syncWatched(['oc_ok', 'oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  assert.equal(validBinding(store.get('bindings').oc_empty, clock), true)
  assert.equal(attempts.get('oc_empty'), 2)

  // After 6 hours: oc_fail retries and binds cleanly once the mapping issue resolves
  clock += BIND_LONG_COOLDOWN_MS
  bridgeRejectFailChat = false
  await bindings.syncWatched(['oc_ok', 'oc_empty', 'oc_fail'], (reason) => logs.push(reason))
  assert.equal(validBinding(store.get('bindings').oc_fail, clock), true)
  store.set('connection', { status: 'connected', at: clock })
  const fullHealth = channelHealth(store, clock, true)
  assert.equal(fullHealth.ok, true)
  assert.match(fullHealth.next, /有效群绑定 3 个，待重新绑定 0 个/)
})

test('larkagentx start re-binds a backed-off chat immediately when observeChatActivity fires', async (t) => {
  let state
  let runPromise
  const controller = new AbortController()
  const root = tempRoot(t, async () => {
    controller.abort()
    await runPromise?.catch(() => {})
    state?.close()
  })
  state = openState(join(root, '.bridge'), true)
  const store = channelStore(state, 'larkagentx', 'receive')
  let clock = 1_700_000_000_000
  const now = () => clock
  let chatHasMessage = false
  let activityObserver = null
  const logs = []

  const lark = {
    auth: async () => ({ ownerId: 'ou_owner', appId: 'cli_fixture' }),
    chatInfo: async () => ({ name: 'Quiet Group' }),
    latestMetadata: async () => (chatHasMessage
      ? { chat_id: 'oc_quiet', message_position: '1', create_time: String(clock), deleted: false }
      : undefined)
  }

  const spawnProcess = () => makeFakeChild((req, io) => {
    if (req.op === 'listen') {
      io.emit({ event: 'connected', user_id: '90001', region: 'cn' })
      controller.signal.addEventListener('abort', () => io.close(0), { once: true })
      return
    }
    if (req.op === 'bind_chat') {
      io.emit({ ok: true, result: { internal_id: '7100' } })
      io.close(0)
    }
  })

  runPromise = runChannel(
    { name: 'larkagentx', plugin: { start: (ctx) => startLarkAgentX({ ...ctx, spawnProcess, now }) }, options: { receive: true, ...options } },
    {
      state,
      signal: controller.signal,
      lark,
      log: (line) => logs.push(line),
      watchChats: ['oc_quiet'],
      hint: () => {},
      notify: async () => {},
      observeChatActivity: (fn) => { activityObserver = fn }
    }
  )

  for (let i = 0; i < 40 && !store.get('bindings')?.oc_quiet; i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(store.get('bindings').oc_quiet.reason, 'no_anchor')
  assert.ok(logs.some((line) => line.includes('larkagentx 通道异常（mapping）')))
  assert.equal(logs.some((line) => line.includes('protocol')), false)

  // Polling discovers a message in oc_quiet -> activity observer clears backoff and immediately binds
  chatHasMessage = true
  activityObserver('oc_quiet')
  for (let i = 0; i < 40 && !validBinding(store.get('bindings')?.oc_quiet, clock); i++) {
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(store.get('bindings').oc_quiet.id, '7100')

  controller.abort()
  await runPromise
})
