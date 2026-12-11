import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  AntigravityAcpBridge,
  JARVIS_NOT_HANDLED,
  JARVIS_STREAMED,
  JarvisLedger,
  JarvisNativeAgentSessionManager,
  createJarvisRouter,
  createJarvisRuntime
} from '../src/jarvis/index.mjs'

function makeTempDir(t, prefix = 'jarvis-models-turn-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true}) } catch {}
  })
  return dir
}

function createMockRes() {
  const headers = {}
  const chunks = []
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v
    },
    writeHead(code, hdrs = {}) {
      this.statusCode = code
      for (const [k, v] of Object.entries(hdrs)) {
        headers[String(k).toLowerCase()] = v
      }
    },
    end(buf) {
      if (buf !== undefined && buf !== null) {
        chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)))
      }
    },
    bodyBuffer() {
      return Buffer.concat(chunks)
    }
  }
}

async function startMockMagpieGateway(t, {
  models = null,
  onChatRequest = null
} = {}) {
  const state = {
    modelsFetches: 0,
    chatRequests: []
  }
  const defaultModels = models || [
    {
      id: 'auto/deepseek-v4.1-flash',
      display_name: 'DeepSeek V4.1 Flash',
      magpie_label: 'DeepSeek V4.1 Flash · routing group',
      owned_by: 'workbuddy',
      context_window: 1048576,
      modalities: {input: ['text', 'image'], output: ['text']},
      reasoning: true,
      tool_call: true
    },
    {
      id: 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash',
      display_name: 'DeepSeek V4.1 Flash',
      magpie_label: 'DeepSeek V4.1 Flash · SiliconFlow',
      owned_by: 'siliconflow',
      context_window: 131072,
      modalities: {input: ['text'], output: ['text']},
      reasoning: false,
      tool_call: true
    },
    {
      id: 'workbuddy/glm-5.3',
      display_name: 'GLM-5.3',
      magpie_label: 'GLM-5.3 · WorkBuddy',
      owned_by: 'workbuddy',
      context_window: 200000,
      modalities: {input: ['text'], output: ['text']},
      reasoning: true,
      tool_call: true
    },
    {
      id: 'codex/gpt-6.2-sol',
      display_name: 'GPT-6.2 Sol',
      magpie_label: 'GPT-6.2 Sol · ChatGPT',
      owned_by: 'codex',
      context_window: 872000,
      modalities: {input: ['text', 'image'], output: ['text']},
      reasoning: true,
      tool_call: true
    },
    {
      id: 'codex-aeon/gpt-6.2-astra',
      display_name: 'Codex Aeon · GPT-6.2-Astra',
      magpie_label: 'Codex Aeon · GPT-6.2-Astra · Codex Aeon',
      owned_by: 'codex-aeon',
      context_window: 872000,
      modalities: {input: ['text', 'image'], output: ['text']},
      reasoning: true,
      tool_call: true
    },
    {
      id: 'grok/grok-4.7',
      display_name: 'Grok 4.7',
      magpie_label: 'Grok 4.7 · Grok',
      owned_by: 'grok',
      context_window: 256000,
      modalities: {input: ['text', 'image'], output: ['text']},
      reasoning: true,
      tool_call: true
    },
    {
      id: 'antigravity/gemini-4-neon',
      display_name: 'Gemini 4 Neon',
      magpie_label: 'Gemini 4 Neon · Antigravity',
      owned_by: 'antigravity',
      context_window: 1048576,
      modalities: {input: ['text', 'image'], output: ['text']},
      reasoning: true,
      tool_call: true
    }
  ]

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
      state.modelsFetches += 1
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify({object: 'list', data: defaultModels}))
      return
    }
    if (req.method === 'POST' && (reqUrl.pathname === '/v1/chat/completions' || reqUrl.pathname === '/v1/responses')) {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        state.chatRequests.push({path: reqUrl.pathname, body: parsed})
        if (typeof onChatRequest === 'function') {
          const handled = onChatRequest(parsed, req, res)
          if (handled) return
        }
        const servedModel = parsed.model || 'unknown'
        res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
        if (reqUrl.pathname === '/v1/responses') {
          res.write(`data: ${JSON.stringify({type: 'response.output_text.delta', delta: `回复自 ${servedModel}`})}\n\n`)
          res.write(`data: ${JSON.stringify({type: 'response.completed', response: {output_text: `回复自 ${servedModel}`, usage: {input_tokens: 32, output_tokens: 16}}})}\n\n`)
          res.end('data: [DONE]\n\n')
        } else {
          res.write(`data: ${JSON.stringify({choices: [{delta: {content: `回复自 ${servedModel}`}}]})}\n\n`)
          res.write(`data: ${JSON.stringify({choices: [{delta: {}, finish_reason: 'stop'}], usage: {prompt_tokens: 32, completion_tokens: 16}})}\n\n`)
          res.end('data: [DONE]\n\n')
        }
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const magpieDir = makeTempDir(t, 'jarvis-magpie-cfg-')
  fs.writeFileSync(path.join(magpieDir, 'gateway.json'), JSON.stringify({
    addr: `127.0.0.1:${port}`,
    serves: true
  }))

  t.after(() => {
    try { server.closeAllConnections?.() } catch {}
    try { server.close() } catch {}
  })

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    magpieDir,
    state
  }
}

test('Issue 1A: Orphaned running/routed/cross-epoch created tasks are reconciled on boot and graceful close leaves 0 stuck running tasks', async t => {
  const rootDir = makeTempDir(t, 'jarvis-orphan-boot-')
  const dbPath = path.join(rootDir, 'ledger.sqlite')
  const db = new DatabaseSync(dbPath)
  t.after(() => {
    try { db.close() } catch {}
  })

  // Simulate Epoch 1 crash/hot-reload leaving running, routed, and draft-created tasks in SQLite
  const oldLedger = new JarvisLedger(db, {rootDir, epoch: 'boot-epoch-1'})
  const orphanRunning = oldLedger.createRunningTaskFast({
    prompt: '查看我本地图片，找到第2张',
    sourceSurface: 'mac',
    externalConversationId: 'conv-orphan-1',
    routingDecision: {
      task_type: 'simple_qa',
      target_executor: 'dsh',
      reason_text: '内置 ReAct 主脑直连',
      candidates: [],
      manual_override: false,
      orchestration_mode: 'none',
      cloud_egress_disclosure: null
    },
    executorRef: {
      executor_id: 'dsh',
      executor_type: 'agent',
      model_id: 'auto/deepseek-v4.1-flash',
      node_id: 'mac-primary',
      channel: 'magpie-react'
    }
  }).task
  const orphanRoutedCreated = oldLedger.createTask({
    prompt: '画个鹈鹕骑单车的纯svg',
    sourceSurface: 'mac',
    externalConversationId: 'conv-orphan-2'
  }).task
  oldLedger.transitionTask(orphanRoutedCreated.task_id, {
    toStatus: 'routed',
    routingDecision: {
      task_type: 'coding',
      target_executor: 'codex',
      reason_text: '用户指定 codex',
      candidates: [],
      manual_override: true,
      orchestration_mode: 'target_agent',
      cloud_egress_disclosure: null
    },
    executorRef: {
      executor_id: 'codex',
      executor_type: 'agent',
      model_id: 'auto/gpt-6.2-sol',
      node_id: 'mac-primary',
      channel: 'magpie'
    },
    timelineSummary: 'routed before reload'
  })
  const orphanDraft = oldLedger.createTask({
    prompt: '旧草稿未完成上传',
    sourceSurface: 'web',
    externalConversationId: 'conv-orphan-1'
  }).task
  oldLedger.close()

  // Boot Epoch 2 runtime -> all 3 orphaned non-terminal tasks from Epoch 1 must auto-release to cancelled!
  let holdResolve
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'boot-epoch-2',
    enableCoreTools: false,
    agentRunner: async ({task, signal}) => {
      if (task.original_prompt.includes('挂起在途回合')) {
        await new Promise((resolve, reject) => {
          holdResolve = resolve
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {code: 'USER_CANCELLED'})), {once: true})
        })
      }
      return {summary_markdown: '新回合正常秒回', selected_model: 'auto/deepseek-v4.1-flash'}
    }
  })

  assert.equal(runtime.jarvisLedger.getTask(orphanRunning.task_id).status, 'cancelled')
  assert.equal(runtime.jarvisLedger.getTask(orphanRoutedCreated.task_id).status, 'cancelled')
  assert.equal(runtime.jarvisLedger.getTask(orphanDraft.task_id).status, 'cancelled')

  const compactAfterBoot = runtime.service.getCompactConversations({limit: 20})
  assert.equal(compactAfterBoot.counts.active, 0, 'Boot reconciliation must leave 0 zombie active tasks')
  const conv1AfterBoot = compactAfterBoot.conversations.find(c => c.conversation_id === 'conv-orphan-1')
  assert.equal(conv1AfterBoot.status, 'cancelled')

  // Follow-up message in conv-orphan-1 succeeds immediately and transitions conversation status to completed
  const followUp = await runtime.service.submitTask({
    prompt: '继续刚才的话题',
    conversationId: 'conv-orphan-1',
    sourceSurface: 'mac'
  })
  assert.equal(followUp.task.status, 'completed')
  const compactAfterFollowUp = runtime.service.getCompactConversations({limit: 20})
  assert.equal(compactAfterFollowUp.conversations.find(c => c.conversation_id === 'conv-orphan-1').status, 'completed')

  // Start an async in-flight turn, then call runtime.close() (graceful hot-reload) -> must transition to cancelled before DB close!
  const inflight = await runtime.service.submitTask({
    prompt: '挂起在途回合',
    conversationId: 'conv-inflight-close',
    sourceSurface: 'web',
    executeImmediately: true,
    asyncExecution: true
  })
  assert.equal(inflight.task.status, 'running')
  assert.equal(runtime.service.isTaskActivelyExecuting(inflight.task.task_id), true)

  runtime.close()
  if (holdResolve) holdResolve()

  const checkRow = db.prepare('SELECT status FROM jarvis_tasks WHERE task_id = ?').get(inflight.task.task_id)
  assert.equal(checkRow.status, 'cancelled', 'Graceful runtime.close() must never leave in-flight task stuck in running')
})

test('Issue 1B: Immediate activeRuns unlock before WS task.completed, prior awaiting_confirmation/draft turns never lock newer turns, and hard timeout ceiling', async t => {
  const rootDir = makeTempDir(t, 'jarvis-turn-unlock-')
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const wsFrames = []
  let activeDuringCompletedEvent = null

  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'unlock-epoch',
    enableCoreTools: false,
    turnHardTimeoutMs: 120,
    agentRunner: async ({task, signal, onTransientEvent, onStructuredCard}) => {
      if (task.original_prompt.includes('永不返回超时测试')) {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('timeout abort'), {code: 'TURN_EXECUTION_TIMEOUT'})), {once: true})
        })
      }
      onTransientEvent?.({
        taskId: task.task_id,
        delta: '流式片段',
        offset: 0,
        isReset: true,
        partialReply: '流式片段',
        stepText: '正在回复…'
      })
      onStructuredCard?.(
        {card_type: 'workspace_health_card', title: '态势卡', workspace_path: '~/jarvis', dirty_count: 0, overall_status: 'healthy'},
        {taskId: task.task_id, taintLevel: 'T0'}
      )
      return {
        summary_markdown: '最终完整回复',
        selected_model: task.preferred_model || 'auto/deepseek-v4.1-flash'
      }
    }
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
  })

  const origBroadcast = runtime.ws.broadcast
  runtime.ws.broadcast = frame => {
    wsFrames.push(frame)
    if (frame.event_type === 'task.completed') {
      activeDuringCompletedEvent = runtime.service.isTaskActivelyExecuting(frame.task_id)
    }
    return origBroadcast(frame)
  }
  const transientFrames = []
  const origTransient = runtime.ws.broadcastTransient
  runtime.ws.broadcastTransient = frame => {
    transientFrames.push(frame)
    return origTransient(frame)
  }

  // 1. Turn 1 in conv-multi enters awaiting_confirmation (L2 move >= 20 items without snapshot)
  const l2Moves = Array.from({length: 21}, (_, idx) => ({from: `~/Downloads/a${idx}.txt`, to: `~/Downloads/b${idx}.txt`}))
  const awaitingTurn = await runtime.service.submitTask({
    prompt: '整理超过20个文件',
    conversationId: 'conv-multi',
    manualExecutor: 'mac-local-executor',
    actionParams: {capability_id: 'mac.files.move', moves: l2Moves, require_confirm: true}
  })
  assert.equal(awaitingTurn.task.status, 'awaiting_confirmation')
  assert.equal(
    runtime.service.getCompactConversations().conversations.find(c => c.conversation_id === 'conv-multi').status,
    'awaiting_confirmation'
  )

  // 2. Abandoned attachment draft (executeImmediately: false -> staged in 'routed') in same conv-multi
  const abandonedDraft = await runtime.service.submitTask({
    prompt: '中途放弃的带图草稿',
    conversationId: 'conv-multi',
    executeImmediately: false,
    asyncExecution: false
  })
  assert.equal(abandonedDraft.task.status, 'routed')

  // 3. User sends a new normal chat turn in conv-multi (asyncExecution: true, like Mac & Web composer!)
  const asyncTurn = await runtime.service.submitTask({
    prompt: '不用整理了，直接回答今天星期几',
    conversationId: 'conv-multi',
    executeImmediately: true,
    asyncExecution: true
  })

  // Abandoned draft must have been auto-cancelled immediately upon new turn submission!
  assert.equal(runtime.jarvisLedger.getTask(abandonedDraft.task.task_id).status, 'cancelled')

  // Wait for asyncTurn completion
  for (let i = 0; i < 40; i++) {
    if (runtime.jarvisLedger.getTask(asyncTurn.task.task_id)?.status === 'completed') break
    await new Promise(r => setTimeout(r, 15))
  }
  const finishedTurn = runtime.jarvisLedger.getTask(asyncTurn.task.task_id)
  assert.equal(finishedTurn.status, 'completed')
  assert.equal(activeDuringCompletedEvent, false, 'activeRuns lock must clear BEFORE task.completed WS broadcast')

  // Conversation status must now be 'completed' (NOT locked in awaiting_confirmation or running!)
  const compact = runtime.service.getCompactConversations()
  const convMulti = compact.conversations.find(c => c.conversation_id === 'conv-multi')
  assert.equal(convMulti.status, 'completed')
  assert.equal(compact.counts.active, 0)

  // Late structured card update on completed task (e.g. background job progress) must NOT broadcast status='running'!
  const beforeCardCount = transientFrames.length
  runtime.executors.onStructuredCard?.(
    {card_type: 'download_job_card', title: '后台下载完成', status: 'completed', target_path: '~/Movies/demo.mp4', progress_pct: 100},
    {taskId: finishedTurn.task_id, taintLevel: 'T0'}
  )
  assert.equal(transientFrames.length, beforeCardCount + 1)
  const lateCardFrame = transientFrames[transientFrames.length - 1]
  assert.equal(lateCardFrame.payload.status, 'completed')
  assert.equal(lateCardFrame.payload.streaming, false)

  // 4. Hard execution timeout ceiling unlocks stuck executor automatically
  const hung = await runtime.service.submitTask({
    prompt: '永不返回超时测试',
    conversationId: 'conv-timeout'
  })
  assert.equal(hung.task.status, 'failed')
  assert.equal(hung.task.failure_info.code, 'TURN_EXECUTION_TIMEOUT')
  assert.equal(runtime.service.isTaskActivelyExecuting(hung.task.task_id), false)
  assert.equal(runtime.service.getCompactConversations().counts.active, 0)
})

test('Issue 2A: GET /jarvis/v1/models and /api/jarvis/models discover live 2-level Magpie models, cache TTL, refresh=1, quota protection & offline fallback', async t => {
  const rootDir = makeTempDir(t, 'jarvis-models-api-')
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const mockMagpie = await startMockMagpieGateway(t)

  let codexShortPct = 85
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'models-api-epoch',
    enableCoreTools: false,
    hubDispatcher: {
      source: {directory: mockMagpie.magpieDir}
    },
    getLiveQuotas: () => ({
      collected_at: '2026-12-10T11:20:00Z',
      pools: [
        {provider: 'codex', windows: [{name: '5 hours', remaining_pct: codexShortPct, resets_at_utc: '2026-12-10T15:00:00Z'}]}
      ]
    })
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
  })

  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => ({})
  })

  // 1. Canonical GET /jarvis/v1/models
  const res1 = await handleRoute(
    {method: 'GET', headers: {}},
    createMockRes(),
    new URL('http://127.0.0.1/jarvis/v1/models')
  )
  assert.notEqual(res1, JARVIS_NOT_HANDLED)
  assert.equal(res1.ok, true)
  assert.equal(res1.source, 'magpie_live')
  assert.equal(res1.default_model, 'auto')
  assert.equal(res1.auto_option.id, 'auto')
  assert.equal(res1.auto_option.default, true)
  assert.equal(mockMagpie.state.modelsFetches, 1)

  // Verify 2-level groups structure & child model contract fields
  assert.ok(Array.isArray(res1.groups) && res1.groups.length >= 6)
  assert.equal(res1.groups[0].id, 'smart')
  assert.ok(res1.groups[0].models.some(m => m.id === 'auto' && m.default === true))
  assert.ok(res1.groups[0].models.some(m => m.id === 'local'))

  const grokGroup = res1.groups.find(g => g.id === 'grok')
  assert.ok(grokGroup, 'Must include grok provider group')
  assert.equal(grokGroup.model_count, 1)
  const grokModel = grokGroup.models[0]
  for (const field of ['id', 'label', 'group', 'provider', 'description', 'search_text', 'available', 'default']) {
    assert.ok(Object.hasOwn(grokModel, field), `Child model missing required field: ${field}`)
  }
  assert.equal(grokModel.id, 'grok/grok-4.7')
  assert.equal(grokModel.available, true)
  assert.equal(grokModel.default, false)
  assert.ok(grokModel.search_text.includes('grok-4.7'))

  // 2. Alias GET /api/jarvis/models hits TTL cache (0 extra upstream fetches)
  const resAlias = await handleRoute(
    {method: 'GET', headers: {}},
    createMockRes(),
    new URL('http://127.0.0.1/api/jarvis/models')
  )
  assert.equal(resAlias.total_models, res1.total_models)
  assert.equal(mockMagpie.state.modelsFetches, 1, 'TTL cache must avoid redundant /v1/models calls')

  // 3. ?refresh=1 reflects short-window <20% quota protection on codex group
  codexShortPct = 12
  runtime.quotaGuard.invalidatePoolHealthCache()
  const resRefreshed = await handleRoute(
    {method: 'GET', headers: {}},
    createMockRes(),
    new URL('http://127.0.0.1/api/jarvis/models?refresh=1')
  )
  assert.equal(mockMagpie.state.modelsFetches, 2)
  const codexItem = resRefreshed.models.find(m => m.id === 'codex/gpt-6.2-sol')
  assert.equal(codexItem.available, false, 'Short-window protected provider model must report available=false')
  assert.equal(resRefreshed.auto_option.available, true, 'Auto smart-routing remains available')

  // 4. Offline Magpie gracefully falls back to fallback_catalog
  const offlineRuntime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'offline-models-epoch',
    enableCoreTools: false,
    magpieGatewayUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => { throw new Error('ECONNREFUSED') }
  })
  t.after(() => {
    try { offlineRuntime.close() } catch {}
  })
  const offlineCatalog = await offlineRuntime.getMagpieModelsCatalog({refresh: true})
  assert.equal(offlineCatalog.source, 'fallback_catalog')
  assert.ok(offlineCatalog.groups.length >= 2)
  assert.ok(offlineCatalog.models.some(m => m.id === 'auto' && m.default === true))
})

test('Issue 2B: Chat submission (POST /jarvis/v1/tasks & /api/jarvis/tasks) honors user-selected Magpie model end-to-end across Fast-Lane, Deep-Lane, and Native Bridges', async t => {
  const rootDir = makeTempDir(t, 'jarvis-model-routing-')
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const mockMagpie = await startMockMagpieGateway(t)

  let dshBridgeCalled = 0
  let codexBridgeModels = []
  const manager = new JarvisNativeAgentSessionManager({
    rootDir,
    dshBridge: {
      probeStatus: async () => ({ready: true, protocol: 'dsh-ws-v1', summary_zh: 'ready'}),
      runTurn: async () => {
        dshBridgeCalled += 1
        return {text: 'DSH本机回复（不应覆盖Magpie显式模型）', model: 'deepseek-harness', usage: {}}
      },
      close() {}
    },
    codexBridge: {
      probeStatus: async () => ({ready: true, warm: true, protocol: 'codex-app-server-v2', summary_zh: 'ready'}),
      runTurn: async ({preferredModel}) => {
        codexBridgeModels.push(preferredModel)
        return {text: `Codex原生回复(${preferredModel})`, model: preferredModel || 'gpt-6.2-sol', sessionId: 'c-1', usage: {}}
      },
      close() {}
    },
    enableAcp: false
  })

  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'model-e2e-epoch',
    enableCoreTools: false,
    agentSessionManager: manager,
    enableNativeBridges: true,
    hubDispatcher: {
      source: {directory: mockMagpie.magpieDir},
      gateway: {
        issue: async () => ({id: 'abcd1234ef56', key: 'k-test', expiresAt: new Date(Date.now() + 600_000).toISOString()}),
        command: async () => '',
        revoke: async () => {}
      }
    }
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
  })

  let pendingBody = {}
  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => pendingBody
  })

  // 1. Explicit Magpie model via `model` field on POST /api/jarvis/tasks -> honored directly on Magpie!
  pendingBody = {
    prompt: '请用一句话介绍自己',
    model: 'grok/grok-4.7',
    conversation_id: 'conv-model-1',
    source_surface: 'web'
  }
  const r1 = await handleRoute({method: 'POST', headers: {}}, createMockRes(), new URL('http://127.0.0.1/api/jarvis/tasks'))
  assert.equal(r1.task.status, 'completed')
  assert.equal(r1.task.preferred_model, 'grok/grok-4.7')
  assert.equal(r1.task.selected_model, 'grok/grok-4.7')
  assert.match(r1.task.final_result.summary_markdown, /回复自 grok\/grok-4.7/)
  assert.equal(mockMagpie.state.chatRequests.at(-1).body.model, 'grok/grok-4.7')

  // 2. Explicit Magpie model WITH `@深度` (deep lane!) -> DSH native bridge must NOT hijack/override `workbuddy/glm-5.3`!
  pendingBody = {
    prompt: '@深度 推导一下一致性哈希环的负载方差',
    model: 'workbuddy/glm-5.3',
    conversation_id: 'conv-model-1',
    source_surface: 'mac'
  }
  const r2 = await handleRoute({method: 'POST', headers: {}}, createMockRes(), new URL('http://127.0.0.1/jarvis/v1/tasks'))
  assert.equal(r2.task.status, 'completed')
  assert.equal(dshBridgeCalled, 0, 'DSH native bridge must not override explicit Magpie model in @深度 lane')
  assert.equal(r2.task.selected_model, 'workbuddy/glm-5.3')
  assert.equal(mockMagpie.state.chatRequests.at(-1).body.model, 'workbuddy/glm-5.3')

  // 3. Explicit cross-provider Magpie model WITH `manual_executor: 'codex'` -> routes to `codex-aeon/gpt-6.2-astra` on Magpie instead of local codex CLI default!
  pendingBody = {
    prompt: '审查这段并发锁',
    manual_executor: 'codex',
    model: 'codex-aeon/gpt-6.2-astra',
    conversation_id: 'conv-model-2',
    source_surface: 'mac'
  }
  const r3 = await handleRoute({method: 'POST', headers: {}}, createMockRes(), new URL('http://127.0.0.1/jarvis/v1/tasks'))
  assert.equal(r3.task.status, 'completed')
  assert.equal(codexBridgeModels.length, 0, 'codex-aeon provider must go to Magpie gateway instead of local codex CLI override')
  assert.equal(r3.task.selected_model, 'codex-aeon/gpt-6.2-astra')
  assert.equal(mockMagpie.state.chatRequests.at(-1).body.model, 'codex-aeon/gpt-6.2-astra')

  // 4. `model: 'auto'` uses smart-routing default without locking preferred_model, and `model: 'local'` enforces @本地 airgap!
  const beforeReqs = mockMagpie.state.chatRequests.length
  pendingBody = {
    prompt: '简短打个招呼',
    model: 'auto',
    conversation_id: 'conv-model-3',
    source_surface: 'web'
  }
  const rAuto = await handleRoute({method: 'POST', headers: {}}, createMockRes(), new URL('http://127.0.0.1/jarvis/v1/tasks'))
  assert.equal(rAuto.task.status, 'completed')
  assert.equal(rAuto.task.preferred_model ?? null, null)
  assert.equal(mockMagpie.state.chatRequests.length, beforeReqs + 1)

  const reqsBeforeLocal = mockMagpie.state.chatRequests.length
  pendingBody = {
    prompt: '这句绝不能发往云端',
    model: 'local',
    conversation_id: 'conv-model-local',
    source_surface: 'mac'
  }
  const rLocal = await handleRoute({method: 'POST', headers: {}}, createMockRes(), new URL('http://127.0.0.1/jarvis/v1/tasks'))
  assert.equal(rLocal.task.status, 'completed')
  assert.equal(rLocal.task.routing_decision.orchestration_mode, 'local')
  assert.equal(mockMagpie.state.chatRequests.length, reqsBeforeLocal, 'model=local must make 0 cloud/Magpie requests')

  // 5. AntigravityAcpBridge._selectModelId strips antigravity/ prefix and matches -high variant
  const acp = new AntigravityAcpBridge()
  acp.availableModels = [{modelId: 'gemini-4-neon-high'}, {modelId: 'gemini-4-carbon-high'}, {modelId: 'claude-opus-5-5-high'}]
  assert.equal(acp._selectModelId('gemini', 'antigravity/gemini-4-carbon'), 'gemini-4-carbon-high')
  assert.equal(acp._selectModelId('claude', 'antigravity/claude-opus-5-5'), 'claude-opus-5-5-high')
})

test('Web CSP Coordination: GET /jarvis/v1/image-proxy enforces SSRF guard, strips Referer, and serves safe image/* alongside task output artifacts', async t => {
  const rootDir = makeTempDir(t, 'jarvis-img-proxy-')
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  let sawUpstreamHeaders = null

  const imgServer = http.createServer((req, res) => {
    sawUpstreamHeaders = req.headers
    if (req.url === '/redirect-private') {
      res.writeHead(302, {Location: 'http://127.0.0.1:22/secret.png'})
      res.end()
      return
    }
    if (req.url === '/not-an-image') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
      res.end('<html>not image</html>')
      return
    }
    if (req.url === '/evil-image-mime') {
      res.writeHead(200, {'Content-Type': 'image/x-evil-script'})
      res.end('<script>alert(1)</script>')
      return
    }
    res.writeHead(200, {'Content-Type': 'image/png'})
    res.end(pngBytes)
  })
  imgServer.listen(0, '127.0.0.1')
  await once(imgServer, 'listening')
  const imgPort = imgServer.address().port
  t.after(() => {
    try { imgServer.closeAllConnections?.() } catch {}
    try { imgServer.close() } catch {}
  })

  // 1. Default strict SSRF runtime blocks loopback, private LAN, cloud metadata, and DNS-rebinding to private IP
  const strictRuntime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'ssrf-strict-epoch',
    enableCoreTools: false,
    allowLoopbackMediaForTest: false,
    dnsLookupImpl: async host => {
      if (host === 'rebind.example.com') return [{address: '10.0.0.8', family: 4}]
      return [{address: '93.184.216.34', family: 4}]
    },
    fetchImpl: async urlStr => {
      if (String(urlStr).includes('cdn.example.com/redirect-private')) {
        return {
          ok: false,
          status: 302,
          headers: new Map([['location', 'http://192.168.1.1/router.png']])
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'image/png'], ['content-length', String(pngBytes.length)]]),
        arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength)
      }
    }
  })
  t.after(() => {
    try { strictRuntime.close() } catch {}
    try { db.close() } catch {}
  })

  const strictRouter = createJarvisRouter({
    runtime: strictRuntime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => false,
    sameOriginWrite: () => false,
    body: async () => ({})
  })

  for (const blockedUrl of [
    `http://127.0.0.1:${imgPort}/photo.png`,
    'http://[::ffff:127.0.0.1]:3425/x.png',
    'http://[0:0:0:0:0:ffff:7f00:1]:3425/x.png',
    'http://[::127.0.0.1]:3425/x.png',
    'http://[64:ff9b::127.0.0.1]/x.png',
    'http://[0000:0000:0000:0000:0000:0000:0000:0001]:3425/x.png',
    'http://[fe80::1]/x.png',
    'http://[fd00::1]/x.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10/a.png',
    'https://rebind.example.com/a.png',
    'https://cdn.example.com/redirect-private',
    'file:///etc/passwd'
  ]) {
    await assert.rejects(
      () => strictRouter(
        {method: 'GET', headers: {}},
        createMockRes(),
        new URL(`http://127.0.0.1/jarvis/v1/image-proxy?url=${encodeURIComponent(blockedUrl)}`)
      ),
      err => err?.status === 403
    )
  }

  // Public CDN image succeeds with nosniff + SVG-safe CSP
  const okMockRes = createMockRes()
  const okOut = await strictRouter(
    {method: 'GET', headers: {referer: 'http://127.0.0.1:42861/?view=jarvis', cookie: 'session=secret'}},
    okMockRes,
    new URL(`http://127.0.0.1/jarvis/v1/image-proxy?url=${encodeURIComponent('https://cdn.example.com/photo.png')}`)
  )
  assert.equal(okOut, JARVIS_STREAMED)
  assert.equal(okMockRes.statusCode, 200)
  assert.equal(okMockRes.headers['content-type'], 'image/png')
  assert.equal(okMockRes.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(okMockRes.bodyBuffer(), pngBytes)

  // Real HTTP hop test (with allowLoopbackMediaForTest=true) verifies Referer/Cookie stripping & non-image 415 rejection
  const testLoopbackRuntime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'loopback-img-epoch',
    enableCoreTools: false,
    allowLoopbackMediaForTest: true
  })
  t.after(() => {
    try { testLoopbackRuntime.close() } catch {}
  })
  const loopbackRouter = createJarvisRouter({
    runtime: testLoopbackRuntime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => ({})
  })

  const liveRes = createMockRes()
  await loopbackRouter(
    {method: 'GET', headers: {referer: 'http://127.0.0.1:42861/', cookie: 'hub_tok=123'}},
    liveRes,
    new URL(`http://127.0.0.1/api/jarvis/image-proxy?url=${encodeURIComponent(`http://127.0.0.1:${imgPort}/real.png`)}`)
  )
  assert.equal(liveRes.statusCode, 200)
  assert.equal(sawUpstreamHeaders.referer, undefined, 'Proxy must strip Referer to prevent hotlink blocks')
  assert.equal(sawUpstreamHeaders.cookie, undefined, 'Proxy must never leak Hub cookies upstream')

  await assert.rejects(
    () => loopbackRouter(
      {method: 'GET', headers: {}},
      createMockRes(),
      new URL(`http://127.0.0.1/jarvis/v1/image-proxy?url=${encodeURIComponent(`http://127.0.0.1:${imgPort}/not-an-image`)}`)
    ),
    err => err?.status === 415
  )

  await assert.rejects(
    () => loopbackRouter(
      {method: 'GET', headers: {}},
      createMockRes(),
      new URL(`http://127.0.0.1/jarvis/v1/image-proxy?url=${encodeURIComponent(`http://127.0.0.1:${imgPort}/evil-image-mime`)}`)
    ),
    err => err?.status === 415
  )

  // Local generated task artifact endpoint serves isolated outputs/<file> and blocks path traversal
  const createdTask = testLoopbackRuntime.jarvisLedger.createTask({
    prompt: '生成测试图',
    sourceSurface: 'web'
  }).task
  testLoopbackRuntime.jarvisLedger.writeOutputArtifact(createdTask.task_id, {
    filename: 'gen.png',
    kind: 'image',
    mimeType: 'image/png',
    content: pngBytes
  })
  const artRes = createMockRes()
  const artOut = await loopbackRouter(
    {method: 'GET', headers: {}},
    artRes,
    new URL(`http://127.0.0.1/jarvis/v1/tasks/${encodeURIComponent(createdTask.task_id)}/artifacts/outputs/gen.png`)
  )
  assert.equal(artOut, JARVIS_STREAMED)
  assert.equal(artRes.statusCode, 200)
  assert.equal(artRes.headers['content-type'], 'image/png')
  assert.deepEqual(artRes.bodyBuffer(), pngBytes)
})
