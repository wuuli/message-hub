import timers from 'node:timers/promises'
import { isChatId } from './lark.mjs'
import { CHANNEL_EVENTS } from './routes.mjs'

const builtins = new Map([
  ['web', () => import('./channels/web/index.mjs')],
  ['larkagentx', () => import('./channels/larkagentx/index.mjs')]
])
const reasons = new Set(['auth', 'protocol', 'network', 'rate', 'breaker', 'identity', 'mapping', 'unsupported'])

export async function loadChannels(plugins, registry = builtins) {
  const active = []
  const checks = []
  for (const { name, enabled, options } of plugins) {
    if (!enabled) continue
    let plugin
    try {
      plugin = await registry.get(name)?.()
    } catch {
      // Import errors may contain local paths or configuration values.
    }
    const ok = plugin?.apiVersion === 1 && typeof plugin.start === 'function' && typeof plugin.doctor === 'function'
    checks.push({ id: `${name}_plugin`, item: `${name} 插件`, ok, severity: 'warning',
      next: ok ? '插件接口 v1 可用。' : '无法加载插件或接口版本不兼容，已跳过。' })
    if (ok) active.push({ name, plugin, options })
  }
  return { active, checks }
}

export async function checkChannels(plugins, context, registry) {
  const { active, checks } = await loadChannels(plugins, registry)
  for (const { name, plugin, options } of active) {
    try {
      checks.push(...await plugin.doctor({ ...context, options }))
    } catch {
      checks.push({ id: `${name}_health`, item: `${name} 插件检查`, ok: false, severity: 'warning',
        next: '插件检查失败，请核对本地配置。' })
    }
  }
  return checks
}

export function channelStore(state, name, namespace) {
  const keyFor = (key) => `plugin:${name}:${JSON.stringify([namespace, key])}`
  return {
    get: (key) => state.get(keyFor(key)),
    set: (key, value) => state.set(keyFor(key), value),
    update: (key, change) => state.update(keyFor(key), change)
  }
}

export async function runChannel({ name, plugin, options }, { root, signal, state, lark, secrets, hint, notify, log,
  watchChats = [], observeMentions, observeChatActivity }) {
  const safeReason = (reason) => reasons.has(reason) ? reason : 'protocol'
  const report = (reason) => log(`${name} 通道异常（${safeReason(reason)}）。`)
  const kv = (namespace) => channelStore(state, name, namespace)
  async function notice(type, reason) {
    if (signal.aborted || !CHANNEL_EVENTS.includes(type)) return
    try {
      await notify({ type, channel: name, reason: safeReason(reason) })
    } catch {
      if (!signal.aborted) report('network')
    }
  }
  try {
    const { auth, chatInfo, messageMetadata, list, messageTopic, latestMetadata } = lark
    const watchedChats = (at = Date.now()) => [...new Set([
      ...watchChats,
      ...(state.get('trackedTopics') ?? []).filter((topic) => topic.expiresAt > at).map((topic) => topic.chatId),
      ...state.subscriptions.list(at).map((item) => item.chat_id)
    ].filter(isChatId))]
    const watched = (chatId, at) => watchChats.includes(chatId) ||
      (state.get('trackedTopics') ?? []).some((topic) => topic.chatId === chatId && topic.expiresAt > at) ||
      state.subscriptions.list(at).some((item) => item.chat_id === chatId)
    await plugin.start({ options, signal, kv, watched, watchedChats, observeMentions, observeChatActivity,
      lark: { auth, chatInfo, messageMetadata, list, messageTopic, latestMetadata },
      secrets: secrets ?? plugin.credentialStore?.(root), hint, notify: notice, log: report })
  } catch {
    if (signal.aborted) return
    report('protocol')
    await notice('channel_degraded', 'protocol')
  }
}

// One waiter per daemon. A hint received during a poll stays pending until the
// next wait. Coalesce bursts without pushing the first follow-up into the future.
export function createPollWake(signal, now = Date.now) {
  const early = []
  let pending = false
  let followUp = Infinity
  let latest = 0
  let waiter

  function hint(kind, target) {
    if (signal.aborted || !(kind === 'mentioned' || kind === 'direct_message' ||
        (kind === 'chat' && isChatId(target)))) return
    latest = now() + 15_000
    followUp = Math.min(followUp, latest)
    if (!pending) waiter?.abort()
    pending = true
  }

  async function wait(started, interval, suspended = false) {
    const regular = started + interval
    for (;;) {
      signal.throwIfAborted()
      const time = now()
      while (early.length && early[0] <= time - 3_600_000) early.shift()
      const available = early.length >= 120 ? early[0] + 3_600_000 : 0
      const advance = Math.max(started + 10_000, available, pending ? 0 : followUp)
      const due = suspended ? regular : Math.min(regular, advance)
      if (due <= time) {
        if (time < regular) early.push(time)
        pending = false
        if (time >= followUp) followUp = time < latest ? latest : Infinity
        return
      }
      waiter = new AbortController()
      try {
        await timers.setTimeout(due - time, undefined, { signal: AbortSignal.any([signal, waiter.signal]) })
      } catch (error) {
        if (!waiter.signal.aborted) throw error
      } finally {
        waiter = undefined
      }
    }
  }
  return { hint, wait }
}
