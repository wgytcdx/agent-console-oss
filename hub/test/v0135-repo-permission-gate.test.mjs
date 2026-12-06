import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {buildGateQuestionBrief,extractPendingGateQuestion,formatQuestionAnswerMarkdown} from '../src/gate-question.mjs'
import {discoverLocalAndroidSdks,resolveSandboxPolicy} from '../src/sandbox-policy.mjs'

function initTempGitRepo(dir) {
  fs.mkdirSync(dir,{recursive:true})
  execFileSync('/usr/bin/git',['-C',dir,'init','-b','main'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',dir,'config','user.name','Test'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',dir,'config','user.email','test@local'],{stdio:'ignore'})
  fs.writeFileSync(path.join(dir,'README.md'),'# temp repo\n')
  execFileSync('/usr/bin/git',['-C',dir,'add','README.md'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',dir,'commit','-m','init'],{stdio:'ignore'})
  return fs.realpathSync(dir)
}

test('v0.13.5: Ledger.setRepository binds/clears repository on unassigned, assigned, and rejected tasks with safety guards',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0135-repo-'))
  fs.mkdirSync(path.join(tmp,'data'),{recursive:true})
  const repoDir=initTempGitRepo(path.join(tmp,'sample-repo'))
  const ledger=new Ledger(tmp)
  try {
    const task=ledger.create({
      title:'支持产物 SVG 与多格式图片展示',
      description:'未绑仓创建的任务补绑 Git 仓库',
      assignee:'gemini'
    })
    assert.equal(task.repository,null)

    const bound=ledger.setRepository(task.id,repoDir,'admin')
    assert.equal(bound.repository,repoDir)
    const evs=ledger.events(task.id)
    assert.ok(evs.some(e=>e.event==='绑定仓库' && e.detail.includes(repoDir)))

    // Grok rejects non-empty repository
    const grokTask=ledger.create({
      title:'Grok 调研',
      description:'纯文本调研',
      assignee:'grok'
    })
    assert.throws(()=>ledger.setRepository(grokTask.id,repoDir,'admin'),/Grok/)

    // Clearing repository back to null works cleanly
    const cleared=ledger.setRepository(task.id,'','admin')
    assert.equal(cleared.repository,null)
  } finally {
    ledger.db.close()
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.5: repository_access gate question binds requested_repository on approve without unlocking outbound network',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0135-gate-'))
  fs.mkdirSync(path.join(tmp,'data'),{recursive:true})
  const repoDir=initTempGitRepo(path.join(tmp,'target-repo'))
  const ledger=new Ledger(tmp)
  try {
    const dispatcher=new Dispatcher(ledger,{token:'t'.repeat(40),port:0},()=>{},{root:tmp})
    const task=ledger.create({
      title:'无仓任务申请挂载仓库',
      description:'需要在隔离 Worktree 中修改代码',
      assignee:'gemini'
    })

    // Unbound general task brief includes repository_access instructions
    const briefBefore=buildGateQuestionBrief(task)
    assert.match(briefBefore,/repository_access/)
    assert.match(briefBefore,/requested_repository/)

    // Simulate executor writing ASK_QUESTION.json requesting repository_access
    const ws=path.join(tmp,'workspaces',task.id)
    fs.mkdirSync(ws,{recursive:true})
    fs.writeFileSync(path.join(ws,'ASK_QUESTION.json'),JSON.stringify({
      kind:'repository_access',
      requested_repository:repoDir,
      question:'本任务需要挂载 target-repo 隔离 Git Worktree，是否批准？',
      reason:'需修改跨端图片与 SVG 展示源码并执行单测'
    }))
    const pendingQ=extractPendingGateQuestion({task,workspace:ws})
    assert.ok(pendingQ)
    assert.equal(pendingQ.kind,'repository_access')
    assert.equal(pendingQ.requested_repository,repoDir)
    assert.deepEqual(pendingQ.requested_scope,['repository_worktree'])

    // Persist pending_question on task and approve via answerGateQuestion (auto_dispatch=false to inspect state)
    ledger.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?')
      .run(JSON.stringify({pending_question:pendingQ}),task.id)
    const answered=dispatcher.answerGateQuestion(task.id,{
      decision:'approve',
      note:'同意绑定仓库并在隔离 Worktree 中执行',
      auto_dispatch:false
    },'admin')

    assert.equal(answered.repository,repoDir)
    assert.equal(answered.spec.gate_approval.approved,true)
    assert.equal(answered.spec.gate_approval.allow_repository,repoDir)
    assert.equal(answered.spec.gate_approval.allow_network,false,'repository-only gate approval must keep outbound network locked')

    const answerMd=formatQuestionAnswerMarkdown(pendingQ,answered.spec.gate_approval)
    assert.match(answerMd,/已授权绑定仓库/)

    const briefAfter=buildGateQuestionBrief(ledger.task(task.id))
    assert.match(briefAfter,/仓库挂载授权/)
    assert.doesNotMatch(briefAfter,/外网与检索门禁.*已批准放开/)
  } finally {
    ledger.db.close()
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.5: SandboxPolicy discovers repo-scoped Android toolchain SDK read-only path',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0135-sdk-'))
  try {
    const fakeSdk=path.join(tmp,'android','.toolchain','sdk')
    fs.mkdirSync(fakeSdk,{recursive:true})
    const realSdk=fs.realpathSync(fakeSdk)
    const sdks=discoverLocalAndroidSdks(tmp)
    assert.ok(sdks.includes(realSdk))

    const policy=resolveSandboxPolicy({repository:tmp,spec:{}},{repoPath:tmp})
    assert.ok(policy.nodeToolchainPaths.includes(realSdk))
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})
