import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {classifyFailure} from '../src/failure-taxonomy.mjs'

function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-breaker-'))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  const l = new Ledger(root)
  t.after(() => { l.db.close(); fs.rmSync(root, {recursive: true, force: true}) })
  const source = {snapshot: () => ({rows: [], providers: [], groups: []}), publicSnapshot: () => ({}), usage: () => []}
  const gateway = {issue: async () => ({id: 'k1', key: 'x'}), revoke: async () => {}}
  const executor = async ({beforeRequest} = {}) => { try { beforeRequest?.() } catch {} return {detail: '完成'} }
  const d = new Dispatcher(l, cfg, () => {}, {root, source, gateway, executor, dshHealth: () => true})
  d.recommend = () => ({candidates: [{provider: 'codearts', model: 'deepseek-v4.1-flash-1017', kind: 'free', token_limit: 1000, cost_limit_usd: 1}], code: null, traces: [], confirmations: []})
  return {root, l, d}
}
function makeTask(l, title = '任务') {
  return l.tx(() => l.create({title, description: '做事', lead: 'dsh', assignee: 'dsh', acceptance_criteria: '有回执'}))
}
function failRun(l, taskId, detail) {
  const run = l.tx(() => l.begin(taskId))
  return l.tx(() => l.finish(taskId, run.run_id, {amount: null, error: true, detail}))
}
function okRun(l, taskId) {
  const run = l.tx(() => l.begin(taskId))
  return l.tx(() => l.finish(taskId, run.run_id, {amount: null, detail: '完成'}))
}

test('失败分类：detail 文本归类到固定类别', () => {
  assert.equal(classifyFailure('空交付门禁拦截：零改动'), 'gate')
  assert.equal(classifyFailure('当前没有通过门禁的额度窗口'), 'quota')
  assert.equal(classifyFailure('上游返回 429 rate limit'), 'quota')
  assert.equal(classifyFailure('agy 登录态失效：authentication required，钥匙串不可用'), 'auth')
  assert.equal(classifyFailure('执行超时：idle 30 分钟无输出'), 'timeout')
  assert.equal(classifyFailure('连接失败：socket hang up / ECONNRESET'), 'infra')
  assert.equal(classifyFailure('spawn codex ENOENT'), 'infra')
  assert.equal(classifyFailure('模型输出不符合预期被打回'), 'executor')
  assert.equal(classifyFailure(''), 'unknown')
  assert.equal(classifyFailure(null), 'unknown')
})

test('失败分类记录：finish 失败结算写入 task_failures，成功不写', t => {
  const {l} = fixture(t)
  const a = makeTask(l, '甲')
  failRun(l, a.id, '连接失败：socket hang up')
  const rows = l.failures(a.id)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].category, 'infra')
  const b = makeTask(l, '乙')
  okRun(l, b.id)
  assert.equal(l.failures(b.id).length, 0)
  const c = makeTask(l, '丙')
  failRun(l, c.id, '额度窗口不足，等待恢复')
  assert.equal(l.failures(c.id)[0].category, 'quota')
  // 中断视图带最近失败分类
  const d2 = new Dispatcher(l, {}, () => {}, {root: '/tmp', source: {snapshot: () => ({}), usage: () => []}, gateway: {}, executor: async () => ({}), dshHealth: () => true})
  assert.equal(d2.interruption(l.task(a.id))?.category, 'infra')
})

test('断路器：开启后同池连续 infra 失败达阈值熔断，派发被拦并显示熔断等待', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {breaker: {enabled: true, threshold: 2, cooldownSeconds: 300}}})
  const a = makeTask(l, '甲')
  failRun(l, a.id, '连接失败：ECONNRESET')
  assert.equal(d.breakerState('dsh').state, 'closed')
  const b = makeTask(l, '乙')
  failRun(l, b.id, '进程退出：spawn 失败')
  const st = d.breakerState('dsh')
  assert.equal(st.state, 'open')
  assert.equal(st.failures, 2)
  assert.ok(l.events(b.id).some(e => e.event === '执行器熔断'))
  // 第三单派发被拦：回队 waiting_breaker，不真正启动
  const c = makeTask(l, '丙')
  const res = d.start(c.id)
  assert.equal(res.status, '已分派')
  const q = l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(c.id)
  assert.equal(q?.reason, 'waiting_breaker')
  assert.equal(d.view(l.task(c.id)).waiting_on, '执行器熔断')
  assert.equal(d.view(l.task(c.id)).waiting_reason, 'waiting_breaker')
  assert.equal(d.view(l.task(c.id)).recovery_mode, 'automatic')
  assert.ok(d.view(l.task(c.id)).allowed_actions.includes('cancel'))
  assert.equal(d.breakerStatus().find(x => x.pool === 'dsh').state, 'open')
})

test('P2：当前队列理由覆盖历史执行中断，并保留失败记录', t => {
  const {l, d} = fixture(t)
  const task = makeTask(l, '排队中的历史失败')
  failRun(l, task.id, '连接失败：socket hang up')
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'pool_busy'}))
  const view = d.view(l.task(task.id))
  assert.equal(view.waiting_on, '排队中')
  assert.equal(view.waiting_reason, 'pool_busy')
  assert.equal(view.recovery_mode, 'automatic_or_manual')
  assert.deepEqual(view.allowed_actions, ['pause', 'cancel'])
  assert.equal(l.failures(task.id).length, 1)
})

test('P2：非额度外部派单门禁更新队列为人工处理等待，而就绪线/死信等自清理门禁不重复塞回队列', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {readiness: {enforce: true}}})
  const task = makeTask(l, '认证门禁等待')
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'pool_busy'}))
  const origStart = d.start.bind(d)
  d.start = () => {
    throw Object.assign(new Error('Antigravity 登录态未就绪'), {status: 409, code: 'AGY_AUTH_UNREADY'})
  }
  await d.drainQueue()
  const row = l.db.prepare('SELECT reason,detail FROM dispatch_queue WHERE task_id=?').get(task.id)
  assert.equal(row.reason, 'waiting_manual')
  assert.match(row.detail, /登录态未就绪/)
  const view = d.view(l.task(task.id))
  assert.equal(view.waiting_on, '待人工确认')
  assert.equal(view.waiting_reason, 'waiting_manual')
  assert.ok(view.allowed_actions.includes('retry'))

  // Self-removed 409 (not_ready) must NOT be re-enqueued into dispatch_queue
  d.start = origStart
  const unready = l.tx(() => l.create({title: '缺验收标准', description: '仅说明', assignee: 'dsh'}))
  l.tx(() => d.enqueue(unready.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  assert.equal(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(unready.id), undefined)
  assert.equal(d.view(l.task(unready.id)).waiting_on, '未就绪')
})

test('P2：有具体模型约束的额度队列直接进入任务路线校验', async t => {
  const {l, d} = fixture(t)
  const task = makeTask(l, '指定模型额度等待')
  l.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?').run(JSON.stringify({manual_model: 'provider/model'}), task.id)
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'waiting_quota'}))
  d.recommend = () => ({candidates: [], code: 'BLOCKED_UNVERIFIED_QUOTA', traces: [], confirmations: []})
  let called = 0
  d.start = () => { called += 1; return {} }
  await d.drainQueue()
  assert.equal(called, 1)
})

test('断路器：冷却到期后半开试探，成功结算后闭合并落恢复事件', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {breaker: {enabled: true, threshold: 1, cooldownSeconds: 300}}})
  const a = makeTask(l, '甲')
  failRun(l, a.id, '认证失败：authentication required')
  assert.equal(d.breakerState('dsh').state, 'open')
  // 模拟冷却已过
  d.breakers.get('dsh').openedAt = Date.now() - 301_000
  assert.equal(d.breakerState('dsh').state, 'half-open')
  const b = makeTask(l, '乙')
  okRun(l, b.id)
  assert.equal(d.breakerState('dsh').state, 'closed')
  assert.equal(d.breakerState('dsh').failures, 0)
  assert.ok(l.events(b.id).some(e => e.event === '执行器熔断恢复'))
})

test('断路器：默认关闭时只记录分类、不计数不拦截', async t => {
  const {l, d} = fixture(t)
  for (const name of ['甲', '乙', '丙']) {
    const tk = makeTask(l, name)
    failRun(l, tk.id, '连接失败：socket hang up')
  }
  assert.equal(d.breakerState('dsh').enabled, false)
  assert.equal(d.breakerState('dsh').failures, 0)
  const c = makeTask(l, '丁')
  const started = d.start(c.id)
  assert.ok(started.run_id || started.status === '执行中')
  assert.equal(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(c.id), undefined)
  await Promise.race([d.jobs.get(c.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})
