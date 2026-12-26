import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { configure, InputError } from './config.mjs'
import { createLark } from './lark.mjs'
import { executeOperation } from './operations.mjs'
import { readArgs } from './runtime.mjs'
import { availableTools, callTool } from './server.mjs'
import { openState } from './state.mjs'
import { hasPlainTextMention } from './send.mjs'
import { confirmTerminal } from './send-cli.mjs'
import { PassThrough } from 'node:stream'

const signal = new AbortController().signal
const alpha = { id: '00000000-0000-4000-8000-000000000001', name: 'alpha' }
const beta = { id: '00000000-0000-4000-8000-000000000002', name: 'beta' }
const reply = (key, parent = 'om_first') => ['send', '--reply-to', parent, '--in-thread', '--mention-bot', 'helper',
  '--transport', 'web', '--request-key', key]
const message = (key, text = 'hello') => ['send', '--chat', 'oc_second', '--text', text, '--request-key', key]

function fixture(t, trigger = 'bots') {
  const root = mkdtempSync(join(tmpdir(), 'hub-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = {
    plugins: [{ name: 'web', enabled: true, options: { send: true } }],
    routes: [{ name: 'owner', orcaBot: 'bot:owner' }],
    send: { enabled: true, trigger, notifyRoute: 'owner', bots: [
      { bot: 'bot:alpha', chats: ['oc_first'], actions: ['reply', 'mention-bot'] },
      { bot: `bot:${beta.id}`, chats: ['oc_second'], actions: ['send'], perHour: 1 }
    ] }
  }
  const save = () => writeFileSync(join(root, 'config.local.json'), JSON.stringify(config))
  save()
  const sent = []
  const copies = []
  const prompts = []
  const recalls = []
  let time = 1_000_000
  let caller = alpha
  const lark = {
    auth: async () => ({ ownerId: 'ou_owner', appId: 'cli_fixture' }),
    messageMetadata: async (id) => ({ message_id: id, chat_id: 'oc_first', thread_id: `omt_${id.slice(3)}` }),
    readDeliveryMessages: async ([id]) => [{ message_id: id, content: 'parent preview' }],
    checkChat: async () => {},
    chatBots: async () => [{ id: 'ou_helper', name: 'helper' }],
    chatUsers: async () => [{ id: 'ou_member', name: 'member' }]
  }
  const client = {
    async send(row) {
      sent.push(row)
      return { status: 'sent', internalId: String(sent.length), messageId: `om_sent${sent.length}` }
    },
    async recall(row) {
      recalls.push(row)
      return { status: 'recalled' }
    }
  }
  const options = {
    root, signal, orcaClient: () => ({ identify: async () => caller }), larkClient: () => lark,
    sendOptions: {
      transport: async () => client, now: () => time, copy: async (row) => { copies.push(row); return true },
      confirm: async (text) => { prompts.push(text); return true }
    }
  }
  async function run(argv) {
    let result
    await executeOperation(readArgs(argv), { ...options, print: (line) => { result = JSON.parse(line) } })
    return result
  }
  return { root, config, save, run, options, client, sent, copies, prompts, recalls, lark,
    advance: (ms) => { time += ms }, as: (bot) => { caller = bot } }
}

test('two thread replies contain just one verified bot, with distinct cid and owner copies', async (t) => {
  const f = fixture(t)
  const first = await f.run(reply('one'))
  f.advance(5000)
  const second = await f.run(reply('two', 'om_second'))
  assert.equal(first.status, 'sent')
  assert.equal(second.status, 'sent')
  assert.notEqual(first.send_id, second.send_id)
  assert.notEqual(f.sent[0].cid, f.sent[1].cid)
  assert.deepEqual(f.sent.map(({ thread_id }) => thread_id), ['omt_first', 'omt_second'])
  for (const row of f.sent) {
    assert.equal(row.actor, alpha.id)
    assert.equal(row.text, '')
    assert.equal(row.in_thread, true)
    assert.deepEqual(row.bots, [{ id: 'ou_helper', name: 'helper' }])
    assert.ok(row.cid)
  }
  assert.equal(f.copies.length, 2)
  assert.equal(f.prompts.length, 0)
  assert.deepEqual(await f.run(reply('one')), first)
  await assert.rejects(f.run(reply('one', 'om_other')), /请求键/)
  assert.equal(f.sent.length, 2)
})

test('owner confirmation rechecks identity and destination, expires, and recall requires its own dialog', async (t) => {
  const f = fixture(t, 'owner')
  const pending = await f.run(reply('manual'))
  const id = pending.send_id
  assert.equal(pending.status, 'pending_confirm')
  assert.equal(f.sent.length, 0)
  const original = f.lark.messageMetadata
  f.lark.messageMetadata = async (key) => ({ ...await original(key), chat_id: 'oc_changed' })
  await assert.rejects(f.run(['send', 'confirm', id]), /去向/)
  f.lark.messageMetadata = original
  const confirm = f.options.sendOptions.confirm
  f.options.sendOptions.confirm = async () => false
  assert.equal((await f.run(['send', 'confirm', id])).status, 'pending_confirm')
  f.options.sendOptions.confirm = confirm
  const sent = await f.run(['send', 'confirm', id])
  assert.match(f.prompts[0], /oc_first.*om_first.*parent preview.*helper/s)
  assert.equal(sent.status, 'sent')
  const recall = await f.run(['send', 'recall', id])
  assert.equal(recall.recall_status, 'recalled')
  await f.run(['send', 'recall', id])
  assert.equal(f.recalls.length, 1)
  assert.equal(f.prompts.length, 2)
  const next = await f.run(reply('expires'))
  f.advance(1_800_000)
  assert.equal((await f.run(['send', 'confirm', next.send_id])).reason, 'expired')
  assert.equal(f.sent.length, 1)
})

test('each bot needs one matching group and action rule, unknown callers go to owner', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.run(message('wrongChat')), /白名单/)
  await assert.rejects(f.run(['send', '--chat', 'oc_first', '--text', 'x', '--request-key', 'wrongAction']), /白名单/)
  f.as(beta)
  await assert.rejects(f.run([...message('wrongMention'), '--mention-bot', 'helper']), /白名单/)
  assert.equal((await f.run(message('beta'))).status, 'sent')
  f.advance(5000)
  assert.equal((await f.run(message('quota', 'second'))).reason, 'rate')
  f.as(null)
  assert.equal((await f.run(message('owner'))).status, 'pending_confirm')
  assert.equal(f.sent.length, 1)
  assert.throws(() => readArgs([...reply('spoof'), '--bot', 'alpha']), InputError)
  assert.throws(() => configure({ send: { bots: [{ bot: 'bot:alpha', chats: [], actions: ['send'] }] } }), InputError)
})

test('reject mass mentions, raw markup, people in bot selectors and ambiguous bot names', async (t) => {
  const f = fixture(t)
  for (const text of ['@所有人', '@everyone', '<at user_id="person">', '＠all', '<\u200bat>']) {
    await assert.rejects(f.run([...reply('bad'), '--text', text]), InputError)
  }
  f.lark.chatBots = async () => [{ id: 'ou_one', name: 'helper' }, { id: 'ou_two', name: 'helper' }]
  await assert.rejects(f.run(reply('ambiguous')), /唯一/)
  await assert.rejects(f.run(['send', '--reply-to', 'om_first', '--mention-bot', 'ou_human', '--request-key', 'human']), /唯一/)
  assert.equal(f.sent.length, 0)
})

test('a restricted bot can only mention the configured member once inside an existing thread', async (t) => {
  const f = fixture(t)
  f.config.send.bots[0].threadReplyOnly = true
  f.config.send.bots[0].onlyMentionBot = 'ou_helper'
  f.config.send.bots.push({ bot: `bot:${alpha.id}`, chats: ['oc_first'], actions: ['send', 'reply', 'mention-bot'] })
  f.save()
  f.lark.chatBots = async () => [{ id: 'ou_helper', name: 'helper' }, { id: 'ou_other', name: 'other' }]
  assert.equal((await f.run(reply('allowed'))).status, 'sent')
  f.advance(5000)
  await assert.rejects(f.run(reply('outside').filter((flag) => flag !== '--in-thread')), /已有话题/)
  await assert.rejects(f.run([...reply('extra'), '--text', 'extra']), /一个指定机器人/)
  await assert.rejects(f.run([...reply('many'), '--mention-bot', 'other']), /一个指定机器人/)
  await assert.rejects(f.run([...reply('mixed'), '--mention-user', 'ou_member']), /一个指定机器人/)
  await assert.rejects(f.run(reply('other').map((arg) => arg === 'helper' ? 'other' : arg)), /指定机器人/)
  await assert.rejects(f.run(['send', '--chat', 'oc_first', '--mention-bot', 'helper', '--request-key', 'new']), /已有话题/)
  await assert.rejects(f.run(['send', '--reply-to', 'om_first', '--in-thread', '--text', 'alone', '--request-key', 'empty']), /指定机器人/)
  f.lark.messageMetadata = async (id) => ({ message_id: id, chat_id: 'oc_first' })
  await assert.rejects(f.run(reply('missing')), /已有话题/)
  assert.equal(f.sent.length, 1)
  f.config.send.bots[0].onlyMentionBot = 'helper'
  assert.throws(() => configure(f.config), InputError)
})

test('allowlisted callers still need separate owner approval for each person mention, including mixed MCP requests', async (t) => {
  const f = fixture(t)
  const first = await f.run(['send', '--reply-to', 'om_first', '--mention-user', 'ou_member', '--request-key', 'human'])
  const mixed = await callTool('send', { reply_to: 'om_second', mention_user: ['ou_member'],
    mention_bot: ['helper'], request_key: 'mixed' }, f.options)
  const second = JSON.parse(mixed.content[0].text)
  assert.equal(first.status, 'pending_confirm')
  assert.equal(second.status, 'pending_confirm')
  assert.equal((await f.run([...reply('plain'), '--text', '@member'])).status, 'pending_confirm')
  assert.equal(f.sent.length, 0)
  await f.run(['send', 'confirm', first.send_id])
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].trigger, 'owner')
  assert.deepEqual(f.sent[0].users, [{ id: 'ou_member', name: 'member' }])
  assert.match(f.prompts[0], /真人.*ou_member/)
  assert.equal((await f.run(['sends', 'show', second.send_id])).status, 'pending_confirm')
  f.lark.chatUsers = async () => []
  await assert.rejects(f.run(['send', 'confirm', second.send_id]), /成员/)
  assert.equal(f.sent.length, 1)
})

test('audit rows created before user mentions keep their request keys and an empty member list', async (t) => {
  const f = fixture(t)
  const first = await f.run(reply('legacy'))
  const db = new DatabaseSync(join(f.root, '.bridge', 'state.sqlite'))
  try { db.exec('ALTER TABLE sends DROP COLUMN users') } finally { db.close() }
  assert.deepEqual(await f.run(reply('legacy')), first)
  assert.deepEqual((await f.run(['sends', 'show', first.send_id])).users, [])
  assert.equal(f.sent.length, 1)
})

test('atomic claim persists before transport and a timeout cannot be retried', async (t) => {
  const f = fixture(t)
  let calls = 0
  let during
  f.client.send = async (row) => {
    calls++
    during = await f.run(['sends', 'show', row.send_id])
    throw new Error('private transport detail')
  }
  const results = await Promise.all([f.run(reply('race')), f.run(reply('race'))])
  assert.equal(calls, 1)
  assert.equal(during.status, 'unknown')
  assert.ok(during.cid)
  assert.equal(results[0].send_id, results[1].send_id)
  const retry = await f.run(reply('race'))
  assert.equal(retry.status, 'unknown')
  assert.equal(calls, 1)
  assert.doesNotMatch(JSON.stringify(retry), /private transport/)
  const state = openState(join(f.root, '.bridge'))
  try { assert.equal(state.sends.unknownCount(), 1) } finally { state.close() }
})

test('identity or policy changes during confirmation prevent sending', async (t) => {
  const f = fixture(t, 'owner')
  const { send_id: id } = await f.run(reply('manual'))
  f.options.sendOptions.confirm = async () => {
    f.config.send.enabled = false
    f.save()
    return true
  }
  await assert.rejects(f.run(['send', 'confirm', id]), /配置已变化/)
  f.config.send.enabled = true
  f.save()
  f.lark.auth = async () => ({ ownerId: 'ou_different', appId: 'cli_fixture' })
  await assert.rejects(f.run(['send', 'confirm', id]), /身份/)
  assert.equal(f.sent.length, 0)
})

test('owner copy failures leave a final send and an explicit copy outcome', async (t) => {
  const f = fixture(t)
  f.options.sendOptions.copy = async () => { throw new Error('private copy detail') }
  const sent = await f.run(reply('copied'))
  assert.equal(sent.status, 'sent')
  assert.equal(sent.copy_status, 'failed')
  assert.deepEqual(await f.run(reply('copied')), sent)
  assert.equal(f.sent.length, 1)
})

test('missing transport cannot leave an automatic request pending for confirmation', async (t) => {
  const f = fixture(t)
  f.options.sendOptions.transport = async () => null
  await assert.rejects(f.run(reply('missing')), /暂不可用/)
  assert.deepEqual(await f.run(['sends']), [])
})

test('rate, duplicate and rejection outcomes are audited without automatic fallback', async (t) => {
  const f = fixture(t)
  await f.run(reply('one'))
  f.advance(4999)
  assert.equal((await f.run(reply('two', 'om_second'))).reason, 'rate')
  f.advance(1)
  assert.equal((await f.run(reply('same'))).reason, 'duplicate')
  f.client.send = async () => ({ status: 'failed', reason: 'rejected' })
  assert.equal((await f.run(reply('reject', 'om_second'))).reason, 'rejected')
  f.advance(5000)
  assert.equal((await f.run(reply('third', 'om_third'))).reason, 'rate')
  f.advance(50_000)
  assert.equal((await f.run(reply('new', 'om_third'))).reason, 'rejected')
  assert.equal(f.copies.length, 1)
})

test('audit reads accept stdin, omit text from lists and purge the original after 90 days', async (t) => {
  const f = fixture(t, 'owner')
  f.options.sendOptions.input = Readable.from([Buffer.from('private body')])
  const row = await f.run(['send', '--chat', 'oc_second', '--text-file', '-', '--request-key', 'stdin'])
  const detail = () => f.run(['sends', 'show', row.send_id])
  assert.equal((await detail()).text, 'private body')
  assert.doesNotMatch(JSON.stringify(await f.run(['sends', '--limit', '1'])), /private body/)
  f.advance(90 * 86_400_000)
  const expired = await detail()
  assert.equal(expired.text, null)
  assert.equal(expired.text_hash, createHash('sha256').update('private body').digest('hex'))
})

test('MCP checks configuration at listing and invocation, only send is available', async (t) => {
  const f = fixture(t, 'owner')
  const names = () => availableTools(f.root).map(({ name }) => name)
  assert.ok(!names().includes('send'))
  f.config.send.trigger = 'bots'
  f.save()
  assert.ok(names().includes('send'))
  const args = { request_key: 'mcp', reply_to: 'om_first', in_thread: true, mention_bot: ['helper'] }
  const sent = await callTool('send', args, f.options)
  assert.equal(JSON.parse(sent.content[0].text).status, 'sent')
  for (const name of ['confirm', 'recall', 'sends']) await assert.rejects(callTool(name, {}, f.options), InputError)
  await assert.rejects(callTool('send', { ...args, bot: 'alpha' }, f.options), InputError)
  f.config.plugins[0].options.send = false
  f.save()
  await assert.rejects(callTool('send', args, f.options), InputError)
  await assert.rejects(f.run(reply('disabled')), /开关/)
})

test('read-only member lookup requests the bot bucket and rejects truncation', async () => {
  const data = { bots: [{ member_id: 'ou_helper', name: 'helper' }] }
  const lark = createLark({ signal, profile: 'fixture', invoke: async (_, args) => {
    assert.deepEqual(args.slice(0, 10), ['--profile', 'fixture', 'im', '+chat-members-list', '--as', 'user',
      '--chat-id', 'oc_first', '--member-types', 'bot'])
    assert.ok(args.includes('--page-all'))
    return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, identity: 'user', data })) }
  } })
  assert.deepEqual(await lark.chatBots('oc_first'), [{ id: 'ou_helper', name: 'helper' }])
  data.truncations = ['bot']
  await assert.rejects(lark.chatBots('oc_first'), /完整/)
})

test('audit rows record the configured transport name instead of hardcoding web', async (t) => {
  const f = fixture(t)
  f.config.plugins = [{ name: 'larkagentx', enabled: true, options: {
    send: true, python: 'python', bridge: join(f.root, 'bridge.py'), home: join(f.root, 'home')
  } }]
  f.config.send.transport = 'larkagentx'
  f.save()
  const sent = await f.run(['send', '--reply-to', 'om_first', '--in-thread', '--mention-bot', 'helper',
    '--transport', 'larkagentx', '--request-key', 'lx-explicit'])
  assert.equal(sent.status, 'sent')
  assert.equal(sent.transport, 'larkagentx')
  assert.equal(f.sent[0].transport, 'larkagentx')
  const detail = await f.run(['sends', 'show', sent.send_id])
  assert.equal(detail.transport, 'larkagentx')
  const list = await f.run(['sends', '--limit', '5'])
  assert.equal(list[0].transport, 'larkagentx')
  f.advance(5000)
  const inferred = await f.run(['send', '--reply-to', 'om_second', '--in-thread', '--mention-bot', 'helper',
    '--request-key', 'lx-default'])
  assert.equal(inferred.status, 'sent')
  assert.equal(inferred.transport, 'larkagentx')
  await assert.rejects(f.run(reply('lx-mismatch')), /传输/)
})

test('find-user and find-dm expose read-only CLI and MCP results in text and JSON', async (t) => {
  const f = fixture(t)
  f.lark.findUsers = async (query) => ({
    users: [{
      openId: 'ou_alice', name: 'Alice Zhang', email: 'alice@example.com',
      department: 'Platform', p2pChatId: 'oc_dmalice', hasChatted: true,
      isCrossTenant: false, isActivated: true, chatRecencyHint: 'recent'
    }],
    hasMore: query === 'more'
  })
  f.lark.findDirectChat = async (userId) => ({
    user: { openId: userId, name: 'Alice Zhang', email: 'alice@example.com', department: 'Platform' },
    chatId: userId === 'ou_alice' ? 'oc_dmalice' : null,
    exists: userId === 'ou_alice',
    hasHistory: userId === 'ou_alice',
    lastMessageAt: userId === 'ou_alice' ? '2026-01-01T00:00:00.000Z' : null
  })

  const lines = []
  await executeOperation(readArgs(['find-user', '--query', 'Alice']), { ...f.options, print: (l) => lines.push(l) })
  assert.match(lines.join('\n'), /ou_alice\tAlice Zhang\tPlatform\talice@example\.com\t已有私聊 oc_dmalice/)

  const jsonLines = []
  await executeOperation(readArgs(['find-user', '--query', 'Alice', '--json']), { ...f.options, print: (l) => jsonLines.push(l) })
  assert.equal(JSON.parse(jsonLines.join('\n')).users[0].p2pChatId, 'oc_dmalice')

  const dmText = []
  await executeOperation(readArgs(['find-dm', '--user', 'ou_alice']), { ...f.options, print: (l) => dmText.push(l) })
  assert.match(dmText.join('\n'), /oc_dmalice.*已有历史消息/)

  const dmJson = await callTool('find-dm', { user: 'ou_bob', json: true }, f.options)
  assert.equal(dmJson.isError, false)
  assert.equal(JSON.parse(dmJson.content[0].text).exists, false)

  // createLark unit check for findUsers / findDirectChat
  const calls = []
  const lark = createLark({
    signal, profile: 'fixture',
    invoke: async (_entry, args) => {
      calls.push(args)
      if (args.includes('+search-user') && args.includes('--query=alice')) {
        return { code: 0, stdout: Buffer.from(JSON.stringify({
          ok: true, identity: 'user',
          data: { has_more: false, users: [{ open_id: 'ou_alice', localized_name: 'Alice', email: 'alice@example.com', p2p_chat_id: 'oc_dmalice' }] }
        })) }
      }
      if (args.includes('+search-user') && args.includes('--user-ids')) {
        return { code: 0, stdout: Buffer.from(JSON.stringify({
          ok: true, identity: 'user',
          data: { has_more: false, users: [{ open_id: 'ou_bob', localized_name: 'Bob', p2p_chat_id: '' }] }
        })) }
      }
      if (args.includes('+chat-list')) {
        return { code: 0, stdout: Buffer.from(JSON.stringify({
          ok: true, identity: 'user',
          data: { has_more: false, chats: [{ chat_id: 'oc_dmbob', name: 'Bob', chat_mode: 'p2p', p2p_target_type: 'user', p2p_target_id: 'ou_bob' }] }
        })) }
      }
      return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, identity: 'user', data: { items: [] } })) }
    }
  })
  const found = await lark.findUsers('alice')
  assert.equal(found.users[0].openId, 'ou_alice')
  assert.equal(found.users[0].p2pChatId, 'oc_dmalice')
  const dm = await lark.findDirectChat('ou_bob')
  assert.equal(dm.chatId, 'oc_dmbob')
  assert.equal(dm.exists, true)
  assert.equal(dm.hasHistory, false)
})

test('DM send (--to-user and P2P --chat), --format markdown, SQLite migration, and bot P2P boundary', async (t) => {
  const f = fixture(t)
  f.lark.findDirectChat = async (userId) => ({
    user: { openId: userId, name: userId === 'ou_alice' ? 'Alice' : 'Bob' },
    chatId: userId === 'ou_alice' ? '' : 'oc_dmbob',
    exists: userId !== 'ou_alice',
    hasHistory: false
  })
  f.lark.chatInfo = async (chatId) => ({
    name: chatId === 'oc_dmbob' ? 'Bob' : 'Group',
    mode: chatId === 'oc_dmbob' ? 'p2p' : 'group',
    p2p: chatId === 'oc_dmbob'
  })
  f.lark.listP2PChats = async () => ({
    chats: [{ chatId: 'oc_dmbob', name: 'Bob', targetType: 'user', targetId: 'ou_bob' }],
    hasMore: false
  })

  // CLI argument validation: mutual exclusion & strict format enum
  assert.throws(() => readArgs(['send', '--to-user', 'ou_alice', '--chat', 'oc_first', '--text', 'hi', '--request-key', 'bad1']), InputError)
  assert.throws(() => readArgs(['send', '--to-user', 'ou_alice', '--reply-to', 'om_first', '--text', 'hi', '--request-key', 'bad2']), InputError)
  assert.throws(() => readArgs(['send', '--to-user', 'ou_alice', '--mention-bot', 'helper', '--text', 'hi', '--request-key', 'bad3']), InputError)
  assert.throws(() => readArgs(['send', '--chat', 'oc_first', '--format', 'html', '--text', 'hi', '--request-key', 'bad4']), InputError)
  assert.throws(() => readArgs(['send', '--text', 'hi', '--request-key', 'bad5']), InputError)

  // Point 6 unchanged: allowlisted bot CANNOT auto-send P2P (--to-user or P2P --chat)
  await assert.rejects(f.run(['send', '--to-user', 'ou_alice', '--text', 'hi', '--request-key', 'bot-dm']), /不支持 bot 自动发送私聊/)
  await assert.rejects(f.run(['send', '--chat', 'oc_dmbob', '--text', 'hi', '--request-key', 'bot-dm-chat']), /不支持 bot 自动发送私聊/)

  // Allowlisted bot CAN send Markdown to its allowlisted group via CLI and MCP
  f.as(beta)
  const mdGroup = await f.run(['send', '--chat', 'oc_second', '--format', 'markdown', '--text', '**hello**', '--request-key', 'md-group'])
  assert.equal(mdGroup.status, 'sent')
  assert.equal(mdGroup.format, 'markdown')
  assert.equal(f.sent[0].format, 'markdown')

  // MCP send supports format=markdown
  f.config.send.bots[1].perHour = 5
  f.save()
  f.advance(5000)
  const mcpMd = await callTool('send', { chat: 'oc_second', format: 'markdown', text: '# Heading', request_key: 'mcp-md' }, f.options)
  assert.equal(mcpMd.isError, false)
  assert.equal(JSON.parse(mcpMd.content[0].text).format, 'markdown')

  // Owner sends first-time DM via --to-user with markdown -> pending_confirm -> confirm -> sent & backfills chat_id
  f.as(null)
  f.advance(60_000)
  const dmPending = await f.run(['send', '--to-user', 'ou_alice', '--format', 'markdown', '--text', '**hi alice**', '--request-key', 'dm-alice'])
  assert.equal(dmPending.status, 'pending_confirm')
  assert.equal(dmPending.chat_type, 'p2p')
  assert.equal(dmPending.target_user_id, 'ou_alice')
  assert.equal(dmPending.target_user_name, 'Alice')
  assert.equal(dmPending.format, 'markdown')
  assert.equal(dmPending.chat_id, '')

  f.client.send = async (row) => {
    f.sent.push(row)
    return { status: 'sent', internalId: '99', messageId: 'om_dm1', chatId: 'oc_dmalicecreated' }
  }
  const dmSent = await f.run(['send', 'confirm', dmPending.send_id])
  assert.equal(dmSent.status, 'sent')
  assert.equal(dmSent.chat_id, 'oc_dmalicecreated')
  assert.match(f.prompts.at(-1), /私聊（P2P）.*Alice（ou_alice）.*Markdown/s)

  // Second brand-new DM to a DIFFERENT user does NOT collide on empty chat_id duplicate check
  f.lark.findDirectChat = async (userId) => ({ user: { openId: userId, name: 'Charlie' }, chatId: '', exists: false, hasHistory: false })
  f.advance(5000)
  const dmOther = await f.run(['send', '--to-user', 'ou_charlie', '--format', 'markdown', '--text', '**hi alice**', '--request-key', 'dm-charlie'])
  const dmOtherSent = await f.run(['send', 'confirm', dmOther.send_id])
  assert.equal(dmOtherSent.status, 'sent')

  // N1 regression: if first DM backfill missed chat_id (left '') and second DM discovers chat_id,
  // duplicate check and perChatPerHour STILL match the same recipient via target_user_id.
  f.client.send = async (row) => {
    f.sent.push(row)
    return { status: 'sent', internalId: '101', messageId: null }
  }
  f.lark.findDirectChat = async (userId) => ({ user: { openId: userId, name: 'Dana' }, chatId: '', exists: false, hasHistory: false })
  f.advance(60_000)
  const dmFirstNoBackfill = await f.run(['send', '--to-user', 'ou_dana', '--text', 'first dm body', '--request-key', 'dm-dana-1'])
  const dmFirstSent = await f.run(['send', 'confirm', dmFirstNoBackfill.send_id])
  assert.equal(dmFirstSent.status, 'sent')
  assert.equal(dmFirstSent.chat_id, '')

  f.lark.findDirectChat = async (userId) => ({ user: { openId: userId, name: 'Dana' }, chatId: 'oc_dmdana', exists: true, hasHistory: true })
  f.advance(5000)
  const dmSecondDiscovered = await f.run(['send', '--to-user', 'ou_dana', '--text', 'first dm body', '--request-key', 'dm-dana-2'])
  const dmSecondResult = await f.run(['send', 'confirm', dmSecondDiscovered.send_id])
  assert.equal(dmSecondResult.status, 'failed')
  assert.equal(dmSecondResult.reason, 'duplicate')

  // sends list exposes format and target_user_id/name
  const list = await f.run(['sends', '--limit', '5'])
  assert.equal(list[0].chat_type, 'p2p')
  assert.equal(list[0].target_user_id, 'ou_dana')
  assert.equal(list[0].format, 'text')

  // Forward-compatible SQLite migration: drop new columns and reopen state -> defaults preserved
  const db = new DatabaseSync(join(f.root, '.bridge', 'state.sqlite'))
  try {
    for (const col of ['format', 'chat_type', 'target_user_id', 'target_user_name']) {
      db.exec(`ALTER TABLE sends DROP COLUMN ${col}`)
    }
  } finally { db.close() }
  const migrated = await f.run(['sends', 'show', mdGroup.send_id])
  assert.equal(migrated.format, 'text')
  assert.equal(migrated.chat_type, 'group')
  assert.equal(migrated.target_user_id, null)
})

test('email addresses and inline/fenced code @ markers do not falsely trigger owner confirmation', async (t) => {
  // Pure unit checks for hasPlainTextMention (valid code & emails -> false)
  assert.equal(hasPlainTextMention('请联系 alice@example.com 或 dev.ops+1@sub.corp.cn'), false)
  assert.equal(hasPlainTextMention('安装包 `@wuuli/message-hub` 已更新'), false)
  assert.equal(hasPlainTextMention('run ``a`@张三`b`` now'), false)
  assert.equal(hasPlainTextMention('示例：\n```ts\n@Injectable()\nconst mail = "a@b"\n```'), false)
  assert.equal(hasPlainTextMention('示例：\n  ```py\n@dataclass\nclass A: pass\n  ```'), false)
  assert.equal(hasPlainTextMention('```\n```'), false)
  assert.equal(hasPlainTextMention('~~~py\nprint("hello")\n~~~'), false)

  // Real mentions & B1 adversarial cases -> true
  assert.equal(hasPlainTextMention('请 @member 帮忙看下'), true)
  assert.equal(hasPlainTextMention('请 ＠张三 看下'), true)
  assert.equal(hasPlainTextMention('发给 alice@example.com 并请 @bob 复核'), true)
  assert.equal(hasPlainTextMention('未闭合 ```js\n@bob'), true)
  assert.equal(hasPlainTextMention('发给 @alice@example.com'), true)
  assert.equal(hasPlainTextMention('`~`\n@张三 请看下\n`~`'), true)
  assert.equal(hasPlainTextMention('```\n@张三 请看下\nfoo```'), true)
  assert.equal(hasPlainTextMention('```\nhello\n````\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\n@张三 请看下\n````'), true)
  assert.equal(hasPlainTextMention('```@张三\n```'), true)
  assert.equal(hasPlainTextMention('```\n```\n@张三'), true)

  // R2-B1 adversarial cases: fence parity inversions & CommonMark/renderer differentials -> fail-closed (true)
  assert.equal(hasPlainTextMention(' ```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('  ```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('   ```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention(' ~~~\nhello\n~~~\n@张三 请看下\n~~~'), true)
  assert.equal(hasPlainTextMention('  ~~~\nhello\n~~~\n@张三 请看下\n~~~'), true)
  assert.equal(hasPlainTextMention('示例：\n~~~py\n@dataclass\nclass A: pass\n~~~'), true)
  assert.equal(hasPlainTextMention('    ```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('\t```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\nhello\n    ```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\nhello\n\t```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\nhello\n````\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('````\n@张三 请看下\n````'), true)
  assert.equal(hasPlainTextMention('````\n```\n@张三 请看下\n````'), true)
  assert.equal(hasPlainTextMention('```foo@bar.com\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```js foo\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```js`x\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```js\nhello\n```js\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\n@张三\n```\n```\nhello'), true)
  assert.equal(hasPlainTextMention('- ```\nhello\n```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('```\nhello\r```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('\u00a0```\n@张三 请看下\n```'), true)
  assert.equal(hasPlainTextMention('\uff40\uff40\uff40\n@张三 请看下\n\uff40\uff40\uff40'), true)
  assert.equal(hasPlainTextMention('\uff40@张三 请看下\uff40'), true)

  // R2-N1 adversarial cases: unpaired inline backtick runs -> fail-closed (true)
  assert.equal(hasPlainTextMention('``@张三 请看下`'), true)
  assert.equal(hasPlainTextMention('`@张三 请看下``'), true)
  assert.equal(hasPlainTextMention('```@张三 请看下``'), true)
  assert.equal(hasPlainTextMention('``unclosed `@张三 请看下`'), true)
  assert.equal(hasPlainTextMention('`@foo` 请 @张三 看下'), true)

  // Integration check: allowlisted bot sending email / valid code @ auto-sends without false pending_confirm
  const f = fixture(t)
  f.config.send.bots[1].perHour = 20
  f.save()
  f.as(beta)
  const emailSend = await f.run(message('mail-ok', '反馈请发至 alice@example.com 邮箱'))
  assert.equal(emailSend.status, 'sent')
  f.advance(5000)
  const codeSend = await f.run(message('code-ok', '请检查 `@scope/pkg` 和\n```js\n@Decorator\n```'))
  assert.equal(codeSend.status, 'sent')
  f.advance(65_000)
  const nestedCodeSend = await f.run(message('nested-code-ok', '请检查 ``a`@scope/pkg`b`` 示例'))
  assert.equal(nestedCodeSend.status, 'sent')
  f.advance(65_000)
  // Real plain-text @ STILL requires owner confirmation
  const realMention = await f.run(message('real-at', '联系 alice@example.com 后 @member 确认'))
  assert.equal(realMention.status, 'pending_confirm')
  // B1 / R2-B1 / R2-N1 regressions: malformed fences, parity inversions, and unpaired backticks CANNOT bypass trigger='bots'
  const blockedPayloads = [
    ['b1-mixed-fence', '`~`\n@张三 请看下\n`~`'],
    ['b1-trailing-close', '```\n@张三 请看下\nfoo```'],
    ['r2-b1-space-bt', ' ```\nhello\n```\n@张三 请看下\n```'],
    ['r2-b1-space-tilde', ' ~~~\nhello\n~~~\n@张三 请看下\n~~~'],
    ['r2-b1-3-4-3', '```\nhello\n````\n```\n@张三 请看下\n```'],
    ['r2-b1-email-info', '```foo@bar.com\nhello\n```\n@张三 请看下\n```'],
    ['r2-b1-4space', '    ```\nhello\n```\n@张三 请看下\n```'],
    ['r2-b1-tab', '\t```\nhello\n```\n@张三 请看下\n```'],
    ['r2-b1-gt3-inner', '````\n```\n@张三 请看下\n````'],
    ['r2-b1-unclosed-tail', '```\n@张三 请看下\n```\n```\nhello'],
    ['r2-n1-unpaired', '``@张三 请看下`']
  ]
  for (const [key, payload] of blockedPayloads) {
    const res = await f.run(message(key, payload))
    assert.equal(res.status, 'pending_confirm', `expected pending_confirm for ${key}`)
  }
  assert.equal(f.sent.length, 3)
  // Mass mention inside code block STILL rejected
  await assert.rejects(f.run(message('mass-in-code', '```\n@everyone\n```')), InputError)
})

test('local interactive terminal single-step preview & confirm works for humans and stays blocked for MCP/bots/pipes', async (t) => {
  const f = fixture(t, 'owner')
  f.as(null)
  f.lark.chatInfo = async () => ({ name: 'Demo Group', mode: 'group', p2p: false })

  // 1. Direct confirmTerminal stream check (y -> true, n/empty -> false)
  const inYes = new PassThrough()
  const outYes = new PassThrough()
  let rendered = ''
  outYes.on('data', (chunk) => { rendered += chunk.toString('utf8') })
  const yesPromise = confirmTerminal('目标类型：群聊\r\n正文\r\nhello', { input: inYes, output: outYes })
  inYes.end('y\n')
  assert.equal(await yesPromise, true)
  assert.match(rendered, /发送预览[\s\S]*目标类型：群聊[\s\S]*确认发送/)

  const inNo = new PassThrough()
  const outNo = new PassThrough()
  const noPromise = confirmTerminal('目标类型：群聊', { input: inNo, output: outNo })
  inNo.end('\n')
  assert.equal(await noPromise, false)

  // 2. Interactive human TTY declines -> stays pending_confirm, nothing sent
  const previews = []
  f.options.sendOptions.interactive = true
  f.options.sendOptions.terminalConfirm = async (text) => { previews.push(text); return false }
  const declined = await f.run(['send', '--chat', 'oc_second', '--format', 'markdown', '--text', '**preview**', '--interactive'])
  assert.equal(declined.status, 'pending_confirm')
  assert.equal(f.sent.length, 0)
  assert.match(previews[0], /目标类型：群聊[\s\S]*oc_second（Demo Group）[\s\S]*Markdown[\s\S]*\*\*preview\*\*/)

  // 3. Interactive human TTY accepts -> delivers in one step
  f.options.sendOptions.terminalConfirm = async (text) => { previews.push(text); return true }
  const accepted = await f.run(['send', '--chat', 'oc_second', '--format', 'markdown', '--text', '**confirmed**', '--request-key', 'tty-yes'])
  assert.equal(accepted.status, 'sent')
  assert.equal(f.sent.length, 1)

  // 4. --no-interactive opts back into two-step pending_confirm
  f.advance(5000)
  const twoStep = await f.run(['send', '--chat', 'oc_second', '--text', 'two-step', '--no-interactive', '--request-key', 'tty-optout'])
  assert.equal(twoStep.status, 'pending_confirm')
  assert.equal(f.sent.length, 1)

  // 5. Non-TTY, piped stdin, and bot callers cannot use --interactive
  f.options.sendOptions.interactive = false
  await assert.rejects(f.run(['send', '--chat', 'oc_second', '--text', 'no-tty', '--interactive']), /交互终端/)
  f.options.sendOptions.interactive = true
  f.as(beta)
  await assert.rejects(f.run(['send', '--chat', 'oc_second', '--text', 'bot-tty', '--interactive']), /交互终端/)
  f.as(null)
  f.options.sendOptions.input = Readable.from([Buffer.from('piped')])
  await assert.rejects(f.run(['send', '--chat', 'oc_second', '--text-file', '-', '--interactive']), /交互终端/)
})
