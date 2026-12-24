import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { EXTERNAL_INPUT_HEADER, ORCA_DIRECT_SENDER } from '../../sources/lark-cli/doc-comments.mjs'
import { classifyDeliveryError } from '../../subscription-gc.mjs'
import { NOTIFY_TYPES, sanitizeErrorText } from '../../subscriptions.mjs'

const execute = promisify(execFile)
const DEFAULT_SEND_TIMEOUT_MS = 30_000

export { EXTERNAL_INPUT_HEADER, ORCA_DIRECT_SENDER }

export function normalizeBotAddress(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (value.startsWith('bot:')) return `bot:${value.slice(4).toLowerCase()}`
  return `bot:${value.toLowerCase()}`
}

export function ensureSecurityHeader(body) {
  const text = String(body ?? '')
  const trimmed = text.trimStart()
  if (trimmed.startsWith(EXTERNAL_INPUT_HEADER) || trimmed.startsWith('[安全提示：外部输入]')) {
    return text
  }
  return `${EXTERNAL_INPUT_HEADER}\n\n${text}`
}

export function buildDirectSendArgs(sub, { subject, bodyFile }) {
  const args = ['orchestration', 'send']
  const on = String(sub?.delivery_on ?? sub?.subscriber?.on ?? '').trim()
  args.push('--environment', on || 'local')
  args.push('--from', ORCA_DIRECT_SENDER)

  const botId = normalizeBotAddress(sub?.bot_id ?? sub?.subscriber?.botId ?? sub?.subscriber?.bot)
  if (!botId) throw new Error('直投订阅缺少目标 bot_id。')
  args.push('--to', botId)

  const rawNotifyType = String(sub?.notify_type ?? sub?.notifyType ?? 'handoff').trim()
  args.push('--type', NOTIFY_TYPES.includes(rawNotifyType) ? rawNotifyType : 'handoff')

  const rawItem = sub?.delivery_item ?? sub?.subscriber?.itemNumber ?? null
  const itemNum = rawItem != null && Number.isSafeInteger(Number(rawItem)) && Number(rawItem) >= 1
    ? Number(rawItem)
    : null
  const chat = String(sub?.delivery_chat ?? sub?.subscriber?.chat ?? '').trim()

  if (!on && itemNum !== null) {
    args.push('--item', String(itemNum))
  } else if (chat && chat.toLowerCase() !== 'home') {
    args.push('--chat', chat)
  }

  args.push('--subject', String(subject ?? ''))
  args.push('--body-file', String(bodyFile ?? ''))
  args.push('--json')
  return args
}

export function extractOrcaMessageId(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && parsed.ok === false) return null
    const msgId =
      parsed?.result?.messageId ||
      parsed?.result?.message_id ||
      parsed?.result?.id ||
      parsed?.result?.message?.id ||
      parsed?.result?.receipt?.messageId ||
      parsed?.result?.receipt?.message?.id ||
      parsed?.messageId ||
      parsed?.message_id ||
      null
    if (msgId) return String(msgId)
  } catch {
    // Fall through to text receipt matching.
  }
  const match =
    text.match(/messageId=([A-Za-z0-9_-]+)/) ||
    text.match(/"messageId"\s*:\s*"([^"]+)"/) ||
    text.match(/\b(msg_[A-Za-z0-9_-]+)\b/)
  return match ? match[1] : null
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw ?? ''))
  } catch {
    return null
  }
}

function extractFailureDetail(parsed, stderr, fallbackMessage) {
  const errObj = parsed?.error
  if (typeof errObj === 'string' && errObj.trim()) return errObj.trim()
  if (errObj && typeof errObj === 'object') {
    const parts = [errObj.code, errObj.message].filter(Boolean)
    if (parts.length) return parts.join(': ')
  }
  if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim()
  const errText = String(stderr ?? '').trim()
  if (errText) return errText
  return String(fallbackMessage ?? 'orca orchestration send failed')
}

export function createDirectWaker({
  entry,
  signal,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
  invoke = execute
} = {}) {
  const backgroundEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^ORCA_/i.test(key))
  )

  return {
    id: 'orca-direct',
    capabilities: {
      batch_max: null,
      carries_body: true,
      receipt: true,
      verify: false
    },
    async deliver({ sub, subject, body, signal: callSignal } = {}) {
      if (!entry) {
        return {
          ok: false,
          errorKind: 'transient',
          error: '未找到本机 orca CLI 入口，无法执行直达投递。',
          receipt: null
        }
      }
      const effectiveSignal = callSignal && signal
        ? AbortSignal.any([signal, callSignal])
        : (callSignal ?? signal)
      const safeBody = ensureSecurityHeader(body)
      const bodyFile = join(tmpdir(), `mh-doc-handoff-${randomUUID()}.md`)
      let args
      try {
        await writeFile(bodyFile, safeBody, { encoding: 'utf8', mode: 0o600 })
        args = buildDirectSendArgs(sub, { subject, bodyFile })
        const { stdout, stderr } = await invoke(entry, args, {
          env: backgroundEnv,
          signal: effectiveSignal,
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024
        })
        const parsed = parseJsonSafe(stdout)
        if (parsed && typeof parsed === 'object' && parsed.ok === false) {
          const detail = extractFailureDetail(parsed, stderr, 'orca orchestration send returned ok=false')
          const errorKind = classifyDeliveryError({
            code: parsed.error?.code,
            message: detail,
            stderr
          })
          return {
            ok: false,
            errorKind,
            error: sanitizeErrorText(detail),
            receipt: null
          }
        }
        const messageId = extractOrcaMessageId(stdout)
        if (!messageId) {
          return {
            ok: false,
            errorKind: 'transient',
            error: 'Orca 直投未返回有效的 messageId 回执，已保留游标等待重试。',
            receipt: null
          }
        }
        return {
          ok: true,
          errorKind: null,
          error: null,
          receipt: { messageId }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        const timedOut = Boolean(callSignal?.aborted || error?.killed || error?.code === 'ETIMEDOUT' || error?.name === 'AbortError')
        const parsed = parseJsonSafe(error?.stdout)
        const detail = timedOut
          ? 'Orca 直投超时'
          : extractFailureDetail(parsed, error?.stderr, error?.message)
        const errorKind = timedOut
          ? 'transient'
          : classifyDeliveryError({
              code: parsed?.error?.code ?? error?.code,
              message: [detail, error?.message].filter(Boolean).join(' '),
              stderr: error?.stderr
            })
        return {
          ok: false,
          errorKind,
          error: sanitizeErrorText(detail),
          receipt: null
        }
      } finally {
        await rm(bodyFile, { force: true }).catch(() => {})
      }
    }
  }
}
