import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {createJarvisRuntime} from '../src/jarvis/index.mjs'

function makeEnv(t, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-convid-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'jarvis-convid-epoch',
    signingSecret: 'jarvis-convid-signing-secret-2026',
    reconcileOrphansOnBoot: false,
    ...opts
  })
  t.after(() => {
    try { runtime.ws.closeForRestart() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, db, runtime}
}

async function sampleRoute(runtime, prompt) {
  const routed = await runtime.router.route({prompt})
  assert.equal(routed.ok, true)
  return routed
}

test('createTask and createRunningTaskFast assign stable conv-<task_id> immediately when conversation_id is omitted', async t => {
  const {runtime} = makeEnv(t)
  const emitted = []
  const origOnEvent = runtime.jarvisLedger.onEvent
  runtime.jarvisLedger.onEvent = frame => {
    emitted.push(frame)
    origOnEvent?.(frame)
  }

  // Standard createTask (Android attachment flow omits conversation_id)
  const {task: created} = runtime.jarvisLedger.createTask({
    prompt: '请分析这份客户纪要',
    sourceSurface: 'android',
    externalConversationId: null
  })
  assert.equal(created.external_conversation_id, `conv-${created.task_id}`)
  const createdFrame = emitted.find(f => f.task_id === created.task_id && f.event_type === 'task.created')
  assert.ok(createdFrame)
  assert.equal(createdFrame.payload.task.external_conversation_id, `conv-${created.task_id}`)

  // Fast-lane createRunningTaskFast (Android plain text prompt omits conversation_id)
  const routed = await sampleRoute(runtime, '你好')
  const {task: fast} = runtime.jarvisLedger.createRunningTaskFast({
    prompt: '你好',
    sourceSurface: 'android',
    externalConversationId: null,
    routingDecision: routed.routing_decision,
    executorRef: routed.executor_ref
  })
  assert.equal(fast.external_conversation_id, `conv-${fast.task_id}`)
  const fastFrame = emitted.find(f => f.task_id === fast.task_id && f.event_type === 'task.running')
  assert.ok(fastFrame)
  assert.equal(fastFrame.payload.task.external_conversation_id, `conv-${fast.task_id}`)
})

test('getConversationDetail resolves legacy/drifted task_id alias to canonical external_conversation_id and returns all turns', async t => {
  const {runtime} = makeEnv(t)
  const route1 = await sampleRoute(runtime, '你好')

  const {task: t1} = runtime.jarvisLedger.createTask({
    prompt: '第一轮：帮我整理合同要点',
    sourceSurface: 'android',
    externalConversationId: null
  })
  const canonicalConvId = t1.external_conversation_id
  assert.equal(canonicalConvId, `conv-${t1.task_id}`)

  runtime.jarvisLedger.transitionTask(t1.task_id, {
    toStatus: 'routed',
    routingDecision: route1.routing_decision,
    executorRef: route1.executor_ref,
    progressStep: '已路由'
  })
  runtime.jarvisLedger.transitionTask(t1.task_id, {
    toStatus: 'running',
    progressStep: '执行中'
  })
  runtime.jarvisLedger.transitionTask(t1.task_id, {
    toStatus: 'completed',
    progressStep: '已完成',
    progressPercent: 100,
    finalResult: {summary_markdown: '合同要点整理完成', artifacts: [], comparison_matrix: null, reversible_snapshot_id: null}
  })

  const {task: t2} = runtime.jarvisLedger.createTask({
    prompt: '第二轮：补充风险点',
    sourceSurface: 'android',
    externalConversationId: canonicalConvId
  })
  runtime.jarvisLedger.transitionTask(t2.task_id, {
    toStatus: 'routed',
    routingDecision: route1.routing_decision,
    executorRef: route1.executor_ref
  })
  runtime.jarvisLedger.transitionTask(t2.task_id, {toStatus: 'running'})
  runtime.jarvisLedger.transitionTask(t2.task_id, {
    toStatus: 'completed',
    progressStep: '已完成',
    progressPercent: 100,
    finalResult: {summary_markdown: '已补充三条风险点', artifacts: [], comparison_matrix: null, reversible_snapshot_id: null}
  })

  // Querying by legacy ghost alias `t1.task_id` must resolve to canonical `conv-<task_id>` with BOTH turns!
  const detail = runtime.service.getConversationDetail(t1.task_id)
  assert.equal(detail.conversation_id, canonicalConvId)
  assert.equal(detail.requested_conversation_id, t1.task_id)
  assert.equal(detail.turns.length, 2)
  assert.deepEqual(detail.turns.map(x => x.task_id), [t1.task_id, t2.task_id])
})

test('stale non-executing routed draft is projected as cancelled in both /conversations and /conversations/:id, and reconciled safely', async t => {
  let fakeNow = Date.parse('2026-12-11T06:10:00Z')
  const {runtime} = makeEnv(t, {nowFn: () => fakeNow})
  const route = await sampleRoute(runtime, '你好')

  // Old abandoned Android attachment draft (> 2 min old)
  const {task: staleDraft} = runtime.jarvisLedger.createTask({
    prompt: '【客户群跟进纪要】上传附件中途断开',
    sourceSurface: 'android',
    externalConversationId: null,
    nowMs: fakeNow
  })
  runtime.jarvisLedger.transitionTask(staleDraft.task_id, {
    toStatus: 'routed',
    routingDecision: route.routing_decision,
    executorRef: route.executor_ref,
    progressStep: '等待附件上传',
    nowMs: fakeNow
  })

  // Advance clock by 5 minutes, then create a fresh active attachment draft (10s old)
  fakeNow += 5 * 60 * 1000
  const {task: freshDraft} = runtime.jarvisLedger.createTask({
    prompt: '刚刚发起的附件上传任务',
    sourceSurface: 'android',
    externalConversationId: null,
    nowMs: fakeNow
  })
  runtime.jarvisLedger.transitionTask(freshDraft.task_id, {
    toStatus: 'routed',
    routingDecision: route.routing_decision,
    executorRef: route.executor_ref,
    progressStep: '等待附件上传',
    nowMs: fakeNow
  })

  fakeNow += 10 * 1000

  // Compact list projects staleDraft as cancelled (not running / 回复中)
  const compact = runtime.service.getCompactConversations({limit: 20})
  const staleCompact = compact.conversations.find(c => c.latest_task_id === staleDraft.task_id)
  assert.ok(staleCompact)
  assert.equal(staleCompact.status, 'cancelled')

  // Conversation detail ALSO projects staleDraft as cancelled (never reverts Mac/Web to 回复中)
  const staleDetail = runtime.service.getConversationDetail(staleDraft.external_conversation_id)
  assert.equal(staleDetail.turns.length, 1)
  assert.equal(staleDetail.turns[0].status, 'cancelled')

  // Fresh routed draft (< 2 min) is NOT killed by periodic reconcileOrphanedTasks
  const released = runtime.service.reconcileOrphanedTasks({
    reason: '草稿超时自动归档',
    cancelDraftCreated: false,
    nowMs: fakeNow
  })
  assert.deepEqual(released.map(x => x.task_id), [staleDraft.task_id])
  assert.equal(runtime.jarvisLedger.getTask(staleDraft.task_id).status, 'cancelled')
  assert.equal(runtime.jarvisLedger.getTask(freshDraft.task_id).status, 'routed')
})
