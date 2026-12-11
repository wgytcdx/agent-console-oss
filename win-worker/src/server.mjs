import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {assertSafeWorkerTaskId,bearerAuthorized,fail,isTailscaleIp,now,redactWorkerText,validateBindHost,WORKER_VERSION} from './config.mjs'
import {collectWorkerHealth} from './health.mjs'
import {checkDeliverableGate,collectRepoArtifacts,prepareTaskWorkspace,readDeliverablePayloads,scanDirRel,workspacePaths} from './workspace.mjs'
import {installRemoteRepository} from './repository-sync.mjs'
import {parseTokensHint,runWinAgentTask} from './executors.mjs'
import {buildWinGitArgs,buildWinGitPushEnv} from './git-credentials.mjs'
import {execFileWinSafe} from './proc.mjs'
import {getActiveWinReleases,runWinReleasePipeline} from './release.mjs'
import {buildWinWorkerJarvisManifest,executeWinJarvisCapability} from './jarvis-capabilities.mjs'

async function readJsonBody(req,maxBytes=4*1024*1024) {
  let size=0
  const chunks=[]
  for await(const chunk of req) {
    size+=chunk.length
    if(size>maxBytes) fail('请求体过大',413,'payload_too_large')
    chunks.push(chunk)
  }
  const text=Buffer.concat(chunks).toString('utf8').trim()
  if(!text) return {}
  try {
    const val=JSON.parse(text)
    if(!val || typeof val!=='object' || Array.isArray(val)) fail('需要 JSON 对象',400)
    return val
  } catch {
    fail('需要有效 JSON 对象',400)
  }
}

function defaultPostHubJson(urlStr,token,body,{timeoutMs=15000}={}) {
  return new Promise((resolve,reject)=>{
    const u=new URL(urlStr)
    const isHttps=u.protocol==='https:'
    const transport=isHttps ? https : http
    const payload=Buffer.from(JSON.stringify(body),'utf8')
    const req=transport.request({
      host:u.hostname,
      port:Number(u.port) || (isHttps ? 443 : 80),
      path:u.pathname+u.search,
      method:'POST',
      timeout:timeoutMs,
      headers:{
        'Authorization':`Bearer ${token}`,
        'Content-Type':'application/json; charset=utf-8',
        'Content-Length':String(payload.length),
        'User-Agent':`agent-console-win-worker/${WORKER_VERSION}`
      }
    },res=>{
      let total=0
      const maxRespBytes=4*1024*1024
      const chunks=[]
      res.on('data',c=>{
        total+=c.length
        if(total<=maxRespBytes) chunks.push(c)
      })
      res.on('end',()=>{
        const text=Buffer.concat(chunks).toString('utf8')
        let data={}
        try {data=text ? JSON.parse(text) : {}} catch {data={raw:text}}
        resolve({ok:(res.statusCode || 0)>=200 && (res.statusCode || 0)<300,status:res.statusCode || 0,data})
      })
    })
    req.on('timeout',()=>req.destroy(new Error('Hub 回调超时')))
    req.on('error',reject)
    req.write(payload)
    req.end()
  })
}

export function resolveSafeHubCallbackBase(rawCallbackUrl,cfg={}) {
  const fallback=typeof cfg?.hubUrl==='string' ? cfg.hubUrl.trim().replace(/\/+$/,'') : ''
  const candidate=typeof rawCallbackUrl==='string' ? rawCallbackUrl.trim().replace(/\/+$/,'') : ''
  if(!candidate) return fallback
  let u
  try {u=new URL(candidate)} catch {return fallback}
  if((u.protocol!=='http:' && u.protocol!=='https:') || u.username || u.password) return fallback
  let fallbackOrigin=''
  if(fallback) {
    try {fallbackOrigin=new URL(fallback).origin} catch {}
  }
  const host=u.hostname
  const loopbackOk=cfg?.allowLoopbackTest===true &&
    (host==='127.0.0.1' || host==='localhost' || host==='::1' || host==='[::1]')
  // When cfg.hubUrl is configured, lock callback origin to fallbackOrigin (or explicit loopback test mode)
  // so a tampered hub_callback_url can NEVER exfiltrate cfg.token to another Tailscale host/port.
  const allowedByPolicy=fallbackOrigin
    ? (u.origin===fallbackOrigin || loopbackOk)
    : (isTailscaleIp(host) || loopbackOk)
  if(allowedByPolicy) {
    const cleanPath=u.pathname==='/' ? '' : u.pathname.replace(/\/+$/,'')
    return `${u.origin}${cleanPath}`
  }
  return fallback
}

export class WinWorkerServer {
  constructor(cfg,options={}) {
    // Enforce Tailscale-only bind host at construction time
    validateBindHost(cfg.tailscaleIp,{allowLoopbackTest:cfg.allowLoopbackTest})
    this.cfg=cfg
    this.httpProbe=options.httpProbe
    this.execProbe=options.execProbe
    this.agentOverrides=options.agentOverrides || null
    this.customExecutors=options.customExecutors || null
    this.releaseExecRunner=options.releaseExecRunner
    this.postHub=options.postHub || defaultPostHubJson
    this.completeRetryDelaysMs=Array.isArray(options.completeRetryDelaysMs) ? options.completeRetryDelaysMs : [0,1500,4000,8000]
    this.activeJobs=new Map() // taskId -> { runId, ctl, done, startedAt, updatedAt, hubBase, stopReason }
    this.completedJobs=new Map() // taskId -> persisted completion snapshot (bounded LRU)
    this.pendingCompletions=new Map() // taskId -> { hubBase, payload, attempts, lastAttemptAt }
    this.syncedPolicy=null
    this.policyVersion=''
    this.jarvisConsumedNonces=new Set()
    this.jarvisSnapshots=new Map()
    this.server=null
    this.heartbeatTimer=null
  }

  runResultFile(taskId) {
    return path.join(workspacePaths(this.cfg.workerRoot,taskId).workspace,'.run-result.json')
  }

  saveRunResult(taskId,record) {
    this.completedJobs.delete(taskId)
    this.completedJobs.set(taskId,record)
    while(this.completedJobs.size>50) {
      const oldest=this.completedJobs.keys().next().value
      if(oldest===undefined) break
      this.completedJobs.delete(oldest)
    }
    try {
      const target=this.runResultFile(taskId)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      const tmp=`${target}.${randomUUID()}.tmp`
      fs.writeFileSync(tmp,JSON.stringify(record,null,2)+'\n',{encoding:'utf8',mode:0o600})
      fs.renameSync(tmp,target)
    } catch {}
  }

  loadRunResult(taskId) {
    if(this.completedJobs.has(taskId)) return this.completedJobs.get(taskId)
    try {
      const target=this.runResultFile(taskId)
      if(!fs.existsSync(target)) return null
      const parsed=JSON.parse(fs.readFileSync(target,'utf8'))
      if(parsed && typeof parsed==='object' && parsed.task_id===taskId) {
        this.completedJobs.set(taskId,parsed)
        return parsed
      }
    } catch {}
    return null
  }

  async postCompletionOnce(hubBase,taskId,completionPayload,{timeoutMs=25000}={}) {
    const url=`${hubBase}/api/nodes/${encodeURIComponent(this.cfg.nodeId)}/tasks/${encodeURIComponent(taskId)}/complete`
    const res=await this.postHub(url,this.cfg.token,completionPayload,{timeoutMs})
    // 2xx accepted OR 409 run_id_mismatch (Hub already settled this run) count as delivered
    const alreadySettled=res?.status===409 && res?.data?.code==='run_id_mismatch'
    return {delivered:Boolean(res?.ok || alreadySettled),alreadySettled,res}
  }

  async deliverCompletionWithRetry(hubBase,taskId,completionPayload,{onLine=()=>{}}={}) {
    const delays=this.completeRetryDelaysMs.length ? this.completeRetryDelaysMs : [0]
    for(let i=0;i<delays.length;i++) {
      if(delays[i]>0) await new Promise(r=>setTimeout(r,delays[i]))
      try {
        const out=await this.postCompletionOnce(hubBase,taskId,completionPayload)
        if(out.delivered) {
          this.pendingCompletions.delete(taskId)
          const saved=this.loadRunResult(taskId)
          if(saved && saved.run_id===completionPayload.run_id) {
            this.saveRunResult(taskId,{...saved,delivered:true,delivered_at:now()})
          }
          return true
        }
        onLine(`[win-worker] 回传 Hub 完成态未获确认 (attempt ${i+1}/${delays.length}, HTTP ${out.res?.status || 0}): ${out.res?.data?.error || 'unknown'}`)
      } catch(err) {
        onLine(`[win-worker] 回传 Hub 完成态失败 (attempt ${i+1}/${delays.length}): ${err?.message || 'network_error'}`)
      }
    }
    this.pendingCompletions.set(taskId,{hubBase,payload:completionPayload,attempts:delays.length,lastAttemptAt:now()})
    return false
  }

  async flushPendingCompletions() {
    if(!this.pendingCompletions.size) return
    for(const [taskId,entry] of [...this.pendingCompletions.entries()]) {
      try {
        const out=await this.postCompletionOnce(entry.hubBase,taskId,entry.payload,{timeoutMs:15000})
        if(out.delivered) {
          this.pendingCompletions.delete(taskId)
          const saved=this.loadRunResult(taskId)
          if(saved && saved.run_id===entry.payload.run_id) {
            this.saveRunResult(taskId,{...saved,delivered:true,delivered_at:now()})
          }
        } else {
          entry.attempts++
          entry.lastAttemptAt=now()
          if(entry.attempts>=20) this.pendingCompletions.delete(taskId)
        }
      } catch {
        entry.attempts++
        entry.lastAttemptAt=now()
        if(entry.attempts>=20) this.pendingCompletions.delete(taskId)
      }
    }
  }

  async healthSnapshot() {
    const snap=await collectWorkerHealth(this.cfg,{
      httpProbe:this.httpProbe,
      execProbe:this.execProbe,
      agentOverrides:this.agentOverrides
    })
    const activeRuns={}
    for(const [tid,job] of this.activeJobs.entries()) {
      activeRuns[tid]={run_id:job.runId,started_at:job.startedAt,updated_at:job.updatedAt || job.startedAt}
    }
    const pendingCompletions=[...this.pendingCompletions.entries()].map(([tid,entry])=>({
      task_id:tid,
      run_id:entry.payload?.run_id || null,
      finished_at:entry.payload?.finished_at || null
    }))
    return {
      ...snap,
      policy_version:this.policyVersion,
      active_tasks:[...this.activeJobs.keys()],
      active_runs:activeRuns,
      pending_completions:pendingCompletions,
      active_releases:getActiveWinReleases()
    }
  }

  async sendHeartbeat() {
    if(!this.cfg.hubUrl) return null
    await this.flushPendingCompletions().catch(()=>{})
    const snap=await this.healthSnapshot()
    const res=await this.postHub(`${this.cfg.hubUrl}/api/nodes/${encodeURIComponent(this.cfg.nodeId)}/heartbeat`,this.cfg.token,snap,{timeoutMs:8000})
    if(res?.ok && res.data?.policy) {
      this.syncedPolicy=res.data.policy
      this.policyVersion=createHash('sha256').update(JSON.stringify(res.data.policy)).digest('hex').slice(0,12)
    }
    return res
  }

  async executeDispatchedTask(payload,ctl) {
    const taskId=assertSafeWorkerTaskId(payload.task_id)
    const {run_id:runId}=payload
    const hubBase=resolveSafeHubCallbackBase(payload.hub_callback_url,this.cfg)
    const logBuf=[]
    let lastFlush=0
    const flushLogs=async(force=false)=>{
      if(!hubBase || !logBuf.length) return
      if(!force && Date.now()-lastFlush<800 && logBuf.length<8) return
      const batch=logBuf.splice(0,logBuf.length)
      lastFlush=Date.now()
      await this.postHub(`${hubBase}/api/nodes/${encodeURIComponent(this.cfg.nodeId)}/tasks/${encodeURIComponent(taskId)}/progress`,this.cfg.token,{
        run_id:runId,
        lines:batch
      },{timeoutMs:6000}).catch(()=>{})
    }
    const onLine=line=>{
      const clean=redactWorkerText(line,this.cfg)
      const activeJob=this.activeJobs.get(taskId)
      if(activeJob) activeJob.updatedAt=now()
      logBuf.push(clean)
      try {
        const logFile=path.join(this.cfg.workerRoot,'logs',`${taskId}.log`)
        fs.mkdirSync(path.dirname(logFile),{recursive:true})
        fs.appendFileSync(logFile,`${now()} ${clean}\n`,'utf8')
      } catch {}
      void flushLogs(false)
    }

    let wsPaths=null
    let runRes={error:true,detail:'Win 任务未完成'}
    try {
      wsPaths=await prepareTaskWorkspace({
        workerRoot:this.cfg.workerRoot,
        taskId,
        repository:payload.repository || null,
        brief:payload.brief || `# ${payload.title || taskId}\n\n${payload.description || ''}`,
        gitBinary:this.cfg.gitBinary
      })
      for(const doc of Array.isArray(payload.dependency_documents) ? payload.dependency_documents : []) {
        if(typeof doc?.name!=='string' || !/^[a-f0-9]{8}-\d+-[\p{L}\p{N}._-]+\.md$/iu.test(doc.name) ||
            typeof doc.content!=='string' || Buffer.byteLength(doc.content)>256*1024) continue
        const inputs=path.join(fs.realpathSync(wsPaths.workspace),'inputs')
        fs.mkdirSync(inputs,{recursive:true,mode:0o700})
        if(fs.realpathSync(inputs)!==inputs) throw new Error('输入目录禁止符号链接')
        const target=path.join(inputs,doc.name)
        const temporary=path.join(inputs,'.'+randomUUID())
        try {
          fs.writeFileSync(temporary,doc.content,{flag:'wx',mode:0o600})
          fs.renameSync(temporary,target)
        } finally {fs.rmSync(temporary,{force:true})}
      }
      let syncedAttachmentBytes=0
      for(const att of Array.isArray(payload.input_attachments) ? payload.input_attachments : []) {
        if(typeof att?.name!=='string' || typeof att.content_base64!=='string') continue
        const cleanName=att.name.trim()
        if(!cleanName || cleanName.includes('..') || cleanName.includes('/') || cleanName.includes('\\') || cleanName.includes('\0')) continue
        if(!/^[\p{L}\p{N}._()[\]-]{1,96}$/u.test(cleanName) || cleanName.startsWith('.')) continue
        const b64=att.content_base64.replace(/\s+/g,'')
        if(!b64 || b64.length%4===1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) continue
        const bytes=Buffer.from(b64,'base64')
        if(!bytes.length || bytes.length>25*1024*1024) continue
        if(syncedAttachmentBytes+bytes.length>50*1024*1024) break
        const realWs=fs.realpathSync(wsPaths.workspace)
        const inputs=path.join(realWs,'inputs')
        fs.mkdirSync(inputs,{recursive:true,mode:0o700})
        if(fs.realpathSync(inputs)!==inputs) throw new Error('输入目录禁止符号链接')
        const target=path.resolve(inputs,cleanName)
        if(!target.startsWith(inputs+path.sep)) continue
        const temporary=path.join(inputs,'.'+randomUUID())
        try {
          fs.writeFileSync(temporary,bytes,{flag:'wx',mode:0o600})
          fs.renameSync(temporary,target)
          syncedAttachmentBytes+=bytes.length
        } finally {fs.rmSync(temporary,{force:true})}
      }
      for(const refDoc of Array.isArray(payload.referenced_documents) ? payload.referenced_documents : []) {
        if(typeof refDoc?.local_path!=='string' || typeof refDoc.content!=='string' || Buffer.byteLength(refDoc.content)>256*1024) continue
        const normRel=refDoc.local_path.replace(/\\/g,'/').replace(/^\/+/,'')
        if(!/^inputs\/refs\/[a-f0-9]{8}\/[\p{L}\p{N}._/-]+$/iu.test(normRel) || normRel.includes('..')) continue
        const realWs=fs.realpathSync(wsPaths.workspace)
        const inputs=path.join(realWs,'inputs')
        fs.mkdirSync(inputs,{recursive:true,mode:0o700})
        if(fs.realpathSync(inputs)!==inputs) throw new Error('输入目录禁止符号链接')
        const target=path.resolve(realWs,...normRel.split('/'))
        if(!target.startsWith(inputs+path.sep)) continue
        fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700})
        const temporary=path.join(path.dirname(target),'.'+randomUUID())
        try {
          fs.writeFileSync(temporary,refDoc.content,{flag:'wx',mode:0o600})
          fs.renameSync(temporary,target)
        } finally {fs.rmSync(temporary,{force:true})}
      }
      onLine(`[win-worker] 工作区已就绪: ${wsPaths.workspace}${wsPaths.worktreePath ? ' (repository worktree)' : ''}`)
      const cwd=wsPaths.worktreePath || wsPaths.workspace
      runRes=await runWinAgentTask({
        cfg:this.cfg,
        task:payload,
        workspace:wsPaths.workspace,
        cwd,
        route:payload.route || {},
        brief:payload.brief || '',
        executionBudget:payload.execution_budget,
        signal:ctl.signal,
        onLine,
        customExecutors:this.customExecutors
      })
    } catch(err) {
      runRes={error:true,detail:redactWorkerText(err?.message || 'Win 执行异常',this.cfg)}
      onLine(`[win-worker] 执行异常: ${runRes.detail}`)
    }

    await flushLogs(true)

    // If executor emitted ASK_QUESTION.json / GATE_REQUEST.json inside repository worktree, relocate to workspace root
    if(wsPaths?.worktreePath && wsPaths.worktreePath!==wsPaths.workspace) {
      for(const qf of ['ASK_QUESTION.json','GATE_REQUEST.json']) {
        const wtQf=path.join(wsPaths.worktreePath,qf)
        const wsQf=path.join(wsPaths.workspace,qf)
        if(fs.existsSync(wtQf)) {
          try {
            if(!fs.existsSync(wsQf)) fs.copyFileSync(wtQf,wsQf)
            fs.unlinkSync(wtQf)
          } catch {}
        }
      }
    }

    // Scan workspace artifacts & enforce Mac-identical outputs/ deliverable gate
    const wsFiles=wsPaths ? scanDirRel(wsPaths.workspace) : []
    const hasGateQuestion=wsFiles.includes('ASK_QUESTION.json') || wsFiles.includes('GATE_REQUEST.json')
    const repoArtifacts=wsPaths?.worktreePath
      ? await collectRepoArtifacts(wsPaths.worktreePath,{gitBinary:this.cfg.gitBinary})
      : []
    const requireOutputs=Boolean(payload.spec?.require_outputs || payload.task_type==='image' || payload.task_type==='video')
    const gate=hasGateQuestion ? {ok:true,output_files:[],error:null} : checkDeliverableGate({workspaceFiles:wsFiles,requireOutputs})
    let isError=Boolean(runRes.error)
    let detail=runRes.detail || (isError ? '执行失败' : '执行完成')
    if(!isError && !gate.ok) {
      isError=true
      detail=gate.error
    }

    const uploadFiles=wsPaths ? readDeliverablePayloads(wsPaths.workspace,wsFiles) : []
    const activeJob=this.activeJobs.get(taskId)
    const hubRequestedStop=activeJob?.stopReason==='hub_stop'
    const workerShuttingDown=activeJob?.stopReason==='worker_shutdown'
    if(workerShuttingDown) {
      isError=true
      detail='Win Worker 进程正在关闭，运行中断'
    }
    let resolvedTokens=Number.isSafeInteger(runRes.tokens) && runRes.tokens>=0 ? runRes.tokens : null
    if(resolvedTokens===null) {
      try {
        const logFile=path.join(this.cfg.workerRoot,'logs',`${taskId}.log`)
        if(fs.existsSync(logFile)) {
          const logText=fs.readFileSync(logFile,'utf8').slice(-256*1024)
          resolvedTokens=parseTokensHint(logText)
        }
      } catch {}
    }
    const finishedAt=now()
    const completionPayload={
      task_id:taskId,
      run_id:runId,
      finished_at:finishedAt,
      error:isError,
      detail,
      tokens:resolvedTokens,
      actual_cost_usd:Number.isFinite(runRes.actual_cost_usd) ? runRes.actual_cost_usd : (isError ? null : 0),
      attribution_mode:runRes.attribution_mode || (resolvedTokens!==null ? 'exact' : 'unknown'),
      provider:payload.route?.provider || null,
      model:payload.route?.model || null,
      reply_md:runRes.reply_md || null,
      files:uploadFiles,
      repo_artifacts:repoArtifacts,
      remote_worktree_path:wsPaths?.worktreePath || null,
      require_outputs:requireOutputs
    }
    if(!hubRequestedStop) {
      this.saveRunResult(taskId,{...completionPayload,delivered:false})
    }
    if(hubBase && !hubRequestedStop) {
      if(workerShuttingDown) {
        await this.postCompletionOnce(hubBase,taskId,completionPayload,{timeoutMs:2000})
          .then(out=>{if(out.delivered) this.saveRunResult(taskId,{...completionPayload,delivered:true,delivered_at:now()})})
          .catch(()=>{})
      } else {
        await this.deliverCompletionWithRetry(hubBase,taskId,completionPayload,{onLine})
      }
    }
  }

  async handleRequest(req,res) {
    const url=new URL(req.url || '/','http://localhost')
    if(!bearerAuthorized(req,this.cfg.token)) {
      return {status:401,body:{error:'鉴权失败：需要与 Hub 一致的 Bearer Token',code:'unauthorized'}}
    }
    if(url.pathname==='/worker/health' && req.method==='GET') {
      return {status:200,body:await this.healthSnapshot()}
    }
    if(url.pathname==='/jarvis/v1/manifest' && req.method==='GET') {
      return {status:200,body:buildWinWorkerJarvisManifest(this.cfg.nodeId)}
    }
    if(url.pathname==='/jarvis/v1/execute' && req.method==='POST') {
      const data=await readJsonBody(req,2*1024*1024)
      return executeWinJarvisCapability({
        cfg:this.cfg,
        healthSnapshotFn:()=>this.healthSnapshot(),
        payload:data,
        consumedNonces:this.jarvisConsumedNonces,
        snapshots:this.jarvisSnapshots
      })
    }
    const statusMatch=url.pathname.match(/^\/worker\/tasks\/([^/]+)\/status$/)
    if(statusMatch && req.method==='GET') {
      const taskId=assertSafeWorkerTaskId(decodeURIComponent(statusMatch[1]))
      const active=this.activeJobs.get(taskId)
      if(active) {
        return {
          status:200,
          body:{
            status:'running',
            task_id:taskId,
            run_id:active.runId,
            started_at:active.startedAt,
            updated_at:active.updatedAt || active.startedAt
          }
        }
      }
      const completed=this.loadRunResult(taskId)
      if(completed) {
        return {
          status:200,
          body:{
            status:'completed',
            ...completed
          }
        }
      }
      return {status:200,body:{status:'unknown',task_id:taskId}}
    }
    const syncRepository=url.pathname==='/worker/tasks/run-with-repository'
    if((url.pathname==='/worker/tasks/run' || syncRepository) && req.method==='POST') {
      const data=await readJsonBody(req,(syncRepository ? 96 : 76)*1024*1024)
      const rawTaskId=String(data.task_id || '').trim()
      const runId=String(data.run_id || '').trim()
      if(!rawTaskId || !runId || !data.assignee) fail('缺少必填字段 task_id / run_id / assignee',400,'invalid_dispatch_payload')
      const taskId=assertSafeWorkerTaskId(rawTaskId)
      if(this.activeJobs.has(taskId)) {
        return {status:409,body:{accepted:false,error:'任务已在 Win 节点执行中，拒绝重复派单',code:'duplicate_task_run'}}
      }
      if(data.policy && typeof data.policy==='object') {
        this.syncedPolicy=data.policy
        this.policyVersion=createHash('sha256').update(JSON.stringify(data.policy)).digest('hex').slice(0,12)
      }
      const ctl=new AbortController()
      const startedAt=now()
      const job={runId,ctl,done:null,startedAt,updatedAt:startedAt,stopReason:null}
      this.activeJobs.set(taskId,job)
      this.pendingCompletions.delete(taskId)
      if(syncRepository) {
        job.done=installRemoteRepository({
          workerRoot:this.cfg.workerRoot,taskId,gitBinary:this.cfg.gitBinary,
          repository:data.repository,bundle:data.repository_bundle
        })
        try {
          await job.done
          ctl.signal.throwIfAborted()
        } catch(err) {
          this.activeJobs.delete(taskId)
          fail(`仓库同步失败：${err.stderr?.trim() || err.message}`,409,'repository_sync_failed')
        }
        delete data.repository_bundle
      }
      job.done=this.executeDispatchedTask(data,ctl).finally(()=>{
        this.activeJobs.delete(taskId)
      })
      return {status:202,body:{accepted:true,task_id:taskId,run_id:runId,node_id:this.cfg.nodeId}}
    }
    const stopMatch=url.pathname.match(/^\/worker\/tasks\/([^/]+)\/stop$/)
    if(stopMatch && req.method==='POST') {
      const taskId=assertSafeWorkerTaskId(decodeURIComponent(stopMatch[1]))
      const job=this.activeJobs.get(taskId)
      if(job) {
        job.stopReason='hub_stop'
        job.ctl.abort(new Error('Hub 请求停止任务'))
        await Promise.race([job.done,new Promise(r=>setTimeout(r,2000))])
      }
      return {status:200,body:{ok:true,task_id:taskId,stopped:Boolean(job)}}
    }
    const relMatch=url.pathname.match(/^\/worker\/tasks\/([^/]+)\/release$/)
    if(relMatch && req.method==='POST') {
      const taskId=assertSafeWorkerTaskId(decodeURIComponent(relMatch[1]))
      const data=await readJsonBody(req,2*1024*1024)
      const resRel=await runWinReleasePipeline(this.cfg,{...data,task_id:taskId},{
        ...(this.releaseExecRunner ? {execRunner:this.releaseExecRunner} : {})
      })
      return {status:200,body:resRel}
    }
    if(url.pathname==='/worker/self-update' && req.method==='POST') {
      const data=await readJsonBody(req,64*1024)
      if(this.activeJobs.size>0 || getActiveWinReleases().length>0) {
        return {status:409,body:{ok:false,error:'Win Worker 当前存在在途任务或活跃发布，暂不执行热更新',code:'worker_busy'}}
      }
      const repoRoot=path.resolve(this.cfg.workerRoot,'..')
      if(!fs.existsSync(path.join(repoRoot,'.git'))) {
        return {status:400,body:{ok:false,error:`Win Worker 父目录不是 Git 仓库: ${repoRoot}`,code:'not_git_repo'}}
      }
      const gitEnv=buildWinGitPushEnv(process.env,{store:this.cfg.gitCredentials?.store || 'wincredman'})
      const runGit=args=>execFileWinSafe(this.cfg.gitBinary,buildWinGitArgs(repoRoot,args),{cwd:repoRoot,env:gitEnv,timeout:45000})
      const oldHead=String((await runGit(['rev-parse','--short','HEAD'])).stdout || '').trim()
      await runGit(['pull','--ff-only','origin','main'])
      const newHead=String((await runGit(['rev-parse','--short','HEAD'])).stdout || '').trim()
      const restarting=Boolean((oldHead && newHead && oldHead!==newHead) || data.force_restart===true)
      if(restarting && data.exit_process!==false) {
        const timer=setTimeout(()=>{
          void this.stop().finally(()=>process.exit(0))
        },250)
        timer.unref?.()
      }
      return {status:200,body:{ok:true,old_head:oldHead,new_head:newHead,updated:oldHead!==newHead,restarting}}
    }
    return {status:404,body:{error:'Win 执行端接口不存在',code:'not_found'}}
  }

  async start({enableHeartbeat=true}={}) {
    const bindHost=validateBindHost(this.cfg.tailscaleIp,{allowLoopbackTest:this.cfg.allowLoopbackTest})
    this.server=http.createServer(async(req,res)=>{
      let status=200, body={}
      try {
        const out=await this.handleRequest(req,res)
        status=out.status
        body=out.body
      } catch(e) {
        status=e.status || 500
        body={ok:false,error:redactWorkerText(e.message || 'Win Worker 内部错误',this.cfg),...(e.code ? {code:e.code} : {})}
      }
      const buf=Buffer.from(JSON.stringify(body),'utf8')
      res.writeHead(status,{
        'Content-Type':'application/json; charset=utf-8',
        'Content-Length':String(buf.length),
        'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff',
        'X-Agent-Console-Worker':WORKER_VERSION
      })
      res.end(buf)
    })
    await new Promise((resolve,reject)=>{
      this.server.once('error',reject)
      this.server.listen(this.cfg.port,bindHost,()=>resolve())
    })
    const addr=this.server.address()
    if(addr && typeof addr==='object') this.cfg.port=addr.port
    if(enableHeartbeat && this.cfg.hubUrl) {
      void this.sendHeartbeat().catch(()=>{})
      this.heartbeatTimer=setInterval(()=>{
        void this.sendHeartbeat().catch(()=>{})
      },this.cfg.heartbeatIntervalMs)
      this.heartbeatTimer.unref?.()
    }
    return {host:bindHost,port:this.cfg.port}
  }

  async stop() {
    if(this.heartbeatTimer) {clearInterval(this.heartbeatTimer); this.heartbeatTimer=null}
    for(const job of this.activeJobs.values()) {
      if(!job.stopReason) job.stopReason='worker_shutdown'
      try {job.ctl.abort(new Error('Win Worker 进程正在关闭'))} catch {}
    }
    await Promise.allSettled([...this.activeJobs.values()].map(j=>j.done))
    if(this.server) {
      this.server.closeAllConnections?.()
      await new Promise(resolve=>this.server.close(resolve))
      this.server=null
    }
  }
}
