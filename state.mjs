import { hubMessage, notificationEvent } from './message.mjs'
import { conversationId } from './conversation-updates.mjs'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  SNAPSHOT_FILE, createSubscriptionStore, matchingSubscription, migrateSubscriptionSchema, subscriptionSchema
} from './subscriptions.mjs'
import { createSendStore, sendSchema } from './send-store.mjs'

export const HOUR_MS = 3_600_000
export const VERIFY_DELAY_MS = 60_000
export const FOLLOW_TOPIC_MS = 30 * 24 * HOUR_MS

export class StateError extends Error {}

function parseStateJson(value) {
  try {
    return JSON.parse(value)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new StateError('状态库包含无效的 JSON。')
  }
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const ledgerId = (message) => message.source && message.source !== 'feishu' ? message.key : message.id ?? message.message_id

const messageKey = (message) => message.key ?? `feishu:${message.message_id}`

const cursorKeys = ['baseline', 'cursor', 'trackedTopics', 'watchGroups']

function prepareSchema(db) {
  transaction(db, () => {
    const columns = db.prepare('PRAGMA table_info(messages)').all().map(({ name }) => name)
    const legacy = columns.length > 0 && !columns.includes('route')
    if (legacy) db.exec('ALTER TABLE messages RENAME TO legacy_messages; ALTER TABLE attempts RENAME TO legacy_attempts;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen_messages (message_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT NOT NULL,
        route TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'processing', 'delivered', 'unconfirmed')),
        payload TEXT NOT NULL,
        update_key TEXT,
        queued_at_ms INTEGER,
        PRIMARY KEY (message_id, route)
      );
      CREATE INDEX IF NOT EXISTS messages_route_status ON messages (route, status);
      CREATE INDEX IF NOT EXISTS messages_route_update_status ON messages (route, update_key, status);
      CREATE TABLE IF NOT EXISTS attempts (route TEXT NOT NULL, at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS attempts_route_at_ms ON attempts (route, at_ms);
      CREATE TABLE IF NOT EXISTS verification_batches (
        id INTEGER PRIMARY KEY,
        route TEXT NOT NULL,
        automation_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        coverage_from_ms INTEGER NOT NULL,
        next_check_ms INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'held', 'delivered', 'failed')),
        resent INTEGER NOT NULL DEFAULT 0 CHECK (resent IN (0, 1)),
        orca_message_id TEXT,
        orca_request_id TEXT,
        orca_input TEXT,
        orca_receipt TEXT
      );
      CREATE INDEX IF NOT EXISTS verification_route_due ON verification_batches (route, status, next_check_ms);
      CREATE TABLE IF NOT EXISTS active_marks (
        route TEXT NOT NULL, message_id TEXT NOT NULL, conversation TEXT NOT NULL,
        PRIMARY KEY (route, message_id)
      );
      CREATE INDEX IF NOT EXISTS active_marks_conversation ON active_marks (route, conversation);
      CREATE TABLE IF NOT EXISTS delivery_resolutions (
        route TEXT NOT NULL, message_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('verified','closed')),
        actor TEXT NOT NULL, at_ms INTEGER NOT NULL, note TEXT NOT NULL,
        PRIMARY KEY (route, message_id)
      );
      CREATE TABLE IF NOT EXISTS orca_conversation_chats (
        route TEXT NOT NULL, conversation TEXT NOT NULL, chat_id TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (route, conversation)
      );
      CREATE TABLE IF NOT EXISTS followed_topics (topic TEXT PRIMARY KEY, seen_at_ms INTEGER NOT NULL);
      ${subscriptionSchema}
      ${sendSchema}
    `)
    const sendColumns = db.prepare('PRAGMA table_info(sends)').all().map(({ name }) => name)
    if (!sendColumns.includes('users')) {
      db.exec("ALTER TABLE sends ADD COLUMN users TEXT NOT NULL DEFAULT '[]'")
    }
    if (!sendColumns.includes('format')) {
      db.exec("ALTER TABLE sends ADD COLUMN format TEXT NOT NULL DEFAULT 'text'")
    }
    if (!sendColumns.includes('chat_type')) {
      db.exec("ALTER TABLE sends ADD COLUMN chat_type TEXT NOT NULL DEFAULT 'group'")
    }
    if (!sendColumns.includes('target_user_id')) {
      db.exec('ALTER TABLE sends ADD COLUMN target_user_id TEXT')
    }
    if (!sendColumns.includes('target_user_name')) {
      db.exec('ALTER TABLE sends ADD COLUMN target_user_name TEXT')
    }
    if (!db.prepare('PRAGMA table_info(verification_batches)').all().some(({ name }) => name === 'review_until_ms')) {
      db.exec(`ALTER TABLE verification_batches ADD COLUMN review_until_ms INTEGER;
        UPDATE verification_batches SET review_until_ms = next_check_ms + ${HOUR_MS} WHERE status='failed' AND resent=1;`)
    }
    const verificationColumns = db.prepare('PRAGMA table_info(verification_batches)').all().map(({ name }) => name)
    for (const column of ['orca_message_id', 'orca_request_id', 'orca_input', 'orca_receipt']) {
      if (!verificationColumns.includes(column)) db.exec(`ALTER TABLE verification_batches ADD COLUMN ${column} TEXT`)
    }
    // How many times an Orca batch was checked again or, when nothing reached Orca, sent again.
    if (!verificationColumns.includes('orca_checks')) {
      db.exec('ALTER TABLE verification_batches ADD COLUMN orca_checks INTEGER NOT NULL DEFAULT 0')
    }
    if (columns.length && !legacy && !columns.includes('queued_at_ms')) {
      db.exec('ALTER TABLE messages ADD COLUMN queued_at_ms INTEGER;')
    }
    if (legacy) db.exec(`
      INSERT INTO seen_messages SELECT message_id FROM legacy_messages;
      INSERT INTO messages (message_id, route, status, payload, update_key)
        SELECT message_id, 'default', status, payload, ${columns.includes('update_key') ? 'update_key' : 'NULL'}
        FROM legacy_messages ORDER BY rowid;
      INSERT INTO attempts (route, at_ms) SELECT 'default', at_ms FROM legacy_attempts;
      DROP TABLE legacy_messages;
      DROP TABLE legacy_attempts;
    `)
    if (!db.prepare('PRAGMA table_info(seen_messages)').all().some(({ name }) => name === 'source')) {
      // Keep raw IDs readable and writable by the previous release. The unique
      // source-qualified key also covers old inserts that omit the source column.
      db.exec(`ALTER TABLE seen_messages RENAME TO old_seen;
        CREATE TABLE seen_messages (message_id TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'feishu',
          key TEXT GENERATED ALWAYS AS (source || ':' || message_id) VIRTUAL UNIQUE);
        INSERT INTO seen_messages(message_id) SELECT message_id FROM old_seen;
        DROP TABLE old_seen;
        CREATE INDEX seen_raw_id ON seen_messages(message_id);`)
    }
    if (!db.prepare('PRAGMA table_xinfo(messages)').all().some(({ name }) => name === 'key')) {
      // A rollback uses message_id directly in status, replay and delivery SQL.
      // Preserve that spelling for Feishu while indexing the qualified identity.
      db.exec(`ALTER TABLE messages ADD COLUMN key TEXT GENERATED ALWAYS AS
        (CASE WHEN instr(message_id, ':') = 0 OR message_id LIKE 'login_expired:%'
          THEN 'feishu:' || message_id ELSE message_id END) VIRTUAL;
        ALTER TABLE messages ADD COLUMN sender_id TEXT;
        CREATE UNIQUE INDEX messages_key_route ON messages(key, route);`)
    }
    // Old releases write unqualified checkpoints. Mirror those writes even when
    // this process is stopped, so a second upgrade sees the rollback's progress.
    for (const key of cursorKeys) {
      const qualified = `feishu:${key}`
      db.prepare('INSERT OR IGNORE INTO meta SELECT ?,value FROM meta WHERE key=?').run(qualified, key)
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS mirror_old_checkpoint AFTER INSERT ON meta
      WHEN NEW.key IN (${cursorKeys.map((key) => `'${key}'`).join(',')})
      BEGIN INSERT OR REPLACE INTO meta(key,value) VALUES ('feishu:' || NEW.key,NEW.value); END;`)
    if (!columns.includes('verification_id')) db.exec(`
      ALTER TABLE messages ADD COLUMN verification_id INTEGER;
      CREATE INDEX messages_verification ON messages (verification_id);
    `)
    migrateSubscriptionSchema(db)
  })
}

function lockDatabase(directory, name, busyMessage, timeout = 0) {
  mkdirSync(directory, { recursive: true })
  const lock = new DatabaseSync(join(directory, name))
  try {
    if (timeout) lock.exec(`PRAGMA busy_timeout = ${timeout}`)
    lock.exec('BEGIN IMMEDIATE')
    return lock
  } catch (error) {
    lock.close()
    if (error.errcode === 5) throw new StateError(busyMessage)
    throw error
  }
}

export function lockRunner(directory) {
  return lockDatabase(directory, 'runner.sqlite', '小桥已在运行。')
}

export function lockConfiguration(directory) {
  return lockDatabase(directory, 'config.sqlite', '配置正在更新，请稍后重试。', 5000)
}

export function lockWebAccount(directory) {
  return lockDatabase(directory, 'web-account.sqlite', '网页账号正在更新，请稍后重试。')
}

export function openState(directory, writable = false, acquireLock = writable) {
  const path = join(directory, 'state.sqlite')
  if (!writable && !existsSync(path)) return null
  if (writable && !acquireLock) mkdirSync(directory, { recursive: true })
  const lock = acquireLock ? lockRunner(directory) : null
  let db
  try {
    db = new DatabaseSync(path, { readOnly: !writable })
    db.exec('PRAGMA busy_timeout = 5000')
    if (writable) {
      db.exec('PRAGMA synchronous = FULL')
      db.exec('PRAGMA foreign_keys = OFF')
      prepareSchema(db)
      db.exec('PRAGMA foreign_keys = ON')
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) throw new StateError('状态库外键完整性检查失败。')
    }
  } catch (error) {
    db?.close()
    lock?.close()
    throw error
  }

  const columns = db.prepare('PRAGMA table_info(messages)').all().map(({ name }) => name)
  const legacy = !writable && !columns.includes('route')
  const subscriptions = createSubscriptionStore(db, transaction, Boolean(db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'subscriptions'").get()), { directory, writable })
  if (writable && subscriptions.v2 && directory && !existsSync(join(directory, SNAPSHOT_FILE))) {
    subscriptions.writeSnapshot(Date.now())
  }
  const supportsVerification = columns.includes('verification_id')
  const verificationColumns = supportsVerification ?
    db.prepare('PRAGMA table_info(verification_batches)').all().map(({ name }) => name) : []
  const hasAudit = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='delivery_resolutions'").get())
  // Verified rows already have status 'delivered'. The audit overrides the
  // legacy 'unconfirmed' value only for messages explicitly closed by a person.
  const excludeClosed = hasAudit ? `AND NOT EXISTS (SELECT 1 FROM delivery_resolutions a
    WHERE a.route=m.route AND a.message_id=m.message_id AND a.outcome='closed')` : ''
  const queuedTime = columns.includes('queued_at_ms') ? 'm.queued_at_ms' : 'NULL'
  const selectMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const qualifiedSeen = db.prepare('PRAGMA table_info(seen_messages)').all().some(({ name }) => name === 'source')
  const selectMessage = qualifiedSeen ? db.prepare('SELECT 1 FROM seen_messages WHERE key = ?') :
    db.prepare(`SELECT 1 FROM ${legacy ? 'messages' : 'seen_messages'} WHERE message_id = ?`)
  const countStatuses = db.prepare(`
    SELECT status, count(*) AS count FROM messages m
    WHERE ${legacy ? "? = 'default'" : 'route = ?'} ${excludeClosed} GROUP BY status
  `)
  const countAttempts = db.prepare(`
    SELECT count(*) AS count FROM attempts WHERE ${legacy ? "? = 'default'" : 'route = ?'} AND at_ms > ?
  `)
  function get(key) {
    const row = cursorKeys.includes(key) ? selectMeta.get(`feishu:${key}`) ?? selectMeta.get(key) : selectMeta.get(key)
    return parseStateJson(row?.value ?? 'null')
  }
  const set = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value))
  }
  function attachBatch(route, { automationId, payload, from, nextCheck, status = 'pending' }, events) {
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO verification_batches (route, automation_id, payload, coverage_from_ms, next_check_ms, status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(route, automationId, JSON.stringify(payload), from, nextCheck, status)
    const attach = db.prepare(`
      UPDATE messages SET verification_id = ? WHERE route = ? AND key = ? AND verification_id IS NULL
    `)
    for (const event of events) {
      if (!attach.run(lastInsertRowid, route, messageKey(event)).changes) throw new StateError('消息已属于一个核实批次。')
    }
    return lastInsertRowid
  }
  function batchFromRow(row) {
    return {
      id: row.id, automationId: row.automation_id, payload: parseStateJson(row.payload),
      from: row.coverage_from_ms, nextCheck: row.next_check_ms, status: row.status, resent: Boolean(row.resent),
      ...(row.orca_request_id && { orcaRequestId: row.orca_request_id, orcaInput: parseStateJson(row.orca_input) }),
      // Neither a request ID nor a prepared send was stored, so nothing of this batch reached Orca.
      orcaUnsent: !row.orca_request_id && row.orca_input == null, orcaChecks: row.orca_checks ?? 0,
      events: db.prepare('SELECT message_id, payload FROM messages WHERE verification_id = ? ORDER BY rowid').all(row.id)
        .map(({ message_id, payload }) => ({ ...parseStateJson(payload), message_id }))
    }
  }

  function resolution(route, id) {
    return hasAudit && db.prepare(`SELECT actor, outcome, at_ms, note FROM delivery_resolutions
      WHERE route=? AND message_id=?`).get(route, id)
  }

  return {
    resolution,
    recordMarks(action, ids, route) {
      const deliveries = db.prepare('SELECT route, payload, status FROM messages WHERE message_id=?')
      const start = db.prepare('INSERT OR REPLACE INTO active_marks (route, message_id, conversation) VALUES (?, ?, ?)')
      const finish = db.prepare('DELETE FROM active_marks WHERE route=? AND message_id=?')
      return transaction(db, () => {
        const ambiguous = []
        for (const id of ids) {
          const rows = deliveries.all(id)
          if (!route && rows.length > 1) {
            ambiguous.push(id)
            continue
          }
          const row = route ? rows.find((row) => row.route === route) : rows[0]
          if (!row || row.status === 'queued' || row.status === 'deferred') continue
          if (action === 'done') finish.run(row.route, id)
          else {
            const key = conversationId(hubMessage(parseStateJson(row.payload)))
            if (key) start.run(row.route, id, key)
          }
        }
        return ambiguous
      })
    },
    previousDelivery(route, conversation, target) {
      const row = db.prepare(`SELECT a.message_id, b.orca_message_id FROM active_marks a
        JOIN messages m ON m.route=a.route AND m.message_id=a.message_id
        LEFT JOIN verification_batches b ON b.id=m.verification_id
        WHERE a.route=? AND a.conversation=? AND m.status='delivered' AND b.automation_id IS ?
        ORDER BY a.rowid DESC LIMIT 1`).get(route, conversation, target ?? null)
      if (row) return { message_id: row.message_id, ...(row.orca_message_id && { orca_message_id: row.orca_message_id }) }
    },
    orcaReceipt(route, id) {
      if (!verificationColumns.includes('orca_message_id')) return
      const receipt = verificationColumns.includes('orca_receipt') ? ', b.orca_receipt AS receipt' : ''
      const row = db.prepare(`SELECT b.orca_message_id AS messageId${receipt} FROM messages m
        JOIN verification_batches b ON m.verification_id=b.id WHERE m.route=? AND m.message_id=?`).get(route, id)
      return row?.receipt ? parseStateJson(row.receipt) : row?.messageId ? { messageId: row.messageId } : undefined
    },
    resolutionCounts() {
      return hasAudit ? db.prepare(`SELECT route, outcome, count(*) AS count FROM delivery_resolutions
        GROUP BY route,outcome ORDER BY route,outcome`).all() : []
    },
    resolveFailure(route, id, outcome, actor, note, at, automatic = false) {
      return transaction(db, () => {
        const prior = resolution(route, id)
        if (prior) {
          if (automatic || (prior.outcome === outcome && prior.note === note)) return false
          throw new StateError('此消息已有结案记录。')
        }
        const row = db.prepare(`SELECT b.id FROM messages m JOIN verification_batches b ON m.verification_id=b.id
          WHERE m.route=? AND m.message_id=? AND m.status='unconfirmed' AND b.status='failed'`).get(route, id)
        if (!row) throw new StateError('该路由没有这个待结案的失败消息。')
        db.prepare('INSERT INTO delivery_resolutions(route,message_id,outcome,actor,at_ms,note) VALUES (?,?,?,?,?,?)')
          .run(route, id, outcome, actor, at, note)
        if (outcome === 'verified') {
          db.prepare("UPDATE messages SET status='delivered' WHERE route=? AND message_id=?").run(route, id)
          db.prepare(`UPDATE verification_batches SET status='delivered' WHERE id=? AND NOT EXISTS
            (SELECT 1 FROM messages WHERE verification_id=? AND status!='delivered')`).run(row.id, row.id)
        }
        return true
      })
    },
    get,
    set,
    queueBotBackfill(profile, start, end) {
      return transaction(db, () => {
        const identity = get('identity')
        if (identity && (identity.type !== 'lark-bot' || identity.profile !== profile)) {
          throw new StateError('回补请求与本地机器人身份不匹配。')
        }
        const previous = get('botBackfill')
        if (previous?.status === 'pending') {
          if (previous.profile === profile && previous.start === start && previous.end === end) return
          throw new StateError('已有回补正在排队或执行，请用 status 查看。')
        }
        set('botBackfill', { profile, start, end, status: 'pending' })
      })
    },
    update(key, change) {
      return transaction(db, () => {
        const next = change(get(key))
        set(key, next)
        return next
      })
    },
    botDirectChats() {
      return db.prepare(`SELECT DISTINCT json_extract(payload, '$.chat_id') AS chat
        FROM messages WHERE json_extract(payload, '$.type') = 'bot_direct_message'`).all().map(({ chat }) => chat)
    },
    has: (id, source = 'feishu') => Boolean(selectMessage.get(qualifiedSeen ? `${source}:${id}` : id)),
    close() {
      try {
        db.close()
      } finally {
        lock?.close()
      }
    },
    initialize(time, identity) {
      transaction(db, () => {
        set('baseline', time)
        set('cursor', time)
        set('identity', identity)
      })
    },
    configureWatchGroups(groups, added, matchRoutes) {
      transaction(db, () => {
        set('watchGroups', groups)
        const move = db.prepare(`
          UPDATE messages SET update_key = ?, payload = json_set(payload, '$.type', 'chat_update')
          WHERE route = ? AND update_key IS NOT NULL AND status IN ('queued', 'deferred')
            AND json_extract(payload, '$.type') = 'thread_update' AND json_extract(payload, '$.chat_id') = ?
        `)
        for (const chatId of added) {
          for (const route of matchRoutes({ type: 'chat_update', chat_id: chatId })) move.run(chatId, route, chatId)
        }
      })
    },
    subscriptions,
    sends: createSendStore(db, transaction, Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sends'").get())),
    admit(events, time, checkpoints, matchRoutes, queuedAt = null, subscriptionCheckpoints = []) {
      const see = db.prepare('INSERT OR IGNORE INTO seen_messages (source, message_id) VALUES (?, ?)')
      const insert = db.prepare(`
        INSERT INTO messages (message_id, route, status, payload, update_key, queued_at_ms, sender_id)
        VALUES (?, ?, 'queued', ?, ?, ?, ?)
      `)
      return transaction(db, () => {
        const unmatched = []
        const admitted = []
        const mentions = []
        const at = queuedAt ?? Date.now()
        const active = subscriptions.list(at)
        for (const input of events) {
          const message = input.key ? input : hubMessage(input)
          const { updateKey, subscriptionOnly } = message
          const event = notificationEvent(message)
          const subscription = matchingSubscription(event, active)
          if (!subscription && subscriptionOnly) continue
          if (!see.run(message.source, message.id).changes) continue
          if (event.type === 'mentioned') mentions.push(event)
          if (subscription) {
            const type = subscription.kind === 'thread' && event.type === 'chat_update' ? 'thread_update' : event.type
            subscriptions.enqueue(subscription.bot_id, {
              ...event, type, sender_open_id: message.sender.id
            }, at + 1000, subscription.id, at)
            continue
          }
          const routes = matchRoutes(input.key ? message : event)
          if (routes.length === 0) unmatched.push(event)
          const storedId = ledgerId(message)
          for (const route of routes) insert.run(storedId, route, JSON.stringify(event), updateKey ?? null, queuedAt, message.sender.id)
          if (routes.length) admitted.push(message)
        }
        if (time !== undefined) set('cursor', time)
        for (const [key, value] of checkpoints) set(key, value)
        if (subscriptionCheckpoints.length) subscriptions.advance(subscriptionCheckpoints)
        return { unmatched, admitted, mentions }
      })
    },
    settleInterrupted() {
      return db.prepare("UPDATE messages SET status = 'unconfirmed' WHERE status = 'processing'").run().changes
    },
    settleInterruptedOrca(maxChecks = Infinity) {
      // A batch with a request ID is checked again under that ID, and one with nothing stored never reached Orca.
      // Only a prepared send without a request ID, a request without its input, or a batch that already used
      // every retry check cannot be checked or resent safely.
      const exhausted = Number.isFinite(maxChecks) && verificationColumns.includes('orca_checks')
        ? ` OR orca_checks >= ${Math.floor(maxChecks)}` : ''
      db.prepare(`UPDATE verification_batches SET status='failed', orca_input=NULL
        WHERE status='pending' AND automation_id GLOB 'orca:*'
        AND ((orca_request_id IS NULL AND orca_input IS NOT NULL) OR (orca_request_id IS NOT NULL AND orca_input IS NULL)${exhausted})
        AND EXISTS (SELECT 1 FROM messages WHERE verification_id=verification_batches.id AND status='unconfirmed')`).run()
    },
    counts(route = 'default') {
      const counts = { queued: 0, deferred: 0, processing: 0, delivered: 0, unconfirmed: 0 }
      for (const row of countStatuses.all(route)) counts[row.status] = row.count
      return counts
    },
    verificationCounts(route, now) {
      const counts = { pending: 0, held: 0, resent: 0, resentUnconfirmed: 0, resendFailed: 0, stale: 0 }
      const from = supportsVerification
        ? 'messages m LEFT JOIN verification_batches b ON b.id = m.verification_id'
        : 'messages m'
      const verification = supportsVerification ? 'b.status AS phase, b.resent, b.coverage_from_ms AS started,' : ''
      for (const row of db.prepare(`
        SELECT m.status, ${verification} ${queuedTime} AS queued, json_extract(m.payload, '$.time') AS time
        FROM ${from} WHERE ${legacy ? "? = 'default'" : 'm.route = ?'}
          AND (m.status IN ('processing', 'unconfirmed')${supportsVerification ? ' OR b.resent = 1' : ''})
          ${excludeClosed}
      `).all(route)) {
        if (row.resent && row.status === 'delivered') counts.resent += 1
        if (row.resent && row.phase === 'pending') counts.resentUnconfirmed += 1
        if (row.resent && row.phase === 'failed' && row.status !== 'delivered') counts.resendFailed += 1
        if (!row.resent && row.phase === 'pending') counts.pending += 1
        if (row.phase === 'held') counts.held += 1
        const started = row.started ?? row.queued ?? Date.parse(row.time)
        if (row.status !== 'delivered' && (!Number.isFinite(started) || started < now - 600_000)) counts.stale += 1
      }
      return counts
    },
    adoptInterrupted(route, automationId, now, makePayload) {
      transaction(db, () => {
        const rows = db.prepare(`
          SELECT message_id, payload, queued_at_ms FROM messages
          WHERE route = ? AND status = 'unconfirmed' AND verification_id IS NULL
        `).all(route)
        for (const { message_id, payload, queued_at_ms } of rows) {
          const event = { ...parseStateJson(payload), message_id }
          const from = queued_at_ms ?? Date.parse(event.time)
          if (Number.isFinite(from)) attachBatch(route, {
            automationId, payload: makePayload(event), from, nextCheck: Math.max(now, from + VERIFY_DELAY_MS)
          }, [event])
        }
      })
    },
    selectLegacyReplay(route, rowIds) {
      const verification = supportsVerification ? ', verification_id' : ''
      const select = db.prepare(`
        SELECT status, payload, ${queuedTime} AS queued_at_ms${verification} FROM messages m
        WHERE ${legacy ? "? = 'default'" : 'route = ?'} AND rowid = ?
      `)
      return rowIds.map((rowId) => {
        const row = select.get(route, rowId)
        if (!row || !['processing', 'unconfirmed'].includes(row.status)) {
          throw new StateError('所选消息有缺失或已离开待确认状态。')
        }
        return { event: parseStateJson(row.payload), queuedAt: row.queued_at_ms, batchId: row.verification_id }
      })
    },
    holdReplay(route, info, rows) {
      return transaction(db, () => {
        const attached = [...new Set(rows.map(({ batchId }) => batchId ?? null))]
        if (attached.length === 1 && attached[0] === null) {
          return attachBatch(route, { ...info, status: 'held' }, rows.map(({ event }) => event))
        }
        if (attached.length === 1 && attached[0] !== null) {
          const row = db.prepare("SELECT * FROM verification_batches WHERE id = ? AND status = 'held'").get(attached[0])
          if (row && row.automation_id === info.automationId && batchFromRow(row).events.length === rows.length) return row.id
        }
        throw new StateError('所选消息已属于其他核实或补投批次。')
      })
    },
    dueBatches(route, automationId, now) {
      return db.prepare(`
        SELECT b.* FROM verification_batches b WHERE route = ? AND automation_id = ? AND status = 'pending'
          AND next_check_ms <= ? AND NOT EXISTS (
            SELECT 1 FROM messages WHERE verification_id = b.id AND status = 'processing'
          ) ORDER BY next_check_ms, id
      `).all(route, automationId, now).map(batchFromRow)
    },
    pendingVerificationBatches(route, automationId, maxChecks = Infinity) {
      if (!supportsVerification || !automationId) return []
      const hasChecks = Number.isFinite(maxChecks) && verificationColumns.includes('orca_checks')
      const hasOrcaInput = verificationColumns.includes('orca_request_id') && verificationColumns.includes('orca_input')
      const retryableOrca = [
        ...(hasChecks ? [`b.orca_checks < ${Math.floor(maxChecks)}`] : []),
        ...(hasOrcaInput ? ['((b.orca_request_id IS NULL AND b.orca_input IS NULL) OR (b.orca_request_id IS NOT NULL AND b.orca_input IS NOT NULL))'] : [])
      ].join(' AND ')
      const activeOrRetryable = retryableOrca
        ? `AND (m.status = 'processing' OR b.automation_id NOT GLOB 'orca:*' OR (${retryableOrca}))` : ''
      const rows = db.prepare(`
        SELECT b.id, b.coverage_from_ms, b.next_check_ms, m.message_id, m.payload,
          ${columns.includes('sender_id') ? 'm.sender_id' : 'NULL AS sender_id'}
        FROM verification_batches b
        JOIN messages m ON m.verification_id = b.id
        WHERE b.route = ? AND b.automation_id = ? AND b.status = 'pending'
          AND m.status IN ('processing', 'unconfirmed') ${activeOrRetryable} ${excludeClosed}
        ORDER BY b.id, m.rowid
      `).all(route, automationId)
      const batches = new Map()
      for (const row of rows) {
        const event = { ...parseStateJson(row.payload) }
        if (!event.message_id) event.message_id = row.message_id
        if (row.sender_id && !event.sender_open_id) event.senderOpenId = row.sender_id
        if (row.message_id !== event.message_id && row.message_id.includes(':')) {
          event.source = row.message_id.split(':', 1)[0]
        }
        if (!batches.has(row.id)) batches.set(row.id, {
          id: row.id, from: row.coverage_from_ms, nextCheck: row.next_check_ms, events: []
        })
        batches.get(row.id).events.push(event)
      }
      return [...batches.values()]
    },
    reschedulePendingBatches(route, automationId, decide, maxChecks = Infinity) {
      if (!supportsVerification || !automationId) return []
      const checkCap = Number.isFinite(maxChecks) && verificationColumns.includes('orca_checks')
        ? `AND (b.automation_id NOT GLOB 'orca:*' OR b.orca_checks < ${Math.floor(maxChecks)})` : ''
      const checksCol = verificationColumns.includes('orca_checks') ? 'b.orca_checks' : '0 AS orca_checks'
      return transaction(db, () => {
        const rows = db.prepare(`
          SELECT b.id, b.coverage_from_ms, b.next_check_ms, ${checksCol}
          FROM verification_batches b
          WHERE b.route = ? AND b.automation_id = ? AND b.status = 'pending' ${checkCap}
            AND EXISTS (SELECT 1 FROM messages m WHERE m.verification_id = b.id AND m.status = 'unconfirmed' ${excludeClosed})
            AND NOT EXISTS (SELECT 1 FROM messages WHERE verification_id = b.id AND status = 'processing')
          ORDER BY b.next_check_ms, b.id
        `).all(route, automationId)
        const update = db.prepare("UPDATE verification_batches SET next_check_ms = ? WHERE id = ? AND status = 'pending'")
        const updated = []
        for (const row of rows) {
          const batch = {
            id: row.id, from: row.coverage_from_ms, nextCheck: row.next_check_ms, orcaChecks: row.orca_checks ?? 0
          }
          const next = decide(batch)
          if (Number.isFinite(next) && next !== batch.nextCheck) {
            update.run(next, batch.id)
            updated.push({ id: batch.id, previous: batch.nextCheck, next })
          }
        }
        return updated
      })
    },
    lateBatches(route, automationId, now) {
      return db.prepare(`SELECT b.id,m.message_id,MIN(COALESCE(m.queued_at_ms,b.coverage_from_ms),b.coverage_from_ms) AS 'from'
        FROM verification_batches b JOIN messages m ON m.verification_id=b.id
        WHERE b.route=? AND b.automation_id=? AND b.status='failed' AND b.resent=1
        AND b.next_check_ms<=? AND b.review_until_ms>=? AND m.status='unconfirmed' ${excludeClosed}
        ORDER BY b.next_check_ms,b.id`).all(route, automationId, now, now)
    },
    deferLateCheck(id, next) {
      db.prepare("UPDATE verification_batches SET next_check_ms=? WHERE id=? AND status='failed'").run(next, id)
    },
    heldBatch(id) {
      const row = db.prepare("SELECT * FROM verification_batches WHERE id = ? AND status = 'held'").get(id)
      if (!row) throw new StateError('所选批次没有保留为一次性补投。')
      return batchFromRow(row)
    },
    deferVerification(id, nextCheck) {
      db.prepare("UPDATE verification_batches SET next_check_ms = ? WHERE id = ? AND status = 'pending'").run(nextCheck, id)
    },
    pending(route) {
      return db.prepare(`
        SELECT payload, queued_at_ms, status, message_id, ${columns.includes('sender_id') ? 'sender_id' : 'NULL AS sender_id'} FROM messages
        WHERE route = ? AND status IN ('queued', 'deferred') ORDER BY rowid
      `).all(route).map(({ payload, queued_at_ms, status, message_id, sender_id }) => {
        const event = parseStateJson(payload)
        if (sender_id && !event.sender_open_id) event.senderOpenId = sender_id
        if (message_id !== event.message_id) event.source = message_id.split(':', 1)[0]
        return { event, queuedAt: queued_at_ms, deferred: status === 'deferred' }
      })
    },
    defer(route) {
      return db.prepare("UPDATE messages SET status = 'deferred' WHERE route = ? AND status = 'queued'").run(route).changes
    },
    attempts(now, route = 'default') {
      return countAttempts.get(route, now - HOUR_MS).count
    },
    beginAttempt(now, events, limit, first, route = 'default', verification) {
      return transaction(db, () => {
        if (countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        if (first) {
          const begin = db.prepare(`
            UPDATE messages SET status = 'processing' WHERE key = ? AND route = ?
              AND status IN ('queued', 'deferred')
          `)
          for (const event of events) {
            if (!begin.run(messageKey(event), route).changes) throw new StateError('消息已经进入投递流程。')
          }
          if (verification) attachBatch(route, { ...verification, from: now, nextCheck: now + VERIFY_DELAY_MS }, events)
        } else if (verification) {
          db.prepare(`
            UPDATE verification_batches SET coverage_from_ms = ?, next_check_ms = ?
            WHERE id = (SELECT verification_id FROM messages WHERE route = ? AND key = ?)
          `).run(now, now + VERIFY_DELAY_MS, route, messageKey(events[0]))
        }
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    beginReplay(now, route, batch, limit) {
      return transaction(db, () => {
        if (countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        const result = db.prepare(`
          UPDATE verification_batches SET status = 'pending', resent = 1, coverage_from_ms = ?, next_check_ms = ?
          WHERE id = ? AND route = ? AND status = ? AND resent = 0
        `).run(now, now + VERIFY_DELAY_MS, batch.id, route, batch.status)
        if (!result.changes) return false
        db.prepare("UPDATE messages SET status = 'processing' WHERE verification_id = ?").run(batch.id)
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    // Unlike beginReplay, an Orca batch can be checked again up to `maxChecks` times: a check never sends twice.
    beginOrcaCheck(now, route, batch, limit, maxChecks) {
      return transaction(db, () => {
        if (countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        const result = db.prepare(`
          UPDATE verification_batches SET resent = 1, orca_checks = orca_checks + 1, coverage_from_ms = ?, next_check_ms = ?
          WHERE id = ? AND route = ? AND status = 'pending' AND orca_checks = ? AND orca_checks < ?
        `).run(now, now + VERIFY_DELAY_MS, batch.id, route, batch.orcaChecks, maxChecks)
        if (!result.changes) return false
        db.prepare("UPDATE messages SET status = 'processing' WHERE verification_id = ?").run(batch.id)
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    prepareOrcaAttempt(route, event, input) {
      // A request ID chosen before sending lets a restart replay the same request instead of sending again.
      const result = db.prepare(`UPDATE verification_batches SET orca_input=?, orca_request_id=COALESCE(?,orca_request_id)
        WHERE status='pending' AND id=(SELECT verification_id FROM messages WHERE route=? AND key=?)`)
        .run(JSON.stringify(input), input.requestId ?? null, route, messageKey(event))
      if (!result.changes) throw new StateError('缺少 Orca 在途投递记录。')
    },
    orcaConversationChat(route, conversation) {
      return db.prepare('SELECT chat_id FROM orca_conversation_chats WHERE route=? AND conversation=?')
        .get(route, conversation)?.chat_id
    },
    // Compare and set: only replace the chat the caller saw, so a late replay cannot override a newer chat.
    setOrcaConversationChat(route, conversation, chatId, expected, at) {
      const result = expected ? db.prepare(`UPDATE orca_conversation_chats SET chat_id=?, updated_at_ms=?
        WHERE route=? AND conversation=? AND chat_id=?`).run(chatId, at, route, conversation, expected) :
        db.prepare(`INSERT INTO orca_conversation_chats (route, conversation, chat_id, updated_at_ms)
          VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(route, conversation, chatId, at)
      return result.changes > 0
    },
    // Topics the bot was mentioned in or replied to; activity keeps them followed for FOLLOW_TOPIC_MS.
    followTopics(topics, at) {
      transaction(db, () => {
        db.prepare('DELETE FROM followed_topics WHERE seen_at_ms < ?').run(at - FOLLOW_TOPIC_MS)
        const insert = db.prepare(`INSERT INTO followed_topics (topic, seen_at_ms) VALUES (?, ?)
          ON CONFLICT(topic) DO UPDATE SET seen_at_ms=MAX(seen_at_ms, excluded.seen_at_ms)`)
        for (const topic of new Set(topics)) insert.run(topic, at)
      })
    },
    followsTopic(topics, at) {
      const select = db.prepare('SELECT 1 FROM followed_topics WHERE topic=? AND seen_at_ms >= ?')
      return topics.some((topic) => select.get(topic, at - FOLLOW_TOPIC_MS) !== undefined)
    },
    failVerification(route, event, ambiguous, nextCheck, orcaResult) {
      return transaction(db, () => {
        const { verification_id: id } = db.prepare('SELECT verification_id FROM messages WHERE route = ? AND key = ?')
          .get(route, messageKey(event)) ?? {}
        if (!id) return null
        db.prepare("UPDATE messages SET status = 'unconfirmed' WHERE verification_id = ? AND status = 'processing'").run(id)
        db.prepare(`UPDATE verification_batches SET status = ?, next_check_ms = ?,
          review_until_ms=CASE WHEN ? AND resent=1 THEN ? ELSE NULL END WHERE id=?`)
          .run(ambiguous ? 'pending' : 'failed', nextCheck, Number(!ambiguous), nextCheck + HOUR_MS, id)
        if (orcaResult) db.prepare(`UPDATE verification_batches
          SET orca_request_id=COALESCE(?,orca_request_id), orca_input=CASE WHEN ? THEN orca_input END WHERE id=?`)
          .run(orcaResult.request_id ?? orcaResult.requestId ?? null, Number(ambiguous), id)
        return id
      })
    },
    beginNotice(now, limit, route, expiry, id, payload, automationId) {
      return transaction(db, () => {
        if ((route === 'default' && expiry.attempted) || countAttempts.get(route, now - HOUR_MS).count >= limit) return false
        const result = db.prepare(`
          INSERT OR IGNORE INTO messages (message_id, route, status, payload) VALUES (?, ?, 'processing', ?)
        `).run(id, route, JSON.stringify(payload))
        if (!result.changes) return false
        if (automationId) attachBatch(route, {
          automationId, payload, from: now, nextCheck: now + VERIFY_DELAY_MS
        }, [{ message_id: id }])
        db.prepare('INSERT INTO attempts (route, at_ms) VALUES (?, ?)').run(route, now)
        return true
      })
    },
    clearOldAttempts(now) {
      db.prepare('DELETE FROM attempts WHERE at_ms <= ?').run(now - HOUR_MS)
    },
    deliver(route, deliveredAt, events, deliveryCheckpoints, orcaReceipt) {
      const alreadyDelivered = db.prepare("SELECT 1 FROM messages WHERE key = ? AND status = 'delivered' LIMIT 1")
      const finish = db.prepare(`
        UPDATE messages SET status = 'delivered' WHERE key = ? AND route = ? AND status IN ('processing', 'unconfirmed')
      `)
      const finishBatch = db.prepare(`
        UPDATE verification_batches SET status = 'delivered'
        WHERE id = (SELECT verification_id FROM messages WHERE key = ? AND route = ?)
      `)
      transaction(db, () => {
        const firstDeliveries = deliveryCheckpoints && events.filter((message) =>
          (message.kind ?? message.type) !== 'mentioned' || !alreadyDelivered.get(messageKey(message)))
        for (const event of events) finish.run(messageKey(event), route)
        finishBatch.run(messageKey(events[0]), route)
        if (orcaReceipt) db.prepare(`UPDATE verification_batches
          SET orca_message_id=?, orca_request_id=?, orca_receipt=?, orca_input=NULL
          WHERE id=(SELECT verification_id FROM messages WHERE key=? AND route=?)`)
          .run(orcaReceipt.messageId ?? null, orcaReceipt.requestId, JSON.stringify(orcaReceipt), messageKey(events[0]), route)
        const checkpoints = firstDeliveries?.length ? deliveryCheckpoints(firstDeliveries.map((message) => message.key ? notificationEvent(message) : message), deliveredAt) : []
        for (const [key, value] of checkpoints) set(key, value)
        set(`lastDelivery:${route}`, new Date(deliveredAt).toISOString())
      })
    }
  }
}
