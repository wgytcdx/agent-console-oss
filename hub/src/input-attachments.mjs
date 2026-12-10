import fs from 'node:fs'
import path from 'node:path'
import {fail,now} from './config.mjs'
import {detectImageFormat} from './adapters/cloudbase-image.mjs'

export const MAX_SINGLE_INPUT_BYTES = 25 * 1024 * 1024 // 25 MB
export const MAX_TOTAL_INPUT_BYTES = 50 * 1024 * 1024  // 50 MB
export const MAX_INPUT_FILE_COUNT = 24

export const INPUT_ATTACHMENT_MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/avif': '.avif',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/rtf': '.rtf',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/csv': '.csv',
  'text/tab-separated-values': '.tsv',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/markdown': '.md',
  'text/x-markdown': '.md',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'text/html': '.html',
  'text/css': '.css',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/gzip': '.tgz'
}

export const INPUT_EXT_SPECS = {
  '.png':      {kind:'image', label:'PNG 图片', mime:'image/png', rasterRef:true},
  '.jpg':      {kind:'image', label:'JPG 图片', mime:'image/jpeg', rasterRef:true},
  '.jpeg':     {kind:'image', label:'JPEG 图片', mime:'image/jpeg', rasterRef:true},
  '.webp':     {kind:'image', label:'WebP 图片', mime:'image/webp', rasterRef:true},
  '.gif':      {kind:'image', label:'GIF 动图', mime:'image/gif'},
  '.svg':      {kind:'image', label:'SVG 矢量图', mime:'image/svg+xml'},
  '.bmp':      {kind:'image', label:'BMP 图片', mime:'image/bmp'},
  '.ico':      {kind:'image', label:'ICO 图标', mime:'image/x-icon'},
  '.avif':     {kind:'image', label:'AVIF 图片', mime:'image/avif'},
  '.tif':      {kind:'image', label:'TIFF 图片', mime:'image/tiff'},
  '.tiff':     {kind:'image', label:'TIFF 图片', mime:'image/tiff'},
  '.heic':     {kind:'image', label:'HEIC 图片', mime:'image/heic'},
  '.heif':     {kind:'image', label:'HEIF 图片', mime:'image/heif'},
  '.doc':      {kind:'word', label:'Word 文档', mime:'application/msword'},
  '.docx':     {kind:'word', label:'Word 文档', mime:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
  '.wps':      {kind:'word', label:'WPS 文档', mime:'application/octet-stream'},
  '.rtf':      {kind:'word', label:'RTF 文档', mime:'application/rtf'},
  '.xls':      {kind:'excel', label:'Excel 表格', mime:'application/vnd.ms-excel'},
  '.xlsx':     {kind:'excel', label:'Excel 表格', mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
  '.csv':      {kind:'excel', label:'CSV 数据表', mime:'text/csv; charset=utf-8'},
  '.tsv':      {kind:'excel', label:'TSV 数据表', mime:'text/tab-separated-values; charset=utf-8'},
  '.numbers':  {kind:'excel', label:'Numbers 表格', mime:'application/octet-stream'},
  '.ppt':      {kind:'ppt', label:'PPT 演示', mime:'application/vnd.ms-powerpoint'},
  '.pptx':     {kind:'ppt', label:'PPT 演示', mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation'},
  '.key':      {kind:'ppt', label:'Keynote 演示', mime:'application/octet-stream'},
  '.md':       {kind:'markdown', label:'Markdown 文档', mime:'text/markdown; charset=utf-8'},
  '.markdown': {kind:'markdown', label:'Markdown 文档', mime:'text/markdown; charset=utf-8'},
  '.mdx':      {kind:'markdown', label:'MDX 文档', mime:'text/markdown; charset=utf-8'},
  '.pdf':      {kind:'pdf', label:'PDF 文档', mime:'application/pdf'},
  '.txt':      {kind:'text', label:'纯文本', mime:'text/plain; charset=utf-8'},
  '.log':      {kind:'text', label:'日志文件', mime:'text/plain; charset=utf-8'},
  '.json':     {kind:'data', label:'JSON 数据', mime:'application/json; charset=utf-8'},
  '.jsonl':    {kind:'data', label:'JSONL 数据', mime:'application/x-ndjson; charset=utf-8'},
  '.yaml':     {kind:'data', label:'YAML 配置', mime:'text/yaml; charset=utf-8'},
  '.yml':      {kind:'data', label:'YAML 配置', mime:'text/yaml; charset=utf-8'},
  '.toml':     {kind:'data', label:'TOML 配置', mime:'text/plain; charset=utf-8'},
  '.xml':      {kind:'data', label:'XML 文档', mime:'application/xml; charset=utf-8'},
  '.sql':      {kind:'data', label:'SQL 脚本', mime:'text/plain; charset=utf-8'},
  '.html':     {kind:'text', label:'HTML 文档', mime:'text/plain; charset=utf-8'},
  '.css':      {kind:'text', label:'CSS 样式', mime:'text/css; charset=utf-8'},
  '.zip':      {kind:'archive', label:'ZIP 压缩包', mime:'application/zip'},
  '.tgz':      {kind:'archive', label:'TGZ 压缩包', mime:'application/gzip'},
  '.tar.gz':   {kind:'archive', label:'TAR.GZ 压缩包', mime:'application/gzip'}
}

const FORBIDDEN_FILENAME_RE = /^(?:\.env(?:\..+)?|config\.json|dot-auth\.json|logins\.json|secrets?\..*|credentials?\..*)$/i

export function extractInputExt(fileName) {
  const lower = String(fileName || '').trim().toLowerCase()
  if (lower.endsWith('.tar.gz')) return '.tar.gz'
  return path.extname(lower)
}

export function classifyInputAttachment(fileName, mime = '') {
  const ext = extractInputExt(fileName)
  if (ext && Object.hasOwn(INPUT_EXT_SPECS, ext)) {
    return {...INPUT_EXT_SPECS[ext], ext}
  }
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase()
  const mappedExt = INPUT_ATTACHMENT_MIME_EXT[cleanMime]
  if (mappedExt && Object.hasOwn(INPUT_EXT_SPECS, mappedExt)) {
    return {...INPUT_EXT_SPECS[mappedExt], ext: mappedExt}
  }
  return null
}

export function formatInputByteSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export function sanitizeInputAttachmentName(rawName, {mime = '', existingNames = new Set()} = {}) {
  if (typeof rawName !== 'string' || !rawName.trim()) fail('缺少输入附件文件名', 400, 'invalid_input_filename')
  const trimmed = rawName.trim()
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    fail('输入附件文件名包含非法路径字符', 400, 'invalid_input_filename')
  }
  if (FORBIDDEN_FILENAME_RE.test(trimmed)) {
    fail('禁止上传敏感凭据类配置文件', 400, 'forbidden_input_filename')
  }

  let ext = extractInputExt(trimmed)
  const rawStem = ext ? trimmed.slice(0, -ext.length) : trimmed
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase()
  if (!ext || !Object.hasOwn(INPUT_EXT_SPECS, ext)) {
    const inferred = INPUT_ATTACHMENT_MIME_EXT[cleanMime]
    if (inferred) ext = inferred
  }
  if (!ext || !Object.hasOwn(INPUT_EXT_SPECS, ext)) {
    fail(`暂不支持该附件类型（${ext || cleanMime || '未知格式'}），支持常见图片及 Word / Excel / PPT / Markdown / PDF / CSV / TXT / JSON / ZIP`, 400, 'unsupported_input_type')
  }

  let stem = rawStem
    .replace(/\s+/g, '_')
    .replace(/[^\p{L}\p{N}._()[\]-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
  if (!stem) stem = INPUT_EXT_SPECS[ext].kind === 'image' ? 'image' : 'attachment'

  const maxStemLen = Math.max(1, 88 - ext.length)
  stem = [...stem].slice(0, maxStemLen).join('')

  let candidate = `${stem}${ext}`
  let suffixIdx = 2
  const lowerSet = new Set([...existingNames].map(x => String(x).toLowerCase()))
  while (lowerSet.has(candidate.toLowerCase())) {
    const suf = `_${suffixIdx++}`
    const clippedStem = [...stem].slice(0, Math.max(1, 88 - ext.length - suf.length)).join('')
    candidate = `${clippedStem}${suf}${ext}`
  }
  existingNames.add(candidate)
  return {safeName: candidate, ext, spec: INPUT_EXT_SPECS[ext]}
}

function decodeAttachmentBytes(entry) {
  let declaredMime = typeof entry?.mime === 'string' ? entry.mime.trim() : ''
  let b64 = ''
  if (typeof entry?.data_url === 'string' && entry.data_url.trim()) {
    const rawUrl = entry.data_url.trim()
    const m = rawUrl.match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i)
    if (!m) fail('输入附件 data_url 格式无效，需为 base64 编码', 400, 'invalid_input_encoding')
    if (!declaredMime && m[1]) declaredMime = m[1].trim()
    b64 = m[2].replace(/\s+/g, '')
  } else if (typeof entry?.data_base64 === 'string' && entry.data_base64.trim()) {
    b64 = entry.data_base64.replace(/\s+/g, '')
  } else {
    fail('缺少输入附件内容（data_base64 或 data_url）', 400, 'empty_input_file')
  }

  if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    fail('输入附件 base64 编码格式无效', 400, 'invalid_input_encoding')
  }
  const bytes = Buffer.from(b64, 'base64')
  if (!bytes.length) fail('输入附件内容为空', 400, 'empty_input_file')
  if (bytes.length > MAX_SINGLE_INPUT_BYTES) {
    fail(`单个输入附件不能超过 25MB 上限（当前 ${formatInputByteSize(bytes.length)}）`, 413, 'input_file_too_large')
  }
  return {bytes, declaredMime}
}

function verifyInputFileIntegrity(ext, bytes) {
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    const expected = ext === '.jpg' ? 'jpeg' : ext.slice(1)
    const detected = detectImageFormat(bytes)
    if (!detected || detected !== expected) {
      fail(`图片附件内容与扩展名 ${ext} 不匹配或文件已损坏`, 400, 'invalid_image_signature')
    }
    return
  }
  if (ext === '.gif') {
    const sig = bytes.subarray(0, 6).toString('ascii')
    if (sig !== 'GIF87a' && sig !== 'GIF89a') {
      fail('GIF 图片文件头无效', 400, 'invalid_image_signature')
    }
    return
  }
  if (ext === '.svg') {
    let text = ''
    try {
      text = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    } catch {
      fail('SVG 文件须为有效 UTF-8 文本', 400, 'invalid_svg_content')
    }
    if (!/<svg[\s>]/i.test(text) || /<script[\s>]|javascript:/i.test(text)) {
      fail('SVG 附件缺少有效根标签或包含不安全脚本', 400, 'invalid_svg_content')
    }
  }
}

export function inspectExistingWorkspaceInputs(hubRoot, taskId) {
  const baseRoot = fs.realpathSync(hubRoot)
  const inputsDir = path.join(baseRoot, 'workspaces', taskId, 'inputs')
  const names = new Set()
  let totalBytes = 0
  let count = 0
  if (!fs.existsSync(inputsDir)) return {names, totalBytes, count}
  for (const ent of fs.readdirSync(inputsDir, {withFileTypes: true})) {
    if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue
    try {
      const st = fs.lstatSync(path.join(inputsDir, ent.name))
      if (!st.isFile() || st.isSymbolicLink()) continue
      names.add(ent.name)
      totalBytes += st.size
      count += 1
    } catch {}
  }
  return {names, totalBytes, count}
}

export function parseInputAttachmentsPayload(rawItems, {existingBytes = 0, existingCount = 0, existingNames = new Set()} = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return []
  if (existingCount + rawItems.length > MAX_INPUT_FILE_COUNT) {
    fail(`单任务最多支持添加 ${MAX_INPUT_FILE_COUNT} 个输入附件`, 400, 'too_many_input_files')
  }
  const usedNames = new Set(existingNames)
  let runningBytes = existingBytes
  const parsed = []
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') fail('输入附件条目格式无效', 400, 'invalid_input_item')
    const {bytes, declaredMime} = decodeAttachmentBytes(item)
    runningBytes += bytes.length
    if (runningBytes > MAX_TOTAL_INPUT_BYTES) {
      fail(`单任务输入附件总大小不能超过 50MB 上限（当前累计 ${formatInputByteSize(runningBytes)}）`, 413, 'input_total_too_large')
    }
    const {safeName, ext, spec} = sanitizeInputAttachmentName(item.name || item.filename || '', {
      mime: declaredMime || item.mime || '',
      existingNames: usedNames
    })
    verifyInputFileIntegrity(ext, bytes)
    parsed.push({
      safeName,
      originalName: String(item.name || item.filename || safeName).trim().slice(0, 140),
      ext,
      kind: spec.kind,
      label: spec.label,
      mime: spec.mime,
      rasterRef: Boolean(spec.rasterRef),
      bytes
    })
  }
  return parsed
}

export function writeTaskInputAttachments(ledger, dispatcher, hubRoot, taskId, parsedItems, actor = 'admin') {
  if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
    return {ok: true, files: [], task: dispatcher.view(ledger.task(taskId))}
  }
  const baseRoot = fs.realpathSync(hubRoot)
  const ws = path.join(baseRoot, 'workspaces', taskId)
  const inputsDir = path.join(ws, 'inputs')
  fs.mkdirSync(inputsDir, {recursive: true, mode: 0o700})
  if (fs.realpathSync(inputsDir) !== inputsDir) fail('输入附件目录路径异常', 409)

  const writtenRels = []
  for (const item of parsedItems) {
    const dest = path.resolve(inputsDir, item.safeName)
    if (!dest.startsWith(inputsDir + path.sep)) fail('输入附件路径越界', 403)
    fs.writeFileSync(dest, item.bytes, {
      mode: 0o600,
      flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
    })
    writtenRels.push({
      path: `inputs/${item.safeName}`,
      name: item.safeName,
      size: item.bytes.length,
      kind: item.kind,
      rasterRef: item.rasterRef
    })
  }

  const updated = ledger.tx(() => {
    const cur = ledger.task(taskId)
    const nextSpec = {...(cur.spec || {})}
    const prevInputFiles = Array.isArray(nextSpec.input_files) ? [...nextSpec.input_files] : []
    const byPath = new Map(prevInputFiles.filter(x => x && typeof x.path === 'string').map(x => [x.path, x]))
    for (const w of writtenRels) {
      byPath.set(w.path, {path: w.path, name: w.name, size: w.size, kind: w.kind})
    }
    nextSpec.input_files = [...byPath.values()]

    const rasterAdded = writtenRels.filter(w => w.rasterRef).map(w => w.path)
    if (rasterAdded.length > 0) {
      const refList = Array.isArray(nextSpec.reference_images)
        ? [...nextSpec.reference_images]
        : (nextSpec.reference_image ? [nextSpec.reference_image] : [])
      for (const r of rasterAdded) {
        if (!refList.includes(r)) refList.push(r)
      }
      nextSpec.reference_images = refList
      if (!nextSpec.reference_image) nextSpec.reference_image = rasterAdded[0]
    }

    const nextArtifacts = [...new Set([...(cur.artifacts || []), ...writtenRels.map(w => w.path)])].sort()
    ledger.db.prepare('UPDATE tasks SET spec_json=?,artifacts=? WHERE id=?')
      .run(JSON.stringify(nextSpec), JSON.stringify(nextArtifacts), taskId)
    const summary = writtenRels.length === 1
      ? `${writtenRels[0].path} (${formatInputByteSize(writtenRels[0].size)})`
      : `共 ${writtenRels.length} 个文件：${writtenRels.slice(0, 4).map(w => w.name).join('、')}${writtenRels.length > 4 ? '…' : ''}`
    ledger.event(taskId, actor || 'admin', '添加输入附件', summary)
    return ledger.task(taskId)
  })

  return {
    ok: true,
    files: writtenRels.map(({path: p, name, size, kind}) => ({path: p, name, size, kind})),
    task: dispatcher.view(updated)
  }
}

export function removeTaskInputAttachment(ledger, dispatcher, hubRoot, taskId, rawTarget, actor = 'admin') {
  const curTask = ledger.task(taskId)
  if (!['待拆解', '已分派', '已打回'].includes(curTask.status)) {
    fail(`当前任务状态为「${curTask.status}」，不允许删除输入附件`, 409, 'input_delete_locked')
  }
  const clean = String(rawTarget || '').trim().replace(/^\/+/, '')
  const rel = clean.startsWith('inputs/') ? clean : `inputs/${clean}`
  const baseName = rel.slice('inputs/'.length)
  if (!baseName || baseName.includes('/') || baseName.includes('\\') || baseName.includes('..') || baseName.includes('\0')) {
    fail('待删除的输入附件路径无效', 400, 'invalid_input_filename')
  }
  const baseRoot = fs.realpathSync(hubRoot)
  const inputsDir = path.join(baseRoot, 'workspaces', taskId, 'inputs')
  const filePath = path.resolve(inputsDir, baseName)
  if (fs.existsSync(inputsDir) && filePath.startsWith(inputsDir + path.sep)) {
    try {
      const st = fs.lstatSync(filePath)
      if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(filePath)
    } catch {}
  }

  const updated = ledger.tx(() => {
    const cur = ledger.task(taskId)
    const nextSpec = {...(cur.spec || {})}
    if (Array.isArray(nextSpec.input_files)) {
      nextSpec.input_files = nextSpec.input_files.filter(f => f && f.path !== rel)
      if (nextSpec.input_files.length === 0) delete nextSpec.input_files
    }
    if (Array.isArray(nextSpec.reference_images)) {
      nextSpec.reference_images = nextSpec.reference_images.filter(p => p !== rel)
      if (nextSpec.reference_images.length === 0) delete nextSpec.reference_images
    }
    if (nextSpec.reference_image === rel) {
      const nextFallback = Array.isArray(nextSpec.reference_images) ? nextSpec.reference_images[0] : undefined
      if (nextFallback) nextSpec.reference_image = nextFallback
      else delete nextSpec.reference_image
    }
    const nextArtifacts = (cur.artifacts || []).filter(a => a !== rel)
    ledger.db.prepare('UPDATE tasks SET spec_json=?,artifacts=? WHERE id=?')
      .run(JSON.stringify(nextSpec), JSON.stringify(nextArtifacts), taskId)
    ledger.event(taskId, actor || 'admin', '移除输入附件', rel)
    return ledger.task(taskId)
  })
  return {ok: true, removed: rel, task: dispatcher.view(updated)}
}

export function listWorkspaceUserInputFiles(workspace, {excludeNames = new Set()} = {}) {
  const inputsDir = path.join(workspace, 'inputs')
  if (!fs.existsSync(inputsDir)) return []
  let realInputs
  try {
    realInputs = fs.realpathSync(inputsDir)
    if (realInputs !== path.join(fs.realpathSync(workspace), 'inputs')) return []
  } catch {
    return []
  }
  const out = []
  const entries = fs.readdirSync(realInputs, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue
    if (excludeNames.has(ent.name) || excludeNames.has(`inputs/${ent.name}`)) continue
    const full = path.join(realInputs, ent.name)
    try {
      const st = fs.lstatSync(full)
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_SINGLE_INPUT_BYTES) continue
      const cls = classifyInputAttachment(ent.name) || {kind: 'file', label: '本地文件', ext: path.extname(ent.name).toLowerCase()}
      out.push({
        name: ent.name,
        relPath: `inputs/${ent.name}`,
        fullPath: full,
        size: st.size,
        kind: cls.kind,
        label: cls.label
      })
    } catch {}
  }
  return out
}

export function buildTaskInputFilesBrief(task, workspace, {targetDir = null, excludeNames = new Set()} = {}) {
  const items = listWorkspaceUserInputFiles(workspace, {excludeNames})
  if (!items.length) return ''
  let realWs = workspace
  let realTarget = targetDir
  try { realWs = fs.realpathSync(workspace) } catch {}
  try { if (targetDir) realTarget = fs.realpathSync(targetDir) } catch {}
  const inSeparateWorktree = Boolean(realTarget && realTarget !== realWs)

  const lines = items.map(item => {
    const absHint = inSeparateWorktree ? `（当前代码工作区可直接读取绝对路径：\`${path.join(realWs, 'inputs', item.name)}\`）` : ''
    return `- \`${item.relPath}\` — ${item.label}，${formatInputByteSize(item.size)}${absHint}`
  })
  return `## 任务输入附件（共 ${items.length} 项）\n\n` +
    `以下为用户新建任务时附带的原始图片或参考文档，已就绪于任务工作区 \`inputs/\` 目录：\n\n` +
    `${lines.join('\n')}\n\n` +
    `> 请结合任务说明按需读取上述输入附件（图片可直接视觉检视，Office / PDF / Markdown / 数据表格可直接解析读取；严禁将其误当作需要删除的临时构建产物）。`
}

export function collectRemoteInputAttachments(workspace, {excludeNames = new Set()} = {}) {
  const items = listWorkspaceUserInputFiles(workspace, {excludeNames})
  const out = []
  let total = 0
  for (const item of items) {
    if (total + item.size > MAX_TOTAL_INPUT_BYTES) break
    let fd
    try {
      fd = fs.openSync(item.fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      const st = fs.fstatSync(fd)
      if (!st.isFile() || st.nlink !== 1 || st.size > MAX_SINGLE_INPUT_BYTES) continue
      const bytes = fs.readFileSync(fd)
      total += bytes.length
      out.push({
        name: item.name,
        size: bytes.length,
        content_base64: bytes.toString('base64')
      })
    } catch {
      continue
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch {}
      }
    }
  }
  return out
}
