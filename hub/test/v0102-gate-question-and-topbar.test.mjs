import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Sweep} from '../src/sweep.mjs'
import {seatbelt as codexSeatbelt} from '../src/adapters/codex-run.mjs'
import {profile as dshProfile,resolveDshToolchain,seatbelt as dshSeatbelt} from '../src/adapters/dsh-run.mjs'
import {isNetworkGateApproved} from '../src/gate-question.mjs'

function makeTempHub(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0102-')))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,sub),{recursive:true,mode:0o700})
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
    directory:'',
    live:[],
    probes:{},
    usage:()=>[],
    refresh:async()=>{},
    publicSnapshot:()=>({collected_at:nowIso(),providers:[],rows:[]}),
    snapshot:()=>({
      collected_at:nowIso(),
      providers:[
        {id:'codex',off:false,models:['gpt-6.2-sol']},
        {id:'workbuddy',off:false,models:['deepseek-v4.1-flash']}
      ],
      rows:[
        {
          provider:'codex',account_id:'codex-plus',account:'plus-user',plan:'plus',
          availability:'verified',healthy:true,provider_read_at:nowIso(),expiring_batches:[],
          windows:[{name:'5h',pool:'primary',duration_seconds:18000,remaining_pct:85,provider_read_at:nowIso(),resets_at_utc:futureIso}]
        },
        {
          provider:'workbuddy',account_id:'wb-1',account:'wb-user',plan:'free',
          availability:'verified',healthy:true,provider_read_at:nowIso(),expiring_batches:[],
          windows:[{name:'daily',pool:'primary',duration_seconds:86400,remaining_pct:90,provider_read_at:nowIso(),resets_at_utc:futureIso}]
        }
      ]
    })
  }
}

async function waitUntil(fn,timeoutMs=3000) {
  const deadline=Date.now()+timeoutMs
  while(Date.now()<deadline) {
    const val=await fn()
    if(val) return val
    await sleep(20)
  }
  throw new Error('waitUntil timed out')
}

test('v0.10.2：默认沙箱禁外网，管理员审批通过后精准放开 Codex / DSH 外网检索且保持文件写入边界',t=>{
  const home='/tmp/fake-home', cwd='/tmp/fake-cwd', ws='/tmp/fake-ws'
  const defaultCodexSb=codexSeatbelt(home,cwd,43123,{workspace:ws})
  assert.match(defaultCodexSb,/\(allow network-outbound \(remote ip "localhost:43123"\)\)/)
  assert.doesNotMatch(defaultCodexSb,/\(allow network-outbound\)\s*$/m)

  const approvedCodexSb=codexSeatbelt(home,cwd,43123,{workspace:ws,allowNetwork:true})
  assert.match(approvedCodexSb,/\(allow network-outbound\)/)
  assert.match(approvedCodexSb,/com\.apple\.dnssd\.service/)
  assert.match(approvedCodexSb,/\(allow file-write\* \(subpath "\/tmp\/fake-home"\) \(subpath "\/tmp\/fake-cwd"\) \(subpath "\/tmp\/fake-ws"\)/)

  const defaultDshSb=dshSeatbelt(home,cwd,ws,43124)
  assert.match(defaultDshSb,/\(allow network-outbound \(remote ip "localhost:43124"\)\)/)
  const approvedDshSb=dshSeatbelt(home,cwd,ws,43124,null,{allowNetwork:true})
  assert.match(approvedDshSb,/\(allow network-outbound\)/)

  // Verify DSH profile unlocks web/bash plugins only when allowNetwork=true
  const tmpHome1=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-prof-off-'))
  const tmpHome2=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-prof-on-'))
  t.after(()=>{
    fs.rmSync(tmpHome1,{recursive:true,force:true})
    fs.rmSync(tmpHome2,{recursive:true,force:true})
  })
  const dshEntry=resolveDshToolchain()?.dshEntry
  if(dshEntry && fs.existsSync(dshEntry)) {
    dshProfile(tmpHome1,43124,'workbuddy/deepseek-v4.1-flash',{allowNetwork:false})
    const ymlOff=fs.readFileSync(path.join(tmpHome1,'profiles','headless','cordis.patch.yml'),'utf8')
    assert.match(ymlOff,/- id: tool-web\n  disabled: true/)
    assert.match(ymlOff,/- id: web-fetch-http\n  disabled: true/)

    dshProfile(tmpHome2,43124,'workbuddy/deepseek-v4.1-flash',{allowNetwork:true})
    const ymlOn=fs.readFileSync(path.join(tmpHome2,'profiles','headless','cordis.patch.yml'),'utf8')
    assert.doesNotMatch(ymlOn,/- id: tool-web\n  disabled: true/)
    assert.doesNotMatch(ymlOn,/- id: web-fetch-http\n  disabled: true/)
    assert.doesNotMatch(ymlOn,/- id: tool-bash\n  disabled: true/)
  }
})

test('v0.10.2：执行者发起 ask_question 门禁提问 -> 待门禁确认 -> 管理员通过自动放行外网续跑 / 不通过离线续跑或打回',async t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  const cfg={
    token:'t'.repeat(40),
    readOnlyToken:'r'.repeat(40),
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy']},
    phase2:{agyEnabled:true,codexFullRouting:true}
  }
  const seenRuns=[]
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source:makeFakeSource(),
    gateway:{
      issue:async id=>({id:'gk-'+id,key:'sk-'+id}),
      revoke:async()=>true
    },
    codexHealth:()=>true,
    dshHealth:()=>true,
    codexExecutor:async({task,workspace,brief})=>{
      const netAllowed=isNetworkGateApproved(task)
      seenRuns.push({id:task.id,netAllowed,brief})
      if(!netAllowed && task.spec?.gate_approval?.approved!==false) {
        fs.writeFileSync(path.join(workspace,'ASK_QUESTION.json'),JSON.stringify({
          kind:'network_access',
          question:'本任务需查询 npm 最新包版本与 GitHub 仓库 Release 信息，是否放开外网门禁？',
          reason:'默认沙箱无法连接 registry.npmjs.org 与 api.github.com'
        }))
        return {error:true,detail:'等待管理员门禁确认'}
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),netAllowed
        ? '# 联网检索已完成\n\n已成功拉取最新外部版本信息。\n'
        : '# 离线沙箱交付\n\n已按管理员要求仅基于本地信息交付。\n')
      return {detail:'已完成'}
    },
    executor:async({task,workspace})=>{
      // Simulate a rogue executor trying to emit ASK_QUESTION.json even after admin denied it
      fs.writeFileSync(path.join(workspace,'ASK_QUESTION.json'),JSON.stringify({
        kind:'network_access',
        question:'请求联网查询',
        reason:'需要查询外部网页'
      }))
      if(task.spec?.gate_approval?.approved===false) {
        fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 离线交付完成\n')
        return {detail:'离线完成'}
      }
      return {error:true,detail:'等待门禁'}
    }
  })
  const sweep=new Sweep(ledger,dispatcher,cfg)

  // 1) Approve path: ask_question -> 待门禁确认 -> approve -> auto-resume with network unlocked -> 待验收
  const t1=ledger.tx(()=>ledger.create({
    title:'检索最新前端框架 Release 说明',
    description:'查询外部最新发布日志并整理对比报告',
    assignee:'codex'
  }))
  dispatcher.start(t1.id)
  const paused1=await waitUntil(()=>{
    const v=dispatcher.view(ledger.task(t1.id))
    return v.waiting_on==='待门禁确认' ? v : null
  })
  assert.equal(paused1.status,'已分派')
  assert.equal(Boolean(paused1.interrupted),false,'门禁提问暂停不应被标记为异常执行中断')
  assert.match(paused1.blocker_detail,/registry\.npmjs\.org/)
  assert.equal(seenRuns[0].netAllowed,false)
  assert.match(seenRuns[0].brief,/ASK_QUESTION\.json/)

  // Raw start() and Sweep must NOT bypass pending gate confirmation
  assert.throws(()=>dispatcher.start(t1.id),/请先选择「通过」或「不通过」/)
  const sweepRes=sweep.poll({force:true})
  const sweepItems=JSON.parse(ledger.db.prepare('SELECT items FROM sweep_runs ORDER BY rowid DESC LIMIT 1').get()?.items || '[]')
  assert.equal(sweepItems.some(i=>i.task_id===t1.id),false,'智能巡检不应自动派发待门禁确认的任务')

  // Admin approves gate -> automatically unlocks network and re-dispatches Run #2 to 待验收!
  dispatcher.answerGateQuestion(t1.id,{
    decision:'approve',
    note:'允许访问 npm 与 GitHub 官方公开接口'
  })
  const done1=await waitUntil(()=>{
    const v=dispatcher.view(ledger.task(t1.id))
    return v.status==='待验收' ? v : null
  })
  assert.equal(done1.spec.gate_approval.approved,true)
  assert.equal(done1.spec.gate_approval.allow_network,true)
  assert.equal(seenRuns[1].netAllowed,true,'第二轮续跑必须携带已放行的外网门禁标记')
  assert.match(seenRuns[1].brief,/管理员门禁裁决（ask_question 已通过）/)
  assert.ok(fs.existsSync(path.join(root,'workspaces',t1.id,'QUESTION_ANSWER.md')))

  // 2) Deny (keep sandbox) path + anti-loop protection
  const t2=ledger.tx(()=>ledger.create({
    title:'整理本地与外部配置差异',
    description:'梳理配置项',
    assignee:'whale'
  }))
  dispatcher.start(t2.id)
  await waitUntil(()=>dispatcher.view(ledger.task(t2.id)).waiting_on==='待门禁确认')
  dispatcher.answerGateQuestion(t2.id,{
    decision:'deny',
    close_task:false,
    note:'不放开外网，仅基于本地配置输出'
  })
  const done2=await waitUntil(()=>{
    const v=dispatcher.view(ledger.task(t2.id))
    return v.status==='待验收' ? v : null
  })
  assert.equal(done2.spec.gate_approval.approved,false)
  assert.equal(done2.waiting_on,'待人工确认','已被拒绝过外网门禁的任务不得再次死循环进入待门禁确认')

  // 3) Deny + close_task path -> 已打回
  const t3=ledger.tx(()=>ledger.create({
    title:'外部舆情实时抓取',
    description:'抓取外部网站',
    assignee:'whale'
  }))
  dispatcher.start(t3.id)
  await waitUntil(()=>dispatcher.view(ledger.task(t3.id)).waiting_on==='待门禁确认')
  const rejected3=dispatcher.answerGateQuestion(t3.id,{
    decision:'deny',
    close_task:true,
    note:'当前环境不允许执行外部爬虫抓取'
  })
  assert.equal(rejected3.status,'已打回')
})

test('v0.10.2：顶部配置栏右侧仅保留「新建任务 → 消息 → 最右侧头像」且头像下拉按三层功能分类',()=>{
  const html=fs.readFileSync(new URL('../src/dashboard/dashboard.html',import.meta.url),'utf8')
  const css=fs.readFileSync(new URL('../src/dashboard/dashboard.css',import.meta.url),'utf8')
  const js=fs.readFileSync(new URL('../src/dashboard/dashboard.js',import.meta.url),'utf8')

  const idxCreate=html.indexOf('id="quick-create"')
  const idxNotif=html.indexOf('id="notif-wrap"')
  const idxAvatar=html.indexOf('id="avatar-wrap"')
  const idxDropdown=html.indexOf('id="avatar-dropdown"')
  assert.ok(idxCreate>0 && idxNotif>idxCreate && idxAvatar>idxNotif,'顶部右侧 DOM 顺序必须为：新建任务 -> 消息 -> 最右侧头像')
  assert.ok(idxDropdown>idxAvatar,'头像下拉菜单挂载在最右侧头像容器内')

  // CSS explicit visual order matches DOM order (1 -> 2 -> 3)
  assert.match(css,/#quick-create\{order:1\}/)
  assert.match(css,/#notif-wrap\{order:2\}/)
  assert.match(css,/#avatar-wrap\{order:3\}/)

  // Three functional categories inside avatar dropdown
  assert.match(html,/账户与连接会话/)
  assert.match(html,/外观与主题风格/)
  assert.match(html,/交互与通知偏好/)
  for(const id of ['id="seg-style"','id="seg-mode"','id="reduce"','id="logout"','id="avatar-notif-perm"']) {
    assert.ok(html.slice(idxDropdown).includes(id),`其余配置控件 ${id} 应收纳在头像分类下拉菜单中`)
  }
  assert.ok(js.includes('renderGateQuestionCard') && js.includes('answer-question'),'前端已接入交互式门禁确认卡片')
})
