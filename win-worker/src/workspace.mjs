import fs from 'node:fs'
import path from 'node:path'
import {fail} from './config.mjs'
import {execFileWinSafe} from './proc.mjs'

export const IGNORED_ARTIFACT_DIRS=new Set([
  '.git','repository','.thumbs','node_modules','.gradle','.kotlin','.idea',
  '__pycache__','.pytest_cache','.mypy_cache','.venv','venv',
  '.next','.nuxt','.svelte-kit','.turbo','.parcel-cache','.cache',
  'Pods','DerivedData','CMakeFiles','obj','bin'
])

export function isIgnoredArtifactPath(rel) {
  if(typeof rel!=='string' || !rel) return true
  const norm=rel.replace(/\\/g,'/')
  const parts=norm.split('/')
  const leaf=parts[parts.length-1]
  if(!leaf || leaf==='.DS_Store' || leaf==='Thumbs.db' || leaf==='.run-result.json' || leaf.startsWith('.agy-')) return true
  for(let i=0;i<parts.length-1;i++) {
    const seg=parts[i]
    if(seg!=='repository' && IGNORED_ARTIFACT_DIRS.has(seg)) return true
  }
  return false
}

async function defaultExec(cmd,args,opts={}) {
  return await execFileWinSafe(cmd,args,{
    encoding:'utf8',
    timeout:opts.timeout ?? 60000,
    maxBuffer:8*1024*1024,
    cwd:opts.cwd,
    env:opts.env
  })
}

export function workspacePaths(workerRoot,taskId) {
  const safeId=String(taskId || '').trim()
  if(!/^[A-Za-z0-9_-]{4,96}$/.test(safeId)) fail('无效的任务标识 task_id',400,'invalid_task_id')
  const ws=path.resolve(workerRoot,'workspaces',safeId)
  return {
    workspace:ws,
    taskMd:path.join(ws,'TASK.md'),
    replyMd:path.join(ws,'REPLY.md'),
    progressMd:path.join(ws,'PROGRESS.md'),
    outputsDir:path.join(ws,'outputs'),
    inputsDir:path.join(ws,'inputs'),
    repoDir:path.join(ws,'repository')
  }
}

/**
 * Prepares isolated per-task workspace matching Mac convention:
 * TASK.md, repository/ (Git worktree or clone on agent-task/<taskId>), outputs/, inputs/.
 */
export async function prepareTaskWorkspace({
  workerRoot,
  taskId,
  repository=null,
  brief='',
  gitBinary=process.platform==='win32' ? 'git.exe' : '/usr/bin/git',
  execRunner=defaultExec
}) {
  const paths=workspacePaths(workerRoot,taskId)
  fs.mkdirSync(paths.workspace,{recursive:true})
  fs.mkdirSync(paths.outputsDir,{recursive:true})
  fs.mkdirSync(paths.inputsDir,{recursive:true})
  fs.writeFileSync(paths.taskMd,String(brief || ''),'utf8')

  let worktreePath=null
  let branch=`agent-task/${taskId}`
  if(repository && typeof repository==='string' && repository.trim()) {
    const repoSpec=repository.trim()
    const isRemoteUrl=/^(?:https?:\/\/|git@|ssh:\/\/)/i.test(repoSpec)
    if(fs.existsSync(paths.repoDir)) {
      worktreePath=paths.repoDir
    } else if(!isRemoteUrl && fs.existsSync(path.join(repoSpec,'.git'))) {
      // Isolated Git worktree on branch agent-task/<taskId> (exact parity with Mac worktree.mjs)
      const safeGitFlags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.symlinks=false','-c','protocol.ext.allow=never']
      try {
        await execRunner(gitBinary,[...safeGitFlags,'-C',repoSpec,'worktree','add','-B',branch,paths.repoDir,'HEAD'],{timeout:30000})
        worktreePath=paths.repoDir
      } catch {
        // Fallback: isolated local clone if worktree add is blocked on target repo
        await execRunner(gitBinary,[...safeGitFlags,'clone','--no-hardlinks','--',repoSpec,paths.repoDir],{timeout:60000})
        await execRunner(gitBinary,[...safeGitFlags,'-C',paths.repoDir,'checkout','-B',branch],{timeout:15000})
        worktreePath=paths.repoDir
      }
    } else if(isRemoteUrl) {
      const safeGitFlags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.symlinks=false','-c','protocol.ext.allow=never']
      await execRunner(gitBinary,[...safeGitFlags,'clone','--',repoSpec,paths.repoDir],{timeout:120000})
      await execRunner(gitBinary,[...safeGitFlags,'-C',paths.repoDir,'checkout','-B',branch],{timeout:15000})
      worktreePath=paths.repoDir
    }
  }
  return {...paths,worktreePath,branch}
}

export function scanDirRel(baseDir,sub='') {
  const dir=path.join(baseDir,sub)
  if(!fs.existsSync(dir)) return []
  const out=[]
  for(const e of fs.readdirSync(dir,{withFileTypes:true})) {
    const rel=sub ? `${sub}/${e.name}` : e.name
    if(e.isDirectory()) {
      if(!IGNORED_ARTIFACT_DIRS.has(e.name)) out.push(...scanDirRel(baseDir,rel))
    } else if(e.isFile() && !isIgnoredArtifactPath(rel)) {
      out.push(rel)
    }
  }
  return out.sort()
}

export async function collectRepoArtifacts(repoDir,{gitBinary=process.platform==='win32' ? 'git.exe' : '/usr/bin/git',execRunner=defaultExec}={}) {
  if(!repoDir || !fs.existsSync(path.join(repoDir,'.git'))) return []
  try {
    const safeGitFlags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.symlinks=false','-c','protocol.ext.allow=never']
    const diffRes=await execRunner(gitBinary,[...safeGitFlags,'-C',repoDir,'diff','--name-only','HEAD'],{timeout:15000})
    const untrackedRes=await execRunner(gitBinary,[...safeGitFlags,'-C',repoDir,'ls-files','--others','--exclude-standard'],{timeout:15000})
    const combined=[
      ...String(diffRes.stdout || '').split(/\r?\n/),
      ...String(untrackedRes.stdout || '').split(/\r?\n/)
    ].map(s=>s.trim().replace(/\\/g,'/')).filter(Boolean)
    return [...new Set(combined)].map(f=>`repository/${f}`).filter(f=>!isIgnoredArtifactPath(f)).sort()
  } catch {
    return []
  }
}

/**
 * Deliverable gate parity with Mac (Requirement §3):
 * Outputs must be placed inside task workspace `outputs/` to pass deliverable checks.
 */
export function checkDeliverableGate({workspaceFiles=[],requireOutputs=false}) {
  const outputFiles=workspaceFiles.filter(f=>f.startsWith('outputs/') && !isIgnoredArtifactPath(f))
  if(requireOutputs && outputFiles.length===0) {
    return {
      ok:false,
      output_files:[],
      error:'产物门禁未通过：未在任务工作区 outputs/ 目录下检测到交付产物'
    }
  }
  return {ok:true,output_files:outputFiles,error:null}
}

export function readDeliverablePayloads(workspaceDir,relPaths=[],{maxTotalBytes=14*1024*1024,maxFileBytes=10*1024*1024}={}) {
  const files=[]
  let total=0
  for(const rel of relPaths) {
    const clean=String(rel).replace(/\\/g,'/')
    if(clean!=='REPLY.md' && clean!=='PROGRESS.md' && clean!=='ASK_QUESTION.json' && clean!=='GATE_REQUEST.json' && !clean.startsWith('outputs/')) continue
    const full=path.resolve(workspaceDir,clean)
    if(!full.startsWith(path.resolve(workspaceDir)+path.sep)) continue
    let st
    try {st=fs.statSync(full)} catch {continue}
    if(!st.isFile() || st.size>maxFileBytes || total+st.size>maxTotalBytes) continue
    const buf=fs.readFileSync(full)
    total+=buf.length
    files.push({path:clean,content_base64:buf.toString('base64'),size:buf.length})
  }
  return files
}
