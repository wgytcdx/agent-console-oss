import fs from 'node:fs'
import path from 'node:path'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {fail} from './config.mjs'
import {isScannedProject} from './projects.mjs'
import {IGNORED_ARTIFACT_DIRS,isIgnoredArtifactPath} from './ledger.mjs'

const execFileAsync=promisify(execFile)

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,...args],
    {stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024})
}

async function gitAsync(cwd,...args) {
  const {stdout}=await execFileAsync(
    '/usr/bin/git',
    ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024}
  )
  return stdout
}

const safeIgnore=`node_modules/
**/node_modules/
dist/
build/
**/build/
target/
.gradle/
.DS_Store
.env
.env.*
*.pem
*.key
*.bak
`

function bootstrapGitIfScanned(cwd) {
  if(!isScannedProject(cwd)) return false
  try {
    if(!fs.existsSync(path.join(cwd,'.git'))) {
      git(cwd,'init','-b','main')
      const ignoreFile=path.join(cwd,'.gitignore')
      if(!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile,safeIgnore,{mode:0o644})
    }
    try {
      if(git(cwd,'rev-parse','--verify','HEAD').trim()) return true
    } catch {}
    git(cwd,'add','.')
    git(cwd,'-c','user.name=Agent Console','-c','user.email=agent@local','commit','--allow-empty','-m','chore: agent-console baseline')
    return true
  } catch {
    return false
  }
}

export function repository(input) {
  try {
    const cwd=fs.realpathSync(input)
    try {
      if(git(cwd,'rev-parse','--show-toplevel').trim()===cwd && git(cwd,'rev-parse','--verify','HEAD').trim()) return cwd
    } catch {
      if(bootstrapGitIfScanned(cwd) && git(cwd,'rev-parse','--show-toplevel').trim()===cwd && git(cwd,'rev-parse','--verify','HEAD').trim()) {
        return cwd
      }
    }
  } catch {}
  fail('需要已提交初始版本的 Git 仓库根目录',409,'invalid_repository')
}

const MAX_INHERIT_FILE_BYTES=16*1024*1024

export function taskWantsUncommittedBaseline(task) {
  const sp=task?.spec
  if(!sp || typeof sp!=='object') return false
  return sp.include_uncommitted===true || sp.inherit_uncommitted===true || sp.workspace_baseline_mode==='include_uncommitted'
}

export function resolveBaselineHead(repoInput,task=null) {
  const repo=repository(repoInput)
  const requested=typeof task?.spec?.base_head==='string' && task.spec.base_head.trim()
    ? task.spec.base_head.trim()
    : (typeof task?.spec?.baseline_ref==='string' && task.spec.baseline_ref.trim() ? task.spec.baseline_ref.trim() : 'HEAD')
  if(requested!=='HEAD' && !/^(?!-)[A-Za-z0-9._/@^~-]+$/.test(requested)) {
    fail(`指定的基线引用格式无效：${requested}`,409,'invalid_base_head')
  }
  try {
    const sha=git(repo,'rev-parse','--verify',`${requested}^{commit}`).trim()
    return {repo,requested,head:sha}
  } catch {
    fail(`无法解析指定的基线 HEAD/引用：${requested}`,409,'invalid_base_head')
  }
}

export function inspectSourceUncommitted(repoInput) {
  const repo=repository(repoInput)
  const raw=git(repo,'status','--porcelain','-z','-uall')
  if(!raw) return {entries:[],eligible:[],skipped:[]}
  const tokens=raw.split('\0')
  const entries=[]
  for(let i=0;i<tokens.length;) {
    const rec=tokens[i++]
    if(!rec || rec.length<4) continue
    const xy=rec.slice(0,2)
    const filePath=rec.slice(3)
    let oldPath=null
    if(xy[0]==='R' || xy[0]==='C' || xy[1]==='R' || xy[1]==='C') {
      oldPath=tokens[i++] || null
    }
    entries.push({xy,path:filePath,oldPath})
  }
  const eligible=[], skipped=[]
  for(const ent of entries) {
    const rel=ent.path.replace(/\\/g,'/')
    if(!rel || rel.includes('..') || isIgnoredArtifactPath('repository/'+rel)) {
      skipped.push({path:rel,reason:'ignored_or_unsafe'})
      continue
    }
    const deleted=ent.xy[0]==='D' || ent.xy[1]==='D'
    const full=path.join(repo,rel)
    const st=fs.lstatSync(full,{throwIfNoEntry:false})
    if(!st) {
      if(deleted) eligible.push({...ent,path:rel,action:'delete'})
      else skipped.push({path:rel,reason:'missing'})
      continue
    }
    if(st.isSymbolicLink()) {
      skipped.push({path:rel,reason:'symlink_skipped'})
      continue
    }
    if(!st.isFile()) {
      skipped.push({path:rel,reason:'non_regular_file'})
      continue
    }
    if(st.size>MAX_INHERIT_FILE_BYTES) {
      skipped.push({path:rel,reason:'file_too_large'})
      continue
    }
    eligible.push({...ent,path:rel,action:ent.xy==='??'?'add':'upsert',mode:st.mode & 0o777})
    if(ent.oldPath && ent.oldPath!==rel && !fs.existsSync(path.join(repo,ent.oldPath))) {
      eligible.push({xy:'D ',path:ent.oldPath.replace(/\\/g,'/'),oldPath:null,action:'delete'})
    }
  }
  return {entries,eligible,skipped}
}

export function applySourceUncommittedBaseline(repoInput,targetDir,task,baseHead) {
  const repo=repository(repoInput)
  const target=fs.realpathSync(targetDir)
  const {eligible,skipped}=inspectSourceUncommitted(repo)
  if(!eligible.length) {
    return {applied:false,files:[],skipped,commit:null,baseHead}
  }
  const appliedFiles=[]
  for(const item of eligible) {
    const dest=path.resolve(target,item.path)
    if(!dest.startsWith(target+path.sep)) continue
    if(item.action==='delete') {
      fs.rmSync(dest,{force:true})
      appliedFiles.push(item.path)
    } else {
      fs.mkdirSync(path.dirname(dest),{recursive:true})
      const src=path.join(repo,item.path)
      fs.copyFileSync(src,dest)
      if(item.mode) {
        try {fs.chmodSync(dest,item.mode)} catch {}
      }
      appliedFiles.push(item.path)
    }
  }
  const uniqueFiles=[...new Set(appliedFiles)].sort()
  let commit=null
  const wtStatus=git(target,'status','--porcelain').trim()
  if(wtStatus) {
    git(target,'add','-A')
    const staged=git(target,'diff','--cached','--name-only').trim()
    if(staged) {
      const shortBase=(baseHead || '').slice(0,8) || 'HEAD'
      git(target,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
        'commit','-m',`chore(agent-console): inherit uncommitted baseline from ${shortBase} (${uniqueFiles.length} files)`)
      commit=git(target,'rev-parse','HEAD').trim()
    }
  }
  return {applied:Boolean(commit || uniqueFiles.length),files:uniqueFiles,skipped,commit,baseHead}
}

export function buildWorkspaceBaselineBrief(meta) {
  if(!meta || typeof meta!=='object') return ''
  const shortBase=(meta.base_head || '').slice(0,8) || 'HEAD'
  const lines=['## 工作区基线与主工作区未提交状态说明']
  lines.push(`- **基线 HEAD**：\`${shortBase}\`${meta.base_ref && meta.base_ref!=='HEAD' ? `（指定引用 \`${meta.base_ref}\`）` : ''}`)
  if(meta.include_uncommitted && meta.inherited_count>0) {
    lines.push(`- **主工作区未提交改动**：已按任务声明（\`include_uncommitted: true\`）带入 **${meta.inherited_count}** 个文件并固化为工作区基线提交 \`${(meta.inherited_commit || '').slice(0,8)}\`，可直接在当前工作区继续开发。`)
    lines.push(`- **已带入文件**：${meta.inherited_files.slice(0,20).map(f=>`\`${f}\``).join('、')}${meta.inherited_files.length>20?` 等共 ${meta.inherited_files.length} 个`:''}`)
    if(meta.skipped_count>0) {
      lines.push(`- **未带入跳过项（${meta.skipped_count} 项）**：${meta.skipped_files.slice(0,10).map(s=>`\`${s.path}\` (${s.reason})`).join('、')}`)
    }
  } else if(meta.include_uncommitted) {
    lines.push('- **主工作区未提交改动**：已声明 `include_uncommitted: true`，当前主工作区干净，已基于干净基线检出。')
  } else if(meta.source_dirty_count>0) {
    lines.push(`- **重要提示（未带入主工作区未提交改动）**：项目主工作区当前存在 **${meta.source_dirty_count}** 项未提交改动，但本任务未声明 \`include_uncommitted: true\`，因此隔离工作区仅基于干净 \`${shortBase}\` 检出、**未带入**这些未提交文件。若需基于主工作区未提交改动开发，请在任务 \`spec\` 中声明 \`include_uncommitted: true\` 后重新派发。`)
  } else {
    lines.push('- **主工作区状态**：干净（无未提交改动）。')
  }
  if(meta.refresh_action && meta.refresh_action!=='created' && meta.refresh_action!=='up_to_date') {
    lines.push(`- **重派基线同步**：${meta.refresh_detail || meta.refresh_action}`)
  }
  return lines.join('\n')
}

export function worktree(task,workspace,opts={}) {
  const {repo,requested:baseRef,head:baseHead}=resolveBaselineHead(task.repository,task)
  const target=path.join(fs.realpathSync(workspace),'repository')
  const branch='agent-task/'+task.id
  if(fs.existsSync(target)) {
    if(fs.realpathSync(target)===target &&
        git(target,'symbolic-ref','--short','HEAD').trim()===branch &&
        git(target,'rev-parse','--path-format=absolute','--git-common-dir').trim()===
          git(repo,'rev-parse','--path-format=absolute','--git-common-dir').trim()) return target
    fail('Worktree 路径已被占用',409,'worktree_conflict')
  }
  let exists=false
  try {exists=Boolean(git(repo,'show-ref','--verify','--hash','refs/heads/'+branch))} catch(e) {if(e.status!==128 && e.status!==1) throw e}
  if(exists) git(repo,'worktree','add',target,branch)
  else {
    git(repo,'worktree','add','-b',branch,target,baseHead)
    const wantsUncommitted=opts.applyUncommitted===true || (opts.applyUncommitted!==false && taskWantsUncommittedBaseline(task))
    if(wantsUncommitted) {
      applySourceUncommittedBaseline(repo,target,task,baseHead)
    }
  }
  return target
}

function isGitAncestor(cwd,ancestorSha,descendantSha) {
  try {
    git(cwd,'merge-base','--is-ancestor',ancestorSha,descendantSha)
    return true
  } catch {
    return false
  }
}

export function syncWorktreeBaseline(targetDir,baseHead) {
  const target=fs.realpathSync(targetDir)
  const beforeHead=git(target,'rev-parse','HEAD').trim()
  if(beforeHead===baseHead) {
    return {action:'up_to_date',beforeHead,afterHead:beforeHead,detail:null}
  }
  const dirty=Boolean(git(target,'status','--porcelain').trim())
  if(isGitAncestor(target,beforeHead,baseHead)) {
    try {
      git(target,'merge','--ff-only',baseHead)
      const afterHead=git(target,'rev-parse','HEAD').trim()
      return {
        action:'fast_forwarded',
        beforeHead,
        afterHead,
        detail:`重派复用旧工作区，已将检出从 ${beforeHead.slice(0,8)} 快进刷新至最新基线 ${afterHead.slice(0,8)}`
      }
    } catch {
      return {
        action:'dirty_preserved',
        beforeHead,
        afterHead:beforeHead,
        detail:`旧工作区存在与最新基线 ${baseHead.slice(0,8)} 重叠的未提交改动，已无损保留当前工作区文件`
      }
    }
  }
  if(isGitAncestor(target,baseHead,beforeHead)) {
    return {
      action:'ahead_kept',
      beforeHead,
      afterHead:beforeHead,
      detail:`工作区已包含基线 ${baseHead.slice(0,8)} 并保留前序任务分支提交 (${beforeHead.slice(0,8)})`
    }
  }
  if(dirty) {
    return {
      action:'dirty_preserved',
      beforeHead,
      afterHead:beforeHead,
      detail:`工作区存在未提交改动，已跳过自动合并以防止覆盖；当前基线 ${beforeHead.slice(0,8)}，目标基线 ${baseHead.slice(0,8)}`
    }
  }
  try {
    git(target,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
      'merge','--no-edit',baseHead)
    const afterHead=git(target,'rev-parse','HEAD').trim()
    return {
      action:'merged',
      beforeHead,
      afterHead,
      detail:`重派复用旧工作区，已将最新基线 ${baseHead.slice(0,8)} 无冲突合并入任务分支 (${afterHead.slice(0,8)}) 并保留前序改动`
    }
  } catch {
    try {git(target,'merge','--abort')} catch {}
    return {
      action:'merge_conflict_preserved',
      beforeHead,
      afterHead:beforeHead,
      detail:`最新基线 ${baseHead.slice(0,8)} 与任务分支前序改动 (${beforeHead.slice(0,8)}) 存在合并冲突，已自动回滚合并并无损保留前序成果`
    }
  }
}

function resolveBranchBaseCommit(cwd,repoPath=null) {
  try {
    let mainHead=''
    if(repoPath && fs.existsSync(repoPath)) {
      mainHead=git(repoPath,'rev-parse','HEAD').trim()
    } else {
      const commonDir=git(cwd,'rev-parse','--path-format=absolute','--git-common-dir').trim()
      if(commonDir && fs.existsSync(commonDir)) {
        mainHead=git(commonDir,'rev-parse','HEAD').trim()
      }
    }
    if(mainHead) {
      const mb=git(cwd,'merge-base','HEAD',mainHead).trim()
      if(mb) return mb
    }
  } catch {}
  return null
}

export function consolidateWorktree(task,workspace,{reason='checkpoint'}={}) {
  if(!task?.id || !workspace) return {consolidated:false,commit:null,files:[],count:0}
  const target=path.join(fs.realpathSync(workspace),'repository')
  if(!fs.existsSync(target) || !fs.existsSync(path.join(target,'.git'))) {
    return {consolidated:false,commit:null,files:[],count:0}
  }
  const branch='agent-task/'+task.id
  let curBranch=''
  try {curBranch=git(target,'symbolic-ref','--short','HEAD').trim()} catch {}
  if(curBranch!==branch) {
    return {consolidated:false,commit:null,files:[],count:0}
  }
  const headBefore=git(target,'rev-parse','HEAD').trim()
  const status=git(target,'status','--porcelain').trim()
  if(!status) {
    return {consolidated:false,commit:headBefore,files:[],count:0}
  }
  git(target,'add','-A')
  for(const transient of ['ASK_QUESTION.json','GATE_REQUEST.json']) {
    try {git(target,'reset','-q','HEAD','--',transient)} catch {}
  }
  // Hub deliverables/control files accidentally written into the worktree root must stay
  // untracked: the release pipeline's evacuateWorktreeDeliverables only relocates untracked
  // outputs/ & root control files back to the workspace. Committing them here would land
  // them in the main repo. Paths already tracked in HEAD are real repo files and still
  // consolidate normally (mirrors the evacuation check).
  for(const deliverable of ['outputs','TASK.md','PROGRESS.md','REPLY.md','QUESTION_ANSWER.md']) {
    let trackedInHead=''
    try {trackedInHead=git(target,'ls-tree','--name-only','HEAD','--',deliverable).trim()} catch {}
    if(!trackedInHead) {
      try {git(target,'reset','-q','HEAD','--',deliverable)} catch {}
    }
  }
  const staged=git(target,'diff','--cached','--name-only','-z').split('\0').filter(Boolean)
  if(!staged.length) {
    return {consolidated:false,commit:headBefore,files:[],count:0}
  }
  const safeReason=String(reason || 'checkpoint').replace(/[^A-Za-z0-9_.:/-]/g,'-').slice(0,48)
  git(target,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
    'commit','-m',`chore(agent-console): checkpoint ${safeReason} (#${String(task.id).slice(0,8)})`)
  const commit=git(target,'rev-parse','HEAD').trim()
  return {consolidated:true,commit,files:staged.sort(),count:staged.length}
}

export function prepareTaskWorktree(task,workspace) {
  const {repo,requested:baseRef,head:baseHead}=resolveBaselineHead(task.repository,task)
  const target=path.join(fs.realpathSync(workspace),'repository')
  const branch='agent-task/'+task.id
  const existedBefore=fs.existsSync(target)
  let branchExisted=false
  try {branchExisted=Boolean(git(repo,'show-ref','--verify','--hash','refs/heads/'+branch))} catch(e) {if(e.status!==128 && e.status!==1) throw e}
  const sourceDirty=inspectSourceUncommitted(repo)
  const includeUncommitted=taskWantsUncommittedBaseline(task)
  let inherited={applied:false,files:[],skipped:[],commit:null,baseHead}
  let consolidatedBeforeRefresh={consolidated:false,commit:null,files:[],count:0}
  let refresh={action:'created',detail:null}

  if(!existedBefore && !branchExisted) {
    git(repo,'worktree','add','-b',branch,target,baseHead)
    if(includeUncommitted && sourceDirty.eligible.length>0) {
      inherited=applySourceUncommittedBaseline(repo,target,task,baseHead)
    }
  } else {
    worktree(task,workspace,{applyUncommitted:false})
    consolidatedBeforeRefresh=consolidateWorktree(task,workspace,{reason:'redispatch-checkpoint'})
    refresh=syncWorktreeBaseline(target,baseHead)
  }

  return {
    target,
    meta:{
      base_ref:baseRef,
      base_head:baseHead,
      worktree_head:git(target,'rev-parse','HEAD').trim(),
      include_uncommitted:includeUncommitted,
      source_dirty_count:sourceDirty.entries.length,
      inherited_count:inherited.files.length,
      inherited_files:inherited.files,
      inherited_commit:inherited.commit,
      skipped_count:inherited.skipped.length,
      skipped_files:inherited.skipped,
      consolidated_before_refresh:consolidatedBeforeRefresh.consolidated ? {
        commit:consolidatedBeforeRefresh.commit,
        count:consolidatedBeforeRefresh.count,
        files:consolidatedBeforeRefresh.files
      } : null,
      refresh_action:refresh.action,
      refresh_detail:refresh.detail,
      synced_at:new Date().toISOString()
    }
  }
}

export function worktreeArtifacts(cwd,baseRef=null) {
  const base=baseRef || resolveBranchBaseCommit(cwd) || 'HEAD'
  return [...new Set([
    ...git(cwd,'diff','--name-only','--diff-filter=ACMRT','-z',base).split('\0'),
    ...git(cwd,'ls-files','--others','--exclude-standard','-z').split('\0')
  ])].filter(name=>name && !isIgnoredArtifactPath('repository/'+name) && fs.lstatSync(path.join(cwd,name),{throwIfNoEntry:false})?.isFile()).sort()
    .map(name=>'repository/'+name)
}

function parseNameStatusZ(raw) {
  const toks=String(raw || '').split('\0')
  const map=new Map()
  for(let i=0;i<toks.length;) {
    const code=toks[i++]
    if(!code) break
    const ch=code[0]
    if(ch==='R' || ch==='C') {
      const oldPath=toks[i++] || ''
      const newPath=toks[i++] || ''
      if(newPath) map.set(newPath,{status:'updated',old_path:oldPath || null})
    } else {
      const p=toks[i++] || ''
      if(!p) continue
      const status=ch==='A'?'added':ch==='D'?'deleted':ch==='M'?'modified':'updated'
      map.set(p,{status,old_path:null})
    }
  }
  return map
}

function parseNumstatZ(raw) {
  const toks=String(raw || '').split('\0')
  const map=new Map()
  for(let i=0;i<toks.length;) {
    const line=toks[i++]
    if(!line) continue
    const m=line.match(/^(\d+|-)\t(\d+|-)\t(.*)$/)
    if(!m) continue
    const add=m[1]==='-'?0:Number(m[1])
    const del=m[2]==='-'?0:Number(m[2])
    let filePath=m[3]
    if(filePath==='') {
      const oldP=toks[i++] || ''
      const newP=toks[i++] || ''
      filePath=newP || oldP
    }
    if(filePath) map.set(filePath,{additions:add,deletions:del})
  }
  return map
}

function resolveLooseRefSha(commonDir,refRel) {
  try {
    const p=path.join(commonDir,refRel)
    const sha=fs.readFileSync(p,'utf8').trim()
    if(/^[0-9a-f]{40}$/i.test(sha)) return sha
  } catch {}
  return ''
}

function fastInspectExistingWorktree(task,workspace) {
  try {
    if(!task?.repository || !task?.worktree_path) return null
    const target=path.join(fs.realpathSync(workspace),'repository')
    if(task.worktree_path!==target || !fs.existsSync(target) || fs.realpathSync(target)!==target) return null
    const repoReal=fs.realpathSync(task.repository)
    const repoDotGit=path.join(repoReal,'.git')
    if(!fs.statSync(repoDotGit).isDirectory()) return null
    const commonDir=fs.realpathSync(repoDotGit)
    const wtGitFile=path.join(target,'.git')
    if(!fs.statSync(wtGitFile).isFile()) return null
    const gitPtr=fs.readFileSync(wtGitFile,'utf8').trim()
    if(!gitPtr.startsWith('gitdir:')) return null
    const wtGitDir=fs.realpathSync(path.resolve(target,gitPtr.slice(7).trim()))
    const wtCommonRel=fs.readFileSync(path.join(wtGitDir,'commondir'),'utf8').trim()
    if(fs.realpathSync(path.resolve(wtGitDir,wtCommonRel))!==commonDir) return null
    const expectedRef=`refs/heads/agent-task/${task.id}`
    const wtHeadTxt=fs.readFileSync(path.join(wtGitDir,'HEAD'),'utf8').trim()
    if(wtHeadTxt!==`ref: ${expectedRef}`) return null
    const head=resolveLooseRefSha(commonDir,expectedRef) || git(target,'rev-parse','HEAD').trim()
    let repoHead=''
    const repoHeadTxt=fs.readFileSync(path.join(commonDir,'HEAD'),'utf8').trim()
    if(repoHeadTxt.startsWith('ref: ')) {
      repoHead=resolveLooseRefSha(commonDir,repoHeadTxt.slice(5).trim())
    } else if(/^[0-9a-f]{40}$/i.test(repoHeadTxt)) {
      repoHead=repoHeadTxt
    }
    if(!repoHead) repoHead=git(repoReal,'rev-parse','HEAD').trim()
    const base=head===repoHead ? head : git(target,'merge-base','HEAD',repoHead).trim()
    if(!head || !base) return null
    return {target,head,base}
  } catch {
    return null
  }
}

export function reviewWorktree(task,workspace,{includePatch=true}={}) {
  const fast=fastInspectExistingWorktree(task,workspace)
  if(fast) {
    return {
      head:fast.head,
      base:fast.base,
      patch:includePatch!==false ? git(fast.target,'diff','--no-ext-diff','--no-textconv','--binary',fast.base) : '',
      untracked:git(fast.target,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean)
    }
  }
  const target=path.join(fs.realpathSync(workspace),'repository')
  if(task.worktree_path!==target || !fs.existsSync(target) || worktree(task,workspace,{applyUncommitted:false})!==target) {
    fail('无法核对当前 Worktree',409,'worktree_conflict')
  }
  const head=git(target,'rev-parse','HEAD').trim()
  let base=''
  try {
    const repoHead=git(task.repository,'rev-parse','HEAD').trim()
    base=git(target,'merge-base','HEAD',repoHead).trim()
  } catch {}
  if(!base) {
    const revisions=git(target,'reflog','show','--format=%H','refs/heads/agent-task/'+task.id).trim().split('\n')
    base=revisions.at(-1) || head
  }
  return {head,base,patch:includePatch!==false ? git(target,'diff','--no-ext-diff','--no-textconv','--binary',base) : '',
    untracked:git(target,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean)}
}

export function diffWorktree(task,workspace,{includePatch=true,maxBytes=65536}={}) {
  if(!task.worktree_path || !fs.existsSync(task.worktree_path)) return null
  try {
    const info=reviewWorktree(task,workspace,{includePatch})
    const target=task.worktree_path
    const statusMap=parseNameStatusZ(git(target,'diff','--name-status','-z',info.base))
    const statMap=parseNumstatZ(git(target,'diff','--numstat','-z',info.base))
    const allPaths=new Set([...statusMap.keys(),...statMap.keys()])
    const files=[]
    let additions=0, deletions=0
    for(const p of allPaths) {
      if(isIgnoredArtifactPath('repository/'+p)) continue
      const st=statusMap.get(p) || {status:'modified',old_path:null}
      const ns=statMap.get(p) || {additions:0,deletions:0}
      additions+=ns.additions; deletions+=ns.deletions
      files.push({
        path:p,
        status:st.status,
        ...(st.old_path ? {old_path:st.old_path} : {}),
        additions:ns.additions,
        deletions:ns.deletions
      })
    }
    for(const u of info.untracked) {
      if(isIgnoredArtifactPath('repository/'+u) || files.some(f=>f.path===u)) continue
      let lines=0
      try {
        const buf=fs.readFileSync(path.join(target,u))
        if(!buf.includes(0)) lines=buf.toString('utf8').split('\n').length
      } catch {}
      additions+=lines
      files.push({path:u,status:'added',additions:lines,deletions:0})
    }
    const rawPatch=info.patch || ''
    const truncated=Buffer.byteLength(rawPatch,'utf8')>maxBytes
    return {
      summary:{changed_files:files.length,additions,deletions},
      files,
      ...(includePatch && {patch:truncated ? rawPatch.slice(0,maxBytes) : rawPatch,truncated})
    }
  } catch {
    return null
  }
}

const NESTED_REPO_CACHE_MAX=256
const nestedRepoChangesCache=new Map()
const nestedRepoChangesInflight=new Map()
const workspaceRealPathCache=new Map()

function emptyNestedRepoResult() {
  return {
    hasNestedGit:false,
    hasFollowupCommits:false,
    changesByArtifact:new Map(),
    trackedSet:new Set(),
    deletedEntries:[]
  }
}

function cloneNestedRepoResult(res) {
  const changesByArtifact=new Map()
  for(const [k,v] of res.changesByArtifact.entries()) {
    changesByArtifact.set(k,{...v})
  }
  return {
    hasNestedGit:res.hasNestedGit,
    hasFollowupCommits:res.hasFollowupCommits,
    changesByArtifact,
    trackedSet:new Set(res.trackedSet),
    deletedEntries:res.deletedEntries.map(e=>({...e}))
  }
}

function isNestedCacheEntryFresh(entry,{maxAgeMs=Infinity,scopeToken=''}={}) {
  if(!entry) return false
  const wantScope=String(scopeToken || '')
  if(entry.scopeToken!==wantScope) return false
  if(Number.isFinite(maxAgeMs) && maxAgeMs>=0) {
    if(maxAgeMs===0 || Date.now()-entry.cachedAt>maxAgeMs) return false
  }
  return true
}

function getNestedRepoCache(cacheKey,fingerprint,opts={}) {
  const hit=nestedRepoChangesCache.get(cacheKey)
  if(!hit || hit.fingerprint!==fingerprint || !isNestedCacheEntryFresh(hit,opts)) return null
  nestedRepoChangesCache.delete(cacheKey)
  nestedRepoChangesCache.set(cacheKey,hit)
  return cloneNestedRepoResult(hit.result)
}

function putNestedRepoCache(cacheKey,fingerprint,result,watchMeta=null,scopeToken='') {
  if(nestedRepoChangesCache.has(cacheKey)) nestedRepoChangesCache.delete(cacheKey)
  nestedRepoChangesCache.set(cacheKey,{
    fingerprint,
    result,
    watchMeta,
    scopeToken:String(scopeToken || ''),
    cachedAt:Date.now()
  })
  while(nestedRepoChangesCache.size>NESTED_REPO_CACHE_MAX) {
    const oldest=nestedRepoChangesCache.keys().next().value
    if(oldest===undefined) break
    nestedRepoChangesCache.delete(oldest)
  }
}

function cacheWorkspaceRealPath(input,real) {
  if(workspaceRealPathCache.size>=NESTED_REPO_CACHE_MAX) workspaceRealPathCache.clear()
  workspaceRealPathCache.set(input,real)
}

export function clearNestedRepoChangesCache() {
  nestedRepoChangesCache.clear()
  workspaceRealPathCache.clear()
}

function statSigSync(p) {
  try {
    const st=fs.statSync(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'none'
  }
}

async function statSigAsync(p) {
  try {
    const st=await fs.promises.stat(p)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'none'
  }
}

function resolveNestedGitFingerprintSync(repoDir,dotGit,dotGitStat=null) {
  let gitDir=dotGit
  try {
    const st=dotGitStat || fs.lstatSync(dotGit)
    if(st.isFile()) {
      const ptr=fs.readFileSync(dotGit,'utf8').trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) gitDir=path.resolve(repoDir,m[1].trim())
    }
  } catch {
    return null
  }
  const indexPath=path.join(gitDir,'index')
  const headPath=path.join(gitDir,'HEAD')
  const indexSig=statSigSync(indexPath)
  const headSig=statSigSync(headPath)
  let refSig='none'
  let refPath=null
  let packedRefsPath=null
  let refRel=null
  try {
    const headTxt=fs.readFileSync(headPath,'utf8').trim()
    if(headTxt.startsWith('ref: ')) {
      refRel=headTxt.slice(5).trim()
      let commonDir=gitDir
      try {
        const commRel=fs.readFileSync(path.join(gitDir,'commondir'),'utf8').trim()
        if(commRel) commonDir=path.resolve(gitDir,commRel)
      } catch {}
      refPath=path.join(commonDir,refRel)
      packedRefsPath=path.join(commonDir,'packed-refs')
      const looseSig=statSigSync(refPath)
      refSig=looseSig!=='none' ? `${refRel}=${looseSig}` : `${refRel}@packed=${statSigSync(packedRefsPath)}`
    } else if(headTxt) {
      refSig=headTxt
    }
  } catch {}
  const dirSig=statSigSync(repoDir)
  return {
    sig:`${indexSig}|${headSig}|${refSig}|${dirSig}`,
    watch:{repoDir,indexPath,headPath,headSig,refRel,refPath,packedRefsPath}
  }
}

async function resolveNestedGitFingerprintAsync(repoDir,dotGit,dotGitStat=null) {
  let gitDir=dotGit
  try {
    const st=dotGitStat || await fs.promises.lstat(dotGit)
    if(st.isFile()) {
      const ptr=(await fs.promises.readFile(dotGit,'utf8')).trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) gitDir=path.resolve(repoDir,m[1].trim())
    }
  } catch {
    return null
  }
  const indexPath=path.join(gitDir,'index')
  const headPath=path.join(gitDir,'HEAD')
  const [indexSig,headSig,dirSig,headTxtRaw]=await Promise.all([
    statSigAsync(indexPath),
    statSigAsync(headPath),
    statSigAsync(repoDir),
    fs.promises.readFile(headPath,'utf8').catch(()=>'')
  ])
  let refSig='none'
  let refPath=null
  let packedRefsPath=null
  let refRel=null
  const headTxt=headTxtRaw.trim()
  if(headTxt.startsWith('ref: ')) {
    refRel=headTxt.slice(5).trim()
    let commonDir=gitDir
    try {
      const commRel=(await fs.promises.readFile(path.join(gitDir,'commondir'),'utf8')).trim()
      if(commRel) commonDir=path.resolve(gitDir,commRel)
    } catch {}
    refPath=path.join(commonDir,refRel)
    packedRefsPath=path.join(commonDir,'packed-refs')
    const looseSig=await statSigAsync(refPath)
    refSig=looseSig!=='none'
      ? `${refRel}=${looseSig}`
      : `${refRel}@packed=${await statSigAsync(packedRefsPath)}`
  } else if(headTxt) {
    refSig=headTxt
  }
  return {
    sig:`${indexSig}|${headSig}|${refSig}|${dirSig}`,
    watch:{repoDir,indexPath,headPath,headSig,refRel,refPath,packedRefsPath}
  }
}

/**
 * Single-round-trip async cache validation: checks workspace dir mtime plus each
 * cached nested repo's index/HEAD/ref/repoDir mtimes in one Promise.all batch.
 */
async function tryFastCachedNestedResultAsync(workspace,opts={}) {
  const wsReal=workspaceRealPathCache.get(workspace) || workspace
  const entry=nestedRepoChangesCache.get(wsReal)
  if(!entry || !entry.watchMeta || !isNestedCacheEntryFresh(entry,opts)) return null
  const {wsMtimeMs,repos}=entry.watchMeta
  const tasks=[statSigAsync(wsReal)]
  for(const w of repos) {
    tasks.push(
      statSigAsync(w.indexPath),
      statSigAsync(w.headPath),
      statSigAsync(w.repoDir),
      w.refPath ? statSigAsync(w.refPath) : Promise.resolve(null),
      w.packedRefsPath ? statSigAsync(w.packedRefsPath) : Promise.resolve(null)
    )
  }
  const res=await Promise.all(tasks)
  if(res[0]!==wsMtimeMs) return null
  const fpParts=[]
  let idx=1
  for(const w of repos) {
    const indexSig=res[idx++]
    const headSig=res[idx++]
    const dirSig=res[idx++]
    const looseSig=res[idx++]
    const packedSig=res[idx++]
    // If HEAD itself changed (branch switch / detached HEAD), fall back to full discovery.
    if(headSig!==w.headSig) return null
    let refSig='none'
    if(w.refRel) {
      refSig=looseSig && looseSig!=='none'
        ? `${w.refRel}=${looseSig}`
        : `${w.refRel}@packed=${packedSig || 'none'}`
    } else if(w.staticRefSig) {
      refSig=w.staticRefSig
    }
    fpParts.push(`${w.name}:${indexSig}|${headSig}|${refSig}|${dirSig}`)
  }
  const fp=fpParts.join('\n')
  if(fp!==entry.fingerprint) return null
  nestedRepoChangesCache.delete(wsReal)
  nestedRepoChangesCache.set(wsReal,entry)
  return cloneNestedRepoResult(entry.result)
}

function discoverNestedReposSync(workspace) {
  if(!workspace || !fs.existsSync(workspace)) return null
  let wsReal
  try {wsReal=fs.realpathSync(workspace)} catch {return null}
  cacheWorkspaceRealPath(workspace,wsReal)
  const wsMtimeMs=statSigSync(wsReal)
  let entries=[]
  try {
    entries=fs.readdirSync(wsReal,{withFileTypes:true})
      .filter(ent=>ent.isDirectory() && !IGNORED_ARTIFACT_DIRS.has(ent.name))
      .sort((a,b)=>a.name.localeCompare(b.name))
  } catch {
    return null
  }
  const repos=[]
  const fpParts=[]
  const watchRepos=[]
  for(const ent of entries) {
    const repoDir=path.join(wsReal,ent.name)
    const dotGit=path.join(repoDir,'.git')
    let dotGitStat
    try {dotGitStat=fs.lstatSync(dotGit)} catch {continue}
    let repoReal
    try {repoReal=fs.realpathSync(repoDir)} catch {continue}
    if(repoReal!==repoDir || !repoReal.startsWith(wsReal+path.sep)) continue
    const fp=resolveNestedGitFingerprintSync(repoDir,dotGit,dotGitStat)
    if(!fp) continue
    repos.push({name:ent.name,repoDir})
    fpParts.push(`${ent.name}:${fp.sig}`)
    const refPart=fp.sig.split('|')[2]
    watchRepos.push({name:ent.name,...fp.watch,staticRefSig:fp.watch.refRel ? null : refPart})
  }
  return {wsReal,repos,fingerprint:fpParts.join('\n'),watchMeta:{wsMtimeMs,repos:watchRepos}}
}

async function discoverNestedReposAsync(workspace) {
  if(!workspace) return null
  let wsReal
  try {wsReal=await fs.promises.realpath(workspace)} catch {return null}
  cacheWorkspaceRealPath(workspace,wsReal)
  const [wsMtimeMs,rawEntries]=await Promise.all([
    statSigAsync(wsReal),
    fs.promises.readdir(wsReal,{withFileTypes:true}).catch(()=>null)
  ])
  if(!rawEntries) return null
  const entries=rawEntries
    .filter(ent=>ent.isDirectory() && !IGNORED_ARTIFACT_DIRS.has(ent.name))
    .sort((a,b)=>a.name.localeCompare(b.name))
  const checked=await Promise.all(entries.map(async ent=>{
    const repoDir=path.join(wsReal,ent.name)
    const dotGit=path.join(repoDir,'.git')
    let dotGitStat, repoReal
    try {
      ;[dotGitStat,repoReal]=await Promise.all([
        fs.promises.lstat(dotGit),
        fs.promises.realpath(repoDir)
      ])
    } catch {
      return null
    }
    if(repoReal!==repoDir || !repoReal.startsWith(wsReal+path.sep)) return null
    const fp=await resolveNestedGitFingerprintAsync(repoDir,dotGit,dotGitStat)
    if(!fp) return null
    return {name:ent.name,repoDir,fp}
  }))
  const repos=[]
  const fpParts=[]
  const watchRepos=[]
  for(const item of checked) {
    if(!item) continue
    repos.push({name:item.name,repoDir:item.repoDir})
    fpParts.push(`${item.name}:${item.fp.sig}`)
    const refPart=item.fp.sig.split('|')[2]
    watchRepos.push({name:item.name,...item.fp.watch,staticRefSig:item.fp.watch.refRel ? null : refPart})
  }
  return {wsReal,repos,fingerprint:fpParts.join('\n'),watchMeta:{wsMtimeMs,repos:watchRepos}}
}

function applyNestedRepoSnapshot({
  name,
  trackedRaw='',
  commitStatusRaw='',
  commitNumstatRaw='',
  workStatusRaw='',
  workNumstatRaw='',
  untrackedRaw='',
  changesByArtifact,
  trackedSet,
  deletedEntries
}) {
  const prefix=name+'/'
  for(const p of String(trackedRaw || '').split('\0').filter(Boolean)) {
    const art=prefix+p
    if(!isIgnoredArtifactPath(art)) trackedSet.add(art)
  }

  const merged=new Map()
  if(commitStatusRaw) {
    const cStatus=parseNameStatusZ(commitStatusRaw)
    const cStat=parseNumstatZ(commitNumstatRaw)
    for(const [p,st] of cStatus.entries()) {
      const ns=cStat.get(p) || {additions:0,deletions:0}
      merged.set(p,{...st,...ns})
    }
  }

  if(workStatusRaw) {
    const wStatus=parseNameStatusZ(workStatusRaw)
    const wStat=parseNumstatZ(workNumstatRaw)
    for(const [p,st] of wStatus.entries()) {
      const prev=merged.get(p)
      const ns=wStat.get(p) || {additions:0,deletions:0}
      merged.set(p,{
        status:st.status,
        old_path:st.old_path || prev?.old_path || null,
        additions:(prev?.additions || 0)+ns.additions,
        deletions:(prev?.deletions || 0)+ns.deletions
      })
    }
  }

  for(const u of String(untrackedRaw || '').split('\0').filter(Boolean)) {
    if(!merged.has(u)) merged.set(u,{status:'added',old_path:null,additions:0,deletions:0})
  }

  for(const [p,info] of merged.entries()) {
    const art=prefix+p
    if(isIgnoredArtifactPath(art)) continue
    const entry={
      status:info.status,
      old_path:info.old_path ? prefix+info.old_path : null,
      additions:info.additions || 0,
      deletions:info.deletions || 0
    }
    changesByArtifact.set(art,entry)
    if(info.status==='deleted') {
      deletedEntries.push({
        path:art,
        artifact:art,
        status:'deleted',
        old_path:entry.old_path,
        additions:entry.additions,
        deletions:entry.deletions
      })
    }
  }
}

export function inspectNestedRepoChanges(workspace,opts={}) {
  const scopeToken=String(opts?.scopeToken || '')
  const discovered=discoverNestedReposSync(workspace)
  if(!discovered || !discovered.repos.length) {
    if(discovered?.wsReal) nestedRepoChangesCache.delete(discovered.wsReal)
    return emptyNestedRepoResult()
  }
  const cached=getNestedRepoCache(discovered.wsReal,discovered.fingerprint,opts)
  if(cached) return cached

  const changesByArtifact=new Map()
  const trackedSet=new Set()
  const deletedEntries=[]
  const hasNestedGit=true
  let hasFollowupCommits=false

  for(const {name,repoDir} of discovered.repos) {
    let commits=[]
    try {
      commits=git(repoDir,'rev-list','--max-count=16','HEAD').trim().split('\n').filter(Boolean)
    } catch {}

    let trackedRaw=''
    try {trackedRaw=git(repoDir,'ls-files','-z')} catch {}

    let commitStatusRaw='', commitNumstatRaw=''
    if(commits.length>=2) {
      hasFollowupCommits=true
      const base=commits[commits.length-1]
      try {
        commitStatusRaw=git(repoDir,'diff','--name-status','-z',`${base}..HEAD`)
        commitNumstatRaw=git(repoDir,'diff','--numstat','-z',`${base}..HEAD`)
      } catch {}
    }

    let workStatusRaw='', workNumstatRaw=''
    if(commits.length>=1) {
      try {
        workStatusRaw=git(repoDir,'diff','--name-status','-z','HEAD')
        workNumstatRaw=git(repoDir,'diff','--numstat','-z','HEAD')
      } catch {}
    }

    let untrackedRaw=''
    try {untrackedRaw=git(repoDir,'ls-files','--others','--exclude-standard','-z')} catch {}

    applyNestedRepoSnapshot({
      name,
      trackedRaw,
      commitStatusRaw,
      commitNumstatRaw,
      workStatusRaw,
      workNumstatRaw,
      untrackedRaw,
      changesByArtifact,
      trackedSet,
      deletedEntries
    })
  }

  const result={hasNestedGit,hasFollowupCommits,changesByArtifact,trackedSet,deletedEntries}
  putNestedRepoCache(discovered.wsReal,discovered.fingerprint,result,discovered.watchMeta,scopeToken)
  return cloneNestedRepoResult(result)
}

export async function inspectNestedRepoChangesAsync(workspace,opts={}) {
  if(!workspace) return emptyNestedRepoResult()
  const scopeToken=String(opts?.scopeToken || '')
  const fastHit=await tryFastCachedNestedResultAsync(workspace,opts)
  if(fastHit) return fastHit

  const discovered=await discoverNestedReposAsync(workspace)
  if(!discovered || !discovered.repos.length) {
    if(discovered?.wsReal) nestedRepoChangesCache.delete(discovered.wsReal)
    return emptyNestedRepoResult()
  }
  const cached=getNestedRepoCache(discovered.wsReal,discovered.fingerprint,opts)
  if(cached) return cached

  const inflightKey=`${discovered.wsReal}\0${discovered.fingerprint}\0${scopeToken}`
  if(nestedRepoChangesInflight.has(inflightKey)) {
    const shared=await nestedRepoChangesInflight.get(inflightKey)
    return cloneNestedRepoResult(shared)
  }

  const job=(async()=>{
    const changesByArtifact=new Map()
    const trackedSet=new Set()
    const deletedEntries=[]
    const hasNestedGit=true
    let hasFollowupCommits=false

    const snapshots=await Promise.all(discovered.repos.map(async({name,repoDir})=>{
      const [revListRaw,trackedRaw,untrackedRaw]=await Promise.all([
        gitAsync(repoDir,'rev-list','--max-count=16','HEAD').catch(()=>''),
        gitAsync(repoDir,'ls-files','-z').catch(()=>''),
        gitAsync(repoDir,'ls-files','--others','--exclude-standard','-z').catch(()=>'')
      ])
      const commits=revListRaw.trim().split('\n').filter(Boolean)
      const hasFollowup=commits.length>=2
      const base=hasFollowup ? commits[commits.length-1] : null

      const [commitStatusRaw,commitNumstatRaw,workStatusRaw,workNumstatRaw]=await Promise.all([
        hasFollowup ? gitAsync(repoDir,'diff','--name-status','-z',`${base}..HEAD`).catch(()=>'') : Promise.resolve(''),
        hasFollowup ? gitAsync(repoDir,'diff','--numstat','-z',`${base}..HEAD`).catch(()=>'') : Promise.resolve(''),
        commits.length>=1 ? gitAsync(repoDir,'diff','--name-status','-z','HEAD').catch(()=>'') : Promise.resolve(''),
        commits.length>=1 ? gitAsync(repoDir,'diff','--numstat','-z','HEAD').catch(()=>'') : Promise.resolve('')
      ])

      return {
        name,
        hasFollowup,
        trackedRaw,
        commitStatusRaw,
        commitNumstatRaw,
        workStatusRaw,
        workNumstatRaw,
        untrackedRaw
      }
    }))

    for(const snap of snapshots) {
      if(snap.hasFollowup) hasFollowupCommits=true
      applyNestedRepoSnapshot({
        ...snap,
        changesByArtifact,
        trackedSet,
        deletedEntries
      })
    }

    const result={hasNestedGit,hasFollowupCommits,changesByArtifact,trackedSet,deletedEntries}
    putNestedRepoCache(discovered.wsReal,discovered.fingerprint,result,discovered.watchMeta,scopeToken)
    return result
  })()

  nestedRepoChangesInflight.set(inflightKey,job)
  try {
    const result=await job
    return cloneNestedRepoResult(result)
  } finally {
    nestedRepoChangesInflight.delete(inflightKey)
  }
}

export function snapshotSourceUncommitted(repoInput) {
  try {
    const repo=repository(repoInput)
    const status=git(repo,'status','--short').trim()
    if(!status) return ''
    const diff=git(repo,'diff','--no-ext-diff','--no-textconv','HEAD').slice(0,24000)
    const untracked=git(repo,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean).slice(0,10)
    const previews=[]
    for(const rel of untracked) {
      try {
        const full=path.join(repo,rel)
        const st=fs.lstatSync(full)
        if(st.isFile() && st.size<=16384) {
          const buf=fs.readFileSync(full)
          if(!buf.includes(0)) previews.push(`### 未跟踪新文件: ${rel}\n\`\`\`\n${buf.toString('utf8').slice(0,4000)}\n\`\`\``)
        }
      } catch {}
    }
    return [
      '## 源仓库当前未提交改动快照（已做只读提取，源目录受隔离保护）',
      '```text\n'+status+'\n```',
      diff && ('```diff\n'+diff+'\n```'),
      ...previews
    ].filter(Boolean).join('\n\n')
  } catch {
    return ''
  }
}

export function snapshotWorktreeProgress(worktreeDir,repoPath=null) {
  try {
    if(!worktreeDir || !fs.existsSync(worktreeDir)) return ''
    const status=git(worktreeDir,'status','--short').trim()
    const base=resolveBranchBaseCommit(worktreeDir,repoPath)
    let priorCommits='', priorStat=''
    if(base) {
      try {priorCommits=git(worktreeDir,'log','--oneline','-n','12',`${base}..HEAD`).trim()} catch {}
      try {priorStat=git(worktreeDir,'diff','--stat',`${base}..HEAD`).trim()} catch {}
    }
    if(!status && !priorCommits) return ''
    const sections=['## 当前隔离工作区已有进度（前序运行/打回前已固化保留下列成果，请直接核查复用并继续完善，切勿从头重写或清零）']
    if(priorCommits) {
      sections.push('### 任务分支已固化提交\n```text\n'+priorCommits+(priorStat ? '\n\n'+priorStat : '')+'\n```')
    }
    if(status) {
      const stat=git(worktreeDir,'diff','--stat','HEAD').trim()
      sections.push('### 工作区未提交改动\n```text\n'+status+(stat ? '\n\n'+stat : '')+'\n```')
    }
    return sections.join('\n\n')
  } catch {
    return ''
  }
}

export function rejectWorktree(task,workspace) {
  if(!task.worktree_path) return {consolidated:false,commit:null,files:[],count:0}
  const repo=repository(task.repository)
  const target=path.join(fs.realpathSync(workspace),'repository')
  if(task.worktree_path!==target) fail('Worktree 位置不符',409,'worktree_conflict')
  let saved={consolidated:false,commit:null,files:[],count:0}
  if(fs.existsSync(target)) {
    worktree(task,workspace,{applyUncommitted:false})
    // Never silently wipe uncommitted edits on reject: always checkpoint onto refs/heads/agent-task/<id> first!
    saved=consolidateWorktree(task,workspace,{reason:'reject-preserve'})
    git(repo,'worktree','remove','--force',target)
  }
  return saved
}

// ---------------------------------------------------------------------------
// Phase 1 (P1-06): Unbounded per-file Worktree Diff metadata & file patch APIs
// ---------------------------------------------------------------------------

const DEFAULT_FILE_DIFF_MAX_BYTES=2*1024*1024
const EMPTY_TREE_SHA='4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const BINARY_SNIFF_BYTES=8000
const UNTRACKED_LINE_SCAN_MAX_BYTES=8*1024*1024
// On macOS, /usr/bin/git is an xcrun shim (~12-15ms extra per spawn); prefer the direct CLT git binary when present.
const DIFF_GIT_BIN=[
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
  '/usr/bin/git'
].find(p=>fs.existsSync(p)) || '/usr/bin/git'
const DIFF_GIT_BASE_ARGS=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.quotepath=false']
const RAW_DIFF_HEADER_RE=/^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/
const RAW_DIFF_LINE_RE=/^:[0-7]{6} [0-7]{6} [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t(.+)$/
const NUMSTAT_LINE_RE=/^(\d+|-)\t(\d+|-)\t(.*)$/
const VALID_DIFF_STATUS_CODES=new Set(['M','A','D','R','C','T','U','?'])
const MERGE_BASE_CACHE_MAX=256
const mergeBaseCache=new Map()
const RENAME_MAP_CACHE_MAX=64
const renameMapCache=new Map()

function cacheRenameMap(key,map) {
  if(!key) return
  if(renameMapCache.has(key)) renameMapCache.delete(key)
  renameMapCache.set(key,map)
  while(renameMapCache.size>RENAME_MAP_CACHE_MAX) {
    const oldest=renameMapCache.keys().next().value
    if(oldest===undefined) break
    renameMapCache.delete(oldest)
  }
}

function resolveDiffGitDirSync(targetDir) {
  try {
    const dotGit=path.join(targetDir,'.git')
    const st=fs.lstatSync(dotGit)
    if(st.isDirectory()) return fs.realpathSync(dotGit)
    if(st.isFile()) {
      const ptr=fs.readFileSync(dotGit,'utf8').trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) return fs.realpathSync(path.resolve(targetDir,m[1].trim()))
    }
  } catch {}
  return ''
}

async function resolveDiffGitDirAsync(targetDir) {
  try {
    const dotGit=path.join(targetDir,'.git')
    const st=await fs.promises.lstat(dotGit)
    if(st.isDirectory()) return await fs.promises.realpath(dotGit)
    if(st.isFile()) {
      const ptr=(await fs.promises.readFile(dotGit,'utf8')).trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) return await fs.promises.realpath(path.resolve(targetDir,m[1].trim()))
    }
  } catch {}
  return ''
}

function buildRenameCacheKeySync(targetDir,diffBase) {
  const gitDir=resolveDiffGitDirSync(targetDir)
  if(!gitDir) return ''
  let commonDir=gitDir
  try {
    const commRel=fs.readFileSync(path.join(gitDir,'commondir'),'utf8').trim()
    if(commRel) commonDir=fs.realpathSync(path.resolve(gitDir,commRel))
  } catch {}
  const idxSig=statSigSync(path.join(gitDir,'index'))
  const headSha=resolveHeadFromGitDirSync(gitDir,commonDir) || statSigSync(path.join(gitDir,'HEAD'))
  return `${targetDir}\0${diffBase}\0${idxSig}\0${headSha}`
}

async function buildRenameCacheKeyAsync(targetDir,diffBase) {
  const gitDir=await resolveDiffGitDirAsync(targetDir)
  if(!gitDir) return ''
  let commonDir=gitDir
  try {
    const commRel=(await fs.promises.readFile(path.join(gitDir,'commondir'),'utf8')).trim()
    if(commRel) commonDir=await fs.promises.realpath(path.resolve(gitDir,commRel))
  } catch {}
  const [idxSig,headSha]=await Promise.all([
    statSigAsync(path.join(gitDir,'index')),
    resolveHeadFromGitDirAsync(gitDir,commonDir)
  ])
  const headTok=headSha || await statSigAsync(path.join(gitDir,'HEAD'))
  return `${targetDir}\0${diffBase}\0${idxSig}\0${headTok}`
}

function parseRenameMapFromZ(raw) {
  const map=new Map()
  const toks=String(raw || '').split('\0')
  for(let i=0;i<toks.length;) {
    const code=toks[i++]
    if(!code) break
    const ch=code[0]
    if(ch==='R' || ch==='C') {
      const oldP=toks[i++] || ''
      const newP=toks[i++] || ''
      if(newP && oldP) map.set(newP,oldP)
    } else {
      i++
    }
  }
  return map
}

function gitDiffSync(cwd,args,{maxBuffer=16*1024*1024}={}) {
  return execFileSync(DIFF_GIT_BIN,[...DIFF_GIT_BASE_ARGS,'-C',cwd,...args],{
    stdio:['ignore','pipe','pipe'],
    encoding:'utf8',
    timeout:30000,
    maxBuffer
  })
}

async function gitDiffAsync(cwd,args,{maxBuffer=16*1024*1024}={}) {
  const {stdout}=await execFileAsync(DIFF_GIT_BIN,[...DIFF_GIT_BASE_ARGS,'-C',cwd,...args],{
    encoding:'utf8',
    timeout:30000,
    maxBuffer
  })
  return stdout
}

function normalizeDiffStatusCode(ch) {
  const code=String(ch || '').toUpperCase()
  return VALID_DIFF_STATUS_CODES.has(code) ? code : 'M'
}

function validateDiffRelPath(relPath) {
  if(typeof relPath!=='string' || !relPath || !relPath.trim()) {
    fail('无效的 Diff 文件相对路径',400,'invalid_diff_path')
  }
  if(relPath.includes('\0') || relPath.includes('\r') || relPath.includes('\n') || relPath.includes('\\')) {
    fail('无效的 Diff 文件相对路径',400,'invalid_diff_path')
  }
  if(relPath.startsWith('/') || relPath.endsWith('/') || path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) {
    fail('无效的 Diff 文件相对路径',400,'invalid_diff_path')
  }
  const segments=relPath.split('/')
  for(const seg of segments) {
    if(!seg || seg==='.' || seg==='..' || seg.toLowerCase()==='.git') {
      fail('无效的 Diff 文件相对路径',400,'invalid_diff_path')
    }
  }
  return relPath
}

function ensureInsideTarget(targetDir,relPath) {
  const full=path.resolve(targetDir,relPath)
  if(full===targetDir || !full.startsWith(targetDir+path.sep)) {
    fail('无效的 Diff 文件相对路径',400,'invalid_diff_path')
  }
  return full
}

function resolveDiffTargetDirSync(workspace,opts={}) {
  const rawInput=typeof opts?.worktreePath==='string' && opts.worktreePath.trim() ? opts.worktreePath : workspace
  if(typeof rawInput!=='string' || !rawInput.trim()) {
    fail('工作区路径无效',400,'invalid_workspace')
  }
  let wsReal
  try {wsReal=fs.realpathSync(rawInput)} catch {
    fail('未找到有效的工作区或 Git 仓库',404,'worktree_not_found')
  }
  if(fs.existsSync(path.join(wsReal,'.git'))) return wsReal
  const repoSub=path.join(wsReal,'repository')
  if(fs.existsSync(path.join(repoSub,'.git'))) {
    try {return fs.realpathSync(repoSub)} catch {return repoSub}
  }
  fail('未找到有效的 Git 工作区或仓库',404,'worktree_not_found')
}

async function resolveDiffTargetDirAsync(workspace,opts={}) {
  const rawInput=typeof opts?.worktreePath==='string' && opts.worktreePath.trim() ? opts.worktreePath : workspace
  if(typeof rawInput!=='string' || !rawInput.trim()) {
    fail('工作区路径无效',400,'invalid_workspace')
  }
  let wsReal
  try {wsReal=await fs.promises.realpath(rawInput)} catch {
    fail('未找到有效的工作区或 Git 仓库',404,'worktree_not_found')
  }
  const directGit=await fs.promises.lstat(path.join(wsReal,'.git')).then(()=>true,()=>false)
  if(directGit) return wsReal
  const repoSub=path.join(wsReal,'repository')
  const subGit=await fs.promises.lstat(path.join(repoSub,'.git')).then(()=>true,()=>false)
  if(subGit) {
    try {return await fs.promises.realpath(repoSub)} catch {return repoSub}
  }
  fail('未找到有效的 Git 工作区或仓库',404,'worktree_not_found')
}

function resolvePackedRefText(packedText,refRel) {
  if(!packedText || !refRel) return ''
  const suffix=' '+refRel
  for(const line of packedText.split('\n')) {
    if(!line || line[0]==='#' || line[0]==='^') continue
    if(line.endsWith(suffix) && line.length===40+suffix.length) {
      const sha=line.slice(0,40)
      if(/^[0-9a-f]{40}$/i.test(sha)) return sha
    }
  }
  return ''
}

function resolveRefFromCommonDirSync(commonDir,refRel) {
  const loose=resolveLooseRefSha(commonDir,refRel)
  if(loose) return loose
  try {
    const packed=fs.readFileSync(path.join(commonDir,'packed-refs'),'utf8')
    return resolvePackedRefText(packed,refRel)
  } catch {
    return ''
  }
}

async function resolveRefFromCommonDirAsync(commonDir,refRel) {
  try {
    const sha=(await fs.promises.readFile(path.join(commonDir,refRel),'utf8')).trim()
    if(/^[0-9a-f]{40}$/i.test(sha)) return sha
  } catch {}
  try {
    const packed=await fs.promises.readFile(path.join(commonDir,'packed-refs'),'utf8')
    return resolvePackedRefText(packed,refRel)
  } catch {
    return ''
  }
}

function resolveHeadFromGitDirSync(gitDir,commonDir) {
  try {
    const headTxt=fs.readFileSync(path.join(gitDir,'HEAD'),'utf8').trim()
    if(headTxt.startsWith('ref: ')) return resolveRefFromCommonDirSync(commonDir,headTxt.slice(5).trim())
    if(/^[0-9a-f]{40}$/i.test(headTxt)) return headTxt
  } catch {}
  return ''
}

async function resolveHeadFromGitDirAsync(gitDir,commonDir) {
  try {
    const headTxt=(await fs.promises.readFile(path.join(gitDir,'HEAD'),'utf8')).trim()
    if(headTxt.startsWith('ref: ')) return await resolveRefFromCommonDirAsync(commonDir,headTxt.slice(5).trim())
    if(/^[0-9a-f]{40}$/i.test(headTxt)) return headTxt
  } catch {}
  return ''
}

function cacheMergeBase(key,sha) {
  if(mergeBaseCache.size>=MERGE_BASE_CACHE_MAX) {
    const oldest=mergeBaseCache.keys().next().value
    if(oldest!==undefined) mergeBaseCache.delete(oldest)
  }
  mergeBaseCache.set(key,sha)
}

function resolveDiffBaseHeadSync(targetDir,opts={}) {
  const explicit=typeof opts?.baseHead==='string' && opts.baseHead.trim()
    ? opts.baseHead.trim()
    : (typeof opts?.baseRef==='string' && opts.baseRef.trim() ? opts.baseRef.trim() : '')
  if(explicit) {
    if(!/^(?!-)[A-Za-z0-9._/@^~-]+$/.test(explicit)) fail(`无效的基线引用：${explicit}`,400,'invalid_base_head')
    try {return gitDiffSync(targetDir,['rev-parse','--verify',`${explicit}^{commit}`]).trim()} catch {
      fail(`无法解析基线引用：${explicit}`,409,'invalid_base_head')
    }
  }
  try {
    const dotGit=path.join(targetDir,'.git')
    const st=fs.lstatSync(dotGit)
    if(st.isDirectory()) {
      const commonDir=fs.realpathSync(dotGit)
      const head=resolveHeadFromGitDirSync(commonDir,commonDir)
      if(head) return head
    } else if(st.isFile()) {
      const ptr=fs.readFileSync(dotGit,'utf8').trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) {
        const wtGitDir=fs.realpathSync(path.resolve(targetDir,m[1].trim()))
        let commonDir=wtGitDir
        try {
          const commRel=fs.readFileSync(path.join(wtGitDir,'commondir'),'utf8').trim()
          if(commRel) commonDir=fs.realpathSync(path.resolve(wtGitDir,commRel))
        } catch {}
        const wtHead=resolveHeadFromGitDirSync(wtGitDir,commonDir)
        let mainHead=''
        if(opts?.repoPath && fs.existsSync(opts.repoPath)) {
          try {mainHead=gitDiffSync(opts.repoPath,['rev-parse','--verify','HEAD']).trim()} catch {}
        } else {
          mainHead=resolveHeadFromGitDirSync(commonDir,commonDir)
        }
        if(wtHead && mainHead) {
          if(wtHead===mainHead) return wtHead
          const cacheKey=`${commonDir}\0${wtHead}\0${mainHead}`
          const hit=mergeBaseCache.get(cacheKey)
          if(hit) return hit
          try {
            const mb=gitDiffSync(targetDir,['merge-base',wtHead,mainHead]).trim()
            if(mb) {
              cacheMergeBase(cacheKey,mb)
              return mb
            }
          } catch {}
          return wtHead
        }
        if(wtHead) return wtHead
      }
    }
  } catch {}
  try {
    const mb=resolveBranchBaseCommit(targetDir,opts?.repoPath || null)
    if(mb) return mb
  } catch {}
  try {return gitDiffSync(targetDir,['rev-parse','--verify','HEAD']).trim()} catch {return null}
}

async function resolveDiffBaseHeadAsync(targetDir,opts={}) {
  const explicit=typeof opts?.baseHead==='string' && opts.baseHead.trim()
    ? opts.baseHead.trim()
    : (typeof opts?.baseRef==='string' && opts.baseRef.trim() ? opts.baseRef.trim() : '')
  if(explicit) {
    if(!/^(?!-)[A-Za-z0-9._/@^~-]+$/.test(explicit)) fail(`无效的基线引用：${explicit}`,400,'invalid_base_head')
    try {return (await gitDiffAsync(targetDir,['rev-parse','--verify',`${explicit}^{commit}`])).trim()} catch {
      fail(`无法解析基线引用：${explicit}`,409,'invalid_base_head')
    }
  }
  try {
    const dotGit=path.join(targetDir,'.git')
    const st=await fs.promises.lstat(dotGit)
    if(st.isDirectory()) {
      const commonDir=await fs.promises.realpath(dotGit)
      const head=await resolveHeadFromGitDirAsync(commonDir,commonDir)
      if(head) return head
    } else if(st.isFile()) {
      const ptr=(await fs.promises.readFile(dotGit,'utf8')).trim()
      const m=ptr.match(/^gitdir:\s*(.+)$/im)
      if(m) {
        const wtGitDir=await fs.promises.realpath(path.resolve(targetDir,m[1].trim()))
        let commonDir=wtGitDir
        try {
          const commRel=(await fs.promises.readFile(path.join(wtGitDir,'commondir'),'utf8')).trim()
          if(commRel) commonDir=await fs.promises.realpath(path.resolve(wtGitDir,commRel))
        } catch {}
        const [wtHead,mainHead]=await Promise.all([
          resolveHeadFromGitDirAsync(wtGitDir,commonDir),
          opts?.repoPath
            ? gitDiffAsync(opts.repoPath,['rev-parse','--verify','HEAD']).then(s=>s.trim(),()=>'')
            : resolveHeadFromGitDirAsync(commonDir,commonDir)
        ])
        if(wtHead && mainHead) {
          if(wtHead===mainHead) return wtHead
          const cacheKey=`${commonDir}\0${wtHead}\0${mainHead}`
          const hit=mergeBaseCache.get(cacheKey)
          if(hit) return hit
          try {
            const mb=(await gitDiffAsync(targetDir,['merge-base',wtHead,mainHead])).trim()
            if(mb) {
              cacheMergeBase(cacheKey,mb)
              return mb
            }
          } catch {}
          return wtHead
        }
        if(wtHead) return wtHead
      }
    }
  } catch {}
  try {
    const [headRaw,commonRaw]=await Promise.all([
      gitDiffAsync(targetDir,['rev-parse','--verify','HEAD']).then(s=>s.trim(),()=>''),
      gitDiffAsync(targetDir,['rev-parse','--path-format=absolute','--git-common-dir']).then(s=>s.trim(),()=>'')
    ])
    if(headRaw && commonRaw) {
      const mainHead=opts?.repoPath
        ? await gitDiffAsync(opts.repoPath,['rev-parse','--verify','HEAD']).then(s=>s.trim(),()=>'')
        : await gitDiffAsync(commonRaw,['rev-parse','--verify','HEAD']).then(s=>s.trim(),()=>'')
      if(mainHead) {
        if(mainHead===headRaw) return headRaw
        const mb=await gitDiffAsync(targetDir,['merge-base',headRaw,mainHead]).then(s=>s.trim(),()=>'')
        if(mb) return mb
      }
      return headRaw
    }
    return headRaw || null
  } catch {
    return null
  }
}

function parseRawAndNumstatZ(raw) {
  const toks=String(raw || '').split('\0')
  const rawMap=new Map()
  const numMap=new Map()
  for(let i=0;i<toks.length;) {
    const tok=toks[i++]
    if(!tok) continue
    const rm=tok.match(RAW_DIFF_HEADER_RE)
    if(rm) {
      const ch=rm[5]
      let oldPath=null
      let newPath=''
      if(ch==='R' || ch==='C') {
        oldPath=toks[i++] || null
        newPath=toks[i++] || ''
      } else {
        newPath=toks[i++] || ''
      }
      if(newPath) {
        rawMap.set(newPath,{
          status:normalizeDiffStatusCode(ch),
          old_path:oldPath
        })
      }
      continue
    }
    const nm=tok.match(NUMSTAT_LINE_RE)
    if(nm) {
      const binary=nm[1]==='-' && nm[2]==='-'
      const additions=binary ? 0 : Number(nm[1])
      const deletions=binary ? 0 : Number(nm[2])
      let filePath=nm[3]
      let oldPath=null
      if(filePath==='') {
        oldPath=toks[i++] || null
        filePath=toks[i++] || oldPath || ''
      }
      if(filePath) {
        numMap.set(filePath,{additions,deletions,binary,old_path:oldPath})
      }
    }
  }
  const merged=new Map()
  const allPaths=new Set([...rawMap.keys(),...numMap.keys()])
  for(const p of allPaths) {
    const r=rawMap.get(p)
    const n=numMap.get(p)
    merged.set(p,{
      path:p,
      old_path:r?.old_path ?? n?.old_path ?? null,
      status:r?.status ?? 'M',
      additions:n?.additions ?? 0,
      deletions:n?.deletions ?? 0,
      binary:n?.binary === true
    })
  }
  return merged
}

function parseLsTreeSizesZ(raw) {
  const map=new Map()
  for(const rec of String(raw || '').split('\0')) {
    if(!rec) continue
    const tab=rec.indexOf('\t')
    if(tab<=0) continue
    const parts=rec.slice(0,tab).trim().split(/\s+/)
    const sz=Number(parts[3])
    const filePath=rec.slice(tab+1)
    if(filePath && Number.isFinite(sz) && sz>=0) map.set(filePath,sz)
  }
  return map
}

function isBinaryBuffer(buf) {
  if(!buf || buf.length===0) return false
  const limit=Math.min(buf.length,BINARY_SNIFF_BYTES)
  for(let i=0;i<limit;i++) {
    if(buf[i]===0) return true
  }
  return false
}

function countBufferLines(buf) {
  if(!buf || buf.length===0) return 0
  let lines=0
  for(let i=0;i<buf.length;i++) {
    if(buf[i]===0x0a) lines++
  }
  if(buf[buf.length-1]!==0x0a) lines++
  return lines
}

function truncateUtf8Bytes(str,maxBytes) {
  const buf=Buffer.from(str,'utf8')
  if(buf.length<=maxBytes) {
    return {text:str,bytes:buf.length,truncated:false}
  }
  let end=Math.max(0,Math.floor(maxBytes))
  while(end>0 && (buf[end] & 0xc0)===0x80) end--
  const sliced=buf.subarray(0,end)
  return {text:sliced.toString('utf8'),bytes:sliced.length,truncated:true}
}

function trimTrailingIncompleteUtf8(buf) {
  if(!buf || buf.length===0) return buf
  const len=buf.length
  let i=len-1
  // Walk back past up to 3 trailing continuation bytes (10xxxxxx)
  while(i>=0 && i>=len-4 && (buf[i] & 0xc0)===0x80) i--
  if(i<0) return Buffer.alloc(0)
  const lead=buf[i]
  let expected=1
  if((lead & 0x80)===0) expected=1
  else if((lead & 0xe0)===0xc0) expected=2
  else if((lead & 0xf0)===0xe0) expected=3
  else if((lead & 0xf8)===0xf0) expected=4
  else return buf.subarray(0,i)
  return (len-i)<expected ? buf.subarray(0,i) : buf
}

function inspectUntrackedFileSync(targetDir,relPath) {
  const full=ensureInsideTarget(targetDir,relPath)
  const st=fs.lstatSync(full,{throwIfNoEntry:false})
  if(!st) return null
  if(st.isSymbolicLink()) {
    let linkTarget=''
    try {linkTarget=fs.readlinkSync(full)} catch {}
    return {bytes:Buffer.byteLength(linkTarget,'utf8'),binary:false,additions:linkTarget ? 1 : 0}
  }
  if(!st.isFile()) return null
  const bytes=st.size
  if(bytes===0) return {bytes:0,binary:false,additions:0}
  if(bytes<=UNTRACKED_LINE_SCAN_MAX_BYTES) {
    const buf=fs.readFileSync(full)
    if(isBinaryBuffer(buf)) return {bytes,binary:true,additions:0}
    return {bytes,binary:false,additions:countBufferLines(buf)}
  }
  const fd=fs.openSync(full,'r')
  try {
    const sniff=Buffer.allocUnsafe(Math.min(bytes,BINARY_SNIFF_BYTES))
    const n=fs.readSync(fd,sniff,0,sniff.length,0)
    if(isBinaryBuffer(sniff.subarray(0,n))) return {bytes,binary:true,additions:0}
    return {bytes,binary:false,additions:0}
  } finally {
    fs.closeSync(fd)
  }
}

async function inspectUntrackedFileAsync(targetDir,relPath) {
  const full=ensureInsideTarget(targetDir,relPath)
  let st
  try {st=await fs.promises.lstat(full)} catch {return null}
  if(st.isSymbolicLink()) {
    let linkTarget=''
    try {linkTarget=await fs.promises.readlink(full)} catch {}
    return {bytes:Buffer.byteLength(linkTarget,'utf8'),binary:false,additions:linkTarget ? 1 : 0}
  }
  if(!st.isFile()) return null
  const bytes=st.size
  if(bytes===0) return {bytes:0,binary:false,additions:0}
  if(bytes<=UNTRACKED_LINE_SCAN_MAX_BYTES) {
    const buf=await fs.promises.readFile(full)
    if(isBinaryBuffer(buf)) return {bytes,binary:true,additions:0}
    return {bytes,binary:false,additions:countBufferLines(buf)}
  }
  const fh=await fs.promises.open(full,'r')
  try {
    const sniff=Buffer.allocUnsafe(Math.min(bytes,BINARY_SNIFF_BYTES))
    const {bytesRead}=await fh.read(sniff,0,sniff.length,0)
    if(isBinaryBuffer(sniff.subarray(0,bytesRead))) return {bytes,binary:true,additions:0}
    return {bytes,binary:false,additions:0}
  } finally {
    await fh.close()
  }
}

function buildSynthesizedUntrackedDiff(relPath,modeStr,buf,fullSize,maxBytes) {
  const fileWasClipped=fullSize>buf.length
  if(isBinaryBuffer(buf)) {
    return {
      status:'A',
      additions:0,
      deletions:0,
      binary:true,
      untracked:true,
      truncated:false,
      bytes:0,
      diff:''
    }
  }
  if(fullSize===0) {
    const emptyDiff=`diff --git a/${relPath} b/${relPath}\nnew file mode ${modeStr}\n--- /dev/null\n+++ b/${relPath}\n`
    const trunc=truncateUtf8Bytes(emptyDiff,maxBytes)
    return {
      status:'A',
      additions:0,
      deletions:0,
      binary:false,
      untracked:true,
      truncated:trunc.truncated,
      bytes:trunc.bytes,
      diff:trunc.text
    }
  }
  const safeBuf=fileWasClipped ? trimTrailingIncompleteUtf8(buf) : buf
  const hasTrailingNl=!fileWasClipped && safeBuf.length>0 && safeBuf[safeBuf.length-1]===0x0a
  const decoded=safeBuf.toString('utf8')
  const body=hasTrailingNl ? decoded.slice(0,-1) : decoded
  const lines=body.split('\n')
  const lineCount=lines.length
  const hunk=lineCount===1 ? '@@ -0,0 +1 @@' : `@@ -0,0 +1,${lineCount} @@`
  const outLines=[
    `diff --git a/${relPath} b/${relPath}`,
    `new file mode ${modeStr}`,
    '--- /dev/null',
    `+++ b/${relPath}`,
    hunk
  ]
  for(const line of lines) outLines.push('+'+line)
  let unified=outLines.join('\n')+'\n'
  if(!hasTrailingNl && !fileWasClipped) {
    unified+='\\ No newline at end of file\n'
  }
  const trunc=truncateUtf8Bytes(unified,maxBytes)
  return {
    status:'A',
    additions:lineCount,
    deletions:0,
    binary:false,
    untracked:true,
    truncated:fileWasClipped || trunc.truncated,
    bytes:trunc.bytes,
    diff:trunc.text
  }
}

function synthesizeUntrackedFileDiffSync(targetDir,relPath,baseHead,maxBytes) {
  const full=ensureInsideTarget(targetDir,relPath)
  const st=fs.lstatSync(full,{throwIfNoEntry:false})
  if(!st) fail(`未找到变更文件：${relPath}`,404,'diff_file_not_found')
  if(st.isSymbolicLink()) {
    const linkTarget=fs.readlinkSync(full)
    const unified=`diff --git a/${relPath} b/${relPath}\nnew file mode 120000\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+${linkTarget}\n\\ No newline at end of file\n`
    const trunc=truncateUtf8Bytes(unified,maxBytes)
    return {
      path:relPath,old_path:null,base_head:baseHead,status:'A',additions:1,deletions:0,
      binary:false,untracked:true,truncated:trunc.truncated,bytes:trunc.bytes,diff:trunc.text
    }
  }
  if(!st.isFile()) fail(`未找到变更文件：${relPath}`,404,'diff_file_not_found')
  if(st.nlink>1) fail(`拒绝读取硬链接文件：${relPath}`,403,'diff_hardlink_forbidden')
  const readCap=Math.min(st.size,Math.max(BINARY_SNIFF_BYTES,maxBytes+8192))
  let buf=Buffer.alloc(0)
  if(readCap>0) {
    const openFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    const fd=fs.openSync(full,openFlags)
    try {
      const fst=fs.fstatSync(fd)
      if(!fst.isFile() || fst.nlink>1) fail(`拒绝读取非法或硬链接文件：${relPath}`,403,'diff_hardlink_forbidden')
      const tmp=Buffer.allocUnsafe(readCap)
      let offset=0
      while(offset<readCap) {
        const n=fs.readSync(fd,tmp,offset,readCap-offset,offset)
        if(n<=0) break
        offset+=n
      }
      buf=offset===readCap ? tmp : tmp.subarray(0,offset)
    } finally {
      fs.closeSync(fd)
    }
  }
  const modeStr=(st.mode & 0o111)!==0 ? '100755' : '100644'
  const built=buildSynthesizedUntrackedDiff(relPath,modeStr,buf,st.size,maxBytes)
  return {path:relPath,old_path:null,base_head:baseHead,...built}
}

async function synthesizeUntrackedFileDiffAsync(targetDir,relPath,baseHead,maxBytes) {
  const full=ensureInsideTarget(targetDir,relPath)
  let st
  try {st=await fs.promises.lstat(full)} catch {
    fail(`未找到变更文件：${relPath}`,404,'diff_file_not_found')
  }
  if(st.isSymbolicLink()) {
    const linkTarget=await fs.promises.readlink(full)
    const unified=`diff --git a/${relPath} b/${relPath}\nnew file mode 120000\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+${linkTarget}\n\\ No newline at end of file\n`
    const trunc=truncateUtf8Bytes(unified,maxBytes)
    return {
      path:relPath,old_path:null,base_head:baseHead,status:'A',additions:1,deletions:0,
      binary:false,untracked:true,truncated:trunc.truncated,bytes:trunc.bytes,diff:trunc.text
    }
  }
  if(!st.isFile()) fail(`未找到变更文件：${relPath}`,404,'diff_file_not_found')
  if(st.nlink>1) fail(`拒绝读取硬链接文件：${relPath}`,403,'diff_hardlink_forbidden')
  const readCap=Math.min(st.size,Math.max(BINARY_SNIFF_BYTES,maxBytes+8192))
  let buf=Buffer.alloc(0)
  if(readCap>0) {
    const openFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    const fh=await fs.promises.open(full,openFlags)
    try {
      const fst=await fh.stat()
      if(!fst.isFile() || fst.nlink>1) fail(`拒绝读取非法或硬链接文件：${relPath}`,403,'diff_hardlink_forbidden')
      const tmp=Buffer.allocUnsafe(readCap)
      let offset=0
      while(offset<readCap) {
        const {bytesRead}=await fh.read(tmp,offset,readCap-offset,offset)
        if(bytesRead<=0) break
        offset+=bytesRead
      }
      buf=offset===readCap ? tmp : tmp.subarray(0,offset)
    } finally {
      await fh.close()
    }
  }
  const modeStr=(st.mode & 0o111)!==0 ? '100755' : '100644'
  const built=buildSynthesizedUntrackedDiff(relPath,modeStr,buf,st.size,maxBytes)
  return {path:relPath,old_path:null,base_head:baseHead,...built}
}

function isBinaryUnifiedDiffHeader(rawDiff) {
  if(!rawDiff) return false
  const hunkIdx=rawDiff.indexOf('\n@@ ')
  const header=hunkIdx===-1 ? rawDiff : rawDiff.slice(0,hunkIdx)
  return /^Binary files .+ differ$/m.test(header) || /^GIT binary patch$/m.test(header)
}

function finalizeDiffFilesList(baseHead,files) {
  files.sort((a,b)=>a.path.localeCompare(b.path))
  let totalAdditions=0
  let totalDeletions=0
  let totalBytes=0
  for(const f of files) {
    totalAdditions+=f.additions
    totalDeletions+=f.deletions
    totalBytes+=f.bytes
  }
  return {
    base_head:baseHead,
    total_files:files.length,
    total_additions:totalAdditions,
    total_deletions:totalDeletions,
    total_bytes:totalBytes,
    files
  }
}

export function listWorktreeDiffFiles(workspace,opts={}) {
  const targetDir=resolveDiffTargetDirSync(workspace,opts)
  const baseHead=resolveDiffBaseHeadSync(targetDir,opts)
  const diffBase=baseHead || EMPTY_TREE_SHA
  const includeIgnored=opts?.includeIgnored===true

  const rawAndNumstat=gitDiffSync(targetDir,['diff','-M','--raw','--numstat','-z',diffBase])
  const untrackedRaw=gitDiffSync(targetDir,['ls-files','--others','--exclude-standard','-z'])

  const trackedMap=parseRawAndNumstatZ(rawAndNumstat)
  const untrackedPaths=untrackedRaw.split('\0').filter(Boolean)
  const renCacheKey=buildRenameCacheKeySync(targetDir,diffBase)
  if(renCacheKey) {
    const renMap=new Map()
    for(const entry of trackedMap.values()) {
      if((entry.status==='R' || entry.status==='C') && entry.old_path) renMap.set(entry.path,entry.old_path)
    }
    cacheRenameMap(renCacheKey,{renames:renMap,untracked:new Set(untrackedPaths.filter(p=>!trackedMap.has(p)))})
  }
  const deletedPaths=[]
  for(const entry of trackedMap.values()) {
    if(!includeIgnored && isIgnoredArtifactPath('repository/'+entry.path)) continue
    if(entry.status==='D') deletedPaths.push(entry.path)
  }

  const deletedSizes=new Map()
  if(deletedPaths.length>0 && baseHead) {
    for(let i=0;i<deletedPaths.length;i+=200) {
      const chunk=deletedPaths.slice(i,i+200)
      try {
        const out=gitDiffSync(targetDir,['ls-tree','-r','-l','-z',baseHead,'--',...chunk])
        for(const [k,v] of parseLsTreeSizesZ(out)) deletedSizes.set(k,v)
      } catch {}
    }
  }

  const files=[]
  const seen=new Set()
  for(const entry of trackedMap.values()) {
    if(!includeIgnored && isIgnoredArtifactPath('repository/'+entry.path)) continue
    seen.add(entry.path)
    let bytes=0
    if(entry.status==='D') {
      bytes=deletedSizes.get(entry.path) ?? 0
    } else {
      try {
        const st=fs.lstatSync(path.join(targetDir,entry.path))
        bytes=st.isFile() || st.isSymbolicLink() ? st.size : 0
      } catch {}
    }
    files.push({
      path:entry.path,
      old_path:entry.old_path,
      status:entry.status,
      additions:entry.additions,
      deletions:entry.deletions,
      bytes,
      binary:entry.binary,
      untracked:false
    })
  }

  for(const rel of untrackedPaths) {
    if(seen.has(rel)) continue
    if(!includeIgnored && isIgnoredArtifactPath('repository/'+rel)) continue
    let info=null
    try {info=inspectUntrackedFileSync(targetDir,rel)} catch {}
    if(!info) continue
    seen.add(rel)
    files.push({
      path:rel,
      old_path:null,
      status:'A',
      additions:info.additions,
      deletions:0,
      bytes:info.bytes,
      binary:info.binary,
      untracked:true
    })
  }

  return finalizeDiffFilesList(baseHead,files)
}

export async function listWorktreeDiffFilesAsync(workspace,opts={}) {
  const targetDir=await resolveDiffTargetDirAsync(workspace,opts)
  const baseHead=await resolveDiffBaseHeadAsync(targetDir,opts)
  const diffBase=baseHead || EMPTY_TREE_SHA
  const includeIgnored=opts?.includeIgnored===true

  const [rawAndNumstat,untrackedRaw,renCacheKey]=await Promise.all([
    gitDiffAsync(targetDir,['diff','-M','--raw','--numstat','-z',diffBase]),
    gitDiffAsync(targetDir,['ls-files','--others','--exclude-standard','-z']),
    buildRenameCacheKeyAsync(targetDir,diffBase)
  ])

  const trackedMap=parseRawAndNumstatZ(rawAndNumstat)
  const rawUntrackedList=untrackedRaw.split('\0').filter(Boolean)
  if(renCacheKey) {
    const renMap=new Map()
    for(const entry of trackedMap.values()) {
      if((entry.status==='R' || entry.status==='C') && entry.old_path) renMap.set(entry.path,entry.old_path)
    }
    cacheRenameMap(renCacheKey,{renames:renMap,untracked:new Set(rawUntrackedList.filter(p=>!trackedMap.has(p)))})
  }
  const trackedEntries=[]
  const deletedPaths=[]
  const existingTracked=[]
  const seen=new Set()
  for(const entry of trackedMap.values()) {
    if(!includeIgnored && isIgnoredArtifactPath('repository/'+entry.path)) continue
    seen.add(entry.path)
    trackedEntries.push(entry)
    if(entry.status==='D') deletedPaths.push(entry.path)
    else existingTracked.push(entry.path)
  }

  const untrackedCandidates=rawUntrackedList.filter(rel=>{
    if(seen.has(rel)) return false
    if(!includeIgnored && isIgnoredArtifactPath('repository/'+rel)) return false
    return true
  })

  const deletedSizePromise=(async()=>{
    const map=new Map()
    if(deletedPaths.length>0 && baseHead) {
      const chunks=[]
      for(let i=0;i<deletedPaths.length;i+=200) chunks.push(deletedPaths.slice(i,i+200))
      const outputs=await Promise.all(
        chunks.map(chunk=>gitDiffAsync(targetDir,['ls-tree','-r','-l','-z',baseHead,'--',...chunk]).catch(()=>''))
      )
      for(const out of outputs) {
        for(const [k,v] of parseLsTreeSizesZ(out)) map.set(k,v)
      }
    }
    return map
  })()

  const trackedSizePromise=(async()=>{
    const map=new Map()
    const batchSize=64
    for(let i=0;i<existingTracked.length;i+=batchSize) {
      const batch=existingTracked.slice(i,i+batchSize)
      const stats=await Promise.all(batch.map(async rel=>{
        try {
          const st=await fs.promises.lstat(path.join(targetDir,rel))
          return [rel,st.isFile() || st.isSymbolicLink() ? st.size : 0]
        } catch {
          return [rel,0]
        }
      }))
      for(const [k,v] of stats) map.set(k,v)
    }
    return map
  })()

  const untrackedInfoPromise=(async()=>{
    const out=[]
    const batchSize=32
    for(let i=0;i<untrackedCandidates.length;i+=batchSize) {
      const batch=untrackedCandidates.slice(i,i+batchSize)
      const res=await Promise.all(batch.map(async rel=>{
        try {
          const info=await inspectUntrackedFileAsync(targetDir,rel)
          return info ? {rel,info} : null
        } catch {
          return null
        }
      }))
      for(const item of res) if(item) out.push(item)
    }
    return out
  })()

  const [deletedSizes,trackedSizes,untrackedInfos]=await Promise.all([
    deletedSizePromise,
    trackedSizePromise,
    untrackedInfoPromise
  ])

  const files=[]
  for(const entry of trackedEntries) {
    const bytes=entry.status==='D'
      ? (deletedSizes.get(entry.path) ?? 0)
      : (trackedSizes.get(entry.path) ?? 0)
    files.push({
      path:entry.path,
      old_path:entry.old_path,
      status:entry.status,
      additions:entry.additions,
      deletions:entry.deletions,
      bytes,
      binary:entry.binary,
      untracked:false
    })
  }
  for(const {rel,info} of untrackedInfos) {
    files.push({
      path:rel,
      old_path:null,
      status:'A',
      additions:info.additions,
      deletions:0,
      bytes:info.bytes,
      binary:info.binary,
      untracked:true
    })
  }

  return finalizeDiffFilesList(baseHead,files)
}

function normalizeMaxBytes(raw) {
  if(typeof raw==='number' && Number.isFinite(raw) && raw>=0) return Math.floor(raw)
  return DEFAULT_FILE_DIFF_MAX_BYTES
}

function formatTrackedFileDiffResult(cleanRel,entry,baseHead,rawDiff,maxBytes,forcedTruncated=false) {
  if(entry.binary || isBinaryUnifiedDiffHeader(rawDiff)) {
    return {
      path:cleanRel,
      old_path:entry.old_path,
      base_head:baseHead,
      status:entry.status,
      additions:0,
      deletions:0,
      binary:true,
      untracked:false,
      truncated:false,
      bytes:0,
      diff:''
    }
  }
  const trunc=truncateUtf8Bytes(rawDiff || '',maxBytes)
  return {
    path:cleanRel,
    old_path:entry.old_path,
    base_head:baseHead,
    status:entry.status,
    additions:entry.additions,
    deletions:entry.deletions,
    binary:false,
    untracked:false,
    truncated:forcedTruncated || trunc.truncated,
    bytes:trunc.bytes,
    diff:trunc.text
  }
}

function extractTargetPatchSection(patchPart,targetRelPath) {
  if(!patchPart) return ''
  const sections=patchPart.split(/(?=^diff --git )/m).filter(Boolean)
  if(sections.length<=1) return patchPart
  const suffix=` b/${targetRelPath}\n`
  const quotedSuffix=` "b/${targetRelPath}"\n`
  const hit=sections.find(sec=>{
    const nl=sec.indexOf('\n')
    const firstLine=nl>=0 ? sec.slice(0,nl+1) : sec+'\n'
    return firstLine.endsWith(suffix) || firstLine.endsWith(quotedSuffix)
  })
  return hit || sections[sections.length-1]
}

function parseSingleFileCombinedDiff(stdout,targetRelPath='') {
  if(!stdout || !stdout.trim()) return null
  const sep=stdout.indexOf('\n\ndiff --git ')
  const headerPart=sep>=0 ? stdout.slice(0,sep) : stdout
  const rawPatchPart=sep>=0 ? stdout.slice(sep+2) : (stdout.startsWith('diff --git ') ? stdout : '')
  const lines=headerPart.split('\n').filter(Boolean)
  const rawEntries=[]
  const numEntries=[]
  for(const line of lines) {
    const rm=line.match(RAW_DIFF_LINE_RE)
    if(rm) {
      const status=normalizeDiffStatusCode(rm[1])
      let oldPath=null
      let newPath=rm[2]
      if(status==='R' || status==='C') {
        const tab=rm[2].indexOf('\t')
        if(tab>=0) {
          oldPath=rm[2].slice(0,tab) || null
          newPath=rm[2].slice(tab+1)
        }
      }
      rawEntries.push({status,old_path:oldPath,path:newPath})
      continue
    }
    const nm=line.match(NUMSTAT_LINE_RE)
    if(nm) {
      const binary=nm[1]==='-' && nm[2]==='-'
      const additions=binary ? 0 : Number(nm[1])
      const deletions=binary ? 0 : Number(nm[2])
      numEntries.push({additions,deletions,binary,rawPath:nm[3]})
    }
  }
  if(rawEntries.length===0 && numEntries.length===0 && !rawPatchPart) return null

  let chosenIdx=0
  if(targetRelPath && rawEntries.length>1) {
    const idx=rawEntries.findIndex(e=>e.path===targetRelPath)
    if(idx>=0) chosenIdx=idx
  }
  const chosenRaw=rawEntries[chosenIdx] || {status:'M',old_path:null}
  const chosenNum=numEntries[chosenIdx] || numEntries.find(e=>e.rawPath===targetRelPath) || {additions:0,deletions:0,binary:false}
  const patchPart=targetRelPath ? extractTargetPatchSection(rawPatchPart,targetRelPath) : rawPatchPart

  return {
    entry:{
      status:chosenRaw.status,
      old_path:chosenRaw.old_path,
      additions:chosenNum.additions,
      deletions:chosenNum.deletions,
      binary:chosenNum.binary
    },
    rawDiff:patchPart
  }
}

function runSingleFileDiffSync(targetDir,diffBase,pathspecs,maxBuffer) {
  let stdout=''
  let forcedTruncated=false
  try {
    stdout=gitDiffSync(
      targetDir,
      ['diff','--no-ext-diff','--no-textconv','--raw','--numstat','--patch','-M',diffBase,'--',...pathspecs],
      {maxBuffer}
    )
  } catch(err) {
    if(err?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && typeof err.stdout==='string') {
      stdout=err.stdout
      forcedTruncated=true
    } else {
      throw err
    }
  }
  return {stdout,forcedTruncated}
}

async function runSingleFileDiffAsync(targetDir,diffBase,pathspecs,maxBuffer) {
  let stdout=''
  let forcedTruncated=false
  try {
    stdout=await gitDiffAsync(
      targetDir,
      ['diff','--no-ext-diff','--no-textconv','--raw','--numstat','--patch','-M',diffBase,'--',...pathspecs],
      {maxBuffer}
    )
  } catch(err) {
    if(err?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && typeof err.stdout==='string') {
      stdout=err.stdout
      forcedTruncated=true
    } else {
      throw err
    }
  }
  return {stdout,forcedTruncated}
}

export function getWorktreeFileDiff(workspace,relPath,{maxBytes=DEFAULT_FILE_DIFF_MAX_BYTES,...opts}={}) {
  const cleanRel=validateDiffRelPath(relPath)
  const explicitOldPath=typeof opts?.oldPath==='string' && opts.oldPath.trim() ? validateDiffRelPath(opts.oldPath) : null
  const limit=normalizeMaxBytes(maxBytes)
  const targetDir=resolveDiffTargetDirSync(workspace,opts)
  ensureInsideTarget(targetDir,cleanRel)
  const baseHead=resolveDiffBaseHeadSync(targetDir,opts)
  const diffBase=baseHead || EMPTY_TREE_SHA
  const maxBuffer=Math.min(64*1024*1024,Math.max(16*1024*1024,limit+4*1024*1024))

  const renCacheKey=explicitOldPath ? '' : buildRenameCacheKeySync(targetDir,diffBase)
  const cachedMeta=renCacheKey ? renameMapCache.get(renCacheKey) : null
  const cachedRenMap=cachedMeta?.renames || null
  const knownOldPath=explicitOldPath || cachedRenMap?.get(cleanRel) || null

  // If index+HEAD are unchanged since listWorktreeDiffFiles saw this path as untracked,
  // it cannot have a tracked diff yet; jump straight to the authoritative ls-files check (1 git call).
  if(!knownOldPath && cachedMeta?.untracked?.has(cleanRel)) {
    const fullPath=path.join(targetDir,cleanRel)
    if(fs.lstatSync(fullPath,{throwIfNoEntry:false})) {
      const untrackedHit=gitDiffSync(targetDir,['ls-files','--others','--exclude-standard','-z','--',cleanRel])
        .split('\0')
        .includes(cleanRel)
      if(untrackedHit) {
        return synthesizeUntrackedFileDiffSync(targetDir,cleanRel,baseHead,limit)
      }
    }
    fail(`未找到变更文件：${cleanRel}`,404,'diff_file_not_found')
  }

  const initialPathspecs=knownOldPath ? [knownOldPath,cleanRel] : [cleanRel]
  let {stdout,forcedTruncated}=runSingleFileDiffSync(targetDir,diffBase,initialPathspecs,maxBuffer)
  let parsed=parseSingleFileCombinedDiff(stdout,cleanRel)

  if(parsed) {
    if(parsed.entry.status==='A' && !knownOldPath && !cachedRenMap) {
      const renamesRaw=gitDiffSync(targetDir,['diff','-M','--name-status','--diff-filter=R','-z',diffBase])
      const renMap=parseRenameMapFromZ(renamesRaw)
      if(renCacheKey) cacheRenameMap(renCacheKey,{renames:renMap,untracked:null})
      const oldPath=renMap.get(cleanRel) || null
      if(oldPath) {
        const renRun=runSingleFileDiffSync(targetDir,diffBase,[oldPath,cleanRel],maxBuffer)
        const renParsed=parseSingleFileCombinedDiff(renRun.stdout,cleanRel)
        if(renParsed) {
          parsed=renParsed
          forcedTruncated=renRun.forcedTruncated
        }
      }
    }
    return formatTrackedFileDiffResult(cleanRel,parsed.entry,baseHead,parsed.rawDiff,limit,forcedTruncated)
  }

  // Only check git ls-files when file actually exists on disk and had no tracked diff.
  const fullPath=path.join(targetDir,cleanRel)
  if(fs.lstatSync(fullPath,{throwIfNoEntry:false})) {
    const untrackedHit=gitDiffSync(targetDir,['ls-files','--others','--exclude-standard','-z','--',cleanRel])
      .split('\0')
      .includes(cleanRel)
    if(untrackedHit) {
      return synthesizeUntrackedFileDiffSync(targetDir,cleanRel,baseHead,limit)
    }
  }

  fail(`未找到变更文件：${cleanRel}`,404,'diff_file_not_found')
}

export async function getWorktreeFileDiffAsync(workspace,relPath,{maxBytes=DEFAULT_FILE_DIFF_MAX_BYTES,...opts}={}) {
  const cleanRel=validateDiffRelPath(relPath)
  const explicitOldPath=typeof opts?.oldPath==='string' && opts.oldPath.trim() ? validateDiffRelPath(opts.oldPath) : null
  const limit=normalizeMaxBytes(maxBytes)
  const targetDir=await resolveDiffTargetDirAsync(workspace,opts)
  ensureInsideTarget(targetDir,cleanRel)
  const baseHead=await resolveDiffBaseHeadAsync(targetDir,opts)
  const diffBase=baseHead || EMPTY_TREE_SHA
  const maxBuffer=Math.min(64*1024*1024,Math.max(16*1024*1024,limit+4*1024*1024))

  const renCacheKey=explicitOldPath ? '' : await buildRenameCacheKeyAsync(targetDir,diffBase)
  const cachedMeta=renCacheKey ? renameMapCache.get(renCacheKey) : null
  const cachedRenMap=cachedMeta?.renames || null
  const knownOldPath=explicitOldPath || cachedRenMap?.get(cleanRel) || null

  // If index+HEAD are unchanged since listWorktreeDiffFiles saw this path as untracked,
  // skip the redundant git diff call and verify directly via ls-files (1 git call).
  if(!knownOldPath && cachedMeta?.untracked?.has(cleanRel)) {
    const fullPath=path.join(targetDir,cleanRel)
    const existsOnDisk=await fs.promises.lstat(fullPath).then(()=>true,()=>false)
    if(existsOnDisk) {
      const untrackedRaw=await gitDiffAsync(targetDir,['ls-files','--others','--exclude-standard','-z','--',cleanRel]).catch(()=>'')
      if(untrackedRaw.split('\0').includes(cleanRel)) {
        return await synthesizeUntrackedFileDiffAsync(targetDir,cleanRel,baseHead,limit)
      }
    }
    fail(`未找到变更文件：${cleanRel}`,404,'diff_file_not_found')
  }

  const initialPathspecs=knownOldPath ? [knownOldPath,cleanRel] : [cleanRel]
  let {stdout,forcedTruncated}=await runSingleFileDiffAsync(targetDir,diffBase,initialPathspecs,maxBuffer)
  let parsed=parseSingleFileCombinedDiff(stdout,cleanRel)

  if(parsed) {
    if(parsed.entry.status==='A' && !knownOldPath && !cachedRenMap) {
      const renamesRaw=await gitDiffAsync(targetDir,['diff','-M','--name-status','--diff-filter=R','-z',diffBase])
      const renMap=parseRenameMapFromZ(renamesRaw)
      if(renCacheKey) cacheRenameMap(renCacheKey,{renames:renMap,untracked:null})
      const oldPath=renMap.get(cleanRel) || null
      if(oldPath) {
        const renRun=await runSingleFileDiffAsync(targetDir,diffBase,[oldPath,cleanRel],maxBuffer)
        const renParsed=parseSingleFileCombinedDiff(renRun.stdout,cleanRel)
        if(renParsed) {
          parsed=renParsed
          forcedTruncated=renRun.forcedTruncated
        }
      }
    }
    return formatTrackedFileDiffResult(cleanRel,parsed.entry,baseHead,parsed.rawDiff,limit,forcedTruncated)
  }

  // Fallback to git ls-files ONLY when tracked diff is empty and the file exists on disk
  // (avoids spawning redundant ls-files subprocesses on every tracked file fetch).
  const fullPath=path.join(targetDir,cleanRel)
  const existsOnDisk=await fs.promises.lstat(fullPath).then(()=>true,()=>false)
  if(existsOnDisk) {
    const untrackedRaw=await gitDiffAsync(targetDir,['ls-files','--others','--exclude-standard','-z','--',cleanRel]).catch(()=>'')
    if(untrackedRaw.split('\0').includes(cleanRel)) {
      return await synthesizeUntrackedFileDiffAsync(targetDir,cleanRel,baseHead,limit)
    }
  }

  fail(`未找到变更文件：${cleanRel}`,404,'diff_file_not_found')
}
