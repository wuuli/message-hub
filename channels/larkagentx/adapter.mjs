import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { isChatId, isMessageId } from '../../lark.mjs'
import { openState } from '../../state.mjs'
import { channelStore } from '../../channels.mjs'
import { channelHealth } from './receive.mjs'

const MAX_REPLY_BYTES = 1_048_576
const MAX_EVENT_LINE_BYTES = 64 * 1024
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
  const kind = ['auth', 'network', 'rate', 'breaker', 'mapping', 'rejected', 'protocol', 'identity', 'unknown']
    .includes(reply?.reason) ? reply.reason : 'protocol'
  return new LarkAgentXError(kind, `LarkAgentX bridge ${kind}`)
}

function bridgeEnv(home) {
  return {
    ...process.env,
    LARKX_HOME: home,
    LARKX_NO_DOTENV: '1',
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8'
  }
}

export function createBridge(options, { signal, spawnProcess = spawn } = {}) {
  const config = bridgeConfig(options)

  async function request(op, payload = {}, requestSignal = signal) {
    requestSignal?.throwIfAborted()
    return await new Promise((resolve, reject) => {
      const child = spawnProcess(config.python, [config.bridge], {
        env: bridgeEnv(config.home),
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

export function createReceiveStream(options, { signal, spawnProcess = spawn } = {}) {
  const config = bridgeConfig(options)

  async function listen({ onConnected, onEvent, onHeartbeat, signal: runSignal = signal } = {}) {
    runSignal?.throwIfAborted()
    return await new Promise((resolve, reject) => {
      const child = spawnProcess(config.python, [config.bridge], {
        env: bridgeEnv(config.home),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
      let settled = false
      let remainder = Buffer.alloc(0)
      const stop = () => {
        try { child.kill() } catch {}
      }
      const finish = (error) => {
        if (settled) return
        settled = true
        runSignal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve()
      }
      const abort = () => {
        stop()
        finish(null)
      }
      const fail = (error) => {
        stop()
        finish(error)
      }
      const handleLine = (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let message
        try {
          message = JSON.parse(trimmed)
        } catch {
          fail(new LarkAgentXError('protocol', 'LarkAgentX listen 返回无效 JSON。'))
          return
        }
        if (!message || typeof message !== 'object') {
          fail(new LarkAgentXError('protocol', 'LarkAgentX listen 事件格式无效。'))
          return
        }
        if (message.ok === false || message.event === 'error') {
          fail(safeError(message))
          return
        }
        if (message.event === 'connected') {
          onConnected?.({
            userId: message.user_id != null ? String(message.user_id) : '',
            region: typeof message.region === 'string' ? message.region : ''
          })
          return
        }
        if (message.event === 'heartbeat') {
          onHeartbeat?.()
          return
        }
        if (message.event === 'message') {
          onEvent?.({
            chat_id: message.chat_id != null ? String(message.chat_id) : '',
            chat_type: message.chat_type,
            from_id: message.from_id != null ? String(message.from_id) : '',
            at_me: message.at_me === true,
            create_time: message.create_time,
            msg_id: message.msg_id != null ? String(message.msg_id) : ''
          })
        }
      }

      runSignal?.addEventListener('abort', abort, { once: true })
      child.on('error', () => fail(new LarkAgentXError('setup', '无法启动 LarkAgentX listen 进程。')))
      child.stdout.on('data', (chunk) => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const combined = remainder.length ? Buffer.concat([remainder, buf]) : buf
        let start = 0
        for (let end; (end = combined.indexOf(10, start)) >= 0; start = end + 1) {
          if (end - start > MAX_EVENT_LINE_BYTES) {
            fail(new LarkAgentXError('protocol', 'LarkAgentX listen 单行事件过大。'))
            return
          }
          handleLine(combined.toString('utf8', start, end))
          if (settled) return
        }
        remainder = combined.subarray(start)
        if (remainder.length > MAX_EVENT_LINE_BYTES) {
          fail(new LarkAgentXError('protocol', 'LarkAgentX listen 单行事件过大。'))
        }
      })
      child.stderr.on('data', () => {})
      child.on('close', () => {
        if (settled) return
        if (remainder.length) {
          handleLine(remainder.toString('utf8'))
          remainder = Buffer.alloc(0)
          if (settled) return
        }
        if (runSignal?.aborted) finish(null)
        else finish(new LarkAgentXError('network', 'LarkAgentX listen 连接已断开。'))
      })
      child.stdin.end(JSON.stringify({ op: 'listen' }) + '\n')
    })
  }

  return { listen, config }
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

async function safeCall(obj, method, ...args) {
  if (typeof obj?.[method] !== 'function') return null
  try {
    return await obj[method](...args)
  } catch {
    return null
  }
}

export async function requestTarget(row, lark) {
  if (row.chat_type === 'p2p') {
    const userProfile = row.target_user_id ? await safeCall(lark, 'getUser', row.target_user_id) : null
    const chatId = isChatId(row.chat_id) ? row.chat_id : (isChatId(userProfile?.p2pChatId) ? userProfile.p2pChatId : null)
    const chat = chatId ? await safeCall(lark, 'chatInfo', chatId) : null
    const latestRaw = chatId ? await safeCall(lark, 'latestMetadata', chatId) : null
    const latest = validPosition(latestRaw) ?? null
    const parent = row.parent_id ? await lark.messageMetadata(row.parent_id) : undefined
    return {
      kind: 'p2p',
      chat: {
        open_id: chatId,
        name: chat?.name ?? row.target_user_name ?? userProfile?.name ?? '',
        latest
      },
      user: {
        open_id: row.target_user_id ?? userProfile?.openId ?? null,
        name: row.target_user_name ?? userProfile?.name ?? '',
        email: userProfile?.email ?? null,
        department: userProfile?.department ?? null
      },
      parent: parent ? {
        open_id: row.parent_id,
        position: Number(parent.message_position),
        time: Number(parent.create_time),
        root_id: parent.root_id ?? '',
        thread_id: parent.thread_id ?? ''
      } : null,
      mentions: []
    }
  }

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
    kind: 'group',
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

function extractPostText(parsed) {
  const root = parsed?.zh_cn ?? parsed?.en_us ?? parsed
  if (!root || typeof root !== 'object') return null
  const lines = []
  if (typeof root.title === 'string' && root.title) lines.push(root.title)
  if (!Array.isArray(root.content)) return lines.length ? lines.join('\n') : null
  for (const paragraph of root.content) {
    if (!Array.isArray(paragraph)) continue
    const pieces = []
    for (const node of paragraph) {
      if (!node || typeof node !== 'object') continue
      if (typeof node.text === 'string') pieces.push(node.text)
      else if (typeof node.user_name === 'string') pieces.push(`@${node.user_name}`)
    }
    lines.push(pieces.join(''))
  }
  return lines.join('\n')
}

function normalizeMarkdownText(value) {
  return String(value ?? '')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)/gm, '')
    .replace(/(\*\*|__|~~|\*|_)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function messageText(message) {
  const raw = message?.body?.content ?? message?.content
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.text === 'string') return parsed.text
    const post = extractPostText(parsed)
    return post !== null ? post : raw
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
  if (text.includes(row.text)) return true
  if (row.format === 'markdown') {
    const expected = normalizeMarkdownText(row.text)
    const actual = normalizeMarkdownText(text)
    return Boolean(expected) && actual.includes(expected)
  }
  return false
}

async function backfill(lark, row, sentAt) {
  let chatId = isChatId(row.chat_id) ? row.chat_id : null
  if (!chatId && row.chat_type === 'p2p' && row.target_user_id) {
    const dm = await safeCall(lark, 'findDirectChat', row.target_user_id)
    if (isChatId(dm?.chatId)) chatId = dm.chatId
  }
  if (!chatId) return { messageId: null, chatId: null }
  const items = await lark.readContext(row.thread_id ?? chatId, 50)
  const matches = items.filter((message) => isMessageId(message?.message_id) && !message.deleted &&
    message.chat_id === chatId && message.sender?.id === row.owner_id &&
    (!row.parent_id || message.parent_id === row.parent_id) &&
    (!row.thread_id || message.thread_id === row.thread_id) &&
    Number(message.create_time) >= sentAt - 5000 && Number(message.create_time) <= sentAt + 120_000 &&
    bodyMatches(message, row))
  return { messageId: matches.length === 1 ? matches[0].message_id : null, chatId }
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
      result = await bridge.request('send', {
        row: {
          cid: row.cid,
          text: row.text,
          format: row.format ?? 'text',
          in_thread: row.in_thread,
          target
        }
      })
    } catch (error) {
      if (error instanceof LarkAgentXError) {
        if (SAFE_FAILURE_REASONS.has(error.kind)) return { status: 'failed', reason: error.kind }
        if (error.kind === 'setup') return { status: 'failed', reason: 'rejected' }
      }
      return { status: 'unknown' }
    }
    const filled = await backfill(lark, row, sentAt).catch(() => ({ messageId: null, chatId: null }))
    if (!result?.internal_id || !/^[1-9]\d*$/.test(String(result.internal_id))) {
      return { status: 'unknown' }
    }
    return {
      status: 'sent',
      internalId: String(result.internal_id),
      messageId: filled.messageId,
      ...(!isChatId(row.chat_id) && isChatId(filled.chatId) ? { chatId: filled.chatId } : {})
    }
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

export function createDoctor({ root, options, signal, now = Date.now, spawnProcess }) {
  return async () => {
    const checks = []
    try {
      const bridge = createBridge(options, { signal, spawnProcess })
      const result = await bridge.request('status')
      const ready = result?.ready === true
      checks.push({ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: ready,
        severity: 'warning', next: ready ? '本机 Python 桥接和登录凭据已就绪。' : '本机 Python 桥接可调用，但登录凭据未就绪，请检查隔离 home。' })
    } catch {
      checks.push({ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: false,
        severity: 'warning', next: '请检查 Python、bridge 脚本和隔离 home。' })
    }
    let state = null
    try {
      state = root ? openState(join(root, '.bridge'), false, false) : null
      const store = state ? channelStore(state, 'larkagentx', 'receive') : null
      checks.push(channelHealth(store, now(), Boolean(options?.receive)))
    } catch {
      checks.push({ id: 'larkagentx_channel', item: 'LarkAgentX 入站接收', ok: false,
        severity: 'warning', next: '无法读取本地 LarkAgentX 入站接收状态。' })
    } finally {
      state?.close()
    }
    return checks
  }
}
