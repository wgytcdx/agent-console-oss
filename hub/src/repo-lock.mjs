import fs from 'node:fs'
import path from 'node:path'
import {fail} from './config.mjs'

export const globalRepoLocks = new Map()

export function normalizeRepoLockKey(repoPath) {
  if (!repoPath || typeof repoPath !== 'string') {
    fail('仓库路径无效，无法获取并发互斥锁', 400, 'invalid_repo_path')
  }
  const abs = path.resolve(repoPath)
  try {
    if (fs.existsSync(abs)) return fs.realpathSync(abs)
  } catch {}
  return abs
}

export function isRepoLocked(repoPath, lockMap = globalRepoLocks) {
  if (!repoPath || typeof repoPath !== 'string') return false
  try {
    return lockMap.has(normalizeRepoLockKey(repoPath))
  } catch {
    return false
  }
}

/**
 * Process-wide per-repository async FIFO mutex keyed by canonicalized `realpath(repoPath)`.
 * Shared across `pty-sessions`, `self-iterate`, and `workspace-gc` so concurrent `/land`,
 * `/push`, `/release`, and worktree GC operations on the same repository never race.
 */
export async function withRepoLock(repoPath, fn, lockMap = globalRepoLocks) {
  if (typeof fn !== 'function') fail('withRepoLock 需要可执行回调函数', 400, 'invalid_lock_callback')
  const key = normalizeRepoLockKey(repoPath)
  const prev = lockMap.get(key) || Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = prev.then(() => gate, () => gate)
  lockMap.set(key, tail)
  try {
    await prev
  } catch {}
  try {
    return await fn()
  } finally {
    release()
    if (lockMap.get(key) === tail) {
      lockMap.delete(key)
    }
  }
}
