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
        env: { ...process.env, LARKX_HOME: config.home, LARKX_NO_DOTENV: '1', PYTHONUNBUFFERED: '1' },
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

function officialEvidence(messages, id) {
  const item = (messages ?? []).find((message) => message?.sender?.id === id && !message.deleted)
  if (!item) return undefined
  const position = Number(item.message_position)
  const time = Number(item.create_time)
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(time)) return undefined
  return { position, time }
}

async function requestTarget(row, lark) {
  const chat = await lark.chatInfo(row.chat_id)
  const latest = await lark.latestMetadata(row.chat_id)
  const messages = await lark.readContext(row.thread_id ?? row.chat_id, 50)
  const parent = row.parent_id ? await lark.messageMetadata(row.parent_id) : undefined
  return {
    chat: { open_id: row.chat_id, name: chat.name, latest: {
      position: Number(latest?.message_position), time: Number(latest?.create_time)
    } },
    parent: parent ? { open_id: row.parent_id, position: Number(parent.message_position), time: Number(parent.create_time),
      root_id: parent.root_id ?? '', thread_id: parent.thread_id ?? '' } : null,
    mentions: row.bots.map((bot) => ({ open_id: bot.id, name: bot.name, evidence: officialEvidence(messages, bot.id) }))
  }
}

async function backfill(lark, row, sentAt) {
  const items = await lark.readContext(row.thread_id ?? row.chat_id, 50)
  const matches = items.filter((message) => isMessageId(message?.message_id) && !message.deleted &&
    message.chat_id === row.chat_id && message.sender?.id === row.owner_id &&
    (!row.parent_id || message.parent_id === row.parent_id) &&
    (!row.thread_id || message.thread_id === row.thread_id) &&
    Number(message.create_time) >= sentAt && Number(message.create_time) <= sentAt + 120_000 &&
    typeof message.content === 'string' && message.content.includes(row.text))
  return matches.length === 1 ? matches[0].message_id : null
}

export function createTransport({ options, lark, signal, now = Date.now, spawnProcess }) {
  const bridge = createBridge(options, { signal, spawnProcess })
  async function send(row) {
    const target = await requestTarget(row, lark)
    const sentAt = now()
    const result = await bridge.request('send', { row: {
      cid: row.cid, text: row.text, in_thread: row.in_thread, target
    } })
    const messageId = await backfill(lark, row, sentAt).catch(() => null)
    if (!result?.internal_id || !/^\d+$/.test(String(result.internal_id))) {
      return { status: 'unknown' }
    }
    return { status: 'sent', internalId: String(result.internal_id), messageId }
  }
  async function recall(row) {
    if (!/^\d+$/.test(String(row.internal_id ?? ''))) return { status: 'failed' }
    const result = await bridge.request('recall', { internal_id: String(row.internal_id), cid: row.cid })
    return result?.status === 'recalled' ? { status: 'recalled' } : { status: 'unknown' }
  }
  return { send, recall }
}

export function createDoctor({ options, signal }) {
  const bridge = createBridge(options, { signal })
  return async () => {
    try {
      const result = await bridge.request('status')
      return [{ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: result?.version === '2.1.0' || result?.ready === true,
        severity: 'warning', next: '本机 Python 桥接可调用。' }]
    } catch {
      return [{ id: 'larkagentx_bridge', item: 'LarkAgentX 桥接', ok: false,
        severity: 'warning', next: '请检查 Python、bridge 脚本和隔离 home。' }]
    }
  }
}
