import {randomBytes} from 'node:crypto'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {scanMemoryForSecrets} from './memory.mjs'

export const DEFAULT_JARVIS_TELEMETRY_POLICY = Object.freeze({
  enabled: true,
  retentionDays: 30,
  maxRows: 5000,
  secretPolicy: 'reject', // 'reject' | 'mask'
  pruneIntervalWrites: 25
})

const VALID_SURFACES = new Set(['mac', 'web', 'android', 'api', 'cli', 'unknown'])
const VALID_ROUTE_CATEGORIES = new Set([
  'simple_qa',
  'content_generation',
  'coding',
  'complex_evaluation',
  'device_action',
  'long_running',
  'unknown'
])
const VALID_LANES = new Set(['fast', 'deep', 'unknown'])
const VALID_EXECUTOR_TYPES = new Set([
  'agent',
  'device',
  'cloud',
  'orchestration',
  'mcp_bridge',
  'react_brain',
  'in_process_tool',
  'unknown'
])
const VALID_RISK_LEVELS = new Set(['L0', 'L1', 'L2', 'L3', 'unknown'])
const VALID_ORCH_MODES = new Set(['none', 'local', 'target_agent', 'blind', 'review', 'parallel', 'unknown'])
const VALID_OUTCOMES = new Set(['succeeded', 'failed', 'cancelled', 'awaiting_confirmation', 'denied'])
const VALID_FAILURE_CATEGORIES = new Set([
  'quota',
  'permission_denied',
  'executor',
  'timeout',
  'auth',
  'validation',
  'network',
  'cancelled',
  'unknown'
])

const EXTRA_SENSITIVE_PATTERNS = Object.freeze([
  {id: 'tailscale_ip', re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/},
  {id: 'private_ipv4', re: /\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/},
  {id: 'feishu_id', re: /\b(?:oc|ou)_[a-z0-9]{8,}\b/i},
  {id: 'user_home_path', re: /\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//},
  {id: 'cn_id_card', re: /\b\d{17}[\dXx]\b/},
  {id: 'bank_card_number', re: /\b(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})\b/}
])

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9._:/@-]{1,96}$/
const SAFE_FAILURE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/

export const JARVIS_TELEMETRY_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_turn_telemetry (
  telemetry_id TEXT PRIMARY KEY,
  task_id TEXT,
  conversation_id TEXT,
  source_surface TEXT NOT NULL DEFAULT 'unknown',
  route_category TEXT NOT NULL DEFAULT 'unknown',
  sub_intent TEXT,
  lane TEXT NOT NULL DEFAULT 'unknown',
  executor_id TEXT NOT NULL DEFAULT 'unknown',
  executor_type TEXT NOT NULL DEFAULT 'unknown',
  model_id TEXT,
  capability_id TEXT,
  risk_level TEXT NOT NULL DEFAULT 'unknown',
  orchestration_mode TEXT NOT NULL DEFAULT 'none',
  manual_override INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  failure_category TEXT,
  failure_code TEXT,
  first_frame_ms INTEGER,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  memory_enabled INTEGER NOT NULL DEFAULT 0,
  memory_injected_count INTEGER NOT NULL DEFAULT 0,
  memory_injected_bytes INTEGER NOT NULL DEFAULT 0,
  memory_budget_bytes INTEGER NOT NULL DEFAULT 0,
  memory_candidate_count INTEGER NOT NULL DEFAULT 0,
  quota_pool_name TEXT,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  react_rounds INTEGER NOT NULL DEFAULT 1,
  estimated_cost_usd REAL,
  quota_pct_delta REAL,
  sanitized INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_telemetry_created ON jarvis_turn_telemetry(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_telemetry_route ON jarvis_turn_telemetry(route_category, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_telemetry_executor ON jarvis_turn_telemetry(executor_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_telemetry_lane ON jarvis_turn_telemetry(lane, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_telemetry_outcome ON jarvis_turn_telemetry(outcome, created_at_ms DESC);
`

function utcIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function nonNegIntOrNull(val) {
  if (val === undefined || val === null || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n)
}

function nonNegFloatOrNull(val) {
  if (val === undefined || val === null || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return null
  return Number(n.toFixed(6))
}

function finiteFloatOrNull(val) {
  if (val === undefined || val === null || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n)) return null
  return Number(n.toFixed(6))
}

function normalizeEnum(raw, validSet, fallback) {
  const s = String(raw ?? '').trim()
  return validSet.has(s) ? s : fallback
}

export function normalizeJarvisTelemetryPolicy(raw = {}) {
  const base = DEFAULT_JARVIS_TELEMETRY_POLICY
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  let enabled = src.enabled !== undefined ? Boolean(src.enabled) : base.enabled
  const envFlag = String(process.env.JARVIS_TELEMETRY_ENABLED ?? '').trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(envFlag)) enabled = false
  else if (['1', 'true', 'on', 'yes'].includes(envFlag)) enabled = true

  const retentionDays = clampInt(
    src.retentionDays ?? src.retention_days,
    1,
    365,
    base.retentionDays
  )
  const maxRows = clampInt(
    src.maxRows ?? src.max_rows,
    1,
    100000,
    base.maxRows
  )
  const rawSecretPolicy = String(src.secretPolicy ?? src.secret_policy ?? base.secretPolicy).trim().toLowerCase()
  const secretPolicy = rawSecretPolicy === 'mask' ? 'mask' : 'reject'
  const pruneIntervalWrites = clampInt(
    src.pruneIntervalWrites ?? src.prune_interval_writes,
    1,
    1000,
    base.pruneIntervalWrites
  )

  return {
    enabled,
    retentionDays,
    maxRows,
    secretPolicy,
    pruneIntervalWrites
  }
}

export function parseTelemetryWindowMs(rawWindow, defaultMs = 24 * 3600 * 1000) {
  if (rawWindow === undefined || rawWindow === null || rawWindow === '') return defaultMs
  if (typeof rawWindow === 'number') {
    if (!Number.isFinite(rawWindow) || rawWindow <= 0) return defaultMs
    return Math.min(365 * 86400 * 1000, Math.trunc(rawWindow))
  }
  const s = String(rawWindow).trim().toLowerCase()
  if (!s) return defaultMs
  if (s === 'all') return null
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/)
  if (m) {
    const qty = Number(m[1])
    const unit = m[2]
    const mult = unit === 'ms' ? 1
      : (unit === 's' ? 1000
        : (unit === 'm' ? 60 * 1000
          : (unit === 'h' ? 3600 * 1000 : 86400 * 1000)))
    const ms = Math.round(qty * mult)
    if (Number.isFinite(ms) && ms > 0) return Math.min(365 * 86400 * 1000, ms)
  }
  const asNum = Number(s)
  if (Number.isFinite(asNum) && asNum > 0) {
    return Math.min(365 * 86400 * 1000, Math.trunc(asNum))
  }
  return defaultMs
}

export function scanTelemetryTextForSecrets(text, cfg = {}) {
  const s = String(text ?? '')
  if (!s) return {hit: false, rules: []}
  const base = scanMemoryForSecrets(s, cfg)
  const rules = [...base.rules]
  for (const pat of EXTRA_SENSITIVE_PATTERNS) {
    if (pat.re.test(s)) rules.push(pat.id)
  }
  return {hit: rules.length > 0, rules: [...new Set(rules)]}
}

function sanitizeCodeField(raw, {
  fieldName,
  pattern = SAFE_IDENTIFIER_RE,
  uppercase = false,
  fallback = null,
  cfg = {},
  secretPolicy = 'reject',
  matchedRules,
  offendingFields,
  state
}) {
  if (raw === undefined || raw === null) return fallback
  const str = String(raw).trim()
  if (!str) return fallback

  const scan = scanTelemetryTextForSecrets(str, cfg)
  if (scan.hit) {
    for (const r of scan.rules) matchedRules.add(r)
    offendingFields.add(fieldName)
    if (secretPolicy === 'mask') {
      state.sanitized = true
      return uppercase ? 'REDACTED_SECRET' : '[REDACTED]'
    }
    state.rejected = true
    return null
  }

  if (/[\r\n]/.test(str) || !pattern.test(str)) {
    // Reject/mask free-text prose so dialog/error messages never leak into code columns
    state.sanitized = true
    return uppercase ? 'NON_STANDARD_CODE' : (fallback ?? '[REDACTED]')
  }

  return uppercase ? str.toUpperCase() : str
}

export function sanitizeTelemetryRecord(input = {}, {
  cfg = {},
  secretPolicy = 'reject',
  nowMs = Date.now()
} = {}) {
  const src = input && typeof input === 'object' ? input : {}
  const matchedRules = new Set()
  const offendingFields = new Set()
  const state = {sanitized: false, rejected: false}

  // Strictly allowlisted metadata fields ONLY.
  // Plaintext keys (prompt, original_prompt, reply, summary_markdown, memory_content, reason_text, etc.)
  // are structurally excluded and never read or stored.
  const cleanCode = (val, fieldName, opts = {}) => sanitizeCodeField(val, {
    fieldName,
    cfg,
    secretPolicy,
    matchedRules,
    offendingFields,
    state,
    ...opts
  })

  const taskId = cleanCode(src.task_id ?? src.taskId, 'task_id', {fallback: null})
  const conversationId = cleanCode(src.conversation_id ?? src.conversationId, 'conversation_id', {fallback: null})
  const subIntent = cleanCode(src.sub_intent ?? src.subIntent, 'sub_intent', {fallback: null})
  const executorId = cleanCode(src.executor_id ?? src.executorId, 'executor_id', {fallback: 'unknown'}) || 'unknown'
  const modelId = cleanCode(src.model_id ?? src.modelId, 'model_id', {fallback: null})
  const capabilityId = cleanCode(src.capability_id ?? src.capabilityId, 'capability_id', {fallback: null})
  const failureCode = cleanCode(src.failure_code ?? src.failureCode, 'failure_code', {
    pattern: SAFE_FAILURE_CODE_RE,
    uppercase: true,
    fallback: null
  })
  const quotaPoolName = cleanCode(src.quota_pool_name ?? src.quotaPoolName, 'quota_pool_name', {fallback: null})

  if (state.rejected) {
    return {
      ok: false,
      rejected: true,
      reason: 'secret_detected',
      matched_rules: [...matchedRules],
      offending_fields: [...offendingFields]
    }
  }

  const rawInputTokens = nonNegIntOrNull(src.input_tokens ?? src.inputTokens)
  const rawCachedInputTokens = nonNegIntOrNull(src.cached_input_tokens ?? src.cachedInputTokens)
  const rawOutputTokens = nonNegIntOrNull(src.output_tokens ?? src.outputTokens)
  const rawToolCallsCount = nonNegIntOrNull(src.tool_calls_count ?? src.toolCallsCount) ?? 0
  const rawReactRounds = nonNegIntOrNull(src.react_rounds ?? src.reactRounds) ?? 1
  const rawTotalTokens = nonNegIntOrNull(src.total_tokens ?? src.totalTokens)
  const totalTokens = rawTotalTokens !== null
    ? rawTotalTokens
    : ((rawInputTokens !== null || rawOutputTokens !== null)
      ? (rawInputTokens || 0) + (rawOutputTokens || 0)
      : null)

  const record = {
    telemetry_id: `tel-${randomBytes(8).toString('hex')}`,
    task_id: taskId,
    conversation_id: conversationId,
    source_surface: normalizeEnum(src.source_surface ?? src.sourceSurface, VALID_SURFACES, 'unknown'),
    route_category: normalizeEnum(src.route_category ?? src.routeCategory, VALID_ROUTE_CATEGORIES, 'unknown'),
    sub_intent: subIntent,
    lane: normalizeEnum(src.lane ?? src.execution_lane ?? src.executionLane, VALID_LANES, 'unknown'),
    executor_id: executorId,
    executor_type: normalizeEnum(src.executor_type ?? src.executorType, VALID_EXECUTOR_TYPES, 'unknown'),
    model_id: modelId,
    capability_id: capabilityId,
    risk_level: normalizeEnum(src.risk_level ?? src.riskLevel, VALID_RISK_LEVELS, 'unknown'),
    orchestration_mode: normalizeEnum(src.orchestration_mode ?? src.orchestrationMode, VALID_ORCH_MODES, 'none'),
    manual_override: (src.manual_override ?? src.manualOverride) ? 1 : 0,
    outcome: normalizeEnum(src.outcome, VALID_OUTCOMES, 'failed'),
    failure_category: (src.failure_category ?? src.failureCategory)
      ? normalizeEnum(src.failure_category ?? src.failureCategory, VALID_FAILURE_CATEGORIES, 'unknown')
      : null,
    failure_code: failureCode,
    first_frame_ms: nonNegIntOrNull(src.first_frame_ms ?? src.firstFrameMs),
    total_duration_ms: nonNegIntOrNull(src.total_duration_ms ?? src.totalDurationMs) ?? 0,
    memory_enabled: (src.memory_enabled ?? src.memoryEnabled) ? 1 : 0,
    memory_injected_count: nonNegIntOrNull(src.memory_injected_count ?? src.memoryInjectedCount) ?? 0,
    memory_injected_bytes: nonNegIntOrNull(src.memory_injected_bytes ?? src.memoryInjectedBytes) ?? 0,
    memory_budget_bytes: nonNegIntOrNull(src.memory_budget_bytes ?? src.memoryBudgetBytes) ?? 0,
    memory_candidate_count: nonNegIntOrNull(src.memory_candidate_count ?? src.memoryCandidateCount) ?? 0,
    quota_pool_name: quotaPoolName,
    input_tokens: rawInputTokens,
    cached_input_tokens: rawCachedInputTokens,
    output_tokens: rawOutputTokens,
    total_tokens: totalTokens,
    tool_calls_count: rawToolCallsCount,
    react_rounds: Math.max(0, rawReactRounds),
    estimated_cost_usd: nonNegFloatOrNull(src.estimated_cost_usd ?? src.estimatedCostUsd),
    quota_pct_delta: finiteFloatOrNull(src.quota_pct_delta ?? src.quotaPctDelta),
    sanitized: state.sanitized ? 1 : 0,
    created_at: utcIso(nowMs),
    created_at_ms: Math.trunc(nowMs)
  }

  // Final defense-in-depth scan over serialized payload before persistence
  const finalScan = scanTelemetryTextForSecrets(JSON.stringify(record), cfg)
  if (finalScan.hit) {
    return {
      ok: false,
      rejected: true,
      reason: 'post_sanitize_secret_detected',
      matched_rules: finalScan.rules,
      offending_fields: ['serialized_record']
    }
  }

  return {ok: true, rejected: false, record}
}

/**
 * Deterministic nearest-rank percentiles over non-negative numeric samples.
 */
export function computeLatencyPercentiles(values = []) {
  const sorted = []
  for (const v of values) {
    const n = Number(v)
    if (Number.isFinite(n) && n >= 0) sorted.push(n)
  }
  if (sorted.length === 0) {
    return {count: 0, min: null, avg: null, p50: null, p90: null, p95: null, p99: null, max: null}
  }
  sorted.sort((a, b) => a - b)
  const n = sorted.length
  const rank = p => sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))]
  let sum = 0
  for (const v of sorted) sum += v
  return {
    count: n,
    min: sorted[0],
    avg: Number((sum / n).toFixed(2)),
    p50: rank(0.50),
    p90: rank(0.90),
    p95: rank(0.95),
    p99: rank(0.99),
    max: sorted[n - 1]
  }
}

function summarizeRows(rows) {
  const total = rows.length
  let succeeded = 0
  let failed = 0
  let cancelled = 0
  let awaiting = 0
  let denied = 0
  const durations = []
  const firstFrames = []
  let turnsWithInjection = 0
  let totalInjectedItems = 0
  let totalInjectedBytes = 0
  let turnsWithUsage = 0
  let totalInputTokens = 0
  let totalCachedInputTokens = 0
  let cacheMeasuredInputTokens = 0
  let totalOutputTokens = 0
  let totalTokens = 0
  let totalToolCallsCount = 0
  let totalReactRounds = 0
  let totalCostUsd = 0

  for (const r of rows) {
    if (r.outcome === 'succeeded') succeeded += 1
    else if (r.outcome === 'failed') failed += 1
    else if (r.outcome === 'cancelled') cancelled += 1
    else if (r.outcome === 'awaiting_confirmation') awaiting += 1
    else if (r.outcome === 'denied') denied += 1

    if (r.total_duration_ms !== null && r.total_duration_ms !== undefined) {
      durations.push(Number(r.total_duration_ms))
    }
    if (r.first_frame_ms !== null && r.first_frame_ms !== undefined) {
      firstFrames.push(Number(r.first_frame_ms))
    }
    const injCount = Number(r.memory_injected_count || 0)
    const injBytes = Number(r.memory_injected_bytes || 0)
    if (injCount > 0) turnsWithInjection += 1
    totalInjectedItems += injCount
    totalInjectedBytes += injBytes

    const inTok = r.input_tokens !== null && r.input_tokens !== undefined ? Number(r.input_tokens) : null
    const cachedTok = r.cached_input_tokens !== null && r.cached_input_tokens !== undefined ? Number(r.cached_input_tokens) : null
    const outTok = r.output_tokens !== null && r.output_tokens !== undefined ? Number(r.output_tokens) : null
    const totTok = r.total_tokens !== null && r.total_tokens !== undefined ? Number(r.total_tokens) : null
    const cost = r.estimated_cost_usd !== null && r.estimated_cost_usd !== undefined ? Number(r.estimated_cost_usd) : null
    if ((totTok !== null && totTok > 0) || (cost !== null && cost > 0) || inTok !== null || outTok !== null) {
      turnsWithUsage += 1
    }
    if (inTok !== null) totalInputTokens += inTok
    if (cachedTok !== null) {
      totalCachedInputTokens += cachedTok
      if (inTok !== null && inTok > 0) cacheMeasuredInputTokens += inTok
    }
    if (outTok !== null) totalOutputTokens += outTok
    if (totTok !== null) totalTokens += totTok
    if (cost !== null) totalCostUsd += cost
    totalToolCallsCount += Number(r.tool_calls_count || 0)
    totalReactRounds += Number(r.react_rounds || 0)
  }

  const completedDenom = succeeded + failed + denied
  const cacheDenominator = cacheMeasuredInputTokens > 0 ? cacheMeasuredInputTokens : totalInputTokens
  const promptCacheHitRate = cacheDenominator > 0
    ? Number(Math.min(1, totalCachedInputTokens / cacheDenominator).toFixed(4))
    : null

  return {
    total_turns: total,
    succeeded_turns: succeeded,
    failed_turns: failed,
    cancelled_turns: cancelled,
    awaiting_confirmation_turns: awaiting,
    denied_turns: denied,
    success_rate: total > 0 ? Number((succeeded / total).toFixed(4)) : null,
    completion_success_rate: completedDenom > 0 ? Number((succeeded / completedDenom).toFixed(4)) : null,
    prompt_cache_hit_rate: promptCacheHitRate,
    cached_input_tokens: totalCachedInputTokens,
    tool_calls_count: totalToolCallsCount,
    react_rounds: totalReactRounds,
    latency_ms: computeLatencyPercentiles(durations),
    first_frame_ms: computeLatencyPercentiles(firstFrames),
    memory: {
      turns_with_injection: turnsWithInjection,
      injection_rate: total > 0 ? Number((turnsWithInjection / total).toFixed(4)) : null,
      total_injected_items: totalInjectedItems,
      total_injected_bytes: totalInjectedBytes,
      avg_injected_items: total > 0 ? Number((totalInjectedItems / total).toFixed(2)) : 0,
      avg_injected_bytes: total > 0 ? Number((totalInjectedBytes / total).toFixed(2)) : 0
    },
    quota: {
      turns_with_usage: turnsWithUsage,
      total_input_tokens: totalInputTokens,
      total_cached_input_tokens: totalCachedInputTokens,
      prompt_cache_hit_rate: promptCacheHitRate,
      total_output_tokens: totalOutputTokens,
      total_tokens: totalTokens,
      total_estimated_cost_usd: Number(totalCostUsd.toFixed(6))
    }
  }
}

export class JarvisTelemetryStore {
  constructor(db, {cfg = {}, getPolicy = null, nowFn = () => Date.now()} = {}) {
    this.db = db
    this.cfg = cfg || {}
    this._getPolicyFn = typeof getPolicy === 'function' ? getPolicy : null
    this.nowFn = nowFn
    this._writesSincePrune = 0
    this._health = {
      rejected_secret_writes: 0,
      record_errors: 0,
      pruned_rows_total: 0
    }
    this._ready = false
    this._stmts = null
    this._initSchema()
  }

  _initSchema() {
    if (!this.db || typeof this.db.exec !== 'function') return
    try {
      this.db.exec(JARVIS_TELEMETRY_DDL)
      // Safe idempotent migration for pre-existing jarvis_turn_telemetry tables (JBUG-31)
      const cols = new Set(
        this.db.prepare('PRAGMA table_info(jarvis_turn_telemetry)').all().map(c => c.name)
      )
      if (!cols.has('cached_input_tokens')) {
        this.db.exec('ALTER TABLE jarvis_turn_telemetry ADD COLUMN cached_input_tokens INTEGER')
      }
      if (!cols.has('tool_calls_count')) {
        this.db.exec('ALTER TABLE jarvis_turn_telemetry ADD COLUMN tool_calls_count INTEGER NOT NULL DEFAULT 0')
      }
      if (!cols.has('react_rounds')) {
        this.db.exec('ALTER TABLE jarvis_turn_telemetry ADD COLUMN react_rounds INTEGER NOT NULL DEFAULT 1')
      }
      this._stmts = {
        insert: this.db.prepare(`
          INSERT INTO jarvis_turn_telemetry (
            telemetry_id, task_id, conversation_id, source_surface,
            route_category, sub_intent, lane, executor_id, executor_type,
            model_id, capability_id, risk_level, orchestration_mode, manual_override,
            outcome, failure_category, failure_code,
            first_frame_ms, total_duration_ms,
            memory_enabled, memory_injected_count, memory_injected_bytes, memory_budget_bytes, memory_candidate_count,
            quota_pool_name, input_tokens, cached_input_tokens, output_tokens, total_tokens,
            tool_calls_count, react_rounds, estimated_cost_usd, quota_pct_delta,
            sanitized, created_at, created_at_ms
          ) VALUES (
            ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?
          )
        `),
        pruneExpired: this.db.prepare(`DELETE FROM jarvis_turn_telemetry WHERE created_at_ms < ?`),
        countAll: this.db.prepare(`SELECT COUNT(*) AS n FROM jarvis_turn_telemetry`),
        pruneOverflow: this.db.prepare(`
          DELETE FROM jarvis_turn_telemetry
          WHERE telemetry_id NOT IN (
            SELECT telemetry_id FROM jarvis_turn_telemetry
            ORDER BY created_at_ms DESC, rowid DESC
            LIMIT ?
          )
        `),
        bounds: this.db.prepare(`
          SELECT COUNT(*) AS n, MIN(created_at) AS earliest_at, MAX(created_at) AS latest_at
          FROM jarvis_turn_telemetry
        `)
      }
      this._ready = true
    } catch {
      this._ready = false
      this._health.record_errors += 1
    }
  }

  _runIsolatedWrite(fn) {
    if (typeof this.db?._recordHeartbeatOnlyWrite === 'function') {
      return this.db._recordHeartbeatOnlyWrite(fn)
    }
    return fn()
  }

  getPolicy() {
    try {
      const raw = this._getPolicyFn ? this._getPolicyFn() : (this.cfg?.jarvisTelemetry || {})
      return normalizeJarvisTelemetryPolicy(raw)
    } catch {
      return normalizeJarvisTelemetryPolicy(this.cfg?.jarvisTelemetry || {})
    }
  }

  /**
   * Zero-side-effect turn telemetry recorder:
   * - Returns skipped when disabled (0 SQLite writes)
   * - Runs pre-write sanitization & secret self-check (rejects or masks per policy)
   * - Never throws on DB/IO error so turn execution is strictly unaffected
   */
  recordTurn(input, {nowMs = this.nowFn()} = {}) {
    try {
      const policy = this.getPolicy()
      if (!policy.enabled) {
        return {recorded: false, skipped: true, reason: 'disabled'}
      }
      if (!this._ready || !this._stmts) {
        this._health.record_errors += 1
        return {recorded: false, error: 'telemetry_store_unavailable'}
      }

      const sanitized = sanitizeTelemetryRecord(input, {
        cfg: this.cfg,
        secretPolicy: policy.secretPolicy,
        nowMs
      })
      if (!sanitized.ok) {
        this._health.rejected_secret_writes += 1
        return {
          recorded: false,
          rejected: true,
          reason: sanitized.reason,
          matched_rules: sanitized.matched_rules,
          offending_fields: sanitized.offending_fields
        }
      }

      const r = sanitized.record
      this._runIsolatedWrite(() => this._stmts.insert.run(
        r.telemetry_id, r.task_id, r.conversation_id, r.source_surface,
        r.route_category, r.sub_intent, r.lane, r.executor_id, r.executor_type,
        r.model_id, r.capability_id, r.risk_level, r.orchestration_mode, r.manual_override,
        r.outcome, r.failure_category, r.failure_code,
        r.first_frame_ms, r.total_duration_ms,
        r.memory_enabled, r.memory_injected_count, r.memory_injected_bytes, r.memory_budget_bytes, r.memory_candidate_count,
        r.quota_pool_name, r.input_tokens, r.cached_input_tokens, r.output_tokens, r.total_tokens,
        r.tool_calls_count, r.react_rounds, r.estimated_cost_usd, r.quota_pct_delta,
        r.sanitized, r.created_at, r.created_at_ms
      ))

      this._writesSincePrune += 1
      if (this._writesSincePrune >= policy.pruneIntervalWrites || policy.maxRows <= 100) {
        this._writesSincePrune = 0
        this.prune({nowMs, retentionDays: policy.retentionDays, maxRows: policy.maxRows})
      }

      return {
        recorded: true,
        telemetry_id: r.telemetry_id,
        sanitized: Boolean(r.sanitized)
      }
    } catch {
      this._health.record_errors += 1
      return {recorded: false, error: 'record_failed'}
    }
  }

  prune({nowMs = this.nowFn(), retentionDays = null, maxRows = null} = {}) {
    try {
      if (!this._ready || !this._stmts) {
        return {ok: false, pruned_expired: 0, pruned_overflow: 0, total_pruned: 0, remaining_rows: 0}
      }
      const policy = this.getPolicy()
      const effDays = clampInt(retentionDays ?? policy.retentionDays, 1, 365, policy.retentionDays)
      const effMax = clampInt(maxRows ?? policy.maxRows, 1, 100000, policy.maxRows)
      const cutoffMs = Math.trunc(nowMs - effDays * 86400 * 1000)

      const expiredRes = this._runIsolatedWrite(() => this._stmts.pruneExpired.run(cutoffMs))
      const prunedExpired = Number(expiredRes?.changes || 0)

      const countRow = this._stmts.countAll.get()
      const afterExpired = Number(countRow?.n || 0)
      let prunedOverflow = 0
      if (afterExpired > effMax) {
        const overflowRes = this._runIsolatedWrite(() => this._stmts.pruneOverflow.run(effMax))
        prunedOverflow = Number(overflowRes?.changes || 0)
      }

      const totalPruned = prunedExpired + prunedOverflow
      this._health.pruned_rows_total += totalPruned
      const remaining = Number(this._stmts.countAll.get()?.n || 0)

      return {
        ok: true,
        pruned_expired: prunedExpired,
        pruned_overflow: prunedOverflow,
        total_pruned: totalPruned,
        remaining_rows: remaining,
        retention_days: effDays,
        max_rows: effMax
      }
    } catch {
      this._health.record_errors += 1
      return {ok: false, pruned_expired: 0, pruned_overflow: 0, total_pruned: 0, remaining_rows: 0}
    }
  }

  _buildQueryWhere({
    windowMs = null,
    sinceMs = null,
    untilMs = null,
    routeCategory = null,
    lane = null,
    executorId = null,
    outcome = null,
    nowMs = this.nowFn()
  } = {}) {
    const clauses = []
    const params = []
    const effUntil = untilMs !== null && untilMs !== undefined && Number.isFinite(Number(untilMs))
      ? Math.trunc(Number(untilMs))
      : Math.trunc(nowMs)
    let effSince = null
    if (sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs))) {
      effSince = Math.trunc(Number(sinceMs))
    } else if (windowMs !== null && windowMs !== undefined && Number.isFinite(Number(windowMs)) && Number(windowMs) > 0) {
      effSince = Math.trunc(effUntil - Number(windowMs))
    }

    if (effSince !== null) {
      clauses.push('created_at_ms >= ?')
      params.push(effSince)
    }
    if (untilMs !== null && untilMs !== undefined && Number.isFinite(Number(untilMs))) {
      clauses.push('created_at_ms <= ?')
      params.push(effUntil)
    }
    if (routeCategory) {
      clauses.push('route_category = ?')
      params.push(String(routeCategory).trim())
    }
    if (lane) {
      clauses.push('lane = ?')
      params.push(String(lane).trim())
    }
    if (executorId) {
      clauses.push('executor_id = ?')
      params.push(String(executorId).trim())
    }
    if (outcome) {
      clauses.push('outcome = ?')
      params.push(String(outcome).trim())
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
      params,
      effSince,
      effUntil
    }
  }

  listTurns({
    windowMs = null,
    sinceMs = null,
    untilMs = null,
    routeCategory = null,
    lane = null,
    executorId = null,
    outcome = null,
    limit = 100,
    nowMs = this.nowFn()
  } = {}) {
    if (!this._ready) return []
    const safeLimit = clampInt(limit, 1, 500, 100)
    const {whereSql, params} = this._buildQueryWhere({
      windowMs, sinceMs, untilMs, routeCategory, lane, executorId, outcome, nowMs
    })
    const rows = this.db.prepare(`
      SELECT * FROM jarvis_turn_telemetry
      ${whereSql}
      ORDER BY created_at_ms DESC, rowid DESC
      LIMIT ?
    `).all(...params, safeLimit)

    return rows.map(r => ({
      telemetry_id: r.telemetry_id,
      task_id: r.task_id,
      conversation_id: r.conversation_id,
      source_surface: r.source_surface,
      route_category: r.route_category,
      sub_intent: r.sub_intent,
      lane: r.lane,
      executor_id: r.executor_id,
      executor_type: r.executor_type,
      model_id: r.model_id,
      capability_id: r.capability_id,
      risk_level: r.risk_level,
      orchestration_mode: r.orchestration_mode,
      manual_override: Boolean(r.manual_override),
      outcome: r.outcome,
      failure_category: r.failure_category,
      failure_code: r.failure_code,
      first_frame_ms: r.first_frame_ms === null ? null : Number(r.first_frame_ms),
      total_duration_ms: Number(r.total_duration_ms || 0),
      cached_input_tokens: r.cached_input_tokens === null || r.cached_input_tokens === undefined ? null : Number(r.cached_input_tokens),
      prompt_cache_hit_rate: (r.cached_input_tokens !== null && r.cached_input_tokens !== undefined && r.input_tokens > 0)
        ? Number(Math.min(1, Number(r.cached_input_tokens) / Number(r.input_tokens)).toFixed(4))
        : null,
      tool_calls_count: Number(r.tool_calls_count || 0),
      react_rounds: Number(r.react_rounds || 1),
      memory: {
        enabled: Boolean(r.memory_enabled),
        injected_count: Number(r.memory_injected_count || 0),
        injected_bytes: Number(r.memory_injected_bytes || 0),
        budget_bytes: Number(r.memory_budget_bytes || 0),
        candidate_count: Number(r.memory_candidate_count || 0)
      },
      quota: {
        pool_name: r.quota_pool_name,
        input_tokens: r.input_tokens === null ? null : Number(r.input_tokens),
        cached_input_tokens: r.cached_input_tokens === null || r.cached_input_tokens === undefined ? null : Number(r.cached_input_tokens),
        output_tokens: r.output_tokens === null ? null : Number(r.output_tokens),
        total_tokens: r.total_tokens === null ? null : Number(r.total_tokens),
        estimated_cost_usd: r.estimated_cost_usd === null ? null : Number(r.estimated_cost_usd),
        quota_pct_delta: r.quota_pct_delta === null ? null : Number(r.quota_pct_delta)
      },
      sanitized: Boolean(r.sanitized),
      created_at: r.created_at
    }))
  }

  aggregate({
    windowMs = 24 * 3600 * 1000,
    sinceMs = null,
    untilMs = null,
    routeCategory = null,
    lane = null,
    executorId = null,
    nowMs = this.nowFn()
  } = {}) {
    const policy = this.getPolicy()
    const {whereSql, params, effSince, effUntil} = this._buildQueryWhere({
      windowMs, sinceMs, untilMs, routeCategory, lane, executorId, nowMs
    })

    const aggregateCap = Math.max(policy.maxRows, 10000)
    const rows = this._ready
      ? this.db.prepare(`
          SELECT
            route_category, executor_id, lane, outcome,
            failure_code, failure_category,
            first_frame_ms, total_duration_ms,
            memory_injected_count, memory_injected_bytes,
            input_tokens, cached_input_tokens, output_tokens, total_tokens,
            tool_calls_count, react_rounds, estimated_cost_usd
          FROM jarvis_turn_telemetry
          ${whereSql}
          ORDER BY created_at_ms DESC, rowid DESC
          LIMIT ?
        `).all(...params, aggregateCap)
      : []

    const byRouteMap = new Map()
    const byExecutorMap = new Map()
    const byLaneMap = new Map()
    const failureCodeMap = new Map()

    for (const r of rows) {
      const rKey = r.route_category || 'unknown'
      if (!byRouteMap.has(rKey)) byRouteMap.set(rKey, [])
      byRouteMap.get(rKey).push(r)

      const eKey = r.executor_id || 'unknown'
      if (!byExecutorMap.has(eKey)) byExecutorMap.set(eKey, [])
      byExecutorMap.get(eKey).push(r)

      const lKey = r.lane || 'unknown'
      if (!byLaneMap.has(lKey)) byLaneMap.set(lKey, [])
      byLaneMap.get(lKey).push(r)

      if (r.failure_code) {
        const fKey = `${r.failure_code}|${r.failure_category || 'unknown'}`
        const cur = failureCodeMap.get(fKey) || {
          failure_code: r.failure_code,
          failure_category: r.failure_category || 'unknown',
          count: 0
        }
        cur.count += 1
        failureCodeMap.set(fKey, cur)
      }
    }

    const byRoute = [...byRouteMap.entries()]
      .map(([key, list]) => ({route_category: key, ...summarizeRows(list)}))
      .sort((a, b) => b.total_turns - a.total_turns || a.route_category.localeCompare(b.route_category))

    const byExecutor = [...byExecutorMap.entries()]
      .map(([key, list]) => ({executor_id: key, ...summarizeRows(list)}))
      .sort((a, b) => b.total_turns - a.total_turns || a.executor_id.localeCompare(b.executor_id))

    const byLane = [...byLaneMap.entries()]
      .map(([key, list]) => ({lane: key, ...summarizeRows(list)}))
      .sort((a, b) => b.total_turns - a.total_turns || a.lane.localeCompare(b.lane))

    const failureCodes = [...failureCodeMap.values()]
      .sort((a, b) => b.count - a.count || a.failure_code.localeCompare(b.failure_code))
      .slice(0, 25)

    const storedRows = this._ready ? Number(this._stmts.countAll.get()?.n || 0) : 0

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      local_only: true,
      no_plaintext: true,
      enabled: policy.enabled,
      window: {
        since: effSince !== null ? utcIso(effSince) : null,
        until: utcIso(effUntil),
        window_ms: effSince !== null ? Math.max(0, effUntil - effSince) : null
      },
      filters: {
        route_category: routeCategory || null,
        lane: lane || null,
        executor_id: executorId || null
      },
      policy: {
        enabled: policy.enabled,
        retention_days: policy.retentionDays,
        max_rows: policy.maxRows,
        secret_policy: policy.secretPolicy
      },
      summary: summarizeRows(rows),
      by_route: byRoute,
      by_executor: byExecutor,
      by_lane: byLane,
      failure_codes: failureCodes,
      health: {
        stored_rows: storedRows,
        rejected_secret_writes: this._health.rejected_secret_writes,
        record_errors: this._health.record_errors,
        pruned_rows_total: this._health.pruned_rows_total
      }
    }
  }

  getStats() {
    const policy = this.getPolicy()
    let bounds = {n: 0, earliest_at: null, latest_at: null}
    if (this._ready && this._stmts) {
      try {
        bounds = this._stmts.bounds.get() || bounds
      } catch {}
    }
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      local_only: true,
      no_plaintext: true,
      ready: this._ready,
      stored_rows: Number(bounds.n || 0),
      earliest_at: bounds.earliest_at || null,
      latest_at: bounds.latest_at || null,
      policy: {
        enabled: policy.enabled,
        retention_days: policy.retentionDays,
        max_rows: policy.maxRows,
        secret_policy: policy.secretPolicy,
        prune_interval_writes: policy.pruneIntervalWrites
      },
      health: {
        rejected_secret_writes: this._health.rejected_secret_writes,
        record_errors: this._health.record_errors,
        pruned_rows_total: this._health.pruned_rows_total
      }
    }
  }
}
