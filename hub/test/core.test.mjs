import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {Ledger} from '../src/ledger.mjs'
import {eventStream} from '../src/ws.mjs'

test('拆分事务、父子门禁、打回、持久化及账户种子',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-core-'))
  fs.mkdirSync(path.join(dir,'data'))
  let l=new Ledger(dir)
  t.after(()=>{l.db.close();fs.rmSync(dir,{recursive:true,force:true})})
  const data={title:'样例',lead:'alice',acceptance_criteria:'有结果',assignee:'alice'}
  const p=l.tx(()=>l.create(data)).id
  assert.throws(()=>l.tx(()=>l.split(p,[data,{}],'alice')))
  assert.equal(l.children(p).length,0)
  l.tx(()=>l.split(p,[data,data],'alice'))
  assert.throws(()=>l.tx(()=>l.review(p,'approve','')))
  const [a,b]=l.children(p)
  function submit(id){const run=l.tx(()=>l.begin(id));l.tx(()=>l.finish(id,run.run_id))}
  submit(a.id); l.tx(()=>l.review(a.id,'reject','补齐结果'))
  assert.equal(l.task(a.id).reject_count,1)
  submit(a.id); l.tx(()=>l.review(a.id,'approve',''))
  assert.equal(l.task(p).status,'执行中')
  submit(b.id); l.tx(()=>l.review(b.id,'approve',''))
  l.db.close();l=new Ledger(dir)
  assert.equal(l.task(p).status,'待验收')
  assert.deepEqual(l.quotas().map(a=>a.id),['codex-sub','remote-collab','whale','gemini','claude','dsh-magpie','codex-magpie'])
})

test('WebSocket 握手及提交后事件',async t=>{
  const stream=eventStream(), server=http.createServer()
  server.on('upgrade',(req,s,head)=>stream.upgrade(req,s,head,true))
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(()=>{stream.close();server.close()})
  const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/events',headers:{Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Key':randomBytes(16).toString('base64'),'Sec-WebSocket-Version':'13'}})
  req.end(); const [res,s]=await once(req,'upgrade')
  assert.equal(res.statusCode,101)
  const next=once(s,'data'); stream.broadcast({event:'创建'})
  const [chunk]=await next
  assert.equal(JSON.parse(chunk.subarray(2)).event,'创建')
  s.destroy()
})
