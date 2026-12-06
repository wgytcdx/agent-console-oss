import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {agyWorkspaceActivity,createAgyAuthHealth} from '../src/adapters/agy.mjs'
import {AliceMailbox,hasVerifiedAliceMediaFiles} from '../src/alice.mjs'
import {runTaskReleasePipeline} from '../src/self-iterate.mjs'
import {rankRoutes} from '../src/routing-policy.mjs'
import {taskBudget} from '../src/task-budget.mjs'
import {Gateway} from '../src/gateway.mjs'
import {MagpieSource,normalizeQuotas,scheduleQuotaRefresh} from '../src/magpie-sync.mjs'

function setup(t,services={},phase2={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0110-'))
  for(const dir of ['data','workspaces','logs']) fs.mkdirSync(path.join(root,dir))
  const ledger=new Ledger(root)
  const dispatcher=new Dispatcher(ledger,{phase2},()=>{},{root,...services})
  t.after(()=>{ledger.db.close();fs.rmSync(root,{recursive:true,force:true})})
  const create=({parent_id=null,...fields}={})=>ledger.tx(()=>ledger.create({
    title:'验收任务',description:'验证 v0.11 行为',lead:'alice',assignee:'alice',...fields
  },'admin',parent_id))
  return {ledger,dispatcher,create,root}
}

test('v0.11 #1 暂停任务及其子任务需要显式继续',async t=>{
  const {ledger,dispatcher,create}=setup(t)
  const dependency=create()
  const parent=create()
  const child=create({parent_id:parent.id,depends_on:dependency.id})
  dispatcher.enqueue(child.id,{reason:'waiting_dependency'})
  await dispatcher.stopTask(parent.id,{mode:'pause'})
  assert.equal(dispatcher.isManuallyPaused(child.id),true)
  assert.throws(()=>dispatcher.start(child.id),{status:409,code:'paused'})
  ledger.db.prepare("UPDATE tasks SET status='已通过' WHERE id=?").run(dependency.id)
  dispatcher.onTaskApproved(dependency.id)
  await dispatcher.drainQueue()
  assert.equal(ledger.task(child.id).status,'已分派')
  assert.ok(ledger.db.prepare('SELECT 1 FROM dispatch_queue WHERE task_id=?').get(child.id))
  assert.equal(dispatcher.start(child.id,{resume:true}).status,'执行中')
})

test('v0.11 #1 暂停的双盲父任务不因汇总完成重新启动',async t=>{
  const {ledger,dispatcher,create}=setup(t)
  const parent=create({auto_approve:true})
  const merge=create()
  ledger.db.prepare("UPDATE tasks SET status='待验收' WHERE id=?").run(merge.id)
  await dispatcher.stopTask(parent.id,{mode:'pause'})
  dispatcher.collaboration={link:id=>id===merge.id?{kind:'merge',task_id:parent.id}:null}
  await dispatcher.afterSettled(merge.id)
  assert.equal(ledger.task(parent.id).status,'已分派')
})

test('v0.11 #2 认证探针缓存、认证失败和看板节点状态',t=>{
  let finish
  let calls=0
  const health=createAgyAuthHealth({account:'fixture-account',probe:(_bin,args,options,callback)=>{
    assert.deepEqual(args,['auth','status'])
    assert.equal(options.timeout,4000)
    calls++
    finish=callback
  }})
  const {dispatcher,create}=setup(t,{agyHealth:health}, {agyEnabled:true})
  const task=create({assignee:'gemini'})
  assert.throws(()=>dispatcher.start(task.id),{status:409,code:'AGY_AUTH_UNREADY'})
  finish(null,'fixture-account logged out')
  assert.equal(dispatcher.nodes.macNodeView().agents.antigravity.auth_valid,false)
  assert.equal(calls,1)
  const timeout=createAgyAuthHealth({account:'fixture-account',probe:(_bin,_args,_opts,done)=>done(new Error('timeout'))})
  assert.equal(timeout(),false)
  dispatcher.agyHealth=createAgyAuthHealth({account:'fixture-account',probe:(_bin,_args,_opts,done)=>done(null,'fixture-account')})
  dispatcher.policy=()=>({agyGate:{mode:'local'}})
  dispatcher.source={snapshot:()=>({rows:[],providers:[]}),usage:()=>[]}
  dispatcher.execute=async()=>{}
  assert.equal(dispatcher.start(task.id).status,'执行中')
})

test('v0.11 #2 local 门禁保留快照健康与冷却检查',()=>{
  const row={provider:'antigravity',account_id:'local',availability:'local',healthy:true,windows:[]}
  const snapshot={providers:[],rows:[row]}
  const opts={role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'local'}}}
  assert.ok(rankRoutes(snapshot,[],opts).candidates.length)
  assert.equal(rankRoutes(snapshot,[{provider:'antigravity',model:'gemini-4-neon-high',status:429,ts:new Date().toISOString()}],opts).candidates.length,0)
  row.healthy=false
  assert.equal(rankRoutes(snapshot,[],opts).candidates.length,0)
})

test('Codex 派单可用本机核验替代缺失的 Magpie 额度行',t=>{
  let healthy=true
  let usage=[]
  const snapshot={providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],rows:[]}
  const {dispatcher,create}=setup(t,{codexHealth:()=>healthy,
    source:{snapshot:()=>snapshot,usage:()=>usage}})
  dispatcher.cfg.phase1={codexEnabled:true}
  dispatcher.execute=async()=>{}
  const task=create({assignee:'codex'})

  assert.equal(dispatcher.policy().codexGate.mode,'magpie')
  assert.throws(()=>dispatcher.start(task.id),{code:'BLOCKED_UNVERIFIED_QUOTA'})

  dispatcher.cfg.quotaPolicy={codexGate:{mode:'local'}}
  healthy=false
  assert.throws(()=>dispatcher.start(task.id),{code:'CODEX_CLI_UNAVAILABLE'})
  healthy=true
  usage=[{provider:'codex',model:'gpt-6.2-sol',status:429,ts:new Date().toISOString()}]
  assert.equal(dispatcher.recommend('codex').candidates.length,0)
  usage=[]
  const route=dispatcher.recommend('codex').candidates[0]
  assert.deepEqual([route.provider,route.model,route.kind,route.account_id],['auto','gpt-6.2-sol','auto-group','auto'])
  assert.equal(dispatcher.start(task.id).status,'执行中')
  assert.deepEqual(snapshot.rows,[])
  assert.equal(dispatcher.recommend('codex',snapshot,{},{nodeId:'win'}).code,'BLOCKED_UNVERIFIED_QUOTA')
})

test('magpie-fallback-local: 快照未核实时 agy 本机健康降级放行并留 trace',()=>{
  const snapshot={providers:[],rows:[{provider:'antigravity',account_id:'local',availability:'unknown',healthy:true,windows:[]}]}
  const result=rankRoutes(snapshot,[],{role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.ok(result.candidates.length)
  assert.ok(result.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))
})

test('magpie-fallback-local: Magpie 已有耗尽窗口时不得降级绕过',()=>{
  const snapshot={providers:[],rows:[{provider:'antigravity',account_id:'agy',availability:'verified',healthy:true,windows:[{
    name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:0,
    resets_at_utc:new Date(Date.now()+3600000).toISOString()
  }]}]}
  const result=rankRoutes(snapshot,[],{role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.equal(result.candidates.length,0)
  assert.equal(result.code,'BLOCKED_WINDOW_PROTECTION')
  assert.ok(result.traces.some(trace=>trace.rule==='WINDOW_PROTECTION'))
  assert.ok(!result.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))
})

test('magpie-fallback-local: agy 优先 Magpie 已核实窗口、缺行/占位行降级、保留 429 冷却且不绕过未核实耗尽窗口',t=>{
  const future=new Date(Date.now()+3600000).toISOString()
  const verifiedSnap={providers:[],rows:[{provider:'antigravity',account_id:'agy',account:'user@example.com',availability:'verified',healthy:true,windows:[{
    name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:80,resets_at_utc:future
  }]}]}
  const preferred=rankRoutes(verifiedSnap,[],{role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.ok(preferred.candidates.length)
  assert.ok(!preferred.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))

  const staleExhausted={providers:[],rows:[{provider:'antigravity',account_id:'agy',account:'user@example.com',availability:'stale',healthy:true,windows:[{
    name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:15,resets_at_utc:future
  }]}]}
  const blocked=rankRoutes(staleExhausted,[],{role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.equal(blocked.candidates.length,0)
  assert.equal(blocked.code,'BLOCKED_WINDOW_PROTECTION')

  const placeholderSnap={providers:[],rows:[{provider:'antigravity',account_id:'p',account:'',provider_read_at:null,availability:'unknown',healthy:false,windows:[]}]}
  const fallback=rankRoutes(placeholderSnap,[],{role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.ok(fallback.candidates.length)
  assert.ok(fallback.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))

  const cooling=rankRoutes(placeholderSnap,[{provider:'antigravity',model:'gemini-4-neon-high',status:429,ts:new Date().toISOString()}],
    {role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:{agyGate:{mode:'magpie-fallback-local'}}})
  assert.ok(!cooling.candidates.some(c=>c.model==='gemini-4-neon-high'))

  const emptySnap={providers:[],rows:[]}
  const {dispatcher}=setup(t,{agyHealth:()=>true,source:{snapshot:()=>emptySnap,usage:()=>[]}},{agyEnabled:true})
  dispatcher.cfg.quotaPolicy={agyGate:{mode:'magpie-fallback-local'}}
  const rec=dispatcher.recommend('gemini')
  assert.ok(rec.candidates.length)
  assert.ok(rec.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))
  assert.deepEqual(emptySnap.rows,[])
})

test('magpie-fallback-local: codex 优先 Magpie、未核实或空目录降级、不绕过 WINDOW_PROTECTION 与 429 冷却',t=>{
  let healthy=true
  let usage=[]
  let snapshot={providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],rows:[]}
  const {dispatcher}=setup(t,{codexHealth:()=>healthy,source:{snapshot:()=>snapshot,usage:()=>usage}})
  dispatcher.cfg.phase1={codexEnabled:true}
  dispatcher.cfg.quotaPolicy={codexGate:{mode:'magpie-fallback-local'}}
  const future=new Date(Date.now()+3600000).toISOString()

  // 1) Magpie verified healthy row -> prefer Magpie without fallback trace
  snapshot={
    providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],
    rows:[{provider:'codex',account_id:'c1',account:'pro@example.com',plan:'plus',availability:'verified',healthy:true,windows:[{
      name:'5 hours',pool:'primary',duration_seconds:18000,remaining_pct:70,resets_at_utc:future
    }]}]
  }
  const preferred=dispatcher.recommend('codex')
  assert.equal(preferred.candidates.length,1)
  assert.ok(preferred.traces.some(trace=>trace.rule==='MAGPIE_AUTO_GROUP_DELEGATED'))
  assert.ok(!preferred.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))

  // 2) Magpie verified exhausted row -> hard WINDOW_PROTECTION stop
  snapshot={
    providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],
    rows:[{provider:'codex',account_id:'c1',account:'pro@example.com',plan:'plus',availability:'verified',healthy:true,windows:[{
      name:'5 hours',pool:'primary',duration_seconds:18000,remaining_pct:0,resets_at_utc:future
    }]}]
  }
  const exhausted=dispatcher.recommend('codex')
  assert.equal(exhausted.candidates.length,0)
  assert.equal(exhausted.code,'BLOCKED_WINDOW_PROTECTION')
  assert.ok(exhausted.traces.some(trace=>trace.rule==='WINDOW_PROTECTION'))
  assert.ok(!exhausted.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))

  // 3) Unverified stale exhausted row -> still hard WINDOW_PROTECTION stop
  snapshot={
    providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],
    rows:[{provider:'codex',account_id:'c1',account:'pro@example.com',plan:'plus',availability:'stale',healthy:true,windows:[{
      name:'5 hours',pool:'primary',duration_seconds:18000,remaining_pct:0,resets_at_utc:future
    }]}]
  }
  const staleExhausted=dispatcher.recommend('codex')
  assert.equal(staleExhausted.candidates.length,0)
  assert.equal(staleExhausted.code,'BLOCKED_WINDOW_PROTECTION')

  // 4) Missing rows or completely empty Magpie snapshot -> fallback to local healthy Codex CLI
  snapshot={providers:[],rows:[]}
  const fallback=dispatcher.recommend('codex')
  assert.equal(fallback.candidates.length,1)
  assert.deepEqual([fallback.candidates[0].provider,fallback.candidates[0].model,fallback.candidates[0].kind],['auto','gpt-6.2-sol','auto-group'])
  assert.ok(fallback.traces.some(trace=>trace.rule==='MAGPIE_FALLBACK_LOCAL'))
  assert.deepEqual(snapshot.rows,[])

  // 5) 429 cooldown & unhealthy local CLI still block fallback; Win does not use Mac local fallback
  usage=[{provider:'codex',model:'gpt-6.2-sol',status:429,ts:new Date().toISOString()}]
  assert.equal(dispatcher.recommend('codex').candidates.length,0)
  usage=[]
  healthy=false
  assert.equal(dispatcher.recommend('codex').candidates.length,0)
  healthy=true
  snapshot={providers:[{id:'codex',off:false,models:['gpt-6.2-sol']}],rows:[]}
  assert.equal(dispatcher.recommend('codex',snapshot,{},{nodeId:'win'}).code,'BLOCKED_UNVERIFIED_QUOTA')
})

test('v0.11 #3 额度窗口耗尽时保留队列，恢复后的下一次 reconcile 派发',async t=>{
  const {ledger,dispatcher,create,root}=setup(t)
  const task=create({assignee:'gemini'})
  dispatcher.hasCustomAgy=true
  dispatcher.agyHealth=()=>true
  dispatcher.policy=()=>({agyGate:{mode:'magpie'}})
  const window={name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,
    remaining_pct:19,resets_at_utc:new Date(Date.now()+18000000).toISOString()}
  const row={provider:'antigravity',account_id:'test',account:'test',availability:'verified',healthy:true,windows:[window]}
  dispatcher.source={snapshot:()=>({rows:[row],providers:[]}),usage:()=>[]}
  dispatcher.execute=async()=>{}
  const mailbox=new AliceMailbox(root,ledger,dispatcher)
  assert.throws(()=>dispatcher.start(task.id),{code:'BLOCKED_WINDOW_PROTECTION'})
  const rejects=()=>ledger.events(task.id).filter(event=>event.event==='拒绝派单').length
  for(let i=0;i<3;i++) {
    mailbox.tick()
    await dispatcher.reconcile()
    assert.equal(ledger.db.prepare('SELECT reason FROM dispatch_queue WHERE task_id=?').get(task.id)?.reason,'waiting_quota')
  }
  assert.equal(rejects(),1)
  window.remaining_pct=100
  await dispatcher.reconcile()
  assert.equal(ledger.task(task.id).status,'执行中')
  assert.equal(ledger.db.prepare('SELECT 1 FROM dispatch_queue WHERE task_id=?').get(task.id),undefined)
})

test('v0.11 #4 审查、裁决和 packet 异常留痕后仍清理队列',async t=>{
  const {ledger,dispatcher,create}=setup(t)
  const task=create({auto_approve:true})
  const job=create()
  ledger.db.prepare("UPDATE tasks SET status='待验收' WHERE id IN (?,?)").run(task.id,job.id)
  let drains=0
  dispatcher.drainQueue=async()=>{drains++}
  let link=null
  dispatcher.collaboration={
    link:()=>link,option:()=>({review:true}),verdict:()=>null,
    launch:()=>{throw Object.assign(new Error('packet 超限'),{code:'PACKET_LIMIT'})},
    applyArbiter:()=>{throw Object.assign(new Error('裁判 JSON 无效'),{code:'invalid_arbiter_verdict'})}
  }
  await dispatcher.afterSettled(task.id)
  link={kind:'arbiter',task_id:task.id,arbiter_auto:true}
  await dispatcher.afterSettled(job.id)
  link={kind:'review',task_id:task.id}
  await dispatcher.afterSettled(job.id)
  const events=ledger.events(task.id)
  assert.ok(events.some(event=>event.event==='自动流水线异常' && event.detail.includes('PACKET_LIMIT')))
  assert.ok(events.some(event=>event.event==='自动流水线异常' && event.detail.includes('invalid_arbiter_verdict')))
  assert.ok(events.some(event=>event.event==='审查格式异常'))
  assert.equal(drains,3)
})

test('v0.11 #5 仅验收跳过发布钩子，发布前置异常落 failed 和事件',async t=>{
  const {ledger,dispatcher,create,root}=setup(t)
  const task=create()
  ledger.db.prepare("UPDATE tasks SET status='待验收' WHERE id=?").run(task.id)
  dispatcher.onTaskApprovedHook=()=>assert.fail('仅验收不应调用发布')
  dispatcher.review(task.id,'approve','通过','admin',{autoRelease:false})
  const result=await runTaskReleasePipeline(ledger,dispatcher,task.id,{hubRoot:path.join(root,'absent')})
  assert.equal(result.ok,false)
  assert.equal(ledger.task(task.id).spec.release.state,'failed')
  assert.ok(ledger.events(task.id).some(event=>event.event==='自动发布异常'))
})

test('v0.11 F2/F3 子任务文档通过父任务传入后续任务工作区',t=>{
  const {ledger,dispatcher,create,root}=setup(t)
  const parent=create(), child=create({parent_id:parent.id})
  const document='交付正文'.repeat(7500)
  const outputs=path.join(root,'workspaces',child.id,'outputs')
  fs.mkdirSync(outputs,{recursive:true})
  fs.writeFileSync(path.join(outputs,'review-gemini.md'),document)
  ledger.db.prepare("UPDATE tasks SET status='待验收',artifacts=? WHERE id=?").run(JSON.stringify(['outputs/review-gemini.md']),child.id)
  ledger.tx(()=>ledger.review(child.id,'approve','通过'))
  assert.equal(ledger.task(parent.id).status,'待验收')
  dispatcher.review(parent.id,'approve','通过')
  assert.ok(ledger.task(parent.id).artifacts.some(name=>name.endsWith('/outputs/review-gemini.md')))
  const next=create({depends_on:parent.id})
  dispatcher.start(next.id)
  const workspace=path.join(root,'workspaces',next.id)
  const [file]=fs.readdirSync(path.join(workspace,'inputs'))
  assert.ok(file.startsWith(child.id.slice(0,8)))
  assert.equal(fs.readFileSync(path.join(workspace,'inputs',file),'utf8'),document)
  const brief=fs.readFileSync(path.join(workspace,'TASK.md'),'utf8')
  assert.ok(brief.includes('inputs/'+file))
  assert.ok(brief.includes(document))
})

test('v0.11 #5 / F1 看板确认目标仓库，并预填前置依赖任务',()=>{
  const source=fs.readFileSync(new URL('../src/dashboard/dashboard.js',import.meta.url),'utf8')
  const elements=new Map()
  const get=id=>{
    if(!elements.has(id)) elements.set(id,{value:'',options:[],append(option){this.options.push(option)},focus(){},classList:{add(){}}})
    return elements.get(id)
  }
  let confirmation
  const context=vm.createContext({
    get,authMode:'exec',openConfirm:value=>{confirmation=value},make:()=>({}),
    populateDependsSelect(){},toggleComposer(){},saveComposerDraft(){}
  })
  for(const [start,end] of [['function approveTask','function populateDependsSelect'],
    ['function openDeriveComposer',"get('quick-create').addEventListener"]]) {
    vm.runInContext(source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start))),context)
  }
  const payloads=[]
  context.approveTask({},'通过',body=>payloads.push(body))
  assert.equal(payloads.length,1)
  context.approveTask({auto_release_target:{repository:'/repo/agent-console',branch:'main'}},'通过',body=>payloads.push(body))
  assert.match(confirmation.meta,/agent-console.*main/)
  assert.equal(payloads.length,1)
  confirmation.onAlternate()
  assert.equal(payloads.at(-1).auto_release,false)
  context.openDeriveComposer('abcdefgh123',{title:'原任务',conclusion:'可复用结论'})
  assert.equal(get('c-depends').value,'abcdefgh123')
  assert.equal(get('c-title').value,'后续：原任务')
  assert.match(get('c-desc').value,/可复用结论/)
  assert.match(source,/'据此新建任务'/)
  assert.match(source,/depends_on:get\('c-depends'\).value/)
})

test('v0.11 #7 远端协同拦截假图片、截断和硬链，允许有效 PNG 和 MP4',async t=>{
  const {ledger,dispatcher,create,root}=setup(t)
  const validPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64')
  const task=create({task_type:'image'})
  dispatcher.start(task.id)
  const out=path.join(root,'workspaces',task.id,'outputs')
  fs.mkdirSync(out,{recursive:true})
  const candidate=path.join(out,'fake.png')
  const review=()=>dispatcher.review(task.id,'approve','通过')
  for(const content of ['renamed text',validPng.subarray(0,32)]) {
    fs.writeFileSync(candidate,content)
    assert.throws(()=>dispatcher.submitAlice(task.id),{code:'alice_missing_artifacts'})
    assert.throws(()=>dispatcher.acceptAliceReceipt({task_id:task.id,body:'提交'}),{code:'alice_missing_artifacts'})
    ledger.db.prepare("UPDATE tasks SET status='待验收',artifacts=? WHERE id=?").run(JSON.stringify(['outputs/fake.png']),task.id)
    assert.throws(review,{code:'alice_missing_artifacts'})
    ledger.db.prepare("UPDATE tasks SET status='执行中' WHERE id=?").run(task.id)
  }
  fs.unlinkSync(candidate)
  const original=path.join(root,'outside.png')
  fs.writeFileSync(original,validPng)
  fs.linkSync(original,candidate)
  assert.equal(hasVerifiedAliceMediaFiles(root,task.id),false)
  fs.unlinkSync(candidate)
  fs.symlinkSync(root,path.join(out,'external'))
  assert.equal(hasVerifiedAliceMediaFiles(root,task.id,['outputs/external/outside.png']),false)
  fs.writeFileSync(candidate,validPng)
  assert.equal(dispatcher.submitAlice(task.id).status,'待验收')
  assert.equal(review().status,'已通过')
  const video=create({task_type:'video'})
  dispatcher.start(video.id)
  const videoOut=path.join(root,'workspaces',video.id,'outputs')
  fs.mkdirSync(videoOut,{recursive:true})
  fs.writeFileSync(path.join(videoOut,'movie.mp4'),Buffer.from('000000186674797069736f6d0000020069736f6d6d703431','hex'))
  assert.equal(dispatcher.submitAlice(video.id).status,'待验收')
  await dispatcher.drainQueue()
})

test('v0.11 #8 只读 idle 忽略源仓写入，任务预算控制 Key 生命周期',async t=>{
  const {root}=setup(t)
  const repo=path.join(root,'repo'), workspace=path.join(root,'workspaces')
  fs.mkdirSync(repo)
  const check=readOnly=>agyWorkspaceActivity({readOnly,realWorkspace:workspace,realTarget:repo})
  const before=check(true)
  fs.writeFileSync(path.join(repo,'changed'),'external')
  const future=new Date(Date.now()+60000)
  fs.utimesSync(repo,future,future)
  assert.equal(check(true),before)
  assert.ok(check(false)>before)
  assert.deepEqual(taskBudget({assignee:'gemini-plan'}),{readOnly:true,maxCeilingMs:3600000,idleTimeoutMs:900000})
  assert.equal(taskBudget({assignee:'codex'}).maxCeilingMs,3*3600000)
  assert.equal(taskBudget({assignee:'whale'}).maxCeilingMs,4*3600000)
  assert.equal(taskBudget({assignee:'codex',spec:{timeout_ms:5*3600000}}).maxCeilingMs,5*3600000)
  const gateway=new Gateway()
  let args
  gateway.command=async(command,...rest)=>{
    if(command!=='issue') return ''
    args=rest
    return JSON.stringify({id:'abcdef1234567890',key:'synthetic',name:'run:test',models:['auto/model'],
      limit:{tokens:120000,cost:1},expires:new Date(Date.now()+185*60000).toISOString()})
  }
  const key=await gateway.issue('test',{provider:'auto',model:'model'},{timeoutMs:3*3600000})
  assert.deepEqual(args.slice(0,2),['--ttl','185m'])
  assert.ok(key.expiresAt)
  const source=fs.readFileSync(new URL('../src/dashboard/dashboard.js',import.meta.url),'utf8')
  assert.match(source,/duration_seconds>3600.*tag\('长耗时','warn'\)/)
})

test('v0.11 #9 数据读数与同步时间分开，后台刷新无需客户端',async t=>{
  const observed=new Date(Date.now()-120000).toISOString()
  const reset=new Date(Date.now()+3600000).toISOString()
  const snapshot=normalizeQuotas({
    providers:{providers:[{id:'antigravity',models:[]}]},
    quotas:{'antigravity/test':{quota:{provider:'antigravity',readAt:observed,windows:[{name:'5 hours',used:90,resetsAt:reset}]}}}
  })
  assert.equal(snapshot.provider_read_at,observed)
  assert.notEqual(snapshot.collected_at,observed)
  const {dispatcher,create,root}=setup(t,{source:{snapshot:()=>snapshot}})
  const source=new MagpieSource(root)
  source.snapshot=()=>snapshot
  assert.equal(source.publicSnapshot({}).provider_read_at,observed)
  const task=create({assignee:'gemini'})
  assert.match(dispatcher.quotaWaitingDetail(task),/读数.*UTC\+8.*重置.*UTC\+8/)
  let timer, watchdog
  try {
    await new Promise((resolve,reject)=>{
      timer=scheduleQuotaRefresh({refresh:resolve},{intervalMs:5})
      watchdog=setTimeout(()=>reject(new Error('后台刷新未运行')),500)
    })
  } finally {clearInterval(timer);clearTimeout(watchdog)}
})
