import fs from 'node:fs'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {JarvisOrchestrationEngine} from './orchestration-engine.mjs'
import {evaluatePermissionGate, issueConfirmationToken} from './permissions.mjs'
import {buildRetryOptions} from './router.mjs'

function resolveCapabilityAndRisk(routeResult, actionParams = {}) {
  const execId = routeResult.executor_ref?.executor_id
  const subIntent = routeResult.sub_intent
  const taskType = routeResult.routing_decision?.task_type

  if (execId === 'magpie-quota-executor') {
    return {capabilityId: 'magpie.quota.read', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'knowledge-index-executor') {
    const cap = actionParams.capability_id || subIntent || 'knowledge.search'
    if (cap === 'knowledge.archive.organize') {
      const moveCount = Array.isArray(actionParams.moves) ? actionParams.moves.length : 0
      return {
        capabilityId: 'knowledge.archive.organize',
        riskLevel: 'L2',
        irreversible: false,
        hasRollbackSnapshot: moveCount > 0 && moveCount < 20 && actionParams.require_confirm !== true
      }
    }
    if (cap === 'knowledge.docs_photos.search') {
      return {capabilityId: 'knowledge.docs_photos.search', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
    }
    return {capabilityId: 'knowledge.search', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'android-device-executor') {
    const cap = actionParams.capability_id || subIntent || 'android.status.read'
    return {capabilityId: cap, riskLevel: cap === 'android.share.ingest' ? 'L1' : 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'win-worker-executor') {
    const cap = actionParams.capability_id || subIntent || 'win.health.read'
    if (cap === 'win.files.trash') return {capabilityId: cap, riskLevel: 'L3', irreversible: true, hasRollbackSnapshot: false}
    if (cap === 'win.files.organize' || cap === 'win.workspace.script') {
      return {capabilityId: cap, riskLevel: 'L2', irreversible: false, hasRollbackSnapshot: actionParams.require_confirm !== true && cap === 'win.files.organize'}
    }
    return {capabilityId: 'win.health.read', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'cloud-server-executor') {
    const cap = actionParams.capability_id || subIntent || 'cloud.health.read'
    if (cap === 'cloud.instance.restart_or_scale') return {capabilityId: cap, riskLevel: 'L3', irreversible: true, hasRollbackSnapshot: false}
    if (cap === 'cloud.ops.script') return {capabilityId: cap, riskLevel: 'L2', irreversible: false, hasRollbackSnapshot: false}
    return {capabilityId: cap === 'cloud.logs.tail' ? 'cloud.logs.tail' : 'cloud.health.read', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'gpu-job-executor') {
    const cap = actionParams.capability_id || subIntent || 'gpu.status.read'
    if (cap === 'gpu.instance.billing_control') return {capabilityId: cap, riskLevel: 'L3', irreversible: true, hasRollbackSnapshot: false}
    if (cap === 'gpu.job.submit') return {capabilityId: cap, riskLevel: 'L1', irreversible: false, hasRollbackSnapshot: false}
    return {capabilityId: 'gpu.status.read', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }
  if (execId === 'mac-local-executor') {
    const cap = actionParams.capability_id || subIntent || 'mac.disk.scan'
    if (cap === 'mac.files.trash') {
      return {capabilityId: 'mac.files.trash', riskLevel: 'L3', irreversible: true, hasRollbackSnapshot: false}
    }
    if (cap === 'mac.files.move') {
      const moveCount = Array.isArray(actionParams.moves) ? actionParams.moves.length : 0
      return {
        capabilityId: 'mac.files.move',
        riskLevel: 'L2',
        irreversible: false,
        hasRollbackSnapshot: moveCount > 0 && moveCount < 20 && actionParams.require_confirm !== true
      }
    }
    if (cap === 'mac.files.search') {
      return {capabilityId: 'mac.files.search', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
    }
    return {capabilityId: 'mac.disk.scan', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
  }

  if (taskType === 'coding') {
    return {capabilityId: 'agent.code.worktree_edit', riskLevel: 'L2', irreversible: false, hasRollbackSnapshot: true}
  }
  if (taskType === 'content_generation') {
    return {capabilityId: 'agent.content.generate', riskLevel: 'L1', irreversible: false, hasRollbackSnapshot: false}
  }
  return {capabilityId: 'agent.qa.answer', riskLevel: 'L0', irreversible: false, hasRollbackSnapshot: false}
}

export class JarvisCoreService {
  constructor({jarvisLedger, memoryStore = null, telemetryStore = null, quotaGuard, router, executors, signingSecret = null, orchestrationTimeoutMs = null, nowFn = () => Date.now()}) {
    this.jarvisLedger = jarvisLedger
    this.memoryStore = memoryStore || null
    this.telemetryStore = telemetryStore || null
    this.quotaGuard = quotaGuard
    this.router = router
    this.executors = executors
    this.signingSecret = signingSecret || randomBytes(32).toString('hex')
    this.coreConsumedNonces = new Set()
    this.pendingActionParams = new Map()
    this.activeRuns = new Map()
    this.cancellingTaskIds = new Set()
    this._turnTrackers = new Map()
    this.nowFn = nowFn
    this.orchestrationEngine = new JarvisOrchestrationEngine({
      jarvisLedger,
      quotaGuard,
      executors,
      timeoutMs: orchestrationTimeoutMs,
      nowFn
    })
  }

  _startTurnTracker(taskId, meta = {}) {
    if (!taskId) return
    try {
      if (this._turnTrackers.size >= 512) {
        const oldestKey = this._turnTrackers.keys().next().value
        if (oldestKey) this._turnTrackers.delete(oldestKey)
      }
      this._turnTrackers.set(taskId, {
        startedAtMs: Number.isFinite(Number(meta.startedAtMs)) ? Number(meta.startedAtMs) : this.nowFn(),
        firstFrameAtMs: null,
        lane: meta.lane || null,
        subIntent: meta.subIntent || null,
        routeCategory: meta.routeCategory || null,
        capabilityId: meta.capabilityId || null,
        riskLevel: meta.riskLevel || null,
        executorId: meta.executorId || null,
        executorType: meta.executorType || null,
        modelId: meta.modelId ?? null,
        orchestrationMode: meta.orchestrationMode || null,
        manualOverride: meta.manualOverride ?? null
      })
    } catch {}
  }

  markTurnFirstFrame(taskId, nowMs = this.nowFn()) {
    if (!taskId) return
    try {
      const tracker = this._turnTrackers.get(taskId)
      if (tracker && tracker.firstFrameAtMs === null) {
        tracker.firstFrameAtMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : this.nowFn()
      }
    } catch {}
  }

  _emitTurnTelemetry(task, {
    outcome,
    failureCategory = null,
    failureCode = null,
    lane = null,
    subIntent = null,
    routeCategory = null,
    executorId = null,
    executorType = null,
    modelId = undefined,
    capabilityId = null,
    riskLevel = null,
    orchestrationMode = null,
    manualOverride = undefined,
    firstFrameMs = null,
    durationMs = null,
    memoryContext = null,
    quotaUsage = null,
    nowMs = this.nowFn()
  } = {}) {
    if (!this.telemetryStore || typeof this.telemetryStore.recordTurn !== 'function') return
    try {
      const taskId = task?.task_id || null
      const tracker = taskId ? this._turnTrackers.get(taskId) : null
      if (taskId) this._turnTrackers.delete(taskId)

      const startedAtMs = tracker?.startedAtMs ?? null
      const elapsedMs = startedAtMs !== null ? Math.max(0, nowMs - startedAtMs) : null
      const usageDur = Number(quotaUsage?.duration_ms)
      const totalDurationMs = Number.isFinite(Number(durationMs)) && durationMs !== null
        ? Math.max(0, Math.round(Number(durationMs)))
        : (elapsedMs !== null && elapsedMs > 0
          ? Math.round(elapsedMs)
          : (Number.isFinite(usageDur) && usageDur >= 0 ? Math.round(usageDur) : (elapsedMs ?? 0)))

      let resolvedFirstFrameMs = null
      if (firstFrameMs !== null && firstFrameMs !== undefined && Number.isFinite(Number(firstFrameMs))) {
        resolvedFirstFrameMs = Math.max(0, Math.round(Number(firstFrameMs)))
      } else if (tracker && tracker.firstFrameAtMs !== null && startedAtMs !== null) {
        resolvedFirstFrameMs = Math.max(0, Math.round(tracker.firstFrameAtMs - startedAtMs))
      }

      const memMeta = memoryContext || (taskId && typeof this.memoryStore?.getTaskInjectionMeta === 'function'
        ? this.memoryStore.getTaskInjectionMeta(taskId)
        : null)
      const usage = quotaUsage || task?.quota_usage || null
      const rd = task?.routing_decision || {}
      const er = task?.executor_ref || {}

      this.telemetryStore.recordTurn({
        task_id: taskId,
        conversation_id: task?.external_conversation_id || null,
        source_surface: task?.source_surface || 'unknown',
        route_category: routeCategory || tracker?.routeCategory || rd.task_type || 'unknown',
        sub_intent: subIntent || tracker?.subIntent || null,
        lane: lane || tracker?.lane || 'unknown',
        executor_id: executorId || tracker?.executorId || er.executor_id || rd.target_executor || 'unknown',
        executor_type: executorType || tracker?.executorType || er.executor_type || 'unknown',
        model_id: modelId !== undefined ? modelId : (tracker?.modelId !== undefined ? tracker.modelId : (er.model_id ?? null)),
        capability_id: capabilityId || tracker?.capabilityId || null,
        risk_level: riskLevel || tracker?.riskLevel || task?.pending_confirmation?.risk_level || 'unknown',
        orchestration_mode: orchestrationMode || tracker?.orchestrationMode || rd.orchestration_mode || 'none',
        manual_override: manualOverride !== undefined ? manualOverride : (tracker?.manualOverride ?? Boolean(rd.manual_override)),
        outcome,
        failure_category: failureCategory,
        failure_code: failureCode,
        first_frame_ms: resolvedFirstFrameMs,
        total_duration_ms: totalDurationMs,
        memory_enabled: memMeta ? Boolean(memMeta.enabled) : false,
        memory_injected_count: Number(memMeta?.injected_count || 0),
        memory_injected_bytes: Number(memMeta?.bytes_used || 0),
        memory_budget_bytes: Number(memMeta?.budget_bytes || 0),
        memory_candidate_count: Number(memMeta?.matched_count || 0),
        quota_pool_name: usage?.pool_name ?? null,
        input_tokens: usage?.input_tokens ?? null,
        output_tokens: usage?.output_tokens ?? null,
        estimated_cost_usd: usage?.estimated_cost_usd ?? null,
        quota_pct_delta: usage?.quota_pct_delta ?? null
      }, {nowMs})
    } catch {}
  }

  getDirectivesCatalog() {
    return this.orchestrationEngine.getDirectivesCatalog()
  }

  readTaskRawOutputs(taskId) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) return []
    const baseDir = this.jarvisLedger.taskWorkspaceDir(taskId)
    const participants = task.orchestration_view?.participants || []
    return participants.map(p => {
      let content = ''
      if (p.output_ref && p.output_ref.startsWith('outputs/')) {
        const full = path.join(baseDir, p.output_ref)
        try {
          if (fs.existsSync(full)) content = fs.readFileSync(full, 'utf8').slice(0, 8000)
        } catch {}
      }
      return {
        participant_id: p.participant_id,
        role: p.role,
        executor_id: p.executor_id,
        status: p.status,
        output_ref: p.output_ref || null,
        content: content || p.error_code || ''
      }
    })
  }

  getCompactConversations({limit = 60, hubConversationLinks = {}} = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60))
    const queryLimit = Math.max(safeLimit * 4, 200)
    const links = hubConversationLinks && typeof hubConversationLinks === 'object' ? hubConversationLinks : {}

    const rows = typeof this.jarvisLedger.listTaskSummaries === 'function'
      ? this.jarvisLedger.listTaskSummaries({limit: queryLimit})
      : this.jarvisLedger.listTasks({limit: queryLimit}).map(t => ({
          task_id: t.task_id,
          external_conversation_id: t.external_conversation_id,
          hub_task_id: t.hub_task_id || null,
          seq: t.seq,
          status: t.status,
          source_surface: t.source_surface,
          target_executor: t.routing_decision?.target_executor || null,
          original_prompt: t.original_prompt,
          created_at: t.created_at,
          updated_at: t.updated_at,
          has_svg: /<svg\b[^>]*>[\s\S]*?<\/svg>/i.test(String(t.final_result?.summary_markdown || '')) ? 1 : 0,
          has_code_artifact: /```(?:html|mermaid|svg)\b/i.test(String(t.final_result?.summary_markdown || '')) ? 1 : 0
        }))

    let activeCount = 0
    let awaitingConfirmationCount = 0
    const byConv = new Map()
    for (const r of rows) {
      if (r.status === 'created' || r.status === 'routed' || r.status === 'running') activeCount += 1
      else if (r.status === 'awaiting_confirmation') awaitingConfirmationCount += 1

      const key = String(r.external_conversation_id || r.task_id || '').trim()
      if (!key) continue
      let list = byConv.get(key)
      if (!list) {
        list = []
        byConv.set(key, list)
      }
      list.push(r)
    }

    const greetingRe = /^(?:你好|您好|嗨|哈喽|在吗|在不在|hi|hello|hey|test|测试)$/i
    const items = []
    for (const [convId, list] of byConv.entries()) {
      // Rows arrive in seq DESC order; reverse to ASC in O(k) without full sort if already descending
      const asc = list.length > 1 ? [...list].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0)) : list
      const first = asc[0]
      const latest = asc[asc.length - 1]
      const picked = asc.find(t => {
        const cleaned = String(t.original_prompt || '').replace(/[\s，,。\.？?！!~～\-_、:：;；]+/g, '').trim()
        return cleaned && !greetingRe.test(cleaned)
      }) || first
      const rawTitle = String(picked?.original_prompt || '未命名对话').replace(/\s+/g, ' ').trim()
      let hasSvg = false
      let hasArtifact = false
      let isRunning = false
      let awaiting = false
      let fallbackHubTaskId = null
      for (const t of asc) {
        if (t.has_svg) hasSvg = true
        if (t.has_svg || t.has_code_artifact) hasArtifact = true
        if (t.status === 'created' || t.status === 'routed' || t.status === 'running') isRunning = true
        if (t.status === 'awaiting_confirmation') awaiting = true
        if (t.hub_task_id) fallbackHubTaskId = t.hub_task_id
      }
      items.push({
        conversation_id: convId,
        hub_task_id: links[convId] || fallbackHubTaskId || null,
        title: rawTitle.length > 44 ? `${rawTitle.slice(0, 44)}…` : rawTitle,
        turn_count: asc.length,
        latest_seq: Number(latest?.seq || 0),
        latest_task_id: latest?.task_id || null,
        status: awaiting ? 'awaiting_confirmation' : (isRunning ? 'running' : (latest?.status || 'completed')),
        source_surface: latest?.source_surface || 'mac',
        executor_id: latest?.target_executor || null,
        has_svg: hasSvg,
        has_artifact: hasArtifact,
        updated_at: latest?.updated_at || latest?.created_at || null
      })
    }
    items.sort((a, b) => b.latest_seq - a.latest_seq)
    const sliced = items.slice(0, safeLimit)
    // Scope hub_conversation_links strictly to the returned page so boot payload stays O(limit), never O(N)!
    const scopedLinks = {}
    for (const conv of sliced) {
      if (conv.hub_task_id) {
        scopedLinks[conv.conversation_id] = conv.hub_task_id
      }
    }

    const poolHealth = this.quotaGuard
      ? (typeof this.quotaGuard.getPoolHealth === 'function' ? this.quotaGuard.getPoolHealth() : this.quotaGuard.getSnapshot())
      : null

    return {
      contract_version: '1.0',
      epoch: this.jarvisLedger.epoch,
      seq: this.jarvisLedger.currentSeq(),
      total_conversations: items.length,
      counts: {
        total: rows.length,
        active: activeCount,
        awaiting_confirmation: awaitingConfirmationCount
      },
      quotas: poolHealth
        ? {
            collected_at: poolHealth.collected_at,
            tightest_remaining_pct: poolHealth.tightest_remaining_pct,
            protection_floor_pct: poolHealth.protection_floor_pct,
            protected_pools: poolHealth.protected_pools,
            expiring_48h: poolHealth.expiring_48h
          }
        : null,
      hub_conversation_links: scopedLinks,
      conversations: sliced
    }
  }

  getState({limit = 30} = {}) {
    const tasks = this.jarvisLedger.listTasks({limit})
    const activeCount = tasks.filter(t => ['created', 'routed', 'running'].includes(t.status)).length
    const awaitingConfirmationCount = tasks.filter(t => t.status === 'awaiting_confirmation').length
    return {
      contract_version: '1.0',
      epoch: this.jarvisLedger.epoch,
      seq: this.jarvisLedger.currentSeq(),
      generated_at: new Date(this.nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      counts: {
        total: tasks.length,
        active: activeCount,
        awaiting_confirmation: awaitingConfirmationCount
      },
      tasks,
      quotas: this.quotaGuard.getSnapshot(),
      executors: this.executors.listManifests()
    }
  }

  async submitTask({
    prompt,
    sourceSurface = 'mac',
    contextMeta = null,
    attachments = [],
    manualExecutor = null,
    idempotencyKey = null,
    conversationId = null,
    actionParams = {},
    executeImmediately = true,
    asyncExecution = false
  }) {
    const safePrompt = String(prompt ?? '').trim()
    if (!safePrompt) {
      throw Object.assign(new Error('任务需求内容不能为空'), {status: 400, code: 'EMPTY_PROMPT'})
    }

    // Zero-Block Fast-Lane Launch for L0/L1 async_execution:true non-attachment chat:
    // Routes deterministically against cached getPoolHealth(), collapses created->routed->running
    // into a single deferred fast persist, and fires Magpie SSE immediately at t < 2.5ms.
    // L2/L3 approval gates, @本地, orchestration directives, attachments, and sync calls stay strictly synchronous fail-closed.
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0
    if (
      executeImmediately &&
      asyncExecution &&
      !hasAttachments &&
      typeof this.jarvisLedger.createRunningTaskFast === 'function'
    ) {
      if (idempotencyKey) {
        const existing = this.jarvisLedger.getTaskByIdempotencyKey(String(idempotencyKey).trim())
        if (existing) return {task: existing, deduplicated: true}
      }

      const routed = await this.router.route({
        prompt: safePrompt,
        attachments: [],
        manualExecutor
      })
      const orchMode = routed.routing_decision?.orchestration_mode || 'none'
      const canFastLaunch = Boolean(
        routed.ok &&
        routed.execution_lane === 'fast' &&
        orchMode !== 'local' &&
        !['blind', 'review', 'parallel'].includes(orchMode) &&
        routed.executor_ref?.executor_type === 'agent'
      )

      if (canFastLaunch) {
        const capInfo = resolveCapabilityAndRisk(routed, actionParams)
        if (capInfo.riskLevel === 'L0' || capInfo.riskLevel === 'L1') {
          const effectiveActionParams = {
            ...actionParams,
            ...(routed.execution_lane ? {execution_lane: routed.execution_lane} : {}),
            ...(routed.sub_intent ? {sub_intent: routed.sub_intent} : {})
          }
          const actionScope = {
            capability_id: capInfo.capabilityId,
            targets: [effectiveActionParams.root_dir || routed.executor_ref.executor_id],
            summary: effectiveActionParams.summary || `${capInfo.capabilityId}: ${safePrompt.slice(0, 80)}`,
            irreversible: false,
            estimated_cost_usd: Number(effectiveActionParams.estimated_cost_usd || 0)
          }
          const gate = evaluatePermissionGate({
            taskId: 'preflight',
            stepId: `step-${capInfo.capabilityId}`,
            riskLevel: capInfo.riskLevel,
            capabilityId: capInfo.capabilityId,
            actionScope,
            targetDeviceId: routed.executor_ref.node_id,
            hasRollbackSnapshot: capInfo.hasRollbackSnapshot,
            nowMs: this.nowFn()
          })
          if (gate.allowed) {
            const turnStartedAt = this.nowFn()
            const {task: runningTask, deduplicated} = this.jarvisLedger.createRunningTaskFast({
              prompt: safePrompt,
              sourceSurface,
              contextMeta,
              idempotencyKey,
              externalConversationId: conversationId,
              routingDecision: routed.routing_decision,
              executorRef: routed.executor_ref,
              progressStep: '正在思考并生成回复…',
              progressPercent: 35,
              timelineSummary: `开始执行 ${capInfo.capabilityId}（风险级 ${gate.risk_level}）`,
              nowMs: turnStartedAt
            })
            if (deduplicated) return {task: runningTask, deduplicated: true}

            this._startTurnTracker(runningTask.task_id, {
              startedAtMs: turnStartedAt,
              lane: routed.execution_lane || 'fast',
              subIntent: routed.sub_intent || null,
              routeCategory: routed.routing_decision?.task_type || 'simple_qa',
              capabilityId: capInfo.capabilityId,
              riskLevel: gate.risk_level,
              executorId: routed.executor_ref.executor_id,
              executorType: routed.executor_ref.executor_type,
              modelId: routed.executor_ref.model_id ?? null,
              orchestrationMode: routed.routing_decision?.orchestration_mode || 'none',
              manualOverride: Boolean(routed.routing_decision?.manual_override)
            })

            void this._executeRunningTask(runningTask, {
              capabilityId: capInfo.capabilityId,
              riskLevel: gate.risk_level,
              executorId: routed.executor_ref.executor_id,
              args: effectiveActionParams,
              actionScope,
              confirmationToken: null,
              confirmation: {required: false, decision: 'not_required'}
            })
            return {task: runningTask, deduplicated: false}
          }
        }
      }

      // Non-fast-lane or gated task: fall through to standard synchronous path reusing `routed`!
      const {task: created, deduplicated} = this.jarvisLedger.createTask({
        prompt: safePrompt,
        sourceSurface,
        contextMeta,
        attachments: [],
        idempotencyKey,
        externalConversationId: conversationId,
        nowMs: this.nowFn()
      })
      if (deduplicated) return {task: created, deduplicated: true}

      return this._routeAndMaybeRun(created.task_id, {
        manualExecutor,
        actionParams,
        executeImmediately,
        asyncExecution,
        precomputedRoute: routed
      })
    }

    const {task: created, deduplicated} = this.jarvisLedger.createTask({
      prompt: safePrompt,
      sourceSurface,
      contextMeta,
      attachments,
      idempotencyKey,
      externalConversationId: conversationId,
      nowMs: this.nowFn()
    })
    if (deduplicated) return {task: created, deduplicated: true}

    return this._routeAndMaybeRun(created.task_id, {
      manualExecutor,
      actionParams,
      executeImmediately,
      asyncExecution
    })
  }

  async rerouteTask(taskId, {targetExecutor, actionParams = {}, executeImmediately = true, asyncExecution = false}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status === 'completed' || task.status === 'cancelled') {
      throw Object.assign(new Error('已终结任务不能改派，请发起新任务'), {status: 409, code: 'TASK_ALREADY_TERMINAL'})
    }
    return this._routeAndMaybeRun(taskId, {
      manualExecutor: targetExecutor,
      actionParams,
      executeImmediately,
      asyncExecution
    })
  }

  async retryTask(taskId, {actionId = 'retry_same', targetExecutor = null, actionParams = {}, asyncExecution = false} = {}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (['retry_failed', 'switch_fallback', 'continue_partial', 'revise_draft'].includes(actionId)) {
      return this.handleOrchestrationAction(taskId, {action: actionId, targetExecutor, actionParams})
    }
    if (task.orchestration_view?.fallback_state?.degraded) {
      const mapped = actionId === 'retry_same'
        ? 'retry_failed'
        : (actionId === 'switch_executor' ? 'switch_fallback' : (actionId === 'switch_local' ? 'continue_partial' : null))
      if (mapped) {
        return this.handleOrchestrationAction(taskId, {action: mapped, targetExecutor, actionParams})
      }
    }
    if (task.status !== 'failed') {
      throw Object.assign(new Error('仅已失败任务支持一键重试'), {status: 409, code: 'TASK_NOT_FAILED'})
    }
    if (actionId === 'cancel') {
      return {task: this.cancelTask(taskId, {reason: '用户从失败重试卡片选择取消'}), deduplicated: false}
    }
    const nextExecutor = actionId === 'switch_local'
      ? 'dsh'
      : (targetExecutor || task.routing_decision?.target_executor || null)
    return this._routeAndMaybeRun(taskId, {
      manualExecutor: nextExecutor,
      forceLocal: actionId === 'switch_local',
      actionParams,
      executeImmediately: true,
      asyncExecution
    })
  }

  async handleOrchestrationAction(taskId, {action, targetExecutor = null, actionParams = {}} = {}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status === 'cancelled') {
      throw Object.assign(new Error('已取消任务不能执行编排恢复操作'), {status: 409, code: 'TASK_ALREADY_TERMINAL'})
    }
    const runningTask = task.status === 'running'
      ? task
      : this.jarvisLedger.transitionTask(taskId, {
          toStatus: task.status === 'completed' ? 'completed' : 'routed',
          progressStep: `执行编排操作：${action}`,
          progressPercent: 45,
          timelineSummary: `用户触发编排操作 ${action}`,
          nowMs: this.nowFn()
        })
    const activeTask = runningTask.status === 'routed'
      ? this.jarvisLedger.transitionTask(taskId, {
          toStatus: 'running',
          progressStep: `编排引擎正在处理 ${action}`,
          progressPercent: 60,
          timelineSummary: `开始执行编排恢复/修订动作 ${action}`,
          nowMs: this.nowFn()
        })
      : runningTask

    const outcome = await this.orchestrationEngine.handleAction({
      task: activeTask,
      action,
      targetExecutor,
      actionParams
    })
    return this._persistOrchestrationOutcome(activeTask, outcome, {actionLabel: action})
  }

  async _routeAndMaybeRun(taskId, {manualExecutor = null, forceLocal = false, actionParams = {}, executeImmediately = true, asyncExecution = false, precomputedRoute = null} = {}) {
    const routeStartedAt = this.nowFn()
    const task = this.jarvisLedger.getTask(taskId)
    const effectivePrompt = forceLocal && !/^(@本地|\/local)\b/i.test(task.original_prompt)
      ? `@本地 ${task.original_prompt}`
      : task.original_prompt

    const routed = precomputedRoute || await this.router.route({
      prompt: effectivePrompt,
      attachments: task.attachments,
      manualExecutor: forceLocal ? null : manualExecutor
    })

    if (!routed.ok) {
      const routedTask = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'routed',
        routingDecision: routed.routing_decision,
        progressStep: '路由命中额度保护，准备输出备选重试路径',
        progressPercent: 10,
        timelineSummary: routed.routing_decision.reason_text,
        nowMs: this.nowFn()
      })
      const failNow = this.nowFn()
      const failedTask = this.jarvisLedger.transitionTask(routedTask.task_id, {
        toStatus: 'failed',
        failureInfo: routed.failure_info,
        progressStep: `路由阻断：${routed.failure_info.code}`,
        progressPercent: 100,
        timelineSummary: routed.failure_info.reason_text,
        nowMs: failNow
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: 'owner', surface: task.source_surface, device_id: `${task.source_surface}-primary`},
        routedTo: {executor_id: routed.routing_decision.target_executor, executor_type: 'agent', capability_id: null, model_id: null},
        riskLevel: 'L0',
        actionScope: {summary: '路由额度护栏拦截', targets: [routed.routing_decision.target_executor]},
        confirmation: {required: false, decision: 'not_required'},
        outcome: {status: 'denied', error_code: routed.failure_info.code, reason_text: routed.failure_info.reason_text},
        nowMs: failNow
      })
      this._emitTurnTelemetry(failedTask, {
        outcome: 'failed',
        failureCategory: routed.failure_info?.category || 'quota',
        failureCode: routed.failure_info?.code || 'ROUTE_BLOCKED',
        lane: routed.execution_lane || 'unknown',
        subIntent: routed.sub_intent || null,
        routeCategory: routed.routing_decision?.task_type || 'unknown',
        executorId: routed.routing_decision?.target_executor || 'unknown',
        executorType: 'agent',
        riskLevel: 'L0',
        orchestrationMode: routed.routing_decision?.orchestration_mode || 'none',
        manualOverride: Boolean(routed.routing_decision?.manual_override),
        durationMs: Math.max(0, failNow - routeStartedAt),
        nowMs: failNow
      })
      return {task: failedTask, deduplicated: false}
    }

    const routedTask = this.jarvisLedger.transitionTask(taskId, {
      toStatus: 'routed',
      routingDecision: routed.routing_decision,
      executorRef: routed.executor_ref,
      progressStep: `已透明路由至 ${routed.executor_ref.executor_id}`,
      progressPercent: 20,
      timelineSummary: routed.routing_decision.reason_text,
      nowMs: this.nowFn()
    })

    if (!executeImmediately) {
      return {task: routedTask, deduplicated: false}
    }

    const orchMode = routed.routing_decision?.orchestration_mode
    if (['blind', 'review', 'parallel'].includes(orchMode)) {
      return this._runOrchestrationFlow(routedTask, routed, actionParams, {asyncExecution})
    }

    // M2-04: @local mode explicit capability check (never silently escalate image generation to cloud!)
    if (orchMode === 'local' && routed.sub_intent === 'image_gen' && actionParams.allow_cloud_opt_in !== true) {
      const blockNow = this.nowFn()
      const failed = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'failed',
        progressStep: '@本地 隐私模式拦截云端生图请求',
        progressPercent: 100,
        timelineSummary: '当前为 @本地 0 上云模式，本机未启用本地生图模型，已拒绝自动外发云端',
        failureInfo: {
          category: 'permission_denied',
          code: 'LOCAL_CAPABILITY_INSUFFICIENT',
          reason_text: '@本地 隐私模式严格禁止 0 字节外发云端，当前本地 DSH 不支持云端生图；如需解除隐私锁定，请手动点击下方按钮改派云端生图通道。',
          retry_options: [
            {action_id: 'switch_executor', label: '解除 @本地 并改派云端生图 (image)', target_executor: 'image', mode: 'target_agent'},
            {action_id: 'cancel', label: '保持本地隐私并取消', target_executor: null, mode: 'none'}
          ]
        },
        nowMs: blockNow
      })
      this._emitTurnTelemetry(failed, {
        outcome: 'failed',
        failureCategory: 'permission_denied',
        failureCode: 'LOCAL_CAPABILITY_INSUFFICIENT',
        lane: routed.execution_lane || 'fast',
        subIntent: routed.sub_intent || 'image_gen',
        routeCategory: routed.routing_decision?.task_type || 'content_generation',
        executorId: routed.executor_ref?.executor_id || 'dsh',
        executorType: routed.executor_ref?.executor_type || 'agent',
        modelId: routed.executor_ref?.model_id ?? null,
        capabilityId: 'agent.content.generate',
        riskLevel: 'L1',
        orchestrationMode: 'local',
        manualOverride: true,
        durationMs: Math.max(0, blockNow - routeStartedAt),
        nowMs: blockNow
      })
      return {task: failed, deduplicated: false}
    }

    const capInfo = resolveCapabilityAndRisk(routed, actionParams)
    const effectiveActionParams = {
      ...actionParams,
      ...(routed.execution_lane ? {execution_lane: routed.execution_lane} : {}),
      ...(routed.sub_intent ? {sub_intent: routed.sub_intent} : {})
    }
    if (capInfo.capabilityId === 'mac.files.trash' && (!Array.isArray(effectiveActionParams.paths) || effectiveActionParams.paths.length === 0)) {
      const extractedPaths = (String(task.original_prompt || '').match(/~\/[A-Za-z0-9._/-]+/g) || [])
        .map(p => p.replace(/[，。,.;；:：)）]+$/, ''))
        .filter(Boolean)
      if (extractedPaths.length > 0) {
        effectiveActionParams.paths = extractedPaths
      }
    }
    const targets = Array.isArray(effectiveActionParams.paths) && effectiveActionParams.paths.length > 0
      ? effectiveActionParams.paths.map(String)
      : Array.isArray(effectiveActionParams.moves) && effectiveActionParams.moves.length > 0
        ? effectiveActionParams.moves.map(m => String(m.from || m.to || 'file'))
        : [effectiveActionParams.root_dir || routed.executor_ref.executor_id]

    const actionScope = {
      capability_id: capInfo.capabilityId,
      targets,
      summary: effectiveActionParams.summary || `${capInfo.capabilityId}: ${task.original_prompt.slice(0, 80)}`,
      irreversible: capInfo.irreversible,
      estimated_cost_usd: Number(effectiveActionParams.estimated_cost_usd || 0)
    }

    const gate = evaluatePermissionGate({
      taskId,
      stepId: `step-${capInfo.capabilityId}`,
      riskLevel: capInfo.riskLevel,
      capabilityId: capInfo.capabilityId,
      actionScope,
      targetDeviceId: routed.executor_ref.node_id,
      hasRollbackSnapshot: capInfo.hasRollbackSnapshot,
      nowMs: this.nowFn()
    })

    if (!gate.allowed) {
      const pending = this.jarvisLedger.createPendingConfirmation({
        taskId,
        stepId: `step-${capInfo.capabilityId}`,
        riskLevel: gate.risk_level === 'L3' ? 'L3' : 'L2',
        targetDeviceId: routed.executor_ref.node_id,
        actionScope,
        ttlSeconds: Number(effectiveActionParams.ttl_seconds || 300),
        nowMs: this.nowFn()
      })
      this.pendingActionParams.set(taskId, {
        capabilityId: capInfo.capabilityId,
        executorId: routed.executor_ref.executor_id,
        args: effectiveActionParams,
        actionScope
      })
      const waitingTask = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'awaiting_confirmation',
        pendingConfirmation: pending,
        progressStep: `命中 ${pending.risk_level} 权限硬拦截，等待用户确认`,
        progressPercent: 35,
        timelineSummary: gate.reason,
        nowMs: this.nowFn()
      })
      return {task: waitingTask, deduplicated: false}
    }

    this._startTurnTracker(routedTask.task_id, {
      startedAtMs: routeStartedAt,
      lane: routed.execution_lane || 'fast',
      subIntent: routed.sub_intent || null,
      routeCategory: routed.routing_decision?.task_type || 'unknown',
      capabilityId: capInfo.capabilityId,
      riskLevel: gate.risk_level,
      executorId: routed.executor_ref.executor_id,
      executorType: routed.executor_ref.executor_type,
      modelId: routed.executor_ref.model_id ?? null,
      orchestrationMode: routed.routing_decision?.orchestration_mode || 'none',
      manualOverride: Boolean(routed.routing_decision?.manual_override)
    })

    return this._runExecutorAndFinalize(routedTask, {
      capabilityId: capInfo.capabilityId,
      riskLevel: gate.risk_level,
      executorId: routed.executor_ref.executor_id,
      args: effectiveActionParams,
      actionScope,
      confirmation: {required: false, decision: 'not_required'},
      asyncExecution
    })
  }

  async confirmTask(taskId, {decision = 'approve', confirmedBy = 'owner', confirmationDevice = 'mac-primary'} = {}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status !== 'awaiting_confirmation' || !task.pending_confirmation) {
      throw Object.assign(new Error('当前任务不处于等待确认状态'), {status: 409, code: 'NOT_AWAITING_CONFIRMATION'})
    }

    const pending = this.jarvisLedger.getPendingConfirmation(taskId)
    const nowMs = this.nowFn()
    const expiresMs = Date.parse(task.pending_confirmation.expires_at)
    const pendingCtx = this.pendingActionParams.get(taskId) || {
      capabilityId: task.pending_confirmation.action_scope.capability_id,
      executorId: task.executor_ref?.executor_id || 'mac-local-executor',
      args: {},
      actionScope: task.pending_confirmation.action_scope
    }

    // Fail-Closed on timeout (Red Line #1 / W-10)
    if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
      if (pending) {
        this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
          status: 'expired_fail_closed',
          confirmedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
        })
      }
      this.pendingActionParams.delete(taskId)
      const cancelled = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'cancelled',
        progressStep: '确认已超时，按默认安全拒绝策略自动取消',
        progressPercent: 100,
        timelineSummary: '审批超时（Fail-Closed），任务已安全取消，未执行任何高风险动作',
        nowMs
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: 'owner', surface: task.source_surface, device_id: `${task.source_surface}-primary`},
        routedTo: {
          executor_id: pendingCtx.executorId,
          executor_type: task.executor_ref?.executor_type || 'device',
          capability_id: pendingCtx.capabilityId,
          model_id: task.executor_ref?.model_id ?? null
        },
        riskLevel: task.pending_confirmation.risk_level,
        actionScope: pendingCtx.actionScope,
        confirmation: {required: true, decision: 'expired_fail_closed'},
        outcome: {status: 'denied', error_code: 'CONFIRMATION_EXPIRED_FAIL_CLOSED', reason_text: '超过审批时效自动安全拒绝'},
        nowMs
      })
      this._emitTurnTelemetry(cancelled, {
        outcome: 'cancelled',
        failureCategory: 'permission_denied',
        failureCode: 'CONFIRMATION_EXPIRED_FAIL_CLOSED',
        lane: pendingCtx.args?.execution_lane || 'deep',
        subIntent: pendingCtx.args?.sub_intent || null,
        executorId: pendingCtx.executorId,
        capabilityId: pendingCtx.capabilityId,
        riskLevel: task.pending_confirmation.risk_level,
        nowMs
      })
      return {task: cancelled}
    }

    if (decision !== 'approve') {
      if (pending) {
        this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
          status: 'rejected',
          confirmedBy,
          confirmationDevice,
          confirmedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
        })
      }
      this.pendingActionParams.delete(taskId)
      const cancelled = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'cancelled',
        progressStep: '用户已拒绝确认，任务安全取消',
        progressPercent: 100,
        timelineSummary: `用户（${confirmedBy} @ ${confirmationDevice}）拒绝了 ${task.pending_confirmation.risk_level} 操作`,
        nowMs
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: 'owner', surface: task.source_surface, device_id: `${task.source_surface}-primary`},
        routedTo: {
          executor_id: pendingCtx.executorId,
          executor_type: task.executor_ref?.executor_type || 'device',
          capability_id: pendingCtx.capabilityId,
          model_id: task.executor_ref?.model_id ?? null
        },
        riskLevel: task.pending_confirmation.risk_level,
        actionScope: pendingCtx.actionScope,
        confirmation: {
          required: true,
          decision: 'rejected',
          confirmed_by: confirmedBy,
          confirmed_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          confirmation_device: confirmationDevice,
          token_hash: null
        },
        outcome: {status: 'cancelled', error_code: 'USER_REJECTED', reason_text: '用户拒绝高风险确认'},
        nowMs
      })
      this._emitTurnTelemetry(cancelled, {
        outcome: 'cancelled',
        failureCategory: 'permission_denied',
        failureCode: 'USER_REJECTED',
        lane: pendingCtx.args?.execution_lane || 'deep',
        subIntent: pendingCtx.args?.sub_intent || null,
        executorId: pendingCtx.executorId,
        capabilityId: pendingCtx.capabilityId,
        riskLevel: task.pending_confirmation.risk_level,
        nowMs
      })
      return {task: cancelled}
    }

    // Approved: issue single-use TTL HMAC confirmation token -> Core verify -> Executor verify
    const coreToken = issueConfirmationToken({
      taskId,
      stepId: task.pending_confirmation.step_id,
      riskLevel: task.pending_confirmation.risk_level,
      actionScope: pendingCtx.actionScope,
      targetDeviceId: task.pending_confirmation.target_device_id,
      confirmedBy,
      confirmationDevice,
      secretKey: this.signingSecret,
      ttlSeconds: 300,
      nowMs
    })
    const coreGate = evaluatePermissionGate({
      taskId,
      stepId: task.pending_confirmation.step_id,
      riskLevel: task.pending_confirmation.risk_level,
      capabilityId: pendingCtx.capabilityId,
      actionScope: pendingCtx.actionScope,
      targetDeviceId: task.pending_confirmation.target_device_id,
      confirmationToken: coreToken,
      secretKey: this.signingSecret,
      consumedNonces: this.coreConsumedNonces,
      nowMs
    })
    if (!coreGate.allowed) {
      throw Object.assign(new Error(coreGate.reason), {status: 403, code: coreGate.code})
    }

    if (pending) {
      this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
        status: 'approved',
        confirmedBy,
        confirmationDevice,
        confirmedAt: coreToken.confirmed_at,
        tokenHash: coreGate.token_hash
      })
    }
    this.pendingActionParams.delete(taskId)

    if (pendingCtx.capabilityId === 'orchestration.launch') {
      const runningTask = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'running',
        progressStep: `已确认启动 ${pendingCtx.directive.primary_prefix} 编排`,
        progressPercent: 45,
        timelineSummary: `用户（${confirmedBy} @ ${confirmationDevice}）确认高并发编排执行`,
        nowMs
      })
      const outcome = await this.orchestrationEngine.runOrchestration({
        task: runningTask,
        directive: pendingCtx.directive,
        actionParams: {...pendingCtx.args, confirm_high_concurrency: true}
      })
      return this._persistOrchestrationOutcome(runningTask, outcome, {actionLabel: pendingCtx.directive.mode})
    }

    this._startTurnTracker(taskId, {
      startedAtMs: nowMs,
      lane: pendingCtx.args?.execution_lane || 'deep',
      subIntent: pendingCtx.args?.sub_intent || null,
      routeCategory: task.routing_decision?.task_type || 'device_action',
      capabilityId: pendingCtx.capabilityId,
      riskLevel: task.pending_confirmation.risk_level,
      executorId: pendingCtx.executorId,
      executorType: task.executor_ref?.executor_type || 'device',
      modelId: task.executor_ref?.model_id ?? null,
      orchestrationMode: task.routing_decision?.orchestration_mode || 'none',
      manualOverride: Boolean(task.routing_decision?.manual_override)
    })

    return this._runExecutorAndFinalize(task, {
      capabilityId: pendingCtx.capabilityId,
      riskLevel: task.pending_confirmation.risk_level,
      executorId: pendingCtx.executorId,
      args: pendingCtx.args,
      actionScope: pendingCtx.actionScope,
      confirmationToken: coreToken,
      confirmation: {
        required: true,
        decision: 'approved',
        confirmed_by: confirmedBy,
        confirmed_at: coreToken.confirmed_at,
        confirmation_device: confirmationDevice,
        token_hash: coreGate.token_hash
      }
    })
  }

  async _runOrchestrationFlow(routedTask, routed, actionParams = {}, {asyncExecution = false} = {}) {
    const directive = routed.directive
    const preflight = this.orchestrationEngine.preflightBudgetAndQuota(directive, actionParams)
    if (!preflight.ok) {
      if (preflight.needsConfirmation) {
        const actionScope = {
          capability_id: 'orchestration.launch',
          targets: (directive.participants || []).map(p => p.executor_id),
          summary: preflight.reason,
          irreversible: false,
          estimated_cost_usd: Number(directive.budget_guard?.max_estimated_cost_usd || 2.0)
        }
        const pending = this.jarvisLedger.createPendingConfirmation({
          taskId: routedTask.task_id,
          stepId: `step-orch-${directive.mode}`,
          riskLevel: 'L2',
          targetDeviceId: 'mac-primary',
          actionScope,
          ttlSeconds: 300,
          nowMs: this.nowFn()
        })
        this.pendingActionParams.set(routedTask.task_id, {
          capabilityId: 'orchestration.launch',
          executorId: `orchestrator:${directive.mode}`,
          directive,
          args: actionParams,
          actionScope
        })
        const waiting = this.jarvisLedger.transitionTask(routedTask.task_id, {
          toStatus: 'awaiting_confirmation',
          pendingConfirmation: pending,
          progressStep: '编排并发/预算超出默认上限，等待用户确认',
          progressPercent: 30,
          timelineSummary: preflight.reason,
          nowMs: this.nowFn()
        })
        return {task: waiting, deduplicated: false}
      }

      const failed = this.jarvisLedger.transitionTask(routedTask.task_id, {
        toStatus: 'failed',
        progressStep: `编排预算/额度保护阻断：${preflight.code}`,
        progressPercent: 100,
        timelineSummary: preflight.reason,
        failureInfo: {
          category: 'quota',
          code: preflight.code,
          reason_text: preflight.reason,
          retry_options: [
            {action_id: 'switch_local', label: '改用 @本地 (dsh) 继续（0 数据上云）', target_executor: 'dsh', mode: 'local'},
            {action_id: 'cancel', label: '取消本次编排', target_executor: null, mode: 'none'}
          ]
        },
        nowMs: this.nowFn()
      })
      return {task: failed, deduplicated: false}
    }

    const orchStartedAt = this.nowFn()
    this._startTurnTracker(routedTask.task_id, {
      startedAtMs: orchStartedAt,
      lane: routed.execution_lane || 'fast',
      subIntent: directive.mode,
      routeCategory: routed.routing_decision?.task_type || 'complex_evaluation',
      capabilityId: `orchestration.${directive.mode}`,
      riskLevel: 'L1',
      executorId: `orchestrator:${directive.mode}`,
      executorType: 'orchestration',
      modelId: null,
      orchestrationMode: directive.mode,
      manualOverride: true
    })

    const runningTask = this.jarvisLedger.transitionTask(routedTask.task_id, {
      toStatus: 'running',
      progressStep: `正在执行 ${directive.primary_prefix} 编排（${(directive.participants || []).map(p => p.executor_id).join(' + ')}）`,
      progressPercent: 45,
      timelineSummary: `启动 ${directive.primary_prefix} 编排引擎`,
      nowMs: this.nowFn()
    })

    const finishOrch = async () => {
      try {
        const outcome = await this.orchestrationEngine.runOrchestration({
          task: runningTask,
          directive,
          actionParams
        })
        const latest = this.jarvisLedger.getTask(runningTask.task_id)
        if (latest?.status === 'cancelled') return {task: latest, deduplicated: false}
        return this._persistOrchestrationOutcome(runningTask, outcome, {actionLabel: directive.mode})
      } catch (err) {
        const latest = this.jarvisLedger.getTask(runningTask.task_id)
        if (latest?.status === 'cancelled') return {task: latest, deduplicated: false}
        const errNow = this.nowFn()
        const failed = this.jarvisLedger.transitionTask(runningTask.task_id, {
          toStatus: 'failed',
          progressStep: `执行失败：${err?.code || 'ORCHESTRATION_FAILED'}`,
          progressPercent: 100,
          timelineSummary: err?.message || '编排执行失败',
          failureInfo: {
            category: 'executor',
            code: err?.code || 'ORCHESTRATION_FAILED',
            reason_text: err?.message || '编排执行失败',
            retry_options: buildRetryOptions({
              failedExecutor: 'dsh',
              taskType: runningTask.routing_decision?.task_type || 'complex_evaluation',
              isLocalMode: false
            })
          },
          nowMs: errNow
        })
        this._emitTurnTelemetry(failed, {
          outcome: 'failed',
          failureCategory: 'executor',
          failureCode: err?.code || 'ORCHESTRATION_FAILED',
          executorId: `orchestrator:${directive.mode}`,
          executorType: 'orchestration',
          capabilityId: `orchestration.${directive.mode}`,
          riskLevel: 'L1',
          nowMs: errNow
        })
        return {task: failed, deduplicated: false}
      }
    }

    if (asyncExecution) {
      void finishOrch()
      return {task: runningTask, deduplicated: false}
    }
    return finishOrch()
  }

  _persistOrchestrationOutcome(activeTask, outcome, {actionLabel}) {
    if (outcome.status === 'failed') {
      const orchFailNow = this.nowFn()
      const failed = this.jarvisLedger.transitionTask(activeTask.task_id, {
        toStatus: 'failed',
        progressStep: outcome.orchestration_view?.fallback_state?.status_banner || '编排部分超时降级',
        progressPercent: 100,
        timelineSummary: outcome.failure_info?.reason_text || '编排部分分支超时或失败',
        orchestrationView: outcome.orchestration_view,
        quotaUsage: outcome.quota_usage,
        failureInfo: outcome.failure_info,
        nowMs: orchFailNow
      })
      this.jarvisLedger.recordAudit({
        taskId: activeTask.task_id,
        initiator: {actor_id: 'owner', surface: activeTask.source_surface, device_id: `${activeTask.source_surface}-primary`},
        routedTo: {executor_id: `orchestrator:${actionLabel}`, executor_type: 'orchestration', capability_id: `orchestration.${actionLabel}`, model_id: null},
        riskLevel: 'L1',
        actionScope: {summary: `${actionLabel} 编排触发部分完成降级`, targets: (outcome.orchestration_view?.participants || []).map(p => p.executor_id)},
        confirmation: {required: false, decision: 'not_required'},
        outcome: {status: 'failed', error_code: outcome.failure_info?.code || 'ORCHESTRATION_PARTIAL_DEGRADED', reason_text: outcome.failure_info?.reason_text || 'degraded'},
        nowMs: orchFailNow
      })
      this._emitTurnTelemetry(failed, {
        outcome: 'failed',
        failureCategory: outcome.failure_info?.category || 'executor',
        failureCode: outcome.failure_info?.code || 'ORCHESTRATION_PARTIAL_DEGRADED',
        executorId: `orchestrator:${actionLabel}`,
        executorType: 'orchestration',
        capabilityId: `orchestration.${actionLabel}`,
        riskLevel: 'L1',
        quotaUsage: outcome.quota_usage,
        nowMs: orchFailNow
      })
      return {task: failed, deduplicated: false}
    }

    const orchDoneNow = this.nowFn()
    const completed = this.jarvisLedger.transitionTask(activeTask.task_id, {
      toStatus: 'completed',
      progressStep: `${actionLabel} 编排已完成并通过本地 dsh 汇总`,
      progressPercent: 100,
      timelineSummary: `${actionLabel} 编排全部完成`,
      orchestrationView: outcome.orchestration_view,
      finalResult: {
        summary_markdown: outcome.summary_markdown,
        artifacts: outcome.artifacts || [],
        comparison_matrix: outcome.comparison_matrix || null,
        reversible_snapshot_id: null
      },
      quotaUsage: outcome.quota_usage,
      nowMs: orchDoneNow
    })
    this.jarvisLedger.recordAudit({
      taskId: activeTask.task_id,
      initiator: {actor_id: 'owner', surface: activeTask.source_surface, device_id: `${activeTask.source_surface}-primary`},
      routedTo: {executor_id: `orchestrator:${actionLabel}`, executor_type: 'orchestration', capability_id: `orchestration.${actionLabel}`, model_id: null},
      riskLevel: 'L1',
      actionScope: {summary: `${actionLabel} 编排汇总完成`, targets: (outcome.orchestration_view?.participants || []).map(p => p.executor_id)},
      confirmation: {required: false, decision: 'not_required'},
      outcome: {status: 'succeeded', error_code: null, reason_text: `${actionLabel} 编排执行成功`},
      nowMs: orchDoneNow
    })
    this._emitTurnTelemetry(completed, {
      outcome: 'succeeded',
      executorId: `orchestrator:${actionLabel}`,
      executorType: 'orchestration',
      capabilityId: `orchestration.${actionLabel}`,
      riskLevel: 'L1',
      quotaUsage: outcome.quota_usage,
      nowMs: orchDoneNow
    })
    return {task: completed, deduplicated: false}
  }

  async _runExecutorAndFinalize(task, {capabilityId, riskLevel, executorId, args, actionScope, confirmationToken = null, confirmation, asyncExecution = false}) {
    const isAgentCap = String(capabilityId || '').startsWith('agent.')
    const runningTask = this.jarvisLedger.transitionTask(task.task_id, {
      toStatus: 'running',
      progressStep: isAgentCap ? '正在思考并生成回复…' : `正在处理请求…`,
      progressPercent: 35,
      timelineSummary: `开始执行 ${capabilityId}（风险级 ${riskLevel}）`,
      nowMs: this.nowFn()
    })

    const promise = this._executeRunningTask(runningTask, {
      capabilityId,
      riskLevel,
      executorId,
      args,
      actionScope,
      confirmationToken,
      confirmation
    })
    if (asyncExecution) {
      void promise
      return {task: runningTask, deduplicated: false}
    }
    return promise
  }

  async _executeRunningTask(runningTask, {capabilityId, riskLevel, executorId, args, actionScope, confirmationToken = null, confirmation}) {
    const isLocalMode = runningTask.routing_decision?.orchestration_mode === 'local'
    const execArgs = isLocalMode ? {...(args || {}), local_only_hard_block: true} : args
    const ctrl = new AbortController()
    this.activeRuns.set(runningTask.task_id, ctrl)
    try {
      const execResult = await this.executors.executeCapability({
        task: runningTask,
        capabilityId,
        executorId,
        args: execArgs,
        confirmationToken,
        expectedActionScope: actionScope,
        signal: ctrl.signal,
        nowMs: this.nowFn()
      })
      if (this.jarvisLedger._closed) {
        return {task: runningTask, deduplicated: false}
      }
      const latestBeforeDone = this.jarvisLedger.getTask(runningTask.task_id)
      if (latestBeforeDone?.status === 'cancelled') {
        return {task: latestBeforeDone, deduplicated: false}
      }
      const localOrchView = isLocalMode
        ? {
            contract_version: '1.0',
            mode: 'local',
            isolation_verified: true,
            isolation_badge_text: '本地隐私模式 · 0 数据上云（仅本机回环 dsh 执行）',
            anonymized_labels: [],
            participants: [
              {
                participant_id: 'local_1',
                role: 'local_worker',
                executor_id: 'dsh',
                channel: 'local-loopback',
                model_id: 'local/dsh',
                status: 'completed',
                isolated_context: true,
                duration_ms: Number(execResult.quota_usage?.duration_ms || 0),
                quota_usage: {
                  participant_id: 'local_1',
                  executor_id: 'dsh',
                  pool_name: 'dsh-local',
                  input_tokens: Number(execResult.quota_usage?.input_tokens || 0),
                  output_tokens: Number(execResult.quota_usage?.output_tokens || 0),
                  estimated_cost_usd: 0,
                  quota_pct_delta: 0,
                  duration_ms: Number(execResult.quota_usage?.duration_ms || 0)
                },
                error_code: null,
                output_ref: execResult.artifacts?.[0]?.storage_ref ?? null
              }
            ],
            summarizer_executor: null,
            summarizer_status: null,
            summary_markdown: execResult.summary_markdown,
            consensus_points: [],
            divergence_matrix: [],
            raw_outputs_expandable: false,
            fallback_state: {
              degraded: false,
              timeout_seconds: 180,
              completed_count: 1,
              total_count: 1,
              status_banner: '本地隐私模式执行完成 · 0 字节外发云端',
              fallback_executor: null,
              available_actions: []
            }
          }
        : undefined
      const doneNow = this.nowFn()
      const completed = this.jarvisLedger.transitionTask(runningTask.task_id, {
        toStatus: 'completed',
        hubTaskId: execResult.hub_task_id ?? undefined,
        externalConversationId: execResult.external_conversation_id ?? undefined,
        progressStep: '已完成',
        progressPercent: 100,
        timelineSummary: `${capabilityId} 执行完成`,
        orchestrationView: localOrchView,
        finalResult: {
          summary_markdown: execResult.summary_markdown,
          artifacts: execResult.artifacts || [],
          comparison_matrix: null,
          reversible_snapshot_id: execResult.reversible_snapshot_id ?? null
        },
        quotaUsage: execResult.quota_usage,
        nowMs: doneNow
      })
      this.jarvisLedger.recordAudit({
        taskId: runningTask.task_id,
        initiator: {actor_id: 'owner', surface: runningTask.source_surface, device_id: `${runningTask.source_surface}-primary`},
        routedTo: {
          executor_id: executorId,
          executor_type: runningTask.executor_ref?.executor_type || 'agent',
          capability_id: capabilityId,
          model_id: runningTask.executor_ref?.model_id ?? null
        },
        riskLevel,
        actionScope,
        confirmation,
        outcome: {status: 'succeeded', error_code: null, reason_text: `${capabilityId} 执行成功`},
        nowMs: doneNow
      })
      this._emitTurnTelemetry(completed, {
        outcome: 'succeeded',
        lane: args?.execution_lane || null,
        subIntent: args?.sub_intent || null,
        executorId,
        capabilityId,
        riskLevel,
        firstFrameMs: execResult.first_frame_ms ?? null,
        memoryContext: execResult.memory_context || null,
        quotaUsage: execResult.quota_usage || null,
        nowMs: doneNow
      })
      return {task: completed, deduplicated: false}
    } catch (err) {
      if (this.jarvisLedger._closed) {
        return {task: runningTask, deduplicated: false}
      }
      const latestBeforeErr = this.jarvisLedger.getTask(runningTask.task_id)
      if (latestBeforeErr?.status === 'cancelled') {
        return {task: latestBeforeErr, deduplicated: false}
      }
      const code = err?.code || 'EXECUTOR_FAILED'
      const reasonText = err?.message || '执行器调用失败'
      const failCategory = code.includes('TOKEN') || code.includes('PATH') ? 'permission_denied' : 'executor'
      const errNow = this.nowFn()
      const failed = this.jarvisLedger.transitionTask(runningTask.task_id, {
        toStatus: 'failed',
        progressStep: `执行失败：${code}`,
        progressPercent: 100,
        timelineSummary: reasonText,
        failureInfo: {
          category: failCategory,
          code,
          reason_text: reasonText,
          retry_options: buildRetryOptions({
            failedExecutor: executorId,
            taskType: runningTask.routing_decision?.task_type || 'simple_qa',
            isLocalMode: runningTask.routing_decision?.orchestration_mode === 'local'
          })
        },
        nowMs: errNow
      })
      this.jarvisLedger.recordAudit({
        taskId: runningTask.task_id,
        initiator: {actor_id: 'owner', surface: runningTask.source_surface, device_id: `${runningTask.source_surface}-primary`},
        routedTo: {
          executor_id: executorId,
          executor_type: runningTask.executor_ref?.executor_type || 'agent',
          capability_id: capabilityId,
          model_id: runningTask.executor_ref?.model_id ?? null
        },
        riskLevel,
        actionScope,
        confirmation,
        outcome: {status: 'failed', error_code: code, reason_text: reasonText},
        nowMs: errNow
      })
      this._emitTurnTelemetry(failed, {
        outcome: 'failed',
        failureCategory: failCategory,
        failureCode: code,
        lane: args?.execution_lane || null,
        subIntent: args?.sub_intent || null,
        executorId,
        capabilityId,
        riskLevel,
        nowMs: errNow
      })
      return {task: failed, deduplicated: false}
    } finally {
      this.activeRuns.delete(runningTask.task_id)
    }
  }

  rollbackTask(taskId) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    const snapId = task.final_result?.reversible_snapshot_id
    if (!snapId) {
      throw Object.assign(new Error('该任务没有可回滚快照'), {status: 400, code: 'NO_ROLLBACK_SNAPSHOT'})
    }
    const snap = this.jarvisLedger.getRollbackSnapshot(snapId)
    const res = this.executors.rollbackSnapshot(snapId)
    this.jarvisLedger.recordAudit({
      taskId,
      initiator: {actor_id: 'owner', surface: task.source_surface, device_id: `${task.source_surface}-primary`},
      routedTo: {
        executor_id: task.executor_ref?.executor_id || 'mac-local-executor',
        executor_type: 'device',
        capability_id: snap?.capability_id || 'mac.files.move',
        model_id: null
      },
      riskLevel: 'L2',
      actionScope: {summary: `无损回滚快照 ${snapId}（还原 ${res.restored_count} 项）`, targets: [snapId]},
      confirmation: {required: false, decision: 'not_required'},
      outcome: {status: 'succeeded', error_code: null, reason_text: `快照 ${snapId} 已无损还原`},
      nowMs: this.nowFn()
    })
    return {ok: true, ...res, task: this.jarvisLedger.getTask(taskId)}
  }

  isTaskCancelling(taskId) {
    return Boolean(taskId && this.cancellingTaskIds.has(taskId))
  }

  close() {
    for (const [taskId, ctrl] of [...this.activeRuns.entries()]) {
      this.activeRuns.delete(taskId)
      try { ctrl.abort() } catch {}
    }
  }

  cancelTask(taskId, {reason = '用户主动取消'} = {}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status === 'completed' || task.status === 'cancelled') return task
    this.cancellingTaskIds.add(taskId)
    try {
      const activeCtrl = this.activeRuns.get(taskId)
      if (activeCtrl) {
        this.activeRuns.delete(taskId)
        try { activeCtrl.abort() } catch {}
      }
      this.pendingActionParams.delete(taskId)
      const cancelNow = this.nowFn()
      const cancelled = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'cancelled',
        progressStep: reason,
        progressPercent: 100,
        timelineSummary: reason,
        nowMs: cancelNow
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: 'owner', surface: task.source_surface, device_id: `${task.source_surface}-primary`},
        routedTo: {
          executor_id: task.executor_ref?.executor_id || 'jarvis-core',
          executor_type: task.executor_ref?.executor_type || 'agent',
          capability_id: null,
          model_id: task.executor_ref?.model_id ?? null
        },
        riskLevel: task.pending_confirmation?.risk_level || 'L0',
        actionScope: {summary: reason, targets: [taskId]},
        confirmation: {required: false, decision: 'not_required'},
        outcome: {status: 'cancelled', error_code: 'USER_CANCELLED', reason_text: reason},
        nowMs: cancelNow
      })
      this._emitTurnTelemetry(cancelled, {
        outcome: 'cancelled',
        failureCategory: 'cancelled',
        failureCode: 'USER_CANCELLED',
        nowMs: cancelNow
      })
      return cancelled
    } finally {
      this.cancellingTaskIds.delete(taskId)
    }
  }
}
