import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

// 冒烟门禁（合并/发布前必跑）：只验现有主链路的连通性——最简输入输出
// 各跑通一遍，不验业务深度。任一链路不通即本文件失败、门禁非零退出。
// 入口：仓库根目录 node hub/scripts/smoke-gate.mjs，或 hub/ 下 npm run smoke。

function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-smoke-'))
  // 与基线 fixture（phase1）及生产根目录布局（config ensureDirs）一致：
  // execute() 要往 logs/ 写日志，缺目录会让运行以 ENOENT 中断退回已分派
  for (const dir of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(root, dir), {recursive: true})
  const l = new Ledger(root)
  t.after(() => { l.db.close(); fs.rmSync(root, {recursive: true, force: true}) })
  const source = {snapshot: () => ({rows: [], providers: [], groups: []}), publicSnapshot: () => ({}), usage: () => []}
  const gateway = {issue: async () => ({id: 'k1', key: 'x'}), revoke: async () => {}}
  const executor = async ({beforeRequest} = {}) => { try { beforeRequest?.() } catch {} return {detail: '完成'} }
  const d = new Dispatcher(l, cfg, () => {}, {root, source, gateway, executor, dshHealth: () => true})
  const okRecommend = () => ({candidates: [{provider: 'codearts', model: 'deepseek-v4.1-flash-1017', kind: 'free', token_limit: 1000, cost_limit_usd: 1}], code: null, traces: [], confirmations: []})
  d.recommend = okRecommend
  return {root, l, d, okRecommend}
}
function makeTask(l, title = '冒烟任务') {
  return l.tx(() => l.create({title, description: '做事', lead: 'dsh', assignee: 'dsh', acceptance_criteria: '有回执'}))
}
async function awaitJob(d, id) {
  await Promise.race([d.jobs.get(id)?.done ?? Promise.resolve(), new Promise(r => setTimeout(r, 8000))])
}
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

test('冒烟1：任务全生命周期 创建→分派→派发→执行→结算→验收', async t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  assert.equal(task.status, '已分派')
  const started = d.start(task.id)
  assert.ok(started.run_id)
  assert.equal(l.task(task.id).status, '执行中')
  await awaitJob(d, task.id)
  assert.equal(l.task(task.id).status, '待验收')
  d.review(task.id, 'approve', '冒烟验收通过', 'smoke')
  assert.equal(l.task(task.id).status, '已通过')
})

test('冒烟2：拆分扇出 父任务拆成子任务且父子关系成立', t => {
  const {l, d} = fixture(t)
  const parent = makeTask(l, '冒烟父任务')
  // 拆分是 Ledger 的既有 API（Dispatcher 无 split 方法）
  l.split(parent.id, [
    {title: '子任务一', description: 'x', assignee: 'dsh', acceptance_criteria: 'y'},
    {title: '子任务二', description: 'x', assignee: 'dsh', acceptance_criteria: 'y'}
  ], 'admin')
  const children = l.children(parent.id)
  assert.equal(children.length, 2)
  // children() 是既有窄投影（仅 id/status），父子关系另走 db 直查核对
  assert.ok(children.every(c => c.status === '已分派'))
  assert.ok(children.every(c => l.db.prepare('SELECT parent_id FROM tasks WHERE id=?').get(c.id).parent_id === parent.id))
})

test('冒烟3：额度门禁 无可用路线时拦截、恢复后放行', async t => {
  const {l, d, okRecommend} = fixture(t)
  const task = makeTask(l)
  d.recommend = () => ({candidates: [], code: 'BLOCKED_UNVERIFIED_QUOTA', traces: [], confirmations: []})
  let blocked = null
  try { d.start(task.id) } catch (e) { blocked = e }
  assert.ok(blocked, '无可用路线时派发应被门禁拦截')
  assert.ok(blocked.code === 'BLOCKED_UNVERIFIED_QUOTA' || blocked.status === 409)
  assert.equal(l.task(task.id).status, '已分派')
  d.recommend = okRecommend
  const started = d.start(task.id)
  assert.ok(started.run_id)
  await awaitJob(d, task.id)
})

test('冒烟4：派发队列 入队后 drainQueue 派发，池满时其余留在队列', async t => {
  const {l, d} = fixture(t, {quotaPolicy: {poolConcurrency: {dsh: 1}}})
  // 慢执行器：让派发后的中间状态（执行中/排队中）可稳定断言，
  // 否则即时完成的 mock 执行会让任务在断言前就结算到待验收
  d.executors.dsh = async () => { await new Promise(r => setTimeout(r, 300)); return {detail: '完成'} }
  const a = makeTask(l, '队列甲')
  const b = makeTask(l, '队列乙')
  l.tx(() => d.enqueue(a.id, {pool: 'dsh', reason: 'pool_busy'}))
  l.tx(() => d.enqueue(b.id, {pool: 'dsh', reason: 'pool_busy'}))
  await d.drainQueue()
  assert.equal(l.task(a.id).status, '执行中')
  assert.equal(l.task(b.id).status, '已分派')
  assert.ok(l.db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(b.id))
  await awaitAllJobs(d, [a.id, b.id])
})
