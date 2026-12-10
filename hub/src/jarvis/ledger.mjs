import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {appendAuditEvent, computeActionScopeSha256, ensureAuditEventsTable, redactJarvis} from './permissions.mjs'
import {isValidJarvisTransition, mapJarvisToHubStatus, validateJarvisTaskInvariants} from './status-mapper.mjs'

const MAX_ATTACHMENTS = 24
const MAX_SINGLE_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024

export const JARVIS_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_tasks (
  task_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  hub_status TEXT NOT NULL,
  hub_task_id TEXT,
  external_conversation_id TEXT,
  agent_session_id TEXT,
  source_surface TEXT NOT NULL,
  original_prompt TEXT NOT NULL,
  task_type TEXT,
  target_executor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  routed_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  task_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_seq ON jarvis_tasks(seq DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_status_updated ON jarvis_tasks(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_conv ON jarvis_tasks(external_conversation_id, seq);

CREATE TABLE IF NOT EXISTS jarvis_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch TEXT NOT NULL,
  event_type TEXT NOT NULL,
  task_id TEXT,
  timestamp TEXT NOT NULL,
  idempotency_key TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_events_task ON jarvis_events(task_id, seq);

CREATE TABLE IF NOT EXISTS jarvis_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L2','L3')),
  target_device_id TEXT NOT NULL,
  action_scope_json TEXT NOT NULL,
  action_scope_sha256 TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired_fail_closed')),
  confirmed_by TEXT,
  confirmation_device TEXT,
  confirmed_at TEXT,
  token_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_confirmations_task ON jarvis_confirmations(task_id, status);

CREATE TABLE IF NOT EXISTS jarvis_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  moves_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rolled_back_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jarvis_snapshots_task ON jarvis_snapshots(task_id);

CREATE TABLE IF NOT EXISTS jarvis_agent_sessions (
  conversation_id TEXT NOT NULL,
  target_agent TEXT NOT NULL,
  protocol TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  model_id TEXT,
  cwd TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, target_agent)
);
CREATE INDEX IF NOT EXISTS idx_jarvis_agent_sessions_updated ON jarvis_agent_sessions(updated_at DESC);
`

export function utcNowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function sanitizeFilename(rawName, fallbackExt = '.bin') {
  const base = path.basename(String(rawName || 'attachment')).replace(/[^A-Za-z0-9._-]/g, '_')
  const cleaned = base.replace(/^\.+/, '') || `file${fallbackExt}`
  return cleaned.slice(0, 96)
}

const TERMINAL_STATUS_SET = new Set(['completed', 'failed', 'cancelled'])
const MAX_TERMINAL_STATUS_CACHE = 512
const MAX_CONV_HISTORY_CACHE = 64

export class JarvisLedger {
  constructor(db, {rootDir, epoch = `jarvis-${Date.now()}`, onEvent = null, cfg = {}} = {}) {
    if (!db) throw new Error('JarvisLedger requires a DatabaseSync instance')
    this.db = db
    this.rootDir = rootDir || process.cwd()
    this.workspacesDir = path.join(this.rootDir, 'data', 'jarvis-workspaces')
    this.epoch = epoch
    this.onEvent = typeof onEvent === 'function' ? onEvent : null
    this.cfg = cfg

    fs.mkdirSync(this.workspacesDir, {recursive: true})
    this.db.exec(JARVIS_LEDGER_DDL)
    ensureAuditEventsTable(this.db)

    // In-memory hot caches so 32ms streaming frames & compact reads pay 0 SQLite overhead.
    this._closed = false
    this._activeTaskStatuses = new Map()
    this._terminalTaskStatuses = new Map()
    this._inMemoryTasks = new Map()
    this._inMemoryIdemKeys = new Map()
    this._pendingFastWrites = []
    this._fastFlushScheduled = false
    this._taskMutationVersion = 0
    this._summariesMemo = null
    this._convHistoryCache = new Map()

    this._stmts = {
      insertEventAuto: this.db.prepare(`
        INSERT INTO jarvis_events (epoch, event_type, task_id, timestamp, idempotency_key, payload_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
      insertEventWithSeq: this.db.prepare(`
        INSERT INTO jarvis_events (seq, epoch, event_type, task_id, timestamp, idempotency_key, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      insertTask: this.db.prepare(`
        INSERT INTO jarvis_tasks (
          task_id, idempotency_key, seq, status, hub_status, hub_task_id,
          external_conversation_id, agent_session_id, source_surface, original_prompt,
          task_type, target_executor, created_at, updated_at, routed_at, started_at, completed_at, task_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateTask: this.db.prepare(`
        UPDATE jarvis_tasks
        SET seq = ?, status = ?, hub_status = ?,
            hub_task_id = COALESCE(?, hub_task_id),
            external_conversation_id = ?, agent_session_id = ?,
            task_type = ?, target_executor = ?,
            updated_at = ?, routed_at = ?, started_at = ?, completed_at = ?,
            task_json = ?
        WHERE task_id = ?
      `),
      getTask: this.db.prepare('SELECT task_json FROM jarvis_tasks WHERE task_id = ?'),
      getTaskStatus: this.db.prepare('SELECT status FROM jarvis_tasks WHERE task_id = ?'),
      getTaskByIdem: this.db.prepare('SELECT task_json FROM jarvis_tasks WHERE idempotency_key = ?'),
      listConvTasks: this.db.prepare(`
        SELECT task_json FROM jarvis_tasks
        WHERE external_conversation_id = ?
        ORDER BY seq ASC
        LIMIT ?
      `),
      listLegacySingleConvTask: this.db.prepare(`
        SELECT task_json FROM jarvis_tasks
        WHERE task_id = ? AND (external_conversation_id IS NULL OR external_conversation_id = '')
        LIMIT 1
      `),
      listCompletedConvHistory: this.db.prepare(`
        SELECT task_id, seq, original_prompt, json_extract(task_json, '$.final_result.summary_markdown') AS summary_markdown
        FROM jarvis_tasks
        WHERE external_conversation_id = ? AND status = 'completed'
        ORDER BY seq DESC
        LIMIT ?
      `),
      listTaskSummaries: this.db.prepare(`
        SELECT
          task_id,
          external_conversation_id,
          hub_task_id,
          seq,
          status,
          source_surface,
          target_executor,
          original_prompt,
          created_at,
          updated_at,
          (task_json LIKE '%<svg%</svg>%') AS has_svg,
          (task_json LIKE '%\`\`\`html%' OR task_json LIKE '%\`\`\`mermaid%' OR task_json LIKE '%\`\`\`svg%') AS has_code_artifact
        FROM jarvis_tasks
        ORDER BY seq DESC
        LIMIT ?
      `)
    }

    const maxSeqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM jarvis_events').get()
    this._seqCounter = Number(maxSeqRow?.max_seq || 0)

    const activeRows = this.db.prepare(`
      SELECT task_id, status FROM jarvis_tasks
      WHERE status NOT IN ('completed', 'failed', 'cancelled')
    `).all()
    for (const r of activeRows) {
      if (r?.task_id && r?.status) {
        this._activeTaskStatuses.set(r.task_id, r.status)
      }
    }
  }

  _trackTaskStatus(taskId, status) {
    if (!taskId || !status) return
    if (TERMINAL_STATUS_SET.has(status)) {
      this._activeTaskStatuses.delete(taskId)
      this._terminalTaskStatuses.delete(taskId)
      if (this._terminalTaskStatuses.size >= MAX_TERMINAL_STATUS_CACHE) {
        const oldest = this._terminalTaskStatuses.keys().next().value
        if (oldest !== undefined) this._terminalTaskStatuses.delete(oldest)
      }
      this._terminalTaskStatuses.set(taskId, status)
    } else {
      this._terminalTaskStatuses.delete(taskId)
      this._activeTaskStatuses.set(taskId, status)
    }
  }

  _bumpMutation() {
    this._taskMutationVersion += 1
    this._summariesMemo = null
  }

  _recordCompletedTurnInHistoryCache(task) {
    const convId = String(task?.external_conversation_id || '').trim()
    const summary = String(task?.final_result?.summary_markdown || '').trim()
    if (!convId || !summary) return
    const existing = this._convHistoryCache.get(convId)
    if (!existing) return
    // Keep cache in ASC seq order and bounded
    const filtered = existing.filter(item => item.task_id !== task.task_id)
    filtered.push({
      task_id: task.task_id,
      seq: Number(task.seq || 0),
      original_prompt: task.original_prompt,
      summary_markdown: summary
    })
    filtered.sort((a, b) => a.seq - b.seq)
    this._convHistoryCache.set(convId, filtered.slice(-24))
  }

  flushPendingFastWrites() {
    this._fastFlushScheduled = false
    if (this._closed || this._pendingFastWrites.length === 0) {
      this._pendingFastWrites.length = 0
      return
    }
    const batch = this._pendingFastWrites.splice(0, this._pendingFastWrites.length)
    let startedTx = false
    try {
      this.db.exec('BEGIN IMMEDIATE')
      startedTx = true
    } catch {
      startedTx = false
    }
    try {
      for (const item of batch) {
        const {task, ev} = item
        this._stmts.insertEventWithSeq.run(
          ev.seq,
          this.epoch,
          ev.event_type,
          ev.task_id,
          ev.timestamp,
          ev.idempotency_key,
          JSON.stringify(ev.payload || {})
        )
        this._stmts.insertTask.run(
          task.task_id,
          task.idempotency_key,
          task.seq,
          task.status,
          task.hub_status,
          item.hubTaskId ?? null,
          task.external_conversation_id,
          task.agent_session_id,
          task.source_surface,
          task.original_prompt,
          task.routing_decision?.task_type || null,
          task.routing_decision?.target_executor || null,
          task.created_at,
          task.updated_at,
          task.routed_at,
          task.started_at,
          task.completed_at,
          JSON.stringify(task)
        )
        this._inMemoryTasks.delete(task.task_id)
        this._inMemoryIdemKeys.delete(task.idempotency_key)
      }
      if (startedTx) this.db.exec('COMMIT')
    } catch (err) {
      if (startedTx) {
        try { this.db.exec('ROLLBACK') } catch {}
      }
      for (const item of batch) {
        this._inMemoryTasks.delete(item.task.task_id)
        this._inMemoryIdemKeys.delete(item.task.idempotency_key)
      }
      if (!this._closed) throw err
    }
  }

  close() {
    try {
      this.flushPendingFastWrites()
    } catch {}
    this._closed = true
    this._inMemoryTasks.clear()
    this._inMemoryIdemKeys.clear()
    this._convHistoryCache.clear()
    this._summariesMemo = null
  }

  currentSeq() {
    return this._seqCounter
  }

  oldestSeq() {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const row = this.db.prepare('SELECT MIN(seq) AS min_seq FROM jarvis_events').get()
    return Number(row?.min_seq || 0)
  }

  appendEvent({eventType, taskId = null, idempotencyKey = null, payload = {}, timestamp = utcNowIso(), emit = true}) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const info = this._stmts.insertEventAuto.run(
      this.epoch,
      eventType,
      taskId,
      timestamp,
      idempotencyKey,
      JSON.stringify(payload || {})
    )
    const seq = Number(info.lastInsertRowid)
    if (seq > this._seqCounter) this._seqCounter = seq
    const frame = {
      contract_version: JARVIS_CONTRACT_VERSION,
      seq,
      epoch: this.epoch,
      event_type: eventType,
      task_id: taskId,
      timestamp,
      idempotency_key: idempotencyKey,
      payload: payload || {}
    }
    if (emit) this.onEvent?.(frame)
    return frame
  }

  eventsSince(sinceSeq = 0, limit = 500) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const safeSince = Math.max(0, Math.trunc(Number(sinceSeq) || 0))
    const safeLimit = Math.max(1, Math.min(2000, Math.trunc(Number(limit) || 500)))
    const rows = this.db.prepare(`
      SELECT seq, epoch, event_type, task_id, timestamp, idempotency_key, payload_json
      FROM jarvis_events
      WHERE seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(safeSince, safeLimit)
    return rows.map(r => {
      const payload = JSON.parse(r.payload_json || '{}')
      if (r.task_id && String(r.event_type || '').startsWith('task.') && !payload.task) {
        const latest = this.getTask(r.task_id)
        if (latest) payload.task = latest
      }
      return {
        contract_version: JARVIS_CONTRACT_VERSION,
        seq: Number(r.seq),
        epoch: r.epoch,
        event_type: r.event_type,
        task_id: r.task_id,
        timestamp: r.timestamp,
        idempotency_key: r.idempotency_key,
        payload
      }
    })
  }

  getTask(taskId) {
    if (!taskId || this._closed) return null
    const mem = this._inMemoryTasks.get(taskId)
    if (mem) return mem
    const row = this._stmts.getTask.get(taskId)
    return row ? JSON.parse(row.task_json) : null
  }

  getTaskStatus(taskId, {allowDbFallback = true} = {}) {
    if (!taskId) return null
    const active = this._activeTaskStatuses.get(taskId)
    if (active !== undefined) return active
    const term = this._terminalTaskStatuses.get(taskId)
    if (term !== undefined) return term
    if (!allowDbFallback) return null
    const row = this._stmts.getTaskStatus.get(taskId)
    if (!row) return null
    this._trackTaskStatus(taskId, row.status)
    return row.status
  }

  getTaskByIdempotencyKey(idempotencyKey) {
    if (!idempotencyKey) return null
    const mem = this._inMemoryIdemKeys.get(idempotencyKey)
    if (mem) return mem
    const row = this._stmts.getTaskByIdem.get(idempotencyKey)
    return row ? JSON.parse(row.task_json) : null
  }

  listTasks({status = null, limit = 50} = {}) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
    const rows = status
      ? this.db.prepare('SELECT task_json FROM jarvis_tasks WHERE status = ? ORDER BY seq DESC LIMIT ?').all(status, safeLimit)
      : this.db.prepare('SELECT task_json FROM jarvis_tasks ORDER BY seq DESC LIMIT ?').all(safeLimit)
    return rows.map(r => JSON.parse(r.task_json))
  }

  /**
   * Projected lightweight task summary query for GET /jarvis/v1/conversations.
   * ZERO JSON.parse() of full task_json blobs; memoized per mutation version.
   */
  listTaskSummaries({limit = 200} = {}) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 200)))
    if (
      this._summariesMemo &&
      this._summariesMemo.version === this._taskMutationVersion &&
      this._summariesMemo.limit === safeLimit
    ) {
      return this._summariesMemo.rows
    }
    const rows = this._stmts.listTaskSummaries.all(safeLimit)
    this._summariesMemo = {
      version: this._taskMutationVersion,
      limit: safeLimit,
      rows
    }
    return rows
  }

  listConversationTasks(conversationId, {limit = 24} = {}) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const convId = String(conversationId || '').trim()
    if (!convId) return []
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 24)))
    const rows = this._stmts.listConvTasks.all(convId, safeLimit)
    if (rows.length > 0) {
      return rows.map(r => JSON.parse(r.task_json))
    }
    const single = this._stmts.listLegacySingleConvTask.get(convId)
    return single ? [JSON.parse(single.task_json)] : []
  }

  /**
   * Fast indexed/in-memory read of completed conversation turns for LLM prompt history.
   * Never flushes pending running fast-writes and avoids parsing full task_json blobs.
   */
  listCompletedConversationHistory(conversationId, {limit = 10, excludeTaskId = null} = {}) {
    const convId = String(conversationId || '').trim()
    if (!convId) return []
    const safeLimit = Math.max(1, Math.min(24, Math.trunc(Number(limit) || 10)))
    let cached = this._convHistoryCache.get(convId)
    if (!cached) {
      const rows = this._stmts.listCompletedConvHistory.all(convId, 24)
      cached = rows
        .filter(r => r && typeof r.summary_markdown === 'string' && r.summary_markdown.trim())
        .map(r => ({
          task_id: r.task_id,
          seq: Number(r.seq || 0),
          original_prompt: r.original_prompt,
          summary_markdown: r.summary_markdown
        }))
        .reverse()
      if (this._convHistoryCache.size >= MAX_CONV_HISTORY_CACHE) {
        const oldest = this._convHistoryCache.keys().next().value
        if (oldest !== undefined) this._convHistoryCache.delete(oldest)
      }
      this._convHistoryCache.set(convId, cached)
    }
    const filtered = excludeTaskId ? cached.filter(t => t.task_id !== excludeTaskId) : cached
    return filtered.slice(-safeLimit)
  }

  searchTasks(query, limit = 20) {
    const needle = String(query || '').trim().toLowerCase()
    if (!needle) return this.listTasks({limit})
    const all = this.listTasks({limit: 200})
    return all.filter(t => {
      const hay = [
        t.task_id,
        t.original_prompt,
        t.routing_decision?.reason_text || '',
        t.final_result?.summary_markdown || ''
      ].join('\n').toLowerCase()
      return hay.includes(needle)
    }).slice(0, limit)
  }

  taskWorkspaceDir(taskId) {
    const safeId = String(taskId || '').replace(/[^A-Za-z0-9._-]/g, '_')
    return path.join(this.workspacesDir, safeId)
  }

  conversationSessionWorkspaceDir(conversationId) {
    const raw = String(conversationId || '').trim() || 'default'
    const safeId = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96) || 'default'
    const dir = path.join(this.workspacesDir, 'sessions', safeId)
    fs.mkdirSync(dir, {recursive: true, mode: 0o700})
    try {
      return fs.realpathSync(dir)
    } catch {
      return path.resolve(dir)
    }
  }

  getAgentSession(conversationId, targetAgent) {
    const convId = String(conversationId || '').trim()
    const agent = String(targetAgent || '').trim().toLowerCase()
    if (!convId || !agent) return null
    const row = this.db.prepare(`
      SELECT conversation_id, target_agent, protocol, native_session_id, model_id, cwd, created_at, updated_at
      FROM jarvis_agent_sessions
      WHERE conversation_id = ? AND target_agent = ?
    `).get(convId, agent)
    return row ? {...row} : null
  }

  upsertAgentSession({
    conversationId,
    targetAgent,
    protocol,
    nativeSessionId,
    modelId = null,
    cwd = null,
    nowMs = Date.now()
  }) {
    const convId = String(conversationId || '').trim()
    const agent = String(targetAgent || '').trim().toLowerCase()
    const nativeId = String(nativeSessionId || '').trim()
    if (!convId || !agent || !nativeId) return null
    const ts = utcNowIso(nowMs)
    this.db.prepare(`
      INSERT INTO jarvis_agent_sessions (
        conversation_id, target_agent, protocol, native_session_id, model_id, cwd, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, target_agent) DO UPDATE SET
        protocol = excluded.protocol,
        native_session_id = excluded.native_session_id,
        model_id = COALESCE(excluded.model_id, jarvis_agent_sessions.model_id),
        cwd = COALESCE(excluded.cwd, jarvis_agent_sessions.cwd),
        updated_at = excluded.updated_at
    `).run(convId, agent, String(protocol || 'native'), nativeId, modelId || null, cwd || null, ts, ts)
    return this.getAgentSession(convId, agent)
  }

  deleteAgentSession(conversationId, targetAgent) {
    const convId = String(conversationId || '').trim()
    const agent = String(targetAgent || '').trim().toLowerCase()
    if (!convId || !agent) return
    this.db.prepare(`
      DELETE FROM jarvis_agent_sessions WHERE conversation_id = ? AND target_agent = ?
    `).run(convId, agent)
  }

  setTaskAgentSessionId(taskId, nativeSessionId) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const id = String(taskId || '').trim()
    const nativeId = String(nativeSessionId || '').trim()
    if (!id || !nativeId) return null
    const task = this.getTask(id)
    if (!task) return null
    task.agent_session_id = nativeId
    this.db.prepare(`
      UPDATE jarvis_tasks SET agent_session_id = ?, task_json = ? WHERE task_id = ?
    `).run(nativeId, JSON.stringify(task), id)
    this._bumpMutation()
    return task
  }

  saveInputAttachment(taskId, {filename, kind = 'file', mimeType = 'application/octet-stream', contentBuffer, sensitivity = null, exifStripped = true}) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const task = this.getTask(taskId)
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    const buf = Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(contentBuffer || '')
    if (buf.length > MAX_SINGLE_ATTACHMENT_BYTES) {
      throw Object.assign(new Error('单个附件超出 25 MB 限制'), {status: 413, code: 'ATTACHMENT_TOO_LARGE'})
    }
    const existing = Array.isArray(task.attachments) ? task.attachments : []
    if (existing.length >= MAX_ATTACHMENTS) {
      throw Object.assign(new Error('单任务输入附件数量达到 24 个上限'), {status: 400, code: 'ATTACHMENT_LIMIT_REACHED'})
    }
    const totalBytes = existing.reduce((sum, a) => sum + Number(a.size_bytes || 0), 0) + buf.length
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw Object.assign(new Error('单任务输入附件总大小超出 50 MB 限制'), {status: 413, code: 'ATTACHMENT_TOTAL_TOO_LARGE'})
    }

    const attId = `att-${randomUUID().slice(0, 8)}`
    const safeFile = `${attId}-${sanitizeFilename(filename)}`
    const storageRef = `inputs/${safeFile}`
    const fullPath = path.join(this.taskWorkspaceDir(taskId), storageRef)
    fs.mkdirSync(path.dirname(fullPath), {recursive: true})
    fs.writeFileSync(fullPath, buf)

    const sha256 = createHash('sha256').update(buf).digest('hex')
    const inferredSensitivity = sensitivity || (['image', 'screenshot', 'file'].includes(kind) ? 'sensitive' : 'normal')
    const attachment = {
      id: attId,
      kind: ['image', 'screenshot', 'file', 'link'].includes(kind) ? kind : 'file',
      sha256,
      size_bytes: buf.length,
      storage_ref: storageRef,
      mime_type: String(mimeType || 'application/octet-stream'),
      sensitivity: inferredSensitivity,
      exif_stripped: Boolean(exifStripped)
    }

    const updated = {
      ...task,
      attachments: [...existing, attachment],
      updated_at: utcNowIso()
    }
    this._persistTask(updated, {eventType: 'task.progress', payload: {status: updated.status, attachment_id: attId}})
    return {attachment, task: this.getTask(taskId), fullPath}
  }

  writeOutputArtifact(taskId, {filename, kind = 'markdown', mimeType = 'text/markdown', content}) {
    const safeFile = sanitizeFilename(filename, '.md')
    const storageRef = `outputs/${safeFile}`
    const fullPath = path.join(this.taskWorkspaceDir(taskId), storageRef)
    fs.mkdirSync(path.dirname(fullPath), {recursive: true})
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
    fs.writeFileSync(fullPath, buf)
    return {
      id: `art-${randomUUID().slice(0, 8)}`,
      kind,
      storage_ref: storageRef,
      sha256: createHash('sha256').update(buf).digest('hex'),
      size_bytes: buf.length,
      mime_type: mimeType
    }
  }

  createTask({
    prompt,
    sourceSurface = 'mac',
    contextMeta = null,
    attachments = [],
    idempotencyKey = null,
    externalConversationId = null,
    agentSessionId = null,
    hubTaskId = null,
    nowMs = Date.now()
  }) {
    const safePrompt = String(prompt ?? '').trim()
    if (!safePrompt) {
      throw Object.assign(new Error('任务需求内容不能为空'), {status: 400, code: 'EMPTY_PROMPT'})
    }
    const idemKey = String(idempotencyKey || `idem-${randomUUID()}`).trim()
    const existing = this.getTaskByIdempotencyKey(idemKey)
    if (existing) {
      return {task: existing, deduplicated: true}
    }

    const now = utcNowIso(nowMs)
    const taskId = `jtask-${randomUUID().slice(0, 12)}`
    const surface = ['mac', 'android', 'web'].includes(sourceSurface) ? sourceSurface : 'mac'
    const normalizedCtx = {
      app_name: contextMeta?.app_name ?? null,
      window_title: contextMeta?.window_title ?? null,
      selected_text: contextMeta?.selected_text ?? null,
      page_url: contextMeta?.page_url ?? null,
      captured_at: contextMeta?.captured_at ?? (contextMeta ? now : null),
      user_confirmed_context: Boolean(contextMeta?.user_confirmed_context)
    }

    const ev = this.appendEvent({
      eventType: 'task.created',
      taskId,
      idempotencyKey: idemKey,
      timestamp: now,
      payload: {status: 'created', source_surface: surface},
      emit: false
    })

    const hubMap = mapJarvisToHubStatus('created')
    const task = {
      contract_version: JARVIS_CONTRACT_VERSION,
      task_id: taskId,
      idempotency_key: idemKey,
      seq: ev.seq,
      status: 'created',
      hub_status: hubMap.hub_status,
      external_conversation_id: externalConversationId,
      agent_session_id: agentSessionId,
      original_prompt: safePrompt,
      source_surface: surface,
      context_meta: normalizedCtx,
      attachments: Array.isArray(attachments) ? attachments : [],
      routing_decision: null,
      executor_ref: null,
      progress_summary: {
        current_step: '已接收请求，准备进行透明路由',
        percent: 0,
        timeline_events: [
          {at: now, stage: 'created', summary: `从 ${surface} 入口创建任务`}
        ],
        subtask_states: []
      },
      final_result: null,
      quota_usage: {
        pool_name: 'none',
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        quota_pct_delta: 0,
        duration_ms: 0,
        breakdown: []
      },
      failure_info: null,
      pending_confirmation: null,
      orchestration_view: null,
      created_at: now,
      updated_at: now,
      routed_at: null,
      started_at: null,
      completed_at: null
    }

    const valid = validateJarvisTaskInvariants(task)
    if (!valid.ok) {
      throw new Error(`Invalid created JarvisTask: ${JSON.stringify(valid.errors)}`)
    }

    this._stmts.insertTask.run(
      task.task_id,
      task.idempotency_key,
      task.seq,
      task.status,
      task.hub_status,
      hubTaskId,
      task.external_conversation_id,
      task.agent_session_id,
      task.source_surface,
      task.original_prompt,
      null,
      null,
      task.created_at,
      task.updated_at,
      task.routed_at,
      task.started_at,
      task.completed_at,
      JSON.stringify(task)
    )
    this._trackTaskStatus(task.task_id, task.status)
    this._bumpMutation()

    this.onEvent?.({...ev, payload: {...ev.payload, task}})
    return {task, deduplicated: false}
  }

  /**
   * Zero-Block Fast-Lane Launch: collapses created -> routed -> running into ONE schema-valid
   * task object and ONE deferred SQLite transaction flushed on `setImmediate` (or immediately on
   * any subsequent read/write/cancel barrier). Lets Magpie SSE fire at t < 2ms!
   */
  createRunningTaskFast({
    prompt,
    sourceSurface = 'mac',
    contextMeta = null,
    idempotencyKey = null,
    externalConversationId = null,
    agentSessionId = null,
    hubTaskId = null,
    routingDecision,
    executorRef,
    progressStep = '正在思考并生成回复…',
    progressPercent = 35,
    timelineSummary = null,
    nowMs = Date.now()
  }) {
    const safePrompt = String(prompt ?? '').trim()
    if (!safePrompt) {
      throw Object.assign(new Error('任务需求内容不能为空'), {status: 400, code: 'EMPTY_PROMPT'})
    }
    const hasCallerIdem = Boolean(idempotencyKey)
    const idemKey = hasCallerIdem ? String(idempotencyKey).trim() : `idem-${randomUUID()}`
    if (hasCallerIdem) {
      const existing = this.getTaskByIdempotencyKey(idemKey)
      if (existing) {
        return {task: existing, deduplicated: true}
      }
    }

    const now = utcNowIso(nowMs)
    const taskId = `jtask-${randomUUID().slice(0, 12)}`
    const surface = ['mac', 'android', 'web'].includes(sourceSurface) ? sourceSurface : 'mac'
    const normalizedCtx = {
      app_name: contextMeta?.app_name ?? null,
      window_title: contextMeta?.window_title ?? null,
      selected_text: contextMeta?.selected_text ?? null,
      page_url: contextMeta?.page_url ?? null,
      captured_at: contextMeta?.captured_at ?? (contextMeta ? now : null),
      user_confirmed_context: Boolean(contextMeta?.user_confirmed_context)
    }

    const seq = ++this._seqCounter
    const hubMap = mapJarvisToHubStatus('running')
    const timelineEvents = [
      {at: now, stage: 'created', summary: `从 ${surface} 入口创建任务`},
      {at: now, stage: 'routed', summary: redactJarvis(routingDecision?.reason_text || '透明路由完成', this.cfg)},
      {at: now, stage: 'running', summary: redactJarvis(timelineSummary || progressStep, this.cfg)}
    ]
    const task = {
      contract_version: JARVIS_CONTRACT_VERSION,
      task_id: taskId,
      idempotency_key: idemKey,
      seq,
      status: 'running',
      hub_status: hubMap.hub_status,
      external_conversation_id: externalConversationId,
      agent_session_id: agentSessionId,
      original_prompt: safePrompt,
      source_surface: surface,
      context_meta: normalizedCtx,
      attachments: [],
      routing_decision: routingDecision,
      executor_ref: executorRef,
      progress_summary: {
        current_step: progressStep,
        percent: Math.max(0, Math.min(100, Math.trunc(progressPercent))),
        timeline_events: timelineEvents,
        subtask_states: []
      },
      final_result: null,
      quota_usage: {
        pool_name: 'none',
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        quota_pct_delta: 0,
        duration_ms: 0,
        breakdown: []
      },
      failure_info: null,
      pending_confirmation: null,
      orchestration_view: null,
      created_at: now,
      updated_at: now,
      routed_at: now,
      started_at: now,
      completed_at: null
    }

    const valid = validateJarvisTaskInvariants(task)
    if (!valid.ok) {
      this._seqCounter -= 1
      throw new Error(`Invalid fast-lane JarvisTask: ${JSON.stringify(valid.errors)}`)
    }

    const evPayload = {
      status: 'running',
      hub_status: task.hub_status,
      target_executor: routingDecision?.target_executor || null,
      reason_text: routingDecision?.reason_text || null,
      progress_percent: task.progress_summary.percent,
      current_step: task.progress_summary.current_step,
      risk_level: null,
      confirmation_id: null
    }
    const ev = {
      contract_version: JARVIS_CONTRACT_VERSION,
      seq,
      epoch: this.epoch,
      event_type: 'task.running',
      task_id: taskId,
      timestamp: now,
      idempotency_key: idemKey,
      payload: evPayload
    }

    this._trackTaskStatus(taskId, 'running')
    this._inMemoryTasks.set(taskId, task)
    this._inMemoryIdemKeys.set(idemKey, task)
    this._bumpMutation()
    this._pendingFastWrites.push({task, ev, hubTaskId})
    if (!this._fastFlushScheduled) {
      this._fastFlushScheduled = true
      setImmediate(() => {
        try { this.flushPendingFastWrites() } catch {}
      })
    }

    this.onEvent?.({...ev, payload: {...evPayload, task}})
    return {task, deduplicated: false}
  }

  transitionTask(taskId, {
    toStatus,
    routingDecision,
    executorRef,
    progressStep,
    progressPercent,
    timelineSummary,
    finalResult,
    quotaUsage,
    failureInfo,
    pendingConfirmation,
    orchestrationView,
    externalConversationId,
    agentSessionId,
    hubTaskId,
    nowMs = Date.now()
  }) {
    const current = this.getTask(taskId)
    if (!current) {
      throw Object.assign(new Error(`任务不存在: ${taskId}`), {status: 404, code: 'TASK_NOT_FOUND'})
    }
    const nextStatus = toStatus || current.status
    if (nextStatus !== current.status && !isValidJarvisTransition(current.status, nextStatus)) {
      throw Object.assign(
        new Error(`非法状态转换: ${current.status} -> ${nextStatus}`),
        {status: 409, code: 'INVALID_STATUS_TRANSITION'}
      )
    }

    const now = utcNowIso(nowMs)
    const hubMap = mapJarvisToHubStatus(nextStatus)
    const timeline = [...current.progress_summary.timeline_events]
    if (timelineSummary) {
      timeline.push({at: now, stage: nextStatus, summary: redactJarvis(timelineSummary, this.cfg)})
    }

    const next = {
      ...current,
      status: nextStatus,
      hub_status: hubMap.hub_status,
      external_conversation_id: externalConversationId !== undefined ? externalConversationId : current.external_conversation_id,
      agent_session_id: agentSessionId !== undefined ? agentSessionId : current.agent_session_id,
      routing_decision: routingDecision !== undefined ? routingDecision : current.routing_decision,
      executor_ref: executorRef !== undefined ? executorRef : current.executor_ref,
      progress_summary: {
        ...current.progress_summary,
        current_step: progressStep || current.progress_summary.current_step,
        percent: progressPercent !== undefined ? Math.max(0, Math.min(100, Math.trunc(progressPercent))) : current.progress_summary.percent,
        timeline_events: timeline.slice(-40)
      },
      final_result: finalResult !== undefined ? finalResult : current.final_result,
      quota_usage: quotaUsage !== undefined ? quotaUsage : current.quota_usage,
      failure_info: failureInfo !== undefined ? failureInfo : (nextStatus === 'routed' || nextStatus === 'running' || nextStatus === 'completed' ? null : current.failure_info),
      pending_confirmation: pendingConfirmation !== undefined ? pendingConfirmation : (nextStatus === 'awaiting_confirmation' ? current.pending_confirmation : null),
      orchestration_view: orchestrationView !== undefined ? orchestrationView : current.orchestration_view,
      updated_at: now,
      routed_at: nextStatus === 'routed' && !current.routed_at ? now : current.routed_at,
      started_at: nextStatus === 'running' && !current.started_at ? now : current.started_at,
      completed_at: ['completed', 'failed', 'cancelled'].includes(nextStatus) ? now : (nextStatus === 'routed' ? null : current.completed_at)
    }

    const eventType = nextStatus === current.status ? 'task.progress' : `task.${nextStatus}`
    const payload = {
      status: next.status,
      hub_status: next.hub_status,
      target_executor: next.routing_decision?.target_executor || null,
      reason_text: next.routing_decision?.reason_text || null,
      progress_percent: next.progress_summary.percent,
      current_step: next.progress_summary.current_step,
      risk_level: next.pending_confirmation?.risk_level || null,
      confirmation_id: next.pending_confirmation?.confirmation_id || null
    }
    return this._persistTask(next, {eventType, payload, hubTaskId})
  }

  _persistTask(task, {eventType, payload, hubTaskId} = {}) {
    const ev = this.appendEvent({
      eventType: eventType || 'task.progress',
      taskId: task.task_id,
      idempotencyKey: task.idempotency_key,
      timestamp: task.updated_at,
      payload: payload || {status: task.status},
      emit: false
    })
    const stamped = {...task, seq: ev.seq}
    const valid = validateJarvisTaskInvariants(stamped)
    if (!valid.ok) {
      throw new Error(`JarvisTask invariant violation on ${stamped.task_id}: ${JSON.stringify(valid.errors)}`)
    }
    this._stmts.updateTask.run(
      stamped.seq,
      stamped.status,
      stamped.hub_status,
      hubTaskId ?? null,
      stamped.external_conversation_id,
      stamped.agent_session_id,
      stamped.routing_decision?.task_type || null,
      stamped.routing_decision?.target_executor || null,
      stamped.updated_at,
      stamped.routed_at,
      stamped.started_at,
      stamped.completed_at,
      JSON.stringify(stamped),
      stamped.task_id
    )
    this._trackTaskStatus(stamped.task_id, stamped.status)
    this._bumpMutation()
    if (stamped.status === 'completed') {
      this._recordCompletedTurnInHistoryCache(stamped)
    }
    this.onEvent?.({...ev, payload: {...ev.payload, task: stamped}})
    return stamped
  }

  createPendingConfirmation({taskId, stepId, riskLevel, targetDeviceId, actionScope, ttlSeconds = 300, nowMs = Date.now()}) {
    const confirmationId = `cfm-${randomUUID().slice(0, 10)}`
    const now = utcNowIso(nowMs)
    const expiresAt = utcNowIso(nowMs + Math.max(60, Math.min(900, Math.trunc(ttlSeconds))) * 1000)
    const scopeSha = computeActionScopeSha256(actionScope)
    this.db.prepare(`
      INSERT INTO jarvis_confirmations (
        confirmation_id, task_id, step_id, risk_level, target_device_id,
        action_scope_json, action_scope_sha256, expires_at, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      confirmationId,
      taskId,
      stepId,
      riskLevel,
      targetDeviceId,
      JSON.stringify(actionScope),
      scopeSha,
      expiresAt,
      now
    )
    return {
      confirmation_id: confirmationId,
      step_id: stepId,
      risk_level: riskLevel,
      target_device_id: targetDeviceId,
      action_scope: actionScope,
      action_scope_sha256: scopeSha,
      expires_at: expiresAt,
      fail_closed: true
    }
  }

  getPendingConfirmation(taskId) {
    const row = this.db.prepare(`
      SELECT * FROM jarvis_confirmations
      WHERE task_id = ? AND status = 'pending'
      ORDER BY created_at DESC LIMIT 1
    `).get(taskId)
    if (!row) return null
    return {
      ...row,
      action_scope: JSON.parse(row.action_scope_json)
    }
  }

  resolveConfirmation(confirmationId, {status, confirmedBy = null, confirmationDevice = null, confirmedAt = utcNowIso(), tokenHash = null}) {
    this.db.prepare(`
      UPDATE jarvis_confirmations
      SET status = ?, confirmed_by = ?, confirmation_device = ?, confirmed_at = ?, token_hash = ?
      WHERE confirmation_id = ?
    `).run(status, confirmedBy, confirmationDevice, confirmedAt, tokenHash, confirmationId)
  }

  saveRollbackSnapshot({taskId, capabilityId, moves, nowMs = Date.now()}) {
    const snapshotId = `snap-${randomUUID().slice(0, 10)}`
    this.db.prepare(`
      INSERT INTO jarvis_snapshots (snapshot_id, task_id, capability_id, moves_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(snapshotId, taskId, capabilityId, JSON.stringify(moves), utcNowIso(nowMs))
    return snapshotId
  }

  getRollbackSnapshot(snapshotId) {
    const row = this.db.prepare('SELECT * FROM jarvis_snapshots WHERE snapshot_id = ?').get(snapshotId)
    if (!row) return null
    return {...row, moves: JSON.parse(row.moves_json)}
  }

  markSnapshotRolledBack(snapshotId, nowMs = Date.now()) {
    this.db.prepare('UPDATE jarvis_snapshots SET rolled_back_at = ? WHERE snapshot_id = ?').run(utcNowIso(nowMs), snapshotId)
  }

  recordAudit({
    taskId,
    initiator,
    routedTo,
    riskLevel,
    actionScope,
    confirmation,
    outcome,
    nowMs = Date.now()
  }) {
    if (this._pendingFastWrites.length > 0) this.flushPendingFastWrites()
    const event = {
      contract_version: JARVIS_CONTRACT_VERSION,
      event_id: `aud-${randomUUID().slice(0, 12)}`,
      task_id: taskId,
      timestamp: utcNowIso(nowMs),
      append_only: true,
      initiator: {
        actor_id: initiator?.actor_id || 'owner',
        surface: ['mac', 'android', 'web'].includes(initiator?.surface) ? initiator.surface : 'mac',
        device_id: initiator?.device_id || 'mac-primary'
      },
      routed_to: {
        executor_id: routedTo?.executor_id || 'jarvis-core',
        executor_type: routedTo?.executor_type || 'agent',
        capability_id: routedTo?.capability_id ?? null,
        model_id: routedTo?.model_id ?? null
      },
      risk_level: riskLevel || 'L0',
      action_scope: {
        summary: redactJarvis(actionScope?.summary || 'task action', this.cfg),
        targets: Array.isArray(actionScope?.targets) ? actionScope.targets.map(t => redactJarvis(String(t), this.cfg)) : [],
        scope_sha256: computeActionScopeSha256(actionScope || {summary: 'empty'})
      },
      confirmation: {
        required: Boolean(confirmation?.required),
        decision: confirmation?.decision || 'not_required',
        confirmed_by: confirmation?.confirmed_by ?? null,
        confirmed_at: confirmation?.confirmed_at ?? null,
        confirmation_device: confirmation?.confirmation_device ?? null,
        token_hash: confirmation?.token_hash ?? null
      },
      outcome: {
        status: outcome?.status || 'succeeded',
        error_code: outcome?.error_code ?? null,
        reason_text: redactJarvis(outcome?.reason_text || 'ok', this.cfg)
      }
    }
    return appendAuditEvent(this.db, event)
  }

  listAuditEvents({taskId = null, riskLevel = null, limit = 100} = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)))
    let sql = 'SELECT raw_json FROM audit_events'
    const clauses = []
    const params = []
    if (taskId) {
      clauses.push('task_id = ?')
      params.push(taskId)
    }
    if (riskLevel) {
      clauses.push('risk_level = ?')
      params.push(riskLevel)
    }
    if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`
    sql += ' ORDER BY timestamp DESC, rowid DESC LIMIT ?'
    params.push(safeLimit)
    return this.db.prepare(sql).all(...params).map(r => JSON.parse(r.raw_json))
  }
}
