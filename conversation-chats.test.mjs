import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChecker } from './bridge.mjs'
import { hubMessage } from './message.mjs'
import { createOrcaDelivery, checkOrcaTarget, NO_REPLY_NOTE, ORCA_SENDER, orcaSendWaker } from './orca-delivery.mjs'
import { configureRoutes } from './routes.mjs'
import { openState } from './state.mjs'
import { chatSubject, continuationNote, conversationKey, titleMessageId, topicLabel } from './wakers/orca-send/conversations.mjs'

const signal = new AbortController().signal
const botId = '11111111-2222-3333-4444-555555555555'
const target = { bot: `bot:${botId}`, perConversation: true }
const topicGroup = { name: 'Review Group', topic: true, known: true }
const plainGroup = { name: 'Plain Group', topic: false, known: true }

function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
}

const mention = (fields) => ({ type: 'bot_mentioned', chat_id: 'oc_topic', sender_open_id: 'ou_alice',
  time: '2026-12-13T08:00:00.000Z', message_link: `https://applink.feishu.cn/client/chat/open?openChatId=${fields.chat_id ?? 'oc_topic'}`,
  ...fields })

test('conversation keys follow topic, ordinary group and direct message rules', () => {
  // Topic group: one chat per thread.
  assert.equal(conversationKey(mention({ message_id: 'om_1', thread_id: 'omt_a' }), topicGroup), 'thread:omt_a')
  assert.equal(conversationKey(mention({ message_id: 'om_2', thread_id: 'omt_a', root_id: 'om_1' }), topicGroup), 'thread:omt_a')
  assert.notEqual(conversationKey(mention({ message_id: 'om_3', thread_id: 'omt_b' }), topicGroup), 'thread:omt_a')
  // A topic post without a thread ID roots its own topic.
  assert.equal(conversationKey(mention({ message_id: 'om_4' }), topicGroup), 'topic:oc_topic:om_4')
  // Ordinary group: chat plus the replied-to root, or the chat alone.
  const plain = (fields) => mention({ chat_id: 'oc_plain', ...fields })
  assert.equal(conversationKey(plain({ message_id: 'om_5' }), plainGroup), 'group:oc_plain')
  assert.equal(conversationKey(plain({ message_id: 'om_6' }), plainGroup), 'group:oc_plain')
  assert.equal(conversationKey(plain({ message_id: 'om_7', root_id: 'om_5' }), plainGroup), 'group:oc_plain:om_5')
  // A thread reply in an ordinary group still goes by its root.
  assert.equal(conversationKey(plain({ message_id: 'om_8', root_id: 'om_5', thread_id: 'omt_c' }), plainGroup), 'group:oc_plain:om_5')
  // Without group metadata a thread ID is the best available topic boundary.
  assert.equal(conversationKey(plain({ message_id: 'om_9', root_id: 'om_5', thread_id: 'omt_c' }), null), 'thread:omt_c')
  assert.equal(conversationKey(plain({ message_id: 'om_10', root_id: 'om_5' }), null), 'group:oc_plain:om_5')
  // Direct messages: one chat per counterpart.
  const direct = (sender, chat) => ({ type: 'bot_direct_message', chat_id: chat, sender_open_id: sender, message_id: 'om_d' })
  assert.equal(conversationKey(direct('ou_alice', 'oc_p2p_a'), null), 'dm:ou_alice')
  assert.equal(conversationKey(direct('ou_alice', 'oc_p2p_b'), null), 'dm:ou_alice')
  assert.equal(conversationKey(direct('ou_bob', 'oc_p2p_c'), null), 'dm:ou_bob')

  assert.equal(titleMessageId(mention({ message_id: 'om_2', thread_id: 'omt_a', root_id: 'om_1' }), topicGroup), 'om_1')
  assert.equal(titleMessageId(mention({ message_id: 'om_1', thread_id: 'omt_a' }), topicGroup), 'om_1')
  assert.equal(titleMessageId(mention({ chat_id: 'oc_plain', message_id: 'om_5' }), plainGroup), undefined)
})

test('chat subjects name the group with the topic title or MR number', () => {
  const text = (value, type = 'text') => ({ msg_type: type, content: JSON.stringify(type === 'text' ? { text: value } : value) })
  assert.equal(topicLabel(text('@Bot please review\nmore details')), 'please review')
  assert.equal(topicLabel(text('see https://code.example.com/group/repo/-/merge_requests/1234 thanks')), 'MR !1234')
  assert.equal(topicLabel(text('Review MR 88 today')), 'MR !88')
  assert.equal(topicLabel(text('please check !4321')), 'MR !4321')
  assert.equal(topicLabel(text({ title: 'Weekly plan', content: [[{ tag: 'text', text: 'body' }]] }, 'post')), 'Weekly plan')
  assert.equal(topicLabel(text({ content: [[{ tag: 'text', text: 'Post ' }, { tag: 'text', text: 'body' }]] }, 'post')), 'Post body')
  assert.equal(topicLabel(text('x'.repeat(80))).length, 40)
  assert.equal(topicLabel({ deleted: true, content: '{"text":"gone"}' }), undefined)
  assert.equal(topicLabel(undefined), undefined)

  assert.equal(chatSubject({ chatName: 'Review Group', label: 'MR !1234' }), 'Review Group · MR !1234')
  assert.equal(chatSubject({ chatName: 'Plain Group' }), 'Plain Group')
  assert.equal(chatSubject({ chatName: null, label: 'topic' }), '飞书群聊 · topic')
  assert.equal(chatSubject({ direct: true, senderName: 'Alice' }), '私聊 · Alice')
  assert.equal(chatSubject({ direct: true }), '私聊 · 飞书用户')
  assert.equal(chatSubject({ chatName: 'line\nbreak\u0007name' }), 'line break name')
})

test('per-conversation routes are opt-in and exclude a pinned chat', () => {
  const [plain] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot }] })
  assert.equal(plain.orca.perConversation, undefined)
  const [enabled] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot, orcaChatPerConversation: true }] })
  assert.deepEqual(enabled.orca, { bot: target.bot, chat: undefined, perConversation: true })
  assert.equal(enabled.error, undefined)
  const [off] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot, orcaChatPerConversation: false }] })
  assert.equal(off.orca.perConversation, undefined)
  const [invalid] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot, orcaChatPerConversation: 'yes' }] })
  assert.match(invalid.error, /布尔值/)
  const [pinned] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot, orcaChat: uuid(1), orcaChatPerConversation: true }] })
  assert.match(pinned.error, /orcaChat/)
})

test('the conversation chat mapping survives a restart and only replaces the chat a caller saw', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-conversation-test-'))
  let state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  assert.equal(state.orcaConversationChat('inbox', 'thread:omt_a'), undefined)
  assert.equal(state.setOrcaConversationChat('inbox', 'thread:omt_a', uuid(1), null, 1), true)
  // A second first-time writer loses; the stored chat stays.
  assert.equal(state.setOrcaConversationChat('inbox', 'thread:omt_a', uuid(2), null, 2), false)
  state.close()

  state = openState(directory, true)
  assert.equal(state.orcaConversationChat('inbox', 'thread:omt_a'), uuid(1))
  assert.equal(state.orcaConversationChat('other', 'thread:omt_a'), undefined)
  // Replacing requires the chat the caller saw.
  assert.equal(state.setOrcaConversationChat('inbox', 'thread:omt_a', uuid(3), uuid(2), 3), false)
  assert.equal(state.setOrcaConversationChat('inbox', 'thread:omt_a', uuid(3), uuid(1), 3), true)
  assert.equal(state.orcaConversationChat('inbox', 'thread:omt_a'), uuid(3))
})

function fakeOrca({ chats = [] } = {}) {
  const open = new Map(chats.map((id) => [id, true]))
  const replies = new Map()
  let requestShows = 0
  const sends = []
  let next = 100
  let failNext
  const value = (args, flag) => {
    const inline = args.find((arg) => arg.startsWith(`--${flag}=`))
    return inline ? inline.slice(flag.length + 3) : args[args.indexOf(`--${flag}`) + 1]
  }
  const fail = (code, extra = {}) => Object.assign(new Error('orca failed'),
    { code: 1, stdout: JSON.stringify({ ok: false, error: { code } }), ...extra })
  async function invoke(entry, args, options) {
    assert.ok(Object.keys(options.env).every((key) => !/^ORCA_/i.test(key)))
    if (args[0] === 'bot') {
      assert.equal(value(args, 'bot'), botId)
      const rows = [...open].map(([id, isOpen]) => ({ id, closed: !isOpen }))
      return { stdout: JSON.stringify({ ok: true, result: { chats: rows.filter(({ closed }) => !closed) } }) }
    }
    // Read-only lookup of an earlier request, as `orchestration request-show` answers it.
    if (args[1] === 'request-show') {
      requestShows += 1
      const id = value(args, 'request')
      const stored = replies.has(id) && JSON.parse(replies.get(id)).result
      const result = stored ? { requestId: id, state: 'completed', receipt: stored } : { requestId: id, state: 'absent' }
      return { stdout: JSON.stringify({ ok: true, result }) }
    }
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send'])
    const send = { to: value(args, 'to'), chat: value(args, 'chat'), type: value(args, 'type'), from: value(args, 'from'),
      subject: value(args, 'subject'), body: value(args, 'body'), requestId: value(args, 'retry-request'),
      full: args.includes('--full') }
    sends.push(send)
    if (replies.has(send.requestId)) return { stdout: replies.get(send.requestId) }
    let chat = send.chat
    if (chat === 'new') {
      chat = uuid(next++)
      open.set(chat, true)
    } else if (!open.get(chat)) {
      throw fail('runtime_error')
    }
    const stdout = JSON.stringify({ ok: true, result: { message: { id: `msg_${sends.length}`, to_handle: `orca_session_id:${chat}` }, next: 'Sent' } })
    replies.set(send.requestId, stdout)
    const failure = failNext
    failNext = undefined
    if (failure === 'timeout') throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', stdout: '' })
    return { stdout }
  }
  return { invoke, sends, open, close: (id) => open.set(id, false), timeoutNext: () => { failNext = 'timeout' },
    get requestShows() { return requestShows } }
}

function fakeFeishu() {
  const messages = new Map()
  const reads = []
  return {
    reads,
    add(id, text, name = 'Alice') {
      messages.set(id, { message_id: id, msg_type: 'text', content: JSON.stringify({ text }),
        sender: { id: 'ou_x', name }, message_app_link: `https://applink.feishu.cn/client/message/link/open?token=${id}` })
    },
    async readMessages(ids) {
      reads.push(ids)
      return ids.map((id) => messages.get(id)).filter(Boolean)
    },
    async readChat(chatId) {
      return { oc_topic: topicGroup, oc_plain: plainGroup }[chatId] ?? null
    }
  }
}

function memoryConversations() {
  const map = new Map()
  return { map, get: (key) => map.get(key),
    set(key, chatId, expected) {
      if ((map.get(key) ?? null) !== expected) return false
      map.set(key, chatId)
      return true
    } }
}

let requestIds = 0
function delivery({ orca, feishu, conversations = memoryConversations() }) {
  return { conversations, ...createOrcaDelivery({ entry: 'orca', target, signal, timeout: 4000, invoke: orca.invoke,
    readMessages: feishu.readMessages, readChat: feishu.readChat, conversations,
    newRequestId: () => `aaaaaaaa-bbbb-4ccc-8ddd-${String(++requestIds).padStart(12, '0')}` }) }
}

test('each Feishu conversation gets its own Orca chat and later messages reuse it', async () => {
  const orca = fakeOrca({ chats: [uuid(1)] })
  const feishu = fakeFeishu()
  feishu.add('om_a1', 'please look at MR 42')
  feishu.add('om_a2', 'and this follow-up')
  feishu.add('om_b1', 'Second topic title')
  feishu.add('om_d1', 'hello in private', 'Bob')
  const { post, conversations } = delivery({ orca, feishu })
  const persisted = []
  const persist = (input) => persisted.push(input)

  const first = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], persist)
  assert.equal(first.ok, true)
  const firstChat = first.receipt.orcaSessionId
  assert.equal(orca.sends[0].chat, 'new')
  assert.equal(orca.sends[0].to, target.bot)
  assert.equal(orca.sends[0].type, 'handoff')
  assert.equal(ORCA_SENDER, 'message-hub')
  assert.equal(orca.sends[0].from, 'message-hub')
  assert.match(NO_REPLY_NOTE, /发送方 message-hub 没有会话/)
  assert.doesNotMatch(NO_REPLY_NOTE, /im-hub/)
  assert.ok(orca.sends[0].body.endsWith(NO_REPLY_NOTE))
  assert.equal(orca.sends[0].full, true)
  assert.equal(orca.sends[0].subject, 'Review Group · MR !42')
  assert.match(orca.sends[0].body, /发送人 Alice\n时间 2026-12-13T08:00:00.000Z\n原消息链接 https:\/\/applink.feishu.cn\/.*om_a1/)
  assert.match(orca.sends[0].body, /> please look at MR 42/)
  // The request ID is stored before the send, so a restart can replay rather than repeat it.
  assert.equal(persisted[0].requestId, orca.sends[0].requestId)
  assert.equal(conversations.get('thread:omt_a'), firstChat)

  const second = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_b1', thread_id: 'omt_b' })], persist)
  assert.equal(orca.sends[1].chat, 'new')
  assert.equal(orca.sends[1].subject, 'Review Group · Second topic title')
  assert.notEqual(second.receipt.orcaSessionId, firstChat)

  const again = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a2', thread_id: 'omt_a', root_id: 'om_a1' })], persist)
  assert.equal(again.ok, true)
  assert.equal(orca.sends[2].chat, firstChat)
  assert.equal(again.receipt.orcaSessionId, firstChat)
  assert.equal(again.receipt.delivery, 'conversation_chat')
  assert.match(orca.sends[2].body, /and this follow-up/)

  const direct = await post({ type: 'bot_direct_message' }, [{ type: 'bot_direct_message', chat_id: 'oc_p2p', message_id: 'om_d1',
    sender_open_id: 'ou_bob', time: '2026-12-13T08:05:00.000Z' }], persist)
  assert.equal(orca.sends[3].chat, 'new')
  assert.equal(orca.sends[3].subject, '私聊 · Bob')
  assert.equal(conversations.get('dm:ou_bob'), direct.receipt.orcaSessionId)
  // The Home chat never takes these messages.
  assert.ok(orca.sends.every(({ chat }) => chat !== uuid(1)))
})

test('a closed chat continues in a new chat that notes the earlier conversation', async () => {
  const orca = fakeOrca()
  const feishu = fakeFeishu()
  feishu.add('om_a1', 'topic start')
  feishu.add('om_a2', 'after close')
  feishu.add('om_a3', 'closed during send')
  const { post, conversations } = delivery({ orca, feishu })
  const first = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })])
  const original = first.receipt.orcaSessionId

  orca.close(original)
  const reopened = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a2', thread_id: 'omt_a', root_id: 'om_a1' })])
  assert.equal(reopened.ok, true)
  assert.equal(orca.sends.at(-1).chat, 'new')
  assert.equal(orca.sends.at(-1).subject, 'Review Group · topic start')
  assert.ok(orca.sends.at(-1).body.startsWith(continuationNote('https://applink.feishu.cn/client/message/link/open?token=om_a2')))
  const replacement = reopened.receipt.orcaSessionId
  assert.notEqual(replacement, original)
  assert.equal(conversations.get('thread:omt_a'), replacement)

  // Closed after the chat list was read: the refused send is retried once in a new chat.
  const listed = orca.invoke
  let closeAfterList = true
  const racing = { ...orca, invoke: async (entry, args, options) => {
    const reply = await listed(entry, args, options)
    if (args[0] === 'bot' && closeAfterList) {
      closeAfterList = false
      orca.close(replacement)
    }
    return reply
  } }
  const persisted = []
  const { post: racingPost } = delivery({ orca: racing, feishu, conversations })
  const raced = await racingPost({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a3', thread_id: 'omt_a', root_id: 'om_a1' })],
    (input) => persisted.push(input))
  assert.equal(raced.ok, true)
  assert.deepEqual(orca.sends.slice(-2).map(({ chat }) => chat), [replacement, 'new'])
  assert.match(orca.sends.at(-1).body, /^接续之前的会话/)
  assert.equal(conversations.get('thread:omt_a'), raced.receipt.orcaSessionId)
  assert.deepEqual(persisted.map(({ chat }) => chat), [replacement, 'new'])
  assert.notEqual(persisted[0].requestId, persisted[1].requestId)
})

test('a lost reply is replayed with the same request and records the chat once', async () => {
  const orca = fakeOrca()
  const feishu = fakeFeishu()
  feishu.add('om_a1', 'topic start')
  const { post, replay, conversations } = delivery({ orca, feishu })
  let input
  orca.timeoutNext()
  const lost = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], (value) => { input = value })
  assert.equal(lost.ok, false)
  assert.equal(lost.requestId, input.requestId)
  assert.equal(conversations.get('thread:omt_a'), undefined)
  const created = orca.open.size

  const replayed = await replay(JSON.parse(JSON.stringify(input)), lost.requestId)
  assert.equal(replayed.ok, true)
  assert.equal(orca.open.size, created)
  assert.equal(orca.sends.at(-1).requestId, lost.requestId)
  assert.equal(conversations.get('thread:omt_a'), replayed.receipt.orcaSessionId)
})

test('a refused send to an open chat is reported without opening another chat', async () => {
  const orca = fakeOrca()
  const feishu = fakeFeishu()
  feishu.add('om_a1', 'topic start')
  feishu.add('om_a2', 'refused')
  const { post } = delivery({ orca, feishu })
  await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })])
  const refusing = { ...orca, invoke: async (entry, args, options) => {
    if (args[0] === 'orchestration') throw Object.assign(new Error('refused'), { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument' } }) })
    return orca.invoke(entry, args, options)
  } }
  const { post: refusedPost } = delivery({ orca: refusing, feishu, conversations: (() => {
    const memory = memoryConversations()
    memory.map.set('thread:omt_a', [...orca.open.keys()][0])
    return memory
  })() })
  const result = await refusedPost({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a2', thread_id: 'omt_a', root_id: 'om_a1' })])
  assert.equal(result.ok, false)
  assert.equal(result.requestId, undefined)
  assert.equal(orca.open.size, 1)
})

test('per-conversation checks need only the bot chat list and status notices keep the Home chat', async () => {
  const orca = fakeOrca({ chats: [] })
  assert.equal(await checkOrcaTarget('orca', target, signal, orca.invoke), undefined)
  const home = uuid(9)
  const calls = []
  const invoke = async (entry, args) => {
    calls.push(args[0])
    if (args[0] === 'bot') return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: home, home: true }] } }) }
    const id = args[args.indexOf('--id') + 1].split(':')[1]
    const receipt = { orcaSessionId: id, requestId: uuid(10), delivery: 'admitted_queued' }
    return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt } }) }
  }
  const { post } = delivery({ orca: { invoke }, feishu: fakeFeishu() })
  const result = await post({ type: 'delivery_test' }, [])
  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, home)
  assert.deepEqual(calls, ['bot', 'agent'])
})

test('a restart during a new-chat send replays the stored request and keeps the chat for later messages', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'message-hub-conversation-test-'))
  const orca = fakeOrca()
  const feishu = fakeFeishu()
  feishu.add('om_a1', 'topic start')
  feishu.add('om_a2', 'follow-up')
  const owner = 'ou_bot'
  let time = Date.parse('2026-12-13T08:00:00.000Z')
  let state = openState(directory, true)
  t.after(() => {
    state.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const event = (id, fields) => hubMessage(mention({ message_id: id, thread_id: 'omt_a', time: new Date(time).toISOString(), ...fields }), owner)
  let pending = []
  function run(runSignal, invoke) {
    const store = state
    const [config] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: target.bot, orcaChatPerConversation: true,
      types: ['bot_mentioned'] }] })
    const waker = orcaSendWaker({ entry: 'orca', target: config.orca, signal: runSignal, timeout: 4000, invoke,
      readMessages: feishu.readMessages, readChat: feishu.readChat, conversations: {
        get: (key) => store.orcaConversationChat('inbox', key),
        set: (key, chatId, expected) => store.setOrcaConversationChat('inbox', key, chatId, expected, time)
      } })
    const route = { ...config, waker }
    const source = {
      init: async () => ({ ownerId: owner }), health: async () => ({ ownerId: owner }),
      async poll() {
        const events = pending
        pending = []
        return { events, cursors: { time, more: false } }
      }
    }
    const checker = createChecker({ state: store, source, signal: runSignal, now: () => time, log() {}, routes: [route],
      postTimeoutMs: 4000, batch: { quietMs: 0, maxWaitMs: 0, maxMessages: 10 } })
    checker.start()
    return { checker, route }
  }

  // The process stops while Orca is handling the first send of a conversation.
  const crash = new AbortController()
  const crashing = async (entry, args, options) => {
    const reply = await orca.invoke(entry, args, options)
    if (args[0] !== 'orchestration') return reply
    // Orca handled the request, but the reply never arrives.
    crash.abort()
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  const first = run(crash.signal, crashing)
  await first.checker.poll()
  time += 1000
  pending = [event('om_a1')]
  await assert.rejects(first.checker.poll(), { name: 'AbortError' })
  assert.equal(orca.sends.length, 1)
  state.close()

  state = openState(directory, true)
  const restarted = run(signal, orca.invoke)
  time += 60_000
  await restarted.checker.verify(restarted.route)
  // Orca holds the reply to the stored request, so the check reads it instead of sending again.
  assert.equal(orca.sends.length, 1)
  assert.equal(orca.requestShows, 1)
  assert.equal(orca.open.size, 1)
  const chat = [...orca.open.keys()][0]
  assert.equal(state.orcaConversationChat('inbox', 'thread:omt_a'), chat)
  assert.equal(state.counts('inbox').delivered, 1)

  pending = [event('om_a2', { root_id: 'om_a1' })]
  await restarted.checker.poll()
  assert.equal(orca.sends.length, 2)
  assert.equal(orca.sends[1].chat, chat)
  assert.equal(state.counts('inbox').delivered, 2)
  assert.equal(state.orcaReceipt('inbox', 'om_a2').orcaSessionId, chat)
})
