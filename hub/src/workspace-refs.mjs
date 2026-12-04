import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {isIgnoredArtifactPath} from './ledger.mjs'

const MAX_REF_FILE_BYTES=10*1024*1024
const MAX_TEXT_REDACT_BYTES=2*1024*1024
const MAX_REMOTE_DOC_BYTES=256*1024
const MAX_DIR_FILES=20

// Matches e.g.:
//   /Users/foo/agent-console/hub/workspaces/9fd5e7c3/outputs/split.md
//   hub/workspaces/9fd5e7c3-1234-5678-9abc-def012345678/REPLY.md
//   workspaces/9fd5e7c3/outputs/plan.md
const WORKSPACE_REF_RE=/(?:(?:\/[^\s"'`<>()[\]，。；：！？）】]+?)?\/)?(?:hub\/)?workspaces\/([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?)\/([^\s"'`<>()[\]，。；：！？）】]+)/gi

const TRAILING_PUNCT_RE=/[.,;:!?'"`)\]}>，。；：！？）】]+$/

const BLOCKED_LEAF_RE=/^(?:\.agy-.*|\.gate-question\.json|\.sandbox-audit\.json|\.run-result\.json|\.env(?:\..+)?|config\.json)$/i

function cleanRelPath(rawRel) {
  let rel=String(rawRel || '').replace(/\\/g,'/').replace(TRAILING_PUNCT_RE,'').trim()
  rel=rel.replace(/^\/+/,'').replace(/\/+$/,'')
  return rel
}

export function extractCrossWorkspaceRefs(task) {
  const sources=[
    task?.title || '',
    task?.description || '',
    task?.acceptance_criteria || '',
    ...(Array.isArray(task?.spec?.workspace_refs) ? task.spec.workspace_refs.map(x=>String(x || '')) : [])
  ]
  const found=[]
  const seen=new Set()
  for(const src of sources) {
    if(typeof src!=='string' || !src) continue
    WORKSPACE_REF_RE.lastIndex=0
    let m
    while((m=WORKSPACE_REF_RE.exec(src))!==null) {
      const raw=m[0].replace(TRAILING_PUNCT_RE,'')
      const taskRef=m[1].toLowerCase()
      const relPath=cleanRelPath(m[2])
      if(!relPath || relPath.includes('...') || relPath.includes('*') || relPath.includes('?') || relPath.includes('<') || relPath.includes('>')) {
        continue
      }
      const key=`${taskRef}/${relPath}`
      if(seen.has(key)) continue
      seen.add(key)
      found.push({raw,task_ref:taskRef,rel_path:relPath})
    }
  }
  return found
}

function resolveSourceTaskId(hubRoot,ledger,refId) {
  const wsDir=path.join(hubRoot,'workspaces')
  const candidates=new Set()
  if(fs.existsSync(wsDir)) {
    try {
      for(const ent of fs.readdirSync(wsDir,{withFileTypes:true})) {
        if(!ent.isDirectory()) continue
        const low=ent.name.toLowerCase()
        if(low===refId || low.startsWith(refId)) candidates.add(ent.name)
      }
    } catch {}
  }
  if(candidates.size===0 && ledger?.db) {
    try {
      const rows=ledger.db.prepare('SELECT id FROM tasks WHERE lower(id)=? OR lower(id) LIKE ? LIMIT 5').all(refId,refId+'%')
      for(const r of rows) if(r?.id) candidates.add(r.id)
    } catch {}
  }
  const list=[...candidates]
  if(list.length===1) return {ok:true,id:list[0]}
  if(list.length>1) return {ok:false,reason:'ambiguous_task_id',detail:`任务短 ID "${refId}" 匹配到多个工作区（${list.slice(0,4).map(x=>x.slice(0,12)).join('、')}），请使用完整任务 ID`}
  return {ok:false,reason:'source_workspace_not_found',detail:`未找到来源任务工作区 ${refId}`}
}

function isUnsafeRefRelPath(relPath) {
  if(!relPath || relPath.includes('\0')) return true
  const segs=relPath.split('/')
  if(segs.some(s=>!s || s==='.' || s==='..')) return true
  if(segs[0]==='.git' || segs.includes('.git') || segs.includes('node_modules')) return true
  const leaf=segs[segs.length-1]
  if(BLOCKED_LEAF_RE.test(leaf)) return true
  if(isIgnoredArtifactPath(relPath)) return true
  return false
}

function copySingleRefFile({srcFile,srcRel,raw,sourceId,targetWorkspace,redactFn,remoteDocs}) {
  const st=fs.lstatSync(srcFile,{throwIfNoEntry:false})
  if(!st) return {ok:false,reason:'file_not_found',detail:`来源文件不存在：${srcRel}`}
  if(st.isSymbolicLink()) return {ok:false,reason:'symlink_blocked',detail:`拒绝物化符号链接：${srcRel}`}
  if(!st.isFile()) return {ok:false,reason:'not_a_file',detail:`目标不是普通文件：${srcRel}`}
  if(st.size>MAX_REF_FILE_BYTES) return {ok:false,reason:'file_too_large',detail:`文件体积 (${(st.size/1048576).toFixed(1)} MiB) 超过 10 MiB 物化上限：${srcRel}`}

  const realWs=fs.realpathSync(targetWorkspace)
  const inputsDir=path.join(realWs,'inputs')
  fs.mkdirSync(inputsDir,{recursive:true,mode:0o700})
  if(fs.realpathSync(inputsDir)!==inputsDir) {
    return {ok:false,reason:'inputs_symlink_blocked',detail:'当前工作区 inputs/ 目录存在非法符号链接'}
  }
  const safeSegs=srcRel.split('/').map(seg=>seg.replace(/[^\p{L}\p{N}._-]/gu,'_'))
  const localRel=path.posix.join('inputs','refs',sourceId.slice(0,8),...safeSegs)
  const destAbs=path.resolve(realWs,...localRel.split('/'))
  if(!destAbs.startsWith(inputsDir+path.sep)) {
    return {ok:false,reason:'dest_escape_blocked',detail:`目标物化路径越界：${localRel}`}
  }
  fs.mkdirSync(path.dirname(destAbs),{recursive:true,mode:0o700})

  const rawBuf=fs.readFileSync(srcFile)
  let outBuf=rawBuf
  const looksText=rawBuf.length<=MAX_TEXT_REDACT_BYTES && !rawBuf.includes(0)
  if(looksText && typeof redactFn==='function') {
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(rawBuf)
      const safeText=redactFn(text)
      outBuf=Buffer.from(safeText,'utf8')
      if(Array.isArray(remoteDocs) && outBuf.length<=MAX_REMOTE_DOC_BYTES) {
        remoteDocs.push({local_path:localRel,content:safeText})
      }
    } catch {
      outBuf=rawBuf
    }
  }
  const tmp=path.join(path.dirname(destAbs),'.'+randomUUID())
  try {
    fs.writeFileSync(tmp,outBuf,{flag:'wx',mode:0o600})
    fs.renameSync(tmp,destAbs)
  } finally {
    fs.rmSync(tmp,{force:true})
  }
  return {
    ok:true,
    entry:{
      raw,
      source_task_id:sourceId,
      source_rel:srcRel,
      local_path:localRel,
      size_bytes:outBuf.length
    }
  }
}

export function materializeCrossWorkspaceRefs({
  task,
  hubRoot,
  targetWorkspace,
  ledger=null,
  redactFn=x=>x,
  remoteDocs=null
}) {
  const refs=extractCrossWorkspaceRefs(task)
  const checkedAt=new Date().toISOString()
  if(!refs.length) {
    return {refs:[],materialized:[],warnings:[],checked_at:checkedAt}
  }
  const realRoot=fs.realpathSync(hubRoot)
  const wsRoot=path.join(realRoot,'workspaces')
  fs.mkdirSync(targetWorkspace,{recursive:true,mode:0o700})
  const materialized=[]
  const warnings=[]

  for(const ref of refs) {
    if(isUnsafeRefRelPath(ref.rel_path)) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'unsafe_path',
        detail:`引用路径不合法或属受保护内部文件：${ref.raw}`
      })
      continue
    }
    const resolved=resolveSourceTaskId(realRoot,ledger,ref.task_ref)
    if(!resolved.ok) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:resolved.reason,
        detail:resolved.detail
      })
      continue
    }
    if(resolved.id===task?.id) continue

    const srcWsDir=path.join(wsRoot,resolved.id)
    if(!fs.existsSync(srcWsDir)) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'source_workspace_not_found',
        detail:`来源任务 #${resolved.id.slice(0,8)} 的工作区目录不存在`
      })
      continue
    }
    const realSrcWs=fs.realpathSync(srcWsDir)
    if(!realSrcWs.startsWith(fs.realpathSync(wsRoot)+path.sep)) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'workspace_escape_blocked',
        detail:`来源工作区路径越界：${ref.raw}`
      })
      continue
    }

    const candidate=path.resolve(realSrcWs,ref.rel_path)
    if(!candidate.startsWith(realSrcWs+path.sep)) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'path_traversal_blocked',
        detail:`引用路径越界被拦截：${ref.raw}`
      })
      continue
    }
    const st=fs.lstatSync(candidate,{throwIfNoEntry:false})
    if(!st) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'file_not_found',
        detail:`来源任务 #${resolved.id.slice(0,8)} 工作区中不存在：${ref.rel_path}`
      })
      continue
    }
    if(st.isSymbolicLink()) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'symlink_blocked',
        detail:`拒绝物化符号链接路径：${ref.raw}`
      })
      continue
    }
    if(fs.realpathSync(candidate)!==candidate) {
      warnings.push({
        raw:ref.raw,
        task_ref:ref.task_ref,
        rel_path:ref.rel_path,
        reason:'symlink_parent_blocked',
        detail:`引用路径包含符号链接父目录：${ref.raw}`
      })
      continue
    }

    if(st.isDirectory()) {
      const entries=fs.readdirSync(candidate,{withFileTypes:true})
        .filter(e=>e.isFile() && !BLOCKED_LEAF_RE.test(e.name))
        .slice(0,MAX_DIR_FILES)
      if(!entries.length) {
        warnings.push({
          raw:ref.raw,
          task_ref:ref.task_ref,
          rel_path:ref.rel_path,
          reason:'empty_directory',
          detail:`引用目录内无可物化文件：${ref.raw}`
        })
        continue
      }
      for(const ent of entries) {
        const subRel=path.posix.join(ref.rel_path,ent.name)
        const copied=copySingleRefFile({
          srcFile:path.join(candidate,ent.name),
          srcRel:subRel,
          raw:ref.raw,
          sourceId:resolved.id,
          targetWorkspace,
          redactFn,
          remoteDocs
        })
        if(copied.ok) materialized.push(copied.entry)
        else warnings.push({raw:ref.raw,task_ref:ref.task_ref,rel_path:subRel,reason:copied.reason,detail:copied.detail})
      }
      continue
    }

    const copied=copySingleRefFile({
      srcFile:candidate,
      srcRel:ref.rel_path,
      raw:ref.raw,
      sourceId:resolved.id,
      targetWorkspace,
      redactFn,
      remoteDocs
    })
    if(copied.ok) materialized.push(copied.entry)
    else warnings.push({raw:ref.raw,task_ref:ref.task_ref,rel_path:ref.rel_path,reason:copied.reason,detail:copied.detail})
  }

  return {refs,materialized,warnings,checked_at:checkedAt}
}

export function buildCrossWorkspaceRefsBrief(result) {
  if(!result || (!result.materialized?.length && !result.warnings?.length)) return ''
  const lines=['## 跨工作区引用文档映射（Hub 已自动物化至当前工作区）']
  if(result.materialized?.length) {
    lines.push('')
    lines.push('沙箱内禁止直接访问其他任务的工作区目录；Hub 已将任务书引用的跨工作区文件复制到本任务工作区 `inputs/refs/` 下，请**直接读取右侧「本工作区可读路径」**（若当前工作目录位于 `repository/` 子目录下，则在路径前加 `../`）：')
    lines.push('')
    lines.push('| 原始引用路径 | 本工作区可读路径 | 来源任务 | 体积 |')
    lines.push('| :--- | :--- | :--- | :--- |')
    for(const item of result.materialized) {
      const kb=item.size_bytes>=1024 ? `${(item.size_bytes/1024).toFixed(1)} KB` : `${item.size_bytes} B`
      lines.push(`| \`${item.raw}\` | \`${item.local_path}\` | \`#${item.source_task_id.slice(0,8)}\` | ${kb} |`)
    }
  }
  if(result.warnings?.length) {
    lines.push('')
    lines.push('> [!WARNING]')
    lines.push(`> **跨工作区引用物化告警（共 ${result.warnings.length} 项未能物化）**：以下引用无法复制到当前工作区，沙箱内将无法读取原路径，请核对路径或向管理员确认：`)
    for(const w of result.warnings) {
      lines.push(`> - \`${w.raw}\`：${w.detail}`)
    }
  }
  return lines.join('\n')
}
