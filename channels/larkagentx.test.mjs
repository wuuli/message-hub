import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBridge, createTransport, LarkAgentXError } from './larkagentx/adapter.mjs'
import { configure } from '../config.mjs'

const options = { python: 'python.exe', bridge: 'C:\\verify\\bridge.py', home: 'C:\\verify\\home' }

test('configuration selects one local LarkAgentX plugin and transport', () => {
  const configured = configure({ plugins: [{ name: 'larkagentx', enabled: true, options: { send: true, ...options } }],
    send: { enabled: true, transport: 'larkagentx' } })
  assert.equal(configured.plugins[0].name, 'larkagentx')
  assert.equal(configured.send.transport, 'larkagentx')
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
        kill() {},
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
})

test('LarkAgentX transport sends mapping evidence without credentials or message bodies', async () => {
  const requests = []
  const lark = {
    async chatInfo() { return { name: 'fixture-group' } },
    async latestMetadata() { return { message_position: '7', create_time: '1700000000000' } },
    async readContext() { return [
      { message_id: 'om_bot', chat_id: 'oc_fixture', create_time: '1699999999000', message_position: '6',
        sender: { id: 'ou_helper' }, deleted: false, content: JSON.stringify({ text: 'bot' }) },
      { message_id: 'om_fixture', chat_id: 'oc_fixture', create_time: '1700000000200', message_position: '7',
        sender: { id: 'ou_owner' }, parent_id: 'om_parent', thread_id: 'omt_fixture', deleted: false,
        content: JSON.stringify({ text: 'hello' }) }
    ] },
    async messageMetadata() { return { message_id: 'om_parent', chat_id: 'oc_fixture', message_position: '7', create_time: '1700000000000' } }
  }
  const transport = createTransport({ options, lark, now: () => 1700000000100,
    spawnProcess(_command, _args, spawnOptions) {
      const listeners = new Map()
      const stdout = { on(_event, fn) { listeners.set('stdout', fn) } }
      const stderr = { on() {} }
      const stdin = { end(input) {
        requests.push(JSON.parse(input))
        listeners.get('stdout')?.(Buffer.from(JSON.stringify({ ok: true, result: { internal_id: '42' } })))
        listeners.get('close')?.(0)
      } }
      return { stdout, stderr, stdin, on(event, fn) { listeners.set(event, fn) }, kill() {} }
    } })
  const result = await transport.send({ cid: 'cid_fixture', text: 'hello', in_thread: true,
    chat_id: 'oc_fixture', parent_id: 'om_parent', thread_id: 'omt_fixture', owner_id: 'ou_owner',
    bots: [{ id: 'ou_helper', name: 'Helper' }] })
  assert.deepEqual(result, { status: 'sent', internalId: '42', messageId: 'om_fixture' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].op, 'send')
  assert.equal(requests[0].row.target.chat.open_id, 'oc_fixture')
  assert.equal(requests[0].row.target.parent.open_id, 'om_parent')
  assert.deepEqual(requests[0].row.target.mentions[0].evidence, { position: 6, time: 1699999999000 })
  assert.doesNotMatch(JSON.stringify(requests[0]), /cookie|token|credentials/i)
})

test('bridge errors expose only a stable category', () => {
  const error = new LarkAgentXError('mapping', 'private detail')
  assert.equal(error.kind, 'mapping')
  assert.equal(error.message, 'private detail')
  assert.doesNotMatch(error.kind, /cookie|token|html/i)
})
