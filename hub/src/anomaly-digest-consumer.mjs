import {createHash, randomUUID} from 'node:crypto'

export const DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY = Object.freeze({
  enabled: false,
  dryRun: false,
  intervalSeconds: 300,
  minIntervalSeconds: 600,
  maxPerHour: 6,
  maxPerDay: 24,
  retryBackoffSeconds: 120,
  maxItemsPerSection: 5
})

const MAX_SECONDS = 24 * 3600
const DEFAULT_MAX_MESSAGE_LENGTH = 3800

function resolveDb(dbOrLedger) {
  const db = dbOrLedger?.db || dbOrLedger
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('AnomalyDigestConsumer 需要有效的 SQLite 数据库或 Ledger 实例')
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

function clampInt(val, fallback, min, max) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function toIso(ms) {
  return new Date(ms).toISOString()
}

function formatEast8(ms) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} (UTC+8)`
}

function severityZh(sev) {
  if (sev === 'critical') return '严重'
  if (sev === 'warning') return '告警'
  if (sev === 'info') return '提示'
  return '正常'
}

export function resolveAnomalyDigestNotifyPolicy(policyOrSection = null, cfg = null) {
  let raw = null
  if (policyOrSection && typeof policyOrSection === 'object') {
    if (policyOrSection.anomalyDigest && typeof policyOrSection.anomalyDigest === 'object') {
      raw = policyOrSection.anomalyDigest.notify || null
    } else if (policyOrSection.notify && typeof policyOrSection.notify === 'object') {
      raw = policyOrSection.notify
    } else {
      raw = policyOrSection
    }
  }
  const cfgFallback = cfg?.anomalyDigest?.notify || cfg?.phase2?.anomalyDigestNotify || null
  const src = {
    ...(cfgFallback && typeof cfgFallback === 'object' ? cfgFallback : {}),
    ...(raw && typeof raw === 'object' ? raw : {})
  }

  const intervalSeconds = clampInt(src.intervalSeconds, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.intervalSeconds, 1, MAX_SECONDS)
  const explicitIntervalMs = Number(src.intervalMs)
  const intervalMs = Number.isFinite(explicitIntervalMs) && explicitIntervalMs >= 20
    ? Math.min(MAX_SECONDS * 1000, Math.floor(explicitIntervalMs))
    : intervalSeconds * 1000

  return {
    enabled: src.enabled === true,
    dryRun: src.dryRun === true,
    intervalSeconds,
    intervalMs,
    minIntervalSeconds: clampInt(src.minIntervalSeconds, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.minIntervalSeconds, 0, MAX_SECONDS),
    maxPerHour: clampInt(src.maxPerHour, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.maxPerHour, 1, 1000),
    maxPerDay: clampInt(src.maxPerDay, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.maxPerDay, 1, 5000),
    retryBackoffSeconds: clampInt(src.retryBackoffSeconds, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.retryBackoffSeconds, 0, MAX_SECONDS),
    maxItemsPerSection: clampInt(src.maxItemsPerSection, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.maxItemsPerSection, 1, 20)
  }
}

export function formatAnomalyDigestMessage(digest, {
  maxItemsPerSection = DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.maxItemsPerSection,
  redactFn = null,
  maxLength = DEFAULT_MAX_MESSAGE_LENGTH
} = {}) {
  const clean = value => {
    const str = String(value ?? '').replace(/\r\n/g, '\n').trim()
    return typeof redactFn === 'function' ? redactFn(str) : str
  }
  const changes = digest?.changes || {}
  const newItems = Array.isArray(changes.new) ? changes.new : []
  const worsenedItems = Array.isArray(changes.worsened) ? changes.worsened : []
  const recoveredItems = Array.isArray(changes.recovered) ? changes.recovered : []

  const headerParts = []
  if (newItems.length > 0) headerParts.push(`新增 ${newItems.length}`)
  if (worsenedItems.length > 0) headerParts.push(`恶化 ${worsenedItems.length}`)
  if (recoveredItems.length > 0) headerParts.push(`已恢复 ${recoveredItems.length}`)
  const headline = headerParts.length > 0 ? headerParts.join(' / ') : '状态巡检'

  const tsMs = Date.parse(digest?.generated_at || '') || Date.now()
  const lines = [
    `【Jarvis 异常摘要 · ${headline}】`,
    `时间：${formatEast8(tsMs)} ｜ ${clean(digest?.summary || '')}`
  ]

  const limit = clampInt(maxItemsPerSection, DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.maxItemsPerSection, 1, 20)

  const appendSection = (sectionTitle, items, kind) => {
    if (!items.length) return
    lines.push('')
    lines.push(`[${sectionTitle} · ${items.length}]`)
    const shown = items.slice(0, limit)
    for (let i = 0; i < shown.length; i++) {
      const it = shown[i]
      const sev = it.severity || 'info'
      const prevSev = it.previous?.severity || it.previous_severity || null
      let badge = `${severityZh(sev)}/${sev}`
      let sevDetail = it.tier_label ? `${sev}（${clean(it.tier_label)}）` : sev
      if (kind === 'worsened' && prevSev) {
        badge = `${prevSev} -> ${sev}`
        const prevTier = it.previous?.tier_label ? `${prevSev}/${clean(it.previous.tier_label)}` : prevSev
        const currTier = it.tier_label ? `${sev}/${clean(it.tier_label)}` : sev
        sevDetail = `${prevTier} -> ${currTier}`
      } else if (kind === 'recovered') {
        badge = `原 ${prevSev || sev} -> 已恢复`
        sevDetail = `${prevSev || sev} -> none`
      }
      const sinceText = it.since || '未知'
      const durText = it.duration_human ? `已持续 ${it.duration_human}` : ''
      const sinceLine = kind === 'recovered'
        ? `${sinceText}${it.duration_human ? `（持续 ${it.duration_human}` : '（'}${it.recovered_at ? `${it.duration_human ? '，' : ''}恢复于 ${it.recovered_at}` : ''}）`
        : `${sinceText}${durText ? `（${durText}）` : ''}`

      lines.push(`${i + 1}. [${badge}] ${clean(it.title || it.key || '未知异常')}`)
      lines.push(`   • 异常：${clean(it.what || it.title || '')}`)
      lines.push(`   • 起始(since)：${sinceLine}`)
      lines.push(`   • 严重度：${sevDetail}`)
      lines.push(`   • 建议动作：${clean(it.suggested_action || '查看 GET /api/anomalies/digest 详情并人工处理')}`)
    }
    if (items.length > shown.length) {
      lines.push(`   …其余 ${items.length - shown.length} 项未展开，详见 GET /api/anomalies/digest`)
    }
  }

  appendSection('新增异常', newItems, 'new')
  appendSection('恶化升级', worsenedItems, 'worsened')
  appendSection('已恢复', recoveredItems, 'recovered')

  const counts = digest?.counts || {}
  const bySev = counts.active_by_severity || {}
  lines.push('')
  lines.push(
    `当前活跃 ${Number(counts.active) || 0} 项（critical ${Number(bySev.critical) || 0} / warning ${Number(bySev.warning) || 0} / info ${Number(bySev.info) || 0}），` +
    `已去重抑制 ${Number(counts.suppressed) || 0} 项；仅提醒变化，不自动删单/改态/重跑。`
  )

  let text = clean(lines.join('\n'))
  const safeMax = Math.max(400, Number(maxLength) || DEFAULT_MAX_MESSAGE_LENGTH)
  if (text.length > safeMax) {
    const suffix = '\n…（摘要已截断，完整明细请查 GET /api/anomalies/digest）'
    text = text.slice(0, Math.max(0, safeMax - suffix.length)) + suffix
  }
  return text
}

function buildDeliveryFingerprint(digest) {
  const changes = digest?.changes || {}
  const parts = []
  for (const kind of ['new', 'worsened', 'recovered']) {
    const items = Array.isArray(changes[kind]) ? changes[kind] : []
    for (const it of items) {
      parts.push([
        kind,
        it.key || '',
        it.severity || '',
        String(it.tier ?? ''),
        it.since || '',
        it.recovered_at || ''
      ].join('|'))
    }
  }
  parts.sort()
  return createHash('sha256').update(parts.join('\n')).digest('hex')
}

export function ensureAnomalyDigestDeliverySchema(dbOrLedger) {
  const db = resolveDb(dbOrLedger)
  withHeartbeatWrite(dbOrLedger, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS anomaly_digest_deliveries (
        id TEXT PRIMARY KEY,
        attempted_at TEXT NOT NULL,
        attempted_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        channel TEXT,
        digest_id TEXT,
        idempotency_key TEXT,
        change_summary TEXT NOT NULL DEFAULT '',
        new_count INTEGER NOT NULL DEFAULT 0,
        worsened_count INTEGER NOT NULL DEFAULT 0,
        recovered_count INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS anomaly_digest_deliveries_ms_idx
        ON anomaly_digest_deliveries(attempted_ms);
    `)
  })
}

export class AnomalyDigestConsumer {
  constructor({
    ledger,
    engine,
    notifier = null,
    collectInputs,
    cfg = {},
    policy = null,
    clock = null,
    redactFn = null,
    secretCheck = null,
    logger = console
  } = {}) {
    if (!ledger) throw new TypeError('AnomalyDigestConsumer 需要 ledger 或 SQLite 实例')
    if (!engine || typeof engine.peek !== 'function' || typeof engine.commit !== 'function') {
      throw new TypeError('AnomalyDigestConsumer 需要 AnomalyDigestEngine 实例')
    }
    if (typeof collectInputs !== 'function') {
      throw new TypeError('AnomalyDigestConsumer 需要 collectInputs 回调函数')
    }

    this.ledger = ledger
    this.db = resolveDb(ledger)
    this.engine = engine
    this.notifier = notifier
    this.collectInputs = collectInputs
    this.cfg = cfg
    this._policy = policy
    this._clock = typeof clock === 'function' ? clock : () => Date.now()
    this._redactFn = typeof redactFn === 'function' ? redactFn : null
    this._secretCheck = typeof secretCheck === 'function' ? secretCheck : null
    this.logger = logger || console

    this._timer = null
    this._started = false
    this._inflight = null
    this._lastEvaluatedAt = null
    this._lastAction = null
    this._lastDryRunMessage = null
    this._totals = {
      evaluations: 0,
      sent: 0,
      failed: 0,
      throttled: 0,
      dry_run_hits: 0
    }

    ensureAnomalyDigestDeliverySchema(ledger)

    this._stmtInsertDelivery = this.db.prepare(`
      INSERT INTO anomaly_digest_deliveries (
        id, attempted_at, attempted_ms, status, channel, digest_id,
        idempotency_key, change_summary, new_count, worsened_count, recovered_count, error
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `)
    this._stmtCountSentSince = this.db.prepare(`
      SELECT COUNT(*) AS c FROM anomaly_digest_deliveries
      WHERE status='sent' AND attempted_ms > ?
    `)
    this._stmtLastSent = this.db.prepare(`
      SELECT attempted_at, attempted_ms, channel, digest_id
      FROM anomaly_digest_deliveries
      WHERE status='sent'
      ORDER BY attempted_ms DESC, rowid DESC
      LIMIT 1
    `)
    this._stmtRecentAttempts = this.db.prepare(`
      SELECT status, attempted_at, attempted_ms, channel, error
      FROM anomaly_digest_deliveries
      ORDER BY attempted_ms DESC, rowid DESC
      LIMIT 50
    `)
    this._stmtPruneDeliveries = this.db.prepare(`
      DELETE FROM anomaly_digest_deliveries
      WHERE rowid NOT IN (
        SELECT rowid FROM anomaly_digest_deliveries ORDER BY attempted_ms DESC, rowid DESC LIMIT ?
      )
    `)
  }

  _redact(text) {
    const raw = String(text ?? '')
    return this._redactFn ? this._redactFn(raw) : raw
  }

  _resolveNotifyPolicy(overridePolicy = null) {
    const raw = overridePolicy !== undefined && overridePolicy !== null
      ? overridePolicy
      : (typeof this._policy === 'function' ? this._policy() : this._policy)
    return resolveAnomalyDigestNotifyPolicy(raw, this.cfg)
  }

  _deliveryMetrics(nowMs, notifyPolicy) {
    const sentLastHour = Number(this._stmtCountSentSince.get(nowMs - 3600 * 1000)?.c) || 0
    const sentLastDay = Number(this._stmtCountSentSince.get(nowMs - 24 * 3600 * 1000)?.c) || 0
    const lastSent = this._stmtLastSent.get() || null
    const recent = this._stmtRecentAttempts.all()

    let consecutiveFailures = 0
    let lastFailure = null
    for (const row of recent) {
      if (row.status === 'sent') break
      consecutiveFailures += 1
      if (!lastFailure) lastFailure = row
    }

    const lastSentMs = lastSent ? Number(lastSent.attempted_ms) || 0 : 0
    const lastFailureMs = lastFailure ? Number(lastFailure.attempted_ms) || 0 : 0
    const nextRetryMs = consecutiveFailures > 0 && lastFailureMs > 0
      ? lastFailureMs + notifyPolicy.retryBackoffSeconds * 1000
      : 0
    const nextAllowedSendMs = lastSentMs > 0 && notifyPolicy.minIntervalSeconds > 0
      ? lastSentMs + notifyPolicy.minIntervalSeconds * 1000
      : 0

    return {
      sentLastHour,
      sentLastDay,
      lastSent,
      lastSentMs,
      consecutiveFailures,
      lastFailure,
      lastFailureMs,
      nextRetryMs,
      nextAllowedSendMs
    }
  }

  _recordDelivery({
    nowMs,
    status,
    channel = null,
    digestId = null,
    idempotencyKey = null,
    digest = null,
    error = null,
    maxKeep = 200
  }) {
    const counts = digest?.counts || {}
    const safeError = error ? this._redact(error).slice(0, 500) : null
    const safeSummary = this._redact(digest?.summary || '').slice(0, 300)
    withHeartbeatWrite(this.ledger, () => {
      this._stmtInsertDelivery.run(
        randomUUID(),
        toIso(nowMs),
        Math.floor(nowMs),
        status,
        channel,
        digestId,
        idempotencyKey,
        safeSummary,
        Number(counts.new) || 0,
        Number(counts.worsened) || 0,
        Number(counts.recovered) || 0,
        safeError
      )
      this._stmtPruneDeliveries.run(Math.max(200, maxKeep))
    })
  }

  async _deliver(text, {digest, uuid, meta}) {
    const n = this.notifier
    if (!n) {
      return {sent: false, configured: false, channel: null, error: '未配置通知通道'}
    }
    let res
    if (typeof n === 'function') {
      res = await n({text, digest, uuid, meta})
    } else if (typeof n.sendDigest === 'function') {
      res = await n.sendDigest(text, {digest, uuid, meta})
    } else if (n.enabled && typeof n.sendChatText === 'function') {
      const ok = await n.sendChatText(text, uuid)
      res = {sent: Boolean(ok), configured: true, channel: 'feishu_room'}
    } else if (typeof n.notifyText === 'function') {
      const ok = await n.notifyText(text, uuid)
      res = {sent: Boolean(ok), configured: true, channel: 'sweep_feishu'}
    } else {
      return {sent: false, configured: false, channel: null, error: '通知通道未启用或缺少发送方法'}
    }

    if (res === true) return {sent: true, configured: true, channel: 'custom', error: null}
    if (res === false || res == null) {
      return {sent: false, configured: true, channel: null, error: '通知通道返回未发送'}
    }
    if (typeof res === 'object') {
      const sent = res.sent === true
      const configured = res.configured !== false
      return {
        sent,
        configured,
        channel: res.channel || (sent ? 'custom' : null),
        error: sent ? null : (res.error || (configured ? '异常摘要发送未成功' : '未配置通知通道'))
      }
    }
    return {sent: Boolean(res), configured: true, channel: 'custom', error: null}
  }

  async evaluateAndNotify({nowMs = null, policy = null, fresh = false} = {}) {
    if (this._inflight) {
      return {ok: true, action: 'skipped_inflight', sent: false, committed: false, digest: null}
    }
    const run = this._evaluateCore({nowMs, policy, fresh})
    this._inflight = run
    try {
      return await run
    } finally {
      if (this._inflight === run) this._inflight = null
    }
  }

  async _evaluateCore({nowMs = null, policy = null, fresh = false} = {}) {
    const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this._clock()
    const notifyPolicy = this._resolveNotifyPolicy(policy)
    const nowIso = toIso(effectiveNowMs)

    if (!notifyPolicy.enabled) {
      this._lastAction = 'disabled'
      return {
        ok: true,
        action: 'disabled',
        sent: false,
        committed: false,
        digest: null
      }
    }

    this._totals.evaluations += 1
    this._lastEvaluatedAt = nowIso

    let inputs
    try {
      inputs = await this.collectInputs({fresh: Boolean(fresh), nowMs: effectiveNowMs})
    } catch (err) {
      const safeErr = this._redact(err?.message || '采集异常摘要输入失败')
      this._totals.failed += 1
      this._lastAction = 'collect_failed'
      this._recordDelivery({
        nowMs: effectiveNowMs,
        status: 'failed',
        error: safeErr,
        maxKeep: notifyPolicy.maxPerDay * 4
      })
      try {
        this.logger?.error?.(`[anomaly-digest-consumer] 采集异常输入失败: ${safeErr}`)
      } catch {}
      return {
        ok: false,
        action: 'collect_failed',
        sent: false,
        committed: false,
        error: safeErr,
        digest: null
      }
    }

    const evalArgs = {
      taskViews: inputs?.taskViews ?? null,
      taskWatchdog: inputs?.taskWatchdog ?? null,
      healthSnapshot: inputs?.healthSnapshot ?? null,
      nowMs: effectiveNowMs,
      policy: policy ?? undefined
    }

    // 1) 先经已有引擎做只读 peek，确保关闭/dry-run/限流/发送失败时绝不吞掉待报变化
    const preview = this.engine.peek(evalArgs)

    if (notifyPolicy.dryRun) {
      if (preview.has_changes) {
        this._totals.dry_run_hits += 1
        this._lastAction = 'dry_run'
        const previewMsg = formatAnomalyDigestMessage(preview, {
          maxItemsPerSection: notifyPolicy.maxItemsPerSection,
          redactFn: this._redactFn
        })
        this._lastDryRunMessage = previewMsg
        return {
          ok: true,
          action: 'dry_run',
          sent: false,
          committed: false,
          digest: preview,
          message: previewMsg
        }
      }
      this._lastAction = 'dry_run_no_changes'
      return {
        ok: true,
        action: 'dry_run_no_changes',
        sent: false,
        committed: false,
        digest: preview
      }
    }

    // 2) 无变化：走已有引擎 commit 路径（保持水位线/首次基线一致，零发送，稳态零 DB 写放大）
    if (!preview.has_changes) {
      const committed = this.engine.commit(evalArgs)
      this._lastAction = 'no_changes'
      return {
        ok: true,
        action: 'no_changes',
        sent: false,
        committed: true,
        digest: committed
      }
    }

    // 3) 有变化：校验失败退避与防轰炸上限（均不吞变化，等待窗口放开后再合并发出）
    const metrics = this._deliveryMetrics(effectiveNowMs, notifyPolicy)

    if (metrics.consecutiveFailures > 0 && metrics.nextRetryMs > effectiveNowMs) {
      this._totals.throttled += 1
      this._lastAction = 'backoff'
      return {
        ok: true,
        action: 'backoff',
        sent: false,
        committed: false,
        next_retry_at: toIso(metrics.nextRetryMs),
        digest: preview
      }
    }

    if (notifyPolicy.minIntervalSeconds > 0 && metrics.nextAllowedSendMs > effectiveNowMs) {
      this._totals.throttled += 1
      this._lastAction = 'throttled_min_interval'
      return {
        ok: true,
        action: 'throttled_min_interval',
        sent: false,
        committed: false,
        next_allowed_send_at: toIso(metrics.nextAllowedSendMs),
        digest: preview
      }
    }

    if (metrics.sentLastHour >= notifyPolicy.maxPerHour) {
      this._totals.throttled += 1
      this._lastAction = 'throttled_hourly_cap'
      return {
        ok: true,
        action: 'throttled_hourly_cap',
        sent: false,
        committed: false,
        digest: preview
      }
    }

    if (metrics.sentLastDay >= notifyPolicy.maxPerDay) {
      this._totals.throttled += 1
      this._lastAction = 'throttled_daily_cap'
      return {
        ok: true,
        action: 'throttled_daily_cap',
        sent: false,
        committed: false,
        digest: preview
      }
    }

    // 4) 组装一条合并可行动摘要，并进行脱敏自检
    const message = formatAnomalyDigestMessage(preview, {
      maxItemsPerSection: notifyPolicy.maxItemsPerSection,
      redactFn: this._redactFn
    })
    if (this._secretCheck && this._secretCheck(message)) {
      const safeErr = '异常摘要消息未通过脱敏校验，已中止外发'
      this._totals.failed += 1
      this._lastAction = 'send_failed'
      this._recordDelivery({
        nowMs: effectiveNowMs,
        status: 'failed',
        digest: preview,
        error: safeErr,
        maxKeep: notifyPolicy.maxPerDay * 4
      })
      try {
        this.logger?.error?.(`[anomaly-digest-consumer] ${safeErr}`)
      } catch {}
      return {
        ok: false,
        action: 'send_failed',
        sent: false,
        committed: false,
        error: safeErr,
        next_retry_at: toIso(effectiveNowMs + notifyPolicy.retryBackoffSeconds * 1000),
        digest: preview
      }
    }

    const fp = buildDeliveryFingerprint(preview)
    const deliveryUuid = `adig-${fp.slice(0, 24)}`
    const idempotencyKey = `consumer:${fp.slice(0, 20)}:${Math.floor(effectiveNowMs)}`

    // 5) 先投递，仅在投递成功后才调用 engine.commit() 推进已报状态；失败绝不吞变化
    let delivery
    try {
      delivery = await this._deliver(message, {
        digest: preview,
        uuid: deliveryUuid,
        meta: {
          digest_fingerprint: fp.slice(0, 16),
          counts: preview.counts,
          generated_at: preview.generated_at
        }
      })
    } catch (err) {
      const safeErr = this._redact(err?.message || '异常摘要发送失败')
      this._totals.failed += 1
      this._lastAction = 'send_failed'
      this._recordDelivery({
        nowMs: effectiveNowMs,
        status: 'failed',
        idempotencyKey,
        digest: preview,
        error: safeErr,
        maxKeep: notifyPolicy.maxPerDay * 4
      })
      const nextRetryAt = toIso(effectiveNowMs + notifyPolicy.retryBackoffSeconds * 1000)
      try {
        this.logger?.error?.(
          `[anomaly-digest-consumer] 异常摘要发送失败（保留待报变化不推进状态，下次重试 ${nextRetryAt}）: ${safeErr}`
        )
      } catch {}
      return {
        ok: false,
        action: 'send_failed',
        sent: false,
        committed: false,
        error: safeErr,
        next_retry_at: nextRetryAt,
        digest: preview
      }
    }

    if (!delivery?.sent) {
      const isUnconfigured = delivery?.configured === false
      const action = isUnconfigured ? 'unconfigured' : 'send_failed'
      const safeErr = this._redact(delivery?.error || (isUnconfigured ? '未配置通知通道' : '异常摘要发送未成功'))
      this._totals.failed += 1
      this._lastAction = action
      this._recordDelivery({
        nowMs: effectiveNowMs,
        status: isUnconfigured ? 'unconfigured' : 'failed',
        channel: delivery?.channel || null,
        idempotencyKey,
        digest: preview,
        error: safeErr,
        maxKeep: notifyPolicy.maxPerDay * 4
      })
      const nextRetryAt = toIso(effectiveNowMs + notifyPolicy.retryBackoffSeconds * 1000)
      try {
        this.logger?.error?.(
          `[anomaly-digest-consumer] 异常摘要未送达 (${action}，保留待报变化，下次重试 ${nextRetryAt}): ${safeErr}`
        )
      } catch {}
      return {
        ok: false,
        action,
        sent: false,
        committed: false,
        channel: delivery?.channel || null,
        error: safeErr,
        next_retry_at: nextRetryAt,
        digest: preview
      }
    }

    // 6) 发送成功 -> 用同一份快照原子 commit，既推进已报状态，又不吞掉异步期间新出现的异常
    const committed = this.engine.commit({
      ...evalArgs,
      idempotencyKey
    })
    this._totals.sent += 1
    this._lastAction = 'sent'
    this._recordDelivery({
      nowMs: effectiveNowMs,
      status: 'sent',
      channel: delivery.channel || 'unknown',
      digestId: committed?.digest_id || null,
      idempotencyKey,
      digest: committed,
      error: null,
      maxKeep: notifyPolicy.maxPerDay * 4
    })

    return {
      ok: true,
      action: 'sent',
      sent: true,
      committed: true,
      channel: delivery.channel || 'unknown',
      digest: committed,
      message
    }
  }

  _scheduleNext(delayMs = null) {
    if (!this._started) return
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    const notifyPolicy = this._resolveNotifyPolicy()
    const waitMs = typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? delayMs
      : notifyPolicy.intervalMs
    this._timer = setTimeout(() => {
      this._timer = null
      if (!this._started) return
      void this.evaluateAndNotify()
        .catch(err => {
          try {
            this.logger?.error?.(`[anomaly-digest-consumer] 定时评估异常: ${this._redact(err?.message || String(err))}`)
          } catch {}
        })
        .finally(() => {
          if (this._started) this._scheduleNext()
        })
    }, waitMs)
    this._timer.unref?.()
  }

  start({immediate = false} = {}) {
    if (this._started) return this
    this._started = true
    this._scheduleNext(immediate ? 0 : null)
    return this
  }

  reschedule({immediate = false} = {}) {
    if (!this._started) return this
    this._scheduleNext(immediate ? 0 : null)
    return this
  }

  stop() {
    this._started = false
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
  }

  status({nowMs = null, policy = null} = {}) {
    const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : this._clock()
    const notifyPolicy = this._resolveNotifyPolicy(policy)
    const metrics = this._deliveryMetrics(effectiveNowMs, notifyPolicy)

    let health = 'disabled'
    if (notifyPolicy.enabled) {
      if (notifyPolicy.dryRun) {
        health = 'dry_run'
      } else if (metrics.consecutiveFailures > 0) {
        health = 'degraded'
      } else {
        health = 'ok'
      }
    }

    return {
      enabled: notifyPolicy.enabled,
      dry_run: notifyPolicy.dryRun,
      running: this._started,
      health,
      interval_seconds: notifyPolicy.intervalSeconds,
      min_interval_seconds: notifyPolicy.minIntervalSeconds,
      max_per_hour: notifyPolicy.maxPerHour,
      max_per_day: notifyPolicy.maxPerDay,
      retry_backoff_seconds: notifyPolicy.retryBackoffSeconds,
      max_items_per_section: notifyPolicy.maxItemsPerSection,
      channel_configured: typeof this.notifier?.hasDigestChannel === 'function'
        ? Boolean(this.notifier.hasDigestChannel())
        : Boolean(this.notifier),
      last_evaluated_at: this._lastEvaluatedAt,
      last_action: this._lastAction,
      last_sent_at: metrics.lastSent ? metrics.lastSent.attempted_at : null,
      last_channel: metrics.lastSent ? (metrics.lastSent.channel || null) : null,
      last_digest_id: metrics.lastSent ? (metrics.lastSent.digest_id || null) : null,
      last_failure_at: metrics.lastFailure ? metrics.lastFailure.attempted_at : null,
      last_error: metrics.lastFailure ? (metrics.lastFailure.error || null) : null,
      consecutive_failures: metrics.consecutiveFailures,
      next_retry_at: metrics.consecutiveFailures > 0 && metrics.nextRetryMs > 0 ? toIso(metrics.nextRetryMs) : null,
      next_allowed_send_at: metrics.nextAllowedSendMs > effectiveNowMs ? toIso(metrics.nextAllowedSendMs) : null,
      sent_last_hour: metrics.sentLastHour,
      sent_last_day: metrics.sentLastDay,
      totals: {...this._totals}
    }
  }
}

export function createAnomalyDigestConsumer(options = {}) {
  return new AnomalyDigestConsumer(options)
}
