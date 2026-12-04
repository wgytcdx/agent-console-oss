import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn, execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes, randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {recordRouteFailure} from '../src/daily-quarantine.mjs'
import {Sweep} from '../src/sweep.mjs'
import {FeishuNotify} from '../src/feishu-notify.mjs'
import {
  FAILURE_CATEGORIES,
  aggregateQuarantineRows,
  buildSecretaryBrief,
  createRsiProposalTask,
  generateCompactRsiSummary,
  generateRsiReport,
  sendSecretaryBrief,
  validateWindowDays
} from '../src/rsi.mjs'
import {executeMcpTool} from '../scripts/dot-mcp-server.mjs'

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rsi-'))
  for (const dir of ['data', 'logs', 'workspaces']) {
    fs.mkdirSync(path.join(root, dir), {recursive: true, mode: 0o700})
  }
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  return root
}

test('validateWindowDays 严格校验 1~90 整数窗口与默认值', () => {
  assert.equal(validateWindowDays(undefined), 7)
  assert.equal(validateWindowDays(null), 7)
  assert.equal(validateWindowDays(''), 7)
  assert.equal(validateWindowDays('1'), 1)
  assert.equal(validateWindowDays(90), 90)
  for (const bad of [0, -1, 91, '0', '91', '7.5', '7d', 'abc', true, false, NaN]) {
    assert.throws(() => validateWindowDays(bad), {status: 400, code: 'invalid_rsi_days'})
  }
})

test('空账本与缺可选表裸库基线：零报错、七分类全量 0 输出、健康分 100', t => {
  const root = makeFixture(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const report = generateRsiReport(ledger, {hubRoot: root, days: 7})
  assert.equal(report.window.days, 7)
  assert.equal(report.health_score, 100)
  assert.equal(report.throughput.total_created, 0)
  assert.equal(report.throughput.completed_count, 0)
  assert.equal(report.throughput.first_pass_rate, null)
  assert.equal(report.throughput.avg_rework_rounds, 0)
  assert.equal(report.throughput.managed_collab_jobs, 0)
  assert.equal(report.failures.total, 0)
  assert.deepEqual(
    report.failures.categories.map(c => c.category),
    FAILURE_CATEGORIES
  )
  for (const cat of FAILURE_CATEGORIES) {
    assert.equal(report.failures.counts[cat], 0)
  }
  assert.deepEqual(report.review_and_rejects.clusters, [])
  assert.equal(report.quarantine_and_quota.total_quarantine_events, 0)
  assert.deepEqual(report.proposals, [])

  const compact = generateCompactRsiSummary(ledger, {hubRoot: root})
  assert.equal(compact.health_score, 100)
  assert.match(compact.text, /健康分 100/)
  assert.match(compact.text, /运行平稳/)

  const brief = buildSecretaryBrief(ledger, {hubRoot: root})
  assert.equal(brief.running.main, 0)
  assert.equal(brief.backlog.pending_review, 0)
  assert.equal(brief.alerts.dead_letters, 0)
  assert.match(brief.text, /秘书简报/)
})

test('多维聚合准确性：剥离受管子任务、七分类失败、二审阻断聚类与避让双写防重复计数', t => {
  const root = makeFixture(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())
  const collab = new Collaboration(ledger, {root}, {})

  const now = new Date('2026-12-02T08:00:00.000Z')
  const recentIso = '2026-12-01T10:00:00.000Z'
  const oldIso = '2026-11-10T10:00:00.000Z'

  // 1) 主任务：3 个窗口内完成（1 个一次通过，2 个有返修），1 个窗口外不计入
  const tPass1 = ledger.create({title: '一次通过主单', description: 'ok', assignee: 'dsh'})
  const tRework1 = ledger.create({title: '返修主单A', description: 'a', assignee: 'codex'})
  const tRework2 = ledger.create({title: '返修主单B', description: 'b', assignee: 'codex'})
  const tOld = ledger.create({title: '窗口外历史单', description: 'old', assignee: 'dsh'})

  // 先配置协作与创建受管审查子任务，再将主任务置为已通过
  collab.configure(tRework1.id, {blind: false, review: true})
  const revJobId = ledger.tx(() => collab.createJob(ledger.task(tRework1.id), 'review', 1, '审查代码'))

  ledger.db.prepare("UPDATE tasks SET status='已通过',reject_count=0,created_at=?,updated_at=? WHERE id=?").run(recentIso, recentIso, tPass1.id)
  ledger.db.prepare("UPDATE tasks SET status='已通过',reject_count=1,review_note='缺少单元测试覆盖，请补齐回归测试',created_at=?,updated_at=? WHERE id=?").run(recentIso, recentIso, tRework1.id)
  ledger.db.prepare("UPDATE tasks SET status='已通过',reject_count=2,review_note='文档未同步更新 TASK_LIFECYCLE.md 与 Changelog',created_at=?,updated_at=? WHERE id=?").run(recentIso, recentIso, tRework2.id)
  ledger.db.prepare("UPDATE tasks SET status='已通过',reject_count=0,created_at=?,updated_at=? WHERE id=?").run(oldIso, oldIso, tOld.id)

  // 打回事件（同时验证去重不会把相同 task+note 重复记 2 次）
  ledger.db.prepare("INSERT INTO task_events(task_id,ts,actor,event,detail) VALUES(?,?,?,?,?)")
    .run(tRework1.id, recentIso, 'admin', '已打回', '缺少单元测试覆盖，请补齐回归测试')

  // 2) 受管协作子任务（codex-review 停留在待验收，不得污染主任务吞吐分母；但其 blockers 与失败需计入健康度）
  ledger.db.prepare("UPDATE tasks SET status='待验收',created_at=?,updated_at=? WHERE id=?").run(recentIso, recentIso, revJobId)
  const revWs = path.join(root, 'workspaces', revJobId)
  fs.mkdirSync(revWs, {recursive: true})
  fs.writeFileSync(path.join(revWs, 'REPLY.md'), JSON.stringify({
    blockers: [
      '缺少单元测试，未覆盖边界回归路径',
      '未核验源码即输出结论，请先读取源码'
    ],
    suggestions: ['命名可以更清晰']
  }))

  // 3) 写入 task_runs 与 task_failures（含受管审查通道失败）
  const run1 = randomUUID()
  const run2 = randomUUID()
  const run3 = randomUUID()
  const runRev = randomUUID()
  const insRun = ledger.db.prepare(`
    INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,outcome,tokens,actual_cost_usd,agent,launched_at,reserved_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  insRun.run(run1, tPass1.id, 'k1', 'settled', 'workbuddy', 'deepseek-v4.1-flash', 'complete', 12000, 0, 'dsh', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', '2026-12-01T10:02:00.000Z')
  insRun.run(run2, tRework1.id, 'k2', 'settled', 'workbuddy', 'deepseek-v4.1-flash', 'failed', 5000, 0, 'dsh', '2026-12-01T10:05:00.000Z', '2026-12-01T10:05:00.000Z', '2026-12-01T10:08:00.000Z')
  insRun.run(run3, tRework2.id, 'k3', 'settled', 'codex', 'gpt-6.2-sol', 'failed', 8000, 0.2, 'codex', '2026-12-01T10:10:00.000Z', '2026-12-01T10:10:00.000Z', '2026-12-01T10:15:00.000Z')
  insRun.run(runRev, revJobId, 'k4', 'settled', 'codex', 'gpt-6.2-sol', 'failed', 3000, 0.05, 'codex-review', '2026-12-01T10:20:00.000Z', '2026-12-01T10:20:00.000Z', '2026-12-01T10:21:00.000Z')

  const insFail = ledger.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)')
  insFail.run(tRework1.id, run2, 'quota', 'HTTP 429 rate limit', recentIso)
  insFail.run(tRework1.id, run2, 'quota', 'HTTP 429 rate limit again', recentIso)
  insFail.run(tRework2.id, run3, 'timeout', 'print timeout after 30m', recentIso)
  insFail.run(revJobId, runRev, 'quota', 'codex-review quota limited', recentIso)
  // 窗口外失败不计入
  insFail.run(tOld.id, null, 'infra', 'old socket reset', oldIso)

  // 4) 避让双写防双倍计数测试：同一天 workbuddy 写入 workbuddy/glm-5.3 与 workbuddy/*，应只计细粒度行
  recordRouteFailure(ledger.db, {provider: 'workbuddy', model: 'glm-5.3', status: 429, detail: '429 limit', now: new Date('2026-12-01T04:00:00.000Z')})
  recordRouteFailure(ledger.db, {provider: 'workbuddy', model: 'glm-5.3', status: 429, detail: '429 limit', now: new Date('2026-12-01T05:00:00.000Z')})
  recordRouteFailure(ledger.db, {provider: 'workbuddy', model: 'glm-5.3', status: 429, detail: '429 limit', now: new Date('2026-12-02T02:00:00.000Z')})
  // 仅通配行（无 model）回退计入
  recordRouteFailure(ledger.db, {provider: 'codearts', model: null, status: 429, detail: 'provider wide 429', now: new Date('2026-12-01T06:00:00.000Z')})

  // 验证数据库中确实存在双写行（workbuddy/glm-5.3 + workbuddy/*）
  const rawWbRows = ledger.db.prepare("SELECT scope_key, fail_count FROM model_daily_quarantine WHERE provider='workbuddy' AND day='2026-12-01'").all()
  assert.equal(rawWbRows.length, 2)

  const report = generateRsiReport(ledger, {hubRoot: root, days: 7, now})

  // 吞吐：严格主任务口径（3 完单，不含 revJobId 和窗口外 tOld）
  assert.equal(report.throughput.total_created, 3)
  assert.equal(report.throughput.completed_count, 3)
  assert.equal(report.throughput.first_pass_count, 1)
  assert.equal(report.throughput.first_pass_pct, 33.3)
  assert.equal(report.throughput.avg_rework_rounds, 1)
  assert.equal(report.throughput.managed_collab_jobs, 1)

  // 失败七分类：含受管审查通道共 4 次（3 quota + 1 timeout）
  assert.equal(report.failures.total, 4)
  assert.equal(report.failures.counts.quota, 3)
  assert.equal(report.failures.counts.timeout, 1)
  assert.equal(report.failures.counts.infra, 0)

  // 避让去重：workbuddy 2 天合计 3 次失败（不是 6 次！），codearts 1 次，总计 4 次
  assert.equal(report.quarantine_and_quota.total_quarantine_events, 4)
  assert.equal(report.quarantine_and_quota.banned_channel_days, 3)
  const wbHotspot = report.quarantine_and_quota.hotspots.find(h => h.scope_key === 'workbuddy/glm-5.3')
  assert.ok(wbHotspot)
  assert.equal(wbHotspot.total_fails, 3)
  assert.equal(wbHotspot.banned_days, 2)
  assert.equal(report.quarantine_and_quota.hotspots.some(h => h.scope_key === 'workbuddy/*'), false)
  assert.ok(report.quarantine_and_quota.hotspots.some(h => h.scope_key === 'codearts/*'))

  // 二审阻断与打回根因聚类
  assert.equal(report.review_and_rejects.review_runs, 1)
  assert.equal(report.review_and_rejects.total_blockers, 2)
  const missingTests = report.review_and_rejects.clusters.find(c => c.pattern === 'missing_tests')
  assert.ok(missingTests)
  assert.equal(missingTests.count, 2) // 1 review blocker + 1 deduplicated reject
  assert.equal(missingTests.review_blocker_count, 1)
  assert.equal(missingTests.reject_count, 1)

  // 应自动生成多条带 proposal_key 的改进建议
  const keys = report.proposals.map(p => p.proposal_key)
  assert.ok(keys.includes('rsi:route-quarantine:workbuddy'))
  assert.ok(keys.includes('rsi:failure-hotspot:quota'))
  assert.ok(keys.includes('rsi:root-cause:missing_tests'))
  assert.ok(keys.includes('rsi:rework-rate:low-fpy'))
  assert.ok(report.health_score < 80)

  // 纯函数防双写单元测试
  const aggCheck = aggregateQuarantineRows([
    {day: '2026-12-01', scope_key: 'p/m1', provider: 'p', model: 'm1', fail_count: 2, banned: 1, reason: 'r1'},
    {day: '2026-12-01', scope_key: 'p/*', provider: 'p', model: null, fail_count: 2, banned: 1, reason: 'r1'}
  ])
  assert.equal(aggCheck.total_quarantine_events, 2)
  assert.equal(aggCheck.banned_channel_days, 1)
})

test('createRsiProposalTask 治理边界、未完结幂等防重与终局后允许再立项', t => {
  const root = makeFixture(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 注入 3 次 timeout 触发提案 rsi:failure-hotspot:timeout
  const ts = new Date().toISOString()
  const baseTask = ledger.create({title: '样本任务', description: 'desc', assignee: 'dsh'})
  for (let i = 0; i < 3; i++) {
    ledger.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)')
      .run(baseTask.id, null, 'timeout', 'idle timeout', ts)
  }

  const first = createRsiProposalTask(ledger, {proposal_key: 'rsi:failure-hotspot:timeout'}, {actor: 'admin', hubRoot: root})
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  assert.equal(first.deduplicated, false)
  assert.equal(first.task.status, '待拆解')
  assert.equal(first.task.assignee, null)
  assert.equal(first.task.repository, path.resolve(root, '..'))
  assert.equal(first.task.spec.proposal_key, 'rsi:failure-hotspot:timeout')
  assert.equal(first.task.spec.origin, 'rsi_proposal')

  // 二次调用：未完结命中幂等去重
  const second = createRsiProposalTask(ledger, {proposal_key: 'rsi:failure-hotspot:timeout'}, {actor: 'admin', hubRoot: root})
  assert.equal(second.created, false)
  assert.equal(second.deduplicated, true)
  assert.equal(second.task.id, first.task.id)

  // RSI 报告中应自动标注 existing_task_id
  const rep = generateRsiReport(ledger, {hubRoot: root})
  const prop = rep.proposals.find(p => p.proposal_key === 'rsi:failure-hotspot:timeout')
  assert.equal(prop.existing_task_id, first.task.id)
  assert.equal(prop.existing_task_status, '待拆解')

  // 原任务进入终局「已通过」后，允许再次立项
  ledger.db.prepare("UPDATE tasks SET status='已通过' WHERE id=?").run(first.task.id)
  const third = createRsiProposalTask(ledger, {proposal_key: 'rsi:failure-hotspot:timeout'}, {actor: 'dot', hubRoot: root})
  assert.equal(third.created, true)
  assert.equal(third.deduplicated, false)
  assert.notEqual(third.task.id, first.task.id)
  assert.equal(third.task.created_by, 'dot')
})

test('秘书简报生成与飞书通道未配置/失败/成功三种场景安全降级', async t => {
  const root = makeFixture(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 1) 未配置飞书：优雅降级，不抛错
  const unconf = await sendSecretaryBrief(ledger, {hubRoot: root, notify: true, sweepNotify: null, anomalyNotify: null})
  assert.equal(unconf.ok, true)
  assert.equal(unconf.notified, false)
  assert.equal(unconf.notify_status, 'unconfigured')
  assert.equal(unconf.feishu_configured, false)
  assert.match(unconf.brief.text, /秘书简报/)

  // 2) 配置飞书成功推送
  const sentTexts = []
  const okNotify = {
    notifyBrief: async (text, uuid) => { sentTexts.push({text, uuid}); return true }
  }
  const okRes = await sendSecretaryBrief(ledger, {hubRoot: root, notify: true, sweepNotify: okNotify})
  assert.equal(okRes.ok, true)
  assert.equal(okRes.notified, true)
  assert.equal(okRes.notify_status, 'ok')
  assert.equal(okRes.channel, 'sweep_feishu')
  assert.equal(sentTexts.length, 1)
  assert.match(sentTexts[0].text, /秘书简报/)

  // 3) 飞书推送异常：优雅降级为 failed，仍返回简报正文
  const failNotify = {
    notifyBrief: async () => { throw new Error('feishu timeout') }
  }
  const failRes = await sendSecretaryBrief(ledger, {hubRoot: root, notify: true, sweepNotify: failNotify})
  assert.equal(failRes.ok, true)
  assert.equal(failRes.notified, false)
  assert.equal(failRes.notify_status, 'failed')
  assert.match(failRes.error, /feishu timeout/)
  assert.ok(failRes.brief.text.length > 0)
})

test('Sweep 每日 16:00 巡检写入精简 RSI 摘要且 FeishuNotify 严守不含原始任务标题', async t => {
  const root = makeFixture(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 创建含敏感标识词的普通任务
  ledger.create({title: '绝密样例任务标题XYZ', description: 'd', assignee: 'codex'})
  const mockDispatcher = {
    routingAdvice: () => ({dsh: {route: null}, backend: {route: {provider: 'codex', model: 'gpt-6.2-sol'}}})
  }
  // 2026-12-01T08:00:00Z = 北京时间 2026-12-01 16:00
  const clock16 = new Date('2026-12-01T08:00:00.000Z')
  const sweep = new Sweep(ledger, mockDispatcher, {}, {clock: () => clock16})
  const sweepId = sweep.poll()
  assert.ok(sweepId)

  const latest = sweep.latest()
  assert.ok(latest.sweep.rsi_summary)
  assert.equal(latest.sweep.rsi_summary.health_score, 100)
  assert.ok(!latest.sweep.rsi_summary.text.includes('绝密样例'))

  const sent = []
  const fakeFetch = async (url, opts) => {
    if (url.includes('tenant_access_token')) return Response.json({code: 0, tenant_access_token: 'tok'})
    sent.push(JSON.parse(opts.body))
    return Response.json({code: 0, data: {message_id: 'm1'}})
  }
  const notifier = new FeishuNotify(ledger.db, 'ou_test_recipient_001', {
    request: fakeFetch,
    clock: () => 1000000,
    credentials: () => ({app_id: 'aid', app_secret: 'asec'})
  })
  assert.equal(await notifier.notify(latest.sweep), true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].content, /1 项派单建议/)
  assert.match(sent[0].content, /近7天自检：健康分 100/)
  assert.ok(!sent[0].content.includes('绝密样例'))

  // 同时验证 notifyBrief 通道
  assert.equal(await notifier.notifyBrief('测试简报内容', 'brief-uuid-1'), true)
  assert.equal(sent.length, 2)
  assert.match(sent[1].content, /测试简报内容/)
})

test('HTTP 端到端鉴权边界、ETag 304、dot-console.mjs 与 dot-mcp-server.mjs 全联通', {timeout: 20000}, async t => {
  const root = makeFixture(t)
  const sock = net.createServer()
  sock.listen(0, '127.0.0.1')
  await once(sock, 'listening')
  const {port} = sock.address()
  await new Promise(resolve => sock.close(resolve))

  const token = randomBytes(32).toString('hex')
  const ro = randomBytes(32).toString('hex')
  const cfg = {token, port, tailscaleIp: '', projectRoots: [root], phase2: {sweepEnabled: true, agyEnabled: false}}
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({token: ro}), {mode: 0o600})

  const l = new Ledger(root)
  const sample = l.create({title: 'HTTP RSI 样本任务', description: 'desc', assignee: 'dsh'})
  const ts = new Date().toISOString()
  for (let i = 0; i < 3; i++) {
    l.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)')
      .run(sample.id, null, 'gate', 'delivery_requires_diff 空交付门禁拦截 (#task-tree ask-question keyJson SK-leak123)', ts)
  }
  l.event(sample.id, 'admin', '已打回', '缺少单测且 #task-tree 渲染异常 SK-leak123')
  l.db.close()

  const serverEntry = fileURLToPath(new URL('../src/server.mjs', import.meta.url))
  let hubStderr = ''
  const hub = spawn(process.execPath, [serverEntry], {
    env: {...process.env, HUB_HOME: root},
    stdio: ['ignore', 'ignore', 'pipe']
  })
  hub.stderr.on('data', chunk => { hubStderr = (hubStderr + chunk.toString()).slice(-2000) })
  t.after(async () => {
    if (hub.exitCode === null && !hub.signalCode) {
      const closed = once(hub, 'close')
      hub.kill()
      await closed
    }
  })

  const base = `http://127.0.0.1:${port}`
  const api = async (p, {method = 'GET', key, origin, body, headers = {}} = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: {
        ...(key && {Authorization: `Bearer ${key}`}),
        ...(origin !== undefined && {Origin: origin}),
        ...(body !== undefined && {'Content-Type': 'application/json'}),
        ...headers
      },
      ...(body !== undefined && {body: JSON.stringify(body)})
    })
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    return {status: res.status, headers: res.headers, data}
  }

  let ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    ready = await api('/health', {key: token}).then(r => r.status === 200, () => false)
    if (!ready) await sleep(50)
  }
  assert.ok(ready, `测试 Hub 启动超时: ${hubStderr}`)

  // 1) GET /api/console/rsi 鉴权、参数校验、只读可用、ETag 304
  assert.equal((await api('/api/console/rsi')).status, 401)
  assert.equal((await api('/api/console/rsi?days=0', {key: ro})).status, 400)
  assert.equal((await api('/api/console/rsi?days=91', {key: ro})).status, 400)
  const r1 = await api('/api/console/rsi?days=7', {key: ro})
  assert.equal(r1.status, 200)
  assert.equal(r1.data.failures.counts.gate, 3)
  assert.equal(JSON.stringify(r1.data).includes('SK-leak123'), false)
  assert.match(JSON.stringify(r1.data), /#task-tree/)
  assert.ok(r1.data.proposals.some(p => p.proposal_key === 'rsi:failure-hotspot:gate'))
  const etag = r1.headers.get('etag')
  assert.ok(etag)
  const r304 = await api('/api/console/rsi?days=7', {key: ro, headers: {'If-None-Match': etag}})
  assert.equal(r304.status, 304)

  // 2) POST /api/console/rsi/create-task 鉴权与跨源边界 + 幂等防重
  const createPayload = {proposal_key: 'rsi:failure-hotspot:gate', days: 7}
  assert.equal((await api('/api/console/rsi/create-task', {method: 'POST', body: createPayload})).status, 401)
  assert.equal((await api('/api/console/rsi/create-task', {method: 'POST', key: ro, origin: base, body: createPayload})).status, 401)
  assert.equal((await api('/api/console/rsi/create-task', {method: 'POST', key: token, origin: 'http://evil.invalid', body: createPayload})).status, 403)

  const c1 = await api('/api/console/rsi/create-task', {method: 'POST', key: token, origin: base, body: createPayload})
  assert.equal(c1.status, 200)
  assert.equal(c1.data.created, true)
  assert.equal(c1.data.task.status, '待拆解')
  const c2 = await api('/api/console/rsi/create-task', {method: 'POST', key: token, origin: base, body: createPayload})
  assert.equal(c2.status, 200)
  assert.equal(c2.data.created, false)
  assert.equal(c2.data.deduplicated, true)
  assert.equal(c2.data.task.id, c1.data.task.id)

  // 3) GET/POST /api/console/secretary/brief 鉴权与飞书未配置安全降级
  assert.equal((await api('/api/console/secretary/brief')).status, 401)
  const bGet = await api('/api/console/secretary/brief', {key: ro})
  assert.equal(bGet.status, 200)
  assert.equal(bGet.data.ok, true)
  assert.equal(bGet.data.feishu_configured, false)
  assert.match(bGet.data.brief.text, /秘书简报/)

  const bPost = await api('/api/console/secretary/brief', {method: 'POST', key: token, origin: base, body: {notify: true}})
  assert.equal(bPost.status, 200)
  assert.equal(bPost.data.ok, true)
  assert.equal(bPost.data.notified, false)
  assert.equal(bPost.data.notify_status, 'unconfigured')

  // 4) dot-console.mjs CLI 命令联通（rsi / rsi-task / brief）
  const cliScript = fileURLToPath(new URL('../scripts/dot-console.mjs', import.meta.url))
  const cliEnv = {...process.env, HUB_HOME: root, AGENT_CONSOLE_URL: base, AGENT_CONSOLE_TOKEN: token}
  const rsiCliOut = JSON.parse(execFileSync(process.execPath, [cliScript, 'rsi', '14'], {env: cliEnv, encoding: 'utf8'}))
  assert.equal(rsiCliOut.window.days, 14)

  const rsiTaskCliOut = JSON.parse(execFileSync(process.execPath, [cliScript, 'rsi-task', JSON.stringify(createPayload)], {env: cliEnv, encoding: 'utf8'}))
  assert.equal(rsiTaskCliOut.deduplicated, true)
  assert.equal(rsiTaskCliOut.task.id, c1.data.task.id)

  const briefCliOut = JSON.parse(execFileSync(process.execPath, [cliScript, 'brief', 'notify'], {env: cliEnv, encoding: 'utf8'}))
  assert.equal(briefCliOut.notify_status, 'unconfigured')

  // 5) dot-mcp-server.mjs 工具联通
  const mcpRsi = await executeMcpTool('console_policy_and_admin', {operation: 'rsi_report', payload: {days: 7}}, {baseUrl: base, token})
  assert.equal(mcpRsi.window.days, 7)
  const mcpBrief = await executeMcpTool('console_policy_and_admin', {operation: 'secretary_brief', payload: {notify: true}}, {baseUrl: base, token})
  assert.equal(mcpBrief.notify_status, 'unconfigured')
})
