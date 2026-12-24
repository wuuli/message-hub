import { DEFAULT_SUBSCRIPTION_GC } from './config.mjs'
import {
  ACTIVE_STATUSES, DAY_MS, EXPIRING_WARN_MS, HOUR_MS, RETIRED_STATUSES,
  effectiveStatus, sanitizeErrorText
} from './subscriptions.mjs'

export const DELIVERY_ERROR_MIN_SPAN_MS = 12 * HOUR_MS
export const INBOX_CLOSED_CHAT_GRACE_MS = 72 * HOUR_MS
export const DOC_ERROR_MIN_SPAN_MS = Math.round(3.8 * HOUR_MS)
export const DOC_ERROR_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  120 * 60_000
]
export const ITEM_MISSING_THRESHOLD = 3
export const ITEM_MISSING_MIN_SPAN_MS = 18 * HOUR_MS

const CLOSED_ITEM_STATUSES = new Set(['done', 'cancelled', 'canceled'])
const DOC_INACCESSIBLE_CODES = new Set([
  1061004, 1061005, 1061007, 1061045, 1202001, 1202003,
  1770002, 1770032, 1254040, 131006, 1062004,
  91403, 91404, 230002, 230013, 230027
])

const AUTH_ERROR_RE = /(?:invalid_grant|USER_TOKEN_EXPIRED|user_unauthorized|\b99991668\b|\b99991677\b|\b99991663\b|token\s*expired|not\s*logged\s*in|login\s*required|needs?_login|re-?login|登录失效|未登录|令牌.*过期|授权.*失效)/i
const AUTH_SCOPE_RE = /(?:missing_scope|token_scope_insufficient|app_scope_not_applied|\b99991672\b|缺少只读权限)/i
const RATE_LIMIT_RE = /(?:rate[_ ]?limit|too many requests|\b429\b|\b99991400\b)/i
const DOC_INACCESSIBLE_RE = /(?:\b(?:1061004|1061005|1061007|1061045|1202001|1202003|1770002|1770032|1254040|131006|1062004|91403|91404|230002|230013|230027)\b|file deleted|doc(?:ument)? not found|node not found|no permission|not in chat|chat dissolved|forbidden)/i
const DELIVERY_TRANSIENT_RE = /(?:offline|unreachable|ECONNREFUSED|ETIMEDOUT|ECONNRESET|timed?\s*out|runtime.{0,30}(?:restart|unavailable))/i
const TARGET_GONE_RE = /(?:\b(?:chat|conversation|session)\b.{0,90}\bclosed\b|\bclosed\b.{0,50}\b(?:chat|conversation|session)\b|\bhas no chat chat:[0-9a-f-]+ that takes mail\b|会话已关闭|target bot not found|target chat closed|bot.{0,40}not found|bot_not_found|chat_closed|target_gone)/i

function errorText(error) {
  if (typeof error === 'string') return error
  if (!error || typeof error !== 'object') return String(error ?? '')
  return [error.message, error.detail, error.stderr, error.code, error.subtype, error.upstreamCode, error.httpStatus, error.status, error.reason]
    .filter((item) => item != null)
    .join(' ')
}

export function classifyDocError(error) {
  if (error?.errorKind && ['auth', 'auth_scope', 'rate_limit', 'doc_inaccessible', 'transient'].includes(error.errorKind)) {
    return error.errorKind
  }
  const text = errorText(error)
  const upstreamCode = Number(error?.upstreamCode ?? error?.code)
  const httpStatus = Number(error?.httpStatus ?? error?.status)
  if (error?.kind === 'auth' || AUTH_ERROR_RE.test(text)) return 'auth'
  if (error?.kind === 'permissions' || error?.kind === 'auth_scope' || upstreamCode === 99991672 || AUTH_SCOPE_RE.test(text)) return 'auth_scope'
  if (error?.outcome === 'rate_limit' || upstreamCode === 99991400 || httpStatus === 429 || RATE_LIMIT_RE.test(text)) {
    return 'rate_limit'
  }
  if (error?.kind === 'doc_inaccessible' || DOC_INACCESSIBLE_CODES.has(upstreamCode) ||
      httpStatus === 403 || httpStatus === 404 || DOC_INACCESSIBLE_RE.test(text)) {
    return 'doc_inaccessible'
  }
  return 'transient'
}

export function classifyDeliveryError(error) {
  if (error?.errorKind && ['target_gone', 'rate_limit', 'transient'].includes(error.errorKind)) {
    return error.errorKind
  }
  const text = errorText(error)
  const httpStatus = Number(error?.httpStatus ?? error?.status)
  if (error?.outcome === 'rate_limit' || httpStatus === 429 || RATE_LIMIT_RE.test(text)) return 'rate_limit'
  if (DELIVERY_TRANSIENT_RE.test(text)) return 'transient'
  if (error?.kind === 'target_gone' || TARGET_GONE_RE.test(text)) return 'target_gone'
  return 'transient'
}

export function nextDocErrorBackoffMs(consecutiveCount) {
  const index = Math.max(0, Math.min(consecutiveCount - 1, DOC_ERROR_BACKOFF_MS.length - 1))
  return DOC_ERROR_BACKOFF_MS[index]
}

export function recordDeliveryOutcome(store, subscriptionId, outcome, {
  now = Date.now(),
  settings = DEFAULT_SUBSCRIPTION_GC,
  actor = 'daemon',
  skipSnapshot = false
} = {}) {
  const cfg = { ...DEFAULT_SUBSCRIPTION_GC, ...settings }
  const db = store._db
  const result = store._write(() => {
    const row = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(subscriptionId)
    if (!row || !ACTIVE_STATUSES.includes(row.status)) {
      return { found: false, retired: false, errorKind: null }
    }
    if (outcome?.ok) {
      db.prepare(`
        UPDATE subscriptions SET
          consecutive_delivery_errors = 0,
          first_delivery_error_at = NULL,
          last_error = NULL,
          last_error_kind = NULL,
          last_delivered_at = ?,
          last_activity_at = MAX(last_activity_at, ?),
          updated_at = ?
        WHERE id = ?
      `).run(now, now, now, row.id)
      store._writeAudit({
        atMs: now,
        subscriptionId: row.id,
        legacyId: row.legacy_id,
        botId: row.bot_id,
        kind: row.kind,
        target: row.target,
        action: 'delivered',
        actor,
        detail: outcome.detail ?? {}
      })
      return { found: true, ok: true, retired: false, errorKind: null, consecutiveErrors: 0, firstErrorAt: null }
    }

    const errorKind = outcome?.errorKind ?? classifyDeliveryError(outcome?.error ?? outcome)
    const sanitized = sanitizeErrorText(outcome?.error ?? outcome?.reason ?? errorKind)
    if (errorKind !== 'target_gone') {
      db.prepare(`
        UPDATE subscriptions SET
          last_error = ?,
          last_error_kind = ?,
          updated_at = ?
        WHERE id = ?
      `).run(sanitized, errorKind, now, row.id)
      store._writeAudit({
        atMs: now,
        subscriptionId: row.id,
        legacyId: row.legacy_id,
        botId: row.bot_id,
        kind: row.kind,
        target: row.target,
        action: 'delivery_failed',
        actor,
        detail: { errorKind, consecutiveErrors: row.consecutive_delivery_errors }
      })
      return {
        found: true,
        ok: false,
        retired: false,
        errorKind,
        consecutiveErrors: row.consecutive_delivery_errors,
        firstErrorAt: row.first_delivery_error_at
      }
    }

    const nextCount = (row.consecutive_delivery_errors ?? 0) + 1
    const firstAt = row.first_delivery_error_at ?? now
    const spanMs = now - firstAt
    const shouldRetire = nextCount >= cfg.deliveryErrorThreshold && spanMs >= DELIVERY_ERROR_MIN_SPAN_MS

    if (shouldRetire) {
      const reason = `target_gone ${nextCount}x over ${Math.round(spanMs / HOUR_MS)}h`
      db.prepare(`
        UPDATE subscriptions SET
          status = 'retired_target_gone',
          consecutive_delivery_errors = ?,
          first_delivery_error_at = ?,
          last_error = ?,
          last_error_kind = 'target_gone',
          updated_at = ?,
          retired_at = ?,
          retired_reason = ?
        WHERE id = ?
      `).run(nextCount, firstAt, sanitized, now, now, reason, row.id)
      store._writeAudit({
        atMs: now,
        subscriptionId: row.id,
        legacyId: row.legacy_id,
        botId: row.bot_id,
        kind: row.kind,
        target: row.target,
        action: 'retired',
        actor,
        detail: { status: 'retired_target_gone', retiredReason: reason, consecutiveErrors: nextCount }
      })
      return { found: true, ok: false, retired: true, errorKind, consecutiveErrors: nextCount, firstErrorAt: firstAt }
    }

    db.prepare(`
      UPDATE subscriptions SET
        consecutive_delivery_errors = ?,
        first_delivery_error_at = ?,
        last_error = ?,
        last_error_kind = 'target_gone',
        updated_at = ?
      WHERE id = ?
    `).run(nextCount, firstAt, sanitized, now, row.id)
    store._writeAudit({
      atMs: now,
      subscriptionId: row.id,
      legacyId: row.legacy_id,
      botId: row.bot_id,
      kind: row.kind,
      target: row.target,
      action: 'delivery_failed',
      actor,
      detail: { errorKind, consecutiveErrors: nextCount }
    })
    return { found: true, ok: false, retired: false, errorKind, consecutiveErrors: nextCount, firstErrorAt: firstAt }
  })

  if (result.retired && !skipSnapshot) {
    store.writeSnapshot(now, { silentWarnDays: cfg.silentWarnDays })
  }
  return result
}

async function verifyUserAuth(checkAuth) {
  if (typeof checkAuth !== 'function') return false
  try {
    const reply = await checkAuth()
    if (reply === true) return true
    if (reply && typeof reply === 'object') {
      if (reply.valid === false || reply.ok === false) return false
      return Boolean(reply.valid === true || reply.ok === true || reply.ownerId)
    }
    return false
  } catch {
    return false
  }
}

export async function recordDocPollBatch(store, results, {
  now = Date.now(),
  settings = DEFAULT_SUBSCRIPTION_GC,
  checkAuth = null,
  totalActiveDocSubs = null,
  globalErrorRatio = null,
  actor = 'daemon',
  skipSnapshot = false
} = {}) {
  const cfg = { ...DEFAULT_SUBSCRIPTION_GC, ...settings }
  const db = store._db
  const classified = results.map((entry) => ({
    ...entry,
    errorKind: entry.ok ? null : (entry.errorKind ?? classifyDocError(entry.error ?? entry))
  }))

  const inaccessibleCount = classified.filter((entry) => !entry.ok && entry.errorKind === 'doc_inaccessible').length
  const totalErrorCount = classified.filter((entry) => !entry.ok).length
  const activeCount = Math.max(totalActiveDocSubs ?? 0, classified.length)
  const systemicGuardTripped = (globalErrorRatio != null && globalErrorRatio >= 0.5) ||
    (activeCount >= 4 && totalErrorCount * 2 >= activeCount)

  // Determine whether any row is ready to cross the retirement gate so auth check runs outside SQLite tx.
  let needsAuthCheck = false
  if (!systemicGuardTripped && inaccessibleCount > 0) {
    for (const entry of classified) {
      if (entry.ok || entry.errorKind !== 'doc_inaccessible') continue
      const row = db.prepare('SELECT status, consecutive_doc_errors, first_doc_error_at FROM subscriptions WHERE id = ?')
        .get(entry.subscriptionId)
      if (!row || !ACTIVE_STATUSES.includes(row.status)) continue
      const nextCount = (row.consecutive_doc_errors ?? 0) + 1
      const firstAt = row.first_doc_error_at ?? now
      if (nextCount >= cfg.docErrorThreshold && (now - firstAt) >= DOC_ERROR_MIN_SPAN_MS) {
        needsAuthCheck = true
        break
      }
    }
  }

  let authValid = null
  let authGuardTripped = false
  if (needsAuthCheck) {
    authValid = await verifyUserAuth(checkAuth)
    if (!authValid) authGuardTripped = true
  }

  const retiredIds = []
  const updatedIds = []
  const skippedIds = []

  store._write(() => {
    for (const entry of classified) {
      const row = db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(entry.subscriptionId)
      if (!row || !ACTIVE_STATUSES.includes(row.status)) continue

      if (entry.ok) {
        if (entry.preserveDeliveryError) {
          db.prepare(`
            UPDATE subscriptions SET
              consecutive_doc_errors = 0,
              first_doc_error_at = NULL,
              last_checked_at = ?,
              updated_at = ?
            WHERE id = ?
          `).run(now, now, row.id)
        } else {
          db.prepare(`
            UPDATE subscriptions SET
              consecutive_doc_errors = 0,
              first_doc_error_at = NULL,
              last_error = NULL,
              last_error_kind = NULL,
              last_checked_at = ?,
              updated_at = ?
            WHERE id = ?
          `).run(now, now, row.id)
        }
        if (store._hasDocTable && row.kind === 'doc') {
          db.prepare('UPDATE doc_subscription_state SET next_poll_at = 0 WHERE subscription_id = ?').run(row.id)
        }
        updatedIds.push(row.id)
        continue
      }

      const sanitized = sanitizeErrorText(entry.error ?? entry.reason ?? entry.errorKind)

      if (entry.errorKind !== 'doc_inaccessible') {
        // auth / auth_scope / rate_limit / transient NEVER increment consecutive_doc_errors.
        db.prepare(`
          UPDATE subscriptions SET
            last_error = ?,
            last_error_kind = ?,
            last_checked_at = ?,
            updated_at = ?
          WHERE id = ?
        `).run(sanitized, entry.errorKind, now, now, row.id)
        updatedIds.push(row.id)
        continue
      }

      if (systemicGuardTripped) {
        skippedIds.push(row.id)
        continue
      }

      const nextCount = (row.consecutive_doc_errors ?? 0) + 1
      const firstAt = row.first_doc_error_at ?? now
      const spanMs = now - firstAt
      const readyToRetire = nextCount >= cfg.docErrorThreshold && spanMs >= DOC_ERROR_MIN_SPAN_MS

      if (readyToRetire) {
        if (!authValid) {
          db.prepare(`
            UPDATE subscriptions SET
              last_error = ?,
              last_error_kind = 'auth',
              last_checked_at = ?,
              updated_at = ?
            WHERE id = ?
          `).run('auth check failed before doc_inaccessible retirement', now, now, row.id)
          skippedIds.push(row.id)
          continue
        }
        const reason = `doc_inaccessible ${nextCount}x over ${(spanMs / HOUR_MS).toFixed(1)}h`
        db.prepare(`
          UPDATE subscriptions SET
            status = 'retired_doc_inaccessible',
            consecutive_doc_errors = ?,
            first_doc_error_at = ?,
            last_error = ?,
            last_error_kind = 'doc_inaccessible',
            last_checked_at = ?,
            updated_at = ?,
            retired_at = ?,
            retired_reason = ?
          WHERE id = ?
        `).run(nextCount, firstAt, sanitized, now, now, now, reason, row.id)
        store._writeAudit({
          atMs: now,
          subscriptionId: row.id,
          legacyId: row.legacy_id,
          botId: row.bot_id,
          kind: row.kind,
          target: row.target,
          action: 'retired',
          actor,
          detail: { status: 'retired_doc_inaccessible', retiredReason: reason, consecutiveErrors: nextCount }
        })
        retiredIds.push(row.id)
        continue
      }

      const nextPollAt = now + nextDocErrorBackoffMs(nextCount)
      db.prepare(`
        UPDATE subscriptions SET
          consecutive_doc_errors = ?,
          first_doc_error_at = ?,
          last_error = ?,
          last_error_kind = 'doc_inaccessible',
          last_checked_at = ?,
          updated_at = ?
        WHERE id = ?
      `).run(nextCount, firstAt, sanitized, now, now, row.id)
      if (store._hasDocTable && row.kind === 'doc') {
        db.prepare('UPDATE doc_subscription_state SET next_poll_at = ? WHERE subscription_id = ?')
          .run(nextPollAt, row.id)
      }
      updatedIds.push(row.id)
    }
  })

  if (retiredIds.length > 0 && !skipSnapshot) {
    store.writeSnapshot(now, { silentWarnDays: cfg.silentWarnDays })
  }

  return {
    systemicGuardTripped,
    authGuardTripped,
    authValid,
    retiredIds,
    updatedIds,
    skippedIds
  }
}

export async function recordDocPollOutcome(store, subscriptionId, outcome, options = {}) {
  return recordDocPollBatch(store, [{ subscriptionId, ...outcome }], options)
}

export async function runSubscriptionGc({
  state,
  settings = DEFAULT_SUBSCRIPTION_GC,
  now = Date.now(),
  dryRun = false,
  actor = 'gc',
  orca = null,
  log = () => {}
} = {}) {
  const cfg = { ...DEFAULT_SUBSCRIPTION_GC, ...settings }
  const report = {
    dryRun,
    at: new Date(now).toISOString(),
    expired: [],
    itemClosedMarked: [],
    itemReopenedCleared: [],
    retiredItemClosed: [],
    retiredTargetGone: [],
    purged: [],
    inboxPurgedCount: 0,
    auditPurgedCount: 0,
    expiring48h: [],
    silent30d: []
  }

  if (!state?.subscriptions?.v2) return report
  const store = state.subscriptions
  const db = store._db
  const retiredInDryRun = new Set()
  let mutated = false

  // Layer 1: TTL expiration (soft-retire, never delete immediately).
  const ttlDue = db.prepare(`
    SELECT id, legacy_id, bot_id, kind, target FROM subscriptions
    WHERE status IN ('active', 'paused') AND expires_at IS NOT NULL AND expires_at <= ?
    ORDER BY id
  `).all(now)
  for (const row of ttlDue) {
    report.expired.push({ id: row.id, legacyId: row.legacy_id, kind: row.kind, target: row.target })
    retiredInDryRun.add(row.id)
  }
  if (!dryRun && ttlDue.length > 0) {
    store._write(() => {
      const update = db.prepare(`
        UPDATE subscriptions
        SET status = 'expired', updated_at = ?, retired_at = ?, retired_reason = 'ttl_expired'
        WHERE id = ? AND status IN ('active', 'paused')
      `)
      for (const row of ttlDue) {
        if (update.run(now, now, row.id).changes) {
          mutated = true
          store._writeAudit({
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
      }
    })
  }

  // Layer 2: Bound local Orca item closure linkage (skip cross-machine delivery_on IS NOT NULL).
  if (typeof orca?.showItem === 'function') {
    const itemBound = db.prepare(`
      SELECT * FROM subscriptions
      WHERE status IN ('active', 'paused')
        AND delivery_item IS NOT NULL
        AND delivery_on IS NULL
      ORDER BY id
    `).all().filter((row) => !retiredInDryRun.has(row.id))

    const uniqueItems = [...new Set(itemBound.map((row) => row.delivery_item))]
    const itemResults = new Map()
    for (const itemNumber of uniqueItems) {
      try {
        itemResults.set(itemNumber, await orca.showItem(itemNumber))
      } catch {
        itemResults.set(itemNumber, { ok: false, permanentMissing: false, reason: 'exception' })
      }
    }

    const graceMs = cfg.itemClosedGraceDays * DAY_MS
    const minBufferStart = now - Math.max(0, cfg.itemClosedGraceDays - 1) * DAY_MS
    const actions = []

    for (const row of itemBound) {
      const res = itemResults.get(row.delivery_item)
      if (!res) continue
      if (!res.ok) {
        if (res.permanentMissing) {
          const nextCount = (row.consecutive_delivery_errors ?? 0) + 1
          const firstAt = row.first_delivery_error_at ?? now
          const spanMs = now - firstAt
          if (nextCount >= ITEM_MISSING_THRESHOLD && spanMs >= ITEM_MISSING_MIN_SPAN_MS) {
            actions.push({ type: 'retire_missing', row, nextCount, firstAt })
            report.retiredTargetGone.push({
              id: row.id, legacyId: row.legacy_id, kind: row.kind,
              reason: `item #${row.delivery_item} permanently missing`
            })
            retiredInDryRun.add(row.id)
          } else {
            actions.push({ type: 'mark_missing', row, nextCount, firstAt })
          }
        }
        continue
      }

      if (CLOSED_ITEM_STATUSES.has(res.status)) {
        let closedSince = row.item_closed_since
        if (closedSince == null) {
          closedSince = res.closedAt != null ? Math.max(res.closedAt, minBufferStart) : now
        }
        if ((now - closedSince) >= graceMs) {
          const reason = `item #${row.delivery_item} ${res.status} + ${cfg.itemClosedGraceDays}d grace`
          actions.push({ type: 'retire_closed', row, closedSince, reason })
          report.retiredItemClosed.push({
            id: row.id, legacyId: row.legacy_id, kind: row.kind,
            itemNumber: row.delivery_item, status: res.status, reason
          })
          retiredInDryRun.add(row.id)
        } else if (row.item_closed_since == null) {
          actions.push({ type: 'mark_closed', row, closedSince })
          report.itemClosedMarked.push({
            id: row.id, legacyId: row.legacy_id, itemNumber: row.delivery_item,
            closedSince: new Date(closedSince).toISOString()
          })
        }
      } else if (row.item_closed_since != null || row.last_error_kind === 'item_missing') {
        actions.push({ type: 'clear_closed', row })
        report.itemReopenedCleared.push({ id: row.id, legacyId: row.legacy_id, itemNumber: row.delivery_item })
      }
    }

    if (!dryRun && actions.length > 0) {
      store._write(() => {
        for (const item of actions) {
          const { row } = item
          if (item.type === 'retire_closed') {
            db.prepare(`
              UPDATE subscriptions SET
                status = 'retired_item_closed',
                item_closed_since = ?,
                updated_at = ?,
                retired_at = ?,
                retired_reason = ?
              WHERE id = ?
            `).run(item.closedSince, now, now, item.reason, row.id)
            store._writeAudit({
              atMs: now,
              subscriptionId: row.id,
              legacyId: row.legacy_id,
              botId: row.bot_id,
              kind: row.kind,
              target: row.target,
              action: 'retired',
              actor,
              detail: { status: 'retired_item_closed', retiredReason: item.reason, itemNumber: row.delivery_item }
            })
            mutated = true
          } else if (item.type === 'mark_closed') {
            db.prepare('UPDATE subscriptions SET item_closed_since = ?, updated_at = ? WHERE id = ?')
              .run(item.closedSince, now, row.id)
          } else if (item.type === 'clear_closed') {
            db.prepare(`
              UPDATE subscriptions SET
                item_closed_since = NULL,
                consecutive_delivery_errors = CASE WHEN last_error_kind = 'item_missing' THEN 0 ELSE consecutive_delivery_errors END,
                first_delivery_error_at = CASE WHEN last_error_kind = 'item_missing' THEN NULL ELSE first_delivery_error_at END,
                last_error = CASE WHEN last_error_kind = 'item_missing' THEN NULL ELSE last_error END,
                last_error_kind = CASE WHEN last_error_kind = 'item_missing' THEN NULL ELSE last_error_kind END,
                updated_at = ?
              WHERE id = ?
            `).run(now, row.id)
          } else if (item.type === 'mark_missing') {
            db.prepare(`
              UPDATE subscriptions SET
                consecutive_delivery_errors = ?,
                first_delivery_error_at = ?,
                last_error = ?,
                last_error_kind = 'item_missing',
                updated_at = ?
              WHERE id = ?
            `).run(item.nextCount, item.firstAt, `item #${row.delivery_item} not found`, now, row.id)
          } else if (item.type === 'retire_missing') {
            const reason = `item #${row.delivery_item} permanently missing`
            db.prepare(`
              UPDATE subscriptions SET
                status = 'retired_target_gone',
                consecutive_delivery_errors = ?,
                first_delivery_error_at = ?,
                last_error = ?,
                last_error_kind = 'item_missing',
                updated_at = ?,
                retired_at = ?,
                retired_reason = ?
              WHERE id = ?
            `).run(item.nextCount, item.firstAt, reason, now, now, reason, row.id)
            store._writeAudit({
              atMs: now,
              subscriptionId: row.id,
              legacyId: row.legacy_id,
              botId: row.bot_id,
              kind: row.kind,
              target: row.target,
              action: 'retired',
              actor,
              detail: { status: 'retired_target_gone', retiredReason: reason, itemNumber: row.delivery_item }
            })
            mutated = true
          }
        }
      })
    }
  }

  // Layer 3A: inbox_wake closed_chat >= 72h retirement (unclaimed is warning-only).
  const closedWakes = db.prepare(`
    SELECT bot_id, problem${store._hasProblemSince ? ', problem_since' : ''}
    FROM subscription_wakes
    WHERE problem = 'closed_chat'
  `).all()

  for (const wake of closedWakes) {
    const since = wake.problem_since ?? null
    if (since == null) {
      if (!dryRun && store._hasProblemSince) {
        store._write(() => {
          db.prepare("UPDATE subscription_wakes SET problem_since = ? WHERE bot_id = ? AND problem = 'closed_chat' AND problem_since IS NULL")
            .run(now, wake.bot_id)
        })
      }
      continue
    }
    if ((now - since) < INBOX_CLOSED_CHAT_GRACE_MS) continue
    const victims = db.prepare(`
      SELECT id, legacy_id, bot_id, kind, target FROM subscriptions
      WHERE bot_id = ? AND delivery_mode = 'inbox_wake' AND status IN ('active', 'paused')
      ORDER BY id
    `).all(wake.bot_id).filter((row) => !retiredInDryRun.has(row.id))
    for (const row of victims) {
      const reason = 'inbox_wake closed_chat >= 72h'
      report.retiredTargetGone.push({ id: row.id, legacyId: row.legacy_id, kind: row.kind, reason })
      retiredInDryRun.add(row.id)
    }
    if (!dryRun && victims.length > 0) {
      store._write(() => {
        const update = db.prepare(`
          UPDATE subscriptions SET
            status = 'retired_target_gone',
            last_error = 'closed_chat',
            last_error_kind = 'target_gone',
            updated_at = ?,
            retired_at = ?,
            retired_reason = 'inbox_wake closed_chat >= 72h'
          WHERE id = ? AND status IN ('active', 'paused')
        `)
        for (const row of victims) {
          if (update.run(now, now, row.id).changes) {
            mutated = true
            store._writeAudit({
              atMs: now,
              subscriptionId: row.id,
              legacyId: row.legacy_id,
              botId: row.bot_id,
              kind: row.kind,
              target: row.target,
              action: 'retired',
              actor,
              detail: { status: 'retired_target_gone', retiredReason: 'inbox_wake closed_chat >= 72h' }
            })
          }
        }
      })
    }
  }

  // Layer 3B: Local direct_handoff target probing (bot removed or explicit chat closed).
  if (typeof orca?.listBots === 'function') {
    const directSubs = db.prepare(`
      SELECT * FROM subscriptions
      WHERE delivery_mode = 'direct_handoff'
        AND delivery_on IS NULL
        AND status IN ('active', 'paused')
      ORDER BY id
    `).all().filter((row) => !retiredInDryRun.has(row.id))

    if (directSubs.length > 0) {
      let botList = { ok: false, bots: [] }
      try {
        botList = await orca.listBots()
      } catch {
        botList = { ok: false, bots: [] }
      }
      if (botList.ok && botList.bots.length > 0) {
        const validBots = new Set(botList.bots.map(({ id }) => id))
        const chatsCache = new Map()
        for (const row of directSubs) {
          let targetError = null
          if (!validBots.has(row.bot_id)) {
            targetError = 'target bot not found'
          } else if (row.delivery_chat && row.delivery_chat !== 'home' && typeof orca.listBotChats === 'function') {
            if (!chatsCache.has(row.bot_id)) {
              try {
                chatsCache.set(row.bot_id, await orca.listBotChats(row.bot_id))
              } catch {
                chatsCache.set(row.bot_id, { ok: false, chats: [] })
              }
            }
            const chatRes = chatsCache.get(row.bot_id)
            if (chatRes?.ok) {
              const chat = chatRes.chats.find(({ id }) => id === row.delivery_chat)
              if (!chat || chat.closed) targetError = 'target chat closed or missing'
            }
          }
          if (!targetError) continue
          const nextCount = (row.consecutive_delivery_errors ?? 0) + 1
          const firstAt = row.first_delivery_error_at ?? now
          const wouldRetire = nextCount >= cfg.deliveryErrorThreshold && (now - firstAt) >= DELIVERY_ERROR_MIN_SPAN_MS
          if (dryRun) {
            if (wouldRetire) {
              report.retiredTargetGone.push({ id: row.id, legacyId: row.legacy_id, kind: row.kind, reason: targetError })
              retiredInDryRun.add(row.id)
            }
          } else {
            const outcome = recordDeliveryOutcome(store, row.id, {
              ok: false, errorKind: 'target_gone', error: targetError
            }, { now, settings: cfg, actor, skipSnapshot: true })
            if (outcome.retired) {
              mutated = true
              report.retiredTargetGone.push({ id: row.id, legacyId: row.legacy_id, kind: row.kind, reason: targetError })
            }
          }
        }
      }
    }
  }

  // Layer 4A: Physical purge of retired/expired subscriptions after purgeAfterDays (default 30d).
  const purgeCutoff = now - cfg.purgeAfterDays * DAY_MS
  const toPurge = db.prepare(`
    SELECT id, legacy_id, bot_id, kind, target, status, created_at, retired_at, retired_reason
    FROM subscriptions
    WHERE status IN (${RETIRED_STATUSES.map(() => '?').join(', ')})
      AND COALESCE(retired_at, updated_at) <= ?
    ORDER BY id
  `).all(...RETIRED_STATUSES, purgeCutoff)

  for (const row of toPurge) {
    report.purged.push({
      id: row.id,
      legacyId: row.legacy_id,
      kind: row.kind,
      status: row.status,
      retiredReason: row.retired_reason
    })
  }

  const auditCutoff = now - cfg.auditRetentionDays * DAY_MS

  if (dryRun) {
    report.inboxPurgedCount = db.prepare(`
      SELECT COUNT(*) AS count FROM subscription_inbox
      WHERE delivered_at IS NOT NULL AND delivered_at <= ?
    `).get(purgeCutoff)?.count ?? 0
    report.auditPurgedCount = store._hasAuditTable
      ? (db.prepare('SELECT COUNT(*) AS count FROM subscription_audit_log WHERE at_ms <= ?').get(auditCutoff)?.count ?? 0)
      : 0
  } else {
    store._write(() => {
      if (toPurge.length > 0) {
        const del = db.prepare('DELETE FROM subscriptions WHERE id = ?')
        for (const row of toPurge) {
          store._writeAudit({
            atMs: now,
            subscriptionId: row.id,
            legacyId: row.legacy_id,
            botId: row.bot_id,
            kind: row.kind,
            target: row.target,
            action: 'purged',
            actor,
            detail: {
              id: row.id,
              legacyId: row.legacy_id,
              botId: row.bot_id,
              kind: row.kind,
              target: row.target,
              status: row.status,
              retiredReason: row.retired_reason,
              createdAt: new Date(row.created_at).toISOString(),
              retiredAt: row.retired_at != null ? new Date(row.retired_at).toISOString() : null
            }
          })
          if (del.run(row.id).changes) mutated = true
        }
      }
      report.inboxPurgedCount = db.prepare(`
        DELETE FROM subscription_inbox WHERE delivered_at IS NOT NULL AND delivered_at <= ?
      `).run(purgeCutoff).changes
      if (store._hasAuditTable) {
        report.auditPurgedCount = db.prepare(`
          DELETE FROM subscription_audit_log WHERE at_ms <= ?
        `).run(auditCutoff).changes
      }
      state.set('lastSubscriptionGcAt', new Date(now).toISOString())
    })
  }

  // Layer 4B: Expiring within 48h & 30d silent warnings (NEVER auto-retire or delete silent subs!).
  const silentCutoffMs = cfg.silentWarnDays * DAY_MS
  const remainingActive = db.prepare(`
    SELECT id, legacy_id, bot_id, bot_name, kind, target, expires_at, created_at, started_at, last_activity_at, status
    FROM subscriptions
    WHERE status = 'active'
    ORDER BY id
  `).all().filter((row) => !retiredInDryRun.has(row.id) && effectiveStatus(row, now) === 'active')

  for (const row of remainingActive) {
    if (row.expires_at != null && row.expires_at > now && (row.expires_at - now) <= EXPIRING_WARN_MS) {
      report.expiring48h.push({
        id: row.id,
        legacyId: row.legacy_id,
        kind: row.kind,
        expiresAt: new Date(row.expires_at).toISOString()
      })
    }
    const activity = row.last_activity_at ?? row.created_at ?? row.started_at
    if ((now - activity) >= silentCutoffMs) {
      report.silent30d.push({
        id: row.id,
        legacyId: row.legacy_id,
        kind: row.kind,
        silentDays: Math.floor((now - activity) / DAY_MS)
      })
    }
  }

  if (!dryRun && mutated) {
    store.writeSnapshot(now, { silentWarnDays: cfg.silentWarnDays })
  }

  const changedCount = report.expired.length + report.retiredItemClosed.length +
    report.retiredTargetGone.length + report.purged.length
  if (!dryRun && changedCount > 0) {
    log(`订阅巡检完成：到期 ${report.expired.length}，事项完结退订 ${report.retiredItemClosed.length}，` +
      `目标失效熔断 ${report.retiredTargetGone.length}，归档清理 ${report.purged.length}。`)
  }
  return report
}
