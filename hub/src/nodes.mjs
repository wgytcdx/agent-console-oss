import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {fail,now} from './config.mjs'
import {detectProjectReleaseKind} from './self-iterate.mjs'

export const VALID_EXECUTION_NODES=['mac','win']
export const MAC_ONLY_AGENTS=new Set(['alice','dot','grok','cloudbase-image'])
export const DEFAULT_WIN_NODE={
  id:'win',
  name:'win-worker',
  hostname:'win-worker',
  platform:'win32',
  tailscale_ip:'',
  port:42862,
  magpie_port:3425
}
export const DEFAULT_HEARTBEAT_MAX_AGE_MS=90*1000
export const DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS=45*1000
const TAILSCALE_IPV4_RE=/^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}$/
const WIN_ABS_PATH_RE=/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/
const REMOTE_GIT_URL_RE=/^(?:https?:\/\/|ssh:\/\/|git@)/i

export function isTailscaleIp(ip) {
  return typeof ip==='string' && TAILSCALE_IPV4_RE.test(ip.trim())
}

export function isWindowsAbsPath(p) {
  return typeof p==='string' && WIN_ABS_PATH_RE.test(p.trim())
}

export function isRemoteGitUrl(p) {
  return typeof p==='string' && REMOTE_GIT_URL_RE.test(p.trim())
}

export function isValidRepositoryPath(repo,executionNode='mac') {
  if(typeof repo!=='string' || !repo.trim()) return false
  const clean=repo.trim()
  if(path.isAbsolute(clean)) return true
  if(executionNode==='win') {
    return isWindowsAbsPath(clean) || isRemoteGitUrl(clean)
  }
  return false
}

export function winAgentBlockReason(assignee) {
  if(assignee==='alice') return '远端协同为异步回执通道，由 Hub 统一收发，无需落 Win 节点'
  if(assignee==='dot') return '本机 Codex 为 Mac 本机原生实例，仅在 Mac 节点运行，不支持派发至 Win 节点'
  if(assignee==='grok' || assignee==='cloudbase-image') return `${assignee} 仅在 Mac Hub 节点提供，不支持派发至 Win 节点`
  return null
}

export function normalizeExecutionNode(value,{defaultValue='mac'}={}) {
  if(value===undefined || value===null || value==='') return defaultValue
  const norm=String(value).trim().toLowerCase()
  if(!VALID_EXECUTION_NODES.includes(norm)) {
    fail(`不支持的执行节点: ${value}（可选 mac / win）`,400,'invalid_execution_node')
  }
  return norm
}

/**
 * Maps internal task assignee IDs to canonical Win worker readiness keys.
 * Internal agent IDs are NEVER migrated or renamed.
 */
export function agentHealthKeyFor(assignee) {
  if(!assignee) return null
  if(assignee==='whale' || assignee==='dsh') return 'dsh'
  if(assignee==='codex' || assignee==='codex-plan' || assignee==='codex-review') return 'codex'
  if(assignee==='gemini' || assignee==='gemini-plan') return 'gemini'
  if(assignee==='claude' || assignee==='claude-plan') return 'claude'
  return assignee
}

export function isMacOnlyProjectDir(repoPath) {
  if(!repoPath || typeof repoPath!=='string' || !fs.existsSync(repoPath)) return false
  const kind=detectProjectReleaseKind(repoPath)
  if(kind==='macos_app_script' || kind==='macos_app') return true
  try {
    const entries=fs.readdirSync(repoPath,{withFileTypes:true})
    if(entries.some(e=>e.isDirectory() && /\.(?:xcodeproj|xcworkspace)$/i.test(e.name))) {
      // If it also has Android/Windows/Node markers, treat as multi-platform; pure Apple project stays Mac-only.
      const hasCrossPlatform=fs.existsSync(path.join(repoPath,'package.json')) ||
        fs.existsSync(path.join(repoPath,'android','gradlew')) ||
        fs.existsSync(path.join(repoPath,'gradlew'))
      if(!hasCrossPlatform) return true
    }
  } catch {}
  return false
}

export function projectNodeCompatibility(repoPath) {
  if(!repoPath) {
    return {
      project_kind:'none',
      allowed_nodes:['mac','win'],
      win_supported:true,
      win_block_reason:null
    }
  }
  const kind=detectProjectReleaseKind(repoPath)
  if(isMacOnlyProjectDir(repoPath)) {
    return {
      project_kind:kind==='plain' ? 'macos_app' : kind,
      allowed_nodes:['mac'],
      win_supported:false,
      win_block_reason:'macOS .app 类工程仅允许在 Mac 节点构建与发布，禁止指派至 Win 节点'
    }
  }
  return {
    project_kind:kind,
    allowed_nodes:['mac','win'],
    win_supported:true,
    win_block_reason:null
  }
}

export function ensureNodeTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      hostname TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'win32',
      tailscale_ip TEXT NOT NULL DEFAULT '',
      port INTEGER NOT NULL DEFAULT 42862,
      status TEXT NOT NULL DEFAULT 'offline',
      tailscale_online INTEGER NOT NULL DEFAULT 0,
      worker_online INTEGER NOT NULL DEFAULT 0,
      magpie_ok INTEGER NOT NULL DEFAULT 0,
      magpie_url TEXT NOT NULL DEFAULT 'http://127.0.0.1:3425',
      last_heartbeat_at TEXT,
      last_probe_at TEXT,
      version TEXT NOT NULL DEFAULT '',
      agents_json TEXT NOT NULL DEFAULT '{}',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      git_credentials_json TEXT NOT NULL DEFAULT '{}',
      policy_version TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS node_usage_entries (
      run_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      node_id TEXT NOT NULL DEFAULT 'mac',
      agent TEXT NOT NULL DEFAULT '',
      provider TEXT,
      model TEXT,
      tokens INTEGER,
      cost_usd REAL,
      outcome TEXT NOT NULL DEFAULT 'complete',
      attribution_mode TEXT NOT NULL DEFAULT 'unknown',
      ts TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS node_usage_node_agent_idx ON node_usage_entries(node_id, agent, ts DESC);
  `)
}

function parseJsonObj(raw) {
  try {
    const val=JSON.parse(raw || '{}')
    return val && typeof val==='object' && !Array.isArray(val) ? val : {}
  } catch {
    return {}
  }
}

function defaultTcpProbe(host,port,timeoutMs=1800) {
  return new Promise(resolve=>{
    if(!host || !Number.isInteger(port) || port<1 || port>65535) {
      return resolve({ok:false,error:'invalid_endpoint',latency_ms:null})
    }
    const started=Date.now()
    const sock=net.createConnection({host,port})
    let settled=false
    const finish=(ok,error=null)=>{
      if(settled) return
      settled=true
      try {sock.destroy()} catch {}
      resolve({ok,error,latency_ms:ok ? Date.now()-started : null})
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect',()=>finish(true))
    sock.once('timeout',()=>finish(false,'timeout'))
    sock.once('error',err=>finish(false,err?.code || err?.message || 'connect_error'))
  })
}

function defaultHttpJsonRequest({host,port,method='GET',pathname='/worker/health',token='',body=null,timeoutMs=8000}) {
  return new Promise((resolve,reject)=>{
    const payload=body!==null ? Buffer.from(JSON.stringify(body),'utf8') : null
    const headers={
      'Accept':'application/json',
      'User-Agent':'agent-console-hub/0.10.0',
      ...(token ? {'Authorization':`Bearer ${token}`} : {}),
      ...(payload ? {'Content-Type':'application/json; charset=utf-8','Content-Length':String(payload.length)} : {})
    }
    const MAX_NODE_HTTP_BYTES=96*1024*1024
    const req=http.request({host,port,method,path:pathname,headers,timeout:timeoutMs},res=>{
      const chunks=[]
      let totalBytes=0
      let abortedTooLarge=false
      res.on('data',c=>{
        totalBytes+=c.length
        if(totalBytes>MAX_NODE_HTTP_BYTES) {
          abortedTooLarge=true
          req.destroy(Object.assign(new Error('Win 节点响应体超过 96 MiB 安全上限'),{code:'ERR_RESPONSE_TOO_LARGE'}))
          return
        }
        chunks.push(c)
      })
      res.on('end',()=>{
        if(abortedTooLarge) return
        const text=Buffer.concat(chunks).toString('utf8')
        let data={}
        try {data=text ? JSON.parse(text) : {}} catch {data={raw:text}}
        resolve({status:res.statusCode || 0,data,ok:(res.statusCode || 0)>=200 && (res.statusCode || 0)<300})
      })
    })
    req.on('timeout',()=>{
      req.destroy(Object.assign(new Error('Win 节点请求超时'),{code:'ETIMEDOUT'}))
    })
    req.on('error',reject)
    if(payload) req.write(payload)
    req.end()
  })
}

export class NodeManager {
  constructor(db,cfg={},options={}) {
    this.db=db
    this.cfg=cfg
    this.heartbeatMaxAgeMs=options.heartbeatMaxAgeMs ?? cfg.nodes?.heartbeatMaxAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS
    const rawPersistMs=options.heartbeatPersistIntervalMs ?? cfg.nodes?.heartbeatPersistIntervalMs ?? DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS
    this.heartbeatPersistIntervalMs=Number.isFinite(rawPersistMs) && rawPersistMs>=0 ? rawPersistMs : DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS
    this._clock=typeof options.clock==='function' ? options.clock : ()=>Date.now()
    this.recordHeartbeatOnlyWrite=typeof options.recordHeartbeatOnlyWrite==='function'
      ? options.recordHeartbeatOnlyWrite
      : (typeof db?._recordHeartbeatOnlyWrite==='function' ? db._recordHeartbeatOnlyWrite : null)
    this._memHeartbeats=new Map()
    this.tcpProbe=options.tcpProbe || defaultTcpProbe
    this.httpRequest=options.httpRequest || defaultHttpJsonRequest
    this.localHealthProvider=options.localHealthProvider || null
    ensureNodeTables(this.db)
    this.ensureDefaultWinNode()
  }

  winConfig() {
    const raw=this.cfg?.nodes?.win || {}
    const ip=typeof raw.tailscaleIp==='string' && raw.tailscaleIp.trim()
      ? raw.tailscaleIp.trim()
      : (typeof raw.host==='string' && raw.host.trim() ? raw.host.trim() : DEFAULT_WIN_NODE.tailscale_ip)
    const port=Number.isInteger(raw.port) && raw.port>=1 && raw.port<=65535 ? raw.port : DEFAULT_WIN_NODE.port
    const hostname=typeof raw.hostname==='string' && raw.hostname.trim() ? raw.hostname.trim() : DEFAULT_WIN_NODE.hostname
    const name=typeof raw.name==='string' && raw.name.trim() ? raw.name.trim() : hostname
    const token=typeof raw.token==='string' && raw.token.trim() ? raw.token.trim() : (this.cfg?.token || '')
    const allowLoopbackTest=raw.allowLoopbackTest===true || ip==='127.0.0.1'
    return {id:'win',name,hostname,platform:'win32',tailscale_ip:ip,port,token,allowLoopbackTest}
  }

  ensureDefaultWinNode() {
    const wc=this.winConfig()
    const ts=now()
    const existing=this.db.prepare('SELECT id FROM execution_nodes WHERE id=?').get('win')
    if(!existing) {
      this.db.prepare(`INSERT INTO execution_nodes(
        id,name,hostname,platform,tailscale_ip,port,status,tailscale_online,worker_online,magpie_ok,magpie_url,updated_at
      ) VALUES('win',?,?, 'win32', ?, ?, 'offline', 0, 0, 0, 'http://127.0.0.1:3425', ?)`)
        .run(wc.name,wc.hostname,wc.tailscale_ip,wc.port,ts)
    } else if(this.cfg?.nodes?.win) {
      this._memHeartbeats.delete('win')
      this.db.prepare('UPDATE execution_nodes SET name=?,hostname=?,tailscale_ip=?,port=?,updated_at=? WHERE id=?')
        .run(wc.name,wc.hostname,wc.tailscale_ip,wc.port,ts,'win')
    }
  }

  isHeartbeatFresh(lastHeartbeatAt,nowMs=this._clock()) {
    if(!lastHeartbeatAt) return false
    const parsed=Date.parse(lastHeartbeatAt)
    if(!Number.isFinite(parsed)) return false
    return (nowMs-parsed)<=this.heartbeatMaxAgeMs && (nowMs-parsed)>=-60_000
  }

  heartbeatAgeSeconds(lastHeartbeatAt,nowMs=this._clock()) {
    if(!lastHeartbeatAt) return null
    const parsed=Date.parse(lastHeartbeatAt)
    if(!Number.isFinite(parsed)) return null
    return Math.max(0,Math.round((nowMs-parsed)/1000))
  }

  macNodeView() {
    const local=typeof this.localHealthProvider==='function' ? this.localHealthProvider() : {}
    const agyAuth=local.agyAuth || null
    const agyOk=Boolean(local.agyOk)
    const agyProcOk=local.agyProcessOk ?? (agyAuth ? agyAuth.state!=='cli_missing' : agyOk)
    const agyPlanTag=/ultra/i.test(String(this.cfg?.phase2?.agyPlan || '')) ? 'Ultra(20x) ' : ''
    const agyDetail=agyOk
      ? `Antigravity ${agyPlanTag}登录态 (${agyAuth?.account || this.cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || '未配置'})`
      : (agyAuth?.summary ? `${agyAuth.summary} · 下一步：${agyAuth.nextStep}` : 'Antigravity 登录态未就绪')
    const codexOk=Boolean(local.codexOk)
    const dotOk=local.dotOk!==undefined ? Boolean(local.dotOk) : codexOk
    const dshOk=local.dshOk!==false
    const magpieOk=local.magpieOk!==false
    const ts=now()
    const macName=String(this.cfg?.nodes?.mac?.name || this.cfg?.nodes?.mac?.hostname || os.hostname() || 'Mac Hub').trim()
    const macHost=String(this.cfg?.nodes?.mac?.hostname || this.cfg?.nodes?.mac?.name || os.hostname() || 'Mac Hub').trim()
    return {
      id:'mac',
      name:macName,
      hostname:macHost,
      platform:process.platform,
      is_local:true,
      tailscale_ip:this.cfg?.tailscaleIp || '127.0.0.1',
      port:this.cfg?.port || 42861,
      status:'online',
      online:true,
      tailscale_online:Boolean(this.cfg?.tailscaleIp),
      worker_online:true,
      heartbeat_fresh:true,
      heartbeat_age_seconds:0,
      last_heartbeat_at:ts,
      magpie_ok:magpieOk,
      magpie_url:'http://127.0.0.1:3425',
      version:'0.16.0',
      supported_project_kinds:['agent_console','macos_app_script','android_gradle','node_package','swift_package','cargo_rust','go_module','git_static','plain'],
      agents:{
        alice:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,channel:'feishu_mailbox',detail:'远端异步回执通道'},
        dsh:{ready:dshOk && magpieOk,process_ok:dshOk,auth_valid:true,magpie_ok:magpieOk,instance:'mac-primary',detail:'Mac 主实例'},
        codex:{ready:codexOk && magpieOk,process_ok:codexOk,auth_valid:codexOk,magpie_ok:magpieOk,model:'auto/gpt-6.2-sol',detail:'Magpie auto · Business + Plus'},
        dot:{ready:dotOk,process_ok:dotOk,auth_valid:dotOk,magpie_ok:magpieOk,model:'auto/gpt-6.2-sol',detail:'本机 ~/.codex · 控制台全权限'},
        antigravity:{ready:agyOk,process_ok:agyProcOk,auth_valid:agyOk,auth_state:agyAuth?.state || (agyOk?'ready':'unavailable'),magpie_ok:magpieOk,account:agyAuth?.account || this.cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || '未配置',detail:agyDetail,...(agyAuth?.nextStep ? {next_step:agyAuth.nextStep} : {})},
        gemini:{ready:agyOk,process_ok:agyProcOk,auth_valid:agyOk,auth_state:agyAuth?.state || (agyOk?'ready':'unavailable'),magpie_ok:magpieOk,channel:'antigravity',detail:agyOk ? '经 Antigravity 通道' : agyDetail,...(agyAuth?.nextStep ? {next_step:agyAuth.nextStep} : {})},
        claude:{ready:agyOk,process_ok:agyProcOk,auth_valid:agyOk,auth_state:agyAuth?.state || (agyOk?'ready':'unavailable'),magpie_ok:magpieOk,channel:'antigravity',detail:agyOk ? 'Claude(Anti) 经 Antigravity 通道' : agyDetail,...(agyAuth?.nextStep ? {next_step:agyAuth.nextStep} : {})},
        grok:{ready:Boolean(local.grokOk),process_ok:Boolean(local.grokOk),auth_valid:Boolean(local.grokOk),magpie_ok:true,detail:'本机 CLI'},
        'cloudbase-image':{ready:Boolean(local.imageOk),process_ok:Boolean(local.imageOk),auth_valid:Boolean(local.imageOk),magpie_ok:true,detail:'CloudBase 混元桥'}
      },
      capabilities:{
        auto_release:true,
        macos_app:true,
        android_gradle:true,
        node_package:true,
        windows_desktop:false
      },
      git_credentials:{ready:true,mode:'macos_keychain_or_ssh'}
    }
  }

  hydrateRemoteNode(row,nowMs=this._clock()) {
    if(!row) return null
    const fresh=this.isHeartbeatFresh(row.last_heartbeat_at,nowMs)
    const workerOnline=Boolean(row.worker_online) && fresh
    const tailscaleOnline=Boolean(row.tailscale_online) && (fresh || this.isHeartbeatFresh(row.last_probe_at,nowMs))
    const magpieOk=Boolean(row.magpie_ok) && workerOnline
    const rawAgents=parseJsonObj(row.agents_json)
    const agents={}
    for(const key of ['dsh','codex','antigravity','gemini','claude']) {
      const a=rawAgents[key] && typeof rawAgents[key]==='object' ? rawAgents[key] : {}
      const processOk=Boolean(a.process_ok) && workerOnline
      const authValid=Boolean(a.auth_valid) && workerOnline
      const agentMagpieOk=(a.magpie_ok!==undefined ? Boolean(a.magpie_ok) : Boolean(row.magpie_ok)) && workerOnline
      const ready=workerOnline && tailscaleOnline && processOk && authValid && agentMagpieOk && (a.ready!==false)
      agents[key]={
        ...a,
        ready,
        process_ok:processOk,
        auth_valid:authValid,
        magpie_ok:agentMagpieOk,
        detail:a.detail || (!workerOnline ? 'Win 执行端离线' : !processOk ? '进程或 CLI 未就绪' : !authValid ? '登录态未校验通过' : !agentMagpieOk ? 'Magpie 3425 不可达' : '就绪')
      }
    }
    const online=tailscaleOnline && workerOnline
    const status=online ? (magpieOk ? 'online' : 'degraded') : 'offline'
    return {
      id:row.id,
      name:row.name || DEFAULT_WIN_NODE.name,
      hostname:row.hostname || DEFAULT_WIN_NODE.hostname,
      platform:row.platform || 'win32',
      is_local:false,
      tailscale_ip:row.tailscale_ip || DEFAULT_WIN_NODE.tailscale_ip,
      port:row.port || DEFAULT_WIN_NODE.port,
      status,
      online,
      tailscale_online:tailscaleOnline,
      worker_online:workerOnline,
      heartbeat_fresh:fresh,
      heartbeat_age_seconds:this.heartbeatAgeSeconds(row.last_heartbeat_at,nowMs),
      last_heartbeat_at:row.last_heartbeat_at || null,
      last_probe_at:row.last_probe_at || null,
      magpie_ok:magpieOk,
      magpie_url:row.magpie_url || 'http://127.0.0.1:3425',
      version:row.version || '',
      policy_version:row.policy_version || '',
      supported_project_kinds:['agent_console','android_gradle','node_package','windows_desktop','cargo_rust','go_module','git_static','plain'],
      agents,
      capabilities:{
        auto_release:true,
        macos_app:false,
        android_gradle:true,
        node_package:true,
        windows_desktop:true,
        ...parseJsonObj(row.capabilities_json)
      },
      git_credentials:parseJsonObj(row.git_credentials_json),
      meta:parseJsonObj(row.meta_json),
      updated_at:row.updated_at
    }
  }

  get(nodeId='mac') {
    const norm=normalizeExecutionNode(nodeId)
    if(norm==='mac') return this.macNodeView()
    const row=this.db.prepare('SELECT * FROM execution_nodes WHERE id=?').get(norm)
    if(!row) return null
    const nowMs=this._clock()
    const mem=this._memHeartbeats.get(norm)
    if(mem) {
      if(row.last_heartbeat_at===mem.dbLastHeartbeatAt) {
        return this.hydrateRemoteNode({
          ...row,
          last_heartbeat_at:mem.lastHeartbeatAt,
          last_probe_at:mem.lastProbeAt,
          updated_at:mem.lastHeartbeatAt
        },nowMs)
      }
      this._memHeartbeats.delete(norm)
    }
    return this.hydrateRemoteNode(row,nowMs)
  }

  list() {
    const win=this.get('win')
    return [this.macNodeView(),...(win ? [win] : [])]
  }

  recordHeartbeat(nodeId,payload={}) {
    const norm=normalizeExecutionNode(nodeId)
    if(norm==='mac') fail('本地 Mac 节点无需上报远端心跳',400,'invalid_heartbeat_node')
    const wc=this.winConfig()
    const nowMs=this._clock()
    const ts=new Date(nowMs).toISOString()
    const rawWinCfg=this.cfg?.nodes?.win || {}
    const pinnedIp=typeof rawWinCfg.tailscaleIp==='string' && rawWinCfg.tailscaleIp.trim()
      ? rawWinCfg.tailscaleIp.trim()
      : (typeof rawWinCfg.host==='string' && rawWinCfg.host.trim() ? rawWinCfg.host.trim() : '')
    const pinnedPort=Number.isInteger(rawWinCfg.port) && rawWinCfg.port>=1 && rawWinCfg.port<=65535 ? rawWinCfg.port : null
    const candidateIp=typeof payload.tailscale_ip==='string' && payload.tailscale_ip.trim()
      ? payload.tailscale_ip.trim()
      : wc.tailscale_ip
    // Pin configured Win node endpoint when explicitly set in config.json so untrusted heartbeat payloads cannot redirect Hub requests
    const reportedIp=pinnedIp || candidateIp
    const ipMismatch=Boolean(pinnedIp && typeof payload.tailscale_ip==='string' && payload.tailscale_ip.trim() && payload.tailscale_ip.trim()!==pinnedIp)
    const validIp=!ipMismatch && (isTailscaleIp(reportedIp) || (wc.allowLoopbackTest && reportedIp==='127.0.0.1'))
    const tailscaleOnline=payload.tailscale_online!==false && validIp
    const port=pinnedPort ?? (Number.isInteger(payload.port) && payload.port>=1 && payload.port<=65535 ? payload.port : wc.port)
    const magpieOk=Boolean(payload.magpie_ok ?? payload.magpie?.ok)
    const magpieUrl=typeof payload.magpie_url==='string' && payload.magpie_url.trim()
      ? payload.magpie_url.trim()
      : (payload.magpie?.url || 'http://127.0.0.1:3425')
    const agents=payload.agents && typeof payload.agents==='object' && !Array.isArray(payload.agents) ? {...payload.agents} : {}
    // Ensure Gemini and Claude(Anti) inherit Antigravity readiness when not separately specified
    const agy=agents.antigravity && typeof agents.antigravity==='object' ? agents.antigravity : null
    if(agy) {
      if(!agents.gemini) agents.gemini={...agy,channel:'antigravity'}
      if(!agents.claude) agents.claude={...agy,channel:'antigravity'}
    }
    const capabilities=payload.capabilities && typeof payload.capabilities==='object' ? payload.capabilities : {}
    const gitCreds=payload.git_credentials && typeof payload.git_credentials==='object' ? payload.git_credentials : {}
    const meta={
      ...(payload.meta && typeof payload.meta==='object' ? payload.meta : {}),
      ...(Array.isArray(payload.active_tasks) ? {active_tasks:payload.active_tasks.filter(x=>typeof x==='string')} : {}),
      ...(payload.active_runs && typeof payload.active_runs==='object' && !Array.isArray(payload.active_runs) ? {active_runs:payload.active_runs} : {}),
      ...(Array.isArray(payload.pending_completions) ? {pending_completions:payload.pending_completions.slice(0,50)} : {})
    }
    const hostname=typeof payload.hostname==='string' && payload.hostname.trim() ? payload.hostname.trim() : wc.hostname
    const name=typeof payload.name==='string' && payload.name.trim() ? payload.name.trim() : hostname
    const version=typeof payload.version==='string' ? payload.version.trim().slice(0,40) : ''
    const policyVersion=typeof payload.policy_version==='string' ? payload.policy_version.trim().slice(0,80) : ''
    const status=tailscaleOnline ? (magpieOk ? 'online' : 'degraded') : 'offline'
    const tailscaleOnlineInt=tailscaleOnline ? 1 : 0
    const magpieOkInt=magpieOk ? 1 : 0
    const agentsJson=JSON.stringify(agents)
    const capabilitiesJson=JSON.stringify(capabilities)
    const gitCredsJson=JSON.stringify(gitCreds)
    const metaJson=JSON.stringify(meta)

    const existing=this.db.prepare('SELECT * FROM execution_nodes WHERE id=?').get(norm)
    let mem=this._memHeartbeats.get(norm) || null
    if(mem && (!existing || existing.last_heartbeat_at!==mem.dbLastHeartbeatAt)) {
      this._memHeartbeats.delete(norm)
      mem=null
    }
    const prevEffectiveHb=mem ? mem.lastHeartbeatAt : (existing?.last_heartbeat_at || null)
    const wasFresh=Boolean(existing && Number(existing.worker_online)===1 && this.isHeartbeatFresh(prevEffectiveHb,nowMs))
    const stateUnchanged=Boolean(
      existing &&
      wasFresh &&
      existing.name===name &&
      existing.hostname===hostname &&
      existing.tailscale_ip===reportedIp &&
      Number(existing.port)===port &&
      existing.status===status &&
      Number(existing.tailscale_online)===tailscaleOnlineInt &&
      Number(existing.worker_online)===1 &&
      Number(existing.magpie_ok)===magpieOkInt &&
      existing.magpie_url===magpieUrl &&
      existing.version===version &&
      existing.policy_version===policyVersion &&
      existing.agents_json===agentsJson &&
      existing.capabilities_json===capabilitiesJson &&
      existing.git_credentials_json===gitCredsJson &&
      existing.meta_json===metaJson
    )

    if(stateUnchanged) {
      const lastPersistedMs=mem?.persistedAtMs ?? (Date.parse(existing.last_heartbeat_at || '') || 0)
      if(nowMs-lastPersistedMs<this.heartbeatPersistIntervalMs) {
        this._memHeartbeats.set(norm,{
          lastHeartbeatAt:ts,
          lastProbeAt:ts,
          dbLastHeartbeatAt:existing.last_heartbeat_at,
          persistedAtMs:lastPersistedMs,
          dirty:true
        })
        return {...this.get(norm),statusChanged:false}
      }
      const persistHeartbeatOnly=()=>{
        this.db.prepare('UPDATE execution_nodes SET last_heartbeat_at=?,last_probe_at=?,updated_at=? WHERE id=?')
          .run(ts,ts,ts,norm)
      }
      if(this.recordHeartbeatOnlyWrite) this.recordHeartbeatOnlyWrite(persistHeartbeatOnly)
      else persistHeartbeatOnly()
      this._memHeartbeats.set(norm,{
        lastHeartbeatAt:ts,
        lastProbeAt:ts,
        dbLastHeartbeatAt:ts,
        persistedAtMs:nowMs,
        dirty:false
      })
      return {...this.get(norm),statusChanged:false}
    }

    this.db.prepare(`INSERT INTO execution_nodes(
      id,name,hostname,platform,tailscale_ip,port,status,tailscale_online,worker_online,magpie_ok,magpie_url,
      last_heartbeat_at,last_probe_at,version,agents_json,capabilities_json,git_credentials_json,policy_version,meta_json,updated_at
    ) VALUES(?,?,?,'win32',?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,
      hostname=excluded.hostname,
      tailscale_ip=excluded.tailscale_ip,
      port=excluded.port,
      status=excluded.status,
      tailscale_online=excluded.tailscale_online,
      worker_online=1,
      magpie_ok=excluded.magpie_ok,
      magpie_url=excluded.magpie_url,
      last_heartbeat_at=excluded.last_heartbeat_at,
      last_probe_at=excluded.last_probe_at,
      version=excluded.version,
      agents_json=excluded.agents_json,
      capabilities_json=excluded.capabilities_json,
      git_credentials_json=excluded.git_credentials_json,
      policy_version=excluded.policy_version,
      meta_json=excluded.meta_json,
      updated_at=excluded.updated_at`).run(
      norm,name,hostname,reportedIp,port,status,tailscaleOnlineInt,magpieOkInt,magpieUrl,
      ts,ts,version,agentsJson,capabilitiesJson,gitCredsJson,policyVersion,metaJson,ts
    )
    this._memHeartbeats.set(norm,{
      lastHeartbeatAt:ts,
      lastProbeAt:ts,
      dbLastHeartbeatAt:ts,
      persistedAtMs:nowMs,
      dirty:false
    })
    return {...this.get(norm),statusChanged:true}
  }

  flushHeartbeats() {
    let flushed=0
    for(const [nodeId,mem] of this._memHeartbeats.entries()) {
      if(!mem?.dirty) continue
      try {
        const row=this.db.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get(nodeId)
        if(!row || row.last_heartbeat_at!==mem.dbLastHeartbeatAt) {
          this._memHeartbeats.delete(nodeId)
          continue
        }
        const persist=()=>{
          this.db.prepare('UPDATE execution_nodes SET last_heartbeat_at=?,last_probe_at=?,updated_at=? WHERE id=?')
            .run(mem.lastHeartbeatAt,mem.lastProbeAt,mem.lastHeartbeatAt,nodeId)
        }
        if(this.recordHeartbeatOnlyWrite) this.recordHeartbeatOnlyWrite(persist)
        else persist()
        mem.dbLastHeartbeatAt=mem.lastHeartbeatAt
        mem.persistedAtMs=this._clock()
        mem.dirty=false
        flushed++
      } catch {}
    }
    return flushed
  }

  shutdown() {
    return this.flushHeartbeats()
  }

  /**
   * Actively probes Win worker over Tailscale (TCP + /worker/health) and refreshes persisted node status.
   */
  async probeNode(nodeId='win') {
    const norm=normalizeExecutionNode(nodeId)
    if(norm==='mac') return this.macNodeView()
    const wc=this.winConfig()
    const current=this.get(norm)
    const host=current?.tailscale_ip || wc.tailscale_ip
    const port=current?.port || wc.port
    const ts=new Date(this._clock()).toISOString()
    const ipAllowed=isTailscaleIp(host) || (wc.allowLoopbackTest && host==='127.0.0.1')
    if(!ipAllowed) {
      this._memHeartbeats.delete(norm)
      this.db.prepare("UPDATE execution_nodes SET status='offline',tailscale_online=0,worker_online=0,last_probe_at=?,updated_at=? WHERE id=?")
        .run(ts,ts,norm)
      return this.get(norm)
    }
    let tcp=await this.tcpProbe(host,port,2800)
    if(!tcp.ok && tcp.error==='timeout') {
      // Idle Tailscale peers behind DERP relays may need the first SYN to wake the tunnel; retry once immediately.
      tcp=await this.tcpProbe(host,port,2500)
    }
    if(!tcp.ok) {
      this._memHeartbeats.delete(norm)
      this.db.prepare("UPDATE execution_nodes SET status='offline',tailscale_online=0,worker_online=0,last_probe_at=?,updated_at=? WHERE id=?")
        .run(ts,ts,norm)
      return this.get(norm)
    }
    try {
      const resp=await this.httpRequest({
        host,
        port,
        method:'GET',
        pathname:'/worker/health',
        token:wc.token,
        timeoutMs:3500
      })
      if(resp.ok && resp.data && typeof resp.data==='object') {
        return this.recordHeartbeat(norm,{
          ...resp.data,
          tailscale_ip:host,
          port,
          tailscale_online:true
        })
      }
      this._memHeartbeats.delete(norm)
      this.db.prepare("UPDATE execution_nodes SET status='offline',tailscale_online=1,worker_online=0,last_probe_at=?,updated_at=? WHERE id=?")
        .run(ts,ts,norm)
      return this.get(norm)
    } catch {
      this._memHeartbeats.delete(norm)
      this.db.prepare("UPDATE execution_nodes SET status='offline',tailscale_online=1,worker_online=0,last_probe_at=?,updated_at=? WHERE id=?")
        .run(ts,ts,norm)
      return this.get(norm)
    }
  }

  /**
   * 3-stage pre-dispatch health check (Requirement §2):
   * 1) tailscale: Win joined Tailscale and online (configured Tailscale address reachable)
   * 2) worker: Win worker service online with fresh heartbeat
   * 3) agent: target Agent ready (process alive, login valid, Magpie 3425 reachable)
   */
  checkDispatchReadiness(nodeId,assignee=null,{nowMs=this._clock()}={}) {
    const norm=normalizeExecutionNode(nodeId)
    const checkedAt=new Date(nowMs).toISOString()
    if(norm==='mac') {
      return {
        ok:true,
        node_id:'mac',
        failed_stage:null,
        code:null,
        blocker_detail:'',
        checks:{
          tailscale:{ok:true,detail:'本地 Mac 节点直接执行'},
          worker:{ok:true,detail:'Hub 本机常驻在线'},
          agent:{ok:true,agent:assignee || null,detail:'由 Mac 本机适配器核验'}
        },
        checked_at:checkedAt
      }
    }

    const node=this.get(norm)
    const wc=this.winConfig()
    const targetIp=node?.tailscale_ip || wc.tailscale_ip
    const validTailIp=isTailscaleIp(targetIp) || (wc.allowLoopbackTest && targetIp==='127.0.0.1')
    const tailOk=Boolean(validTailIp && node?.tailscale_online)
    const tailCheck={
      ok:tailOk,
      ip:targetIp,
      detail:tailOk
        ? `Tailscale 在线可达 (${targetIp})`
        : (!validTailIp ? `非合法 Tailscale IP (${targetIp || '未配置'})` : `Win 节点 Tailscale 离线或 ${targetIp} 不可达`)
    }

    const fresh=Boolean(node && this.isHeartbeatFresh(node.last_heartbeat_at,nowMs))
    const workerOk=Boolean(node?.worker_online && fresh)
    const ageSec=node?.heartbeat_age_seconds
    const workerCheck={
      ok:workerOk,
      last_heartbeat_at:node?.last_heartbeat_at || null,
      age_seconds:ageSec,
      detail:workerOk
        ? `Win 执行端在线（心跳 ${ageSec ?? 0}s 前）`
        : (!node?.last_heartbeat_at ? 'Win 执行端尚未上报心跳' : `Win 执行端心跳已超时或离线（上次心跳 ${ageSec ?? '?'}s 前）`)
    }

    const agentKey=agentHealthKeyFor(assignee)
    let agentCheck
    if(!agentKey) {
      const anyMagpie=Boolean(node?.magpie_ok && workerOk)
      agentCheck={
        ok:anyMagpie,
        agent:null,
        magpie_ok:anyMagpie,
        detail:anyMagpie ? 'Magpie 3425 网关就绪' : 'Win 本机 Magpie 网关 (127.0.0.1:3425) 不可达'
      }
    } else if(agentKey==='alice') {
      agentCheck={
        ok:false,
        agent:'alice',
        process_ok:false,
        auth_valid:false,
        magpie_ok:Boolean(node?.magpie_ok),
        detail:'远端协同为异步回执通道，不落 Win 节点执行'
      }
    } else {
      const aInfo=node?.agents?.[agentKey] || null
      const processOk=Boolean(aInfo?.process_ok && workerOk)
      const authValid=Boolean(aInfo?.auth_valid && workerOk)
      const magpieOk=Boolean((aInfo?.magpie_ok ?? node?.magpie_ok) && workerOk)
      const ready=Boolean(aInfo?.ready && processOk && authValid && magpieOk)
      const reasons=[]
      if(!processOk) reasons.push('进程/CLI 未就绪')
      if(!authValid) reasons.push('登录态无效或未验证')
      if(!magpieOk) reasons.push('Magpie 3425 不可达')
      agentCheck={
        ok:ready,
        agent:agentKey,
        process_ok:processOk,
        auth_valid:authValid,
        magpie_ok:magpieOk,
        ...(aInfo?.account ? {account:aInfo.account} : {}),
        ...(aInfo?.instance ? {instance:aInfo.instance} : {}),
        ...(aInfo?.model ? {model:aInfo.model} : {}),
        detail:ready
          ? (aInfo?.detail || `${agentKey} 已就绪（进程/登录态/Magpie 3425 均正常）`)
          : `${agentKey} 未就绪：${reasons.join('、') || aInfo?.detail || '健康检查未通过'}`
      }
    }

    const failedStage=!tailCheck.ok ? 'tailscale' : !workerCheck.ok ? 'worker' : !agentCheck.ok ? 'agent' : null
    const code=failedStage==='tailscale'
      ? 'node_tailscale_offline'
      : failedStage==='worker'
        ? 'node_worker_offline'
        : failedStage==='agent'
          ? 'node_agent_not_ready'
          : null
    const failedParts=[]
    if(!tailCheck.ok) failedParts.push(`①Tailscale: ${tailCheck.detail}`)
    if(!workerCheck.ok) failedParts.push(`②Win服务: ${workerCheck.detail}`)
    if(!agentCheck.ok) failedParts.push(`③Agent就绪: ${agentCheck.detail}`)
    return {
      ok:!failedStage,
      node_id:norm,
      node_name:node?.name || wc.name,
      failed_stage:failedStage,
      code,
      blocker_detail:failedParts.join('；'),
      checks:{tailscale:tailCheck,worker:workerCheck,agent:agentCheck},
      checked_at:checkedAt
    }
  }

  async sendWorkerRequest(nodeId,method,pathname,body=null,{timeoutMs=15000}={}) {
    const norm=normalizeExecutionNode(nodeId)
    if(norm==='mac') fail('本地 Mac 节点不支持远端 Worker 请求',400)
    const wc=this.winConfig()
    const node=this.get(norm)
    const host=node?.tailscale_ip || wc.tailscale_ip
    const port=node?.port || wc.port
    if(!isTailscaleIp(host) && !(wc.allowLoopbackTest && host==='127.0.0.1')) {
      fail(`拒绝向非 Tailscale 地址 (${host}) 发送派单请求`,403,'node_non_tailscale_host')
    }
    return await this.httpRequest({
      host,
      port,
      method,
      pathname,
      token:wc.token,
      body,
      timeoutMs
    })
  }

  async dispatchTaskToWorker(nodeId,payload) {
    const syncRepository=Boolean(payload.repository_bundle)
    const endpoint=syncRepository ? '/worker/tasks/run-with-repository' : '/worker/tasks/run'
    return await this.sendWorkerRequest(nodeId,'POST',endpoint,payload,{timeoutMs:syncRepository ? 120000 : 15000})
  }

  async stopTaskOnWorker(nodeId,taskId,payload={}) {
    return await this.sendWorkerRequest(nodeId,'POST',`/worker/tasks/${encodeURIComponent(taskId)}/stop`,payload,{timeoutMs:8000})
  }

  async queryWorkerTaskStatus(nodeId,taskId,{runId=null}={}) {
    const qs=runId ? `?run_id=${encodeURIComponent(runId)}` : ''
    return await this.sendWorkerRequest(nodeId,'GET',`/worker/tasks/${encodeURIComponent(taskId)}/status${qs}`,null,{timeoutMs:5000})
  }

  async triggerRemoteRelease(nodeId,taskId,payload={}) {
    return await this.sendWorkerRequest(nodeId,'POST',`/worker/tasks/${encodeURIComponent(taskId)}/release`,payload,{timeoutMs:600000})
  }

  /**
   * Remote-execution callback usage audit log (`node_usage_entries`).
   * Note: `usageMatrix()` aggregates from `task_runs JOIN tasks` as the authoritative
   * dual-dimension ledger so historical Mac runs automatically map to `mac` without
   * migrating old rows, while `node_usage_entries` preserves indexed remote-callback
   * snapshots readable via `recentUsageEntries()` and `GET /api/usage/matrix?include_entries=1`.
   */
  recordUsage({runId,taskId,nodeId='mac',agent='',provider=null,model=null,tokens=null,costUsd=null,outcome='complete',attributionMode='unknown',ts=now()}) {
    if(!runId || !taskId) return
    this.db.prepare(`INSERT INTO node_usage_entries(
      run_id,task_id,node_id,agent,provider,model,tokens,cost_usd,outcome,attribution_mode,ts
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(run_id) DO UPDATE SET
      node_id=excluded.node_id,
      agent=excluded.agent,
      provider=excluded.provider,
      model=excluded.model,
      tokens=excluded.tokens,
      cost_usd=excluded.cost_usd,
      outcome=excluded.outcome,
      attribution_mode=excluded.attribution_mode,
      ts=excluded.ts`).run(
      runId,taskId,nodeId || 'mac',agent || '',provider ?? null,model ?? null,
      Number.isSafeInteger(tokens) ? tokens : null,
      Number.isFinite(costUsd) ? Number(costUsd) : null,
      outcome || 'complete',
      attributionMode || 'unknown',
      ts
    )
  }

  recentUsageEntries({nodeId=null,agent=null,limit=50}={}) {
    const clauses=[]
    const params=[]
    if(nodeId) {
      clauses.push('node_id=?')
      params.push(normalizeExecutionNode(nodeId))
    }
    if(agent) {
      clauses.push('agent=?')
      params.push(String(agent).trim())
    }
    const maxRows=Math.max(1,Math.min(500,Number(limit) || 50))
    params.push(maxRows)
    const where=clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    return this.db.prepare(`SELECT run_id,task_id,node_id,agent,provider,model,tokens,cost_usd,outcome,attribution_mode,ts
      FROM node_usage_entries ${where} ORDER BY ts DESC LIMIT ?`).all(...params)
  }

  /**
   * Dual-dimension accounting: Node × Agent (Requirement §5).
   * Aggregates from task_runs JOIN tasks (falling back to 'mac' for historical rows)
   * without migrating or mutating legacy agent IDs.
   */
  usageMatrix({includeEntries=false,entriesLimit=50}={}) {
    const rows=this.db.prepare(`
      SELECT
        COALESCE(NULLIF(r.execution_node,''), COALESCE(NULLIF(t.execution_node,''), 'mac')) AS node_id,
        COALESCE(NULLIF(r.agent,''), COALESCE(NULLIF(t.assignee,''), 'unknown')) AS agent,
        COUNT(*) AS runs,
        COUNT(*) FILTER (WHERE r.outcome='complete') AS completed_runs,
        COUNT(*) FILTER (WHERE r.outcome='failed') AS failed_runs,
        COALESCE(SUM(CASE WHEN r.tokens IS NOT NULL THEN r.tokens ELSE 0 END), 0) AS total_tokens,
        COUNT(*) FILTER (WHERE r.tokens IS NOT NULL) AS metered_runs,
        COALESCE(SUM(CASE WHEN r.actual_cost_usd IS NOT NULL THEN r.actual_cost_usd ELSE 0 END), 0) AS total_cost_usd,
        MAX(r.updated_at) AS last_run_at
      FROM task_runs r
      JOIN tasks t ON t.id = r.task_id
      GROUP BY 1, 2
      ORDER BY node_id ASC, runs DESC, agent ASC
    `).all()

    const byNode={}
    const cells=rows.map(r=>{
      const item={
        node_id:r.node_id || 'mac',
        agent:r.agent || 'unknown',
        runs:Number(r.runs) || 0,
        completed_runs:Number(r.completed_runs) || 0,
        failed_runs:Number(r.failed_runs) || 0,
        total_tokens:Number(r.total_tokens) || 0,
        metered_runs:Number(r.metered_runs) || 0,
        total_cost_usd:Number((Number(r.total_cost_usd) || 0).toFixed(4)),
        last_run_at:r.last_run_at || null
      }
      if(!byNode[item.node_id]) {
        byNode[item.node_id]={node_id:item.node_id,runs:0,completed_runs:0,failed_runs:0,total_tokens:0,total_cost_usd:0,agents:[]}
      }
      const n=byNode[item.node_id]
      n.runs+=item.runs
      n.completed_runs+=item.completed_runs
      n.failed_runs+=item.failed_runs
      n.total_tokens+=item.total_tokens
      n.total_cost_usd=Number((n.total_cost_usd+item.total_cost_usd).toFixed(4))
      n.agents.push(item)
      return item
    })
    for(const nid of VALID_EXECUTION_NODES) {
      if(!byNode[nid]) {
        byNode[nid]={node_id:nid,runs:0,completed_runs:0,failed_runs:0,total_tokens:0,total_cost_usd:0,agents:[]}
      }
    }
    return {
      generated_at:now(),
      nodes:VALID_EXECUTION_NODES.map(nid=>byNode[nid]),
      cells,
      ...(includeEntries ? {remote_entries:this.recentUsageEntries({limit:entriesLimit})} : {})
    }
  }
}
