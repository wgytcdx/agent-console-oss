import fs from 'node:fs'
import path from 'node:path'
import {loadWorkerConfig,now,redactWorkerText} from './config.mjs'
import {collectWorkerHealth} from './health.mjs'
import {WinWorkerServer} from './server.mjs'

function writePidFile(cfg) {
  try {
    const pidFile=path.join(cfg.workerRoot,'logs','worker.pid')
    fs.mkdirSync(path.dirname(pidFile),{recursive:true})
    fs.writeFileSync(pidFile,String(process.pid)+'\n','utf8')
    return pidFile
  } catch {
    return null
  }
}

function removePidFile(pidFile) {
  if(!pidFile) return
  try {
    if(fs.existsSync(pidFile) && fs.readFileSync(pidFile,'utf8').trim()===String(process.pid)) {
      fs.unlinkSync(pidFile)
    }
  } catch {}
}

function logCrash(cfg,label,err) {
  const detail=redactWorkerText(err?.stack || err?.message || String(err),cfg)
  console.error(`[agent-console-win-worker] ${label}:`,detail)
  try {
    const crashFile=path.join(cfg.workerRoot,'logs','worker-crash.log')
    fs.mkdirSync(path.dirname(crashFile),{recursive:true})
    fs.appendFileSync(crashFile,`${now()} [${label}] pid=${process.pid} ${detail}\n`,'utf8')
  } catch {}
}

async function main() {
  const cfg=loadWorkerConfig()
  if(process.argv.includes('--health-only')) {
    const snap=await collectWorkerHealth(cfg)
    console.log(JSON.stringify(snap,null,2))
    process.exit(snap.ok ? 0 : 1)
  }
  const worker=new WinWorkerServer(cfg)
  const {host,port}=await worker.start({enableHeartbeat:true})
  const pidFile=writePidFile(cfg)
  console.log(`[agent-console-win-worker] listening on http://${host}:${port} (node=${cfg.nodeId}, host=${cfg.hostname}, pid=${process.pid})`)

  let stopping=false
  const shutdown=async(exitCode=0)=>{
    if(stopping) return
    stopping=true
    removePidFile(pidFile)
    await Promise.race([worker.stop().catch(()=>{}),new Promise(r=>setTimeout(r,2500))])
    process.exit(exitCode)
  }
  process.on('SIGINT',()=>void shutdown(0))
  process.on('SIGTERM',()=>void shutdown(0))
  process.on('unhandledRejection',reason=>{
    logCrash(cfg,'unhandledRejection',reason)
  })
  process.on('uncaughtException',err=>{
    logCrash(cfg,'uncaughtException',err)
    void shutdown(1)
  })
}

main().catch(err=>{
  console.error('[agent-console-win-worker] startup failed:',err?.message || err)
  process.exit(1)
})
