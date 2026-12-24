import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { configure, DEFAULT_DOC_POLL, DEFAULT_SUBSCRIPTION_GC, InputError } from './config.mjs'
import { executeOperation } from './operations.mjs'
import { readArgs } from './runtime.mjs'
import { callTool } from './server.mjs'
import { parseDocInput, resolveDocTarget } from './sources/lark-cli/targets.mjs'
import { lockRunner, openState } from './state.mjs'
import { parseSubscriptionArgs, parseUntilValue, resolveSubscriptionTypes } from './subscription-cli.mjs'
import {
  classifyDeliveryError, classifyDocError, DOC_ERROR_BACKOFF_MS,
  recordDeliveryOutcome, recordDocPollBatch, runSubscriptionGc
} from './subscription-gc.mjs'
import { createSubscriptionOrca } from './wakers/orca-inbox/index.mjs'
import { DAY_MS, defaultExpiresAt, HOUR_MS, SNAPSHOT_FILE } from './subscriptions.mjs'

const BOT_A = '11111111-1111-4111-8111-111111111111'
const BOT_B = '22222222-2222-4222-8222-222222222222'
const AUTO_A = '33333333-3333-4333-8333-333333333333'
const CHAT_A = '44444444-4444-4444-8444-444444444444'
const EPOCH = Date.parse('2026-12-24T12:00:00.000Z')
const SIGNAL = new AbortController().signal

function tempDir(t, prefix = 'sub-v2-gc-', beforeRemove = null) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    beforeRemove?.()
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function makeStateFixture(t) {
  let state
  const dir = tempDir(t, 'sub-v2-gc-', () => state?.close())
  state = openState(dir, true)
  state.subscriptions.register(BOT_A, 'bot-alpha', AUTO_A, CHAT_A, EPOCH)
  return { dir, state, store: state.subscriptions }
}

function makeDocSpec(token = 'doxcnFixture001', overrides = {}) {
  return {
    kind: 'doc',
    target: token,
    types: ['doc_comment', 'doc_reply'],
    expiresAt: defaultExpiresAt(EPOCH, 14),
    note: 'track doc',
    botName: 'bot-alpha',
    deliveryMode: 'direct_handoff',
    deliveryChat: 'home',
    doc: {
      docToken: token,
      docType: 'docx',
      wikiToken: null,
      docUrl: `https://feishu.cn/docx/${token}`,
      docTitle: `Spec ${token}`,
      sheetId: null,
      filter: { excludeAi: true },
      includeFields: null
    },
    ...overrides
  }
}

function makeOpsFixture(t, { lark, orca } = {}) {
  const root = tempDir(t, 'sub-v2-ops-')
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({
    larkCliEntry: join(root, 'missing-lark.mjs')
  }))
  const defaultOrca = {
    identify: async (selector) => {
      if (selector === 'bot-beta' || selector === BOT_B) return { id: BOT_B, name: 'bot-beta', chats: [] }
      return { id: BOT_A, name: 'bot-alpha', chats: [{ id: CHAT_A, closed: false }] }
    },
    checkRegistration: async () => CHAT_A,
    showItem: async () => ({ ok: true, status: 'open', closedAt: null }),
    listBots: async () => ({ ok: true, bots: [{ id: BOT_A, name: 'bot-alpha' }, { id: BOT_B, name: 'bot-beta' }] }),
    listBotChats: async () => ({ ok: true, chats: [{ id: CHAT_A, closed: false }] })
  }
  const defaultLark = {
    checkChat: async () => {},
    list: async () => [],
    messageMetadata: async () => ({ chat_id: 'oc_fixture', thread_id: 'omt_fixture' }),
    resolveWikiNode: async (wikiToken) => ({
      docToken: `doxcnFrom${wikiToken.slice(-4)}`,
      docType: 'docx',
      docTitle: 'Resolved Wiki Doc'
    }),
    docMeta: async (token) => ({ title: `Title ${token}` })
  }
  const options = {
    root,
    signal: SIGNAL,
    orcaClient: () => ({ ...defaultOrca, ...orca }),
    larkClient: () => ({ ...defaultLark, ...lark })
  }
  async function run(argv, extraOptions = {}) {
    const out = []
    const code = await executeOperation(readArgs(argv), {
      ...options,
      ...extraOptions,
      print: (line) => out.push(line)
    })
    return { code: code ?? 0, text: out.join('\n'), lines: out }
  }
  return { root, stateDir: join(root, '.bridge'), options, run }
}

// ============================================================================
// 1. Schema v2 Migration & Compatibility
// ============================================================================

test('migrates alpha.7 v1 SQLite database losslessly to Schema v2 preserving ids, sqlite_sequence, and bot_name', (t) => {
  let state
  const dir = tempDir(t, 'sub-v2-mig-', () => state?.close())
  const dbPath = join(dir, 'state.sqlite')
  const v1 = new DatabaseSync(dbPath)
  try {
    v1.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE subscription_automations (
        bot_id TEXT PRIMARY KEY, bot TEXT NOT NULL, automation_id TEXT NOT NULL, chat_session_id TEXT NOT NULL
      );
      CREATE TABLE subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
        chat_id TEXT, thread_id TEXT, root_id TEXT, types TEXT NOT NULL, started_at INTEGER NOT NULL,
        cursor INTEGER NOT NULL, expires_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
        UNIQUE (bot_id, kind, target)
      );
      CREATE TABLE subscription_inbox (
        message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, payload TEXT NOT NULL, delivered_at INTEGER
      );
      CREATE TABLE subscription_wakes (
        bot_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, claim TEXT, wakes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, run_id TEXT, receipt_due INTEGER, problem TEXT
      );
    `)
    v1.prepare('INSERT INTO subscription_automations VALUES (?, ?, ?, ?)').run(BOT_A, 'bot-alpha', AUTO_A, CHAT_A)
    v1.prepare(`
      INSERT INTO subscriptions (id, bot_id, kind, target, chat_id, types, started_at, cursor, expires_at, note)
      VALUES (?, ?, 'chat', 'oc_legacy', 'oc_legacy', '["chat_update"]', ?, ?, ?, 'v1 note')
    `).run(5, BOT_A, EPOCH - 5 * DAY_MS, EPOCH - DAY_MS, EPOCH + 5 * DAY_MS)
    v1.prepare(`
      INSERT INTO subscriptions (id, bot_id, kind, target, chat_id, types, started_at, cursor, expires_at, note)
      VALUES (?, ?, 'chat', 'oc_old', 'oc_old', '["mentioned"]', ?, ?, ?, 'expired v1')
    `).run(9, BOT_A, EPOCH - 20 * DAY_MS, EPOCH - 15 * DAY_MS, EPOCH - DAY_MS)
    v1.prepare("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'subscriptions'").run()
  } finally {
    v1.close()
  }

  state = openState(dir, true)
  assert.equal(state.subscriptions.v2, true)
  const db = state.subscriptions._db
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)

  const row5 = state.subscriptions.findByIdOrLegacy(5)
  assert.equal(row5.id, 5)
  assert.equal(row5.bot_name, 'bot-alpha')
  assert.equal(row5.delivery_mode, 'inbox_wake')
  assert.equal(row5.status, 'active')
  assert.equal(row5.note, 'v1 note')
  assert.equal(row5.created_at, EPOCH - 5 * DAY_MS)
  assert.equal(row5.last_activity_at, EPOCH - 5 * DAY_MS)

  const newId = state.subscriptions.add(BOT_A, makeDocSpec('doxcnAfterV1'), EPOCH)
  assert.ok(newId >= 10, `expected new id >= 10, got ${newId}`)

  const wakeCols = db.prepare('PRAGMA table_info(subscription_wakes)').all().map(({ name }) => name)
  assert.ok(wakeCols.includes('problem_since'))
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name)
  assert.ok(tables.includes('doc_subscription_state'))
  assert.ok(tables.includes('subscription_audit_log'))

  // Re-opening is idempotent.
  const reopened = openState(dir, true, false)
  try {
    assert.equal(reopened.subscriptions.findByIdOrLegacy(5).id, 5)
    assert.equal(reopened.subscriptions.findByIdOrLegacy(newId).doc_token, 'doxcnAfterV1')
  } finally {
    reopened.close()
  }
})

test('read-only open works safely against an unmigrated v1 SQLite database without writes', (t) => {
  let state
  const dir = tempDir(t, 'sub-v2-ro-', () => state?.close())
  // Bootstrap base state tables, then replace subscriptions with exact alpha.7 v1 DDL.
  const boot = openState(dir, true)
  try {
    boot.subscriptions._db.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS doc_subscription_state;
      DROP TABLE IF EXISTS subscription_audit_log;
      DROP TABLE IF EXISTS subscriptions;
      DROP TABLE IF EXISTS subscription_wakes;
      CREATE TABLE subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
        chat_id TEXT, thread_id TEXT, root_id TEXT, types TEXT NOT NULL, started_at INTEGER NOT NULL,
        cursor INTEGER NOT NULL, expires_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE subscription_wakes (
        bot_id TEXT PRIMARY KEY, due_at INTEGER NOT NULL, claim TEXT, wakes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, run_id TEXT, receipt_due INTEGER, problem TEXT
      );
    `)
    boot.subscriptions._db.prepare('INSERT INTO subscription_automations VALUES (?, ?, ?, ?)').run(BOT_A, 'bot-alpha', AUTO_A, CHAT_A)
    boot.subscriptions._db.prepare(`
      INSERT INTO subscriptions (bot_id, kind, target, chat_id, types, started_at, cursor, expires_at, note)
      VALUES (?, 'chat', 'oc_ro', 'oc_ro', '["chat_update"]', ?, ?, ?, 'ro')
    `).run(BOT_A, EPOCH - DAY_MS, EPOCH, EPOCH + DAY_MS)
  } finally {
    boot.close()
  }

  state = openState(dir, false, false)
  assert.equal(state.subscriptions.v2, false)
  assert.equal(state.subscriptions.list(EPOCH).length, 1)
  assert.equal(state.subscriptions.query({ now: EPOCH }).length, 1)
  const snap = state.subscriptions.snapshotPayload(EPOCH)
  assert.equal(snap.schemaVersion, 1)
  assert.equal(snap.subscriptions.length, 1)
  assert.equal(state.subscriptions.summary(EPOCH).byKind.chat, 1)
})

test('partial unique index deduplicates active targets while permitting immediate re-sub after retirement', (t) => {
  const { store } = makeStateFixture(t)
  const id1 = store.add(BOT_A, makeDocSpec('doxcnUnique01'), EPOCH)
  // Duplicate active target updates in-place and returns the same id.
  const id1Again = store.add(BOT_A, makeDocSpec('doxcnUnique01', { note: 'renewed' }), EPOCH + 1000)
  assert.equal(id1Again, id1)
  assert.equal(store.findByIdOrLegacy(id1).note, 'renewed')

  // Different delivery_item / delivery_on do not conflict with active row.
  const idItem = store.add(BOT_A, makeDocSpec('doxcnUnique01', { deliveryItem: 42, deliveryChat: null }), EPOCH + 2000)
  const idRemote = store.add(BOT_A, makeDocSpec('doxcnUnique01', { deliveryOn: 'remote-node' }), EPOCH + 3000)
  assert.notEqual(idItem, id1)
  assert.notEqual(idRemote, id1)

  // Unsub retains historical row while freeing the active partial unique index immediately.
  assert.equal(store.remove(BOT_A, id1, EPOCH + 4000), 1)
  assert.equal(store.findByIdOrLegacy(id1).status, 'expired')
  assert.equal(store.findByIdOrLegacy(id1).retired_reason, 'unsubscribed')

  const id2 = store.add(BOT_A, makeDocSpec('doxcnUnique01', { note: 'resubscribed' }), EPOCH + 5000)
  assert.notEqual(id2, id1)
  assert.equal(store.findByIdOrLegacy(id2).status, 'active')
  assert.equal(store.query({ now: EPOCH + 5000, status: 'all', docToken: 'doxcnUnique01' }).length, 4)
})

test('IM list() isolates chat and thread subscriptions from doc subscriptions while query() includes all kinds', (t) => {
  const { store } = makeStateFixture(t)
  store.add(BOT_A, {
    kind: 'chat', target: 'oc_group', chatId: 'oc_group',
    types: ['chat_update'], expiresAt: EPOCH + DAY_MS, note: 'chat'
  }, EPOCH)
  store.add(BOT_A, {
    kind: 'thread', target: 'omt_topic', threadId: 'omt_topic',
    types: ['thread_update'], expiresAt: EPOCH + DAY_MS, note: 'thread'
  }, EPOCH)
  store.add(BOT_A, makeDocSpec('doxcnIsolated01'), EPOCH)

  const imRows = store.list(EPOCH)
  assert.deepEqual(imRows.map((row) => row.kind), ['chat', 'thread'])
  const allActive = store.query({ now: EPOCH, status: 'active' })
  assert.deepEqual(allActive.map((row) => row.kind), ['chat', 'thread', 'doc'])
})

// ============================================================================
// 2. Config (docPoll & subscriptionGc)
// ============================================================================

test('configure() applies safe defaults for docPoll (disabled) and subscriptionGc (enabled, 14d TTL, 6h interval)', () => {
  const cfg = configure({})
  assert.deepEqual(cfg.docPoll, DEFAULT_DOC_POLL)
  assert.equal(cfg.docPoll.enabled, false)
  assert.equal(cfg.docPoll.intervalSeconds, 300)
  assert.equal(cfg.docPoll.maxConcurrency, 1)
  assert.equal(cfg.docPoll.perSubTimeoutSeconds, 30)
  assert.deepEqual(cfg.subscriptionGc, DEFAULT_SUBSCRIPTION_GC)
  assert.equal(cfg.subscriptionGc.enabled, true)
  assert.equal(cfg.subscriptionGc.intervalHours, 6)
  assert.equal(cfg.subscriptionGc.defaultTtlDays, 14)
  assert.equal(cfg.subscriptionGc.itemClosedGraceDays, 3)
  assert.equal(cfg.subscriptionGc.docErrorThreshold, 5)
  assert.equal(cfg.subscriptionGc.deliveryErrorThreshold, 5)
  assert.equal(cfg.subscriptionGc.purgeAfterDays, 30)
  assert.equal(cfg.subscriptionGc.auditRetentionDays, 90)
  assert.equal(cfg.subscriptionGc.silentWarnDays, 30)
})

test('configure() accepts valid overrides and rejects invalid docPoll and subscriptionGc settings', () => {
  const custom = configure({
    docPoll: { enabled: true, intervalSeconds: 120, maxConcurrency: 3, perSubTimeoutSeconds: 60 },
    subscriptionGc: {
      enabled: false, intervalHours: 12, defaultTtlDays: 7, itemClosedGraceDays: 5,
      docErrorThreshold: 6, deliveryErrorThreshold: 4, purgeAfterDays: 60, auditRetentionDays: 180, silentWarnDays: 45
    }
  })
  assert.equal(custom.docPoll.enabled, true)
  assert.equal(custom.docPoll.intervalSeconds, 120)
  assert.equal(custom.docPoll.maxConcurrency, 3)
  assert.equal(custom.subscriptionGc.enabled, false)
  assert.equal(custom.subscriptionGc.defaultTtlDays, 7)

  for (const bad of [
    { docPoll: { enabled: 'yes' } },
    { docPoll: { intervalSeconds: 1 } },
    { docPoll: { maxConcurrency: 0 } },
    { docPoll: { unknownKey: true } },
    { subscriptionGc: { enabled: 1 } },
    { subscriptionGc: { intervalHours: 0 } },
    { subscriptionGc: { defaultTtlDays: 0 } },
    { subscriptionGc: { docErrorThreshold: 0 } },
    { subscriptionGc: { purgeAfterDays: -5 } },
    { subscriptionGc: { auditRetentionDays: 0 } },
    { subscriptionGc: { silentWarnDays: 0 } }
  ]) {
    assert.throws(() => configure(bad), InputError)
  }
})

// ============================================================================
// 3. Doc Target Parsing & Resolution
// ============================================================================

test('parseDocInput() parses all doc types across feishu/lark/doubao hosts and strips extra query params', () => {
  const docx = parseDocInput('https://tenant.feishu.cn/docx/doxcnAbc12345?from=from_copylink&secret=leak')
  assert.deepEqual(docx, {
    docToken: 'doxcnAbc12345', wikiToken: null, docType: 'docx',
    docUrl: 'https://tenant.feishu.cn/docx/doxcnAbc12345', sheetId: null
  })

  const sheet = parseDocInput('https://example.larksuite.com/sheets/shtcnXyz98765?sheet=tab01&utm=ignore')
  assert.deepEqual(sheet, {
    docToken: 'shtcnXyz98765', wikiToken: null, docType: 'sheet',
    docUrl: 'https://example.larksuite.com/sheets/shtcnXyz98765?sheet=tab01', sheetId: 'tab01'
  })

  const base = parseDocInput('https://docs.larkoffice.com/base/bascnBase12345')
  assert.equal(base.docType, 'bitable')
  assert.equal(base.docToken, 'bascnBase12345')

  const slides = parseDocInput('https://docs.doubao.com/slides/sldcnSlide1234')
  assert.equal(slides.docType, 'slides')
  assert.equal(slides.docToken, 'sldcnSlide1234')

  const wiki = parseDocInput('https://tenant.feishu.cn/wiki/wikcnWiki12345?from=share')
  assert.equal(wiki.docType, 'wiki')
  assert.equal(wiki.wikiToken, 'wikcnWiki12345')
  assert.equal(wiki.docToken, null)
  assert.equal(wiki.docUrl, 'https://tenant.feishu.cn/wiki/wikcnWiki12345')

  assert.throws(() => parseDocInput('http://feishu.cn/docx/doxcnAbc12345'), InputError)
  assert.throws(() => parseDocInput('https://example.invalid/docx/doxcnAbc12345'), InputError)
})

test('parseDocInput() handles bare tokens with --doc-type and rejects missing or conflicting --doc-type', () => {
  const bare = parseDocInput('doxcnBareToken1', 'docx')
  assert.equal(bare.docToken, 'doxcnBareToken1')
  assert.equal(bare.docType, 'docx')
  assert.throws(() => parseDocInput('doxcnBareToken1'), InputError)
  assert.throws(() => parseDocInput('https://feishu.cn/docx/doxcnBareToken1', 'sheet'), InputError)
})

test('resolveDocTarget() resolves wiki nodes preserving both wikiToken and docToken, and handles offline fallback', async () => {
  const online = await resolveDocTarget('https://feishu.cn/wiki/wikcnNode12345', {
    lark: {
      resolveWikiNode: async (token) => {
        assert.equal(token, 'wikcnNode12345')
        return { docToken: 'doxcnResolved1', docType: 'docx', docTitle: 'Wiki Title' }
      }
    }
  })
  assert.equal(online.kind, 'doc')
  assert.equal(online.target, 'doxcnResolved1')
  assert.equal(online.doc.docToken, 'doxcnResolved1')
  assert.equal(online.doc.wikiToken, 'wikcnNode12345')
  assert.equal(online.doc.docTitle, 'Wiki Title')

  await assert.rejects(
    resolveDocTarget('https://feishu.cn/wiki/wikcnNode12345', { lark: null }),
    InputError
  )
  const offlineWithType = await resolveDocTarget('https://feishu.cn/wiki/wikcnNode12345', {
    docType: 'docx', docTitle: 'Offline Wiki', lark: null
  })
  assert.equal(offlineWithType.doc.wikiToken, 'wikcnNode12345')
  assert.equal(offlineWithType.doc.docToken, 'wikcnNode12345')
  assert.equal(offlineWithType.doc.docType, 'docx')
})

// ============================================================================
// 4. Unified TTL, CLI Parsing & Lifecycle CRUD
// ============================================================================

test('parseUntilValue() parses durations, YYYY-MM-DD, ISO TZ, and none while rejecting bad dates and past times', () => {
  assert.deepEqual(parseUntilValue('none', EPOCH), { mode: 'none', expiresAt: null })
  assert.equal(parseUntilValue('14d', EPOCH).expiresAt, EPOCH + 14 * DAY_MS)
  assert.equal(parseUntilValue('72h', EPOCH).expiresAt, EPOCH + 72 * HOUR_MS)
  assert.equal(parseUntilValue('2w', EPOCH).expiresAt, EPOCH + 14 * DAY_MS)
  assert.equal(parseUntilValue('30m', EPOCH).expiresAt, EPOCH + 30 * 60_000)
  assert.equal(parseUntilValue('2027-01-15', EPOCH).expiresAt, Date.parse('2027-01-15T23:59:59+08:00'))
  assert.equal(parseUntilValue('2027-01-15T10:00:00Z', EPOCH).expiresAt, Date.parse('2027-01-15T10:00:00Z'))

  assert.throws(() => parseUntilValue('2027-02-30', EPOCH), InputError)
  assert.throws(() => parseUntilValue('2027-02-30T10:00:00Z', EPOCH), InputError)
  assert.throws(() => parseUntilValue('2020-01-01', EPOCH), InputError)
  assert.throws(() => parseUntilValue('2026-12-24T11:00:00Z', EPOCH), InputError)
  assert.throws(() => parseUntilValue('not-a-time', EPOCH), InputError)
})

test('default 14d TTL applies uniformly to doc, chat, and thread subscriptions', async (t) => {
  const { run, stateDir } = makeOpsFixture(t)
  await run(['wake', AUTO_A])

  const before = Date.now()
  await run(['sub', 'oc_fixtureChat'])
  await run(['sub', 'omt_fixtureThread'])
  await run(['sub', '--doc', 'https://feishu.cn/docx/doxcnDefaultTtl1'])
  const after = Date.now()

  const state = openState(stateDir, false, false)
  try {
    const rows = state.subscriptions.query({ now: after, status: 'active' })
    assert.equal(rows.length, 3)
    const expectedMin = defaultExpiresAt(before, 14)
    const expectedMax = defaultExpiresAt(after, 14)
    for (const row of rows) {
      assert.ok(row.expires_at >= expectedMin && row.expires_at <= expectedMax,
        `kind=${row.kind} expires_at=${row.expires_at} out of [${expectedMin}, ${expectedMax}]`)
    }
  } finally {
    state.close()
  }
})

test('--until none requires non-empty --note and --item forbids --on and non-home --chat', () => {
  assert.throws(
    () => parseSubscriptionArgs(['sub', '--doc', 'https://feishu.cn/docx/doxcnPerm01', '--until', 'none'], EPOCH),
    /必须通过 --note/
  )
  const permanent = parseSubscriptionArgs([
    'sub', '--doc', 'https://feishu.cn/docx/doxcnPerm01', '--until', 'none', '--note', 'permanent anchor doc'
  ], EPOCH)
  assert.equal(permanent.untilMode, 'none')
  assert.equal(permanent.expiresAt, null)
  assert.equal(permanent.note, 'permanent anchor doc')

  assert.throws(
    () => parseSubscriptionArgs(['sub', '--doc', 'https://feishu.cn/docx/doxcnItem01', '--item', '99', '--on', 'remote-a'], EPOCH),
    /不可同时指定/
  )
  assert.throws(
    () => parseSubscriptionArgs(['sub', '--doc', 'https://feishu.cn/docx/doxcnItem01', '--item', '99', '--chat', CHAT_A], EPOCH),
    /不可同时指定/
  )
  const itemHome = parseSubscriptionArgs([
    'sub', '--doc', 'https://feishu.cn/docx/doxcnItem01', '--item', '99', '--chat', 'home'
  ], EPOCH)
  assert.equal(itemHome.deliveryItem, 99)
  assert.equal(itemHome.deliveryChat, 'home')
})

test('sub-show, sub-update, sub-pause, and sub-resume lifecycle transitions work with audit logs and conflict checks', async (t) => {
  const { run, stateDir } = makeOpsFixture(t)
  const created = await run([
    'sub', '--doc', 'https://feishu.cn/docx/doxcnLife01', '--doc-title', 'Lifecycle Doc',
    '--exclude-ai', '--quiet-minutes', '5', '--item', '77', '--json'
  ])
  const sub = JSON.parse(created.text)
  assert.equal(sub.id, 1)
  assert.equal(sub.delivery.itemNumber, 77)
  assert.equal(sub.delivery.mode, 'direct_handoff')

  // sub-show
  const shown = JSON.parse((await run(['sub-show', '1', '--json'])).text)
  assert.equal(shown.docFilter.excludeAiMarkedReplies, true)
  assert.equal(shown.docFilter.excludeAi, undefined)
  assert.equal(shown.docFilter.quietMinutes, 5)

  // sub-update merges filter, updates note, clears item, and sets permanent with note
  const updated = JSON.parse((await run([
    'sub-update', '1', '--touch', '--clear-item', '--until', 'none',
    '--note', 'approved permanent', '--watch-shares', '--json'
  ])).text)
  assert.equal(updated.permanent, true)
  assert.equal(updated.delivery.itemNumber, null)

  const shownAfter = JSON.parse((await run(['sub-show', '1', '--json'])).text)
  assert.equal(shownAfter.docFilter.excludeAiMarkedReplies, true)
  assert.equal(shownAfter.docFilter.excludeAi, undefined)
  assert.equal(shownAfter.docFilter.watchShares, true)
  assert.ok(shownAfter.types.includes('doc_share'))

  // sub-pause & sub-resume
  const paused = JSON.parse((await run(['sub-pause', '1', '--json'])).text)
  assert.equal(paused.status, 'paused')
  assert.equal(paused.active, false)

  const resumed = JSON.parse((await run(['sub-resume', '1', '--until', '7d', '--json'])).text)
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.permanent, false)

  // Unsub then create new active on same target -> resuming old row must fail with conflict error
  await run(['unsub', '1'])
  const id2 = JSON.parse((await run(['sub', '--doc', 'https://feishu.cn/docx/doxcnLife01', '--json'])).text).id
  assert.equal(id2, 2)
  await assert.rejects(run(['sub-resume', '1', '--until', '7d']), /无法重复恢复/)

  const state = openState(stateDir, false, false)
  try {
    const actions = state.subscriptions.auditLog({ subscriptionId: 1 }).map((entry) => entry.action)
    for (const expected of ['created', 'renewed', 'paused', 'resumed', 'unsubscribed']) {
      assert.ok(actions.includes(expected), `missing audit action ${expected} in ${JSON.stringify(actions)}`)
    }
  } finally {
    state.close()
  }
})

test('unsub, sub-show, sub-pause, and sub-resume accept legacy_id (SUB-xxx) case-insensitively', (t) => {
  const { store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnLegacy01', { legacyId: 'SUB-012' }), EPOCH)
  assert.equal(store.findByIdOrLegacy('SUB-012', BOT_A).id, id)
  assert.equal(store.findByIdOrLegacy('sub-012', BOT_A).id, id)

  store.pause(BOT_A, 'SUB-012', EPOCH + 1000)
  assert.equal(store.findByIdOrLegacy('SUB-012', BOT_A).status, 'paused')

  store.resume(BOT_A, 'sub-012', {}, EPOCH + 2000)
  assert.equal(store.findByIdOrLegacy('SUB-012', BOT_A).status, 'active')

  assert.equal(store.remove(BOT_A, 'SUB-012', EPOCH + 3000), 1)
  const retired = store.findByIdOrLegacy('SUB-012', BOT_A)
  assert.equal(retired.status, 'expired')
  assert.equal(retired.retired_reason, 'unsubscribed')
})

test('resolveSubscriptionTypes() derives doc types from filters and rejects cross-kind types', () => {
  assert.deepEqual(resolveSubscriptionTypes('doc', undefined, {}), ['doc_comment', 'doc_reply'])
  assert.deepEqual(
    resolveSubscriptionTypes('doc', undefined, { watchBodyRevisions: true, watchShares: true, watchReactions: true }),
    ['doc_comment', 'doc_reply', 'doc_body', 'doc_share', 'doc_reaction']
  )
  assert.deepEqual(resolveSubscriptionTypes('chat', undefined), ['mentioned', 'chat_update', 'thread_update'])
  assert.throws(() => resolveSubscriptionTypes('doc', ['chat_update']), InputError)
  assert.throws(() => resolveSubscriptionTypes('chat', ['doc_comment']), InputError)
})

// ============================================================================
// 5. Layer 1 GC — TTL Expiration
// ============================================================================

test('Layer 1 GC soft-retires expired subscriptions without hard delete and reports expiring48h', async (t) => {
  const { state, store } = makeStateFixture(t)
  const expiredId = store.add(BOT_A, makeDocSpec('doxcnExp01', { expiresAt: EPOCH - 1000 }), EPOCH - 5 * DAY_MS)
  const soonId = store.add(BOT_A, makeDocSpec('doxcnSoon01', { expiresAt: EPOCH + 24 * HOUR_MS }), EPOCH - DAY_MS)
  const safeId = store.add(BOT_A, makeDocSpec('doxcnSafe01', { expiresAt: EPOCH + 10 * DAY_MS }), EPOCH - DAY_MS)

  const report = await runSubscriptionGc({ state, now: EPOCH, dryRun: false })
  assert.deepEqual(report.expired.map((item) => item.id), [expiredId])
  assert.deepEqual(report.expiring48h.map((item) => item.id), [soonId])
  assert.equal(report.purged.length, 0)

  const retired = store.findByIdOrLegacy(expiredId)
  assert.equal(retired.status, 'expired')
  assert.equal(retired.retired_reason, 'ttl_expired')
  assert.ok(store.getDocState(expiredId), 'doc_subscription_state must be retained during 30d grace')
  assert.equal(store.findByIdOrLegacy(safeId).status, 'active')
  assert.equal(store.auditLog({ subscriptionId: expiredId, action: 'retired' }).length, 1)
})

test('Layer 1 GC dry-run performs zero mutations and succeeds on a read-only database', async (t) => {
  const { dir, store } = makeStateFixture(t)
  const expiredId = store.add(BOT_A, makeDocSpec('doxcnDry01', { expiresAt: EPOCH - 1000 }), EPOCH - 2 * DAY_MS)

  const roState = openState(dir, false, false)
  try {
    const report = await runSubscriptionGc({ state: roState, now: EPOCH, dryRun: true })
    assert.equal(report.dryRun, true)
    assert.deepEqual(report.expired.map((item) => item.id), [expiredId])
  } finally {
    roState.close()
  }
  // Original DB row remains untouched.
  assert.equal(store.findByIdOrLegacy(expiredId).status, 'active')
})

// ============================================================================
// 6. Layer 2 GC — Orca Item Closure Linkage
// ============================================================================

test('Layer 2 GC marks item_closed_since (with 24h buffer for pre-closed items), deduplicates queries, and retires after 3d grace', async (t) => {
  const { state, store } = makeStateFixture(t)
  const idNew1 = store.add(BOT_A, makeDocSpec('doxcnItemA', { deliveryItem: 101, deliveryChat: null }), EPOCH)
  const idNew2 = store.add(BOT_A, makeDocSpec('doxcnItemB', { deliveryItem: 101, deliveryChat: null }), EPOCH)
  const idPreClosed = store.add(BOT_A, makeDocSpec('doxcnItemOld', { deliveryItem: 102, deliveryChat: null }), EPOCH)

  const queried = []
  const orca = {
    showItem: async (num) => {
      queried.push(num)
      if (num === 101) return { ok: true, status: 'done', closedAt: EPOCH }
      if (num === 102) return { ok: true, status: 'cancelled', closedAt: EPOCH - 10 * DAY_MS }
      return { ok: true, status: 'open', closedAt: null }
    }
  }

  // Day 0: marks item_closed_since; pre-closed item gets 24h buffer (closedSince clamped to now - 2d), so NEITHER retires immediately!
  const r0 = await runSubscriptionGc({ state, orca, now: EPOCH, dryRun: false })
  assert.deepEqual(queried.sort((a, b) => a - b), [101, 102], 'duplicate item 101 must only be queried once')
  assert.equal(r0.itemClosedMarked.length, 3)
  assert.equal(r0.retiredItemClosed.length, 0)
  assert.equal(store.findByIdOrLegacy(idPreClosed).item_closed_since, EPOCH - 2 * DAY_MS)

  // Day +1 (24h later): pre-closed item 102 finishes its 24h buffer and retires; item 101 (1d < 3d) stays active.
  const r1 = await runSubscriptionGc({ state, orca, now: EPOCH + DAY_MS, dryRun: false })
  assert.deepEqual(r1.retiredItemClosed.map((item) => item.id), [idPreClosed])
  assert.equal(store.findByIdOrLegacy(idPreClosed).status, 'retired_item_closed')
  assert.equal(store.findByIdOrLegacy(idNew1).status, 'active')

  // Day +3: item 101 completes 3d grace -> both idNew1 and idNew2 retire.
  const r3 = await runSubscriptionGc({ state, orca, now: EPOCH + 3 * DAY_MS, dryRun: false })
  assert.deepEqual(r3.retiredItemClosed.map((item) => item.id).sort((a, b) => a - b), [idNew1, idNew2])
  assert.equal(store.findByIdOrLegacy(idNew1).status, 'retired_item_closed')
  assert.equal(store.findByIdOrLegacy(idNew2).status, 'retired_item_closed')
})

test('Layer 2 GC clears item_closed_since when an item is reopened', async (t) => {
  const { state, store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnReopen', { deliveryItem: 201, deliveryChat: null }), EPOCH)

  let status = 'done'
  const orca = { showItem: async () => ({ ok: true, status, closedAt: EPOCH }) }

  await runSubscriptionGc({ state, orca, now: EPOCH, dryRun: false })
  assert.equal(store.findByIdOrLegacy(id).item_closed_since, EPOCH)

  status = 'in_progress'
  const reopened = await runSubscriptionGc({ state, orca, now: EPOCH + 2 * DAY_MS, dryRun: false })
  assert.equal(reopened.itemReopenedCleared.length, 1)
  assert.equal(store.findByIdOrLegacy(id).item_closed_since, null)
  assert.equal(store.findByIdOrLegacy(id).status, 'active')
})

test('Layer 2 GC skips cross-machine subscriptions (delivery_on != null) and fails safe on Orca errors', async (t) => {
  const { state, store } = makeStateFixture(t)
  const localId = store.add(BOT_A, makeDocSpec('doxcnFailSafe', { deliveryItem: 301, deliveryChat: null }), EPOCH)
  // Simulate cross-machine sub in DB with delivery_on set alongside delivery_item.
  const remoteId = store.add(BOT_A, makeDocSpec('doxcnRemoteItem', { deliveryOn: 'remote-mac' }), EPOCH)
  store._db.prepare('UPDATE subscriptions SET delivery_item = 302 WHERE id = ?').run(remoteId)

  const queried = []
  const orca = {
    showItem: async (num) => {
      queried.push(num)
      throw new Error('orca CLI timeout')
    }
  }

  const report = await runSubscriptionGc({ state, orca, now: EPOCH + 10 * DAY_MS, dryRun: false })
  assert.deepEqual(queried, [301], 'cross-machine item 302 must not be queried locally')
  assert.equal(report.retiredItemClosed.length, 0)
  assert.equal(report.retiredTargetGone.length, 0)
  assert.equal(store.findByIdOrLegacy(localId).status, 'active')
  assert.equal(store.findByIdOrLegacy(localId).consecutive_delivery_errors, 0)
})

test('Layer 2 GC requires 3 consecutive permanent not_found checks spanning >= 18h before retiring', async (t) => {
  const { state, store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnMissingItem', { deliveryItem: 404, deliveryChat: null }), EPOCH)
  const orca = { showItem: async () => ({ ok: false, permanentMissing: true, code: 'not_found' }) }

  // 1st at 0h, 2nd at 6h, 3rd at 12h (<18h) -> none retire
  await runSubscriptionGc({ state, orca, now: EPOCH, dryRun: false })
  await runSubscriptionGc({ state, orca, now: EPOCH + 6 * HOUR_MS, dryRun: false })
  const r12 = await runSubscriptionGc({ state, orca, now: EPOCH + 12 * HOUR_MS, dryRun: false })
  assert.equal(r12.retiredTargetGone.length, 0)
  assert.equal(store.findByIdOrLegacy(id).consecutive_delivery_errors, 3)

  // 4th at 18h -> count >= 3 and span >= 18h -> retires!
  const r18 = await runSubscriptionGc({ state, orca, now: EPOCH + 18 * HOUR_MS, dryRun: false })
  assert.deepEqual(r18.retiredTargetGone.map((item) => item.id), [id])
  assert.equal(store.findByIdOrLegacy(id).status, 'retired_target_gone')
})

// ============================================================================
// 7. Layer 3 GC — Target Gone & Doc Inaccessible Double Gate
// ============================================================================

test('Layer 3A direct_handoff target_gone requires >= 5 consecutive failures spanning >= 12h; transient never increments', (t) => {
  assert.equal(classifyDeliveryError('target bot not found'), 'target_gone')
  assert.equal(classifyDeliveryError('chat session closed'), 'target_gone')
  assert.equal(classifyDeliveryError('remote machine offline ECONNREFUSED'), 'transient')
  assert.equal(classifyDeliveryError({ status: 429, message: 'rate_limit' }), 'rate_limit')

  const { store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnTargetGone'), EPOCH)

  // Transient & rate_limit errors never increment consecutive_delivery_errors.
  recordDeliveryOutcome(store, id, { ok: false, error: 'remote machine offline' }, { now: EPOCH + HOUR_MS })
  recordDeliveryOutcome(store, id, { ok: false, error: 'HTTP 429 too many requests' }, { now: EPOCH + 2 * HOUR_MS })
  assert.equal(store.findByIdOrLegacy(id).consecutive_delivery_errors, 0)

  // 5 target_gone errors within 10h (<12h) must NOT retire yet.
  for (let i = 0; i < 5; i += 1) {
    const res = recordDeliveryOutcome(store, id, { ok: false, error: 'target chat closed' }, { now: EPOCH + i * 2 * HOUR_MS })
    assert.equal(res.retired, false)
  }
  assert.equal(store.findByIdOrLegacy(id).consecutive_delivery_errors, 5)
  assert.equal(store.findByIdOrLegacy(id).status, 'active')

  // Success resets error streak completely.
  recordDeliveryOutcome(store, id, { ok: true }, { now: EPOCH + 11 * HOUR_MS })
  assert.equal(store.findByIdOrLegacy(id).consecutive_delivery_errors, 0)
  assert.equal(store.findByIdOrLegacy(id).first_delivery_error_at, null)

  // Fresh 5 failures spanning >= 12h -> retires to retired_target_gone.
  const base = EPOCH + 20 * HOUR_MS
  for (let i = 0; i < 4; i += 1) {
    assert.equal(recordDeliveryOutcome(store, id, { ok: false, error: 'target bot not found' }, { now: base + i * 3 * HOUR_MS }).retired, false)
  }
  const final = recordDeliveryOutcome(store, id, { ok: false, error: 'target bot not found' }, { now: base + 12 * HOUR_MS })
  assert.equal(final.retired, true)
  assert.equal(store.findByIdOrLegacy(id).status, 'retired_target_gone')
})

test('Layer 3A inbox_wake closed_chat retires after 72h while unclaimed remains warning-only', async (t) => {
  const { state, store } = makeStateFixture(t)
  store.register(BOT_B, 'bot-beta', AUTO_A, CHAT_A, EPOCH)
  const chatA = store.add(BOT_A, {
    kind: 'chat', target: 'oc_closed', chatId: 'oc_closed',
    types: ['chat_update'], expiresAt: EPOCH + 30 * DAY_MS, note: 'a'
  }, EPOCH)
  const chatB = store.add(BOT_B, {
    kind: 'chat', target: 'oc_unclaimed', chatId: 'oc_unclaimed',
    types: ['chat_update'], expiresAt: EPOCH + 30 * DAY_MS, note: 'b'
  }, EPOCH)

  store._db.prepare(`
    INSERT INTO subscription_wakes (bot_id, due_at, problem, problem_since) VALUES (?, ?, 'closed_chat', ?)
  `).run(BOT_A, EPOCH, EPOCH)
  store._db.prepare(`
    INSERT INTO subscription_wakes (bot_id, due_at, problem, problem_since) VALUES (?, ?, 'unclaimed', ?)
  `).run(BOT_B, EPOCH, EPOCH - 10 * DAY_MS)

  // At +48h (<72h), closed_chat does NOT retire yet.
  const r48 = await runSubscriptionGc({ state, now: EPOCH + 48 * HOUR_MS, dryRun: false })
  assert.equal(r48.retiredTargetGone.length, 0)
  assert.equal(store.findByIdOrLegacy(chatA).status, 'active')

  // At +72h, closed_chat retires to retired_target_gone; unclaimed (10d+) stays active!
  const r72 = await runSubscriptionGc({ state, now: EPOCH + 72 * HOUR_MS, dryRun: false })
  assert.deepEqual(r72.retiredTargetGone.map((item) => item.id), [chatA])
  assert.equal(store.findByIdOrLegacy(chatA).status, 'retired_target_gone')
  assert.equal(store.findByIdOrLegacy(chatB).status, 'active')
})

test('Layer 3A local bot/chat probe in runSubscriptionGc fails safe when listBots fails or returns empty', async (t) => {
  const { state, store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnBotProbe'), EPOCH)

  // Empty listBots -> fail-safe, zero counter increment.
  await runSubscriptionGc({ state, orca: { listBots: async () => ({ ok: false, bots: [] }) }, now: EPOCH, dryRun: false })
  assert.equal(store.findByIdOrLegacy(id).consecutive_delivery_errors, 0)

  // Valid listBots missing BOT_A over 5 cycles spanning >=12h -> retires.
  const missingBotOrca = { listBots: async () => ({ ok: true, bots: [{ id: BOT_B, name: 'bot-beta' }] }) }
  for (let i = 0; i < 4; i += 1) {
    await runSubscriptionGc({ state, orca: missingBotOrca, now: EPOCH + i * 3 * HOUR_MS, dryRun: false })
  }
  assert.equal(store.findByIdOrLegacy(id).status, 'active')
  const final = await runSubscriptionGc({ state, orca: missingBotOrca, now: EPOCH + 12 * HOUR_MS, dryRun: false })
  assert.deepEqual(final.retiredTargetGone.map((item) => item.id), [id])
  assert.equal(store.findByIdOrLegacy(id).status, 'retired_target_gone')
})

test('Layer 3B doc_inaccessible enforces 5x + >= 3.8h + exponential backoff + user auth validity gate', async (t) => {
  assert.equal(classifyDocError({ upstreamCode: 1061004 }), 'doc_inaccessible')
  assert.equal(classifyDocError({ httpStatus: 403, message: 'forbidden' }), 'doc_inaccessible')
  assert.equal(classifyDocError({ kind: 'auth', message: 'USER_TOKEN_EXPIRED' }), 'auth')
  assert.equal(classifyDocError({ kind: 'permissions', message: 'missing_scope' }), 'auth_scope')
  assert.equal(classifyDocError({ httpStatus: 429 }), 'rate_limit')
  assert.equal(classifyDocError({ httpStatus: 503, message: 'upstream timeout' }), 'transient')

  const { store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnInacc01'), EPOCH)

  // Auth, scope, rate_limit, and transient errors NEVER increment consecutive_doc_errors.
  for (const error of [
    { kind: 'auth', message: 'invalid_grant' },
    { kind: 'permissions', message: 'missing_scope' },
    { httpStatus: 429, message: 'too many requests' },
    { httpStatus: 502, message: 'bad gateway' }
  ]) {
    await recordDocPollBatch(store, [{ subscriptionId: id, ok: false, error }], {
      now: EPOCH + 1000, checkAuth: async () => true
    })
  }
  assert.equal(store.findByIdOrLegacy(id).consecutive_doc_errors, 0)

  // 4 consecutive doc_inaccessible errors verify exponential backoff [5m, 15m, 30m, 60m].
  let ts = EPOCH
  for (let i = 0; i < 4; i += 1) {
    ts += HOUR_MS
    const res = await recordDocPollBatch(store, [{ subscriptionId: id, ok: false, error: { httpStatus: 403 } }], {
      now: ts, checkAuth: async () => true
    })
    assert.equal(res.retiredIds.length, 0)
    assert.equal(store.findByIdOrLegacy(id).consecutive_doc_errors, i + 1)
    assert.equal(store.getDocState(id).nextPollAt, ts + DOC_ERROR_BACKOFF_MS[i])
  }

  // 5th error at +4h (>=3.8h) with INVALID auth MUST block retirement (auth guard)!
  const blocked = await recordDocPollBatch(store, [{ subscriptionId: id, ok: false, error: { httpStatus: 404 } }], {
    now: EPOCH + 5 * HOUR_MS, checkAuth: async () => false
  })
  assert.equal(blocked.authGuardTripped, true)
  assert.equal(blocked.retiredIds.length, 0)
  assert.equal(store.findByIdOrLegacy(id).status, 'active')

  // 5th error with VALID auth retires to retired_doc_inaccessible!
  const retired = await recordDocPollBatch(store, [{ subscriptionId: id, ok: false, error: { httpStatus: 404 } }], {
    now: EPOCH + 5 * HOUR_MS + 60_000, checkAuth: async () => true
  })
  assert.equal(retired.authGuardTripped, false)
  assert.deepEqual(retired.retiredIds, [id])
  assert.equal(store.findByIdOrLegacy(id).status, 'retired_doc_inaccessible')
})

test('Layer 3B systemic guard trips when >= 50% of active doc subs fail (active >= 4) without incrementing counters', async (t) => {
  const { store } = makeStateFixture(t)
  const ids = [1, 2, 3, 4].map((n) => store.add(BOT_A, makeDocSpec(`doxcnBatch0${n}`), EPOCH))

  // 2 of 4 fail (50%) -> systemic guard trips, zero counters incremented.
  const tripped = await recordDocPollBatch(store, [
    { subscriptionId: ids[0], ok: false, error: { httpStatus: 403 } },
    { subscriptionId: ids[1], ok: false, error: { httpStatus: 403 } },
    { subscriptionId: ids[2], ok: true },
    { subscriptionId: ids[3], ok: true }
  ], { now: EPOCH + HOUR_MS, checkAuth: async () => true })
  assert.equal(tripped.systemicGuardTripped, true)
  assert.equal(tripped.retiredIds.length, 0)
  assert.equal(store.findByIdOrLegacy(ids[0]).consecutive_doc_errors, 0)
  assert.equal(store.findByIdOrLegacy(ids[1]).consecutive_doc_errors, 0)

  // 1 of 4 fails (25% < 50%) -> allowed to increment counter normally.
  const normal = await recordDocPollBatch(store, [
    { subscriptionId: ids[0], ok: false, error: { httpStatus: 404 } },
    { subscriptionId: ids[1], ok: true },
    { subscriptionId: ids[2], ok: true },
    { subscriptionId: ids[3], ok: true }
  ], { now: EPOCH + 2 * HOUR_MS, checkAuth: async () => true })
  assert.equal(normal.systemicGuardTripped, false)
  assert.equal(store.findByIdOrLegacy(ids[0]).consecutive_doc_errors, 1)
})

// ============================================================================
// 8. Layer 4 GC — Archival Purge & 30d Silent Warning-Only
// ============================================================================

test('Layer 4 GC writes sanitized purged audit before deleting retired rows >= 30d and cascades doc_subscription_state', async (t) => {
  const { state, store } = makeStateFixture(t)
  const oldRetired = store.add(BOT_A, makeDocSpec('doxcnPurgeOld', {
    status: 'expired',
    createdAt: EPOCH - 45 * DAY_MS,
    updatedAt: EPOCH - 31 * DAY_MS,
    retiredAt: EPOCH - 31 * DAY_MS,
    retiredReason: 'ttl_expired'
  }), EPOCH - 45 * DAY_MS)
  const freshRetired = store.add(BOT_A, makeDocSpec('doxcnPurgeNew', {
    status: 'expired',
    createdAt: EPOCH - 40 * DAY_MS,
    updatedAt: EPOCH - 29 * DAY_MS,
    retiredAt: EPOCH - 29 * DAY_MS,
    retiredReason: 'ttl_expired'
  }), EPOCH - 40 * DAY_MS)

  // Seed old delivered inbox row (>30d) and old audit row (>90d).
  store._db.prepare('INSERT INTO subscription_inbox VALUES (?, ?, ?, ?)').run('om_old_inbox', BOT_A, '{}', EPOCH - 35 * DAY_MS)
  store._db.prepare('INSERT INTO subscription_inbox VALUES (?, ?, ?, ?)').run('om_new_inbox', BOT_A, '{}', EPOCH - 5 * DAY_MS)
  store._db.prepare(`
    INSERT INTO subscription_audit_log (at_ms, subscription_id, legacy_id, bot_id, kind, target, action, actor, detail_json)
    VALUES (?, NULL, NULL, ?, 'doc', 'doxcnAncient', 'created', 'cli', '{}')
  `).run(EPOCH - 95 * DAY_MS, BOT_A)

  const report = await runSubscriptionGc({ state, now: EPOCH, dryRun: false })
  assert.deepEqual(report.purged.map((item) => item.id), [oldRetired])
  assert.equal(report.inboxPurgedCount, 1)
  assert.equal(report.auditPurgedCount, 1)

  // Physical row & cascaded doc_subscription_state gone for oldRetired; freshRetired intact.
  assert.equal(store.findByIdOrLegacy(oldRetired), null)
  assert.equal(store.getDocState(oldRetired), null)
  assert.ok(store.findByIdOrLegacy(freshRetired))
  assert.ok(store.getDocState(freshRetired))

  // Purged audit row recorded and sanitized.
  const purgedAudits = store.auditLog({ subscriptionId: oldRetired, action: 'purged' })
  assert.equal(purgedAudits.length, 1)
  assert.equal(purgedAudits[0].detail.retiredReason, 'ttl_expired')
  assert.equal(state.get('lastSubscriptionGcAt'), new Date(EPOCH).toISOString())
})

test('Layer 4 GC NEVER auto-retires or deletes active subscriptions silent >= 30d (warning-only)', async (t) => {
  const { state, store } = makeStateFixture(t)
  const silentDoc = store.add(BOT_A, makeDocSpec('doxcnSilent01', {
    expiresAt: null,
    note: 'long term anchor',
    createdAt: EPOCH - 45 * DAY_MS,
    lastActivityAt: EPOCH - 45 * DAY_MS
  }), EPOCH - 45 * DAY_MS)
  const silentChat = store.add(BOT_A, {
    kind: 'chat', target: 'oc_silent', chatId: 'oc_silent',
    types: ['chat_update'], expiresAt: null, note: 'permanent chat',
    createdAt: EPOCH - 35 * DAY_MS, lastActivityAt: EPOCH - 35 * DAY_MS
  }, EPOCH - 35 * DAY_MS)

  const report = await runSubscriptionGc({ state, now: EPOCH, dryRun: false })
  assert.equal(report.expired.length, 0)
  assert.equal(report.retiredItemClosed.length, 0)
  assert.equal(report.retiredTargetGone.length, 0)
  assert.equal(report.purged.length, 0)
  assert.deepEqual(report.silent30d.map((item) => item.id).sort((a, b) => a - b), [silentDoc, silentChat])
  assert.equal(store.findByIdOrLegacy(silentDoc).status, 'active')
  assert.equal(store.findByIdOrLegacy(silentChat).status, 'active')
})

test('activity tracking updates last_activity_at on real deliveries but not on empty doc polls', (t) => {
  const { store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnActivity'), EPOCH)
  // Empty poll (delivered: false) updates last_checked_at only.
  store.updateDocState(id, { seenCommentIds: ['c1'] }, EPOCH + 5 * DAY_MS, { delivered: false })
  const afterEmpty = store.findByIdOrLegacy(id)
  assert.equal(afterEmpty.last_checked_at, EPOCH + 5 * DAY_MS)
  assert.equal(afterEmpty.last_delivered_at, null)
  assert.equal(afterEmpty.last_activity_at, EPOCH)

  // Real delivery (delivered: true) updates last_delivered_at and last_activity_at.
  store.updateDocState(id, { seenCommentIds: ['c1', 'c2'] }, EPOCH + 6 * DAY_MS, { delivered: true })
  const afterDelivered = store.findByIdOrLegacy(id)
  assert.equal(afterDelivered.last_delivered_at, EPOCH + 6 * DAY_MS)
  assert.equal(afterDelivered.last_activity_at, EPOCH + 6 * DAY_MS)
  assert.equal(store.auditLog({ subscriptionId: id, action: 'delivered' }).length, 1)
})

// ============================================================================
// 9. Check 6 Read-Only Contract, Atomic Snapshot & doctor --json
// ============================================================================

test('Check 6 subs --kind doc --status active --all-bots --json works read-only under runner lock with zero Orca/Lark calls', async (t) => {
  const { run, stateDir } = makeOpsFixture(t)
  await run([
    'sub', '--doc', 'https://feishu.cn/wiki/wikcnCheck6', '--doc-title', 'Check6 Doc',
    '--item', '55', '--note', 'active doc sub'
  ])
  await run(['sub', '--doc', 'https://feishu.cn/docx/doxcnPaused6'])
  await run(['sub-pause', '2'])
  await run(['wake', AUTO_A])
  await run(['sub', 'oc_chatExcluded'])

  // Hold the exclusive runner lock to prove Check 6 never acquires any write lock!
  const heldLock = lockRunner(stateDir)
  try {
    const res = await run(['subs', '--kind', 'doc', '--status', 'active', '--all-bots', '--json'], {
      orcaClient: () => { throw new Error('Check 6 MUST NOT call Orca') },
      larkClient: () => { throw new Error('Check 6 MUST NOT call Lark') }
    })
    assert.equal(res.code, 0)
    const payload = JSON.parse(res.text)
    assert.equal(payload.schemaVersion, 1)
    assert.equal(payload.source, 'message-hub')
    assert.equal(payload.subscriptions.length, 1)
    const [item] = payload.subscriptions
    assert.equal(item.kind, 'doc')
    assert.equal(item.status, 'active')
    assert.equal(item.active, true)
    assert.equal(item.botId, `bot:${BOT_A}`)
    assert.equal(item.botUuid, BOT_A)
    assert.equal(item.botName, 'bot-alpha')
    assert.equal(item.delivery.itemNumber, 55)
    assert.equal(item.target.wikiToken, 'wikcnCheck6')
    assert.equal(item.target.docToken, 'doxcnFromeck6')
    assert.equal(item.target.docTitle, 'Check6 Doc')
    assert.ok(typeof item.expiresAt === 'string')
  } finally {
    heldLock.close()
  }
})

test('subscriptions-snapshot.json refreshes atomically on every mutation and strictly excludes secrets/snapshots', async (t) => {
  const { run, stateDir } = makeOpsFixture(t)
  const snapshotPath = join(stateDir, SNAPSHOT_FILE)

  await run([
    'sub', '--doc', 'https://feishu.cn/docx/doxcnSnap01?secret=must_strip',
    '--doc-title', 'Snap Doc', '--extra-note', 'PRIVATE_EXTRA_NOTE_DO_NOT_LEAK'
  ])
  assert.equal(existsSync(snapshotPath), true)

  // Seed sensitive private doc snapshots in DB; they must NEVER appear in subscriptions-snapshot.json.
  const state = openState(stateDir, true, false)
  try {
    state.subscriptions.updateDocState(1, {
      seenCommentIds: ['SECRET_COMMENT_ID_999'],
      docSnapshot: { body: 'PRIVATE_DOC_BODY_CONTENT' },
      replyEditSnapshot: { r1: 'PRIVATE_REPLY_TEXT' },
      shareSnapshot: { users: ['PRIVATE_SHARE_USER'] },
      bodyRevisionState: { diff: 'PRIVATE_DIFF' },
      reactionSnapshot: { rx: 'PRIVATE_REACTION' },
      cellSnapshot: { A1: 'PRIVATE_CELL_VALUE' }
    }, Date.now())
  } finally {
    state.close()
  }

  await run(['sub-update', '1', '--touch'])
  const rawAfterUpdate = readFileSync(snapshotPath, 'utf8')
  const parsedAfterUpdate = JSON.parse(rawAfterUpdate)
  assert.equal(parsedAfterUpdate.schemaVersion, 1)
  assert.equal(parsedAfterUpdate.subscriptions.length, 1)
  for (const forbidden of [
    'PRIVATE_EXTRA_NOTE', 'PRIVATE_DOC_BODY', 'PRIVATE_REPLY_TEXT',
    'PRIVATE_SHARE_USER', 'PRIVATE_DIFF', 'PRIVATE_REACTION',
    'PRIVATE_CELL_VALUE', 'SECRET_COMMENT_ID', 'must_strip'
  ]) {
    assert.ok(!rawAfterUpdate.includes(forbidden), `snapshot leaked ${forbidden}`)
  }

  // Pause -> snapshot drops paused item from active snapshot.
  await run(['sub-pause', '1'])
  assert.equal(JSON.parse(readFileSync(snapshotPath, 'utf8')).subscriptions.length, 0)

  // Resume -> reappears.
  await run(['sub-resume', '1'])
  assert.equal(JSON.parse(readFileSync(snapshotPath, 'utf8')).subscriptions.length, 1)

  // Unsub -> disappears, no leftover .tmp files.
  await run(['unsub', '1'])
  assert.equal(JSON.parse(readFileSync(snapshotPath, 'utf8')).subscriptions.length, 0)
  assert.equal(readdirSync(stateDir).some((file) => file.endsWith('.tmp')), false)
})

test('doctor --json reports subscription health summary, expiring/silent warnings, doc_poll, and subscription_gc', async (t) => {
  const { run, stateDir } = makeOpsFixture(t)
  const now = Date.now()
  const state = openState(stateDir, true)
  try {
    state.subscriptions.register(BOT_A, 'bot-alpha', AUTO_A, CHAT_A, now)
    // Active doc expiring within 24h
    state.subscriptions.add(BOT_A, makeDocSpec('doxcnDocExp', {
      expiresAt: now + 24 * HOUR_MS, createdAt: now - DAY_MS, lastActivityAt: now - DAY_MS
    }), now)
    // Active permanent chat silent for 40d
    state.subscriptions.add(BOT_A, {
      kind: 'chat', target: 'oc_doc_silent', chatId: 'oc_doc_silent',
      types: ['chat_update'], expiresAt: null, note: 'permanent silent',
      createdAt: now - 40 * DAY_MS, lastActivityAt: now - 40 * DAY_MS
    }, now - 40 * DAY_MS)
    // Paused thread
    const pausedId = state.subscriptions.add(BOT_A, {
      kind: 'thread', target: 'omt_doc_paused', threadId: 'omt_doc_paused',
      types: ['thread_update'], expiresAt: now + 10 * DAY_MS, note: 'paused'
    }, now)
    state.subscriptions.pause(BOT_A, pausedId, now)
    // Recently retired via real GC (item closed + 3d grace) -> writes retired audit & updates lastSubscriptionGcAt
    const retId = state.subscriptions.add(BOT_A, makeDocSpec('doxcnRecentRet', {
      deliveryItem: 10, deliveryChat: null, createdAt: now - 10 * DAY_MS, lastActivityAt: now - 10 * DAY_MS
    }), now - 10 * DAY_MS)
    state.subscriptions._db.prepare('UPDATE subscriptions SET item_closed_since = ? WHERE id = ?')
      .run(now - 5 * DAY_MS, retId)
    await runSubscriptionGc({
      state,
      orca: { showItem: async () => ({ ok: true, status: 'done', closedAt: now - 5 * DAY_MS }) },
      now: now - 2 * DAY_MS,
      dryRun: false
    })
  } finally {
    state.close()
  }

  const res = await run(['doctor', '--json'])
  const report = JSON.parse(res.text)
  const byId = Object.fromEntries(report.checks.map((check) => [check.id, check]))

  assert.equal(byId.subscriptions.ok, true)
  assert.deepEqual(byId.subscriptions.byKind, { chat: 1, thread: 0, doc: 1 })
  assert.equal(byId.subscriptions.byStatus.active, 2)
  assert.equal(byId.subscriptions.byStatus.paused, 1)
  assert.equal(byId.subscriptions.byStatus.retired_item_closed, 1)
  assert.equal(byId.subscriptions.expiring48h, 1)
  assert.equal(byId.subscriptions.silent30d, 1)
  assert.equal(byId.subscriptions.recentRetired7d, 1)
  assert.ok(typeof byId.subscriptions.gcLastRunAt === 'string')

  assert.equal(byId.subscription_expiring.severity, 'warning')
  assert.equal(byId.subscription_expiring.count, 1)
  assert.equal(byId.subscription_silent.severity, 'warning')
  assert.equal(byId.subscription_silent.count, 1)
  assert.equal(byId.doc_poll.enabled, false)
  assert.equal(byId.subscription_gc.enabled, true)
  assert.equal(byId.subscription_gc.defaultTtlDays, 14)
})

test('Phase 2 doc_subscription_state CRUD contract persists all 6 snapshots and respects next_poll_at', (t) => {
  const { store } = makeStateFixture(t)
  const id = store.add(BOT_A, makeDocSpec('doxcnPhase2'), EPOCH)

  assert.equal(store.listDueDocSubscriptions(EPOCH).length, 1)
  store.updateDocState(id, {
    seenCommentIds: ['c_1'],
    seenReplyIds: ['r_1'],
    replyEditSnapshot: { r_1: 'hash1' },
    docSnapshot: { rev: 2 },
    shareSnapshot: { count: 3 },
    bodyRevisionState: { revId: 'rev_2' },
    reactionSnapshot: { c_1: ['THUMBSUP'] },
    cellSnapshot: { 'Sheet1!A1': '42' },
    nextPollAt: EPOCH + 10 * 60_000
  }, EPOCH + 1000, { delivered: false })

  // Not due before nextPollAt, due at/after nextPollAt.
  assert.equal(store.listDueDocSubscriptions(EPOCH + 5 * 60_000).length, 0)
  const due = store.listDueDocSubscriptions(EPOCH + 10 * 60_000)
  assert.equal(due.length, 1)
  assert.deepEqual(due[0].docState.seenCommentIds, ['c_1'])
  assert.deepEqual(due[0].docState.seenReplyIds, ['r_1'])
  assert.deepEqual(due[0].docState.replyEditSnapshot, { r_1: 'hash1' })
  assert.deepEqual(due[0].docState.docSnapshot, { rev: 2 })
  assert.deepEqual(due[0].docState.shareSnapshot, { count: 3 })
  assert.deepEqual(due[0].docState.bodyRevisionState, { revId: 'rev_2' })
  assert.deepEqual(due[0].docState.reactionSnapshot, { c_1: ['THUMBSUP'] })
  assert.deepEqual(due[0].docState.cellSnapshot, { 'Sheet1!A1': '42' })
})

test('MCP tools expose gc default dry_run=true, sub-show/update/pause/resume, and Check 6 subs JSON', async (t) => {
  const { options } = makeOpsFixture(t)
  const created = await callTool('sub', {
    doc: 'https://feishu.cn/docx/doxcnMcp01',
    doc_title: 'MCP Doc',
    exclude_ai: true,
    json: true
  }, options)
  assert.equal(created.isError, false, created.content[0].text)
  assert.equal(JSON.parse(created.content[0].text).target.docToken, 'doxcnMcp01')

  const listed = await callTool('subs', { kind: 'doc', status: 'active', all_bots: true, json: true }, {
    ...options,
    orcaClient: () => { throw new Error('must not call Orca') }
  })
  assert.equal(listed.isError, false, listed.content[0].text)
  assert.equal(JSON.parse(listed.content[0].text).subscriptions.length, 1)

  const gcDefault = await callTool('gc', {}, options)
  assert.equal(gcDefault.isError, false, gcDefault.content[0].text)
  assert.equal(JSON.parse(gcDefault.content[0].text).dryRun, true)
})

test('createSubscriptionOrca.showItem distinguishes open/done, permanent not_found, and transient failures fail-safely', async () => {
  const responses = [
    async () => ({ stdout: JSON.stringify({ ok: true, result: { item: { status: 'Done', closedAt: '2026-12-20T00:00:00Z' } } }) }),
    async () => ({ stdout: JSON.stringify({ ok: false, error: { code: 'item_not_found', message: 'Item does not exist' } }) }),
    async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
    async () => ({ stdout: 'not-valid-json' })
  ]
  let idx = 0
  const orca = createSubscriptionOrca({ entry: 'orca', signal: SIGNAL, invoke: async () => responses[idx++]() })

  const done = await orca.showItem(42)
  assert.deepEqual(done, { ok: true, status: 'done', closedAt: Date.parse('2026-12-20T00:00:00Z') })

  const missing = await orca.showItem(404)
  assert.equal(missing.ok, false)
  assert.equal(missing.permanentMissing, true)

  const timedOut = await orca.showItem(500)
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.permanentMissing, false)

  const malformed = await orca.showItem(501)
  assert.equal(malformed.ok, false)
  assert.equal(malformed.permanentMissing, false)
})
