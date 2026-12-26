import { isChatId, isOpenId } from '../../lark.mjs'

export const BINDING_TTL_MS = 86_400_000
export const BIND_FAIL_COOLDOWN_MS = 5 * 60_000
export const BIND_LONG_COOLDOWN_MS = 6 * 60 * 60_000

export const internalId = (id) => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id)

export const validBinding = (row, time) => Boolean(
  row && internalId(row.id) && Number.isFinite(row.at) && time >= row.at && time - row.at < BINDING_TTL_MS
)

export function failureCooldown(row) {
  if (!row || row.id) return 0
  if (row.reason === 'no_anchor' || (Number.isFinite(row.attempts) && row.attempts >= 2)) {
    return BIND_LONG_COOLDOWN_MS
  }
  return BIND_FAIL_COOLDOWN_MS
}

function makeError(createError, kind, message = kind) {
  if (typeof createError === 'function') return createError(kind, message)
  return Object.assign(new Error(message), { kind })
}

export function reference(message, chatId, createError) {
  if (!message) {
    throw Object.assign(makeError(createError, 'mapping', '群内暂无可用消息锚点。'), { detail: 'no_anchor' })
  }
  const position = Number(message?.message_position)
  const time = Number(message?.create_time)
  if (message?.chat_id !== chatId || message.deleted || !/^\d{1,16}$/.test(String(message.message_position)) ||
      !Number.isSafeInteger(position) || position <= 0 || !Number.isSafeInteger(time) || time <= 0) {
    throw makeError(createError, 'mapping', '无法从官方消息元数据提取有效位置锚点。')
  }
  return { position, time }
}

export function normalizeEpochMs(value) {
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num <= 0) return NaN
  return num < 1e12 ? num * 1000 : num
}

export function createBindings({ store, lark, bridge, now = Date.now, createError }) {
  const rows = () => store.get('bindings') ?? {}
  const mismatch = (message) => { throw makeError(createError, 'mapping', message) }

  async function bind(chatId, previous) {
    if (!isChatId(chatId)) mismatch('无效的群编号。')
    const { ownerId, appId = null } = await lark.auth()
    if (!isOpenId(ownerId) || (previous && (previous.ownerId !== ownerId || previous.appId !== appId))) {
      mismatch('飞书账号与绑定记录不一致。')
    }
    const chat = await lark.chatInfo(chatId)
    const name = typeof chat?.name === 'string' ? chat.name.trim() : ''
    if (!name) mismatch('群名称为空，无法绑定。')
    const latest = reference(await lark.latestMetadata(chatId), chatId, createError)
    const result = await bridge.request('bind_chat', {
      chat: { open_id: chatId, name, latest }
    })
    const id = String(result?.internal_id ?? '')
    if (!internalId(id) || (previous && previous.id !== id)) {
      mismatch('未能唯一确认群的内部会话编号。')
    }
    const row = { id, ownerId, appId, at: now() }
    store.update('bindings', (all) => {
      if (previous && all?.[chatId]?.at !== previous.at) mismatch('绑定记录已被并发更新。')
      if (Object.entries(all ?? {}).some(([other, entry]) => other !== chatId && entry?.id === id)) {
        mismatch('该内部会话编号已绑定到其他群。')
      }
      return { ...all, [chatId]: row }
    })
    return row
  }

  async function verify(chatId, row) {
    try {
      return await bind(chatId, row)
    } catch (error) {
      const reason = error?.detail === 'no_anchor' ? 'no_anchor' : (error?.kind ?? 'mapping')
      store.update('bindings', (all) =>
        all?.[chatId]?.at === row.at ? { ...all, [chatId]: { failedAt: now(), reason, attempts: 1 } } : all
      )
      throw error
    }
  }

  async function verifyNext() {
    const time = now()
    const stale = Object.entries(rows()).find(([, row]) => row?.id && !validBinding(row, time))
    if (!stale) return false
    await verify(stale[0], stale[1])
    return true
  }

  async function syncWatched(chatIds = [], log) {
    const time = now()
    const active = new Set(chatIds.filter(isChatId))
    store.update('bindings', (all) => {
      if (!all) return all
      let changed = false
      const next = {}
      for (const [chatId, row] of Object.entries(all)) {
        if (!active.has(chatId) && !validBinding(row, time)) {
          changed = true
          continue
        }
        next[chatId] = row
      }
      return changed ? next : all
    })
    const current = rows()
    for (const chatId of active) {
      const row = current[chatId]
      if (validBinding(row, time)) continue
      if (!row?.id && Number.isFinite(row?.failedAt) && time - row.failedAt < failureCooldown(row)) continue
      try {
        if (row?.id) await verify(chatId, row)
        else await bind(chatId)
      } catch (error) {
        if (error?.kind === 'auth' || error?.kind === 'rate' || error?.kind === 'identity') throw error
        const reason = error?.detail === 'no_anchor' ? 'no_anchor' : (error?.kind ?? 'mapping')
        const attempts = (!row?.id && Number.isFinite(row?.attempts) ? row.attempts : 0) + 1
        store.update('bindings', (all) =>
          validBinding(all?.[chatId], now()) ? all : { ...all, [chatId]: { failedAt: now(), reason, attempts } }
        )
        log?.(error?.kind ?? 'mapping')
      }
    }
  }

  function clearFailed(chatId) {
    if (!isChatId(chatId)) return false
    const row = rows()[chatId]
    if (!row || row.id) return false
    let cleared = false
    store.update('bindings', (all) => {
      if (!all?.[chatId] || all[chatId].id) return all
      const next = { ...all }
      delete next[chatId]
      cleared = true
      return next
    })
    return cleared
  }

  return { bind, verify, verifyNext, syncWatched, clearFailed }
}

export function createReceiver({ store, userId, watched, hint, now = Date.now }) {
  const pending = []

  function receive(event) {
    if (!event || typeof event !== 'object') return
    const id = String(event.chat_id ?? '')
    if (!internalId(id)) return
    const time = now()
    const byId = new Map(
      Object.entries(store.get('bindings') ?? {})
        .filter(([, row]) => validBinding(row, time))
        .map(([chatId, row]) => [row.id, chatId])
    )
    const chatId = byId.get(id)
    const fromId = String(event.from_id ?? '')
    const isSelf = Boolean(userId && internalId(fromId) && fromId === String(userId))
    const isP2P = event.chat_type === 'p2p' || event.chat_type === 1 || event.chat_type === '1'
    let matched = false

    if (event.at_me === true) {
      hint('mentioned')
      pending.push({ time, chatId, sentAt: normalizeEpochMs(event.create_time) })
      if (pending.length > 256) pending.shift()
      matched = true
    }
    if (isP2P && internalId(fromId) && !isSelf) {
      hint('direct_message')
      matched = true
    }
    if (chatId && watched?.(chatId, time)) {
      hint('chat', chatId)
      matched = true
    }
    if (!matched) store.update('ignored', (count) => (count ?? 0) + 1)
  }

  function mention(chatId, sentAt) {
    const time = now()
    while (pending.length && pending[0].time < time - 120_000) pending.shift()
    const targetMs = Date.parse(sentAt)
    const index = pending.findIndex((item) =>
      (!item.chatId || item.chatId === chatId) &&
      Number.isFinite(item.sentAt) && Number.isFinite(targetMs) &&
      Math.abs(item.sentAt - targetMs) < 1500
    )
    if (index !== -1) pending.splice(index, 1)
    else store.update('misses', (prior) => [...(prior ?? []).filter((at) => at > time - BINDING_TTL_MS), time].slice(-1000))
  }

  return { receive, mention }
}

const KNOWN_REASONS = new Set(['auth', 'identity', 'rate', 'protocol', 'network', 'breaker', 'mapping', 'unsupported'])

export function channelHealth(store, time, receive) {
  const connection = store?.get('connection')
  const breaker = store?.get('breaker')
  const authExpired = store?.get('authExpired')
  const last = store?.get('lastPush')
  const misses = (store?.get('misses') ?? []).filter((at) => at > time - BINDING_TTL_MS).length
  const allBindings = Object.values(store?.get('bindings') ?? {})
  const total = allBindings.length
  const bound = allBindings.filter((row) => validBinding(row, time)).length
  const stale = total - bound
  const connected = connection?.status === 'connected' && time - connection.at < 90_000
  const reason = KNOWN_REASONS.has(breaker?.reason) ? breaker.reason : 'breaker'

  let status
  let ok
  if (!receive) {
    status = '接收已显式关闭（receive: false）'
    ok = !breaker
  } else if (authExpired) {
    status = '登录已过期，已停止重连并回退常规轮询'
    ok = false
  } else if (breaker) {
    status = `已熔断（${reason}），已回退 60s 常规轮询`
    ok = false
  } else if (connected) {
    status = '已连接（早醒轮询就绪）'
    ok = misses <= 3 && (total === 0 || bound > 0)
  } else {
    status = '未连接（已回退常规轮询）'
    ok = false
  }

  const bindingSummary = stale === 0
    ? `有效群绑定 ${bound} 个，待重新绑定 0 个`
    : `已绑定 ${bound}/${total} 个监听群，其余 ${stale} 个由 60s 轮询兜底`

  return {
    id: 'larkagentx_channel',
    item: 'LarkAgentX 入站接收',
    severity: 'warning',
    ok,
    next: `${status}。最近推送 ${last ? new Date(last).toISOString() : '暂无'}，${bindingSummary}，24 小时漏推 ${misses} 条。`
  }
}
