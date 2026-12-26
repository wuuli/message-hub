import { createHash, randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { configure, InputError, readLocalConfig, sendingEnabled } from './config.mjs'
import { isChatId, isMessageId, isOpenId, isThreadId } from './lark.mjs'
import { openState } from './state.mjs'
import { loadChannels } from './channels.mjs'
import { confirmOwner, confirmTerminal, readSendText } from './send-cli.mjs'
import { createOrcaDelivery } from './orca-delivery.mjs'
import { findOrcaEntry } from './orca-history.mjs'
import { createWebhook } from './wakers/webhook/index.mjs'
import { isAutomationId } from './routes.mjs'

const hash = (value) => createHash('sha256').update(value).digest('hex')
const readConfig = (root) => configure(readLocalConfig(root) ?? {})

export function localActor() {
  const user = userInfo()
  return 'local-' + hash(JSON.stringify([user.homedir, user.username])).slice(0, 12)
}

const FENCE_ANY = /^(?:[ \t]*(?:>|[-*+]|\d+[.)]))*[\s\x1c-\x1f\x85]*(?:`{3,}|~{3,})/
const FENCE_OPEN = /^ {0,3}```[ \t]*[\w+#.-]*[ \t]*$/
const FENCE_CLOSE = /^ {0,3}```[ \t]*$/
const FENCE_INNER_BACKTICK = /^[\s\x1c-\x1f\x85]*`{3,}/

function stripFencedCodeBlocks(text) {
  if (/\r(?!\n)/.test(text)) return text
  const lines = text.split(/\r?\n/)
  const out = []
  let inFence = false
  for (const line of lines) {
    if (!inFence) {
      if (FENCE_OPEN.test(line)) {
        inFence = true
      } else if (FENCE_ANY.test(line)) {
        return text
      } else {
        out.push(line)
      }
      continue
    }
    if (FENCE_CLOSE.test(line)) {
      out.push(' ')
      inFence = false
    } else if (FENCE_INNER_BACKTICK.test(line)) {
      return text
    }
  }
  return inFence ? text : out.join('\n')
}

function stripInlineCodeSpans(text) {
  return text.split(/\r?\n/).map((line) => {
    let out = ''
    let i = 0
    while (i < line.length) {
      if (line[i] !== '`') {
        out += line[i++]
        continue
      }
      let j = i
      while (j < line.length && line[j] === '`') j++
      const k = j - i
      let p = j
      let closeEnd = -1
      while (p < line.length) {
        if (line[p] !== '`') { p++; continue }
        let q = p
        while (q < line.length && line[q] === '`') q++
        if (q - p === k) { closeEnd = q; break }
        p = q
      }
      if (closeEnd === -1) return line
      out += ' '
      i = closeEnd
    }
    return out
  }).join('\n')
}

export function hasPlainTextMention(text) {
  let cleaned = stripFencedCodeBlocks(text)
  cleaned = stripInlineCodeSpans(cleaned)
  cleaned = cleaned.replace(/(?<![\w@])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![\w@])/g, ' ')
  cleaned = cleaned.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return cleaned.includes('@')
}

function validateText(text, mentions, maxChars) {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (!text.isWellFormed() || [...text].length > maxChars || (!normalized.trim() && !mentions.length) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text) ||
      /@\s*(?:所有人|全体成员|all\b|everyone\b)|<\s*\/?\s*at\b|&lt;\s*at\b/iu.test(normalized)) {
    throw new InputError('正文为空、过长或含全员提及或原始提及标记。')
  }
  return hasPlainTextMention(text)
}

async function identify(orca, signal) {
  try {
    return await orca.identify()
  } catch {
    signal.throwIfAborted()
    return null
  }
}

function authorization(policy, caller, target, args, text) {
  if (!isAutomationId(caller?.id) || policy.trigger !== 'bots') return
  const rules = policy.bots.filter(({ bot }) => {
    const selector = bot.slice(4)
    return isAutomationId(selector) ? selector === caller.id : selector === caller.name
  })
  if (!rules.length) return
  if (target.chatType === 'p2p' || args.toUser) {
    throw new InputError('发送白名单不支持 bot 自动发送私聊。')
  }
  const scoped = rules.filter(({ chats }) => chats.includes(target.chatId))
  const action = args.parentId ? 'reply' : 'send'
  const allowed = scoped.some(({ actions }) => actions.includes(action) &&
    (!args.mentions.length || actions.includes('mention-bot')))
  if (!allowed) throw new InputError('发送白名单未授权该群或动作。')
  if (scoped.some(({ threadReplyOnly }) => threadReplyOnly) && !(args.parentId && args.inThread && target.threadId)) {
    throw new InputError('白名单只允许在已有话题内回复。')
  }
  const required = new Set(scoped.map(({ onlyMentionBot }) => onlyMentionBot).filter(Boolean))
  if (required.size && (required.size !== 1 || text !== '' || args.mentions.length !== 1 || args.users.length)) {
    throw new InputError('白名单只允许单独提及一个指定机器人。')
  }
  return { perHour: Math.min(...rules.map(({ perHour }) => perHour)), onlyMentionBot: [...required][0] }
}

function resolveMembers(members, selectors, label) {
  const seen = new Set()
  return selectors.map((selector) => {
    const matches = members.filter(({ id, name }) => isOpenId(selector) ? id === selector : name === selector)
    if (matches.length !== 1 || !isOpenId(matches[0].id) || seen.has(matches[0].id)) {
      throw new InputError(`请指定群内唯一且未重复的${label}。`)
    }
    seen.add(matches[0].id)
    return matches[0]
  })
}

async function resolveUsers(lark, chatId, selectors) {
  if (!selectors.length) return []
  return resolveMembers(await lark.chatUsers(chatId), selectors, '成员')
}

async function resolveBots(lark, state, identity, chatId, selectors, now, refresh = false) {
  if (!selectors.length) return []
  const cacheKey = `chatBots:${identity.ownerId}:${identity.appId}:${chatId}`
  let cache = state.get(cacheKey)
  if (refresh || !cache || cache.at > now || now - cache.at >= 3_600_000) {
    cache = { at: now, members: await lark.chatBots(chatId) }
    state.set(cacheKey, cache)
  }
  return resolveMembers(cache.members, selectors, '机器人')
}

async function safeCall(obj, method, ...args) {
  if (typeof obj?.[method] !== 'function') return null
  try {
    return await obj[method](...args)
  } catch {
    return null
  }
}

async function resolveP2PPeer(lark, chatId) {
  if (typeof lark.listP2PChats !== 'function') return { targetUserId: null, targetUserName: null }
  try {
    const { chats } = await lark.listP2PChats()
    const match = chats.find((chat) => chat.chatId === chatId)
    if (!match) return { targetUserId: null, targetUserName: null }
    let targetUserName = match.name || null
    if (match.targetId) {
      const user = await safeCall(lark, 'getUser', match.targetId)
      if (user?.name) targetUserName = user.name
    }
    return { targetUserId: match.targetId ?? null, targetUserName }
  } catch {
    return { targetUserId: null, targetUserName: null }
  }
}

async function destination(lark, parentId, chatId, toUser) {
  if (toUser) {
    if (!isOpenId(toUser)) throw new InputError('请提供有效的飞书用户编号（ou_...）。')
    let info = null
    if (typeof lark.findDirectChat === 'function') {
      info = await lark.findDirectChat(toUser)
    } else if (typeof lark.getUser === 'function') {
      const user = await lark.getUser(toUser)
      info = user ? { user, chatId: user.p2pChatId ?? null } : null
    } else {
      throw new InputError('当前飞书客户端不支持私聊用户查询。')
    }
    if (!info?.user || !isOpenId(info.user.openId)) {
      throw new InputError('找不到目标用户，请核对 open_id。')
    }
    if (info.chatId) await lark.checkChat(info.chatId)
    return {
      chatId: info.chatId ?? '',
      threadId: null,
      chatType: 'p2p',
      targetUserId: info.user.openId,
      targetUserName: info.user.name || null
    }
  }
  if (!parentId) {
    await lark.checkChat(chatId)
    const info = await safeCall(lark, 'chatInfo', chatId)
    if (info?.p2p) {
      const peer = await resolveP2PPeer(lark, chatId)
      return {
        chatId,
        threadId: null,
        chatType: 'p2p',
        targetUserId: peer.targetUserId,
        targetUserName: peer.targetUserName ?? info.name ?? null
      }
    }
    return { chatId, threadId: null, chatType: 'group', targetUserId: null, targetUserName: null }
  }
  const parent = await lark.messageMetadata(parentId)
  if (parent?.message_id !== parentId || parent.deleted || !isChatId(parent.chat_id)) {
    throw new InputError('无法确认父消息及所在群。')
  }
  const info = await safeCall(lark, 'chatInfo', parent.chat_id)
  if (info?.p2p) {
    const peer = await resolveP2PPeer(lark, parent.chat_id)
    return {
      chatId: parent.chat_id,
      threadId: isThreadId(parent.thread_id) ? parent.thread_id : null,
      chatType: 'p2p',
      targetUserId: peer.targetUserId,
      targetUserName: peer.targetUserName ?? info.name ?? null
    }
  }
  return {
    chatId: parent.chat_id,
    threadId: isThreadId(parent.thread_id) ? parent.thread_id : null,
    chatType: 'group',
    targetUserId: null,
    targetUserName: null
  }
}

async function verifyIdentity(state, lark, row) {
  const { ownerId, appId = null } = await lark.auth()
  const identity = state.get('identity')
  if (!isOpenId(ownerId) || (identity && (ownerId !== identity.ownerId || appId !== identity.appId)) ||
      (row && (ownerId !== row.owner_id || appId !== row.app_id))) {
    throw new InputError('当前飞书身份与发送记录或本地状态不匹配。')
  }
  return { ownerId, appId }
}

function summary(row) {
  const {
    send_id, status, transport, chat_id, parent_id, message_id, reason, recall_status, copy_status,
    format = 'text', chat_type = 'group', target_user_id = null, target_user_name = null
  } = row
  return {
    send_id, status, transport, format, chat_type, chat_id,
    ...(target_user_id ? { target_user_id, target_user_name } : {}),
    parent_id, message_id, reason, recall_status, copy_status,
    ...(status === 'pending_confirm' && {
      preview: {
        chat_type, target_user_id, target_user_name, format,
        text: row.text, bots: row.bots, users: row.users, in_thread: row.in_thread
      }
    })
  }
}

function existing(row, fingerprint) {
  if (row.fingerprint !== fingerprint) throw new InputError('该请求键已用于其他调用方或内容。')
  return summary(row)
}

export async function buildPreview(row, lark, recall = false) {
  const lines = [recall ? '撤回已发送的消息' : '以本人身份发送']
  if (row.chat_type === 'p2p') {
    lines.push('目标类型：私聊（P2P）')
    const recipient = row.target_user_name && row.target_user_id
      ? `${row.target_user_name}（${row.target_user_id}）`
      : (row.target_user_name ?? row.target_user_id ?? '未知')
    lines.push(`接收人：${recipient}`)
    lines.push(`私聊会话：${row.chat_id || '（首次私聊，发送时自动创建）'}`)
  } else {
    const info = await safeCall(lark, 'chatInfo', row.chat_id)
    lines.push('目标类型：群聊')
    lines.push(`群 ${row.chat_id}${info?.name ? `（${info.name}）` : ''}`)
  }
  const format = row.format ?? 'text'
  lines.push(`格式：${format === 'markdown' ? 'Markdown 富文本（markdown）' : '纯文本（text）'}`)
  if (recall) lines.push(`消息 ${row.message_id ?? row.internal_id}`)
  if (row.parent_id) {
    lines.push(`回复 ${row.parent_id}${row.in_thread ? '（话题内）' : ''}`)
    if (!recall) {
      const [parent] = await lark.readDeliveryMessages([row.parent_id])
      if (parent?.message_id !== row.parent_id || parent.deleted) throw new InputError('无法预览父消息。')
      const excerpt = String(parent.content ?? parent.msg_type ?? '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 120)
      lines.push(`父消息摘要 ${excerpt}`)
    }
  }
  if (!row.users.length && !row.bots.length) {
    lines.push('提及：无')
  } else {
    for (const user of row.users) lines.push(`@ 真人 ${user.name}（${user.id}）`)
    for (const bot of row.bots) lines.push(`@ 机器人 ${bot.name}（${bot.id}）`)
  }
  lines.push('', '正文', row.text ?? '（已到期）')
  return lines.join('\r\n')
}

function copyRoute(config) {
  return config.routes.find(({ name, error }) => name === config.send.notifyRoute && !error)
}

async function copyOwner(row, config, signal) {
  const route = copyRoute(config)
  if (!route) return false
  const payload = {
    type: 'send_receipt', send_id: row.send_id, chat_id: row.chat_id, chat_type: row.chat_type ?? 'group',
    ...(row.target_user_id ? { target_user_id: row.target_user_id } : {}),
    format: row.format ?? 'text', parent_id: row.parent_id,
    message_id: row.message_id, bot_count: row.bots.length, chars: [...row.text].length
  }
  if (route.orca) {
    const client = createOrcaDelivery({ entry: findOrcaEntry(config.orcaEntry), target: route.orca,
      signal, timeout: config.postTimeoutMs })
    return (await client.post({ ...payload, excerpt: row.text.slice(0, 100) })).ok
  }
  return (await createWebhook(route.webhookUrl, signal, fetch, Date.now, config.postTimeoutMs)(payload)).ok
}

async function configuredTransport(config, context) {
  const { active } = await loadChannels(config.plugins)
  const selected = active.find(({ name }) => name === config.send.transport)
  return selected?.plugin.transports?.[config.send.transport]({ ...context, options: selected.options,
    enabled: config.send.enabled })
}

function checkedResult(result) {
  if (result?.status === 'sent' && typeof result.internalId === 'string' && /^[1-9]\d*$/.test(result.internalId)) {
    return {
      status: 'sent',
      internalId: result.internalId,
      messageId: isMessageId(result.messageId) ? result.messageId : null,
      chatId: isChatId(result.chatId) ? result.chatId : null
    }
  }
  if (result?.status === 'failed') {
    const known = ['auth', 'rate', 'breaker', 'mapping', 'rejected', 'protocol', 'identity']
    return { status: 'failed', reason: known.includes(result.reason) ? result.reason : 'rejected' }
  }
  return { status: 'unknown', reason: 'unconfirmed' }
}

async function checkPending(row, state, lark, identity, policy, now) {
  validateText(row.text, [...row.bots, ...row.users], policy.limits.maxChars)
  if (row.chat_type === 'p2p' && row.target_user_id && !row.chat_id) {
    const target = await destination(lark, null, null, row.target_user_id)
    if (target.targetUserId !== row.target_user_id) {
      throw new InputError('私聊目标用户已变化，请重新提交。')
    }
    return
  }
  const target = await destination(lark, row.parent_id, row.chat_id, null)
  const bots = await resolveBots(lark, state, identity, target.chatId, row.bots.map(({ id }) => id), now(), true)
  const users = await resolveUsers(lark, target.chatId, row.users.map(({ id }) => id))
  if (target.chatId !== row.chat_id || target.threadId !== row.thread_id || JSON.stringify(bots) !== JSON.stringify(row.bots) ||
      JSON.stringify(users) !== JSON.stringify(row.users)) {
    throw new InputError('去向或被提及对象已变化，请重新提交。')
  }
}

async function recallMessage(store, row, client, now) {
  const id = row.send_id
  store.claimRecall(id)
  let result
  try { result = await client.recall(row) } catch { /* Persist an uncertain outcome. */ }
  store.finishRecall(id, ['recalled', 'failed'].includes(result?.status) ? result.status : 'unknown', now())
  return summary(store.get(id))
}

async function deliver(store, row, client, now, copy, config, signal) {
  const id = row.send_id
  let result
  try { result = await client.send(row) } catch { /* No replay after the transport was entered. */ }
  store.finish(id, checkedResult(result), now())
  const sent = store.get(id)
  if (sent.copy_status === 'pending') {
    let ok = false
    try { ok = await copy(sent, config, signal) } catch { /* The original send remains final. */ }
    store.copied(id, ok)
  }
  return summary(store.get(id))
}

export async function executeSend(args, { root, signal, larkClient, orcaClient, now = Date.now,
  confirm = confirmOwner, terminalConfirm = confirmTerminal, transport = configuredTransport, copy = copyOwner,
  input = process.stdin, output = process.stdout, interactive = undefined, mcp = false }) {
  const config = readConfig(root)
  const policy = config.send
  if (args.transport && args.transport !== policy.transport) throw new InputError('命令传输与配置不一致。')
  if (args.command === 'send' && (!sendingEnabled(config) || (mcp && (policy.trigger !== 'bots' || args.action || args.stdin || args.interactive === true)))) {
    throw new InputError('请检查网页插件、发送开关和触发档位。')
  }
  const state = openState(join(root, '.bridge'), true, false)
  const store = state.sends
  try {
    store.prune(now())
    if (args.command === 'sends') {
      if (!args.id) return store.list(args.limit)
      const detail = store.get(args.id)
      if (!detail) throw new InputError('找不到该发送编号。')
      return detail
    }
    const lark = larkClient(config, signal)
    const recall = args.action === 'recall'
    async function prepare(row) {
      if (row?.transport && row.transport !== policy.transport) throw new InputError('命令传输与配置不一致。')
      const client = await transport(config, { root, signal, state, lark, now })
      if (typeof client?.[recall ? 'recall' : 'send'] !== 'function') throw new InputError('网页传输暂不可用。')
      await verifyIdentity(state, lark, row)
      signal.throwIfAborted()
      if (JSON.stringify(readConfig(root)) !== JSON.stringify(config)) throw new InputError('配置已变化，请重新确认。')
      return client
    }
    if (args.action) {
      const row = store.get(args.id)
      if (!row) throw new InputError('找不到该发送编号。')
      if (recall && row.status !== 'sent') throw new InputError('只能撤回已发送的消息。')
      if (recall ? row.recall_status : row.status !== 'pending_confirm') return summary(row)
      const identity = await verifyIdentity(state, lark, row)
      if (!recall) await checkPending(row, state, lark, identity, policy, now)
      if (!await confirm(await buildPreview(row, lark, recall))) return summary(row)
      const client = await prepare(row)
      if (recall) return await recallMessage(store, row, client, now)
      const claimed = store.confirm(args.id, now(), policy.limits)
      if (!claimed) return summary(store.get(args.id))
      return await deliver(store, claimed, client, now, copy, config, signal)
    }

    const format = args.format ?? 'text'
    if (!['text', 'markdown'].includes(format)) throw new InputError('格式仅支持 text 或 markdown。')
    const text = args.stdin ? await readSendText(input, policy.limits.maxChars) : args.text
    const containsAt = validateText(text, [...args.mentions, ...args.users], policy.limits.maxChars)
    const caller = await identify(orcaClient(config, signal), signal)
    const isTty = interactive !== undefined ? Boolean(interactive) : Boolean(input?.isTTY && output?.isTTY)
    if (args.interactive === true && (mcp || caller || args.stdin || !isTty)) {
      throw new InputError('单步终端确认仅支持本机交互终端人工调用。')
    }
    const actor = caller?.id ?? localActor()
    const requestKey = args.key ?? (isTty && !mcp && !caller && !args.stdin ? `tty-${randomUUID()}` : null)
    if (!requestKey) throw new InputError('请提供 --request-key。')
    const fields = [actor, args.parentId, args.chatId, args.inThread, args.mentions, text]
    if (args.users.length) fields.push(args.users)
    if (args.toUser) fields.push({ toUser: args.toUser })
    if (format !== 'text') fields.push({ format })
    const fingerprint = hash(JSON.stringify(fields))
    const previous = store.find(requestKey)
    if (previous) return existing(previous, fingerprint)
    const identity = await verifyIdentity(state, lark)
    const target = await destination(lark, args.parentId, args.chatId, args.toUser)
    if (target.chatType === 'p2p' && (args.mentions.length || args.users.length)) {
      throw new InputError('私聊不支持 @ 提及机器人或成员。')
    }
    const rule = authorization(policy, caller, target, args, text)
    // Human mentions, including ambiguous plain-text @ markers, always need explicit owner confirmation.
    const botLimit = args.users.length || containsAt ? undefined : rule?.perHour
    if (botLimit && !copyRoute(config)) throw new InputError('请配置本人接收发送抄送的 send.notifyRoute。')
    const bots = target.chatType === 'p2p'
      ? []
      : await resolveBots(lark, state, identity, target.chatId, args.mentions, now(), Boolean(rule?.onlyMentionBot))
    if (rule?.onlyMentionBot && bots[0]?.id !== rule.onlyMentionBot) {
      throw new InputError('白名单只允许提及指定机器人。')
    }
    const users = target.chatType === 'p2p'
      ? []
      : await resolveUsers(lark, target.chatId, args.users)
    const client = botLimit && await prepare({ owner_id: identity.ownerId, app_id: identity.appId })
    const { row, claimed } = store.create({
      ...args, key: requestKey, format, ...identity, ...target, actor, fingerprint, bots, users, text,
      transport: policy.transport, trigger: botLimit ? 'bots' : 'owner', textHash: hash(text)
    }, now(), policy.limits, botLimit)
    if (claimed) return await deliver(store, claimed, client, now, copy, config, signal)

    const useTerminalConfirm = !mcp && !caller && !args.stdin && !botLimit && isTty && args.interactive !== false
    if (useTerminalConfirm && row.status === 'pending_confirm') {
      const previewText = await buildPreview(row, lark, false)
      const confirmed = await terminalConfirm(previewText, { input, output, signal })
      if (!confirmed) return summary(row)
      await checkPending(row, state, lark, identity, policy, now)
      const prepared = await prepare(row)
      const claimedNow = store.confirm(row.send_id, now(), policy.limits)
      if (!claimedNow) return summary(store.get(row.send_id))
      return await deliver(store, claimedNow, prepared, now, copy, config, signal)
    }
    return existing(row, fingerprint)
  } finally {
    state.close()
  }
}
