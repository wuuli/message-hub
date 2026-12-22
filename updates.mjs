import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { lockConfiguration } from './state.mjs'
import { manifest, releaseRoot, saveRecord, updateRecord, versionPattern } from './installation.mjs'

const execute = promisify(execFile)
const day = 86_400_000
const reasons = { registry: '读取更新源失败', install: '安装包或版本校验失败', check: '候选版本离线自检失败' }

export function deliveryGate() {
  let active = 0
  let paused = false
  return {
    get paused() { return paused },
    async deliver(work) {
      if (paused) return
      active++
      try { return await work() } finally { active-- }
    },
    async whenIdle(work) {
      if (paused || active) return false
      paused = true
      try { return await work() } finally { paused = false }
    }
  }
}

function changeRecord(root, change) {
  const lock = lockConfiguration(join(root, '.bridge'))
  try { saveRecord(root, change(updateRecord(root))) } finally { lock.close() }
}

export function acknowledgeUpdate(root) {
  changeRecord(root, (record) => ({ ...record, alarm: null }))
}

export function resultSummary(record) {
  const event = record.alarm || record.last
  if (!event) return '尚无更新记录。'
  const version = (value) => typeof value === 'string' && versionPattern.test(value) ? value : '未知'
  if (event.result === 'ok') return `已更新至 ${version(event.to)}。`
  const reason = Object.hasOwn(reasons, event.reason) ? reasons[event.reason] : '更新记录异常'
  if (event.result === 'rollback') return `${version(event.to)} ${reason}，已退回 ${version(event.from)}。`
  return `${reason}，当前版本 ${version(event.from)}。`
}

function newer(next, current) {
  const a = versionPattern.exec(next)
  const b = versionPattern.exec(current)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) if (a[i] !== b[i]) return BigInt(a[i]) > BigInt(b[i])
  if (!a[4] || !b[4]) return Boolean(!a[4] && b[4])
  const left = a[4].split('.')
  const right = b[4].split('.')
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue
    const l = /^\d+$/.test(left[i])
    const r = /^\d+$/.test(right[i])
    if (l && r) return BigInt(left[i]) > BigInt(right[i])
    return l === r ? left[i] > right[i] : r
  }
  return left.length > right.length
}

function validVersion(version) {
  return typeof version === 'string' && version.length <= 128 && versionPattern.test(version)
}

export function channelTarget(tags, channel) {
  const channels = channel === 'next' ? ['next', 'beta', 'latest'] : channel === 'beta' ? ['beta', 'latest'] : ['latest']
  let target
  for (const tag of channels) {
    const version = tags[tag]
    if (validVersion(version) && (!target || newer(version, target))) target = version
  }
  return target
}

function npmEntry() {
  const base = dirname(process.execPath)
  const file = [process.env.npm_execpath, join(base, 'node_modules/npm/bin/npm-cli.js'),
    resolve(base, '../lib/node_modules/npm/bin/npm-cli.js'), resolve(base, '../share/nodejs/npm/bin/npm-cli.js')]
    .find((value) => value && /[/\\]npm-cli\.js$/i.test(value) && existsSync(value))
  if (!file) throw new Error('npm CLI unavailable')
  return file
}

function failureDetail(error) {
  const npmLines = String(error?.stderr ?? '').split(/\r?\n/)
    .filter((line) => /^npm (error|ERR!)/.test(line) && !/complete log of this run|A complete log/i.test(line))
    .map((line) => line.replace(/^npm (error|ERR!)\s*(\d{3}\b\s*)?/, '').trim())
    .filter((line) => line && !/^(Note that you can also install|tarball, folder, http url|Log files were not written)/.test(line))
  const text = npmLines.length ? npmLines.slice(0, 6).join(' | ')
    : error?.killed ? `npm 超时或被终止（${error.signal ?? '未知信号'}）` : error?.message || '未知原因'
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[已隐藏]')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [已隐藏]')
    .replace(/((?:_auth\w*|token|password)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, '$1[已隐藏]')
    .slice(0, 800)
}

export async function checkForUpdate({ root, settings, gate, signal, now = Date.now, log = () => {} }) {
  if (!settings.enabled) return false
  const { channel, registry } = settings
  const previous = updateRecord(root)
  if (previous.channel === channel && previous.checkedAt > now() - day) return false
  return gate.whenIdle(async () => {
    const slot = randomUUID()
    const prefix = join(root, 'releases', slot)
    let stage = 'registry'
    let target
    const env = { ...process.env }
    delete env.ORCA_WEBHOOK_URL
    const options = { env, signal, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 }
    const local = registry && isAbsolute(registry)
    // A release is checked minutes after publishing, while npm may still hold the package metadata it cached
    // before the release; revalidate it instead of failing the install.
    const flags = ['--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0', '--logs-max=0',
      ...(local ? ['--offline'] : ['--prefer-online', ...(registry ? ['--registry', registry] : [])])]
    const npm = (args) => execute(process.execPath, [npmEntry(), ...args, ...flags], { ...options, cwd: prefix })
    const stamp = () => ({ checkedAt: now(), channel })
    try {
      mkdirSync(prefix, { recursive: true, mode: 0o700 })
      if (local) {
        const tags = JSON.parse(readFileSync(join(registry, 'dist-tags.json'), 'utf8'))
        target = channelTarget(tags, channel)
      } else if (channel !== 'latest') {
        const { stdout } = await npm(['dist-tag', 'ls', manifest.name])
        const tags = Object.fromEntries(Array.from(stdout.matchAll(/^(next|beta|latest): (\S+)$/gm), ([, tag, version]) => [tag, version]))
        target = channelTarget(tags, channel)
      } else {
        target = JSON.parse((await npm(['view', `${manifest.name}@${channel}`, 'version', '--json'])).stdout)
      }
      if (!validVersion(target)) throw new Error('更新源没有可用的版本号')
      if (!newer(target, manifest.version)) {
        changeRecord(root, (record) => {
          const failed = record.last?.result === 'failed'
          const failedFrom = record.last?.from
          const failureIsCurrentOrOlder = !failed || !validVersion(failedFrom) || !newer(failedFrom, manifest.version)
          return failureIsCurrentOrOlder ? { ...record, ...stamp(),
            last: { from: manifest.version, to: manifest.version, result: 'ok' }, alarm: null } :
            { ...record, ...stamp() }
        })
        return false
      }
      stage = 'install'
      const spec = local ? join(registry, `${target}.tgz`) : `${manifest.name}@${target}`
      await npm(['install', '--prefix', prefix, '--no-save', '--package-lock=false', '--global=false', spec])
      const candidate = releaseRoot(root, slot)
      const installed = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'))
      if (installed.name !== manifest.name || installed.version !== target) throw new Error('安装结果与目标版本不符')
      stage = 'check'
      const { stdout } = await execute(process.execPath, [join(candidate, 'self-check.mjs')], {
        ...options, cwd: candidate, env: { ...env, MESSAGE_HUB_HOME: root, IM_HUB_HOME: root }, timeout: 15_000
      })
      if (JSON.parse(stdout).version !== target) throw new Error('自检报告的版本不符')
      changeRecord(root, (record) => ({ ...stamp(), active: slot, previous: record.active ?? null,
        last: { from: manifest.version, to: target, result: 'ok' }, alarm: null }))
      log(`更新已安装：${manifest.version} → ${target}，即将切换。`)
      return true
    } catch (error) {
      signal?.throwIfAborted()
      const last = { result: stage === 'check' ? 'rollback' : 'failed', reason: stage, from: manifest.version,
        ...(validVersion(target) && { to: target }) }
      changeRecord(root, (record) => ({ ...record, ...stamp(), last, alarm: stage === 'check' ? last : record.alarm }))
      log(`更新失败（${reasons[stage]}${validVersion(target) ? `，${manifest.version} → ${target}` : ''}）：${failureDetail(error)}`)
      return false
    } finally {
      if (updateRecord(root).active !== slot) rmSync(prefix, { recursive: true, force: true })
    }
  })
}
