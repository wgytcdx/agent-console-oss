import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SENSITIVE_PATH_SEGMENT_RE = /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.codex|\.gemini|\.claude|\.jarvis|\.agent-console|\.dsh-bridge-client|cloudbase-dsh|Keychains|LaunchAgents|LaunchDaemons|Messages|Mail|Cookies|Clash|clash|mihomo|verge)(?:\/|$)|^\/(?:System|etc|private\/etc|usr|bin|sbin|Applications|Library)(?:\/|$)/i

export function resolveExistingAncestorRealpath(targetAbs) {
  let cur = path.resolve(String(targetAbs || ''))
  const suffix = []
  while (cur && cur !== path.dirname(cur)) {
    if (fs.existsSync(cur)) {
      try {
        const real = fs.realpathSync(cur)
        return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real
      } catch {
        break
      }
    }
    suffix.push(path.basename(cur))
    cur = path.dirname(cur)
  }
  return path.resolve(String(targetAbs || ''))
}

export function expandUserPath(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim()
  const effectiveHome = path.resolve(String(homeDir || os.homedir()))
  if (!s || s === '~') return effectiveHome
  if (s.startsWith('~/')) return path.resolve(effectiveHome, s.slice(2))
  if (!path.isAbsolute(s)) return path.resolve(effectiveHome, s)
  return path.resolve(s)
}

export function toTildeDisplay(absPath, homeDir = os.homedir()) {
  const effectiveHome = path.resolve(String(homeDir || os.homedir()))
  const effectiveHomeReal = resolveExistingAncestorRealpath(effectiveHome)
  const resolved = path.resolve(String(absPath || ''))
  for (const base of effectiveHomeReal !== effectiveHome ? [effectiveHome, effectiveHomeReal] : [effectiveHome]) {
    if (resolved === base) return '~'
    if (resolved.startsWith(`${base}${path.sep}`)) {
      return `~/${resolved.slice(base.length + 1).split(path.sep).join('/')}`
    }
  }
  return resolved.replace(/^\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//, '~/')
}

export function assertSafeHomeSubpath(rawPath, {
  homeDir = os.homedir(),
  allowHomeItself = false,
  forbiddenRe = SENSITIVE_PATH_SEGMENT_RE,
  errorCode = 'SAFE_PATH_FORBIDDEN'
} = {}) {
  const effectiveHome = path.resolve(String(homeDir || os.homedir()))
  const effectiveHomeReal = resolveExistingAncestorRealpath(effectiveHome)
  const resolvedAbs = expandUserPath(rawPath, effectiveHome)
  const realAbs = resolveExistingAncestorRealpath(resolvedAbs)
  const lexWithin = allowHomeItself
    ? (resolvedAbs === effectiveHome || resolvedAbs.startsWith(`${effectiveHome}${path.sep}`))
    : resolvedAbs.startsWith(`${effectiveHome}${path.sep}`)
  const realWithin = allowHomeItself
    ? (realAbs === effectiveHomeReal || realAbs.startsWith(`${effectiveHomeReal}${path.sep}`) || realAbs === effectiveHome || realAbs.startsWith(`${effectiveHome}${path.sep}`))
    : (realAbs.startsWith(`${effectiveHomeReal}${path.sep}`) || realAbs.startsWith(`${effectiveHome}${path.sep}`))
  if (!lexWithin || !realWithin || forbiddenRe.test(resolvedAbs) || forbiddenRe.test(realAbs)) {
    throw Object.assign(
      new Error(`安全边界拦截：路径越界或命中受保护敏感目录 (${toTildeDisplay(resolvedAbs, effectiveHome)})`),
      {status: 403, code: errorCode}
    )
  }
  return {
    abs_path: resolvedAbs,
    real_path: realAbs,
    display_path: toTildeDisplay(realAbs, effectiveHome)
  }
}

export function atomicWritePrivateJson(filePath, dataObj, {dirMode = 0o700, fileMode = 0o600} = {}) {
  const resolvedFile = path.resolve(filePath)
  const dir = path.dirname(resolvedFile)
  fs.mkdirSync(dir, {recursive: true, mode: dirMode})
  if (fs.existsSync(resolvedFile) && fs.lstatSync(resolvedFile).isSymbolicLink()) {
    throw Object.assign(new Error(`拒绝覆盖符号链接目标: ${path.basename(resolvedFile)}`), {
      status: 403,
      code: 'SYMLINK_WRITE_FORBIDDEN'
    })
  }
  const tmpFile = `${resolvedFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(tmpFile, flags, fileMode)
  try {
    fs.fchmodSync(fd, fileMode)
    const buf = Buffer.from(JSON.stringify(dataObj, null, 2), 'utf8')
    fs.writeSync(fd, buf, 0, buf.length, 0)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpFile, resolvedFile)
  return resolvedFile
}
