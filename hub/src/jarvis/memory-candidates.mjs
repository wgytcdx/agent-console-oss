import {randomUUID} from 'node:crypto'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {
  extractSearchTerms,
  normalizeKind,
  normalizeScope,
  normalizeSource,
  normalizeTags,
  parseOptionalExpiry,
  scanMemoryEntryForSecrets,
  scanMemoryForFamilyPrivacy
} from './memory.mjs'

export const DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY = Object.freeze({
  enabled: true,
  retentionDays: 7,
  maxPending: 100,
  maxPendingPerScope: 50,
  duplicateThreshold: 0.65,
  conflictThreshold: 0.35
})

const MIN_RETENTION_SECONDS = 60
const MAX_RETENTION_DAYS = 30
const MAX_RETENTION_SECONDS = MAX_RETENTION_DAYS * 86400
const MAX_SIMILARITY_SCAN_ROWS = 500
const MAX_SIMILARITY_MATCHES = 5
const REASON_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,47}$/

const NEGATION_CUES = Object.freeze([
  '不要', '禁止', '避免', '关闭', '禁用', '取消', '不再', '切勿', '严禁', '不用', '不能', '别用', '无需', '不启用', '不开启',
  'never', "don't", 'do not', 'avoid', 'disable', 'disabled', 'forbid', 'forbidden', 'no longer', 'disallow', 'turn off'
])

const POSITIVE_CUES = Object.freeze([
  '默认', '总是', '必须', '开启', '启用', '优先', '使用', '喜欢', '偏好', '一律', '始终', '坚持', '保持', '打开',
  'always', 'prefer', 'must', 'enable', 'enabled', 'default', 'use', 'turn on'
])

const CONTRAST_GROUPS = Object.freeze([
  {
    id: 'package_manager',
    buckets: [['pnpm'], ['npm'], ['yarn'], ['bun']]
  },
  {
    id: 'language',
    buckets: [
      ['中文', '汉语', '简体中文', '繁体中文', 'chinese', 'zh'],
      ['英文', '英语', 'english', 'en']
    ]
  },
  {
    id: 'verbosity',
    buckets: [
      ['简洁', '简短', '精炼', '简明', 'concise', 'brief', 'short'],
      ['详细', '详尽', '展开', '全面', 'detailed', 'verbose', 'thorough']
    ]
  },
  {
    id: 'theme_mode',
    buckets: [
      ['深色', '暗色', '夜间', 'dark'],
      ['浅色', '亮色', '日间', 'light']
    ]
  },
  {
    id: 'toggle_state',
    buckets: [
      ['开启', '启用', '打开', '自动', 'enabled', 'enable', 'auto', 'true'],
      ['关闭', '禁用', '停用', '手动', 'disabled', 'disable', 'manual', 'false']
    ]
  },
  {
    id: 'locality',
    buckets: [
      ['本地', '离线', 'local', 'offline'],
      ['云端', '在线', '远程', 'cloud', 'online', 'remote']
    ]
  },
  {
    id: 'weekday',
    buckets: [
      ['周一', '星期一', 'monday'],
      ['周二', '星期二', 'tuesday'],
      ['周三', '星期三', 'wednesday'],
      ['周四', '星期四', 'thursday'],
      ['周五', '星期五', 'friday'],
      ['周六', '星期六', 'saturday'],
      ['周日', '周天', '星期日', '星期天', 'sunday']
    ]
  },
  {
    id: 'test_runner',
    buckets: [['vitest'], ['jest'], ['mocha'], ['node:test']]
  },
  {
    id: 'database',
    buckets: [['sqlite'], ['postgres', 'postgresql'], ['mysql'], ['mongodb']]
  }
])

const CONFLICT_SENSITIVE_KINDS = new Set(['preference', 'constraint', 'profile', 'project', 'workflow', 'fact'])

export const JARVIS_MEMORY_CANDIDATES_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_memory_candidates (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  tags_json TEXT NOT NULL DEFAULT '[]',
  scope TEXT NOT NULL DEFAULT 'global',
  source TEXT NOT NULL DEFAULT 'agent',
  content_bytes INTEGER NOT NULL,
  proposed_by TEXT NOT NULL DEFAULT 'agent',
  suggested_expires_at TEXT,
  suggested_expires_at_ms INTEGER,
  suggested_ttl_seconds INTEGER,
  similarity_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  queue_expires_at TEXT NOT NULL,
  queue_expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_mem_cand_scope_created ON jarvis_memory_candidates(scope, created_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_jarvis_mem_cand_queue_expires ON jarvis_memory_candidates(queue_expires_at_ms);

CREATE TABLE IF NOT EXISTS jarvis_memory_candidate_audit (
  audit_id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN (
    'propose',
    'propose_rejected',
    'confirm',
    'confirm_failed',
    'reject',
    'expire_purge',
    'queue_full_rejected'
  )),
  timestamp TEXT NOT NULL,
  actor TEXT NOT NULL,
  candidate_id TEXT,
  memory_id TEXT,
  scope TEXT,
  affected_count INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_mem_cand_audit_ts ON jarvis_memory_candidate_audit(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_jarvis_mem_cand_audit_action ON jarvis_memory_candidate_audit(action, timestamp DESC);
CREATE TRIGGER IF NOT EXISTS trg_jarvis_mem_cand_audit_no_update
  BEFORE UPDATE ON jarvis_memory_candidate_audit
  BEGIN
    SELECT RAISE(ABORT, 'jarvis_memory_candidate_audit is append-only');
  END;
CREATE TRIGGER IF NOT EXISTS trg_jarvis_mem_cand_audit_no_delete
  BEFORE DELETE ON jarvis_memory_candidate_audit
  BEGIN
    SELECT RAISE(ABORT, 'jarvis_memory_candidate_audit is append-only');
  END;
`

function utcIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function utf8Bytes(str) {
  return Buffer.byteLength(String(str ?? ''), 'utf8')
}

function sanitizeReasonCode(rawReason, fallback = 'explicit_reject') {
  const s = String(rawReason ?? '').trim()
  if (!s) return fallback
  if (REASON_CODE_RE.test(s)) return s
  return fallback
}

export function normalizeJarvisMemoryCandidatesPolicy(raw = {}) {
  const base = DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  let enabled = src.enabled !== undefined ? Boolean(src.enabled) : base.enabled
  const envFlag = String(process.env.JARVIS_MEMORY_CANDIDATES_ENABLED ?? '').trim().toLowerCase()
  if (['0', 'false', 'off', 'no'].includes(envFlag)) enabled = false
  else if (['1', 'true', 'on', 'yes'].includes(envFlag)) enabled = true

  const rawRetentionDays = Number(src.retentionDays ?? src.retention_days ?? base.retentionDays)
  const retentionDays = Number.isFinite(rawRetentionDays)
    ? Math.max(1, Math.min(MAX_RETENTION_DAYS, Math.trunc(rawRetentionDays)))
    : base.retentionDays

  const rawRetentionSec = src.retentionSeconds ?? src.retention_seconds
  const parsedSec = rawRetentionSec !== undefined && rawRetentionSec !== null ? Number(rawRetentionSec) : NaN
  const retentionSeconds = Number.isFinite(parsedSec) && parsedSec > 0
    ? Math.max(MIN_RETENTION_SECONDS, Math.min(MAX_RETENTION_SECONDS, Math.trunc(parsedSec)))
    : retentionDays * 86400

  const rawMaxPending = Number(src.maxPending ?? src.max_pending ?? base.maxPending)
  const maxPending = Number.isFinite(rawMaxPending)
    ? Math.max(1, Math.min(1000, Math.trunc(rawMaxPending)))
    : base.maxPending

  const rawMaxPerScope = Number(src.maxPendingPerScope ?? src.max_pending_per_scope ?? base.maxPendingPerScope)
  const maxPendingPerScope = Number.isFinite(rawMaxPerScope)
    ? Math.max(1, Math.min(maxPending, Math.trunc(rawMaxPerScope)))
    : Math.min(base.maxPendingPerScope, maxPending)

  const rawDup = Number(src.duplicateThreshold ?? src.duplicate_threshold ?? base.duplicateThreshold)
  const duplicateThreshold = Number.isFinite(rawDup)
    ? Math.max(0.3, Math.min(0.99, Number(rawDup.toFixed(3))))
    : base.duplicateThreshold

  const rawConf = Number(src.conflictThreshold ?? src.conflict_threshold ?? base.conflictThreshold)
  const conflictThreshold = Number.isFinite(rawConf)
    ? Math.max(0.15, Math.min(0.95, Number(rawConf.toFixed(3))))
    : base.conflictThreshold

  return {
    enabled,
    retentionDays: Number((retentionSeconds / 86400).toFixed(4)),
    retentionSeconds,
    maxPending,
    maxPendingPerScope,
    duplicateThreshold,
    conflictThreshold
  }
}

function normalizeForComparison(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s,，.。!！?？;；:：、"'“”‘’()（）【】[\]{}<>《》`~·•—–-]+/g, '')
    .trim()
}

function extractComparisonUnits(text) {
  const terms = extractSearchTerms(text)
  const units = new Set()
  for (const w of terms.words) {
    if (w.length >= 2) units.add(w)
  }
  for (const bg of terms.bigrams) {
    units.add(bg)
  }
  if (units.size === 0) {
    const norm = normalizeForComparison(text)
    if (norm) units.add(norm)
  }
  return units
}

function compileCueMatchers(cues) {
  return Object.freeze(cues.map(cue => {
    if (/^[a-z]/i.test(cue)) {
      return {
        isRegex: true,
        re: new RegExp(`\\b${cue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
      }
    }
    return {isRegex: false, sub: cue}
  }))
}

const NEGATION_CUE_MATCHERS = compileCueMatchers(NEGATION_CUES)
const POSITIVE_CUE_MATCHERS = compileCueMatchers(POSITIVE_CUES)
const CONTRAST_GROUP_MATCHERS = Object.freeze(
  CONTRAST_GROUPS.map(g => ({
    id: g.id,
    bucketMatchers: Object.freeze(g.buckets.map(b => compileCueMatchers(b)))
  }))
)

function hasAnyCue(lowerText, matchers) {
  for (const m of matchers) {
    if (m.isRegex) {
      if (m.re.test(lowerText)) return true
    } else if (lowerText.includes(m.sub)) {
      return true
    }
  }
  return false
}

function detectContrastBucket(lowerText, groupMatcher) {
  const hits = new Set()
  for (let i = 0; i < groupMatcher.bucketMatchers.length; i++) {
    if (hasAnyCue(lowerText, groupMatcher.bucketMatchers[i])) hits.add(i)
  }
  return hits
}

function extractNumericTokens(text) {
  const s = String(text ?? '').toLowerCase()
  const set = new Set()
  for (const m of s.matchAll(/\b\d+(?::\d+|\.\d+)?\b/g)) {
    set.add(m[0])
  }
  return set
}

function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a[i] === b[i]) i += 1
  return i
}

function analyzePairSimilarity(candidate, existing, {duplicateThreshold = 0.65, conflictThreshold = 0.35} = {}) {
  const candNorm = normalizeForComparison(candidate.content)
  const existNorm = normalizeForComparison(existing.content)
  const candLower = String(candidate.content || '').toLowerCase()
  const existLower = String(existing.content || '').toLowerCase()

  const candTags = new Set((candidate.tags || []).map(t => String(t).toLowerCase()))
  const existTags = new Set((existing.tags || []).map(t => String(t).toLowerCase()))
  let sharedTagsCount = 0
  for (const t of candTags) {
    if (existTags.has(t)) sharedTagsCount += 1
  }
  const unionTagsCount = candTags.size + existTags.size - sharedTagsCount
  const tagJaccard = unionTagsCount > 0 ? sharedTagsCount / unionTagsCount : 0

  if (candNorm && candNorm === existNorm) {
    return {
      memory_id: existing.id,
      relation: 'exact_duplicate',
      score: 1,
      kind: existing.kind,
      scope: existing.scope,
      reason: 'normalized_content_identical',
      shared_tags_count: sharedTagsCount
    }
  }

  const candUnits = extractComparisonUnits(candidate.content)
  const existUnits = extractComparisonUnits(existing.content)
  let intersection = 0
  for (const u of candUnits) {
    if (existUnits.has(u)) intersection += 1
  }
  const union = candUnits.size + existUnits.size - intersection
  const minSize = Math.min(candUnits.size, existUnits.size)
  const jaccard = union > 0 ? intersection / union : 0
  const dice = (candUnits.size + existUnits.size) > 0 ? (2 * intersection) / (candUnits.size + existUnits.size) : 0
  const overlapCoeff = minSize > 0 ? intersection / minSize : 0

  const containsOther = candNorm.length >= 4 && existNorm.length >= 4 &&
    (candNorm.includes(existNorm) || existNorm.includes(candNorm))
  const lengthRatio = Math.min(candNorm.length, existNorm.length) / Math.max(1, Math.max(candNorm.length, existNorm.length))
  const containmentScore = containsOther ? Math.min(0.96, 0.55 + 0.4 * lengthRatio) : 0

  const sameKind = candidate.kind === existing.kind
  const baseSim = Math.max(dice, 0.65 * overlapCoeff + 0.35 * jaccard, containmentScore)
  const boostedSim = Math.min(0.99, baseSim + (sameKind ? 0.04 : 0) + (tagJaccard * 0.06))
  const score = Number(boostedSim.toFixed(4))

  // Topic overlap gate for conflict detection
  const prefixLen = commonPrefixLength(candNorm, existNorm)
  const hasTopicOverlap = baseSim >= conflictThreshold ||
    (intersection >= 2 && overlapCoeff >= 0.35) ||
    (prefixLen >= 4 && baseSim >= 0.25) ||
    (sameKind && sharedTagsCount >= 1 && baseSim >= 0.2)

  if (hasTopicOverlap) {
    // Signal A: Polarity / negation flip on same topic
    const candNeg = hasAnyCue(candLower, NEGATION_CUE_MATCHERS)
    const existNeg = hasAnyCue(existLower, NEGATION_CUE_MATCHERS)
    const candPos = hasAnyCue(candLower, POSITIVE_CUE_MATCHERS)
    const existPos = hasAnyCue(existLower, POSITIVE_CUE_MATCHERS)
    if (candNeg !== existNeg && (candPos || existPos || baseSim >= 0.45)) {
      return {
        memory_id: existing.id,
        relation: 'potential_conflict',
        score,
        kind: existing.kind,
        scope: existing.scope,
        reason: 'polarity_negation_mismatch',
        shared_tags_count: sharedTagsCount
      }
    }

    // Signal B: Antonym / alternative choice mismatch (e.g. pnpm vs yarn, 中文 vs 英文, 周五 vs 周一)
    for (const group of CONTRAST_GROUP_MATCHERS) {
      const cBuckets = detectContrastBucket(candLower, group)
      const eBuckets = detectContrastBucket(existLower, group)
      if (cBuckets.size === 1 && eBuckets.size === 1) {
        const [cb] = cBuckets
        const [eb] = eBuckets
        if (cb !== eb) {
          return {
            memory_id: existing.id,
            relation: 'potential_conflict',
            score,
            kind: existing.kind,
            scope: existing.scope,
            reason: `alternative_mismatch:${group.id}`,
            shared_tags_count: sharedTagsCount
          }
        }
      }
    }

    // Signal C: High-overlap same-kind statement with differing numeric / time value
    if ((sameKind || CONFLICT_SENSITIVE_KINDS.has(candidate.kind)) && baseSim >= 0.5) {
      const cNums = extractNumericTokens(candidate.content)
      const eNums = extractNumericTokens(existing.content)
      if (cNums.size > 0 && eNums.size > 0) {
        const sameNums = cNums.size === eNums.size && [...cNums].every(n => eNums.has(n))
        if (!sameNums) {
          return {
            memory_id: existing.id,
            relation: 'potential_conflict',
            score,
            kind: existing.kind,
            scope: existing.scope,
            reason: 'numeric_value_mismatch',
            shared_tags_count: sharedTagsCount
          }
        }
      }
    }
  }

  if (score >= duplicateThreshold) {
    return {
      memory_id: existing.id,
      relation: 'near_duplicate',
      score,
      kind: existing.kind,
      scope: existing.scope,
      reason: containsOther ? 'content_containment_overlap' : 'high_term_overlap',
      shared_tags_count: sharedTagsCount
    }
  }

  return null
}

function buildSimilarityMetadata(matches, checkedExistingCount) {
  const relationRank = {exact_duplicate: 3, potential_conflict: 2, near_duplicate: 1}
  const sorted = [...matches].sort((a, b) => {
    const rDiff = (relationRank[b.relation] || 0) - (relationRank[a.relation] || 0)
    if (rDiff !== 0) return rDiff
    if (b.score !== a.score) return b.score - a.score
    return String(a.memory_id).localeCompare(String(b.memory_id))
  }).slice(0, MAX_SIMILARITY_MATCHES)

  const exactDuplicate = sorted.some(m => m.relation === 'exact_duplicate')
  const hasDuplicate = sorted.some(m => m.relation === 'exact_duplicate' || m.relation === 'near_duplicate')
  const hasConflict = sorted.some(m => m.relation === 'potential_conflict')
  let status = 'none'
  if (hasDuplicate && hasConflict) status = 'duplicate_and_conflict'
  else if (hasConflict) status = 'potential_conflict'
  else if (hasDuplicate) status = 'duplicate'

  return {
    status,
    has_duplicate: hasDuplicate,
    has_conflict: hasConflict,
    exact_duplicate: exactDuplicate,
    checked_existing_count: checkedExistingCount,
    matches: sorted
  }
}

function hydrateCandidateRow(row) {
  let tags = []
  try {
    const parsed = JSON.parse(row.tags_json || '[]')
    if (Array.isArray(parsed)) tags = parsed.map(String)
  } catch {}
  let similarity = {
    status: 'none',
    has_duplicate: false,
    has_conflict: false,
    exact_duplicate: false,
    checked_existing_count: 0,
    matches: []
  }
  try {
    const parsed = JSON.parse(row.similarity_json || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      similarity = {
        status: String(parsed.status || 'none'),
        has_duplicate: Boolean(parsed.has_duplicate),
        has_conflict: Boolean(parsed.has_conflict),
        exact_duplicate: Boolean(parsed.exact_duplicate),
        checked_existing_count: Number(parsed.checked_existing_count || 0),
        matches: Array.isArray(parsed.matches) ? parsed.matches : []
      }
    }
  } catch {}
  return {
    id: row.id,
    content: row.content,
    kind: row.kind,
    tags,
    scope: row.scope,
    source: row.source,
    content_bytes: Number(row.content_bytes || utf8Bytes(row.content)),
    proposed_by: row.proposed_by || 'agent',
    suggested_expires_at: row.suggested_expires_at ?? null,
    suggested_expires_at_ms: row.suggested_expires_at_ms !== null && row.suggested_expires_at_ms !== undefined
      ? Number(row.suggested_expires_at_ms)
      : null,
    suggested_ttl_seconds: row.suggested_ttl_seconds !== null && row.suggested_ttl_seconds !== undefined
      ? Number(row.suggested_ttl_seconds)
      : null,
    similarity,
    created_at: row.created_at,
    created_at_ms: Number(row.created_at_ms || Date.parse(row.created_at) || 0),
    queue_expires_at: row.queue_expires_at,
    queue_expires_at_ms: Number(row.queue_expires_at_ms || Date.parse(row.queue_expires_at) || 0)
  }
}

function formatCandidateView(cand, {includeContent = false, nowMs = Date.now()} = {}) {
  const ageSeconds = Math.max(0, Math.floor((nowMs - cand.created_at_ms) / 1000))
  const queueTtlRemainingSeconds = Math.max(0, Math.floor((cand.queue_expires_at_ms - nowMs) / 1000))
  const view = {
    id: cand.id,
    kind: cand.kind,
    tags: cand.tags,
    scope: cand.scope,
    source: cand.source,
    proposed_by: cand.proposed_by,
    content_bytes: cand.content_bytes,
    suggested_expires_at: cand.suggested_expires_at,
    suggested_ttl_seconds: cand.suggested_ttl_seconds,
    similarity: cand.similarity,
    ...(cand.similarity?.taint_level ? {taint_level: cand.similarity.taint_level} : {}),
    created_at: cand.created_at,
    age_seconds: ageSeconds,
    queue_expires_at: cand.queue_expires_at,
    queue_ttl_remaining_seconds: queueTtlRemainingSeconds,
    plaintext_visible: Boolean(includeContent)
  }
  if (includeContent) {
    view.content = cand.content
  }
  return view
}

export function ensureMemoryCandidateTables(db) {
  db.exec(JARVIS_MEMORY_CANDIDATES_DDL)
}

export class JarvisMemoryCandidateStore {
  constructor(db, {memoryStore, cfg = {}, getPolicy = null, nowFn = () => Date.now()} = {}) {
    if (!db) throw new Error('JarvisMemoryCandidateStore requires a DatabaseSync instance')
    if (!memoryStore) throw new Error('JarvisMemoryCandidateStore requires a JarvisMemoryStore instance')
    this.db = db
    this.memoryStore = memoryStore
    this.cfg = cfg || {}
    this._getPolicyFn = typeof getPolicy === 'function' ? getPolicy : null
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()

    ensureMemoryCandidateTables(this.db)

    this._stmts = {
      insertCandidate: this.db.prepare(`
        INSERT INTO jarvis_memory_candidates (
          id, content, kind, tags_json, scope, source, content_bytes, proposed_by,
          suggested_expires_at, suggested_expires_at_ms, suggested_ttl_seconds,
          similarity_json, created_at, created_at_ms, queue_expires_at, queue_expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getById: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes, proposed_by,
               suggested_expires_at, suggested_expires_at_ms, suggested_ttl_seconds,
               similarity_json, created_at, created_at_ms, queue_expires_at, queue_expires_at_ms
        FROM jarvis_memory_candidates
        WHERE id = ?
      `),
      selectMetaById: this.db.prepare(`
        SELECT id, scope, kind, source, content_bytes, queue_expires_at_ms
        FROM jarvis_memory_candidates
        WHERE id = ?
      `),
      deleteById: this.db.prepare('DELETE FROM jarvis_memory_candidates WHERE id = ?'),
      listExpiredMeta: this.db.prepare(`
        SELECT id, scope, kind, content_bytes
        FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms <= ?
      `),
      deleteExpired: this.db.prepare(`
        DELETE FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms <= ?
      `),
      countActiveTotal: this.db.prepare(`
        SELECT COUNT(*) AS n
        FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms > ?
      `),
      countActiveByScope: this.db.prepare(`
        SELECT COUNT(*) AS n
        FROM jarvis_memory_candidates
        WHERE scope = ? AND queue_expires_at_ms > ?
      `),
      countExpiredPending: this.db.prepare(`
        SELECT COUNT(*) AS n
        FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms <= ?
      `),
      selectActiveAll: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes, proposed_by,
               suggested_expires_at, suggested_expires_at_ms, suggested_ttl_seconds,
               similarity_json, created_at, created_at_ms, queue_expires_at, queue_expires_at_ms
        FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms > ?
        ORDER BY created_at_ms ASC, id ASC
      `),
      selectActiveMetaOnly: this.db.prepare(`
        SELECT id, kind, tags_json, scope, source, content_bytes, proposed_by,
               suggested_expires_at, suggested_expires_at_ms, suggested_ttl_seconds,
               similarity_json, created_at, created_at_ms, queue_expires_at, queue_expires_at_ms
        FROM jarvis_memory_candidates
        WHERE queue_expires_at_ms > ?
        ORDER BY created_at_ms ASC, id ASC
      `),
      selectActiveMemoriesByScope: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source
        FROM jarvis_memories
        WHERE scope = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?)
        ORDER BY created_at_ms DESC, id ASC
        LIMIT ?
      `),
      insertAudit: this.db.prepare(`
        INSERT INTO jarvis_memory_candidate_audit (
          audit_id, action, timestamp, actor, candidate_id, memory_id, scope, affected_count, detail_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      countAudit: this.db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit'),
      auditActionCounts: this.db.prepare(`
        SELECT action, COUNT(*) AS events, COALESCE(SUM(affected_count), 0) AS total_affected
        FROM jarvis_memory_candidate_audit
        GROUP BY action
      `)
    }
  }

  _runIsolatedWrite(fn) {
    if (typeof this.db?._recordHeartbeatOnlyWrite === 'function') {
      return this.db._recordHeartbeatOnlyWrite(fn)
    }
    return fn()
  }

  getPolicy() {
    const raw = this._getPolicyFn ? this._getPolicyFn() : (this.cfg?.jarvisMemoryCandidates || {})
    return normalizeJarvisMemoryCandidatesPolicy(raw)
  }

  _recordAudit({
    action,
    actor = 'system',
    candidateId = null,
    memoryId = null,
    scope = null,
    affectedCount = 0,
    detail = {},
    nowMs = this.nowFn()
  }) {
    // Strictly never store plaintext memory/candidate content in audit detail!
    const safeDetail = {...detail}
    delete safeDetail.content
    delete safeDetail.raw
    delete safeDetail.secret
    delete safeDetail.plaintext
    delete safeDetail.snippet
    const auditId = `mcaud-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const ts = utcIso(nowMs)
    const safeActor = String(actor || 'system').slice(0, 64)
    const count = Math.max(0, Math.trunc(Number(affectedCount || 0)))
    this._runIsolatedWrite(() => this._stmts.insertAudit.run(
      auditId,
      action,
      ts,
      safeActor,
      candidateId ? String(candidateId) : null,
      memoryId ? String(memoryId) : null,
      scope ? String(scope) : null,
      count,
      JSON.stringify(safeDetail)
    ))
    return {
      audit_id: auditId,
      action,
      timestamp: ts,
      actor: safeActor,
      candidate_id: candidateId ? String(candidateId) : null,
      memory_id: memoryId ? String(memoryId) : null,
      scope: scope ? String(scope) : null,
      affected_count: count,
      detail: safeDetail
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

  _detectSameScopeSimilarity({content, kind, tags, scope}, {policy, nowMs}) {
    const rows = this._stmts.selectActiveMemoriesByScope.all(scope, Math.floor(nowMs), MAX_SIMILARITY_SCAN_ROWS)
    const matches = []
    let checked = 0
    for (const row of rows) {
      let existingTags = []
      try {
        const parsed = JSON.parse(row.tags_json || '[]')
        if (Array.isArray(parsed)) existingTags = parsed.map(String)
      } catch {}
      const existing = {
        id: row.id,
        content: row.content,
        kind: row.kind,
        tags: existingTags,
        scope: row.scope,
        source: row.source
      }
      // Skip any existing row that fails secret guard (defense in depth)
      if (scanMemoryEntryForSecrets(existing, this.cfg).hit) continue
      checked += 1
      const hit = analyzePairSimilarity(
        {content, kind, tags, scope},
        existing,
        {
          duplicateThreshold: policy.duplicateThreshold,
          conflictThreshold: policy.conflictThreshold
        }
      )
      if (hit) matches.push(hit)
    }
    return buildSimilarityMetadata(matches, checked)
  }

  purgeExpired({nowMs = this.nowFn(), actor = 'system_expiry'} = {}) {
    const cutoff = Math.floor(nowMs)
    const expiredRows = this._stmts.listExpiredMeta.all(cutoff)
    if (expiredRows.length === 0) {
      return {purged_count: 0, purged_ids: [], scopes: [], audited: false}
    }
    const purgedIds = expiredRows.map(r => r.id)
    const scopes = [...new Set(expiredRows.map(r => r.scope))]
    this._runIsolatedWrite(() => this._stmts.deleteExpired.run(cutoff))
    const audit = this._recordAudit({
      action: 'expire_purge',
      actor,
      candidateId: purgedIds.length === 1 ? purgedIds[0] : null,
      memoryId: null,
      scope: scopes.length === 1 ? scopes[0] : null,
      affectedCount: purgedIds.length,
      detail: {
        reason: 'queue_expired',
        hard_deleted: true,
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

  propose({
    content,
    kind,
    type,
    tags = [],
    scope = 'global',
    source = 'agent',
    proposedBy = null,
    proposed_by = null,
    suggestedExpiresAt,
    suggested_expires_at,
    expiresAt,
    expires_at,
    suggestedTtlSeconds,
    suggested_ttl_seconds,
    ttlSeconds,
    ttl_seconds,
    queueTtlSeconds,
    queue_ttl_seconds,
    taintLevel = null,
    taint_level = null,
    actor = 'owner',
    nowMs = this.nowFn()
  } = {}) {
    const policy = this.getPolicy()
    // Kill-switch: when disabled, reject immediately with ZERO SQLite writes and ZERO side effects!
    if (!policy.enabled) {
      throw Object.assign(
        new Error('候选记忆确认队列已关闭（jarvisMemoryCandidates.enabled=false），拒绝提议'),
        {status: 403, code: 'MEMORY_CANDIDATES_DISABLED', category: 'policy'}
      )
    }

    const memPolicy = this.memoryStore.getPolicy()
    const safeContent = String(content ?? '').trim()
    if (!safeContent) {
      throw Object.assign(new Error('候选记忆内容 content 不能为空'), {status: 400, code: 'EMPTY_MEMORY_CONTENT'})
    }
    const contentBytes = utf8Bytes(safeContent)
    if (contentBytes > memPolicy.maxSingleMemoryBytes) {
      throw Object.assign(
        new Error(`单条候选记忆超过字节上限（${contentBytes}B > ${memPolicy.maxSingleMemoryBytes}B）`),
        {status: 400, code: 'MEMORY_CONTENT_TOO_LARGE'}
      )
    }

    const normKind = normalizeKind(kind ?? type ?? 'fact')
    const normTags = normalizeTags(tags)
    const normScope = normalizeScope(scope, {defaultValue: 'global'})
    const normSource = normalizeSource(source)
    const normProposedBy = normalizeSource(proposedBy ?? proposed_by ?? actor ?? 'agent')

    const rawSuggestedTtl = suggestedTtlSeconds ?? suggested_ttl_seconds ?? ttlSeconds ?? ttl_seconds
    const rawSuggestedExpires = suggestedExpiresAt ?? suggested_expires_at ?? expiresAt ?? expires_at
    const hasSuggestedTtl = rawSuggestedTtl !== undefined && rawSuggestedTtl !== null && String(rawSuggestedTtl).trim() !== ''
    const suggestedExpiry = parseOptionalExpiry({
      expiresAt: hasSuggestedTtl ? null : rawSuggestedExpires,
      ttlSeconds: hasSuggestedTtl ? rawSuggestedTtl : null,
      nowMs
    })
    const storedSuggestedTtl = hasSuggestedTtl ? Math.floor(Number(rawSuggestedTtl)) : null
    const storedSuggestedExpiresAt = hasSuggestedTtl ? null : suggestedExpiry.expires_at
    const storedSuggestedExpiresAtMs = hasSuggestedTtl ? null : suggestedExpiry.expires_at_ms

    const rawQueueTtl = queueTtlSeconds ?? queue_ttl_seconds
    let effectiveQueueRetentionSec = policy.retentionSeconds
    if (rawQueueTtl !== undefined && rawQueueTtl !== null && String(rawQueueTtl).trim() !== '') {
      const qSec = Number(rawQueueTtl)
      if (!Number.isFinite(qSec) || qSec <= 0) {
        throw Object.assign(new Error('queue_ttl_seconds 必须为正数'), {status: 400, code: 'INVALID_QUEUE_TTL'})
      }
      effectiveQueueRetentionSec = Math.max(1, Math.min(policy.retentionSeconds, Math.floor(qSec)))
    }

    // Mandatory DEC-10 Family Privacy 0-persistence check BEFORE writing to jarvis_memory_candidates!
    const familyScan = scanMemoryForFamilyPrivacy(safeContent, normTags)
    if (familyScan.hit) {
      this._recordAudit({
        action: 'propose_rejected',
        actor: normProposedBy,
        candidateId: null,
        memoryId: null,
        scope: normScope,
        affectedCount: 0,
        detail: {
          reason: 'family_privacy_forbidden',
          rules: familyScan.rules,
          kind: normKind,
          source: normSource,
          ephemeral_no_store: true
        },
        nowMs
      })
      throw Object.assign(
        new Error('主权隐私红线拦截（DEC-10）：家人信息与家庭照片严禁进入候选记忆队列或落盘（仅限内存即用即焚）'),
        {status: 403, code: 'MEMORY_FAMILY_PRIVACY_FORBIDDEN', details: {rules: familyScan.rules, stage: 'candidate_propose'}}
      )
    }

    // Mandatory secret/token self-check BEFORE writing anything to SQLite (same rules as memory layer!)
    const secretScan = scanMemoryEntryForSecrets(
      {content: safeContent, tags: normTags, scope: normScope, source: `${normSource} ${normProposedBy}`},
      this.cfg
    )
    if (secretScan.hit) {
      this._recordAudit({
        action: 'propose_rejected',
        actor: normProposedBy,
        candidateId: null,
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
        new Error(`拒绝提议候选记忆：检测到敏感密钥/令牌模式（${secretScan.rules.join(', ')}）`),
        {status: 400, code: 'MEMORY_SECRET_REJECTED', details: {rules: secretScan.rules, stage: 'candidate_propose'}}
      )
    }

    // Auto-purge expired candidates before enforcing caps so expired entries never block fresh proposals
    this.purgeExpired({nowMs, actor: 'system_expiry'})

    const cutoff = Math.floor(nowMs)
    const totalPending = Number(this._stmts.countActiveTotal.get(cutoff)?.n || 0)
    const scopePending = Number(this._stmts.countActiveByScope.get(normScope, cutoff)?.n || 0)
    if (totalPending >= policy.maxPending || scopePending >= policy.maxPendingPerScope) {
      const reason = totalPending >= policy.maxPending ? 'max_pending_reached' : 'max_pending_per_scope_reached'
      this._recordAudit({
        action: 'queue_full_rejected',
        actor: normProposedBy,
        candidateId: null,
        memoryId: null,
        scope: normScope,
        affectedCount: 0,
        detail: {
          reason,
          current_pending: totalPending,
          max_pending: policy.maxPending,
          scope_pending: scopePending,
          max_pending_per_scope: policy.maxPendingPerScope
        },
        nowMs
      })
      throw Object.assign(
        new Error(`候选记忆待确认队列已达上限（当前 ${totalPending}/${policy.maxPending}，作用域 ${normScope} ${scopePending}/${policy.maxPendingPerScope}），请先确认或拒绝旧候选`),
        {
          status: 429,
          code: 'MEMORY_CANDIDATE_QUEUE_FULL',
          details: {
            reason,
            current_pending: totalPending,
            max_pending: policy.maxPending,
            scope_pending: scopePending,
            max_pending_per_scope: policy.maxPendingPerScope
          }
        }
      )
    }

    const similarity = this._detectSameScopeSimilarity(
      {content: safeContent, kind: normKind, tags: normTags, scope: normScope},
      {policy, nowMs}
    )
    const effTaint = taintLevel ?? taint_level
    if (effTaint && ['T0', 'T1', 'T2', 'T3'].includes(String(effTaint).toUpperCase())) {
      similarity.taint_level = String(effTaint).toUpperCase()
    }

    const id = `mcand-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const createdAtMs = Math.floor(nowMs)
    const createdAt = utcIso(createdAtMs)
    const queueExpiresAtMs = createdAtMs + effectiveQueueRetentionSec * 1000
    const queueExpiresAt = utcIso(queueExpiresAtMs)

    this._runIsolatedWrite(() => this._stmts.insertCandidate.run(
      id,
      safeContent,
      normKind,
      JSON.stringify(normTags),
      normScope,
      normSource,
      contentBytes,
      normProposedBy,
      storedSuggestedExpiresAt,
      storedSuggestedExpiresAtMs,
      storedSuggestedTtl,
      JSON.stringify(similarity),
      createdAt,
      createdAtMs,
      queueExpiresAt,
      queueExpiresAtMs
    ))

    const duplicateMatchCount = similarity.matches.filter(m => m.relation === 'exact_duplicate' || m.relation === 'near_duplicate').length
    const conflictMatchCount = similarity.matches.filter(m => m.relation === 'potential_conflict').length
    this._recordAudit({
      action: 'propose',
      actor: normProposedBy,
      candidateId: id,
      memoryId: null,
      scope: normScope,
      affectedCount: 1,
      detail: {
        kind: normKind,
        source: normSource,
        proposed_by: normProposedBy,
        tags_count: normTags.length,
        content_bytes: contentBytes,
        has_suggested_expiry: Boolean(storedSuggestedExpiresAt || storedSuggestedTtl),
        queue_expires_at: queueExpiresAt,
        similarity_status: similarity.status,
        duplicate_match_count: duplicateMatchCount,
        conflict_match_count: conflictMatchCount
      },
      nowMs
    })

    return formatCandidateView({
      id,
      content: safeContent,
      kind: normKind,
      tags: normTags,
      scope: normScope,
      source: normSource,
      content_bytes: contentBytes,
      proposed_by: normProposedBy,
      suggested_expires_at: storedSuggestedExpiresAt,
      suggested_expires_at_ms: storedSuggestedExpiresAtMs,
      suggested_ttl_seconds: storedSuggestedTtl,
      similarity,
      created_at: createdAt,
      created_at_ms: createdAtMs,
      queue_expires_at: queueExpiresAt,
      queue_expires_at_ms: queueExpiresAtMs
    }, {includeContent: true, nowMs})
  }

  confirm(candidateId, {
    actor = 'owner',
    kind = undefined,
    tags = undefined,
    scope = undefined,
    expiresAt = undefined,
    expires_at = undefined,
    ttlSeconds = undefined,
    ttl_seconds = undefined,
    nowMs = this.nowFn()
  } = {}) {
    const safeId = String(candidateId ?? '').trim()
    if (!safeId) {
      throw Object.assign(new Error('缺少候选记忆 ID'), {status: 400, code: 'INVALID_CANDIDATE_ID'})
    }

    const expiredSweep = this.purgeExpired({nowMs, actor: 'system_expiry'})
    const row = this._stmts.getById.get(safeId)
    if (!row) {
      if (expiredSweep.purged_ids.includes(safeId)) {
        throw Object.assign(
          new Error(`候选记忆已过期并自动清理: ${safeId}`),
          {status: 410, code: 'MEMORY_CANDIDATE_EXPIRED'}
        )
      }
      throw Object.assign(
        new Error(`候选记忆不存在或已处理: ${safeId}`),
        {status: 404, code: 'MEMORY_CANDIDATE_NOT_FOUND'}
      )
    }

    const cand = hydrateCandidateRow(row)
    const overrideExpires = expiresAt ?? expires_at
    const overrideTtl = ttlSeconds ?? ttl_seconds
    const hasOverrideExpiry = (overrideExpires !== undefined && overrideExpires !== null) ||
      (overrideTtl !== undefined && overrideTtl !== null)

    const effectiveExpiresAt = hasOverrideExpiry
      ? (overrideTtl !== undefined && overrideTtl !== null ? null : overrideExpires)
      : (cand.suggested_ttl_seconds ? null : cand.suggested_expires_at)
    const effectiveTtlSeconds = hasOverrideExpiry
      ? (overrideTtl !== undefined && overrideTtl !== null ? overrideTtl : null)
      : (cand.suggested_ttl_seconds || null)

    const savepoint = `sp_mcand_${randomUUID().replace(/-/g, '').slice(0, 10)}`
    this.db.exec(`SAVEPOINT ${savepoint}`)
    let memory = null
    let audit = null
    try {
      // Delegate to Round 6 JarvisMemoryStore.remember() to reuse its validation, secret check, and audit!
      // Strictly never auto-merges or overwrites existing memories.
      memory = this.memoryStore.remember({
        content: cand.content,
        kind: kind !== undefined ? kind : cand.kind,
        tags: tags !== undefined ? tags : cand.tags,
        scope: scope !== undefined ? scope : cand.scope,
        source: cand.source,
        expiresAt: effectiveExpiresAt,
        ttlSeconds: effectiveTtlSeconds,
        actor,
        nowMs
      })
      // Physically delete candidate plaintext row immediately upon confirmation (no residual copy!)
      this._runIsolatedWrite(() => this._stmts.deleteById.run(safeId))
      audit = this._recordAudit({
        action: 'confirm',
        actor,
        candidateId: safeId,
        memoryId: memory.id,
        scope: memory.scope,
        affectedCount: 1,
        detail: {
          kind: memory.kind,
          source: memory.source,
          content_bytes: memory.content_bytes,
          candidate_deleted: true,
          similarity_status: cand.similarity?.status || 'none',
          had_duplicate_hint: Boolean(cand.similarity?.has_duplicate),
          had_conflict_hint: Boolean(cand.similarity?.has_conflict)
        },
        nowMs
      })
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`)
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`)
      } catch {}
      try {
        this._recordAudit({
          action: 'confirm_failed',
          actor,
          candidateId: safeId,
          memoryId: null,
          scope: cand.scope,
          affectedCount: 0,
          detail: {
            error_code: String(err?.code || 'CONFIRM_FAILED').slice(0, 64),
            kind: cand.kind
          },
          nowMs
        })
      } catch {}
      throw err
    }

    return {
      ok: true,
      candidate_id: safeId,
      candidate_deleted: true,
      memory,
      audited: true,
      audit_id: audit.audit_id
    }
  }

  reject(candidateId, {actor = 'owner', reasonCode = 'explicit_reject', nowMs = this.nowFn()} = {}) {
    const safeId = String(candidateId ?? '').trim()
    if (!safeId) {
      throw Object.assign(new Error('缺少候选记忆 ID'), {status: 400, code: 'INVALID_CANDIDATE_ID'})
    }

    const expiredSweep = this.purgeExpired({nowMs, actor: 'system_expiry'})
    const meta = this._stmts.selectMetaById.get(safeId)
    if (!meta) {
      if (expiredSweep.purged_ids.includes(safeId)) {
        throw Object.assign(
          new Error(`候选记忆已过期并自动清理: ${safeId}`),
          {status: 410, code: 'MEMORY_CANDIDATE_EXPIRED'}
        )
      }
      throw Object.assign(
        new Error(`候选记忆不存在或已处理: ${safeId}`),
        {status: 404, code: 'MEMORY_CANDIDATE_NOT_FOUND'}
      )
    }

    // Physical hard delete: remove candidate plaintext completely from SQLite
    this._runIsolatedWrite(() => this._stmts.deleteById.run(safeId))
    const safeReason = sanitizeReasonCode(reasonCode, 'explicit_reject')
    const audit = this._recordAudit({
      action: 'reject',
      actor,
      candidateId: meta.id,
      memoryId: null,
      scope: meta.scope,
      affectedCount: 1,
      detail: {
        kind: meta.kind,
        source: meta.source,
        content_bytes: Number(meta.content_bytes || 0),
        reason_code: safeReason,
        hard_deleted: true
      },
      nowMs
    })

    return {
      ok: true,
      hard_deleted: true,
      candidate_id: meta.id,
      scope: meta.scope,
      audited: true,
      audit_id: audit.audit_id
    }
  }

  getById(candidateId, {includeContent = false, nowMs = this.nowFn(), autoPurge = true, actor = 'reader'} = {}) {
    const safeId = String(candidateId ?? '').trim()
    if (!safeId) return null
    const policy = this.getPolicy()
    if (autoPurge && policy.enabled) {
      this.purgeExpired({nowMs, actor: 'system_expiry'})
    }
    const row = this._stmts.getById.get(safeId)
    if (!row) return null
    if (Number(row.queue_expires_at_ms) <= Math.floor(nowMs)) return null
    const cand = hydrateCandidateRow(row)
    if (includeContent) {
      const scan = scanMemoryEntryForSecrets(cand, this.cfg)
      if (scan.hit) {
        this._recordAudit({
          action: 'propose_rejected',
          actor,
          candidateId: cand.id,
          memoryId: null,
          scope: cand.scope,
          affectedCount: 0,
          detail: {reason: 'secret_detected_on_read', rules: scan.rules},
          nowMs
        })
        throw Object.assign(
          new Error(`候选记忆读取被脱敏自检拦截：检测到敏感密钥/令牌模式（${scan.rules.join(', ')}）`),
          {status: 422, code: 'MEMORY_SECRET_DETECTED', details: {candidate_id: cand.id, rules: scan.rules}}
        )
      }
    }
    return formatCandidateView(cand, {includeContent, nowMs})
  }

  list({
    scope = null,
    scopes = null,
    kind = null,
    tag = null,
    similarityStatus = null,
    limit = 50,
    includeContent = false,
    autoPurge = true,
    nowMs = this.nowFn(),
    actor = 'reader'
  } = {}) {
    const policy = this.getPolicy()
    if (autoPurge && policy.enabled) {
      this.purgeExpired({nowMs, actor: 'system_expiry'})
    }
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
    const scopeFilter = this._resolveScopeFilter({scope, scopes})
    const kindFilter = normalizeKind(kind, {allowEmpty: true})
    const tagFilter = tag ? normalizeTags([tag]) : []
    const simFilter = similarityStatus ? String(similarityStatus).trim().toLowerCase() : null

    const cutoff = Math.floor(nowMs)
    const rows = includeContent
      ? this._stmts.selectActiveAll.all(cutoff)
      : this._stmts.selectActiveMetaOnly.all(cutoff)

    const items = []
    const blockedIds = []
    const blockedRules = new Set()
    let oldestPendingMs = null
    let totalMatching = 0

    for (const row of rows) {
      const cand = hydrateCandidateRow(includeContent ? row : {...row, content: ''})
      if (scopeFilter && !scopeFilter.has(cand.scope)) continue
      if (kindFilter && cand.kind !== kindFilter) continue
      if (tagFilter.length > 0 && !tagFilter.every(t => cand.tags.includes(t))) continue
      if (simFilter && cand.similarity.status !== simFilter) continue

      if (includeContent) {
        const scan = scanMemoryEntryForSecrets(cand, this.cfg)
        if (scan.hit) {
          blockedIds.push(cand.id)
          for (const r of scan.rules) blockedRules.add(r)
          continue
        }
      }

      totalMatching += 1
      if (oldestPendingMs === null || cand.created_at_ms < oldestPendingMs) {
        oldestPendingMs = cand.created_at_ms
      }
      if (items.length < safeLimit) {
        items.push(formatCandidateView(cand, {includeContent, nowMs}))
      }
    }

    return {
      enabled: policy.enabled,
      plaintext_visible: Boolean(includeContent),
      pending_count: totalMatching,
      oldest_pending_at: oldestPendingMs !== null ? utcIso(oldestPendingMs) : null,
      oldest_pending_age_seconds: oldestPendingMs !== null ? Math.max(0, Math.floor((nowMs - oldestPendingMs) / 1000)) : null,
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

  summary({nowMs = this.nowFn(), autoPurge = true} = {}) {
    const policy = this.getPolicy()
    if (autoPurge && policy.enabled) {
      this.purgeExpired({nowMs, actor: 'system_expiry'})
    }
    const cutoff = Math.floor(nowMs)
    const rows = this._stmts.selectActiveMetaOnly.all(cutoff)
    const expiredPending = Number(this._stmts.countExpiredPending.get(cutoff)?.n || 0)
    const auditRow = this._stmts.countAudit.get()
    const actionRows = this._stmts.auditActionCounts.all()

    const byScope = {}
    const byKind = {}
    let totalBytes = 0
    let oldestMs = null
    let newestMs = null
    let expiringWithin24h = 0
    let duplicateFlagged = 0
    let conflictFlagged = 0
    const next24hMs = cutoff + 86400 * 1000

    for (const r of rows) {
      byScope[r.scope] = (byScope[r.scope] || 0) + 1
      byKind[r.kind] = (byKind[r.kind] || 0) + 1
      totalBytes += Number(r.content_bytes || 0)
      const cMs = Number(r.created_at_ms || 0)
      if (oldestMs === null || cMs < oldestMs) oldestMs = cMs
      if (newestMs === null || cMs > newestMs) newestMs = cMs
      if (Number(r.queue_expires_at_ms || 0) <= next24hMs) expiringWithin24h += 1
      try {
        const sim = JSON.parse(r.similarity_json || '{}')
        if (sim?.has_duplicate) duplicateFlagged += 1
        if (sim?.has_conflict) conflictFlagged += 1
      } catch {}
    }

    const actionMap = {}
    for (const ar of actionRows) {
      actionMap[ar.action] = {
        events: Number(ar.events || 0),
        total_affected: Number(ar.total_affected || 0)
      }
    }

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      local_only: true,
      no_plaintext: true,
      explicit_propose_only: true,
      enabled: policy.enabled,
      pending_count: rows.length,
      oldest_pending_at: oldestMs !== null ? utcIso(oldestMs) : null,
      oldest_pending_age_seconds: oldestMs !== null ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000)) : null,
      newest_pending_at: newestMs !== null ? utcIso(newestMs) : null,
      expiring_within_24h_count: expiringWithin24h,
      expired_pending_purge: expiredPending,
      total_bytes: totalBytes,
      by_scope: byScope,
      by_kind: byKind,
      duplicate_flagged_count: duplicateFlagged,
      conflict_flagged_count: conflictFlagged,
      audit_count: Number(auditRow?.n || 0),
      policy: {
        enabled: policy.enabled,
        retention_days: policy.retentionDays,
        retention_seconds: policy.retentionSeconds,
        max_pending: policy.maxPending,
        max_pending_per_scope: policy.maxPendingPerScope,
        duplicate_threshold: policy.duplicateThreshold,
        conflict_threshold: policy.conflictThreshold
      },
      health: {
        total_proposed: actionMap.propose?.total_affected || 0,
        total_confirmed: actionMap.confirm?.total_affected || 0,
        total_rejected: actionMap.reject?.total_affected || 0,
        total_expired_purged: actionMap.expire_purge?.total_affected || 0,
        total_secret_rejected: actionMap.propose_rejected?.events || 0,
        total_queue_full_rejected: actionMap.queue_full_rejected?.events || 0
      }
    }
  }

  listAudit({action = null, scope = null, candidateId = null, memoryId = null, limit = 100} = {}) {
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
    if (candidateId) {
      clauses.push('candidate_id = ?')
      params.push(String(candidateId))
    }
    if (memoryId) {
      clauses.push('memory_id = ?')
      params.push(String(memoryId))
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    params.push(safeLimit)
    const rows = this.db.prepare(`
      SELECT audit_id, action, timestamp, actor, candidate_id, memory_id, scope, affected_count, detail_json
      FROM jarvis_memory_candidate_audit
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
        candidate_id: r.candidate_id,
        memory_id: r.memory_id,
        scope: r.scope,
        affected_count: Number(r.affected_count || 0),
        detail
      }
    })
  }
}
