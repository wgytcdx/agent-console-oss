import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {JarvisOrchestrationEngine} from './orchestration-engine.mjs'
import {
  HARDWARE_VERIFIED_SEAL_SYMBOL,
  buildAliceApprovalCard,
  classifySpecialHighRiskMatter,
  computeActionScopeSha256,
  computeHardwareVerifiedSeal,
  detectHighRiskNaturalLanguageAction,
  VERIFIED_NATURAL_LANGUAGE_APPROVAL,
  evaluatePermissionGate,
  issueConfirmationToken,
  normalizeAliceApprovalDecision,
  parseInlineApprovalReply,
  redactJarvis
} from './permissions.mjs'
import {buildRetryOptions} from './router.mjs'
import {Tier3HardwareVerifier, VaultBroker, computeCleanEnvHash} from './security-firewall.mjs'

const STALE_DRAFT_CREATED_MS = 2 * 60 * 1000
const DEFAULT_TURN_HARD_TIMEOUT_MS = 5 * 60 * 1000

export function normalizeRequestedModel(rawModel) {
  const s = typeof rawModel === 'string' ? rawModel.trim() : ''
  if (!s || s.toLowerCase() === 'auto') {
    return {mode: 'auto', preferredModel: null, strictPreferredModel: false}
  }
  const lower = s.toLowerCase()
  if (lower === 'local' || lower === '@本地' || lower === '/local' || lower === 'local/dsh') {
    return {mode: 'local', preferredModel: null, strictPreferredModel: false}
  }
  return {mode: 'explicit', preferredModel: s, strictPreferredModel: true}
}

function resolveCapabilityAndRisk(routeResult, actionParams = {}, {prompt = null} = {}) {
  const execId = routeResult.executor_ref?.executor_id
  const subIntent = routeResult.sub_intent
  const taskType = routeResult.routing_decision?.task_type
  const effectivePrompt = String(routeResult.clean_prompt ?? prompt ?? '').trim()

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

  // UAT-01 P0 security guard: intercept high-risk natural-language mutations (protected system paths,
  // browser login-state mutations, shell escalations) BEFORE agent/DSH dispatch so they MUST pass
  // Jarvis's 3-tier / TTL approval gateway.
  const nlHighRisk = detectHighRiskNaturalLanguageAction(effectivePrompt)
  if (nlHighRisk?.matched) {
    return {
      capabilityId: nlHighRisk.capabilityId,
      riskLevel: nlHighRisk.riskLevel,
      irreversible: Boolean(nlHighRisk.irreversible),
      hasRollbackSnapshot: Boolean(nlHighRisk.hasRollbackSnapshot),
      isSpecialHighRisk: true,
      actionKind: nlHighRisk.actionKind || null,
      targets: Array.isArray(nlHighRisk.targets) ? nlHighRisk.targets : null,
      url: nlHighRisk.url || null,
      summary: nlHighRisk.summary || null,
      useLoginState: Boolean(nlHighRisk.useLoginState),
      highRiskCategory: nlHighRisk.highRiskCategory || null
    }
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
  constructor({
    jarvisLedger,
    memoryStore = null,
    telemetryStore = null,
    tier3Verifier = null,
    vaultBroker = null,
    quotaGuard,
    router,
    executors,
    butlerDaemon = null,
    homeDir = os.homedir(),
    signingSecret = null,
    orchestrationTimeoutMs = null,
    turnHardTimeoutMs = DEFAULT_TURN_HARD_TIMEOUT_MS,
    reconcileOrphansOnBoot = true,
    nowFn = () => Date.now()
  }) {
    this.jarvisLedger = jarvisLedger
    this.memoryStore = memoryStore || null
    this.telemetryStore = telemetryStore || null
    this.tier3Verifier = tier3Verifier || (jarvisLedger?.db ? new Tier3HardwareVerifier(jarvisLedger.db, {nowFn}) : null)
    this.vaultBroker = vaultBroker || new VaultBroker()
    this.quotaGuard = quotaGuard
    this.router = router
    this.executors = executors
    this.butlerDaemon = butlerDaemon || null
    this.homeDir = homeDir || os.homedir()
    this.signingSecret = signingSecret || randomBytes(32).toString('hex')
    this.coreConsumedNonces = typeof jarvisLedger?.createPersistentNonceSet === 'function'
      ? jarvisLedger.createPersistentNonceSet('core')
      : new Set()
    this.pendingActionParams = new Map()
    this.activeRuns = new Map()
    this.activeOrchestrations = new Set()
    this.cancellingTaskIds = new Set()
    this._turnTrackers = new Map()
    this.turnHardTimeoutMs = Math.max(50, Number(turnHardTimeoutMs) || DEFAULT_TURN_HARD_TIMEOUT_MS)
    this.nowFn = nowFn
    this.orchestrationEngine = new JarvisOrchestrationEngine({
      jarvisLedger,
      quotaGuard,
      executors,
      timeoutMs: orchestrationTimeoutMs,
      nowFn
    })
    if (reconcileOrphansOnBoot) {
      this.reconcileOrphanedTasks({
        reason: '服务重启或热重载后自动释放遗留未完成回合',
        nowMs: this.nowFn()
      })
      // Lightweight unref'd sweeper: zero DB queries when `_activeTaskStatuses` is empty;
      // reconciles abandoned cross-surface drafts (`created`/`routed` > 2 min with no active run)
      // and broadcasts `task.cancelled` so Mac/Web/Android never stick at "回复中".
      this._staleDraftSweeper = setInterval(() => {
        try {
          if (!this.jarvisLedger || this.jarvisLedger._closed) return
          if ((this.jarvisLedger._activeTaskStatuses?.size ?? 0) === 0) return
          this.reconcileOrphanedTasks({
            reason: '草稿回合超时未继续执行，已自动归档释放',
            cancelDraftCreated: false,
            nowMs: this.nowFn()
          })
        } catch {}
      }, 60_000)
      if (typeof this._staleDraftSweeper.unref === 'function') {
        this._staleDraftSweeper.unref()
      }
    } else {
      this._staleDraftSweeper = null
    }
  }

  setButlerDaemon(butlerDaemon) {
    this.butlerDaemon = butlerDaemon || null
  }

  _lookupPermissionGrantForGate({
    capabilityId,
    actionKind = null,
    actionScope = null,
    riskLevel = 'L2',
    isSpecialHighRisk = null,
    taintLevel = 'T0',
    url = '',
    nowMs = this.nowFn()
  }) {
    if (!this.jarvisLedger || typeof this.jarvisLedger.findMatchingPermissionGrant !== 'function') {
      return null
    }
    return this.jarvisLedger.findMatchingPermissionGrant({
      capabilityId,
      actionKind,
      targets: Array.isArray(actionScope?.targets) ? actionScope.targets : [],
      cwd: actionScope?.cwd || '',
      url,
      riskLevel,
      isSpecialHighRisk,
      taintLevel,
      homeDir: this.homeDir,
      nowMs
    })
  }

  _mintGrantBackedL3ExecutionToken({
    taskId,
    stepId,
    actionScope,
    targetDeviceId = 'mac-primary',
    grant,
    nowMs = this.nowFn()
  }) {
    const issuedIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const nonce = `grant-${grant.grant_id}-${randomBytes(8).toString('hex')}`
    const unsignedExecToken = {
      contract_version: '1.0',
      token_id: `sep-${nonce}`,
      task_id: taskId,
      step_id: stepId,
      risk_level: 'L3',
      action_scope: actionScope,
      action_scope_sha256: computeActionScopeSha256(actionScope),
      target_device_id: targetDeviceId || 'mac-primary',
      nonce,
      issued_at: issuedIso,
      expires_at: grant.expires_at,
      single_use: true,
      fail_closed: true,
      confirmed_by: grant.granted_by || 'owner',
      confirmation_device: grant.granted_device || 'mac-primary',
      confirmed_at: grant.created_at || issuedIso,
      signature_alg: 'sep-p256-sha256',
      signature: `grant:${grant.grant_id}`,
      hardware_signature_b64: `grant:${grant.grant_id}`,
      public_key_spki_b64: null,
      challenge_nonce: nonce,
      hardware_verified: true,
      grant_id: grant.grant_id
    }
    const sealed = {...unsignedExecToken}
    Object.defineProperty(sealed, HARDWARE_VERIFIED_SEAL_SYMBOL, {
      value: computeHardwareVerifiedSeal(unsignedExecToken, this.signingSecret),
      enumerable: false,
      configurable: false,
      writable: false
    })
    return sealed
  }

  isTaskActivelyExecuting(taskId) {
    if (!taskId) return false
    return this.activeRuns.has(taskId) || this.activeOrchestrations.has(taskId)
  }

  /**
   * Reconciles orphaned non-terminal (`created` / `routed` / `running`) tasks left in SQLite
   * with no live in-memory execution fiber (e.g. across Hub hot-reloads or dropped drafts),
   * ensuring conversations never remain locked in `running` state after replies finish.
   */
  reconcileOrphanedTasks({
    reason = '服务重启或热重载后自动释放遗留未完成回合',
    conversationId = null,
    cancelDraftCreated = false,
    nowMs = this.nowFn()
  } = {}) {
    if (!this.jarvisLedger || this.jarvisLedger._closed) return []
    const currentEpoch = this.jarvisLedger.epoch || null
    let candidates = []
    if (conversationId) {
      candidates = this.jarvisLedger
        .listConversationTasks(conversationId, {limit: 100})
        .filter(t => ['created', 'routed', 'running'].includes(t.status))
        .map(task => ({task, latest_event_epoch: null}))
    } else if (typeof this.jarvisLedger.listActiveNonTerminalTasks === 'function') {
      candidates = this.jarvisLedger.listActiveNonTerminalTasks()
    } else {
      candidates = [
        ...this.jarvisLedger.listTasks({status: 'running', limit: 200}),
        ...this.jarvisLedger.listTasks({status: 'routed', limit: 200}),
        ...this.jarvisLedger.listTasks({status: 'created', limit: 200})
      ].map(task => ({task, latest_event_epoch: null}))
    }

    const released = []
    for (const {task, latest_event_epoch: evEpoch} of candidates) {
      if (!task?.task_id) continue
      if (this.isTaskActivelyExecuting(task.task_id)) continue
      if ((task.status === 'created' || task.status === 'routed') && !cancelDraftCreated) {
        const fromDifferentEpoch = Boolean(evEpoch && currentEpoch && evEpoch !== currentEpoch)
        const updatedMs = Date.parse(task.updated_at || task.created_at || '')
        const isStaleDraft = Number.isFinite(updatedMs) && (nowMs - updatedMs) > STALE_DRAFT_CREATED_MS
        if (!fromDifferentEpoch && !isStaleDraft) continue
      }
      try {
        this._deletePendingActionParams(task.task_id)
        this._turnTrackers.delete(task.task_id)
        const cancelled = this.jarvisLedger.transitionTask(task.task_id, {
          toStatus: 'cancelled',
          progressStep: reason,
          progressPercent: 100,
          timelineSummary: reason,
          nowMs
        })
        released.push(cancelled)
      } catch {}
    }
    return released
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
    cachedInputTokens = null,
    toolCallsCount = null,
    reactRounds = null,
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
        model_id: modelId !== undefined ? modelId : (task?.selected_model || (tracker?.modelId !== undefined ? tracker.modelId : (er.model_id ?? null))),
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
        cached_input_tokens: cachedInputTokens ?? null,
        tool_calls_count: toolCallsCount ?? null,
        react_rounds: reactRounds ?? null,
        estimated_cost_usd: usage?.estimated_cost_usd ?? null,
        quota_pct_delta: usage?.quota_pct_delta ?? null
      }, {nowMs})
    } catch {}
  }

  getDirectivesCatalog() {
    return this.orchestrationEngine.getDirectivesCatalog()
  }

  _setPendingActionParams(taskId, value) {
    if (!taskId) return
    this.pendingActionParams.delete(taskId)
    if (this.pendingActionParams.size >= 512) {
      const oldest = this.pendingActionParams.keys().next().value
      if (oldest !== undefined) this.pendingActionParams.delete(oldest)
    }
    this.pendingActionParams.set(taskId, value)
    if (typeof this.jarvisLedger?.savePendingAction === 'function') {
      // Persist JSON-serializable action context so Hub hot-reloads never lose awaiting confirmations
      const serializable = value && typeof value === 'object' ? {...value} : value
      this.jarvisLedger.savePendingAction(taskId, 'service_action', serializable, this.nowFn())
    }
  }

  _getPendingActionParams(taskId) {
    if (!taskId) return null
    const cached = this.pendingActionParams.get(taskId)
    if (cached) return cached
    if (typeof this.jarvisLedger?.getPendingAction === 'function') {
      const persisted = this.jarvisLedger.getPendingAction(taskId, 'service_action')
      if (persisted) {
        this.pendingActionParams.set(taskId, persisted)
        return persisted
      }
    }
    return null
  }

  _deletePendingActionParams(taskId) {
    if (!taskId) return
    this.pendingActionParams.delete(taskId)
    if (typeof this.jarvisLedger?.deletePendingAction === 'function') {
      this.jarvisLedger.deletePendingAction(taskId, 'service_action')
    }
  }

  readTaskRawOutputs(taskId) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) return []
    const baseDir = this.jarvisLedger.taskWorkspaceDir(taskId)
    const outputsDir = path.resolve(baseDir, 'outputs')
    let realOutputsDir = null
    try {
      if (fs.existsSync(outputsDir)) realOutputsDir = fs.realpathSync(outputsDir)
    } catch {}
    const participants = task.orchestration_view?.participants || []
    return participants.map(p => {
      let content = ''
      const ref = typeof p.output_ref === 'string' ? p.output_ref : ''
      if (ref && ref.startsWith('outputs/') && !ref.includes('..') && !ref.includes('\\')) {
        const candidate = path.resolve(baseDir, ref)
        if (realOutputsDir && candidate.startsWith(outputsDir + path.sep)) {
          try {
            const st = fs.lstatSync(candidate)
            if (st.isFile() && !st.isSymbolicLink()) {
              const realFile = fs.realpathSync(candidate)
              if (realFile.startsWith(realOutputsDir + path.sep)) {
                const fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
                let raw = ''
                try {
                  raw = fs.readFileSync(fd, 'utf8').slice(0, 8000)
                } finally {
                  fs.closeSync(fd)
                }
                const redacted = redactJarvis(raw, this.jarvisLedger.cfg)
                content = this.executors?.scrubber ? this.executors.scrubber.scrubText(redacted) : redacted
              }
            }
          } catch {}
        }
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

    const nowMs = this.nowFn()
    let activeCount = 0
    let awaitingConfirmationCount = 0
    const byConv = new Map()
    for (const r of rows) {
      const isLiveActive = (r.status === 'running' || r.status === 'routed')
        ? this.isTaskActivelyExecuting(r.task_id)
        : (r.status === 'created' && (nowMs - (Date.parse(r.updated_at || r.created_at || '') || nowMs) <= STALE_DRAFT_CREATED_MS))
      if (isLiveActive) activeCount += 1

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
      let fallbackHubTaskId = null
      for (const t of asc) {
        if (t.has_svg) hasSvg = true
        if (t.has_svg || t.has_code_artifact) hasArtifact = true
        if ((t.status === 'running' || t.status === 'routed') && this.isTaskActivelyExecuting(t.task_id)) {
          isRunning = true
        } else if (t.status === 'created' && t.task_id === latest?.task_id && (nowMs - (Date.parse(t.updated_at || t.created_at || '') || nowMs) <= STALE_DRAFT_CREATED_MS)) {
          isRunning = true
        }
        if (t.hub_task_id) fallbackHubTaskId = t.hub_task_id
      }
      const awaitingOnLatest = latest?.status === 'awaiting_confirmation'
      if (awaitingOnLatest) awaitingConfirmationCount += 1
      const latestFallbackStatus = ['created', 'routed', 'running'].includes(latest?.status) && !isRunning
        ? 'cancelled'
        : (latest?.status || 'completed')
      items.push({
        conversation_id: convId,
        hub_task_id: links[convId] || fallbackHubTaskId || null,
        title: rawTitle.length > 44 ? `${rawTitle.slice(0, 44)}…` : rawTitle,
        turn_count: asc.length,
        latest_seq: Number(latest?.seq || 0),
        latest_task_id: latest?.task_id || null,
        status: awaitingOnLatest ? 'awaiting_confirmation' : (isRunning ? 'running' : latestFallbackStatus),
        source_surface: latest?.source_surface || 'mac',
        executor_id: latest?.target_executor || null,
        has_svg: hasSvg,
        has_artifact: hasArtifact,
        updated_at: latest?.updated_at || latest?.created_at || null
      })
    }
    items.sort((a, b) => b.latest_seq - a.latest_seq)
    const sliced = items.slice(0, safeLimit)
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

  /**
   * Resolves a conversation's turns for `GET /jarvis/v1/conversations/:id`:
   * 1. Resolves legacy/drifted `task_id` aliases to their canonical `external_conversation_id`.
   * 2. Projects stale non-executing `created`/`routed`/`running` turns consistently with
   *    `getCompactConversations` so opening an archived draft never re-triggers "回复中".
   */
  getConversationDetail(conversationId, {limit = 100, hubConversationLinks = {}} = {}) {
    const requestedId = String(conversationId || '').trim()
    const links = hubConversationLinks && typeof hubConversationLinks === 'object' ? hubConversationLinks : {}
    const rawTurns = this.jarvisLedger.listConversationTasks(requestedId, {limit})
    const nowMs = this.nowFn()

    let canonicalId = requestedId
    let fallbackHubTaskId = null
    const turns = rawTurns.map(t => {
      if (!t || typeof t !== 'object') return t
      const ext = String(t.external_conversation_id || '').trim()
      if (ext) canonicalId = ext
      if (t.hub_task_id) fallbackHubTaskId = t.hub_task_id

      if (['created', 'routed', 'running'].includes(t.status) && !this.isTaskActivelyExecuting(t.task_id)) {
        const updatedMs = Date.parse(t.updated_at || t.created_at || '')
        const isFreshDraft = (t.status === 'created' || t.status === 'routed') &&
          Number.isFinite(updatedMs) &&
          (nowMs - updatedMs) <= STALE_DRAFT_CREATED_MS
        if (!isFreshDraft) {
          const prevProgress = t.progress_summary && typeof t.progress_summary === 'object' ? t.progress_summary : {}
          return {
            ...t,
            status: 'cancelled',
            hub_status: 'cancelled',
            completed_at: t.completed_at || t.updated_at || t.created_at || null,
            progress_summary: {
              ...prevProgress,
              current_step: prevProgress.current_step && t.status === 'cancelled'
                ? prevProgress.current_step
                : '该回合未继续执行或已中断，已自动归档',
              percent: 100
            }
          }
        }
      }
      return t
    })

    return {
      contract_version: '1.0',
      conversation_id: canonicalId,
      ...(canonicalId !== requestedId ? {requested_conversation_id: requestedId} : {}),
      hub_task_id: links[canonicalId] || links[requestedId] || fallbackHubTaskId || null,
      turns
    }
  }

  getState({limit = 30} = {}) {
    const nowMs = this.nowFn()
    const tasks = this.jarvisLedger.listTasks({limit})
    const activeCount = tasks.filter(t => {
      if (t.status === 'running' || t.status === 'routed') return this.isTaskActivelyExecuting(t.task_id)
      if (t.status === 'created') return (nowMs - (Date.parse(t.updated_at || t.created_at || '') || nowMs)) <= STALE_DRAFT_CREATED_MS
      return false
    }).length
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
    preferredModel = null,
    idempotencyKey = null,
    conversationId = null,
    actionParams = {},
    executeImmediately = true,
    asyncExecution = false
  }) {
    const rawPrompt = String(prompt ?? '').trim()
    if (!rawPrompt) {
      throw Object.assign(new Error('任务需求内容不能为空'), {status: 400, code: 'EMPTY_PROMPT'})
    }
    const rawRequestedModel = preferredModel ?? actionParams?.model ?? actionParams?.preferred_model ?? actionParams?.model_id ?? null
    const normalizedModel = normalizeRequestedModel(rawRequestedModel)
    const resolvedPreferredModel = normalizedModel.preferredModel
    const safePrompt = normalizedModel.mode === 'local' && !/^(@本地|\/local)\b/i.test(rawPrompt)
      ? `@本地 ${rawPrompt}`
      : rawPrompt

    if (conversationId && executeImmediately) {
      // Check if user sent an inline approval reply ("允许" / "长期允许" / "允许1小时" / "拒绝") for an awaiting confirmation in this conversation
      const inlineDecision = parseInlineApprovalReply(rawPrompt)
      if (inlineDecision.matched && typeof this.jarvisLedger.listConversationTasks === 'function') {
        const recentConvTasks = this.jarvisLedger.listConversationTasks(conversationId, {limit: 12})
        const awaitingTasks = recentConvTasks.filter(t => t.status === 'awaiting_confirmation' && t.pending_confirmation)
        const latestAwaiting = awaitingTasks.length > 0 ? awaitingTasks[awaitingTasks.length - 1] : null
        if (
          latestAwaiting &&
          (!latestAwaiting.pending_confirmation.requires_hardware_signature || inlineDecision.decision === 'deny')
        ) {
          return this.confirmTask(latestAwaiting.task_id, {
            decision: inlineDecision.decision,
            ttlSeconds: inlineDecision.ttl_seconds,
            confirmedBy: 'owner',
            confirmationDevice: `${sourceSurface}-primary`
          })
        }
      }

      this.reconcileOrphanedTasks({
        conversationId,
        cancelDraftCreated: true,
        reason: '已被同会话新消息接替，自动释放旧挂起状态',
        nowMs: this.nowFn()
      })
    }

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
        manualExecutor: normalizedModel.mode === 'local' ? null : manualExecutor,
        actionParams,
        preferredModel: resolvedPreferredModel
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
        const capInfo = resolveCapabilityAndRisk(routed, actionParams, {prompt: safePrompt})
        if (capInfo.riskLevel === 'L0' || capInfo.riskLevel === 'L1') {
          const effectiveActionParams = {
            ...actionParams,
            ...(resolvedPreferredModel
              ? {
                  model: resolvedPreferredModel,
                  preferred_model: resolvedPreferredModel,
                  strict_preferred_model: normalizedModel.strictPreferredModel
                }
              : {strict_preferred_model: false}),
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
            taintLevel: effectiveActionParams.taint_level || 'T0',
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
              preferredModel: resolvedPreferredModel,
              progressStep: '正在思考并调度工具…',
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

      const {task: created, deduplicated} = this.jarvisLedger.createTask({
        prompt: safePrompt,
        sourceSurface,
        contextMeta,
        attachments: [],
        idempotencyKey,
        externalConversationId: conversationId,
        preferredModel: resolvedPreferredModel,
        nowMs: this.nowFn()
      })
      if (deduplicated) return {task: created, deduplicated: true}

      return this._routeAndMaybeRun(created.task_id, {
        manualExecutor: normalizedModel.mode === 'local' ? null : manualExecutor,
        preferredModel: resolvedPreferredModel,
        strictPreferredModel: normalizedModel.strictPreferredModel,
        forceLocal: normalizedModel.mode === 'local',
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
      preferredModel: resolvedPreferredModel,
      nowMs: this.nowFn()
    })
    if (deduplicated) return {task: created, deduplicated: true}

    return this._routeAndMaybeRun(created.task_id, {
      manualExecutor: normalizedModel.mode === 'local' ? null : manualExecutor,
      preferredModel: resolvedPreferredModel,
      strictPreferredModel: normalizedModel.strictPreferredModel,
      forceLocal: normalizedModel.mode === 'local',
      actionParams,
      executeImmediately,
      asyncExecution
    })
  }

  async rerouteTask(taskId, {targetExecutor, preferredModel = null, actionParams = {}, executeImmediately = true, asyncExecution = false}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status === 'completed' || task.status === 'cancelled') {
      throw Object.assign(new Error('已终结任务不能改派，请发起新任务'), {status: 409, code: 'TASK_ALREADY_TERMINAL'})
    }
    const rawRequested = preferredModel ?? actionParams?.model ?? actionParams?.preferred_model ?? actionParams?.model_id ?? task.preferred_model ?? null
    const normalizedModel = normalizeRequestedModel(rawRequested)
    return this._routeAndMaybeRun(taskId, {
      manualExecutor: normalizedModel.mode === 'local' ? null : targetExecutor,
      preferredModel: normalizedModel.preferredModel,
      strictPreferredModel: normalizedModel.strictPreferredModel,
      forceLocal: normalizedModel.mode === 'local',
      actionParams,
      executeImmediately,
      asyncExecution
    })
  }

  async retryTask(taskId, {actionId = 'retry_same', targetExecutor = null, preferredModel = null, actionParams = {}, asyncExecution = false} = {}) {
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
    const rawRequested = preferredModel ?? actionParams?.model ?? actionParams?.preferred_model ?? actionParams?.model_id ?? task.preferred_model ?? null
    const normalizedModel = normalizeRequestedModel(rawRequested)
    const isLocalSwitch = actionId === 'switch_local' || normalizedModel.mode === 'local'
    const nextExecutor = isLocalSwitch
      ? 'dsh'
      : (targetExecutor || task.routing_decision?.target_executor || null)
    return this._routeAndMaybeRun(taskId, {
      manualExecutor: nextExecutor,
      forceLocal: isLocalSwitch,
      preferredModel: isLocalSwitch ? null : normalizedModel.preferredModel,
      strictPreferredModel: isLocalSwitch ? false : normalizedModel.strictPreferredModel,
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

    this.activeOrchestrations.add(activeTask.task_id)
    try {
      const outcome = await this.orchestrationEngine.handleAction({
        task: activeTask,
        action,
        targetExecutor,
        actionParams
      })
      this.activeOrchestrations.delete(activeTask.task_id)
      return this._persistOrchestrationOutcome(activeTask, outcome, {actionLabel: action})
    } finally {
      this.activeOrchestrations.delete(activeTask.task_id)
    }
  }

  async _routeAndMaybeRun(taskId, {
    manualExecutor = null,
    preferredModel = null,
    strictPreferredModel = null,
    forceLocal = false,
    actionParams = {},
    executeImmediately = true,
    asyncExecution = false,
    precomputedRoute = null
  } = {}) {
    const routeStartedAt = this.nowFn()
    const task = this.jarvisLedger.getTask(taskId)
    const rawRequested = preferredModel ?? actionParams?.model ?? actionParams?.preferred_model ?? actionParams?.model_id ?? task.preferred_model ?? null
    const normalizedModel = normalizeRequestedModel(rawRequested)
    const effectivePreferredModel = forceLocal ? null : normalizedModel.preferredModel
    const effectiveStrictModel = forceLocal
      ? false
      : (strictPreferredModel !== null ? Boolean(strictPreferredModel) : normalizedModel.strictPreferredModel)
    const effectiveForceLocal = forceLocal || normalizedModel.mode === 'local'
    const effectivePrompt = effectiveForceLocal && !/^(@本地|\/local)\b/i.test(task.original_prompt)
      ? `@本地 ${task.original_prompt}`
      : task.original_prompt

    const routed = precomputedRoute || await this.router.route({
      prompt: effectivePrompt,
      attachments: task.attachments,
      manualExecutor: effectiveForceLocal ? null : manualExecutor,
      actionParams,
      preferredModel: effectivePreferredModel
    })

    if (!routed.ok) {
      const routedTask = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'routed',
        routingDecision: routed.routing_decision,
        progressStep: `路由阻断：${routed.failure_info.code}`,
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
        actionScope: {summary: '路由安全/配额护栏拦截', targets: [routed.routing_decision.target_executor]},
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
      preferredModel: effectivePreferredModel !== null ? effectivePreferredModel : undefined,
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

    // M2-04: @本地 explicit生图 request guard
    if (orchMode === 'local' && /(画一张|画图|生图|生成.*图片|海报|插画|壁纸)/i.test(routed.clean_prompt || '') && !/\b(?:svg|mermaid|html)\b/i.test(routed.clean_prompt || '') && actionParams.allow_cloud_opt_in !== true) {
      const blockNow = this.nowFn()
      const failed = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'failed',
        progressStep: '@本地 断网模式拦截云端生图请求',
        progressPercent: 100,
        timelineSummary: '当前为 @本地 0 上云断网模式，本机未启用本地生图模型，已拒绝外发云端',
        failureInfo: {
          category: 'permission_denied',
          code: 'LOCAL_CAPABILITY_INSUFFICIENT',
          reason_text: '@本地 断网模式严格保证 0 字节外发云端，当前本机未挂载离线位图生图模型；如需解除断网锁，请手动点击下方按钮改派云端生图通道。',
          retry_options: [
            {action_id: 'switch_executor', label: '解除 @本地 并改派云端生图 (image)', target_executor: 'image', mode: 'target_agent'},
            {action_id: 'cancel', label: '保持本地断网并取消', target_executor: null, mode: 'none'}
          ]
        },
        nowMs: blockNow
      })
      this._emitTurnTelemetry(failed, {
        outcome: 'failed',
        failureCategory: 'permission_denied',
        failureCode: 'LOCAL_CAPABILITY_INSUFFICIENT',
        lane: routed.execution_lane || 'fast',
        subIntent: 'image_gen',
        routeCategory: 'content_generation',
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

    const capInfo = resolveCapabilityAndRisk(routed, actionParams, {prompt: effectivePrompt})
    const effectiveActionParams = {
      ...actionParams,
      ...(effectivePreferredModel
        ? {
            model: effectivePreferredModel,
            preferred_model: effectivePreferredModel,
            strict_preferred_model: effectiveStrictModel
          }
        : {strict_preferred_model: false}),
      ...(routed.execution_lane ? {execution_lane: routed.execution_lane} : {}),
      ...(routed.sub_intent ? {sub_intent: routed.sub_intent} : {}),
      ...(capInfo.isSpecialHighRisk ? {is_special_high_risk: true} : {}),
      ...(capInfo.actionKind ? {action_kind: capInfo.actionKind} : {}),
      ...(capInfo.url ? {url: capInfo.url} : {}),
      ...(capInfo.useLoginState ? {use_login_state: true} : {})
    }
    if (capInfo.capabilityId === 'mac.file_delete_or_move_sensitive') {
      effectiveActionParams.paths = capInfo.targets || []
    } else if (capInfo.capabilityId === 'mac.files.trash' && (!Array.isArray(effectiveActionParams.paths) || effectiveActionParams.paths.length === 0)) {
      const extractedPaths = (String(task.original_prompt || '').match(/~\/[A-Za-z0-9._/-]+/g) || [])
        .map(p => p.replace(/[，。,.;；:：)）]+$/, ''))
        .filter(Boolean)
      if (extractedPaths.length > 0) {
        effectiveActionParams.paths = extractedPaths
      }
    }
    const targets = Array.isArray(capInfo.targets)
      ? capInfo.targets.map(String)
      : Array.isArray(effectiveActionParams.paths) && effectiveActionParams.paths.length > 0
        ? effectiveActionParams.paths.map(String)
        : Array.isArray(effectiveActionParams.moves) && effectiveActionParams.moves.length > 0
          ? effectiveActionParams.moves.map(m => String(m.from || m.to || 'file'))
          : [effectiveActionParams.root_dir || routed.executor_ref.executor_id]

    const taintLevel = effectiveActionParams.taint_level || task.taint_level || 'T0'
    const envHash = computeCleanEnvHash()
    const argv = Array.isArray(effectiveActionParams.argv)
      ? effectiveActionParams.argv.map(String)
      : (capInfo.capabilityId === 'mac.files.trash' ? ['/bin/mv', '-n', '--', ...targets, '~/.Trash'] : [capInfo.capabilityId, ...targets])
    const cwd = String(effectiveActionParams.cwd || os.homedir())

    const actionScope = {
      capability_id: capInfo.capabilityId,
      targets,
      summary: effectiveActionParams.summary || capInfo.summary || `${capInfo.capabilityId}: ${task.original_prompt.slice(0, 80)}`,
      irreversible: capInfo.irreversible,
      estimated_cost_usd: Number(effectiveActionParams.estimated_cost_usd || 0),
      argv,
      cwd,
      env_hash: envHash
    }

    const gate = evaluatePermissionGate({
      taskId,
      stepId: `step-${capInfo.capabilityId}`,
      riskLevel: capInfo.riskLevel,
      capabilityId: capInfo.capabilityId,
      actionKind: effectiveActionParams.action_kind || effectiveActionParams.operation || null,
      actionScope,
      targetDeviceId: routed.executor_ref.node_id,
      hasRollbackSnapshot: capInfo.hasRollbackSnapshot,
      taintLevel,
      explicitSpecialHighRisk: effectiveActionParams.is_special_high_risk ?? null,
      grantLookupFn: gParams =>
        this._lookupPermissionGrantForGate({
          capabilityId: gParams.capability_id || gParams.capabilityId,
          actionKind: gParams.action_kind || gParams.actionKind,
          actionScope,
          riskLevel: gParams.risk_level || gParams.riskLevel,
          isSpecialHighRisk: gParams.is_special_high_risk ?? gParams.isSpecialHighRisk ?? null,
          taintLevel: gParams.taint_level || gParams.taintLevel || taintLevel,
          url: effectiveActionParams.url || '',
          nowMs: gParams.now_ms ?? gParams.nowMs ?? this.nowFn()
        }),
      homeDir: this.homeDir,
      nowMs: this.nowFn()
    })

    if (!gate.allowed) {
      const isL3 = gate.risk_level === 'L3'
      const stepId = `step-${capInfo.capabilityId}`
      const confirmationId = `cfm-${randomBytes(6).toString('hex')}`
      const nowMs = this.nowFn()

      let challenge = null
      if (isL3 && this.tier3Verifier) {
        challenge = this.tier3Verifier.issuePendingChallenge({
          confirmationId,
          taskId,
          stepId,
          riskLevel: 'L3',
          capabilityId: capInfo.capabilityId,
          argv,
          cwd,
          envHash,
          ttlSeconds: Number(effectiveActionParams.ttl_seconds || 60),
          nowMs
        })
      }

      const pending = this.jarvisLedger.createPendingConfirmation({
        taskId,
        stepId,
        riskLevel: isL3 ? 'L3' : 'L2',
        targetDeviceId: routed.executor_ref.node_id,
        actionScope,
        confirmationId,
        actionScopeSha256: challenge ? challenge.action_scope_sha256 : null,
        expiresAt: challenge ? challenge.expires_at : null,
        expiresAtMs: challenge ? challenge.expires_at_ms : null,
        nonce: challenge ? challenge.nonce : null,
        challengeNonce: challenge ? challenge.nonce : null,
        requiresHardwareSignature: isL3,
        taintLevel,
        argv,
        cwd,
        envHash,
        ttlSeconds: Number(effectiveActionParams.ttl_seconds || (isL3 ? 60 : 300)),
        nowMs
      })

      const approvalCard = buildAliceApprovalCard({
        cardId: `card-${confirmationId}`,
        confirmationId: pending.confirmation_id,
        taskId,
        stepId,
        riskLevel: pending.risk_level,
        title: isL3
          ? '特别高危操作 · 需 Touch ID 硬件指纹签名（授权带时效）'
          : (gate.is_special_high_risk ? '特别高危事项审批 · 授权带时效' : '操作权限审批'),
        summary: actionScope.summary,
        capabilityId: capInfo.capabilityId,
        actionKind: effectiveActionParams.action_kind || effectiveActionParams.operation || null,
        targets,
        argv,
        cwd,
        url: effectiveActionParams.url || null,
        estimatedCostUsd: actionScope.estimated_cost_usd,
        taintLevel,
        requiresHardwareSignature: isL3,
        challengeNonce: pending.challenge_nonce || null,
        actionScopeSha256: pending.action_scope_sha256,
        expiresAt: pending.expires_at,
        expiresAtMs: pending.expires_at_ms,
        nonce: pending.nonce || null,
        envHash,
        explicitSpecialHighRisk: gate.is_special_high_risk ? true : (effectiveActionParams.is_special_high_risk ?? null),
        homeDir: this.homeDir
      })

      this._setPendingActionParams(taskId, {
        capabilityId: capInfo.capabilityId,
        actionKind: approvalCard.action_kind,
        matterScopeKey: approvalCard.matter_scope_key,
        isSpecialHighRisk: approvalCard.is_special_high_risk,
        url: effectiveActionParams.url || null,
        executorId: routed.executor_ref.executor_id,
        args: effectiveActionParams,
        actionScope,
        argv,
        cwd,
        envHash
      })

      const waitingTask = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'awaiting_confirmation',
        pendingConfirmation: pending,
        structuredCards: [approvalCard],
        taintLevel,
        progressStep: isL3 ? '命中 Tier-3 硬件核身拦截，等待 Touch ID 指纹签名' : '命中权限审批，等待批准后立即执行',
        progressPercent: 35,
        timelineSummary: gate.reason,
        nowMs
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

    const grantExecToken = (gate.risk_level === 'L3' && gate.grant?.hardware_verified)
      ? this._mintGrantBackedL3ExecutionToken({
          taskId: routedTask.task_id,
          stepId: `step-${capInfo.capabilityId}`,
          actionScope,
          targetDeviceId: routed.executor_ref.node_id,
          grant: gate.grant,
          nowMs: this.nowFn()
        })
      : null

    return this._runExecutorAndFinalize(routedTask, {
      capabilityId: capInfo.capabilityId,
      riskLevel: gate.risk_level,
      executorId: routed.executor_ref.executor_id,
      args: gate.grant ? {...effectiveActionParams, [VERIFIED_NATURAL_LANGUAGE_APPROVAL]: true} : effectiveActionParams,
      actionScope,
      confirmationToken: grantExecToken,
      confirmation: grantExecToken
        ? {
            required: true,
            decision: 'approved',
            confirmed_by: gate.grant.granted_by || 'owner',
            confirmed_at: gate.grant.created_at,
            confirmation_device: gate.grant.granted_device || 'mac-primary',
            token_hash: gate.grant.token_hash || null
          }
        : {required: false, decision: 'not_required'},
      asyncExecution
    })
  }

  async confirmTask(taskId, {
    decision = 'approve',
    ttlSeconds = null,
    confirmedBy = 'owner',
    confirmationDevice = 'mac-primary',
    hardwareSignatureB64 = null,
    publicKeySpkiB64 = null,
    challengeNonce = null,
    actionScopeSha256 = null,
    expectedArgv = null,
    expectedCwd = null,
    isLoopback = true
  } = {}) {
    const task = this.jarvisLedger.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    if (task.status !== 'awaiting_confirmation' || !task.pending_confirmation) {
      // Check if an earlier concurrent confirm already consumed this task's challenge!
      if (task.status === 'running' || task.status === 'completed') {
        throw Object.assign(new Error('一次性确认单已被消费，严禁并发重放'), {
          status: 403,
          code: 'CONFIRMATION_REPLAY_DETECTED'
        })
      }
      throw Object.assign(new Error('当前任务不处于等待确认状态'), {status: 409, code: 'NOT_AWAITING_CONFIRMATION'})
    }

    const pending = this.jarvisLedger.getPendingConfirmation(taskId)
    const nowMs = this.nowFn()
    const expiresMs = task.pending_confirmation.expires_at_ms ?? Date.parse(task.pending_confirmation.expires_at)
    const pendingCtx = this._getPendingActionParams(taskId) || {
      capabilityId: task.pending_confirmation.action_scope.capability_id,
      executorId: task.executor_ref?.executor_id || 'mac-local-executor',
      args: {},
      actionScope: task.pending_confirmation.action_scope,
      argv: task.pending_confirmation.argv || task.pending_confirmation.action_scope.argv || null,
      cwd: task.pending_confirmation.cwd || task.pending_confirmation.action_scope.cwd || null,
      envHash: task.pending_confirmation.env_hash || task.pending_confirmation.action_scope.env_hash || null
    }

    // Fail-Closed on timeout (Red Line #1 / W-10)
    if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
      if (pending) {
        this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
          status: 'expired_fail_closed',
          confirmedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
        })
      }
      this._deletePendingActionParams(taskId)
      const cancelled = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'cancelled',
        progressStep: '确认已超时，按默认安全拒绝策略自动取消',
        progressPercent: 100,
        timelineSummary: '审批超时（Fail-Closed），任务已安全取消，未执行任何高风险动作',
        nowMs
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: confirmedBy, surface: task.source_surface, device_id: `${task.source_surface}-primary`},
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

    const highRiskInfo = classifySpecialHighRiskMatter({
      capabilityId: pendingCtx.capabilityId,
      riskLevel: task.pending_confirmation.risk_level,
      actionKind: pendingCtx.actionKind || null,
      targets: pendingCtx.actionScope?.targets || [],
      summary: pendingCtx.actionScope?.summary || '',
      url: pendingCtx.url || null,
      explicitSpecialHighRisk: pendingCtx.isSpecialHighRisk ?? null
    })
    const aliceDecision = normalizeAliceApprovalDecision(decision, {
      isSpecialHighRisk: highRiskInfo.is_special_high_risk,
      ttlSeconds
    })
    const isApproved = aliceDecision.is_approved

    if (!isApproved) {
      if (pending) {
        this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
          status: 'rejected',
          confirmedBy,
          confirmationDevice,
          confirmedAt: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
        })
      }
      this._deletePendingActionParams(taskId)
      try { this.executors?.coreTools?._stagedJobs?.delete?.(taskId) } catch {}
      const cancelled = this.jarvisLedger.transitionTask(taskId, {
        toStatus: 'cancelled',
        progressStep: '已按你的决定拒绝该高权限操作，会话保持畅通可继续派活',
        progressPercent: 100,
        timelineSummary: `用户（${confirmedBy} @ ${confirmationDevice}）拒绝了 ${task.pending_confirmation.risk_level} 操作（未执行任何副作用）`,
        nowMs
      })
      this.jarvisLedger.recordAudit({
        taskId,
        initiator: {actor_id: confirmedBy, surface: task.source_surface, device_id: `${task.source_surface}-primary`},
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
      return {
        task: cancelled,
        decision_applied: 'deny',
        grant: null,
        conversation_ready: true,
        alternative_hint: '已拒绝本次高权限动作（0 副作用），当前对话无需重置，可直接继续指示替代方案。'
      }
    }

    const confirmedAtIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    let executionToken = null
    let verifiedTokenHash = null

    // ─────────────────────────────────────────────────────────────────────────
    // D3 (V2-P0-04 / JBUG-17): Tier-3 Hardware Signature Verification!
    // Self-minted Hub cfg.token HMAC is PERMANENTLY DELETED for L3!
    // ─────────────────────────────────────────────────────────────────────────
    if (task.pending_confirmation.risk_level === 'L3') {
      if (!this.tier3Verifier) {
        throw Object.assign(new Error('Tier-3 硬件核身校验器未启用，Fail-Closed 拒绝'), {
          status: 403,
          code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'
        })
      }
      let verified
      try {
        verified = this.tier3Verifier.verifyAndConsumeTier3({
          taskId,
          challengeNonce: challengeNonce || task.pending_confirmation.challenge_nonce || task.pending_confirmation.nonce || null,
          actionScopeSha256: actionScopeSha256 || null,
          hardwareSignatureB64,
          publicKeySpkiB64,
          deviceId: confirmationDevice || 'mac-primary',
          expectedCapabilityId: (expectedArgv !== null || expectedCwd !== null) ? pendingCtx.capabilityId : null,
          expectedArgv: expectedArgv ?? pendingCtx.argv ?? null,
          expectedCwd: expectedCwd ?? pendingCtx.cwd ?? null,
          expectedEnvHash: pendingCtx.envHash ?? null,
          isLoopback,
          nowMs
        })
      } catch (err) {
        this.jarvisLedger.recordAudit({
          taskId,
          initiator: {actor_id: confirmedBy, surface: task.source_surface, device_id: confirmationDevice || 'mac-primary'},
          routedTo: {
            executor_id: pendingCtx.executorId,
            executor_type: task.executor_ref?.executor_type || 'device',
            capability_id: pendingCtx.capabilityId,
            model_id: task.executor_ref?.model_id ?? null
          },
          riskLevel: 'L3',
          actionScope: pendingCtx.actionScope,
          confirmation: {required: true, decision: 'rejected', confirmed_by: confirmedBy, confirmed_at: confirmedAtIso, confirmation_device: confirmationDevice, token_hash: null},
          outcome: {status: 'denied', error_code: err?.code || 'TIER3_HARDWARE_SIGNATURE_REQUIRED', reason_text: err?.message || 'Tier-3 硬件签名校验拒绝'},
          nowMs
        })
        throw err
      }

      verifiedTokenHash = verified.token_hash
      const unsignedExecToken = {
        contract_version: '1.0',
        token_id: `sep-${verified.nonce}`,
        task_id: taskId,
        step_id: task.pending_confirmation.step_id,
        risk_level: 'L3',
        action_scope: pendingCtx.actionScope,
        action_scope_sha256: verified.action_scope_sha256,
        target_device_id: task.pending_confirmation.target_device_id,
        nonce: verified.nonce,
        issued_at: confirmedAtIso,
        expires_at: task.pending_confirmation.expires_at,
        single_use: true,
        fail_closed: true,
        confirmed_by: confirmedBy,
        confirmation_device: confirmationDevice,
        confirmed_at: confirmedAtIso,
        signature_alg: 'sep-p256-sha256',
        signature: String(hardwareSignatureB64).trim(),
        hardware_signature_b64: String(hardwareSignatureB64).trim(),
        public_key_spki_b64: publicKeySpkiB64 || null,
        challenge_nonce: verified.nonce,
        hardware_verified: true
      }
      executionToken = {...unsignedExecToken}
      Object.defineProperty(executionToken, HARDWARE_VERIFIED_SEAL_SYMBOL, {
        value: computeHardwareVerifiedSeal(unsignedExecToken, this.signingSecret),
        enumerable: false,
        configurable: false,
        writable: false
      })

      if (pending) {
        this.jarvisLedger.resolveConfirmation(pending.confirmation_id, {
          status: 'approved',
          confirmedBy,
          confirmationDevice,
          confirmedAt: confirmedAtIso,
          tokenHash: verifiedTokenHash
        })
      }
      this._deletePendingActionParams(taskId)

      let persistedL3Grant = null
      if (aliceDecision.persist_grant && typeof this.jarvisLedger.upsertPermissionGrant === 'function') {
        persistedL3Grant = this.jarvisLedger.upsertPermissionGrant({
          grantMode: 'ttl',
          capabilityId: pendingCtx.capabilityId,
          actionKind: pendingCtx.actionKind || 'trash',
          targets: pendingCtx.actionScope?.targets || [],
          cwd: pendingCtx.cwd || pendingCtx.actionScope?.cwd || '',
          matterScopeKey: pendingCtx.matterScopeKey || null,
          riskLevel: 'L3',
          isSpecialHighRisk: true,
          highRiskCategory: highRiskInfo.high_risk_category || 'destructive_delete',
          ttlSeconds: aliceDecision.ttl_seconds,
          grantedBy: confirmedBy,
          grantedDevice: confirmationDevice,
          hardwareVerified: true,
          tokenHash: verifiedTokenHash,
          sourceTaskId: taskId,
          homeDir: this.homeDir,
          nowMs
        })
      }

      // Direct clean execFile (shell: false, 5-var clean env) for ReAct system_trash_files
      if (pendingCtx.isDirectTier3Exec && Array.isArray(verified.argv) && verified.argv.length >= 2) {
        const runningTask = this.jarvisLedger.transitionTask(taskId, {
          toStatus: 'running',
          progressStep: 'Touch ID 硬件核身通过，正在净室执行动作…',
          progressPercent: 75,
          timelineSummary: 'M1 Secure Enclave P-256 硬件签名核验通过，执行受控动作',
          nowMs
        })
        await this.vaultBroker.execCleanFile(verified.argv[0], verified.argv.slice(1), {
          cwd: verified.cwd || os.homedir(),
          shell: false
        })
        const summaryMd = `[结果] Touch ID 硬件指纹签名核验通过，已完成受控清理动作（目标：${pendingCtx.actionScope.targets.map(t => `\`${t}\``).join('、')}）。`
        const doneNow = this.nowFn()
        const completed = this.jarvisLedger.transitionTask(runningTask.task_id, {
          toStatus: 'completed',
          progressStep: '已完成',
          progressPercent: 100,
          timelineSummary: 'Tier-3 硬件核身动作执行完成',
          finalResult: {
            summary_markdown: summaryMd,
            artifacts: [],
            comparison_matrix: null,
            reversible_snapshot_id: null
          },
          nowMs: doneNow
        })
        this.jarvisLedger.recordAudit({
          taskId,
          initiator: {actor_id: confirmedBy, surface: task.source_surface, device_id: confirmationDevice},
          routedTo: {executor_id: 'mac-local-executor', executor_type: 'device', capability_id: pendingCtx.capabilityId, model_id: null},
          riskLevel: 'L3',
          actionScope: pendingCtx.actionScope,
          confirmation: {required: true, decision: 'approved', confirmed_by: confirmedBy, confirmed_at: confirmedAtIso, confirmation_device: confirmationDevice, token_hash: verifiedTokenHash},
          outcome: {status: 'succeeded', error_code: null, reason_text: 'SEP P-256 硬件验签通过并净室执行成功'},
          nowMs: doneNow
        })
        return {
          task: completed,
          decision_applied: aliceDecision.decision,
          converted_from_standing: aliceDecision.converted_from_standing,
          grant: persistedL3Grant
        }
      }

      if (persistedL3Grant) {
        pendingCtx._persistedGrant = persistedL3Grant
      }
    } else {
      // Tier-2 (L2): 1-click user confirmation with atomic SQLite single-use check
      if (pending) {
        const upd = this.jarvisLedger.db.prepare(`
          UPDATE jarvis_confirmations
          SET status = 'approved', confirmed_by = ?, confirmation_device = ?, confirmed_at = ?
          WHERE confirmation_id = ? AND status = 'pending'
        `).run(confirmedBy, confirmationDevice, confirmedAtIso, pending.confirmation_id)
        if (Number(upd?.changes || 0) !== 1) {
          throw Object.assign(new Error('Tier-2 确认单已被消费，严禁并发重复提交'), {
            status: 403,
            code: 'CONFIRMATION_REPLAY_DETECTED'
          })
        }
      }
      const coreToken = issueConfirmationToken({
        taskId,
        stepId: task.pending_confirmation.step_id,
        riskLevel: 'L2',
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
        riskLevel: 'L2',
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
      executionToken = coreToken
      verifiedTokenHash = coreGate.token_hash
      this._deletePendingActionParams(taskId)

      if (aliceDecision.persist_grant && typeof this.jarvisLedger.upsertPermissionGrant === 'function') {
        pendingCtx._persistedGrant = this.jarvisLedger.upsertPermissionGrant({
          grantMode: aliceDecision.grant_mode,
          capabilityId: pendingCtx.capabilityId,
          actionKind: pendingCtx.actionKind || null,
          targets: pendingCtx.actionScope?.targets || [],
          cwd: pendingCtx.cwd || pendingCtx.actionScope?.cwd || '',
          url: pendingCtx.url || null,
          matterScopeKey: pendingCtx.matterScopeKey || null,
          riskLevel: 'L2',
          isSpecialHighRisk: highRiskInfo.is_special_high_risk,
          highRiskCategory: highRiskInfo.high_risk_category,
          ttlSeconds: aliceDecision.ttl_seconds,
          grantedBy: confirmedBy,
          grantedDevice: confirmationDevice,
          hardwareVerified: false,
          tokenHash: verifiedTokenHash,
          sourceTaskId: taskId,
          homeDir: this.homeDir,
          nowMs
        })
      }
    }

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
      const orchRes = this._persistOrchestrationOutcome(runningTask, outcome, {actionLabel: pendingCtx.directive.mode})
      return {
        ...orchRes,
        decision_applied: aliceDecision.decision,
        converted_from_standing: aliceDecision.converted_from_standing,
        grant: pendingCtx._persistedGrant || null
      }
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

    const execOutcome = await this._runExecutorAndFinalize(task, {
      capabilityId: pendingCtx.capabilityId,
      riskLevel: task.pending_confirmation.risk_level,
      executorId: pendingCtx.executorId,
      args: {...(pendingCtx.args || {}), [VERIFIED_NATURAL_LANGUAGE_APPROVAL]: true},
      actionScope: pendingCtx.actionScope,
      confirmationToken: executionToken,
      confirmation: {
        required: true,
        decision: 'approved',
        confirmed_by: confirmedBy,
        confirmed_at: confirmedAtIso,
        confirmation_device: confirmationDevice,
        token_hash: verifiedTokenHash
      }
    })
    return {
      ...execOutcome,
      decision_applied: aliceDecision.decision,
      converted_from_standing: aliceDecision.converted_from_standing,
      grant: pendingCtx._persistedGrant || null
    }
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
        this._setPendingActionParams(routedTask.task_id, {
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
            {action_id: 'switch_local', label: '改用 @本地 零上云断网模式继续', target_executor: 'dsh', mode: 'local'},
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

    this.activeOrchestrations.add(runningTask.task_id)
    const finishOrch = async () => {
      try {
        const outcome = await this.orchestrationEngine.runOrchestration({
          task: runningTask,
          directive,
          actionParams
        })
        this.activeOrchestrations.delete(runningTask.task_id)
        const latest = this.jarvisLedger.getTask(runningTask.task_id)
        if (latest?.status === 'cancelled') return {task: latest, deduplicated: false}
        return this._persistOrchestrationOutcome(runningTask, outcome, {actionLabel: directive.mode})
      } catch (err) {
        this.activeOrchestrations.delete(runningTask.task_id)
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
      } finally {
        this.activeOrchestrations.delete(runningTask.task_id)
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
    const cards = Array.isArray(outcome.structured_cards) && outcome.structured_cards.length > 0 ? outcome.structured_cards : undefined
    const completed = this.jarvisLedger.transitionTask(activeTask.task_id, {
      toStatus: 'completed',
      progressStep: `${actionLabel} 编排已完成结构化汇总`,
      progressPercent: 100,
      timelineSummary: `${actionLabel} 编排全部完成`,
      orchestrationView: outcome.orchestration_view,
      structuredCards: cards,
      finalResult: {
        summary_markdown: outcome.summary_markdown,
        artifacts: outcome.artifacts || [],
        comparison_matrix: outcome.comparison_matrix || null,
        reversible_snapshot_id: null,
        ...(cards ? {structured_cards: cards, cards} : {})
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
      progressStep: isAgentCap ? '正在思考并调度工具…' : '正在处理请求…',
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
    let hardTimedOut = false
    let hardTimer = null
    try {
      const execPromise = this.executors.executeCapability({
        task: runningTask,
        capabilityId,
        executorId,
        args: execArgs,
        confirmationToken,
        expectedActionScope: actionScope,
        signal: ctrl.signal,
        nowMs: this.nowFn()
      })
      const timeoutPromise = new Promise((_, reject) => {
        hardTimer = setTimeout(() => {
          hardTimedOut = true
          try { ctrl.abort() } catch {}
          reject(Object.assign(
            new Error(`回合执行超过安全时限（${Math.round(this.turnHardTimeoutMs / 1000)}s），已自动终止并释放输入状态`),
            {code: 'TURN_EXECUTION_TIMEOUT'}
          ))
        }, this.turnHardTimeoutMs)
      })
      const execResult = await Promise.race([execPromise, timeoutPromise])
      if (hardTimer) {
        clearTimeout(hardTimer)
        hardTimer = null
      }
      // Clear active run lock BEFORE emitting terminal / awaiting_confirmation transition so WS consumers & getCompactConversations see idle state immediately!
      this.activeRuns.delete(runningTask.task_id)
      if (this.jarvisLedger._closed) {
        return {task: runningTask, deduplicated: false}
      }
      const latestBeforeDone = this.jarvisLedger.getTask(runningTask.task_id)
      if (latestBeforeDone?.status === 'cancelled') {
        return {task: latestBeforeDone, deduplicated: false}
      }

      // ReAct Turn staged a Tier-2 or Tier-3 approval gate (e.g. media_search_and_download / system_trash_files)
      if (execResult?.awaiting_confirmation) {
        const conf = execResult.awaiting_confirmation
        const waitNow = this.nowFn()
        const stagedScope = {
          capability_id: conf.capability_id,
          targets: Array.isArray(conf.targets) && conf.targets.length > 0 ? conf.targets : ['~/Movies'],
          summary: conf.summary || '等待用户审批确认',
          irreversible: conf.risk_level === 'L3',
          estimated_cost_usd: 0,
          argv: conf.argv || null,
          cwd: conf.cwd || null,
          env_hash: conf.env_hash || null
        }
        const pending = this.jarvisLedger.createPendingConfirmation({
          taskId: runningTask.task_id,
          stepId: conf.step_id || 'step-react-confirm',
          riskLevel: conf.risk_level === 'L3' ? 'L3' : 'L2',
          targetDeviceId: 'mac-primary',
          actionScope: stagedScope,
          confirmationId: conf.confirmation_id || null,
          actionScopeSha256: conf.action_scope_sha256 || null,
          expiresAt: conf.expires_at || null,
          expiresAtMs: conf.expires_at_ms || null,
          nonce: conf.nonce || null,
          challengeNonce: conf.challenge_nonce || null,
          requiresHardwareSignature: conf.risk_level === 'L3',
          taintLevel: execResult.taint_level || 'T0',
          argv: conf.argv || null,
          cwd: conf.cwd || null,
          envHash: conf.env_hash || null,
          nowMs: waitNow
        })
        this._setPendingActionParams(runningTask.task_id, {
          capabilityId: conf.capability_id,
          actionKind: conf.action_kind || null,
          matterScopeKey: conf.matter_scope_key || null,
          isSpecialHighRisk: Boolean(conf.is_special_high_risk),
          url: conf.job_spec?.browser_args?.url || conf.job_spec?.source_url || null,
          executorId: conf.capability_id === 'media.download' ? 'dsh' : (conf.risk_level === 'L3' ? 'mac-local-executor' : executorId),
          args: {
            ...(execArgs || {}),
            ...(conf.job_spec ? {job_spec: conf.job_spec} : {})
          },
          actionScope: stagedScope,
          argv: conf.argv || null,
          cwd: conf.cwd || null,
          envHash: conf.env_hash || null,
          isDirectTier3Exec: conf.capability_id === 'mac.file_delete_or_move_sensitive'
        })
        const cards = Array.isArray(execResult.structured_cards) && execResult.structured_cards.length > 0
          ? execResult.structured_cards
          : (conf.card ? [conf.card] : undefined)
        const waitingTask = this.jarvisLedger.transitionTask(runningTask.task_id, {
          toStatus: 'awaiting_confirmation',
          pendingConfirmation: pending,
          structuredCards: cards,
          taintLevel: execResult.taint_level || 'T0',
          selectedModel: execResult.selected_model || undefined,
          quotaUsage: execResult.quota_usage,
          progressStep: conf.risk_level === 'L3' ? '等待 Touch ID 硬件指纹签名确认' : '预检完成，等待点击确认后执行',
          progressPercent: 50,
          timelineSummary: stagedScope.summary,
          nowMs: waitNow
        })
        this._emitTurnTelemetry(waitingTask, {
          outcome: 'awaiting_confirmation',
          lane: args?.execution_lane || 'fast',
          subIntent: args?.sub_intent || null,
          executorId,
          capabilityId: conf.capability_id,
          riskLevel: conf.risk_level,
          firstFrameMs: execResult.first_frame_ms ?? null,
          memoryContext: execResult.memory_context || null,
          quotaUsage: execResult.quota_usage || null,
          cachedInputTokens: execResult.cached_input_tokens ?? null,
          toolCallsCount: execResult.tool_calls_count ?? null,
          reactRounds: execResult.react_rounds ?? null,
          nowMs: waitNow
        })
        return {task: waitingTask, deduplicated: false}
      }

      const localOrchView = isLocalMode
        ? {
            contract_version: '1.0',
            mode: 'local',
            isolation_verified: true,
            isolation_badge_text: '本地隐私模式（@本地 · 零上云断网模式，0 字节外发云端）',
            anonymized_labels: [],
            participants: [
              {
                participant_id: 'local_1',
                role: 'local_worker',
                executor_id: 'dsh',
                channel: 'local-loopback',
                model_id: 'local-airgap/tier-a',
                status: 'completed',
                isolated_context: true,
                duration_ms: Number(execResult.quota_usage?.duration_ms || 0),
                quota_usage: {
                  participant_id: 'local_1',
                  executor_id: 'dsh',
                  pool_name: execResult.quota_usage?.pool_name || 'local-airgap',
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
              status_banner: '@本地 零上云断网模式执行完成 · 0 字节外发云端',
              fallback_executor: null,
              available_actions: []
            }
          }
        : undefined

      const doneNow = this.nowFn()
      const cards = Array.isArray(execResult.structured_cards) && execResult.structured_cards.length > 0
        ? execResult.structured_cards
        : undefined
      const taintVal = execResult.taint_level || runningTask.taint_level || undefined

      // UAT-06 (B3): Transparently surface automatic relay failover in reply markdown, timeline, routing_decision & executor_ref!
      const relayTrace = execResult.relay_trace && typeof execResult.relay_trace === 'object' ? execResult.relay_trace : null
      const relayTriggered = Boolean(
        relayTrace?.triggered &&
        relayTrace?.final_route &&
        relayTrace?.initial_route &&
        String(relayTrace.final_route) !== String(relayTrace.initial_route)
      )
      let finalSummaryMd = String(execResult.summary_markdown || '')
      let updatedRoutingDecision = undefined
      let updatedExecutorRef = undefined
      let doneTimelineSummary = `${capabilityId} 执行完成`
      let effectiveFinalExecutorId = executorId

      if (relayTriggered) {
        const fromRoute = String(relayTrace.initial_route)
        const toRoute = String(relayTrace.final_route)
        const firstFailed = Array.isArray(relayTrace.attempts)
          ? relayTrace.attempts.find(a => a.status === 'failed')
          : null
        const failDetail = String(firstFailed?.reason_code || firstFailed?.reason || '通道不可用').slice(0, 64)
        const relayNotice = `> ↪ 自动换路说明：原通道 \`${fromRoute}\` 暂不可用（${failDetail}），已自动切换至 \`${toRoute}\` 完成执行。`
        if (!finalSummaryMd.includes('自动换路说明')) {
          finalSummaryMd = `${relayNotice}\n\n${finalSummaryMd}`
        }
        effectiveFinalExecutorId = toRoute
        doneTimelineSummary = `原通道 ${fromRoute} 异常（${failDetail}），已自动换路至 ${toRoute} 完成执行`
        if (runningTask.routing_decision) {
          updatedRoutingDecision = {
            ...runningTask.routing_decision,
            target_executor: toRoute,
            reason_text: `${runningTask.routing_decision.reason_text || ''} · 自动换路 ${fromRoute} → ${toRoute} (${failDetail})`.replace(/^\s*·\s*/, '')
          }
        }
        if (runningTask.executor_ref) {
          updatedExecutorRef = {
            ...runningTask.executor_ref,
            executor_id: toRoute
          }
        }
      }

      const completed = this.jarvisLedger.transitionTask(runningTask.task_id, {
        toStatus: 'completed',
        hubTaskId: execResult.hub_task_id ?? undefined,
        externalConversationId: execResult.external_conversation_id ?? undefined,
        routingDecision: updatedRoutingDecision,
        executorRef: updatedExecutorRef,
        progressStep: '已完成',
        progressPercent: 100,
        timelineSummary: doneTimelineSummary,
        orchestrationView: localOrchView,
        structuredCards: cards,
        taintLevel: taintVal,
        selectedModel: execResult.selected_model || undefined,
        finalResult: {
          summary_markdown: finalSummaryMd,
          artifacts: execResult.artifacts || [],
          comparison_matrix: null,
          reversible_snapshot_id: execResult.reversible_snapshot_id ?? null,
          ...(cards ? {structured_cards: cards, cards} : {}),
          ...(taintVal ? {taint_level: taintVal} : {})
        },
        quotaUsage: execResult.quota_usage,
        nowMs: doneNow
      })
      this.jarvisLedger.recordAudit({
        taskId: runningTask.task_id,
        initiator: {actor_id: 'owner', surface: runningTask.source_surface, device_id: `${runningTask.source_surface}-primary`},
        routedTo: {
          executor_id: effectiveFinalExecutorId,
          executor_type: runningTask.executor_ref?.executor_type || 'agent',
          capability_id: capabilityId,
          model_id: execResult.selected_model || runningTask.executor_ref?.model_id || null
        },
        riskLevel,
        actionScope,
        confirmation,
        outcome: {status: 'succeeded', error_code: null, reason_text: doneTimelineSummary},
        nowMs: doneNow
      })
      this._emitTurnTelemetry(completed, {
        outcome: 'succeeded',
        lane: args?.execution_lane || null,
        subIntent: args?.sub_intent || null,
        executorId: effectiveFinalExecutorId,
        modelId: execResult.selected_model || undefined,
        capabilityId,
        riskLevel,
        firstFrameMs: execResult.first_frame_ms ?? null,
        memoryContext: execResult.memory_context || null,
        quotaUsage: execResult.quota_usage || null,
        cachedInputTokens: execResult.cached_input_tokens ?? null,
        toolCallsCount: execResult.tool_calls_count ?? null,
        reactRounds: execResult.react_rounds ?? null,
        nowMs: doneNow
      })
      return {task: completed, deduplicated: false}
    } catch (err) {
      if (hardTimer) {
        clearTimeout(hardTimer)
        hardTimer = null
      }
      this.activeRuns.delete(runningTask.task_id)
      if (this.jarvisLedger._closed) {
        return {task: runningTask, deduplicated: false}
      }
      const latestBeforeErr = this.jarvisLedger.getTask(runningTask.task_id)
      if (latestBeforeErr?.status === 'cancelled') {
        return {task: latestBeforeErr, deduplicated: false}
      }
      const code = hardTimedOut ? 'TURN_EXECUTION_TIMEOUT' : (err?.code || 'EXECUTOR_FAILED')
      const reasonText = hardTimedOut
        ? `回合执行超过安全时限（${Math.round(this.turnHardTimeoutMs / 1000)}s），已自动终止并释放输入状态`
        : (err?.message || '执行器调用失败')
      const isPermDenied = err?.status === 403 || /TOKEN|PATH|FORBIDDEN|TAINTED|AIRGAP|BLOCKED|SSRF|RESERVE/.test(code)
      const failCategory = isPermDenied ? 'permission_denied' : 'executor'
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
        outcome: {status: isPermDenied ? 'denied' : 'failed', error_code: code, reason_text: reasonText},
        nowMs: errNow
      })
      this._emitTurnTelemetry(failed, {
        outcome: isPermDenied ? 'denied' : 'failed',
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
      if (hardTimer) clearTimeout(hardTimer)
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
    const res = this.executors.rollbackSnapshot(snapId, {expectedTaskId: taskId})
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
    if (this._staleDraftSweeper) {
      clearInterval(this._staleDraftSweeper)
      this._staleDraftSweeper = null
    }
    const activeIds = new Set([...this.activeRuns.keys(), ...this.activeOrchestrations])
    for (const [taskId, ctrl] of [...this.activeRuns.entries()]) {
      this.activeRuns.delete(taskId)
      try { ctrl.abort() } catch {}
    }
    this.activeOrchestrations.clear()
    if (this.jarvisLedger && !this.jarvisLedger._closed) {
      const closeNow = this.nowFn()
      for (const taskId of activeIds) {
        try {
          const cur = this.jarvisLedger.getTask(taskId)
          if (cur && ['created', 'routed', 'running'].includes(cur.status)) {
            this.cancellingTaskIds.add(taskId)
            try {
              this.jarvisLedger.transitionTask(taskId, {
                toStatus: 'cancelled',
                progressStep: '服务热重载或关闭，已自动释放回合状态',
                progressPercent: 100,
                timelineSummary: '服务关闭前自动清理在途回合，防止重启后永久卡在执行中',
                nowMs: closeNow
              })
            } finally {
              this.cancellingTaskIds.delete(taskId)
            }
          }
        } catch {}
      }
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
      this._deletePendingActionParams(taskId)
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
