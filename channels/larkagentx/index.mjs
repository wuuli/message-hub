import { createDoctor, createTransport } from './adapter.mjs'

export const apiVersion = 1

export const transports = {
  larkagentx(context) {
    if (!context.enabled || !context.options?.send) return
    return createTransport(context)
  }
}

export async function doctor(options) {
  return createDoctor({ options: options.options, signal: options.signal, spawnProcess: options.spawnProcess })()
}

export async function start({ options, signal, notify }) {
  if (options.receive) await notify('channel_degraded', 'unsupported')
  signal.throwIfAborted()
}
