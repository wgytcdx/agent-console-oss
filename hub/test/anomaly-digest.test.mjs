import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {randomBytes, randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {formatHealthSnapshot} from '../src/health.mjs'
import {
  DEFAULT_BACKLOG_AGING_THRESHOLDS,
  DEFAULT_STALL_TIER_MULTIPLIERS,
  AnomalyDigestEngine,
  buildBacklogAgingReport,
  computeStallTier,
  createAnomalyDigestEngine
} from '../src/anomaly-digest.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')

function makeTempHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-anomaly-digest-'))
  for (const sub of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(dir, sub), {recursive: true})
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

async function freePort() {
  const srv = net.createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const {port} = srv.address()
  await new Promise(r => srv.close(r))
  return port
}

function makeFakeSource() {
  return {
    snapshot: () => ({providers: [], rows: [], collected_at: new Date().toISOString()}),
    publicSnapshot: () => ({providers: [], rows: [], collected_at: new Date().toISOString()}),
    usage: () => [],
    live: [],
    probes: {},
    lastFingerprint: 'fp-anomaly-digest-test'
  }
}

function makeAllOkComponents() {
  return {
    hub: true,
    whale: true,
    magpie: true,
    codex: true,
    dot: true,
    agy: true,
    tailscale: true,
    cloudbase: true,
    infinite_canvas: true
  }
}

function writeConfig0600(filePath, obj) {
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function startHubServer(t, {root, port, token}) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: hubDir,
    env: {...process.env, HUB_HOME: root, AGENT_CONSOLE_MAGPIE_ENABLED: '0'},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([once(child, 'exit'), sleep(4000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
  t.after(stop)
  const base = `http://127.0.0.1:${port}`
  const auth = {Authorization: `Bearer ${token}`}
  let ready = false
  for (let i = 0; i < 80; i++) {
    ready = await fetch(`${base}/health`, {headers: auth}).then(r => r.ok, () => false)
    if (ready) break
    await sleep(100)
  }
  assert.equal(ready, true, `Hub server failed to start:\n${stderr}`)
  return {child, base, stop}
}

test('1) 首次报 new + 重复不报（去重抑制）+ 可行动字段完整 + 零副作用与零 dbStamp 失效', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const baseNow = Date.parse('2026-12-10T06:00:00.000Z')
  let fakeNow = baseNow
  const dispatcher = new Dispatcher(ledger, {token: 'tok-digest-1'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  // 1a) 造一条停滞 20 分钟的孤儿执行中任务（超 10m 阈值 -> 2x 档）
  const stuckRun = ledger.tx(() => ledger.create({
    title: '孤儿执行中任务',
    description: '模拟无进程卡死',
    assignee: 'codex'
  }))
  const runTs = new Date(baseNow - 20 * 60 * 1000).toISOString()
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(runTs, runTs, stuckRun.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(runTs, stuckRun.id)

  // 1b) 造一条停滞 7 小时的已分派任务（超 6h 阈值 -> 1x 档）
  const stuckAssigned = ledger.tx(() => ledger.create({
    title: '停滞已分派任务',
    description: '超 6h 未启动',
    assignee: 'gemini'
  }))
  const assignedTs = new Date(baseNow - 7 * 3600 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?')
    .run(assignedTs, assignedTs, stuckAssigned.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(assignedTs, stuckAssigned.id)

  // 1c) 造一条 30 小时前的待验收积压任务（24h_to_72h 档）
  const agedReview = ledger.tx(() => ledger.create({
    title: '超期未验收任务',
    description: '已停在待验收 30 小时',
    assignee: 'whale'
  }))
  const reviewTs = new Date(baseNow - 30 * 3600 * 1000).toISOString()
  ledger.db.prepare("UPDATE tasks SET status='待验收',created_at=?,updated_at=? WHERE id=?")
    .run(reviewTs, reviewTs, agedReview.id)

  // 1d) 健康降级：infinite_canvas 离线
  const canvasSince = new Date(baseNow - 15 * 60 * 1000).toISOString()
  const healthSnap = formatHealthSnapshot(
    {...makeAllOkComponents(), infinite_canvas: false},
    [],
    {canvasPort: 3000, componentSince: {infinite_canvas: canvasSince}}
  )

  const beforeTasks = ledger.list().map(x => [x.id, x.status, x.status_version])
  const beforeStamp = ledger.dbStamp()
  const views = dispatcher.views(ledger.list())

  // peek() 只读预览：连续调用两次均不消费状态
  const p1 = engine.peek({taskViews: views, healthSnapshot: healthSnap})
  const p2 = engine.peek({taskViews: views, healthSnapshot: healthSnap})
  assert.equal(p1.mode, 'preview')
  assert.equal(p1.has_changes, true)
  assert.equal(p1.counts.new, 4)
  assert.equal(p2.counts.new, 4)
  assert.equal(engine.listPersistedState().length, 0, 'peek 绝不能修改持久化状态')

  // 首次 commit() -> 全部 4 项作为 new 报出
  const c1 = engine.commit({taskViews: views, healthSnapshot: healthSnap})
  assert.equal(c1.mode, 'commit')
  assert.equal(c1.non_destructive, true)
  assert.equal(c1.has_changes, true)
  assert.equal(c1.counts.new, 4)
  assert.equal(c1.counts.worsened, 0)
  assert.equal(c1.counts.recovered, 0)
  assert.equal(c1.counts.active, 4)
  assert.equal(c1.counts.suppressed, 0)
  assert.equal(ledger.dbStamp(), beforeStamp, '异常摘要持久化必须走 recordHeartbeatOnlyWrite，绝不破坏任务列表缓存 dbStamp')

  // 校验每条异常的可行动字段：什么异常、since 何时、严重度、建议动作
  const byKey = new Map(c1.changes.new.map(item => [item.key, item]))
  assert.ok(byKey.has(`task_stalled:${stuckRun.id}`))
  assert.ok(byKey.has(`task_stalled:${stuckAssigned.id}`))
  assert.ok(byKey.has('health_component:infinite_canvas'))
  assert.ok(byKey.has('backlog_aging:待验收'))
  for (const item of c1.changes.new) {
    assert.ok(item.title && item.title.length > 0)
    assert.ok(item.what && item.what.length > 0, `缺少 what: ${item.key}`)
    assert.ok(item.since && Number.isFinite(Date.parse(item.since)), `缺少合法 since: ${item.key}`)
    assert.ok(['info', 'warning', 'critical'].includes(item.severity), `严重度非法: ${item.severity}`)
    assert.ok(item.suggested_action && item.suggested_action.length > 0, `缺少建议动作: ${item.key}`)
  }
  assert.equal(byKey.get(`task_stalled:${stuckRun.id}`).since, runTs)
  assert.equal(byKey.get('health_component:infinite_canvas').since, canvasSince)
  assert.equal(byKey.get('backlog_aging:待验收').since, reviewTs)

  // 重复 commit()（同一时间点与推进 20 分钟但未跨档）-> 不重复报！
  const c2 = engine.commit({taskViews: views, healthSnapshot: healthSnap})
  assert.equal(c2.has_changes, false)
  assert.equal(c2.counts.new, 0)
  assert.equal(c2.counts.worsened, 0)
  assert.equal(c2.counts.recovered, 0)
  assert.equal(c2.counts.active, 4)
  assert.equal(c2.counts.suppressed, 4)

  // 推进 5 分钟（stuckRun 25m 仍在 2x 档 [20m,40m)，stuckAssigned 7h5m 仍在 1x 档 [6h,12h)）-> 仍不重复报
  fakeNow += 5 * 60 * 1000
  const viewsLater = dispatcher.views(ledger.list())
  const c3 = engine.commit({taskViews: viewsLater, healthSnapshot: healthSnap})
  assert.equal(c3.has_changes, false)
  assert.equal(c3.counts.new, 0)
  assert.equal(c3.counts.worsened, 0)
  assert.equal(c3.counts.recovered, 0)
  assert.equal(c3.counts.suppressed, 4)

  // 零破坏保证：绝不改任务状态、不删单、不递增 status_version
  const afterTasks = ledger.list().map(x => [x.id, x.status, x.status_version])
  assert.deepEqual(afterTasks, beforeTasks)
})

test('2) 恶化再报：停滞跨阈值档（1x -> 2x -> 4x）与严重度上升（warning -> critical / info -> critical）', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 校验 computeStallTier 分档准确性
  assert.equal(computeStallTier(600, 600).tier, 1)
  assert.equal(computeStallTier(1199, 600).tier, 1)
  assert.equal(computeStallTier(1200, 600).tier, 2)
  assert.equal(computeStallTier(2400, 600).tier, 3)
  assert.equal(computeStallTier(4800, 600).tier, 4)
  assert.deepEqual([...DEFAULT_STALL_TIER_MULTIPLIERS], [1, 2, 4, 8])

  const t0 = Date.parse('2026-12-10T00:00:00.000Z')
  let fakeNow = t0 + 6.5 * 3600 * 1000 // 已停滞 6.5h（超过 6h 阈值，1x 档）
  const dispatcher = new Dispatcher(ledger, {token: 'tok-digest-2'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  // 2a) 已分派任务：用于验证 1x -> 2x -> 4x 跨档再报
  const assignedTask = ledger.tx(() => ledger.create({
    title: '逐步恶化的已分派任务',
    description: '测试跨阈值档恶化再报',
    assignee: 'codex'
  }))
  const t0Iso = new Date(t0).toISOString()
  ledger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?').run(t0Iso, t0Iso, assignedTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(t0Iso, assignedTask.id)

  // 2b) 父任务：先因等待停滞子任务报 warning，后续全部子任务通过但父任务未收敛 -> 升级 critical
  const parentTask = ledger.tx(() => ledger.create({
    title: '拆单父任务',
    description: '测试严重度升级 warning -> critical',
    assignee: 'whale'
  }))
  const childTask = ledger.tx(() => ledger.create({
    title: '停滞子任务',
    description: '暂时停滞',
    assignee: 'whale'
  }, 'admin', parentTask.id))
  const parentTs = new Date(fakeNow - 40 * 60 * 1000).toISOString() // 40m 前（超 30m 阈值）
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(parentTs, parentTs, parentTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(parentTs, parentTask.id)
  ledger.db.prepare("UPDATE tasks SET status='已分派',created_at=?,updated_at=? WHERE id=?")
    .run(parentTs, parentTs, childTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(parentTs, childTask.id)

  // 首次报（assignedTask tier=1 warning; parentTask tier=1 warning）
  const r1 = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(r1.has_changes, true)
  const a1 = r1.changes.new.find(x => x.key === `task_stalled:${assignedTask.id}`)
  const p1 = r1.changes.new.find(x => x.key === `task_stalled:${parentTask.id}`)
  assert.equal(a1.tier, 1)
  assert.equal(a1.severity, 'warning')
  assert.equal(p1.severity, 'warning')

  // 推进到 10h（仍在 1x 档 < 12h）-> assignedTask 不应再报
  fakeNow = t0 + 10 * 3600 * 1000
  const rMid = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(rMid.changes.worsened.some(x => x.key === `task_stalled:${assignedTask.id}`), false)

  // 推进到 12.5h（跨过 2× 阈值 12h）-> assignedTask 触发恶化再报（tier_crossed: 1 -> 2）
  fakeNow = t0 + 12.5 * 3600 * 1000
  const rTier2 = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  const aTier2 = rTier2.changes.worsened.find(x => x.key === `task_stalled:${assignedTask.id}`)
  assert.ok(aTier2, '跨过 2x 阈值档必须触发恶化再报')
  assert.equal(aTier2.tier, 2)
  assert.equal(aTier2.previous.tier, 1)
  assert.ok(aTier2.change_reasons.includes('tier_crossed'))
  assert.equal(aTier2.report_count, 2)

  // 在 18h（仍在 2x 档 [12h, 24h)）再次检查 -> 静默抑制
  fakeNow = t0 + 18 * 3600 * 1000
  const rTier2Dup = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(rTier2Dup.changes.worsened.some(x => x.key === `task_stalled:${assignedTask.id}`), false)

  // 推进到 25h（跨过 4× 阈值 24h）-> 再次恶化再报（tier 2 -> 3）
  fakeNow = t0 + 25 * 3600 * 1000
  const rTier3 = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  const aTier3 = rTier3.changes.worsened.find(x => x.key === `task_stalled:${assignedTask.id}`)
  assert.ok(aTier3, '跨过 4x 阈值档必须触发恶化再报')
  assert.equal(aTier3.tier, 3)
  assert.equal(aTier3.previous.tier, 2)

  // 让 childTask 变为「已通过」，但 parentTask 仍停在「执行中」未收敛 -> parentTask 严重度由 warning 升为 critical！
  ledger.db.prepare("UPDATE tasks SET status='已通过' WHERE id=?").run(childTask.id)
  const rSevUp = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  const pSevUp = rSevUp.changes.worsened.find(x => x.key === `task_stalled:${parentTask.id}`)
  assert.ok(pSevUp, '父任务严重度由 warning 升至 critical 必须触发恶化再报')
  assert.equal(pSevUp.severity, 'critical')
  assert.equal(pSevUp.previous.severity, 'warning')
  assert.ok(pSevUp.change_reasons.includes('severity_increased'))

  // 2c) 健康降级严重度上升：组件先以 info 降级首次报出，重复不报，随后升级为 critical 触发恶化再报
  const degInfo = {
    degradations: [{
      component: 'bridge_svc',
      ok: false,
      optional: true,
      status: 'degraded',
      severity: 'info',
      reason_code: 'connection_refused',
      reason: '辅助桥接服务离线',
      action: '如需使用请启动桥接服务'
    }]
  }
  const hNew = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: degInfo})
  assert.equal(hNew.changes.new.some(x => x.key === 'health_component:bridge_svc' && x.severity === 'info'), true)
  const hDup = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: degInfo})
  assert.equal(hDup.changes.worsened.some(x => x.key === 'health_component:bridge_svc'), false)
  const degCrit = {
    degradations: [{
      ...degInfo.degradations[0],
      optional: false,
      status: 'unavailable',
      severity: 'critical',
      reason: '桥接服务升级为必选核心不可用'
    }]
  }
  const hWorsened = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: degCrit})
  const bW = hWorsened.changes.worsened.find(x => x.key === 'health_component:bridge_svc')
  assert.ok(bW, '健康降级严重度由 info 升至 critical 必须触发恶化再报')
  assert.equal(bW.previous.severity, 'info')
  assert.equal(bW.severity, 'critical')
  assert.ok(bW.change_reasons.includes('severity_increased'))
})

test('3) 恢复报一次并清状态：任务心跳续命、组件恢复上线、积压清零均只报一次 recovered，后续再异常重新报 new', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const baseNow = Date.parse('2026-12-10T08:00:00.000Z')
  let fakeNow = baseNow
  const dispatcher = new Dispatcher(ledger, {token: 'tok-digest-3'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  // 创建停滞执行中任务（2 小时无心跳）
  const task = ledger.tx(() => ledger.create({
    title: '可恢复的长任务',
    description: '稍后通过心跳恢复',
    assignee: 'codex'
  }))
  const runId = randomUUID()
  const twoHoursAgo = new Date(baseNow - 2 * 3600 * 1000).toISOString()
  ledger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(runId, task.id, 'idem-rec-1', 'launched', 'auto', 'gpt-6.2-sol', 'mac', 'codex', twoHoursAgo, twoHoursAgo, twoHoursAgo)
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runId, twoHoursAgo, twoHoursAgo, task.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(twoHoursAgo, task.id)

  // 创建超期 48h 待验收积压
  const reviewTask = ledger.tx(() => ledger.create({
    title: '48h 待验收任务',
    description: '稍后验收通过',
    assignee: 'whale'
  }))
  const twoDaysAgo = new Date(baseNow - 48 * 3600 * 1000).toISOString()
  ledger.db.prepare("UPDATE tasks SET status='待验收',created_at=?,updated_at=? WHERE id=?")
    .run(twoDaysAgo, twoDaysAgo, reviewTask.id)

  const snapDown = formatHealthSnapshot({...makeAllOkComponents(), infinite_canvas: false})
  const first = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: snapDown})
  assert.equal(first.counts.new, 3)
  assert.equal(engine.listPersistedState().length, 3)

  // 3 项全部恢复：心跳续命 + 待验收转已通过 + infinite_canvas 上线
  fakeNow += 5 * 60 * 1000
  dispatcher.recordTaskHeartbeat(task.id, {ts: new Date(fakeNow).toISOString(), source: 'heartbeat'})
  ledger.db.prepare("UPDATE tasks SET status='已通过',updated_at=? WHERE id=?")
    .run(new Date(fakeNow).toISOString(), reviewTask.id)
  const snapUp = formatHealthSnapshot(makeAllOkComponents())

  const rec = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: snapUp})
  assert.equal(rec.has_changes, true)
  assert.equal(rec.counts.recovered, 3)
  assert.equal(rec.counts.active, 0)
  assert.equal(engine.listPersistedState().length, 0, '恢复后必须清除持久化状态')
  for (const item of rec.changes.recovered) {
    assert.equal(item.change, 'recovered')
    assert.ok(item.recovered_at)
    assert.ok(item.since)
    assert.ok(item.suggested_action)
    assert.equal(item.current_severity, 'none')
  }

  // 紧接着再次 commit -> 绝不重复报恢复！
  const afterRec = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: snapUp})
  assert.equal(afterRec.has_changes, false)
  assert.equal(afterRec.counts.recovered, 0)
  assert.equal(afterRec.counts.active, 0)

  // 后续 infinite_canvas 再次离线 -> 因为已清状态，必须重新按 new 报出！
  fakeNow += 10 * 60 * 1000
  const downAgainSince = new Date(fakeNow).toISOString()
  const snapDownAgain = formatHealthSnapshot(
    {...makeAllOkComponents(), infinite_canvas: false},
    [],
    {componentSince: {infinite_canvas: downAgainSince}}
  )
  const reNew = engine.commit({taskViews: dispatcher.views(ledger.list()), healthSnapshot: snapDownAgain})
  assert.equal(reNew.has_changes, true)
  assert.equal(reNew.counts.new, 1)
  assert.equal(reNew.changes.new[0].key, 'health_component:infinite_canvas')
  assert.equal(reNew.changes.new[0].since, downAgainSince)
})

test('4) 「待验收 / 已打回」积压老化分桶、最老条目排序、新鲜任务不误报与部分清理水位回落', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const nowMs = Date.parse('2026-12-10T10:00:00.000Z')
  let fakeNow = nowMs
  const engine = createAnomalyDigestEngine(ledger, {clock: () => fakeNow})

  const makeBacklogTask = (status, title, ageHours) => {
    const item = ledger.tx(() => ledger.create({title, description: title, assignee: 'whale'}))
    const ts = new Date(nowMs - ageHours * 3600 * 1000).toISOString()
    ledger.db.prepare('UPDATE tasks SET status=?,created_at=?,updated_at=? WHERE id=?').run(status, ts, ts, item.id)
    return {...item, status, created_at: ts, updated_at: ts}
  }

  // 仅存在 <24h 新鲜任务时 -> 分桶统计真实，但不产生异常告警
  const freshReview = makeBacklogTask('待验收', '刚交单的待验收', 3)
  const freshRejected = makeBacklogTask('已打回', '刚打回的任务', 5)
  const dFresh = engine.commit({taskViews: ledger.list(), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(dFresh.has_changes, false)
  assert.equal(dFresh.backlog_aging.total, 2)
  assert.equal(dFresh.backlog_aging.aged_total, 0)
  assert.equal(dFresh.backlog_aging.buckets.lt_24h, 2)
  assert.equal(dFresh.backlog_aging.oldest[0].id, freshRejected.id)

  // 注入各分桶样本（待验收 6 条 + 已打回 3 条，涵盖 <24h / 24h-72h / 72h-7d / >=7d）
  const r10d = makeBacklogTask('待验收', '最老待验收-10天', 240)
  const r8d = makeBacklogTask('待验收', '次老待验收-8天', 192)
  const r5d = makeBacklogTask('待验收', '中期待验收-5天', 120)
  const r2d = makeBacklogTask('待验收', '轻度待验收-2天', 48)
  const r30h = makeBacklogTask('待验收', '轻度待验收-30h', 30)
  const j9d = makeBacklogTask('已打回', '最老已打回-9天', 216)
  const j4d = makeBacklogTask('已打回', '中期已打回-4天', 96)

  const report = buildBacklogAgingReport(ledger.list(), {nowMs})
  assert.equal(report.total, 9)
  assert.equal(report.aged_total, 7)
  assert.deepEqual(report.buckets, {
    lt_24h: 2,
    '24h_to_72h': 2,
    '72h_to_7d': 2,
    gte_7d: 3
  })
  assert.deepEqual(report.by_status['待验收'].buckets, {
    lt_24h: 1,
    '24h_to_72h': 2,
    '72h_to_7d': 1,
    gte_7d: 2
  })
  assert.deepEqual(report.by_status['已打回'].buckets, {
    lt_24h: 1,
    '24h_to_72h': 0,
    '72h_to_7d': 1,
    gte_7d: 1
  })
  // 最老前 5 条按年龄降序排列
  assert.equal(report.oldest.length, DEFAULT_BACKLOG_AGING_THRESHOLDS.oldestLimit)
  assert.deepEqual(
    report.oldest.map(x => x.id),
    [r10d.id, j9d.id, r8d.id, r5d.id, j4d.id]
  )
  assert.deepEqual(
    report.by_status['待验收'].oldest.map(x => x.id),
    [r10d.id, r8d.id, r5d.id, r2d.id, r30h.id]
  )
  assert.equal(report.by_status['待验收'].oldest.some(x => x.id === freshReview.id), false)

  // 首次 commit -> 待验收与已打回各出 1 条聚合 critical 异常（tier 3）
  const dAged = engine.commit({taskViews: ledger.list(), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(dAged.has_changes, true)
  assert.equal(dAged.counts.new, 2)
  const revAnom = dAged.changes.new.find(x => x.key === 'backlog_aging:待验收')
  const rejAnom = dAged.changes.new.find(x => x.key === 'backlog_aging:已打回')
  assert.equal(revAnom.severity, 'critical')
  assert.equal(revAnom.tier, 3)
  assert.equal(revAnom.details.aged_total, 5)
  assert.equal(revAnom.details.oldest[0].id, r10d.id)
  assert.equal(rejAnom.severity, 'critical')
  assert.equal(rejAnom.tier, 3)
  assert.equal(rejAnom.details.oldest[0].id, j9d.id)

  // 部分清理：把已打回中最老的 9 天任务解决掉，仅剩 4 天（72h_to_7d, tier 2, warning）-> 不轰炸，静默降水位
  ledger.db.prepare("UPDATE tasks SET status='已通过' WHERE id=?").run(j9d.id)
  const dPartial = engine.commit({taskViews: ledger.list(), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  assert.equal(dPartial.has_changes, false)

  // 4 天后，那条剩余的已打回任务跨越 7 天门槛（tier 2 -> 3, warning -> critical）-> 准确触发恶化再报！
  fakeNow += 4 * 24 * 3600 * 1000
  const dReEsc = engine.commit({taskViews: ledger.list(), healthSnapshot: formatHealthSnapshot(makeAllOkComponents())})
  const rejWorsened = dReEsc.changes.worsened.find(x => x.key === 'backlog_aging:已打回')
  assert.ok(rejWorsened, '部分清理后剩余积压跨过 7 天临界线必须触发恶化再报')
  assert.equal(rejWorsened.severity, 'critical')
  assert.equal(rejWorsened.previous.severity, 'warning')
  assert.equal(rejWorsened.tier, 3)
  assert.equal(rejWorsened.previous.tier, 2)
})

test('5) 幂等键重放、重入保护与重启（关闭重开 SQLite）不丢已报状态、不重复报', t => {
  const root = makeTempHub(t)
  const baseNow = Date.parse('2026-12-10T12:00:00.000Z')
  const healthDownSince = '2026-12-10T11:30:00.000Z'

  // 实例 1：写入异常并带 idempotencyKey 提交
  let ledger1 = new Ledger(root)
  const stuck = ledger1.tx(() => ledger1.create({
    title: '跨重启持久化测试任务',
    description: '重启后不能重复报 new',
    assignee: 'codex'
  }))
  const oldTs = new Date(baseNow - 24 * 3600 * 1000).toISOString()
  ledger1.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(oldTs, oldTs, stuck.id)
  ledger1.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(oldTs, stuck.id)

  const disp1 = new Dispatcher(ledger1, {token: 'tok-restart'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => baseNow,
    dshHealth: () => true
  })
  const eng1 = new AnomalyDigestEngine(ledger1, {clock: () => baseNow, policy: () => disp1.policy()})
  const snapDown1 = formatHealthSnapshot(
    {...makeAllOkComponents(), infinite_canvas: false},
    [],
    {componentSince: {infinite_canvas: healthDownSince}}
  )

  const first = eng1.commit({
    taskViews: disp1.views(ledger1.list()),
    healthSnapshot: snapDown1,
    idempotencyKey: 'slot-2026-12-10T12:00Z'
  })
  assert.equal(first.has_changes, true)
  assert.equal(first.counts.new, 2)
  assert.equal(first.idempotent_replay, false)

  // 相同 idempotencyKey 重放 -> 原样返回同一 digest_id，不重复写状态
  const replay = eng1.commit({
    taskViews: disp1.views(ledger1.list()),
    healthSnapshot: snapDown1,
    idempotencyKey: 'slot-2026-12-10T12:00Z'
  })
  assert.equal(replay.idempotent_replay, true)
  assert.equal(replay.digest_id, first.digest_id)
  assert.equal(replay.counts.new, 2)

  // 可重入保护：在评估回调内同栈再次调用 commit() 必须安全退化为 preview，不抛嵌套事务错误且不重复上报
  let nestedResult = null
  const reentrantOuter = eng1.commit({
    taskViews: disp1.views(ledger1.list()),
    healthSnapshot: snapDown1,
    redactFn: txt => {
      if (!nestedResult) {
        nestedResult = eng1.commit({
          taskViews: disp1.views(ledger1.list()),
          healthSnapshot: snapDown1
        })
      }
      return txt
    }
  })
  assert.ok(nestedResult && nestedResult.mode === 'preview', '同栈重入 commit() 必须安全退化为只读 preview')
  assert.equal(reentrantOuter.has_changes, false)
  ledger1.db.close()
  ledger1 = null

  // 模拟进程重启：5 分钟后用全新 Ledger / Dispatcher / AnomalyDigestEngine 实例打开同一数据库
  const afterRestartNow = baseNow + 5 * 60 * 1000
  const ledger2 = new Ledger(root)
  t.after(() => ledger2.db.close())
  const disp2 = new Dispatcher(ledger2, {token: 'tok-restart'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => afterRestartNow,
    dshHealth: () => true
  })
  const eng2 = new AnomalyDigestEngine(ledger2, {clock: () => afterRestartNow, policy: () => disp2.policy()})
  // 注意：重启后新 HealthMonitor 的内存 since 是重启时刻，但持久化的原始 since 必须保留！
  const snapDownAfterRestart = formatHealthSnapshot(
    {...makeAllOkComponents(), infinite_canvas: false},
    [],
    {componentSince: {infinite_canvas: new Date(afterRestartNow).toISOString()}}
  )

  const postRestart = eng2.commit({
    taskViews: disp2.views(ledger2.list()),
    healthSnapshot: snapDownAfterRestart
  })
  assert.equal(postRestart.has_changes, false, '重启后绝不能重复报已报过的异常')
  assert.equal(postRestart.counts.new, 0)
  assert.equal(postRestart.counts.worsened, 0)
  assert.equal(postRestart.counts.recovered, 0)
  assert.equal(postRestart.counts.active, 2)
  assert.equal(postRestart.counts.suppressed, 2)
  const activeCanvas = postRestart.active.find(x => x.key === 'health_component:infinite_canvas')
  assert.equal(activeCanvas.since, healthDownSince, '重启后健康降级的原始 since 必须持久化保留，不能被重启时刻覆盖')
  assert.ok(postRestart.last_committed && postRestart.last_committed.digest_id === first.digest_id)

  // 重启后恢复其中一项 -> 仍能准确报一次 recovered
  const recSnap = formatHealthSnapshot(makeAllOkComponents())
  const postRec = eng2.commit({
    taskViews: disp2.views(ledger2.list()),
    healthSnapshot: recSnap
  })
  assert.equal(postRec.has_changes, true)
  assert.equal(postRec.counts.recovered, 1)
  assert.equal(postRec.changes.recovered[0].key, 'health_component:infinite_canvas')
  assert.equal(postRec.changes.recovered[0].since, healthDownSince)
})

test('6) 端到端 HTTP + 真实 Hub 重启：0600 配置、/health 只读附带、/api/anomalies/digest 首次报/去重/幂等/重启不重复/恢复报一次', {timeout: 35000}, async t => {
  const root = makeTempHub(t)
  const port = await freePort()
  const unusedCanvasPort = await freePort()
  const token = randomBytes(24).toString('hex')
  const roToken = randomBytes(24).toString('hex')

  // 预先写入真实任务样本：1 条停滞执行中(alice 3h)、1 条 5 天待验收、1 条 2 天已打回
  const seed = new Ledger(root)
  const nowMs = Date.now()
  const threeHoursAgo = new Date(nowMs - 3 * 3600 * 1000).toISOString()
  const fiveDaysAgo = new Date(nowMs - 5 * 24 * 3600 * 1000).toISOString()
  const twoDaysAgo = new Date(nowMs - 48 * 3600 * 1000).toISOString()

  const tStuck = seed.tx(() => seed.create({
    title: 'E2E 停滞协同任务',
    description: '3h 无心跳，稍后通过 /heartbeat 恢复',
    assignee: 'alice'
  }))
  const runId = randomUUID()
  seed.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(runId, tStuck.id, 'e2e-digest-run', 'launched', 'alice', 'feishu-collab', 'mac', 'alice', threeHoursAgo, threeHoursAgo, threeHoursAgo)
  seed.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runId, threeHoursAgo, threeHoursAgo, tStuck.id)
  seed.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(threeHoursAgo, tStuck.id)

  const tReview = seed.tx(() => seed.create({
    title: 'E2E 五天待验收积压',
    description: '积压 5 天',
    assignee: 'whale'
  }))
  seed.db.prepare("UPDATE tasks SET status='待验收',created_at=?,updated_at=? WHERE id=?")
    .run(fiveDaysAgo, fiveDaysAgo, tReview.id)

  const tRejected = seed.tx(() => seed.create({
    title: 'E2E 两天已打回积压',
    description: '积压 2 天',
    assignee: 'whale'
  }))
  seed.db.prepare("UPDATE tasks SET status='已打回',created_at=?,updated_at=? WHERE id=?")
    .run(twoDaysAgo, twoDaysAgo, tRejected.id)
  seed.db.close()

  writeConfig0600(path.join(root, 'config.json'), {
    port,
    token,
    readOnlyToken: roToken,
    canvasPort: unusedCanvasPort,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false}
  })
  writeConfig0600(path.join(root, 'data', 'dashboard-auth.json'), {token: roToken})

  const execAuth = {Authorization: `Bearer ${token}`}
  const roAuth = {Authorization: `Bearer ${roToken}`}

  // ── 启动 Hub 实例 1 ──
  const hub1 = await startHubServer(t, {root, port, token})

  // 1) GET /health 附带只读 anomaly_digest（多次轮询 /health 绝不吞掉待报变化）
  const h1 = await (await fetch(`${hub1.base}/health`, {headers: execAuth})).json()
  assert.ok(h1.anomaly_digest)
  assert.equal(h1.anomaly_digest.mode, 'preview')
  assert.equal(h1.anomaly_digest.endpoint, '/api/anomalies/digest')
  assert.equal(h1.anomaly_digest.has_changes, true)
  assert.ok(h1.anomaly_digest.changes.new.some(x => x.key === `task_stalled:${tStuck.id}`))
  assert.ok(h1.anomaly_digest.changes.new.some(x => x.key === 'health_component:infinite_canvas'))
  assert.ok(h1.anomaly_digest.changes.new.some(x => x.key === 'backlog_aging:待验收'))
  assert.ok(h1.anomaly_digest.changes.new.some(x => x.key === 'backlog_aging:已打回'))
  assert.equal(h1.anomaly_digest.backlog_aging.by_status['待验收'].buckets['72h_to_7d'], 1)
  assert.equal(h1.anomaly_digest.backlog_aging.by_status['已打回'].buckets['24h_to_72h'], 1)

  // 2) GET /api/anomalies/digest（只读令牌可查，不消费变化）；POST 拒绝只读令牌
  const roGet = await fetch(`${hub1.base}/api/anomalies/digest`, {headers: roAuth})
  assert.equal(roGet.status, 200)
  const roGetJson = await roGet.json()
  assert.equal(roGetJson.mode, 'preview')
  assert.equal(roGetJson.has_changes, true)

  const roPost = await fetch(`${hub1.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...roAuth, 'Content-Type': 'application/json'},
    body: '{}'
  })
  assert.equal(roPost.status, 401)

  // 2b) POST /api/anomalies/digest {dry_run: true} -> 预览模式，不消费变化
  const dryPost = await (await fetch(`${hub1.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({dry_run: true})
  })).json()
  assert.equal(dryPost.mode, 'preview')
  assert.equal(dryPost.has_changes, true)

  // 3) 首次 POST /api/anomalies/digest（带幂等键）-> 报出全部 new 变化并持久化
  const firstPost = await (await fetch(`${hub1.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({idempotency_key: 'e2e-cycle-1'})
  })).json()
  assert.equal(firstPost.ok, true)
  assert.equal(firstPost.mode, 'commit')
  assert.equal(firstPost.has_changes, true)
  assert.equal(firstPost.idempotent_replay, false)
  assert.ok(firstPost.changes.new.some(x => x.key === `task_stalled:${tStuck.id}`))
  assert.ok(firstPost.changes.new.some(x => x.key === 'health_component:infinite_canvas'))
  assert.ok(firstPost.changes.new.some(x => x.key === 'backlog_aging:待验收'))
  assert.ok(firstPost.changes.new.some(x => x.key === 'backlog_aging:已打回'))

  // 同幂等键重放 -> 原样返回
  const replayPost = await (await fetch(`${hub1.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({idempotency_key: 'e2e-cycle-1'})
  })).json()
  assert.equal(replayPost.idempotent_replay, true)
  assert.equal(replayPost.digest_id, firstPost.digest_id)

  // 紧接着再次 POST（无新变化）-> 零重复报
  const dupPost = await (await fetch(`${hub1.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: '{}'
  })).json()
  assert.equal(dupPost.has_changes, false)
  assert.equal(dupPost.counts.new, 0)
  assert.equal(dupPost.counts.worsened, 0)
  assert.equal(dupPost.counts.recovered, 0)
  assert.ok(dupPost.counts.suppressed >= 4)

  // ── 真实重启 Hub（停实例 1，在同一 HUB_HOME 启动实例 2）──
  await hub1.stop()
  const hub2 = await startHubServer(t, {root, port, token})

  // 重启后 POST /api/anomalies/digest -> 绝不重复报！
  const afterRestartPost = await (await fetch(`${hub2.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: '{}'
  })).json()
  assert.equal(afterRestartPost.has_changes, false, '真实 Hub 重启后绝不可重复报已持久化异常')
  assert.equal(afterRestartPost.counts.new, 0)
  assert.equal(afterRestartPost.counts.worsened, 0)
  assert.equal(afterRestartPost.counts.recovered, 0)
  assert.equal(afterRestartPost.last_committed.digest_id, firstPost.digest_id)

  // 通过心跳恢复 tStuck -> POST /api/anomalies/digest 报一次 recovered 并清状态
  const hbRes = await fetch(`${hub2.base}/tasks/${tStuck.id}/heartbeat`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({source: 'executor', detail: 'alive again'})
  })
  assert.equal(hbRes.status, 200)

  const recPost = await (await fetch(`${hub2.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: '{}'
  })).json()
  assert.equal(recPost.has_changes, true)
  assert.equal(recPost.counts.recovered, 1)
  assert.equal(recPost.changes.recovered[0].key, `task_stalled:${tStuck.id}`)
  assert.ok(recPost.changes.recovered[0].recovered_at)

  // 再次 POST -> recovered 已清，不再重复报
  const recDupPost = await (await fetch(`${hub2.base}/api/anomalies/digest`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: '{}'
  })).json()
  assert.equal(recDupPost.has_changes, false)
  assert.equal(recDupPost.counts.recovered, 0)

  // 最终确认：原始 3 条任务仍在、状态未被自动篡改或删除
  const allTasks = await (await fetch(`${hub2.base}/tasks`, {headers: execAuth})).json()
  assert.equal(allTasks.length, 3)
  assert.equal(allTasks.find(x => x.id === tStuck.id).status, '执行中')
  assert.equal(allTasks.find(x => x.id === tReview.id).status, '待验收')
  assert.equal(allTasks.find(x => x.id === tRejected.id).status, '已打回')
})
