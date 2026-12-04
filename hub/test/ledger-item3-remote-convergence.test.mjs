import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher,parseRemoteTokensHint} from '../src/dispatch.mjs'
import {NodeManager} from '../src/nodes.mjs'
import {normalizeWorkerConfig} from '../../win-worker/src/config.mjs'
import {parseTokensHint} from '../../win-worker/src/executors.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'

function makeVerifiedSource() {
  const futureReset=new Date(Date.now()+3600_000).toISOString()
  const snap={
    collected_at:new Date().toISOString(),
    providers:[
      {id:'antigravity',off:false,models:['gemini-4-neon-high','claude-sonnet-5-5-high']},
      {id:'codex',off:false,models:['gpt-6.2-sol']},
      {id:'workbuddy',off:false,models:['deepseek-v4.1-flash']}
    ],
    rows:[
      {
        provider:'antigravity',account_id:'agy-fixture-account',account:'fixture-account',
        availability:'verified',healthy:true,
        windows:[
          {name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:80,resets_at_utc:futureReset},
          {name:'Claude · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:80,resets_at_utc:futureReset}
        ],
        expiring_batches:[]
      },
      {
        provider:'codex',account_id:'codex-plus',account:'plus-user',plan:'plus',
        availability:'verified',healthy:true,
        windows:[{name:'5h',pool:'primary',duration_seconds:18000,remaining_pct:90,resets_at_utc:futureReset}],
        expiring_batches:[]
      }
    ]
  }
  return {
    directory:'',
    live:[],
    probes:{},
    snapshot:()=>snap,
    usage:()=>[],
    publicSnapshot:()=>({collected_at:snap.collected_at,providers:snap.providers,rows:[]}),
    refresh:async()=>{}
  }
}

function makeTempHub(t,extraCfg={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-item3-hub-'))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,sub),{recursive:true,mode:0o700})
  const token='t'.repeat(40)
  const cfg={
    token,
    readOnlyToken:'r'.repeat(40),
    port:0,
    tailscaleIp:'127.0.0.1',
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy']},
    phase2:{agyEnabled:true,codexFullRouting:true},
    ...extraCfg
  }
  const ledger=new Ledger(dir)
  t.after(()=>{
    try {ledger.db.close()} catch {}
    fs.rmSync(dir,{recursive:true,force:true})
  })
  return {dir,cfg,ledger}
}

test('#3: parseTokensHint & parseRemoteTokensHint 解析 Codex/JSON/JSONL 多格式真实用量',()=>{
  const samples=[
    ['\x1b[32mtokens used\n12,345\x1b[0m',12345],
    ['tokens used: 4,210\nfinished\ntokens used\n18,900\n',18900],
    ['{"usage":{"total_tokens":7654}}',7654],
    ['{"type":"turn.completed","usage":{"input_tokens":1200,"output_tokens":340}}\n{"type":"turn.completed","usage":{"input_tokens":800,"output_tokens":260}}\n',2600],
    ['no token info here',null]
  ]
  for(const [input,expected] of samples) {
    assert.equal(parseTokensHint(input),expected)
    assert.equal(parseRemoteTokensHint(input),expected)
  }
})

test('#3: Win 远端运行回调丢包后通过持久化 .run-result.json + Hub 收敛巡检自动回填待验收、真实 tokens 与 updated_at',async t=>{
  const {dir:hubDir,cfg:hubCfg,ledger}=makeTempHub(t)
  const workerDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-item3-worker-'))
  t.after(()=>fs.rmSync(workerDir,{recursive:true,force:true}))

  let dropComplete=true
  let completeAttempts=0
  let dispatcher
  const hubServer=http.createServer(async(req,res)=>{
    const chunks=[]
    for await(const c of req) chunks.push(c)
    const data=chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const u=new URL(req.url,'http://127.0.0.1')
    const mHb=u.pathname.match(/^\/api\/nodes\/([^/]+)\/heartbeat$/)
    const mTask=u.pathname.match(/^\/api\/nodes\/([^/]+)\/tasks\/([^/]+)\/(progress|artifacts|complete|release-status)$/)
    let out={ok:true}, code=200
    try {
      if(mHb) {
        const node=dispatcher.nodes.recordHeartbeat(mHb[1],data)
        out={ok:true,node,policy:dispatcher.policy()}
      } else if(mTask) {
        const [,nid,tid,act]=mTask
        if(act==='progress') out=dispatcher.acceptNodeProgress(nid,tid,data)
        else if(act==='artifacts') out=dispatcher.acceptNodeArtifacts(nid,tid,data)
        else if(act==='complete') {
          completeAttempts++
          if(dropComplete) {
            code=503
            out={error:'simulated hub outage'}
          } else {
            out=dispatcher.acceptNodeCompletion(nid,tid,data)
          }
        }
      }
    } catch(e) {
      code=e.status || 500
      out={error:e.message,code:e.code}
    }
    const buf=Buffer.from(JSON.stringify(out),'utf8')
    res.writeHead(code,{'Content-Type':'application/json','Content-Length':String(buf.length)})
    res.end(buf)
  })
  await new Promise(resolve=>hubServer.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{
    hubServer.closeAllConnections?.()
    await new Promise(resolve=>hubServer.close(resolve))
  })

  const hubPort=hubServer.address().port
  hubCfg.port=hubPort
  const workerCfg=normalizeWorkerConfig({
    nodeId:'win',
    hostname:'win-worker',
    tailscaleIp:'127.0.0.1',
    port:0,
    allowLoopbackTest:true,
    hubUrl:`http://127.0.0.1:${hubPort}`,
    token:hubCfg.token,
    gitBinary:'/usr/bin/git'
  },workerDir)

  const worker=new WinWorkerServer(workerCfg,{
    completeRetryDelaysMs:[0,15,25],
    httpProbe:async()=>({ok:true,status:200}),
    agentOverrides:{
      codex:{process_ok:true,auth_valid:true,magpie_ok:true,detail:'ready'}
    },
    customExecutors:{
      codex:async({workspace,onLine})=>{
        onLine('正在 Win 节点执行步骤 1')
        await sleep(30)
        onLine('tokens used\n14,280')
        fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Win 完成报告\n已真实完成。\n','utf8')
        // 故意省略 tokens 返回 null，验证 Win 侧日志解析与 Hub 侧兜底回填
        return {error:false,detail:'Codex Win 执行完成',tokens:null,reply_md:'# Win 完成报告\n已真实完成。\n'}
      }
    }
  })
  const {port:workerPort}=await worker.start({enableHeartbeat:false})
  t.after(()=>worker.stop())

  hubCfg.nodes={win:{tailscaleIp:'127.0.0.1',port:workerPort,allowLoopbackTest:true,token:hubCfg.token}}
  const nodes=new NodeManager(ledger.db,hubCfg)
  dispatcher=new Dispatcher(ledger,hubCfg,()=>{},{
    root:hubDir,
    nodes,
    source:makeVerifiedSource(),
    codexHealth:()=>true,
    remoteConvergence:{missingGraceMs:20,lostTimeoutMs:200,ceilingGraceMs:200,silenceProbeMs:5000}
  })

  await worker.sendHeartbeat()
  const task=ledger.tx(()=>ledger.create({
    title:'Win 收尾丢包收敛实测',
    description:'模拟 /complete 全失败后通过状态查询拉回完成态',
    assignee:'codex',
    execution_node:'win'
  }))
  const dispatchedAt=ledger.task(task.id).updated_at
  dispatcher.start(task.id)
  // Wait until Win worker finishes execution and exhausts its 3 retries (all 503)
  for(let i=0;i<50;i++) {
    if(completeAttempts>=3 && !worker.activeJobs.has(task.id)) break
    await sleep(30)
  }
  assert.equal(completeAttempts,3,'Win Worker 应在 /complete 503 时自动重试 3 次')
  assert.equal(ledger.task(task.id).status,'执行中','回调全失败时 Hub 尚未收到 /complete，此时仍为执行中')

  // Verify progress updated updated_at beyond dispatch timestamp & .run-result.json persisted on worker
  const savedResultPath=path.join(workerDir,'workspaces',task.id,'.run-result.json')
  assert.ok(fs.existsSync(savedResultPath),'Win Worker 必须持久化 .run-result.json')
  const savedResult=JSON.parse(fs.readFileSync(savedResultPath,'utf8'))
  assert.equal(savedResult.tokens,14280,'Win Worker 应从日志解析真实 tokens (14,280)')
  assert.equal(savedResult.delivered,false)

  // Heartbeat refreshes active_tasks=[] and pending_completions=[task] -> Hub reconcileRemoteRuns pulls /worker/tasks/:id/status!
  await worker.sendHeartbeat()
  await sleep(30)
  await dispatcher.reconcileRemoteRuns()

  const converged=ledger.task(task.id)
  assert.equal(converged.status,'待验收','Hub 应在有界时间内自动拉取完成态并收敛至待验收')
  assert.equal(converged.tokens_used,14280,'真实 tokens 必须回填而非记 0')
  assert.ok(Date.parse(converged.updated_at)>=Date.parse(dispatchedAt),'updated_at 必须刷新')
  assert.ok(converged.artifacts.includes('REPLY.md'))
  const matrix=nodes.usageMatrix()
  const cell=matrix.cells.find(c=>c.node_id==='win' && c.agent==='codex')
  assert.equal(cell.total_tokens,14280)
})

test('#3: Win 进程意外消失与节点失联超时均在有界时间内收敛为执行中断并回填日志 tokens',async t=>{
  const {dir:hubDir,cfg:hubCfg,ledger}=makeTempHub(t)

  let workerStatusReply={status:'unknown'}
  let allowProbeOnline=true
  const nodes=new NodeManager(ledger.db,hubCfg,{
    tcpProbe:async()=>({ok:allowProbeOnline,error:allowProbeOnline?null:'timeout',latency_ms:allowProbeOnline?1:null}),
    httpRequest:async({pathname})=>{
      if(pathname==='/worker/tasks/run') return {ok:true,status:202,data:{accepted:true}}
      if(pathname.startsWith('/worker/tasks/') && pathname.includes('/status')) return {ok:true,status:200,data:workerStatusReply}
      if(pathname==='/worker/health') {
        if(!allowProbeOnline) throw new Error('ECONNREFUSED')
        return {
          ok:true,status:200,
          data:{
            hostname:'win-worker',tailscale_ip:'100.64.0.10',tailscale_online:true,magpie_ok:true,
            active_tasks:[],
            agents:{codex:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}
          }
        }
      }
      return {ok:false,status:404,data:{}}
    }
  })
  const dispatcher=new Dispatcher(ledger,hubCfg,()=>{},{
    root:hubDir,
    nodes,
    source:makeVerifiedSource(),
    codexHealth:()=>true,
    remoteConvergence:{missingGraceMs:25,lostTimeoutMs:80,ceilingGraceMs:100,silenceProbeMs:5000}
  })

  // Case A: Worker online, process exited without result (/status -> unknown)
  nodes.recordHeartbeat('win',{
    hostname:'win-worker',tailscale_ip:'100.64.0.10',tailscale_online:true,magpie_ok:true,
    active_tasks:[],
    agents:{codex:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}
  })
  const t1=ledger.tx(()=>ledger.create({
    title:'Win 进程崩溃收敛测试',
    description:'模拟进程退出无回传',
    assignee:'codex',
    execution_node:'win'
  }))
  dispatcher.start(t1.id)
  await dispatcher.jobs.get(t1.id)?.done
  assert.equal(ledger.task(t1.id).status,'执行中')
  // Progress arrives with token line, verifying updated_at advances and log tokens are backfilled on crash
  const beforeProg=ledger.task(t1.id).updated_at
  await sleep(15)
  dispatcher.acceptNodeProgress('win',t1.id,{run_id:ledger.task(t1.id).run_id,lines:['tokens used: 6,540']})
  const afterProg=ledger.task(t1.id).updated_at
  assert.ok(Date.parse(afterProg)>Date.parse(beforeProg),'进度到达必须刷新 tasks.updated_at')

  await sleep(35)
  workerStatusReply={status:'unknown',task_id:t1.id}
  await dispatcher.reconcileRemoteRuns()
  const afterCrash=ledger.task(t1.id)
  assert.equal(afterCrash.status,'已分派','进程消失后应收敛退回已分派（执行中断）')
  assert.equal(afterCrash.run_id,null)
  assert.equal(afterCrash.tokens_used,6540,'崩溃收敛应回填日志中的真实 tokens')
  assert.match(dispatcher.interruption(afterCrash)?.detail || '',/进程已退出/)

  // Case B: Win node completely offline & heartbeat expires (> lostTimeoutMs)
  const t2=ledger.tx(()=>ledger.create({
    title:'Win 失联心跳超时收敛测试',
    description:'模拟节点彻底失联',
    assignee:'codex',
    execution_node:'win'
  }))
  dispatcher.start(t2.id)
  await dispatcher.jobs.get(t2.id)?.done
  assert.equal(ledger.task(t2.id).status,'执行中')
  dispatcher.acceptNodeProgress('win',t2.id,{run_id:ledger.task(t2.id).run_id,lines:['{"total_tokens": 3210}']})

  // Simulate node going offline & heartbeat expired
  allowProbeOnline=false
  const oldTs=new Date(Date.now()-5*60_000).toISOString()
  ledger.db.prepare("UPDATE execution_nodes SET status='offline',worker_online=0,last_heartbeat_at=? WHERE id='win'").run(oldTs)
  ledger.db.prepare('UPDATE task_runs SET launched_at=?,updated_at=? WHERE id=?').run(oldTs,oldTs,ledger.task(t2.id).run_id)
  dispatcher.remoteJobs.set(t2.id,{run_id:ledger.task(t2.id).run_id,node_id:'win',started_at:oldTs,last_progress_at:oldTs})

  await dispatcher.reconcileRemoteRuns()
  const afterLost=ledger.task(t2.id)
  assert.equal(afterLost.status,'已分派','失联超时后应收敛退回已分派（执行中断）')
  assert.equal(afterLost.run_id,null)
  assert.equal(afterLost.tokens_used,3210,'失联收敛应从日志回填真实 tokens')
  assert.match(dispatcher.interruption(afterLost)?.detail || '',/失联超时/)
  assert.ok(ledger.failures(t2.id).length>=1,'应记录失败分类')
})
