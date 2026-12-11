import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomBytes,randomUUID} from 'node:crypto'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {FeishuNotify} from '../src/feishu-notify.mjs'
import {Sweep,collectQuotaHints} from '../src/sweep.mjs'
import {accountId,normalizeQuotas} from '../src/magpie-sync.mjs'
import {rankRoutes} from '../src/routing-policy.mjs'
import {defaultPolicy} from '../src/quota-policy.mjs'
import {agyRun,parseAgyOutput} from '../src/adapters/agy.mjs'
import {grokRun} from '../src/adapters/grok.mjs'
import {execFileSync} from 'node:child_process'
import {createAssetTestLedger} from './fixtures/external-assets.mjs'

function fixture(t,options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase2-hub-'))
  for(const dir of ['data','logs','workspaces']) fs.mkdirSync(path.join(root,dir))
  const l=createAssetTestLedger(root)
  t.after(()=>{l.db.close();fs.rmSync(root,{recursive:true,force:true})})
  const cfg={token:'fixture-known-hub-credential',phase1:{codexEnabled:true}}
  const d=new Dispatcher(l,cfg,()=>{},{root,...options})
  const collaboration=d.collaboration=new Collaboration(l,d,cfg)
  const create=(assignee='alice')=>l.tx(()=>l.create({title:'样例',description:'检查任务说明',lead:'alice',assignee,
    acceptance_criteria:'核对样例交付'}))
  return {l,d,root,create,collaboration}
}

test('Grok 直接调用，无网关键或用量入账，CLI 失败后可重试',async t=>{
  let failOnce=true
  const gateway={issue:()=>assert.fail('Grok 不应调用 Magpie')}, seen=[]
  const f=fixture(t,{gateway,grokExecutor:async ({workspace,key})=>{
    seen.push(key)
    if(failOnce) {failOnce=false;return {error:true,detail:'Grok CLI 退出 1。模拟上游不可用'}}
    fs.writeFileSync(path.join(workspace,'REPLY.md'),'合成 Grok 输出')
    return {detail:'完成'}
  }})
  const task=f.create('grok')
  for(const expected of ['已分派','待验收']) {
    const launched=f.d.start(task.id)
    await f.d.jobs.get(task.id).done
    assert.equal(f.l.task(task.id).status,expected)
    const run=f.d.run(launched.run_id)
    assert.equal(run.provider,'grok')
    assert.equal(run.gateway_key_id,null)
    assert.equal(run.request_count,0)
    assert.equal(run.tokens,null)
    assert.equal(run.state,'settled')
  }
  assert.deepEqual(seen,[undefined,undefined])
  assert.equal(f.l.db.prepare('SELECT count(*) AS n FROM usage_entries').get().n,0)
  assert.ok(f.l.events(task.id).some(event=>event.event==='执行中断' && event.detail.includes('模拟上游不可用')))
  const interrupted=f.create('grok'),run=randomUUID()
  f.l.tx(()=>{
    f.l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,reserved_at,updated_at)
      VALUES(?,?,?,'launched','grok',?,?)`).run(run,interrupted.id,'fixture','2026-11-23','2026-11-23')
    f.l.begin(interrupted.id,run)
  })
  await f.d.recover()
  assert.equal(f.l.task(interrupted.id).status,'已分派')
  assert.equal(f.d.run(run).state,'settled')
})

test('Grok CLI 失败诊断保留原因并脱敏',async t=>{
  const f=fixture(t), executable=path.join(f.root,'grok-fixture')
  fs.writeFileSync(executable,'#!/bin/sh\nprintf "%s\\n" "HTTP 503 xai-fixture-should-not-be-visible" >&2\nexit 3\n',{mode:0o700})
  const result=await grokRun({task:{run_id:randomUUID()},workspace:f.root,brief:'测试',signal:AbortSignal.timeout(4000)},executable)
  assert.match(result.detail,/退出 3.*HTTP 503.*已隐藏/)
  assert.ok(!result.detail.includes('should-not-be-visible'))
  assert.equal(result.error,true)
})

test('双盲与审查逐任务默认关闭，独立生成、汇总、二审阻塞和裁决绑定交付',async t=>{
  const usage=[], keys=new Map(), prompts=[], revoked=[]
  const route=(provider,model)=>({provider,model,account:'fixture',account_id:accountId(provider,'fixture'),
    kind:provider==='codex'?'codex-free':'free',token_limit:120000,cost_limit_usd:0})
  const codex=route('codex','gpt-6-luna'),dsh=route('codearts','deepseek-flash')
  const gateway={
    issue:async id=>{
      const key=randomBytes(8).toString('hex')
      keys.set(id,key)
      return {id:key,key:'fixture-key'}
    },
    revoke:async key=>revoked.push(key)
  }
  const executor=async ({task,workspace,brief,beforeRequest,route})=>{
    prompts.push({assignee:task.assignee,brief})
    beforeRequest()
    usage.push({provider:route.provider,model:route.model,account:'fixture',requestId:task.run_id,callerKeyId:keys.get(task.run_id),
      status:200,input:10,output:3,nativeSession:task.run_id})
    const text=task.assignee==='codex-review'?JSON.stringify({blockers:['可复现阻断'],suggestions:['补充记录']}):
      task.assignee==='codex-plan'?'Codex 独立输出':task.title.startsWith('双盲方案汇总')?'DSH 汇总输出':'DSH 独立输出'
    fs.writeFileSync(path.join(workspace,'REPLY.md'),text)
    return {detail:'合成回执'}
  }
  const f=fixture(t,{source:{usage:()=>usage},gateway,executor,codexExecutor:executor,codexRoute:()=>codex})
  f.d.recommend=()=>({candidates:[dsh],traces:[]})
  const normal=f.create()
  assert.equal(f.collaboration.view(normal.id).blind,false)
  assert.equal(f.collaboration.view(normal.id).review,false)
  assert.throws(()=>f.collaboration.launch(normal.id,'plan'),{code:'collaboration_disabled'})
  f.d.start(normal.id)
  f.d.submitAlice(normal.id)
  assert.equal(f.d.review(normal.id,'approve','').status,'已通过')

  const task=f.create('dsh'), id=task.id
  f.collaboration.configure(id,{blind:true,review:true})
  assert.throws(()=>f.d.start(id),{code:'collaboration_plan_pending'})
  const plans=f.collaboration.launch(id,'plan')
  await Promise.all(plans.jobs.map(job=>f.d.jobs.get(job.id).done))
  assert.equal(prompts.length,2)
  for(const {brief} of prompts) assert.doesNotMatch(brief,/Codex 独立输出|DSH 独立输出/)
  assert.equal(f.collaboration.launch(id,'plan').jobs.length,2)
  const merged=f.collaboration.launch(id,'merge').jobs.find(j=>j.kind==='merge')
  await f.d.jobs.get(merged.id).done
  assert.match(prompts[2].brief,/DSH 独立输出[\s\S]*Codex 独立输出/)
  f.d.start(id)
  await f.d.jobs.get(id).done
  assert.match(prompts[3].brief,/DSH 汇总输出/)
  assert.throws(()=>f.d.review(id,'approve',''),{code:'collaboration_review_pending'})
  for(const round of [1,2]) {
    const review=f.collaboration.launch(id,'review','已运行 npm test').jobs.find(j=>j.kind==='review' && j.round===round)
    await f.d.jobs.get(review.id).done
  }
  assert.equal(f.d.view(f.l.task(id)).collaboration_state,'阻塞待裁决')
  assert.throws(()=>f.collaboration.launch(id,'review','无需第三轮'),{code:'collaboration_decision_required'})
  assert.throws(()=>f.d.review(id,'approve',''),{code:'collaboration_decision_required'})
  f.collaboration.resolve(id,{note:'人工接受该取舍',checks:'检查通过'})
  const file=path.join(f.root,'workspaces',id,'REPLY.md')
  fs.appendFileSync(file,'审查后内容发生变化')
  assert.throws(()=>f.d.review(id,'approve',''),{code:'collaboration_decision_required'})
  f.collaboration.resolve(id,{note:'变更后复核',checks:'已重跑受影响检查'})
  assert.equal(f.d.review(id,'approve','').status,'已通过')
  assert.equal(revoked.length,6)
})

test('飞书巡检提醒按巡检 ID 去重，失败重试保留原消息和有限窗口',async t=>{
  const f=fixture(t)
  f.create('codex')
  f.d.codexRoute=()=>({provider:'codex',model:'fixture'})
  const sweep=new Sweep(f.l,f.d,{})
  sweep.poll()
  const {sweep:run}=sweep.latest()
  let now=10000000, error=true
  const sent=[]
  const post=async(url,opts)=>{
    const data=JSON.parse(opts.body)
    if(url.includes('tenant_access_token')) return Response.json({code:0,tenant_access_token:'fixture-tenant'})
    sent.push({url,data})
    if(error) throw new Error('模拟超时')
    return Response.json({code:0,data:{message_id:'fixture-message'}})
  }
  const make=()=>new FeishuNotify(f.l.db,'ou_fixture_recipient',{request:post,clock:()=>now,
    credentials:()=>({app_id:'fixture-id',app_secret:'fixture-secret'})})
  await assert.rejects(make().notify(run),/模拟超时/)
  assert.equal(await make().notify(run),false)
  now+=60000
  error=false
  assert.equal(await make().notify({...run,items:[...run.items,...run.items]}),true)
  assert.equal(await make().notify(run),false)
  assert.deepEqual(sent[0],sent[1])
  assert.equal(sent[0].data.uuid,run.id)
  assert.match(sent[0].data.content,/1 项派单建议/)
  assert.ok(!sent[0].data.content.includes('样例'))
  const second={...run,id:randomUUID()}
  f.l.db.prepare('INSERT INTO sweep_runs VALUES(?,?,?,?)').run(second.id,'2099-12-31',run.created_at,'[]')
  error=true
  await assert.rejects(make().notify(second),/模拟超时/)
  now+=46*60000
  assert.equal(await make().notify(second),false)
})

test('agy-cli 双角色（Gemini 与 Claude）分窗门禁、精确计量入账、串行锁与失败脱敏',async t=>{
  const date=new Date('2026-11-23T09:00:00Z'), readAt='2026-11-23T08:50:00Z'
  const snap=normalizeQuotas({
    providers:{providers:[{id:'codex-pool',name:'共享池',models:['gpt-6.2-sol'],off:false},
      {id:'codex',name:'codex',models:['gpt-6.2-sol','gpt-6.2-astra','gpt-6-luna'],off:false}]},
    quotas:{
      'antigravity/pro@example.com':{quota:{provider:'antigravity',plan:'Google AI Pro',readAt,windows:[
        {name:'Gemini · 5 hours',used:85,resetsAt:'2026-11-23T13:50:00Z'},
        {name:'Gemini · 7 days',used:40,resetsAt:'2026-11-29T08:50:00Z'},
        {name:'Claude & GPT · 5 hours',used:0,resetsAt:'2026-11-23T13:50:00Z'},
        {name:'Claude & GPT · 7 days',used:0,resetsAt:'2026-11-29T08:50:00Z'}
      ]}},
      'codex-pool/balance hidden':{quota:{provider:'codex-pool',readAt,windows:[],balance:'$14.53'}},
      'codex/plus@example.com':{quota:{provider:'codex',plan:'plus',readAt,windows:[
        {name:'5 hours',used:10,resetsAt:'2026-11-23T13:50:00Z'},
        {name:'7 days',used:25,resetsAt:'2026-11-26T08:50:00Z'},
        {name:'Image generation',used:0}
      ]}}
    }
  },date)
  // Gemini 5h window is 15% (<20%), so gemini is blocked while claude (100% after 16:00 CST) upgrades to opus!
  const geminiBlocked=rankRoutes(snap,[],{date,role:'gemini',admissions:['gemini:antigravity'],guards:{agyCli:true},policy:defaultPolicy})
  assert.equal(geminiBlocked.candidates.length,0)
  assert.equal(geminiBlocked.code,'BLOCKED_WINDOW_PROTECTION')
  const claudeRanked=rankRoutes(snap,[],{date,role:'claude',admissions:['claude:antigravity'],guards:{agyCli:true},policy:defaultPolicy})
  assert.equal(claudeRanked.candidates[0].model,'claude-opus-5-5-high')
  // Explicit multi-tier policy still supports balance + upgrade ranking in rankRoutes engine
  const multiCodexPolicy={roleModels:{codex:[
    {provider:'codex-pool',model:'gpt-6.2-sol',kind:'balance',token_limit:600000,cost_limit_usd:2},
    {provider:'codex',model:'gpt-6.2-sol',kind:'subscription',token_limit:600000,cost_limit_usd:0},
    {provider:'codex',model:'gpt-6.2-astra',kind:'subscription',upgrade:true,token_limit:600000,cost_limit_usd:0}
  ]}}
  const codexRanked=rankRoutes(snap,[],{date,role:'codex',admissions:['codex:codex-pool','codex:codex'],
    guards:{hardCost:true,noOverage:true,noReset:true},policy:multiCodexPolicy})
  assert.deepEqual(codexRanked.candidates.map(c=>`${c.provider}/${c.model}`),[
    'codex-pool/gpt-6.2-sol','codex/gpt-6.2-astra','codex/gpt-6.2-sol'
  ])
  assert.equal(codexRanked.candidates[1].effort,'xhigh')
  // Production defaultPolicy routes Codex via Magpie auto/gpt-6.2-sol routing group
  const prodCodex=rankRoutes(snap,[],{date,role:'codex',admissions:['codex:codex-pool','codex:codex'],
    guards:{hardCost:true,noOverage:true,noReset:true},policy:defaultPolicy})
  assert.deepEqual(prodCodex.candidates.map(c=>`${c.provider}/${c.model}`),['auto/gpt-6.2-sol'])

  // Lift Gemini 5h window to 90% and verify agyRun adapter modes, token attribution, and redaction
  snap.rows.find(r=>r.provider==='antigravity').windows.find(w=>w.name==='Gemini · 5 hours').remaining_pct=90
  const f=fixture(t)
  const fakeAgy=path.join(f.root,'agy-fixture')
  fs.writeFileSync(fakeAgy,`#!/bin/sh
if echo "$@" | grep -q -- "--mode plan"; then
  if echo "$@" | grep -q -- "--disable-slash-commands"; then exit 9; fi
  printf '%s\\n' '{"conversation_id":"c1","status":"SUCCESS","response":"PLAN_OK","usage":{"total_tokens":321}}'
  exit 0
fi
if echo "$@" | grep -q -- "FAIL_CASE"; then
  printf '%s\\n' "OAuth error ${['ya29','secret_oauth_token_12345'].join('.')}" >&2
  exit 2
fi
printf '%s\\n' '{"conversation_id":"c2","status":"SUCCESS","response":"WORK_OK","usage":{"total_tokens":654}}'
`,{mode:0o700})
  const wsPlan=path.join(f.root,'ws-plan'), wsWork=path.join(f.root,'ws-work')
  for(const dir of [wsPlan,wsWork]) fs.mkdirSync(dir,{recursive:true})
  const planRes=await agyRun({task:{assignee:'claude-plan'},cwd:wsPlan,workspace:wsPlan,brief:'方案简报',
    route:{provider:'antigravity',model:'claude-opus-5-5-high'},signal:AbortSignal.timeout(4000)},fakeAgy)
  assert.equal(planRes.error,undefined,planRes.detail)
  assert.equal(planRes.tokens,321)
  assert.equal(fs.readFileSync(path.join(wsPlan,'REPLY.md'),'utf8').trim(),'PLAN_OK')

  // Verify stream-json multi-step parsing & Turn-1 incomplete preamble rejection
  const streamOut=[
    JSON.stringify({event:'init',conversation_id:'conv-stream-1'}),
    JSON.stringify({event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'agent_response',text_delta:'正在检查当前工作区…',usage:{total_tokens:100}}}),
    JSON.stringify({event:'step_update',step_update:{step_index:2,state:'DONE',step_type:'tool',tool_name:'read_file',tool_info:{name:'read_file',parameters:{Path:'/tmp/a.js'}}}}),
    JSON.stringify({event:'step_update',step_update:{step_index:3,state:'DONE',step_type:'agent_response',text_delta:'## 完整审查结论\n\n接口、安全与性能均已核查完毕。',usage:{total_tokens:450}}}),
    JSON.stringify({event:'result',result:{conversation_id:'conv-stream-1',status:'SUCCESS',response:'## 完整审查结论\n\n接口、安全与性能均已核查完毕。',usage:{total_tokens:550}}})
  ].join('\n')
  const streamParsed=parseAgyOutput(streamOut,{readOnly:true})
  assert.match(streamParsed.response,/完整审查结论/)
  assert.equal(streamParsed.usage.total_tokens,550)

  const fakeTruncatedAgy=path.join(f.root,'agy-truncated')
  fs.writeFileSync(fakeTruncatedAgy,`#!/bin/sh
printf '%s\\n' '{"conversation_id":"c-trunc","status":"SUCCESS","response":"正在检查当前工作区的 Git 分支状态，以定位代码。","usage":{"total_tokens":110}}'
exit 0
`,{mode:0o700})
  const wsTrunc=path.join(f.root,'ws-trunc'); fs.mkdirSync(wsTrunc,{recursive:true})
  const truncRes=await agyRun({task:{assignee:'gemini-plan'},cwd:wsTrunc,workspace:wsTrunc,brief:'方案简报',
    route:{provider:'antigravity',model:'gemini-4-neon-xhigh'},signal:AbortSignal.timeout(4000)},fakeTruncatedAgy)
  assert.equal(truncRes.error,true,'首轮未完成的前置提示不得误判为最终方案')
  const failRes=await agyRun({task:{assignee:'gemini'},cwd:wsWork,workspace:wsWork,brief:'FAIL_CASE',
    route:{provider:'antigravity',model:'gemini-4-neon-xhigh'},signal:AbortSignal.timeout(4000)},fakeAgy)
  assert.equal(failRes.error,true)
  assert.doesNotMatch(failRes.detail,/secret_oauth_token/)
  assert.match(failRes.detail,/已隐藏/)

  // Verify Dispatcher end-to-end for claude & gemini + v2.2 pool concurrency (default 2) & queue drain
  let releaseFirst
  const hold=new Promise(resolve=>{releaseFirst=resolve})
  const hub=fixture(t,{
    source:{snapshot:()=>snap,publicSnapshot:()=>snap,usage:()=>[]},
    gateway:{issue:()=>assert.fail('agy 不应签发 Magpie 网关键')},
    agyHealth:()=>true,
    agyRoute:role=>rankRoutes(snap,[],{date,role,admissions:[role+':antigravity'],guards:{agyCli:true}}).candidates[0],
    agyExecutor:async ({task,workspace,route})=>{
      if(task.assignee==='claude') await hold
      fs.writeFileSync(path.join(workspace,'REPLY.md'),route.model)
      return {tokens:512,detail:`agy (${route.model}) 已完成，tokens=512`}
    }
  })
  const claudeTask=hub.create('claude'), geminiTask=hub.create('gemini'), thirdTask=hub.create('claude')
  const startedClaude=hub.d.start(claudeTask.id)
  const startedGemini=hub.d.start(geminiTask.id)
  assert.equal(startedGemini.status,'执行中')
  await hub.d.jobs.get(geminiTask.id).done
  assert.equal(hub.l.task(geminiTask.id).status,'待验收')
  assert.equal(hub.d.run(startedGemini.run_id).model,'gemini-4-neon-xhigh')
  // Test queueing when poolConcurrency is 1
  hub.d.cfg.poolConcurrency={antigravity:1}
  const queued=hub.d.start(thirdTask.id)
  assert.equal(queued.status,'已分派')
  assert.equal(queued.waiting_on,'排队中')
  releaseFirst()
  await hub.d.jobs.get(claudeTask.id).done
  await hub.d.drainQueue()
  if(hub.d.jobs.get(thirdTask.id)) await hub.d.jobs.get(thirdTask.id).done
  assert.equal(hub.l.task(claudeTask.id).status,'待验收')
  assert.equal(hub.l.task(claudeTask.id).tokens_used,512)
  assert.equal(hub.d.run(startedClaude.run_id).attribution_mode,'exact')
  assert.equal(hub.l.task(thirdTask.id).status,'待验收')
  assert.equal(hub.l.quotas().find(q=>q.id==='claude').used,1024)
})

test('双盲支持自定义角色组合（Codex + Claude）且超 21000 字 Git 变更自动切换只读 Worktree 审查',async t=>{
  const repo=fs.mkdtempSync(path.join(os.tmpdir(),'phase2-repo-'))
  t.after(()=>fs.rmSync(repo,{recursive:true,force:true}))
  execFileSync('/usr/bin/git',['init','-b','main',repo])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.email','test@example.com'])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.name','Test'])
  fs.writeFileSync(path.join(repo,'index.js'),'export const v = 1\n')
  execFileSync('/usr/bin/git',['-C',repo,'add','.'])
  execFileSync('/usr/bin/git',['-C',repo,'commit','-m','init'])

  const usage=[], keys=new Map(), seenCwd=[]
  const gateway={
    issue:async id=>{const k=randomBytes(8).toString('hex');keys.set(id,k);return {id:k,key:'fixture-key'}},
    revoke:async ()=>{}
  }
  const codexRoute={provider:'codex-pool',model:'gpt-6.2-sol',account:'',account_id:accountId('codex-pool',''),
    kind:'balance',token_limit:120000,cost_limit_usd:2}
  const claudeRoute={provider:'antigravity',model:'claude-opus-5-5-high',account:'pro',account_id:'agy-pro',kind:'agy'}
  const dshRoute={provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'ok',account_id:accountId('codearts','ok'),
    kind:'free',token_limit:120000,cost_limit_usd:2}

  const executor=async ({task,cwd,workspace,beforeRequest,route})=>{
    seenCwd.push({assignee:task.assignee,cwd})
    if(route.provider!=='antigravity') {
      beforeRequest()
      // Simulate codex-pool usage row without providerAccount
      usage.push({provider:route.provider,model:route.model,account:route.account || undefined,
        requestId:task.run_id,callerKeyId:keys.get(task.run_id),status:200,input:20,output:10,nativeSession:task.run_id})
    }
    if(task.assignee==='dsh' && task.repository) {
      fs.writeFileSync(path.join(cwd,'large.txt'),'变更行内容_'.repeat(4000)+'\n')
    }
    const reply=task.assignee==='codex-review' ? JSON.stringify({blockers:[],suggestions:['结构清晰']}) :
      task.assignee==='claude-plan' ? 'Claude 视觉架构方案' :
      task.assignee==='codex-plan' ? 'Codex 后端接口方案' : 'DSH 汇总与交付'
    fs.writeFileSync(path.join(workspace,'REPLY.md'),reply)
    return {tokens:route.provider==='antigravity'?200:undefined,detail:'完成'}
  }
  const f=fixture(t,{
    source:{usage:()=>usage,publicSnapshot:()=>({rows:[]}),snapshot:()=>({rows:[]})},
    gateway,executor,codexExecutor:executor,agyExecutor:executor,
    codexRoute:()=>codexRoute,agyRoute:()=>claudeRoute
  })
  f.d.recommend=()=>({candidates:[dshRoute],traces:[]})
  const task=f.l.tx(()=>f.l.create({title:'大仓库改造',description:'前后端联动',lead:'whale',assignee:'dsh',
    acceptance_criteria:'通过审查',repository:repo}))
  const configured=f.collaboration.configure(task.id,{blind:true,review:true,sides:['plan-codex','plan-claude']})
  assert.deepEqual(configured.sides,['plan-codex','plan-claude'])
  const plans=f.collaboration.launch(task.id,'plan')
  await Promise.all(plans.jobs.map(j=>f.d.jobs.get(j.id).done))
  for(const j of plans.jobs) {
    const subView=f.d.view(f.l.task(j.id))
    assert.equal(subView.managed_job,true)
    assert.equal(subView.collab_parent_id,task.id)
    assert.equal(subView.repository,repo)
  }
  assert.equal(f.d.view(f.l.task(task.id)).collab_pipeline.jobs.length,2)
  const mergeJob=f.collaboration.launch(task.id,'merge').jobs.find(j=>j.kind==='merge')
  await f.d.jobs.get(mergeJob.id).done
  f.d.start(task.id)
  await f.d.jobs.get(task.id).done
  assert.equal(f.l.task(task.id).status,'待验收')
  const reviewJob=f.collaboration.launch(task.id,'review','已通过全量构建').jobs.find(j=>j.kind==='review')
  await f.d.jobs.get(reviewJob.id).done
  const reviewExec=seenCwd.find(x=>x.assignee==='codex-review')
  assert.equal(fs.realpathSync(reviewExec.cwd),fs.realpathSync(f.l.task(task.id).worktree_path))
  assert.equal(f.d.review(task.id,'approve','').status,'已通过')
})

test('16:00 巡检覆盖 gemini/claude 待派任务并生成临期批次与充裕窗口提示',t=>{
  const now=new Date('2040-04-03T09:00:00Z')
  const snap={rows:[
    {provider:'raccoon',name:'raccoon',availability:'verified',healthy:true,windows:[],
      expiring_batches:[{name:'Daily pool',remaining_amount:300,unit:'credits',expires_at_utc:'2040-04-04T15:59:59Z'}]},
    {provider:'antigravity',name:'antigravity',availability:'verified',healthy:true,expiring_batches:[],
      windows:[{name:'Claude & GPT · 5 hours',remaining_pct:100},{name:'Claude & GPT · 7 days',remaining_pct:100}]}
  ]}
  const advice={
    dsh:{route:null},backend:{route:null},research:{route:null},
    ui_copy:{route:{provider:'antigravity',model:'gemini-4-neon-xhigh'}},
    frontend:{route:{provider:'antigravity',model:'claude-opus-5-5-high'}}
  }
  const hints=collectQuotaHints(snap,advice,now)
  assert.equal(hints.length,2)
  assert.equal(hints[0].kind,'expiring_batch')
  assert.equal(hints[1].kind,'surplus_window')
  const f=fixture(t,{source:{publicSnapshot:()=>snap,snapshot:()=>snap,usage:()=>[]}})
  f.d.routingAdvice=()=>advice
  const gTask=f.create('gemini'), cTask=f.create('claude')
  const sweep=new Sweep(f.l,f.d,{},{clock:()=>now})
  sweep.poll()
  const latest=sweep.latest().sweep
  assert.deepEqual(latest.items.map(i=>i.task_id).sort(),[gTask.id,cTask.id].sort())
  // 2 snapshot hints + 2 seeded external assets expiring within 7 days (2040-04-07 & 2040-04-10 from 2040-04-03)
  assert.equal(latest.quota_hints.length,4)
})

test('只读审查存在阻断项时支持第三方 AI 自动判定结案与单轮快捷一步裁决通过',async t=>{
  const usage=[], keys=new Map()
  const gateway={
    issue:async id=>{const k=randomBytes(8).toString('hex');keys.set(id,k);return {id:k,key:'fixture-key'}},
    revoke:async ()=>{}
  }
  const codexRoute={provider:'codex-pool',model:'gpt-6.2-sol',account:'',account_id:accountId('codex-pool',''),
    kind:'balance',token_limit:120000,cost_limit_usd:2}
  const claudeRoute={provider:'antigravity',model:'claude-opus-5-5-high',account:'pro',account_id:'agy-pro',kind:'agy'}

  const executor=async ({task,workspace,beforeRequest,route})=>{
    if(route.provider!=='antigravity') {
      beforeRequest()
      usage.push({provider:route.provider,model:route.model,requestId:task.run_id,callerKeyId:keys.get(task.run_id),
        status:200,input:30,output:20,nativeSession:task.run_id})
    }
    const reply=task.assignee==='codex-review'
      ? JSON.stringify({blockers:['沙箱内 Git 命令受限，无法读取远端分支'],suggestions:['可补充静态权限单测']})
      : task.assignee==='claude-plan'
        ? JSON.stringify({decision:'approve',confidence:'high',headline:'阻断项属只读沙箱限制，非代码缺陷',
          reason:'主方案核心逻辑与回归验证已完成，审查所报属于环境受限',action_note:'第三方裁判确认属沙箱限制，准予放行'})
        : 'Codex 主方案完整交付'
    fs.writeFileSync(path.join(workspace,'REPLY.md'),reply)
    return {tokens:route.provider==='antigravity'?180:undefined,detail:'完成'}
  }

  const f=fixture(t,{
    source:{usage:()=>usage,publicSnapshot:()=>({rows:[]}),snapshot:()=>({rows:[]})},
    gateway,executor,codexExecutor:executor,agyExecutor:executor,
    codexRoute:()=>codexRoute,agyRoute:()=>claudeRoute,agyHealth:()=>true
  })

  // Case 1: Third-party AI arbiter auto-approves after Round 1 review blocker
  const t1=f.create('codex')
  f.collaboration.configure(t1.id,{blind:false,review:true})
  f.d.start(t1.id)
  await f.d.jobs.get(t1.id).done
  const rev1=f.collaboration.launch(t1.id,'review','静态代码审阅已完成').jobs.find(j=>j.kind==='review')
  await f.d.jobs.get(rev1.id).done
  const viewBeforeArb=f.collaboration.view(t1.id)
  assert.equal(viewBeforeArb.next_guide.action_key,'arbiter_or_resolve')
  assert.equal(viewBeforeArb.next_guide.needs_human,true)

  const arbView=f.collaboration.launch(t1.id,'arbiter',null,{autoApply:true})
  const arbJob=arbView.jobs.find(j=>j.kind==='arbiter')
  assert.ok(arbJob,'应创建第三方裁判子任务')
  await f.d.jobs.get(arbJob.id).done
  assert.equal(f.l.task(t1.id).status,'已通过','autoApply 第三方裁判判定 approve 后主任务应自动通过')
  assert.match(f.collaboration.view(t1.id).resolution || '',/第三方裁判放行/)

  // Case 2: Single-round human preset resolve with approve_now=true (no need to run Round 2)
  const t2=f.create('codex')
  f.collaboration.configure(t2.id,{blind:false,review:true})
  f.d.start(t2.id)
  await f.d.jobs.get(t2.id).done
  const rev2=f.collaboration.launch(t2.id,'review','单测与构建已通过').jobs.find(j=>j.kind==='review')
  await f.d.jobs.get(rev2.id).done
  f.collaboration.resolve(t2.id,{note:'阻断项属沙箱限制，直接放行',checks:'单测与构建已通过',approve_now:true})
  assert.equal(f.l.task(t2.id).status,'已通过','单轮审查后 approve_now 应一步完成裁决并通过主任务')
})
