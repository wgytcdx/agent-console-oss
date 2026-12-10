import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {WinWorkerSupervisor} from '../../win-worker/src/supervisor.mjs'

const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function isPidAlive(pid) {
  if(!Number.isInteger(pid) || pid<=0) return false
  try {
    process.kill(pid,0)
    return true
  } catch(err) {
    return err?.code==='EPERM'
  }
}

function createTrackedSpawner(trackedChildren,trackedPids) {
  return (cmd,args,opts)=>{
    const child=spawn(cmd,args,opts)
    trackedChildren.add(child)
    if(Number.isInteger(child.pid) && child.pid>0) trackedPids.add(child.pid)
    child.once('exit',()=>{
      trackedChildren.delete(child)
    })
    return child
  }
}

function forceKillTrackedSync(trackedChildren,trackedPids,stopFile=null) {
  if(stopFile) {
    try {fs.writeFileSync(stopFile,'stop\n','utf8')} catch {}
  }
  for(const child of [...trackedChildren]) {
    try {child.stdout?.destroy()} catch {}
    try {child.stderr?.destroy()} catch {}
    try {child.unref?.()} catch {}
    if(child.exitCode===null && child.signalCode===null) {
      try {child.kill('SIGKILL')} catch {}
    }
    if(Number.isInteger(child.pid) && child.pid>0) {
      try {process.kill(child.pid,'SIGKILL')} catch {}
    }
  }
  for(const pid of trackedPids) {
    if(isPidAlive(pid)) {
      try {process.kill(pid,'SIGKILL')} catch {}
    }
  }
}

async function reapTrackedChildren(trackedChildren,trackedPids,{stopFile=null,timeoutMs=1500}={}) {
  forceKillTrackedSync(trackedChildren,trackedPids,stopFile)
  const deadline=Date.now()+timeoutMs
  while(Date.now()<deadline) {
    let anyAlive=false
    for(const pid of trackedPids) {
      if(isPidAlive(pid)) {
        anyAlive=true
        try {process.kill(pid,'SIGKILL')} catch {}
      }
    }
    if(!anyAlive) break
    await new Promise(resolve=>{
      const timer=setTimeout(resolve,25)
      timer.unref?.()
    })
  }
}

async function getFreePort() {
  const srv=net.createServer()
  srv.listen(0,'127.0.0.1')
  await once(srv,'listening')
  const port=srv.address().port
  await new Promise(resolve=>srv.close(resolve))
  return port
}

async function fetchJson(url,token,opts={}) {
  const res=await fetch(url,{
    ...opts,
    headers:{
      'Authorization':`Bearer ${token}`,
      ...(opts.body ? {'Content-Type':'application/json'} : {}),
      ...(opts.headers || {})
    }
  })
  const data=await res.json().catch(()=>({}))
  return {ok:res.ok,status:res.status,data}
}

test('#4: Windows 原生双层看门狗与计划任务脚本满足隔离进程组、互斥锁、轮转日志、健康探活与 1 分钟守护契约',()=>{
  const wd=fs.readFileSync(path.join(repoRoot,'win-worker','scripts','watchdog-win-worker.ps1'),'utf8')
  const inst=fs.readFileSync(path.join(repoRoot,'win-worker','scripts','install-win-service.ps1'),'utf8')

  // Watchdog must NOT pass -NoNewWindow to Start-Process (which shares console group and lets taskkill take down watchdog)
  assert.doesNotMatch(wd,/Start-Process[^\r\n]*-NoNewWindow/i)
  assert.match(wd,/-WindowStyle\s+Hidden/)
  assert.match(wd,/System\.Threading\.Mutex/)
  assert.match(wd,/worker-stdout-\$stamp\.log/)
  assert.match(wd,/\/worker\/health/)
  assert.match(wd,/taskkill\.exe\s+\/PID/)
  assert.match(wd,/\[switch\]\$EnsureRunning/)

  // Installer keeps LogonType=Password (no S4U) AND registers 1-minute Guardian Scheduled Task
  assert.doesNotMatch(inst,/-LogonType\s+S4U/i)
  assert.match(inst,/\$guardianTaskName\s*=\s*"\$\{TaskName\}Guardian"/)
  assert.match(inst,/-RepetitionInterval\s+\(New-TimeSpan\s+-Minutes\s+1\)/)
  assert.match(inst,/-EnsureRunning/)
  const regMatches=inst.match(/Register-ScheduledTask[\s\S]*?-Password\s+\$plainPassword/g) || []
  assert.equal(regMatches.length,2,'主任务与 1 分钟 Guardian 任务均须以 LogonType=Password 注册')
})

test('#4: 手动 SIGKILL 杀进程实测：WinWorkerSupervisor 自动拉起新 PID、恢复 /worker/health 与心跳并继续接单',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-item4-sup-'))
  const trackedChildren=new Set()
  const trackedPids=new Set()
  let supervisor=null
  let hubServer=null
  const emergencyKill=()=>forceKillTrackedSync(trackedChildren,trackedPids)
  process.once('exit',emergencyKill)

  t.after(async()=>{
    process.off('exit',emergencyKill)
    try {
      if(supervisor) await supervisor.stop()
    } catch {}
    try {
      await reapTrackedChildren(trackedChildren,trackedPids)
    } catch {}
    try {
      if(hubServer) {
        hubServer.closeAllConnections?.()
        await new Promise(resolve=>hubServer.close(resolve))
      }
    } catch {}
    try {
      fs.rmSync(tmp,{recursive:true,force:true})
    } catch {}
  })

  const token='w'.repeat(40)
  let heartbeats=0
  const completions=[]
  hubServer=http.createServer(async(req,res)=>{
    const chunks=[]
    for await(const c of req) chunks.push(c)
    const body=chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    if(req.url?.includes('/heartbeat')) heartbeats++
    if(req.url?.includes('/complete')) completions.push(body)
    const out=Buffer.from(JSON.stringify({ok:true,policy:{poolConcurrency:{codex:3}}}),'utf8')
    res.writeHead(200,{'Content-Type':'application/json','Content-Length':String(out.length)})
    res.end(out)
  })
  await new Promise(resolve=>hubServer.listen(0,'127.0.0.1',resolve))
  const hubPort=hubServer.address().port
  const workerPort=await getFreePort()

  const cfgPath=path.join(tmp,'config.json')
  fs.writeFileSync(cfgPath,JSON.stringify({
    nodeId:'win',
    hostname:'win-worker',
    tailscaleIp:'127.0.0.1',
    port:workerPort,
    allowLoopbackTest:true,
    hubUrl:`http://127.0.0.1:${hubPort}`,
    token,
    heartbeatIntervalMs:2000,
    gitBinary:'/usr/bin/git'
  },null,2))

  supervisor=new WinWorkerSupervisor({
    workerRoot:tmp,
    configFile:cfgPath,
    initialBackoffMs:150,
    maxBackoffMs:1000,
    healthIntervalMs:0,
    spawnFn:createTrackedSpawner(trackedChildren,trackedPids)
  })
  supervisor.start()

  // 1) Wait for initial worker boot & heartbeat
  let initialHealthy=false
  for(let i=0;i<50;i++) {
    try {
      const h=await fetchJson(`http://127.0.0.1:${workerPort}/worker/health`,token)
      if(h.ok && heartbeats>=1) {initialHealthy=true; break}
    } catch {}
    await sleep(60)
  }
  assert.equal(initialHealthy,true,'初始 Worker 进程应正常启动并通过 /worker/health 与心跳检查')
  const pid1=supervisor.child?.pid
  assert.ok(Number.isInteger(pid1) && pid1>0)
  assert.equal(fs.readFileSync(path.join(tmp,'logs','worker.pid'),'utf8').trim(),String(pid1))

  // 2) Manually SIGKILL the worker process and measure real self-healing recovery
  const hbBeforeKill=heartbeats
  const killAt=Date.now()
  process.kill(pid1,'SIGKILL')

  let pid2=null, recoveredMs=null
  for(let i=0;i<60;i++) {
    const curPid=supervisor.child?.pid
    if(curPid && curPid!==pid1) {
      try {
        const h=await fetchJson(`http://127.0.0.1:${workerPort}/worker/health`,token)
        if(h.ok && heartbeats>hbBeforeKill) {
          pid2=curPid
          recoveredMs=Date.now()-killAt
          break
        }
      } catch {}
    }
    await sleep(60)
  }
  assert.ok(pid2 && pid2!==pid1,`被 SIGKILL 后必须自动拉起新 PID (old=${pid1}, new=${pid2})`)
  assert.ok(recoveredMs!==null && recoveredMs<4000,`自愈恢复耗时应在有界窗口内（实测 ${recoveredMs}ms）`)
  assert.ok(supervisor.restartCount>=1)

  // 3) Verify recovered worker immediately accepts a new task dispatch (HTTP 202) and reports /status
  const runResp=await fetchJson(`http://127.0.0.1:${workerPort}/worker/tasks/run`,token,{
    method:'POST',
    body:JSON.stringify({
      task_id:'self-heal-check-1',
      run_id:'run-heal-1',
      assignee:'codex',
      title:'自愈后接单验证',
      description:'验证恢复后能够接收任务并返回 202',
      hub_callback_url:`http://127.0.0.1:${hubPort}`,
      route:{provider:'auto',model:'gpt-6.2-sol'}
    })
  })
  assert.equal(runResp.status,202,'自愈后的 Worker 必须立即恢复接单能力')
  assert.equal(runResp.data.accepted,true)

  // Wait for completion callback (codex binary isn't configured in this temp cfg so it cleanly fails & calls back /complete)
  for(let i=0;i<40;i++) {
    if(completions.some(c=>c.task_id==='self-heal-check-1')) break
    await sleep(50)
  }
  assert.ok(completions.some(c=>c.task_id==='self-heal-check-1'),'自愈后接到的任务应正常跑完并回调 Hub /complete')
  const wdLog=fs.readFileSync(path.join(tmp,'logs','watchdog.log'),'utf8')
  assert.match(wdLog,/scheduling self-healing restart #1/)
})

test('#4: 健康探活连续失败时看门狗自动终止僵死进程并拉起新实例',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-item4-hung-'))
  const stopFile=path.join(tmp,'.stop-hang')
  const trackedChildren=new Set()
  const trackedPids=new Set()
  let sup=null
  const emergencyKill=()=>forceKillTrackedSync(trackedChildren,trackedPids,stopFile)
  process.once('exit',emergencyKill)

  t.after(async()=>{
    process.off('exit',emergencyKill)
    try {
      if(sup) await sup.stop()
    } catch {}
    try {
      await reapTrackedChildren(trackedChildren,trackedPids,{stopFile})
    } catch {}
    try {
      fs.rmSync(tmp,{recursive:true,force:true})
    } catch {}
  })

  const token='h'.repeat(40)
  const cfgPath=path.join(tmp,'config.json')
  fs.writeFileSync(cfgPath,JSON.stringify({
    nodeId:'win',hostname:'win-worker',tailscaleIp:'127.0.0.1',port:42862,allowLoopbackTest:true,token
  }))
  const dummyScript=path.join(tmp,'hang.mjs')
  // Bounded self-terminating dummy hang script: stays alive for watchdog kill/respawn test,
  // yet exits cleanly via stopFile, parent exit, or hard 10s ceiling even if OS signals are blocked.
  fs.writeFileSync(dummyScript,[
    "import fs from 'node:fs'",
    `const stopFile=${JSON.stringify(stopFile)}`,
    `const scriptPath=${JSON.stringify(dummyScript)}`,
    `const parentPid=${process.pid}`,
    'const startedAt=Date.now()',
    'const MAX_LIFE_MS=10000',
    'const tick=()=>{',
    '  if(Date.now()-startedAt>=MAX_LIFE_MS) process.exit(0)',
    '  if(fs.existsSync(stopFile) || !fs.existsSync(scriptPath)) process.exit(0)',
    '  if(process.ppid===1 || (parentPid && process.ppid!==parentPid)) process.exit(0)',
    '}',
    'setInterval(tick,50)',
    ''
  ].join('\n'))

  let probeCount=0
  const restarts=[]
  sup=new WinWorkerSupervisor({
    workerRoot:tmp,
    configFile:cfgPath,
    entryScript:dummyScript,
    initialBackoffMs:80,
    maxBackoffMs:500,
    healthIntervalMs:40,
    healthGraceMs:30,
    healthFailureThreshold:2,
    spawnFn:createTrackedSpawner(trackedChildren,trackedPids),
    probeHealth:async()=>{
      probeCount++
      return {ok:probeCount>3,status:probeCount>3?200:0,error:'timeout'}
    },
    onRestart:info=>restarts.push(info)
  })
  sup.start()

  const pid1=sup.child?.pid
  for(let i=0;i<80;i++) {
    if(restarts.length>=1 && sup.child?.pid && sup.child.pid!==pid1) break
    await sleep(40)
  }
  assert.ok(restarts.length>=1,'连续 2 次健康探活失败后应自动杀掉僵死进程并拉起新实例')
  const pid2=sup.child?.pid
  assert.notEqual(pid2,pid1)

  // Explicitly stop & reap before test finishes and verify 0 lingering hang.mjs processes remain.
  await sup.stop()
  await reapTrackedChildren(trackedChildren,trackedPids,{stopFile})
  for(const pid of trackedPids) {
    assert.equal(isPidAlive(pid),false,`hang.mjs 子进程 pid=${pid} 必须在测试结束前彻底回收`)
  }
})
