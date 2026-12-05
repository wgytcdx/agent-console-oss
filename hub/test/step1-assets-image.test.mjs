import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {execFileSync, spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger, agents} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Sweep, collectQuotaHints} from '../src/sweep.mjs'
import {health} from '../src/health.mjs'
import {
  EXTERNAL_ASSET_SEEDS,
  collectExternalAssetHints,
  compensateExternalAsset,
  getExternalAsset,
  listAssetCompensations,
  listExternalAssets,
  probeCloudbaseBridge,
  resolveCloudbaseConfig,
  updateExternalAsset
} from '../src/external-assets.mjs'
import {createAssetTestLedger,EXTERNAL_ASSET_TEST_SEEDS} from './fixtures/external-assets.mjs'
import {
  cloudbaseImageRun,
  createPinnedLookup,
  detectImageFormat,
  downloadTrustedImage,
  isPrivateOrReservedIp,
  isValidPngBuffer,
  resolveTrustedImageTarget,
  validateTrustedImageUrl
} from '../src/adapters/cloudbase-image.mjs'

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) {
    c ^= b
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}

// Real, decodable 1x1 PNG, JPEG, and WebP fixtures
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 64, 32]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const JPG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z',
  'base64'
)

const WEBP_BYTES = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')

function makeTempRoot(t, prefix = 'hub-step1-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  for (const dir of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(root, dir), {recursive: true})
  }
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  return root
}

async function freePort() {
  const s = net.createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const {port} = s.address()
  await new Promise(resolve => s.close(resolve))
  return port
}

function createMockPinnedRequest(handler, records = []) {
  return function mockRequest(reqOptions) {
    const req = new EventEmitter()
    let destroyed = false
    req.destroy = err => {
      if (destroyed) return req
      destroyed = true
      if (err) queueMicrotask(() => req.emit('error', err))
      return req
    }
    req.end = () => {
      queueMicrotask(async () => {
        if (destroyed) return
        try {
          const resolved = await new Promise((resolve, reject) => {
            reqOptions.lookup(reqOptions.hostname, {all: false}, (err, address, family) => {
              if (err) reject(err)
              else resolve({address, family})
            })
          })
          const fullUrl = `${reqOptions.protocol}//${reqOptions.headers?.Host || reqOptions.hostname}${reqOptions.path}`
          const rec = {
            url: fullUrl,
            protocol: reqOptions.protocol,
            hostname: reqOptions.hostname,
            port: reqOptions.port,
            servername: reqOptions.servername || null,
            pinnedAddress: resolved.address,
            family: resolved.family,
            headers: reqOptions.headers || {}
          }
          records.push(rec)
          const spec = await handler(rec, reqOptions)
          if (destroyed) return
          const res = new PassThrough()
          res.statusCode = spec.status ?? 200
          res.headers = spec.headers || {}
          res.complete = false
          const origDestroy = res.destroy.bind(res)
          res.destroy = err => {
            destroyed = true
            return origDestroy(err)
          }
          req.emit('response', res)
          if (destroyed) return
          if (typeof spec.stream === 'function') {
            await spec.stream(res, () => destroyed)
            if (!destroyed) {
              res.complete = true
              res.end()
            }
          } else {
            const body = spec.body == null
              ? Buffer.alloc(0)
              : (Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body))
            if (body.length) res.write(body)
            res.complete = true
            res.end()
          }
        } catch (err) {
          if (!destroyed) req.emit('error', err)
        }
      })
      return req
    }
    return req
  }
}

function generateTestCert(dir, cn, sanDnsList) {
  const safe = cn.replace(/[^a-z0-9.-]/gi, '_')
  const keyPath = path.join(dir, `${safe}.key`)
  const certPath = path.join(dir, `${safe}.crt`)
  const san = sanDnsList.map(d => `DNS:${d}`).join(',')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-days', '2',
    '-subj', `/CN=${cn}`,
    '-addext', `subjectAltName=${san}`
  ], {stdio: 'pipe'})
  return {
    key: fs.readFileSync(keyPath, 'utf8'),
    cert: fs.readFileSync(certPath, 'utf8')
  }
}

test('external_assets 15 条种子幂等初始化（含远端协同专属浏览器生图/生视频资产）、更新校验且零改动 quota_accounts 7 条既有种子', t => {
  const root = makeTempRoot(t)
  let l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  // Lock check: quota_accounts 7 original seeds untouched
  assert.deepEqual(
    l.quotas().map(a => a.id),
    ['codex-sub', 'remote-collab', 'whale', 'gemini', 'claude', 'dsh-magpie', 'codex-magpie']
  )
  assert.ok(agents.includes('cloudbase-image'))
  assert.equal(l.accounts['cloudbase-image'], null)

  const assets = listExternalAssets(l.db)
  assert.equal(assets.length, 14)
  assert.deepEqual(assets.map(a => a.id), EXTERNAL_ASSET_SEEDS.map(s => s.id))

  const flowBrowser = getExternalAsset(l.db, 'alice-flow-browser')
  assert.equal(flowBrowser.remaining, 24)
  assert.equal(flowBrowser.unit, '点')
  assert.equal(flowBrowser.provider, 'remote-collab')
  assert.match(flowBrowser.note, /浏览器测试资产/)

  const geminiBrowser = getExternalAsset(l.db, 'alice-gemini-browser')
  assert.equal(geminiBrowser.remaining, null)
  assert.equal(geminiBrowser.unit, '限流制')
  assert.equal(geminiBrowser.provider, 'remote-collab')
  assert.equal(geminiBrowser.note, '')

  // Strict guard: Flow & Gemini browser assets can ONLY be assigned to remote-collab (alice)!
  assert.throws(
    () => l.tx(() => l.create({
      title: '误派给 DSH 测试',
      description: '测试',
      assignee: 'whale',
      task_type: 'video',
      spec: {target_asset_id: 'alice-flow-browser', execution_mode: 'alice_browser'}
    })),
    {status: 400, code: 'alice_only_asset'}
  )
  const aliceVid = l.tx(() => l.create({
    title: '远端协同浏览器跑 Flow 生视频',
    description: '生成一段海浪日落镜头',
    assignee: 'alice',
    task_type: 'video',
    spec: {target_asset_id: 'alice-flow-browser', execution_mode: 'alice_browser'}
  }))
  assert.equal(aliceVid.assignee, 'alice')
  assert.equal(aliceVid.task_type, 'video')
  assert.throws(
    () => l.tx(() => l.assign(aliceVid.id, 'cloudbase-image')),
    {status: 400, code: 'alice_only_asset'}
  )

  const imgAsset = getExternalAsset(l.db, 'cloudbase-hy-image')
  assert.equal(imgAsset.total, 240)
  assert.equal(imgAsset.used, 12)
  assert.equal(imgAsset.remaining, 228)
  assert.equal(imgAsset.probe_key, 'cloudbase')

  // Update via delta_used & note
  const afterDelta = updateExternalAsset(l.db, 'cloudbase-hy-image', {delta_used: 4, note: '批次测试'})
  assert.equal(afterDelta.used, 16)
  assert.equal(afterDelta.remaining, 224)
  assert.equal(afterDelta.note, '批次测试')

  // Update via explicit remaining
  const afterRem = updateExternalAsset(l.db, 'deepseek-cash', {remaining: 10.2})
  assert.equal(afterRem.remaining, 10.2)
  assert.equal(afterRem.used, 7.8)

  const configured = updateExternalAsset(l.db, 'simular-box', {
    total: 5000,
    used: 42,
    expires_at: '2027-01-01T00:00:00Z'
  })
  assert.equal(configured.total, 5000)
  assert.equal(configured.used, 42)
  assert.equal(configured.remaining, 4958)
  assert.equal(configured.expires_at, '2027-01-01T00:00:00.000Z')

  // Validation errors
  assert.throws(() => updateExternalAsset(l.db, 'nonexistent-id', {delta_used: 1}), {status: 404, code: 'E_NOT_FOUND'})
  assert.throws(() => updateExternalAsset(l.db, 'cloudbase-hy-image', {used: -5}), {status: 400, code: 'E_RANGE'})

  // Reopen ledger: seeds are idempotent, previous updates preserved
  l.db.close()
  l = new Ledger(root)
  assert.equal(listExternalAssets(l.db).length, 14)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 16)
  assert.deepEqual(
    l.quotas().map(a => a.id),
    ['codex-sub', 'remote-collab', 'whale', 'gemini', 'claude', 'dsh-magpie', 'codex-magpie']
  )
})

test('全新 Hub 使用空值资产目录，支持登记、扣减并在重启后保留实例配置', {timeout: 15000}, async t => {
  const root = makeTempRoot(t, 'hub-step1-fresh-')
  const port = await freePort()
  const token = randomBytes(32).toString('hex')
  const readOnly = randomBytes(32).toString('hex')
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    token,
    port,
    tailscaleIp: '',
    phase2: {sweepEnabled: false}
  }), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({token: readOnly}), {mode: 0o600})

  const server = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {...process.env, HUB_HOME: root},
    stdio: 'ignore'
  })
  const closeServer = async () => {
    if (server.exitCode === null && !server.signalCode) {
      const closed = once(server, 'exit')
      server.kill('SIGTERM')
      await closed
    }
  }
  t.after(closeServer)

  const base = `http://127.0.0.1:${port}`
  const request = async (pathname, options = {}) => {
    const response = await fetch(base + pathname, {
      ...options,
      headers: {
        Authorization: `Bearer ${options.token || readOnly}`,
        ...(options.body !== undefined ? {'Content-Type': 'application/json'} : {})
      },
      ...(options.body !== undefined ? {body: JSON.stringify(options.body)} : {})
    })
    return {status: response.status, data: await response.json()}
  }
  for (let i = 0; i < 100; i++) {
    if ((await fetch(base + '/health').then(response => response.ok, () => false))) break
    await sleep(50)
  }

  const initial = await request('/api/assets')
  assert.equal(initial.status, 200)
  assert.equal(initial.data.assets.length, 14)
  assert.ok(initial.data.assets.every(asset =>
    asset.total === null && asset.remaining === null && asset.expires_at === null && asset.used === 0
  ))

  const registered = await request('/api/assets/register', {
    method: 'POST',
    token,
    body: {
      id: 'synthetic-open-source-asset',
      category: 'test',
      name: 'Synthetic test asset',
      provider: 'fixture',
      unit: 'runs',
      total: 5
    }
  })
  assert.equal(registered.status, 200)
  assert.equal(registered.data.asset.remaining, 5)

  const duplicate = await request('/api/assets/register', {
    method: 'POST',
    token,
    body: {
      id: 'synthetic-open-source-asset',
      category: 'test',
      name: 'Synthetic test asset',
      provider: 'fixture',
      unit: 'runs',
      total: 5
    }
  })
  assert.equal(duplicate.status, 409)

  const deducted = await request('/api/assets/update', {
    method: 'POST',
    token,
    body: {id: 'synthetic-open-source-asset', delta_used: 2}
  })
  assert.equal(deducted.status, 200)
  assert.equal(deducted.data.asset.used, 2)
  assert.equal(deducted.data.asset.remaining, 3)

  await closeServer()
  const reopened = new Ledger(root)
  try {
    assert.equal(getExternalAsset(reopened.db, 'synthetic-open-source-asset').used, 2)
    assert.equal(getExternalAsset(reopened.db, 'synthetic-open-source-asset').remaining, 3)
  } finally {
    reopened.db.close()
  }
})

test('probeCloudbaseBridge 在线同步 Token 池与离线安全降级，72h 临期提示并入 Sweep 巡检', async t => {
  const root = makeTempRoot(t)
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  // Online mock fetch
  const onlineFetch = async url => {
    if (url.endsWith('/health')) {
      return new Response(JSON.stringify({ok: true, env: 'prod-env-1', models: ['hy-image-v3.5-preview', 'hunyuan-t1']}), {status: 200})
    }
    if (url.endsWith('/usage.json')) {
      return new Response(JSON.stringify({total_tokens: 1234567}), {status: 200})
    }
    return new Response('not found', {status: 404})
  }
  const bridge = await probeCloudbaseBridge({fetchImpl: onlineFetch, port: 8788, db: l.db})
  assert.equal(bridge.online, true)
  assert.equal(bridge.env, 'prod-env-1')
  assert.deepEqual(bridge.models, ['hy-image-v3.5-preview', 'hunyuan-t1'])
  assert.equal(bridge.total_tokens, 1234567)

  const hunyuan = getExternalAsset(l.db, 'cloudbase-hunyuan')
  assert.equal(hunyuan.used, 1234567)
  assert.equal(hunyuan.remaining, 2000000 - 1234567)

  // Offline mock fetch
  const offline = await probeCloudbaseBridge({
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
    port: 8788,
    db: l.db
  })
  assert.deepEqual(offline, {online: false})

  // 7-day (1 week) expiring hints: includes bailian-qwen-mt-image (11-27) & qiniu-conatus (11-30), excludes >7d packs (12-17, 01-01)
  const assets = listExternalAssets(l.db)
  const at40h = new Date('2040-04-05T08:00:00.000Z') // 40h before 2040-04-07, 5d before 2040-04-10
  const hints40h = collectExternalAssetHints(assets, at40h)
  assert.equal(hints40h.length, 2)
  assert.equal(hints40h[0].kind, 'expiring_batch')
  assert.equal(hints40h[0].provider, 'bailian')
  assert.equal(hints40h[0].urgent, false)
  assert.equal(hints40h[1].provider, 'qiniu')
  assert.equal(hints40h.some(h => h.provider === 'zhipu'), false)

  const at12h = new Date('2040-04-06T12:00:00.000Z') // 12h before 2040-04-07T00:00:00.000Z
  const hints12h = collectExternalAssetHints(assets, at12h)
  assert.equal(hints12h.length, 2)
  assert.equal(hints12h[0].urgent, true)
  assert.equal(hints12h[1].urgent, false)

  // Pure function collectQuotaHints stays unchanged on old inputs
  assert.deepEqual(collectQuotaHints({rows: []}, {}, at12h), [])

  // Sweep merges external expiring hints without breaking existing behavior
  const notified = []
  const d = new Dispatcher(l, {}, () => {}, {
    root,
    source: {publicSnapshot: () => ({rows: []}), snapshot: () => ({rows: []}), usage: () => []},
    dshHealth: () => false
  })
  const sweep = new Sweep(l, d, {}, {
    clock: () => at12h,
    projectScanner: () => [],
    notifier: {sendChatText: async text => { notified.push(text) }}
  })
  sweep.poll()
  const latest = sweep.latest().sweep
  assert.ok(latest.quota_hints.some(h => h.provider === 'bailian' && h.urgent === true))
  assert.equal(notified.length, 1)
  assert.match(notified[0], /百炼 qwen-mt-image 体验包/)
})

test('health.mjs 并行探活新增 cloudbase 与 infinite_canvas TCP 组件', async t => {
  const cbSrv = net.createServer()
  const icSrv = net.createServer()
  cbSrv.listen(0, '127.0.0.1')
  icSrv.listen(0, '127.0.0.1')
  await Promise.all([once(cbSrv, 'listening'), once(icSrv, 'listening')])
  const cbPort = cbSrv.address().port
  const icPort = icSrv.address().port
  t.after(() => { cbSrv.close(); icSrv.close() })

  const h1 = await health(42861, ['cloudbase-image'], '', {cloudbasePort: cbPort, canvasPort: icPort})
  assert.equal(h1.components.cloudbase, true)
  assert.equal(h1.components.infinite_canvas, true)
  assert.equal(h1.agents['cloudbase-image'], '忙')

  await new Promise(resolve => icSrv.close(resolve))
  const h2 = await health(42861, [], '', {cloudbasePort: cbPort, canvasPort: icPort})
  assert.equal(h2.components.cloudbase, true)
  assert.equal(h2.components.infinite_canvas, false)
  assert.equal(h2.agents['cloudbase-image'], '空闲')
})

test('cloudbase-image 执行器支持参考图 base64、多格式统一转码 PNG 落盘、台账扣减与密钥零泄露', async t => {
  const root = makeTempRoot(t)
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  // Test .env config resolution
  const envFile = path.join(root, 'cb.env')
  fs.writeFileSync(envFile, 'CB_PORT=8899\nCB_LOCAL_KEY="cb-secret-key-999"\n', {mode: 0o600})
  const cfgFromEnv = resolveCloudbaseConfig({env: {}, envFile})
  assert.equal(cfgFromEnv.port, 8899)
  assert.equal(cfgFromEnv.localKey, 'cb-secret-key-999')

  // Create image task with spec
  const task = l.tx(() => l.create({
    title: '混元海报批生图',
    description: '赛博朋克风格科技展海报',
    assignee: 'cloudbase-image',
    task_type: 'image',
    spec: {count: 3, size: '1024x1024', reference_image: 'inputs/ref.png'}
  }))
  assert.equal(task.task_type, 'image')
  assert.deepEqual(task.spec, {count: 3, size: '1024x1024', reference_image: 'inputs/ref.png'})
  assert.equal('spec_json' in task, false)

  const ws = path.join(root, 'workspaces', task.id)
  fs.mkdirSync(path.join(ws, 'inputs'), {recursive: true})
  fs.writeFileSync(path.join(ws, 'inputs', 'ref.png'), PNG_BYTES)

  const secretKey = 'cb-top-secret-fixture-key-xyz'
  const seenRequests = []
  let callIndex = 0
  const mockFetch = async (url, opts) => {
    if (url.endsWith('/v1/images/generations')) {
      callIndex++
      seenRequests.push({url, headers: opts.headers, body: JSON.parse(opts.body)})
      if (callIndex === 1) {
        return new Response(JSON.stringify({data: [{b64_json: PNG_BYTES.toString('base64')}]}), {status: 200})
      }
      if (callIndex === 2) {
        return new Response(JSON.stringify({data: [{b64_json: JPG_BYTES.toString('base64')}]}), {status: 200})
      }
      return new Response(JSON.stringify({data: [{url: 'http://127.0.0.1:8788/mock/gen3.webp'}]}), {status: 200})
    }
    if (url === 'http://127.0.0.1:8788/mock/gen3.webp') {
      return new Response(WEBP_BYTES, {status: 200, headers: {'Content-Type': 'image/webp'}})
    }
    return new Response('not found', {status: 404})
  }

  const mockDownloadReq = createMockPinnedRequest(rec => {
    if (rec.url === 'http://127.0.0.1:8788/mock/gen3.webp') {
      return {status: 200, headers: {'content-type': 'image/webp'}, body: WEBP_BYTES}
    }
    return {status: 404, body: 'not found'}
  })

  let gatewayCalls = 0
  const d = new Dispatcher(l, {token: 'fixture-token'}, () => {}, {
    root,
    source: {usage: () => [], snapshot: () => ({providers: [], rows: []}), publicSnapshot: () => ({providers: [], rows: []})},
    gateway: {issue: async () => { gatewayCalls++; throw new Error('must not call gateway') }, revoke: async () => {}},
    visionCaller: async () => null,
    imageExecutor: args => cloudbaseImageRun({
      ...args,
      fetchImpl: mockFetch,
      downloadRequestImpl: mockDownloadReq,
      config: {port: 8788, localKey: secretKey}
    })
  })

  d.start(task.id)
  await d.jobs.get(task.id).done

  assert.equal(gatewayCalls, 0, 'cloudbase-image 不得走 Magpie 网关临时 Key')
  assert.equal(seenRequests.length, 3)
  assert.equal(seenRequests[0].headers.Authorization, `Bearer ${secretKey}`)
  assert.equal(seenRequests[0].body.model, 'hy-image-v3.5-preview')
  assert.equal(seenRequests[0].body.size, '1024x1024')
  assert.equal(seenRequests[0].body.image, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)

  const doneTask = l.task(task.id)
  assert.equal(doneTask.status, '待验收')
  // All PNG, JPEG, and WebP outputs are uniformly transcoded to outputs/gen-*.png ONLY
  const outputFiles = doneTask.artifacts.filter(f => f.startsWith('outputs/'))
  assert.deepEqual(outputFiles, ['outputs/gen-01.png', 'outputs/gen-02.png', 'outputs/gen-03.png'])
  for (const rel of outputFiles) {
    const buf = fs.readFileSync(path.join(ws, rel))
    assert.equal(detectImageFormat(buf), 'png', `${rel} 必须具备 PNG 文件签名`)
    assert.equal(isValidPngBuffer(buf), true, `${rel} 必须通过 PNG 完整结构校验`)
  }
  assert.ok(doneTask.artifacts.includes('inputs/ref.png'))
  assert.ok(doneTask.artifacts.includes('REPLY.md'))

  // Check asset ledger incremented by 3
  const hyImg = getExternalAsset(l.db, 'cloudbase-hy-image')
  assert.equal(hyImg.used, 15)
  assert.equal(hyImg.remaining, 225)

  // Check secret never appears in logs or REPLY.md
  const logText = fs.readFileSync(path.join(root, 'logs', task.id + '.log'), 'utf8')
  const replyText = fs.readFileSync(path.join(ws, 'REPLY.md'), 'utf8')
  assert.equal(logText.includes(secretKey), false)
  assert.equal(replyText.includes(secretKey), false)

  // Missing key returns E_NO_KEY without leaking secrets
  const noKeyRes = await cloudbaseImageRun({
    task,
    workspace: ws,
    config: {port: 8788, localKey: ''}
  })
  assert.equal(noKeyRes.error, true)
  assert.equal(noKeyRes.code, 'E_NO_KEY')

  // Upstream echoing secret gets redacted
  const leakRes = await cloudbaseImageRun({
    task: {...task, spec: {count: 1}},
    workspace: ws,
    config: {port: 8788, localKey: secretKey},
    fetchImpl: async () => new Response(`invalid auth Bearer ${secretKey}`, {status: 401})
  })
  assert.equal(leakRes.error, true)
  assert.equal(leakRes.detail.includes(secretKey), false)
  assert.equal(fs.readFileSync(path.join(ws, 'REPLY.md'), 'utf8').includes(secretKey), false)
})

test('回归测试1：统一转码与文件签名校验——非图片与伪造文件头不落盘、不记成功、不扣减台账', async t => {
  const root = makeTempRoot(t, 'hub-step1-reg1-')
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  // 1) All returned payloads are non-image / fake-PNG / HTML / bad MIME
  const badTask = l.tx(() => l.create({
    title: '非图片响应回归校验',
    description: '验证非图片响应不会落盘也不会扣减台账',
    assignee: 'cloudbase-image',
    task_type: 'image',
    spec: {count: 4}
  }))

  const fakePngHeader = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDRcorrupted-non-image-payload')
  ])
  const htmlBytes = Buffer.from('<html><body>502 Bad Gateway</body></html>', 'utf8')
  let callNo = 0
  const badFetch = async url => {
    if (url.endsWith('/v1/images/generations')) {
      callNo++
      if (callNo === 1) {
        return new Response(JSON.stringify({data: [{b64_json: htmlBytes.toString('base64')}]}), {status: 200})
      }
      if (callNo === 2) {
        return new Response(JSON.stringify({data: [{b64_json: `data:text/plain;base64,${htmlBytes.toString('base64')}`}]}), {status: 200})
      }
      if (callNo === 3) {
        return new Response(JSON.stringify({data: [{b64_json: fakePngHeader.toString('base64')}]}), {status: 200})
      }
      return new Response(JSON.stringify({data: [{url: 'http://127.0.0.1:8788/mock/html-disguised.png'}]}), {status: 200})
    }
    if (url === 'http://127.0.0.1:8788/mock/html-disguised.png') {
      return new Response(htmlBytes, {status: 200, headers: {'Content-Type': 'application/octet-stream'}})
    }
    return new Response('not found', {status: 404})
  }

  const badDownloadReq = createMockPinnedRequest(rec => {
    if (rec.url === 'http://127.0.0.1:8788/mock/html-disguised.png') {
      return {status: 200, headers: {'content-type': 'application/octet-stream'}, body: htmlBytes}
    }
    return {status: 404, body: 'not found'}
  })

  const dBad = new Dispatcher(l, {token: 'fixture-token'}, () => {}, {
    root,
    source: {usage: () => [], snapshot: () => ({providers: [], rows: []}), publicSnapshot: () => ({providers: [], rows: []})},
    imageExecutor: args => cloudbaseImageRun({
      ...args,
      fetchImpl: badFetch,
      downloadRequestImpl: badDownloadReq,
      config: {port: 8788, localKey: 'cb-key-reg1'}
    })
  })
  dBad.start(badTask.id)
  await dBad.jobs.get(badTask.id).done

  const afterBad = l.task(badTask.id)
  assert.equal(afterBad.status, '已分派', '全部为非图片时不得进入待验收')
  const badRun = l.db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY reserved_at DESC LIMIT 1').get(badTask.id)
  assert.equal(badRun.outcome, 'failed')
  const badOutDir = path.join(root, 'workspaces', badTask.id, 'outputs')
  assert.deepEqual(fs.existsSync(badOutDir) ? fs.readdirSync(badOutDir) : [], [], '非图片不得写入 outputs/')
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 12, '非图片不得扣减台账')
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').remaining, 228)

  // 2) Mixed batch: 1 HTML + 1 valid JPEG -> only 1 PNG written and ledger incremented by 1
  const mixTask = l.tx(() => l.create({
    title: '混合有效与无效图片批次',
    description: '1 张无效 HTML + 1 张有效 JPEG 仅写 1 张 PNG 并扣减 1',
    assignee: 'cloudbase-image',
    task_type: 'image',
    spec: {count: 2}
  }))
  let mixCall = 0
  const mixFetch = async url => {
    if (url.endsWith('/v1/images/generations')) {
      mixCall++
      if (mixCall === 1) {
        return new Response(JSON.stringify({data: [{url: 'http://127.0.0.1:8788/mock/error.html'}]}), {status: 200})
      }
      return new Response(JSON.stringify({data: [{b64_json: JPG_BYTES.toString('base64')}]}), {status: 200})
    }
    if (url === 'http://127.0.0.1:8788/mock/error.html') {
      return new Response('<html>err</html>', {status: 200, headers: {'Content-Type': 'text/html'}})
    }
    return new Response('not found', {status: 404})
  }
  const mixDownloadReq = createMockPinnedRequest(rec => {
    if (rec.url === 'http://127.0.0.1:8788/mock/error.html') {
      return {status: 200, headers: {'content-type': 'text/html'}, body: '<html>err</html>'}
    }
    return {status: 404, body: 'not found'}
  })
  const dMix = new Dispatcher(l, {token: 'fixture-token'}, () => {}, {
    root,
    source: {usage: () => [], snapshot: () => ({providers: [], rows: []}), publicSnapshot: () => ({providers: [], rows: []})},
    imageExecutor: args => cloudbaseImageRun({
      ...args,
      fetchImpl: mixFetch,
      downloadRequestImpl: mixDownloadReq,
      config: {port: 8788, localKey: 'cb-key-reg1'}
    })
  })
  dMix.start(mixTask.id)
  await dMix.jobs.get(mixTask.id).done

  const afterMix = l.task(mixTask.id)
  assert.equal(afterMix.status, '待验收')
  const mixOutFiles = afterMix.artifacts.filter(f => f.startsWith('outputs/'))
  assert.deepEqual(mixOutFiles, ['outputs/gen-01.png'])
  assert.equal(isValidPngBuffer(fs.readFileSync(path.join(root, 'workspaces', mixTask.id, 'outputs/gen-01.png'))), true)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 13, '仅按实际有效落盘数扣减 1 张')
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').remaining, 227)
})

test('回归测试2：台账扣减失败必须导致任务失败与显式告警，并支持幂等补偿与 DB 故障降级补偿', async t => {
  const root = makeTempRoot(t, 'hub-step1-reg2-')
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  const task = l.tx(() => l.create({
    title: '台账扣减失败告警与补偿回归',
    description: '模拟扣减异常并校验失败状态、告警事件及幂等补偿',
    assignee: 'cloudbase-image',
    task_type: 'image',
    spec: {count: 2}
  }))

  const okFetch = async url => {
    if (url.endsWith('/v1/images/generations')) {
      return new Response(JSON.stringify({data: [{b64_json: PNG_BYTES.toString('base64')}]}), {status: 200})
    }
    return new Response('not found', {status: 404})
  }

  let capturedResult = null
  const d = new Dispatcher(l, {token: 'fixture-token'}, () => {}, {
    root,
    source: {usage: () => [], snapshot: () => ({providers: [], rows: []}), publicSnapshot: () => ({providers: [], rows: []})},
    imageExecutor: async args => {
      const res = await cloudbaseImageRun({
        ...args,
        fetchImpl: okFetch,
        config: {port: 8788, localKey: 'cb-key-reg2'},
        updateAssetImpl: () => { throw new Error('SQLITE_BUSY: database table external_assets is locked') }
      })
      capturedResult = res
      return res
    }
  })

  d.start(task.id)
  await d.jobs.get(task.id).done

  assert.equal(capturedResult.ok, false)
  assert.equal(capturedResult.error, true)
  assert.equal(capturedResult.code, 'E_LEDGER_DEDUCT_FAILED')
  assert.equal(capturedResult.used, 0)
  assert.equal(capturedResult.unbilled_count, 2)
  assert.equal(capturedResult.billed, false)
  assert.ok(capturedResult.compensation?.id)

  // Task must fail (not 待验收), run outcome must be failed, explicit 台账告警 event recorded
  const failedTask = l.task(task.id)
  assert.equal(failedTask.status, '已分派', '台账扣减失败时不得标记为待验收')
  const failedRun = l.db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY reserved_at DESC LIMIT 1').get(task.id)
  assert.equal(failedRun.outcome, 'failed')
  const events = l.events(task.id)
  assert.ok(events.some(e => e.event === '台账告警' && e.detail.includes(capturedResult.compensation.id)))
  assert.ok(events.some(e => e.event === '执行中断' && e.detail.includes('台账扣减失败')))

  // REPLY.md and LEDGER_COMPENSATION.json record explicit alert & compensation instructions
  const ws = path.join(root, 'workspaces', task.id)
  const replyMd = fs.readFileSync(path.join(ws, 'REPLY.md'), 'utf8')
  assert.match(replyMd, /台账扣减告警与待补偿信息/)
  assert.ok(replyMd.includes(capturedResult.compensation.id))
  const compJson = JSON.parse(fs.readFileSync(path.join(ws, 'LEDGER_COMPENSATION.json'), 'utf8'))
  assert.equal(compJson.id, capturedResult.compensation.id)
  assert.equal(compJson.delta_used, 2)
  assert.equal(compJson.status, 'pending')

  // Ledger has not been deducted yet, pending compensation is listed in DB
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 12)
  const pendingBefore = listAssetCompensations(l.db, {status: 'pending'})
  assert.equal(pendingBefore.length, 1)
  assert.equal(pendingBefore[0].id, capturedResult.compensation.id)

  // Execute compensation -> deducts +2 atomically
  const compRes1 = compensateExternalAsset(l.db, capturedResult.compensation.id, {note: '运维核对补偿'})
  assert.equal(compRes1.applied, true)
  assert.equal(compRes1.already_applied, false)
  assert.equal(compRes1.compensation.status, 'applied')
  assert.equal(compRes1.asset.used, 14)
  assert.equal(compRes1.asset.remaining, 226)
  assert.equal(listAssetCompensations(l.db, {status: 'pending'}).length, 0)

  // Re-running compensation is strictly idempotent (no double deduction)
  const compRes2 = compensateExternalAsset(l.db, capturedResult.compensation.id)
  assert.equal(compRes2.applied, false)
  assert.equal(compRes2.already_applied, true)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 14)

  // Total DB unavailability during run -> still writes LEDGER_COMPENSATION.json & supports recovery
  const wsFallback = path.join(root, 'workspaces', 'fallback-task-1')
  fs.mkdirSync(wsFallback, {recursive: true})
  const brokenDb = {
    exec: () => { throw new Error('SQLITE_READONLY') },
    prepare: () => { throw new Error('SQLITE_READONLY') }
  }
  const fbRes = await cloudbaseImageRun({
    task: {id: 'fallback-task-1', title: 'DB 不可用回归', description: '生成 1 张图', spec: {count: 1}},
    workspace: wsFallback,
    db: brokenDb,
    fetchImpl: okFetch,
    config: {port: 8788, localKey: 'cb-key-reg2'}
  })
  assert.equal(fbRes.ok, false)
  assert.equal(fbRes.code, 'E_LEDGER_DEDUCT_FAILED')
  const fbFile = JSON.parse(fs.readFileSync(path.join(wsFallback, 'LEDGER_COMPENSATION.json'), 'utf8'))
  assert.equal(fbFile.delta_used, 1)

  const recovered = compensateExternalAsset(l.db, fbFile)
  assert.equal(recovered.applied, true)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 15)
  const recoveredAgain = compensateExternalAsset(l.db, fbFile)
  assert.equal(recoveredAgain.already_applied, true)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 15)
})

test('回归测试3：下载仅允许可信来源、禁止/逐跳校验重定向、绝不回退裸 fetch 并严格限制字节数', async t => {
  const root = makeTempRoot(t, 'hub-step1-reg3-')
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())

  // Guard: downloadTrustedImage must NEVER call globalThis.fetch
  const origFetch = globalThis.fetch
  let globalFetchCalls = 0
  globalThis.fetch = async (...args) => {
    globalFetchCalls++
    throw new Error(`downloadTrustedImage 不得回退为裸 fetch: ${args[0]}`)
  }
  t.after(() => { globalThis.fetch = origFetch })

  // 1) Untrusted URLs rejected BEFORE any network call
  const untrustedUrls = [
    'http://169.254.169.254/latest/meta-data/iam',
    'http://127.0.0.1:42861/health',
    'http://localhost:3000/secret.png',
    'https://evil.example.com/img.png',
    'https://myqcloud.com.evil.com/img.png',
    'https://notmyqcloud.com/img.png',
    'https://demo.cos.ap-shanghai.myqcloud.com./img.png',
    'http://demo.cos.ap-shanghai.myqcloud.com/img.png',
    'https://demo.cos.ap-shanghai.myqcloud.com:8443/img.png',
    'https://user:pass@demo.cos.ap-shanghai.myqcloud.com/img.png',
    'https://[::1]/img.png',
    'https://101.32.100.10/img.png',
    'file:///etc/passwd'
  ]
  const touchedUrls = []
  const guardReq = createMockPinnedRequest(() => ({status: 200, headers: {'content-type': 'image/png'}, body: PNG_BYTES}), touchedUrls)
  for (const badUrl of untrustedUrls) {
    await assert.rejects(
      () => downloadTrustedImage(badUrl, {requestImpl: guardReq, port: 8788}),
      {code: 'E_UNTRUSTED_URL'},
      `必须拦截不可信来源: ${badUrl}`
    )
  }
  assert.deepEqual(touchedUrls, [], '不可信来源在发起请求前就必须被拦截')

  // Private/reserved IPv4 & IPv6 detection (including IPv4-mapped / NAT64 / 6to4 / ULA / CGNAT)
  for (const priv of [
    '127.0.0.1', '10.0.0.8', '169.254.169.254', '172.16.0.1', '192.168.1.1', '100.64.0.1',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254',
    '64:ff9b::10.0.0.1', '2002:7f00:0001::1', 'fc00::1', 'fe80::1', 'fe80::1%en0'
  ]) {
    assert.equal(isPrivateOrReservedIp(priv), true, `应识别受限地址: ${priv}`)
  }
  assert.equal(isPrivateOrReservedIp('101.32.100.10'), false)
  assert.equal(isPrivateOrReservedIp('2402:4e00:1013:e500::1'), false)

  // DNS resolving to private IP or mixed public+private records rejected even on allowlisted domain
  await assert.rejects(
    () => validateTrustedImageUrl('https://demo.cos.ap-shanghai.myqcloud.com/gen.png', {
      port: 8788,
      lookupImpl: async () => [{address: '10.0.0.8', family: 4}]
    }),
    {code: 'E_UNTRUSTED_URL'}
  )
  await assert.rejects(
    () => validateTrustedImageUrl('https://demo.cos.ap-shanghai.myqcloud.com/gen.png', {
      port: 8788,
      lookupImpl: async () => [{address: '101.32.100.10', family: 4}, {address: '169.254.169.254', family: 4}]
    }),
    {code: 'E_UNTRUSTED_URL'}
  )
  await assert.rejects(
    () => validateTrustedImageUrl('https://demo.cos.ap-shanghai.myqcloud.com/gen.png', {
      port: 8788,
      lookupImpl: async () => [{address: '::ffff:127.0.0.1', family: 6}]
    }),
    {code: 'E_UNTRUSTED_URL'}
  )

  // 2) Redirect to untrusted target rejected on hop check (target never requested)
  const redirectHits = []
  const redirectReq = createMockPinnedRequest(rec => {
    if (rec.url === 'http://127.0.0.1:8788/r-evil') {
      return {status: 302, headers: {location: 'http://169.254.169.254/latest'}}
    }
    if (rec.url === 'http://127.0.0.1:8788/r-hub') {
      return {status: 302, headers: {location: 'http://127.0.0.1:42861/tasks'}}
    }
    if (rec.url === 'http://127.0.0.1:8788/r-loop') {
      return {status: 302, headers: {location: 'http://127.0.0.1:8788/r-loop'}}
    }
    if (rec.url === 'http://127.0.0.1:8788/r-cos') {
      return {status: 302, headers: {location: 'https://demo-1250.cos.ap-shanghai.myqcloud.com/ok.jpg'}}
    }
    if (rec.url === 'https://demo-1250.cos.ap-shanghai.myqcloud.com/ok.jpg') {
      return {status: 200, headers: {'content-type': 'image/jpeg'}, body: JPG_BYTES}
    }
    return {status: 404, body: 'not found'}
  }, redirectHits)

  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/r-evil', {requestImpl: redirectReq, port: 8788}),
    {code: 'E_UNTRUSTED_URL'}
  )
  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/r-hub', {requestImpl: redirectReq, port: 8788}),
    {code: 'E_UNTRUSTED_URL'}
  )
  assert.equal(redirectHits.some(h => h.url.includes('169.254.169.254') || h.url.includes('42861')), false)

  // Redirect loop blocked
  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/r-loop', {requestImpl: redirectReq, port: 8788, maxRedirects: 2}),
    {code: 'E_REDIRECT_LIMIT'}
  )

  // maxRedirects: 0 strictly forbids all redirects
  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/r-cos', {requestImpl: redirectReq, port: 8788, maxRedirects: 0}),
    {code: 'E_REDIRECT_BLOCKED'}
  )

  // Trusted hop-by-hop redirect succeeds, pins IP & preserves SNI, and transcodes to PNG via cloudbaseImageRun
  const wsOk = path.join(root, 'workspaces', 'trusted-hop')
  fs.mkdirSync(wsOk, {recursive: true})
  const hopRun = await cloudbaseImageRun({
    task: {id: 'trusted-hop', title: '可信跳转', description: '生成 1 张图', spec: {count: 1}},
    workspace: wsOk,
    db: l.db,
    config: {port: 8788, localKey: 'cb-key-reg3'},
    lookupImpl: async () => [{address: '101.32.100.10', family: 4}],
    fetchImpl: async url => {
      if (url.endsWith('/v1/images/generations')) {
        return new Response(JSON.stringify({data: [{url: 'http://127.0.0.1:8788/r-cos'}]}), {status: 200})
      }
      return new Response('not found', {status: 404})
    },
    downloadRequestImpl: redirectReq
  })
  assert.equal(hopRun.ok, true)
  assert.deepEqual(hopRun.files, ['outputs/gen-01.png'])
  assert.equal(isValidPngBuffer(fs.readFileSync(path.join(wsOk, 'outputs/gen-01.png'))), true)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 13)
  const cosHit = redirectHits.find(h => h.hostname === 'demo-1250.cos.ap-shanghai.myqcloud.com')
  assert.ok(cosHit)
  assert.equal(cosHit.pinnedAddress, '101.32.100.10')
  assert.equal(cosHit.servername, 'demo-1250.cos.ap-shanghai.myqcloud.com')

  // 3) Byte size limits: Content-Length header, chunked stream without Content-Length, and oversized b64_json
  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/big-cl.png', {
      port: 8788,
      maxBytes: 1024,
      requestImpl: createMockPinnedRequest(() => ({
        status: 200,
        headers: {'content-type': 'image/png', 'content-length': '2048'},
        body: PNG_BYTES
      }))
    }),
    {code: 'E_IMAGE_TOO_LARGE'}
  )

  let chunksPushed = 0
  await assert.rejects(
    () => downloadTrustedImage('http://127.0.0.1:8788/big-stream.png', {
      port: 8788,
      maxBytes: 1024,
      requestImpl: createMockPinnedRequest(() => ({
        status: 200,
        headers: {'content-type': 'image/png'},
        stream: async (res, isDestroyed) => {
          for (let i = 0; i < 10; i++) {
            if (isDestroyed()) break
            chunksPushed++
            res.write(Buffer.alloc(600, 0xaa))
            await new Promise(resolve => setImmediate(resolve))
          }
        }
      }))
    }),
    {code: 'E_IMAGE_TOO_LARGE'}
  )
  assert.ok(chunksPushed <= 3, `超限流应立即中止而非读完整流 (chunksPushed=${chunksPushed})`)

  // Oversized b64_json in cloudbaseImageRun must not write files or deduct ledger
  const wsOver = path.join(root, 'workspaces', 'oversized-task')
  fs.mkdirSync(wsOver, {recursive: true})
  const overRes = await cloudbaseImageRun({
    task: {id: 'oversized-task', title: '超限拦截', description: '测试超限不扣减', spec: {count: 2}},
    workspace: wsOver,
    db: l.db,
    maxImageBytes: 256,
    config: {port: 8788, localKey: 'cb-key-reg3'},
    fetchImpl: async url => {
      if (url.endsWith('/v1/images/generations')) {
        return new Response(JSON.stringify({data: [{b64_json: JPG_BYTES.toString('base64')}]}), {status: 200})
      }
      return new Response('not found', {status: 404})
    }
  })
  assert.equal(overRes.ok, false)
  assert.equal(overRes.files.length, 0)
  assert.equal(getExternalAsset(l.db, 'cloudbase-hy-image').used, 13, '超限被拦截不得扣减台账')
  assert.equal(globalFetchCalls, 0, 'downloadTrustedImage 全程不得调用全局 fetch')
})

test('回归测试4：DNS 重绑定防护、IP 绑定真实 TLS SNI/证书校验、重定向到内网地址拦截与逐跳重绑定', {timeout: 20000}, async t => {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-step1-tls-'))
  t.after(() => fs.rmSync(certDir, {recursive: true, force: true}))

  // 1) Guard: poison globalThis.fetch to prove pinned http/https.request never falls back to bare fetch
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('FORBIDDEN_BARE_FETCH_FALLBACK') }
  t.after(() => { globalThis.fetch = origFetch })

  // 2) Real local HTTPS server with cert for trusted CloudBase/COS domains
  const validDomains = [
    'rebind.cos.ap-shanghai.myqcloud.com',
    'cdn1.cos.ap-shanghai.myqcloud.com',
    'cdn2.myqcloud.com'
  ]
  const goodCert = generateTestCert(certDir, 'rebind.cos.ap-shanghai.myqcloud.com', validDomains)
  const wrongCert = generateTestCert(certDir, 'wrong.example.com', ['wrong.example.com'])

  const observedTlsRequests = []
  const makeTlsServer = certPair => https.createServer({key: certPair.key, cert: certPair.cert}, (req, res) => {
    const sni = req.socket.servername || null
    observedTlsRequests.push({url: req.url, host: req.headers.host, sni})
    if (req.url === '/rebind.png') {
      res.writeHead(200, {'Content-Type': 'image/png'})
      res.end(PNG_BYTES)
      return
    }
    if (req.url === '/hop-to-private-domain') {
      res.writeHead(302, {Location: 'https://internal-hop.cos.ap-shanghai.myqcloud.com/secret.png'})
      res.end()
      return
    }
    if (req.url === '/hop-to-imds') {
      res.writeHead(302, {Location: 'http://169.254.169.254/latest/meta-data/'})
      res.end()
      return
    }
    if (req.url === '/hop-same-host-rebind') {
      res.writeHead(302, {Location: '/after-rebind.png'})
      res.end()
      return
    }
    if (req.url === '/hop-to-cdn2') {
      res.writeHead(302, {Location: 'https://cdn2.myqcloud.com/final.png'})
      res.end()
      return
    }
    if (req.url === '/final.png') {
      res.writeHead(200, {'Content-Type': 'image/png'})
      res.end(PNG_BYTES)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  const goodTlsSrv = makeTlsServer(goodCert)
  const wrongTlsSrv = makeTlsServer(wrongCert)
  goodTlsSrv.listen(0, '127.0.0.1')
  wrongTlsSrv.listen(0, '127.0.0.1')
  await Promise.all([once(goodTlsSrv, 'listening'), once(wrongTlsSrv, 'listening')])
  const goodTlsPort = goodTlsSrv.address().port
  const wrongTlsPort = wrongTlsSrv.address().port
  t.after(() => new Promise(resolve => goodTlsSrv.close(resolve)))
  t.after(() => new Promise(resolve => wrongTlsSrv.close(resolve)))

  // Helper: real TLS connection routed to our local test TLS server while checking the pinned IP & SNI opts
  const makeLocalTlsConnector = (tlsPort, caCert, connectionLog) => ({target, opts, address, family, pinnedLookup}) => {
    connectionLog.push({
      hostname: target.hostname,
      port: target.port,
      pinnedAddress: address,
      family,
      servername: opts.servername
    })
    // Verify pinnedLookup always resolves to the pinned IP and rejects mismatched hosts
    return tls.connect({
      host: '127.0.0.1',
      port: tlsPort,
      ca: caCert,
      servername: opts.servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      checkServerIdentity: opts.checkServerIdentity,
      lookup: (_h, _o, cb) => {
        pinnedLookup(target.hostname, (err, pinnedIp) => {
          if (err) return cb(err)
          if (pinnedIp !== address) return cb(new Error('PINNED_IP_MISMATCH'))
          cb(null, '127.0.0.1', 4)
        })
      }
    })
  }

  // Case A: DNS rebinding attack (1st resolve -> public IP 101.32.100.10; 2nd+ resolve -> private 169.254.169.254)
  // Connection MUST stay pinned to 101.32.100.10, call lookupImpl only ONCE, preserve SNI & verify TLS cert!
  let rebindLookups = 0
  const rebindConnections = []
  const rebindResult = await downloadTrustedImage('https://rebind.cos.ap-shanghai.myqcloud.com/rebind.png', {
    lookupImpl: async host => {
      rebindLookups++
      assert.equal(host, 'rebind.cos.ap-shanghai.myqcloud.com')
      if (rebindLookups === 1) return [{address: '101.32.100.10', family: 4}]
      return [{address: '169.254.169.254', family: 4}]
    },
    connectImpl: makeLocalTlsConnector(goodTlsPort, goodCert.cert, rebindConnections)
  })
  assert.equal(rebindLookups, 1, '单跳连接必须复用已校验 IP，不得再次触发 DNS 解析导致重绑定')
  assert.deepEqual(rebindConnections, [{
    hostname: 'rebind.cos.ap-shanghai.myqcloud.com',
    port: 443,
    pinnedAddress: '101.32.100.10',
    family: 4,
    servername: 'rebind.cos.ap-shanghai.myqcloud.com'
  }])
  assert.equal(rebindResult.pinnedAddress, '101.32.100.10')
  assert.deepEqual(rebindResult.bytes, PNG_BYTES)
  assert.equal(observedTlsRequests.at(-1).sni, 'rebind.cos.ap-shanghai.myqcloud.com')

  // Case B: TLS certificate hostname mismatch MUST fail even when connecting via pinned IP (SNI/cert check intact)
  const wrongCertConns = []
  await assert.rejects(
    () => downloadTrustedImage('https://rebind.cos.ap-shanghai.myqcloud.com/rebind.png', {
      lookupImpl: async () => [{address: '101.32.100.10', family: 4}],
      connectImpl: makeLocalTlsConnector(wrongTlsPort, wrongCert.cert, wrongCertConns)
    }),
    err => err?.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /Hostname\/IP does not match/i.test(String(err?.message || ''))
  )
  assert.equal(wrongCertConns.length, 1)

  // Case C: createPinnedLookup rejects mismatched hostnames and private IP tampering
  const targetA = await resolveTrustedImageTarget('https://rebind.cos.ap-shanghai.myqcloud.com/rebind.png', {
    lookupImpl: async () => [{address: '101.32.100.10', family: 4}]
  })
  const pinnedLookupA = createPinnedLookup(targetA)
  await assert.rejects(
    () => new Promise((resolve, reject) => pinnedLookupA('other.myqcloud.com', (err, addr) => err ? reject(err) : resolve(addr))),
    {code: 'E_UNTRUSTED_URL'}
  )

  // Case D: Redirect to private/internal IP (IMDS / internal domain / same-host DNS rebinding on hop 2)
  const hopPrivateConns = []
  await assert.rejects(
    () => downloadTrustedImage('https://cdn1.cos.ap-shanghai.myqcloud.com/hop-to-imds', {
      lookupImpl: async () => [{address: '101.32.100.11', family: 4}],
      connectImpl: makeLocalTlsConnector(goodTlsPort, goodCert.cert, hopPrivateConns)
    }),
    {code: 'E_UNTRUSTED_URL'}
  )
  assert.equal(hopPrivateConns.length, 1, '重定向到 169.254.169.254 必须在第二跳发起连接前被拦截')

  const hopDomainPrivateConns = []
  const hopDomainLookups = []
  await assert.rejects(
    () => downloadTrustedImage('https://cdn1.cos.ap-shanghai.myqcloud.com/hop-to-private-domain', {
      lookupImpl: async host => {
        hopDomainLookups.push(host)
        if (host === 'cdn1.cos.ap-shanghai.myqcloud.com') return [{address: '101.32.100.11', family: 4}]
        // Hop 2 allowlisted domain resolves to internal RFC1918 / loopback IP
        return [{address: '10.0.0.42', family: 4}]
      },
      connectImpl: makeLocalTlsConnector(goodTlsPort, goodCert.cert, hopDomainPrivateConns)
    }),
    {code: 'E_UNTRUSTED_URL'}
  )
  assert.deepEqual(hopDomainLookups, ['cdn1.cos.ap-shanghai.myqcloud.com', 'internal-hop.cos.ap-shanghai.myqcloud.com'])
  assert.equal(hopDomainPrivateConns.length, 1, '重定向目标域名解析到内网 IP 时绝不得建立第二跳连接')

  // Same-host redirect where DNS rebinds to 127.0.0.1 on hop 2
  let sameHostLookupCount = 0
  const sameHostConns = []
  await assert.rejects(
    () => downloadTrustedImage('https://rebind.cos.ap-shanghai.myqcloud.com/hop-same-host-rebind', {
      lookupImpl: async () => {
        sameHostLookupCount++
        if (sameHostLookupCount === 1) return [{address: '101.32.100.12', family: 4}]
        return [{address: '127.0.0.1', family: 4}]
      },
      connectImpl: makeLocalTlsConnector(goodTlsPort, goodCert.cert, sameHostConns)
    }),
    {code: 'E_UNTRUSTED_URL'}
  )
  assert.equal(sameHostLookupCount, 2, '重定向第二跳必须重新执行 DNS 解析')
  assert.equal(sameHostConns.length, 1, '第二跳重绑定到 127.0.0.1 时不得建立连接')

  // Case E: Multi-hop trusted HTTPS -> HTTPS redirect binds each hop to its own freshly resolved IP & SNI
  const multiHopConns = []
  const multiHopRes = await downloadTrustedImage('https://cdn1.cos.ap-shanghai.myqcloud.com/hop-to-cdn2', {
    lookupImpl: async host => {
      if (host === 'cdn1.cos.ap-shanghai.myqcloud.com') return [{address: '101.32.100.21', family: 4}]
      if (host === 'cdn2.myqcloud.com') return [{address: '101.32.100.22', family: 4}]
      throw new Error(`unexpected host ${host}`)
    },
    connectImpl: makeLocalTlsConnector(goodTlsPort, goodCert.cert, multiHopConns)
  })
  assert.equal(multiHopRes.finalUrl, 'https://cdn2.myqcloud.com/final.png')
  assert.equal(multiHopRes.pinnedAddress, '101.32.100.22')
  assert.deepEqual(multiHopRes.bytes, PNG_BYTES)
  assert.deepEqual(multiHopConns.map(c => [c.hostname, c.pinnedAddress, c.servername]), [
    ['cdn1.cos.ap-shanghai.myqcloud.com', '101.32.100.21', 'cdn1.cos.ap-shanghai.myqcloud.com'],
    ['cdn2.myqcloud.com', '101.32.100.22', 'cdn2.myqcloud.com']
  ])

  // Case F: Real local HTTP TCP socket download (zero requestImpl/connectImpl mocks) + real redirect-to-internal block
  let internalHits = 0
  const internalSrv = http.createServer((_req, res) => {
    internalHits++
    res.writeHead(200, {'Content-Type': 'image/png'})
    res.end(PNG_BYTES)
  })
  internalSrv.listen(0, '127.0.0.1')
  await once(internalSrv, 'listening')
  const internalPort = internalSrv.address().port
  t.after(() => new Promise(resolve => internalSrv.close(resolve)))

  const bridgeSrv = http.createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, {'Content-Type': 'image/png'})
      res.end(PNG_BYTES)
      return
    }
    if (req.url === '/to-internal') {
      res.writeHead(302, {Location: `http://127.0.0.1:${internalPort}/secret.png`})
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  bridgeSrv.listen(0, '127.0.0.1')
  await once(bridgeSrv, 'listening')
  const bridgePort = bridgeSrv.address().port
  t.after(() => new Promise(resolve => bridgeSrv.close(resolve)))

  const realLocalRes = await downloadTrustedImage(`http://127.0.0.1:${bridgePort}/ok.png`, {port: bridgePort})
  assert.equal(realLocalRes.pinnedAddress, '127.0.0.1')
  assert.deepEqual(realLocalRes.bytes, PNG_BYTES)

  await assert.rejects(
    () => downloadTrustedImage(`http://127.0.0.1:${bridgePort}/to-internal`, {port: bridgePort}),
    {code: 'E_UNTRUSTED_URL'}
  )
  assert.equal(internalHits, 0, '重定向到非桥接内网端口时目标服务绝不能收到请求')
})

test('回归测试5：PNG CRC32 与 IDAT 解压/扫描线滤波字节完整性校验', () => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // Valid 1x1 RGB PNG passes
  assert.equal(isValidPngBuffer(PNG_BYTES), true)

  // Valid 1x1 Adam7 interlaced RGB PNG passes (only pass 0 has 1 pixel -> 1 filter byte + 3 RGB bytes)
  const validInterlaced = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 1])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 12, 34, 56]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(validInterlaced), true)

  // Valid indexed-color PNG (colorType 3) with PLTE passes; missing PLTE fails
  const validIndexed = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 3, 0, 0, 0])),
    makePngChunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 1]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(validIndexed), true)

  const missingPlte = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 3, 0, 0, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(missingPlte), false)

  // Corrupted CRC32 in IHDR or IDAT fails
  const badCrc = Buffer.from(PNG_BYTES)
  badCrc[8 + 4 + 4 + 13] ^= 0x01 // flip 1 bit in IHDR CRC
  assert.equal(isValidPngBuffer(badCrc), false)

  // Valid CRC32 over corrupted zlib payload inside IDAT fails
  const badZlib = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xff, 0x00, 0x01, 0x02])),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(badZlib), false)

  // Valid CRC32 + valid zlib but wrong decoded scanline length fails
  const wrongLen = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 64]))), // expected 4 bytes, got 3
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(wrongLen), false)

  // Valid CRC32 + valid zlib + exact length but invalid PNG scanline filter byte (>4) fails
  const badFilter = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([9, 255, 64, 32]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(badFilter), false)

  // Trailing garbage bytes after IEND fails
  const trailingBytes = Buffer.concat([PNG_BYTES, Buffer.from('garbage')])
  assert.equal(isValidPngBuffer(trailingBytes), false)

  // Non-contiguous IDAT chunks (interrupted by another chunk) fails
  const splitZlib = zlib.deflateSync(Buffer.from([0, 255, 64, 32]))
  const nonContiguousIdat = Buffer.concat([
    sig,
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', splitZlib.subarray(0, 4)),
    makePngChunk('tEXt', Buffer.from('Comment\0split')),
    makePngChunk('IDAT', splitZlib.subarray(4)),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  assert.equal(isValidPngBuffer(nonContiguousIdat), false)
})

test('HTTP 端到端：/api/assets、补偿接口、参考图签名校验、/raw 安全读取与 CloudBase 批生图闭环', {timeout: 25000}, async t => {
  const root = makeTempRoot(t, 'hub-step1-http-')
  const hubPort = await freePort()
  const cbPort = await freePort()
  const cbKey = 'cb-local-bridge-secret-key-001'
  const token = randomBytes(32).toString('hex')
  const ro = randomBytes(32).toString('hex')

  // Mock CloudBase local bridge server
  const bridgeRequests = []
  let imgCallCount = 0
  const cbServer = http.createServer(async (req, res) => {
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({ok: true, env: 'cb-test-env', models: ['hy-image-v3.5-preview', 'hunyuan-turbos']}))
      return
    }
    if (req.url === '/usage.json' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({total_tokens: 888888}))
      return
    }
    if (req.url === '/v1/images/generations' && req.method === 'POST') {
      let raw = ''
      for await (const ch of req) raw += ch
      if (req.headers.authorization !== `Bearer ${cbKey}`) {
        res.writeHead(401, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({error: 'unauthorized'}))
        return
      }
      bridgeRequests.push(JSON.parse(raw))
      imgCallCount++
      // Return PNG for first image and JPEG for second image; both must be saved as outputs/gen-*.png!
      const payloadB64 = imgCallCount % 2 === 1 ? PNG_BYTES.toString('base64') : JPG_BYTES.toString('base64')
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({data: [{b64_json: payloadB64}]}))
      return
    }
    res.writeHead(404)
    res.end()
  })
  cbServer.listen(cbPort, '127.0.0.1')
  await once(cbServer, 'listening')
  t.after(() => new Promise(resolve => cbServer.close(resolve)))

  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    token, port: hubPort, tailscaleIp: '', phase2: {sweepEnabled: true}
  }), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({token: ro}), {mode: 0o600})

  const fixtureLedger = new Ledger(root, () => {}, {externalAssetSeeds: EXTERNAL_ASSET_TEST_SEEDS})
  fixtureLedger.db.close()

  const hub = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {...process.env, HUB_HOME: root, CB_PORT: String(cbPort), CB_LOCAL_KEY: cbKey},
    stdio: 'ignore'
  })
  t.after(async () => {
    if (hub.exitCode === null && !hub.signalCode) {
      const closed = once(hub, 'exit')
      hub.kill()
      await closed
    }
  })

  const base = `http://127.0.0.1:${hubPort}`
  const api = async (pathname, {method = 'GET', key = token, origin, body} = {}) => {
    const res = await fetch(base + pathname, {
      method,
      headers: {
        ...(key && {Authorization: 'Bearer ' + key}),
        ...(origin !== undefined && {Origin: origin}),
        ...(body !== undefined && {'Content-Type': 'application/json'})
      },
      ...(body !== undefined && {body: JSON.stringify(body)})
    })
    return {status: res.status, headers: res.headers, json: () => res.json(), bytes: async () => Buffer.from(await res.arrayBuffer())}
  }

  // Wait for Hub readiness
  let ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await api('/health').then(r => r.status === 200, () => false)
    if (!ready) await sleep(50)
  }
  assert.ok(ready, 'Hub 应在超时前启动')

  // 1) /health includes cloudbase: true
  const healthRes = await (await api('/health')).json()
  assert.equal(healthRes.components.cloudbase, true)
  assert.equal(typeof healthRes.components.infinite_canvas, 'boolean')

  // 2) GET /api/assets with readonly token + bridge sync + pending_compensations + secret check
  assert.equal((await api('/api/assets', {key: null})).status, 401)
  const assetsRes = await api('/api/assets', {key: ro})
  assert.equal(assetsRes.status, 200)
  const assetsData = await assetsRes.json()
  assert.equal(assetsData.bridge.online, true)
  assert.equal(assetsData.bridge.env, 'cb-test-env')
  assert.equal(assetsData.bridge.total_tokens, 888888)
  assert.equal(assetsData.assets.length, 14)
  assert.equal(assetsData.assets.find(a => a.id === 'alice-flow-browser')?.remaining, 24)
  assert.equal(assetsData.assets.find(a => a.id === 'alice-gemini-browser')?.unit, '限流制')
  assert.deepEqual(assetsData.pending_compensations, [])
  assert.equal(assetsData.assets.find(a => a.id === 'cloudbase-hunyuan').used, 888888)
  assert.equal(JSON.stringify(assetsData).includes(cbKey), false)

  for (const [id, total, used] of [['cloudbase-hy-image', 240, 12], ['simular-box', 128, 0]]) {
    const configured = await api('/api/assets/update', {method: 'POST', body: {id, total, used}})
    assert.equal(configured.status, 200)
  }
  const reopened = new Ledger(root)
  try { assert.equal(getExternalAsset(reopened.db, 'cloudbase-hy-image').remaining, 228) }
  finally { reopened.db.close() }

  // 3) POST /api/assets/update auth & delta_used
  assert.equal((await api('/api/assets/update', {method: 'POST', key: ro, body: {id: 'simular-box', delta_used: 10}})).status, 401)
  assert.equal((await api('/api/assets/update', {method: 'POST', key: token, origin: 'http://evil.invalid', body: {id: 'simular-box', delta_used: 10}})).status, 403)
  const updRes = await api('/api/assets/update', {method: 'POST', key: token, body: {id: 'simular-box', delta_used: 84, note: '跑了一次沙盒'}})
  assert.equal(updRes.status, 200)
  const updData = await updRes.json()
  assert.equal(updData.asset.used, 84)
  assert.equal(updData.asset.remaining, 44)
  assert.equal(updData.asset.note, '跑了一次沙盒')

  // 4) Create image task + upload reference image via POST /tasks/:id/inputs
  const created = await (await api('/tasks', {
    method: 'POST',
    body: {
      title: '端到端参考图批生图',
      description: '以参考图构图生成 2 张未来感海报',
      assignee: 'cloudbase-image',
      task_type: 'image',
      spec: {count: 2}
    }
  })).json()
  assert.equal(created.task_type, 'image')
  assert.equal(created.spec.count, 2)

  // Validation rejections (bad MIME, fake PNG signature, path traversal, size limit)
  const badMime = await api(`/tasks/${created.id}/inputs`, {
    method: 'POST',
    body: {name: 'hack.png', data_url: 'data:text/plain;base64,SGVsbG8='}
  })
  assert.equal(badMime.status, 400)

  const fakeSig = await api(`/tasks/${created.id}/inputs`, {
    method: 'POST',
    body: {name: 'disguised.png', data_url: `data:image/png;base64,${Buffer.from('<html>not png</html>').toString('base64')}`}
  })
  assert.equal(fakeSig.status, 400)

  const badTraversal = await api(`/tasks/${created.id}/inputs`, {
    method: 'POST',
    body: {name: '../evil.png', data_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`}
  })
  assert.equal(badTraversal.status, 400)

  const tooBig = await api(`/tasks/${created.id}/inputs`, {
    method: 'POST',
    body: {name: 'huge.png', data_url: `data:image/png;base64,${Buffer.alloc(8 * 1024 * 1024 + 16, 1).toString('base64')}`}
  })
  assert.equal(tooBig.status, 413)

  // Valid upload
  const upOk = await api(`/tasks/${created.id}/inputs`, {
    method: 'POST',
    body: {name: 'ref poster 01.png', data_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`}
  })
  assert.equal(upOk.status, 200)
  const upData = await upOk.json()
  assert.equal(upData.name, 'inputs/ref_poster_01.png')
  assert.equal(upData.task.spec.reference_image, 'inputs/ref_poster_01.png')
  assert.ok(upData.task.artifacts.includes('inputs/ref_poster_01.png'))

  // 5) Dispatch and wait for completion
  const disp = await api(`/tasks/${created.id}/dispatch`, {method: 'POST', body: {}})
  assert.equal(disp.status, 200)
  let finished = null
  for (let i = 0; i < 100; i++) {
    const cur = await (await api(`/tasks/${created.id}`)).json()
    if (cur.status === '待验收') { finished = cur; break }
    await sleep(50)
  }
  assert.ok(finished, '批生图任务应进入待验收')
  assert.equal(bridgeRequests.length, 2)
  assert.equal(bridgeRequests[0].image, `data:image/png;base64,${PNG_BYTES.toString('base64')}`)
  assert.deepEqual(finished.artifacts.filter(f => f.startsWith('outputs/')), ['outputs/gen-01.png', 'outputs/gen-02.png'])

  // Check cloudbase-hy-image incremented by 2
  const assetsAfter = await (await api('/api/assets', {key: ro})).json()
  assert.equal(assetsAfter.assets.find(a => a.id === 'cloudbase-hy-image').used, 14)
  assert.equal(assetsAfter.assets.find(a => a.id === 'cloudbase-hy-image').remaining, 226)

  // 6) POST /api/assets/compensate auth + task_id fallback compensation + idempotency
  assert.equal((await api('/api/assets/compensate', {method: 'POST', key: ro, body: {task_id: created.id}})).status, 401)
  assert.equal((await api('/api/assets/compensate', {method: 'POST', key: token, origin: 'http://evil.invalid', body: {task_id: created.id}})).status, 403)
  const ws = path.join(root, 'workspaces', created.id)
  const compFileId = 'comp-e2e-fallback-001'
  fs.writeFileSync(path.join(ws, 'LEDGER_COMPENSATION.json'), JSON.stringify({
    id: compFileId,
    asset_id: 'cloudbase-hy-image',
    task_id: created.id,
    delta_used: 3,
    status: 'pending',
    error_message: 'simulated outage',
    note: 'E2E 补偿校验',
    created_at: new Date().toISOString()
  }), {mode: 0o600})
  const compHttp1 = await api('/api/assets/compensate', {method: 'POST', key: token, body: {task_id: created.id, note: '已核对补扣'}})
  assert.equal(compHttp1.status, 200)
  const compData1 = await compHttp1.json()
  assert.equal(compData1.applied, true)
  assert.equal(compData1.asset.used, 17)
  assert.equal(compData1.asset.remaining, 223)
  const compHttp2 = await api('/api/assets/compensate', {method: 'POST', key: token, body: {id: compFileId}})
  assert.equal(compHttp2.status, 200)
  const compData2 = await compHttp2.json()
  assert.equal(compData2.already_applied, true)
  assert.equal(compData2.asset.used, 17)

  // 7) GET /tasks/:id/raw and GET /api/dashboard/tasks/:id/raw + security checks
  const rawExec = await api(`/tasks/${created.id}/raw?name=${encodeURIComponent('outputs/gen-01.png')}`, {key: token})
  assert.equal(rawExec.status, 200)
  assert.equal(rawExec.headers.get('content-type'), 'image/png')
  assert.equal(rawExec.headers.get('cache-control'), 'private, max-age=300')
  assert.equal(rawExec.headers.get('x-content-type-options'), 'nosniff')
  const rawGen1Bytes = await rawExec.bytes()
  assert.equal(isValidPngBuffer(rawGen1Bytes), true)
  assert.deepEqual(rawGen1Bytes, fs.readFileSync(path.join(ws, 'outputs/gen-01.png')))

  const rawGen2 = await api(`/tasks/${created.id}/raw?name=${encodeURIComponent('outputs/gen-02.png')}`, {key: token})
  assert.equal(rawGen2.status, 200)
  assert.equal(rawGen2.headers.get('content-type'), 'image/png')
  assert.equal(isValidPngBuffer(await rawGen2.bytes()), true, 'JPEG 上游结果经统一转码后必须为有效 PNG')

  const rawRo = await api(`/api/dashboard/tasks/${created.id}/raw?name=${encodeURIComponent('inputs/ref_poster_01.png')}`, {key: ro})
  assert.equal(rawRo.status, 200)
  assert.deepEqual(await rawRo.bytes(), PNG_BYTES)

  // Security rejections on /raw
  assert.equal((await api(`/api/dashboard/tasks/${created.id}/raw?name=${encodeURIComponent('../config.json')}`, {key: ro})).status, 403)
  assert.equal((await api(`/api/dashboard/tasks/${created.id}/raw?name=${encodeURIComponent('REPLY.md')}`, {key: ro})).status, 415)
  assert.equal((await api(`/api/dashboard/tasks/${created.id}/raw?name=${encodeURIComponent('outputs/missing.png')}`, {key: ro})).status, 404)

  // Symlink escape rejection
  const outsideImg = path.join(root, 'outside.png')
  fs.writeFileSync(outsideImg, PNG_BYTES)
  fs.symlinkSync(outsideImg, path.join(ws, 'outputs', 'sym.png'))
  assert.equal((await api(`/tasks/${created.id}/raw?name=${encodeURIComponent('outputs/sym.png')}`)).status, 404)

  // 8) Dashboard HTML has new image composer elements
  const dashHtml = await (await fetch(base + '/dashboard')).text()
  assert.match(dashHtml, /value="cloudbase-image"/)
  assert.match(dashHtml, /id="c-ref-file"/)
  assert.match(dashHtml, /id="c-image-count"/)
})
