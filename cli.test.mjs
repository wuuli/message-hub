import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { recentUnexpectedErrors } from './log.mjs'
import { configureRoutes } from './routes.mjs'
import { lockRunner } from './state.mjs'

const webhookAddress = (hostname = 'hooks.orca.dev') => `https://${hostname}/hooks/wh_fixture/fixture_key`

function cliFixture(context, larkBody = '({ auth: async () => ({ canRefresh: false }) })') {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-webhook-test-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const file of ['cli.mjs', 'bridge.mjs', 'config.mjs', 'doctor.mjs', 'log.mjs', 'orca-history.mjs', 'orca-delivery.mjs',
    'routes.mjs', 'setup.mjs', 'state.mjs', 'watch.mjs', 'subscriptions.mjs', 'subscription-gc.mjs', 'subscription-orca.mjs', 'subscription-cli.mjs',
    'doc-poll.mjs', 'doc-migration.mjs',
    'message.mjs', 'conversation-updates.mjs', 'lark.mjs', 'package.json', 'launcher.mjs', 'runtime.mjs', 'installation.mjs', 'updates.mjs', 'operations.mjs',
    'daemon.mjs', 'mcp.mjs', 'server.mjs', 'status-reactions.mjs', 'channels.mjs', 'send-cli.mjs', 'send-store.mjs', 'send.mjs']) {
    copyFileSync(new URL(file, import.meta.url), join(directory, file))
  }
  for (const folder of ['sources', 'wakers', 'channels']) cpSync(new URL(folder, import.meta.url), join(directory, folder), { recursive: true })
  writeFileSync(join(directory, 'sources/lark-cli/lark.mjs'), `
export class LarkError extends Error {}
export const isOpenId = () => false
export const isChatId = (id) => /^oc_[a-z]+$/.test(id)
export const isMessageId = () => false
export const isThreadId = () => false
export const SEARCH_TYPES = ['mentioned', 'direct_message']
export const REQUIRED_SCOPES = []
export const findLarkEntry = () => undefined
export const spawnLark = () => { throw new Error('Fixture forbids event streams') }
export const terminate = () => {}
export const createLark = () => ${larkBody}
globalThis.fetch = () => { throw new Error('Fixture forbids network requests') }
`)
  // Allow the CLI to finish after its Windows task query reaches its own 10-second timeout.
  function run(config, override, command = ['status'], timeout = 25_000) {
    writeFileSync(join(directory, 'config.local.json'), JSON.stringify(config))
    const env = { ...process.env, MESSAGE_HUB_HOME: directory, FEISHU_BRIDGE_TASK: 'FixtureMissingTask' }
    delete env.ORCA_WEBHOOK_URL
    if (override !== undefined) env.ORCA_WEBHOOK_URL = override
    const result = spawnSync(process.execPath, ['cli.mjs', ...command], { cwd: directory, encoding: 'utf8', env, timeout })
    assert.ifError(result.error)
    return result
  }
  return { directory, run }
}

test('legacy config resolves to default and accepts the same webhook hosts', (context) => {
  const { run: status } = cliFixture(context)
  for (const hostname of ['hooks.orca.dev', 'connector.orca.dev', 'connector.onorca.dev']) {
    const result = status({ webhookUrl: webhookAddress(hostname) })
    assert.equal(result.status, 0, hostname)
    assert.match(result.stdout, /^路由 default 已配置，类型 mentioned, direct_message, overflow, chat_update, thread_update, login_expired, channel_degraded, channel_login_expired，群 不限/m)
    assert.match(result.stdout, /监听群聊 0 个\r?\n跟踪话题 0 个\r?\n最近 chat_update 尚无记录\r?\n最近 thread_update 尚无记录/)
    assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key/)
  }
  for (const hostname of ['example.invalid', 'hooks.orca.dev.example.invalid']) {
    const result = status({}, webhookAddress(hostname))
    assert.equal(result.status, 1, hostname)
    assert.match(result.stdout, /^路由 default 无效/m)
    assert.match(result.stderr, /^Webhook 配置无效/m)
    assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key/)
  }
})

test('appends the legacy route and overrides only default through the environment', () => {
  const webhookUrl = webhookAddress()
  const override = webhookAddress('connector.orca.dev')
  const alerts = { name: 'alerts', webhookUrl, types: ['mentioned'], chats: ['oc_chat'] }
  const summarize = (routes) => routes.map(({ name, webhookUrl }) => [name, String(webhookUrl)])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts], webhookUrl }, override)), [
    ['alerts', webhookUrl], ['default', override]
  ])
  assert.deepEqual(summarize(configureRoutes({ routes: [{ ...alerts, name: 'default' }, alerts] }, override)), [
    ['default', override], ['alerts', webhookUrl]
  ])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts], webhookUrl }, '')), [['alerts', webhookUrl]])
  assert.deepEqual(summarize(configureRoutes({ routes: [alerts] }, override)), [
    ['alerts', webhookUrl], ['default', override]
  ])
})

test('status prints one sanitized line per configured or invalid route', (context) => {
  const { run: status } = cliFixture(context)
  const webhookUrl = webhookAddress()
  const result = status({ routes: [
    { name: 'alerts', webhookUrl, types: ['mentioned', 'overflow'], chats: ['oc_chat', 'oc_chat'] },
    { name: 'broken', webhookUrl, types: ['secret-value'] },
    { name: 'https://private.invalid', webhookUrl }
  ], webhookUrl, watchChats: ['oc_other'] })
  assert.equal(result.status, 1)
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith('路由 '))
  assert.equal(lines.length, 4)
  assert.match(lines[0], /^路由 alerts 已配置，类型 mentioned, overflow，群 1 个，最近送达 尚无记录，待投递 0 条，限速待合并 0 条，处理中 0 条，已送达 0 条，待确认 0 条$/)
  assert.match(lines[1], /^路由 broken 无效，类型 无效/)
  assert.match(lines[2], /^路由 （第 3 条） 无效/)
  assert.match(lines[3], /^路由 default 已配置/)
  assert.match(result.stdout, /^监听群聊 1 个/m)
  assert.doesNotMatch(result.stdout + result.stderr, /https?:|fixture_key|secret-value/)
})

test('rejects duplicate and invalid route names, addresses, types and chats', () => {
  const valid = { name: 'alerts-2', webhookUrl: webhookAddress() }
  for (const [fields, detail] of [
    [{ name: 'Invalid_name' }, /name/],
    [{ name: '' }, /name/],
    [{ webhookUrl: 'http://hooks.orca.dev/hooks/wh_fixture/fixture_key' }, /HTTPS/],
    [{ webhookUrl: '' }, /HTTPS/],
    [{ webhookUrl: undefined }, /HTTPS/],
    [{ types: ['unrecognized'] }, /types/],
    [{ types: 'mentioned' }, /types/],
    [{ chats: ['invalid-chat'] }, /chats/]
  ]) {
    assert.match(configureRoutes({ routes: [{ ...valid, ...fields }] })[0].error, detail)
  }
  const duplicates = configureRoutes({ routes: [valid, valid] })
  assert.ok(duplicates.every(({ error }) => /重名|重复/.test(error)))
  assert.ok(configureRoutes({ routes: [{ ...valid, name: 'default' }], webhookUrl: valid.webhookUrl })
    .every(({ error }) => /重复/.test(error)))
})

test('status shows the excludeChats count for a route that sets it', (context) => {
  const { run: status } = cliFixture(context)
  const result = status({ routes: [
    { name: 'default', webhookUrl: webhookAddress(), excludeChats: ['oc_excludedchat', 'oc_excludedchat'] }
  ] })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /^路由 default 已配置，类型 .*，群 不限（0 个筛选群），排除群 1 个，最近送达/m)
})

test('status reports an invalid excludeChats with the Chinese validation message', (context) => {
  const { run: status } = cliFixture(context)
  const result = status({ routes: [
    { name: 'default', webhookUrl: webhookAddress(), excludeChats: ['bad-chat-id'] }
  ] })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^路由 default 无效/m)
  assert.match(result.stdout, /排除群 无效/)
  assert.match(result.stderr, /excludeChats 必须是由飞书群聊编号组成的数组/)
})

test('doctor --json emits the same checks as the line-oriented report', (context) => {
  const { run } = cliFixture(context)
  const config = { webhookUrl: webhookAddress() }
  const json = run(config, undefined, ['doctor', '--json'])
  const text = run(config, undefined, ['doctor'])
  const result = JSON.parse(json.stdout)
  assert.equal(json.status, 1)
  assert.equal(text.status, 1)
  assert.equal(result.ok, false)
  assert.equal(result.checks.find(({ id }) => id === 'webhook').ok, true)
  assert.equal(result.checks.find(({ id }) => id === 'last_round').ok, false)
  assert.equal(result.checks.find(({ id }) => id === 'unexpected_errors').count, 0)
  const lines = text.stdout.trim().split(/\r?\n/)
  assert.equal(lines.length, result.checks.length + 1)
  assert.match(lines.at(-1), /^总评：/)
  assert.doesNotMatch(json.stdout + text.stdout, /https?:|fixture_key/)
})

test('run recovers a polling round and exits only after five consecutive unexpected failures', (context) => {
  const address = webhookAddress()
  const { directory, run } = cliFixture(context, `(() => {
    let round = 0
    return { async auth() {
      if (++round === 2) return { ownerId: 'fixture', appId: null }
      const error = new TypeError('poll fixture at ${address} fixture_key token=extra_fixture https://example.invalid/private')
      error.code = 'E_FIXTURE'
      error.errcode = 42
      throw error
    } }
  })()`)
  const config = { webhookUrl: address, intervalSeconds: 5 }
  const result = run(config, undefined, ['run', '--scheduled'], 45_000)
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /首次游标/)
  assert.match(result.stdout, /轮询连续 5 轮遇到意外错误/)
  const logFile = join(directory, '.bridge', 'bridge.log')
  const log = readFileSync(logFile, 'utf8')
  assert.ok(log.trimEnd().split('\n').every((line) => line.startsWith('[message-hub] ')))
  const entries = log.split('\n').filter((line) => line.includes(' unexpected_error '))
    .map((line) => JSON.parse(line.slice(line.indexOf(' {') + 1)))
  assert.deepEqual(entries.map(({ consecutive }) => consecutive), [1, 1, 2, 3, 4, 5])
  assert.deepEqual(entries[0], {
    class: 'TypeError',
    message: 'poll fixture at [已隐藏] [已隐藏] token=[已隐藏] [已隐藏]',
    code: 'E_FIXTURE', errcode: 42, stack: entries[0].stack, consecutive: 1
  })
  assert.match(entries[0].stack, /TypeError: poll fixture.*\n\s+at Object.auth \(\.\/sources\/lark-cli\/lark\.mjs:\d+:\d+\)/)
  assert.doesNotMatch(log + result.stdout + result.stderr, /https?:|wh_fixture|fixture_key|extra_fixture/)
  assert.doesNotMatch(result.stdout + result.stderr, /E_FIXTURE|unexpected_error/)
  assert.equal(recentUnexpectedErrors(logFile, Date.now()), 6)
  const diagnostics = JSON.parse(run(config, undefined, ['doctor', '--json']).stdout)
  assert.equal(diagnostics.checks.find(({ id }) => id === 'unexpected_errors').count, 6)
  assert.equal(diagnostics.checks.find(({ id }) => id === 'unexpected_errors').ok, false)
  assert.ok(diagnostics.checks.find(({ id }) => id === 'last_round').lastRoundAt)
})

test('run exits immediately for a held runner lock or SQLite failure in a round', (context) => {
  const { directory, run } = cliFixture(context, `({
    async auth() { throw Object.assign(new Error('fixture corrupt database'), { code: 'ERR_SQLITE_ERROR', errcode: 11 }) }
  })`)
  const config = { webhookUrl: webhookAddress(), intervalSeconds: 60 }
  const lock = lockRunner(join(directory, '.bridge'))
  try {
    const blocked = run(config, undefined, ['run', '--scheduled'], 5000)
    assert.ifError(blocked.error)
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /小桥已在运行/)
  } finally {
    lock.close()
  }
  const corrupt = run(config, undefined, ['run', '--scheduled'], 5000)
  assert.ifError(corrupt.error)
  assert.equal(corrupt.status, 1)
  const log = readFileSync(join(directory, '.bridge', 'bridge.log'), 'utf8')
  assert.match(log, /unexpected_error .*"code":"ERR_SQLITE_ERROR","errcode":11/)
  assert.doesNotMatch(log, /"consecutive"/)
})

test('counts only unexpected errors from the last 24 hours across both log files', (context) => {
  const { directory } = cliFixture(context)
  const path = join(directory, 'bridge.log')
  writeFileSync(path, '2026-01-02T11:00:00.000Z unexpected_error {}\n2026-01-02T11:01:00.000Z normal\n')
  writeFileSync(`${path}.1`, '2026-01-01T11:59:59.999Z unexpected_error {}\n2026-01-01T12:00:00.000Z unexpected_error {}\n' +
    '[im-hub] 2026-01-02T10:00:00.000Z unexpected_error {}\n[message-hub] 2026-01-02T10:30:00.000Z unexpected_error {}\n')
  assert.equal(recentUnexpectedErrors(path, Date.parse('2026-01-02T12:00:00Z')), 4)
})
