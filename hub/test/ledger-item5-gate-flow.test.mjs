import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {isNetworkGateApproved} from '../src/gate-question.mjs'

const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function makeTempHub(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item5-')))
  for(const sub of ['data','logs','workspaces','alice-inbox','alice-outbox']) {
    fs.mkdirSync(path.join(dir,sub),{recursive:true,mode:0o700})
  }
  fs.writeFileSync(path.join(dir,'data','quota-policy.json'),JSON.stringify({
    reconcileRemoteUsage:false,
    poolConcurrency:{antigravity:3,codex:3,dsh:3,grok:3}
  }))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

function makeFakeSource() {
  const nowIso=()=>new Date().toISOString()
  const futureIso=new Date(Date.now()+6*3600*1000).toISOString()
  return {
    directory:'',live:[],probes:{},usage:()=>[],refresh:async()=>{},
    publicSnapshot:()=>({collected_at:nowIso(),providers:[],rows:[]}),
    snapshot:()=>({
      collected_at:nowIso(),
      providers:[{id:'workbuddy',off:false,models:['deepseek-v4.1-flash']}],
      rows:[{
        provider:'workbuddy',account_id:'wb-1',account:'wb-user',plan:'free',
        availability:'verified',healthy:true,provider_read_at:nowIso(),expiring_batches:[],
        windows:[{name:'daily',pool:'primary',duration_seconds:86400,remaining_pct:90,provider_read_at:nowIso(),resets_at_utc:futureIso}]
      }]
    })
  }
}

async function waitUntil(fn,timeoutMs=3000) {
  const deadline=Date.now()+timeoutMs
  while(Date.now()<deadline) {
    const v=await fn()
    if(v) return v
    await sleep(20)
  }
  throw new Error('waitUntil timed out')
}

test('#5: 执行中 answer-question 直接落审批且不返回 409；若当前运行随后触发 ASK_QUESTION 则自动放行续跑',async t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),readOnlyToken:'r'.repeat(40),phase1:{admittedDshProviders:['workbuddy']}}

  let releaseRun1
  const run1Gate=new Promise(resolve=>{releaseRun1=resolve})
  const runs=[]
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source:makeFakeSource(),
    gateway:{issue:async id=>({id:'gk-'+id,key:'sk-'+id}),revoke:async()=>true},
    dshHealth:()=>true,
    executor:async({task,workspace})=>{
      const net=isNetworkGateApproved(task)
      runs.push({net})
      if(runs.length===1) {
        await run1Gate
        // Emit ASK_QUESTION.json AFTER admin already pre-approved while running!
        fs.writeFileSync(path.join(workspace,'ASK_QUESTION.json'),JSON.stringify({
          kind:'network_access',question:'需要联网查文档',reason:'离线沙箱无外网'
        }))
        return {error:true,detail:'等待外网门禁'}
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 预审批自动续跑完成\n')
      return {detail:'完成'}
    }
  })

  const task=ledger.tx(()=>ledger.create({title:'执行中预裁决测试',description:'测试运行中直接落审批',assignee:'dsh'}))
  dispatcher.start(task.id)
  assert.equal(ledger.task(task.id).status,'执行中')

  // close_task=true while running returns clear 409 action hint
  assert.throws(
    ()=>dispatcher.answerGateQuestion(task.id,{decision:'deny',close_task:true}),
    err=>err.status===409 && err.code==='task_running_cancel_first' && /cancel/.test(err.message)
  )

  // approve while running succeeds immediately (200) and persists gate_approval without disrupting execution
  const res=dispatcher.answerGateQuestion(task.id,{decision:'approve',note:'允许联网核验'})
  assert.equal(res.status,'执行中')
  assert.equal(res.gate_applied,true)
  assert.equal(res.gate_applied_while_running,true)
  assert.equal(res.auto_dispatched,false)
  assert.equal(res.spec.gate_approval.approved,true)
  assert.equal(res.spec.gate_approval.applied_while_running,true)
  assert.ok(fs.existsSync(path.join(root,'workspaces',task.id,'QUESTION_ANSWER.md')))

  // Now Run #1 emits ASK_QUESTION.json -> hits pre-approval -> automatically re-dispatches with network unlocked!
  releaseRun1()
  const finished=await waitUntil(()=>{
    const v=dispatcher.view(ledger.task(task.id))
    return v.status==='待验收' ? v : null
  })
  assert.equal(finished.status,'待验收')
  assert.equal(runs.length,2)
  assert.equal(runs[0].net,false)
  assert.equal(runs[1].net,true)
})

test('#5: 暂停态 answer-question 一次调用成功写入并返回 200（默认保持暂停；传 resume:true 一步解暂停续跑）',async t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),readOnlyToken:'r'.repeat(40),phase1:{admittedDshProviders:['workbuddy']}}

  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source:makeFakeSource(),
    gateway:{issue:async id=>({id:'gk-'+id,key:'sk-'+id}),revoke:async()=>true},
    dshHealth:()=>true,
    executor:async({workspace})=>{
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 已完成\n')
      return {detail:'ok'}
    }
  })

  // Case A: Paused task answered with existing body {decision:'approve', note:...} -> 200 (NO 409!), keeps pause intact
  const t1=ledger.tx(()=>ledger.create({title:'暂停态门禁一次写入',description:'不返回 409',assignee:'dsh'}))
  await dispatcher.stopTask(t1.id,{mode:'pause',note:'先暂停'})
  assert.ok(ledger.task(t1.id).paused_at)

  const ans1=dispatcher.answerGateQuestion(t1.id,{decision:'approve',note:'提前放行外网'})
  assert.equal(ans1.gate_applied,true)
  assert.equal(ans1.paused,true)
  assert.equal(ans1.auto_dispatched,false)
  assert.equal(ans1.spec.gate_approval.approved,true)
  assert.equal(ans1.status,'已分派')
  assert.ok(ledger.task(t1.id).paused_at,'默认未传 resume:true 时保持暂停态')

  // Case B: Paused task answered with {decision:'approve', resume:true} -> unpauses & starts in one call
  const t2=ledger.tx(()=>ledger.create({title:'暂停态门禁一步恢复',description:'带 resume:true',assignee:'dsh'}))
  await dispatcher.stopTask(t2.id,{mode:'pause',note:'先暂停'})
  const ans2=dispatcher.answerGateQuestion(t2.id,{decision:'approve',resume:true,note:'放行并立刻恢复'})
  assert.equal(ans2.gate_applied,true)
  assert.equal(ans2.resumed,true)
  assert.equal(ans2.auto_dispatched,true)
  await waitUntil(()=>ledger.task(t2.id).status==='待验收')
  assert.equal(ledger.task(t2.id).paused_at,null)
})

test('#5: review 对非待验收态返回可读原因与 review_invalid_status 错误码；HTTP /dispatch 默认解暂停且保留 resume:false/true 与 /resume 兼容',async t=>{
  const root=makeTempHub(t)
  const probeSock=net.createServer()
  probeSock.listen(0,'127.0.0.1')
  await once(probeSock,'listening')
  const port=probeSock.address().port
  await new Promise(resolve=>probeSock.close(resolve))

  const token='p'.repeat(40)
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({token,port,tailscaleIp:'disabled'},null,2))
  fs.chmodSync(path.join(root,'config.json'),0o600)
  const child=spawn(process.execPath,[path.join(repoRoot,'hub','src','server.mjs')],{
    env:{...process.env,HUB_HOME:root},
    stdio:['ignore','pipe','pipe']
  })
  t.after(async()=>{
    try {child.kill('SIGTERM')} catch {}
    await Promise.race([once(child,'exit'),sleep(2500)])
    try {child.kill('SIGKILL')} catch {}
  })

  const base=`http://127.0.0.1:${port}`
  const api=async(p,body=null)=>{
    const res=await fetch(base+p,{
      method:body===null?'GET':'POST',
      headers:{'Authorization':`Bearer ${token}`,...(body!==null?{'Content-Type':'application/json'}:{})},
      ...(body!==null?{body:JSON.stringify(body)}:{})
    })
    return {status:res.status,data:await res.json()}
  }
  let ready=false
  for(let i=0;i<50;i++) {
    try {const r=await api('/health'); if(r.status===200) {ready=true; break}} catch {}
    await sleep(60)
  }
  assert.equal(ready,true,'Hub HTTP 应就绪')

  // 1) review on 待拆解 / 已分派 / 已暂停 / 执行中 / 已通过 all return readable reason + review_invalid_status
  const unass=(await api('/tasks',{title:'未分派任务',description:'测试 review 提示'})).data
  const rUnass=await api(`/tasks/${unass.id}/review`,{decision:'approve',note:'尝试通过'})
  assert.equal(rUnass.status,409)
  assert.equal(rUnass.data.code,'review_invalid_status')
  assert.match(rUnass.data.error,/待拆解.*待验收/)

  const aliceTask=(await api('/tasks',{title:'暂停与默认恢复测试',description:'验证 dispatch 与 review',assignee:'alice'})).data
  const rAss=await api(`/tasks/${aliceTask.id}/review`,{decision:'reject',note:'还没跑'})
  assert.equal(rAss.status,409)
  assert.equal(rAss.data.code,'review_invalid_status')
  assert.match(rAss.data.error,/已分派.*\/dispatch/)

  // Pause task -> review reports 已暂停 readable hint
  const paused=await api(`/tasks/${aliceTask.id}/pause`,{note:'人工暂停'})
  assert.equal(paused.status,200)
  const rPaused=await api(`/tasks/${aliceTask.id}/review`,{decision:'approve',note:'通过'})
  assert.equal(rPaused.status,409)
  assert.equal(rPaused.data.code,'review_invalid_status')
  assert.match(rPaused.data.error,/已暂停.*\/resume/)

  // 2) HTTP /dispatch with explicit resume:false STILL enforces pause guard (409 paused)
  const dBlocked=await api(`/tasks/${aliceTask.id}/dispatch`,{resume:false})
  assert.equal(dBlocked.status,409)
  assert.equal(dBlocked.data.code,'paused')

  // 3) HTTP /dispatch with empty body {} defaults to unpausing & dispatching!
  const dDefault=await api(`/tasks/${aliceTask.id}/dispatch`,{})
  assert.equal(dDefault.status,200)
  assert.equal(dDefault.data.status,'执行中')

  // review on 执行中 returns readable hint
  const rRun=await api(`/tasks/${aliceTask.id}/review`,{decision:'approve',note:'通过'})
  assert.equal(rRun.status,409)
  assert.equal(rRun.data.code,'review_invalid_status')
  assert.match(rRun.data.error,/执行中.*\/pause/)

  // 4) Pause again -> test /resume convenience endpoint AND explicit resume:true
  await api(`/tasks/${aliceTask.id}/pause`,{note:'再次暂停'})
  const dResumeEp=await api(`/tasks/${aliceTask.id}/resume`,{})
  assert.equal(dResumeEp.status,200)
  assert.equal(dResumeEp.data.status,'执行中')

  // 5) Submit -> review approve with auto_release:false -> review again on 已通过 returns readable hint
  const sub=await api(`/tasks/${aliceTask.id}/submit`,{})
  assert.equal(sub.status,200)
  const okRev=await api(`/tasks/${aliceTask.id}/review`,{decision:'approve',note:'验收通过',auto_release:false})
  assert.equal(okRev.status,200)
  assert.equal(okRev.data.status,'已通过')
  const rDone=await api(`/tasks/${aliceTask.id}/review`,{decision:'approve',note:'重复'})
  assert.equal(rDone.status,409)
  assert.equal(rDone.data.code,'review_invalid_status')
  assert.match(rDone.data.error,/已通过.*\/land/)
})
