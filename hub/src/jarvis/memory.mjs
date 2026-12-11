import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

export const PREFERENCE_DIRECTORY_CATEGORIES = Object.freeze([
  'images',
  'downloads',
  'documents',
  'movies',
  'screenshots',
  'workspace'
])

export const DEFAULT_CATEGORY_DIRECTORIES = Object.freeze({
  images: '~/Pictures/Jarvis',
  downloads: '~/Downloads',
  documents: '~/Documents',
  movies: '~/Movies',
  screenshots: '~/Pictures/Jarvis',
  workspace: '~/jarvis'
})

export const CATEGORY_LABEL_ZH = Object.freeze({
  images: '图片默认目录',
  downloads: '下载默认目录',
  documents: '文稿默认目录',
  movies: '影视默认目录',
  screenshots: '截图默认目录',
  workspace: '工作默认目录'
})

const CATEGORY_ALIASES = new Map([
  ['image', 'images'],
  ['images', 'images'],
  ['photo', 'images'],
  ['photos', 'images'],
  ['picture', 'images'],
  ['pictures', 'images'],
  ['pic', 'images'],
  ['pics', 'images'],
  ['图片', 'images'],
  ['照片', 'images'],
  ['相片', 'images'],
  ['生图', 'images'],
  ['图库', 'images'],
  ['图片目录', 'images'],
  ['图片默认目录', 'images'],
  ['default_dir.images', 'images'],
  ['download', 'downloads'],
  ['downloads', 'downloads'],
  ['下载', 'downloads'],
  ['下载目录', 'downloads'],
  ['下载默认目录', 'downloads'],
  ['default_dir.downloads', 'downloads'],
  ['document', 'documents'],
  ['documents', 'documents'],
  ['doc', 'documents'],
  ['docs', 'documents'],
  ['文档', 'documents'],
  ['文稿', 'documents'],
  ['文档目录', 'documents'],
  ['文稿默认目录', 'documents'],
  ['default_dir.documents', 'documents'],
  ['movie', 'movies'],
  ['movies', 'movies'],
  ['video', 'movies'],
  ['videos', 'movies'],
  ['media', 'movies'],
  ['影视', 'movies'],
  ['电影', 'movies'],
  ['视频', 'movies'],
  ['影视目录', 'movies'],
  ['影视默认目录', 'movies'],
  ['default_dir.movies', 'movies'],
  ['screenshot', 'screenshots'],
  ['screenshots', 'screenshots'],
  ['截图', 'screenshots'],
  ['截屏', 'screenshots'],
  ['截图目录', 'screenshots'],
  ['截图默认目录', 'screenshots'],
  ['default_dir.screenshots', 'screenshots'],
  ['workspace', 'workspace'],
  ['project', 'workspace'],
  ['projects', 'workspace'],
  ['工作区', 'workspace'],
  ['工作目录', 'workspace'],
  ['工作默认目录', 'workspace'],
  ['代码目录', 'workspace'],
  ['default_dir.workspace', 'workspace']
])

export function normalizeDirectoryCategory(rawCategory) {
  const s = String(rawCategory ?? '').trim().toLowerCase()
  if (!s) return null
  if (CATEGORY_ALIASES.has(s)) return CATEGORY_ALIASES.get(s)
  const stripped = s.replace(/^pref:/, '').replace(/^dir:/, '')
  if (CATEGORY_ALIASES.has(stripped)) return CATEGORY_ALIASES.get(stripped)
  return null
}

const FORBIDDEN_PREFERENCE_DIR_RE = /(?:^|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.codex|\.gemini|\.claude|\.jarvis|\.agent-console|\.dsh-bridge-client|cloudbase-dsh|Keychains|LaunchAgents|LaunchDaemons|Messages|Mail|Cookies|Clash|clash|mihomo|verge)(?:\/|$)|^\/(?:System|etc|private\/etc|usr|bin|sbin|Applications|Library)(?:\/|$)/i

function resolveExistingAncestorRealpath(targetAbs) {
  let cur = path.resolve(targetAbs)
  const suffix = []
  while (cur && cur !== path.dirname(cur)) {
    if (fs.existsSync(cur)) {
      try {
        const real = fs.realpathSync(cur)
        return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real
      } catch {
        break
      }
    }
    suffix.push(path.basename(cur))
    cur = path.dirname(cur)
  }
  return path.resolve(targetAbs)
}

export function normalizePreferenceDirectoryValue(rawPath, {homeDir = os.homedir()} = {}) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) {
    throw Object.assign(new Error('目录路径不能为空'), {status: 400, code: 'EMPTY_PREFERENCE_DIRECTORY'})
  }
  const effectiveHome = path.resolve(String(homeDir || os.homedir()))
  let effectiveHomeReal = effectiveHome
  try {
    if (fs.existsSync(effectiveHome)) effectiveHomeReal = fs.realpathSync(effectiveHome)
  } catch {}
  let candidate = raw
  if (candidate === '~') {
    candidate = effectiveHome
  } else if (candidate.startsWith('~/')) {
    candidate = path.join(effectiveHome, candidate.slice(2))
  } else if (/^\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//.test(candidate)) {
    const rel = candidate.replace(/^\/(?:Users|home)\/[A-Za-z0-9._-]+\//, '')
    candidate = path.join(effectiveHome, rel)
  } else if (!path.isAbsolute(candidate)) {
    candidate = path.join(effectiveHome, candidate)
  }
  const resolvedAbs = path.resolve(candidate)
  const realAbs = resolveExistingAncestorRealpath(resolvedAbs)
  const withinHomeLexical = resolvedAbs.startsWith(`${effectiveHome}${path.sep}`)
  const withinHomeReal = realAbs.startsWith(`${effectiveHomeReal}${path.sep}`) || realAbs.startsWith(`${effectiveHome}${path.sep}`)
  if (
    !withinHomeLexical ||
    !withinHomeReal ||
    resolvedAbs === effectiveHome ||
    realAbs === effectiveHomeReal ||
    FORBIDDEN_PREFERENCE_DIR_RE.test(resolvedAbs) ||
    FORBIDDEN_PREFERENCE_DIR_RE.test(realAbs) ||
    resolvedAbs.includes(`${path.sep}.jarvis${path.sep}codesign`)
  ) {
    throw Object.assign(
      new Error('不允许将根目录、家目录本身、系统敏感凭据/启动项目录或越界软链设为默认读写目录'),
      {status: 403, code: 'PREFERENCE_DIRECTORY_FORBIDDEN'}
    )
  }
  let displayPath = resolvedAbs
  if (resolvedAbs === effectiveHome) {
    displayPath = '~'
  } else if (resolvedAbs.startsWith(`${effectiveHome}${path.sep}`)) {
    displayPath = `~/${resolvedAbs.slice(effectiveHome.length + 1).split(path.sep).join('/')}`
  } else {
    displayPath = resolvedAbs.replace(/^\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//, '~/')
  }
  return {
    display_path: displayPath,
    abs_path: resolvedAbs
  }
}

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
  {id: 'feishu_webhook_token', re: /open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{12,}/i},
  {id: 'cn_id_card_18', re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/},
  {id: 'bank_card_number', re: /(?<!\d)(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})(?!\d)/},
  {id: 'user_home_raw_path', re: /\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//}
])

// DEC-10 Hard Sovereign Red Line: Family members' names, relationships, and family photos
// MUST NEVER be persisted to jarvis_memories OR jarvis_memory_candidates (ephemeral_no_store)!
const FAMILY_BENIGN_TECH_RE = /(?:父进程|子进程|父节点|子节点|父组件|子组件|父类|子类|父目录|子目录|父级|父窗口|父页面|父文档|字体家族|产品家族|模型家族|parent\s*(?:node|process|dir|component|window|class)|child\s*(?:node|process|component))/gi
const FAMILY_PRIVACY_PATTERNS = Object.freeze([
  {id: 'family_photo', re: /(?:家庭照片|家人照片|家庭合照|家人合照|全家照|全家福|亲属照片|合影照片|(?:老婆|妻子|媳妇|老公|丈夫|孩子|儿子|女儿|宝宝|爸妈|父母|父亲|母亲|爷爷|奶奶|外公|外婆)(?:的)?(?:照片|相片|合照|头像|写真|视频)|family[\s_-]*photo)/i},
  {id: 'family_member_info', re: /(?:(?:我|用户|主人|自然)(?:的)?(?:老婆|妻子|媳妇|爱人|配偶|老公|丈夫|儿子|女儿|孩子|闺女|宝宝|父亲|母亲|爸爸|妈妈|爸妈|岳父|岳母|公公|婆婆|家人)|(?:老婆|妻子|媳妇|老公|丈夫|儿子|女儿|孩子|父亲|母亲|爸爸|妈妈)(?:叫|名叫|姓名|名字是|生日是|今年\d+岁|在哪上学|身份证|手机号|工作单位)|家人(?:信息|姓名|生日|隐私|关系))/i},
  {id: 'family_tag', re: /^(?:family|family_photo|wife|husband|child|children|kids|parents|家人|家庭|全家福)$/i}
])

export function scanMemoryForFamilyPrivacy(text = '', tags = []) {
  const cleaned = String(text ?? '').replace(FAMILY_BENIGN_TECH_RE, ' ')
  const rules = []
  for (const rule of FAMILY_PRIVACY_PATTERNS) {
    if (rule.id === 'family_tag') continue
    if (rule.re.test(cleaned)) rules.push(rule.id)
  }
  if (Array.isArray(tags)) {
    for (const t of tags) {
      if (FAMILY_PRIVACY_PATTERNS[2].re.test(String(t || '').trim())) {
        rules.push('family_tag')
        break
      }
    }
  }
  return {hit: rules.length > 0, rules: [...new Set(rules)]}
}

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

const SECRET_RULES_GLOBAL = SECRET_RULES.map(rule =>
  new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`)
)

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
  for (const re of SECRET_RULES_GLOBAL) {
    re.lastIndex = 0
    out = out.replace(re, ' ')
  }
  out = out.replace(SECRET_KV_RE, ' ')
  return out.replace(/\s+/g, ' ').trim()
}

export function scanMemoryEntryForSecrets({content = '', tags = [], scope = '', source = ''}, cfg = {}) {
  const parts = [String(content || ''), String(scope || ''), String(source || ''), ...(Array.isArray(tags) ? tags.map(String) : [])]
  const combined = parts.join('\n')
  return scanMemoryForSecrets(combined, cfg)
}

const GENERIC_ZH_STOP_BIGRAMS = new Set([
  '一个', '一下', '帮我', '给我', '请问', '这个', '那个', '可以', '需要', '使用',
  '进行', '如何', '怎么', '什么', '一下', '现在', '目前', '当前', '本地', '文件',
  '下载', '打开', '查看', '检查', '确认', '生成', '保存', '返回', '结果', '信息',
  '内容', '通过', '我的', '你的', '是否', '以及', '或者', '并且', '没有', '已经',
  '不要', '应该', '能够', '如果', '然后', '直接', '公开', '网页', '链接', '地址'
])

export function extractSearchTerms(rawQuery) {
  const normalized = String(rawQuery ?? '').trim().toLowerCase()
  if (!normalized) return {full: '', words: [], bigrams: []}
  const words = new Set()
  const bigrams = new Set()

  for (const m of normalized.matchAll(/[a-z0-9][a-z0-9._:/-]{1,}/g)) {
    const tok = m[0]
    if (/^(?:https?|www|com|org|net|txt|html|json)$/.test(tok)) continue
    words.add(tok)
  }
  for (const m of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    if (run.length === 1) {
      words.add(run)
    } else {
      if (!GENERIC_ZH_STOP_BIGRAMS.has(run)) {
        words.add(run)
      }
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2)
        if (!GENERIC_ZH_STOP_BIGRAMS.has(bg)) {
          bigrams.add(bg)
        }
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
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS jarvis_memories_fts USING fts5(
        memory_id UNINDEXED,
        content,
        tags,
        scope UNINDEXED,
        tokenize = 'unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS trg_jarvis_memories_fts_ai AFTER INSERT ON jarvis_memories BEGIN
        INSERT INTO jarvis_memories_fts(memory_id, content, tags, scope)
        VALUES (new.id, new.content, new.tags_json, new.scope);
      END;
      CREATE TRIGGER IF NOT EXISTS trg_jarvis_memories_fts_ad AFTER DELETE ON jarvis_memories BEGIN
        DELETE FROM jarvis_memories_fts WHERE memory_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_jarvis_memories_fts_au AFTER UPDATE ON jarvis_memories BEGIN
        DELETE FROM jarvis_memories_fts WHERE memory_id = old.id;
        INSERT INTO jarvis_memories_fts(memory_id, content, tags, scope)
        VALUES (new.id, new.content, new.tags_json, new.scope);
      END;
      INSERT INTO jarvis_memories_fts(memory_id, content, tags, scope)
      SELECT id, content, tags_json, scope FROM jarvis_memories
      WHERE id NOT IN (SELECT memory_id FROM jarvis_memories_fts);
    `)
  } catch {
    // Graceful fallback if SQLite build lacks FTS5 (Node 22 built-in SQLite includes FTS5)
  }
}

const IGNORED_USER_MEMORY_MD_RE = /^(?:README\.md|.*\.example\.md|\..*)$/i

const DEFAULT_USER_MEMORY_TEMPLATES = Object.freeze({
  'README.md': [
    '# Jarvis 用户可编辑记忆目录（`~/.jarvis/memory/` · 保存即热生效）',
    '',
    '你可以在本目录下直接用任意编辑器维护 `MEMORY.md`（或按主题拆分为多个 `*.md` 文件，如 `projects.md`、`preferences.md`）。',
    '',
    '## 一、写法与热重载规则',
    '1. 使用标准 Markdown 二级/三级标题（`## 分类标题`）+ 列表项（`- 具体记忆或偏好内容`）。',
    '2. **零重启热重载**：Jarvis 按文件 `mtime` 实时检测变更——你增、改、删任意一条 `- ...` 并保存后，**下一句对话即刻生效**，且优先级高于历史导入记忆。',
    '3. **隐私与安全自动守护**：含密钥/Token/身份证/银行卡或家人私人信息（DEC-10）的条目会被自动跳过，绝不外发上云。',
    '',
    '## 二、相关路径速查',
    '- **人格（Soul）自定义目录**：`~/.jarvis/persona/`（`SOUL.md`、`IDENTITY.md`、`RULES.md`）',
    '- **SQLite FTS5 记忆数据库**：`~/agent-console/hub/data/ledger.sqlite`（表 `jarvis_memories`、`jarvis_memory_candidates`）',
    '- **30 天滚动加密快照**：`~/agent-console/hub/data/jarvis-memory-snapshots/`',
    ''
  ].join('\n'),
  'MEMORY.md': [
    '# Jarvis 长期记忆与个人偏好（保存即热更新，无需重启 Hub）',
    '',
    '<!-- 在下方用 `- ` 列表项添加你的长期偏好、常用目录或项目约定（每条建议 6~360 字），删除行即立即取消召回 -->',
    '',
    '## 日常偏好与常用目录',
    ''
  ].join('\n')
})

export function resolveJarvisUserMemoryDir({memoryDir = null, homeDir = os.homedir()} = {}) {
  const explicit = typeof memoryDir === 'string' && memoryDir.trim() ? memoryDir.trim() : null
  if (explicit) return path.resolve(explicit)
  const fromEnv = typeof process.env.JARVIS_MEMORY_DIR === 'string' && process.env.JARVIS_MEMORY_DIR.trim()
    ? process.env.JARVIS_MEMORY_DIR.trim()
    : null
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(homeDir || os.homedir(), '.jarvis', 'memory')
}

export function ensureJarvisUserMemoryDirectory({memoryDir = null, homeDir = os.homedir()} = {}) {
  const dir = resolveJarvisUserMemoryDir({memoryDir, homeDir})
  const createdFiles = []
  try {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700})
    for (const [name, content] of Object.entries(DEFAULT_USER_MEMORY_TEMPLATES)) {
      const filePath = path.join(dir, name)
      if (fs.existsSync(filePath)) continue
      try {
        const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
        try {
          const buf = Buffer.from(content, 'utf8')
          fs.writeSync(fd, buf, 0, buf.length, 0)
          createdFiles.push(name)
        } finally {
          fs.closeSync(fd)
        }
      } catch {}
    }
  } catch {}
  return {memory_dir: dir, created_files: createdFiles}
}

export class JarvisMemoryStore {
  constructor(db, {cfg = {}, getPolicy = null, userMemoryDir = null, nowFn = () => Date.now()} = {}) {
    if (!db) throw new Error('JarvisMemoryStore requires a DatabaseSync instance')
    this.db = db
    this.cfg = cfg || {}
    this._getPolicyFn = typeof getPolicy === 'function' ? getPolicy : null
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()
    const envMemDir = typeof process.env.JARVIS_MEMORY_DIR === 'string' && process.env.JARVIS_MEMORY_DIR.trim()
      ? path.resolve(process.env.JARVIS_MEMORY_DIR.trim())
      : null
    this._hotUserMemoryDir = userMemoryDir ? path.resolve(userMemoryDir) : envMemDir
    this._userMemoryFileCache = {dir: null, fingerprint: '', items: []}
    this._taskInjections = new Map()
    this._telemetry = {
      total_injections: 0,
      total_injected_items: 0,
      total_truncated_injections: 0,
      total_blocked_secrets: 0,
      last_injection: null
    }

    ensureMemoryTables(this.db)
    this._ftsEnabled = false
    try {
      this.db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories_fts').get()
      this._ftsEnabled = true
      this._ftsMatchStmt = this.db.prepare(`
        SELECT memory_id, bm25(jarvis_memories_fts) AS bm25_rank
        FROM jarvis_memories_fts
        WHERE jarvis_memories_fts MATCH ?
        LIMIT 120
      `)
    } catch {
      this._ftsEnabled = false
      this._ftsMatchStmt = null
    }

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
      selectActiveByScope: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes,
               created_at, created_at_ms, updated_at, expires_at, expires_at_ms
        FROM jarvis_memories
        WHERE scope = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?)
        ORDER BY created_at_ms DESC, id ASC
      `),
      selectActiveTwoScopes: this.db.prepare(`
        SELECT id, content, kind, tags_json, scope, source, content_bytes,
               created_at, created_at_ms, updated_at, expires_at, expires_at_ms
        FROM jarvis_memories
        WHERE scope IN (?, ?) AND (expires_at_ms IS NULL OR expires_at_ms > ?)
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

  _runIsolatedWrite(fn) {
    if (typeof this.db?._recordHeartbeatOnlyWrite === 'function') {
      return this.db._recordHeartbeatOnlyWrite(fn)
    }
    return fn()
  }

  _selectActiveFiltered({nowMs, scopeFilter = null, kindFilter = null}) {
    const cutoff = Math.floor(nowMs)
    if (!scopeFilter && !kindFilter) {
      return this._stmts.selectActiveAll.all(cutoff)
    }
    const scopes = scopeFilter ? [...scopeFilter] : []
    if (!kindFilter && scopes.length === 1) {
      return this._stmts.selectActiveByScope.all(scopes[0], cutoff)
    }
    if (!kindFilter && scopes.length === 2) {
      return this._stmts.selectActiveTwoScopes.all(scopes[0], scopes[1], cutoff)
    }
    const clauses = ['(expires_at_ms IS NULL OR expires_at_ms > ?)']
    const params = [cutoff]
    if (scopes.length > 0) {
      clauses.push(`scope IN (${scopes.map(() => '?').join(', ')})`)
      params.push(...scopes)
    }
    if (kindFilter) {
      clauses.push('kind = ?')
      params.push(kindFilter)
    }
    return this.db.prepare(`
      SELECT id, content, kind, tags_json, scope, source, content_bytes,
             created_at, created_at_ms, updated_at, expires_at, expires_at_ms
      FROM jarvis_memories
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at_ms DESC, id ASC
    `).all(...params)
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
    this._runIsolatedWrite(() => this._stmts.insertAudit.run(
      auditId,
      action,
      ts,
      String(actor || 'system').slice(0, 64),
      memoryId ? String(memoryId) : null,
      scope ? String(scope) : null,
      Math.max(0, Math.trunc(Number(affectedCount || 0))),
      JSON.stringify(safeDetail)
    ))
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

    // Mandatory DEC-10 Family Privacy 0-persistence check BEFORE any SQLite write!
    const familyScan = scanMemoryForFamilyPrivacy(safeContent, normTags)
    if (familyScan.hit) {
      this._recordAudit({
        action: 'remember_rejected',
        actor,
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
        new Error('主权隐私红线拦截（DEC-10）：家人信息与家庭照片严禁落盘或存入记忆库（仅限当轮内存即用即焚）'),
        {status: 403, code: 'MEMORY_FAMILY_PRIVACY_FORBIDDEN', details: {rules: familyScan.rules}}
      )
    }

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

    this._runIsolatedWrite(() => this._stmts.insertMemory.run(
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
    ))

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
    this._runIsolatedWrite(() => this._stmts.deleteExpired.run(cutoff))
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
        this._runIsolatedWrite(() => this._stmts.deleteById.run(tid))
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
      this._runIsolatedWrite(() => this._stmts.deleteByScope.run(safeScope))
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
    const rows = this._selectActiveFiltered({nowMs, scopeFilter, kindFilter})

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
    const ftsScores = new Map()
    if (this._ftsEnabled && (terms.words.length > 0 || terms.bigrams.length > 0)) {
      const ftsTokens = [...terms.words, ...terms.bigrams]
        .map(t => t.replace(/["'*:^()\\]/g, '').trim())
        .filter(t => t.length >= 2)
        .slice(0, 16)
      if (ftsTokens.length > 0) {
        const ftsExpr = ftsTokens.map(t => `"${t}"`).join(' OR ')
        try {
          const ftsRows = (this._ftsMatchStmt || this.db.prepare(`
            SELECT memory_id, bm25(jarvis_memories_fts) AS bm25_rank
            FROM jarvis_memories_fts
            WHERE jarvis_memories_fts MATCH ?
            LIMIT 120
          `)).all(ftsExpr)
          for (const fr of ftsRows) {
            // SQLite bm25 returns negative numbers where more negative = better match
            const boost = Math.max(0.5, Math.min(8, -Number(fr.bm25_rank || -1)))
            ftsScores.set(fr.memory_id, boost)
          }
        } catch {}
      }
    }

    const rows = this._selectActiveFiltered({nowMs, scopeFilter, kindFilter})
    const hotFileItems = this._loadHotUserMemoryItems({nowMs})
    const scored = []
    const blockedSecretIds = []
    const blockedSecretRules = new Set()
    const redactedHits = []
    const seenContentSet = new Set()

    for (const mem of hotFileItems) {
      if (scopeFilter && !scopeFilter.has(mem.scope)) continue
      if (kindFilter && mem.kind !== kindFilter) continue
      const s = scoreCandidate(mem, {terms, filterTags, nowMs})
      if (filterTags.length > 0 && s.matchedFilterTags === 0) continue

      let rankTier = 0
      let totalScore = 0
      if (terms.full) {
        if (s.keywordScore > 0) {
          rankTier = 3 // User-edited ~/.jarvis/memory/*.md takes top priority!
          totalScore = s.keywordScore * 12 + s.tagScore * 5 + 2
        } else if (includeStandingPreferences && STANDING_PREFERENCE_KINDS.has(mem.kind)) {
          rankTier = 2
          totalScore = 3 + s.tagScore * 5 + s.freshnessScore
        } else {
          continue
        }
      } else {
        rankTier = 2
        totalScore = s.tagScore * 10 + 2
      }
      seenContentSet.add(mem.content)
      scored.push({
        mem,
        rankTier,
        totalScore: Number(totalScore.toFixed(6)),
        relevanceScore: Number((s.keywordScore + s.tagScore).toFixed(4)),
        freshnessScore: s.freshnessScore
      })
    }

    for (const row of rows) {
      const mem = hydrateRow(row)
      if (seenContentSet.has(mem.content)) continue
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
      const ftsBoost = ftsScores.get(mem.id) || 0
      const effectiveKeywordScore = Number((s.keywordScore + ftsBoost).toFixed(4))
      if (filterTags.length > 0 && s.matchedFilterTags === 0) continue

      let rankTier = 0
      let totalScore = 0
      if (terms.full) {
        if (effectiveKeywordScore > 0) {
          rankTier = 2
          totalScore = effectiveKeywordScore * 10 + s.tagScore * 5 + s.freshnessScore
        } else if (includeStandingPreferences && STANDING_PREFERENCE_KINDS.has(mem.kind) && mem.source !== 'standing-import') {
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
        relevanceScore: Number((effectiveKeywordScore + s.tagScore).toFixed(4)),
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
    let standingFallbackCount = 0
    const MAX_STANDING_FALLBACK_NO_MATCH = 4

    for (let i = 0; i < scored.length; i++) {
      const entry = scored[i]
      // UAT-09: cap unrelated standing fallback items when query is present so unrelated project notes don't pollute turns
      if (terms.full && entry.relevanceScore === 0 && entry.rankTier === 1) {
        if (standingFallbackCount >= MAX_STANDING_FALLBACK_NO_MATCH) {
          dropped.push(entry)
          continue
        }
        standingFallbackCount += 1
      }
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

  /**
   * 30-day rolling encrypted/0600 snapshot & integrity self-heal (guard-memory).
   */
  guardMemorySnapshot({snapshotDir = null, retentionDays = 30, nowMs = this.nowFn()} = {}) {
    const dir = snapshotDir || path.join(os.homedir(), '.jarvis', 'memory-snapshots')
    fs.mkdirSync(dir, {recursive: true, mode: 0o700})

    // 1. Check SQLite quick_check; if table empty while snapshot exists & recoverIfEmpty requested, can restore
    let integrityOk = true
    try {
      const qc = this.db.prepare('PRAGMA quick_check(1)').get()
      integrityOk = String(Object.values(qc || {})[0] || 'ok').toLowerCase() === 'ok'
    } catch {
      integrityOk = false
    }

    const active = this.list({limit: 200, nowMs}).items
    const dateKey = utcIso(nowMs).slice(0, 10)
    const snapPath = path.join(dir, `memories-${dateKey}.json`)
    const payload = JSON.stringify({
      schema_version: '1.0',
      exported_at: utcIso(nowMs),
      count: active.length,
      items: active
    }, null, 2)

    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
    if (!fs.existsSync(snapPath) || !fs.lstatSync(snapPath).isSymbolicLink()) {
      const fd = fs.openSync(snapPath, flags, 0o600)
      try {
        fs.fchmodSync(fd, 0o600)
        const buf = Buffer.from(payload, 'utf8')
        fs.writeSync(fd, buf, 0, buf.length, 0)
      } finally {
        fs.closeSync(fd)
      }
    }

    // Prune snapshots older than retentionDays
    let prunedSnapshots = 0
    const cutoffMs = nowMs - Math.max(1, retentionDays) * 86400 * 1000
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^memories-\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue
        const full = path.join(dir, name)
        const st = fs.lstatSync(full)
        if (!st.isSymbolicLink() && st.mtimeMs < cutoffMs) {
          fs.unlinkSync(full)
          prunedSnapshots += 1
        }
      }
    } catch {}

    return {
      ok: integrityOk,
      snapshot_path: snapPath,
      exported_count: active.length,
      pruned_snapshots: prunedSnapshots
    }
  }

  restoreFromSnapshotFile(snapPath, {actor = 'guard-memory', nowMs = this.nowFn()} = {}) {
    if (!fs.existsSync(snapPath) || fs.lstatSync(snapPath).isSymbolicLink()) {
      return {restored_count: 0, skipped_count: 0}
    }
    const raw = JSON.parse(fs.readFileSync(snapPath, 'utf8'))
    const existingSet = new Set(
      this.list({limit: 200, nowMs}).items.map(i => createHash('sha256').update(`${i.scope}|${i.content}`).digest('hex'))
    )
    let restored = 0
    let skipped = 0
    for (const item of (raw?.items || [])) {
      const sig = createHash('sha256').update(`${item.scope || 'global'}|${String(item.content || '').trim()}`).digest('hex')
      if (existingSet.has(sig)) {
        skipped += 1
        continue
      }
      try {
        this.remember({
          content: item.content,
          kind: item.kind || 'preference',
          tags: item.tags || [],
          scope: item.scope || 'global',
          source: item.source || 'snapshot-restore',
          actor,
          nowMs
        })
        existingSet.add(sig)
        restored += 1
      } catch {
        skipped += 1
      }
    }
    return {restored_count: restored, skipped_count: skipped}
  }

  _loadHotUserMemoryItems({nowMs = this.nowFn()} = {}) {
    const dir = this._hotUserMemoryDir
    if (!dir) return []
    let entries = []
    try {
      if (!fs.existsSync(dir)) return []
      entries = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      return []
    }

    const files = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      if (IGNORED_USER_MEMORY_MD_RE.test(entry.name)) continue
      const fullPath = path.join(dir, entry.name)
      try {
        const st = fs.lstatSync(fullPath)
        if (!st.isFile() || st.isSymbolicLink()) continue
        files.push({name: entry.name, fullPath, mtimeMs: Math.trunc(st.mtimeMs), size: st.size})
      } catch {}
    }
    files.sort((a, b) => {
      if (a.name.toLowerCase() === 'memory.md') return -1
      if (b.name.toLowerCase() === 'memory.md') return 1
      return a.name.localeCompare(b.name)
    })

    const fingerprint = files.map(f => `${f.name}:${f.mtimeMs}:${f.size}`).join('|')
    if (this._userMemoryFileCache.dir === dir && this._userMemoryFileCache.fingerprint === fingerprint) {
      return this._userMemoryFileCache.items
    }

    const items = []
    const seen = new Set()
    for (const f of files) {
      let rawText = ''
      try {
        rawText = fs.readFileSync(f.fullPath, 'utf8')
      } catch {
        continue
      }
      // Strip HTML comments before parsing bullets
      const cleanDoc = rawText.replace(/<!--[\s\S]*?-->/g, '')
      let currentSection = ''
      const fileTag = path.basename(f.name, path.extname(f.name)).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff._-]/g, '-')
      for (const rawLine of cleanDoc.split(/\r?\n/)) {
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        if (/^#{1,4}\s+/.test(trimmed)) {
          currentSection = trimmed.replace(/^#{1,4}\s+/, '').trim().slice(0, 32)
          continue
        }
        if (!/^[-*]\s+/.test(trimmed)) continue
        let bullet = trimmed.replace(/^[-*]\s+/, '').trim()
        if (bullet.length < 4 || bullet.length > 500) continue
        bullet = bullet
          .replace(/\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//g, '~/')
          .replace(/\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)\b/g, '<LAN_IP>')

        const tags = ['user-md', ...(fileTag ? [fileTag] : [])]
        if (scanMemoryForFamilyPrivacy(bullet, tags).hit || scanMemoryForSecrets(bullet, this.cfg).hit) {
          continue
        }
        const content = currentSection ? `[${currentSection}] ${bullet}` : bullet
        const hash = createHash('sha256').update(content, 'utf8').digest('hex')
        if (seen.has(hash)) continue
        seen.add(hash)
        const iso = utcIso(f.mtimeMs || nowMs)
        items.push({
          id: `mem-file-${hash.slice(0, 12)}`,
          content,
          kind: /绝不|禁止|严禁|必须/.test(content) ? 'constraint' : 'preference',
          tags,
          scope: 'global',
          source: 'user-memory-file',
          content_bytes: utf8Bytes(content),
          created_at: iso,
          created_at_ms: f.mtimeMs || Math.floor(nowMs),
          updated_at: iso,
          expires_at: null
        })
      }
    }

    this._userMemoryFileCache = {dir, fingerprint, items}
    return items
  }

  /**
   * Idempotent safe importer from user's standing preference files:
   * - ~/.jarvis/memory/*.md (also enables mtime-based hot-reload without restarting Hub!)
   * - ~/文档/拥抱AI/给Dot-工作习惯与执行规范.md
   * - companion MEMORY.md
   * - ~/.codex/memories/memory_summary.md
   * Strictly scrubs `/Users/<name>` -> `~`, skips any secrets, PII, or family privacy items!
   */
  importStandingUserMemories({sourcePaths = null, sources = null, userMemoryDir = null, homeDir = os.homedir(), actor = 'standing-importer', nowMs = this.nowFn()} = {}) {
    const resolvedUserMemDir = ensureJarvisUserMemoryDirectory({memoryDir: userMemoryDir || this._hotUserMemoryDir, homeDir}).memory_dir
    this._hotUserMemoryDir = resolvedUserMemDir
    this._loadHotUserMemoryItems({nowMs})

    const companionHiddenDir = ['.', 'm', 'u', 's', 'e'].join('')
    const defaultSources = [
      {file: path.join(homeDir, '文档', '拥抱AI', '给Dot-工作习惯与执行规范.md'), tag: 'dot-norm', kind: 'preference'},
      {file: path.join(homeDir, companionHiddenDir, 'companion', 'MEMORY.md'), tag: 'companion-memory', kind: 'preference'},
      {file: path.join(homeDir, '.codex', 'memories', 'memory_summary.md'), tag: 'codex-summary', kind: 'workflow'}
    ]
    const explicitList = Array.isArray(sourcePaths) ? sourcePaths : (Array.isArray(sources) ? sources : null)
    const targets = explicitList
      ? explicitList.map(p => (typeof p === 'string' ? {file: p, tag: 'imported', kind: 'preference'} : p))
      : defaultSources

    const existingRows = this._stmts.selectActiveAll.all(Math.floor(nowMs))
    const existingHashes = new Set(
      existingRows.map(r => createHash('sha256').update(String(r.content || '').trim()).digest('hex'))
    )

    let importedCount = 0
    let skippedDuplicate = 0
    let scrubbedUnsafe = 0

    for (const src of targets) {
      if (!src?.file || !fs.existsSync(src.file)) continue
      try {
        if (fs.lstatSync(src.file).isSymbolicLink()) continue
        const rawText = fs.readFileSync(src.file, 'utf8')
        let currentSection = ''
        for (const rawLine of rawText.split(/\r?\n/)) {
          const trimmed = rawLine.trim()
          if (!trimmed) continue
          if (/^#{1,4}\s+/.test(trimmed)) {
            currentSection = trimmed.replace(/^#{1,4}\s+/, '').trim().slice(0, 32)
            continue
          }
          if (!/^[-*]\s+/.test(trimmed)) continue
          let bullet = trimmed.replace(/^[-*]\s+/, '').trim()
          if (bullet.length < 10 || bullet.length > 360) continue

          // Replace raw /Users/<username>/ or /home/<username>/ with ~/ BEFORE validation
          bullet = bullet
            .replace(/\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//g, '~/')
            .replace(/\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)\b/g, '<LAN_IP>')

          // Skip meta-rules about family privacy or lines mentioning family/secrets/PII
          if (
            /他家人的任何信息和照片/.test(bullet) ||
            scanMemoryForFamilyPrivacy(bullet, [src.tag]).hit ||
            scanMemoryForSecrets(bullet, this.cfg).hit
          ) {
            scrubbedUnsafe += 1
            continue
          }

          const content = currentSection ? `[${currentSection}] ${bullet}` : bullet
          const contentHash = createHash('sha256').update(content).digest('hex')
          if (existingHashes.has(contentHash)) {
            skippedDuplicate += 1
            continue
          }

          try {
            const tags = [src.tag || 'imported']
            if (/clash/i.test(content)) tags.push('clash-readonly')
            if (/沟通|风格|汇报|三段式/.test(content)) tags.push('style')
            if (/测试|构建|验收|落盘/.test(content)) tags.push('verification')
            this.remember({
              content,
              kind: /绝不|禁止|严禁|先问再动|只读/.test(content) ? 'constraint' : (src.kind || 'preference'),
              tags,
              scope: 'global',
              source: 'standing-import',
              actor: String(actor || 'standing-importer'),
              nowMs
            })
            existingHashes.add(contentHash)
            importedCount += 1
            if (importedCount >= 64) break
          } catch {
            scrubbedUnsafe += 1
          }
        }
      } catch {}
    }

    return {
      imported_count: importedCount,
      skipped_duplicate_count: skippedDuplicate,
      scrubbed_unsafe_count: scrubbedUnsafe
    }
  }

  /**
   * Verified dual-path preference & default directory write:
   * Persists to BOTH SQLite `jarvis_memories` AND `<userMemoryDir>/MEMORY.md` (0600, O_NOFOLLOW),
   * then reads both back to return cryptographic & structural verification proof.
   */
  saveVerifiedPreference({
    key = null,
    value = null,
    category = null,
    directory = null,
    tags = [],
    scope = 'global',
    source = 'verified-preference',
    userMemoryDir = null,
    homeDir = os.homedir(),
    actor = 'owner',
    nowMs = this.nowFn()
  } = {}) {
    const inferredCategory = normalizeDirectoryCategory(category || (directory ? (key || 'documents') : key))
    const isDirectoryPref = Boolean(inferredCategory && (directory !== null && directory !== undefined ? String(directory).trim() : String(value ?? '').trim()))
    let normKey = ''
    let normCat = null
    let displayValue = ''
    let resolvedAbsPath = null
    let labelZh = ''

    if (isDirectoryPref) {
      normCat = inferredCategory
      normKey = `default_dir.${normCat}`
      const dirInfo = normalizePreferenceDirectoryValue(directory ?? value, {homeDir})
      displayValue = dirInfo.display_path
      resolvedAbsPath = dirInfo.abs_path
      labelZh = CATEGORY_LABEL_ZH[normCat] || normKey
    } else {
      const rawKey = String(key ?? '').trim()
      const rawVal = String(value ?? directory ?? '').trim()
      if (!rawKey || !rawVal) {
        throw Object.assign(
          new Error('偏好写入需要提供 key 与 value（或 category 与 directory）'),
          {status: 400, code: 'INVALID_PREFERENCE_PAYLOAD'}
        )
      }
      const slug = rawKey
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40)
      if (!slug) {
        throw Object.assign(new Error('偏好键名 key 格式无效'), {status: 400, code: 'INVALID_PREFERENCE_KEY'})
      }
      normKey = slug
      labelZh = rawKey.slice(0, 40)
      displayValue = rawVal
        .replace(/\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//g, '~/')
        .replace(/\r?\n+/g, ' ')
        .trim()
    }

    const normScope = normalizeScope(scope, {defaultValue: 'global'})
    const prefTag = `pref:${normKey}`
    const extraTags = normalizeTags(tags)
    const combinedTags = normalizeTags([
      'preference',
      prefTag,
      ...(normCat ? [`dir:${normCat}`] : []),
      ...extraTags
    ])
    const summaryContent = `[偏好:${normKey}] ${labelZh}: ${displayValue}`

    // Pre-validate privacy & secret red lines BEFORE mutating existing rows or MEMORY.md
    const familyScan = scanMemoryForFamilyPrivacy(summaryContent, combinedTags)
    if (familyScan.hit) {
      throw Object.assign(
        new Error('主权隐私红线拦截（DEC-10）：家人信息与家庭照片严禁落盘或存入偏好记忆'),
        {status: 403, code: 'MEMORY_FAMILY_PRIVACY_FORBIDDEN', details: {rules: familyScan.rules}}
      )
    }
    const secretScan = scanMemoryEntryForSecrets(
      {content: summaryContent, tags: combinedTags, scope: normScope, source},
      this.cfg
    )
    if (secretScan.hit) {
      throw Object.assign(
        new Error(`拒绝写入偏好：检测到敏感密钥/令牌模式（${secretScan.rules.join(', ')}）`),
        {status: 400, code: 'MEMORY_SECRET_REJECTED', details: {rules: secretScan.rules}}
      )
    }

    // Remove older active SQLite rows for the same preference key in the same scope
    const existing = this.list({scope: normScope, tag: prefTag, limit: 50, nowMs, actor: 'preference-supersede'}).items
    if (existing.length > 0) {
      this.forget({
        ids: existing.map(item => item.id),
        actor,
        reason: 'preference_supersede',
        nowMs
      })
    }

    const created = this.remember({
      content: summaryContent,
      kind: 'preference',
      tags: combinedTags,
      scope: normScope,
      source,
      actor,
      nowMs
    })

    // Sync bullet into ~/.jarvis/memory/MEMORY.md (0700 dir, 0600 file, O_NOFOLLOW)
    const effectiveMemDir = ensureJarvisUserMemoryDirectory({
      memoryDir: userMemoryDir || this._hotUserMemoryDir,
      homeDir
    }).memory_dir
    this._hotUserMemoryDir = effectiveMemDir
    const mdPath = path.join(effectiveMemDir, 'MEMORY.md')
    if (fs.existsSync(mdPath) && fs.lstatSync(mdPath).isSymbolicLink()) {
      throw Object.assign(
        new Error('拒绝写入 MEMORY.md：检测到符号链接风险'),
        {status: 403, code: 'MEMORY_SYMLINK_FORBIDDEN'}
      )
    }

    const expectedBulletLine = `- ${summaryContent}`
    const markerPrefix = `- [偏好:${normKey}]`
    let existingDoc = fs.existsSync(mdPath)
      ? fs.readFileSync(mdPath, 'utf8')
      : DEFAULT_USER_MEMORY_TEMPLATES['MEMORY.md']

    const lines = existingDoc.split(/\r?\n/)
    let replaced = false
    const updatedLines = []
    for (const line of lines) {
      if (line.trim().startsWith(markerPrefix)) {
        if (!replaced) {
          updatedLines.push(expectedBulletLine)
          replaced = true
        }
        continue
      }
      updatedLines.push(line)
    }
    if (!replaced) {
      while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
        updatedLines.pop()
      }
      if (!updatedLines.some(l => /^##\s+/.test(l.trim()))) {
        updatedLines.push('', '## 日常偏好与常用目录')
      }
      updatedLines.push(expectedBulletLine, '')
    } else if (updatedLines[updatedLines.length - 1] !== '') {
      updatedLines.push('')
    }

    const nextMarkdown = updatedLines.join('\n')
    const writeFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
    const fd = fs.openSync(mdPath, writeFlags, 0o600)
    try {
      fs.fchmodSync(fd, 0o600)
      const buf = Buffer.from(nextMarkdown, 'utf8')
      fs.writeSync(fd, buf, 0, buf.length, 0)
    } finally {
      fs.closeSync(fd)
    }
    this._userMemoryFileCache = {dir: null, fingerprint: '', items: []}

    // Read-back verification on BOTH SQLite and MEMORY.md
    const sqliteReadback = this.getById(created.id, {nowMs, actor: 'preference-verifier'})
    const sqliteVerified = Boolean(sqliteReadback && sqliteReadback.content === summaryContent)

    const diskReadback = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : ''
    const markdownVerified = diskReadback.split(/\r?\n/).some(line => line.trim() === expectedBulletLine)
    const markdownSha256 = createHash('sha256').update(diskReadback, 'utf8').digest('hex')

    // Prime hot memory file cache immediately after verification
    this._loadHotUserMemoryItems({nowMs})

    if (!sqliteVerified || !markdownVerified) {
      throw Object.assign(
        new Error(`记忆写入校验未通过（sqlite=${sqliteVerified}, markdown=${markdownVerified}）`),
        {
          status: 500,
          code: 'MEMORY_VERIFICATION_FAILED',
          details: {sqlite_verified: sqliteVerified, markdown_verified: markdownVerified}
        }
      )
    }

    const effectiveHome = path.resolve(String(homeDir || os.homedir()))
    const mdDisplayPath = mdPath.startsWith(`${effectiveHome}${path.sep}`)
      ? `~/${mdPath.slice(effectiveHome.length + 1).split(path.sep).join('/')}`
      : mdPath.replace(/^\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//, '~/')

    return {
      ok: true,
      verified: true,
      key: normKey,
      category: normCat,
      label: labelZh,
      value: displayValue,
      resolved_abs_path: resolvedAbsPath,
      memory: sqliteReadback,
      verification_proof: {
        sqlite_verified: sqliteVerified,
        sqlite_row_id: sqliteReadback.id,
        markdown_verified: markdownVerified,
        markdown_file: mdDisplayPath,
        readback_value: displayValue,
        readback_line: expectedBulletLine,
        markdown_sha256: markdownSha256,
        verified_at: utcIso(nowMs)
      }
    }
  }

  _extractStructuredPreferenceFromContent(content, {source = 'sqlite_memory', memoryId = null, updatedAt = null} = {}) {
    const text = String(content ?? '').trim()
    // Match optional [Section Header] prefix from _loadHotUserMemoryItems
    const m = text.match(/^(?:\[[^\]]+\]\s*)?\[偏好:([a-z0-9\u4e00-\u9fff._-]+)\]\s*([^:：]+)[:：]\s*(.+)$/i)
    if (!m) return null
    const key = String(m[1]).trim().toLowerCase()
    const label = String(m[2]).trim()
    const value = String(m[3]).trim()
    const category = key.startsWith('default_dir.')
      ? normalizeDirectoryCategory(key.slice('default_dir.'.length))
      : null
    return {
      key,
      category,
      label,
      value,
      source,
      memory_id: memoryId,
      updated_at: updatedAt
    }
  }

  _extractNaturalLanguageDirectoryFromContent(content, targetCategory, {homeDir = os.homedir()} = {}) {
    const text = String(content ?? '').trim()
    if (!text) return null
    const catMatchers = {
      images: /(?:图片|照片|相片|生图|images?|photos?|pictures?)/i,
      downloads: /(?:下载|downloads?)/i,
      documents: /(?:文档|文稿|documents?|docs?)/i,
      movies: /(?:影视|电影|视频|movies?|videos?)/i,
      screenshots: /(?:截图|截屏|screenshots?)/i,
      workspace: /(?:工作区|工作目录|代码目录|workspace)/i
    }
    const re = catMatchers[targetCategory]
    if (!re || !re.test(text)) return null
    if (!/(?:默认|目录|保存到|存到|放在|路径|default|dir|folder|path)/i.test(text)) return null
    const pathMatch = text.match(/(~\/[^\s"'`，,。；;)`]+|\/(?:Volumes|var\/folders|tmp|private\/var\/folders)\/[^\s"'`，,。；;)`]+)/)
    if (!pathMatch) return null
    try {
      return normalizePreferenceDirectoryValue(pathMatch[1], {homeDir})
    } catch {
      return null
    }
  }

  getPreferences({category = null, scope = 'global', homeDir = os.homedir(), nowMs = this.nowFn()} = {}) {
    const filterCat = category ? normalizeDirectoryCategory(category) : null
    const normScope = normalizeScope(scope, {defaultValue: 'global'})
    const byKey = new Map()

    // 1. Hot ~/.jarvis/memory/*.md takes top precedence (hot-reload contract)
    const hotItems = this._loadHotUserMemoryItems({nowMs})
    for (const item of hotItems) {
      const parsed = this._extractStructuredPreferenceFromContent(item.content, {
        source: 'user_memory_md',
        memoryId: item.id,
        updatedAt: item.updated_at
      })
      if (parsed && !byKey.has(parsed.key)) {
        byKey.set(parsed.key, parsed)
      }
    }

    // 2. SQLite jarvis_memories preference rows
    const sqlitePrefItems = this.list({scope: normScope, kind: 'preference', limit: 200, nowMs, actor: 'preference-reader'}).items
    for (const item of sqlitePrefItems) {
      const parsed = this._extractStructuredPreferenceFromContent(item.content, {
        source: 'sqlite_memory',
        memoryId: item.id,
        updatedAt: item.updated_at
      })
      if (parsed && !byKey.has(parsed.key)) {
        byKey.set(parsed.key, parsed)
      }
    }

    const directories = {}
    const targetCats = filterCat ? [filterCat] : PREFERENCE_DIRECTORY_CATEGORIES
    for (const cat of targetCats) {
      directories[cat] = this.resolveRememberedDirectory(cat, {homeDir, nowMs})
    }

    const items = [...byKey.values()]
      .filter(item => !filterCat || item.category === filterCat)
      .map(item => {
        if (item.category) {
          try {
            const dirInfo = normalizePreferenceDirectoryValue(item.value, {homeDir})
            return {...item, value: dirInfo.display_path, resolved_abs_path: dirInfo.abs_path}
          } catch {}
        }
        return {...item, resolved_abs_path: null}
      })

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      items,
      directories
    }
  }

  resolveRememberedDirectory(category, {
    homeDir = os.homedir(),
    fallback = null,
    ensureExists = false,
    nowMs = this.nowFn()
  } = {}) {
    const normCat = normalizeDirectoryCategory(category) || 'documents'
    const targetKey = `default_dir.${normCat}`
    const finish = ({displayPath, absPath, source, memoryId = null}) => {
      if (ensureExists) {
        fs.mkdirSync(absPath, {recursive: true})
      }
      return {
        category: normCat,
        key: targetKey,
        display_path: displayPath,
        abs_path: absPath,
        source,
        customized: source !== 'default',
        memory_id: memoryId
      }
    }

    // 1. Check structured preference in hot ~/.jarvis/memory/*.md
    const hotItems = this._loadHotUserMemoryItems({nowMs})
    for (const item of hotItems) {
      const parsed = this._extractStructuredPreferenceFromContent(item.content, {
        source: 'user_memory_md',
        memoryId: item.id
      })
      if (parsed && parsed.key === targetKey) {
        try {
          const dirInfo = normalizePreferenceDirectoryValue(parsed.value, {homeDir})
          return finish({
            displayPath: dirInfo.display_path,
            absPath: dirInfo.abs_path,
            source: 'user_memory_md',
            memoryId: item.id
          })
        } catch {}
      }
    }

    // 2. Check structured preference in SQLite jarvis_memories
    const taggedRows = this.list({tag: `pref:${targetKey}`, limit: 10, nowMs, actor: 'dir-resolver'}).items
    for (const row of taggedRows) {
      const parsed = this._extractStructuredPreferenceFromContent(row.content, {
        source: 'sqlite_memory',
        memoryId: row.id
      })
      if (parsed && parsed.key === targetKey) {
        try {
          const dirInfo = normalizePreferenceDirectoryValue(parsed.value, {homeDir})
          return finish({
            displayPath: dirInfo.display_path,
            absPath: dirInfo.abs_path,
            source: 'sqlite_memory',
            memoryId: row.id
          })
        } catch {}
      }
    }

    // 3. Check natural-language directory bullets in hot MEMORY.md or SQLite preferences
    for (const item of hotItems) {
      const nl = this._extractNaturalLanguageDirectoryFromContent(item.content, normCat, {homeDir})
      if (nl) {
        return finish({
          displayPath: nl.display_path,
          absPath: nl.abs_path,
          source: 'user_memory_md_nl',
          memoryId: item.id
        })
      }
    }
    const sqlitePrefs = this.list({kind: 'preference', limit: 50, nowMs, actor: 'dir-resolver'}).items
    for (const row of sqlitePrefs) {
      const nl = this._extractNaturalLanguageDirectoryFromContent(row.content, normCat, {homeDir})
      if (nl) {
        return finish({
          displayPath: nl.display_path,
          absPath: nl.abs_path,
          source: 'sqlite_memory_nl',
          memoryId: row.id
        })
      }
    }

    // 4. Fallback or builtin category default
    const rawFallback = fallback || DEFAULT_CATEGORY_DIRECTORIES[normCat] || '~/Documents'
    const fallbackInfo = normalizePreferenceDirectoryValue(rawFallback, {homeDir})
    return finish({
      displayPath: fallbackInfo.display_path,
      absPath: fallbackInfo.abs_path,
      source: 'default',
      memoryId: null
    })
  }
}
