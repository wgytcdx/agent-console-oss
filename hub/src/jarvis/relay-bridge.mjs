import {randomUUID} from 'node:crypto'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {utcNowIso} from './ledger.mjs'

export const JARVIS_OFFLINE_QUEUE_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_offline_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  queue_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  task_id TEXT,
  source_device TEXT NOT NULL,
  target_device TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L0','L1','L2')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','delivered','expired_cancelled'))
);
CREATE INDEX IF NOT EXISTS idx_jarvis_offline_target ON jarvis_offline_queue(target_device, status, seq);
`

export class JarvisRelayOfflineBridge {
  constructor(db, {relayUrl = null, nowFn = () => Date.now()} = {}) {
    if (!db) throw new Error('JarvisRelayOfflineBridge requires db')
    this.db = db
    this.relayUrl = relayUrl ? String(relayUrl).replace(/\/+$/, '') : null
    this.nowFn = nowFn
    this.db.exec(JARVIS_OFFLINE_QUEUE_DDL)
    const countRow = this.db.prepare('SELECT COUNT(*) AS n FROM jarvis_offline_queue').get()
    this._hasRows = Number(countRow?.n || 0) > 0
    this._cachedSummary = null
  }

  enqueue({
    taskId = null,
    sourceDevice = 'mac-primary',
    targetDevice,
    executorId,
    capabilityId,
    riskLevel = 'L0',
    payload = {},
    idempotencyKey = null,
    ttlSeconds = null
  }) {
    if (!targetDevice || !executorId || !capabilityId) {
      throw Object.assign(new Error('离线队列缺少 target_device / executor_id / capability_id'), {
        status: 400,
        code: 'INVALID_OFFLINE_QUEUE_ITEM'
      })
    }
    // Red Line / M4-02: L3 high-risk actions are strictly forbidden from offline auto-queue!
    if (riskLevel === 'L3') {
      throw Object.assign(
        new Error('L3 高危不可逆/计费动作严禁离线自动排队执行，请在目标设备在线时现场二次确认'),
        {status: 403, code: 'L3_OFFLINE_QUEUE_FORBIDDEN'}
      )
    }
    const safeRisk = ['L0', 'L1', 'L2'].includes(riskLevel) ? riskLevel : 'L0'
    const idem = String(idempotencyKey || `${taskId || 'q'}-${executorId}-${capabilityId}-${randomUUID().slice(0, 8)}`)

    const existing = this.db.prepare('SELECT * FROM jarvis_offline_queue WHERE idempotency_key = ?').get(idem)
    if (existing) {
      return {deduplicated: true, item: this._formatRow(existing)}
    }

    const maxTtl = safeRisk === 'L2' ? 3600 : 86400
    const effectiveTtl = ttlSeconds && Number(ttlSeconds) > 0
      ? Math.min(Math.trunc(Number(ttlSeconds)), maxTtl)
      : maxTtl

    const nowMs = this.nowFn()
    const createdAt = utcNowIso(nowMs)
    const expiresAt = utcNowIso(nowMs + effectiveTtl * 1000)
    const queueId = `oq-${randomUUID().slice(0, 10)}`

    const info = this.db.prepare(`
      INSERT INTO jarvis_offline_queue (
        queue_id, idempotency_key, task_id, source_device, target_device,
        executor_id, capability_id, risk_level, payload_json, created_at, expires_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
    `).run(
      queueId,
      idem,
      taskId,
      sourceDevice,
      targetDevice,
      executorId,
      capabilityId,
      safeRisk,
      JSON.stringify(payload || {}),
      createdAt,
      expiresAt
    )

    const row = this.db.prepare('SELECT * FROM jarvis_offline_queue WHERE seq = ?').get(info.lastInsertRowid)
    this._hasRows = true
    this._cachedSummary = null
    return {deduplicated: false, item: this._formatRow(row)}
  }

  expireStale() {
    if (!this._hasRows) return 0
    const nowIso = utcNowIso(this.nowFn())
    const info = this.db.prepare(`
      UPDATE jarvis_offline_queue
      SET status = 'expired_cancelled'
      WHERE status = 'queued' AND expires_at < ?
    `).run(nowIso)
    if (info.changes) this._cachedSummary = null
    return Number(info.changes || 0)
  }

  list({targetDevice = null, status = null, limit = 100} = {}) {
    this.expireStale()
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)))
    const clauses = []
    const params = []
    if (targetDevice) {
      clauses.push('target_device = ?')
      params.push(targetDevice)
    }
    if (status) {
      clauses.push('status = ?')
      params.push(status)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM jarvis_offline_queue ${where} ORDER BY seq ASC LIMIT ?`).all(...params, safeLimit)
    return rows.map(r => this._formatRow(r))
  }

  ack(targetDevice, lastAckedSeq) {
    const info = this.db.prepare(`
      UPDATE jarvis_offline_queue
      SET status = 'delivered', payload_json = '{}'
      WHERE target_device = ? AND status = 'queued' AND seq <= ?
    `).run(targetDevice, Math.trunc(Number(lastAckedSeq) || 0))
    if (info.changes) this._cachedSummary = null
    return Number(info.changes || 0)
  }

  async flushForDevice(targetDevice, executorFn = null) {
    this.expireStale()
    const pending = this.list({targetDevice, status: 'queued', limit: 100})
    const results = []
    let lastAcked = 0
    for (const item of pending) {
      let ok = true
      let detail = 'queued_item_replayed'
      if (typeof executorFn === 'function') {
        try {
          const out = await executorFn(item)
          ok = out?.ok !== false
          detail = out?.detail || detail
        } catch (err) {
          ok = false
          detail = err?.message || 'replay_failed'
        }
      }
      if (ok) {
        lastAcked = Math.max(lastAcked, item.seq)
        results.push({seq: item.seq, queue_id: item.queue_id, idempotency_key: item.idempotency_key, ok: true, detail})
      } else {
        results.push({seq: item.seq, queue_id: item.queue_id, idempotency_key: item.idempotency_key, ok: false, detail})
        break // preserve strict ordering
      }
    }
    const ackedCount = lastAcked > 0 ? this.ack(targetDevice, lastAcked) : 0
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      target_device: targetDevice,
      replayed_count: results.filter(r => r.ok).length,
      acked_count: ackedCount,
      last_acked_seq: lastAcked,
      results
    }
  }

  summaryByDevice({readOnly = false} = {}) {
    if (!this._hasRows) {
      return {
        relay_url_configured: Boolean(this.relayUrl),
        by_device: []
      }
    }
    if (!readOnly) {
      this.expireStale()
    } else if (this._cachedSummary) {
      return this._cachedSummary
    }
    const nowIso = utcNowIso(this.nowFn())
    const rows = this.db.prepare(`
      SELECT target_device,
        SUM(CASE WHEN status = 'queued' AND expires_at >= ? THEN 1 ELSE 0 END) AS queued_count,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_count,
        SUM(CASE WHEN status = 'expired_cancelled' OR (status = 'queued' AND expires_at < ?) THEN 1 ELSE 0 END) AS expired_count
      FROM jarvis_offline_queue
      GROUP BY target_device
    `).all(nowIso, nowIso)
    const out = {
      relay_url_configured: Boolean(this.relayUrl),
      by_device: rows.map(r => ({
        target_device: r.target_device,
        queued_count: Number(r.queued_count || 0),
        delivered_count: Number(r.delivered_count || 0),
        expired_count: Number(r.expired_count || 0)
      }))
    }
    this._cachedSummary = out
    return out
  }

  _formatRow(row) {
    return {
      seq: Number(row.seq),
      queue_id: row.queue_id,
      idempotency_key: row.idempotency_key,
      task_id: row.task_id,
      source_device: row.source_device,
      target_device: row.target_device,
      executor_id: row.executor_id,
      capability_id: row.capability_id,
      risk_level: row.risk_level,
      payload: JSON.parse(row.payload_json || '{}'),
      created_at: row.created_at,
      expires_at: row.expires_at,
      status: row.status
    }
  }
}
