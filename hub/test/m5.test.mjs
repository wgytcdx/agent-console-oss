import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import net from 'node:net'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {DatabaseSync} from 'node:sqlite'
import {quotaStatus} from '../src/quota.mjs'

test('额度预警与止派边界',()=>{
  const a={total:100,used:90,stop_line:10,expires_at:null}
  assert.equal(quotaStatus(a).blocked,'');assert.equal(quotaStatus(a).alert,'接近止派线')
  assert.equal(quotaStatus({...a,used:91}).blocked,'剩余额度低于止派线')
  assert.equal(quotaStatus({...a,total:null}).blocked,'')
  assert.equal(quotaStatus({...a,expires_at:'2020-01-01T00:00:00Z'}).blocked,'账户已过期')
})
test('真实 HTTP、5 秒文件轮询、子任务自动执行、打回重派与幂等', {timeout:60000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-m5-'))
  const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening')
  const port=s.address().port;await new Promise(r=>s.close(r))
  const token=randomBytes(32).toString('hex')
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({token,port}),{mode:0o600})
  const hub=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{env:{...process.env,HUB_HOME:root,AGENT_CONSOLE_MAGPIE_ENABLED:'0'},stdio:'ignore'})
  t.after(async()=>{
    if(hub.exitCode===null && !hub.signalCode) {const closed=once(hub,'exit');hub.kill();await closed}
    fs.rmSync(root,{recursive:true,force:true})
  })
  async function api(route,body,expected=200, credential=token,origin) {
    const headers={Authorization:'Bearer '+credential,...(origin===undefined?{}:{Origin:origin})}
    const res=await fetch('http://127.0.0.1:'+port+route,{method:body?'POST':'GET',headers,body:body && JSON.stringify(body)})
    assert.equal(res.status,expected,route)
    return res.json()
  }
  async function until(fn) {
    for(let i=0;i<120;i++){const value=await fn();if(value)return value;await sleep(100)}
    assert.fail('等待验证条件超时')
  }
  await until(()=>api('/tasks').then(()=>true,()=>false))
  const db=new DatabaseSync(path.join(root,'data/ledger.sqlite'));t.after(()=>db.close())
  const data={title:'合成父任务',lead:'alice',description:'测试文件协作',acceptance_criteria:'收到回执'}
  const parent=await api('/tasks',data)
  const inbox=id=>path.join(root,'alice-inbox',id+'.json')
  await until(()=>fs.existsSync(inbox(parent.id))) // No wake call: the timer must deliver this.
  const snapshot=id=>JSON.parse(fs.readFileSync(inbox(id),'utf8'))
  const command=(id,action,fields)=>({protocol:1,task_id:id,operation_id:randomUUID(),expected_event_id:snapshot(id).event_id,action,...fields})
  async function submit(msg) {
    const dir=path.join(root,'alice-outbox')
    const tmp=path.join(dir,'.test-'+randomUUID())
    fs.writeFileSync(tmp,JSON.stringify(msg))
    fs.renameSync(tmp,path.join(dir,msg.task_id+'.json'))
    await api('/wake',{})
    const ack=path.join(dir,'receipts',msg.task_id+'.'+msg.operation_id+'.json')
    return JSON.parse(fs.readFileSync(ack,'utf8'))
  }
  const split=command(parent.id,'split',{children:[{...data,title:'合成执行',assignee:'alice'}]})
  assert.equal((await submit(split)).status,'applied')
  assert.equal((await submit(split)).status,'duplicate')
  assert.equal((await submit({...split,children:[]})).status,'refused')
  const tasks=await api('/tasks'),children=tasks.filter(v=>v.parent_id===parent.id)
  assert.equal(children.length,1)
  const id=children[0].id, route='/tasks/'+id
  await until(async()=> (await api(route)).status==='执行中')
  const task=await api(route)
  assert.equal(task.quota_account_id,'remote-collab')
  assert.equal((await api(route+'/dispatch',{})).run_id,task.run_id)
  await api(route+'/submit',{})
  assert.equal((await api(route)).status,'待验收')
  assert.equal((await api('/quotas')).find(a=>a.id==='remote-collab').used,1)
  await api('/wake',{})
  const old=command(id,'approve',{note:'过时'})
  assert.equal((await submit(command(id,'reject',{note:'需补充回执'}))).status,'applied')
  assert.equal((await api(route)).reject_count,1)
  await api(route+'/dispatch',{})
  await api(route+'/submit',{})
  await until(async()=> (await api(route)).status==='待验收')
  assert.equal((await submit(old)).status,'refused')
  assert.equal((await submit(command(id,'approve',{note:'回执齐全'}))).status,'applied')
  assert.equal((await api('/tasks/'+parent.id)).status,'待验收')
  assert.equal((await submit(command(parent.id,'approve',{note:'全部通过'}))).status,'applied')
  assert.equal((await api('/tasks/'+parent.id)).status,'已通过')
  for(const assignee of ['gemini','claude']) {
    const blocked=await api('/tasks',{...data,assignee})
    const br='/tasks/'+blocked.id
    assert.equal((await api(br+'/dispatch',{},409)).code,'agy_guard_pending')
    assert.equal((await api(br)).status,'已分派')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_entries WHERE task_id=?').get(blocked.id).n,0)
    await api(br+'/open-gemini',{},404)
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM quota_accounts WHERE id='gemini-mock'").get().n,0)
  const readonly=JSON.parse(fs.readFileSync(path.join(root,'data/dashboard-auth.json'),'utf8')).token
  assert.ok(readonly!==token,'两种令牌必须独立')
  await api(route+'/open-gemini',{},404)
  const livePath='/api/quotas/live'
  const recommendPath='/api/routing/recommend'
  for(const endpoint of [livePath,recommendPath]) {
    await api(endpoint,undefined,200)
    for(const origin of ['', 'null', 'http://127.0.0.1:'+port, 'http://fixture.invalid']) {
      await api(endpoint,undefined,401,token,origin)
    }
    await api(endpoint,undefined,200,readonly,'http://127.0.0.1:'+port)
  }
  await api('/tasks',data,401,readonly)
  // Titles are user input, including when the reader only has the dashboard credential.
  db.prepare('UPDATE tasks SET title=? WHERE id=?').run('合成执行 '+token+' '+readonly+' sk-synthetic-fixture',id)
  const live=await api(livePath,undefined,200,readonly)
  assert.ok(live.collected_at)
  assert.equal(live.unauthorized_charges,0)
  assert.equal(live.reconciling_runs,0)
  assert.ok(live.runs.some(run=>run.task_id===id && run.title==='合成执行 [已隐藏] [已隐藏] [已隐藏]'))
  const serialized=JSON.stringify(live)
  assert.ok(!/sk-|eyJ|Bearer /i.test(serialized) && !serialized.includes(token) && !serialized.includes(readonly),'看板响应脱敏失败')
  const ledgerCounts=()=>['tasks','task_runs','usage_entries'].map(table=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
  const before=ledgerCounts()
  await api(recommendPath,{},405,readonly)
  const advice=await api(recommendPath,undefined,200,readonly)
  assert.equal(advice.dsh.executor,'dsh')
  assert.equal(advice.backend.mode,'manual')
  assert.equal(advice.backend.code,'codex_guard_pending')
  assert.deepEqual(advice.ui_copy,{executor:'agy-gemini',mode:'manual',route:null,code:'agy_guard_pending'})
  assert.deepEqual(advice.frontend,{executor:'agy-claude',mode:'manual',route:null,code:'agy_guard_pending'})
  assert.equal(advice.review.executor,'codex-readonly')
  assert.equal(advice.review.mode,'optional')
  assert.equal(advice.review.default_enabled,false)
  assert.doesNotMatch(JSON.stringify(advice),/sk-|eyJ|Bearer |account_id|gateway_key/i)
  assert.deepEqual(ledgerCounts(),before)
  for(const assignee of ['codex','codex-plan','codex-review']) {
    const codexTask=await api('/tasks',{...data,assignee})
    const counts=ledgerCounts()
    assert.equal((await api('/tasks/'+codexTask.id+'/dispatch',{},409)).code,'codex_guard_pending')
    assert.deepEqual(ledgerCounts(),counts)
  }
  const page=await fetch('http://127.0.0.1:'+port+'/dashboard')
  assert.equal(page.status,200)
  const pageHtml=await page.text()
  assert.match(pageHtml,/看板只读令牌/)
  assert.match(pageHtml,/\/favicon\.svg/)
  assert.match(page.headers.get('content-security-policy') || '',/img-src 'self'/)
  const icon=await fetch('http://127.0.0.1:'+port+'/favicon.svg')
  assert.equal(icon.status,200)
  assert.match(icon.headers.get('content-type') || '',/^image\/svg\+xml/)
  assert.match(await icon.text(),/<svg[\s\S]*83\.44 37/)
  const badOrigin=await fetch('http://127.0.0.1:'+port+'/api/dashboard/session',{
    method:'POST',headers:{'Content-Type':'application/json',Origin:'http://evil.example'},body:JSON.stringify({token:readonly})
  })
  assert.equal(badOrigin.status,403)
  const badLogin=await fetch('http://127.0.0.1:'+port+'/api/dashboard/session',{
    method:'POST',headers:{'Content-Type':'application/json',Origin:'http://127.0.0.1:'+port},body:JSON.stringify({token})
  })
  assert.equal(badLogin.status,401)
  const login=await fetch('http://127.0.0.1:'+port+'/api/dashboard/session',{
    method:'POST',headers:{'Content-Type':'application/json',Origin:'http://127.0.0.1:'+port},body:JSON.stringify({token:readonly})
  })
  assert.equal(login.status,200)
  const setCookie=login.headers.get('set-cookie') || ''
  assert.match(setCookie,/^dashboard_ro=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/)
  assert.ok(!setCookie.includes(readonly),'Set-Cookie 不应回显明文只读令牌')
  const cookieHeader=setCookie.split(';')[0]
  const liveByCookie=await fetch('http://127.0.0.1:'+port+'/api/quotas/live',{headers:{Cookie:cookieHeader}})
  assert.equal(liveByCookie.status,200)
  const recByCookie=await fetch('http://127.0.0.1:'+port+'/api/routing/recommend',{headers:{Cookie:cookieHeader}})
  assert.equal(recByCookie.status,200)
  const tasksByCookie=await fetch('http://127.0.0.1:'+port+'/tasks',{headers:{Cookie:cookieHeader}})
  assert.equal(tasksByCookie.status,401)
  const writeByCookie=await fetch('http://127.0.0.1:'+port+'/tasks',{
    method:'POST',headers:{Cookie:cookieHeader,'Content-Type':'application/json'},body:JSON.stringify(data)
  })
  assert.equal(writeByCookie.status,401)
  const logout=await fetch('http://127.0.0.1:'+port+'/api/dashboard/logout',{
    method:'POST',headers:{Cookie:cookieHeader,Origin:'http://127.0.0.1:'+port}
  })
  assert.equal(logout.status,200)
  assert.match(logout.headers.get('set-cookie') || '',/^dashboard_ro=; HttpOnly; SameSite=Strict; Path=\/; Max-Age=0$/)
})
