import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import zlib from 'node:zlib'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes, randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {AliceMailbox} from '../src/alice.mjs'
import {createAssetTestLedger,EXTERNAL_ASSET_TEST_SEEDS} from './fixtures/external-assets.mjs'
import {IMAGE_CHANNELS, recommendImageChannels, resolveFanoutChannel} from '../src/image-router.mjs'
import {detectImageFormat, isValidPngBuffer} from '../src/adapters/cloudbase-image.mjs'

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

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 20, 180, 240]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const PNG_BYTES_ALT = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 240, 80, 40]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const JPG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z',
  'base64'
)

function makeTempRoot(t, prefix = 'hub-step2-') {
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

function dropOutbox(root, msg) {
  const dir = path.join(root, 'alice-outbox')
  const tmp = path.join(dir, `.tmp-${randomUUID()}`)
  fs.writeFileSync(tmp, JSON.stringify(msg))
  fs.renameSync(tmp, path.join(dir, `${msg.task_id}.json`))
}

function readReceipt(root, taskId, operationId) {
  const file = path.join(root, 'alice-outbox', 'receipts', `${taskId}.${operationId}.json`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('image-router 四策略推荐、临期过滤、空资产降级与非法策略校验', () => {
  assert.ok(IMAGE_CHANNELS['cloudbase-image'])
  assert.ok(IMAGE_CHANNELS['bailian-expiring'])
  assert.ok(IMAGE_CHANNELS.alice)
  assert.ok(IMAGE_CHANNELS.gemini)
  assert.equal(IMAGE_CHANNELS.grok, undefined)

  const within72hNow = new Date('2040-04-05T12:00:00.000Z') // 36h before bailian-qwen-mt-image expiry (2040-04-07)

  // 1) quota_first: highest remaining quota cloudbase-image wins
  const qRes = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'quota_first', now: within72hNow})
  assert.equal(qRes.ok, true)
  assert.equal(qRes.strategy, 'quota_first')
  assert.equal(qRes.recommended.length, 1)
  assert.equal(qRes.recommended[0].channel, 'cloudbase-image')
  assert.equal(qRes.recommended[0].remaining, 228)
  assert.ok(qRes.channels.length >= 4)
  assert.equal(qRes.channels[0].channel, 'cloudbase-image')

  // 2) expiring_first: 72h expiring pack prioritized + high-remaining pool
  const expRes = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'expiring_first', now: within72hNow})
  assert.equal(expRes.strategy, 'expiring_first')
  assert.equal(expRes.recommended[0].channel, 'bailian-expiring')
  assert.equal(expRes.recommended[0].expiring_soon, true)
  assert.equal(expRes.recommended[0].provider_hint, 'bailian-qwen-mt-image')
  assert.equal(expRes.recommended[0].assignee, 'whale')
  assert.equal(expRes.recommended[1].channel, 'cloudbase-image')

  // Expired asset filtered and recorded with excluded_reason: 'expired'
  const afterMtExpired = new Date('2040-04-08T00:00:00.000Z')
  const expAfter = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'expiring_first', now: afterMtExpired})
  assert.ok(expAfter.excluded.some(e => e.asset_id === 'bailian-qwen-mt-image' && e.excluded_reason === 'expired'))
  // All bailian packs expired -> bailian-expiring excluded completely
  const farFuture = new Date('2040-06-01T00:00:00.000Z')
  const expAllGone = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'expiring_first', now: farFuture})
  assert.equal(expAllGone.channels.some(c => c.channel === 'bailian-expiring'), false)
  assert.ok(expAllGone.excluded.some(e => e.channel === 'bailian-expiring' && e.excluded_reason === 'expired'))

  // 3) remote_gpu: alice primary with kaggle-t4x2, cloudbase-image fallback
  const gpuRes = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'remote_gpu', now: within72hNow})
  assert.equal(gpuRes.recommended.length, 1)
  assert.equal(gpuRes.recommended[0].channel, 'alice')
  assert.equal(gpuRes.recommended[0].gpu_target, 'kaggle-t4x2')
  assert.equal(gpuRes.channels[1].channel, 'cloudbase-image')
  assert.equal(gpuRes.channels[1].fallback, true)

  // Kaggle exhausted -> switches gpu_target to colab-pro-plus
  const noKaggleAssets = EXTERNAL_ASSET_TEST_SEEDS.map(a =>
    a.id === 'kaggle-gpu-t4x2' ? {...a, used: 30, remaining: 0} : a
  )
  const gpuColab = recommendImageChannels(noKaggleAssets, {strategy: 'remote_gpu', now: within72hNow})
  assert.equal(gpuColab.recommended[0].gpu_target, 'colab-pro-plus')

  // 4) arena: default ['cloudbase-image', 'alice'], requestedChannels override, count clamping
  const arenaDefault = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'arena', now: within72hNow})
  assert.deepEqual(arenaDefault.recommended.map(c => c.channel), ['cloudbase-image', 'alice'])

  const arenaCustom = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {
    strategy: 'arena',
    requestedChannels: ['cloudbase-image', 'gemini', 'alice', 'cloudbase-image'],
    now: within72hNow
  })
  assert.deepEqual(arenaCustom.recommended.map(c => c.channel), ['cloudbase-image', 'gemini', 'alice'])
  assert.deepEqual(arenaCustom.recommended.map(c => c.variant), ['cloudbase-image-v1', 'gemini-v2', 'alice-v3'])

  const arenaCount = recommendImageChannels(EXTERNAL_ASSET_TEST_SEEDS, {strategy: 'arena', count: 99, now: within72hNow})
  assert.equal(arenaCount.count, 4)
  assert.equal(arenaCount.channels.length, 4)

  // 5) Missing/empty assets: stable, no throw, remaining: undefined
  const emptyRes = recommendImageChannels(null, {strategy: 'quota_first'})
  assert.equal(emptyRes.recommended[0].channel, 'cloudbase-image')
  assert.equal(emptyRes.recommended[0].remaining, undefined)
  assert.ok(emptyRes.generated_at)

  // 6) Invalid strategy & resolveFanoutChannel checks
  assert.throws(() => recommendImageChannels([], {strategy: 'bogus'}), {status: 400, message: 'invalid_strategy'})
  const bailianMapped = resolveFanoutChannel({channel: 'bailian-expiring', assignee: 'alice'}, EXTERNAL_ASSET_TEST_SEEDS, within72hNow)
  assert.equal(bailianMapped.assignee, 'alice')
  assert.equal(bailianMapped.provider_hint, 'bailian-qwen-mt-image')
  assert.throws(() => resolveFanoutChannel('unknown-channel'), {status: 400})
})

test('AliceMailbox v2.3：远程 GPU exec_ack/exec_progress/exec_complete/exec_failed、双模式回传、自动验收与 protocol:1 兼容', t => {
  const root = makeTempRoot(t, 'hub-step2-alice-')
  const l = createAssetTestLedger(root)
  t.after(() => l.db.close())
  const d = new Dispatcher(l, {token: 'test-token'}, () => {}, {root})
  const mailbox = new AliceMailbox(root, l, d)

  // Create parent task (lead = whale!) and split into 2 children: sibling (already approved) + alice GPU child
  const parent = l.tx(() => l.create({
    title: '多通道海报赛马母任务',
    lead: 'whale',
    description: '生成科技风海报',
    task_type: 'image'
  }))
  l.tx(() => l.split(parent.id, [
    {title: 'CloudBase 通道', lead: 'whale', assignee: 'cloudbase-image', task_type: 'image', spec: {channel: 'cloudbase-image'}},
    {title: '远端协同 GPU 通道', lead: 'whale', assignee: 'alice', task_type: 'image', auto_approve: true, spec: {channel: 'alice', gpu_target: 'kaggle-t4x2'}}
  ], 'admin'))

  const [cbChild, aliceChild] = l.children(parent.id).map(c => l.task(c.id))
  assert.equal(aliceChild.lead, 'whale', '测试非 alice 负责人但 assignee===alice 的远程 GPU 任务')
  assert.equal(aliceChild.assignee, 'alice')

  // Put reference image + symlink trap into alice child inputs/
  const aliceWs = path.join(root, 'workspaces', aliceChild.id)
  fs.mkdirSync(path.join(aliceWs, 'inputs'), {recursive: true})
  fs.writeFileSync(path.join(aliceWs, 'inputs', 'ref-card.png'), PNG_BYTES)
  const secretOutside = path.join(root, 'secret.png')
  fs.writeFileSync(secretOutside, PNG_BYTES)
  fs.symlinkSync(secretOutside, path.join(aliceWs, 'inputs', 'evil-link.png'))

  // Project inbox and verify input_files & gpu_hint (symlink must be excluded!)
  mailbox.mark(aliceChild.id)
  mailbox.project()
  const inboxDoc = JSON.parse(fs.readFileSync(path.join(root, 'alice-inbox', `${aliceChild.id}.json`), 'utf8'))
  assert.equal(inboxDoc.protocol, 1)
  assert.equal(inboxDoc.gpu_hint, 'kaggle-t4x2')
  assert.equal(inboxDoc.task_type, 'image')
  assert.equal(inboxDoc.input_files.length, 1)
  assert.equal(inboxDoc.input_files[0].name, 'ref-card.png')
  assert.equal(inboxDoc.input_files[0].size_bytes, PNG_BYTES.length)

  // Protocol:1 lead actions still forbidden when lead !== 'alice'
  const badLeadOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: badLeadOp,
    expected_event_id: inboxDoc.event_id,
    action: 'approve',
    note: '越权审批'
  })
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, badLeadOp).status, 'refused')

  // 1) exec_ack WITHOUT expected_event_id auto-begins an 已分派 task and creates launched task_runs
  const ackOp = randomUUID()
  const ackMsg = {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: ackOp,
    action: 'exec_ack',
    worker: 'kaggle-t4x2-node-01',
    detail: 'Kaggle T4x2 节点已接单'
  }
  dropOutbox(root, ackMsg)
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, ackOp).status, 'applied')

  const afterAck = l.task(aliceChild.id)
  assert.equal(afterAck.status, '执行中')
  assert.ok(afterAck.run_id)
  const ackRun = l.db.prepare('SELECT * FROM task_runs WHERE id=?').get(afterAck.run_id)
  assert.equal(ackRun.state, 'launched')
  assert.ok(ackRun.launched_at)
  assert.ok(l.events(aliceChild.id).some(e => e.event === '远端接单' && e.detail.includes('Kaggle T4x2')))

  // Idempotency check: exact duplicate -> duplicate; modified payload with same operation_id -> refused
  dropOutbox(root, ackMsg)
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, ackOp).status, 'duplicate')
  dropOutbox(root, {...ackMsg, detail: 'tampered'})
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, ackOp).status, 'refused')

  // 2) exec_progress appends PROGRESS.md and logs 远端进度
  const progOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: progOp,
    action: 'exec_progress',
    percent: 65,
    detail: 'ComfyUI KSampler 采样中'
  })
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, progOp).status, 'applied')
  const progMd = fs.readFileSync(path.join(aliceWs, 'PROGRESS.md'), 'utf8')
  assert.match(progMd, /\[65%\] ComfyUI KSampler 采样中/)
  assert.ok(l.events(aliceChild.id).some(e => e.event === '远端进度' && e.detail.includes('65%')))

  // 3) exec_failed transitions back to 已分派, preserves inputs/ artifact, and allows retry via dispatcher.start
  const failOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: failOp,
    action: 'exec_failed',
    error: 'CUDA out of memory'
  })
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, failOp).status, 'applied')
  const afterFail = l.task(aliceChild.id)
  assert.equal(afterFail.status, '已分派')
  assert.equal(afterFail.run_id, null)
  assert.equal(afterFail.spec.attempts, 1)
  assert.equal(afterFail.spec.failed_reason, 'CUDA out of memory')
  assert.ok(afterFail.artifacts.includes('inputs/ref-card.png'))
  const failedRun = l.db.prepare('SELECT * FROM task_runs WHERE id=?').get(ackRun.id)
  assert.equal(failedRun.state, 'settled')
  assert.equal(failedRun.outcome, 'failed')

  // Retry via dispatcher.start -> gets brand-new run_id!
  const retried = d.start(aliceChild.id)
  assert.equal(retried.status, '执行中')
  assert.ok(retried.run_id && retried.run_id !== ackRun.id)

  // Prepare valid task outputs + outside/symlink/format traps for output_files security verification
  const aliceOutputs = path.join(aliceWs, 'outputs')
  const aliceNestedOutputs = path.join(aliceOutputs, 'batch1')
  fs.mkdirSync(aliceNestedOutputs, {recursive: true})
  fs.writeFileSync(path.join(aliceOutputs, 'comfy_render_02.jpg'), JPG_BYTES)
  fs.writeFileSync(path.join(aliceNestedOutputs, 'nested_render.png'), PNG_BYTES)

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-gpu-outside-'))
  t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}))
  const outsideImg = path.join(outsideDir, 'outside_secret.jpg')
  const outsidePng = path.join(outsideDir, 'outside_valid.png')
  fs.writeFileSync(outsideImg, JPG_BYTES)
  fs.writeFileSync(outsidePng, PNG_BYTES)

  // Parent-directory symlink trap inside outputs/ escaping to outsideDir
  fs.symlinkSync(outsideDir, path.join(aliceOutputs, 'escape_parent'))
  // Leaf symlink traps inside outputs/
  fs.symlinkSync(outsideImg, path.join(aliceOutputs, 'sym_outside.jpg'))
  fs.symlinkSync(path.join(aliceOutputs, 'comfy_render_02.jpg'), path.join(aliceOutputs, 'sym_local.jpg'))
  // Corrupt image inside outputs/ for format validation
  const corruptOutputFile = path.join(aliceOutputs, 'corrupt_local.png')
  fs.writeFileSync(corruptOutputFile, Buffer.from('not-a-valid-png-file'))

  const snapshotDirTree = dir => {
    const out = []
    if (!fs.existsSync(dir)) return out
    const walk = (base, rel = '') => {
      const full = path.join(base, rel)
      for (const entry of fs.readdirSync(full, {withFileTypes: true})) {
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name
        const nextFull = path.join(base, nextRel)
        const st = fs.lstatSync(nextFull)
        out.push(`${st.isSymbolicLink() ? 'L' : st.isDirectory() ? 'D' : 'F'}:${nextRel}`)
        if (!st.isSymbolicLink() && st.isDirectory()) walk(base, nextRel)
      }
    }
    walk(dir)
    return out.sort()
  }

  const assertRefusedNoSideEffects = (payload, label) => {
    const beforeTask = l.task(aliceChild.id)
    const beforeOutputs = snapshotDirTree(aliceOutputs)
    const beforeReplyExists = fs.existsSync(path.join(aliceWs, 'REPLY.md'))
    const op = randomUUID()
    dropOutbox(root, {
      protocol: 1,
      task_id: aliceChild.id,
      operation_id: op,
      action: 'exec_complete',
      ...payload
    })
    mailbox.poll()
    const receipt = readReceipt(root, aliceChild.id, op)
    assert.equal(receipt.status, 'refused', `${label}: 回执必须被拒绝`)
    const afterTask = l.task(aliceChild.id)
    assert.equal(afterTask.status, beforeTask.status, `${label}: 拒绝后任务状态不得变化`)
    assert.equal(afterTask.run_id, beforeTask.run_id, `${label}: 拒绝后 run_id 不得变化`)
    assert.deepEqual(afterTask.artifacts, beforeTask.artifacts, `${label}: 拒绝后任务 artifacts 不得新增`)
    assert.deepEqual(snapshotDirTree(aliceOutputs), beforeOutputs, `${label}: 拒绝后 outputs 目录不得新增产物`)
    assert.equal(fs.existsSync(path.join(aliceWs, 'REPLY.md')), beforeReplyExists, `${label}: 拒绝后不得生成 REPLY.md`)
  }

  // Stale expected_event_id when explicitly supplied on exec_progress must be refused
  const staleProgOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: staleProgOp,
    expected_event_id: 0,
    action: 'exec_progress',
    detail: 'stale event id'
  })
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, staleProgOp).status, 'refused')

  const benignImgPayload = [{name: 'should-not-commit.png', data_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`}]

  // Negative 1: normal image outside task dir via absolute path -> refused, no new artifacts, status unchanged
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: [outsideImg]
  }, '目录外普通图片(绝对路径)')

  // Negative 2: normal image outside task dir via relative '..' traversal (both external & sibling inputs/)
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: [path.relative(aliceOutputs, outsidePng)]
  }, '目录外普通图片(..越界)')
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: ['../inputs/ref-card.png']
  }, '任务 inputs 目录(..越界)')

  // Negative 3: parent-directory symlink inside outputs/ escaping to outsideDir -> refused, no new artifacts, status unchanged
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: ['escape_parent/outside_secret.jpg']
  }, '经父级符号链接越界(子目录符号链接)')

  // Negative 4: leaf symlinks (outside target and inside target) -> refused, no new artifacts, status unchanged
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: ['sym_outside.jpg']
  }, '叶节点符号链接指向目录外')
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: ['sym_local.jpg']
  }, '叶节点符号链接指向目录内')

  // Negative 5: invalid image format inside outputs/ and corrupt PNG in base64 images -> refused, no new artifacts
  assertRefusedNoSideEffects({
    images: benignImgPayload,
    output_files: ['corrupt_local.png']
  }, '输出目录内非法图片格式')

  const fakePng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDRcorrupted-payload')
  ])
  assertRefusedNoSideEffects({
    images: [{name: 'fake.png', data_url: `data:image/png;base64,${fakePng.toString('base64')}`}]
  }, '损坏 base64 PNG')

  // Negative 6: outputs directory itself replaced by parent symlink to outsideDir on a dedicated 远端协同 task
  const symOutTask = l.tx(() => l.create({
    title: 'outputs 父级符号链接越界校验任务',
    lead: 'whale',
    assignee: 'alice',
    description: '验证 workspaces/<id>/outputs 为符号链接时必须拒绝',
    task_type: 'image'
  }))
  const symOutWs = path.join(root, 'workspaces', symOutTask.id)
  fs.mkdirSync(symOutWs, {recursive: true})
  fs.symlinkSync(outsideDir, path.join(symOutWs, 'outputs'))
  const beforeOutsideFiles = snapshotDirTree(outsideDir)
  const symOutOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: symOutTask.id,
    operation_id: symOutOp,
    action: 'exec_complete',
    images: benignImgPayload,
    output_files: ['outside_secret.jpg']
  })
  mailbox.poll()
  assert.equal(readReceipt(root, symOutTask.id, symOutOp).status, 'refused', 'outputs 目录本身为符号链接时必须拒绝')
  assert.equal(l.task(symOutTask.id).status, '已分派', '拒绝后任务状态应保持已分派不变')
  assert.deepEqual(l.task(symOutTask.id).artifacts, [], '拒绝后不应登记任何产物')
  assert.equal(fs.existsSync(path.join(symOutWs, 'REPLY.md')), false, '拒绝后不应写入 REPLY.md')
  assert.deepEqual(snapshotDirTree(outsideDir), beforeOutsideFiles, '拒绝后目录外目标不应被写入任何新文件')

  // Clean up local corrupt test fixture before valid completion
  fs.unlinkSync(corruptOutputFile)

  // Approve sibling cloudbase child first so alice auto_approve triggers parent -> 待验收!
  const cbRun = l.tx(() => l.begin(cbChild.id))
  l.tx(() => l.finish(cbChild.id, cbRun.run_id, {amount: null, artifacts: ['outputs/gen-01.png'], detail: '完成'}))
  d.review(cbChild.id, 'approve', '通过', 'admin')
  assert.equal(l.task(parent.id).status, '执行中')

  // 4) exec_complete with BOTH images (data_url) AND output_files (relative paths inside task outputs/) -> auto_approve -> parent 待验收!
  const compOp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: compOp,
    action: 'exec_complete',
    reply: 'ComfyUI SDXL 批生图已完成，共输出 3 张候选图。',
    detail: '远端协同 Kaggle T4x2 生成完成',
    images: [{name: 'gpu-hero-01.png', data_url: `data:image/png;base64,${PNG_BYTES_ALT.toString('base64')}`}],
    output_files: ['comfy_render_02.jpg', 'batch1/nested_render.png']
  })
  mailbox.poll()
  assert.equal(readReceipt(root, aliceChild.id, compOp).status, 'applied')

  const doneRemote = l.task(aliceChild.id)
  assert.equal(doneRemote.status, '已通过', 'auto_approve=true 的 远端协同 子任务完成后应自动验收通过')
  assert.ok(doneRemote.artifacts.includes('outputs/gpu-hero-01.png'))
  assert.ok(doneRemote.artifacts.includes('outputs/comfy_render_02.jpg'))
  assert.ok(doneRemote.artifacts.includes('outputs/batch1/nested_render.png'))
  assert.ok(doneRemote.artifacts.includes('inputs/ref-card.png'))
  assert.ok(doneRemote.artifacts.includes('REPLY.md'))
  assert.equal(doneRemote.artifacts.some(a => a.includes('escape_parent') || a.includes('sym_')), false)
  assert.equal(isValidPngBuffer(fs.readFileSync(path.join(aliceWs, 'outputs', 'gpu-hero-01.png'))), true)
  assert.equal(detectImageFormat(fs.readFileSync(path.join(aliceWs, 'outputs', 'comfy_render_02.jpg'))), 'jpeg')
  assert.equal(isValidPngBuffer(fs.readFileSync(path.join(aliceWs, 'outputs', 'batch1', 'nested_render.png'))), true)
  assert.match(fs.readFileSync(path.join(aliceWs, 'REPLY.md'), 'utf8'), /ComfyUI SDXL 批生图已完成/)

  const completedRun = l.db.prepare('SELECT * FROM task_runs WHERE id=?').get(retried.run_id)
  assert.equal(completedRun.state, 'settled')
  assert.equal(completedRun.outcome, 'complete')

  // Parent must now automatically transition to 待验收!
  assert.equal(l.task(parent.id).status, '待验收')
})

test('HTTP 端到端：/api/image-routes、POST /tasks/:id/fanout、POST /tasks fanout_channels、参考图继承、回滚与 远端协同 GPU 闭环', {timeout: 30000}, async t => {
  const root = makeTempRoot(t, 'hub-step2-http-')
  const hubPort = await freePort()
  const cbPort = await freePort()
  const cbKey = 'cb-step2-secret-key-999'
  const token = randomBytes(32).toString('hex')
  const ro = randomBytes(32).toString('hex')

  // Mock CloudBase image bridge
  const cbRequests = []
  const cbServer = http.createServer(async (req, res) => {
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({ok: true, env: 'step2-env', models: ['hy-image-v3.5-preview']}))
      return
    }
    if (req.url === '/usage.json' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({total_tokens: 42000}))
      return
    }
    if (req.url === '/v1/images/generations' && req.method === 'POST') {
      let raw = ''
      for await (const ch of req) raw += ch
      cbRequests.push(JSON.parse(raw))
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({data: [{b64_json: PNG_BYTES.toString('base64')}]}))
      return
    }
    res.writeHead(404)
    res.end()
  })
  cbServer.listen(cbPort, '127.0.0.1')
  await once(cbServer, 'listening')
  t.after(() => new Promise(resolve => cbServer.close(resolve)))

  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    token, port: hubPort, tailscaleIp: ''
  }), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({token: ro}), {mode: 0o600})

  const fixtureLedger = createAssetTestLedger(root)
  fixtureLedger.db.close()

  const hub = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {...process.env, HUB_HOME: root, AGENT_CONSOLE_MAGPIE_ENABLED: '0', CB_PORT: String(cbPort), CB_LOCAL_KEY: cbKey},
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
    return {status: res.status, headers: res.headers, json: () => res.json(), text: () => res.text(), bytes: async () => Buffer.from(await res.arrayBuffer())}
  }

  let ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await api('/health').then(r => r.status === 200, () => false)
    if (!ready) await sleep(50)
  }
  assert.ok(ready, 'Hub 应在超时前启动')

  // 1) GET /api/image-routes auth, strategies, and 400 on invalid strategy
  assert.equal((await api('/api/image-routes', {key: null})).status, 401)
  const rQuota = await api('/api/image-routes?strategy=quota_first', {key: ro})
  assert.equal(rQuota.status, 200)
  const rQuotaData = await rQuota.json()
  assert.equal(rQuotaData.strategy, 'quota_first')
  assert.equal(rQuotaData.recommended[0].channel, 'cloudbase-image')
  assert.ok(Array.isArray(rQuotaData.channels))

  const rGpu = await (await api('/api/image-routes?strategy=remote_gpu', {key: token})).json()
  assert.equal(rGpu.recommended[0].channel, 'alice')
  assert.equal(rGpu.recommended[0].gpu_target, 'kaggle-t4x2')

  const rArena = await (await api('/api/image-routes?strategy=arena&count=3', {key: ro})).json()
  assert.equal(rArena.count, 3)
  assert.equal(rArena.channels.length, 3)

  const rBad = await api('/api/image-routes?strategy=unknown_strat', {key: ro})
  assert.equal(rBad.status, 400)
  assert.equal((await rBad.json()).error, 'invalid_strategy')

  // 2) Create parent task + upload reference image + POST /tasks/:id/fanout
  const parent = await (await api('/tasks', {
    method: 'POST',
    body: {
      title: '多通道赛马海报错峰测试',
      description: '以参考图生成赛博朋克城市夜景海报',
      lead: 'whale',
      task_type: 'image',
      spec: {size: '1024x1024', count: 2}
    }
  })).json()
  const refDataUrl = `data:image/png;base64,${PNG_BYTES.toString('base64')}`
  const upRes = await api(`/tasks/${parent.id}/inputs`, {
    method: 'POST',
    body: {name: 'ref_hero.png', data_url: refDataUrl}
  })
  assert.equal(upRes.status, 200)

  // Auth & validation checks on /fanout
  assert.equal((await api(`/tasks/${parent.id}/fanout`, {method: 'POST', key: ro, body: {channels: ['cloudbase-image', 'alice']}})).status, 401)
  assert.equal((await api(`/tasks/${parent.id}/fanout`, {method: 'POST', key: token, origin: 'http://evil.invalid', body: {channels: ['cloudbase-image', 'alice']}})).status, 403)
  assert.equal((await api(`/tasks/${parent.id}/fanout`, {method: 'POST', body: {channels: ['cloudbase-image']}})).status, 400)
  assert.equal((await api(`/tasks/${parent.id}/fanout`, {method: 'POST', body: {channels: ['cloudbase-image', 'no-such-channel']}})).status, 400)
  assert.equal((await api(`/tasks/${randomUUID()}/fanout`, {method: 'POST', body: {channels: ['cloudbase-image', 'alice']}})).status, 404)

  // Execute fan-out across CloudBase + 远端协同 GPU with auto_approve_children: true
  const fanRes = await api(`/tasks/${parent.id}/fanout`, {
    method: 'POST',
    body: {
      channels: ['cloudbase-image', 'alice'],
      count_per_channel: 2,
      auto_approve_children: true,
      start_now: true
    }
  })
  assert.equal(fanRes.status, 200)
  const fanData = await fanRes.json()
  assert.equal(fanData.ok, true)
  assert.equal(fanData.parent_id, parent.id)
  assert.equal(fanData.children.length, 2)
  assert.equal(fanData.task.status, '执行中')

  // Second fan-out on already-split parent must fail with 409
  assert.equal((await api(`/tasks/${parent.id}/fanout`, {method: 'POST', body: {channels: ['cloudbase-image', 'alice']}})).status, 409)

  const cbChild = fanData.children.find(c => c.assignee === 'cloudbase-image')
  const aliceChild = fanData.children.find(c => c.assignee === 'alice')
  assert.ok(cbChild && aliceChild)
  assert.equal(cbChild.task_type, 'image')
  assert.equal(cbChild.spec.count, 2)
  assert.equal(cbChild.spec.channel, 'cloudbase-image')
  assert.equal(cbChild.spec.fanout_parent, parent.id)
  assert.equal(cbChild.spec.reference_image, 'inputs/ref_hero.png')
  assert.ok(cbChild.artifacts.includes('inputs/ref_hero.png'))

  assert.equal(aliceChild.spec.channel, 'alice')
  assert.equal(aliceChild.spec.gpu_target, 'kaggle-t4x2')
  assert.equal(aliceChild.spec.reference_image, 'inputs/ref_hero.png')
  assert.ok(aliceChild.artifacts.includes('inputs/ref_hero.png'))
  assert.equal(aliceChild.status, '执行中')

  // Verify 远端协同 inbox immediately projected with input_files & gpu_hint
  const aliceInboxPath = path.join(root, 'alice-inbox', `${aliceChild.id}.json`)
  assert.equal(fs.existsSync(aliceInboxPath), true, '远端协同 子任务应立即投递到 alice-inbox')
  const aliceInbox = JSON.parse(fs.readFileSync(aliceInboxPath, 'utf8'))
  assert.equal(aliceInbox.gpu_hint, 'kaggle-t4x2')
  assert.equal(aliceInbox.input_files.length, 1)
  assert.equal(aliceInbox.input_files[0].name, 'ref_hero.png')

  // Wait for CloudBase child to finish and auto-approve
  let cbDone = null
  for (let i = 0; i < 100; i++) {
    const cur = await (await api(`/tasks/${cbChild.id}`)).json()
    if (cur.status === '已通过') { cbDone = cur; break }
    await sleep(50)
  }
  assert.ok(cbDone, 'CloudBase 子任务应完成并自动通过')
  assert.equal(cbRequests.length, 2)
  assert.equal(cbRequests[0].image, refDataUrl, 'CloudBase 子任务必须携带继承的参考图')
  assert.deepEqual(cbDone.artifacts.filter(f => f.startsWith('outputs/')), ['outputs/gen-01.png', 'outputs/gen-02.png'])

  // Drive 远端协同 child through exec_ack -> exec_progress -> exec_complete via outbox + /wake
  const opAck = randomUUID()
  dropOutbox(root, {protocol: 1, task_id: aliceChild.id, operation_id: opAck, action: 'exec_ack', worker: 'kaggle-t4x2'})
  await api('/wake', {method: 'POST', body: {}})
  assert.equal(readReceipt(root, aliceChild.id, opAck).status, 'applied')

  const opProg = randomUUID()
  dropOutbox(root, {protocol: 1, task_id: aliceChild.id, operation_id: opProg, action: 'exec_progress', percent: 80, detail: '渲染完成 80%'})
  await api('/wake', {method: 'POST', body: {}})
  assert.equal(readReceipt(root, aliceChild.id, opProg).status, 'applied')

  // Outside image path in output_files must be refused in E2E flow without changing task state
  const outsideGpuFile = path.join(root, 'outside-remote-gpu-render.png')
  fs.writeFileSync(outsideGpuFile, PNG_BYTES_ALT)
  const opBadComp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: opBadComp,
    action: 'exec_complete',
    output_files: [outsideGpuFile]
  })
  await api('/wake', {method: 'POST', body: {}})
  assert.equal(readReceipt(root, aliceChild.id, opBadComp).status, 'refused')
  assert.equal((await (await api(`/tasks/${aliceChild.id}`)).json()).status, '执行中')

  // Valid relative output_files inside task outputs/ succeeds
  const aliceChildOutputs = path.join(root, 'workspaces', aliceChild.id, 'outputs')
  fs.mkdirSync(aliceChildOutputs, {recursive: true})
  fs.writeFileSync(path.join(aliceChildOutputs, 'remote-gpu-render.png'), PNG_BYTES_ALT)
  const opComp = randomUUID()
  dropOutbox(root, {
    protocol: 1,
    task_id: aliceChild.id,
    operation_id: opComp,
    action: 'exec_complete',
    reply: '远端协同 Kaggle T4x2 出图完成',
    images: [{name: 'alice-v1.png', data_url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`}],
    output_files: ['remote-gpu-render.png']
  })
  await api('/wake', {method: 'POST', body: {}})
  assert.equal(readReceipt(root, aliceChild.id, opComp).status, 'applied')

  // Verify 远端协同 child passed AND parent automatically transitioned to 待验收 with children array visible!
  const parentAfter = await (await api(`/tasks/${parent.id}`)).json()
  assert.equal(parentAfter.status, '待验收', '所有赛马子任务自动通过后母任务必须转待验收')
  assert.equal(parentAfter.children.length, 2)

  // Read-only detail API also exposes children & raw child images for Arena comparison gallery
  const roParent = await (await api(`/api/dashboard/tasks/${parent.id}`, {key: ro})).json()
  assert.equal(roParent.children.length, 2)
  const roRemoteChild = roParent.children.find(c => c.id === aliceChild.id)
  assert.ok(roRemoteChild.artifacts.includes('outputs/alice-v1.png'))
  assert.ok(roRemoteChild.artifacts.includes('outputs/remote-gpu-render.png'))
  const rawRemoteImg = await api(`/api/dashboard/tasks/${aliceChild.id}/raw?name=${encodeURIComponent('outputs/alice-v1.png')}`, {key: ro})
  assert.equal(rawRemoteImg.status, 200)
  assert.deepEqual(await rawRemoteImg.bytes(), PNG_BYTES)

  // 3) POST /tasks direct creation with fanout_channels + reference_data_url
  // Invalid fanout_channels rejected cleanly with 400 without creating orphan task
  const countBeforeBad = (await (await api('/tasks')).json()).length
  assert.equal((await api('/tasks', {
    method: 'POST',
    body: {title: '非法扇出', description: '单路应失败', fanout_channels: ['cloudbase-image']}
  })).status, 400)
  assert.equal((await (await api('/tasks')).json()).length, countBeforeBad)

  const directFan = await api('/tasks', {
    method: 'POST',
    body: {
      title: '一键新建并赛马扇出',
      description: '带参考图直接扇出双通道',
      lead: 'whale',
      fanout_channels: ['cloudbase-image', 'alice'],
      count_per_channel: 1,
      reference_name: 'sketch.png',
      reference_data_url: refDataUrl,
      start_now: false
    }
  })
  assert.equal(directFan.status, 200)
  const directData = await directFan.json()
  assert.equal(directData.ok, true)
  assert.equal(directData.status, '执行中')
  assert.equal(directData.children.length, 2)
  for (const child of directData.children) {
    assert.equal(child.status, '已分派', 'start_now=false 时子任务应保持已分派')
    assert.equal(child.spec.reference_image, 'inputs/sketch.png')
    assert.equal(child.spec.fanout_channels, undefined, '禁止子任务继承 fanout_channels 防止递归扇出')
    assert.equal(fs.existsSync(path.join(root, 'workspaces', child.id, 'inputs', 'sketch.png')), true)
  }

  // 4) Rollback check: parent with symlinked inputs/ directory fails copy -> rolls back split atomically
  const rbParent = await (await api('/tasks', {
    method: 'POST',
    body: {title: '扇出回滚测试', description: '模拟非法符号链接 inputs 目录触发回滚', lead: 'whale'}
  })).json()
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-inputs-'))
  t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}))
  fs.mkdirSync(path.join(root, 'workspaces', rbParent.id), {recursive: true})
  fs.symlinkSync(outsideDir, path.join(root, 'workspaces', rbParent.id, 'inputs'))
  const rbRes = await api(`/tasks/${rbParent.id}/fanout`, {
    method: 'POST',
    body: {channels: ['cloudbase-image', 'alice']}
  })
  assert.equal(rbRes.status, 409)
  const rbAfter = await (await api(`/tasks/${rbParent.id}`)).json()
  assert.equal(rbAfter.status, '待拆解', '回滚后母任务应恢复原始状态')
  assert.equal(rbAfter.children, undefined, '回滚后不应残留孤儿子任务')

  // 5) Dashboard HTML & JS expose Arena fan-out controls and comparison gallery
  const html = await (await api('/dashboard', {key: null})).text()
  assert.match(html, /id="c-arena-bar"/)
  assert.match(html, /class="arena-channel-cb"/)
  const js = await (await api('/dashboard.js', {key: null})).text()
  assert.match(js, /renderArenaComparisonGallery/)
  assert.match(js, /多通道对比画廊/)
  assert.match(js, /fanout_channels/)
})
