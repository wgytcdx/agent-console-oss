import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {AliceFeishu,parseReceipt,briefFor,postText} from '../src/alice-feishu.mjs'
import {defaultPolicy} from '../src/quota-policy.mjs'
import {classify,level,rankRows} from '../src/quota-tiers.mjs'
import {systemProxyEnv} from '../src/config.mjs'

function fixture(t,services={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-ux-'))
  for(const dir of ['data','logs','workspaces']) fs.mkdirSync(path.join(root,dir))
  const l=new Ledger(root)
  t.after(()=>{l.db.close();fs.rmSync(root,{recursive:true,force:true})})
  const d=new Dispatcher(l,{token:'fixture-token-value'},()=>{},{root,...services})
  return {root,l,d}
}

test('标题与验收标准可选，标题取说明首行，简报省略空验收标准',t=>{
  const {l}=fixture(t)
  const a=l.tx(()=>l.create({description:'## 修复额度页筛选\n按类别、余量和模型筛选，并按会员价值排序'}))
  assert.equal(a.title,'修复额度页筛选')
  assert.equal(a.acceptance_criteria,'')
  assert.equal(a.lead,'whale')
  const long=l.tx(()=>l.create({description:'这是一个非常非常长的任务说明第一行，超过二十四个字之后应该被截断显示'}))
  assert.equal([...long.title].length,25)
  assert.ok(long.title.endsWith('…'))
  assert.throws(()=>l.tx(()=>l.create({description:'  '})),/请填写任务说明/)
  assert.equal(l.tx(()=>l.create({title:'显式标题',acceptance_criteria:'有结果'})).title,'显式标题')
})

test('执行中断在任务视图中可见，重新分派后清除',async t=>{
  const {l,d}=fixture(t,{grokExecutor:async()=>({error:true,detail:'FAILED_PRECONDITION: User location is not supported'})})
  const task=l.tx(()=>l.create({title:'中断样例',assignee:'grok'}))
  d.start(task.id)
  await d.jobs.get(task.id).done
  const view=d.view(l.task(task.id))
  assert.equal(view.status,'已分派')
  assert.match(view.interrupted.detail,/User location/)
  l.tx(()=>l.assign(task.id,'whale'))
  assert.equal(d.view(l.task(task.id)).interrupted,undefined)
})

test('额度按会员价值分档：付费 > 免费 > 体验 > 现金 > 未知，Google AI Ultra(20x) 置顶付费首档，WorkBuddy 领衔免费档',()=>{
  const policy=structuredClone(defaultPolicy)
  policy.paidOrder.antigravityUltra.accounts=['ultra-fixture@example.com']
  assert.equal(policy.paidOrder.antigravityUltra?.label,'Google AI Ultra(20x)')
  assert.equal(policy.paidOrder.antigravityUltra?.rank,0)
  const row=(provider,plan,extra={})=>({provider,plan,availability:'verified',windows:[],balance:null,...extra})
  assert.deepEqual(classify(row('antigravity','Google AI Ultra(20x)',{account:'ultra-fixture@example.com'}),policy),{group:'paid',rank:0,label:'Google AI Ultra(20x)'})
  assert.deepEqual(classify(row('antigravity',null,{account:'ultra-fixture@example.com'}),policy),{group:'paid',rank:0,label:'Google AI Ultra(20x)'})
  assert.deepEqual(classify(row('antigravity',null,{account:'fixture-pro@example.com'}),policy),{group:'paid',rank:1,label:'Google AI Pro'})
  assert.deepEqual(classify(row('codex','plus',{account:'fixture-plus@example.com'}),policy),{group:'paid',rank:2,label:'ChatGPT Plus'})
  assert.deepEqual(classify(row('codex-pool',null),policy),{group:'paid',rank:3,label:'ChatGPT Plus · 共享池'})
  assert.deepEqual(classify(row('qoder','personal_standard'),policy),{group:'free',rank:8,label:'个人免费版'})
  const rows=rankRows([
    row('deepseek',null,{balance:{amount:14.59,unit:'CNY'}}), row('codearts','体验版'), row('raccoon','Free'),
    row('qoder','personal_standard',{availability:'unknown'}), row('antigravity-plugin',null,{account:'fixture-pro@example.com'}),
    row('workbuddy','Free'), row('codex-pool',null,{balance:{amount:14.53,unit:'USD'}}), row('codex','plus',{account:'fixture-plus@example.com'}),
    row('antigravity',null,{account:'fixture-pro@example.com',availability:'stale'}),
    row('antigravity','Google AI Ultra(20x)',{account:'ultra-fixture@example.com',availability:'verified'}),
    row('zed',null,{availability:'unknown'}), row('codex','free')
  ],policy)
  assert.deepEqual(rows.map(r=>`${r.provider}${r.account?'('+r.account.split('@')[0]+')':''}:${r.tier_group}`),[
    'antigravity(ultra-fixture):paid','antigravity(fixture-pro):paid','codex(fixture-plus):paid','codex-pool:paid',
    'workbuddy:free','raccoon:free','codex:free','qoder:free','codearts:trial','deepseek:cash','zed:unknown'])
  const w=pct=>[{pool:'primary',remaining_pct:pct}]
  assert.deepEqual([level(row('a','x',{windows:w(80)})),level(row('a','x',{windows:w(30)})),level(row('a','x',{windows:w(5)})),
    level(row('codex-pool',null,{balance:{amount:3,unit:'USD'}})),level(row('a','x',{availability:'unknown'}))],
    ['ample','tight','critical','critical','unknown'])
})

test('远端协同经飞书聊天室投递任务，识别「回执 #短号」写入 REPLY.md 并转待验收',async t=>{
  const {root,l,d}=fixture(t)
  const transcript=path.join(root,'transcript-fixture.jsonl')
  fs.writeFileSync(transcript,'')
  const sent=[]
  const request=async(url,opts)=>{
    const body=JSON.parse(opts.body)
    if(url.includes('tenant_access_token')) return Response.json({code:0,tenant_access_token:'fixture-tenant'})
    sent.push(body)
    return Response.json({code:0,data:{message_id:'om_fixture_delivery'}})
  }
  d.aliceFeishu=new AliceFeishu(l,{
    chat:'oc_fixture_room',
    aliceOpenId:'ou_abcdef012345',
    transcript
  },{request,credentials:()=>({app_id:'cli_fixture',app_secret:'fixture-secret'})})
  const task=l.tx(()=>l.create({title:'测试探活',description:'回复当前状态',assignee:'alice'}))
  d.start(task.id)
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(sent.length,1)
  const text=JSON.parse(sent[0].content).text
  assert.match(text,/<at user_id="ou_[0-9a-f]+">远端协同<\/at> 【Hub 任务 #[0-9a-f]{8}】测试探活/)
  assert.match(text,/回执 #[0-9a-f]{8}/)
  assert.ok(l.events(task.id).some(e=>e.event==='已投递'))
  const short=task.id.slice(0,8)
  const lines=[
    {from:'admin',message_id:'om_1',text:`回执 #${short}\n非远端协同机器人消息`},
    {from:'alice',message_id:'om_2',text:'【远端协同】随便聊聊'},
    {from:'alice',message_id:'om_3',text:`【远端协同】回执 #${short}\n## 状态\n- 在线\n- 一切正常`}
  ]
  fs.appendFileSync(transcript,lines.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const found=d.aliceFeishu.scan()
  assert.equal(found.length,1)
  d.acceptAliceReceipt(found[0]); d.aliceFeishu.markReceipt(found[0])
  const done=l.task(task.id)
  assert.equal(done.status,'待验收')
  assert.ok(done.artifacts.includes('REPLY.md'))
  assert.equal(fs.readFileSync(path.join(root,'workspaces',task.id,'REPLY.md'),'utf8'),'## 状态\n- 在线\n- 一切正常\n')
  fs.appendFileSync(transcript,JSON.stringify(lines[2])+'\n')
  assert.equal(d.aliceFeishu.scan().length,0)
  assert.equal(parseReceipt({from:'alice',message_id:'x',text:'回执 #abcdef12'}),null)
  assert.equal(postText(JSON.stringify({zh_cn:{title:'标题',content:[[{tag:'text',text:'正文'}]]}})),'标题\n正文')
  assert.doesNotMatch(briefFor({id:short+'-0000',title:'t',description:'',acceptance_criteria:''}),/验收标准/)
})

test('agy 代理优先使用配置覆盖，格式无效时回退系统代理',()=>{
  assert.equal(systemProxyEnv('http://127.0.0.1:7897').HTTPS_PROXY,'http://127.0.0.1:7897')
  assert.equal(typeof systemProxyEnv('not a url'),'object')
})
