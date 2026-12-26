import { once } from 'node:events'
import { dataRoot, manifest } from './installation.mjs'
import { configure, InputError, readLocalConfig, sendingEnabled } from './config.mjs'
import { LarkError } from './lark.mjs'
import { StateError } from './state.mjs'
import { executeOperation } from './operations.mjs'
import { readArgs } from './runtime.mjs'

const string = { type: 'string', minLength: 1, maxLength: 512 }
const optionalEmptyString = { type: 'string', minLength: 0, maxLength: 512 }
const bool = { type: 'boolean' }
const posInt = { type: 'integer', minimum: 1 }
const nonNegInt = { type: 'integer', minimum: 0 }
const subTarget = { oneOf: [posInt, { type: 'string', minLength: 1, maxLength: 64 }] }
const bot = { ...string, description: '本机 Orca bot 名称或 ID，默认使用当前会话。' }
const docFilterProps = {
  exclude_ai: { ...bool, description: '排除 AI 标记回复（新建文档订阅默认 true，传 false 关闭）。' },
  only_users: optionalEmptyString,
  exclude_users: optionalEmptyString,
  exclude_prefixes: optionalEmptyString,
  exclude_suffixes: optionalEmptyString,
  only_comments: optionalEmptyString,
  also_users: optionalEmptyString,
  watch_edits: bool,
  include_thread: bool,
  notify_solved: bool,
  include_comment_range: bool,
  quiet_minutes: nonNegInt,
  watch_body_edits: bool,
  ignore_editors: optionalEmptyString,
  watch_body_revisions: bool,
  body_quiet_minutes: nonNegInt,
  watch_shares: bool,
  watch_reactions: bool,
  watch_cells: bool,
  watch_cells_range: string
}
const notifyTypeSchema = { ...string, enum: ['handoff', 'question', 'status'] }
const docTypeSchema = { ...string, enum: ['docx', 'doc', 'sheet', 'bitable', 'slides', 'wiki'] }
const statusFilterSchema = {
  ...string,
  enum: ['active', 'paused', 'retired', 'all', 'expired', 'retired_item_closed', 'retired_target_gone', 'retired_doc_inaccessible']
}
const definitions = [
  ['wake', '登记 bot 的固定会话自动化。', { target: string, bot }, ['target']],
  ['sub', '订阅群、话题或飞书云文档，默认有效期 14 天。', {
    target: string, doc: string, until: string, types: string, note: string, bot,
    item: posInt, chat: string, on: string, notify_type: notifyTypeSchema, extra_note: string,
    doc_type: docTypeSchema, doc_title: string, sheet_id: string, no_baseline: bool,
    include_fields: optionalEmptyString, ...docFilterProps, json: bool
  }],
  ['subs', '只读列出或筛选订阅，支持 Check 6 Schema v1 JSON 输出。', {
    bot, all_bots: bool, kind: { ...string, enum: ['chat', 'thread', 'doc'] },
    status: statusFilterSchema, doc: string, item: posInt, json: bool
  }],
  ['sub-show', '只读查看单条订阅详情（支持数字 ID 或 SUB-...）。', {
    target: subTarget, bot, all_bots: bool, json: bool
  }, ['target']],
  ['sub-update', '更新已有订阅的有效期、备注、关联事项或文档过滤规则。', {
    target: subTarget, bot, until: string, touch: bool, note: optionalEmptyString, types: string,
    item: posInt, clear_item: bool, chat: string, on: string, clear_on: bool,
    notify_type: notifyTypeSchema, extra_note: optionalEmptyString,
    doc_title: string, sheet_id: string, include_fields: optionalEmptyString,
    ...docFilterProps, json: bool
  }, ['target']],
  ['sub-pause', '暂停指定订阅。', { target: subTarget, bot, json: bool }, ['target']],
  ['sub-resume', '恢复暂停、到期或已退订的订阅。', {
    target: subTarget, bot, until: string, note: string, clear_item: bool, json: bool
  }, ['target']],
  ['unsub', '取消指定编号（数字 ID 或 SUB-...）的订阅。', { target: subTarget, bot, json: bool }, ['target']],
  ['gc', '执行四层废弃订阅巡检与清理（默认 dry_run: true 演练模式）。', {
    dry_run: bool, purge_days: posInt, silent_days: posInt, json: bool
  }],
  ['doc-poll', '手动触发飞书云文档评论与变更轮询（支持 --dry-run 演练与单条指定）。', {
    id: subTarget, dry_run: bool, json: bool
  }],
  ['import-doc-subs', '从旧版文档评论订阅目录无损导入至 Message Hub（默认 dry_run: true 演练模式）。', {
    from: string, include_inactive: bool, sync_cursors: bool, dry_run: bool, json: bool
  }, ['from']],
  ['export-doc-subs', '将 Message Hub 文档订阅导出为旧版 JSON 目录以便应急回滚（默认 dry_run: true 演练模式）。', {
    to: string, include_inactive: bool, dry_run: bool, json: bool
  }, ['to']],
  ['inbox', '领取并确认该 bot 的待取件。', { bot }],
  ['read', '按消息编号读取正文。', { ids: { type: 'array', items: string, minItems: 1, maxItems: 50 } }, ['ids']],
  ['context', '读取群或话题最近十条消息。', { target: string }, ['target']],
  ['find-chat', '按关键词搜索可读群。', { query: string }, ['query']],
  ['find-user', '只读按关键词或邮箱搜索用户，返回 open_id 与已有私聊编号。', { query: string, json: bool }, ['query']],
  ['find-dm', '只读按用户 open_id 查询对应私聊会话编号与状态。', { user: string, json: bool }, ['user']],
  ['doctor', '检查本机安装、授权、投递、更新、订阅健康和轮询。', {}],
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
      request_key: { ...string, maxLength: 128 }, reply_to: string, chat: string, to_user: string,
      format: { ...string, enum: ['text', 'markdown'] },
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
  if (schema.oneOf) return schema.oneOf.some((branch) => valid(value, branch))
  if (schema.enum && !schema.enum.includes(value)) return false
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'string') {
    const min = schema.minLength ?? 1
    return typeof value === 'string' && value.length >= min && value.length <= schema.maxLength
  }
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum
  return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems &&
    value.every((item) => valid(item, schema.items))
}

const triStateBoolKeys = [
  'exclude_ai', 'watch_edits', 'include_thread', 'notify_solved', 'include_comment_range',
  'watch_body_edits', 'watch_body_revisions', 'watch_shares', 'watch_reactions', 'watch_cells'
]
const subValueKeys = [
  'doc', 'item', 'chat', 'on', 'notify_type', 'extra_note', 'doc_type', 'doc_title', 'sheet_id',
  'include_fields', 'only_users', 'exclude_users', 'exclude_prefixes', 'exclude_suffixes',
  'only_comments', 'also_users', 'quiet_minutes', 'ignore_editors', 'body_quiet_minutes',
  'watch_cells_range', 'kind', 'status', 'purge_days', 'silent_days', 'id', 'from', 'to'
]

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
    for (const key of ['reply_to', 'chat', 'to_user', 'format', 'request_key', 'text', 'transport']) {
      if (args[key] !== undefined) argv.push(`--${key.replace('_', '-')}`, args[key])
    }
    if (args.in_thread) argv.push('--in-thread')
    for (const bot of args.mention_bot ?? []) argv.push('--mention-bot', bot)
    for (const user of args.mention_user ?? []) argv.push('--mention-user', user)
    return readArgs(argv)
  }
  if (args.target !== undefined) argv.push(String(args.target))
  if (args.ids) argv.push(...args.ids)
  for (const key of ['query', 'user', 'until', 'types', 'note', 'bot', 'route', 'verified', 'closed']) {
    if (args[key] !== undefined) argv.push(`--${key}`, String(args[key]))
  }
  for (const key of subValueKeys) {
    if (args[key] !== undefined) argv.push(`--${key.replaceAll('_', '-')}`, String(args[key]))
  }
  for (const key of triStateBoolKeys) {
    if (args[key] === true) argv.push(`--${key.replaceAll('_', '-')}`)
    else if (args[key] === false) argv.push(`--no-${key.replaceAll('_', '-')}`)
  }
  if (args.all_bots) argv.push('--all-bots')
  if (args.no_baseline) argv.push('--no-baseline')
  if (args.touch) argv.push('--touch')
  if (args.clear_item) argv.push('--clear-item')
  if (args.clear_on) argv.push('--clear-on')
  if (args.include_inactive === true) argv.push('--include-inactive')
  else if (name === 'export-doc-subs' && args.include_inactive === false) argv.push('--active-only')
  if (args.sync_cursors) argv.push('--sync-cursors')
  if (name === 'gc') {
    argv.push(args.dry_run === false ? '--apply' : '--dry-run')
    if (args.json !== false) argv.push('--json')
  } else if (name === 'import-doc-subs' || name === 'export-doc-subs') {
    if (args.dry_run !== false) argv.push('--dry-run')
    if (args.json !== false) argv.push('--json')
  } else if (name === 'doc-poll') {
    if (args.dry_run) argv.push('--dry-run')
    if (args.json !== false) argv.push('--json')
  } else if (args.json) {
    argv.push('--json')
  }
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
