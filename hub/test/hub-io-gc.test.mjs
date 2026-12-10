import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {performance} from 'node:perf_hooks'
import {Ledger} from '../src/ledger.mjs'
import {
  clearNestedRepoChangesCache,
  inspectNestedRepoChanges,
  inspectNestedRepoChangesAsync
} from '../src/worktree.mjs'
import {
  buildTaskArtifactManifest,
  buildTaskArtifactManifestAsync,
  clearTaskArtifactManifestCache
} from '../src/output.mjs'
import {runWorkspaceGc} from '../src/workspace-gc.mjs'

const execFileAsync=promisify(execFile)
const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
}

function initNestedRepoFixture(repoDir) {
  fs.mkdirSync(path.join(repoDir,'src'),{recursive:true})
  fs.mkdirSync(path.join(repoDir,'node_modules','fake-pkg'),{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',repoDir],{stdio:'ignore'})
  git(repoDir,'config','user.name','Test')
  git(repoDir,'config','user.email','test@local')
  fs.writeFileSync(path.join(repoDir,'index.html'),'<h1>v1</h1>\n')
  fs.writeFileSync(path.join(repoDir,'src','legacy.js'),'export const a = 1;\nexport const b = 2;\n')
  fs.writeFileSync(path.join(repoDir,'src','obsolete.js'),'export const dead = true;\n')
  fs.writeFileSync(path.join(repoDir,'src','untouched.js'),'export const ok = true;\n')
  git(repoDir,'add','.')
  git(repoDir,'commit','-m','init baseline')

  fs.writeFileSync(path.join(repoDir,'index.html'),'<h1>v2</h1>\n<p>updated</p>\n')
  git(repoDir,'mv','src/legacy.js','src/modern.js')
  git(repoDir,'rm','src/obsolete.js')
  git(repoDir,'add','-A')
  git(repoDir,'commit','-m','feat: follow-up')

  fs.writeFileSync(path.join(repoDir,'untracked.txt'),'new untracked file\n')
  fs.writeFileSync(path.join(repoDir,'node_modules','fake-pkg','index.js'),'module.exports = 1;\n')
}

test('inspectNestedRepoChangesAsync 异步非阻塞、与同步版等价、二次命中缓存 < 5ms 且提交变更后自动失效',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hub-io-gc-nested-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const ws=path.join(tmp,'ws-1')
  const repoDir=path.join(ws,'repo')
  initNestedRepoFixture(repoDir)

  // Also test symlinked nested repo dir is rejected
  const externalRepo=path.join(tmp,'external-repo')
  initNestedRepoFixture(externalRepo)
  fs.symlinkSync(externalRepo,path.join(ws,'symlinked-repo'),'dir')

  clearNestedRepoChangesCache()
  const syncRes=inspectNestedRepoChanges(ws)

  clearNestedRepoChangesCache()
  // Verify event loop stays responsive while async git inspection runs
  let timerTickedDuringAsync=false
  const probeTimer=setTimeout(()=>{timerTickedDuringAsync=true},1)
  const asyncRes=await inspectNestedRepoChangesAsync(ws)
  clearTimeout(probeTimer)

  assert.equal(asyncRes.hasNestedGit,true)
  assert.equal(asyncRes.hasFollowupCommits,true)
  assert.equal(timerTickedDuringAsync,true,'异步 git 扫描期间事件循环必须保持可调度')

  assert.deepEqual([...asyncRes.trackedSet].sort(),[...syncRes.trackedSet].sort())
  assert.deepEqual([...asyncRes.changesByArtifact.entries()].sort(),[...syncRes.changesByArtifact.entries()].sort())
  assert.deepEqual(asyncRes.deletedEntries,syncRes.deletedEntries)

  assert.equal(asyncRes.changesByArtifact.get('repo/index.html')?.status,'modified')
  assert.equal(asyncRes.changesByArtifact.get('repo/src/modern.js')?.status,'updated')
  assert.equal(asyncRes.changesByArtifact.get('repo/src/modern.js')?.old_path,'repo/src/legacy.js')
  assert.equal(asyncRes.changesByArtifact.get('repo/src/obsolete.js')?.status,'deleted')
  assert.equal(asyncRes.changesByArtifact.get('repo/untracked.txt')?.status,'added')
  assert.equal(asyncRes.trackedSet.has('repo/src/untouched.js'),true)
  // Symlinked external repo must NOT leak into changes or trackedSet
  assert.equal(asyncRes.trackedSet.has('symlinked-repo/src/untouched.js'),false)
  assert.equal(asyncRes.changesByArtifact.has('symlinked-repo/index.html'),false)

  // Second call on unchanged nested repo must hit bounded mtime cache in < 5ms (typically < 1ms)
  const t0=performance.now()
  const cachedAsync=await inspectNestedRepoChangesAsync(ws)
  const asyncHitMs=performance.now()-t0
  assert.ok(asyncHitMs<5,`未变化嵌套仓库二次异步查询应命中缓存 < 5ms（实测 ${asyncHitMs.toFixed(2)}ms）`)
  assert.equal(cachedAsync.changesByArtifact.get('repo/index.html')?.status,'modified')

  const t1=performance.now()
  const cachedSync=inspectNestedRepoChanges(ws)
  const syncHitMs=performance.now()-t1
  assert.ok(syncHitMs<5,`未变化嵌套仓库二次同步查询应共享缓存 < 5ms（实测 ${syncHitMs.toFixed(2)}ms）`)
  assert.equal(cachedSync.changesByArtifact.get('repo/index.html')?.status,'modified')

  // Mutate nested repo with a new commit -> cache key (index + HEAD/ref mtime) invalidates automatically
  fs.writeFileSync(path.join(repoDir,'src','fresh.js'),'export const fresh = 42;\n')
  git(repoDir,'add','src/fresh.js')
  git(repoDir,'commit','-m','feat: add fresh module')

  const afterCommit=await inspectNestedRepoChangesAsync(ws)
  assert.equal(afterCommit.changesByArtifact.get('repo/src/fresh.js')?.status,'added')
  assert.equal(afterCommit.trackedSet.has('repo/src/fresh.js'),true)
})

test('buildTaskArtifactManifestAsync 批量异步 lstat、与同步版等价且终态任务缓存命中 < 5ms',async t=>{
  const tmpHub=fs.mkdtempSync(path.join(os.tmpdir(),'hub-io-gc-manifest-'))
  t.after(()=>fs.rmSync(tmpHub,{recursive:true,force:true}))

  const taskId='11111111-2222-4333-8444-555555555555'
  const ws=path.join(tmpHub,'workspaces',taskId)
  const repoDir=path.join(ws,'repo')
  const outDir=path.join(ws,'outputs')
  fs.mkdirSync(outDir,{recursive:true})
  fs.mkdirSync(path.join(ws,'inputs'),{recursive:true})

  initNestedRepoFixture(repoDir)
  fs.writeFileSync(path.join(ws,'REPLY.md'),'# 交付完成\n')
  fs.writeFileSync(path.join(ws,'TASK.md'),'# 任务说明\n')
  fs.writeFileSync(path.join(ws,'inputs','ref.png'),Buffer.from([0x89,0x50,0x4e,0x47]))
  fs.writeFileSync(path.join(outDir,'app-release.apk'),Buffer.from('PK\x03\x04TEST_APK_PAYLOAD'))

  // Create 150 artifacts to exercise multi-batch async fs.promises.lstat (batch size = 64)
  const artifacts=[
    'TASK.md',
    'inputs/ref.png',
    'REPLY.md',
    'outputs/app-release.apk',
    'repo/index.html',
    'repo/src/modern.js',
    'repo/src/untouched.js',
    'repo/untracked.txt',
    'repo/node_modules/fake-pkg/index.js'
  ]
  for(let i=0;i<150;i++) {
    const rel=`outputs/file_${String(i).padStart(3,'0')}.txt`
    fs.writeFileSync(path.join(ws,rel),`line-${i}\n`)
    artifacts.push(rel)
  }

  // Symlink inside outputs must have size_bytes = null (never follow symlinks)
  const outsideFile=path.join(tmpHub,'outside-secret.txt')
  fs.writeFileSync(outsideFile,'secret\n')
  fs.symlinkSync(outsideFile,path.join(outDir,'link.txt'))
  artifacts.push('outputs/link.txt')

  const task={
    id:taskId,
    status:'已通过',
    status_version:5,
    updated_at:'2026-12-08T00:00:00.000Z',
    run_id:null,
    worktree_path:null,
    artifacts
  }

  clearNestedRepoChangesCache()
  clearTaskArtifactManifestCache()
  const syncManifest=buildTaskArtifactManifest(task,null,{hubRoot:tmpHub})

  clearNestedRepoChangesCache()
  clearTaskArtifactManifestCache()
  const asyncManifest=await buildTaskArtifactManifestAsync(task,null,{hubRoot:tmpHub})

  assert.deepEqual(asyncManifest,syncManifest)
  assert.equal(asyncManifest.packages.length,1)
  assert.equal(asyncManifest.packages[0].file_name,'app-release.apk')
  assert.equal(asyncManifest.packages[0].installable_android,true)
  assert.equal(asyncManifest.summary.default_expanded,false)
  const byPath=new Map(asyncManifest.entries.map(e=>[e.path,e]))
  assert.equal(byPath.get('repo/index.html')?.status,'modified')
  assert.equal(byPath.get('repo/src/modern.js')?.status,'updated')
  assert.equal(byPath.get('repo/src/obsolete.js')?.status,'deleted')
  assert.equal(byPath.get('repo/src/untouched.js')?.status,'tracked')
  assert.equal(byPath.get('outputs/link.txt')?.size_bytes,null)
  assert.equal(byPath.has('TASK.md'),false)
  assert.equal(byPath.has('inputs/ref.png'),false)

  // Repeat call on terminal task (已通过) must hit manifest cache in < 5ms
  const t0=performance.now()
  const hitManifest=await buildTaskArtifactManifestAsync(task,null,{hubRoot:tmpHub})
  const hitMs=performance.now()-t0
  assert.ok(hitMs<5,`终态任务 manifest 二次查询应 < 5ms（实测 ${hitMs.toFixed(2)}ms）`)
  assert.deepEqual(hitManifest,asyncManifest)

  // Terminal task with 已打回 also hits cache < 5ms and invalidates when status_version/artifacts change
  const rejectedTask={...task,id:'22222222-2222-4333-8444-555555555555',status:'已打回'}
  await buildTaskArtifactManifestAsync(rejectedTask,null,{hubRoot:tmpHub})
  const t1=performance.now()
  await buildTaskArtifactManifestAsync(rejectedTask,null,{hubRoot:tmpHub})
  const rejHitMs=performance.now()-t1
  assert.ok(rejHitMs<5,`已打回终态任务 manifest 二次查询应 < 5ms（实测 ${rejHitMs.toFixed(2)}ms）`)

  const bumpedTask={...task,status_version:6,artifacts:[...artifacts,'outputs/extra.txt']}
  fs.writeFileSync(path.join(outDir,'extra.txt'),'extra\n')
  const refreshed=await buildTaskArtifactManifestAsync(bumpedTask,null,{hubRoot:tmpHub})
  assert.ok(refreshed.entries.some(e=>e.path==='outputs/extra.txt'),'status_version/artifacts 变更后缓存必须自动失效')
})

test('嵌套仓库子目录已跟踪文件未 git add/commit 改动：状态流转(执行中→待验收)立即失效，maxAgeMs 过期刷新且窗口内命中 < 5ms',async t=>{
  const tmpHub=fs.mkdtempSync(path.join(os.tmpdir(),'hub-io-gc-dirty-subdir-'))
  t.after(()=>fs.rmSync(tmpHub,{recursive:true,force:true}))

  const taskId='33333333-4444-4555-8666-777777777777'
  const ws=path.join(tmpHub,'workspaces',taskId)
  const repoDir=path.join(ws,'repo')
  initNestedRepoFixture(repoDir)

  const artifacts=[
    'repo/index.html',
    'repo/src/modern.js',
    'repo/src/untouched.js'
  ]
  const runningTask={
    id:taskId,
    status:'执行中',
    status_version:1,
    updated_at:'2026-12-08T01:00:00.000Z',
    run_id:'run-1',
    worktree_path:null,
    artifacts
  }

  clearNestedRepoChangesCache()
  clearTaskArtifactManifestCache()

  // 1) Open /manifest while task is running -> primes nestedRepoChangesCache with running scopeToken
  const m1=await buildTaskArtifactManifestAsync(runningTask,null,{hubRoot:tmpHub})
  const e1=m1.entries.find(e=>e.path==='repo/src/untouched.js')
  assert.equal(e1?.status,'tracked')
  assert.equal(e1?.additions,0)

  // 2) Modify tracked file in nested subdirectory WITHOUT git add / git commit
  //    (.git/index, .git/HEAD, branch ref, and top-level repo/ mtimes all stay unchanged!)
  const trackedSubFile=path.join(repoDir,'src','untouched.js')
  fs.writeFileSync(trackedSubFile,'export const ok = true;\nexport const extra1 = 1;\nexport const extra2 = 2;\nexport const extra3 = 3;\n')

  // Within 5s window & identical running scopeToken, repeat query still hits cache < 5ms
  const tHit0=performance.now()
  const mCachedRunning=await buildTaskArtifactManifestAsync(runningTask,null,{hubRoot:tmpHub})
  const runningHitMs=performance.now()-tHit0
  assert.ok(runningHitMs<5,`运行中窗口内同 scopeToken 重复查询应命中缓存 < 5ms（实测 ${runningHitMs.toFixed(2)}ms）`)
  assert.equal(mCachedRunning.entries.find(e=>e.path==='repo/src/untouched.js')?.additions,0)

  // 3) Task transitions 执行中 -> 待验收 (status & status_version changed) -> scopeToken mismatch invalidates immediately!
  const reviewTask={
    ...runningTask,
    status:'待验收',
    status_version:2,
    updated_at:'2026-12-08T01:00:01.000Z',
    run_id:null
  }
  const m2=await buildTaskArtifactManifestAsync(reviewTask,null,{hubRoot:tmpHub})
  const e2=m2.entries.find(e=>e.path==='repo/src/untouched.js')
  assert.equal(e2?.status,'modified','状态迁移(执行中→待验收)后必须立即刷出未提交子目录改动')
  assert.equal(e2?.additions,3)

  // Repeat query in 待验收 within TTL window hits cache < 5ms
  const tHit1=performance.now()
  const m2Hit=await buildTaskArtifactManifestAsync(reviewTask,null,{hubRoot:tmpHub})
  const reviewHitMs=performance.now()-tHit1
  assert.ok(reviewHitMs<5,`待验收窗口内重复查询应命中缓存 < 5ms（实测 ${reviewHitMs.toFixed(2)}ms）`)
  assert.equal(m2Hit.entries.find(e=>e.path==='repo/src/untouched.js')?.additions,3)

  // Sync buildTaskArtifactManifest also invalidates on scopeToken change (e.g. 待验收 -> 已通过)
  fs.writeFileSync(trackedSubFile,'export const ok = true;\nexport const extra1 = 1;\nexport const extra2 = 2;\nexport const extra3 = 3;\nexport const extra4 = 4;\n')
  const approvedTask={
    ...reviewTask,
    status:'已通过',
    status_version:3,
    updated_at:'2026-12-08T01:00:02.000Z'
  }
  const mApprovedSync=buildTaskArtifactManifest(approvedTask,null,{hubRoot:tmpHub})
  assert.equal(mApprovedSync.entries.find(e=>e.path==='repo/src/untouched.js')?.additions,4,'终态首次构建不得继承运行期/待验收陈旧嵌套缓存')

  // 4) Direct inspectNestedRepoChangesAsync & inspectNestedRepoChanges TTL (maxAgeMs) expiry test
  clearNestedRepoChangesCache()
  const ttlOpts={maxAgeMs:50,scopeToken:'ttl-scope-1'}
  const snap1=await inspectNestedRepoChangesAsync(ws,ttlOpts)
  assert.equal(snap1.changesByArtifact.get('repo/src/untouched.js')?.additions,4)

  // Edit tracked subdir file again (still no git add / commit)
  fs.writeFileSync(trackedSubFile,'export const ok = true;\nexport const extra1 = 1;\nexport const extra2 = 2;\nexport const extra3 = 3;\nexport const extra4 = 4;\nexport const extra5 = 5;\nexport const extra6 = 6;\n')

  // Inside maxAgeMs window -> fast cache hit < 5ms
  const tTtlHit=performance.now()
  const snapWithinTtl=await inspectNestedRepoChangesAsync(ws,ttlOpts)
  const ttlHitMs=performance.now()-tTtlHit
  assert.ok(ttlHitMs<5,`maxAgeMs 窗口内重复查询应命中缓存 < 5ms（实测 ${ttlHitMs.toFixed(2)}ms）`)
  assert.equal(snapWithinTtl.changesByArtifact.get('repo/src/untouched.js')?.additions,4)

  // Wait past maxAgeMs -> automatically refreshes and reflects new additions=6
  await new Promise(r=>setTimeout(r,65))
  const snapAfterTtl=await inspectNestedRepoChangesAsync(ws,ttlOpts)
  assert.equal(snapAfterTtl.changesByArtifact.get('repo/src/untouched.js')?.additions,6,'maxAgeMs 过期后必须自动刷出子目录最新 diff')

  // Repeat immediately after refresh -> fast cache hit < 5ms
  const tTtlHit2=performance.now()
  const snapAfterHit=await inspectNestedRepoChangesAsync(ws,ttlOpts)
  const ttlHit2Ms=performance.now()-tTtlHit2
  assert.ok(ttlHit2Ms<5,`刷新后窗口内二次查询应命中缓存 < 5ms（实测 ${ttlHit2Ms.toFixed(2)}ms）`)
  assert.equal(snapAfterHit.changesByArtifact.get('repo/src/untouched.js')?.additions,6)

  // Sync inspectNestedRepoChanges also respects maxAgeMs expiry
  fs.writeFileSync(trackedSubFile,'export const ok = true;\nexport const extra1 = 1;\nexport const extra2 = 2;\nexport const extra3 = 3;\nexport const extra4 = 4;\nexport const extra5 = 5;\nexport const extra6 = 6;\nexport const extra7 = 7;\n')
  await new Promise(r=>setTimeout(r,65))
  const syncAfterTtl=inspectNestedRepoChanges(ws,ttlOpts)
  assert.equal(syncAfterTtl.changesByArtifact.get('repo/src/untouched.js')?.additions,7,'同步版 maxAgeMs 过期后亦须刷出最新 diff')
})

test('runWorkspaceGc 严格保护交付物与非终态/拆单父任务，dryRun 不删文件，apply 精准清理超期终态 repository/ 与 repo/',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hub-io-gc-run-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const tmpHub=path.join(tmp,'hub')
  const workspacesDir=path.join(tmpHub,'workspaces')
  fs.mkdirSync(path.join(tmpHub,'data'),{recursive:true})
  fs.mkdirSync(workspacesDir,{recursive:true})

  // Create a real source git repo with node_modules to verify worktree remove + prune & symlink target preservation
  const srcRepo=path.join(tmp,'source-repo')
  fs.mkdirSync(path.join(srcRepo,'node_modules','demo-lib'),{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',srcRepo],{stdio:'ignore'})
  git(srcRepo,'config','user.name','Test')
  git(srcRepo,'config','user.email','test@local')
  fs.writeFileSync(path.join(srcRepo,'README.md'),'# Source Repo\n')
  fs.writeFileSync(path.join(srcRepo,'.gitignore'),'node_modules/\n')
  fs.writeFileSync(path.join(srcRepo,'node_modules','demo-lib','keep.txt'),'MUST_SURVIVE\n')
  git(srcRepo,'add','README.md','.gitignore')
  git(srcRepo,'commit','-m','init source repo')

  const ledger=new Ledger(tmpHub)
  t.after(()=>{try {ledger.db.close()} catch {}})

  const nowMs=Date.parse('2026-12-08T12:00:00.000Z')
  const oldTs='2026-12-06T00:00:00.000Z'     // 60h ago (> 24h)
  const recentTs='2026-12-08T10:30:00.000Z'  // 1.5h ago (< 24h)

  function seedTask({id,status,updatedAt,runId=null,parentId=null,repository=null,worktreePath=null}) {
    ledger.db.prepare(`
      INSERT INTO tasks(id,parent_id,title,description,lead,assignee,status,acceptance_criteria,artifacts,created_at,updated_at,run_id,repository,worktree_path)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id,parentId,`task-${id}`,'desc','whale','codex',status,'ok','[]',updatedAt,updatedAt,runId,repository,worktreePath)
  }

  function populateProtected(wsDir) {
    fs.mkdirSync(path.join(wsDir,'outputs'),{recursive:true})
    fs.mkdirSync(path.join(wsDir,'inputs'),{recursive:true})
    fs.mkdirSync(path.join(wsDir,'child-artifacts','sub','outputs'),{recursive:true})
    fs.writeFileSync(path.join(wsDir,'outputs','deliverable.apk'),'APK_DATA')
    fs.writeFileSync(path.join(wsDir,'inputs','ref.png'),'PNG_DATA')
    fs.writeFileSync(path.join(wsDir,'REPLY.md'),'# Final Reply\n')
    fs.writeFileSync(path.join(wsDir,'TASK.md'),'# Task Brief\n')
    fs.writeFileSync(path.join(wsDir,'PROGRESS.md'),'# Progress\n')
    fs.writeFileSync(path.join(wsDir,'child-artifacts','sub','outputs','child.txt'),'CHILD_OK')
  }

  function populateNestedRepo(wsDir,bytes=2048) {
    const r=path.join(wsDir,'repo')
    fs.mkdirSync(path.join(r,'.git'),{recursive:true})
    fs.writeFileSync(path.join(r,'payload.bin'),Buffer.alloc(bytes,0x61))
  }

  // 1) Expired terminal '已通过' with registered git worktree + symlinked node_modules + uncontrolled repo/
  const approvedOldId='aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
  const approvedOldWs=path.join(workspacesDir,approvedOldId)
  populateProtected(approvedOldWs)
  populateNestedRepo(approvedOldWs,4096)
  const wtTarget=path.join(approvedOldWs,'repository')
  git(srcRepo,'worktree','add','-b',`agent-task/${approvedOldId}`,wtTarget,'HEAD')
  fs.writeFileSync(path.join(wtTarget,'untracked-build.bin'),Buffer.alloc(3072,0x62))
  fs.symlinkSync(path.join(srcRepo,'node_modules'),path.join(wtTarget,'node_modules'),'dir')
  seedTask({
    id:approvedOldId,
    status:'已通过',
    updatedAt:oldTs,
    repository:srcRepo,
    worktreePath:wtTarget
  })

  // 2) Expired terminal '已打回' with plain repository/ dir + nested repo/
  const rejectedOldId='bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  const rejectedOldWs=path.join(workspacesDir,rejectedOldId)
  populateProtected(rejectedOldWs)
  populateNestedRepo(rejectedOldWs,1024)
  fs.mkdirSync(path.join(rejectedOldWs,'repository'),{recursive:true})
  fs.writeFileSync(path.join(rejectedOldWs,'repository','code.js'),'console.log(1)\n'.repeat(100))
  seedTask({id:rejectedOldId,status:'已打回',updatedAt:oldTs})

  // 3) Recent terminal '已通过' (within retention window) -> must be preserved
  const recentId='cccccccc-3333-4333-8333-cccccccccccc'
  const recentWs=path.join(workspacesDir,recentId)
  populateProtected(recentWs)
  populateNestedRepo(recentWs,1024)
  seedTask({id:recentId,status:'已通过',updatedAt:recentTs})

  // 4) Legal split parent task (14bc8e4f pattern: status='执行中' AND run_id=NULL) -> MUST NEVER be touched!
  const splitParentId='14bc8e4f-4444-4444-8444-14bc8e4f0000'
  const splitParentWs=path.join(workspacesDir,splitParentId)
  populateProtected(splitParentWs)
  populateNestedRepo(splitParentWs,1024)
  fs.mkdirSync(path.join(splitParentWs,'repository'),{recursive:true})
  fs.writeFileSync(path.join(splitParentWs,'repository','parent.txt'),'KEEP_PARENT')
  seedTask({id:splitParentId,status:'执行中',updatedAt:oldTs,runId:null})
  seedTask({id:'f7efb180-5555-4555-8555-f7efb1800000',status:'待验收',updatedAt:oldTs,parentId:splitParentId})

  // 5) Other non-terminal statuses (all older than 24h) -> MUST NEVER be touched!
  const nonTerminals=[
    ['dddddddd-0001-4001-8001-dddddddddddd','执行中','run-active-1'],
    ['dddddddd-0002-4002-8002-dddddddddddd','待验收',null],
    ['dddddddd-0003-4003-8003-dddddddddddd','已分派',null],
    ['dddddddd-0004-4004-8004-dddddddddddd','待拆解',null]
  ]
  for(const [id,status,runId] of nonTerminals) {
    const ws=path.join(workspacesDir,id)
    populateProtected(ws)
    populateNestedRepo(ws,512)
    fs.mkdirSync(path.join(ws,'repository'),{recursive:true})
    fs.writeFileSync(path.join(ws,'repository','keep.txt'),status)
    seedTask({id,status,updatedAt:oldTs,runId})
  }

  // 6) Orphan directory not present in DB -> MUST NEVER be touched!
  const orphanWs=path.join(workspacesDir,'orphan-dir-no-db-row')
  populateNestedRepo(orphanWs,512)
  fs.mkdirSync(path.join(orphanWs,'repository'),{recursive:true})
  fs.writeFileSync(path.join(orphanWs,'repository','orphan.txt'),'KEEP_ORPHAN')

  // 7) Terminal task with unsettled task_runs row -> MUST NEVER be touched!
  const activeRunGuardId='eeeeeeee-6666-4666-8666-eeeeeeeeeeee'
  const activeRunGuardWs=path.join(workspacesDir,activeRunGuardId)
  populateNestedRepo(activeRunGuardWs,512)
  seedTask({id:activeRunGuardId,status:'已通过',updatedAt:oldTs,runId:null})
  ledger.db.prepare(`
    INSERT INTO task_runs(id,task_id,idempotency_key,state,reserved_at,updated_at)
    VALUES('run-reconciling',?, 'idem-1', 'reconciling', ?, ?)
  `).run(activeRunGuardId,oldTs,oldTs)

  // 8) Symlink escape guard: terminal task whose repo/ is a symlink outside workspaces/
  const symlinkTaskId='ffffffff-7777-4777-8777-ffffffffffff'
  const symlinkTaskWs=path.join(workspacesDir,symlinkTaskId)
  const outsideTarget=path.join(tmp,'outside-precious-dir')
  fs.mkdirSync(outsideTarget,{recursive:true})
  fs.writeFileSync(path.join(outsideTarget,'precious.txt'),'DO_NOT_DELETE')
  populateProtected(symlinkTaskWs)
  fs.symlinkSync(outsideTarget,path.join(symlinkTaskWs,'repo'),'dir')
  seedTask({id:symlinkTaskId,status:'已通过',updatedAt:oldTs})

  const ledgerDbPath=path.join(tmpHub,'data','ledger.sqlite')

  // Phase A: dryRun (default = true) must report candidates & bytes WITHOUT deleting anything
  const dryRes=runWorkspaceGc({workspacesDir,ledgerDbPath,retentionHours:24,nowMs})
  assert.equal(dryRes.dryRun,true)
  assert.equal(dryRes.scanned,11)
  assert.equal(dryRes.eligible,3)
  assert.equal(dryRes.removedDirs.length,4)
  assert.ok(dryRes.freedBytes>=4096+3072+1024)
  assert.equal(dryRes.prunedRepos.length,0)
  assert.ok(dryRes.errors.some(e=>e.taskId===symlinkTaskId && e.code==='symlink_skipped'))
  // Nothing deleted on disk during dryRun!
  assert.equal(fs.existsSync(wtTarget),true)
  assert.equal(fs.existsSync(path.join(approvedOldWs,'repo')),true)
  assert.equal(fs.existsSync(path.join(rejectedOldWs,'repository')),true)
  assert.equal(fs.existsSync(path.join(rejectedOldWs,'repo')),true)

  // Phase B: apply (dryRun = false) cleans ONLY expired terminal repository/ and repo/
  const applyRes=runWorkspaceGc({workspacesDir,ledgerDbPath,retentionHours:24,dryRun:false,pruneGitRepos:true,nowMs})
  assert.equal(applyRes.dryRun,false)
  assert.equal(applyRes.eligible,3)
  assert.equal(applyRes.removedDirs.length,4)
  assert.equal(applyRes.freedBytes,dryRes.freedBytes)
  assert.deepEqual(applyRes.prunedRepos,[fs.realpathSync(srcRepo)])

  // Target subdirs of expired terminal tasks removed
  assert.equal(fs.existsSync(wtTarget),false)
  assert.equal(fs.existsSync(path.join(approvedOldWs,'repo')),false)
  assert.equal(fs.existsSync(path.join(rejectedOldWs,'repository')),false)
  assert.equal(fs.existsSync(path.join(rejectedOldWs,'repo')),false)

  // Git worktree list no longer contains the removed worktree
  const wtList=git(srcRepo,'worktree','list','--porcelain')
  assert.equal(wtList.includes(approvedOldId),false,'git worktree remove + prune 应从源仓登记表彻底移除')

  // Symlinked node_modules target inside source repo MUST remain intact
  assert.equal(fs.readFileSync(path.join(srcRepo,'node_modules','demo-lib','keep.txt'),'utf8'),'MUST_SURVIVE\n')

  // Protected deliverables inside cleaned terminal tasks MUST ALL remain intact
  for(const ws of [approvedOldWs,rejectedOldWs]) {
    assert.equal(fs.readFileSync(path.join(ws,'outputs','deliverable.apk'),'utf8'),'APK_DATA')
    assert.equal(fs.readFileSync(path.join(ws,'inputs','ref.png'),'utf8'),'PNG_DATA')
    assert.equal(fs.readFileSync(path.join(ws,'REPLY.md'),'utf8'),'# Final Reply\n')
    assert.equal(fs.readFileSync(path.join(ws,'TASK.md'),'utf8'),'# Task Brief\n')
    assert.equal(fs.readFileSync(path.join(ws,'PROGRESS.md'),'utf8'),'# Progress\n')
    assert.equal(fs.readFileSync(path.join(ws,'child-artifacts','sub','outputs','child.txt'),'utf8'),'CHILD_OK')
  }

  // Recent terminal task preserved
  assert.equal(fs.existsSync(path.join(recentWs,'repo')),true)

  // Legal split parent task (status='执行中' AND run_id=NULL) preserved 100%
  assert.equal(fs.existsSync(path.join(splitParentWs,'repository','parent.txt')),true)
  assert.equal(fs.existsSync(path.join(splitParentWs,'repo')),true)

  // All non-terminal tasks preserved
  for(const [id] of nonTerminals) {
    assert.equal(fs.existsSync(path.join(workspacesDir,id,'repository','keep.txt')),true)
    assert.equal(fs.existsSync(path.join(workspacesDir,id,'repo')),true)
  }

  // Orphan & active-run-guard preserved
  assert.equal(fs.existsSync(path.join(orphanWs,'repository','orphan.txt')),true)
  assert.equal(fs.existsSync(path.join(orphanWs,'repo')),true)
  assert.equal(fs.existsSync(path.join(activeRunGuardWs,'repo')),true)

  // Symlink escape target untouched
  assert.equal(fs.readFileSync(path.join(outsideTarget,'precious.txt'),'utf8'),'DO_NOT_DELETE')

  // Passing an open `db` handle directly must work cleanly without closing the caller's DB
  const dbDirectRes=runWorkspaceGc({workspacesDir,db:ledger.db,retentionHours:24,dryRun:true,nowMs})
  assert.equal(dbDirectRes.dryRun,true)
  assert.equal(dbDirectRes.removedDirs.length,0,'已清理的终态目录二次扫描应无待清理项')
  assert.ok(ledger.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n>=10,'传入外部 db 句柄后不得关闭调用方连接')
})

test('hub/scripts/workspace-gc.mjs CLI 默认 --dry-run，显式 --apply 才真实清理并输出可读汇总',async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'hub-io-gc-cli-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const tmpHub=path.join(tmp,'hub')
  const workspacesDir=path.join(tmpHub,'workspaces')
  fs.mkdirSync(path.join(tmpHub,'data'),{recursive:true})
  fs.mkdirSync(workspacesDir,{recursive:true})

  const ledger=new Ledger(tmpHub)
  const taskId='99999999-1111-4111-8111-999999999999'
  const oldTs=new Date(Date.now()-72*3600*1000).toISOString()
  ledger.db.prepare(`
    INSERT INTO tasks(id,title,description,lead,assignee,status,acceptance_criteria,artifacts,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(taskId,'cli-gc-test','desc','whale','codex','已通过','ok','[]',oldTs,oldTs)
  ledger.db.close()

  const ws=path.join(workspacesDir,taskId)
  fs.mkdirSync(path.join(ws,'repo'),{recursive:true})
  fs.mkdirSync(path.join(ws,'outputs'),{recursive:true})
  fs.writeFileSync(path.join(ws,'repo','junk.bin'),Buffer.alloc(2048,0x78))
  fs.writeFileSync(path.join(ws,'outputs','keep.txt'),'KEEP')
  fs.writeFileSync(path.join(ws,'REPLY.md'),'KEEP_REPLY')

  const cliScript=path.join(repoRoot,'hub','scripts','workspace-gc.mjs')
  const dbPath=path.join(tmpHub,'data','ledger.sqlite')

  // Default invocation is dry-run
  const dryOut=await execFileAsync(process.execPath,[
    '--disable-warning=ExperimentalWarning',
    cliScript,
    '--workspaces-dir',workspacesDir,
    '--db',dbPath,
    '--retention-hours','24'
  ],{encoding:'utf8'})
  assert.match(dryOut.stdout,/DRY-RUN/)
  assert.match(dryOut.stdout,/--apply/)
  assert.equal(fs.existsSync(path.join(ws,'repo','junk.bin')),true,'CLI 默认必须为 dry-run，不得删除文件')

  // Explicit --apply removes repo/ and preserves outputs/ + REPLY.md
  const applyOut=await execFileAsync(process.execPath,[
    '--disable-warning=ExperimentalWarning',
    cliScript,
    '--apply',
    '--workspaces-dir',workspacesDir,
    '--db',dbPath,
    '--retention-hours','24'
  ],{encoding:'utf8'})
  assert.match(applyOut.stdout,/APPLY/)
  assert.equal(fs.existsSync(path.join(ws,'repo')),false)
  assert.equal(fs.readFileSync(path.join(ws,'outputs','keep.txt'),'utf8'),'KEEP')
  assert.equal(fs.readFileSync(path.join(ws,'REPLY.md'),'utf8'),'KEEP_REPLY')

  // Passing both --dry-run and --apply fails safely
  await assert.rejects(
    execFileAsync(process.execPath,[
      '--disable-warning=ExperimentalWarning',
      cliScript,
      '--dry-run',
      '--apply',
      '--workspaces-dir',workspacesDir,
      '--db',dbPath
    ]),
    err=>Boolean(err && err.code!==0)
  )
})

test('运行 ledger-item4-worker-watchdog.test.mjs 结束后 0 残留 hang.mjs 子进程且临时目录已回收',async t=>{
  const isolatedTmp=fs.mkdtempSync(path.join(os.tmpdir(),'io-gc-wd-iso-'))
  t.after(()=>fs.rmSync(isolatedTmp,{recursive:true,force:true}))

  const watchdogTest=path.join(repoRoot,'hub','test','ledger-item4-worker-watchdog.test.mjs')
  const childEnv={...process.env,TMPDIR:isolatedTmp}
  delete childEnv.NODE_TEST_CONTEXT
  const {stdout,stderr}=await execFileAsync(process.execPath,[
    '--disable-warning=ExperimentalWarning',
    '--test',
    '--test-reporter=spec',
    watchdogTest
  ],{
    cwd:repoRoot,
    env:childEnv,
    encoding:'utf8',
    timeout:30000
  })
  const combined=`${stdout}\n${stderr}`
  assert.match(combined,/pass 3/)
  assert.match(combined,/fail 0/)

  const {stdout:psOut}=await execFileAsync('/bin/ps',['-axo','pid,command'],{encoding:'utf8'})
  const leaked=psOut
    .split('\n')
    .filter(line=>line.includes(isolatedTmp) || (line.includes('hang.mjs') && line.includes(path.basename(isolatedTmp))))
  assert.deepEqual(leaked,[],`watchdog 测试结束后不得残留任何 hang.mjs 或子进程，发现：${leaked.join('\n')}`)

  const leftoverDirs=fs.readdirSync(isolatedTmp).filter(name=>name.startsWith('ac-item4-'))
  assert.deepEqual(leftoverDirs,[],'watchdog 测试临时目录应在退出时全部清理')
})
