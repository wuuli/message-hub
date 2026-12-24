import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { InputError } from './config.mjs'
import { isAutomationId } from './routes.mjs'
import { dedupeStrings, normalizeDocFilter } from './sources/lark-cli/doc-comments.mjs'
import {
  DOC_TYPES, canonicalizeDocFilter, extractWikiToken, sanitizeDocUrl
} from './sources/lark-cli/targets.mjs'
import { resolveSubscriptionTypes } from './subscription-cli.mjs'
import { ALL_STATUSES, NOTIFY_TYPES, RETIRED_STATUSES, effectiveStatus } from './subscriptions.mjs'

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function parseIsoMs(raw, fallback = null) {
  if (raw == null || raw === '') return fallback
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const parsed = Date.parse(String(raw))
  return Number.isFinite(parsed) ? parsed : fallback
}

function parseSubNumber(id) {
  const match = /^SUB-(\d+)$/i.exec(String(id ?? '').trim())
  return match ? Number(match[1]) : null
}

function sortFilenames(files) {
  return [...files].sort((left, right) => {
    const leftId = left.replace(/\.json$/i, '')
    const rightId = right.replace(/\.json$/i, '')
    const ln = parseSubNumber(leftId)
    const rn = parseSubNumber(rightId)
    if (ln !== null && rn !== null) return ln - rn
    if (ln !== null) return -1
    if (rn !== null) return 1
    return left.localeCompare(right)
  })
}

function writeJsonAtomic(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tempPath = join(dirname(targetPath), `.${randomUUID()}.tmp`)
  const body = `${JSON.stringify(data, null, 2)}\n`
  try {
    writeFileSync(tempPath, body, { flag: 'wx', mode: 0o600, flush: true })
    for (let attempt = 1; ; attempt += 1) {
      try {
        renameSync(tempPath, targetPath)
        return
      } catch (error) {
        const retryable = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
        if (!retryable || attempt >= 10) throw error
        Atomics.wait(SLEEP_BUFFER, 0, 0, 10 * attempt)
      }
    }
  } finally {
    try { unlinkSync(tempPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

function extractBotUuid(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return null
  const stripped = value.startsWith('bot:') ? value.slice(4).trim() : value
  return isAutomationId(stripped) ? stripped.toLowerCase() : null
}

export function mapLegacyJsonToRecord(legacy, { botNameMap = new Map(), now = Date.now() } = {}) {
  if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy)) {
    throw new InputError('订阅 JSON 必须是一个对象。')
  }
  const legacyId = typeof legacy.id === 'string' && legacy.id.trim() ? legacy.id.trim().toUpperCase() : null
  const botId = extractBotUuid(legacy.subscriber?.botId ?? legacy.subscriber?.bot)
  if (!botId) {
    throw new InputError(`${legacyId ?? '(unknown)'}: 缺少有效的 subscriber.botId / bot UUID。`)
  }

  const rawBotName = typeof legacy.subscriber?.botName === 'string' && legacy.subscriber.botName.trim()
    ? legacy.subscriber.botName.trim()
    : null
  const mappedBotName = botNameMap.get(botId) ?? null
  const botName = rawBotName ?? mappedBotName ?? null
  const enrichedBotName = !rawBotName && Boolean(mappedBotName)

  const deliveryOn = typeof legacy.subscriber?.on === 'string' && legacy.subscriber.on.trim()
    ? legacy.subscriber.on.trim()
    : null
  const rawItem = legacy.subscriber?.itemNumber ?? legacy.subscriber?.item
  const parsedItem = rawItem != null && rawItem !== '' && /^[1-9]\d*$/.test(String(rawItem).trim())
    ? Number(String(rawItem).trim())
    : null
  // Remote (--on) targets cannot accept --item.
  const deliveryItem = deliveryOn ? null : parsedItem

  const rawChat = typeof legacy.subscriber?.chat === 'string' && legacy.subscriber.chat.trim()
    ? legacy.subscriber.chat.trim()
    : null
  let deliveryChat
  if (deliveryItem != null) {
    deliveryChat = null
  } else if (!rawChat || rawChat.toLowerCase() === 'home') {
    deliveryChat = 'home'
  } else {
    deliveryChat = rawChat.startsWith('chat:') ? rawChat.slice(5).toLowerCase() : rawChat
  }

  const rawNotifyType = String(legacy.notifyType ?? 'handoff').trim()
  const notifyType = NOTIFY_TYPES.includes(rawNotifyType) ? rawNotifyType : 'handoff'
  const extraNote = typeof legacy.extraNote === 'string' && legacy.extraNote.trim()
    ? legacy.extraNote.trim()
    : null

  const docToken = typeof legacy.target?.docToken === 'string' && legacy.target.docToken.trim()
    ? legacy.target.docToken.trim()
    : null
  if (!docToken) {
    throw new InputError(`${legacyId ?? '(unknown)'}: 缺少 target.docToken。`)
  }
  const rawDocType = String(legacy.target?.docType ?? 'docx').trim().toLowerCase()
  const docType = DOC_TYPES.includes(rawDocType) ? rawDocType : 'docx'
  const rawDocUrl = typeof legacy.target?.docUrl === 'string' ? legacy.target.docUrl.trim() : ''
  const docUrl = sanitizeDocUrl(rawDocUrl) || rawDocUrl
  const explicitWikiToken = typeof legacy.target?.wikiToken === 'string' && legacy.target.wikiToken.trim()
    ? legacy.target.wikiToken.trim()
    : null
  const inferredWikiToken = explicitWikiToken ? null : extractWikiToken(rawDocUrl)
  const wikiToken = explicitWikiToken ?? inferredWikiToken ?? null
  const docTitle = typeof legacy.target?.docTitle === 'string' && legacy.target.docTitle.trim()
    ? legacy.target.docTitle.trim()
    : docToken
  const sheetId = typeof legacy.target?.sheetId === 'string' && legacy.target.sheetId.trim()
    ? legacy.target.sheetId.trim()
    : null

  const filter = canonicalizeDocFilter(legacy.filter)
  const topNote = typeof legacy.note === 'string' && legacy.note.trim() ? legacy.note.trim() : ''
  const filterNote = typeof filter.note === 'string' && filter.note.trim() ? filter.note.trim() : ''
  const note = topNote || filterNote
  if (Object.hasOwn(filter, 'note')) {
    if (note) filter.note = note
    else delete filter.note
  }
  const includeFields = Array.isArray(legacy.includeFields) ? [...legacy.includeFields] : null
  const types = resolveSubscriptionTypes('doc', undefined, normalizeDocFilter(filter))

  const createdAt = parseIsoMs(legacy.createdAt, now)
  const expiresAt = parseIsoMs(legacy.expiresAt, null)
  const lastCheckedAt = parseIsoMs(legacy.lastCheckedAt, null)
  const lastDeliveredAt = parseIsoMs(legacy.lastDeliveredAt, null)
  const lastActivityAt = Math.max(createdAt, lastDeliveredAt ?? 0)
  const updatedAt = Math.max(createdAt, lastCheckedAt ?? 0, lastDeliveredAt ?? 0)

  const rawStatus = typeof legacy.status === 'string' ? legacy.status.trim() : ''
  const isExpiredByTime = expiresAt != null && expiresAt <= now
  let status
  if (legacy.active === false) {
    if (rawStatus === 'expired' || isExpiredByTime) status = 'expired'
    else if (RETIRED_STATUSES.includes(rawStatus)) status = rawStatus
    else status = 'paused'
  } else if (RETIRED_STATUSES.includes(rawStatus)) {
    status = rawStatus
  } else if (rawStatus === 'paused' || rawStatus === 'disabled' || rawStatus === 'inactive') {
    status = isExpiredByTime ? 'expired' : 'paused'
  } else if (isExpiredByTime) {
    status = 'expired'
  } else {
    status = 'active'
  }

  const retiredAt = RETIRED_STATUSES.includes(status)
    ? (status === 'expired' && isExpiredByTime ? expiresAt : now)
    : null
  const retiredReason = status === 'expired'
    ? 'ttl_expired'
    : RETIRED_STATUSES.includes(status)
      ? 'imported_retired'
      : null

  const docSnapshot = legacy.docSnapshot ? structuredClone(legacy.docSnapshot) : null
  const shareSnapshot = Array.isArray(legacy.shareSnapshot)
    ? [...legacy.shareSnapshot]
    : Array.isArray(legacy.docSnapshot?.members)
      ? [...legacy.docSnapshot.members]
      : null
  const bodyRevisionState = legacy.bodyRevisionState
    ? structuredClone(legacy.bodyRevisionState)
    : legacy.revisionSnapshot
      ? structuredClone(legacy.revisionSnapshot)
      : null
  const replyEditSnapshot = legacy.replyEditSnapshot ? structuredClone(legacy.replyEditSnapshot) : null
  const reactionSnapshot = legacy.reactionSnapshot ? structuredClone(legacy.reactionSnapshot) : null
  const cellSnapshot = legacy.cellSnapshot ? structuredClone(legacy.cellSnapshot) : null

  return {
    record: {
      legacyId,
      botId,
      botName,
      target: docToken,
      types,
      expiresAt,
      note,
      deliveryMode: 'direct_handoff',
      deliveryOn,
      deliveryChat,
      deliveryItem,
      notifyType,
      extraNote,
      status,
      createdAt,
      updatedAt,
      lastCheckedAt,
      lastDeliveredAt,
      lastActivityAt,
      lastError: typeof legacy.lastError === 'string' && legacy.lastError.trim() ? legacy.lastError.trim() : null,
      retiredAt,
      retiredReason,
      doc: {
        docToken,
        docType,
        wikiToken,
        docUrl,
        docTitle,
        sheetId,
        filter,
        includeFields,
        seenCommentIds: dedupeStrings(legacy.seenCommentIds ?? []),
        seenReplyIds: dedupeStrings(legacy.seenReplyIds ?? []),
        replyEditSnapshot,
        docSnapshot,
        shareSnapshot,
        bodyRevisionState,
        reactionSnapshot,
        cellSnapshot,
        nextPollAt: 0
      }
    },
    meta: {
      enrichedBotName,
      extractedWikiToken: Boolean(inferredWikiToken),
      snapshots: {
        replyEditSnapshot: replyEditSnapshot != null,
        docSnapshot: docSnapshot != null,
        shareSnapshot: shareSnapshot != null,
        bodyRevisionState: bodyRevisionState != null,
        reactionSnapshot: reactionSnapshot != null,
        cellSnapshot: cellSnapshot != null
      }
    }
  }
}

export function mapStoreRowToLegacyJson(row, { now = null } = {}) {
  const doc = row.docState ?? {}
  const id = row.legacy_id || `SUB-MH-${row.id}`
  const status = now != null ? effectiveStatus(row, now) : (row.status ?? 'active')
  const active = status === 'active'
  const filter = canonicalizeDocFilter(doc.filter)
  if (Object.hasOwn(filter, 'note')) {
    if (row.note) filter.note = row.note
    else delete filter.note
  }
  const out = {
    id,
    active,
    status,
    createdAt: new Date(row.created_at ?? row.started_at).toISOString(),
    expiresAt: row.expires_at != null ? new Date(row.expires_at).toISOString() : null,
    subscriber: {
      bot: row.bot_id,
      botId: `bot:${row.bot_id}`,
      ...(row.bot_name ? { botName: row.bot_name } : {}),
      ...(row.delivery_on ? { on: row.delivery_on } : {}),
      chat: row.delivery_chat ?? 'home',
      itemNumber: row.delivery_on ? null : (row.delivery_item ?? null)
    },
    target: {
      docUrl: doc.docUrl ?? '',
      docToken: doc.docToken ?? row.target,
      docType: doc.docType ?? 'docx',
      ...(doc.wikiToken ? { wikiToken: doc.wikiToken } : {}),
      docTitle: doc.docTitle ?? row.target,
      ...(doc.sheetId ? { sheetId: doc.sheetId } : {})
    },
    notifyType: row.notify_type ?? 'handoff',
    ...(row.extra_note ? { extraNote: row.extra_note } : {}),
    ...(row.note ? { note: row.note } : {}),
    filter,
    ...(doc.includeFields != null ? { includeFields: doc.includeFields } : {}),
    seenCommentIds: doc.seenCommentIds ?? [],
    seenReplyIds: doc.seenReplyIds ?? [],
    ...(doc.replyEditSnapshot != null ? { replyEditSnapshot: doc.replyEditSnapshot } : {}),
    ...(doc.docSnapshot != null ? { docSnapshot: doc.docSnapshot } : {}),
    ...(doc.shareSnapshot != null ? { shareSnapshot: doc.shareSnapshot } : {}),
    ...(doc.bodyRevisionState != null ? { bodyRevisionState: doc.bodyRevisionState } : {}),
    ...(doc.reactionSnapshot != null ? { reactionSnapshot: doc.reactionSnapshot } : {}),
    ...(doc.cellSnapshot != null ? { cellSnapshot: doc.cellSnapshot } : {}),
    lastCheckedAt: row.last_checked_at != null ? new Date(row.last_checked_at).toISOString() : null,
    lastDeliveredAt: row.last_delivered_at != null ? new Date(row.last_delivered_at).toISOString() : null,
    lastError: row.last_error ?? null
  }
  return out
}

export async function importDocSubs({
  store = null,
  fromDir,
  orca = null,
  includeInactive = false,
  syncCursors = false,
  dryRun = false,
  now = Date.now(),
  actor = 'import',
  silentWarnDays = 30
} = {}) {
  if (!fromDir || typeof fromDir !== 'string') {
    throw new InputError('请通过 --from 指定旧版文档订阅目录。')
  }
  let stats
  try {
    stats = statSync(fromDir)
  } catch {
    throw new InputError(`未找到导入目录：${fromDir}`)
  }
  if (!stats.isDirectory()) {
    throw new InputError(`--from 必须是一个目录：${fromDir}`)
  }

  const botNameMap = new Map()
  if (orca && typeof orca.listBots === 'function') {
    try {
      const listed = await orca.listBots()
      if (listed?.ok && Array.isArray(listed.bots)) {
        for (const bot of listed.bots) {
          if (bot?.id && bot?.name) {
            botNameMap.set(String(bot.id).toLowerCase(), String(bot.name))
          }
        }
      }
    } catch {
      // Best-effort botName enrichment; never fail import if Orca CLI is unavailable.
    }
  }

  const files = sortFilenames(
    readdirSync(fromDir).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
  )

  const summary = {
    ok: true,
    dryRun,
    syncCursors,
    includeInactive,
    fromDir,
    scanned: files.length,
    eligible: 0,
    skippedInactive: 0,
    inserted: 0,
    synced: 0,
    skippedExisting: 0,
    enrichedBotNames: 0,
    extractedWikiTokens: 0,
    errors: 0,
    snapshots: {
      replyEditSnapshot: 0,
      docSnapshot: 0,
      shareSnapshot: 0,
      bodyRevisionState: 0,
      reactionSnapshot: 0,
      cellSnapshot: 0
    },
    items: []
  }

  for (const file of files) {
    const filePath = join(fromDir, file)
    let raw
    try {
      raw = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      summary.errors += 1
      summary.ok = false
      summary.items.push({ file, action: 'error', error: `JSON 解析失败：${error.message}` })
      continue
    }

    let mapped
    try {
      mapped = mapLegacyJsonToRecord(raw, { botNameMap, now })
    } catch (error) {
      summary.errors += 1
      summary.ok = false
      summary.items.push({ file, legacyId: raw?.id ?? null, action: 'error', error: error.message })
      continue
    }

    const { record, meta } = mapped
    if (!includeInactive && record.status !== 'active') {
      summary.skippedInactive += 1
      summary.items.push({
        file,
        legacyId: record.legacyId,
        status: record.status,
        action: 'skipped_inactive'
      })
      continue
    }

    summary.eligible += 1
    if (meta.enrichedBotName) summary.enrichedBotNames += 1
    if (meta.extractedWikiToken) summary.extractedWikiTokens += 1
    for (const [key, present] of Object.entries(meta.snapshots)) {
      if (present) summary.snapshots[key] += 1
    }

    if (dryRun) {
      const existing = store && record.legacyId ? store.findByIdOrLegacy(record.legacyId) : null
      const action = existing ? (syncCursors ? 'would_sync' : 'would_skip') : 'would_insert'
      if (action === 'would_insert') summary.inserted += 1
      else if (action === 'would_sync') summary.synced += 1
      else summary.skippedExisting += 1
      summary.items.push({
        file,
        legacyId: record.legacyId,
        id: existing?.id ?? null,
        status: record.status,
        docToken: record.doc.docToken,
        docType: record.doc.docType,
        wikiToken: record.doc.wikiToken,
        botName: record.botName,
        enrichedBotName: meta.enrichedBotName,
        action
      })
      continue
    }

    if (!store) throw new InputError('写入导入需要可写的状态库。')
    try {
      const outcome = store.importDocRecord(record, now, {
        syncCursors,
        actor,
        skipSnapshot: true
      })
      if (outcome.action === 'inserted') summary.inserted += 1
      else if (outcome.action === 'synced') summary.synced += 1
      else summary.skippedExisting += 1
      summary.items.push({
        file,
        legacyId: record.legacyId,
        id: outcome.id,
        status: record.status,
        docToken: record.doc.docToken,
        docType: record.doc.docType,
        wikiToken: record.doc.wikiToken,
        botName: record.botName,
        enrichedBotName: meta.enrichedBotName,
        action: outcome.action
      })
    } catch (error) {
      summary.errors += 1
      summary.ok = false
      summary.items.push({
        file,
        legacyId: record.legacyId,
        status: record.status,
        action: 'error',
        error: error.message
      })
    }
  }

  if (!dryRun && store && (summary.inserted > 0 || summary.synced > 0)) {
    store.writeSnapshot(now, { silentWarnDays })
  }

  return summary
}

export function exportDocSubs({
  store,
  toDir,
  includeInactive = true,
  dryRun = false,
  now = null
} = {}) {
  if (!toDir || typeof toDir !== 'string') {
    throw new InputError('请通过 --to 指定导出目录。')
  }
  const rows = store ? store.exportDocRecords({ includeInactive }) : []
  const items = []
  const usedNames = new Set()

  if (!dryRun) {
    mkdirSync(toDir, { recursive: true })
  }

  for (const row of rows) {
    const legacy = mapStoreRowToLegacyJson(row, { now })
    let baseName = String(legacy.id).replace(/[^A-Za-z0-9_-]/g, '_')
    if (usedNames.has(baseName)) {
      baseName = `${baseName}_${row.id}`
    }
    usedNames.add(baseName)
    const file = `${baseName}.json`
    const filePath = join(toDir, file)
    if (!dryRun) {
      writeJsonAtomic(filePath, legacy)
    }
    items.push({
      id: row.id,
      legacyId: legacy.id,
      active: legacy.active,
      status: legacy.status,
      file,
      docToken: legacy.target.docToken,
      wikiToken: legacy.target.wikiToken ?? null
    })
  }

  return {
    ok: true,
    dryRun,
    includeInactive,
    toDir,
    exported: items.length,
    items
  }
}
