import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-audit-'))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  const l = new Ledger(root)
  t.after(() => { l.db.close(); fs.rmSync(root, {recursive: true, force: true}) })
  return l
}

test('审计账本：task_events 统一映射为审计字段，跨任务按序可读', t => {
  const l = fixture(t)
  const a = l.tx(() => l.create({title: '甲任务', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}))
  const b = l.tx(() => l.create({title: '乙任务', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}))
  const run = l.tx(() => l.begin(a.id))
  l.tx(() => l.finish(a.id, run.run_id, {amount: null, detail: '完成'}))
  const all = l.auditEvents()
  assert.ok(all.length >= 5)
  // 字段齐全且 action 与原事件名一致
  for (const e of all) {
    assert.equal(typeof e.id, 'number')
    assert.equal(e.time, e.ts)
    assert.equal(e.task, e.task_id)
    assert.equal(typeof e.actor, 'string')
    assert.equal(typeof e.action, 'string')
    assert.equal(typeof e.detail, 'string')
  }
  assert.deepEqual(all.map(e => e.id), [...all.map(e => e.id)].sort((x, y) => x - y))
  assert.ok(all.some(e => e.task_id === a.id && e.action === '创建'))
  assert.ok(all.some(e => e.task_id === a.id && e.action === '待验收'))
  assert.ok(all.some(e => e.task_id === b.id && e.action === '创建'))
  // 按任务过滤
  const onlyA = l.auditEvents({taskId: a.id})
  assert.ok(onlyA.length > 0 && onlyA.every(e => e.task_id === a.id))
  // since 过滤（未来时间 → 空）
  assert.equal(l.auditEvents({since: '2999-01-01T00:00:00.000Z'}).length, 0)
  // limit 生效
  assert.equal(l.auditEvents({limit: 2}).length, 2)
})

test('审计账本：既有 events(id) 消费形状不变', t => {
  const l = fixture(t)
  const a = l.tx(() => l.create({title: '甲任务', description: 'x', lead: 'dsh', assignee: 'dsh', acceptance_criteria: 'y'}))
  const evs = l.events(a.id)
  assert.ok(evs.length > 0)
  assert.equal(evs[0].event, '创建')
  assert.ok('task_id' in evs[0] && 'ts' in evs[0] && 'actor' in evs[0] && 'detail' in evs[0])
})
