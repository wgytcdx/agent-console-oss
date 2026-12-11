import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  JarvisQuotaGuard,
  JarvisRouter,
  JsonRpcStdioDaemon,
  ScopedKeyPool,
  createJarvisRouter,
  createJarvisRuntime,
  deterministicClassifyIntent,
  evaluateCloudEgress,
  runMagpieImageGeneration,
  validateJarvisTaskInvariants
} from '../src/jarvis/index.mjs'
import {createThrottledEmitter, runJarvisAgentChatTurn} from '../src/jarvis/agent-chat-runner.mjs'
import {
  clearGatewayConfigCache,
  createLoopbackKeepAliveFetch,
  isLoopbackGatewayOpen,
  resolveGatewayBaseUrl,
  selectFastLaneCandidates
} from '../src/jarvis/fast-lane-pool.mjs'

test('deterministicClassifyIntent & JarvisRouter prevent SVG/Mermaid from misrouting to bitmap image and assign fast/deep lanes cleanly', async () => {
  const router = new JarvisRouter()

  const svg1 = deterministicClassifyIntent('画一张鹈鹕骑单车的纯svg')
  assert.equal(svg1.taskType, 'content_generation')
  assert.equal(svg1.subIntent, 'visual_artifact')

  const svg2 = await router.route({prompt: '请画一张鹈鹕骑单车的svg'})
  assert.equal(svg2.ok, true)
  assert.notEqual(svg2.routing_decision.target_executor, 'image', 'SVG prompt MUST NOT route to bitmap image executor')
  assert.equal(svg2.execution_lane, 'fast')

  const mermaid = await router.route({prompt: '画一张微服务架构流程图 mermaid'})
  assert.equal(mermaid.ok, true)
  assert.notEqual(mermaid.routing_decision.target_executor, 'image')
  assert.equal(mermaid.execution_lane, 'fast')

  const poster = await router.route({prompt: '@image 画一张赛博朋克城市夜景海报'})
  assert.equal(poster.ok, true)
  assert.equal(poster.routing_decision.target_executor, 'image')
  assert.equal(poster.execution_lane, 'fast')

  const hello = await router.route({prompt: '你好'})
  assert.equal(hello.ok, true)
  assert.equal(hello.execution_lane, 'fast')

  const coding = await router.route({prompt: '@codex 帮我修 bug 并重构 ~/repo/App.swift 的状态同步'})
  assert.equal(coding.ok, true)
  assert.equal(coding.routing_decision.task_type, 'coding')
  assert.equal(coding.execution_lane, 'deep')

  const explicitDeep = await router.route({prompt: '@深度 帮我分析这个架构问题'})
  assert.equal(explicitDeep.ok, true)
  assert.equal(explicitDeep.execution_lane, 'deep')
})

test('ScopedKeyPool reuses cached Magpie scoped key with concurrency=4 across turns and revokes on close', async () => {
  let issueCount = 0
  const commands = []
  const revoked = []
  let nowMs = 1_700_000_000_000

  const fakeGateway = {
    issue: async (runId, spec, opts) => {
      issueCount += 1
      return {
        id: `abcdef123456000${issueCount}`,
        key: `sk-scoped-${issueCount}`,
        expiresAt: new Date(nowMs + (opts?.timeoutMs || 900_000)).toISOString()
      }
    },
    command: async (...args) => { commands.push(args); return 'ok' },
    revoke: async id => { revoked.push(id) }
  }

  const pool = new ScopedKeyPool({gateway: fakeGateway, ttlMs: 15 * 60_000, nowFn: () => nowMs})
  const route = {provider: 'antigravity', model: 'gemini-4-neon', account: 'acct-1', kind: 'magpie-http'}

  const first = await pool.acquire(route)
  const second = await pool.acquire(route)
  assert.equal(issueCount, 1, 'second acquire within TTL must reuse cached key')
  assert.equal(first.cached, false)
  assert.equal(second.cached, true)
  assert.equal(first.key, second.key)
  assert.deepEqual(commands, [['concurrency', 'abcdef1234560001', '4']])

  // Advance near expiry -> rotates key and revokes old one
  nowMs += 13 * 60_000
  const third = await pool.acquire(route)
  assert.equal(issueCount, 2)
  assert.equal(third.cached, false)
  assert.ok(revoked.includes('abcdef1234560001'))

  await pool.close()
  assert.ok(revoked.includes('abcdef1234560002'))
})

test('createThrottledEmitter emits O(1) append deltas with participant metadata and reconstructs full text losslessly', () => {
  const frames = []
  const emitter = createThrottledEmitter({
    taskId: 'jtask-delta-1',
    intervalMs: 0,
    participantId: 'side_a',
    participantRole: 'blind_side_a',
    participantExecutor: 'codex',
    onTransientEvent: f => frames.push(f)
  })

  let built = ''
  const chunk = '<path d="M10 10 L90 90" stroke="#333"/>\n'
  for (let i = 0; i < 40; i++) {
    built += chunk
    emitter.emit(built, '正在绘制矢量图形…')
  }
  emitter.flush()

  assert.ok(frames.length >= 20)
  // Verify reconstruction from delta/offset + O(N) total wire bytes
  let reconstructed = ''
  let totalWireChars = 0
  for (const f of frames) {
    assert.equal(f.participantId, 'side_a')
    assert.equal(f.participantExecutor, 'codex')
    totalWireChars += (f.delta || '').length + (f.partialReply || '').length
    if (f.isReset) {
      reconstructed = f.partialReply || f.delta || ''
    } else if (f.delta) {
      assert.equal(f.offset, reconstructed.length)
      reconstructed += f.delta
    }
  }
  assert.equal(reconstructed, built)
  assert.ok(totalWireChars < built.length * 2.2, `expected O(N) wire size, got ${totalWireChars} vs ${built.length}`)
})

test('Fast-Lane direct Magpie SSE takes priority over heavy native bridge for simple Q&A and skips heavy bridge completely', async t => {
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"你好！"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"秒回测试通过。"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })

  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-fl-gw-'))
  t.after(() => fs.rmSync(gwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(gwDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${mockMagpie.address().port}`}))

  let nativeCalled = 0
  const fakeDispatcher = {
    source: {directory: gwDir},
    recommend: () => ({candidates: [{kind: 'magpie-http', provider: 'auto', model: 'deepseek-v4.1-flash'}]}),
    gateway: {
      issue: async () => ({id: 'aabbccddeeff0011', key: 'sk-fast-1'}),
      command: async () => 'ok',
      revoke: async () => {}
    }
  }
  const pool = new ScopedKeyPool({gateway: fakeDispatcher.gateway})
  t.after(() => pool.close())

  const deltas = []
  const res = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-fast-1', original_prompt: '你好', routing_decision: {target_executor: 'dsh'}},
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    args: {execution_lane: 'fast'},
    hubDispatcher: fakeDispatcher,
    scopedKeyPool: pool,
    agentSessionManager: {runTurn: async () => { nativeCalled += 1; return {summary_markdown: 'heavy'} }},
    onTransientEvent: ev => deltas.push(ev)
  })

  assert.equal(nativeCalled, 0, 'Fast-Lane simple Q&A must not invoke heavy coding agent bridge')
  assert.equal(res.summary_markdown, '你好！秒回测试通过。')
  assert.ok(deltas.length >= 1)
})

test('runMagpieImageGeneration saves isolated regular PNG artifact and GET /jarvis/v1/conversations returns compact summaries', async t => {
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const dataUri = `data:image/png;base64,${pngBytes.toString('base64')}`

  const mockMagpie = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({
        choices: [{message: {content: `已生成图片：\n![img](${dataUri})`}}]
      }))
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-conv-api-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'test-epoch',
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    agentRunner: async ({task}) => ({summary_markdown: `回复：${task.original_prompt}`})
  })
  t.after(() => runtime.close())

  const created = await runtime.service.submitTask({
    prompt: '你好',
    conversationId: 'conv-compact-1'
  })
  await runtime.service.submitTask({
    prompt: '请生成鹈鹕骑单车的纯svg',
    conversationId: 'conv-compact-1'
  })

  const imgRes = await runMagpieImageGeneration({
    prompt: '赛博朋克海报',
    task: created.task,
    jarvisLedger: runtime.jarvisLedger,
    gatewayUrl: `http://127.0.0.1:${mockMagpie.address().port}`
  })
  assert.equal(imgRes.artifacts.length, 1)
  const fullImg = path.join(runtime.jarvisLedger.taskWorkspaceDir(created.task.task_id), imgRes.artifacts[0].storage_ref)
  assert.equal(fs.lstatSync(fullImg).nlink, 1)
  assert.deepEqual(fs.readFileSync(fullImg), pngBytes)

  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => ({})
  })
  const convRes = await handleRoute(
    {method: 'GET', headers: {}},
    {setHeader: () => {}},
    new URL('http://127.0.0.1/jarvis/v1/conversations')
  )
  assert.equal(convRes.total_conversations, 1)
  assert.equal(convRes.conversations[0].conversation_id, 'conv-compact-1')
  assert.equal(convRes.conversations[0].turn_count, 2)
  assert.equal(convRes.conversations[0].title, '请生成鹈鹕骑单车的纯svg')
})

test('P1-1 & P2-2: non-local dsh accurately discloses cloud egress + sensitive banner, @本地 stays 0-cloud, and reason_text includes channel lane transparency', async t => {
  const router = new JarvisRouter()
  const fakeApiKey = ['sk', 'test123456'].join('-')

  // 1. Normal Q&A routed to dsh with sensitive string MUST set will_send_to_cloud=true and show disclosure_banner
  const normalSensitive = await router.route({prompt: `我的api_key=${fakeApiKey} 这是什么格式`})
  assert.equal(normalSensitive.ok, true)
  assert.equal(normalSensitive.routing_decision.target_executor, 'dsh')
  assert.equal(normalSensitive.routing_decision.orchestration_mode, 'none')
  assert.equal(normalSensitive.execution_lane, 'fast')
  assert.equal(normalSensitive.routing_decision.cloud_egress_disclosure.will_send_to_cloud, true)
  assert.equal(normalSensitive.routing_decision.cloud_egress_disclosure.contains_sensitive_data, true)
  assert.match(normalSensitive.routing_decision.cloud_egress_disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)
  assert.ok(normalSensitive.routing_decision.reason_text.includes('极速直连通道'))

  // 2. @深度 routed to dsh MUST disclose cloud egress AND include explicit deep lane marker in reason_text
  const deepSensitive = await router.route({prompt: `@深度 我的api_key=${fakeApiKey} 这是什么格式`})
  assert.equal(deepSensitive.ok, true)
  assert.equal(deepSensitive.routing_decision.target_executor, 'dsh')
  assert.equal(deepSensitive.execution_lane, 'deep')
  assert.equal(deepSensitive.routing_decision.cloud_egress_disclosure.will_send_to_cloud, true)
  assert.equal(deepSensitive.routing_decision.cloud_egress_disclosure.contains_sensitive_data, true)
  assert.match(deepSensitive.routing_decision.cloud_egress_disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)
  assert.ok(deepSensitive.routing_decision.reason_text.includes('深度 Agent 通道'))
  assert.notEqual(deepSensitive.routing_decision.reason_text, normalSensitive.routing_decision.reason_text)

  // 3. Manual @dsh (NOT @本地) MUST also disclose cloud egress
  const manualDsh = await router.route({prompt: `@dsh 我的api_key=${fakeApiKey} 帮我解析`})
  assert.equal(manualDsh.ok, true)
  assert.equal(manualDsh.routing_decision.target_executor, 'dsh')
  assert.equal(manualDsh.routing_decision.orchestration_mode, 'target_agent')
  assert.equal(manualDsh.routing_decision.cloud_egress_disclosure.will_send_to_cloud, true)
  assert.match(manualDsh.routing_decision.cloud_egress_disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)

  // 4. @本地 MUST strictly stay will_send_to_cloud=false and disclosure_banner=null even with sensitive data
  const localPrivacy = await router.route({prompt: `@本地 我的api_key=${fakeApiKey} 这是什么格式`})
  assert.equal(localPrivacy.ok, true)
  assert.equal(localPrivacy.routing_decision.orchestration_mode, 'local')
  assert.equal(localPrivacy.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false)
  assert.equal(localPrivacy.routing_decision.cloud_egress_disclosure.contains_sensitive_data, true)
  assert.equal(localPrivacy.routing_decision.cloud_egress_disclosure.disclosure_banner, null)

  // 5. Truly local-only executors MUST remain will_send_to_cloud=false
  const quotaRead = await router.route({prompt: '查一下 Magpie 实时额度水位', actionParams: {capability_id: 'magpie.quota.read'}})
  assert.equal(quotaRead.routing_decision.target_executor, 'magpie-quota-executor')
  assert.equal(quotaRead.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false)

  const docSearch = await router.route({prompt: '搜索本地文档里的个人合同', actionParams: {capability_id: 'knowledge.docs_photos.search'}})
  assert.equal(docSearch.routing_decision.target_executor, 'knowledge-index-executor')
  assert.equal(docSearch.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false)
  assert.equal(docSearch.routing_decision.cloud_egress_disclosure.disclosure_banner, null)

  const directNonLocal = evaluateCloudEgress({
    prompt: `api_key=${fakeApiKey}`,
    targetExecutor: 'dsh',
    targetProvider: 'magpie/fast-lane',
    targetModel: 'auto/glm-5.3-flash',
    isCloudTarget: false,
    isLocalMode: false,
    orchestrationMode: 'none'
  })
  assert.equal(directNonLocal.disclosure.will_send_to_cloud, true)
  assert.match(directNonLocal.disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)

  // 6. Persisted task with @深度 passes strict frozen jarvis-v1 schema invariants (no extra properties)
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p1-p2-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'p1-p2-epoch',
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    agentRunner: async () => ({summary_markdown: 'ok'})
  })
  t.after(() => runtime.close())

  const deepTask = await runtime.service.submitTask({prompt: '@深度 对比事件循环机制'})
  const fastTask = await runtime.service.submitTask({prompt: '什么是事件循环'})
  assert.equal(validateJarvisTaskInvariants(deepTask.task).ok, true)
  assert.equal(validateJarvisTaskInvariants(fastTask.task).ok, true)
  assert.ok(deepTask.task.routing_decision.reason_text.includes('深度 Agent 通道'))
  assert.ok(fastTask.task.routing_decision.reason_text.includes('极速直连通道'))
  assert.notEqual(deepTask.task.routing_decision.reason_text, fastTask.task.routing_decision.reason_text)
})

test('P1-2: createThrottledEmitter abort cancellation and onTransientEvent terminal guard emit ZERO frames after cancel/completion', async t => {
  // 1. Unit test createThrottledEmitter with AbortSignal: pending 32ms timer MUST be cleared on abort
  const emitted = []
  const ac = new AbortController()
  const emitter = createThrottledEmitter({
    taskId: 'jtask-abort-timer',
    intervalMs: 40,
    signal: ac.signal,
    onTransientEvent: ev => emitted.push(ev)
  })
  emitter.emit('首段内容', '正在回复…')
  assert.equal(emitted.length, 1)
  emitter.emit('首段内容+待节流尾帧', '正在回复…')
  assert.equal(emitted.length, 1, 'second emit within 40ms window must arm delayed timer')
  ac.abort()
  await new Promise(r => setTimeout(r, 80))
  assert.equal(emitted.length, 1, 'aborted emitter MUST NOT fire delayed trailing frame')
  emitter.emit('取消后追加', '正在回复…')
  emitter.flush()
  assert.equal(emitted.length, 1, 'emit/flush after abort MUST be no-ops')

  // 2. Runtime-level guard: onTransientEvent MUST drop late streaming frames for cancelled/completed/failed tasks
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-cancel-guard-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  let capturedTransient = null
  let capturedTaskId = null
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'cancel-guard-epoch',
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    agentRunner: async ({task, onTransientEvent, signal}) => {
      capturedTransient = onTransientEvent
      capturedTaskId = task.task_id
      const em = createThrottledEmitter({taskId: task.task_id, intervalMs: 32, signal, onTransientEvent})
      em.emit('第一帧', '正在回复…')
      em.emit('第一帧+节流挂起尾帧', '正在回复…')
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 2000)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(Object.assign(new Error('cancelled'), {code: 'USER_CANCELLED'}))
        }, {once: true})
      })
      return {summary_markdown: 'done'}
    }
  })
  t.after(() => runtime.close())

  const broadcastFrames = []
  const origBroadcast = runtime.ws.broadcast
  const origTransient = runtime.ws.broadcastTransient
  runtime.ws.broadcast = frame => { broadcastFrames.push(frame); return origBroadcast(frame) }
  runtime.ws.broadcastTransient = frame => { broadcastFrames.push(frame); return origTransient(frame) }

  const started = await runtime.service.submitTask({
    prompt: '流式长输出测试取消竞态',
    asyncExecution: true
  })
  assert.equal(started.task.status, 'running')
  await new Promise(r => setTimeout(r, 10))
  runtime.service.cancelTask(started.task.task_id, {reason: '用户立即取消'})

  // Wait past 32ms throttle window AND explicitly attempt late transient injection
  await new Promise(r => setTimeout(r, 70))
  capturedTransient?.({taskId: capturedTaskId, delta: '迟到尾帧', offset: 3, partialReply: '第一帧迟到尾帧', stepText: '正在回复…'})

  const cancelIdx = broadcastFrames.findIndex(f => f.task_id === started.task.task_id && f.event_type === 'task.cancelled')
  assert.ok(cancelIdx >= 0, 'must broadcast task.cancelled')
  const trailingStreaming = broadcastFrames
    .slice(cancelIdx + 1)
    .filter(f => f.task_id === started.task.task_id && f.payload?.streaming === true)
  assert.equal(trailingStreaming.length, 0, 'ZERO streaming:true frames may fire after task.cancelled')
})

test('P2-1: Fast-Lane prefers open loopback Magpie (0 key-mint spawns) and orders fast flash models before slow raccoon routes', async t => {
  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p2-open-gw-'))
  t.after(() => fs.rmSync(gwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(gwDir, 'gateway.json'), JSON.stringify({addr: '[::]:3425', pid: 12345}))

  const slowRecommendingDispatcher = {
    source: {directory: gwDir},
    recommend: role => ({
      candidates: role === 'dsh'
        ? [{kind: 'magpie-http', provider: 'raccoon', model: 'sn-glm-5-3-flash'}]
        : []
    })
  }

  const dshCandidates = selectFastLaneCandidates({
    hubDispatcher: slowRecommendingDispatcher,
    targetAgent: 'dsh'
  })
  assert.equal(dshCandidates[0].kind, 'magpie-loopback')
  assert.equal(`${dshCandidates[0].provider}/${dshCandidates[0].model}`, 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash')
  assert.equal(dshCandidates[0].reasoning_effort, undefined)
  const topIds = dshCandidates.slice(0, 5).map(c => `${c.provider}/${c.model}`)
  assert.deepEqual(topIds, [
    'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash',
    'workbuddy/deepseek-v4.1-flash',
    'auto/deepseek-v4.1-flash',
    'antigravity/gemini-3.5-flash-lite',
    'auto/glm-5.3-flash'
  ])
  const raccoonIdx = dshCandidates.findIndex(c => c.provider === 'raccoon')
  assert.ok(raccoonIdx >= 5, 'slow raccoon route must rank after fast loopback flash presets')

  // Visual artifact keeps high-quality gemini-4-neon first; normal gemini Q&A puts gemini-3.5-flash-lite first
  const svgCandidates = selectFastLaneCandidates({
    hubDispatcher: slowRecommendingDispatcher,
    targetAgent: 'gemini',
    subIntent: 'visual_artifact'
  })
  assert.equal(`${svgCandidates[0].provider}/${svgCandidates[0].model}`, 'antigravity/gemini-4-neon')

  const qaGeminiCandidates = selectFastLaneCandidates({
    hubDispatcher: slowRecommendingDispatcher,
    targetAgent: 'gemini',
    subIntent: 'general_qa'
  })
  assert.equal(`${qaGeminiCandidates[0].provider}/${qaGeminiCandidates[0].model}`, 'antigravity/gemini-3.5-flash-lite')
  assert.equal(`${qaGeminiCandidates[1].provider}/${qaGeminiCandidates[1].model}`, 'auto/gemini-2.5-flash-lite')

  // Key-gated gateway still ranks fast presets ahead of slow raccoon routes
  const gatedGwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p2-gated-gw-'))
  t.after(() => fs.rmSync(gatedGwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(gatedGwDir, 'gateway.json'), JSON.stringify({addr: '127.0.0.1:3425', token: 'locked'}))
  const gatedCandidates = selectFastLaneCandidates({
    hubDispatcher: {
      source: {directory: gatedGwDir},
      recommend: () => ({candidates: [{kind: 'magpie-http', provider: 'raccoon', model: 'sn-glm-5-3-flash'}]})
    },
    targetAgent: 'dsh'
  })
  assert.equal(`${gatedCandidates[0].provider}/${gatedCandidates[0].model}`, 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash')
  assert.ok(gatedCandidates.findIndex(c => c.provider === 'raccoon') > 4)

  // End-to-end open loopback Fast-Lane call pays ZERO gateway.issue CLI key-mint calls!
  const seenRequests = []
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      seenRequests.push({
        auth: req.headers.authorization || null,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
      })
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"极速直连秒回"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })

  const liveGwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-p2-live-gw-'))
  t.after(() => fs.rmSync(liveGwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(liveGwDir, 'gateway.json'), JSON.stringify({addr: `[::]:${mockMagpie.address().port}`}))

  let issueCalls = 0
  const dispatcher = {
    source: {directory: liveGwDir},
    recommend: () => ({candidates: [{kind: 'magpie-http', provider: 'raccoon', model: 'sn-glm-5-3-flash'}]}),
    gateway: {
      issue: async () => { issueCalls += 1; return {id: 'should-not-mint', key: 'sk-unused'} },
      command: async () => 'ok',
      revoke: async () => {}
    }
  }
  const pool = new ScopedKeyPool({gateway: dispatcher.gateway})
  t.after(() => pool.close())

  const out = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-p2-open-1', original_prompt: '你好', routing_decision: {target_executor: 'dsh'}},
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    args: {execution_lane: 'fast'},
    hubDispatcher: dispatcher,
    scopedKeyPool: pool
  })
  assert.equal(issueCalls, 0, 'open loopback Magpie must pay ZERO ScopedKeyPool.acquire / gateway.issue spawns')
  assert.equal(seenRequests[0].auth, null)
  assert.equal(seenRequests[0].body.model, 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash')
  assert.equal(seenRequests[0].body.reasoning_effort, undefined)
  assert.equal(seenRequests[0].body.enable_thinking, false)
  assert.equal(out.pool_name, 'fast-lane/siliconflow/deepseek-ai/DeepSeek-V4.1-Flash')
  assert.equal(out.summary_markdown, '极速直连秒回')
})

test('SSE keepalive comments do NOT reset idle/first-token timers and trigger automatic failover to backup candidate', async t => {
  const attemptedModels = []
  const keepaliveIntervals = new Set()
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      attemptedModels.push(payload.model)

      // Candidate 1 hangs silently while continuously emitting `: keepalive\n\n` every 20ms
      if (attemptedModels.length === 1) {
        res.writeHead(200, {'Content-Type': 'text/event-stream'})
        res.write(': keepalive\n\n')
        const iv = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) {
            try { res.write(': keepalive\n\n') } catch {}
          }
        }, 20)
        keepaliveIntervals.add(iv)
        req.on('close', () => {
          clearInterval(iv)
          keepaliveIntervals.delete(iv)
        })
        return
      }

      // Candidate 2 succeeds immediately with real SSE tokens
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write(': keepalive\n\n')
      res.write('data: {"choices":[{"delta":{"content":"备选模型"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"秒级切链成功"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => {
    for (const iv of keepaliveIntervals) clearInterval(iv)
    mockMagpie.close()
    mockMagpie.closeAllConnections()
  })

  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-keepalive-gw-'))
  t.after(() => fs.rmSync(gwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(gwDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${mockMagpie.address().port}`}))

  const dispatcher = {
    source: {directory: gwDir},
    recommend: () => ({candidates: []}),
    gateway: {
      issue: async () => ({id: 'unused', key: 'sk-unused'}),
      command: async () => 'ok',
      revoke: async () => {}
    }
  }
  const pool = new ScopedKeyPool({gateway: dispatcher.gateway})
  t.after(() => pool.close())

  const started = Date.now()
  const out = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-keepalive-hang-1', original_prompt: '画一个极简绿勾svg', routing_decision: {target_executor: 'gemini'}},
    targetAgent: 'gemini',
    capabilityId: 'agent.content.generate',
    args: {execution_lane: 'fast', sub_intent: 'visual_artifact'},
    hubDispatcher: dispatcher,
    scopedKeyPool: pool,
    firstTokenTimeoutMs: 120,
    idleTimeoutMs: 120,
    maxTimeoutMs: 5_000
  })
  const elapsedMs = Date.now() - started

  assert.equal(attemptedModels.length, 2, 'must fail over from keepalive-hung candidate 1 to backup candidate 2')
  assert.equal(attemptedModels[0], 'antigravity/gemini-4-neon')
  assert.equal(attemptedModels[1], 'antigravity/gemini-3.5-flash-lite')
  assert.equal(out.pool_name, 'fast-lane/antigravity/gemini-3.5-flash-lite')
  assert.equal(out.summary_markdown, '备选模型秒级切链成功')
  assert.ok(elapsedMs < 1500, `keepalive hang must fail over quickly (got ${elapsedMs}ms, not 5000ms maxTimeout)`)

  // Also verify mid-stream `: keepalive` hang after first token triggers idleTimeoutMs (NOT maxTimeoutMs)
  const midStreamIntervals = new Set()
  const midStreamServer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"首字已到"}}]}\n\n')
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          try { res.write(': keepalive\n\n') } catch {}
        }
      }, 20)
      midStreamIntervals.add(iv)
      req.on('close', () => {
        clearInterval(iv)
        midStreamIntervals.delete(iv)
      })
    })
  })
  midStreamServer.listen(0, '127.0.0.1')
  await once(midStreamServer, 'listening')
  t.after(() => {
    for (const iv of midStreamIntervals) clearInterval(iv)
    midStreamServer.close()
    midStreamServer.closeAllConnections()
  })

  const midStart = Date.now()
  await assert.rejects(
    () => runJarvisAgentChatTurn({
      task: {task_id: 'jtask-keepalive-mid-1', original_prompt: '测试流中卡死', routing_decision: {target_executor: 'dsh', manual_override: true}},
      targetAgent: 'dsh',
      capabilityId: 'agent.qa.answer',
      args: {execution_lane: 'fast'},
      hubDispatcher: {
        recommend: () => ({candidates: [{kind: 'magpie-http', provider: 'auto', model: 'glm-5.3-flash'}]}),
        gateway: {issue: async () => ({id: 'mid-k', key: 'sk-mid'}), revoke: async () => {}}
      },
      gatewayUrl: `http://127.0.0.1:${midStreamServer.address().port}`,
      firstTokenTimeoutMs: 500,
      idleTimeoutMs: 120,
      maxTimeoutMs: 5_000
    }),
    /空闲超时/
  )
  const midElapsed = Date.now() - midStart
  assert.ok(midElapsed < 1500, `mid-stream keepalive hang must abort on idleTimeoutMs (got ${midElapsed}ms)`)
})

test('v1.0 P0: createThrottledEmitter bypasses 32ms throttle for FIRST non-empty content delta after "正在思考…" and drops later empty status frames', async () => {
  const frames = []
  const timestamps = []
  const emitter = createThrottledEmitter({
    taskId: 'jtask-ttft-bypass-1',
    intervalMs: 60,
    onTransientEvent: ev => {
      frames.push(ev)
      timestamps.push(performance.now())
    }
  })

  // Burn the 60ms throttle window with an empty reasoning status frame
  emitter.emit('', '正在思考…')
  assert.equal(frames.length, 1)
  assert.equal(frames[0].delta, '')
  assert.equal(frames[0].stepText, '正在思考…')

  // Immediately emit FIRST real content token 0ms later -> MUST bypass 60ms throttle immediately!
  const beforeFirstToken = performance.now()
  emitter.emit('OK', '正在生成回复…')
  const gapMs = performance.now() - beforeFirstToken

  assert.equal(frames.length, 2, 'first non-empty content delta must emit synchronously without waiting for 60ms throttle')
  assert.equal(frames[1].delta, 'OK')
  assert.equal(frames[1].partialReply, 'OK')
  assert.equal(frames[1].isReset, true)
  assert.ok(gapMs < 15, `expected immediate 0ms bypass, got ${gapMs.toFixed(2)}ms`)

  // Once content has started, empty status frames MUST NEVER be emitted
  emitter.emit('', '正在思考…')
  assert.equal(frames.length, 2, 'empty status frame must be dropped once content has started')

  // Subsequent content deltas within intervalMs ARE still properly throttled
  emitter.emit('OK!', '正在生成回复…')
  assert.equal(frames.length, 2, 'second content delta within 60ms window stays throttled')
  emitter.flush()
  assert.equal(frames.length, 3)
  assert.equal(frames[2].delta, '!')
  emitter.dispose()
})

test('v1.0 P0: getPoolHealth() runs 0 listTasks calls, router.route() evaluates pool health at most ONCE, and quotaSource.onChange invalidates cache', async () => {
  let listTasksCalls = 0
  let getLiveQuotasCalls = 0
  let onChangeHandler = null
  let codexPct = 80

  const fakeLedger = {
    listTasks: () => {
      listTasksCalls += 1
      return []
    }
  }
  const fakeSource = {
    onChange: fn => {
      onChangeHandler = fn
      return () => { onChangeHandler = null }
    }
  }
  const quotaGuard = new JarvisQuotaGuard({
    getLiveQuotas: () => {
      getLiveQuotasCalls += 1
      return {
        collected_at: '2026-12-09T14:00:00Z',
        pools: [
          {provider: 'codex', windows: [{name: '5h', remaining_pct: codexPct, resets_at_utc: '2026-12-09T18:00:00Z'}]},
          {provider: 'antigravity', windows: [{name: 'Gemini · 5 hours', remaining_pct: 65, resets_at_utc: '2026-12-09T18:00:00Z'}]}
        ]
      }
    },
    quotaSource: fakeSource,
    jarvisLedger: fakeLedger,
    poolHealthTtlMs: 15_000
  })

  const router = new JarvisRouter({quotaGuard})

  let poolHealthCalls = 0
  const origGetPoolHealth = quotaGuard.getPoolHealth.bind(quotaGuard)
  quotaGuard.getPoolHealth = (...args) => {
    poolHealthCalls += 1
    return origGetPoolHealth(...args)
  }

  // Explicit @codex route evaluates pool health ONCE & listTasks ZERO times
  const r1 = await router.route({prompt: '@codex 帮我重构 ~/repo/app.swift 的状态同步'})
  assert.equal(r1.ok, true)
  assert.equal(r1.routing_decision.target_executor, 'codex')
  assert.equal(poolHealthCalls, 1, 'router.route() must call getPoolHealth() at most once across all candidates')
  assert.equal(getLiveQuotasCalls, 1)
  assert.equal(listTasksCalls, 0, 'getPoolHealth() / router.route() must NEVER call jarvisLedger.listTasks()')

  // Second route hits in-memory cache -> 0 new getLiveQuotas calls!
  const r2 = await router.route({prompt: '你好'})
  assert.equal(r2.ok, true)
  assert.equal(poolHealthCalls, 2)
  assert.equal(getLiveQuotasCalls, 1, 'warm getPoolHealth cache must avoid recomputing live Magpie snapshot')
  assert.equal(listTasksCalls, 0)

  // @本地 calls getPoolHealth once at top of route() or hits warm cache -> 0 new getLiveQuotas calls
  const rLocal = await router.route({prompt: '@本地 总结本地文件'})
  assert.equal(rLocal.ok, true)
  assert.equal(getLiveQuotasCalls, 1, '@本地 must not trigger fresh live quota fetch')

  // quotaSource.onChange invalidates cache immediately -> @codex < 20% protection trips cleanly
  codexPct = 10
  onChangeHandler?.()
  const r3 = await router.route({prompt: '@codex 修一个 Swift 编译报错'})
  assert.equal(r3.ok, false)
  assert.equal(r3.failure_info.code, 'BLOCKED_WINDOW_PROTECTION', 'invalidated cache must immediately reflect <20% breaker')
  assert.equal(getLiveQuotasCalls, 2)
  assert.equal(listTasksCalls, 0)

  quotaGuard.close()
})

test('v1.0 P0: GET /jarvis/v1/conversations uses SQL column projection (0 listTasks JSON parses) and returns hub_conversation_links, counts, quotas.tightest_remaining_pct, epoch, seq', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-conv-proj-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'proj-epoch-1',
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    getLiveQuotas: () => ({
      collected_at: '2026-12-09T14:00:00Z',
      pools: [
        {provider: 'codex', windows: [{name: '5h', remaining_pct: 74, resets_at_utc: '2026-12-09T18:00:00Z'}]},
        {provider: 'antigravity', windows: [{name: 'Gemini · 5 hours', remaining_pct: 42.5, resets_at_utc: '2026-12-09T18:00:00Z'}]}
      ]
    }),
    agentRunner: async ({task}) => ({
      summary_markdown: task.original_prompt.includes('svg')
        ? '这是图形：\n```svg\n<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n```'
        : `回复：${task.original_prompt}`
    })
  })
  t.after(() => runtime.close())

  // Verify SQLite composite index idx_jarvis_tasks_conv exists
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jarvis_tasks'").all()
  assert.ok(indexes.some(i => i.name === 'idx_jarvis_tasks_conv'), 'idx_jarvis_tasks_conv must be created on schema init')

  await runtime.service.submitTask({prompt: '你好', conversationId: 'conv-proj-1'})
  await runtime.service.submitTask({prompt: '画一个圆 svg', conversationId: 'conv-proj-1'})
  await runtime.service.submitTask({prompt: '什么是节流', conversationId: 'conv-proj-2'})

  // Ensure getCompactConversations NEVER invokes jarvisLedger.listTasks() (which parses full task_json blobs)
  let fullListTasksCalls = 0
  const origListTasks = runtime.jarvisLedger.listTasks.bind(runtime.jarvisLedger)
  runtime.jarvisLedger.listTasks = (...args) => {
    fullListTasksCalls += 1
    return origListTasks(...args)
  }

  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => ({})
  })
  const convRes = await handleRoute(
    {method: 'GET', headers: {}},
    {setHeader: () => {}},
    new URL('http://127.0.0.1/jarvis/v1/conversations?limit=30')
  )

  assert.equal(fullListTasksCalls, 0, 'GET /jarvis/v1/conversations must use SQL projection, not listTasks() JSON.parse')
  assert.equal(convRes.contract_version, '1.0')
  assert.equal(convRes.epoch, 'proj-epoch-1')
  assert.ok(Number.isInteger(convRes.seq) && convRes.seq >= 1)
  assert.equal(convRes.total_conversations, 2)
  assert.deepEqual(convRes.hub_conversation_links, {})
  assert.deepEqual(convRes.counts, {total: 3, active: 0, awaiting_confirmation: 0})
  assert.equal(convRes.quotas.tightest_remaining_pct, 42.5)
  assert.equal(convRes.quotas.protection_floor_pct, 20)
  const svgConv = convRes.conversations.find(c => c.conversation_id === 'conv-proj-1')
  assert.ok(svgConv)
  assert.equal(svgConv.turn_count, 2)
  assert.equal(svgConv.has_svg, true)
  assert.equal(svgConv.has_artifact, true)

  // Verify hub_conversation_links is strictly scoped O(limit) to returned conversations (never leaks all historical keys)
  const scopedOut = runtime.service.getCompactConversations({
    limit: 1,
    hubConversationLinks: {
      'conv-proj-1': 'hub-link-1',
      'conv-proj-2': 'hub-link-2',
      'conv-historical-999': 'hub-link-old-999'
    }
  })
  assert.equal(scopedOut.conversations.length, 1)
  assert.deepEqual(
    Object.keys(scopedOut.hub_conversation_links),
    [scopedOut.conversations[0].conversation_id],
    'hub_conversation_links must be bounded O(limit) to the returned conversations'
  )
})

test('v1.0 P0: Lazy Deep-Lane performs 0 boot warmup calls and JsonRpcStdioDaemon reaps idle child and respawns lazily', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-lazy-deep-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  let warmupCalls = 0
  const fakeSessionManager = {
    warmup: async () => { warmupCalls += 1; return [true] },
    close: () => {}
  }

  // Even when hubDispatcher is provided, boot MUST NOT call warmup() unless prewarmNativeBridges: true
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'lazy-epoch',
    hubDispatcher: {source: null, recommend: () => ({candidates: []})},
    agentSessionManager: fakeSessionManager
  })
  t.after(() => runtime.close())
  await new Promise(r => setTimeout(r, 20))
  assert.equal(warmupCalls, 0, 'createJarvisRuntime must NOT eagerly warmup Deep-Lane bridges on boot')

  // Verify JsonRpcStdioDaemon idle reap kills child cleanly without permanently closing it, and respawns on next call
  const mockRpcScript = path.join(rootDir, 'mock-rpc.mjs')
  fs.writeFileSync(mockRpcScript, `
    import {createInterface} from 'node:readline';
    const rl = createInterface({input: process.stdin});
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0', id: msg.id, result: {pid: process.pid}}) + '\\n');
      } else if (msg.method === 'ping') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0', id: msg.id, result: {pid: process.pid}}) + '\\n');
      }
    });
  `)
  const daemon = new JsonRpcStdioDaemon({
    name: 'TestIdleDaemon',
    resolveCommand: () => ({command: process.execPath, args: [mockRpcScript]}),
    idleTimeoutMs: 80
  })
  t.after(() => daemon.close())

  const res1 = await daemon.call('ping')
  assert.ok(res1.pid > 0)
  assert.equal(daemon.isRunning(), true)

  // Wait past 80ms idleTimeoutMs -> daemon must reap idle child automatically
  await new Promise(r => setTimeout(r, 150))
  assert.equal(daemon.isRunning(), false, 'idle daemon must be reaped after idleTimeoutMs')

  // Next Deep-Lane call lazily respawns a fresh child cleanly
  const res2 = await daemon.call('ping')
  assert.ok(res2.pid > 0 && res2.pid !== res1.pid, 'lazy respawn after idle reap must start a fresh daemon PID')
  daemon.close()
})

test('v1.0 P0: Zero-Block Fast-Lane Launch, 0 SQLite queries during streaming, gateway.json mtime cache, and Keep-Alive TCP reuse', async t => {
  // 1. gateway.json mtime cache avoids repeated fs.readFileSync and detects edits immediately
  clearGatewayConfigCache()
  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-gw-cache-'))
  t.after(() => fs.rmSync(gwDir, {recursive: true, force: true}))
  const gwPath = path.join(gwDir, 'gateway.json')
  fs.writeFileSync(gwPath, JSON.stringify({addr: '127.0.0.1:4321'}))
  const disp = {source: {directory: gwDir}}

  assert.equal(isLoopbackGatewayOpen(disp), true)
  assert.equal(resolveGatewayBaseUrl(disp), 'http://127.0.0.1:4321')

  // Rewrite gateway.json with token + different port + bump size/mtime -> cache must refresh immediately
  fs.writeFileSync(gwPath, JSON.stringify({addr: '127.0.0.1:4322', token: 'secret-lock', extra: 'bump'}))
  assert.equal(isLoopbackGatewayOpen(disp), false)
  assert.equal(resolveGatewayBaseUrl(disp), 'http://127.0.0.1:4322')

  // 2. Keep-Alive fetch reuses 1 TCP connection across 3 consecutive loopback SSE calls
  let tcpConnections = 0
  const kaServer = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream', Connection: 'keep-alive'})
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  kaServer.on('connection', () => { tcpConnections += 1 })
  kaServer.listen(0, '127.0.0.1')
  await once(kaServer, 'listening')
  t.after(() => { kaServer.close(); kaServer.closeAllConnections() })

  const kaAgent = new http.Agent({keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 4})
  t.after(() => kaAgent.destroy())
  const kaFetch = createLoopbackKeepAliveFetch(kaAgent)
  for (let i = 0; i < 3; i++) {
    const r = await kaFetch(`http://127.0.0.1:${kaServer.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}'
    })
    assert.equal(r.ok, true)
    const reader = r.body.getReader()
    while (!(await reader.read()).done) {}
  }
  assert.equal(tcpConnections, 1, 'Keep-Alive agent must reuse a single loopback TCP connection across turns')

  // 3. Zero-Block Fast-Lane Launch + 0 SQLite queries during streaming frames
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-zero-block-'))
  t.after(() => fs.rmSync(rootDir, {recursive: true, force: true}))
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  let dbPrepareCallsDuringStream = 0
  let streamingNow = false
  const origPrepare = db.prepare.bind(db)
  db.prepare = (...args) => {
    if (streamingNow) dbPrepareCallsDuringStream += 1
    return origPrepare(...args)
  }

  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'zb-epoch',
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    agentRunner: async ({task, onTransientEvent}) => {
      await new Promise(r => setTimeout(r, 15))
      streamingNow = true
      for (let i = 0; i < 20; i++) {
        onTransientEvent?.({taskId: task.task_id, delta: 'a', offset: i, partialReply: 'a'.repeat(i + 1), stepText: '正在回复…'})
      }
      streamingNow = false
      return {summary_markdown: 'OK'}
    }
  })
  t.after(() => runtime.close())

  const seenEvents = []
  const origBroadcast = runtime.ws.broadcast
  runtime.ws.broadcast = frame => { seenEvents.push(frame); return origBroadcast(frame) }

  const res = await runtime.service.submitTask({
    prompt: '只回复OK',
    conversationId: 'conv-zb-1',
    idempotencyKey: 'idem-zb-1',
    asyncExecution: true
  })
  assert.equal(res.task.status, 'running')
  assert.equal(validateJarvisTaskInvariants(res.task).ok, true)
  // Collapsed created->routed->running into 1 event (no separate task.created/task.routed before task.running)
  const initialEvents = seenEvents.filter(e => e.task_id === res.task.task_id)
  assert.deepEqual(initialEvents.map(e => e.event_type), ['task.running'])

  // Deduplication works immediately even before setImmediate flush!
  const dup = await runtime.service.submitTask({
    prompt: '只回复OK',
    conversationId: 'conv-zb-1',
    idempotencyKey: 'idem-zb-1',
    asyncExecution: true
  })
  assert.equal(dup.deduplicated, true)
  assert.equal(dup.task.task_id, res.task.task_id)

  // Wait for completion
  for (let i = 0; i < 40; i++) {
    if (runtime.jarvisLedger.getTaskStatus(res.task.task_id) === 'completed') break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(runtime.jarvisLedger.getTaskStatus(res.task.task_id), 'completed')
  assert.equal(dbPrepareCallsDuringStream, 0, 'onTransientEvent MUST execute 0 SQLite queries during streaming frames')

  // Verify persisted durably in SQLite
  const persisted = db.prepare('SELECT status, seq FROM jarvis_tasks WHERE task_id = ?').get(res.task.task_id)
  assert.equal(persisted.status, 'completed')
})
