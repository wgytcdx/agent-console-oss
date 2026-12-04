import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Sweep,dueSweepDay} from '../src/sweep.mjs'

const at=value=>new Date(value)
const codexModel={provider:'codex',model:'gpt-6-luna'}
const codexRoute={...codexModel,account_id:'fixture-account',token_limit:120000,cost_limit_usd:0}
const input={title:'巡检样例',description:'',lead:'whale',assignee:'codex',acceptance_criteria:'收到回执'}
const fakeAdvice=()=>({dsh:{route:null},backend:{route:codexModel}})
const fixture=t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-sweep-'))
  for(const dir of ['data','logs','workspaces']) fs.mkdirSync(path.join(root,dir))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('16:00 北京日期、跨午夜补跑、重启去重与确认派单',async t=>{
  const root=fixture(t), l=new Ledger(root)
  t.after(()=>l.db.close())
  const cfg={token:'fixture-credential',phase1:{codexEnabled:true}}
  const source={snapshot:()=>({providers:[],rows:[]}),usage:()=>[]}
  let issuances=0
  const gateway={issue:async()=>{issuances++;throw new Error('本地合成执行器')}}
  let route=codexRoute
  const d=new Dispatcher(l,cfg,()=>{},{root,source,gateway,codexRoute:()=>route,dshHealth:()=>false})
  const [target,changed,routeChanged]=[0,1,2].map(()=>l.tx(()=>l.create({...input,title:input.title+' '+cfg.token})))
  let clock=at('2026-11-23T07:59:59.000Z')
  assert.equal(dueSweepDay(clock),'2026-11-22')
  clock=at('2026-11-23T08:00:00.000Z')
  assert.equal(dueSweepDay(clock),'2026-11-23')
  clock=at('2026-11-23T18:00:00.000Z')
  assert.equal(dueSweepDay(clock),'2026-11-23')
  const options={clock:()=>clock}
  const make=()=>new Sweep(l,d,cfg,options)
  let sweep=make()
  sweep.poll()
  const {sweep:{id,local_day,items}}=sweep.latest()
  assert.equal(local_day,'2026-11-23')
  assert.equal(items.length,3)
  assert.equal(items[0].title,'巡检样例 [已隐藏]')
  assert.equal(issuances,0,'生成建议不能派单')
  sweep=make()
  sweep.poll()
  assert.equal(sweep.latest().sweep.id,id)
  const origin='http://127.0.0.1:42861'
  const none=sweep.prepare(id,target.id,origin).nonce
  assert.throws(()=>sweep.confirm(id,target.id,'http://localhost:42861',none),{code:'sweep_nonce_invalid'})
  assert.throws(()=>sweep.confirm(id,changed.id,origin,none),{code:'sweep_nonce_invalid'})
  assert.throws(()=>make().confirm(id,target.id,origin,none),{code:'sweep_nonce_invalid'})
  l.tx(()=>l.assign(changed.id,'codex'))
  assert.throws(()=>sweep.prepare(id,changed.id,origin),{code:'sweep_stale'})
  const staleRoute=sweep.prepare(id,routeChanged.id,origin).nonce
  route={...route,model:'different-model'}
  assert.throws(()=>sweep.confirm(id,routeChanged.id,origin,staleRoute),{code:'sweep_route_changed'})
  assert.equal(issuances,0)
  route=codexRoute
  clock=at('2026-11-23T18:02:00.000Z')
  assert.throws(()=>sweep.confirm(id,target.id,origin,none),{code:'sweep_nonce_invalid'})
  const nonce=sweep.prepare(id,target.id,origin).nonce
  assert.equal(sweep.confirm(id,target.id,origin,nonce).status,'执行中')
  assert.throws(()=>sweep.confirm(id,target.id,origin,nonce),{code:'sweep_nonce_invalid'})
  await d.jobs.get(target.id).done
  assert.equal(issuances,1)
  assert.equal(l.db.prepare('SELECT idempotency_key FROM task_runs').get().idempotency_key,`sweep:${id}:${target.id}`)
  assert.equal(sweep.latest().sweep.items.find(i=>i.task_id===target.id).state,'dispatched')
  clock=at('2026-11-24T08:01:00.000Z')
  sweep.poll()
  sweep.poll()
  assert.equal(sweep.latest().sweep.local_day,'2026-11-24')
  assert.equal(l.db.prepare('SELECT count(*) AS n FROM sweep_runs').get().n,2)
})

test('看板巡检 HTTP 仅接受同源执行令牌与一次性确认，并沿用旧执行门禁',{timeout:15000},async t=>{
  const root=fixture(t), socket=net.createServer()
  socket.listen(0,'127.0.0.1')
  await once(socket,'listening')
  const {port}=socket.address()
  await new Promise(resolve=>socket.close(resolve))
  const token=randomBytes(32).toString('hex'), ro=randomBytes(32).toString('hex')
  const cfg={token,port,tailscaleIp:'',phase2:{sweepEnabled:true}}
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify(cfg),{mode:0o600})
  fs.writeFileSync(path.join(root,'data/dashboard-auth.json'),JSON.stringify({token:ro}),{mode:0o600})
  const l=new Ledger(root)
  const task=l.tx(()=>l.create(input)), sweep=new Sweep(l,{routingAdvice:fakeAdvice},cfg)
  sweep.poll()
  l.db.close()
  const hub=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],
    {env:{...process.env,HUB_HOME:root},stdio:'ignore'})
  t.after(async()=>{
    if(hub.exitCode===null && !hub.signalCode) {
      const closed=once(hub,'close')
      hub.kill()
      await closed
    }
  })
  const base='http://127.0.0.1:'+port, read='/api/dashboard/sweep'
  const call=async(path,{key,origin,body}={})=>{
    const res=await fetch(base+path,{
      method:body?'POST':'GET',headers:{...(key && {Authorization:'Bearer '+key}),...(origin!==undefined && {Origin:origin})},
      body:body && JSON.stringify(body)
    })
    return {status:res.status,data:await res.json()}
  }
  let ready=false
  for(let i=0;i<100 && !ready;i++) {
    ready=await call('/health',{key:token}).then(res=>res.status===200,()=>false)
    if(!ready) await sleep(50)
  }
  assert.ok(ready)
  assert.equal((await call(read)).status,401)
  const {status,data}=await call(read,{key:ro})
  assert.equal(status,200)
  const body={sweep_run_id:data.sweep.id,task_id:task.id}
  const prepare=read+'/prepare', confirm=read+'/confirm'
  assert.equal((await call(prepare,{key:token,body})).status,403)
  assert.equal((await call(prepare,{key:token,origin:'http://example.invalid',body})).status,403)
  assert.equal((await call(prepare,{key:ro,origin:base,body})).status,401)
  const authorised={key:token,origin:base}
  assert.equal((await call(confirm,{...authorised,body:{...body,nonce:'invalid'}})).data.code,'sweep_nonce_invalid')
  const prepared=await call(prepare,{...authorised,body})
  assert.equal(prepared.status,200)
  const request={...authorised,body:{...body,nonce:prepared.data.nonce}}
  assert.equal((await call(confirm,request)).data.code,'codex_guard_pending')
  assert.equal((await call(confirm,request)).data.code,'sweep_nonce_invalid')
  assert.equal((await call('/tasks/'+task.id+'/dispatch',{key:token,body:{}})).data.code,'codex_guard_pending')
})
