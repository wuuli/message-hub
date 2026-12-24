import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { InputError } from './config.mjs'
import {
  DOC_TYPES, canonicalizeDocFilter, mergeDocFilter, sanitizeDocUrl
} from './sources/lark-cli/targets.mjs'

export const RECEIPT_WAIT_MS = 10 * 60_000
export const MAX_WAKES = 3
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000
export const EXPIRING_WARN_MS = 48 * HOUR_MS
export const DEFAULT_TTL_DAYS = 14
export const SNAPSHOT_FILE = 'subscriptions-snapshot.json'

export const SUBSCRIPTION_KINDS = ['chat', 'thread', 'doc']
export const DELIVERY_MODES = ['inbox_wake', 'direct_handoff']
export const NOTIFY_TYPES = ['handoff', 'question', 'status']
export const ACTIVE_STATUSES = ['active', 'paused']
export const RETIRED_STATUSES = [
  'expired',
  'retired_item_closed',
  'retired_target_gone',
  'retired_doc_inaccessible'
]
export const ALL_STATUSES = [...ACTIVE_STATUSES, ...RETIRED_STATUSES]
export const AUDIT_ACTIONS = [
  'created', 'updated', 'renewed', 'paused', 'resumed', 'unsubscribed',
  'delivered', 'delivery_failed', 'retired', 'purged', 'migrated'
]

const HISTORY_CHECK_MS = 15_000
const CLAIM_MS = 60_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

const SUBSCRIPTIONS_V2_COLUMNS = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  legacy_id TEXT,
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
  delivery_mode TEXT NOT NULL DEFAULT 'inbox_wake'
    CHECK (delivery_mode IN ('inbox_wake', 'direct_handoff')),
  delivery_on TEXT,
  delivery_chat TEXT,
  delivery_item INTEGER,
  notify_type TEXT NOT NULL DEFAULT 'handoff'
    CHECK (notify_type IN ('handoff', 'question', 'status')),
  extra_note TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN (
      'active',
      'paused',
      'expired',
      'retired_item_closed',
      'retired_target_gone',
      'retired_doc_inaccessible'
    )),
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
`

export const subscriptionSchema = `
  CREATE TABLE IF NOT EXISTS subscription_automations (
    bot_id TEXT PRIMARY KEY,
    bot TEXT NOT NULL,
    automation_id TEXT NOT NULL,
    chat_session_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscription_inbox (
    message_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS subscription_inbox_pending ON subscription_inbox (bot_id, delivered_at);
  CREATE TABLE IF NOT EXISTS subscription_wakes (
    bot_id TEXT PRIMARY KEY,
    due_at INTEGER NOT NULL,
    claim TEXT,
    wakes INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    run_id TEXT,
    receipt_due INTEGER,
    problem TEXT,
    problem_since INTEGER
  );
`

function normalizeLegacyId(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed.toUpperCase() : null
}

function ensureForeignKeysOffForRebuild(db) {
  const wasOn = Boolean(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys)
  if (!wasOn) return () => {}
  db.exec('PRAGMA foreign_keys = OFF')
  const stillOn = Boolean(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys)
  if (stillOn) {
    throw new Error('重建 subscriptions 表前必须在事务外关闭 PRAGMA foreign_keys。')
  }
  return () => {
    db.exec('PRAGMA foreign_keys = ON')
    const violations = db.prepare('PRAGMA foreign_key_check').all()
    if (violations.length > 0) throw new Error('重建 subscriptions 表后外键完整性检查失败。')
  }
}

export function migrateSubscriptionSchema(db) {
  const columns = db.prepare('PRAGMA table_info(subscriptions)').all().map(({ name }) => name)
  if (columns.length === 0) {
    db.exec(`CREATE TABLE subscriptions (${SUBSCRIPTIONS_V2_COLUMNS});`)
  } else if (!columns.includes('status')) {
    const restoreFk = ensureForeignKeysOffForRebuild(db)
    try {
      const oldSeq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'subscriptions'").get()?.seq ?? 0
      db.exec(`
        CREATE TABLE subscriptions_v2 (${SUBSCRIPTIONS_V2_COLUMNS});
        INSERT INTO subscriptions_v2 (
          id, legacy_id, bot_id, bot_name, kind, target, chat_id, thread_id, root_id,
          types, started_at, cursor, expires_at, note,
          delivery_mode, delivery_on, delivery_chat, delivery_item, notify_type, extra_note,
          status, created_at, updated_at, last_checked_at, last_delivered_at, last_activity_at,
          item_closed_since, consecutive_doc_errors, first_doc_error_at,
          consecutive_delivery_errors, first_delivery_error_at,
          last_error, last_error_kind, retired_at, retired_reason
        )
        SELECT
          s.id, NULL, s.bot_id,
          (SELECT a.bot FROM subscription_automations a WHERE a.bot_id = s.bot_id),
          s.kind, s.target, s.chat_id, s.thread_id, s.root_id,
          s.types, s.started_at, s.cursor, s.expires_at, s.note,
          'inbox_wake', NULL, NULL, NULL, 'handoff', NULL,
          'active', s.started_at, s.started_at, NULL, NULL, s.started_at,
          NULL, 0, NULL, 0, NULL, NULL, NULL, NULL, NULL
        FROM subscriptions s;
        DROP TABLE subscriptions;
        ALTER TABLE subscriptions_v2 RENAME TO subscriptions;
      `)
      const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM subscriptions').get()?.max_id ?? 0
      const nextSeq = Math.max(oldSeq, maxId)
      if (nextSeq > 0) {
        const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'subscriptions'").get()
        if (seqRow) {
          if (seqRow.seq < nextSeq) {
            db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'subscriptions'").run(nextSeq)
          }
        } else {
          db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('subscriptions', ?)").run(nextSeq)
        }
      }
    } finally {
      restoreFk()
    }
  } else {
    const tableSql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'subscriptions'").get()?.sql ?? ''
    if (tableSql && !tableSql.includes("'question'")) {
      const restoreFk = ensureForeignKeysOffForRebuild(db)
      try {
        const oldSeq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'subscriptions'").get()?.seq ?? 0
        db.exec(`
          CREATE TABLE subscriptions_v2 (${SUBSCRIPTIONS_V2_COLUMNS});
          INSERT INTO subscriptions_v2 (
            id, legacy_id, bot_id, bot_name, kind, target, chat_id, thread_id, root_id,
            types, started_at, cursor, expires_at, note,
            delivery_mode, delivery_on, delivery_chat, delivery_item, notify_type, extra_note,
            status, created_at, updated_at, last_checked_at, last_delivered_at, last_activity_at,
            item_closed_since, consecutive_doc_errors, first_doc_error_at,
            consecutive_delivery_errors, first_delivery_error_at,
            last_error, last_error_kind, retired_at, retired_reason
          )
          SELECT
            id, legacy_id, bot_id, bot_name, kind, target, chat_id, thread_id, root_id,
            types, started_at, cursor, expires_at, note,
            delivery_mode, delivery_on, delivery_chat, delivery_item, notify_type, extra_note,
            status, created_at, updated_at, last_checked_at, last_delivered_at, last_activity_at,
            item_closed_since, consecutive_doc_errors, first_doc_error_at,
            consecutive_delivery_errors, first_delivery_error_at,
            last_error, last_error_kind, retired_at, retired_reason
          FROM subscriptions;
          DROP TABLE subscriptions;
          ALTER TABLE subscriptions_v2 RENAME TO subscriptions;
        `)
        const maxId = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM subscriptions').get()?.max_id ?? 0
        const nextSeq = Math.max(oldSeq, maxId)
        if (nextSeq > 0) {
          const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'subscriptions'").get()
          if (seqRow) {
            if (seqRow.seq < nextSeq) {
              db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'subscriptions'").run(nextSeq)
            }
          } else {
            db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('subscriptions', ?)").run(nextSeq)
          }
        }
      } finally {
        restoreFk()
      }
    }
  }

  const wakeColumns = db.prepare('PRAGMA table_info(subscription_wakes)').all().map(({ name }) => name)
  if (wakeColumns.length > 0 && !wakeColumns.includes('problem_since')) {
    db.exec('ALTER TABLE subscription_wakes ADD COLUMN problem_since INTEGER;')
  }

  db.exec(`
    UPDATE OR IGNORE subscriptions
      SET delivery_chat = NULL
      WHERE delivery_item IS NOT NULL AND delivery_chat = 'home';

    UPDATE OR IGNORE subscriptions
      SET legacy_id = UPPER(TRIM(legacy_id))
      WHERE legacy_id IS NOT NULL AND legacy_id != UPPER(TRIM(legacy_id));
  `)

  const legacyIndexSql = db.prepare(
    "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = 'subscriptions_legacy_id_unique'"
  ).get()?.sql ?? ''
  if (legacyIndexSql && !/COLLATE\s+NOCASE/i.test(legacyIndexSql)) {
    db.exec('DROP INDEX subscriptions_legacy_id_unique;')
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_active_unique
      ON subscriptions (
        bot_id,
        kind,
        target,
        COALESCE(delivery_on, ''),
        COALESCE(delivery_chat, ''),
        COALESCE(delivery_item, -1)
      )
      WHERE status IN ('active', 'paused');

    CREATE UNIQUE INDEX IF NOT EXISTS subscriptions_legacy_id_unique
      ON subscriptions (legacy_id COLLATE NOCASE) WHERE legacy_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS subscriptions_status_kind ON subscriptions (status, kind);

    CREATE INDEX IF NOT EXISTS subscriptions_item_active ON subscriptions (delivery_item)
      WHERE status IN ('active', 'paused') AND delivery_item IS NOT NULL;

    CREATE TABLE IF NOT EXISTS doc_subscription_state (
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

    CREATE INDEX IF NOT EXISTS doc_sub_token ON doc_subscription_state (doc_token);
    CREATE INDEX IF NOT EXISTS doc_sub_wiki ON doc_subscription_state (wiki_token) WHERE wiki_token IS NOT NULL;

    CREATE TABLE IF NOT EXISTS subscription_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at_ms INTEGER NOT NULL,
      subscription_id INTEGER,
      legacy_id TEXT,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN (
        'created', 'updated', 'renewed', 'paused', 'resumed', 'unsubscribed',
        'delivered', 'delivery_failed', 'retired', 'purged', 'migrated'
      )),
      actor TEXT NOT NULL,
      detail_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS sub_audit_at ON subscription_audit_log (at_ms);
    CREATE INDEX IF NOT EXISTS sub_audit_sub ON subscription_audit_log (subscription_id, at_ms);
  `)
}

export function defaultExpiresAt(now = Date.now(), ttlDays = DEFAULT_TTL_DAYS) {
  const shifted = new Date(now + ttlDays * DAY_MS + 8 * HOUR_MS)
  const date = shifted.toISOString().slice(0, 10)
  return Date.parse(`${date}T23:59:59+08:00`)
}

export function effectiveStatus(row, now = Date.now()) {
  const status = row.status ?? 'active'
  if (ACTIVE_STATUSES.includes(status) && row.expires_at != null && row.expires_at <= now) {
    return 'expired'
  }
  return status
}

export function sanitizeText(value, maxLength = 200) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, maxLength)
}

export function sanitizeErrorText(error, maxLength = 300) {
  const raw = typeof error === 'string' ? error : error?.message ?? String(error ?? '')
  return raw
    .replace(/\S*:\/\/\S+/g, '[链接已隐藏]')
    .replace(/\b(?:Bearer|token|secret|cookie)\s*[=:]\s*\S+/gi, '[凭据已隐藏]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .slice(0, maxLength)
}

function parseJsonSafe(raw, fallback = null) {
  if (raw == null) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function formatSchemaV1Item(row, now = Date.now(), { silentWarnDays = 30 } = {}) {
  const status = effectiveStatus(row, now)
  const active = status === 'active'
  const createdAt = row.created_at ?? row.started_at
  const lastActivityAt = row.last_activity_at ?? createdAt
  const silentDays = Math.max(0, Math.floor((now - lastActivityAt) / DAY_MS))
  const silent30d = active && (now - lastActivityAt) >= silentWarnDays * DAY_MS
  const expiring48h = active && row.expires_at != null && row.expires_at > now && (row.expires_at - now) <= EXPIRING_WARN_MS
  const target = row.kind === 'doc'
    ? {
        docToken: row.doc_token ?? row.target,
        docType: row.doc_type ?? 'docx',
        wikiToken: row.wiki_token ?? null,
        docUrl: sanitizeDocUrl(row.doc_url ?? ''),
        docTitle: sanitizeText(row.doc_title ?? row.target, 200)
      }
    : row.kind === 'thread'
      ? { chatId: row.chat_id ?? null, threadId: row.thread_id ?? null, rootId: row.root_id ?? null }
      : { chatId: row.chat_id ?? row.target }

  return {
    id: row.id,
    legacyId: row.legacy_id ?? null,
    kind: row.kind,
    status,
    active,
    botId: `bot:${row.bot_id}`,
    botUuid: row.bot_id,
    botName: row.bot_name ?? row.bot ?? null,
    delivery: {
      mode: row.delivery_mode ?? 'inbox_wake',
      on: row.delivery_on ?? null,
      chat: row.delivery_chat ?? null,
      itemNumber: row.delivery_item ?? null,
      notifyType: row.notify_type ?? 'handoff'
    },
    target,
    expiresAt: row.expires_at != null ? new Date(row.expires_at).toISOString() : null,
    permanent: row.expires_at == null,
    createdAt: new Date(createdAt).toISOString(),
    lastDeliveredAt: row.last_delivered_at != null ? new Date(row.last_delivered_at).toISOString() : null,
    lastActivityAt: new Date(lastActivityAt).toISOString(),
    silentDays,
    silent30d,
    expiring48h,
    retiredAt: row.retired_at != null ? new Date(row.retired_at).toISOString() : null,
    retiredReason: row.retired_reason ?? null
  }
}

export function writeSnapshotFile(directory, payload) {
  if (!directory) return
  mkdirSync(directory, { recursive: true })
  const target = join(directory, SNAPSHOT_FILE)
  const temp = join(dirname(target), `${SNAPSHOT_FILE}.${randomUUID()}.tmp`)
  const body = `${JSON.stringify(payload, null, 2)}\n`
  try {
    writeFileSync(temp, body, { flag: 'wx', mode: 0o600, flush: true })
    for (let attempt = 1; ; attempt += 1) {
      try {
        renameSync(temp, target)
        return
      } catch (error) {
        const retryable = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
        if (!retryable || attempt >= 10) throw error
        Atomics.wait(SLEEP_BUFFER, 0, 0, 10 * attempt)
      }
    }
  } finally {
    try { unlinkSync(temp) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

function validateRouting({ kind, deliveryMode, deliveryOn, deliveryChat, deliveryItem, notifyType }) {
  if (!SUBSCRIPTION_KINDS.includes(kind)) throw new InputError(`不支持的订阅类型：${kind}。`)
  if (!DELIVERY_MODES.includes(deliveryMode)) throw new InputError(`不支持的投递模式：${deliveryMode}。`)
  if (!NOTIFY_TYPES.includes(notifyType)) throw new InputError(`不支持的通知类型：${notifyType}。`)
  if (deliveryItem != null) {
    if (!Number.isSafeInteger(deliveryItem) || deliveryItem < 1) {
      throw new InputError('关联事项编号必须为正整数。')
    }
    if (deliveryOn != null || (deliveryChat != null && deliveryChat !== 'home')) {
      throw new InputError('绑定 --item 时不可同时指定 --on 或非 home 的 --chat。')
    }
  }
}

function isUniqueConstraintError(error) {
  return error?.errcode === 2067 || error?.errcode === 19 ||
    /UNIQUE constraint failed/i.test(String(error?.message ?? ''))
}

export function matchingSubscription(event, subscriptions) {
  const time = Date.parse(event.time)
  const topic = ({ kind, chat_id, thread_id, root_id }) => kind === 'thread' &&
    (!chat_id || chat_id === event.chat_id) && root_id !== event.message_id &&
    ((thread_id && thread_id === event.thread_id) ||
      (root_id && root_id === event.root_id))
  const update = event.type === 'thread_update' || event.type === 'chat_update'
  const inThread = event.type === 'thread_update' || Boolean(event.thread_id || event.root_id)
  return subscriptions.find((row) => time >= row.started_at && topic(row) &&
    row.types.includes(update ? 'thread_update' : event.type)) ??
    subscriptions.find((row) => time >= row.started_at && row.kind === 'chat' && row.target === event.chat_id &&
      (update ? row.types.includes('chat_update') || (inThread && row.types.includes('thread_update')) :
        row.types.includes(event.type)))
}

export function createSubscriptionStore(db, transaction, supported, { directory = null, writable = false } = {}) {
  const write = (work) => transaction(db, work)
  const subCols = supported ? db.prepare('PRAGMA table_info(subscriptions)').all().map(({ name }) => name) : []
  const v2 = subCols.includes('status')
  const hasDocTable = supported && Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'doc_subscription_state'").get())
  const hasAuditTable = supported && Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'subscription_audit_log'").get())
  const wakeCols = supported ? db.prepare('PRAGMA table_info(subscription_wakes)').all().map(({ name }) => name) : []
  const hasProblemSince = wakeCols.includes('problem_since')

  const hydrate = (row) => {
    if (!row) return null
    return {
      ...row,
      bot: row.bot ?? row.bot_name ?? row.bot_id,
      bot_name: row.bot_name ?? row.bot ?? null,
      status: row.status ?? 'active',
      delivery_mode: row.delivery_mode ?? 'inbox_wake',
      notify_type: row.notify_type ?? 'handoff',
      created_at: row.created_at ?? row.started_at,
      updated_at: row.updated_at ?? row.started_at,
      last_activity_at: row.last_activity_at ?? row.started_at,
      types: parseJsonSafe(row.types, [])
    }
  }

  function writeAudit(entry) {
    if (!hasAuditTable) return
    db.prepare(`
      INSERT INTO subscription_audit_log (
        at_ms, subscription_id, legacy_id, bot_id, kind, target, action, actor, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.atMs,
      entry.subscriptionId ?? null,
      entry.legacyId ?? null,
      entry.botId,
      entry.kind,
      entry.target,
      entry.action,
      entry.actor ?? 'cli',
      JSON.stringify(entry.detail ?? {})
    )
  }

  function selectAllRaw() {
    if (!supported) return []
    if (v2 && hasDocTable) {
      return db.prepare(`
        SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot,
          d.doc_token, d.doc_type, d.wiki_token, d.doc_url, d.doc_title, d.sheet_id,
          d.filter_json, d.include_fields_json, d.next_poll_at
        FROM subscriptions s
        LEFT JOIN subscription_automations a USING (bot_id)
        LEFT JOIN doc_subscription_state d ON d.subscription_id = s.id
        ORDER BY s.id
      `).all().map(hydrate)
    }
    return db.prepare(`
      SELECT s.*, a.bot
      FROM subscriptions s
      LEFT JOIN subscription_automations a USING (bot_id)
      ORDER BY s.id
    `).all().map(hydrate)
  }

  function query({ now = Date.now(), botId = null, kind = null, status = 'active', docToken = null, itemNumber = null } = {}) {
    if (!supported) return []
    const rows = selectAllRaw()
    return rows.filter((row) => {
      if (botId != null && row.bot_id !== botId) return false
      if (kind != null && row.kind !== kind) return false
      if (itemNumber != null && row.delivery_item !== itemNumber) return false
      if (docToken != null) {
        const matched = row.kind === 'doc' &&
          (row.doc_token === docToken || row.wiki_token === docToken || row.target === docToken)
        if (!matched) return false
      }
      const eff = effectiveStatus(row, now)
      if (status === 'all') return true
      if (status === 'retired') return RETIRED_STATUSES.includes(eff)
      return eff === status
    })
  }

  function snapshotPayload(now = Date.now(), options = {}) {
    const { silentWarnDays = 30, ...filter } = options
    const rows = query({ now, status: 'active', ...filter })
    return {
      schemaVersion: 1,
      source: 'message-hub',
      generatedAt: new Date(now).toISOString(),
      subscriptions: rows.map((row) => formatSchemaV1Item(row, now, { silentWarnDays }))
    }
  }

  function writeSnapshot(now = Date.now(), { silentWarnDays = 30 } = {}) {
    if (!writable || !directory || !supported) return false
    writeSnapshotFile(directory, snapshotPayload(now, { status: 'active', silentWarnDays }))
    return true
  }

  function softExpireInTx(now, actor = 'daemon') {
    if (!v2) {
      return db.prepare('DELETE FROM subscriptions WHERE expires_at <= ?').run(now).changes
    }
    const due = db.prepare(`
      SELECT id, legacy_id, bot_id, kind, target FROM subscriptions
      WHERE status IN ('active', 'paused') AND expires_at IS NOT NULL AND expires_at <= ?
    `).all(now)
    if (!due.length) return 0
    const expire = db.prepare(`
      UPDATE subscriptions
      SET status = 'expired', updated_at = ?, retired_at = ?, retired_reason = 'ttl_expired'
      WHERE id = ?
    `)
    for (const row of due) {
      expire.run(now, now, row.id)
      writeAudit({
        atMs: now,
        subscriptionId: row.id,
        legacyId: row.legacy_id,
        botId: row.bot_id,
        kind: row.kind,
        target: row.target,
        action: 'retired',
        actor,
        detail: { status: 'expired', retiredReason: 'ttl_expired' }
      })
    }
    return due.length
  }

  const prune = (now, actor = 'daemon') => {
    const changes = write(() => softExpireInTx(now, actor))
    if (changes > 0) writeSnapshot(now)
    return { changes }
  }

  const registered = (botId) => db.prepare('SELECT * FROM subscription_automations WHERE bot_id = ?').get(botId)
  const pending = (botId) => db.prepare(`
    SELECT payload FROM subscription_inbox WHERE bot_id = ? AND delivered_at IS NULL ORDER BY rowid
  `).all(botId)

  // IM-compatible active chat/thread subscription list used by bridge polling, admission and channels.
  const list = (now, botId = null) => {
    if (!supported) return []
    if (!v2) {
      return db.prepare(`
        SELECT s.*, a.bot FROM subscriptions s JOIN subscription_automations a USING (bot_id)
          WHERE (s.expires_at IS NULL OR s.expires_at > ?) AND (? IS NULL OR s.bot_id = ?) ORDER BY s.id
      `).all(now, botId, botId).map((row) => ({ ...row, types: JSON.parse(row.types) }))
    }
    return db.prepare(`
      SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot
      FROM subscriptions s
      JOIN subscription_automations a USING (bot_id)
      WHERE s.kind IN ('chat', 'thread')
        AND s.status = 'active'
        AND (s.expires_at IS NULL OR s.expires_at > ?)
        AND (? IS NULL OR s.bot_id = ?)
      ORDER BY s.id
    `).all(now, botId, botId).map(hydrate)
  }

  function findRawBySelector(idOrLegacy, botId = null) {
    if (!supported || idOrLegacy == null) return null
    const raw = String(idOrLegacy).trim()
    const isNumeric = /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw))
    const joinSql = v2 && hasDocTable
      ? `SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot,
           d.doc_token, d.doc_type, d.wiki_token, d.doc_url, d.doc_title, d.sheet_id,
           d.filter_json, d.include_fields_json, d.next_poll_at
         FROM subscriptions s
         LEFT JOIN subscription_automations a USING (bot_id)
         LEFT JOIN doc_subscription_state d ON d.subscription_id = s.id`
      : `SELECT s.*, a.bot FROM subscriptions s LEFT JOIN subscription_automations a USING (bot_id)`
    let row = null
    if (isNumeric) {
      row = botId != null
        ? db.prepare(`${joinSql} WHERE s.id = ? AND s.bot_id = ?`).get(Number(raw), botId)
        : db.prepare(`${joinSql} WHERE s.id = ?`).get(Number(raw))
    } else if (v2) {
      row = botId != null
        ? db.prepare(`${joinSql} WHERE UPPER(s.legacy_id) = UPPER(?) AND s.bot_id = ?`).get(raw, botId)
        : db.prepare(`${joinSql} WHERE UPPER(s.legacy_id) = UPPER(?)`).get(raw)
    }
    return hydrate(row)
  }

  function upsertDocStateInTx(subscriptionId, doc, { preserveExisting = false } = {}) {
    if (!hasDocTable || !doc) return
    if (!DOC_TYPES.includes(doc.docType)) {
      throw new InputError(`不支持的底层文档类型：${doc.docType}。`)
    }
    const existing = preserveExisting
      ? db.prepare('SELECT * FROM doc_subscription_state WHERE subscription_id = ?').get(subscriptionId)
      : null
    if (existing) {
      const mergedFilter = doc.filter !== undefined
        ? JSON.stringify(doc.replaceFilter
            ? canonicalizeDocFilter(doc.filter)
            : mergeDocFilter(parseJsonSafe(existing.filter_json, {}), doc.filter))
        : existing.filter_json
      const includeFieldsJson = doc.includeFields !== undefined
        ? (doc.includeFields == null ? null : JSON.stringify(doc.includeFields))
        : existing.include_fields_json
      db.prepare(`
        UPDATE doc_subscription_state SET
          doc_token = ?, doc_type = ?, wiki_token = COALESCE(?, wiki_token),
          doc_url = ?, doc_title = ?, sheet_id = COALESCE(?, sheet_id),
          filter_json = ?, include_fields_json = ?
        WHERE subscription_id = ?
      `).run(
        doc.docToken ?? existing.doc_token,
        doc.docType ?? existing.doc_type,
        doc.wikiToken ?? null,
        doc.docUrl ?? existing.doc_url,
        doc.docTitle ?? existing.doc_title,
        doc.sheetId ?? null,
        mergedFilter,
        includeFieldsJson,
        subscriptionId
      )
      return
    }
    db.prepare(`
      INSERT OR REPLACE INTO doc_subscription_state (
        subscription_id, doc_token, doc_type, wiki_token, doc_url, doc_title, sheet_id,
        filter_json, include_fields_json, seen_comment_ids_json, seen_reply_ids_json,
        reply_edit_snapshot_json, doc_snapshot_json, share_snapshot_json,
        body_revision_state_json, reaction_snapshot_json, cell_snapshot_json, next_poll_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      subscriptionId,
      doc.docToken,
      doc.docType,
      doc.wikiToken ?? null,
      doc.docUrl ?? '',
      doc.docTitle ?? doc.docToken,
      doc.sheetId ?? null,
      JSON.stringify(canonicalizeDocFilter(doc.filter)),
      doc.includeFields == null ? null : JSON.stringify(doc.includeFields),
      JSON.stringify(doc.seenCommentIds ?? []),
      JSON.stringify(doc.seenReplyIds ?? []),
      doc.replyEditSnapshot == null ? null : JSON.stringify(doc.replyEditSnapshot),
      doc.docSnapshot == null ? null : JSON.stringify(doc.docSnapshot),
      doc.shareSnapshot == null ? null : JSON.stringify(doc.shareSnapshot),
      doc.bodyRevisionState == null ? null : JSON.stringify(doc.bodyRevisionState),
      doc.reactionSnapshot == null ? null : JSON.stringify(doc.reactionSnapshot),
      doc.cellSnapshot == null ? null : JSON.stringify(doc.cellSnapshot),
      doc.nextPollAt ?? 0
    )
  }

  const retry = (failures) => Math.min(15 * 60_000, 15_000 * 2 ** Math.min(failures, 6))

  return {
    v2,
    list,
    query,
    prune,
    registered,
    findByIdOrLegacy: findRawBySelector,
    snapshotPayload,
    writeSnapshot,
    register(botId, bot, automationId, sessionId, now) {
      write(() => {
        const previous = registered(botId)
        db.prepare(`
          INSERT INTO subscription_automations VALUES (?, ?, ?, ?)
          ON CONFLICT (bot_id) DO UPDATE SET bot = excluded.bot, automation_id = excluded.automation_id,
            chat_session_id = excluded.chat_session_id
        `).run(botId, bot, automationId, sessionId)
        if (v2) {
          db.prepare('UPDATE subscriptions SET bot_name = ? WHERE bot_id = ? AND (bot_name IS NULL OR bot_name = \'\')')
            .run(bot, botId)
        }
        const changed = previous?.automation_id !== automationId || previous?.chat_session_id !== sessionId
        if (hasProblemSince) {
          db.prepare(`
            UPDATE subscription_wakes SET due_at = ?, claim = NULL, wakes = 0, failures = 0,
              run_id = NULL, receipt_due = NULL, problem = NULL, problem_since = NULL
            WHERE bot_id = ? AND (? OR problem IS NOT NULL)
          `).run(now, botId, Number(changed))
        } else {
          db.prepare(`
            UPDATE subscription_wakes SET due_at = ?, claim = NULL, wakes = 0, failures = 0,
              run_id = NULL, receipt_due = NULL, problem = NULL WHERE bot_id = ? AND (? OR problem IS NOT NULL)
          `).run(now, botId, Number(changed))
        }
      })
    },
    add(botId, spec, now, { actor = 'cli', skipSnapshot = false } = {}) {
      const {
        kind, target, chatId = null, threadId = null, rootId = null,
        types, expiresAt = null, note = '',
        botName = null, legacyId = null,
        deliveryMode = kind === 'doc' ? 'direct_handoff' : 'inbox_wake',
        deliveryOn = null,
        deliveryChat = kind === 'doc' && spec.deliveryItem == null && spec.deliveryChat === undefined ? 'home' : (spec.deliveryChat ?? null),
        deliveryItem = null,
        notifyType = 'handoff',
        extraNote = null,
        status = 'active',
        createdAt = now,
        updatedAt = now,
        lastCheckedAt = null,
        lastDeliveredAt = null,
        lastActivityAt = Math.max(createdAt, lastDeliveredAt ?? 0),
        retiredAt = null,
        retiredReason = null,
        doc = null
      } = spec

      validateRouting({ kind, deliveryMode, deliveryOn, deliveryChat, deliveryItem, notifyType })
      if (kind === 'doc' && !doc) throw new InputError('文档订阅缺少文档元数据。')
      const normalizedLegacyId = normalizeLegacyId(legacyId)
      const resolvedChat = deliveryItem != null ? null : deliveryChat

      const id = write(() => {
        softExpireInTx(now, actor)
        const resolvedBotName = botName ?? registered(botId)?.bot ?? null
        const existing = ACTIVE_STATUSES.includes(status)
          ? db.prepare(`
              SELECT id, started_at, created_at, expires_at FROM subscriptions
              WHERE bot_id = ? AND kind = ? AND target = ?
                AND COALESCE(delivery_on, '') = COALESCE(?, '')
                AND COALESCE(delivery_chat, '') = COALESCE(?, '')
                AND COALESCE(delivery_item, -1) = COALESCE(?, -1)
                AND status IN ('active', 'paused')
            `).get(botId, kind, target, deliveryOn, resolvedChat, deliveryItem)
          : null

        if (existing) {
          db.prepare(`
            UPDATE subscriptions SET
              bot_name = COALESCE(?, bot_name),
              legacy_id = COALESCE(?, legacy_id),
              types = ?,
              expires_at = ?,
              note = ?,
              notify_type = ?,
              extra_note = ?,
              status = 'active',
              updated_at = ?,
              last_activity_at = MAX(last_activity_at, ?),
              retired_at = NULL,
              retired_reason = NULL
            WHERE id = ?
          `).run(
            resolvedBotName, normalizedLegacyId, JSON.stringify(types), expiresAt, note,
            notifyType, extraNote, now, now, existing.id
          )
          if (kind === 'doc') upsertDocStateInTx(existing.id, doc, { preserveExisting: true })
          writeAudit({
            atMs: now,
            subscriptionId: existing.id,
            legacyId: normalizedLegacyId,
            botId,
            kind,
            target,
            action: existing.expires_at !== expiresAt ? 'renewed' : 'updated',
            actor,
            detail: { expiresAt: expiresAt == null ? null : new Date(expiresAt).toISOString() }
          })
          return existing.id
        }

        let insertedId
        try {
          insertedId = db.prepare(`
            INSERT INTO subscriptions (
              legacy_id, bot_id, bot_name, kind, target, chat_id, thread_id, root_id,
              types, started_at, cursor, expires_at, note,
              delivery_mode, delivery_on, delivery_chat, delivery_item, notify_type, extra_note,
              status, created_at, updated_at, last_checked_at, last_delivered_at, last_activity_at,
              retired_at, retired_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
          `).get(
            normalizedLegacyId, botId, resolvedBotName, kind, target, chatId, threadId, rootId,
            JSON.stringify(types), createdAt, createdAt, expiresAt, note,
            deliveryMode, deliveryOn, resolvedChat, deliveryItem, notifyType, extraNote,
            status, createdAt, updatedAt, lastCheckedAt, lastDeliveredAt, lastActivityAt,
            retiredAt, retiredReason
          ).id
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new InputError('已存在相同目标或编号的有效订阅。')
          }
          throw error
        }
        if (kind === 'doc') upsertDocStateInTx(insertedId, doc, { preserveExisting: false })
        writeAudit({
          atMs: now,
          subscriptionId: insertedId,
          legacyId: normalizedLegacyId,
          botId,
          kind,
          target,
          action: actor === 'import' ? 'migrated' : 'created',
          actor,
          detail: {
            deliveryMode,
            deliveryItem,
            permanent: expiresAt == null,
            expiresAt: expiresAt == null ? null : new Date(expiresAt).toISOString()
          }
        })
        return insertedId
      })
      if (!skipSnapshot) writeSnapshot(now)
      return id
    },
    update(botId, idOrLegacy, patch, now, { actor = 'cli', skipSnapshot = false } = {}) {
      const updated = write(() => {
        softExpireInTx(now, actor)
        const current = findRawBySelector(idOrLegacy, botId)
        if (!current) throw new InputError('未找到该 bot 的对应订阅。')
        const nextNote = patch.note !== undefined ? patch.note : current.note
        const nextExpiresAt = patch.hasExpiresAt ? patch.expiresAt : current.expires_at
        if ((patch.hasExpiresAt || patch.note !== undefined) && nextExpiresAt === null && !String(nextNote ?? '').trim()) {
          throw new InputError('使用 --until none 长期订阅时必须通过 --note 说明原因。')
        }
        if (patch.hasExpiresAt && nextExpiresAt !== null && nextExpiresAt <= now) {
          throw new InputError('订阅到期时间必须晚于当前时间。')
        }
        const nextOn = patch.clearOn ? null : (patch.deliveryOn !== undefined ? patch.deliveryOn : current.delivery_on)
        const nextItem = patch.clearItem ? null : (patch.deliveryItem !== undefined ? patch.deliveryItem : current.delivery_item)
        let nextChat = patch.deliveryChat !== undefined ? patch.deliveryChat : current.delivery_chat
        if (patch.deliveryItem !== undefined && patch.deliveryChat === undefined && nextChat !== 'home') {
          nextChat = null
        }
        const nextNotifyType = patch.notifyType !== undefined ? patch.notifyType : current.notify_type
        const nextExtraNote = patch.extraNote !== undefined ? patch.extraNote : current.extra_note
        const nextTypes = patch.types !== undefined ? patch.types : current.types
        validateRouting({
          kind: current.kind,
          deliveryMode: current.delivery_mode,
          deliveryOn: nextOn,
          deliveryChat: nextChat,
          deliveryItem: nextItem,
          notifyType: nextNotifyType
        })
        if (nextItem != null) {
          nextChat = null
        } else if (patch.clearItem && patch.deliveryChat === undefined &&
            current.delivery_mode === 'direct_handoff' && nextChat == null) {
          nextChat = 'home'
        }

        const itemChanged = nextItem !== current.delivery_item
        const targetChanged = itemChanged || nextOn !== current.delivery_on || nextChat !== current.delivery_chat
        const touched = Boolean(patch.touch || patch.hasExpiresAt)

        try {
          db.prepare(`
            UPDATE subscriptions SET
              types = ?,
              expires_at = ?,
              note = ?,
              delivery_on = ?,
              delivery_chat = ?,
              delivery_item = ?,
              notify_type = ?,
              extra_note = ?,
              updated_at = ?,
              last_activity_at = CASE WHEN ? THEN MAX(last_activity_at, ?) ELSE last_activity_at END,
              item_closed_since = CASE WHEN ? THEN NULL ELSE item_closed_since END,
              consecutive_delivery_errors = CASE WHEN ? THEN 0 ELSE consecutive_delivery_errors END,
              first_delivery_error_at = CASE WHEN ? THEN NULL ELSE first_delivery_error_at END
            WHERE id = ?
          `).run(
            JSON.stringify(nextTypes), nextExpiresAt, nextNote,
            nextOn, nextChat, nextItem, nextNotifyType, nextExtraNote,
            now, Number(touched), now, Number(itemChanged), Number(targetChanged), Number(targetChanged),
            current.id
          )
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new InputError('更新后的投递目标与已有有效订阅冲突。')
          }
          throw error
        }

        let effectiveFilterPatch = patch.filterPatch
        let replaceFilter = false
        if (current.kind === 'doc' && patch.note !== undefined) {
          const existingFilter = parseJsonSafe(current.filter_json, {})
          if (Object.hasOwn(existingFilter, 'note') ||
              (effectiveFilterPatch && Object.hasOwn(effectiveFilterPatch, 'note'))) {
            effectiveFilterPatch = mergeDocFilter(existingFilter, effectiveFilterPatch ?? {})
            if (String(nextNote ?? '').trim()) effectiveFilterPatch.note = nextNote
            else delete effectiveFilterPatch.note
            replaceFilter = true
          }
        }

        if (current.kind === 'doc' && (patch.docTitle !== undefined || patch.sheetId !== undefined ||
            effectiveFilterPatch !== undefined || patch.includeFields !== undefined)) {
          upsertDocStateInTx(current.id, {
            docToken: current.doc_token ?? current.target,
            docType: current.doc_type ?? 'docx',
            wikiToken: current.wiki_token ?? null,
            docUrl: current.doc_url ?? '',
            docTitle: patch.docTitle ?? current.doc_title ?? current.target,
            sheetId: patch.sheetId ?? current.sheet_id ?? null,
            filter: effectiveFilterPatch,
            replaceFilter,
            includeFields: patch.includeFields
          }, { preserveExisting: true })
        }

        writeAudit({
          atMs: now,
          subscriptionId: current.id,
          legacyId: current.legacy_id,
          botId: current.bot_id,
          kind: current.kind,
          target: current.target,
          action: touched ? 'renewed' : 'updated',
          actor,
          detail: {
            touched,
            expiresAt: nextExpiresAt == null ? null : new Date(nextExpiresAt).toISOString(),
            deliveryItem: nextItem
          }
        })
        return findRawBySelector(current.id)
      })
      if (!skipSnapshot) writeSnapshot(now)
      return updated
    },
    pause(botId, idOrLegacy, now, { actor = 'cli', skipSnapshot = false } = {}) {
      const result = write(() => {
        softExpireInTx(now, actor)
        const current = findRawBySelector(idOrLegacy, botId)
        if (!current) throw new InputError('未找到该 bot 的对应订阅。')
        if (current.status === 'paused') return { changed: false, subscription: current }
        if (current.status !== 'active') {
          throw new InputError(`订阅 #${current.id} 当前状态为 ${current.status}，无法暂停。`)
        }
        db.prepare("UPDATE subscriptions SET status = 'paused', updated_at = ? WHERE id = ?").run(now, current.id)
        writeAudit({
          atMs: now,
          subscriptionId: current.id,
          legacyId: current.legacy_id,
          botId: current.bot_id,
          kind: current.kind,
          target: current.target,
          action: 'paused',
          actor,
          detail: {}
        })
        return { changed: true, subscription: findRawBySelector(current.id) }
      })
      if (result.changed && !skipSnapshot) writeSnapshot(now)
      return result
    },
    resume(botId, idOrLegacy, { expiresAt, hasExpiresAt = false, note, clearItem = false } = {}, now, { actor = 'cli', skipSnapshot = false } = {}) {
      const result = write(() => {
        softExpireInTx(now, actor)
        const current = findRawBySelector(idOrLegacy, botId)
        if (!current) throw new InputError('未找到该 bot 的对应订阅。')
        const nextNote = note !== undefined ? note : current.note
        const nextExpiresAt = hasExpiresAt ? expiresAt : current.expires_at
        if ((hasExpiresAt || note !== undefined) && nextExpiresAt === null && !String(nextNote ?? '').trim()) {
          throw new InputError('使用 --until none 长期订阅时必须通过 --note 说明原因。')
        }
        if (nextExpiresAt != null && nextExpiresAt <= now) {
          throw new InputError('恢复已到期订阅时请通过 --until 指定新的到期时间（或 --until none --note <原因>）。')
        }
        const nextItem = clearItem ? null : current.delivery_item
        const nextChat = clearItem && current.delivery_mode === 'direct_handoff' && current.delivery_chat == null
          ? 'home'
          : (nextItem != null ? null : current.delivery_chat)
        try {
          db.prepare(`
            UPDATE subscriptions SET
              status = 'active',
              expires_at = ?,
              note = ?,
              delivery_item = ?,
              delivery_chat = ?,
              updated_at = ?,
              last_activity_at = MAX(last_activity_at, ?),
              item_closed_since = NULL,
              consecutive_doc_errors = 0,
              first_doc_error_at = NULL,
              consecutive_delivery_errors = 0,
              first_delivery_error_at = NULL,
              last_error = NULL,
              last_error_kind = NULL,
              retired_at = NULL,
              retired_reason = NULL
            WHERE id = ?
          `).run(nextExpiresAt, nextNote, nextItem, nextChat, now, now, current.id)
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new InputError('该目标已存在有效订阅，无法重复恢复。')
          }
          throw error
        }
        if (current.kind === 'doc' && hasDocTable) {
          db.prepare('UPDATE doc_subscription_state SET next_poll_at = 0 WHERE subscription_id = ?').run(current.id)
        }
        writeAudit({
          atMs: now,
          subscriptionId: current.id,
          legacyId: current.legacy_id,
          botId: current.bot_id,
          kind: current.kind,
          target: current.target,
          action: 'resumed',
          actor,
          detail: {
            previousStatus: current.status,
            expiresAt: nextExpiresAt == null ? null : new Date(nextExpiresAt).toISOString()
          }
        })
        return { changed: true, subscription: findRawBySelector(current.id) }
      })
      if (!skipSnapshot) writeSnapshot(now)
      return result
    },
    remove(botId, idOrLegacy, now, { actor = 'cli', skipSnapshot = false } = {}) {
      const changes = write(() => {
        softExpireInTx(now, actor)
        const current = findRawBySelector(idOrLegacy, botId)
        if (!current || !ACTIVE_STATUSES.includes(current.status)) return 0
        if (!v2) {
          return db.prepare('DELETE FROM subscriptions WHERE bot_id = ? AND id = ?').run(botId, current.id).changes
        }
        const changed = db.prepare(`
          UPDATE subscriptions
          SET status = 'expired', updated_at = ?, retired_at = ?, retired_reason = 'unsubscribed'
          WHERE id = ? AND status IN ('active', 'paused')
        `).run(now, now, current.id).changes
        if (changed) {
          writeAudit({
            atMs: now,
            subscriptionId: current.id,
            legacyId: current.legacy_id,
            botId: current.bot_id,
            kind: current.kind,
            target: current.target,
            action: 'unsubscribed',
            actor,
            detail: { retiredReason: 'unsubscribed' }
          })
        }
        return changed
      })
      if (changes > 0 && !skipSnapshot) writeSnapshot(now)
      return changes
    },
    // Phase 2 contract: read/write doc_subscription_state atomically.
    getDocState(subscriptionId) {
      if (!hasDocTable) return null
      const row = db.prepare('SELECT * FROM doc_subscription_state WHERE subscription_id = ?').get(subscriptionId)
      if (!row) return null
      return {
        subscriptionId: row.subscription_id,
        docToken: row.doc_token,
        docType: row.doc_type,
        wikiToken: row.wiki_token,
        docUrl: row.doc_url,
        docTitle: row.doc_title,
        sheetId: row.sheet_id,
        filter: parseJsonSafe(row.filter_json, {}),
        includeFields: parseJsonSafe(row.include_fields_json, null),
        seenCommentIds: parseJsonSafe(row.seen_comment_ids_json, []),
        seenReplyIds: parseJsonSafe(row.seen_reply_ids_json, []),
        replyEditSnapshot: parseJsonSafe(row.reply_edit_snapshot_json, null),
        docSnapshot: parseJsonSafe(row.doc_snapshot_json, null),
        shareSnapshot: parseJsonSafe(row.share_snapshot_json, null),
        bodyRevisionState: parseJsonSafe(row.body_revision_state_json, null),
        reactionSnapshot: parseJsonSafe(row.reaction_snapshot_json, null),
        cellSnapshot: parseJsonSafe(row.cell_snapshot_json, null),
        nextPollAt: row.next_poll_at
      }
    },
    getDocSubscription(idOrLegacy) {
      if (!v2 || !hasDocTable || idOrLegacy == null) return null
      const raw = String(idOrLegacy).trim()
      const isNumeric = /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw))
      const sql = `
        SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot,
          d.doc_token, d.doc_type, d.wiki_token, d.doc_url, d.doc_title, d.sheet_id,
          d.filter_json, d.include_fields_json,
          d.seen_comment_ids_json, d.seen_reply_ids_json,
          d.reply_edit_snapshot_json, d.doc_snapshot_json, d.share_snapshot_json,
          d.body_revision_state_json, d.reaction_snapshot_json, d.cell_snapshot_json,
          d.next_poll_at
        FROM subscriptions s
        JOIN doc_subscription_state d ON d.subscription_id = s.id
        LEFT JOIN subscription_automations a USING (bot_id)
        WHERE s.kind = 'doc' AND ${isNumeric ? 's.id = ?' : 'UPPER(s.legacy_id) = UPPER(?)'}
      `
      const row = db.prepare(sql).get(isNumeric ? Number(raw) : raw)
      if (!row) return null
      return {
        ...hydrate(row),
        docState: {
          docToken: row.doc_token,
          docType: row.doc_type,
          wikiToken: row.wiki_token,
          docUrl: row.doc_url,
          docTitle: row.doc_title,
          sheetId: row.sheet_id,
          filter: parseJsonSafe(row.filter_json, {}),
          includeFields: parseJsonSafe(row.include_fields_json, null),
          seenCommentIds: parseJsonSafe(row.seen_comment_ids_json, []),
          seenReplyIds: parseJsonSafe(row.seen_reply_ids_json, []),
          replyEditSnapshot: parseJsonSafe(row.reply_edit_snapshot_json, null),
          docSnapshot: parseJsonSafe(row.doc_snapshot_json, null),
          shareSnapshot: parseJsonSafe(row.share_snapshot_json, null),
          bodyRevisionState: parseJsonSafe(row.body_revision_state_json, null),
          reactionSnapshot: parseJsonSafe(row.reaction_snapshot_json, null),
          cellSnapshot: parseJsonSafe(row.cell_snapshot_json, null),
          nextPollAt: row.next_poll_at
        }
      }
    },
    listDueDocSubscriptions(now = Date.now(), { ignoreBackoff = false } = {}) {
      if (!v2 || !hasDocTable) return []
      const backoffClause = ignoreBackoff ? '' : 'AND d.next_poll_at <= ?'
      const params = ignoreBackoff ? [now] : [now, now]
      return db.prepare(`
        SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot,
          d.doc_token, d.doc_type, d.wiki_token, d.doc_url, d.doc_title, d.sheet_id,
          d.filter_json, d.include_fields_json,
          d.seen_comment_ids_json, d.seen_reply_ids_json,
          d.reply_edit_snapshot_json, d.doc_snapshot_json, d.share_snapshot_json,
          d.body_revision_state_json, d.reaction_snapshot_json, d.cell_snapshot_json,
          d.next_poll_at
        FROM subscriptions s
        JOIN doc_subscription_state d ON d.subscription_id = s.id
        LEFT JOIN subscription_automations a USING (bot_id)
        WHERE s.kind = 'doc'
          AND s.status = 'active'
          AND (s.expires_at IS NULL OR s.expires_at > ?)
          ${backoffClause}
        ORDER BY s.id
      `).all(...params).map((row) => ({
        ...hydrate(row),
        docState: {
          docToken: row.doc_token,
          docType: row.doc_type,
          wikiToken: row.wiki_token,
          docUrl: row.doc_url,
          docTitle: row.doc_title,
          sheetId: row.sheet_id,
          filter: parseJsonSafe(row.filter_json, {}),
          includeFields: parseJsonSafe(row.include_fields_json, null),
          seenCommentIds: parseJsonSafe(row.seen_comment_ids_json, []),
          seenReplyIds: parseJsonSafe(row.seen_reply_ids_json, []),
          replyEditSnapshot: parseJsonSafe(row.reply_edit_snapshot_json, null),
          docSnapshot: parseJsonSafe(row.doc_snapshot_json, null),
          shareSnapshot: parseJsonSafe(row.share_snapshot_json, null),
          bodyRevisionState: parseJsonSafe(row.body_revision_state_json, null),
          reactionSnapshot: parseJsonSafe(row.reaction_snapshot_json, null),
          cellSnapshot: parseJsonSafe(row.cell_snapshot_json, null),
          nextPollAt: row.next_poll_at
        }
      }))
    },
    importDocRecord(spec, now = Date.now(), { syncCursors = false, actor = 'import', skipSnapshot = true } = {}) {
      if (!v2 || !hasDocTable) throw new InputError('当前状态库不支持文档订阅导入。')
      const {
        botId,
        botName = null,
        legacyId = null,
        target,
        types = ['doc_comment', 'doc_reply'],
        expiresAt = null,
        note = '',
        deliveryMode = 'direct_handoff',
        deliveryOn = null,
        deliveryChat = spec.deliveryItem == null && spec.deliveryChat === undefined ? 'home' : (spec.deliveryChat ?? null),
        deliveryItem = null,
        notifyType = 'handoff',
        extraNote = null,
        status = 'active',
        createdAt = now,
        updatedAt = now,
        lastCheckedAt = null,
        lastDeliveredAt = null,
        lastActivityAt = Math.max(createdAt, lastDeliveredAt ?? 0),
        lastError = null,
        retiredAt = null,
        retiredReason = null,
        doc
      } = spec

      validateRouting({ kind: 'doc', deliveryMode, deliveryOn, deliveryChat, deliveryItem, notifyType })
      if (!doc || !doc.docToken) throw new InputError('导入文档订阅缺少 docToken。')
      if (!ALL_STATUSES.includes(status)) throw new InputError(`不支持的导入状态：${status}。`)
      const normalizedLegacyId = normalizeLegacyId(legacyId)
      const resolvedChat = deliveryItem != null ? null : deliveryChat

      const result = write(() => {
        let existing = null
        if (normalizedLegacyId) {
          existing = db.prepare('SELECT * FROM subscriptions WHERE UPPER(legacy_id) = UPPER(?)').get(normalizedLegacyId)
        }
        if (!existing && ACTIVE_STATUSES.includes(status)) {
          existing = db.prepare(`
            SELECT * FROM subscriptions
            WHERE bot_id = ? AND kind = 'doc' AND target = ?
              AND COALESCE(delivery_on, '') = COALESCE(?, '')
              AND COALESCE(delivery_chat, '') = COALESCE(?, '')
              AND COALESCE(delivery_item, -1) = COALESCE(?, -1)
              AND status IN ('active', 'paused')
          `).get(botId, target, deliveryOn, resolvedChat, deliveryItem)
        }

        if (existing) {
          if (!syncCursors) {
            return { action: 'skipped', id: existing.id, reason: 'already_exists' }
          }
          const currentDoc = db.prepare('SELECT * FROM doc_subscription_state WHERE subscription_id = ?').get(existing.id)
          const mergeIds = (left, right) => {
            const out = []
            const seen = new Set()
            for (const item of [...(left ?? []), ...(right ?? [])]) {
              const s = String(item ?? '')
              if (!s || seen.has(s)) continue
              seen.add(s)
              out.push(s)
            }
            return out
          }
          const mergedSeenComments = mergeIds(parseJsonSafe(currentDoc?.seen_comment_ids_json, []), doc.seenCommentIds)
          const mergedSeenReplies = mergeIds(parseJsonSafe(currentDoc?.seen_reply_ids_json, []), doc.seenReplyIds)
          const pickSnap = (incoming, currentRaw) =>
            incoming !== undefined && incoming !== null ? JSON.stringify(incoming) : (currentRaw ?? null)

          if (currentDoc) {
            db.prepare(`
              UPDATE doc_subscription_state SET
                wiki_token = COALESCE(wiki_token, ?),
                sheet_id = COALESCE(sheet_id, ?),
                seen_comment_ids_json = ?,
                seen_reply_ids_json = ?,
                reply_edit_snapshot_json = ?,
                doc_snapshot_json = ?,
                share_snapshot_json = ?,
                body_revision_state_json = ?,
                reaction_snapshot_json = ?,
                cell_snapshot_json = ?
              WHERE subscription_id = ?
            `).run(
              doc.wikiToken ?? null,
              doc.sheetId ?? null,
              JSON.stringify(mergedSeenComments),
              JSON.stringify(mergedSeenReplies),
              pickSnap(doc.replyEditSnapshot, currentDoc.reply_edit_snapshot_json),
              pickSnap(doc.docSnapshot, currentDoc.doc_snapshot_json),
              pickSnap(doc.shareSnapshot, currentDoc.share_snapshot_json),
              pickSnap(doc.bodyRevisionState, currentDoc.body_revision_state_json),
              pickSnap(doc.reactionSnapshot, currentDoc.reaction_snapshot_json),
              pickSnap(doc.cellSnapshot, currentDoc.cell_snapshot_json),
              existing.id
            )
          } else {
            upsertDocStateInTx(existing.id, doc, { preserveExisting: false })
          }

          db.prepare(`
            UPDATE subscriptions SET
              bot_name = COALESCE(bot_name, ?),
              last_checked_at = CASE WHEN ? IS NOT NULL THEN MAX(COALESCE(last_checked_at, 0), ?) ELSE last_checked_at END,
              last_delivered_at = CASE WHEN ? IS NOT NULL THEN MAX(COALESCE(last_delivered_at, 0), ?) ELSE last_delivered_at END,
              last_activity_at = MAX(last_activity_at, COALESCE(?, 0)),
              updated_at = ?
            WHERE id = ?
          `).run(
            botName ?? registered(botId)?.bot ?? null,
            lastCheckedAt, lastCheckedAt,
            lastDeliveredAt, lastDeliveredAt,
            lastDeliveredAt,
            now,
            existing.id
          )
          writeAudit({
            atMs: now,
            subscriptionId: existing.id,
            legacyId: existing.legacy_id ?? normalizedLegacyId,
            botId: existing.bot_id,
            kind: 'doc',
            target: existing.target,
            action: 'migrated',
            actor,
            detail: {
              syncCursors: true,
              seenComments: mergedSeenComments.length,
              seenReplies: mergedSeenReplies.length
            }
          })
          return { action: 'synced', id: existing.id }
        }

        const resolvedBotName = botName ?? registered(botId)?.bot ?? null
        let insertedId
        try {
          insertedId = db.prepare(`
            INSERT INTO subscriptions (
              legacy_id, bot_id, bot_name, kind, target, chat_id, thread_id, root_id,
              types, started_at, cursor, expires_at, note,
              delivery_mode, delivery_on, delivery_chat, delivery_item, notify_type, extra_note,
              status, created_at, updated_at, last_checked_at, last_delivered_at, last_activity_at,
              last_error, retired_at, retired_reason
            ) VALUES (?, ?, ?, 'doc', ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
          `).get(
            normalizedLegacyId, botId, resolvedBotName, target,
            JSON.stringify(types), createdAt, lastCheckedAt ?? createdAt, expiresAt, note,
            deliveryMode, deliveryOn, resolvedChat, deliveryItem, notifyType, extraNote,
            status, createdAt, updatedAt, lastCheckedAt, lastDeliveredAt, lastActivityAt,
            lastError, retiredAt, retiredReason
          ).id
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new InputError('导入记录与已有订阅的目标或编号冲突。')
          }
          throw error
        }
        upsertDocStateInTx(insertedId, doc, { preserveExisting: false })
        writeAudit({
          atMs: now,
          subscriptionId: insertedId,
          legacyId: normalizedLegacyId,
          botId,
          kind: 'doc',
          target,
          action: 'migrated',
          actor,
          detail: {
            status,
            deliveryMode,
            deliveryOn,
            deliveryChat: resolvedChat,
            deliveryItem,
            permanent: expiresAt == null
          }
        })
        return { action: 'inserted', id: insertedId }
      })

      if (!skipSnapshot && result.action !== 'skipped') writeSnapshot(now)
      return result
    },
    exportDocRecords({ includeInactive = true } = {}) {
      if (!v2 || !hasDocTable) return []
      const statusClause = includeInactive ? '' : "AND s.status IN ('active', 'paused')"
      return db.prepare(`
        SELECT s.*, COALESCE(a.bot, s.bot_name) AS bot,
          d.doc_token, d.doc_type, d.wiki_token, d.doc_url, d.doc_title, d.sheet_id,
          d.filter_json, d.include_fields_json,
          d.seen_comment_ids_json, d.seen_reply_ids_json,
          d.reply_edit_snapshot_json, d.doc_snapshot_json, d.share_snapshot_json,
          d.body_revision_state_json, d.reaction_snapshot_json, d.cell_snapshot_json,
          d.next_poll_at
        FROM subscriptions s
        JOIN doc_subscription_state d ON d.subscription_id = s.id
        LEFT JOIN subscription_automations a USING (bot_id)
        WHERE s.kind = 'doc'
          ${statusClause}
        ORDER BY s.id
      `).all().map((row) => ({
        ...hydrate(row),
        docState: {
          docToken: row.doc_token,
          docType: row.doc_type,
          wikiToken: row.wiki_token,
          docUrl: row.doc_url,
          docTitle: row.doc_title,
          sheetId: row.sheet_id,
          filter: parseJsonSafe(row.filter_json, {}),
          includeFields: parseJsonSafe(row.include_fields_json, null),
          seenCommentIds: parseJsonSafe(row.seen_comment_ids_json, []),
          seenReplyIds: parseJsonSafe(row.seen_reply_ids_json, []),
          replyEditSnapshot: parseJsonSafe(row.reply_edit_snapshot_json, null),
          docSnapshot: parseJsonSafe(row.doc_snapshot_json, null),
          shareSnapshot: parseJsonSafe(row.share_snapshot_json, null),
          bodyRevisionState: parseJsonSafe(row.body_revision_state_json, null),
          reactionSnapshot: parseJsonSafe(row.reaction_snapshot_json, null),
          cellSnapshot: parseJsonSafe(row.cell_snapshot_json, null),
          nextPollAt: row.next_poll_at
        }
      }))
    },
    updateDocState(subscriptionId, patch, now, { delivered = false, actor = 'daemon', auditDetail = null } = {}) {
      if (!v2 || !hasDocTable) return false
      return write(() => {
        const sub = db.prepare('SELECT id, legacy_id, bot_id, kind, target FROM subscriptions WHERE id = ?').get(subscriptionId)
        if (!sub) return false
        const columns = []
        const values = []
        const map = [
          ['docToken', 'doc_token', false],
          ['docType', 'doc_type', false],
          ['wikiToken', 'wiki_token', false],
          ['docUrl', 'doc_url', false],
          ['docTitle', 'doc_title', false],
          ['sheetId', 'sheet_id', false],
          ['filter', 'filter_json', true],
          ['includeFields', 'include_fields_json', true],
          ['seenCommentIds', 'seen_comment_ids_json', true],
          ['seenReplyIds', 'seen_reply_ids_json', true],
          ['replyEditSnapshot', 'reply_edit_snapshot_json', true],
          ['docSnapshot', 'doc_snapshot_json', true],
          ['shareSnapshot', 'share_snapshot_json', true],
          ['bodyRevisionState', 'body_revision_state_json', true],
          ['reactionSnapshot', 'reaction_snapshot_json', true],
          ['cellSnapshot', 'cell_snapshot_json', true],
          ['nextPollAt', 'next_poll_at', false]
        ]
        for (const [key, column, serialize] of map) {
          if (!Object.hasOwn(patch, key)) continue
          const value = key === 'filter' ? canonicalizeDocFilter(patch[key]) : patch[key]
          columns.push(`${column} = ?`)
          values.push(serialize ? (value == null ? null : JSON.stringify(value)) : value)
        }
        if (columns.length) {
          db.prepare(`UPDATE doc_subscription_state SET ${columns.join(', ')} WHERE subscription_id = ?`)
            .run(...values, subscriptionId)
        }
        if (delivered) {
          db.prepare(`
            UPDATE subscriptions SET
              cursor = MAX(cursor, ?),
              updated_at = ?,
              last_checked_at = ?,
              last_delivered_at = ?,
              last_activity_at = MAX(last_activity_at, ?),
              consecutive_doc_errors = 0,
              first_doc_error_at = NULL,
              consecutive_delivery_errors = 0,
              first_delivery_error_at = NULL,
              last_error = NULL,
              last_error_kind = NULL
            WHERE id = ?
          `).run(now, now, now, now, now, subscriptionId)
          writeAudit({
            atMs: now,
            subscriptionId: sub.id,
            legacyId: sub.legacy_id,
            botId: sub.bot_id,
            kind: sub.kind,
            target: sub.target,
            action: 'delivered',
            actor,
            detail: auditDetail ?? {}
          })
        } else {
          db.prepare(`
            UPDATE subscriptions SET
              cursor = MAX(cursor, ?),
              updated_at = ?,
              last_checked_at = ?
            WHERE id = ?
          `).run(now, now, now, subscriptionId)
        }
        return true
      })
    },
    auditLog({ subscriptionId = null, action = null, limit = 100 } = {}) {
      if (!hasAuditTable) return []
      const clauses = []
      const params = []
      if (subscriptionId != null) { clauses.push('subscription_id = ?'); params.push(subscriptionId) }
      if (action != null) { clauses.push('action = ?'); params.push(action) }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
      return db.prepare(`SELECT * FROM subscription_audit_log ${where} ORDER BY id DESC LIMIT ?`)
        .all(...params, limit)
        .map((row) => ({ ...row, detail: parseJsonSafe(row.detail_json, {}) }))
    },
    summary(now = Date.now(), { silentWarnDays = 30, gcLastRunAt = null } = {}) {
      const byKind = { chat: 0, thread: 0, doc: 0 }
      const byStatus = {
        active: 0,
        paused: 0,
        expired: 0,
        retired_item_closed: 0,
        retired_target_gone: 0,
        retired_doc_inaccessible: 0
      }
      let expiring48h = 0
      let silent30d = 0
      let permanentNoTtl = 0
      let withErrors = 0
      let retiredPendingPurge = 0
      let recentRetired7d = 0

      for (const row of selectAllRaw()) {
        const eff = effectiveStatus(row, now)
        if (Object.hasOwn(byStatus, eff)) byStatus[eff] += 1
        if (eff === 'active') {
          if (Object.hasOwn(byKind, row.kind)) byKind[row.kind] += 1
          if (row.expires_at == null) permanentNoTtl += 1
          else if (row.expires_at > now && (row.expires_at - now) <= EXPIRING_WARN_MS) expiring48h += 1
          const activity = row.last_activity_at ?? row.created_at ?? row.started_at
          if ((now - activity) >= silentWarnDays * DAY_MS) silent30d += 1
          if ((row.consecutive_doc_errors ?? 0) > 0 || (row.consecutive_delivery_errors ?? 0) > 0) withErrors += 1
        } else if (RETIRED_STATUSES.includes(eff)) {
          retiredPendingPurge += 1
        }
      }

      if (hasAuditTable) {
        const cutoff = now - 7 * DAY_MS
        recentRetired7d = db.prepare(`
          SELECT COUNT(*) AS count FROM subscription_audit_log
          WHERE action = 'retired' AND at_ms >= ?
        `).get(cutoff)?.count ?? 0
      }

      return {
        byKind,
        byStatus,
        active: { total: byStatus.active, ...byKind },
        paused: byStatus.paused,
        retiredPendingPurge,
        expiring48h,
        silent30d,
        permanentNoTtl,
        withErrors,
        recentRetired7d,
        gcLastRunAt
      }
    },
    // Internal transactional helper exposed for subscription-gc.mjs.
    _db: db,
    _write: write,
    _writeAudit: writeAudit,
    _hasDocTable: hasDocTable,
    _hasAuditTable: hasAuditTable,
    _hasProblemSince: hasProblemSince,
    // These two methods share the message admission transaction and its deduplication.
    enqueue(botId, { message_id, type, time, sender_open_id, message_link }, dueAt, subscriptionId = null, at = null) {
      db.prepare('INSERT INTO subscription_inbox VALUES (?, ?, ?, NULL)').run(
        message_id, botId, JSON.stringify({ message_id, type, time, sender_open_id, link: message_link ?? null }))
      db.prepare('INSERT OR IGNORE INTO subscription_wakes (bot_id, due_at) VALUES (?, ?)').run(botId, dueAt)
      if (v2 && subscriptionId != null && at != null) {
        db.prepare(`
          UPDATE subscriptions
          SET last_delivered_at = MAX(COALESCE(last_delivered_at, 0), ?),
              last_activity_at = MAX(last_activity_at, ?),
              updated_at = MAX(updated_at, ?)
          WHERE id = ?
        `).run(at, at, at, subscriptionId)
      }
    },
    advance(checkpoints) {
      const update = db.prepare('UPDATE subscriptions SET cursor = max(cursor, ?) WHERE id = ?')
      for (const [id, cursor] of checkpoints) update.run(cursor, id)
    },
    take(botId, now) {
      return write(() => {
        const items = pending(botId).map(({ payload }) => JSON.parse(payload))
        db.prepare('UPDATE subscription_inbox SET delivered_at = ? WHERE bot_id = ? AND delivered_at IS NULL').run(now, botId)
        db.prepare('DELETE FROM subscription_wakes WHERE bot_id = ?').run(botId)
        return items
      })
    },
    problems() {
      if (!supported) return []
      const since = hasProblemSince ? ', w.problem_since' : ''
      return db.prepare(`
        SELECT a.bot, w.bot_id, w.problem${since} FROM subscription_wakes w
          JOIN subscription_automations a USING (bot_id) WHERE problem IS NOT NULL ORDER BY a.bot
      `).all()
    },
    due(now) {
      return db.prepare('SELECT bot_id FROM subscription_wakes WHERE due_at <= ? ORDER BY due_at').all(now)
    },
    nextInitialWake() {
      return db.prepare(`
        SELECT min(due_at) AS due_at FROM subscription_wakes WHERE wakes = 0 AND failures = 0 AND claim IS NULL
      `).get().due_at
    },
    claim(botId, now) {
      const claim = randomUUID()
      return db.prepare(`
        UPDATE subscription_wakes SET claim = ?, due_at = ? WHERE bot_id = ? AND due_at <= ?
        RETURNING *, (SELECT automation_id FROM subscription_automations WHERE bot_id = ?) AS automation_id
      `).get(claim, now + CLAIM_MS, botId, now, botId)
    },
    finish(job, now, { accepted, runId, problem, waiting = false, observe = false } = {}) {
      const { bot_id: botId, claim } = job
      const exhausted = !problem && !accepted && !waiting && job.wakes >= MAX_WAKES
      const failures = problem ? job.failures + 1 : 0
      const checking = (accepted && runId) || observe
      const receiptDue = accepted ? now + RECEIPT_WAIT_MS : job.receipt_due
      const dueAt = exhausted ? Number.MAX_SAFE_INTEGER : problem ? now + retry(job.failures) :
        checking ? Math.min(now + HISTORY_CHECK_MS, receiptDue) : receiptDue
      const nextProblem = exhausted ? 'unclaimed' : problem ?? null
      const nextWakes = job.wakes + Number(Boolean(accepted)) - Number(Boolean(problem && job.run_id))
      if (hasProblemSince) {
        const nextProblemSince = nextProblem
          ? (job.problem === nextProblem && job.problem_since != null ? job.problem_since : now)
          : null
        db.prepare(`
          UPDATE subscription_wakes SET claim = NULL, due_at = ?, wakes = ?, failures = ?, run_id = ?,
            receipt_due = ?, problem = ?, problem_since = ? WHERE bot_id = ? AND claim = ?
        `).run(dueAt, nextWakes, failures, checking ? runId ?? job.run_id : null,
          problem ? null : receiptDue, nextProblem, nextProblemSince, botId, claim)
      } else {
        db.prepare(`
          UPDATE subscription_wakes SET claim = NULL, due_at = ?, wakes = ?, failures = ?, run_id = ?,
            receipt_due = ?, problem = ? WHERE bot_id = ? AND claim = ?
        `).run(dueAt, nextWakes, failures, checking ? runId ?? job.run_id : null,
          problem ? null : receiptDue, nextProblem, botId, claim)
      }
    }
  }
}
