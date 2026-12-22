import { randomUUID } from 'node:crypto'
import { InputError } from './config.mjs'

const hour = 3_600_000
export const sendSchema = `
  CREATE TABLE IF NOT EXISTS sends (
    send_id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
    actor TEXT NOT NULL, trigger TEXT NOT NULL, transport TEXT NOT NULL,
    owner_id TEXT NOT NULL, app_id TEXT, chat_id TEXT NOT NULL, parent_id TEXT, thread_id TEXT,
    in_thread INTEGER NOT NULL, bots TEXT NOT NULL, users TEXT NOT NULL DEFAULT '[]', text TEXT, text_hash TEXT NOT NULL,
    status TEXT NOT NULL, reason TEXT, cid TEXT UNIQUE, internal_id TEXT, message_id TEXT,
    created_at INTEGER NOT NULL, confirmed_at INTEGER, attempted_at INTEGER, sent_at INTEGER,
    copy_status TEXT, recall_status TEXT, recalled_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS sends_attempted ON sends(attempted_at);
  CREATE INDEX IF NOT EXISTS sends_expiry ON sends(created_at) WHERE text IS NOT NULL;
`

function decode(row) {
  return row && { ...row, bots: JSON.parse(row.bots), users: JSON.parse(row.users ?? '[]'), in_thread: Boolean(row.in_thread) }
}

export function createSendStore(db, transaction, present) {
  const get = (id) => present && decode(db.prepare('SELECT * FROM sends WHERE send_id=?').get(id))
  const find = (key) => decode(db.prepare('SELECT * FROM sends WHERE request_key=?').get(key))

  function limit(row, now, limits, botLimit) {
    const counts = db.prepare(`SELECT count(*) AS total, max(attempted_at) AS last,
      count(*) FILTER (WHERE attempted_at > ?) AS minute,
      count(*) FILTER (WHERE chat_id = ?) AS chat,
      count(*) FILTER (WHERE actor = ? AND trigger = 'bots') AS bot,
      count(*) FILTER (WHERE chat_id = ? AND parent_id IS ? AND text_hash = ? AND bots = ? AND users = ?
        AND attempted_at > ?) AS duplicate
      FROM sends WHERE attempted_at > ?`).get(now - 60_000, row.chat_id, row.actor,
      row.chat_id, row.parent_id, row.text_hash, JSON.stringify(row.bots), JSON.stringify(row.users), now - 600_000, now - hour)
    if (counts.duplicate) return 'duplicate'
    if ((counts.last !== null && now - counts.last < 5000) || counts.minute >= limits.perMinute ||
        counts.total >= limits.perHour || counts.chat >= limits.perChatPerHour ||
        (botLimit !== undefined && counts.bot >= botLimit)) return 'rate'
  }

  function claim(id, now, limits, botLimit) {
    const row = get(id)
    if (row.status !== 'pending_confirm') return
    const reason = now >= row.created_at + 30 * 60_000 ? 'expired' : limit(row, now, limits, botLimit)
    if (reason) {
      db.prepare("UPDATE sends SET status='failed', reason=? WHERE send_id=?").run(reason, id)
      return
    }
    // Commit the cid and unknown outcome together before entering the transport.
    db.prepare(`UPDATE sends SET status='unknown', cid=?, attempted_at=?, confirmed_at=?
      WHERE send_id=?`).run(randomUUID(), now, botLimit === undefined ? now : null, id)
    return get(id)
  }

  function insert(request, now) {
    const id = randomUUID()
    db.prepare(`INSERT INTO sends (send_id, request_key, fingerprint, actor, trigger, transport, owner_id, app_id,
      chat_id, parent_id, thread_id, in_thread, bots, users, text, text_hash, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_confirm', ?)
      ON CONFLICT(request_key) DO NOTHING`).run(id, request.key, request.fingerprint, request.actor, request.trigger,
      request.transport ?? 'web', request.ownerId, request.appId, request.chatId, request.parentId, request.threadId,
      Number(request.inThread), JSON.stringify(request.bots), JSON.stringify(request.users), request.text, request.textHash, now)
    return id
  }

  return {
    get, find,
    unknownCount() {
      if (!present) return 0
      return db.prepare("SELECT count(*) AS n FROM sends WHERE status='unknown' OR recall_status='unknown'").get().n
    },
    list(limit) {
      return db.prepare(`SELECT send_id, actor, trigger, transport, status, chat_id, parent_id, message_id,
        created_at, sent_at, reason, copy_status, recall_status FROM sends ORDER BY rowid DESC LIMIT ?`).all(limit)
    },
    prune(now) {
      db.prepare(`UPDATE sends SET text=NULL WHERE text IS NOT NULL AND created_at<=?`).run(now - 90 * 24 * hour)
      db.prepare(`UPDATE sends SET status='failed', reason='expired'
        WHERE status='pending_confirm' AND created_at<=?`).run(now - 30 * 60_000)
    },
    create(request, now, limits, botLimit) {
      return transaction(db, () => {
        const id = insert(request, now)
        const row = find(request.key)
        if (row.send_id !== id || !botLimit) return { row }
        const claimed = claim(id, now, limits, botLimit)
        return { row: claimed ?? get(id), claimed }
      })
    },
    confirm(id, now, limits) {
      return transaction(db, () => claim(id, now, limits))
    },
    finish(id, result, now) {
      db.prepare(`UPDATE sends SET status=?, reason=?, internal_id=?, message_id=?, sent_at=?,
        copy_status=CASE WHEN trigger='bots' AND ?='sent' THEN 'pending' END
        WHERE send_id=? AND status='unknown'`).run(result.status, result.reason ?? null, result.internalId ?? null,
        result.messageId ?? null, result.status === 'sent' ? now : null, result.status, id)
    },
    copied(id, ok) {
      db.prepare('UPDATE sends SET copy_status=? WHERE send_id=?').run(ok ? 'sent' : 'failed', id)
    },
    claimRecall(id) {
      const claimed = db.prepare(`UPDATE sends SET recall_status='unknown'
        WHERE send_id=? AND status='sent' AND recall_status IS NULL`).run(id)
      if (!claimed.changes) throw new InputError('该发送记录无法再次撤回。')
    },
    finishRecall(id, status, now) {
      db.prepare('UPDATE sends SET recall_status=?, recalled_at=? WHERE send_id=?')
        .run(status, status === 'recalled' ? now : null, id)
    }
  }
}
