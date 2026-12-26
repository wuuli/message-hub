import assert from 'node:assert/strict'
import { test } from 'node:test'
import { channelHealth, createBindings, createReceiver, webReader } from './channels/web/receive.mjs'
import { readArgs } from './runtime.mjs'
import { createLark } from './lark.mjs'
import { readSchema } from './channels/web/schema.mjs'
import { createCodec } from './channels/web/protobuf.mjs'

const time = 1_700_000_000_123
const chatId = 'oc_fixture'
const latest = { chat_id: chatId, message_position: '17', create_time: String(time) }
function fixture() {
  let clock = time
  const store = new Map()
  store.update = (key, change) => store.set(key, change(store.get(key))).get(key)
  const lark = { auth: () => ({ ownerId: 'ou_owner' }), chatInfo: () => ({ name: 'fixture' }), latestMetadata: () => latest }
  const reader = { search: () => ['1', '2'], positions: (id) => [{ chatId: id, position: 17, createTime: id === '1' ? time : time + 1 }] }
  const now = () => clock
  const bindings = createBindings({ store, reader, lark, guard: { check() {} }, now })
  return { store, lark, reader, bindings, now, advance(ms) { clock += ms } }
}

test('web bind accepts chat links and reads only the latest official metadata', async () => {
  const link = `https://applink.feishu.cn/client/chat/open?openChatId=${chatId}`
  for (const target of [chatId, link]) assert.deepEqual(readArgs(['web', 'bind', target]), { command: 'web', action: 'bind', chatId })
  assert.throws(() => readArgs(['web', 'bind', 'invalid']))
  const lark = createLark({ signal: new AbortController().signal, invoke: async (_, args) => {
    const params = JSON.parse(args[args.indexOf('--params') + 1])
    assert.equal(params.page_size, '20')
    assert.equal(params.sort_type, 'ByCreateTimeDesc')
    assert.doesNotMatch(args.at(-1), /content/)
    return { code: 0, stdout: JSON.stringify({ ok: true, identity: 'user', data: { items: [latest] } }) }
  } })
  assert.deepEqual(await lark.latestMetadata(chatId), latest)

  const filteredLark = createLark({ signal: new AbortController().signal, invoke: async () => ({
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      identity: 'user',
      data: {
        items: [
          { chat_id: chatId, message_position: '21', create_time: String(time + 4000), deleted: true, msg_type: 'text' },
          { chat_id: chatId, message_position: '-3', create_time: String(time + 3000), deleted: false, msg_type: 'text' },
          { chat_id: chatId, message_position: '20', create_time: String(time + 2000), deleted: false, msg_type: 'system' },
          { chat_id: chatId, message_position: '19', create_time: String(time + 1000), deleted: false, msg_type: 'text' }
        ]
      }
    })
  }) })
  assert.equal((await filteredLark.latestMetadata(chatId)).message_position, '19')

  const systemOnlyLark = createLark({ signal: new AbortController().signal, invoke: async () => ({
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      identity: 'user',
      data: {
        items: [
          { chat_id: chatId, message_position: '22', create_time: String(time + 5000), deleted: true, msg_type: 'system' },
          { chat_id: chatId, message_position: '20', create_time: String(time + 2000), deleted: false, msg_type: 'system' }
        ]
      }
    })
  }) })
  assert.equal((await systemOnlyLark.latestMetadata(chatId)).message_position, '20')

  const deletedOnlyLark = createLark({ signal: new AbortController().signal, invoke: async () => ({
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      identity: 'user',
      data: {
        items: [
          { chat_id: chatId, message_position: '22', create_time: String(time + 5000), deleted: true, msg_type: 'text' }
        ]
      }
    })
  }) })
  assert.equal(await deletedOnlyLark.latestMetadata(chatId), undefined)
})

test('bindings need one matching position and exact milliseconds, current account and complete search', async () => {
  const { bindings, reader, store, lark } = fixture()
  assert.equal((await bindings.bind(chatId)).id, '1')
  await assert.rejects(bindings.requireBinding(chatId, 'ou_other', null), /mapping/)
  const original = store.get('bindings')
  reader.search = () => []
  await assert.rejects(bindings.bind(chatId), /mapping/)
  reader.search = () => ['1', '2']
  reader.positions = (id) => [{ position: 17, createTime: time, chatId: id }]
  await assert.rejects(bindings.bind(chatId), /mapping/)
  reader.search = () => ['1']
  reader.positions = () => [{ position: 18, createTime: time, chatId: '1' }]
  await assert.rejects(bindings.bind(chatId), /mapping/)
  lark.latestMetadata = () => ({ ...latest, create_time: '1700000000' })
  await assert.rejects(bindings.bind(chatId), /mapping/)
  assert.deepEqual(store.get('bindings'), original)
  await assert.rejects(webReader({ call: () => ({ header: { hasMore: true }, results: [] }) }).search('fixture'), /mapping/)
})

test('binding and push classification use the bundled search header, position map, millisecond time and mention map', async () => {
  const schema = readSchema()
  const codec = createCodec(schema)
  const push = { messages: { 4: { id: '4', chatId: '1', position: 17, createTime: 1700000000, createTimeMs: time } },
    messagesAtMe: { 4: true } }
  const gateway = { call(op, input) {
    const { request, response } = schema.commands[op]
    const decoded = codec.decode(request, codec.encode(request, input))
    let result
    if (op === 'search') {
      assert.equal(decoded.header.query, 'fixture')
      assert.equal(decoded.header.searchContext.commonFilter.includeOuterTenant, true)
      result = { header: { hasMore: false }, results: [{ type: 3, id: '1' }, { type: 3, id: '2' }] }
    } else if (op === 'chats') {
      result = { chats: { 1: { id: '1', name: 'fixture' }, 2: { id: '2', name: 'other' } } }
    } else {
      assert.equal(op, 'byPosition')
      assert.deepEqual(decoded.positions, [17])
      result = { messages: { 17: push.messages[4] } }
    }
    return codec.decode(response, codec.encode(response, result))
  } }
  const { store, now, lark } = fixture()
  const binding = createBindings({ store, lark, now, reader: webReader(gateway), guard: { check() {} } })
  assert.equal((await binding.bind(chatId)).id, '1')
  const hints = []
  const receiver = createReceiver({ store, now, watched: () => true, hint: (...args) => hints.push(args) })
  const name = schema.names.PushMessagesRequest
  receiver.receive(codec.decode(name, codec.encode(name, push)))
  assert.deepEqual(hints, [['mentioned'], ['chat', chatId]])
  receiver.mention(chatId, new Date(time).toISOString())
  assert.equal(store.has('misses'), false)
  push.messages[4].isRemoved = true
  await assert.rejects(binding.bind(chatId), /mapping/)
})

test('a failed 24-hour check removes the binding and requires a new explicit bind', async () => {
  const { bindings, reader, store, now, advance } = fixture()
  await bindings.bind(chatId)
  advance(86_399_999)
  reader.search = () => []
  await bindings.verifyNext()
  assert.equal((await bindings.requireBinding(chatId, 'ou_owner', null)).id, '1')
  advance(1)
  await assert.rejects(bindings.verifyNext(), /mapping/)
  assert.equal(channelHealth(store, now(), false).ok, false)
  reader.search = () => ['1']
  await assert.rejects(bindings.requireBinding(chatId, 'ou_owner', null), /mapping/)
  await bindings.bind(chatId)
  assert.equal(channelHealth(store, now(), false).ok, true)
})

test('pushes produce only wake hints and counters, with watched chat and self-DM filtering', async () => {
  const { bindings, store, now, advance } = fixture()
  await bindings.bind(chatId)
  const hints = []
  const receiver = createReceiver({ store, now, userId: '9', watched: (id) => id === chatId, hint: (...args) => hints.push(args) })
  receiver.receive({ messages: [
    { id: '4', chatId: '1', createTime: time, content: 'private fixture' },
    { chatId: '2', fromId: '9' }, { chatId: '2', fromId: '8' }, { chatId: '3' }
  ], messagesAtMe: { 4: true }, chats: { 2: { type: 1 } } })
  assert.deepEqual(hints, [['mentioned'], ['chat', chatId], ['direct_message']])
  assert.equal(store.get('ignored'), 2)
  receiver.mention(chatId, new Date(time).toISOString())
  assert.equal(store.has('misses'), false)
  advance(86_400_000)
  receiver.receive({ messages: [{ chatId: '1' }] })
  assert.equal(hints.length, 3)
  assert.doesNotMatch(JSON.stringify([...store]), /private fixture/)
})

test('only corresponding hints in the last two minutes count and four daily misses warn', () => {
  const { store, now, advance } = fixture()
  const receiver = createReceiver({ store, now, userId: '9', watched: () => false, hint() {} })
  receiver.receive({ messages: [{ id: '4', chatId: '3', createTime: time }], messagesAtMe: { 4: true } })
  advance(120_001)
  store.set('connection', { at: now(), status: 'connected' })
  for (let i = 0; i < 4; i++) {
    receiver.mention(chatId, new Date(time + i).toISOString())
    assert.equal(channelHealth(store, now(), true).ok, i < 3)
  }
  advance(86_400_000)
  store.set('connection', { at: now(), status: 'connected' })
  assert.equal(channelHealth(store, now(), true).ok, true)
})
