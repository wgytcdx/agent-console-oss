import {scheduleQuotaRefresh,watchMagpieQuotas} from './magpie-sync.mjs'
import http from 'node:http'
import {Readable} from 'node:stream'
import fs from 'node:fs'
import zlib from 'node:zlib'
import {promisify} from 'node:util'
import {spawn} from 'node:child_process'
import {output,artifact,rawImage,rawImageThumb,openRawMedia,openTaskDownload,mediaSecurityHeaders} from './output.mjs'
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto'
import {configure,root,discoverTail,discoverTailAsync,localTail,fail,now} from './config.mjs'
import {Dispatcher,redact} from './dispatch.mjs'
import {AliceMailbox} from './alice.mjs'
import {Ledger,field,agents} from './ledger.mjs'
import {createHealthMonitor} from './health.mjs'
import {eventStream} from './ws.mjs'
import {secretPattern} from './magpie-sync.mjs'
import {reloginCommandFor} from './provider-probe.mjs'
import {normalizeTitle,normalizeTitles} from './title-normalizer.mjs'
import {Sweep} from './sweep.mjs'
import {FeishuNotify} from './feishu-notify.mjs'
import {Collaboration} from './collaboration.mjs'
import {AliceFeishu} from './alice-feishu.mjs'
import {AnomalyNotify} from './anomaly-notify.mjs'
import {createAnomalyDigestEngine} from './anomaly-digest.mjs'
import {createAnomalyDigestConsumer} from './anomaly-digest-consumer.mjs'
import {buildWatchdogReport} from './task-watchdog.mjs'
import {scanProjects,scanProjectsAsync} from './projects.mjs'
import {listPolicyChanges,loadQuotaPolicy,updateQuotaPolicy} from './quota-policy.mjs'
import {publicAndroidUpdate,resolveAndroidRelease} from './app-update.mjs'
import {computeAssetHash,currentRepoHead,DrainReloader,isTaskReleaseRunning,patchTaskReleaseSpec,recordReleaseFailure,releaseTarget,runTaskReleasePipeline} from './self-iterate.mjs'
import {
  compensateExternalAsset,
  deleteExternalAsset,
  listAssetCompensations,
  listExternalAssets,
  probeCloudbaseBridge,
  registerExternalAsset,
  resolveCloudbaseConfig,
  updateExternalAsset
} from './external-assets.mjs'
import {inspectOnboardingStatus} from './onboarding.mjs'
import {MCP_PROMPTS,MCP_RESOURCES,MCP_SERVER_INFO,MCP_TOOLS,handleJsonRpcMessage} from './mcp-server.mjs'
import {detectImageFormat} from './adapters/cloudbase-image.mjs'
import {recommendImageChannels,resolveFanoutChannel} from './image-router.mjs'
import {archiveTaskMedia,archiveTaskMediaAsync,buildCanvasHandoff,listTaskArchives,resolveArchiveRoot} from './media-archive.mjs'
import {runWorkspaceGc} from './workspace-gc.mjs'
import {listTaskEvaluations,saveImageEvaluation} from './image-eval.mjs'
import {clearDailyQuarantine,listTodayQuarantined} from './daily-quarantine.mjs'
import {buildSecretaryBrief,createRsiProposalTask,generateRsiReport,sendSecretaryBrief} from './rsi.mjs'
import {publicIdentityLabels} from './identity.mjs'
import {rejectWorktree,repository as verifyGitRepository} from './worktree.mjs'
import {
  classifyInputAttachment,
  inspectExistingWorkspaceInputs,
  MAX_SINGLE_INPUT_BYTES,
  MAX_TOTAL_INPUT_BYTES,
  parseInputAttachmentsPayload,
  removeTaskInputAttachment,
  writeTaskInputAttachments
} from './input-attachments.mjs'
import {CONTRACT_HEADER,HUB_CONTRACT_VERSION} from './contract-v2.mjs'
import {createWsV2} from './ws-v2.mjs'
import {DEFAULT_SAMPLE_INTERVAL_MS,QuotaSampleStore} from './quota-samples.mjs'
import {DEFAULT_SCROLLBACK_BYTES,PtyClient} from './pty-client.mjs'
import {PtySessionManager} from './pty-sessions.mjs'
import {
  V2_NOT_HANDLED,
  buildQuotaSummary,
  buildTaskSummary,
  createV2Router,
  formatV2Error,
  isV2Path
} from './v2-routes.mjs'
import {
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JARVIS_NOT_HANDLED,
  JARVIS_STREAMED,
  createJarvisRouter,
  createJarvisRuntime,
  isJarvisPath
} from './jarvis/index.mjs'
import path from 'node:path'

const STREAMED=Symbol('streamed')
const bootAt=new Date().toISOString()
const bootEpoch=`boot-${bootAt.replace(/[-:T.Z]/g,'').slice(0,14)}-${randomUUID().slice(0,8)}`
const repoRoot=path.resolve(root,'..')
const bootHead=currentRepoHead(repoRoot)

const uiSmoke=typeof process.send==='function' && process.env.HUB_UI_SMOKE==='1'
const uiSmokeAssets=uiSmoke && process.env.HUB_UI_SMOKE_ASSETS
const cfg=configure(), stream=eventStream()
const wsV2=createWsV2({
  bootEpoch,
  ringSize:3000,
  contractVersion:HUB_CONTRACT_VERSION,
  hubVersion:MCP_SERVER_INFO.version
})
const configuredIdentityLabels=publicIdentityLabels(cfg)
let dispatcher=null
const publishTaskUpdatedV2=(taskId,reason=null)=>{
  try {
    if(!taskId || !dispatcher) return
    const t=ledger.task(taskId)
    const view=dispatcher.view(t)
    wsV2.publish('task.updated',{
      task_id:t.id,
      status:t.status,
      status_version:Number(t.status_version || 0),
      reason:typeof reason==='string' && reason ? reason : null,
      task:buildTaskSummary(view,t,{cfg,redactText:true})
    })
  } catch {}
}
const ledger=new Ledger(root,ev=>{
  stream.broadcast(ev)
  mailbox.mark(ev.task_id)
  if(ev?.task_id) publishTaskUpdatedV2(ev.task_id,ev.event || null)
},{cfg})
const sweepRecipient=cfg.phase2?.sweepFeishuRecipient || cfg.feishu?.sweepRecipient || ''
const sweepNotify=sweepRecipient ? new FeishuNotify(ledger.db,sweepRecipient,{
  ...(cfg.feishu?.sweepCredentialsFile ? {credentialsFile:cfg.feishu.sweepCredentialsFile} : {})
}) : null
const anomalyNotify=new AnomalyNotify(ledger,cfg,{sweepNotify})
const anomalyDigest=createAnomalyDigestEngine(ledger,{
  cfg,
  policy:()=>dispatcher.policy(),
  redactFn:text=>redact(text,cfg)
})
const dispatcherProgress=ev=>{
  stream.broadcast(ev)
  if(ev?.task_id && ev?.event==='自动发布更新') {
    publishTaskUpdatedV2(ev.task_id,ev.event)
  }
}
dispatcher=new Dispatcher(ledger,cfg,dispatcherProgress,{anomalyNotify})
const collaboration=dispatcher.collaboration=new Collaboration(ledger,dispatcher,cfg)
const mailbox=new AliceMailbox(root,ledger,dispatcher)
const aliceFeishuCfg=typeof cfg.phase2?.aliceFeishu==='object' && cfg.phase2.aliceFeishu
  ? {...(cfg.feishu?.credentialsFile ? {credentials:cfg.feishu.credentialsFile} : {}),...cfg.phase2.aliceFeishu}
  : (cfg.feishu?.credentialsFile ? {credentials:cfg.feishu.credentialsFile} : {})
const aliceFeishu=dispatcher.aliceFeishu=cfg.phase2?.aliceFeishu ? new AliceFeishu(ledger,aliceFeishuCfg) : null
const sweep=cfg.phase2?.sweepEnabled===true ? new Sweep(ledger,dispatcher,cfg,{notifier:anomalyNotify}) : null
dispatcher.onRunFinished=()=>{if(sweep) sweep.checkCircuitBreaker()}

const rawSampleInterval=Number(process.env.AGENT_CONSOLE_QUOTA_SAMPLE_INTERVAL_MS ?? cfg.phase2?.quotaSampleIntervalMs)
const quotaSampleIntervalMs=Number.isFinite(rawSampleInterval) && rawSampleInterval>=0
  ? rawSampleInterval
  : DEFAULT_SAMPLE_INTERVAL_MS
const quotaSamples=new QuotaSampleStore(ledger,{sampleIntervalMs:quotaSampleIntervalMs})

const ptySocketPath=path.resolve(
  process.env.AGENT_CONSOLE_PTY_SOCK ||
  process.env.PTY_DAEMON_SOCKET ||
  cfg.pty?.socketPath ||
  path.join(root,'data','run','pty.sock')
)
const ptyClient=new PtyClient({
  socketPath:ptySocketPath,
  connectTimeoutMs:1500,
  requestTimeoutMs:15000
})
const ptyDaemonState={
  connected:false,
  arch:'unknown',
  scrollback_bytes:DEFAULT_SCROLLBACK_BYTES,
  active_sessions:0,
  pid:null,
  socket_path:ptySocketPath,
  error:null
}
function applyPtyPing(ping) {
  ptyDaemonState.connected=true
  ptyDaemonState.arch=ping?.arch || 'unknown'
  ptyDaemonState.scrollback_bytes=Number(ping?.default_scrollback_bytes)>=4096
    ? Number(ping.default_scrollback_bytes)
    : DEFAULT_SCROLLBACK_BYTES
  ptyDaemonState.active_sessions=Number.isFinite(Number(ping?.session_count))
    ? Math.max(0,Math.trunc(Number(ping.session_count)))
    : ptyDaemonState.active_sessions
  ptyDaemonState.pid=Number.isInteger(Number(ping?.pid)) && Number(ping.pid)>=1 ? Number(ping.pid) : null
  ptyDaemonState.error=null
}
ptyClient.on('error',err=>{
  ptyDaemonState.error=err?.code || err?.message || 'pty_client_error'
})
ptyClient.on('close',()=>{
  ptyDaemonState.connected=false
  ptyDaemonState.pid=null
  ptyDaemonState.error='pty_daemon_disconnected'
})
const ptySessions=new PtySessionManager({
  ledger,
  dispatcher,
  ptyClient,
  wsV2,
  cfg,
  root
})
ptyClient.on('exited',msg=>{
  if(msg?.id) {
    try {
      ptySessions.markSessionExited(msg.id,{
        exitCode:msg.exit_code ?? null,
        cursor:msg.cursor ?? null
      })
    } catch {}
  }
})

async function ensurePtyConnectedAndReconcile({reconcile=true}={}) {
  if(!fs.existsSync(ptySocketPath)) {
    ptyDaemonState.connected=false
    ptyDaemonState.pid=null
    ptyDaemonState.active_sessions=0
    ptyDaemonState.error='pty_daemon_socket_not_found'
    return false
  }
  try {
    const wasConnected=ptyClient.isConnected()
    if(!wasConnected) {
      await ptyClient.connect()
    }
    const ping=await ptyClient.ping()
    applyPtyPing(ping)
    if(reconcile && !wasConnected) {
      await ptySessions.reconcileWithDaemon()
    }
    return true
  } catch(err) {
    ptyDaemonState.connected=false
    ptyDaemonState.pid=null
    ptyDaemonState.error=err?.code || err?.message || 'pty_daemon_connect_failed'
    return false
  }
}

async function getPtyDaemonStatus() {
  await ensurePtyConnectedAndReconcile({reconcile:true})
  return {...ptyDaemonState}
}

async function getLiveDaemonSessions() {
  if(!ptyClient.isConnected()) {
    const ok=await ensurePtyConnectedAndReconcile({reconcile:true})
    if(!ok) return null
  }
  try {
    return await ptyClient.listSessions()
  } catch {
    return null
  }
}

let drainingPublished=false
function publishHubDraining(reason='hub_shutdown',graceMs=260) {
  if(drainingPublished) return
  drainingPublished=true
  try {
    const safeGrace=Math.max(0,Math.floor(Number(graceMs) || 0))
    wsV2.publish('hub.draining',{
      reason:String(reason || 'hub_shutdown'),
      grace_ms:safeGrace,
      active_sessions_preserved:true,
      restarting_at:new Date(Date.now()+safeGrace).toISOString()
    })
  } catch {}
}
const reloaderStream={
  broadcast(ev) {
    stream.broadcast(ev)
    if(ev?.event==='hub_draining') {
      publishHubDraining(ev.reason || 'drain_restart',260)
    }
  }
}
const reloader=new DrainReloader({dispatcher,stream:reloaderStream,onShutdown:()=>shutdown()})
dispatcher.onTaskApprovedHook=taskId=>{
  if(dispatcher.policy().autoReleaseOnApprove===false) return
  try {
    if(!releaseTarget(ledger.task(taskId),root)) return
    if(dispatcher.policy().automation?.autoPublish===false) {
      try { ledger.tx(()=>ledger.event(taskId,'hub','自动化总闸拦截','自动化总闸：自动发布已关闭，本任务等待手动发布')) } catch {}
      return
    }
    void runTaskReleasePipeline(ledger,dispatcher,taskId,{
      hubRoot:root,actor:'hub',reloader,autoLand:true,runTests:true,autoPush:true
    }).catch(error=>recordReleaseFailure(ledger,dispatcher,taskId,error))
  } catch(error) {
    recordReleaseFailure(ledger,dispatcher,taskId,error)
  }
}
const buildMeta=()=>{
  const diskHead=currentRepoHead(repoRoot)
  return {
    pid:process.pid,
    started_at:bootAt,
    asset_hash:computeAssetHash(),
    head:bootHead,
    disk_head:diskHead,
    reload_needed:Boolean(bootHead && diskHead && bootHead!==diskHead),
    draining:reloader.draining
  }
}
if(cfg.phase2?.agyEnabled===true) {
  void dispatcher.refreshAgyHealth().catch(()=>{})
}

const healthMonitor=createHealthMonitor({
  port:()=>cfg.port,
  tailIP:()=>cfg.tailscaleIp,
  cloudbasePort:()=>resolveCloudbaseConfig().port,
  canvasPort:()=>cfg.canvasPort || 3000,
  intervalMs:15000
})
async function cachedHttpHealth(busy,force=false,{taskWatchdog=null}={}) {
  const customAgentIds=(ledger?.plugins?.listCustomAgents?.() || []).map(a=>a.id)
  return await healthMonitor.snapshot(busy,{fresh:Boolean(force),extraAgents:customAgentIds,taskWatchdog})
}
function redactedWatchdogReport(views) {
  const rawWatchdog=buildWatchdogReport(views,{thresholds:dispatcher.policy().watchdog})
  return {
    ...rawWatchdog,
    stalled_tasks:(rawWatchdog.stalled_tasks || []).map(item=>({
      ...item,
      title:redact(item.title || '',cfg)
    }))
  }
}
async function collectAnomalyDigestInputs({fresh=false}={}) {
  const taskViews=dispatcher.views(ledger.list())
  const taskWatchdog=redactedWatchdogReport(taskViews)
  const healthSnapshot=await cachedHttpHealth(ledger.busyAgents(),fresh,{taskWatchdog})
  return {taskViews,taskWatchdog,healthSnapshot}
}
const anomalyDigestConsumer=createAnomalyDigestConsumer({
  ledger,
  engine:anomalyDigest,
  notifier:anomalyNotify,
  cfg,
  policy:()=>dispatcher.policy(),
  collectInputs:({fresh=false}={})=>collectAnomalyDigestInputs({fresh}),
  redactFn:text=>redact(text,cfg),
  secretCheck:text=>secretPattern.test(text) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>text.includes(value))
})
async function evaluateHubAnomalyDigest({commit=false,fresh=false,idempotencyKey=null,healthSnapshot=null,taskViews=null,taskWatchdog=null}={}) {
  const views=Array.isArray(taskViews) ? taskViews : dispatcher.views(ledger.list())
  const wd=taskWatchdog || redactedWatchdogReport(views)
  const snap=healthSnapshot || await cachedHttpHealth(ledger.busyAgents(),fresh,{taskWatchdog:wd})
  const digest=anomalyDigest.evaluate({
    taskViews:views,
    taskWatchdog:wd,
    healthSnapshot:snap,
    commit:Boolean(commit),
    idempotencyKey
  })
  const payload={...digest,consumer:anomalyDigestConsumer.status()}
  const serialized=JSON.stringify(payload)
  if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
    fail('异常摘要未通过脱敏校验',503)
  }
  return payload
}
const roCookieName='dashboard_ro'
const execCookieName='console_exec'
const portRoCookieName=()=>`${roCookieName}_${cfg.port}`
const portExecCookieName=()=>`${execCookieName}_${cfg.port}`
const sessionMaxAge=30*24*3600
const roSecret=createHmac('sha256',cfg.readOnlyToken).update('dashboard-ro-v1').digest('base64url')
const execSecret=createHmac('sha256',cfg.token).update('console-exec-v1').digest('base64url')

function safeEqual(expectedText,suppliedText) {
  const expected=Buffer.from(expectedText), supplied=Buffer.from(suppliedText || '')
  return expected.length===supplied.length && timingSafeEqual(expected,supplied)
}
function isDotAuthorized(req) {
  return Boolean(cfg.dotToken && safeEqual('Bearer '+cfg.dotToken,req.headers.authorization || ''))
}
function authorized(req,token=cfg.token) {
  if(token===cfg.token && isDotAuthorized(req)) return true
  return safeEqual('Bearer '+token,req.headers.authorization || '')
}
function requestActor(req,fallback='admin') {
  if(isDotAuthorized(req)) return 'dot'
  const hdr=String(req.headers['x-console-actor'] || '').trim().toLowerCase()
  if(hdr && /^[a-z][a-z0-9_-]{1,39}$/.test(hdr) && (hasExecCookie(req) || safeEqual('Bearer '+cfg.token,req.headers.authorization || ''))) return hdr
  return fallback
}
function cookieValue(req,name) {
  const header=req.headers.cookie
  if(typeof header!=='string' || !header) return ''
  for(const part of header.split(';')) {
    const idx=part.indexOf('=')
    if(idx>0 && part.slice(0,idx).trim()===name) return part.slice(idx+1).trim()
  }
  return ''
}
function isAllowedHostHeader(req) {
  const rawHost=typeof req.headers.host==='string' ? req.headers.host.trim().toLowerCase() : ''
  if(!rawHost) return true
  let hostname=rawHost
  if(rawHost.startsWith('[')) {
    const closeIdx=rawHost.indexOf(']')
    if(closeIdx<0) return false
    hostname=rawHost.slice(0,closeIdx+1)
    const rest=rawHost.slice(closeIdx+1)
    if(rest && !/^:\d{1,5}$/.test(rest)) return false
  } else {
    const parts=rawHost.split(':')
    if(parts.length>2) return false
    if(parts.length===2 && !/^\d{1,5}$/.test(parts[1])) return false
    hostname=parts[0]
  }
  if(hostname==='127.0.0.1' || hostname==='localhost' || hostname==='[::1]') return true
  if(cfg.tailscaleIp && hostname===String(cfg.tailscaleIp).trim().toLowerCase()) return true
  return false
}

const authFailuresByIp=new Map()
const AUTH_RATE_WINDOW_MS=60_000
const AUTH_RATE_MAX_FAILURES=20

function authClientKey(req) {
  return String(req.socket?.remoteAddress || 'local')
}

function assertAuthRateLimit(req) {
  const key=authClientKey(req)
  const nowMs=Date.now()
  const entry=authFailuresByIp.get(key)
  if(!entry) return
  if(nowMs-entry.windowStartMs>=AUTH_RATE_WINDOW_MS) {
    authFailuresByIp.delete(key)
    return
  }
  if(entry.count>=AUTH_RATE_MAX_FAILURES) {
    fail('口令尝试过于频繁，请 1 分钟后再试',429,'too_many_auth_attempts')
  }
}

function recordAuthAttempt(req,ok) {
  const key=authClientKey(req)
  if(ok) {
    authFailuresByIp.delete(key)
    return
  }
  const nowMs=Date.now()
  if(authFailuresByIp.size>512 && !authFailuresByIp.has(key)) {
    for(const [k,v] of authFailuresByIp) {
      if(nowMs-v.windowStartMs>=AUTH_RATE_WINDOW_MS) authFailuresByIp.delete(k)
    }
    if(authFailuresByIp.size>512) authFailuresByIp.delete(authFailuresByIp.keys().next().value)
  }
  const cur=authFailuresByIp.get(key)
  if(!cur || nowMs-cur.windowStartMs>=AUTH_RATE_WINDOW_MS) {
    authFailuresByIp.set(key,{windowStartMs:nowMs,count:1})
  } else {
    cur.count+=1
  }
}

function allowedOrigin(req) {
  const origin=req.headers.origin
  if(!origin) return true
  const allowed=new Set([`http://127.0.0.1:${cfg.port}`,`http://localhost:${cfg.port}`])
  if(cfg.tailscaleIp) allowed.add(`http://${cfg.tailscaleIp}:${cfg.port}`)
  return allowed.has(origin)
}
function sameOriginWrite(req) {
  if(isDotAuthorized(req)) return true
  const origin=req.headers.origin
  if(origin===undefined) return true
  return Boolean(origin && allowedOrigin(req) && origin===`http://${req.headers.host}`)
}
function hasExecCookie(req) {
  return safeEqual(execSecret,cookieValue(req,portExecCookieName())) || safeEqual(execSecret,cookieValue(req,execCookieName))
}
function hasRoCookie(req) {
  return safeEqual(roSecret,cookieValue(req,portRoCookieName())) || safeEqual(roSecret,cookieValue(req,roCookieName))
}
function execAuthorized(req) {
  if(isDotAuthorized(req)) return true
  const isWrite=req.method==='POST' || req.method==='DELETE' || req.method==='PUT' || req.method==='PATCH'
  if(isWrite && !sameOriginWrite(req)) return false
  if(authorized(req)) {
    // Preserve m5.test.mjs contract: Bearer exec token on /api/quotas/live or /api/routing/recommend with browser Origin is rejected there,
    // while standard API endpoints accept non-browser Bearer or same-origin console session.
    return true
  }
  if(hasExecCookie(req)) {
    if(isWrite && !req.headers.origin) return false
    return allowedOrigin(req)
  }
  return false
}
function readOnlyAuthorized(req) {
  return isDotAuthorized(req) || authorized(req,cfg.readOnlyToken) || hasRoCookie(req) || hasExecCookie(req) ||
    ((req.method==='GET' || req.method==='HEAD') && req.headers.origin===undefined && authorized(req))
}
function makeCookie(name,value,maxAge) {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`
}
async function body(req,maxBytes=256*1024) {
  let size=0, chunks=[]
  for await(const chunk of req) {size+=chunk.length; if(size>maxBytes) fail('请求体过大',413); chunks.push(chunk)}
  try {
    const value=JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (!value || typeof value!=='object' || Array.isArray(value)) fail('需要 JSON 对象')
    return value
  } catch {fail('需要有效 JSON 对象')}
}

const gzipAsync=promisify(zlib.gzip)
const brotliCompressAsync=promisify(zlib.brotliCompress)

function acceptsBrotli(req) {
  const ae=req.headers['accept-encoding']
  return typeof ae==='string' && /\bbr\b/i.test(ae) && !/\bbr\s*;\s*q=0(?:\.0+)?\b/i.test(ae)
}
function acceptsGzip(req) {
  const ae=req.headers['accept-encoding']
  return typeof ae==='string' && /\bgzip\b/i.test(ae) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/i.test(ae)
}
function ifNoneMatchMatches(headerVal,etag) {
  if(!headerVal || !etag) return false
  const raw=String(headerVal).trim()
  if(raw==='*') return true
  const stripWeak=s=>s.trim().replace(/^W\//,'')
  const target=stripWeak(etag)
  return raw.split(',').some(part=>stripWeak(part)===target)
}

function parseByteRange(rangeHeader,totalSize) {
  const m=String(rangeHeader || '').trim().match(/^bytes=(\d*)-(\d*)$/i)
  if(!m) return null
  const [,startStr,endStr]=m
  if(!startStr && !endStr) return {invalid:true}
  if(totalSize<=0) return {invalid:true}
  if(!startStr) {
    const suffix=Number(endStr)
    if(!Number.isSafeInteger(suffix) || suffix<=0) return {invalid:true}
    const start=Math.max(0,totalSize-suffix)
    const end=totalSize-1
    return {start,end,length:end-start+1}
  }
  const start=Number(startStr)
  const end=endStr ? Math.min(Number(endStr),totalSize-1) : totalSize-1
  if(!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 || start>=totalSize || start>end) {
    return {invalid:true}
  }
  return {start,end,length:end-start+1}
}

async function pipeFdRange(res,fd,start,end) {
  return new Promise(resolve=>{
    const stream=fs.createReadStream(null,{fd,start,end,autoClose:true,highWaterMark:64*1024})
    let done=false
    const finish=()=>{
      if(done) return
      done=true
      resolve(STREAMED)
    }
    res.once('finish',finish)
    res.once('close',()=>{stream.destroy(); finish()})
    stream.once('error',()=>{res.destroy(); finish()})
    stream.pipe(res)
  })
}

async function sendRawImage(req,res,task,name,thumb=false) {
  const inm=req.headers['if-none-match'] || ''
  const isHead=req.method==='HEAD'
  if(thumb) {
    const out=await rawImageThumb(task,name,{ifNoneMatch:inm})
    const cacheHdr=out.isThumb ? 'private, max-age=86400' : 'private, max-age=300'
    const secHdrs=mediaSecurityHeaders(out.contentType)
    if(out.notModified || ifNoneMatchMatches(inm,out.etag)) {
      res.writeHead(304,{
        'Content-Type':out.contentType,
        'ETag':out.etag,
        'Cache-Control':cacheHdr,
        ...secHdrs
      })
      res.end()
      return STREAMED
    }
    res.writeHead(200,{
      'Content-Type':out.contentType,
      'Content-Length':String(out.bytes.length),
      'ETag':out.etag,
      'Cache-Control':cacheHdr,
      ...secHdrs
    })
    if(isHead) res.end()
    else res.end(out.bytes)
    return STREAMED
  }
  const media=openRawMedia(task,name,{keepFd:true})
  const secHdrs=mediaSecurityHeaders(media.contentType)
  let fdOwnedByStream=false
  try {
    const rawRange=req.headers.range
    const ifRange=req.headers['if-range']
    const allowRange=Boolean(rawRange) && (!ifRange || !ifRange.startsWith('"') || ifNoneMatchMatches(ifRange,media.etag))
    if(!allowRange && ifNoneMatchMatches(inm,media.etag)) {
      res.writeHead(304,{
        'Content-Type':media.contentType,
        'ETag':media.etag,
        'Accept-Ranges':'bytes',
        'Cache-Control':'private, max-age=300',
        ...secHdrs
      })
      res.end()
      return STREAMED
    }
    if(allowRange) {
      const parsed=parseByteRange(rawRange,media.size)
      if(parsed?.invalid) {
        res.writeHead(416,{
          'Content-Range':`bytes */${media.size}`,
          'Accept-Ranges':'bytes',
          ...secHdrs
        })
        res.end()
        return STREAMED
      }
      if(parsed) {
        res.writeHead(206,{
          'Content-Type':media.contentType,
          'Content-Length':String(parsed.length),
          'Content-Range':`bytes ${parsed.start}-${parsed.end}/${media.size}`,
          'Accept-Ranges':'bytes',
          'ETag':media.etag,
          'Cache-Control':'private, max-age=300',
          ...secHdrs
        })
        if(isHead) {res.end(); return STREAMED}
        fdOwnedByStream=true
        return await pipeFdRange(res,media.fd,parsed.start,parsed.end)
      }
    }
    res.writeHead(200,{
      'Content-Type':media.contentType,
      'Content-Length':String(media.size),
      'Accept-Ranges':'bytes',
      'ETag':media.etag,
      'Cache-Control':'private, max-age=300',
      ...secHdrs
    })
    if(isHead || media.size===0) {res.end(); return STREAMED}
    fdOwnedByStream=true
    return await pipeFdRange(res,media.fd,0,media.size-1)
  } finally {
    if(!fdOwnedByStream && media.fd!==null && media.fd!==undefined) {
      try {fs.closeSync(media.fd)} catch {}
    }
  }
}

async function sendTaskDownload(req,res,task,name) {
  const inm=req.headers['if-none-match'] || ''
  const isHead=req.method==='HEAD'
  const dl=openTaskDownload(task,name,{keepFd:true})
  const secHdrs=mediaSecurityHeaders(dl.contentType)
  let fdOwnedByStream=false
  try {
    const rawRange=req.headers.range
    const ifRange=req.headers['if-range']
    const allowRange=Boolean(rawRange) && (!ifRange || !ifRange.startsWith('"') || ifNoneMatchMatches(ifRange,dl.etag))
    if(!allowRange && ifNoneMatchMatches(inm,dl.etag)) {
      res.writeHead(304,{
        'Content-Type':dl.contentType,
        'ETag':dl.etag,
        'Accept-Ranges':'bytes',
        'Cache-Control':'private, no-cache',
        ...secHdrs
      })
      res.end()
      return STREAMED
    }
    if(allowRange) {
      const parsed=parseByteRange(rawRange,dl.size)
      if(parsed?.invalid) {
        res.writeHead(416,{
          'Content-Range':`bytes */${dl.size}`,
          'Accept-Ranges':'bytes',
          ...secHdrs
        })
        res.end()
        return STREAMED
      }
      if(parsed) {
        res.writeHead(206,{
          'Content-Type':dl.contentType,
          'Content-Length':String(parsed.length),
          'Content-Range':`bytes ${parsed.start}-${parsed.end}/${dl.size}`,
          'Content-Disposition':dl.disposition,
          'Accept-Ranges':'bytes',
          'ETag':dl.etag,
          'Cache-Control':'private, no-cache',
          ...secHdrs
        })
        if(isHead) {res.end(); return STREAMED}
        fdOwnedByStream=true
        return await pipeFdRange(res,dl.fd,parsed.start,parsed.end)
      }
    }
    res.writeHead(200,{
      'Content-Type':dl.contentType,
      'Content-Length':String(dl.size),
      'Content-Disposition':dl.disposition,
      'Accept-Ranges':'bytes',
      'ETag':dl.etag,
      'Cache-Control':'private, no-cache',
      ...secHdrs
    })
    if(isHead || dl.size===0) {res.end(); return STREAMED}
    fdOwnedByStream=true
    return await pipeFdRange(res,dl.fd,0,dl.size-1)
  } finally {
    if(!fdOwnedByStream && dl.fd!==null && dl.fd!==undefined) {
      try {fs.closeSync(dl.fd)} catch {}
    }
  }
}

function sanitizeInputImageName(rawName,mimeSubtype) {
  if(typeof rawName!=='string' || !rawName.trim()) fail('缺少参考图文件名')
  const trimmed=rawName.trim()
  if(trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    fail('参考图文件名包含非法路径字符',400)
  }
  const mimeLower=String(mimeSubtype || '').toLowerCase()
  const defaultExt=mimeLower==='png'?'.png':mimeLower==='webp'?'.webp':'.jpg'
  const rawExt=path.extname(trimmed).toLowerCase()
  const rawStem=rawExt ? trimmed.slice(0,-rawExt.length) : trimmed
  const ext=rawExt==='.png' && mimeLower==='png' ? '.png'
    : (rawExt==='.jpg' || rawExt==='.jpeg') && (mimeLower==='jpeg' || mimeLower==='jpg') ? rawExt
    : rawExt==='.webp' && mimeLower==='webp' ? '.webp'
    : defaultExt
  let stem=rawStem.replace(/[^A-Za-z0-9._-]+/g,'_').replace(/^[._-]+|[._-]+$/g,'')
  if(!stem) stem='ref'
  stem=stem.slice(0,Math.max(1,64-ext.length))
  const safeName=stem+ext
  if(!/^[A-Za-z0-9._-]{1,64}\.(png|jpe?g|webp)$/i.test(safeName)) fail('参考图文件名格式无效',400)
  return safeName
}

function parseReferenceImageInput(data) {
  const rawUrl=typeof data?.data_url==='string' ? data.data_url.trim() : ''
  const m=rawUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i)
  if(!m) fail('仅支持 PNG/JPG/WebP 格式的 base64 data_url',400)
  const mimeSubtype=m[1].toLowerCase()
  const safeName=sanitizeInputImageName(data?.name || `ref.${mimeSubtype==='jpeg'?'jpg':mimeSubtype}`,mimeSubtype)
  const b64=m[2].replace(/\s+/g,'')
  if(!b64 || b64.length%4===1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail('参考图 base64 编码格式无效',400)
  const bytes=Buffer.from(b64,'base64')
  if(!bytes.length) fail('参考图内容为空',400)
  if(bytes.length>8*1024*1024) fail('参考图解码后超过 8MB 上限',413)
  const expectedFmt=mimeSubtype==='jpg' ? 'jpeg' : mimeSubtype
  const detectedFmt=detectImageFormat(bytes)
  if(!detectedFmt || detectedFmt!==expectedFmt) fail('参考图文件签名与声明格式不符或非有效图片',400)
  return {safeName,bytes}
}

function writeTaskReferenceImage(taskId,{safeName,bytes}) {
  const baseRoot=fs.realpathSync(root)
  const ws=path.join(baseRoot,'workspaces',taskId)
  const inputsDir=path.join(ws,'inputs')
  fs.mkdirSync(inputsDir,{recursive:true,mode:0o700})
  if(fs.realpathSync(inputsDir)!==inputsDir) fail('参考图目录路径异常',409)
  const dest=path.resolve(inputsDir,safeName)
  if(!dest.startsWith(inputsDir+path.sep)) fail('参考图路径越界',403)
  fs.writeFileSync(dest,bytes,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})

  const rel='inputs/'+safeName
  const updated=ledger.tx(()=>{
    const cur=ledger.task(taskId)
    const nextSpec={...(cur.spec || {})}
    const refList=Array.isArray(nextSpec.reference_images) ? [...nextSpec.reference_images] :
      (nextSpec.reference_image ? [nextSpec.reference_image] : [])
    if(!refList.includes(rel)) refList.push(rel)
    nextSpec.reference_images=refList
    nextSpec.reference_image=rel
    const nextArtifacts=[...new Set([...(cur.artifacts || []),rel])].sort()
    ledger.db.prepare('UPDATE tasks SET spec_json=?,artifacts=? WHERE id=?')
      .run(JSON.stringify(nextSpec),JSON.stringify(nextArtifacts),taskId)
    ledger.event(taskId,'admin','上传参考图',rel)
    return ledger.task(taskId)
  })
  return {ok:true,name:rel,bytes:bytes.length,task:dispatcher.view(updated)}
}

function saveTaskReferenceImage(task,data) {
  return writeTaskReferenceImage(task.id,parseReferenceImageInput(data))
}

function requestBaseOrigin(req) {
  const host=req.headers.host
  const allowed=new Set([`127.0.0.1:${cfg.port}`,`localhost:${cfg.port}`])
  if(cfg.tailscaleIp) allowed.add(`${cfg.tailscaleIp}:${cfg.port}`)
  return host && allowed.has(host) ? `http://${host}` : `http://127.0.0.1:${cfg.port}`
}

function taskArchivesView(taskId) {
  const items=listTaskArchives(ledger.db,taskId)
  return {ok:true,task_id:taskId,count:items.length,items,archives:items}
}

function taskEvaluationsView(taskId,{redactText=false}={}) {
  const cleanRow=r=>redactText ? {...r,summary:redact(r.summary || '',cfg),anomalies:(r.anomalies || []).map(a=>redact(a,cfg))} : r
  const selfItems=listTaskEvaluations(ledger.db,taskId).map(cleanRow)
  const by_task={[taskId]:selfItems}
  for(const c of ledger.children(taskId)) {
    by_task[c.id]=listTaskEvaluations(ledger.db,c.id).map(cleanRow)
  }
  const allItems=Object.values(by_task).flat()
  return {ok:true,task_id:taskId,count:allItems.length,items:selfItems,by_task}
}

function taskCanvasHandoffView(req,taskId,{redactText=false}={}) {
  return buildCanvasHandoff(ledger,{
    taskId,
    baseOrigin:requestBaseOrigin(req),
    canvasUrl:cfg.canvasUrl || 'http://127.0.0.1:3000',
    ...(redactText ? {redactText:text=>redact(text,cfg)} : {})
  })
}

function readOnlyTaskView(task) {
  const spec={...task.spec}
  if(spec.original_title) spec.original_title=redact(spec.original_title,cfg)
  for(const key of ['last_landed','release','test_gate']) {
    if(spec[key]==null) continue
    spec[key]=JSON.parse(JSON.stringify(spec[key],(key,value)=>
      typeof value==='string' ? redact(value,cfg) : value
    ))
  }
  return {...task,spec,title:redact(task.title,cfg),description:redact(task.description,cfg)}
}

function taskDetailView(t,{redactText=false}={}) {
  const base=dispatcher.view(t)
  const rawChildren=ledger.children(t.id)
  const children=rawChildren.length
    ? rawChildren.map(c=>{
        const cv=dispatcher.view(ledger.task(c.id))
        return redactText
          ? readOnlyTaskView(cv)
          : cv
      })
    : []
  const view=redactText
    ? readOnlyTaskView(base)
    : base
  return children.length ? {...view,children} : view
}

function copyParentInputsToChild(parentId,childId) {
  const baseRoot=fs.realpathSync(root)
  const parentInputs=path.join(baseRoot,'workspaces',parentId,'inputs')
  const childWs=path.join(baseRoot,'workspaces',childId)
  const childInputs=path.join(childWs,'inputs')
  fs.mkdirSync(childInputs,{recursive:true,mode:0o700})
  if(fs.realpathSync(childInputs)!==childInputs) fail('子任务参考图目录路径异常',409)
  if(!fs.existsSync(parentInputs)) return []
  if(fs.realpathSync(parentInputs)!==parentInputs) fail('母任务参考图目录路径异常',409)

  const copied=[]
  let totalCopiedBytes=0
  const entries=fs.readdirSync(parentInputs,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))
  for(const entry of entries) {
    if(!entry.isFile() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue
    if(!classifyInputAttachment(entry.name)) continue
    const src=path.resolve(parentInputs,entry.name)
    if(!src.startsWith(parentInputs+path.sep)) continue
    let st
    try {st=fs.lstatSync(src)} catch {continue}
    if(st.isSymbolicLink() || !st.isFile() || st.nlink!==1) continue
    if(st.size<=0 || st.size>MAX_SINGLE_INPUT_BYTES) continue
    if(totalCopiedBytes+st.size>MAX_TOTAL_INPUT_BYTES) break
    let fd
    let bytes
    try {
      fd=fs.openSync(src,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
      const fst=fs.fstatSync(fd)
      if(!fst.isFile() || fst.nlink!==1 || fst.size>MAX_SINGLE_INPUT_BYTES) continue
      bytes=fs.readFileSync(fd)
    } finally {
      if(fd!==undefined) fs.closeSync(fd)
    }
    const dest=path.resolve(childInputs,entry.name)
    if(!dest.startsWith(childInputs+path.sep)) fail('子任务参考图路径越界',403)
    fs.writeFileSync(dest,bytes,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    totalCopiedBytes+=bytes.length
    copied.push('inputs/'+entry.name)
  }
  return copied
}

function resolveFanoutPlan(data,assets) {
  let rawItems=[]
  if(data.channels!==undefined) {
    if(!Array.isArray(data.channels)) fail('channels 必须为数组',400,'invalid_channels')
    const seenStrings=new Set()
    for(const item of data.channels) {
      if(typeof item==='string') {
        const trimmed=item.trim()
        if(seenStrings.has(trimmed)) continue
        seenStrings.add(trimmed)
        rawItems.push(trimmed)
      } else {
        rawItems.push(item)
      }
    }
  } else {
    const strategy=typeof data.strategy==='string' && data.strategy.trim() ? data.strategy.trim() : 'arena'
    const rec=recommendImageChannels(assets,{strategy,requestedChannels:Array.isArray(data.requested_channels) ? data.requested_channels : []})
    const picked=rec.recommended.length>=2 ? rec.recommended : rec.channels.slice(0,2)
    rawItems=picked.map(item=>item.channel)
  }
  const resolved=rawItems.map(item=>resolveFanoutChannel(item,assets))
  if(resolved.length<2 || resolved.length>6) {
    fail('多通道对比生成需要选择 2~6 个有效通道',400,'invalid_channels')
  }
  for(const ch of resolved) {
    if(!agents.includes(ch.assignee)) fail(`未知执行者: ${ch.assignee}`,400,'invalid_channel_assignee')
  }
  return resolved
}

function fanoutTask(parentId,data={},actor='admin') {
  const parent=ledger.task(parentId)
  ledger.expect(parentId,'待拆解','已分派')
  if(collaboration.link(parentId)) fail('协作任务执行者由 Hub 固定',409)
  const assets=listExternalAssets(ledger.db)
  const plan=resolveFanoutPlan(data,assets)

  const parentSpec={...(parent.spec || {})}
  delete parentSpec.fanout_channels
  const rawCnt=data.count_per_channel ?? parentSpec.count ?? 2
  const countPerChannel=Math.max(1,Math.min(20,Number.isFinite(Number(rawCnt)) ? Math.trunc(Number(rawCnt)) : 2))
  const autoApproveChildren=Boolean(data.auto_approve_children)

  const childDefs=plan.map((ch,idx)=>{
    const variant=`${ch.channel}-v${idx+1}`
    const isAliceBrowser=ch.kind==='alice_browser'
    const childSpec={
      ...parentSpec,
      channel:ch.channel,
      variant,
      fanout_parent:parentId,
      count:countPerChannel,
      ...(ch.provider_hint ? {provider_hint:ch.provider_hint} : {}),
      ...(ch.gpu_target ? {gpu_target:ch.gpu_target} : {}),
      ...(isAliceBrowser ? {
        execution_mode:'alice_browser',
        target_asset_id:ch.provider_hint,
        target_provider:'remote-collab',
        target_name:ch.label
      } : {})
    }
    return {
      title:`[${ch.label || ch.channel}] ${parent.title}`.slice(0,80),
      description:parent.description,
      acceptance_criteria:parent.acceptance_criteria,
      lead:parent.lead,
      assignee:ch.assignee,
      repository:null,
      task_type:'image',
      spec:childSpec,
      auto_approve:autoApproveChildren
    }
  })

  const prevStatus=parent.status
  const prevAssignee=parent.assignee
  const prevQuota=parent.quota_account_id
  const priorChildIds=new Set(ledger.children(parentId).map(c=>c.id))

  ledger.tx(()=>ledger.split(parentId,childDefs,actor))
  const createdChildren=ledger.children(parentId)
    .filter(c=>!priorChildIds.has(c.id))
    .map(c=>ledger.task(c.id))

  try {
    for(const child of createdChildren) {
      const copied=copyParentInputsToChild(parentId,child.id)
      if(copied.length) {
        ledger.tx(()=>{
          const cur=ledger.task(child.id)
          const nextSpec={...(cur.spec || {})}
          const rasterCopied=copied.filter(p=>/\.(png|jpe?g|webp)$/i.test(p))
          if(rasterCopied.length) {
            const preferredRef=parent.spec?.reference_image && rasterCopied.includes(parent.spec.reference_image)
              ? parent.spec.reference_image
              : rasterCopied[0]
            nextSpec.reference_image=preferredRef
            nextSpec.reference_images=rasterCopied
          }
          if(Array.isArray(parent.spec?.input_files)) {
            const copiedSet=new Set(copied)
            const childInputsMeta=parent.spec.input_files.filter(f=>f && copiedSet.has(f.path))
            if(childInputsMeta.length) nextSpec.input_files=childInputsMeta
          }
          const nextArtifacts=[...new Set([...(cur.artifacts || []),...copied])].sort()
          ledger.db.prepare('UPDATE tasks SET spec_json=?,artifacts=? WHERE id=?')
            .run(JSON.stringify(nextSpec),JSON.stringify(nextArtifacts),child.id)
          ledger.event(child.id,'hub','继承参考图',copied.join(', '))
        })
      }
    }
  } catch(err) {
    try {
      ledger.tx(()=>{
        for(const child of createdChildren) {
          ledger.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(child.id)
          ledger.db.prepare('DELETE FROM task_events WHERE task_id=?').run(child.id)
          ledger.db.prepare('DELETE FROM tasks WHERE id=?').run(child.id)
        }
        ledger.db.prepare('UPDATE tasks SET status=?,assignee=?,quota_account_id=? WHERE id=?')
          .run(prevStatus,prevAssignee,prevQuota,parentId)
        ledger.event(parentId,'hub','扇出回滚',err.message || '参考图拷贝失败，已回滚子任务')
      })
    } catch {}
    for(const child of createdChildren) {
      try {fs.rmSync(path.join(fs.realpathSync(root),'workspaces',child.id),{recursive:true,force:true})} catch {}
    }
    throw err
  }

  const startNow=data.start_now!==false
  const dispatched=[]
  let aliceDirty=false
  for(const child of createdChildren) {
    const chName=child.spec?.channel || child.assignee
    const variant=child.spec?.variant || null
    if(startNow) {
      try {
        const started=dispatcher.start(child.id)
        dispatched.push({
          task_id:child.id,
          channel:chName,
          variant,
          assignee:child.assignee,
          dispatched:true,
          status:started.status,
          queued:started.waiting_on==='排队中'
        })
        if(child.assignee==='alice') {
          mailbox.mark(child.id)
          aliceDirty=true
        }
      } catch(err) {
        dispatched.push({
          task_id:child.id,
          channel:chName,
          variant,
          assignee:child.assignee,
          dispatched:false,
          status:ledger.task(child.id).status,
          error:err.message,
          ...(err.code ? {code:err.code} : {})
        })
      }
    } else if(child.assignee==='alice') {
      mailbox.mark(child.id)
      aliceDirty=true
    }
  }
  if(aliceDirty) mailbox.poll()

  const freshChildren=createdChildren.map(c=>{
    const v=dispatcher.view(ledger.task(c.id))
    return {...v,channel:v.spec?.channel || v.assignee,variant:v.spec?.variant || null}
  })
  return {
    ok:true,
    parent_id:parentId,
    task:taskDetailView(ledger.task(parentId)),
    children:freshChildren,
    dispatched
  }
}

const handleV2Route=createV2Router({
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
  hubVersion:MCP_SERVER_INFO.version
})

const isCanonicalLiveHubRoot=path.resolve(root)===path.resolve(repoRoot,'hub') && process.env.JARVIS_ISOLATED_BOOT_DRILL!=='1'
const jarvisRuntime=createJarvisRuntime({
  db:ledger.db,
  rootDir:root,
  epoch:bootEpoch,
  cfg,
  hubLedger:ledger,
  hubDispatcher:dispatcher,
  quotaSamples,
  anomalyDigest,
  anomalyNotify,
  autoImportStandingMemories:isCanonicalLiveHubRoot && !uiSmoke && cfg?.jarvisMemory?.autoImportStanding!==false,
  redactText:text=>redact(text,cfg),
  collectDecisionInboxInputs:async ({fresh=false}={})=>{
    const {taskViews,taskWatchdog,healthSnapshot}=await collectAnomalyDigestInputs({fresh})
    const anomalyDigestSnapshot=await evaluateHubAnomalyDigest({
      commit:false,
      fresh,
      taskViews,
      taskWatchdog,
      healthSnapshot
    })
    return {
      taskViews,
      anomalyDigestSnapshot,
      backlogThresholds:dispatcher.policy()?.anomalyDigest?.backlogAging || null
    }
  }
})
const handleJarvisRoute=createJarvisRouter({
  runtime:jarvisRuntime,
  readOnlyAuthorized,
  execAuthorized,
  sameOriginWrite,
  requestActor,
  body
})

async function route(req,res) {
  const url=new URL(req.url,'http://localhost')
  const v2Res=await handleV2Route(req,res,url)
  if(v2Res!==V2_NOT_HANDLED) return v2Res
  const jarvisRes=await handleJarvisRoute(req,res,url)
  if(jarvisRes===JARVIS_STREAMED) return STREAMED
  if(jarvisRes!==JARVIS_NOT_HANDLED) return jarvisRes

  // Session & Pairing APIs (pair once like mobile App, or read-only viewer)
  if(url.pathname==='/api/console/me' && req.method==='GET') {
    const dotAuth=isDotAuthorized(req)
    const mode=dotAuth || hasExecCookie(req) || authorized(req) ? 'exec' : (hasRoCookie(req) || authorized(req,cfg.readOnlyToken) ? 'readonly' : null)
    const meta=buildMeta()
    if(!mode) {
      return {
        authenticated:false,
        mode:null,
        build:{
          head:meta.head,
          disk_head:meta.disk_head,
          reload_needed:meta.reload_needed
        }
      }
    }
    return {authenticated:true,mode,labels:configuredIdentityLabels,...(dotAuth ? {actor:'dot',scopes:['*']} : {}),build:meta}
  }
  if(url.pathname==='/api/console/reload' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return reloader.trigger({reason:data.reason || '手动触发平滑热重载',mode:data.mode || 'drain_restart'})
  }
  if(url.pathname==='/api/console/quarantine' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    return {quarantined_today:listTodayQuarantined(ledger.db)}
  }
  if(url.pathname==='/api/console/breakers' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    return {breakers:dispatcher.breakerStatus()}
  }
  if(url.pathname==='/api/console/audit' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const limit=Number(url.searchParams.get('limit')) || 200
    return {entries:ledger.auditEvents({taskId:url.searchParams.get('task_id') || null,since:url.searchParams.get('since') || null,limit})}
  }
  if(url.pathname==='/api/console/quarantine/clear' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const provider=typeof data.provider==='string' && data.provider.trim() ? data.provider.trim() : null
    const model=typeof data.model==='string' && data.model.trim() ? data.model.trim() : null
    const remaining=clearDailyQuarantine(ledger.db,{provider,model})
    return {ok:true,quarantined_today:remaining,board:dispatcher.dashboard()}
  }
  if(url.pathname==='/api/console/rsi' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const rawDays=url.searchParams.get('days')
    const report=generateRsiReport(ledger,{dispatcher,cfg,days:rawDays===null?7:rawDays,hubRoot:root})
    const serialized=JSON.stringify(report)
    if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
      fail('RSI 自检数据未通过脱敏校验',503)
    }
    const {generated_at:_ga,window:win,...stableBody}=report
    const stableKey=JSON.stringify({days:win?.days,since_day:win?.since_day,until_day:win?.until_day,...stableBody})
    res.setHeader('ETag',`"${createHash('sha1').update(stableKey).digest('base64url').slice(0,22)}"`)
    return report
  }
  if(url.pathname==='/api/console/rsi/create-task' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return createRsiProposalTask(ledger,data,{actor:requestActor(req),dispatcher,cfg,hubRoot:root})
  }
  if(url.pathname==='/api/console/secretary/brief') {
    if(req.method==='GET') {
      if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
      const rawDays=url.searchParams.get('days')
      const brief=buildSecretaryBrief(ledger,{dispatcher,cfg,sweep,days:rawDays===null?7:rawDays,hubRoot:root})
      const payload={ok:true,brief,feishu_configured:Boolean(sweepNotify || anomalyNotify?.enabled),notified:false,notify_status:'skipped',channel:null}
      const serialized=JSON.stringify(payload)
      if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
        fail('秘书简报未通过脱敏校验',503)
      }
      return payload
    }
    if(req.method==='POST') {
      if(!sameOriginWrite(req)) fail('来源不允许',403)
      if(!execAuthorized(req)) fail('需要配对执行权限',401)
      const data=await body(req)
      const payload=await sendSecretaryBrief(ledger,{
        dispatcher,
        cfg,
        sweep,
        sweepNotify,
        anomalyNotify,
        notify:data.notify===true,
        days:data.days===undefined?7:data.days,
        hubRoot:root
      })
      const serialized=JSON.stringify(payload)
      if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
        fail('秘书简报未通过脱敏校验',503)
      }
      return payload
    }
    fail('接口仅支持 GET 或 POST',405)
  }
  if(url.pathname==='/api/anomalies/digest') {
    if(req.method==='GET') {
      if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
      const fresh=url.searchParams.get('fresh')==='1'
      return await evaluateHubAnomalyDigest({commit:false,fresh})
    }
    if(req.method==='POST') {
      if(!sameOriginWrite(req)) fail('来源不允许',403)
      if(!execAuthorized(req)) fail('需要配对执行权限',401)
      const data=await body(req)
      if(data.dry_run!==undefined && typeof data.dry_run!=='boolean') fail('dry_run 需要布尔值')
      if(data.fresh!==undefined && typeof data.fresh!=='boolean') fail('fresh 需要布尔值')
      if(data.idempotency_key!==undefined && data.idempotency_key!==null && typeof data.idempotency_key!=='string') {
        fail('idempotency_key 需要字符串')
      }
      const idempotencyKey=typeof data.idempotency_key==='string' && data.idempotency_key.trim()
        ? data.idempotency_key.trim()
        : null
      if(idempotencyKey && idempotencyKey.length>128) fail('idempotency_key 长度不能超过 128')
      return await evaluateHubAnomalyDigest({
        commit:data.dry_run!==true,
        fresh:data.fresh===true,
        idempotencyKey
      })
    }
    fail('接口仅支持 GET 或 POST',405)
  }
  if(url.pathname==='/api/console/session') {
    if(req.method!=='POST') fail('登录接口仅接受 POST',405)
    if(!sameOriginWrite(req) || !req.headers.origin) fail('来源不允许',403)
    assertAuthRateLimit(req)
    const data=await body(req)
    const supplied=typeof data.token==='string' ? data.token.trim() : ''
    if(safeEqual(cfg.token,supplied) || (cfg.dotToken && safeEqual(cfg.dotToken,supplied))) {
      recordAuthAttempt(req,true)
      const isDot=Boolean(cfg.dotToken && safeEqual(cfg.dotToken,supplied))
      res.setHeader('Set-Cookie',[
        makeCookie(portExecCookieName(),execSecret,sessionMaxAge),
        makeCookie(portRoCookieName(),roSecret,sessionMaxAge),
        makeCookie(execCookieName,execSecret,sessionMaxAge),
        makeCookie(roCookieName,roSecret,sessionMaxAge)
      ])
      return {ok:true,mode:'exec',...(isDot ? {actor:'dot',scopes:['*']} : {})}
    }
    if(safeEqual(cfg.readOnlyToken,supplied)) {
      recordAuthAttempt(req,true)
      res.setHeader('Set-Cookie',[
        makeCookie(portExecCookieName(),'',0),
        makeCookie(portRoCookieName(),roSecret,sessionMaxAge),
        makeCookie(execCookieName,'',0),
        makeCookie(roCookieName,roSecret,sessionMaxAge)
      ])
      return {ok:true,mode:'readonly'}
    }
    recordAuthAttempt(req,false)
    fail('配对口令或只读令牌无效',401)
  }
  if(url.pathname==='/api/dashboard/session') {
    if(req.method!=='POST') fail('登录接口仅接受 POST',405)
    if(!req.headers.origin || !sameOriginWrite(req)) fail('来源不允许',403)
    assertAuthRateLimit(req)
    const data=await body(req)
    const supplied=typeof data.token==='string' ? data.token.trim() : ''
    if(!safeEqual(cfg.readOnlyToken,supplied)) {
      recordAuthAttempt(req,false)
      fail('看板只读令牌无效',401)
    }
    recordAuthAttempt(req,true)
    res.setHeader('Set-Cookie',makeCookie(roCookieName,roSecret,sessionMaxAge))
    return {ok:true}
  }
  if(url.pathname==='/api/dashboard/logout') {
    if(req.method!=='POST') fail('退出接口仅接受 POST',405)
    if(!req.headers.origin || !sameOriginWrite(req)) fail('来源不允许',403)
    const hadPortCookies=Boolean(cookieValue(req,portRoCookieName()) || cookieValue(req,portExecCookieName()))
    res.setHeader('Set-Cookie',hasExecCookie(req)
      ? [
          makeCookie(roCookieName,'',0),
          makeCookie(execCookieName,'',0),
          ...(hadPortCookies ? [makeCookie(portRoCookieName(),'',0),makeCookie(portExecCookieName(),'',0)] : [])
        ]
      : (hadPortCookies
          ? [makeCookie(roCookieName,'',0),makeCookie(portRoCookieName(),'',0)]
          : makeCookie(roCookieName,'',0)))
    return {ok:true}
  }

  // Smart Sweep APIs
  if(sweep && url.pathname==='/api/dashboard/sweep' && req.method==='GET') {
    if(!readOnlyAuthorized(req)) fail('需要看板只读令牌',401)
    return sweep.latest()
  }
  if(sweep && ['/api/dashboard/sweep/prepare','/api/dashboard/sweep/confirm'].includes(url.pathname)) {
    if(req.method!=='POST') fail('巡检确认仅接受 POST',405)
    const dotAuth=isDotAuthorized(req)
    const origin=req.headers.origin
    const effOrigin=dotAuth ? (origin || `http://${req.headers.host || '127.0.0.1:'+(cfg.port || 42861)}`) : origin
    if(!dotAuth && (!origin || !allowedOrigin(req) || origin!==`http://${req.headers.host}`)) fail('来源不允许',403)
    if(!authorized(req) && !hasExecCookie(req)) fail('需要执行令牌',401)
    const data=await body(req)
    const args=[data.sweep_run_id,data.task_id,effOrigin]
    return url.pathname.endsWith('/prepare') ? sweep.prepare(...args) : sweep.confirm(...args,data.nonce)
  }
  if(sweep && url.pathname==='/api/console/sweep/execute' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return sweep.executeDirect(data)
  }
  if(sweep && url.pathname==='/api/console/sweep/poll' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    await dispatcher.source.refresh()
    sweep.poll({force:true})
    return sweep.latest()
  }
  if(sweep && url.pathname==='/api/console/sweep/auto' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return sweep.setAutoEnabled(Boolean(data.enabled))
  }
  if(sweep && url.pathname==='/api/console/sweep/recover' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return sweep.recoverBreaker({enableAuto:Boolean(data.enableAuto)})
  }
  if(sweep && url.pathname==='/api/console/sweep/ignore' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    return sweep.ignore(data)
  }

  // Live Quota API Refresh & Re-login Helper (User Point 5)
  if(url.pathname==='/api/console/quotas/refresh' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const data=await body(req)
    const provider=typeof data.provider==='string' && /^[\w-]+$/.test(data.provider) ? data.provider : null
    await dispatcher.source.refresh({force:true,provider})
    const board=dispatcher.dashboard()
    const serialized=JSON.stringify(board)
    if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
      fail('额度数据未通过脱敏校验',503)
    }
    return board
  }
  if(url.pathname==='/api/console/quotas/relogin' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const provider=typeof data.provider==='string' && /^[\w-]+$/.test(data.provider) ? data.provider : null
    if(!provider) fail('provider 参数无效')
    let openedApp=false
    if(data.open_app===true && process.platform==='darwin' && fs.existsSync('/Applications/magpie.app')) {
      try {
        const child=spawn('open',['-a','/Applications/magpie.app'],{detached:true,stdio:'ignore'})
        child.unref()
        openedApp=true
      } catch {}
    }
    return {
      ok:true,
      provider,
      opened_app:openedApp,
      command:reloginCommandFor(provider)
    }
  }

  // Quota Reset Webhook (v2.2 §3.3)
  if(url.pathname==='/api/quota-events/reset' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要执行令牌',401)
    if(!sweep) fail('智能巡检未启用',404)
    const data=await body(req)
    return sweep.recordResetEvent(data)
  }

  // Android OTA In-App Update Metadata & Streaming APK Download
  if(url.pathname==='/api/app/update' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要配对鉴权',401)
    return {update:publicAndroidUpdate({hubRoot:root,apkDir:cfg.apkDir})}
  }
  if(url.pathname==='/api/app/apk' && (req.method==='GET' || req.method==='HEAD')) {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要配对鉴权',401)
    const rel=resolveAndroidRelease({hubRoot:root,apkDir:cfg.apkDir})
    if(!rel) fail('当前尚未生成可用的安卓安装包',404,'apk_not_found')
    res.writeHead(200,{
      'Content-Type':'application/vnd.android.package-archive',
      'Content-Length':String(rel.size_bytes),
      'Content-Disposition':`attachment; filename="${rel.file_name}"`,
      'X-APK-Version-Code':String(rel.version_code),
      'X-APK-Version-Name':rel.version_name,
      'X-APK-SHA256':rel.sha256,
      'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff',
      'X-Agent-Console':'1'
    })
    if(req.method==='HEAD') {res.end(); return STREAMED}
    await new Promise((resolve,reject)=>{
      const stream=fs.createReadStream(rel.apk_path)
      stream.on('error',reject)
      res.on('close',()=>{stream.destroy(); resolve()})
      stream.on('end',resolve)
      stream.pipe(res)
    })
    return STREAMED
  }

  // External Real Assets Ledger APIs (Step 1)
  if(url.pathname==='/api/assets' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const cbCfg=resolveCloudbaseConfig()
    const forceProbe=url.searchParams.get('refresh')==='1'
    const bridge=uiSmoke ? {available:false} : await cachedCloudbaseBridgeProbe(cbCfg.port,forceProbe)
    const includeExpired=url.searchParams.get('include_expired')==='1'
    const allAssets=listExternalAssets(ledger.db,{includeExpired:true})
    const visibleAssets=includeExpired ? allAssets : listExternalAssets(ledger.db,{includeExpired:false})
    const payload={
      assets:visibleAssets,
      filtered_expired_count:Math.max(0,allAssets.length-visibleAssets.length),
      bridge,
      pending_compensations:listAssetCompensations(ledger.db,{status:'pending'})
    }
    const serialized=JSON.stringify(payload)
    const forbidden=[cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret,cbCfg.localKey].filter(Boolean)
    if(secretPattern.test(serialized) || forbidden.some(value=>serialized.includes(value))) {
      fail('外部资产数据未通过脱敏校验',503)
    }
    return payload
  }
  if(url.pathname==='/api/assets/update' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const asset=updateExternalAsset(ledger.db,data.id,data)
    invalidateCloudbaseBridgeCache()
    return {ok:true,asset,assets:listExternalAssets(ledger.db)}
  }
  if(url.pathname==='/api/assets/register' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const asset=registerExternalAsset(ledger.db,data)
    invalidateCloudbaseBridgeCache()
    return {ok:true,asset,assets:listExternalAssets(ledger.db)}
  }
  if(url.pathname==='/api/assets' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const exists=data?.id && ledger.db.prepare('SELECT id FROM external_assets WHERE id=?').get(String(data.id).trim())
    const asset=exists ? updateExternalAsset(ledger.db,data.id,data) : registerExternalAsset(ledger.db,data)
    invalidateCloudbaseBridgeCache()
    return {ok:true,asset,assets:listExternalAssets(ledger.db)}
  }
  if(url.pathname==='/api/assets/delete' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const resDel=deleteExternalAsset(ledger.db,data.id)
    invalidateCloudbaseBridgeCache()
    return {ok:true,...resDel,assets:listExternalAssets(ledger.db)}
  }
  if(url.pathname==='/api/console/onboarding' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const payload=inspectOnboardingStatus({
      cfg,
      root,
      ledger,
      dispatcher,
      source:dispatcher.source,
      nodes:dispatcher.nodes,
      repoRootHint:repoRoot
    })
    const serialized=JSON.stringify(payload)
    const scrubbedPlaceholder=serialized.replaceAll('Bearer <CONSOLE_TOKEN>','')
    const forbidden=[cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret,cfg?.directProvider?.apiKey].filter(Boolean)
    if(secretPattern.test(scrubbedPlaceholder) || forbidden.some(value=>serialized.includes(value))) {
      fail('接入诊断报告未通过脱敏校验',503)
    }
    return payload
  }
  if(url.pathname==='/api/plugins' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    return {
      ok:true,
      agents:ledger.plugins.allVisibleAgents(),
      custom_agents:ledger.plugins.listCustomAgents({includeDisabled:true}),
      disabled_builtins:[...ledger.plugins.disabledBuiltinSet()],
      components:ledger.plugins.componentOverrides(),
      quota_accounts:ledger.quotas()
    }
  }
  if(url.pathname==='/api/plugins/agents' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const agent=ledger.plugins.upsertAgent(data)
    return {ok:true,agent,agents:ledger.plugins.allVisibleAgents()}
  }
  if(url.pathname==='/api/plugins/agents/delete' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const removed=ledger.plugins.removeAgent(data.id)
    return {ok:true,...removed,agents:ledger.plugins.allVisibleAgents()}
  }
  if(url.pathname==='/api/plugins/components' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    if(Array.isArray(data.disabled_agents)) {
      ledger.plugins.setDisabledBuiltins(data.disabled_agents)
    }
    if(data.components && typeof data.components==='object' && !Array.isArray(data.components)) {
      ledger.plugins.updateComponentOverrides(data.components)
    }
    return {
      ok:true,
      disabled_builtins:[...ledger.plugins.disabledBuiltinSet()],
      components:ledger.plugins.componentOverrides(),
      agents:ledger.plugins.allVisibleAgents()
    }
  }
  if(url.pathname==='/api/quotas/accounts' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const account=ledger.tx(()=>ledger.upsertQuotaAccount(data))
    return {ok:true,account,quotas:ledger.quotas()}
  }
  if(url.pathname==='/api/quotas/accounts/delete' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const deleted=ledger.tx(()=>ledger.deleteQuotaAccount(data.id))
    return {ok:true,...deleted,quotas:ledger.quotas()}
  }
  if(url.pathname==='/api/agent/claim' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要执行令牌',401)
    const data=await body(req)
    const actor=data.actor || requestActor(req,'mcp')
    return dispatcher.claimAgentTask(data.task_id || '',{assignee:data.assignee,actor})
  }
  if(url.pathname==='/mcp') {
    if(req.method==='GET') {
      if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
      return {
        ok:true,
        protocol:'mcp-streamable-http',
        server:MCP_SERVER_INFO,
        tools_count:MCP_TOOLS.length,
        prompts_count:MCP_PROMPTS.length,
        resources_count:MCP_RESOURCES.length
      }
    }
    if(req.method!=='POST') fail('MCP 接口仅支持 GET 或 POST',405)
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要执行令牌',401)
    const rpcBody=await body(req,4*1024*1024)
    const mcpActor=requestActor(req,'mcp')
    const inProcessCallApi=async({method='GET',path:reqPath='/health',query=null,body:reqBody=undefined})=>{
      const upper=String(method || 'GET').toUpperCase()
      const cleanP=reqPath.startsWith('/') ? reqPath : `/${reqPath}`
      const u=new URL(cleanP,`http://127.0.0.1:${cfg.port}`)
      if(query && typeof query==='object') {
        for(const [k,v] of Object.entries(query)) {
          if(v!==undefined && v!==null && v!=='') u.searchParams.set(k,String(v))
        }
      }
      const chunks=reqBody!==undefined && upper!=='GET' && upper!=='HEAD'
        ? [Buffer.from(typeof reqBody==='string' ? reqBody : JSON.stringify(reqBody),'utf8')]
        : []
      const fakeReq=Readable.from(chunks)
      fakeReq.method=upper
      fakeReq.url=u.pathname+u.search
      fakeReq.headers={
        host:`127.0.0.1:${cfg.port}`,
        authorization:`Bearer ${cfg.token}`,
        'x-console-actor':mcpActor,
        ...(chunks.length ? {'content-type':'application/json'} : {})
      }
      const fakeRes={
        headersSent:false,
        setHeader() {},
        writeHead() {this.headersSent=true},
        end() {}
      }
      try {
        const out=await route(fakeReq,fakeRes)
        return {status:200,data:out}
      } catch(e) {
        const err=new Error(e.message || 'MCP internal route error')
        err.status=e.status || 500
        err.code=e.code || null
        err.response={error:err.message,...(err.code ? {code:err.code} : {})}
        throw err
      }
    }
    if(Array.isArray(rpcBody)) {
      const responses=(await Promise.all(rpcBody.map(item=>handleJsonRpcMessage(item,{callApi:inProcessCallApi})))).filter(Boolean)
      return responses
    }
    const single=await handleJsonRpcMessage(rpcBody,{callApi:inProcessCallApi})
    if(single===null) {
      res.writeHead(202,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
      res.end(JSON.stringify({accepted:true}))
      return STREAMED
    }
    return single
  }
  if(url.pathname==='/api/assets/compensate' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    let target=data.id || null
    let compFilePath=null
    if(!target && typeof data.task_id==='string' && data.task_id.trim()) {
      const taskId=data.task_id.trim()
      ledger.task(taskId)
      const pendingByTask=listAssetCompensations(ledger.db,{status:'pending'}).find(c=>c.task_id===taskId)
      const baseRoot=fs.realpathSync(root)
      const ws=path.join(baseRoot,'workspaces',taskId)
      const candidate=path.resolve(ws,'LEDGER_COMPENSATION.json')
      if(candidate.startsWith(ws+path.sep) && fs.existsSync(candidate) && fs.realpathSync(candidate)===candidate) {
        compFilePath=candidate
      }
      if(pendingByTask) {
        target=pendingByTask.id
      } else if(compFilePath) {
        try {target=JSON.parse(fs.readFileSync(compFilePath,'utf8'))}
        catch {fail('任务待补偿记录文件格式无效',400)}
      } else {
        fail('未找到该任务的待补偿记录',404,'E_NOT_FOUND')
      }
    } else if(data.id && data.asset_id && data.delta_used!==undefined) {
      target={
        id:data.id,
        asset_id:data.asset_id,
        delta_used:data.delta_used,
        task_id:data.task_id || null,
        run_id:data.run_id || null,
        error_message:data.error_message || '',
        note:data.note || ''
      }
    }
    const resComp=compensateExternalAsset(ledger.db,target,{note:data.note})
    const syncTaskId=resComp.compensation?.task_id
    if(!compFilePath && syncTaskId) {
      try {
        const baseRoot=fs.realpathSync(root)
        const ws=path.join(baseRoot,'workspaces',syncTaskId)
        const candidate=path.resolve(ws,'LEDGER_COMPENSATION.json')
        if(candidate.startsWith(ws+path.sep) && fs.existsSync(candidate) && fs.realpathSync(candidate)===candidate) {
          compFilePath=candidate
        }
      } catch {}
    }
    if(compFilePath && resComp.compensation) {
      try {
        const existing=JSON.parse(fs.readFileSync(compFilePath,'utf8'))
        fs.writeFileSync(compFilePath,JSON.stringify({
          ...existing,
          status:resComp.compensation.status,
          resolved_at:resComp.compensation.resolved_at
        },null,2)+'\n',{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
      } catch {}
    }
    return {
      ok:true,
      ...resComp,
      assets:listExternalAssets(ledger.db),
      pending_compensations:listAssetCompensations(ledger.db,{status:'pending'})
    }
  }

  // Multi-channel Image Routing API (Step 2)
  if(url.pathname==='/api/image-routes' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const strategy=url.searchParams.get('strategy') || 'quota_first'
    const rawCount=url.searchParams.get('count')
    const rawChannels=url.searchParams.get('channels')
    const requestedChannels=rawChannels ? rawChannels.split(',').map(s=>s.trim()).filter(Boolean) : []
    const assets=listExternalAssets(ledger.db)
    return recommendImageChannels(assets,{
      strategy,
      requestedChannels,
      ...(rawCount!==null && rawCount!=='' ? {count:rawCount} : {})
    })
  }

  // Model Catalog API for Manual Model Assignment & Active Default Display
  if(url.pathname==='/api/models/catalog' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const catalog=dispatcher.modelCatalog()
    if(secretPattern.test(JSON.stringify(catalog))) fail('模型目录未通过脱敏校验',503)
    return catalog
  }

  // Local Projects Dropdown API (User Point 4)
  if(url.pathname==='/api/projects' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const force=url.searchParams.get('refresh')==='1'
    return {projects:await scanProjectsAsync({roots:cfg.projectRoots,force})}
  }

  // Execution Nodes Registry, 3-Stage Health Gate, Worker Callbacks & Dual-Dimension Usage Matrix (v0.10.0)
  if(url.pathname==='/api/nodes' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    if(url.searchParams.get('refresh')==='1') {
      await dispatcher.nodes.probeNode('win').catch(()=>{})
    }
    return {
      nodes:dispatcher.nodes.list(),
      default_win_ip:dispatcher.nodes.winConfig().tailscale_ip
    }
  }
  if(url.pathname==='/api/usage/matrix' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    const includeEntries=url.searchParams.get('include_entries')==='1'
    const entriesLimit=Number(url.searchParams.get('limit')) || 50
    return dispatcher.nodes.usageMatrix({includeEntries,entriesLimit})
  }
  if(url.pathname.startsWith('/api/nodes/')) {
    const nParts=url.pathname.slice('/api/nodes/'.length).split('/').filter(Boolean)
    const [nodeId,subAction,taskId,taskAction]=nParts
    if(nParts.length===2 && subAction==='health' && req.method==='GET') {
      if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
      if(url.searchParams.get('refresh')==='1' && nodeId!=='mac') {
        await dispatcher.nodes.probeNode(nodeId).catch(()=>{})
      }
      const targetAgent=url.searchParams.get('agent') || null
      return {
        node:dispatcher.nodes.get(nodeId),
        readiness:dispatcher.nodes.checkDispatchReadiness(nodeId,targetAgent)
      }
    }
    if(nParts.length===2 && subAction==='heartbeat' && req.method==='POST') {
      if(!sameOriginWrite(req)) fail('来源不允许',403)
      if(!execAuthorized(req)) fail('需要执行令牌',401)
      const data=await body(req,256*1024)
      const node=dispatcher.nodes.recordHeartbeat(nodeId,data)
      if(node.statusChanged) {
        stream.broadcast({event:'node_status',node_id:node.id,status:node.status,online:node.online,ts:new Date().toISOString()})
        try {
          const curSeq=wsV2.currentSeq()
          wsV2.publish('resync_required',{
            reason:'manual_resync',
            requested_since:null,
            requested_epoch:null,
            current_epoch:wsV2.bootEpoch,
            oldest_available_seq:0,
            latest_seq:curSeq+1
          })
        } catch {}
      }
      void dispatcher.reconcileRemoteRuns().catch(()=>{})
      void Promise.resolve(dispatcher.drainQueue()).catch(()=>{})
      return {ok:true,server_ts:new Date().toISOString(),node,policy:dispatcher.policy()}
    }
    if(nParts.length===4 && subAction==='tasks' && taskId && req.method==='POST') {
      if(!sameOriginWrite(req)) fail('来源不允许',403)
      if(!execAuthorized(req)) fail('需要执行令牌',401)
      if(taskAction==='progress') {
        const data=await body(req,512*1024)
        return dispatcher.acceptNodeProgress(nodeId,taskId,data)
      }
      if(taskAction==='artifacts') {
        const data=await body(req,32*1024*1024)
        return dispatcher.acceptNodeArtifacts(nodeId,taskId,data)
      }
      if(taskAction==='complete') {
        const data=await body(req,16*1024*1024)
        return dispatcher.acceptNodeCompletion(nodeId,taskId,data)
      }
      if(taskAction==='release-status') {
        const data=await body(req,32*1024*1024)
        return dispatcher.acceptNodeReleaseStatus(nodeId,taskId,data)
      }
    }
  }

  // Single-Source Policy API (v2.2 §3.4)
  if(url.pathname==='/api/policy' && req.method==='GET') {
    if(!readOnlyAuthorized(req) && !execAuthorized(req)) fail('需要鉴权',401)
    return {policy:loadQuotaPolicy(root,cfg),changes:listPolicyChanges(ledger.db,20)}
  }
  if(url.pathname==='/api/policy' && req.method==='POST') {
    if(!sameOriginWrite(req)) fail('来源不允许',403)
    if(!execAuthorized(req)) fail('需要配对执行权限',401)
    const data=await body(req)
    const next=updateQuotaPolicy(root,ledger.db,data.patch || data,{actor:requestActor(req),summary:data.summary || '更新调度与额度策略'})
    anomalyDigestConsumer.reschedule()
    return {policy:next,changes:listPolicyChanges(ledger.db,20)}
  }

  // Read-Only Process Visibility Task APIs (v2.2 §1.1)
  if(url.pathname.startsWith('/api/dashboard/tasks') && (req.method==='GET' || req.method==='HEAD')) {
    if(!readOnlyAuthorized(req)) fail('需要看板只读令牌',401)
    const sub=url.pathname.slice('/api/dashboard/tasks'.length).split('/').filter(Boolean)
    if(req.method==='HEAD' && !['raw','download'].includes(sub[1])) fail('接口不存在',405)
    if(sub.length===0) {
      const items=dispatcher.views(ledger.list())
      const stalledOnly=['1','true','yes'].includes(String(url.searchParams.get('stalled') || '').toLowerCase())
      const filtered=stalledOnly ? items.filter(t=>t.watchdog?.stalled===true) : items
      const out={tasks:filtered.map(readOnlyTaskView)}
      if(items._memoStamp) {
        Object.defineProperty(out,'_memoStamp',{value:`${stalledOnly ? 'ro-stalled' : 'ro'}:${items._memoStamp}`,enumerable:false})
      }
      return out
    }
    const [tid,taction]=sub
    const t=ledger.task(tid)
    if(!taction) return taskDetailView(t,{redactText:true})
    if(taction==='events') return ledger.events(tid)
    if(taction==='collaboration') return collaboration.view(tid)
    if(taction==='output') return output(t,cfg)
    if(taction==='artifact') return artifact(t,url.searchParams.get('name'),cfg)
    if(taction==='raw') return sendRawImage(req,res,t,url.searchParams.get('name'),url.searchParams.get('thumb')==='1')
    if(taction==='download') return sendTaskDownload(req,res,t,url.searchParams.get('name'))
    if(taction==='manifest') return dispatcher.manifestDetailAsync(tid)
    if(taction==='diff') return dispatcher.diffDetail(tid)
    if(taction==='archives') return taskArchivesView(tid)
    if(taction==='evaluations') return taskEvaluationsView(tid,{redactText:true})
    if(taction==='canvas-handoff') return taskCanvasHandoffView(req,tid,{redactText:true})
    fail('接口不存在',404)
  }

  if(url.pathname==='/api/routing/recommend') {
    if(!readOnlyAuthorized(req)) fail('需要只读令牌',401)
    if(req.method!=='GET') fail('推荐接口仅接受 GET',405)
    if(cfg.phase2?.agyEnabled===true && !dispatcher.source.live.length) await dispatcher.source.refresh()
    const advice=dispatcher.routingAdvice()
    if(secretPattern.test(JSON.stringify(advice))) fail('路由数据未通过脱敏校验',503)
    return advice
  }
  if(req.method==='GET' && url.pathname==='/api/quotas/live') {
    if(!readOnlyAuthorized(req)) fail('需要看板只读令牌',401)
    if(!uiSmoke && typeof dispatcher.source?.refresh==='function') {
      const throttleMs=dispatcher.source.liveThrottleMs ?? 3000
      const staleLive=Date.now()-(dispatcher.source.liveUpdatedAt || 0)>=throttleMs
      if(staleLive) {
        if(dispatcher.source.useGatewayHttp) {
          await Promise.race([
            dispatcher.source.refresh({liveOnly:true}).catch(()=>{}),
            new Promise(r=>setTimeout(r,800))
          ])
        } else {
          void dispatcher.source.refresh({liveOnly:true}).catch(()=>{})
        }
      }
    }
    const data=dispatcher.dashboard()
    const serialized=JSON.stringify(data)
    if(secretPattern.test(serialized) || [cfg.token,cfg.readOnlyToken,cfg.dotToken,roSecret,execSecret].filter(Boolean).some(value=>serialized.includes(value))) {
      fail('额度数据未通过脱敏校验',503)
    }
    return data
  }

  // Primary Execution & Task APIs (Android Bearer OR paired Web Console exec cookie)
  if((req.method==='POST' || req.method==='DELETE') && !sameOriginWrite(req)) fail('来源不允许',403)
  if(!execAuthorized(req)) fail('配对令牌无效',401)
  const parts=url.pathname.split('/').filter(Boolean)
  const [resource,id,action]=parts
  const get=req.method==='GET', post=req.method==='POST', del=req.method==='DELETE'
  if(post && (url.pathname==='/api/console/tasks/normalize-titles' ||
     (parts.length===3 && resource==='tasks' && action==='normalize-title'))) {
    if(req.headers.origin!==undefined && (!allowedOrigin(req) || req.headers.origin!==`http://${req.headers.host}`)) fail('来源不允许',403)
    const data=await body(req)
    if(data.force!==undefined && typeof data.force!=='boolean') fail('force 需要布尔值')
    const options={actor:requestActor(req),force:data.force===true}
    return resource==='tasks' ? normalizeTitle(dispatcher,id,options) : normalizeTitles(dispatcher,data.ids,options)
  }
  if(parts.length===1) {
    if(post && resource==='wake') {
      mailbox.poll()
      await Promise.all([
        dispatcher.source.refresh(),
        cfg.phase2?.agyEnabled===true ? dispatcher.refreshAgyHealth({force:true}).catch(()=>{}) : Promise.resolve()
      ])
      await syncTail()
      void dispatcher.nodes.probeNode('win').then(()=>dispatcher.drainQueue()).catch(()=>{})
    }
    if((post && resource==='wake') || (get && resource==='health')) {
      if(cfg.phase2?.agyEnabled===true && !dispatcher.source.live.length) void Promise.resolve(dispatcher.source.refresh()).catch(()=>{})
      const androidUpdate=publicAndroidUpdate({hubRoot:root,apkDir:cfg.apkDir})
      const fresh=post || url.searchParams.get('fresh')==='1'
      const views=dispatcher.views(ledger.list())
      const taskWatchdog=redactedWatchdogReport(views)
      const healthSnap=await cachedHttpHealth(ledger.busyAgents(),fresh,{taskWatchdog})
      const digestPreview=anomalyDigest.peek({taskViews:views,taskWatchdog,healthSnapshot:healthSnap})
      const digestConsumerStatus=anomalyDigestConsumer.status()
      let effectiveHealthStatus=healthSnap.health_status
      let effectiveHealthSummary=healthSnap.health_summary
      if(digestConsumerStatus.health==='degraded' && digestConsumerStatus.consecutive_failures>0) {
        if(effectiveHealthStatus==='ok') effectiveHealthStatus='degraded'
        const errHint=digestConsumerStatus.last_error ? `（${digestConsumerStatus.last_error}）` : ''
        const note=`异常摘要推送连续失败 ${digestConsumerStatus.consecutive_failures} 次${errHint}`
        effectiveHealthSummary=effectiveHealthSummary && effectiveHealthSummary!=='所有核心与可选组件运行正常，无停滞任务'
          ? `${effectiveHealthSummary}；${note}`
          : note
      }
      return {...healthSnap,
        health_status:effectiveHealthStatus,
        health_summary:effectiveHealthSummary,
        anomaly_digest:{
          mode:digestPreview.mode,
          endpoint:'/api/anomalies/digest',
          has_changes:digestPreview.has_changes,
          summary:digestPreview.summary,
          counts:digestPreview.counts,
          changes:digestPreview.changes,
          active:digestPreview.active,
          backlog_aging:digestPreview.backlog_aging,
          last_committed:digestPreview.last_committed,
          consumer:digestConsumerStatus
        },
        codex_dispatch:dispatcher.codexAdmission(),
        dot_dispatch:dispatcher.dotHealth()?'ready':'cli_missing',
        agy_dispatch:dispatcher.agyAdmission(),agy_auth:dispatcher.agyAuthView({trigger:true}),
        grok_dispatch:dispatcher.grokHealth()?'direct':'unavailable',
        collaboration_available:true,pool_concurrency:dispatcher.policy().poolConcurrency,
        breakers:dispatcher.breakerStatus(),
        automation:dispatcher.policy().automation,
        nodes:dispatcher.nodes.list(),
        build:buildMeta(),
        ...(androidUpdate && {android_update:androidUpdate})}
    }
    if(get && resource==='quotas') return ledger.quotas()
    if(get && resource==='dead-letters') return {tasks:dispatcher.views(ledger.deadLetters())}
    if(get && resource==='tasks') {
      const items=dispatcher.views(ledger.list())
      const stalledOnly=['1','true','yes'].includes(String(url.searchParams.get('stalled') || '').toLowerCase())
      if(!stalledOnly) return items
      const filtered=items.filter(t=>t.watchdog?.stalled===true)
      if(items._memoStamp) Object.defineProperty(filtered,'_memoStamp',{value:`stalled:${items._memoStamp}`,enumerable:false})
      return filtered
    }
    if(post && resource==='tasks') {
      const data=await body(req,76*1024*1024)
      if(data.fanout_channels!==undefined && !Array.isArray(data.fanout_channels)) {
        fail('fanout_channels 必须为数组',400,'invalid_channels')
      }
      if(data.input_files!==undefined && !Array.isArray(data.input_files)) {
        fail('input_files 必须为数组',400,'invalid_input_files')
      }
      const wantsFanout=Array.isArray(data.fanout_channels) && data.fanout_channels.length>0
      if(wantsFanout) {
        resolveFanoutPlan({channels:data.fanout_channels},listExternalAssets(ledger.db))
      }
      const parsedRef=typeof data.reference_data_url==='string' && data.reference_data_url.trim()
        ? parseReferenceImageInput({
            name:data.reference_name || data.reference_filename || 'ref',
            data_url:data.reference_data_url
          })
        : null
      const preNames=new Set(parsedRef ? [parsedRef.safeName] : [])
      const parsedInputs=Array.isArray(data.input_files) && data.input_files.length>0
        ? parseInputAttachmentsPayload(data.input_files,{
            existingBytes:parsedRef ? parsedRef.bytes.length : 0,
            existingCount:parsedRef ? 1 : 0,
            existingNames:preNames
          })
        : []
      const createPayload=wantsFanout
        ? {
            ...data,
            assignee:undefined,
            task_type:data.task_type || 'image',
            spec:data.spec && typeof data.spec==='object' && !Array.isArray(data.spec)
              ? Object.fromEntries(Object.entries(data.spec).filter(([k])=>k!=='fanout_channels'))
              : {}
          }
        : data
      const actor=requestActor(req)
      const created=ledger.tx(()=>ledger.create(createPayload,actor))
      if(parsedRef) {
        writeTaskReferenceImage(created.id,parsedRef)
      }
      if(parsedInputs.length>0) {
        writeTaskInputAttachments(ledger,dispatcher,root,created.id,parsedInputs,actor)
      }
      if(wantsFanout) {
        const fanoutRes=fanoutTask(created.id,{
          channels:data.fanout_channels,
          strategy:data.strategy,
          count_per_channel:data.count_per_channel ?? data.spec?.count,
          auto_approve_children:data.auto_approve_children ?? data.auto_approve,
          start_now:data.start_now
        },actor)
        return {
          ...fanoutRes.task,
          ok:true,
          parent_id:created.id,
          children:fanoutRes.children,
          dispatched:fanoutRes.dispatched
        }
      }
      if(data.blind || data.review) {
        collaboration.configure(created.id,{blind:Boolean(data.blind),review:Boolean(data.review),...(Array.isArray(data.sides) && {sides:data.sides})})
      }
      if(data.start_now===true && created.assignee) {
        if(data.blind && !created.depends_on) {
          if(cfg.phase2?.agyEnabled===true && !dispatcher.agyHealth()) {
            await dispatcher.refreshAgyHealth().catch(()=>{})
          }
          collaboration.launch(created.id,'plan')
          return dispatcher.view(ledger.task(created.id))
        }
        if(cfg.phase2?.agyEnabled===true && ['gemini','claude','gemini-plan','claude-plan'].includes(created.assignee) && !dispatcher.agyHealth()) {
          await dispatcher.refreshAgyHealth().catch(()=>{})
        }
        return dispatcher.start(created.id)
      }
      return dispatcher.view(ledger.task(created.id))
    }
  }
  if(resource==='tasks' && id && parts.length===4 && action==='collaboration') {
    const subCollab=parts[3]
    if(get && subCollab==='packet') return collaboration.getCollaborationPacket(id)
    if(post && subCollab==='submit') {
      const data=await body(req,4*1024*1024)
      const actor=data.actor || requestActor(req,'mcp')
      return collaboration.submitCollaborationJob(id,{...data,actor})
    }
  }
  if(resource==='tasks' && id && parts.length<=3) {
    const t=ledger.task(id)
    if(get && !action) return taskDetailView(t)
    if(get && action==='events') return ledger.events(id)
    if(get && action==='collaboration') return collaboration.view(id)
    if(get && action==='output') return output(t,cfg)
    if(get && action==='artifact') return artifact(t,url.searchParams.get('name'),cfg)
    if((get || req.method==='HEAD') && action==='raw') return sendRawImage(req,res,t,url.searchParams.get('name'),url.searchParams.get('thumb')==='1')
    if((get || req.method==='HEAD') && action==='download') return sendTaskDownload(req,res,t,url.searchParams.get('name'))
    if(get && action==='manifest') return dispatcher.manifestDetailAsync(id)
    if(get && action==='diff') return dispatcher.diffDetail(id)
    if(get && action==='archives') return taskArchivesView(id)
    if(get && action==='evaluations') return taskEvaluationsView(id)
    if(get && action==='canvas-handoff') return taskCanvasHandoffView(req,id,{redactText:false})
    if(del && action==='inputs') {
      const targetName=url.searchParams.get('name') || ''
      return removeTaskInputAttachment(ledger,dispatcher,root,id,targetName,requestActor(req))
    }
    if(post) {
      if(action==='inputs') {
        const data=await body(req,76*1024*1024)
        if(Array.isArray(data.files)) {
          if(!data.files.length) fail('缺少上传文件列表 files',400,'empty_input_files')
          const existing=inspectExistingWorkspaceInputs(root,t.id)
          const parsed=parseInputAttachmentsPayload(data.files,{
            existingBytes:existing.totalBytes,
            existingCount:existing.count,
            existingNames:existing.names
          })
          return writeTaskInputAttachments(ledger,dispatcher,root,t.id,parsed,requestActor(req))
        }
        return saveTaskReferenceImage(t,data)
      }
      const data=await body(req)
      if(action==='evaluate-media') {
        if(data.manual && typeof data.manual==='object' && typeof data.artifact==='string' && data.artifact.trim()) {
          const targetId=typeof data.source_task_id==='string' && data.source_task_id.trim() ? data.source_task_id.trim() : id
          const targetTask=ledger.task(targetId)
          if(targetId!==id && targetTask.parent_id!==id) {
            fail('仅允许评估当前任务或其直接子任务的图片产物',403,'E_EVAL_FORBIDDEN')
          }
          const art=data.artifact.trim()
          if(!(targetTask.artifacts || []).includes(art) || art.startsWith('inputs/')) {
            fail('目标图片产物不存在',400,'E_EVAL_ARTIFACT')
          }
          const lead=targetTask.lead || t.lead || 'whale'
          const saved=ledger.tx(()=>{
            const row=saveImageEvaluation(ledger.db,targetId,art,data.manual,{lead,model:'lead-manual'})
            ledger.event(targetId,lead,'负责人评图',`评估 ${art.split('/').pop()}：${row.score} 分（${row.summary}）`)
            return row
          })
          return {ok:true,item:saved,task:taskDetailView(ledger.task(id)),...taskEvaluationsView(id)}
        }
        const force=data.force!==false
        const childTasks=ledger.children(id).map(c=>ledger.task(c.id)).filter(c=>!collaboration.link(c.id))
        await dispatcher.evaluateTaskMedia(id,{force})
        for(const child of childTasks) {
          await dispatcher.evaluateTaskMedia(child.id,{force})
        }
        return {ok:true,task:taskDetailView(ledger.task(id)),...taskEvaluationsView(id)}
      }
      if(action==='archive-media') {
        const selections=Array.isArray(data.selections) ? data.selections
          : (Array.isArray(data.mediaIds) ? data.mediaIds : null)
        const category=data.category ?? '工作'
        const archived=await archiveTaskMediaAsync(ledger,{
          hubRoot:root,
          archiveRoot:resolveArchiveRoot(cfg),
          cfg,
          taskId:id,
          selections,
          category,
          model:data.model,
          scene:data.scene,
          ...(data.date ? {date:data.date} : {})
        })
        const items=[...archived]
        const skipped=archived.skipped || []
        return {
          ok:true,
          task_id:id,
          count:items.length,
          skipped_count:skipped.length,
          skipped,
          message:archived.message || `已归档 ${items.length} 项`,
          category,
          archived:items,
          items
        }
      }
      const actor=requestActor(req)
      if(['assign','split','fanout','repository'].includes(action) && collaboration.link(id)) fail('协作任务执行者由 Hub 固定',409)
      if(action==='fanout') return fanoutTask(id,data,actor)
      if(action==='collaboration') {
        if(data.action==='configure' || (data.action===undefined && typeof data.blind==='boolean')) return collaboration.configure(id,data)
        if(['plan','arbiter'].includes(data.action) && cfg.phase2?.agyEnabled===true && !dispatcher.agyHealth()) {
          await dispatcher.refreshAgyHealth().catch(()=>{})
        }
        if(['plan','merge','review'].includes(data.action)) return collaboration.launch(id,data.action,data.checks)
        if(data.action==='arbiter') return collaboration.launch(id,'arbiter',null,{autoApply:data.auto_apply!==false})
        if(data.action==='apply_arbiter' || data.action==='apply-arbiter') return collaboration.applyArbiter(id)
        if(data.action==='resolve') {
          const resCol=collaboration.resolve(id,data)
          const latestTask=ledger.task(id)
          if(!latestTask.paused_at && latestTask.auto_approve && latestTask.status==='待验收') {
            dispatcher.runPipelineStep(id,'裁决后自动验收',()=>dispatcher.review(id,'approve','裁决已完成，流水线自动接续',actor))
          }
          return resCol
        }
        fail('未知协作操作')
      }
      if(action==='heartbeat') {
        return dispatcher.recordTaskHeartbeat(id,{
          ts:data.ts || null,
          source:data.source || 'heartbeat',
          detail:data.detail || data.summary || '',
          persist:data.persist!==false,
          actor:data.actor || actor
        })
      }
      if(action==='agent-claim') {
        return dispatcher.claimAgentTask(id,{assignee:data.assignee,actor:data.actor || requestActor(req,'mcp')})
      }
      if(action==='agent-progress') {
        return dispatcher.reportAgentProgress(id,{summary:data.summary,detail:data.detail,actor:data.actor || requestActor(req,'mcp')})
      }
      if(action==='agent-question') {
        return dispatcher.askAgentGateQuestion(id,{question:data.question,reason:data.reason,actor:data.actor || requestActor(req,'mcp')})
      }
      if(action==='agent-submit') {
        return dispatcher.submitAgentResult(id,{...data,actor:data.actor || requestActor(req,'mcp')})
      }
      if(action==='assign') {
        const curAssignTask=ledger.task(id)
        const hasRepoField=data.repository!==undefined
        const cleanAssignRepo=hasRepoField
          ? (data.repository == null || String(data.repository).trim()==='' ? null : String(data.repository).trim())
          : undefined
        const effNode=data.execution_node ?? data.node ?? curAssignTask.execution_node ?? 'mac'
        const normalizedAssignRepo=(hasRepoField && cleanAssignRepo && effNode==='mac')
          ? verifyGitRepository(cleanAssignRepo)
          : cleanAssignRepo
        if(hasRepoField && curAssignTask.worktree_path && curAssignTask.repository && curAssignTask.repository!==normalizedAssignRepo) {
          try {rejectWorktree(curAssignTask,path.join(root,'workspaces',id))} catch {}
        }
        return dispatcher.view(ledger.tx(()=>{
          if(data.execution_node!==undefined || data.node!==undefined) {
            ledger.setExecutionNode(id,data.execution_node ?? data.node,actor)
          }
          if(hasRepoField) {
            if(curAssignTask.worktree_path && curAssignTask.repository && curAssignTask.repository!==normalizedAssignRepo) {
              ledger.db.prepare('UPDATE tasks SET worktree_path=NULL WHERE id=?').run(id)
            }
            ledger.setRepository(id,normalizedAssignRepo,actor)
          }
          const assigned=ledger.assign(id,data.assignee,actor,{preserveManualModel:data.manual_model!==undefined})
          if(data.manual_model!==undefined) {
            return ledger.setTaskModel(id,data.manual_model,actor,data.manual_provider || '')
          }
          return assigned
        }))
      }
      if(action==='repository') {
        const curTask=ledger.task(id)
        const rawRepo=data.repository ?? data.repo ?? ''
        const cleanRepo=rawRepo == null || String(rawRepo).trim()==='' ? null : String(rawRepo).trim()
        const normalizedRepo=(cleanRepo && (curTask.execution_node || 'mac')==='mac')
          ? verifyGitRepository(cleanRepo)
          : cleanRepo
        if(curTask.worktree_path && curTask.repository && curTask.repository!==normalizedRepo) {
          try {rejectWorktree(curTask,path.join(root,'workspaces',id))} catch {}
        }
        return dispatcher.view(ledger.tx(()=>{
          if(curTask.worktree_path && curTask.repository && curTask.repository!==normalizedRepo) {
            ledger.db.prepare('UPDATE tasks SET worktree_path=NULL WHERE id=?').run(id)
          }
          return ledger.setRepository(id,normalizedRepo,actor)
        }))
      }
      if(action==='model') {
        return dispatcher.view(ledger.tx(()=>ledger.setTaskModel(id,data.manual_model ?? data.model ?? '',actor,data.manual_provider || data.provider || '')))
      }
      if(action==='node') return dispatcher.view(ledger.tx(()=>ledger.setExecutionNode(id,data.execution_node ?? data.node,actor)))
      if(action==='split') return dispatcher.view(ledger.tx(()=>ledger.split(id,data.children,actor)))
      if(action==='review') return dispatcher.review(id,data.decision,data.note,actor,{autoRelease:data.auto_release!==false})
      if(action==='land' || action==='release') {
        const curTask=ledger.task(id)
        if(curTask.status!=='已通过') {
          fail(
            action==='land' ? '仅允许将「已通过」任务的隔离分支合入主仓库' : '仅支持对「已通过」任务执行合入编译与发布流水线',
            409,
            action==='land' ? 'land_not_approved' : 'release_not_approved'
          )
        }
        const runTests=data.run_tests!==false
        const autoPush=data.auto_push!==false
        const forceBuild=action==='release' ? data.force_build!==false : Boolean(data.force_build)
        const autoReload=data.auto_reload!==false
        const isWinTask=curTask.execution_node==='win'
        const hasLocalWorktree=!isWinTask && Boolean(curTask.worktree_path && curTask.repository && fs.existsSync(curTask.worktree_path))
        const hasRemoteWorktree=isWinTask && Boolean(curTask.spec?.remote_worktree_path && !curTask.spec?.release?.commit)
        if(action==='land' && !hasLocalWorktree && !hasRemoteWorktree && !releaseTarget(curTask,root)) {
          fail('当前任务不存在可合入的 Git Worktree',409,'land_no_worktree')
        }
        const initialCommit=curTask.repository && !isWinTask ? currentRepoHead(curTask.repository) : null
        const needLand=action==='land' ? true : (isWinTask || hasLocalWorktree)
        if(!isTaskReleaseRunning(id)) {
          patchTaskReleaseSpec(ledger,dispatcher,id,{
            state:'running',
            stage:(hasLocalWorktree || hasRemoteWorktree) ? (runTests ? 'test' : 'merge') : 'build',
            node:curTask.execution_node || 'mac',
            error:null
          })
        }
        const releasePromise=runTaskReleasePipeline(ledger,dispatcher,id,{
          hubRoot:root,
          actor,
          reloader:autoReload ? reloader : null,
          autoLand:needLand,
          runTests,
          forceBuild,
          autoPush,
          throwOnLandError:data.wait===true && action==='land'
        })
        if(data.wait===true) {
          const fin=await releasePromise
          return {
            ok:fin.ok!==false,
            landed:Boolean(fin.landed),
            mode:fin.mode || 'none',
            changed_files:fin.changed_files || [],
            commit:fin.commit || initialCommit,
            release:fin.release || null,
            reload:fin.reload || {scheduled:false,mode:'none'},
            task:dispatcher.view(ledger.task(id))
          }
        }
        void releasePromise.catch(()=>{})
        const latest=ledger.task(id)
        return {
          ok:true,
          queued:true,
          silent:true,
          landed:false,
          mode:'none',
          changed_files:[],
          commit:initialCommit,
          release:latest.spec?.release || {state:'running',scheduled:true,node:curTask.execution_node || 'mac'},
          reload:{scheduled:false,mode:'none'},
          task:dispatcher.view(latest)
        }
      }
      if(action==='answer-question') return dispatcher.answerGateQuestion(id,data,actor)
      if(action==='reconcile') return dispatcher.closeReconciliation(id,data.decision,data.note)
      if(action==='pause') return await dispatcher.stopTask(id,{mode:'pause',note:data.note,actor})
      if(action==='cancel') return await dispatcher.stopTask(id,{mode:'cancel',note:data.note,actor})
      if(action==='requeue') return dispatcher.requeueDeadLetter(id,actor)
      if(action==='dispatch' || action==='resume') {
        const key=data.idempotency_key==null ? null : field(data.idempotency_key,'idempotency_key')
        if(key && !/^[A-Za-z0-9:_-]{1,160}$/.test(key)) fail('幂等键格式无效')
        if(['gemini','claude','gemini-plan','claude-plan'].includes(t.assignee)) {
          if(cfg.phase2?.agyEnabled===true && !dispatcher.source.live.length) {
            await dispatcher.source.refresh()
          }
          if((t.execution_node || 'mac')!=='win' && !dispatcher.agyHealth()) {
            await dispatcher.refreshAgyHealth().catch(()=>{})
          }
        }
        const authorization=data.confirm_balance===true ? {confirmBalance:true,
          ...(data.confirmed_cost_usd!=null && {confirmedCostUsd:Number(data.confirmed_cost_usd)})} : undefined
        const resume=action==='resume' ? true : (data.resume!==false)
        return dispatcher.start(id,{idempotencyKey:key,authorization,resume})
      }
      if(action==='submit' && t.assignee==='alice') return dispatcher.submitAlice(id)
      if(action==='notify-alice' && t.assignee==='alice' && aliceFeishu) {
        ledger.expect(id,'执行中')
        if(!await dispatcher.notifyAlice(id)) fail('飞书投递失败，请稍后重试',503,'alice_delivery_failed')
        return dispatcher.view(ledger.task(id))
      }
    }
  }
  fail('接口不存在',404)
}

const dashboardFiles={
  '/':['dashboard.html','text/html; charset=utf-8'],
  '/dashboard':['dashboard.html','text/html; charset=utf-8'],
  '/dashboard.css':['dashboard.css','text/css; charset=utf-8'],
  '/dashboard.js':['dashboard.js','text/javascript; charset=utf-8'],
  '/theme-runtime.css':['theme-runtime.css','text/css; charset=utf-8'],
  '/themes/v2/theme.css':['themes/v2/theme.css','text/css; charset=utf-8'],
  '/themes/v2/theme.js':['themes/v2/theme.js','text/javascript; charset=utf-8'],
  '/themes/v3/theme.css':['themes/v3/theme.css','text/css; charset=utf-8'],
  '/themes/v3/theme.js':['themes/v3/theme.js','text/javascript; charset=utf-8'],
  '/themes/v4/theme.css':['themes/v4/theme.css','text/css; charset=utf-8'],
  '/themes/v4/theme.js':['themes/v4/theme.js','text/javascript; charset=utf-8'],
  '/themes/v5/theme.css':['themes/v5/theme.css','text/css; charset=utf-8'],
  '/themes/v5/theme.js':['themes/v5/theme.js','text/javascript; charset=utf-8'],
  '/jarvis':['jarvis.html','text/html; charset=utf-8'],
  '/jarvis.html':['jarvis.html','text/html; charset=utf-8'],
  '/jarvis-standalone.css':['jarvis-standalone.css','text/css; charset=utf-8'],
  '/jarvis-m1.css':['jarvis-m1.css','text/css; charset=utf-8'],
  '/jarvis-m1.js':['jarvis-m1.js','text/javascript; charset=utf-8'],
  '/harvester-panel.js':['harvester-panel.js','text/javascript; charset=utf-8'],
  '/favicon.svg':['favicon.svg','image/svg+xml; charset=utf-8'],
  '/icons/remote.png':['icons/remote.png','image/png'],
  '/icons/dsh.png':['icons/dsh.png','image/png'],
  '/icons/codex.png':['icons/codex.png','image/png'],
  '/icons/antigravity.png':['icons/antigravity.png','image/png'],
  '/icons/gemini.png':['icons/gemini.png','image/png'],
  '/icons/claude.png':['icons/claude.png','image/png'],
  '/icons/grok.png':['icons/grok.png','image/png'],
  '/icons/hunyuan.png':['icons/hunyuan.png','image/png']
}

function isBrowserTasksPage(req) {
  return req.method==='GET' && (req.url==='/tasks' || req.url.startsWith('/tasks?')) &&
    !req.headers.authorization && typeof req.headers.accept==='string' && req.headers.accept.includes('text/html')
}

let cloudbaseBridgeCache={port:0,at:0,value:null,inflight:null}
function invalidateCloudbaseBridgeCache() {
  cloudbaseBridgeCache={port:0,at:0,value:null,inflight:null}
}
async function cachedCloudbaseBridgeProbe(port,force=false) {
  const nowMs=Date.now()
  if(!force && cloudbaseBridgeCache.value && cloudbaseBridgeCache.port===port && nowMs-cloudbaseBridgeCache.at<15000) {
    return cloudbaseBridgeCache.value
  }
  if(!force && cloudbaseBridgeCache.inflight && cloudbaseBridgeCache.port===port) {
    return await cloudbaseBridgeCache.inflight
  }
  const p=probeCloudbaseBridge({port,db:ledger.db})
    .then(val=>{cloudbaseBridgeCache={port,at:Date.now(),value:val,inflight:null}; return val})
    .finally(()=>{if(cloudbaseBridgeCache.inflight===p) cloudbaseBridgeCache.inflight=null})
  cloudbaseBridgeCache.port=port
  cloudbaseBridgeCache.inflight=p
  return await p
}

const staticAssetCache=new Map()
const dynamicCompressedCache=new Map()
const memoSerializedCache=new Map()

function rememberDynamicCompressed(etag,field,buf) {
  if(!etag || buf.length>2*1024*1024) return
  let rec=dynamicCompressedCache.get(etag)
  if(rec) dynamicCompressedCache.delete(etag)
  else {
    while(dynamicCompressedCache.size>=32) dynamicCompressedCache.delete(dynamicCompressedCache.keys().next().value)
    rec={br:null,gzip:null}
  }
  rec[field]=buf
  dynamicCompressedCache.set(etag,rec)
}

function loadStaticAsset(fileName) {
  const hit=staticAssetCache.get(fileName)
  const nowMs=Date.now()
  if(!uiSmokeAssets && hit && nowMs-hit.checkedAt<500) return hit
  const fileUrl=uiSmokeAssets ? path.resolve(uiSmokeAssets,fileName) : new URL('./dashboard/'+fileName,import.meta.url)
  const st=fs.statSync(fileUrl)
  if(hit && hit.mtimeMs===st.mtimeMs && hit.size===st.size) {
    hit.checkedAt=nowMs
    return hit
  }
  const raw=fs.readFileSync(fileUrl)
  const etag=`"${createHash('sha1').update(raw).digest('base64url').slice(0,22)}"`
  const compressible=!fileName.endsWith('.png') && raw.length>=512
  const br=compressible ? zlib.brotliCompressSync(raw,{
    params:{
      [zlib.constants.BROTLI_PARAM_MODE]:zlib.constants.BROTLI_MODE_TEXT,
      [zlib.constants.BROTLI_PARAM_QUALITY]:5,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]:raw.length
    }
  }) : null
  const gzip=raw.length>=1024 ? zlib.gzipSync(raw,{level:6}) : null
  const entry={mtimeMs:st.mtimeMs,size:st.size,checkedAt:nowMs,raw,br,gzip,etag}
  staticAssetCache.set(fileName,entry)
  return entry
}

async function prewarmStaticAssetsAsync() {
  for(const [fileName,contentType] of Object.values(dashboardFiles)) {
    if(staticAssetCache.has(fileName)) continue
    try {
      const fileUrl=uiSmokeAssets ? path.resolve(uiSmokeAssets,fileName) : new URL('./dashboard/'+fileName,import.meta.url)
      const [st,raw]=await Promise.all([fs.promises.stat(fileUrl),fs.promises.readFile(fileUrl)])
      const etag=`"${createHash('sha1').update(raw).digest('base64url').slice(0,22)}"`
      const compressible=contentType!=='image/png' && raw.length>=512
      const [br,gzip]=await Promise.all([
        compressible ? brotliCompressAsync(raw,{
          params:{
            [zlib.constants.BROTLI_PARAM_MODE]:zlib.constants.BROTLI_MODE_TEXT,
            [zlib.constants.BROTLI_PARAM_QUALITY]:5,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]:raw.length
          }
        }) : Promise.resolve(null),
        raw.length>=1024 ? gzipAsync(raw,{level:6}) : Promise.resolve(null)
      ])
      staticAssetCache.set(fileName,{mtimeMs:st.mtimeMs,size:st.size,checkedAt:Date.now(),raw,br,gzip,etag})
    } catch {}
  }
}

const ptyResizeDebounceTimers=new Map()

function listen(host) {
  const assetUrl=urlStr=>urlStr.split('?')[0]
  const server=http.createServer(async(req,res)=>{
    if(!isAllowedHostHeader(req)) {
      res.writeHead(403,{'Content-Type':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff'})
      return res.end(JSON.stringify({error:'拒绝非受控 Host 请求头（DNS Rebinding 防护）',code:'forbidden_host'}))
    }
    const cleanUrl=assetUrl(req.url || '/')
    const asset=(req.method==='GET' && Object.hasOwn(dashboardFiles,cleanUrl) && dashboardFiles[cleanUrl]) ||
      (isBrowserTasksPage(req) && dashboardFiles['/dashboard'])
    if(asset) {
      const entry=loadStaticAsset(asset[0])
      const isIcon=asset[1]==='image/png'
      const baseHeaders={
        'Content-Type':asset[1],
        'Cache-Control':isIcon ? 'public, max-age=86400' : 'no-cache',
        'ETag':entry.etag,
        'Vary':'Accept-Encoding',
        'X-Content-Type-Options':'nosniff',
        'X-Frame-Options':'DENY',
        'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=()',
        'Content-Security-Policy':"default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
        'Referrer-Policy':'no-referrer'
      }
      if(ifNoneMatchMatches(req.headers['if-none-match'],entry.etag)) {
        res.writeHead(304,baseHeaders)
        return res.end()
      }
      if(!isIcon && entry.br && acceptsBrotli(req)) {
        res.writeHead(200,{...baseHeaders,'Content-Encoding':'br','Content-Length':String(entry.br.length)})
        return res.end(entry.br)
      }
      if(!isIcon && entry.gzip && acceptsGzip(req)) {
        res.writeHead(200,{...baseHeaders,'Content-Encoding':'gzip','Content-Length':String(entry.gzip.length)})
        return res.end(entry.gzip)
      }
      res.writeHead(200,{...baseHeaders,'Content-Length':String(entry.raw.length)})
      return res.end(entry.raw)
    }
    const isV2=isV2Path(cleanUrl)
    const isJarvis=isJarvisPath(cleanUrl)
    let code=200, result
    try{result=await route(req,res)} catch(e) {
      if(res.headersSent) {res.destroy(); return}
      if(isJarvis && e.jarvisPayload) {
        code=e.status || 500
        result=e.jarvisPayload
      } else if(isV2) {
        const formatted=formatV2Error(e)
        code=formatted.status
        result=formatted.body
        if(!e.status) console.error('v2 请求失败',e.code || e.name)
      } else {
        code=e.status || 500
        result={error:e.status?e.message:'Hub 内部错误',...(e.status && e.code ? {code:e.code} : {})}
        if(!e.status) console.error('请求失败',e.code || e.name)
      }
    }
    if(result===STREAMED) return
    const memoStamp=code===200 && req.method==='GET' && result && typeof result==='object' ? result._memoStamp : null
    const memoHit=memoStamp ? memoSerializedCache.get(cleanUrl) : null
    let jsonBuf
    let etag=null
    if(memoHit && memoHit.stamp===memoStamp) {
      jsonBuf=memoHit.raw
      etag=memoHit.etag
    } else {
      jsonBuf=Buffer.from(JSON.stringify(result),'utf8')
      if(code===200 && req.method==='GET') {
        const presetEtag=res.getHeader('ETag')
        etag=typeof presetEtag==='string' && presetEtag
          ? presetEtag
          : `"${createHash('sha1').update(jsonBuf).digest('base64url').slice(0,22)}"`
        if(memoStamp && jsonBuf.length<=2*1024*1024) {
          if(memoSerializedCache.size>=8 && !memoSerializedCache.has(cleanUrl)) {
            memoSerializedCache.delete(memoSerializedCache.keys().next().value)
          }
          memoSerializedCache.set(cleanUrl,{stamp:memoStamp,raw:jsonBuf,etag})
        }
      }
    }
    const baseJsonHeaders={
      'Content-Type':'application/json; charset=utf-8',
      'Cache-Control':'no-store',
      'Vary':'Accept-Encoding',
      'X-Content-Type-Options':'nosniff',
      'X-Frame-Options':'DENY',
      'X-Agent-Console':'1',
      ...(isV2 ? {[CONTRACT_HEADER]:HUB_CONTRACT_VERSION} : {}),
      ...(isJarvis ? {[JARVIS_CONTRACT_HEADER]:JARVIS_CONTRACT_VERSION} : {})
    }
    if(etag) {
      baseJsonHeaders['ETag']=etag
      if(ifNoneMatchMatches(req.headers['if-none-match'],etag)) {
        res.writeHead(304,baseJsonHeaders)
        return res.end()
      }
    }
    if(jsonBuf.length>=1024) {
      const cached=etag ? dynamicCompressedCache.get(etag) : null
      if(acceptsBrotli(req)) {
        const brBuf=cached?.br || await brotliCompressAsync(jsonBuf,{
          params:{
            [zlib.constants.BROTLI_PARAM_MODE]:zlib.constants.BROTLI_MODE_TEXT,
            [zlib.constants.BROTLI_PARAM_QUALITY]:4,
            [zlib.constants.BROTLI_PARAM_LGWIN]:19,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]:jsonBuf.length
          }
        })
        if(etag && !cached?.br) rememberDynamicCompressed(etag,'br',brBuf)
        if(res.writableEnded || res.destroyed) return
        res.writeHead(code,{...baseJsonHeaders,'Content-Encoding':'br','Content-Length':String(brBuf.length)})
        return res.end(brBuf)
      }
      if(acceptsGzip(req)) {
        const gzBuf=cached?.gzip || await gzipAsync(jsonBuf,{level:4})
        if(etag && !cached?.gzip) rememberDynamicCompressed(etag,'gzip',gzBuf)
        if(res.writableEnded || res.destroyed) return
        res.writeHead(code,{...baseJsonHeaders,'Content-Encoding':'gzip','Content-Length':String(gzBuf.length)})
        return res.end(gzBuf)
      }
    }
    res.writeHead(code,{...baseJsonHeaders,'Content-Length':String(jsonBuf.length)})
    res.end(jsonBuf)
  })
  server.headersTimeout=30_000
  server.keepAliveTimeout=5_000
  server.requestTimeout=660_000
  server.on('upgrade',(req,s,head)=>{
    if(!isAllowedHostHeader(req)) {
      s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const u=new URL(req.url || '/','http://localhost')
    if(u.pathname==='/v2/events') {
      if(req.headers.origin!==undefined && !allowedOrigin(req)) {
        s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      const ok=readOnlyAuthorized(req) || execAuthorized(req)
      wsV2.upgradeEvents(req,s,head,ok)
      return
    }
    if(u.pathname==='/jarvis/v1/events') {
      if(req.headers.origin!==undefined && !allowedOrigin(req)) {
        s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      const ok=readOnlyAuthorized(req) || execAuthorized(req)
      jarvisRuntime.ws.upgradeEvents(req,s,head,ok)
      return
    }
    const ptyMatch=u.pathname.match(/^\/v2\/pty\/([^/]+)$/)
    if(ptyMatch) {
      if(req.headers.origin!==undefined && !allowedOrigin(req)) {
        s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      let sessionId=''
      try {sessionId=decodeURIComponent(ptyMatch[1])} catch {
        s.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        return
      }
      const mode=u.searchParams.get('mode')==='observer' ? 'observer' : 'interactive'
      const isExec=execAuthorized(req)
      const ok=mode==='observer'
        ? (isExec || readOnlyAuthorized(req))
        : isExec
      const effectivePtyClient=(!isExec && mode==='observer')
        ? {
            attachSession:async(sid,opts)=>{
              const inner=await ptyClient.attachSession(sid,opts)
              return {
                ...inner,
                sendStdin:()=>{},
                resize:async()=>{throw Object.assign(new Error('observer 模式为只读连接，禁止调整终端尺寸'),{code:'observer_readonly'})},
                signal:async()=>{throw Object.assign(new Error('observer 模式为只读连接，禁止发送信号'),{code:'observer_readonly'})}
              }
            }
          }
        : ptyClient
      wsV2.upgradePty(req,s,head,ok,{
        sessionId,
        mode,
        ptyClient:effectivePtyClient,
        onActivity:ev=>{
          if(isExec && ev?.type==='resize' && ev.sessionId && ev.cols && ev.rows) {
            const sid=ev.sessionId
            const cols=ev.cols
            const rows=ev.rows
            const prevTimer=ptyResizeDebounceTimers.get(sid)
            if(prevTimer) clearTimeout(prevTimer)
            const tId=setTimeout(()=>{
              ptyResizeDebounceTimers.delete(sid)
              try {
                ledger.recordHeartbeatOnlyWrite(()=>{
                  ledger.db.prepare('UPDATE pty_sessions SET cols=?, rows=?, updated_at=? WHERE id=?')
                    .run(cols,rows,new Date().toISOString(),sid)
                })
              } catch {}
            },250)
            tId.unref?.()
            ptyResizeDebounceTimers.set(sid,tId)
          }
        }
      })
      return
    }
    const ok=authorized(req) || (allowedOrigin(req) && (hasExecCookie(req) || hasRoCookie(req)))
    // Preserve WebSocket handshake test contract: only emit hub_hello when browser/client requests ?hello=1
    if(u.pathname==='/events') req.url='/events'
    const hello=u.searchParams.get('hello')==='1' ? {event:'hub_hello',...buildMeta(),ts:new Date().toISOString()} : null
    stream.upgrade(req,s,head,ok,hello)
  })
  return new Promise((resolve,reject)=>{server.once('error',reject); server.listen(uiSmoke ? 0 : cfg.port,host,()=>resolve(server))})
}

await dispatcher.recover()
await ensurePtyConnectedAndReconcile({reconcile:true})
const loopback=await listen('127.0.0.1')
if(uiSmoke) {
  cfg.port=loopback.address().port
  process.send({uiSmokePort:cfg.port})
} else {
  const actualPort=loopback.address()?.port || cfg.port
  console.log(`✓ Agent Console Hub v${MCP_SERVER_INFO.version} 已启动`)
  console.log(`  • Web 工作台 : http://127.0.0.1:${actualPort}`)
  console.log(`  • HTTP MCP   : http://127.0.0.1:${actualPort}/mcp`)
}
void prewarmStaticAssetsAsync()
let tailServer, binding
let tailMissCount=0
let nextTailProbeAt=0
function syncTail({force=false}={}) {
  if(binding) return binding
  const nowMs=Date.now()
  if(!force && !cfg.tailscaleIp && nowMs<nextTailProbeAt) return Promise.resolve()
  binding=(async()=>{
    if(!cfg.tailscaleIp) {
      const discovered=await discoverTailAsync()
      if(discovered) {
        cfg.tailscaleIp=discovered
        tailMissCount=0
        nextTailProbeAt=0
      } else {
        tailMissCount=Math.min(tailMissCount+1,5)
        nextTailProbeAt=Date.now()+Math.min(180_000,15_000*(2**(tailMissCount-1)))
      }
    }
    const ip=localTail(cfg.tailscaleIp)
    if(!ip && tailServer) {tailServer.close();tailServer=null}
    if(ip && !tailServer) tailServer=await listen(ip)
  })().finally(()=>{binding=null})
  return binding
}
if(!uiSmoke) await syncTail({force:true})
healthMonitor.start()
if(!uiSmoke) anomalyDigestConsumer.start()
const tailTimer=uiSmoke ? null : setInterval(()=>syncTail().catch(e=>console.error('尾网监听重试',e.code)),5000)

function pollSweep() {
  try {
    const sweepId=sweep.poll()
    if(sweepNotify && sweepId) {
      const {sweep:latest}=sweep.latest()
      if(latest) void sweepNotify.notify({...latest,items:latest.items.filter(item=>item.state==='pending')})
        .catch(()=>console.error('飞书巡检提醒暂未送达'))
    }
  } catch(e) {console.error('巡检等待重试',e.code || e.name)}
}
const onQuotaSyncChange=info=>{
  stream.broadcast({
    event:'quotas_updated',
    provider_read_at:info?.provider_read_at || null,
    ts:info?.ts || now()
  })
  try {
    const policy=dispatcher.policy()
    const snap=dispatcher.source.publicSnapshot(policy)
    quotaSamples.recordSnapshot(snap)
    const summary=buildQuotaSummary({snapshot:snap,quotaSamples,days:7})
    wsV2.publish('quota.updated',{
      collected_at:summary.collected_at,
      tightest_remaining_pct:summary.tightest_remaining_pct,
      tightest_provider:summary.tightest_provider ?? null,
      tightest_window:summary.tightest_window ?? null,
      status_level:summary.status_level,
      expiring_48h_count:summary.expiring_48h.length,
      windows:summary.windows
    })
  } catch {}
}
if(cfg.phase2?.agyEnabled===true) {
  dispatcher.agyHealth()
}
if(!uiSmoke) {
  quotaSamples.start(()=>dispatcher.source.publicSnapshot(dispatcher.policy()),{immediate:true})
  void dispatcher.source.refresh({force:true}).then(()=>{
    try {quotaSamples.recordSnapshot(dispatcher.source.publicSnapshot(dispatcher.policy()))} catch {}
    if(sweep) pollSweep()
  }).catch(()=>{})
} else if(sweep) {
  pollSweep()
}
const refreshTimer=uiSmoke ? null : scheduleQuotaRefresh(dispatcher.source,{onChange:onQuotaSyncChange})
const magpieWatcher=uiSmoke ? null : watchMagpieQuotas(dispatcher.source)
mailbox.start()

let reconciling=false
const timer=setInterval(()=>{
  if(aliceFeishu) {
    for(const receipt of aliceFeishu.scan()) {
      try {dispatcher.acceptAliceReceipt(receipt); aliceFeishu.markReceipt(receipt)}
      catch(e) {console.error('远端飞书回执暂未应用',e.code || e.message)}
    }
  }
  if(sweep && !uiSmoke) pollSweep()
  if(!reconciling) {
    reconciling=true
    void dispatcher.reconcile().catch(e=>{
      console.error('周期对账收敛异常',redact(String(e?.code || e?.message || e),cfg).slice(0,180))
    }).finally(()=>{reconciling=false})
  }
},5000)

const maintenanceTimer=uiSmoke ? null : setInterval(()=>{
  try {ledger.pruneOldTerminalEvents({retentionDays:90})} catch {}
  try {jarvisRuntime?.ledger?.pruneOldEvents?.()} catch {}
  try {runWorkspaceGc({db:ledger.db,hubRoot:root,retentionHours:72,dryRun:false})} catch {}
  try {ledger.recordHeartbeatOnlyWrite(()=>ledger.db.exec('PRAGMA wal_checkpoint(PASSIVE)'))} catch {}
},6*3600*1000)
maintenanceTimer?.unref?.()

let stopping=false
async function shutdown(exitCode=0) {
  if(stopping) return
  stopping=true
  // Stage 1: Broadcast draining (with brief grace window) & stop timers/inbound monitors while keeping PTY sessions untouched in pty-daemon
  try {publishHubDraining(reloader.reason || 'hub_shutdown',150)} catch {}
  clearInterval(timer); clearInterval(tailTimer); clearInterval(refreshTimer)
  if(maintenanceTimer) clearInterval(maintenanceTimer)
  for(const tId of ptyResizeDebounceTimers.values()) clearTimeout(tId)
  ptyResizeDebounceTimers.clear()
  try {quotaSamples.stop()} catch {}
  try {anomalyDigestConsumer.stop()} catch {}
  try {healthMonitor.stop()} catch {}
  try {magpieWatcher?.close?.()} catch {}
  try {mailbox.stop()} catch {}

  // Stage 2: Bounded drain of HTTP servers, active task jobs, and Jarvis scoped keys/fast-writes BEFORE closing WS/storage
  const closeServer=s=>{
    if(!s) return Promise.resolve()
    const done=new Promise(r=>s.close(()=>r()))
    s.closeIdleConnections?.()
    const forceTimer=setTimeout(()=>{try {s.closeAllConnections?.()} catch {}},300)
    forceTimer.unref?.()
    return Promise.race([done,new Promise(r=>setTimeout(r,1500))]).finally(()=>clearTimeout(forceTimer))
  }
  const closeJarvis=async()=>{
    if(typeof jarvisRuntime?.closeAsync==='function') {
      await Promise.race([jarvisRuntime.closeAsync(),new Promise(r=>setTimeout(r,2500))])
    } else {
      try {jarvisRuntime?.ws?.closeForRestart?.()} catch {}
    }
  }
  await Promise.allSettled([
    closeServer(loopback),
    closeServer(tailServer),
    dispatcher.stop({timeoutMs:4500}),
    closeJarvis()
  ])

  // Stage 3: Close remaining WS/PTY clients, flush node heartbeats, passive WAL checkpoint, and close SQLite cleanly
  try {wsV2.closeForRestart()} catch {}
  try {ptyClient.disconnect()} catch {}
  try {stream.close()} catch {}
  try {dispatcher.nodes?.flushHeartbeats?.()} catch {}
  try {ledger.recordHeartbeatOnlyWrite(()=>ledger.db.exec('PRAGMA wal_checkpoint(PASSIVE)'))} catch {}
  try {ledger.db.close()} catch {}
  process.exit(typeof exitCode==='number' ? exitCode : 0)
}
process.on('SIGTERM',()=>void shutdown(0))
process.on('SIGINT',()=>void shutdown(0))
process.on('unhandledRejection',reason=>{
  const msg=redact(String(reason?.stack || reason?.message || reason || 'unknown_rejection'),cfg).slice(0,500)
  console.error('[Hub unhandledRejection]',msg)
})
process.on('uncaughtException',err=>{
  const msg=redact(String(err?.stack || err?.message || err || 'unknown_exception'),cfg).slice(0,600)
  console.error('[Hub uncaughtException]',msg)
  void shutdown(1)
})
