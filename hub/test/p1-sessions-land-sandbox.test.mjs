import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {
  buildInteractiveLaunchSpec,
  DEFAULT_SCROLLBACK_BYTES,
  ensurePtySessionsSchema,
  PtySessionManager,
  withRepoLock
} from '../src/pty-sessions.mjs'

const isMacWithSandbox=process.platform==='darwin' && fs.existsSync('/usr/bin/sandbox-exec')

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,...args],{
    encoding:'utf8',
    stdio:['ignore','pipe','pipe']
  }).trim()
}

function createTempGitRepoWithRemote(baseDir,{name='demo-repo',withNodeTests=false,failingTest=false}={}) {
  const remoteDir=path.join(baseDir,`${name}-origin.git`)
  const repoDir=path.join(baseDir,name)
  fs.mkdirSync(remoteDir,{recursive:true})
  fs.mkdirSync(repoDir,{recursive:true})

  git(remoteDir,'init','--bare','-b','main')
  git(repoDir,'init','-b','main')
  git(repoDir,'config','user.name','Test Author')
  git(repoDir,'config','user.email','test@example.local')

  fs.writeFileSync(path.join(repoDir,'README.md'),'# Demo Repo\n')
  fs.writeFileSync(path.join(repoDir,'shared.txt'),'line-1\nline-2\nline-3\n')
  if(withNodeTests) {
    fs.mkdirSync(path.join(repoDir,'test'),{recursive:true})
    fs.writeFileSync(path.join(repoDir,'package.json'),JSON.stringify({
      name:'demo-repo',
      version:'1.0.0',
      scripts:{test:'node --test test/*.test.mjs'}
    },null,2)+'\n')
    fs.writeFileSync(path.join(repoDir,'test','basic.test.mjs'),
      `import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('demo passes', () => { assert.equal(${failingTest ? '1, 2' : '1, 1'}) })\n`
    )
  }
  git(repoDir,'add','-A')
  git(repoDir,'commit','-m','chore: initial commit')
  git(repoDir,'remote','add','origin',remoteDir)
  git(repoDir,'push','-u','origin','main')

  const initialCommit=git(repoDir,'rev-parse','HEAD')
  return {repoDir,remoteDir,initialCommit}
}

function createHubEnv(baseDir) {
  const hubRoot=path.join(baseDir,'hub')
  for(const sub of ['data','logs','workspaces']) {
    fs.mkdirSync(path.join(hubRoot,sub),{recursive:true,mode:0o700})
  }
  const ledger=new Ledger(hubRoot)
  return {hubRoot,ledger}
}

function createMockPtyClient({onKill=null,onSignal=null,onCreate=null}={}) {
  let nextPid=41000
  const sessions=new Map()
  const calls=[]
  return {
    sessions,
    calls,
    async listSessions() {
      return [...sessions.values()].map(s=>({...s}))
    },
    async createSession(opts) {
      calls.push({op:'createSession',opts})
      const pid=nextPid++
      const rec={
        id:opts.id,
        command:opts.command,
        args:[...(opts.args || [])],
        cwd:opts.cwd,
        env:{...(opts.env || {})},
        pid,
        cols:opts.cols ?? 120,
        rows:opts.rows ?? 36,
        cursor:0,
        scrollback_bytes:opts.scrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES,
        exited:false,
        exit_code:null,
        semantic_state:'running'
      }
      if(onCreate) await onCreate(rec)
      sessions.set(opts.id,rec)
      return {...rec}
    },
    async resizeSession(id,cols,rows) {
      calls.push({op:'resizeSession',id,cols,rows})
      const s=sessions.get(id)
      if(s) {s.cols=cols; s.rows=rows}
      return {ok:true}
    },
    async signalSession(id,sig) {
      calls.push({op:'signalSession',id,sig})
      if(onSignal) await onSignal(id,sig)
      return {ok:true}
    },
    async killSession(id) {
      calls.push({op:'killSession',id})
      if(onKill) await onKill(id)
      sessions.delete(id)
      return {ok:true}
    }
  }
}

function createMockWsV2() {
  const events=[]
  return {
    events,
    publish(event,payload) {
      events.push({event,payload})
    }
  }
}

test('P1-08: 增量建表、默认 4MB scrollback、Magpie 短期 Key 签发与重启 <1s 对齐 reconcileWithDaemon',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-08-reconcile-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir}=createTempGitRepoWithRemote(tmp)
  const {hubRoot,ledger}=createHubEnv(tmp)
  t.after(()=>{try {ledger.db.close()} catch {}})

  const ptyClient=createMockPtyClient()
  const wsV2=createMockWsV2()
  const issuedKeys=[]
  const revokedKeys=[]
  const fakeGateway={
    async issue(name,route) {
      const id='a1b2c3d4e5f60123'
      issuedKeys.push({name,route,id})
      return {id,key:'mock-magpie-ephemeral-token-value',expiresAt:new Date(Date.now()+3600_000).toISOString()}
    },
    async revoke(id) {
      revokedKeys.push(id)
    }
  }
  const fakeDispatcher={
    root:hubRoot,
    gateway:fakeGateway,
    recommend(agent) {
      return {candidates:[{provider:'auto',model:'gpt-6.2-sol',account:'',token_limit:120000,cost_limit_usd:1,agent}]}
    }
  }

  const mgr=new PtySessionManager({ledger,dispatcher:fakeDispatcher,ptyClient,wsV2,cfg:{}})

  // Verify table + index created on ledger.db
  const idx=ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='pty_sessions_state_idx'").get()
  assert.equal(idx?.name,'pty_sessions_state_idx')

  // Create interactive codex session with repoPath -> Worktree + ledger task + Magpie key + 4MB scrollback default
  const s1=await mgr.createSession({
    title:'Codex 交互开发',
    repoPath:repoDir,
    cli:'codex',
    actor:'admin'
  })
  assert.equal(s1.scrollback_bytes,4*1024*1024,'DEC-08 默认 scrollback 必须为 4 MB')
  assert.equal(s1.cols,120)
  assert.equal(s1.rows,36)
  assert.equal(s1.sandbox_mode,'off')
  assert.equal(s1.allow_network,true)
  assert.equal(s1.state,'running')
  assert.ok(s1.task_id)
  assert.equal(s1.branch,`agent-task/${s1.task_id}`)
  assert.ok(s1.worktree_path && fs.existsSync(s1.worktree_path))
  assert.equal('key_id' in s1,false,'公开 PtySession 不应泄露内部 key_id')
  assert.equal(issuedKeys.length,1)
  assert.equal(ptyClient.sessions.get(s1.id).env.MAGPIE_API_KEY,'mock-magpie-ephemeral-token-value')
  assert.equal(wsV2.events.some(e=>e.event==='session.updated' && e.payload.session_id===s1.id && e.payload.session?.id===s1.id),true)

  // Verify raw SQLite command_json does NOT persist secret MAGPIE_API_KEY
  const rawRow=ledger.db.prepare('SELECT command_json, key_id FROM pty_sessions WHERE id=?').get(s1.id)
  assert.equal(rawRow.key_id,'a1b2c3d4e5f60123')
  assert.doesNotMatch(String(rawRow.command_json || ''),/mock-magpie-ephemeral-token-value/)

  // Create a second session (shell, no repo) that will vanish from daemon during Hub restart
  const s2=await mgr.createSession({title:'临时 Shell',cli:'shell'})
  assert.equal(s2.task_id,null)
  assert.equal(s2.worktree_path,null)

  // Simulate daemon state changes while Hub restarts:
  // - s1 stays alive in pty-daemon with advanced cursor & new cols/rows
  // - s2 disappeared from daemon
  // - s3 exists in daemon (external/untracked) and should be adopted
  const d1=ptyClient.sessions.get(s1.id)
  d1.cursor=98765
  d1.cols=160
  d1.rows=48
  d1.semantic_state='idle_waiting'
  ptyClient.sessions.delete(s2.id)
  ptyClient.sessions.set('orphan-daemon-1',{
    id:'orphan-daemon-1',
    pid:55555,
    cols:100,
    rows:30,
    cursor:4096,
    scrollback_bytes:4*1024*1024,
    exited:false,
    exit_code:null,
    semantic_state:'running',
    cli:'shell'
  })

  // Simulate Hub restart: close DB, open fresh Ledger + fresh PtySessionManager
  ledger.db.close()
  const ledger2=new Ledger(hubRoot)
  t.after(()=>{try {ledger2.db.close()} catch {}})
  const ws2=createMockWsV2()
  const mgr2=new PtySessionManager({ledger:ledger2,ptyClient,wsV2:ws2,cfg:{}})

  const rec=await mgr2.reconcileWithDaemon()
  assert.equal(rec.ok,true)
  assert.ok(rec.elapsed_ms<1000,`reconcileWithDaemon 应 < 1s 完成，实测 ${rec.elapsed_ms}ms`)
  assert.equal(rec.alive,2)
  assert.equal(rec.exited,1)
  assert.equal(rec.adopted,1)

  const after1=mgr2.getSession(s1.id)
  assert.equal(after1.state,'running')
  assert.equal(after1.pid,d1.pid)
  assert.equal(after1.cursor,98765)
  assert.equal(after1.cols,160)
  assert.equal(after1.rows,48)
  assert.equal(after1.semantic_state,'waiting_input','idle_waiting 应规范化为 v2 契约 waiting_input')

  const after2=mgr2.getSession(s2.id)
  assert.equal(after2.state,'exited')
  assert.equal(after2.semantic_state,'exited')
  assert.equal(after2.pid,null)

  const after3=mgr2.getSession('orphan-daemon-1')
  assert.equal(after3.state,'running')
  assert.equal(after3.pid,55555)
  assert.equal(after3.cursor,4096)

  // Verify closeSession revokes Magpie key
  const mgr2WithGw=new PtySessionManager({ledger:ledger2,ptyClient,wsV2:ws2,gateway:fakeGateway})
  await mgr2WithGw.closeSession(s1.id)
  assert.deepEqual(revokedKeys,['a1b2c3d4e5f60123'])
})

test('P1-08 零静默丢代码铁律: closeSession 与 killSession 终止 PTY 前必先固化未提交改动至 agent-task/<id>',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-08-consolidate-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir}=createTempGitRepoWithRemote(tmp)
  const {ledger}=createHubEnv(tmp)
  t.after(()=>ledger.db.close())

  const observedBeforeKill=new Map()
  const ptyClient=createMockPtyClient({
    onKill(id) {
      const s=mgr.findSession(id)
      if(s?.worktree_path && fs.existsSync(s.worktree_path)) {
        observedBeforeKill.set(id,{
          status:git(s.worktree_path,'status','--porcelain'),
          lastSubject:git(s.worktree_path,'log','-1','--pretty=%s')
        })
      }
    }
  })
  const wsV2=createMockWsV2()
  const mgr=new PtySessionManager({ledger,ptyClient,wsV2,cfg:{}})

  // 1) closeSession consolidates BEFORE killing PTY
  const sClose=await mgr.createSession({title:'Close Test',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(sClose.worktree_path,'unsaved-close.txt'),'must survive close\n')
  const closeRes=await mgr.closeSession(sClose.id)
  assert.equal(closeRes.ok,true)
  assert.equal(closeRes.session.state,'closed')
  assert.equal(closeRes.consolidated.consolidated,true)
  assert.deepEqual(closeRes.consolidated.files,['unsaved-close.txt'])
  assert.equal(observedBeforeKill.get(sClose.id).status,'','终止 PTY 前 Worktree 必须已完成提交固化')
  assert.match(observedBeforeKill.get(sClose.id).lastSubject,/checkpoint session-close/)
  assert.equal(git(repoDir,'show',`${sClose.branch}:unsaved-close.txt`),'must survive close')

  // 2) killSession consolidates BEFORE killing PTY
  const sKill=await mgr.createSession({title:'Kill Test',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(sKill.worktree_path,'unsaved-kill.txt'),'must survive kill\n')
  const killRes=await mgr.killSession(sKill.id)
  assert.equal(killRes.ok,true)
  assert.equal(killRes.session.state,'exited')
  assert.equal(killRes.consolidated.consolidated,true)
  assert.deepEqual(killRes.consolidated.files,['unsaved-kill.txt'])
  assert.equal(observedBeforeKill.get(sKill.id).status,'','强杀 PTY 前 Worktree 必须已完成提交固化')
  assert.equal(git(repoDir,'show',`${sKill.branch}:unsaved-kill.txt`),'must survive kill')
})

test('P1-08 两步合入与显式推送 (DEC-07=B): Step 1 单测/0推送/并发互斥幂等/skipTests/脏仓/冲突回滚 + Step 2 expected_commit 校验与 push_only/push_and_package',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-08-land-push-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir,remoteDir,initialCommit}=createTempGitRepoWithRemote(tmp,{withNodeTests:true})
  const {ledger}=createHubEnv(tmp)
  t.after(()=>ledger.db.close())

  const ptyClient=createMockPtyClient()
  const wsV2=createMockWsV2()
  const mgr=new PtySessionManager({ledger,ptyClient,wsV2,cfg:{}})

  // --- A. Empty worktree cannot land (409 no_changes_to_land) ---
  const s1=await mgr.createSession({title:'Feature A',repoPath:repoDir,cli:'shell'})
  await assert.rejects(
    ()=>mgr.landSession(s1.id),
    err=>err.status===409 && err.code==='no_changes_to_land'
  )

  // --- B. Push before land is rejected (409 not_landed_local) ---
  await assert.rejects(
    ()=>mgr.pushSession(s1.id,{expectedCommit:initialCommit}),
    err=>err.status===409 && err.code==='not_landed_local'
  )

  // --- C. Dirty uncommitted edits + failing unit test blocks Step 1 (409 land_tests_failed) ---
  fs.writeFileSync(path.join(s1.worktree_path,'feature-a.js'),'export const a = 1;\n')
  fs.writeFileSync(path.join(s1.worktree_path,'test','basic.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('broken', () => { assert.equal(1, 2) })\n"
  )
  await assert.rejects(
    ()=>mgr.landSession(s1.id),
    err=>err.status===409 && err.code==='land_tests_failed'
  )
  assert.equal(git(repoDir,'rev-parse','HEAD'),initialCommit,'单测失败时主仓 HEAD 不可前进')
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),initialCommit,'单测失败时远端 0 推送')

  // --- D. Main repo dirty blocks Step 1 (409 repo_dirty) ---
  fs.writeFileSync(path.join(s1.worktree_path,'test','basic.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('passing', () => { assert.equal(1, 1) })\n"
  )
  fs.writeFileSync(path.join(repoDir,'dirty-in-main.txt'),'uncommitted in main\n')
  await assert.rejects(
    ()=>mgr.landSession(s1.id),
    err=>err.status===409 && err.code==='repo_dirty'
  )
  fs.rmSync(path.join(repoDir,'dirty-in-main.txt'))

  // --- E. Concurrent duplicate landSession: per-repo mutex serializes & returns idempotent already_landed ---
  // Also add one more uncommitted file right before land to prove auto-consolidation!
  fs.writeFileSync(path.join(s1.worktree_path,'feature-a-extra.txt'),'auto consolidated before merge\n')
  const [r1,r2]=await Promise.all([
    mgr.landSession(s1.id),
    mgr.landSession(s1.id)
  ])
  const landedResponses=[r1,r2]
  const freshLand=landedResponses.find(r=>r.already_landed===false)
  const dupLand=landedResponses.find(r=>r.already_landed===true)
  assert.ok(freshLand,'首次合入应返回 already_landed: false')
  assert.ok(dupLand,'并发重复合入应幂等返回 already_landed: true')
  assert.equal(freshLand.state,'landed_local')
  assert.equal(freshLand.tests_ran,true,'Step 1 默认必须执行仓库单测')
  assert.equal(freshLand.tests_skipped,false)
  assert.equal(freshLand.landed_commit,dupLand.landed_commit)
  assert.notEqual(freshLand.landed_commit,initialCommit)
  assert.equal(git(repoDir,'rev-parse','HEAD'),freshLand.landed_commit)
  assert.equal(fs.readFileSync(path.join(repoDir,'feature-a-extra.txt'),'utf8'),'auto consolidated before merge\n')
  assert.equal(wsV2.events.some(e=>e.event==='session.landed_local' && e.payload.session_id===s1.id),true)

  // HARD REDLINE: Step 1 MUST NEVER git push!
  assert.equal(
    git(remoteDir,'rev-parse','refs/heads/main'),
    initialCommit,
    '硬红线：Step 1 landSession 绝不可向 origin 执行 git push'
  )

  // --- F. Step 2 pushSession: expected_commit 400 / 409 guards, push_only, idempotent retry ---
  await assert.rejects(
    ()=>mgr.pushSession(s1.id,{}),
    err=>err.status===400 && err.code==='expected_commit_required'
  )
  await assert.rejects(
    ()=>mgr.pushSession(s1.id,{expectedCommit:'0'.repeat(40)}),
    err=>err.status===409 && err.code==='commit_mismatch'
  )
  await assert.rejects(
    ()=>mgr.pushSession(s1.id,{expectedCommit:freshLand.landed_commit,mode:'bogus_mode'}),
    err=>err.status===400 && err.code==='invalid_push_mode'
  )
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),initialCommit,'校验失败后远端仍为旧 commit')

  let pkgCalls=0
  const pushOnlyRes=await mgr.pushSession(s1.id,{
    expectedCommit:freshLand.landed_commit,
    mode:'push_only',
    packageRunner:async()=>{pkgCalls++; return {ok:true}}
  })
  assert.equal(pushOnlyRes.ok,true)
  assert.equal(pushOnlyRes.state,'pushed')
  assert.equal(pushOnlyRes.mode,'push_only')
  assert.equal(pushOnlyRes.commit,freshLand.landed_commit)
  assert.equal(pushOnlyRes.packaged,false)
  assert.equal(pushOnlyRes.package_result,null)
  assert.equal(pushOnlyRes.already_pushed,false)
  assert.ok(pushOnlyRes.pushed_at)
  assert.equal(pkgCalls,0,'push_only 严禁触发打包替换')
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),freshLand.landed_commit,'Step 2 必须将提交推送到 origin/main')
  assert.equal(wsV2.events.some(e=>e.event==='session.pushed' && e.payload.session_id===s1.id),true)

  // Idempotent second push with SAME expectedCommit
  const pushAgain=await mgr.pushSession(s1.id,{expectedCommit:freshLand.landed_commit,mode:'push_only'})
  assert.equal(pushAgain.ok,true)
  assert.equal(pushAgain.already_pushed,true)
  assert.equal(pushAgain.commit,freshLand.landed_commit)

  // Second push with WRONG expectedCommit -> 409 commit_mismatch
  await assert.rejects(
    ()=>mgr.pushSession(s1.id,{expectedCommit:initialCommit}),
    err=>err.status===409 && err.code==='commit_mismatch'
  )
  // Re-landing a pushed session -> 409 already_pushed
  await assert.rejects(
    ()=>mgr.landSession(s1.id),
    err=>err.status===409 && err.code==='already_pushed'
  )

  // --- G. Step 1 skipTests: true bypasses failing tests + Step 2 push_and_package invokes packageRunner ---
  const s2=await mgr.createSession({title:'Fast Hotfix B',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(s2.worktree_path,'hotfix.txt'),'urgent css tweak\n')
  fs.writeFileSync(path.join(s2.worktree_path,'test','basic.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('temporarily broken', () => { assert.equal(1, 999) })\n"
  )
  const landSkipped=await mgr.landSession(s2.id,{skipTests:true})
  assert.equal(landSkipped.ok,true)
  assert.equal(landSkipped.tests_ran,false)
  assert.equal(landSkipped.tests_skipped,true)
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),freshLand.landed_commit,'skipTests 合入后依然 0 推送')

  const pkgInvocations=[]
  const pushPkgRes=await mgr.pushSession(s2.id,{
    expectedCommit:landSkipped.landed_commit,
    mode:'push_and_package',
    packageRunner:async ctx=>{
      pkgInvocations.push(ctx)
      return {ok:true,kind:'macos_app_script',summary:'DemoApp.app 打包并替换完成',installedApp:'/Applications/DemoApp.app',packaged:['outputs/DemoApp.app.zip']}
    }
  })
  assert.equal(pushPkgRes.ok,true)
  assert.equal(pushPkgRes.mode,'push_and_package')
  assert.equal(pushPkgRes.packaged,true)
  assert.equal(pushPkgRes.package_result.installed_app,'/Applications/DemoApp.app')
  assert.deepEqual(pushPkgRes.package_result.artifacts,['outputs/DemoApp.app.zip'])
  assert.equal(pkgInvocations.length,1)
  assert.equal(pkgInvocations[0].commit,landSkipped.landed_commit)
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),landSkipped.landed_commit)

  // Verify selfIterate.runProjectBuildAndPackage fallback path when packageRunner is omitted
  const selfIterateCalls=[]
  const mgrSelfIter=new PtySessionManager({
    ledger,
    ptyClient,
    wsV2,
    selfIterate:{
      runProjectBuildAndPackage:async opts=>{
        selfIterateCalls.push(opts)
        return {ok:true,kind:'node_package',summary:'selfIterate built',packaged:['outputs/demo-dist.zip'],installedApp:null}
      }
    }
  })
  const sSelfIter=await mgrSelfIter.createSession({title:'SelfIterate Package Wiring',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(sSelfIter.worktree_path,'self-iter.txt'),'wired\n')
  const landSelfIter=await mgrSelfIter.landSession(sSelfIter.id,{skipTests:true})
  const pushSelfIter=await mgrSelfIter.pushSession(sSelfIter.id,{
    expectedCommit:landSelfIter.landed_commit,
    mode:'push_and_package'
  })
  assert.equal(pushSelfIter.ok,true)
  assert.equal(pushSelfIter.packaged,true)
  assert.equal(selfIterateCalls.length,1)
  assert.equal(pushSelfIter.package_result.kind,'node_package')
  assert.deepEqual(pushSelfIter.package_result.artifacts,['outputs/demo-dist.zip'])
  assert.equal(pushSelfIter.package_result.installed_app,null)

  // --- H. External commit advancing main after Step 1 causes Step 2 409 commit_mismatch ---
  const s3=await mgr.createSession({title:'Stale Head Test',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(s3.worktree_path,'stale-test.txt'),'v1\n')
  const land3=await mgr.landSession(s3.id,{skipTests:true})
  // Someone externally commits on main before Step 2 push!
  fs.writeFileSync(path.join(repoDir,'external-commit.txt'),'outside change\n')
  git(repoDir,'add','external-commit.txt')
  git(repoDir,'commit','-m','chore: external commit on main')
  const remoteBeforeStalePush=git(remoteDir,'rev-parse','refs/heads/main')
  await assert.rejects(
    ()=>mgr.pushSession(s3.id,{expectedCommit:land3.landed_commit}),
    err=>err.status===409 && err.code==='commit_mismatch'
  )
  assert.equal(git(remoteDir,'rev-parse','refs/heads/main'),remoteBeforeStalePush,'主仓 HEAD 偏离后绝不可误推远端')

  // --- I. Merge conflict triggers git merge --abort and returns 409 merge_conflict ---
  const sConflict=await mgr.createSession({title:'Conflict Test',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(sConflict.worktree_path,'shared.txt'),'branch-conflict-line-1\nline-2\nline-3\n')
  // Advance main on the exact same line
  fs.writeFileSync(path.join(repoDir,'shared.txt'),'main-conflict-line-1\nline-2\nline-3\n')
  git(repoDir,'add','shared.txt')
  git(repoDir,'commit','-m','chore: main modifies shared.txt')

  await assert.rejects(
    ()=>mgr.landSession(sConflict.id,{skipTests:true}),
    err=>err.status===409 && err.code==='merge_conflict'
  )
  assert.equal(git(repoDir,'status','--porcelain'),'','合并冲突回滚后主仓必须保持干净')
  assert.equal(fs.existsSync(path.join(repoDir,'.git','MERGE_HEAD')),false,'合并冲突必须执行 git merge --abort')
})

test('P1-08 单仓并发互斥锁 (withRepoLock): 同仓双会话并发 land 严格串行、无撞车且均成功合入',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-08-mutex-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir}=createTempGitRepoWithRemote(tmp)
  const {ledger}=createHubEnv(tmp)
  t.after(()=>ledger.db.close())

  // Direct withRepoLock test for FIFO serialization & error resilience
  const trace=[]
  await Promise.all([
    withRepoLock(repoDir,async()=>{
      trace.push('a-start')
      await new Promise(r=>setTimeout(r,30))
      trace.push('a-end')
    }),
    withRepoLock(repoDir,async()=>{
      trace.push('b-start')
      await new Promise(r=>setTimeout(r,10))
      trace.push('b-end')
    })
  ])
  assert.deepEqual(trace,['a-start','a-end','b-start','b-end'])

  // Concurrent landSession across two distinct sessions on the same repo
  let inFlight=0
  let maxConcurrent=0
  const ptyClient=createMockPtyClient()
  const wsV2=createMockWsV2()
  const mgr=new PtySessionManager({
    ledger,
    ptyClient,
    wsV2,
    testRunner:async()=>{
      inFlight++
      maxConcurrent=Math.max(maxConcurrent,inFlight)
      await new Promise(r=>setTimeout(r,35))
      inFlight--
      return {ran:true,passed:true,summary:'mock tests ok'}
    }
  })

  const sA=await mgr.createSession({title:'Parallel A',repoPath:repoDir,cli:'shell'})
  const sB=await mgr.createSession({title:'Parallel B',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(sA.worktree_path,'file-a.txt'),'from A\n')
  fs.writeFileSync(path.join(sB.worktree_path,'file-b.txt'),'from B\n')

  const [resA,resB]=await Promise.all([mgr.landSession(sA.id),mgr.landSession(sB.id)])
  assert.equal(maxConcurrent,1,'同仓并发 landSession 必须严格串行 (maxConcurrent === 1)')
  assert.equal(resA.ok,true)
  assert.equal(resB.ok,true)
  assert.equal(fs.readFileSync(path.join(repoDir,'file-a.txt'),'utf8'),'from A\n')
  assert.equal(fs.readFileSync(path.join(repoDir,'file-b.txt'),'utf8'),'from B\n')
})

test('P1-09 CLI 感知沙箱规格矩阵: codex/dot 零双层嵌套 sandbox_apply，claude/gemini/agy/shell 走 sandbox-policy.mjs 外层包裹',t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-09-spec-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const ws=path.join(tmp,'ws')
  const wt=path.join(ws,'repository')
  const roDir=path.join(tmp,'readonly-ref')
  fs.mkdirSync(wt,{recursive:true})
  fs.mkdirSync(roDir,{recursive:true})
  fs.writeFileSync(path.join(roDir,'ref.txt'),'reference\n')

  // 1) sandboxMode='off': direct launch for all CLIs
  for(const cliName of ['codex','dot','claude','gemini','agy','shell']) {
    const off=buildInteractiveLaunchSpec({cli:cliName,command:`/usr/bin/${cliName}`,args:['--flag'],workspace:ws,worktreePath:wt,sandboxMode:'off'})
    assert.equal(off.command,`/usr/bin/${cliName}`)
    assert.deepEqual(off.args,['--flag'])
    assert.equal(off.sandbox_mode,'off')
    assert.deepEqual(off.effective_sandbox,{mode:'off',allow_network:true,cli:cliName,wrapper:null,nested_sandbox_disabled:false})
    assert.equal(off.wrapped_with_sandbox_exec,false)
    assert.equal(off.profile,null)
  }

  // 2) codex & dot with codex_native (and cli-native alias): NO outer sandbox-exec, injects --sandbox workspace-write
  for(const cliName of ['codex','dot']) {
    const nat=buildInteractiveLaunchSpec({
      cli:cliName,
      command:'/usr/local/bin/codex',
      args:['--model','auto/gpt-6.2-sol'],
      workspace:ws,
      worktreePath:wt,
      sandboxMode:'cli-native',
      allowNetwork:false
    })
    assert.equal(nat.command,'/usr/local/bin/codex','codex/dot 原生模式严禁外层包裹 sandbox-exec')
    assert.equal(nat.wrapped_with_sandbox_exec,false)
    assert.equal(nat.sandbox_mode,'codex_native')
    assert.deepEqual(nat.effective_sandbox,{mode:'codex_native',allow_network:false,cli:cliName,wrapper:null,nested_sandbox_disabled:false})
    assert.equal(nat.nested_sandbox_prevented,true)
    assert.equal(nat.args.includes('--sandbox'),true)
    assert.equal(nat.args.includes('workspace-write'),true)
    assert.equal(nat.args.includes('--dangerously-bypass-approvals-and-sandbox'),false)
  }

  // 3) codex & dot with forced outer seatbelt: wraps with sandbox-exec -f AND disables inner Codex sandbox!
  for(const cliName of ['codex','dot']) {
    const outer=buildInteractiveLaunchSpec({
      cli:cliName,
      command:'/usr/local/bin/codex',
      args:['--sandbox','workspace-write','-s','read-only','--model','auto/gpt-6.2-sol'],
      workspace:ws,
      worktreePath:wt,
      sandboxMode:'seatbelt',
      allowNetwork:false
    })
    assert.equal(outer.command,'/usr/bin/sandbox-exec')
    assert.equal(outer.args[0],'-f')
    assert.ok(fs.existsSync(outer.args[1]),'应写出 Seatbelt profile 文件')
    assert.equal(outer.args[2],'/usr/local/bin/codex')
    assert.equal(outer.args.includes('--dangerously-bypass-approvals-and-sandbox'),true,'外层 Seatbelt 包裹 codex 必须显式关闭内层沙箱防嵌套 sandbox_apply')
    assert.equal(outer.args.includes('--sandbox'),false,'外层包裹时必须剔除内层 --sandbox 参数')
    assert.equal(outer.args.includes('-s'),false,'外层包裹时必须剔除内层 -s 参数')
    assert.equal(outer.inner_sandbox_disabled,true)
    assert.equal(outer.nested_sandbox_prevented,true)
    assert.deepEqual(outer.effective_sandbox,{mode:'seatbelt',allow_network:false,cli:cliName,wrapper:'/usr/bin/sandbox-exec',nested_sandbox_disabled:true})
    assert.match(outer.profile,/\(deny network-outbound\)/)
  }

  // 4) claude / gemini / agy / shell with seatbelt: outer sandbox-exec + sandbox-policy.mjs + sensitive path blocking
  const fakeHubConfig=path.join(tmp,'hub','config.json')
  fs.mkdirSync(path.dirname(fakeHubConfig),{recursive:true})
  fs.writeFileSync(fakeHubConfig,'{}')
  for(const cliName of ['claude','gemini','agy','shell']) {
    const sb=buildInteractiveLaunchSpec({
      cli:cliName,
      command:'/bin/sh',
      args:['-c','echo hi'],
      workspace:ws,
      worktreePath:wt,
      sandboxMode:'seatbelt',
      allowNetwork:false,
      readOnlyPaths:[roDir,path.join(os.homedir(),'.ssh'),fakeHubConfig]
    })
    assert.equal(sb.command,'/usr/bin/sandbox-exec')
    assert.equal(sb.args[0],'-f')
    assert.equal(sb.sandbox_mode,'seatbelt')
    assert.deepEqual(sb.effective_sandbox,{mode:'seatbelt',allow_network:false,cli:cliName,wrapper:'/usr/bin/sandbox-exec',nested_sandbox_disabled:false})
    assert.equal(sb.wrapped_with_sandbox_exec,true)
    assert.equal(sb.inner_sandbox_disabled,false)
    assert.match(sb.profile,/\(deny network-outbound\)/)
    assert.equal(sb.policy.readOnlyPaths.includes(roDir),true)
    assert.equal(sb.policy.rejectedReadOnlyPaths.some(r=>r.reason==='sensitive_path_denied'),true)
    assert.doesNotMatch(sb.profile,/\.ssh/)
  }
})

test('P1-09 实机 macOS Seatbelt 断网沙箱与 codex 防嵌套实跑 + toggleSandbox 保留 Worktree 未提交改动 100% 完好',{skip:!isMacWithSandbox},async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-09-live-sb-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir}=createTempGitRepoWithRemote(tmp)
  const {ledger}=createHubEnv(tmp)
  t.after(()=>ledger.db.close())

  const outsideFile=path.join(tmp,'outside-escape.txt')
  const roDir=path.join(tmp,'allowed-ro')
  const roFile=path.join(roDir,'spec.txt')
  fs.mkdirSync(roDir,{recursive:true})
  fs.writeFileSync(roFile,'RO_SPEC_OK\n')

  // Create a mock `codex` binary that ACTUALLY invokes macOS `/usr/bin/sandbox-exec` when given `--sandbox`,
  // and runs directly (skipping inner sandbox_apply) when given `--dangerously-bypass-approvals-and-sandbox`.
  const mockBinDir=path.join(tmp,'mock-bin')
  fs.mkdirSync(mockBinDir,{recursive:true})
  const mockCodex=path.join(mockBinDir,'codex')
  fs.writeFileSync(mockCodex,`#!/bin/sh
BYPASS=0
HAS_SANDBOX=0
for arg in "$@"; do
  if [ "$arg" = "--dangerously-bypass-approvals-and-sandbox" ]; then BYPASS=1; fi
  if [ "$arg" = "--sandbox" ] || [ "$arg" = "-s" ]; then HAS_SANDBOX=1; fi
done
if [ "$BYPASS" = "1" ]; then
  echo "CODEX_OUTER_SEATBELT_OK"
  echo "written-inside" > ./codex-ok.txt
  exit 0
fi
if [ "$HAS_SANDBOX" = "1" ]; then
  exec /usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/echo "CODEX_INNER_SANDBOX_OK"
fi
echo "CODEX_OFF_OK"
`,{mode:0o755})

  const ptyClient=createMockPtyClient()
  const wsV2=createMockWsV2()
  const mgr=new PtySessionManager({ledger,ptyClient,wsV2,cfg:{}})

  // 1) Create shell session (sandbox off), make dirty uncommitted edits, then toggleSandbox(enabled: true, allowNetwork: false)
  const sShell=await mgr.createSession({
    title:'Live Shell Sandbox',
    repoPath:repoDir,
    cli:'shell',
    command:'/bin/sh',
    args:['-c','pwd'],
    readOnlyPaths:[roDir]
  })
  const wt=sShell.worktree_path
  fs.writeFileSync(path.join(wt,'wip-before-toggle.txt'),'100% preserved across sandbox restart\n')
  fs.writeFileSync(path.join(wt,'nested-dir-file.txt'),'still here\n')

  const toggledOn=await mgr.toggleSandbox(sShell.id,{enabled:true,allowNetwork:false})
  assert.equal(toggledOn.ok,true)
  assert.deepEqual(toggledOn.effective_sandbox,{
    mode:'seatbelt',
    allow_network:false,
    cli:'shell',
    wrapper:'/usr/bin/sandbox-exec',
    nested_sandbox_disabled:false
  })
  assert.equal(toggledOn.restarted,true)
  assert.equal(toggledOn.worktree_preserved,true)
  assert.equal(toggledOn.session.sandbox_mode,'seatbelt')
  assert.equal(toggledOn.session.allow_network,false)
  assert.equal(toggledOn.session.worktree_path,wt,'toggleSandbox 必须保留同一 Worktree')

  // Verify 100% of uncommitted changes survived AND were checkpoint-committed onto task branch!
  assert.equal(fs.readFileSync(path.join(wt,'wip-before-toggle.txt'),'utf8'),'100% preserved across sandbox restart\n')
  assert.equal(fs.readFileSync(path.join(wt,'nested-dir-file.txt'),'utf8'),'still here\n')
  assert.equal(git(wt,'status','--porcelain'),'','toggleSandbox 前必须固化未提交改动至任务分支')
  assert.equal(git(repoDir,'show',`${sShell.branch}:wip-before-toggle.txt`),'100% preserved across sandbox restart')

  // Execute the EXACT sandbox-exec command/args generated for the restarted PTY on real macOS kernel!
  const restartedSpec=ptyClient.sessions.get(sShell.id)
  assert.equal(restartedSpec.command,'/usr/bin/sandbox-exec')
  assert.equal(restartedSpec.args[0],'-f')
  const profileFile=restartedSpec.args[1]

  // 1a) Inside worktree: read/write/git + declared read-only path MUST succeed
  const okRun=spawnSync('/usr/bin/sandbox-exec',[
    '-f',profileFile,
    '/bin/sh','-c',`echo "inside-ok" > "${wt}/sb-write-ok.txt" && /bin/cat "${roFile}" && /usr/bin/git status --short`
  ],{cwd:wt,env:restartedSpec.env,encoding:'utf8',timeout:15000})
  assert.equal(okRun.status,0,`外层 Seatbelt 内工作区读写应成功: ${okRun.stderr}`)
  assert.match(okRun.stdout,/RO_SPEC_OK/)
  assert.equal(fs.readFileSync(path.join(wt,'sb-write-ok.txt'),'utf8'),'inside-ok\n')

  // 1b) Writing OUTSIDE worktree MUST be blocked by Seatbelt
  const escapeRun=spawnSync('/usr/bin/sandbox-exec',[
    '-f',profileFile,
    '/bin/sh','-c',`echo "escaped" > "${outsideFile}"`
  ],{cwd:wt,env:restartedSpec.env,encoding:'utf8',timeout:15000})
  assert.notEqual(escapeRun.status,0,'外层 Seatbelt 必须拦截向 Worktree 外部写文件')
  assert.equal(fs.existsSync(outsideFile),false)

  // 1c) Outbound network MUST be blocked when allowNetwork=false
  const netBlocked=spawnSync('/usr/bin/sandbox-exec',[
    '-f',profileFile,
    process.execPath,'-e',
    "const net=require('node:net'); const s=net.connect({host:'1.1.1.1',port:80}); s.setTimeout(1500); s.on('error',e=>{console.error(e.code||e.message); process.exit(42)}); s.on('connect',()=>{process.exit(0)})"
  ],{cwd:wt,env:restartedSpec.env,encoding:'utf8',timeout:15000})
  assert.equal(netBlocked.status,42,`断网 Seatbelt 必须阻断外网连接: stdout=${netBlocked.stdout} stderr=${netBlocked.stderr}`)

  // 2) Live kernel proof for codex (BUG-04): BOTH cli-native and forced outer seatbelt succeed with 0 nested sandbox_apply!
  const sCodex=await mgr.createSession({
    title:'Live Codex Anti-Nesting',
    repoPath:repoDir,
    cli:'codex',
    command:mockCodex,
    args:[]
  })
  const codexWt=sCodex.worktree_path

  // 2a) Default toggleSandbox(enabled: true) on codex -> codex_native (inner sandbox_exec succeeds with 0 Operation not permitted!)
  const codexNativeRes=await mgr.toggleSandbox(sCodex.id,{enabled:true,allowNetwork:false})
  assert.deepEqual(codexNativeRes.effective_sandbox,{
    mode:'codex_native',
    allow_network:false,
    cli:'codex',
    wrapper:null,
    nested_sandbox_disabled:false
  })
  const nativeSpec=ptyClient.sessions.get(sCodex.id)
  assert.equal(nativeSpec.command,mockCodex)
  const nativeRun=spawnSync(nativeSpec.command,nativeSpec.args,{cwd:codexWt,env:nativeSpec.env,encoding:'utf8',timeout:15000})
  assert.equal(nativeRun.status,0,`codex codex_native 模式内层 sandbox-exec 不得报错: ${nativeRun.stderr}`)
  assert.match(nativeRun.stdout,/CODEX_INNER_SANDBOX_OK/)
  assert.doesNotMatch(nativeRun.stderr,/sandbox_apply|Operation not permitted/i)

  // 2b) Forced outer seatbelt on codex -> injects --dangerously-bypass-approvals-and-sandbox, 0 nested sandbox_apply!
  const codexOuterRes=await mgr.toggleSandbox(sCodex.id,{enabled:true,sandboxMode:'seatbelt',allowNetwork:false})
  assert.deepEqual(codexOuterRes.effective_sandbox,{
    mode:'seatbelt',
    allow_network:false,
    cli:'codex',
    wrapper:'/usr/bin/sandbox-exec',
    nested_sandbox_disabled:true
  })
  const outerSpec=ptyClient.sessions.get(sCodex.id)
  assert.equal(outerSpec.command,'/usr/bin/sandbox-exec')
  const outerRun=spawnSync(outerSpec.command,outerSpec.args,{cwd:codexWt,env:outerSpec.env,encoding:'utf8',timeout:15000})
  assert.equal(outerRun.status,0,`codex 强制外层 Seatbelt 禁用内层后不得报 sandbox_apply: ${outerRun.stderr}`)
  assert.match(outerRun.stdout,/CODEX_OUTER_SEATBELT_OK/)
  assert.doesNotMatch(outerRun.stderr,/sandbox_apply|Operation not permitted/i)
  assert.equal(fs.readFileSync(path.join(codexWt,'codex-ok.txt'),'utf8'),'written-inside\n')

  // 2c) Toggle back OFF -> restores sandbox_mode='off', allow_network=true
  const codexOffRes=await mgr.toggleSandbox(sCodex.id,{enabled:false})
  assert.deepEqual(codexOffRes.effective_sandbox,{
    mode:'off',
    allow_network:true,
    cli:'codex',
    wrapper:null,
    nested_sandbox_disabled:false
  })
  assert.equal(codexOffRes.session.allow_network,true)
})

test('P1-09 按需只读 codex-review (triggerReview): 支持 Collaboration 与注入 reviewRunner，绝不修改 Worktree 文件',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-09-review-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const {repoDir}=createTempGitRepoWithRemote(tmp)
  const {hubRoot,ledger}=createHubEnv(tmp)
  t.after(()=>ledger.db.close())

  const ptyClient=createMockPtyClient()
  const wsV2=createMockWsV2()

  // 1) Via injected reviewRunner
  let capturedReview=null
  const mgrRunner=new PtySessionManager({
    ledger,
    ptyClient,
    wsV2,
    reviewRunner:async ctx=>{
      capturedReview=ctx
      return {status:'completed',review_job_id:'rev-mock-1',blockers:[],suggestions:['looks clean']}
    }
  })
  const s1=await mgrRunner.createSession({title:'Review Runner Test',repoPath:repoDir,cli:'shell'})
  fs.writeFileSync(path.join(s1.worktree_path,'README.md'),'# Updated for review\n')

  const rev1=await mgrRunner.triggerReview(s1.id,{checks:'检查改动完整性'})
  assert.equal(rev1.ok,true)
  assert.equal(rev1.readonly,true)
  assert.equal(rev1.review_job_id,'rev-mock-1')
  assert.equal(capturedReview.readonly,true)
  assert.match(capturedReview.reviewInfo.patch,/Updated for review/)
  assert.equal(fs.readFileSync(path.join(s1.worktree_path,'README.md'),'utf8'),'# Updated for review\n')

  // 2) Via real Collaboration + stubbed dispatcher.start (launches codex-review job without modifying worktree!)
  const startedJobIds=[]
  const fakeDispatcher={
    root:hubRoot,
    start(jobId) {
      startedJobIds.push(jobId)
      return ledger.task(jobId)
    },
    pipelineFailure() {}
  }
  fakeDispatcher.collaboration=new Collaboration(ledger,fakeDispatcher,{})

  const mgrCollab=new PtySessionManager({ledger,dispatcher:fakeDispatcher,ptyClient,wsV2,cfg:{}})
  const s2=await mgrCollab.createSession({title:'Collab Codex Review Test',repoPath:repoDir,cli:'codex'})
  fs.writeFileSync(path.join(s2.worktree_path,'README.md'),'# Collab review target\n')

  const rev2=await mgrCollab.triggerReview(s2.id,{checks:'按需只读 codex-review'})
  assert.equal(rev2.ok,true)
  assert.equal(rev2.readonly,true)
  assert.ok(rev2.review_job_id)
  assert.equal(startedJobIds.includes(rev2.review_job_id),true)

  const revTask=ledger.task(rev2.review_job_id)
  assert.equal(revTask.assignee,'codex-review')
  assert.equal(fs.readFileSync(path.join(s2.worktree_path,'README.md'),'utf8'),'# Collab review target\n','只读审查不得篡改 Worktree 文件')
})
