import {randomUUID} from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

const HARVESTER_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_harvester_runs (
  run_id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  plugin_name TEXT NOT NULL,
  pool_label TEXT,
  status TEXT NOT NULL CHECK (status IN ('succeeded', 'skipped', 'failed', 'dry_run')),
  headline TEXT NOT NULL,
  summary_markdown TEXT NOT NULL,
  result_json TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_harvester_runs_date ON jarvis_harvester_runs(date_key, plugin_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS jarvis_harvester_digests (
  date_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  sections_json TEXT NOT NULL,
  total_runs INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jarvis_model_leaderboard (
  eval_id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,
  model_id TEXT NOT NULL,
  composite_score REAL NOT NULL,
  accuracy_pct REAL NOT NULL,
  format_pct REAL NOT NULL,
  refusal_pct REAL NOT NULL,
  avg_latency_ms INTEGER NOT NULL,
  samples_count INTEGER NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_model_lb_date ON jarvis_model_leaderboard(date_key DESC, composite_score DESC);

CREATE TABLE IF NOT EXISTS jarvis_harvester_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

function utcIso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export function localDateKey(ms = Date.now()) {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export class IdleQuotaHarvester {
  constructor({
    db,
    personalPolicyStore = null,
    llmClient = null,
    quotaGuard = null,
    jarvisLedger = null,
    hubLedger = null,
    memoryCandidateStore = null,
    assetInventoryFn = null,
    prPublisher = null,
    consoleLedgerBridge = null,
    onMorningDigestReady = null,
    homeDir = os.homedir(),
    nowFn = () => Date.now()
  } = {}) {
    if (!db) throw new Error('IdleQuotaHarvester requires SQLite db')
    this.db = db
    this.personalPolicyStore = personalPolicyStore
    this.llmClient = llmClient
    this.quotaGuard = quotaGuard
    this.jarvisLedger = jarvisLedger
    this.hubLedger = hubLedger
    this.memoryCandidateStore = memoryCandidateStore
    this.assetInventoryFn = typeof assetInventoryFn === 'function' ? assetInventoryFn : null
    this.prPublisher = prPublisher || null
    this.consoleLedgerBridge = consoleLedgerBridge || null
    this.onMorningDigestReady = typeof onMorningDigestReady === 'function' ? onMorningDigestReady : null
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()
    this._plugins = new Map()
    this._running = false
    this._closed = false

    this._runWrite(() => {
      this.db.exec(HARVESTER_DDL)
    })
  }

  _runWrite(fn) {
    if (typeof this.db?._recordHeartbeatOnlyWrite === 'function') {
      return this.db._recordHeartbeatOnlyWrite(fn)
    }
    return fn()
  }

  close() {
    this._closed = true
  }

  getState(key, fallback = null) {
    if (this._closed || !key) return fallback
    try {
      const row = this.db.prepare('SELECT value_json FROM jarvis_harvester_state WHERE key = ?').get(String(key))
      if (!row?.value_json) return fallback
      return safeJsonParse(row.value_json, fallback)
    } catch {
      return fallback
    }
  }

  setState(key, value, nowMs = this.nowFn()) {
    if (this._closed || !key) return
    try {
      this._runWrite(() => {
        this.db.prepare(`
          INSERT INTO jarvis_harvester_state (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(String(key), JSON.stringify(value ?? null), utcIso(nowMs))
      })
    } catch {}
  }

  registerPlugin(plugin) {
    if (!plugin || typeof plugin.id !== 'string' || typeof plugin.run !== 'function') {
      throw new Error('Harvester plugin must provide {id, name, run()}')
    }
    this._plugins.set(plugin.id, {
      id: plugin.id,
      name: plugin.name || plugin.id,
      description: plugin.description || '',
      priority: Number.isFinite(Number(plugin.priority)) ? Number(plugin.priority) : 50,
      estimatedCostPct: Number.isFinite(Number(plugin.estimatedCostPct)) ? Number(plugin.estimatedCostPct) : 5,
      run: plugin.run.bind(plugin)
    })
    return this
  }

  listPlugins() {
    return [...this._plugins.values()]
      .sort((a, b) => a.priority - b.priority)
      .map(({id, name, description, priority, estimatedCostPct}) => ({
        id,
        name,
        description,
        priority,
        estimated_cost_pct: estimatedCostPct
      }))
  }

  getHarvesterPolicy() {
    const policy = this.personalPolicyStore?.getPolicy?.() || {}
    const h = policy.harvester && typeof policy.harvester === 'object' ? policy.harvester : {}
    return {
      enabled: h.enabled === true,
      window_start_hour: Number.isInteger(h.window_start_hour) ? h.window_start_hour : 21,
      window_end_hour: Number.isInteger(h.window_end_hour) ? h.window_end_hour : 23,
      min_remaining_pct: Number.isFinite(Number(h.min_remaining_pct)) ? Number(h.min_remaining_pct) : 45,
      max_hours_to_reset: Number.isFinite(Number(h.max_hours_to_reset)) ? Number(h.max_hours_to_reset) : 3,
      reserve_floor_pct: Number.isFinite(Number(h.reserve_floor_pct)) ? Number(h.reserve_floor_pct) : 15,
      enabled_plugins: Array.isArray(h.enabled_plugins)
        ? h.enabled_plugins
        : ['code_audit', 'memory_distill', 'debate_research', 'ux_evolution'],
      intensity: ['standard', 'deep', 'burn_expiring'].includes(String(h.intensity || '').toLowerCase())
        ? String(h.intensity).toLowerCase()
        : 'deep',
      audit_repos: Array.isArray(h.audit_repos) ? h.audit_repos : [],
      audit_models: Array.isArray(h.audit_models) && h.audit_models.length >= 2
        ? h.audit_models
        : ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol'],
      research_topics: Array.isArray(h.research_topics) ? h.research_topics : [],
      benchmark_models: Array.isArray(h.benchmark_models) && h.benchmark_models.length > 0
        ? h.benchmark_models
        : ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol'],
      morning_digest_hour: Number.isInteger(h.morning_digest_hour) ? h.morning_digest_hour : 9,
      auto_open_pr: h.auto_open_pr === true,
      auto_create_work_order: h.auto_create_work_order !== false,
      pr_min_severity: ['critical', 'high', 'medium', 'low'].includes(String(h.pr_min_severity || '').toLowerCase())
        ? String(h.pr_min_severity).toLowerCase()
        : 'medium',
      pr_draft: h.pr_draft !== false
    }
  }

  isWithinHarvestWindow(nowMs = this.nowFn(), cfg = this.getHarvesterPolicy()) {
    const hour = new Date(nowMs).getHours()
    const start = cfg.window_start_hour
    const end = cfg.window_end_hour
    if (start === end) return true
    if (start < end) return hour >= start && hour <= end
    return hour >= start || hour <= end
  }

  selectExpiringPools({quotaEval = null, cfg = this.getHarvesterPolicy()} = {}) {
    let rawPools = []
    if (Array.isArray(quotaEval?.expiring_idle_pools)) {
      rawPools = quotaEval.expiring_idle_pools
    } else if (Array.isArray(quotaEval?.snapshot?.pools)) {
      rawPools = quotaEval.snapshot.pools
    } else if (this.quotaGuard && typeof this.quotaGuard.getQuotaSnapshot === 'function') {
      const snap = this.quotaGuard.getQuotaSnapshot()
      rawPools = Array.isArray(snap?.pools) ? snap.pools : []
    }
    return rawPools
      .filter(p => {
        const pct = Number(p?.remaining_pct)
        const hrs = Number(p?.hours_until_reset)
        return (
          Number.isFinite(pct) &&
          Number.isFinite(hrs) &&
          hrs > 0 &&
          hrs <= cfg.max_hours_to_reset &&
          pct >= cfg.min_remaining_pct &&
          pct > cfg.reserve_floor_pct
        )
      })
      .map(p => ({
        provider: String(p.provider || 'magpie'),
        window: String(p.window || 'daily'),
        pool_label: `${p.provider || 'magpie'}/${p.window || 'daily'}`,
        remaining_pct: Number(p.remaining_pct),
        hours_until_reset: Number(p.hours_until_reset),
        reset_at: p.reset_at || null
      }))
      .sort((a, b) => a.hours_until_reset - b.hours_until_reset || b.remaining_pct - a.remaining_pct)
  }

  _hasRunToday(dateKey, pluginId) {
    const row = this.db.prepare(`
      SELECT run_id FROM jarvis_harvester_runs
      WHERE date_key = ? AND plugin_id = ? AND status IN ('succeeded', 'dry_run')
      LIMIT 1
    `).get(dateKey, pluginId)
    return Boolean(row)
  }

  _recordRun({dateKey, plugin, poolLabel, status, headline, summaryMarkdown, result, inputTokens = 0, outputTokens = 0, durationMs = 0, nowMs}) {
    const runId = `hrun-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const createdAt = utcIso(nowMs)
    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_harvester_runs (
          run_id, date_key, plugin_id, plugin_name, pool_label, status,
          headline, summary_markdown, result_json, input_tokens, output_tokens,
          duration_ms, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId,
        dateKey,
        plugin.id,
        plugin.name,
        poolLabel || null,
        status,
        String(headline || '').slice(0, 200),
        String(summaryMarkdown || '').slice(0, 16_000),
        JSON.stringify(result || {}),
        Math.max(0, Math.trunc(Number(inputTokens) || 0)),
        Math.max(0, Math.trunc(Number(outputTokens) || 0)),
        Math.max(0, Math.trunc(Number(durationMs) || 0)),
        createdAt,
        Math.trunc(nowMs)
      )
    })
    const rec = {
      run_id: runId,
      date_key: dateKey,
      plugin_id: plugin.id,
      plugin_name: plugin.name,
      pool_label: poolLabel || null,
      status,
      headline: String(headline || '').slice(0, 200),
      summary_markdown: String(summaryMarkdown || ''),
      result: result || {},
      input_tokens: Math.max(0, Math.trunc(Number(inputTokens) || 0)),
      output_tokens: Math.max(0, Math.trunc(Number(outputTokens) || 0)),
      duration_ms: Math.max(0, Math.trunc(Number(durationMs) || 0)),
      created_at: createdAt
    }
    if (this.consoleLedgerBridge && typeof this.consoleLedgerBridge.syncRunRecord === 'function') {
      try {
        rec.hub_task_id = this.consoleLedgerBridge.syncRunRecord(rec)
      } catch {}
    }
    return rec
  }

  recordLeaderboardEntries(dateKey, entries = [], nowMs = this.nowFn()) {
    const createdAt = utcIso(nowMs)
    this._runWrite(() => {
      const stmt = this.db.prepare(`
        INSERT INTO jarvis_model_leaderboard (
          eval_id, date_key, model_id, composite_score, accuracy_pct,
          format_pct, refusal_pct, avg_latency_ms, samples_count,
          details_json, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const e of entries) {
        stmt.run(
          `mlb-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          dateKey,
          String(e.model_id || 'unknown'),
          Number(e.composite_score || 0),
          Number(e.accuracy_pct || 0),
          Number(e.format_pct || 0),
          Number(e.refusal_pct || 0),
          Math.max(0, Math.trunc(Number(e.avg_latency_ms) || 0)),
          Math.max(0, Math.trunc(Number(e.samples_count) || 0)),
          JSON.stringify(e.details || {}),
          createdAt,
          Math.trunc(nowMs)
        )
      }
    })
  }

  getModelLeaderboard({dateKey = null, limit = 20} = {}) {
    const targetDate = dateKey || this.db.prepare('SELECT MAX(date_key) AS d FROM jarvis_model_leaderboard').get()?.d || null
    if (!targetDate) {
      return {date_key: null, rankings: []}
    }
    const rows = this.db.prepare(`
      SELECT * FROM jarvis_model_leaderboard
      WHERE date_key = ?
      ORDER BY composite_score DESC, avg_latency_ms ASC
      LIMIT ?
    `).all(targetDate, Math.max(1, Math.min(50, Number(limit) || 20)))
    return {
      date_key: targetDate,
      rankings: rows.map(r => ({
        eval_id: r.eval_id,
        date_key: r.date_key,
        model_id: r.model_id,
        composite_score: r.composite_score,
        accuracy_pct: r.accuracy_pct,
        format_pct: r.format_pct,
        refusal_pct: r.refusal_pct,
        avg_latency_ms: r.avg_latency_ms,
        samples_count: r.samples_count,
        details: safeJsonParse(r.details_json, {}),
        created_at: r.created_at
      }))
    }
  }

  rebuildMorningDigest(dateKey, nowMs = this.nowFn()) {
    const rows = this.db.prepare(`
      SELECT * FROM jarvis_harvester_runs
      WHERE date_key = ? AND status IN ('succeeded', 'dry_run')
      ORDER BY created_at_ms ASC
    `).all(dateKey)

    const sections = rows.map(r => ({
      run_id: r.run_id,
      plugin_id: r.plugin_id,
      plugin_name: r.plugin_name,
      status: r.status,
      pool_label: r.pool_label,
      headline: r.headline,
      summary_markdown: r.summary_markdown,
      tokens: Number(r.input_tokens || 0) + Number(r.output_tokens || 0),
      created_at: r.created_at
    }))
    const totalTokens = sections.reduce((sum, s) => sum + s.tokens, 0)
    const title = `Jarvis 夜间临期算力晨报（${dateKey}）`
    const mdLines = [
      `# ${title}`,
      '',
      `> 共完成 **${sections.length}** 项夜间静默任务 · 消耗过期算力约 **${totalTokens.toLocaleString('en-US')} tokens** · 全部只读/隔离执行，无主分支写入。`,
      ''
    ]
    if (sections.length === 0) {
      mdLines.push('_今日暂无夜间收割产出。_')
    } else {
      for (const sec of sections) {
        mdLines.push(`## ${sec.plugin_name} — ${sec.headline}`)
        if (sec.summary_markdown) mdLines.push(sec.summary_markdown)
        mdLines.push('')
      }
    }
    const markdown = mdLines.join('\n').trim()
    const nowIso = utcIso(nowMs)
    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_harvester_digests (
          date_key, title, markdown, sections_json, total_runs, total_tokens,
          delivered, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(date_key) DO UPDATE SET
          title = excluded.title,
          markdown = excluded.markdown,
          sections_json = excluded.sections_json,
          total_runs = excluded.total_runs,
          total_tokens = excluded.total_tokens,
          updated_at = excluded.updated_at
      `).run(dateKey, title, markdown, JSON.stringify(sections), sections.length, totalTokens, nowIso, nowIso)
    })
    const digestObj = {
      date_key: dateKey,
      title,
      markdown,
      sections,
      total_runs: sections.length,
      total_tokens: totalTokens,
      delivered: false,
      updated_at: nowIso
    }
    if (this.consoleLedgerBridge && typeof this.consoleLedgerBridge.syncDigestRecord === 'function') {
      try {
        digestObj.hub_task_id = this.consoleLedgerBridge.syncDigestRecord(digestObj)
      } catch {}
    }
    return digestObj
  }

  getMorningDigest(dateKey = null) {
    const row = dateKey
      ? this.db.prepare('SELECT * FROM jarvis_harvester_digests WHERE date_key = ?').get(dateKey)
      : this.db.prepare('SELECT * FROM jarvis_harvester_digests ORDER BY date_key DESC LIMIT 1').get()
    if (!row) return null
    return {
      date_key: row.date_key,
      title: row.title,
      markdown: row.markdown,
      sections: safeJsonParse(row.sections_json, []),
      total_runs: row.total_runs,
      total_tokens: row.total_tokens,
      delivered: Boolean(row.delivered),
      created_at: row.created_at,
      updated_at: row.updated_at
    }
  }

  listRuns({dateKey = null, limit = 30} = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 30))
    const rows = dateKey
      ? this.db.prepare('SELECT * FROM jarvis_harvester_runs WHERE date_key = ? ORDER BY created_at_ms DESC LIMIT ?').all(dateKey, cap)
      : this.db.prepare('SELECT * FROM jarvis_harvester_runs ORDER BY created_at_ms DESC LIMIT ?').all(cap)
    return rows.map(r => ({
      run_id: r.run_id,
      date_key: r.date_key,
      plugin_id: r.plugin_id,
      plugin_name: r.plugin_name,
      pool_label: r.pool_label,
      status: r.status,
      headline: r.headline,
      summary_markdown: r.summary_markdown,
      result: safeJsonParse(r.result_json, {}),
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      duration_ms: r.duration_ms,
      created_at: r.created_at
    }))
  }

  getStatus({quotaEval = null, nowMs = this.nowFn()} = {}) {
    const cfg = this.getHarvesterPolicy()
    const eligiblePools = this.selectExpiringPools({quotaEval, cfg})
    const latestDigest = this.getMorningDigest()
    const leaderboard = this.getModelLeaderboard({limit: 10})
    const hubTaskIds = typeof this.consoleLedgerBridge?.getLatestHubTaskIdsByPlugin === 'function'
      ? this.consoleLedgerBridge.getLatestHubTaskIdsByPlugin()
      : {}
    const latestRunsByPlugin = {}
    const recentRows = this.db.prepare(`
      SELECT * FROM jarvis_harvester_runs
      ORDER BY created_at_ms DESC
      LIMIT 80
    `).all()
    for (const r of recentRows) {
      if (!latestRunsByPlugin[r.plugin_id]) {
        latestRunsByPlugin[r.plugin_id] = {
          run_id: r.run_id,
          date_key: r.date_key,
          plugin_id: r.plugin_id,
          status: r.status,
          headline: r.headline,
          tokens: Number(r.input_tokens || 0) + Number(r.output_tokens || 0),
          duration_ms: r.duration_ms,
          created_at: r.created_at,
          hub_task_id: hubTaskIds[r.plugin_id] || null
        }
      }
    }
    if (latestDigest) {
      latestRunsByPlugin.morning_digest = {
        run_id: `digest:${latestDigest.date_key}`,
        date_key: latestDigest.date_key,
        plugin_id: 'morning_digest',
        status: 'succeeded',
        headline: latestDigest.title,
        tokens: Number(latestDigest.total_tokens || 0),
        duration_ms: 0,
        created_at: latestDigest.updated_at || latestDigest.created_at,
        hub_task_id: hubTaskIds.morning_digest || null
      }
    }
    return {
      enabled: cfg.enabled,
      running: this._running,
      within_window: this.isWithinHarvestWindow(nowMs, cfg),
      quiet_hour_active: Boolean(this.personalPolicyStore?.isQuietHourNow?.(nowMs)),
      policy: cfg,
      eligible_pools: eligiblePools,
      plugins: this.listPlugins(),
      latest_runs_by_plugin: latestRunsByPlugin,
      latest_digest_date: latestDigest?.date_key || null,
      latest_digest_runs: latestDigest?.total_runs || 0,
      latest_digest_hub_task_id: hubTaskIds.morning_digest || null,
      leaderboard_date: leaderboard.date_key,
      top_model: leaderboard.rankings[0]?.model_id || null
    }
  }

  async runRandomOne({
    quotaEval = null,
    includeDisabled = false,
    preferUnrunToday = true,
    nowMs = this.nowFn(),
    randomFn = Math.random
  } = {}) {
    if (this._closed || this._running) {
      return {ok: false, skipped: true, reason: this._closed ? 'closed' : 'already_running', runs: []}
    }
    const cfg = this.getHarvesterPolicy()
    const allPlugins = [...this._plugins.values()]
    const enabledSet = new Set(cfg.enabled_plugins)
    let pool = includeDisabled
      ? allPlugins
      : allPlugins.filter(p => enabledSet.has(p.id))
    if (pool.length === 0) pool = allPlugins
    if (pool.length === 0) {
      return {ok: false, skipped: true, reason: 'no_plugins_registered', runs: []}
    }
    const dateKey = localDateKey(nowMs)
    if (preferUnrunToday) {
      const unrun = pool.filter(p => !this._hasRunToday(dateKey, p.id))
      if (unrun.length > 0) pool = unrun
    }
    const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(Number(randomFn()) * pool.length)))
    const picked = pool[idx]
    const out = await this.evaluateAndHarvest({
      quotaEval,
      dryRun: false,
      force: true,
      pluginIds: [picked.id],
      nowMs
    })
    return {
      ...out,
      picked_plugin_id: picked.id,
      picked_plugin_name: picked.name
    }
  }

  async evaluateAndHarvest({
    quotaEval = null,
    dryRun = false,
    force = false,
    pluginIds = null,
    nowMs = this.nowFn()
  } = {}) {
    if (this._closed || this._running) {
      return {ok: false, skipped: true, reason: this._closed ? 'closed' : 'already_running', runs: []}
    }
    const cfg = this.getHarvesterPolicy()
    if (!force && !cfg.enabled) {
      return {ok: true, skipped: true, reason: 'harvester_disabled', runs: []}
    }
    if (!force && !this.isWithinHarvestWindow(nowMs, cfg)) {
      return {ok: true, skipped: true, reason: 'outside_harvest_window', runs: []}
    }

    const eligiblePools = this.selectExpiringPools({quotaEval, cfg})
    if (!force && eligiblePools.length === 0) {
      return {ok: true, skipped: true, reason: 'no_expiring_idle_quota', runs: []}
    }

    const primaryPool = eligiblePools[0] || {
      provider: 'magpie',
      window: 'manual',
      pool_label: 'magpie/manual-force',
      remaining_pct: 100,
      hours_until_reset: 1
    }

    const requestedSet = Array.isArray(pluginIds) && pluginIds.length > 0
      ? new Set(pluginIds.map(String))
      : new Set(cfg.enabled_plugins)

    // Support direct on-demand invocation of direction #5 (morning_digest)
    if (requestedSet.size === 1 && requestedSet.has('morning_digest')) {
      const dateKey = localDateKey(nowMs)
      const digest = this.rebuildMorningDigest(dateKey, nowMs)
      return {
        ok: true,
        skipped: false,
        date_key: dateKey,
        pool: primaryPool,
        quiet_hour_suppressed_notify: Boolean(this.personalPolicyStore?.isQuietHourNow?.(nowMs)),
        runs: [],
        digest
      }
    }

    const orderedPlugins = [...this._plugins.values()]
      .filter(p => requestedSet.has(p.id))
      .sort((a, b) => a.priority - b.priority)

    const dateKey = localDateKey(nowMs)
    const runs = []
    let remainingBudgetPct = primaryPool.remaining_pct

    this._running = true
    try {
      for (const plugin of orderedPlugins) {
        if (!force && this._hasRunToday(dateKey, plugin.id)) {
          continue
        }
        // Hard Reserve Floor Guard: never drain quota below reserve_floor_pct (default 15%)
        if (!force && (remainingBudgetPct - plugin.estimatedCostPct) < cfg.reserve_floor_pct) {
          runs.push(this._recordRun({
            dateKey,
            plugin,
            poolLabel: primaryPool.pool_label,
            status: 'skipped',
            headline: `触及 ${cfg.reserve_floor_pct}% 安全保留底线，跳过`,
            summaryMarkdown: `- 当前估算剩余额度 ${remainingBudgetPct}%，执行本插件预计消耗 ${plugin.estimatedCostPct}%，为保护 ${cfg.reserve_floor_pct}% 底线已跳过。`,
            result: {reason: 'reserve_floor_protected', remaining_pct: remainingBudgetPct},
            nowMs
          }))
          continue
        }

        if (dryRun) {
          runs.push(this._recordRun({
            dateKey,
            plugin,
            poolLabel: primaryPool.pool_label,
            status: 'dry_run',
            headline: `[Dry-Run] 计划执行 ${plugin.name}`,
            summaryMarkdown: `- 目标临期池：\`${primaryPool.pool_label}\`（余量 ${primaryPool.remaining_pct}%，距重置 ${primaryPool.hours_until_reset}h）\n- 预计消耗：~${plugin.estimatedCostPct}%`,
            result: {dry_run: true, pool: primaryPool},
            nowMs
          }))
          remainingBudgetPct -= plugin.estimatedCostPct
          continue
        }

        const started = Date.now()
        try {
          const out = await plugin.run({
            dateKey,
            nowMs,
            pool: primaryPool,
            policy: cfg,
            homeDir: this.homeDir,
            llmClient: this.llmClient,
            jarvisLedger: this.jarvisLedger,
            hubLedger: this.hubLedger,
            memoryCandidateStore: this.memoryCandidateStore,
            assetInventoryFn: this.assetInventoryFn,
            getState: (k, fb = null) => this.getState(k, fb),
            setState: (k, v) => this.setState(k, v, nowMs),
            recordLeaderboardEntries: entries => this.recordLeaderboardEntries(dateKey, entries, nowMs)
          })
          const durationMs = Math.max(1, Date.now() - started)
          let summaryMd = out?.summary_markdown || ''
          const resultData = out?.data && typeof out.data === 'object' ? {...out.data} : {}

          // Decoupled post-hook #1: code_audit consensus -> Draft PR (when GitHub remote exists) + Console Issue Work Orders
          if (
            plugin.id === 'code_audit' &&
            out?.status !== 'skipped' &&
            Array.isArray(resultData.consensus) &&
            resultData.consensus.length > 0
          ) {
            const prUrlByRepo = new Map()
            if (cfg.auto_open_pr && this.prPublisher) {
              try {
                const prResults = await this.prPublisher.publishFromCodeAuditData({
                  auditData: resultData,
                  dateKey,
                  minSeverity: cfg.pr_min_severity,
                  draft: cfg.pr_draft
                })
                resultData.published_prs = prResults
                for (const p of prResults) {
                  if (p.repo && p.pr_url) prUrlByRepo.set(p.repo, p.pr_url)
                }
                const prLines = [
                  ...prResults.filter(p => p.created && p.pr_url).map(p => `- 🚀 已自动创建 GitHub ${cfg.pr_draft ? 'Draft ' : ''}PR（\`${p.repo}\`）：${p.pr_url}`),
                  ...prResults.filter(p => p.reason === 'pr_already_open' && p.pr_url).map(p => `- ℹ️ 已有同指纹 Open PR（\`${p.repo}\`）：${p.pr_url}`)
                ]
                if (prLines.length > 0) summaryMd = `${summaryMd}\n${prLines.join('\n')}`.trim()
              } catch (prErr) {
                resultData.published_prs_error = String(prErr?.message || prErr)
              }
            }
            if (cfg.auto_create_work_order && this.consoleLedgerBridge?.createIssueWorkOrders) {
              try {
                const orders = []
                for (const repoRep of (Array.isArray(resultData.repos) ? resultData.repos : [])) {
                  if (!Array.isArray(repoRep.consensus) || repoRep.consensus.length === 0) continue
                  const created = this.consoleLedgerBridge.createIssueWorkOrders({
                    repoPath: repoRep.repo,
                    dateKey,
                    sourceKind: 'code_audit',
                    items: repoRep.consensus,
                    prUrl: prUrlByRepo.get(repoRep.repo) || null,
                    homeDir: this.homeDir
                  })
                  orders.push(...created)
                }
                resultData.created_work_orders = orders
                const newCount = orders.filter(o => o.created).length
                if (newCount > 0) {
                  summaryMd = `${summaryMd}\n- 📋 已在控制台自动创建 **${newCount}** 条可派单双盲修复工单。`.trim()
                }
              } catch (woErr) {
                resultData.work_orders_error = String(woErr?.message || woErr)
              }
            }
          }

          // Decoupled post-hook #2: ux_evolution proposals -> structured 4-section GitHub Draft PR
          if (
            plugin.id === 'ux_evolution' &&
            out?.status !== 'skipped' &&
            Array.isArray(resultData.proposals) &&
            resultData.proposals.length > 0 &&
            cfg.auto_open_pr &&
            this.prPublisher?.publishFromUxEvolutionData
          ) {
            try {
              const prResults = await this.prPublisher.publishFromUxEvolutionData({
                uxData: resultData,
                dateKey,
                draft: cfg.pr_draft
              })
              resultData.published_prs = prResults
              const prLines = [
                ...prResults.filter(p => p.created && p.pr_url).map(p => `- 🚀 已自动创建 4 段式自进化 ${cfg.pr_draft ? 'Draft ' : ''}PR（\`${p.repo}\`）：${p.pr_url}`),
                ...prResults.filter(p => p.reason === 'pr_already_open' && p.pr_url).map(p => `- ℹ️ 已有同指纹自进化 PR（\`${p.repo}\`）：${p.pr_url}`)
              ]
              if (prLines.length > 0) summaryMd = `${summaryMd}\n${prLines.join('\n')}`.trim()
            } catch (prErr) {
              resultData.published_prs_error = String(prErr?.message || prErr)
            }
          }

          const rec = this._recordRun({
            dateKey,
            plugin,
            poolLabel: primaryPool.pool_label,
            status: out?.status === 'skipped' ? 'skipped' : 'succeeded',
            headline: out?.headline || `${plugin.name} 已完成`,
            summaryMarkdown: summaryMd,
            result: resultData,
            inputTokens: out?.input_tokens || 0,
            outputTokens: out?.output_tokens || 0,
            durationMs,
            nowMs
          })
          runs.push(rec)
          if (rec.status === 'succeeded') {
            remainingBudgetPct = Math.max(0, remainingBudgetPct - plugin.estimatedCostPct)
          }
        } catch (err) {
          const durationMs = Math.max(1, Date.now() - started)
          runs.push(this._recordRun({
            dateKey,
            plugin,
            poolLabel: primaryPool.pool_label,
            status: 'failed',
            headline: `${plugin.name} 执行异常（已隔离不中断其余插件）`,
            summaryMarkdown: `- 错误：\`${String(err?.message || err).slice(0, 200)}\``,
            result: {error: String(err?.message || err)},
            durationMs,
            nowMs
          }))
        }
      }

      const digest = runs.some(r => r.status === 'succeeded' || r.status === 'dry_run')
        ? this.rebuildMorningDigest(dateKey, nowMs)
        : this.getMorningDigest(dateKey)

      const quietNow = Boolean(this.personalPolicyStore?.isQuietHourNow?.(nowMs))
      if (digest && !quietNow && !dryRun && this.onMorningDigestReady) {
        try {
          this.onMorningDigestReady(digest)
        } catch {}
      }

      return {
        ok: true,
        skipped: false,
        date_key: dateKey,
        pool: primaryPool,
        quiet_hour_suppressed_notify: quietNow,
        runs,
        digest
      }
    } finally {
      this._running = false
    }
  }

  /**
   * Non-blocking hook intended to be called from ButlerDaemon.tick().
   * Respects quiet hours for alerts while silently harvesting during configured night window.
   */
  maybeRunScheduledTick({quotaEval = null, nowMs = this.nowFn()} = {}) {
    if (this._closed || this._running) return false
    const cfg = this.getHarvesterPolicy()
    if (!cfg.enabled) return false
    if (!this.isWithinHarvestWindow(nowMs, cfg)) return false
    const pools = this.selectExpiringPools({quotaEval, cfg})
    if (pools.length === 0) return false
    const dateKey = localDateKey(nowMs)
    const hasPendingPlugin = cfg.enabled_plugins.some(id => this._plugins.has(id) && !this._hasRunToday(dateKey, id))
    if (!hasPendingPlugin) return false
    void this.evaluateAndHarvest({quotaEval, dryRun: false, force: false, nowMs}).catch(() => {})
    return true
  }
}
