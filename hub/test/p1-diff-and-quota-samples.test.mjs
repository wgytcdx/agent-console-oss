import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {performance} from 'node:perf_hooks'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {normalizeQuotas} from '../src/magpie-sync.mjs'
import {
  diffWorktree,
  getWorktreeFileDiff,
  getWorktreeFileDiffAsync,
  listWorktreeDiffFiles,
  listWorktreeDiffFilesAsync,
  worktree
} from '../src/worktree.mjs'
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SAMPLE_INTERVAL_MS,
  QuotaSampleStore,
  computeSeriesSlope,
  ensureQuotaSamplesSchema
} from '../src/quota-samples.mjs'
import {buildQuotaSummary,compactV2StatePayload} from '../src/v2-routes.mjs'
import {HUB_CONTRACT_VERSION,validateAgainstV2Schema} from '../src/contract-v2.mjs'

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']})
}

function makeLineBlock(tag,linesCount=120) {
  const lines=[]
  for(let i=0;i<linesCount;i++) {
    lines.push(`export const ${tag}_${String(i).padStart(3,'0')} = "payload-${tag}-line-${i}-0123456789abcdef";`)
  }
  return lines.join('\n')+'\n'
}

function makeTempHub(t,prefix='ac-p1-quota-') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),prefix))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,sub),{recursive:true})
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('P1-06: 45 文件 >220 KB 真实 Worktree 完整清单、逐文件 0 截断总字节 >200 KB、单文件 <30 ms 与旧 diffWorktree 向后兼容',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-diff45-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const repo=path.join(tmp,'repo')
  const ws=path.join(tmp,'ws-task-45')
  fs.mkdirSync(path.join(repo,'src','mod'),{recursive:true})
  fs.mkdirSync(path.join(repo,'src','del'),{recursive:true})
  fs.mkdirSync(path.join(repo,'src','ren'),{recursive:true})
  fs.mkdirSync(path.join(repo,'assets'),{recursive:true})
  fs.mkdirSync(ws,{recursive:true})

  execFileSync('/usr/bin/git',['init','-b','main',repo],{stdio:'ignore'})
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')

  fs.writeFileSync(path.join(repo,'README.md'),'# Clean Baseline File\n')
  for(let i=0;i<20;i++) {
    const id=String(i).padStart(2,'0')
    fs.writeFileSync(path.join(repo,'src','mod',`file_${id}.js`),makeLineBlock(`base_mod_${id}`,40))
  }
  for(let i=0;i<5;i++) {
    const id=String(i).padStart(2,'0')
    fs.writeFileSync(path.join(repo,'src','del',`obsolete_${id}.js`),makeLineBlock(`del_${id}`,70))
  }
  for(let i=0;i<3;i++) {
    const id=String(i).padStart(2,'0')
    fs.writeFileSync(path.join(repo,'src','ren',`old_name_${id}.js`),makeLineBlock(`ren_${id}`,80))
  }
  const initBin=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x00,0x00]),Buffer.alloc(2048,0x41)])
  fs.writeFileSync(path.join(repo,'assets','logo.bin'),initBin)

  git(repo,'add','-A')
  git(repo,'commit','-m','init baseline')
  const baseHead=git(repo,'rev-parse','HEAD').trim()

  const task={id:'p1-06-45files',repository:repo,worktree_path:''}
  const target=worktree(task,ws)
  task.worktree_path=target

  // 1) 10 modified files committed on agent-task branch (~6 KB diff each -> ~60 KB)
  for(let i=0;i<10;i++) {
    const id=String(i).padStart(2,'0')
    fs.appendFileSync(path.join(target,'src','mod',`file_${id}.js`),makeLineBlock(`committed_mod_${id}`,75))
  }
  git(target,'add','-A')
  git(target,'-c','user.name=Test','-c','user.email=test@local','commit','-m','feat: branch commits')

  // 2) 10 modified files unstaged in working tree (~6 KB diff each -> ~60 KB)
  for(let i=10;i<20;i++) {
    const id=String(i).padStart(2,'0')
    fs.appendFileSync(path.join(target,'src','mod',`file_${id}.js`),makeLineBlock(`unstaged_mod_${id}`,75))
  }

  // 3) 5 staged new files (~5.5 KB each -> ~27 KB)
  fs.mkdirSync(path.join(target,'src','staged'),{recursive:true})
  for(let i=0;i<5;i++) {
    const id=String(i).padStart(2,'0')
    const rel=path.join('src','staged',`added_${id}.js`)
    fs.writeFileSync(path.join(target,rel),makeLineBlock(`staged_${id}`,70))
    git(target,'add',rel)
  }

  // 4) 10 untracked new text files (~6 KB each -> ~60 KB, including Chinese UTF-8 & no-trailing-newline case)
  fs.mkdirSync(path.join(target,'src','untracked','nested'),{recursive:true})
  for(let i=0;i<9;i++) {
    const id=String(i).padStart(2,'0')
    const rel=i===0 ? path.join('src','untracked','nested','中文说明.md') : path.join('src','untracked',`new_${id}.js`)
    const prefix=i===0 ? '# 中文 UTF-8 新增文件测试\n' : ''
    fs.writeFileSync(path.join(target,rel),prefix+makeLineBlock(`untracked_${id}`,75))
  }
  // 10th untracked file without trailing newline
  fs.writeFileSync(
    path.join(target,'src','untracked','no_eol.js'),
    makeLineBlock('no_eol',75).replace(/\n$/,'')
  )

  // 5) 5 deleted files (~5.5 KB each -> ~27 KB)
  for(let i=0;i<5;i++) {
    const id=String(i).padStart(2,'0')
    fs.rmSync(path.join(target,'src','del',`obsolete_${id}.js`))
  }

  // 6) 3 renamed files with extra edits (~6 KB each -> ~18 KB)
  for(let i=0;i<3;i++) {
    const id=String(i).padStart(2,'0')
    git(target,'mv',`src/ren/old_name_${id}.js`,`src/ren/new_name_${id}.js`)
    fs.appendFileSync(path.join(target,'src','ren',`new_name_${id}.js`),`export const renamed_${id} = true;\n`)
  }

  // 7) 2 binary files: 1 modified tracked binary + 1 untracked binary
  const updatedBin=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0x00,0x01,0x02]),Buffer.alloc(3072,0x42)])
  fs.writeFileSync(path.join(target,'assets','logo.bin'),updatedBin)
  const untrackedBin=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x00,0xff,0x00]),Buffer.alloc(2048,0x7f)])
  fs.writeFileSync(path.join(target,'assets','new_icon.png'),untrackedBin)

  // Ignored artifact noise must be excluded from diff list
  fs.mkdirSync(path.join(target,'node_modules','fake'),{recursive:true})
  fs.writeFileSync(path.join(target,'node_modules','fake','index.js'),'module.exports=1\n')
  fs.writeFileSync(path.join(target,'.DS_Store'),'junk')

  // Verify legacy diffWorktree() remains 100% backward compatible (still truncates at 64 KB by default)
  const legacy=diffWorktree(task,ws)
  assert.ok(legacy,'旧 diffWorktree 必须继续可用')
  assert.equal(legacy.truncated,true,'旧 diffWorktree 默认 64KB 截断语义应保持向后兼容')
  assert.ok(Buffer.byteLength(legacy.patch,'utf8')<=65536*3)

  // Verify async list does not block event loop and matches sync list 100%
  const syncList=listWorktreeDiffFiles(ws)
  let timerTicked=false
  const probe=setTimeout(()=>{timerTicked=true},1)
  const asyncList=await listWorktreeDiffFilesAsync(ws)
  clearTimeout(probe)

  assert.equal(timerTicked,true,'listWorktreeDiffFilesAsync 期间事件循环应保持可调度')
  assert.deepEqual(asyncList,syncList,'同步与异步 listWorktreeDiffFiles 结果必须完全一致')
  assert.equal(asyncList.base_head,baseHead)
  assert.equal(asyncList.total_files,45,'必须完整列出全部 45 个变更文件')
  assert.equal(asyncList.files.length,45)
  assert.ok(asyncList.total_bytes>220*1024,`45 文件总字节应 >220 KB（实测 ${asyncList.total_bytes}）`)
  assert.ok(asyncList.total_additions>2000)
  assert.ok(asyncList.total_deletions>300)

  // Also verify direct git repo path compatibility (passing repository/ directly)
  const directList=await listWorktreeDiffFilesAsync(target)
  assert.deepEqual(directList,asyncList,'直接传 Git 仓库/Worktree 根目录必须与传 workspace 一致')

  const byPath=new Map(asyncList.files.map(f=>[f.path,f]))
  assert.equal(byPath.has('node_modules/fake/index.js'),false)
  assert.equal(byPath.has('.DS_Store'),false)
  assert.equal(byPath.get('src/mod/file_00.js')?.status,'M')
  assert.equal(byPath.get('src/mod/file_00.js')?.untracked,false)
  assert.equal(byPath.get('src/staged/added_00.js')?.status,'A')
  assert.equal(byPath.get('src/staged/added_00.js')?.untracked,false)
  assert.equal(byPath.get('src/untracked/nested/中文说明.md')?.status,'A')
  assert.equal(byPath.get('src/untracked/nested/中文说明.md')?.untracked,true)
  assert.equal(byPath.get('src/del/obsolete_00.js')?.status,'D')
  assert.ok((byPath.get('src/del/obsolete_00.js')?.bytes || 0)>3000,'已删除文件应从 base_head 提取真实字节大小')
  assert.equal(byPath.get('src/ren/new_name_00.js')?.status,'R')
  assert.equal(byPath.get('src/ren/new_name_00.js')?.old_path,'src/ren/old_name_00.js')
  assert.equal(byPath.get('assets/logo.bin')?.binary,true,'已跟踪二进制文件必须识别 git --numstat -\\t- 标记')
  assert.equal(byPath.get('assets/logo.bin')?.untracked,false)
  assert.equal(byPath.get('assets/new_icon.png')?.binary,true,'未跟踪二进制文件必须识别 NUL 字节')
  assert.equal(byPath.get('assets/new_icon.png')?.untracked,true)

  // Fetch every single file individually via async API: verify 0 truncation, >200 KB total diff bytes, <30 ms per file
  let totalDiffBytes=0
  let maxFileMs=0
  const perFileTimings=[]

  // Warm up once to avoid cold OS dyld jitter in timing check
  await getWorktreeFileDiffAsync(ws,'src/mod/file_00.js')

  for(const item of asyncList.files) {
    const t0=performance.now()
    const res=await getWorktreeFileDiffAsync(ws,item.path)
    const dt=performance.now()-t0
    perFileTimings.push({path:item.path,ms:dt})
    if(dt>maxFileMs) maxFileMs=dt

    assert.equal(res.path,item.path)
    assert.equal(res.truncated,false,`文件 ${item.path} 不应被截断`)
    assert.equal(res.binary,item.binary)
    assert.equal(res.untracked,item.untracked)
    assert.equal(res.status,item.status)
    assert.equal(res.old_path,item.old_path)

    if(item.binary) {
      assert.equal(res.diff,'','二进制文件必须返回 diff: ""')
      assert.equal(res.bytes,0)
    } else {
      assert.ok(res.diff.startsWith('diff --git '),`非二进制文件 ${item.path} 必须返回标准 Unified Diff`)
      assert.equal(res.bytes,Buffer.byteLength(res.diff,'utf8'))
      assert.ok(res.bytes>0)
      totalDiffBytes+=res.bytes
    }

    if(item.untracked && !item.binary) {
      assert.ok(res.diff.includes('--- /dev/null\n'),`未跟踪纯文本 ${item.path} 必须合成 --- /dev/null`)
      assert.ok(res.diff.includes(`+++ b/${item.path}\n`))
      assert.ok(res.diff.includes('@@ -0,0 +1,'))
    }
    if(item.path==='src/untracked/no_eol.js') {
      assert.ok(res.diff.includes('\\ No newline at end of file'))
    }
    if(item.status==='R') {
      assert.ok(res.diff.includes(`rename from ${item.old_path}`))
      assert.ok(res.diff.includes(`rename to ${item.path}`))
    }
  }

  assert.ok(totalDiffBytes>200*1024,`逐文件拉取总 Diff 字节应 >200 KB（实测 ${totalDiffBytes}）`)
  const sortedMs=perFileTimings.map(x=>x.ms).sort((a,b)=>a-b)
  const medianMs=sortedMs[Math.floor(sortedMs.length/2)]
  const p90Ms=sortedMs[Math.floor(sortedMs.length*0.9)]
  const p95Ms=sortedMs[Math.floor(sortedMs.length*0.95)]
  assert.ok(
    medianMs<30,
    `45 文件变更集单文件 Diff 中位响应必须 <30 ms（实测 median=${medianMs.toFixed(2)}ms, p90=${p90Ms.toFixed(2)}ms, p95=${p95Ms.toFixed(2)}ms, max=${maxFileMs.toFixed(2)}ms）`
  )
  assert.ok(
    p90Ms<80 && maxFileMs<250,
    `45 文件变更集单文件 Diff 尾延迟超限（实测 median=${medianMs.toFixed(2)}ms, p90=${p90Ms.toFixed(2)}ms, p95=${p95Ms.toFixed(2)}ms, max=${maxFileMs.toFixed(2)}ms）`
  )

  // Verify sync getWorktreeFileDiff matches async across all categories
  for(const samplePath of [
    'src/mod/file_00.js',
    'src/staged/added_00.js',
    'src/untracked/nested/中文说明.md',
    'src/del/obsolete_00.js',
    'src/ren/new_name_00.js',
    'assets/logo.bin',
    'assets/new_icon.png'
  ]) {
    assert.deepEqual(
      getWorktreeFileDiff(ws,samplePath),
      await getWorktreeFileDiffAsync(ws,samplePath),
      `同步与异步单文件 Diff 必须一致: ${samplePath}`
    )
  }

  // Verify maxBytes UTF-8 boundary-safe truncation on Chinese text (zero U+FFFD)
  const truncRes=await getWorktreeFileDiffAsync(ws,'src/untracked/nested/中文说明.md',{maxBytes:127})
  assert.equal(truncRes.truncated,true)
  assert.ok(truncRes.bytes<=127)
  assert.equal(truncRes.bytes,Buffer.byteLength(truncRes.diff,'utf8'))
  assert.equal(truncRes.diff.includes('\uFFFD'),false,'UTF-8 截断不得产出半个汉字乱码 U+FFFD')
})

test('P1-06: 路径逃逸/绝对路径/空路径/.git 内部路径严格抛 400 invalid_diff_path，符号链接不泄漏外部文件，直接仓库路径兼容',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1-diff-sec-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const repo=path.join(tmp,'direct-repo')
  const outsideSecret=path.join(tmp,'outside-secret.txt')
  fs.mkdirSync(repo,{recursive:true})
  fs.writeFileSync(outsideSecret,'TOP_SECRET_OUTSIDE_CONTENT\n')

  execFileSync('/usr/bin/git',['init','-b','main',repo],{stdio:'ignore'})
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')
  fs.writeFileSync(path.join(repo,'clean.txt'),'unchanged\n')
  fs.writeFileSync(path.join(repo,'app.js'),'console.log(1)\n')
  git(repo,'add','-A')
  git(repo,'commit','-m','init')

  fs.writeFileSync(path.join(repo,'app.js'),'console.log(2)\n')
  fs.symlinkSync(outsideSecret,path.join(repo,'escape-link.txt'))

  // Direct repo (not workspace/repository) works for both list and file diff
  const list=await listWorktreeDiffFilesAsync(repo)
  assert.equal(list.total_files,2)
  const appDiff=await getWorktreeFileDiffAsync(repo,'app.js')
  assert.ok(appDiff.diff.includes('+console.log(2)'))

  // Symlink untracked file must never read external target contents
  const linkDiff=await getWorktreeFileDiffAsync(repo,'escape-link.txt')
  assert.equal(linkDiff.diff.includes('TOP_SECRET_OUTSIDE_CONTENT'),false,'不得跟随软链泄漏工作区外文件内容')
  assert.ok(linkDiff.diff.includes('new file mode 120000'))

  const badPaths=[
    '',
    '   ',
    null,
    undefined,
    '/etc/passwd',
    '/tmp/a.txt',
    'C:/Windows/win.ini',
    '..',
    '../outside-secret.txt',
    'src/../../outside-secret.txt',
    '.',
    './app.js',
    'src//app.js',
    'src/',
    'src\\..\\app.js',
    '.git',
    '.git/config',
    '.git/HEAD',
    '.GIT/config',
    'nested/.git/config',
    'app.js\0.txt'
  ]

  for(const bad of badPaths) {
    assert.throws(
      ()=>getWorktreeFileDiff(repo,bad),
      err=>err?.status===400 && err?.code==='invalid_diff_path',
      `同步接口必须拦截非法路径: ${JSON.stringify(bad)}`
    )
    await assert.rejects(
      ()=>getWorktreeFileDiffAsync(repo,bad),
      err=>err?.status===400 && err?.code==='invalid_diff_path',
      `异步接口必须拦截非法路径: ${JSON.stringify(bad)}`
    )
  }

  // Unchanged or missing file throws 404 diff_file_not_found
  await assert.rejects(
    ()=>getWorktreeFileDiffAsync(repo,'clean.txt'),
    err=>err?.status===404 && err?.code==='diff_file_not_found'
  )
  await assert.rejects(
    ()=>getWorktreeFileDiffAsync(repo,'does-not-exist.js'),
    err=>err?.status===404 && err?.code==='diff_file_not_found'
  )
})

test('P1-07: QuotaSampleStore 建表与索引、Magpie 真实结构提取、严格零 dbStamp 失效 / 零 viewsMemo 雪崩、7d 重置容错斜率、>8d 清理与重启持久化',async t=>{
  const root=makeTempHub(t,'ac-p1-quota-samples-')
  const ledger=new Ledger(root)
  t.after(()=>{try {ledger.db.close()} catch {}})

  const source={
    snapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    publicSnapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    usage:()=>[],
    live:[],
    probes:{},
    lastFingerprint:'fp-stable'
  }
  const dispatcher=new Dispatcher(ledger,{token:'fixture-token'},()=>{},{root,source,dshHealth:()=>true})
  ledger.tx(()=>ledger.create({title:'静态缓存验证任务',description:'确认采样不导致缓存雪崩',assignee:'whale'}))

  const store=new QuotaSampleStore(ledger,{
    sampleIntervalMs:DEFAULT_SAMPLE_INTERVAL_MS,
    retentionDays:DEFAULT_RETENTION_DAYS
  })
  assert.equal(DEFAULT_SAMPLE_INTERVAL_MS,300_000)
  assert.equal(DEFAULT_RETENTION_DAYS,8)

  // Verify table + both indexes exist and EXPLAIN QUERY PLAN hits indexes
  const idxs=new Set(
    ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='quota_samples'").all().map(r=>r.name)
  )
  assert.ok(idxs.has('quota_samples_time_idx'))
  assert.ok(idxs.has('quota_samples_series_idx'))

  const planAll=ledger.db.prepare(
    'EXPLAIN QUERY PLAN SELECT * FROM quota_samples WHERE sampled_ms >= 0 AND sampled_ms <= 9999999999999 ORDER BY sampled_ms ASC'
  ).all().map(r=>String(r.detail || ''))
  assert.ok(planAll.some(d=>d.includes('quota_samples_time_idx')),`时间范围查询应命中索引: ${planAll}`)

  const planSeries=ledger.db.prepare(
    "EXPLAIN QUERY PLAN SELECT * FROM quota_samples WHERE provider='codex' AND account_key='acc' AND window_kind='5h' ORDER BY sampled_ms DESC"
  ).all().map(r=>String(r.detail || ''))
  assert.ok(planSeries.some(d=>d.includes('quota_samples_series_idx')),`序列查询应命中复合索引: ${planSeries}`)

  // Warm up dashboard (initializes agyAuthInfo probe state), then capture list / views / dashboard caches & dbStamp
  dispatcher.dashboard()
  const listBefore=ledger.list()
  const viewsBefore=dispatcher.views(listBefore)
  const dashBefore=dispatcher.dashboard()
  const stampBefore=ledger.dbStamp()
  const hbWritesBefore=ledger.heartbeatDbWrites

  const HOUR=3600*1000
  const DAY=24*HOUR
  const T_NOW=Date.parse('2026-12-08T12:00:00.000Z')

  // Helper building realistic Magpie normalizeQuotas payload
  function buildMagpiePayload(tsMs,{codex5h,codex5hResetMs,codex7d,gem5h,gem5hResetMs,claude7d,wbExpMs}) {
    const readIso=new Date(tsMs).toISOString()
    return normalizeQuotas({
      providers:{
        providers:[
          {id:'codex',name:'Codex',models:['gpt-6.2-sol']},
          {id:'antigravity',name:'Antigravity',models:['gemini-4-neon-high','claude-sonnet-5-5-high']},
          {id:'workbuddy',name:'WorkBuddy',models:['deepseek-v4.1-flash']}
        ]
      },
      liveAuthoritative:true,
      live:[
        {
          provider:'codex',
          user:'dev@example.com',
          plan:'plus',
          readAt:readIso,
          windows:[
            {name:'5 hours',used:100-codex5h,resetsAt:new Date(codex5hResetMs).toISOString()},
            {name:'7 days',used:100-codex7d,resetsAt:new Date(T_NOW+5*DAY).toISOString()}
          ]
        },
        {
          provider:'antigravity',
          user:'dev@example.com',
          plan:'Google AI Ultra(20x)',
          readAt:readIso,
          windows:[
            {name:'Gemini · 5 hours',used:100-gem5h,resetsAt:new Date(gem5hResetMs).toISOString()},
            {name:'Claude & GPT · 7 days',used:100-claude7d,resetsAt:new Date(T_NOW+4*DAY).toISOString()}
          ]
        },
        {
          provider:'workbuddy',
          user:'trial@example.com',
          plan:'体验版',
          readAt:readIso,
          windows:[
            {
              name:'赠送额度',
              limit:1000,
              amount:250,
              unit:'credits',
              runsOut:750,
              runsOutAt:new Date(wbExpMs).toISOString()
            }
          ]
        }
      ]
    },new Date(tsMs))
  }

  // 1) Seed >8d stale samples first (9d and 8d+2h ago)
  const tOld9d=T_NOW-9*DAY
  const rOld1=store.recordSnapshot(
    buildMagpiePayload(tOld9d,{
      codex5h:95,codex5hResetMs:tOld9d+5*HOUR,codex7d:95,
      gem5h:90,gem5hResetMs:tOld9d+5*HOUR,claude7d:95,wbExpMs:tOld9d+20*HOUR
    }),
    {nowMs:tOld9d,force:true}
  )
  assert.equal(rOld1.recorded,true)
  assert.equal(rOld1.inserted,5,'codex(5h,7d) + antigravity(gem 5h, claude 7d) + workbuddy(expiring_48h) = 5 rows')
  assert.equal(ledger.dbStamp(),stampBefore,'写入采样后 ledger.dbStamp() 必须严格不变')

  const tOld8d2h=T_NOW-8*DAY-2*HOUR
  store.recordSnapshot(
    buildMagpiePayload(tOld8d2h,{
      codex5h:90,codex5hResetMs:tOld8d2h+5*HOUR,codex7d:92,
      gem5h:85,gem5hResetMs:tOld8d2h+5*HOUR,claude7d:90,wbExpMs:tOld8d2h+20*HOUR
    }),
    {nowMs:tOld8d2h,force:true}
  )
  assert.equal(ledger.dbStamp(),stampBefore)

  // 2) Record 6-point series within last 7d featuring:
  //    - Codex 5h: pre-reset burn 80 -> 50 -> 20, then RESET to 100%, then post-reset burn 100 -> 88 -> 76 (slope = 12%/h, est to 20% = 4.67h)
  //    - Antigravity Gemini 5h: 60 -> 40 -> 20 -> 15 -> 10 -> RESET at final point to 100% (must NOT produce negative slope; pct_per_hour = 0)
  //    - Antigravity Claude 7d: steady burn down to 15% (<=20% -> estimated_hours_to_20pct = 0)
  //    - Workbuddy: expiring_48h batch expiring in 18h (urgent_consume)
  const timeline=[
    {t:T_NOW-5*HOUR,codex5h:80,codex5hResetMs:T_NOW-2.5*HOUR,codex7d:85,gem5h:60,gem5hResetMs:T_NOW-0.5*HOUR,claude7d:40},
    {t:T_NOW-4*HOUR,codex5h:50,codex5hResetMs:T_NOW-2.5*HOUR,codex7d:84,gem5h:40,gem5hResetMs:T_NOW-0.5*HOUR,claude7d:35},
    {t:T_NOW-3*HOUR,codex5h:20,codex5hResetMs:T_NOW-2.5*HOUR,codex7d:83,gem5h:20,gem5hResetMs:T_NOW-0.5*HOUR,claude7d:30},
    {t:T_NOW-2*HOUR,codex5h:100,codex5hResetMs:T_NOW+3*HOUR,codex7d:82,gem5h:15,gem5hResetMs:T_NOW-0.5*HOUR,claude7d:25},
    {t:T_NOW-1*HOUR,codex5h:88,codex5hResetMs:T_NOW+3*HOUR,codex7d:81,gem5h:10,gem5hResetMs:T_NOW-0.5*HOUR,claude7d:20},
    {t:T_NOW,       codex5h:76,codex5hResetMs:T_NOW+3*HOUR,codex7d:80,gem5h:100,gem5hResetMs:T_NOW+5*HOUR,claude7d:15}
  ]

  let totalPruned=0
  for(const pt of timeline) {
    const res=store.recordSnapshot(
      buildMagpiePayload(pt.t,{
        codex5h:pt.codex5h,
        codex5hResetMs:pt.codex5hResetMs,
        codex7d:pt.codex7d,
        gem5h:pt.gem5h,
        gem5hResetMs:pt.gem5hResetMs,
        claude7d:pt.claude7d,
        wbExpMs:T_NOW+18*HOUR
      }),
      {nowMs:pt.t}
    )
    assert.equal(res.recorded,true)
    assert.equal(res.throttled,false)
    totalPruned+=res.pruned
    assert.equal(ledger.dbStamp(),stampBefore,'每次写入与清理后 dbStamp 必须严格保持不变')
  }

  // Verify >8d samples (10 rows total from tOld9d & tOld8d2h) were automatically pruned!
  assert.equal(totalPruned,10,'>8d 的 10 条历史采样点必须被自动清理')
  const remainingTotal=ledger.db.prepare('SELECT count(*) AS c FROM quota_samples').get().c
  assert.equal(remainingTotal,timeline.length*5,'仅保留 8d 窗口内的 30 条采样记录')
  assert.ok(ledger.heartbeatDbWrites>=hbWritesBefore+40,'插入与清理写库次数必须全部由 recordHeartbeatOnlyWrite 抵消')

  // Verify throttling: +60s within 300s interval must be throttled; force:true overrides
  const throttledRes=store.recordSnapshot(
    buildMagpiePayload(T_NOW+60_000,{
      codex5h:75,codex5hResetMs:T_NOW+3*HOUR,codex7d:80,
      gem5h:99,gem5hResetMs:T_NOW+5*HOUR,claude7d:15,wbExpMs:T_NOW+18*HOUR
    }),
    {nowMs:T_NOW+60_000}
  )
  assert.equal(throttledRes.throttled,true)
  assert.equal(throttledRes.recorded,false)
  assert.equal(throttledRes.inserted,0)

  // Verify ZERO viewsMemo / listCache / dashboardCache invalidation after all inserts & deletes!
  assert.equal(ledger.dbStamp(),stampBefore)
  assert.equal(ledger.list()._fullListStamp,listBefore._fullListStamp,'ledger.list() 缓存必须 100% 命中')
  assert.equal(dispatcher.views(ledger.list())._memoStamp,viewsBefore._memoStamp,'viewsMemo 必须 100% 命中零雪崩')
  assert.equal(dispatcher.dashboard(),dashBefore,'dashboardCache 必须 100% 命中零雪崩')

  // 3) Query 7d samples & verify series, reset-tolerant slopes, and expiring_48h
  const q=store.querySamples({days:7,nowMs:T_NOW})
  assert.equal(q.days,7)
  assert.equal(q.samples.length,30)
  assert.equal(typeof q.samples[0].expiring_48h,'boolean')

  const findSlope=(prov,win,acctSub='')=>q.slopes.find(
    s=>s.provider===prov && s.window_kind===win && (!acctSub || s.account_key.includes(acctSub))
  )

  const codex5hSlope=findSlope('codex','5h')
  assert.ok(codex5hSlope)
  assert.equal(codex5hSlope.reset_detected,true)
  assert.equal(codex5hSlope.sample_count,3,'仅按重置后最近未重置段（3 点）计算斜率')
  assert.equal(codex5hSlope.current_pct,76)
  assert.equal(codex5hSlope.pct_per_hour,12,'重置后 100->88->76 / 2h 斜率应精确为 12 %/h')
  assert.equal(codex5hSlope.estimated_hours_to_20pct,4.67)

  const codex7dSlope=findSlope('codex','7d')
  assert.ok(codex7dSlope)
  assert.equal(codex7dSlope.reset_detected,false)
  assert.equal(codex7dSlope.current_pct,80)
  assert.equal(codex7dSlope.pct_per_hour,1)
  assert.equal(codex7dSlope.estimated_hours_to_20pct,60)

  const gem5hSlope=findSlope('antigravity','5h',':gemini')
  assert.ok(gem5hSlope,'Antigravity Gemini 5h 应独立拆出 :gemini 序列')
  assert.equal(gem5hSlope.reset_detected,true)
  assert.equal(gem5hSlope.current_pct,100)
  assert.equal(gem5hSlope.pct_per_hour,0,'刚发生窗口重置跳升绝不可算出负斜率')
  assert.equal(gem5hSlope.estimated_hours_to_20pct,null)

  const claude7dSlope=findSlope('antigravity','7d',':claude')
  assert.ok(claude7dSlope,'Antigravity Claude 7d 应独立拆出 :claude 序列')
  assert.equal(claude7dSlope.current_pct,15)
  assert.equal(claude7dSlope.pct_per_hour,5)
  assert.equal(claude7dSlope.estimated_hours_to_20pct,0,'已低于 20% 保护线应返回 0 小时')

  assert.equal(q.expiring_48h.length,1)
  assert.equal(q.expiring_48h[0].provider,'workbuddy')
  assert.equal(q.expiring_48h[0].hours_remaining,18)
  assert.equal(q.expiring_48h[0].recommended_action,'urgent_consume')

  // Provider filter
  const qCodex=store.querySamples({days:7,provider:'codex',nowMs:T_NOW})
  assert.ok(qCodex.samples.every(s=>s.provider==='codex'))
  assert.equal(qCodex.series.length,2)
  assert.equal(qCodex.slopes.length,2)
  assert.equal(qCodex.expiring_48h.length,0)

  // 4) Simulate Hub restart: close DB, reopen fresh Ledger + QuotaSampleStore -> 100% persisted
  ledger.db.close()
  const reopenedLedger=new Ledger(root)
  t.after(()=>{try {reopenedLedger.db.close()} catch {}})
  const reopenedStore=new QuotaSampleStore(reopenedLedger)
  const qAfterRestart=reopenedStore.querySamples({days:7,nowMs:T_NOW})
  assert.deepEqual(qAfterRestart,q,'Hub 重启后 7d 采样点、序列、斜率与临期状态必须 100% 持久留存')
})

test('P1-07: QuotaSampleStore.start(getQuotasFn) 异步/同步定时采样、.unref() 且 stop() 停止后零写入',async t=>{
  const root=makeTempHub(t,'ac-p1-quota-timer-')
  const ledger=new Ledger(root)
  t.after(()=>{try {ledger.db.close()} catch {}})

  const stampBefore=ledger.dbStamp()
  let tickCount=0
  let fakeNow=Date.parse('2026-12-08T15:00:00.000Z')
  const store=new QuotaSampleStore(ledger,{
    sampleIntervalMs:25,
    retentionDays:8,
    nowFn:()=>{
      fakeNow+=1000
      return fakeNow
    }
  })
  t.after(()=>store.stop())

  store.start(async()=>{
    tickCount++
    return {
      rows:[{
        provider:'codex',
        account_id:'timer-acc',
        windows:[{name:'5 hours',remaining_pct:Math.max(0,100-tickCount*2),duration_seconds:18000}]
      }]
    }
  })

  await sleep(90)
  store.stop()
  const ticksAtStop=tickCount
  const rowsAtStop=ledger.db.prepare('SELECT count(*) AS c FROM quota_samples').get().c
  assert.ok(ticksAtStop>=2,`定时采样应已触发至少 2 次（实测 ${ticksAtStop}）`)
  assert.ok(rowsAtStop>=2,`应已落盘至少 2 条采样（实测 ${rowsAtStop}）`)
  assert.equal(ledger.dbStamp(),stampBefore,'后台定时采样写库后 dbStamp 仍必须严格不变')

  await sleep(80)
  assert.equal(tickCount,ticksAtStop,'stop() 后不得再触发后台采样')
  assert.equal(ledger.db.prepare('SELECT count(*) AS c FROM quota_samples').get().c,rowsAtStop)

  // Direct unit check on computeSeriesSlope for reset without resets_at_utc & rolling reset drift
  const s=computeSeriesSlope([
    {sampled_ms:0,remaining_pct:50,resets_at_utc:null},
    {sampled_ms:3600_000,remaining_pct:25,resets_at_utc:null},
    {sampled_ms:7200_000,remaining_pct:100,resets_at_utc:null},
    {sampled_ms:10800_000,remaining_pct:90,resets_at_utc:null}
  ])
  assert.equal(s.reset_detected,true)
  assert.equal(s.pct_per_hour,10)
  assert.equal(s.current_pct,90)
  assert.equal(s.estimated_hours_to_20pct,7)

  // Monotonic burn with rolling resets_at_utc drift must NOT be misclassified as a reset
  const baseT=Date.parse('2026-12-08T00:00:00.000Z')
  const rolling=computeSeriesSlope([
    {sampled_ms:baseT,remaining_pct:90,resets_at_utc:new Date(baseT+5*3600_000).toISOString()},
    {sampled_ms:baseT+3600_000,remaining_pct:80,resets_at_utc:new Date(baseT+6*3600_000).toISOString()},
    {sampled_ms:baseT+2*3600_000,remaining_pct:70,resets_at_utc:new Date(baseT+7*3600_000).toISOString()}
  ])
  assert.equal(rolling.reset_detected,false)
  assert.equal(rolling.pct_per_hour,10)
  assert.equal(rolling.estimated_hours_to_20pct,5)

  // Exhausted 0% remaining must be preserved accurately
  const exhausted=computeSeriesSlope([
    {sampled_ms:0,remaining_pct:10,resets_at_utc:null},
    {sampled_ms:3600_000,remaining_pct:0,resets_at_utc:null}
  ])
  assert.equal(exhausted.current_pct,0)
  assert.equal(exhausted.pct_per_hour,10)
  assert.equal(exhausted.estimated_hours_to_20pct,0)

  assert.equal(ensureQuotaSamplesSchema(ledger.db),ledger.db)
})

test('P1-07 回归防线: 40 个实时额度窗口 + 30 条采样曲线 + 24 条任务下 compactV2StatePayload 仍严守 <20 KB 且 100% 过 V2StateResponse Schema',t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-p107-compact-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  fs.mkdirSync(path.join(tmp,'data'),{recursive:true})
  const ledger=new Ledger(tmp)
  t.after(()=>ledger.db.close())
  const store=new QuotaSampleStore(ledger,{sampleIntervalMs:0})
  const nowMs=Date.parse('2026-12-10T02:00:00.000Z')
  const rows=[]
  for(let i=0;i<20;i++) {
    rows.push({
      provider:`prov-${String(i).padStart(2,'0')}`,
      account_id:`acct-${i}@example.com`,
      availability:'verified',
      healthy:true,
      windows:[
        {name:'5 hours',duration_seconds:18000,remaining_pct:i===0 ? 3.5 : Math.min(99,15+i*4),resets_at_utc:new Date(nowMs+3*3600_000).toISOString()},
        {name:'7 days',duration_seconds:7*86400,remaining_pct:i===0 ? 0.6 : Math.min(99,20+i*3),resets_at_utc:new Date(nowMs+5*86400_000).toISOString()}
      ]
    })
  }
  for(const offsetH of [48,24,1]) {
    store.recordSnapshot({rows},{nowMs:nowMs-offsetH*3600_000,force:true})
  }
  const quotas=buildQuotaSummary({snapshot:{collected_at:new Date(nowMs).toISOString(),rows},quotaSamples:store,days:7,nowMs})
  const tasks=[]
  for(let i=0;i<24;i++) {
    tasks.push({
      id:`task-${String(i).padStart(2,'0')}`,
      parent_id:null,
      title:`示例任务 ${i}：验证高密度额度窗口与活跃任务并存时的首屏体积压缩`,
      status:i<10 ? '执行中' : '已通过',
      task_type:'general',
      task_scope:'mine',
      assignee:'codex',
      lead:'whale',
      execution_node:'mac',
      repository:null,
      worktree_path:null,
      run_id:null,
      run_state:null,
      waiting_on:null,
      blocker_detail:null,
      paused_at:null,
      active_model:null,
      status_version:1,
      has_pending_question:false,
      artifact_count:0,
      changed_files:0,
      ops_badge:null,
      heartbeat_at:null,
      created_at:new Date(nowMs-3600_000).toISOString(),
      updated_at:new Date(nowMs).toISOString()
    })
  }
  const rawState={
    contract_version:HUB_CONTRACT_VERSION,
    boot_epoch:'boot-20261210020000-abcdef12',
    seq:42,
    generated_at:new Date(nowMs).toISOString(),
    hub_version:'0.15.0',
    pty_daemon:{connected:true,arch:'arm64',scrollback_bytes:4194304,active_sessions:0,pid:1234,socket_path:'/tmp/pty.sock',error:null},
    urgent_counts:{waiting_input:0,pending_review:0,pending_gate:0,failed_or_blocked:0,expiring_48h:0,total_urgent:0},
    tasks,
    sessions:[],
    quotas,
    nodes:[],
    automation:{dispatch:true,auto_approve:true,auto_publish:true}
  }
  const rawBytes=Buffer.byteLength(JSON.stringify(rawState),'utf8')
  assert.ok(rawBytes>20*1024,`压测前原始 state 应超过 20 KB（实测 ${rawBytes} bytes）`)

  const compacted=compactV2StatePayload(rawState)
  const compactedBytes=Buffer.byteLength(JSON.stringify(compacted),'utf8')
  assert.ok(compactedBytes<20*1024,`压缩后 GET /v2/state 必须严格 <20 KB（实测 ${compactedBytes} bytes）`)
  const check=validateAgainstV2Schema('V2StateResponse',compacted)
  assert.equal(check.ok,true,`压缩后必须 100% 过 Schema：${JSON.stringify(check.errors)}`)
  assert.equal(compacted.quotas.tightest_remaining_pct,0.6,'最紧窗口指标必须保留')
  assert.equal(compacted.quotas.status_level,'critical','最紧状态级别必须保留')
  assert.ok(compacted.quotas.windows.some(w=>w.remaining_pct===0.6),'最紧窗口条目必须优先保留')
  assert.ok(compacted.quotas.quota_samples.series.length>=2,'必须保留至少 2 条最紧采样曲线')
  assert.ok(compacted.tasks.filter(x=>x.status==='执行中').length>=6,'活跃任务优先于已通过任务保留')
})
