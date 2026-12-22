import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { isMessageId } from '../../lark.mjs'

const MAX_REPLY_BYTES = 1_048_576
const DEFAULT_TIMEOUT_MS = 20_000

export class LarkAgentXError extends Error {
  constructor(kind, message = kind) {
    super(message)
    this.kind = kind
  }
}

function bridgeConfig(options = {}) {
  const python = typeof options.python === 'string' ? options.python.trim() : ''
  const bridge = typeof options.bridge === 'string' ? options.bridge.trim() : ''
  const home = typeof options.home === 'string' ? options.home.trim() : ''
  if (!python || !bridge || !home || !isAbsolute(bridge) || !isAbsolute(home)) {
    throw new LarkAgentXError('setup', 'LarkAgentX 需要绝对路径的 python、bridge 和 home。')
  }
  return { python, bridge, home, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS }
}

function safeError(reply) {
  const kind = ['auth', 'network', 'rate', 'breaker', 'mapping', 'rejected', 'protocol', 'identity']
    .includes(reply?.reason) ? reply.reason : 'protocol'
  return new LarkAgentXError(kind, `LarkAgentX bridge ${kind}`)
}

export function createBridge(options, { signal, spawnProcess = spawn } = {}) {
  const config = bridgeConfig(options)

  async function request(op, payload = {}, requestSignal = signal) {
    requestSignal?.throwIfAborted()
    return await new Promise((resolve, reject) => {
      const child = spawnProcess(config.python, [config.bridge], {
        env: { ...process.env, LARKX_HOME: config.home, LARKX_NO_DOTENV: '1', PYTHONUNBUFFERED: '1',
          PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      })
      let settled = false
      let bytes = 0
      const output = []
      const stderr = []
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        requestSignal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(value)
      }
      const stop = () => {
        try { child.kill() } catch {}
      }
      const abort = () => {
        stop()
        finish(new LarkAgentXError('network', 'LarkAgentX bridge 已取消。'))
      }
      const timer = setTimeout(() => {
        stop()
        finish(new LarkAgentXError('network', 'LarkAgentX bridge 超时。'))
      }, config.timeoutMs)
      requestSignal?.addEventListener('abort', abort, { once: true })
      child.on('error', () => finish(new LarkAgentXError('setup', '无法启动 LarkAgentX bridge。')))
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > MAX_REPLY_BYTES) {
          stop()
          finish(new LarkAgentXError('protocol', 'LarkAgentX bridge 返回过大。'))
          return
        }
        output.push(chunk)
      })
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 4) stderr.push(chunk)
      })
      child.on('close', (code) => {
        if (settled) return
        const text = Buffer.concat(output).toString('utf8').trim()
        let reply
        try { reply = JSON.parse(text) } catch { finish(new LarkAgentXError('protocol', 'LarkAgentX bridge 返回无效 JSON。')); return }
        if (code !== 0 || reply?.ok === false) finish(safeError(reply))
        else finish(null, reply?.result ?? reply)
      })
      child.stdin.end(JSON.stringify({ op, ...payload }) + '\n')
    })
  }

  return { request, config }
}

function validPosition(message) {
  const position = Number(message?.message_position)
  const time = Number(message?.create_time)
  if (!Number.isSafeInteger(position) || position <= 0 || !Number.isSafeInteger(time) || time <= 0) return undefined
  return { position, time }
}

function matchesMemberMention(message, member, allowNameMention) {
  return Array.isArray(message?.mentions) && message.mentions.some((entry) =>
    entry && (entry.id === member.id || (allowNameMention && member.name && entry.name === member.name)))
}

function officialEvidence(messages, member, { allowNameMention = true } = {}) {
  const eligible = (messages ?? []).filter((message) => message && !message.deleted && validPosition(message))
  const sent = eligible.find((message) => message?.sender?.id === member.id)
  if (sent) return { kind: 'sender', ...validPosition(sent) }
  const textMention = eligible.find((message) =>
    (!message.msg_type || message.msg_type === 'text') && matchesMemberMention(message, member, allowNameMention))
  if (textMention) return { kind: 'mention', ...validPosition(textMention) }
  const anyMention = eligible.find((message) => matchesMemberMention(message, member, allowNameMention))
  if (anyMention) return { kind: 'mention', ...validPosition(anyMention) }
  return undefined
}

export async function requestTarget(row, lark) {
  const chat = await lark.chatInfo(row.chat_id)
  const latest = await lark.latestMetadata(row.chat_id)
  const parent = row.parent_id ? await lark.messageMetadata(row.parent_id) : undefined
  const chatMessages = await lark.readContext(row.chat_id, 50)
  const threadMessages = row.thread_id && row.thread_id !== row.chat_id
    ? await lark.readContext(row.thread_id, 50)
    : []
  const candidates = [
    ...(parent ? [parent] : []),
    ...(chatMessages ?? []),
    ...(threadMessages ?? [])
  ].filter((message) => !message?.chat_id || message.chat_id === row.chat_id)
  return {
    chat: {
      open_id: row.chat_id,
      name: chat.name,
      latest: {
        position: Number(latest?.message_position),
        time: Number(latest?.create_time)
      }
    },
    parent: parent ? {
      open_id: row.parent_id,
      position: Number(parent.message_position),
      time: Number(parent.create_time),
      root_id: parent.root_id ?? '',
      thread_id: parent.thread_id ?? ''
    } : null,
    mentions: [
      ...(row.bots ?? []).map((bot) => ({
        open_id: bot.id,
        name: bot.name,
        is_bot: true,
        evidence: officialEvidence(candidates, bot, { allowNameMention: true })
      })),
      ...(row.users ?? []).map((user) => ({
        open_id: user.id,
        name: user.name,
        is_bot: false,
        evidence: officialEvidence(candidates, user, { allowNameMention: false })
      }))
    ]
  }
}

function messageText(message) {
  const raw = message?.body?.content ?? message?.content
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed?.text === 'string' ? parsed.text : raw
  } catch {
    return raw
  }
}

function mentionsMatch(message, bots = [], users = []) {
  const actual = Array.isArray(message?.mentions) ? message.mentions : []
  const botsOk = bots.every((bot) => actual.some((m) => m && (m.id === bot.id || (bot.name && m.name === bot.name))))
  const usersOk = users.every((user) => actual.some((m) => m && m.id === user.id))
  return botsOk && usersOk
}

function bodyMatches(message, row) {
  const text = messageText(message)
  if (typeof text !== 'string') return false
  const bots = row.bots ?? []
  const users = row.users ?? []
  if (!row.text) {
    if (!bots.length && !users.length) return false
    if (!mentionsMatch(message, bots, users)) return false
    let remaining = text
    for (const mention of message.mentions ?? []) {
      if (typeof mention?.key === 'string' && mention.key) remaining = remaining.replace(mention.key, '')
    }
    return remaining.trim() === ''
  }
  if (Array.isArray(message.mentions) && (bots.length || users.length) && !mentionsMatch(message, bots, users)) {
    return false
  }
  return text.includes(row.text)
}

async function backfill(lark, row, sentAt) {
  const items = await lark.readContext(row.thread_id ?? row.chat_id, 50)
  const matches = items.filter((message) => isMessageId(message?.message_id) && !message.deleted &&
    message.chat_id === row.chat_id && message.sender?.id === row.owner_id &&
    (!row.parent_id || message.parent_id === row.parent_id) &&
    (!row.thread_id || message.thread_id === row.thread_id) &&
    Number(message.create_time) >= sentAt - 5000 && Number(message.create_time) <= sentAt + 120_000 &&
    bodyMatches(message, row))
  return matches.length === 1 ? matches[0].message_id : null
}

const SAFE_FAILURE_REASONS = new Set(['auth', 'rate', 'breaker', 'mapping', 'rejected', 'identity'])

export function createTransport({ options, lark, signal, now = Date.now, spawnProcess }) {
  const bridge = createBridge(options, { signal, spawnProcess })
  async function send(row) {
    let target
    try {
      target = await requestTarget(row, lark)
    } catch {
      signal?.throwIfAborted()
      return { status: 'failed', reason: 'mapping' }
    }
    const sentAt = now()
    let result
    try {
      result = await bridge.request('send', { row: {
        cid: row.cid, text: row.text, in_thread: row.in_thread, target
      } })
    } catch (error) {
      if (error instanceof LarkAgentXError) {
        if (SAFE_FAILURE_REASONS.has(error.kind)) return { status: 'failed', reason: error.kind }
        if (error.kind === 'setup') return { status: 'failed', reason: 'rejected' }
      }
      return { status: 'unknown' }
    }
    const messageId = await backfill(lark, row, sentAt).catch(() => null)
    if (!result?.internal_id || !/^[1-9]\d*$/.test(String(result.internal_id))) {
      return { status: 'unknown' }
    }
    return { status: 'sent', internalId: String(result.internal_id), messageId }
  }
  async function recall(row) {
    if (!/^[1-9]\d*$/.test(String(row.internal_id ?? ''))) return { status: 'failed' }
    try {
      const result = await bridge.request('recall', { internal_id: String(row.internal_id), cid: row.cid })
      return result?.status === 'recalled' ? { status: 'recalled' } : { status: 'unknown' }
    } catch (error) {
      if (error instanceof LarkAgentXError && (SAFE_FAILURE_REASONS.has(error.kind) || error.kind === 'setup')) {
        return { status: 'failed' }
      }
      return { status: 'unknown' }
    }
  }
  return { send, recall }
}

export function createDoctor({ options, signal, spawnProcess }) {
  return async () => {
    try {
      const bridge = createBridge(options, { signal, spawnProcess })
      const result = await bridge.request('status')
      const ready = result?.ready === true
      return [{ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: ready,
        severity: 'warning', next: ready ? '本机 Python 桥接和登录凭据已就绪。' : '本机 Python 桥接可调用，但登录凭据未就绪，请检查隔离 home。' }]
    } catch {
      return [{ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: false,
        severity: 'warning', next: '请检查 Python、bridge 脚本和隔离 home。' }]
    }
  }
}
