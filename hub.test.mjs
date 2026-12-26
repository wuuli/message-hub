import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { callTool, toolArgs, tools } from './server.mjs'
import { checkForUpdate, deliveryGate, resultSummary } from './updates.mjs'
import { dataRoot, manifest, packageRoot, releaseRoot, updateRecord } from './installation.mjs'
import { createLark } from './lark.mjs'
import { openState } from './state.mjs'

function temp(t, beforeRemove) {
  const directory = mkdtempSync(join(tmpdir(), 'hub-test-'))
  t.after(() => {
    beforeRemove?.()
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}

const signal = new AbortController().signal
const botId = '00000000-0000-4000-8000-000000000001'
const fakeLark = { async checkChat() {}, async auth() { return {} }, async readMessages(ids) { return ids },
  async readContext(target) { return [target] }, async findChats() { return { candidates: [] } },
  async findUsers() { return { users: [], hasMore: false } },
  async findDirectChat(userId) { return { user: { openId: userId, name: 'Fixture User' }, chatId: null, exists: false, hasHistory: false, lastMessageAt: null } } }
function fixture(root) {
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({ larkCliEntry: join(root, 'missing.mjs') }))
  const orca = { identify: async () => ({ id: botId, name: 'fixture' }), checkRegistration: async () => botId }
  return { root, signal, orcaClient: () => orca, larkClient: () => fakeLark }
}

test('MCP tools share command parsing, subscription storage and result formatting', async (t) => {
  const root = temp(t)
  const options = fixture(root)
  const importDir = join(root, 'empty-doc-subs')
  const exportDir = join(root, 'exported-doc-subs')
  mkdirSync(importDir, { recursive: true })
  const cases = [
    ['wake', { target: botId }, /已登记/],
    ['sub', { target: 'oc_fixture', until: new Date(Date.now() + 60_000).toISOString() }, /已订阅 #1/],
    ['subs', {}, /#1 fixture/],
    ['sub-show', { target: 1 }, /#1 fixture/],
    ['sub-update', { target: 1, touch: true, note: 'updated' }, /已更新订阅 #1/],
    ['sub-pause', { target: 1 }, /已暂停订阅 #1/],
    ['sub-resume', { target: 1 }, /已恢复订阅 #1/],
    ['gc', { dry_run: true }, /"dryRun": true/],
    ['doc-poll', { dry_run: true }, /"polledCount": 0/],
    ['import-doc-subs', { from: importDir, dry_run: true }, /"dryRun": true/],
    ['export-doc-subs', { to: exportDir, dry_run: true }, /"exported": 0/],
    ['inbox', {}, /\[\]/],
    ['unsub', { target: 1 }, /已退订/],
    ['read', { ids: ['om_fixture'] }, /om_fixture/],
    ['context', { target: 'omt_fixture' }, /omt_fixture/],
    ['find-chat', { query: 'fixture' }, /未找到/],
    ['find-user', { query: 'fixture' }, /未找到/],
    ['find-dm', { user: 'ou_fixture' }, /尚未创建/],
    ['status', {}, /监听群聊 0/],
    ['doctor', {}, /"id": "mcp"/],
    ['reconcile', { target: 'om_unknown', route: 'default', closed: '人工核对' }, /没有这个待结案/],
    ['ack-update', {}, /已确认/]
  ]
  assert.deepEqual(cases.map(([name]) => name).sort(), tools.map(({ name }) => name).sort())
  for (const [name, args, expected] of cases) await t.test(name, async () => {
    const result = await callTool(name, args, options)
    assert.equal(result.isError, name === 'doctor' || name === 'reconcile')
    assert.match(result.content[0].text, expected)
  })
  assert.throws(() => toolArgs('read', { ids: ['--help'] }))
  assert.throws(() => toolArgs('context', { target: 'om_fixture' }))
  assert.throws(() => toolArgs('status', { args: ['run'] }))
})

test('MCP and CLI reconcile one failed message and retain the first decision and audit atomically', async (t) => {
  let state
  const root = temp(t, () => state?.close())
  const options = fixture(root)
  state = openState(join(root, '.bridge'), true)
  const events = ['om_first', 'om_second'].map((message_id) => ({ message_id, type: 'direct_message' }))
  state.admit(events, 0, [], () => ['default'])
  const verification = { automationId: 'fixture', payload: { message_ids: events.map(e => e.message_id) }, from: 1, nextCheck: 2 }
  state.beginAttempt(1, events, 10, true, 'default', verification)
  const args = { route: 'default', target: 'om_first', closed: '纯知会，无需投递' }
  assert.equal((await callTool('reconcile', args, options)).isError, true)
  state.failVerification('default', events[0], true, 2)
  const [batch] = state.dueBatches('default', 'fixture', 2)
  state.beginReplay(2, 'default', batch, 10)
  state.failVerification('default', events[0], false, 3)
  assert.equal((await callTool('reconcile', { ...args, route: 'other' }, options)).isError, true)
  assert.throws(() => toolArgs('reconcile', { ...args, verified: 'evidence' }))
  assert.throws(() => toolArgs('reconcile', { ...args, closed: ' ' }))
  assert.equal((await callTool('reconcile', args, options)).isError, false)
  const audit = state.resolution('default', 'om_first')
  assert.ok(audit.at_ms > 0 && audit.actor.startsWith('local-'))
  assert.match((await callTool('reconcile', args, options)).content[0].text, /已有相同/)
  assert.deepEqual(state.resolution('default', 'om_first'), audit)
  assert.equal((await callTool('reconcile', { ...args, closed: '其他理由' }, options)).isError, true)
  assert.equal(state.verificationCounts('default', Date.now()).resendFailed, 1)
  const cli = spawnSync(process.execPath, [join(packageRoot, 'cli.mjs'), 'reconcile', 'om_second', '--route', 'default',
    '--verified', '去重日志时间 15:06:18'], { env: { ...process.env, MESSAGE_HUB_HOME: root }, encoding: 'utf8', timeout: 5000 })
  assert.equal(cli.status, 0)
  const counts = state.verificationCounts('default', Date.now())
  assert.equal(counts.resendFailed, 0)
  assert.equal(counts.stale, 0)
  assert.equal(counts.resent, 1)
  assert.equal(state.counts().delivered, 1)
  assert.equal(state.counts().unconfirmed, 0)
  const detail = await callTool('status', { target: 'om_second', route: 'default' }, options)
  assert.match(detail.content[0].text, /已核实送达.*去重日志时间/)
  assert.doesNotMatch(detail.content[0].text, /om_second/)
})

test('existing failed replays retain their historical deadline across schema upgrade', (t) => {
  const root = temp(t)
  const db = new DatabaseSync(join(root, 'state.sqlite'))
  const now = Date.now()
  try {
    db.exec(`CREATE TABLE verification_batches (id INTEGER PRIMARY KEY, route TEXT, automation_id TEXT,
      payload TEXT, coverage_from_ms INTEGER, next_check_ms INTEGER, status TEXT, resent INTEGER);
      CREATE TABLE messages (message_id TEXT, route TEXT, status TEXT, payload TEXT, update_key TEXT,
        queued_at_ms INTEGER, verification_id INTEGER, PRIMARY KEY(message_id,route));`)
    for (const [id, failedAt] of [[1, now - 15 * 60_000], [2, now - 90 * 60_000]]) {
      db.prepare("INSERT INTO verification_batches VALUES (?,'default','fixture','{}',?,?,'failed',1)").run(id, failedAt, failedAt)
      db.prepare("INSERT INTO messages VALUES (?,'default','unconfirmed','{}',NULL,?,?)").run(`om_fixture${id}`, failedAt, id)
    }
  } finally { db.close() }
  const state = openState(root, true)
  try {
    assert.deepEqual(state.lateBatches('default', 'fixture', now).map(row => row.id), [1])
    assert.equal(state.resolveFailure('default', 'om_fixture2', 'closed', 'fixture', '人工确认', now), true)
    assert.equal(state.verificationCounts('default', now).resendFailed, 1)
  } finally { state.close() }
})

test('message and context reads issue only user GET requests and retain bodies', async () => {
  const calls = []
  const lark = createLark({ signal, profile: 'fixture', invoke: async (_, args) => {
    calls.push(args)
    return { code: 0, stdout: Buffer.from(JSON.stringify({ ok: true, identity: 'user', data: { items: [{ body: 'fixture' }] } })) }
  } })
  assert.deepEqual(await lark.readMessages(['om_fixture']), [{ body: 'fixture' }])
  await lark.readContext('oc_fixture')
  await lark.readContext('omt_fixture')
  assert.ok(calls.every((args) => args[2] === 'api' && args[3] === 'GET' && args[6] === 'user'))
  assert.deepEqual(calls.slice(1).map((args) => JSON.parse(args[8]).container_id_type), ['chat', 'thread'])
})

function candidate(root, version, broken = false) {
  const source = join(root, 'candidate-' + version)
  mkdirSync(source)
  const packed = runNpm(['pack', '--json', '--dry-run'], packageRoot)
  for (const { path } of JSON.parse(packed)[0].files) cpSync(join(packageRoot, path), join(source, path))
  writeFileSync(join(source, 'package.json'), JSON.stringify({ ...manifest, version }))
  if (broken) writeFileSync(join(source, 'server.mjs'), 'throw new Error(\"fixture\")')
  const [tarball] = JSON.parse(runNpm(['pack', '--json', '--pack-destination', root], source))
  renameSync(join(root, tarball.filename), join(root, `${version}.tgz`))
}
function runNpm(args, cwd) {
  const npm = process.env.npm_execpath
  assert.ok(npm, 'Run via npm test')
  const result = spawnSync(process.execPath, [npm, ...args, '--offline', '--ignore-scripts', '--logs-max=0'], {
    cwd, encoding: 'utf8', timeout: 30_000, windowsHide: true
  })
  assert.equal(result.status, 0, 'offline npm pack')
  return result.stdout
}

test('offline releases activate, defer during delivery, and preserve data and rollback alarms', async (t) => {
  const root = temp(t)
  const settings = { enabled: true, channel: 'beta', registry: root }
  const gate = deliveryGate()
  const target = '0.2.0-beta.1'
  const tags = join(root, 'dist-tags.json')
  candidate(root, target)
  writeFileSync(tags, JSON.stringify({ beta: target, latest: '0.1.0' }))
  const state = openState(join(root, '.bridge'), true)
  state.set('cursor', 42)
  state.close()
  const check = () => checkForUpdate({ root, settings, gate, signal })
  await t.test('defers without caching the check when a delivery is in flight', async () => {
    await gate.deliver(async () => assert.equal(await check(), false))
    assert.deepEqual(updateRecord(root), {})
  })
  await t.test('successful update selects candidate and starts its MCP version', async () => {
    assert.equal(await check(), true)
    const record = updateRecord(root)
    assert.equal(record.last.to, target)
    assert.ok(existsSync(join(releaseRoot(root, record.active), 'server.mjs')))
    const response = probeMcp(root)
    assert.equal(response.result.serverInfo.version, target)
    assert.equal(response.result.serverInfo.name, 'message-hub')
    assert.equal(updateRecord(root).alarm, null)
  })
  await t.test('failed self-check keeps previous release usable and reports reason until acknowledged', async () => {
    const bad = '0.3.0'
    const previous = updateRecord(root).active
    candidate(root, bad, true)
    writeFileSync(tags, JSON.stringify({ latest: bad, beta: '0.4.0-beta.1' }))
    // Exercise the updater from the actual running release, not the original bootstrap.
    const { pathToFileURL } = await import('node:url')
    const activeUpdater = await import(pathToFileURL(join(releaseRoot(root, previous), 'updates.mjs')))
    const opts = { root, settings: { ...settings, channel: 'latest' }, gate, signal }
    assert.equal(await activeUpdater.checkForUpdate(opts), false)
    assert.equal(updateRecord(root).active, previous)
    assert.equal(probeMcp(root).result.serverInfo.version, target)
    assert.match(resultSummary(updateRecord(root)), /自检失败，已退回 0\.2\.0-beta\.1/)
    assert.equal(await activeUpdater.checkForUpdate(opts), false)
    const options = fixture(root)
    const report = () => callTool('doctor', {}, options).then((r) => JSON.parse(r.content[0].text).checks.find((c) => c.id === 'update_result'))
    assert.equal((await report()).ok, false)
    await callTool('ack-update', {}, options)
    assert.equal((await report()).ok, true)
    const saved = openState(join(root, '.bridge'))
    try { assert.equal(saved.get('cursor'), 42) } finally { saved.close() }
  })
})

test('beta updates from a stale prerelease tag to the stable release', async (t) => {
  const root = temp(t)
  const version = '0.2.0'
  candidate(root, version)
  writeFileSync(join(root, 'dist-tags.json'), JSON.stringify({ next: '99.0.0-alpha.1', beta: '0.2.0-beta.9', latest: version }))
  const settings = { enabled: true, channel: 'beta', registry: root }
  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal }), true)
  assert.equal(updateRecord(root).last.to, version)
})

test('beta accepts a registry with only the latest tag', async (t) => {
  const root = temp(t)
  const version = '0.2.0'
  const server = createServer((request, response) => {
    if (request.url === '/-/package/@wuuli%2fmessage-hub/dist-tags') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ next: '99.0.0-alpha.1', latest: version }))
    } else {
      response.writeHead(404).end()
    }
  })
  t.after(() => { server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const settings = { enabled: true, channel: 'beta', registry: `http://127.0.0.1:${server.address().port}` }
  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal }), false)
  assert.deepEqual(updateRecord(root).last, { from: manifest.version, to: version, result: 'failed', reason: 'install' })
})

function probeMcp(root) {
  const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }
  const result = spawnSync(process.execPath, [join(packageRoot, 'mcp.mjs')], { env: { ...process.env, MESSAGE_HUB_HOME: root },
    input: JSON.stringify(request) + '\n', timeout: 10_000, encoding: 'utf8' })
  assert.equal(result.status, 0)
  return JSON.parse(result.stdout)
}

test('Message Hub prefers its own home and variable, and keeps legacy ones working', (t) => {
  const root = temp(t)
  const keys = ['MESSAGE_HUB_HOME', 'IM_HUB_HOME', 'FEISHU_BRIDGE_HOME', process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_DATA_HOME']
  const original = keys.map((key) => process.env[key])
  try {
    for (const key of keys.slice(0, 3)) delete process.env[key]
    process.env[keys[3]] = root
    assert.equal(dataRoot(), join(root, 'message-hub'))
    mkdirSync(join(root, 'im-hub'))
    assert.equal(dataRoot(), join(root, 'im-hub'), 'an existing legacy home stays in use')
    mkdirSync(join(root, 'message-hub'))
    assert.equal(dataRoot(), join(root, 'message-hub'))
    process.env.FEISHU_BRIDGE_HOME = join(root, 'oldest')
    assert.equal(dataRoot(), join(root, 'oldest'))
    process.env.IM_HUB_HOME = join(root, 'legacy')
    assert.equal(dataRoot(), join(root, 'legacy'))
    process.env.MESSAGE_HUB_HOME = join(root, 'current')
    assert.equal(dataRoot(), join(root, 'current'))
    process.env.MESSAGE_HUB_HOME = 'relative'
    assert.throws(() => dataRoot(), /绝对路径/)
  } finally {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key]
      else process.env[key] = original[index]
    })
  }
})

test('an instance configured only with IM_HUB_HOME keeps using its data', (t) => {
  const root = temp(t)
  const state = openState(join(root, '.bridge'), true)
  try { state.set('cursor', 7) } finally { state.close() }
  const check = () => {
    const env = { ...process.env, IM_HUB_HOME: root }
    delete env.MESSAGE_HUB_HOME
    delete env.FEISHU_BRIDGE_HOME
    return spawnSync(process.execPath, [join(packageRoot, 'self-check.mjs')], { env, encoding: 'utf8', timeout: 15_000 })
  }
  writeFileSync(join(root, 'config.local.json'), '{')
  assert.equal(check().status, 1, 'the legacy variable must select this data directory')
  writeFileSync(join(root, 'config.local.json'), '{}')
  const result = check()
  assert.equal(result.status, 0)
  assert.equal(JSON.parse(result.stdout).version, manifest.version)
  const saved = openState(join(root, '.bridge'))
  try { assert.equal(saved.get('cursor'), 7) } finally { saved.close() }
})

test('launcher still loads a release slot installed under the legacy package name', (t) => {
  const root = temp(t)
  const slot = '00000000-0000-4000-8000-0000000000aa'
  const legacy = join(root, 'releases', slot, 'node_modules', '@wuuli', 'im-hub')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'server.mjs'), 'export async function serve() { console.log("legacy-slot") }\n')
  writeFileSync(join(root, 'installation.json'), JSON.stringify({ active: slot }))
  assert.equal(releaseRoot(root, slot), legacy)
  const env = { ...process.env, MESSAGE_HUB_HOME: root }
  const result = spawnSync(process.execPath, [join(packageRoot, 'mcp.mjs')], { env, encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), 'legacy-slot')
  const current = join(root, 'releases', slot, 'node_modules', ...manifest.name.split('/'))
  mkdirSync(current, { recursive: true })
  assert.equal(releaseRoot(root, slot), current, 'a slot holding the current package uses it')
})

test('migration moves config and SQLite with lock, conflict and repeat protection', (t) => {
  const src = temp(t)
  const dest = temp(t)
  const config = join(src, 'config.local.json')
  writeFileSync(config, '{}')
  const state = openState(join(src, '.bridge'), true)
  const move = (a, b) => spawnSync(process.execPath, [join(packageRoot, 'scripts/migrate.mjs'), a, b], { timeout: 10_000 }).status
  assert.equal(move(src, dest), 1)
  state.set('cursor', 42)
  state.close()
  writeFileSync(join(dest, 'config.local.json'), '{}')
  assert.equal(move(src, dest), 1)
  rmSync(join(dest, 'config.local.json'))
  assert.equal(move(src, dest), 0)
  assert.equal(move(src, dest), 0)
  assert.equal(existsSync(config), false)
  assert.equal(move(dest, src), 0)
  assert.equal(readFileSync(config, 'utf8'), '{}')
  const saved = openState(join(src, '.bridge'))
  try { assert.equal(saved.get('cursor'), 42) } finally { saved.close() }
})

test('daemon reloads the active release and polls again using the same data', { timeout: 35_000 }, async (t) => {
  const root = temp(t)
  const target = '0.2.0'
  candidate(root, target)
  writeFileSync(join(root, 'dist-tags.json'), JSON.stringify({ latest: target }))
  const entry = join(root, 'fixture.cjs')
  writeFileSync(entry, `
    const auth = { identities: { user: { status: 'ready', available: true, openId: 'ou_fixture', tokenStatus: 'valid' } } }
    const page = { ok: true, identity: 'user', data: { items: [], has_more: false } }
    console.log(JSON.stringify(process.argv.includes('auth') ? auth : page))
  `)
  const settings = { enabled: true, registry: root }
  const webhookUrl = ['https:', '', 'hooks.orca.dev', 'hooks', 'wh_fixture', 'redacted'].join('/')
  writeFileSync(join(root, 'config.local.json'), JSON.stringify({ webhookUrl, larkCliEntry: entry, intervalSeconds: 5, update: settings }))
  const env = { ...process.env, MESSAGE_HUB_HOME: root }
  delete env.ORCA_WEBHOOK_URL
  const child = spawn(process.execPath, [join(packageRoot, 'daemon.mjs'), '--scheduled'], { env, stdio: 'ignore', windowsHide: true })
  const closed = once(child, 'close')
  try {
    const deadline = Date.now() + 20_000
    let restarted = false
    while (Date.now() < deadline && child.exitCode === null) {
      const record = updateRecord(root)
      if (record.active) {
        const state = openState(join(root, '.bridge'))
        try { restarted = Date.parse(state?.get('lastRoundAt')) > record.checkedAt } finally { state?.close() }
      }
      if (restarted) break
      await sleep(150)
    }
    assert.ok(restarted, 'active release must finish another polling round')
  } finally {
    child.kill()
    await closed
  }
})
