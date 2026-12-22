import { once } from 'node:events'
import { dataRoot, manifest } from './installation.mjs'
import { configure, InputError, readLocalConfig, sendingEnabled } from './config.mjs'
import { LarkError } from './lark.mjs'
import { StateError } from './state.mjs'
import { executeOperation } from './operations.mjs'
import { readArgs } from './runtime.mjs'

const string = { type: 'string', minLength: 1, maxLength: 512 }
const bot = { ...string, description: '本机 Orca bot 名称或 ID，默认使用当前会话。' }
const definitions = [
  ['wake', '登记 bot 的固定会话自动化。', { target: string, bot }, ['target']],
  ['sub', '订阅群或话题，到期时间须带时区。', { target: string, until: string, types: string, note: string, bot }, ['target', 'until']],
  ['subs', '列出 bot 的有效订阅。', { bot }],
  ['unsub', '取消指定编号的订阅。', { target: { type: 'integer', minimum: 1 }, bot }, ['target']],
  ['inbox', '领取并确认该 bot 的待取件。', { bot }],
  ['read', '按消息编号读取正文。', { ids: { type: 'array', items: string, minItems: 1, maxItems: 50 } }, ['ids']],
  ['context', '读取群或话题最近十条消息。', { target: string }, ['target']],
  ['find-chat', '按关键词搜索可读群。', { query: string }, ['query']],
  ['doctor', '检查本机安装、授权、投递、更新和轮询。', {}],
  ['status', '读取后台任务、游标和路由状态。可同时指定 target（完整消息编号）和 route 查询单条结案记录。', { target: string, route: string }],
  ['reconcile', '对一条失败消息登记证据或人工结案。verified（证据）和 closed（原因）只能提供一项。', { target: string, route: string, verified: string, closed: string }, ['target', 'route']],
  ['ack-update', '确认并清除回退告警。', {}]
]
export const tools = definitions.map(([name, description, properties, required = []]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }
}))
const sendTool = {
  name: 'send', description: '以本人身份请求网页发送。按当前 bot、群和动作授权，其他调用需本人确认。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['request_key'],
    properties: {
      request_key: { ...string, maxLength: 128 }, reply_to: string, chat: string,
      in_thread: { type: 'boolean' }, text: { ...string, maxLength: 4000 },
      mention_bot: { type: 'array', minItems: 1, maxItems: 20, items: string },
      mention_user: { type: 'array', minItems: 1, maxItems: 20, items: string, description: '提及真人需要本人逐条确认。' },
      transport: { ...string, enum: ['web', 'larkagentx'] }
    }
  }
}

export function availableTools(root) {
  try {
    const config = configure(readLocalConfig(root) ?? {})
    if (sendingEnabled(config) && config.send.trigger === 'bots') return [...tools, sendTool]
  } catch {
    // Keep diagnostics available when configuration needs repair.
  }
  return tools
}

function valid(value, schema) {
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'string') return typeof value === 'string' && value.length >= 1 && value.length <= schema.maxLength
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum
  return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems &&
    value.every((item) => valid(item, schema.items))
}

export function toolArgs(name, args, enabled = tools) {
  const tool = enabled.find((item) => item.name === name)
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) throw new InputError('工具或参数无效。')
  const { properties, required } = tool.inputSchema
  if (name === 'reconcile' && (Object.hasOwn(args, 'verified') === Object.hasOwn(args, 'closed'))) {
    throw new InputError('请在送达证据和结案原因中选择一项。')
  }
  if (!required.every((key) => Object.hasOwn(args, key)) || !Object.entries(args).every(([key, value]) =>
    Object.hasOwn(properties, key) && valid(value, properties[key]))) throw new InputError('参数与工具定义不符。')
  const argv = [name]
  if (name === 'send') {
    for (const key of ['reply_to', 'chat', 'request_key', 'text', 'transport']) {
      if (args[key] !== undefined) argv.push(`--${key.replace('_', '-')}`, args[key])
    }
    if (args.in_thread) argv.push('--in-thread')
    for (const bot of args.mention_bot ?? []) argv.push('--mention-bot', bot)
    for (const user of args.mention_user ?? []) argv.push('--mention-user', user)
  }
  if (args.target !== undefined) argv.push(String(args.target))
  if (args.ids) argv.push(...args.ids)
  for (const key of ['query', 'until', 'types', 'note', 'bot', 'route', 'verified', 'closed']) if (args[key] !== undefined) argv.push(`--${key}`, args[key])
  if (name === 'doctor') argv.push('--json')
  return readArgs(argv)
}

export async function callTool(name, args, options) {
  const output = []
  const parsed = toolArgs(name, args, name === 'send' ? availableTools(options.root) : tools)
  try {
    const code = await executeOperation(parsed, { ...options, mcp: true, print: (line) => output.push(line) })
    return { content: [{ type: 'text', text: output.join('\n') }], isError: Boolean(code) }
  } catch (error) {
    const known = error instanceof InputError || error instanceof StateError || error instanceof LarkError
    return { content: [{ type: 'text', text: known ? error.message : '本机操作未完成。' }], isError: true }
  }
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const maxFrameBytes = 64 * 1024

export async function serve(signal, input = process.stdin, output = process.stdout) {
  let initialized = false
  const requests = new Map()
  const send = (message) => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const error = (id, code, message) => send({ id, error: { code, message } })
  async function handle(line) {
    let request
    try { request = JSON.parse(line) } catch { return error(null, -32700, 'Parse error') }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') return error(null, -32600, 'Invalid request')
    const { method, params, id } = request
    if (id === undefined) {
      if (method === 'notifications/cancelled') requests.get(params?.requestId)?.abort()
      return
    }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return error(null, -32600, 'Invalid request ID')
    if (method === 'initialize') {
      if (typeof params?.protocolVersion !== 'string') return error(id, -32602, 'Missing protocol version')
      initialized = true
      return send({ id, result: { protocolVersion: protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0],
        serverInfo: { name: 'message-hub', version: manifest.version }, capabilities: { tools: {} } } })
    }
    if (method === 'ping') return send({ id, result: {} })
    if (!initialized) return error(id, -32600, 'Initialize first')
    if (method === 'tools/list') return send({ id, result: { tools: availableTools(dataRoot()) } })
    if (method !== 'tools/call') return error(id, -32601, 'Method not found')
    if (requests.size >= 8 || requests.has(id)) return error(id, -32600, 'Request limit reached')
    const controller = new AbortController()
    requests.set(id, controller)
    try {
      const result = await callTool(params?.name, params?.arguments ?? {}, { root: dataRoot(),
        signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120_000)]) })
      send({ id, result })
    } catch { error(id, -32602, 'Invalid tool arguments') } finally { requests.delete(id) }
  }
  const pending = new Set()
  let remainder = Buffer.alloc(0)
  const stop = () => input.destroy()
  signal.addEventListener('abort', stop, { once: true })
  try {
    for await (const chunk of input) {
      const bytes = Buffer.concat([remainder, chunk])
      let start = 0
      for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
        if (end - start > maxFrameBytes) throw new Error('Frame too large')
        const work = handle(bytes.toString('utf8', start, end))
        pending.add(work)
        work.finally(() => pending.delete(work))
        if (output.writableNeedDrain) await once(output, 'drain', { signal })
      }
      remainder = bytes.subarray(start)
      if (remainder.length > maxFrameBytes) throw new Error('Frame too large')
    }
  } finally {
    signal.removeEventListener('abort', stop)
    await Promise.allSettled(pending)
  }
}
