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
import {
  DEFAULT_WATCHDOG_THRESHOLDS,
  WATCHDOG_THRESHOLD_RATIONALE,
  evaluateTaskWatchdog,
  buildWatchdogReport,
  resolveWatchdogThresholds
} from '../src/task-watchdog.mjs'
import {
  health,
  formatHealthSnapshot,
  buildComponentDetails,
  createHealthMonitor
} from '../src/health.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')

function makeTempHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-watchdog-health-'))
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
    lastFingerprint: 'fp-watchdog-test'
  }
}

test('1) 看门狗阈值触发：执行中/已分派超阈值准确标记状态、卡滞位置、原因、最后活动时间与已停滞时长，且零破坏', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const baseNow = Date.parse('2026-12-10T02:00:00.000Z')
  let fakeNow = baseNow
  const cfg = {token: 'test-token-watchdog'}
  const dispatcher = new Dispatcher(ledger, cfg, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })

  // A) 自 2026-12-01 未更新的孤儿「执行中」任务（复现真实线上卡死场景）
  const staleRunning = ledger.tx(() => ledger.create({
    title: '历史卡死执行中任务',
    description: '模拟 2026-12-01 之后无任何更新的僵尸执行中任务',
    assignee: 'codex'
  }))
  const runIdStale = randomUUID()
  const dec01 = '2026-12-01T02:00:00.000Z'
  ledger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(runIdStale, staleRunning.id, 'idem-stale-1', 'launched', 'auto', 'gpt-6.2-sol', 'mac', 'codex', dec01, dec01, dec01)
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runIdStale, dec01, dec01, staleRunning.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(dec01, staleRunning.id)

  // B) 预留未启动 (reserved) 超 5 分钟卡滞
  const staleReserved = ledger.tx(() => ledger.create({
    title: '预留态卡滞任务',
    description: 'reserved 超过 5 分钟未切入 launched',
    assignee: 'whale'
  }))
  const runIdRes = randomUUID()
  const resTs = new Date(baseNow - 8 * 60 * 1000).toISOString()
  ledger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`
  ).run(runIdRes, staleReserved.id, 'idem-res-1', 'reserved', 'workbuddy', 'deepseek-v4.1-flash', 'mac', 'whale', resTs, resTs)
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runIdRes, resTs, resTs, staleReserved.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(resTs, staleReserved.id)

  // C) 长期未启动的「已分派」任务（超过 6 小时阈值）
  const staleAssigned = ledger.tx(() => ledger.create({
    title: '长期堆积已分派任务',
    description: '超过 6 小时未派发启动',
    assignee: 'gemini'
  }))
  const assignedTs = new Date(baseNow - 12 * 3600 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?').run(assignedTs, assignedTs, staleAssigned.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(assignedTs, staleAssigned.id)

  // D) 「待门禁确认」长期未审批的「已分派」任务
  const staleGate = ledger.tx(() => ledger.create({
    title: '门禁待审停滞任务',
    description: '等待外网审批超 10 小时',
    assignee: 'claude'
  }))
  const gateTs = new Date(baseNow - 10 * 3600 * 1000).toISOString()
  const gateSpec = JSON.stringify({
    pending_question: {kind: 'network_access', status: 'pending', question: '是否允许访问外部文档？', asked_at: gateTs}
  })
  ledger.db.prepare('UPDATE tasks SET spec_json=?,created_at=?,updated_at=? WHERE id=?')
    .run(gateSpec, gateTs, gateTs, staleGate.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(gateTs, staleGate.id)

  // E) 刚创建的正常「已分派」任务（未超阈值，不应告警）
  const freshAssigned = ledger.tx(() => ledger.create({
    title: '刚分派的正常任务',
    description: '仅 5 分钟前分派',
    assignee: 'whale'
  }))
  const freshTs = new Date(baseNow - 5 * 60 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?').run(freshTs, freshTs, freshAssigned.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(freshTs, freshAssigned.id)

  // F) 「待验收」与「已打回」任务：不误标为执行中/已分派卡死，但 status_counts 真实统计
  const pendingReview = ledger.tx(() => ledger.create({
    title: '积压待验收任务',
    description: '等待人工验收',
    assignee: 'whale'
  }))
  ledger.db.prepare("UPDATE tasks SET status='待验收',updated_at=? WHERE id=?").run(dec01, pendingReview.id)

  const beforeStatusSnapshot = ledger.list().map(x => [x.id, x.status, x.status_version])

  const views = dispatcher.views(ledger.list())
  const byId = new Map(views.map(v => [v.id, v]))

  // 校验 A：9 天僵尸执行中任务
  const vStaleRun = byId.get(staleRunning.id)
  assert.equal(vStaleRun.watchdog.stalled, true)
  assert.equal(vStaleRun.watchdog.state, 'stalled')
  assert.equal(vStaleRun.watchdog.severity, 'critical')
  assert.equal(vStaleRun.watchdog.reason_code, 'running_orphan_no_process')
  assert.equal(vStaleRun.watchdog.last_activity_at, dec01)
  assert.equal(vStaleRun.watchdog.stalled_seconds, 9 * 24 * 3600)
  assert.equal(vStaleRun.watchdog.threshold_seconds, DEFAULT_WATCHDOG_THRESHOLDS.orphanRunningStaleSeconds)
  assert.ok(vStaleRun.watchdog.stuck_at && vStaleRun.watchdog.stuck_at.includes('codex'))
  assert.ok(vStaleRun.watchdog.reason.includes('9天'))
  assert.ok(vStaleRun.watchdog.suggested_action)

  // 校验 B：reserved 卡滞
  const vRes = byId.get(staleReserved.id)
  assert.equal(vRes.watchdog.stalled, true)
  assert.equal(vRes.watchdog.reason_code, 'running_reserved_timeout')
  assert.equal(vRes.watchdog.stalled_seconds, 8 * 60)

  // 校验 C：已分派长期未派发
  const vAssigned = byId.get(staleAssigned.id)
  assert.equal(vAssigned.watchdog.stalled, true)
  assert.equal(vAssigned.watchdog.severity, 'warning')
  assert.equal(vAssigned.watchdog.reason_code, 'assigned_never_dispatched')
  assert.equal(vAssigned.watchdog.stalled_seconds, 12 * 3600)
  assert.equal(vAssigned.watchdog.last_activity_at, assignedTs)

  // 校验 D：已分派门禁待审停滞
  const vGate = byId.get(staleGate.id)
  assert.equal(vGate.watchdog.stalled, true)
  assert.equal(vGate.watchdog.reason_code, 'assigned_gate_question_stalled')
  assert.equal(vGate.watchdog.stalled_seconds, 10 * 3600)

  // 校验 E：刚分派任务不误报
  const vFresh = byId.get(freshAssigned.id)
  assert.equal(vFresh.watchdog.stalled, false)
  assert.equal(vFresh.watchdog.state, 'healthy')
  assert.equal(vFresh.watchdog.stalled_seconds, 0)

  // 校验 F：待验收任务不误标为 stalled
  const vReview = byId.get(pendingReview.id)
  assert.equal(vReview.watchdog.stalled, false)
  assert.equal(vReview.watchdog.state, 'not_applicable')

  // 全局报告校验（按严重度 critical 优先、停滞时长降序）
  const report = dispatcher.watchdogReport()
  assert.equal(report.non_destructive, true)
  assert.equal(report.status, 'critical')
  assert.equal(report.stalled_total, 4)
  assert.equal(report.stalled_running, 2)
  assert.equal(report.stalled_assigned, 2)
  assert.equal(report.status_counts['待验收'], 1)
  assert.equal(report.stalled_tasks[0].id, staleRunning.id, '最严重的 9 天执行中任务应排第一')
  assert.deepEqual(report.thresholds, DEFAULT_WATCHDOG_THRESHOLDS)
  assert.deepEqual(report.threshold_rationale, WATCHDOG_THRESHOLD_RATIONALE)

  // 零副作用保证：看门狗绝不修改自然任务状态、不删单、不递增 status_version
  const afterStatusSnapshot = ledger.list().map(x => [x.id, x.status, x.status_version])
  assert.deepEqual(afterStatusSnapshot, beforeStatusSnapshot, '看门狗必须是纯只读的，严禁修改任务状态或版本')
})

test('2) 误报防护：有心跳续命的长任务绝不误报；心跳停止超阈值后准确告警；手动暂停/活跃子任务父单/活跃前置依赖均免误报', t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const startMs = Date.parse('2026-12-10T00:00:00.000Z')
  let fakeNow = startMs + 3 * 3600 * 1000 // 已连续运行 3 小时（远超 30m 阈值）
  const cfg = {token: 'test-token-fp'}
  const dispatcher = new Dispatcher(ledger, cfg, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })

  // 2a) 长耗时执行中任务（3 小时前启动，但 2 分钟前有心跳续命）
  const longTask = ledger.tx(() => ledger.create({
    title: '长耗时编译与回归任务',
    description: '持续跑 3 小时但按时发心跳',
    assignee: 'codex'
  }))
  const runIdLong = randomUUID()
  const startIso = new Date(startMs).toISOString()
  ledger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(runIdLong, longTask.id, 'idem-long-1', 'launched', 'auto', 'gpt-6.2-sol', 'mac', 'codex', startIso, startIso, startIso)
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runIdLong, startIso, startIso, longTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(startIso, longTask.id)

  // 发送心跳（2 分钟前）
  const hbIso = new Date(fakeNow - 2 * 60 * 1000).toISOString()
  const hbRes = dispatcher.recordTaskHeartbeat(longTask.id, {ts: hbIso, source: 'heartbeat', detail: 'step 4/6 running'})
  assert.equal(hbRes.ok, true)
  assert.equal(hbRes.heartbeat_at, hbIso)
  assert.equal(hbRes.watchdog.stalled, false, '有心跳续命的 3 小时长任务绝不可误报卡死')
  assert.equal(hbRes.watchdog.state, 'healthy')
  assert.equal(hbRes.watchdog.heartbeat_alive, true)
  assert.equal(hbRes.watchdog.reason_code, 'heartbeat_alive')
  assert.equal(hbRes.watchdog.last_activity_at, hbIso)
  assert.equal(hbRes.watchdog.stalled_seconds, 0)

  // 2b) 手动暂停 10 天的「已分派」任务 -> 绝不误报
  const pausedTask = ledger.tx(() => ledger.create({
    title: '人工暂停的老任务',
    description: '用户主动暂停',
    assignee: 'whale'
  }))
  const tenDaysAgo = new Date(fakeNow - 10 * 24 * 3600 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET paused_at=?,created_at=?,updated_at=? WHERE id=?')
    .run(tenDaysAgo, tenDaysAgo, tenDaysAgo, pausedTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(tenDaysAgo, pausedTask.id)

  // 2c) 拆单父任务（执行中、run_id=NULL，自身 4 小时未更新，但子任务 1 分钟前有心跳）-> 免误报
  const parentTask = ledger.tx(() => ledger.create({
    title: '拆单父任务',
    description: '跟进子任务',
    assignee: 'whale'
  }))
  const childTask = ledger.tx(() => ledger.create({
    title: '活跃子任务',
    description: '正在干活',
    assignee: 'codex'
  }, 'admin', parentTask.id))
  const fourHoursAgo = new Date(fakeNow - 4 * 3600 * 1000).toISOString()
  const oneMinAgo = new Date(fakeNow - 60 * 1000).toISOString()
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(fourHoursAgo, fourHoursAgo, parentTask.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(fourHoursAgo, parentTask.id)
  const childRunId = randomUUID()
  ledger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(childRunId, childTask.id, 'idem-child-1', 'launched', 'auto', 'gpt-6.2-sol', 'mac', 'codex', fourHoursAgo, fourHoursAgo, oneMinAgo)
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(childRunId, fourHoursAgo, oneMinAgo, childTask.id)
  dispatcher.recordTaskHeartbeat(childTask.id, {ts: oneMinAgo, source: 'progress'})

  // 2d) 下游「已分派」任务（10 小时前创建，但前置依赖 longTask 正活跃心跳中）-> 免误报
  const downstream = ledger.tx(() => ledger.create({
    title: '等待活跃前置任务的下游单',
    description: '依赖 longTask',
    assignee: 'whale',
    depends_on: longTask.id
  }))
  const tenHoursAgo = new Date(fakeNow - 10 * 3600 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?')
    .run(tenHoursAgo, tenHoursAgo, downstream.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(tenHoursAgo, downstream.id)

  const allViews = dispatcher.views(ledger.list())
  const byId = new Map(allViews.map(v => [v.id, v]))

  assert.equal(byId.get(longTask.id).watchdog.stalled, false, '长任务心跳续命不误报')
  assert.equal(byId.get(longTask.id).heartbeat_at, hbIso)
  assert.equal(byId.get(pausedTask.id).watchdog.stalled, false, '暂停任务不误报')
  assert.equal(byId.get(pausedTask.id).watchdog.state, 'paused')
  assert.equal(byId.get(parentTask.id).watchdog.stalled, false, '有活跃子任务的父单不误报')
  assert.equal(byId.get(parentTask.id).watchdog.reason_code, 'child_active')
  assert.equal(byId.get(downstream.id).watchdog.stalled, false, '等待活跃前置依赖的下游任务不误报')
  assert.equal(byId.get(downstream.id).watchdog.reason_code, 'waiting_active_dependency')

  const repAlive = dispatcher.watchdogReport()
  assert.equal(repAlive.stalled_total, 0)
  assert.equal(repAlive.paused_count, 1)
  assert.equal(repAlive.healthy_running_with_heartbeat, 3) // longTask + parentTask(child_active) + childTask

  // 2e) 现在让长任务停止心跳超过 30m 阈值（推进 35 分钟）-> 立即精准触发告警！
  fakeNow += 35 * 60 * 1000
  const afterTimeoutViews = dispatcher.views(ledger.list())
  const longAfter = afterTimeoutViews.find(v => v.id === longTask.id)
  assert.equal(longAfter.watchdog.stalled, true, '心跳停止超阈值后必须触发卡死标记')
  assert.equal(longAfter.watchdog.heartbeat_alive, false)
  assert.equal(longAfter.watchdog.last_activity_at, hbIso)
  assert.equal(longAfter.watchdog.stalled_seconds, 37 * 60)
})

test('3) 可配置阈值（policy.watchdog + 单任务 spec.watchdog_threshold_seconds）准确生效', () => {
  const nowMs = Date.parse('2026-12-10T05:00:00.000Z')
  const twoMinAgo = new Date(nowMs - 120 * 1000).toISOString()

  const baseTask = {
    id: 'task-cfg-1',
    status: '执行中',
    assignee: 'codex',
    execution_node: 'mac',
    run_id: 'run-1',
    created_at: twoMinAgo,
    updated_at: twoMinAgo,
    spec: {}
  }
  const run = {id: 'run-1', state: 'launched', launched_at: twoMinAgo, updated_at: twoMinAgo}

  // 默认阈值 1800s -> 120s 不触发
  const wDefault = evaluateTaskWatchdog(baseTask, {nowMs, run, hasLocalJob: true})
  assert.equal(wDefault.stalled, false)
  assert.equal(wDefault.threshold_seconds, 1800)

  // 策略收紧为 60s -> 120s 触发
  const wTight = evaluateTaskWatchdog(baseTask, {
    nowMs,
    run,
    hasLocalJob: true,
    policy: {watchdog: {runningStaleSeconds: 60}}
  })
  assert.equal(wTight.stalled, true)
  assert.equal(wTight.threshold_seconds, 60)
  assert.equal(wTight.stalled_seconds, 120)

  // 单任务放宽 spec.watchdog_threshold_seconds = 300 -> 不触发
  const wTaskOverride = evaluateTaskWatchdog(
    {...baseTask, spec: {watchdog_threshold_seconds: 300}},
    {nowMs, run, hasLocalJob: true, policy: {watchdog: {runningStaleSeconds: 60}}}
  )
  assert.equal(wTaskOverride.stalled, false)
  assert.equal(wTaskOverride.threshold_seconds, 300)

  // resolveWatchdogThresholds 遇到非法值自动回退安全常量
  const resolved = resolveWatchdogThresholds({runningStaleSeconds: -10, assignedStaleSeconds: 'bad'})
  assert.equal(resolved.runningStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.runningStaleSeconds)
  assert.equal(resolved.assignedStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.assignedStaleSeconds)
})

test('4) 健康信号说真话：infinite_canvas:false 给出原因/影响/降级/动作，上线后降级自动清除', async t => {
  // 4a) 离线场景：未监听端口
  const unusedCanvasPort = await freePort()
  const unusedCloudbasePort = await freePort()
  const snapDown = await health(42861, ['codex'], '', {
    canvasPort: unusedCanvasPort,
    cloudbasePort: unusedCloudbasePort
  })

  // 向后兼容：components.infinite_canvas 仍为布尔 false
  assert.equal(snapDown.components.infinite_canvas, false)
  assert.equal(typeof snapDown.health_status, 'string')
  assert.equal(typeof snapDown.health_summary, 'string')
  assert.ok(snapDown.health_summary.length > 0)

  // 真相细节：绝不允许只有裸 false
  const ic = snapDown.component_details.infinite_canvas
  assert.ok(ic, '必须提供 component_details.infinite_canvas')
  assert.equal(ic.ok, false)
  assert.equal(ic.optional, true)
  assert.equal(ic.status, 'degraded')
  assert.equal(ic.target, `127.0.0.1:${unusedCanvasPort}`)
  assert.equal(ic.reason_code, 'connection_refused')
  assert.ok(ic.reason.includes('Infinite Canvas') && ic.reason.includes(String(unusedCanvasPort)))
  assert.ok(ic.impact.includes('canvas-handoff') || ic.impact.includes('无限画布'))
  assert.ok(ic.degradation.includes('降级'))
  assert.ok(ic.action.includes('/health'))

  // degradations 数组包含 infinite_canvas 且字段完整
  const icDeg = snapDown.degradations.find(d => d.component === 'infinite_canvas')
  assert.ok(icDeg, 'degradations 必须列出离线组件 infinite_canvas')
  assert.equal(icDeg.reason, ic.reason)
  assert.equal(icDeg.impact, ic.impact)
  assert.equal(icDeg.degradation, ic.degradation)
  assert.equal(icDeg.action, ic.action)

  // 4b) 上线场景：启动本地监听端口 -> infinite_canvas 变 true 且不再出现在 degradations
  const canvasSrv = net.createServer()
  canvasSrv.listen(0, '127.0.0.1')
  await once(canvasSrv, 'listening')
  t.after(() => new Promise(r => canvasSrv.close(r)))
  const liveCanvasPort = canvasSrv.address().port

  const snapUp = await health(42861, [], '', {
    canvasPort: liveCanvasPort,
    cloudbasePort: unusedCloudbasePort
  })
  assert.equal(snapUp.components.infinite_canvas, true)
  assert.equal(snapUp.component_details.infinite_canvas.ok, true)
  assert.equal(snapUp.component_details.infinite_canvas.status, 'ok')
  assert.equal(snapUp.degradations.some(d => d.component === 'infinite_canvas'), false)

  // 4c) 结合任务看门狗：核心正常 + 全部组件正常 + 无卡死 -> health_status='ok'；有执行中卡死 -> 'critical'
  const allOkComps = {
    hub: true, whale: true, magpie: true, codex: true, dot: true,
    agy: true, tailscale: true, cloudbase: true, infinite_canvas: true
  }
  const cleanSnap = formatHealthSnapshot(allOkComps, [], {
    taskWatchdog: buildWatchdogReport([])
  })
  assert.equal(cleanSnap.health_status, 'ok')
  assert.deepEqual(cleanSnap.degradations, [])

  const stuckSnap = formatHealthSnapshot(
    {...allOkComps, infinite_canvas: false},
    [],
    {
      taskWatchdog: {
        status: 'critical',
        stalled_total: 2,
        stalled_running: 1,
        stalled_assigned: 1,
        stalled_tasks: []
      }
    }
  )
  assert.equal(stuckSnap.health_status, 'critical')
  assert.match(stuckSnap.health_summary, /1 个执行中任务疑似卡死/)
  assert.match(stuckSnap.health_summary, /1 个已分派任务长期停滞/)
  assert.match(stuckSnap.health_summary, /infinite_canvas/)

  // 4d) HealthMonitor.snapshot 保持完整字段与透传 taskWatchdog
  const monitor = createHealthMonitor({
    port: 42861,
    canvasPort: 3000,
    probeFn: async () => ({...allOkComps, infinite_canvas: false})
  })
  t.after(() => monitor.stop())
  const monSnap = await monitor.snapshot([], {taskWatchdog: buildWatchdogReport([])})
  assert.equal(monSnap.components.infinite_canvas, false)
  assert.equal(monSnap.component_details.infinite_canvas.ok, false)
  assert.ok(monSnap.task_watchdog)
  assert.equal(monSnap.health_status, 'degraded')
})

test('5) 端到端 HTTP 集成：/health、/tasks、/tasks?stalled=1、/api/dashboard/tasks?stalled=1 与 POST /tasks/:id/heartbeat 全链路验证', {timeout: 30000}, async t => {
  const root = makeTempHub(t)
  const port = await freePort()
  const unusedCanvasPort = await freePort()
  const token = randomBytes(24).toString('hex')
  const roToken = randomBytes(24).toString('hex')

  // 预先在 SQLite 写入真实场景数据（跨 Hub 重启仍保留「执行中」的真实场景：alice 协同 / 无 run_id 孤儿执行中 / 停滞已分派 / 暂停）
  const seedLedger = new Ledger(root)
  const nowMs = Date.now()
  const nineDaysAgo = new Date(nowMs - 9 * 24 * 3600 * 1000).toISOString()
  const twoDaysAgo = new Date(nowMs - 48 * 3600 * 1000).toISOString()
  const threeHoursAgo = new Date(nowMs - 3 * 3600 * 1000).toISOString()

  const tStuckRun = seedLedger.tx(() => seedLedger.create({
    title: 'E2E 卡死执行中任务',
    description: '9天前执行中孤儿任务未收敛',
    assignee: 'codex'
  }))
  seedLedger.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(nineDaysAgo, nineDaysAgo, tStuckRun.id)
  seedLedger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(nineDaysAgo, tStuckRun.id)

  const tStuckAssigned = seedLedger.tx(() => seedLedger.create({
    title: 'E2E 停滞已分派任务',
    description: '48小时未启动',
    assignee: 'gemini'
  }))
  seedLedger.db.prepare('UPDATE tasks SET created_at=?,updated_at=? WHERE id=?')
    .run(twoDaysAgo, twoDaysAgo, tStuckAssigned.id)
  seedLedger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(twoDaysAgo, tStuckAssigned.id)

  const tPaused = seedLedger.tx(() => seedLedger.create({
    title: 'E2E 手动暂停任务',
    description: '不应误报',
    assignee: 'whale'
  }))
  seedLedger.db.prepare('UPDATE tasks SET paused_at=?,created_at=?,updated_at=? WHERE id=?')
    .run(twoDaysAgo, twoDaysAgo, twoDaysAgo, tPaused.id)
  seedLedger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(twoDaysAgo, tPaused.id)

  const tLongAlive = seedLedger.tx(() => seedLedger.create({
    title: 'E2E 长耗时心跳任务',
    description: '3小时前启动（超过 2h 异步阈值），将通过 POST /heartbeat 续命',
    assignee: 'alice'
  }))
  const runLongId = randomUUID()
  seedLedger.db.prepare(
    `INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`
  ).run(runLongId, tLongAlive.id, 'e2e-long', 'launched', 'alice', 'feishu-collab', 'mac', 'alice', threeHoursAgo, threeHoursAgo, threeHoursAgo)
  seedLedger.db.prepare("UPDATE tasks SET status='执行中',run_id=?,created_at=?,updated_at=? WHERE id=?")
    .run(runLongId, threeHoursAgo, threeHoursAgo, tLongAlive.id)
  seedLedger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(threeHoursAgo, tLongAlive.id)
  seedLedger.db.close()

  const cfgFile = path.join(root, 'config.json')
  fs.writeFileSync(cfgFile, JSON.stringify({
    port,
    token,
    readOnlyToken: roToken,
    canvasPort: unusedCanvasPort,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false}
  }, null, 2), {mode: 0o600})
  fs.chmodSync(cfgFile, 0o600)
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({token: roToken}), {mode: 0o600})

  // 注：设置 reconcileRemoteUsage=true 让 Hub 启动时不自动释放历史 task_runs，真实模拟卡死运行态！
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: hubDir,
    env: {...process.env, HUB_HOME: root, AGENT_CONSOLE_MAGPIE_ENABLED: '0'},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([once(child, 'exit'), sleep(3000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })

  const base = `http://127.0.0.1:${port}`
  const execAuth = {Authorization: `Bearer ${token}`}
  const roAuth = {Authorization: `Bearer ${roToken}`}
  let ready = false
  for (let i = 0; i < 60; i++) {
    ready = await fetch(`${base}/health`, {headers: execAuth}).then(r => r.ok, () => false)
    if (ready) break
    await sleep(150)
  }
  assert.equal(ready, true, `Hub server failed to start:\n${stderr}`)

  // 1) 心跳续命前：tLongAlive 已 3 小时无心跳 -> 应与 tStuckRun、tStuckAssigned 共 3 条卡死
  const hBefore = await (await fetch(`${base}/health`, {headers: execAuth})).json()
  assert.equal(hBefore.components.infinite_canvas, false)
  assert.equal(hBefore.component_details.infinite_canvas.ok, false)
  assert.ok(hBefore.component_details.infinite_canvas.reason)
  assert.ok(hBefore.component_details.infinite_canvas.impact)
  assert.ok(hBefore.component_details.infinite_canvas.degradation)
  assert.ok(hBefore.component_details.infinite_canvas.action)
  assert.ok(hBefore.degradations.some(d => d.component === 'infinite_canvas'))
  assert.equal(hBefore.task_watchdog.stalled_total, 3)
  assert.equal(hBefore.task_watchdog.stalled_running, 2)
  assert.equal(hBefore.task_watchdog.stalled_assigned, 1)
  assert.equal(hBefore.task_watchdog.paused_count, 1)
  assert.equal(hBefore.health_status, 'critical')

  // 2) 调用 POST /tasks/:id/heartbeat 为 3 小时长任务续命
  const hbResp = await fetch(`${base}/tasks/${tLongAlive.id}/heartbeat`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({source: 'executor', detail: 'phase 3 compiling'})
  })
  assert.equal(hbResp.status, 200)
  const hbBody = await hbResp.json()
  assert.equal(hbBody.ok, true)
  assert.equal(hbBody.watchdog.stalled, false)
  assert.equal(hbBody.watchdog.heartbeat_alive, true)
  assert.ok(hbBody.heartbeat_at)

  // 3) 续命后立即查询 /health -> stalled_running 从 2 降为 1，healthy_running_with_heartbeat 为 1
  const hAfter = await (await fetch(`${base}/health`, {headers: execAuth})).json()
  assert.equal(hAfter.task_watchdog.stalled_total, 2)
  assert.equal(hAfter.task_watchdog.stalled_running, 1)
  assert.equal(hAfter.task_watchdog.stalled_assigned, 1)
  assert.equal(hAfter.task_watchdog.healthy_running_with_heartbeat, 1)
  assert.equal(hAfter.task_watchdog.stalled_tasks.some(x => x.id === tLongAlive.id), false)
  assert.equal(hAfter.task_watchdog.stalled_tasks.some(x => x.id === tStuckRun.id), true)
  assert.equal(hAfter.task_watchdog.stalled_tasks.some(x => x.id === tStuckAssigned.id), true)

  // 4) GET /tasks 与 GET /tasks?stalled=1 与只读 /api/dashboard/tasks?stalled=1
  const allTasks = await (await fetch(`${base}/tasks`, {headers: execAuth})).json()
  assert.equal(allTasks.length, 4)
  const longView = allTasks.find(x => x.id === tLongAlive.id)
  assert.equal(longView.watchdog.stalled, false)
  assert.equal(longView.watchdog.heartbeat_alive, true)
  assert.equal(longView.heartbeat_at, hbBody.heartbeat_at)

  const stalledTasks = await (await fetch(`${base}/tasks?stalled=1`, {headers: execAuth})).json()
  assert.equal(stalledTasks.length, 2)
  assert.deepEqual(
    new Set(stalledTasks.map(x => x.id)),
    new Set([tStuckRun.id, tStuckAssigned.id])
  )

  const roStalled = await (await fetch(`${base}/api/dashboard/tasks?stalled=1`, {headers: roAuth})).json()
  assert.equal(roStalled.tasks.length, 2)
  assert.deepEqual(
    new Set(roStalled.tasks.map(x => x.id)),
    new Set([tStuckRun.id, tStuckAssigned.id])
  )

  // 5) GET /tasks/:id 详情接口同样暴露完整 watchdog 信息
  const detailStuck = await (await fetch(`${base}/tasks/${tStuckRun.id}`, {headers: execAuth})).json()
  assert.equal(detailStuck.watchdog.stalled, true)
  assert.equal(detailStuck.watchdog.task_status, '执行中')
  assert.ok(detailStuck.watchdog.stalled_seconds >= 9 * 24 * 3600 - 10)
  assert.ok(detailStuck.watchdog.reason)
  assert.ok(detailStuck.watchdog.last_activity_at)
})
