import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {detectUninspectedSourceReport,Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {seatbelt as codexSeatbelt} from '../src/adapters/codex-run.mjs'

function initSampleRepo(dir) {
  fs.mkdirSync(dir,{recursive:true})
  execFileSync('/usr/bin/git',['-C',dir,'init','-b','main'])
  fs.writeFileSync(path.join(dir,'TASK_LIFECYCLE.md'),'# Sample Lifecycle\n')
  fs.writeFileSync(path.join(dir,'index.mjs'),'export const ready = true\n')
  execFileSync('/usr/bin/git',['-C',dir,'add','.'])
  execFileSync('/usr/bin/git',['-C',dir,'-c','user.name=Test','-c','user.email=test@local','commit','-m','init'])
  return fs.realpathSync(dir)
}

function createEnv(t,{codexExecutor,agyExecutor,dshExecutor,agyReady=true}={}) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-walkthrough-gate-')))
  const root=path.join(tmp,'hub')
  const repo=initSampleRepo(path.join(tmp,'repo'))
  for(const sub of ['data','workspaces','logs']) fs.mkdirSync(path.join(root,sub),{recursive:true,mode:0o700})
  const cfg={
    token:'t'.repeat(32),
    readOnlyToken:'r'.repeat(32),
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy'],codexRepositories:[repo]},
    phase2:{agyEnabled:true,codexFullRouting:true}
  }
  const ledger=new Ledger(root)
  const fakeSnapshot=()=>({
    collected_at:new Date().toISOString(),
    providers:[
      {id:'antigravity',off:false,models:['gemini-4-neon-high','claude-sonnet-5-5-high']},
      {id:'codex',off:false,models:['gpt-6.2-sol']},
      {id:'workbuddy',off:false,models:['deepseek-v4.1-flash']}
    ],
    groups:[{model:'gpt-6.2-sol',disabled:false,members:['codex/plus']}],
    rows:[
      {
        provider:'antigravity',
        account:'fixture-account@gmail.com',
        account_id:'agy-ultra',
        availability:'verified',
        healthy:true,
        provider_read_at:new Date().toISOString(),
        windows:[{name:'Gemini · 5 hours',pool:'primary',duration_seconds:18000,remaining_pct:95,resets_at_utc:new Date(Date.now()+14400000).toISOString()}]
      },
      {
        provider:'codex',
        account:'codex-main',
        account_id:'codex-1',
        plan:'plus',
        availability:'verified',
        healthy:true,
        provider_read_at:new Date().toISOString(),
        windows:[{name:'5 hours',pool:'primary',duration_seconds:18000,remaining_pct:90,resets_at_utc:new Date(Date.now()+14400000).toISOString()}]
      },
      {
        provider:'workbuddy',
        account:'wb-1',
        account_id:'wb-1',
        availability:'verified',
        healthy:true,
        provider_read_at:new Date().toISOString(),
        windows:[{name:'5 hours',pool:'daily',duration_seconds:18000,remaining_pct:90,resets_at_utc:new Date(Date.now()+14400000).toISOString()}]
      }
    ]
  })
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    agyHealth:()=>agyReady,
    codexHealth:()=>true,
    dshHealth:()=>true,
    source:{snapshot:fakeSnapshot,usage:()=>[],live:[1],probes:{},refresh:async()=>{}},
    gateway:{
      issue:async runId=>({id:'cafe1234beef',key:`k-${runId}`,expiresAt:new Date(Date.now()+1800000).toISOString()}),
      revoke:async()=>{}
    },
    ...(codexExecutor && {codexExecutor}),
    ...(agyExecutor && {agyExecutor}),
    ...(dshExecutor && {executor:dshExecutor})
  })
  const collaboration=new Collaboration(ledger,dispatcher,cfg)
  dispatcher.collaboration=collaboration
  t.after(async()=>{
    await dispatcher.stop()
    ledger.db.close()
    fs.rmSync(tmp,{recursive:true,force:true})
  })
  return {tmp,root,repo,ledger,dispatcher,collaboration}
}

test('macOS 只读 Seatbelt：单层外层沙箱允许读取源码与运行 git，同时内核级拦截任何仓库写入',t=>{
  if(process.platform!=='darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
    t.skip('仅在 macOS 上验证 sandbox-exec')
    return
  }
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-sb-ro-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const home=path.join(tmp,'home')
  fs.mkdirSync(home,{mode:0o700})
  const repo=initSampleRepo(path.join(tmp,'repo'))
  const profile=codexSeatbelt(home,repo,43210,{writeWorkspace:false,workspace:home,repoPath:repo})

  const sbEnv={
    HOME:home,
    TMPDIR:home,
    PATH:'/Library/Developer/CommandLineTools/usr/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    LANG:'en_US.UTF-8'
  }
  const readRes=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/sh','-c','cat TASK_LIFECYCLE.md'],{cwd:repo,env:sbEnv})
  assert.equal(readRes.status,0)
  assert.match(readRes.stdout.toString(),/Sample Lifecycle/)

  const gitRes=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/sh','-c','git rev-parse --short HEAD'],{cwd:repo,env:sbEnv})
  assert.equal(gitRes.status,0,gitRes.stderr.toString())
  assert.match(gitRes.stdout.toString().trim(),/^[0-9a-f]{7,}$/)

  const writeRes=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/sh','-c','echo bad > SHOULD_NOT_WRITE.txt'],{cwd:repo,env:sbEnv})
  assert.notEqual(writeRes.status,0)
  assert.equal(fs.existsSync(path.join(repo,'SHOULD_NOT_WRITE.txt')),false)
})

test('源码走查核验门禁：报告未读到源码时禁止进待验收，历史已结算未核实报告禁止汇总/通过并支持打回重跑',async t=>{
  let codexAttempt=0
  const uninspectedChecklist=[
    '# REPLY.md · Agent Console 生命周期可靠性走查',
    '',
    '**交付状态：仓库读取受阻。本报告提供独立覆盖矩阵、风险核查顺序和隔离回归方案。当前源码发现、版本和行号均未核实。**',
    '',
    '| 项目 | 本轮结果 |',
    '|---|---|',
    '| 版本、分支、提交及工作区差异 | 未读取 |',
    '',
    '当前矩阵和优先级可供安排走查，不能作为项目缺陷或验收结论。'
  ].join('\n')

  const verifiedReport=[
    '# REPLY.md · 真实源码走查报告',
    '',
    '- 基线已核对 `TASK_LIFECYCLE.md` 与 `index.mjs`（第 1 行 `export const ready = true`）。',
    '- 同时核对了 `detectUninspectedSourceReport` 对 `交付状态：仓库读取受阻` 与 `sandbox-exec: sandbox_apply: Operation not permitted` 的门禁拦截逻辑。',
    '- **P1 发现**：`hub/src/server.mjs:74` 已固定 `bootHead` 防止未重载误报。'
  ].join('\n')

  // 验证代码块/反引号中引用沙箱或门禁字样绝不误伤真实走查报告
  assert.ok(detectUninspectedSourceReport(uninspectedChecklist))
  assert.equal(detectUninspectedSourceReport(verifiedReport),null)

  const {root,repo,ledger,dispatcher,collaboration}=createEnv(t,{
    codexExecutor:async({workspace})=>{
      codexAttempt++
      fs.writeFileSync(path.join(workspace,'REPLY.md'),codexAttempt===1 ? uninspectedChecklist : verifiedReport)
      return {error:false,detail:'ok'}
    },
    agyExecutor:async({workspace})=>{
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Gemini 真实源码方案\n\n已核查 `index.mjs:1`。\n')
      return {error:false,detail:'ok'}
    }
  })

  // 1) 新运行产出「未读源码走查清单」→ 结算门禁直接拦截退回已分派（不进待验收）
  const parent=ledger.create({
    title:'全局边界扫描：任务流转、可观测性与恢复',
    description:'先读 TASK_LIFECYCLE.md 再核对源码',
    acceptance_criteria:'两路独立方案均核实源码',
    lead:'dot',
    repository:repo
  })
  collaboration.configure(parent.id,{blind:true,review:false,sides:['plan-codex','plan-gemini']})
  const launched=collaboration.launch(parent.id,'plan')
  const codexJobId=launched.jobs.find(j=>j.kind==='plan-codex').id
  const geminiJobId=launched.jobs.find(j=>j.kind==='plan-gemini').id

  await dispatcher.jobs.get(codexJobId)?.done
  await dispatcher.jobs.get(geminiJobId)?.done

  assert.equal(ledger.task(codexJobId).status,'已分派','未读到源码的报告不得进入待验收')
  assert.equal(ledger.task(geminiJobId).status,'待验收')
  assert.ok(dispatcher.interruption(ledger.task(codexJobId)),'应记录源码走查门禁中断原因')
  assert.match(dispatcher.interruption(ledger.task(codexJobId)).detail,/源码走查门禁拦截/)

  // 2) 模拟历史任务（如 #15f6783a）在旧版已进入「待验收」但 REPLY.md 实际未查源码：
  //    taskChecks 标红、禁止验收通过、禁止双盲汇总，并在引导条给出 rework_plan 打回重跑入口
  const wsCodex=path.join(root,'workspaces',codexJobId)
  fs.mkdirSync(wsCodex,{recursive:true})
  fs.writeFileSync(path.join(wsCodex,'REPLY.md'),uninspectedChecklist)
  ledger.db.prepare("UPDATE tasks SET status='待验收',artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md','TASK.md']),codexJobId)
  ledger.event(codexJobId,'codex-plan','待验收','模拟旧版历史结算')

  const checks=dispatcher.taskChecks(ledger.task(codexJobId))
  assert.equal(checks.find(c=>c.name==='源码已核验')?.status,'fail')
  assert.throws(()=>dispatcher.review(codexJobId,'approve','尝试直接通过','admin'),{status:409,code:'source_unverified'})
  assert.throws(()=>collaboration.launch(parent.id,'merge'),{status:409,code:'collaboration_source_unverified'})

  const collabView=collaboration.view(parent.id)
  assert.equal(collabView.next_guide?.action_key,'rework_plan')
  assert.equal(collabView.next_guide?.target_job_id,codexJobId)
  assert.ok(collabView.jobs.find(j=>j.id===codexJobId)?.source_unverified)

  // 3) 打回重跑该分支后产出真实核实源码的报告 → 正常进入待验收并允许汇总
  dispatcher.review(codexJobId,'reject','未能读取仓库源码，打回重跑只读走查','admin')
  assert.equal(ledger.task(codexJobId).status,'已分派')
  assert.equal(fs.existsSync(path.join(wsCodex,'REPLY.md')),false,'打回未查源码报告时应清理失效的旧 REPLY.md')

  dispatcher.start(codexJobId)
  await dispatcher.jobs.get(codexJobId)?.done
  assert.equal(ledger.task(codexJobId).status,'待验收')
  assert.equal(dispatcher.taskChecks(ledger.task(codexJobId)).find(c=>c.name==='源码已核验')?.status,'pass')
  assert.equal(collaboration.view(parent.id).next_guide?.action_key,'merge')
})

test('未启动分支恢复入口：双盲方案、汇总、只读审查处于已分派未启动时均暴露明确单路恢复入口',async t=>{
  const {repo,ledger,dispatcher,collaboration}=createEnv(t,{
    codexExecutor:async({workspace})=>{
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Codex 方案\n\n已核实 `index.mjs`。\n')
      return {error:false,detail:'ok'}
    },
    dshExecutor:async({workspace})=>{
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 主任务完成\n')
      return {error:false,detail:'ok'}
    }
  })

  // 1) 双盲分支创建后未启动（即使无拒绝派单事件，如创建后重启遗留）也绝不退化为无入口的「待拆解」
  const p1=ledger.create({title:'未启动分支测试',description:'说明',acceptance_criteria:'标准',lead:'dot',repository:repo})
  collaboration.configure(p1.id,{blind:true,review:true,sides:['plan-codex','plan-gemini']})
  const c1=ledger.create({title:'Codex 独立方案',description:'d',acceptance_criteria:'c',assignee:'codex-plan',repository:repo},'hub')
  const g1=ledger.create({title:'Gemini 独立方案',description:'d',acceptance_criteria:'c',assignee:'gemini-plan',repository:repo},'hub')
  ledger.db.prepare('INSERT INTO collaboration_jobs(task_id,kind,round,job_id) VALUES(?,?,0,?),(?,?,0,?)')
    .run(p1.id,'plan-codex',c1.id,p1.id,'plan-gemini',g1.id)
  const wsC1=path.join(dispatcher.root,'workspaces',c1.id)
  fs.mkdirSync(wsC1,{recursive:true})
  fs.writeFileSync(path.join(wsC1,'REPLY.md'),'# Codex 方案\n已读 `index.mjs`。\n')
  ledger.db.prepare("UPDATE tasks SET status='待验收',artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md']),c1.id)

  const v1=collaboration.view(p1.id)
  assert.equal(v1.next_guide?.needs_human,true)
  assert.equal(v1.next_guide?.action_key,'retry_plan')
  assert.equal(v1.next_guide?.target_job_id,g1.id)
  assert.equal(v1.jobs.find(j=>j.id===g1.id)?.unstarted,true)

  // 2) merge 创建后停在已分派 → 暴露 retry_merge
  const wsG1=path.join(dispatcher.root,'workspaces',g1.id)
  fs.mkdirSync(wsG1,{recursive:true})
  fs.writeFileSync(path.join(wsG1,'REPLY.md'),'# Gemini 方案\n已读 `index.mjs`。\n')
  ledger.db.prepare("UPDATE tasks SET status='待验收',artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md']),g1.id)
  const m1=ledger.create({title:'双盲方案汇总',description:'d',acceptance_criteria:'c',assignee:'dsh'},'hub')
  ledger.db.prepare('INSERT INTO collaboration_jobs(task_id,kind,round,job_id) VALUES(?,?,0,?)').run(p1.id,'merge',m1.id)

  const vMerge=collaboration.view(p1.id)
  assert.equal(vMerge.next_guide?.action_key,'retry_merge')
  assert.equal(vMerge.next_guide?.target_job_id,m1.id)

  // 3) review 创建后停在已分派 → 暴露 retry_review，绝不误报「提出 0 项关注」
  const p2=ledger.create({title:'主任务审查恢复测试',description:'说明',acceptance_criteria:'标准',assignee:'dsh'})
  collaboration.configure(p2.id,{blind:false,review:true})
  dispatcher.start(p2.id)
  await dispatcher.jobs.get(p2.id)?.done
  assert.equal(ledger.task(p2.id).status,'待验收')
  const r1=ledger.create({title:'Codex 只读审查',description:'d',acceptance_criteria:'c',assignee:'codex-review'},'hub')
  ledger.db.prepare('INSERT INTO collaboration_jobs(task_id,kind,round,job_id,packet_digest) VALUES(?,?,1,?,?)')
    .run(p2.id,'review',r1.id,'digest-1')

  const vRev=collaboration.view(p2.id)
  assert.equal(vRev.next_guide?.action_key,'retry_review')
  assert.equal(vRev.next_guide?.target_job_id,r1.id)
  assert.doesNotMatch(vRev.next_guide?.phase_label || '',/0 项关注/)

  // 4) 前端静态契约核验：引导条与父任务操作区均包含恢复启动与版本待重载提示
  const dashSrc=fs.readFileSync(new URL('../src/dashboard/dashboard.js',import.meta.url),'utf8')
  assert.match(dashSrc,/guide\.action_key==='rework_plan'/)
  assert.match(dashSrc,/\['retry_plan','retry_merge','retry_review','retry_arbiter'\]\.includes\(guide\.action_key\)/)
  assert.match(dashSrc,/恢复启动未运行子分支/)
  assert.match(dashSrc,/meta\.reload_needed/)
})
