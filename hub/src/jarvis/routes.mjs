import {JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION, jarvisErrorResponse} from './contract.mjs'
import {loadQuotaPolicy} from '../quota-policy.mjs'
import {JarvisWave1Executors} from './executors.mjs'
import {ScopedKeyPool, closeSharedLoopbackHttpAgent} from './fast-lane-pool.mjs'
import {JarvisHubHistorySync} from './hub-history-sync.mjs'
import {JarvisLedger} from './ledger.mjs'
import {JarvisMemoryStore, normalizeJarvisMemoryPolicy} from './memory.mjs'
import {JarvisMemoryCandidateStore, normalizeJarvisMemoryCandidatesPolicy} from './memory-candidates.mjs'
import {JarvisTelemetryStore, normalizeJarvisTelemetryPolicy, parseTelemetryWindowMs} from './telemetry.mjs'
import {JarvisNativeAgentSessionManager} from './native-agent-bridges.mjs'
import {redactJarvis} from './permissions.mjs'
import {JarvisQuotaGuard} from './quota-guard.mjs'
import {JarvisRelayOfflineBridge} from './relay-bridge.mjs'
import {JarvisRouter} from './router.mjs'
import {JarvisCoreService} from './service.mjs'
import {createJarvisWs} from './ws.mjs'

function csvEscapeCell(val) {
  let s = String(val ?? '')
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

function buildAuditCsv(events, cfg) {
  const header = ['event_id', 'task_id', 'timestamp', 'surface', 'device_id', 'executor_id', 'capability_id', 'risk_level', 'summary', 'confirmation_decision', 'confirmed_by', 'outcome_status', 'error_code']
  const rows = [header.join(',')]
  for (const e of events) {
    rows.push([
      e.event_id,
      e.task_id,
      e.timestamp,
      e.initiator?.surface || '',
      e.initiator?.device_id || '',
      e.routed_to?.executor_id || '',
      e.routed_to?.capability_id || '',
      e.risk_level || '',
      redactJarvis(e.action_scope?.summary || '', cfg),
      e.confirmation?.decision || '',
      e.confirmation?.confirmed_by || '',
      e.outcome?.status || '',
      e.outcome?.error_code || ''
    ].map(csvEscapeCell).join(','))
  }
  return rows.join('\n')
}

export const JARVIS_NOT_HANDLED = Symbol('jarvis_not_handled')

export function isJarvisPath(pathname) {
  return typeof pathname === 'string' && (pathname === '/jarvis/v1' || pathname.startsWith('/jarvis/v1/'))
}

export function createJarvisRuntime({
  db,
  rootDir,
  epoch,
  cfg = {},
  hubLedger = null,
  hubDispatcher = null,
  quotaSamples = null,
  getLiveQuotas = null,
  allowedMacRoots = null,
  trashDir = null,
  signingSecret = null,
  intentClassifier = null,
  agentRunner = null,
  agentSessionManager = null,
  enableNativeBridges = null,
  prewarmNativeBridges = null,
  orchestrationTimeoutMs = null,
  relayUrl = null,
  remoteAdapters = {},
  memoryPolicy = null,
  memoryCandidatesPolicy = null,
  telemetryPolicy = null,
  telemetryStore: customTelemetryStore = null,
  nowFn = () => Date.now()
}) {
  let wsHub = null
  let hubHistorySync = null
  let runtimeClosed = false
  const SYNC_EVENT_TYPES = new Set([
    'task.completed',
    'task.failed',
    'task.cancelled',
    'task.awaiting_confirmation'
  ])
  const pendingHubSyncTaskIds = new Set()
  let hubSyncScheduled = false
  const flushHubHistorySyncQueue = () => {
    hubSyncScheduled = false
    if (runtimeClosed || !hubHistorySync || pendingHubSyncTaskIds.size === 0) {
      pendingHubSyncTaskIds.clear()
      return
    }
    const batch = [...pendingHubSyncTaskIds]
    pendingHubSyncTaskIds.clear()
    for (const tid of batch) {
      try {
        hubHistorySync.syncByJarvisTaskId(tid)
      } catch {}
    }
  }
  const scheduleHubHistorySync = taskId => {
    if (runtimeClosed || !hubHistorySync || !taskId) return
    pendingHubSyncTaskIds.add(taskId)
    if (!hubSyncScheduled) {
      hubSyncScheduled = true
      setImmediate(flushHubHistorySyncQueue)
    }
  }

  const jarvisLedger = new JarvisLedger(db, {
    rootDir,
    epoch,
    cfg,
    onEvent: frame => {
      // Broadcast WS frame immediately BEFORE any background Hub history sync!
      wsHub?.broadcast(frame)
      if (hubHistorySync && frame?.task_id && SYNC_EVENT_TYPES.has(String(frame.event_type || ''))) {
        scheduleHubHistorySync(frame.task_id)
      }
    }
  })
  if (hubLedger) {
    hubHistorySync = new JarvisHubHistorySync({
      db,
      hubLedger,
      jarvisLedger,
      rootDir,
      nowFn
    })
    try {
      hubHistorySync.backfillAll()
    } catch {}
  }
  wsHub = createJarvisWs({jarvisLedger})
  const shouldEnableNative = enableNativeBridges !== null ? Boolean(enableNativeBridges) : Boolean(hubDispatcher)
  // Lazy Deep-Lane: NEVER eagerly spawn agy acp / codex app-server on Hub boot (0 MB idle child RSS!).
  // Only prewarm if explicitly requested via `prewarmNativeBridges: true`.
  const shouldPrewarmNative = prewarmNativeBridges === true
  const resolvedAgentSessionManager = agentSessionManager || (shouldEnableNative
    ? new JarvisNativeAgentSessionManager({rootDir, cfg, hubDispatcher})
    : null)
  if (resolvedAgentSessionManager && shouldPrewarmNative) {
    resolvedAgentSessionManager.warmup().catch(() => {})
  }
  const scopedKeyPool = hubDispatcher?.gateway
    ? new ScopedKeyPool({gateway: hubDispatcher.gateway, nowFn})
    : null
  const quotaSource = hubDispatcher?.source || null
  const quotaGuard = new JarvisQuotaGuard({
    getLiveQuotas: getLiveQuotas || (hubDispatcher
      ? () => (typeof hubDispatcher.quotas === 'function'
        ? hubDispatcher.quotas()
        : hubDispatcher.source?.snapshot?.())
      : null),
    quotaSource,
    quotaSamples,
    jarvisLedger,
    nowFn
  })
  // Warm lightweight pool-health cache asynchronously after boot so first route() pays ~0ms!
  if (quotaSource) {
    setImmediate(() => {
      if (!runtimeClosed) {
        try { quotaGuard.getPoolHealth() } catch {}
      }
    })
  }
  const origCloseForRestart = wsHub.closeForRestart
  wsHub.closeForRestart = () => {
    runtimeClosed = true
    pendingHubSyncTaskIds.clear()
    try { service?.close?.() } catch {}
    try { jarvisLedger.close() } catch {}
    try { quotaGuard.close() } catch {}
    try { resolvedAgentSessionManager?.close() } catch {}
    try { void scopedKeyPool?.close() } catch {}
    try { closeSharedLoopbackHttpAgent() } catch {}
    return origCloseForRestart()
  }
  const relayBridge = new JarvisRelayOfflineBridge(db, {
    relayUrl: relayUrl || cfg?.jarvisRelayUrl || process.env.JARVIS_RELAY_URL || null,
    nowFn
  })
  const router = new JarvisRouter({quotaGuard, intentClassifier})
  const effectiveSecret = signingSecret || `${cfg?.token || 'jarvis-local-secret'}-hmac-v1-padding`
  const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled'])
  let service = null
  const onTransientEvent = ({
    taskId,
    delta = '',
    offset = 0,
    isReset = false,
    partialReply = '',
    stepText,
    participantId = null,
    participantRole = null,
    participantExecutor = null
  }) => {
    if (taskId) {
      if (service?.isTaskCancelling?.(taskId)) return
      if ((typeof delta === 'string' && delta.length > 0) || (typeof partialReply === 'string' && partialReply.length > 0)) {
        try { service?.markTurnFirstFrame?.(taskId, nowFn()) } catch {}
      }
      // 0 SQLite queries during 32ms streaming frames via in-memory status + seq caches!
      const status = typeof jarvisLedger.getTaskStatus === 'function'
        ? jarvisLedger.getTaskStatus(taskId, {allowDbFallback: false})
        : jarvisLedger.getTask(taskId)?.status
      if (status && TERMINAL_TASK_STATUSES.has(status)) return
    }
    wsHub?.broadcastTransient({
      contract_version: JARVIS_CONTRACT_VERSION,
      seq: Math.max(1, jarvisLedger.currentSeq() || 1),
      epoch: jarvisLedger.epoch,
      event_type: 'task.progress',
      task_id: taskId || null,
      timestamp: new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      idempotency_key: null,
      payload: {
        status: 'running',
        streaming: true,
        delta: typeof delta === 'string' ? delta : '',
        offset: Number.isFinite(Number(offset)) ? Number(offset) : 0,
        is_reset: Boolean(isReset),
        partial_reply: typeof partialReply === 'string' ? partialReply : '',
        step_text: typeof stepText === 'string' ? stepText : '正在生成回复…',
        ...(participantId ? {participant_id: participantId} : {}),
        ...(participantRole ? {participant_role: participantRole} : {}),
        ...(participantExecutor ? {participant_executor: participantExecutor} : {})
      }
    })
  }
  const resolveMemoryPolicy = () => {
    let base = cfg?.jarvisMemory || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisMemory || base
      } catch {}
    }
    return normalizeJarvisMemoryPolicy({
      ...(base || {}),
      ...(memoryPolicy || {})
    })
  }
  const memoryStore = new JarvisMemoryStore(db, {
    cfg,
    getPolicy: resolveMemoryPolicy,
    nowFn
  })

  const resolveMemoryCandidatesPolicy = () => {
    let base = cfg?.jarvisMemoryCandidates || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisMemoryCandidates || base
      } catch {}
    }
    return normalizeJarvisMemoryCandidatesPolicy({
      ...(base || {}),
      ...(memoryCandidatesPolicy || {})
    })
  }
  const memoryCandidateStore = new JarvisMemoryCandidateStore(db, {
    memoryStore,
    cfg,
    getPolicy: resolveMemoryCandidatesPolicy,
    nowFn
  })

  const resolveTelemetryPolicy = () => {
    let base = cfg?.jarvisTelemetry || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisTelemetry || base
      } catch {}
    }
    return normalizeJarvisTelemetryPolicy({
      ...(base || {}),
      ...(telemetryPolicy || {})
    })
  }
  const telemetryStore = customTelemetryStore || new JarvisTelemetryStore(db, {
    cfg,
    getPolicy: resolveTelemetryPolicy,
    nowFn
  })

  const executors = new JarvisWave1Executors({
    jarvisLedger,
    memoryStore,
    quotaGuard,
    hubLedger,
    hubDispatcher,
    allowedMacRoots,
    trashDir,
    signingSecret: effectiveSecret,
    agentRunner,
    agentSessionManager: resolvedAgentSessionManager,
    scopedKeyPool,
    onTransientEvent,
    relayBridge,
    remoteAdapters
  })
  service = new JarvisCoreService({
    jarvisLedger,
    memoryStore,
    telemetryStore,
    quotaGuard,
    router,
    executors,
    signingSecret: effectiveSecret,
    orchestrationTimeoutMs,
    nowFn
  })

  return {
    jarvisLedger,
    memoryStore,
    memoryCandidateStore,
    telemetryStore,
    hubHistorySync,
    quotaGuard,
    router,
    executors,
    service,
    relayBridge,
    agentSessionManager: resolvedAgentSessionManager,
    ws: wsHub,
    close: () => wsHub.closeForRestart()
  }
}

export function createJarvisRouter({
  runtime,
  readOnlyAuthorized,
  execAuthorized,
  sameOriginWrite,
  requestActor = null,
  body
}) {
  const {jarvisLedger, memoryStore, memoryCandidateStore, telemetryStore, quotaGuard, executors, service, relayBridge} = runtime
  const resolveActor = (req, fallback = 'owner') => (
    typeof requestActor === 'function' ? requestActor(req, fallback) : fallback
  )

  function setContractHeader(res) {
    if (res && typeof res.setHeader === 'function') {
      res.setHeader(JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION)
    }
  }

  function sendError(res, status, code, message, {category = 'unknown', details = null} = {}) {
    setContractHeader(res)
    const err = new Error(message)
    err.status = status
    err.jarvisPayload = jarvisErrorResponse(code, message, {category, details})
    throw err
  }

  return async function handleJarvisRoute(req, res, url) {
    if (!isJarvisPath(url.pathname)) return JARVIS_NOT_HANDLED
    setContractHeader(res)

    const method = req.method || 'GET'
    const isRead = method === 'GET' || method === 'HEAD'
    if (!isRead && !sameOriginWrite(req)) {
      sendError(res, 403, 'ORIGIN_FORBIDDEN', '跨站来源不允许写操作', {category: 'auth'})
    }
    const isAuthed = isRead
      ? (readOnlyAuthorized(req) || execAuthorized(req))
      : execAuthorized(req)

    if (!isAuthed) {
      sendError(res, 401, 'UNAUTHORIZED', '需要有效配对凭证访问 Jarvis Core API', {category: 'auth'})
    }

    try {
      if (url.pathname === '/jarvis/v1/state' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 30
        const state = service.getState({limit})
        if (runtime.hubHistorySync) {
          state.hub_conversation_links = runtime.hubHistorySync.getConversationLinksMap()
        }
        return state
      }

      if (url.pathname === '/jarvis/v1/conversations' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 60
        const links = runtime.hubHistorySync ? runtime.hubHistorySync.getConversationLinksMap() : {}
        return service.getCompactConversations({limit, hubConversationLinks: links})
      }

      const convDetailMatch = url.pathname.match(/^\/jarvis\/v1\/conversations\/([^/]+)$/)
      if (convDetailMatch && method === 'GET') {
        const convId = decodeURIComponent(convDetailMatch[1])
        const turns = jarvisLedger.listConversationTasks(convId, {limit: 100})
        const links = runtime.hubHistorySync ? runtime.hubHistorySync.getConversationLinksMap() : {}
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          conversation_id: convId,
          hub_task_id: links[convId] || null,
          turns
        }
      }

      if (url.pathname === '/jarvis/v1/tasks' && method === 'GET') {
        const status = url.searchParams.get('status') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          seq: jarvisLedger.currentSeq(),
          tasks: jarvisLedger.listTasks({status, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/tasks' && method === 'POST') {
        const data = await body(req)
        const baseActionParams = data.action_params && typeof data.action_params === 'object' ? {...data.action_params} : {}
        if (data.memory_scope !== undefined) baseActionParams.memory_scope = data.memory_scope
        if (data.memory_scopes !== undefined) baseActionParams.memory_scopes = data.memory_scopes
        if (data.memory_tags !== undefined) baseActionParams.memory_tags = data.memory_tags
        if (data.memory_budget_bytes !== undefined) baseActionParams.memory_budget_bytes = data.memory_budget_bytes
        if (data.memory_injection_enabled !== undefined) baseActionParams.memory_injection_enabled = data.memory_injection_enabled
        const resObj = await service.submitTask({
          prompt: data.prompt ?? data.original_prompt,
          sourceSurface: data.source_surface || 'mac',
          contextMeta: data.context_meta || null,
          attachments: Array.isArray(data.attachments) ? data.attachments : [],
          manualExecutor: data.manual_executor || null,
          idempotencyKey: data.idempotency_key || null,
          conversationId: data.conversation_id || data.external_conversation_id || null,
          actionParams: baseActionParams,
          executeImmediately: data.execute_immediately !== false,
          asyncExecution: data.async_execution === true
        })
        const memoryContext = memoryStore?.getTaskInjectionMeta?.(resObj.task?.task_id) || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          deduplicated: resObj.deduplicated,
          task: resObj.task,
          ...(memoryContext ? {memory_context: memoryContext} : {})
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Unified Local-First Memory / Context Layer (/jarvis/v1/memories*)
      // Explicit write only; readOnly token allowed for GET; exec token required for POST/DELETE.
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/memories' && method === 'GET') {
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const tag = url.searchParams.get('tag') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryStore.list({scope, scopes, kind, tag, limit})
        }
      }

      if ((url.pathname === '/jarvis/v1/memories' || url.pathname === '/jarvis/v1/memories/remember') && method === 'POST') {
        const data = await body(req)
        const memory = memoryStore.remember({
          content: data.content,
          kind: data.kind ?? data.type,
          tags: data.tags,
          scope: data.scope,
          source: data.source,
          expiresAt: data.expires_at ?? data.expiresAt,
          ttlSeconds: data.ttl_seconds ?? data.ttlSeconds,
          actor: 'owner'
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          memory
        }
      }

      if ((url.pathname === '/jarvis/v1/memories/search' || url.pathname === '/jarvis/v1/memories/recall') && method === 'GET') {
        const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
        const rawTags = url.searchParams.get('tags') || url.searchParams.get('tag') || ''
        const tags = rawTags ? rawTags.split(',').map(s => s.trim()).filter(Boolean) : []
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const limit = Number(url.searchParams.get('limit')) || 20
        const budgetRaw = url.searchParams.get('budget_bytes') ?? url.searchParams.get('max_bytes')
        const budgetBytes = budgetRaw !== null && budgetRaw !== '' ? Number(budgetRaw) : null
        const strictSecretCheck = ['1', 'true', 'yes'].includes(String(url.searchParams.get('strict_secret_check') || '').toLowerCase())
        const includeStandingPreferences = ['1', 'true', 'yes'].includes(String(url.searchParams.get('include_standing_preferences') || '').toLowerCase())
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryStore.recall({
            query: q,
            tags,
            scope,
            scopes,
            kind,
            limit,
            budgetBytes,
            strictSecretCheck,
            includeStandingPreferences
          })
        }
      }

      if (url.pathname === '/jarvis/v1/memories/stats' && method === 'GET') {
        return memoryStore.stats()
      }

      if (url.pathname === '/jarvis/v1/memories/audit' && method === 'GET') {
        const action = url.searchParams.get('action') || null
        const scope = url.searchParams.get('scope') || null
        const memoryId = url.searchParams.get('memory_id') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          events: memoryStore.listAudit({action, scope, memoryId, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/memories/forget' && method === 'POST') {
        const data = await body(req)
        const out = memoryStore.forget({
          id: data.id ?? null,
          ids: Array.isArray(data.ids) ? data.ids : null,
          scope: data.scope ?? null,
          reason: data.reason || 'explicit_forget',
          actor: 'owner'
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/memories/purge-expired' && method === 'POST') {
        const out = memoryStore.purgeExpired({actor: 'owner'})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Candidate Memory Confirmation Queue (/jarvis/v1/memories/candidates*)
      // Explicit propose only; unconfirmed items are NEVER recalled/injected.
      // Read-only token: summary/stats/audit & metadata-only list (NO plaintext, CANNOT confirm/reject).
      // Exec token + same-origin: propose, view plaintext, confirm, reject, purge-expired.
      // ─────────────────────────────────────────────────────────────────────
      if ((url.pathname === '/jarvis/v1/memories/candidates/summary' || url.pathname === '/jarvis/v1/memories/candidates/stats') && method === 'GET') {
        const autoPurgeParam = url.searchParams.get('auto_purge')
        const autoPurge = autoPurgeParam === null ? true : !['0', 'false', 'no'].includes(String(autoPurgeParam).toLowerCase())
        return memoryCandidateStore.summary({autoPurge})
      }

      if (url.pathname === '/jarvis/v1/memories/candidates/audit' && method === 'GET') {
        const action = url.searchParams.get('action') || null
        const scope = url.searchParams.get('scope') || null
        const candidateId = url.searchParams.get('candidate_id') || null
        const memoryId = url.searchParams.get('memory_id') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          local_only: true,
          no_plaintext: true,
          events: memoryCandidateStore.listAudit({action, scope, candidateId, memoryId, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/memories/candidates/purge-expired' && method === 'POST') {
        const out = memoryCandidateStore.purgeExpired({actor: resolveActor(req, 'owner')})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/memories/candidates' && method === 'GET') {
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const tag = url.searchParams.get('tag') || null
        const similarityStatus = url.searchParams.get('similarity_status') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        const autoPurgeParam = url.searchParams.get('auto_purge')
        const autoPurge = autoPurgeParam === null ? true : !['0', 'false', 'no'].includes(String(autoPurgeParam).toLowerCase())
        const includeContent = Boolean(execAuthorized(req))
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryCandidateStore.list({
            scope,
            scopes,
            kind,
            tag,
            similarityStatus,
            limit,
            includeContent,
            autoPurge,
            actor: includeContent ? resolveActor(req, 'owner') : 'readonly'
          })
        }
      }

      if ((url.pathname === '/jarvis/v1/memories/candidates' || url.pathname === '/jarvis/v1/memories/candidates/propose') && method === 'POST') {
        const data = await body(req)
        const actor = resolveActor(req, 'owner')
        const candidate = memoryCandidateStore.propose({
          content: data.content,
          kind: data.kind ?? data.type,
          tags: data.tags,
          scope: data.scope,
          source: data.source ?? 'agent',
          proposedBy: data.proposed_by ?? data.proposedBy ?? actor,
          suggestedExpiresAt: data.suggested_expires_at ?? data.suggestedExpiresAt ?? data.expires_at ?? data.expiresAt,
          suggestedTtlSeconds: data.suggested_ttl_seconds ?? data.suggestedTtlSeconds ?? data.ttl_seconds ?? data.ttlSeconds,
          queueTtlSeconds: data.queue_ttl_seconds ?? data.queueTtlSeconds,
          actor
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          candidate
        }
      }

      const candidateActionMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/candidates\/([^/]+)\/(confirm|reject)$/)
      if (candidateActionMatch && method === 'POST') {
        const candidateId = decodeURIComponent(candidateActionMatch[1])
        const action = candidateActionMatch[2]
        const data = await body(req)
        const actor = resolveActor(req, 'owner')
        if (action === 'confirm') {
          const out = memoryCandidateStore.confirm(candidateId, {
            actor,
            kind: data.kind ?? data.type,
            tags: data.tags,
            scope: data.scope,
            expiresAt: data.expires_at ?? data.expiresAt,
            ttlSeconds: data.ttl_seconds ?? data.ttlSeconds
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...out
          }
        }
        const out = memoryCandidateStore.reject(candidateId, {
          actor,
          reasonCode: data.reason_code ?? data.reason ?? 'explicit_reject'
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      const candidateItemMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/candidates\/([^/]+)$/)
      if (candidateItemMatch) {
        const candidateId = decodeURIComponent(candidateItemMatch[1])
        if (method === 'GET') {
          const includeContent = Boolean(execAuthorized(req))
          const candidate = memoryCandidateStore.getById(candidateId, {
            includeContent,
            actor: includeContent ? resolveActor(req, 'owner') : 'readonly'
          })
          if (!candidate) sendError(res, 404, 'MEMORY_CANDIDATE_NOT_FOUND', `候选记忆不存在或已处理: ${candidateId}`, {category: 'validation'})
          return {contract_version: JARVIS_CONTRACT_VERSION, candidate}
        }
        if (method === 'DELETE') {
          const out = memoryCandidateStore.reject(candidateId, {
            actor: resolveActor(req, 'owner'),
            reasonCode: 'explicit_delete'
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }
      }

      const memoryItemMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/([^/]+)$/)
      if (memoryItemMatch) {
        const memoryId = decodeURIComponent(memoryItemMatch[1])
        if (method === 'GET') {
          const memory = memoryStore.getById(memoryId)
          if (!memory) sendError(res, 404, 'MEMORY_NOT_FOUND', `记忆不存在或已过期: ${memoryId}`, {category: 'validation'})
          return {contract_version: JARVIS_CONTRACT_VERSION, memory}
        }
        if (method === 'DELETE') {
          const out = memoryStore.forget({id: memoryId, reason: 'explicit_delete', actor: 'owner'})
          if (out.deleted_count === 0) {
            sendError(res, 404, 'MEMORY_NOT_FOUND', `记忆不存在: ${memoryId}`, {category: 'validation'})
          }
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Local Sanitized Turn Telemetry (/jarvis/v1/telemetry*)
      // Zero plaintext/secrets; readOnly token for GET; exec token for POST /prune.
      // ─────────────────────────────────────────────────────────────────────
      if ((url.pathname === '/jarvis/v1/telemetry/summary' || url.pathname === '/jarvis/v1/telemetry/aggregate') && method === 'GET') {
        const rawWindow = url.searchParams.get('window') ?? url.searchParams.get('window_ms')
        const windowMs = rawWindow !== null ? parseTelemetryWindowMs(rawWindow) : 24 * 3600 * 1000
        const sinceRaw = url.searchParams.get('since')
        const untilRaw = url.searchParams.get('until')
        const sinceMs = sinceRaw ? (Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : Date.parse(sinceRaw)) : null
        const untilMs = untilRaw ? (Number.isFinite(Number(untilRaw)) ? Number(untilRaw) : Date.parse(untilRaw)) : null
        const routeCategory = url.searchParams.get('route_category') || url.searchParams.get('route') || null
        const lane = url.searchParams.get('lane') || null
        const executorId = url.searchParams.get('executor_id') || url.searchParams.get('agent') || null
        return telemetryStore.aggregate({
          windowMs,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
          untilMs: Number.isFinite(untilMs) ? untilMs : null,
          routeCategory,
          lane,
          executorId
        })
      }

      if ((url.pathname === '/jarvis/v1/telemetry/turns' || url.pathname === '/jarvis/v1/telemetry') && method === 'GET') {
        const rawWindow = url.searchParams.get('window') ?? url.searchParams.get('window_ms')
        const windowMs = rawWindow !== null ? parseTelemetryWindowMs(rawWindow) : null
        const sinceRaw = url.searchParams.get('since')
        const untilRaw = url.searchParams.get('until')
        const sinceMs = sinceRaw ? (Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : Date.parse(sinceRaw)) : null
        const untilMs = untilRaw ? (Number.isFinite(Number(untilRaw)) ? Number(untilRaw) : Date.parse(untilRaw)) : null
        const routeCategory = url.searchParams.get('route_category') || url.searchParams.get('route') || null
        const lane = url.searchParams.get('lane') || null
        const executorId = url.searchParams.get('executor_id') || url.searchParams.get('agent') || null
        const outcome = url.searchParams.get('outcome') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          local_only: true,
          no_plaintext: true,
          turns: telemetryStore.listTurns({
            windowMs,
            sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
            untilMs: Number.isFinite(untilMs) ? untilMs : null,
            routeCategory,
            lane,
            executorId,
            outcome,
            limit
          })
        }
      }

      if (url.pathname === '/jarvis/v1/telemetry/stats' && method === 'GET') {
        return telemetryStore.getStats()
      }

      if (url.pathname === '/jarvis/v1/telemetry/prune' && method === 'POST') {
        const data = await body(req)
        const out = telemetryStore.prune({
          retentionDays: data.retention_days ?? data.retentionDays ?? null,
          maxRows: data.max_rows ?? data.maxRows ?? null
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/quotas' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...quotaGuard.getSnapshot()
        }
      }

      if (url.pathname === '/jarvis/v1/quotas/leaderboard' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...quotaGuard.getLeaderboardAndAnomalies()
        }
      }

      if (url.pathname === '/jarvis/v1/assets/health' && method === 'GET') {
        return executors.getAssetsHealth()
      }

      if (url.pathname === '/jarvis/v1/agents/status' && method === 'GET') {
        const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') || '').toLowerCase())
        if (runtime.agentSessionManager && typeof runtime.agentSessionManager.getStatusSnapshot === 'function') {
          const snap = await runtime.agentSessionManager.getStatusSnapshot({refresh})
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...snap
          }
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          checked_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          summary_zh: 'DSH：隔离模式 ｜ Codex：隔离模式 ｜ Gemini/Claude：隔离模式',
          channels: {
            dsh: {ready: false, protocol: 'dsh-ws-v1', summary_zh: '隔离模式'},
            codex: {ready: false, protocol: 'codex-app-server-v2', summary_zh: '隔离模式'},
            gemini: {ready: false, protocol: 'antigravity-acp-v1', summary_zh: '隔离模式'},
            claude: {ready: false, protocol: 'antigravity-acp-v1', summary_zh: '隔离模式'},
            magpie: {ready: false, protocol: 'magpie-http-sse', summary_zh: '隔离模式'}
          }
        }
      }

      if (url.pathname === '/jarvis/v1/audit' && method === 'GET') {
        const taskId = url.searchParams.get('task_id') || null
        const riskLevel = url.searchParams.get('risk_level') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          events: jarvisLedger.listAuditEvents({taskId, riskLevel, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/audit/export' && method === 'GET') {
        const format = String(url.searchParams.get('format') || 'json').toLowerCase()
        const taskId = url.searchParams.get('task_id') || null
        const riskLevel = url.searchParams.get('risk_level') || null
        const limit = Number(url.searchParams.get('limit')) || 500
        const events = jarvisLedger.listAuditEvents({taskId, riskLevel, limit})
        if (format === 'csv') {
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            format: 'csv',
            filename: 'jarvis-audit-export.csv',
            count: events.length,
            redacted: true,
            csv: buildAuditCsv(events, jarvisLedger.cfg)
          }
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          format: 'json',
          filename: 'jarvis-audit-export.json',
          count: events.length,
          redacted: true,
          events
        }
      }

      if (url.pathname === '/jarvis/v1/relay/queue' && method === 'GET') {
        const targetDevice = url.searchParams.get('target_device') || null
        const status = url.searchParams.get('status') || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          summary: relayBridge.summaryByDevice(),
          items: relayBridge.list({targetDevice, status})
        }
      }

      if (url.pathname === '/jarvis/v1/relay/queue' && method === 'POST') {
        const data = await body(req)
        const out = relayBridge.enqueue({
          taskId: data.task_id || null,
          sourceDevice: data.source_device || 'mac-primary',
          targetDevice: data.target_device,
          executorId: data.executor_id,
          capabilityId: data.capability_id,
          riskLevel: data.risk_level || 'L0',
          payload: data.payload || {},
          idempotencyKey: data.idempotency_key || null,
          ttlSeconds: data.ttl_seconds || null
        })
        return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, ...out}
      }

      if (url.pathname === '/jarvis/v1/relay/flush' && method === 'POST') {
        const data = await body(req)
        const targetDevice = String(data.target_device || '').trim()
        if (!targetDevice) sendError(res, 400, 'MISSING_TARGET_DEVICE', '缺少 target_device', {category: 'validation'})
        return relayBridge.flushForDevice(targetDevice, async item => {
          const adapter = executors.remoteAdapters?.[item.executor_id]
          if (adapter && adapter.online === false && data.force_offline_drain !== true) {
            return {ok: false, detail: `目标设备 ${targetDevice} 仍处于离线状态，保留队列待上线后补发`}
          }
          jarvisLedger.recordAudit({
            taskId: item.task_id || item.queue_id,
            initiator: {actor_id: 'owner', surface: 'mac', device_id: item.source_device || 'mac-primary'},
            routedTo: {executor_id: item.executor_id, executor_type: 'device', capability_id: item.capability_id, model_id: null},
            riskLevel: item.risk_level,
            actionScope: {summary: `离线队列补发 seq #${item.seq} (${item.capability_id})`, targets: [targetDevice]},
            confirmation: {required: false, decision: 'not_required'},
            outcome: {status: 'succeeded', error_code: null, reason_text: '设备重连后按序幂等补发完成'}
          })
          return {ok: true, detail: 'replayed_and_audited'}
        })
      }

      if (url.pathname === '/jarvis/v1/extension/sunset' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          status: 'deprecated_optional_compat',
          replacement_surfaces: ['mac_native_panel', 'android_share_and_quick_tile', 'web_jarvis_drawer'],
          sunset_note: '原有独立浏览器插件已标记弃用（不再作为主入口维护），全部网页上下文与任务流均已收敛至 Mac 原生浮窗、Android 系统分享与 Web Jarvis 看板。'
        }
      }

      if (url.pathname === '/jarvis/v1/executors' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          executors: executors.listManifests()
        }
      }

      if (url.pathname === '/jarvis/v1/directives' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          directives: service.getDirectivesCatalog()
        }
      }

      const taskMatch = url.pathname.match(/^\/jarvis\/v1\/tasks\/([^/]+)(?:\/(attachments|reroute|retry|confirm|rollback|cancel|orchestration-action|outputs))?$/)
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1])
        const action = taskMatch[2] || null

        if (!action && method === 'GET') {
          const task = jarvisLedger.getTask(taskId)
          if (!task) sendError(res, 404, 'TASK_NOT_FOUND', `任务不存在: ${taskId}`, {category: 'validation'})
          const memoryContext = memoryStore?.getTaskInjectionMeta?.(taskId) || null
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            task,
            ...(memoryContext ? {memory_context: memoryContext} : {})
          }
        }

        if (action === 'attachments' && method === 'POST') {
          const data = await body(req, 36 * 1024 * 1024)
          const buf = data.content_base64
            ? Buffer.from(String(data.content_base64), 'base64')
            : Buffer.from(String(data.content_text ?? ''), 'utf8')
          const saved = jarvisLedger.saveInputAttachment(taskId, {
            filename: data.filename || 'attachment.bin',
            kind: data.kind || 'file',
            mimeType: data.mime_type || 'application/octet-stream',
            contentBuffer: buf,
            sensitivity: data.sensitivity || null,
            exifStripped: data.exif_stripped !== false
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ok: true,
            attachment: saved.attachment,
            task: saved.task
          }
        }

        if (action === 'reroute' && method === 'POST') {
          const data = await body(req)
          const out = await service.rerouteTask(taskId, {
            targetExecutor: data.target_executor,
            actionParams: data.action_params || {},
            executeImmediately: data.execute_immediately !== false,
            asyncExecution: data.async_execution === true
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }

        if (action === 'retry' && method === 'POST') {
          const data = await body(req)
          const out = await service.retryTask(taskId, {
            actionId: data.action_id || 'retry_same',
            targetExecutor: data.target_executor || null,
            actionParams: data.action_params || {},
            asyncExecution: data.async_execution === true
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }

        if (action === 'confirm' && method === 'POST') {
          const data = await body(req)
          const out = await service.confirmTask(taskId, {
            decision: data.decision || 'approve',
            confirmedBy: data.confirmed_by || 'owner',
            confirmationDevice: data.confirmation_device || 'mac-primary'
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }

        if (action === 'rollback' && method === 'POST') {
          const out = service.rollbackTask(taskId)
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }

        if (action === 'cancel' && method === 'POST') {
          const data = await body(req)
          const task = service.cancelTask(taskId, {reason: data.reason || '用户主动取消'})
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task}
        }

        if (action === 'outputs' && method === 'GET') {
          const task = jarvisLedger.getTask(taskId)
          if (!task) sendError(res, 404, 'TASK_NOT_FOUND', `任务不存在: ${taskId}`, {category: 'validation'})
          const outputs = service.readTaskRawOutputs(taskId)
          return {contract_version: JARVIS_CONTRACT_VERSION, task_id: taskId, outputs}
        }

        if (action === 'orchestration-action' && method === 'POST') {
          const data = await body(req)
          const out = await service.handleOrchestrationAction(taskId, {
            action: data.action,
            targetExecutor: data.target_executor || null,
            actionParams: data.action_params || {}
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }
      }

      sendError(res, 404, 'JARVIS_ROUTE_NOT_FOUND', `未知 Jarvis 接口: ${method} ${url.pathname}`, {category: 'validation'})
    } catch (err) {
      if (err.jarvisPayload) throw err
      const status = Number(err?.status || 500)
      const code = err?.code || 'JARVIS_INTERNAL_ERROR'
      const category = err?.category || (status === 403 ? 'permission_denied' : (status === 400 || status === 404 || status === 409 || status === 410 || status === 422 || status === 429 ? 'validation' : 'unknown'))
      sendError(res, status, code, err?.message || 'Jarvis 请求失败', {category, details: err?.details || null})
    }
  }
}
