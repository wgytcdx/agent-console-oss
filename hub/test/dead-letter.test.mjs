import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dlq-'))
  // 与基线 fixture（phase1）及生产根目录布局一致：execute() 要往 logs/ 写日志
  for (const dir of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(root, dir), {recursive: true})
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
function failRun(l, taskId, detail = '连接失败') {
  const run = l.tx(() => l.begin(taskId))
  return l.tx(() => l.finish(taskId, run.run_id, {amount: null, error: true, detail}))
}
function okRun(l, taskId) {
  const run = l.tx(() => l.begin(taskId))
  return l.tx(() => l.finish(taskId, run.run_id, {amount: null, detail: '完成'}))
}
const DLQ_ON = {quotaPolicy: {deadLetter: {enabled: true, threshold: 3}}}
// 等待指定任务的在飞 job 全部结束（含结算后自动 drain 带起的后续任务），
// 避免测试结束后仍有异步活动打到已关闭的 fixture 库上
async function awaitAllJobs(d, ids) {
  let idle = 0
  for (let i = 0; i < 60 && idle < 3; i++) {
    const active = ids.filter(id => d.jobs.has(id))
    if (!active.length) { idle++; await new Promise(r => setTimeout(r, 100)); continue }
    idle = 0
    await Promise.all(active.map(id => Promise.race([d.jobs.get(id).done, new Promise(r => setTimeout(r, 3000))])))
  }
}

test('死信：连续失败达阈值移入死信、退出队列、派发被拦', t => {
  const {l, d} = fixture(t, DLQ_ON)
  const task = makeTask(l)
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'pool_busy'}))
  failRun(l, task.id)
  failRun(l, task.id)
  assert.equal(l.task(task.id).dead_lettered_at, null)
  failRun(l, task.id)
  const after = l.task(task.id)
  assert.ok(after.dead_lettered_at)
  assert.ok(l.events(task.id).some(e => e.event === '进入死信'))
  assert.equal(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(task.id), undefined)
  assert.deepEqual(l.deadLetters().map(x => x.id), [task.id])
  const view = d.view(after)
  assert.equal(view.waiting_on, '死信待重投')
  assert.equal(view.waiting_reason, 'dead_letter')
  assert.deepEqual(view.allowed_actions, ['requeue'])
  assert.throws(() => d.start(task.id), e => e.code === 'dead_lettered')
})

test('死信：人工重投清除标记、计数重新累计、可再派发', async t => {
  const {l, d} = fixture(t, DLQ_ON)
  const task = makeTask(l)
  failRun(l, task.id); failRun(l, task.id); failRun(l, task.id)
  assert.ok(l.task(task.id).dead_lettered_at)
  const view = d.requeueDeadLetter(task.id)
  assert.equal(view.dead_lettered_at, null)
  assert.equal(l.consecutiveFailures(task.id), 0)
  assert.ok(l.events(task.id).some(e => e.event === '死信重投'))
  assert.equal(l.deadLetters().length, 0)
  await new Promise(r => setTimeout(r, 50))
  assert.equal(l.task(task.id).dead_lettered_at, null)
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})

test('死信：成功结算重置连续失败计数', t => {
  const {l, d} = fixture(t, DLQ_ON)
  const task = makeTask(l)
  failRun(l, task.id); failRun(l, task.id)
  okRun(l, task.id)
  assert.equal(l.consecutiveFailures(task.id), 0)
  l.tx(() => l.review(task.id, 'reject', '打回重做', 'admin'))
  failRun(l, task.id); failRun(l, task.id)
  assert.equal(l.consecutiveFailures(task.id), 2)
  assert.equal(l.task(task.id).dead_lettered_at, null)
})

test('死信：默认关闭时连续失败不标记不拦截（只记录）', async t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  for (let i = 0; i < 6; i++) failRun(l, task.id)
  assert.equal(l.task(task.id).dead_lettered_at, null)
  assert.equal(l.consecutiveFailures(task.id), 6)
  const started = d.start(task.id)
  assert.ok(started.run_id || started.status === '执行中')
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})

test('公平排队：开启后按父任务轮转取单，扇出批次不占满并发位', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {fairQueue: {enabled: true}, poolConcurrency: {dsh: 2}}})
  // 慢执行器：让派发后的中间状态（执行中/排队中）可稳定断言
  d.executors.dsh = async () => { await new Promise(r => setTimeout(r, 300)); return {detail: '完成'} }
  const parent = makeTask(l, '父任务')
  const a1 = l.tx(() => l.create({title: 'A1', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}, 'admin', parent.id))
  const a2 = l.tx(() => l.create({title: 'A2', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}, 'admin', parent.id))
  const a3 = l.tx(() => l.create({title: 'A3', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}, 'admin', parent.id))
  const b = makeTask(l, '独立任务')
  for (const tk of [a1, a2, a3, b]) l.tx(() => d.enqueue(tk.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  assert.equal(l.task(a1.id).status, '执行中')
  assert.equal(l.task(b.id).status, '执行中')
  assert.equal(l.task(a2.id).status, '已分派')
  assert.equal(l.task(a3.id).status, '已分派')
  await awaitAllJobs(d, [a1.id, a2.id, a3.id, b.id])
})

test('公平排队：默认关闭保持 FIFO（对照）', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {poolConcurrency: {dsh: 2}}})
  // 慢执行器：让派发后的中间状态（执行中/排队中）可稳定断言
  d.executors.dsh = async () => { await new Promise(r => setTimeout(r, 300)); return {detail: '完成'} }
  const parent = makeTask(l, '父任务')
  const a1 = l.tx(() => l.create({title: 'A1', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}, 'admin', parent.id))
  const a2 = l.tx(() => l.create({title: 'A2', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}, 'admin', parent.id))
  const b = makeTask(l, '独立任务')
  for (const tk of [a1, a2, b]) l.tx(() => d.enqueue(tk.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  assert.equal(l.task(a1.id).status, '执行中')
  assert.equal(l.task(a2.id).status, '执行中')
  assert.equal(l.task(b.id).status, '已分派')
  await awaitAllJobs(d, [a1.id, a2.id, b.id])
})
