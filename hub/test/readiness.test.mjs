import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ready-'))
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
const hasEvent = (l, id, name) => l.events(id).some(e => e.event === name)

test('就绪线：spec.require_ready 的任务缺验收标准与目标说明时派发被拦截并落事件', async t => {
  const {l, d} = fixture(t)
  const task = l.tx(() => l.create({title: '材料不全的任务', lead: 'dsh', assignee: 'dsh', spec: {require_ready: true}}))
  assert.deepEqual(d.readinessIssues(l.task(task.id)), ['目标说明', '验收标准'])
  assert.throws(() => d.start(task.id), e => e.code === 'not_ready' && /验收标准/.test(e.message))
  assert.equal(l.task(task.id).status, '已分派')
  const ev = l.events(task.id).find(e => e.event === '就绪线拦截')
  assert.ok(ev && /目标说明/.test(ev.detail) && /验收标准/.test(ev.detail))
  const view = d.view(l.task(task.id))
  assert.equal(view.waiting_on, '未就绪')
  assert.equal(view.readiness.ready, false)
  assert.equal(view.readiness.enforced, true)
})

test('就绪线：材料齐全的 require_ready 任务正常派发', async t => {
  const {l, d} = fixture(t)
  const task = l.tx(() => l.create({title: '材料齐全', description: '把事情做完', lead: 'dsh', assignee: 'dsh', acceptance_criteria: '有回执', spec: {require_ready: true}}))
  const started = d.start(task.id)
  assert.ok(started.run_id || started.status === '执行中')
  assert.equal(hasEvent(l, task.id, '就绪线拦截'), false)
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})

test('就绪线：全局 policy.readiness.enforce 开启后无标记任务同样受检', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {readiness: {enforce: true}}})
  const task = l.tx(() => l.create({title: '缺验收标准', description: '目标写了', lead: 'dsh', assignee: 'dsh'}))
  assert.deepEqual(d.readinessIssues(l.task(task.id)), ['验收标准'])
  assert.throws(() => d.start(task.id), e => e.code === 'not_ready')
  assert.equal(hasEvent(l, task.id, '就绪线拦截'), true)
})

test('就绪线：默认关闭时既有派发行为不变（不拦截、不落事件）', async t => {
  const {l, d} = fixture(t)
  const task = l.tx(() => l.create({title: '普通任务', lead: 'dsh', assignee: 'dsh'}))
  const started = d.start(task.id)
  assert.ok(started.run_id || started.status === '执行中')
  assert.equal(hasEvent(l, task.id, '就绪线拦截'), false)
  const view = d.view(l.task(task.id))
  assert.equal(view.readiness.enforced, false)
  assert.equal(view.readiness.ready, false)
  await Promise.race([d.jobs.get(task.id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 3000))])
})

test('就绪线：未分派任务的缺项包含执行人', t => {
  const {l, d} = fixture(t)
  const task = l.tx(() => l.create({title: '待分派任务', lead: 'dsh'}))
  assert.ok(d.readinessIssues(l.task(task.id)).includes('执行人'))
})
