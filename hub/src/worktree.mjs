import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fail} from './config.mjs'
import {isScannedProject} from './projects.mjs'
import {IGNORED_ARTIFACT_DIRS,isIgnoredArtifactPath} from './ledger.mjs'

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-C',cwd,...args],
    {stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024})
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
  if(requested!=='HEAD' && !/^[A-Za-z0-9._/@^~-]+$/.test(requested)) {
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

export function inspectNestedRepoChanges(workspace) {
  const changesByArtifact=new Map()
  const trackedSet=new Set()
  const deletedEntries=[]
  let hasNestedGit=false
  let hasFollowupCommits=false
  if(!workspace || !fs.existsSync(workspace)) {
    return {hasNestedGit,hasFollowupCommits,changesByArtifact,trackedSet,deletedEntries}
  }
  try {
    for(const ent of fs.readdirSync(workspace,{withFileTypes:true})) {
      if(!ent.isDirectory() || IGNORED_ARTIFACT_DIRS.has(ent.name)) continue
      const repoDir=path.join(workspace,ent.name)
      const dotGit=path.join(repoDir,'.git')
      if(!fs.existsSync(dotGit)) continue
      let repoReal
      try {repoReal=fs.realpathSync(repoDir)} catch {continue}
      if(repoReal!==repoDir) continue
      hasNestedGit=true
      const prefix=ent.name+'/'

      let commits=[]
      try {
        commits=git(repoDir,'rev-list','--max-count=16','HEAD').trim().split('\n').filter(Boolean)
      } catch {}

      try {
        for(const p of git(repoDir,'ls-files','-z').split('\0').filter(Boolean)) {
          const art=prefix+p
          if(!isIgnoredArtifactPath(art)) trackedSet.add(art)
        }
      } catch {}

      const merged=new Map()
      if(commits.length>=2) {
        hasFollowupCommits=true
        const base=commits[commits.length-1]
        try {
          const cStatus=parseNameStatusZ(git(repoDir,'diff','--name-status','-z',`${base}..HEAD`))
          const cStat=parseNumstatZ(git(repoDir,'diff','--numstat','-z',`${base}..HEAD`))
          for(const [p,st] of cStatus.entries()) {
            const ns=cStat.get(p) || {additions:0,deletions:0}
            merged.set(p,{...st,...ns})
          }
        } catch {}
      }

      if(commits.length>=1) {
        try {
          const wStatus=parseNameStatusZ(git(repoDir,'diff','--name-status','-z','HEAD'))
          const wStat=parseNumstatZ(git(repoDir,'diff','--numstat','-z','HEAD'))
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
        } catch {}
      }

      try {
        for(const u of git(repoDir,'ls-files','--others','--exclude-standard','-z').split('\0').filter(Boolean)) {
          if(!merged.has(u)) merged.set(u,{status:'added',old_path:null,additions:0,deletions:0})
        }
      } catch {}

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
  } catch {}
  return {hasNestedGit,hasFollowupCommits,changesByArtifact,trackedSet,deletedEntries}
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
