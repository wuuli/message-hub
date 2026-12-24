import { InputError } from '../../config.mjs'
import { isChatId, isMessageId, isThreadId } from './lark.mjs'

const CHAT_HOST = /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/i
const DOC_HOST = /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com|larkoffice\.com|doubao\.com)$/i
const DOC_TOKEN = /^[A-Za-z0-9_-]{6,128}$/
const SHEET_ID = /^[A-Za-z0-9_-]{1,64}$/
const PATH_TYPES = {
  docx: 'docx',
  docs: 'doc',
  doc: 'doc',
  sheets: 'sheet',
  sheet: 'sheet',
  base: 'bitable',
  bitable: 'bitable',
  slides: 'slides',
  wiki: 'wiki'
}

export const DOC_TYPES = ['docx', 'doc', 'sheet', 'bitable', 'slides']
export const INPUT_DOC_TYPES = [...DOC_TYPES, 'wiki']
export const isDocToken = (value) => typeof value === 'string' && DOC_TOKEN.test(value)

export const DOC_FILTER_ALIAS_TO_CANONICAL = Object.freeze({
  excludeAi: 'excludeAiMarkedReplies',
  watchEdits: 'watchReplyEdits',
  onlyUsers: 'onlyUserIds',
  excludeUsers: 'excludeUserIds',
  excludePrefixes: 'excludeTextPrefixes',
  excludeSuffixes: 'excludeTextSuffixes',
  onlyComments: 'onlyCommentIds',
  alsoUsers: 'alsoUserIds',
  ignoreEditors: 'ignoreEditorIds'
})

function cloneFilterValue(value) {
  if (Array.isArray(value)) return [...value]
  if (value && typeof value === 'object') return structuredClone(value)
  return value
}

export function canonicalizeDocFilter(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || Object.hasOwn(DOC_FILTER_ALIAS_TO_CANONICAL, key)) continue
    out[key] = cloneFilterValue(value)
  }
  for (const [alias, canonical] of Object.entries(DOC_FILTER_ALIAS_TO_CANONICAL)) {
    if (!Object.hasOwn(raw, alias) || raw[alias] === undefined) continue
    if (!Object.hasOwn(out, canonical)) {
      out[canonical] = cloneFilterValue(raw[alias])
    }
  }
  return out
}

export function mergeDocFilter(existingRaw, patchRaw) {
  const base = canonicalizeDocFilter(existingRaw)
  const patch = canonicalizeDocFilter(patchRaw)
  return { ...base, ...patch }
}

export function sanitizeDocUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const link = URL.parse(raw.trim())
  if (!link || link.protocol !== 'https:' || !DOC_HOST.test(link.hostname)) return ''
  const sheet = link.searchParams.get('sheet')
  const query = sheet && SHEET_ID.test(sheet) ? `?sheet=${encodeURIComponent(sheet)}` : ''
  return `${link.origin}${link.pathname}${query}`
}

export function extractWikiToken(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const link = URL.parse(raw.trim())
  if (!link || link.protocol !== 'https:' || !DOC_HOST.test(link.hostname)) return null
  const segments = link.pathname.split('/').filter(Boolean)
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i].toLowerCase() === 'wiki' && isDocToken(segments[i + 1])) {
      return segments[i + 1]
    }
  }
  return null
}

export function parseDocInput(input, explicitDocType = null) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new InputError('请提供飞书文档链接或文档 token。')
  if (explicitDocType != null && !INPUT_DOC_TYPES.includes(explicitDocType)) {
    throw new InputError(`不支持的文档类型：${explicitDocType}。`)
  }
  const link = URL.parse(raw)
  if (link) {
    if (link.protocol !== 'https:' || !DOC_HOST.test(link.hostname)) {
      throw new InputError('仅支持飞书/Lark/Doubao 云文档 HTTPS 链接。')
    }
    const segments = link.pathname.split('/').filter(Boolean)
    let matchedType = null
    let token = null
    for (let i = 0; i < segments.length - 1; i += 1) {
      const candidate = PATH_TYPES[segments[i].toLowerCase()]
      if (candidate && isDocToken(segments[i + 1])) {
        matchedType = candidate
        token = segments[i + 1]
        break
      }
    }
    if (!matchedType || !token) {
      throw new InputError('无法从链接识别云文档类型与编号。')
    }
    const sheetParam = link.searchParams.get('sheet')
    const sheetId = sheetParam && SHEET_ID.test(sheetParam) ? sheetParam : null
    const docUrl = sanitizeDocUrl(raw)
    if (matchedType === 'wiki') {
      return {
        docToken: null,
        wikiToken: token,
        docType: explicitDocType && explicitDocType !== 'wiki' ? explicitDocType : 'wiki',
        docUrl,
        sheetId
      }
    }
    if (explicitDocType && explicitDocType !== 'wiki' && explicitDocType !== matchedType) {
      throw new InputError(`文档链接类型（${matchedType}）与 --doc-type（${explicitDocType}）不一致。`)
    }
    return {
      docToken: token,
      wikiToken: null,
      docType: matchedType,
      docUrl,
      sheetId
    }
  }
  if (!isDocToken(raw) || isChatId(raw) || isMessageId(raw) || isThreadId(raw)) {
    throw new InputError('文档 token 格式无效。')
  }
  if (!explicitDocType) {
    throw new InputError('使用裸文档 token 时必须同时指定 --doc-type。')
  }
  const pathPart = explicitDocType === 'bitable' ? 'base' : explicitDocType === 'sheet' ? 'sheets' : explicitDocType
  return {
    docToken: explicitDocType === 'wiki' ? null : raw,
    wikiToken: explicitDocType === 'wiki' ? raw : null,
    docType: explicitDocType,
    docUrl: `https://feishu.cn/${pathPart}/${raw}`,
    sheetId: null
  }
}

export function isDocInput(input, explicitDocType = null) {
  const raw = String(input ?? '').trim()
  if (!raw) return false
  if (explicitDocType) return true
  const link = URL.parse(raw)
  if (!link || link.protocol !== 'https:' || !DOC_HOST.test(link.hostname)) return false
  const segments = link.pathname.split('/').filter(Boolean)
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (PATH_TYPES[segments[i].toLowerCase()] && isDocToken(segments[i + 1])) return true
  }
  return false
}

export async function resolveDocTarget(input, { docType = null, docTitle = null, sheetId = null, lark = null } = {}) {
  const parsed = parseDocInput(input, docType)
  let resolvedToken = parsed.docToken
  let resolvedType = parsed.docType
  let resolvedTitle = docTitle?.trim() || null
  const wikiToken = parsed.wikiToken
  const resolvedSheetId = sheetId ?? parsed.sheetId ?? null

  if (wikiToken && typeof lark?.resolveWikiNode === 'function') {
    const node = await lark.resolveWikiNode(wikiToken)
    if (!node || !isDocToken(node.docToken) || !DOC_TYPES.includes(node.docType)) {
      throw new InputError('无法从 Wiki 节点解析出有效的云文档目标。')
    }
    resolvedToken = node.docToken
    resolvedType = node.docType
    resolvedTitle ??= node.docTitle?.trim() || null
  } else if (wikiToken) {
    if (resolvedType === 'wiki' || !DOC_TYPES.includes(resolvedType)) {
      throw new InputError('解析 Wiki 文档需要指定底层 --doc-type（docx/doc/sheet/bitable/slides）或启用在线节点解析。')
    }
    resolvedToken ??= wikiToken
  }

  let resolvedUrl = parsed.docUrl
  if ((!resolvedTitle || !URL.parse(String(input ?? '').trim())) && typeof lark?.docMeta === 'function') {
    try {
      const meta = await lark.docMeta(resolvedToken, resolvedType)
      if (!resolvedTitle && meta?.title) resolvedTitle = String(meta.title).trim()
      if (!wikiToken && meta?.url) {
        const cleanMetaUrl = sanitizeDocUrl(meta.url)
        if (cleanMetaUrl) resolvedUrl = cleanMetaUrl
      }
    } catch {
      // Metadata lookup is best-effort during subscription creation.
    }
  }

  return {
    kind: 'doc',
    target: resolvedToken,
    doc: {
      docToken: resolvedToken,
      docType: resolvedType,
      wikiToken,
      docUrl: resolvedUrl,
      docTitle: (resolvedTitle || resolvedToken).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 200),
      sheetId: resolvedSheetId
    }
  }
}

export function parseChat(input) {
  input = input.trim()
  if (isChatId(input)) return input
  const link = URL.parse(input)
  if (link?.protocol === 'https:' &&
      CHAT_HOST.test(link.hostname) &&
      link.pathname === '/client/chat/open') {
    const id = link.searchParams.get('openChatId')
    if (isChatId(id)) return id
  }
  throw new InputError('请输入飞书群聊编号或含 openChatId 的群定位链接。邀请链接请改用 find-chat 搜群。')
}

export async function resolveSubscription(input, lark, now, options = {}) {
  const target = input.trim()
  if (isDocInput(target, options.docType)) {
    return resolveDocTarget(target, { ...options, lark })
  }
  if (isThreadId(target)) {
    // Topic history is read without start/end filters. Probe once to check visibility.
    await lark.list({ threadId: target, start: now, end: now })
    return { kind: 'thread', target, threadId: target }
  }
  if (isMessageId(target)) {
    const root = await lark.messageMetadata(target)
    if (!root || !isChatId(root.chat_id) || root.deleted) throw new InputError('该话题消息无法读取。')
    const rootId = [root.root_id, root.parent_id, target].find(isMessageId)
    const threadId = isThreadId(root.thread_id) ? root.thread_id : undefined
    return { kind: 'thread', target: threadId ?? rootId, chatId: root.chat_id, threadId, rootId }
  }
  const link = URL.parse(target)
  if (link?.protocol === 'https:' && CHAT_HOST.test(link.hostname) &&
    link.pathname === '/client/thread/open') {
    const threadId = ['openthreadid', 'open_thread_id', 'openThreadId'].map((key) => link.searchParams.get(key)).find(isThreadId)
    if (!threadId) throw new InputError('话题链接需包含有效的 thread_id。')
    return resolveSubscription(threadId, lark, now)
  }
  const chatId = parseChat(target)
  await lark.checkChat(chatId)
  return { kind: 'chat', target: chatId, chatId }
}
