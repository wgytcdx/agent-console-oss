import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const JARVIS_ANDROID_APP_ID = 'local.jarvis.android'

const releaseCache = new Map()

export function defaultJarvisApkDirs(hubRoot) {
  const envDir = String(process.env.JARVIS_ANDROID_APK_DIR || '').trim()
  if (envDir) return [path.resolve(envDir)]
  if (!hubRoot) return []
  const jarvisRepoRoot = path.resolve(hubRoot, '..', '..', 'jarvis')
  return [
    path.join(jarvisRepoRoot, 'android', 'app', 'build', 'outputs', 'apk', 'release'),
    path.join(jarvisRepoRoot, 'android', 'app', 'build', 'outputs', 'apk', 'debug')
  ]
}

function readJarvisRepoLatestNote(jarvisRepoRoot, expectedVersion = '') {
  if (!jarvisRepoRoot) return null
  try {
    const msgFile = path.join(jarvisRepoRoot, '.git', 'COMMIT_EDITMSG')
    if (fs.existsSync(msgFile)) {
      const out = fs.readFileSync(msgFile, 'utf8')
        .split('\n')
        .filter(line => !line.startsWith('#'))
        .join('\n')
        .trim()
      if (out) {
        const verTag = out.match(/\bv(\d+\.\d+\.\d+)\b/)?.[1] || ''
        if (!verTag || !expectedVersion || verTag === expectedVersion) {
          return out.slice(0, 600)
        }
      }
    }
  } catch {
    // Ignore git metadata read errors.
  }
  return null
}

function inspectSingleApkDir(dir, jarvisRepoRoot = null) {
  if (!dir) return null
  const resolvedDir = path.resolve(dir)
  const metaFile = path.join(resolvedDir, 'output-metadata.json')
  if (!fs.existsSync(metaFile)) return null

  let meta
  try {
    meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  } catch {
    return null
  }
  if (meta?.applicationId && String(meta.applicationId).trim() !== JARVIS_ANDROID_APP_ID) {
    return null
  }
  const el = Array.isArray(meta?.elements) ? meta.elements[0] : null
  const versionCode = Number(el?.versionCode)
  const versionName = typeof el?.versionName === 'string' ? el.versionName.trim() : ''
  const outputFile = typeof el?.outputFile === 'string' && /^[\w.-]+\.apk$/.test(el.outputFile)
    ? el.outputFile
    : 'app-debug.apk'
  if (!Number.isInteger(versionCode) || versionCode < 1 || !versionName) return null

  const apkPath = path.resolve(resolvedDir, outputFile)
  if (path.dirname(apkPath) !== resolvedDir) return null

  let lstat
  try {
    lstat = fs.lstatSync(apkPath)
  } catch {
    return null
  }
  if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size <= 0) return null

  const cacheKey = `${apkPath}:${lstat.mtimeMs}:${lstat.size}:${versionCode}:${versionName}`
  const hit = releaseCache.get(apkPath)
  if (hit && hit.key === cacheKey) return hit.value

  const hash = createHash('sha256')
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(apkPath, openFlags)
  try {
    const buf = Buffer.allocUnsafe(64 * 1024)
    let bytesRead = 0
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  const sha256 = hash.digest('hex')

  let notes = null
  const notesFile = path.join(resolvedDir, 'release-notes.txt')
  if (fs.existsSync(notesFile)) {
    try {
      notes = fs.readFileSync(notesFile, 'utf8').trim().slice(0, 600)
    } catch {
      notes = null
    }
  }
  if (!notes) {
    notes = readJarvisRepoLatestNote(jarvisRepoRoot, versionName)
  }

  const safeVerFile = versionName.replace(/[^A-Za-z0-9._-]/g, '_')
  const value = {
    app_id: JARVIS_ANDROID_APP_ID,
    version_code: versionCode,
    version_name: versionName,
    file_name: `jarvis-android-v${safeVerFile}.apk`,
    size_bytes: lstat.size,
    sha256,
    published_at: new Date(lstat.mtimeMs).toISOString(),
    notes: notes || `Jarvis 安卓原生版 v${versionName} 尾网在线更新包`,
    mtime_ms: lstat.mtimeMs,
    apk_path: apkPath
  }
  releaseCache.set(apkPath, {key: cacheKey, value})
  return value
}

export function resolveJarvisAndroidRelease({hubRoot = null, apkDir = null} = {}) {
  const dirs = apkDir
    ? (Array.isArray(apkDir) ? apkDir : [apkDir])
    : defaultJarvisApkDirs(hubRoot)
  const jarvisRepoRoot = hubRoot ? path.resolve(hubRoot, '..', '..', 'jarvis') : null

  let best = null
  for (const candidateDir of dirs) {
    const rel = inspectSingleApkDir(candidateDir, jarvisRepoRoot)
    if (!rel) continue
    if (
      !best ||
      rel.version_code > best.version_code ||
      (rel.version_code === best.version_code && rel.mtime_ms > best.mtime_ms)
    ) {
      best = rel
    }
  }
  return best
}

export function publicJarvisAndroidUpdate(opts = {}) {
  const rel = resolveJarvisAndroidRelease(opts)
  if (!rel) return null
  const {apk_path: _apkPath, mtime_ms: _mtimeMs, ...pub} = rel
  return pub
}
