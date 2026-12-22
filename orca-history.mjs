import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isMessageId } from './lark.mjs'
import { CHANNEL_EVENTS, channelNoticeId } from './routes.mjs'

const execute = promisify(execFile)
const HISTORY_TIMEOUT_MS = 35_000
const PAGE_SIZE = 100
const MAX_PAGES = 5

export function findOrcaEntry(configured) {
  if (configured) return configured
  if (process.platform !== 'win32') return 'orca'
  const installed = process.env.LOCALAPPDATA &&
    join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  return installed && existsSync(installed) ? installed : 'orca.exe'
}

function readPage(stdout, automationId) {
  const reply = JSON.parse(stdout)
  const { runs, nextCursor } = reply?.result ?? {}
  if (reply?.ok !== true || !Array.isArray(runs) || runs.length > PAGE_SIZE ||
      (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor || !runs.length)) ||
      runs.some((run) => run?.automationId !== automationId || !Number.isSafeInteger(run.createdAt))) {
    throw new TypeError('无效的 Orca 运行记录')
  }
  return { runs, nextCursor }
}

function eventIds(event) {
  if (event?.source !== 'webhook' || event.event !== 'call' || typeof event.text !== 'string') return null
  let payload
  try { payload = JSON.parse(event.text) } catch { return null }
  if (payload?.type === 'login_expired' && Number.isFinite(Date.parse(payload.time))) {
    return { ids: [`login_expired:${payload.time}`], complete: true }
  }
  if (CHANNEL_EVENTS.includes(payload?.type) && ['web', 'larkagentx'].includes(payload.channel) && Number.isFinite(Date.parse(payload.time))) {
    return { ids: [channelNoticeId(payload)], complete: true }
  }
  const ids = payload?.message_ids ?? payload?.messages?.map?.((message) => message?.message_id) ??
    [payload?.message_id]
  if (!Array.isArray(ids) || !ids.length || !ids.every(isMessageId)) return null
  return { ids, complete: payload.count === undefined || payload.count === ids.length }
}

export function createOrcaHistory({ entry, signal, log, invoke = execute, now = Date.now }) {
  const env = { ...process.env }
  delete env.ORCA_WEBHOOK_URL
  return async (automationId, from) => {
    const started = now()
    const received = new Set()
    const runTimes = new Map()
    let oldestAt = Infinity
    let unreadableAt = -Infinity
    let cursor = null
    const cursors = new Set()
    for (let page = 0; page < MAX_PAGES; page += 1) {
      signal.throwIfAborted()
      const timeout = HISTORY_TIMEOUT_MS - (now() - started)
      if (timeout <= 0) return null
      const args = ['automations', 'runs', '--environment', 'local', '--id', automationId,
        '--limit', String(PAGE_SIZE), '--json']
      if (cursor !== null) args.push('--cursor', cursor)
      const commandStarted = now()
      let stdout
      try {
        ({ stdout } = await invoke(entry, args, { env, signal, timeout, encoding: 'utf8',
          windowsHide: true, maxBuffer: 16 * 1024 * 1024 }))
      } catch (error) {
        const kind = signal.aborted ? 'aborted' : error.killed ? 'timeout' :
          error.code === 'ENOENT' ? 'unavailable' :
            error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output_limit' : 'exit_failure'
        log(`orca automations runs 耗时 ${now() - commandStarted} 毫秒，退出码 ${Number.isInteger(error.code) ? error.code : '-'}，结果 ${kind}。`)
        signal.throwIfAborted()
        return null
      }
      try {
        const result = readPage(stdout, automationId)
        for (const run of result.runs) {
          if (run.createdAt > oldestAt) throw new TypeError('Orca 运行记录排序异常')
          oldestAt = run.createdAt
          const event = eventIds(run.event)
          for (const id of event?.ids ?? []) {
            received.add(id)
            if (!runTimes.has(id)) runTimes.set(id, run.createdAt)
          }
          if (!event?.complete && (run.trigger === 'webhook' || run.event?.source === 'webhook' || !run.event)) {
            unreadableAt = Math.max(unreadableAt, run.createdAt)
          }
        }
        cursor = result.nextCursor
        if (cursors.has(cursor)) throw new TypeError('Orca 运行记录游标重复')
        cursors.add(cursor)
      } catch {
        log(`orca automations runs 耗时 ${now() - commandStarted} 毫秒，退出码 0，结果 invalid_reply。`)
        return null
      }
      log(`orca automations runs 耗时 ${now() - commandStarted} 毫秒，退出码 0，结果 ok。`)
      if (oldestAt < from || cursor === null) break
    }
    return { received, runTimes, oldestAt, unreadableAt }
  }
}

export function deliveryEvidence(history, { events, from }) {
  if (!history) return 'unavailable'
  const matches = events.filter(({ message_id }) => history.received.has(message_id)).length
  if (matches === events.length) return 'received'
  if (matches) return 'partial'
  return history.oldestAt < from && !(history.unreadableAt >= from) ? 'absent' : 'uncovered'
}
