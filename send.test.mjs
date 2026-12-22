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
