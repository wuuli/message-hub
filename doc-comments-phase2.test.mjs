import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createChecker } from './bridge.mjs'
import { configure, DEFAULT_DOC_POLL } from './config.mjs'
import { exportDocSubs, importDocSubs, mapLegacyJsonToRecord, mapStoreRowToLegacyJson } from './doc-migration.mjs'
import { runDocPollCycle } from './doc-poll.mjs'
import { executeOperation } from './operations.mjs'
import {
  buildDocBaseline,
  evaluateDocSubscription,
  EXTERNAL_INPUT_HEADER,
  formatDocDeliveryMessage,
  mergeDocStatePatch,
  NO_REPLY_NOTE
} from './sources/lark-cli/doc-comments.mjs'
import { LarkError } from './sources/lark-cli/lark.mjs'
import { DOC_FILTER_ALIAS_TO_CANONICAL } from './sources/lark-cli/targets.mjs'
import { openState } from './state.mjs'
import { parseSubscriptionArgs } from './subscription-cli.mjs'
import { migrateSubscriptionSchema } from './subscriptions.mjs'
import {
  buildDirectSendArgs,
  createDirectWaker,
  ensureSecurityHeader,
  extractOrcaMessageId,
  ORCA_DIRECT_SENDER
} from './wakers/orca-direct/index.mjs'

const BOT_A = '11111111-1111-4111-8111-111111111111'
const BOT_B = '22222222-2222-4222-8222-222222222222'
const BOT_C = '33333333-3333-4333-8333-333333333333'
const CHAT_ID = '44444444-4444-4444-8444-444444444444'
const DOC_TOKEN = 'doxcnDemoDocToken00001'
const DOC_URL = `https://example.feishu.cn/docx/${DOC_TOKEN}`
const BASE_NOW = Date.parse('2026-05-01T08:00:00Z')
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

function openTempState(t, writable = true) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-p2-'))
  const state = openState(dir, writable, false)
  t.after(() => {
    try { state.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { dir, state }
}

function makeReply(id, { userId = 'ou_alice', text = 'Looks good', createTime = 1777620000, updateTime = 0, elements = null, images = [] } = {}) {
  return {
    reply_id: id,
    user_id: userId,
    create_time: createTime,
    update_time: updateTime || createTime,
    content: {
      elements: elements ?? [{ type: 'text_run', text_run: { text } }]
    },
    extra: { image_list: images }
  }
}

function makeComment(cid, replies, { userId = 'ou_alice', isWhole = false, isSolved = false, solverUserId = '', solvedTime = 0, quote = 'Selected snippet', createTime = 1777620000 } = {}) {
  return {
    comment_id: cid,
    user_id: userId,
    is_whole: isWhole,
    is_solved: isSolved,
    solver_user_id: solverUserId,
    solved_time: solvedTime,
    quote,
    create_time: createTime,
    reply_list: { replies }
  }
}

function makeDocSub(overrides = {}) {
  const { docState = {}, ...rest } = overrides
  return {
    id: 1,
    legacy_id: 'SUB-001',
    bot_id: BOT_A,
    bot_name: 'DemoBot',
    kind: 'doc',
    target: DOC_TOKEN,
    delivery_mode: 'direct_handoff',
    delivery_on: null,
    delivery_chat: 'home',
    delivery_item: null,
    notify_type: 'handoff',
    extra_note: null,
    status: 'active',
    ...rest,
    docState: {
      docToken: DOC_TOKEN,
      docType: 'docx',
      wikiToken: null,
      docUrl: DOC_URL,
      docTitle: 'Demo Design Spec',
      sheetId: null,
      filter: {},
      includeFields: null,
      seenCommentIds: [],
      seenReplyIds: [],
      replyEditSnapshot: null,
      docSnapshot: null,
      shareSnapshot: null,
      bodyRevisionState: null,
      reactionSnapshot: null,
      cellSnapshot: null,
      nextPollAt: 0,
      ...docState
    }
  }
}

function makeMockRunLark(handlers = {}) {
  const calls = []
  const runLark = async (args, opts = {}) => {
    calls.push({ args, opts })
    const key = args.slice(0, 3).join(' ')
    if (typeof handlers.onCall === 'function') {
      const custom = await handlers.onCall(args, opts)
      if (custom !== undefined) return custom
    }
    if (args[0] === 'drive' && args[1] === '+list-comments') {
      const items = typeof handlers.comments === 'function' ? await handlers.comments(args, opts) : (handlers.comments ?? [])
      return { code: 0, data: { items, has_more: false } }
    }
    if (args[0] === 'contact' && args[1] === '+get-user') {
      const uidIdx = args.indexOf('--user-id')
      const uid = uidIdx >= 0 ? args[uidIdx + 1] : ''
      const name = handlers.users?.[uid] ?? `Name(${uid})`
      return { code: 0, data: { user: { name } } }
    }
    if (args[0] === 'docs' && args[1] === '+fetch') {
      const isFull = args.includes('--detail')
      if (isFull && handlers.fullDoc !== undefined) {
        return typeof handlers.fullDoc === 'function' ? await handlers.fullDoc(args, opts) : handlers.fullDoc
      }
      if (handlers.html !== undefined) {
        const content = typeof handlers.html === 'function' ? await handlers.html() : handlers.html
        return { code: 0, data: { document: { content } } }
      }
      return { code: 0, data: { document: { content: '' } } }
    }
    if (args[0] === 'drive' && args[1] === 'metas' && args[2] === 'batch_query') {
      const metas = typeof handlers.metas === 'function' ? await handlers.metas(args, opts) : (handlers.metas ?? [])
      return { code: 0, data: { metas } }
    }
    if (args[0] === 'drive' && args[1] === '+member-list') {
      const items = typeof handlers.members === 'function' ? await handlers.members(args, opts) : (handlers.members ?? [])
      return { code: 0, data: { items } }
    }
    if (args[0] === 'api' && args[1] === 'GET' && String(args[2]).startsWith('/open-apis/docx/v1/documents/')) {
      const rev = typeof handlers.revision === 'function' ? await handlers.revision(args, opts) : (handlers.revision ?? 10)
      return { code: 0, data: { document: { revision_id: rev } } }
    }
    if (args[0] === 'drive' && args[1] === 'file.comment.replys' && args[2] === 'list') {
      const items = typeof handlers.reactions === 'function' ? await handlers.reactions(args, opts) : (handlers.reactions ?? [])
      return { code: 0, data: { items } }
    }
    if (args[0] === 'sheets' && args[1] === '+cells-get') {
      const ranges = typeof handlers.cells === 'function' ? await handlers.cells(args, opts) : (handlers.cells ?? [])
      return { code: 0, data: { ranges } }
    }
    throw new Error(`Unexpected lark call: ${key}`)
  }
  runLark.calls = calls
  return runLark
}

function addDocToStore(store, overrides = {}, now = BASE_NOW) {
  const { doc = {}, ...rest } = overrides
  return store.add(rest.botId ?? BOT_A, {
    kind: 'doc',
    target: doc.docToken ?? DOC_TOKEN,
    botName: rest.botName ?? 'DemoBot',
    types: ['doc_comment'],
    expiresAt: rest.expiresAt !== undefined ? rest.expiresAt : now + 14 * DAY_MS,
    note: rest.note ?? 'Phase 2 doc watch',
    deliveryMode: 'direct_handoff',
    deliveryOn: rest.deliveryOn ?? null,
    deliveryChat: rest.deliveryChat !== undefined ? rest.deliveryChat : 'home',
    deliveryItem: rest.deliveryItem ?? null,
    notifyType: rest.notifyType ?? 'handoff',
    extraNote: rest.extraNote ?? null,
    legacyId: rest.legacyId ?? null,
    doc: {
      docToken: DOC_TOKEN,
      docType: 'docx',
      docUrl: DOC_URL,
      docTitle: 'Demo Design Spec',
      filter: {},
      seenCommentIds: [],
      seenReplyIds: [],
      ...doc
    }
  }, now, { actor: 'test' })
}

// ============================================================================
// Group A: Async Doc Comments Evaluation Engine
// ============================================================================

test('evaluateDocSubscription: matches new comment & reply, renders rich elements, resolves cached user names', async () => {
  const comments = [
    makeComment('c1', [
      makeReply('r1', {
        userId: 'ou_alice',
        createTime: 1777620000,
        elements: [
          { type: 'text_run', text_run: { text: 'Please check ' } },
          { type: 'person', person: { user_id: 'ou_bob' } },
          { type: 'text_run', text_run: { text: ' ' } },
          { type: 'docs_link', docs_link: { url: 'https://example.feishu.cn/docx/doxcnLinked001' } }
        ]
      }),
      makeReply('r2', { userId: 'ou_alice', text: 'Follow-up note', createTime: 1777620060 })
    ])
  ]
  const runLark = makeMockRunLark({ comments, users: { ou_alice: 'Alice' } })
  const cache = new Map()
  const sub = makeDocSub()

  const res = await evaluateDocSubscription(sub, { runLark, userNameCache: cache, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 2)
  assert.equal(res.matches[0].event, 'comment')
  assert.equal(res.matches[0].reply_id, 'r1')
  assert.equal(res.matches[0].user_name, 'Alice')
  assert.match(res.matches[0].text, /Please check @ou_bob https:\/\/example\.feishu\.cn\/docx\/doxcnLinked001/)
  assert.equal(res.matches[1].event, 'reply')
  assert.equal(res.matches[1].reply_id, 'r2')
  assert.deepEqual(res.postDeliveryPatch.addSeenReplyIds, ['r1', 'r2'])
  assert.deepEqual(res.postDeliveryPatch.addSeenCommentIds, ['c1', 'c1'])
  // User lookup should be cached so contact +get-user is called only once for ou_alice
  const userCalls = runLark.calls.filter((c) => c.args[0] === 'contact')
  assert.equal(userCalls.length, 1)
  assert.equal(cache.get('ou_alice'), 'Alice')
})

test('evaluateDocSubscription: filters AI-marked replies, excludeUsers, excludePrefixes, excludeSuffixes', async () => {
  const comments = [
    makeComment('c1', [
      makeReply('r_ai_prefix', { userId: 'ou_a', text: '【AI回复】自动汇总内容' }),
      makeReply('r_ai_suffix', { userId: 'ou_a', text: '普通文本（AI发送）' }),
      makeReply('r_ai_notice', { userId: 'ou_a', text: '摘要正文，此内容由 AI 工具生成' }),
      makeReply('r_excl_user', { userId: 'ou_bot_self', text: 'Normal reply' }),
      makeReply('r_excl_prefix', { userId: 'ou_a', text: '[AUTO] ignored prefix' }),
      makeReply('r_excl_suffix', { userId: 'ou_a', text: 'ignored suffix #skip   ' }),
      makeReply('r_keep', { userId: 'ou_human', text: 'Real human question' })
    ])
  ]
  const runLark = makeMockRunLark({ comments, users: { ou_human: 'Human' } })
  const sub = makeDocSub({
    docState: {
      filter: {
        excludeAi: true,
        excludeUsers: ['ou_bot_self'],
        excludePrefixes: ['[AUTO]'],
        excludeSuffixes: ['#skip']
      }
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.deepEqual(res.matches.map((m) => m.reply_id), ['r_keep'])
  assert.equal(res.matches[0].user_name, 'Human')
})

test('evaluateDocSubscription: onlyUsers restricts matches to specified users', async () => {
  const comments = [
    makeComment('c1', [
      makeReply('r1', { userId: 'ou_other', text: 'Other comment' }),
      makeReply('r2', { userId: 'ou_vip', text: 'VIP comment' })
    ])
  ]
  const runLark = makeMockRunLark({ comments, users: { ou_vip: 'VIP' } })
  const sub = makeDocSub({ docState: { filter: { onlyUsers: ['ou_vip'] } } })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.deepEqual(res.matches.map((m) => m.reply_id), ['r2'])
})

test('evaluateDocSubscription: onlyComments + alsoUsers captures scoped comments and out-of-scope replies from alsoUsers', async () => {
  const comments = [
    makeComment('c_target', [makeReply('r_in', { userId: 'ou_anyone', text: 'In target thread' })]),
    makeComment('c_other', [
      makeReply('r_out_skip', { userId: 'ou_anyone', text: 'Out of scope' }),
      makeReply('r_out_also', { userId: 'ou_vip', text: 'VIP replied elsewhere' })
    ])
  ]
  const runLark = makeMockRunLark({ comments })
  const sub = makeDocSub({
    docState: { filter: { onlyComments: ['c_target'], alsoUsers: ['ou_vip'] } }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.deepEqual(res.matches.map((m) => m.reply_id), ['r_in', 'r_out_also'])
})

test('evaluateDocSubscription: watchReplyEdits detects edited replies and defers snapshot update to postDeliveryPatch', async () => {
  const comments = [
    makeComment('c1', [
      makeReply('r1', { userId: 'ou_alice', text: 'Edited text', createTime: 1777620000, updateTime: 1777620500 }),
      makeReply('r2', { userId: 'ou_bob', text: 'Unchanged', createTime: 1777620010, updateTime: 1777620010 })
    ])
  ]
  const runLark = makeMockRunLark({ comments })
  const sub = makeDocSub({
    docState: {
      filter: { watchReplyEdits: true },
      seenReplyIds: ['r1', 'r2'],
      replyEditSnapshot: { r1: 1777620000, r2: 1777620010 }
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].event, 'reply_edit')
  assert.equal(res.matches[0].reply_id, 'edit:r1:1777620500')
  // Updated timestamp must ONLY live in postDeliveryPatch, not preDeliveryPatch
  assert.equal(res.preDeliveryPatch.replyEditSnapshotUpdates, undefined)
  assert.equal(res.postDeliveryPatch.replyEditSnapshotUpdates.r1, 1777620500)
})

test('evaluateDocSubscription: includeThread populates thread_before and notifySolved emits solved event', async () => {
  const comments = [
    makeComment('c1', [
      makeReply('r1', { userId: 'ou_alice', text: 'Root question', createTime: 1777620000 }),
      makeReply('r2', { userId: 'ou_bob', text: 'Answer', createTime: 1777620100 })
    ], { isSolved: true, solverUserId: 'ou_carol', solvedTime: 1777620200 })
  ]
  const runLark = makeMockRunLark({
    comments,
    users: { ou_alice: 'Alice', ou_bob: 'Bob', ou_carol: 'Carol' }
  })
  const sub = makeDocSub({
    docState: {
      filter: { includeThread: true, notifySolved: true },
      seenReplyIds: ['r1']
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 2)
  const replyMatch = res.matches.find((m) => m.event === 'reply')
  const solvedMatch = res.matches.find((m) => m.event === 'solved')
  assert.ok(replyMatch)
  assert.equal(replyMatch.thread_before.length, 1)
  assert.equal(replyMatch.thread_before[0].user_name, 'Alice')
  assert.equal(replyMatch.thread_before[0].text, 'Root question')
  assert.ok(solvedMatch)
  assert.equal(solvedMatch.reply_id, 'solved:c1')
  assert.equal(solvedMatch.user_name, 'Carol')
})

test('evaluateDocSubscription: includeCommentRange extracts start_block_id and end_block_id from docs +fetch', async () => {
  const comments = [
    makeComment('7001', [makeReply('r1', { userId: 'ou_alice', text: 'Highlight issue' })])
  ]
  const runLark = makeMockRunLark({
    comments,
    fullDoc: {
      code: 0,
      data: {
        document: {
          content: '<p><comment comment-ids="7001" start-block-id="blk_start_1" end-block-id="blk_end_2">text</comment></p>'
        }
      }
    }
  })
  const sub = makeDocSub({ docState: { filter: { includeCommentRange: true } } })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].start_block_id, 'blk_start_1')
  assert.equal(res.matches[0].end_block_id, 'blk_end_2')
})

test('evaluateDocSubscription: quietMinutes holds fresh comments and flushes later, while bodyRevisions still emit', async () => {
  const nowSec = Math.floor(BASE_NOW / 1000)
  const comments = [
    makeComment('c1', [makeReply('r1', { userId: 'ou_alice', text: 'Fresh comment', createTime: nowSec - 60 })])
  ]
  const runLark = makeMockRunLark({ comments, revision: 12 })
  const sub = makeDocSub({
    docState: {
      filter: { quietMinutes: 5, watchBodyRevisions: true, bodyQuietMinutes: 10 },
      bodyRevisionState: {
        baseRev: 10,
        baseAt: new Date(BASE_NOW - 30 * 60_000).toISOString(),
        pending: { fromRev: 10, toRev: 12, firstEditSec: nowSec - 900, lastEditSec: nowSec - 700 }
      }
    }
  })

  // Comment is only 60s old (< 5m quiet window) -> held; body revision has been quiet 700s (>= 10m) -> emitted!
  const res1 = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res1.heldByQuietWindow, true)
  assert.equal(res1.matches.length, 1)
  assert.equal(res1.matches[0].reply_id, 'body-rev-10-12')

  // 6 minutes later -> comment flushes!
  const res2 = await evaluateDocSubscription(
    makeDocSub({ docState: { filter: { quietMinutes: 5 } } }),
    { runLark, nowMs: BASE_NOW + 6 * 60_000 }
  )
  assert.equal(res2.heldByQuietWindow, false)
  assert.deepEqual(res2.matches.map((m) => m.reply_id), ['r1'])
})

test('evaluateDocSubscription: watchBodyEdits diffs sections, honors ignoreEditorIds, defers docSnapshot on match', async () => {
  const runLark = makeMockRunLark({
    comments: [],
    metas: [{ latest_modify_time: 1777621000, latest_modify_user: 'ou_editor' }],
    html: '<h1>Intro</h1><p>Hello</p><h2>Section A</h2><p>Updated body text</p><h2>Section B</h2><p>New section</p>'
  })
  const baseSnap = {
    latestModifyTime: 1777620000,
    sections: {
      Intro: createHash('sha1').update('<h1>Intro</h1><p>Hello</p>').digest('hex').slice(0, 12),
      'Section A': createHash('sha1').update('<h2>Section A</h2><p>Old body text</p>').digest('hex').slice(0, 12)
    }
  }
  const sub = makeDocSub({
    docState: { filter: { watchBodyEdits: true }, docSnapshot: baseSnap }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].event, 'body_edit')
  assert.equal(res.matches[0].reply_id, 'edit:1777621000')
  assert.match(res.matches[0].text, /Section A/)
  assert.match(res.matches[0].text, /Section B/)
  assert.equal(res.preDeliveryPatch.docSnapshot, undefined)
  assert.equal(res.postDeliveryPatch.docSnapshot.latestModifyTime, 1777621000)

  // With ignoreEditorIds matching ou_editor: 0 matches, snapshot advances in preDeliveryPatch
  const subIgnored = makeDocSub({
    docState: { filter: { watchBodyEdits: true, ignoreEditorIds: ['ou_editor'] }, docSnapshot: baseSnap }
  })
  const resIgnored = await evaluateDocSubscription(subIgnored, { runLark, nowMs: BASE_NOW })
  assert.equal(resIgnored.matches.length, 0)
  assert.equal(resIgnored.preDeliveryPatch.docSnapshot.latestModifyTime, 1777621000)
})

test('evaluateDocSubscription: watchShares detects new members and defers shareSnapshot to postDeliveryPatch', async () => {
  const runLark = makeMockRunLark({
    comments: [],
    members: [
      { member_type: 'openid', member_id: 'ou_existing', perm: 'edit' },
      { member_type: 'openid', member_id: 'ou_newcomer', perm: 'view' }
    ],
    users: { ou_newcomer: 'Newcomer' }
  })
  const sub = makeDocSub({
    docState: {
      filter: { watchShares: true },
      shareSnapshot: ['openid:ou_existing:edit']
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].event, 'shared')
  assert.equal(res.matches[0].reply_id, 'share:openid:ou_newcomer:view')
  assert.equal(res.matches[0].user_name, 'Newcomer')
  assert.equal(res.preDeliveryPatch.shareSnapshot, undefined)
  assert.deepEqual(res.postDeliveryPatch.shareSnapshot, ['openid:ou_existing:edit', 'openid:ou_newcomer:view'])
})

test('evaluateDocSubscription: watchBodyRevisions tracks pending in preDeliveryPatch and advances baseRev in postDeliveryPatch', async () => {
  const t0 = BASE_NOW
  const t0Sec = Math.floor(t0 / 1000)
  const runLark = makeMockRunLark({
    comments: [],
    revision: 15,
    metas: [{ latest_modify_time: t0Sec - 30 }]
  })
  const sub = makeDocSub({
    docState: {
      filter: { watchBodyRevisions: true, bodyQuietMinutes: 10 },
      bodyRevisionState: { baseRev: 12, baseAt: new Date(t0 - HOUR_MS).toISOString() }
    }
  })

  // Step 1: revision bumped 12 -> 15 only 30s ago -> pending saved in preDeliveryPatch, 0 matches
  const r1 = await evaluateDocSubscription(sub, { runLark, nowMs: t0 })
  assert.equal(r1.matches.length, 0)
  assert.equal(r1.preDeliveryPatch.bodyRevisionState.pending.fromRev, 12)
  assert.equal(r1.preDeliveryPatch.bodyRevisionState.pending.toRev, 15)
  assert.equal(r1.postDeliveryPatch.bodyRevisionState, undefined)

  // Step 2: 12 minutes later, no further edits -> emits body_edit, baseRev advances ONLY in postDeliveryPatch
  const sub2 = makeDocSub({
    docState: {
      filter: { watchBodyRevisions: true, bodyQuietMinutes: 10 },
      bodyRevisionState: r1.preDeliveryPatch.bodyRevisionState
    }
  })
  const r2 = await evaluateDocSubscription(sub2, { runLark, nowMs: t0 + 12 * 60_000 })
  assert.equal(r2.matches.length, 1)
  assert.equal(r2.matches[0].event, 'body_edit')
  assert.equal(r2.matches[0].from_revision, 12)
  assert.equal(r2.matches[0].to_revision, 15)
  assert.equal(r2.postDeliveryPatch.bodyRevisionState.baseRev, 15)
  assert.equal(r2.postDeliveryPatch.bodyRevisionState.pending, undefined)
})

test('evaluateDocSubscription: watchReactions detects reaction increments on onlyComments', async () => {
  const runLark = makeMockRunLark({
    comments: [],
    reactions: [
      {
        reply_id: 'r1',
        reactions: [{ reaction_key: 'THUMBSUP', count: 2, ahead_users: [{ user_id: 'ou_fan' }] }]
      }
    ],
    users: { ou_fan: 'FanUser' }
  })
  const sub = makeDocSub({
    docState: {
      filter: { watchReactions: true, onlyComments: ['c1'] },
      reactionSnapshot: { 'c1:r1:THUMBSUP': 1 }
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].event, 'reaction')
  assert.equal(res.matches[0].reply_id, 'reaction:c1:r1:THUMBSUP:2')
  assert.equal(res.matches[0].user_name, 'FanUser')
  assert.equal(res.postDeliveryPatch.reactionSnapshot['c1:r1:THUMBSUP'], 2)
})

test('evaluateDocSubscription: watchCells detects cell value changes in watchCellsRange', async () => {
  const runLark = makeMockRunLark({
    comments: [],
    cells: [{
      col_indices: ['C'],
      row_indices: [29, 30],
      cells: [[{ value: 'Stable' }], [{ value: 'Shipped' }]]
    }]
  })
  const sub = makeDocSub({
    docState: {
      docType: 'sheet',
      sheetId: 'shtDemo01',
      filter: { watchCells: true, watchCellsRange: 'C29:C30' },
      cellSnapshot: { C29: 'Stable', C30: 'Pending' }
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].event, 'cell_change')
  const expectedHash = createHash('sha1').update('Shipped').digest('hex').slice(0, 8)
  assert.equal(res.matches[0].reply_id, `cell:C30:${expectedHash}`)
  assert.match(res.matches[0].text, /C30.*Pending.*Shipped/)
  assert.deepEqual(res.postDeliveryPatch.cellSnapshot, { C29: 'Stable', C30: 'Shipped' })
})

test('evaluateDocSubscription: deferred baselinePending initializes full baseline with zero historical matches', async () => {
  const runLark = makeMockRunLark({
    comments: [makeComment('c1', [makeReply('r_old', { text: 'Old comment', createTime: 1777600000 })])],
    metas: [{ latest_modify_time: 1777600000 }],
    html: '<h1>Heading</h1><p>Initial text</p>',
    members: [{ member_type: 'openid', member_id: 'ou_a', perm: 'edit' }],
    revision: 8
  })
  const sub = makeDocSub({
    docState: {
      filter: { baselinePending: true, watchBodyEdits: true, watchShares: true, watchBodyRevisions: true }
    }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.baselineInitialized, true)
  assert.equal(res.matches.length, 0)
  assert.deepEqual(res.preDeliveryPatch.seenReplyIds, ['r_old'])
  assert.deepEqual(res.preDeliveryPatch.seenCommentIds, ['c1'])
  assert.equal(res.preDeliveryPatch.docSnapshot.latestModifyTime, 1777600000)
  assert.deepEqual(res.preDeliveryPatch.shareSnapshot, ['openid:ou_a:edit'])
  assert.equal(res.preDeliveryPatch.bodyRevisionState.baseRev, 8)
  assert.equal(res.preDeliveryPatch.filter.baselinePending, undefined)
})

test('evaluateDocSubscription: noBaseline emits existing comments immediately without suppressing history', async () => {
  const runLark = makeMockRunLark({
    comments: [makeComment('c1', [makeReply('r_old', { text: 'Historical comment' })])]
  })
  const sub = makeDocSub({
    docState: { filter: { noBaseline: true, baselinePending: true } }
  })

  const res = await evaluateDocSubscription(sub, { runLark, nowMs: BASE_NOW })
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].reply_id, 'r_old')
})

test('formatDocDeliveryMessage: includes security header, no-reply note, revision, block range, thread_before, and title truncation', () => {
  const longTitle = 'A'.repeat(65)
  const sub = makeDocSub({
    extra_note: 'Handle carefully',
    docState: { docTitle: longTitle, filter: { includeCommentRange: true } }
  })
  const { subject, body } = formatDocDeliveryMessage(sub, [
    {
      comment_id: 'c1',
      reply_id: 'r2',
      event: 'reply',
      is_whole: false,
      is_solved: false,
      quote: 'Quoted text',
      user_id: 'ou_bob',
      user_name: 'Bob',
      create_time: '2026-05-01T08:00:00Z',
      text: 'Reply body',
      image_list: ['img_1'],
      start_block_id: 'blk_1',
      end_block_id: 'blk_2',
      from_revision: 3,
      to_revision: 5,
      first_edit_time: '2026-05-01T07:30:00Z',
      last_edit_time: '2026-05-01T07:45:00Z',
      thread_before: [
        { reply_id: 'r1', user_id: 'ou_alice', user_name: 'Alice', create_time: '2026-05-01T07:00:00Z', text: 'Parent' }
      ]
    }
  ], BASE_NOW)

  assert.ok(subject.includes('SUB-001'))
  assert.ok(subject.includes('…'))
  assert.ok(body.startsWith(EXTERNAL_INPUT_HEADER))
  assert.ok(body.includes('Handle carefully'))
  assert.ok(body.includes('revision 变更：3 → 5'))
  assert.ok(body.includes('start_block_id=blk_1, end_block_id=blk_2'))
  assert.ok(body.includes('thread_before（共 1 条）'))
  assert.ok(body.includes('Alice（ou_alice）'))
  assert.ok(body.includes(NO_REPLY_NOTE))
})

test('mergeDocStatePatch: unwraps nested docState and preserves prior seenReplyIds across patches', () => {
  const sub = makeDocSub({
    docState: {
      seenReplyIds: ['r1', 'r2'],
      seenCommentIds: ['c1'],
      replyEditSnapshot: { r1: 100 }
    }
  })
  const merged = mergeDocStatePatch(
    sub,
    { replyEditSnapshotUpdates: { r2: 200 } },
    { addSeenReplyIds: ['r2', 'r3'], addSeenCommentIds: ['c2'], replyEditSnapshotUpdates: { r1: 150 } }
  )
  assert.deepEqual(merged.seenReplyIds, ['r1', 'r2', 'r3'])
  assert.deepEqual(merged.seenCommentIds, ['c1', 'c2'])
  assert.deepEqual(merged.replyEditSnapshot, { r1: 150, r2: 200 })
})

// ============================================================================
// Group B: Async orca-direct Waker
// ============================================================================

test('buildDirectSendArgs: formats local --item, local --chat, home omission, remote --on with spaces, and notify types', () => {
  const localItem = buildDirectSendArgs(
    { bot_id: BOT_A, delivery_item: 42, delivery_chat: 'home', notify_type: 'question' },
    { subject: 'Subj', bodyFile: '/tmp/body.md' }
  )
  assert.deepEqual(localItem, [
    'orchestration', 'send',
    '--environment', 'local',
    '--from', ORCA_DIRECT_SENDER,
    '--to', `bot:${BOT_A}`,
    '--type', 'question',
    '--item', '42',
    '--subject', 'Subj',
    '--body-file', '/tmp/body.md',
    '--json'
  ])

  const localHome = buildDirectSendArgs(
    { bot_id: BOT_A, delivery_chat: 'home', notify_type: 'handoff' },
    { subject: 'Home', bodyFile: '/tmp/h.md' }
  )
  assert.equal(localHome.includes('--chat'), false)
  assert.equal(localHome.includes('--item'), false)

  const localChat = buildDirectSendArgs(
    { bot_id: BOT_A, delivery_chat: CHAT_ID, notify_type: 'status' },
    { subject: 'Chat', bodyFile: '/tmp/c.md' }
  )
  assert.equal(localChat[localChat.indexOf('--chat') + 1], CHAT_ID)
  assert.equal(localChat[localChat.indexOf('--type') + 1], 'status')

  const remoteWithSpace = buildDirectSendArgs(
    { bot_id: BOT_B, delivery_on: 'Mac Studio', delivery_item: 99, delivery_chat: CHAT_ID },
    { subject: 'Remote', bodyFile: '/tmp/r.md' }
  )
  assert.equal(remoteWithSpace[remoteWithSpace.indexOf('--environment') + 1], 'Mac Studio')
  assert.equal(remoteWithSpace.includes('--item'), false)
  assert.equal(remoteWithSpace[remoteWithSpace.indexOf('--chat') + 1], CHAT_ID)
})

test('ensureSecurityHeader: prepends EXTERNAL_INPUT_HEADER once and preserves existing headers', () => {
  const added = ensureSecurityHeader('Plain content')
  assert.equal(added, `${EXTERNAL_INPUT_HEADER}\n\nPlain content`)
  assert.equal(ensureSecurityHeader(added), added)
  const alt = '[安全提示：外部输入]\n\nAlready marked'
  assert.equal(ensureSecurityHeader(alt), alt)
})

test('extractOrcaMessageId: parses JSON receipts, text fallback, and rejects ok=false or missing receipt', () => {
  assert.equal(extractOrcaMessageId(JSON.stringify({ ok: true, result: { messageId: 'msg_101' } })), 'msg_101')
  assert.equal(extractOrcaMessageId(JSON.stringify({ ok: true, result: { receipt: { message: { id: 'msg_102' } } } })), 'msg_102')
  assert.equal(extractOrcaMessageId('Delivered messageId=msg_103 ok'), 'msg_103')
  assert.equal(extractOrcaMessageId(JSON.stringify({ ok: false, result: { messageId: 'msg_bad' } })), null)
  assert.equal(extractOrcaMessageId(JSON.stringify({ ok: true, result: {} })), null)
  assert.equal(extractOrcaMessageId(''), null)
})

test('createDirectWaker: writes secured temp body file, strips ORCA_* env, confirms receipt, and deletes temp file', async () => {
  const prevOrcaEnv = process.env.ORCA_TEST_SECRET
  process.env.ORCA_TEST_SECRET = 'must-not-leak'
  let capturedBodyFile = null
  let capturedBodyContent = null
  let capturedEnv = null
  try {
    const waker = createDirectWaker({
      entry: 'orca',
      invoke: async (_entry, args, opts) => {
        capturedBodyFile = args[args.indexOf('--body-file') + 1]
        capturedBodyContent = readFileSync(capturedBodyFile, 'utf8')
        capturedEnv = opts.env
        return { stdout: JSON.stringify({ ok: true, result: { messageId: 'msg_confirmed_1' } }), stderr: '' }
      }
    })
    const res = await waker.deliver({
      sub: makeDocSub(),
      subject: 'Test Subject',
      body: 'Body without header'
    })
    assert.equal(res.ok, true)
    assert.equal(res.receipt.messageId, 'msg_confirmed_1')
    assert.ok(capturedBodyContent.startsWith(EXTERNAL_INPUT_HEADER))
    assert.equal(Object.hasOwn(capturedEnv, 'ORCA_TEST_SECRET'), false)
    assert.equal(existsSync(capturedBodyFile), false)
  } finally {
    if (prevOrcaEnv === undefined) delete process.env.ORCA_TEST_SECRET
    else process.env.ORCA_TEST_SECRET = prevOrcaEnv
  }
})

test('createDirectWaker: treats missing messageId receipt as transient failure and cleans up temp file', async () => {
  let capturedBodyFile = null
  const waker = createDirectWaker({
    entry: 'orca',
    invoke: async (_entry, args) => {
      capturedBodyFile = args[args.indexOf('--body-file') + 1]
      return { stdout: JSON.stringify({ ok: true, result: { status: 'queued' } }), stderr: '' }
    }
  })
  const res = await waker.deliver({ sub: makeDocSub(), subject: 'Subj', body: 'Body' })
  assert.equal(res.ok, false)
  assert.equal(res.errorKind, 'transient')
  assert.equal(res.receipt, null)
  assert.equal(existsSync(capturedBodyFile), false)
})

test('createDirectWaker: classifies ok=false and subprocess errors into target_gone, rate_limit, and transient', async () => {
  const goneWaker = createDirectWaker({
    entry: 'orca',
    invoke: async () => ({
      stdout: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'bot not found' } }),
      stderr: ''
    })
  })
  const gone = await goneWaker.deliver({ sub: makeDocSub(), subject: 'S', body: 'B' })
  assert.equal(gone.ok, false)
  assert.equal(gone.errorKind, 'target_gone')

  const rateWaker = createDirectWaker({
    entry: 'orca',
    invoke: async () => {
      const err = new Error('HTTP 429 too many requests')
      err.stderr = 'rate limit exceeded'
      throw err
    }
  })
  const rated = await rateWaker.deliver({ sub: makeDocSub(), subject: 'S', body: 'B' })
  assert.equal(rated.ok, false)
  assert.equal(rated.errorKind, 'rate_limit')

  const transientWaker = createDirectWaker({
    entry: 'orca',
    invoke: async () => {
      const err = new Error('ECONNRESET socket hang up')
      throw err
    }
  })
  const transient = await transientWaker.deliver({ sub: makeDocSub(), subject: 'S', body: 'B' })
  assert.equal(transient.ok, false)
  assert.equal(transient.errorKind, 'transient')
})

// ============================================================================
// Group C: runDocPollCycle Atomic Cursors, Timeout, Concurrency, Auth & GC
// ============================================================================

test('runDocPollCycle: commits pre+post atomically on receipt, preserves prior seenReplyIds, audits, updates snapshot & lastDocPollAt', async (t) => {
  const { dir, state } = openTempState(t)

  const subId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-101',
    doc: { seenReplyIds: ['r_prev'], seenCommentIds: ['c_prev'] }
  })

  const runLark = makeMockRunLark({
    comments: [makeComment('c_new', [makeReply('r_new', { userId: 'ou_alice', text: 'New feedback' })])],
    users: { ou_alice: 'Alice' }
  })
  const lark = { run: (_op, args, opts) => runLark(args, opts), auth: async () => ({ ownerId: 'ou_owner', canRefresh: false }) }
  const directWaker = {
    deliver: async ({ subject, body }) => {
      assert.ok(subject.includes('SUB-101'))
      assert.ok(body.startsWith(EXTERNAL_INPUT_HEADER))
      return { ok: true, errorKind: null, error: null, receipt: { messageId: 'msg_ok_1' } }
    }
  }

  const report = await runDocPollCycle({ state, lark, directWaker, now: () => BASE_NOW + 60_000 })
  assert.equal(report.ok, true)
  assert.equal(report.results.length, 1)
  assert.equal(report.results[0].status, 'delivered')
  assert.equal(report.results[0].messageId, 'msg_ok_1')

  const saved = state.subscriptions.getDocSubscription(subId)
  assert.deepEqual(saved.docState.seenReplyIds, ['r_prev', 'r_new'])
  assert.deepEqual(saved.docState.seenCommentIds, ['c_prev', 'c_new'])
  assert.equal(saved.last_delivered_at, BASE_NOW + 60_000)
  assert.equal(state.get('lastDocPollAt'), new Date(BASE_NOW + 60_000).toISOString())

  const audits = state.subscriptions.auditLog({ subscriptionId: subId, action: 'delivered' })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].detail.messageId, 'msg_ok_1')

  const snapPath = join(dir, 'subscriptions-snapshot.json')
  assert.equal(existsSync(snapPath), true)
  const snap = JSON.parse(readFileSync(snapPath, 'utf8'))
  assert.equal(snap.subscriptions[0].lastDeliveredAt, new Date(BASE_NOW + 60_000).toISOString())
})

test('runDocPollCycle: on delivery failure commits only preDeliveryPatch, keeps seenReplyIds for retry, preserves last_error, retires target_gone after 5x/12h', async (t) => {
  const { dir, state } = openTempState(t)

  const subId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-102',
    doc: {
      filter: { watchBodyRevisions: true, bodyQuietMinutes: 10 },
      seenReplyIds: ['r_existing'],
      bodyRevisionState: { baseRev: 5, baseAt: new Date(BASE_NOW - HOUR_MS).toISOString() }
    }
  })

  const runLark = makeMockRunLark({
    comments: [makeComment('c1', [makeReply('r_pending', { text: 'Must retry on failure' })])],
    revision: 6,
    metas: [{ latest_modify_time: Math.floor(BASE_NOW / 1000) - 30 }]
  })
  const lark = { run: (_op, args, opts) => runLark(args, opts), auth: async () => ({ ownerId: 'ou_owner', canRefresh: false }) }
  const failingWaker = {
    deliver: async () => ({ ok: false, errorKind: 'target_gone', error: 'bot not found', receipt: null })
  }

  // First failure at T0: preDeliveryPatch (pending revision 5->6) committed, seenReplyIds UNCHANGED, last_error preserved
  const r1 = await runDocPollCycle({ state, lark, directWaker: failingWaker, now: () => BASE_NOW })
  assert.equal(r1.results[0].status, 'delivery_failed')
  assert.equal(r1.results[0].retired, false)

  const afterFail = state.subscriptions.getDocSubscription(subId)
  assert.deepEqual(afterFail.docState.seenReplyIds, ['r_existing'])
  assert.equal(afterFail.docState.bodyRevisionState.pending.toRev, 6)
  assert.equal(afterFail.consecutive_delivery_errors, 1)
  assert.equal(afterFail.last_error_kind, 'target_gone')
  assert.match(afterFail.last_error, /bot not found/)

  // 4 more failures spanning >= 12h -> retires as retired_target_gone
  for (let i = 1; i <= 4; i += 1) {
    const tNow = BASE_NOW + i * 3.5 * HOUR_MS
    const r = await runDocPollCycle({ state, lark, directWaker: failingWaker, now: () => tNow })
    if (i < 4) assert.equal(r.results[0].retired, false)
    else assert.equal(r.results[0].retired, true)
  }
  const retired = state.subscriptions.getDocSubscription(subId)
  assert.equal(retired.status, 'retired_target_gone')
  assert.deepEqual(retired.docState.seenReplyIds, ['r_existing'])
})

test('runDocPollCycle: auth/auth_scope aborts cycle without incrementing doc errors and routes into checker.reportLoginExpired', async (t) => {
  const { dir, state } = openTempState(t)

  const id1 = addDocToStore(state.subscriptions, { legacyId: 'SUB-201', doc: { docToken: 'doxcnAuth001' } })
  const id2 = addDocToStore(state.subscriptions, { legacyId: 'SUB-202', doc: { docToken: 'doxcnAuth002' } })

  const notices = []
  const route = {
    name: 'default',
    types: null,
    chats: null,
    post: async (payload) => {
      notices.push(payload)
      return { ok: true }
    }
  }
  const checker = createChecker({
    state,
    routes: [route],
    watchLogin: true,
    signal: new AbortController().signal,
    log: () => {},
    now: () => BASE_NOW
  })

  // 1) Auth expired error: aborts cycle after first sub, 0 consecutive_doc_errors, sends unified login_expired notice
  let calls = 0
  const larkAuthFail = {
    run: async () => {
      calls += 1
      throw new LarkError('登录已过期', 'auth', 'auth', { upstreamCode: 99991663 })
    }
  }
  const rAuth = await runDocPollCycle({
    state,
    lark: larkAuthFail,
    directWaker: { deliver: async () => { throw new Error('must not deliver') } },
    now: () => BASE_NOW,
    onAuthExpired: (checked, detail) => checker.reportLoginExpired(checked, detail)
  })
  assert.equal(rAuth.ok, false)
  assert.equal(rAuth.authFailure.errorKind, 'auth')
  assert.equal(calls, 1)
  assert.equal(state.subscriptions.getDocSubscription(id1).consecutive_doc_errors, 0)
  assert.equal(state.subscriptions.getDocSubscription(id2).consecutive_doc_errors, 0)
  assert.equal(state.get('login')?.status, 'invalid')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].type, 'login_expired')

  // 2) Auth scope error: updates state login status to 'permissions' without triggering consecutive_doc_errors
  const larkScopeFail = {
    run: async () => {
      const err = new LarkError('缺少只读权限', 'permissions', 'permissions')
      err.upstreamCode = 99991672
      throw err
    }
  }
  const rScope = await runDocPollCycle({
    state,
    lark: larkScopeFail,
    directWaker: { deliver: async () => { throw new Error('must not deliver') } },
    now: () => BASE_NOW + 1000,
    onAuthExpired: (checked, detail) => checker.reportLoginExpired(checked, detail)
  })
  assert.equal(rScope.ok, false)
  assert.equal(rScope.authFailure.errorKind, 'auth_scope')
  assert.equal(state.get('login')?.status, 'permissions')
  assert.equal(state.subscriptions.getDocSubscription(id1).consecutive_doc_errors, 0)
})

test('runDocPollCycle: doc_inaccessible 5x/3.8h retires when lark.auth() valid (canRefresh=false), blocked when auth invalid', async (t) => {
  const { dir, state } = openTempState(t)

  const subId = addDocToStore(state.subscriptions, { legacyId: 'SUB-301', doc: { docToken: 'doxcnGone001' } })
  let authHealthy = false
  const lark = {
    run: async () => {
      throw new LarkError('permission denied 1061005', 'invalid', 'api', { upstreamCode: 1061005, httpStatus: 403 })
    },
    auth: async () => {
      if (!authHealthy) throw new LarkError('token expired', 'auth', 'auth')
      return { ownerId: 'ou_owner', canRefresh: false }
    }
  }
  const directWaker = { deliver: async () => ({ ok: true, receipt: { messageId: 'unused' } }) }

  // Run 5 errors spanning 4 hours while lark.auth() is unhealthy -> must NOT retire
  for (let i = 0; i < 5; i += 1) {
    await runDocPollCycle({ state, lark, directWaker, manual: true, now: () => BASE_NOW + i * HOUR_MS })
  }
  const blocked = state.subscriptions.getDocSubscription(subId)
  assert.equal(blocked.status, 'active')
  assert.equal(blocked.consecutive_doc_errors, 4)
  assert.equal(blocked.last_error_kind, 'auth')

  // Now lark.auth() returns valid token (canRefresh: false, ownerId set) -> next poll retires immediately
  authHealthy = true
  await runDocPollCycle({ state, lark, directWaker, manual: true, now: () => BASE_NOW + 5 * HOUR_MS })
  const retired = state.subscriptions.getDocSubscription(subId)
  assert.equal(retired.status, 'retired_doc_inaccessible')
  assert.equal(retired.consecutive_doc_errors, 5)
})

test('runDocPollCycle: isolates per-sub timeout as transient error without aborting healthy sibling', async (t) => {
  const { dir, state } = openTempState(t)

  const slowId = addDocToStore(state.subscriptions, { legacyId: 'SUB-SLOW', doc: { docToken: 'doxcnSlow001' } })
  const fastId = addDocToStore(state.subscriptions, { legacyId: 'SUB-FAST', doc: { docToken: 'doxcnFast001' } })

  const lark = {
    run: async (_op, args) => {
      const token = JSON.stringify(args)
      if (token.includes('doxcnSlow001')) {
        const err = new Error('Operation timed out')
        err.name = 'TimeoutError'
        throw err
      }
      return { code: 0, data: { items: [], has_more: false } }
    },
    auth: async () => ({ ownerId: 'ou_owner', canRefresh: false })
  }
  const directWaker = { deliver: async () => ({ ok: true, receipt: { messageId: 'unused' } }) }

  const report = await runDocPollCycle({
    state,
    lark,
    directWaker,
    config: { docPoll: { maxConcurrency: 2, perSubTimeoutSeconds: 5 } },
    now: () => BASE_NOW
  })
  assert.equal(report.ok, true)
  const slowRes = report.results.find((r) => r.id === slowId)
  const fastRes = report.results.find((r) => r.id === fastId)
  assert.equal(slowRes.status, 'read_error')
  assert.equal(slowRes.errorKind, 'transient')
  assert.equal(fastRes.status, 'no_change')
})

test('runDocPollCycle: enforces maxConcurrency bound across due subscriptions', async (t) => {
  const { dir, state } = openTempState(t)

  for (let i = 1; i <= 5; i += 1) {
    addDocToStore(state.subscriptions, { legacyId: `SUB-CONC-${i}`, doc: { docToken: `doxcnConc00${i}` } })
  }

  let active = 0
  let peak = 0
  const lark = {
    run: async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 25))
      active -= 1
      return { code: 0, data: { items: [], has_more: false } }
    }
  }
  const directWaker = { deliver: async () => ({ ok: true, receipt: { messageId: 'unused' } }) }

  const report = await runDocPollCycle({
    state,
    lark,
    directWaker,
    config: { docPoll: { maxConcurrency: 2 } },
    now: () => BASE_NOW
  })
  assert.equal(report.polledCount, 5)
  assert.equal(peak, 2)
})

test('runDocPollCycle: dryRun performs zero writes, zero deliveries, and returns exact direct send args', async (t) => {
  const { dir, state } = openTempState(t)

  const subId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-DRY',
    deliveryItem: 77,
    notifyType: 'question',
    doc: { seenReplyIds: [] }
  })
  const before = state.subscriptions.getDocSubscription(subId)

  const runLark = makeMockRunLark({
    comments: [makeComment('c1', [makeReply('r1', { text: 'Dry run check' })])]
  })
  const lark = { run: (_op, args, opts) => runLark(args, opts) }
  let deliverCalled = false
  const directWaker = {
    deliver: async () => {
      deliverCalled = true
      return { ok: true, receipt: { messageId: 'must-not-run' } }
    }
  }

  const report = await runDocPollCycle({ state, lark, directWaker, dryRun: true, now: () => BASE_NOW + 5000 })
  assert.equal(report.dryRun, true)
  assert.equal(deliverCalled, false)
  assert.equal(report.results.length, 1)
  assert.equal(report.results[0].status, 'dry_run_match')
  assert.deepEqual(report.results[0].replyIds, ['r1'])
  assert.equal(report.results[0].args[report.results[0].args.indexOf('--item') + 1], '77')
  assert.equal(report.results[0].args[report.results[0].args.indexOf('--type') + 1], 'question')

  const after = state.subscriptions.getDocSubscription(subId)
  assert.deepEqual(after.docState.seenReplyIds, before.docState.seenReplyIds)
  assert.equal(state.get('lastDocPollAt'), null)
})

// ============================================================================
// Group D: Migration (Import/Export), Schema Upgrade, CLI/MCP & Isolation
// ============================================================================

test('importDocSubs & exportDocSubs: lossless round-trip across all 5 legacy shapes', async (t) => {
  const { dir, state } = openTempState(t)
  const legacyDir = join(dir, 'legacy-subs')
  const exportDir = join(dir, 'exported-subs')
  mkdirSync(legacyDir, { recursive: true })

  const fixtures = [
    // 1) Missing botName (enriched via orca.listBots) + /wiki/ URL (extracts wikiToken) + bodyRevisionState
    {
      id: 'SUB-001',
      status: 'active',
      createdAt: '2026-04-01T00:00:00.000Z',
      expiresAt: '2026-06-01T00:00:00.000Z',
      subscriber: { botId: BOT_A, itemNumber: 12 },
      target: {
        docUrl: 'https://example.feishu.cn/wiki/wikcnDemoWiki001?from=copy',
        docToken: 'doxcnWikiTarget01',
        docType: 'docx',
        docTitle: 'Wiki PRD'
      },
      filter: { excludeAiMarkedReplies: true, watchBodyRevisions: true, bodyQuietMinutes: 10 },
      seenCommentIds: ['c1'],
      seenReplyIds: ['r1'],
      bodyRevisionState: { baseRev: 42, baseAt: '2026-04-20T00:00:00.000Z' },
      notifyType: 'question',
      extraNote: 'Keep concise'
    },
    // 2) Remote --on with spaces (drops itemNumber) + docSnapshot + shareSnapshot + replyEditSnapshot
    {
      id: 'SUB-002',
      status: 'active',
      createdAt: '2026-04-02T00:00:00.000Z',
      expiresAt: null,
      subscriber: { botId: BOT_B, botName: 'RemoteBot', on: 'Mac Studio', itemNumber: 88, chat: CHAT_ID },
      target: {
        docUrl: 'https://example.feishu.cn/docx/doxcnRemoteDoc002',
        docToken: 'doxcnRemoteDoc002',
        docType: 'docx',
        docTitle: 'Remote Doc'
      },
      filter: { watchBodyEdits: true, watchShares: true, watchReplyEdits: true },
      seenCommentIds: ['c2'],
      seenReplyIds: ['r2'],
      replyEditSnapshot: { r2: 1777600000 },
      docSnapshot: { latestModifyTime: 1777600000, sections: { Intro: 'v1' } },
      shareSnapshot: ['openid:ou_a:edit'],
      note: 'Long-term watch'
    },
    // 3) Sheet with watchCells + cellSnapshot
    {
      id: 'SUB-003',
      status: 'active',
      createdAt: '2026-04-03T00:00:00.000Z',
      expiresAt: '2026-06-10T00:00:00.000Z',
      subscriber: { botId: BOT_C, botName: 'SheetBot', chat: 'home' },
      target: {
        docUrl: 'https://example.feishu.cn/sheets/shtcnDemoSheet003',
        docToken: 'shtcnDemoSheet003',
        docType: 'sheet',
        docTitle: 'Release Tracker',
        sheetId: 'shtTab01'
      },
      filter: { watchCells: true, watchCellsRange: 'C29:C35' },
      seenCommentIds: [],
      seenReplyIds: [],
      cellSnapshot: { C29: 'OK', C30: 'WIP' }
    },
    // 4) Bitable with watchReactions + reactionSnapshot
    {
      id: 'SUB-004',
      status: 'active',
      createdAt: '2026-04-04T00:00:00.000Z',
      expiresAt: '2026-06-15T00:00:00.000Z',
      subscriber: { botId: BOT_A, botName: 'EnrichedBot', chat: 'home' },
      target: {
        docUrl: 'https://example.feishu.cn/base/bascnDemoBase004',
        docToken: 'bascnDemoBase004',
        docType: 'bitable',
        docTitle: 'Tracker Base'
      },
      filter: { watchReactions: true, onlyCommentIds: ['c9'] },
      seenCommentIds: ['c9'],
      seenReplyIds: ['r9'],
      reactionSnapshot: { 'c9:r9:THUMBSUP': 1 }
    },
    // 5) Expired legacy subscription (only imported when --include-inactive)
    {
      id: 'SUB-005',
      status: 'expired',
      createdAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-04-01T00:00:00.000Z',
      subscriber: { botId: BOT_A, botName: 'EnrichedBot', chat: 'home' },
      target: {
        docUrl: 'https://example.feishu.cn/docx/doxcnExpired005',
        docToken: 'doxcnExpired005',
        docType: 'docx',
        docTitle: 'Old Doc'
      },
      filter: {},
      seenCommentIds: ['c_old'],
      seenReplyIds: ['r_old']
    }
  ]

  for (const item of fixtures) {
    writeFileSync(join(legacyDir, `${item.id}.json`), JSON.stringify(item, null, 2))
  }

  const orca = { listBots: async () => ({ ok: true, bots: [{ id: BOT_A, name: 'EnrichedBot' }] }) }

  // Default import skips inactive
  const dry = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, orca, includeInactive: false, dryRun: true, now: BASE_NOW })
  assert.equal(dry.scanned, 5)
  assert.equal(dry.eligible, 4)
  assert.equal(dry.skippedInactive, 1)
  assert.equal(dry.enrichedBotNames, 1)
  assert.equal(dry.extractedWikiTokens, 1)
  assert.equal(state.subscriptions.query({ now: BASE_NOW, status: 'all' }).length, 0)

  // Real import with includeInactive=true
  const imp = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, orca, includeInactive: true, dryRun: false, now: BASE_NOW })
  assert.equal(imp.ok, true)
  assert.equal(imp.inserted, 5)
  assert.equal(imp.errors, 0)
  assert.deepEqual(imp.snapshots, {
    replyEditSnapshot: 1,
    docSnapshot: 1,
    shareSnapshot: 1,
    bodyRevisionState: 1,
    reactionSnapshot: 1,
    cellSnapshot: 1
  })

  const sub1 = state.subscriptions.getDocSubscription('SUB-001')
  assert.equal(sub1.bot_name, 'EnrichedBot')
  assert.equal(sub1.docState.wikiToken, 'wikcnDemoWiki001')
  assert.equal(sub1.notify_type, 'question')
  assert.equal(sub1.delivery_item, 12)

  const sub2 = state.subscriptions.getDocSubscription('SUB-002')
  assert.equal(sub2.delivery_on, 'Mac Studio')
  assert.equal(sub2.delivery_item, null)
  assert.equal(sub2.delivery_chat, CHAT_ID)

  // Export back to JSON files and verify lossless fields & snapshots
  const exp = exportDocSubs({ store: state.subscriptions, toDir: exportDir, includeInactive: true, dryRun: false })
  assert.equal(exp.exported, 5)
  const exportedFiles = readdirSync(exportDir).sort()
  assert.deepEqual(exportedFiles, ['SUB-001.json', 'SUB-002.json', 'SUB-003.json', 'SUB-004.json', 'SUB-005.json'])

  const exp1 = JSON.parse(readFileSync(join(exportDir, 'SUB-001.json'), 'utf8'))
  assert.equal(exp1.target.wikiToken, 'wikcnDemoWiki001')
  assert.equal(exp1.bodyRevisionState.baseRev, 42)
  assert.equal(exp1.notifyType, 'question')
  const exp3 = JSON.parse(readFileSync(join(exportDir, 'SUB-003.json'), 'utf8'))
  assert.deepEqual(exp3.cellSnapshot, { C29: 'OK', C30: 'WIP' })
  assert.equal(exp3.target.sheetId, 'shtTab01')
  const exp4 = JSON.parse(readFileSync(join(exportDir, 'SUB-004.json'), 'utf8'))
  assert.deepEqual(exp4.reactionSnapshot, { 'c9:r9:THUMBSUP': 1 })
  const exp5 = JSON.parse(readFileSync(join(exportDir, 'SUB-005.json'), 'utf8'))
  assert.equal(exp5.status, 'expired')

  // Direct round-trip helper check
  const { record } = mapLegacyJsonToRecord(exp2FromDisk(exportDir), { now: BASE_NOW })
  assert.equal(record.deliveryOn, 'Mac Studio')
  assert.equal(record.deliveryItem, null)
  const back = mapStoreRowToLegacyJson(sub2)
  assert.equal(back.subscriber.on, 'Mac Studio')
  assert.equal(back.docSnapshot.latestModifyTime, 1777600000)
})

function exp2FromDisk(exportDir) {
  return JSON.parse(readFileSync(join(exportDir, 'SUB-002.json'), 'utf8'))
}

test('importDocSubs --sync-cursors: merges seen IDs & snapshots while preserving manual status, expiresAt, and note', async (t) => {
  const { dir, state } = openTempState(t)
  const legacyDir = join(dir, 'legacy')
  mkdirSync(legacyDir, { recursive: true })

  const v1 = {
    id: 'SUB-010',
    status: 'active',
    createdAt: '2026-04-01T00:00:00.000Z',
    expiresAt: '2026-05-15T00:00:00.000Z',
    subscriber: { botId: BOT_A, botName: 'DemoBot', chat: 'home' },
    target: { docUrl: DOC_URL, docToken: DOC_TOKEN, docType: 'docx', docTitle: 'Sync Doc' },
    filter: { watchShares: true },
    seenCommentIds: ['c1'],
    seenReplyIds: ['r1'],
    shareSnapshot: ['openid:ou_1:edit'],
    note: 'original note'
  }
  writeFileSync(join(legacyDir, 'SUB-010.json'), JSON.stringify(v1))

  await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, now: BASE_NOW })
  // Manually pause and adjust note + expiresAt in SQLite
  const customExpiry = BASE_NOW + 60 * DAY_MS
  state.subscriptions.update(BOT_A, 'SUB-010', { hasExpiresAt: true, expiresAt: customExpiry, note: 'manual override' }, BASE_NOW + 1000)
  state.subscriptions.pause(BOT_A, 'SUB-010', BASE_NOW + 2000)

  // Legacy JSON advances cursors while still status=active
  const v2 = {
    ...v1,
    seenCommentIds: ['c1', 'c2'],
    seenReplyIds: ['r1', 'r2'],
    shareSnapshot: ['openid:ou_1:edit', 'openid:ou_2:view'],
    note: 'stale legacy note'
  }
  writeFileSync(join(legacyDir, 'SUB-010.json'), JSON.stringify(v2))

  // Without --sync-cursors -> skippedExisting
  const skipped = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, syncCursors: false, now: BASE_NOW + 3000 })
  assert.equal(skipped.skippedExisting, 1)

  // With --sync-cursors -> merges seen IDs & snapshot, preserves manual status/expiresAt/note
  const synced = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, syncCursors: true, now: BASE_NOW + 4000 })
  assert.equal(synced.synced, 1)
  const row = state.subscriptions.getDocSubscription('SUB-010')
  assert.equal(row.status, 'paused')
  assert.equal(row.expires_at, customExpiry)
  assert.equal(row.note, 'manual override')
  assert.deepEqual(row.docState.seenReplyIds, ['r1', 'r2'])
  assert.deepEqual(row.docState.seenCommentIds, ['c1', 'c2'])
  assert.deepEqual(row.docState.shareSnapshot, ['openid:ou_1:edit', 'openid:ou_2:view'])
})

test('SQLite migration: upgrades existing v2 subscriptions table lacking question in notify_type CHECK without data loss', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-p2-'))
  let state
  t.after(() => {
    try { state?.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const dbPath = join(dir, 'state.sqlite')
  const rawDb = new DatabaseSync(dbPath)
  // Simulate a Phase 1 v2 DB where notify_type CHECK only allowed ('handoff', 'status')
  rawDb.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO kv VALUES ('schema_version', '2');
    CREATE TABLE subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      legacy_id TEXT UNIQUE,
      bot_id TEXT NOT NULL,
      bot_name TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'thread', 'doc')),
      target TEXT NOT NULL,
      chat_id TEXT,
      thread_id TEXT,
      root_id TEXT,
      types TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      cursor INTEGER NOT NULL,
      expires_at INTEGER,
      note TEXT NOT NULL DEFAULT '',
      delivery_mode TEXT NOT NULL DEFAULT 'inbox_wake' CHECK (delivery_mode IN ('inbox_wake', 'direct_handoff')),
      delivery_on TEXT,
      delivery_chat TEXT,
      delivery_item INTEGER,
      notify_type TEXT NOT NULL DEFAULT 'handoff' CHECK (notify_type IN ('handoff', 'status')),
      extra_note TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','expired','retired_item_closed','retired_target_gone','retired_doc_inaccessible')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_checked_at INTEGER,
      last_delivered_at INTEGER,
      last_activity_at INTEGER NOT NULL,
      item_closed_since INTEGER,
      consecutive_doc_errors INTEGER NOT NULL DEFAULT 0,
      first_doc_error_at INTEGER,
      consecutive_delivery_errors INTEGER NOT NULL DEFAULT 0,
      first_delivery_error_at INTEGER,
      last_error TEXT,
      last_error_kind TEXT,
      retired_at INTEGER,
      retired_reason TEXT
    );
    INSERT INTO subscriptions (
      legacy_id, bot_id, bot_name, kind, target, types, started_at, cursor, expires_at, note,
      delivery_mode, delivery_chat, notify_type, status, created_at, updated_at, last_activity_at
    ) VALUES (
      'SUB-PRE', '${BOT_A}', 'LegacyBot', 'doc', '${DOC_TOKEN}', '["doc_comment"]',
      ${BASE_NOW}, ${BASE_NOW}, ${BASE_NOW + DAY_MS}, 'preserved',
      'direct_handoff', 'home', 'handoff', 'active', ${BASE_NOW}, ${BASE_NOW}, ${BASE_NOW}
    );
  `)
  rawDb.close()

  state = openState(dir, true, false)

  // Existing row preserved intact
  const existing = state.subscriptions.findByIdOrLegacy('SUB-PRE')
  assert.ok(existing)
  assert.equal(existing.note, 'preserved')

  // Inserting a new row with notify_type = 'question' succeeds
  const qId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-Q',
    notifyType: 'question',
    doc: { docToken: 'doxcnQuestion001' }
  })
  const qRow = state.subscriptions.getDocSubscription(qId)
  assert.equal(qRow.notify_type, 'question')
})

test('CLI & operations: parses Phase 2 commands/flags and initializes doc baseline (online & offline fallback)', async (t) => {
  // CLI argument parsing
  const pDocPoll = parseSubscriptionArgs(['doc-poll', '--sub', 'SUB-001', '--dry-run', '--json'])
  assert.deepEqual(pDocPoll, { command: 'doc-poll', subId: 'SUB-001', dryRun: true, json: true })

  const pImport = parseSubscriptionArgs(['import-doc-subs', '--from', '/tmp/subs', '--include-inactive', '--sync-cursors', '--dry-run', '--json'])
  assert.deepEqual(pImport, {
    command: 'import-doc-subs',
    from: '/tmp/subs',
    includeInactive: true,
    syncCursors: true,
    dryRun: true,
    json: true
  })

  const pExport = parseSubscriptionArgs(['export-doc-subs', '--to', '/tmp/out', '--active-only', '--dry-run', '--json'])
  assert.deepEqual(pExport, {
    command: 'export-doc-subs',
    to: '/tmp/out',
    includeInactive: false,
    dryRun: true,
    json: true
  })

  const pSub = parseSubscriptionArgs([
    'sub', '--doc', DOC_URL, '--bot', 'DemoBot', '--on', 'Mac Studio',
    '--notify-type', 'question', '--watch-cells', '--watch-cells-range', 'B2:B10'
  ])
  assert.equal(pSub.deliveryOn, 'Mac Studio')
  assert.equal(pSub.notifyType, 'question')
  assert.equal(pSub.docFilter.watchCells, true)
  assert.equal(pSub.docFilter.watchCellsRange, 'B2:B10')

  // executeOperation('sub', ...) online baseline initialization
  const dir = mkdtempSync(join(tmpdir(), 'mh-p2-'))
  let state
  t.after(() => {
    try { state?.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({}))
  const runLark = makeMockRunLark({
    comments: [makeComment('c_hist', [makeReply('r_hist', { text: 'Old comment before sub' })])]
  })
  const mockLark = {
    run: (_op, args, opts) => runLark(args, opts),
    docMeta: async () => ({ title: 'Spec Title', url: DOC_URL })
  }
  const mockOrca = { identify: async () => ({ id: BOT_A, name: 'DemoBot' }) }
  const out = []

  await executeOperation(parseSubscriptionArgs(['sub', '--doc', DOC_URL, '--bot', 'DemoBot', '--json']), {
    root: dir,
    signal: new AbortController().signal,
    print: (line) => out.push(line),
    larkClient: () => mockLark,
    orcaClient: () => mockOrca
  })

  state = openState(join(dir, '.bridge'), false, false)
  const created = state.subscriptions.getDocSubscription(JSON.parse(out[0]).id)
  assert.deepEqual(created.docState.seenReplyIds, ['r_hist'])
  assert.equal(created.docState.filter.baselinePending, undefined)
  state.close()

  // executeOperation('sub', ...) offline fallback sets baselinePending=true
  const out2 = []
  await executeOperation(parseSubscriptionArgs(['sub', '--doc', 'https://example.feishu.cn/docx/doxcnOffline002', '--bot', 'DemoBot', '--json']), {
    root: dir,
    signal: new AbortController().signal,
    print: (line) => out2.push(line),
    larkClient: () => ({
      run: async () => { throw new Error('offline') },
      docMeta: async () => { throw new Error('offline') }
    }),
    orcaClient: () => mockOrca
  })
  state = openState(join(dir, '.bridge'), false, false)
  const created2 = state.subscriptions.getDocSubscription(JSON.parse(out2[0]).id)
  assert.equal(created2.docState.filter.baselinePending, true)
  state.close()
})

test('docPoll defaults & budget isolation: docPoll.enabled defaults false and runs independently of IM 20-request budget', async (t) => {
  const cfg = configure({})
  assert.equal(DEFAULT_DOC_POLL.enabled, false)
  assert.equal(cfg.docPoll.enabled, false)
  assert.equal(cfg.docPoll.intervalSeconds, 300)
  assert.equal(cfg.docPoll.maxConcurrency, 1)
  assert.equal(cfg.docPoll.perSubTimeoutSeconds, 30)

  const { dir, state } = openTempState(t)

  // Add 25 doc subscriptions (> IM 20-request/round cap) and verify docPoll processes ALL 25 independently
  for (let i = 1; i <= 25; i += 1) {
    addDocToStore(state.subscriptions, {
      legacyId: `SUB-BUDGET-${i}`,
      doc: { docToken: `doxcnBudget${String(i).padStart(4, '0')}` }
    })
  }
  let docLarkCalls = 0
  const lark = {
    run: async () => {
      docLarkCalls += 1
      return { code: 0, data: { items: [], has_more: false } }
    }
  }
  const report = await runDocPollCycle({
    state,
    lark,
    directWaker: { deliver: async () => ({ ok: true, receipt: { messageId: 'unused' } }) },
    now: () => BASE_NOW
  })
  assert.equal(report.ok, true)
  assert.equal(report.polledCount, 25)
  assert.equal(docLarkCalls, 25)

  // Verify buildDocBaseline works cleanly as standalone export too
  const base = await buildDocBaseline(makeDocSub(), {
    runLark: makeMockRunLark({ comments: [makeComment('c1', [makeReply('r1')])] }),
    nowMs: BASE_NOW
  })
  assert.deepEqual(base.seenReplyIds, ['r1'])
})

// ============================================================================
// Group E: Round-1 Review Regressions (B1-B4 & N1-N6)
// ============================================================================

test('B1 regression: Phase-1 v2 -> Phase-2 v2 rebuild preserves doc_subscription_state and snapshots under Node 22 default FK ON', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-r1-b1-'))
  let state
  t.after(() => {
    try { state?.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const dbPath = join(dir, 'state.sqlite')
  const rawDb = new DatabaseSync(dbPath)
  rawDb.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO kv VALUES ('schema_version', '2');
    CREATE TABLE subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      legacy_id TEXT UNIQUE,
      bot_id TEXT NOT NULL,
      bot_name TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'thread', 'doc')),
      target TEXT NOT NULL,
      chat_id TEXT,
      thread_id TEXT,
      root_id TEXT,
      types TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      cursor INTEGER NOT NULL,
      expires_at INTEGER,
      note TEXT NOT NULL DEFAULT '',
      delivery_mode TEXT NOT NULL DEFAULT 'inbox_wake' CHECK (delivery_mode IN ('inbox_wake', 'direct_handoff')),
      delivery_on TEXT,
      delivery_chat TEXT,
      delivery_item INTEGER,
      notify_type TEXT NOT NULL DEFAULT 'handoff' CHECK (notify_type IN ('handoff', 'status')),
      extra_note TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','expired','retired_item_closed','retired_target_gone','retired_doc_inaccessible')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_checked_at INTEGER,
      last_delivered_at INTEGER,
      last_activity_at INTEGER NOT NULL,
      item_closed_since INTEGER,
      consecutive_doc_errors INTEGER NOT NULL DEFAULT 0,
      first_doc_error_at INTEGER,
      consecutive_delivery_errors INTEGER NOT NULL DEFAULT 0,
      first_delivery_error_at INTEGER,
      last_error TEXT,
      last_error_kind TEXT,
      retired_at INTEGER,
      retired_reason TEXT
    );
    CREATE TABLE doc_subscription_state (
      subscription_id INTEGER PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
      doc_token TEXT NOT NULL,
      doc_type TEXT NOT NULL CHECK (doc_type IN ('docx', 'doc', 'sheet', 'bitable', 'slides')),
      wiki_token TEXT,
      doc_url TEXT NOT NULL,
      doc_title TEXT NOT NULL,
      sheet_id TEXT,
      filter_json TEXT NOT NULL DEFAULT '{}',
      include_fields_json TEXT,
      seen_comment_ids_json TEXT NOT NULL DEFAULT '[]',
      seen_reply_ids_json TEXT NOT NULL DEFAULT '[]',
      reply_edit_snapshot_json TEXT,
      doc_snapshot_json TEXT,
      share_snapshot_json TEXT,
      body_revision_state_json TEXT,
      reaction_snapshot_json TEXT,
      cell_snapshot_json TEXT,
      next_poll_at INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO subscriptions (
      id, legacy_id, bot_id, bot_name, kind, target, types, started_at, cursor, expires_at, note,
      delivery_mode, delivery_chat, delivery_item, notify_type, status, created_at, updated_at, last_activity_at
    ) VALUES (
      7, 'SUB-B1', '${BOT_A}', 'CascadeBot', 'doc', '${DOC_TOKEN}', '["doc_comment","doc_reply"]',
      ${BASE_NOW}, ${BASE_NOW}, ${BASE_NOW + DAY_MS}, 'keep-state',
      'direct_handoff', 'home', 42, 'handoff', 'active', ${BASE_NOW}, ${BASE_NOW}, ${BASE_NOW}
    );
    INSERT INTO doc_subscription_state (
      subscription_id, doc_token, doc_type, wiki_token, doc_url, doc_title, sheet_id,
      filter_json, include_fields_json, seen_comment_ids_json, seen_reply_ids_json,
      reply_edit_snapshot_json, doc_snapshot_json, share_snapshot_json,
      body_revision_state_json, reaction_snapshot_json, cell_snapshot_json, next_poll_at
    ) VALUES (
      7, '${DOC_TOKEN}', 'docx', 'wikcnKeep001', '${DOC_URL}', 'Preserved Doc', 'shtKeep01',
      '{"excludeAiMarkedReplies":true,"watchShares":true}', '["comments","body"]', '["c1","c2"]', '["r1","r2"]',
      '{"r1":100}', '{"latestModifyTime":200}', '["openid:ou_1:edit"]',
      '{"baseRev":9}', '{"c1:r1:OK":1}', '{"C29":"PASS"}', 0
    );
  `)

  // Direct call inside a transaction while FK is ON must refuse silent cascade deletion
  rawDb.exec('PRAGMA foreign_keys = ON')
  rawDb.exec('BEGIN IMMEDIATE')
  assert.throws(() => migrateSubscriptionSchema(rawDb), /PRAGMA foreign_keys/)
  rawDb.exec('ROLLBACK')
  assert.equal(rawDb.prepare('SELECT COUNT(*) AS n FROM doc_subscription_state').get().n, 1)
  rawDb.close()

  // Opening via openState upgrades cleanly without cascading doc_subscription_state
  state = openState(dir, true, false)
  const preserved = state.subscriptions.getDocSubscription(7)
  assert.ok(preserved, 'doc_subscription_state row must survive rebuild')
  assert.equal(preserved.delivery_item, 42)
  assert.equal(preserved.delivery_chat, null, 'B4 migration healing normalizes delivery_chat=NULL for item-bound rows')
  assert.deepEqual(preserved.docState.seenCommentIds, ['c1', 'c2'])
  assert.deepEqual(preserved.docState.seenReplyIds, ['r1', 'r2'])
  assert.deepEqual(preserved.docState.replyEditSnapshot, { r1: 100 })
  assert.deepEqual(preserved.docState.docSnapshot, { latestModifyTime: 200 })
  assert.deepEqual(preserved.docState.shareSnapshot, ['openid:ou_1:edit'])
  assert.deepEqual(preserved.docState.bodyRevisionState, { baseRev: 9 })
  assert.deepEqual(preserved.docState.reactionSnapshot, { 'c1:r1:OK': 1 })
  assert.deepEqual(preserved.docState.cellSnapshot, { C29: 'PASS' })

  const fkOn = state.subscriptions._db.prepare('PRAGMA foreign_keys').get().foreign_keys
  assert.equal(fkOn, 1)
  assert.deepEqual(state.subscriptions._db.prepare('PRAGMA foreign_key_check').all(), [])

  const qId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-B1-Q',
    notifyType: 'question',
    doc: { docToken: 'doxcnB1Question01' }
  })
  assert.equal(state.subscriptions.getDocSubscription(qId).notify_type, 'question')
})

test('B2 regression: export emits active boolean; import respects legacy.active=false, past expiresAt, and filter.note', async (t) => {
  const { dir, state } = openTempState(t)
  const legacyDir = join(dir, 'legacy-b2')
  const exportDir = join(dir, 'export-b2')
  mkdirSync(legacyDir, { recursive: true })

  const fixtures = [
    {
      id: 'SUB-B2-1',
      active: false,
      status: 'active',
      createdAt: '2026-04-01T00:00:00.000Z',
      expiresAt: '2026-06-01T00:00:00.000Z',
      subscriber: { botId: BOT_A, botName: 'DemoBot', chat: 'home' },
      target: { docUrl: DOC_URL, docToken: 'doxcnB2Disabled01', docType: 'docx', docTitle: 'Disabled With Active Status' },
      filter: {}
    },
    {
      id: 'SUB-B2-2',
      active: false,
      createdAt: '2026-04-01T00:00:00.000Z',
      expiresAt: null,
      subscriber: { botId: BOT_A, botName: 'DemoBot', chat: 'home' },
      target: { docUrl: DOC_URL, docToken: 'doxcnB2Disabled02', docType: 'docx', docTitle: 'Disabled No Status' },
      filter: {}
    },
    {
      id: 'SUB-B2-3',
      active: true,
      status: 'active',
      createdAt: '2026-03-01T00:00:00.000Z',
      expiresAt: '2026-04-15T00:00:00.000Z',
      subscriber: { botId: BOT_A, botName: 'DemoBot', chat: 'home' },
      target: { docUrl: DOC_URL, docToken: 'doxcnB2Expired03', docType: 'docx', docTitle: 'Past ExpiresAt' },
      filter: {}
    },
    {
      id: 'SUB-B2-4',
      active: true,
      createdAt: '2026-04-01T00:00:00.000Z',
      expiresAt: '2026-06-01T00:00:00.000Z',
      subscriber: { botId: BOT_A, botName: 'DemoBot', chat: 'home' },
      target: { docUrl: DOC_URL, docToken: 'doxcnB2Note00004', docType: 'docx', docTitle: 'Filter Note Doc' },
      filter: { note: 'migrated from filter.note', excludeAiMarkedReplies: true }
    }
  ]
  for (const item of fixtures) {
    writeFileSync(join(legacyDir, `${item.id}.json`), JSON.stringify(item, null, 2))
  }

  // Default import skips disabled & time-expired rows (only SUB-B2-4 is active)
  const dry = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, includeInactive: false, dryRun: true, now: BASE_NOW })
  assert.equal(dry.eligible, 1)
  assert.equal(dry.skippedInactive, 3)

  // Import all with includeInactive=true
  const imp = await importDocSubs({ store: state.subscriptions, fromDir: legacyDir, includeInactive: true, dryRun: false, now: BASE_NOW })
  assert.equal(imp.inserted, 4)
  assert.equal(state.subscriptions.getDocSubscription('SUB-B2-1').status, 'paused')
  assert.equal(state.subscriptions.getDocSubscription('SUB-B2-2').status, 'paused')
  assert.equal(state.subscriptions.getDocSubscription('SUB-B2-3').status, 'expired')

  const sub4 = state.subscriptions.getDocSubscription('SUB-B2-4')
  assert.equal(sub4.status, 'active')
  assert.equal(sub4.note, 'migrated from filter.note')
  assert.equal(sub4.docState.filter.note, 'migrated from filter.note')

  // Updating note keeps subscriptions.note and filter.note in sync
  state.subscriptions.update(BOT_A, 'SUB-B2-4', { note: 'updated note' }, BASE_NOW + 1000)
  const sub4Updated = state.subscriptions.getDocSubscription('SUB-B2-4')
  assert.equal(sub4Updated.note, 'updated note')
  assert.equal(sub4Updated.docState.filter.note, 'updated note')

  // Export emits boolean active matching status for all 4 rows
  const exp = exportDocSubs({ store: state.subscriptions, toDir: exportDir, includeInactive: true, dryRun: false })
  assert.equal(exp.exported, 4)
  const e1 = JSON.parse(readFileSync(join(exportDir, 'SUB-B2-1.json'), 'utf8'))
  const e2 = JSON.parse(readFileSync(join(exportDir, 'SUB-B2-2.json'), 'utf8'))
  const e3 = JSON.parse(readFileSync(join(exportDir, 'SUB-B2-3.json'), 'utf8'))
  const e4 = JSON.parse(readFileSync(join(exportDir, 'SUB-B2-4.json'), 'utf8'))
  assert.equal(e1.active, false)
  assert.equal(e1.status, 'paused')
  assert.equal(e2.active, false)
  assert.equal(e2.status, 'paused')
  assert.equal(e3.active, false)
  assert.equal(e3.status, 'expired')
  assert.equal(e4.active, true)
  assert.equal(e4.status, 'active')
  assert.equal(e4.note, 'updated note')
  assert.equal(e4.filter.note, 'updated note')

  // Clearing note on non-permanent doc sub clears filter.note as well
  state.subscriptions.update(BOT_A, 'SUB-B2-4', { note: '' }, BASE_NOW + 2000)
  const sub4Cleared = state.subscriptions.getDocSubscription('SUB-B2-4')
  assert.equal(sub4Cleared.note, '')
  assert.equal(Object.hasOwn(sub4Cleared.docState.filter, 'note'), false)
})

test('B3 regression: all 9 canonical long filter keys survive import, sub-update override & clear, evaluateDocSubscription, and export', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-r1-b3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({}))
  const legacyDir = join(dir, 'legacy')
  const exportDir = join(dir, 'exported')
  mkdirSync(legacyDir, { recursive: true })

  const legacyFixture = {
    id: 'SUB-B3-ALL9',
    active: true,
    status: 'active',
    createdAt: '2026-04-01T00:00:00.000Z',
    expiresAt: '2027-06-01T00:00:00.000Z',
    subscriber: { botId: BOT_A, botName: 'FilterBot', chat: 'home' },
    target: { docUrl: DOC_URL, docToken: DOC_TOKEN, docType: 'docx', docTitle: 'All 9 Filters' },
    filter: {
      excludeAiMarkedReplies: true,
      watchReplyEdits: true,
      onlyUserIds: ['ou_only_1'],
      excludeUserIds: ['ou_ex_1'],
      excludeTextPrefixes: ['[BOT]'],
      excludeTextSuffixes: ['[END]'],
      onlyCommentIds: ['c_only'],
      alsoUserIds: ['ou_also_1'],
      ignoreEditorIds: ['ou_ed_1']
    },
    seenCommentIds: [],
    seenReplyIds: []
  }
  writeFileSync(join(legacyDir, 'SUB-B3-ALL9.json'), JSON.stringify(legacyFixture, null, 2))

  const runOp = async (argv) => {
    const out = []
    await executeOperation(parseSubscriptionArgs(argv), {
      root: dir,
      signal: new AbortController().signal,
      print: (line) => out.push(line),
      orcaClient: () => ({
        identify: async () => ({ id: BOT_A, name: 'FilterBot' }),
        listBots: async () => ({ ok: true, bots: [{ id: BOT_A, name: 'FilterBot' }] })
      })
    })
    return out.join('\n')
  }

  await runOp(['import-doc-subs', '--from', legacyDir, '--json'])

  // Override & clear all 9 filters via CLI sub-update
  await runOp([
    'sub-update', 'SUB-B3-ALL9', '--bot', 'FilterBot',
    '--no-exclude-ai', '--no-watch-edits',
    '--only-users', '', '--exclude-users', '',
    '--exclude-prefixes', '', '--exclude-suffixes', '',
    '--only-comments', '', '--also-users', '', '--ignore-editors', '',
    '--json'
  ])

  const shown = JSON.parse(await runOp(['sub-show', 'SUB-B3-ALL9', '--bot', 'FilterBot', '--json']))
  const shortAliases = Object.keys(DOC_FILTER_ALIAS_TO_CANONICAL)
  for (const alias of shortAliases) {
    assert.equal(Object.hasOwn(shown.docFilter, alias), false, `short alias ${alias} must never exist in docFilter`)
  }
  assert.equal(shown.docFilter.excludeAiMarkedReplies, false)
  assert.equal(shown.docFilter.watchReplyEdits, false)
  assert.deepEqual(shown.docFilter.onlyUserIds, [])
  assert.deepEqual(shown.docFilter.excludeUserIds, [])
  assert.deepEqual(shown.docFilter.excludeTextPrefixes, [])
  assert.deepEqual(shown.docFilter.excludeTextSuffixes, [])
  assert.deepEqual(shown.docFilter.onlyCommentIds, [])
  assert.deepEqual(shown.docFilter.alsoUserIds, [])
  assert.deepEqual(shown.docFilter.ignoreEditorIds, [])

  // Engine evaluation reflects cleared filters immediately
  const state = openState(join(dir, '.bridge'), false, false)
  try {
    const updatedSub = state.subscriptions.getDocSubscription('SUB-B3-ALL9')
    const evalRes = await evaluateDocSubscription(updatedSub, {
      runLark: makeMockRunLark({
        comments: [
          makeComment('c_other', [
            makeReply('r_ai_now_allowed', {
              userId: 'ou_ex_1',
              text: '[BOT] hello [END] (AI回复)'
            })
          ])
        ]
      }),
      nowMs: BASE_NOW
    })
    assert.equal(evalRes.matches.length, 1, 'cleared filters must allow previously excluded reply')
    assert.equal(evalRes.matches[0].reply_id, 'r_ai_now_allowed')

    // Export writes 100% canonical long keys and zero short aliases
    exportDocSubs({ store: state.subscriptions, toDir: exportDir, includeInactive: true, dryRun: false })
  } finally {
    state.close()
  }

  const exported = JSON.parse(readFileSync(join(exportDir, 'SUB-B3-ALL9.json'), 'utf8'))
  for (const alias of shortAliases) {
    assert.equal(Object.hasOwn(exported.filter, alias), false, `exported filter must not contain short alias ${alias}`)
  }
  assert.equal(exported.filter.excludeAiMarkedReplies, false)
  assert.equal(exported.filter.watchReplyEdits, false)
  assert.deepEqual(exported.filter.onlyUserIds, [])
  assert.deepEqual(exported.filter.ignoreEditorIds, [])
})

test('B4 regression: imported --item sub with chat="home" normalizes delivery_chat=NULL and deduplicates with sub --doc --item', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-r1-b4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({}))
  const legacyDir = join(dir, 'legacy')
  const exportDir = join(dir, 'exported')
  mkdirSync(legacyDir, { recursive: true })

  writeFileSync(join(legacyDir, 'SUB-ITEM-42.json'), JSON.stringify({
    id: 'SUB-ITEM-42',
    active: true,
    createdAt: '2026-04-01T00:00:00.000Z',
    expiresAt: '2027-06-01T00:00:00.000Z',
    subscriber: { botId: BOT_A, botName: 'ItemBot', chat: 'home', itemNumber: 42 },
    target: { docUrl: DOC_URL, docToken: DOC_TOKEN, docType: 'docx', docTitle: 'Item Bound Doc' },
    filter: {},
    seenCommentIds: ['c1'],
    seenReplyIds: ['r1']
  }, null, 2))

  const runOp = async (argv) => {
    const out = []
    await executeOperation(parseSubscriptionArgs(argv), {
      root: dir,
      signal: new AbortController().signal,
      print: (line) => out.push(line),
      larkClient: () => ({
        run: async () => ({ code: 0, data: { items: [], has_more: false } }),
        docMeta: async () => ({ title: 'Item Bound Doc', url: DOC_URL })
      }),
      orcaClient: () => ({
        identify: async () => ({ id: BOT_A, name: 'ItemBot' }),
        listBots: async () => ({ ok: true, bots: [{ id: BOT_A, name: 'ItemBot' }] })
      })
    })
    return out.join('\n')
  }

  await runOp(['import-doc-subs', '--from', legacyDir, '--json'])

  // Re-subscribing with --item 42 (with or without --chat home) MUST reuse the same row
  const reused1 = JSON.parse(await runOp(['sub', '--doc', DOC_URL, '--bot', 'ItemBot', '--item', '42', '--no-baseline', '--json']))
  const reused2 = JSON.parse(await runOp(['sub', '--doc', DOC_URL, '--bot', 'ItemBot', '--item', '42', '--chat', 'home', '--no-baseline', '--json']))
  assert.equal(reused1.legacyId, 'SUB-ITEM-42')
  assert.equal(reused2.id, reused1.id)
  assert.equal(reused1.delivery.chat, null)
  assert.equal(reused1.delivery.itemNumber, 42)

  const listed = JSON.parse(await runOp(['subs', '--bot', 'ItemBot', '--kind', 'doc', '--json']))
  assert.equal(listed.subscriptions.length, 1, 'must NOT create duplicate active subscription for same doc + item')

  await runOp(['export-doc-subs', '--to', exportDir, '--json'])
  const exported = JSON.parse(readFileSync(join(exportDir, 'SUB-ITEM-42.json'), 'utf8'))
  assert.equal(exported.subscriber.chat, 'home')
  assert.equal(exported.subscriber.itemNumber, 42)
})

test('N1 regression: mixed outage (rate_limit/transient + doc_inaccessible >= 50%) trips systemic guard and blocks retirement', async (t) => {
  const { state } = openTempState(t)
  const ids = []
  for (let i = 1; i <= 8; i += 1) {
    ids.push(addDocToStore(state.subscriptions, {
      legacyId: `SUB-N1-${i}`,
      doc: { docToken: `doxcnN1Doc${String(i).padStart(4, '0')}` }
    }))
  }
  // Pre-seed two subscriptions at 4 errors over 4h (1 away from retirement)
  for (const id of [ids[0], ids[1]]) {
    state.subscriptions._db.prepare(`
      UPDATE subscriptions SET consecutive_doc_errors = 4, first_doc_error_at = ? WHERE id = ?
    `).run(BASE_NOW - 4 * HOUR_MS, id)
  }

  const lark = {
    run: async (_op, args) => {
      const tokenArg = args[args.indexOf('--params') + 1]
      const token = JSON.parse(tokenArg).file_token
      if (token === 'doxcnN1Doc0001' || token === 'doxcnN1Doc0002') {
        throw new LarkError('permission denied 1061005', 'invalid', 'api', { upstreamCode: 1061005, httpStatus: 403 })
      }
      if (token === 'doxcnN1Doc0003' || token === 'doxcnN1Doc0004' || token === 'doxcnN1Doc0005') {
        throw new LarkError('429 rate_limit', 'transient', 'rate_limit', { httpStatus: 429 })
      }
      return { code: 0, data: { items: [], has_more: false } }
    },
    auth: async () => ({ ownerId: 'ou_owner', valid: true })
  }

  const report = await runDocPollCycle({
    state,
    lark,
    directWaker: { deliver: async () => ({ ok: true, receipt: { messageId: 'unused' } }) },
    manual: true,
    now: () => BASE_NOW
  })
  assert.equal(report.ok, true)
  assert.equal(report.polledCount, 8)

  // 5/8 = 62.5% total read errors trips global guard -> neither doc_inaccessible sub is retired or incremented
  for (const id of [ids[0], ids[1]]) {
    const row = state.subscriptions.getDocSubscription(id)
    assert.equal(row.status, 'active')
    assert.equal(row.consecutive_doc_errors, 4)
  }
})

test('N2 regression: delivery gets fresh timeout signal and delivery failure clears consecutive_doc_errors while preserving last_error', async (t) => {
  const { state } = openTempState(t)
  const subId = addDocToStore(state.subscriptions, {
    legacyId: 'SUB-N2-1',
    doc: { docToken: DOC_TOKEN }
  })
  // Seed historical doc errors prior to successful read + failed delivery
  state.subscriptions._db.prepare(`
    UPDATE subscriptions SET
      consecutive_doc_errors = 3,
      first_doc_error_at = ?,
      last_error = 'old 403 error',
      last_error_kind = 'doc_inaccessible'
    WHERE id = ?
  `).run(BASE_NOW - 2 * HOUR_MS, subId)

  let readSignal = null
  let deliverSignal = null
  const mockLark = makeMockRunLark({
    comments: [makeComment('c_n2', [makeReply('r_n2', { text: 'new reply' })])]
  })
  const lark = {
    run: async (_op, args, opts) => {
      readSignal = opts?.signal ?? null
      return mockLark(args, opts)
    }
  }
  const directWaker = {
    deliver: async ({ signal }) => {
      deliverSignal = signal
      return { ok: false, errorKind: 'transient', error: 'orca runtime unreachable' }
    }
  }

  const report = await runDocPollCycle({
    state,
    lark,
    directWaker,
    manual: true,
    now: () => BASE_NOW
  })
  assert.equal(report.results[0].status, 'delivery_failed')
  assert.ok(readSignal && deliverSignal)
  assert.notEqual(deliverSignal, readSignal, 'delivery must receive a fresh independent timeout signal')
  assert.equal(deliverSignal.aborted, false)

  const after = state.subscriptions.getDocSubscription(subId)
  assert.equal(after.consecutive_doc_errors, 0, 'successful doc read must clear historical consecutive_doc_errors')
  assert.equal(after.first_doc_error_at, null)
  assert.equal(after.consecutive_delivery_errors, 0, 'transient delivery failure does not increment target_gone counter')
  assert.equal(after.last_error_kind, 'transient')
  assert.match(after.last_error, /orca runtime unreachable/)
})

test('N3 regression: sub-update syncs types on watch-* toggle and blocks clearing --note on permanent sub', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-r1-n3-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({}))

  const runOp = async (argv) => {
    const out = []
    await executeOperation(parseSubscriptionArgs(argv), {
      root: dir,
      signal: new AbortController().signal,
      print: (line) => out.push(line),
      larkClient: () => ({
        run: async () => ({ code: 0, data: { items: [], has_more: false } }),
        docMeta: async () => ({ title: 'Watch Sync Doc', url: DOC_URL })
      }),
      orcaClient: () => ({ identify: async () => ({ id: BOT_A, name: 'WatchBot' }) })
    })
    return out.join('\n')
  }

  const created = JSON.parse(await runOp(['sub', '--doc', DOC_URL, '--bot', 'WatchBot', '--no-baseline', '--json']))
  const show1 = JSON.parse(await runOp(['sub-show', String(created.id), '--bot', 'WatchBot', '--json']))
  assert.deepEqual(show1.types, ['doc_comment', 'doc_reply'])

  await runOp(['sub-update', String(created.id), '--bot', 'WatchBot', '--watch-shares', '--watch-body-revisions', '--watch-cells'])
  const show2 = JSON.parse(await runOp(['sub-show', String(created.id), '--bot', 'WatchBot', '--json']))
  assert.ok(show2.types.includes('doc_share'))
  assert.ok(show2.types.includes('doc_body'))
  assert.ok(show2.types.includes('doc_cell'))

  await runOp(['sub-update', String(created.id), '--bot', 'WatchBot', '--no-watch-shares', '--no-watch-cells'])
  const show3 = JSON.parse(await runOp(['sub-show', String(created.id), '--bot', 'WatchBot', '--json']))
  assert.equal(show3.types.includes('doc_share'), false)
  assert.equal(show3.types.includes('doc_cell'), false)
  assert.equal(show3.types.includes('doc_body'), true)

  // Convert to permanent with note, then verify clearing --note is blocked
  await runOp(['sub-update', String(created.id), '--bot', 'WatchBot', '--until', 'none', '--note', 'permanent reason'])
  await assert.rejects(
    runOp(['sub-update', String(created.id), '--bot', 'WatchBot', '--note', '']),
    /--note/
  )
  await assert.rejects(
    runOp(['sub-update', String(created.id), '--bot', 'WatchBot', '--note', '   ']),
    /--note/
  )
})

test('N4 regression: reportLoginExpired honors watchLogin=false and openState initializes subscriptions-snapshot.json on v1->v2 upgrade', async (t) => {
  // Part A: watchLogin=false records login status but does not send login_expired notices or set loginExpiry
  const { state } = openTempState(t)
  const notices = []
  const checker = createChecker({
    state,
    routes: [{ name: 'default', types: null, chats: null, post: async (p) => { notices.push(p); return { ok: true } } }],
    watchLogin: false,
    signal: new AbortController().signal,
    log: () => {},
    now: () => BASE_NOW
  })
  const res = await checker.reportLoginExpired(BASE_NOW, { errorKind: 'auth', error: 'token expired' })
  assert.equal(res.loginExpired, true)
  assert.equal(state.get('login')?.status, 'invalid')
  assert.equal(state.get('loginExpiry'), null)
  assert.equal(notices.length, 0)

  // Part B: v1->v2 upgrade writes initial subscriptions-snapshot.json immediately on openState
  const v1Dir = mkdtempSync(join(tmpdir(), 'mh-r1-n4-'))
  let upgradedState
  t.after(() => {
    try { upgradedState?.close() } catch {}
    rmSync(v1Dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const rawDb = new DatabaseSync(join(v1Dir, 'state.sqlite'))
  rawDb.exec(`
    CREATE TABLE subscription_automations (bot_id TEXT PRIMARY KEY, bot TEXT NOT NULL, automation_id TEXT NOT NULL, chat_session_id TEXT NOT NULL);
    INSERT INTO subscription_automations VALUES ('${BOT_A}', 'LegacyV1Bot', '${CHAT_ID}', 'sess-1');
    CREATE TABLE subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      chat_id TEXT,
      thread_id TEXT,
      root_id TEXT,
      types TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      cursor INTEGER NOT NULL,
      expires_at INTEGER,
      note TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO subscriptions (bot_id, kind, target, chat_id, types, started_at, cursor, expires_at, note)
    VALUES ('${BOT_A}', 'chat', 'oc_v1_chat_01', 'oc_v1_chat_01', '["chat_update"]', ${BASE_NOW}, ${BASE_NOW}, NULL, 'v1 row');
  `)
  rawDb.close()
  assert.equal(existsSync(join(v1Dir, 'subscriptions-snapshot.json')), false)

  upgradedState = openState(v1Dir, true, false)
  const snapPath = join(v1Dir, 'subscriptions-snapshot.json')
  assert.equal(existsSync(snapPath), true, 'openState must initialize subscriptions-snapshot.json immediately after v1->v2 upgrade')
  const snap = JSON.parse(readFileSync(snapPath, 'utf8'))
  assert.equal(snap.subscriptions.length, 1)
  assert.equal(snap.subscriptions[0].target.chatId, 'oc_v1_chat_01')
})

test('N5 regression: legacy_id normalizes to uppercase and COLLATE NOCASE unique index blocks case variants', (t) => {
  const { state } = openTempState(t)
  const id = addDocToStore(state.subscriptions, {
    legacyId: 'sub-mixed-01',
    doc: { docToken: 'doxcnCase001' }
  })
  const row = state.subscriptions.getDocSubscription(id)
  assert.equal(row.legacy_id, 'SUB-MIXED-01')

  // Case-variant duplicate rejected via store API
  assert.throws(
    () => addDocToStore(state.subscriptions, {
      legacyId: 'Sub-Mixed-01',
      doc: { docToken: 'doxcnCase002' }
    }),
    /冲突|已存在/
  )

  // And also rejected directly by SQLite COLLATE NOCASE unique index
  assert.throws(() => {
    state.subscriptions._db.prepare(`
      INSERT INTO subscriptions (
        legacy_id, bot_id, kind, target, types, started_at, cursor, note,
        delivery_mode, delivery_chat, notify_type, status, created_at, updated_at, last_activity_at
      ) VALUES ('sub-mixed-01', ?, 'doc', 'doxcnCase003', '["doc_comment"]', ?, ?, '', 'direct_handoff', 'home', 'handoff', 'active', ?, ?, ?)
    `).run(BOT_A, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW, BASE_NOW)
  })
})

test('N6 regression: new sub --doc defaults excludeAiMarkedReplies=true, --no-exclude-ai / --exclude-ai=false disable it, import preserves legacy filter verbatim', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-r1-n6-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({}))
  const legacyDir = join(dir, 'legacy')
  mkdirSync(legacyDir, { recursive: true })

  writeFileSync(join(legacyDir, 'SUB-N6-IMP.json'), JSON.stringify({
    id: 'SUB-N6-IMP',
    active: true,
    createdAt: '2026-04-01T00:00:00.000Z',
    expiresAt: '2027-06-01T00:00:00.000Z',
    subscriber: { botId: BOT_A, botName: 'AiDefaultBot', chat: 'home' },
    target: { docUrl: 'https://example.feishu.cn/docx/doxcnN6Imp001', docToken: 'doxcnN6Imp001', docType: 'docx', docTitle: 'Imported Empty Filter' },
    filter: {}
  }))

  const runOp = async (argv) => {
    const out = []
    await executeOperation(parseSubscriptionArgs(argv), {
      root: dir,
      signal: new AbortController().signal,
      print: (line) => out.push(line),
      larkClient: () => ({
        run: async () => ({ code: 0, data: { items: [], has_more: false } }),
        docMeta: async () => ({ title: 'AI Default Doc', url: DOC_URL })
      }),
      orcaClient: () => ({
        identify: async () => ({ id: BOT_A, name: 'AiDefaultBot' }),
        listBots: async () => ({ ok: true, bots: [{ id: BOT_A, name: 'AiDefaultBot' }] })
      })
    })
    return out.join('\n')
  }

  // 1) Default new sub --doc sets excludeAiMarkedReplies: true
  const s1 = JSON.parse(await runOp(['sub', '--doc', 'https://example.feishu.cn/docx/doxcnN6Def001', '--bot', 'AiDefaultBot', '--no-baseline', '--json']))
  const show1 = JSON.parse(await runOp(['sub-show', String(s1.id), '--bot', 'AiDefaultBot', '--json']))
  assert.equal(show1.docFilter.excludeAiMarkedReplies, true)

  // 2) --no-exclude-ai disables it
  const s2 = JSON.parse(await runOp(['sub', '--doc', 'https://example.feishu.cn/docx/doxcnN6Def002', '--bot', 'AiDefaultBot', '--no-exclude-ai', '--no-baseline', '--json']))
  const show2 = JSON.parse(await runOp(['sub-show', String(s2.id), '--bot', 'AiDefaultBot', '--json']))
  assert.equal(show2.docFilter.excludeAiMarkedReplies, false)

  // 3) --exclude-ai=false disables it
  const s3 = JSON.parse(await runOp(['sub', '--doc', 'https://example.feishu.cn/docx/doxcnN6Def003', '--bot', 'AiDefaultBot', '--exclude-ai=false', '--no-baseline', '--json']))
  const show3 = JSON.parse(await runOp(['sub-show', String(s3.id), '--bot', 'AiDefaultBot', '--json']))
  assert.equal(show3.docFilter.excludeAiMarkedReplies, false)

  // 4) --exclude-ai=true explicitly enables it
  const s4 = JSON.parse(await runOp(['sub', '--doc', 'https://example.feishu.cn/docx/doxcnN6Def004', '--bot', 'AiDefaultBot', '--exclude-ai=true', '--no-baseline', '--json']))
  const show4 = JSON.parse(await runOp(['sub-show', String(s4.id), '--bot', 'AiDefaultBot', '--json']))
  assert.equal(show4.docFilter.excludeAiMarkedReplies, true)

  // 5) import-doc-subs preserves empty legacy filter verbatim (does NOT inject excludeAiMarkedReplies)
  await runOp(['import-doc-subs', '--from', legacyDir, '--json'])
  const showImp = JSON.parse(await runOp(['sub-show', 'SUB-N6-IMP', '--bot', 'AiDefaultBot', '--json']))
  assert.deepEqual(showImp.docFilter, {})
})
