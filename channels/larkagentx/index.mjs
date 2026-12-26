import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { channelStore } from '../../channels.mjs'
import { InputError } from '../../config.mjs'
import { openState } from '../../state.mjs'
import {
  createBridge, createDoctor, createReceiveStream, createTransport, LarkAgentXError
} from './adapter.mjs'
import { createBindings, createReceiver, internalId } from './receive.mjs'

export const apiVersion = 1

const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000]
const HEALTHY_SESSION_MS = 60_000
const MAX_CONSECUTIVE_FAILURES = 5
const HEARTBEAT_MS = 30_000
const SYNC_INTERVAL_MS = 60_000

const identityHash = (userId) => createHash('sha256').update(String(userId)).digest('hex')

export const transports = {
  larkagentx(context) {
    if (!context.enabled || !context.options?.send) return
    return createTransport(context)
  }
}

export async function doctor(options) {
  return createDoctor({
    root: options.root,
    options: options.options,
    signal: options.signal,
    now: options.now,
    spawnProcess: options.spawnProcess
  })()
}

export async function bindChat(chatId, { root, options, signal, lark, now = Date.now, spawnProcess }) {
  const state = openState(join(root, '.bridge'), true, false)
  try {
    const store = channelStore(state, 'larkagentx', 'receive')
    const bridge = createBridge(options, { signal, spawnProcess })
    const bindings = createBindings({
      store,
      lark,
      bridge,
      now,
      createError: (kind, message) => new LarkAgentXError(kind, message)
    })
    await bindings.bind(chatId)
    return '已绑定 LarkAgentX 会话。'
  } catch (error) {
    throw new InputError(error instanceof LarkAgentXError ? error.message : 'LarkAgentX 群绑定失败。')
  } finally {
    state.close()
  }
}

export async function start(context) {
  const {
    options, signal, kv, watched, watchedChats, observeMentions, observeChatActivity, lark, hint, notify, log,
    now = Date.now, pause = sleep, spawnProcess,
    heartbeatMs = HEARTBEAT_MS, syncIntervalMs = SYNC_INTERVAL_MS
  } = context
  if (!options?.receive) return

  const store = kv('receive')
  store.set('breaker', null)
  store.set('authExpired', null)

  let stream
  try {
    stream = createReceiveStream(options, { signal, spawnProcess })
  } catch {
    store.set('breaker', { reason: 'protocol', at: now() })
    log?.('protocol')
    await notify?.('channel_degraded', 'protocol')
    return
  }

  let consecutiveFailures = 0

  while (!signal.aborted) {
    const controller = new AbortController()
    const scoped = AbortSignal.any([signal, controller.signal])
    let connectedAt = null
    let receiver = null
    let heartbeatTimer
    let syncTimer
    let syncing
    let fatalError = null

    const markConnected = () => store.set('connection', { status: 'connected', at: now() })
    const scopedBridge = createBridge(options, { signal: scoped, spawnProcess })
    const bindings = createBindings({
      store,
      lark,
      bridge: scopedBridge,
      now,
      createError: (kind, message) => new LarkAgentXError(kind, message)
    })

    const runSync = () => {
      if (syncing || scoped.aborted) return
      syncing = (async () => {
        const chats = watchedChats?.(now()) ?? []
        await bindings.syncWatched(chats, log)
        await bindings.verifyNext().catch((error) => {
          if (error?.kind === 'auth' || error?.kind === 'rate' || error?.kind === 'identity') throw error
          if (!scoped.aborted) log?.(error?.kind ?? 'mapping')
        })
      })().catch((error) => {
        if (scoped.aborted) return
        if (error?.kind === 'auth' || error?.kind === 'rate' || error?.kind === 'identity') {
          fatalError = error
          controller.abort()
        } else {
          log?.(error?.kind ?? 'mapping')
        }
      }).finally(() => {
        syncing = undefined
      })
    }

    try {
      await stream.listen({
        signal: scoped,
        onConnected({ userId }) {
          if (userId && internalId(userId)) {
            const hash = identityHash(userId)
            const prior = store.get('identity')
            if (prior && prior !== hash) {
              fatalError = new LarkAgentXError('identity', 'LarkAgentX 登录账号发生变化。')
              controller.abort()
              return
            }
            if (!prior) store.set('identity', hash)
          }
          connectedAt = now()
          markConnected()
          receiver = createReceiver({ store, userId, watched, hint, now })
          observeMentions?.(receiver.mention)
          observeChatActivity?.((chatId) => {
            if (!scoped.aborted && bindings.clearFailed(chatId)) runSync()
          })
          clearInterval(heartbeatTimer)
          clearInterval(syncTimer)
          heartbeatTimer = setInterval(() => {
            if (!scoped.aborted) markConnected()
          }, heartbeatMs)
          syncTimer = setInterval(runSync, syncIntervalMs)
          runSync()
        },
        onHeartbeat() {
          if (!scoped.aborted) markConnected()
        },
        onEvent(event) {
          if (scoped.aborted) return
          const time = now()
          store.set('lastPush', time)
          store.set('connection', { status: 'connected', at: time })
          if (!receiver) {
            receiver = createReceiver({ store, userId: '', watched, hint, now })
            observeMentions?.(receiver.mention)
          }
          receiver.receive(event)
        }
      })
      if (fatalError) throw fatalError
    } catch (error) {
      if (signal.aborted) return
      const err = fatalError ?? error
      const reason = err instanceof LarkAgentXError ? err.kind : 'protocol'

      if (reason === 'auth') {
        store.set('authExpired', { at: now() })
        log?.('auth')
        await notify?.('channel_login_expired', 'auth')
        return
      }
      if (reason === 'rate' || reason === 'identity' || reason === 'setup') {
        const reported = reason === 'setup' ? 'protocol' : reason
        store.set('breaker', { reason: reported, at: now() })
        log?.(reported)
        await notify?.('channel_degraded', reported)
        return
      }

      if (connectedAt !== null && now() - connectedAt >= HEALTHY_SESSION_MS) {
        consecutiveFailures = 0
      }
      consecutiveFailures += 1
      log?.(reason)

      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        store.set('breaker', { reason, at: now() })
        await notify?.('channel_degraded', reason)
        return
      }

      const delayMs = BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)]
      try {
        await pause(delayMs, undefined, { signal })
      } catch {
        return
      }
    } finally {
      clearInterval(heartbeatTimer)
      clearInterval(syncTimer)
      controller.abort()
      await syncing
      store.set('connection', { status: 'disconnected', at: now() })
    }
  }
}
