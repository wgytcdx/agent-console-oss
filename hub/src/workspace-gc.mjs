import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {root} from './config.mjs'
import {isRepoLocked} from './repo-lock.mjs'
import {isTaskReleaseRunning} from './self-iterate.mjs'

export const TERMINAL_GC_STATUSES=new Set(['已通过','已打回'])
export const GC_TARGET_SUBDIRS=Object.freeze(['repository','repo'])
export const PROTECTED_WORKSPACE_ENTRIES=new Set([
  'outputs',
  'inputs',
  'REPLY.md',
  'TASK.md',
  'PROGRESS.md',
  'child-artifacts'
])

function gitRun(cwd,...args) {
  return execFileSync(
    '/usr/bin/git',
    ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,...args],
    {stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024}
  )
}

export function formatBytes(bytes) {
  const n=Number(bytes || 0)
  if(!Number.isFinite(n) || n<=0) return '0 B'
  const units=['B','KB','MB','GB','TB']
  let val=n, idx=0
  while(val>=1024 && idx<units.length-1) {
    val/=1024
    idx++
  }
  return `${idx===0 ? Math.round(val) : val.toFixed(2)} ${units[idx]}`
}

/**
 * Safely computes disk usage of a directory without ever traversing symlinks
 * (prevents double-counting or escaping into symlinked source node_modules).
 */
export function measureDirBytesSafe(dirPath) {
  let total=0
  const stack=[dirPath]
  while(stack.length) {
    const cur=stack.pop()
    let entries
    try {
      entries=fs.readdirSync(cur,{withFileTypes:true})
    } catch {
      continue
    }
    for(const ent of entries) {
      const full=path.join(cur,ent.name)
      let st
      try {
        st=fs.lstatSync(full)
      } catch {
        continue
      }
      if(st.isSymbolicLink()) continue
      if(st.isDirectory()) {
        stack.push(full)
      } else if(st.isFile()) {
        total+=st.size
      }
    }
  }
  return total
}

function tableExists(db,tableName) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName))
  } catch {
    return false
  }
}

function isSpecReleaseRunning(specJson) {
  if(!specJson || typeof specJson!=='string') return false
  try {
    const sp=JSON.parse(specJson)
    return sp?.release?.state==='running'
  } catch {
    return false
  }
}

function loadLedgerGcState(db) {
  if(!tableExists(db,'tasks')) {
    throw new Error('账本数据库缺少 tasks 表，拒绝执行工作区清理')
  }
  const cols=new Set(db.prepare('PRAGMA table_info(tasks)').all().map(c=>c.name))
  const selectCols=['id','status','updated_at']
  for(const opt of ['run_id','parent_id','repository','worktree_path','spec_json']) {
    if(cols.has(opt)) selectCols.push(opt)
  }
  const rows=db.prepare(`SELECT ${selectCols.join(', ')} FROM tasks`).all()
  const tasksById=new Map()
  const activeParentIds=new Set()
  const activeReleaseTaskIds=new Set()
  for(const row of rows) {
    tasksById.set(row.id,row)
    if(row.parent_id && !TERMINAL_GC_STATUSES.has(row.status)) {
      activeParentIds.add(row.parent_id)
    }
    if(isTaskReleaseRunning(row.id) || isSpecReleaseRunning(row.spec_json)) {
      activeReleaseTaskIds.add(row.id)
    }
  }

  const activeRunTaskIds=new Set()
  if(tableExists(db,'task_runs')) {
    for(const r of db.prepare("SELECT DISTINCT task_id FROM task_runs WHERE state <> 'settled'").all()) {
      if(r?.task_id) activeRunTaskIds.add(r.task_id)
    }
  }

  const queuedTaskIds=new Set()
  if(tableExists(db,'dispatch_queue')) {
    for(const r of db.prepare('SELECT task_id FROM dispatch_queue').all()) {
      if(r?.task_id) queuedTaskIds.add(r.task_id)
    }
  }

  const activePtyTaskIds=new Set()
  const activePtyWorktrees=new Set()
  if(tableExists(db,'pty_sessions')) {
    try {
      for(const r of db.prepare("SELECT task_id, worktree_path FROM pty_sessions WHERE state NOT IN ('closed','pushed')").all()) {
        if(r?.task_id) activePtyTaskIds.add(r.task_id)
        if(r?.worktree_path) {
          activePtyWorktrees.add(path.resolve(r.worktree_path))
          try {if(fs.existsSync(r.worktree_path)) activePtyWorktrees.add(fs.realpathSync(r.worktree_path))} catch {}
        }
      }
    } catch {}
  }

  return {tasksById,activeRunTaskIds,queuedTaskIds,activeParentIds,activeReleaseTaskIds,activePtyTaskIds,activePtyWorktrees,taskCols:cols}
}

function isTaskStillEligibleLive(db,taskId,cutoffMs,taskCols) {
  try {
    const selectCols=['id','status','updated_at']
    for(const opt of ['run_id','spec_json']) {
      if(taskCols.has(opt)) selectCols.push(opt)
    }
    const live=db.prepare(`SELECT ${selectCols.join(', ')} FROM tasks WHERE id=?`).get(taskId)
    if(!live || !TERMINAL_GC_STATUSES.has(live.status) || live.run_id) return false
    const updatedMs=Date.parse(live.updated_at)
    if(!Number.isFinite(updatedMs) || updatedMs>cutoffMs) return false
    if(isTaskReleaseRunning(taskId) || isSpecReleaseRunning(live.spec_json)) return false
    if(tableExists(db,'task_runs')) {
      const activeRun=db.prepare("SELECT 1 FROM task_runs WHERE task_id=? AND state <> 'settled' LIMIT 1").get(taskId)
      if(activeRun) return false
    }
    if(tableExists(db,'dispatch_queue')) {
      const queued=db.prepare('SELECT 1 FROM dispatch_queue WHERE task_id=? LIMIT 1').get(taskId)
      if(queued) return false
    }
    if(tableExists(db,'pty_sessions')) {
      const activePty=db.prepare("SELECT 1 FROM pty_sessions WHERE task_id=? AND state NOT IN ('closed','pushed') LIMIT 1").get(taskId)
      if(activePty) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Checks whether `dirPath` (strictly `<taskDir>/repository`) is a registered Git worktree
 * linked back to a parent repository. Never follows symlinks.
 */
function detectRegisteredWorktree(dirPath,taskRepository=null) {
  const dotGit=path.join(dirPath,'.git')
  let st
  try {
    st=fs.lstatSync(dotGit)
  } catch {
    return {isWorktree:false,repoRoot:null}
  }
  if(!st.isFile() || st.isSymbolicLink()) {
    return {isWorktree:false,repoRoot:null}
  }
  let gitPtr=''
  try {
    gitPtr=fs.readFileSync(dotGit,'utf8').trim()
  } catch {
    return {isWorktree:false,repoRoot:null}
  }
  const m=gitPtr.match(/^gitdir:\s*(.+)$/im)
  if(!m) return {isWorktree:false,repoRoot:null}

  let wtGitDir=''
  try {
    wtGitDir=fs.realpathSync(path.resolve(dirPath,m[1].trim()))
  } catch {
    return {isWorktree:false,repoRoot:null}
  }

  let commonGitDir=''
  try {
    const commRel=fs.readFileSync(path.join(wtGitDir,'commondir'),'utf8').trim()
    if(commRel) commonGitDir=fs.realpathSync(path.resolve(wtGitDir,commRel))
  } catch {
    return {isWorktree:false,repoRoot:null}
  }
  if(!commonGitDir) return {isWorktree:false,repoRoot:null}

  const worktreesBase=path.join(commonGitDir,'worktrees')
  if(!wtGitDir.startsWith(worktreesBase+path.sep)) {
    return {isWorktree:false,repoRoot:null}
  }

  let repoRoot=null
  if(taskRepository && fs.existsSync(taskRepository)) {
    try {
      const repoReal=fs.realpathSync(taskRepository)
      const repoCommon=gitRun(repoReal,'rev-parse','--path-format=absolute','--git-common-dir').trim()
      if(repoCommon && fs.realpathSync(repoCommon)===commonGitDir) {
        repoRoot=repoReal
      }
    } catch {}
  }
  if(!repoRoot && path.basename(commonGitDir)==='.git') {
    const parent=path.dirname(commonGitDir)
    if(fs.existsSync(parent)) {
      try {repoRoot=fs.realpathSync(parent)} catch {}
    }
  }
  return {isWorktree:Boolean(repoRoot),repoRoot}
}

function assertStrictlyInsideTaskDir(candidatePath,taskDirReal,wsRootReal) {
  let st
  try {
    st=fs.lstatSync(candidatePath)
  } catch(e) {
    if(e?.code==='ENOENT') return {ok:false,skip:true}
    return {ok:false,code:'lstat_failed',message:e?.message || String(e)}
  }
  if(st.isSymbolicLink()) {
    return {ok:false,code:'symlink_skipped',message:'拒绝清理符号链接目录以防路径逃逸'}
  }
  if(!st.isDirectory()) {
    return {ok:false,skip:true}
  }
  let candReal
  try {
    candReal=fs.realpathSync(candidatePath)
  } catch(e) {
    return {ok:false,code:'realpath_failed',message:e?.message || String(e)}
  }
  if(
    candReal!==candidatePath ||
    !candReal.startsWith(taskDirReal+path.sep) ||
    !candReal.startsWith(wsRootReal+path.sep)
  ) {
    return {ok:false,code:'path_escape_blocked',message:'目标目录未严格位于任务工作区内，已阻止清理'}
  }
  return {ok:true,candReal}
}

/**
 * Safely garbage-collects `repository/` worktrees and uncontrolled nested `repo/`
 * directories inside expired terminal (`已通过` / `已打回`) task workspaces.
 *
 * Guarantees:
 * - Never touches non-terminal tasks (`执行中`, `待验收`, `已分派`, `待拆解`),
 *   including split parent tasks (`status='执行中' AND run_id=NULL`).
 * - Never touches directories without a matching ledger DB row or with any active run/queue entry.
 * - Never deletes `outputs/`, `inputs/`, `REPLY.md`, `TASK.md`, `PROGRESS.md`, or `child-artifacts/`.
 * - Defaults to `dryRun = true`.
 */
export function runWorkspaceGc({
  workspacesDir=path.join(root,'workspaces'),
  ledgerDbPath=path.join(root,'data','ledger.sqlite'),
  db=null,
  retentionHours=24,
  dryRun=true,
  pruneGitRepos=true,
  nowMs=Date.now()
}={}) {
  const effectiveDryRun=dryRun!==false
  const effectivePruneGit=pruneGitRepos!==false
  if(typeof retentionHours!=='number' || !Number.isFinite(retentionHours) || retentionHours<0) {
    throw new RangeError(`retentionHours 必须为非负有限数值，收到：${retentionHours}`)
  }

  let ownDb=false
  let handle=db
  if(!handle) {
    if(!ledgerDbPath || !fs.existsSync(ledgerDbPath)) {
      throw new Error(`找不到账本数据库：${ledgerDbPath || '(未指定)'}`)
    }
    handle=new DatabaseSync(ledgerDbPath,{readOnly:true})
    try {handle.exec('PRAGMA busy_timeout=5000')} catch {}
    ownDb=true
  }

  const removedDirs=[]
  const prunedRepos=[]
  const errors=[]
  let scanned=0
  let eligible=0
  let freedBytes=0

  try {
    const {tasksById,activeRunTaskIds,queuedTaskIds,activeParentIds,activeReleaseTaskIds,activePtyTaskIds,activePtyWorktrees,taskCols}=loadLedgerGcState(handle)

    if(!workspacesDir || !fs.existsSync(workspacesDir)) {
      return {scanned,eligible,removedDirs,freedBytes,prunedRepos,errors,dryRun:effectiveDryRun}
    }

    const wsRootReal=fs.realpathSync(workspacesDir)
    const cutoffMs=nowMs-retentionHours*3600*1000
    const reposToPrune=new Set()

    const entries=fs.readdirSync(wsRootReal,{withFileTypes:true})
      .sort((a,b)=>a.name.localeCompare(b.name))

    for(const ent of entries) {
      const taskId=ent.name
      const taskDir=path.join(wsRootReal,taskId)
      let taskStat
      try {
        taskStat=fs.lstatSync(taskDir)
      } catch {
        continue
      }
      if(taskStat.isSymbolicLink() || !taskStat.isDirectory()) continue
      scanned++

      const task=tasksById.get(taskId)
      if(!task) continue
      if(!TERMINAL_GC_STATUSES.has(task.status)) continue
      if(task.run_id) continue
      if(activeRunTaskIds.has(taskId)) continue
      if(queuedTaskIds.has(taskId)) continue
      if(activeParentIds.has(taskId)) continue
      if(activeReleaseTaskIds.has(taskId)) continue
      if(activePtyTaskIds.has(taskId)) continue

      const updatedMs=Date.parse(task.updated_at)
      if(!Number.isFinite(updatedMs) || updatedMs>cutoffMs) continue

      let taskDirReal
      try {
        taskDirReal=fs.realpathSync(taskDir)
      } catch(e) {
        errors.push({taskId,subdir:null,path:taskDir,code:'task_dir_realpath_failed',message:e?.message || String(e)})
        continue
      }
      if(taskDirReal!==taskDir || !taskDirReal.startsWith(wsRootReal+path.sep)) {
        errors.push({taskId,subdir:null,path:taskDir,code:'task_dir_escape_blocked',message:'任务目录路径逃逸校验失败'})
        continue
      }

      eligible++

      for(const subdir of GC_TARGET_SUBDIRS) {
        if(PROTECTED_WORKSPACE_ENTRIES.has(subdir)) continue
        const candidatePath=path.join(taskDirReal,subdir)
        const check=assertStrictlyInsideTaskDir(candidatePath,taskDirReal,wsRootReal)
        if(!check.ok) {
          if(!check.skip) {
            errors.push({taskId,subdir,path:candidatePath,code:check.code,message:check.message})
          }
          continue
        }
        const {candReal}=check
        if(activePtyWorktrees.has(candReal)) continue
        const bytes=measureDirBytesSafe(candReal)
        const wtInfo=subdir==='repository'
          ? detectRegisteredWorktree(candReal,task.repository || null)
          : {isWorktree:false,repoRoot:null}
        if(wtInfo.repoRoot && isRepoLocked(wtInfo.repoRoot)) continue

        if(effectiveDryRun) {
          removedDirs.push({
            taskId,
            subdir,
            path:candReal,
            bytes,
            isWorktree:wtInfo.isWorktree,
            repoRoot:wtInfo.repoRoot
          })
          freedBytes+=bytes
          continue
        }

        if(!isTaskStillEligibleLive(handle,taskId,cutoffMs,taskCols)) continue

        try {
          if(subdir==='repository' && wtInfo.isWorktree && wtInfo.repoRoot) {
            reposToPrune.add(wtInfo.repoRoot)
            try {
              gitRun(wtInfo.repoRoot,'worktree','remove','--force',candReal)
            } catch {
              // Fall back to verified safe directory removal + prune if worktree metadata is stale.
            }
            if(fs.existsSync(candReal)) {
              const recheck=assertStrictlyInsideTaskDir(candReal,taskDirReal,wsRootReal)
              if(!recheck.ok) {
                if(!recheck.skip) throw new Error(recheck.message)
              } else {
                fs.rmSync(recheck.candReal,{recursive:true,force:true})
              }
            }
          } else {
            fs.rmSync(candReal,{recursive:true,force:true})
          }
          removedDirs.push({
            taskId,
            subdir,
            path:candReal,
            bytes,
            isWorktree:wtInfo.isWorktree,
            repoRoot:wtInfo.repoRoot
          })
          freedBytes+=bytes
        } catch(e) {
          errors.push({
            taskId,
            subdir,
            path:candReal,
            code:'remove_failed',
            message:e?.message || String(e)
          })
        }
      }
    }

    if(!effectiveDryRun && effectivePruneGit && reposToPrune.size>0) {
      for(const repoRoot of [...reposToPrune].sort()) {
        if(isRepoLocked(repoRoot)) continue
        try {
          gitRun(repoRoot,'worktree','prune')
          prunedRepos.push(repoRoot)
        } catch(e) {
          errors.push({
            taskId:null,
            subdir:null,
            path:repoRoot,
            code:'git_prune_failed',
            message:e?.message || String(e)
          })
        }
      }
    }
  } finally {
    if(ownDb && handle) {
      try {handle.close()} catch {}
    }
  }

  return {
    scanned,
    eligible,
    removedDirs,
    freedBytes,
    prunedRepos,
    errors,
    dryRun:effectiveDryRun
  }
}
