import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {execFileWinSafe} from './proc.mjs'
import {workspacePaths} from './workspace.mjs'

function windowsPathParts(name) {
  const parts=typeof name==='string' ? name.split('/') : []
  if(!parts.length || parts.some(part=>!part || /[. ]$|[<>:"\\|?*\x00-\x1f]/.test(part) ||
    /^(?:\.git|git~\d+|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`路径无法在 Windows 安全物化：${name}`)
  }
  return parts
}

export async function installRemoteRepository({workerRoot,taskId,gitBinary,repository,bundle}) {
  const {workspace,repoDir}=workspacePaths(workerRoot,taskId)
  const data=Buffer.from(bundle?.data || '','base64')
  if(bundle?.version!==1 || !data.length || data.length>32*1024*1024 ||
      createHash('sha256').update(data).digest('hex')!==bundle.sha256) {
    throw new Error('仓库包 SHA-256 校验失败或格式不受支持')
  }
  const snapshot=JSON.parse(gunzipSync(data,{maxOutputLength:96*1024*1024}).toString('utf8'))
  const {head,topLevel,files}=snapshot
  if(!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || !Array.isArray(files) || !files.length ||
      !Array.isArray(topLevel) || typeof snapshot.bundle!=='string' || typeof repository!=='string' || !repository) throw new Error('仓库包缺少 Git 基线或工作树清单')
  const git=async(cwd,...args)=>{
    const result=await execFileWinSafe(gitBinary,['-C',cwd,...args],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024})
    return result.stdout.trim()
  }
  const sourceId=createHash('sha256').update(repository).digest('hex')
  const marker='agent-console-remote-source'
  fs.mkdirSync(workspace,{recursive:true})
  const expectedWorkspace=path.join(fs.realpathSync(workerRoot),'workspaces',taskId)
  if(path.relative(expectedWorkspace,fs.realpathSync(workspace))) throw new Error('任务工作区禁止符号链接')
  if(fs.lstatSync(repoDir,{throwIfNoEntry:false})) {
    // Preserve edits and output across a gate resume, while refreshing stale checkout when source HEAD advances.
    const markerPath=path.join(repoDir,'.git',marker)
    if(!fs.lstatSync(repoDir).isSymbolicLink() && fs.lstatSync(path.join(repoDir,'.git'),{throwIfNoEntry:false})?.isDirectory() &&
        fs.lstatSync(markerPath,{throwIfNoEntry:false})?.isFile() && fs.readFileSync(markerPath,'utf8')===sourceId &&
        fs.readdirSync(repoDir).some(name=>name!=='.git') && await git(repoDir,'rev-parse','--is-inside-work-tree')==='true' && await git(repoDir,'rev-parse','--verify','HEAD')) {
      const curHead=await git(repoDir,'rev-parse','HEAD')
      if(curHead!==head) {
        const refreshStaging=fs.mkdtempSync(path.join(workspace,'.repository-refresh-'))
        try {
          const gitBundle=path.join(refreshStaging,'source.bundle')
          fs.writeFileSync(gitBundle,Buffer.from(snapshot.bundle,'base64'),{flag:'wx'})
          await git(repoDir,'fetch','--no-tags',gitBundle,'HEAD')
          const fetched=await git(repoDir,'rev-parse','FETCH_HEAD')
          if(fetched===head) {
            const isAnc=async(a,b)=>{try {await git(repoDir,'merge-base','--is-ancestor',a,b); return true} catch {return false}}
            if(await isAnc(curHead,head)) {
              const dirty=Boolean((await git(repoDir,'status','--porcelain')).trim())
              if(dirty) {
                await git(repoDir,'add','-A')
                try {
                  await git(repoDir,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local','commit','-m',`chore(agent-console): checkpoint redispatch (#${taskId.slice(0,8)})`)
                } catch {}
              }
              try {await git(repoDir,'merge','--ff-only',head)} catch {
                try {
                  await git(repoDir,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local','merge','--no-edit',head)
                } catch {
                  try {await git(repoDir,'merge','--abort')} catch {}
                }
              }
            } else if(!(await isAnc(head,curHead))) {
              const dirty=Boolean((await git(repoDir,'status','--porcelain')).trim())
              if(dirty) {
                await git(repoDir,'add','-A')
                try {
                  await git(repoDir,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local','commit','-m',`chore(agent-console): checkpoint redispatch (#${taskId.slice(0,8)})`)
                } catch {}
              }
              try {
                await git(repoDir,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local','merge','--no-edit',head)
              } catch {
                try {await git(repoDir,'merge','--abort')} catch {}
              }
            }
          }
        } finally {
          fs.rmSync(refreshStaging,{recursive:true,force:true})
        }
      }
      return
    }
    throw new Error('目标 repository/ 已被占用，无法确认是该任务的同步仓库')
  }
  const staging=fs.mkdtempSync(path.join(workspace,'.repository-'))
  try {
    const gitBundle=path.join(staging,'source.bundle')
    const checkout=path.join(staging,'checkout')
    fs.mkdirSync(checkout)
    fs.writeFileSync(gitBundle,Buffer.from(snapshot.bundle,'base64'),{flag:'wx'})
    await git(checkout,'init',`--object-format=${head.length===64?'sha256':'sha1'}`)
    await git(checkout,'config','core.symlinks','false')
    await git(checkout,'config','core.filemode','false')
    await git(checkout,'config','core.autocrlf','false')
    await git(checkout,'fetch','--no-tags',gitBundle,'HEAD')
    if(await git(checkout,'rev-parse','FETCH_HEAD')!==head) throw new Error('仓库包 Git HEAD 与清单不一致')
    await git(checkout,'symbolic-ref','HEAD',`refs/heads/agent-task/${taskId}`)
    await git(checkout,'reset','--mixed',head)
    const seen=new Map()
    for(const [name,content] of files) {
      const parts=windowsPathParts(name)
      for(let depth=1;depth<=parts.length;depth++) {
        const prefix=parts.slice(0,depth).join('/')
        const folded=prefix.toLowerCase()
        if(seen.has(folded) && seen.get(folded)!==prefix) throw new Error(`仓库路径大小写冲突：${prefix}`)
        seen.set(folded,prefix)
      }
      const target=path.join(checkout,...parts)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,Buffer.from(content,'base64'),{flag:'wx'})
    }
    const actual=fs.readdirSync(checkout).filter(name=>name!=='.git').sort()
    if(JSON.stringify(actual)!==JSON.stringify(topLevel)) throw new Error('仓库工作树顶层条目与源清单不一致')
    fs.writeFileSync(path.join(checkout,'.git',marker),sourceId,{flag:'wx'})
    fs.renameSync(checkout,repoDir)
  } finally {
    fs.rmSync(staging,{recursive:true,force:true})
  }
}
