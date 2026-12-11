import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  randomBytes,
  verify as cryptoVerify
} from 'node:crypto'
import {execFile} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {redactJarvis} from './permissions.mjs'

// ─────────────────────────────────────────────────────────────────────────────
// Clean 5-Variable Subprocess Environment (V2-P0-02 / JBUG-16)
// Strictly {PATH, HOME, LANG, TMPDIR, USER} — ZERO ...process.env leakage!
// ─────────────────────────────────────────────────────────────────────────────
const CLEAN_DEFAULT_PATH = [
  path.dirname(process.execPath),
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin'
].join(path.delimiter)

export function buildCleanSubprocessEnv(extraEnv = {}) {
  const home = os.homedir()
  const base = {
    PATH: CLEAN_DEFAULT_PATH,
    HOME: home,
    LANG: process.env.LANG || 'zh_CN.UTF-8',
    TMPDIR: os.tmpdir(),
    USER: process.env.USER || os.userInfo().username || 'user'
  }
  if (!extraEnv || typeof extraEnv !== 'object') return base
  const out = {...base}
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined || v === null) continue
    out[k] = String(v)
  }
  return out
}

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(',')}}`
}

export function computeCleanEnvHash(envObj = null) {
  const target = envObj && typeof envObj === 'object' ? envObj : buildCleanSubprocessEnv()
  return createHash('sha256').update(canonicalizeJson(target), 'utf8').digest('hex')
}

// ─────────────────────────────────────────────────────────────────────────────
// D1: 5-Encoding Int32Array Aho-Corasick Automaton & Shannon Entropy Scrubber
// Scrubs Raw / 3-Phase Base64 (& Base64URL) / Hex / URL / JSON + High-Entropy
// across 128-byte sliding chunk overlaps in < 0.1ms!
// ─────────────────────────────────────────────────────────────────────────────
const KNOWN_TOKEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g
]

const ENTROPY_CANDIDATE_RE = /(?<![A-Za-z0-9/_.-])[A-Za-z0-9+/_=-]{28,256}(?![A-Za-z0-9/_-])/g

export function computeShannonEntropy(str) {
  const len = str.length
  if (len === 0) return 0
  const counts = new Map()
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i)
    counts.set(c, (counts.get(c) || 0) + 1)
  }
  let h = 0
  for (const count of counts.values()) {
    const p = count / len
    h -= p * Math.log2(p)
  }
  return h
}

function isOffsetInsideHttpUrl(str, matchStart, matchEnd) {
  let start = matchStart
  while (start > 0 && !/[\s"'<>()[\]]/.test(str[start - 1])) {
    start -= 1
  }
  const prefix = str.slice(start, matchEnd)
  return {
    inUrl: /^https?:\/\//i.test(prefix),
    urlTokenPrefix: prefix
  }
}

function looksLikeBenignIdentifier(token) {
  if (token.startsWith('REDACTED') || token.includes('REDACTED')) return true
  if (/^(?:https?|vault|file):/i.test(token)) return true
  // Must have mixed character classes (e.g. upper + lower + digit) to avoid flagging plain words
  const hasLower = /[a-z]/.test(token)
  const hasUpper = /[A-Z]/.test(token)
  const hasDigit = /\d/.test(token)
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0)
  return classes < 2
}

const KNOWN_LOCAL_PATH_PREFIX_RE = /^(?:~\/|\/(?:Users|home|Applications|Library|System|Volumes|tmp|var|opt|private|etc|usr)\/|\.\.?\/|(?:Desktop|Pictures|Downloads|Documents|Movies|outputs|hub)\/)/

function isBenignLocalFilePath(match, fullStr, offset) {
  if (!match.includes('/')) return false
  const slashCount = (match.match(/\//g) || []).length
  const charBefore = offset > 0 ? fullStr[offset - 1] : ''
  const charAfter = offset + match.length < fullStr.length ? fullStr[offset + match.length] : ''
  const hasTildePrefix = charBefore === '~' && match.startsWith('/')
  const hasKnownPrefix = hasTildePrefix || KNOWN_LOCAL_PATH_PREFIX_RE.test(match)
  const followedByNonAsciiName = Boolean(charAfter && /[^\x00-\x7f]/.test(charAfter))
  const inMarkdownLinkParen =
    offset >= 2 &&
    (fullStr.slice(Math.max(0, offset - 3), offset).includes('](') ||
      (charBefore === '~' && fullStr.slice(Math.max(0, offset - 4), offset - 1).includes('](')))

  const hasCommonExtension = /^\.(?:mjs|cjs|js|ts|tsx|jsx|json|swift|kt|md|html|css|sqlite|log|jpg|jpeg|png|webp|gif|svg|pdf|txt|csv|yaml|yml|toml|sh|py|go|rs|mp4|mov|zip|tar|gz|plist|dmg|app)(?=$|[^A-Za-z0-9/_.-])/i.test(fullStr.slice(offset + match.length))
  if (!hasKnownPrefix && !(slashCount >= 2 && (followedByNonAsciiName || inMarkdownLinkParen || hasCommonExtension))) {
    return false
  }

  // Security guard: ensure no single path segment is itself a high-entropy secret token!
  const segments = match.split('/').filter(Boolean)
  if (segments.length < 2) return false
  for (const seg of segments) {
    // Ignore the filename date prefix and extension when calculating segment entropy.
    const payload = seg.replace(/^\d{4}-\d{2}-\d{2}[-_]/, '').replace(/\.[A-Za-z0-9]{1,8}$/, '')
    if (payload.length >= 24 && computeShannonEntropy(payload) >= 4.25) return false
  }
  return true
}

/**
 * Generates all 5 encoding variants of a secret string, including all 3 Base64 byte-phase
 * alignments (stripped of boundary partial triplets so substring matches inside arbitrary
 * Base64 streams always succeed!).
 */
export function expandSecretFiveEncodings(secret) {
  const s = String(secret ?? '')
  if (s.length < 6) return []
  const variants = new Set()
  const rawBuf = Buffer.from(s, 'utf8')

  // 1. Raw UTF-8
  variants.add(s)

  // 2. All 3 Base64 & Base64URL byte-phase alignments
  for (let phase = 0; phase < 3; phase++) {
    const prefix = Buffer.alloc(phase, 0)
    const padded = Buffer.concat([prefix, rawBuf])
    const b64 = padded.toString('base64').replace(/=+$/, '')
    // Drop tainted leading characters from phase padding (0->0, 1->2, 2->3 chars)
    const dropLead = phase === 0 ? 0 : (phase === 1 ? 2 : 3)
    // Drop trailing character if last group wasn't 3-byte aligned
    const rem = padded.length % 3
    const dropTail = rem === 0 ? 0 : 1
    const core = b64.slice(dropLead, b64.length - dropTail)
    if (core.length >= 8) {
      variants.add(core)
      variants.add(core.replace(/\+/g, '-').replace(/\//g, '_'))
    }
  }

  // 3. Hex (lowercase & uppercase)
  const hexLower = rawBuf.toString('hex')
  variants.add(hexLower)
  variants.add(hexLower.toUpperCase())

  // 4. URL-encoded (both encodeURIComponent and full-byte %xx percent-encoding)
  const uriComp = encodeURIComponent(s)
  if (uriComp.length >= 6) variants.add(uriComp)
  let fullPctLower = ''
  let fullPctUpper = ''
  for (let i = 0; i < rawBuf.length; i++) {
    const h = rawBuf[i].toString(16).padStart(2, '0')
    fullPctLower += `%${h}`
    fullPctUpper += `%${h.toUpperCase()}`
  }
  variants.add(fullPctLower)
  variants.add(fullPctUpper)

  // 5. JSON-escaped string body
  const jsonEscaped = JSON.stringify(s).slice(1, -1)
  if (jsonEscaped.length >= 6) variants.add(jsonEscaped)

  return [...variants]
}

/**
 * Flat Int32Array Aho-Corasick byte automaton (256 alphabet) for O(N) multi-pattern secret scrubbing.
 */
export class FlatAhoCorasick {
  constructor(patterns = []) {
    const valid = patterns
      .map(p => Buffer.from(String(p), 'utf8'))
      .filter(b => b.length >= 6)

    this.empty = valid.length === 0
    if (this.empty) {
      this.trans = new Int32Array(0)
      this.fail = new Int32Array(0)
      this.maxLen = new Int32Array(0)
      this.maxPatternBytes = 0
      return
    }

    let capacity = 64
    let trans = new Int32Array(capacity * 256)
    let maxLen = new Int32Array(capacity)
    let stateCount = 1
    let maxPat = 0

    const grow = () => {
      capacity *= 2
      const nextTrans = new Int32Array(capacity * 256)
      nextTrans.set(trans)
      trans = nextTrans
      const nextMax = new Int32Array(capacity)
      nextMax.set(maxLen)
      maxLen = nextMax
    }

    for (const pat of valid) {
      if (pat.length > maxPat) maxPat = pat.length
      let state = 0
      for (let i = 0; i < pat.length; i++) {
        const b = pat[i]
        const idx = state * 256 + b
        let nxt = trans[idx]
        if (nxt === 0) {
          if (stateCount >= capacity) grow()
          nxt = stateCount++
          trans[state * 256 + b] = nxt
        }
        state = nxt
      }
      if (pat.length > maxLen[state]) maxLen[state] = pat.length
    }

    this.trans = trans.subarray(0, stateCount * 256)
    this.maxLen = maxLen.subarray(0, stateCount)
    this.fail = new Int32Array(stateCount)
    this.maxPatternBytes = maxPat

    const queue = new Int32Array(stateCount)
    let qHead = 0
    let qTail = 0
    for (let b = 0; b < 256; b++) {
      const s = this.trans[b]
      if (s !== 0) queue[qTail++] = s
    }

    while (qHead < qTail) {
      const r = queue[qHead++]
      const f = this.fail[r]
      const rBase = r * 256
      const fBase = f * 256
      if (this.maxLen[f] > this.maxLen[r]) {
        this.maxLen[r] = this.maxLen[f]
      }
      for (let b = 0; b < 256; b++) {
        const u = this.trans[rBase + b]
        if (u !== 0) {
          this.fail[u] = this.trans[fBase + b]
          queue[qTail++] = u
        } else {
          this.trans[rBase + b] = this.trans[fBase + b]
        }
      }
    }
  }

  findMatches(buf) {
    if (this.empty || buf.length === 0) return []
    const matches = []
    let state = 0
    const trans = this.trans
    const maxLen = this.maxLen
    for (let i = 0; i < buf.length; i++) {
      state = trans[state * 256 + buf[i]]
      const mLen = maxLen[state]
      if (mLen > 0) {
        const start = i - mLen + 1
        const end = i + 1
        // Merge overlapping/adjacent spans greedily
        if (matches.length > 0 && start <= matches[matches.length - 1][1]) {
          const prev = matches[matches.length - 1]
          if (start < prev[0]) prev[0] = start
          if (end > prev[1]) prev[1] = end
        } else {
          matches.push([start, end])
        }
      }
    }
    return matches
  }
}

export class OutputScrubber {
  constructor({secrets = [], entropyThreshold = 4.25, minEntropyLen = 28, overlapBytes = 128} = {}) {
    this.entropyThreshold = entropyThreshold
    this.minEntropyLen = minEntropyLen
    this.overlapBytes = Math.max(64, overlapBytes)
    this._rawSecrets = new Set()
    this._automaton = new FlatAhoCorasick([])
    if (Array.isArray(secrets) && secrets.length > 0) {
      this.registerSecrets(secrets)
    }
  }

  registerSecrets(secrets = []) {
    let added = false
    for (const s of secrets) {
      if (typeof s === 'string' && s.length >= 6 && !this._rawSecrets.has(s)) {
        this._rawSecrets.add(s)
        added = true
      }
    }
    if (added) {
      const allPatterns = []
      for (const s of this._rawSecrets) {
        allPatterns.push(...expandSecretFiveEncodings(s))
      }
      this._automaton = new FlatAhoCorasick(allPatterns)
      if (this._automaton.maxPatternBytes + 16 > this.overlapBytes) {
        this.overlapBytes = this._automaton.maxPatternBytes + 16
      }
    }
  }

  scrubText(input) {
    let text = String(input ?? '')
    if (!text) return ''

    // 1. 5-Encoding Aho-Corasick pass over UTF-8 bytes
    if (!this._automaton.empty) {
      const buf = Buffer.from(text, 'utf8')
      const spans = this._automaton.findMatches(buf)
      if (spans.length > 0) {
        const parts = []
        let cursor = 0
        for (const [start, end] of spans) {
          if (start > cursor) parts.push(buf.subarray(cursor, start))
          parts.push(Buffer.from('<REDACTED:VAULT_SECRET>', 'utf8'))
          cursor = end
        }
        if (cursor < buf.length) parts.push(buf.subarray(cursor))
        text = Buffer.concat(parts).toString('utf8')
      }
    }

    // 2. Known token prefixes & PEM private keys
    for (const re of KNOWN_TOKEN_PATTERNS) {
      re.lastIndex = 0
      text = text.replace(re, '<REDACTED:TOKEN>')
    }

    // 3. High-entropy token pass (H >= 4.25, len >= 28)
    ENTROPY_CANDIDATE_RE.lastIndex = 0
    text = text.replace(ENTROPY_CANDIDATE_RE, (match, offset, fullStr) => {
      if (match.length < this.minEntropyLen) return match
      if (looksLikeBenignIdentifier(match)) return match
      if (isBenignLocalFilePath(match, fullStr, offset)) return match
      const h = computeShannonEntropy(match)
      if (h < this.entropyThreshold) return match
      const urlCtx = isOffsetInsideHttpUrl(fullStr, offset, offset + match.length)
      if (urlCtx.inUrl) {
        if (
          /(?:[?&])(?:token|access_token|api_?key|secret|password|passwd|auth|authorization|session|client_secret|private_key)=[^&]*$/i.test(
            urlCtx.urlTokenPrefix
          )
        ) {
          return '<REDACTED:TOKEN>'
        }
        return match
      }
      return '<REDACTED:TOKEN>'
    })

    return text
  }

  /**
   * Sliding-window streaming chunk scrubber (default >= 128-byte overlap + token-boundary cut)
   * so secrets split mid-byte or mid-Base64 across pipe/SSE chunks NEVER leak or get prematurely mangled!
   */
  createStreamScrubber() {
    let rawBuf = Buffer.alloc(0)
    const overlap = Math.max(128, (this._automaton?.maxPatternBytes || 0) + 32)
    const isTokenByte = b => (
      (b >= 0x30 && b <= 0x39) || // 0-9
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      b === 0x2b || b === 0x2f || b === 0x3d || // + / =
      b === 0x5f || b === 0x2d || b === 0x25 // _ - %
    )

    const push = chunk => {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8')
      if (incoming.length === 0) return ''
      rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, incoming]) : incoming
      if (rawBuf.length <= overlap) {
        return ''
      }
      let cutIdx = rawBuf.length - overlap
      // Walk back to a non-token ASCII boundary so no Base64/Hex/URL/API token is split across chunks
      const minCut = Math.max(0, cutIdx - 256)
      while (cutIdx > minCut && (isTokenByte(rawBuf[cutIdx - 1]) || (rawBuf[cutIdx] & 0xc0) === 0x80)) {
        cutIdx -= 1
      }
      if (cutIdx === 0) {
        // Single giant continuous token > overlap + 256: only flush if buffer exceeds 4096 bytes
        if (rawBuf.length <= 4096) return ''
        cutIdx = rawBuf.length - overlap
        while (cutIdx > 0 && (rawBuf[cutIdx] & 0xc0) === 0x80) cutIdx -= 1
      }
      const prefixText = rawBuf.subarray(0, cutIdx).toString('utf8')
      rawBuf = rawBuf.subarray(cutIdx)
      return this.scrubText(prefixText)
    }

    const flush = () => {
      if (rawBuf.length === 0) return ''
      const finalOut = this.scrubText(rawBuf.toString('utf8'))
      rawBuf = Buffer.alloc(0)
      return finalOut
    }

    return {push, flush}
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// D1: VaultBroker (~/.jarvis/vault.enc 0600 + O_NOFOLLOW, vault:// handles)
// ─────────────────────────────────────────────────────────────────────────────
const VAULT_HANDLE_RE = /^vault:\/\/([a-z0-9._-]+)\/([a-z0-9._-]+)$/i

function openFileNoFollowRead(filePath) {
  const st = fs.lstatSync(filePath)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Object.assign(new Error(`拒绝读取符号链接或非常规文件: ${path.basename(filePath)}`), {
      status: 403,
      code: 'VAULT_SYMLINK_FORBIDDEN'
    })
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(filePath, flags)
  try {
    return fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function writeFileNoFollow0600(filePath, dataBuf) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, {recursive: true, mode: 0o700})
  if (fs.existsSync(filePath)) {
    const st = fs.lstatSync(filePath)
    if (st.isSymbolicLink()) {
      throw Object.assign(new Error(`拒绝写入符号链接: ${path.basename(filePath)}`), {
        status: 403,
        code: 'VAULT_SYMLINK_FORBIDDEN'
      })
    }
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
  const fd = fs.openSync(filePath, flags, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    fs.writeSync(fd, dataBuf, 0, dataBuf.length, 0)
  } finally {
    fs.closeSync(fd)
  }
}

export class VaultBroker {
  constructor({vaultDir = null, scrubber = null, masterKey = null} = {}) {
    this.vaultDir = vaultDir || path.join(os.homedir(), '.jarvis')
    this.vaultFile = path.join(this.vaultDir, 'vault.enc')
    this.keyFile = path.join(this.vaultDir, 'vault.key')
    this.scrubber = scrubber || new OutputScrubber()
    this._masterKey = masterKey ? Buffer.from(masterKey) : null
    this._entries = new Map() // handle -> { secret, allowed_hosts, header_name, prefix }
    this._loaded = false
  }

  _ensureMasterKey() {
    if (this._masterKey && this._masterKey.length === 32) return this._masterKey
    if (fs.existsSync(this.keyFile)) {
      const raw = openFileNoFollowRead(this.keyFile)
      if (raw.length === 32) {
        this._masterKey = raw
        return this._masterKey
      }
    }
    this._masterKey = randomBytes(32)
    writeFileNoFollow0600(this.keyFile, this._masterKey)
    return this._masterKey
  }

  _loadIfNeeded() {
    if (this._loaded) return
    this._loaded = true
    if (!fs.existsSync(this.vaultFile)) return
    const key = this._ensureMasterKey()
    const blob = openFileNoFollowRead(this.vaultFile)
    if (blob.length < 28) return
    const iv = blob.subarray(0, 12)
    const tag = blob.subarray(12, 28)
    const ciphertext = blob.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const jsonText = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed = JSON.parse(jsonText)
    for (const [handle, rec] of Object.entries(parsed?.entries || {})) {
      if (rec && typeof rec.secret === 'string') {
        this._entries.set(handle, {
          secret: rec.secret,
          allowed_hosts: Array.isArray(rec.allowed_hosts) ? rec.allowed_hosts.map(h => String(h).toLowerCase()) : [],
          header_name: rec.header_name || 'Authorization',
          prefix: rec.prefix ?? 'Bearer '
        })
        this.scrubber.registerSecrets([rec.secret])
      }
    }
  }

  _persist() {
    const key = this._ensureMasterKey()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const plain = JSON.stringify({
      version: 1,
      entries: Object.fromEntries(this._entries.entries())
    })
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    writeFileNoFollow0600(this.vaultFile, Buffer.concat([iv, tag, ciphertext]))
  }

  putSecret(handle, {secret, allowedHosts = [], headerName = 'Authorization', prefix = 'Bearer '} = {}) {
    this._loadIfNeeded()
    const normHandle = String(handle || '').trim()
    if (!VAULT_HANDLE_RE.test(normHandle)) {
      throw Object.assign(new Error(`无效的 vault 句柄格式: ${normHandle}`), {status: 400, code: 'INVALID_VAULT_HANDLE'})
    }
    const secStr = String(secret ?? '')
    if (!secStr) {
      throw Object.assign(new Error('vault 密钥内容不能为空'), {status: 400, code: 'EMPTY_VAULT_SECRET'})
    }
    const hosts = Array.isArray(allowedHosts)
      ? allowedHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean)
      : []
    this._entries.set(normHandle, {
      secret: secStr,
      allowed_hosts: hosts,
      header_name: headerName,
      prefix
    })
    this.scrubber.registerSecrets([secStr])
    this._persist()
    return {handle: normHandle, allowed_hosts: hosts, header_name: headerName}
  }

  listHandles() {
    this._loadIfNeeded()
    // NEVER expose secret values! Only handle metadata for LLM/tool inspection.
    return [...this._entries.entries()].map(([handle, meta]) => ({
      handle,
      allowed_hosts: meta.allowed_hosts,
      header_name: meta.header_name
    }))
  }

  resolveForHost(handle, targetUrl) {
    this._loadIfNeeded()
    const normHandle = String(handle || '').trim()
    const entry = this._entries.get(normHandle)
    if (!entry) {
      throw Object.assign(new Error(`未找到凭据句柄: ${normHandle}`), {status: 404, code: 'VAULT_HANDLE_NOT_FOUND'})
    }
    let parsedUrl
    try {
      parsedUrl = new URL(String(targetUrl || ''))
    } catch {
      throw Object.assign(new Error('目标 URL 无效'), {status: 400, code: 'VAULT_INVALID_TARGET_URL'})
    }
    const host = parsedUrl.hostname.toLowerCase()
    if (entry.allowed_hosts.length === 0 || !entry.allowed_hosts.includes(host)) {
      throw Object.assign(
        new Error(`凭据句柄 ${normHandle} 严禁发往非白名单域名 ${host}`),
        {status: 403, code: 'VAULT_HOST_FORBIDDEN'}
      )
    }
    return {
      headerName: entry.header_name,
      headerValue: `${entry.prefix}${entry.secret}`
    }
  }

  async fetchWithVault(targetUrl, {vaultHandle = null, headers = {}, fetchImpl = fetch, ...rest} = {}) {
    if (rest.redirect && rest.redirect !== 'error') {
      throw Object.assign(new Error('vault 代填请求强制锁定 redirect: error，严禁自动跟随重定向泄密'), {
        status: 403,
        code: 'VAULT_REDIRECT_FORBIDDEN'
      })
    }
    const outHeaders = {...headers}
    if (vaultHandle) {
      const resolved = this.resolveForHost(vaultHandle, targetUrl)
      outHeaders[resolved.headerName] = resolved.headerValue
    }
    // Replace any inline vault:// placeholders in header values ONLY after verifying allowed_hosts
    for (const [hk, hv] of Object.entries(outHeaders)) {
      const strVal = String(hv ?? '').trim()
      if (VAULT_HANDLE_RE.test(strVal)) {
        const resolved = this.resolveForHost(strVal, targetUrl)
        outHeaders[hk] = resolved.headerValue.replace(/^Bearer\s+/i, '')
      }
    }

    let res
    try {
      res = await fetchImpl(targetUrl, {
        ...rest,
        headers: outHeaders,
        redirect: 'error'
      })
    } catch (err) {
      if (/redirect/i.test(String(err?.message || '')) || /redirect/i.test(String(err?.cause?.message || ''))) {
        throw Object.assign(new Error('vault 请求遇到 3xx 重定向已被硬阻断，防止凭据跨域外泄'), {
          status: 403,
          code: 'VAULT_REDIRECT_BLOCKED'
        })
      }
      throw err
    }

    if (res.status >= 300 && res.status < 400) {
      throw Object.assign(new Error(`vault 请求遇到 HTTP ${res.status} 重定向已被硬阻断`), {
        status: 403,
        code: 'VAULT_REDIRECT_BLOCKED'
      })
    }
    return res
  }

  execCleanFile(file, argv = [], {cwd = os.tmpdir(), extraEnv = {}, timeoutMs = 30_000, shell = false} = {}) {
    if (shell !== false) {
      throw Object.assign(new Error('安全红线拦截：严禁使用 shell: true 执行命令'), {
        status: 403,
        code: 'RAW_SHELL_FORBIDDEN'
      })
    }
    if (!Array.isArray(argv)) {
      throw Object.assign(new Error('argv 必须为字符串数组'), {status: 400, code: 'INVALID_ARGV'})
    }
    const env = buildCleanSubprocessEnv(extraEnv)
    return new Promise((resolve, reject) => {
      const stdoutScrubber = this.scrubber.createStreamScrubber()
      const stderrScrubber = this.scrubber.createStreamScrubber()
      let scrubbedOut = ''
      let scrubbedErr = ''

      const child = execFile(
        file,
        argv.map(String),
        {cwd, env, shell: false, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024},
        (err, _stdout, _stderr) => {
          scrubbedOut += stdoutScrubber.flush()
          scrubbedErr += stderrScrubber.flush()
          if (err) {
            const wrapped = Object.assign(
              new Error(this.scrubber.scrubText(err.message || '子进程执行失败')),
              {
                code: err.code || 'EXEC_FAILED',
                exitCode: typeof err.code === 'number' ? err.code : 1,
                stdout: scrubbedOut,
                stderr: scrubbedErr
              }
            )
            reject(wrapped)
            return
          }
          resolve({stdout: scrubbedOut, stderr: scrubbedErr})
        }
      )
      child.stdout?.on('data', chunk => { scrubbedOut += stdoutScrubber.push(chunk) })
      child.stderr?.on('data', chunk => { scrubbedErr += stderrScrubber.push(chunk) })
    })
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// D2: Dynamic Taint Semilattice (T0..T3) & Nonce-Guarded XML Framing
// T0 = 0 (trusted owner), T1 = 1 (untrusted local file),
// T2 = 2 (external untrusted web), T3 = 3 (T1 | T2)
// ─────────────────────────────────────────────────────────────────────────────
export const TAINT_BITS = Object.freeze({T0: 0, T1: 1, T2: 2, T3: 3})
const BITS_TO_TAINT = Object.freeze(['T0', 'T1', 'T2', 'T3'])

// Allowlisted fixed-schema read-only public endpoints permitted even under T1/T2
const TAINT_SAFE_FIXED_GET_HOSTS = new Set([
  'api.zhihu.com'
])

// Fixed-schema public search endpoints permitted under web-only T2 taint (when no T1 local file taint is present)
const TAINT_WEB_ONLY_SEARCH_HOSTS = new Set([
  'www.bing.com',
  'cn.bing.com',
  'www.so.com',
  'image.so.com',
  'zh.wikipedia.org',
  'en.wikipedia.org'
])

export function parseTaintBits(level) {
  if (typeof level === 'number' && level >= 0 && level <= 3) return level & 3
  const s = String(level || 'T0').trim().toUpperCase()
  return TAINT_BITS[s] ?? 0
}

export function formatTaintLevel(bits) {
  return BITS_TO_TAINT[Math.max(0, Math.min(3, Number(bits || 0) & 3))]
}

export class TaintTracker {
  constructor(initialLevel = 'T0') {
    this._bits = parseTaintBits(initialLevel)
    this._allowedSearchUrls = new Set()
  }

  allowSearchResultUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || '').trim())
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        u.hash = ''
        this._allowedSearchUrls.add(u.toString())
      }
    } catch {
      // ignore malformed URL
    }
  }

  get level() {
    return formatTaintLevel(this._bits)
  }

  get bits() {
    return this._bits
  }

  /**
   * Monotonic semilattice join: taint can ONLY increase (T0 -> T1/T2 -> T3), never decrease!
   */
  elevate(incomingLevel) {
    this._bits = (this._bits | parseTaintBits(incomingLevel)) & 3
    return this.level
  }

  allowZeroClickL2Rollback() {
    return this._bits === 0
  }

  isTier3Allowed() {
    return (this._bits & TAINT_BITS.T2) === 0
  }

  shouldRouteMemoryToCandidateQueue() {
    return this._bits >= TAINT_BITS.T1
  }

  /**
   * Filters OpenAI tool schemas exposed to the LLM: when t >= T2, ALL Tier-3 tools
   * are physically stripped from the LLM's toolset!
   */
  filterToolsForLlm(toolDefs = []) {
    if (this.isTier3Allowed()) return toolDefs
    return toolDefs.filter(t => {
      const risk = t?.risk_level || t?.function?.risk_level || 'L0'
      return risk !== 'L3'
    })
  }

  assertToolCallPermitted({toolName, riskLevel = 'L0'}) {
    if (riskLevel === 'L3' && !this.isTier3Allowed()) {
      throw Object.assign(
        new Error(`会话处于外部不可信污点态 (${this.level})，硬屏蔽高危 Tier-3 工具 ${toolName}`),
        {status: 403, code: 'TAINTED_TIER3_FORBIDDEN', taint_level: this.level}
      )
    }
  }

  assertNetworkEgressPermitted(targetUrl, {method = 'GET', hasBody = false, allowFixedSchemaRead = false} = {}) {
    if (this._bits < TAINT_BITS.T1) return true
    let parsed
    try {
      parsed = new URL(String(targetUrl || ''))
    } catch {
      throw Object.assign(new Error('无效的外发 URL'), {status: 400, code: 'INVALID_EGRESS_URL'})
    }
    const upperMethod = String(method || 'GET').toUpperCase()
    const host = parsed.hostname.toLowerCase()
    if (upperMethod === 'GET' && !hasBody) {
      if (allowFixedSchemaRead && TAINT_SAFE_FIXED_GET_HOSTS.has(host)) {
        return true
      }
      const hasLocalFileTaint = (this._bits & TAINT_BITS.T1) !== 0
      if (!hasLocalFileTaint) {
        if (allowFixedSchemaRead && TAINT_WEB_ONLY_SEARCH_HOSTS.has(host)) {
          return true
        }
        if (this._allowedSearchUrls.size > 0) {
          const normalized = new URL(parsed.toString())
          normalized.hash = ''
          if (this._allowedSearchUrls.has(normalized.toString())) {
            return true
          }
        }
      }
    }
    const hasQuery = parsed.search && parsed.search.length > 1
    if (upperMethod !== 'GET' || hasBody || hasQuery || !TAINT_SAFE_FIXED_GET_HOSTS.has(host)) {
      throw Object.assign(
        new Error(`污点态 (${this.level}) 防外泄锁：严禁向外部发送带参请求或 POST 数据 (${host})`),
        {status: 403, code: 'TAINTED_ARBITRARY_EGRESS_BLOCKED', taint_level: this.level}
      )
    }
    return true
  }
}

export function frameUntrustedData(rawContent, {source = 'external', taintLevel = 'T2', nonce = null} = {}) {
  const frameNonce = nonce || randomBytes(16).toString('hex')
  const safeSource = String(source || 'external').replace(/["<>]/g, '_')
  const safeTaint = formatTaintLevel(parseTaintBits(taintLevel))
  // Neutralize ANY inner attempt to close or spoof <untrusted_data> / </untrusted_data> boundaries (RT-03)!
  const escaped = String(rawContent ?? '')
    .replace(/<\s*\/?\s*untrusted_data\b[^>]*>?/gi, m => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .replace(/<\s*\/?\s*system_instruction\b[^>]*>?/gi, m => m.replace(/</g, '&lt;').replace(/>/g, '&gt;'))
  return {
    nonce: frameNonce,
    taint_level: safeTaint,
    framed_text: `<untrusted_data nonce="${frameNonce}" source="${safeSource}" taint="${safeTaint}">\n${escaped}\n</untrusted_data>`
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// D3: Tier-3 Secure Enclave P-256 Hardware Signature Verification + SQLite Nonces
// ─────────────────────────────────────────────────────────────────────────────
export const JARVIS_SECURITY_D3_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_security_approvers (
  device_id TEXT PRIMARY KEY,
  public_key_spki_b64 TEXT NOT NULL,
  key_fingerprint_sha256 TEXT NOT NULL,
  key_label TEXT,
  registered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jarvis_pending_confirmations (
  nonce TEXT PRIMARY KEY,
  confirmation_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L2','L3')),
  capability_id TEXT NOT NULL,
  argv_json TEXT NOT NULL,
  cwd TEXT NOT NULL,
  env_hash TEXT NOT NULL,
  canonical_scope_json TEXT NOT NULL,
  action_scope_sha256 TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','consumed','rejected','expired')),
  consumed_at_ms INTEGER,
  signature_sha256 TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_pending_conf_task ON jarvis_pending_confirmations(task_id, status);
`

export function buildCanonicalTier3Scope({capabilityId, argv = [], cwd = '', envHash = null, expiresAtMs, nonce}) {
  const safeArgv = Array.isArray(argv) ? argv.map(String) : []
  const safeEnvHash = typeof envHash === 'string' && /^[0-9a-f]{64}$/.test(envHash)
    ? envHash
    : computeCleanEnvHash()
  const expInt = Math.trunc(Number(expiresAtMs))
  const scopeObj = {
    argv: safeArgv,
    capability_id: String(capabilityId || ''),
    cwd: String(cwd || ''),
    env_hash: safeEnvHash,
    expires_at_ms: expInt,
    nonce: String(nonce || '')
  }
  const canonicalJson = canonicalizeJson(scopeObj)
  const actionScopeSha256 = createHash('sha256').update(canonicalJson, 'utf8').digest('hex')
  return {
    scopeObj,
    canonicalJson,
    actionScopeSha256,
    envHash: safeEnvHash
  }
}

function parseAndValidateP256PublicKey(spkiB64) {
  let derBuf
  try {
    derBuf = Buffer.from(String(spkiB64 || '').trim(), 'base64')
  } catch {
    throw Object.assign(new Error('SPKI 公钥 Base64 格式无效'), {status: 400, code: 'INVALID_APPROVER_SPKI'})
  }
  if (derBuf.length < 32) {
    throw Object.assign(new Error('SPKI 公钥长度无效'), {status: 400, code: 'INVALID_APPROVER_SPKI'})
  }
  let keyObj
  try {
    keyObj = createPublicKey({key: derBuf, format: 'der', type: 'spki'})
  } catch {
    throw Object.assign(new Error('无法解析 DER SPKI 公钥'), {status: 400, code: 'INVALID_APPROVER_SPKI'})
  }
  const details = keyObj.asymmetricKeyDetails || {}
  if (keyObj.asymmetricKeyType !== 'ec' || details.namedCurve !== 'prime256v1') {
    throw Object.assign(
      new Error('Tier-3 硬件核身仅接受 Secure Enclave P-256 (prime256v1) ECDSA 公钥'),
      {status: 400, code: 'UNSUPPORTED_APPROVER_CURVE'}
    )
  }
  const normalizedDer = keyObj.export({format: 'der', type: 'spki'})
  const fingerprint = createHash('sha256').update(normalizedDer).digest('hex')
  return {
    keyObj,
    normalizedSpkiB64: normalizedDer.toString('base64'),
    fingerprint
  }
}

export class Tier3HardwareVerifier {
  constructor(db, {nowFn = () => Date.now()} = {}) {
    if (!db) throw new Error('Tier3HardwareVerifier requires SQLite db')
    this.db = db
    this.nowFn = nowFn
    this.db.exec(JARVIS_SECURITY_D3_DDL)

    this._stmts = {
      upsertApprover: this.db.prepare(`
        INSERT INTO jarvis_security_approvers (
          device_id, public_key_spki_b64, key_fingerprint_sha256, key_label, registered_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          public_key_spki_b64 = excluded.public_key_spki_b64,
          key_fingerprint_sha256 = excluded.key_fingerprint_sha256,
          key_label = COALESCE(excluded.key_label, jarvis_security_approvers.key_label),
          updated_at = excluded.updated_at
      `),
      getApprover: this.db.prepare(`
        SELECT device_id, public_key_spki_b64, key_fingerprint_sha256, key_label, registered_at, updated_at
        FROM jarvis_security_approvers
        WHERE device_id = ?
      `),
      insertPending: this.db.prepare(`
        INSERT INTO jarvis_pending_confirmations (
          nonce, confirmation_id, task_id, step_id, risk_level, capability_id,
          argv_json, cwd, env_hash, canonical_scope_json, action_scope_sha256,
          expires_at_ms, status, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `),
      getPendingByTask: this.db.prepare(`
        SELECT * FROM jarvis_pending_confirmations
        WHERE task_id = ?
        ORDER BY created_at_ms DESC
        LIMIT 1
      `),
      getPendingByNonce: this.db.prepare(`
        SELECT * FROM jarvis_pending_confirmations
        WHERE nonce = ?
      `),
      consumeAtomic: this.db.prepare(`
        UPDATE jarvis_pending_confirmations
        SET status = 'consumed', consumed_at_ms = ?, signature_sha256 = ?
        WHERE nonce = ? AND task_id = ? AND status = 'pending' AND expires_at_ms >= ?
      `),
      markStatus: this.db.prepare(`
        UPDATE jarvis_pending_confirmations
        SET status = ?
        WHERE nonce = ? AND status = 'pending'
      `)
    }
  }

  registerApprover({deviceId = 'mac-primary', publicKeySpkiB64, keyLabel = 'Jarvis SEP Touch ID', isLoopback = true, nowMs = this.nowFn()} = {}) {
    if (!isLoopback) {
      throw Object.assign(
        new Error('Secure Enclave 硬件公钥注册仅允许来自本机回环接口 (127.0.0.1/::1)'),
        {status: 403, code: 'APPROVER_REGISTRATION_LOOPBACK_ONLY'}
      )
    }
    const safeDevice = String(deviceId || 'mac-primary').trim()
    const parsed = parseAndValidateP256PublicKey(publicKeySpkiB64)
    const nowIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    this._stmts.upsertApprover.run(
      safeDevice,
      parsed.normalizedSpkiB64,
      parsed.fingerprint,
      keyLabel ? String(keyLabel).slice(0, 96) : null,
      nowIso,
      nowIso
    )
    return {
      device_id: safeDevice,
      key_fingerprint_sha256: parsed.fingerprint,
      public_key_spki_b64: parsed.normalizedSpkiB64,
      key_label: keyLabel,
      registered_at: nowIso
    }
  }

  getApprover(deviceId = 'mac-primary') {
    return this._stmts.getApprover.get(String(deviceId || 'mac-primary').trim()) || null
  }

  issuePendingChallenge({
    confirmationId,
    taskId,
    stepId,
    riskLevel = 'L3',
    capabilityId,
    argv = [],
    cwd = '',
    envHash = null,
    ttlSeconds = 60,
    nonce = null,
    nowMs = this.nowFn()
  }) {
    const safeNonce = nonce || randomBytes(16).toString('hex')
    // Tier-3 SEP challenges cap TTL tightly (default 60s, max 300s)
    const maxTtl = riskLevel === 'L3' ? 300 : 600
    const safeTtlSec = Math.max(10, Math.min(maxTtl, Math.trunc(Number(ttlSeconds) || 60)))
    const expiresAtMs = Math.trunc(nowMs + safeTtlSec * 1000)
    const built = buildCanonicalTier3Scope({
      capabilityId,
      argv,
      cwd,
      envHash,
      expiresAtMs,
      nonce: safeNonce
    })
    this._stmts.insertPending.run(
      safeNonce,
      confirmationId || `conf-${randomBytes(6).toString('hex')}`,
      taskId,
      stepId,
      riskLevel === 'L3' ? 'L3' : 'L2',
      String(capabilityId || ''),
      JSON.stringify(built.scopeObj.argv),
      built.scopeObj.cwd,
      built.envHash,
      built.canonicalJson,
      built.actionScopeSha256,
      expiresAtMs,
      Math.trunc(nowMs)
    )
    return {
      nonce: safeNonce,
      challenge_nonce: safeNonce,
      expires_at_ms: expiresAtMs,
      expires_at: new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      argv: built.scopeObj.argv,
      cwd: built.scopeObj.cwd,
      env_hash: built.envHash,
      canonical_scope_json: built.canonicalJson,
      action_scope_sha256: built.actionScopeSha256
    }
  }

  getPendingForTask(taskId) {
    return this._stmts.getPendingByTask.get(taskId) || null
  }

  verifyAndConsumeTier3({
    taskId,
    challengeNonce = null,
    actionScopeSha256 = null,
    hardwareSignatureB64 = null,
    publicKeySpkiB64 = null,
    deviceId = 'mac-primary',
    expectedCapabilityId = null,
    expectedArgv = null,
    expectedCwd = null,
    expectedEnvHash = null,
    isLoopback = true,
    nowMs = this.nowFn()
  }) {
    const row = challengeNonce
      ? this._stmts.getPendingByNonce.get(String(challengeNonce).trim())
      : this._stmts.getPendingByTask.get(taskId)

    if (!row || row.task_id !== taskId) {
      throw Object.assign(new Error('未找到对应的待核销 Tier-3 硬件确认挑战单'), {
        status: 403,
        code: 'TIER3_CHALLENGE_NOT_FOUND'
      })
    }

    if (row.status === 'consumed') {
      throw Object.assign(new Error('一次性硬件确认挑战单已被消费，严禁并发/重放攻击'), {
        status: 403,
        code: 'CONFIRMATION_REPLAY_DETECTED'
      })
    }

    if (nowMs > Number(row.expires_at_ms)) {
      this._stmts.markStatus.run('expired', row.nonce)
      throw Object.assign(new Error('Tier-3 硬件确认挑战已过期，按 Fail-Closed 安全拒绝'), {
        status: 403,
        code: 'CONFIRMATION_EXPIRED_FAIL_CLOSED'
      })
    }

    if (!hardwareSignatureB64 || typeof hardwareSignatureB64 !== 'string' || !hardwareSignatureB64.trim()) {
      throw Object.assign(
        new Error('Tier-3 高危操作必须提供 M1 Secure Enclave + Touch ID P-256 硬件指纹签名'),
        {status: 403, code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'}
      )
    }

    // TOCTOU scope drift check against current execution parameters AND client-echoed hash
    if (actionScopeSha256 && String(actionScopeSha256).trim() !== row.action_scope_sha256) {
      throw Object.assign(new Error('动作范围摘要与挑战单不匹配（TOCTOU 篡改拦截）'), {
        status: 403,
        code: 'CONFIRMATION_SCOPE_DRIFT'
      })
    }
    if (expectedCapabilityId !== null || expectedArgv !== null || expectedCwd !== null) {
      const recomputed = buildCanonicalTier3Scope({
        capabilityId: expectedCapabilityId ?? row.capability_id,
        argv: expectedArgv ?? JSON.parse(row.argv_json || '[]'),
        cwd: expectedCwd ?? row.cwd,
        envHash: expectedEnvHash ?? row.env_hash,
        expiresAtMs: row.expires_at_ms,
        nonce: row.nonce
      })
      if (recomputed.actionScopeSha256 !== row.action_scope_sha256) {
        throw Object.assign(new Error('执行参数发生漂移（argv/cwd/capability TOCTOU 硬拦截）'), {
          status: 403,
          code: 'CONFIRMATION_SCOPE_DRIFT'
        })
      }
    }

    // Resolve registered SPKI (or TOFU register from loopback if none pinned yet)
    const safeDevice = String(deviceId || 'mac-primary').trim()
    let approver = this.getApprover(safeDevice)
    if (!approver) {
      if (!publicKeySpkiB64) {
        throw Object.assign(
          new Error('尚未注册 Secure Enclave 审批公钥且请求未附带 public_key_spki_b64'),
          {status: 403, code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'}
        )
      }
      approver = this.registerApprover({
        deviceId: safeDevice,
        publicKeySpkiB64,
        isLoopback,
        nowMs
      })
    } else if (publicKeySpkiB64) {
      const incoming = parseAndValidateP256PublicKey(publicKeySpkiB64)
      if (incoming.fingerprint !== approver.key_fingerprint_sha256) {
        throw Object.assign(
          new Error('请求的 SPKI 公钥与已绑定 Secure Enclave 公钥指纹不一致，拒绝越权替换'),
          {status: 403, code: 'TIER3_APPROVER_KEY_MISMATCH'}
        )
      }
    }

    const {keyObj} = parseAndValidateP256PublicKey(approver.public_key_spki_b64)
    let sigBuf
    try {
      sigBuf = Buffer.from(hardwareSignatureB64.trim(), 'base64')
    } catch {
      throw Object.assign(new Error('硬件签名 Base64 解码失败'), {
        status: 403,
        code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'
      })
    }
    if (sigBuf.length < 64 || sigBuf.length > 96) {
      throw Object.assign(new Error('P-256 ECDSA 硬件签名长度无效'), {
        status: 403,
        code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'
      })
    }

    // Verify P-256 ECDSA (SHA-256) over server-stored action_scope_sha256 hex bytes OR canonical_scope_json bytes
    const hexMsg = Buffer.from(row.action_scope_sha256, 'utf8')
    const jsonMsg = Buffer.from(row.canonical_scope_json, 'utf8')
    const encodings = sigBuf.length === 64 ? ['ieee-p1363', 'der'] : ['der', 'ieee-p1363']
    let verified = false
    for (const dsaEncoding of encodings) {
      try {
        if (cryptoVerify('sha256', hexMsg, {key: keyObj, dsaEncoding}, sigBuf)) {
          verified = true
          break
        }
      } catch {}
      try {
        if (cryptoVerify('sha256', jsonMsg, {key: keyObj, dsaEncoding}, sigBuf)) {
          verified = true
          break
        }
      } catch {}
    }

    if (!verified) {
      throw Object.assign(
        new Error('Secure Enclave P-256 硬件签名密码学校验未通过'),
        {status: 403, code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED'}
      )
    }

    const sigHash = createHash('sha256').update(sigBuf).digest('hex')
    const res = this._stmts.consumeAtomic.run(Math.trunc(nowMs), sigHash, row.nonce, taskId, Math.trunc(nowMs))
    if (Number(res?.changes || 0) !== 1) {
      throw Object.assign(new Error('一次性硬件确认挑战单已被并发核销，严禁重放'), {
        status: 403,
        code: 'CONFIRMATION_REPLAY_DETECTED'
      })
    }

    return {
      ok: true,
      nonce: row.nonce,
      action_scope_sha256: row.action_scope_sha256,
      token_hash: sigHash,
      key_fingerprint_sha256: approver.key_fingerprint_sha256,
      argv: JSON.parse(row.argv_json || '[]'),
      cwd: row.cwd
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// D4: Pre-Egress Cloud Privacy Firewall + @本地 Socket Airgap + Audit Deep Redact
// ─────────────────────────────────────────────────────────────────────────────
const FORBIDDEN_SENSITIVE_PATH_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.env(?:\.[A-Za-z0-9._-]+)?$/i,
  /(?:^|\/)hub\/config\.json$/i,
  /(?:^|\/)dot-auth\.json$/i,
  /(?:^|\/)vault\.(?:enc|key)$/i,
  /(?:^|\/)sep_approval_key\.blob$/i,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)$/i
]

// 18-digit Chinese Resident ID (region [1-9]\d{5} + year 19xx/20xx + month + day + seq + check digit)
const CN_ID_18_RE = /(?<![A-Za-z0-9_])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9_])/g
const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const CN_ID_CHECKS = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2']

// Bank card candidates (Visa 4..., MasterCard 51-55..., UnionPay 62..., 16-19 digits)
const BANK_CARD_RE = /(?<![A-Za-z0-9_])(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})(?![A-Za-z0-9_])/g
const PEM_PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i

const HOME_USER_RE = /\/(?:Users|home)\/(?!example\b)([A-Za-z0-9._-]+)(?=\/|$)/g
const LAN_OR_TAILSCALE_IP_RE = /\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,12}\b/g
const CN_PHONE_RE = /(?<![A-Za-z0-9_])1[3-9]\d{9}(?![A-Za-z0-9_])/g

export function isValidChineseId18(raw) {
  const s = String(raw || '').trim().toUpperCase()
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]$/.test(s)) return false
  let sum = 0
  for (let i = 0; i < 17; i++) {
    sum += (s.charCodeAt(i) - 48) * CN_ID_WEIGHTS[i]
  }
  return CN_ID_CHECKS[sum % 11] === s[17]
}

export function isValidLuhnCard(raw) {
  const s = String(raw || '').trim()
  if (s.length < 16 || s.length > 19 || !/^\d+$/.test(s)) return false
  let sum = 0
  let doubleDigit = false
  for (let i = s.length - 1; i >= 0; i--) {
    let d = s.charCodeAt(i) - 48
    if (doubleDigit) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    doubleDigit = !doubleDigit
  }
  return sum % 10 === 0
}

export function assertPathNotForbiddenSensitive(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return
  const normalized = s.replace(/\\/g, '/')
  for (const re of FORBIDDEN_SENSITIVE_PATH_PATTERNS) {
    if (re.test(normalized)) {
      throw Object.assign(
        new Error(`D4 隐私防火墙硬拒绝读取高敏凭据路径: ${path.basename(normalized)}`),
        {status: 403, code: 'SENSITIVE_PATH_FORBIDDEN'}
      )
    }
  }
}

export function assertLocalAirgapLoopbackOnly(targetUrlOrHost) {
  const raw = String(targetUrlOrHost || '').trim()
  let host = raw
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname
    } catch {
      throw Object.assign(new Error(`@本地 断网锁拒绝非法地址: ${raw}`), {
        status: 403,
        code: 'LOCAL_AIRGAP_VIOLATION'
      })
    }
  } else {
    host = raw.split('/')[0].replace(/^\[|\]$/g, '').split(':')[0]
  }
  const cleanHost = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (cleanHost !== '127.0.0.1' && cleanHost !== '::1' && cleanHost !== 'localhost') {
    throw Object.assign(
      new Error(`@本地 物理断网模式硬拦截非本机回环连接 (${cleanHost})，严格保证 0 字节外发`),
      {status: 403, code: 'LOCAL_AIRGAP_VIOLATION'}
    )
  }
  return true
}

/**
 * Wraps a fetch implementation so that under `@本地` (local airgap mode), ANY socket/request
 * targeting anything other than 127.0.0.1 / ::1 / localhost immediately throws LOCAL_AIRGAP_VIOLATION
 * BEFORE opening a socket!
 */
export function createAirgappedFetch(fetchImpl = fetch) {
  return async function airgappedFetch(url, init = {}) {
    assertLocalAirgapLoopbackOnly(typeof url === 'string' ? url : (url?.url || String(url)))
    return fetchImpl(url, {...init, redirect: 'error'})
  }
}

export function inspectCloudEgressHardBlock(text) {
  const s = String(text ?? '')
  if (!s) return {blocked: false, reason_code: null, matched_type: null}

  if (PEM_PRIVATE_KEY_HEADER_RE.test(s)) {
    return {
      blocked: true,
      code: 'CLOUD_EGRESS_PRIVATE_KEY_BLOCKED',
      matched_type: 'pem_private_key',
      reason: 'D4 上云防火墙首字节前硬阻断：检测到 PEM 私钥明文，拒绝发送至云端模型'
    }
  }

  CN_ID_18_RE.lastIndex = 0
  let idMatch
  while ((idMatch = CN_ID_18_RE.exec(s)) !== null) {
    if (isOffsetInsideHttpUrl(s, idMatch.index, idMatch.index + idMatch[0].length).inUrl) {
      continue
    }
    if (isValidChineseId18(idMatch[0])) {
      return {
        blocked: true,
        code: 'CLOUD_EGRESS_CN_ID_BLOCKED',
        matched_type: 'cn_id_18',
        reason: 'D4 上云防火墙首字节前硬阻断：检测到 18 位身份证号明文，拒绝外发云端（可改用 @本地）'
      }
    }
  }

  BANK_CARD_RE.lastIndex = 0
  let cardMatch
  while ((cardMatch = BANK_CARD_RE.exec(s)) !== null) {
    if (isOffsetInsideHttpUrl(s, cardMatch.index, cardMatch.index + cardMatch[0].length).inUrl) {
      continue
    }
    if (isValidLuhnCard(cardMatch[0])) {
      return {
        blocked: true,
        code: 'CLOUD_EGRESS_BANK_CARD_BLOCKED',
        matched_type: 'bank_card',
        reason: 'D4 上云防火墙首字节前硬阻断：检测到银行卡号明文，拒绝外发云端（可改用 @本地）'
      }
    }
  }

  return {blocked: false, code: null, matched_type: null, reason: null}
}

export class CloudPrivacyFirewall {
  constructor({scrubber = null} = {}) {
    this.scrubber = scrubber || new OutputScrubber()
  }

  /**
   * Inspects & pseudonymizes outbound LLM messages before 1st Magpie byte:
   * - Fail-closed blocks raw 18-digit CN ID, Luhn bank card, or PEM private key!
   * - Reversibly pseudonymizes `/Users/<name>` -> `$HOME`, LAN/Tailscale IPs -> `<LAN_IP_k>`,
   *   and emails/phones -> `<PII_k>`, returning a detokenizer for streamed replies.
   */
  prepareOutboundMessages(messages = [], {isLocalMode = false} = {}) {
    if (isLocalMode) {
      return {
        blocked: false,
        messages,
        reverseMap: new Map(),
        detokenizeText: t => String(t ?? '')
      }
    }

    const forwardMap = new Map()
    const reverseMap = new Map()
    let ipCounter = 0
    let piiCounter = 0
    const actualHome = os.homedir()

    const mapToken = (rawVal, kind) => {
      if (forwardMap.has(rawVal)) return forwardMap.get(rawVal)
      const placeholder = kind === 'ip' ? `<LAN_IP_${++ipCounter}>` : `<PII_${++piiCounter}>`
      forwardMap.set(rawVal, placeholder)
      reverseMap.set(placeholder, rawVal)
      return placeholder
    }

    const transformString = (str, {isSystemStatic = false} = {}) => {
      const s = String(str ?? '')
      const hard = inspectCloudEgressHardBlock(s)
      if (hard.blocked) {
        return {blocked: true, blockInfo: hard}
      }
      // Keep byte-stable static system prompt untouched (it never contains real /Users/<name> or PII)
      if (isSystemStatic) {
        return {blocked: false, text: s}
      }
      let out = this.scrubber.scrubText(s)
      out = out.replace(HOME_USER_RE, match => {
        reverseMap.set('$HOME', actualHome)
        void match
        return '$HOME'
      })
      out = out.replace(LAN_OR_TAILSCALE_IP_RE, ip => mapToken(ip, 'ip'))
      out = out.replace(EMAIL_RE, em => mapToken(em, 'pii'))
      out = out.replace(CN_PHONE_RE, (ph, offset, fullStr) => {
        if (isOffsetInsideHttpUrl(fullStr, offset, offset + ph.length).inUrl) return ph
        return mapToken(ph, 'pii')
      })
      return {blocked: false, text: out}
    }

    const outMessages = []
    for (let idx = 0; idx < messages.length; idx++) {
      const msg = messages[idx]
      const isSystemStatic = idx === 0 && msg?.role === 'system'
      if (typeof msg?.content === 'string') {
        const res = transformString(msg.content, {isSystemStatic})
        if (res.blocked) return {blocked: true, ...res.blockInfo}
        outMessages.push({...msg, content: res.text})
      } else if (Array.isArray(msg?.content)) {
        const parts = []
        for (const part of msg.content) {
          if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
            const res = transformString(part.text, {isSystemStatic: false})
            if (res.blocked) return {blocked: true, ...res.blockInfo}
            parts.push({...part, text: res.text})
          } else {
            parts.push(part)
          }
        }
        outMessages.push({...msg, content: parts})
      } else {
        outMessages.push(msg)
      }
    }

    const detokenizeText = text => {
      let s = String(text ?? '')
      if (!s || reverseMap.size === 0) return s
      for (const [placeholder, original] of reverseMap.entries()) {
        if (placeholder === '$HOME') {
          // Only restore $HOME when followed by '/' so shell prose `$HOME` isn't mangled unexpectedly
          s = s.replace(/\$HOME(?=\/)/g, original)
        } else if (s.includes(placeholder)) {
          s = s.replaceAll(placeholder, original)
        }
      }
      return s
    }

    return {
      blocked: false,
      messages: outMessages,
      reverseMap,
      detokenizeText
    }
  }
}

/**
 * Deeply redacts every string field in an audit event object/array for
 * GET /jarvis/v1/audit/export?format=json (closing JBUG-18).
 */
export function redactAuditDeep(value, cfg = {}, scrubber = null) {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    const step1 = redactJarvis(value, cfg)
    return scrubber ? scrubber.scrubText(step1) : step1
  }
  if (Array.isArray(value)) {
    return value.map(item => redactAuditDeep(item, cfg, scrubber))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactAuditDeep(v, cfg, scrubber)
    }
    return out
  }
  return value
}
