import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {createHash} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import net from 'node:net'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {NodeManager,projectNodeCompatibility} from '../src/nodes.mjs'
import {DrainReloader,runTaskReleasePipeline} from '../src/self-iterate.mjs'
import {isExplicitBundledCliPath,normalizeWorkerConfig,validateBindHost} from '../../win-worker/src/config.mjs'
import {buildWinGitArgs,buildWinGitPushEnv,diagnoseWinGitCredential,isLocalSystemAccount} from '../../win-worker/src/git-credentials.mjs'
import {runCodexWin,runDshWin} from '../../win-worker/src/executors.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'

const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function makeTempHub(extraCfg={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0100-hub-'))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,sub),{recursive:true,mode:0o700})
  const token='t'.repeat(40)
  const cfg={
    token,
    readOnlyToken:'r'.repeat(40),
    port:42861,
    tailscaleIp:'',
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy']},
    phase2:{agyEnabled:true,codexFullRouting:true},
    ...extraCfg
  }
  const ledger=new Ledger(dir)
  return {dir,cfg,ledger}
}

function makeVerifiedSource(agyAvailability='verified') {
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
        availability:agyAvailability,healthy:true,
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
      },
      {
        provider:'workbuddy',account_id:'wb-1',account:'wb-user',
        availability:'verified',healthy:true,
        windows:[{name:'daily',pool:'daily',duration_seconds:86400,remaining_pct:95,resets_at_utc:futureReset}],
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

function makeGitRepoWithOrigin({kind='node'}={}) {
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0100-repo-'))
  const bare=path.join(base,'origin.git')
  const repo=path.join(base,'project')
  fs.mkdirSync(bare,{recursive:true})
  fs.mkdirSync(repo,{recursive:true})
  execFileSync('/usr/bin/git',['init','--bare','-b','main',bare],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',bare,'symbolic-ref','HEAD','refs/heads/main'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['init','-b','main',repo],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'config','user.name','Test'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'config','user.email','test@local'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'remote','add','origin',bare],{stdio:'ignore'})
  if(kind==='macos') {
    fs.mkdirSync(path.join(repo,'Tools'),{recursive:true})
    fs.writeFileSync(path.join(repo,'Tools','build.sh'),'#!/bin/sh\necho build /tmp/DemoApp.app\n')
    fs.writeFileSync(path.join(repo,'Package.swift'),'// swift-tools-version:5.9\nlet name = "DemoApp"\n')
  } else {
    fs.mkdirSync(path.join(repo,'dist'),{recursive:true})
    fs.writeFileSync(path.join(repo,'dist','index.js'),'console.log("hello")\n')
    fs.writeFileSync(path.join(repo,'package.json'),JSON.stringify({
      name:'win-demo-pkg',
      version:'1.0.0',
      scripts:{
        test:'node --test test.mjs',
        build:'node -e "require(\'fs\').writeFileSync(\'dist/built.txt\',\'ok\')"'
      }
    },null,2))
    fs.writeFileSync(path.join(repo,'test.mjs'),'import test from "node:test"; import assert from "node:assert/strict"; test("ok",()=>assert.equal(1,1));\n')
  }
  execFileSync('/usr/bin/git',['-C',repo,'add','-A'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'commit','-m','init'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',repo,'push','-u','origin','main'],{stdio:'ignore'})
  return {base,bare,repo}
}

test('§1: Web and Android share byte-identical official agent icon PNGs and unified official names without renaming internal IDs',()=>{
  const icons=['remote','dsh','codex','antigravity','gemini','claude','grok','hunyuan']
  for(const name of icons) {
    const webPath=path.join(repoRoot,'hub','src','dashboard','icons',`${name}.png`)
    const androidPath=path.join(repoRoot,'android','app','src','main','res','drawable-nodpi',`ic_agent_${name}.png`)
    assert.ok(fs.existsSync(webPath),`missing web icon ${name}.png`)
    assert.ok(fs.existsSync(androidPath),`missing android icon ic_agent_${name}.png`)
    const webBuf=fs.readFileSync(webPath)
    assert.deepEqual(webBuf.subarray(0,8),Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),`${name}.png must be valid PNG`)
    assert.equal(sha256File(webPath),sha256File(androidPath),`Web and Android icon ${name} must be identical binary resource`)
  }
  const webHtml=fs.readFileSync(path.join(repoRoot,'hub','src','dashboard','dashboard.html'),'utf8')
  const webJs=fs.readFileSync(path.join(repoRoot,'hub','src','dashboard','dashboard.js'),'utf8')
  assert.match(webHtml,/value="whale">DSH/)
  assert.match(webHtml,/value="alice">远端协同/)
  assert.match(webHtml,/value="claude">Claude\(Anti\)/)
  assert.match(webJs,/claude:'Claude\(Anti\)'/)
  assert.match(webJs,/alice:'远端协同'/)
  assert.match(webJs,/whale:'DSH'/)
  assert.match(webJs,/anti:true/)
  const androidDash=fs.readFileSync(path.join(repoRoot,'android','app','src','main','java','local','agentconsole','QuotaDashboard.kt'),'utf8')
  assert.match(androidDash,/"alice"\s*->\s*"远端协同"/)
  assert.match(androidDash,/"whale",\s*"dsh"\s*->\s*"DSH"/)
  assert.match(androidDash,/"claude"\s*->\s*"Claude\(Anti\)"/)
})

test('§2 & §6: 3-stage Win health check blocks silent dispatch, queues task, auto-resumes on recovery, and never blocks Mac tasks',async()=>{
  const {dir,cfg,ledger}=makeTempHub()
  try {
    let dispatchedToWin=null
    const nodes=new NodeManager(ledger.db,cfg,{
      httpRequest:async({pathname,body})=>{
        if(pathname==='/worker/tasks/run') {
          dispatchedToWin=body
          return {ok:true,status:202,data:{accepted:true,task_id:body.task_id,run_id:body.run_id}}
        }
        return {ok:false,status:404,data:{}}
      }
    })
    let macExecuted=false
    const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
      root:dir,
      nodes,
      source:makeVerifiedSource('verified'),
      agyHealth:()=>true,
      codexHealth:()=>true,
      dshHealth:()=>true,
      gateway:{issue:async()=>({id:'k1',key:'secret-key'}),revoke:async()=>{}},
      executor:async()=>{macExecuted=true; return {error:false,detail:'mac ok'}}
    })

    // Stage ①: Tailscale offline -> must NOT silently dispatch, must queue in Hub with blocker
    const winTask=ledger.tx(()=>ledger.create({
      title:'Win 健康检查拦截测试',
      description:'验证离线拦截与恢复续派',
      assignee:'claude',
      execution_node:'win'
    }))
    const v1=dispatcher.start(winTask.id)
    assert.equal(v1.status,'已分派')
    assert.equal(v1.waiting_on,'待节点就绪')
    assert.equal(v1.spec.node_health_blocker.failed_stage,'tailscale')
    assert.equal(dispatchedToWin,null)

    // While Win is completely offline, Mac tasks continue running independently!
    const macTask=ledger.tx(()=>ledger.create({
      title:'Mac 独立运行测试',
      description:'Win 离线不应影响 Mac',
      assignee:'whale',
      execution_node:'mac'
    }))
    dispatcher.start(macTask.id)
    await dispatcher.jobs.get(macTask.id)?.done
    assert.equal(macExecuted,true)
    assert.equal(ledger.task(macTask.id).status,'待验收')

    // Stage ②: Heartbeat stale -> fails worker check
    nodes.recordHeartbeat('win',{
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:true,
      agents:{antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}
    })
    const oldTs=new Date(Date.now()-5*60*1000).toISOString()
    ledger.db.prepare('UPDATE execution_nodes SET last_heartbeat_at=? WHERE id=?').run(oldTs,'win')
    const checkStale=nodes.checkDispatchReadiness('win','claude')
    assert.equal(checkStale.ok,false)
    assert.equal(checkStale.code,'node_worker_offline')

    // Stage ③: Heartbeat fresh, but Magpie 3425 unreachable / Agent not ready -> fails agent check
    nodes.recordHeartbeat('win',{
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:false,
      agents:{
        antigravity:{ready:false,process_ok:true,auth_valid:true,magpie_ok:false,detail:'Magpie 3425 不可达'}
      }
    })
    const checkAgent=nodes.checkDispatchReadiness('win','claude')
    assert.equal(checkAgent.ok,false)
    assert.equal(checkAgent.failed_stage,'agent')
    assert.equal(checkAgent.code,'node_agent_not_ready')

    // Recovery: Fresh heartbeat with all 3 checks passing -> drainQueue automatically dispatches queued task!
    nodes.recordHeartbeat('win',{
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:true,
      agents:{
        antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,account:'fixture-account'},
        codex:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,model:'gpt-6.2-sol'},
        dsh:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,instance:'win-worker-instance'}
      }
    })
    await dispatcher.drainQueue()
    await dispatcher.jobs.get(winTask.id)?.done
    assert.ok(dispatchedToWin,'queued Win task should auto-dispatch after node recovery')
    assert.equal(dispatchedToWin.task_id,winTask.id)
    assert.equal(dispatchedToWin.route.provider,'antigravity')
    assert.equal(ledger.task(winTask.id).status,'执行中')
  } finally {
    ledger.db.close()
    fs.rmSync(dir,{recursive:true,force:true})
  }
})

test('§4 & §5: macOS .app projects blocked on Win; Antigravity stale quota produces BLOCKED_UNVERIFIED_QUOTA parity on Win; dual-dimension Node×Agent matrix works',()=>{
  const {dir,cfg,ledger}=makeTempHub()
  const macRepo=makeGitRepoWithOrigin({kind:'macos'})
  try {
    const compat=projectNodeCompatibility(macRepo.repo)
    assert.equal(compat.win_supported,false)
    assert.deepEqual(compat.allowed_nodes,['mac'])
    assert.throws(
      ()=>ledger.tx(()=>ledger.create({
        title:'macOS 桌面应用打包任务',
        description:'测试 macOS 工程禁止落 Win',
        repository:macRepo.repo,
        assignee:'codex',
        execution_node:'win'
      })),
      err=>err.code==='node_project_incompatible'
    )
    // Remote cloud-only task cannot target Win
    assert.throws(
      ()=>ledger.tx(()=>ledger.create({
        title:'远端协同任务',
        description:'测试远端协同不落 Win',
        assignee:'alice',
        execution_node:'win'
      })),
      err=>err.code==='node_agent_unsupported'
    )

    // Antigravity stale quota snapshot -> BLOCKED_UNVERIFIED_QUOTA on Win (identical to Mac!)
    const nodes=new NodeManager(ledger.db,cfg)
    nodes.recordHeartbeat('win',{
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:true,
      agents:{antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}
    })
    const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
      root:dir,
      nodes,
      source:makeVerifiedSource('stale'),
      agyHealth:()=>true
    })
    const tWinAgy=ledger.tx(()=>ledger.create({
      title:'Win Antigravity 陈旧额度拦截',
      description:'验证 BLOCKED_UNVERIFIED_QUOTA 双节点一致',
      assignee:'gemini',
      execution_node:'win'
    }))
    assert.throws(
      ()=>dispatcher.start(tWinAgy.id),
      err=>err.code==='BLOCKED_UNVERIFIED_QUOTA'
    )
  } finally {
    ledger.db.close()
    fs.rmSync(dir,{recursive:true,force:true})
    fs.rmSync(macRepo.base,{recursive:true,force:true})
  }
})

test('§3 & §4: Win Worker security boundaries, bundled Codex CLI gate, isolated DSH instance, and non-GUI Win Git Credential Manager helper',async()=>{
  // Tailscale-only bind host validation
  assert.equal(validateBindHost('100.64.0.10'),'100.64.0.10')
  assert.throws(()=>validateBindHost('0.0.0.0'),err=>err.code==='invalid_bind_host')
  assert.throws(()=>validateBindHost('192.168.1.50'),err=>err.code==='non_tailscale_bind_host')

  // Bundled Codex CLI path enforcement (no bare PATH lookup!)
  assert.equal(isExplicitBundledCliPath('codex'),false)
  assert.equal(isExplicitBundledCliPath('codex.exe'),false)
  assert.equal(isExplicitBundledCliPath('C:\\Users\\demo\\AppData\\Local\\Programs\\ChatGPT\\resources\\codex-cli\\bin\\codex.exe'),true)
  const badCodexCfg=normalizeWorkerConfig({
    tailscaleIp:'100.64.0.10',
    token:'t'.repeat(40),
    codexBinary:'codex'
  })
  const codexRes=await runCodexWin({cfg:badCodexCfg,task:{task_id:'t1',assignee:'codex'},workspace:os.tmpdir(),cwd:os.tmpdir(),route:{},brief:'hi',onLine:()=>{}})
  assert.equal(codexRes.error,true)
  assert.match(codexRes.detail,/内置 CLI 绝对路径/)

  // Isolated Win DSH refuses mac-primary
  const badDshRes=await runDshWin({
    cfg:{...badCodexCfg,dshInstanceId:'mac-primary'},
    task:{task_id:'t1',assignee:'dsh'},
    workspace:os.tmpdir(),cwd:os.tmpdir(),route:{},brief:'hi',onLine:()=>{}
  })
  assert.equal(badDshRes.error,true)
  assert.match(badDshRes.detail,/隔离/)

  // Non-GUI Windows Credential Manager git push environment & LocalSystem guard
  const env=buildWinGitPushEnv({PATH:'/usr/bin'},{store:'wincredman'})
  assert.equal(env.GCM_CREDENTIAL_STORE,'wincredman')
  assert.equal(env.GCM_INTERACTIVE,'never')
  assert.equal(env.GIT_TERMINAL_PROMPT,'0')
  assert.equal(env.GCM_GUI_PROMPT,'false')
  assert.equal(env.GIT_ASKPASS,'')
  const winArgs=buildWinGitArgs('C:\\repo',['push','origin','main'],{platform:'win32'})
  assert.ok(winArgs.includes('credential.helper=manager'))
  assert.ok(winArgs.includes('credential.credentialStore=wincredman'))
  assert.ok(winArgs.includes('credential.interactive=never'))
  assert.equal(isLocalSystemAccount({USERNAME:'SYSTEM',USERDOMAIN:'NT AUTHORITY'}),true)
  assert.equal(isLocalSystemAccount({USERNAME:'example',USERDOMAIN:'WIN-WORKER'}),false)
  const diagSys=await diagnoseWinGitCredential({env:{USERNAME:'SYSTEM',USERDOMAIN:'NT AUTHORITY'},platform:'win32'})
  assert.equal(diagSys.ready,false)
  assert.equal(diagSys.code,'git_cred_local_system')
})

test('§3, §4, §5: End-to-end Hub <-> WinWorkerServer execution, deliverable gate, dual-dimension usage matrix, and Win autoReleaseOnApprove + non-GUI git push',async()=>{
  const {dir:hubDir,cfg:hubCfg,ledger}=makeTempHub()
  const workerDir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0100-worker-'))
  const nodeRepo=makeGitRepoWithOrigin({kind:'node'})

  // Spin up minimal Hub callback HTTP receiver wired directly to our test Dispatcher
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
        else if(act==='complete') out=dispatcher.acceptNodeCompletion(nid,tid,data)
        else if(act==='release-status') out=dispatcher.acceptNodeReleaseStatus(nid,tid,data)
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
  const hubPort=hubServer.address().port
  hubCfg.port=hubPort
  hubCfg.tailscaleIp='127.0.0.1'

  let worker=null
  try {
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

    worker=new WinWorkerServer(workerCfg,{
      httpProbe:async()=>({ok:true,status:200}),
      agentOverrides:{
        antigravity:{process_ok:true,auth_valid:true,magpie_ok:true,detail:'fixture-account Ultra ready'},
        codex:{process_ok:true,auth_valid:true,magpie_ok:true,detail:'Plus 6.2 sol ready'},
        dsh:{process_ok:true,auth_valid:true,magpie_ok:true,detail:'win-worker-instance isolated ready'}
      },
      customExecutors:{
        claude:async({workspace,cwd,onLine})=>{
          onLine('正在 Win 节点编写改动并生成 outputs/implementation-note.md')
          fs.writeFileSync(path.join(cwd,'win-feature.txt'),'implemented on win-worker\n','utf8')
          fs.writeFileSync(path.join(workspace,'outputs','implementation-note.md'),'# Win Deliverable\nOK\n','utf8')
          return {error:false,detail:'Claude(Anti) Win 执行完成',tokens:1850,actual_cost_usd:0,attribution_mode:'exact',reply_md:'# 完成报告\n已落盘 outputs/implementation-note.md\n'}
        }
      }
    })
    const {port:workerPort}=await worker.start({enableHeartbeat:false})
    hubCfg.nodes={win:{tailscaleIp:'127.0.0.1',port:workerPort,allowLoopbackTest:true,token:hubCfg.token}}
    const nodes=new NodeManager(ledger.db,hubCfg)
    dispatcher=new Dispatcher(ledger,hubCfg,()=>{},{
      root:hubDir,
      nodes,
      source:makeVerifiedSource('verified'),
      agyHealth:()=>true,
      codexHealth:()=>true,
      dshHealth:()=>true
    })

    // 1) Unauthorized worker request must be rejected with 401
    const unauth=await new Promise((resolve,reject)=>{
      const req=http.get(`http://127.0.0.1:${workerPort}/worker/health`,res=>{res.resume(); resolve(res.statusCode)})
      req.on('error',reject)
    })
    assert.equal(unauth,401)

    // 2) Heartbeat from Win worker registers online state AND syncs Hub's authoritative quota policy
    const hbRes=await worker.sendHeartbeat()
    assert.equal(hbRes.ok,true)
    assert.ok(worker.syncedPolicy,'Win worker must sync Hub quota policy')
    assert.equal(nodes.get('win').online,true)

    // 3) Create & dispatch a Claude(Anti) task on Win node
    const t=ledger.tx(()=>ledger.create({
      title:'Win 节点端到端闭环验证',
      description:'在 Win 节点修改仓库并落盘 outputs/ 产物',
      assignee:'claude',
      execution_node:'win',
      repository:nodeRepo.repo,
      spec:{require_outputs:true}
    }))
    dispatcher.start(t.id)
    // Wait for async Win execution & callback completion
    for(let i=0;i<60;i++) {
      if(ledger.task(t.id).status==='待验收') break
      await new Promise(r=>setTimeout(r,80))
    }
    const afterExec=ledger.task(t.id)
    assert.equal(afterExec.status,'待验收')
    assert.ok(afterExec.artifacts.includes('outputs/implementation-note.md'),'outputs/ deliverable must be synced back to Hub')
    assert.ok(afterExec.artifacts.includes('REPLY.md'))
    assert.ok(fs.existsSync(path.join(hubDir,'logs',`${t.id}.log`)),'Win logs must stream back to Hub')

    // 4) Dual-dimension usage matrix records (win × claude) with 1850 tokens!
    const matrix=nodes.usageMatrix()
    const winClaude=matrix.cells.find(c=>c.node_id==='win' && c.agent==='claude')
    assert.ok(winClaude,'dual-dimension usage matrix must include win × claude')
    assert.equal(winClaude.runs,1)
    assert.equal(winClaude.total_tokens,1850)

    // 5) Approve task & run Win autoReleaseOnApprove pipeline (test gate -> merge -> Node dist.zip -> register package -> non-GUI git push -> active release lock!)
    dispatcher.review(t.id,'approve','Win 节点自测验收通过','admin')
    const reloader=new DrainReloader({dispatcher,stream:{broadcast:()=>{}},onShutdown:()=>{}})
    const rel=await runTaskReleasePipeline(ledger,dispatcher,t.id,{
      hubRoot:hubDir,
      actor:'hub',
      reloader,
      autoLand:true,
      runTests:true,
      autoPush:true
    })
    assert.equal(rel.ok,true)
    assert.equal(rel.landed,true)
    assert.equal(rel.release.node,'win')
    assert.equal(rel.release.state,'succeeded')
    assert.equal(rel.release.push_status,'pushed')
    assert.equal(rel.release.git_credential_mode,'wincredman')
    assert.equal(reloader.activeReleases.size,0,'active release lock must be released after Win publish')
    const finalTask=ledger.task(t.id)
    assert.ok(finalTask.artifacts.some(a=>a.endsWith('-dist.zip')),'packaged Node dist.zip must be registered into Hub artifacts panel')
    // Verify commit actually landed in bare origin remote!
    const bareHead=execFileSync('/usr/bin/git',['--git-dir',nodeRepo.bare,'rev-parse','--short','refs/heads/main'],{encoding:'utf8'}).trim()
    assert.equal(bareHead,rel.commit)
  } finally {
    if(worker) await worker.stop()
    hubServer.closeAllConnections?.()
    await new Promise(resolve=>hubServer.close(resolve))
    ledger.db.close()
    fs.rmSync(hubDir,{recursive:true,force:true})
    fs.rmSync(workerDir,{recursive:true,force:true})
    fs.rmSync(nodeRepo.base,{recursive:true,force:true})
  }
})

test('§1, §2, §5: Live Hub HTTP server serves /icons/*.png with ETag 304, /api/nodes, /api/nodes/win/health, /api/nodes/win/heartbeat, and /api/usage/matrix',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0100-http-'))
  for(const sub of ['data','logs','workspaces','alice-inbox','alice-outbox']) fs.mkdirSync(path.join(root,sub),{recursive:true,mode:0o700})
  const probeSock=net.createServer()
  probeSock.listen(0,'127.0.0.1')
  await once(probeSock,'listening')
  const port=probeSock.address().port
  await new Promise(resolve=>probeSock.close(resolve))

  const token='h'.repeat(40)
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({token,port,tailscaleIp:''},null,2)+'\n',{mode:0o600})
  const serverPath=path.join(repoRoot,'hub','src','server.mjs')
  const child=spawn(process.execPath,[serverPath],{
    env:{...process.env,HUB_HOME:root},
    stdio:['ignore','pipe','pipe']
  })
  t.after(async()=>{
    try {child.kill('SIGTERM')} catch {}
    await Promise.race([once(child,'exit'),sleep(2500)])
    try {child.kill('SIGKILL')} catch {}
    fs.rmSync(root,{recursive:true,force:true})
  })

  const base=`http://127.0.0.1:${port}`
  const auth={'Authorization':`Bearer ${token}`}
  let ready=false
  for(let i=0;i<50;i++) {
    try {
      const r=await fetch(`${base}/api/nodes`,{headers:auth})
      if(r.ok) {ready=true; break}
    } catch {}
    await sleep(80)
  }
  assert.equal(ready,true,'Hub HTTP server should boot cleanly')

  // 1) Official icon serving + ETag 304
  const iconRes=await fetch(`${base}/icons/claude.png`)
  assert.equal(iconRes.status,200)
  assert.equal(iconRes.headers.get('content-type'),'image/png')
  const etag=iconRes.headers.get('etag')
  assert.ok(etag)
  const icon304=await fetch(`${base}/icons/claude.png`,{headers:{'If-None-Match':etag}})
  assert.equal(icon304.status,304)

  // 2) Initial /api/nodes & 3-stage Win health check shows offline
  const nodesInit=await (await fetch(`${base}/api/nodes`,{headers:auth})).json()
  const winInit=nodesInit.nodes.find(n=>n.id==='win')
  assert.ok(winInit)
  assert.equal(winInit.tailscale_ip,'')
  assert.equal(winInit.online,false)

  const hBefore=await (await fetch(`${base}/api/nodes/win/health?agent=claude`,{headers:auth})).json()
  assert.equal(hBefore.readiness.ok,false)
  assert.equal(hBefore.readiness.failed_stage,'tailscale')

  // 3) Heartbeat registers Win online and returns Hub's authoritative quota policy
  const hbResp=await fetch(`${base}/api/nodes/win/heartbeat`,{
    method:'POST',
    headers:{...auth,'Content-Type':'application/json'},
    body:JSON.stringify({
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:true,
      agents:{
        antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,account:'fixture-account'},
        codex:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,model:'gpt-6.2-sol'},
        dsh:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,instance:'win-worker-instance'}
      }
    })
  })
  assert.equal(hbResp.status,200)
  const hbJson=await hbResp.json()
  assert.equal(hbJson.ok,true)
  assert.equal(hbJson.node.online,true)
  assert.ok(hbJson.policy?.poolConcurrency)

  const hAfter=await (await fetch(`${base}/api/nodes/win/health?agent=claude`,{headers:auth})).json()
  assert.equal(hAfter.readiness.ok,true)

  // 4) Dual-dimension usage matrix endpoint
  const matResp=await fetch(`${base}/api/usage/matrix`,{headers:auth})
  assert.equal(matResp.status,200)
  const matJson=await matResp.json()
  assert.deepEqual(matJson.nodes.map(n=>n.node_id),['mac','win'])
})
