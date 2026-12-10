import {randomUUID} from 'node:crypto'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'

export const MEMORY_KINDS = Object.freeze([
  'preference',
  'fact',
  'profile',
  'project',
  'workflow',
  'constraint',
  'note'
])

const MEMORY_KIND_SET = new Set(MEMORY_KINDS)
const STANDING_PREFERENCE_KINDS = new Set(['preference', 'constraint', 'profile'])

export const DEFAULT_JARVIS_MEMORY_POLICY = Object.freeze({
  injectionEnabled: true,
  maxInjectBytes: 2048,
  maxInjectItems: 8,
  maxSingleMemoryBytes: 4096,
  defaultScopes: Object.freeze(['global']),
  includeStandingPreferences: true
})

const SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/
const SOURCE_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._:/ -]{0,63}$/
const TAG_RE = /^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff._:/-]{0,47}$/
const MAX_TAGS_PER_MEMORY = 20
const MAX_TASK_INJECTION_CACHE = 256
const MAX_INJECT_BYTES_MIN = 128
const MAX_INJECT_BYTES_MAX = 16384

const SECRET_RULES = Object.freeze([
  {id: 'pem_private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i},
  {id: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i},
  {id: 'sk_api_key', re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}/i},
  {id: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/},
  {id: 'oauth_or_jwt_token', re: /\b(?:AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]{16,}|1\/\/[0-9A-Za-z._-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/},
  {id: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/},
  {id: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/},
  {id: 'feishu_webhook_token', re: /open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{12,}/i}
])

const SECRET_KV_RE = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?key|private[_-]?key|webhook[_-]?secret|auth[_-]?token|secret[_-]?key|password|passwd|pwd|set-cookie|cookie|authorization|密码|私钥|口令|密钥)\s*["']?\s*[:：=]\s*["']?([^\s"'`,;}\n]{6,})/gi
const REDACTED_PLACEHOLDER_RE = /^(\[已隐藏[^\]]*\]|\[已拦截[^\]]*\]|<redacted>|\*{4,}|x{4,})$/i

export const JARVIS_MEMORY_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_memories (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  tags_json TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL DEFAULT 'global',
  source TEXT NOT NULL DEFAULT 'user',
  content_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT,
  expires_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_jarvis_memories_scope_created ON jarvis_memories(scope, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_memories_kind ON jarvis_memories(kind);
CREATE INDEX IF NOT EXISTS idx_jarvis_memories_expires ON jarvis_memories(expires_at_ms);

CREATE TABLE IF NOT EXISTS jarvis_memory_audit (
  audit_id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN (
    'remember',
    'remember_rejected',
    'forget_id',
    'forget_scope',
    'expire_purge',
    'recall_secret_blocked',
    'inject_context'
  )),
  timestamp TEXT NOT NULL,
  actor TEXT NOT NULL,
  memory_id TEXT,
  scope TEXT,
  affected_count INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_memory_audit_ts ON jarvis_memory_audit(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_memory_audit_action ON jarvis_memory_audit(action, timestamp DESC);
CREATE TRIGGER IF NOT EXISTS trg_jarvis_memory_audit_no_update
  BEFORE UPDATE ON jarvis_memory_audit
  BEGIN
    SELECT RAISE(ABORT, 'jarvis_memory_audit is append-only');
  END;
CREATE TRIGGER IF NOT EXISTS trg_jarvis_memory_audit_no_delete
  BEFORE DELETE ON jarvis_memory_audit
  BEGIN
    SELECT RAISE(ABORT, 'jarvis_memory_audit is append-only');
  END;
`

function utcIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function utf8Bytes(str) {
  return Buffer.byteLength(String(str ?? ''), 'utf8')
}

function truncateUtf8ToBytes(text, maxBytes, ellipsis = '…') {
  const s = String(text ?? '')
  if (maxBytes <= 0) return ''
  if (utf8Bytes(s) <= maxBytes) return s
  const ellBytes = utf8Bytes(ellipsis)
  const targetBytes = Math.max(0, maxBytes - ellBytes)
  if (targetBytes === 0) return ''
  let out = ''
  let used = 0
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (used + chBytes > targetBytes) break
    out += ch
    used += chBytes
  }
  return out ? `${out}${ellipsis}` : ''
}

export function normalizeScope(rawScope, {defaultValue = 'global', allowEmpty = false} = {}) {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    if (allowEmpty) return null
    return defaultValue
  }
  const s = String(rawScope).trim()
  if (!SCOPE_RE.test(s)) {
    throw Object.assign(
      new Error('作用域格式无效，仅允许字母、数字及 . _ : / -（1~64 字符）'),
      {status: 400, code: 'INVALID_MEMORY_SCOPE'}
    )
  }
  return s
}

export function normalizeSource(rawSource) {
  const s = String(rawSource ?? 'user').trim()
  if (!s || !SOURCE_RE.test(s)) {
    throw Object.assign(
      new Error('记忆来源 source 格式无效（1~64 字符）'),
      {status: 400, code: 'INVALID_MEMORY_SOURCE'}
    )
  }
  return s
}

export function normalizeKind(rawKind, {allowEmpty = false} = {}) {
  if (rawKind === undefined || rawKind === null || String(rawKind).trim() === '') {
    return allowEmpty ? null : 'fact'
  }
  const k = String(rawKind).trim().toLowerCase()
  if (!MEMORY_KIND_SET.has(k)) {
    throw Object.assign(
      new Error(`不支持的记忆类型 "${k}"，可选值：${MEMORY_KINDS.join(', ')}`),
      {status: 400, code: 'INVALID_MEMORY_KIND'}
    )
  }
  return k
}

export function normalizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return []
  const list = Array.isArray(rawTags)
    ? rawTags
    : (typeof rawTags === 'string' ? rawTags.split(/[,，\s]+/) : null)
  if (!Array.isArray(list)) {
    throw Object.assign(new Error('标签 tags 必须为字符串数组或逗号分隔字符串'), {status: 400, code: 'INVALID_MEMORY_TAGS'})
  }
  const out = []
  const seen = new Set()
  for (const item of list) {
    const t = String(item ?? '').trim().toLowerCase()
    if (!t) continue
    if (!TAG_RE.test(t)) {
      throw Object.assign(new Error(`标签 "${t.slice(0, 24)}" 格式无效`), {status: 400, code: 'INVALID_MEMORY_TAGS'})
    }
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length > MAX_TAGS_PER_MEMORY) {
      throw Object.assign(new Error(`单条记忆标签数量不能超过 ${MAX_TAGS_PER_MEMORY}`), {status: 400, code: 'TOO_MANY_MEMORY_TAGS'})
    }
  }
  return out
}

export function parseOptionalExpiry({expiresAt, ttlSeconds, nowMs}) {
  const hasExpires = expiresAt !== undefined && expiresAt !== null && String(expiresAt).trim() !== ''
  const hasTtl = ttlSeconds !== undefined && ttlSeconds !== null && String(ttlSeconds).trim() !== ''
  if (!hasExpires && !hasTtl) {
    return {expires_at: null, expires_at_ms: null}
  }
  let ms = null
  if (hasTtl) {
    const sec = Number(ttlSeconds)
    if (!Number.isFinite(sec) || sec <= 0 || sec > 10 * 365 * 86400) {
      throw Object.assign(new Error('ttl_seconds 必须为正数且不超过 10 年'), {status: 400, code: 'INVALID_EXPIRES_AT'})
    }
    ms = Math.floor(nowMs + sec * 1000)
  } else {
    const parsed = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt).trim())
    if (!Number.isFinite(parsed)) {
      throw Object.assign(new Error('expires_at 不是有效的 ISO-8601 时间戳'), {status: 400, code: 'INVALID_EXPIRES_AT'})
    }
    ms = Math.floor(parsed)
  }
  if (ms <= nowMs) {
    throw Object.assign(new Error('expires_at 必须晚于当前时间，拒绝写入已过期记忆'), {status: 400, code: 'MEMORY_ALREADY_EXPIRED'})
  }
  return {expires_at: utcIso(ms), expires_at_ms: ms}
}

export function normalizeJarvisMemoryPolicy(raw = {}) {
  const base = DEFAULT_JARVIS_MEMORY_POLICY
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  let injectionEnabled = src.injectionEnabled !== undefined
    ? Boolean(src.injectionEnabled)
    : (src.injection_enabled !== undefined ? Boolean(src.injection_enabled) : base.injectionEnabled)

  const envFlag = String(process.env.JARVIS_MEMORY_INJECTION_ENABLED ?? '').trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(envFlag)) injectionEnabled = false
  else if (['1', 'true', 'on', 'yes'].includes(envFlag)) injectionEnabled = true

  const rawMaxBytes = Number(src.maxInjectBytes ?? src.max_inject_bytes ?? base.maxInjectBytes)
  const maxInjectBytes = Number.isFinite(rawMaxBytes)
    ? Math.max(MAX_INJECT_BYTES_MIN, Math.min(MAX_INJECT_BYTES_MAX, Math.trunc(rawMaxBytes)))
    : base.maxInjectBytes

  const rawMaxItems = Number(src.maxInjectItems ?? src.max_inject_items ?? base.maxInjectItems)
  const maxInjectItems = Number.isFinite(rawMaxItems)
    ? Math.max(1, Math.min(32, Math.trunc(rawMaxItems)))
    : base.maxInjectItems

  const rawSingleBytes = Number(src.maxSingleMemoryBytes ?? src.max_single_memory_bytes ?? base.maxSingleMemoryBytes)
  const maxSingleMemoryBytes = Number.isFinite(rawSingleBytes)
    ? Math.max(256, Math.min(16384, Math.trunc(rawSingleBytes)))
    : base.maxSingleMemoryBytes

  const rawScopes = src.defaultScopes ?? src.default_scopes ?? base.defaultScopes
  const defaultScopes = Array.isArray(rawScopes)
    ? [...new Set(rawScopes.map(s => String(s || '').trim()).filter(s => SCOPE_RE.test(s)))]
    : [...base.defaultScopes]
  if (defaultScopes.length === 0) defaultScopes.push('global')

  const includeStandingPreferences = src.includeStandingPreferences !== undefined
    ? Boolean(src.includeStandingPreferences)
    : (src.include_standing_preferences !== undefined ? Boolean(src.include_standing_preferences) : base.includeStandingPreferences)

  return {
    injectionEnabled,
    maxInjectBytes,
    maxInjectItems,
    maxSingleMemoryBytes,
    defaultScopes,
    includeStandingPreferences
  }
}

export function scanMemoryForSecrets(text, cfg = {}) {
  const s = String(text ?? '')
  if (!s) return {hit: false, rules: []}
  const rules = []

  const runtimeSecrets = [
    cfg?.token,
    cfg?.readOnlyToken,
    cfg?.dotToken,
    cfg?.gemini?.apiKey,
    cfg?.directProvider?.apiKey,
    process.env.AGENT_CONSOLE_OPENAI_API_KEY,
    process.env.OPENAI_API_KEY
  ].filter(v => typeof v === 'string' && v.length >= 8)

  for (const secret of runtimeSecrets) {
    if (s.includes(secret)) {
      rules.push('runtime_config_secret')
      break
    }
  }

  for (const rule of SECRET_RULES) {
    if (rule.re.test(s)) rules.push(rule.id)
  }

  SECRET_KV_RE.lastIndex = 0
  let kvMatch
  while ((kvMatch = SECRET_KV_RE.exec(s)) !== null) {
    const val = String(kvMatch[1] || '').trim()
    if (val && !REDACTED_PLACEHOLDER_RE.test(val)) {
      rules.push('secret_kv_assignment')
      break
    }
  }

  return {hit: rules.length > 0, rules: [...new Set(rules)]}
}

function sanitizeQueryForSearch(rawQuery, cfg = {}) {
  let out = String(rawQuery ?? '')
  const runtimeSecrets = [
    cfg?.token,
    cfg?.readOnlyToken,
    cfg?.dotToken,
    cfg?.gemini?.apiKey,
    cfg?.directProvider?.apiKey,
    process.env.AGENT_CONSOLE_OPENAI_API_KEY,
    process.env.OPENAI_API_KEY
  ].filter(v => typeof v === 'string' && v.length >= 8)
  for (const secret of runtimeSecrets) {
    out = out.replaceAll(secret, ' ')
  }
  for (const rule of SECRET_RULES) {
    out = out.replace(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`), ' ')
  }
  out = out.replace(SECRET_KV_RE, ' ')
  return out.replace(/\s+/g, ' ').trim()
}

export function scanMemoryEntryForSecrets({content = '', tags = [], scope = '', source = ''}, cfg = {}) {
  const parts = [String(content || ''), String(scope || ''), String(source || ''), ...(Array.isArray(tags) ? tags.map(String) : [])]
  const combined = parts.join('\n')
  return scanMemoryForSecrets(combined, cfg)
}

export function extractSearchTerms(rawQuery) {
  const normalized = String(rawQuery ?? '').trim().toLowerCase()
  if (!normalized) return {full: '', words: [], bigrams: []}
  const words = new Set()
  const bigrams = new Set()

  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._:/-]{1,}/g)) {
    words.add(m[0])
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    if (run.length === 1) {
      words.add(run)
    } else {
      words.add(run)
      for (let i = 0; i < run.length - 1; i++) {
        bigrams.add(run.slice(i, i + 2))
      }
    }
  }
  if (words.size === 0 && bigrams.size === 0 && normalized.length > 0) {
    words.add(normalized)
  }
  return {
    full: normalized,
    words: [...words].slice(0, 32),
    bigrams: [...bigrams].slice(0, 48)
  }
}

function scoreCandidate(mem, {terms, filterTags, nowMs}) {
  const contentLower = mem.content.toLowerCase()
  const tagsLower = mem.tags.map(t => t.toLowerCase())
  const tagsJoined = tagsLower.join(' ')

  let keywordScore = 0
  let matchedUnits = 0
  const totalUnits = terms.words.length + terms.bigrams.length

  if (terms.full) {
    if (terms.full.length >= 2 && contentLower.includes(terms.full)) keywordScore += 6
    if (tagsLower.includes(terms.full)) keywordScore += 5
    for (const w of terms.words) {
      let hit = false
      if (tagsLower.includes(w)) {
        keywordScore += 3.5
        hit = true
      } else if (tagsJoined.includes(w)) {
        keywordScore += 1.8
        hit = true
      }
      if (contentLower.includes(w)) {
        keywordScore += 2.2
        hit = true
      }
      if (hit) matchedUnits += 1
    }
    for (const bg of terms.bigrams) {
      let hit = false
      if (tagsJoined.includes(bg)) {
        keywordScore += 1.2
        hit = true
      }
      if (contentLower.includes(bg)) {
        keywordScore += 0.9
        hit = true
      }
      if (hit) matchedUnits += 1
    }
    if (totalUnits > 0 && matchedUnits > 0) {
      keywordScore += (matchedUnits / totalUnits) * 4
    }
  }

  let tagScore = 0
  let matchedFilterTags = 0
  if (filterTags.length > 0) {
    for (const ft of filterTags) {
      if (tagsLower.includes(ft)) {
        tagScore += 4
        matchedFilterTags += 1
      }
    }
  }

  const ageHours = Math.max(0, (nowMs - Number(mem.created_at_ms || 0)) / 3_600_000)
  // Smooth monotonic recency score in (0, 1]: newer always scores higher than older
  const freshnessScore = Number((1 / (1 + ageHours / 168)).toFixed(6))

  return {
    keywordScore: Number(keywordScore.toFixed(4)),
    tagScore: Number(tagScore.toFixed(4)),
    matchedFilterTags,
    freshnessScore
  }
}

function hydrateRow(row) {
  let tags = []
  try {
    const parsed = JSON.parse(row.tags_json || '[]')
    if (Array.isArray(parsed)) tags = parsed.map(String)
  } catch {}
  return {
    id: row.id,
    content: row.content,
    kind: row.kind,
    tags,
    scope: row.scope,
    source: row.source,
    content_bytes: Number(row.content_bytes || utf8Bytes(row.content)),
    created_at: row.created_at,
    created_at_ms: Number(row.created_at_ms || Date.parse(row.created_at) || 0),
    updated_at: row.updated_at,
    expires_at: row.expires_at ?? null
  }
}

function publicMemoryView(mem, extra = {}) {
  return {
    id: mem.id,
    content: mem.content,
    kind: mem.kind,
    tags: mem.tags,
    scope: mem.scope,
    source: mem.source,
    content_bytes: mem.content_bytes,
    created_at: mem.created_at,
    updated_at: mem.updated_at,
    expires_at: mem.expires_at ?? null,
    ...extra
  }
}

function formatMemoryLine(mem) {
  const tagSuffix = mem.tags.length > 0 ? `|tags:${mem.tags.slice(0, 4).join(',')}` : ''
  const expSuffix = mem.expires_at ? `|exp:${mem.expires_at}` : ''
  return `- [${mem.kind}|scope:${mem.scope}|src:${mem.source}|${mem.created_at}${tagSuffix}${expSuffix}] ${mem.content}`
}

export function ensureMemoryTables(db) {
  db.exec(JARVIS_MEMORY_DDL)
}

export class JarvisMemoryStore {
  constructor(db, {cfg = {}, getPolicy = null, nowFn = () => Date.now()} = {}) {
    if (!db) throw new Error('JarvisMemoryStore requires a DatabaseSync instance')
    this.db = db
    this.cfg = cfg || {}
    this._getPolicyFn = typeof getPolicy === 'function' ? getPolicy : null
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()
    this._taskInjections = new Map()
    this._telemetry = {
      total_injections: 0,
      total_injected_items: 0,
      total_truncated_injections: 0,
      total_blocked_secrets: 0,
      last_injection: null
    }

    ensureMemoryTables(this.db)

    this._stmts = {
      insertMemory: this.db.prepare(`
        INSERT INTO jarvis_memories (
          id, content, kind, tags_json, scope, source, content_bytes,
          created_at, created_at_ms, updated_at, expires_at, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getById: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes,
               created_at, created_at_ms, updated_at, expires_at, expires_at_ms
        FROM jarvis_memories
        WHERE id = ?
      `),
      listExpiredMeta: this.db.prepare(`
        SELECT id, scope FROM jarvis_memories
        WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?
      `),
      deleteExpired: this.db.prepare(`
        DELETE FROM jarvis_memories
        WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?
      `),
      selectActiveAll: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes,
               created_at, created_at_ms, updated_at, expires_at, expires_at_ms
        FROM jarvis_memories
        WHERE expires_at_ms IS NULL OR expires_at_ms > ?
        ORDER BY created_at_ms DESC, id ASC
      `),
      selectMetaById: this.db.prepare('SELECT id, scope FROM jarvis_memories WHERE id = ?'),
      deleteById: this.db.prepare('DELETE FROM jarvis_memories WHERE id = ?'),
      selectMetaByScope: this.db.prepare('SELECT id, scope FROM jarvis_memories WHERE scope = ?'),
      deleteByScope: this.db.prepare('DELETE FROM jarvis_memories WHERE scope = ?'),
      insertAudit: this.db.prepare(`
        INSERT INTO jarvis_memory_audit (
          audit_id, action, timestamp, actor, memory_id, scope, affected_count, detail_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      countAudit: this.db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_audit')
    }
  }

  getPolicy() {
    const raw = this._getPolicyFn ? this._getPolicyFn() : (this.cfg?.jarvisMemory || {})
    return normalizeJarvisMemoryPolicy(raw)
  }

  _recordAudit({action, actor = 'system', memoryId = null, scope = null, affectedCount = 0, detail = {}, nowMs = this.nowFn()}) {
    // Strictly never store plaintext memory content in audit detail!
    const safeDetail = {...detail}
    delete safeDetail.content
    delete safeDetail.raw
    delete safeDetail.secret
    const auditId = `maud-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const ts = utcIso(nowMs)
    this._stmts.insertAudit.run(
      auditId,
      action,
      ts,
      String(actor || 'system').slice(0, 64),
      memoryId ? String(memoryId) : null,
      scope ? String(scope) : null,
      Math.max(0, Math.trunc(Number(affectedCount || 0))),
      JSON.stringify(safeDetail)
    )
    return {
      audit_id: auditId,
      action,
      timestamp: ts,
      actor: String(actor || 'system').slice(0, 64),
      memory_id: memoryId ? String(memoryId) : null,
      scope: scope ? String(scope) : null,
      affected_count: Math.max(0, Math.trunc(Number(affectedCount || 0))),
      detail: safeDetail
    }
  }

  _cacheTaskInjection(taskId, meta) {
    if (!taskId) return
    this._taskInjections.delete(taskId)
    if (this._taskInjections.size >= MAX_TASK_INJECTION_CACHE) {
      const oldest = this._taskInjections.keys().next().value
      if (oldest !== undefined) this._taskInjections.delete(oldest)
    }
    this._taskInjections.set(taskId, meta)
  }

  getTaskInjectionMeta(taskId) {
    if (!taskId) return null
    return this._taskInjections.get(taskId) || null
  }

  remember({
    content,
    kind,
    type,
    tags = [],
    scope = 'global',
    source = 'user',
    expiresAt,
    expires_at,
    ttlSeconds,
    ttl_seconds,
    actor = 'owner',
    nowMs = this.nowFn()
  } = {}) {
    const policy = this.getPolicy()
    const safeContent = String(content ?? '').trim()
    if (!safeContent) {
      throw Object.assign(new Error('记忆内容 content 不能为空'), {status: 400, code: 'EMPTY_MEMORY_CONTENT'})
    }
    const contentBytes = utf8Bytes(safeContent)
    if (contentBytes > policy.maxSingleMemoryBytes) {
      throw Object.assign(
        new Error(`单条记忆超过字节上限（${contentBytes}B > ${policy.maxSingleMemoryBytes}B）`),
        {status: 400, code: 'MEMORY_CONTENT_TOO_LARGE'}
      )
    }

    const normKind = normalizeKind(kind ?? type ?? 'fact')
    const normTags = normalizeTags(tags)
    const normScope = normalizeScope(scope, {defaultValue: 'global'})
    const normSource = normalizeSource(source)
    const expiry = parseOptionalExpiry({
      expiresAt: expiresAt ?? expires_at,
      ttlSeconds: ttlSeconds ?? ttl_seconds,
      nowMs
    })

    // Mandatory secret/token self-check BEFORE writing anything to SQLite
    const secretScan = scanMemoryEntryForSecrets(
      {content: safeContent, tags: normTags, scope: normScope, source: normSource},
      this.cfg
    )
    if (secretScan.hit) {
      this._recordAudit({
        action: 'remember_rejected',
        actor,
        memoryId: null,
        scope: normScope,
        affectedCount: 0,
        detail: {
          reason: 'secret_pattern_matched',
          rules: secretScan.rules,
          kind: normKind,
          source: normSource,
          content_bytes: contentBytes
        },
        nowMs
      })
      throw Object.assign(
        new Error(`拒绝写入记忆：检测到敏感密钥/令牌模式（${secretScan.rules.join(', ')}）`),
        {status: 400, code: 'MEMORY_SECRET_REJECTED', details: {rules: secretScan.rules}}
      )
    }

    const id = `mem-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const createdAt = utcIso(nowMs)
    const createdAtMs = Math.floor(nowMs)

    this._stmts.insertMemory.run(
      id,
      safeContent,
      normKind,
      JSON.stringify(normTags),
      normScope,
      normSource,
      contentBytes,
      createdAt,
      createdAtMs,
      createdAt,
      expiry.expires_at,
      expiry.expires_at_ms
    )

    this._recordAudit({
      action: 'remember',
      actor,
      memoryId: id,
      scope: normScope,
      affectedCount: 1,
      detail: {
        kind: normKind,
        source: normSource,
        tags_count: normTags.length,
        content_bytes: contentBytes,
        has_expiry: Boolean(expiry.expires_at),
        expires_at: expiry.expires_at
      },
      nowMs
    })

    return {
      id,
      content: safeContent,
      kind: normKind,
      tags: normTags,
      scope: normScope,
      source: normSource,
      content_bytes: contentBytes,
      created_at: createdAt,
      updated_at: createdAt,
      expires_at: expiry.expires_at
    }
  }

  purgeExpired({nowMs = this.nowFn(), actor = 'system_expiry'} = {}) {
    const cutoff = Math.floor(nowMs)
    const expiredRows = this._stmts.listExpiredMeta.all(cutoff)
    if (expiredRows.length === 0) {
      return {purged_count: 0, purged_ids: [], scopes: [], audited: false}
    }
    const purgedIds = expiredRows.map(r => r.id)
    const scopes = [...new Set(expiredRows.map(r => r.scope))]
    this._stmts.deleteExpired.run(cutoff)
    const audit = this._recordAudit({
      action: 'expire_purge',
      actor,
      memoryId: purgedIds.length === 1 ? purgedIds[0] : null,
      scope: scopes.length === 1 ? scopes[0] : null,
      affectedCount: purgedIds.length,
      detail: {
        reason: 'expired',
        expired_ids: purgedIds.slice(0, 64),
        scopes
      },
      nowMs
    })
    return {
      purged_count: purgedIds.length,
      purged_ids: purgedIds,
      scopes,
      audited: true,
      audit_id: audit.audit_id
    }
  }

  forget({id = null, ids = null, scope = null, actor = 'owner', reason = 'explicit_forget', nowMs = this.nowFn()} = {}) {
    const safeId = id !== null && id !== undefined ? String(id).trim() : ''
    const safeIds = Array.isArray(ids) ? [...new Set(ids.map(x => String(x || '').trim()).filter(Boolean))] : []
    const safeScope = scope !== null && scope !== undefined && String(scope).trim() !== ''
      ? normalizeScope(scope)
      : null

    if (!safeId && safeIds.length === 0 && !safeScope) {
      throw Object.assign(new Error('遗忘操作必须指定 id、ids 或 scope'), {status: 400, code: 'INVALID_FORGET_SELECTOR'})
    }

    const deletedIds = []
    const scopes = new Set()

    if (safeId || safeIds.length > 0) {
      const targetIds = safeId ? [...new Set([safeId, ...safeIds])] : safeIds
      for (const tid of targetIds) {
        const meta = this._stmts.selectMetaById.get(tid)
        if (!meta) continue
        // Hard delete: physically remove row from SQLite (never soft-delete!)
        this._stmts.deleteById.run(tid)
        deletedIds.push(meta.id)
        scopes.add(meta.scope)
      }
      const audit = this._recordAudit({
        action: 'forget_id',
        actor,
        memoryId: targetIds.length === 1 ? targetIds[0] : null,
        scope: scopes.size === 1 ? [...scopes][0] : null,
        affectedCount: deletedIds.length,
        detail: {
          reason: String(reason || 'explicit_forget').slice(0, 64),
          requested_ids: targetIds.slice(0, 64),
          deleted_ids: deletedIds.slice(0, 64),
          scopes: [...scopes],
          hard_deleted: true
        },
        nowMs
      })
      return {
        ok: true,
        hard_deleted: true,
        deleted_count: deletedIds.length,
        deleted_ids: deletedIds,
        scope: scopes.size === 1 ? [...scopes][0] : null,
        audited: true,
        audit_id: audit.audit_id
      }
    }

    const matching = this._stmts.selectMetaByScope.all(safeScope)
    for (const row of matching) {
      deletedIds.push(row.id)
      scopes.add(row.scope)
    }
    if (matching.length > 0) {
      this._stmts.deleteByScope.run(safeScope)
    }
    const audit = this._recordAudit({
      action: 'forget_scope',
      actor,
      memoryId: null,
      scope: safeScope,
      affectedCount: deletedIds.length,
      detail: {
        reason: String(reason || 'explicit_forget_scope').slice(0, 64),
        deleted_ids: deletedIds.slice(0, 64),
        hard_deleted: true
      },
      nowMs
    })
    return {
      ok: true,
      hard_deleted: true,
      deleted_count: deletedIds.length,
      deleted_ids: deletedIds,
      scope: safeScope,
      audited: true,
      audit_id: audit.audit_id
    }
  }

  getById(id, {nowMs = this.nowFn(), actor = 'reader', checkSecrets = true} = {}) {
    const safeId = String(id ?? '').trim()
    if (!safeId) return null
    const row = this._stmts.getById.get(safeId)
    if (!row) return null
    if (row.expires_at_ms !== null && Number(row.expires_at_ms) <= Math.floor(nowMs)) {
      return null
    }
    const mem = hydrateRow(row)
    if (checkSecrets) {
      const scan = scanMemoryEntryForSecrets(mem, this.cfg)
      if (scan.hit) {
        this._recordAudit({
          action: 'recall_secret_blocked',
          actor,
          memoryId: mem.id,
          scope: mem.scope,
          affectedCount: 1,
          detail: {reason: 'secret_detected_on_read', rules: scan.rules},
          nowMs
        })
        throw Object.assign(
          new Error(`记忆读取被脱敏自检拦截：检测到敏感密钥/令牌模式（${scan.rules.join(', ')}）`),
          {status: 422, code: 'MEMORY_SECRET_DETECTED', details: {memory_id: mem.id, rules: scan.rules}}
        )
      }
    }
    return publicMemoryView(mem)
  }

  list({scope = null, scopes = null, kind = null, tag = null, limit = 50, nowMs = this.nowFn(), actor = 'reader'} = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
    const scopeFilter = this._resolveScopeFilter({scope, scopes})
    const kindFilter = normalizeKind(kind, {allowEmpty: true})
    const tagFilter = tag ? normalizeTags([tag]) : []
    const rows = this._stmts.selectActiveAll.all(Math.floor(nowMs))

    const items = []
    const blockedIds = []
    const blockedRules = new Set()

    for (const row of rows) {
      const mem = hydrateRow(row)
      if (scopeFilter && !scopeFilter.has(mem.scope)) continue
      if (kindFilter && mem.kind !== kindFilter) continue
      if (tagFilter.length > 0 && !tagFilter.every(t => mem.tags.includes(t))) continue

      const scan = scanMemoryEntryForSecrets(mem, this.cfg)
      if (scan.hit) {
        blockedIds.push(mem.id)
        for (const r of scan.rules) blockedRules.add(r)
        this._recordAudit({
          action: 'recall_secret_blocked',
          actor,
          memoryId: mem.id,
          scope: mem.scope,
          affectedCount: 1,
          detail: {reason: 'secret_detected_on_list', rules: scan.rules},
          nowMs
        })
        continue
      }

      items.push(publicMemoryView(mem))
      if (items.length >= safeLimit) break
    }

    return {
      items,
      total: items.length,
      secret_guard: {
        triggered: blockedIds.length > 0,
        code: blockedIds.length > 0 ? 'MEMORY_SECRET_DETECTED' : null,
        blocked_count: blockedIds.length,
        blocked_ids: blockedIds,
        rules: [...blockedRules]
      }
    }
  }

  _resolveScopeFilter({scope = null, scopes = null} = {}) {
    if (Array.isArray(scopes) && scopes.length > 0) {
      return new Set(scopes.map(s => normalizeScope(s)))
    }
    if (typeof scopes === 'string' && scopes.trim()) {
      return new Set(scopes.split(',').map(s => normalizeScope(s.trim())))
    }
    if (scope !== null && scope !== undefined && String(scope).trim() !== '') {
      return new Set([normalizeScope(scope)])
    }
    return null
  }

  recall({
    query = '',
    tags = [],
    scope = null,
    scopes = null,
    kind = null,
    limit = 20,
    budgetBytes = null,
    strictSecretCheck = false,
    purgeExpired = true,
    includeStandingPreferences = false,
    sanitizeQuerySecrets = false,
    nowMs = this.nowFn(),
    actor = 'reader'
  } = {}) {
    const rawQuery = String(query ?? '').trim()
    let effectiveQuery = rawQuery
    if (rawQuery) {
      const qScan = scanMemoryForSecrets(rawQuery, this.cfg)
      if (qScan.hit) {
        if (sanitizeQuerySecrets) {
          effectiveQuery = sanitizeQueryForSearch(rawQuery, this.cfg)
        } else {
          this._recordAudit({
            action: 'recall_secret_blocked',
            actor,
            memoryId: null,
            scope: typeof scope === 'string' ? scope : null,
            affectedCount: 0,
            detail: {reason: 'query_secret_pattern_matched', rules: qScan.rules},
            nowMs
          })
          throw Object.assign(
            new Error(`检索词包含敏感密钥/令牌模式（${qScan.rules.join(', ')}），已拒绝检索`),
            {status: 400, code: 'MEMORY_QUERY_SECRET_REJECTED', details: {rules: qScan.rules}}
          )
        }
      }
    }

    const expirySweep = purgeExpired
      ? this.purgeExpired({nowMs, actor: 'system_expiry'})
      : {purged_count: 0, purged_ids: [], scopes: []}

    const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 20)))
    const scopeFilter = this._resolveScopeFilter({scope, scopes})
    const kindFilter = normalizeKind(kind, {allowEmpty: true})
    const filterTags = normalizeTags(tags)
    const terms = extractSearchTerms(effectiveQuery)

    const rows = this._stmts.selectActiveAll.all(Math.floor(nowMs))
    const scored = []
    const blockedSecretIds = []
    const blockedSecretRules = new Set()
    const redactedHits = []

    for (const row of rows) {
      const mem = hydrateRow(row)
      if (scopeFilter && !scopeFilter.has(mem.scope)) continue
      if (kindFilter && mem.kind !== kindFilter) continue

      const scan = scanMemoryEntryForSecrets(mem, this.cfg)
      if (scan.hit) {
        blockedSecretIds.push(mem.id)
        for (const r of scan.rules) blockedSecretRules.add(r)
        redactedHits.push({
          id: mem.id,
          scope: mem.scope,
          kind: mem.kind,
          source: mem.source,
          created_at: mem.created_at,
          content: '[已拦截:检测到敏感密钥/令牌模式]',
          redacted: true,
          rules: scan.rules
        })
        this._recordAudit({
          action: 'recall_secret_blocked',
          actor,
          memoryId: mem.id,
          scope: mem.scope,
          affectedCount: 1,
          detail: {reason: 'secret_detected_on_recall', rules: scan.rules},
          nowMs
        })
        continue
      }

      const s = scoreCandidate(mem, {terms, filterTags, nowMs})
      if (filterTags.length > 0 && s.matchedFilterTags === 0) continue

      let rankTier = 0
      let totalScore = 0
      if (terms.full) {
        if (s.keywordScore > 0) {
          rankTier = 2
          totalScore = s.keywordScore * 10 + s.tagScore * 5 + s.freshnessScore
        } else if (includeStandingPreferences && STANDING_PREFERENCE_KINDS.has(mem.kind)) {
          rankTier = 1
          const kindBonus = mem.kind === 'constraint' ? 2 : (mem.kind === 'preference' ? 1.5 : 1)
          totalScore = kindBonus + s.tagScore * 5 + s.freshnessScore
        } else {
          continue
        }
      } else {
        rankTier = 1
        totalScore = s.tagScore * 10 + s.freshnessScore
      }

      scored.push({
        mem,
        rankTier,
        totalScore: Number(totalScore.toFixed(6)),
        relevanceScore: Number((s.keywordScore + s.tagScore).toFixed(4)),
        freshnessScore: s.freshnessScore
      })
    }

    if (strictSecretCheck && blockedSecretIds.length > 0) {
      throw Object.assign(
        new Error(`召回脱敏自检拦截：命中 ${blockedSecretIds.length} 条含敏感密钥模式的记忆`),
        {
          status: 422,
          code: 'MEMORY_SECRET_DETECTED',
          details: {
            blocked_count: blockedSecretIds.length,
            blocked_ids: blockedSecretIds,
            rules: [...blockedSecretRules]
          }
        }
      )
    }

    // Deterministic priority order: relevance tier DESC -> combined score DESC -> freshness (created_at_ms) DESC -> id ASC
    scored.sort((a, b) => {
      if (b.rankTier !== a.rankTier) return b.rankTier - a.rankTier
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore
      if (b.mem.created_at_ms !== a.mem.created_at_ms) return b.mem.created_at_ms - a.mem.created_at_ms
      return a.mem.id.localeCompare(b.mem.id)
    })

    const matchedCount = scored.length
    const hasBudget = budgetBytes !== null && budgetBytes !== undefined && Number(budgetBytes) > 0
    const maxBytes = hasBudget ? Math.max(1, Math.trunc(Number(budgetBytes))) : null

    const selected = []
    const dropped = []
    let bytesUsed = 0
    let truncated = false

    for (let i = 0; i < scored.length; i++) {
      const entry = scored[i]
      if (selected.length >= safeLimit) {
        dropped.push(entry)
        truncated = true
        continue
      }
      const lineBytes = utf8Bytes(formatMemoryLine(entry.mem)) + (selected.length > 0 ? 1 : 0)
      if (maxBytes !== null && bytesUsed + lineBytes > maxBytes) {
        truncated = true
        // Stop on first overflow to guarantee strict priority order (never leapfrog higher-ranked items)
        for (let j = i; j < scored.length; j++) dropped.push(scored[j])
        break
      }
      bytesUsed += lineBytes
      selected.push(entry)
    }

    return {
      items: selected.map(e => publicMemoryView(e.mem, {
        relevance_score: e.relevanceScore,
        freshness_score: e.freshnessScore,
        rank_tier: e.rankTier
      })),
      matched_count: matchedCount,
      returned_count: selected.length,
      dropped_count: dropped.length,
      dropped_ids: dropped.map(d => d.mem.id),
      expired_purged_count: expirySweep.purged_count,
      budget: {
        budget_bytes: maxBytes,
        bytes_used: bytesUsed,
        truncated
      },
      secret_guard: {
        triggered: blockedSecretIds.length > 0,
        code: blockedSecretIds.length > 0 ? 'MEMORY_SECRET_DETECTED' : null,
        blocked_count: blockedSecretIds.length,
        blocked_ids: blockedSecretIds,
        rules: [...blockedSecretRules],
        redacted_hits: redactedHits
      }
    }
  }

  buildContextInjection({
    prompt = '',
    taskId = null,
    conversationId = null,
    scope = null,
    scopes = null,
    tags = [],
    budgetBytes = null,
    maxItems = null,
    enabledOverride = null,
    nowMs = this.nowFn(),
    actor = 'jarvis-router'
  } = {}) {
    const policy = this.getPolicy()
    const effectiveBudget = Number.isFinite(Number(budgetBytes)) && Number(budgetBytes) > 0
      ? Math.max(MAX_INJECT_BYTES_MIN, Math.min(MAX_INJECT_BYTES_MAX, Math.trunc(Number(budgetBytes))))
      : policy.maxInjectBytes
    const effectiveMaxItems = Number.isFinite(Number(maxItems)) && Number(maxItems) > 0
      ? Math.max(1, Math.min(32, Math.trunc(Number(maxItems))))
      : policy.maxInjectItems

    const enabled = enabledOverride === false
      ? false
      : (enabledOverride === true ? true : policy.injectionEnabled)

    if (!enabled) {
      const meta = {
        enabled: false,
        reason: 'injection_disabled',
        matched_count: 0,
        injected_count: 0,
        dropped_count: 0,
        blocked_secret_count: 0,
        expired_purged_count: 0,
        bytes_used: 0,
        budget_bytes: effectiveBudget,
        truncated: false,
        scopes_used: [],
        memory_ids: [],
        dropped_ids: [],
        blocked_secret_ids: []
      }
      this._cacheTaskInjection(taskId, meta)
      return {enabled: false, injected: false, text: '', items: [], meta}
    }

    let resolvedScopes = []
    if (Array.isArray(scopes) && scopes.length > 0) {
      resolvedScopes = [...new Set(scopes.map(s => normalizeScope(s)))]
    } else if (scope !== null && scope !== undefined && String(scope).trim() !== '') {
      resolvedScopes = [normalizeScope(scope)]
    } else {
      resolvedScopes = [...policy.defaultScopes]
      const convKey = String(conversationId || '').trim()
      if (convKey && SCOPE_RE.test(`conv:${convKey}`)) {
        resolvedScopes.push(`conv:${convKey}`)
      }
      resolvedScopes = [...new Set(resolvedScopes)]
    }

    const recalled = this.recall({
      query: prompt,
      tags,
      scopes: resolvedScopes,
      limit: Math.max(effectiveMaxItems * 3, 24),
      budgetBytes: null,
      strictSecretCheck: false,
      purgeExpired: true,
      includeStandingPreferences: policy.includeStandingPreferences,
      sanitizeQuerySecrets: true,
      nowMs,
      actor
    })

    const header = '【已显式保存的长期记忆（本地优先 · 仅供上下文参考）】'
    const headerBytes = utf8Bytes(header)

    const injectedItems = []
    const droppedIds = []
    const lines = [header]
    let usedBytes = headerBytes
    let truncated = false
    let itemTruncated = false

    if (headerBytes <= effectiveBudget && recalled.items.length > 0) {
      for (let i = 0; i < recalled.items.length; i++) {
        const item = recalled.items[i]
        if (injectedItems.length >= effectiveMaxItems) {
          truncated = true
          for (let j = i; j < recalled.items.length; j++) droppedIds.push(recalled.items[j].id)
          break
        }
        const line = formatMemoryLine(item)
        const lineWithNlBytes = 1 + utf8Bytes(line)
        if (usedBytes + lineWithNlBytes <= effectiveBudget) {
          lines.push(line)
          usedBytes += lineWithNlBytes
          injectedItems.push(item)
        } else if (injectedItems.length === 0) {
          const remaining = effectiveBudget - usedBytes - 1
          const prefix = formatMemoryLine({...item, content: ''})
          const availForContent = remaining - utf8Bytes(prefix)
          if (availForContent >= 16) {
            const clipped = truncateUtf8ToBytes(item.content, availForContent)
            if (clipped) {
              const clippedLine = `${prefix}${clipped}`
              lines.push(clippedLine)
              usedBytes += 1 + utf8Bytes(clippedLine)
              injectedItems.push({...item, content: clipped, truncated: true})
              itemTruncated = true
            }
          }
          truncated = true
          for (let j = injectedItems.length; j < recalled.items.length; j++) droppedIds.push(recalled.items[j].id)
          break
        } else {
          truncated = true
          for (let j = i; j < recalled.items.length; j++) droppedIds.push(recalled.items[j].id)
          break
        }
      }
    } else if (recalled.items.length > 0) {
      truncated = true
      for (const item of recalled.items) droppedIds.push(item.id)
    }

    let text = ''
    let finalBytes = 0
    if (injectedItems.length > 0) {
      if (truncated) {
        const footer = `（记忆已按相关性与新鲜度预算裁剪：注入 ${injectedItems.length}/${recalled.matched_count} 条，预算 ${effectiveBudget}B）`
        const footerWithNlBytes = 1 + utf8Bytes(footer)
        if (usedBytes + footerWithNlBytes <= effectiveBudget) {
          lines.push(footer)
          usedBytes += footerWithNlBytes
        }
      }
      text = lines.join('\n')
      finalBytes = utf8Bytes(text)
    }

    const meta = {
      enabled: true,
      reason: injectedItems.length > 0 ? 'injected' : (recalled.matched_count > 0 ? 'budget_exhausted' : 'no_matching_memories'),
      matched_count: recalled.matched_count,
      injected_count: injectedItems.length,
      dropped_count: droppedIds.length,
      blocked_secret_count: recalled.secret_guard.blocked_count,
      expired_purged_count: recalled.expired_purged_count,
      bytes_used: finalBytes,
      budget_bytes: effectiveBudget,
      truncated,
      item_truncated: itemTruncated,
      scopes_used: resolvedScopes,
      memory_ids: injectedItems.map(i => i.id),
      dropped_ids: droppedIds,
      blocked_secret_ids: recalled.secret_guard.blocked_ids
    }

    this._cacheTaskInjection(taskId, meta)
    this._telemetry.total_injections += 1
    this._telemetry.total_injected_items += injectedItems.length
    if (truncated) this._telemetry.total_truncated_injections += 1
    this._telemetry.total_blocked_secrets += recalled.secret_guard.blocked_count
    this._telemetry.last_injection = {
      timestamp: utcIso(nowMs),
      task_id: taskId || null,
      ...meta
    }

    if (injectedItems.length > 0 || recalled.secret_guard.blocked_count > 0 || truncated) {
      this._recordAudit({
        action: 'inject_context',
        actor,
        memoryId: null,
        scope: resolvedScopes.length === 1 ? resolvedScopes[0] : null,
        affectedCount: injectedItems.length,
        detail: {
          task_id: taskId || null,
          matched_count: meta.matched_count,
          injected_count: meta.injected_count,
          dropped_count: meta.dropped_count,
          blocked_secret_count: meta.blocked_secret_count,
          bytes_used: meta.bytes_used,
          budget_bytes: meta.budget_bytes,
          truncated: meta.truncated,
          scopes_used: meta.scopes_used,
          memory_ids: meta.memory_ids.slice(0, 32)
        },
        nowMs
      })
    }

    return {
      enabled: true,
      injected: injectedItems.length > 0,
      text,
      items: injectedItems,
      meta
    }
  }

  stats({nowMs = this.nowFn()} = {}) {
    const cutoff = Math.floor(nowMs)
    const activeRows = this.db.prepare(`
      SELECT scope, kind, content_bytes FROM jarvis_memories
      WHERE expires_at_ms IS NULL OR expires_at_ms > ?
    `).all(cutoff)
    const expiredRow = this.db.prepare(`
      SELECT COUNT(*) AS n FROM jarvis_memories
      WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?
    `).get(cutoff)
    const auditRow = this._stmts.countAudit.get()

    const byScope = {}
    const byKind = {}
    let totalBytes = 0
    for (const r of activeRows) {
      byScope[r.scope] = (byScope[r.scope] || 0) + 1
      byKind[r.kind] = (byKind[r.kind] || 0) + 1
      totalBytes += Number(r.content_bytes || 0)
    }

    const policy = this.getPolicy()
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      local_only: true,
      explicit_write_only: true,
      active_count: activeRows.length,
      expired_pending_purge: Number(expiredRow?.n || 0),
      total_bytes: totalBytes,
      by_scope: byScope,
      by_kind: byKind,
      audit_count: Number(auditRow?.n || 0),
      policy: {
        injection_enabled: policy.injectionEnabled,
        max_inject_bytes: policy.maxInjectBytes,
        max_inject_items: policy.maxInjectItems,
        max_single_memory_bytes: policy.maxSingleMemoryBytes,
        default_scopes: policy.defaultScopes,
        include_standing_preferences: policy.includeStandingPreferences
      },
      injection_telemetry: {
        total_injections: this._telemetry.total_injections,
        total_injected_items: this._telemetry.total_injected_items,
        total_truncated_injections: this._telemetry.total_truncated_injections,
        total_blocked_secrets: this._telemetry.total_blocked_secrets,
        last_injection: this._telemetry.last_injection
      }
    }
  }

  listAudit({action = null, scope = null, memoryId = null, limit = 100} = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(limit) || 100)))
    const clauses = []
    const params = []
    if (action) {
      clauses.push('action = ?')
      params.push(String(action))
    }
    if (scope) {
      clauses.push('scope = ?')
      params.push(String(scope))
    }
    if (memoryId) {
      clauses.push('memory_id = ?')
      params.push(String(memoryId))
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    params.push(safeLimit)
    const rows = this.db.prepare(`
      SELECT audit_id, action, timestamp, actor, memory_id, scope, affected_count, detail_json
      FROM jarvis_memory_audit
      ${whereSql}
      ORDER BY timestamp DESC, rowid DESC
      LIMIT ?
    `).all(...params)
    return rows.map(r => {
      let detail = {}
      try { detail = JSON.parse(r.detail_json || '{}') } catch {}
      return {
        audit_id: r.audit_id,
        action: r.action,
        timestamp: r.timestamp,
        actor: r.actor,
        memory_id: r.memory_id,
        scope: r.scope,
        affected_count: Number(r.affected_count || 0),
        detail
      }
    })
  }
}
