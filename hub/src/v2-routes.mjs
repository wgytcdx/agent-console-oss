import fs from 'node:fs'
import path from 'node:path'
import {fail} from './config.mjs'
import {CONTRACT_HEADER,HUB_CONTRACT_VERSION,v2ErrorResponse} from './contract-v2.mjs'
import {redact} from './dispatch.mjs'
import {hasPendingGateQuestion} from './gate-question.mjs'
import {listTaskEvaluations} from './image-eval.mjs'
import {MCP_SERVER_INFO} from './mcp-server.mjs'
import {DEFAULT_SCROLLBACK_BYTES} from './pty-client.mjs'
import {extractQuotaSampleRows} from './quota-samples.mjs'
import {getWorktreeFileDiffAsync,listWorktreeDiffFilesAsync} from './worktree.mjs'

export const V2_NOT_HANDLED=Symbol('v2_not_handled')

const VALID_TASK_STATUSES=new Set(['待拆解','已分派','执行中','待验收','已通过','已打回'])
const VALID_TASK_TYPES=new Set(['general','image','video'])
const VALID_OPS_TONES=new Set(['ok','info','warn','err'])
const VALID_CHECK_STATUSES=new Set(['pass','fail','pending'])
const VALID_AVAILABILITIES=new Set(['verified','stale','unknown','exhausted'])
const VALID_WINDOW_KINDS=new Set(['5h','7d','24h','daily','monthly','other'])
const VALID_NODE_IDS=new Set(['mac','win'])
const VALID_NODE_STATUSES=new Set(['online','degraded','offline'])
const VALID_PTY_SIGNALS=new Set(['SIGINT','SIGTERM','SIGKILL','SIGHUP','SIGWINCH','SIGTSTP','SIGCONT'])
const VALID_GATE_KINDS=new Set(['network_access','repository_access','custom'])
const STATE_SERIES_MAX_POINTS=24
const STATE_DEFAULT_MAX_TASKS=24
const STATE_MAX_BYTES=19*1024
const OUTPUT_TAIL_MAX_BYTES=65536
const REPLY_MAX_BYTES=131072
const HOUR_MS=3600*1000
const FORTY_EIGHT_HOURS_MS=48*HOUR_MS

const MIME_BY_EXT={
  '.md':'text/markdown',
  '.markdown':'text/markdown',
  '.txt':'text/plain',
  '.log':'text/plain',
  '.json':'application/json',
  '.js':'text/javascript',
  '.mjs':'text/javascript',
  '.cjs':'text/javascript',
  '.ts':'text/typescript',
  '.tsx':'text/typescript',
  '.jsx':'text/javascript',
  '.swift':'text/x-swift',
  '.go':'text/x-go',
  '.py':'text/x-python',
  '.rs':'text/x-rust',
  '.kt':'text/x-kotlin',
  '.kts':'text/x-kotlin',
  '.sh':'text/x-shellscript',
  '.html':'text/html',
  '.css':'text/css',
  '.xml':'application/xml',
  '.yaml':'text/yaml',
  '.yml':'text/yaml',
  '.csv':'text/csv',
  '.pdf':'application/pdf',
  '.zip':'application/zip',
  '.apk':'application/vnd.android.package-archive',
  '.png':'image/png',
  '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg',
  '.webp':'image/webp',
  '.gif':'image/gif',
  '.svg':'image/svg+xml',
  '.mp4':'video/mp4',
  '.webm':'video/webm',
  '.mov':'video/quicktime'
}

export function isV2Path(pathname) {
  if(typeof pathname!=='string') return false
  return (
    pathname==='/v2' ||
    pathname.startsWith('/v2/') ||
    /^\/(?:api\/)?tasks\/[^/]+\/bundle$/.test(pathname)
  )
}

export function defaultErrorCodeForStatus(status) {
  switch(status) {
    case 400: return 'bad_request'
    case 401: return 'unauthorized'
    case 403: return 'forbidden'
    case 404: return 'not_found'
    case 405: return 'method_not_allowed'
    case 409: return 'conflict'
    case 413: return 'payload_too_large'
    case 415: return 'unsupported_media_type'
    case 429: return 'rate_limited'
    case 502: return 'bad_gateway'
    case 503: return 'service_unavailable'
    default: return status>=400 && status<500 ? 'client_error' : 'internal_error'
  }
}

export function formatV2Error(err) {
  const status=Number.isInteger(err?.status) && err.status>=400 && err.status<=599 ? err.status : 500
  const isExposed=Boolean(err?.status)
  const code=isExposed
    ? (typeof err?.code==='string' && err.code.trim() ? err.code.trim() : defaultErrorCodeForStatus(status))
    : 'internal_error'
  const message=isExposed && typeof err?.message==='string' && err.message.trim()
    ? err.message.trim()
    : 'Hub 内部错误'
  const details=isExposed && err?.details && typeof err.details==='object' && !Array.isArray(err.details)
    ? err.details
    : null
  return {
    status,
    body:v2ErrorResponse(code,message,details)
  }
}

function toIsoOrNull(value) {
  if(value===null || value===undefined || value==='') return null
  if(typeof value==='number' && Number.isFinite(value)) {
    const d=new Date(value)
    return Number.isFinite(d.getTime()) ? d.toISOString() : null
  }
  if(typeof value==='string') {
    const ms=Date.parse(value)
    if(Number.isFinite(ms)) return new Date(ms).toISOString()
  }
  return null
}

function toIsoOrNow(value) {
  return toIsoOrNull(value) || new Date().toISOString()
}

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    fail('请求路径编码无效',400,'invalid_uri')
  }
}

function normalizeArch(raw) {
  const s=String(raw || '').trim().toLowerCase()
  if(s==='arm64' || s==='aarch64') return 'arm64'
  if(s==='amd64' || s==='x86_64' || s==='x64') return 'x86_64'
  return 'unknown'
}

function normalizeOpsBadge(raw,cfg,maxDetail=240) {
  if(!raw || typeof raw!=='object') return null
  const text=typeof raw.text==='string' && raw.text.trim() ? raw.text.trim() : null
  const code=typeof raw.code==='string' && raw.code.trim() ? raw.code.trim() : null
  const tone=VALID_OPS_TONES.has(raw.tone) ? raw.tone : 'info'
  if(!text || !code) return null
  const rawDetail=typeof raw.detail==='string' ? raw.detail : ''
  const detail=redact(rawDetail,cfg).slice(0,maxDetail)
  return {text,tone,code,detail}
}

function clampNonNegInt(val,fallback=0) {
  const n=Number(val)
  if(!Number.isFinite(n)) return fallback
  return Math.max(0,Math.trunc(n))
}

function clampNonNegNumOrNull(val) {
  if(val===null || val===undefined) return null
  const n=Number(val)
  if(!Number.isFinite(n)) return null
  return Math.max(0,n)
}

function clampNonNegIntOrNull(val) {
  if(val===null || val===undefined) return null
  const n=Number(val)
  if(!Number.isFinite(n)) return null
  return Math.max(0,Math.round(n))
}

function clampPctOrNull(val) {
  if(typeof val!=='number' || !Number.isFinite(val)) return null
  return Math.round(Math.max(0,Math.min(100,val))*100)/100
}

function safeText(raw,cfg,redactText=false,maxLen=null) {
  const str=typeof raw==='string' ? raw : ''
  const out=redactText ? redact(str,cfg) : str
  return maxLen && out.length>maxLen ? out.slice(0,maxLen) : out
}

function safeNullableText(raw,cfg,redactText=false,maxLen=null) {
  if(raw===null || raw===undefined) return null
  const str=String(raw)
  const out=redactText ? redact(str,cfg) : str
  return maxLen && out.length>maxLen ? out.slice(0,maxLen) : out
}

export function buildTaskSummary(view,rawTask=null,{cfg={},redactText=true}={}) {
  const src=view || rawTask
  const task=rawTask || view
  const status=VALID_TASK_STATUSES.has(src.status) ? src.status : '待拆解'
  const taskType=VALID_TASK_TYPES.has(src.task_type) ? src.task_type : 'general'
  const taskScope=src.task_scope==='system' ? 'system' : 'mine'
  const execNode=src.execution_node==='win' ? 'win' : 'mac'
  const title=safeText(src.title || '未命名任务',cfg,redactText,200).trim() || '未命名任务'
  const artifacts=Array.isArray(src.artifacts) ? src.artifacts : []
  const changedFiles=clampNonNegInt(
    src.diff_summary?.changed_files ??
    src.spec?.last_landed?.changed_files?.length ??
    0
  )
  const heartbeatAt=toIsoOrNull(src.heartbeat_at || src.spec?.last_heartbeat_at || null)
  return {
    id:String(src.id),
    parent_id:src.parent_id ? String(src.parent_id) : null,
    title,
    status,
    task_type:taskType,
    task_scope:taskScope,
    assignee:src.assignee ? String(src.assignee) : null,
    lead:src.lead ? String(src.lead) : null,
    execution_node:execNode,
    repository:src.repository ? String(src.repository) : null,
    worktree_path:src.worktree_path ? String(src.worktree_path) : null,
    run_id:src.run_id ? String(src.run_id) : null,
    run_state:src.run_state ? String(src.run_state) : null,
    waiting_on:src.waiting_on ? String(src.waiting_on) : null,
    blocker_detail:safeNullableText(src.blocker_detail ?? null,cfg,redactText,180),
    paused_at:toIsoOrNull(src.paused_at),
    active_model:src.active_model ? String(src.active_model) : null,
    status_version:clampNonNegInt(src.status_version,0),
    has_pending_question:Boolean(hasPendingGateQuestion(task)),
    artifact_count:artifacts.length,
    changed_files:changedFiles,
    ops_badge:normalizeOpsBadge(src.ops_badge,cfg,180),
    heartbeat_at:heartbeatAt,
    created_at:toIsoOrNow(src.created_at),
    updated_at:toIsoOrNow(src.updated_at)
  }
}

function buildGateQuestion(task,cfg,redactText) {
  if(!hasPendingGateQuestion(task)) return null
  const pq=task.spec.pending_question
  const rawKind=typeof pq.kind==='string' ? pq.kind.trim() : ''
  const kind=VALID_GATE_KINDS.has(rawKind)
    ? rawKind
    : (pq.requested_repository ? 'repository_access' : 'network_access')
  const question=safeText(pq.question || '需要管理员确认门禁',cfg,redactText,500).trim() || '需要管理员确认门禁'
  return {
    id:typeof pq.id==='string' && pq.id.trim() ? pq.id.trim() : `gate-${String(task.id).slice(0,8)}`,
    kind,
    question,
    reason:safeNullableText(pq.reason ?? null,cfg,redactText,500),
    requested_repository:pq.requested_repository ? String(pq.requested_repository) : null,
    created_at:toIsoOrNow(pq.asked_at || pq.created_at || task.updated_at)
  }
}

function buildTaskDetail(view,task,{cfg={},policy={},diffFiles=null,manifestRaw=null,evaluations=[],redactText=false}={}) {
  const status=VALID_TASK_STATUSES.has(view.status) ? view.status : '待拆解'
  const taskType=VALID_TASK_TYPES.has(view.task_type) ? view.task_type : 'general'
  const taskScope=view.task_scope==='system' ? 'system' : 'mine'
  const execNode=view.execution_node==='win' ? 'win' : 'mac'
  const title=safeText(view.title || '未命名任务',cfg,redactText).trim() || '未命名任务'
  const description=safeText(view.description || '',cfg,redactText)
  const acceptanceCriteria=view.acceptance_criteria!==undefined && view.acceptance_criteria!==null
    ? safeText(String(view.acceptance_criteria),cfg,redactText)
    : null
  const artifacts=(Array.isArray(view.artifacts) ? view.artifacts : [])
    .filter(a=>typeof a==='string' && a.length>0)
  const branch=view.worktree_path
    ? `agent-task/${view.id}`
    : (view.spec?.last_landed?.branch || null)
  const baseHead=diffFiles?.base_head || view.spec?.workspace_baseline?.base_head || view.spec?.base_head || null
  const autoRelease=view.spec?.auto_release!==undefined
    ? Boolean(view.spec.auto_release)
    : (policy?.autoReleaseOnApprove!==false)

  const evalByArt=new Map()
  for(const ev of (Array.isArray(evaluations) ? evaluations : [])) {
    if(ev?.artifact && typeof ev.score==='number' && Number.isFinite(ev.score)) {
      evalByArt.set(ev.artifact,Math.max(0,Math.min(100,ev.score)))
    }
  }
  const mediaPreviews=[]
  for(const entry of (Array.isArray(manifestRaw?.entries) ? manifestRaw.entries : [])) {
    if(!entry?.is_image && !entry?.is_video) continue
    const name=String(entry.artifact || entry.path || '').trim()
    if(!name) continue
    const kind=entry.is_video ? 'video' : (entry.is_svg ? 'svg' : 'image')
    const ext=path.extname(name).toLowerCase()
    const mimeType=entry.image_mime || entry.mime || MIME_BY_EXT[ext] || (kind==='video' ? 'video/mp4' : 'image/png')
    const encodedId=encodeURIComponent(view.id)
    const encodedName=encodeURIComponent(name)
    mediaPreviews.push({
      name,
      kind,
      mime_type:mimeType,
      size_bytes:clampNonNegInt(entry.size_bytes,0),
      score:evalByArt.has(name) ? evalByArt.get(name) : null,
      thumb_url:entry.is_image ? `/tasks/${encodedId}/raw?name=${encodedName}&thumb=1` : null,
      raw_url:`/tasks/${encodedId}/raw?name=${encodedName}`
    })
  }

  return {
    id:String(view.id),
    parent_id:view.parent_id ? String(view.parent_id) : null,
    title,
    description,
    acceptance_criteria:acceptanceCriteria,
    status,
    task_type:taskType,
    task_scope:taskScope,
    assignee:view.assignee ? String(view.assignee) : null,
    lead:view.lead ? String(view.lead) : null,
    execution_node:execNode,
    repository:view.repository ? String(view.repository) : null,
    worktree_path:view.worktree_path ? String(view.worktree_path) : null,
    branch:branch ? String(branch) : null,
    base_head:baseHead ? String(baseHead) : null,
    run_id:view.run_id ? String(view.run_id) : null,
    run_state:view.run_state ? String(view.run_state) : null,
    waiting_on:view.waiting_on ? String(view.waiting_on) : null,
    blocker_detail:safeNullableText(view.blocker_detail ?? null,cfg,redactText),
    paused_at:toIsoOrNull(view.paused_at),
    active_provider:view.active_provider ? String(view.active_provider) : null,
    active_model:view.active_model ? String(view.active_model) : null,
    execution_model:view.execution_model ? String(view.execution_model) : null,
    manual_model:view.manual_model ? String(view.manual_model) : null,
    model_source:view.model_source ? String(view.model_source) : null,
    status_version:clampNonNegInt(view.status_version,0),
    reject_count:clampNonNegInt(view.reject_count,0),
    auto_approve:Boolean(view.auto_approve),
    auto_release:autoRelease,
    duration_seconds:clampNonNegNumOrNull(view.duration_seconds),
    tokens_known:clampNonNegIntOrNull(view.tokens_known),
    actual_cost_usd:clampNonNegNumOrNull(view.actual_cost_usd),
    artifacts,
    alice_note:safeNullableText(view.spec?.alice_note ?? null,cfg,redactText),
    pending_question:buildGateQuestion(task,cfg,redactText),
    media_previews:mediaPreviews,
    ops_badge:normalizeOpsBadge(view.ops_badge,cfg,300),
    heartbeat_at:toIsoOrNull(view.heartbeat_at || view.spec?.last_heartbeat_at || null),
    created_at:toIsoOrNow(view.created_at),
    updated_at:toIsoOrNow(view.updated_at)
  }
}

function formatTaskChecks(rawChecks,cfg,redactText) {
  if(!Array.isArray(rawChecks)) return []
  return rawChecks
    .filter(c=>c && typeof c.name==='string' && c.name.trim())
    .map(c=>({
      name:c.name.trim(),
      status:VALID_CHECK_STATUSES.has(c.status) ? c.status : 'pending',
      detail:safeText(c.detail ?? '',cfg,redactText)
    }))
}

function formatCollaborationView(rawCollab,cfg,redactText) {
  if(!rawCollab || typeof rawCollab!=='object') return null
  const jobs=(Array.isArray(rawCollab.jobs) ? rawCollab.jobs : []).map(j=>{
    let verdict=null
    if(j?.verdict && typeof j.verdict==='object') {
      verdict={
        blockers:(Array.isArray(j.verdict.blockers) ? j.verdict.blockers : []).map(b=>safeText(String(b),cfg,redactText)),
        suggestions:(Array.isArray(j.verdict.suggestions) ? j.verdict.suggestions : []).map(s=>safeText(String(s),cfg,redactText))
      }
    }
    return {
      id:String(j.id),
      kind:String(j.kind || 'job'),
      label:String(j.label || j.kind || 'job'),
      assignee:j.assignee ? String(j.assignee) : null,
      round:Math.max(1,clampNonNegInt(j.round,1)),
      status:String(j.status || '已分派'),
      updated_at:toIsoOrNow(j.updated_at),
      duration_seconds:clampNonNegNumOrNull(j.duration_seconds),
      tokens_known:clampNonNegIntOrNull(j.tokens_known),
      verdict
    }
  })
  return {
    blind:Boolean(rawCollab.blind),
    review:Boolean(rawCollab.review),
    sides:(Array.isArray(rawCollab.sides) ? rawCollab.sides : []).map(String),
    managed_job:Boolean(rawCollab.managed_job),
    state:rawCollab.state ? String(rawCollab.state) : null,
    resolution:safeNullableText(rawCollab.resolution ?? null,cfg,redactText),
    next_guide:safeNullableText(rawCollab.next_guide ?? null,cfg,redactText),
    jobs
  }
}

function inferManifestEntryKind(entry,name) {
  if(entry?.is_package) return 'package'
  if(entry?.is_video) return 'video'
  if(entry?.is_svg) return 'svg'
  if(entry?.is_image) return 'image'
  const ext=path.extname(name).toLowerCase()
  if(ext==='.md' || ext==='.markdown') return 'markdown'
  if(ext==='.json') return 'json'
  if(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.swift','.go','.py','.rs','.kt','.kts','.sh','.css','.html'].includes(ext)) {
    return 'code'
  }
  return 'file'
}

function formatTaskManifest(taskId,rawManifest) {
  if(!rawManifest || typeof rawManifest!=='object') return null
  const encodedId=encodeURIComponent(taskId)
  const rawPackages=Array.isArray(rawManifest.packages) ? rawManifest.packages : []
  const rawEntries=Array.isArray(rawManifest.entries) ? rawManifest.entries : []

  const packages=rawPackages
    .filter(p=>p && typeof p.name==='string' && p.name.trim())
    .map(p=>({
      name:p.name.trim(),
      kind:String(p.kind || 'archive'),
      badge:String(p.badge || p.kind || '安装包'),
      platform:String(p.platform || '通用'),
      size_bytes:clampNonNegIntOrNull(p.size_bytes),
      download_url:`/tasks/${encodedId}/download?name=${encodeURIComponent(p.name.trim())}`
    }))

  const entries=rawEntries
    .filter(e=>e && typeof (e.artifact || e.path)==='string' && (e.artifact || e.path).trim())
    .map(e=>{
      const name=String(e.artifact || e.path).trim()
      const ext=path.extname(name).toLowerCase()
      return {
        name,
        kind:inferManifestEntryKind(e,name),
        size_bytes:clampNonNegIntOrNull(e.size_bytes),
        mime_type:e.image_mime || e.mime || MIME_BY_EXT[ext] || null,
        modified_at:toIsoOrNull(e.mtime_ms ?? e.modified_at ?? null)
      }
    })

  return {
    summary:{
      total_entries:entries.length,
      package_count:packages.length,
      default_expanded:rawManifest.summary?.default_expanded!==undefined
        ? Boolean(rawManifest.summary.default_expanded)
        : entries.length<=20
    },
    packages,
    entries
  }
}

async function readTextFileBoundedAsync(filePath,{tail=false,maxBytes=OUTPUT_TAIL_MAX_BYTES,optional=true}={}) {
  let fh=null
  try {
    const st=await fs.promises.lstat(filePath)
    if(!st.isFile() || st.isSymbolicLink() || st.nlink!==1) return optional ? null : ''
    fh=await fs.promises.open(filePath,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    const fst=await fh.stat()
    if(!fst.isFile() || fst.nlink!==1) return optional ? null : ''
    const len=Math.min(fst.size,maxBytes)
    if(len<=0) return ''
    const buf=Buffer.allocUnsafe(len)
    const offset=tail ? Math.max(0,fst.size-len) : 0
    let readTotal=0
    while(readTotal<len) {
      const {bytesRead}=await fh.read(buf,readTotal,len-readTotal,offset+readTotal)
      if(bytesRead<=0) break
      readTotal+=bytesRead
    }
    const slice=readTotal===len ? buf : buf.subarray(0,readTotal)
    if(slice.includes(0)) return ''
    return new TextDecoder('utf-8',{fatal:false}).decode(slice).replace(/^\uFFFD+|\uFFFD+$/g,'')
  } catch {
    return optional ? null : ''
  } finally {
    if(fh) {
      try {await fh.close()} catch {}
    }
  }
}

async function readTaskOutputsAsync(hubRoot,taskId,cfg) {
  let baseRoot=hubRoot
  try {baseRoot=await fs.promises.realpath(hubRoot)} catch {}
  const wsDir=path.join(baseRoot,'workspaces',taskId)
  const [progressRaw,logRaw,replyRaw]=await Promise.all([
    readTextFileBoundedAsync(path.join(wsDir,'PROGRESS.md'),{tail:true,maxBytes:OUTPUT_TAIL_MAX_BYTES,optional:false}),
    readTextFileBoundedAsync(path.join(baseRoot,'logs',`${taskId}.log`),{tail:true,maxBytes:OUTPUT_TAIL_MAX_BYTES,optional:false}),
    readTextFileBoundedAsync(path.join(wsDir,'REPLY.md'),{tail:false,maxBytes:REPLY_MAX_BYTES,optional:true})
  ])
  return {
    progress:redact(progressRaw || '',cfg),
    log:redact(logRaw || '',cfg),
    reply:replyRaw!==null ? redact(replyRaw,cfg) : null
  }
}

function classifyWindowKindForState(win) {
  const explicit=typeof win?.window_kind==='string' ? win.window_kind.trim().toLowerCase() : ''
  if(explicit && VALID_WINDOW_KINDS.has(explicit)) return explicit
  const dur=typeof win?.duration_seconds==='number' && Number.isFinite(win.duration_seconds) ? win.duration_seconds : null
  if(dur!==null) {
    if(dur>=4*3600 && dur<=6*3600) return '5h'
    if(dur>=6*86400 && dur<=8*86400) return '7d'
    if(dur>=20*3600 && dur<=28*3600) return '24h'
    if(dur>=27*86400 && dur<=32*86400) return 'monthly'
  }
  const name=String(win?.name || '').trim()
  if(/(?:^|[\s·_-])5\s*(?:hours?|hrs?|h)\b/i.test(name) || /5\s*小时/.test(name)) return '5h'
  if(/(?:^|[\s·_-])(?:7\s*(?:days?|d)|1\s*(?:weeks?|w)|weekly)\b/i.test(name) || /7\s*天|周池|每周/.test(name)) return '7d'
  if(/\b24\s*(?:hours?|hrs?|h)\b/i.test(name)) return '24h'
  if(/\bdaily\b|日池|每日/i.test(name)) return 'daily'
  if(/\b(?:30\s*(?:days?|d)|monthly)\b|月池|每月/i.test(name)) return 'monthly'
  return 'other'
}

function subPoolSuffix(provider,windowName) {
  const name=String(windowName || '').trim()
  if(!name) return ''
  if(provider==='antigravity' || /^Gemini\s*·/i.test(name) || /^Claude\b/i.test(name)) {
    if(/^Gemini\s*·/i.test(name)) return 'gemini'
    if(/^Claude\b/i.test(name)) return 'claude'
  }
  return ''
}

function extractRemainingPct(win) {
  if(!win || typeof win!=='object') return null
  if(typeof win.remaining_pct==='number' && Number.isFinite(win.remaining_pct)) {
    return clampPctOrNull(win.remaining_pct)
  }
  if(typeof win.used==='number' && Number.isFinite(win.used) && win.used>=0 && win.used<=100) {
    return clampPctOrNull(100-win.used)
  }
  return null
}

function downsampleSeriesPoints(points,maxPoints=16) {
  if(!Array.isArray(points) || points.length===0) return []
  const compact=p=>({
    sampled_at:toIsoOrNow(p.sampled_at),
    sampled_ms:clampNonNegInt(p.sampled_ms,0),
    remaining_pct:clampPctOrNull(p.remaining_pct)
  })
  if(points.length<=maxPoints) return points.map(compact)
  const out=[]
  const step=(points.length-1)/(maxPoints-1)
  let lastIdx=-1
  for(let i=0;i<maxPoints;i++) {
    const idx=i===maxPoints-1 ? points.length-1 : Math.round(i*step)
    if(idx!==lastIdx) {
      out.push(compact(points[idx]))
      lastIdx=idx
    }
  }
  return out
}

export function buildQuotaSummary({snapshot=null,quotaSamples=null,days=7,nowMs=Date.now()}={}) {
  const sampleRes=quotaSamples?.querySamples
    ? quotaSamples.querySamples({days,nowMs})
    : {days,samples:[],series:[],slopes:[],expiring_48h:[]}

  const slopeByKey=new Map()
  for(const sl of (sampleRes.slopes || [])) {
    slopeByKey.set(`${sl.provider}\0${sl.account_key}\0${sl.window_kind}`,sl)
  }

  const rows=Array.isArray(snapshot?.rows) ? snapshot.rows : []
  const windows=[]
  const seenWin=new Set()

  for(const row of rows) {
    if(!row || typeof row!=='object') continue
    const provider=typeof row.provider==='string' && row.provider.trim() ? row.provider.trim() : ''
    if(!provider) continue
    const baseAccountKey=[row.account_key,row.account_id,row.account,row.user]
      .find(v=>typeof v==='string' && v.trim())?.trim() || 'default'
    const rawAvail=typeof row.availability==='string' ? row.availability.trim().toLowerCase() : 'unknown'
    const baseAvail=VALID_AVAILABILITIES.has(rawAvail) ? rawAvail : 'unknown'
    const healthy=Boolean(row.healthy)

    for(const win of (Array.isArray(row.windows) ? row.windows : [])) {
      if(!win || typeof win!=='object' || win.pool==='reference') continue
      const windowKind=classifyWindowKindForState(win)
      const windowName=(typeof win.name==='string' && win.name.trim()) ? win.name.trim() : windowKind
      const suffix=subPoolSuffix(provider,windowName)
      const accountKey=suffix ? `${baseAccountKey}:${suffix}` : baseAccountKey
      const remainingPct=extractRemainingPct(win)
      const dedupeKey=`${provider}\0${accountKey}\0${windowKind}\0${windowName}`
      if(seenWin.has(dedupeKey)) continue
      seenWin.add(dedupeKey)

      const slope=slopeByKey.get(`${provider}\0${accountKey}\0${windowKind}`) || null
      const availability=remainingPct===0 ? 'exhausted' : baseAvail
      windows.push({
        provider,
        account_key:accountKey,
        window_kind:windowKind,
        window_name:windowName,
        remaining_pct:remainingPct,
        resets_at_utc:toIsoOrNull(win.resets_at_utc || win.resetsAt || null),
        availability,
        healthy,
        pct_per_hour:typeof slope?.pct_per_hour==='number' && Number.isFinite(slope.pct_per_hour) ? slope.pct_per_hour : null,
        estimated_hours_to_20pct:clampNonNegNumOrNull(slope?.estimated_hours_to_20pct ?? null)
      })
    }
  }

  // Merge live expiring_48h batches with sampled expiring_48h entries
  const expiringMap=new Map()
  const addExpiring=item=>{
    if(!item || typeof item!=='object') return
    const provider=typeof item.provider==='string' && item.provider.trim() ? item.provider.trim() : ''
    const expIso=toIsoOrNull(item.expires_at_utc)
    if(!provider || !expIso) return
    const expMs=Date.parse(expIso)
    if(!Number.isFinite(expMs) || expMs<=nowMs || expMs-nowMs>FORTY_EIGHT_HOURS_MS) return
    const accountKey=typeof item.account_key==='string' && item.account_key.trim() ? item.account_key.trim() : 'default'
    const batchName=typeof item.batch_name==='string' && item.batch_name.trim() ? item.batch_name.trim() : provider
    const hoursRemaining=Math.max(0,Math.round(((expMs-nowMs)/HOUR_MS)*100)/100)
    const key=`${provider}\0${accountKey}\0${batchName}\0${expIso}`
    if(expiringMap.has(key)) return
    expiringMap.set(key,{
      provider,
      account_key:accountKey,
      batch_name:batchName,
      window_kind:typeof item.window_kind==='string' && item.window_kind.trim() ? item.window_kind.trim() : null,
      remaining_pct:clampPctOrNull(item.remaining_pct),
      expires_at_utc:expIso,
      hours_remaining:hoursRemaining,
      recommended_action:typeof item.recommended_action==='string' && item.recommended_action.trim()
        ? item.recommended_action.trim()
        : (hoursRemaining<=24 ? 'urgent_consume' : 'prioritize_consume')
    })
  }

  // Extract live expiring batches directly from snapshot
  if(snapshot) {
    const liveExtracted=extractQuotaSampleRows(snapshot,nowMs)
    for(const rec of liveExtracted) {
      if(!rec.expiring_48h) continue
      let meta=null
      try {meta=rec.meta_json ? JSON.parse(rec.meta_json) : null} catch {}
      const batches=Array.isArray(meta?.expiring_batches_48h) ? meta.expiring_batches_48h : []
      if(batches.length) {
        for(const b of batches) {
          addExpiring({
            provider:rec.provider,
            account_key:rec.account_key,
            batch_name:b.batch_name || b.name || rec.provider,
            window_kind:rec.window_kind,
            remaining_pct:rec.remaining_pct,
            expires_at_utc:b.expires_at_utc
          })
        }
      } else if(rec.resets_at_utc) {
        addExpiring({
          provider:rec.provider,
          account_key:rec.account_key,
          batch_name:rec.provider,
          window_kind:rec.window_kind,
          remaining_pct:rec.remaining_pct,
          expires_at_utc:rec.resets_at_utc
        })
      }
    }
  }
  for(const item of (sampleRes.expiring_48h || [])) addExpiring(item)

  const expiring48h=[...expiringMap.values()].sort((a,b)=>
    a.hours_remaining-b.hours_remaining ||
    a.provider.localeCompare(b.provider) ||
    a.account_key.localeCompare(b.account_key)
  )

  // Compute tightest window & discrete pulse status level
  let tightest=null
  for(const w of windows) {
    if(typeof w.remaining_pct!=='number') continue
    if(!tightest || w.remaining_pct<tightest.remaining_pct) {
      tightest=w
    }
  }
  const tightestPct=tightest ? tightest.remaining_pct : null
  const statusLevel=tightestPct===null
    ? 'unknown'
    : (tightestPct<=20 ? 'critical' : (tightestPct<=45 ? 'warn' : 'healthy'))

  const rawSeries=Array.isArray(sampleRes.series) ? sampleRes.series : []
  const maxPtsPerSeries=Math.max(4,Math.min(STATE_SERIES_MAX_POINTS,Math.floor(120/Math.max(1,rawSeries.length))))
  const previewSeries=rawSeries.map(s=>({
    provider:String(s.provider),
    account_key:String(s.account_key),
    window_kind:VALID_WINDOW_KINDS.has(s.window_kind) ? s.window_kind : 'other',
    points:downsampleSeriesPoints(s.points,maxPtsPerSeries)
  }))

  const previewSlopes=(sampleRes.slopes || []).map(sl=>({
    provider:String(sl.provider),
    account_key:String(sl.account_key),
    window_kind:VALID_WINDOW_KINDS.has(sl.window_kind) ? sl.window_kind : 'other',
    current_pct:clampPctOrNull(sl.current_pct),
    pct_per_hour:typeof sl.pct_per_hour==='number' && Number.isFinite(sl.pct_per_hour) ? sl.pct_per_hour : null,
    estimated_hours_to_20pct:clampNonNegNumOrNull(sl.estimated_hours_to_20pct),
    sample_count:clampNonNegInt(sl.sample_count,0),
    reset_detected:Boolean(sl.reset_detected)
  }))

  return {
    collected_at:toIsoOrNull(snapshot?.collected_at || snapshot?.provider_read_at || null),
    tightest_remaining_pct:tightestPct,
    tightest_provider:tightest ? tightest.provider : null,
    tightest_window:tightest ? tightest.window_kind : null,
    status_level:statusLevel,
    windows,
    expiring_48h:expiring48h,
    quota_samples:{
      days:Math.max(1,Math.min(90,Math.trunc(Number(sampleRes.days) || days))),
      series:previewSeries,
      slopes:previewSlopes
    }
  }
}

function statePayloadBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload),'utf8')
}

function sortByUrgencyPct(items,pctOf) {
  return [...items].sort((a,b)=>{
    const pa=typeof pctOf(a)==='number' && Number.isFinite(pctOf(a)) ? pctOf(a) : 101
    const pb=typeof pctOf(b)==='number' && Number.isFinite(pctOf(b)) ? pctOf(b) : 101
    if(pa!==pb) return pa-pb
    const ka=`${a.provider || ''}\0${a.account_key || ''}\0${a.window_kind || ''}`
    const kb=`${b.provider || ''}\0${b.account_key || ''}\0${b.window_kind || ''}`
    return ka.localeCompare(kb)
  })
}

/**
 * Progressively compacts a GET /v2/state payload so first-screen snapshots remain strictly under
 * the 20 KB contract even on hosts with dozens of live Magpie quota windows and sampled series.
 * Urgent/tightest windows, expiring_48h, and active tasks are preserved with highest priority.
 */
export function compactV2StatePayload(state,{maxBytes=STATE_MAX_BYTES,includeAll=false}={}) {
  if(!state || typeof state!=='object' || includeAll) return state
  if(statePayloadBytes(state)<=maxBytes) return state

  const out={
    ...state,
    tasks:Array.isArray(state.tasks) ? [...state.tasks] : [],
    quotas:state.quotas ? {
      ...state.quotas,
      windows:Array.isArray(state.quotas.windows) ? [...state.quotas.windows] : [],
      expiring_48h:Array.isArray(state.quotas.expiring_48h) ? [...state.quotas.expiring_48h] : [],
      quota_samples:state.quotas.quota_samples ? {
        ...state.quotas.quota_samples,
        series:Array.isArray(state.quotas.quota_samples.series) ? [...state.quotas.quota_samples.series] : [],
        slopes:Array.isArray(state.quotas.quota_samples.slopes) ? [...state.quotas.quota_samples.slopes] : []
      } : {days:7,series:[],slopes:[]}
    } : state.quotas
  }

  const qs=out.quotas?.quota_samples
  const trimSeriesAndSlopes=(maxSeries,maxPoints)=>{
    if(!qs) return
    const rankedSlopes=sortByUrgencyPct(qs.slopes,s=>s.current_pct)
    const slopeRank=new Map(rankedSlopes.map((s,idx)=>[`${s.provider}\0${s.account_key}\0${s.window_kind}`,idx]))
    const rankedSeries=[...qs.series].sort((a,b)=>{
      const ra=slopeRank.get(`${a.provider}\0${a.account_key}\0${a.window_kind}`) ?? 999999
      const rb=slopeRank.get(`${b.provider}\0${b.account_key}\0${b.window_kind}`) ?? 999999
      return ra-rb
    })
    qs.series=rankedSeries.slice(0,maxSeries).map(s=>({
      ...s,
      points:downsampleSeriesPoints(s.points,maxPoints)
    }))
    const keptKeys=new Set(qs.series.map(s=>`${s.provider}\0${s.account_key}\0${s.window_kind}`))
    qs.slopes=rankedSlopes.filter(s=>keptKeys.has(`${s.provider}\0${s.account_key}\0${s.window_kind}`)).slice(0,maxSeries)
  }

  // Stage 1: compact quota_samples preview (full history lives on GET /v2/quotas/samples)
  trimSeriesAndSlopes(8,2)
  if(statePayloadBytes(out)<=maxBytes) return out

  // Stage 2: tighter quota_samples preview (keep at least top 4 tightest series)
  trimSeriesAndSlopes(4,2)
  if(statePayloadBytes(out)<=maxBytes) return out

  // Stage 3: prioritize tightest & unhealthy/warn quota windows (full snapshot lives on /quotas)
  if(out.quotas && out.quotas.windows.length>12) {
    out.quotas.windows=sortByUrgencyPct(out.quotas.windows,w=>w.remaining_pct).slice(0,12)
  }
  if(statePayloadBytes(out)<=maxBytes) return out

  // Stage 4: drop terminal tasks first, then reduce preview further if needed
  out.tasks=out.tasks.filter(t=>!['已通过','已打回'].includes(t.status))
  if(statePayloadBytes(out)<=maxBytes) return out

  trimSeriesAndSlopes(2,2)
  if(out.quotas && out.quotas.windows.length>8) {
    out.quotas.windows=sortByUrgencyPct(out.quotas.windows,w=>w.remaining_pct).slice(0,8)
  }
  while(out.tasks.length>6 && statePayloadBytes(out)>maxBytes) {
    out.tasks.pop()
  }
  return out
}

function formatNodes(rawNodes,tasks=[]) {
  const activeByNode=new Map()
  for(const t of tasks) {
    if(t.status==='执行中') {
      const nid=t.execution_node==='win' ? 'win' : 'mac'
      activeByNode.set(nid,(activeByNode.get(nid) || 0)+1)
    }
  }
  const out=[]
  for(const n of (Array.isArray(rawNodes) ? rawNodes : [])) {
    if(!n || !VALID_NODE_IDS.has(n.id)) continue
    const status=VALID_NODE_STATUSES.has(n.status) ? n.status : (n.online ? 'online' : 'offline')
    out.push({
      id:n.id,
      name:typeof n.name==='string' && n.name.trim() ? n.name.trim() : n.id,
      hostname:typeof n.hostname==='string' && n.hostname.trim() ? n.hostname.trim() : null,
      platform:typeof n.platform==='string' && n.platform.trim() ? n.platform.trim() : (n.id==='mac' ? 'darwin' : 'win32'),
      is_local:Boolean(n.is_local),
      status,
      online:Boolean(n.online),
      tailscale_online:Boolean(n.tailscale_online),
      worker_online:Boolean(n.worker_online),
      magpie_ok:Boolean(n.magpie_ok),
      heartbeat_fresh:Boolean(n.heartbeat_fresh),
      heartbeat_age_seconds:clampNonNegNumOrNull(n.heartbeat_age_seconds),
      last_heartbeat_at:toIsoOrNull(n.last_heartbeat_at),
      version:typeof n.version==='string' ? n.version : '',
      active_task_count:activeByNode.get(n.id) || 0
    })
  }
  return out
}

function formatPtyDaemonStatus(rawStatus,sessions=[]) {
  const activeCount=typeof rawStatus?.active_sessions==='number' && Number.isFinite(rawStatus.active_sessions)
    ? Math.max(0,Math.trunc(rawStatus.active_sessions))
    : sessions.filter(s=>s.state==='running').length
  const scrollback=Number.isFinite(Number(rawStatus?.scrollback_bytes)) && Number(rawStatus.scrollback_bytes)>=4096
    ? Math.trunc(Number(rawStatus.scrollback_bytes))
    : DEFAULT_SCROLLBACK_BYTES
  const pidNum=rawStatus?.pid!==null && rawStatus?.pid!==undefined ? Math.trunc(Number(rawStatus.pid)) : null
  return {
    connected:Boolean(rawStatus?.connected),
    arch:normalizeArch(rawStatus?.arch),
    scrollback_bytes:scrollback,
    active_sessions:activeCount,
    pid:pidNum && pidNum>=1 ? pidNum : null,
    socket_path:typeof rawStatus?.socket_path==='string' && rawStatus.socket_path ? rawStatus.socket_path : null,
    error:typeof rawStatus?.error==='string' && rawStatus.error ? rawStatus.error : null
  }
}

function overlayLiveDaemonSessions(sessions,daemonSessions) {
  if(!Array.isArray(daemonSessions) || daemonSessions.length===0) return sessions
  const byId=new Map()
  for(const d of daemonSessions) {
    const sid=String(d?.id || d?.session_id || '').trim()
    if(sid) byId.set(sid,d)
  }
  return sessions.map(s=>{
    const d=byId.get(s.id)
    if(!d) return s
    const dExited=Boolean(d.exited)
    const dPid=d.pid!==null && d.pid!==undefined && Number(d.pid)>=1 ? Math.trunc(Number(d.pid)) : (s.pid && s.pid>=1 ? s.pid : null)
    const dCursor=Number.isFinite(Number(d.cursor)) && Number(d.cursor)>=0 ? Math.trunc(Number(d.cursor)) : s.cursor
    const dCols=Number.isInteger(Number(d.cols)) && Number(d.cols)>=1 && Number(d.cols)<=1000 ? Number(d.cols) : s.cols
    const dRows=Number.isInteger(Number(d.rows)) && Number(d.rows)>=1 && Number(d.rows)<=500 ? Number(d.rows) : s.rows
    const dScrollback=Number.isInteger(Number(d.scrollback_bytes)) && Number(d.scrollback_bytes)>=4096
      ? Number(d.scrollback_bytes)
      : s.scrollback_bytes
    const rawSem=String(d.semantic_state || '').trim().toLowerCase()
    const sem=dExited
      ? 'exited'
      : (rawSem==='idle_waiting' || rawSem==='waiting' ? 'waiting_input'
        : (['running','waiting_input','idle','error','pending_review','exited'].includes(rawSem) ? rawSem : s.semantic_state))
    const preserveTerminal=s.state==='landed_local' || s.state==='pushed' || s.state==='closed'
    const nextState=preserveTerminal ? s.state : (dExited ? 'exited' : 'running')
    const exitCode=d.exit_code!==undefined ? (d.exit_code===null ? null : Math.trunc(Number(d.exit_code))) : s.exit_code
    return {
      ...s,
      state:nextState,
      semantic_state:sem,
      pid:dExited ? null : dPid,
      cols:dCols,
      rows:dRows,
      cursor:dCursor,
      scrollback_bytes:dScrollback,
      exit_code:exitCode
    }
  })
}

function wrapPtyError(err) {
  if(err?.status) throw err
  const code=String(err?.code || '')
  const msg=String(err?.message || '')
  if(code==='session_not_found' || /session not found/i.test(msg)) {
    fail('找不到指定的 PTY 会话',404,'session_not_found')
  }
  if(code==='ENOENT' || code==='ECONNREFUSED' || code==='EPIPE' || /pty-daemon|pty-client/i.test(msg)) {
    fail(`pty-daemon 当前不可达：${msg || code}`,503,'pty_daemon_unavailable')
  }
  throw err
}

function parseOptionalNonNegInt(raw,name,code) {
  if(raw===null || raw===undefined || raw==='') return undefined
  const n=Number(raw)
  if(!Number.isInteger(n) || n<0) {
    fail(`${name} 必须为非负整数`,400,code)
  }
  return n
}

export function createV2Router({
  ledger,
  dispatcher,
  collaboration,
  quotaSamples,
  ptyClient,
  ptySessions,
  wsV2,
  cfg,
  root,
  readOnlyAuthorized,
  execAuthorized,
  allowedOrigin,
  sameOriginWrite,
  requestActor,
  body,
  getPtyDaemonStatus,
  getLiveDaemonSessions,
  hubVersion=MCP_SERVER_INFO.version
}) {
  function assertReadAuth(req) {
    if(req.headers.origin!==undefined && !allowedOrigin(req)) {
      fail('来源不允许',403,'forbidden_origin')
    }
    const isExec=execAuthorized(req)
    const isReadOnly=isExec || readOnlyAuthorized(req)
    if(!isReadOnly) {
      fail('需要鉴权',401,'unauthorized')
    }
    return {isExec,redactText:!isExec}
  }

  function assertWriteAuth(req) {
    if(!sameOriginWrite(req)) {
      fail('来源不允许',403,'forbidden_origin')
    }
    if(!execAuthorized(req)) {
      fail('配对令牌无效',401,'unauthorized')
    }
    return {actor:requestActor(req,'admin')}
  }

  function setContractHeader(res) {
    try {
      res?.setHeader?.(CONTRACT_HEADER,HUB_CONTRACT_VERSION)
    } catch {}
  }

  async function handleState(req,url) {
    if(req.method!=='GET') fail('GET /v2/state 仅支持 GET',405,'method_not_allowed')
    const {redactText}=assertReadAuth(req)
    const allTasks=ledger.list()
    const rawViews=dispatcher.views(allTasks)
    const rawById=new Map(allTasks.map(t=>[t.id,t]))
    const allSummaries=rawViews.map(v=>buildTaskSummary(v,rawById.get(v.id),{cfg,redactText:true}))

    // Keep GET /v2/state compact (< 20 KB): always keep all active tasks, cap terminal tasks
    const includeAll=url.searchParams.get('all')==='1'
    const limitParam=parseOptionalNonNegInt(url.searchParams.get('limit'),'limit','invalid_limit')
    let tasksOut=allSummaries
    if(!includeAll) {
      const maxTasks=limitParam!==undefined ? Math.min(200,limitParam) : STATE_DEFAULT_MAX_TASKS
      const active=allSummaries.filter(t=>!['已通过','已打回'].includes(t.status))
      const terminal=allSummaries.filter(t=>['已通过','已打回'].includes(t.status))
      const remainingSlots=Math.max(0,maxTasks-active.length)
      tasksOut=[...active,...terminal.slice(0,remainingSlots)]
    } else if(limitParam!==undefined) {
      tasksOut=allSummaries.slice(0,limitParam)
    }

    const [daemonStatusRaw,liveDaemonSessions]=await Promise.all([
      typeof getPtyDaemonStatus==='function' ? getPtyDaemonStatus().catch(()=>null) : Promise.resolve(null),
      typeof getLiveDaemonSessions==='function' ? getLiveDaemonSessions().catch(()=>null) : Promise.resolve(null)
    ])

    const dbSessions=ptySessions ? ptySessions.listSessions({includeClosed:false}) : []
    const sessions=overlayLiveDaemonSessions(dbSessions,liveDaemonSessions)
    const ptyDaemon=formatPtyDaemonStatus(daemonStatusRaw,sessions)

    const policy=dispatcher.policy()
    const snapshot=dispatcher.source?.publicSnapshot ? dispatcher.source.publicSnapshot(policy) : null
    const quotas=buildQuotaSummary({snapshot,quotaSamples,days:7})
    const nodes=formatNodes(dispatcher.nodes?.list?.() || [],allTasks)

    const waitingInput=sessions.filter(s=>s.state==='running' && s.semantic_state==='waiting_input').length
    const pendingReview=allSummaries.filter(t=>t.status==='待验收').length
    const pendingGate=allSummaries.filter(t=>t.has_pending_question || t.waiting_on==='待门禁确认').length
    const failedOrBlocked=allSummaries.filter(t=>
      t.waiting_on==='阻塞待裁决' ||
      t.waiting_on==='死信待重投' ||
      t.ops_badge?.tone==='err' ||
      t.ops_badge?.code==='land_failed'
    ).length + sessions.filter(s=>s.state==='error').length
    const expiringCount=quotas.expiring_48h.length

    return compactV2StatePayload({
      contract_version:HUB_CONTRACT_VERSION,
      boot_epoch:wsV2.bootEpoch,
      seq:wsV2.currentSeq(),
      generated_at:new Date().toISOString(),
      hub_version:hubVersion,
      pty_daemon:ptyDaemon,
      urgent_counts:{
        waiting_input:waitingInput,
        pending_review:pendingReview,
        pending_gate:pendingGate,
        failed_or_blocked:failedOrBlocked,
        expiring_48h:expiringCount,
        total_urgent:waitingInput+pendingReview+pendingGate+failedOrBlocked+expiringCount
      },
      tasks:tasksOut,
      sessions,
      quotas,
      nodes,
      automation:{
        dispatch:policy?.automation?.dispatch!==false,
        auto_approve:policy?.automation?.autoApprove!==false,
        auto_publish:policy?.automation?.autoPublish!==false
      }
    },{includeAll})
  }

  async function handleTaskBundle(req,taskId) {
    if(req.method!=='GET') fail('bundle 接口仅支持 GET',405,'method_not_allowed')
    const {redactText}=assertReadAuth(req)
    const task=ledger.task(taskId)
    const view=dispatcher.view(task)
    const policy=dispatcher.policy()
    const hasWorktree=Boolean(task.worktree_path && fs.existsSync(task.worktree_path))

    const [manifestRaw,diffFiles,outputs]=await Promise.all([
      dispatcher.manifestDetailAsync(taskId).catch(()=>null),
      hasWorktree
        ? listWorktreeDiffFilesAsync(task.worktree_path,{repoPath:task.repository}).catch(()=>null)
        : Promise.resolve(null),
      readTaskOutputsAsync(root,taskId,cfg)
    ])

    let evaluations=[]
    try {evaluations=listTaskEvaluations(ledger.db,taskId)} catch {}

    const collabRaw=collaboration ? collaboration.view(taskId) : null
    const rawEvents=ledger.events(taskId)
    const events=rawEvents.map(ev=>({
      id:Math.max(1,clampNonNegInt(ev.id,1)),
      task_id:String(ev.task_id || taskId),
      actor:typeof ev.actor==='string' && ev.actor.trim() ? ev.actor.trim() : 'hub',
      event:typeof ev.event==='string' && ev.event.trim() ? ev.event.trim() : '事件',
      detail:ev.detail!==undefined && ev.detail!==null ? safeText(String(ev.detail),cfg,redactText) : null,
      ts:toIsoOrNow(ev.ts)
    }))

    const diffSummary=diffFiles ? {
      base_head:diffFiles.base_head ?? null,
      changed_files:clampNonNegInt(diffFiles.total_files,0),
      additions:clampNonNegInt(diffFiles.total_additions,0),
      deletions:clampNonNegInt(diffFiles.total_deletions,0),
      total_bytes:clampNonNegInt(diffFiles.total_bytes,0),
      truncated:false
    } : null

    return {
      contract_version:HUB_CONTRACT_VERSION,
      task:buildTaskDetail(view,task,{cfg,policy,diffFiles,manifestRaw,evaluations,redactText}),
      checks:formatTaskChecks(view.checks,cfg,redactText),
      collaboration:formatCollaborationView(collabRaw,cfg,redactText),
      manifest:formatTaskManifest(taskId,manifestRaw),
      diff_summary:diffSummary,
      events,
      outputs
    }
  }

  async function handleDiffFiles(req,target) {
    if(req.method!=='GET') fail('diff/files 仅支持 GET',405,'method_not_allowed')
    assertReadAuth(req)
    if(!target.worktreePath || !fs.existsSync(target.worktreePath)) {
      return {
        contract_version:HUB_CONTRACT_VERSION,
        base_head:target.baseHead ?? null,
        total_files:0,
        total_additions:0,
        total_deletions:0,
        total_bytes:0,
        files:[]
      }
    }
    const res=await listWorktreeDiffFilesAsync(target.worktreePath,{repoPath:target.repoPath})
    return {
      contract_version:HUB_CONTRACT_VERSION,
      ...res
    }
  }

  async function handleDiffFile(req,url,target) {
    if(req.method!=='GET') fail('diff/file 仅支持 GET',405,'method_not_allowed')
    assertReadAuth(req)
    const relPath=url.searchParams.get('path')
    if(!relPath) fail('缺少 path 参数',400,'invalid_diff_path')
    const maxBytes=parseOptionalNonNegInt(url.searchParams.get('max_bytes'),'max_bytes','invalid_max_bytes')
    const oldPath=url.searchParams.get('old_path') || undefined
    if(!target.worktreePath || !fs.existsSync(target.worktreePath)) {
      fail('当前目标没有可用的 Git Worktree',404,'worktree_not_found')
    }
    const res=await getWorktreeFileDiffAsync(target.worktreePath,relPath,{
      repoPath:target.repoPath,
      ...(maxBytes!==undefined ? {maxBytes} : {}),
      ...(oldPath ? {oldPath} : {})
    })
    const safeDiff=res.binary ? '' : redact(res.diff || '',cfg)
    const safeBytes=res.binary ? 0 : Buffer.byteLength(safeDiff,'utf8')
    return {
      contract_version:HUB_CONTRACT_VERSION,
      ...res,
      bytes:safeBytes,
      diff:safeDiff
    }
  }

  async function handleQuotaSamples(req,url) {
    if(req.method!=='GET') fail('GET /v2/quotas/samples 仅支持 GET',405,'method_not_allowed')
    assertReadAuth(req)
    const rawDays=url.searchParams.get('days')
    let days=7
    if(rawDays!==null && rawDays!=='') {
      const n=Number(rawDays)
      if(!Number.isInteger(n) || n<1 || n>90) {
        fail('days 参数必须为 1~90 的整数',400,'invalid_days')
      }
      days=n
    }
    const provider=url.searchParams.get('provider') || null
    const accountKey=url.searchParams.get('account_key') || null
    const windowKind=url.searchParams.get('window_kind') || null
    const res=quotaSamples.querySamples({days,provider,accountKey,windowKind})
    return {
      contract_version:HUB_CONTRACT_VERSION,
      days:Math.max(1,Math.min(90,Math.trunc(Number(res.days) || days))),
      samples:res.samples,
      series:res.series,
      slopes:res.slopes,
      expiring_48h:res.expiring_48h
    }
  }

  async function handleSessionsCollection(req,url) {
    if(req.method==='GET') {
      assertReadAuth(req)
      const stateParam=url.searchParams.get('state') || null
      const includeClosedParam=url.searchParams.get('include_closed')
      const includeClosed=includeClosedParam===null ? true : includeClosedParam!=='0' && includeClosedParam!=='false'
      const dbList=ptySessions.listSessions({state:stateParam,includeClosed})
      const liveDaemonSessions=typeof getLiveDaemonSessions==='function'
        ? await getLiveDaemonSessions().catch(()=>null)
        : null
      const sessions=overlayLiveDaemonSessions(dbList,liveDaemonSessions)
      return {
        contract_version:HUB_CONTRACT_VERSION,
        sessions
      }
    }
    if(req.method==='POST') {
      const {actor}=assertWriteAuth(req)
      const data=await body(req)
      try {
        return await ptySessions.createSession({...data,actor})
      } catch(err) {
        wrapPtyError(err)
      }
    }
    fail('/v2/sessions 仅支持 GET 或 POST',405,'method_not_allowed')
  }

  async function handleSessionItem(req,url,sessionId) {
    if(req.method==='GET') {
      assertReadAuth(req)
      const session=ptySessions.getSession(sessionId)
      const liveDaemonSessions=typeof getLiveDaemonSessions==='function'
        ? await getLiveDaemonSessions().catch(()=>null)
        : null
      return overlayLiveDaemonSessions([session],liveDaemonSessions)[0]
    }
    if(req.method==='DELETE') {
      const {actor}=assertWriteAuth(req)
      const force=url.searchParams.get('force')==='1' || url.searchParams.get('force')==='true'
      try {
        const res=force
          ? await ptySessions.killSession(sessionId,{actor})
          : await ptySessions.closeSession(sessionId,{actor})
        return {
          contract_version:HUB_CONTRACT_VERSION,
          ...res
        }
      } catch(err) {
        wrapPtyError(err)
      }
    }
    fail('/v2/sessions/:id 仅支持 GET 或 DELETE',405,'method_not_allowed')
  }

  async function handleSessionAction(req,sessionId,action) {
    if(req.method!=='POST') fail(`/v2/sessions/:id/${action} 仅支持 POST`,405,'method_not_allowed')
    const {actor}=assertWriteAuth(req)
    const data=await body(req)

    if(action==='close') {
      try {
        const res=await ptySessions.closeSession(sessionId,{actor})
        return {contract_version:HUB_CONTRACT_VERSION,...res}
      } catch(err) {
        wrapPtyError(err)
      }
    }
    if(action==='kill') {
      try {
        const res=await ptySessions.killSession(sessionId,{actor})
        return {contract_version:HUB_CONTRACT_VERSION,...res}
      } catch(err) {
        wrapPtyError(err)
      }
    }
    if(action==='resize') {
      const cols=Number(data.cols)
      const rows=Number(data.rows)
      if(!Number.isInteger(cols) || !Number.isInteger(rows) || cols<1 || cols>1000 || rows<1 || rows>500) {
        fail('cols (1~1000) 与 rows (1~500) 必须为合法整数',400,'invalid_resize')
      }
      try {
        return await ptySessions.resizeSession(sessionId,cols,rows)
      } catch(err) {
        wrapPtyError(err)
      }
    }
    if(action==='signal') {
      const signal=typeof data.signal==='string' && data.signal.trim() ? data.signal.trim().toUpperCase() : 'SIGINT'
      if(!VALID_PTY_SIGNALS.has(signal)) {
        fail(`不支持的信号：${signal}`,400,'invalid_signal')
      }
      ptySessions.getSession(sessionId)
      if(!ptyClient || typeof ptyClient.signalSession!=='function') {
        fail('pty-daemon 客户端未就绪',503,'pty_client_unavailable')
      }
      try {
        await ptyClient.signalSession(sessionId,signal)
        return {
          contract_version:HUB_CONTRACT_VERSION,
          ok:true,
          session_id:sessionId,
          signal
        }
      } catch(err) {
        wrapPtyError(err)
      }
    }
    if(action==='land') {
      return await ptySessions.landSession(sessionId,{
        skipTests:data.skipTests,
        skip_tests:data.skip_tests,
        actor
      })
    }
    if(action==='push') {
      return await ptySessions.pushSession(sessionId,{
        expectedCommit:data.expectedCommit,
        expected_commit:data.expected_commit,
        mode:data.mode ?? 'push_only',
        actor
      })
    }
    if(action==='sandbox') {
      let enabled=data.enabled
      const rawMode=data.sandbox_mode ?? data.sandboxMode
      if(enabled===undefined) {
        if(rawMode===undefined) {
          fail('需要提供 enabled 或 sandbox_mode 参数',400,'invalid_sandbox_request')
        }
        enabled=rawMode!=='off' && rawMode!==false && rawMode!==null && rawMode!==''
      }
      try {
        return await ptySessions.toggleSandbox(sessionId,{
          enabled:Boolean(enabled),
          allow_network:data.allow_network,
          allowNetwork:data.allowNetwork,
          sandbox_mode:data.sandbox_mode,
          sandboxMode:data.sandboxMode,
          actor
        })
      } catch(err) {
        wrapPtyError(err)
      }
    }
    if(action==='review') {
      return await ptySessions.triggerReview(sessionId,{
        checks:typeof data.checks==='string' && data.checks.trim() ? data.checks.trim() : undefined,
        actor
      })
    }
    fail('v2 会话操作不存在',404,'not_found')
  }

  return async function handleV2Route(req,res,url) {
    const pathname=url.pathname
    if(!isV2Path(pathname)) return V2_NOT_HANDLED

    setContractHeader(res)

    // GET /tasks/:id/bundle, /api/tasks/:id/bundle, /v2/tasks/:id/bundle
    const bundleMatch=pathname.match(/^\/(?:(?:api|v2)\/)?tasks\/([^/]+)\/bundle$/)
    if(bundleMatch) {
      const taskId=safeDecodeSegment(bundleMatch[1])
      return await handleTaskBundle(req,taskId)
    }

    if(pathname==='/v2/state') {
      return await handleState(req,url)
    }

    if(pathname==='/v2/quotas/samples') {
      return await handleQuotaSamples(req,url)
    }

    // /v2/tasks/:id/diff/files & /v2/tasks/:id/diff/file
    const taskDiffMatch=pathname.match(/^\/v2\/tasks\/([^/]+)\/diff\/(files|file)$/)
    if(taskDiffMatch) {
      const taskId=safeDecodeSegment(taskDiffMatch[1])
      const kind=taskDiffMatch[2]
      assertReadAuth(req)
      const task=ledger.task(taskId)
      const target={
        worktreePath:task.worktree_path,
        repoPath:task.repository,
        baseHead:task.spec?.workspace_baseline?.base_head || task.spec?.base_head || null
      }
      return kind==='files'
        ? await handleDiffFiles(req,target)
        : await handleDiffFile(req,url,target)
    }

    // /v2/sessions/:id/diff/files & /v2/sessions/:id/diff/file
    const sessDiffMatch=pathname.match(/^\/v2\/sessions\/([^/]+)\/diff\/(files|file)$/)
    if(sessDiffMatch) {
      const sessionId=safeDecodeSegment(sessDiffMatch[1])
      const kind=sessDiffMatch[2]
      assertReadAuth(req)
      const session=ptySessions.getSession(sessionId)
      const target={
        worktreePath:session.worktree_path,
        repoPath:session.repo_path,
        baseHead:null
      }
      return kind==='files'
        ? await handleDiffFiles(req,target)
        : await handleDiffFile(req,url,target)
    }

    // /v2/sessions
    if(pathname==='/v2/sessions') {
      return await handleSessionsCollection(req,url)
    }

    // /v2/sessions/:id
    const sessItemMatch=pathname.match(/^\/v2\/sessions\/([^/]+)$/)
    if(sessItemMatch) {
      const sessionId=safeDecodeSegment(sessItemMatch[1])
      return await handleSessionItem(req,url,sessionId)
    }

    // /v2/sessions/:id/:action
    const sessActionMatch=pathname.match(/^\/v2\/sessions\/([^/]+)\/([^/]+)$/)
    if(sessActionMatch) {
      const sessionId=safeDecodeSegment(sessActionMatch[1])
      const action=safeDecodeSegment(sessActionMatch[2])
      return await handleSessionAction(req,sessionId,action)
    }

    fail('v2 接口不存在',404,'not_found')
  }
}
