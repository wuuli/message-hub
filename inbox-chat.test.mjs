import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notificationEvent } from './message.mjs'
import { createOrcaDelivery, checkOrcaTarget, NO_REPLY_NOTE, ORCA_SENDER } from './orca-delivery.mjs'
import { configureRoutes } from './routes.mjs'
import { COMMENT_EVENT_KEY, commentMessage } from './sources/lark-bot/comments.mjs'
import { cardMessage } from './sources/lark-bot/cards.mjs'

const signal = new AbortController().signal
const botId = '11111111-2222-3333-4444-555555555555'
const bot = `bot:${botId}`
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const home = uuid(1)
const inbox = uuid(2)
const target = { bot, inbox }
const topicGroup = { name: 'Review Group', topic: true, known: true }

const mention = (fields) => ({ type: 'bot_mentioned', chat_id: 'oc_topic', sender_open_id: 'ou_alice',
  time: '2026-12-13T08:00:00.000Z', message_link: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_topic', ...fields })

function fakeOrca() {
  const open = new Map([[home, { home: true }], [inbox, {}]])
  const sends = []
  const replies = new Map()
  let requestShows = 0
  let showNext
  // Chats that coordinate a Run, and chats whose mail Orca records against another handle.
  const runs = new Map()
  const handles = new Map()
  let failNext
  const value = (args, flag) => {
    const inline = args.find((arg) => arg.startsWith(`--${flag}=`))
    if (inline) return inline.slice(flag.length + 3)
    return args.includes(`--${flag}`) ? args[args.indexOf(`--${flag}`) + 1] : undefined
  }
  async function invoke(entry, args) {
    if (args[0] === 'bot') {
      assert.equal(value(args, 'bot'), botId)
      const chats = [...open].map(([id, row]) => ({ id, ...row }))
      return { stdout: JSON.stringify({ ok: true, result: { chats } }) }
    }
    // Read-only lookup of an earlier request, as `orchestration request-show` answers it.
    if (args[1] === 'request-show') {
      requestShows += 1
      const shown = showNext
      showNext = undefined
      if (shown === 'timeout') throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', code: null, stdout: '' })
      const id = value(args, 'request')
      if (shown === 'pending') return { stdout: JSON.stringify({ ok: true, result: { requestId: id, state: 'pending' } }) }
      const stored = replies.has(id) && JSON.parse(replies.get(id)).result
      const result = stored ? { requestId: id, state: 'completed', receipt: stored } : { requestId: id, state: 'absent' }
      return { stdout: JSON.stringify({ ok: true, result }) }
    }
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'send'])
    const send = { to: value(args, 'to'), chat: value(args, 'chat'), type: value(args, 'type'), from: value(args, 'from'),
      subject: value(args, 'subject'), body: value(args, 'body'), requestId: value(args, 'retry-request') }
    sends.push(send)
    if (replies.has(send.requestId)) return { stdout: replies.get(send.requestId) }
    const failure = failNext
    failNext = undefined
    // The request never reaches Orca, and the caller only sees a timeout.
    if (failure === 'lost') throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', stdout: '' })
    if (failure === 'refuse' || (send.chat && !open.has(send.chat))) {
      throw Object.assign(new Error('refused'), { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'invalid_argument' } }) })
    }
    // Without --chat a handoff lands in the Home chat.
    const chat = send.chat ?? home
    const run = runs.get(chat)
    const message = { id: `msg_${sends.length}`, run_id: run ?? 'run_unbound',
      to_handle: handles.get(chat) ?? (run ? `run:${run}` : `orca_session_id:${chat}`) }
    const stdout = JSON.stringify({ ok: true, result: { message } })
    replies.set(send.requestId, stdout)
    if (failure === 'timeout') throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM', stdout: '' })
    return { stdout }
  }
  return { invoke, sends, open, runs, handles, failNext: (kind) => { failNext = kind },
    showNext: (kind) => { showNext = kind }, get requestShows() { return requestShows } }
}

function fakeFeishu() {
  const messages = new Map()
  const add = (id, text, name = 'Alice') => messages.set(id, { message_id: id, msg_type: 'text', content: JSON.stringify({ text }),
    sender: { id: 'ou_x', name }, message_app_link: `https://applink.feishu.cn/client/message/link/open?token=${id}` })
  add('om_a1', 'please look at MR 42')
  add('om_a2', 'a follow-up without a mention')
  add('om_d1', 'hello in private', 'Bob')
  return {
    readMessages: async (ids) => ids.map((id) => messages.get(id)).filter(Boolean),
    readChat: async (chatId) => chatId === 'oc_topic' ? topicGroup : null
  }
}

const readComment = async (event) => ({ title: 'Design doc', url: 'https://example.feishu.cn/docx/doxFakeDoc', quote: 'q',
  whole: false, text: 'comment body', time: event.time, author: { id: event.sender_open_id, name: 'Carol' }, problems: [] })

let requestIds = 0
function delivery(orca, logs = []) {
  const feishu = fakeFeishu()
  return createOrcaDelivery({ entry: 'orca', target, signal, timeout: 4000, invoke: orca.invoke,
    readMessages: feishu.readMessages, readChat: feishu.readChat, readComment, log: (line) => logs.push(line),
    newRequestId: () => `aaaaaaaa-bbbb-4ccc-8ddd-${String(++requestIds).padStart(12, '0')}` })
}

const comment = () => notificationEvent(commentMessage({ type: COMMENT_EVENT_KEY, event_id: 'ev_1', timestamp: '1700000000123',
  file_token: 'doxFakeDoc', file_type: 'docx', comment_id: 'c1', reply_id: 'r1', notice_type: 'add_comment', is_mentioned: true,
  from_open_id: 'ou_carol', from_user_type: 'user' }, { ownerId: 'ou_bot' }))

test('a callback reaches the fixed inbox with the actor, card ID and quoted value', async () => {
  const orca = fakeOrca()
  const event = notificationEvent(cardMessage({ type: 'card.action.trigger', chat_id: 'oc_topic', event_id: 'click',
    timestamp: '1700000000123', operator_id: 'ou_testOperator', message_id: 'om_testCard', action_tag: 'button',
    action_value: '{"choice":"accept"}', token: 'private' }, { ownerId: 'ou_bot' }, {}))
  const result = await delivery(orca).post(event, [event])
  assert.equal(result.receipt.orcaSessionId, inbox)
  assert.match(orca.sends[0].body, /om_testCard[\s\S]*ou_testOperator[\s\S]*\n> .*accept/)
  assert.doesNotMatch(orca.sends[0].body, /private/)
})

test('a fixed inbox chat is a UUID and excludes a pinned chat or per-conversation chats', () => {
  const [route] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: bot, orcaInboxChat: inbox.toUpperCase() }] })
  assert.equal(route.error, undefined)
  assert.deepEqual(route.orca, { bot, chat: undefined, inbox })
  const [invalid] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: bot, orcaInboxChat: 'new' }] })
  assert.match(invalid.error, /orcaInboxChat/)
  const [pinned] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: bot, orcaInboxChat: inbox, orcaChat: home }] })
  assert.match(pinned.error, /orcaInboxChat/)
  const [split] = configureRoutes({ routes: [{ name: 'inbox', orcaBot: bot, orcaInboxChat: inbox, orcaChatPerConversation: true }] })
  assert.match(split.error, /orcaInboxChat/)
})

test('mentions, topic follow-ups, direct messages and doc comments all hand off to the inbox chat', async () => {
  const orca = fakeOrca()
  const { post } = delivery(orca)
  const persisted = []
  const persist = (input) => persisted.push(input)

  const mentioned = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], persist)
  const followed = await post({ type: 'bot_topic_reply' }, [mention({ type: 'bot_topic_reply', message_id: 'om_a2',
    thread_id: 'omt_a', root_id: 'om_a1' })], persist)
  const direct = await post({ type: 'bot_direct_message' }, [{ type: 'bot_direct_message', chat_id: 'oc_p2p', message_id: 'om_d1',
    sender_open_id: 'ou_bob', time: '2026-12-13T08:05:00.000Z' }], persist)
  const commented = await post({ type: 'bot_doc_comment' }, [comment()], persist)

  for (const result of [mentioned, followed, direct, commented]) {
    assert.equal(result.ok, true)
    assert.equal(result.receipt.orcaSessionId, inbox)
    assert.equal(result.receipt.delivery, 'inbox_chat')
  }
  assert.equal(orca.sends.length, 4)
  for (const send of orca.sends) {
    assert.deepEqual([send.to, send.chat, send.type, send.from], [bot, inbox, 'handoff', 'message-hub'])
    assert.equal(send.from, ORCA_SENDER)
    assert.ok(send.body.endsWith(NO_REPLY_NOTE))
  }
  assert.deepEqual(orca.sends.map(({ subject }) => subject),
    ['Review Group · MR !42', 'Review Group · MR !42', '私聊 · Bob', 'Design doc · 文档评论'])
  assert.match(orca.sends[0].body, /发送人 Alice\n时间 2026-12-13T08:00:00.000Z\n原消息链接 https:\/\/applink.feishu.cn\/.*om_a1/)
  assert.match(orca.sends[1].body, /时间 2026-12-13T08:00:00.000Z\n话题跟帖 thread_id omt_a\n原消息链接 /)
  assert.match(orca.sends[3].body, /文档链接 https:\/\/example.feishu.cn\/docx\/doxFakeDoc\n/)
  assert.match(orca.sends[3].body, /评论 id c1\n/)
  // The request ID is stored before each send, so a restart replays rather than repeats it.
  assert.deepEqual(persisted.map(({ requestId }) => requestId), orca.sends.map(({ requestId }) => requestId))
})

test('a closed inbox chat hands off to Home without opening a chat', async () => {
  const orca = fakeOrca()
  orca.open.delete(inbox)
  const logs = []
  const result = await delivery(orca, logs).post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })])
  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, home)
  assert.equal(result.receipt.delivery, 'home_chat')
  assert.equal(orca.sends.length, 1)
  assert.equal(orca.sends[0].chat, undefined)
  assert.equal(orca.sends[0].type, 'handoff')
  assert.equal(orca.sends[0].subject, 'Review Group · MR !42')
  assert.match(logs.join('\n'), /改投 Home/)
  assert.equal(await checkOrcaTarget('orca', target, signal, orca.invoke), '固定收件 Orca 会话不可用，投递将改投 Home 会话。')
})

test('a send the inbox chat refuses is handed off to Home under a new request', async () => {
  const orca = fakeOrca()
  orca.failNext('refuse')
  const persisted = []
  const result = await delivery(orca).post({ type: 'bot_direct_message' }, [{ type: 'bot_direct_message', chat_id: 'oc_p2p',
    message_id: 'om_d1', sender_open_id: 'ou_bob', time: '2026-12-13T08:05:00.000Z' }], (input) => persisted.push(input))
  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, home)
  assert.deepEqual(orca.sends.map(({ chat }) => chat), [inbox, undefined])
  assert.deepEqual(persisted.map(({ chat }) => chat), [inbox, 'home'])
  assert.notEqual(persisted[0].requestId, persisted[1].requestId)
  assert.equal(orca.sends[1].requestId, persisted[1].requestId)
  assert.equal(orca.sends[1].subject, '私聊 · Bob')
})

test('a lost reply from the inbox chat is replayed, not sent to Home', async () => {
  const orca = fakeOrca()
  const { post, replay } = delivery(orca)
  let input
  orca.failNext('timeout')
  const lost = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], (value) => { input = value })
  assert.equal(lost.ok, false)
  assert.equal(lost.requestId, input.requestId)
  assert.equal(orca.sends.length, 1)
  const replayed = await replay(JSON.parse(JSON.stringify(input)), lost.requestId)
  assert.equal(replayed.ok, true)
  assert.equal(replayed.receipt.orcaSessionId, inbox)
  assert.equal(orca.sends.length, 1)
  assert.equal(orca.requestShows, 1)
})

test('a request Orca never recorded is replayed under its ID, and a slow or busy Orca is checked again later', async () => {
  const orca = fakeOrca()
  const { post, replay } = delivery(orca)
  let input
  orca.failNext('lost')
  const lost = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], (value) => { input = value })
  assert.equal(lost.requestId, input.requestId)
  const copy = () => JSON.parse(JSON.stringify(input))
  for (const kind of ['timeout', 'pending']) {
    orca.showNext(kind)
    const later = await replay(copy(), input.requestId)
    assert.deepEqual([later.ok, later.requestId, later.refused], [false, input.requestId, undefined], kind)
  }
  assert.equal(orca.sends.length, 1)
  const replayed = await replay(copy(), input.requestId)
  assert.equal(replayed.ok, true)
  assert.deepEqual(orca.sends.map(({ chat, requestId }) => [chat, requestId]), [[inbox, input.requestId], [inbox, input.requestId]])
  assert.equal(orca.requestShows, 3)
})

test('an inbox chat coordinating a Run takes its mail in the Run mailbox and still counts as delivered', async () => {
  const orca = fakeOrca()
  orca.runs.set(inbox, 'run_cca31edd4b68')
  const { post, replay } = delivery(orca)
  let input
  const result = await post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })], (value) => { input = value })
  assert.equal(result.ok, true)
  assert.deepEqual([result.receipt.orcaSessionId, result.receipt.orcaRunId, result.receipt.delivery, result.receipt.messageId],
    [inbox, 'run_cca31edd4b68', 'inbox_chat', 'msg_1'])
  const replayed = await replay(JSON.parse(JSON.stringify(input)), input.requestId)
  assert.equal(replayed.ok, true)
  assert.equal(replayed.receipt.orcaRunId, 'run_cca31edd4b68')
  assert.equal(orca.sends.length, 1)

  // Home coordinating a Run is the same case, once the inbox chat is closed.
  orca.open.delete(inbox)
  orca.runs.set(home, 'run_home')
  const fallback = await delivery(orca).post({ type: 'bot_direct_message' }, [{ type: 'bot_direct_message', chat_id: 'oc_p2p',
    message_id: 'om_d1', sender_open_id: 'ou_bob', time: '2026-12-13T08:05:00.000Z' }])
  assert.deepEqual([fallback.ok, fallback.receipt.orcaSessionId, fallback.receipt.orcaRunId], [true, home, 'run_home'])
})

test('mail Orca records against another chat or an unrelated Run is not sent again', async () => {
  for (const handle of [`orca_session_id:${home}`, 'run:run_other']) {
    const orca = fakeOrca()
    orca.handles.set(inbox, handle)
    const result = await delivery(orca).post({ type: 'bot_mentioned' }, [mention({ message_id: 'om_a1', thread_id: 'omt_a' })])
    assert.deepEqual([result.ok, result.refused, result.landed], [false, true, true], handle)
    assert.match(result.reason, /与目标不符/)
    assert.equal(orca.sends.length, 1, handle)
  }
})

test('the inbox check passes while the chat is open and notices follow the fixed inbox', async () => {
  const orca = fakeOrca()
  assert.equal(await checkOrcaTarget('orca', target, signal, orca.invoke), undefined)
  orca.open.delete(inbox)
  orca.open.delete(home)
  assert.match(await checkOrcaTarget('orca', target, signal, orca.invoke), /无法确定/)

  const calls = []
  const invoke = async (entry, args) => {
    calls.push(args[0])
    if (args[0] === 'bot') return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: home, home: true }, { id: inbox }] } }) }
    assert.equal(args[0], 'agent')
    const id = args[args.indexOf('--id') + 1].split(':')[1]
    const receipt = { orcaSessionId: id, requestId: uuid(10), delivery: 'admitted_queued' }
    return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt } }) }
  }
  const result = await delivery({ invoke }).post({ type: 'delivery_test' }, [])
  assert.equal(result.ok, true)
  assert.equal(result.receipt.orcaSessionId, inbox)
  assert.deepEqual(calls, ['bot', 'agent'])
})
