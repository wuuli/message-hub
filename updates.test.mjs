import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createChecker } from './bridge.mjs'
import { manifest, packageRoot, updateRecord } from './installation.mjs'
import { openState } from './state.mjs'
import { checkForUpdate, deliveryGate } from './updates.mjs'

const signal = new AbortController().signal
const target = '9.0.0-alpha.1'

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'updates-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function runNpm(args, cwd, env = process.env) {
  const npm = process.env.npm_execpath
  assert.ok(npm, 'Run via npm test')
  const result = spawnSync(process.execPath, [npm, ...args, '--ignore-scripts', '--logs-max=0'], {
    cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

function packCandidate(root) {
  const source = join(root, 'candidate')
  mkdirSync(source)
  const packed = runNpm(['pack', '--json', '--dry-run', '--offline'], packageRoot)
  for (const { path } of JSON.parse(packed)[0].files) cpSync(join(packageRoot, path), join(source, path))
  writeFileSync(join(source, 'package.json'), JSON.stringify({ ...manifest, version: target }))
  const [tarball] = JSON.parse(runNpm(['pack', '--json', '--offline', '--pack-destination', root], source))
  const file = join(root, `${target}.tgz`)
  renameSync(join(root, tarball.filename), file)
  return file
}

// Serves the package the way the public registry does: the packument may be cached for five minutes.
async function registry(t, tarball) {
  const published = { [manifest.version]: {} }
  let tags = { latest: manifest.version, next: manifest.version }
  const server = createServer((request, response) => {
    const base = `http://127.0.0.1:${server.address().port}`
    const url = decodeURIComponent(request.url)
    if (url === `/-/package/${manifest.name}/dist-tags`) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(tags))
    } else if (url === `/${manifest.name}`) {
      const versions = Object.fromEntries(Object.entries(published).map(([version, dist]) =>
        [version, { name: manifest.name, version, dist: { tarball: `${base}/tarballs/${version}.tgz`, ...dist } }]))
      response.setHeader('Content-Type', 'application/json')
      response.setHeader('Cache-Control', 'public, max-age=300')
      response.end(JSON.stringify({ name: manifest.name, 'dist-tags': tags, versions }))
    } else if (url === `/tarballs/${target}.tgz` && published[target]) {
      response.end(readFileSync(tarball))
    } else {
      response.writeHead(404).end()
    }
  })
  t.after(() => { server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    publish() {
      published[target] = { integrity: `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}` }
      tags = { latest: manifest.version, next: target }
    }
  }
}

function useCache(t, cache) {
  const previous = process.env.npm_config_cache
  process.env.npm_config_cache = cache
  t.after(() => {
    if (previous === undefined) delete process.env.npm_config_cache
    else process.env.npm_config_cache = previous
  })
}

test('an update right after publishing ignores package metadata cached before the release', async (t) => {
  const root = temp(t)
  const server = await registry(t, packCandidate(root))
  useCache(t, join(root, 'npm-cache'))
  // Async, so the registry in this process can answer.
  const { stdout } = await promisify(execFile)(process.execPath, [process.env.npm_execpath, 'view', manifest.name, 'versions',
    '--json', '--registry', server.url, '--logs-max=0'], { cwd: root, timeout: 30_000, windowsHide: true })
  assert.deepEqual(JSON.parse(stdout), [manifest.version])
  server.publish()
  const logs = []
  const settings = { enabled: true, channel: 'next', registry: server.url }
  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal, log: (line) => logs.push(line) }), true)
  assert.deepEqual(updateRecord(root).last, { from: manifest.version, to: target, result: 'ok' })
  assert.deepEqual(logs, [`更新已安装：${manifest.version} → ${target}，即将切换。`])
})

test('a successful current check clears an obsolete failed update record', async (t) => {
  const root = temp(t)
  const registryRoot = join(root, 'registry')
  mkdirSync(registryRoot)
  writeFileSync(join(registryRoot, 'dist-tags.json'), JSON.stringify({ latest: manifest.version, next: manifest.version }))
  writeFileSync(join(root, 'installation.json'), JSON.stringify({
    channel: 'beta', checkedAt: 0,
    last: { result: 'failed', reason: 'registry', from: '0.1.2-beta.0' }
  }))

  assert.equal(await checkForUpdate({ root, settings: { enabled: true, channel: 'next', registry: registryRoot },
    gate: deliveryGate(), signal }), false)
  assert.deepEqual(updateRecord(root).last, { from: manifest.version, to: manifest.version, result: 'ok' })
  assert.equal(updateRecord(root).alarm, null)
})

test('a current update failure remains until a later successful check', async (t) => {
  const root = temp(t)
  const registryRoot = join(root, 'registry')
  mkdirSync(registryRoot)
  const settings = { enabled: true, channel: 'next', registry: registryRoot }

  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal }), false)
  assert.equal(updateRecord(root).last.result, 'failed')
  assert.equal(updateRecord(root).last.reason, 'registry')

  writeFileSync(join(registryRoot, 'dist-tags.json'), JSON.stringify({ latest: manifest.version, next: manifest.version }))
  const record = updateRecord(root)
  writeFileSync(join(root, 'installation.json'), JSON.stringify({ ...record, checkedAt: 0 }))
  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal }), false)
  assert.deepEqual(updateRecord(root).last, { from: manifest.version, to: manifest.version, result: 'ok' })
})

test('a failed install logs npm\'s error without registry addresses', async (t) => {
  const root = temp(t)
  const server = createServer((request, response) => {
    if (decodeURIComponent(request.url) === `/-/package/${manifest.name}/dist-tags`) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ next: target }))
    } else {
      response.writeHead(404).end()
    }
  })
  t.after(() => { server.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  useCache(t, join(root, 'npm-cache'))
  const logs = []
  const settings = { enabled: true, channel: 'next', registry: `http://127.0.0.1:${server.address().port}` }
  assert.equal(await checkForUpdate({ root, settings, gate: deliveryGate(), signal, log: (line) => logs.push(line) }), false)
  assert.equal(updateRecord(root).last.reason, 'install')
  assert.equal(logs.length, 1)
  assert.match(logs[0], new RegExp(`^更新失败（安装包或版本校验失败，${manifest.version} → ${target}）：.*E404`))
  assert.doesNotMatch(logs[0], /127\.0\.0\.1|http:/)
})

test('a checker over a source without close can be closed when the daemon reloads', (t) => {
  const state = openState(join(temp(t), '.bridge'), true)
  try {
    const checker = createChecker({ state, source: {}, routes: [], signal, log: () => {} })
    assert.doesNotThrow(() => checker.close())
  } finally { state.close() }
})
