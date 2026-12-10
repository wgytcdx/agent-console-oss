import {randomUUID} from 'node:crypto'
import {formatStalledDuration} from './task-watchdog.mjs'

export const SEVERITY_RANK = Object.freeze({
  none: 0,
  info: 1,
  warning: 2,
  critical: 3
})

export const DEFAULT_STALL_TIER_MULTIPLIERS = Object.freeze([1, 2, 4, 8])

export const DEFAULT_BACKLOG_AGING_THRESHOLDS = Object.freeze({
  warnSeconds: 24 * 3600,
  escalateSeconds: 72 * 3600,
  criticalSeconds: 7 * 24 * 3600,
  oldestLimit: 5
})

export const DEFAULT_ANOMALY_DIGEST_POLICY = Object.freeze({
  stallTierMultipliers: [...DEFAULT_STALL_TIER_MULTIPLIERS],
  backlogAging: {...DEFAULT_BACKLOG_AGING_THRESHOLDS},
  maxRunHistory: 50
})

const BACKLOG_STATUSES = Object.freeze(['待验收', '已打回'])
const MAX_SECONDS = 365 * 24 * 3600

function resolveDb(dbOrLedger) {
  const db = dbOrLedger?.db || dbOrLedger
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('AnomalyDigest 需要有效的 SQLite 数据库或 Ledger 实例')
  }
  return db
}

function withHeartbeatWrite(dbOrLedger, fn) {
  const db = resolveDb(dbOrLedger)
  if (typeof dbOrLedger?.recordHeartbeatOnlyWrite === 'function') {
    return dbOrLedger.recordHeartbeatOnlyWrite(fn)
  }
  if (typeof db._recordHeartbeatOnlyWrite === 'function') {
    return db._recordHeartbeatOnlyWrite(fn)
  }
  return fn()
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function toIso(ms) {
  return new Date(ms).toISOString()
}

function normalizeSeverity(raw, fallback = 'info') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return Object.hasOwn(SEVERITY_RANK, s) && s !== 'none' ? s : fallback
}

function severityRank(sev) {
  return SEVERITY_RANK[sev] ?? 0
}

function clampSeconds(val, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(MAX_SECONDS, Math.round(n)))
}

function clampLimit(val, fallback = 5, max = 50) {
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(max, Math.floor(n)))
}

export function resolveBacklogAgingThresholds(input = null) {
  const src = input && typeof input === 'object' ? input : {}
  const warnSeconds = clampSeconds(src.warnSeconds, DEFAULT_BACKLOG_AGING_THRESHOLDS.warnSeconds)
  const rawEscalate = clampSeconds(src.escalateSeconds, DEFAULT_BACKLOG_AGING_THRESHOLDS.escalateSeconds)
  const escalateSeconds = Math.max(warnSeconds + 1, rawEscalate)
  const rawCritical = clampSeconds(src.criticalSeconds, DEFAULT_BACKLOG_AGING_THRESHOLDS.criticalSeconds)
  const criticalSeconds = Math.max(escalateSeconds + 1, rawCritical)
  const oldestLimit = clampLimit(src.oldestLimit, DEFAULT_BACKLOG_AGING_THRESHOLDS.oldestLimit, 50)
  return {warnSeconds, escalateSeconds, criticalSeconds, oldestLimit}
}

export function resolveStallTierMultipliers(input = null) {
  if (!Array.isArray(input) || input.length === 0) return [...DEFAULT_STALL_TIER_MULTIPLIERS]
  const nums = [...new Set(
    input
      .map(Number)
      .filter(n => Number.isFinite(n) && n >= 1 && n <= 1000)
  )].sort((a, b) => a - b)
  if (!nums.length) return [...DEFAULT_STALL_TIER_MULTIPLIERS]
  if (nums[0] !== 1) nums.unshift(1)
  return nums
}

export function resolveAnomalyDigestPolicy(policySection = null) {
  const src = policySection && typeof policySection === 'object' ? policySection : {}
  return {
    stallTierMultipliers: resolveStallTierMultipliers(src.stallTierMultipliers),
    backlogAging: resolveBacklogAgingThresholds(src.backlogAging),
    maxRunHistory: clampLimit(src.maxRunHistory, DEFAULT_ANOMALY_DIGEST_POLICY.maxRunHistory, 500)
  }
}

/**
 * 计算停滞任务的阈值档位（1× / 2× / 4× / 8× 阈值）。
 * 只有跨档（tier 升高）或严重度升高时才触发恶化再报。
 */
export function computeStallTier(stalledSeconds, thresholdSeconds, multipliers = DEFAULT_STALL_TIER_MULTIPLIERS) {
  const tiers = resolveStallTierMultipliers(multipliers)
  const stalled = Math.max(0, Number(stalledSeconds) || 0)
  const threshold = Math.max(1, Number(thresholdSeconds) || 1)
  const ratio = stalled / threshold
  let tierIndex = 0
  for (let i = 0; i < tiers.length; i++) {
    if (ratio >= tiers[i]) tierIndex = i
  }
  const tier = tierIndex + 1
  const multiplier = tiers[tierIndex]
  let prefix = '刚超阈值'
  if (tier >= 4) prefix = '严重滞留'
  else if (tier === 3) prefix = '重度滞留'
  else if (tier === 2) prefix = '持续滞留'
  return {
    tier,
    multiplier,
    ratio: Math.round(ratio * 100) / 100,
    tier_label: `${prefix} (≥${multiplier}×阈值)`
  }
}

function buildBucketDefinitions(thresholds) {
  const {warnSeconds, escalateSeconds, criticalSeconds} = thresholds
  const isDefault =
    warnSeconds === DEFAULT_BACKLOG_AGING_THRESHOLDS.warnSeconds &&
    escalateSeconds === DEFAULT_BACKLOG_AGING_THRESHOLDS.escalateSeconds &&
    criticalSeconds === DEFAULT_BACKLOG_AGING_THRESHOLDS.criticalSeconds
  return [
    {
      id: 'lt_24h',
      label: isDefault ? '24小时内' : `< ${formatStalledDuration(warnSeconds)}`,
      min_seconds: 0,
      max_seconds: warnSeconds,
      anomalous: false,
      severity: 'none',
      tier: 0
    },
    {
      id: '24h_to_72h',
      label: isDefault ? '1–3天' : `${formatStalledDuration(warnSeconds)}–${formatStalledDuration(escalateSeconds)}`,
      min_seconds: warnSeconds,
      max_seconds: escalateSeconds,
      anomalous: true,
      severity: 'warning',
      tier: 1
    },
    {
      id: '72h_to_7d',
      label: isDefault ? '3–7天' : `${formatStalledDuration(escalateSeconds)}–${formatStalledDuration(criticalSeconds)}`,
      min_seconds: escalateSeconds,
      max_seconds: criticalSeconds,
      anomalous: true,
      severity: 'warning',
      tier: 2
    },
    {
      id: 'gte_7d',
      label: isDefault ? '7天以上' : `≥ ${formatStalledDuration(criticalSeconds)}`,
      min_seconds: criticalSeconds,
      max_seconds: null,
      anomalous: true,
      severity: 'critical',
      tier: 3
    }
  ]
}

function classifyAgeBucket(ageSeconds, defs) {
  for (let i = defs.length - 1; i >= 0; i--) {
    if (ageSeconds >= defs[i].min_seconds) return defs[i]
  }
  return defs[0]
}

function backlogActionForStatus(status) {
  if (status === '待验收') {
    return '优先核验最老的「待验收」任务产出与检查项，及时调用 POST /tasks/:id/review 通过或打回（不自动改状态）'
  }
  return '排查最老的「已打回」积压任务：仍需推进则确认分派后调用 /dispatch，已废弃则人工备注归档（不自动删除）'
}

/**
 * 统计「待验收 / 已打回」积压老化：按年龄分桶并给出最老若干条（纯只读）。
 */
export function buildBacklogAgingReport(tasks = [], {nowMs = Date.now(), thresholds = null, redactTitle = null} = {}) {
  const resolved = resolveBacklogAgingThresholds(thresholds)
  const defs = buildBucketDefinitions(resolved)
  const cleanTitle = title => (typeof redactTitle === 'function' ? redactTitle(String(title || '')) : String(title || ''))

  const emptyBuckets = () => ({
    lt_24h: 0,
    '24h_to_72h': 0,
    '72h_to_7d': 0,
    gte_7d: 0
  })

  const totalBuckets = emptyBuckets()
  const byStatus = {}
  const allEntries = []

  for (const status of BACKLOG_STATUSES) {
    byStatus[status] = {
      total: 0,
      aged_total: 0,
      oldest_age_seconds: 0,
      oldest_since: null,
      highest_severity: 'none',
      highest_tier: 0,
      highest_bucket: null,
      buckets: emptyBuckets(),
      entries: []
    }
  }

  for (const task of tasks || []) {
    if (!task || !Object.hasOwn(byStatus, task.status)) continue
    const since = (parseIsoMs(task.updated_at) ? task.updated_at : null) ||
      (parseIsoMs(task.created_at) ? task.created_at : null) ||
      toIso(nowMs)
    const sinceMs = parseIsoMs(since) || nowMs
    const ageSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
    const bucket = classifyAgeBucket(ageSeconds, defs)
    const entry = {
      id: task.id,
      title: cleanTitle(task.title || ''),
      status: task.status,
      assignee: task.assignee || null,
      execution_node: task.execution_node || 'mac',
      since,
      age_seconds: ageSeconds,
      age_human: formatStalledDuration(ageSeconds),
      bucket: bucket.id,
      bucket_label: bucket.label,
      anomalous: bucket.anomalous,
      severity: bucket.severity,
      tier: bucket.tier,
      suggested_action: backlogActionForStatus(task.status)
    }

    const st = byStatus[task.status]
    st.total += 1
    st.buckets[bucket.id] += 1
    totalBuckets[bucket.id] += 1
    if (bucket.anomalous) {
      st.aged_total += 1
      if (bucket.tier > st.highest_tier) {
        st.highest_tier = bucket.tier
        st.highest_bucket = bucket
      }
      if (severityRank(bucket.severity) > severityRank(st.highest_severity)) {
        st.highest_severity = bucket.severity
      }
    }
    st.entries.push(entry)
    allEntries.push(entry)
  }

  const sortOldest = (a, b) =>
    (b.age_seconds - a.age_seconds) ||
    String(a.since).localeCompare(String(b.since)) ||
    String(a.id).localeCompare(String(b.id))

  allEntries.sort(sortOldest)
  const formattedByStatus = {}
  let agedTotal = 0

  for (const status of BACKLOG_STATUSES) {
    const st = byStatus[status]
    st.entries.sort(sortOldest)
    agedTotal += st.aged_total
    const oldestItem = st.entries[0] || null
    formattedByStatus[status] = {
      total: st.total,
      aged_total: st.aged_total,
      oldest_age_seconds: oldestItem ? oldestItem.age_seconds : 0,
      oldest_age_human: oldestItem ? oldestItem.age_human : null,
      oldest_since: oldestItem ? oldestItem.since : null,
      highest_severity: st.highest_severity,
      highest_tier: st.highest_tier,
      highest_bucket: st.highest_bucket ? st.highest_bucket.id : null,
      buckets: st.buckets,
      oldest: st.entries.slice(0, resolved.oldestLimit)
    }
  }

  return {
    checked_at: toIso(nowMs),
    total: allEntries.length,
    aged_total: agedTotal,
    buckets: totalBuckets,
    by_status: formattedByStatus,
    oldest: allEntries.slice(0, resolved.oldestLimit),
    thresholds: resolved,
    bucket_definitions: defs
  }
}

/**
 * 消费第 2 轮 watchdog、health 与积压任务列表，抽取当前活跃异常集合（纯只读）。
 */
export function collectCurrentAnomalies({
  taskViews = null,
  taskWatchdog = null,
  healthSnapshot = null,
  nowMs = Date.now(),
  policy = null,
  redactTitle = null
} = {}) {
  const resolvedPolicy = resolveAnomalyDigestPolicy(policy)
  const cleanTitle = title => (typeof redactTitle === 'function' ? redactTitle(String(title || '')) : String(title || ''))
  const currentMap = new Map()

  // 1) 停滞任务（优先直接读取完整 taskViews，避免 watchdogReport.maxItems 截断导致误判恢复）
  const stalledSource = []
  if (Array.isArray(taskViews)) {
    for (const t of taskViews) {
      const wd = t?.watchdog
      if (!wd?.stalled) continue
      stalledSource.push({
        id: t.id,
        title: cleanTitle(t.title || ''),
        status: t.status,
        assignee: t.assignee || null,
        execution_node: t.execution_node || 'mac',
        waiting_on: t.waiting_on || null,
        severity: wd.severity,
        stuck_at: wd.stuck_at,
        reason_code: wd.reason_code,
        reason: wd.reason,
        last_activity_at: wd.last_activity_at,
        last_activity_source: wd.last_activity_source,
        heartbeat_at: wd.heartbeat_at,
        stalled_seconds: wd.stalled_seconds,
        threshold_seconds: wd.threshold_seconds,
        suggested_action: wd.suggested_action
      })
    }
  } else if (Array.isArray(taskWatchdog?.stalled_tasks)) {
    for (const item of taskWatchdog.stalled_tasks) {
      if (!item?.id) continue
      stalledSource.push({
        ...item,
        title: cleanTitle(item.title || '')
      })
    }
  }

  for (const item of stalledSource) {
    const key = `task_stalled:${item.id}`
    const severity = normalizeSeverity(item.severity, item.status === '执行中' ? 'critical' : 'warning')
    const stalledSeconds = Math.max(0, Math.floor(Number(item.stalled_seconds) || 0))
    const thresholdSeconds = Math.max(1, Math.floor(Number(item.threshold_seconds) || 1))
    const tierInfo = computeStallTier(stalledSeconds, thresholdSeconds, resolvedPolicy.stallTierMultipliers)
    const since = parseIsoMs(item.last_activity_at)
      ? item.last_activity_at
      : toIso(Math.max(0, nowMs - stalledSeconds * 1000))
    const shortId = String(item.id).slice(0, 8)
    const labelTitle = item.title ? `${item.title.slice(0, 48)}` : `#${shortId}`

    currentMap.set(key, {
      key,
      category: 'stalled_task',
      source: 'watchdog',
      subject_id: String(item.id),
      title: `任务停滞（${item.status}）· #${shortId} ${labelTitle}`,
      what: item.reason || `任务 #${shortId} 停滞于 ${item.stuck_at || item.status}`,
      since,
      preserve_persisted_since: false,
      severity,
      severity_rank: severityRank(severity),
      tier: tierInfo.tier,
      tier_label: tierInfo.tier_label,
      reason_code: item.reason_code || 'task_stalled',
      suggested_action: item.suggested_action || '检查任务日志与状态后，由人工决定 /pause、/cancel 或重新派发（不自动删除或重跑）',
      details: {
        task_id: item.id,
        task_title: item.title,
        task_status: item.status,
        assignee: item.assignee || null,
        execution_node: item.execution_node || 'mac',
        waiting_on: item.waiting_on || null,
        stuck_at: item.stuck_at || null,
        last_activity_at: item.last_activity_at || null,
        last_activity_source: item.last_activity_source || null,
        stalled_seconds: stalledSeconds,
        stalled_human: formatStalledDuration(stalledSeconds),
        threshold_seconds: thresholdSeconds,
        threshold_ratio: tierInfo.ratio,
        tier_multiplier: tierInfo.multiplier
      }
    })
  }

  // 2) 健康降级（component_details / degradations）
  const degradedEntries = []
  const seenComponents = new Set()
  if (Array.isArray(healthSnapshot?.degradations)) {
    for (const d of healthSnapshot.degradations) {
      if (!d || d.ok === true || !d.component) continue
      seenComponents.add(d.component)
      degradedEntries.push(d)
    }
  }
  if (healthSnapshot?.component_details && typeof healthSnapshot.component_details === 'object') {
    for (const [comp, detail] of Object.entries(healthSnapshot.component_details)) {
      if (!detail || detail.ok === true || seenComponents.has(comp)) continue
      seenComponents.add(comp)
      degradedEntries.push({component: comp, ...detail})
    }
  }

  for (const deg of degradedEntries) {
    const comp = String(deg.component)
    const key = `health_component:${comp}`
    const severity = normalizeSeverity(deg.severity, deg.optional === false ? 'critical' : 'info')
    const since = parseIsoMs(deg.since) ? deg.since : null
    const tierLabel = deg.optional === false ? '核心不可用' : '可选降级'

    currentMap.set(key, {
      key,
      category: 'health_degradation',
      source: 'health',
      subject_id: comp,
      title: `组件健康异常 · ${comp}（${deg.status === 'unavailable' ? '不可用' : '已降级'}）`,
      what: deg.reason || `组件 ${comp} 当前探活未通过`,
      since,
      preserve_persisted_since: true,
      severity,
      severity_rank: severityRank(severity),
      tier: 1,
      tier_label: tierLabel,
      reason_code: deg.reason_code || 'service_not_running',
      suggested_action: deg.action || `检查组件 ${comp} 服务状态并调用 GET /health?fresh=1 复核`,
      details: {
        component: comp,
        status: deg.status || (deg.optional === false ? 'unavailable' : 'degraded'),
        optional: deg.optional !== false,
        target: deg.target || comp,
        impact: deg.impact || '',
        degradation: deg.degradation || ''
      }
    })
  }

  // 3) 「待验收 / 已打回」积压老化（按年龄分桶 + 最老若干条）
  const backlogAging = buildBacklogAgingReport(Array.isArray(taskViews) ? taskViews : [], {
    nowMs,
    thresholds: resolvedPolicy.backlogAging,
    redactTitle: cleanTitle
  })

  for (const status of BACKLOG_STATUSES) {
    const st = backlogAging.by_status[status]
    if (!st || st.aged_total <= 0) continue
    const key = `backlog_aging:${status}`
    const severity = normalizeSeverity(st.highest_severity, 'warning')
    const tier = Math.max(1, st.highest_tier || 1)
    const highestDef = backlogAging.bucket_definitions.find(b => b.id === st.highest_bucket) ||
      backlogAging.bucket_definitions.find(b => b.tier === tier) ||
      backlogAging.bucket_definitions[1]
    const agedOldest = st.oldest.filter(item => item.anomalous)
    const topOldest = agedOldest[0] || st.oldest[0]
    const bucketSummary = [
      st.buckets['24h_to_72h'] > 0 ? `1–3天 ${st.buckets['24h_to_72h']} 条` : null,
      st.buckets['72h_to_7d'] > 0 ? `3–7天 ${st.buckets['72h_to_7d']} 条` : null,
      st.buckets.gte_7d > 0 ? `7天以上 ${st.buckets.gte_7d} 条` : null
    ].filter(Boolean).join('，')
    const oldestShort = topOldest ? `#${String(topOldest.id).slice(0, 8)}` : ''

    currentMap.set(key, {
      key,
      category: 'backlog_aging',
      source: 'backlog',
      subject_id: status,
      title: `「${status}」积压老化（${st.aged_total} 条超期，最老 ${st.oldest_age_human || '未知'}）`,
      what: `「${status}」共有 ${st.total} 条任务，其中 ${st.aged_total} 条已超期老化（${bucketSummary}）；最老任务 ${oldestShort} 已积压 ${st.oldest_age_human || '未知'}`,
      since: st.oldest_since || toIso(nowMs),
      preserve_persisted_since: false,
      severity,
      severity_rank: severityRank(severity),
      tier,
      tier_label: highestDef ? highestDef.label : `档位 ${tier}`,
      reason_code: `backlog_${status === '待验收' ? 'review' : 'rejected'}_${st.highest_bucket || 'aged'}`,
      suggested_action: backlogActionForStatus(status),
      details: {
        status,
        total: st.total,
        aged_total: st.aged_total,
        oldest_age_seconds: st.oldest_age_seconds,
        oldest_age_human: st.oldest_age_human,
        highest_bucket: st.highest_bucket,
        buckets: {...st.buckets},
        oldest: agedOldest
      }
    })
  }

  return {anomalies: currentMap, backlog_aging: backlogAging}
}

export function ensureAnomalyDigestSchema(dbOrLedger) {
  const db = resolveDb(dbOrLedger)
  withHeartbeatWrite(dbOrLedger, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS anomaly_digest_state (
        anomaly_key TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        source TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        title TEXT NOT NULL,
        what TEXT NOT NULL,
        since TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        last_reported_at TEXT NOT NULL,
        severity TEXT NOT NULL,
        severity_rank INTEGER NOT NULL,
        tier INTEGER NOT NULL DEFAULT 1,
        tier_label TEXT NOT NULL DEFAULT '',
        suggested_action TEXT NOT NULL DEFAULT '',
        reason_code TEXT NOT NULL DEFAULT '',
        report_count INTEGER NOT NULL DEFAULT 1,
        last_change TEXT NOT NULL DEFAULT 'new',
        snapshot_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS anomaly_digest_runs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        committed_at TEXT NOT NULL,
        has_changes INTEGER NOT NULL DEFAULT 0,
        new_count INTEGER NOT NULL DEFAULT 0,
        worsened_count INTEGER NOT NULL DEFAULT 0,
        recovered_count INTEGER NOT NULL DEFAULT 0,
        active_count INTEGER NOT NULL DEFAULT 0,
        suppressed_count INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS anomaly_digest_runs_committed_idx
        ON anomaly_digest_runs(committed_at);
    `)
  })
}

function safeParseJson(raw, fallback = {}) {
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function recoveryActionForCategory(category) {
  if (category === 'stalled_task') return '任务已恢复活动或离开停滞状态，无需进一步操作'
  if (category === 'health_degradation') return '组件健康探活已恢复正常，无需进一步操作'
  if (category === 'backlog_aging') return '对应状态下的超期老化积压已清零，无需进一步操作'
  return '异常已恢复，无需进一步操作'
}

function sortAnomalyItems(items) {
  items.sort((a, b) =>
    (severityRank(b.severity) - severityRank(a.severity)) ||
    ((Number(b.tier) || 0) - (Number(a.tier) || 0)) ||
    ((Number(b.duration_seconds) || 0) - (Number(a.duration_seconds) || 0)) ||
    String(a.key).localeCompare(String(b.key))
  )
  return items
}

function buildDigestSummary({newItems, worsenedItems, recoveredItems, activeItems, suppressedCount}) {
  const parts = []
  if (newItems.length > 0) parts.push(`新增 ${newItems.length} 项`)
  if (worsenedItems.length > 0) parts.push(`恶化 ${worsenedItems.length} 项`)
  if (recoveredItems.length > 0) parts.push(`已恢复 ${recoveredItems.length} 项`)
  if (parts.length > 0) {
    const tail = [`当前活跃 ${activeItems.length} 项`]
    if (suppressedCount > 0) tail.push(`已去重抑制 ${suppressedCount} 项`)
    return `异常变化：${parts.join('、')}（${tail.join('，')}）`
  }
  if (activeItems.length > 0) {
    return `无新增、恶化或恢复变化（当前活跃 ${activeItems.length} 项已知异常，已去重抑制）`
  }
  return '当前无活跃异常，系统与任务队列运行平稳'
}

function formatLastCommittedMeta(row) {
  if (!row) return null
  return {
    digest_id: row.id,
    idempotency_key: row.idempotency_key || null,
    committed_at: row.committed_at,
    has_changes: Boolean(row.has_changes),
    counts: {
      new: Number(row.new_count) || 0,
      worsened: Number(row.worsened_count) || 0,
      recovered: Number(row.recovered_count) || 0,
      active: Number(row.active_count) || 0,
      suppressed: Number(row.suppressed_count) || 0
    },
    summary: row.summary || ''
  }
}

export class AnomalyDigestEngine {
  constructor(ledgerOrDb, {cfg = {}, policy = null, clock = null, redactFn = null} = {}) {
    this.ledgerOrDb = ledgerOrDb
    this.db = resolveDb(ledgerOrDb)
    this.cfg = cfg
    this._policy = policy
    this._clock = typeof clock === 'function' ? clock : () => Date.now()
    this._redactFn = typeof redactFn === 'function' ? redactFn : null
    this._evaluating = false
    ensureAnomalyDigestSchema(ledgerOrDb)

    this._stmtListState = this.db.prepare('SELECT * FROM anomaly_digest_state ORDER BY severity_rank DESC, anomaly_key ASC')
    this._stmtInsertState = this.db.prepare(`
      INSERT INTO anomaly_digest_state (
        anomaly_key, category, source, subject_id, title, what,
        since, first_seen_at, last_seen_at, last_reported_at,
        severity, severity_rank, tier, tier_label,
        suggested_action, reason_code, report_count, last_change, snapshot_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `)
    this._stmtUpdateState = this.db.prepare(`
      UPDATE anomaly_digest_state
      SET category=?, source=?, subject_id=?, title=?, what=?,
          since=?, last_seen_at=?, last_reported_at=?,
          severity=?, severity_rank=?, tier=?, tier_label=?,
          suggested_action=?, reason_code=?, report_count=?, last_change=?, snapshot_json=?
      WHERE anomaly_key=?
    `)
    this._stmtDeleteState = this.db.prepare('DELETE FROM anomaly_digest_state WHERE anomaly_key=?')
    this._stmtGetRunByKey = this.db.prepare('SELECT * FROM anomaly_digest_runs WHERE idempotency_key=?')
    this._stmtLastRun = this.db.prepare(`
      SELECT id, idempotency_key, committed_at, has_changes, new_count, worsened_count,
             recovered_count, active_count, suppressed_count, summary
      FROM anomaly_digest_runs
      ORDER BY committed_at DESC, rowid DESC
      LIMIT 1
    `)
    this._stmtInsertRun = this.db.prepare(`
      INSERT INTO anomaly_digest_runs (
        id, idempotency_key, committed_at, has_changes, new_count, worsened_count,
        recovered_count, active_count, suppressed_count, summary, payload_json
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `)
    this._stmtPruneRuns = this.db.prepare(`
      DELETE FROM anomaly_digest_runs
      WHERE rowid NOT IN (
        SELECT rowid FROM anomaly_digest_runs ORDER BY committed_at DESC, rowid DESC LIMIT ?
      )
    `)
  }

  listPersistedState() {
    return this._stmtListState.all().map(row => ({
      ...row,
      details: safeParseJson(row.snapshot_json, {})
    }))
  }

  lastCommittedRun() {
    return formatLastCommittedMeta(this._stmtLastRun.get())
  }

  _resolvePolicy(overridePolicy) {
    const raw = overridePolicy !== undefined && overridePolicy !== null
      ? overridePolicy
      : (typeof this._policy === 'function' ? this._policy() : this._policy)
    return resolveAnomalyDigestPolicy(raw?.anomalyDigest || raw)
  }

  _withImmediateTx(fn) {
    const inOuterTx = Boolean(this.ledgerOrDb?._txDepth)
    if (inOuterTx) {
      const sp = `sp_anomaly_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      this.db.exec(`SAVEPOINT ${sp}`)
      try {
        const res = fn()
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
        return res
      } catch (err) {
        try { this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`) } catch {}
        try { this.db.exec(`RELEASE SAVEPOINT ${sp}`) } catch {}
        throw err
      }
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      this.db.exec('COMMIT')
      return res
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  /**
   * 评估当前异常并与持久化状态做差量去重。
   * - commit=false（peek）：纯只读预览，不修改 SQLite 状态。
   * - commit=true（commit）：原子事务更新持久化状态，确保可重入、幂等、重启不丢状态、恢复只报一次并清状态。
   */
  evaluate({
    taskViews = null,
    taskWatchdog = null,
    healthSnapshot = null,
    nowMs = null,
    policy = null,
    commit = false,
    idempotencyKey = null,
    redactFn = null
  } = {}) {
    if (this._evaluating && commit) {
      // 可重入保护：若在同栈回调内重入，退化为只读预览，避免嵌套事务冲突或双报
      return this.evaluate({
        taskViews,
        taskWatchdog,
        healthSnapshot,
        nowMs,
        policy,
        commit: false,
        redactFn
      })
    }

    const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this._clock()
    const nowIso = toIso(effectiveNowMs)
    const resolvedPolicy = this._resolvePolicy(policy)
    const cleanTitle = typeof redactFn === 'function'
      ? redactFn
      : (this._redactFn || null)
    const normIdemKey = typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 128)
      : null

    const runCore = () => {
      if (commit && normIdemKey) {
        const existingRun = this._stmtGetRunByKey.get(normIdemKey)
        if (existingRun) {
          const saved = safeParseJson(existingRun.payload_json, null)
          if (saved) {
            return {
              ...saved,
              idempotent_replay: true
            }
          }
        }
      }

      const {anomalies: currentMap, backlog_aging} = collectCurrentAnomalies({
        taskViews,
        taskWatchdog,
        healthSnapshot,
        nowMs: effectiveNowMs,
        policy: resolvedPolicy,
        redactTitle: cleanTitle
      })

      const persistedRows = this._stmtListState.all()
      const persistedMap = new Map(persistedRows.map(r => [r.anomaly_key, r]))

      const newItems = []
      const worsenedItems = []
      const recoveredItems = []
      const activeItems = []
      let suppressedCount = 0

      const writesInsert = []
      const writesUpdate = []
      const writesDelete = []

      for (const [key, curr] of currentMap.entries()) {
        const prev = persistedMap.get(key) || null
        const effectiveSince = curr.preserve_persisted_since
          ? (prev?.since || curr.since || nowIso)
          : (curr.since || prev?.since || nowIso)
        const sinceMs = parseIsoMs(effectiveSince) || effectiveNowMs
        const durationSeconds = Math.max(0, Math.floor((effectiveNowMs - sinceMs) / 1000))
        const durationHuman = formatStalledDuration(durationSeconds)
        const detailsJson = JSON.stringify(curr.details || {})

        if (!prev) {
          const item = {
            key,
            category: curr.category,
            source: curr.source,
            subject_id: curr.subject_id,
            change: 'new',
            change_reasons: ['first_detected'],
            title: curr.title,
            what: curr.what,
            since: effectiveSince,
            first_seen_at: nowIso,
            duration_seconds: durationSeconds,
            duration_human: durationHuman,
            severity: curr.severity,
            tier: curr.tier,
            tier_label: curr.tier_label,
            reason_code: curr.reason_code,
            suggested_action: curr.suggested_action,
            report_count: 1,
            last_reported_at: nowIso,
            previous: null,
            recovered_at: null,
            details: curr.details || {}
          }
          newItems.push(item)
          activeItems.push(item)
          writesInsert.push([
            key, curr.category, curr.source, curr.subject_id, curr.title, curr.what,
            effectiveSince, nowIso, nowIso, nowIso,
            curr.severity, curr.severity_rank, curr.tier, curr.tier_label,
            curr.suggested_action, curr.reason_code, 1, 'new', detailsJson
          ])
          continue
        }

        const prevRank = Number(prev.severity_rank) || severityRank(prev.severity)
        const prevTier = Number(prev.tier) || 1
        const severityIncreased = curr.severity_rank > prevRank
        const tierCrossed = curr.tier > prevTier
        const isWorsened = severityIncreased || tierCrossed

        if (isWorsened) {
          const reasons = []
          if (severityIncreased) reasons.push('severity_increased')
          if (tierCrossed) reasons.push('tier_crossed')
          const nextReportCount = (Number(prev.report_count) || 1) + 1
          const previous = {
            severity: prev.severity,
            tier: prevTier,
            tier_label: prev.tier_label || '',
            last_reported_at: prev.last_reported_at
          }
          const item = {
            key,
            category: curr.category,
            source: curr.source,
            subject_id: curr.subject_id,
            change: 'worsened',
            change_reasons: reasons,
            title: curr.title,
            what: curr.what,
            since: effectiveSince,
            first_seen_at: prev.first_seen_at,
            duration_seconds: durationSeconds,
            duration_human: durationHuman,
            severity: curr.severity,
            tier: curr.tier,
            tier_label: curr.tier_label,
            reason_code: curr.reason_code,
            suggested_action: curr.suggested_action,
            report_count: nextReportCount,
            last_reported_at: nowIso,
            previous,
            recovered_at: null,
            details: curr.details || {}
          }
          worsenedItems.push(item)
          activeItems.push(item)
          writesUpdate.push([
            curr.category, curr.source, curr.subject_id, curr.title, curr.what,
            effectiveSince, nowIso, nowIso,
            curr.severity, curr.severity_rank, curr.tier, curr.tier_label,
            curr.suggested_action, curr.reason_code, nextReportCount, 'worsened', detailsJson,
            key
          ])
          continue
        }

        // 未恶化且未恢复：抑制重复告警
        suppressedCount += 1
        const improvedWatermark = curr.severity_rank < prevRank || curr.tier < prevTier
        const item = {
          key,
          category: curr.category,
          source: curr.source,
          subject_id: curr.subject_id,
          change: 'unchanged',
          change_reasons: [],
          title: curr.title,
          what: curr.what,
          since: effectiveSince,
          first_seen_at: prev.first_seen_at,
          duration_seconds: durationSeconds,
          duration_human: durationHuman,
          severity: curr.severity,
          tier: curr.tier,
          tier_label: curr.tier_label,
          reason_code: curr.reason_code,
          suggested_action: curr.suggested_action,
          report_count: Number(prev.report_count) || 1,
          last_reported_at: prev.last_reported_at,
          previous: null,
          recovered_at: null,
          details: curr.details || {}
        }
        activeItems.push(item)

        // 若严重度或档位部分回落（例如积压最老条目被验收后剩余次老条目），下调水位线以便后续再次恶化时可准确捕获；
        // 若完全未变则零写入，保证稳态轮询零 DB 写放大。
        if (improvedWatermark) {
          writesUpdate.push([
            curr.category, curr.source, curr.subject_id, curr.title, curr.what,
            effectiveSince, nowIso, prev.last_reported_at,
            curr.severity, curr.severity_rank, curr.tier, curr.tier_label,
            curr.suggested_action, curr.reason_code, Number(prev.report_count) || 1, prev.last_change || 'new', detailsJson,
            key
          ])
        }
      }

      // 恢复检测：已持久化活跃态但本次不再异常 -> 报一次并清除状态
      for (const [key, prev] of persistedMap.entries()) {
        if (currentMap.has(key)) continue
        const sinceMs = parseIsoMs(prev.since) || effectiveNowMs
        const durationSeconds = Math.max(0, Math.floor((effectiveNowMs - sinceMs) / 1000))
        const prevDetails = safeParseJson(prev.snapshot_json, {})
        recoveredItems.push({
          key,
          category: prev.category,
          source: prev.source,
          subject_id: prev.subject_id,
          change: 'recovered',
          change_reasons: ['resolved'],
          title: `已恢复 · ${prev.title}`,
          what: `此前异常已恢复：${prev.what}`,
          since: prev.since,
          first_seen_at: prev.first_seen_at,
          duration_seconds: durationSeconds,
          duration_human: formatStalledDuration(durationSeconds),
          severity: prev.severity,
          previous_severity: prev.severity,
          current_severity: 'none',
          tier: Number(prev.tier) || 1,
          tier_label: prev.tier_label || '',
          reason_code: prev.reason_code || 'resolved',
          suggested_action: recoveryActionForCategory(prev.category),
          report_count: Number(prev.report_count) || 1,
          last_reported_at: prev.last_reported_at,
          previous: {
            severity: prev.severity,
            tier: Number(prev.tier) || 1,
            tier_label: prev.tier_label || '',
            last_reported_at: prev.last_reported_at
          },
          recovered_at: nowIso,
          details: prevDetails
        })
        writesDelete.push(key)
      }

      sortAnomalyItems(newItems)
      sortAnomalyItems(worsenedItems)
      sortAnomalyItems(recoveredItems)
      sortAnomalyItems(activeItems)

      const hasChanges = newItems.length > 0 || worsenedItems.length > 0 || recoveredItems.length > 0
      const activeBySeverity = {critical: 0, warning: 0, info: 0}
      for (const a of activeItems) {
        if (Object.hasOwn(activeBySeverity, a.severity)) activeBySeverity[a.severity] += 1
      }

      const counts = {
        new: newItems.length,
        worsened: worsenedItems.length,
        recovered: recoveredItems.length,
        active: activeItems.length,
        suppressed: suppressedCount,
        active_by_severity: activeBySeverity
      }

      const summary = buildDigestSummary({
        newItems,
        worsenedItems,
        recoveredItems,
        activeItems,
        suppressedCount
      })

      const priorCommitted = this.lastCommittedRun()
      const digestId = commit ? randomUUID() : null

      const result = {
        ok: true,
        mode: commit ? 'commit' : 'preview',
        non_destructive: true,
        digest_id: digestId,
        idempotency_key: normIdemKey,
        idempotent_replay: false,
        generated_at: nowIso,
        has_changes: hasChanges,
        summary,
        counts,
        changes: {
          new: newItems,
          worsened: worsenedItems,
          recovered: recoveredItems
        },
        active: activeItems,
        backlog_aging,
        last_committed: priorCommitted
      }

      if (commit) {
        for (const params of writesInsert) this._stmtInsertState.run(...params)
        for (const params of writesUpdate) this._stmtUpdateState.run(...params)
        for (const key of writesDelete) this._stmtDeleteState.run(key)

        const shouldRecordRun = hasChanges || Boolean(normIdemKey) || !priorCommitted
        if (shouldRecordRun) {
          const committedMeta = {
            digest_id: digestId,
            idempotency_key: normIdemKey,
            committed_at: nowIso,
            has_changes: hasChanges,
            counts: {
              new: counts.new,
              worsened: counts.worsened,
              recovered: counts.recovered,
              active: counts.active,
              suppressed: counts.suppressed
            },
            summary
          }
          result.last_committed = committedMeta
          this._stmtInsertRun.run(
            digestId,
            normIdemKey,
            nowIso,
            hasChanges ? 1 : 0,
            counts.new,
            counts.worsened,
            counts.recovered,
            counts.active,
            counts.suppressed,
            summary,
            JSON.stringify(result)
          )
          this._stmtPruneRuns.run(resolvedPolicy.maxRunHistory)
        }
      }

      return result
    }

    if (!commit) {
      return runCore()
    }

    this._evaluating = true
    try {
      return withHeartbeatWrite(this.ledgerOrDb, () => this._withImmediateTx(runCore))
    } finally {
      this._evaluating = false
    }
  }

  peek(opts = {}) {
    return this.evaluate({...opts, commit: false})
  }

  commit(opts = {}) {
    return this.evaluate({...opts, commit: true})
  }
}

export function createAnomalyDigestEngine(ledgerOrDb, options = {}) {
  return new AnomalyDigestEngine(ledgerOrDb, options)
}
