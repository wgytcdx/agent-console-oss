import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash, randomUUID} from 'node:crypto'
import {fail, now, root as defaultHubRoot} from './config.mjs'

export const ARCHIVE_CATEGORIES = ['生活', '工作']
const VALID_CATEGORY_SET = new Set(ARCHIVE_CATEGORIES)
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov'])
const MEDIA_EXTS = new Set([...IMAGE_EXTS, ...VIDEO_EXTS])
const MAX_ARCHIVE_FILE_BYTES = 50 * 1024 * 1024
const MAX_ARCHIVE_VIDEO_BYTES = 256 * 1024 * 1024
const MAX_SELECTIONS_PER_CALL = 100
const MAX_SEQ_ATTEMPTS = 9999

const shanghaiDayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

function isImageArtifact(name) {
  return IMAGE_EXTS.has(path.extname(String(name || '')).toLowerCase())
}

function normalizeDateStr(input) {
  if (input instanceof Date && !Number.isNaN(+input)) {
    return shanghaiDayFmt.format(input)
  }
  if (typeof input === 'string') {
    const trimmed = input.trim()
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/)
    if (match) return match[1]
    const parsed = new Date(trimmed)
    if (!Number.isNaN(+parsed)) return shanghaiDayFmt.format(parsed)
  }
  return shanghaiDayFmt.format(new Date())
}

function sanitizeSegment(raw, fallback, maxLen = 48) {
  let s = String(raw ?? '').trim()
  // Replace path separators, Windows/POSIX reserved filename chars, control chars, whitespace, and underscores.
  // Underscore `_` is reserved strictly as the 4-part archive filename delimiter.
  s = s.replace(/[\/\\:*?"<>|\x00-\x1f\x7f\s_]+/g, '-')
  // Iteratively eliminate any `..` sequences while keeping single dots (e.g. `hy-image-v3.5`).
  while (s.includes('..')) {
    s = s.replace(/\.{2,}/g, '-')
  }
  s = s.replace(/-{2,}/g, '-').replace(/^[.-]+|[.-]+$/g, '')
  if ([...s].length > maxLen) {
    s = [...s].slice(0, maxLen).join('').replace(/[.-]+$/g, '')
  }
  return s || fallback
}

function normalizeExt(ext) {
  const cleaned = String(ext ?? 'png')
    .trim()
    .replace(/^\.+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
  return cleaned || 'png'
}

function inferModelTag(sourceTask, parentTask) {
  const specModel = typeof sourceTask?.spec?.model === 'string' ? sourceTask.spec.model.trim() : ''
  if (specModel) return specModel
  const channel = typeof sourceTask?.spec?.channel === 'string' ? sourceTask.spec.channel.trim() : ''
  if (channel === 'cloudbase-image' || sourceTask?.assignee === 'cloudbase-image') {
    return 'hy-image-v3.5'
  }
  const providerHint = typeof sourceTask?.spec?.provider_hint === 'string' ? sourceTask.spec.provider_hint.trim() : ''
  if (providerHint) return providerHint
  if (channel) return channel
  if (typeof sourceTask?.assignee === 'string' && sourceTask.assignee.trim()) return sourceTask.assignee.trim()
  const parentModel = typeof parentTask?.spec?.model === 'string' ? parentTask.spec.model.trim() : ''
  if (parentModel) return parentModel
  if (typeof parentTask?.assignee === 'string' && parentTask.assignee.trim()) return parentTask.assignee.trim()
  return 'model'
}

function assertNoSymlinkSegments(baseReal, segments, {expectLeafFile = false} = {}) {
  let cur = baseReal
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i])
    let st
    try {
      st = fs.lstatSync(cur)
    } catch (e) {
      if (e.code === 'ENOENT') fail('源文件不存在', 404, 'E_ARTIFACT_NOT_FOUND')
      if (e.code === 'ENOTDIR') fail('源文件路径父级无效', 400, 'E_INVALID_ARTIFACT')
      if (e.code === 'EACCES') fail('无权访问源文件', 403, 'E_FORBIDDEN_ARTIFACT')
      throw e
    }
    if (st.isSymbolicLink()) fail('禁止归档包含符号链接的路径', 403, 'E_SYMLINK_FORBIDDEN')
    const isLast = i === segments.length - 1
    if (!isLast) {
      if (!st.isDirectory()) fail('源文件路径父级不是有效目录', 400, 'E_INVALID_ARTIFACT')
    } else if (expectLeafFile) {
      if (!st.isFile() || st.nlink !== 1) fail('仅允许归档任务目录内的独立普通文件', 403, 'E_INVALID_FILE')
      if (st.size <= 0) fail('源文件为空，无法归档', 400, 'E_EMPTY_FILE')
      const leafExt = path.extname(segments[segments.length - 1] || '').toLowerCase()
      const maxBytes = VIDEO_EXTS.has(leafExt) ? MAX_ARCHIVE_VIDEO_BYTES : MAX_ARCHIVE_FILE_BYTES
      if (st.size > maxBytes) fail(`源文件超过 ${VIDEO_EXTS.has(leafExt) ? '256MB' : '50MB'} 归档上限`, 413, 'E_FILE_TOO_LARGE')
    } else if (!st.isDirectory()) {
      fail('目标目录节点类型异常', 403, 'E_INVALID_DIR')
    }
  }
  return cur
}

export function ensureMediaArchives(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_archives (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      source_task_id TEXT NOT NULL,
      source_artifact TEXT NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('生活','工作')),
      model_tag TEXT NOT NULL,
      scene_slug TEXT NOT NULL,
      seq INTEGER NOT NULL,
      file_name TEXT NOT NULL,
      archived_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_archives_task ON media_archives(task_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_media_archives_path ON media_archives(archived_path);
    CREATE TABLE IF NOT EXISTS media_archive_hashes (
      archived_path TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      md5 TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_archive_hashes_cat ON media_archive_hashes(category, md5);
  `)
}

export const initArchiveDb = ensureMediaArchives

export function resolveArchiveRoot(cfg = null, overrideRoot = null) {
  const chosen = typeof overrideRoot === 'string' && overrideRoot.trim()
    ? overrideRoot.trim()
    : (typeof cfg?.archiveDir === 'string' && cfg.archiveDir.trim()
      ? cfg.archiveDir.trim()
      : path.join(os.homedir(), 'AgentConsoleArchive'))
  if (chosen.includes('\0')) fail('归档目录配置包含非法字符', 400, 'E_INVALID_ARCHIVE_ROOT')
  return path.resolve(chosen)
}

export function formatArchiveFilename({dateStr, model, scene, seq = 1, ext = 'png'} = {}) {
  const cleanDate = normalizeDateStr(dateStr)
  const modelTag = sanitizeSegment(model, 'model', 48)
  const sceneSlug = sanitizeSegment(scene, '未命名', 48)
  const parsedSeq = Number(seq)
  if (!Number.isInteger(parsedSeq) || parsedSeq < 1) {
    fail('归档序号必须为正整数', 400, 'E_ARCHIVE_SEQ')
  }
  const seqStr = String(parsedSeq).padStart(2, '0')
  const cleanExt = normalizeExt(ext)
  return `${cleanDate}_${modelTag}_${sceneSlug}_${seqStr}.${cleanExt}`
}

function normalizeSelectionItem(item, defaultTaskId) {
  if (typeof item === 'string') {
    const trimmed = item.trim()
    if (!trimmed) fail('选片产物名不能为空', 400, 'E_INVALID_SELECTION')
    const sepIdx = trimmed.indexOf('::')
    if (sepIdx > 0) {
      return {
        source_task_id: trimmed.slice(0, sepIdx).trim() || defaultTaskId,
        artifact: trimmed.slice(sepIdx + 2).trim()
      }
    }
    return {source_task_id: defaultTaskId, artifact: trimmed}
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const sourceTaskId = typeof item.source_task_id === 'string' && item.source_task_id.trim()
      ? item.source_task_id.trim()
      : defaultTaskId
    const artifact = typeof item.artifact === 'string' ? item.artifact.trim() : ''
    if (!artifact) fail('选片条目缺少 artifact 字段', 400, 'E_INVALID_SELECTION')
    return {
      source_task_id: sourceTaskId,
      artifact,
      ...(typeof item.model === 'string' && item.model.trim() ? {model: item.model.trim()} : {}),
      ...(typeof item.scene === 'string' && item.scene.trim() ? {scene: item.scene.trim()} : {})
    }
  }
  fail('选片条目格式无效', 400, 'E_INVALID_SELECTION')
}

export function archiveTaskMedia(ledger, {
  hubRoot = defaultHubRoot,
  archiveRoot,
  cfg = null,
  taskId,
  selections,
  category = '工作',
  model,
  scene,
  date = new Date(),
  actor = 'admin'
} = {}) {
  if (!ledger || !ledger.db) fail('缺少账本实例', 500)
  if (typeof taskId !== 'string' || !taskId.trim()) fail('缺少任务编号', 400, 'E_INVALID_TASK_ID')
  if (typeof category !== 'string' || !VALID_CATEGORY_SET.has(category)) {
    fail('归档分类仅允许「生活」或「工作」', 400, 'E_ARCHIVE_CATEGORY')
  }
  if (!Array.isArray(selections) || selections.length === 0) {
    fail('请至少选择一张图片产物进行归档', 400, 'E_EMPTY_SELECTIONS')
  }
  if (selections.length > MAX_SELECTIONS_PER_CALL) {
    fail(`单次最多归档 ${MAX_SELECTIONS_PER_CALL} 张选片`, 400, 'E_TOO_MANY_SELECTIONS')
  }
  if (typeof hubRoot !== 'string' || !hubRoot.trim()) {
    fail('缺少 Hub 根目录配置', 500)
  }

  ensureMediaArchives(ledger.db)
  const parentTask = ledger.task(taskId)
  const directChildIds = new Set(ledger.children(taskId).map(c => c.id))
  const taskCache = new Map([[parentTask.id, parentTask]])
  const realHubRoot = fs.realpathSync(hubRoot)

  // Phase 1: Validate all selections and read all source bytes before creating any destination files
  const prepared = []
  for (const rawItem of selections) {
    const item = normalizeSelectionItem(rawItem, taskId)
    const sourceTaskId = item.source_task_id
    if (sourceTaskId !== taskId && !directChildIds.has(sourceTaskId)) {
      fail('越权拦截：仅允许归档当前任务及其直接子任务的产物', 403, 'E_MEDIA_NOT_OWNED')
    }
    let sourceTask = taskCache.get(sourceTaskId)
    if (!sourceTask) {
      sourceTask = ledger.task(sourceTaskId)
      taskCache.set(sourceTaskId, sourceTask)
    }

    const artifactName = item.artifact
    if (!artifactName || artifactName.includes('\0') || artifactName.includes('\\') || path.isAbsolute(artifactName)) {
      fail(`非法产物路径: ${artifactName}`, 400, 'E_INVALID_ARTIFACT')
    }
    const segments = artifactName.split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
      fail(`非法产物路径: ${artifactName}`, 400, 'E_INVALID_ARTIFACT')
    }
    const extWithDot = path.extname(artifactName).toLowerCase()
    if (!MEDIA_EXTS.has(extWithDot)) {
      fail(`仅支持归档 PNG/JPG/WebP 图片或 MP4/WebM/MOV 视频产物: ${artifactName}`, 415, 'E_UNSUPPORTED_MEDIA')
    }
    if (!Array.isArray(sourceTask.artifacts) || !sourceTask.artifacts.includes(artifactName)) {
      fail(`产物未在对应任务中登记: ${artifactName}`, 404, 'E_ARTIFACT_NOT_FOUND')
    }

    const wsDir = path.join(realHubRoot, 'workspaces', sourceTaskId)
    const checkedPath = assertNoSymlinkSegments(realHubRoot, ['workspaces', sourceTaskId, ...segments], {expectLeafFile: true})
    const resolved = path.resolve(wsDir, artifactName)
    if (checkedPath !== resolved || !resolved.startsWith(wsDir + path.sep)) {
      fail('源文件路径越界', 403, 'E_PATH_ESCAPE')
    }
    let realFile
    try {
      realFile = fs.realpathSync(resolved)
    } catch (e) {
      if (e.code === 'ENOENT') fail('源文件不存在', 404, 'E_ARTIFACT_NOT_FOUND')
      throw e
    }
    if (realFile !== resolved || !realFile.startsWith(wsDir + path.sep)) {
      fail('禁止归档符号链接或越界文件', 403, 'E_SYMLINK_FORBIDDEN')
    }

    let fd
    let bytes
    try {
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      const st = fs.fstatSync(fd)
      if (!st.isFile() || st.nlink !== 1) fail('仅允许归档独立普通文件', 403, 'E_INVALID_FILE')
      if (st.size <= 0) fail('源文件为空，无法归档', 400, 'E_EMPTY_FILE')
      const maxArchBytes = VIDEO_EXTS.has(extWithDot) ? MAX_ARCHIVE_VIDEO_BYTES : MAX_ARCHIVE_FILE_BYTES
      if (st.size > maxArchBytes) fail(`源文件超过 ${VIDEO_EXTS.has(extWithDot) ? '256MB' : '50MB'} 归档上限`, 413, 'E_FILE_TOO_LARGE')
      bytes = fs.readFileSync(fd)
    } catch (e) {
      if (e.code === 'ELOOP') fail('禁止归档符号链接', 403, 'E_SYMLINK_FORBIDDEN')
      if (e.code === 'ENOENT') fail('源文件不存在', 404, 'E_ARTIFACT_NOT_FOUND')
      throw e
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }

    const effModelRaw = item.model || (typeof model === 'string' && model.trim() ? model.trim() : '') || inferModelTag(sourceTask, parentTask)
    const effSceneRaw = item.scene || (typeof scene === 'string' && scene.trim() ? scene.trim() : '') || parentTask.title || sourceTask.title || '选片'

    prepared.push({
      sourceTaskId,
      artifactName,
      ext: normalizeExt(extWithDot),
      modelRaw: effModelRaw,
      modelTag: sanitizeSegment(effModelRaw, 'model', 48),
      sceneRaw: effSceneRaw,
      sceneSlug: sanitizeSegment(effSceneRaw, '未命名', 48),
      bytes,
      md5: createHash('md5').update(bytes).digest('hex')
    })
  }

  // Phase 2: Prepare archive target directory safely
  const resolvedRoot = resolveArchiveRoot(cfg, archiveRoot)
  fs.mkdirSync(resolvedRoot, {recursive: true, mode: 0o700})
  const realArchiveRoot = fs.realpathSync(resolvedRoot)
  const targetDir = path.join(realArchiveRoot, category)
  if (!targetDir.startsWith(realArchiveRoot + path.sep)) {
    fail('归档目录越界', 403, 'E_INVALID_ARCHIVE_ROOT')
  }
  fs.mkdirSync(targetDir, {recursive: true, mode: 0o700})
  const targetStat = fs.lstatSync(targetDir)
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory() || fs.realpathSync(targetDir) !== targetDir) {
    fail('归档目标分类目录路径异常或包含符号链接', 409, 'E_INVALID_ARCHIVE_DIR')
  }

  // Build existing content MD5 index for the entire target category archive zone (all tasks + on-disk files)
  // Pre-filter by candidate byte sizes so unrelated files are never read from disk.
  const candidateSizes = new Set(prepared.map(item => item.bytes.length))
  const existingByMd5 = new Map()
  const indexedPaths = new Set()
  const cachedHashRows = ledger.db.prepare(
    'SELECT archived_path, size_bytes, mtime_ms, md5 FROM media_archive_hashes WHERE category=?'
  ).all(category)
  const cachedHashByPath = new Map(cachedHashRows.map(r => [path.resolve(r.archived_path), r]))
  const upsertHashStmt = ledger.db.prepare(`
    INSERT INTO media_archive_hashes(archived_path, category, size_bytes, mtime_ms, md5)
    VALUES(?,?,?,?,?)
    ON CONFLICT(archived_path) DO UPDATE SET
      category=excluded.category,
      size_bytes=excluded.size_bytes,
      mtime_ms=excluded.mtime_ms,
      md5=excluded.md5
  `)

  const indexExistingFile = (filePath, fileName) => {
    if (!filePath) return
    let exFd
    try {
      const resolvedEx = path.resolve(filePath)
      if (indexedPaths.has(resolvedEx)) return
      indexedPaths.add(resolvedEx)
      const lst = fs.lstatSync(resolvedEx)
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size <= 0) return
      const mtimeInt = Math.trunc(lst.mtimeMs)
      const cached = cachedHashByPath.get(resolvedEx)
      if (cached && cached.size_bytes === lst.size && cached.mtime_ms === mtimeInt && cached.md5) {
        if (!existingByMd5.has(cached.md5)) {
          existingByMd5.set(cached.md5, {file_name: fileName || path.basename(resolvedEx), archived_path: resolvedEx})
        }
        return
      }
      if (!candidateSizes.has(lst.size)) return
      exFd = fs.openSync(resolvedEx, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      const st = fs.fstatSync(exFd)
      if (!st.isFile() || st.size <= 0 || !candidateSizes.has(st.size)) return
      const exMd5 = createHash('md5').update(fs.readFileSync(exFd)).digest('hex')
      try { upsertHashStmt.run(resolvedEx, category, st.size, Math.trunc(st.mtimeMs), exMd5) } catch {}
      if (!existingByMd5.has(exMd5)) {
        existingByMd5.set(exMd5, {file_name: fileName || path.basename(resolvedEx), archived_path: resolvedEx})
      }
    } catch {
      // Archived file was manually removed or inaccessible -> allow re-archiving
    } finally {
      if (exFd !== undefined) fs.closeSync(exFd)
    }
  }

  const existingRows = ledger.db.prepare(
    'SELECT file_name, archived_path FROM media_archives WHERE category=? ORDER BY created_at ASC, seq ASC'
  ).all(category)
  for (const row of existingRows) {
    indexExistingFile(row?.archived_path, row?.file_name)
  }

  let dirEntries = []
  try {
    dirEntries = fs.readdirSync(targetDir, {withFileTypes: true})
      .filter(entry => entry.isFile())
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {}
  for (const entry of dirEntries) {
    indexExistingFile(path.join(targetDir, entry.name), entry.name)
  }

  // Phase 3: Write non-duplicate files atomically with O_EXCL | O_NOFOLLOW, auto-incrementing seq on collision
  const dateStr = normalizeDateStr(date)
  const nextSeqByStem = new Map()
  const writtenPaths = []
  const entries = []
  const skipped = []

  try {
    for (const item of prepared) {
      const dup = existingByMd5.get(item.md5)
      if (dup) {
        skipped.push({
          source_task_id: item.sourceTaskId,
          source_artifact: item.artifactName,
          category,
          md5: item.md5,
          reason: 'duplicate_md5',
          existing_file_name: dup.file_name,
          existing_archived_path: dup.archived_path,
          message: `内容 MD5 (${item.md5}) 与已归档文件 ${dup.file_name} 相同，已跳过`
        })
        continue
      }

      const stemKey = `${dateStr}\0${item.modelTag}\0${item.sceneSlug}\0${item.ext}`
      let seq = nextSeqByStem.get(stemKey) || 1
      let chosenName = ''
      let destPath = ''
      let createdFd

      while (seq <= MAX_SEQ_ATTEMPTS) {
        chosenName = formatArchiveFilename({
          dateStr,
          model: item.modelRaw,
          scene: item.sceneRaw,
          seq,
          ext: item.ext
        })
        destPath = path.resolve(targetDir, chosenName)
        if (!destPath.startsWith(targetDir + path.sep)) {
          fail('归档文件路径越界', 403, 'E_PATH_ESCAPE')
        }
        try {
          createdFd = fs.openSync(
            destPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
            0o600
          )
          break
        } catch (e) {
          if (e.code === 'EEXIST') {
            seq++
            continue
          }
          throw e
        }
      }

      if (createdFd === undefined) {
        fail('该日期/模型/场景归档序号已达上限', 409, 'E_ARCHIVE_SEQ_FULL')
      }

      let writtenMtimeMs = Date.now()
      try {
        fs.writeFileSync(createdFd, item.bytes)
        writtenMtimeMs = Math.trunc(fs.fstatSync(createdFd).mtimeMs)
      } finally {
        fs.closeSync(createdFd)
      }
      writtenPaths.push(destPath)
      nextSeqByStem.set(stemKey, seq + 1)
      existingByMd5.set(item.md5, {file_name: chosenName, archived_path: destPath})

      entries.push({
        id: randomUUID(),
        task_id: taskId,
        source_task_id: item.sourceTaskId,
        source_artifact: item.artifactName,
        category,
        model_tag: item.modelTag,
        scene_slug: item.sceneSlug,
        seq,
        file_name: chosenName,
        archived_path: destPath,
        created_at: now(),
        _md5: item.md5,
        _size: item.bytes.length,
        _mtime: writtenMtimeMs
      })
    }

    // Phase 4: Persist archive rows + task event atomically when new files were written
    if (entries.length > 0) {
      ledger.tx(() => {
        const insert = ledger.db.prepare(`
          INSERT INTO media_archives(
            id, task_id, source_task_id, source_artifact, category,
            model_tag, scene_slug, seq, file_name, archived_path, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        `)
        for (const rec of entries) {
          insert.run(
            rec.id,
            rec.task_id,
            rec.source_task_id,
            rec.source_artifact,
            rec.category,
            rec.model_tag,
            rec.scene_slug,
            rec.seq,
            rec.file_name,
            rec.archived_path,
            rec.created_at
          )
          upsertHashStmt.run(rec.archived_path, rec.category, rec._size, rec._mtime, rec._md5)
          delete rec._md5
          delete rec._size
          delete rec._mtime
        }
        const modelCounts = new Map()
        for (const e of entries) {
          const tag = e.model_tag || 'model'
          modelCounts.set(tag, (modelCounts.get(tag) || 0) + 1)
        }
        const modelSummary = [...modelCounts.entries()].map(([m, n]) => `${m} × ${n}`).join('、')
        const skipNote = skipped.length > 0 ? `，按 MD5 跳过已归档重复产物 ${skipped.length} 项` : ''
        ledger.event(
          taskId,
          actor,
          '已归档选片',
          `归档 ${entries.length} 张至「${category}」（${modelSummary} · 目录 ${targetDir}）${skipNote}`
        )
      })
    }

    const message = skipped.length > 0
      ? (entries.length > 0
        ? `新归档 ${entries.length} 项，按内容 MD5 跳过已归档重复产物 ${skipped.length} 项`
        : `所选 ${skipped.length} 项产物内容（MD5）均已在「${category}」归档过，已跳过重复生成`)
      : `已归档 ${entries.length} 项至「${category}」`

    return Object.assign(entries, {skipped, skipped_count: skipped.length, message})
  } catch (err) {
    for (const p of writtenPaths) {
      try { fs.unlinkSync(p) } catch {}
    }
    throw err
  }
}

async function computeMd5StreamFromPath(filePath, {expectedSize = null} = {}) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  const fh = await fs.promises.open(filePath, openFlags)
  try {
    const st = await fh.stat()
    if (!st.isFile() || st.nlink !== 1) fail('仅允许归档独立普通文件', 403, 'E_INVALID_FILE')
    if (expectedSize !== null && st.size !== expectedSize) {
      throw new Error('文件大小在哈希计算前发生变化')
    }
    const hash = createHash('md5')
    let total = 0
    const buf = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const {bytesRead} = await fh.read(buf, 0, buf.length, total)
      if (bytesRead <= 0) break
      hash.update(buf.subarray(0, bytesRead))
      total += bytesRead
    }
    return {md5: hash.digest('hex'), size: total}
  } finally {
    try { await fh.close() } catch {}
  }
}

export async function archiveTaskMediaAsync(ledger, {
  hubRoot = defaultHubRoot,
  archiveRoot,
  cfg = null,
  taskId,
  selections,
  category = '工作',
  model,
  scene,
  date = new Date(),
  actor = 'admin'
} = {}) {
  if (!ledger || !ledger.db) fail('缺少账本实例', 500)
  if (typeof taskId !== 'string' || !taskId.trim()) fail('缺少任务编号', 400, 'E_INVALID_TASK_ID')
  if (typeof category !== 'string' || !VALID_CATEGORY_SET.has(category)) {
    fail('归档分类仅允许「生活」或「工作」', 400, 'E_ARCHIVE_CATEGORY')
  }
  if (!Array.isArray(selections) || selections.length === 0) {
    fail('请至少选择一张图片产物进行归档', 400, 'E_EMPTY_SELECTIONS')
  }
  if (selections.length > MAX_SELECTIONS_PER_CALL) {
    fail(`单次最多归档 ${MAX_SELECTIONS_PER_CALL} 张选片`, 400, 'E_TOO_MANY_SELECTIONS')
  }
  if (typeof hubRoot !== 'string' || !hubRoot.trim()) {
    fail('缺少 Hub 根目录配置', 500)
  }

  ensureMediaArchives(ledger.db)
  const parentTask = ledger.task(taskId)
  const directChildIds = new Set(ledger.children(taskId).map(c => c.id))
  const taskCache = new Map([[parentTask.id, parentTask]])
  const realHubRoot = await fs.promises.realpath(hubRoot)

  const prepared = []
  for (const rawItem of selections) {
    const item = normalizeSelectionItem(rawItem, taskId)
    const sourceTaskId = item.source_task_id
    if (sourceTaskId !== taskId && !directChildIds.has(sourceTaskId)) {
      fail('越权拦截：仅允许归档当前任务及其直接子任务的产物', 403, 'E_MEDIA_NOT_OWNED')
    }
    let sourceTask = taskCache.get(sourceTaskId)
    if (!sourceTask) {
      sourceTask = ledger.task(sourceTaskId)
      taskCache.set(sourceTaskId, sourceTask)
    }

    const artifactName = item.artifact
    if (!artifactName || artifactName.includes('\0') || artifactName.includes('\\') || path.isAbsolute(artifactName)) {
      fail(`非法产物路径: ${artifactName}`, 400, 'E_INVALID_ARTIFACT')
    }
    const segments = artifactName.split('/')
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
      fail(`非法产物路径: ${artifactName}`, 400, 'E_INVALID_ARTIFACT')
    }
    const extWithDot = path.extname(artifactName).toLowerCase()
    if (!MEDIA_EXTS.has(extWithDot)) {
      fail(`仅支持归档 PNG/JPG/WebP 图片或 MP4/WebM/MOV 视频产物: ${artifactName}`, 415, 'E_UNSUPPORTED_MEDIA')
    }
    if (!Array.isArray(sourceTask.artifacts) || !sourceTask.artifacts.includes(artifactName)) {
      fail(`产物未在对应任务中登记: ${artifactName}`, 404, 'E_ARTIFACT_NOT_FOUND')
    }

    const wsDir = path.join(realHubRoot, 'workspaces', sourceTaskId)
    const checkedPath = assertNoSymlinkSegments(realHubRoot, ['workspaces', sourceTaskId, ...segments], {expectLeafFile: true})
    const resolved = path.resolve(wsDir, artifactName)
    if (checkedPath !== resolved || !resolved.startsWith(wsDir + path.sep)) {
      fail('源文件路径越界', 403, 'E_PATH_ESCAPE')
    }
    let realFile
    try {
      realFile = await fs.promises.realpath(resolved)
    } catch (e) {
      if (e.code === 'ENOENT') fail('源文件不存在', 404, 'E_ARTIFACT_NOT_FOUND')
      throw e
    }
    if (realFile !== resolved || !realFile.startsWith(wsDir + path.sep)) {
      fail('禁止归档符号链接或越界文件', 403, 'E_SYMLINK_FORBIDDEN')
    }

    let md5Info
    try {
      const lst = await fs.promises.lstat(resolved)
      if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) fail('仅允许归档独立普通文件', 403, 'E_INVALID_FILE')
      if (lst.size <= 0) fail('源文件为空，无法归档', 400, 'E_EMPTY_FILE')
      const maxArchBytes = VIDEO_EXTS.has(extWithDot) ? MAX_ARCHIVE_VIDEO_BYTES : MAX_ARCHIVE_FILE_BYTES
      if (lst.size > maxArchBytes) fail(`源文件超过 ${VIDEO_EXTS.has(extWithDot) ? '256MB' : '50MB'} 归档上限`, 413, 'E_FILE_TOO_LARGE')
      md5Info = await computeMd5StreamFromPath(resolved)
    } catch (e) {
      if (e.code === 'ELOOP') fail('禁止归档符号链接', 403, 'E_SYMLINK_FORBIDDEN')
      if (e.code === 'ENOENT') fail('源文件不存在', 404, 'E_ARTIFACT_NOT_FOUND')
      throw e
    }

    const effModelRaw = item.model || (typeof model === 'string' && model.trim() ? model.trim() : '') || inferModelTag(sourceTask, parentTask)
    const effSceneRaw = item.scene || (typeof scene === 'string' && scene.trim() ? scene.trim() : '') || parentTask.title || sourceTask.title || '选片'

    prepared.push({
      sourceTaskId,
      artifactName,
      sourcePath: resolved,
      size: md5Info.size,
      ext: normalizeExt(extWithDot),
      modelRaw: effModelRaw,
      modelTag: sanitizeSegment(effModelRaw, 'model', 48),
      sceneRaw: effSceneRaw,
      sceneSlug: sanitizeSegment(effSceneRaw, '未命名', 48),
      md5: md5Info.md5
    })
  }

  const resolvedRoot = resolveArchiveRoot(cfg, archiveRoot)
  await fs.promises.mkdir(resolvedRoot, {recursive: true, mode: 0o700})
  const realArchiveRoot = await fs.promises.realpath(resolvedRoot)
  const targetDir = path.join(realArchiveRoot, category)
  if (!targetDir.startsWith(realArchiveRoot + path.sep)) {
    fail('归档目录越界', 403, 'E_INVALID_ARCHIVE_ROOT')
  }
  await fs.promises.mkdir(targetDir, {recursive: true, mode: 0o700})
  const targetStat = await fs.promises.lstat(targetDir)
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory() || (await fs.promises.realpath(targetDir)) !== targetDir) {
    fail('归档目标分类目录路径异常或包含符号链接', 409, 'E_INVALID_ARCHIVE_DIR')
  }

  const candidateSizes = new Set(prepared.map(item => item.size))
  const existingByMd5 = new Map()
  const indexedPaths = new Set()
  const cachedHashRows = ledger.db.prepare(
    'SELECT archived_path, size_bytes, mtime_ms, md5 FROM media_archive_hashes WHERE category=?'
  ).all(category)
  const cachedHashByPath = new Map(cachedHashRows.map(r => [path.resolve(r.archived_path), r]))
  const upsertHashStmt = ledger.db.prepare(`
    INSERT INTO media_archive_hashes(archived_path, category, size_bytes, mtime_ms, md5)
    VALUES(?,?,?,?,?)
    ON CONFLICT(archived_path) DO UPDATE SET
      category=excluded.category,
      size_bytes=excluded.size_bytes,
      mtime_ms=excluded.mtime_ms,
      md5=excluded.md5
  `)

  const indexExistingFileAsync = async (filePath, fileName) => {
    if (!filePath) return
    try {
      const resolvedEx = path.resolve(filePath)
      if (indexedPaths.has(resolvedEx)) return
      indexedPaths.add(resolvedEx)
      const lst = await fs.promises.lstat(resolvedEx)
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size <= 0) return
      const mtimeInt = Math.trunc(lst.mtimeMs)
      const cached = cachedHashByPath.get(resolvedEx)
      if (cached && cached.size_bytes === lst.size && cached.mtime_ms === mtimeInt && cached.md5) {
        if (!existingByMd5.has(cached.md5)) {
          existingByMd5.set(cached.md5, {file_name: fileName || path.basename(resolvedEx), archived_path: resolvedEx})
        }
        return
      }
      if (!candidateSizes.has(lst.size)) return
      const {md5: exMd5} = await computeMd5StreamFromPath(resolvedEx)
      try { upsertHashStmt.run(resolvedEx, category, lst.size, mtimeInt, exMd5) } catch {}
      if (!existingByMd5.has(exMd5)) {
        existingByMd5.set(exMd5, {file_name: fileName || path.basename(resolvedEx), archived_path: resolvedEx})
      }
    } catch {}
  }

  const existingRows = ledger.db.prepare(
    'SELECT file_name, archived_path FROM media_archives WHERE category=? ORDER BY created_at ASC, seq ASC'
  ).all(category)
  for (const row of existingRows) {
    await indexExistingFileAsync(row?.archived_path, row?.file_name)
  }

  let dirEntries = []
  try {
    dirEntries = (await fs.promises.readdir(targetDir, {withFileTypes: true}))
      .filter(entry => entry.isFile())
      .sort((a, b) => a.name.localeCompare(b.name))
  } catch {}
  for (const entry of dirEntries) {
    await indexExistingFileAsync(path.join(targetDir, entry.name), entry.name)
  }

  const dateStr = normalizeDateStr(date)
  const nextSeqByStem = new Map()
  const writtenPaths = []
  const entries = []
  const skipped = []

  try {
    for (const item of prepared) {
      const dup = existingByMd5.get(item.md5)
      if (dup) {
        skipped.push({
          source_task_id: item.sourceTaskId,
          source_artifact: item.artifactName,
          category,
          md5: item.md5,
          reason: 'duplicate_md5',
          existing_file_name: dup.file_name,
          existing_archived_path: dup.archived_path,
          message: `内容 MD5 (${item.md5}) 与已归档文件 ${dup.file_name} 相同，已跳过`
        })
        continue
      }

      const stemKey = `${dateStr}\0${item.modelTag}\0${item.sceneSlug}\0${item.ext}`
      let seq = nextSeqByStem.get(stemKey) || 1
      let chosenName = ''
      let destPath = ''
      let destFh = null

      while (seq <= MAX_SEQ_ATTEMPTS) {
        chosenName = formatArchiveFilename({
          dateStr,
          model: item.modelRaw,
          scene: item.sceneRaw,
          seq,
          ext: item.ext
        })
        destPath = path.resolve(targetDir, chosenName)
        if (!destPath.startsWith(targetDir + path.sep)) {
          fail('归档文件路径越界', 403, 'E_PATH_ESCAPE')
        }
        try {
          destFh = await fs.promises.open(
            destPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0),
            0o600
          )
          break
        } catch (e) {
          if (e.code === 'EEXIST') {
            seq++
            continue
          }
          throw e
        }
      }

      if (!destFh) {
        fail('该日期/模型/场景归档序号已达上限', 409, 'E_ARCHIVE_SEQ_FULL')
      }

      const srcFh = await fs.promises.open(item.sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      let writtenMtimeMs = Date.now()
      try {
        const copyBuf = Buffer.allocUnsafe(64 * 1024)
        let offset = 0
        while (true) {
          const {bytesRead} = await srcFh.read(copyBuf, 0, copyBuf.length, offset)
          if (bytesRead <= 0) break
          let written = 0
          while (written < bytesRead) {
            const {bytesWritten} = await destFh.write(copyBuf, written, bytesRead - written, offset + written)
            written += bytesWritten
          }
          offset += bytesRead
        }
        writtenMtimeMs = Math.trunc((await destFh.stat()).mtimeMs)
      } finally {
        try { await srcFh.close() } catch {}
        try { await destFh.close() } catch {}
      }

      writtenPaths.push(destPath)
      nextSeqByStem.set(stemKey, seq + 1)
      existingByMd5.set(item.md5, {file_name: chosenName, archived_path: destPath})

      entries.push({
        id: randomUUID(),
        task_id: taskId,
        source_task_id: item.sourceTaskId,
        source_artifact: item.artifactName,
        category,
        model_tag: item.modelTag,
        scene_slug: item.sceneSlug,
        seq,
        file_name: chosenName,
        archived_path: destPath,
        created_at: now(),
        _md5: item.md5,
        _size: item.size,
        _mtime: writtenMtimeMs
      })
    }

    if (entries.length > 0) {
      ledger.tx(() => {
        const insert = ledger.db.prepare(`
          INSERT INTO media_archives(
            id, task_id, source_task_id, source_artifact, category,
            model_tag, scene_slug, seq, file_name, archived_path, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
        `)
        for (const rec of entries) {
          insert.run(
            rec.id,
            rec.task_id,
            rec.source_task_id,
            rec.source_artifact,
            rec.category,
            rec.model_tag,
            rec.scene_slug,
            rec.seq,
            rec.file_name,
            rec.archived_path,
            rec.created_at
          )
          upsertHashStmt.run(rec.archived_path, rec.category, rec._size, rec._mtime, rec._md5)
          delete rec._md5
          delete rec._size
          delete rec._mtime
        }
        const modelCounts = new Map()
        for (const e of entries) {
          const tag = e.model_tag || 'model'
          modelCounts.set(tag, (modelCounts.get(tag) || 0) + 1)
        }
        const modelSummary = [...modelCounts.entries()].map(([m, n]) => `${m} × ${n}`).join('、')
        const skipNote = skipped.length > 0 ? `，按 MD5 跳过已归档重复产物 ${skipped.length} 项` : ''
        ledger.event(
          taskId,
          actor,
          '已归档选片',
          `归档 ${entries.length} 张至「${category}」（${modelSummary} · 目录 ${targetDir}）${skipNote}`
        )
      })
    }

    const message = skipped.length > 0
      ? (entries.length > 0
        ? `新归档 ${entries.length} 项，按内容 MD5 跳过已归档重复产物 ${skipped.length} 项`
        : `所选 ${skipped.length} 项产物内容（MD5）均已在「${category}」归档过，已跳过重复生成`)
      : `已归档 ${entries.length} 项至「${category}」`

    return Object.assign(entries, {skipped, skipped_count: skipped.length, message})
  } catch (err) {
    for (const p of writtenPaths) {
      try { await fs.promises.unlink(p) } catch {}
    }
    throw err
  }
}

export function listTaskArchives(db, taskId) {
  ensureMediaArchives(db)
  if (typeof taskId !== 'string' || !taskId.trim()) return []
  return db
    .prepare('SELECT * FROM media_archives WHERE task_id=? ORDER BY created_at DESC, seq DESC, rowid DESC')
    .all(taskId.trim())
}

export function buildCanvasHandoff(ledger, {
  taskId,
  baseOrigin = 'http://127.0.0.1:42861',
  canvasUrl = 'http://127.0.0.1:3000',
  redactText = null
} = {}) {
  if (!ledger) fail('缺少账本实例', 500)
  const task = ledger.task(taskId)
  const cleanOrigin = String(baseOrigin || 'http://127.0.0.1:42861').replace(/\/+$/, '')
  const cleanCanvas = String(canvasUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '')

  const children = ledger.children(taskId).map(c => ledger.task(c.id))
  const allTasks = [task, ...children]
  const seen = new Set()
  const images = []

  for (const t of allTasks) {
    const channel = (typeof t.spec?.channel === 'string' && t.spec.channel.trim())
      ? t.spec.channel.trim()
      : (t.assignee || 'default')
    const arts = Array.isArray(t.artifacts) ? t.artifacts : []
    for (const art of arts) {
      if (!isImageArtifact(art)) continue
      if (art.startsWith('inputs/')) continue
      const key = `${t.id}\0${art}`
      if (seen.has(key)) continue
      seen.add(key)
      images.push({
        source_task_id: t.id,
        artifact: art,
        channel,
        raw_url: `${cleanOrigin}/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(art)}`
      })
    }
  }

  const rawTitle = task.title || ''
  const rawPrompt = task.description || task.title || ''
  const title = typeof redactText === 'function' ? redactText(rawTitle) : rawTitle
  const prompt = typeof redactText === 'function' ? redactText(rawPrompt) : rawPrompt

  return {
    canvas_url: cleanCanvas,
    task_id: task.id,
    title,
    prompt,
    images,
    launch_url: `${cleanCanvas}/?source=agent-console&task=${encodeURIComponent(task.id)}`
  }
}
