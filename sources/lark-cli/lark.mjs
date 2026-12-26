import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'

const WINDOWS = process.platform === 'win32'
const ENTRY_SUFFIX = ['node_modules', '@larksuite', 'cli', 'scripts', 'run.js']
const SEARCH_LIMITS = { timeoutMs: 20_000, stdoutBytes: 16 * 1024 * 1024, stderrBytes: 256 * 1024 }
const SERVER_REFUSALS = new Set(['missing_scope', 'token_scope_insufficient', 'app_scope_not_applied'])
const MESSAGES_PATH = '/open-apis/im/v1/messages'
const CHATS_PATH = '/open-apis/im/v1/chats'
const CHAT_ACCESS_FIELDS = `{
  ok, identity, data: (if (.data | type) == "object" then {items: (.data.items // []) | map(.message_id)} else null end)
}`
const CHAT_SEARCH_FIELDS = `{
  ok, identity, data: (.data | {
    has_more, total, notice: (.notice != null and .notice != ""),
    chats: (if (.chats | type) == "array" then [.chats[] | {chat_id, name, member_count, user_count}] else null end)
  })
}`
const USER_SEARCH_FIELDS = `{
  ok, identity, data: (.data | {
    has_more,
    users: (if (.users | type) == "array" then [.users[] | {
      open_id, localized_name, name, email, enterprise_email, department,
      p2p_chat_id, has_chatted, is_cross_tenant, is_activated, chat_recency_hint
    }] else null end)
  })
}`
const P2P_CHAT_LIST_FIELDS = `{
  ok, identity, data: (.data | {
    has_more,
    chats: (if (.chats | type) == "array" then [.chats[] | {
      chat_id, name, chat_mode, p2p_target_type, p2p_target_id
    }] else null end)
  })
}`
const MESSAGE_FIELDS = `{
  message_id, chat_id, thread_id, root_id, parent_id, create_time, deleted, msg_type,
  message_position, thread_message_position,
  sender: (.sender | {id, sender_type}),
  mentions: [(.mentions // [])[] | {id}]
}`
const LIST_FIELDS = `{
  ok, identity, data: (.data | {
    has_more, page_token,
    items: (if (.items | type) == "array" then [.items[] | ${MESSAGE_FIELDS}] else null end)
  })
}`
const MATCH_FIELDS = `{
  ok, identity, data: (.data | {
    has_more, page_token,
    items: (if (.items | type) == "array" then [.items[].meta_data.message_id] else null end)
  })
}`

const REACTION_FIELDS = '{reaction_id, emoji_type: (.emoji_type // .reaction_type.emoji_type), operator_type: .operator.operator_type, operator_id: .operator.operator_id}'
const REACTION_PAGES = 20
const readReaction = (item) => ({
  id: typeof item?.reaction_id === 'string' ? item.reaction_id : null, emojiType: item?.emoji_type,
  operatorType: item?.operator_type, operatorId: item?.operator_id
})

export const SEARCH_TYPES = ['mentioned', 'direct_message']
export const REQUIRED_SCOPES = [
  'search:message', 'im:message:readonly', 'im:message.group_msg:get_as_user', 'im:message.p2p_msg:get_as_user'
]
export const isOpenId = (value) => typeof value === 'string' && /^ou_[a-zA-Z0-9]{1,96}$/.test(value)
export const isChatId = (value) => typeof value === 'string' && /^oc_[a-zA-Z0-9]{1,96}$/.test(value)
export const isMessageId = (value) => typeof value === 'string' && /^om_[a-zA-Z0-9]{1,96}$/.test(value)
export const isThreadId = (value) => typeof value === 'string' && /^omt_[a-zA-Z0-9]{1,96}$/.test(value)

export class LarkError extends Error {
  constructor(message, kind = 'transient', outcome = kind) {
    super(message)
    this.kind = kind
    this.outcome = outcome
  }
}

export function findLarkEntry(configuredEntry) {
  const prefixes = [
    dirname(process.execPath),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean)
  ]
  if (!configuredEntry?.trim() && WINDOWS && process.env.NVM_HOME && existsSync(process.env.NVM_HOME)) {
    const versions = readdirSync(process.env.NVM_HOME, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
    prefixes.push(...versions.map((version) => join(process.env.NVM_HOME, version)))
  }
  const candidates = prefixes.flatMap((prefix) => [
    join(prefix, ...ENTRY_SUFFIX), ...(WINDOWS ? [] : [join(prefix, '..', 'lib', ...ENTRY_SUFFIX)])
  ])
  const entry = configuredEntry?.trim()
    ? resolve(configuredEntry)
    : candidates.find((candidate) => existsSync(candidate))
  if (!entry || !existsSync(entry) || !/\.[cm]?js$/i.test(entry)) {
    throw new LarkError('找不到 lark-cli 的 JS 入口，请设置 larkCliEntry。', 'invalid', 'setup')
  }
  if (basename(entry) === 'run.js' && basename(dirname(dirname(entry))) === 'cli') {
    const bin = resolve(dirname(entry), '..', 'bin', WINDOWS ? 'lark-cli.exe' : 'lark-cli')
    if (!existsSync(bin)) throw new LarkError('本机缺少 lark-cli 可执行文件。', 'invalid', 'setup')
  }
  return entry
}

export function terminate(child, { consumer = false } = {}) {
  if (!child.pid || child.exitCode !== null) return
  try {
    if (WINDOWS && consumer) {
      // The shared bus can be a detached grandchild. Never use taskkill /T on a consumer.
      const command = `Get-CimInstance Win32_Process -Filter "ParentProcessId=$env:HUB_CONSUMER_PARENT AND Name='lark-cli.exe'" |
        Where-Object { $_.CommandLine -match '\\bevent\\s+consume\\b' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        timeout: 5000, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, HUB_CONSUMER_PARENT: String(child.pid) }
      })
      child.kill()
    } else if (WINDOWS) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      spawnSync(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
        timeout: 5_000, stdio: 'ignore', windowsHide: true
      })
      child.kill()
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    child.kill()
  }
}

export function spawnLark(entry, args, stdin = 'ignore') {
  const env = {
    ...process.env,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1'
  }
  delete env.ORCA_WEBHOOK_URL
  return spawn(process.execPath, [entry, ...args], {
    env, stdio: [stdin, 'pipe', 'pipe'], detached: !WINDOWS, windowsHide: true
  })
}

function execute(entry, args, signal, timeoutMs = SEARCH_LIMITS.timeoutMs) {
  signal.throwIfAborted()
  return new Promise((resolveResult, reject) => {
    const child = spawnLark(entry, args)
    let failure
    function stop(error) {
      if (failure) return
      failure = error
      terminate(child)
    }
    const onAbort = () => stop(signal.reason)
    const timer = setTimeout(() => stop(new LarkError('lark-cli 查询超时。', 'transient', 'timeout')), timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })

    function capture(stream, limit) {
      const chunks = []
      let bytes = 0
      stream.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes <= limit) chunks.push(chunk)
        else stop(new LarkError('lark-cli 返回内容超过读取上限。'))
      })
      return chunks
    }

    const stdout = capture(child.stdout, SEARCH_LIMITS.stdoutBytes)
    const stderr = capture(child.stderr, SEARCH_LIMITS.stderrBytes)
    child.once('error', () => { failure ??= new LarkError('无法启动 lark-cli。', 'invalid', 'setup') })
    child.once('close', (code, exitSignal) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (failure) {
        if (failure instanceof LarkError) Object.assign(failure, { exitCode: code, exitSignal })
        reject(failure)
      }
      else resolveResult({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
    })
  })
}

function parseJson(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'))
  } catch {
    return null
  }
}

function parseReply({ code, stdout, stderr }) {
  const reply = parseJson(stdout)
  if (code === 0 && reply && reply.ok !== false) return reply
  const stderrJson = parseJson(stderr)
  const problem = reply?.error ?? stderrJson?.error
  const detailText = String(problem?.message ?? reply?.msg ?? stderr?.toString('utf8') ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .slice(0, 300)
  const httpStatus = Number(problem?.http_status ?? reply?.http_status ?? stderrJson?.http_status)
  if (problem?.type === 'authentication' || problem?.subtype === 'user_unauthorized') {
    const error = new LarkError('飞书用户登录失效，请由 当前用户重新登录。', 'auth')
    if (Number.isSafeInteger(problem?.code)) error.upstreamCode = problem.code
    if (detailText) error.detail = detailText
    throw error
  }
  if (SERVER_REFUSALS.has(problem?.subtype)) {
    const error = new LarkError('飞书用户授权缺少只读权限，请由 当前用户检查。', 'permissions')
    if (Number.isSafeInteger(problem?.code)) error.upstreamCode = problem.code
    if (detailText) error.detail = detailText
    throw error
  }
  const kind = ['network', 'rate_limit', 'api', 'timeout'].includes(problem?.type) ? problem.type : 'invalid_reply'
  const error = new LarkError('lark-cli 查询失败或返回无法识别的结果。', kind === 'invalid_reply' ? 'invalid' : 'transient', kind)
  if (Number.isSafeInteger(problem?.code)) error.upstreamCode = problem.code
  else if (Number.isSafeInteger(reply?.code) && reply.code !== 0) error.upstreamCode = reply.code
  if (Number.isSafeInteger(httpStatus) && httpStatus > 0) error.httpStatus = httpStatus
  if (detailText) error.detail = detailText
  throw error
}

export function interpretAuth(reply, now) {
  const user = reply.identities?.user
  const canRefresh = user?.tokenStatus === 'needs_refresh'
  if (user?.status === 'missing' || user?.status === 'expired' || user?.tokenStatus === 'expired' ||
      (canRefresh && Date.parse(user.refreshExpiresAt) <= now)) {
    throw new LarkError('飞书用户登录失效，请由 当前用户重新登录。', 'auth')
  }
  const ready = user?.status === 'ready' || (user?.status === 'needs_refresh' && canRefresh)
  if (!ready || !user.available || !isOpenId(user.openId) || !(user.tokenStatus === 'valid' || canRefresh)) {
    throw new LarkError('无法确认飞书用户登录状态。')
  }
  return {
    ownerId: user.openId,
    appId: typeof reply.appId === 'string' && /^cli_[a-zA-Z0-9]+$/.test(reply.appId) ? reply.appId : null,
    brand: reply.brand,
    canRefresh,
    scopes: typeof user.scope === 'string' ? user.scope.split(/[\s,]+/).filter(Boolean) : []
  }
}

const isoSeconds = (time) => new Date(time).toISOString().replace(/\.\d{3}Z$/, '+00:00')

function readItems(reply, identity = 'user') {
  if (reply.identity !== identity || reply.ok !== true || !Array.isArray(reply.data?.items)) {
    throw new LarkError('飞书未返回完整的消息列表，保留原游标。', 'invalid')
  }
  return reply.data.items
}

function readPage(reply, pageToken, identity = 'user') {
  const items = readItems(reply, identity)
  const { has_more: hasMore, page_token: nextPage } = reply.data
  if (typeof hasMore !== 'boolean' ||
      (hasMore && (typeof nextPage !== 'string' || !nextPage || nextPage === pageToken))) {
    throw new LarkError('飞书未返回完整的分页信息，保留原游标。', 'invalid')
  }
  return { items, nextPage: hasMore ? nextPage : null }
}

export function createLark({ entry, profile, signal, invoke = execute, now = Date.now, log, bot = false }) {
  const identity = bot ? 'bot' : 'user'
  const failures = new Map()
  async function command(operation, args, requestSignal = signal, timeoutMs = undefined) {
    const globalArgs = profile ? ['--profile', profile] : []
    const started = performance.now()
    let result
    let failure
    try {
      result = timeoutMs === undefined
        ? await invoke(entry, [...globalArgs, ...args], requestSignal)
        : await invoke(entry, [...globalArgs, ...args], requestSignal, timeoutMs)
      return parseReply(result)
    } catch (error) {
      failure = error
      throw error
    } finally {
      const streak = failure ? (failures.get(operation) ?? 0) + 1 : 0
      failures.set(operation, streak)
      const outcome = requestSignal.aborted ? 'aborted' : failure ? failure.outcome ?? 'error' : 'ok'
      const code = result?.code ?? failure?.exitCode
      const exitSignal = failure?.exitSignal
      const upstream = failure?.upstreamCode
      log?.(`lark-cli ${operation} elapsed_ms=${Math.round(performance.now() - started)}` +
        ` exit_code=${code ?? '-'} signal=${exitSignal ?? '-'} outcome=${outcome} consecutive_failures=${streak}` +
        (upstream === undefined ? '' : ` api_code=${upstream}`))
    }
  }

  // The shortcuts fetch display names, attachments and replies before applying jq.
  // Use their read endpoints directly to fetch metadata with one request per call.
  function api(operation, method, path, { params, data, jq, onRequest }) {
    onRequest?.()
    return command(operation, [
      'api', method, path, '--as', identity, '--params', JSON.stringify(params),
      ...(data ? ['--data', JSON.stringify(data)] : []), '--jq', jq
    ])
  }

  async function chatMembers(chatId, type) {
    if (bot || !isChatId(chatId)) throw new LarkError('需要用户身份和有效群编号。', 'invalid')
    const bucket = type === 'bot' ? 'bots' : 'users'
    const reply = await command(`chat.${bucket}`, [
      'im', '+chat-members-list', '--as', 'user', '--chat-id', chatId, '--member-types', type,
      '--member-id-type', 'open_id', '--page-all', '--jq',
      `{ok, identity, data: (.data | {${bucket}, truncations, has_more, page_token})}`
    ])
    const { [bucket]: members, truncations, has_more: more, page_token: next } = reply.data ?? {}
    if (reply.ok !== true || reply.identity !== 'user' || !Array.isArray(members) || more || next ||
        (truncations != null && (!Array.isArray(truncations) || truncations.length))) {
      throw new LarkError('无法取得完整的群成员名单。', 'invalid')
    }
    return members.map(({ member_id: id, name }) => {
      if (!isOpenId(id) || typeof name !== 'string' || !name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)) {
        throw new LarkError('群成员资料不完整。', 'invalid')
      }
      return { id, name }
    })
  }

  return {
    // A raw read-only API call under this identity, for readers kept in their own modules.
    async query(operation, method, path, { params = {}, data, jq }, requestSignal = signal) {
      return command(operation, ['api', method, path, '--as', identity, '--params', JSON.stringify(params),
        ...(data ? ['--data', JSON.stringify(data)] : []), '--jq', jq], requestSignal)
    },
    async run(operation, args, { signal: requestSignal = signal, timeoutMs } = {}) {
      return command(operation, args, requestSignal, timeoutMs)
    },
    async resolveWikiNode(wikiToken, requestSignal = signal) {
      const reply = await command('wiki.node', [
        'wiki', '+node-get', '--as', 'user', '--node-token', String(wikiToken)
      ], requestSignal)
      const node = reply?.data?.node ?? reply?.data
      if (!node?.obj_token) return null
      return {
        docToken: String(node.obj_token),
        docType: typeof node.obj_type === 'string' ? node.obj_type : null,
        docTitle: typeof node.title === 'string' && node.title.trim() ? node.title.trim() : null
      }
    },
    async docMeta(docToken, docType, requestSignal = signal) {
      const reply = await command('drive.meta', [
        'drive', 'metas', 'batch_query', '--as', 'user', '--data',
        JSON.stringify({ request_docs: [{ doc_token: String(docToken), doc_type: String(docType) }], with_url: true })
      ], requestSignal)
      const meta = reply?.data?.metas?.[0]
      if (!meta?.doc_token) return null
      return {
        docToken: String(meta.doc_token),
        docType: typeof meta.doc_type === 'string' ? meta.doc_type : docType,
        title: typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : null,
        url: typeof meta.url === 'string' && meta.url.trim() ? meta.url.trim() : null,
        latestModifyTime: Number(meta.latest_modify_time || 0) || null,
        latestModifyUser: typeof meta.latest_modify_user === 'string' ? meta.latest_modify_user : null
      }
    },
    identity,
    async eventStatus(requestSignal) {
      if (!bot || !profile) throw new LarkError('事件总线探测需要明确的机器人 profile。', 'invalid')
      const result = await command('event.status', ['event', 'status', '--current', '--json'], requestSignal)
      const app = result.apps?.[0]
      if (!Array.isArray(result.apps) || result.apps.length !== 1 ||
          !['running', 'not_running', 'orphan'].includes(app?.status) ||
          (app.consumers != null && !Array.isArray(app.consumers))) {
        throw new LarkError('无法识别事件总线状态。', 'invalid')
      }
      return { running: app.status === 'running', consumers: app.consumers ?? [] }
    },
    async botIdentity() {
      const reply = await api('bot.info', 'GET', '/open-apis/bot/v3/info', {
        params: {}, jq: '{ok, identity, open_id: (.data.open_id // .data.bot.open_id // .bot.open_id)}'
      })
      if (!bot || (reply.identity && reply.identity !== 'bot')) {
        throw new LarkError('无法确认飞书机器人身份。', 'invalid', 'identity')
      }
      if (reply.identity !== 'bot' || !reply.ok || !isOpenId(reply.open_id)) {
        throw new LarkError('机器人身份查询未返回完整结果。')
      }
      return { ownerId: reply.open_id, type: 'lark-bot', profile }
    },
    async botGroups(pageToken) {
      if (!bot) throw new LarkError('列举机器人群聊需要机器人身份。', 'invalid')
      const reply = await api('bot.groups', 'GET', CHATS_PATH, {
        params: { page_size: '100', ...(pageToken && { page_token: pageToken }) },
        jq: '{ok, identity, data: (.data | {has_more, page_token, items: [.items[].chat_id]})}'
      })
      const page = readPage(reply, pageToken, 'bot')
      if (!page.items.every(isChatId)) throw new LarkError('机器人群聊编号无效。', 'invalid')
      return page
    },
    // The bot's own messages carry the app ID as sender, not its open_id.
    async appId() {
      const reply = await command('auth.app', ['auth', 'status', '--json'])
      if (typeof reply.appId !== 'string' || !/^cli_[a-zA-Z0-9]{1,96}$/.test(reply.appId)) {
        throw new LarkError('无法确认飞书应用编号。', 'invalid')
      }
      return reply.appId
    },
    async threadSenders(threadId, requestSignal) {
      if (!isThreadId(threadId)) throw new LarkError('飞书话题编号无效。', 'invalid')
      const reply = await command('thread.senders', [
        'api', 'GET', MESSAGES_PATH, '--as', identity, '--params', JSON.stringify({
          container_id_type: 'thread', container_id: threadId, page_size: '50', sort_type: 'ByCreateTimeDesc' }),
        '--jq', '{ok, identity, data: {items: ((.data.items // []) | map(.sender | {id, sender_type}))}}'
      ], requestSignal)
      return readItems(reply, identity)
    },
    async readMessages(ids) {
      const reply = await api('message.read', 'GET', `${MESSAGES_PATH}/mget`, {
        params: { message_ids: ids }, jq: '{ok, identity, data: {items: .data.items}}'
      })
      return readItems(reply, identity)
    },
    // The hub only writes emoji reactions to Feishu: the receipt reaction and the bot's own status reactions.
    async addReaction(messageId, emojiType, requestSignal) {
      if (!isMessageId(messageId)) throw new LarkError('飞书消息编号无效。', 'invalid')
      const reply = await command('message.react', [
        'im', 'reactions', 'create', '--as', identity, '--params', JSON.stringify({ message_id: messageId }),
        '--data', JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
        '--jq', '{ok, identity, data: {emoji_type: .data.reaction_type.emoji_type}}'
      ], requestSignal)
      if (reply.ok !== true || reply.identity !== identity || reply.data?.emoji_type !== emojiType) {
        throw new LarkError('飞书未确认表情已添加。', 'invalid')
      }
    },
    // Reactions of one type on one message, with the operator so callers can pick their own.
    async listReactions(messageId, emojiType, requestSignal) {
      if (!isMessageId(messageId)) throw new LarkError('飞书消息编号无效。', 'invalid')
      const reactions = []
      let pageToken
      for (let page = 0; page < REACTION_PAGES; page += 1) {
        const reply = await command('reaction.list', [
          'im', 'reactions', 'list', '--as', identity, '--params', JSON.stringify({
            message_id: messageId, reaction_type: emojiType, page_size: 50, ...(pageToken && { page_token: pageToken }) }),
          '--jq', `{ok, identity, data: (.data | {has_more, page_token, items: (if (.items | type) == "array" then [.items[] | ${REACTION_FIELDS}] else [] end)})}`
        ], requestSignal)
        const { items, nextPage } = readPage(reply, pageToken, identity)
        reactions.push(...items.map(readReaction))
        pageToken = nextPage
        if (!pageToken) return reactions
      }
      throw new LarkError('这条消息上的表情过多，未能读完。', 'invalid')
    },
    // First page of reactions of one type on up to 20 messages of one conversation.
    async queryReactions(ids, emojiType, requestSignal) {
      if (!ids.length || ids.length > 20 || !ids.every(isMessageId) || new Set(ids).size !== ids.length) {
        throw new LarkError('飞书消息编号无效。', 'invalid')
      }
      const reply = await command('reaction.batch', [
        'im', 'reactions', 'batch_query', '--as', identity, '--data', JSON.stringify({
          queries: ids.map((message_id) => ({ message_id })), reaction_type: emojiType, page_size_per_message: 10 }),
        '--jq', `{ok, identity, data: {
          failed: [(.data.fail_msg_reaction_details // [])[] | {message_id, fail_reason}],
          items: [(.data.success_msg_reaction_details // [])[] | {message_id, has_more,
            reactions: [(.message_reaction_items // [])[] | ${REACTION_FIELDS}]}]
        }}`
      ], requestSignal)
      const { items, failed } = reply.data ?? {}
      if (reply.ok !== true || reply.identity !== identity || !Array.isArray(items) || !Array.isArray(failed)) {
        throw new LarkError('飞书未返回完整的表情列表。', 'invalid')
      }
      return {
        items: items.filter(({ message_id: id }) => ids.includes(id))
          .map(({ message_id: id, has_more: more, reactions }) => ({ id, hasMore: more === true, reactions: (reactions ?? []).map(readReaction) })),
        failed: failed.filter(({ message_id: id }) => ids.includes(id)).map(({ message_id: id, fail_reason: reason }) => ({ id, reason }))
      }
    },
    async deleteReaction(messageId, reactionId, requestSignal) {
      if (!isMessageId(messageId)) throw new LarkError('飞书消息编号无效。', 'invalid')
      if (typeof reactionId !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(reactionId)) throw new LarkError('飞书表情编号无效。', 'invalid')
      const reply = await command('reaction.delete', [
        'im', 'reactions', 'delete', '--as', identity, '--params', JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
        '--jq', '{ok, identity}'
      ], requestSignal)
      if (reply.ok !== true || reply.identity !== identity) throw new LarkError('飞书未确认表情已撤下。', 'invalid')
    },
    // Thread and reply-chain IDs of one message, read under this identity.
    async messageTopic(messageId, requestSignal) {
      if (!isMessageId(messageId)) throw new LarkError('飞书消息编号无效。', 'invalid')
      const reply = await command('message.topic', [
        'api', 'GET', `${MESSAGES_PATH}/mget`, '--as', identity, '--params', JSON.stringify({ message_ids: [messageId] }),
        '--jq', '{ok, identity, data: {items: [(.data.items // [])[] | {message_id, thread_id, root_id}]}}'
      ], requestSignal)
      const message = readItems(reply, identity).find(({ message_id: id }) => id === messageId)
      if (!message) throw new LarkError('飞书没有返回这条消息。', 'invalid')
      return { threadId: isThreadId(message.thread_id) ? message.thread_id : null,
        rootId: isMessageId(message.root_id) ? message.root_id : null }
    },
    // IDs of every message in a thread, oldest first, up to `limit` messages.
    async threadMessageIds(threadId, limit, requestSignal) {
      if (!isThreadId(threadId)) throw new LarkError('飞书话题编号无效。', 'invalid')
      const ids = []
      let pageToken
      while (ids.length < limit) {
        const reply = await command('thread.messages', [
          'api', 'GET', MESSAGES_PATH, '--as', identity, '--params', JSON.stringify({
            container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeAsc', page_size: '50',
            ...(pageToken && { page_token: pageToken }) }),
          '--jq', '{ok, identity, data: (.data | {has_more, page_token, items: (if (.items | type) == "array" then [.items[].message_id] else null end)})}'
        ], requestSignal)
        const { items, nextPage } = readPage(reply, pageToken, identity)
        if (!items.every(isMessageId)) throw new LarkError('飞书返回无效的消息编号。', 'invalid')
        ids.push(...items)
        pageToken = nextPage
        if (!pageToken) return { ids: [...new Set(ids)].slice(0, limit), complete: ids.length <= limit }
      }
      return { ids: [...new Set(ids)].slice(0, limit), complete: false }
    },
    async readDeliveryMessages(ids, requestSignal) {
      const reply = await command('message.delivery_read', [
        'im', '+messages-mget', '--as', identity, '--no-reactions', '--message-ids', ids.join(','),
        '--jq', '{ok, identity, data: {items: [.data.messages[] | {message_id, msg_type, deleted, content, message_app_link, sender: (.sender | {id, name})}]}}'
      ], requestSignal)
      return readItems(reply, identity)
    },
    async chatInfo(chatId, requestSignal) {
      if (!isChatId(chatId)) throw new LarkError('飞书群聊编号无效。', 'invalid')
      const reply = await command('chat.info', [
        'api', 'GET', `${CHATS_PATH}/${chatId}`, '--as', identity, '--params', '{}',
        '--jq', '{ok, identity, data: (.data | {name, chat_mode, group_message_type})}'
      ], requestSignal)
      const { name, chat_mode: mode, group_message_type: messageType } = reply.data ?? {}
      if (reply.ok !== true || reply.identity !== identity || (name != null && typeof name !== 'string')) {
        throw new LarkError('飞书未返回完整的群信息。', 'invalid')
      }
      return {
        name: name || null,
        mode: typeof mode === 'string' ? mode : null,
        p2p: mode === 'p2p',
        topic: mode === 'topic' || messageType === 'thread',
        known: typeof mode === 'string' || typeof messageType === 'string'
      }
    },
    async readContext(target, count = 10) {
      const reply = await api('message.context', 'GET', MESSAGES_PATH, {
        params: { container_id_type: isThreadId(target) ? 'thread' : 'chat', container_id: target,
          page_size: String(count), sort_type: 'ByCreateTimeDesc' },
        jq: '{ok, identity, data: {items: .data.items}}'
      })
      return readItems(reply, identity)
    },
    async auth() {
      return interpretAuth(await command('auth.status', ['auth', 'status', '--json']), now())
    },
    async checkChat(chatId) {
      const reply = await api('chat.check', 'GET', MESSAGES_PATH, {
        params: { container_id_type: 'chat', container_id: chatId, page_size: '1' },
        jq: CHAT_ACCESS_FIELDS
      })
      readItems(reply)
    },
    async messageMetadata(messageId) {
      const reply = await api('message.metadata', 'GET', `${MESSAGES_PATH}/mget`, {
        params: { message_ids: [messageId] }, jq: LIST_FIELDS
      })
      return readItems(reply).find(({ message_id }) => message_id === messageId)
    },
    async latestMetadata(chatId) {
      if (!isChatId(chatId)) throw new LarkError('飞书群聊编号无效。', 'invalid')
      const reply = await api('message.latest', 'GET', MESSAGES_PATH, {
        params: { container_id_type: 'chat', container_id: chatId, page_size: '20',
          sort_type: 'ByCreateTimeDesc', only_thread_root_messages: 'false' },
        jq: LIST_FIELDS
      })
      const validAnchor = (item) => /^\d{1,16}$/.test(String(item?.message_position)) && Number(item.message_position) > 0
      const items = readItems(reply, identity).filter((item) => item && !item.deleted)
      return items.find((item) => validAnchor(item) && item.msg_type !== 'system')
        ?? items.find((item) => validAnchor(item))
        ?? items.find((item) => item.msg_type !== 'system')
        ?? items[0]
    },
    chatBots: (chatId) => chatMembers(chatId, 'bot'),
    chatUsers: (chatId) => chatMembers(chatId, 'user'),
    async findChats(query) {
      let reply
      try {
        reply = await command('chat.search', [
          'im', '+chat-search', '--as', 'user', `--query=${query}`, '--disable-search-by-user',
          '--search-types', 'private,external,public_joined', '--page-size', '10', '--jq', CHAT_SEARCH_FIELDS
        ])
      } catch (error) {
        if (error.kind === 'permissions') {
          throw new LarkError('按群名搜索需要飞书只读权限 im:chat:read。', 'permissions')
        }
        throw error
      }
      const { chats, has_more: hasMore, total, notice } = reply.data ?? {}
      const empty = chats === null && total === 0 && hasMore === false
      if (reply.ok !== true || reply.identity !== 'user' || (!Array.isArray(chats) && !empty) || notice) {
        throw new LarkError('飞书未返回完整的群搜索结果，请检查关键词后重试。', 'invalid')
      }
      const count = (value) => (/^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null)
      const candidates = []
      for (const chat of chats ?? []) {
        if (!isChatId(chat?.chat_id) || typeof chat.name !== 'string') continue
        let members = count(chat.user_count) ?? count(chat.member_count)
        if (members === null) {
          try {
            const detail = await api('chat.detail', 'GET', `${CHATS_PATH}/${chat.chat_id}`, {
              params: {}, jq: '{ok, identity, data: (.data | {user_count})}'
            })
            if (detail.identity === 'user' && detail.ok === true) members = count(detail.data?.user_count)
          } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof LarkError) || error.kind === 'auth') throw error
          }
        }
        candidates.push({ id: chat.chat_id, name: chat.name, members })
      }
      return { candidates, hasMore: hasMore === true }
    },
    async findUsers(query, requestSignal) {
      const normalizeUser = (user) => {
        if (!isOpenId(user?.open_id)) return null
        const displayName = typeof user.localized_name === 'string' && user.localized_name.trim()
          ? user.localized_name.trim()
          : (typeof user.name === 'string' ? user.name.trim() : '')
        const email = typeof user.email === 'string' && user.email.trim()
          ? user.email.trim()
          : (typeof user.enterprise_email === 'string' && user.enterprise_email.trim() ? user.enterprise_email.trim() : null)
        return {
          openId: user.open_id,
          name: displayName,
          email,
          department: typeof user.department === 'string' && user.department.trim() ? user.department.trim() : null,
          p2pChatId: isChatId(user.p2p_chat_id) ? user.p2p_chat_id : null,
          hasChatted: user.has_chatted === true,
          isCrossTenant: user.is_cross_tenant === true,
          isActivated: user.is_activated !== false,
          chatRecencyHint: typeof user.chat_recency_hint === 'string' && user.chat_recency_hint ? user.chat_recency_hint : null
        }
      }
      let reply
      try {
        reply = await command('user.search', [
          'contact', '+search-user', '--as', 'user', `--query=${query}`, '--page-size', '20', '--jq', USER_SEARCH_FIELDS
        ], requestSignal)
      } catch (error) {
        if (error.kind === 'permissions') {
          throw new LarkError('搜索用户需要飞书通讯录只读权限，请使用 lark-cli auth login 补授权。', 'permissions')
        }
        throw error
      }
      const { users: rawUsers, has_more: hasMore } = reply.data ?? {}
      if (reply.ok !== true || reply.identity !== 'user' || (rawUsers !== null && !Array.isArray(rawUsers))) {
        throw new LarkError('飞书未返回完整的用户搜索结果，请检查关键词后重试。', 'invalid')
      }
      const users = (rawUsers ?? []).map(normalizeUser).filter(Boolean)
      return { users, hasMore: hasMore === true }
    },
    async getUser(userId, requestSignal) {
      if (!isOpenId(userId)) throw new LarkError('飞书用户编号无效。', 'invalid')
      let reply
      try {
        reply = await command('user.get', [
          'contact', '+search-user', '--as', 'user', '--user-ids', userId, '--jq', USER_SEARCH_FIELDS
        ], requestSignal)
      } catch (error) {
        if (error.kind === 'permissions') {
          throw new LarkError('查询用户信息需要飞书通讯录只读权限，请使用 lark-cli auth login 补授权。', 'permissions')
        }
        throw error
      }
      const { users: rawUsers } = reply.data ?? {}
      if (reply.ok !== true || reply.identity !== 'user' || (rawUsers !== null && !Array.isArray(rawUsers))) {
        throw new LarkError('飞书未返回有效的用户信息。', 'invalid')
      }
      const match = (rawUsers ?? []).find((user) => user?.open_id === userId)
      if (!match) return null
      const displayName = typeof match.localized_name === 'string' && match.localized_name.trim()
        ? match.localized_name.trim()
        : (typeof match.name === 'string' ? match.name.trim() : '')
      const email = typeof match.email === 'string' && match.email.trim()
        ? match.email.trim()
        : (typeof match.enterprise_email === 'string' && match.enterprise_email.trim() ? match.enterprise_email.trim() : null)
      return {
        openId: match.open_id,
        name: displayName,
        email,
        department: typeof match.department === 'string' && match.department.trim() ? match.department.trim() : null,
        p2pChatId: isChatId(match.p2p_chat_id) ? match.p2p_chat_id : null,
        hasChatted: match.has_chatted === true,
        isCrossTenant: match.is_cross_tenant === true,
        isActivated: match.is_activated !== false,
        chatRecencyHint: typeof match.chat_recency_hint === 'string' && match.chat_recency_hint ? match.chat_recency_hint : null
      }
    },
    async listP2PChats(requestSignal) {
      let reply
      try {
        reply = await command('chat.list_p2p', [
          'im', '+chat-list', '--as', 'user', '--types', 'p2p', '--sort', 'active_time',
          '--page-size', '100', '--page-all', '--page-limit', '5', '--jq', P2P_CHAT_LIST_FIELDS
        ], requestSignal)
      } catch (error) {
        if (error.kind === 'permissions') {
          throw new LarkError('查询私聊列表需要飞书只读权限 im:chat:read。', 'permissions')
        }
        throw error
      }
      const { chats: rawChats, has_more: hasMore } = reply.data ?? {}
      if (reply.ok !== true || reply.identity !== 'user' || (rawChats !== null && !Array.isArray(rawChats))) {
        throw new LarkError('飞书未返回有效的私聊列表。', 'invalid')
      }
      const chats = (rawChats ?? [])
        .filter((chat) => isChatId(chat?.chat_id))
        .map((chat) => ({
          chatId: chat.chat_id,
          name: typeof chat.name === 'string' ? chat.name : '',
          targetType: typeof chat.p2p_target_type === 'string' ? chat.p2p_target_type : null,
          targetId: isOpenId(chat.p2p_target_id) ? chat.p2p_target_id : null
        }))
      return { chats, hasMore: hasMore === true }
    },
    async findDirectChat(userId, requestSignal) {
      if (!isOpenId(userId)) throw new LarkError('飞书用户编号无效。', 'invalid')
      const user = await this.getUser(userId, requestSignal)
      let chatId = user?.p2pChatId ?? null
      if (!chatId) {
        try {
          const { chats } = await this.listP2PChats(requestSignal)
          const match = chats.find((chat) => chat.targetId === userId)
          if (match) chatId = match.chatId
        } catch (error) {
          signal.throwIfAborted()
          if (!user || !(error instanceof LarkError) || error.kind === 'auth') throw error
        }
      }
      let hasHistory = false
      let lastMessageAt = null
      if (chatId) {
        try {
          const latest = await this.latestMetadata(chatId)
          if (latest) {
            hasHistory = true
            const ts = Number(latest.create_time)
            if (Number.isSafeInteger(ts) && ts > 0) lastMessageAt = new Date(ts).toISOString()
          }
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof LarkError && error.kind === 'auth') throw error
        }
      }
      return { user, chatId, exists: Boolean(chatId), hasHistory, lastMessageAt }
    },
    async search(type, { start, end, pageToken, pageLimit = 1, onRequest }) {
      const chatType = type === 'mentioned' ? 'group' : 'p2p'
      const data = { query: '', filter: {
        chat_type: chatType, exclude_from_types: ['bot'],
        ...(type === 'mentioned' && { is_at_me: true }),
        time_range: { start_time: isoSeconds(start), end_time: isoSeconds(end) }
      } }
      const messages = []
      for (let page = 0; page < pageLimit; page += 1) {
        const reply = await api(`search.${type}`, 'POST', `${MESSAGES_PATH}/search`, {
          params: { page_size: '30', ...(pageToken && { page_token: pageToken }) },
          data, jq: MATCH_FIELDS, onRequest
        })
        const { items: ids, nextPage } = readPage(reply, pageToken)
        if (!ids.every(isMessageId) || ids.length > 30) throw new LarkError('飞书搜索返回无效的消息编号。', 'invalid')
        if (ids.length) {
          const details = await api(`mget.${type}`, 'GET', `${MESSAGES_PATH}/mget`, {
            params: { message_ids: ids }, jq: LIST_FIELDS, onRequest
          })
          for (const message of readItems(details)) messages.push({ ...message, chat_type: chatType })
        }
        pageToken = nextPage
        if (!pageToken) break
      }
      return { messages, nextPage: pageToken }
    },
    async list({ chatId, threadId, start, end, pageToken, onRequest }) {
      const reply = await api(threadId ? 'list.thread' : 'list.chat', 'GET', MESSAGES_PATH, {
        params: {
          container_id_type: threadId ? 'thread' : 'chat', container_id: threadId ?? chatId,
          sort_type: threadId ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc', page_size: '50',
          ...(pageToken && { page_token: pageToken }),
          ...(!threadId && {
            start_time: String(Math.floor(start / 1000)),
            end_time: String(Math.ceil(end / 1000)), only_thread_root_messages: 'false'
          })
        },
        jq: LIST_FIELDS, onRequest
      })
      const { items, nextPage } = readPage(reply, pageToken, identity)
      return { messages: items, nextPage }
    }
  }
}
