import { InputError } from './config.mjs'
import { isAutomationId } from './routes.mjs'
import { INPUT_DOC_TYPES, resolveSubscription } from './sources/lark-cli/targets.mjs'
import { ALL_STATUSES, NOTIFY_TYPES, SUBSCRIPTION_KINDS, effectiveStatus } from './subscriptions.mjs'

export { resolveSubscription }

export const IM_SUB_TYPES = ['mentioned', 'chat_update', 'thread_update']
export const DOC_SUB_TYPES = ['doc_comment', 'doc_reply', 'doc_body', 'doc_share', 'doc_reaction', 'doc_cell']
export const ALL_SUB_TYPES = [...IM_SUB_TYPES, ...DOC_SUB_TYPES]

const STATUS_FILTERS = ['active', 'paused', 'retired', 'all', ...ALL_STATUSES]
const DURATION_UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }
const SUB_COMMANDS = [
  'wake', 'sub', 'sub-show', 'sub-update', 'sub-pause', 'sub-resume', 'unsub', 'subs', 'gc', 'inbox',
  'doc-poll', 'import-doc-subs', 'export-doc-subs'
]
const ISO_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/
const DATE_RE = /^(\d{4}-\d{2}-\d{2})$/
const LEGACY_ID_RE = /^SUB-[A-Za-z0-9_-]{1,64}$/i
const MACHINE_RE = /^[A-Za-z0-9._ -]{1,64}$/
const SHEET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const CELL_RANGE_RE = /^[A-Za-z0-9_!:$-]{1,64}$/

const DOC_BOOL_FLAGS = [
  ['--exclude-ai', '--no-exclude-ai', 'excludeAiMarkedReplies', ['--exclude-ai-marked-replies', '--no-exclude-ai-marked-replies']],
  ['--watch-edits', '--no-watch-edits', 'watchReplyEdits', ['--watch-reply-edits', '--no-watch-reply-edits']],
  ['--include-thread', '--no-include-thread', 'includeThread'],
  ['--notify-solved', '--no-notify-solved', 'notifySolved'],
  ['--include-comment-range', '--no-include-comment-range', 'includeCommentRange'],
  ['--watch-body-edits', '--no-watch-body-edits', 'watchBodyEdits'],
  ['--watch-body-revisions', '--no-watch-body-revisions', 'watchBodyRevisions'],
  ['--watch-shares', '--no-watch-shares', 'watchShares'],
  ['--watch-reactions', '--no-watch-reactions', 'watchReactions'],
  ['--watch-cells', '--no-watch-cells', 'watchCells']
]
const DOC_CSV_FLAGS = [
  ['--only-users', 'onlyUserIds'],
  ['--only-user-ids', 'onlyUserIds'],
  ['--exclude-users', 'excludeUserIds'],
  ['--exclude-user-ids', 'excludeUserIds'],
  ['--exclude-prefixes', 'excludeTextPrefixes'],
  ['--exclude-text-prefixes', 'excludeTextPrefixes'],
  ['--exclude-suffixes', 'excludeTextSuffixes'],
  ['--exclude-text-suffixes', 'excludeTextSuffixes'],
  ['--only-comments', 'onlyCommentIds'],
  ['--only-comment-ids', 'onlyCommentIds'],
  ['--also-users', 'alsoUserIds'],
  ['--also-user-ids', 'alsoUserIds'],
  ['--ignore-editors', 'ignoreEditorIds'],
  ['--ignore-editor-ids', 'ignoreEditorIds']
]
const DOC_INT_FLAGS = [
  ['--quiet-minutes', 'quietMinutes'],
  ['--body-quiet-minutes', 'bodyQuietMinutes']
]

const BOOL_FLAG_LOOKUP = new Map()
for (const [pos, neg, key, aliases = null] of DOC_BOOL_FLAGS) {
  BOOL_FLAG_LOOKUP.set(pos, { key, value: true })
  BOOL_FLAG_LOOKUP.set(neg, { key, value: false })
  if (aliases) {
    BOOL_FLAG_LOOKUP.set(aliases[0], { key, value: true })
    BOOL_FLAG_LOOKUP.set(aliases[1], { key, value: false })
  }
}
const CSV_FLAG_LOOKUP = new Map(DOC_CSV_FLAGS)
const INT_FLAG_LOOKUP = new Map(DOC_INT_FLAGS)

const redactNote = (value) => value.replace(/\S*:\/\/\S+/g, '[链接已隐藏]').replace(/[\p{Cc}\p{Cf}]/gu, ' ')
const cleanSingleLine = (value) => value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()

function isValidCalendarDate(dateText) {
  const parsed = new Date(`${dateText}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateText
}

export function parseSubscriptionId(raw) {
  const text = String(raw ?? '').trim()
  if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text))) return text
  if (LEGACY_ID_RE.test(text)) return text
  throw new InputError('订阅编号无效，请输入正整数 ID 或 SUB-... 编号。')
}

export function parseUntilValue(raw, now = Date.now()) {
  const value = String(raw ?? '').trim()
  if (!value) throw new InputError('请提供有效的 --until 到期时间。')
  if (value.toLowerCase() === 'none') return { mode: 'none', expiresAt: null }
  const duration = /^([1-9]\d*)([mhdw])$/i.exec(value)
  if (duration) {
    const amount = Number(duration[1])
    const unit = DURATION_UNITS[duration[2].toLowerCase()]
    if (!Number.isSafeInteger(amount) || amount > 100_000) {
      throw new InputError('到期时长超出允许范围。')
    }
    return { mode: 'explicit', expiresAt: now + amount * unit }
  }
  const dateOnly = DATE_RE.exec(value)
  if (dateOnly) {
    if (!isValidCalendarDate(dateOnly[1])) throw new InputError(`无效日期：${value}。`)
    const expiresAt = Date.parse(`${dateOnly[1]}T23:59:59+08:00`)
    if (!(expiresAt > now)) throw new InputError('订阅到期时间必须晚于当前时间。')
    return { mode: 'explicit', expiresAt }
  }
  const iso = ISO_RE.exec(value)
  if (iso) {
    const [, dateText, hour, minute, second] = iso
    if (!isValidCalendarDate(dateText) || Number(hour) > 23 || Number(minute) > 59 ||
        (second !== undefined && Number(second) > 59)) {
      throw new InputError(`无效的 ISO 8601 时间：${value}。`)
    }
    const expiresAt = Date.parse(value)
    if (!Number.isFinite(expiresAt) || !(expiresAt > now)) {
      throw new InputError('订阅到期时间必须晚于当前时间。')
    }
    return { mode: 'explicit', expiresAt }
  }
  throw new InputError('到期时间格式无效，支持 14d/72h/2w、YYYY-MM-DD、带时区 ISO 8601 或 none。')
}

function parsePositiveInt(raw, label) {
  const text = String(raw ?? '').trim()
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new InputError(`${label}必须为正整数。`)
  }
  return Number(text)
}

function parseNonNegativeInt(raw, label) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new InputError(`${label}必须为非负整数。`)
  }
  return Number(text)
}

function parseDeliveryChat(raw) {
  const value = String(raw ?? '').trim()
  if (value === 'home') return 'home'
  if (isAutomationId(value)) return value.toLowerCase()
  if (value.startsWith('chat:') && isAutomationId(value.slice(5))) return value.slice(5).toLowerCase()
  throw new InputError('--chat 仅支持 home 或 Orca 会话 UUID。')
}

function parseCsvList(raw) {
  if (raw === '') return []
  return [...new Set(raw.split(',').map((item) => item.trim()).filter(Boolean))]
}

export function resolveSubscriptionTypes(kind, explicitTypes, docFilter = {}) {
  if (kind === 'doc') {
    if (explicitTypes) {
      if (!explicitTypes.length || explicitTypes.some((type) => !DOC_SUB_TYPES.includes(type))) {
        throw new InputError(`文档订阅仅支持以下类型：${DOC_SUB_TYPES.join(', ')}。`)
      }
      return [...new Set(explicitTypes)]
    }
    const defaults = ['doc_comment', 'doc_reply']
    if (docFilter?.watchBodyEdits || docFilter?.watchBodyRevisions) defaults.push('doc_body')
    if (docFilter?.watchShares) defaults.push('doc_share')
    if (docFilter?.watchReactions) defaults.push('doc_reaction')
    if (docFilter?.watchCells) defaults.push('doc_cell')
    return defaults
  }
  if (explicitTypes) {
    if (!explicitTypes.length || explicitTypes.some((type) => !IM_SUB_TYPES.includes(type))) {
      throw new InputError(`群/话题订阅仅支持以下类型：${IM_SUB_TYPES.join(', ')}。`)
    }
    return [...new Set(explicitTypes)]
  }
  return [...IM_SUB_TYPES]
}

export const subscriptionUsage = `
  node cli.mjs wake <自动化 UUID> [--bot 名称或ID]
  node cli.mjs sub (<群/话题/文档链接或编号> | --doc <文档链接或token>) [--until <时长|YYYY-MM-DD|ISO|none>] [--types 类型,...] [--note 备注] [--bot 名称或ID] [--item 事项号] [--chat home|UUID] [--on 机器] [--notify-type handoff|question|status] [--extra-note 附注] [--doc-type 类型] [--doc-title 标题] [--sheet-id 表ID] [--exclude-ai=true|false | --no-exclude-ai] [--no-baseline] [--json]
  node cli.mjs sub-show <订阅ID或SUB编号> [--bot 名称或ID | --all-bots] [--json]
  node cli.mjs sub-update <订阅ID或SUB编号> [--until <时长|YYYY-MM-DD|ISO|none>] [--touch] [--note 备注] [--types 类型,...] [--item 事项号 | --clear-item] [--chat home|UUID] [--on 机器 | --clear-on] [--notify-type handoff|question|status] [--extra-note 附注] [--bot 名称或ID] [--json]
  node cli.mjs sub-pause <订阅ID或SUB编号> [--bot 名称或ID] [--json]
  node cli.mjs sub-resume <订阅ID或SUB编号> [--until <时长|YYYY-MM-DD|ISO|none>] [--note 备注] [--clear-item] [--bot 名称或ID] [--json]
  node cli.mjs unsub <订阅ID或SUB编号> [--bot 名称或ID] [--json]
  node cli.mjs subs [--bot 名称或ID | --all-bots] [--kind chat|thread|doc] [--status active|paused|retired|all|...] [--doc 文档链接或token] [--item 事项号] [--json]
  node cli.mjs gc [--dry-run | --apply] [--purge-days 天数] [--silent-days 天数] [--json]
  node cli.mjs doc-poll [--id <订阅ID或SUB编号>] [--dry-run] [--json]
  node cli.mjs import-doc-subs --from <旧目录> [--include-inactive] [--sync-cursors] [--dry-run] [--json]
  node cli.mjs export-doc-subs --to <导出目录> [--include-inactive | --active-only] [--dry-run] [--json]
  node cli.mjs inbox [--bot 名称或ID]`

function takeValue(tail, index, allowEmpty = false) {
  const value = tail[index + 1]
  if (value === undefined || value.startsWith('--') || (!allowEmpty && value === '')) {
    throw new InputError(`用法：${subscriptionUsage}`)
  }
  return value
}

export function parseSubscriptionArgs(args, now = Date.now()) {
  const [command, ...tail] = args
  if (!SUB_COMMANDS.includes(command)) return null
  const invalid = () => { throw new InputError(`用法：${subscriptionUsage}`) }

  if (command === 'wake' || command === 'inbox') {
    const target = command === 'wake' ? tail.shift() : null
    if (command === 'wake' && (!target || !isAutomationId(target))) invalid()
    const seen = new Set()
    let bot
    for (let i = 0; i < tail.length; i += 2) {
      if (tail[i] !== '--bot' || seen.has('--bot')) invalid()
      seen.add('--bot')
      bot = takeValue(tail, i)
    }
    return { command, target, bot }
  }

  if (command === 'unsub' || command === 'sub-pause') {
    const rawTarget = tail.shift()
    if (!rawTarget || rawTarget.startsWith('--')) invalid()
    const target = parseSubscriptionId(rawTarget)
    const seen = new Set()
    let bot
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--json') json = true
      else if (flag === '--bot') { bot = takeValue(tail, i); i += 1 }
      else invalid()
    }
    return { command, target, bot, json }
  }

  if (command === 'sub-show') {
    const rawTarget = tail.shift()
    if (!rawTarget || rawTarget.startsWith('--')) invalid()
    const target = parseSubscriptionId(rawTarget)
    const seen = new Set()
    let bot
    let allBots = false
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--json') json = true
      else if (flag === '--all-bots') allBots = true
      else if (flag === '--bot') { bot = takeValue(tail, i); i += 1 }
      else invalid()
    }
    if (bot !== undefined && allBots) throw new InputError('--bot 与 --all-bots 不能同时使用。')
    return { command, target, bot, allBots, json }
  }

  if (command === 'sub-resume') {
    const rawTarget = tail.shift()
    if (!rawTarget || rawTarget.startsWith('--')) invalid()
    const target = parseSubscriptionId(rawTarget)
    const seen = new Set()
    let bot
    let untilRaw
    let note
    let clearItem = false
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--json') json = true
      else if (flag === '--clear-item') clearItem = true
      else if (flag === '--bot') { bot = takeValue(tail, i); i += 1 }
      else if (flag === '--until' || flag === '--expires') {
        if (untilRaw !== undefined) invalid()
        untilRaw = takeValue(tail, i)
        i += 1
      } else if (flag === '--note') {
        note = redactNote(takeValue(tail, i))
        if (note.length > 300) throw new InputError('备注最多 300 字。')
        i += 1
      } else invalid()
    }
    const until = untilRaw !== undefined ? parseUntilValue(untilRaw, now) : { mode: 'keep', expiresAt: undefined }
    return {
      command, target, bot,
      untilMode: until.mode, expiresAt: until.expiresAt,
      note, clearItem, json
    }
  }

  if (command === 'subs') {
    const seen = new Set()
    let bot
    let allBots = false
    let kind = null
    let status = 'active'
    let doc = null
    let item = null
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--all-bots') allBots = true
      else if (flag === '--json') json = true
      else if (flag === '--bot') { bot = takeValue(tail, i); i += 1 }
      else if (flag === '--kind') {
        kind = takeValue(tail, i)
        if (!SUBSCRIPTION_KINDS.includes(kind)) throw new InputError(`不支持的 --kind：${kind}。`)
        i += 1
      } else if (flag === '--status') {
        status = takeValue(tail, i)
        if (!STATUS_FILTERS.includes(status)) throw new InputError(`不支持的 --status：${status}。`)
        i += 1
      } else if (flag === '--doc') {
        doc = takeValue(tail, i)
        i += 1
      } else if (flag === '--item') {
        item = parsePositiveInt(takeValue(tail, i), '--item')
        i += 1
      } else invalid()
    }
    if (bot !== undefined && allBots) throw new InputError('--bot 与 --all-bots 不能同时使用。')
    return { command, bot, allBots, kind, status, doc, item, json }
  }

  if (command === 'gc') {
    const seen = new Set()
    let dryRun = false
    let apply = false
    let purgeDays = null
    let silentDays = null
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--dry-run') dryRun = true
      else if (flag === '--apply') apply = true
      else if (flag === '--json') json = true
      else if (flag === '--purge-days') { purgeDays = parsePositiveInt(takeValue(tail, i), '--purge-days'); i += 1 }
      else if (flag === '--silent-days') { silentDays = parsePositiveInt(takeValue(tail, i), '--silent-days'); i += 1 }
      else invalid()
    }
    if (dryRun && apply) throw new InputError('--dry-run 与 --apply 不能同时使用。')
    return { command, dryRun, purgeDays, silentDays, json }
  }

  if (command === 'doc-poll') {
    const seen = new Set()
    let subId = null
    let dryRun = false
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--dry-run') dryRun = true
      else if (flag === '--json') json = true
      else if (flag === '--id' || flag === '--sub') {
        if (subId !== null) invalid()
        subId = parseSubscriptionId(takeValue(tail, i))
        i += 1
      } else invalid()
    }
    return { command, subId, dryRun, json }
  }

  if (command === 'import-doc-subs') {
    const seen = new Set()
    let from = null
    let includeInactive = false
    let syncCursors = false
    let dryRun = false
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--from') { from = takeValue(tail, i); i += 1 }
      else if (flag === '--include-inactive') includeInactive = true
      else if (flag === '--sync-cursors') syncCursors = true
      else if (flag === '--dry-run') dryRun = true
      else if (flag === '--json') json = true
      else invalid()
    }
    if (!from) throw new InputError('import-doc-subs 需要通过 --from 指定旧版文档订阅目录。')
    return { command, from, includeInactive, syncCursors, dryRun, json }
  }

  if (command === 'export-doc-subs') {
    const seen = new Set()
    let to = null
    let includeInactive = true
    let hasIncludeFlag = false
    let hasActiveOnlyFlag = false
    let dryRun = false
    let json = false
    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)
      if (flag === '--to') { to = takeValue(tail, i); i += 1 }
      else if (flag === '--include-inactive') { includeInactive = true; hasIncludeFlag = true }
      else if (flag === '--active-only') { includeInactive = false; hasActiveOnlyFlag = true }
      else if (flag === '--dry-run') dryRun = true
      else if (flag === '--json') json = true
      else invalid()
    }
    if (!to) throw new InputError('export-doc-subs 需要通过 --to 指定导出目录。')
    if (hasIncludeFlag && hasActiveOnlyFlag) throw new InputError('--include-inactive 与 --active-only 不能同时使用。')
    return { command, to, includeInactive, dryRun, json }
  }

  if (command === 'sub' || command === 'sub-update') {
    const isUpdate = command === 'sub-update'
    let positionalTarget = null
    if (tail.length && !tail[0].startsWith('--')) positionalTarget = tail.shift()
    if (isUpdate && !positionalTarget) invalid()
    const targetId = isUpdate ? parseSubscriptionId(positionalTarget) : null

    const seen = new Set()
    let docFlagValue = null
    let bot
    let untilRaw
    let types
    let note
    let hasNote = false
    let deliveryItem
    let clearItem = false
    let deliveryChat
    let deliveryOn
    let clearOn = false
    let notifyType
    let extraNote
    let hasExtraNote = false
    let docType = null
    let docTitle
    let sheetId
    let includeFields
    let noBaseline = false
    let touch = false
    let json = false
    const docFilter = {}
    let hasDocFilter = false
    const boolKeys = new Set()
    const csvKeys = new Set()

    for (let i = 0; i < tail.length; i += 1) {
      const flag = tail[i]
      if (seen.has(flag)) invalid()
      seen.add(flag)

      if (flag === '--json') { json = true; continue }
      if (flag === '--bot') { bot = takeValue(tail, i); i += 1; continue }
      if (flag === '--until' || flag === '--expires') {
        if (untilRaw !== undefined) invalid()
        untilRaw = takeValue(tail, i)
        i += 1
        continue
      }
      if (flag === '--types') {
        const parsed = parseCsvList(takeValue(tail, i))
        if (!parsed.length || parsed.some((type) => !ALL_SUB_TYPES.includes(type))) invalid()
        types = parsed
        i += 1
        continue
      }
      if (flag === '--note') {
        note = redactNote(takeValue(tail, i, isUpdate))
        if (note.length > 300) throw new InputError('备注最多 300 字。')
        hasNote = true
        i += 1
        continue
      }
      if (flag === '--item') {
        deliveryItem = parsePositiveInt(takeValue(tail, i), '--item')
        i += 1
        continue
      }
      if (flag === '--chat') {
        deliveryChat = parseDeliveryChat(takeValue(tail, i))
        i += 1
        continue
      }
      if (flag === '--on') {
        const machine = takeValue(tail, i).trim()
        if (!MACHINE_RE.test(machine)) throw new InputError('--on 机器名格式无效。')
        deliveryOn = machine
        i += 1
        continue
      }
      if (flag === '--notify-type' || flag === '--type') {
        if (notifyType !== undefined) invalid()
        notifyType = takeValue(tail, i)
        if (!NOTIFY_TYPES.includes(notifyType)) throw new InputError('--notify-type 仅支持 handoff、question 或 status。')
        i += 1
        continue
      }
      if (flag === '--extra-note') {
        extraNote = cleanSingleLine(takeValue(tail, i, isUpdate))
        if (extraNote.length > 500) throw new InputError('--extra-note 最多 500 字。')
        hasExtraNote = true
        i += 1
        continue
      }
      if (flag === '--doc-title') {
        docTitle = cleanSingleLine(takeValue(tail, i))
        if (!docTitle || docTitle.length > 200) throw new InputError('--doc-title 需为 1 至 200 字。')
        i += 1
        continue
      }
      if (flag === '--sheet-id') {
        sheetId = takeValue(tail, i).trim()
        if (!SHEET_ID_RE.test(sheetId)) throw new InputError('--sheet-id 格式无效。')
        i += 1
        continue
      }
      if (flag === '--include-fields') {
        includeFields = parseCsvList(takeValue(tail, i, isUpdate))
        i += 1
        continue
      }
      if (!isUpdate && flag === '--doc') {
        docFlagValue = takeValue(tail, i)
        i += 1
        continue
      }
      if (!isUpdate && flag === '--doc-type') {
        docType = takeValue(tail, i)
        if (!INPUT_DOC_TYPES.includes(docType)) throw new InputError(`不支持的 --doc-type：${docType}。`)
        i += 1
        continue
      }
      if (!isUpdate && flag === '--no-baseline') { noBaseline = true; continue }
      if (isUpdate && flag === '--touch') { touch = true; continue }
      if (isUpdate && flag === '--clear-item') { clearItem = true; continue }
      if (isUpdate && flag === '--clear-on') { clearOn = true; continue }

      if (flag === '--watch-cells-range') {
        const range = takeValue(tail, i).trim()
        if (!CELL_RANGE_RE.test(range)) throw new InputError('--watch-cells-range 格式无效。')
        docFilter.watchCellsRange = range
        hasDocFilter = true
        i += 1
        continue
      }
      const eqIndex = flag.indexOf('=')
      if (eqIndex > 2) {
        const baseFlag = flag.slice(0, eqIndex)
        const rawVal = flag.slice(eqIndex + 1).toLowerCase()
        const baseBool = BOOL_FLAG_LOOKUP.get(baseFlag)
        if (baseBool && baseBool.value === true && (rawVal === 'true' || rawVal === 'false')) {
          if (boolKeys.has(baseBool.key)) invalid()
          boolKeys.add(baseBool.key)
          docFilter[baseBool.key] = rawVal === 'true'
          hasDocFilter = true
          continue
        }
      }
      const boolSpec = BOOL_FLAG_LOOKUP.get(flag)
      if (boolSpec) {
        if (boolKeys.has(boolSpec.key)) invalid()
        boolKeys.add(boolSpec.key)
        docFilter[boolSpec.key] = boolSpec.value
        hasDocFilter = true
        continue
      }
      const csvKey = CSV_FLAG_LOOKUP.get(flag)
      if (csvKey) {
        if (csvKeys.has(csvKey)) invalid()
        csvKeys.add(csvKey)
        docFilter[csvKey] = parseCsvList(takeValue(tail, i, isUpdate))
        hasDocFilter = true
        i += 1
        continue
      }
      const intKey = INT_FLAG_LOOKUP.get(flag)
      if (intKey) {
        docFilter[intKey] = parseNonNegativeInt(takeValue(tail, i), flag)
        hasDocFilter = true
        i += 1
        continue
      }
      invalid()
    }

    if (deliveryItem !== undefined && clearItem) throw new InputError('--item 与 --clear-item 不能同时使用。')
    if (deliveryOn !== undefined && clearOn) throw new InputError('--on 与 --clear-on 不能同时使用。')
    if (deliveryItem !== undefined && (deliveryOn !== undefined || (deliveryChat !== undefined && deliveryChat !== 'home'))) {
      throw new InputError('绑定 --item 时不可同时指定 --on 或非 home 的 --chat。')
    }

    if (!isUpdate) {
      if ((positionalTarget && docFlagValue) || (!positionalTarget && !docFlagValue)) invalid()
      const target = docFlagValue ?? positionalTarget
      const until = untilRaw !== undefined ? parseUntilValue(untilRaw, now) : { mode: 'default', expiresAt: null }
      const resolvedNote = hasNote ? note : ''
      if (until.mode === 'none' && !resolvedNote.trim()) {
        throw new InputError('使用 --until none 长期订阅时必须通过 --note 说明原因。')
      }
      return {
        command,
        target,
        isDocFlag: Boolean(docFlagValue),
        bot,
        untilMode: until.mode,
        expiresAt: until.expiresAt,
        types,
        note: resolvedNote,
        deliveryItem,
        deliveryChat,
        deliveryOn,
        notifyType,
        extraNote: hasExtraNote ? extraNote : undefined,
        docType,
        docTitle,
        sheetId,
        includeFields,
        noBaseline,
        docFilter: hasDocFilter ? docFilter : null,
        json
      }
    }

    const until = untilRaw !== undefined ? parseUntilValue(untilRaw, now) : { mode: 'keep', expiresAt: undefined }
    const hasUpdateField = until.mode !== 'keep' || touch || hasNote || types !== undefined ||
      deliveryItem !== undefined || clearItem || deliveryChat !== undefined ||
      deliveryOn !== undefined || clearOn || notifyType !== undefined || hasExtraNote ||
      docTitle !== undefined || sheetId !== undefined || includeFields !== undefined || hasDocFilter
    if (!hasUpdateField) throw new InputError('sub-update 至少需要提供一个要更新的参数或 --touch。')
    return {
      command,
      target: targetId,
      bot,
      untilMode: until.mode,
      expiresAt: until.expiresAt,
      touch,
      note: hasNote ? note : undefined,
      types,
      deliveryItem,
      clearItem,
      deliveryChat,
      deliveryOn,
      clearOn,
      notifyType,
      extraNote: hasExtraNote ? (extraNote || null) : undefined,
      docTitle,
      sheetId,
      includeFields,
      docFilter: hasDocFilter ? docFilter : undefined,
      json
    }
  }

  return null
}

export function describeSubscription(row, now = Date.now()) {
  const {
    id, legacy_id: legacyId, bot, bot_name: botName, bot_id: botId,
    kind, target, doc_type: docType, doc_title: docTitle,
    types, expires_at: expiresAt, note, delivery_item: deliveryItem
  } = row
  const idLabel = legacyId ? `#${id}(${legacyId})` : `#${id}`
  const status = effectiveStatus(row, now)
  const statusPrefix = status !== 'active' ? `[${status}] ` : ''
  const owner = bot ?? botName ?? botId ?? 'unknown'
  const kindLabel = kind === 'doc' ? `文档(${docType ?? 'doc'})` : kind === 'thread' ? '话题' : '群'
  const targetLabel = kind === 'doc' && docTitle && docTitle !== target ? `${docTitle}(${target})` : target
  const typesText = Array.isArray(types) && types.length ? `，${types.join(', ')}` : ''
  const expiryText = expiresAt == null ? '长期有效' : `${new Date(expiresAt).toISOString()} 到期`
  const itemText = deliveryItem != null ? `，事项 #${deliveryItem}` : ''
  return `${idLabel} ${statusPrefix}${owner} ${kindLabel} ${targetLabel}${typesText}，${expiryText}${itemText}${note ? `，${note}` : ''}。`
}
