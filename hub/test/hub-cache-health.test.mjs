import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {performance} from 'node:perf_hooks'
import {setTimeout as sleep} from 'node:timers/promises'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {NodeManager,DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS} from '../src/nodes.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Sweep} from '../src/sweep.mjs'
import {createHealthMonitor} from '../src/health.mjs'

function makeTempHub(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ac-hub-cache-health-'))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(dir,sub),{recursive:true})
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

function makeWinPayload(overrides={}) {
  return {
    hostname:'win-worker',
    name:'win-worker',
    tailscale_ip:'100.64.0.10',
    port:42862,
    tailscale_online:true,
    magpie_ok:true,
    magpie_url:'http://127.0.0.1:3425',
    version:'0.14.0',
    policy_version:'v1',
    agents:{
      antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,account:'fixture@example.com'},
      codex:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,model:'gpt-6.2-sol'},
      dsh:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true,instance:'win-worker'}
    },
    capabilities:{
      auto_release:true,
      macos_app:false,
      android_gradle:true,
      node_package:true,
      windows_desktop:true
    },
    git_credentials:{ready:true,mode:'wincredman'},
    active_tasks:[],
    active_runs:{},
    pending_completions:[],
    ...overrides
  }
}

function queryPlanDetails(db,sql) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r=>String(r.detail || ''))
}

test('1) 5 处缺失 SQLite 索引均已创建且 EXPLAIN QUERY PLAN 全部命中索引（无全表 SCAN / 无 TEMP B-TREE）',t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())
  const sweep=new Sweep(ledger,{routingAdvice:()=>({})},{})
  assert.ok(sweep)

  const indexes=new Set(
    ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r=>r.name)
  )
  for(const expected of [
    'task_runs_reserved_idx',
    'task_runs_state_idx',
    'sweep_runs_created_idx',
    'task_events_ts_idx',
    'tasks_dead_letter_idx'
  ]) {
    assert.ok(indexes.has(expected),`缺少索引: ${expected}`)
  }

  // 1. task_runs(reserved_at DESC)
  const planRunsRecent=queryPlanDetails(
    ledger.db,
    'SELECT r.id, t.title FROM task_runs r JOIN tasks t ON t.id=r.task_id ORDER BY r.reserved_at DESC LIMIT 80'
  )
  assert.ok(planRunsRecent.some(d=>d.includes('task_runs_reserved_idx')),`task_runs recent 应命中索引: ${planRunsRecent}`)
  assert.ok(!planRunsRecent.some(d=>d.includes('TEMP B-TREE')),`task_runs recent 不应有 TEMP B-TREE: ${planRunsRecent}`)

  // 2. task_runs(state)
  const planRunsState=queryPlanDetails(
    ledger.db,
    "SELECT count(*) AS n FROM task_runs WHERE state='reconciling'"
  )
  assert.ok(planRunsState.some(d=>d.includes('task_runs_state_idx') && d.includes('SEARCH')),`task_runs state 应命中 SEARCH 索引: ${planRunsState}`)

  // 3. sweep_runs(created_at) serving ORDER BY created_at DESC, rowid DESC LIMIT 1
  const planSweepLatest=queryPlanDetails(
    ledger.db,
    'SELECT * FROM sweep_runs ORDER BY created_at DESC, rowid DESC LIMIT 1'
  )
  assert.ok(planSweepLatest.some(d=>d.includes('sweep_runs_created_idx')),`sweep_runs latest 应命中索引: ${planSweepLatest}`)
  assert.ok(!planSweepLatest.some(d=>d.includes('TEMP B-TREE')),`sweep_runs latest 不应有 TEMP B-TREE: ${planSweepLatest}`)

  const planSweepPoll=queryPlanDetails(
    ledger.db,
    "SELECT m.slot_key FROM sweep_runs r CROSS JOIN sweep_run_meta m ON m.sweep_id=r.id WHERE m.kind='hourly' ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1"
  )
  assert.ok(planSweepPoll.some(d=>d.includes('sweep_runs_created_idx')),`sweep.poll prior 应命中索引: ${planSweepPoll}`)
  assert.ok(!planSweepPoll.some(d=>d.includes('TEMP B-TREE')),`sweep.poll prior 不应有 TEMP B-TREE: ${planSweepPoll}`)

  // 4. task_events(ts)
  const planEventsTs=queryPlanDetails(
    ledger.db,
    "SELECT * FROM task_events WHERE ts>='2026-01-01T00:00:00.000Z' ORDER BY ts, id LIMIT 200"
  )
  assert.ok(planEventsTs.some(d=>d.includes('task_events_ts_idx') && d.includes('SEARCH')),`task_events ts 应命中 SEARCH 索引: ${planEventsTs}`)
  assert.ok(!planEventsTs.some(d=>d.includes('TEMP B-TREE')),`task_events ts 不应有 TEMP B-TREE: ${planEventsTs}`)

  // 5. tasks(dead_lettered_at)
  const planDeadLetters=queryPlanDetails(
    ledger.db,
    'SELECT * FROM tasks WHERE dead_lettered_at IS NOT NULL ORDER BY dead_lettered_at'
  )
  assert.ok(planDeadLetters.some(d=>d.includes('tasks_dead_letter_idx') && d.includes('SEARCH')),`tasks dead_lettered_at 应命中 SEARCH 索引: ${planDeadLetters}`)
  assert.ok(!planDeadLetters.some(d=>d.includes('TEMP B-TREE')),`tasks dead_lettered_at 不应有 TEMP B-TREE: ${planDeadLetters}`)

  // 验证旧版 sweep_runs 重建迁移后仍保留 sweep_runs_created_idx
  const legacyRoot=makeTempHub(t)
  const legacyLedger=new Ledger(legacyRoot)
  t.after(()=>legacyLedger.db.close())
  legacyLedger.db.exec('DROP TABLE sweep_runs; CREATE TABLE sweep_runs (id TEXT PRIMARY KEY, local_day TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, items TEXT NOT NULL);')
  new Sweep(legacyLedger,{routingAdvice:()=>({})},{})
  const legacyIdx=legacyLedger.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='sweep_runs_created_idx'").get()
  assert.ok(legacyIdx,'旧 sweep_runs 表迁移重建后必须重新创建 sweep_runs_created_idx')
})

test('2) Win 心跳节流 + recordHeartbeatOnlyWrite 零缓存失效 + 状态变更/旁路直写/外部 WAL 写入立即失效 + shutdown 刷盘',t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())

  let fakeNow=Date.parse('2026-12-08T10:00:00.000Z')
  const cfg={token:'fixture-token',nodes:{win:{tailscaleIp:'100.64.0.10',port:42862}}}
  const nodes=new NodeManager(ledger.db,cfg,{
    clock:()=>fakeNow,
    recordHeartbeatOnlyWrite:fn=>ledger.recordHeartbeatOnlyWrite(fn)
  })
  const source={
    snapshot:()=>({providers:[],rows:[],collected_at:new Date(fakeNow).toISOString()}),
    publicSnapshot:()=>({providers:[],rows:[],collected_at:new Date(fakeNow).toISOString()}),
    usage:()=>[],
    live:[],
    probes:{},
    lastFingerprint:'fp-stable'
  }
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{root,nodes,source,dshHealth:()=>true})
  ledger.tx(()=>ledger.create({title:'静态任务',description:'测试缓存命中',assignee:'whale'}))

  assert.equal(DEFAULT_HEARTBEAT_PERSIST_INTERVAL_MS,45_000)

  // 2a) 首次上线心跳：offline -> online，必须 statusChanged=true 并推进 dbStamp
  const stampBeforeOnline=ledger.dbStamp()
  const hb1=nodes.recordHeartbeat('win',makeWinPayload())
  assert.equal(hb1.statusChanged,true,'首次上线心跳 statusChanged 必须为 true')
  assert.equal(hb1.status,'online')
  const stampAfterOnline=ledger.dbStamp()
  assert.notEqual(stampAfterOnline,stampBeforeOnline,'节点上线应更新业务缓存版本')

  // 预热 list / views / dashboard 缓存
  const list1=ledger.list()
  const views1=dispatcher.views(list1)
  const dash1=dispatcher.dashboard()
  const tcAfterOnline=ledger.db.prepare('SELECT total_changes() AS c').get().c
  const dbRow1=ledger.db.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get('win')
  assert.equal(dbRow1.last_heartbeat_at,new Date(fakeNow).toISOString())

  // 2b) +15s、+30s 无变更常规心跳：内存更新、0 SQLite 写、dbStamp 不变、statusChanged=false
  fakeNow+=15_000
  const hb2=nodes.recordHeartbeat('win',makeWinPayload())
  assert.equal(hb2.statusChanged,false,'无变更常规心跳 statusChanged 应为 false')
  assert.equal(hb2.last_heartbeat_at,new Date(fakeNow).toISOString(),'内存心跳时间戳应实时更新')
  assert.equal(hb2.heartbeat_age_seconds,0)
  assert.equal(ledger.db.prepare('SELECT total_changes() AS c').get().c,tcAfterOnline,'<45s 无变更心跳不应写 SQLite')
  assert.equal(ledger.dbStamp(),stampAfterOnline,'<45s 无变更心跳不应递增 dbStamp')

  fakeNow+=15_000 // +30s
  const hb3=nodes.recordHeartbeat('win',makeWinPayload())
  assert.equal(hb3.statusChanged,false)
  assert.equal(ledger.db.prepare('SELECT total_changes() AS c').get().c,tcAfterOnline,'+30s 仍不应写 SQLite')
  assert.equal(ledger.dbStamp(),stampAfterOnline)

  // 2c) +46s 无变更常规心跳：触发落库（<120s 离线阈值），经 recordHeartbeatOnlyWrite 抵消计数，dbStamp 仍不变！
  fakeNow+=16_000 // +46s since hb1
  const hb4=nodes.recordHeartbeat('win',makeWinPayload())
  assert.equal(hb4.statusChanged,false,'定时落库但状态未变时 statusChanged 仍为 false')
  const dbRow4=ledger.db.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get('win')
  assert.equal(dbRow4.last_heartbeat_at,new Date(fakeNow).toISOString(),'>=45s 应持久化 last_heartbeat_at 至 SQLite')
  assert.equal(ledger.heartbeatDbWrites,1,'应精确记录 1 次纯心跳写库')
  assert.equal(ledger.dbStamp(),stampAfterOnline,'纯心跳落库绝不可推高业务 dbStamp')
  assert.equal(ledger.list()._fullListStamp,list1._fullListStamp,'ledger.list() 缓存应 100% 命中')
  assert.equal(dispatcher.views(ledger.list())._memoStamp,views1._memoStamp,'viewsMemo 应 100% 命中')
  assert.equal(dispatcher.dashboard(),dash1,'dashboardCache 应 100% 命中')

  // 2d) +60s 产生内存脏心跳，调用 shutdown() 必须刷盘且不推高 dbStamp
  fakeNow+=14_000 // +14s since hb4 (dirty in memory)
  const dirtyTs=new Date(fakeNow).toISOString()
  const hb5=nodes.recordHeartbeat('win',makeWinPayload())
  assert.equal(hb5.statusChanged,false)
  assert.notEqual(ledger.db.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get('win').last_heartbeat_at,dirtyTs)
  const flushed=nodes.shutdown()
  assert.equal(flushed,1,'shutdown() 应刷盘 1 条脏心跳')
  assert.equal(ledger.db.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get('win').last_heartbeat_at,dirtyTs)
  assert.equal(ledger.heartbeatDbWrites,2)
  assert.equal(ledger.dbStamp(),stampAfterOnline,'shutdown 刷盘纯心跳亦不可推高业务 dbStamp')

  // 2e) 业务状态/任务/能力变更：立即写库、statusChanged=true、dbStamp 立即递增！
  fakeNow+=5_000
  const hbChange=nodes.recordHeartbeat('win',makeWinPayload({active_tasks:['task-active-1']}))
  assert.equal(hbChange.statusChanged,true,'active_tasks 变更必须 statusChanged=true')
  const stampAfterChange=ledger.dbStamp()
  assert.notEqual(stampAfterChange,stampAfterOnline,'节点业务变化必须立即递增 dbStamp')

  // 2f) 旁路 db.prepare(...).run() 直写：必须立即递增 dbStamp（防 170 处旁路脏读）
  const taskId=list1[0].id
  ledger.db.prepare('UPDATE tasks SET review_note=? WHERE id=?').run('bypass-write',taskId)
  const stampAfterBypass=ledger.dbStamp()
  assert.notEqual(stampAfterBypass,stampAfterChange,'旁路 db.prepare 直写必须立即失效 dbStamp')
  assert.equal(ledger.list()[0].review_note,'bypass-write')

  // 2g) 外部 SQLite 连接 WAL 写入：PRAGMA data_version 立即捕获并失效缓存！
  const extDb=new DatabaseSync(path.join(root,'data','ledger.sqlite'))
  try {
    extDb.prepare('UPDATE tasks SET review_note=? WHERE id=?').run('external-wal-write',taskId)
  } finally {
    extDb.close()
  }
  const stampAfterExt=ledger.dbStamp()
  assert.notEqual(stampAfterExt,stampAfterBypass,'外部进程 WAL 写入必须经 PRAGMA data_version 立即失效 dbStamp')
  assert.equal(ledger.list()[0].review_note,'external-wal-write')

  // 2h) 直接 UPDATE execution_nodes.last_heartbeat_at 为过期时间：内存覆盖立即失效，返回真实过期态
  const staleTs=new Date(fakeNow-5*60_000).toISOString()
  ledger.db.prepare('UPDATE execution_nodes SET last_heartbeat_at=? WHERE id=?').run(staleTs,'win')
  const staleView=nodes.get('win')
  assert.equal(staleView.heartbeat_fresh,false,'直接写库过期时间戳应立即反映到 nodes.get()')
  assert.equal(staleView.worker_online,false)
})

test('3) sweep.checkCircuitBreaker() 严禁调用 dispatcher.dashboard()，仍能经轻量审计拦截未授权计费',t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())

  let usageRows=[]
  const source={
    snapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    publicSnapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    usage:()=>usageRows,
    live:[],
    probes:{},
    lastFingerprint:'fp-1'
  }
  const cfg={token:'fixture-token'}
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{root,source,dshHealth:()=>true})
  let dashboardCalls=0
  const origDashboard=dispatcher.dashboard.bind(dispatcher)
  dispatcher.dashboard=(...args)=>{
    dashboardCalls++
    return origDashboard(...args)
  }

  const task=ledger.tx(()=>ledger.create({title:'巡检自动单',description:'验证不重建 dashboard',assignee:'whale'}))
  const runTs='2026-12-08T04:00:00.000Z'
  ledger.db.prepare(`INSERT INTO task_runs(
    id,task_id,idempotency_key,state,provider,model,account,gateway_key_id,request_count,outcome,tokens,attribution_mode,reserved_at,updated_at
  ) VALUES('run-auto-1',?,'sweep-auto:s1:1','settled','workbuddy','deepseek-v4.1-flash','acct-1','key-auto-1',1,'complete',1000,'exact',?,?)`)
    .run(task.id,runTs,runTs)

  const clock=new Date('2026-12-08T04:05:00.000Z')
  const sweep=new Sweep(ledger,dispatcher,cfg,{clock:()=>clock,projectScanner:()=>[]})
  sweep.poll()
  // 模拟每 5 秒轮询触发多次 poll() -> checkCircuitBreaker()
  for(let i=0;i<5;i++) {
    assert.equal(sweep.poll(),null)
    const st=sweep.checkCircuitBreaker()
    assert.equal(st.tripped,false)
  }
  assert.equal(dashboardCalls,0,'sweep.poll() 与 checkCircuitBreaker() 绝不可调用 dispatcher.dashboard()')

  // 注入一条越权计费 usage 记录 -> 不调用 dashboard() 也能准确熔断！
  usageRows=[{
    callerKeyId:'key-auto-1',
    requestId:'req-unauth-1',
    provider:'codex-pool',
    model:'gpt-6.2-sol',
    account:'acct-other',
    status:200,
    input:500,
    output:200,
    usd:0.05,
    rejected:false
  }]
  const tripped=sweep.checkCircuitBreaker()
  assert.equal(tripped.tripped,true,'检测到未授权计费时应准确触发熔断')
  assert.match(tripped.reason,/未授权计费/)
  assert.equal(dashboardCalls,0,'即便触发未授权计费熔断也不应调用 dispatcher.dashboard()')
})

test('4) HealthMonitor 后台异步探活：缓存命中 p99 < 2ms、刷新期间不阻塞、?fresh=1 立即重探、stop() 清理定时器',async t=>{
  let probeCount=0
  let cloudbaseUp=true
  let probeDelayMs=45
  const monitor=createHealthMonitor({
    port:42861,
    tailIP:'',
    intervalMs:80,
    probeFn:async()=>{
      probeCount++
      await sleep(probeDelayMs)
      return {
        hub:true,whale:false,magpie:true,codex:true,dot:true,agy:true,
        tailscale:false,cloudbase:cloudbaseUp,infinite_canvas:false
      }
    }
  })
  t.after(()=>monitor.stop())

  monitor.start()
  // 等待首次启动预热完成
  const first=await monitor.snapshot(['codex'])
  assert.equal(first.components.cloudbase,true)
  assert.equal(first.agents.codex,'忙')
  assert.equal(first.agents.whale,'空闲')
  assert.equal(monitor.isWarm(),true)
  const countAfterWarmup=probeCount

  // 触发后台慢刷新（45ms），同时连续 50 次读取 snapshot -> 绝不等待 45ms，p99 < 2ms！
  const bgRefresh=monitor.refresh()
  const timings=[]
  for(let i=0;i<50;i++) {
    const t0=performance.now()
    const snap=await monitor.snapshot(['whale'])
    const dt=performance.now()-t0
    timings.push(dt)
    assert.equal(snap.components.cloudbase,true)
    assert.equal(snap.agents.whale,'忙')
  }
  timings.sort((a,b)=>a-b)
  const p99=timings[Math.floor(timings.length*0.99)]
  assert.ok(p99<2,`HealthMonitor 缓存命中 p99 应 < 2ms，实测 ${p99.toFixed(3)}ms`)
  await bgRefresh

  // fresh=true 立即重探并拿到最新状态
  cloudbaseUp=false
  probeDelayMs=10
  const freshSnap=await monitor.snapshot([],{fresh:true})
  assert.equal(freshSnap.components.cloudbase,false)
  assert.ok(probeCount>countAfterWarmup)

  // stop() 后停止后台定时器
  monitor.stop()
  const countAtStop=probeCount
  await sleep(180)
  assert.equal(probeCount,countAtStop,'stop() 后不应再触发后台定时探活')
})

test('5) viewsMemo 空载无时钟抖动、拆单父任务(执行中且run_id=NULL)零破坏、_computeViewsBatch 零 N+1 及异步 manifest 契约',async t=>{
  const root=makeTempHub(t)
  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())
  const source={
    snapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    publicSnapshot:()=>({providers:[],rows:[],collected_at:new Date().toISOString()}),
    usage:()=>[],
    live:[],
    probes:{},
    lastFingerprint:'fp-stable'
  }
  const cfg={token:'fixture-token'}
  let asyncManifestCalls=0
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source,
    dshHealth:()=>true,
    buildTaskArtifactManifestAsync:async(task)=>{
      asyncManifestCalls++
      await sleep(2)
      return {
        task_id:task.id,
        summary:{total_files:0,changed_files:0,added_count:0,modified_count:0,updated_count:0,deleted_count:0,tracked_count:0,image_count:0,video_count:0,package_count:0,default_expanded:true},
        packages:[],
        entries:[],
        _via:'async'
      }
    }
  })

  // 5a) 创建合法拆单父任务（模拟 14bc8e4f：status='执行中' AND run_id=NULL）
  const parent=ledger.tx(()=>ledger.create({title:'拆单父任务 14bc8e4f 样例',description:'父任务跟踪子任务'}))
  ledger.tx(()=>ledger.split(parent.id,[
    {title:'子任务 A',description:'实现 A',assignee:'whale'},
    {title:'子任务 B',description:'实现 B',assignee:'whale'}
  ],'admin'))
  const parentRow=ledger.task(parent.id)
  assert.equal(parentRow.status,'执行中')
  assert.equal(parentRow.run_id,null)

  // 空载（仅有拆单父任务和静态已分派子任务）：viewsMemo 不含 1s/15s 时间桶，跨 60 秒命中同一缓存！
  const realDateNow=Date.now
  let clockOffset=0
  Date.now=()=>realDateNow()+clockOffset
  try {
    const v1=dispatcher.views(ledger.list())
    assert.ok(v1._memoStamp.endsWith('|static'),`空载 memoStamp 应为静态桶，实测: ${v1._memoStamp}`)
    const parentView1=v1.find(x=>x.id===parent.id)
    assert.equal(parentView1.status,'执行中')
    assert.equal(parentView1.waiting_on,'待父任务','拆单父任务 waiting_on 不应被破坏')

    clockOffset=60_000 // 前进 60 秒
    const v2=dispatcher.views(ledger.list())
    assert.equal(v2._memoStamp,v1._memoStamp,'空载前进 60 秒不应因 timeBucket 抖动失效缓存')

    // 当真正存在活跃运行（status='执行中' && run_id!=NULL）时，应启用 1s 动态桶
    const childA=ledger.children(parent.id)[0]
    ledger.tx(()=>{
      ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,reserved_at,launched_at,updated_at)
        VALUES('run-live-1',?,'k-live','launched','workbuddy','deepseek-v4.1-flash',?,?,?)`)
        .run(childA.id,new Date(Date.now()).toISOString(),new Date(Date.now()).toISOString(),new Date(Date.now()).toISOString())
      ledger.begin(childA.id,'run-live-1')
    })
    const vLive1=dispatcher.views(ledger.list())
    assert.ok(!vLive1._memoStamp.endsWith('|static'),'存在活跃 run_id 时应启用动态秒级时间桶')
    clockOffset+=2_000
    const vLive2=dispatcher.views(ledger.list())
    assert.notEqual(vLive2._memoStamp,vLive1._memoStamp,'活跃 run_id 前进 2 秒后应更新动态时间桶')

    // 结算子任务并验证父任务状态正常联动
    ledger.tx(()=>{
      ledger.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',updated_at=? WHERE id='run-live-1'").run(new Date(Date.now()).toISOString())
      ledger.finish(childA.id,'run-live-1',{tokens:100,amount:0,artifacts:['REPLY.md']})
    })
  } finally {
    Date.now=realDateNow
  }

  // 5b) N+1 回归验证：5 条任务 vs 35 条任务（含中断、拒绝派单、暂停、失败分类），SQL 次数应为常数 O(1) 且与 view() 逐条等价！
  const measureBatchSqlCount=()=>{
    dispatcher.viewsMemo={stamp:'',items:[]}
    dispatcher.settledViewCache.clear()
    const allTasks=ledger.list()
    let sqlCount=0
    const origPrepare=ledger.db.prepare.bind(ledger.db)
    ledger.db.prepare=(sql)=>{
      sqlCount++
      return origPrepare(sql)
    }
    let batch
    try {
      batch=dispatcher.views(allTasks)
    } finally {
      ledger.db.prepare=origPrepare
    }
    return {sqlCount,batch,allTasks}
  }

  // 先测当前少量任务（3 条）
  const small=measureBatchSqlCount()

  // 追加 30 条不同类型的活跃任务（中断 + failure、拒绝派单、暂停、待拆解）
  ledger.tx(()=>{
    for(let i=0;i<30;i++) {
      const created=ledger.create({title:`批量测试任务 ${i}`,description:'验证无 N+1',assignee:i%5===0 ? undefined : 'whale'})
      if(i%5===1) {
        ledger.event(created.id,'whale','执行中断','模拟超时中断')
        ledger.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)')
          .run(created.id,`r-${i}`,'timeout','timeout',new Date().toISOString())
      } else if(i%5===2) {
        ledger.event(created.id,'hub','拒绝派单','WINDOW_PROTECTION')
      } else if(i%5===3) {
        ledger.db.prepare('UPDATE tasks SET paused_at=? WHERE id=?').run(new Date().toISOString(),created.id)
      }
    }
  })
  const large=measureBatchSqlCount()
  assert.ok(large.sqlCount<=12,`33 条活跃任务 _computeViewsBatch 应保持 O(1) 常数查询（<=12 次），实测 ${large.sqlCount} 次`)
  assert.ok(large.sqlCount-small.sqlCount<=2,`任务数增加 10 倍后 SQL 次数不应线性增长（small=${small.sqlCount}, large=${large.sqlCount}）`)

  // 校验 batch views 与单条 view() 100% 等价
  const singleViews=large.allTasks.map(task=>dispatcher.view(task))
  for(let i=0;i<large.allTasks.length;i++) {
    assert.equal(large.batch[i].waiting_on,singleViews[i].waiting_on,`task ${i} waiting_on 一致`)
    assert.equal(large.batch[i].blocker_detail,singleViews[i].blocker_detail,`task ${i} blocker_detail 一致`)
    assert.deepEqual(large.batch[i].interrupted,singleViews[i].interrupted,`task ${i} interrupted 一致`)
    assert.deepEqual(large.batch[i].checks,singleViews[i].checks,`task ${i} checks 一致`)
  }

  // 5c) manifestDetail 同步兼容 + manifestDetailAsync 优先调异步并共享终态 manifestCache
  const doneTask=ledger.tx(()=>ledger.create({title:'终态清单测试',description:'验证 manifest 缓存',assignee:'whale'}))
  ledger.tx(()=>{
    ledger.db.prepare("UPDATE tasks SET status='已通过' WHERE id=?").run(doneTask.id)
  })
  const asyncM1=await dispatcher.manifestDetailAsync(doneTask.id)
  assert.equal(asyncM1._via,'async')
  assert.equal(asyncManifestCalls,1)
  const asyncM2=await dispatcher.manifestDetailAsync(doneTask.id)
  assert.equal(asyncM2,asyncM1,'终态任务二次 manifestDetailAsync 应命中缓存')
  assert.equal(asyncManifestCalls,1)
  const syncM=dispatcher.manifestDetail(doneTask.id)
  assert.equal(syncM,asyncM1,'同步 manifestDetail 应共享同一终态 manifestCache')

  // 无异步 builder 时，manifestDetailAsync 无感回退至 buildTaskArtifactManifest
  const fallbackDisp=new Dispatcher(ledger,cfg,()=>{},{root,source,dshHealth:()=>true})
  const fallbackM=await fallbackDisp.manifestDetailAsync(doneTask.id)
  assert.equal(fallbackM.task_id,doneTask.id)
  assert.equal(typeof fallbackM.summary?.total_files,'number')
})

test('6) 端到端 HTTP + WebSocket：无变更 Win 心跳不广播 node_status，状态变更立即广播；GET /health 走后台缓存且支持 ?fresh=1',{timeout:20000},async t=>{
  const root=makeTempHub(t)
  const sock=net.createServer()
  sock.listen(0,'127.0.0.1')
  await once(sock,'listening')
  const {port}=sock.address()
  await new Promise(resolve=>sock.close(resolve))

  const token=randomBytes(24).toString('hex')
  const ro=randomBytes(24).toString('hex')
  const cfg={token,port,tailscaleIp:'',phase2:{sweepEnabled:false,agyEnabled:false}}
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify(cfg),{mode:0o600})
  fs.writeFileSync(path.join(root,'data','dashboard-auth.json'),JSON.stringify({token:ro}),{mode:0o600})

  const hub=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{
    env:{...process.env,HUB_HOME:root},
    stdio:'ignore'
  })
  t.after(async()=>{
    if(hub.exitCode===null) {
      hub.kill('SIGTERM')
      await Promise.race([once(hub,'exit'),sleep(3000)])
      if(hub.exitCode===null) hub.kill('SIGKILL')
    }
  })

  const base=`http://127.0.0.1:${port}`
  const auth={Authorization:`Bearer ${token}`}
  let ready=false
  for(let i=0;i<100 && !ready;i++) {
    ready=await fetch(`${base}/health`,{headers:auth}).then(r=>r.ok,()=>false)
    if(!ready) await sleep(50)
  }
  assert.ok(ready,'Hub 应在超时前就绪')

  // 连接 WebSocket 监听 node_status 事件
  const wsEvents=[]
  const ws=new WebSocket(`ws://127.0.0.1:${port}/events`,{headers:auth})
  t.after(()=>{try {ws.close()} catch {}})
  await new Promise((resolve,reject)=>{
    ws.addEventListener('open',resolve,{once:true})
    ws.addEventListener('error',reject,{once:true})
  })
  ws.addEventListener('message',ev=>{
    try {
      const msg=JSON.parse(String(ev.data))
      if(msg.event==='node_status') wsEvents.push(msg)
    } catch {}
  })

  const postHb=async(payload)=>{
    const res=await fetch(`${base}/api/nodes/win/heartbeat`,{
      method:'POST',
      headers:{...auth,'Content-Type':'application/json'},
      body:JSON.stringify(payload)
    })
    assert.equal(res.status,200)
    return await res.json()
  }

  // 首次心跳：offline -> online -> 广播 1 次 node_status
  const r1=await postHb(makeWinPayload())
  assert.equal(r1.node.statusChanged,true)
  await sleep(80)
  assert.equal(wsEvents.length,1,'首次上线应广播 1 次 node_status')

  // 连续 2 次无变更心跳 -> 不应再广播 node_status
  const r2=await postHb(makeWinPayload())
  const r3=await postHb(makeWinPayload())
  assert.equal(r2.node.statusChanged,false)
  assert.equal(r3.node.statusChanged,false)
  await sleep(120)
  assert.equal(wsEvents.length,1,'无变更心跳绝不可广播 node_status')

  // 状态变化（magpie_ok: false）-> 立即广播第 2 次 node_status
  const r4=await postHb(makeWinPayload({magpie_ok:false}))
  assert.equal(r4.node.statusChanged,true)
  assert.equal(r4.node.status,'degraded')
  await sleep(80)
  assert.equal(wsEvents.length,2,'节点状态变为 degraded 应立即广播 node_status')
  assert.equal(wsEvents[1].status,'degraded')

  // /health 命中后台内存缓存且 /health?fresh=1 正常工作
  const hCached=await fetch(`${base}/health`,{headers:auth})
  assert.equal(hCached.status,200)
  const hFresh=await fetch(`${base}/health?fresh=1`,{headers:auth})
  assert.equal(hFresh.status,200)
  const hJson=await hFresh.json()
  assert.equal(hJson.components.hub,true)

  // 发送 1 条节流脏心跳（与 r4 状态一致），SIGTERM 平稳停机时必须自动刷盘至 SQLite！
  await sleep(30)
  const r5=await postHb(makeWinPayload({magpie_ok:false}))
  assert.equal(r5.node.statusChanged,false)
  const dirtyHbTs=r5.node.last_heartbeat_at
  assert.notEqual(dirtyHbTs,r4.node.last_heartbeat_at)
  hub.kill('SIGTERM')
  await Promise.race([once(hub,'exit'),sleep(5000)])
  assert.equal(hub.exitCode,0,'Hub SIGTERM 应平稳退出')
  const checkDb=new DatabaseSync(path.join(root,'data','ledger.sqlite'))
  try {
    const savedRow=checkDb.prepare('SELECT last_heartbeat_at FROM execution_nodes WHERE id=?').get('win')
    assert.equal(savedRow.last_heartbeat_at,dirtyHbTs,'shutdown() 必须将内存节流脏心跳刷盘至 SQLite')
  } finally {
    checkDb.close()
  }
})
