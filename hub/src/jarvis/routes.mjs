import {randomBytes} from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import {JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION, jarvisErrorResponse} from './contract.mjs'
import {publicJarvisAndroidUpdate, resolveJarvisAndroidRelease} from './android-update.mjs'
import {loadQuotaPolicy} from '../quota-policy.mjs'
import {JarvisBrowserController} from './browser-controller.mjs'
import {CdpBrowserDriver} from './cdp-browser-driver.mjs'
import {JarvisButlerDaemon} from './butler-daemon.mjs'
import {JarvisCoreTools} from './core-tools.mjs'
import {CustodyGraph} from './custody-graph.mjs'
import {JarvisWave1Executors} from './executors.mjs'
import {HarnessDispatcher} from './harness-dispatcher.mjs'
import {createDefaultHarvester} from './harvester/index.mjs'
import {PersonalPolicyStore} from './personal-policy.mjs'
import {
  DEFAULT_REACT_BRAIN_MODEL,
  PLUGGABLE_BRAIN_MODELS,
  ScopedKeyPool,
  closeSharedLoopbackHttpAgent,
  resolveFastLaneFetch,
  resolveGatewayBaseUrl
} from './fast-lane-pool.mjs'
import {JarvisHubHistorySync} from './hub-history-sync.mjs'
import {JarvisLedger} from './ledger.mjs'
import {JarvisLocalTTSService} from './local-tts.mjs'
import {JarvisMemoryStore, normalizeJarvisMemoryPolicy} from './memory.mjs'
import {JarvisMemoryCandidateStore, normalizeJarvisMemoryCandidatesPolicy} from './memory-candidates.mjs'
import {buildDecisionInbox} from './decision-inbox.mjs'
import {JarvisTelemetryStore, normalizeJarvisTelemetryPolicy, parseTelemetryWindowMs} from './telemetry.mjs'
import {JarvisNativeAgentSessionManager} from './native-agent-bridges.mjs'
import {redactJarvis} from './permissions.mjs'
import {JarvisQuotaGuard} from './quota-guard.mjs'
import {JarvisRelayOfflineBridge} from './relay-bridge.mjs'
import {JarvisRouter} from './router.mjs'
import {
  CloudPrivacyFirewall,
  OutputScrubber,
  Tier3HardwareVerifier,
  VaultBroker,
  redactAuditDeep
} from './security-firewall.mjs'
import {JarvisCoreService} from './service.mjs'
import {getCompiledSoulInfo} from './soul-compiler.mjs'
import {createJarvisWs} from './ws.mjs'

function csvEscapeCell(val) {
  let s = String(val ?? '')
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

function buildAuditCsv(events, cfg, scrubber = null) {
  const header = ['event_id', 'task_id', 'timestamp', 'surface', 'device_id', 'executor_id', 'capability_id', 'risk_level', 'summary', 'confirmation_decision', 'confirmed_by', 'outcome_status', 'error_code']
  const rows = [header.join(',')]
  for (const e of events) {
    const cleanSummary = scrubber
      ? scrubber.scrubText(redactJarvis(e.action_scope?.summary || '', cfg))
      : redactJarvis(e.action_scope?.summary || '', cfg)
    rows.push([
      e.event_id,
      e.task_id,
      e.timestamp,
      e.initiator?.surface || '',
      e.initiator?.device_id || '',
      e.routed_to?.executor_id || '',
      e.routed_to?.capability_id || '',
      e.risk_level || '',
      cleanSummary,
      e.confirmation?.decision || '',
      e.confirmation?.confirmed_by || '',
      e.outcome?.status || '',
      e.outcome?.error_code || ''
    ].map(csvEscapeCell).join(','))
  }
  return rows.join('\n')
}

const SANDBOX_PREVIEW_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "connect-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'none'",
  "base-uri 'none'"
].join('; ')

function wrapSandboxPreviewHtml(rawHtml, theme = 'dark') {
  const html = String(rawHtml || '')
  const safeTheme = ['dark', 'light', 'checker'].includes(theme) ? theme : 'dark'
  if (/<!doctype\s+html/i.test(html) || /<html[\s>]/i.test(html)) {
    return html
  }
  const bg = safeTheme === 'light'
    ? '#F7F5F0'
    : (safeTheme === 'checker' ? '#1E1D1B' : '#141312')
  const fg = safeTheme === 'light' ? '#1A1917' : '#F4F1EA'
  return [
    '<!DOCTYPE html>',
    `<html lang="zh-CN" data-jarvis-theme="${safeTheme}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<style>:root{color-scheme:${safeTheme === 'light' ? 'light' : 'dark'};}html,body{margin:0;padding:12px;background:${bg};color:${fg};font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;}</style>`,
    '</head>',
    `<body>${html}</body>`,
    '</html>'
  ].join('')
}

function isLoopbackRequest(req) {
  const xff = String(req?.headers?.['x-forwarded-for'] || '').trim()
  if (xff) {
    const firstHop = xff.split(',')[0].trim().toLowerCase()
    if (firstHop && firstHop !== '127.0.0.1' && firstHop !== '::1' && firstHop !== '::ffff:127.0.0.1') {
      return false
    }
  }
  const addr = String(req?.remoteAddress || req?.socket?.remoteAddress || '').trim().toLowerCase()
  if (!addr) return true
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === 'localhost'
}

function loadOrCreateJarvisSigningSecret(rootDir) {
  if (!rootDir) return randomBytes(32).toString('hex')
  try {
    const dataDir = path.join(rootDir, 'data')
    fs.mkdirSync(dataDir, {recursive: true, mode: 0o700})
    const secretFile = path.join(dataDir, 'jarvis-signing-secret')
    if (fs.existsSync(secretFile)) {
      const st = fs.lstatSync(secretFile)
      if (st.isFile() && !st.isSymbolicLink()) {
        const fd = fs.openSync(secretFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
        try {
          const existing = fs.readFileSync(fd, 'utf8').trim()
          if (existing.length >= 32) return existing
        } finally {
          fs.closeSync(fd)
        }
      }
    }
    const fresh = randomBytes(32).toString('hex')
    const tmpFile = `${secretFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    fs.writeFileSync(tmpFile, `${fresh}\n`, {mode: 0o600})
    fs.renameSync(tmpFile, secretFile)
    try { fs.chmodSync(secretFile, 0o600) } catch {}
    return fresh
  } catch {
    return randomBytes(32).toString('hex')
  }
}

export const JARVIS_NOT_HANDLED = Symbol('jarvis_not_handled')
export const JARVIS_STREAMED = Symbol('jarvis_streamed')

export function isJarvisPath(pathname) {
  if (typeof pathname !== 'string') return false
  return (
    pathname === '/jarvis/v1' ||
    pathname.startsWith('/jarvis/v1/') ||
    pathname === '/api/jarvis' ||
    pathname.startsWith('/api/jarvis/')
  )
}

export function normalizeJarvisPathname(pathname) {
  if (typeof pathname !== 'string') return ''
  if (pathname === '/api/jarvis' || pathname === '/api/jarvis/v1') return '/jarvis/v1'
  if (pathname.startsWith('/api/jarvis/v1/')) return `/jarvis/v1/${pathname.slice('/api/jarvis/v1/'.length)}`
  if (pathname.startsWith('/api/jarvis/')) return `/jarvis/v1/${pathname.slice('/api/jarvis/'.length)}`
  return pathname
}

const MAGPIE_MODELS_CACHE_TTL_MS = 15_000
const MAX_IMAGE_PROXY_BYTES = 15 * 1024 * 1024
const IMAGE_PROXY_SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"

const MAGPIE_PROVIDER_GROUP_META = Object.freeze({
  auto: {label: 'Magpie 智能路由组 (auto/*)', priority: 10, defaultExpanded: true, desc: '跨渠道多池高可用智能路由模型组'},
  siliconflow: {label: 'SiliconFlow 极速直连', priority: 15, defaultExpanded: false, desc: 'SiliconFlow 低延迟直连通道'},
  workbuddy: {label: 'WorkBuddy', priority: 20, defaultExpanded: false, desc: 'WorkBuddy 主力模型渠道'},
  'workbuddy-ai': {label: 'WorkBuddy AI', priority: 22, defaultExpanded: false, desc: 'WorkBuddy AI 多区域直连渠道'},
  codex: {label: 'OpenAI Codex / ChatGPT', priority: 25, defaultExpanded: false, desc: 'OpenAI GPT / Codex 深度推理与编程模型'},
  'codex-aeon': {label: 'Codex Aeon', priority: 27, defaultExpanded: false, desc: 'Codex Aeon 扩展 GPT 与生图模型池'},
  antigravity: {label: 'Antigravity (Gemini / Claude)', priority: 30, defaultExpanded: false, desc: 'Antigravity Gemini 4 与 Claude 5.5 系列'},
  'google-vertex': {label: 'Google Vertex 速递', priority: 35, defaultExpanded: false, desc: 'Google Cloud Vertex AI 直通模型'},
  'carbon-bridge': {label: 'Google Carbon 桥', priority: 37, defaultExpanded: false, desc: 'Google Carbon Bridge 通道'},
  group: {label: 'Magpie 聚合路由组 (group/*)', priority: 40, defaultExpanded: false, desc: 'Magpie 自定义多渠道聚合组'},
  codearts: {label: '华为云 CodeArts', priority: 45, defaultExpanded: false, desc: 'CodeArts 编程与通用大模型'},
  'intern-inkstone': {label: '书生·端砚 (Intern)', priority: 50, defaultExpanded: false, desc: '书生·端砚多模型渠道'},
  raccoon: {label: '商汤小浣熊 (Raccoon)', priority: 55, defaultExpanded: false, desc: '商汤小浣熊大模型渠道'},
  'qoder-cn': {label: 'Qoder CN', priority: 60, defaultExpanded: false, desc: 'Qoder CN 编程模型渠道'},
  grok: {label: 'xAI Grok', priority: 65, defaultExpanded: false, desc: 'xAI Grok 长上下文与推理模型'},
  'zhipu-coding': {label: '智谱 Coding Plan', priority: 70, defaultExpanded: false, desc: '智谱 GLM 编程专项渠道'},
  qnaigc: {label: '七牛云 AI (QNAIGC)', priority: 75, defaultExpanded: false, desc: '七牛云大模型推理渠道'},
  cloudbase: {label: '腾讯云 CloudBase', priority: 80, defaultExpanded: false, desc: 'CloudBase 混元文本/视觉/生图渠道'},
  'qwen-cn': {label: '通义千问 Qwen (China)', priority: 85, defaultExpanded: false, desc: 'Qwen China 模型渠道'},
  atomcode: {label: 'ATOMCODE', priority: 90, defaultExpanded: false, desc: 'ATOMCODE 模型渠道'},
  'opencode-zen-free': {label: 'OpenCode Zen Free', priority: 95, defaultExpanded: false, desc: 'OpenCode Zen 免费高速模型渠道'},
  'amd-token-lab': {label: 'AMD Token Lab', priority: 100, defaultExpanded: false, desc: 'AMD Token Lab 算力通道'},
  'minimax-code': {label: 'MiniMax Code', priority: 105, defaultExpanded: false, desc: 'MiniMax 编程与多模态渠道'},
  'aibox-quick': {label: 'AIBox Quick', priority: 110, defaultExpanded: false, desc: 'AIBox Quick 模型渠道'},
  'win-qwen25-7b': {label: '局域网算力节点 (Qwen)', priority: 115, defaultExpanded: false, desc: '受控节点本地部署模型'}
})

function formatContextK(ctxLen) {
  const n = Number(ctxLen || 0)
  if (!Number.isFinite(n) || n <= 0) return null
  if (n >= 1_000_000) return `${Math.round((n / 1_000_000) * 10) / 10}M ctx`
  if (n >= 1000) return `${Math.round(n / 1000)}K ctx`
  return `${n} ctx`
}

function buildSelectableMagpieCatalog(rawMagpieModels, {
  source = 'magpie_live',
  gatewayUrl = 'http://127.0.0.1:3425',
  protectedProviders = new Set(),
  nowMs = Date.now(),
  soul = null
} = {}) {
  const fetchedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const autoOption = {
    id: 'auto',
    label: 'Auto（智能路由 · 默认主脑）',
    group: 'smart',
    provider: 'auto',
    description: `Magpie 多池智能高可用路由（默认 ${DEFAULT_REACT_BRAIN_MODEL} 极速主脑，自动避障）`,
    search_text: `auto 智能路由 默认主脑 smart routing ${DEFAULT_REACT_BRAIN_MODEL} deepseek flash`,
    available: true,
    default: true,
    modalities: ['text', 'image'],
    reasoning: true,
    tool_call: true,
    context_window: 1048576
  }
  const localOption = {
    id: 'local',
    label: '@本地 · 零上云断网模式',
    group: 'smart',
    provider: 'local',
    description: 'Socket 级回环断网锁（127.0.0.1），严格 0 字节外发云端',
    search_text: 'local @本地 零上云 断网 隐私 离线 airgap loopback',
    available: true,
    default: false,
    modalities: ['text'],
    reasoning: false,
    tool_call: true,
    context_window: null
  }

  const groupBuckets = new Map()
  const seenIds = new Set(['auto', 'local'])
  const sourceList = Array.isArray(rawMagpieModels) && rawMagpieModels.length > 0
    ? rawMagpieModels
    : PLUGGABLE_BRAIN_MODELS.map(m => ({
        id: m.id,
        display_name: m.label,
        magpie_label: m.label,
        owned_by: m.provider,
        modalities: {input: ['text', 'image'], output: ['text']},
        reasoning: true,
        tool_call: true,
        context_window: 128000
      }))

  for (const raw of sourceList) {
    const id = String(raw?.id || '').trim()
    if (!id || seenIds.has(id)) continue
    seenIds.add(id)

    const slashIdx = id.indexOf('/')
    const groupKey = slashIdx > 0 ? id.slice(0, slashIdx) : String(raw?.provider || raw?.owned_by || 'other').trim() || 'other'
    const modelSlug = slashIdx > 0 ? id.slice(slashIdx + 1) : id
    const rawDisplay = String(raw?.display_name || raw?.label || '').trim()
    const rawMagpieLabel = String(raw?.magpie_label || '').trim()
    const ownedBy = String(raw?.owned_by || groupKey).trim()
    const label = rawDisplay || modelSlug

    let vendorSuffix = ''
    if (rawMagpieLabel.includes('·')) {
      vendorSuffix = rawMagpieLabel.split('·').slice(1).join('·').trim()
    }

    const inputMods = Array.isArray(raw?.modalities?.input)
      ? raw.modalities.input.map(x => String(x).toLowerCase())
      : ['text']
    const outputMods = Array.isArray(raw?.modalities?.output)
      ? raw.modalities.output.map(x => String(x).toLowerCase())
      : ['text']
    const allMods = [...new Set([...inputMods, ...outputMods])]
    const hasVision = inputMods.includes('image') || inputMods.includes('video')
    const isImageOut = outputMods.includes('image') || /image/i.test(id)
    const hasTools = Boolean(raw?.tool_call)
    const hasReasoning = Boolean(raw?.reasoning)
    const ctxWindow = Number(raw?.context_window || raw?.context_length || raw?.max_input_tokens || 0) || null

    const descParts = []
    if (vendorSuffix) descParts.push(vendorSuffix)
    else descParts.push(groupKey)
    const ctxText = formatContextK(ctxWindow)
    if (ctxText) descParts.push(ctxText)
    const capTags = []
    if (hasTools) capTags.push('工具')
    if (hasReasoning) capTags.push('推理')
    if (hasVision) capTags.push('识图')
    if (isImageOut) capTags.push('生图')
    if (capTags.length > 0) descParts.push(capTags.join('/'))
    const isProtected = protectedProviders.has(groupKey.toLowerCase())
    if (isProtected) descParts.push('短窗余量保护中')

    const isDisabled = raw?.disabled === true || raw?.off === true || raw?.available === false
    const available = !isDisabled && !isProtected
    const meta = MAGPIE_PROVIDER_GROUP_META[groupKey] || null
    const groupLabel = meta?.label || (vendorSuffix && vendorSuffix.toLowerCase() !== 'routing group' ? `${vendorSuffix} (${groupKey})` : groupKey)

    const item = {
      id,
      label,
      group: groupKey,
      provider: groupKey,
      owned_by: ownedBy,
      description: descParts.join(' · '),
      search_text: [
        id,
        label,
        modelSlug,
        rawMagpieLabel,
        groupKey,
        groupLabel,
        ownedBy,
        ...capTags,
        ...allMods
      ].filter(Boolean).join(' ').toLowerCase(),
      available,
      default: false,
      modalities: allMods,
      reasoning: hasReasoning,
      tool_call: hasTools,
      context_window: ctxWindow
    }

    let bucket = groupBuckets.get(groupKey)
    if (!bucket) {
      bucket = {
        id: groupKey,
        label: groupLabel,
        provider: groupKey,
        description: meta?.desc || (vendorSuffix ? `${vendorSuffix} 模型渠道` : `${groupKey} 模型渠道`),
        priority: meta?.priority ?? 200,
        default_expanded: Boolean(meta?.defaultExpanded),
        models: []
      }
      groupBuckets.set(groupKey, bucket)
    }
    bucket.models.push(item)
  }

  // Sort models within each group: default brain / flash / flagship first, then alphabetical
  for (const bucket of groupBuckets.values()) {
    bucket.models.sort((a, b) => {
      const aPin = a.id === DEFAULT_REACT_BRAIN_MODEL ? 0 : (a.available ? 1 : 2)
      const bPin = b.id === DEFAULT_REACT_BRAIN_MODEL ? 0 : (b.available ? 1 : 2)
      if (aPin !== bPin) return aPin - bPin
      return a.label.localeCompare(b.label, 'zh-CN')
    })
  }

  const sortedProviderGroups = [...groupBuckets.values()]
    .sort((a, b) => (a.priority - b.priority) || a.label.localeCompare(b.label, 'zh-CN'))
    .map(g => ({
      id: g.id,
      label: g.label,
      provider: g.provider,
      description: g.description,
      model_count: g.models.length,
      available_count: g.models.filter(m => m.available).length,
      default_expanded: g.default_expanded,
      models: g.models
    }))

  const smartGroup = {
    id: 'smart',
    label: '智能路由 & 本地模式',
    provider: 'auto',
    description: '默认多池高可用智能路由与零上云本地断网模式',
    model_count: 2,
    available_count: 2,
    default_expanded: true,
    models: [autoOption, localOption]
  }

  const groups = [smartGroup, ...sortedProviderGroups]
  const flatModels = groups.flatMap(g => g.models)

  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    ok: true,
    source,
    gateway_url: gatewayUrl,
    fetched_at: fetchedAt,
    default_model: 'auto',
    default_resolved_model: DEFAULT_REACT_BRAIN_MODEL,
    total_models: flatModels.length,
    auto_option: autoOption,
    groups,
    models: flatModels,
    ...(soul ? {
      static_soul_sha256: soul.sha256,
      static_soul_estimated_tokens: soul.estimated_tokens
    } : {})
  }
}

const SAFE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/svg+xml',
  'image/apng',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/heic',
  'image/heif'
])

function isPrivateOrReservedIpv4(v4Str) {
  if (!net.isIPv4(v4Str)) return true
  const parts = v4Str.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function parseIpv6Groups(rawV6) {
  if (!rawV6 || rawV6.includes('%')) return null
  let normalized = rawV6
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4Tail = normalized.slice(lastColon + 1)
    if (!net.isIPv4(v4Tail)) return null
    const [o0, o1, o2, o3] = v4Tail.split('.').map(Number)
    const h0 = ((o0 << 8) | o1).toString(16)
    const h1 = ((o2 << 8) | o3).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${h0}:${h1}`
  }
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  let tokens
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - (left.length + right.length)
    if (missing < 1) return null
    tokens = [...left, ...Array(missing).fill('0'), ...right]
  } else {
    tokens = normalized.split(':')
    if (tokens.length !== 8) return null
  }
  const groups = []
  for (const tok of tokens) {
    if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null
    groups.push(Number.parseInt(tok, 16))
  }
  return groups.length === 8 ? groups : null
}

function v4FromIpv6GroupPair(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function isPrivateOrReservedIp(ipStr) {
  const raw = String(ipStr || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!raw || raw.includes('%')) return true
  const ipVer = net.isIP(raw)
  if (ipVer === 4) {
    return isPrivateOrReservedIpv4(raw)
  }
  if (ipVer === 6) {
    const g = parseIpv6Groups(raw)
    if (!g) return true
    if (g.every(v => v === 0)) return true // ::/128 unspecified
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
      return true // ::1/128 loopback (including 0:0:0:0:0:0:0:1)
    }
    // ::ffff:0:0/96 IPv4-mapped IPv6 (e.g. ::ffff:7f00:1 normalized by WHATWG URL)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[6], g[7]))
    }
    // ::ffff:0:0:0/96 SIIT IPv4-translated IPv6
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[6], g[7]))
    }
    // ::/96 deprecated IPv4-compatible IPv6 (non-:: and non-::1)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[6], g[7]))
    }
    // 64:ff9b::/96 well-known NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[6], g[7]))
    }
    // 64:ff9b:1::/48 local-use NAT64
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true
    // 2002::/16 6to4 embedded IPv4
    if (g[0] === 0x2002 && isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[1], g[2]))) return true
    // 2001:0::/32 Teredo obfuscated client IPv4
    if (g[0] === 0x2001 && g[1] === 0x0000 && isPrivateOrReservedIpv4(v4FromIpv6GroupPair(g[6] ^ 0xffff, g[7] ^ 0xffff))) {
      return true
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // 100::/64 discard
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 documentation
    if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true // 2001:2::/48 benchmarking
    return false
  }
  return true
}

async function assertSafePublicImageUrl(rawUrl, {allowLoopbackForTest = false, lookupFn = dns.promises.lookup} = {}) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw Object.assign(new Error('图片地址格式无效'), {status: 400, code: 'INVALID_IMAGE_PROXY_URL'})
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new Error(`仅允许代理 HTTP/HTTPS 图片地址: ${parsed.protocol}`), {
      status: 403,
      code: 'IMAGE_PROXY_PROTOCOL_FORBIDDEN'
    })
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('图片代理拒绝包含内嵌凭据的 URL'), {
      status: 403,
      code: 'IMAGE_PROXY_CREDENTIALS_FORBIDDEN'
    })
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) {
    throw Object.assign(new Error('图片地址缺少主机名'), {status: 400, code: 'INVALID_IMAGE_PROXY_URL'})
  }
  if (!allowLoopbackForTest) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal'
    ) {
      throw Object.assign(new Error(`图片代理安全护栏拦截内网/本机域名 (${host})`), {
        status: 403,
        code: 'IMAGE_PROXY_SSRF_BLOCKED'
      })
    }
    if (parsed.hostname.startsWith('[') || host.includes('%') || net.isIP(host)) {
      if (!net.isIP(host) || isPrivateOrReservedIp(host)) {
        throw Object.assign(new Error(`图片代理安全护栏拦截私网/回环 IP (${host})`), {
          status: 403,
          code: 'IMAGE_PROXY_SSRF_BLOCKED'
        })
      }
      return parsed
    }
    let records = []
    try {
      records = await lookupFn(host, {all: true, verbatim: true})
    } catch {
      throw Object.assign(new Error(`无法解析图片主机域名 (${host})`), {
        status: 502,
        code: 'IMAGE_PROXY_DNS_FAILED'
      })
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw Object.assign(new Error(`图片主机域名无有效解析记录 (${host})`), {
        status: 502,
        code: 'IMAGE_PROXY_DNS_FAILED'
      })
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec?.address)) {
        throw Object.assign(new Error(`图片代理 DNS 解析命中内网/保留地址 (${host})`), {
          status: 403,
          code: 'IMAGE_PROXY_SSRF_BLOCKED'
        })
      }
    }
  }
  return parsed
}

function sniffImageMime(buf, declaredContentType = '') {
  const ct = String(declaredContentType || '').split(';')[0].trim().toLowerCase()
  if (SAFE_IMAGE_MIMES.has(ct)) return ct === 'image/jpg' ? 'image/jpeg' : ct
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

function inferArtifactMimeType(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.webp') return 'image/webp'
  if (ext === '.gif') return 'image/gif'
  if (ext === '.svg') return 'image/svg+xml; charset=utf-8'
  if (ext === '.md' || ext === '.markdown') return 'text/markdown; charset=utf-8'
  if (ext === '.json') return 'application/json; charset=utf-8'
  if (ext === '.txt') return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

export function createJarvisRuntime({
  db,
  rootDir,
  epoch,
  cfg = {},
  hubLedger = null,
  hubDispatcher = null,
  quotaSamples = null,
  getLiveQuotas = null,
  allowedMacRoots = null,
  trashDir = null,
  vaultDir = null,
  signingSecret = null,
  intentClassifier = null,
  agentRunner = null,
  agentSessionManager = null,
  enableNativeBridges = null,
  prewarmNativeBridges = null,
  enableCoreTools = true,
  allowLoopbackMediaForTest = false,
  homeDir = null,
  autoImportStandingMemories = false,
  evaluateTaskWatchdog = null,
  fetchImpl = fetch,
  dnsLookupImpl = dns.promises.lookup,
  magpieGatewayUrl = null,
  orchestrationTimeoutMs = null,
  turnHardTimeoutMs = null,
  reconcileOrphansOnBoot = true,
  relayUrl = null,
  remoteAdapters = {},
  memoryPolicy = null,
  memoryCandidatesPolicy = null,
  telemetryPolicy = null,
  telemetryStore: customTelemetryStore = null,
  anomalyDigest = null,
  anomalyNotify = null,
  collectDecisionInboxInputs = null,
  redactText = null,
  gitInspector = null,
  browserController = null,
  enableCdpBrowser = null,
  butlerDaemon: customButlerDaemon = null,
  harnessDispatcher: customHarnessDispatcher = null,
  butlerAutoStart = null,
  butlerTickIntervalMs = 15_000,
  calendarProvider = null,
  enableMacCalendarOsascript = false,
  jarvisApkDir = null,
  nowFn = () => Date.now()
}) {
  let wsHub = null
  let hubHistorySync = null
  let runtimeClosed = false
  const SYNC_EVENT_TYPES = new Set([
    'task.completed',
    'task.failed',
    'task.cancelled',
    'task.awaiting_confirmation'
  ])
  const pendingHubSyncTaskIds = new Set()
  let hubSyncScheduled = false
  const flushHubHistorySyncQueue = () => {
    hubSyncScheduled = false
    if (runtimeClosed || !hubHistorySync || pendingHubSyncTaskIds.size === 0) {
      pendingHubSyncTaskIds.clear()
      return
    }
    const batch = [...pendingHubSyncTaskIds]
    pendingHubSyncTaskIds.clear()
    for (const tid of batch) {
      try {
        hubHistorySync.syncByJarvisTaskId(tid)
      } catch {}
    }
  }
  const scheduleHubHistorySync = taskId => {
    if (runtimeClosed || !hubHistorySync || !taskId) return
    pendingHubSyncTaskIds.add(taskId)
    if (!hubSyncScheduled) {
      hubSyncScheduled = true
      setImmediate(flushHubHistorySyncQueue)
    }
  }

  // D1-D4 Security Firewall stack
  const initialSecrets = [cfg?.token, cfg?.readOnlyToken, cfg?.dotToken]
    .filter(v => typeof v === 'string' && v.length >= 8)
  const scrubber = new OutputScrubber({secrets: initialSecrets})
  const vaultBroker = new VaultBroker({
    vaultDir: vaultDir || (rootDir ? path.join(rootDir, 'data', 'jarvis-vault') : null),
    scrubber
  })
  const cloudFirewall = new CloudPrivacyFirewall({scrubber})
  const tier3Verifier = new Tier3HardwareVerifier(db, {nowFn})

  const jarvisLedger = new JarvisLedger(db, {
    rootDir,
    epoch,
    cfg,
    onEvent: frame => {
      wsHub?.broadcast(frame)
      if (hubHistorySync && frame?.task_id && SYNC_EVENT_TYPES.has(String(frame.event_type || ''))) {
        scheduleHubHistorySync(frame.task_id)
      }
    }
  })
  if (hubLedger) {
    hubHistorySync = new JarvisHubHistorySync({
      db,
      hubLedger,
      jarvisLedger,
      rootDir,
      nowFn
    })
    try {
      hubHistorySync.backfillAll()
    } catch {}
  }
  wsHub = createJarvisWs({jarvisLedger})
  const shouldEnableNative = enableNativeBridges !== null ? Boolean(enableNativeBridges) : Boolean(hubDispatcher)
  const shouldPrewarmNative = prewarmNativeBridges === true
  const resolvedAgentSessionManager = agentSessionManager || (shouldEnableNative
    ? new JarvisNativeAgentSessionManager({rootDir, cfg, hubDispatcher})
    : null)
  if (resolvedAgentSessionManager && shouldPrewarmNative) {
    resolvedAgentSessionManager.warmup().catch(() => {})
  }
  const scopedKeyPool = hubDispatcher?.gateway
    ? new ScopedKeyPool({gateway: hubDispatcher.gateway, nowFn})
    : null
  const quotaSource = hubDispatcher?.source || null
  const quotaGuard = new JarvisQuotaGuard({
    getLiveQuotas: getLiveQuotas || (hubDispatcher
      ? () => (typeof hubDispatcher.quotas === 'function'
        ? hubDispatcher.quotas()
        : hubDispatcher.source?.snapshot?.())
      : null),
    quotaSource,
    quotaSamples,
    jarvisLedger,
    nowFn
  })
  if (quotaSource) {
    setImmediate(() => {
      if (!runtimeClosed) {
        try { quotaGuard.getPoolHealth() } catch {}
      }
    })
  }

  const sandboxPreviews = new Map()
  let magpieModelsCache = null
  let butlerDaemon = null
  let harnessDispatcher = null
  let localTtsService = null
  let browserCtrlRef = null
  const origCloseForRestart = wsHub.closeForRestart
  wsHub.closeForRestart = () => {
    runtimeClosed = true
    pendingHubSyncTaskIds.clear()
    sandboxPreviews.clear()
    magpieModelsCache = null
    try { void browserCtrlRef?.close?.() } catch {}
    try { localTtsService?.close?.() } catch {}
    try { butlerDaemon?.close?.() } catch {}
    try { harnessDispatcher?.close?.() } catch {}
    try { service?.close?.() } catch {}
    try { jarvisLedger.close() } catch {}
    try { quotaGuard.close() } catch {}
    try { resolvedAgentSessionManager?.close() } catch {}
    try { void scopedKeyPool?.close() } catch {}
    try { closeSharedLoopbackHttpAgent() } catch {}
    return origCloseForRestart()
  }
  const relayBridge = new JarvisRelayOfflineBridge(db, {
    relayUrl: relayUrl || cfg?.jarvisRelayUrl || process.env.JARVIS_RELAY_URL || null,
    nowFn
  })
  const router = new JarvisRouter({quotaGuard, intentClassifier})
  const effectiveSecret = signingSecret || loadOrCreateJarvisSigningSecret(rootDir)
  const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled'])
  let service = null

  const onTransientEvent = ({
    taskId,
    delta = '',
    offset = 0,
    isReset = false,
    partialReply = '',
    stepText,
    participantId = null,
    participantRole = null,
    participantExecutor = null
  }) => {
    if (taskId) {
      if (service?.isTaskCancelling?.(taskId)) return
      if ((typeof delta === 'string' && delta.length > 0) || (typeof partialReply === 'string' && partialReply.length > 0)) {
        try { service?.markTurnFirstFrame?.(taskId, nowFn()) } catch {}
      }
      const status = typeof jarvisLedger.getTaskStatus === 'function'
        ? jarvisLedger.getTaskStatus(taskId, {allowDbFallback: false})
        : jarvisLedger.getTask(taskId)?.status
      if (status && TERMINAL_TASK_STATUSES.has(status)) return
    }
    wsHub?.broadcastTransient({
      contract_version: JARVIS_CONTRACT_VERSION,
      seq: Math.max(1, jarvisLedger.currentSeq() || 1),
      epoch: jarvisLedger.epoch,
      event_type: 'task.progress',
      task_id: taskId || null,
      timestamp: new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      idempotency_key: null,
      payload: {
        status: 'running',
        streaming: true,
        delta: typeof delta === 'string' ? delta : '',
        offset: Number.isFinite(Number(offset)) ? Number(offset) : 0,
        is_reset: Boolean(isReset),
        partial_reply: typeof partialReply === 'string' ? partialReply : '',
        step_text: typeof stepText === 'string' ? stepText : '正在生成回复…',
        ...(participantId ? {participant_id: participantId} : {}),
        ...(participantRole ? {participant_role: participantRole} : {}),
        ...(participantExecutor ? {participant_executor: participantExecutor} : {})
      }
    })
  }

  const onStructuredCard = (card, meta = {}) => {
    const taskId = meta?.taskId || null
    let currentStatus = 'running'
    let isTerminal = false
    if (taskId) {
      if (service?.isTaskCancelling?.(taskId)) return
      try { service?.markTurnFirstFrame?.(taskId, nowFn()) } catch {}
      const tracked = typeof jarvisLedger.getTaskStatus === 'function'
        ? jarvisLedger.getTaskStatus(taskId, {allowDbFallback: false})
        : jarvisLedger.getTask(taskId)?.status
      if (tracked) {
        currentStatus = tracked
        isTerminal = TERMINAL_TASK_STATUSES.has(tracked)
      }
    }
    wsHub?.broadcastTransient({
      contract_version: JARVIS_CONTRACT_VERSION,
      seq: Math.max(1, jarvisLedger.currentSeq() || 1),
      epoch: jarvisLedger.epoch,
      event_type: 'task.card',
      task_id: taskId,
      timestamp: new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      idempotency_key: null,
      payload: {
        status: currentStatus,
        streaming: !isTerminal,
        taint_level: meta?.taintLevel || 'T0',
        card,
        structured_cards: [card],
        cards: [card]
      }
    })
  }

  const onCandidateEvent = (candidate, card = null) => {
    wsHub?.broadcastTransient({
      contract_version: JARVIS_CONTRACT_VERSION,
      seq: Math.max(1, jarvisLedger.currentSeq() || 1),
      epoch: jarvisLedger.epoch,
      event_type: 'memory.candidate_updated',
      task_id: null,
      timestamp: new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      idempotency_key: null,
      payload: {
        candidate_id: candidate?.id || null,
        kind: candidate?.kind || null,
        scope: candidate?.scope || 'global',
        taint_level: candidate?.taint_level || 'T0',
        ...(card ? {card} : {})
      }
    })
  }

  const resolveMemoryPolicy = () => {
    let base = cfg?.jarvisMemory || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisMemory || base
      } catch {}
    }
    return normalizeJarvisMemoryPolicy({
      ...(base || {}),
      ...(memoryPolicy || {})
    })
  }
  const memoryStore = new JarvisMemoryStore(db, {
    cfg,
    getPolicy: resolveMemoryPolicy,
    nowFn
  })

  if (autoImportStandingMemories) {
    try {
      memoryStore.importStandingUserMemories({nowMs: nowFn()})
      if (rootDir) {
        memoryStore.guardMemorySnapshot({
          snapshotDir: path.join(rootDir, 'data', 'jarvis-memory-snapshots'),
          nowMs: nowFn()
        })
      }
    } catch {}
  }

  const resolveMemoryCandidatesPolicy = () => {
    let base = cfg?.jarvisMemoryCandidates || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisMemoryCandidates || base
      } catch {}
    }
    return normalizeJarvisMemoryCandidatesPolicy({
      ...(base || {}),
      ...(memoryCandidatesPolicy || {})
    })
  }
  const memoryCandidateStore = new JarvisMemoryCandidateStore(db, {
    memoryStore,
    cfg,
    getPolicy: resolveMemoryCandidatesPolicy,
    nowFn
  })

  const resolveTelemetryPolicy = () => {
    let base = cfg?.jarvisTelemetry || {}
    if (rootDir) {
      try {
        base = loadQuotaPolicy(rootDir, cfg)?.jarvisTelemetry || base
      } catch {}
    }
    return normalizeJarvisTelemetryPolicy({
      ...(base || {}),
      ...(telemetryPolicy || {})
    })
  }
  const telemetryStore = customTelemetryStore || new JarvisTelemetryStore(db, {
    cfg,
    getPolicy: resolveTelemetryPolicy,
    nowFn
  })

  const custodyGraph = new CustodyGraph({
    ...(homeDir ? {homeDir} : {}),
    quotaGuard,
    nowFn
  })

  const shouldAttachCdpDriver = enableCdpBrowser !== null
    ? Boolean(enableCdpBrowser)
    : Boolean(hubDispatcher && !browserController)
  const defaultCdpDriver = shouldAttachCdpDriver
    ? new CdpBrowserDriver({
        ...(homeDir ? {homeDir} : {}),
        allowLoopbackForTest: allowLoopbackMediaForTest,
        fetchImpl
      })
    : null
  const resolvedBrowserController = browserController || new JarvisBrowserController({
    ...(homeDir ? {homeDir} : {}),
    memoryStore,
    scrubber,
    fetchImpl,
    driver: defaultCdpDriver && defaultCdpDriver.isAvailable() ? defaultCdpDriver : null,
    allowLoopbackForTest: allowLoopbackMediaForTest,
    nowFn
  })
  browserCtrlRef = resolvedBrowserController

  const personalPolicyStore = new PersonalPolicyStore({...(homeDir ? {homeDir} : {})})

  const coreTools = enableCoreTools
    ? new JarvisCoreTools({
        ...(homeDir ? {homeDir} : {}),
        custodyGraph,
        memoryStore,
        memoryCandidateStore,
        tier3Verifier,
        scrubber,
        jarvisLedger,
        hubLedger,
        evaluateTaskWatchdog,
        anomalyDigestFn: anomalyDigest,
        fetchImpl,
        browserController: resolvedBrowserController,
        personalPolicyStore,
        allowLoopbackMediaForTest,
        nowFn
      })
    : null

  harnessDispatcher = customHarnessDispatcher || new HarnessDispatcher({
    agentSessionManager: resolvedAgentSessionManager,
    hubDispatcher,
    coreTools,
    quotaGuard,
    personalPolicyStore,
    scrubber,
    allowHostCliSpawn: shouldEnableNative,
    nowFn
  })

  const harvester = createDefaultHarvester({
    db,
    personalPolicyStore,
    quotaGuard,
    jarvisLedger,
    hubLedger,
    rootDir,
    memoryCandidateStore,
    fetchImpl,
    scrubber,
    ...(homeDir ? {homeDir} : {}),
    nowFn,
    onMorningDigestReady: digest => {
      wsHub?.broadcastTransient({
        contract_version: JARVIS_CONTRACT_VERSION,
        seq: Math.max(1, jarvisLedger.currentSeq() || 1),
        epoch: jarvisLedger.epoch,
        event_type: 'butler.alert',
        type: 'butler.alert',
        task_id: null,
        timestamp: new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        idempotency_key: null,
        payload: {
          kind: 'harvester_morning_digest',
          severity: 'info',
          subsystem: 'harvester',
          title: digest.title,
          summary: `完成 ${digest.total_runs} 项夜间算力收割，共耗 ${digest.total_tokens} tokens`
        }
      })
    }
  })

  const externalPushConfigured = Boolean(anomalyNotify?.hasDigestChannel?.())
  const pushChannelsMeta = {
    feishu_or_webhook_configured: externalPushConfigured,
    feishu_room: Boolean(anomalyNotify?.enabled && anomalyNotify?.chatId),
    sweep_feishu: Boolean(anomalyNotify?.sweepNotify),
    webhook: Boolean(cfg?.notifications?.webhook?.url || cfg?.webhookNotify?.url)
  }
  const onExternalPush = anomalyNotify && typeof anomalyNotify.sendDigest === 'function'
    ? async alertPayload => {
        if (!anomalyNotify.hasDigestChannel?.()) {
          return {sent: false, configured: false, channel: 'none', detail: '未配置飞书或 Webhook 外推通道（当前主通道为 Mac 浮窗+系统通知）'}
        }
        const lines = [
          `【Jarvis 总管家${alertPayload.requires_decision ? '紧急拍板' : '紧急告警'}】`,
          `• 标题：${alertPayload.title}`,
          `• 详情：${alertPayload.summary}`,
          ...(alertPayload.decision_id ? [`• 决策 ID：${alertPayload.decision_id}（请在 Jarvis 悬浮窗或 /jarvis 一键拍板）`] : [])
        ]
        return await anomalyNotify.sendDigest(lines.join('\n'), {
          uuid: alertPayload.alert_id,
          meta: {event: 'jarvis.butler.alert', alert_id: alertPayload.alert_id, tier: alertPayload.tier}
        })
      }
    : null

  butlerDaemon = customButlerDaemon || new JarvisButlerDaemon({
    db,
    jarvisLedger,
    quotaGuard,
    harnessDispatcher,
    memoryStore,
    personalPolicyStore,
    harvester,
    ...(homeDir ? {homeDir} : {}),
    hubPort: Number(cfg?.port) || 42861,
    hubToken: cfg?.token || null,
    tickIntervalMs: butlerTickIntervalMs,
    autoStartTimer: butlerAutoStart !== null ? Boolean(butlerAutoStart) : Boolean(hubDispatcher),
    registerBuiltinServices: Boolean(hubDispatcher),
    calendarProvider,
    enableMacCalendarOsascript,
    onExternalPush,
    pushChannelsMeta,
    fetchImpl,
    nowFn,
    onBroadcastAlert: alertFrame => {
      wsHub?.broadcastTransient({
        contract_version: JARVIS_CONTRACT_VERSION,
        seq: Math.max(1, jarvisLedger.currentSeq() || 1),
        epoch: jarvisLedger.epoch,
        event_type: 'butler.alert',
        type: 'butler.alert',
        task_id: alertFrame?.payload?.details?.task_id || null,
        timestamp: alertFrame?.timestamp || new Date(nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
        idempotency_key: null,
        payload: alertFrame?.payload || alertFrame
      })
    },
    onRelayDecisionResolved: async ({decision, action, targetHarness}) => {
      if (!decision?.task_id || !service) return null
      if (action === 'pause_or_abort') {
        const cancelled = service.cancelTask(decision.task_id, {reason: '已按主人拍板终止该项接力任务'})
        return {task: cancelled}
      }
      if (action === 'switch_fallback' && targetHarness) {
        const rerouted = await service.rerouteTask(decision.task_id, {targetExecutor: targetHarness})
        return {task: rerouted.task}
      }
      const retried = await service.retryTask(decision.task_id, {
        actionId: 'retry_same',
        targetExecutor: targetHarness || null
      })
      return {task: retried.task}
    }
  })

  if (coreTools) {
    coreTools.setButlerDaemon(butlerDaemon)
  }

  const executors = new JarvisWave1Executors({
    jarvisLedger,
    memoryStore,
    quotaGuard,
    hubLedger,
    hubDispatcher,
    allowedMacRoots,
    trashDir,
    signingSecret: effectiveSecret,
    agentRunner,
    agentSessionManager: resolvedAgentSessionManager,
    scopedKeyPool,
    coreTools,
    cloudFirewall,
    scrubber,
    onTransientEvent,
    onStructuredCard,
    onCandidateEvent,
    harnessDispatcher,
    butlerDaemon,
    relayBridge,
    remoteAdapters
  })
  service = new JarvisCoreService({
    jarvisLedger,
    memoryStore,
    memoryCandidateStore,
    telemetryStore,
    tier3Verifier,
    vaultBroker,
    quotaGuard,
    router,
    executors,
    butlerDaemon,
    ...(homeDir ? {homeDir} : {}),
    signingSecret: effectiveSecret,
    orchestrationTimeoutMs,
    ...(turnHardTimeoutMs !== null ? {turnHardTimeoutMs} : {}),
    reconcileOrphansOnBoot,
    nowFn
  })

  localTtsService = new JarvisLocalTTSService({
    ...(homeDir ? {homeDir} : {}),
    personalPolicyStore
  })

  async function getMagpieModelsCatalog({refresh = false} = {}) {
    const currentNow = nowFn()
    const wallNow = Date.now()
    if (
      !refresh &&
      magpieModelsCache &&
      (wallNow - magpieModelsCache.cachedWallMs) < MAGPIE_MODELS_CACHE_TTL_MS
    ) {
      return magpieModelsCache.payload
    }

    const explicitGw = magpieGatewayUrl || cfg?.magpieGatewayUrl || cfg?.jarvisGatewayUrl || process.env.JARVIS_MAGPIE_URL || null
    const baseGw = resolveGatewayBaseUrl(hubDispatcher, explicitGw)
    const soul = getCompiledSoulInfo()
    const protectedProviders = new Set()
    try {
      const health = quotaGuard?.getPoolHealth?.()
      for (const p of (health?.protected_pools || [])) {
        if (p?.provider) protectedProviders.add(String(p.provider).toLowerCase())
      }
    } catch {}

    let rawList = null
    let source = 'fallback_catalog'
    try {
      const effectiveFetch = resolveFastLaneFetch(fetchImpl, baseGw)
      const res = await effectiveFetch(`${baseGw}/v1/models`, {
        method: 'GET',
        redirect: 'error',
        headers: {Accept: 'application/json'},
        signal: AbortSignal.timeout(2000)
      })
      if (res.ok) {
        const json = await res.json().catch(() => null)
        const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : [])
          if (list.length > 0) {
            rawList = list
            source = 'magpie_live'
          }
        } else {
          await res.text().catch(() => '')
        }
      } catch {}

    const payload = buildSelectableMagpieCatalog(rawList, {
      source,
      gatewayUrl: baseGw,
      protectedProviders,
      nowMs: currentNow,
      soul
    })
    magpieModelsCache = {
      cachedWallMs: wallNow,
      payload
    }
    return payload
  }

  return {
    jarvisLedger,
    ledger: jarvisLedger,
    memoryStore,
    memoryCandidateStore,
    telemetryStore,
    scrubber,
    vaultBroker,
    cloudFirewall,
    tier3Verifier,
    custodyGraph,
    coreTools,
    browserController: resolvedBrowserController,
    personalPolicyStore,
    harvester,
    butlerDaemon,
    harnessDispatcher,
    homeDir,
    rootDir,
    cfg,
    jarvisApkDir,
    sandboxPreviews,
    hubLedger,
    hubDispatcher,
    fetchImpl,
    dnsLookupImpl,
    allowLoopbackMediaForTest,
    getMagpieModelsCatalog,
    anomalyDigest,
    collectDecisionInboxInputs,
    redactText,
    gitInspector,
    nowFn,
    hubHistorySync,
    quotaGuard,
    router,
    executors,
    service,
    localTtsService,
    relayBridge,
    agentSessionManager: resolvedAgentSessionManager,
    ws: wsHub,
    close: () => wsHub.closeForRestart(),
    closeAsync: async () => {
      // Await scoped key revocation & CDP browser shutdown BEFORE wsHub.closeForRestart() clears state
      await Promise.allSettled([
        Promise.resolve(scopedKeyPool?.close?.()),
        Promise.resolve(resolvedBrowserController?.close?.())
      ])
      try { wsHub.closeForRestart() } catch {}
    }
  }
}

export function createJarvisRouter({
  runtime,
  readOnlyAuthorized,
  execAuthorized,
  sameOriginWrite,
  requestActor = null,
  body
}) {
  const {
    jarvisLedger,
    memoryStore,
    memoryCandidateStore,
    telemetryStore,
    tier3Verifier,
    custodyGraph,
    sandboxPreviews,
    quotaGuard,
    executors,
    service,
    relayBridge
  } = runtime
  const resolveActor = (req, fallback = 'owner') => (
    typeof requestActor === 'function' ? requestActor(req, fallback) : fallback
  )

  function setContractHeader(res) {
    if (res && typeof res.setHeader === 'function') {
      res.setHeader(JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION)
    }
  }

  function sendError(res, status, code, message, {category = 'unknown', details = null} = {}) {
    setContractHeader(res)
    const err = new Error(message)
    err.status = status
    err.jarvisPayload = jarvisErrorResponse(code, message, {category, details})
    throw err
  }

  function pruneExpiredSandboxPreviews(nowMs) {
    if (!sandboxPreviews) return
    for (const [tok, entry] of sandboxPreviews.entries()) {
      if (nowMs > entry.expiresAtMs) sandboxPreviews.delete(tok)
    }
    while (sandboxPreviews.size > 128) {
      const oldest = sandboxPreviews.keys().next().value
      if (oldest === undefined) break
      sandboxPreviews.delete(oldest)
    }
  }

  return async function handleJarvisRoute(req, res, rawUrl) {
    if (!isJarvisPath(rawUrl.pathname)) return JARVIS_NOT_HANDLED
    const normalizedPathname = normalizeJarvisPathname(rawUrl.pathname)
    const url = normalizedPathname === rawUrl.pathname
      ? rawUrl
      : new URL(normalizedPathname + (rawUrl.search || ''), rawUrl.origin || 'http://127.0.0.1')
    setContractHeader(res)

    const method = req.method || 'GET'
    const isRead = method === 'GET' || method === 'HEAD'

    // JBUG-24 / H-45: Isolated HTML Sandbox Preview GET endpoint.
    // Capability-token previews (?token=<128-bit>) work inside cookie-less opaque `<iframe sandbox="allow-scripts">`,
    // while ?html_b64=... requires readOnly or exec auth so unauthenticated pages cannot reflect arbitrary HTML!
    if (url.pathname === '/jarvis/v1/artifacts/sandbox-preview' && isRead) {
      const nowMs = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
      pruneExpiredSandboxPreviews(nowMs)
      const token = (url.searchParams.get('token') || url.searchParams.get('preview_token') || '').trim()
      const htmlB64 = (url.searchParams.get('html_b64') || '').trim()
      let rawHtml = null
      let theme = url.searchParams.get('theme') || 'dark'

      if (token && sandboxPreviews?.has(token)) {
        const entry = sandboxPreviews.get(token)
        if (nowMs <= entry.expiresAtMs) {
          rawHtml = entry.html
          if (!url.searchParams.get('theme') && entry.theme) theme = entry.theme
        }
      } else if (htmlB64) {
        if (!readOnlyAuthorized(req) && !execAuthorized(req)) {
          sendError(res, 401, 'UNAUTHORIZED', '需要有效配对凭证访问沙箱预览', {category: 'auth'})
        }
        if (htmlB64.length > 512 * 1024) {
          sendError(res, 413, 'PREVIEW_HTML_TOO_LARGE', '沙箱预览 HTML 超过上限', {category: 'validation'})
        }
        try {
          rawHtml = Buffer.from(htmlB64, 'base64url').toString('utf8')
        } catch {
          rawHtml = Buffer.from(htmlB64, 'base64').toString('utf8')
        }
      }

      if (rawHtml === null) {
        sendError(res, 404, 'SANDBOX_PREVIEW_NOT_FOUND', '沙箱预览令牌不存在或已过期', {category: 'validation'})
      }

      const fullHtmlBuf = Buffer.from(wrapSandboxPreviewHtml(rawHtml, theme), 'utf8')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(fullHtmlBuf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': SANDBOX_PREVIEW_CSP,
        [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
      })
      if (method === 'HEAD') res.end()
      else res.end(fullHtmlBuf)
      return JARVIS_STREAMED
    }

    if (!isRead && !sameOriginWrite(req)) {
      sendError(res, 403, 'ORIGIN_FORBIDDEN', '跨站来源不允许写操作', {category: 'auth'})
    }
    const isAuthed = isRead
      ? (readOnlyAuthorized(req) || execAuthorized(req))
      : execAuthorized(req)

    if (!isAuthed) {
      sendError(res, 401, 'UNAUTHORIZED', '需要有效配对凭证访问 Jarvis Core API', {category: 'auth'})
    }

    try {
      // JBUG-24: Register isolated HTML sandbox preview token
      if (url.pathname === '/jarvis/v1/artifacts/sandbox-preview' && method === 'POST') {
        const data = await body(req, 768 * 1024)
        const html = String(data.html ?? '')
        if (!html.trim()) {
          sendError(res, 400, 'EMPTY_PREVIEW_HTML', '沙箱预览 HTML 不能为空', {category: 'validation'})
        }
        if (Buffer.byteLength(html, 'utf8') > 512 * 1024) {
          sendError(res, 413, 'PREVIEW_HTML_TOO_LARGE', '沙箱预览 HTML 超过 512 KB 上限', {category: 'validation'})
        }
        const safeTheme = ['dark', 'light', 'checker'].includes(data.theme) ? data.theme : 'dark'
        const nowMs = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        pruneExpiredSandboxPreviews(nowMs)
        const token = randomBytes(16).toString('hex')
        sandboxPreviews?.set(token, {
          html,
          theme: safeTheme,
          title: data.title ? String(data.title).slice(0, 120) : 'Jarvis Artifact Preview',
          expiresAtMs: nowMs + 30 * 60_000
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          preview_token: token,
          preview_url: `/jarvis/v1/artifacts/sandbox-preview?token=${encodeURIComponent(token)}&theme=${encodeURIComponent(safeTheme)}`,
          expires_in_seconds: 1800
        }
      }

      // D3 (V2-P0-04 / #86): Loopback Secure Enclave P-256 SPKI Approver Registration
      if (url.pathname === '/jarvis/v1/security/register-approver' && method === 'POST') {
        const data = await body(req)
        const nowMs = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const approver = tier3Verifier.registerApprover({
          deviceId: data.device_id || 'mac-primary',
          publicKeySpkiB64: data.public_key_spki_b64,
          keyLabel: data.key_label || 'Jarvis SEP Touch ID',
          isLoopback: isLoopbackRequest(req),
          nowMs
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          approver
        }
      }

      if (url.pathname === '/jarvis/v1/models' && method === 'GET') {
        const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') || '').toLowerCase())
        return await runtime.getMagpieModelsCatalog({refresh})
      }

      // Jarvis standalone Android native app Tailscale/Relay OTA update metadata & streaming APK download
      if (url.pathname === '/jarvis/v1/app/update' && method === 'GET') {
        const update = publicJarvisAndroidUpdate({
          hubRoot: runtime.rootDir,
          apkDir: runtime.jarvisApkDir || runtime.cfg?.jarvisApkDir || null
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          update
        }
      }

      if (url.pathname === '/jarvis/v1/app/apk' && isRead) {
        const rel = resolveJarvisAndroidRelease({
          hubRoot: runtime.rootDir,
          apkDir: runtime.jarvisApkDir || runtime.cfg?.jarvisApkDir || null
        })
        if (!rel) {
          sendError(res, 404, 'APK_NOT_FOUND', '当前尚未生成可用的 Jarvis 安卓安装包', {category: 'validation'})
        }
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': String(rel.size_bytes),
          'Content-Disposition': `attachment; filename="${rel.file_name}"`,
          'X-APK-App-Id': rel.app_id,
          'X-APK-Version-Code': String(rel.version_code),
          'X-APK-Version-Name': rel.version_name,
          'X-APK-SHA256': rel.sha256,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
        })
        if (method === 'HEAD') {
          res.end()
          return JARVIS_STREAMED
        }
        await new Promise((resolve, reject) => {
          const stream = fs.createReadStream(rel.apk_path)
          stream.on('error', reject)
          res.on('close', () => {
            stream.destroy()
            resolve()
          })
          stream.on('end', resolve)
          stream.pipe(res)
        })
        return JARVIS_STREAMED
      }

      // Same-origin SSRF-guarded external image proxy for Web Dashboard CSP (`img-src 'self' data: blob:`)
      // and anti-hotlink Referer stripping.
      if (url.pathname === '/jarvis/v1/image-proxy' && isRead) {
        const targetRaw = (url.searchParams.get('url') || '').trim()
        if (!targetRaw) {
          sendError(res, 400, 'MISSING_IMAGE_PROXY_URL', '缺少图片 url 参数', {category: 'validation'})
        }
        const fetchFn = runtime.fetchImpl || fetch
        const lookupFn = runtime.dnsLookupImpl || dns.promises.lookup
        const allowLoopbackForTest = Boolean(runtime.allowLoopbackMediaForTest)

        let currentUrlObj = await assertSafePublicImageUrl(targetRaw, {allowLoopbackForTest, lookupFn})
        let upstreamRes = null
        const maxRedirects = 3
        for (let hop = 0; hop <= maxRedirects; hop++) {
          try {
            upstreamRes = await fetchFn(currentUrlObj.toString(), {
              method: 'GET',
              redirect: 'manual',
              signal: AbortSignal.timeout(12_000),
              headers: {
                Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
              }
            })
          } catch (fetchErr) {
            sendError(res, 502, 'IMAGE_PROXY_UPSTREAM_UNREACHABLE', `拉取远程图片失败: ${fetchErr?.message || 'network error'}`, {category: 'executor'})
          }
          const st = Number(upstreamRes?.status || 0)
          if ([301, 302, 303, 307, 308].includes(st)) {
            if (hop === maxRedirects) {
              sendError(res, 502, 'IMAGE_PROXY_TOO_MANY_REDIRECTS', '远程图片重定向次数超限', {category: 'validation'})
            }
            const loc = upstreamRes.headers?.get?.('location') || ''
            if (!loc) {
              sendError(res, 502, 'IMAGE_PROXY_INVALID_REDIRECT', '远程图片重定向缺少 Location', {category: 'validation'})
            }
            let resolvedNext
            try {
              resolvedNext = new URL(loc, currentUrlObj).toString()
            } catch {
              sendError(res, 400, 'INVALID_IMAGE_PROXY_URL', '图片重定向目标 URL 无效', {category: 'validation'})
            }
            currentUrlObj = await assertSafePublicImageUrl(resolvedNext, {allowLoopbackForTest, lookupFn})
            continue
          }
          break
        }

        if (!upstreamRes || !upstreamRes.ok) {
          const st = Number(upstreamRes?.status || 502)
          sendError(res, st >= 400 && st < 600 ? st : 502, 'IMAGE_PROXY_UPSTREAM_HTTP_ERROR', `远程图片返回 HTTP ${st}`, {category: 'executor'})
        }

        const declaredLength = Number(upstreamRes.headers?.get?.('content-length') || 0)
        if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_PROXY_BYTES) {
          sendError(res, 413, 'IMAGE_PROXY_TOO_LARGE', '远程图片体积超过 15 MB 上限', {category: 'validation'})
        }

        let imgBuf
        if (upstreamRes.body && typeof upstreamRes.body.getReader === 'function') {
          const reader = upstreamRes.body.getReader()
          const chunks = []
          let total = 0
          try {
            while (true) {
              const {done, value} = await reader.read()
              if (done) break
              const chunk = Buffer.from(value)
              total += chunk.length
              if (total > MAX_IMAGE_PROXY_BYTES) {
                try { await reader.cancel() } catch {}
                sendError(res, 413, 'IMAGE_PROXY_TOO_LARGE', '远程图片体积超过 15 MB 上限', {category: 'validation'})
              }
              chunks.push(chunk)
            }
          } finally {
            try { reader.releaseLock() } catch {}
          }
          imgBuf = Buffer.concat(chunks)
        } else if (typeof upstreamRes.arrayBuffer === 'function') {
          const ab = await upstreamRes.arrayBuffer()
          if (ab.byteLength > MAX_IMAGE_PROXY_BYTES) {
            sendError(res, 413, 'IMAGE_PROXY_TOO_LARGE', '远程图片体积超过 15 MB 上限', {category: 'validation'})
          }
          imgBuf = Buffer.from(ab)
        } else {
          const txt = await upstreamRes.text()
          imgBuf = Buffer.from(txt, 'binary')
          if (imgBuf.length > MAX_IMAGE_PROXY_BYTES) {
            sendError(res, 413, 'IMAGE_PROXY_TOO_LARGE', '远程图片体积超过 15 MB 上限', {category: 'validation'})
          }
        }

        const safeMime = sniffImageMime(imgBuf, upstreamRes.headers?.get?.('content-type') || '')
        if (!safeMime) {
          sendError(res, 415, 'IMAGE_PROXY_UNSUPPORTED_MEDIA_TYPE', '目标响应不是有效图片格式', {category: 'validation'})
        }

        res.writeHead(200, {
          'Content-Type': safeMime,
          'Content-Length': String(imgBuf.length),
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': IMAGE_PROXY_SVG_CSP,
          [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
        })
        if (method === 'HEAD') res.end()
        else res.end(imgBuf)
        return JARVIS_STREAMED
      }

      if (url.pathname === '/jarvis/v1/custody' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...custodyGraph.getSnapshot()
        }
      }

      if (url.pathname === '/jarvis/v1/state' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 30
        const state = service.getState({limit})
        if (runtime.hubHistorySync) {
          state.hub_conversation_links = runtime.hubHistorySync.getConversationLinksMap()
        }
        return state
      }

      if (url.pathname === '/jarvis/v1/conversations' && method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 60
        const links = runtime.hubHistorySync ? runtime.hubHistorySync.getConversationLinksMap() : {}
        return service.getCompactConversations({limit, hubConversationLinks: links})
      }

      const convDetailMatch = url.pathname.match(/^\/jarvis\/v1\/conversations\/([^/]+)$/)
      if (convDetailMatch && method === 'GET') {
        const convId = decodeURIComponent(convDetailMatch[1])
        const links = runtime.hubHistorySync ? runtime.hubHistorySync.getConversationLinksMap() : {}
        return service.getConversationDetail(convId, {limit: 100, hubConversationLinks: links})
      }

      if (url.pathname === '/jarvis/v1/tasks' && method === 'GET') {
        const status = url.searchParams.get('status') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          seq: jarvisLedger.currentSeq(),
          tasks: jarvisLedger.listTasks({status, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/tasks' && method === 'POST') {
        const data = await body(req)
        const baseActionParams = data.action_params && typeof data.action_params === 'object' ? {...data.action_params} : {}
        if (data.memory_scope !== undefined) baseActionParams.memory_scope = data.memory_scope
        if (data.memory_scopes !== undefined) baseActionParams.memory_scopes = data.memory_scopes
        if (data.memory_tags !== undefined) baseActionParams.memory_tags = data.memory_tags
        if (data.memory_budget_bytes !== undefined) baseActionParams.memory_budget_bytes = data.memory_budget_bytes
        if (data.memory_injection_enabled !== undefined) baseActionParams.memory_injection_enabled = data.memory_injection_enabled
        const requestedModel = data.model ?? data.preferred_model ?? data.model_id ?? baseActionParams.model ?? baseActionParams.preferred_model ?? baseActionParams.model_id ?? null
        if (requestedModel !== null && requestedModel !== undefined && String(requestedModel).trim()) {
          baseActionParams.model = String(requestedModel).trim()
          baseActionParams.preferred_model = String(requestedModel).trim()
        }
        const resObj = await service.submitTask({
          prompt: data.prompt ?? data.original_prompt,
          sourceSurface: data.source_surface || 'mac',
          contextMeta: data.context_meta || null,
          attachments: Array.isArray(data.attachments) ? data.attachments : [],
          manualExecutor: data.manual_executor || null,
          preferredModel: requestedModel,
          idempotencyKey: data.idempotency_key || null,
          conversationId: data.conversation_id || data.external_conversation_id || null,
          actionParams: baseActionParams,
          executeImmediately: data.execute_immediately !== false,
          asyncExecution: data.async_execution === true
        })
        const memoryContext = memoryStore?.getTaskInjectionMeta?.(resObj.task?.task_id) || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          deduplicated: Boolean(resObj.deduplicated),
          task: resObj.task,
          ...(resObj.decision_applied ? {decision_applied: resObj.decision_applied} : {}),
          ...(resObj.converted_from_standing !== undefined ? {converted_from_standing: Boolean(resObj.converted_from_standing)} : {}),
          ...(resObj.grant !== undefined ? {grant: resObj.grant} : {}),
          ...(resObj.conversation_ready !== undefined ? {conversation_ready: resObj.conversation_ready} : {}),
          ...(memoryContext ? {memory_context: memoryContext} : {})
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Unified Local-First Memory / Context Layer (/jarvis/v1/memories*)
      // JBUG-28 fixed: read-only GETs default to autoPurge/purgeExpired=false (0 SQLite writes),
      // and all audit actors resolve dynamically via resolveActor(req, 'owner')!
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/memories' && method === 'GET') {
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const tag = url.searchParams.get('tag') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryStore.list({scope, scopes, kind, tag, limit, actor: resolveActor(req, 'reader')})
        }
      }

      if ((url.pathname === '/jarvis/v1/memories' || url.pathname === '/jarvis/v1/memories/remember') && method === 'POST') {
        const data = await body(req)
        const memory = memoryStore.remember({
          content: data.content,
          kind: data.kind ?? data.type,
          tags: data.tags,
          scope: data.scope,
          source: data.source,
          expiresAt: data.expires_at ?? data.expiresAt,
          ttlSeconds: data.ttl_seconds ?? data.ttlSeconds,
          actor: resolveActor(req, 'owner')
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          memory
        }
      }

      if ((url.pathname === '/jarvis/v1/memories/search' || url.pathname === '/jarvis/v1/memories/recall') && method === 'GET') {
        const q = url.searchParams.get('q') ?? url.searchParams.get('query') ?? ''
        const rawTags = url.searchParams.get('tags') || url.searchParams.get('tag') || ''
        const tags = rawTags ? rawTags.split(',').map(s => s.trim()).filter(Boolean) : []
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const limit = Number(url.searchParams.get('limit')) || 20
        const budgetRaw = url.searchParams.get('budget_bytes') ?? url.searchParams.get('max_bytes')
        const budgetBytes = budgetRaw !== null && budgetRaw !== '' ? Number(budgetRaw) : null
        const strictSecretCheck = ['1', 'true', 'yes'].includes(String(url.searchParams.get('strict_secret_check') || '').toLowerCase())
        const includeStandingPreferences = ['1', 'true', 'yes'].includes(String(url.searchParams.get('include_standing_preferences') || '').toLowerCase())
        const autoPurgeParam = url.searchParams.get('auto_purge') ?? url.searchParams.get('purge_expired')
        const purgeExpired = autoPurgeParam === null ? false : ['1', 'true', 'yes'].includes(String(autoPurgeParam).toLowerCase())
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryStore.recall({
            query: q,
            tags,
            scope,
            scopes,
            kind,
            limit,
            budgetBytes,
            strictSecretCheck,
            purgeExpired,
            includeStandingPreferences,
            actor: resolveActor(req, 'reader')
          })
        }
      }

      if (url.pathname === '/jarvis/v1/memories/stats' && method === 'GET') {
        return memoryStore.stats()
      }

      if (url.pathname === '/jarvis/v1/memories/audit' && method === 'GET') {
        const action = url.searchParams.get('action') || null
        const scope = url.searchParams.get('scope') || null
        const memoryId = url.searchParams.get('memory_id') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          events: memoryStore.listAudit({action, scope, memoryId, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/memories/forget' && method === 'POST') {
        const data = await body(req)
        const out = memoryStore.forget({
          id: data.id ?? null,
          ids: Array.isArray(data.ids) ? data.ids : null,
          scope: data.scope ?? null,
          reason: data.reason || 'explicit_forget',
          actor: resolveActor(req, 'owner')
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/memories/purge-expired' && method === 'POST') {
        const out = memoryStore.purgeExpired({actor: resolveActor(req, 'owner')})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/memories/import-standing' && method === 'POST') {
        const data = await body(req)
        const out = memoryStore.importStandingUserMemories({
          sources: Array.isArray(data.sources) ? data.sources : null,
          actor: resolveActor(req, 'owner')
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Candidate Memory Confirmation Queue (/jarvis/v1/memories/candidates*)
      // JBUG-28 fixed: GET defaults to autoPurge: false (0 SQLite writes on GET)
      // ─────────────────────────────────────────────────────────────────────
      if ((url.pathname === '/jarvis/v1/memories/candidates/summary' || url.pathname === '/jarvis/v1/memories/candidates/stats') && method === 'GET') {
        const autoPurgeParam = url.searchParams.get('auto_purge')
        const autoPurge = autoPurgeParam === null ? false : ['1', 'true', 'yes'].includes(String(autoPurgeParam).toLowerCase())
        return memoryCandidateStore.summary({autoPurge})
      }

      if (url.pathname === '/jarvis/v1/memories/candidates/audit' && method === 'GET') {
        const action = url.searchParams.get('action') || null
        const scope = url.searchParams.get('scope') || null
        const candidateId = url.searchParams.get('candidate_id') || null
        const memoryId = url.searchParams.get('memory_id') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          local_only: true,
          no_plaintext: true,
          events: memoryCandidateStore.listAudit({action, scope, candidateId, memoryId, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/memories/candidates/purge-expired' && method === 'POST') {
        const out = memoryCandidateStore.purgeExpired({actor: resolveActor(req, 'owner')})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/memories/candidates' && method === 'GET') {
        const scope = url.searchParams.get('scope') || null
        const scopes = url.searchParams.get('scopes') || null
        const kind = url.searchParams.get('kind') || url.searchParams.get('type') || null
        const tag = url.searchParams.get('tag') || null
        const similarityStatus = url.searchParams.get('similarity_status') || null
        const limit = Number(url.searchParams.get('limit')) || 50
        const autoPurgeParam = url.searchParams.get('auto_purge')
        const autoPurge = autoPurgeParam === null ? false : ['1', 'true', 'yes'].includes(String(autoPurgeParam).toLowerCase())
        const includeContent = Boolean(execAuthorized(req))
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...memoryCandidateStore.list({
            scope,
            scopes,
            kind,
            tag,
            similarityStatus,
            limit,
            includeContent,
            autoPurge,
            actor: includeContent ? resolveActor(req, 'owner') : 'readonly'
          })
        }
      }

      if ((url.pathname === '/jarvis/v1/memories/candidates' || url.pathname === '/jarvis/v1/memories/candidates/propose') && method === 'POST') {
        const data = await body(req)
        const actor = resolveActor(req, 'owner')
        const candidate = memoryCandidateStore.propose({
          content: data.content,
          kind: data.kind ?? data.type,
          tags: data.tags,
          scope: data.scope,
          source: data.source ?? 'agent',
          proposedBy: data.proposed_by ?? data.proposedBy ?? actor,
          taintLevel: data.taint_level ?? data.taintLevel ?? null,
          suggestedExpiresAt: data.suggested_expires_at ?? data.suggestedExpiresAt ?? data.expires_at ?? data.expiresAt,
          suggestedTtlSeconds: data.suggested_ttl_seconds ?? data.suggestedTtlSeconds ?? data.ttl_seconds ?? data.ttlSeconds,
          queueTtlSeconds: data.queue_ttl_seconds ?? data.queueTtlSeconds,
          actor
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          candidate
        }
      }

      const candidateActionMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/candidates\/([^/]+)\/(confirm|reject)$/)
      if (candidateActionMatch && method === 'POST') {
        const candidateId = decodeURIComponent(candidateActionMatch[1])
        const action = candidateActionMatch[2]
        const data = await body(req)
        const actor = resolveActor(req, 'owner')
        if (action === 'confirm') {
          const out = memoryCandidateStore.confirm(candidateId, {
            actor,
            kind: data.kind ?? data.type,
            tags: data.tags,
            scope: data.scope,
            expiresAt: data.expires_at ?? data.expiresAt,
            ttlSeconds: data.ttl_seconds ?? data.ttlSeconds
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...out
          }
        }
        const out = memoryCandidateStore.reject(candidateId, {
          actor,
          reasonCode: data.reason_code ?? data.reason ?? 'explicit_reject'
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      const candidateItemMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/candidates\/([^/]+)$/)
      if (candidateItemMatch) {
        const candidateId = decodeURIComponent(candidateItemMatch[1])
        if (method === 'GET') {
          const includeContent = Boolean(execAuthorized(req))
          const candidate = memoryCandidateStore.getById(candidateId, {
            includeContent,
            autoPurge: false,
            actor: includeContent ? resolveActor(req, 'owner') : 'readonly'
          })
          if (!candidate) sendError(res, 404, 'MEMORY_CANDIDATE_NOT_FOUND', `候选记忆不存在或已处理: ${candidateId}`, {category: 'validation'})
          return {contract_version: JARVIS_CONTRACT_VERSION, candidate}
        }
        if (method === 'DELETE') {
          const out = memoryCandidateStore.reject(candidateId, {
            actor: resolveActor(req, 'owner'),
            reasonCode: 'explicit_delete'
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }
      }

      if (url.pathname === '/jarvis/v1/memories/preferences') {
        const effHome = runtime.homeDir || undefined
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        if (method === 'GET') {
          const category = url.searchParams.get('category') || null
          const scope = url.searchParams.get('scope') || 'global'
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...memoryStore.getPreferences({
              category,
              scope,
              ...(effHome ? {homeDir: effHome} : {}),
              nowMs: currentNow
            })
          }
        }
        if (method === 'POST') {
          const data = await body(req)
          const saved = memoryStore.saveVerifiedPreference({
            key: data.key ?? null,
            value: data.value ?? null,
            category: data.category ?? null,
            directory: data.directory ?? data.path ?? null,
            tags: Array.isArray(data.tags) ? data.tags : [],
            scope: data.scope || 'global',
            ...(effHome ? {homeDir: effHome} : {}),
            actor: resolveActor(req, 'owner'),
            nowMs: currentNow
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...saved
          }
        }
      }

      const memoryItemMatch = url.pathname.match(/^\/jarvis\/v1\/memories\/([^/]+)$/)
      if (memoryItemMatch) {
        const memoryId = decodeURIComponent(memoryItemMatch[1])
        if (method === 'GET') {
          const memory = memoryStore.getById(memoryId, {actor: resolveActor(req, 'reader')})
          if (!memory) sendError(res, 404, 'MEMORY_NOT_FOUND', `记忆不存在或已过期: ${memoryId}`, {category: 'validation'})
          return {contract_version: JARVIS_CONTRACT_VERSION, memory}
        }
        if (method === 'DELETE') {
          const out = memoryStore.forget({id: memoryId, reason: 'explicit_delete', actor: resolveActor(req, 'owner')})
          if (out.deleted_count === 0) {
            sendError(res, 404, 'MEMORY_NOT_FOUND', `记忆不存在: ${memoryId}`, {category: 'validation'})
          }
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Local Sanitized Turn Telemetry (/jarvis/v1/telemetry*)
      // ─────────────────────────────────────────────────────────────────────
      if ((url.pathname === '/jarvis/v1/telemetry/summary' || url.pathname === '/jarvis/v1/telemetry/aggregate') && method === 'GET') {
        const rawWindow = url.searchParams.get('window') ?? url.searchParams.get('window_ms')
        const windowMs = rawWindow !== null ? parseTelemetryWindowMs(rawWindow) : 24 * 3600 * 1000
        const sinceRaw = url.searchParams.get('since')
        const untilRaw = url.searchParams.get('until')
        const sinceMs = sinceRaw ? (Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : Date.parse(sinceRaw)) : null
        const untilMs = untilRaw ? (Number.isFinite(Number(untilRaw)) ? Number(untilRaw) : Date.parse(untilRaw)) : null
        const routeCategory = url.searchParams.get('route_category') || url.searchParams.get('route') || null
        const lane = url.searchParams.get('lane') || null
        const executorId = url.searchParams.get('executor_id') || url.searchParams.get('agent') || null
        return telemetryStore.aggregate({
          windowMs,
          sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
          untilMs: Number.isFinite(untilMs) ? untilMs : null,
          routeCategory,
          lane,
          executorId
        })
      }

      if ((url.pathname === '/jarvis/v1/telemetry/turns' || url.pathname === '/jarvis/v1/telemetry') && method === 'GET') {
        const rawWindow = url.searchParams.get('window') ?? url.searchParams.get('window_ms')
        const windowMs = rawWindow !== null ? parseTelemetryWindowMs(rawWindow) : null
        const sinceRaw = url.searchParams.get('since')
        const untilRaw = url.searchParams.get('until')
        const sinceMs = sinceRaw ? (Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : Date.parse(sinceRaw)) : null
        const untilMs = untilRaw ? (Number.isFinite(Number(untilRaw)) ? Number(untilRaw) : Date.parse(untilRaw)) : null
        const routeCategory = url.searchParams.get('route_category') || url.searchParams.get('route') || null
        const lane = url.searchParams.get('lane') || null
        const executorId = url.searchParams.get('executor_id') || url.searchParams.get('agent') || null
        const outcome = url.searchParams.get('outcome') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          local_only: true,
          no_plaintext: true,
          turns: telemetryStore.listTurns({
            windowMs,
            sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
            untilMs: Number.isFinite(untilMs) ? untilMs : null,
            routeCategory,
            lane,
            executorId,
            outcome,
            limit
          })
        }
      }

      if (url.pathname === '/jarvis/v1/telemetry/stats' && method === 'GET') {
        return telemetryStore.getStats()
      }

      if (url.pathname === '/jarvis/v1/telemetry/prune' && method === 'POST') {
        const data = await body(req)
        const out = telemetryStore.prune({
          retentionDays: data.retention_days ?? data.retentionDays ?? null,
          maxRows: data.max_rows ?? data.maxRows ?? null
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Unified Read-Only Decision Inbox (/jarvis/v1/decision-inbox)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/decision-inbox') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendError(
            res,
            405,
            'DECISION_INBOX_READ_ONLY',
            '统一决策收件箱严格只读且绝不自动执行决策；请显式调用各事项 minimal_actions 指定的既有端点',
            {category: 'validation'}
          )
        }
        const isExec = Boolean(execAuthorized(req))
        const isSameOrigin = Boolean(sameOriginWrite(req))
        const plaintextAllowed = isExec && isSameOrigin
        const reqPlaintextParam = url.searchParams.get('include_plaintext')
        const optOutPlaintext = reqPlaintextParam !== null && ['0', 'false', 'no'].includes(String(reqPlaintextParam).toLowerCase())
        const includePlaintext = plaintextAllowed && !optOutPlaintext
        const accessMode = plaintextAllowed
          ? (optOutPlaintext ? 'exec_same_origin_opt_out' : 'exec_same_origin')
          : (isExec ? 'exec_cross_origin_redacted' : 'readonly')

        const categories = url.searchParams.get('categories') || url.searchParams.get('category') || null
        const effectiveOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('effective_only') || '').toLowerCase())
        const incSupParam = url.searchParams.get('include_superseded')
        const includeSuperseded = effectiveOnly
          ? false
          : (incSupParam === null ? true : !['0', 'false', 'no'].includes(String(incSupParam).toLowerCase()))
        const limit = Number(url.searchParams.get('limit')) || 100
        const fresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('fresh') || '').toLowerCase())

        let taskViews = null
        let anomalyDigestSnapshot = null
        let backlogThresholds = null
        if (typeof runtime.collectDecisionInboxInputs === 'function') {
          const collected = await runtime.collectDecisionInboxInputs({fresh})
          if (collected && typeof collected === 'object') {
            if (Array.isArray(collected.taskViews)) taskViews = collected.taskViews
            if (collected.anomalyDigestSnapshot) anomalyDigestSnapshot = collected.anomalyDigestSnapshot
            if (collected.backlogThresholds) backlogThresholds = collected.backlogThresholds
          }
        }

        const includeButler = ['1', 'true', 'yes'].includes(String(url.searchParams.get('include_butler') || '').toLowerCase())
        const inboxPayload = await buildDecisionInbox({
          memoryCandidateStore,
          hubLedger: runtime.hubLedger || null,
          hubDispatcher: runtime.hubDispatcher || null,
          taskViews,
          anomalyDigest: runtime.anomalyDigest || null,
          anomalyDigestSnapshot,
          ...(includeButler
            ? {
                jarvisPendingApprovals: jarvisLedger.listTasks({status: 'awaiting_confirmation', limit: 50}),
                butlerDecisions: runtime.butlerDaemon ? runtime.butlerDaemon.listDecisions({status: 'pending', limit: 50}) : []
              }
            : {}),
          includePlaintext,
          accessMode,
          includeSuperseded,
          categories,
          limit,
          fresh,
          nowMs: typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now(),
          redactFn: typeof runtime.redactText === 'function' ? runtime.redactText : null,
          gitInspector: runtime.gitInspector || null,
          backlogThresholds
        })

        const rawSecrets = [jarvisLedger.cfg?.token, jarvisLedger.cfg?.readOnlyToken, jarvisLedger.cfg?.dotToken].filter(
          v => typeof v === 'string' && v.length >= 8
        )
        if (rawSecrets.length > 0) {
          const serialized = JSON.stringify(inboxPayload)
          if (rawSecrets.some(secret => serialized.includes(secret))) {
            sendError(res, 503, 'DECISION_INBOX_REDACTION_FAILED', '决策收件箱未通过凭据脱敏校验', {category: 'unknown'})
          }
        }
        return inboxPayload
      }

      // ─────────────────────────────────────────────────────────────────────
      // Alice 3-Tier + High-Risk TTL Permission Grants (/jarvis/v1/permissions/*)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/permissions/grants' && method === 'GET') {
        const includeExpired = ['1', 'true', 'yes'].includes(String(url.searchParams.get('include_expired') || '').toLowerCase())
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const items = jarvisLedger.listPermissionGrants({
          includeExpired,
          readOnly: !execAuthorized(req),
          nowMs: currentNow
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          count: items.length,
          items,
          grants: items
        }
      }

      const grantItemMatch = url.pathname.match(/^\/jarvis\/v1\/permissions\/grants\/([^/]+)(?:\/(revoke))?$/)
      if (grantItemMatch && (method === 'DELETE' || (method === 'POST' && grantItemMatch[2] === 'revoke'))) {
        const grantId = decodeURIComponent(grantItemMatch[1])
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const out = jarvisLedger.revokePermissionGrant(grantId, {
          revokedBy: resolveActor(req, 'owner'),
          nowMs: currentNow
        })
        if (!out.revoked) {
          sendError(res, 404, 'PERMISSION_GRANT_NOT_FOUND', `长期/时效授权不存在或已失效: ${grantId}`, {category: 'validation'})
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...out
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Browser Controller Direct Endpoint (/jarvis/v1/browser/control)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/browser/control' && method === 'POST') {
        const data = await body(req)
        if (!runtime.coreTools) {
          sendError(res, 503, 'BROWSER_CONTROLLER_UNAVAILABLE', '浏览器操控组件未启用', {category: 'unknown'})
        }
        const conversationId = data.conversation_id || null
        const classification = runtime.browserController.classifyAction(data, {sessionId: conversationId || 'default'})
        if (!classification.requires_confirmation) {
          const executed = await runtime.coreTools.runOrStageBrowserControl(data, {
            conversationId
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...executed
          }
        }
        // Check if active standing/TTL grant already covers this browser action
        const probeTaskId = `probe-${randomBytes(6).toString('hex')}`
        let probeOut
        try {
          probeOut = await runtime.coreTools.runOrStageBrowserControl(data, {
            taskId: probeTaskId,
            conversationId
          })
          if (!probeOut.requires_confirmation) {
            return {
              contract_version: JARVIS_CONTRACT_VERSION,
              ...probeOut
            }
          }
        } finally {
          runtime.coreTools._stagedJobs.delete(probeTaskId)
        }

        // Stage a formal Jarvis task in awaiting_confirmation so /approve immediately resumes & runs it!
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const taskPrompt = data.prompt || `浏览器操控 (${classification.action}): ${classification.url}`
        const {task: createdTask} = jarvisLedger.createTask({
          prompt: taskPrompt,
          sourceSurface: data.source_surface || 'mac',
          externalConversationId: conversationId,
          nowMs: currentNow
        })
        const staged = await runtime.coreTools.runOrStageBrowserControl(data, {
          taskId: createdTask.task_id,
          stepId: 'step-browser-1',
          conversationId
        })
        const browserRoute = await runtime.router.route({
          prompt: taskPrompt,
          manualExecutor: 'mac-local-executor'
        })
        const routedTask = jarvisLedger.transitionTask(createdTask.task_id, {
          toStatus: 'routed',
          routingDecision: browserRoute.routing_decision,
          executorRef: browserRoute.executor_ref,
          progressStep: '正在准备浏览器操作审批…',
          progressPercent: 25,
          nowMs: currentNow
        })
        const runningTask = jarvisLedger.transitionTask(routedTask.task_id, {
          toStatus: 'running',
          progressStep: '等待浏览器操作审批…',
          progressPercent: 40,
          nowMs: currentNow
        })
        const actionScope = {
          capability_id: 'browser.control',
          targets: staged.targets,
          summary: staged.summary,
          irreversible: false,
          estimated_cost_usd: 0
        }
        const pending = jarvisLedger.createPendingConfirmation({
          taskId: runningTask.task_id,
          stepId: staged.step_id,
          riskLevel: 'L2',
          targetDeviceId: 'mac-primary',
          actionScope,
          confirmationId: staged.confirmation_id,
          expiresAt: staged.expires_at,
          expiresAtMs: staged.expires_at_ms,
          nowMs: currentNow
        })
        service._setPendingActionParams(runningTask.task_id, {
          capabilityId: 'browser.control',
          actionKind: staged.action_kind,
          matterScopeKey: staged.matter_scope_key,
          isSpecialHighRisk: Boolean(staged.is_special_high_risk),
          url: classification.url,
          executorId: 'mac-local-executor',
          args: {job_spec: staged.job_spec},
          actionScope
        })
        const waitingTask = jarvisLedger.transitionTask(runningTask.task_id, {
          toStatus: 'awaiting_confirmation',
          pendingConfirmation: pending,
          structuredCards: [staged.card],
          progressStep: '等待主人批准浏览器操作（批准即刻执行）',
          progressPercent: 50,
          timelineSummary: staged.summary,
          nowMs: currentNow
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          requires_confirmation: true,
          task: waitingTask,
          card: staged.card
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Local MLX Voice Cloning TTS Endpoints (/jarvis/v1/tts/*)
      // Zero-cloud Apple Silicon MLX voice cloning with 180s idle auto-shutdown
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/tts/status' && method === 'GET') {
        const svc = runtime.localTtsService
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...(svc ? svc.getStatus() : {ok: true, available: false, engine: 'system'})
        }
      }

      if (url.pathname === '/jarvis/v1/tts/speak' && method === 'POST') {
        const svc = runtime.localTtsService
        if (!svc) {
          sendError(res, 503, 'LOCAL_TTS_UNAVAILABLE', '本地语音合成服务未初始化', {category: 'internal'})
        }
        const data = await body(req)
        const ac = new AbortController()
        const onReqClose = () => {
          if (!res.writableEnded) ac.abort()
        }
        req.once?.('close', onReqClose)
        try {
          const out = await svc.synthesize({
            text: data?.text,
            style: data?.style || null,
            voicePack: data?.voice_pack || null,
            signal: ac.signal
          })
          res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': String(out.wavBuffer.length),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Jarvis-TTS-Engine': out.engine,
            'X-Jarvis-TTS-Style': out.style,
            'X-Jarvis-TTS-Voice-Pack': out.voicePack,
            'X-Jarvis-TTS-Duration-Ms': String(out.durationMs),
            'X-Jarvis-TTS-Gen-Ms': String(out.generationMs),
            'X-Jarvis-TTS-Cached': out.cached ? '1' : '0',
            [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
          })
          res.end(out.wavBuffer)
          return JARVIS_STREAMED
        } catch (err) {
          if (ac.signal.aborted || err?.code === 'TTS_ABORTED') {
            if (!res.headersSent) res.writeHead(499)
            if (!res.writableEnded) res.end()
            return JARVIS_STREAMED
          }
          sendError(
            res,
            Number(err?.status) || 503,
            err?.code || 'LOCAL_TTS_FAILED',
            err?.message || '本地语音合成失败',
            {category: Number(err?.status) === 400 ? 'validation' : 'executor'}
          )
        } finally {
          req.off?.('close', onReqClose)
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Personal Hot-Reload Policy Endpoints (/jarvis/v1/policy)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/policy' && method === 'GET') {
        const store = runtime.personalPolicyStore
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          policy: store ? store.getPolicy({forceReload: true}) : null,
          quiet_hour_active: store ? store.isQuietHourNow() : false
        }
      }

      if (url.pathname === '/jarvis/v1/policy' && method === 'POST') {
        const data = await body(req)
        const store = runtime.personalPolicyStore
        if (!store) {
          sendError(res, 503, 'PERSONAL_POLICY_UNAVAILABLE', '个人策略存储未初始化', {category: 'internal'})
        }
        const patch = data?.policy && typeof data.policy === 'object' ? data.policy : data
        const saved = store.savePolicy(patch)
        if (patch && typeof patch === 'object' && patch.quota_alerts && typeof runtime.butlerDaemon?.syncQuotaAlertsWithPolicy === 'function') {
          try {
            runtime.butlerDaemon.syncQuotaAlertsWithPolicy({emitEnabledNow: true})
          } catch {}
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...saved
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Decoupled Idle Quota Harvester Endpoints (/jarvis/v1/harvester/*)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/harvester/status' && method === 'GET') {
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const quotaEval = runtime.butlerDaemon?.evaluateQuotas?.({nowMs: currentNow, emitAlerts: false}) || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...runtime.harvester.getStatus({quotaEval, nowMs: currentNow})
        }
      }

      if (url.pathname === '/jarvis/v1/harvester/run' && method === 'POST') {
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const quotaEval = runtime.butlerDaemon?.evaluateQuotas?.({nowMs: currentNow, emitAlerts: false}) || null
        const out = await runtime.harvester.evaluateAndHarvest({
          quotaEval,
          dryRun: data.dry_run === true,
          force: data.force === true,
          pluginIds: Array.isArray(data.plugin_ids) ? data.plugin_ids : null,
          nowMs: currentNow
        })
        return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
      }

      if (url.pathname === '/jarvis/v1/harvester/run-random' && method === 'POST') {
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const quotaEval = runtime.butlerDaemon?.evaluateQuotas?.({nowMs: currentNow, emitAlerts: false}) || null
        const out = await runtime.harvester.runRandomOne({
          quotaEval,
          includeDisabled: data.include_disabled === true,
          preferUnrunToday: data.prefer_unrun_today !== false,
          nowMs: currentNow
        })
        return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
      }

      if (url.pathname === '/jarvis/v1/harvester/digest' && method === 'GET') {
        const dateKey = url.searchParams.get('date') || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          digest: runtime.harvester.getMorningDigest(dateKey)
        }
      }

      if (url.pathname === '/jarvis/v1/harvester/leaderboard' && method === 'GET') {
        const dateKey = url.searchParams.get('date') || null
        const limit = Number(url.searchParams.get('limit')) || 20
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...runtime.harvester.getModelLeaderboard({dateKey, limit})
        }
      }

      if (url.pathname === '/jarvis/v1/harvester/runs' && method === 'GET') {
        const dateKey = url.searchParams.get('date') || null
        const limit = Number(url.searchParams.get('limit')) || 30
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          runs: runtime.harvester.listRuns({dateKey, limit})
        }
      }

      // ─────────────────────────────────────────────────────────────────────
      // Chief Local Butler Daemon Endpoints (/jarvis/v1/butler/*)
      // ─────────────────────────────────────────────────────────────────────
      if (url.pathname === '/jarvis/v1/butler/status' && method === 'GET') {
        const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') || '').toLowerCase())
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const status = await runtime.butlerDaemon.getStatus({nowMs: currentNow, refreshHarnesses: refresh})
        return {
          ...status,
          browser_driver: runtime.browserController?.getDriverStatus?.() || null
        }
      }

      if (url.pathname === '/jarvis/v1/butler/tick' && method === 'POST') {
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...(await runtime.butlerDaemon.tick({nowMs: currentNow}))
        }
      }

      if (url.pathname === '/jarvis/v1/butler/alerts' && method === 'GET') {
        const unacknowledgedOnly = ['1', 'true', 'yes'].includes(
          String(url.searchParams.get('unacked') ?? url.searchParams.get('unacknowledged_only') ?? '').toLowerCase()
        )
        const limit = Number(url.searchParams.get('limit')) || 50
        const items = runtime.butlerDaemon.listAlerts({unacknowledgedOnly, limit})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          count: items.length,
          items,
          alerts: items
        }
      }

      if (url.pathname === '/jarvis/v1/butler/alerts/cleanup' && method === 'POST') {
        const data = await body(req).catch(() => ({}))
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const purgeHours = Number.isFinite(Number(data?.purge_acked_older_than_hours))
          ? Number(data.purge_acked_older_than_hours)
          : 0
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...runtime.butlerDaemon.cleanupLegacyAlertBacklog({
            nowMs: currentNow,
            purgeAcknowledgedOlderThanHours: purgeHours
          })
        }
      }

      if (url.pathname === '/jarvis/v1/butler/alerts/test-push' && method === 'POST') {
        const data = await body(req).catch(() => ({}))
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const title = String(data?.title || '推送通道连通性实机验证').slice(0, 120)
        const summary = String(data?.summary || '这是一条受控测试紧急告警，用于端到端验证 Jarvis 悬浮窗、系统通知与外推回执。').slice(0, 400)
        const alert = runtime.butlerDaemon.emitAlert({
          kind: 'push_channel_test',
          severity: 'critical',
          tier: 'urgent',
          subsystem: 'butler',
          title,
          summary,
          requiresDecision: data?.requires_decision !== false,
          dedupKey: `push_test:${currentNow}`,
          forceExternalPush: true,
          details: {test_push: true},
          nowMs: currentNow
        })
        if (data?.auto_ack === true && alert?.alert_id) {
          runtime.butlerDaemon.acknowledgeAlert(alert.alert_id)
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          alert,
          ws_clients_notified: runtime.ws?.clientCount?.() ?? null,
          push_channels: (await runtime.butlerDaemon.getStatus({nowMs: currentNow})).push_channels
        }
      }

      const alertAckMatch = url.pathname.match(/^\/jarvis\/v1\/butler\/alerts\/([^/]+)\/ack$/)
      if (alertAckMatch && method === 'POST') {
        const alertId = decodeURIComponent(alertAckMatch[1])
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...runtime.butlerDaemon.acknowledgeAlert(alertId)
        }
      }

      if (url.pathname === '/jarvis/v1/butler/watchdog' && method === 'GET') {
        const services = runtime.butlerDaemon.listWatchdogServices()
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          count: services.length,
          services
        }
      }

      if (url.pathname === '/jarvis/v1/butler/watchdog/services' && method === 'POST') {
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const svc = runtime.butlerDaemon.registerWatchdogService({...data, nowMs: currentNow})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          service: svc
        }
      }

      if (url.pathname === '/jarvis/v1/butler/watchdog/tick' && method === 'POST') {
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          ...(await runtime.butlerDaemon.tickWatchdog({nowMs: currentNow}))
        }
      }

      if (url.pathname === '/jarvis/v1/butler/quotas' && method === 'GET') {
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return runtime.butlerDaemon.evaluateQuotas({nowMs: currentNow, emitAlerts: false})
      }

      if (url.pathname === '/jarvis/v1/butler/schedules' && method === 'GET') {
        const status = url.searchParams.get('status') || null
        const items = runtime.butlerDaemon.listSchedules({status})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          count: items.length,
          items,
          schedules: items
        }
      }

      if (url.pathname === '/jarvis/v1/butler/schedules' && method === 'POST') {
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const schedule = runtime.butlerDaemon.addSchedule({...data, nowMs: currentNow})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: true,
          schedule
        }
      }

      const scheduleItemMatch = url.pathname.match(/^\/jarvis\/v1\/butler\/schedules\/([^/]+)$/)
      if (scheduleItemMatch && method === 'DELETE') {
        const scheduleId = decodeURIComponent(scheduleItemMatch[1])
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...runtime.butlerDaemon.removeSchedule(scheduleId)
        }
      }

      if (url.pathname === '/jarvis/v1/butler/calendar' && method === 'GET') {
        const withinHours = Number(url.searchParams.get('within_hours')) || 24
        const prepareUpcoming = ['1', 'true', 'yes'].includes(String(url.searchParams.get('prepare') || '').toLowerCase())
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return await runtime.butlerDaemon.inspectUpcomingCalendar({
          withinHours,
          prepareUpcoming,
          nowMs: currentNow
        })
      }

      if (url.pathname === '/jarvis/v1/butler/assets' && method === 'GET') {
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return runtime.butlerDaemon.getAssetInventory({emitExpiryAlerts: false, nowMs: currentNow})
      }

      if (url.pathname === '/jarvis/v1/butler/assets' && method === 'POST') {
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...runtime.butlerDaemon.upsertAsset({...data, nowMs: currentNow})
        }
      }

      const assetItemMatch = url.pathname.match(/^\/jarvis\/v1\/butler\/assets\/([^/]+)$/)
      if (assetItemMatch && method === 'DELETE') {
        const assetId = decodeURIComponent(assetItemMatch[1])
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...runtime.butlerDaemon.deleteAsset(assetId, {nowMs: currentNow})
        }
      }

      if (url.pathname === '/jarvis/v1/butler/decisions' && method === 'GET') {
        const status = url.searchParams.get('status') || null
        const items = runtime.butlerDaemon.listDecisions({status})
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          count: items.length,
          items,
          decisions: items
        }
      }

      const butlerDecisionMatch = url.pathname.match(/^\/jarvis\/v1\/butler\/decisions\/([^/]+)\/resolve$/)
      if (butlerDecisionMatch && method === 'POST') {
        const decisionId = decodeURIComponent(butlerDecisionMatch[1])
        const data = await body(req)
        const currentNow = typeof runtime.nowFn === 'function' ? runtime.nowFn() : Date.now()
        const out = await runtime.butlerDaemon.resolveDecision(decisionId, {
          ...data,
          nowMs: currentNow
        })
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...out
        }
      }

      if (url.pathname === '/jarvis/v1/quotas' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...quotaGuard.getSnapshot()
        }
      }

      if (url.pathname === '/jarvis/v1/quotas/leaderboard' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          ...quotaGuard.getLeaderboardAndAnomalies()
        }
      }

      if (url.pathname === '/jarvis/v1/assets/health' && method === 'GET') {
        return executors.getAssetsHealth()
      }

      if (url.pathname === '/jarvis/v1/agents/status' && method === 'GET') {
        const refresh = ['1', 'true', 'yes'].includes(String(url.searchParams.get('refresh') || '').toLowerCase())
        if (runtime.agentSessionManager && typeof runtime.agentSessionManager.getStatusSnapshot === 'function') {
          const snap = await runtime.agentSessionManager.getStatusSnapshot({refresh})
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ...snap
          }
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          checked_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          summary_zh: 'DSH：隔离模式 ｜ Codex：隔离模式 ｜ Gemini/Claude：隔离模式',
          channels: {
            dsh: {ready: false, protocol: 'dsh-ws-v1', summary_zh: '隔离模式'},
            codex: {ready: false, protocol: 'codex-app-server-v2', summary_zh: '隔离模式'},
            gemini: {ready: false, protocol: 'antigravity-acp-v1', summary_zh: '隔离模式'},
            claude: {ready: false, protocol: 'antigravity-acp-v1', summary_zh: '隔离模式'},
            magpie: {ready: false, protocol: 'magpie-http-sse', summary_zh: '隔离模式'}
          }
        }
      }

      if (url.pathname === '/jarvis/v1/audit' && method === 'GET') {
        const taskId = url.searchParams.get('task_id') || null
        const riskLevel = url.searchParams.get('risk_level') || null
        const limit = Number(url.searchParams.get('limit')) || 100
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          events: redactAuditDeep(jarvisLedger.listAuditEvents({taskId, riskLevel, limit}), jarvisLedger.cfg, runtime.scrubber)
        }
      }

      // JBUG-18 fixed: BOTH format=csv and format=json genuinely run deep redaction across every event field!
      if (url.pathname === '/jarvis/v1/audit/export' && method === 'GET') {
        const format = String(url.searchParams.get('format') || 'json').toLowerCase()
        const taskId = url.searchParams.get('task_id') || null
        const riskLevel = url.searchParams.get('risk_level') || null
        const limit = Number(url.searchParams.get('limit')) || 500
        const rawEvents = jarvisLedger.listAuditEvents({taskId, riskLevel, limit})
        const redactedEvents = redactAuditDeep(rawEvents, jarvisLedger.cfg, runtime.scrubber)
        if (format === 'csv') {
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            format: 'csv',
            filename: 'jarvis-audit-export.csv',
            count: redactedEvents.length,
            redacted: true,
            csv: buildAuditCsv(redactedEvents, jarvisLedger.cfg, runtime.scrubber)
          }
        }
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          format: 'json',
          filename: 'jarvis-audit-export.json',
          count: redactedEvents.length,
          redacted: true,
          events: redactedEvents
        }
      }

      if (url.pathname === '/jarvis/v1/relay/queue' && method === 'GET') {
        const targetDevice = url.searchParams.get('target_device') || null
        const status = url.searchParams.get('status') || null
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          summary: relayBridge.summaryByDevice(),
          items: relayBridge.list({targetDevice, status})
        }
      }

      if (url.pathname === '/jarvis/v1/relay/queue' && method === 'POST') {
        const data = await body(req)
        const out = relayBridge.enqueue({
          taskId: data.task_id || null,
          sourceDevice: data.source_device || 'mac-primary',
          targetDevice: data.target_device,
          executorId: data.executor_id,
          capabilityId: data.capability_id,
          riskLevel: data.risk_level || 'L0',
          payload: data.payload || {},
          idempotencyKey: data.idempotency_key || null,
          ttlSeconds: data.ttl_seconds || null
        })
        return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, ...out}
      }

      if (url.pathname === '/jarvis/v1/relay/flush' && method === 'POST') {
        const data = await body(req)
        const targetDevice = String(data.target_device || '').trim()
        if (!targetDevice) sendError(res, 400, 'MISSING_TARGET_DEVICE', '缺少 target_device', {category: 'validation'})
        return relayBridge.flushForDevice(targetDevice, async item => {
          const adapter = executors.remoteAdapters?.[item.executor_id]
          if (adapter && adapter.online === false && data.force_offline_drain !== true) {
            return {ok: false, detail: `目标设备 ${targetDevice} 仍处于离线状态，保留队列待上线后补发`}
          }
          jarvisLedger.recordAudit({
            taskId: item.task_id || item.queue_id,
            initiator: {actor_id: resolveActor(req, 'owner'), surface: 'mac', device_id: item.source_device || 'mac-primary'},
            routedTo: {executor_id: item.executor_id, executor_type: 'device', capability_id: item.capability_id, model_id: null},
            riskLevel: item.risk_level,
            actionScope: {summary: `离线队列补发 seq #${item.seq} (${item.capability_id})`, targets: [targetDevice]},
            confirmation: {required: false, decision: 'not_required'},
            outcome: {status: 'succeeded', error_code: null, reason_text: '设备重连后按序幂等补发完成'}
          })
          return {ok: true, detail: 'replayed_and_audited'}
        })
      }

      if (url.pathname === '/jarvis/v1/extension/sunset' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          status: 'deprecated_optional_compat',
          replacement_surfaces: ['mac_native_panel', 'android_share_and_quick_tile', 'web_jarvis_drawer'],
          sunset_note: '原有独立浏览器插件已标记弃用（不再作为主入口维护），全部网页上下文与任务流均已收敛至 Mac 原生浮窗、Android 系统分享与 Web Jarvis 看板。'
        }
      }

      if (url.pathname === '/jarvis/v1/executors' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          executors: executors.listManifests()
        }
      }

      if (url.pathname === '/jarvis/v1/directives' && method === 'GET') {
        return {
          contract_version: JARVIS_CONTRACT_VERSION,
          directives: service.getDirectivesCatalog()
        }
      }

      // Safe read-only serving of isolated regular task output artifacts (/jarvis/v1/tasks/:id/artifacts/outputs/:file)
      const artifactFileMatch = url.pathname.match(/^\/jarvis\/v1\/tasks\/([^/]+)\/artifacts\/outputs\/([^/]+)$/)
      if (artifactFileMatch && isRead) {
        const taskId = decodeURIComponent(artifactFileMatch[1])
        const fileName = decodeURIComponent(artifactFileMatch[2])
        if (!fileName || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
          sendError(res, 400, 'INVALID_ARTIFACT_FILENAME', '非法的产物文件名', {category: 'validation'})
        }
        const outputsDir = path.resolve(jarvisLedger.taskWorkspaceDir(taskId), 'outputs')
        const targetPath = path.resolve(outputsDir, fileName)
        if (targetPath !== path.join(outputsDir, path.basename(fileName)) || !fs.existsSync(targetPath)) {
          sendError(res, 404, 'ARTIFACT_NOT_FOUND', `任务产物不存在: ${fileName}`, {category: 'validation'})
        }
        const st = fs.lstatSync(targetPath)
        if (!st.isFile() || st.isSymbolicLink()) {
          sendError(res, 403, 'ARTIFACT_SYMLINK_FORBIDDEN', '拒绝访问非常规产物文件或符号链接', {category: 'permission_denied'})
        }
        const realDir = fs.realpathSync(outputsDir)
        const realFile = fs.realpathSync(targetPath)
        if (realFile !== path.join(realDir, path.basename(fileName))) {
          sendError(res, 403, 'ARTIFACT_PATH_ESCAPE_BLOCKED', '产物路径越界已被拦截', {category: 'permission_denied'})
        }
        const fd = fs.openSync(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
        let fileBuf
        try {
          fileBuf = fs.readFileSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        res.writeHead(200, {
          'Content-Type': inferArtifactMimeType(fileName),
          'Content-Length': String(fileBuf.length),
          'Cache-Control': 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': IMAGE_PROXY_SVG_CSP,
          [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
        })
        if (method === 'HEAD') res.end()
        else res.end(fileBuf)
        return JARVIS_STREAMED
      }

      const taskMatch = url.pathname.match(/^\/jarvis\/v1\/tasks\/([^/]+)(?:\/(attachments|reroute|retry|confirm|approve|deny|rollback|cancel|orchestration-action|outputs))?$/)
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1])
        const action = taskMatch[2] || null

        if (!action && method === 'GET') {
          const task = jarvisLedger.getTask(taskId)
          if (!task) sendError(res, 404, 'TASK_NOT_FOUND', `任务不存在: ${taskId}`, {category: 'validation'})
          const memoryContext = memoryStore?.getTaskInjectionMeta?.(taskId) || null
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            task,
            ...(memoryContext ? {memory_context: memoryContext} : {})
          }
        }

        if (action === 'attachments' && method === 'POST') {
          const data = await body(req, 36 * 1024 * 1024)
          const buf = data.content_base64
            ? Buffer.from(String(data.content_base64), 'base64')
            : Buffer.from(String(data.content_text ?? ''), 'utf8')
          const saved = jarvisLedger.saveInputAttachment(taskId, {
            filename: data.filename || 'attachment.bin',
            kind: data.kind || 'file',
            mimeType: data.mime_type || 'application/octet-stream',
            contentBuffer: buf,
            sensitivity: data.sensitivity || null,
            exifStripped: Boolean(data.exif_stripped)
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ok: true,
            attachment: saved.attachment,
            task: saved.task
          }
        }

        if (action === 'reroute' && method === 'POST') {
          const data = await body(req)
          const actionParams = data.action_params && typeof data.action_params === 'object' ? {...data.action_params} : {}
          const requestedModel = data.model ?? data.preferred_model ?? data.model_id ?? actionParams.model ?? actionParams.preferred_model ?? actionParams.model_id ?? null
          const out = await service.rerouteTask(taskId, {
            targetExecutor: data.target_executor,
            preferredModel: requestedModel,
            actionParams,
            executeImmediately: data.execute_immediately !== false,
            asyncExecution: data.async_execution === true
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }

        if (action === 'retry' && method === 'POST') {
          const data = await body(req)
          const actionParams = data.action_params && typeof data.action_params === 'object' ? {...data.action_params} : {}
          const requestedModel = data.model ?? data.preferred_model ?? data.model_id ?? actionParams.model ?? actionParams.preferred_model ?? actionParams.model_id ?? null
          const out = await service.retryTask(taskId, {
            actionId: data.action_id || 'retry_same',
            targetExecutor: data.target_executor || null,
            preferredModel: requestedModel,
            actionParams,
            asyncExecution: data.async_execution === true
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }

        if ((action === 'confirm' || action === 'approve' || action === 'deny') && method === 'POST') {
          const data = await body(req)
          const authenticatedActor = typeof requestActor === 'function' ? String(requestActor(req) || '').trim() : ''
          if (authenticatedActor === 'dot' && action !== 'deny') {
            sendError(res, 403, 'SELF_APPROVAL_FORBIDDEN', '自动化执行令牌 (dot) 不允许自审批 Jarvis 确认请求', {category: 'auth'})
          }
          const effectiveDecision = action === 'deny'
            ? 'deny'
            : (data.decision || (action === 'approve' ? 'allow_once' : 'approve'))
          const out = await service.confirmTask(taskId, {
            decision: effectiveDecision,
            ttlSeconds: data.ttl_seconds ?? data.ttlSeconds ?? null,
            confirmedBy: authenticatedActor || resolveActor(req, data.confirmed_by || 'owner'),
            confirmationDevice: data.confirmation_device || 'mac-primary',
            hardwareSignatureB64: data.hardware_signature_b64 || null,
            publicKeySpkiB64: data.public_key_spki_b64 || null,
            challengeNonce: data.challenge_nonce || null,
            actionScopeSha256: data.action_scope_sha256 || null,
            isLoopback: isLoopbackRequest(req)
          })
          return {
            contract_version: JARVIS_CONTRACT_VERSION,
            ok: true,
            task: out.task,
            decision_applied: out.decision_applied || null,
            converted_from_standing: Boolean(out.converted_from_standing),
            grant: out.grant || null,
            ...(out.conversation_ready !== undefined ? {conversation_ready: out.conversation_ready} : {}),
            ...(out.alternative_hint ? {alternative_hint: out.alternative_hint} : {})
          }
        }

        if (action === 'rollback' && method === 'POST') {
          const out = service.rollbackTask(taskId)
          return {contract_version: JARVIS_CONTRACT_VERSION, ...out}
        }

        if (action === 'cancel' && method === 'POST') {
          const data = await body(req)
          const task = service.cancelTask(taskId, {reason: data.reason || '用户主动取消'})
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task}
        }

        if (action === 'outputs' && method === 'GET') {
          const task = jarvisLedger.getTask(taskId)
          if (!task) sendError(res, 404, 'TASK_NOT_FOUND', `任务不存在: ${taskId}`, {category: 'validation'})
          const outputs = service.readTaskRawOutputs(taskId)
          return {contract_version: JARVIS_CONTRACT_VERSION, task_id: taskId, outputs}
        }

        if (action === 'orchestration-action' && method === 'POST') {
          const data = await body(req)
          const out = await service.handleOrchestrationAction(taskId, {
            action: data.action,
            targetExecutor: data.target_executor || null,
            actionParams: data.action_params || {}
          })
          return {contract_version: JARVIS_CONTRACT_VERSION, ok: true, task: out.task}
        }
      }

      sendError(res, 404, 'JARVIS_ROUTE_NOT_FOUND', `未知 Jarvis 接口: ${method} ${url.pathname}`, {category: 'validation'})
    } catch (err) {
      if (err.jarvisPayload) throw err
      const status = Number(err?.status || 500)
      const code = err?.code || 'JARVIS_INTERNAL_ERROR'
      const category = err?.category || (status === 403 ? 'permission_denied' : (status === 400 || status === 404 || status === 409 || status === 410 || status === 422 || status === 429 ? 'validation' : 'unknown'))
      sendError(res, status, code, err?.message || 'Jarvis 请求失败', {category, details: err?.details || null})
    }
  }
}

export * from './browser-controller.mjs'
export * from './butler-daemon.mjs'
export * from './harness-dispatcher.mjs'
