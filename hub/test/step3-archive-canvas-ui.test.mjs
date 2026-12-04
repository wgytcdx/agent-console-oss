import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import zlib from 'node:zlib'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes, randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {
  ARCHIVE_CATEGORIES,
  archiveTaskMedia,
  buildCanvasHandoff,
  ensureMediaArchives,
  formatArchiveFilename,
  listTaskArchives,
  resolveArchiveRoot
} from '../src/media-archive.mjs'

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

const PNG_A = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 10, 120, 240]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const PNG_B = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 230, 60, 20]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const PNG_C = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 40, 180, 90]))),
  makePngChunk('IEND', Buffer.alloc(0))
])

const JPG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z',
  'base64'
)

function makeTempRoot(t, prefix = 'hub-step3-') {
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

function writeTaskFile(hubRoot, taskId, relPath, bytes) {
  const full = path.join(hubRoot, 'workspaces', taskId, relPath)
  fs.mkdirSync(path.dirname(full), {recursive: true})
  fs.writeFileSync(full, bytes)
  return full
}

function registerArtifacts(ledger, taskId, artifacts) {
  ledger.db.prepare('UPDATE tasks SET artifacts=? WHERE id=?').run(JSON.stringify(artifacts), taskId)
}

test('formatArchiveFilename 严格生成四段命名、安全清洗非法字符并保留合法版本号点号', () => {
  assert.deepEqual(ARCHIVE_CATEGORIES, ['生活', '工作'])

  // Standard canonical example from spec
  assert.equal(
    formatArchiveFilename({
      dateStr: '2026-11-25',
      model: 'hy-image-v3.5',
      scene: '春季海报-主视觉',
      seq: 1,
      ext: 'png'
    }),
    '2026-11-25_hy-image-v3.5_春季海报-主视觉_01.png'
  )

  // Sanitize path separators, reserved punctuation, control chars, `..`, spaces, and inner underscores
  const cleaned = formatArchiveFilename({
    dateStr: '2026-11-25T12:34:56.000Z',
    model: 'hy_image/v3.5:preview*beta',
    scene: '../../春季_海报?"<>|\x00\x1f\\主视觉...定稿',
    seq: 7,
    ext: '.JPG'
  })
  assert.equal(cleaned, '2026-11-25_hy-image-v3.5-preview-beta_春季-海报-主视觉-定稿_07.jpg')
  const stem = cleaned.slice(0, cleaned.lastIndexOf('.'))
  assert.equal(stem.split('_').length, 4, '下划线仅可作为四段分隔符')
  assert.equal(cleaned.includes('..'), false)
  assert.equal(/[\/\\:*?"<>|\x00-\x1f\x7f]/.test(cleaned), false)

  // Seq padding >= 2 digits, including 2-digit and 3-digit numbers
  assert.equal(formatArchiveFilename({dateStr: '2026-11-25', model: 'sdxl', scene: '封面', seq: 12, ext: 'webp'}), '2026-11-25_sdxl_封面_12.webp')
  assert.equal(formatArchiveFilename({dateStr: '2026-11-25', model: 'sdxl', scene: '封面', seq: 105, ext: 'png'}), '2026-11-25_sdxl_封面_105.png')

  // Fallback when sanitized segments become empty
  assert.equal(formatArchiveFilename({dateStr: '2026-11-25', model: '///..', scene: '   ***   ', seq: 1, ext: ''}), '2026-11-25_model_未命名_01.png')

  // Invalid seq throws 400
  assert.throws(() => formatArchiveFilename({dateStr: '2026-11-25', model: 'm', scene: 's', seq: 0, ext: 'png'}), {status: 400})
  assert.throws(() => formatArchiveFilename({dateStr: '2026-11-25', model: 'm', scene: 's', seq: -3, ext: 'png'}), {status: 400})
  assert.throws(() => formatArchiveFilename({dateStr: '2026-11-25', model: 'm', scene: 's', seq: 1.5, ext: 'png'}), {status: 400})

  // resolveArchiveRoot priority: explicit > cfg.archiveDir > ~/AgentConsoleArchive
  assert.equal(resolveArchiveRoot({archiveDir: '/tmp/cfg-dir'}, '/tmp/override-dir'), path.resolve('/tmp/override-dir'))
  assert.equal(resolveArchiveRoot({archiveDir: '/tmp/cfg-dir'}), path.resolve('/tmp/cfg-dir'))
  assert.equal(resolveArchiveRoot(null), path.join(os.homedir(), 'AgentConsoleArchive'))
})

test('archiveTaskMedia 支持母子任务选片归档、自动顺延防覆盖、分类校验、软链/越权拦截与事件落账', t => {
  const hubRoot = makeTempRoot(t, 'hub-step3-arch-')
  const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-step3-dest-'))
  t.after(() => fs.rmSync(archiveRoot, {recursive: true, force: true}))

  const ledger = new Ledger(hubRoot)
  t.after(() => ledger.db.close())
  ensureMediaArchives(ledger.db)

  // Verify SQLite schema columns match spec exactly
  const cols = ledger.db.prepare('PRAGMA table_info(media_archives)').all().map(c => c.name)
  assert.deepEqual(cols, [
    'id', 'task_id', 'source_task_id', 'source_artifact', 'category',
    'model_tag', 'scene_slug', 'seq', 'file_name', 'archived_path', 'created_at'
  ])

  // Create parent task + 2 direct fanout children + 1 grandchild + 1 unrelated task
  const parent = ledger.tx(() => ledger.create({
    title: '春季海报主视觉',
    description: '生成多通道春季海报方案',
    lead: 'whale',
    task_type: 'image'
  }))
  ledger.tx(() => ledger.split(parent.id, [
    {title: 'CloudBase 通道', lead: 'whale', assignee: 'cloudbase-image', task_type: 'image', spec: {channel: 'cloudbase-image', model: 'hy-image-v3.5'}},
    {title: '远端协同 GPU 通道', lead: 'whale', assignee: 'alice', task_type: 'image', spec: {channel: 'alice', model: 'sdxl-turbo'}}
  ], 'admin'))
  const [cbChild, aliceChild] = ledger.children(parent.id).map(c => ledger.task(c.id))

  // Grandchild under cbChild (NOT a direct child of parent!)
  ledger.tx(() => ledger.split(cbChild.id, [
    {title: '孙子任务', lead: 'whale', assignee: 'cloudbase-image', task_type: 'image'}
  ], 'admin'))
  const [grandChild] = ledger.children(cbChild.id).map(c => ledger.task(c.id))

  // Unrelated task
  const otherTask = ledger.tx(() => ledger.create({
    title: '无关任务',
    description: '其他任务的隐私图片',
    assignee: 'cloudbase-image',
    task_type: 'image'
  }))

  // Write valid image files and register in artifacts
  writeTaskFile(hubRoot, parent.id, 'outputs/parent-01.png', PNG_A)
  registerArtifacts(ledger, parent.id, ['outputs/parent-01.png', 'REPLY.md'])
  writeTaskFile(hubRoot, parent.id, 'REPLY.md', Buffer.from('# report\n'))

  writeTaskFile(hubRoot, cbChild.id, 'outputs/gen-01.png', PNG_C)
  writeTaskFile(hubRoot, cbChild.id, 'outputs/gen-02.png', PNG_B)
  writeTaskFile(hubRoot, cbChild.id, 'outputs/unregistered.png', PNG_A)
  registerArtifacts(ledger, cbChild.id, ['outputs/gen-01.png', 'outputs/gen-02.png', 'inputs/ref.png'])
  writeTaskFile(hubRoot, cbChild.id, 'inputs/ref.png', PNG_A)

  writeTaskFile(hubRoot, aliceChild.id, 'outputs/gpu-01.jpg', JPG_BYTES)
  registerArtifacts(ledger, aliceChild.id, ['outputs/gpu-01.jpg'])

  writeTaskFile(hubRoot, grandChild.id, 'outputs/grand-01.png', PNG_A)
  registerArtifacts(ledger, grandChild.id, ['outputs/grand-01.png'])

  writeTaskFile(hubRoot, otherTask.id, 'outputs/secret-01.png', PNG_B)
  registerArtifacts(ledger, otherTask.id, ['outputs/secret-01.png'])

  const fixedDate = new Date('2026-11-25T10:00:00.000Z')

  // 1) Invalid category -> 400
  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [{artifact: 'outputs/parent-01.png'}],
    category: '其他', date: fixedDate
  }), {status: 400, code: 'E_ARCHIVE_CATEGORY'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [{artifact: 'outputs/parent-01.png'}],
    category: '../工作', date: fixedDate
  }), {status: 400, code: 'E_ARCHIVE_CATEGORY'})

  // 2) Pre-place an existing file at seq 01 to verify auto-increment without overwriting!
  const workDir = path.join(archiveRoot, '工作')
  fs.mkdirSync(workDir, {recursive: true})
  const preExistingPath = path.join(workDir, '2026-11-25_hy-image-v3.5_春季海报-主视觉_01.png')
  const sentinelBytes = Buffer.from('DO-NOT-OVERWRITE-ORIGINAL-ARCHIVE-01')
  fs.writeFileSync(preExistingPath, sentinelBytes)

  // Archive parent + 2 direct children selections into 「工作」
  const archived1 = archiveTaskMedia(ledger, {
    hubRoot,
    archiveRoot,
    taskId: parent.id,
    selections: [
      {artifact: 'outputs/parent-01.png', model: 'hy-image-v3.5'}, // omitted source_task_id defaults to parent.id
      {source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'},
      {source_task_id: aliceChild.id, artifact: 'outputs/gpu-01.jpg'}
    ],
    category: '工作',
    scene: '春季海报_主视觉',
    date: fixedDate
  })

  assert.equal(archived1.length, 3)
  // Pre-existing file at 01 MUST NOT be overwritten!
  assert.deepEqual(fs.readFileSync(preExistingPath), sentinelBytes)
  // Auto-incremented to 02 and 03 for hy-image-v3.5, and 01 for sdxl-turbo (.jpg)
  assert.equal(archived1[0].file_name, '2026-11-25_hy-image-v3.5_春季海报-主视觉_02.png')
  assert.equal(archived1[0].seq, 2)
  assert.equal(archived1[0].source_task_id, parent.id)
  assert.equal(archived1[1].file_name, '2026-11-25_hy-image-v3.5_春季海报-主视觉_03.png')
  assert.equal(archived1[1].seq, 3)
  assert.equal(archived1[1].source_task_id, cbChild.id)
  assert.equal(archived1[2].file_name, '2026-11-25_sdxl-turbo_春季海报-主视觉_01.jpg')
  assert.equal(archived1[2].seq, 1)
  assert.equal(archived1[2].source_task_id, aliceChild.id)

  // Verify copied bytes match source files
  assert.deepEqual(fs.readFileSync(archived1[0].archived_path), PNG_A)
  assert.deepEqual(fs.readFileSync(archived1[1].archived_path), PNG_C)
  assert.deepEqual(fs.readFileSync(archived1[2].archived_path), JPG_BYTES)

  // Re-archiving the exact same selection (identical MD5) into 「工作」 skips creating duplicate files and explains in result!
  const dupRepeat = archiveTaskMedia(ledger, {
    hubRoot,
    archiveRoot,
    taskId: parent.id,
    selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'}],
    category: '工作',
    scene: '春季海报_主视觉',
    date: fixedDate
  })
  assert.equal(dupRepeat.length, 0)
  assert.equal(dupRepeat.skipped_count, 1)
  assert.equal(dupRepeat.skipped[0].reason, 'duplicate_md5')
  assert.equal(dupRepeat.skipped[0].existing_file_name, '2026-11-25_hy-image-v3.5_春季海报-主视觉_03.png')
  assert.match(dupRepeat.message, /MD5.*跳过/)

  // Cross-task MD5 dedup: another unrelated task archiving a file with identical bytes (PNG_A) into 「工作」 MUST be skipped!
  const crossTask = ledger.tx(() => ledger.create({
    title: '跨任务 MD5 去重验证',
    description: '与前序任务相同内容的文件不重复落盘',
    assignee: 'cloudbase-image',
    task_type: 'image'
  }))
  writeTaskFile(hubRoot, crossTask.id, 'outputs/copy-of-a.png', PNG_A)
  writeTaskFile(hubRoot, crossTask.id, 'outputs/copy-of-a-2.png', PNG_A)
  const diskOnlyBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 99, 111, 222]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  fs.writeFileSync(path.join(workDir, '2026-11-20_legacy_manual_01.png'), diskOnlyBytes)
  writeTaskFile(hubRoot, crossTask.id, 'outputs/matches-disk-only.png', diskOnlyBytes)
  const batchDupBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    makePngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 12, 34, 56]))),
    makePngChunk('IEND', Buffer.alloc(0))
  ])
  writeTaskFile(hubRoot, crossTask.id, 'outputs/fresh-1.png', batchDupBytes)
  writeTaskFile(hubRoot, crossTask.id, 'outputs/fresh-2.png', batchDupBytes)
  registerArtifacts(ledger, crossTask.id, [
    'outputs/copy-of-a.png',
    'outputs/copy-of-a-2.png',
    'outputs/matches-disk-only.png',
    'outputs/fresh-1.png',
    'outputs/fresh-2.png'
  ])
  const crossRes = archiveTaskMedia(ledger, {
    hubRoot,
    archiveRoot,
    taskId: crossTask.id,
    selections: [
      {artifact: 'outputs/copy-of-a.png'},
      {artifact: 'outputs/matches-disk-only.png'},
      {artifact: 'outputs/fresh-1.png'},
      {artifact: 'outputs/fresh-2.png'}
    ],
    category: '工作',
    scene: '跨任务去重',
    date: fixedDate
  })
  assert.equal(crossRes.length, 1, '仅应写入 1 份新内容文件（跨任务重复、磁盘存量重复、同批重复均应跳过）')
  assert.equal(crossRes.skipped_count, 3)
  assert.equal(crossRes.skipped[0].existing_file_name, '2026-11-25_hy-image-v3.5_春季海报-主视觉_02.png')
  assert.equal(crossRes.skipped[1].existing_file_name, '2026-11-20_legacy_manual_01.png')
  assert.equal(crossRes.skipped[2].existing_file_name, crossRes[0].file_name)

  // Archive again into 「生活」 category
  const archived2 = archiveTaskMedia(ledger, {
    hubRoot,
    archiveRoot,
    taskId: parent.id,
    selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-02.png'}],
    category: '生活',
    model: 'hy-image-v3.5',
    scene: '周末摄影',
    date: fixedDate
  })
  assert.equal(archived2.length, 1)
  assert.equal(archived2[0].category, '生活')
  assert.equal(archived2[0].file_name, '2026-11-25_hy-image-v3.5_周末摄影_01.png')
  assert.ok(archived2[0].archived_path.startsWith(path.join(fs.realpathSync(archiveRoot), '生活') + path.sep))
  assert.deepEqual(fs.readFileSync(archived2[0].archived_path), PNG_B)

  // Verify DB records & task events
  const listed = listTaskArchives(ledger.db, parent.id)
  assert.equal(listed.length, 4)
  const events = ledger.events(parent.id)
  const archEvents = events.filter(e => e.event === '已归档选片')
  assert.equal(archEvents.length, 2)
  assert.match(archEvents[0].detail, /归档 3 张至「工作」/)
  assert.match(archEvents[1].detail, /归档 1 张至「生活」/)

  // 3) Security: unrelated task and grandchild task MUST be blocked (and atomic: valid first item not written!)
  const countBeforeSec = listTaskArchives(ledger.db, parent.id).length
  const workFilesBefore = fs.readdirSync(workDir).sort()

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [
      {source_task_id: cbChild.id, artifact: 'outputs/gen-02.png'},
      {source_task_id: otherTask.id, artifact: 'outputs/secret-01.png'}
    ],
    category: '工作', scene: '越权测试', date: fixedDate
  }), {status: 403, code: 'E_MEDIA_NOT_OWNED'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [{source_task_id: grandChild.id, artifact: 'outputs/grand-01.png'}],
    category: '工作', scene: '孙子任务越权', date: fixedDate
  }), {status: 403, code: 'E_MEDIA_NOT_OWNED'})

  assert.equal(listTaskArchives(ledger.db, parent.id).length, countBeforeSec)
  assert.deepEqual(fs.readdirSync(workDir).sort(), workFilesBefore, '越权拦截后不得写入任何部分归档文件')

  // 4) Security: unregistered file, non-image file, traversal, symlink leaf, symlink parent, hardlink
  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: cbChild.id,
    selections: [{artifact: 'outputs/unregistered.png'}],
    category: '工作', date: fixedDate
  }), {status: 404, code: 'E_ARTIFACT_NOT_FOUND'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [{artifact: 'REPLY.md'}],
    category: '工作', date: fixedDate
  }), {status: 415, code: 'E_UNSUPPORTED_MEDIA'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: parent.id,
    selections: [{artifact: '../other/secret.png'}],
    category: '工作', date: fixedDate
  }), {status: 400, code: 'E_INVALID_ARTIFACT'})

  // Symlink leaf trap
  const outsideFile = path.join(hubRoot, 'outside-secret.png')
  fs.writeFileSync(outsideFile, PNG_B)
  const symTask = ledger.tx(() => ledger.create({title: '软链拦截测试', description: 'test', assignee: 'cloudbase-image', task_type: 'image'}))
  const symWsOut = path.join(hubRoot, 'workspaces', symTask.id, 'outputs')
  fs.mkdirSync(symWsOut, {recursive: true})
  fs.symlinkSync(outsideFile, path.join(symWsOut, 'sym-leaf.png'))
  fs.linkSync(outsideFile, path.join(symWsOut, 'hardlink.png'))
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-step3-out-'))
  t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(outsideDir, 'escaped.png'), PNG_B)
  fs.symlinkSync(outsideDir, path.join(symWsOut, 'sym-dir'))
  registerArtifacts(ledger, symTask.id, ['outputs/sym-leaf.png', 'outputs/hardlink.png', 'outputs/sym-dir/escaped.png'])

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: symTask.id,
    selections: [{artifact: 'outputs/sym-leaf.png'}],
    category: '工作', date: fixedDate
  }), {status: 403, code: 'E_SYMLINK_FORBIDDEN'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: symTask.id,
    selections: [{artifact: 'outputs/sym-dir/escaped.png'}],
    category: '工作', date: fixedDate
  }), {status: 403, code: 'E_SYMLINK_FORBIDDEN'})

  assert.throws(() => archiveTaskMedia(ledger, {
    hubRoot, archiveRoot, taskId: symTask.id,
    selections: [{artifact: 'outputs/hardlink.png'}],
    category: '工作', date: fixedDate
  }), {status: 403, code: 'E_INVALID_FILE'})

  // 5) buildCanvasHandoff aggregates parent + direct children output images and excludes inputs/
  const handoff = buildCanvasHandoff(ledger, {
    taskId: parent.id,
    baseOrigin: 'http://127.0.0.1:42861',
    canvasUrl: 'http://127.0.0.1:3000'
  })
  assert.equal(handoff.canvas_url, 'http://127.0.0.1:3000')
  assert.equal(handoff.task_id, parent.id)
  assert.equal(handoff.title, '春季海报主视觉')
  assert.equal(handoff.prompt, '生成多通道春季海报方案')
  assert.equal(handoff.launch_url, `http://127.0.0.1:3000/?source=agent-console&task=${parent.id}`)
  // 1 parent output + 2 cbChild outputs + 1 aliceChild output = 4 (cbChild inputs/ref.png excluded!)
  assert.equal(handoff.images.length, 4)
  assert.equal(handoff.images.some(img => img.artifact.startsWith('inputs/')), false)
  const aliceImg = handoff.images.find(img => img.source_task_id === aliceChild.id)
  assert.deepEqual(aliceImg, {
    source_task_id: aliceChild.id,
    artifact: 'outputs/gpu-01.jpg',
    channel: 'alice',
    raw_url: `http://127.0.0.1:42861/api/dashboard/tasks/${aliceChild.id}/raw?name=${encodeURIComponent('outputs/gpu-01.jpg')}`
  })
})

test('HTTP 端到端：archive-media/archives/canvas-handoff 双前缀路由鉴权与看板收口 DOM 断言', {timeout: 30000}, async t => {
  const hubRoot = makeTempRoot(t, 'hub-step3-http-')
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-step3-http-arch-'))
  t.after(() => fs.rmSync(archiveDir, {recursive: true, force: true}))

  const hubPort = await freePort()
  const token = randomBytes(32).toString('hex')
  const ro = randomBytes(32).toString('hex')

  fs.writeFileSync(path.join(hubRoot, 'config.json'), JSON.stringify({
    token, port: hubPort, tailscaleIp: '', archiveDir
  }), {mode: 0o600})
  fs.writeFileSync(path.join(hubRoot, 'data', 'dashboard-auth.json'), JSON.stringify({token: ro}), {mode: 0o600})

  // Seed parent + fanout children + unrelated task directly in SQLite before starting server
  const seedLedger = new Ledger(hubRoot)
  const parent = seedLedger.tx(() => seedLedger.create({
    title: '冬季雪景海报 ' + token,
    description: '生成高质感冬季雪景主视觉海报 ' + ro,
    lead: 'whale',
    task_type: 'image'
  }))
  seedLedger.tx(() => seedLedger.split(parent.id, [
    {title: 'CloudBase 通道', lead: 'whale', assignee: 'cloudbase-image', task_type: 'image', spec: {channel: 'cloudbase-image', model: 'hy-image-v3.5'}},
    {title: '远端协同 GPU 通道', lead: 'whale', assignee: 'alice', task_type: 'image', spec: {channel: 'alice', model: 'flux-dev'}}
  ], 'admin'))
  const [cbChild, aliceChild] = seedLedger.children(parent.id).map(c => seedLedger.task(c.id))
  const otherTask = seedLedger.tx(() => seedLedger.create({
    title: '外部无关任务', description: '越权测试用', assignee: 'cloudbase-image', task_type: 'image'
  }))

  writeTaskFile(hubRoot, cbChild.id, 'outputs/gen-01.png', PNG_A)
  writeTaskFile(hubRoot, cbChild.id, 'inputs/ref.png', PNG_A)
  registerArtifacts(seedLedger, cbChild.id, ['outputs/gen-01.png', 'inputs/ref.png'])

  writeTaskFile(hubRoot, aliceChild.id, 'outputs/gpu-01.png', PNG_B)
  registerArtifacts(seedLedger, aliceChild.id, ['outputs/gpu-01.png'])

  writeTaskFile(hubRoot, otherTask.id, 'outputs/other-01.png', PNG_B)
  registerArtifacts(seedLedger, otherTask.id, ['outputs/other-01.png'])
  seedLedger.db.close()

  const hub = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: {...process.env, HUB_HOME: hubRoot},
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
    return {
      status: res.status,
      headers: res.headers,
      json: () => res.json(),
      text: () => res.text(),
      bytes: async () => Buffer.from(await res.arrayBuffer())
    }
  }

  let ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await api('/health').then(r => r.status === 200, () => false)
    if (!ready) await sleep(50)
  }
  assert.ok(ready, 'Hub 应在超时前启动')

  // 1) POST /tasks/:id/archive-media auth, origin, validation & cross-task protection
  assert.equal((await api(`/tasks/${parent.id}/archive-media`, {method: 'POST', key: null, body: {selections: []}})).status, 401)
  assert.equal((await api(`/tasks/${parent.id}/archive-media`, {method: 'POST', key: ro, body: {selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'}]}})).status, 401)
  assert.equal((await api(`/tasks/${parent.id}/archive-media`, {method: 'POST', key: token, origin: 'http://evil.invalid', body: {selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'}]}})).status, 403)
  assert.equal((await api(`/tasks/${randomUUID()}/archive-media`, {method: 'POST', body: {selections: [{artifact: 'outputs/a.png'}]}})).status, 404)
  assert.equal((await api(`/tasks/${parent.id}/archive-media`, {method: 'POST', body: {category: '非法目录', selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'}]}})).status, 400)
  assert.equal((await api(`/tasks/${parent.id}/archive-media`, {method: 'POST', body: {category: '工作', selections: [{source_task_id: otherTask.id, artifact: 'outputs/other-01.png'}]}})).status, 403)

  // Valid archive-media request
  const archRes = await api(`/tasks/${parent.id}/archive-media`, {
    method: 'POST',
    body: {
      category: '工作',
      scene: '冬季雪景-主视觉',
      date: '2026-11-25',
      selections: [
        {source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'},
        {source_task_id: aliceChild.id, artifact: 'outputs/gpu-01.png'}
      ]
    }
  })
  assert.equal(archRes.status, 200)
  const archData = await archRes.json()
  assert.equal(archData.ok, true)
  assert.equal(archData.count, 2)
  assert.equal(archData.archived[0].file_name, '2026-11-25_hy-image-v3.5_冬季雪景-主视觉_01.png')
  assert.equal(archData.archived[1].file_name, '2026-11-25_flux-dev_冬季雪景-主视觉_01.png')
  assert.deepEqual(fs.readFileSync(archData.archived[0].archived_path), PNG_A)
  assert.deepEqual(fs.readFileSync(archData.archived[1].archived_path), PNG_B)

  // Second call on identical artifact content skips by MD5 without creating a duplicate _02 file!
  const archRes2 = await api(`/tasks/${parent.id}/archive-media`, {
    method: 'POST',
    body: {
      category: '工作',
      scene: '冬季雪景-主视觉',
      date: '2026-11-25',
      selections: [{source_task_id: cbChild.id, artifact: 'outputs/gen-01.png'}]
    }
  })
  assert.equal(archRes2.status, 200)
  const archData2 = await archRes2.json()
  assert.equal(archData2.count, 0)
  assert.equal(archData2.skipped_count, 1)
  assert.equal(archData2.skipped[0].existing_file_name, '2026-11-25_hy-image-v3.5_冬季雪景-主视觉_01.png')
  assert.match(archData2.message, /MD5.*跳过/)
  assert.equal(fs.existsSync(path.join(archiveDir, '工作', '2026-11-25_hy-image-v3.5_冬季雪景-主视觉_02.png')), false)

  // 2) GET /tasks/:id/archives & GET /api/dashboard/tasks/:id/archives
  assert.equal((await api(`/tasks/${parent.id}/archives`, {key: null})).status, 401)
  assert.equal((await api(`/tasks/${parent.id}/archives`, {key: ro})).status, 401)
  assert.equal((await api(`/tasks/${randomUUID()}/archives`, {key: token})).status, 404)
  const execArchives = await (await api(`/tasks/${parent.id}/archives`, {key: token})).json()
  assert.equal(execArchives.ok, true)
  assert.equal(execArchives.items.length, 2)

  assert.equal((await api(`/api/dashboard/tasks/${parent.id}/archives`, {key: null})).status, 401)
  assert.equal((await api(`/api/dashboard/tasks/${randomUUID()}/archives`, {key: ro})).status, 404)
  const roArchives = await (await api(`/api/dashboard/tasks/${parent.id}/archives`, {key: ro})).json()
  assert.equal(roArchives.ok, true)
  assert.equal(roArchives.items.length, 2)

  // 3) GET /tasks/:id/canvas-handoff & GET /api/dashboard/tasks/:id/canvas-handoff
  assert.equal((await api(`/tasks/${parent.id}/canvas-handoff`, {key: ro})).status, 401)
  assert.equal((await api(`/tasks/${randomUUID()}/canvas-handoff`, {key: token})).status, 404)
  const execHandoff = await (await api(`/tasks/${parent.id}/canvas-handoff`, {key: token})).json()
  assert.equal(execHandoff.canvas_url, 'http://127.0.0.1:3000')
  assert.equal(execHandoff.task_id, parent.id)
  assert.equal(execHandoff.launch_url, `http://127.0.0.1:3000/?source=agent-console&task=${parent.id}`)
  assert.equal(execHandoff.images.length, 2)
  assert.ok(execHandoff.images.every(img => img.raw_url.startsWith(base + '/api/dashboard/tasks/')))

  // Read-only handoff redacts tokens in title/prompt and raw_url is directly fetchable with ro token!
  assert.equal((await api(`/api/dashboard/tasks/${parent.id}/canvas-handoff`, {key: null})).status, 401)
  const roHandoff = await (await api(`/api/dashboard/tasks/${parent.id}/canvas-handoff`, {key: ro})).json()
  assert.equal(roHandoff.images.length, 2)
  assert.equal(roHandoff.title.includes(token), false, '只读联动响应不得回显执行令牌')
  assert.equal(roHandoff.prompt.includes(ro), false, '只读联动响应不得回显只读令牌')

  const rawFetch = await fetch(roHandoff.images[0].raw_url, {headers: {Authorization: 'Bearer ' + ro}})
  assert.equal(rawFetch.status, 200)
  assert.deepEqual(Buffer.from(await rawFetch.arrayBuffer()), PNG_A)

  // 4) Dashboard HTML/JS/CSS closure assertions
  const [html, js, css] = await Promise.all([
    api('/dashboard', {key: null}).then(r => r.text()),
    api('/dashboard.js', {key: null}).then(r => r.text()),
    api('/dashboard.css', {key: null}).then(r => r.text())
  ])

  assert.match(html, /id="external-assets-section"/)
  assert.match(html, /真实外部资产与体验包台账/)
  assert.match(html, /id="build-status-bar"/)
  assert.match(html, /平台自举版本与平滑热重载/)
  assert.match(html, /id="hub-reload-btn"/)
  assert.match(html, /平滑热重载 Hub/)

  assert.match(js, /media-select-cb/)
  assert.match(js, /归档选中定稿/)
  assert.match(js, /打开无限画布联动/)
  assert.match(js, /以此任务继续衍生/)
  assert.match(js, /\/archive-media/)
  assert.match(js, /\/canvas-handoff/)
  assert.match(js, /\/api\/assets/)
  assert.match(js, /\/api\/console\/reload/)
  assert.match(js, /7天内临期/)
  assert.match(js, /CloudBase 生图桥 \(8788\)/)
  assert.match(js, /Infinite Canvas 无限画布 \(3000\)/)
  assert.match(js, /renderExternalAssets/)
  assert.match(js, /renderBuildStatusBar/)

  assert.match(css, /\.media-archive-toolbar/)
  assert.match(css, /\.asset-card-expiring/)
  assert.match(css, /\.build-status-card/)
})
