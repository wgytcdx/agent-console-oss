import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger,taskScope} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {Sweep} from '../src/sweep.mjs'
import {defaultPolicy} from '../src/quota-policy.mjs'
import {normalizeTitle,normalizeTitles} from '../src/title-normalizer.mjs'
import {executeMcpTool} from '../scripts/dot-mcp-server.mjs'

const segmenter=new Intl.Segmenter('zh',{granularity:'grapheme'})
const graphemeLen=s=>Array.from(segmenter.segment(s)).length

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-title-'))
  for(const dir of ['data','logs','workspaces']) fs.mkdirSync(path.join(root,dir))
  const ledger=new Ledger(root)
  t.after(()=>{try{ledger.db.close()}catch{}; fs.rmSync(root,{recursive:true,force:true})})
  return {root,ledger}
}

function mockDispatcher(ledger,{route=null,rows=null,collaboration=null}={}) {
  let issued=0, revoked=0
  const defaultRows=[{
    provider:'codearts',account_id:'acct',account:'free-user',plan:'free',
    healthy:true,availability:'verified',balance:null,expiring_batches:[]
  }]
  const d={
    ledger,
    cfg:{token:'secret-exec-token',readOnlyToken:'secret-ro-token',dotToken:'secret-dot-token'},
    policy:()=>defaultPolicy,
    collaboration,
    source:{directory:'/tmp/magpie',snapshot:()=>({rows:rows || defaultRows})},
    recommend:()=>({candidates:route?[route]:[]}),
    gateway:{
      issue:async(_name,r)=>{issued++; assert.equal(r.cost_limit_usd,0); return {id:'abcdef123456',key:'free-key'}},
      revoke:async id=>{revoked++; assert.equal(id,'abcdef123456')}
    }
  }
  return {d,counts:()=>({issued,revoked})}
}

async function freePort() {
  const s=net.createServer()
  s.listen(0,'127.0.0.1')
  await once(s,'listening')
  const {port}=s.address()
  await new Promise(resolve=>s.close(resolve))
  return port
}

test('单条整理规则、序列号保留、26 字素截断、首次留痕不覆盖与 force 重整',async t=>{
  const {ledger}=fixture(t)
  const task=ledger.create({title:'麻烦帮我修复导出报错',description:'导出 CSV 时接口返回 500',acceptance_criteria:'输出可复核'},'admin')
  const before=ledger.task(task.id)
  const {d}=mockDispatcher(ledger)

  const result=await normalizeTitle(d,task.id,{timeoutMs:1})
  const after=ledger.task(task.id)
  assert.equal(result.changed,true)
  assert.equal(result.source,'local')
  assert.match(after.title,/^修复·/)
  assert.equal(after.spec.original_title,'麻烦帮我修复导出报错')
  assert.equal(after.status_version,before.status_version)
  assert.equal(ledger.events(task.id).at(-1).event,'标题整理')
  // 已规范标题默认幂等跳过
  assert.equal((await normalizeTitle(d,task.id)).changed,false)

  // 含 [1/4] 序列号默认跳过，force: true 时强制整理并保留序列号，且二次整理不覆盖首次 original_title
  const seqTask=ledger.create({title:'[1/4] 帮我调研一下免费模型路由接口可行性评估方案',description:'调研'},'admin')
  assert.equal((await normalizeTitle(d,seqTask.id,{timeoutMs:1})).changed,false)
  const forced=await normalizeTitle(d,seqTask.id,{force:true,timeoutMs:1})
  assert.equal(forced.changed,true)
  assert.match(forced.title,/^调研·\[1\/4\]/)
  assert.ok(graphemeLen(forced.title)<=26)
  assert.equal(ledger.task(seqTask.id).spec.original_title,'[1/4] 帮我调研一下免费模型路由接口可行性评估方案')

  // 二次 force 整理用免费池给出新标题时，original_title 仍保留首次原标题
  const freeMock=mockDispatcher(ledger,{
    route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account_id:'acct',account:'free-user'}
  })
  const forcedAgain=await normalizeTitle(freeMock.d,seqTask.id,{
    force:true,
    fetchImpl:async()=>new Response(JSON.stringify({choices:[{message:{content:'调研·评估免费模型路由接口'}}]}),{status:200})
  })
  assert.equal(forcedAgain.changed,true)
  assert.equal(forcedAgain.title,'调研·[1/4]评估免费模型路由接口')
  assert.equal(ledger.task(seqTask.id).spec.original_title,'[1/4] 帮我调研一下免费模型路由接口可行性评估方案')

  // Emoji / 组合字素截断 ≤ 26 字素且不拆断代理对
  const emojiTask=ledger.create({title:'帮我优化🚀🔥✨🎉超长多阶段工作流列表展开与高亮渲染性能体验细节问题',description:'优化'},'admin')
  const emojiRes=await normalizeTitle(d,emojiTask.id,{timeoutMs:1})
  assert.equal(emojiRes.changed,true)
  assert.ok(graphemeLen(emojiRes.title)<=26)
  assert.equal(emojiRes.title.includes('\uFFFD'),false)
})

test('零现金保护：免费池正常调用，付费/auto/临期/余额零调用，超时/429/坏输出回退本地',async t=>{
  const {ledger}=fixture(t)

  // 1) 健康零现金免费池正常调用并吊销短期 Key
  const task=ledger.create({title:'请整理这个任务标题',description:'整理任务标题'},'admin')
  const okMock=mockDispatcher(ledger,{
    route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account_id:'acct',account:'free-user'}
  })
  let calls=0
  const result=await normalizeTitle(okMock.d,task.id,{fetchImpl:async(_url,options)=>{
    calls++
    assert.equal(options.body.includes('codearts/deepseek-v4.1-flash-1017'),true)
    return new Response(JSON.stringify({choices:[{message:{content:'优化·整理任务标题'}}]}),{status:200})
  }})
  assert.equal(result.source,'dsh')
  assert.equal(result.title,'优化·整理任务标题')
  assert.equal(calls,1)
  assert.deepEqual(okMock.counts(),{issued:1,revoked:1})

  // 2) 付费主池 / autoFallback / 临期体验包 / 现金余额渠道 -> 0 次签发、0 次调用
  const blockedCases=[
    {name:'paid-codex',route:{provider:'codex',model:'gpt-6.2-sol',kind:'subscription',account_id:'paid',account:'paid-user'}},
    {name:'auto-fallback',route:{provider:'auto',model:'deepseek-v4.1-flash',kind:'auto-fallback',account_id:'auto',account:'auto'}},
    {name:'expiring-pack',route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',expiry:true,account_id:'acct',account:'free-user'}},
    {name:'cash-balance',route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account_id:'acct',account:'free-user'},
      rows:[{provider:'codearts',account_id:'acct',account:'free-user',plan:'free',healthy:true,availability:'verified',balance:{amount:10,unit:'USD'},expiring_batches:[]}]},
    {name:'expiring-batch-row',route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account_id:'acct',account:'free-user'},
      rows:[{provider:'codearts',account_id:'acct',account:'free-user',plan:'free',healthy:true,availability:'verified',balance:null,expiring_batches:[{name:'b',remaining_amount:10,expires_at_utc:new Date(Date.now()+3600000).toISOString()}]}]}
  ]
  for(const tc of blockedCases) {
    const tItem=ledger.create({title:'请帮我分析'+tc.name,description:'分析'},'admin')
    const blocked=mockDispatcher(ledger,{route:tc.route,rows:tc.rows})
    let llmCalls=0
    const res=await normalizeTitle(blocked.d,tItem.id,{fetchImpl:async()=>{llmCalls++; return new Response('{}')}})
    assert.equal(res.ok,true,tc.name)
    assert.equal(res.source,'local',tc.name)
    assert.equal(llmCalls,0,tc.name+' 严禁调用付费/临期/auto 模型')
    assert.deepEqual(blocked.counts(),{issued:0,revoked:0},tc.name+' 严禁签发短期 Key')
  }

  // 3) 免费池返回 429 / 坏输出 / 超时 -> 全部安全回退本地且吊销已签发 Key
  const fallbackCases=[
    {name:'http-429',fn:async()=>new Response('rate limited',{status:429})},
    {name:'bad-html',fn:async()=>new Response(JSON.stringify({choices:[{message:{content:'开发·<script>alert(1)</script>'}}]}),{status:200})},
    {name:'bad-prefix',fn:async()=>new Response(JSON.stringify({choices:[{message:{content:'随便说一句话没有规范前缀'}}]}),{status:200})},
    {name:'timeout',fn:(_u,{signal})=>new Promise((_res,rej)=>{signal.addEventListener('abort',()=>rej(new Error('aborted')))})}
  ]
  for(const fc of fallbackCases) {
    const tItem=ledger.create({title:'麻烦优化一下'+fc.name,description:'优化'},'admin')
    const fm=mockDispatcher(ledger,{
      route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account_id:'acct',account:'free-user'}
    })
    const res=await normalizeTitle(fm.d,tItem.id,{fetchImpl:fc.fn,timeoutMs:40})
    assert.equal(res.ok,true,fc.name)
    assert.equal(res.changed,true,fc.name)
    assert.equal(res.source,'local',fc.name)
    assert.deepEqual(fm.counts(),{issued:1,revoked:1},fc.name+' 必须回收短期 Key')
  }
})

test('双轨归属 taskScope、created_by、历史 sweep 迁移、N+M=全部 与批量根任务过滤',async t=>{
  const {root,ledger}=fixture(t)
  const collab=new Collaboration(ledger,{root},{})
  const mineRoot=ledger.create({title:'帮我优化列表筛选',description:'优化筛选'},'admin')
  const dotRoot=ledger.create({title:'开发·支持批量整理',description:'支持'},'dot')
  const splitChild=ledger.create({title:'帮我拆分子任务验证',description:'子任务'},'admin',mineRoot.id)
  const sweepTask=ledger.create({title:'帮我巡检空闲免费池',description:'自动巡检',spec:{origin:'sweep_auto'}},'hub')
  const systemFlagTask=ledger.create({title:'系统后台巡检任务',description:'后台',spec:{system_task:true}},'admin')
  const seqRoot=ledger.create({title:'[1/4] 调研接口',description:'调研接口'},'admin')
  const legacySweep=ledger.create({title:'历史巡检建议单',description:'旧版巡检建单'},'admin')
  const legacyUnknown=ledger.create({title:'无据历史人工单',description:'留我的'},'admin')

  assert.equal(mineRoot.created_by,'admin')
  assert.equal(dotRoot.created_by,'dot')
  assert.equal(sweepTask.created_by,'hub')

  // 协作受管任务归 system
  collab.configure(mineRoot.id,{blind:true,review:true})
  const planJobId=ledger.tx(()=>collab.createJob(mineRoot,'plan-dsh',0,'方案'))
  const reviewJobId=ledger.tx(()=>collab.createJob(mineRoot,'review',1,'审查'))

  // 模拟旧数据库 auto_sweep_state 中的 sug:* 映射并重启 Ledger 触发迁移
  ledger.db.exec(`CREATE TABLE IF NOT EXISTS auto_sweep_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  ledger.db.prepare('INSERT INTO auto_sweep_state(key,value) VALUES(?,?)')
    .run('sug:old-run',JSON.stringify({s1:legacySweep.id}))
  ledger.db.close()

  const reopened=new Ledger(root)
  t.after(()=>{try{reopened.db.close()}catch{}})
  const reopenedCollab=new Collaboration(reopened,{root},{})

  assert.equal(reopened.task(legacySweep.id).spec.origin,'sweep_auto')
  assert.equal(taskScope(reopened.task(mineRoot.id),reopenedCollab.link(mineRoot.id)),'mine')
  assert.equal(taskScope(reopened.task(splitChild.id),reopenedCollab.link(splitChild.id)),'mine')
  assert.equal(taskScope(reopened.task(legacyUnknown.id),reopenedCollab.link(legacyUnknown.id)),'mine')
  assert.equal(taskScope(reopened.task(sweepTask.id),reopenedCollab.link(sweepTask.id)),'system')
  assert.equal(taskScope(reopened.task(systemFlagTask.id),reopenedCollab.link(systemFlagTask.id)),'system')
  assert.equal(taskScope(reopened.task(legacySweep.id),reopenedCollab.link(legacySweep.id)),'system')
  assert.equal(taskScope(reopened.task(planJobId),reopenedCollab.link(planJobId)),'system')
  assert.equal(taskScope(reopened.task(reviewJobId),reopenedCollab.link(reviewJobId)),'system')

  // 互斥计数恒等式 mine + system === all
  const allTasks=reopened.list()
  const mineCount=allTasks.filter(x=>taskScope(x,reopenedCollab.link(x.id))==='mine').length
  const sysCount=allTasks.filter(x=>taskScope(x,reopenedCollab.link(x.id))==='system').length
  assert.equal(mineCount+sysCount,allTasks.length)
  assert.equal(mineCount,5)
  assert.equal(sysCount,5)

  // 批量整理去重、跳过规范标题/序号标题/子任务/系统任务，只改符合条件的 mine 根任务
  const {d}=mockDispatcher(reopened,{collaboration:reopenedCollab})
  const batch=await normalizeTitles(d,[
    dotRoot.id,mineRoot.id,mineRoot.id,seqRoot.id,splitChild.id,sweepTask.id,planJobId
  ],{timeoutMs:1})
  assert.equal(batch.changed,1)
  assert.equal(batch.skipped,5)
  assert.equal(reopened.task(mineRoot.id).spec.original_title,'帮我优化列表筛选')
  assert.equal(reopened.task(splitChild.id).title,'帮我拆分子任务验证')
  assert.equal(reopened.task(sweepTask.id).title,'帮我巡检空闲免费池')
  assert.equal(reopened.task(dotRoot.id).title,'开发·支持批量整理')
  assert.equal(reopened.task(seqRoot.id).title,'[1/4] 调研接口')
})

test('副作用隔离：整理标题不令巡检建议失效，Collaboration.packet 摘要以原标题为基准且真实产物变化仍触发复审',async t=>{
  const {root,ledger}=fixture(t)
  const task=ledger.create({
    title:'帮我修复工作台导出按钮报错',
    description:'点击导出后接口 500',
    acceptance_criteria:'导出成功',
    assignee:'whale'
  },'admin')

  // 1) Sweep 巡检记录绑定 task.status_version
  const fakeDisp={
    ledger,
    root,
    cfg:{token:'t'},
    policy:()=>defaultPolicy,
    routingAdvice:()=>({dsh:{route:{provider:'codearts',model:'deepseek-v4.1-flash-1017',kind:'free',account:'u',account_id:'a'}}}),
    source:{publicSnapshot:()=>({rows:[]}),snapshot:()=>({rows:[]})},
    isManuallyPaused:()=>false
  }
  const sweep=new Sweep(ledger,fakeDisp,{token:'t'},{clock:()=>new Date('2026-12-02T16:05:00+08:00')})
  const sweepId=sweep.poll({force:true,slotOverride:'test-slot'})
  assert.equal(typeof sweepId,'string')
  assert.equal(sweep.pending(sweepId,task.id).task_id,task.id)

  // 2) Collaboration.packet() 在整理标题前后哈希保持一致
  const ws=path.join(root,'workspaces',task.id)
  fs.mkdirSync(ws,{recursive:true})
  fs.writeFileSync(path.join(ws,'REPLY.md'),'# 初版交付说明\n已修复导出逻辑。\n')
  ledger.db.prepare(`UPDATE tasks SET artifacts='["REPLY.md"]' WHERE id=?`).run(task.id)
  const collab=new Collaboration(ledger,{root},{})
  const hashBefore=collab.packet(ledger.task(task.id)).hash

  const {d}=mockDispatcher(ledger,{collaboration:collab})
  const norm=await normalizeTitle(d,task.id,{timeoutMs:1})
  assert.equal(norm.changed,true)

  // 巡检待确认依然有效（status_version 未被标题整理递增）
  assert.equal(sweep.pending(sweepId,task.id).task_id,task.id)
  // 审查摘要哈希不变
  assert.equal(collab.packet(ledger.task(task.id)).hash,hashBefore)

  // 实际产物发生变化后，审查摘要哈希必定变化触发复审
  fs.writeFileSync(path.join(ws,'REPLY.md'),'# 修改后交付说明\n新增边界校验。\n')
  assert.notEqual(collab.packet(ledger.task(task.id)).hash,hashBefore)
})

test('HTTP 接口鉴权(401/403)、执行整理、只读脱敏与 本机 Codex MCP 工具端到端',async t=>{
  const hubRoot=fs.mkdtempSync(path.join(os.tmpdir(),'hub-title-http-'))
  for(const dir of ['data','logs','workspaces']) fs.mkdirSync(path.join(hubRoot,dir))
  t.after(()=>fs.rmSync(hubRoot,{recursive:true,force:true}))

  const port=await freePort()
  const token=randomBytes(24).toString('hex')
  const ro=randomBytes(24).toString('hex')
  const dotToken=randomBytes(24).toString('hex')
  fs.writeFileSync(path.join(hubRoot,'config.json'),JSON.stringify({port,tailscaleIp:'',token}),{mode:0o600})
  fs.writeFileSync(path.join(hubRoot,'data','dashboard-auth.json'),JSON.stringify({token:ro}),{mode:0o600})
  fs.writeFileSync(path.join(hubRoot,'data','dot-auth.json'),JSON.stringify({token:dotToken}),{mode:0o600})

  const seedLedger=new Ledger(hubRoot)
  const t1=seedLedger.create({title:`帮我修复 ${token} 导出报错`,description:'修复导出'},'admin')
  const t2=seedLedger.create({title:'请帮我优化筛选速度',description:'优化筛选'},'admin')
  const t3=seedLedger.create({title:'帮我调研日志压缩方案',description:'调研'},'admin')
  seedLedger.db.close()

  const serverEntry=fileURLToPath(new URL('../src/server.mjs',import.meta.url))
  const child=spawn(process.execPath,[serverEntry],{env:{...process.env,HUB_HOME:hubRoot},stdio:'ignore'})
  t.after(()=>{try{child.kill('SIGTERM')}catch{}})

  const base=`http://127.0.0.1:${port}`
  let ready=false
  for(let i=0;i<40;i++) {
    try {
      const r=await fetch(`${base}/health`,{headers:{Authorization:`Bearer ${token}`}})
      if(r.ok) {ready=true; break}
    } catch {}
    await sleep(80)
  }
  assert.equal(ready,true,'Hub HTTP 服务应正常启动')

  // 401 未鉴权 & 只读令牌
  const unauth=await fetch(`${base}/tasks/${t1.id}/normalize-title`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
  assert.equal(unauth.status,401)
  const roRes=await fetch(`${base}/api/console/tasks/normalize-titles`,{
    method:'POST',
    headers:{Authorization:`Bearer ${ro}`,Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({ids:[t1.id]})
  })
  assert.equal(roRes.status,401)

  // 403 跨源写拦截
  const badOrigin=await fetch(`${base}/tasks/${t1.id}/normalize-title`,{
    method:'POST',
    headers:{Authorization:`Bearer ${token}`,Origin:'http://evil.example','Content-Type':'application/json'},
    body:'{}'
  })
  assert.equal(badOrigin.status,403)

  // 200 单条整理 + 只读视图脱敏 original_title
  const singleRes=await fetch(`${base}/tasks/${t1.id}/normalize-title`,{
    method:'POST',
    headers:{Authorization:`Bearer ${token}`,Origin:base,'Content-Type':'application/json'},
    body:JSON.stringify({})
  })
  assert.equal(singleRes.status,200)
  const singleJson=await singleRes.json()
  assert.equal(singleJson.changed,true)
  assert.equal(singleJson.title.includes(token),false)

  const roView=await fetch(`${base}/api/dashboard/tasks/${t1.id}`,{headers:{Authorization:`Bearer ${ro}`}}).then(r=>r.json())
  assert.equal(roView.task_scope,'mine')
  assert.equal(String(roView.spec.original_title || '').includes(token),false)
  assert.match(roView.spec.original_title,/\[已隐藏\]/)

  // 本机 Codex MCP 单条与批量工具
  const mcpSingle=await executeMcpTool('console_task_action',{task_id:t2.id,action:'normalize-title',payload:{}},{baseUrl:base,token:dotToken})
  assert.equal(mcpSingle.changed,true)
  assert.match(mcpSingle.title,/^优化·/)

  const mcpBatch=await executeMcpTool('console_policy_and_admin',{operation:'normalize_titles',payload:{ids:[t2.id,t3.id]}},{baseUrl:base,token:dotToken})
  assert.equal(mcpBatch.changed,1)
  assert.equal(mcpBatch.skipped,1)

  const t2Events=await fetch(`${base}/tasks/${t2.id}/events`,{headers:{Authorization:`Bearer ${token}`}}).then(r=>r.json())
  assert.equal(t2Events.at(-1).event,'标题整理')
  assert.equal(t2Events.at(-1).actor,'dot')
})
