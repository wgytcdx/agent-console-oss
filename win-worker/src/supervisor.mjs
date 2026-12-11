import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {DEFAULT_WORKER_ROOT,loadWorkerConfig,now} from './config.mjs'
import {killProcessTree} from './proc.mjs'

const defaultEntry=fileURLToPath(new URL('./index.mjs',import.meta.url))

function defaultProbeHealth({host,port,token,timeoutMs=3500}) {
  return new Promise(resolve=>{
    const req=http.request({
      host,
      port,
      path:'/worker/health',
      method:'GET',
      timeout:timeoutMs,
      headers:token ? {'Authorization':`Bearer ${token}`} : {}
    },res=>{
      res.resume()
      resolve({ok:(res.statusCode || 0)===200,status:res.statusCode || 0})
    })
    req.on('timeout',()=>{req.destroy(); resolve({ok:false,status:0,error:'timeout'})})
    req.on('error',err=>resolve({ok:false,status:0,error:err?.code || 'connect_error'}))
    req.end()
  })
}

/**
 * Resident self-healing process supervisor for win-worker.
 * - Spawns `src/index.mjs` in an isolated process handle, records PID files & watchdog.log
 * - Automatically respawns with capped exponential backoff (2s initial -> 15s max; resets after 60s uptime)
 * - Actively probes `/worker/health` and kills/respawns hung workers after consecutive probe failures
 */
export class WinWorkerSupervisor {
  constructor({
    workerRoot=DEFAULT_WORKER_ROOT,
    configFile=process.env.WIN_WORKER_CONFIG || path.join(workerRoot,'config.json'),
    nodeBinary=process.execPath,
    entryScript=defaultEntry,
    initialBackoffMs=2000,
    maxBackoffMs=15000,
    stableUptimeMs=60000,
    healthIntervalMs=15000,
    healthGraceMs=10000,
    healthFailureThreshold=3,
    probeHealth=defaultProbeHealth,
    spawnFn=spawn,
    killTreeFn=killProcessTree,
    onRestart=null
  }={}) {
    this.workerRoot=path.resolve(workerRoot)
    this.configFile=configFile
    this.nodeBinary=nodeBinary
    this.entryScript=entryScript
    this.initialBackoffMs=initialBackoffMs
    this.maxBackoffMs=maxBackoffMs
    this.stableUptimeMs=stableUptimeMs
    this.healthIntervalMs=healthIntervalMs
    this.healthGraceMs=healthGraceMs
    this.healthFailureThreshold=healthFailureThreshold
    this.probeHealth=probeHealth
    this.spawnFn=spawnFn
    this.killTreeFn=killTreeFn
    this.onRestart=onRestart

    this.stopping=false
    this.probing=false
    this.child=null
    this.childStartedAt=0
    this.restartCount=0
    this.backoffMs=initialBackoffMs
    this.consecutiveHealthFailures=0
    this.logWriteCounter=0
    this.healthTimer=null
    this.restartTimer=null
    this.stoppedResolve=null
    this.stoppedPromise=null
    this.logsDir=path.join(this.workerRoot,'logs')
    this.watchdogLog=path.join(this.logsDir,'watchdog.log')
    this.supervisorPidFile=path.join(this.logsDir,'supervisor.pid')
    this.workerPidFile=path.join(this.logsDir,'worker.pid')
  }

  rotateLogIfNeeded(filePath,maxBytes=10*1024*1024,maxBackups=5) {
    try {
      const st=fs.statSync(filePath,{throwIfNoEntry:false})
      if(!st || st.size<maxBytes) return
      for(let i=maxBackups-1;i>=1;i--) {
        const src=`${filePath}.${i}`
        const dst=`${filePath}.${i+1}`
        if(fs.existsSync(src)) fs.renameSync(src,dst)
      }
      fs.renameSync(filePath,`${filePath}.1`)
    } catch {}
  }

  appendLog(message) {
    try {
      fs.mkdirSync(this.logsDir,{recursive:true,mode:0o700})
      this.rotateLogIfNeeded(this.watchdogLog)
      fs.appendFileSync(this.watchdogLog,`${now()} [supervisor] ${message}\n`,'utf8')
    } catch {}
  }

  loadProbeTarget() {
    try {
      const cfg=loadWorkerConfig(this.configFile)
      if(cfg.port>0) return {host:cfg.tailscaleIp,port:cfg.port,token:cfg.token}
    } catch {}
    return null
  }

  startHealthLoop() {
    this.stopHealthLoop()
    if(!this.healthIntervalMs || this.healthIntervalMs<=0) return
    this.healthTimer=setInterval(async()=>{
      if(this.probing || this.stopping || !this.child || this.child.exitCode!==null) return
      if(Date.now()-this.childStartedAt<this.healthGraceMs) return
      const target=this.loadProbeTarget()
      if(!target) return
      this.probing=true
      try {
        const res=await this.probeHealth(target)
        if(res?.ok) {
          this.consecutiveHealthFailures=0
          return
        }
        this.consecutiveHealthFailures++
        this.appendLog(`health probe failed (${this.consecutiveHealthFailures}/${this.healthFailureThreshold}): ${res?.error || `HTTP ${res?.status || 0}`}`)
        if(this.consecutiveHealthFailures>=this.healthFailureThreshold && this.child && !this.stopping) {
          const hungPid=this.child.pid
          this.consecutiveHealthFailures=0
          this.appendLog(`worker pid=${hungPid} unresponsive; killing process tree for self-healing restart`)
          this.killTreeFn(this.child,{platform:process.platform})
        }
      } catch(err) {
        this.appendLog(`health probe exception: ${err?.message || err}`)
      } finally {
        this.probing=false
      }
    },this.healthIntervalMs)
    this.healthTimer.unref?.()
  }

  stopHealthLoop() {
    if(this.healthTimer) {
      clearInterval(this.healthTimer)
      this.healthTimer=null
    }
  }

  spawnChild() {
    if(this.stopping) return
    fs.mkdirSync(this.logsDir,{recursive:true})
    this.childStartedAt=Date.now()
    this.consecutiveHealthFailures=0
    const env={
      ...process.env,
      WIN_WORKER_HOME:this.workerRoot,
      WIN_WORKER_CONFIG:this.configFile,
      GCM_INTERACTIVE:'never',
      GCM_CREDENTIAL_STORE:'wincredman',
      GIT_TERMINAL_PROMPT:'0'
    }
    const child=this.spawnFn(this.nodeBinary,[this.entryScript],{
      cwd:this.workerRoot,
      env,
      stdio:['ignore','pipe','pipe'],
      windowsHide:true
    })
    this.child=child
    if(child.pid) {
      try {fs.writeFileSync(this.workerPidFile,String(child.pid)+'\n','utf8')} catch {}
    }
    this.appendLog(`launched worker pid=${child.pid ?? 'unknown'} entry=${this.entryScript} (restarts=${this.restartCount})`)
    const outFile=path.join(this.logsDir,'worker-stdout.log')
    const errFile=path.join(this.logsDir,'worker-stderr.log')
    this.rotateLogIfNeeded(outFile)
    this.rotateLogIfNeeded(errFile)
    child.stdout?.on('data',chunk=>{
      try {
        if((++this.logWriteCounter & 0xff)===0) this.rotateLogIfNeeded(outFile)
        fs.appendFileSync(outFile,chunk)
      } catch {}
    })
    child.stderr?.on('data',chunk=>{
      try {
        if((++this.logWriteCounter & 0xff)===0) this.rotateLogIfNeeded(errFile)
        fs.appendFileSync(errFile,chunk)
      } catch {}
    })
    let handled=false
    const onExited=(code,signal)=>{
      if(handled) return
      handled=true
      if(this.child===child) this.child=null
      const ranMs=Date.now()-this.childStartedAt
      this.appendLog(`worker pid=${child.pid ?? 'unknown'} exited code=${code ?? 'null'} signal=${signal ?? 'none'} after ${(ranMs/1000).toFixed(1)}s`)
      if(this.stopping) {
        this.finishStop()
        return
      }
      if(ranMs>=this.stableUptimeMs) {
        this.backoffMs=this.initialBackoffMs
      }
      const delayMs=this.backoffMs
      this.backoffMs=Math.min(this.maxBackoffMs,Math.max(this.initialBackoffMs,this.backoffMs*2))
      this.restartCount++
      this.appendLog(`scheduling self-healing restart #${this.restartCount} in ${delayMs}ms`)
      this.restartTimer=setTimeout(()=>{
        this.restartTimer=null
        if(this.stopping) return
        this.spawnChild()
        try {this.onRestart?.({restartCount:this.restartCount,pid:this.child?.pid ?? null,delayMs})} catch {}
      },delayMs)
      this.restartTimer.unref?.()
    }
    child.once('error',err=>{
      this.appendLog(`worker spawn error: ${err?.message || err}`)
      onExited(-1,null)
    })
    child.once('exit',onExited)
  }

  start() {
    if(this.stoppedPromise) return this
    this.stopping=false
    this.stoppedPromise=new Promise(resolve=>{this.stoppedResolve=resolve})
    fs.mkdirSync(this.logsDir,{recursive:true})
    try {fs.writeFileSync(this.supervisorPidFile,String(process.pid)+'\n','utf8')} catch {}
    this.spawnChild()
    this.startHealthLoop()
    return this
  }

  finishStop() {
    this.stopHealthLoop()
    if(this.restartTimer) {clearTimeout(this.restartTimer); this.restartTimer=null}
    try {
      if(fs.existsSync(this.supervisorPidFile) && fs.readFileSync(this.supervisorPidFile,'utf8').trim()===String(process.pid)) {
        fs.unlinkSync(this.supervisorPidFile)
      }
    } catch {}
    if(this.stoppedResolve) {
      const r=this.stoppedResolve
      this.stoppedResolve=null
      r()
    }
  }

  async stop() {
    this.stopping=true
    this.stopHealthLoop()
    if(this.restartTimer) {clearTimeout(this.restartTimer); this.restartTimer=null}
    if(this.child && this.child.exitCode===null) {
      const target=this.child
      this.killTreeFn(target,{platform:process.platform})
      await Promise.race([
        this.stoppedPromise || Promise.resolve(),
        new Promise(r=>setTimeout(r,3000))
      ])
    }
    this.finishStop()
  }
}

const isDirectEntry=process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)
if(isDirectEntry) {
  const sup=new WinWorkerSupervisor()
  sup.start()
  const onSig=()=>void sup.stop().then(()=>process.exit(0))
  process.on('SIGINT',onSig)
  process.on('SIGTERM',onSig)
  process.on('unhandledRejection',reason=>{
    sup.logLine(`[supervisor unhandledRejection] ${String(reason?.stack || reason?.message || reason || 'unknown').slice(0,400)}`)
  })
  process.on('uncaughtException',err=>{
    sup.logLine(`[supervisor uncaughtException] ${String(err?.stack || err?.message || err || 'unknown').slice(0,400)}`)
    void sup.stop().finally(()=>process.exit(1))
  })
}
