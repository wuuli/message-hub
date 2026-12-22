import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { checkChannels } from './channels.mjs'
import { createBridge, createTransport, LarkAgentXError, requestTarget } from './channels/larkagentx/adapter.mjs'
import { configure, sendingEnabled } from './config.mjs'
import { createOrcaHistory } from './orca-history.mjs'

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
    { id: 'larkagentx_bridge', ok: true }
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
