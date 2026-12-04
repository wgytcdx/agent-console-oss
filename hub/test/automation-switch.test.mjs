import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {loadQuotaPolicy} from '../src/quota-policy.mjs'

function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-auto-'))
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
function makeTask(l, extra = {}) {
  return l.tx(() => l.create({title: '任务', description: '做事', lead: 'dsh', assignee: 'dsh', acceptance_criteria: '有回执', ...extra}))
}

test('自动化总闸：policy 默认三路全开，内联配置可单独关一路', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-auto-pol-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  assert.deepEqual(loadQuotaPolicy(root, {}).automation, {dispatch: true, autoApprove: true, autoPublish: true})
  const p = loadQuotaPolicy(root, {quotaPolicy: {automation: {autoPublish: false}}})
  assert.equal(p.automation.autoPublish, false)
  assert.equal(p.automation.dispatch, true)
})

test('自动化总闸：dispatch=false 时 drainQueue 不自动派发，手动 start 不受影响', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {automation: {dispatch: false}}})
  const task = makeTask(l)
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  assert.equal(l.task(task.id).status, '已分派')
  assert.ok(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(task.id))
  const started = d.start(task.id)
  assert.ok(started.run_id || started.status === '执行中')
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})

test('自动化总闸：dispatch 默认开时 drainQueue 正常派发（对照）', async t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  l.tx(() => d.enqueue(task.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  // 已被派发：队列行消费掉（对照 dispatch=false 时任务留在队列、状态不动）。
  // 不断言派发瞬间的中间状态——执行经 start() 推进，mock 执行即时完成会直接结算。
  assert.equal(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(task.id), undefined)
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
  assert.equal(l.task(task.id).status, '待验收')
})

test('自动化总闸：autoApprove=false 时流水线不自动验收，落拦截事件等手动', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {automation: {autoApprove: false}}})
  const task = makeTask(l, {auto_approve: true})
  const run = l.tx(() => l.begin(task.id))
  l.tx(() => l.finish(task.id, run.run_id, {amount: null, detail: '完成'}))
  assert.equal(l.task(task.id).status, '待验收')
  await d.afterSettled(task.id)
  assert.equal(l.task(task.id).status, '待验收')
  assert.ok(l.events(task.id).some(e => e.event === '自动化总闸拦截'))
  // 手动验收不受影响
  d.review(task.id, 'approve', '手动验收', 'admin')
  assert.equal(l.task(task.id).status, '已通过')
})

test('自动化总闸：autoApprove 默认开时自动验收照常（对照）', async t => {
  const {l, d} = fixture(t)
  const task = makeTask(l, {auto_approve: true})
  const run = l.tx(() => l.begin(task.id))
  l.tx(() => l.finish(task.id, run.run_id, {amount: null, detail: '完成'}))
  await d.afterSettled(task.id)
  assert.equal(l.task(task.id).status, '已通过')
})
