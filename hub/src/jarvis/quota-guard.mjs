import {extractQuotaSampleRows} from '../quota-samples.mjs'

export const WINDOW_PROTECTION_FLOOR_PCT = 20
export const EXPIRING_SOON_HOURS = 48
const HOUR_MS = 3600 * 1000

/**
 * Classifies a quota window / pool into one of the three configurable reminder lines
 * aligned with agent-console's quota model:
 * - `'5h'`: short rolling windows (`5h`, `5 hours`, `24h`, `daily`)
 * - `'7d'`: weekly rolling windows (`7d`, `7 days`, `weekly`, `1 week`, `周池`)
 * - `'expiring'`: expiring credit batches, near-expiry idle reminders, monthly/other windows
 */
export function classifyQuotaAlertLine(windowName, {isExpiring = false} = {}) {
  if (isExpiring) return 'expiring'
  const w = String(windowName || '').trim()
  if (!w) return 'expiring'
  if (/expiring|临期|到期/i.test(w)) return 'expiring'
  if (/(?:^|[\s·_/-])(?:7\s*(?:days?|d)|1\s*(?:weeks?|w)|weekly)\b/i.test(w) || /7\s*天|周池|每周/.test(w)) {
    return '7d'
  }
  if (/(?:^|[\s·_/-])(?:5\s*(?:hours?|hrs?|h)|24\s*(?:hours?|hrs?|h)|daily)\b/i.test(w) || /5\s*小时|日池|每日/.test(w)) {
    return '5h'
  }
  return 'expiring'
}

const EXECUTOR_PROVIDER_HINTS = Object.freeze({
  codex: ['codex', 'openai', 'gpt'],
  gemini: ['antigravity', 'gemini'],
  claude: ['antigravity', 'claude'],
  dsh: ['dsh', 'deepseek', 'workbuddy', 'minimax', 'codearts', 'zhipu', 'free'],
  image: ['cloudbase', 'bailian', 'hy-image', 'qwen-image']
})

function matchesExecutor(poolName, windowName, executorId) {
  const hints = EXECUTOR_PROVIDER_HINTS[executorId] || [executorId]
  const hay = `${String(poolName || '')} ${String(windowName || '')}`.toLowerCase()
  if (executorId === 'gemini') {
    return hay.includes('gemini') || (hay.includes('antigravity') && !hay.includes('claude'))
  }
  if (executorId === 'claude') {
    return hay.includes('claude')
  }
  return hints.some(h => hay.includes(h))
}

export class JarvisQuotaGuard {
  constructor({
    getLiveQuotas = null,
    quotaSource = null,
    quotaSamples = null,
    jarvisLedger = null,
    poolHealthTtlMs = null,
    nowFn = () => Date.now()
  } = {}) {
    this.getLiveQuotas = typeof getLiveQuotas === 'function' ? getLiveQuotas : null
    this.quotaSource = quotaSource || null
    this.quotaSamples = quotaSamples || null
    this.jarvisLedger = jarvisLedger || null
    this.nowFn = nowFn
    this.poolHealthTtlMs = poolHealthTtlMs !== null && poolHealthTtlMs !== undefined
      ? Math.max(0, Number(poolHealthTtlMs) || 0)
      : (this.quotaSource ? 15_000 : 2_000)
    this._poolHealthCache = null
    this._poolHealthCachedWallMs = 0
    this._poolHealthCachedNowMs = 0
    this._bgRefreshScheduled = false
    this._unsubscribeQuotaSource = null
    if (this.quotaSource && typeof this.quotaSource.onChange === 'function') {
      try {
        const unsub = this.quotaSource.onChange(() => {
          // Refresh in place during background watcher event so cache stays BOTH fresh and hot
          try {
            this.getPoolHealth({force: true})
          } catch {
            this.invalidatePoolHealthCache()
          }
        })
        if (typeof unsub === 'function') this._unsubscribeQuotaSource = unsub
      } catch {}
    }
  }

  invalidatePoolHealthCache() {
    this._poolHealthCache = null
    this._poolHealthCachedWallMs = 0
    this._poolHealthCachedNowMs = 0
  }

  close() {
    this.invalidatePoolHealthCache()
    if (typeof this._unsubscribeQuotaSource === 'function') {
      try { this._unsubscribeQuotaSource() } catch {}
      this._unsubscribeQuotaSource = null
    }
  }

  /**
   * Lightweight in-memory cached pool health snapshot (ZERO SQLite queries, ZERO computeTaskSpendSummary).
   * Used on the routing hot path and compact /jarvis/v1/conversations endpoint.
   */
  getPoolHealth({force = false} = {}) {
    const nowMs = this.nowFn()
    const wallNow = Date.now()
    if (!force && this._poolHealthCache && this.poolHealthTtlMs > 0) {
      const fresh =
        (wallNow - this._poolHealthCachedWallMs) < this.poolHealthTtlMs &&
        Math.abs(nowMs - this._poolHealthCachedNowMs) < this.poolHealthTtlMs
      if (fresh) {
        return this._poolHealthCache
      }
      // Stale-while-revalidate when backed by live quotaSource: never block request hot path on disk JSON reads!
      if (this.quotaSource) {
        if (!this._bgRefreshScheduled) {
          this._bgRefreshScheduled = true
          setImmediate(() => {
            this._bgRefreshScheduled = false
            try { this.getPoolHealth({force: true}) } catch {}
          })
        }
        return this._poolHealthCache
      }
    }

    let rawQuotas = null
    try {
      rawQuotas = this.getLiveQuotas ? this.getLiveQuotas() : null
    } catch {
      rawQuotas = null
    }

    const pools = []
    const protectedPools = []
    const expiring48h = []

    const rawPools = Array.isArray(rawQuotas?.pools)
      ? rawQuotas.pools
      : Array.isArray(rawQuotas?.providers)
        ? rawQuotas.providers
        : []

    for (const p of rawPools) {
      const provider = String(p?.provider || p?.name || p?.pool || 'unknown')
      const windows = Array.isArray(p?.windows) ? p.windows : []
      for (const w of windows) {
        const rem = typeof w?.remaining_pct === 'number' && Number.isFinite(w.remaining_pct) ? w.remaining_pct : null
        const windowName = String(w?.name || w?.window || 'default')
        const resetsAt = w?.resets_at_utc || w?.resets_at || null
        const resetMs = resetsAt ? Date.parse(resetsAt) : NaN
        const hoursLeft = Number.isFinite(resetMs) ? (resetMs - nowMs) / HOUR_MS : null
        const entry = {
          provider,
          window: windowName,
          alert_line: classifyQuotaAlertLine(windowName),
          remaining_pct: rem,
          resets_at_utc: resetsAt,
          hours_until_reset: hoursLeft !== null ? Math.round(hoursLeft * 10) / 10 : null,
          short_window: /5\s*h|hour|daily|24\s*h/i.test(windowName)
        }
        pools.push(entry)
        if (rem !== null && rem < WINDOW_PROTECTION_FLOOR_PCT && entry.short_window) {
          protectedPools.push(entry)
        }
        if (!entry.short_window && hoursLeft !== null && hoursLeft > 0 && hoursLeft <= EXPIRING_SOON_HOURS && (rem === null || rem > 0)) {
          expiring48h.push(entry)
        }
      }
      const expiresAt = p?.expires_at || p?.expiry || null
      if (expiresAt) {
        const expMs = Date.parse(expiresAt)
        const hoursLeft = Number.isFinite(expMs) ? (expMs - nowMs) / HOUR_MS : null
        if (hoursLeft !== null && hoursLeft > 0 && hoursLeft <= EXPIRING_SOON_HOURS) {
          expiring48h.push({
            provider,
            window: 'expiring_batch',
            alert_line: 'expiring',
            remaining_pct: typeof p?.remaining_pct === 'number' ? p.remaining_pct : null,
            resets_at_utc: expiresAt,
            hours_until_reset: Math.round(hoursLeft * 10) / 10,
            short_window: false
          })
        }
      }
    }

    // Fallback: also inspect normalizedRows when rawQuotas uses Magpie accounts/rows schema
    if (pools.length === 0 && rawQuotas) {
      const normalizedRows = extractQuotaSampleRows(rawQuotas, nowMs)
      for (const row of normalizedRows) {
        const rem = typeof row.remaining_pct === 'number' && Number.isFinite(row.remaining_pct) ? row.remaining_pct : null
        const resetsAt = row.resets_at_utc || null
        const resetMs = resetsAt ? Date.parse(resetsAt) : NaN
        const hoursLeft = Number.isFinite(resetMs) ? (resetMs - nowMs) / HOUR_MS : null
        const winLabel = String(row.window_kind || row.window_name || '5h')
        const entry = {
          provider: String(row.provider || 'unknown'),
          window: winLabel,
          alert_line: classifyQuotaAlertLine(winLabel),
          remaining_pct: rem,
          resets_at_utc: resetsAt,
          hours_until_reset: hoursLeft !== null ? Math.round(hoursLeft * 10) / 10 : null,
          short_window: /5h|24h|daily/i.test(winLabel)
        }
        pools.push(entry)
        if (rem !== null && rem < WINDOW_PROTECTION_FLOOR_PCT && entry.short_window) {
          protectedPools.push(entry)
        }
        if (!entry.short_window && hoursLeft !== null && hoursLeft > 0 && hoursLeft <= EXPIRING_SOON_HOURS && (rem === null || rem > 0)) {
          expiring48h.push(entry)
        }
      }
    }

    const tightestPct = pools
      .map(p => p.remaining_pct)
      .filter(v => typeof v === 'number' && Number.isFinite(v))
      .reduce((min, v) => (min === null || v < min ? v : min), null)

    const health = {
      collected_at: rawQuotas?.collected_at || new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      tightest_remaining_pct: tightestPct,
      protection_floor_pct: WINDOW_PROTECTION_FLOOR_PCT,
      pools,
      protected_pools: protectedPools,
      expiring_48h: expiring48h.sort((a, b) => (a.hours_until_reset ?? 999) - (b.hours_until_reset ?? 999))
    }

    if (this.poolHealthTtlMs > 0) {
      this._poolHealthCache = health
      this._poolHealthCachedWallMs = wallNow
      this._poolHealthCachedNowMs = nowMs
    }
    return health
  }

  getSnapshot() {
    const health = this.getPoolHealth()
    const spendByExecutor = this.computeTaskSpendSummary()
    return {
      ...health,
      spend_by_executor: spendByExecutor
    }
  }

  evaluateExecutor(executorId, {poolHealth = null} = {}) {
    const snap = poolHealth || this.getPoolHealth()
    if ([
      'mac-local-executor',
      'magpie-quota-executor',
      'knowledge-index-executor',
      'android-device-executor',
      'win-worker-executor',
      'cloud-server-executor',
      'gpu-job-executor',
      'dsh'
    ].includes(executorId)) {
      const exp = snap.expiring_48h.find(e => matchesExecutor(e.provider, e.window, executorId)) || null
      return {
        executor_id: executorId,
        eligible: true,
        blocked_reason: null,
        remaining_pct: executorId === 'dsh' ? 100 : null,
        expiring_48h_match: exp,
        prefer_expiring: Boolean(exp),
        note: exp
          ? `命中 48h 临期池优先（${exp.provider} 剩余 ${exp.hours_until_reset}h）`
          : (executorId === 'dsh' ? '本地/免费主力通道可用' : '本机零额度消耗执行器')
      }
    }

    const matched = snap.pools.filter(p => matchesExecutor(p.provider, p.window, executorId))
    const shortBlocked = matched.find(p => p.short_window && typeof p.remaining_pct === 'number' && p.remaining_pct < WINDOW_PROTECTION_FLOOR_PCT)
    if (shortBlocked) {
      return {
        executor_id: executorId,
        eligible: false,
        blocked_code: 'BLOCKED_WINDOW_PROTECTION',
        blocked_reason: `${executorId} 短窗余量 ${shortBlocked.remaining_pct}% 低于 20% 保护线，触发熔断`,
        remaining_pct: shortBlocked.remaining_pct,
        expiring_48h_match: null,
        prefer_expiring: false,
        note: `短窗保护熔断（${shortBlocked.remaining_pct}% < 20%）`
      }
    }

    const expiringMatch = snap.expiring_48h.find(p => matchesExecutor(p.provider, p.window, executorId)) || null
    const minRem = matched
      .map(p => p.remaining_pct)
      .filter(v => typeof v === 'number')
      .reduce((min, v) => (min === null || v < min ? v : min), null)

    return {
      executor_id: executorId,
      eligible: true,
      blocked_reason: null,
      remaining_pct: minRem,
      expiring_48h_match: expiringMatch,
      prefer_expiring: Boolean(expiringMatch),
      note: expiringMatch
        ? `优先消耗 48h 临期池（${expiringMatch.provider}，剩余 ${expiringMatch.hours_until_reset}h）`
        : (minRem !== null ? `当前短窗余量充足（${Math.round(minRem)}%）` : '额度快照可用')
    }
  }

  computeTaskSpendSummary() {
    if (!this.jarvisLedger) return []
    const tasks = this.jarvisLedger.listTasks({limit: 200})
    const agg = new Map()
    for (const t of tasks) {
      const execId = t.executor_ref?.executor_id || t.routing_decision?.target_executor || 'unassigned'
      const u = t.quota_usage || {}
      const prev = agg.get(execId) || {
        executor_id: execId,
        task_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        total_duration_ms: 0
      }
      prev.task_count += 1
      prev.input_tokens += Number(u.input_tokens || 0)
      prev.output_tokens += Number(u.output_tokens || 0)
      prev.estimated_cost_usd = Math.round((prev.estimated_cost_usd + Number(u.estimated_cost_usd || 0)) * 10000) / 10000
      prev.total_duration_ms += Number(u.duration_ms || 0)
      agg.set(execId, prev)
    }
    return [...agg.values()].sort((a, b) => b.task_count - a.task_count)
  }

  getLeaderboardAndAnomalies({dailyCostSpikeUsd = 5.0, dailyTokenSpike = 200000} = {}) {
    const nowMs = this.nowFn()
    const dayAgo = nowMs - 24 * HOUR_MS
    const weekAgo = nowMs - 7 * 24 * HOUR_MS
    const tasks = this.jarvisLedger ? this.jarvisLedger.listTasks({limit: 200}) : []

    const buildWindow = sinceMs => {
      const agg = new Map()
      for (const t of tasks) {
        const ts = Date.parse(t.created_at || t.updated_at || '')
        if (Number.isFinite(ts) && ts < sinceMs) continue
        const execId = t.executor_ref?.executor_id || t.routing_decision?.target_executor || 'unassigned'
        const u = t.quota_usage || {}
        const prev = agg.get(execId) || {
          executor_id: execId,
          task_count: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          failed_count: 0
        }
        prev.task_count += 1
        prev.total_tokens += Number(u.input_tokens || 0) + Number(u.output_tokens || 0)
        prev.estimated_cost_usd = Math.round((prev.estimated_cost_usd + Number(u.estimated_cost_usd || 0)) * 10000) / 10000
        if (t.status === 'failed') prev.failed_count += 1
        agg.set(execId, prev)
      }
      return [...agg.values()].sort((a, b) => (b.estimated_cost_usd - a.estimated_cost_usd) || (b.total_tokens - a.total_tokens) || (b.task_count - a.task_count))
    }

    const daily = buildWindow(dayAgo)
    const weekly = buildWindow(weekAgo)
    const snap = this.getPoolHealth()
    const anomalies = []

    for (const row of daily) {
      if (row.estimated_cost_usd >= dailyCostSpikeUsd) {
        anomalies.push({
          severity: 'high',
          code: 'COST_SPIKE_DAILY',
          executor_id: row.executor_id,
          message: `执行器 ${row.executor_id} 近 24h 估算费用 $${row.estimated_cost_usd} 超过告警阈值 $${dailyCostSpikeUsd}`
        })
      }
      if (row.total_tokens >= dailyTokenSpike) {
        anomalies.push({
          severity: 'medium',
          code: 'TOKEN_SURGE_DAILY',
          executor_id: row.executor_id,
          message: `执行器 ${row.executor_id} 近 24h Token 消耗 ${row.total_tokens} 超过突增阈值 ${dailyTokenSpike}`
        })
      }
      if (row.task_count >= 3 && row.failed_count / row.task_count >= 0.5) {
        anomalies.push({
          severity: 'medium',
          code: 'FAILURE_RATE_HIGH',
          executor_id: row.executor_id,
          message: `执行器 ${row.executor_id} 近 24h 失败率偏高（${row.failed_count}/${row.task_count}）`
        })
      }
    }
    for (const p of snap.protected_pools) {
      anomalies.push({
        severity: 'high',
        code: 'SHORT_WINDOW_PROTECTED',
        executor_id: p.provider,
        message: `渠道 ${p.provider} (${p.window}) 剩余 ${p.remaining_pct}% 触发 <${WINDOW_PROTECTION_FLOOR_PCT}% 熔断保护`
      })
    }

    return {
      collected_at: snap.collected_at,
      daily_leaderboard: daily,
      weekly_leaderboard: weekly,
      expiring_48h: snap.expiring_48h,
      protected_pools: snap.protected_pools,
      anomalies
    }
  }
}
