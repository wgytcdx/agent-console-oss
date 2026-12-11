import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {Readable} from 'node:stream'

const DEFAULT_KEY_TTL_MS = 15 * 60 * 1000
const ROTATE_BEFORE_EXPIRY_MS = 3 * 60 * 1000
const DEFAULT_MAGPIE_BASE_URL = 'http://127.0.0.1:3425'
const MAX_GATEWAY_CACHE_ENTRIES = 32
const LOOPBACK_HTTP_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i

const gatewayConfigCache = new Map()

let sharedLoopbackAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 16,
  maxFreeSockets: 8,
  scheduling: 'lifo'
})

export function getSharedLoopbackHttpAgent() {
  return sharedLoopbackAgent
}

export function closeSharedLoopbackHttpAgent() {
  try {
    sharedLoopbackAgent.destroy()
  } catch {}
  sharedLoopbackAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 60_000,
    maxSockets: 16,
    maxFreeSockets: 8,
    scheduling: 'lifo'
  })
}

export function clearGatewayConfigCache() {
  gatewayConfigCache.clear()
}

/**
 * Fetch-compatible HTTP/1.1 Keep-Alive adapter using Node 22 built-in `node:http` Agent
 * (zero external npm deps). Keeps loopback Magpie (:3425) TCP connections hot across turns
 * while strictly honoring `redirect: 'error'` and `AbortSignal` cancellation.
 */
export function createLoopbackKeepAliveFetch(agentProvider = () => sharedLoopbackAgent) {
  return function loopbackKeepAliveFetch(url, init = {}) {
    const urlStr = String(url || '')
    if (!LOOPBACK_HTTP_RE.test(urlStr)) {
      return fetch(urlStr, init)
    }

    const method = String(init.method || 'GET').toUpperCase()
    const signal = init.signal || null
    const redirectMode = init.redirect || 'follow'
    const agent = typeof agentProvider === 'function' ? agentProvider() : agentProvider
    const rawHeaders = init.headers && typeof init.headers === 'object' ? init.headers : {}
    const headers = {
      Connection: 'keep-alive',
      'Keep-Alive': 'timeout=60',
      ...rawHeaders
    }
    const bodyBuf = init.body === undefined || init.body === null
      ? null
      : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8'))
    if (bodyBuf !== null && headers['Content-Length'] === undefined && headers['content-length'] === undefined) {
      headers['Content-Length'] = String(bodyBuf.byteLength)
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        return reject(signal.reason || Object.assign(new Error('This operation was aborted'), {name: 'AbortError'}))
      }

      let settled = false
      let responseStream = null
      let activeReq = null
      let retriedStaleSocket = false

      const cleanupAbort = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      }
      const onAbort = () => {
        const abortErr = signal?.reason || Object.assign(new Error('This operation was aborted'), {name: 'AbortError'})
        try { responseStream?.destroy(abortErr) } catch {}
        try { activeReq?.destroy(abortErr) } catch {}
        if (!settled) {
          settled = true
          cleanupAbort()
          reject(abortErr)
        }
      }

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, {once: true})
      }

      const sendRequest = useAgent => {
        const req = http.request(urlStr, {method, headers, agent: useAgent}, res => {
          const status = Number(res.statusCode || 0)
          if (redirectMode === 'error' && status >= 300 && status < 400 && res.headers?.location) {
            const err = new TypeError(`Failed to fetch ${urlStr}: redirect not allowed (${status})`)
            res.resume()
            res.destroy()
            if (!settled) {
              settled = true
              cleanupAbort()
              reject(err)
            }
            return
          }

          responseStream = res
          const doneCleanup = () => {
            cleanupAbort()
          }
          res.once('end', doneCleanup)
          res.once('close', doneCleanup)
          res.once('error', doneCleanup)

          const rawResHeaders = res.headers || {}
          const headersApi = {
            get(name) {
              const val = rawResHeaders[String(name || '').toLowerCase()]
              if (Array.isArray(val)) return val.join(', ')
              return val === undefined ? null : String(val)
            }
          }

          let webBody = null
          const ensureWebBody = () => {
            if (!webBody) {
              webBody = Readable.toWeb(res)
            }
            return webBody
          }

          const readAllText = () => new Promise((resText, rejText) => {
            if (webBody) {
              const reader = webBody.getReader()
              const decoder = new TextDecoder('utf-8')
              let acc = ''
              const pump = () => reader.read().then(({done, value}) => {
                if (done) {
                  acc += decoder.decode()
                  resText(acc)
                  return
                }
                acc += decoder.decode(value, {stream: true})
                pump()
              }, rejText)
              pump()
              return
            }
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.once('end', () => resText(Buffer.concat(chunks).toString('utf8')))
            res.once('error', rejText)
          })

          settled = true
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage || '',
            headers: headersApi,
            get body() {
              return ensureWebBody()
            },
            text: readAllText,
            async json() {
              const txt = await readAllText()
              return JSON.parse(txt)
            }
          })
        })

        activeReq = req
        req.once('error', err => {
          // Transparently retry ONCE if a pooled keep-alive socket was closed by Magpie right before reuse
          if (!settled && !retriedStaleSocket && !signal?.aborted && req.reusedSocket && (err?.code === 'ECONNRESET' || err?.code === 'EPIPE')) {
            retriedStaleSocket = true
            sendRequest(agent)
            return
          }
          if (!settled) {
            settled = true
            cleanupAbort()
            reject(err)
          }
        })

        if (bodyBuf !== null) {
          req.end(bodyBuf)
        } else {
          req.end()
        }
      }

      sendRequest(agent)
    })
  }
}

export const loopbackKeepAliveFetch = createLoopbackKeepAliveFetch()

export function resolveFastLaneFetch(fetchImpl, urlStr) {
  if (fetchImpl === fetch && LOOPBACK_HTTP_RE.test(String(urlStr || ''))) {
    return loopbackKeepAliveFetch
  }
  return fetchImpl
}

/**
 * In-memory TTL cache for scoped Magpie gateway keys (`concurrency=4`, `mcp=none`).
 * Eliminates spawning 4 `magpie gateway-key` child processes on every conversational turn.
 */
export class ScopedKeyPool {
  constructor({gateway = null, ttlMs = DEFAULT_KEY_TTL_MS, nowFn = () => Date.now()} = {}) {
    this.gateway = gateway
    this.ttlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_KEY_TTL_MS)
    this.nowFn = nowFn
    this.entries = new Map()
    this.inflight = new Map()
  }

  _cacheKey(routeSpec) {
    return `${routeSpec.provider || ''}|${routeSpec.model || ''}|${routeSpec.account || ''}|${routeSpec.kind || ''}`
  }

  async acquire(routeSpec) {
    if (!this.gateway || typeof this.gateway.issue !== 'function') {
      return null
    }
    const key = this._cacheKey(routeSpec)
    const now = this.nowFn()
    if (this.entries.size > 64) {
      for (const [k, v] of [...this.entries.entries()]) {
        if (v.expiresAtMs <= now) {
          this.entries.delete(k)
          if (v.id && typeof this.gateway.revoke === 'function') {
            this.gateway.revoke(v.id).catch(() => {})
          }
        }
      }
      if (this.entries.size >= 128) {
        const oldestKey = this.entries.keys().next().value
        if (oldestKey !== undefined) this.invalidateKey(oldestKey)
      }
    }
    const cached = this.entries.get(key)
    if (cached && cached.expiresAtMs - now > ROTATE_BEFORE_EXPIRY_MS) {
      return {id: cached.id, key: cached.key, cached: true}
    }

    if (this.inflight.has(key)) {
      return this.inflight.get(key)
    }

    const promise = (async () => {
      if (cached?.id && typeof this.gateway.revoke === 'function') {
        this.entries.delete(key)
        this.gateway.revoke(cached.id).catch(() => {})
      }
      const runId = `jarvis-fl-${randomUUID().slice(0, 10)}`
      const spec = {
        ...routeSpec,
        token_limit: Number.isSafeInteger(routeSpec.token_limit) && routeSpec.token_limit > 0
          ? Math.max(routeSpec.token_limit, 120_000)
          : 120_000
      }
      const issued = await this.gateway.issue(runId, spec, {timeoutMs: this.ttlMs})
      if (issued?.id && typeof this.gateway.command === 'function') {
        await this.gateway.command('concurrency', issued.id, '4').catch(() => {})
      }
      const parsedExp = Date.parse(issued?.expiresAt || '')
      const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : (this.nowFn() + this.ttlMs)
      const entry = {id: issued.id, key: issued.key, expiresAtMs}
      this.entries.set(key, entry)
      return {id: entry.id, key: entry.key, cached: false}
    })().finally(() => {
      this.inflight.delete(key)
    })

    this.inflight.set(key, promise)
    return promise
  }

  invalidateKey(key) {
    const cached = this.entries.get(key)
    if (!cached) return
    this.entries.delete(key)
    if (cached.id && this.gateway && typeof this.gateway.revoke === 'function') {
      this.gateway.revoke(cached.id).catch(() => {})
    }
  }

  invalidate(routeSpec) {
    this.invalidateKey(this._cacheKey(routeSpec))
  }

  async close() {
    const all = [...this.entries.values()]
    this.entries.clear()
    this.inflight.clear()
    if (!this.gateway || typeof this.gateway.revoke !== 'function') return
    await Promise.allSettled(
      all.filter(e => e?.id).map(e => this.gateway.revoke(e.id).catch(() => {}))
    )
  }
}

function readGatewayConfigCached(hubDispatcher = null) {
  const dir = hubDispatcher?.source?.directory
  if (!dir) {
    return {open: false, baseUrl: DEFAULT_MAGPIE_BASE_URL}
  }
  const filePath = path.join(dir, 'gateway.json')
  let st
  try {
    st = fs.statSync(filePath)
  } catch {
    gatewayConfigCache.delete(filePath)
    return {open: false, baseUrl: DEFAULT_MAGPIE_BASE_URL}
  }

  const cached = gatewayConfigCache.get(filePath)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.value
  }

  let value = {open: false, baseUrl: DEFAULT_MAGPIE_BASE_URL}
  try {
    const gw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (gw && typeof gw === 'object') {
      const hasKeys = Array.isArray(gw.keys) ? gw.keys.length > 0 : Boolean(gw.keys)
      const open = !gw.key && !hasKeys && !gw.token
      let baseUrl = DEFAULT_MAGPIE_BASE_URL
      const addrMatch = typeof gw.addr === 'string'
        ? gw.addr.trim().match(/^(?:127\.0\.0\.1|localhost|\[::\]|0\.0\.0\.0):(\d+)$/i)
        : null
      if (addrMatch) {
        baseUrl = `http://127.0.0.1:${addrMatch[1]}`
      }
      value = {open, baseUrl}
    }
  } catch {
    value = {open: false, baseUrl: DEFAULT_MAGPIE_BASE_URL}
  }

  if (gatewayConfigCache.size >= MAX_GATEWAY_CACHE_ENTRIES) {
    const oldestKey = gatewayConfigCache.keys().next().value
    if (oldestKey !== undefined) gatewayConfigCache.delete(oldestKey)
  }
  gatewayConfigCache.set(filePath, {mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, value})
  return value
}

export function getGatewayLoopbackInfo(hubDispatcher = null, explicitUrl = null) {
  const cfg = readGatewayConfigCached(hubDispatcher)
  if (explicitUrl && typeof explicitUrl === 'string' && explicitUrl.trim()) {
    const cleanUrl = explicitUrl.trim().replace(/\/+$/, '')
    const openByDefault = !hubDispatcher && LOOPBACK_HTTP_RE.test(cleanUrl)
    return {open: cfg.open || openByDefault, baseUrl: cleanUrl}
  }
  return cfg
}

export function isLoopbackGatewayOpen(hubDispatcher = null) {
  return readGatewayConfigCached(hubDispatcher).open
}

export function resolveGatewayBaseUrl(hubDispatcher = null, explicitUrl = null) {
  return getGatewayLoopbackInfo(hubDispatcher, explicitUrl).baseUrl
}

export const DEFAULT_REACT_BRAIN_MODEL = 'auto/deepseek-v4.1-flash'

export const PLUGGABLE_BRAIN_MODELS = Object.freeze([
  {id: 'auto/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash (14池HA主脑)', provider: 'auto', model: 'deepseek-v4.1-flash'},
  {id: 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash', label: 'DeepSeek V4.1 Flash (SiliconFlow 264ms直连)', provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4.1-Flash'},
  {id: 'workbuddy/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash (WorkBuddy直连)', provider: 'workbuddy', model: 'deepseek-v4.1-flash'},
  {id: 'auto/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite (极速多模态)', provider: 'auto', model: 'gemini-3.5-flash-lite'},
  {id: 'auto/glm-5.3-flash', label: 'GLM 5.3 Flash (高速备选)', provider: 'auto', model: 'glm-5.3-flash'},
  {id: 'auto/deepseek-v4-pro', label: 'DeepSeek V4 Pro (深度推理)', provider: 'auto', model: 'deepseek-v4-pro'},
  {id: 'antigravity/claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (代码架构)', provider: 'antigravity', model: 'claude-sonnet-5-5'},
  {id: 'auto/gpt-6.2-sol', label: 'GPT 6.2 Sol (Codex重兵)', provider: 'auto', model: 'gpt-6.2-sol'}
])

export function parseProviderModelId(fullId) {
  const s = String(fullId || '').trim()
  if (!s) return null
  const slash = s.indexOf('/')
  if (slash <= 0) {
    return {provider: 'auto', model: s}
  }
  return {
    provider: s.slice(0, slash),
    model: s.slice(slash + 1)
  }
}

const SLOW_FAST_LANE_MODEL_RE = /(?:^raccoon\/|sn-glm-5-3-flash|(?:^|[-/])(?:thinking|xhigh|max|ultra)$)/i

function isSlowFastLaneCandidate(cand) {
  const full = `${cand?.provider || ''}/${cand?.model || ''}`
  return SLOW_FAST_LANE_MODEL_RE.test(full)
}

function stripReasoningEffort(cand) {
  if (!cand || typeof cand !== 'object') return cand
  const copy = {...cand}
  delete copy.reasoning_effort
  return copy
}

/**
 * Selects high-throughput low-TTFT Fast-Lane model candidates on local Magpie (:3425).
 * Enforces H-42 / JBUG-21: ZERO `reasoning_effort: 'low'` (preserves >=90% KV Prompt Cache),
 * prioritizes healthy `siliconflow` (264ms) & `workbuddy` & `auto/deepseek-v4.1-flash` (14-pool HA)
 * ahead of `raccoon`, and honors per-task `preferredModel`.
 */
export function selectFastLaneCandidates({
  hubDispatcher = null,
  targetAgent = 'dsh',
  subIntent = null,
  hasImages = false,
  manualOverride = false,
  preferredModel = null,
  openLoopback: explicitOpenLoopback = null,
  includeRecommended = true
}) {
  const role = targetAgent === 'codex-readonly' ? 'codex' : (targetAgent || 'dsh')
  const openLoopback = explicitOpenLoopback !== null ? Boolean(explicitOpenLoopback) : isLoopbackGatewayOpen(hubDispatcher)
  const out = []
  const seen = new Set()

  const push = rawCand => {
    const cand = stripReasoningEffort(rawCand)
    const k = `${cand.kind || ''}|${cand.provider || ''}|${cand.model || ''}|${cand.account || ''}`
    if (seen.has(k)) return
    seen.add(k)
    out.push(cand)
  }

  // Honor explicit user/task model override first (unless it's legacy placeholder 'local/dsh')
  if (preferredModel && preferredModel !== 'local/dsh') {
    const parsedPref = parseProviderModelId(preferredModel)
    if (parsedPref) {
      push({
        kind: openLoopback ? 'magpie-loopback' : 'magpie-http',
        provider: parsedPref.provider,
        model: parsedPref.model,
        token_limit: 65536
      })
    }
  }

  const isVisualOrComplex = subIntent === 'visual_artifact' || hasImages

  // 1. Direct loopback Magpie fast models ordered by live TTFT & Prompt Cache stability (ZERO reasoning_effort!)
  const addFastPresets = r => {
    if (r === 'dsh') {
      if (hasImages) {
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'auto', model: 'gemini-3.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'auto', model: 'gemini-2.5-flash-lite', token_limit: 65536})
      }
      push({kind: 'magpie-loopback', provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4.1-Flash', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'workbuddy', model: 'deepseek-v4.1-flash', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'auto', model: 'deepseek-v4.1-flash', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3.5-flash-lite', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'auto', model: 'glm-5.3-flash', token_limit: 65536})
    } else if (r === 'gemini') {
      if (isVisualOrComplex) {
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-4-neon', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'auto', model: 'gemini-2.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3-flash', token_limit: 65536})
      } else {
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'auto', model: 'gemini-2.5-flash-lite', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-4-neon', token_limit: 65536})
        push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-3-flash', token_limit: 65536})
      }
      push({kind: 'magpie-loopback', provider: 'antigravity', model: 'gemini-4-carbon', token_limit: 65536})
    } else if (r === 'claude') {
      push({kind: 'magpie-loopback', provider: 'antigravity', model: 'claude-sonnet-5-5', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'antigravity', model: 'claude-opus-5-5', token_limit: 65536})
    } else if (r === 'codex') {
      push({kind: 'magpie-loopback', provider: 'auto', model: 'gpt-6.2-sol', token_limit: 65536})
      push({kind: 'magpie-loopback', provider: 'codex', model: 'gpt-6.2-sol', token_limit: 65536})
    }
  }

  const collectRecommended = r => {
    const preferredDirect = []
    const fast = []
    const slow = []
    try {
      const res = hubDispatcher?.recommend?.(r)
      for (const cand of (res?.candidates || [])) {
        if (cand.kind === 'agy') continue
        const normalized = stripReasoningEffort(cand)
        if (isSlowFastLaneCandidate(normalized)) {
          slow.push(normalized)
        } else if (/^(?:siliconflow|workbuddy)\//i.test(`${normalized.provider || ''}/${normalized.model || ''}`)) {
          preferredDirect.push(normalized)
        } else {
          fast.push(normalized)
        }
      }
    } catch {}
    return {fast: [...preferredDirect, ...fast], slow}
  }

  const addRecommendedTiered = r => {
    if (!includeRecommended) return
    const {fast, slow} = collectRecommended(r)
    for (const c of fast) push(c)
    for (const c of slow) push(c)
  }

  const addRoleCandidates = r => {
    if (openLoopback) {
      // Open loopback Magpie (:3425): use direct loopback flash models FIRST (0 CLI key-mint latency)
      addFastPresets(r)
      addRecommendedTiered(r)
    } else {
      // Key-gated gateway: prefer fast recommended routes first, then fast presets, then slow fallbacks (e.g. raccoon)
      const {fast, slow} = includeRecommended ? collectRecommended(r) : {fast: [], slow: []}
      for (const c of fast) push(c)
      addFastPresets(r)
      for (const c of slow) push(c)
    }
  }

  addRoleCandidates(role)

  if (!manualOverride) {
    if (role !== 'dsh') {
      addRoleCandidates('dsh')
    }
    if (role !== 'gemini') {
      addFastPresets('gemini')
    }
  }
  return out
}

function decodeImageDataUri(raw) {
  const m = String(raw || '').match(/data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)/i)
  if (!m) return null
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase()
  const ext = mime === 'image/jpeg' ? 'jpg' : (mime === 'image/webp' ? 'webp' : 'png')
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
  if (!buf.length) return null
  return {mime, ext, buf}
}

/**
 * Generates a bitmap image directly through local Magpie (:3425) models
 * (`codex-aeon/gpt-image-2`, `antigravity/gemini-3.1-flash-image`), saving an isolated
 * regular file (`nlink === 1`) into `workspaces/<taskId>/outputs/`.
 */
export async function runMagpieImageGeneration({
  prompt,
  task,
  jarvisLedger = null,
  gatewayUrl = 'http://127.0.0.1:3425',
  apiKey = null,
  signal = null,
  fetchImpl = fetch,
  onStatus = null
}) {
  const base = String(gatewayUrl || 'http://127.0.0.1:3425').replace(/\/+$/, '')
  const effectiveFetch = resolveFastLaneFetch(fetchImpl, base)
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'jarvis/image-fast-lane',
    Connection: 'keep-alive',
    ...(apiKey ? {Authorization: `Bearer ${apiKey}`} : {})
  }
  const models = ['codex-aeon/gpt-image-2', 'antigravity/gemini-3.1-flash-image']
  const errors = []

  for (const model of models) {
    if (signal?.aborted) {
      throw Object.assign(new Error('已停止生成图片'), {code: 'USER_CANCELLED'})
    }
    onStatus?.(`正在通过 ${model} 生成图片…`)

    // Try OpenAI-compatible /v1/chat/completions (verified live in Magpie usage.jsonl for gpt-image-2)
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000)
    try {
      const res = await effectiveFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: reqSignal,
        headers,
        body: JSON.stringify({
          model,
          messages: [{role: 'user', content: prompt}],
          stream: false
        })
      })
      if (res.ok) {
        const json = await res.json().catch(() => null)
        const content = json?.choices?.[0]?.message?.content
        const text = typeof content === 'string'
          ? content
          : (Array.isArray(content) ? content.map(p => p?.image_url?.url || p?.text || '').join('\n') : '')
        const inlineImg = decodeImageDataUri(text)
        if (inlineImg) {
          const filename = `generated-${Date.now()}.${inlineImg.ext}`
          const artifact = jarvisLedger
            ? jarvisLedger.writeOutputArtifact(task.task_id, {
                filename,
                kind: 'image',
                mimeType: inlineImg.mime,
                content: inlineImg.buf
              })
            : null
          const imgSrc = artifact && task?.task_id
            ? `/jarvis/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${artifact.storage_ref}`
            : `data:${inlineImg.mime};base64,${inlineImg.buf.toString('base64')}`
          const summary = [
            `已通过 \`${model}\` 生成图片：`,
            '',
            `![生成图片](${imgSrc})`,
            '',
            artifact ? `产物文件：\`${artifact.storage_ref}\`` : ''
          ].filter(Boolean).join('\n')
          return {
            summary_markdown: summary,
            output_markdown: artifact ? `已通过 \`${model}\` 生成图片，保存在 \`${artifact.storage_ref}\`。` : summary,
            artifacts: artifact ? [artifact] : [],
            pool_name: `magpie-image/${model}`
          }
        }
        // Check OpenAI images array or direct URL in message
        const urlMatch = text.match(/https?:\/\/[^\s)"'<>]+\.(?:png|jpe?g|webp)(?:\?[^\s)"'<>]*)?/i)
        if (urlMatch) {
          return {
            summary_markdown: `已通过 \`${model}\` 生成图片：\n\n![生成图片](${urlMatch[0]})`,
            output_markdown: `已通过 \`${model}\` 生成图片：${urlMatch[0]}`,
            artifacts: [],
            pool_name: `magpie-image/${model}`
          }
        }
        if (text.trim()) {
          return {
            summary_markdown: text.trim(),
            output_markdown: text.trim(),
            artifacts: [],
            pool_name: `magpie-image/${model}`
          }
        }
      } else {
        await res.text().catch(() => '')
        errors.push(`${model} chat HTTP ${res.status}`)
      }
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error('已停止生成图片'), {code: 'USER_CANCELLED'})
      errors.push(`${model}: ${err?.message || '请求失败'}`)
    }

    // Fallback: /v1/images/generations
    const fallbackSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000)
    try {
      const res = await effectiveFetch(`${base}/v1/images/generations`, {
        method: 'POST',
        redirect: 'error',
        signal: fallbackSignal,
        headers,
        body: JSON.stringify({model, prompt, n: 1, response_format: 'b64_json'})
      })
      if (res.ok) {
        const json = await res.json().catch(() => null)
        const item = json?.data?.[0]
        if (item?.b64_json) {
          const buf = Buffer.from(String(item.b64_json), 'base64')
          if (buf.length > 0) {
            const filename = `generated-${Date.now()}.png`
            const artifact = jarvisLedger
              ? jarvisLedger.writeOutputArtifact(task.task_id, {
                  filename,
                  kind: 'image',
                  mimeType: 'image/png',
                  content: buf
                })
              : null
            const imgSrc = artifact && task?.task_id
              ? `/jarvis/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${artifact.storage_ref}`
              : `data:image/png;base64,${buf.toString('base64')}`
            return {
              summary_markdown: `已通过 \`${model}\` 生成图片：\n\n![生成图片](${imgSrc})${artifact ? `\n\n产物文件：\`${artifact.storage_ref}\`` : ''}`,
              output_markdown: artifact ? `已通过 \`${model}\` 生成图片，保存在 \`${artifact.storage_ref}\`。` : '图片生成完成。',
              artifacts: artifact ? [artifact] : [],
              pool_name: `magpie-image/${model}`
            }
          }
        } else if (item?.url) {
          return {
            summary_markdown: `已通过 \`${model}\` 生成图片：\n\n![生成图片](${item.url})`,
            output_markdown: `已通过 \`${model}\` 生成图片：${item.url}`,
            artifacts: [],
            pool_name: `magpie-image/${model}`
          }
        }
      } else {
        await res.text().catch(() => '')
      }
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error('已停止生成图片'), {code: 'USER_CANCELLED'})
    }
  }

  throw Object.assign(
    new Error(`生图通道暂不可用（${errors[0] || '未找到可用生图模型'}），你可以改问 SVG 矢量图或检查 Magpie 生图渠道。`),
    {code: 'IMAGE_CHANNEL_UNAVAILABLE'}
  )
}
