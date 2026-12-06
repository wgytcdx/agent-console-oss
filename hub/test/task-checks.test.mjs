import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {worktree} from '../src/worktree.mjs'

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {encoding: 'utf8'}).trim()
}
function fixture(t, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-checks-'))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  const l = new Ledger(root)
  t.after(() => { l.db.close(); fs.rmSync(root, {recursive: true, force: true}) })
  const source = {snapshot: () => ({rows: [], providers: [], groups: []}), publicSnapshot: () => ({}), usage: () => []}
  const gateway = {issue: async () => ({id: 'k1', key: 'x'}), revoke: async () => {}}
  const d = new Dispatcher(l, cfg, () => {}, {root, source, gateway, executor: async () => ({detail: '完成'}), dshHealth: () => true})
  return {root, l, d}
}
function makeTask(l, extra = {}) {
  return l.tx(() => l.create({title: '任务', description: '做事', lead: 'dsh', assignee: 'dsh', acceptance_criteria: '有回执', ...extra}))
}
function settle(l, taskId, opts = {}) {
  const run = l.tx(() => l.begin(taskId))
  return l.tx(() => l.finish(taskId, run.run_id, {amount: null, ...opts}))
}
const byName = (checks, name) => checks.find(c => c.name === name)

test('checks：未结算时为未检，结算带产物后产物与运行转 pass', t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  let checks = d.taskChecks(l.task(task.id))
  assert.equal(byName(checks, '产物已提交').status, 'pending')
  assert.equal(byName(checks, '最近运行成功').status, 'pending')
  settle(l, task.id, {artifacts: ['outputs/report.md', 'inputs/brief.md']})
  checks = d.taskChecks(l.task(task.id))
  assert.equal(byName(checks, '产物已提交').status, 'pass')
  assert.equal(byName(checks, '最近运行成功').status, 'pass')
  const view = d.view(l.task(task.id))
  assert.deepEqual(view.checks_summary, {pass: 2, fail: 0, pending: 0})
})

test('checks：只展示不拦截——产物 check 为 fail 时人工验收仍可通过', t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  settle(l, task.id, {artifacts: []})
  const checks = d.taskChecks(l.task(task.id))
  assert.equal(byName(checks, '产物已提交').status, 'fail')
  d.review(task.id, 'approve', '人工确认可过', 'admin')
  assert.equal(l.task(task.id).status, '已通过')
})

test('checks：失败运行使「最近运行成功」为 fail', t => {
  const {l, d} = fixture(t)
  const task = makeTask(l)
  settle(l, task.id, {error: true, detail: '连接失败'})
  assert.equal(byName(d.taskChecks(l.task(task.id)), '最近运行成功').status, 'fail')
})

test('checks：spec.required_artifacts 逐项核对缺项', t => {
  const {l, d} = fixture(t)
  const task = makeTask(l, {spec: {required_artifacts: ['outputs/a.md', 'outputs/b.md']}})
  settle(l, task.id, {artifacts: ['outputs/a.md']})
  let check = byName(d.taskChecks(l.task(task.id)), '指定产物存在')
  assert.equal(check.status, 'fail')
  assert.match(check.detail, /outputs\/b\.md/)
  const task2 = makeTask(l, {spec: {required_artifacts: ['outputs/a.md']}})
  settle(l, task2.id, {artifacts: ['outputs/a.md']})
  check = byName(d.taskChecks(l.task(task2.id)), '指定产物存在')
  assert.equal(check.status, 'pass')
})

test('checks：改动非空与空交付门禁同判定（真实 worktree）', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-checks-git-'))
  t.after(() => fs.rmSync(base, {recursive: true, force: true}))
  const repo = path.join(base, 'repo')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t')
  git(repo, 'config', 'user.name', 't')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'init')
  const hubRoot = path.join(base, 'hub')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  const l = new Ledger(hubRoot)
  t.after(() => l.db.close())
  const source = {snapshot: () => ({rows: [], providers: [], groups: []}), publicSnapshot: () => ({}), usage: () => []}
  const mk = () => l.tx(() => l.create({title: '实施任务', description: '改代码', lead: 'dsh', assignee: 'codex', acceptance_criteria: 'x', repository: repo, spec: {delivery_requires_diff: true}}))
  // 零改动结算（未装 Dispatcher 时无门禁拦截，模拟历史任务）→ check fail
  const t1 = mk()
  const ws1 = path.join(hubRoot, 'workspaces', t1.id)
  fs.mkdirSync(ws1, {recursive: true})
  const wt1 = worktree(l.task(t1.id), ws1)
  l.db.prepare('UPDATE tasks SET worktree_path=? WHERE id=?').run(wt1, t1.id)
  settle(l, t1.id, {artifacts: ['repository/a.txt']})
  const d = new Dispatcher(l, {}, () => {}, {root: hubRoot, source, gateway: {}, executor: async () => ({}), dshHealth: () => true})
  assert.equal(byName(d.taskChecks(l.task(t1.id)), '改动非空').status, 'fail')
  // 有改动 → pass
  const t2 = mk()
  const ws2 = path.join(hubRoot, 'workspaces', t2.id)
  fs.mkdirSync(ws2, {recursive: true})
  const wt2 = worktree(l.task(t2.id), ws2)
  l.db.prepare('UPDATE tasks SET worktree_path=? WHERE id=?').run(wt2, t2.id)
  fs.writeFileSync(path.join(wt2, 'a.txt'), 'changed\n')
  const run2 = l.tx(() => l.begin(t2.id))
  l.tx(() => l.finish(t2.id, run2.run_id, {amount: null, artifacts: ['repository/a.txt']}))
  assert.equal(l.task(t2.id).status, '待验收')
  assert.equal(byName(d.taskChecks(l.task(t2.id)), '改动非空').status, 'pass')
})
