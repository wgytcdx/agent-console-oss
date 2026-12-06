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

test('空交付门禁：finish 结算钩子拦截时退回已分派、放行时正常进待验收', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gate-'))
  fs.mkdirSync(path.join(dir, 'data'))
  const l = new Ledger(dir)
  t.after(() => { l.db.close(); fs.rmSync(dir, {recursive: true, force: true}) })
  const task = l.tx(() => l.create({title: '实施类任务', lead: 'alice', acceptance_criteria: '有改动', assignee: 'codex', delivery_requires_diff: true}))
  assert.equal(l.task(task.id).spec.delivery_requires_diff, true)
  // 钩子判定空交付 → 拦截：状态退回已分派，产物只保留 inputs/
  l.deliveryGate = () => '空交付门禁拦截：测试零改动'
  let run = l.tx(() => l.begin(task.id))
  const blocked = l.tx(() => l.finish(task.id, run.run_id, {artifacts: ['outputs/report.md', 'inputs/brief.md']}))
  assert.equal(blocked.status, '已分派')
  assert.deepEqual(blocked.artifacts, ['inputs/brief.md'])
  // 钩子放行 → 正常进待验收
  l.deliveryGate = () => null
  run = l.tx(() => l.begin(task.id))
  const ok = l.tx(() => l.finish(task.id, run.run_id, {artifacts: ['repository/src/a.mjs']}))
  assert.equal(ok.status, '待验收')
  // 未注入钩子（默认）→ 行为不变
  const plain = l.tx(() => l.create({title: '普通任务', lead: 'alice', acceptance_criteria: 'x', assignee: 'codex'}))
  delete l.deliveryGate
  run = l.tx(() => l.begin(plain.id))
  const done = l.tx(() => l.finish(plain.id, run.run_id, {}))
  assert.equal(done.status, '待验收')
})

test('emptyDeliveryBlock：真实 worktree 零改动拦截、未提交与已提交改动均放行', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-gate-git-'))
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
  const task = l.tx(() => l.create({title: '实施类任务', lead: 'alice', acceptance_criteria: 'x', assignee: 'codex', repository: repo, spec: {delivery_requires_diff: true}}))
  const ws = path.join(hubRoot, 'workspaces', task.id)
  fs.mkdirSync(ws, {recursive: true})
  const wt = worktree(l.task(task.id), ws)
  const fakeThis = {ledger: l, root: hubRoot}
  const gate = tk => Dispatcher.prototype.emptyDeliveryBlock.call(fakeThis, tk)
  const tObj = {...l.task(task.id), worktree_path: wt}
  // 零改动 → 拦截
  assert.match(gate(tObj), /空交付门禁拦截/)
  // 未提交改动 → 放行
  fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n')
  assert.equal(gate(tObj), null)
  // 已提交改动 → 仍放行（diff 相对任务基线，而非当前 HEAD）
  git(wt, 'add', '.')
  git(wt, 'commit', '-qm', 'change')
  assert.equal(gate(tObj), null)
  // 未跟踪新文件 → 放行
  fs.writeFileSync(path.join(wt, 'b.txt'), 'new\n')
  assert.equal(gate(tObj), null)
  // 未开启标记的任务 → 不拦截
  assert.equal(gate({...tObj, spec: {}}), null)
})
