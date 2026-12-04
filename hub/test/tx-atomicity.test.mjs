import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'

test('ledger 事务下沉：create/split 自带事务、tx 可重入、异常整体回滚', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tx-'))
  fs.mkdirSync(path.join(dir, 'data'))
  const l = new Ledger(dir)
  t.after(() => { l.db.close(); fs.rmSync(dir, {recursive: true, force: true}) })
  const data = {title: '样例', lead: 'alice', acceptance_criteria: '有结果', assignee: 'alice'}
  // 不包事务直接 create：自带事务，正常落盘
  const a = l.create(data)
  assert.equal(l.task(a.id).title, '样例')
  // 在外层 tx 内 create/split：可重入，不报嵌套事务错
  const p = l.tx(() => l.create(data))
  l.tx(() => l.split(p.id, [data, data], 'alice'))
  assert.equal(l.children(p.id).length, 2)
  // 外层事务中途抛错：其中的 create 整体回滚，不留孤儿任务
  let orphanId = null
  assert.throws(() => l.tx(() => {
    orphanId = l.create(data).id
    throw new Error('模拟中途失败')
  }), /模拟中途失败/)
  assert.throws(() => l.task(orphanId), /找不到任务/)
})
