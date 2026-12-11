export const DEFAULT_SAMPLE_INTERVAL_MS = 300_000
export const DEFAULT_RETENTION_DAYS = 8

const HOUR_MS = 3600 * 1000
const DAY_MS = 24 * HOUR_MS
const FORTY_EIGHT_HOURS_MS = 48 * HOUR_MS
const FAR_FUTURE_MS = Date.parse('9000-01-01T00:00:00.000Z')
const RESET_JUMP_PCT = 2.0
const RESET_AT_SHIFT_MS = 15 * 60 * 1000

const VALID_WINDOW_KINDS = new Set(['5h', '7d', '24h', 'daily', 'monthly', 'other'])

function resolveDb(dbOrLedger) {
  const db = dbOrLedger?.db || dbOrLedger
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('ensureQuotaSamplesSchema / QuotaSampleStore 需要有效的 SQLite 数据库或 Ledger 实例')
  }
  return db
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function toIsoOrNull(value) {
  const ms = parseIsoMs(value)
  return ms !== null ? new Date(ms).toISOString() : null
}

function clampPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const clamped = Math.max(0, Math.min(100, value))
  return Math.round(clamped * 100) / 100
}

function safeParseJson(raw) {
  if (typeof raw !== 'string' || !raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function slugifyToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
}

function classifyWindowKind(win, { allowNonCore = false } = {}) {
  const explicit = typeof win?.window_kind === 'string' ? win.window_kind.trim().toLowerCase() : ''
  if (explicit && VALID_WINDOW_KINDS.has(explicit)) return explicit

  const dur = typeof win?.duration_seconds === 'number' && Number.isFinite(win.duration_seconds)
    ? win.duration_seconds
    : null
  if (dur !== null) {
    if (dur >= 4 * 3600 && dur <= 6 * 3600) return '5h'
    if (dur >= 6 * 86400 && dur <= 8 * 86400) return '7d'
    if (allowNonCore) {
      if (dur >= 20 * 3600 && dur <= 28 * 3600) return '24h'
      if (dur >= 27 * 86400 && dur <= 32 * 86400) return 'monthly'
    }
  }

  const name = typeof win?.name === 'string' ? win.name.trim() : ''
  if (name) {
    if (/(?:^|[\s·_-])5\s*(?:hours?|hrs?|h)\b/i.test(name) || /5\s*小时/.test(name)) return '5h'
    if (/(?:^|[\s·_-])(?:7\s*(?:days?|d)|1\s*(?:weeks?|w)|weekly)\b/i.test(name) || /7\s*天|周池|每周/.test(name)) return '7d'
    if (allowNonCore) {
      if (/\b24\s*(?:hours?|hrs?|h)\b/i.test(name)) return '24h'
      if (/\bdaily\b|日池|每日/i.test(name)) return 'daily'
      if (/\b(?:30\s*(?:days?|d)|monthly)\b|月池|每月/i.test(name)) return 'monthly'
    }
  }
  return null
}

function extractWindowRemainingPct(win) {
  if (!win || typeof win !== 'object') return null
  if (typeof win.remaining_pct === 'number' && Number.isFinite(win.remaining_pct)) {
    return clampPct(win.remaining_pct)
  }
  if (typeof win.used === 'number' && Number.isFinite(win.used) && win.used >= 0 && win.used <= 100) {
    return clampPct(100 - win.used)
  }
  if (typeof win.limit === 'number' && Number.isFinite(win.limit) && win.limit > 0) {
    const usedAmt = typeof win.used_amount === 'number' ? win.used_amount
      : (typeof win.amount === 'number' ? win.amount : null)
    if (usedAmt !== null && Number.isFinite(usedAmt) && usedAmt >= 0) {
      return clampPct(100 - (100 * usedAmt) / win.limit)
    }
  }
  return null
}

function subPoolSuffix(provider, windowName) {
  const name = String(windowName || '').trim()
  if (!name) return ''
  if (provider === 'antigravity' || /^Gemini\s*·/i.test(name) || /^Claude\b/i.test(name)) {
    if (/^Gemini\s*·/i.test(name)) return 'gemini'
    if (/^Claude\b/i.test(name)) return 'claude'
  }
  return ''
}

function extractExpiringBatches48h(row, nowMs) {
  const out = []
  const batches = Array.isArray(row?.expiring_batches) ? row.expiring_batches : []
  for (const b of batches) {
    const expMs = parseIsoMs(b?.expires_at_utc)
    if (expMs === null || expMs <= nowMs || expMs - nowMs > FORTY_EIGHT_HOURS_MS) continue
    if (b.remaining_amount !== undefined && b.remaining_amount !== null && Number(b.remaining_amount) <= 0) continue
    out.push({
      batch_name: String(b.name || row.name || row.provider || 'expiring_batch'),
      expires_at_utc: new Date(expMs).toISOString(),
      remaining_amount: typeof b.remaining_amount === 'number' && Number.isFinite(b.remaining_amount) ? b.remaining_amount : null,
      unit: typeof b.unit === 'string' && b.unit ? b.unit : null
    })
  }

  if (row?.tier_group !== 'paid' && typeof row?.active_until_utc === 'string') {
    const untilMs = parseIsoMs(row.active_until_utc)
    if (untilMs !== null && untilMs < FAR_FUTURE_MS && untilMs > nowMs && untilMs - nowMs <= FORTY_EIGHT_HOURS_MS) {
      out.push({
        batch_name: String(row.plan || row.name || row.provider || 'plan'),
        expires_at_utc: new Date(untilMs).toISOString(),
        remaining_amount: null,
        unit: null
      })
    }
  }

  if (out.length === 0 && row?.expiring_48h === true) {
    const explicitExp = parseIsoMs(row.expires_at_utc) ?? parseIsoMs(row.expiry_at_utc) ?? parseIsoMs(row.active_until_utc)
    const expMs = (explicitExp !== null && explicitExp > nowMs && explicitExp - nowMs <= FORTY_EIGHT_HOURS_MS)
      ? explicitExp
      : nowMs + FORTY_EIGHT_HOURS_MS
    out.push({
      batch_name: String(row.batch_name || row.name || row.provider || 'expiring_48h'),
      expires_at_utc: new Date(expMs).toISOString(),
      remaining_amount: null,
      unit: null
    })
  }

  return out
}

export function extractQuotaSampleRows(quotasPayload, nowMs = Date.now()) {
  if (!quotasPayload || typeof quotasPayload !== 'object') return []
  const rawRows = Array.isArray(quotasPayload)
    ? quotasPayload
    : (Array.isArray(quotasPayload.rows)
      ? quotasPayload.rows
      : (Array.isArray(quotasPayload.quotas?.rows)
        ? quotasPayload.quotas.rows
        : (Array.isArray(quotasPayload.data) ? quotasPayload.data : [])))

  const records = []
  const seenKeys = new Set()

  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue
    const provider = typeof row.provider === 'string' ? row.provider.trim() : ''
    if (!provider) continue

    const baseAccountKey = [row.account_key, row.account_id, row.account, row.user]
      .find(v => typeof v === 'string' && v.trim())?.trim() || 'default'

    const expiringBatches = extractExpiringBatches48h(row, nowMs)
    const hasExpiring48h = expiringBatches.length > 0 ? 1 : 0
    const windows = Array.isArray(row.windows) ? row.windows : []

    let emittedForRow = 0
    for (const win of windows) {
      if (!win || typeof win !== 'object') continue
      if (win.pool === 'reference') continue
      if (typeof win.name === 'string' && /^Image generation$/i.test(win.name.trim())) continue

      const kind = classifyWindowKind(win, { allowNonCore: false })
      if (!kind) continue

      const remainingPct = extractWindowRemainingPct(win)
      if (remainingPct === null && !hasExpiring48h) continue

      const suffix = subPoolSuffix(provider, win.name)
      let accountKey = suffix ? `${baseAccountKey}:${suffix}` : baseAccountKey
      let dedupeKey = `${provider}\0${accountKey}\0${kind}`
      if (seenKeys.has(dedupeKey)) {
        const extraSlug = slugifyToken(win.name) || String(emittedForRow + 1)
        accountKey = `${baseAccountKey}:${extraSlug}`
        dedupeKey = `${provider}\0${accountKey}\0${kind}`
        if (seenKeys.has(dedupeKey)) continue
      }
      seenKeys.add(dedupeKey)

      const resetsAtUtc = toIsoOrNull(win.resets_at_utc || win.resetsAt || null)
      const meta = {}
      if (typeof win.name === 'string' && win.name.trim()) meta.window_name = win.name.trim()
      if (typeof row.plan === 'string' && row.plan.trim()) meta.plan = row.plan.trim()
      if (typeof row.account === 'string' && row.account.trim()) meta.account = row.account.trim()
      if (typeof row.availability === 'string' && row.availability.trim()) meta.availability = row.availability.trim()
      if (expiringBatches.length > 0) meta.expiring_batches_48h = expiringBatches

      records.push({
        provider,
        account_key: accountKey,
        window_kind: kind,
        remaining_pct: remainingPct,
        resets_at_utc: resetsAtUtc,
        expiring_48h: hasExpiring48h,
        meta_json: Object.keys(meta).length > 0 ? JSON.stringify(meta) : null
      })
      emittedForRow++
    }

    // Preserve 48h expiring packs on providers that have no 5h/7d windows (e.g. trial/daily credits)
    if (emittedForRow === 0 && hasExpiring48h) {
      const primaryWin = windows.find(w => w && w.pool !== 'reference' && extractWindowRemainingPct(w) !== null) || windows[0] || null
      const fallbackKind = primaryWin ? (classifyWindowKind(primaryWin, { allowNonCore: true }) || 'other') : 'other'
      const remainingPct = primaryWin ? extractWindowRemainingPct(primaryWin) : null
      const earliestExp = [...expiringBatches].sort((a, b) => a.expires_at_utc.localeCompare(b.expires_at_utc))[0]
      const dedupeKey = `${provider}\0${baseAccountKey}\0${fallbackKind}`
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey)
        const meta = { expiring_batches_48h: expiringBatches }
        if (typeof row.plan === 'string' && row.plan.trim()) meta.plan = row.plan.trim()
        if (typeof row.name === 'string' && row.name.trim()) meta.name = row.name.trim()
        records.push({
          provider,
          account_key: baseAccountKey,
          window_kind: fallbackKind,
          remaining_pct: remainingPct,
          resets_at_utc: earliestExp?.expires_at_utc || null,
          expiring_48h: 1,
          meta_json: JSON.stringify(meta)
        })
      }
    }
  }

  // Also support top-level expiring_48h array if caller passes pre-extracted entries directly
  if (Array.isArray(quotasPayload.expiring_48h)) {
    for (const item of quotasPayload.expiring_48h) {
      if (!item || typeof item !== 'object') continue
      const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
      const expMs = parseIsoMs(item.expires_at_utc)
      if (!provider || expMs === null || expMs <= nowMs || expMs - nowMs > FORTY_EIGHT_HOURS_MS) continue
      const accountKey = typeof item.account_key === 'string' && item.account_key.trim() ? item.account_key.trim() : 'default'
      const kind = typeof item.window_kind === 'string' && VALID_WINDOW_KINDS.has(item.window_kind) ? item.window_kind : 'other'
      const dedupeKey = `${provider}\0${accountKey}\0${kind}`
      if (seenKeys.has(dedupeKey)) continue
      seenKeys.add(dedupeKey)
      const expIso = new Date(expMs).toISOString()
      records.push({
        provider,
        account_key: accountKey,
        window_kind: kind,
        remaining_pct: clampPct(item.remaining_pct),
        resets_at_utc: expIso,
        expiring_48h: 1,
        meta_json: JSON.stringify({
          expiring_batches_48h: [{
            batch_name: String(item.batch_name || item.name || provider),
            expires_at_utc: expIso,
            remaining_amount: typeof item.remaining_amount === 'number' ? item.remaining_amount : null,
            unit: typeof item.unit === 'string' ? item.unit : null
          }]
        })
      })
    }
  }

  return records
}

export function computeSeriesSlope(points = []) {
  const numPts = points.filter(p => typeof p?.remaining_pct === 'number' && Number.isFinite(p.remaining_pct))
  if (numPts.length === 0) {
    return {
      current_pct: null,
      pct_per_hour: null,
      estimated_hours_to_20pct: null,
      sample_count: 0,
      reset_detected: false
    }
  }

  let segStart = 0
  let resetDetected = false
  for (let i = numPts.length - 1; i >= 1; i--) {
    const prev = numPts[i - 1]
    const curr = numPts[i]
    const pctJumpUp = (curr.remaining_pct - prev.remaining_pct) > RESET_JUMP_PCT
    let resetAtShifted = false
    const prevResetMs = parseIsoMs(prev.resets_at_utc)
    const currResetMs = parseIsoMs(curr.resets_at_utc)
    // Only treat a resets_at_utc shift as a window reset when remaining_pct did not drop
    // (prevents false reset splits on rolling/sliding windows whose reset time drifts during monotonic burn).
    if (curr.remaining_pct >= prev.remaining_pct) {
      if (prevResetMs !== null && currResetMs !== null) {
        if ((currResetMs - prevResetMs) > RESET_AT_SHIFT_MS) {
          resetAtShifted = true
        } else if (prevResetMs <= curr.sampled_ms && currResetMs > curr.sampled_ms) {
          resetAtShifted = true
        }
      } else if (prevResetMs !== null && currResetMs === null) {
        if (prevResetMs <= curr.sampled_ms) {
          resetAtShifted = true
        }
      }
    }
    if (pctJumpUp || resetAtShifted) {
      segStart = i
      resetDetected = true
      break
    }
  }

  const segment = numPts.slice(segStart)
  const currentPct = clampPct(segment[segment.length - 1].remaining_pct)
  let pctPerHour = 0

  if (segment.length >= 2) {
    const t0 = segment[0].sampled_ms
    const spanMs = segment[segment.length - 1].sampled_ms - t0
    if (spanMs > 0) {
      let sumT = 0
      let sumY = 0
      for (const p of segment) {
        sumT += (p.sampled_ms - t0) / HOUR_MS
        sumY += p.remaining_pct
      }
      const meanT = sumT / segment.length
      const meanY = sumY / segment.length
      let num = 0
      let den = 0
      for (const p of segment) {
        const dt = (p.sampled_ms - t0) / HOUR_MS - meanT
        const dy = p.remaining_pct - meanY
        num += dt * dy
        den += dt * dt
      }
      // Positive burn rate (% consumed per hour); upward reset jumps never yield negative slope.
      const rawBurn = den > 0 ? -(num / den) : 0
      pctPerHour = rawBurn > 0 ? Math.round(rawBurn * 10000) / 10000 : 0
    }
  }

  let estimatedHoursTo20 = null
  if (currentPct !== null) {
    if (currentPct <= 20) estimatedHoursTo20 = 0
    else if (pctPerHour > 0) estimatedHoursTo20 = Math.round(((currentPct - 20) / pctPerHour) * 100) / 100
  }

  return {
    current_pct: currentPct,
    pct_per_hour: pctPerHour,
    estimated_hours_to_20pct: estimatedHoursTo20,
    sample_count: segment.length,
    reset_detected: resetDetected
  }
}

export function ensureQuotaSamplesSchema(dbOrLedger) {
  const db = resolveDb(dbOrLedger)
  db.exec(`
    CREATE TABLE IF NOT EXISTS quota_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sampled_at TEXT NOT NULL,
      sampled_ms INTEGER NOT NULL,
      provider TEXT NOT NULL,
      account_key TEXT NOT NULL,
      window_kind TEXT NOT NULL,
      remaining_pct REAL,
      resets_at_utc TEXT,
      expiring_48h INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT
    );
    CREATE INDEX IF NOT EXISTS quota_samples_time_idx ON quota_samples(sampled_ms DESC);
    CREATE INDEX IF NOT EXISTS quota_samples_series_idx ON quota_samples(provider, account_key, window_kind, sampled_ms DESC);
  `)
  return db
}

export class QuotaSampleStore {
  constructor(ledger, {
    sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
    retentionDays = DEFAULT_RETENTION_DAYS,
    nowFn = () => Date.now(),
    onError = null
  } = {}) {
    this.ledger = ledger
    this.db = ensureQuotaSamplesSchema(ledger)
    this.sampleIntervalMs = Number.isFinite(Number(sampleIntervalMs)) && Number(sampleIntervalMs) >= 0
      ? Number(sampleIntervalMs)
      : DEFAULT_SAMPLE_INTERVAL_MS
    this.retentionDays = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0
      ? Number(retentionDays)
      : DEFAULT_RETENTION_DAYS
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()
    this.onError = typeof onError === 'function' ? onError : null

    this._runIsolatedWrite = typeof ledger?.recordHeartbeatOnlyWrite === 'function'
      ? fn => ledger.recordHeartbeatOnlyWrite(fn)
      : (typeof this.db?._recordHeartbeatOnlyWrite === 'function'
        ? fn => this.db._recordHeartbeatOnlyWrite(fn)
        : fn => fn())

    this._stmtInsert = this.db.prepare(`
      INSERT INTO quota_samples(
        sampled_at, sampled_ms, provider, account_key, window_kind,
        remaining_pct, resets_at_utc, expiring_48h, meta_json
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this._stmtPrune = this.db.prepare('DELETE FROM quota_samples WHERE sampled_ms < ?')
    this._stmtQueryAll = this.db.prepare(`
      SELECT id, sampled_at, sampled_ms, provider, account_key, window_kind,
             remaining_pct, resets_at_utc, expiring_48h, meta_json
      FROM quota_samples
      WHERE sampled_ms >= ? AND sampled_ms <= ?
      ORDER BY sampled_ms ASC, id ASC
    `)
    this._stmtQueryByProvider = this.db.prepare(`
      SELECT id, sampled_at, sampled_ms, provider, account_key, window_kind,
             remaining_pct, resets_at_utc, expiring_48h, meta_json
      FROM quota_samples
      WHERE provider = ? AND sampled_ms >= ? AND sampled_ms <= ?
      ORDER BY sampled_ms ASC, id ASC
    `)

    const latest = this.db.prepare('SELECT MAX(sampled_ms) AS m FROM quota_samples').get()
    this._lastSampledMs = typeof latest?.m === 'number' && Number.isFinite(latest.m) ? latest.m : null
    this._queryMemo = null
    this._timer = null
    this._stopped = false
  }

  recordSnapshot(quotasPayload, { nowMs = this.nowFn(), force = false } = {}) {
    const tsMs = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
    if (!force && this._lastSampledMs !== null && tsMs >= this._lastSampledMs && (tsMs - this._lastSampledMs) < this.sampleIntervalMs) {
      return {
        recorded: false,
        throttled: true,
        inserted: 0,
        pruned: 0,
        sampled_at: null,
        sampled_ms: tsMs
      }
    }

    const records = extractQuotaSampleRows(quotasPayload, tsMs)
    if (records.length === 0 && !force) {
      return {
        recorded: false,
        throttled: false,
        inserted: 0,
        pruned: 0,
        sampled_at: null,
        sampled_ms: tsMs
      }
    }

    const sampledAt = new Date(tsMs).toISOString()
    const cutoffMs = tsMs - Math.floor(this.retentionDays * DAY_MS)
    let inserted = 0
    let pruned = 0

    // Strictly isolate both INSERT and >retentionDays DELETE inside ledger.recordHeartbeatOnlyWrite
    // so sampling writes NEVER advance ledger.dbStamp() or invalidate viewsMemo / dashboardCache.
    this._runIsolatedWrite(() => {
      this.db.exec('SAVEPOINT quota_samples_write')
      try {
        for (const r of records) {
          this._stmtInsert.run(
            sampledAt,
            tsMs,
            r.provider,
            r.account_key,
            r.window_kind,
            r.remaining_pct,
            r.resets_at_utc,
            r.expiring_48h,
            r.meta_json
          )
          inserted++
        }
        const delInfo = this._stmtPrune.run(cutoffMs)
        pruned = Number(delInfo?.changes || 0)
        this.db.exec('RELEASE SAVEPOINT quota_samples_write')
      } catch (err) {
        try { this.db.exec('ROLLBACK TO SAVEPOINT quota_samples_write') } catch {}
        try { this.db.exec('RELEASE SAVEPOINT quota_samples_write') } catch {}
        throw err
      }
    })

    if (inserted > 0 || pruned > 0) {
      if (inserted > 0) {
        this._lastSampledMs = this._lastSampledMs === null ? tsMs : Math.max(this._lastSampledMs, tsMs)
      }
      this._queryMemo = null
    }

    return {
      recorded: inserted > 0,
      throttled: false,
      inserted,
      pruned,
      sampled_at: inserted > 0 ? sampledAt : null,
      sampled_ms: tsMs
    }
  }

  querySamples({ days = 7, provider = null, accountKey = null, windowKind = null, nowMs = this.nowFn() } = {}) {
    const cleanDays = Number.isFinite(Number(days)) && Number(days) > 0
      ? Math.min(30, Number(days))
      : 7
    const tsNow = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
    const sinceMs = tsNow - Math.floor(cleanDays * DAY_MS)
    const provFilter = typeof provider === 'string' && provider.trim() ? provider.trim() : null
    const acctFilter = typeof accountKey === 'string' && accountKey.trim() ? accountKey.trim() : null
    const winFilter = typeof windowKind === 'string' && windowKind.trim() ? windowKind.trim() : null

    if (!provFilter && !acctFilter && !winFilter) {
      const memoKey = `${this._lastSampledMs ?? 'none'}:${cleanDays}:${Math.floor(tsNow / 30000)}`
      if (this._queryMemo && this._queryMemo.key === memoKey) {
        return this._queryMemo.value
      }
    }

    let filteredRows
    if (acctFilter || winFilter) {
      const clauses = ['sampled_ms >= ? AND sampled_ms <= ?']
      const params = [sinceMs, tsNow]
      if (provFilter) { clauses.push('provider = ?'); params.push(provFilter) }
      if (acctFilter) { clauses.push('account_key = ?'); params.push(acctFilter) }
      if (winFilter) { clauses.push('window_kind = ?'); params.push(winFilter) }
      filteredRows = this.db.prepare(`
        SELECT id, sampled_at, sampled_ms, provider, account_key, window_kind,
               remaining_pct, resets_at_utc, expiring_48h, meta_json
        FROM quota_samples
        WHERE ${clauses.join(' AND ')}
        ORDER BY sampled_ms ASC, id ASC
      `).all(...params)
    } else {
      filteredRows = provFilter
        ? this._stmtQueryByProvider.all(provFilter, sinceMs, tsNow)
        : this._stmtQueryAll.all(sinceMs, tsNow)
    }

    const samples = []
    const seriesMap = new Map()
    const latestByAccount = new Map()

    for (const row of filteredRows) {
      const expBool = Boolean(row.expiring_48h)
      const remPct = typeof row.remaining_pct === 'number' && Number.isFinite(row.remaining_pct) ? row.remaining_pct : null
      const sampleItem = {
        id: Number(row.id),
        sampled_at: row.sampled_at,
        sampled_ms: Number(row.sampled_ms),
        provider: row.provider,
        account_key: row.account_key,
        window_kind: row.window_kind,
        remaining_pct: remPct,
        resets_at_utc: row.resets_at_utc || null,
        expiring_48h: expBool
      }
      samples.push(sampleItem)

      const sKey = `${row.provider}\0${row.account_key}\0${row.window_kind}`
      let entry = seriesMap.get(sKey)
      if (!entry) {
        entry = {
          provider: row.provider,
          account_key: row.account_key,
          window_kind: row.window_kind,
          points: []
        }
        seriesMap.set(sKey, entry)
      }
      entry.points.push({
        sampled_at: sampleItem.sampled_at,
        sampled_ms: sampleItem.sampled_ms,
        remaining_pct: sampleItem.remaining_pct,
        resets_at_utc: sampleItem.resets_at_utc,
        expiring_48h: sampleItem.expiring_48h
      })

      // Track latest snapshot timestamp per (provider, account_key) for live 48h expiring extraction
      const acctKey = `${row.provider}\0${row.account_key}`
      const prevLatest = latestByAccount.get(acctKey)
      if (!prevLatest || sampleItem.sampled_ms > prevLatest.sampled_ms) {
        latestByAccount.set(acctKey, { sampled_ms: sampleItem.sampled_ms, rows: [row] })
      } else if (sampleItem.sampled_ms === prevLatest.sampled_ms) {
        prevLatest.rows.push(row)
      }
    }

    const series = [...seriesMap.values()].sort((a, b) =>
      a.provider.localeCompare(b.provider) ||
      a.account_key.localeCompare(b.account_key) ||
      a.window_kind.localeCompare(b.window_kind)
    )

    const slopes = series.map(s => ({
      provider: s.provider,
      account_key: s.account_key,
      window_kind: s.window_kind,
      ...computeSeriesSlope(s.points)
    }))

    const expiringMap = new Map()
    for (const latest of latestByAccount.values()) {
      for (const row of latest.rows) {
        if (!row.expiring_48h) continue
        const meta = safeParseJson(row.meta_json)
        const batches = Array.isArray(meta?.expiring_batches_48h) ? meta.expiring_batches_48h : []
        const remPct = typeof row.remaining_pct === 'number' && Number.isFinite(row.remaining_pct) ? row.remaining_pct : null
        if (batches.length > 0) {
          for (const b of batches) {
            const expMs = parseIsoMs(b?.expires_at_utc)
            if (expMs === null || expMs <= tsNow || expMs - tsNow > FORTY_EIGHT_HOURS_MS) continue
            const expIso = new Date(expMs).toISOString()
            const hoursRemaining = Math.round(((expMs - tsNow) / HOUR_MS) * 100) / 100
            const batchName = String(b.batch_name || b.name || row.provider)
            const dedupeKey = `${row.provider}\0${row.account_key}\0${batchName}\0${expIso}`
            if (!expiringMap.has(dedupeKey)) {
              expiringMap.set(dedupeKey, {
                provider: row.provider,
                account_key: row.account_key,
                window_kind: row.window_kind,
                remaining_pct: remPct,
                expires_at_utc: expIso,
                hours_remaining: hoursRemaining,
                batch_name: batchName,
                recommended_action: hoursRemaining <= 24 ? 'urgent_consume' : 'prioritize_consume'
              })
            }
          }
        } else {
          const fallbackExpMs = parseIsoMs(row.resets_at_utc) ?? (Number(row.sampled_ms) + FORTY_EIGHT_HOURS_MS)
          if (fallbackExpMs > tsNow && fallbackExpMs - tsNow <= FORTY_EIGHT_HOURS_MS) {
            const expIso = new Date(fallbackExpMs).toISOString()
            const hoursRemaining = Math.round(((fallbackExpMs - tsNow) / HOUR_MS) * 100) / 100
            const dedupeKey = `${row.provider}\0${row.account_key}\0\0${expIso}`
            if (!expiringMap.has(dedupeKey)) {
              expiringMap.set(dedupeKey, {
                provider: row.provider,
                account_key: row.account_key,
                window_kind: row.window_kind,
                remaining_pct: remPct,
                expires_at_utc: expIso,
                hours_remaining: hoursRemaining,
                batch_name: row.provider,
                recommended_action: hoursRemaining <= 24 ? 'urgent_consume' : 'prioritize_consume'
              })
            }
          }
        }
      }
    }

    const expiring_48h = [...expiringMap.values()].sort((a, b) =>
      a.hours_remaining - b.hours_remaining ||
      a.provider.localeCompare(b.provider) ||
      a.account_key.localeCompare(b.account_key)
    )

    const out = {
      days: cleanDays,
      samples,
      series,
      slopes,
      expiring_48h
    }
    if (!provFilter && !acctFilter && !winFilter) {
      this._queryMemo = {
        key: `${this._lastSampledMs ?? 'none'}:${cleanDays}:${Math.floor(tsNow / 30000)}`,
        value: out
      }
    }
    return out
  }

  start(getQuotasFn, { immediate = true } = {}) {
    if (typeof getQuotasFn !== 'function') {
      throw new TypeError('QuotaSampleStore.start 需要 getQuotasFn 回调函数')
    }
    this.stop()
    this._stopped = false

    const tick = () => {
      if (this._stopped) return
      try {
        const res = getQuotasFn()
        if (res && typeof res.then === 'function') {
          res.then(payload => {
            if (this._stopped) return
            try {
              if (payload) this.recordSnapshot(payload, { nowMs: this.nowFn() })
            } catch (err) {
              this.onError?.(err)
            }
          }).catch(err => {
            this.onError?.(err)
          })
        } else if (res) {
          this.recordSnapshot(res, { nowMs: this.nowFn() })
        }
      } catch (err) {
        this.onError?.(err)
      }
    }

    if (immediate) tick()

    const intervalMs = Math.max(10, this.sampleIntervalMs || DEFAULT_SAMPLE_INTERVAL_MS)
    this._timer = setInterval(tick, intervalMs)
    this._timer.unref?.()
    return this
  }

  stop() {
    this._stopped = true
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }
}
