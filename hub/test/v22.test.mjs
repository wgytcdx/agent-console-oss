import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {execFileSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {AnomalyNotify,summarizeAnomalyProblem} from '../src/anomaly-notify.mjs'
import {Sweep,dueSweepHour} from '../src/sweep.mjs'
import {publicAndroidUpdate,resolveAndroidRelease} from '../src/app-update.mjs'
import {accountId,normalizeQuotas} from '../src/magpie-sync.mjs'
import {rankRows} from '../src/quota-tiers.mjs'
import {rankRoutes} from '../src/routing-policy.mjs'
import {loadQuotaPolicy,updateQuotaPolicy} from '../src/quota-policy.mjs'
import {scanProjects} from '../src/projects.mjs'

function makeRoot(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-v22-'))
  for(const dir of ['data','logs','workspaces','alice-inbox','alice-outbox']) fs.mkdirSync(path.join(root,dir))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('v2.2 过程可见性：卡点枚举、未知用量不记0、Worktree Diff 与三态异常主动推送去重',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())
  const repo=path.join(root,'demo-repo')
  fs.mkdirSync(repo)
  execFileSync('/usr/bin/git',['init','-b','main',repo])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.email','test@local'])
  fs.writeFileSync(path.join(repo,'app.js'),'export const a = 1\n')
  execFileSync('/usr/bin/git',['-C',repo,'add','.'])
  execFileSync('/usr/bin/git',['-C',repo,'commit','-m','init'])

  const feishuMessages=[], sweepMessages=[]
  const fakeFetch=async(url,opts)=>{
    const body=JSON.parse(opts.body)
    if(url.includes('tenant_access_token')) return Response.json({code:0,tenant_access_token:'tok'})
    feishuMessages.push(JSON.parse(body.content).text)
    return Response.json({code:0,data:{message_id:'om_1'}})
  }
  const anomaly=new AnomalyNotify(l,{},{
    enabled:true,chatId:'oc_fixture_room',request:fakeFetch,
    credentials:()=>({app_id:'cli_x',app_secret:'sec_x'}),
    sweepNotify:{notifyText:async text=>{sweepMessages.push(text)}}
  })

  const usage=[]
  const keys=new Map()
  const dshRoute={provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'u1',account_id:accountId('codearts','u1'),
    kind:'free',token_limit:120000,cost_limit_usd:0}
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890'},()=>{},{
    root,
    anomalyNotify:anomaly,
    source:{usage:()=>usage,snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{
      issue:async id=>{const k='k_'+id.slice(0,8);keys.set(id,k);return {id:k,key:'sk-temp'}},
      revoke:async()=>{}
    },
    grokExecutor:async({task,workspace})=>{
      if(task.title.includes('报错')) return {error:true,detail:'地区受限 User location is not supported'}
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'调研结论\n')
      return {detail:'完成'}
    },
    executor:async({task,cwd,workspace,beforeRequest})=>{
      beforeRequest()
      fs.writeFileSync(path.join(cwd,'app.js'),'export const a = 2\nexport const b = 3\n')
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 修改完成\n')
      usage.push({provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'u1',
        requestId:task.run_id,callerKeyId:keys.get(task.run_id),nativeSession:task.run_id,status:200,input:100,output:50})
      return {detail:'完成'}
    }
  })
  d.recommend=()=>({candidates:[dshRoute],traces:[]})
  const collab=d.collaboration=new Collaboration(l,d,{token:'fixture-secret-token-value-1234567890'})

  // 1) Grok unknown tokens -> tokens_known === null (never 0!) & 执行中断 alert pushed once with owner
  const grokFail=l.tx(()=>l.create({title:'Grok 报错样例',description:'查资料',assignee:'grok'}))
  d.start(grokFail.id)
  await d.jobs.get(grokFail.id).done
  await sleep(30)
  const failView=d.view(l.task(grokFail.id))
  assert.equal(failView.waiting_on,'执行中断')
  assert.equal(failView.tokens_known,null,'未知用量严禁显示为 0')
  assert.equal(feishuMessages.length,1)
  assert.equal(sweepMessages.length,1)
  assert.match(feishuMessages[0],/执行中断/)
  assert.match(feishuMessages[0],/处理责任方：管理员/)
  // Duplicate check on same status_version does not re-send
  await anomaly.check(failView)
  assert.equal(feishuMessages.length,1)

  // 2) Code task Worktree diff summary & patch inspection
  const codeTask=l.tx(()=>l.create({title:'代码改造',description:'修改 app.js',assignee:'whale',repository:repo}))
  d.start(codeTask.id)
  await d.jobs.get(codeTask.id).done
  const codeView=d.view(l.task(codeTask.id))
  assert.equal(codeView.status,'待验收')
  assert.equal(codeView.tokens_known,150)
  assert.equal(codeView.diff_summary.changed_files,1)
  assert.equal(codeView.diff_summary.additions,2)
  const fullDiff=d.diffDetail(codeTask.id)
  assert.match(fullDiff.patch,/\+export const b = 3/)
  // Approving does NOT push anomaly alert
  d.review(codeTask.id,'approve','通过')
  await sleep(20)
  assert.equal(feishuMessages.length,1)
  assert.equal(collab.status(codeTask.id),null)
})

test('v2.2 并发放宽、排队不丢单、双盲并行精确归因与 A→B→C 零点击自动接续',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())
  const usage=[], keys=new Map()
  let activeNow=0, peakConcurrency=0
  let releaseGate
  const gate=new Promise(r=>{releaseGate=r})

  const dshRoute={provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'u1',account_id:accountId('codearts','u1'),
    kind:'free',token_limit:120000,cost_limit_usd:0}
  const codexRoute={provider:'codex',model:'gpt-6.2-sol',account:'plus',account_id:accountId('codex','plus'),
    kind:'subscription',token_limit:120000,cost_limit_usd:0}

  const executor=async({task,workspace,beforeRequest,route})=>{
    activeNow++
    peakConcurrency=Math.max(peakConcurrency,activeNow)
    try {
      if(task.title.startsWith('并发槽')) await gate
      beforeRequest()
      const tok=task.title.includes('方案') ? 80 : 40
      usage.push({
        provider:route.provider,model:route.model,account:route.account,
        requestId:'req-'+task.run_id,callerKeyId:keys.get(task.run_id),nativeSession:task.run_id,
        status:200,input:tok/2,output:tok/2,usd:0
      })
      fs.writeFileSync(path.join(workspace,'REPLY.md'),`独立产物:${task.title}:${task.run_id}\n`)
      return {detail:'完成'}
    } finally {
      activeNow--
    }
  }

  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890',phase1:{codexEnabled:true}},()=>{},{
    root,
    source:{usage:()=>usage,snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{
      issue:async id=>{const k='gk_'+id.slice(0,10);keys.set(id,k);return {id:k,key:'sk-k'}},
      revoke:async()=>{}
    },
    executor,
    codexExecutor:executor,
    codexRoute:()=>codexRoute
  })
  d.recommend=()=>({candidates:[dshRoute],traces:[]})
  const collab=d.collaboration=new Collaboration(l,d,{token:'fixture-secret-token-value-1234567890'})

  // 1) Same-pool 3 concurrent tasks + 4th task enters dispatch_queue (no 409!)
  const [t1,t2,t3,t4]=[1,2,3,4].map(i=>l.tx(()=>l.create({title:`并发槽-${i}`,description:'并发测试',assignee:'dsh'})))
  assert.equal(d.start(t1.id).status,'执行中')
  assert.equal(d.start(t2.id).status,'执行中')
  assert.equal(d.start(t3.id).status,'执行中')
  const q4=d.start(t4.id)
  assert.equal(q4.status,'已分派','第 4 个任务不应报错 409，应进入队列')
  assert.equal(q4.waiting_on,'排队中')
  assert.equal(q4.queue_position,1)
  await sleep(30)
  assert.equal(peakConcurrency,3,'DSH 默认并发上限 3 实测生效')
  releaseGate()
  for(const x of [t1,t2,t3]) await d.jobs.get(x.id)?.done
  await sleep(60)
  if(d.jobs.get(t4.id)) await d.jobs.get(t4.id).done
  await sleep(30)
  for(const x of [t1,t2,t3,t4]) {
    assert.equal(l.task(x.id).status,'待验收')
    assert.equal(d.view(l.task(x.id)).tokens_known,40)
    assert.equal(d.view(l.task(x.id)).attribution_mode,'exact')
  }

  // 2) Dual-blind two-way parallel plans without cross-talk
  const blindParent=l.tx(()=>l.create({title:'双盲架构评审',description:'评估队列方案',assignee:'dsh'}))
  collab.configure(blindParent.id,{blind:true,review:false,sides:['plan-dsh','plan-codex']})
  const launched=collab.launch(blindParent.id,'plan')
  assert.equal(launched.outcomes.length,2)
  assert.ok(launched.outcomes.every(o=>o.status==='执行中'),'双盲两路同时启动并行执行')
  for(const o of launched.outcomes) await d.jobs.get(o.id)?.done
  const [jobA,jobB]=launched.outcomes.map(o=>l.task(o.id))
  const replyA=fs.readFileSync(path.join(root,'workspaces',jobA.id,'REPLY.md'),'utf8')
  const replyB=fs.readFileSync(path.join(root,'workspaces',jobB.id,'REPLY.md'),'utf8')
  assert.NotEqual?.(replyA,replyB)
  assert.notEqual(replyA,replyB)
  assert.match(replyA,/DSH 独立方案/)
  assert.match(replyB,/Codex 独立方案/)

  // 3) Dependency chain A -> B -> C zero-click auto-continuation!
  const stepOrder=[]
  const origExec=d.executors.dsh
  d.executors.dsh=async args=>{
    stepOrder.push(args.task.title)
    return origExec(args)
  }
  const stepA=l.tx(()=>l.create({title:'步骤A',description:'生成接口定义',assignee:'dsh',auto_approve:true}))
  const stepB=l.tx(()=>l.create({title:'步骤B',description:'实现服务层',assignee:'dsh',depends_on:stepA.id,auto_approve:true}))
  const stepC=l.tx(()=>l.create({title:'步骤C',description:'补充集成验收',assignee:'dsh',depends_on:stepB.id}))
  assert.equal(d.view(stepB).waiting_on,'待父任务')
  assert.equal(d.view(stepC).waiting_on,'待父任务')
  // Queue B and C upfront; they stay waiting until upstream passes!
  d.start(stepB.id)
  d.start(stepC.id)
  assert.equal(l.task(stepB.id).status,'已分派')
  // Now click start ONLY ONCE on Step A — A -> B -> C must finish automatically with zero human clicks!
  d.start(stepA.id)
  for(let i=0;i<60 && l.task(stepC.id).status!=='待验收';i++) await sleep(40)
  assert.equal(l.task(stepA.id).status,'已通过')
  assert.equal(l.task(stepB.id).status,'已通过')
  assert.equal(l.task(stepC.id).status,'待验收')
  assert.deepEqual(stepOrder,['步骤A','步骤B','步骤C'])
  assert.equal(d.dashboard().unauthorized_charges,0)
})

test('v2.2 每小时智能巡检、免费池自动执行与熔断、重置事件、项目扫描及单源策略热生效',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())

  // Local project scanner test (with TODO.md hint)
  const projRoot=path.join(root,'projects')
  const projDir=path.join(projRoot,'alpha-service')
  fs.mkdirSync(projDir,{recursive:true})
  fs.writeFileSync(path.join(projDir,'package.json'),'{"name":"alpha-service"}')
  fs.writeFileSync(path.join(projDir,'TODO.md'),'- [ ] 补充订单接口幂等校验\n')
  const scanned=scanProjects({roots:[{dir:projRoot,group:'测试目录'}],force:true})
  assert.equal(scanned.length,1)
  assert.equal(scanned[0].name,'alpha-service')
  assert.equal(scanned[0].todo_hint.first,'补充订单接口幂等校验')

  // Single-source policy hot reload: changing freeRank updates BOTH board order and routing recommendation without restart!
  const nowDate=new Date('2026-11-24T02:30:00Z'), readAt='2026-11-24T02:20:00Z'
  const snap=normalizeQuotas({
    providers:{providers:[
      {id:'workbuddy',name:'workbuddy',models:['glm-5.3']},
      {id:'raccoon',name:'raccoon',models:['sn-glm-5-3']},
      {id:'deepseek',name:'DeepSeek',models:['deepseek-chat']}
    ]},
    quotas:{
      'workbuddy/u1':{at:readAt,quota:{provider:'workbuddy',user:'u1',plan:'Free',readAt,windows:[{name:'Daily pool',limit:100,amount:10}]}},
      'raccoon/u2':{at:readAt,quota:{provider:'raccoon',user:'u2',plan:'Free',readAt,windows:[{name:'Daily pool',limit:100,amount:10}]}},
      'deepseek/cash':{at:readAt,quota:{provider:'deepseek',balance:'¥20 CNY',readAt,windows:[]}}
    }
  },nowDate)

  const pol1=loadQuotaPolicy(root)
  assert.equal(rankRows(snap.rows,pol1).filter(r=>r.tier_group==='free')[0].provider,'workbuddy')
  assert.equal(rankRoutes(snap,[],{date:nowDate,admissions:['dsh:workbuddy','dsh:raccoon'],policy:pol1}).candidates[0].provider,'workbuddy')

  // Modify rank in quota-policy.json so raccoon (-1) outranks workbuddy (5) -> both board & route flip immediately!
  const pol2=updateQuotaPolicy(root,l.db,{freeRank:{raccoon:-1,workbuddy:5}},{actor:'admin',summary:'调高 Raccoon 免费池顺位'})
  assert.equal(rankRows(snap.rows,pol2).filter(r=>r.tier_group==='free')[0].provider,'raccoon')
  assert.equal(rankRoutes(snap,[],{date:nowDate,admissions:['dsh:workbuddy','dsh:raccoon'],policy:pol2}).candidates[0].provider,'raccoon')

  // Hourly Smart Sweep + Auto-Exec + Tier 3 block + Circuit Breaker + Reset Event
  const notices=[]
  let refreshCalls=0
  const usage=[], keys=new Map()
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890',phase1:{admittedDshProviders:['workbuddy','raccoon'],codexEnabled:true}},()=>{},{
    root,
    source:{
      refresh:async()=>{refreshCalls++},
      snapshot:()=>snap,
      publicSnapshot:p=>({...snap,rows:rankRows(snap.rows,p)}),
      usage:()=>usage
    },
    gateway:{
      issue:async id=>{const k='ak_'+id.slice(0,8);keys.set(id,k);return {id:k,key:'sk-a'}},
      revoke:async()=>{}
    },
    dshHealth:()=>true,
    codexHealth:()=>true,
    codexRoute:()=>({provider:'deepseek',model:'deepseek-chat',account:'cash',account_id:'cash',kind:'balance',token_limit:120000,cost_limit_usd:2}),
    executor:async({task,workspace,beforeRequest,route})=>{
      beforeRequest()
      usage.push({provider:route.provider,model:route.model,account:route.account,
        requestId:'r-'+task.run_id,callerKeyId:keys.get(task.run_id),nativeSession:task.run_id,status:200,input:30,output:20,usd:0})
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'自动完成\n')
      return {detail:'完成'}
    }
  })

  let clock=new Date('2026-11-24T02:15:00Z') // 10:15 Asia/Shanghai
  assert.equal(dueSweepHour(clock),'2026-11-24 10:00')
  const sweep=new Sweep(l,d,{token:'fixture-secret-token-value-1234567890'},{
    clock:()=>clock,
    projectScanner:()=>scanned,
    notifier:{sendChatText:async text=>{notices.push(text);return true}}
  })

  // Create one free-pool DSH task and one cash Tier-3 task
  const freeTask=l.tx(()=>l.create({title:'免费池整理文档',description:'整理说明',assignee:'whale'}))
  const cashTask=l.tx(()=>l.create({title:'现金池任务',description:'不应自动执行',assignee:'codex'}))

  // Default autoSweep is OFF -> poll generates hourly items + project suggestions without auto-starting
  sweep.poll()
  let latest=sweep.latest()
  assert.equal(latest.auto.enabled,false)
  assert.equal(l.task(freeTask.id).status,'已分派')
  assert.equal(latest.sweep.suggestions.length,1)
  assert.match(latest.sweep.suggestions[0].title,/alpha-service/)

  // Ignore suggestion -> immediately removed from latest() AND never suggested again in future hourly polls!
  const ignoredSug=latest.sweep.suggestions[0]
  const afterIgnore=sweep.ignore({suggestion_id:ignoredSug.suggestion_id,repository:ignoredSug.repository,title:ignoredSug.title})
  assert.equal(afterIgnore.sweep.suggestions.length,0,'点击忽略后立即从当前巡检移除')

  // Non-paid expired & expiring-soon accounts sort immediately after paid, before ordinary value-ordered accounts
  const rankedWithUrgent=rankRows([
    {provider:'workbuddy',plan:'Free',availability:'verified',windows:[{pool:'primary',remaining_pct:90}],balance:null,expiring_batches:[]},
    {provider:'codearts',plan:'体验版',availability:'verified',windows:[{pool:'primary',remaining_pct:80}],balance:null,
      expiring_batches:[{name:'赠送包',remaining_amount:50,expires_at_utc:'2026-11-24T12:00:00Z'}]},
    {provider:'zcode',plan:'Start Plan',availability:'unknown',windows:[],balance:null,expiring_batches:[],expired_plan:true},
    {provider:'codex',plan:'plus',account:'fixture-plus@example.com',availability:'verified',windows:[{pool:'primary',remaining_pct:80}],balance:null,expiring_batches:[]}
  ],pol1,Date.parse('2026-11-24T03:00:00Z'))
  assert.deepEqual(rankedWithUrgent.map(r=>r.provider),['codex','zcode','codearts','workbuddy'])

  // Next hour (11:00) with autoSweep ON -> freeTask auto-runs, ignored alpha-service stays suppressed, Tier-3 cashTask NEVER auto-runs!
  sweep.setAutoEnabled(true)
  clock=new Date('2026-11-24T03:05:00Z') // 11:05 Asia/Shanghai
  sweep.poll()
  assert.equal(sweep.latest().sweep.suggestions.length,0,'已忽略项目在后续每小时巡检中不再重复建议')
  await d.jobs.get(freeTask.id)?.done
  assert.equal(l.task(freeTask.id).status,'待验收')
  const routeEv=l.events(freeTask.id).find(e=>e.event==='推荐路线')
  assert.ok(routeEv && !routeEv.detail.startsWith('{') && routeEv.detail.length<120,'推荐路线事件已压缩为单行摘要')
  assert.equal(l.task(cashTask.id).status,'已分派','Tier 3 未授权线路绝不自动触达')
  assert.equal(sweep.latest().sweep.items.find(i=>i.task_id===freeTask.id).state,'auto_dispatched')
  assert.ok(notices.some(m=>m.includes('免费池自动执行汇总')))

  // Simulate reconciling > 30m -> Circuit Breaker trips and stays OFF until manual recoverBreaker!
  const stuckTask=l.tx(()=>l.create({title:'超时对账任务',description:'模拟卡住',assignee:'whale'}))
  l.tx(()=>{
    l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,reserved_at,updated_at)
      VALUES('run-stuck',?,'sweep-auto:test:1','reconciling',?,?)`).run(stuckTask.id,'2026-11-24T02:00:00.000Z','2026-11-24T02:00:00.000Z')
    l.begin(stuckTask.id,'run-stuck')
  })
  const breaker=sweep.checkCircuitBreaker()
  assert.equal(breaker.tripped,true)
  assert.equal(sweep.autoStatus().enabled,false)
  assert.throws(()=>sweep.setAutoEnabled(true),{code:'auto_sweep_tripped'})
  // Clean up reconciling state and manually recover
  l.db.prepare("UPDATE task_runs SET state='settled',attribution_mode='exact',tokens=0 WHERE id='run-stuck'").run()
  sweep.recoverBreaker({enableAuto:false})
  assert.equal(sweep.autoStatus().tripped,false)

  // Android OTA Update metadata & streaming APK endpoint verification
  const fakeApkDir=path.join(root,'apk-out')
  fs.mkdirSync(fakeApkDir,{recursive:true})
  const fakeApkBytes=Buffer.from('PK\x03\x04fixture-android-apk-payload-v0.6.0')
  fs.writeFileSync(path.join(fakeApkDir,'app-debug.apk'),fakeApkBytes)
  fs.writeFileSync(path.join(fakeApkDir,'output-metadata.json'),JSON.stringify({
    version:3,
    elements:[{type:'SINGLE',versionCode:11,versionName:'0.6.0',outputFile:'app-debug.apk'}]
  }))
  fs.writeFileSync(path.join(fakeApkDir,'release-notes.txt'),'支持打开应用自动检测新版本并一键在线升级')
  const rel=resolveAndroidRelease({hubRoot:root,apkDir:fakeApkDir})
  assert.equal(rel.version_code,11)
  assert.equal(rel.version_name,'0.6.0')
  assert.equal(rel.size_bytes,fakeApkBytes.length)
  assert.equal(rel.sha256.length,64)
  const pubRel=publicAndroidUpdate({hubRoot:root,apkDir:fakeApkDir})
  assert.equal(pubRel.apk_path,undefined,'公开元数据不暴露本机绝对路径')
  assert.match(pubRel.notes,/一键在线升级/)

  // Quota Reset Event: announced only records; confirmed forces refresh + generates reset sweep + pushes notice!
  const ann=await sweep.recordResetEvent({provider:'antigravity',status:'announced',source_url:'https://example.invalid'})
  assert.equal(ann.refreshed,false)
  assert.equal(refreshCalls,0)
  const conf=await sweep.recordResetEvent({provider:'antigravity',status:'confirmed',effective_at:'2026-11-24T03:10:00Z'})
  assert.equal(conf.refreshed,true)
  assert.equal(refreshCalls,1)
  assert.equal(conf.sweep.kind,'reset')
  assert.ok(notices.some(m=>m.includes('额度重置已确认')))
})

test('网页全功能配对会话：配对一次后免密码建单、派单、巡检确认与 /tasks 浏览器直达',{timeout:20000},async t=>{
  const root=makeRoot(t)
  const s=net.createServer(); s.listen(0,'127.0.0.1'); await once(s,'listening')
  const {port}=s.address(); await new Promise(r=>s.close(r))
  const token=randomBytes(32).toString('hex')
  const project=path.join(root,'sample-project')
  fs.mkdirSync(project)
  fs.writeFileSync(path.join(project,'package.json'),'{}')
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({token,port,projectRoots:[root],tailscaleIp:'',phase2:{sweepEnabled:true}}),{mode:0o600})
  const hub=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{env:{...process.env,HUB_HOME:root},stdio:'ignore'})
  t.after(async()=>{
    if(hub.exitCode===null && !hub.signalCode) {const closed=once(hub,'close'); hub.kill(); await closed}
  })
  const base=`http://127.0.0.1:${port}`
  for(let i=0;i<80;i++) {
    const ok=await fetch(base+'/api/console/me').then(r=>r.ok,()=>false)
    if(ok) break
    await sleep(50)
  }
  // Browser navigation to /tasks returns HTML workbench directly
  const htmlRes=await fetch(base+'/tasks',{headers:{Accept:'text/html,application/xhtml+xml'}})
  assert.equal(htmlRes.status,200)
  assert.match(await htmlRes.text(),/智能体指挥台/)

  // Pair once via /api/console/session -> receive console_exec cookie -> create task without any password field!
  const pairRes=await fetch(base+'/api/console/session',{
    method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify({token})
  })
  assert.equal(pairRes.status,200)
  assert.equal((await pairRes.json()).mode,'exec')
  const cookies=(pairRes.headers.getSetCookie ? pairRes.headers.getSetCookie() : [pairRes.headers.get('set-cookie')||''])
    .map(c=>c.split(';')[0]).join('; ')

  const createdRes=await fetch(base+'/tasks',{
    method:'POST',
    headers:{'Content-Type':'application/json',Origin:base,Cookie:cookies},
    body:JSON.stringify({description:'网页端免密码新建任务测试\n验证全功能工作台',assignee:'alice'})
  })
  assert.equal(createdRes.status,200)
  const created=await createdRes.json()
  assert.equal(created.title,'网页端免密码新建任务测试')
  assert.equal(created.waiting_on,'待启动')

  const projRes=await fetch(base+'/api/projects',{headers:{Cookie:cookies}})
  assert.equal(projRes.status,200)
  const projs=(await projRes.json()).projects
  assert.ok(Array.isArray(projs) && projs.some(p=>p.name==='sample-project' && p.path===fs.realpathSync(project)))
})

test('Raccoon 等供应商账号名大小写差异（raccoon-pu vs Raccoon-pu）精确对账结平且不误报未授权扣费',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())
  const usage=[], keys=new Map()
  const lowerAcc='raccoon-pu-01a1b048-cc77-77e6-93f5-6fab92009ece'
  const upperAcc='Raccoon-pu-01a1b048-cc77-77e6-93f5-6fab92009ece'
  const route={provider:'raccoon',model:'sn-deepseek-v4-1-flash-1017',account:lowerAcc,
    account_id:accountId('raccoon',lowerAcc),kind:'free',token_limit:120000,cost_limit_usd:0}
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890'},()=>{},{
    root,
    source:{usage:()=>usage,snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{
      issue:async id=>{const k='rk_'+id.slice(0,8);keys.set(id,k);return {id:k,key:'sk-r'}},
      revoke:async()=>{}
    },
    executor:async({task,workspace,beforeRequest})=>{
      beforeRequest()
      usage.push({provider:'raccoon',model:'sn-deepseek-v4-1-flash-1017',account:upperAcc,
        requestId:'r1-'+task.run_id,callerKeyId:keys.get(task.run_id),nativeSession:task.run_id,status:200,input:3000,output:200,usd:0})
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'检查完毕\n')
      return {detail:'完成'}
    }
  })
  d.recommend=()=>({candidates:[route],traces:[]})
  const task=l.tx(()=>l.create({title:'大小写对账测试',description:'检查未提交改动',assignee:'whale'}))
  const started=d.start(task.id)
  await d.jobs.get(task.id).done
  assert.equal(d.run(started.run_id).state,'settled')
  assert.equal(d.run(started.run_id).tokens,3200)
  assert.equal(l.task(task.id).status,'待验收')
  assert.equal(d.dashboard().unauthorized_charges,0)
})

test('会员额度制免待对账卡死、上游 503 自动故障切换、结构化飞书告警与双盲父子任务自动接续',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())

  // 1) Verify human-readable Feishu alert problem summarization & structured bullets
  assert.match(summarizeAnomalyProblem('执行中断','Antigravity CLI 退出 3。print timeout after 5m0s with the turn still in progress; the response is partial'),
    /5m0s 超时上限.*退出码 3/)
  assert.match(summarizeAnomalyProblem('执行中断','Codex 未完成（退出 1，转发 1 次，共享池: Service temporarily unavailable）'),
    /服务暂不可用/)

  const feishuAlerts=[]
  const anomaly=new AnomalyNotify(l,{},{
    enabled:true,chatId:'oc_fixture_room',
    credentials:()=>({app_id:'cli_x',app_secret:'sec_x'}),
    request:async(url,opts)=>{
      if(url.includes('tenant_access_token')) return Response.json({code:0,tenant_access_token:'tok'})
      feishuAlerts.push(JSON.parse(JSON.parse(opts.body).content).text)
      return Response.json({code:0,data:{message_id:'om_test'}})
    }
  })

  const usage=[], keys=new Map(), seenBriefs=[]
  const primaryBroken={provider:'codex-pool',model:'gpt-6.2-sol',account:'',account_id:accountId('codex-pool',''),
    kind:'balance',token_limit:120000,cost_limit_usd:2}
  const backupPlus={provider:'codex',model:'gpt-6.2-sol',account:'plus@example.com',account_id:accountId('codex','plus@example.com'),
    kind:'subscription',token_limit:120000,cost_limit_usd:0}
  const dshFree={provider:'raccoon',model:'sn-glm-5-3-flash',account:'u1',account_id:accountId('raccoon','u1'),
    kind:'free',token_limit:120000,cost_limit_usd:0}
  const agyGem={provider:'antigravity',model:'gemini-4-neon-high',account:'u1',account_id:'agy-u1',kind:'agy'}

  let forceAllCodex503=true
  const codexExec=async({task,workspace,brief,route,beforeRequest})=>{
    seenBriefs.push({id:task.id,assignee:task.assignee,provider:route.provider,brief})
    beforeRequest()
    if(forceAllCodex503 || route.provider==='codex-pool') {
      usage.push({provider:route.provider,model:route.model,callerKeyId:keys.get(task.run_id),
        status:503,input:0,output:0,usd:null,err:'共享池: Service temporarily unavailable'})
      return {error:true,upstreamStatus:503,detail:'Codex 未完成（退出 1，转发 1 次）'}
    }
    // Simulate missing usage row in membership mode -> must still settle to 待验收 without hanging in 待对账!
    fs.writeFileSync(path.join(workspace,'REPLY.md'),`Codex 方案完成：${task.title}\n`)
    return {detail:'Codex 已完成'}
  }
  const dshExec=async({task,workspace,brief,beforeRequest})=>{
    seenBriefs.push({id:task.id,assignee:task.assignee,brief})
    beforeRequest()
    const out=task.title.includes('梳理样式') ? '## UI 走查报告正文\n1. 收敛圆角与字号 Token\n2. 统一按钮样式' : `DSH 交付：${task.title}`
    fs.writeFileSync(path.join(workspace,'REPLY.md'),out+'\n')
    return {detail:'DSH 完成'}
  }
  const agyExec=async({task,workspace,brief})=>{
    seenBriefs.push({id:task.id,assignee:task.assignee,brief})
    fs.writeFileSync(path.join(workspace,'REPLY.md'),`Gemini 方案完成：${task.title}\n`)
    return {tokens:888,detail:'agy 已完成'}
  }

  const demoRepo=path.join(root,'demo')
  fs.mkdirSync(demoRepo)
  execFileSync('/usr/bin/git',['init','-b','main',demoRepo])
  execFileSync('/usr/bin/git',['-C',demoRepo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',demoRepo,'config','user.email','test@local'])
  fs.writeFileSync(path.join(demoRepo,'index.js'),'export const x=1\n')
  execFileSync('/usr/bin/git',['-C',demoRepo,'add','.'])
  execFileSync('/usr/bin/git',['-C',demoRepo,'commit','-m','init'])

  let allowBackup=false
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890',phase1:{codexEnabled:true,codexRepositories:[demoRepo]},phase2:{agyEnabled:true,codexFullRouting:true}},()=>{},{
    root,
    anomalyNotify:anomaly,
    source:{usage:()=>usage,snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{
      issue:async id=>{const k='mk_'+randomBytes(4).toString('hex');keys.set(id,k);return {id:k,key:'sk-m'}},
      revoke:async()=>{}
    },
    executor:dshExec,
    codexExecutor:codexExec,
    agyExecutor:agyExec,
    codexHealth:()=>true,
    agyHealth:()=>true,
    codexRoute:()=>primaryBroken,
    agyRoute:()=>agyGem
  })
  d.recommend=role=>role==='codex'
    ? {candidates:allowBackup?[primaryBroken,backupPlus]:[primaryBroken],traces:[]}
    : {candidates:[dshFree],traces:[]}
  const collab=d.collaboration=new Collaboration(l,d,{token:'fixture-secret-token-value-1234567890',phase1:{codexEnabled:true},phase2:{agyEnabled:true}})

  // Case A: 503 with usd:null in membership mode settles straight to 已分派 (NOT stuck in 待对账!) + structured Feishu alert
  const singleFail=l.tx(()=>l.create({title:'测试共享池 503 免待对账',description:'验证不卡死',assignee:'codex',repository:demoRepo}))
  d.start(singleFail.id)
  await d.jobs.get(singleFail.id).done
  await sleep(30)
  const sfTask=l.task(singleFail.id)
  assert.equal(sfTask.status,'已分派','会员额度制下 503 失败直接释放回已分派，严禁卡在待对账')
  assert.equal(sfTask.run_id,null)
  assert.equal(feishuAlerts.length,1)
  assert.match(feishuAlerts[0],/• 任务：#/)
  assert.match(feishuAlerts[0],/• 归属：.*项目 demo/)
  assert.match(feishuAlerts[0],/• 通道：Codex（codex-pool\/gpt-6\.2-sol）/)
  assert.match(feishuAlerts[0],/• 问题简述：.*服务暂不可用/)
  assert.match(feishuAlerts[0],/• 处理责任方：管理员/)

  // Case B: Full parent -> child dual-blind auto_approve pipeline + automatic failover from codex-pool 503 -> codex Plus!
  forceAllCodex503=false
  allowBackup=true
  const parentTask=l.tx(()=>l.create({title:'梳理样式现状出报告',description:'输出 UI 整改报告',assignee:'whale',auto_approve:true}))
  collab.configure(parentTask.id,{blind:true,review:false,sides:['plan-dsh','plan-codex']})
  const childTask=l.tx(()=>l.create({title:'按报告审查评估并开始迭代开发',description:'推进开发',assignee:'whale',depends_on:parentTask.id,auto_approve:true}))
  collab.configure(childTask.id,{blind:true,review:false,sides:['plan-codex','plan-gemini']})

  // Enqueue childTask while parentTask hasn't run yet -> stays waiting_dependency
  d.start(childTask.id)
  assert.equal(d.view(l.task(childTask.id)).waiting_on,'待父任务')

  // Launch parentTask dual-blind plans -> parent plans -> parent merge -> parent main -> approve -> child plans (with parent report!) -> child merge -> child main -> approve!
  collab.launch(parentTask.id,'plan')
  for(let i=0;i<120 && l.task(childTask.id).status!=='已通过';i++) await sleep(30)

  assert.equal(l.task(parentTask.id).status,'已通过','父任务双盲+汇总+主方案应全自动完成并通过')
  assert.equal(l.task(childTask.id).status,'已通过','子任务在父任务完成后应自动启动双盲+汇总+主方案并通过')
  const childGeminiBrief=seenBriefs.find(b=>b.assignee==='gemini-plan')
  assert.ok(childGeminiBrief,'子任务 Gemini 双盲方案已自动执行')
  assert.match(childGeminiBrief.brief,/UI 走查报告正文/,'子任务双盲方案及主方案自动获得前置父任务的交付报告正文')

  // Case C: First DSH free-pool timeout or 429 rejection immediately switches to Magpie auto/deepseek-v4.1-flash!
  const seenDshRoutes=[]
  d.executors.whale=async({task,workspace,route,beforeRequest})=>{
    seenDshRoutes.push(`${route.provider}/${route.model}`)
    beforeRequest()
    if(route.provider!=='auto') {
      return {error:true,detail:'DSH 未完成：dsh: RATE_LIMIT: 429: 免费池暂时受限'}
    }
    usage.push({provider:'workbuddy',model:'deepseek-v4.1-flash',callerKeyId:keys.get(task.run_id),
      requestId:'auto-'+task.run_id,nativeSession:task.run_id,status:200,input:400,output:120,usd:0})
    fs.writeFileSync(path.join(workspace,'REPLY.md'),'已通过 auto/deepseek-v4.1-flash 快速完成\n')
    return {detail:'DSH 完成'}
  }
  const autoFallbackTask=l.tx(()=>l.create({title:'测试免费池被拒切 auto 路由组',description:'验证 auto 切流',assignee:'whale'}))
  d.start(autoFallbackTask.id)
  await d.jobs.get(autoFallbackTask.id).done
  assert.deepEqual(seenDshRoutes,['raccoon/sn-glm-5-3-flash','auto/deepseek-v4.1-flash'])
  assert.equal(l.task(autoFallbackTask.id).status,'待验收')
  assert.equal(d.view(l.task(autoFallbackTask.id)).tokens_known,520)
  assert.equal(d.dashboard().unauthorized_charges,0)
})
