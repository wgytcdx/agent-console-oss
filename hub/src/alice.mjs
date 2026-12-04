import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {fail,now} from './config.mjs'
import {detectImageFormat,isValidPngBuffer} from './adapters/cloudbase-image.mjs'
import {isAliceBrowserOnlySpec} from './external-assets.mjs'
import {IGNORED_ARTIFACT_DIRS,isGenerativeMediaTask,isIgnoredArtifactPath} from './ledger.mjs'

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const LEAD_ACTIONS=new Set(['split','approve','reject'])
const EXEC_ACTIONS=new Set(['exec_ack','exec_progress','exec_complete','exec_failed'])
const MAX_OUTBOX_BYTES=32*1024*1024
const MAX_OUTPUT_IMAGE_BYTES=20*1024*1024
const MAX_OUTPUT_IMAGE_COUNT=24
export const MEDIA_DELIVERABLE_RE=/\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i

export function requiresAliceMediaDeliverable(task) {
  if(!task || typeof task!=='object') return false
  if(task.task_type==='image' || task.task_type==='video') return true
  const sp=task.spec && typeof task.spec==='object' ? task.spec : {}
  if(isAliceBrowserOnlySpec(sp)) return true
  return Boolean(sp.channel || sp.gpu_target || sp.fanout_parent)
}

function validJpeg(fd,head,size) {
  const tail=Buffer.alloc(2)
  if(fs.readSync(fd,tail,0,2,size-2)!==2 || tail.readUInt16BE()!==0xffd9) return false
  let offset=2
  let frame=false
  while(offset+4<=head.length) {
    if(head[offset++]!==0xff) return false
    while(head[offset]===0xff) offset++
    const marker=head[offset++]
    if(offset+2>head.length || marker===0 || marker===0xd9) return false
    const length=head.readUInt16BE(offset)
    if(length<2 || offset+length>size-2) return false
    if(marker===0xda) return frame && length>=6 && offset+length<size-2
    if(marker>=0xc0 && marker<=0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      frame=length>=8 && offset+7<head.length && head.readUInt16BE(offset+3)>0 && head.readUInt16BE(offset+5)>0
    }
    offset+=length
  }
  return false
}

function validMedia(fd,rel,size) {
  const extension=path.extname(rel).toLowerCase()
  const head=Buffer.alloc(Math.min(size,256*1024))
  if(fs.readSync(fd,head,0,head.length,0)!==head.length) return false
  if(extension==='.png') {
    if(detectImageFormat(head)!=='png') return false
    return isValidPngBuffer(size===head.length ? head : fs.readFileSync(fd))
  }
  if(extension==='.jpg' || extension==='.jpeg') return detectImageFormat(head)==='jpeg' && validJpeg(fd,head,size)
  if(extension==='.webp') return detectImageFormat(head)==='webp' && head.readUInt32LE(4)+8===size
  if(extension==='.gif') {
    return head.length>=14 && /^GIF8[79]a$/.test(head.toString('ascii',0,6)) &&
      head.readUInt16LE(6)>0 && head.readUInt16LE(8)>0
  }
  if(extension==='.webm') return head.length>=5 && head.readUInt32BE()===0x1a45dfa3 && head[4]!==0
  return head.length>=16 && head.toString('ascii',4,8)==='ftyp' &&
    head.readUInt32BE()>=16 && head.readUInt32BE()<=size &&
    /^[\x20-\x7e]{4}$/.test(head.toString('latin1',8,12))
}

export function hasVerifiedAliceMediaFiles(hubRoot,taskId,candidateArtifacts=null) {
  try {
    const base=fs.realpathSync(hubRoot)
    const wsCheck=assertNoSymlinkPath(base,['workspaces',taskId])
    if(!wsCheck.exists) return false
    const ws=wsCheck.path
    if(fs.realpathSync(ws)!==ws) return false
    const relList=Array.isArray(candidateArtifacts) ? candidateArtifacts : collectWorkspaceFiles(ws)
    for(const rel of relList) {
      if(typeof rel!=='string' || !rel || rel.startsWith('inputs/') || !MEDIA_DELIVERABLE_RE.test(rel)) continue
      const segments=rel.split('/')
      if(rel.includes('\\') || segments.some(segment=>!segment || segment==='.' || segment==='..')) continue
      let fd
      try {
        const check=assertNoSymlinkPath(ws,segments,{expectLeafFile:true,maxBytes:Infinity})
        if(!check.exists || fs.realpathSync(check.path)!==check.path) continue
        fd=fs.openSync(check.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
        const st=fs.fstatSync(fd)
        if(st.isFile() && st.nlink===1 && st.size>0 && validMedia(fd,rel,st.size)) return true
      } catch {
        continue
      } finally {
        if(fd!==undefined) fs.closeSync(fd)
      }
    }
    return false
  } catch {
    return false
  }
}

function publish(file,data) {
  const tmp=file+'.'+randomUUID()+'.tmp'
  fs.writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600})
  fs.renameSync(tmp,file)
}

function assertNoSymlinkPath(baseReal,segments,{expectLeafFile=false,maxBytes=MAX_OUTPUT_IMAGE_BYTES}={}) {
  let cur=baseReal
  for(let i=0;i<segments.length;i++) {
    cur=path.join(cur,segments[i])
    let st
    try {st=fs.lstatSync(cur)} catch(e) {
      if(e.code==='ENOENT') return {exists:false,path:cur,missingAt:i}
      if(e.code==='ENOTDIR') fail('路径父级不是有效目录',400)
      if(e.code==='EACCES') fail('无权访问目标路径',403)
      throw e
    }
    if(st.isSymbolicLink()) fail('路径禁止包含符号链接',403)
    const isLast=i===segments.length-1
    if(!isLast) {
      if(!st.isDirectory()) fail('路径父级不是有效目录',400)
    } else if(expectLeafFile) {
      if(!st.isFile() || st.nlink!==1) {
        fail('output_files 仅允许独立普通文件且禁止符号链接',400)
      }
      if(st.size<=0) fail('output_files 文件为空',400)
      if(st.size>maxBytes) fail('output_files 文件超过 20MB 上限',413)
    } else if(!st.isDirectory()) {
      fail('任务目录节点类型异常',403)
    }
  }
  return {exists:true,path:cur}
}

function listInputFiles(root,id) {
  try {
    const base=fs.realpathSync(root)
    const inputsCheck=assertNoSymlinkPath(base,['workspaces',id,'inputs'])
    if(!inputsCheck.exists) return []
    const inputsDir=inputsCheck.path
    if(fs.realpathSync(inputsDir)!==inputsDir) return []
    const out=[]
    for(const entry of fs.readdirSync(inputsDir,{withFileTypes:true})) {
      const full=path.join(inputsDir,entry.name)
      let st
      try {st=fs.lstatSync(full)} catch {continue}
      if(!st.isFile() || st.isSymbolicLink() || st.nlink!==1) continue
      out.push({
        name:entry.name,
        rel_path:`inputs/${entry.name}`,
        path:full,
        size_bytes:st.size
      })
    }
    return out.sort((a,b)=>a.name.localeCompare(b.name))
  } catch {
    return []
  }
}

function collectWorkspaceFiles(base,sub='') {
  const dir=path.join(base,sub)
  if(!fs.existsSync(dir)) return []
  const out=[]
  for(const e of fs.readdirSync(dir,{withFileTypes:true})) {
    const rel=sub ? `${sub}/${e.name}` : e.name
    const full=path.join(base,rel)
    let st
    try {st=fs.lstatSync(full)} catch {continue}
    if(st.isSymbolicLink()) continue
    if(st.isDirectory()) {
      if(!IGNORED_ARTIFACT_DIRS.has(e.name)) out.push(...collectWorkspaceFiles(base,rel))
    } else if(st.isFile() && st.nlink===1 && !isIgnoredArtifactPath(rel)) {
      out.push(rel)
    }
  }
  return out.sort()
}

function sanitizeImageFilename(rawName,detectedFmt,fallbackStem) {
  const defaultExt=detectedFmt==='png'?'.png':detectedFmt==='webp'?'.webp':'.jpg'
  let trimmed=typeof rawName==='string' ? rawName.trim() : ''
  if(trimmed && (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0'))) {
    fail('输出图片文件名包含非法路径字符',400)
  }
  if(!trimmed) trimmed=fallbackStem+defaultExt
  const rawExt=path.extname(trimmed).toLowerCase()
  const rawStem=rawExt ? trimmed.slice(0,-rawExt.length) : trimmed
  const ext=(rawExt==='.png' && detectedFmt==='png') ? '.png'
    : ((rawExt==='.jpg' || rawExt==='.jpeg') && detectedFmt==='jpeg') ? rawExt
    : (rawExt==='.webp' && detectedFmt==='webp') ? '.webp'
    : defaultExt
  let stem=rawStem.replace(/[^A-Za-z0-9._-]+/g,'_').replace(/^[._-]+|[._-]+$/g,'')
  if(!stem) stem=fallbackStem
  stem=stem.slice(0,Math.max(1,64-ext.length))
  const safeName=stem+ext
  if(!/^[A-Za-z0-9._-]{1,64}\.(png|jpe?g|webp)$/i.test(safeName)) fail('输出图片文件名格式无效',400)
  return safeName
}

function uniqueFilename(baseName,usedSet) {
  if(!usedSet.has(baseName)) {
    usedSet.add(baseName)
    return baseName
  }
  const ext=path.extname(baseName)
  const stem=baseName.slice(0,-ext.length)
  for(let n=2;n<1000;n++) {
    const suffix=`-${n}`
    const candidate=stem.slice(0,Math.max(1,64-ext.length-suffix.length))+suffix+ext
    if(!usedSet.has(candidate)) {
      usedSet.add(candidate)
      return candidate
    }
  }
  fail('输出图片文件名冲突过多',400)
}

function decodeBase64Image(item,idx) {
  if(!item || typeof item!=='object') fail('images 项必须是对象',400)
  let expectedFmt=null
  let b64Raw=''
  if(typeof item.data_url==='string' && item.data_url.trim()) {
    const m=item.data_url.trim().match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i)
    if(!m) fail('仅支持 PNG/JPG/WebP 格式的 base64 data_url',400)
    expectedFmt=m[1].toLowerCase()==='jpg' ? 'jpeg' : m[1].toLowerCase()
    b64Raw=m[2]
  } else if(typeof item.base64==='string' && item.base64.trim()) {
    b64Raw=item.base64
  } else {
    fail('images 项缺少 data_url 或 base64',400)
  }
  const b64=b64Raw.replace(/\s+/g,'')
  if(!b64 || b64.length%4===1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail('回传图片 base64 编码格式无效',400)
  const bytes=Buffer.from(b64,'base64')
  if(!bytes.length) fail('回传图片内容为空',400)
  if(bytes.length>MAX_OUTPUT_IMAGE_BYTES) fail('回传图片解码后超过 20MB 上限',413)
  const detectedFmt=detectImageFormat(bytes)
  if(!detectedFmt || (expectedFmt && detectedFmt!==expectedFmt)) {
    fail('回传图片文件签名与声明格式不符或非有效图片',400)
  }
  if(detectedFmt==='png' && !isValidPngBuffer(bytes)) {
    fail('回传 PNG 图片结构或校验和无效',400)
  }
  const safeName=sanitizeImageFilename(item.name,detectedFmt,`gpu-${String(idx+1).padStart(2,'0')}`)
  return {bytes,safeName}
}

function readLocalOutputImage(item,idx,outputsDir) {
  const rawPath=typeof item==='string' ? item.trim() : (typeof item?.path==='string' ? item.path.trim() : '')
  const overrideName=typeof item==='object' && typeof item?.name==='string' ? item.name.trim() : ''
  if(!rawPath || rawPath.includes('\0') || rawPath.includes('\\') || path.isAbsolute(rawPath) || /^[A-Za-z]:/.test(rawPath)) {
    fail('output_files 仅允许当前任务输出目录内的相对路径',400)
  }

  let realOutputsDir
  try {realOutputsDir=fs.realpathSync(outputsDir)} catch(e) {
    if(e.code==='ENOENT') fail('任务输出目录不存在',400)
    throw e
  }
  if(realOutputsDir!==outputsDir) fail('输出目录路径异常',403)

  // 1) Lexical resolve + prefix check within current task's outputs directory
  const outputsPrefix=realOutputsDir+path.sep
  const resolved=path.resolve(realOutputsDir,rawPath)
  if(!resolved.startsWith(outputsPrefix)) {
    fail('output_files 路径越界，仅允许当前任务输出目录内文件',403)
  }

  const segments=rawPath.split('/')
  if(segments.some(seg=>!seg || seg==='.' || seg==='..')) {
    fail('output_files 相对路径包含非法路径段',400)
  }

  // 2) Physical realpath resolution + prefix & canonical match check
  let realFile
  try {realFile=fs.realpathSync(resolved)} catch(e) {
    if(e.code==='ENOENT') {
      // Walk segments so dangling symlinks still report 403 symlink violation
      assertNoSymlinkPath(realOutputsDir,segments,{expectLeafFile:true})
      fail(`回传文件不存在: ${rawPath}`,400)
    }
    if(e.code==='ENOTDIR') fail('output_files 父级路径不是有效目录',400)
    if(e.code==='ELOOP' || e.code==='EACCES') fail('output_files 禁止访问符号链接或越界路径',403)
    throw e
  }
  if(!realFile.startsWith(outputsPrefix) || realFile!==resolved) {
    fail('output_files 真实路径越界或包含符号链接',403)
  }

  // 3) Step-by-step symlink rejection across every path segment under outputsDir
  const walk=assertNoSymlinkPath(realOutputsDir,segments,{expectLeafFile:true})
  if(!walk.exists) fail(`回传文件不存在: ${rawPath}`,400)

  // 4) Open with O_NOFOLLOW and verify regular standalone file & size bounds
  let fd
  let bytes
  try {
    fd=fs.openSync(realFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    const fstat=fs.fstatSync(fd)
    if(!fstat.isFile() || fstat.nlink!==1 || fstat.size<=0 || fstat.size>MAX_OUTPUT_IMAGE_BYTES) {
      fail('output_files 文件状态校验失败',400)
    }
    bytes=fs.readFileSync(fd)
  } catch(e) {
    if(e.code==='ELOOP') fail('output_files 禁止访问符号链接',403)
    if(e.code==='ENOENT') fail(`回传文件不存在: ${rawPath}`,400)
    throw e
  } finally {
    if(fd!==undefined) fs.closeSync(fd)
  }

  // 5) Validate image magic header, PNG CRC32/IDAT integrity, and extension consistency
  const detectedFmt=detectImageFormat(bytes)
  if(!detectedFmt) fail('output_files 文件非有效 PNG/JPG/WebP 图片',400)
  if(detectedFmt==='png' && !isValidPngBuffer(bytes)) fail('output_files PNG 结构或校验和无效',400)

  const rawExt=path.extname(rawPath).toLowerCase()
  const extFmt=rawExt==='.png' ? 'png'
    : (rawExt==='.jpg' || rawExt==='.jpeg') ? 'jpeg'
    : rawExt==='.webp' ? 'webp'
    : null
  if(extFmt && extFmt!==detectedFmt) {
    fail('output_files 文件扩展名与实际图片格式不符',400)
  }

  if(!overrideName && extFmt===detectedFmt) {
    return {
      bytes,
      inPlace:true,
      relPath:rawPath,
      safeName:segments.length===1 ? segments[0] : null,
      sourcePath:realFile
    }
  }
  const safeName=sanitizeImageFilename(overrideName || path.basename(rawPath),detectedFmt,`file-${String(idx+1).padStart(2,'0')}`)
  return {
    bytes,
    inPlace:false,
    relPath:null,
    safeName,
    sourcePath:realFile
  }
}

export class AliceMailbox {
  constructor(root,ledger,dispatcher) {
    this.root=root; this.ledger=ledger; this.dispatcher=dispatcher
    this.inbox=path.join(root,'alice-inbox'); this.outbox=path.join(root,'alice-outbox')
    this.processing=path.join(root,'data','alice-processing'); this.receipts=path.join(this.outbox,'receipts')
    for(const dir of [this.processing,this.receipts]) fs.mkdirSync(dir,{recursive:true,mode:0o700})
    this.dirty=new Set()
  }
  version(id) {return this.ledger.db.prepare('SELECT max(id) AS id FROM task_events WHERE task_id=?').get(id).id}
  mark(id) {
    const task=this.ledger.task(id)
    if(task.lead==='alice' || task.assignee==='alice') this.dirty.add(id)
    if(task.parent_id) this.dirty.add(task.parent_id)
  }
  project() {
    for(const id of this.dirty) {
      const l=this.ledger, task=l.task(id)
      if(task.lead==='alice' || task.assignee==='alice') {
        const synthesis=this.dispatcher.collaboration?.planSummary(id)
        const childRows=l.children(id).map(c=>l.task(c.id))
        const payload={
          protocol:1,
          event_id:this.version(id),
          task,
          is_parent:childRows.length>0,
          children:childRows,
          ...(synthesis && {plan_summary:synthesis})
        }
        if(task.assignee==='alice' && childRows.length===0) {
          const aliceBrowser=isAliceBrowserOnlySpec(task.spec)
          const portal=task.spec?.target_asset_id==='alice-flow-browser' || task.spec?.channel==='alice-flow'
            ? 'flow'
            : (task.spec?.target_asset_id==='alice-gemini-browser' || task.spec?.channel==='alice-gemini-web' ? 'gemini' : null)
          payload.task_type=task.task_type || 'general'
          payload.spec=task.spec || {}
          payload.input_files=listInputFiles(this.root,id)
          payload.execution_mode=aliceBrowser ? 'alice_browser' : (task.spec?.execution_mode || 'remote_gpu')
          if(aliceBrowser) {
            payload.browser_asset_id=task.spec?.target_asset_id || null
            payload.browser_portal=portal || 'browser'
          }
          payload.gpu_hint=aliceBrowser ? `browser:${portal || 'ui'}` : (task.spec?.gpu_target || 'kaggle-comfyui')
        }
        publish(path.join(this.inbox,id+'.json'),payload)
      }
      this.dirty.delete(id)
    }
  }
  resolveWorkspaceDirs(id,{createWorkspace=false,createOutputs=false}={}) {
    const base=fs.realpathSync(this.root)
    const wsCheck=assertNoSymlinkPath(base,['workspaces',id])
    const ws=path.join(base,'workspaces',id)
    if(!wsCheck.exists) {
      if(createWorkspace || createOutputs) {
        fs.mkdirSync(ws,{recursive:true,mode:0o700})
        const afterWs=assertNoSymlinkPath(base,['workspaces',id])
        if(!afterWs.exists || fs.realpathSync(afterWs.path)!==afterWs.path) {
          fail('任务工作目录路径异常',403)
        }
      }
    } else if(fs.realpathSync(wsCheck.path)!==wsCheck.path) {
      fail('任务工作目录路径异常',403)
    }

    const outputsDir=path.join(ws,'outputs')
    let outputsExists=false
    if(wsCheck.exists || createWorkspace || createOutputs) {
      const outCheck=assertNoSymlinkPath(base,['workspaces',id,'outputs'])
      outputsExists=outCheck.exists
      if(!outputsExists && createOutputs) {
        fs.mkdirSync(outputsDir,{recursive:true,mode:0o700})
        const afterOut=assertNoSymlinkPath(base,['workspaces',id,'outputs'])
        if(!afterOut.exists || fs.realpathSync(afterOut.path)!==afterOut.path) {
          fail('输出目录路径异常',403)
        }
        outputsExists=true
      } else if(outputsExists && fs.realpathSync(outCheck.path)!==outCheck.path) {
        fail('输出目录路径异常',403)
      }
    }
    return {ws,outputsDir,outputsExists}
  }
  ensureWorkspace(id) {
    return this.resolveWorkspaceDirs(id,{createWorkspace:true}).ws
  }
  ensureAliceRunning(l,id,input) {
    let cur=l.task(id)
    if(cur.status==='已分派') {
      const runId=randomUUID()
      const ts=now()
      const idem=`alice-exec:${input.operation_id}`
      const provider=String(cur.spec?.gpu_target || 'kaggle-comfyui')
      const model=String(cur.spec?.model || cur.spec?.channel || 'remote-gpu')
      l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
      l.db.prepare('UPDATE tasks SET quota_account_id=? WHERE id=?').run(l.accounts.alice,id)
      l.db.prepare(`INSERT INTO task_runs(
        id,task_id,idempotency_key,state,provider,model,account,token_limit,cost_limit_usd,session_id,launched_at,reserved_at,updated_at
      ) VALUES(?,?,?,'launched',?,?,NULL,NULL,NULL,NULL,?,?,?)`).run(runId,id,idem,provider,model,ts,ts,ts)
      cur=l.begin(id,runId)
      return cur
    }
    if(cur.status!=='执行中' || !cur.run_id) {
      fail('当前状态为'+cur.status,409)
    }
    const ts=now()
    l.db.prepare('UPDATE task_runs SET launched_at=COALESCE(launched_at,?),updated_at=? WHERE id=?').run(ts,ts,cur.run_id)
    return cur
  }
  apply(id,input,digest) {
    const l=this.ledger
    if(input?.protocol!==1 || input.task_id!==id || !uuid.test(input.operation_id || '')) fail('协议版本、文件名或 operation_id 无效')
    const t=l.task(id)
    const action=input.action
    const isExec=EXEC_ACTIONS.has(action)
    const isLead=LEAD_ACTIONS.has(action)
    if(isExec) {
      if(t.assignee!=='alice') fail('任务执行者不是远端协同通道 (alice)',403)
    } else if(isLead) {
      if(t.lead!=='alice') fail('任务负责人不是远端协同通道 (alice)',403)
    } else {
      if(t.lead!=='alice' && t.assignee!=='alice') fail('任务负责人不是远端协同通道 (alice)',403)
      fail('未知信箱动作',400)
    }
    const prior=l.db.prepare('SELECT digest FROM alice_actions WHERE task_id=? AND operation_id=?').get(id,input.operation_id)
    if(prior) {
      if(prior.digest!==digest) fail('同一 operation_id 内容已改变',409)
      return 'duplicate'
    }
    if(isLead) {
      if(input.expected_event_id!==this.version(id)) fail('账本已更新，请读取最新收件并使用新 operation_id',409)
      switch(action) {
        case 'split': l.split(id,input.children,'alice'); break
        case 'approve':
        case 'reject': this.dispatcher.reviewInTransaction(id,action,input.note,'alice'); break
      }
      l.db.prepare('INSERT INTO alice_actions VALUES(?,?,?)').run(id,input.operation_id,digest)
      return 'applied'
    }
    // Exec actions (v2.3): optional optimistic lock when expected_event_id is supplied
    if(input.expected_event_id!==undefined && input.expected_event_id!==this.version(id)) {
      fail('账本已更新，请读取最新收件并使用新 operation_id',409)
    }
    if(action==='exec_ack') {
      const cur=this.ensureAliceRunning(l,id,input)
      const ts=now()
      l.db.prepare('UPDATE task_runs SET launched_at=COALESCE(launched_at,?),updated_at=? WHERE id=?').run(ts,ts,cur.run_id)
      l.event(id,'alice','远端接单',String(input.detail || input.worker || '远程 GPU 节点已接单'))
    } else if(action==='exec_progress') {
      this.ensureAliceRunning(l,id,input)
      const ws=this.ensureWorkspace(id)
      const progFile=path.join(ws,'PROGRESS.md')
      const pctNum=input.percent!==undefined && input.percent!==null && Number.isFinite(Number(input.percent))
        ? Math.max(0,Math.min(100,Math.round(Number(input.percent))))
        : null
      const msg=String(input.detail || input.message || input.progress || '执行中')
      const linePrefix=pctNum!==null ? `[${pctNum}%] ` : ''
      const header=fs.existsSync(progFile) ? '' : '# 远程 GPU 执行进度\n\n'
      fs.appendFileSync(progFile,`${header}- ${now()} ${linePrefix}${msg}\n`,{
        mode:0o600,
        flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW
      })
      const eventDetail=pctNum!==null && !msg.includes('%') ? `${msg} (${pctNum}%)` : msg
      l.event(id,'alice','远端进度',eventDetail)
    } else if(action==='exec_complete') {
      const cur=this.ensureAliceRunning(l,id,input)
      if(input.images!==undefined && !Array.isArray(input.images)) fail('images 必须是数组',400)
      if(input.output_files!==undefined && !Array.isArray(input.output_files)) fail('output_files 必须是数组',400)
      const incomingImages=Array.isArray(input.images) ? input.images : []
      const incomingFiles=Array.isArray(input.output_files) ? input.output_files : []
      const totalIncoming=incomingImages.length+incomingFiles.length
      if(totalIncoming>MAX_OUTPUT_IMAGE_COUNT) fail(`单次回执最多回传 ${MAX_OUTPUT_IMAGE_COUNT} 张图片`,400)

      // Validate workspace/outputs chain without mutating disk first
      const preCheck=this.resolveWorkspaceDirs(id,{createWorkspace:false,createOutputs:false})
      if(incomingFiles.length && !preCheck.outputsExists) {
        fail('任务输出目录不存在，无法读取 output_files',400)
      }

      // Phase 1: strictly validate & load all output_files and images before any disk write
      const usedNames=new Set()
      const inPlaceOutputs=[]
      const pendingWrites=[]
      incomingFiles.forEach((item,idx)=>{
        const loaded=readLocalOutputImage(item,idx,preCheck.outputsDir)
        if(loaded.inPlace) {
          if(loaded.safeName) usedNames.add(loaded.safeName)
          inPlaceOutputs.push(`outputs/${loaded.relPath}`)
        } else {
          const finalName=uniqueFilename(loaded.safeName,usedNames)
          pendingWrites.push({name:finalName,bytes:loaded.bytes,sourcePath:loaded.sourcePath})
        }
      })
      incomingImages.forEach((item,idx)=>{
        const decoded=decodeBase64Image(item,idx)
        const finalName=uniqueFilename(decoded.safeName,usedNames)
        pendingWrites.push({name:finalName,bytes:decoded.bytes,sourcePath:null})
      })

      // Phase 2: all inputs validated — now ensure outputsDir and commit writes
      const {ws,outputsDir}=this.resolveWorkspaceDirs(id,{createWorkspace:true,createOutputs:true})
      const writtenOutputs=[...new Set(inPlaceOutputs)]
      for(const item of pendingWrites) {
        const dest=path.resolve(outputsDir,item.name)
        if(!dest.startsWith(outputsDir+path.sep)) fail('输出文件路径越界',403)
        if(item.sourcePath!==dest) {
          try {
            fs.writeFileSync(dest,item.bytes,{
              mode:0o600,
              flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
            })
          } catch(e) {
            if(e.code==='ELOOP') fail('输出目标禁止为符号链接',403)
            throw e
          }
        }
        const rel=`outputs/${item.name}`
        if(!writtenOutputs.includes(rel)) writtenOutputs.push(rel)
      }

      const isLeaf=l.children(id).length===0
      if(isLeaf && requiresAliceMediaDeliverable(cur) && writtenOutputs.length===0 && !hasVerifiedAliceMediaFiles(this.root,id)) {
        fail('远端协同通道生图/生视频任务回执缺少有效图片/视频产物文件（images / output_files 为空），禁止放行至待验收',409,'alice_missing_artifacts')
      }

      const replyBase=String(input.reply || input.detail || '远程 GPU 任务执行完成')
      const replyText=writtenOutputs.length && !writtenOutputs.every(f=>replyBase.includes(f))
        ? `${replyBase}\n\n### 输出产物\n${writtenOutputs.map(f=>`- \`${f}\``).join('\n')}\n`
        : `${replyBase}\n`
      try {
        fs.writeFileSync(path.join(ws,'REPLY.md'),replyText,{
          mode:0o600,
          flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
        })
      } catch(e) {
        if(e.code==='ELOOP') fail('REPLY.md 禁止为符号链接',403)
        throw e
      }

      const artifacts=collectWorkspaceFiles(ws)
      const ts=now()
      l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',attribution_mode='approx',updated_at=? WHERE id=?").run(ts,cur.run_id)
      l.finish(id,cur.run_id,{
        amount:1,
        artifacts,
        detail:String(input.detail || '远端 GPU 回执完成')
      })
    } else if(action==='exec_failed') {
      let cur=l.task(id)
      if(cur.status==='已分派') cur=this.ensureAliceRunning(l,id,input)
      else if(cur.status!=='执行中' || !cur.run_id) fail('当前状态为'+cur.status,409)

      const reason=String(input.error || input.detail || '远程 GPU 执行失败')
      const nextSpec={...(cur.spec || {})}
      nextSpec.failed_reason=reason
      nextSpec.attempts=(Number.isInteger(nextSpec.attempts) ? nextSpec.attempts : 0)+1
      if(nextSpec.attempts>=3) nextSpec.max_attempts_reached=true
      l.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?').run(JSON.stringify(nextSpec),id)

      let preservedArtifacts=[]
      try {
        const ws=path.join(fs.realpathSync(this.root),'workspaces',id)
        if(fs.existsSync(ws) && fs.realpathSync(ws)===ws) preservedArtifacts=collectWorkspaceFiles(ws)
      } catch {}

      const ts=now()
      l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',attribution_mode='unknown',updated_at=? WHERE id=?").run(ts,cur.run_id)
      l.finish(id,cur.run_id,{amount:null,artifacts:preservedArtifacts,error:true,detail:reason})
      l.event(id,'hub','已分派','远程 GPU 执行失败，可手动重试')
    }
    l.db.prepare('INSERT INTO alice_actions VALUES(?,?,?)').run(id,input.operation_id,digest)
    return 'applied'
  }
  consume(file,id) {
    const src=path.join(this.processing,file)
    let input, result
    try {
      const stat=fs.lstatSync(src)
      if(!stat.isFile() || stat.nlink!==1 || stat.size>MAX_OUTBOX_BYTES) fail('回执必须是 32 MiB 以内的普通文件')
      const raw=fs.readFileSync(src)
      try {input=JSON.parse(raw)} catch {fail('JSON 解析失败')}
      const digest=createHash('sha256').update(raw).digest('hex')
      const applyStatus=this.ledger.tx(()=>this.apply(id,input,digest))
      result={status:applyStatus}
      if(applyStatus==='applied' && input?.action==='exec_complete') {
        const latest=this.ledger.task(id)
        if(isGenerativeMediaTask(latest) && (latest.artifacts || []).some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/'))) {
          void this.dispatcher.evaluateTaskMedia?.(id)
        }
        if(!latest.paused_at && latest.auto_approve && latest.status==='待验收') {
          this.dispatcher.review(id,'approve','远程 GPU 子任务自动验收','hub')
        } else {
          void this.dispatcher.afterSettled?.(id)
        }
      }
      if(applyStatus==='applied') this.mark(id)
    } catch(e) {
      if(!e.status) throw e
      result={status:'refused',reason:e.message}
      // A rejected stale response must not advance the task's version.
    }
    const op=uuid.test(input?.operation_id || '') ? input.operation_id : file.slice(37,73)
    publish(path.join(this.receipts,id+'.'+op+'.json'),{task_id:id,operation_id:op,ts:now(),...result})
    if(fs.lstatSync(src).isDirectory()) {
      fs.renameSync(src,path.join(this.receipts,file+'.invalid'))
    } else fs.unlinkSync(src)
  }
  tick() {
    for(const name of fs.readdirSync(this.outbox)) {
      const id=name.slice(0,-5)
      if(!name.endsWith('.json') || !uuid.test(id)) continue
      fs.renameSync(path.join(this.outbox,name),path.join(this.processing,id+'.'+randomUUID()+'.json'))
    }
    for(const name of fs.readdirSync(this.processing)) {
      try {
        const taskId=name.slice(0,36)
        if(this.ledger.db.prepare('SELECT paused_at FROM tasks WHERE id=?').get(taskId)?.paused_at) continue
        this.consume(name,taskId)
      }
      catch(e) {console.error('远端信箱回执等待重试',name,e.code || e.name)}
    }
    this.project()
  }
  start() {
    for(const t of this.ledger.list()) this.mark(t.id)
    this.poll()
    this.timer=setInterval(()=>this.poll(),5000)
  }
  poll() {
    try {this.tick(); return true} catch(e) {console.error('远端信箱文件轮询失败',e.code || e.name);return false}
  }
  stop() {clearInterval(this.timer)}
}
