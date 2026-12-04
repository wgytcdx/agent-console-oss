import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {cli} from '../src/config.mjs'
import {normalizeQuotas,parseUsage,publicProviders,secretPattern} from '../src/magpie-sync.mjs'
import {rankRoutes} from '../src/routing-policy.mjs'
import {readOnlyArgs} from '../src/adapters/codex-readonly.mjs'
import {worktree,worktreeArtifacts,reviewWorktree,rejectWorktree} from '../src/worktree.mjs'

const date=new Date('2026-11-23T09:00:00Z'), readAt='2026-11-23T16:32:02+08:00'
const reset='2026-11-23T19:49:00+08:00'
const createRoot=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-phase1-'))
  for(const d of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,d))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
const provider=(id,models)=>({id,name:id,models,off:false})
const record=(provider,windows,more={})=>({quota:{provider,readAt,windows,...more}})
const sampleSources=()=>({providers:{providers:[provider('codearts',['deepseek-v4.1-flash-1017']),provider('raccoon',['sn-deepseek-v4-1-flash-1017']),
  provider('grok',['grok-4.7']),provider('codex-pool',['gpt-6.2-sol']),provider('codex',['gpt-6.2-sol','gpt-6.2-astra'])]},quotas:{
  'codearts/verified':record('codearts',[{name:'总积分',limit:600,used:10,runsOutAt:'2026-11-24T00:00:00+08:00',runsOut:70,unit:'credits'},
    {name:'基础积分包',limit:500,used:0,unit:'credits'},{name:'赠送积分包',limit:100,used:30,runsOutAt:'2026-11-23T16:00:00Z',runsOut:70,unit:'credits'}]),
  'raccoon/verified':record('raccoon',[{name:'Daily pool',limit:2100,amount:200,unit:'credits',resetsAt:reset},
    {name:'Credits',limit:10000,used:10}]),
  'grok/test':record('grok',[{name:'7 days',used:0,resetsAt:'2026-11-29T00:00:00Z'}]),
  'atomcode/test':record('atomcode',[{name:'5h window',limit:200,used:75,resetSecs:3600}]),
  'codex/plus':record('codex',[{name:'5 hours',used:85,resetsAt:reset},{name:'7 days',used:20,resetsAt:'2026-11-26T01:00:00Z'}],{plan:'plus'}),
  'codex-pool/balance fake':record('codex-pool',[],{balance:'$4.50'}),
  'deepseek/balance fake':record('deepseek',[],{balance:'¥14.59',readAt:'2026-11-12T04:58:21Z'}),
  'workbuddy/old':record('workbuddy',[{name:'Total credits',limit:500,used:1}],{readAt:'2026-11-20T16:00:00+08:00'})
},history:{'grok|test':{'7 days':[{at:'2026-11-23T08:40:00Z',left:100,resetsAt:'2026-11-29T00:00:00Z'}]}},daily:{
  'raccoon|verified|Daily pool':{last:{used:201,total:2100,at:'2026-11-23T08:44:00Z'}}}})

test('额度六种形态、UTC、独立临期批次、最新读数、缺失值及陈旧降级',()=>{
  const source=sampleSources()
  source.live=[{provider:'codearts',user:'verified',readAt:'2026-11-23T08:48:00Z',windows:source.quotas['codearts/verified'].quota.windows}]
  const snap=normalizeQuotas(source,date), get=id=>snap.rows.find(r=>r.provider===id)
  assert.equal(snap.collected_at,'2026-11-23T09:00:00.000Z')
  assert.equal(get('codex').windows[0].remaining_pct,15)
  assert.equal(get('codex').windows[0].resets_at_utc,'2026-11-23T11:49:00.000Z')
  assert.equal(get('codearts').provider_read_at,'2026-11-23T08:48:00.000Z')
  assert.equal(get('codearts').expiring_batches.length,1)
  assert.equal(get('codearts').expiring_batches[0].expires_at_utc,'2026-11-23T16:00:00.000Z')
  source.live[0].windows.push({name:'额外赠送请求',unit:'calls',runsOut:70,runsOutAt:'2026-11-23T16:00:00Z'})
  assert.deepEqual(normalizeQuotas(source,date).rows.find(r=>r.provider==='codearts').expiring_batches.map(b=>b.unit),['credits','calls'])
  assert.deepEqual(get('codearts').windows.map(w=>w.pool),['primary','base','extra'])
  assert.equal(get('raccoon').windows[0].used_amount,201)
  assert.equal(get('raccoon').windows[0].resets_at_utc,'2026-11-23T11:49:00.000Z')
  assert.equal(get('atomcode').windows[0].resets_at_utc,'2026-11-23T09:32:02.000Z')
  assert.equal(get('grok').windows[0].remaining_pct,null)
  assert.equal(get('grok').availability,'unknown')
  assert.equal(get('deepseek').availability,'stale')
  assert.equal(get('workbuddy').availability,'stale')
  assert.deepEqual(get('codex-pool').balance,{amount:4.5,unit:'USD'})
})

test('providers 字段白名单和 usage 噪点过滤',()=>{
  const providers={providers:[{id:'clean',name:'Bearer forbidden',models:['gpt','eyJsecret','sk-synthetic-test'],
    off:false,sink:true,key:'sk-hidden',cookies:{header:'Bearer private'},headers:{x:'eyJhidden'}}]}
  assert.deepEqual(publicProviders(providers),[{id:'clean',name:'clean',models:['gpt'],off:false,sink:true}])
  assert.doesNotMatch(JSON.stringify(normalizeQuotas({providers},date)),secretPattern)
  const base={t:readAt,provider:'codearts',model:'test',status:200,in:5,out:6,rid:'r'}
  const lines=[base,{...base,provider:'?'},{...base,req:'alice-acceptance/missing-fixture'},
    {...base,agent:'alice-acceptance'},{...base,model:'missing-model'},'{bad'].map(v=>typeof v==='string'?v:JSON.stringify(v))
  assert.equal(parseUsage(lines.join('\n')).length,1)
})

test('确定性路由优先级、DSH 临期、短窗保护、空窗与 balance_guard',()=>{
  const snap=normalizeQuotas(sampleSources(),date)
  const first=rankRoutes(snap,[],{date,admissions:['dsh:codearts','dsh:raccoon']})
  assert.equal(first.candidates[0].provider,'codearts')
  assert.deepEqual(first.traces.filter(x=>x.provider==='codearts' && x.model==='deepseek-v4.1-flash-1017').map(x=>x.priority),[1,2,3,4,5])
  const stats=Array.from({length:5},()=>({ts:readAt,status:500,provider:'codearts',model:'deepseek-v4.1-flash-1017'}))
  assert.equal(rankRoutes(snap,stats,{date,admissions:['dsh:codearts','dsh:raccoon']}).candidates[0].provider,'raccoon')
  const legacyMultiCodexPolicy={roleModels:{codex:[
    {provider:'codex-pool',model:'gpt-6.2-sol',kind:'balance',token_limit:600000,cost_limit_usd:2},
    {provider:'codex',model:'gpt-6.2-sol',kind:'subscription',token_limit:600000,cost_limit_usd:0},
    {provider:'codex',model:'gpt-6.2-astra',kind:'subscription',upgrade:true,token_limit:600000,cost_limit_usd:0}
  ]}}
  const options={date,role:'codex',admissions:['codex:codex-pool','codex:codex'],guards:{hardCost:true,noOverage:true,noReset:true},policy:legacyMultiCodexPolicy}
  const blocked=rankRoutes(snap,[],options)
  assert.equal(blocked.code,'BLOCKED_UNVERIFIED_QUOTA')
  assert.deepEqual(blocked.confirmations.map(c=>c.reason),['BALANCE_BELOW_5_USD'])
  assert.ok(blocked.traces.some(x=>x.rule==='WINDOW_PROTECTION' && x.provider==='codex'))
  const balance=snap.rows.find(r=>r.provider==='codex-pool')
  balance.balance.amount=9;balance.account='key-id'
  const poolCand=rankRoutes(snap,[],options).candidates[0]
  assert.deepEqual([poolCand.provider,poolCand.model,poolCand.cost_limit_usd],['codex-pool','gpt-6.2-sol',2])
  assert.equal(rankRoutes(snap,[],{...options,guards:{}}).candidates.length,0)
  balance.balance.amount=1
  snap.rows.find(r=>r.provider==='codex').windows[0].remaining_pct=50
  assert.equal(rankRoutes(snap,[],options).candidates[0].model,'gpt-6.2-astra')
  // Default production policy routes Codex via Magpie auto/gpt-6.2-sol routing group (delegating account/member scheduling to Magpie)
  balance.balance.amount=20
  const prodCodex=rankRoutes(snap,[],{date,role:'codex',admissions:['codex:codex-pool','codex:codex'],guards:{hardCost:true,noOverage:true,noReset:true}})
  assert.deepEqual(prodCodex.candidates.map(c=>`${c.provider}/${c.model}`),['auto/gpt-6.2-sol'])
})

function fixture(t,executor,{rows=[]}={}) {
  const root=createRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())
  const scope=normalizeQuotas(sampleSources(),date)
  const issued=[],revoked=[]
  const gateway={issue:async(id,route)=>{issued.push({id,route});return {id:'abcdefabcdef',key:'sk-synthetic-secret'}},revoke:async id=>revoked.push(id)}
  const source={snapshot:()=>scope,publicSnapshot:()=>scope,usage:()=>rows}
  const d=new Dispatcher(l,{quotaPolicy:{reconcileRemoteUsage:true}},()=>{},{root,source,gateway,executor,dshHealth:()=>true})
  d.recommend=role=>rankRoutes(scope,rows,{date,role,admissions:['dsh:codearts']})
  const create=()=>l.tx(()=>l.create({title:'最小任务',lead:'dsh',assignee:'dsh',acceptance_criteria:'完整回执'}))
  return {root,l,d,create,issued,revoked}
}
test('并发重复提交只签发一次，精确归因后入账',async t=>{
  const rows=[]
  const f=fixture(t,async ({task,workspace,beforeRequest})=>{
    beforeRequest()
    fs.writeFileSync(path.join(workspace,'REPLY.md'),'ok')
    rows.push({ts:readAt,provider:'codearts',model:'deepseek-v4.1-flash-1017',callerKeyId:'abcdefabcdef',requestId:'r1',
      nativeSession:task.run_id,account:'verified',status:200,input:42,output:7,usd:null})
    return {detail:'已完成'}
  },{rows})
  const task=f.create(), run=f.d.start(task.id), duplicate=f.d.start(task.id)
  assert.equal(duplicate.run_id,run.run_id)
  await f.d.jobs.get(task.id).done
  assert.equal(f.issued.length,1)
  assert.deepEqual(f.revoked,['abcdefabcdef'])
  assert.equal(f.l.task(task.id).status,'待验收')
  assert.equal(f.d.run(run.run_id).tokens,49)
  assert.equal(f.d.run(run.run_id).actual_cost_usd,null)
  assert.equal(f.d.run(run.run_id).attribution_mode,'exact')
  assert.equal(f.l.db.prepare('SELECT COUNT(*) AS n FROM usage_entries').get().n,1)
  assert.equal(f.d.start(task.id).status,'待验收')
})

test('重启安全释放未启动预留，已启动无用量保持待对账',async t=>{
  const f=fixture(t,()=>assert.fail('恢复不应发出请求'))
  const reserved=f.create(), launched=f.create()
  const add=(task,state,key)=>{
    const id=randomUUID()
    f.l.tx(()=>{
      f.l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,gateway_key_id,reserved_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).run(id,task.id,task.id,state,key,readAt,readAt)
      f.l.begin(task.id,id)
    })
    return id
  }
  const safe=add(reserved,'reserved',null), unsafe=add(launched,'launched','abcdefabcdef')
  await f.d.recover()
  assert.equal(f.d.run(safe),undefined)
  assert.equal(f.l.task(reserved.id).status,'已分派')
  assert.equal(f.d.run(unsafe).state,'reconciling')
  assert.equal(f.d.run(unsafe).tokens,null)
  assert.equal(f.d.run(unsafe).actual_cost_usd,null)
  assert.throws(()=>f.d.start(launched.id),{code:'reconciling'})
  assert.equal(f.l.db.prepare('SELECT COUNT(*) AS n FROM usage_entries').get().n,0)
  assert.equal(f.d.closeReconciliation(launched.id,'release','人工核对').status,'已分派')
})

test('明确无计费的失败会结算，旧空请求派单可重试',async t=>{
  for(const [status,usd] of [[429,null],[502,0]]) {
    const rows=[]
    const f=fixture(t,async ({beforeRequest})=>{
      beforeRequest()
      rows.push({provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'verified',callerKeyId:'abcdefabcdef',
        status,input:0,output:0,usd})
      return {error:true,detail:'上游拒绝'}
    },{rows})
    const task=f.create(), run=f.d.start(task.id)
    await f.d.jobs.get(task.id).done
    assert.equal(f.d.run(run.run_id).state,'settled')
    assert.equal(f.d.run(run.run_id).tokens,0)
    assert.equal(f.d.run(run.run_id).actual_cost_usd,0)
    assert.equal(f.l.task(task.id).status,'已分派')
    const retry=f.d.start(task.id)
    assert.notEqual(retry.run_id,run.run_id)
    await f.d.jobs.get(task.id).done
  }
})

test('缺乏计费结果的 502 保留待对账和 NULL 用量',async t=>{
  const rows=[]
  const f=fixture(t,async ({beforeRequest})=>{
    beforeRequest()
    rows.push({provider:'codearts',model:'deepseek-v4.1-flash-1017',account:'verified',callerKeyId:'abcdefabcdef',
      status:502,input:0,output:0,usd:null})
    return {error:true,detail:'上游连接中断'}
  },{rows})
  const task=f.create(), run=f.d.start(task.id)
  await f.d.jobs.get(task.id).done
  assert.equal(f.d.run(run.run_id).state,'reconciling')
  assert.equal(f.d.run(run.run_id).tokens,null)
  assert.equal(f.d.run(run.run_id).actual_cost_usd,null)
  assert.throws(()=>f.d.start(task.id),{code:'reconciling'})
})

test('重启后回填已观测用量并继续待对账，账本只在人工确认时结转',async t=>{
  const rows=[]
  const f=fixture(t,()=>assert.fail('恢复不应启动执行器'),{rows})
  const task=f.create(), id=randomUUID()
  f.l.tx(()=>{
    f.l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,gateway_key_id,reserved_at,updated_at,
      provider,model,session_id,request_count) VALUES(?,?,?,'launched','abcdefabcdef',?,?,'codearts','deepseek-v4.1-flash-1017',?,2)`)
      .run(id,task.id,id,readAt,readAt,id)
    f.l.begin(task.id,id)
  })
  const entry={callerKeyId:'abcdefabcdef',provider:'codearts',model:'deepseek-v4.1-flash-1017',
    nativeSession:id,status:200,input:29,output:7,usd:null}
  rows.push({...entry,requestId:'a'})
  await f.d.recover()
  assert.equal(f.d.run(id).tokens,36)
  assert.equal(f.d.run(id).attribution_mode,'approx')
  assert.equal(f.d.dashboard().unverified_runs,1)
  assert.equal(f.d.dashboard().reconciling_runs,1)
  rows.push({...entry,requestId:'b'})
  await f.d.reconcile()
  assert.equal(f.d.run(id).state,'reconciling')
  assert.equal(f.d.run(id).tokens,72)
  assert.equal(f.d.run(id).attribution_mode,'exact')
  assert.throws(()=>f.d.start(task.id),{code:'reconciling'})
  assert.equal(f.l.db.prepare('SELECT count(*) AS n FROM usage_entries').get().n,0)
  f.d.closeReconciliation(task.id,'release','结果无法恢复，已核对用量')
  assert.equal(f.l.db.prepare('SELECT tokens FROM usage_entries WHERE run_id=?').get(id).tokens,72)
  assert.equal(f.l.task(task.id).status,'已分派')
})

test('看板识别已观测越权用量，拒绝和缺记录不记为扣费',async t=>{
  const rows=[]
  const f=fixture(t,async ({beforeRequest})=>{
    beforeRequest()
    beforeRequest()
    rows.push({callerKeyId:'abcdefabcdef',requestId:'a',provider:'codearts',model:'other-model',status:200,input:3,output:4,usd:null},
      {callerKeyId:'abcdefabcdef',requestId:'b',provider:null,model:'other-model',status:403,rejected:true,input:0,output:0,usd:null})
    return {error:true,detail:'没有可验收的结果'}
  },{rows})
  const task=f.create(), started=f.d.start(task.id)
  await f.d.jobs.get(task.id).done
  assert.equal(f.d.run(started.run_id).state,'reconciling')
  assert.equal(f.d.run(started.run_id).tokens,null)
  assert.equal(f.d.dashboard().unauthorized_charges,1)
  assert.equal(f.d.dashboard().unverified_runs,1)
})

test('迁移以 0600 旧库备份保留历史任务和用量',t=>{
  const root=createRoot(t)
  const file=path.join(root,'data','ledger.sqlite')
  let l=new Ledger(root)
  for(let i=0;i<5;i++) {
    const task=l.tx(()=>l.create({title:'历史 '+i,lead:'alice',assignee:'alice',acceptance_criteria:'完成'}))
    const started=l.tx(()=>l.begin(task.id))
    l.tx(()=>l.finish(task.id,started.run_id,{amount:1}))
  }
  // A version-zero fixture uses the exact tables the prior Hub used.
  l.db.exec('DROP TABLE task_runs; ALTER TABLE tasks DROP COLUMN status_version; ALTER TABLE tasks DROP COLUMN repository; ALTER TABLE tasks DROP COLUMN worktree_path; PRAGMA user_version=0;')
  const select=db=>[db.prepare('SELECT id,title,status FROM tasks ORDER BY id').all(),db.prepare('SELECT * FROM usage_entries ORDER BY run_id').all()]
  const before=select(l.db);l.db.close()
  l=new Ledger(root);t.after(()=>l.db.close())
  assert.equal(l.db.prepare('PRAGMA user_version').get().user_version,1)
  assert.deepEqual(select(l.db),before)
  assert.equal(fs.statSync(file+'.pre-v1.bak').mode & 0o777,0o600)
  const backup=new DatabaseSync(file+'.pre-v1.bak',{readOnly:true})
  try {assert.deepEqual(select(backup),before);assert.equal(backup.prepare('PRAGMA user_version').get().user_version,0)}
  finally {backup.close()}
})

test('Git Worktree 使用独立分支，清理后源仓库文件完整',t=>{
  const root=createRoot(t), repo=path.join(root,'repo'), workspace=path.join(root,'workspaces')
  fs.mkdirSync(repo)
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
  git('init','-b','main');fs.writeFileSync(path.join(repo,'file.txt'),'base');git('add','file.txt')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','init')
  const task={id:randomUUID(),repository:repo}, cwd=worktree(task,workspace)
  task.worktree_path=cwd
  fs.writeFileSync(path.join(cwd,'file.txt'),'change')
  assert.equal(worktree(task,workspace),cwd)
  assert.deepEqual(worktreeArtifacts(cwd),['repository/file.txt'])
  const beforeReview=reviewWorktree(task,workspace)
  execFileSync('/usr/bin/git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    'commit','-am','fixture edit'],{stdio:'ignore'})
  const afterReview=reviewWorktree(task,workspace)
  assert.match(afterReview.patch,/\+change/)
  assert.notEqual(afterReview.head,beforeReview.head)
  rejectWorktree(task,workspace)
  assert.equal(fs.existsSync(cwd),false)
  assert.equal(fs.readFileSync(path.join(repo,'file.txt'),'utf8'),'base')
  assert.equal(git('branch','--show-current').trim(),'main')
})

test('Codex 只读参数与真实沙箱拒绝写入',{skip:process.platform!=='darwin' || !fs.existsSync(cli)},t=>{
  const cwd=createRoot(t), target=path.join(cwd,'attempt.txt')
  assert.deepEqual(readOnlyArgs(cwd,'fixture').slice(0,6),['exec','-C',cwd,'-s','read-only','--ephemeral'])
  const control=spawnSync('/usr/bin/touch',[target]);assert.equal(control.status,0);fs.unlinkSync(target)
  const result=spawnSync(cli,['sandbox','-P',':read-only','-C',cwd,'/usr/bin/touch',target],{encoding:'utf8',timeout:15000})
  assert.equal(result.status,1)
  assert.match(result.stderr,/Operation not permitted|Permission denied/i)
  assert.equal(fs.existsSync(target),false)
})
