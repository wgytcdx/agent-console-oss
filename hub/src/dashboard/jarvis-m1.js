/* ============================================================================
 * Jarvis v1.0 Web Single-Stage — Pulse Design System & First-Principles Perf
 *
 * Architecture highlights:
 * 1. 12x smaller boot payload: GET /jarvis/v1/conversations?limit=30 (~4-11 KB)
 *    + lazy GET /jarvis/v1/conversations/:id (~3.6 KB) cached in Map & updated
 *    incrementally via WS frames (fallback to /jarvis/v1/state?limit=40 ONLY on 404).
 * 2. Persistent Stage Shell + Keyed Turn Reconciliation:
 *    - ensureStageShellMounted(detail) mounts header/subviews/canvas/composer
 *      ONCE per entry into Jarvis mode (0 <textarea> detachments, unbroken IME!).
 *    - patchConversationTurns(detail, turns) reconciles by [data-turn-task-id],
 *      preserving untouched turns and active streaming DOM nodes (0 teardown).
 * 3. Pulse Design System UI:
 *    - Custom inline SVG Pulse Emblem, 2x3 Welcome Hero cards, Pulse Segmented
 *      Controls, zero-dep Pulse syntax highlighting, Ordered Bayer Dither Quota
 *      Bars, Iris user bubbles, PulseCard turns, and focus-glow Composer Dock.
 * 4. Preserves all 10 verified multi-theme (v1-v4 Dark/Light) QA invariants.
 * ============================================================================ */

const STATUS_LABELS = {
  all: '全部',
  created: '已创建',
  routed: '已路由',
  running: '回复中',
  awaiting_confirmation: '待确认',
  completed: '已完成',
  failed: '未能完成',
  cancelled: '已停止'
}

const MODEL_PREF_STORAGE_KEY = 'jarvis.web.selected_model'
const AUTO_VOICE_REPORT_STORAGE_KEY = 'jarvis.web.auto_voice_report'
const STANDALONE_MODE_STORAGE_KEY = 'jarvis.standalone.mode'

function formatStandaloneRelTime(rawIso) {
  if (!rawIso) return ''
  const ms = typeof rawIso === 'number' ? rawIso : Date.parse(String(rawIso))
  if (!Number.isFinite(ms)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`
  const d = new Date(ms)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function redactWebSensitiveTokens(text) {
  let out = String(text ?? '')
  out = out.replace(/\b((?:gateway\s+)?api[\s_-]?key|access[\s_-]?key|secret[\s_-]?key)\s+(['"])[^'"]{2,120}\2/gi, "$1 '[已脱敏]'")
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1[已脱敏]')
  out = out.replace(/\b(?:sk-[A-Za-z0-9_\-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9\-]{8,}|AIza[A-Za-z0-9_\-]{12,}|rk-[A-Za-z0-9_\-]{8,})\b/g, '[已脱敏]')
  out = out.replace(/\b(token|api_key|apikey|access_token|refresh_token|secret|password)\s*([:=])\s*(['"]?)[^\s,"'&\}]{6,}\3/gi, '$1$2[已脱敏]')
  out = out.replace(/\(@[A-Za-z0-9_.\-]{2,}\)/g, '([已脱敏])')
  return out
}

function formatWebFriendlyError(rawReason, rawCode = '') {
  const trimmed = String(rawReason || '').trim()
  const statusM = trimmed.match(/\bHTTP\s+([45]\d{2})\b/i)
  const httpStatus = statusM ? Number(statusM[1]) : null
  const modelM = trimmed.match(/指定模型\s+([A-Za-z0-9._\-]+\/[A-Za-z0-9._:\-]+)/) || trimmed.match(/([A-Za-z0-9._\-]+\/[A-Za-z0-9._:\-]+)\s*[:：]\s*模型网关/)
  const modelName = modelM ? modelM[1] : null
  const codeM = trimmed.match(/"code"\s*:\s*"([^"\\]{2,64})"/)
  const effectiveCode = (codeM?.[1] || rawCode || '').trim()
  const lowerCode = effectiveCode.toLowerCase()
  const lowerRaw = trimmed.toLowerCase()
  const strictSuffix = trimmed.includes('严格锁定模式') ? '，严格锁定模式下未自动降级' : ''
  const dateM = trimmed.match(/\b(20\d{2}-\d{2}-\d{2})(?:T\d{2}:\d{2})?/)
  const modelPrefix = modelName ? `模型 ${modelName} ` : '当前模型'
  const statusTag = httpStatus ? `（HTTP ${httpStatus}）` : ''
  const detailText = redactWebSensitiveTokens(trimmed)

  if (lowerCode.includes('api_key_expired') || lowerRaw.includes('api_key_expired') || (lowerRaw.includes('api key') && lowerRaw.includes('expired'))) {
    const dateClause = dateM ? `已于 ${dateM[1]} 过期` : '已过期'
    return {
      headline: '模型渠道密钥已过期',
      badge: httpStatus ? `HTTP ${httpStatus}` : (effectiveCode || 'AUTH'),
      summary: `${modelPrefix}所在网关的 API Key ${dateClause}${statusTag}${strictSuffix}。`,
      suggestion: '请在下方切换其他可用模型，或点击「换路执行 / @本地」继续，并更新渠道密钥。',
      detail: detailText
    }
  }
  if (httpStatus === 401 || httpStatus === 403 || lowerCode.includes('invalid_api_key') || lowerCode.includes('unauthorized') || lowerCode.includes('forbidden')) {
    return {
      headline: httpStatus === 401 ? '模型鉴权失败' : '模型网关拒绝访问',
      badge: httpStatus ? `HTTP ${httpStatus}` : (effectiveCode || 'AUTH'),
      summary: `${modelPrefix}鉴权未通过或无权访问该渠道${statusTag}${strictSuffix}。`,
      suggestion: '请检查渠道密钥配置，或切换其他可用模型 / 下属通道继续。',
      detail: detailText
    }
  }
  if (httpStatus === 429 || lowerCode.includes('rate_limit') || lowerCode.includes('quota')) {
    return {
      headline: '模型请求触发限流或额度不足',
      badge: httpStatus ? `HTTP ${httpStatus}` : '429',
      summary: `${modelPrefix}当前通道并发受限或额度已耗尽${statusTag}${strictSuffix}。`,
      suggestion: '可稍后重试，或点击下方「换路执行」切换备用渠道继续。',
      detail: detailText
    }
  }
  if (httpStatus === 404 || lowerCode.includes('model_not_found')) {
    return {
      headline: '所选模型当前不可用',
      badge: 'HTTP 404',
      summary: `${modelPrefix}在网关中不存在或已下线${statusTag}${strictSuffix}。`,
      suggestion: '请打开模型列表刷新目录，并选择其他在线模型。',
      detail: detailText
    }
  }
  if (httpStatus === 408 || httpStatus === 504 || lowerCode.includes('timeout') || lowerRaw.includes('超时')) {
    return {
      headline: '模型响应超时',
      badge: httpStatus ? `HTTP ${httpStatus}` : 'TIMEOUT',
      summary: `${modelPrefix}在规定时间内未返回完整结果${statusTag}${strictSuffix}。`,
      suggestion: '可点击「继续重试」，或切换极速直连模型重新提问。',
      detail: detailText
    }
  }
  if (httpStatus && httpStatus >= 500 && httpStatus <= 599) {
    return {
      headline: '上游模型服务暂不可用',
      badge: `HTTP ${httpStatus}`,
      summary: `${modelPrefix}所在服务端出现临时异常${statusTag}${strictSuffix}。`,
      suggestion: '通常是上游网关短暂波动，建议重试或换路执行。',
      detail: detailText
    }
  }
  const braceIdx = detailText.indexOf('{')
  const cleanSummary = (braceIdx > 0 ? detailText.slice(0, braceIdx).replace(/[:：\s]+$/, '') : detailText) || '本次请求未能正常返回结果，请稍后重试。'
  return {
    headline: '未能完成执行',
    badge: httpStatus ? `HTTP ${httpStatus}` : (effectiveCode || 'ERROR'),
    summary: cleanSummary.length > 180 ? `${cleanSummary.slice(0, 179)}…` : cleanSummary,
    suggestion: '可点击下方重试或切换其他可用模型继续。',
    detail: detailText !== cleanSummary ? detailText : ''
  }
}

const ALICE_TTL_OPTIONS = [
  {seconds: 1800, label: '30 分钟'},
  {seconds: 3600, label: '1 小时'},
  {seconds: 7200, label: '2 小时'},
  {seconds: 86400, label: '24 小时'}
]

const SUBORDINATE_HARNESS_ORDER = [
  {id: 'dsh', label: 'DSH'},
  {id: 'codex', label: 'Codex'},
  {id: 'agy', label: 'Antigravity'},
  {id: 'opencode', label: 'OpenCode'},
  {id: 'claude', label: 'Claude'}
]

const MODEL_CATALOG = [
  {id: 'auto', label: 'Auto（智能路由 · 默认主脑）', shortLabel: 'Auto · 智能路由'},
  {id: 'auto/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', shortLabel: 'DeepSeek V4.1'},
  {id: 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash', label: 'SiliconFlow · DeepSeek V4.1 Flash', shortLabel: '极速直连 V4.1'},
  {id: 'workbuddy/deepseek-v4.1-flash', label: 'Workbuddy · DeepSeek V4.1 Flash', shortLabel: 'Workbuddy V4.1'},
  {id: 'auto/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', shortLabel: 'Gemini 3.5 Lite'},
  {id: 'local', label: '@本地 · 零上云断网模式', shortLabel: '@本地 · 零上云'}
]

const DEFAULT_MAGPIE_GROUPS = [
  {
    id: 'smart',
    label: '智能路由 & 本地模式',
    provider: 'auto',
    description: '默认多池高可用智能路由与零上云本地断网模式',
    defaultExpanded: true,
    models: [
      {
        id: 'auto',
        label: 'Auto（智能路由 · 默认主脑）',
        shortLabel: 'Auto · 智能路由',
        group: 'smart',
        provider: 'auto',
        description: 'Magpie 多池智能高可用路由（默认 DeepSeek V4.1 Flash 极速主脑）',
        searchText: 'auto 智能路由 默认主脑 smart routing deepseek-v4.1-flash',
        available: true,
        isDefault: true
      },
      {
        id: 'local',
        label: '@本地 · 零上云断网模式',
        shortLabel: '@本地 · 零上云',
        group: 'smart',
        provider: 'local',
        description: 'Socket 级回环断网锁（127.0.0.1），严格 0 字节外发云端',
        searchText: 'local @本地 零上云 断网 隐私 airgap',
        available: true,
        isDefault: false
      }
    ]
  },
  {
    id: 'auto',
    label: 'Magpie 路由组 (auto/*)',
    provider: 'auto',
    description: '跨渠道高可用自动路由模型组',
    defaultExpanded: true,
    models: [
      {
        id: 'auto/deepseek-v4.1-flash',
        label: 'DeepSeek V4.1 Flash',
        shortLabel: 'DeepSeek V4.1',
        group: 'auto',
        provider: 'auto',
        description: 'DeepSeek V4.1 Flash · routing group',
        searchText: 'auto/deepseek-v4.1-flash deepseek v4.1 flash routing group',
        available: true,
        isDefault: false
      },
      {
        id: 'auto/gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash Lite',
        shortLabel: 'Gemini 3.5 Lite',
        group: 'auto',
        provider: 'auto',
        description: 'Gemini 3.5 Flash Lite · routing group',
        searchText: 'auto/gemini-3.5-flash-lite gemini 3.5 flash lite',
        available: true,
        isDefault: false
      }
    ]
  },
  {
    id: 'direct',
    label: '直连高速渠道',
    provider: 'direct',
    description: '指定单渠道直连模型',
    defaultExpanded: false,
    models: [
      {
        id: 'siliconflow/deepseek-ai/DeepSeek-V4.1-Flash',
        label: 'SiliconFlow · DeepSeek V4.1 Flash',
        shortLabel: '极速直连 V4.1',
        group: 'direct',
        provider: 'siliconflow',
        description: 'SiliconFlow 极速直连通道',
        searchText: 'siliconflow/deepseek-ai/deepseek-v4.1-flash 极速直连',
        available: true,
        isDefault: false
      },
      {
        id: 'workbuddy/deepseek-v4.1-flash',
        label: 'Workbuddy · DeepSeek V4.1 Flash',
        shortLabel: 'Workbuddy V4.1',
        group: 'direct',
        provider: 'workbuddy',
        description: 'Workbuddy 直连通道',
        searchText: 'workbuddy/deepseek-v4.1-flash workbuddy',
        available: true,
        isDefault: false
      }
    ]
  }
]

const MEMORY_KIND_LABELS = {
  preference: '偏好',
  fact: '事实',
  profile: '画像',
  project: '项目',
  workflow: '工作流',
  constraint: '红线约束',
  note: '备忘'
}

const TAINT_LABELS = {
  T0: 'T0 纯净输入',
  T1: 'T1 本地未信任文件',
  T2: '外部网页源 (T2 隔离)',
  T3: 'T3 混合高敏污点'
}

const DIRECTIVES_CATALOG = [
  {trigger: '@双盲', aliases: ['/blind'], title: '双盲对比', description: '双模型独立盲答 + 结构化提炼共识与分歧'},
  {trigger: '@评审', aliases: ['/review'], title: '起草+评审', description: '主作者起草、独立评审官审查，支持打回修订'},
  {trigger: '@并行', aliases: ['/parallel'], title: '并行拆单', description: '拆单并发执行（最多 4 路），单路失败可局部重试'},
  {trigger: '@深度', aliases: ['/deep', '@agent'], title: '深度推理与编程', description: '开启深度思考或委派隔离 Worktree 编程 Agent'},
  {trigger: '@本地', aliases: ['/local'], title: '@本地 · 零上云断网模式', description: 'Socket 级物理断网锁，严格 0 字节外发云端'},
  {trigger: '@codex', aliases: ['/agent codex'], title: '指定 Codex', description: '调遣下属 Codex Harness 执行编程与仓库改动'},
  {trigger: '@agy', aliases: ['@antigravity', '/agent agy'], title: '指定 Antigravity', description: '调遣下属 Antigravity Harness'},
  {trigger: '@gemini', aliases: ['/agent gemini'], title: '指定 Gemini', description: '强制委派 Gemini / Antigravity'},
  {trigger: '@dsh', aliases: ['/agent dsh'], title: '指定 DSH', description: '调遣下属 DSH Harness 查资料与综合执行'},
  {trigger: '@opencode', aliases: ['/agent opencode'], title: '指定 OpenCode', description: '调遣下属 OpenCode Harness 协同编码'},
  {trigger: '@claude', aliases: ['/agent claude'], title: '指定 Claude', description: '调遣下属 Claude Harness'},
  {trigger: '@mac', aliases: ['/agent mac'], title: '本机文件助手', description: '白名单受控操作本机文件'}
]

const QUICK_START_PROMPTS = [
  {
    label: '控制台态势体检',
    desc: '16ms 直采 Git、守护进程与看门狗',
    accentKey: 'ok',
    icon: 'activity',
    text: '控制台目前什么状态'
  },
  {
    label: '知乎实时热搜榜',
    desc: '免登抓取 T2 污点隔离干净热榜卡',
    accentKey: 'warn',
    icon: 'flame',
    text: '帮我看下知乎的热搜榜'
  },
  {
    label: '受控下载电影',
    desc: '磁盘余量预检 + Tier-2 一键确认下载',
    accentKey: 'cyan',
    icon: 'film',
    text: '帮我下载一部电影《沙丘2》'
  },
  {
    label: '矢量 / HTML 画布',
    desc: '右侧独立沙箱实时绘制交互画布',
    accentKey: 'accent',
    icon: 'canvas',
    text: '请用纯 SVG 画一张简洁现代的系统架构图：'
  },
  {
    label: '@双盲 方案对比',
    desc: '异构双模型隔离盲答与分歧矩阵',
    accentKey: 'orchid',
    icon: 'blind',
    text: '@双盲 '
  },
  {
    label: '@本地 · 零上云断网模式',
    desc: 'Socket 断网锁 · 0 字节外发云端',
    accentKey: 'iris',
    icon: 'local',
    text: '@本地 '
  }
]

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5]
]

const SYNTAX_KEYWORDS = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
    'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
    'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
    'undefined', 'var', 'void', 'while', 'yield'
  ]),
  swift: new Set([
    'actor', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'continue',
    'default', 'defer', 'do', 'else', 'enum', 'extension', 'false', 'fileprivate', 'final',
    'for', 'func', 'guard', 'if', 'import', 'in', 'init', 'inout', 'internal', 'is', 'let',
    'mutating', 'nil', 'nonisolated', 'open', 'override', 'private', 'protocol', 'public',
    'repeat', 'return', 'self', 'Self', 'some', 'static', 'struct', 'super', 'switch',
    'throw', 'throws', 'true', 'try', 'typealias', 'var', 'where', 'while'
  ]),
  py: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield'
  ]),
  sh: new Set([
    'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if',
    'in', 'local', 'readonly', 'return', 'set', 'shift', 'then', 'until', 'while'
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
    'CREATE', 'TABLE', 'INDEX', 'IF', 'NOT', 'EXISTS', 'ORDER', 'BY', 'GROUP', 'LIMIT',
    'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'AS', 'AND', 'OR', 'DESC', 'ASC', 'NULL',
    'PRIMARY', 'KEY'
  ]),
  c: new Set([
    'auto', 'bool', 'break', 'case', 'class', 'const', 'continue', 'default', 'defer',
    'else', 'enum', 'false', 'fn', 'for', 'fun', 'func', 'go', 'if', 'impl', 'import',
    'in', 'interface', 'let', 'map', 'match', 'mut', 'new', 'nil', 'null', 'package',
    'private', 'pub', 'public', 'return', 'self', 'static', 'struct', 'switch', 'this',
    'trait', 'true', 'type', 'use', 'val', 'var', 'void', 'when', 'while'
  ])
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str || ''))
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

function pulseIconSvg(name, cls = 'j-ic') {
  const paths = {
    canvas: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>',
    summary: '<path d="M4 6h16M4 12h12M4 18h8"/><path d="m17 15 2 2 3-4"/>',
    translate: '<path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1"/><path d="m22 22-5-10-5 10M14 18h6"/>',
    blind: '<rect x="3" y="4" width="7.5" height="16" rx="2"/><rect x="13.5" y="4" width="7.5" height="16" rx="2"/>',
    deep: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    local: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    send: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
    split: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><line x1="13" y1="4" x2="13" y2="20"/>',
    close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    shieldAlert: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    undo: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>',
    reroute: '<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5Z"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    film: '<rect x="2" y="4" width="20" height="16" rx="2.5"/><line x1="7" y1="4" x2="7" y2="20"/><line x1="17" y1="4" x2="17" y2="20"/><line x1="2" y1="12" x2="22" y2="12"/>',
    fingerprint: '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .131-5.354 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
    brain: '<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M12 5v13"/>',
    externalLink: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    chevronDown: '<polyline points="6 9 12 15 18 9"/>',
    chevronRight: '<polyline points="9 18 15 12 9 6"/>',
    imageOff: '<line x1="2" y1="2" x2="22" y2="22"/><path d="M10.41 10.41a2 2 0 1 1-2.83-2.83"/><line x1="13.5" y1="13.5" x2="6" y2="21"/><line x1="18" y1="12" x2="21" y2="15"/><path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.05-.22 1.41-.59"/><path d="M21 15V5a2 2 0 0 0-2-2H9"/>',
    zoomIn: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>',
    mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/>',
    micOff: '<line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/>',
    volume: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
    volumeOff: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/>',
    shieldCheck: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>'
  }
  return `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || ''}</svg>`
}

function renderPulseEmblemSvg(size = 24, idSuffix = 'hdr', cls = '') {
  const s = escapeHtml(idSuffix)
  // Ordered Bayer halftone matrix inside the recessed Liquid Glass bezel
  const dots = []
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 4; col += 1) {
      const thresh = BAYER_4X4[row][col] / 16
      const diag = (row + col) / 6
      const r = (0.42 + diag * 0.48) * (0.72 + thresh * 0.36)
      const cx = (7.2 + col * 4.53).toFixed(2)
      const cy = (7.2 + row * 4.53).toFixed(2)
      const op = (0.16 + diag * 0.24).toFixed(2)
      dots.push(`<circle cx="${cx}" cy="${cy}" r="${r.toFixed(2)}" fill="#FFFFFF" opacity="${op}"/>`)
    }
  }
  return `<svg${cls ? ` class="${cls}"` : ''} width="${size}" height="${size}" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`
    + `<defs>`
    + `<linearGradient id="jp-obs-${s}" x1="14" y1="1" x2="14" y2="27" gradientUnits="userSpaceOnUse">`
    + `<stop offset="0%" stop-color="#3A3A38"/><stop offset="52%" stop-color="#1A1A19"/><stop offset="100%" stop-color="#0B0B0A"/>`
    + `</linearGradient>`
    + `<linearGradient id="jp-jewel-${s}" x1="4" y1="4" x2="24" y2="24" gradientUnits="userSpaceOnUse">`
    + `<stop offset="0%" stop-color="#997DEB"/><stop offset="38%" stop-color="#C257E0"/><stop offset="72%" stop-color="#F57A57"/><stop offset="100%" stop-color="#FA9C4A"/>`
    + `</linearGradient>`
    + `</defs>`
    + `<rect x="1" y="1" width="26" height="26" rx="7.2" fill="url(#jp-obs-${s})" stroke="rgba(255,255,255,0.20)" stroke-width="1"/>`
    + `<rect x="4" y="4" width="20" height="20" rx="5" fill="url(#jp-jewel-${s})" stroke="rgba(255,255,255,0.34)" stroke-width="0.8"/>`
    + dots.join('')
    + `<path d="M14 7.7C14.55 11.4 16.6 13.45 20.3 14C16.6 14.55 14.55 16.6 14 20.3C13.45 16.6 11.4 14.55 7.7 14C11.4 13.45 13.45 11.4 14 7.7Z" fill="#FFFFFF" opacity="0.96"/>`
    + `</svg>`
}

function renderPulseDitherBarSvg(pct, {width = 56, height = 10, cols = 14, rows = 3} = {}) {
  const clamped = Math.max(0, Math.min(100, Number(pct ?? 100)))
  const rawRatio = clamped / 100
  const ratio = clamped > 0 ? Math.max(rawRatio, 1.05 / cols) : 0
  const fillColor = clamped >= 50 ? 'var(--p-ok)' : (clamped >= 20 ? 'var(--p-warn)' : 'var(--p-err)')
  const padX = 2
  const padY = 2
  const innerW = Math.max(4, width - padX * 2)
  const innerH = Math.max(4, height - padY * 2)
  const cellW = innerW / cols
  const cellH = innerH / rows
  const dotW = Math.max(1.5, cellW - 1.2)
  const dotH = Math.max(1.5, cellH - 1.1)
  const fadeHalf = 0.14
  const rects = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const pos = (c + 0.5) / cols
      const x = (padX + c * cellW + (cellW - dotW) / 2).toFixed(2)
      const y = (padY + r * cellH + (cellH - dotH) / 2).toFixed(2)
      const bayer = (BAYER_4X4[r % 4][c % 4] + 0.5) / 16
      let active = false
      let op = 0.14
      if (ratio > 0) {
        if (c === 0) {
          active = true
          op = 0.88 + 0.08 * (1 - bayer)
        } else if (pos <= ratio - fadeHalf) {
          active = true
          op = 0.94
        } else if (pos <= ratio + fadeHalf * 0.45) {
          const local = (ratio + fadeHalf * 0.45 - pos) / (fadeHalf * 1.45)
          if (local > bayer) {
            active = true
            op = 0.62 + 0.34 * local
          }
        }
      }
      const fill = active ? fillColor : 'currentColor'
      rects.push(`<rect x="${x}" y="${y}" width="${dotW.toFixed(2)}" height="${dotH.toFixed(2)}" rx="0.85" fill="${fill}" opacity="${op.toFixed(2)}"/>`)
    }
  }
  return `<svg class="jarvis-dither-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none" aria-hidden="true">`
    + `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="${Math.min(4, height / 2)}" fill="var(--p-well)" stroke="var(--p-border)" stroke-width="1"/>`
    + rects.join('')
    + `</svg>`
}

function normalizeHighlightLang(lang) {
  const l = String(lang || '').trim().toLowerCase()
  if (['js', 'javascript', 'ts', 'typescript', 'jsx', 'tsx', 'mjs', 'cjs'].includes(l)) return 'js'
  if (l === 'swift') return 'swift'
  if (['py', 'python'].includes(l)) return 'py'
  if (['json', 'jsonc'].includes(l)) return 'json'
  if (['sh', 'bash', 'zsh', 'shell'].includes(l)) return 'sh'
  if (['html', 'htm', 'xml', 'svg'].includes(l)) return 'html'
  if (['css', 'scss'].includes(l)) return 'css'
  if (['sql', 'sqlite'].includes(l)) return 'sql'
  if (['go', 'rust', 'rs', 'java', 'kotlin', 'kt', 'c', 'cpp', 'cc', 'h'].includes(l)) return 'c'
  return 'text'
}

function highlightCodePulse(code, rawLang) {
  const src = String(code ?? '')
  if (!src || src.length > 24000) return escapeHtml(src)
  const lang = normalizeHighlightLang(rawLang)
  if (lang === 'text') return escapeHtml(src)

  if (lang === 'json') {
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g
    let out = ''
    let last = 0
    let m
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out += escapeHtml(src.slice(last, m.index))
      if (m[1]) {
        const cls = m[2] ? 'tok-prop' : 'tok-str'
        out += `<span class="${cls}">${escapeHtml(m[1])}</span>${m[2] ? escapeHtml(m[2]) : ''}`
      } else if (m[3]) {
        out += `<span class="tok-kw">${escapeHtml(m[3])}</span>`
      } else if (m[4]) {
        out += `<span class="tok-num">${escapeHtml(m[4])}</span>`
      }
      last = m.index + m[0].length
    }
    if (last < src.length) out += escapeHtml(src.slice(last))
    return out
  }

  if (lang === 'html') {
    const re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w:-]*)|(\s+[A-Za-z_:][\w:.-]*)(?=\s*=)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
    let out = ''
    let last = 0
    let m
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out += escapeHtml(src.slice(last, m.index))
      if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`
      else if (m[2]) out += `<span class="tok-type">${escapeHtml(m[2])}</span>`
      else if (m[3]) out += `<span class="tok-prop">${escapeHtml(m[3])}</span>`
      else if (m[4]) out += `<span class="tok-str">${escapeHtml(m[4])}</span>`
      last = m.index + m[0].length
    }
    if (last < src.length) out += escapeHtml(src.slice(last))
    return out
  }

  if (lang === 'css') {
    const re = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-z-]+)|(--[\w-]+|\b[a-z-]+(?=\s*:))|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg)?\b)/g
    let out = ''
    let last = 0
    let m
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out += escapeHtml(src.slice(last, m.index))
      if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`
      else if (m[2]) out += `<span class="tok-str">${escapeHtml(m[2])}</span>`
      else if (m[3]) out += `<span class="tok-kw">${escapeHtml(m[3])}</span>`
      else if (m[4]) out += `<span class="tok-prop">${escapeHtml(m[4])}</span>`
      else if (m[5]) out += `<span class="tok-num">${escapeHtml(m[5])}</span>`
      last = m.index + m[0].length
    }
    if (last < src.length) out += escapeHtml(src.slice(last))
    return out
  }

  const kwSet = SYNTAX_KEYWORDS[lang] || SYNTAX_KEYWORDS.js
  const hasHashComment = lang === 'py' || lang === 'sh'
  const re = hasHashComment
    ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(--[a-zA-Z][\w-]*|@[A-Za-z_]\w*)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)/g
    : /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(@[A-Za-z_]\w*)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)/g

  let out = ''
  let last = 0
  let m
  while ((m = re.exec(src)) !== null) {
    if (m.index > last) out += escapeHtml(src.slice(last, m.index))
    if (m[1]) {
      out += `<span class="tok-com">${escapeHtml(m[1])}</span>`
    } else if (m[2]) {
      out += `<span class="tok-str">${escapeHtml(m[2])}</span>`
    } else if (m[3]) {
      const cls = m[3].startsWith('--') ? 'tok-prop' : 'tok-kw'
      out += `<span class="${cls}">${escapeHtml(m[3])}</span>`
    } else if (m[4]) {
      out += `<span class="tok-num">${escapeHtml(m[4])}</span>`
    } else if (m[5]) {
      const word = m[5]
      const probe = lang === 'sql' ? word.toUpperCase() : word
      const prevChar = m.index > 0 ? src[m.index - 1] : ''
      const nextChar = src[m.index + word.length] || ''
      if (kwSet.has(probe)) {
        out += `<span class="tok-kw">${escapeHtml(word)}</span>`
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        out += `<span class="tok-type">${escapeHtml(word)}</span>`
      } else if (nextChar === '(') {
        out += `<span class="tok-fn">${escapeHtml(word)}</span>`
      } else if (prevChar === '.') {
        out += `<span class="tok-prop">${escapeHtml(word)}</span>`
      } else {
        out += escapeHtml(word)
      }
    }
    last = m.index + m[0].length
  }
  if (last < src.length) out += escapeHtml(src.slice(last))
  return out
}

const FORBIDDEN_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'meta',
  'base',
  'animate',
  'animatemotion',
  'animatetransform',
  'set'
])

function sanitizeSvgMarkup(rawSvg) {
  let svg = String(rawSvg || '').trim()
  if (!svg) return ''
  svg = svg.replace(/<(?:script|foreignObject|iframe|object|embed|applet)\b[^>]*>[\s\S]*?<\/(?:script|foreignObject|iframe|object|embed|applet)>/gi, '')
  svg = svg.replace(/<(?:script|foreignObject|iframe|object|embed|applet|meta|base|animate|animateMotion|animateTransform|set)\b[^>]*\/?>/gi, '')
  svg = svg.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  svg = svg.replace(/\s+(?:xlink:href|href)\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*'|(?:\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*))/gi, '')
  if (typeof DOMParser !== 'undefined' && typeof XMLSerializer !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
      if (!doc.querySelector('parsererror') && doc.documentElement) {
        const cleanNode = el => {
          for (const child of [...el.children]) {
            const tag = String(child.localName || child.tagName || '').toLowerCase()
            if (FORBIDDEN_SVG_TAGS.has(tag)) {
              child.remove()
              continue
            }
            for (const attr of [...child.attributes]) {
              const name = String(attr.name || '').toLowerCase()
              const val = String(attr.value || '').trim()
              if (name.startsWith('on')) {
                child.removeAttribute(attr.name)
              } else if ((name === 'href' || name === 'xlink:href' || name === 'src') && /^(?:javascript|vbscript|data\s*:\s*text\/html)/i.test(val)) {
                child.removeAttribute(attr.name)
              }
            }
            cleanNode(child)
          }
        }
        for (const attr of [...doc.documentElement.attributes]) {
          const name = String(attr.name || '').toLowerCase()
          const val = String(attr.value || '').trim()
          if (name.startsWith('on')) doc.documentElement.removeAttribute(attr.name)
          else if ((name === 'href' || name === 'xlink:href') && /^(?:javascript|vbscript|data\s*:\s*text\/html)/i.test(val)) {
            doc.documentElement.removeAttribute(attr.name)
          }
        }
        cleanNode(doc.documentElement)
        svg = new XMLSerializer().serializeToString(doc.documentElement)
      }
    } catch {}
  }
  svg = svg.replace(/<svg\b([^>]*)>/i, (match, attrs) => {
    if (/\bxmlns\s*=/i.test(attrs)) return match
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`
  })
  return svg
}

function normalizeSvgForPreview(rawSvg) {
  return sanitizeSvgMarkup(rawSvg)
}

function progressiveAutoCloseSvg(partialText) {
  const raw = String(partialText || '')
  const idx = raw.toLowerCase().lastIndexOf('<svg')
  if (idx < 0) return null
  const tail = raw.slice(idx)
  if (/<\/svg>/i.test(tail)) {
    const endMatch = tail.match(/<svg\b[^>]*>[\s\S]*?<\/svg>/i)
    return endMatch ? normalizeSvgForPreview(endMatch[0]) : null
  }
  const openEnd = tail.indexOf('>')
  if (openEnd < 0) return null
  const header = tail.slice(0, openEnd + 1)
  let body = tail.slice(openEnd + 1)
  const lastLT = body.lastIndexOf('<')
  if (lastLT >= 0 && !body.slice(lastLT).includes('>')) {
    body = body.slice(0, lastLT)
  }
  const trimmed = body.trim()
  if (!trimmed) return null
  const openG = (trimmed.match(/<g\b[^>]*>/gi) || []).length
  const closeG = (trimmed.match(/<\/g>/gi) || []).length
  const closing = '</g>'.repeat(Math.max(0, openG - closeG)) + '</svg>'
  return normalizeSvgForPreview(header + trimmed + closing)
}

function applyStreamDelta(existing, payload) {
  const cur = String(existing || '')
  if (payload?.is_reset) {
    if (typeof payload.delta === 'string' && payload.delta.length > 0) return payload.delta
    return String(payload.partial_reply || '')
  }
  if (typeof payload?.delta === 'string' && payload.delta.length > 0) {
    if (typeof payload.offset === 'number' && Number.isFinite(payload.offset) && payload.offset >= 0) {
      if (payload.offset === cur.length) return cur + payload.delta
      if (payload.offset < cur.length) return cur.slice(0, payload.offset) + payload.delta
    }
    return cur + payload.delta
  }
  if (typeof payload?.partial_reply === 'string' && payload.partial_reply.length > 0) {
    return payload.partial_reply
  }
  return cur
}

function conversationKeyForTask(task) {
  const ext = String(task?.external_conversation_id || '').trim()
  return ext || String(task?.task_id || '').trim()
}

function friendlySurface(surface) {
  if (surface === 'mac') return 'Mac'
  if (surface === 'android') return 'Android'
  return '网页'
}

function friendlyExecutor(executorId) {
  const map = {
    'jarvis-react': '本地总管家',
    'jarvis-butler': '本地总管家',
    butler: '本地总管家',
    'fast-lane': '总管家快答',
    'local-airgap': '@本地 · 零上云断网模式',
    codex: 'Codex',
    'codex-readonly': 'Codex',
    agy: 'Antigravity',
    antigravity: 'Antigravity',
    gemini: 'Antigravity / Gemini',
    dsh: 'DSH',
    opencode: 'OpenCode',
    claude: 'Claude',
    'agent-console': 'Agent Console',
    console: 'Agent Console',
    image: '生图助手',
    'mac-local-executor': '本机文件管家',
    'magpie-quota-executor': '额度管家',
    'knowledge-index-executor': '知识检索',
    'win-worker-executor': 'Windows 节点',
    'cloud-server-executor': '云服务器',
    'gpu-job-executor': 'GPU 算力',
    'android-device-executor': '手机端'
  }
  return map[executorId] || String(executorId || 'Jarvis 总管家')
}

function friendlyModelLabel(modelId, modelsById = null) {
  const raw = String(modelId || '').trim()
  if (!raw) return ''
  if (raw === 'auto') return 'Auto · 智能路由'
  if (raw === 'local') return '@本地 · 零上云'
  if (modelsById && typeof modelsById.get === 'function') {
    const entry = modelsById.get(raw)
    if (entry) return entry.shortLabel || entry.label || raw
  }
  const boardMap = typeof window !== 'undefined' ? window.__jarvisBoard?.magpieModelsById : null
  if (boardMap && typeof boardMap.get === 'function') {
    const entry = boardMap.get(raw)
    if (entry) return entry.shortLabel || entry.label || raw
  }
  const hit = MODEL_CATALOG.find(m => m.id === raw)
  if (hit) return hit.shortLabel
  if (raw.toLowerCase().includes('siliconflow') && raw.toLowerCase().includes('deepseek')) return '极速直连 V4.1'
  if (raw.toLowerCase().includes('workbuddy') && raw.toLowerCase().includes('deepseek')) return 'Workbuddy V4.1'
  if (raw.toLowerCase().includes('deepseek-v4.1-flash')) return 'DeepSeek V4.1'
  if (raw.toLowerCase().includes('gemini-3.5-flash-lite')) return 'Gemini 3.5 Lite'
  return raw.split('/').pop() || raw
}

function parseQuotaPoolHarnessHint(task) {
  const pool = String(task?.quota_usage?.pool_name || '').trim()
  if (!pool) return null
  const head = pool.split('/')[0] || ''
  if (head.startsWith('harness:')) {
    const hid = head.slice('harness:'.length).trim()
    return hid ? {harnessId: hid, relayed: false, chain: [hid]} : null
  }
  if (head.startsWith('relay:')) {
    const rawChain = head.slice('relay:'.length).trim()
    const chain = rawChain.split('->').map(s => s.trim()).filter(Boolean)
    if (chain.length > 0) {
      return {
        harnessId: chain[chain.length - 1],
        relayed: chain.length > 1,
        chain
      }
    }
  }
  return null
}

function resolveTaskHarnessMeta(task, relayMetaMap = null) {
  if (!task || typeof task !== 'object') {
    return {harnessId: '', relayed: false, chain: [], attempts: [], escalatedToBoss: false}
  }
  const mapRef = relayMetaMap || (typeof window !== 'undefined' ? window.__jarvisBoard?.taskRelayMeta : null)
  const cached = (mapRef && typeof mapRef.get === 'function' && task.task_id)
    ? (mapRef.get(task.task_id) || null)
    : null
  const relay = task.relay_trace
    || task.final_result?.relay_trace
    || task.routing_decision?.relay_trace
    || cached?.relayTrace
    || null
  const poolHint = parseQuotaPoolHarnessHint(task)
  const attempts = Array.isArray(relay?.attempts) ? relay.attempts : []
  const attemptChain = attempts
    .map(a => String(a?.harness_id || a?.route || '').trim())
    .filter(Boolean)
  const chain = attemptChain.length > 0
    ? attemptChain
    : (Array.isArray(poolHint?.chain) ? poolHint.chain : [])
  const harnessId = String(
    task.harness_id
    || task.final_result?.harness_id
    || task.executor_ref?.harness_id
    || cached?.harnessId
    || relay?.final_route
    || relay?.final_harness
    || relay?.winner_harness
    || poolHint?.harnessId
    || (chain.length > 0 ? chain[chain.length - 1] : '')
  ).trim()
  const relayed = Boolean(
    relay?.triggered
    || relay?.relayed
    || relay?.fallback_used
    || attempts.length > 1
    || poolHint?.relayed
  )
  const escalatedToBoss = Boolean(relay?.escalated_to_boss)
  return {harnessId, relayed, chain, attempts, escalatedToBoss}
}

function friendlyAssistantLabel(task) {
  const mode = task?.routing_decision?.orchestration_mode
  if (mode === 'blind') return 'Jarvis 总管家 · 双盲对比'
  if (mode === 'review') return 'Jarvis 总管家 · 起草与评审'
  if (mode === 'parallel') return 'Jarvis 总管家 · 并行处理'
  if (mode === 'local') return 'Jarvis 总管家 · @本地 · 零上云断网模式'

  const meta = resolveTaskHarnessMeta(task)
  if (meta.harnessId && !['butler-core', 'magpie-direct', 'jarvis-react', 'fast-lane'].includes(meta.harnessId)) {
    if (meta.relayed && meta.chain.length > 1) {
      const chainText = meta.chain.map(h => friendlyExecutor(h)).join(' → ')
      return `Jarvis 总管家 · 接力 ${chainText}`
    }
    return meta.relayed
      ? `Jarvis 总管家 · 接力至 ${friendlyExecutor(meta.harnessId)}`
      : `Jarvis 总管家 · 调遣 ${friendlyExecutor(meta.harnessId)}`
  }

  const model = task?.selected_model || task?.preferred_model || task?.executor_ref?.model_id || ''
  const modelShort = friendlyModelLabel(model)
  const pinnedConcrete = Boolean(model && model !== 'auto' && model !== 'local' && String(model).includes('/'))
  const exec = task?.routing_decision?.target_executor
  if (pinnedConcrete && modelShort && !meta.relayed) {
    return `Jarvis 总管家 · ${modelShort}`
  }
  if (exec && ['codex', 'agy', 'antigravity', 'opencode', 'claude', 'agent-console'].includes(exec)) {
    return `Jarvis 总管家 · 调遣 ${friendlyExecutor(exec)}`
  }
  if (modelShort && (!exec || ['dsh', 'jarvis-react', 'fast-lane', 'magpie'].includes(exec))) {
    return `Jarvis 总管家 · ${modelShort}`
  }
  return exec ? `Jarvis 总管家 · ${friendlyExecutor(exec)}` : (modelShort ? `Jarvis 总管家 · ${modelShort}` : 'Jarvis 总管家')
}

function stripMarkdownForSpeech(markdown) {
  let s = String(markdown || '')
  if (!s.trim()) return ''
  s = s.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
  s = s.replace(/```[\s\S]*?```/g, '，代码片段已略过，')
  s = s.replace(/\[!\[([^\]]*)\]\([^)]+\)\]\([^)]+\)/g, (_m, alt) => (alt ? `图片：${alt}，` : ''))
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt) => (alt ? `图片：${alt}，` : ''))
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  s = s.replace(/`([^`\n]+)`/g, '$1')
  s = s.replace(/^#{1,6}\s+/gm, '')
  s = s.replace(/[*_~>|]+/g, ' ')
  s = s.replace(/https?:\/\/\S+/gi, '')
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > 520 ? `${s.slice(0, 520)}…` : s
}

function formatTtlRemainingHuman(expiresAt, ttlSeconds = null, remainingSeconds = null) {
  if (remainingSeconds != null && Number.isFinite(Number(remainingSeconds))) {
    const rem = Math.round(Number(remainingSeconds))
    if (rem <= 0) return '已过期（需重审）'
    if (rem < 60) return `剩余 ${rem}s`
    if (rem < 3600) return `剩余 ${Math.ceil(rem / 60)} 分钟`
    return `剩余 ${(rem / 3600).toFixed(1)} 小时`
  }
  if (expiresAt) {
    const ms = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt)
    if (Number.isFinite(ms)) {
      const diffSec = Math.round((ms - Date.now()) / 1000)
      if (diffSec <= 0) return '已过期（需重审）'
      if (diffSec < 60) return `剩余 ${diffSec}s`
      if (diffSec < 3600) return `剩余 ${Math.ceil(diffSec / 60)} 分钟`
      return `剩余 ${(diffSec / 3600).toFixed(1)} 小时`
    }
  }
  if (ttlSeconds && Number(ttlSeconds) > 0) {
    const sec = Number(ttlSeconds)
    return sec >= 3600 ? `时效 ${Math.round(sec / 3600)} 小时` : `时效 ${Math.round(sec / 60)} 分钟`
  }
  return '长期有效'
}

function formatBytesHuman(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatSpeedHuman(speedBps, speedText) {
  if (speedText && String(speedText).trim()) return String(speedText).trim()
  const n = Number(speedBps)
  if (!Number.isFinite(n) || n <= 0) return '0.0 MB/s'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB/s`
  return `${(n / (1024 * 1024)).toFixed(2)} MB/s`
}

function formatEtaHuman(etaSeconds) {
  const n = Number(etaSeconds)
  if (!Number.isFinite(n) || n < 0) return '--'
  if (n === 0) return '0s'
  if (n < 60) return `${Math.round(n)}s`
  const m = Math.floor(n / 60)
  const s = Math.round(n % 60)
  if (m < 60) return `${m}m ${s}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

function isSafeRenderableImageUrl(rawUrl) {
  const u = String(rawUrl || '').trim()
  if (!u || u.length > 4096) return false
  if (/^https?:\/\/[^\s<>"'`]+$/i.test(u)) return true
  if (/^\/(?:jarvis|api|tasks|v2)\/[^\s<>"'`]+$/i.test(u)) return true
  if (/^data:image\/(?:png|jpe?g|webp|gif|avif|bmp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(u)) return true
  if (/^blob:/i.test(u)) return true
  return false
}

function isSafeLinkHref(rawUrl) {
  const u = String(rawUrl || '').trim()
  if (!u || u.length > 4096) return false
  if (/^https?:\/\/[^\s<>"'`]+$/i.test(u)) return true
  if (/^\/(?:jarvis|api|tasks|v2)\/[^\s<>"'`]+$/i.test(u)) return true
  return false
}

function resolveRenderableImageSrc(rawUrl) {
  const u = String(rawUrl || '').trim()
  if (/^https?:\/\//i.test(u)) {
    return `/jarvis/v1/image-proxy?url=${encodeURIComponent(u)}`
  }
  return u
}

function extractImageHostLabel(rawUrl) {
  const u = String(rawUrl || '').trim()
  if (u.startsWith('/')) return '本机产物'
  if (u.startsWith('data:')) return '内嵌图片'
  try {
    return new URL(u).hostname.replace(/^www\./i, '')
  } catch {
    return '网页图片'
  }
}

function renderPhotoCardHtml({alt = '', rawImgUrl = '', openUrl = '', sourceLabel = '', sourceUrl = ''}, {single = true} = {}) {
  const cleanUrl = String(rawImgUrl || '').trim()
  if (!isSafeRenderableImageUrl(cleanUrl)) return escapeHtml(alt || cleanUrl)
  const displaySrc = resolveRenderableImageSrc(cleanUrl)
  const fullOpenUrl = isSafeLinkHref(openUrl) ? openUrl : (isSafeLinkHref(cleanUrl) ? cleanUrl : displaySrc)
  const hostLabel = extractImageHostLabel(cleanUrl)
  const cleanAlt = String(alt || '').trim() || hostLabel
  const hasSeparateSource = sourceUrl && isSafeLinkHref(sourceUrl) && sourceUrl !== fullOpenUrl

  const sourceLinkHtml = hasSeparateSource
    ? `<a class="jarvis-photo-open-link" href="${escapeHtml(sourceUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${escapeHtml(sourceLabel || '来源')} ${pulseIconSvg('externalLink')}</a>`
    : ''
  const openFullLinkHtml = isSafeLinkHref(fullOpenUrl)
    ? `<a class="jarvis-photo-open-link" href="${escapeHtml(fullOpenUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">原图 ${pulseIconSvg('externalLink')}</a>`
    : ''

  return `
    <span class="jarvis-photo-card ${single ? 'is-single' : 'is-grid-item'}">
      <button type="button" class="jarvis-photo-frame" data-zoom-image="${escapeHtml(displaySrc)}" data-zoom-raw="${escapeHtml(fullOpenUrl)}" data-zoom-caption="${escapeHtml(cleanAlt)}" title="点击放大查看图片">
        <img class="jarvis-md-img" src="${escapeHtml(displaySrc)}" data-raw-image-url="${escapeHtml(cleanUrl)}" alt="${escapeHtml(cleanAlt)}" referrerpolicy="no-referrer" loading="lazy" decoding="async" />
        <span class="jarvis-photo-zoom-badge" aria-hidden="true">${pulseIconSvg('zoomIn')}<span>点击放大</span></span>
      </button>
      <span class="jarvis-photo-fallback">
        <span class="jarvis-photo-fallback-head">${pulseIconSvg('imageOff')}<span>图片未能内联加载</span></span>
        <span class="jarvis-sub">${escapeHtml(cleanAlt)} · ${escapeHtml(hostLabel)}</span>
        ${isSafeLinkHref(fullOpenUrl) ? `<a class="jarvis-photo-open-link" href="${escapeHtml(fullOpenUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">在新标签页打开原图 ${pulseIconSvg('externalLink')}</a>` : ''}
      </span>
      <span class="jarvis-photo-caption-bar">
        <span class="jarvis-photo-caption" title="${escapeHtml(cleanAlt)}">${escapeHtml(cleanAlt)}</span>
        <span class="jarvis-actions">
          ${sourceLinkHtml}
          ${openFullLinkHtml}
        </span>
      </span>
    </span>
  `
}

function extractStandalonePhotoItem(rawLine) {
  const trimmed = String(rawLine || '').trim()
  if (!trimmed || !trimmed.includes('![')) return null
  const withoutBullet = trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
  if (!withoutBullet.startsWith('![') && !withoutBullet.startsWith('[![')) return null

  let alt = ''
  let rawImgUrl = ''
  let openUrl = ''
  let tail = ''

  const linkedMatch = withoutBullet.match(/^\[!\[([^\]]*)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\s*(.*)$/)
  if (linkedMatch) {
    alt = linkedMatch[1] || ''
    rawImgUrl = linkedMatch[2] || ''
    openUrl = linkedMatch[3] || ''
    tail = (linkedMatch[4] || '').trim()
  } else {
    const imgMatch = withoutBullet.match(/^!\[([^\]]*)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\s*(.*)$/)
    if (!imgMatch) return null
    alt = imgMatch[1] || ''
    rawImgUrl = imgMatch[2] || ''
    tail = (imgMatch[3] || '').trim()
  }

  if (!isSafeRenderableImageUrl(rawImgUrl)) return null

  let sourceLabel = ''
  let sourceUrl = ''
  if (tail) {
    const srcMatch = tail.match(/^(?:[·—\-|（(]\s*)?\[([^\]]+)\]\(((?:[^\s()]+|\([^\s()]*\))+)\)\s*[）)]?$/)
    if (!srcMatch) return null
    sourceLabel = srcMatch[1] || '来源'
    sourceUrl = srcMatch[2] || ''
  }

  return {alt, rawImgUrl, openUrl, sourceLabel, sourceUrl}
}

function formatInlineMarkdown(raw) {
  const src = String(raw ?? '')
  if (!src) return ''

  const tokens = []
  const putToken = html => {
    const key = `\u0000JMD${tokens.length}\u0000`
    tokens.push(html)
    return key
  }

  // 1. Protect inline code spans first so `![alt](url)` inside backticks stays literal code
  let working = src.replace(/`([^`\n]+)`/g, (_m, code) =>
    putToken(`<code class="jarvis-md-inline-code">${escapeHtml(code)}</code>`)
  )

  // 2. Linked Markdown images: [![alt](imgUrl)](hrefUrl) on raw unescaped text (preserves ?id=...&pid=15.1 & @1192w)
  working = working.replace(
    /\[!\[([^\]]*)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"[^"]*")?\)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"[^"]*")?\)/g,
    (full, alt, imgUrl, hrefUrl) => {
      if (!isSafeRenderableImageUrl(imgUrl)) return full
      return putToken(renderPhotoCardHtml({alt, rawImgUrl: imgUrl, openUrl: hrefUrl}, {single: true}))
    }
  )

  // 3. Standard Markdown images: ![alt](imgUrl "optional title")
  working = working.replace(
    /!\[([^\]]*)\]\(((?:[^\s()]+|\([^\s()]*\))+)(?:\s+"([^"]*)")?\)/g,
    (full, alt, imgUrl, title) => {
      if (!isSafeRenderableImageUrl(imgUrl)) return full
      return putToken(renderPhotoCardHtml({alt: alt || title || '', rawImgUrl: imgUrl}, {single: true}))
    }
  )

  // 4. Standard Markdown links: [label](https://... or /jarvis/...)
  working = working.replace(
    /\[([^\]]+)\]\(((?:https?:\/\/|\/(?:jarvis|api|tasks)\/)(?:[^\s()]+|\([^\s()]*\))+)\)/g,
    (full, label, hrefUrl) => {
      if (!isSafeLinkHref(hrefUrl)) return full
      return putToken(`<a class="jarvis-md-link" href="${escapeHtml(hrefUrl)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${escapeHtml(label)}</a>`)
    }
  )

  // 5. Bare image URLs not inside Markdown syntax (e.g. https://.../photo.jpg@1192w)
  working = working.replace(
    /(^|[\s(])(https?:\/\/[^\s<>")]+?\.(?:jpe?g|png|webp|gif|avif)(?:\?[^\s<>")]*)?(?:@[\w.]+)?)(?=$|[\s),.!?])/gi,
    (full, lead, bareUrl) => {
      if (!isSafeRenderableImageUrl(bareUrl)) return full
      return `${lead}${putToken(renderPhotoCardHtml({alt: '', rawImgUrl: bareUrl}, {single: true}))}`
    }
  )

  // 6. Escape remaining plain text and format bold / italic
  let s = escapeHtml(working)
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')

  // 7. Restore protected HTML tokens
  s = s.replace(/\u0000JMD(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? '')
  return s
}

function structuredCardDedupeKey(card, fallbackIdx = 0) {
  if (!card || typeof card !== 'object') return `unknown:${fallbackIdx}`
  const variant = card.card_variant ? `:${card.card_variant}` : ''
  const id = card.card_id || card.decision_id || card.confirmation_id || card.candidate_id || card.job_id || ''
  if (id) return `${card.card_type || 'card'}${variant}::${id}`
  return `${card.card_type || 'card'}${variant}::${card.title || fallbackIdx}`
}

function mergeStructuredCardLists(...lists) {
  const map = new Map()
  let idx = 0
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || !raw.card_type) continue
      idx += 1
      const key = structuredCardDedupeKey(raw, idx)
      const prev = map.get(key)
      map.set(key, prev ? {...prev, ...raw} : raw)
    }
  }
  return Array.from(map.values())
}

function fastStringDigest(str) {
  const s = String(str || '')
  let h = 2166136261
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${s.length}:${(h >>> 0).toString(36)}`
}

class JarvisSingleStageController {
  constructor() {
    // Compact boot state (12x smaller via /jarvis/v1/conversations + lazy turns cache)
    this.conversations = []
    this.conversationTurnsCache = new Map() // convId -> Task[] (sorted ASC by seq)
    this._inflightConvFetches = new Map() // convId -> Promise
    this.hubConversationLinks = {}
    this.hubTaskIdToConvId = new Map()
    this.counts = {total: 0, active: 0, awaiting_confirmation: 0}
    this.quotasSummary = null
    this.state = null // Lightweight compatibility mirror

    this.assetsHealth = null
    this.auditEvents = null
    this.quotaLeaderboard = null
    this.personalPolicy = null
    this.extensionSunset = null
    this.auditRiskFilter = ''
    this.memoriesList = null
    this.memoryCandidates = null
    this.pendingCandidatesCount = 0
    this.candidateActionStates = new Map() // candidateId -> 'confirmed' | 'rejected'
    this.telemetrySummary = null
    this.decisionInbox = null
    this.memorySearchQuery = ''
    this.sandboxPreviewUrlCache = new Map() // cacheKey -> preview_url
    this._inflightSandboxPreviews = new Map() // cacheKey -> Promise<string>

    this.ws = null
    this.reconnectTimer = null
    this.lastSeq = 0
    this.epoch = ''
    this.hasFetchedState = false
    this.isFetchingState = false

    // Persistent stage shell & single-stage UI state
    this.persistentStageEl = null
    this._composerWasFocused = false
    this._composerSelStart = null
    this._composerSelEnd = null
    this._isSubmittingPrompt = false
    this.inlineStageActive = false
    this.activeSubView = 'chat' // 'chat' | 'assets' | 'audit' | 'quotas'
    this.activeConversationId = null
    this.isDraftNewConversation = false
    this.workbenchJarvisOnly = false
    this.wbFilterBtn = null
    this._isMountingInlineStage = false
    this.lastErrorMessage = null
    this.lastJarvisHubTaskId = ''
    this.terminalTaskIds = new Set()
    this.lastJarvisSubmitAt = 0
    this.lastJarvisCompleteAt = 0
    this._suppressAutoSwitchUntil = 0
    this._pinnedConvIdDuringAutoSwitch = null
    this._lastAutoArchiveSwitchAt = 0
    this._guardingVisibility = false
    this._lastScrolledConvId = null

    // Streaming O(1) delta state + rAF coalescing
    this.streamingReplies = new Map() // taskId -> { partialReply, stepText, participants: Map }
    this.pendingStreamTaskIds = new Set()
    this.streamRafId = null
    this.lastLiveCanvasUpdateAt = 0

    // Per-task indexed artifact & code stores (preserved cleanly across keyed turn patches)
    this.artifactStore = new Map() // key -> { key, taskId, kind, title, source, isStreamingPreview }
    this.codeStore = new Map() // key -> code string
    this.taskArtifactKeys = new Map() // taskId -> Set<key>
    this.taskCodeKeys = new Map() // taskId -> Set<key>
    this.activeArtifactKey = null
    this.canvasOpen = false
    this.canvasShowSource = false
    this.canvasStageTheme = 'checker' // 'light' | 'checker' | 'dark'
    this.pendingAttachments = [] // [{ id, filename, kind, mimeType, contentBase64, sizeBytes }]
    this.selectedModel = this.loadSavedModelPreference()
    this.selectedExecutor = ''
    this.draftPromptText = ''
    this.isComposingIme = false

    // 2-Level Searchable Magpie Model Picker state
    this.magpieModelGroups = []
    this.magpieModelsById = new Map()
    this.magpieDefaultModel = 'auto'
    this.magpieTotalModels = 0
    this.hasFetchedMagpieModels = false
    this.isFetchingMagpieModels = false
    this.modelPopoverOpen = false
    this.modelSearchQuery = ''
    this.isComposingModelSearch = false
    this.expandedModelGroups = new Set(['smart', 'auto'])
    this.applyMagpieModelsPayload({default_model: 'auto', groups: DEFAULT_MAGPIE_GROUPS}, {isFallback: true})

    // Chief Butler live status, Alice 3-tier + TTL permission grants & Boss Decision state
    this.butlerStatus = null
    this.butlerSchedules = null
    this.butlerCalendar = null
    this.butlerAssets = null
    this.butlerDecisions = null
    this.agentsStatus = null
    this.butlerAlerts = []
    this.butlerAlertsExpanded = false
    this.dismissedButlerAlertIds = new Set()
    this.permissionGrants = []
    this.grantsPopoverOpen = false
    this.approvalActionStates = new Map() // key -> { decision, ttlSeconds, expiresAt }
    this.bossDecisionStates = new Map() // key -> { choice, label }
    this.taskRelayMeta = new Map() // taskId -> { harnessId, dispatchMode, relayTrace }

    // Voice Entry (语音派活) & Voice Report (语音汇报) state
    this.autoVoiceReport = this.loadAutoVoiceReportPreference()
    this.isListeningVoice = false
    this._speechRec = null
    this._voiceBaseText = ''
    this.speakingTaskId = null
    this._spokenTaskIds = new Set()

    window.__jarvisBoard = this
    this.isStandalonePage = document.documentElement?.dataset?.jarvisStandalone === '1'
    this.standaloneSearchQuery = ''
    this.standaloneStatusFilter = 'all'
    this.standaloneNeedsAuth = false
    this.wsConnected = false

    if (this.isStandalonePage) {
      this.initStandalonePage()
    } else {
      this.upgradeHeaderTrigger()
      this.mountConsoleBridgeOnly()
      this.handleDeepLinkOnLoad()
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 0. Standalone /jarvis Dedicated Page Lifecycle
  // ─────────────────────────────────────────────────────────────────────────

  initStandalonePage() {
    this.applyStandaloneInitialMode()

    const brandEmblem = document.getElementById('jsa-brand-emblem')
    if (brandEmblem) brandEmblem.innerHTML = renderPulseEmblemSvg(22, 'jsabrand')
    const unlockEmblem = document.getElementById('jsa-unlock-emblem')
    if (unlockEmblem) unlockEmblem.innerHTML = renderPulseEmblemSvg(34, 'jsaunlock')

    const modeBtn = document.getElementById('jsa-mode-toggle')
    modeBtn?.addEventListener('click', () => {
      const cur = document.documentElement.dataset.mode === 'light' ? 'light' : 'dark'
      this.setStandaloneMode(cur === 'dark' ? 'light' : 'dark')
    })

    const sidebarToggle = document.getElementById('jsa-sidebar-toggle')
    const backdrop = document.getElementById('jsa-sidebar-backdrop')
    const closeMobileSidebar = () => {
      document.body.classList.remove('jsa-sidebar-open')
      if (backdrop) backdrop.hidden = true
      sidebarToggle?.setAttribute('aria-expanded', 'false')
    }
    sidebarToggle?.addEventListener('click', () => {
      if (window.innerWidth <= 960) {
        const nextOpen = !document.body.classList.contains('jsa-sidebar-open')
        document.body.classList.toggle('jsa-sidebar-open', nextOpen)
        if (backdrop) backdrop.hidden = !nextOpen
        sidebarToggle.setAttribute('aria-expanded', String(nextOpen))
      } else {
        const nextCollapsed = !document.body.classList.contains('jsa-sidebar-collapsed')
        document.body.classList.toggle('jsa-sidebar-collapsed', nextCollapsed)
        sidebarToggle.setAttribute('aria-expanded', String(!nextCollapsed))
      }
    })
    backdrop?.addEventListener('click', closeMobileSidebar)

    // Topbar 7-tab segmented navigation
    document.getElementById('jsa-nav-tabs')?.addEventListener('click', ev => {
      const btn = ev.target?.closest?.('[data-jsa-subview]')
      const next = btn?.dataset?.jsaSubview
      if (!next) return
      this.switchStandaloneSubView(next)
    })

    // Sidebar controls: + 新建对话 / 刷新 / 搜索 / 状态筛选 / 对话项切换
    document.getElementById('jsa-new-conv-btn')?.addEventListener('click', () => {
      this.activeConversationId = `conv-web-${Date.now()}`
      this.isDraftNewConversation = true
      this.activeSubView = 'chat'
      this.canvasOpen = false
      this.activeArtifactKey = null
      this.lastErrorMessage = null
      this.syncStandaloneNav()
      this.renderStandaloneSidebar()
      this.mountInlineStageIntoDetail({forceRebuild: false})
      if (window.innerWidth <= 960) closeMobileSidebar()
      this.persistentStageEl?.querySelector('#jarvis-stage-prompt')?.focus()
    })

    document.getElementById('jsa-refresh-convs-btn')?.addEventListener('click', () => {
      void this.fetchConversations({refreshActiveTurns: true})
      void this.fetchButlerLiveStatus()
      void this.fetchPermissionGrants()
    })

    const searchInput = document.getElementById('jsa-conv-search')
    searchInput?.addEventListener('input', () => {
      this.standaloneSearchQuery = String(searchInput.value || '').trim().toLowerCase()
      this.renderStandaloneSidebar()
    })

    document.getElementById('jsa-conv-filters')?.addEventListener('click', ev => {
      const pill = ev.target?.closest?.('[data-jsa-filter]')
      const filter = pill?.dataset?.jsaFilter
      if (!filter || filter === this.standaloneStatusFilter) return
      this.standaloneStatusFilter = filter
      for (const p of document.querySelectorAll('#jsa-conv-filters [data-jsa-filter]')) {
        p.classList.toggle('active', p.dataset.jsaFilter === filter)
      }
      this.renderStandaloneSidebar()
    })

    document.getElementById('jsa-conv-list')?.addEventListener('click', ev => {
      const item = ev.target?.closest?.('[data-jsa-conv-id]')
      const convId = item?.dataset?.jsaConvId
      if (!convId) return
      this.isDraftNewConversation = false
      this.activeSubView = 'chat'
      if (this.activeConversationId !== convId) {
        this.activeConversationId = convId
        this.activeArtifactKey = null
        this.canvasOpen = false
        this.canvasShowSource = false
      }
      this.syncStandaloneNav()
      this.renderStandaloneSidebar()
      void this.ensureConversationTurnsLoaded(convId)
      this.mountInlineStageIntoDetail({forceRebuild: true})
      if (window.innerWidth <= 960) closeMobileSidebar()
    })

    // Unlock form (HttpOnly session cookie shared with Console)
    const unlockForm = document.getElementById('jsa-unlock-form')
    unlockForm?.addEventListener('submit', async ev => {
      ev.preventDefault()
      const tokenInput = document.getElementById('jsa-unlock-token')
      const submitBtn = document.getElementById('jsa-unlock-submit')
      const statusEl = document.getElementById('jsa-unlock-status')
      const val = String(tokenInput?.value || '').trim()
      if (!val) return
      if (submitBtn) submitBtn.disabled = true
      if (statusEl) statusEl.textContent = ''
      try {
        const res = await fetch('/api/console/session', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({token: val})
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok) {
          throw new Error(json?.error || `HTTP ${res.status}`)
        }
        if (tokenInput) tokenInput.value = ''
        this.setStandaloneUnlockVisible(false)
        this.hasFetchedState = false
        await this.ensureLoadedAndConnected()
        this.mountInlineStageIntoDetail({forceRebuild: true})
      } catch (err) {
        if (statusEl) statusEl.textContent = err?.message || '口令验证失败，请核对后重试'
        tokenInput?.focus()
      } finally {
        if (submitBtn) submitBtn.disabled = false
      }
    })

    // Global Escape & outside-click handling for popovers / lightbox
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        const lb = this.persistentStageEl?.querySelector('#jarvis-photo-lightbox')
        if (lb && !lb.hidden) {
          ev.preventDefault()
          this.closePhotoLightbox()
          return
        }
        if (this.grantsPopoverOpen) {
          ev.preventDefault()
          this.closeGrantsPopover()
          return
        }
        if (this.modelPopoverOpen) {
          ev.preventDefault()
          this.closeModelPopover({focusComposer: true})
        }
      }
    }, true)

    document.addEventListener('click', ev => {
      const target = ev.target
      if (!target?.closest) return
      if (this.modelPopoverOpen && !target.closest('#jarvis-model-popover') && !target.closest('#jarvis-model-picker-btn')) {
        this.closeModelPopover({focusComposer: false})
      }
      if (this.grantsPopoverOpen && !target.closest('#jarvis-grants-popover') && !target.closest('#jarvis-grants-pill')) {
        this.closeGrantsPopover()
      }
    }, true)

    // Parse standalone deep-link parameters (?tab=, ?conv=, ?hub_task=, ?new=1)
    const params = new URLSearchParams(window.location.search)
    const requestedTab = params.get('tab')
    const validTabs = new Set(['chat', 'butler', 'memory', 'inbox', 'assets', 'audit', 'quotas'])
    if (requestedTab && validTabs.has(requestedTab)) {
      this.activeSubView = requestedTab
    }
    const requestedConv = params.get('conv')
    const requestedHubTask = params.get('hub_task')
    const requestedNew = params.get('new') === '1'
    if (requestedNew) {
      this.isDraftNewConversation = true
      this.activeConversationId = `conv-web-${Date.now()}`
    } else if (requestedConv) {
      this.isDraftNewConversation = false
      this.activeConversationId = requestedConv
    }

    this.inlineStageActive = true
    this.syncStandaloneNav()
    this.syncStandaloneConnState('connecting', '连接中…')
    this.mountInlineStageIntoDetail({forceRebuild: true})

    void this.ensureLoadedAndConnected().then(() => {
      if (this.standaloneNeedsAuth) return
      if (requestedHubTask && this.hubTaskIdToConvId.has(requestedHubTask)) {
        this.activeConversationId = this.hubTaskIdToConvId.get(requestedHubTask)
        this.isDraftNewConversation = false
      } else if (!this.isDraftNewConversation && !this.activeConversationId && this.conversations.length > 0) {
        this.activeConversationId = this.conversations[0].id
      } else if (!this.isDraftNewConversation && this.conversations.length === 0) {
        this.isDraftNewConversation = true
        this.activeConversationId = `conv-web-${Date.now()}`
      }
      if (this.activeConversationId && !this.isDraftNewConversation) {
        void this.ensureConversationTurnsLoaded(this.activeConversationId)
      }
      this.renderStandaloneSidebar()
      this.mountInlineStageIntoDetail({forceRebuild: true})
      if (this.activeSubView !== 'chat') {
        void this.loadSubViewData(this.activeSubView)
      }
    })
  }

  applyStandaloneInitialMode() {
    let mode = 'dark'
    try {
      const saved = window.localStorage?.getItem(STANDALONE_MODE_STORAGE_KEY)
        || window.localStorage?.getItem('ac-mode')
        || window.localStorage?.getItem('mode')
      if (saved === 'light' || saved === 'dark') {
        mode = saved
      } else if (saved === 'system' && window.matchMedia?.('(prefers-color-scheme: light)')?.matches) {
        mode = 'light'
      }
    } catch {}
    this.setStandaloneMode(mode, {persist: false})
  }

  setStandaloneMode(mode, {persist = true} = {}) {
    const clean = mode === 'light' ? 'light' : 'dark'
    document.documentElement.dataset.mode = clean
    if (persist) {
      try { window.localStorage?.setItem(STANDALONE_MODE_STORAGE_KEY, clean) } catch {}
    }
    const labelEl = document.getElementById('jsa-mode-label')
    const iconEl = document.getElementById('jsa-mode-icon')
    if (labelEl) labelEl.textContent = clean === 'light' ? '浅色' : '深色'
    if (iconEl) {
      iconEl.innerHTML = clean === 'light'
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
    }
  }

  setStandaloneUnlockVisible(visible) {
    const locked = Boolean(visible)
    this.standaloneNeedsAuth = locked
    document.body.classList.toggle('jsa-is-locked', locked)
    const unlock = document.getElementById('jsa-unlock-view')
    const shell = document.getElementById('jsa-app-shell')
    const sidebarToggle = document.getElementById('jsa-sidebar-toggle')
    if (unlock) unlock.hidden = !locked
    if (shell) shell.hidden = locked
    if (sidebarToggle) {
      sidebarToggle.setAttribute('aria-expanded', locked ? 'false' : String(!document.body.classList.contains('jsa-sidebar-collapsed')))
    }
    if (locked) {
      this.syncStandaloneConnState('offline', '需配对')
      setTimeout(() => document.getElementById('jsa-unlock-token')?.focus(), 40)
    }
  }

  syncStandaloneConnState(state, label) {
    if (!this.isStandalonePage) return
    const pill = document.getElementById('jsa-conn-pill')
    const lbl = document.getElementById('jsa-conn-label')
    if (!pill) return
    pill.classList.remove('is-online', 'is-connecting', 'is-offline')
    pill.classList.add(state === 'online' ? 'is-online' : (state === 'offline' ? 'is-offline' : 'is-connecting'))
    if (lbl && label) lbl.textContent = label
  }

  syncStandaloneNav() {
    if (!this.isStandalonePage) return
    for (const btn of document.querySelectorAll('#jsa-nav-tabs [data-jsa-subview]')) {
      const isAct = btn.dataset.jsaSubView === this.activeSubView || btn.dataset.jsaSubview === this.activeSubView
      btn.classList.toggle('active', isAct)
      btn.setAttribute('aria-selected', String(isAct))
    }
  }

  switchStandaloneSubView(next) {
    if (!next || this.standaloneNeedsAuth) return
    this.activeSubView = next
    this.syncStandaloneNav()
    this.mountInlineStageIntoDetail({forceRebuild: false})
    if (next !== 'chat') {
      void this.loadSubViewData(next)
    }
  }

  renderStandaloneSidebar() {
    if (!this.isStandalonePage) return
    const listEl = document.getElementById('jsa-conv-list')
    if (!listEl) return

    const all = Array.isArray(this.conversations) ? this.conversations : []
    const activeCnt = all.filter(c => ['created', 'routed', 'running'].includes(c.status)).length
    const awaitCnt = all.filter(c => c.status === 'awaiting_confirmation').length
    const failCnt = all.filter(c => c.status === 'failed').length

    const setCnt = (id, n) => {
      const el = document.getElementById(id)
      if (el) el.textContent = String(n)
    }
    setCnt('jsa-cnt-all', all.length)
    setCnt('jsa-cnt-active', activeCnt)
    setCnt('jsa-cnt-awaiting', awaitCnt)
    setCnt('jsa-cnt-failed', failCnt)

    const q = this.standaloneSearchQuery
    const filtered = all.filter(c => {
      if (this.standaloneStatusFilter === 'active' && !['created', 'routed', 'running'].includes(c.status)) return false
      if (this.standaloneStatusFilter === 'awaiting' && c.status !== 'awaiting_confirmation') return false
      if (this.standaloneStatusFilter === 'failed' && c.status !== 'failed') return false
      if (q) {
        const hay = `${c.fullTitle || ''} ${c.title || ''} ${c.id || ''} ${c.latestTaskId || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    let nextListHtml = ''
    if (filtered.length === 0) {
      nextListHtml = `<div class="jsa-conv-empty">${all.length === 0 ? '暂无历史对话，点击上方「新建对话」开始' : '没有匹配当前筛选条件的对话'}</div>`
    } else {
      nextListHtml = filtered.map(c => {
        const isSel = !this.isDraftNewConversation && c.id === this.activeConversationId
        const isRunning = ['created', 'routed', 'running'].includes(c.status)
        const isAwaiting = c.status === 'awaiting_confirmation'
        const isFailed = c.status === 'failed'
        const dotCls = isRunning ? 'is-running' : (isAwaiting ? 'is-awaiting' : (isFailed ? 'is-failed' : 'is-completed'))
        const statusCls = isFailed ? 'is-failed' : (isAwaiting ? 'is-awaiting' : (isRunning ? 'is-running' : ''))
        const statusTxt = isFailed ? '出错了' : (isAwaiting ? '待确认' : (isRunning ? '回复中' : `${Math.max(1, c.turnCount || 1)} 轮`))
        const surfaceTag = c.sourceSurface === 'mac' ? 'Mac' : (c.sourceSurface === 'android' ? 'Android' : 'Web')
        const timeStr = c.updatedAt ? formatStandaloneRelTime(c.updatedAt) : ''
        const taskIdChip = c.latestTaskId
          ? `<span class="jsa-conv-task-id mono" title="最新任务 ID：${escapeHtml(c.latestTaskId)}">${escapeHtml(c.latestTaskId)}</span>`
          : `<span class="jsa-conv-task-id mono" title="会话 ID：${escapeHtml(c.id)}">${escapeHtml(c.id)}</span>`
        return `
          <button type="button" class="jsa-conv-item${isSel ? ' active' : ''}" role="option" aria-selected="${String(isSel)}" data-jsa-conv-id="${escapeHtml(c.id)}" title="${escapeHtml(c.fullTitle || c.title)}${c.latestTaskId ? ` (${c.latestTaskId})` : ''}">
            <div class="jsa-conv-row1">
              <i class="jsa-conv-dot ${dotCls}" aria-hidden="true"></i>
              <span class="jsa-conv-title">${escapeHtml(c.fullTitle || c.title || '未命名对话')}</span>
            </div>
            <div class="jsa-conv-meta">
              <span class="jsa-conv-status-text ${statusCls}">${escapeHtml(statusTxt)} · ${escapeHtml(surfaceTag)}</span>
              ${taskIdChip}
              <span class="mono">${escapeHtml(timeStr)}</span>
            </div>
          </button>
        `
      }).join('')
    }

    const listSig = fastStringDigest(nextListHtml)
    if (listEl.dataset.convListSig !== listSig) {
      const prevScroll = listEl.scrollTop
      listEl.dataset.convListSig = listSig
      listEl.innerHTML = nextListHtml
      listEl.scrollTop = prevScroll
    }

    this.syncStandaloneFooter()
  }

  syncStandaloneFooter() {
    if (!this.isStandalonePage) return
    const butlerEl = document.getElementById('jsa-sf-butler')
    const quotaEl = document.getElementById('jsa-sf-quota')
    if (butlerEl) {
      const st = this.butlerStatus
      if (st?.watchdog?.healthy === false) {
        butlerEl.textContent = '看门狗告警'
      } else if (st?.active_grants_count > 0) {
        butlerEl.textContent = `在线 · ${st.active_grants_count} 项授权`
      } else if (st) {
        butlerEl.textContent = '常驻在线 · 正常'
      } else {
        butlerEl.textContent = this.hasFetchedState ? '在线就绪' : '同步中…'
      }
    }
    if (quotaEl) {
      const q = this.quotasSummary
      const pct = q?.tightest_remaining_pct ?? q?.tightest_window_remaining_pct ?? q?.min_remaining_pct ?? q?.primary_remaining_pct
      quotaEl.classList.remove('is-ok', 'is-warn', 'is-err')
      if (pct != null && Number.isFinite(Number(pct))) {
        const rounded = Math.max(0, Math.min(100, Math.round(Number(pct))))
        quotaEl.textContent = `最低余量 ${rounded}%`
        quotaEl.classList.add(rounded >= 50 ? 'is-ok' : (rounded >= 20 ? 'is-warn' : 'is-err'))
      } else {
        quotaEl.textContent = this.hasFetchedState ? '正常' : '同步中…'
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 1. Header Trigger & Non-Embedded Console Bridge (dashboard.html)
  // ─────────────────────────────────────────────────────────────────────────

  upgradeHeaderTrigger() {
    const btn = document.getElementById('open-jarvis-btn')
    if (!btn) return
    btn.innerHTML = `${renderPulseEmblemSvg(15, 'topbtn', 'jarvis-btn-emblem')}<span>Jarvis</span>`
    btn.title = '打开 Jarvis 独立页面（按住 ⌘ 点击在新标签页打开）'
    btn.addEventListener('click', ev => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey) {
        window.open('/jarvis', '_blank', 'noopener')
      } else {
        window.location.assign('/jarvis')
      }
    })
  }

  mountConsoleBridgeOnly() {
    this.enhanceTaskTreeDom()
    this.enhanceV3TableRows()
    this.injectConsoleStandaloneOpenBanner()

    const tree = document.getElementById('task-tree')
    if (tree && typeof MutationObserver === 'function') {
      const treeObserver = new MutationObserver(() => {
        this.enhanceTaskTreeDom()
        this.enhanceV3TableRows()
      })
      treeObserver.observe(tree, {childList: true})
    }

    const detail = document.getElementById('task-detail')
    if (detail && typeof MutationObserver === 'function') {
      const detailObserver = new MutationObserver(() => {
        this.injectConsoleStandaloneOpenBanner()
      })
      detailObserver.observe(detail, {childList: true, attributes: true, attributeFilter: ['data-task-id']})
    }
  }

  injectConsoleStandaloneOpenBanner() {
    if (this.isStandalonePage) return
    const detail = document.getElementById('task-detail')
    if (!detail) return
    const headingEl = detail.querySelector('.detail-head h2, .detail-head h3, .detail-title, .original-title')
    const rawHeading = String(headingEl?.textContent || '').trim()
    if (!rawHeading.startsWith('[Jarvis]')) return
    const head = detail.querySelector('.detail-head') || headingEl?.parentElement
    if (!head || head.querySelector('.jarvis-open-standalone-link')) return
    const hubTaskId = String(detail.dataset.taskId || '').trim()
    const href = hubTaskId ? `/jarvis?hub_task=${encodeURIComponent(hubTaskId)}` : '/jarvis'
    const link = document.createElement('a')
    link.href = href
    link.className = 'btn outline sm jarvis-open-standalone-link'
    link.title = '在独立全屏页面打开此 Jarvis 对话'
    link.innerHTML = `${renderPulseEmblemSvg(14, 'link', 'jarvis-btn-emblem')}<span>在 Jarvis 独立页打开 ↗</span>`
    head.appendChild(link)
  }

  mountWorkbenchIntegration() {
    this.installWorkbenchJarvisFilterButton()
    this.enhanceTaskTreeDom()
    this.enhanceV3TableRows()
    this.enhanceTaskDetailDom()

    const tree = document.getElementById('task-tree')
    if (tree && typeof MutationObserver === 'function') {
      const treeObserver = new MutationObserver(() => {
        this.enhanceTaskTreeDom()
        this.enhanceV3TableRows()
      })
      treeObserver.observe(tree, {childList: true})
    }

    // Clear auto-archive pin on any real user navigation & handle Escape for popovers/lightbox
    document.addEventListener('keydown', ev => {
      if (ev.isTrusted) {
        this._suppressAutoSwitchUntil = 0
        this._pinnedConvIdDuringAutoSwitch = null
      }
      if (ev.key === 'Escape' && this.inlineStageActive) {
        const lb = this.persistentStageEl?.querySelector('#jarvis-photo-lightbox')
        if (lb && !lb.hidden) {
          ev.preventDefault()
          ev.stopPropagation()
          this.closePhotoLightbox()
          return
        }
        if (this.grantsPopoverOpen) {
          ev.preventDefault()
          ev.stopPropagation()
          this.closeGrantsPopover()
          return
        }
        if (this.modelPopoverOpen) {
          ev.preventDefault()
          ev.stopPropagation()
          this.closeModelPopover({focusComposer: true})
        }
      }
    }, true)

    // Clean Yielding across ALL themes + outside-click close for Magpie Model Popover
    document.addEventListener('click', ev => {
      if (ev.isTrusted) {
        this._suppressAutoSwitchUntil = 0
        this._pinnedConvIdDuringAutoSwitch = null
      }
      const target = ev.target
      if (!target?.closest) return

      if (
        this.modelPopoverOpen
        && !target.closest('#jarvis-model-popover')
        && !target.closest('#jarvis-model-picker-btn')
      ) {
        this.closeModelPopover({focusComposer: false})
      }
      if (
        this.grantsPopoverOpen
        && !target.closest('#jarvis-grants-popover')
        && !target.closest('#jarvis-grants-pill')
      ) {
        this.closeGrantsPopover()
      }

      if (target.closest('.v3-cb, .child-toggle-btn')) return
      const row = target.closest('#task-tree .task-node, .v3-table .v3-row')
      if (!row) return
      this._suppressAutoSwitchUntil = 0
      this._pinnedConvIdDuringAutoSwitch = null

      const isJarvisRow = this.isTaskRowElementJarvis(row)
      if (!isJarvisRow) {
        this.yieldToHostTaskDetail()
      } else {
        this.isDraftNewConversation = false
        const rowTaskId = String(row.dataset.taskId || '').trim()
        if (rowTaskId) {
          this.lastJarvisHubTaskId = rowTaskId
          if (this.hubTaskIdToConvId.has(rowTaskId)) {
            const targetConv = this.hubTaskIdToConvId.get(rowTaskId)
            if (targetConv && targetConv !== this.activeConversationId) {
              this.activeConversationId = targetConv
              this.activeArtifactKey = null
              this.canvasShowSource = false
              void this.ensureConversationTurnsLoaded(targetConv)
            }
          }
        }
      }
    }, true)

    const detail = document.getElementById('task-detail')
    if (detail && typeof MutationObserver === 'function') {
      const detailObserver = new MutationObserver(mutations => {
        if (this._isMountingInlineStage) return
        const hiddenChanged = mutations.some(m => m.type === 'attributes' && m.attributeName === 'hidden')
        if (hiddenChanged && this.inlineStageActive) {
          this.preserveInlineStageVisibility({allowArchiveSwitch: true})
        }
        const freezeChanged = mutations.some(m =>
          m.type === 'attributes' && ['inert', 'class', 'aria-busy'].includes(m.attributeName)
        )
        if (freezeChanged && this.inlineStageActive) {
          const ctx = this.detectJarvisContextInDetail(detail)
          if (ctx.isJarvis) {
            this.clearHostDetailFreeze(detail)
          }
        }
        const onlyHiddenOrFreeze = mutations.every(m =>
          m.type === 'attributes' && ['hidden', 'inert', 'class', 'aria-busy'].includes(m.attributeName)
        )
        if (!onlyHiddenOrFreeze) {
          this.enhanceTaskDetailDom()
        }
      })
      detailObserver.observe(detail, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ['data-task-id', 'hidden', 'inert', 'class', 'aria-busy']
      })
    }

    const emptyBanner = document.getElementById('task-filter-empty')
    if (emptyBanner && typeof MutationObserver === 'function') {
      const emptyObserver = new MutationObserver(() => {
        if (this._guardingVisibility || this._isMountingInlineStage) return
        if (this.inlineStageActive && !emptyBanner.hidden) {
          this.preserveInlineStageVisibility({allowArchiveSwitch: true})
        }
      })
      emptyObserver.observe(emptyBanner, {attributes: true, attributeFilter: ['hidden']})
    }

    if (typeof MutationObserver === 'function') {
      const themeObserver = new MutationObserver(() => {
        if (document.documentElement.dataset.theme === 'v3') {
          queueMicrotask(() => this.enhanceV3TableRows())
        }
      })
      themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']})
    }

    const searchInput = document.getElementById('t-search')
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        this.syncWorkbenchFilterButtonState()
      })
    }
  }

  isTaskRowElementJarvis(row) {
    if (!row) return false
    if (row.dataset.jarvisOrigin === '1') return true
    if (row.querySelector('.jarvis-origin-tag')) return true
    const tid = String(row.dataset.taskId || '').trim()
    if (tid && this.hubTaskIdToConvId.has(tid)) return true
    const titleText = String(row.querySelector('.title, .v3-title')?.textContent || '').trim()
    return titleText.startsWith('[Jarvis]')
  }

  isHubTaskIdJarvis(hubTaskId, detail) {
    const id = String(hubTaskId || '').trim()
    if (!id) return false
    if (this.hubTaskIdToConvId.has(id)) return true
    if (detail) {
      const headingEl = detail.querySelector('.detail-head h2, .detail-head h3, .detail-title, .original-title')
      const rawHeading = String(headingEl?.textContent || '').trim()
      if (rawHeading.startsWith('[Jarvis]')) return true
    }
    const escaped = CSS.escape(id)
    const treeNode = document.querySelector(`#task-tree .task-node[data-task-id="${escaped}"]`)
    if (treeNode && this.isTaskRowElementJarvis(treeNode)) return true
    const v3Row = document.querySelector(`.v3-table .v3-row[data-task-id="${escaped}"]`)
    if (v3Row && this.isTaskRowElementJarvis(v3Row)) return true
    return false
  }

  clearHostDetailFreeze(detail = document.getElementById('task-detail')) {
    if (!detail || !this.inlineStageActive) return
    this._isMountingInlineStage = true
    try {
      if (detail.hasAttribute('inert')) detail.removeAttribute('inert')
      if (detail.classList.contains('is-loading')) detail.classList.remove('is-loading')
      if (detail.getAttribute('aria-busy') === 'true') detail.setAttribute('aria-busy', 'false')
      const ta = this.persistentStageEl?.querySelector('#jarvis-stage-prompt')
      if (ta) {
        if (ta.disabled) ta.disabled = false
        if (ta.readOnly) ta.readOnly = false
      }
    } finally {
      queueMicrotask(() => {
        this._isMountingInlineStage = false
      })
    }
  }

  yieldToHostTaskDetail(detail = document.getElementById('task-detail')) {
    this.isDraftNewConversation = false
    this.inlineStageActive = false
    this.activeSubView = 'chat'
    this.canvasOpen = false
    this.modelPopoverOpen = false
    this.grantsPopoverOpen = false
    this.stopVoiceDictation()
    this.stopSpeaking()
    this.lastJarvisHubTaskId = ''
    this._suppressAutoSwitchUntil = 0
    this._pinnedConvIdDuringAutoSwitch = null
    this._composerWasFocused = false
    if (detail) {
      detail.classList.remove('jarvis-inline-host')
      delete detail.dataset.jarvisMountedKey
    }
  }

  preserveInlineStageVisibility({allowArchiveSwitch = false} = {}) {
    if (this.isStandalonePage) return
    if (!this.inlineStageActive || this._guardingVisibility) return
    const detail = document.getElementById('task-detail')
    const emptyBanner = document.getElementById('task-filter-empty')
    if (!detail) return

    const wasHidden = detail.hidden || Boolean(emptyBanner && !emptyBanner.hidden)
    this._guardingVisibility = true
    try {
      if (emptyBanner && !emptyBanner.hidden) emptyBanner.hidden = true
      if (detail.hidden) detail.hidden = false
      this.clearHostDetailFreeze(detail)
    } finally {
      queueMicrotask(() => {
        this._guardingVisibility = false
      })
    }

    if (!allowArchiveSwitch) return
    const activeBtn = document.querySelector('#t-queue [data-queue="active"]')
    const archiveBtn = document.querySelector('#t-queue [data-queue="archive"]')
    const viewArchiveBtn = document.getElementById('view-archive-matches')
    const isActiveQueue = activeBtn?.getAttribute('aria-pressed') === 'true'
    if (!isActiveQueue) return

    const activeCnt = Number(activeBtn?.querySelector('.n')?.textContent || '0')
    const archiveCnt = Number(archiveBtn?.querySelector('.n')?.textContent || '0')
    const now = Date.now()
    const recentlyActive = (now - this.lastJarvisSubmitAt < 120000) || (now - this.lastJarvisCompleteAt < 30000)
    const shouldSwitchToArchive = (wasHidden || activeCnt === 0)
      && !this.isDraftNewConversation
      && (archiveCnt > 0 || Boolean(viewArchiveBtn && !viewArchiveBtn.hidden))
      && (this.workbenchJarvisOnly || recentlyActive || Boolean(this.activeConversationId))

    if (shouldSwitchToArchive && now - this._lastAutoArchiveSwitchAt > 800) {
      const keepComposerFocus = this._composerWasFocused
        || document.activeElement === this.persistentStageEl?.querySelector('#jarvis-stage-prompt')
        || (now - this.lastJarvisSubmitAt < 5000)
      this._lastAutoArchiveSwitchAt = now
      this._pinnedConvIdDuringAutoSwitch = this.activeConversationId
      this._suppressAutoSwitchUntil = now + 3000
      if (archiveCnt > 0 && archiveBtn) {
        archiveBtn.click()
      } else if (viewArchiveBtn && !viewArchiveBtn.hidden) {
        viewArchiveBtn.click()
      }
      if (emptyBanner) emptyBanner.hidden = true
      detail.hidden = false
      this.clearHostDetailFreeze(detail)
      if (keepComposerFocus && this.activeSubView === 'chat') {
        this._composerWasFocused = true
        queueMicrotask(() => {
          const ta = this.persistentStageEl?.querySelector('#jarvis-stage-prompt')
          if (ta && ta.isConnected && !this.modelPopoverOpen) {
            ta.focus({preventScroll: true})
          }
        })
      }
    }
  }

  handleDeepLinkOnLoad() {
    const params = new URLSearchParams(window.location.search)
    const viewParam = params.get('view')
    const wantJarvis = viewParam === 'jarvis'
      || window.location.hash === '#jarvis'
      || params.get('jarvis_drawer') === '1'
      || window.location.hash === '#jarvis-drawer'

    if (wantJarvis && !this.isStandalonePage) {
      const nextParams = new URLSearchParams()
      if (params.get('hub_task')) nextParams.set('hub_task', params.get('hub_task'))
      if (params.get('conv')) nextParams.set('conv', params.get('conv'))
      if (params.get('tab')) nextParams.set('tab', params.get('tab'))
      const qs = nextParams.toString()
      window.location.replace(qs ? `/jarvis?${qs}` : '/jarvis')
    }
  }

  installWorkbenchJarvisFilterButton() {
    if (document.getElementById('jarvis-wb-filter-btn')) return
    const tLayout = document.getElementById('t-layout')
    const anchor = tLayout || document.getElementById('wb-filter-more')
    if (!anchor) return

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = 'jarvis-wb-filter-btn'
    btn.className = 'chip wb-jarvis-chip'
    btn.setAttribute('aria-pressed', 'false')
    btn.title = '一键筛选 Jarvis 对话并在主工作台直接展开多轮会话与实时画布'
    btn.innerHTML = '<i class="wb-jarvis-dot" aria-hidden="true"></i>Jarvis'
    btn.addEventListener('click', () => {
      if (this.workbenchJarvisOnly) {
        this.clearWorkbenchJarvisFilter()
      } else {
        this.activateJarvisWorkbenchView({preferExisting: true})
      }
    })
    if (tLayout) {
      tLayout.insertAdjacentElement('beforebegin', btn)
    } else {
      anchor.appendChild(btn)
    }
    this.wbFilterBtn = btn
    this.syncWorkbenchFilterButtonState()
  }

  syncWorkbenchFilterButtonState() {
    const searchInput = document.getElementById('t-search')
    const active = Boolean(searchInput && searchInput.value.trim() === '[Jarvis]')
    this.workbenchJarvisOnly = active
    if (this.wbFilterBtn) {
      this.wbFilterBtn.setAttribute('aria-pressed', String(active))
    }
  }

  enhanceTaskTreeDom() {
    const tree = document.getElementById('task-tree')
    if (!tree) return
    for (const node of tree.querySelectorAll('.task-node')) {
      const titleEl = node.querySelector('.title')
      if (!titleEl || titleEl.dataset.jarvisDecorated === '1') continue
      const raw = titleEl.textContent || ''
      if (!raw.startsWith('[Jarvis]')) continue
      titleEl.dataset.jarvisDecorated = '1'
      node.dataset.jarvisOrigin = '1'
      const cleanTitle = raw.replace(/^\[Jarvis\]\s*/, '') || 'Jarvis 对话'
      titleEl.textContent = cleanTitle
      titleEl.title = cleanTitle

      const row2Tags = node.querySelector('.card-row2-tags')
      if (row2Tags) {
        if (!row2Tags.querySelector('.jarvis-origin-tag')) {
          const badge = document.createElement('span')
          badge.className = 'tag jarvis-origin-tag'
          badge.textContent = 'Jarvis'
          badge.title = 'Jarvis 对话'
          row2Tags.prepend(badge)
        }
      } else {
        const badge = document.createElement('span')
        badge.className = 'tag jarvis-origin-tag'
        badge.textContent = 'Jarvis'
        badge.title = 'Jarvis 对话'
        titleEl.prepend(badge, document.createTextNode(' '))
      }
    }
  }

  enhanceV3TableRows() {
    const rows = document.querySelectorAll('.v3-table .v3-row')
    if (!rows.length) return
    for (const row of rows) {
      const titleCell = row.querySelector('.v3-c-title')
      const titleEl = row.querySelector('.v3-title')
      if (!titleCell || !titleEl) continue
      const raw = String(titleEl.textContent || '')
      const tid = String(row.dataset.taskId || '').trim()
      const hasBadge = Boolean(titleCell.querySelector('.jarvis-origin-tag'))
      const isJarvis = hasBadge
        || raw.startsWith('[Jarvis]')
        || Boolean(tid && this.hubTaskIdToConvId.has(tid))
      if (!isJarvis) continue

      row.dataset.jarvisOrigin = '1'
      if (raw.startsWith('[Jarvis]')) {
        const cleanTitle = raw.replace(/^\[Jarvis\]\s*/, '') || 'Jarvis 对话'
        titleEl.textContent = cleanTitle
        titleEl.title = cleanTitle
      }
      if (!hasBadge) {
        let tags = titleCell.querySelector('.card-row2-tags')
        if (!tags) {
          tags = document.createElement('div')
          tags.className = 'card-row2-tags'
          titleCell.append(tags)
        }
        const badge = document.createElement('span')
        badge.className = 'tag jarvis-origin-tag'
        badge.textContent = 'Jarvis'
        badge.title = 'Jarvis 对话'
        tags.prepend(badge)
      } else {
        const existingBadge = titleCell.querySelector('.jarvis-origin-tag')
        if (existingBadge && !existingBadge.title) existingBadge.title = 'Jarvis 对话'
      }
    }
  }

  activateJarvisWorkbenchView({targetHubTaskId = null, preferExisting = true} = {}) {
    const tasksTabBtn = document.querySelector('[data-tab="tasks"]') || document.getElementById('nav-workbench-btn')
    if (tasksTabBtn && tasksTabBtn.getAttribute('aria-selected') !== 'true') {
      tasksTabBtn.click()
    }
    const scopeMineBtn = document.querySelector('#t-scope [data-scope="mine"]')
    const scopeAllBtn = document.querySelector('#t-scope [data-scope="all"]')
    if (scopeAllBtn && scopeAllBtn.getAttribute('aria-pressed') !== 'true'
      && scopeMineBtn && scopeMineBtn.getAttribute('aria-pressed') !== 'true') {
      scopeMineBtn.click()
    }
    const searchInput = document.getElementById('t-search')
    if (searchInput) {
      searchInput.value = '[Jarvis]'
      searchInput.dispatchEvent(new Event('input', {bubbles: true}))
    }
    this.syncWorkbenchFilterButtonState()
    this.inlineStageActive = true
    this.activeSubView = 'chat'

    void this.ensureLoadedAndConnected().then(() => {
      if (!this.inlineStageActive) return
      if (targetHubTaskId && this.hubTaskIdToConvId.has(targetHubTaskId)) {
        this.activeConversationId = this.hubTaskIdToConvId.get(targetHubTaskId)
        this.isDraftNewConversation = false
      } else if (preferExisting && !this.isDraftNewConversation && !this.activeConversationId) {
        if (this.conversations.length > 0) this.activeConversationId = this.conversations[0].id
      }
      if (this.activeConversationId && !this.isDraftNewConversation) {
        void this.ensureConversationTurnsLoaded(this.activeConversationId)
      }
      this.mountInlineStageIntoDetail({forceRebuild: true})
    })

    const trySelect = attempt => {
      this.enhanceTaskTreeDom()
      const tree = document.getElementById('task-tree')
      if (!tree) return
      let targetNode = null
      if (targetHubTaskId) {
        targetNode = tree.querySelector(`.task-node[data-task-id="${CSS.escape(targetHubTaskId)}"]`)
      }
      if (!targetNode) {
        targetNode = tree.querySelector('.task-node[data-jarvis-origin="1"]') || tree.querySelector('.task-node')
      }
      if (targetNode) {
        if (!targetNode.classList.contains('active')) {
          targetNode.click()
        } else {
          this.enhanceTaskDetailDom()
        }
        return
      }
      const archiveBtn = document.querySelector('#t-queue [data-queue="archive"]')
      const archiveCnt = Number(archiveBtn?.querySelector('.n')?.textContent || '0')
      if (archiveBtn && archiveBtn.getAttribute('aria-pressed') !== 'true' && archiveCnt > 0) {
        archiveBtn.click()
      }
      if (attempt < 10) {
        setTimeout(() => trySelect(attempt + 1), 220)
      } else {
        // Zero existing Jarvis tasks -> mount clean new-chat stage directly in #task-detail
        this.isDraftNewConversation = true
        if (!this.activeConversationId) this.activeConversationId = `conv-web-${Date.now()}`
        this.mountInlineStageIntoDetail({forceRebuild: true})
      }
    }
    setTimeout(() => trySelect(0), 220)
  }

  clearWorkbenchJarvisFilter() {
    const searchInput = document.getElementById('t-search')
    if (searchInput && searchInput.value.trim() === '[Jarvis]') {
      searchInput.value = ''
      searchInput.dispatchEvent(new Event('input', {bubbles: true}))
    }
    this.syncWorkbenchFilterButtonState()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 2. Idempotent #task-detail Detection & Single-Stage Mounting
  // ─────────────────────────────────────────────────────────────────────────

  detectJarvisContextInDetail(detail) {
    const hubTaskId = String(detail.dataset.taskId || '').trim()

    // While auto-switching from empty active queue to archive after a Jarvis turn completes,
    // keep the user's completed conversation pinned on screen.
    if (
      this.inlineStageActive
      && this._suppressAutoSwitchUntil
      && Date.now() < this._suppressAutoSwitchUntil
      && this._pinnedConvIdDuringAutoSwitch
    ) {
      if (hubTaskId && this.isHubTaskIdJarvis(hubTaskId, detail)) {
        this.lastJarvisHubTaskId = hubTaskId
      }
      return {isJarvis: true, convId: this._pinnedConvIdDuringAutoSwitch, hubTaskId}
    }

    if (hubTaskId && this.hubTaskIdToConvId.has(hubTaskId)) {
      this.lastJarvisHubTaskId = hubTaskId
      return {isJarvis: true, convId: this.hubTaskIdToConvId.get(hubTaskId), hubTaskId}
    }

    const headingEl = detail.querySelector('.detail-head h2, .detail-head h3, .detail-title, .original-title')
    const rawHeading = String(headingEl?.textContent || '').trim()
    if (rawHeading.startsWith('[Jarvis]')) {
      const cleanTitle = rawHeading.replace(/^\[Jarvis\]\s*/, '').trim()
      const matchedConv = this.findConversationByTitle(cleanTitle)
      if (hubTaskId) this.lastJarvisHubTaskId = hubTaskId
      return {isJarvis: true, convId: matchedConv?.id || null, hubTaskId}
    }

    const activeRow = document.querySelector('.v3-table .v3-row.is-sel')
      || document.querySelector('#task-tree .task-node.active')
    const activeRowTaskId = String(activeRow?.dataset?.taskId || '').trim()
    const activeRowMatchesDetail = Boolean(activeRow && (!hubTaskId || activeRowTaskId === hubTaskId))
    if (activeRowMatchesDetail && this.isTaskRowElementJarvis(activeRow)) {
      const nodeHubId = activeRowTaskId || hubTaskId
      const mapped = nodeHubId ? this.hubTaskIdToConvId.get(nodeHubId) : null
      const cleanTitle = String(activeRow.querySelector('.title, .v3-title')?.textContent || '').trim()
      const matchedConv = mapped ? {id: mapped} : this.findConversationByTitle(cleanTitle)
      if (nodeHubId) this.lastJarvisHubTaskId = nodeHubId
      return {isJarvis: true, convId: matchedConv?.id || null, hubTaskId: nodeHubId}
    }

    // Clean Yielding: if #task-detail switched to a non-Jarvis task ID (via v1/v2/v3/v4, j/k, ⌘K,
    // notifications, or deep links) OR host just rendered a non-Jarvis .detail-card, yield immediately!
    const hasHostDetailCard = Boolean(detail.querySelector('.detail-card'))
    if (hubTaskId && !this.isHubTaskIdJarvis(hubTaskId, detail)) {
      if (hubTaskId !== this.lastJarvisHubTaskId || hasHostDetailCard) {
        return {isJarvis: false, convId: null, hubTaskId}
      }
    }
    if (hasHostDetailCard && rawHeading && !rawHeading.startsWith('[Jarvis]')) {
      return {isJarvis: false, convId: null, hubTaskId}
    }

    if (this.inlineStageActive && (this.isDraftNewConversation || this.activeSubView !== 'chat')) {
      return {isJarvis: true, convId: this.activeConversationId, hubTaskId}
    }

    return {isJarvis: false, convId: null, hubTaskId}
  }

  findConversationByTitle(cleanTitle) {
    if (!cleanTitle || this.conversations.length === 0) return null
    const stripped = cleanTitle.replace(/（\d+\s*轮）$/, '').replace(/…$/, '').trim()
    if (!stripped) return this.conversations[0] || null
    return this.conversations.find(g => {
      const full = g.fullTitle || g.title || ''
      return full.includes(stripped) || stripped.includes(full.slice(0, 14))
    }) || this.conversations[0] || null
  }

  enhanceTaskDetailDom() {
    const detail = document.getElementById('task-detail')
    if (!detail) return
    if (this.inlineStageActive && detail.hidden) {
      this.preserveInlineStageVisibility({allowArchiveSwitch: true})
    }

    const ctx = this.detectJarvisContextInDetail(detail)
    if (!ctx.isJarvis) {
      this.yieldToHostTaskDetail(detail)
      return
    }

    this.inlineStageActive = true
    this.clearHostDetailFreeze(detail)
    if (ctx.hubTaskId && this.isHubTaskIdJarvis(ctx.hubTaskId, detail)) {
      this.lastJarvisHubTaskId = ctx.hubTaskId
    }
    if (ctx.convId && !this.isDraftNewConversation) {
      if (this.activeConversationId !== ctx.convId) {
        this.activeConversationId = ctx.convId
        this.activeArtifactKey = null
        this.canvasShowSource = false
      }
    }

    if (!this.hasFetchedState) {
      void this.ensureLoadedAndConnected().then(() => {
        if (!this.inlineStageActive) return
        const refreshedCtx = this.detectJarvisContextInDetail(detail)
        if (!refreshedCtx.isJarvis) {
          this.yieldToHostTaskDetail(detail)
          return
        }
        if (refreshedCtx.convId && !this.isDraftNewConversation) {
          this.activeConversationId = refreshedCtx.convId
        }
        if (this.activeConversationId && !this.isDraftNewConversation) {
          void this.ensureConversationTurnsLoaded(this.activeConversationId)
        }
        this.mountInlineStageIntoDetail({forceRebuild: true})
      })
      return
    }

    if (this.activeConversationId && !this.isDraftNewConversation && !this.conversationTurnsCache.has(this.activeConversationId)) {
      void this.ensureConversationTurnsLoaded(this.activeConversationId)
    }

    const mountKey = `${this.activeSubView}|${this.isDraftNewConversation ? 'draft' : (this.activeConversationId || '')}|${ctx.hubTaskId}|${this.canvasOpen ? '1' : '0'}`
    if (detail.querySelector(':scope > .jarvis-inline-stage[data-pulse-shell="1"]') && detail.dataset.jarvisMountedKey === mountKey) {
      return
    }
    this.mountInlineStageIntoDetail({forceRebuild: true, mountKey})
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 3. Networking: 12x Compact Boot + Lazy Per-Conv Cache + WS Delta Bus
  // ─────────────────────────────────────────────────────────────────────────

  async api(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase()
    const timeoutMs = Number(options.timeoutMs || (method === 'GET' ? 25000 : 120000))
    const timeoutSignal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : null
    const fetchOpts = {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Jarvis-Contract-Version': '1.0',
        ...(options.headers || {})
      },
      ...options
    }
    if (!fetchOpts.signal && timeoutSignal) fetchOpts.signal = timeoutSignal
    const res = await fetch(path, fetchOpts)
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.error || `HTTP ${res.status}`)
      err.status = res.status
      throw err
    }
    return json
  }

  loadSavedModelPreference() {
    try {
      const saved = String(window.localStorage?.getItem(MODEL_PREF_STORAGE_KEY) || '').trim()
      if (saved) return saved
    } catch {}
    return 'auto'
  }

  persistModelPreference(modelId) {
    const clean = String(modelId || 'auto').trim() || 'auto'
    this.selectedModel = clean
    try {
      window.localStorage?.setItem(MODEL_PREF_STORAGE_KEY, clean)
    } catch {}
  }

  normalizeMagpieModelItem(raw, fallbackGroup = 'other') {
    if (!raw || typeof raw !== 'object') return null
    const id = String(raw.id || '').trim()
    if (!id) return null
    const label = String(raw.label || raw.display_name || raw.name || id).trim()
    const provider = String(raw.provider || raw.owned_by || (id.includes('/') ? id.split('/')[0] : 'auto')).trim()
    const group = String(raw.group || fallbackGroup || provider || 'other').trim()
    const description = String(raw.description || raw.magpie_label || '').trim()
    const available = raw.available !== false && raw.disabled !== true
    const isDefault = Boolean(raw.default || raw.isDefault || id === 'auto')
    const shortLabel = id === 'auto'
      ? 'Auto · 智能路由'
      : (id === 'local' ? '@本地 · 零上云' : (raw.shortLabel || (label.length > 22 ? `${label.slice(0, 21)}…` : label)))
    const searchText = [
      id,
      label,
      group,
      provider,
      description,
      raw.search_text || raw.searchText || ''
    ].join(' ').toLowerCase()
    return {
      id,
      label,
      shortLabel,
      group,
      provider,
      description,
      searchText,
      available,
      isDefault
    }
  }

  applyMagpieModelsPayload(data, {isFallback = false} = {}) {
    if (!data || typeof data !== 'object') return
    if (data.default_model) {
      this.magpieDefaultModel = String(data.default_model).trim() || 'auto'
    }
    const groupsOut = []
    const byId = new Map()

    if (Array.isArray(data.groups) && data.groups.length > 0) {
      for (const g of data.groups) {
        if (!g || typeof g !== 'object') continue
        const gid = String(g.id || g.group || g.provider || `grp-${groupsOut.length}`).trim()
        const rawItems = Array.isArray(g.models) ? g.models : (Array.isArray(g.items) ? g.items : [])
        const models = rawItems
          .map(item => this.normalizeMagpieModelItem(item, gid))
          .filter(Boolean)
        if (models.length === 0) continue
        for (const m of models) byId.set(m.id, m)
        const defaultExpanded = Boolean(g.default_expanded ?? g.defaultExpanded)
        groupsOut.push({
          id: gid,
          label: String(g.label || g.name || gid).trim(),
          provider: String(g.provider || gid).trim(),
          description: String(g.description || '').trim(),
          defaultExpanded,
          models
        })
      }
    } else if (Array.isArray(data.models) && data.models.length > 0) {
      const grouped = new Map()
      for (const rawItem of data.models) {
        const item = this.normalizeMagpieModelItem(rawItem)
        if (!item) continue
        byId.set(item.id, item)
        if (!grouped.has(item.group)) grouped.set(item.group, [])
        grouped.get(item.group).push(item)
      }
      for (const [gid, models] of grouped.entries()) {
        groupsOut.push({
          id: gid,
          label: gid === 'smart' ? '智能路由 & 本地模式' : (gid === 'auto' ? 'Magpie 路由组 (auto/*)' : gid),
          provider: models[0]?.provider || gid,
          description: '',
          defaultExpanded: gid === 'smart' || gid === 'auto',
          models
        })
      }
    }

    // Ensure Auto & @本地 options always exist at top even if upstream omitted smart group
    if (!byId.has('auto') || !byId.has('local')) {
      const smartFallback = DEFAULT_MAGPIE_GROUPS[0]
      const missingModels = smartFallback.models
        .map(m => this.normalizeMagpieModelItem(data.auto_option && m.id === 'auto' ? data.auto_option : m, 'smart'))
        .filter(m => m && !byId.has(m.id))
      if (missingModels.length > 0) {
        for (const m of missingModels) byId.set(m.id, m)
        const existingSmart = groupsOut.find(g => g.id === 'smart')
        if (existingSmart) {
          existingSmart.models = [...missingModels, ...existingSmart.models]
        } else {
          groupsOut.unshift({
            id: 'smart',
            label: smartFallback.label,
            provider: 'auto',
            description: smartFallback.description,
            defaultExpanded: true,
            models: missingModels
          })
        }
      }
    }

    if (groupsOut.length > 0) {
      this.magpieModelGroups = groupsOut
      this.magpieModelsById = byId
      this.magpieTotalModels = Number(data.total_models || byId.size)
      if (!isFallback) {
        for (const g of groupsOut) {
          if (g.defaultExpanded) this.expandedModelGroups.add(g.id)
        }
      }
      const selectedEntry = byId.get(this.selectedModel)
      if (selectedEntry?.group) {
        this.expandedModelGroups.add(selectedEntry.group)
      }
    }
  }

  async fetchMagpieModels({force = false} = {}) {
    if (this.isFetchingMagpieModels) return
    if (this.hasFetchedMagpieModels && !force) return
    this.isFetchingMagpieModels = true
    try {
      const qs = force ? '?refresh=1' : ''
      let data = null
      try {
        data = await this.api(`/jarvis/v1/models${qs}`)
      } catch (err) {
        if (err?.status === 404) {
          data = await this.api(`/api/jarvis/models${qs}`)
        } else {
          throw err
        }
      }
      if (data && (Array.isArray(data.groups) || Array.isArray(data.models))) {
        this.hasFetchedMagpieModels = true
        this.applyMagpieModelsPayload(data, {isFallback: false})
        const detail = document.getElementById('task-detail')
        this.syncModelPickerButton(detail)
        if (this.modelPopoverOpen) {
          this.renderModelPopoverList(detail)
        }
      }
    } catch {
      // Keep fallback groups gracefully so offline/Airgap mode remains 100% functional
    } finally {
      this.isFetchingMagpieModels = false
    }
  }

  loadAutoVoiceReportPreference() {
    try {
      return window.localStorage?.getItem(AUTO_VOICE_REPORT_STORAGE_KEY) === '1'
    } catch {
      return false
    }
  }

  toggleAutoVoiceReport(detail = document.getElementById('task-detail')) {
    this.autoVoiceReport = !this.autoVoiceReport
    try {
      window.localStorage?.setItem(AUTO_VOICE_REPORT_STORAGE_KEY, this.autoVoiceReport ? '1' : '0')
    } catch {}
    if (!this.autoVoiceReport) {
      this.stopSpeaking()
    }
    this.syncVoiceButtons(detail)
  }

  async fetchPermissionGrants() {
    try {
      let data = null
      try {
        data = await this.api('/jarvis/v1/permissions/grants?include_expired=0')
      } catch (err) {
        if (err?.status === 404) {
          data = await this.api('/api/jarvis/permissions/grants').catch(() => null)
        }
      }
      if (data && typeof data === 'object') {
        const list = Array.isArray(data.grants) ? data.grants : (Array.isArray(data.items) ? data.items : [])
        this.permissionGrants = list.filter(g =>
          g && g.revoked !== true && g.status !== 'revoked' && g.status !== 'expired'
        )
        const detail = document.getElementById('task-detail')
        this.syncGrantsUi(detail)
      }
    } catch {}
  }

  async revokePermissionGrant(grantId) {
    const gid = String(grantId || '').trim()
    if (!gid) return
    const detail = document.getElementById('task-detail')
    try {
      this.lastErrorMessage = null
      await this.api(`/jarvis/v1/permissions/grants/${encodeURIComponent(gid)}`, {method: 'DELETE'})
      this.permissionGrants = this.permissionGrants.filter(g => String(g.grant_id || g.id) !== gid)
      this.syncGrantsUi(detail)
      await this.fetchPermissionGrants()
      if (this.activeSubView === 'butler' || this.activeSubView === 'inbox') {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    } catch (err) {
      this.lastErrorMessage = `撤销授权失败：${err.message}`
      this.syncErrorBanner(detail)
    }
  }

  async fetchButlerLiveStatus({refresh = false} = {}) {
    try {
      const statusUrl = refresh ? '/jarvis/v1/butler/status?refresh=1' : '/jarvis/v1/butler/status'
      const [butlerRes, agentsRes] = await Promise.all([
        this.api(statusUrl)
          .catch(err => (err?.status === 404 ? this.api('/jarvis/v1/butler').catch(() => null) : null)),
        this.api('/jarvis/v1/agents/status').catch(() => null)
      ])
      if (butlerRes && typeof butlerRes === 'object') {
        this.butlerStatus = butlerRes
        const incomingAlerts = Array.isArray(butlerRes.recent_alerts)
          ? butlerRes.recent_alerts
          : (Array.isArray(butlerRes.alerts)
            ? butlerRes.alerts
            : (Array.isArray(butlerRes.active_alerts) ? butlerRes.active_alerts : []))
        for (const rawAlert of incomingAlerts) {
          this.ingestButlerAlert(rawAlert, {silentVoice: true, skipDomSync: true})
        }
      }
      if (agentsRes && typeof agentsRes === 'object') {
        this.agentsStatus = agentsRes
      }
      const detail = document.getElementById('task-detail')
      this.syncButlerStrip(detail)
      this.syncButlerAlertsDom(detail)
      this.syncStandaloneFooter()
    } catch {}
  }

  ingestButlerAlert(raw, {silentVoice = false, skipDomSync = false} = {}) {
    if (!raw || typeof raw !== 'object') return
    if (raw.acknowledged === true || raw.status === 'acknowledged') return
    const id = String(raw.alert_id || raw.id || raw.decision_id || `alert-${raw.kind || raw.category || 'butler'}-${raw.title || raw.message || Date.now()}`)
    if (this.dismissedButlerAlertIds.has(id)) return

    const card = raw.card && typeof raw.card === 'object' ? raw.card : null
    const taskId = raw.task_id || raw.taskId || card?.task_id || raw.details?.task_id || null
    const decisionId = raw.decision_id || raw.decisionId || card?.decision_id || null

    if (taskId && (raw.details?.harness_id || raw.details?.relay_trace || raw.harness_id || raw.relay_trace)) {
      const prevMeta = this.taskRelayMeta.get(String(taskId)) || {}
      this.taskRelayMeta.set(String(taskId), {
        harnessId: raw.details?.harness_id || raw.harness_id || prevMeta.harnessId || '',
        dispatchMode: raw.details?.dispatch_mode || raw.dispatch_mode || prevMeta.dispatchMode || '',
        relayTrace: raw.details?.relay_trace || raw.relay_trace || prevMeta.relayTrace || null
      })
    }
    if (taskId && card) {
      const cachedTask = this.findCachedTaskById(String(taskId))
      if (cachedTask) {
        cachedTask.structured_cards = mergeStructuredCardLists(cachedTask.structured_cards, [card])
      }
    }

    const normalized = {
      id,
      kind: String(raw.kind || raw.category || raw.source || 'butler'),
      subsystem: String(raw.subsystem || raw.source_subsystem || card?.source_subsystem || ''),
      severity: String(raw.severity || raw.urgency || raw.level || 'info').toLowerCase(),
      title: String(raw.title || raw.headline || card?.title || '总管家准实时提醒'),
      summary: String(raw.summary || raw.message || raw.detail || card?.summary || ''),
      taskId: taskId ? String(taskId) : null,
      decisionId: decisionId ? String(decisionId) : null,
      requiresDecision: Boolean(raw.requires_decision || raw.requires_boss_decision || decisionId || card?.card_variant === 'boss_decision'),
      card,
      actions: Array.isArray(raw.actions) ? raw.actions : (Array.isArray(card?.actions) ? card.actions : []),
      createdAt: raw.created_at || raw.timestamp || new Date().toISOString()
    }
    const existingIdx = this.butlerAlerts.findIndex(a => a.id === id)
    if (existingIdx >= 0) {
      this.butlerAlerts[existingIdx] = normalized
    } else {
      this.butlerAlerts.unshift(normalized)
      if (this.butlerAlerts.length > 8) this.butlerAlerts.length = 8
      const shouldSpeak = !silentVoice
        && this.autoVoiceReport
        && (
          ['critical', 'high', 'warn', 'warning'].includes(normalized.severity)
          || ['schedule_fired', 'calendar_prep', 'watchdog_escalated', 'asset_expiring'].includes(normalized.kind)
          || normalized.requiresDecision
        )
      if (shouldSpeak) {
        this.speakText(`${normalized.title}。${normalized.summary}`)
      }
    }
    if (!skipDomSync) {
      const detail = document.getElementById('task-detail')
      this.syncButlerAlertsDom(detail)
      this.syncButlerStrip(detail)
      if (taskId && card && this.inlineStageActive && this.activeSubView === 'chat') {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    }
  }

  dismissButlerAlert(alertId) {
    const id = String(alertId || '').trim()
    if (!id) return
    this.dismissedButlerAlertIds.add(id)
    this.butlerAlerts = this.butlerAlerts.filter(a => a.id !== id)
    const detail = document.getElementById('task-detail')
    this.syncButlerAlertsDom(detail)
    this.syncButlerStrip(detail)
    if (!id.startsWith('alert-')) {
      void this.api(`/jarvis/v1/butler/alerts/${encodeURIComponent(id)}/ack`, {
        method: 'POST',
        body: JSON.stringify({acknowledged_by: 'owner'})
      }).catch(() => {})
    }
  }

  async ensureLoadedAndConnected() {
    if (!this.hasFetchedState && !this.isFetchingState) {
      await this.fetchConversations()
    }
    if (this.standaloneNeedsAuth) return
    void this.fetchMagpieModels()
    void this.fetchPermissionGrants()
    void this.fetchButlerLiveStatus()
    this.connectWs()
  }

  rebuildHubLinksIndex() {
    this.hubTaskIdToConvId.clear()
    for (const [convId, hubTaskId] of Object.entries(this.hubConversationLinks || {})) {
      if (hubTaskId) this.hubTaskIdToConvId.set(String(hubTaskId), String(convId))
    }
    for (const c of this.conversations) {
      if (c.hubTaskId) {
        this.hubConversationLinks[c.id] = String(c.hubTaskId)
        this.hubTaskIdToConvId.set(String(c.hubTaskId), String(c.id))
      }
    }
  }

  syncStateMirror() {
    this.state = {
      epoch: this.epoch,
      seq: this.lastSeq,
      counts: this.counts,
      quotas: this.quotasSummary,
      hub_conversation_links: this.hubConversationLinks,
      conversations: this.conversations,
      tasks: this.getAllCachedTasks()
    }
  }

  getAllCachedTasks() {
    const all = []
    for (const turns of this.conversationTurnsCache.values()) {
      for (const t of turns) all.push(t)
    }
    return all
  }

  findCachedTaskById(taskId) {
    const id = String(taskId || '')
    if (!id) return null
    for (const turns of this.conversationTurnsCache.values()) {
      const hit = turns.find(t => t.task_id === id)
      if (hit) return hit
    }
    return null
  }

  normalizeConversationSummary(c, links = {}) {
    const id = String(c.conversation_id || c.id || '').trim()
    const fullTitle = String(c.full_title || c.title || '未命名对话').replace(/\s+/g, ' ').trim()
    const hubTaskId = c.hub_task_id || links[id] || this.hubConversationLinks[id] || null
    return {
      id,
      hubTaskId,
      fullTitle,
      title: fullTitle.length > 44 ? `${fullTitle.slice(0, 44)}…` : fullTitle,
      turnCount: Number(c.turn_count ?? c.turnCount ?? 0),
      latestSeq: Number(c.latest_seq ?? c.latestSeq ?? 0),
      latestTaskId: c.latest_task_id || c.latestTaskId || null,
      status: c.status || 'completed',
      sourceSurface: c.source_surface || c.sourceSurface || 'web',
      executorId: c.executor_id || c.executorId || null,
      hasSvg: Boolean(c.has_svg ?? c.hasSvg),
      hasArtifact: Boolean(c.has_artifact ?? c.hasArtifact),
      updatedAt: c.updated_at || c.updatedAt || null
    }
  }

  async fetchConversations({refreshActiveTurns = false, forceRender = true} = {}) {
    this.isFetchingState = true
    try {
      this.lastErrorMessage = null
      const data = await this.api('/jarvis/v1/conversations?limit=30')
      this.hasFetchedState = true
      this.lastSeq = Math.max(this.lastSeq, Number(data.seq || 0))
      this.epoch = String(data.epoch || this.epoch || '')

      const links = data.hub_conversation_links && typeof data.hub_conversation_links === 'object'
        ? {...this.hubConversationLinks, ...data.hub_conversation_links}
        : {...this.hubConversationLinks}
      const rawConvs = Array.isArray(data.conversations) ? data.conversations : []
      this.conversations = rawConvs
        .map(c => this.normalizeConversationSummary(c, links))
        .filter(c => c.id)
        .sort((a, b) => b.latestSeq - a.latestSeq)

      this.hubConversationLinks = links
      this.rebuildHubLinksIndex()

      if (data.counts && typeof data.counts === 'object') {
        this.counts = {
          total: Number(data.counts.total ?? this.conversations.length),
          active: Number(data.counts.active ?? 0),
          awaiting_confirmation: Number(data.counts.awaiting_confirmation ?? 0)
        }
      } else {
        this.counts = {
          total: Number(data.total_conversations ?? this.conversations.length),
          active: this.conversations.filter(c => ['created', 'routed', 'running'].includes(c.status)).length,
          awaiting_confirmation: this.conversations.filter(c => c.status === 'awaiting_confirmation').length
        }
      }
      if (data.quotas && typeof data.quotas === 'object') {
        this.quotasSummary = data.quotas
      }

      this.syncStateMirror()
      this.enhanceV3TableRows()
      if (this.isStandalonePage) {
        this.setStandaloneUnlockVisible(false)
        this.syncStandaloneConnState('online', '已连接')
        this.renderStandaloneSidebar()
      }

      if (this.inlineStageActive && this.activeSubView === 'chat') {
        if (!this.isDraftNewConversation) {
          const exists = this.conversations.some(c => c.id === this.activeConversationId)
            || this.conversationTurnsCache.has(this.activeConversationId)
          if (!exists) {
            this.activeConversationId = this.conversations[0]?.id || null
          }
          if (this.activeConversationId && (refreshActiveTurns || !this.conversationTurnsCache.has(this.activeConversationId))) {
            void this.ensureConversationTurnsLoaded(this.activeConversationId, {force: refreshActiveTurns})
          }
        }
        if (forceRender) {
          this.mountInlineStageIntoDetail({forceRebuild: false})
        }
      }
    } catch (err) {
      if (err?.status === 404) {
        await this.fetchLegacyStateFallback({forceRender})
        return
      }
      if (err?.status === 401 && this.isStandalonePage) {
        this.setStandaloneUnlockVisible(true)
        return
      }
      if (this.isStandalonePage) {
        this.syncStandaloneConnState('offline', '连接异常')
      }
      this.lastErrorMessage = `拉取 Jarvis 状态失败（请先完成看板配对）：${err.message}`
      if (this.inlineStageActive && forceRender) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    } finally {
      this.isFetchingState = false
    }
  }

  // Fallback strictly for legacy Hub servers where /jarvis/v1/conversations returns 404
  async fetchLegacyStateFallback({forceRender = true} = {}) {
    try {
      this.lastErrorMessage = null
      const data = await this.api('/jarvis/v1/state?limit=40')
      this.hasFetchedState = true
      this.lastSeq = Math.max(this.lastSeq, Number(data.seq || 0))
      this.epoch = String(data.epoch || '')
      this.hubConversationLinks = {...this.hubConversationLinks, ...(data.hub_conversation_links || {})}
      this.counts = data.counts || {total: 0, active: 0, awaiting_confirmation: 0}
      if (data.quotas) this.quotasSummary = data.quotas

      const tasks = Array.isArray(data.tasks) ? data.tasks : []
      const byConv = new Map()
      for (const t of tasks) {
        const key = conversationKeyForTask(t)
        if (!key) continue
        if (!byConv.has(key)) byConv.set(key, [])
        byConv.get(key).push(t)
        if (['completed', 'failed', 'cancelled'].includes(t.status)) {
          this.terminalTaskIds.add(t.task_id)
          if (t.status === 'completed') this._spokenTaskIds.add(t.task_id)
          this.streamingReplies.delete(t.task_id)
          this.pendingStreamTaskIds.delete(t.task_id)
        } else {
          this.terminalTaskIds.delete(t.task_id)
        }
      }
      const groups = []
      for (const [convId, list] of byConv.entries()) {
        const asc = list.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
        this.conversationTurnsCache.set(convId, asc)
        groups.push(this.buildSummaryFromTurns(convId, asc))
      }
      groups.sort((a, b) => b.latestSeq - a.latestSeq)
      this.conversations = groups
      this.rebuildHubLinksIndex()
      this.syncStateMirror()
      this.enhanceV3TableRows()
      if (this.inlineStageActive && this.activeSubView === 'chat' && forceRender) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    } catch (err) {
      this.lastErrorMessage = `拉取 Jarvis 状态失败（请先完成看板配对）：${err.message}`
      if (this.inlineStageActive && forceRender) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    }
  }

  async ensureConversationTurnsLoaded(convId, {force = false} = {}) {
    const id = String(convId || '').trim()
    if (!id || this.isDraftNewConversation) return []
    if (!force && this.conversationTurnsCache.has(id)) {
      return this.conversationTurnsCache.get(id)
    }
    if (this._inflightConvFetches.has(id)) {
      return this._inflightConvFetches.get(id)
    }

    const promise = (async () => {
      try {
        const data = await this.api(`/jarvis/v1/conversations/${encodeURIComponent(id)}`)
        const canonicalId = String(data.conversation_id || id).trim() || id
        let turns = Array.isArray(data.turns) ? data.turns : []

        // Recover legacy single-turn task whose external_conversation_id was null
        if (turns.length === 0) {
          const summary = this.conversations.find(c => c.id === id)
          if (summary && summary.latestTaskId === id) {
            try {
              const single = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(id)}`)
              if (single?.task) turns = [single.task]
            } catch {}
          }
        }

        const resolvedId = String(turns[turns.length - 1]?.external_conversation_id || canonicalId || id).trim() || id
        if (resolvedId !== id) {
          this.conversations = this.conversations.filter(c => c.id !== id)
          this.conversationTurnsCache.delete(id)
          if (this.activeConversationId === id) {
            this.activeConversationId = resolvedId
          }
        }

        turns = [...turns].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
        // Merge with any newer real-time WS turns already cached for this conversation
        const existingCached = this.conversationTurnsCache.get(resolvedId)
        if (Array.isArray(existingCached) && existingCached.length > 0) {
          const byId = new Map(turns.map(t => [t.task_id, t]))
          const terminalStatuses = new Set(['completed', 'failed', 'cancelled'])
          for (const cached of existingCached) {
            const srv = byId.get(cached.task_id)
            if (!srv) {
              byId.set(cached.task_id, cached)
            } else if (
              Number(cached.seq || 0) > Number(srv.seq || 0)
              || (terminalStatuses.has(cached.status) && !terminalStatuses.has(srv.status))
            ) {
              byId.set(cached.task_id, cached)
            }
          }
          turns = Array.from(byId.values()).sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
        }
        for (const t of turns) {
          if (['completed', 'failed', 'cancelled'].includes(t.status)) {
            this.terminalTaskIds.add(t.task_id)
            if (t.status === 'completed') this._spokenTaskIds.add(t.task_id)
            this.streamingReplies.delete(t.task_id)
            this.pendingStreamTaskIds.delete(t.task_id)
          } else {
            this.terminalTaskIds.delete(t.task_id)
          }
        }
        if (turns.length > 0) {
          this.conversationTurnsCache.set(resolvedId, turns)
        }
        if (data.hub_task_id) {
          this.hubConversationLinks[resolvedId] = String(data.hub_task_id)
          this.hubTaskIdToConvId.set(String(data.hub_task_id), resolvedId)
        }
        if (turns.length > 0) {
          this.upsertConversationSummaryFromTurns(resolvedId, turns)
        }
        this.syncStateMirror()
        if (this.inlineStageActive && this.activeSubView === 'chat' && (this.activeConversationId === id || this.activeConversationId === resolvedId)) {
          this.mountInlineStageIntoDetail({forceRebuild: true})
        }
        return turns
      } catch (err) {
        if (err?.status === 404) {
          await this.fetchLegacyStateFallback({forceRender: true})
          return this.conversationTurnsCache.get(id) || []
        }
        this.lastErrorMessage = `加载对话内容失败：${err.message}`
        if (this.inlineStageActive && this.activeConversationId === id) {
          this.mountInlineStageIntoDetail({forceRebuild: false})
        }
        return this.conversationTurnsCache.get(id) || []
      } finally {
        this._inflightConvFetches.delete(id)
      }
    })()

    this._inflightConvFetches.set(id, promise)
    return promise
  }

  buildSummaryFromTurns(convId, ascTurns) {
    const greetingRe = /^(?:你好|您好|嗨|哈喽|在吗|在不在|hi|hello|hey|test|测试)$/i
    const first = ascTurns[0]
    const latest = ascTurns[ascTurns.length - 1]
    const picked = ascTurns.find(t => {
      const cleaned = String(t?.original_prompt || '').replace(/[\s，,。\.？?！!~～\-_、:：;；]+/g, '').trim()
      return cleaned && !greetingRe.test(cleaned)
    }) || first
    const fullTitle = String(picked?.original_prompt || '未命名对话').replace(/\s+/g, ' ').trim()
    // Derive conversation status strictly from the LATEST turn so historical orphaned running turns never lock the conversation
    const latestIsRunning = this.isTaskActivelyRunning(latest)
    const latestAwaiting = latest?.status === 'awaiting_confirmation'
    const resolvedStatus = latestAwaiting
      ? 'awaiting_confirmation'
      : (latestIsRunning ? 'running' : (['created', 'routed', 'running'].includes(latest?.status) ? 'completed' : (latest?.status || 'completed')))
    const hasSvg = ascTurns.some(t => /<svg\b[^>]*>[\s\S]*?<\/svg>/i.test(String(t.final_result?.summary_markdown || '')))
    const hasArtifact = hasSvg || ascTurns.some(t => /```(?:html|mermaid|svg)\b/i.test(String(t.final_result?.summary_markdown || '')))
    return {
      id: convId,
      hubTaskId: this.hubConversationLinks[convId] || null,
      fullTitle,
      title: fullTitle.length > 44 ? `${fullTitle.slice(0, 44)}…` : fullTitle,
      turnCount: ascTurns.length,
      latestSeq: Number(latest?.seq || 0),
      latestTaskId: latest?.task_id || null,
      status: resolvedStatus,
      sourceSurface: latest?.source_surface || 'web',
      executorId: latest?.routing_decision?.target_executor || null,
      hasSvg,
      hasArtifact,
      updatedAt: latest?.updated_at || latest?.created_at || null
    }
  }

  upsertConversationSummaryFromTurns(convId, ascTurns) {
    const nextSummary = this.buildSummaryFromTurns(convId, ascTurns)
    const idx = this.conversations.findIndex(c => c.id === convId)
    if (idx >= 0) {
      nextSummary.hubTaskId = nextSummary.hubTaskId || this.conversations[idx].hubTaskId
      this.conversations[idx] = nextSummary
    } else {
      this.conversations.unshift(nextSummary)
    }
    this.conversations.sort((a, b) => b.latestSeq - a.latestSeq)
    this.counts = {
      total: Math.max(this.counts.total, this.conversations.length),
      active: this.conversations.filter(c => ['created', 'routed', 'running'].includes(c.status)).length,
      awaiting_confirmation: this.conversations.filter(c => c.status === 'awaiting_confirmation').length
    }
  }

  connectWs() {
    if (this.ws) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/jarvis/v1/events?since=${this.lastSeq}&epoch=${encodeURIComponent(this.epoch)}`
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => {
      this.wsConnected = true
      if (this.isStandalonePage && !this.standaloneNeedsAuth) {
        this.syncStandaloneConnState('online', '已连接')
      }
    }
    ws.onmessage = ev => {
      try {
        const frame = JSON.parse(ev.data)
        this.handleWsFrame(frame)
      } catch {}
    }
    ws.onclose = () => {
      this.wsConnected = false
      if (this.ws === ws) this.ws = null
      if (this.isStandalonePage && !this.standaloneNeedsAuth) {
        this.syncStandaloneConnState('connecting', '重连中…')
      }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        if ((this.inlineStageActive || this.hasFetchedState) && !this.standaloneNeedsAuth) this.connectWs()
      }, 2500)
    }
  }

  handleWsFrame(frame) {
    if (!frame || typeof frame !== 'object') return
    if (typeof frame.seq === 'number' && !frame.payload?.streaming) {
      this.lastSeq = Math.max(this.lastSeq, frame.seq)
    }
    if (frame.event_type === 'resync_required') {
      void this.fetchConversations({refreshActiveTurns: true})
      return
    }
    if (frame.event_type === 'memory.candidate_updated') {
      if (this.activeSubView === 'memory' || this.activeSubView === 'inbox') {
        void this.loadSubViewData(this.activeSubView)
      }
      return
    }
    if (String(frame.event_type || '').startsWith('permission.') || String(frame.event_type || '').startsWith('grant.')) {
      void this.fetchPermissionGrants()
      if (this.activeSubView === 'butler') void this.loadSubViewData('butler')
      return
    }
    if (frame.event_type === 'butler.alert' || String(frame.event_type || '').startsWith('butler.')) {
      const alertPayload = frame.payload?.alert || (frame.event_type === 'butler.alert' ? frame.payload : null)
      if (alertPayload && typeof alertPayload === 'object') {
        this.ingestButlerAlert(alertPayload)
      }
      void this.fetchButlerLiveStatus()
      if (this.activeSubView === 'butler') void this.loadSubViewData('butler')
      return
    }

    if (frame.task_id && (frame.payload?.harness_id || frame.payload?.relay_trace || frame.payload?.dispatch_mode)) {
      const tid = String(frame.task_id)
      const prevMeta = this.taskRelayMeta.get(tid) || {}
      this.taskRelayMeta.set(tid, {
        harnessId: frame.payload.harness_id || prevMeta.harnessId || '',
        dispatchMode: frame.payload.dispatch_mode || prevMeta.dispatchMode || '',
        relayTrace: frame.payload.relay_trace || prevMeta.relayTrace || null
      })
    }

    const rawBossDecision = frame.payload?.boss_decision
    const bossCardFromPayload = rawBossDecision && typeof rawBossDecision === 'object'
      ? [{
          card_type: 'tiered_approval_card',
          card_variant: 'boss_decision',
          card_id: rawBossDecision.decision_id || `boss-dec-${frame.task_id || Date.now()}`,
          decision_id: rawBossDecision.decision_id || null,
          source_subsystem: rawBossDecision.source_subsystem || rawBossDecision.category || 'task_relay',
          task_id: rawBossDecision.task_id || frame.task_id || null,
          risk_level: 'L2',
          title: rawBossDecision.title || '自动接力已尝试所有路线，请主人拍板',
          summary: rawBossDecision.summary || '',
          failed_routes: Array.isArray(rawBossDecision.failed_routes) ? rawBossDecision.failed_routes : [],
          fallback_target: rawBossDecision.fallback_target || rawBossDecision.recommended_fallback || null,
          status: rawBossDecision.status || 'pending',
          actions: Array.isArray(rawBossDecision.actions) ? rawBossDecision.actions : []
        }]
      : null

    const incomingCards = mergeStructuredCardLists(
      frame.payload?.card ? [frame.payload.card] : null,
      bossCardFromPayload,
      frame.payload?.structured_cards,
      frame.payload?.cards
    )
    const incomingTaint = frame.payload?.taint_level || null

    if (frame.task_id && (incomingCards.length > 0 || incomingTaint)) {
      const tid = String(frame.task_id)
      const cachedTask = this.findCachedTaskById(tid)
      if (cachedTask) {
        if (incomingCards.length > 0) {
          cachedTask.structured_cards = mergeStructuredCardLists(
            cachedTask.structured_cards,
            cachedTask.cards,
            cachedTask.final_result?.structured_cards,
            cachedTask.final_result?.cards,
            incomingCards
          )
        }
        if (incomingTaint) {
          cachedTask.taint_level = incomingTaint
        }
      }
      if (!this.terminalTaskIds.has(tid)) {
        const prev = this.streamingReplies.get(tid) || {
          partialReply: '',
          stepText: '正在处理…',
          participants: new Map(),
          cards: [],
          taintLevel: null
        }
        if (incomingCards.length > 0) {
          prev.cards = mergeStructuredCardLists(prev.cards, incomingCards)
        }
        if (incomingTaint) prev.taintLevel = incomingTaint
        if (frame.payload?.step_text) prev.stepText = String(frame.payload.step_text)
        this.streamingReplies.set(tid, prev)
      } else if (incomingCards.length > 0 && cachedTask && this.inlineStageActive && this.activeSubView === 'chat') {
        // Background job progress update (e.g. download_job_card progress stream) on an existing turn
        const detail = document.getElementById('task-detail')
        const cardsWrap = detail?.querySelector(`[data-live-cards-id="${CSS.escape(tid)}"]`)
        if (cardsWrap) {
          const allCards = this.extractTaskStructuredCards(cachedTask, null)
          cardsWrap.innerHTML = this.renderStructuredCardsListHtml(allCards, cachedTask)
          cardsWrap.hidden = allCards.length === 0
        }
      }
      if (!frame.payload?.streaming && (frame.event_type === 'task.card' || frame.event_type === 'task.structured_card')) {
        this.scheduleStreamDomFlush(tid)
        return
      }
    }

    if (frame.payload?.streaming && frame.task_id) {
      const tid = String(frame.task_id)
      // Drop late throttled streaming frames for already-terminal tasks so streamingReplies stays clean
      const existingTask = this.findCachedTaskById(tid)
      if (
        this.terminalTaskIds.has(tid)
        || (existingTask && ['completed', 'failed', 'cancelled'].includes(existingTask.status))
      ) {
        this.streamingReplies.delete(tid)
        this.pendingStreamTaskIds.delete(tid)
        return
      }
      const prev = this.streamingReplies.get(tid) || {
        partialReply: '',
        stepText: '正在生成回复…',
        participants: new Map(),
        cards: [],
        taintLevel: null
      }
      if (incomingCards.length > 0) {
        prev.cards = mergeStructuredCardLists(prev.cards, incomingCards)
      }
      if (incomingTaint) prev.taintLevel = incomingTaint
      if (frame.payload.step_text) {
        prev.stepText = String(frame.payload.step_text)
      }
      const pid = String(frame.payload.participant_id || '').trim()
      if (pid) {
        const existingP = prev.participants.get(pid) || {
          participantId: pid,
          role: String(frame.payload.participant_role || '方案'),
          executor: String(frame.payload.participant_executor || pid),
          text: '',
          stepText: prev.stepText
        }
        existingP.text = applyStreamDelta(existingP.text, frame.payload)
        if (frame.payload.participant_role) existingP.role = String(frame.payload.participant_role)
        if (frame.payload.participant_executor) existingP.executor = String(frame.payload.participant_executor)
        if (frame.payload.step_text) existingP.stepText = String(frame.payload.step_text)
        prev.participants.set(pid, existingP)
      } else {
        prev.partialReply = applyStreamDelta(prev.partialReply, frame.payload)
      }
      this.streamingReplies.set(tid, prev)
      this.scheduleStreamDomFlush(tid)
      return
    }

    const terminalWsMap = {
      'task.completed': 'completed',
      'task.failed': 'failed',
      'task.cancelled': 'cancelled',
      'task.awaiting_confirmation': 'awaiting_confirmation'
    }
    if (terminalWsMap[frame.event_type] && frame.task_id) {
      const tid = String(frame.task_id)
      const nextSt = terminalWsMap[frame.event_type]
      const prevStream = this.streamingReplies.get(tid)
      if (nextSt !== 'awaiting_confirmation') {
        this.terminalTaskIds.add(tid)
      }
      this.streamingReplies.delete(tid)
      this.pendingStreamTaskIds.delete(tid)

      // Immediate 0ms post-reply unlock even before full task snapshot or GET /tasks/:id arrives!
      if (!frame.payload?.task) {
        const cached = this.findCachedTaskById(tid)
        if (cached) {
          const patched = {...cached, status: nextSt}
          if (nextSt === 'completed' && prevStream?.partialReply && !patched.final_result?.summary_markdown) {
            patched.final_result = {
              ...(patched.final_result || {}),
              summary_markdown: prevStream.partialReply
            }
          }
          this.upsertTaskInState(patched)
        } else if (this.inlineStageActive && this.activeSubView === 'chat') {
          this.syncComposerSendStop(document.getElementById('task-detail'), null)
        }
      }
    }

    if (frame.payload?.task) {
      const task = frame.payload.task
      if (['completed', 'failed', 'cancelled', 'awaiting_confirmation'].includes(task.status)) {
        if (['completed', 'failed', 'cancelled'].includes(task.status)) {
          this.terminalTaskIds.add(task.task_id)
        }
        this.streamingReplies.delete(task.task_id)
        this.pendingStreamTaskIds.delete(task.task_id)
      }
      this.upsertTaskInState(task)
      return
    }

    if (String(frame.event_type || '').startsWith('task.')) {
      if (frame.task_id) {
        void this.api(`/jarvis/v1/tasks/${encodeURIComponent(frame.task_id)}`)
          .then(res => { if (res?.task) this.upsertTaskInState(res.task) })
          .catch(() => {})
      } else {
        void this.fetchConversations({refreshActiveTurns: true})
      }
    }
  }

  scheduleStreamDomFlush(taskId) {
    this.pendingStreamTaskIds.add(taskId)
    if (this.streamRafId != null) return
    const flush = () => {
      this.streamRafId = null
      this.flushStreamingDomUpdates()
    }
    if (typeof requestAnimationFrame === 'function') {
      this.streamRafId = requestAnimationFrame(flush)
    } else {
      this.streamRafId = setTimeout(flush, 16)
    }
  }

  flushStreamingDomUpdates() {
    if (!this.inlineStageActive || this.activeSubView !== 'chat') {
      this.pendingStreamTaskIds.clear()
      return
    }
    const detail = document.getElementById('task-detail')
    const streamEl = detail?.querySelector('#jarvis-thread-stream')
    if (!detail || !streamEl) {
      this.pendingStreamTaskIds.clear()
      return
    }

    const dirtyIds = Array.from(this.pendingStreamTaskIds)
    this.pendingStreamTaskIds.clear()

    let updatedInPlace = false
    for (const taskId of dirtyIds) {
      const buf = this.streamingReplies.get(taskId)
      if (!buf) continue

      // In-place status badge update (0 DOM teardown)
      const statusBadge = detail.querySelector(`[data-live-status-id="${CSS.escape(taskId)}"]`)
      if (statusBadge && buf.stepText) {
        statusBadge.textContent = buf.stepText
      }

      // In-place participant columns update (0 DOM teardown of existing cards)
      if (buf.participants.size > 0) {
        const partWrap = detail.querySelector(`[data-live-participants-id="${CSS.escape(taskId)}"]`)
        if (partWrap) {
          partWrap.hidden = false
          for (const [pid, pState] of buf.participants.entries()) {
            const key = `${taskId}::${pid}`
            let bodyNode = partWrap.querySelector(`[data-part-live-key="${CSS.escape(key)}"]`)
            if (!bodyNode) {
              const card = document.createElement('div')
              card.className = 'jarvis-part-live-card'
              const head = document.createElement('div')
              head.className = 'jarvis-part-live-head'
              head.textContent = `${friendlyExecutor(pState.executor)} · ${pState.role}`
              bodyNode = document.createElement('div')
              bodyNode.className = 'jarvis-part-live-body'
              bodyNode.dataset.partLiveKey = key
              card.append(head, bodyNode)
              partWrap.append(card)
            }
            bodyNode.textContent = pState.text || pState.stepText
            updatedInPlace = true
          }
        }
      }

      // In-place Turn-1 pre-emptive StructuredCards update (0 DOM teardown of live stream or composer!)
      if (Array.isArray(buf.cards) && buf.cards.length > 0) {
        const cardsWrap = detail.querySelector(`[data-live-cards-id="${CSS.escape(taskId)}"]`)
        if (cardsWrap) {
          const cachedTask = this.findCachedTaskById(taskId)
          const mergedCards = this.extractTaskStructuredCards(cachedTask, buf)
          const sig = fastStringDigest(JSON.stringify(mergedCards))
          if (cardsWrap.dataset.cardsSig !== sig) {
            cardsWrap.dataset.cardsSig = sig
            cardsWrap.innerHTML = this.renderStructuredCardsListHtml(mergedCards, cachedTask || {task_id: taskId, status: 'running'})
            cardsWrap.hidden = mergedCards.length === 0
            updatedInPlace = true
          }
        }
      }

      // In-place single-lane streaming text node update (0 DOM teardown!)
      const liveTextEl = detail.querySelector(`[data-live-task-id="${CSS.escape(taskId)}"]`)
      if (liveTextEl) {
        const text = buf.partialReply || (buf.participants.size > 0 ? '' : buf.stepText)
        liveTextEl.textContent = text
        liveTextEl.hidden = !text
        updatedInPlace = true
      }

      // Progressive Live-Sketch SVG Preview inside right-side Canvas (throttled <= 5.5Hz)
      const now = performance.now()
      const probeText = buf.partialReply || Array.from(buf.participants.values()).map(p => p.text).join('\n')
      if (probeText.includes('<svg') && now - this.lastLiveCanvasUpdateAt >= 180) {
        this.lastLiveCanvasUpdateAt = now
        const liveSvg = progressiveAutoCloseSvg(probeText)
        if (liveSvg) {
          const liveKey = `${taskId}-live-svg`
          this.registerTaskArtifact(taskId, {
            key: liveKey,
            taskId,
            kind: 'svg',
            title: 'SVG 实时绘制中…',
            source: liveSvg,
            isStreamingPreview: true
          })
          this.activeArtifactKey = liveKey
          this.canvasOpen = true
          this.updateCanvasPaneInPlace(detail)
          this.syncHeaderCanvasButton(detail)
        }
      }
    }

    if (updatedInPlace) {
      const distFromBottom = streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight
      if (distFromBottom < 140) {
        streamEl.scrollTop = streamEl.scrollHeight
      }
    }
  }

  updateActiveTaskInPlace(detail, task) {
    if (!detail || !task?.task_id) return false
    const tid = CSS.escape(task.task_id)
    const card = detail.querySelector(`[data-assistant-task-id="${tid}"]`)
    if (!card) return false
    const liveTextEl = card.querySelector(`[data-live-task-id="${tid}"]`)
    if (!liveTextEl) return false

    card.dataset.taskStatus = task.status
    const dotEl = card.querySelector('.jarvis-status-dot')
    if (dotEl) dotEl.className = `jarvis-status-dot st-${task.status}`

    const nameTextEl = card.querySelector('.jarvis-assistant-label-text')
    if (nameTextEl) {
      nameTextEl.textContent = friendlyAssistantLabel(task)
    }

    const badgeEl = card.querySelector(`[data-live-status-id="${tid}"]`)
    if (badgeEl) {
      badgeEl.className = `jarvis-badge jarvis-st-${task.status}`
      const liveBuf = this.streamingReplies.get(task.task_id)
      if (!liveBuf?.stepText) {
        badgeEl.textContent = STATUS_LABELS[task.status] || task.status
      }
    }

    const bannerText = task.routing_decision?.cloud_egress_disclosure?.disclosure_banner
    if (bannerText) {
      let bannerEl = card.querySelector('.jarvis-egress-banner')
      if (!bannerEl) {
        bannerEl = document.createElement('div')
        bannerEl.className = 'jarvis-egress-banner'
        const topEl = card.querySelector('.jarvis-card-top')
        if (topEl) topEl.insertAdjacentElement('afterend', bannerEl)
        else card.prepend(bannerEl)
      }
      bannerEl.textContent = bannerText
    }

    const liveBuf = this.streamingReplies.get(task.task_id)
    const mergedCards = this.extractTaskStructuredCards(task, liveBuf)
    const cardsWrap = card.querySelector(`[data-live-cards-id="${tid}"]`)
    if (cardsWrap && mergedCards.length > 0) {
      const sig = fastStringDigest(JSON.stringify(mergedCards))
      if (cardsWrap.dataset.cardsSig !== sig) {
        cardsWrap.dataset.cardsSig = sig
        cardsWrap.innerHTML = this.renderStructuredCardsListHtml(mergedCards, task)
        cardsWrap.hidden = false
      }
    }
    if (!liveBuf?.partialReply && (!liveBuf?.participants || liveBuf.participants.size === 0)) {
      const step = liveBuf?.stepText || task.progress_summary?.current_step
      if (step) {
        liveTextEl.textContent = step
        liveTextEl.hidden = false
      }
    }

    this.syncComposerSendStop(detail, task)
    return true
  }

  upsertTaskInState(task) {
    if (!task || !task.task_id) return

    if (task.harness_id || task.relay_trace || task.final_result?.harness_id || task.final_result?.relay_trace) {
      const prevMeta = this.taskRelayMeta.get(task.task_id) || {}
      this.taskRelayMeta.set(task.task_id, {
        harnessId: task.harness_id || task.final_result?.harness_id || prevMeta.harnessId || '',
        dispatchMode: task.dispatch_mode || prevMeta.dispatchMode || '',
        relayTrace: task.relay_trace || task.final_result?.relay_trace || prevMeta.relayTrace || null
      })
    }

    const activeStatuses = ['created', 'routed', 'running']
    const terminalStatuses = ['completed', 'failed', 'cancelled']
    const activeRank = {created: 0, routed: 1, running: 2}
    const taskConvId = conversationKeyForTask(task)
    if (!taskConvId) return

    // Purge any stale ghost conversation keyed by `task.task_id` after `external_conversation_id`
    // transitions from null -> `conv-<task_id>` so sidebar never keeps a duplicate "回复中" row.
    if (task.task_id && taskConvId !== task.task_id) {
      const hadGhostConv = this.conversations.some(
        c => c.id === task.task_id || (c.latestTaskId === task.task_id && c.id !== taskConvId && Number(c.turnCount || 0) <= 1)
      )
      if (hadGhostConv) {
        this.conversations = this.conversations.filter(
          c => c.id !== task.task_id && !(c.latestTaskId === task.task_id && c.id !== taskConvId && Number(c.turnCount || 0) <= 1)
        )
      }
      if (this.conversationTurnsCache.has(task.task_id)) {
        const ghostTurns = (this.conversationTurnsCache.get(task.task_id) || []).filter(t => t.task_id !== task.task_id)
        if (ghostTurns.length === 0) this.conversationTurnsCache.delete(task.task_id)
        else this.conversationTurnsCache.set(task.task_id, ghostTurns)
      }
      if (this.activeConversationId === task.task_id) {
        this.activeConversationId = taskConvId
      }
    }

    const existingList = this.conversationTurnsCache.has(taskConvId)
      ? [...this.conversationTurnsCache.get(taskConvId)]
      : []
    const idx = existingList.findIndex(item => item.task_id === task.task_id)
    if (idx >= 0) {
      const existing = existingList[idx]
      const incomingSeq = Number(task.seq || 0)
      const existingSeq = Number(existing.seq || 0)
      // Never regress a newer/terminal snapshot with a late HTTP POST response
      if (terminalStatuses.includes(existing.status) && !terminalStatuses.includes(task.status) && incomingSeq <= existingSeq) {
        return
      }
      if (
        activeStatuses.includes(existing.status)
        && activeStatuses.includes(task.status)
        && activeRank[task.status] < activeRank[existing.status]
        && incomingSeq <= existingSeq
      ) {
        return
      }
      existingList[idx] = task
    } else {
      existingList.push(task)
    }

    if (terminalStatuses.includes(task.status)) {
      this.terminalTaskIds.add(task.task_id)
      this.streamingReplies.delete(task.task_id)
      this.pendingStreamTaskIds.delete(task.task_id)
    } else {
      this.terminalTaskIds.delete(task.task_id)
    }

    const canSpeakReply = task.status === 'completed'
      && Boolean(task.final_result?.summary_markdown)
      && !this._spokenTaskIds.has(task.task_id)
    if (canSpeakReply) {
      this._spokenTaskIds.add(task.task_id)
      if (
        this.autoVoiceReport
        && this.inlineStageActive
        && (!this.activeConversationId || taskConvId === this.activeConversationId)
      ) {
        this.speakText(task.final_result.summary_markdown, {taskId: task.task_id})
      }
    }

    existingList.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
    // Cache full conversation turns if already cached, active, or no conversation selected yet
    if (this.conversationTurnsCache.has(taskConvId) || taskConvId === this.activeConversationId || !this.activeConversationId) {
      this.conversationTurnsCache.set(taskConvId, existingList)
    }

    this.upsertConversationSummaryFromTurns(taskConvId, existingList)
    this.syncStateMirror()

    if (this.isDraftNewConversation && taskConvId === this.activeConversationId) {
      this.isDraftNewConversation = false
    }
    if (this.isStandalonePage) {
      this.renderStandaloneSidebar()
    }

    if (!this.inlineStageActive || this.activeSubView !== 'chat') return

    // Never touch the active stage for tasks belonging to another conversation
    if (this.activeConversationId && taskConvId !== this.activeConversationId) {
      return
    }

    const detail = document.getElementById('task-detail')
    // Strict 0 DOM teardown during live streaming: if this active task is already mounted, update in place!
    if (activeStatuses.includes(task.status) && this.updateActiveTaskInPlace(detail, task)) {
      return
    }

    if (terminalStatuses.includes(task.status)) {
      this.lastJarvisCompleteAt = Date.now()
    }

    // Persistent shell + keyed turn patch (0 <textarea> detachments!)
    this.mountInlineStageIntoDetail({forceRebuild: true})
    if (terminalStatuses.includes(task.status)) {
      this.preserveInlineStageVisibility({allowArchiveSwitch: true})
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 4. Per-Task Artifact / Code Indexing & Rich Markdown Rendering
  // ─────────────────────────────────────────────────────────────────────────

  registerTaskArtifact(taskId, art) {
    this.artifactStore.set(art.key, art)
    if (!this.taskArtifactKeys.has(taskId)) this.taskArtifactKeys.set(taskId, new Set())
    this.taskArtifactKeys.get(taskId).add(art.key)
  }

  registerTaskCode(taskId, codeKey, code) {
    this.codeStore.set(codeKey, code)
    if (!this.taskCodeKeys.has(taskId)) this.taskCodeKeys.set(taskId, new Set())
    this.taskCodeKeys.get(taskId).add(codeKey)
  }

  evictTaskStores(taskId) {
    const artKeys = this.taskArtifactKeys.get(taskId)
    if (artKeys) {
      for (const k of artKeys) this.artifactStore.delete(k)
      this.taskArtifactKeys.delete(taskId)
    }
    const cKeys = this.taskCodeKeys.get(taskId)
    if (cKeys) {
      for (const k of cKeys) this.codeStore.delete(k)
      this.taskCodeKeys.delete(taskId)
    }
  }

  pruneStoresToActiveTasks(activeTaskIds) {
    for (const tid of Array.from(this.taskArtifactKeys.keys())) {
      if (!activeTaskIds.has(tid)) this.evictTaskStores(tid)
    }
    for (const tid of Array.from(this.taskCodeKeys.keys())) {
      if (!activeTaskIds.has(tid)) this.evictTaskStores(tid)
    }
  }

  renderRichMarkdown(markdown, taskId) {
    const raw = String(markdown || '').replace(/\r\n/g, '\n')
    if (!raw.trim()) return ''

    const svgTokenRe = /```(?:svg|xml)?\s*\n?(<svg\b[^>]*>[\s\S]*?<\/svg>)\s*\n?```|(<svg\b[^>]*>[\s\S]*?<\/svg>)/gi
    const parts = []
    let cursor = 0
    let artifactSeq = 0
    let m
    while ((m = svgTokenRe.exec(raw)) !== null) {
      if (m.index > cursor) {
        parts.push(this.renderMarkdownChunk(raw.slice(cursor, m.index), taskId, () => ++artifactSeq))
      }
      const normalized = normalizeSvgForPreview(m[1] || m[2] || '')
      if (normalized) {
        artifactSeq += 1
        const key = `${taskId}-art-${artifactSeq}`
        const art = {
          key,
          taskId,
          kind: 'svg',
          title: `SVG 矢量画布 #${artifactSeq}`,
          source: normalized,
          isStreamingPreview: false
        }
        this.registerTaskArtifact(taskId, art)
        parts.push(this.renderInlineArtifactCard(art))
      }
      cursor = m.index + m[0].length
    }
    if (cursor < raw.length) {
      parts.push(this.renderMarkdownChunk(raw.slice(cursor), taskId, () => ++artifactSeq))
    }
    return parts.filter(Boolean).join('')
  }

  renderMarkdownChunk(chunk, taskId, nextArtifactId) {
    const lines = String(chunk || '').split('\n')
    const out = []
    let i = 0
    let codeSeq = 0

    while (i < lines.length) {
      const trimmed = lines[i].trim()
      if (!trimmed) {
        i += 1
        continue
      }

      // Fenced code / HTML / Mermaid block
      if (trimmed.startsWith('```')) {
        const lang = trimmed.slice(3).trim().toLowerCase()
        i += 1
        const buf = []
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          buf.push(lines[i])
          i += 1
        }
        if (i < lines.length) i += 1
        const code = buf.join('\n')

        if (lang === 'mermaid' && code.trim()) {
          const idx = nextArtifactId()
          const key = `${taskId}-art-${idx}`
          const art = {key, taskId, kind: 'mermaid', title: `Mermaid 图表 #${idx}`, source: code, isStreamingPreview: false}
          this.registerTaskArtifact(taskId, art)
          out.push(this.renderInlineArtifactCard(art))
          continue
        }
        if ((lang === 'html' || lang === 'htm') && /<(?:!doctype|html|head|body|canvas|style|script|svg|div|main|section)\b/i.test(code)) {
          const idx = nextArtifactId()
          const key = `${taskId}-art-${idx}`
          const art = {key, taskId, kind: 'html', title: `HTML 交互画布 #${idx}`, source: code, isStreamingPreview: false}
          this.registerTaskArtifact(taskId, art)
          out.push(this.renderInlineArtifactCard(art))
          continue
        }

        codeSeq += 1
        const codeKey = `${taskId}-code-${codeSeq}`
        this.registerTaskCode(taskId, codeKey, code)
        const highlighted = highlightCodePulse(code, lang)
        out.push(`
          <div class="jarvis-code-card">
            <div class="jarvis-code-head">
              <span>${escapeHtml((lang || 'text').toUpperCase())}</span>
              <button type="button" class="btn ghost sm" data-copy-code="${escapeHtml(codeKey)}">${pulseIconSvg('copy')}<span>复制代码</span></button>
            </div>
            <pre class="jarvis-code-pre"><code>${highlighted}</code></pre>
          </div>
        `)
        continue
      }

      // Heading
      const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/)
      if (hMatch) {
        const lv = hMatch[1].length
        out.push(`<h${lv + 2} class="jarvis-md-h jarvis-md-h${lv}">${formatInlineMarkdown(hMatch[2])}</h${lv + 2}>`)
        i += 1
        continue
      }

      // Blockquote
      if (trimmed.startsWith('>')) {
        const qLines = []
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''))
          i += 1
        }
        out.push(`<blockquote class="jarvis-md-quote">${formatInlineMarkdown(qLines.join('\n'))}</blockquote>`)
        continue
      }

      // Pipe table
      if (trimmed.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
        const splitRow = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
        const headers = splitRow(trimmed)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(splitRow(lines[i]))
          i += 1
        }
        out.push(`
          <div class="jarvis-table-wrap">
            <table class="jarvis-diff-table">
              <thead><tr>${headers.map(h => `<th>${formatInlineMarkdown(h)}</th>`).join('')}</tr></thead>
              <tbody>${rows.map(r => `<tr>${headers.map((_, idx) => `<td>${formatInlineMarkdown(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>
            </table>
          </div>
        `)
        continue
      }

      // Standalone Markdown image(s) or photo gallery (including numbered/bulleted photo lists)
      const firstPhoto = extractStandalonePhotoItem(lines[i])
      if (firstPhoto) {
        const photos = [firstPhoto]
        i += 1
        while (i < lines.length) {
          let look = i
          while (look < lines.length && !lines[look].trim()) look += 1
          if (look >= lines.length) break
          const nextPhoto = extractStandalonePhotoItem(lines[look])
          if (!nextPhoto) break
          photos.push(nextPhoto)
          i = look + 1
        }
        if (photos.length === 1) {
          out.push(renderPhotoCardHtml(photos[0], {single: true}))
        } else {
          out.push(`<div class="jarvis-photo-grid">${photos.map(p => renderPhotoCardHtml(p, {single: false})).join('')}</div>`)
        }
        continue
      }

      // List
      if (/^(?:[-*+]\s+|\d+[.)]\s+)/.test(trimmed)) {
        const ordered = /^\d+[.)]\s+/.test(trimmed)
        const items = []
        while (i < lines.length) {
          const lt = lines[i].trim()
          if (extractStandalonePhotoItem(lines[i])) break
          const lm = ordered ? lt.match(/^\d+[.)]\s+(.+)$/) : lt.match(/^[-*+]\s+(.+)$/)
          if (!lm) break
          items.push(`<li>${formatInlineMarkdown(lm[1])}</li>`)
          i += 1
        }
        if (items.length > 0) {
          out.push(ordered ? `<ol class="jarvis-md-list">${items.join('')}</ol>` : `<ul class="jarvis-md-list">${items.join('')}</ul>`)
          continue
        }
      }

      // Paragraph
      const para = []
      while (i < lines.length) {
        const lt = lines[i].trim()
        if (!lt || lt.startsWith('```') || /^(#{1,3})\s+/.test(lt) || lt.startsWith('>') || extractStandalonePhotoItem(lines[i]) || /^(?:[-*+]\s+|\d+[.)]\s+)/.test(lt)) {
          break
        }
        para.push(lines[i])
        i += 1
      }
      if (para.length > 0) {
        out.push(`<p class="jarvis-md-p">${formatInlineMarkdown(para.join('\n'))}</p>`)
      } else {
        i += 1
      }
    }

    return out.join('')
  }

  renderInlineArtifactCard(art) {
    const thumbHtml = art.kind === 'svg'
      ? `<div class="jarvis-artifact-thumb" data-open-artifact="${escapeHtml(art.key)}" title="点击在右侧实时画布中展开">
           <img src="data:image/svg+xml;base64,${utf8ToBase64(art.source)}" alt="${escapeHtml(art.title)}" />
         </div>`
      : ''
    return `
      <div class="jarvis-artifact-chip-card">
        ${thumbHtml}
        <div class="jarvis-artifact-chip-bar">
          <span class="jarvis-artifact-label"><i class="jarvis-artifact-kind-dot" aria-hidden="true"></i>${escapeHtml(art.title)}</span>
          <div class="jarvis-actions">
            <button type="button" class="btn tinted-iris sm" data-open-artifact="${escapeHtml(art.key)}">${pulseIconSvg('split')}<span>在右侧画布展开</span></button>
            <button type="button" class="btn outline sm" data-copy-artifact="${escapeHtml(art.key)}">${pulseIconSvg('copy')}<span>复制</span></button>
            <button type="button" class="btn outline sm" data-download-artifact="${escapeHtml(art.key)}">${pulseIconSvg('download')}<span>下载</span></button>
          </div>
        </div>
      </div>
    `
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 5. Persistent Stage Shell + Keyed Turn Reconciliation (0 <textarea> Detach)
  // ─────────────────────────────────────────────────────────────────────────

  ensureStageShellMounted(detail) {
    if (!detail) return null
    this.clearHostDetailFreeze(detail)
    const existing = detail.querySelector(':scope > .jarvis-inline-stage[data-pulse-shell="1"]')
    if (existing) {
      if (!detail.classList.contains('jarvis-inline-host')) {
        detail.classList.add('jarvis-inline-host')
      }
      this.persistentStageEl = existing
      return existing
    }

    // Create the persistent Pulse shell ONCE; if Hub overwrote #task-detail during a sidebar switch,
    // re-attach the exact existing shell element so <textarea> instance, draft & listeners persist!
    if (!this.persistentStageEl) {
      const wrap = document.createElement('template')
      wrap.innerHTML = `
        <section class="jarvis-inline-stage" data-pulse-shell="1" aria-label="Jarvis 单舞台工作区">
          <header class="jarvis-stage-header">
            <div class="jarvis-stage-title-group">
              <span class="jarvis-stage-emblem" aria-hidden="true">${renderPulseEmblemSvg(24, 'hdr')}</span>
              <div class="jarvis-stage-title-wrap">
                <h2 class="jarvis-stage-title" id="jarvis-stage-title">全新对话</h2>
                <div class="jarvis-sub" id="jarvis-stage-sub">正在连接 Jarvis…</div>
              </div>
            </div>
            <div class="jarvis-stage-controls">
              <button type="button" class="jarvis-header-quota" id="jarvis-header-quota" title="查看额度消耗概览" hidden></button>
              <div class="jarvis-subtabs" role="tablist" aria-label="Jarvis 视图切换">
                <button type="button" class="jarvis-subtab active" data-subview="chat">对话舞台</button>
                <button type="button" class="jarvis-subtab" data-subview="butler">总管家</button>
                <button type="button" class="jarvis-subtab" data-subview="memory">记忆审批</button>
                <button type="button" class="jarvis-subtab" data-subview="inbox">决策收件箱</button>
                <button type="button" class="jarvis-subtab" data-subview="assets">设备与能力</button>
                <button type="button" class="jarvis-subtab" data-subview="audit">操作审计</button>
                <button type="button" class="jarvis-subtab" data-subview="quotas">额度概览</button>
              </div>
              <div class="jarvis-grants-wrap">
                <button type="button" class="btn outline sm" id="jarvis-grants-pill" aria-haspopup="dialog" aria-expanded="false" title="查看或随时撤销已生效的事项长期授权与高危时效授权">${pulseIconSvg('shieldCheck')}<span id="jarvis-grants-pill-label">授权 (0)</span></button>
                <div class="jarvis-grants-popover" id="jarvis-grants-popover" role="dialog" aria-label="已生效事项授权管理" hidden>
                  <div class="jarvis-grants-head">
                    <span>已生效事项授权（长期 / 时效）</span>
                    <div class="jarvis-actions">
                      <button type="button" class="jarvis-mp-head-btn" id="jarvis-grants-refresh-btn" title="刷新授权列表">${pulseIconSvg('refresh')}</button>
                      <button type="button" class="jarvis-mp-head-btn" id="jarvis-grants-close-btn" title="关闭">${pulseIconSvg('close')}</button>
                    </div>
                  </div>
                  <div class="jarvis-grants-list" id="jarvis-grants-list"></div>
                </div>
              </div>
              <button type="button" class="btn outline sm jarvis-voice-auto-btn" id="jarvis-voice-auto-btn" aria-pressed="${String(Boolean(this.autoVoiceReport))}" title="开启后总管家回复与重要提醒将自动语音汇报">${pulseIconSvg('volume')}<span>语音汇报</span></button>
              <button type="button" class="btn outline sm" id="jarvis-toggle-canvas" hidden>${pulseIconSvg('split')}<span class="jarvis-toggle-canvas-label">画布</span></button>
              <button type="button" class="btn outline sm" id="jarvis-stage-new-conv">${pulseIconSvg('plus')}<span>新对话</span></button>
              <button type="button" class="btn ghost sm" id="jarvis-stage-refresh">${pulseIconSvg('refresh')}<span>刷新</span></button>
            </div>
          </header>

          <div class="jarvis-butler-strip" id="jarvis-butler-strip" aria-label="总管家实时态势条"></div>
          <div class="jarvis-butler-alerts" id="jarvis-butler-alerts" hidden></div>

          <div class="jarvis-egress-banner jarvis-stage-error" id="jarvis-stage-error" hidden></div>

          <div class="jarvis-stage-workspace" id="jarvis-stage-workspace">
            <div class="jarvis-chat-pane">
              <div class="jarvis-thread-stream" id="jarvis-thread-stream"></div>
              <div class="jarvis-composer-shell">
                <div class="jarvis-composer-box" id="jarvis-composer-dropzone">
                  <div id="jarvis-stage-autocomplete" class="jarvis-autocomplete" hidden></div>
                  <div id="jarvis-model-popover" class="jarvis-model-popover" role="dialog" aria-label="选择 Magpie 模型" hidden>
                    <div class="jarvis-mp-head">
                      <div class="jarvis-mp-search-wrap">
                        ${pulseIconSvg('search')}
                        <input type="search" id="jarvis-model-search-input" class="jarvis-mp-search" placeholder="搜索模型、渠道或家族（如 deepseek / gpt / gemini）…" autocomplete="off" spellcheck="false" />
                        <button type="button" id="jarvis-model-search-clear" class="jarvis-mp-clear-btn" title="清空搜索" hidden>${pulseIconSvg('close')}</button>
                      </div>
                      <button type="button" id="jarvis-model-toggle-all" class="jarvis-mp-head-btn" title="展开或收起全部分组">全展开</button>
                      <button type="button" id="jarvis-model-refresh-btn" class="jarvis-mp-head-btn" title="从 Magpie 实时刷新模型列表">${pulseIconSvg('refresh')}</button>
                    </div>
                    <div id="jarvis-model-popover-list" class="jarvis-mp-body" role="listbox" aria-label="Magpie 可选模型列表"></div>
                  </div>
                  <div id="jarvis-attach-chips" class="jarvis-attach-chips" hidden></div>
                  <div class="jarvis-voice-listening-strip" id="jarvis-voice-listening-strip" hidden>
                    <span id="jarvis-voice-listening-text">正在听写中文指令（可随时编辑文字）…</span>
                    <div class="jarvis-actions">
                      <button type="button" class="btn primary sm" data-voice-send-now="1">${pulseIconSvg('send')}<span>立即派活</span></button>
                      <button type="button" class="btn ghost sm" data-voice-stop-now="1">完成听写</button>
                    </div>
                  </div>
                  <textarea id="jarvis-stage-prompt" class="jarvis-composer-textarea" rows="1" placeholder="输入问题（Enter 发送 · Shift+Enter 换行 · @ 选模式 · 语音派活 · ⌘V 贴图）"></textarea>
                  <div class="jarvis-composer-bar">
                    <div class="jarvis-composer-left">
                      <button type="button" class="jarvis-pill" data-insert-directive="@双盲 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@双盲</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@评审 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@评审</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@深度 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@深度</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@本地 " title="Socket 级物理断网锁，0 字节外发云端"><i class="jarvis-pill-dot" aria-hidden="true"></i>@本地 断网</button>
                      <input type="hidden" id="jarvis-stage-model" value="${escapeHtml(this.selectedModel)}" />
                      <button type="button" id="jarvis-model-picker-btn" class="jarvis-model-picker-btn" aria-haspopup="dialog" aria-expanded="false" aria-label="选择 Magpie 模型">
                        <i class="jarvis-model-dot is-auto" id="jarvis-model-picker-dot" aria-hidden="true"></i>
                        <span class="jarvis-model-picker-label" id="jarvis-model-picker-label">${escapeHtml(friendlyModelLabel(this.selectedModel, this.magpieModelsById))}</span>
                        <span class="jarvis-model-caret" aria-hidden="true">${pulseIconSvg('chevronDown')}</span>
                      </button>
                      <select id="jarvis-stage-executor" class="jarvis-composer-select" aria-label="委派下属 Harness 或执行器">
                        <option value="">总管家自动调遣</option>
                        <option value="dsh">DSH</option>
                        <option value="codex">Codex</option>
                        <option value="agy">Antigravity</option>
                        <option value="opencode">OpenCode</option>
                        <option value="claude">Claude</option>
                        <option value="gemini">Gemini</option>
                        <option value="mac-local-executor">本机文件管家</option>
                        <option value="win-worker-executor">Windows 节点</option>
                        <option value="cloud-server-executor">云服务器</option>
                      </select>
                      <input type="file" id="jarvis-stage-file-input" hidden multiple />
                      <button type="button" class="btn ghost sm" id="jarvis-stage-attach-btn" title="附带图片或文件">${pulseIconSvg('paperclip')}<span>附带</span></button>
                      <button type="button" class="btn ghost sm" id="jarvis-voice-mic-btn" title="语音派活（Web Speech 中文听写）">${pulseIconSvg('mic')}<span id="jarvis-voice-mic-label">语音</span></button>
                    </div>
                    <div class="jarvis-composer-right">
                      <span class="jarvis-stream-pulse-indicator" id="jarvis-stream-indicator" hidden><i class="jarvis-stream-pulse-dot" aria-hidden="true"></i>生成中</span>
                      <button type="button" class="btn danger sm" id="jarvis-stage-stop-btn" hidden>${pulseIconSvg('stop')}<span>停止</span></button>
                      <button type="button" class="btn primary sm" id="jarvis-stage-send-btn">${pulseIconSvg('send')}<span>发送</span></button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <aside class="jarvis-canvas-pane" id="jarvis-canvas-pane" hidden></aside>
          </div>

          <div class="jarvis-photo-lightbox" id="jarvis-photo-lightbox" hidden>
            <div class="jarvis-lb-bar">
              <span class="jarvis-lb-title" id="jarvis-lb-title">图片预览</span>
              <div class="jarvis-actions">
                <a class="btn outline sm jarvis-link-btn" id="jarvis-lb-open-link" href="#" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${pulseIconSvg('externalLink')}<span>新标签页打开原图</span></a>
                <button type="button" class="btn ghost sm" id="jarvis-lb-close" title="关闭预览 (Esc)">${pulseIconSvg('close')}<span>关闭</span></button>
              </div>
            </div>
            <div class="jarvis-lb-stage" id="jarvis-lb-stage">
              <img class="jarvis-lb-img" id="jarvis-lb-img" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="" referrerpolicy="no-referrer" />
            </div>
          </div>

          <div class="jarvis-gov-pane" id="jarvis-subview-butler" hidden></div>
          <div class="jarvis-gov-pane" id="jarvis-subview-memory" hidden></div>
          <div class="jarvis-gov-pane" id="jarvis-subview-inbox" hidden></div>
          <div class="jarvis-gov-pane" id="jarvis-subview-assets" hidden></div>
          <div class="jarvis-gov-pane" id="jarvis-subview-audit" hidden></div>
          <div class="jarvis-gov-pane" id="jarvis-subview-quotas" hidden></div>
        </section>
      `
      this.persistentStageEl = wrap.content.firstElementChild
      this.bindShellEvents(this.persistentStageEl)
    }

    const stage = this.persistentStageEl
    const ta = stage.querySelector('#jarvis-stage-prompt')
    if (ta) {
      if (ta.disabled) ta.disabled = false
      if (ta.readOnly) ta.readOnly = false
      if (!ta.value && this.draftPromptText) {
        ta.value = this.draftPromptText
      }
    }
    const modelHidden = stage.querySelector('#jarvis-stage-model')
    if (modelHidden) modelHidden.value = this.selectedModel
    const execSel = stage.querySelector('#jarvis-stage-executor')
    if (execSel) execSel.value = this.selectedExecutor

    this._isMountingInlineStage = true
    try {
      detail.classList.add('jarvis-inline-host')
      this.clearHostDetailFreeze(detail)
      detail.replaceChildren(stage)
      if (this.modelPopoverOpen) {
        stage.querySelector('#jarvis-model-search-input')?.focus({preventScroll: true})
      } else if (
        this.activeSubView === 'chat'
        && ta
        && (this._composerWasFocused || (Date.now() - this.lastJarvisSubmitAt < 2500))
      ) {
        ta.focus({preventScroll: true})
        try {
          if (typeof this._composerSelStart === 'number' && typeof this._composerSelEnd === 'number') {
            const len = ta.value.length
            ta.setSelectionRange(Math.min(this._composerSelStart, len), Math.min(this._composerSelEnd, len))
          }
        } catch {}
      }
      this.autoGrowTextarea(ta)
    } finally {
      queueMicrotask(() => {
        this._isMountingInlineStage = false
      })
    }
    return stage
  }

  mountInlineStageIntoDetail({forceRebuild = false, mountKey = null} = {}) {
    const detail = document.getElementById('task-detail')
    if (!detail) return

    const emptyBanner = document.getElementById('task-filter-empty')
    if (emptyBanner) emptyBanner.hidden = true
    detail.hidden = false

    const stage = this.ensureStageShellMounted(detail)
    if (!stage) return

    // Resolve active conversation summary & cached turns
    if (!this.isDraftNewConversation) {
      const exists = this.conversations.some(c => c.id === this.activeConversationId)
        || this.conversationTurnsCache.has(this.activeConversationId)
      if (!exists) {
        this.activeConversationId = this.conversations[0]?.id || null
      }
    }

    const activeConvId = this.isDraftNewConversation ? null : this.activeConversationId
    const currentSummary = activeConvId
      ? (this.conversations.find(c => c.id === activeConvId) || null)
      : null
    const hasCachedTurns = Boolean(activeConvId && this.conversationTurnsCache.has(activeConvId))
    if (activeConvId && !hasCachedTurns && !this._inflightConvFetches.has(activeConvId)) {
      void this.ensureConversationTurnsLoaded(activeConvId)
    }
    const currentTurns = activeConvId ? (this.conversationTurnsCache.get(activeConvId) || []) : []
    const isLoadingTurns = Boolean(activeConvId && !hasCachedTurns && this._inflightConvFetches.has(activeConvId))

    // Capture user scroll position BEFORE mutating turns so background refreshes never yank reading position
    const streamEl = stage.querySelector('#jarvis-thread-stream')
    const wasNearBottom = !streamEl
      || (streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight) <= 96

    // 1. Keyed turn reconciliation (0 <textarea> detachments, 0 churn on untouched/streaming turns!)
    const didMutateTurns = this.patchConversationTurns(detail, currentTurns, {
      isLoading: isLoadingTurns
    })

    // 2. Reconcile active artifact selection for current conversation
    const artifactKeys = Array.from(this.artifactStore.keys())
    if (artifactKeys.length > 0) {
      if (!this.activeArtifactKey || !this.artifactStore.has(this.activeArtifactKey)) {
        this.activeArtifactKey = artifactKeys[artifactKeys.length - 1]
      }
    } else {
      this.activeArtifactKey = null
      this.canvasOpen = false
    }

    // 3. Patch stage header, subtabs, butler strip, alerts, grants, voice, error banner, attachments, model pill, composer CTA & canvas in place
    this.syncStageHeader(detail, currentSummary, currentTurns)
    this.syncButlerStrip(detail)
    this.syncButlerAlertsDom(detail)
    this.syncGrantsUi(detail)
    this.syncVoiceButtons(detail)
    this.syncErrorBanner(detail)
    this.syncAttachChips(detail)
    this.syncHeaderCanvasButton(detail)
    this.syncModelPickerButton(detail)

    const activeRunningTask = this.getActiveRunningTask(currentTurns)
    this.syncComposerSendStop(detail, activeRunningTask)

    // 4. Subviews visibility & signature-guarded content updates (0 scroll jumps / 0 polling flicker!)
    const patchGovPane = (el, isActive, renderFn) => {
      if (!el) return
      el.hidden = !isActive
      if (!isActive) return
      const html = renderFn()
      const sig = fastStringDigest(html)
      if (el.dataset.paneSig !== sig) {
        const prevTop = el.scrollTop
        el.dataset.paneSig = sig
        el.innerHTML = html
        el.scrollTop = prevTop
      }
    }
    const workspaceEl = stage.querySelector('#jarvis-stage-workspace')
    stage.dataset.activeSubview = this.activeSubView || 'chat'
    if (workspaceEl) workspaceEl.hidden = this.activeSubView !== 'chat'
    const butlerEl = stage.querySelector('#jarvis-subview-butler')
    const harvesterMount = butlerEl?.querySelector('#jarvis-butler-harvester-mount')
    patchGovPane(butlerEl, this.activeSubView === 'butler', () => this.renderButlerSubviewHtml())
    if (butlerEl && !butlerEl.hidden) {
      if (harvesterMount) {
        if (harvesterMount.parentElement !== butlerEl) butlerEl.appendChild(harvesterMount)
      } else {
        const mount = document.createElement('div')
        mount.id = 'jarvis-butler-harvester-mount'
        mount.className = 'hv-panel hv-panel-embedded'
        butlerEl.appendChild(mount)
        void import('/harvester-panel.js').then(mod => {
          if (!mount.isConnected) return
          const controller = mod.mountHarvesterPanel(mount, {compact: true, isReadOnly: () => false})
          void controller?.refresh?.({silent: true})
        }).catch(() => {})
      }
    }
    patchGovPane(stage.querySelector('#jarvis-subview-memory'), this.activeSubView === 'memory', () => this.renderMemoryHtml())
    patchGovPane(stage.querySelector('#jarvis-subview-inbox'), this.activeSubView === 'inbox', () => this.renderDecisionInboxHtml())
    patchGovPane(stage.querySelector('#jarvis-subview-assets'), this.activeSubView === 'assets', () => this.renderAssetsHtml())
    patchGovPane(stage.querySelector('#jarvis-subview-audit'), this.activeSubView === 'audit', () => this.renderAuditHtml())
    patchGovPane(stage.querySelector('#jarvis-subview-quotas'), this.activeSubView === 'quotas', () => this.renderQuotasHtml())
    for (const btn of stage.querySelectorAll('[data-subview]')) {
      btn.classList.toggle('active', btn.dataset.subview === this.activeSubView)
    }
    if (this.isStandalonePage) {
      this.syncStandaloneNav()
      this.syncStandaloneFooter()
    }

    // 5. Canvas pane sync
    this.updateCanvasPaneInPlace(detail)

    // 6. Smart auto-scroll: stick to bottom on conversation switch / explicit rebuild, or when user was already near bottom
    if (streamEl && (forceRebuild || this._lastScrolledConvId !== activeConvId || (didMutateTurns && wasNearBottom))) {
      this._lastScrolledConvId = activeConvId
      streamEl.scrollTop = streamEl.scrollHeight
    }

    const effectiveKey = mountKey || `${this.activeSubView}|${this.isDraftNewConversation ? 'draft' : (this.activeConversationId || '')}|${detail.dataset.taskId || ''}|${this.canvasOpen ? '1' : '0'}`
    this._isMountingInlineStage = true
    try {
      detail.dataset.jarvisMountedKey = effectiveKey
    } finally {
      queueMicrotask(() => {
        this._isMountingInlineStage = false
      })
    }
  }

  computeTurnSignature(t, turnNo) {
    const rd = t.routing_decision
    const fr = t.final_result
    const pc = t.pending_confirmation
    const fi = t.failure_info
    const ov = t.orchestration_view
    const partsDigest = Array.isArray(ov?.participants)
      ? ov.participants.map(p => `${p.participant_id}:${p.status}:${p.duration_ms || 0}`).join(',')
      : ''
    const cards = this.extractTaskStructuredCards(t, null)
    const cardsDigest = cards.length > 0 ? fastStringDigest(JSON.stringify(cards)) : ''
    const candStatesDigest = cards
      .filter(c => c.card_type === 'memory_candidate_card' && c.candidate_id)
      .map(c => `${c.candidate_id}:${this.candidateActionStates.get(c.candidate_id) || c.status || 'pending'}`)
      .join(',')
    const approvalStatesDigest = cards
      .filter(c => c.card_type === 'tiered_approval_card')
      .map(c => {
        const key = c.confirmation_id || c.decision_id || c.card_id || t.task_id
        const appr = this.approvalActionStates.get(key)
        const boss = this.bossDecisionStates.get(key)
        return `${key}:${appr?.decision || ''}:${boss?.choice || ''}`
      })
      .join(',')
    const harnessMeta = resolveTaskHarnessMeta(t, this.taskRelayMeta)
    return [
      turnNo,
      t.task_id,
      t.status,
      t.seq || 0,
      t.updated_at || '',
      t.taint_level || fr?.taint_level || pc?.taint_level || '',
      t.selected_model || t.preferred_model || t.executor_ref?.model_id || '',
      rd?.target_executor || '',
      rd?.orchestration_mode || '',
      rd?.cloud_egress_disclosure?.disclosure_banner || '',
      fastStringDigest(fr?.summary_markdown || ''),
      fr?.reversible_snapshot_id || '',
      pc?.risk_level || '',
      pc?.confirmation_id || '',
      fi?.code || '',
      t.quota_usage?.duration_ms || 0,
      t.quota_usage?.pool_name || '',
      harnessMeta.harnessId,
      harnessMeta.relayed ? harnessMeta.chain.join('->') : '',
      this.speakingTaskId === t.task_id ? 'speaking' : '',
      partsDigest,
      cardsDigest,
      candStatesDigest,
      approvalStatesDigest
    ].join('|')
  }

  patchConversationTurns(detail, turns, {isLoading = false} = {}) {
    const streamEl = detail?.querySelector('#jarvis-thread-stream')
    if (!streamEl) return false
    let mutated = false

    if (isLoading) {
      const hasSkel = Boolean(streamEl.querySelector('.jarvis-loading-skeleton'))
      if (!hasSkel) {
        this.pruneStoresToActiveTasks(new Set())
        streamEl.innerHTML = `
          <div class="jarvis-loading-skeleton" aria-label="正在加载对话">
            <div class="jarvis-skel-card short"></div>
            <div class="jarvis-skel-card"></div>
          </div>
        `
        mutated = true
      }
      return mutated
    }

    if (!Array.isArray(turns) || turns.length === 0) {
      this.pruneStoresToActiveTasks(new Set())
      if (!streamEl.querySelector('.jarvis-empty-hero')) {
        streamEl.innerHTML = this.renderWelcomeHeroHtml()
        mutated = true
      }
      return mutated
    }

    // Remove empty hero / loading skeleton if transitioning into turns
    streamEl.querySelector('.jarvis-empty-hero')?.remove()
    streamEl.querySelector('.jarvis-loading-skeleton')?.remove()

    const desiredIds = new Set(turns.map(t => t.task_id))
    this.pruneStoresToActiveTasks(desiredIds)

    const existingByTaskId = new Map()
    for (const child of Array.from(streamEl.children)) {
      const tid = child.dataset?.turnTaskId
      if (!tid || !desiredIds.has(tid)) {
        child.remove()
        mutated = true
      } else {
        existingByTaskId.set(tid, child)
      }
    }

    const activeStatuses = new Set(['created', 'routed', 'running'])
    for (let idx = 0; idx < turns.length; idx += 1) {
      const t = turns[idx]
      const isRunning = activeStatuses.has(t.status)
      const sig = this.computeTurnSignature(t, idx + 1)
      let node = existingByTaskId.get(t.task_id) || null

      if (node) {
        // Strict 0 DOM teardown while active/streaming: update in place!
        if (isRunning && node.dataset.turnIsRunning === '1') {
          this.updateActiveTaskInPlace(detail, t)
          node.dataset.turnSig = sig
        } else if (node.dataset.turnSig !== sig) {
          this.evictTaskStores(t.task_id)
          const tpl = document.createElement('template')
          tpl.innerHTML = this.renderTurnGroup(t, idx + 1).trim()
          const nextNode = tpl.content.firstElementChild
          nextNode.dataset.turnSig = sig
          nextNode.dataset.turnIsRunning = isRunning ? '1' : '0'
          node.replaceWith(nextNode)
          node = nextNode
          mutated = true
        }
      } else {
        this.evictTaskStores(t.task_id)
        const tpl = document.createElement('template')
        tpl.innerHTML = this.renderTurnGroup(t, idx + 1).trim()
        node = tpl.content.firstElementChild
        node.dataset.turnSig = sig
        node.dataset.turnIsRunning = isRunning ? '1' : '0'
        const refNode = streamEl.children[idx] || null
        streamEl.insertBefore(node, refNode)
        mutated = true
        continue
      }

      // Preserve exact turn ordering without moving already-aligned DOM nodes
      const expectedAtPos = streamEl.children[idx]
      if (expectedAtPos !== node) {
        streamEl.insertBefore(node, expectedAtPos || null)
        mutated = true
      }
    }

    return mutated
  }

  renderWelcomeHeroHtml() {
    return `
      <div class="jarvis-empty-hero">
        <div class="jarvis-hero-emblem" aria-hidden="true">${renderPulseEmblemSvg(34, 'hero')}</div>
        <h3>有什么可以帮你？</h3>
        <div class="jarvis-hero-sub">内置 <code>DeepSeek V4.1 Flash</code> 原生并行工具主脑：进程内秒采工程态势、免登知乎热榜、受控媒体下载与独立沙箱 SVG/HTML 画布；<code>@本地</code> 开启物理断网零上云模式。</div>
        <div class="jarvis-quick-grid">
          ${QUICK_START_PROMPTS.map((q, idx) => `
            <button type="button" class="jarvis-quick-card" data-quick-start="${idx}" data-quick-accent="${escapeHtml(q.accentKey)}">
              <span class="jarvis-quick-icon" aria-hidden="true">${pulseIconSvg(q.icon, '')}</span>
              <span class="jarvis-quick-copy">
                <span class="jarvis-quick-title">${escapeHtml(q.label)}</span>
                <span class="jarvis-quick-desc">${escapeHtml(q.desc)}</span>
              </span>
            </button>
          `).join('')}
        </div>
      </div>
    `
  }

  syncStageHeader(detail, currentSummary, currentTurns) {
    const root = detail || this.persistentStageEl
    if (!root) return
    const titleEl = root.querySelector('#jarvis-stage-title')
    const subEl = root.querySelector('#jarvis-stage-sub')
    const quotaBtn = root.querySelector('#jarvis-header-quota')

    const titleText = currentSummary ? currentSummary.title : '全新对话'
    const fullTitle = currentSummary ? (currentSummary.fullTitle || currentSummary.title) : titleText
    const turnCount = currentTurns.length > 0 ? currentTurns.length : Number(currentSummary?.turnCount || 0)
    const latestTurn = currentTurns.length > 0 ? currentTurns[currentTurns.length - 1] : null
    const surface = latestTurn?.source_surface || currentSummary?.sourceSurface || 'web'
    const status = currentSummary?.status || latestTurn?.status || 'completed'
    const tightest = this.quotasSummary?.tightest_remaining_pct

    const subLine = currentSummary
      ? `共 ${turnCount} 轮 · ${friendlySurface(surface)} · ${STATUS_LABELS[status] || status}${tightest != null ? ` · 最低额度 ${Math.round(tightest)}%` : ''}`
      : `全部会话已原生并入 Hub 历史（共 ${this.conversations.length} 个会话 · 进行中 ${this.counts.active} · 待确认 ${this.counts.awaiting_confirmation}）`

    if (titleEl) {
      if (titleEl.textContent !== titleText) titleEl.textContent = titleText
      if (titleEl.title !== fullTitle) titleEl.title = fullTitle
    }
    if (subEl) {
      if (subEl.textContent !== subLine) subEl.textContent = subLine
      if (subEl.title !== subLine) subEl.title = subLine
    }
    if (quotaBtn) {
      if (tightest != null && Number.isFinite(Number(tightest))) {
        const pct = Math.max(0, Math.min(100, Math.round(Number(tightest))))
        const toneCls = pct >= 50 ? 'tone-ok' : (pct >= 20 ? 'tone-warn' : 'tone-err')
        const nextKey = `${pct}:${toneCls}`
        if (quotaBtn.dataset.quotaPct !== nextKey) {
          quotaBtn.dataset.quotaPct = nextKey
          quotaBtn.innerHTML = `${renderPulseDitherBarSvg(pct, {width: 44, height: 10, cols: 11, rows: 3})}<span class="jarvis-header-quota-pct ${toneCls}">${pct}%</span>`
        }
        quotaBtn.hidden = false
      } else {
        quotaBtn.hidden = true
      }
    }
  }

  syncErrorBanner(detail) {
    const root = detail || this.persistentStageEl
    const errEl = root?.querySelector('#jarvis-stage-error')
    if (!errEl) return
    if (this.lastErrorMessage) {
      errEl.textContent = this.lastErrorMessage
      errEl.hidden = false
    } else {
      errEl.textContent = ''
      errEl.hidden = true
    }
  }

  syncAttachChips(detail) {
    const root = detail || this.persistentStageEl
    const chipsEl = root?.querySelector('#jarvis-attach-chips')
    if (!chipsEl) return
    if (this.pendingAttachments.length === 0) {
      chipsEl.hidden = true
      if (chipsEl.childElementCount > 0) chipsEl.innerHTML = ''
      return
    }
    chipsEl.hidden = false
    chipsEl.innerHTML = this.pendingAttachments.map((att, idx) => `
      <button type="button" class="jarvis-pill" data-remove-attach="${idx}">${pulseIconSvg('paperclip')}<span>${escapeHtml(att.filename)}</span> ×</button>
    `).join('')
  }

  syncHeaderCanvasButton(detail) {
    const root = detail || this.persistentStageEl
    const btn = root?.querySelector('#jarvis-toggle-canvas')
    if (!btn) return
    const count = this.artifactStore.size
    const show = count > 0 && this.activeSubView === 'chat'
    btn.hidden = !show
    if (show) {
      const lbl = btn.querySelector('.jarvis-toggle-canvas-label')
      const text = this.canvasOpen ? '收起画布' : `画布 (${count})`
      if (lbl && lbl.textContent !== text) lbl.textContent = text
    }
  }

  isTaskActivelyRunning(task) {
    if (!task || !task.task_id) return false
    if (this.terminalTaskIds.has(task.task_id)) return false
    if (!['created', 'routed', 'running'].includes(task.status)) return false
    if (task.final_result?.summary_markdown) return false
    if (task.pending_confirmation) return false
    return true
  }

  getActiveRunningTask(turns = null) {
    const list = Array.isArray(turns)
      ? turns
      : (this.activeConversationId && !this.isDraftNewConversation
        ? (this.conversationTurnsCache.get(this.activeConversationId) || [])
        : [])
    if (!list.length) return null
    const latest = list[list.length - 1]
    return this.isTaskActivelyRunning(latest) ? latest : null
  }

  syncComposerSendStop(detail, activeRunningTask = undefined) {
    const root = detail || this.persistentStageEl || document.getElementById('task-detail')
    const ta = root?.querySelector('#jarvis-stage-prompt')
    if (ta) {
      // Never lock typing in the composer textarea!
      if (ta.disabled) ta.disabled = false
      if (ta.readOnly) ta.readOnly = false
    }
    const sendBtn = root?.querySelector('#jarvis-stage-send-btn')
    const stopBtn = root?.querySelector('#jarvis-stage-stop-btn')
    const streamInd = root?.querySelector('#jarvis-stream-indicator')
    if (!sendBtn || !stopBtn) return

    const latestRunning = this.getActiveRunningTask()
    const runningTask = activeRunningTask === undefined
      ? latestRunning
      : (this.activeConversationId && this.conversationTurnsCache.has(this.activeConversationId)
        ? latestRunning
        : (this.isTaskActivelyRunning(activeRunningTask) ? activeRunningTask : null))
    const hasDraft = Boolean(ta?.value?.trim()) || this.pendingAttachments.length > 0

    sendBtn.disabled = Boolean(this._isSubmittingPrompt)
    if (runningTask && runningTask.task_id) {
      stopBtn.hidden = false
      stopBtn.dataset.stopTask = runningTask.task_id
      if (streamInd) streamInd.hidden = false
      // Reveal Send alongside Stop as soon as the user drafts follow-up text!
      sendBtn.hidden = !hasDraft
    } else {
      sendBtn.hidden = false
      stopBtn.hidden = true
      delete stopBtn.dataset.stopTask
      if (streamInd) streamInd.hidden = true
    }
  }

  syncModelPickerButton(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    if (!root) return
    const btn = root.querySelector('#jarvis-model-picker-btn')
    const lbl = root.querySelector('#jarvis-model-picker-label')
    const dot = root.querySelector('#jarvis-model-picker-dot')
    const hiddenIn = root.querySelector('#jarvis-stage-model')
    const cur = this.selectedModel || 'auto'
    if (hiddenIn && hiddenIn.value !== cur) hiddenIn.value = cur
    const entry = this.magpieModelsById.get(cur)
    const shortText = entry?.shortLabel || friendlyModelLabel(cur, this.magpieModelsById) || 'Auto · 智能路由'
    const fullTitle = entry
      ? `${entry.label} (${entry.id})${entry.description ? ` — ${entry.description}` : ''}`
      : `当前模型：${cur}`
    if (lbl && lbl.textContent !== shortText) lbl.textContent = shortText
    if (btn) {
      btn.title = fullTitle
      btn.dataset.selectedModel = cur
      btn.setAttribute('aria-expanded', String(Boolean(this.modelPopoverOpen)))
    }
    if (dot) {
      dot.className = `jarvis-model-dot ${cur === 'auto' ? 'is-auto' : (cur === 'local' ? 'is-local' : 'is-model')}`
    }
  }

  openModelPopover(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    const pop = root?.querySelector('#jarvis-model-popover')
    if (!pop) return
    const acEl = root?.querySelector('#jarvis-stage-autocomplete')
    if (acEl) acEl.hidden = true

    this.modelPopoverOpen = true
    const selectedEntry = this.magpieModelsById.get(this.selectedModel)
    if (selectedEntry?.group) {
      this.expandedModelGroups.add(selectedEntry.group)
    }
    if (!this.hasFetchedMagpieModels && !this.isFetchingMagpieModels) {
      void this.fetchMagpieModels()
    }
    pop.hidden = false
    this.syncModelPickerButton(root)
    this.renderModelPopoverList(root)
    const searchIn = pop.querySelector('#jarvis-model-search-input')
    if (searchIn) {
      searchIn.value = this.modelSearchQuery
      const clearBtn = pop.querySelector('#jarvis-model-search-clear')
      if (clearBtn) clearBtn.hidden = !this.modelSearchQuery
      searchIn.focus({preventScroll: true})
      searchIn.select()
    }
  }

  closeModelPopover({focusComposer = false} = {}) {
    this.modelPopoverOpen = false
    const root = this.persistentStageEl || document.getElementById('task-detail')
    const pop = root?.querySelector('#jarvis-model-popover')
    if (pop) pop.hidden = true
    this.syncModelPickerButton(root)
    if (focusComposer) {
      const ta = root?.querySelector('#jarvis-stage-prompt')
      if (ta && ta.isConnected) {
        this._composerWasFocused = true
        ta.focus({preventScroll: true})
      }
    }
  }

  renderModelPopoverList(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    const listEl = root?.querySelector('#jarvis-model-popover-list')
    const toggleAllBtn = root?.querySelector('#jarvis-model-toggle-all')
    const clearBtn = root?.querySelector('#jarvis-model-search-clear')
    if (!listEl) return

    const q = String(this.modelSearchQuery || '').trim().toLowerCase()
    const tokens = q ? q.split(/\s+/).filter(Boolean) : []
    const isSearching = tokens.length > 0
    if (clearBtn) clearBtn.hidden = !q

    const allGroups = this.magpieModelGroups.length > 0 ? this.magpieModelGroups : DEFAULT_MAGPIE_GROUPS
    const allExpanded = allGroups.every(g => this.expandedModelGroups.has(g.id))
    if (toggleAllBtn) {
      toggleAllBtn.textContent = (isSearching || allExpanded) ? '全收起' : '全展开'
    }

    const groupsHtml = []
    for (const grp of allGroups) {
      const groupHeadSearch = `${grp.id} ${grp.label} ${grp.provider || ''} ${grp.description || ''}`.toLowerCase()
      const matchedModels = isSearching
        ? grp.models.filter(m => tokens.every(tok => m.searchText.includes(tok) || groupHeadSearch.includes(tok)))
        : grp.models
      if (isSearching && matchedModels.length === 0) continue

      const expanded = isSearching || this.expandedModelGroups.has(grp.id)
      const hasActiveInGroup = grp.models.some(m => m.id === this.selectedModel)
      const countText = isSearching && matchedModels.length !== grp.models.length
        ? `${matchedModels.length}/${grp.models.length}`
        : `${grp.models.length}`

      const itemsHtml = matchedModels.map(m => {
        const isSel = m.id === this.selectedModel
        const subParts = []
        if (m.id !== 'auto' && m.id !== 'local') subParts.push(m.id)
        if (m.description && m.description !== m.label) subParts.push(m.description)
        return `
          <button type="button" class="jarvis-mp-item ${isSel ? 'is-selected' : ''} ${!m.available ? 'is-unavailable' : ''}" role="option" aria-selected="${String(isSel)}" data-mp-model="${escapeHtml(m.id)}">
            <span class="jarvis-mp-item-main">
              <span class="jarvis-mp-item-row1">
                <span class="jarvis-mp-item-label">${escapeHtml(m.label)}</span>
                ${m.isDefault ? '<span class="jarvis-mp-tag">默认</span>' : ''}
                ${!m.available ? '<span class="jarvis-mp-tag is-warn">暂不可用</span>' : ''}
              </span>
              ${subParts.length > 0 ? `<span class="jarvis-mp-item-sub mono">${escapeHtml(subParts.join(' · '))}</span>` : ''}
            </span>
            ${isSel ? `<span class="jarvis-mp-check" aria-hidden="true">${pulseIconSvg('check')}</span>` : ''}
          </button>
        `
      }).join('')

      groupsHtml.push(`
        <div class="jarvis-mp-group ${expanded ? 'is-expanded' : ''}" data-mp-group-wrap="${escapeHtml(grp.id)}">
          <button type="button" class="jarvis-mp-group-head" data-mp-group="${escapeHtml(grp.id)}" aria-expanded="${String(expanded)}">
            <span class="jarvis-mp-group-left">
              <span class="jarvis-mp-chevron" aria-hidden="true">${pulseIconSvg('chevronRight')}</span>
              <span class="jarvis-mp-group-title">${escapeHtml(grp.label)}</span>
            </span>
            <span class="jarvis-mp-group-right">
              ${hasActiveInGroup ? '<i class="jarvis-mp-active-dot" title="当前选中模型所在分组" aria-hidden="true"></i>' : ''}
              <span class="jarvis-mp-count">${escapeHtml(countText)}</span>
            </span>
          </button>
          <div class="jarvis-mp-group-items" ${expanded ? '' : 'hidden'}>${itemsHtml}</div>
        </div>
      `)
    }

    if (groupsHtml.length === 0) {
      listEl.innerHTML = `
        <div class="jarvis-mp-empty">
          <div>未找到匹配「${escapeHtml(this.modelSearchQuery)}」的 Magpie 模型</div>
          <button type="button" class="btn outline sm" data-mp-clear-query="1">清空搜索条件</button>
        </div>
      `
      return
    }
    listEl.innerHTML = groupsHtml.join('')
  }

  openPhotoLightbox({displaySrc, rawUrl, caption}) {
    const root = this.persistentStageEl || document.getElementById('task-detail')
    const lb = root?.querySelector('#jarvis-photo-lightbox')
    const img = root?.querySelector('#jarvis-lb-img')
    const titleEl = root?.querySelector('#jarvis-lb-title')
    const linkEl = root?.querySelector('#jarvis-lb-open-link')
    if (!lb || !img) return
    img.src = displaySrc
    img.alt = caption || '图片预览'
    if (titleEl) titleEl.textContent = caption || '图片预览'
    if (linkEl) {
      const safeHref = isSafeLinkHref(rawUrl) ? rawUrl : (isSafeLinkHref(displaySrc) ? displaySrc : '')
      if (safeHref) {
        linkEl.href = safeHref
        linkEl.hidden = false
      } else {
        linkEl.hidden = true
      }
    }
    lb.hidden = false
  }

  closePhotoLightbox() {
    const root = this.persistentStageEl || document.getElementById('task-detail')
    const lb = root?.querySelector('#jarvis-photo-lightbox')
    const img = root?.querySelector('#jarvis-lb-img')
    if (lb) lb.hidden = true
    if (img) img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
  }

  getNormalizedSubordinateHarnesses() {
    const rawSub = this.butlerStatus?.subordinate_harnesses
      || this.butlerStatus?.harnesses
      || this.agentsStatus?.harnesses
      || this.agentsStatus?.agents
      || null
    const mapFromObj = (rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub))
      ? (rawSub.harnesses && typeof rawSub.harnesses === 'object' ? rawSub.harnesses : rawSub)
      : null
    const listFromArr = Array.isArray(rawSub) ? rawSub : null

    return SUBORDINATE_HARNESS_ORDER.map(def => {
      let entry = null
      if (mapFromObj) {
        entry = mapFromObj[def.id]
          || (def.id === 'agy' ? mapFromObj.antigravity : null)
          || null
      } else if (listFromArr) {
        entry = listFromArr.find(it => it && (it.id === def.id || it.harness_id === def.id || (def.id === 'agy' && it.id === 'antigravity'))) || null
      }
      const st = String(entry?.status || (entry?.available === false ? 'offline' : (entry ? 'online' : 'standby'))).toLowerCase()
      const isBusy = Boolean(entry?.busy || entry?.active_tasks > 0 || st === 'running' || st === 'busy')
      const isOnline = entry == null
        ? true
        : (entry.available !== false && !['offline', 'unavailable', 'down', 'error'].includes(st))
      const isWarn = ['degraded', 'warning', 'cooldown', 'rate_limited'].includes(st)
      const dotCls = isBusy ? 'is-busy' : (isWarn ? 'is-warn' : (isOnline ? 'is-online' : 'is-offline'))
      const statusText = isBusy ? '执行中' : (isWarn ? '受限/冷却' : (isOnline ? '待命' : '离线'))
      return {
        id: def.id,
        label: def.label,
        shortLabel: def.id === 'agy' ? 'AGY' : def.label,
        dotCls,
        statusText,
        detail: String(entry?.summary_zh || entry?.detail || entry?.version || '')
      }
    })
  }

  syncButlerStrip(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    const strip = root?.querySelector('#jarvis-butler-strip')
    if (!strip) return

    const harnesses = this.getNormalizedSubordinateHarnesses()
    const bs = this.butlerStatus || {}
    const wd = bs.watchdog || {}
    const wdStatus = String(wd.status || wd.overall_status || 'healthy').toLowerCase()
    const wdHealed = Number(wd.self_healed_count ?? wd.restarted_count ?? wd.self_healed ?? 0)
    const wdFailed = Number(wd.unhealthy_count ?? wd.escalated_count ?? wd.escalated ?? wd.unhealthy ?? 0)
    const wdTone = wdFailed > 0 || wdStatus === 'critical'
      ? 'tone-err'
      : (wdHealed > 0 || wdStatus === 'warning' || wdStatus === 'degraded' ? 'tone-warn' : 'tone-ok')
    const wdText = wdFailed > 0
      ? `看门狗 异常×${wdFailed}`
      : (wdHealed > 0 ? `看门狗 自愈×${wdHealed}` : '看门狗 正常')

    const r11Hold = bs.round11_backlog_hold
    const r11Paused = r11Hold ? Boolean(r11Hold.active !== false) : true
    const qb = bs.quota_butler || bs.quotas || {}
    const tightest = qb.tightest_remaining_pct ?? this.quotasSummary?.tightest_remaining_pct
    const quotaText = tightest != null && Number.isFinite(Number(tightest))
      ? `额度管家 ${Math.round(Number(tightest))}%`
      : '额度管家 巡检中'

    const schedArr = Array.isArray(bs.schedules) ? bs.schedules : (Array.isArray(bs.schedules?.items) ? bs.schedules.items : [])
    const schedCnt = Number(bs.schedules?.active_count ?? schedArr.length ?? 0)
    const calArr = Array.isArray(bs.calendar_upcoming) ? bs.calendar_upcoming : (Array.isArray(bs.calendar_upcoming?.items) ? bs.calendar_upcoming.items : [])
    const calCnt = Number(bs.calendar_upcoming?.count ?? calArr.length ?? 0)
    const expAssets = Number(bs.assets_summary?.expiring_soon_count ?? bs.assets_summary?.expiring_count ?? bs.assets?.expiring_count ?? 0)
    const pendingDecs = Array.isArray(bs.pending_decisions) ? bs.pending_decisions.filter(d => d && d.status !== 'resolved') : []

    const harnessClusterHtml = harnesses.map(h => `
      <span class="jarvis-harness-item" title="${escapeHtml(`${h.label}：${h.statusText}${h.detail ? ` (${h.detail})` : ''}`)}">
        <i class="jarvis-harness-dot ${h.dotCls}" aria-hidden="true"></i>
        <span>${escapeHtml(h.shortLabel)}</span>
      </span>
    `).join('')

    const nextHtml = `
      <div class="jarvis-butler-strip-left">
        <button type="button" class="jarvis-butler-chip tone-ok" data-open-butler="harnesses" title="总管家统一调遣下属 Harness，失败自动接力换路">
          <span>下属调遣</span>
          <span class="jarvis-harness-cluster">${harnessClusterHtml}</span>
        </button>
        <button type="button" class="jarvis-butler-chip ${wdTone}" data-open-butler="watchdog" title="进程看门狗：异常自动重启自愈，自愈未果再上报主人拍板">
          ${pulseIconSvg('activity')}
          <span>${escapeHtml(wdText)}</span>
        </button>
        <button type="button" class="jarvis-butler-chip ${r11Paused ? 'tone-iris' : 'tone-ok'}" data-open-butler="quotas" title="额度管家与第 11 轮合并/积压暂停护栏（严格只读不自动恢复）">
          <span>${escapeHtml(quotaText)}${r11Paused ? ' · R11暂停待命' : ''}</span>
        </button>
        <button type="button" class="jarvis-butler-chip ${expAssets > 0 ? 'tone-warn' : ''}" data-open-butler="schedules" title="定时任务、日历会前准备与资产到期提醒">
          ${pulseIconSvg('clock')}
          <span>定时 ${schedCnt} · 日程 ${calCnt}${expAssets > 0 ? ` · 到期提醒 ${expAssets}` : ''}</span>
        </button>
      </div>
      <div class="jarvis-butler-strip-right">
        ${pendingDecs.length > 0 ? `<button type="button" class="jarvis-butler-chip tone-warn" data-open-butler="decisions">${pulseIconSvg('bell')}<span>待主人拍板 ${pendingDecs.length}</span></button>` : ''}
      </div>
    `
    const sig = fastStringDigest(nextHtml)
    if (strip.dataset.stripSig !== sig) {
      strip.dataset.stripSig = sig
      strip.innerHTML = nextHtml
    }
  }

  syncButlerAlertsDom(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    const wrap = root?.querySelector('#jarvis-butler-alerts')
    if (!wrap) return
    if (this.butlerAlerts.length === 0) {
      wrap.hidden = true
      if (wrap.childElementCount > 0) wrap.innerHTML = ''
      delete wrap.dataset.alertsSig
      return
    }
    const isUrgentAlert = a => Boolean(a.requiresDecision || ['critical', 'error', 'danger'].includes(a.severity))
    const urgent = this.butlerAlerts.filter(isUrgentAlert)
    const passive = this.butlerAlerts.filter(a => !isUrgentAlert(a))

    const renderFullCard = (a, extraActionHtml = '') => {
      const sevCls = ['critical', 'error', 'danger'].includes(a.severity)
        ? 'sev-critical'
        : (['warn', 'warning', 'high'].includes(a.severity) ? 'sev-warn' : '')
      const decKey = a.decisionId || a.id
      const resolvedBoss = this.bossDecisionStates.get(decKey)
      let decisionBtns = ''
      if (a.requiresDecision && a.decisionId && !resolvedBoss) {
        const fallbackRoute = a.card?.fallback_target || 'claude'
        decisionBtns = `
          <button type="button" class="btn tinted-ok sm" data-boss-decision-act="continue" data-boss-decision-id="${escapeHtml(a.decisionId)}" data-boss-task-id="${escapeHtml(a.taskId || '')}" data-boss-key="${escapeHtml(decKey)}">继续重试</button>
          <button type="button" class="btn tinted-iris sm" data-boss-decision-act="switch_route" data-boss-target-route="${escapeHtml(fallbackRoute)}" data-boss-decision-id="${escapeHtml(a.decisionId)}" data-boss-task-id="${escapeHtml(a.taskId || '')}" data-boss-key="${escapeHtml(decKey)}">换路 (${escapeHtml(friendlyExecutor(fallbackRoute))})</button>
          <button type="button" class="btn outline sm" data-boss-decision-act="pause" data-boss-decision-id="${escapeHtml(a.decisionId)}" data-boss-task-id="${escapeHtml(a.taskId || '')}" data-boss-key="${escapeHtml(decKey)}">暂停</button>
        `
      } else if (resolvedBoss) {
        decisionBtns = `<span class="jarvis-ws-meta-pill is-ok">${escapeHtml(resolvedBoss.label)}</span>`
      }
      return `
        <div class="jarvis-butler-alert-card ${sevCls}" data-butler-alert-id="${escapeHtml(a.id)}">
          <div class="jarvis-butler-alert-main">
            ${pulseIconSvg('bell')}
            <div class="jarvis-butler-alert-copy">
              <span class="jarvis-butler-alert-title">${escapeHtml(a.title)}</span>
              ${a.summary ? `<span class="jarvis-sub">${escapeHtml(a.summary)}</span>` : ''}
            </div>
          </div>
          <div class="jarvis-actions">
            ${decisionBtns}
            ${extraActionHtml}
            <button type="button" class="btn ghost sm" data-open-butler="overview">详情</button>
            <button type="button" class="btn ghost sm" data-dismiss-butler-alert="${escapeHtml(a.id)}" title="知悉并收起提醒">${pulseIconSvg('close')}</button>
          </div>
        </div>
      `
    }

    const parts = []
    for (const a of urgent.slice(0, 3)) {
      parts.push(renderFullCard(a))
    }

    if (passive.length > 0) {
      if (!this.butlerAlertsExpanded) {
        const first = passive[0]
        const compactTitle = passive.length > 1
          ? `${first.title}（共 ${passive.length} 条例行提醒）`
          : first.title
        const expandBtn = passive.length > 1
          ? `<button type="button" class="btn outline sm" data-toggle-butler-alerts="expand">展开 (${passive.length})</button>`
          : ''
        const dismissKey = passive.length > 1 ? '__all_passive__' : first.id
        parts.push(`
          <div class="jarvis-butler-alert-card is-compact" data-butler-alert-id="${escapeHtml(first.id)}">
            <div class="jarvis-butler-alert-main">
              ${pulseIconSvg('bell')}
              <div class="jarvis-butler-alert-copy">
                <span class="jarvis-butler-alert-title">${escapeHtml(compactTitle)}</span>
                ${first.summary ? `<span class="jarvis-sub jarvis-butler-alert-oneline">${escapeHtml(first.summary)}</span>` : ''}
              </div>
            </div>
            <div class="jarvis-actions">
              ${expandBtn}
              <button type="button" class="btn ghost sm" data-open-butler="overview">详情</button>
              <button type="button" class="btn ghost sm" data-dismiss-butler-alert="${escapeHtml(dismissKey)}" title="知悉并收起例行提醒">${pulseIconSvg('close')}</button>
            </div>
          </div>
        `)
      } else {
        const visiblePassive = passive.slice(0, 4)
        visiblePassive.forEach((a, idx) => {
          const collapseBtn = idx === 0 && visiblePassive.length > 1
            ? `<button type="button" class="btn outline sm" data-toggle-butler-alerts="collapse">收起</button>`
            : ''
          parts.push(renderFullCard(a, collapseBtn))
        })
      }
    }

    const html = parts.join('')
    const sig = fastStringDigest(html)
    wrap.hidden = false
    if (wrap.dataset.alertsSig !== sig) {
      wrap.dataset.alertsSig = sig
      wrap.innerHTML = html
    }
  }

  syncGrantsUi(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    if (!root) return
    const pill = root.querySelector('#jarvis-grants-pill')
    const lbl = root.querySelector('#jarvis-grants-pill-label')
    const pop = root.querySelector('#jarvis-grants-popover')
    const listEl = root.querySelector('#jarvis-grants-list')
    const grants = Array.isArray(this.permissionGrants) ? this.permissionGrants : []
    const count = grants.length
    if (lbl) lbl.textContent = `授权 (${count})`
    if (pill) {
      pill.setAttribute('aria-expanded', String(Boolean(this.grantsPopoverOpen)))
      pill.classList.toggle('tinted-iris', count > 0)
      pill.classList.toggle('outline', count === 0)
    }
    if (pop) pop.hidden = !this.grantsPopoverOpen
    if (listEl && this.grantsPopoverOpen) {
      if (count === 0) {
        listEl.innerHTML = '<div class="jarvis-sub jarvis-grants-empty">当前无已生效的长期或高危时效事项授权。普通写改审批可点「此事项长期允许」，高危事项支持「时效授权（过期重审）」。</div>'
      } else {
        listEl.innerHTML = grants.map(g => {
          const gid = String(g.grant_id || g.id || '')
          const isTtl = g.grant_mode === 'ttl' || Boolean(g.is_special_high_risk) || Boolean(g.expires_at)
          const scopeTitle = g.matter_scope_label || g.matter_scope_key || `${g.capability_id || 'capability'}:${g.action_kind || 'act'}:${g.target_scope || '*'}`
          const ttlLabel = isTtl
            ? formatTtlRemainingHuman(g.expires_at || g.expires_at_ms, g.ttl_seconds, g.remaining_seconds)
            : '长期允许（跨会话免批）'
          return `
            <div class="jarvis-grant-row" data-grant-id="${escapeHtml(gid)}">
              <div class="jarvis-grant-info">
                <span class="jarvis-grant-scope" title="${escapeHtml(scopeTitle)}">${escapeHtml(scopeTitle)}</span>
                <span class="jarvis-grant-meta">
                  <span class="jarvis-badge ${isTtl ? 'jarvis-st-awaiting_confirmation' : 'jarvis-st-completed'}">${isTtl ? '时效授权' : '长期授权'}</span>
                  <span>${escapeHtml(ttlLabel)}</span>
                </span>
              </div>
              <button type="button" class="btn danger sm" data-revoke-grant="${escapeHtml(gid)}">撤销</button>
            </div>
          `
        }).join('')
      }
    }
  }

  openGrantsPopover(detail = document.getElementById('task-detail')) {
    if (this.modelPopoverOpen) this.closeModelPopover({focusComposer: false})
    this.grantsPopoverOpen = true
    void this.fetchPermissionGrants()
    this.syncGrantsUi(detail)
  }

  closeGrantsPopover() {
    this.grantsPopoverOpen = false
    this.syncGrantsUi(this.persistentStageEl || document.getElementById('task-detail'))
  }

  syncVoiceButtons(detail = document.getElementById('task-detail')) {
    const root = detail || this.persistentStageEl
    if (!root) return
    const autoBtn = root.querySelector('#jarvis-voice-auto-btn')
    if (autoBtn) {
      autoBtn.setAttribute('aria-pressed', String(Boolean(this.autoVoiceReport)))
    }
    const micBtn = root.querySelector('#jarvis-voice-mic-btn')
    const micLbl = root.querySelector('#jarvis-voice-mic-label')
    const strip = root.querySelector('#jarvis-voice-listening-strip')
    if (micBtn) {
      micBtn.classList.toggle('is-listening', Boolean(this.isListeningVoice))
      micBtn.setAttribute('aria-pressed', String(Boolean(this.isListeningVoice)))
    }
    if (micLbl) {
      micLbl.textContent = this.isListeningVoice ? '听写中…' : '语音'
    }
    if (strip) {
      strip.hidden = !this.isListeningVoice
    }
  }

  toggleVoiceDictation(detail = document.getElementById('task-detail')) {
    if (this.isListeningVoice) {
      this.stopVoiceDictation(detail)
      return
    }
    const root = detail || this.persistentStageEl
    const ta = root?.querySelector('#jarvis-stage-prompt')
    const SpeechRec = typeof window !== 'undefined'
      ? (window.SpeechRecognition || window.webkitSpeechRecognition)
      : null
    if (!SpeechRec) {
      this.lastErrorMessage = '当前浏览器环境暂不支持 Web Speech 语音听写，请使用 Chrome / Edge / Safari 或直接文字输入。'
      this.syncErrorBanner(root)
      ta?.focus({preventScroll: true})
      return
    }
    try {
      this.lastErrorMessage = null
      this.syncErrorBanner(root)
      this.stopSpeaking()
      const rec = new SpeechRec()
      rec.lang = 'zh-CN'
      rec.continuous = true
      rec.interimResults = true
      this._voiceBaseText = ta?.value ? `${ta.value.trim()} ` : ''
      this._speechRec = rec
      this.isListeningVoice = true
      this.syncVoiceButtons(root)

      let finalizedTranscript = ''
      rec.onresult = ev => {
        let interim = ''
        for (let i = ev.resultIndex || 0; i < (ev.results?.length || 0); i += 1) {
          const res = ev.results[i]
          const seg = String(res?.[0]?.transcript || '')
          if (res?.isFinal) finalizedTranscript += seg
          else interim += seg
        }
        const combined = `${this._voiceBaseText}${finalizedTranscript}${interim}`.trimStart()
        if (ta) {
          ta.disabled = false
          ta.readOnly = false
          ta.value = combined
          this.draftPromptText = combined
          this.autoGrowTextarea(ta)
        }
        const statusEl = root?.querySelector('#jarvis-voice-listening-text')
        if (statusEl) {
          statusEl.textContent = interim
            ? `正在听写：「${interim.slice(-36)}」`
            : '正在听写中文指令（可点击「立即派活」或直接按 Enter 发送）…'
        }
        this.syncComposerSendStop(root)
      }
      rec.onerror = ev => {
        const code = String(ev?.error || '')
        if (code && code !== 'aborted' && code !== 'no-speech') {
          this.lastErrorMessage = `语音听写中断 (${code})，可直接继续文字输入或重新点击语音派活`
          this.syncErrorBanner(root)
        }
        this.isListeningVoice = false
        this._speechRec = null
        this.syncVoiceButtons(root)
      }
      rec.onend = () => {
        if (this._speechRec === rec) {
          this.isListeningVoice = false
          this._speechRec = null
          this.syncVoiceButtons(root)
          if (ta && ta.isConnected) ta.focus({preventScroll: true})
        }
      }
      rec.start()
    } catch (err) {
      this.isListeningVoice = false
      this._speechRec = null
      this.syncVoiceButtons(root)
      this.lastErrorMessage = `启动语音听写失败：${err.message}`
      this.syncErrorBanner(root)
    }
  }

  stopVoiceDictation(detail = document.getElementById('task-detail')) {
    const rec = this._speechRec
    this._speechRec = null
    this.isListeningVoice = false
    if (rec) {
      try { rec.stop() } catch {}
    }
    this.syncVoiceButtons(detail)
  }

  splitTextForTtsChunks(cleanText) {
    const raw = String(cleanText || '').trim()
    if (!raw) return []
    const pieces = raw
      .split(/(?<=[。！？!?\n；;])/)
      .map(s => s.trim())
      .filter(Boolean)
    const chunks = []
    let acc = ''
    for (const piece of pieces) {
      if (!acc) {
        acc = piece
      } else if (acc.length + piece.length <= 58) {
        acc += piece
      } else {
        chunks.push(acc)
        acc = piece
      }
      if (acc.length >= 58) {
        chunks.push(acc)
        acc = ''
      }
    }
    if (acc) chunks.push(acc)
    return chunks.slice(0, 8)
  }

  speakWithBrowserFallback(clean, taskKey) {
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : null
    if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
      if (this.speakingTaskId === taskKey) {
        this.speakingTaskId = null
        if (this.inlineStageActive && this.activeSubView === 'chat') {
          this.mountInlineStageIntoDetail({forceRebuild: false})
        }
      }
      return false
    }
    try {
      synth.cancel()
      const utter = new window.SpeechSynthesisUtterance(clean)
      utter.lang = 'zh-CN'
      utter.rate = 1.04
      const clearState = () => {
        if (this.speakingTaskId === taskKey) {
          this.speakingTaskId = null
          if (this.inlineStageActive && this.activeSubView === 'chat') {
            this.mountInlineStageIntoDetail({forceRebuild: false})
          }
        }
      }
      utter.onend = clearState
      utter.onerror = clearState
      synth.speak(utter)
      return true
    } catch {
      if (this.speakingTaskId === taskKey) this.speakingTaskId = null
      return false
    }
  }

  speakText(markdownOrText, {taskId = null} = {}) {
    if (taskId && this.speakingTaskId === taskId) {
      this.stopSpeaking()
      return false
    }
    const clean = stripMarkdownForSpeech(markdownOrText)
    if (!clean) return false

    this.stopSpeaking()
    const taskKey = taskId || '__alert__'
    const token = (this._speakSessionSeq = (this._speakSessionSeq || 0) + 1)
    this.speakingTaskId = taskKey
    if (taskId && this.inlineStageActive && this.activeSubView === 'chat') {
      this.mountInlineStageIntoDetail({forceRebuild: false})
    }

    const voiceEngine = this.personalPolicy?.voice?.engine || 'local_clone'
    const voiceStyle = this.personalPolicy?.voice?.style || 'briefing'
    if (voiceEngine === 'system') {
      return this.speakWithBrowserFallback(clean, taskKey)
    }

    const chunks = this.splitTextForTtsChunks(clean)
    if (chunks.length === 0) {
      this.speakingTaskId = null
      return false
    }

    const ac = new AbortController()
    this._ttsAbortController = ac

    const fetchChunkBlob = async textChunk => {
      const resp = await fetch('/jarvis/v1/tts/speak', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Jarvis-Contract-Version': '1.0'
        },
        body: JSON.stringify({text: textChunk, style: voiceStyle}),
        signal: ac.signal
      })
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`)
      }
      return await resp.blob()
    }

    void (async () => {
      try {
        let nextPromise = fetchChunkBlob(chunks[0])
        for (let i = 0; i < chunks.length; i++) {
          if (this._speakSessionSeq !== token || ac.signal.aborted) return
          const blob = await nextPromise
          if (this._speakSessionSeq !== token || ac.signal.aborted) return
          if (i + 1 < chunks.length) {
            nextPromise = fetchChunkBlob(chunks[i + 1]).catch(() => null)
          }
          if (!blob) break
          const objUrl = URL.createObjectURL(blob)
          await new Promise(resolve => {
            const audio = new Audio(objUrl)
            this._activeTtsAudio = audio
            const finish = () => {
              URL.revokeObjectURL(objUrl)
              if (this._activeTtsAudio === audio) this._activeTtsAudio = null
              resolve()
            }
            audio.onended = finish
            audio.onerror = finish
            audio.play().catch(finish)
          })
        }
        if (this._speakSessionSeq === token && this.speakingTaskId === taskKey) {
          this.speakingTaskId = null
          if (this.inlineStageActive && this.activeSubView === 'chat') {
            this.mountInlineStageIntoDetail({forceRebuild: false})
          }
        }
      } catch {
        if (this._speakSessionSeq !== token || ac.signal.aborted) return
        // Seamless fallback to browser speechSynthesis when local MLX TTS is unavailable
        this.speakWithBrowserFallback(clean, taskKey)
      }
    })()

    return true
  }

  stopSpeaking() {
    this._speakSessionSeq = (this._speakSessionSeq || 0) + 1
    const prevId = this.speakingTaskId
    this.speakingTaskId = null
    if (this._ttsAbortController) {
      try { this._ttsAbortController.abort() } catch {}
      this._ttsAbortController = null
    }
    if (this._activeTtsAudio) {
      try {
        this._activeTtsAudio.pause()
        this._activeTtsAudio.currentTime = 0
      } catch {}
      this._activeTtsAudio = null
    }
    try {
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        window.speechSynthesis.cancel()
      }
    } catch {}
    if (prevId && prevId !== '__alert__' && this.inlineStageActive && this.activeSubView === 'chat') {
      this.mountInlineStageIntoDetail({forceRebuild: false})
    }
  }

  extractTaskStructuredCards(t, liveBuf = null) {
    const cards = mergeStructuredCardLists(
      t?.structured_cards,
      t?.cards,
      t?.final_result?.structured_cards,
      t?.final_result?.cards,
      liveBuf?.cards
    )
    if (t?.pending_confirmation && t.status === 'awaiting_confirmation') {
      const pc = t.pending_confirmation
      const hasApprovalCard = cards.some(c =>
        c.card_type === 'tiered_approval_card'
        && c.card_variant !== 'boss_decision'
        && (!c.confirmation_id || !pc.confirmation_id || c.confirmation_id === pc.confirmation_id)
      )
      if (!hasApprovalCard) {
        const sc = pc.action_scope || {}
        const requiresHwSig = Boolean(pc.requires_hardware_signature)
        const isL3 = pc.risk_level === 'L3' || requiresHwSig
        const isSpecialHighRisk = Boolean(pc.is_special_high_risk ?? sc.is_special_high_risk)
        cards.push({
          card_type: 'tiered_approval_card',
          card_variant: 'alice_approval',
          approval_model: 'alice_3tier_v1',
          card_id: pc.confirmation_id || `confirm-${t.task_id}`,
          confirmation_id: pc.confirmation_id || null,
          task_id: t.task_id,
          step_id: pc.step_id || null,
          risk_level: pc.risk_level || 'L2',
          tier: isL3 ? 3 : 2,
          title: requiresHwSig
            ? 'Tier-3 硬件核身待 Mac Touch ID 确认'
            : (isSpecialHighRisk ? '特殊高危事项确认（支持单次或时效授权）' : '事项执行确认（支持单次或长期允许）'),
          summary: sc.summary || '请核对目标范围后选择本次放行、长期允许或拒绝',
          capability_id: sc.capability_id || null,
          action_kind: pc.action_kind || sc.action_kind || null,
          matter_scope_key: pc.matter_scope_key || sc.matter_scope_key || null,
          matter_scope_label: pc.matter_scope_label || sc.matter_scope_label || null,
          is_special_high_risk: isSpecialHighRisk,
          high_risk_category: pc.high_risk_category || sc.high_risk_category || null,
          allowed_decisions: Array.isArray(pc.allowed_decisions)
            ? pc.allowed_decisions
            : (isSpecialHighRisk ? ['allow_once', 'deny', 'allow_ttl'] : ['allow_once', 'deny', 'allow_standing']),
          ttl_presets_seconds: Array.isArray(pc.ttl_presets_seconds) ? pc.ttl_presets_seconds : [1800, 3600, 7200, 86400],
          default_ttl_seconds: pc.default_ttl_seconds || (isSpecialHighRisk ? 3600 : null),
          targets: Array.isArray(sc.targets) ? sc.targets : [],
          argv: pc.argv || sc.argv || null,
          cwd: pc.cwd || sc.cwd || null,
          env_hash: pc.env_hash || sc.env_hash || null,
          estimated_cost_usd: sc.estimated_cost_usd ?? null,
          taint_level: pc.taint_level || t.taint_level || t.final_result?.taint_level || null,
          requires_hardware_signature: requiresHwSig,
          challenge_nonce: pc.challenge_nonce || pc.nonce || null,
          action_scope_sha256: pc.action_scope_sha256 || null,
          expires_at: pc.expires_at || null,
          status: 'pending'
        })
      }
    }
    return cards
  }

  renderCardActionButtonsHtml(actions = []) {
    if (!Array.isArray(actions) || actions.length === 0) return ''
    const btns = actions.map(act => {
      if (!act || !act.label) return ''
      const kind = act.kind || (act.prompt ? 'follow_up_prompt' : (act.url ? 'open_url' : (act.endpoint ? 'http_action' : 'follow_up_prompt')))
      if (kind === 'open_url' && act.url && /^https?:\/\//i.test(String(act.url))) {
        return `<a class="btn outline sm jarvis-link-btn" href="${escapeHtml(act.url)}" target="_blank" rel="noopener noreferrer">${pulseIconSvg('externalLink')}<span>${escapeHtml(act.label)}</span></a>`
      }
      if (kind === 'http_action' && act.endpoint) {
        const payloadJson = act.payload ? JSON.stringify(act.payload) : '{}'
        return `<button type="button" class="btn outline sm" data-card-http-endpoint="${escapeHtml(act.endpoint)}" data-card-http-method="${escapeHtml(act.method || 'POST')}" data-card-http-payload="${escapeHtml(payloadJson)}">${escapeHtml(act.label)}</button>`
      }
      const prompt = act.prompt || act.path || act.label
      return `<button type="button" class="jarvis-pill jarvis-sc-action-pill" data-card-followup="${escapeHtml(prompt)}"><i class="jarvis-pill-dot" aria-hidden="true"></i><span>${escapeHtml(act.label)}</span></button>`
    }).filter(Boolean)
    return btns.length > 0 ? `<div class="jarvis-sc-actions">${btns.join('')}</div>` : ''
  }

  renderHotlistCardHtml(card) {
    const items = Array.isArray(card.items) ? card.items : []
    const provenance = card.provenance_badge || TAINT_LABELS[card.taint_level || 'T2'] || '外部网页源 (T2 隔离)'
    const latencyPill = card.latency_ms != null ? `<span class="jarvis-timing-pill">${Math.round(Number(card.latency_ms))}ms</span>` : ''
    const srcLink = card.source_url && /^https?:\/\//i.test(String(card.source_url))
      ? `<a class="jarvis-sc-extlink" href="${escapeHtml(card.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(card.source_name || '查看原榜单')} ${pulseIconSvg('externalLink')}</a>`
      : (card.source_name ? `<span class="jarvis-sub">${escapeHtml(card.source_name)}</span>` : '')

    const rowsHtml = items.slice(0, 15).map(item => {
      const rank = Number(item.rank || 0)
      const rankCls = rank === 1 ? 'rank-1' : (rank === 2 ? 'rank-2' : (rank === 3 ? 'rank-3' : 'rank-n'))
      const heat = item.heat_text || (item.heat_score != null ? `${item.heat_score} 热度` : '')
      const hasUrl = item.url && /^https?:\/\//i.test(String(item.url))
      const titleNode = hasUrl
        ? `<a class="jarvis-hot-title-link" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)}</a>`
        : `<span class="jarvis-hot-title-text">${escapeHtml(item.title)}</span>`
      const followPrompt = item.follow_up_prompt || `请结合背景深入解读热榜话题：「${item.title}」的核心脉络与关键观点`
      const excerptHtml = item.excerpt
        ? `<details class="jarvis-hot-excerpt"><summary>摘要解读</summary><div class="jarvis-hot-excerpt-body">${escapeHtml(item.excerpt)}</div></details>`
        : ''
      const extBtn = hasUrl
        ? `<a class="jarvis-hot-ext" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer" title="打开外部原链接">${pulseIconSvg('externalLink')}</a>`
        : ''
      return `
        <div class="jarvis-hot-row">
          <span class="jarvis-hot-rank ${rankCls}">${rank || '·'}</span>
          <div class="jarvis-hot-main">
            <div class="jarvis-hot-line1">
              ${titleNode}
              ${heat ? `<span class="jarvis-hot-heat">${escapeHtml(heat)}</span>` : ''}
            </div>
            ${excerptHtml}
          </div>
          <div class="jarvis-hot-cta">
            ${extBtn}
            <button type="button" class="btn outline sm jarvis-hot-ask-btn" data-card-followup="${escapeHtml(followPrompt)}">追问解读</button>
          </div>
        </div>
      `
    }).join('')

    return `
      <section class="jarvis-sc-card jarvis-sc-hotlist" data-structured-card="hotlist_card">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-warn" aria-hidden="true">${pulseIconSvg('flame')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || '实时热搜榜')}</div>
              ${card.subtitle ? `<div class="jarvis-sub">${escapeHtml(card.subtitle)}</div>` : ''}
            </div>
          </div>
          <div class="jarvis-sc-badges">
            ${latencyPill}
            <span class="jarvis-taint-pill taint-T2">${escapeHtml(provenance)}</span>
            ${srcLink}
          </div>
        </header>
        <div class="jarvis-hot-list">${rowsHtml || '<div class="jarvis-sub">暂无榜单条目。</div>'}</div>
        ${this.renderCardActionButtonsHtml(card.actions)}
      </section>
    `
  }

  renderWorkspaceHealthCardHtml(card) {
    const overall = String(card.overall_status || 'healthy').toLowerCase()
    const statusMap = {
      healthy: {label: '运行平稳', cls: 'jarvis-st-completed'},
      degraded: {label: '部分降级', cls: 'jarvis-st-awaiting_confirmation'},
      warning: {label: '需留意', cls: 'jarvis-st-awaiting_confirmation'},
      critical: {label: '异常告警', cls: 'jarvis-st-failed'}
    }
    const st = statusMap[overall] || statusMap.healthy
    const dirtyCount = Number(card.dirty_count || 0)
    const stashCount = card.stash_count != null ? Number(card.stash_count) : null
    const latencyPill = card.latency_ms != null ? `<span class="jarvis-timing-pill">${Number(card.latency_ms).toFixed(1)}ms</span>` : ''

    const gitBadges = []
    if (card.git_branch) {
      const headShort = card.git_head ? `@${String(card.git_head).slice(0, 7)}` : ''
      gitBadges.push(`<span class="jarvis-ws-meta-pill"><strong class="mono">${escapeHtml(card.git_branch)}${escapeHtml(headShort)}</strong></span>`)
    }
    gitBadges.push(dirtyCount > 0
      ? `<span class="jarvis-ws-meta-pill is-warn">未提交草稿 ${dirtyCount} 项</span>`
      : `<span class="jarvis-ws-meta-pill is-ok">工作区干净</span>`)
    if (stashCount && stashCount > 0) {
      gitBadges.push(`<span class="jarvis-ws-meta-pill is-iris">stash 保护 ×${stashCount}</span>`)
    }

    const daemons = Array.isArray(card.daemons) ? card.daemons : []
    const daemonsHtml = daemons.length > 0
      ? `<div class="jarvis-ws-daemons">${daemons.map(d => {
          const ok = ['running', 'healthy', 'online'].includes(String(d.status || '').toLowerCase())
          const warn = String(d.status || '').toLowerCase() === 'degraded'
          const dotCls = ok ? 'dot-ok' : (warn ? 'dot-warn' : 'dot-err')
          const meta = [d.port ? `:${d.port}` : '', d.pid ? `PID ${d.pid}` : '', d.detail || ''].filter(Boolean).join(' · ')
          return `<span class="jarvis-daemon-pill"><i class="jarvis-daemon-dot ${dotCls}" aria-hidden="true"></i><strong>${escapeHtml(d.name)}</strong>${meta ? `<span class="jarvis-sub">${escapeHtml(meta)}</span>` : ''}</span>`
        }).join('')}</div>`
      : ''

    const tc = card.task_counts
    const taskPillsHtml = tc
      ? `<div class="jarvis-ws-counts">
          <span class="jarvis-count-pill tone-ok">通过 <strong>${Number(tc.completed || 0)}</strong></span>
          <span class="jarvis-count-pill tone-iris">待验收 <strong>${Number(tc.pending_review || 0)}</strong></span>
          <span class="jarvis-count-pill tone-cyan">执行中 <strong>${Number(tc.running || 0)}</strong></span>
          <span class="jarvis-count-pill ${Number(tc.stalled || 0) > 0 ? 'tone-err' : 'tone-muted'}">卡死 <strong>${Number(tc.stalled || 0)}</strong></span>
          ${Number(tc.failed || 0) > 0 ? `<span class="jarvis-count-pill tone-err">失败 <strong>${Number(tc.failed || 0)}</strong></span>` : ''}
        </div>`
      : ''

    const alerts = Array.isArray(card.alerts) ? card.alerts.filter(Boolean) : []
    const alertsHtml = alerts.length > 0
      ? `<div class="jarvis-ws-alerts">${alerts.map(a => `<div class="jarvis-egress-banner">${pulseIconSvg('shieldAlert')} <span>${escapeHtml(a)}</span></div>`).join('')}</div>`
      : `<div class="jarvis-ws-nominal">✓ 看门狗与异常摘要巡检正常，0 新增阻塞告警</div>`

    const allActions = [...(Array.isArray(card.suggested_actions) ? card.suggested_actions : []), ...(Array.isArray(card.actions) ? card.actions : [])]

    return `
      <section class="jarvis-sc-card jarvis-sc-workspace" data-structured-card="workspace_health_card">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-ok" aria-hidden="true">${pulseIconSvg('activity')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || card.workspace_alias || '工作区态势体检')}</div>
              <div class="jarvis-sub mono">${escapeHtml(card.workspace_alias ? `${card.workspace_alias} · ${card.workspace_path}` : card.workspace_path)}</div>
            </div>
          </div>
          <div class="jarvis-sc-badges">
            ${latencyPill}
            <span class="jarvis-badge ${st.cls}">${st.label}</span>
          </div>
        </header>
        <div class="jarvis-ws-git-row">${gitBadges.join('')}</div>
        ${daemonsHtml}
        ${taskPillsHtml}
        ${card.quota_summary ? `<div class="jarvis-sub">${escapeHtml(card.quota_summary)}</div>` : ''}
        ${alertsHtml}
        ${this.renderCardActionButtonsHtml(allActions)}
      </section>
    `
  }

  renderDownloadJobCardHtml(card) {
    const pct = Math.max(0, Math.min(100, Number(card.progress_pct ?? (card.status === 'completed' ? 100 : 0))))
    const statusLabels = {
      queued: '排队中',
      awaiting_approval: '待确认',
      downloading: '下载中',
      verifying: 'ffprobe 验真中',
      completed: '下载完成',
      failed: '下载失败',
      cancelled: '已取消'
    }
    const statusClsMap = {
      queued: 'jarvis-st-created',
      awaiting_approval: 'jarvis-st-awaiting_confirmation',
      downloading: 'jarvis-st-running',
      verifying: 'jarvis-st-routed',
      completed: 'jarvis-st-completed',
      failed: 'jarvis-st-failed',
      cancelled: 'jarvis-st-cancelled'
    }
    const stLabel = statusLabels[card.status] || card.status || '处理中'
    const stCls = statusClsMap[card.status] || 'jarvis-st-running'
    const speedStr = formatSpeedHuman(card.speed_bps, card.speed_text)
    const etaStr = card.status === 'completed' ? '已完成' : formatEtaHuman(card.eta_seconds)
    const dlSizeStr = card.downloaded_bytes != null || card.total_bytes != null
      ? `${formatBytesHuman(card.downloaded_bytes || 0)}${card.total_bytes ? ` / ${formatBytesHuman(card.total_bytes)}` : ''}`
      : ''
    const freeDiskStr = card.free_disk_bytes != null ? `可用磁盘 ${formatBytesHuman(card.free_disk_bytes)}` : ''

    return `
      <section class="jarvis-sc-card jarvis-sc-download" data-structured-card="download_job_card">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-cyan" aria-hidden="true">${pulseIconSvg('film')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || '受控媒体下载')}</div>
              <div class="jarvis-sub mono">${escapeHtml(card.target_path || '~/Movies/')}</div>
            </div>
          </div>
          <div class="jarvis-sc-badges">
            ${card.engine ? `<span class="jarvis-timing-pill">${escapeHtml(card.engine)}</span>` : ''}
            <span class="jarvis-badge ${stCls}">${escapeHtml(stLabel)}</span>
          </div>
        </header>
        <div class="jarvis-dl-bar-row">
          <div class="jarvis-dl-bar-svg">${renderPulseDitherBarSvg(pct, {width: 240, height: 14, cols: 30, rows: 3})}</div>
          <span class="jarvis-dl-pct">${pct.toFixed(1)}%</span>
        </div>
        <div class="jarvis-dl-metrics">
          ${dlSizeStr ? `<span class="jarvis-ws-meta-pill">${escapeHtml(dlSizeStr)}</span>` : ''}
          <span class="jarvis-ws-meta-pill">速率 <strong>${escapeHtml(speedStr)}</strong></span>
          <span class="jarvis-ws-meta-pill">ETA <strong>${escapeHtml(etaStr)}</strong></span>
          ${freeDiskStr ? `<span class="jarvis-ws-meta-pill is-ok">${escapeHtml(freeDiskStr)}</span>` : ''}
          ${card.ffprobe_verified ? `<span class="jarvis-ws-meta-pill is-ok">✓ ffprobe 容器验真通过</span>` : ''}
        </div>
        ${card.media_summary ? `<div class="jarvis-sub">${escapeHtml(card.media_summary)}</div>` : ''}
        ${this.renderCardActionButtonsHtml(card.actions)}
      </section>
    `
  }

  renderBossDecisionCardHtml(card, task) {
    const taskId = String(card.task_id || task?.task_id || '')
    const decisionId = String(card.decision_id || '')
    const decisionKey = decisionId || card.card_id || `boss-${taskId || 'global'}`
    const localState = this.bossDecisionStates.get(decisionKey)
    const subsystemMap = {
      watchdog: '进程看门狗上报',
      task_relay: '下属接力耗尽上报',
      task_relay_escalation: '下属接力耗尽上报',
      quota_butler: '额度管家上报'
    }
    const subLabel = subsystemMap[card.source_subsystem || card.category] || '总管家上报拍板'
    const failedRoutes = Array.isArray(card.failed_routes) ? card.failed_routes.filter(Boolean) : []
    const fallbackTarget = String(
      card.fallback_target
      || card.recommended_fallback
      || SUBORDINATE_HARNESS_ORDER.find(h => !failedRoutes.includes(h.id))?.id
      || 'claude'
    )
    const isResolved = Boolean(localState) || (card.status && card.status !== 'pending')
    const pauseLabel = card.source_subsystem === 'watchdog' ? '暂停守护' : '终止任务'

    const failedHtml = failedRoutes.length > 0
      ? `<div class="jarvis-matter-scope-pill">${pulseIconSvg('reroute')}<span>已自动尝试未果：<strong>${escapeHtml(failedRoutes.map(r => friendlyExecutor(r)).join(' → '))}</strong></span></div>`
      : ''

    let ctaHtml = ''
    if (isResolved) {
      const text = localState?.label
        || (card.status === 'paused' || card.status === 'cancelled' ? '已按主人指令暂停/终止' : '已按主人拍板继续/换路执行')
      ctaHtml = `<div class="jarvis-approval-resolved is-ok">${pulseIconSvg('check')}<span>${escapeHtml(text)}</span></div>`
    } else {
      const routeOptionsHtml = SUBORDINATE_HARNESS_ORDER.map(h =>
        `<option value="${escapeHtml(h.id)}" ${h.id === fallbackTarget ? 'selected' : ''}>换路至 ${escapeHtml(h.label)}</option>`
      ).join('')
      ctaHtml = `
        <div class="jarvis-boss-route-bar">
          <button type="button" class="btn tinted-ok sm" data-boss-decision-act="continue" data-boss-decision-id="${escapeHtml(decisionId)}" data-boss-task-id="${escapeHtml(taskId)}" data-boss-key="${escapeHtml(decisionKey)}">${pulseIconSvg('refresh')}<span>继续重试</span></button>
          <span class="jarvis-ttl-group">
            <select class="jarvis-composer-select jarvis-ttl-select" data-boss-route-for="${escapeHtml(decisionKey)}" aria-label="选择换路目标 Harness">
              ${routeOptionsHtml}
            </select>
            <button type="button" class="btn tinted-iris sm" data-boss-decision-act="switch_route" data-boss-decision-id="${escapeHtml(decisionId)}" data-boss-task-id="${escapeHtml(taskId)}" data-boss-key="${escapeHtml(decisionKey)}">${pulseIconSvg('reroute')}<span>换路执行</span></button>
          </span>
          <button type="button" class="btn danger sm" data-boss-decision-act="pause" data-boss-decision-id="${escapeHtml(decisionId)}" data-boss-task-id="${escapeHtml(taskId)}" data-boss-key="${escapeHtml(decisionKey)}">${pulseIconSvg('stop')}<span>${escapeHtml(pauseLabel)}</span></button>
        </div>
      `
    }

    return `
      <section class="jarvis-sc-card jarvis-sc-boss-decision" data-structured-card="boss_decision_card" data-decision-key="${escapeHtml(decisionKey)}">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-warn" aria-hidden="true">${pulseIconSvg('bell')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || '总管家自愈/接力未果，请主人拍板')}</div>
              ${card.summary ? `<div class="jarvis-sub">${escapeHtml(card.summary)}</div>` : ''}
            </div>
          </div>
          <div class="jarvis-sc-badges">
            <span class="jarvis-badge jarvis-st-awaiting_confirmation">${escapeHtml(subLabel)}</span>
          </div>
        </header>
        ${failedHtml}
        ${ctaHtml}
      </section>
    `
  }

  renderTieredApprovalCardHtml(card, task) {
    if (card.card_variant === 'boss_decision' || (card.decision_id && !card.confirmation_id)) {
      return this.renderBossDecisionCardHtml(card, task)
    }

    const taskId = String(card.task_id || task?.task_id || '')
    const confirmId = String(card.confirmation_id || '')
    const approvalKey = confirmId || card.card_id || taskId
    const localDecision = approvalKey ? this.approvalActionStates.get(approvalKey) : null
    const requiresHwSig = Boolean(card.requires_hardware_signature)
    const isL3 = card.risk_level === 'L3' || Number(card.tier) === 3 || requiresHwSig
    const allowedDecisions = Array.isArray(card.allowed_decisions) ? card.allowed_decisions : []
    const isSpecialHighRisk = Boolean(card.is_special_high_risk)
      || (allowedDecisions.includes('allow_ttl') && !allowedDecisions.includes('allow_standing'))

    const taint = card.taint_level || task?.taint_level || null
    const hasTaintWarn = (taint && taint !== 'T0') || Boolean(card.taint_warning)
    const taskStatus = task?.status || 'awaiting_confirmation'
    const resolvedStatus = localDecision
      ? (localDecision.decision === 'deny' ? 'rejected' : 'approved')
      : (card.status && card.status !== 'pending'
        ? card.status
        : (taskStatus === 'completed' || taskStatus === 'running'
          ? 'approved'
          : (taskStatus === 'cancelled' ? 'rejected' : 'pending')))

    const highRiskCategoryLabels = {
      destructive_delete: '删除 / 破坏性清理',
      system_config: '系统 / 守护配置变更',
      credential_or_login: '账号登录 / 敏感凭据',
      external_publish_or_financial: '对外发布 / 资金操作',
      shell_escalation: '高权命令执行'
    }
    const highRiskBannerHtml = isSpecialHighRisk
      ? `<div class="jarvis-egress-banner">${pulseIconSvg('clock')} <strong>特殊高危事项${card.high_risk_category && highRiskCategoryLabels[card.high_risk_category] ? `（${escapeHtml(highRiskCategoryLabels[card.high_risk_category])}）` : ''}：</strong>禁止永久免批，仅允许单次放行或设定时效授权（到期自动失效重审）。</div>`
      : ''

    const taintBannerHtml = hasTaintWarn
      ? `<div class="jarvis-egress-banner">${pulseIconSvg('shieldAlert')} <strong>外部污点告警 [${escapeHtml(taint || 'T2')}]：</strong>${escapeHtml(card.taint_warning || '当前上下文包含外部不可信数据，请仔细核对目标路径与命令参数')}</div>`
      : ''

    const scopeLabel = card.matter_scope_label || card.matter_scope_key || ''
    const scopePillHtml = scopeLabel
      ? `<div class="jarvis-matter-scope-pill">${pulseIconSvg('shieldCheck')}<span>事项授权范围：<strong class="mono">${escapeHtml(scopeLabel)}</strong></span></div>`
      : ''

    const metaPills = []
    if (card.capability_id) metaPills.push(`<span class="jarvis-ws-meta-pill mono">${escapeHtml(card.capability_id)}</span>`)
    if (card.action_kind) metaPills.push(`<span class="jarvis-ws-meta-pill">动作 <strong>${escapeHtml(card.action_kind)}</strong></span>`)
    if (card.estimated_size_bytes != null) metaPills.push(`<span class="jarvis-ws-meta-pill">预计大小 <strong>${escapeHtml(formatBytesHuman(card.estimated_size_bytes))}</strong></span>`)
    if (card.free_disk_bytes != null) metaPills.push(`<span class="jarvis-ws-meta-pill is-ok">磁盘余量 <strong>${escapeHtml(formatBytesHuman(card.free_disk_bytes))}</strong></span>`)
    if (card.estimated_cost_usd != null) metaPills.push(`<span class="jarvis-ws-meta-pill">预估花费 <strong>$${Number(card.estimated_cost_usd).toFixed(4)}</strong></span>`)

    const targets = Array.isArray(card.targets) ? card.targets.filter(Boolean) : []
    const targetsHtml = targets.length > 0
      ? `<div class="jarvis-sub">目标对象：<span class="mono">${escapeHtml(targets.join(' · '))}</span></div>`
      : ''

    const argvList = Array.isArray(card.argv) ? card.argv : null
    const l3ScopeHtml = (isL3 || argvList || card.cwd)
      ? `<div class="jarvis-l3-scope-well">
          ${argvList && argvList.length > 0 ? `<div class="jarvis-l3-line"><span class="jarvis-l3-key">argv[]</span><code class="mono">${escapeHtml(JSON.stringify(argvList))}</code></div>` : ''}
          ${card.cwd ? `<div class="jarvis-l3-line"><span class="jarvis-l3-key">cwd</span><code class="mono">${escapeHtml(card.cwd)}</code></div>` : ''}
          ${card.action_scope_sha256 ? `<div class="jarvis-l3-line"><span class="jarvis-l3-key">scope</span><code class="mono">${escapeHtml(String(card.action_scope_sha256).slice(0, 16))}…</code></div>` : ''}
        </div>`
      : ''

    const rawPresets = Array.isArray(card.ttl_presets_seconds) && card.ttl_presets_seconds.length > 0
      ? card.ttl_presets_seconds
      : ALICE_TTL_OPTIONS.map(o => o.seconds)
    const ttlOptions = rawPresets.map(sec => {
      const n = Number(sec)
      const hit = ALICE_TTL_OPTIONS.find(o => o.seconds === n)
      return {
        seconds: n,
        label: hit ? hit.label : (n >= 3600 ? `${Math.round(n / 3600)} 小时` : `${Math.max(1, Math.round(n / 60))} 分钟`)
      }
    })
    const defaultTtl = Number(card.default_ttl_seconds || 3600)

    let ctaHtml = ''
    if (resolvedStatus === 'approved') {
      let approvedMsg = requiresHwSig ? '已通过 Mac Touch ID 硬件核身并放行' : '已批准本次执行'
      if (localDecision?.decision === 'allow_standing') {
        approvedMsg = '已批准并设为「此事项长期允许」（可在顶部授权胶囊随时查看或撤销）'
      } else if (localDecision?.decision === 'allow_ttl') {
        approvedMsg = `已批准并开启时效授权（${formatTtlRemainingHuman(localDecision.expiresAt, localDecision.ttlSeconds)}，过期重审）`
      }
      ctaHtml = `<div class="jarvis-approval-resolved is-ok">${pulseIconSvg('check')} <span>${escapeHtml(approvedMsg)}</span></div>`
    } else if (resolvedStatus === 'rejected' || resolvedStatus === 'denied' || resolvedStatus === 'expired') {
      ctaHtml = `<div class="jarvis-approval-resolved is-muted">${pulseIconSvg('close')} <span>${resolvedStatus === 'expired' ? '审批超时已自动安全拒绝' : '已拒绝本次操作（对话保持顺畅可继续派活）'}</span></div>`
    } else if (requiresHwSig) {
      ctaHtml = `
        <div class="jarvis-touchid-prompt">
          <span class="jarvis-touchid-icon" aria-hidden="true">${pulseIconSvg('fingerprint')}</span>
          <div class="jarvis-touchid-copy">
            <strong>请在 Mac 端 Jarvis 浮窗按 Touch ID 指纹完成硬件核身</strong>
            <span class="jarvis-sub">M1 Secure Enclave P-256 芯片级签名防伪 · 核身完成后本页经 WebSocket 自动同步放行</span>
          </div>
          ${taskId ? `<button type="button" class="btn danger sm" data-alice-approve-task="${escapeHtml(taskId)}" data-alice-decision="deny" data-alice-key="${escapeHtml(approvalKey)}" data-alice-confirm-id="${escapeHtml(confirmId)}">${pulseIconSvg('close')}<span>拒绝</span></button>` : ''}
        </div>
      `
    } else if (taskId) {
      const standingOrTtlHtml = isSpecialHighRisk
        ? `<span class="jarvis-ttl-group">
            ${pulseIconSvg('clock')}
            <select class="jarvis-composer-select jarvis-ttl-select" data-alice-ttl-for="${escapeHtml(approvalKey)}" aria-label="高危事项时效授权时长">
              ${ttlOptions.map(opt => `<option value="${opt.seconds}" ${opt.seconds === defaultTtl ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`).join('')}
            </select>
            <button type="button" class="btn tinted-warn sm" data-alice-approve-task="${escapeHtml(taskId)}" data-alice-decision="allow_ttl" data-alice-key="${escapeHtml(approvalKey)}" data-alice-confirm-id="${escapeHtml(confirmId)}"><span>时效授权（过期重审）</span></button>
          </span>`
        : `<button type="button" class="btn tinted-iris sm" data-alice-approve-task="${escapeHtml(taskId)}" data-alice-decision="allow_standing" data-alice-key="${escapeHtml(approvalKey)}" data-alice-confirm-id="${escapeHtml(confirmId)}">${pulseIconSvg('shieldCheck')}<span>此事项长期允许</span></button>`

      ctaHtml = `
        <div class="jarvis-alice-approval-bar">
          <button type="button" class="btn tinted-ok sm" data-alice-approve-task="${escapeHtml(taskId)}" data-alice-decision="allow_once" data-alice-key="${escapeHtml(approvalKey)}" data-alice-confirm-id="${escapeHtml(confirmId)}">${pulseIconSvg('check')}<span>允许</span></button>
          ${standingOrTtlHtml}
          <button type="button" class="btn danger sm" data-alice-approve-task="${escapeHtml(taskId)}" data-alice-decision="deny" data-alice-key="${escapeHtml(approvalKey)}" data-alice-confirm-id="${escapeHtml(confirmId)}">${pulseIconSvg('close')}<span>拒绝</span></button>
        </div>
      `
    }

    const badgeText = requiresHwSig
      ? 'Tier-3 · Touch ID'
      : (isSpecialHighRisk ? '高危事项 · 时效重审' : 'Alice 事项确认')

    return `
      <section class="jarvis-sc-card jarvis-sc-approval ${isL3 || isSpecialHighRisk ? 'is-tier3' : 'is-tier2'}" data-structured-card="tiered_approval_card" data-approval-key="${escapeHtml(approvalKey)}">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon ${isL3 || isSpecialHighRisk ? 'tone-danger' : 'tone-err'}" aria-hidden="true">${pulseIconSvg(requiresHwSig ? 'fingerprint' : 'shieldAlert')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || (isSpecialHighRisk ? '特殊高危操作确认' : '受控事项确认'))}</div>
              ${card.summary ? `<div class="jarvis-sub">${escapeHtml(card.summary)}</div>` : ''}
            </div>
          </div>
          <div class="jarvis-sc-badges">
            <span class="jarvis-badge ${isL3 || isSpecialHighRisk ? 'jarvis-st-failed' : 'jarvis-st-awaiting_confirmation'}">${escapeHtml(badgeText)}</span>
          </div>
        </header>
        ${highRiskBannerHtml}
        ${taintBannerHtml}
        ${scopePillHtml}
        ${metaPills.length > 0 ? `<div class="jarvis-dl-metrics">${metaPills.join('')}</div>` : ''}
        ${targetsHtml}
        ${l3ScopeHtml}
        ${ctaHtml}
      </section>
    `
  }

  renderMemoryCandidateCardHtml(card) {
    const cid = String(card.candidate_id || card.id || '').trim()
    const localState = cid ? this.candidateActionStates.get(cid) : null
    const status = localState || card.status || 'pending'
    const kindLabel = MEMORY_KIND_LABELS[card.kind] || card.kind || '记忆'
    const taint = card.taint_level && card.taint_level !== 'T0' ? card.taint_level : null
    const tags = Array.isArray(card.tags) ? card.tags.filter(Boolean) : []
    const conflictText = card.conflict_hint
      || (card.similarity?.has_conflict ? '检测到与既有记忆存在潜在偏好冲突，请核对后再入库' : '')
      || (card.similarity?.has_duplicate ? '与既有长期记忆高度相似，请确认是否重复入库' : '')

    let actionsHtml = ''
    if (status === 'confirmed') {
      actionsHtml = `<div class="jarvis-approval-resolved is-ok">${pulseIconSvg('check')} <span>已确认转入正式长期记忆库</span></div>`
    } else if (status === 'rejected' || status === 'expired') {
      actionsHtml = `<div class="jarvis-approval-resolved is-muted">${pulseIconSvg('close')} <span>已拒绝并从 SQLite 物理擦除</span></div>`
    } else if (cid) {
      actionsHtml = `
        <div class="jarvis-actions">
          <button type="button" class="btn tinted-ok sm" data-mem-cand-confirm="${escapeHtml(cid)}">${pulseIconSvg('check')}<span>确认入库</span></button>
          <button type="button" class="btn danger sm" data-mem-cand-reject="${escapeHtml(cid)}">${pulseIconSvg('close')}<span>拒绝</span></button>
        </div>
      `
    }

    return `
      <section class="jarvis-sc-card jarvis-sc-memcand" data-structured-card="memory_candidate_card" data-candidate-id="${escapeHtml(cid)}">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-iris" aria-hidden="true">${pulseIconSvg('brain')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || '候选长期记忆待确认')}</div>
              <div class="jarvis-sub">作用域：${escapeHtml(card.scope || 'global')} · 提议来源：${escapeHtml(card.proposed_by || card.source || 'agent')}</div>
            </div>
          </div>
          <div class="jarvis-sc-badges">
            <span class="jarvis-badge jarvis-st-routed">${escapeHtml(kindLabel)}</span>
            ${taint ? `<span class="jarvis-taint-pill taint-${escapeHtml(taint)}">${escapeHtml(TAINT_LABELS[taint] || taint)}</span>` : ''}
          </div>
        </header>
        ${card.content ? `<div class="jarvis-memcand-content">${escapeHtml(card.content)}</div>` : '<div class="jarvis-sub">（当前只读视图隐藏了候选明文，需执行凭证查看并审批）</div>'}
        ${tags.length > 0 ? `<div class="jarvis-dl-metrics">${tags.map(tg => `<span class="jarvis-ws-meta-pill">#${escapeHtml(tg)}</span>`).join('')}</div>` : ''}
        ${conflictText ? `<div class="jarvis-egress-banner">${pulseIconSvg('shieldAlert')} <span>${escapeHtml(conflictText)}</span></div>` : ''}
        ${actionsHtml}
      </section>
    `
  }

  renderComparisonCardHtml(card) {
    const participants = Array.isArray(card.participants) ? card.participants : []
    const consensus = Array.isArray(card.consensus_points) ? card.consensus_points : []
    const rows = Array.isArray(card.rows) ? card.rows : []
    const tableHtml = rows.length > 0
      ? `<div class="jarvis-table-wrap"><table class="jarvis-diff-table"><thead><tr><th>对比维度</th><th>各方观点</th><th>推荐取舍</th></tr></thead><tbody>${
          rows.map(r => {
            const posHtml = Object.entries(r.positions || {}).map(([k, v]) => `<strong>${escapeHtml(k)}</strong>：${escapeHtml(v)}`).join('<br/>')
            return `<tr><td>${escapeHtml(r.dimension)}</td><td>${posHtml}</td><td>${escapeHtml(r.recommendation || '')}</td></tr>`
          }).join('')
        }</tbody></table></div>`
      : ''
    return `
      <section class="jarvis-sc-card jarvis-sc-comparison" data-structured-card="comparison_card">
        <header class="jarvis-sc-head">
          <div class="jarvis-sc-title-wrap">
            <span class="jarvis-sc-icon tone-orchid" aria-hidden="true">${pulseIconSvg('blind')}</span>
            <div>
              <div class="jarvis-sc-title">${escapeHtml(card.title || '双盲异构对比矩阵')}</div>
              ${card.subtitle ? `<div class="jarvis-sub">${escapeHtml(card.subtitle)}</div>` : ''}
            </div>
          </div>
          ${participants.length > 0 ? `<div class="jarvis-sc-badges">${participants.map(p => `<span class="jarvis-part-chip">${escapeHtml(p)}</span>`).join('')}</div>` : ''}
        </header>
        ${consensus.length > 0 ? `<div class="jarvis-sub"><strong>一致共识：</strong>${consensus.map(c => escapeHtml(c)).join('；')}</div>` : ''}
        ${tableHtml}
        ${card.recommendation ? `<div class="jarvis-route-line"><strong>综合建议：</strong>${escapeHtml(card.recommendation)}</div>` : ''}
        ${this.renderCardActionButtonsHtml(card.actions)}
      </section>
    `
  }

  renderSingleStructuredCardHtml(card, task) {
    if (!card || typeof card !== 'object') return ''
    switch (card.card_type) {
      case 'hotlist_card':
        return this.renderHotlistCardHtml(card)
      case 'workspace_health_card':
        return this.renderWorkspaceHealthCardHtml(card)
      case 'download_job_card':
        return this.renderDownloadJobCardHtml(card)
      case 'tiered_approval_card':
        return this.renderTieredApprovalCardHtml(card, task)
      case 'boss_decision_card':
        return this.renderBossDecisionCardHtml(card, task)
      case 'memory_candidate_card':
        return this.renderMemoryCandidateCardHtml(card)
      case 'comparison_card':
        return this.renderComparisonCardHtml(card)
      default:
        return ''
    }
  }

  renderStructuredCardsListHtml(cards, task) {
    if (!Array.isArray(cards) || cards.length === 0) return ''
    return cards.map(c => this.renderSingleStructuredCardHtml(c, task)).filter(Boolean).join('')
  }

  renderRelayTraceHtml(t) {
    const meta = resolveTaskHarnessMeta(t, this.taskRelayMeta)
    if (!meta.relayed && meta.attempts.length <= 1) return ''
    const chainLabel = meta.chain.length > 0
      ? meta.chain.map(h => friendlyExecutor(h)).join(' → ')
      : (meta.harnessId ? friendlyExecutor(meta.harnessId) : '自动接力')
    const stepsHtml = meta.attempts.length > 0
      ? `<div class="jarvis-relay-steps">${meta.attempts.map((att, idx) => {
          const hName = friendlyExecutor(att.harness_id || att.route || `step-${idx + 1}`)
          const ok = att.status === 'succeeded' || att.status === 'completed'
          const dur = att.duration_ms != null ? ` · ${Math.round(Number(att.duration_ms))}ms` : ''
          const reason = att.reason_code ? ` (${att.reason_code})` : ''
          return `<div>#${idx + 1} <strong>${escapeHtml(hName)}</strong> — ${ok ? '成功收口' : `未通过并自动换路${escapeHtml(reason)}`}${escapeHtml(dur)}</div>`
        }).join('')}</div>`
      : `<div class="jarvis-relay-steps"><div>总管家检测到前序路线受阻，已自动接力换路并完成闭环。</div></div>`
    return `
      <details class="jarvis-relay-trace">
        <summary>${pulseIconSvg('reroute')}<span>总管家自动接力换路：${escapeHtml(chainLabel)}</span></summary>
        ${stepsHtml}
      </details>
    `
  }

  renderTurnGroup(t, turnNo) {
    const stLabel = STATUS_LABELS[t.status] || t.status
    const rd = t.routing_decision
    const durMs = Number(t.quota_usage?.duration_ms || 0)
    const durPill = durMs > 0 ? `<span class="jarvis-timing-pill">${(durMs / 1000).toFixed(1)}s</span>` : ''
    const isRunning = ['created', 'routed', 'running'].includes(t.status)
    const liveBuf = this.streamingReplies.get(t.task_id)
    const taint = t.taint_level || t.final_result?.taint_level || liveBuf?.taintLevel || null
    const taintPill = taint && taint !== 'T0'
      ? `<span class="jarvis-taint-pill taint-${escapeHtml(taint)}">${escapeHtml(TAINT_LABELS[taint] || taint)}</span>`
      : ''

    const egressBanner = rd?.cloud_egress_disclosure?.disclosure_banner
      ? `<div class="jarvis-egress-banner">${escapeHtml(rd.cloud_egress_disclosure.disclosure_banner)}</div>`
      : ''

    const structuredCards = this.extractTaskStructuredCards(t, liveBuf)
    const structuredCardsHtml = this.renderStructuredCardsListHtml(structuredCards, t)
    const structuredCardsSig = structuredCards.length > 0 ? fastStringDigest(JSON.stringify(structuredCards)) : ''

    const failureBox = (() => {
      if (t.status !== 'failed' || !t.failure_info) return ''
      const fmt = formatWebFriendlyError(t.failure_info.reason_text, t.failure_info.code)
      return `<div class="jarvis-confirm-box is-failure">
        <div class="jarvis-err-card-head">
          <div class="jarvis-confirm-head">${pulseIconSvg('shieldAlert')}<strong>${escapeHtml(fmt.headline)}</strong></div>
          <span class="jarvis-err-badge">${escapeHtml(fmt.badge)}</span>
        </div>
        <div class="jarvis-err-summary">${escapeHtml(fmt.summary)}</div>
        ${fmt.suggestion ? `<div class="jarvis-err-suggestion">${escapeHtml(fmt.suggestion)}</div>` : ''}
        ${fmt.detail ? `<details class="jarvis-err-details"><summary>查看脱敏技术详情</summary><pre>${escapeHtml(fmt.detail)}</pre></details>` : ''}
        <div class="jarvis-actions">
          ${(t.failure_info.retry_options || []).map((opt, idx) => {
            const aid = String(opt.action_id || '').toLowerCase()
            const lbl = String(opt.label || '')
            const isTerm = /cancel|abort|terminate|stop/.test(aid) || /终止|取消/.test(lbl)
            const isLocal = /local/.test(aid) || opt.target_executor === 'local' || /@本地|断网/.test(lbl)
            const isReroute = /reroute|switch|fallback/.test(aid) || (Boolean(opt.target_executor) && !/same/.test(aid)) || /换路|改派/.test(lbl)
            const cls = isTerm ? 'btn danger sm' : (idx === 0 && !isReroute && !isLocal ? 'btn tinted-iris sm' : 'btn outline sm')
            const icon = isTerm ? pulseIconSvg('close') : (isLocal ? pulseIconSvg('shieldCheck') : (isReroute ? pulseIconSvg('reroute') : pulseIconSvg('refresh')))
            return `<button type="button" class="${cls}" data-retry-task="${escapeHtml(t.task_id)}" data-retry-action="${escapeHtml(opt.action_id)}" data-retry-target="${escapeHtml(opt.target_executor || '')}">${icon}<span>${escapeHtml(lbl)}</span></button>`
          }).join('')}
        </div>
      </div>`
    })()

    const orchBox = this.renderOrchestrationView(t)
    let bodyHtml = ''
    if (isRunning) {
      const live = liveBuf
      const participantsHtml = live && live.participants.size > 0
        ? Array.from(live.participants.entries()).map(([pid, p]) => `
            <div class="jarvis-part-live-card">
              <div class="jarvis-part-live-head">${escapeHtml(friendlyExecutor(p.executor))} · ${escapeHtml(p.role)}</div>
              <div class="jarvis-part-live-body" data-part-live-key="${escapeHtml(`${t.task_id}::${pid}`)}">${escapeHtml(p.text || p.stepText)}</div>
            </div>
          `).join('')
        : ''
      const initialLiveText = live?.partialReply || (participantsHtml ? '' : (live?.stepText || t.progress_summary?.current_step || '正在思考并组织回答…'))
      bodyHtml = `
        <div class="jarvis-result">
          <div class="jarvis-live-participants" data-live-participants-id="${escapeHtml(t.task_id)}" ${participantsHtml ? '' : 'hidden'}>${participantsHtml}</div>
          <div class="jarvis-live-stream-text" data-live-task-id="${escapeHtml(t.task_id)}" ${initialLiveText ? '' : 'hidden'}>${escapeHtml(initialLiveText)}</div>
        </div>
      `
    } else if (t.final_result?.summary_markdown) {
      bodyHtml = `<div class="jarvis-result">${this.renderRichMarkdown(t.final_result.summary_markdown, t.task_id)}</div>`
    } else if (t.status === 'cancelled') {
      bodyHtml = `<div class="jarvis-sub">已停止本次回答。</div>`
    }

    const actions = []
    if (t.final_result?.summary_markdown) {
      const isSpeakingThis = this.speakingTaskId === t.task_id
      actions.push(`<button type="button" class="btn ghost sm ${isSpeakingThis ? 'is-speaking' : ''}" data-speak-reply="${escapeHtml(t.task_id)}">${pulseIconSvg(isSpeakingThis ? 'volumeOff' : 'volume')}<span>${isSpeakingThis ? '停止播报' : '语音汇报'}</span></button>`)
      actions.push(`<button type="button" class="btn ghost sm" data-copy-reply="${escapeHtml(t.task_id)}">${pulseIconSvg('copy')}<span>复制回复</span></button>`)
    }
    if (t.final_result?.reversible_snapshot_id) {
      actions.push(`<button type="button" class="btn outline sm" data-rollback="${escapeHtml(t.task_id)}">${pulseIconSvg('undo')}<span>撤回文件移动</span></button>`)
    }
    if (t.orchestration_view?.mode === 'review' && t.status === 'completed') {
      actions.push(`<button type="button" class="btn outline sm" data-orch-action="${escapeHtml(t.task_id)}" data-orch-act="revise_draft">${pulseIconSvg('edit')}<span>打回修订</span></button>`)
    }
    if (!['completed', 'cancelled'].includes(t.status)) {
      const target = rd?.target_executor === 'dsh' ? 'codex' : 'dsh'
      actions.push(`<button type="button" class="btn ghost sm" data-reroute-task="${escapeHtml(t.task_id)}" data-reroute-target="${target}">${pulseIconSvg('reroute')}<span>${target === 'codex' ? '改派 Codex' : '改派 DSH'}</span></button>`)
    }

    const attachTag = Array.isArray(t.attachments) && t.attachments.length > 0 ? ` · 附带 ${t.attachments.length} 项材料` : ''
    const taskIdPill = t.task_id
      ? `<button type="button" class="jarvis-task-id-chip mono" data-copy-task-id="${escapeHtml(t.task_id)}" title="点击复制完整任务 ID：${escapeHtml(t.task_id)}">${escapeHtml(t.task_id)}</button>`
      : ''

    return `
      <div class="jarvis-turn-group" data-turn-task-id="${escapeHtml(t.task_id)}">
        <div class="jarvis-turn-user">
          <div class="jarvis-turn-user-body">${escapeHtml(t.original_prompt)}</div>
          <div class="jarvis-turn-user-meta">第 ${turnNo} 轮 · ${escapeHtml(friendlySurface(t.source_surface))}${escapeHtml(attachTag)} ${taskIdPill}</div>
        </div>
        <article class="jarvis-card" data-assistant-task-id="${escapeHtml(t.task_id)}" data-task-status="${escapeHtml(t.status)}">
          <div class="jarvis-card-top">
            <span class="jarvis-assistant-name">
              <i class="jarvis-status-dot st-${escapeHtml(t.status)}" aria-hidden="true"></i>
              <span class="jarvis-assistant-label-text">${escapeHtml(friendlyAssistantLabel(t))}</span>
            </span>
            <span class="jarvis-card-top-right">
              ${taskIdPill}
              ${taintPill}
              ${durPill}
              <span class="jarvis-badge jarvis-st-${escapeHtml(t.status)}" data-live-status-id="${escapeHtml(t.task_id)}">${escapeHtml(stLabel)}</span>
            </span>
          </div>
          ${egressBanner}
          ${this.renderRelayTraceHtml(t)}
          ${orchBox}
          <div class="jarvis-structured-cards" data-live-cards-id="${escapeHtml(t.task_id)}" data-cards-sig="${escapeHtml(structuredCardsSig)}" ${structuredCardsHtml ? '' : 'hidden'}>${structuredCardsHtml}</div>
          ${failureBox}
          ${bodyHtml}
          ${actions.length > 0 ? `<div class="jarvis-meta">${actions.join('')}</div>` : ''}
        </article>
      </div>
    `
  }

  renderOrchestrationView(t) {
    const ov = t.orchestration_view
    if (!ov) return ''
    const isLocal = ov.mode === 'local'
    const badgeCls = isLocal ? 'jarvis-local-badge' : 'jarvis-orch-badge'
    const participantsHtml = (ov.participants || []).map(p => {
      const tok = p.quota_usage ? `${Number(p.quota_usage.input_tokens || 0) + Number(p.quota_usage.output_tokens || 0)} tok` : '0 tok'
      return `<span class="jarvis-part-chip jarvis-part-${escapeHtml(p.status)}">${escapeHtml(p.role)} · ${escapeHtml(friendlyExecutor(p.executor_id))} [${escapeHtml(STATUS_LABELS[p.status] || p.status)}] · ${Number(p.duration_ms || 0)}ms · ${tok}</span>`
    }).join('')
    const consensusHtml = Array.isArray(ov.consensus_points) && ov.consensus_points.length > 0
      ? `<div class="jarvis-sub"><strong>一致结论：</strong>${ov.consensus_points.map(c => escapeHtml(c)).join('；')}</div>`
      : ''
    const matrixRows = Array.isArray(ov.divergence_matrix) ? ov.divergence_matrix : []
    const matrixHtml = matrixRows.length > 0
      ? `<div class="jarvis-table-wrap"><table class="jarvis-diff-table"><thead><tr><th>维度</th><th>各方观点</th><th>建议</th></tr></thead><tbody>${
          matrixRows.map(row => {
            const posText = Object.entries(row.positions || {}).map(([k, v]) => `<strong>${escapeHtml(k)}</strong>：${escapeHtml(v)}`).join('<br/>')
            return `<tr><td>${escapeHtml(row.dimension)}</td><td>${posText}</td><td>${escapeHtml(row.recommendation || '')}</td></tr>`
          }).join('')
        }</tbody></table></div>`
      : ''
    const rawDetails = ov.raw_outputs_expandable && (ov.participants || []).length > 0
      ? `<details class="jarvis-raw-details" data-load-outputs="${escapeHtml(t.task_id)}"><summary>查看 / 收起各方原始回答</summary><div class="jarvis-raw-body">点击展开后按需加载…</div></details>`
      : ''
    return `
      <div class="jarvis-orch-box">
        <div class="${badgeCls}">${escapeHtml(ov.isolation_badge_text || ov.mode)}</div>
        <div class="jarvis-part-row">${participantsHtml}</div>
        ${consensusHtml}
        ${matrixHtml}
        ${rawDetails}
      </div>
    `
  }

  sandboxPreviewCacheKey(art, stageTheme) {
    return `${art.key}|${fastStringDigest(art.source)}|${stageTheme}`
  }

  async resolveSandboxPreviewUrl(art, stageTheme) {
    const cacheKey = this.sandboxPreviewCacheKey(art, stageTheme)
    if (this.sandboxPreviewUrlCache.has(cacheKey)) {
      return this.sandboxPreviewUrlCache.get(cacheKey)
    }
    if (this._inflightSandboxPreviews.has(cacheKey)) {
      return this._inflightSandboxPreviews.get(cacheKey)
    }
    const promise = (async () => {
      try {
        const res = await this.api('/jarvis/v1/artifacts/sandbox-preview', {
          method: 'POST',
          body: JSON.stringify({
            html: art.source,
            theme: stageTheme
          })
        })
        const token = res?.token || res?.preview_token || ''
        const url = res?.preview_url || (token
          ? `/jarvis/v1/artifacts/sandbox-preview?token=${encodeURIComponent(token)}&theme=${encodeURIComponent(stageTheme)}`
          : `/jarvis/v1/artifacts/sandbox-preview?html_b64=${encodeURIComponent(utf8ToBase64(art.source))}&theme=${encodeURIComponent(stageTheme)}`)
        this.sandboxPreviewUrlCache.set(cacheKey, url)
        return url
      } catch {
        const fallbackUrl = `/jarvis/v1/artifacts/sandbox-preview?html_b64=${encodeURIComponent(utf8ToBase64(art.source))}&theme=${encodeURIComponent(stageTheme)}`
        this.sandboxPreviewUrlCache.set(cacheKey, fallbackUrl)
        return fallbackUrl
      } finally {
        this._inflightSandboxPreviews.delete(cacheKey)
      }
    })()
    this._inflightSandboxPreviews.set(cacheKey, promise)
    return promise
  }

  renderCanvasInnerHtml() {
    const art = this.activeArtifactKey ? this.artifactStore.get(this.activeArtifactKey) : null
    if (!art) return ''

    let bodyHtml = ''
    if (this.canvasShowSource) {
      const lang = art.kind === 'svg' ? 'svg' : (art.kind === 'html' ? 'html' : 'text')
      bodyHtml = `<pre class="jarvis-canvas-src"><code>${highlightCodePulse(art.source, lang)}</code></pre>`
    } else if (art.kind === 'svg') {
      const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(art.source)}`
      bodyHtml = `
        <div class="jarvis-canvas-stage stage-${escapeHtml(this.canvasStageTheme)}">
          <img class="jarvis-canvas-svg-img" src="${dataUrl}" alt="${escapeHtml(art.title)}" />
        </div>
      `
    } else if (art.kind === 'html') {
      const cacheKey = this.sandboxPreviewCacheKey(art, this.canvasStageTheme)
      const cachedUrl = this.sandboxPreviewUrlCache.get(cacheKey) || 'about:blank'
      bodyHtml = `
        <div class="jarvis-canvas-stage stage-${escapeHtml(this.canvasStageTheme)}">
          <iframe class="jarvis-canvas-iframe" sandbox="allow-scripts" referrerpolicy="no-referrer" data-sandbox-cache-key="${escapeHtml(cacheKey)}" src="${escapeHtml(cachedUrl)}"></iframe>
        </div>
      `
    } else {
      bodyHtml = `<pre class="jarvis-canvas-src"><code>${escapeHtml(art.source)}</code></pre>`
    }

    return `
      <div class="jarvis-canvas-head">
        <span class="jarvis-canvas-title">
          ${escapeHtml(art.title)}
          ${art.isStreamingPreview ? '<span class="jarvis-canvas-live-dot">● 实时绘制</span>' : ''}
        </span>
        <div class="jarvis-actions">
          <div class="jarvis-seg" role="group" aria-label="画布视图模式">
            <button type="button" class="jarvis-seg-btn ${!this.canvasShowSource ? 'active' : ''}" data-canvas-view="preview">画布</button>
            <button type="button" class="jarvis-seg-btn ${this.canvasShowSource ? 'active' : ''}" data-canvas-view="source">源码</button>
          </div>
          <div class="jarvis-seg" role="group" aria-label="画布底色">
            <button type="button" class="jarvis-seg-btn ${this.canvasStageTheme === 'light' ? 'active' : ''}" data-canvas-theme="light">浅</button>
            <button type="button" class="jarvis-seg-btn ${this.canvasStageTheme === 'checker' ? 'active' : ''}" data-canvas-theme="checker">棋盘</button>
            <button type="button" class="jarvis-seg-btn ${this.canvasStageTheme === 'dark' ? 'active' : ''}" data-canvas-theme="dark">深</button>
          </div>
          <button type="button" class="btn outline sm" id="jarvis-canvas-copy">${pulseIconSvg('copy')}<span>复制</span></button>
          <button type="button" class="btn outline sm" id="jarvis-canvas-download">${pulseIconSvg('download')}<span>下载</span></button>
          <button type="button" class="btn ghost sm" id="jarvis-canvas-close" title="收起画布">${pulseIconSvg('close')}</button>
        </div>
      </div>
      <div class="jarvis-canvas-body">${bodyHtml}</div>
    `
  }

  updateCanvasPaneInPlace(detail) {
    const pane = detail?.querySelector('#jarvis-canvas-pane')
    if (!pane) return
    const stage = detail.querySelector('.jarvis-inline-stage')
    const art = this.activeArtifactKey ? this.artifactStore.get(this.activeArtifactKey) : null
    if (!this.canvasOpen || !art) {
      pane.hidden = true
      stage?.classList.remove('canvas-active')
      return
    }
    pane.hidden = false
    stage?.classList.add('canvas-active')

    // Fast path during live SVG streaming: only swap <img src> with 0 canvas DOM teardown!
    const existingImg = !this.canvasShowSource && art.kind === 'svg'
      ? pane.querySelector('.jarvis-canvas-svg-img')
      : null
    if (existingImg && pane.dataset.renderedArtKey === art.key && pane.dataset.renderedTheme === this.canvasStageTheme) {
      existingImg.src = `data:image/svg+xml;base64,${utf8ToBase64(art.source)}`
      return
    }

    const nextSig = `${art.key}|${fastStringDigest(art.source)}|${this.canvasStageTheme}|${this.canvasShowSource ? 'src' : 'prev'}`
    if (pane.dataset.renderedCanvasSig !== nextSig) {
      pane.dataset.renderedArtKey = art.key
      pane.dataset.renderedTheme = this.canvasStageTheme
      pane.dataset.renderedCanvasSig = nextSig
      pane.innerHTML = this.renderCanvasInnerHtml()
    }

    if (!this.canvasShowSource && art.kind === 'html') {
      const cacheKey = this.sandboxPreviewCacheKey(art, this.canvasStageTheme)
      const iframe = pane.querySelector(`iframe[data-sandbox-cache-key="${CSS.escape(cacheKey)}"]`)
      if (iframe && (!iframe.getAttribute('src') || iframe.getAttribute('src') === 'about:blank')) {
        void this.resolveSandboxPreviewUrl(art, this.canvasStageTheme).then(url => {
          if (iframe.isConnected && iframe.dataset.sandboxCacheKey === cacheKey) {
            iframe.src = url
          }
        })
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 6. Governance Sub-Views Inline (Assets / Audit / Quotas + Bayer Dither)
  // ─────────────────────────────────────────────────────────────────────────

  async loadSubViewData(view) {
    try {
      if (view === 'butler') {
        const [, , scheds, cal, assets, decs, pol] = await Promise.all([
          this.fetchButlerLiveStatus({refresh: true}),
          this.fetchPermissionGrants(),
          this.api('/jarvis/v1/butler/schedules').catch(() => null),
          this.api('/jarvis/v1/butler/calendar').catch(() => null),
          this.api('/jarvis/v1/butler/assets').catch(() => null),
          this.api('/jarvis/v1/butler/decisions').catch(() => null),
          this.api('/jarvis/v1/policy').catch(() => null)
        ])
        if (scheds && typeof scheds === 'object') this.butlerSchedules = scheds
        if (cal && typeof cal === 'object') this.butlerCalendar = cal
        if (assets && typeof assets === 'object') this.butlerAssets = assets
        if (decs && typeof decs === 'object') this.butlerDecisions = decs
        if (pol?.policy && typeof pol.policy === 'object') this.personalPolicy = pol.policy
      } else if (view === 'memory') {
        const q = this.memorySearchQuery.trim()
        const memUrl = q
          ? `/jarvis/v1/memories/search?q=${encodeURIComponent(q)}&limit=60`
          : '/jarvis/v1/memories?limit=60'
        const [cands, mems, tel] = await Promise.all([
          this.api('/jarvis/v1/memories/candidates?auto_purge=0&limit=50'),
          this.api(memUrl),
          this.api('/jarvis/v1/telemetry/summary').catch(() => null)
        ])
        this.memoryCandidates = Array.isArray(cands?.items) ? cands.items : []
        this.pendingCandidatesCount = Number(cands?.pending_count ?? this.memoryCandidates.length)
        this.memoriesList = Array.isArray(mems?.items) ? mems.items : []
        if (tel && typeof tel === 'object') this.telemetrySummary = tel
      } else if (view === 'inbox') {
        const [inbox, tel] = await Promise.all([
          this.api('/jarvis/v1/decision-inbox?limit=80'),
          this.api('/jarvis/v1/telemetry/summary').catch(() => null)
        ])
        this.decisionInbox = inbox
        if (tel && typeof tel === 'object') this.telemetrySummary = tel
      } else if (view === 'assets') {
        const [health, sunset] = await Promise.all([
          this.api('/jarvis/v1/assets/health'),
          this.api('/jarvis/v1/extension/sunset')
        ])
        this.assetsHealth = health
        this.extensionSunset = sunset
      } else if (view === 'audit') {
        const q = this.auditRiskFilter ? `&risk_level=${encodeURIComponent(this.auditRiskFilter)}` : ''
        const data = await this.api(`/jarvis/v1/audit?limit=100${q}`)
        this.auditEvents = data.events || []
      } else if (view === 'quotas') {
        const [lb, qSnap, tel, pol] = await Promise.all([
          this.api('/jarvis/v1/quotas/leaderboard'),
          this.quotasSummary?.tightest_remaining_pct != null
            ? Promise.resolve(this.quotasSummary)
            : this.api('/jarvis/v1/quotas').catch(() => null),
          this.api('/jarvis/v1/telemetry/summary').catch(() => null),
          this.api('/jarvis/v1/policy').catch(() => null)
        ])
        this.quotaLeaderboard = lb
        if (qSnap && typeof qSnap === 'object') this.quotasSummary = qSnap
        if (tel && typeof tel === 'object') this.telemetrySummary = tel
        if (pol?.policy && typeof pol.policy === 'object') this.personalPolicy = pol.policy
      }
      this.lastErrorMessage = null
    } catch (err) {
      this.lastErrorMessage = `加载视图数据失败：${err.message}`
    }
    if (this.inlineStageActive) {
      this.mountInlineStageIntoDetail({forceRebuild: false})
    }
  }

  renderTelemetrySummaryStripHtml() {
    const s = this.telemetrySummary?.summary
    if (!s) return ''
    const totalIn = Number(s.quota?.total_input_tokens ?? 0)
    const cachedIn = Number(s.cached_input_tokens ?? s.quota?.cached_input_tokens ?? 0)
    const rawHitRate = s.prompt_cache_hit_rate != null
      ? Number(s.prompt_cache_hit_rate)
      : (totalIn > 0 && cachedIn > 0 ? cachedIn / totalIn : null)
    const hitPct = rawHitRate != null
      ? (rawHitRate <= 1 ? rawHitRate * 100 : rawHitRate)
      : null
    const ttftP50 = s.first_frame_ms?.p50
    const ttftP95 = s.first_frame_ms?.p95
    const latP50 = s.latency_ms?.p50
    const latP95 = s.latency_ms?.p95
    const toolCalls = s.tool_calls_count ?? 0
    const reactRounds = s.react_rounds ?? 0

    return `
      <div class="jarvis-telemetry-strip">
        <div class="jarvis-tel-metric">
          <span class="jarvis-sub">Prompt Cache 命中率</span>
          <div class="jarvis-tel-val-row">
            ${hitPct != null ? renderPulseDitherBarSvg(hitPct, {width: 80, height: 11, cols: 16, rows: 3}) : ''}
            <strong class="jarvis-tel-big ${hitPct != null && hitPct >= 90 ? 'tone-ok' : 'tone-accent'}">${hitPct != null ? `${hitPct.toFixed(1)}%` : '待采样'}</strong>
          </div>
        </div>
        <div class="jarvis-tel-metric">
          <span class="jarvis-sub">首字 TTFT (p50 / p95)</span>
          <strong class="jarvis-tel-big">${ttftP50 != null ? `${Math.round(ttftP50)}ms` : '--'} <span class="jarvis-sub">/ ${ttftP95 != null ? `${Math.round(ttftP95)}ms` : '--'}</span></strong>
        </div>
        <div class="jarvis-tel-metric">
          <span class="jarvis-sub">全轮耗时 (p50 / p95)</span>
          <strong class="jarvis-tel-big">${latP50 != null ? `${Math.round(latP50)}ms` : '--'} <span class="jarvis-sub">/ ${latP95 != null ? `${Math.round(latP95)}ms` : '--'}</span></strong>
        </div>
        <div class="jarvis-tel-metric">
          <span class="jarvis-sub">24h 回合 / 工具调用</span>
          <strong class="jarvis-tel-big">${Number(s.total_turns || 0)} 轮 <span class="jarvis-sub">· 工具 ${Number(toolCalls)} 次${reactRounds ? ` (${reactRounds} 步)` : ''}</span></strong>
        </div>
      </div>
    `
  }

  getQuotaAlertConfig() {
    const qa = this.personalPolicy?.quota_alerts
      || this.butlerStatus?.quota_alerts
      || this.butlerStatus?.quotas?.quota_alerts
      || {}
    return {
      line_5h: qa.line_5h === true,
      line_7d: qa.line_7d !== undefined ? Boolean(qa.line_7d) : true,
      line_expiring: qa.line_expiring === true
    }
  }

  renderQuotaAlertSwitchesHtml() {
    const qa = this.getQuotaAlertConfig()
    const items = [
      {key: 'line_5h', title: '5h 短窗线', desc: '5h / 24h 短周期低水位 (<20%) 告警', checked: qa.line_5h},
      {key: 'line_7d', title: '7d 周池线', desc: '7d / 周额度池低水位 (<20%) 告警（默认开启）', checked: qa.line_7d},
      {key: 'line_expiring', title: '临期线', desc: '48h 临期批次与快到期闲置提醒', checked: qa.line_expiring}
    ]
    return `
      <div class="jarvis-quota-alert-switches" role="group" aria-label="额度告警提醒开关">
        <div class="jarvis-quota-alert-switches-head">
          <strong>额度告警提醒开关</strong>
          <span class="jarvis-sub">按窗口线独立控制告警弹窗与红点提醒（默认仅开启 7d 线）</span>
        </div>
        <div class="jarvis-quota-alert-switches-row">
          ${items.map(it => `
            <label class="jarvis-quota-switch-pill${it.checked ? ' is-on' : ''}" title="${escapeHtml(it.desc)}">
              <input type="checkbox" data-quota-alert-line="${escapeHtml(it.key)}" ${it.checked ? 'checked' : ''} />
              <span class="jarvis-quota-switch-title">${escapeHtml(it.title)}</span>
              <span class="jarvis-quota-switch-state">${it.checked ? '已开启' : '已关闭'}</span>
            </label>
          `).join('')}
        </div>
      </div>
    `
  }

  async toggleQuotaAlertLine(lineKey, enabled) {
    const next = {
      ...this.getQuotaAlertConfig(),
      [lineKey]: Boolean(enabled)
    }
    try {
      const resp = await this.api('/jarvis/v1/policy', {
        method: 'POST',
        body: JSON.stringify({quota_alerts: next})
      })
      if (resp?.policy) this.personalPolicy = resp.policy
      await this.fetchButlerLiveStatus({refresh: false})
      this.lastErrorMessage = null
    } catch (err) {
      this.lastErrorMessage = `更新额度告警开关失败：${err.message}`
    }
    if (this.inlineStageActive) {
      this.mountInlineStageIntoDetail({forceRebuild: false})
    }
  }

  renderButlerSubviewHtml() {
    const bs = this.butlerStatus || {}
    const harnesses = this.getNormalizedSubordinateHarnesses()
    const r11Hold = bs.round11_backlog_hold
    const r11Paused = r11Hold ? Boolean(r11Hold.active !== false) : true
    const r11Reason = r11Hold?.reason || '按主人指令保持第 11 轮合并与积压派单暂停待命（严禁自动恢复）'

    const rawDecsFromApi = Array.isArray(this.butlerDecisions?.decisions)
      ? this.butlerDecisions.decisions
      : (Array.isArray(this.butlerDecisions?.items) ? this.butlerDecisions.items : [])
    const rawDecsFromStatus = Array.isArray(bs.pending_decisions) ? bs.pending_decisions : []
    const decMap = new Map()
    for (const d of [...rawDecsFromApi, ...rawDecsFromStatus]) {
      if (!d || typeof d !== 'object') continue
      const did = String(d.decision_id || d.id || '')
      if (!did || d.status === 'resolved') continue
      if (!decMap.has(did)) decMap.set(did, d)
    }
    const pendingDecisions = Array.from(decMap.values())

    const wd = bs.watchdog || {}
    const wdServices = Array.isArray(wd.services)
      ? wd.services
      : (Array.isArray(wd.items) ? wd.items : [])

    const qb = bs.quota_butler || bs.quotas || {}
    const qbPools = Array.isArray(qb.pools)
      ? qb.pools
      : (Array.isArray(qb.items)
        ? qb.items
        : (Array.isArray(qb.snapshot?.pools) ? qb.snapshot.pools : [...(Array.isArray(qb.low_pools) ? qb.low_pools : []), ...(Array.isArray(qb.expiring_idle_pools) ? qb.expiring_idle_pools : [])]))
    const qbWarnings = Array.isArray(qb.warnings) ? qb.warnings : (Array.isArray(qb.recommendations) ? qb.recommendations : [])

    const schedList = Array.isArray(this.butlerSchedules?.schedules)
      ? this.butlerSchedules.schedules
      : (Array.isArray(this.butlerSchedules?.items)
        ? this.butlerSchedules.items
        : (Array.isArray(bs.schedules) ? bs.schedules : (Array.isArray(bs.schedules?.items) ? bs.schedules.items : [])))

    const calList = Array.isArray(this.butlerCalendar?.events)
      ? this.butlerCalendar.events
      : (Array.isArray(this.butlerCalendar?.items)
        ? this.butlerCalendar.items
        : (Array.isArray(bs.calendar_upcoming) ? bs.calendar_upcoming : (Array.isArray(bs.calendar_upcoming?.items) ? bs.calendar_upcoming.items : [])))

    const assetList = Array.isArray(this.butlerAssets?.recorded_assets)
      ? this.butlerAssets.recorded_assets
      : (Array.isArray(this.butlerAssets?.expiring_assets)
        ? this.butlerAssets.expiring_assets
        : (Array.isArray(this.butlerAssets?.assets)
          ? this.butlerAssets.assets
          : (Array.isArray(this.butlerAssets?.items)
            ? this.butlerAssets.items
            : (Array.isArray(bs.assets?.expiring_assets)
              ? bs.assets.expiring_assets
              : (Array.isArray(bs.assets_summary?.expiring_items) ? bs.assets_summary.expiring_items : (Array.isArray(bs.assets_summary?.items) ? bs.assets_summary.items : []))))))

    const grants = Array.isArray(this.permissionGrants) ? this.permissionGrants : []

    const pendingDecisionsHtml = pendingDecisions.length > 0
      ? `<div class="jarvis-gov-section-head">
          <div>
            <strong>待主人拍板事项（${pendingDecisions.length} 项）</strong>
            <div class="jarvis-sub">总管家自愈或下属自动换路仍未解决的事项集中在此，一键拍板「继续重试 / 换路执行 / 暂停」。</div>
          </div>
        </div>
        <div class="jarvis-gov-cards-grid">
          ${pendingDecisions.map(d => this.renderBossDecisionCardHtml({
            card_type: 'tiered_approval_card',
            card_variant: 'boss_decision',
            decision_id: d.decision_id || d.id,
            source_subsystem: d.source_subsystem || d.subsystem || 'butler',
            task_id: d.task_id || null,
            title: d.title || '待主人拍板事项',
            summary: d.summary || d.reason || '',
            failed_routes: d.failed_routes || [],
            fallback_target: d.fallback_target || d.recommended_fallback || null,
            status: d.status || 'pending'
          }, null)).join('')}
        </div>`
      : ''

    const harnessRowsHtml = harnesses.map(h => `
      <div class="jarvis-butler-row">
        <div>
          <span class="jarvis-harness-item">
            <i class="jarvis-harness-dot ${h.dotCls}" aria-hidden="true"></i>
            <strong>${escapeHtml(h.label)}</strong>
          </span>
          <span class="jarvis-sub"> · ${escapeHtml(h.statusText)}${h.detail ? ` · ${escapeHtml(h.detail)}` : ''}</span>
        </div>
        <button type="button" class="btn outline sm" data-butler-dispatch-harness="@${escapeHtml(h.id)} ">调遣</button>
      </div>
    `).join('')

    const wdRowsHtml = wdServices.length > 0
      ? wdServices.slice(0, 8).map(svc => {
          const st = String(svc.status || (svc.healthy === false ? 'unhealthy' : 'healthy')).toLowerCase()
          const ok = ['healthy', 'running', 'online', 'ok'].includes(st)
          const healed = Number(svc.restart_count ?? svc.self_healed_count ?? 0)
          return `
            <div class="jarvis-butler-row">
              <div>
                <strong>${escapeHtml(svc.name || svc.service_id || '受控守护服务')}</strong>
                ${svc.port ? `<span class="jarvis-sub mono"> :${escapeHtml(svc.port)}</span>` : ''}
                ${healed > 0 ? `<span class="jarvis-sub"> · 自愈重启 ×${healed}</span>` : ''}
              </div>
              <span class="jarvis-badge ${ok ? 'jarvis-st-completed' : 'jarvis-st-failed'}">${ok ? '运行平稳' : escapeHtml(st)}</span>
            </div>
          `
        }).join('')
      : '<div class="jarvis-sub">进程看门狗持续后台巡检中：异常自动重启自愈，自愈未果自动推送提醒供主人拍板。</div>'

    const quotaRowsHtml = [
      this.renderQuotaAlertSwitchesHtml(),
      `<div class="jarvis-butler-row">
        <div>
          <strong>第 11 轮合并与积压派单护栏</strong>
          <div class="jarvis-sub">${escapeHtml(r11Reason)}</div>
        </div>
        <span class="jarvis-badge ${r11Paused ? 'jarvis-st-routed' : 'jarvis-st-completed'}">${r11Paused ? '暂停待命（只读）' : '运行中'}</span>
      </div>`,
      ...qbPools.slice(0, 6).map(p => {
        const rem = p.remaining_pct ?? p.pct
        const remNum = rem != null && Number.isFinite(Number(rem)) ? Math.round(Number(rem)) : null
        const poolTitle = p.name || p.pool_id || (p.provider ? `${p.provider}${p.window ? ` / ${p.window}` : ''}` : '模型额度池')
        const resetText = p.reset_hint
          || (p.hours_until_reset != null && Number.isFinite(Number(p.hours_until_reset)) ? `${Number(p.hours_until_reset).toFixed(1)}h 后重置` : '')
          || (p.expires_at ? String(p.expires_at).slice(0, 16).replace('T', ' ') : '')
        const toneCls = remNum == null ? '' : (remNum < 20 ? 'is-err' : (remNum < 50 ? 'is-warn' : 'is-ok'))
        return `
          <div class="jarvis-butler-row">
            <div class="jarvis-butler-row-main">
              <strong class="mono">${escapeHtml(poolTitle)}</strong>
              ${resetText ? `<span class="jarvis-sub"> · ${escapeHtml(resetText)}</span>` : ''}
            </div>
            <span class="jarvis-ws-meta-pill ${toneCls}">${remNum != null ? `余量 ${remNum}%` : escapeHtml(p.status || '正常')}</span>
          </div>
        `
      }),
      ...qbWarnings.slice(0, 3).map(w => `<div class="jarvis-egress-banner">${pulseIconSvg('bell')}<span>${escapeHtml(typeof w === 'string' ? w : (w.summary || w.message || ''))}</span></div>`)
    ].join('')

    const schedRowsHtml = [
      ...schedList.slice(0, 6).map(s => {
        const sid = String(s.schedule_id || s.id || '')
        const expr = s.cron_expr || s.schedule_expr || s.interval_human || s.run_at || '定时触发'
        return `
          <div class="jarvis-butler-row">
            <div>
              <strong>${escapeHtml(s.title || s.name || s.prompt || '定时任务')}</strong>
              <div class="jarvis-sub mono">${escapeHtml(expr)}${s.next_run_at ? ` · 下次 ${escapeHtml(String(s.next_run_at).slice(0, 16).replace('T', ' '))}` : ''}</div>
            </div>
            ${sid ? `<button type="button" class="btn ghost sm" data-delete-butler-sched="${escapeHtml(sid)}">${pulseIconSvg('trash')}</button>` : ''}
          </div>
        `
      }),
      ...calList.slice(0, 4).map(ev => `
        <div class="jarvis-butler-row">
          <div>
            <strong>日程：${escapeHtml(ev.title || ev.summary || '即将开始日程')}</strong>
            <div class="jarvis-sub">${escapeHtml(ev.start_at || ev.time || '')}${ev.prep_status ? ` · ${escapeHtml(ev.prep_status)}` : ''}</div>
          </div>
          <span class="jarvis-badge jarvis-st-routed">会前准备</span>
        </div>
      `)
    ].join('') || '<div class="jarvis-sub">暂无活跃定时提醒或近期日历事项，可在下方快速新建定时派活。</div>'

    const assetAndGrantsHtml = [
      ...assetList.slice(0, 5).map(a => {
        const rawDays = a.days_remaining ?? a.days_until_expiry ?? a.remaining_days
        const daysNum = rawDays != null && Number.isFinite(Number(rawDays)) ? Math.ceil(Number(rawDays)) : null
        const warn = daysNum != null && daysNum <= 14
        return `
          <div class="jarvis-butler-row">
            <div>
              <strong>${escapeHtml(a.name || a.title || a.domain || '纳管资产')}</strong>
              <span class="jarvis-sub"> · ${escapeHtml(a.kind || a.category || '资产')}${a.expires_at ? ` · 到期 ${escapeHtml(String(a.expires_at).slice(0, 10))}` : ''}</span>
            </div>
            <span class="jarvis-badge ${warn ? 'jarvis-st-awaiting_confirmation' : 'jarvis-st-completed'}">${daysNum != null ? `剩 ${daysNum} 天` : escapeHtml(a.status || '正常')}</span>
          </div>
        `
      }),
      ...grants.slice(0, 6).map(g => {
        const gid = String(g.grant_id || g.id || '')
        const isTtl = g.grant_mode === 'ttl' || Boolean(g.is_special_high_risk) || Boolean(g.expires_at)
        const label = g.matter_scope_label || g.matter_scope_key || gid
        return `
          <div class="jarvis-butler-row">
            <div>
              <strong>${escapeHtml(label)}</strong>
              <div class="jarvis-sub">${escapeHtml(isTtl ? formatTtlRemainingHuman(g.expires_at || g.expires_at_ms, g.ttl_seconds, g.remaining_seconds) : '此事项长期允许（跨会话免批）')}</div>
            </div>
            <button type="button" class="btn danger sm" data-revoke-grant="${escapeHtml(gid)}">撤销</button>
          </div>
        `
      })
    ].join('') || '<div class="jarvis-sub">当前暂无即将过期资产或常驻事项授权。</div>'

    return `
      <div class="jarvis-quota-hero-card">
        <div class="jarvis-quota-hero-meta">
          <div class="jarvis-quota-hero-title">Jarvis 总管家实时中枢（统一调遣 · 失败自动接力 · 管家主动守护）</div>
          <div class="jarvis-sub">本人只和总管家沟通；下属 Harness 受阻时自动换路接力，进程异常先自动重启自愈，仅在自愈/接力耗尽时上报主人拍板。</div>
        </div>
        <div class="jarvis-actions">
          <span class="jarvis-count-pill tone-iris">第 11 轮合并与积压：<strong>${r11Paused ? '暂停待命' : '运行中'}</strong></span>
          <button type="button" class="btn outline sm" id="jarvis-butler-wd-tick-btn">${pulseIconSvg('activity')}<span>巡检看门狗</span></button>
          <button type="button" class="btn outline sm" id="jarvis-butler-refresh-btn">${pulseIconSvg('refresh')}<span>刷新中枢</span></button>
        </div>
      </div>

      ${pendingDecisionsHtml}

      <div class="jarvis-butler-grid">
        <section class="jarvis-butler-module">
          <div class="jarvis-butler-module-head">
            <span class="jarvis-butler-module-title">${pulseIconSvg('reroute')}<span>下属 Harness 调遣与自动接力</span></span>
            <span class="jarvis-sub">失败自动换路收口</span>
          </div>
          <div class="jarvis-butler-list">${harnessRowsHtml}</div>
        </section>

        <section class="jarvis-butler-module">
          <div class="jarvis-butler-module-head">
            <span class="jarvis-butler-module-title">${pulseIconSvg('activity')}<span>进程看门狗自愈守护</span></span>
            <span class="jarvis-sub">异常自动拉起</span>
          </div>
          <div class="jarvis-butler-list">${wdRowsHtml}</div>
        </section>

        <section class="jarvis-butler-module">
          <div class="jarvis-butler-module-head">
            <span class="jarvis-butler-module-title">${pulseIconSvg('flame')}<span>额度管家与第 11 轮护栏</span></span>
            <span class="jarvis-sub">低水位预警 · R11 不自动恢复</span>
          </div>
          <div class="jarvis-butler-list">${quotaRowsHtml}</div>
        </section>

        <section class="jarvis-butler-module">
          <div class="jarvis-butler-module-head">
            <span class="jarvis-butler-module-title">${pulseIconSvg('clock')}<span>定时任务与日历会前管家</span></span>
            <span class="jarvis-sub">准实时推送提醒</span>
          </div>
          <div class="jarvis-butler-list">${schedRowsHtml}</div>
          <div class="jarvis-mem-add-bar">
            <input type="text" id="jarvis-butler-sched-spec" class="jarvis-gov-input jarvis-sched-spec-input" placeholder="如 09:00 或 30m" />
            <input type="text" id="jarvis-butler-sched-title" class="jarvis-gov-input is-flex" placeholder="新建定时提醒或主动准备任务…" />
            <button type="button" class="btn primary sm" id="jarvis-butler-sched-add-btn">${pulseIconSvg('plus')}<span>添加</span></button>
          </div>
        </section>

        <section class="jarvis-butler-module">
          <div class="jarvis-butler-module-head">
            <span class="jarvis-butler-module-title">${pulseIconSvg('shieldCheck')}<span>资产到期与已生效事项授权</span></span>
            <span class="jarvis-sub">长期 / 高危时效随时撤销</span>
          </div>
          <div class="jarvis-butler-list">${assetAndGrantsHtml}</div>
        </section>
      </div>
    `
  }

  renderMemoryHtml() {
    if (!this.memoryCandidates && !this.memoriesList) {
      return '<div class="jarvis-sub">正在加载候选记忆队列与显式长期记忆库…</div>'
    }
    const candidates = Array.isArray(this.memoryCandidates) ? this.memoryCandidates : []
    const memories = Array.isArray(this.memoriesList) ? this.memoriesList : []

    const candSection = candidates.length > 0
      ? `<div class="jarvis-gov-cards-grid">${candidates.map(c => this.renderMemoryCandidateCardHtml({
          card_type: 'memory_candidate_card',
          candidate_id: c.id,
          title: `候选${MEMORY_KIND_LABELS[c.kind] || '记忆'} · ${c.scope || 'global'}`,
          content: c.content || null,
          kind: c.kind,
          scope: c.scope,
          tags: c.tags || [],
          proposed_by: c.proposed_by || c.source,
          taint_level: c.taint_level || null,
          similarity: c.similarity || null
        })).join('')}</div>`
      : `<div class="jarvis-route-line">✓ 当前候选记忆人工确认队列为空（未确认条目严格 0 召回、0 注入提示词）。</div>`

    const memRows = memories.map(m => {
      const kindLabel = MEMORY_KIND_LABELS[m.kind] || m.kind || '记忆'
      const tags = Array.isArray(m.tags) && m.tags.length > 0 ? m.tags.map(t => `#${escapeHtml(t)}`).join(' ') : ''
      return `
        <tr>
          <td><span class="jarvis-badge jarvis-st-completed">${escapeHtml(kindLabel)}</span><div class="jarvis-sub mono">${escapeHtml(m.scope || 'global')}</div></td>
          <td><div class="jarvis-mem-row-content">${escapeHtml(m.content)}</div>${tags ? `<div class="jarvis-sub">${tags}</div>` : ''}</td>
          <td class="jarvis-sub">${escapeHtml(m.source || 'owner')}<br/>${escapeHtml(String(m.updated_at || m.created_at || '').slice(0, 19).replace('T', ' '))}</td>
          <td><button type="button" class="btn danger sm" data-mem-forget="${escapeHtml(m.id)}">${pulseIconSvg('trash')}<span>物理遗忘</span></button></td>
        </tr>
      `
    }).join('')

    return `
      ${this.renderTelemetrySummaryStripHtml()}
      <div class="jarvis-gov-section-head">
        <div>
          <strong>候选记忆人工确认队列（${candidates.length} 条待审）</strong>
          <div class="jarvis-sub">外部网页污点回合或 AI 提议的记忆均在此隔离待审；家人信息与照片硬锁零落盘。</div>
        </div>
      </div>
      ${candSection}

      <div class="jarvis-gov-section-head">
        <div>
          <strong>已生效显式长期记忆库（${memories.length} 条 · SQLite FTS5）</strong>
          <div class="jarvis-sub">点击「物理遗忘」直接从 SQLite 执行物理 DELETE 并写入无明文防篡改审计表。</div>
        </div>
        <div class="jarvis-mem-toolbar">
          <input type="search" id="jarvis-mem-search-input" class="jarvis-gov-input" placeholder="FTS5 全文检索记忆…" value="${escapeHtml(this.memorySearchQuery)}" />
          <button type="button" class="btn outline sm" id="jarvis-mem-search-btn">检索</button>
        </div>
      </div>

      <div class="jarvis-mem-add-bar">
        <select id="jarvis-mem-add-kind" class="jarvis-composer-select" aria-label="记忆类型">
          <option value="preference">偏好</option>
          <option value="constraint">红线约束</option>
          <option value="project">项目</option>
          <option value="workflow">工作流</option>
          <option value="fact">事实</option>
          <option value="note">备忘</option>
        </select>
        <input type="text" id="jarvis-mem-add-content" class="jarvis-gov-input is-flex" placeholder="新增一条显式长期记忆（如：默认电影下载到 ~/Movies 并保留 >=15 GiB 余量）…" />
        <button type="button" class="btn primary sm" id="jarvis-mem-add-btn">${pulseIconSvg('plus')}<span>写入记忆</span></button>
      </div>

      <div class="jarvis-table-wrap">
        <table class="jarvis-diff-table jarvis-memories-table">
          <thead><tr><th>类型 / 域</th><th>记忆内容</th><th>来源 / 更新时间</th><th>操作</th></tr></thead>
          <tbody>${memRows || '<tr><td colspan="4" class="jarvis-sub">暂无匹配的长期记忆记录。</td></tr>'}</tbody>
        </table>
      </div>
    `
  }

  renderDecisionInboxHtml() {
    const inbox = this.decisionInbox
    if (!inbox) return '<div class="jarvis-sub">正在加载只读决策收件箱…</div>'
    const counts = inbox.counts || {}
    const byCat = counts.by_category || {}
    const items = Array.isArray(inbox.items) ? inbox.items : []

    const urgencyBadge = u => {
      if (u === 'critical') return '<span class="jarvis-badge jarvis-st-failed">紧急</span>'
      if (u === 'high') return '<span class="jarvis-badge jarvis-st-awaiting_confirmation">高优</span>'
      if (u === 'medium') return '<span class="jarvis-badge jarvis-st-routed">常规</span>'
      return '<span class="jarvis-badge jarvis-st-created">低优</span>'
    }

    const itemsHtml = items.map(item => {
      const catLabel = item.category_label || (
        item.category === 'memory_candidate' ? '候选记忆待确认'
          : (item.category === 'pending_review_task' ? '待验收任务' : '活跃异常摘要')
      )
      const supersededPill = item.superseded
        ? `<span class="jarvis-ws-meta-pill is-iris">已被后续线性提交取代</span>`
        : ''
      const actions = Array.isArray(item.minimal_actions) ? item.minimal_actions : []
      const actionBtns = actions.map(act => {
        if (item.category === 'memory_candidate' && item.details?.candidate_id) {
          if (act.action_id === 'confirm_candidate' || String(act.endpoint || '').endsWith('/confirm')) {
            return `<button type="button" class="btn tinted-ok sm" data-mem-cand-confirm="${escapeHtml(item.details.candidate_id)}">${pulseIconSvg('check')}<span>${escapeHtml(act.label || '确认入库')}</span></button>`
          }
          if (act.action_id === 'reject_candidate' || String(act.endpoint || '').endsWith('/reject')) {
            return `<button type="button" class="btn danger sm" data-mem-cand-reject="${escapeHtml(item.details.candidate_id)}">${pulseIconSvg('close')}<span>${escapeHtml(act.label || '拒绝')}</span></button>`
          }
        }
        if (act.method === 'POST' && act.endpoint) {
          const payloadJson = act.payload_hint ? JSON.stringify(act.payload_hint) : '{}'
          return `<button type="button" class="btn outline sm" data-inbox-http-endpoint="${escapeHtml(act.endpoint)}" data-inbox-http-method="POST" data-inbox-http-payload="${escapeHtml(payloadJson)}">${escapeHtml(act.label)}</button>`
        }
        return ''
      }).filter(Boolean).join('')

      const itemTaskId = item.task_id || item.details?.task_id || ''
      const itemTaskIdHtml = itemTaskId
        ? ` · <button type="button" class="jarvis-task-id-chip mono" data-copy-task-id="${escapeHtml(itemTaskId)}" title="点击复制任务 ID：${escapeHtml(itemTaskId)}">${escapeHtml(itemTaskId)}</button>`
        : ''

      return `
        <article class="jarvis-sc-card jarvis-inbox-item ${item.superseded ? 'is-superseded' : ''}">
          <header class="jarvis-sc-head">
            <div class="jarvis-sc-title-wrap">
              <span class="jarvis-sc-icon tone-accent" aria-hidden="true">${pulseIconSvg('inbox')}</span>
              <div>
                <div class="jarvis-sc-title">${escapeHtml(item.title)}</div>
                <div class="jarvis-sub">${escapeHtml(catLabel)}${item.waiting_human ? ` · 已等待 ${escapeHtml(item.waiting_human)}` : ''}${itemTaskIdHtml}</div>
              </div>
            </div>
            <div class="jarvis-sc-badges">
              ${supersededPill}
              ${urgencyBadge(item.urgency)}
            </div>
          </header>
          ${item.summary ? `<div class="jarvis-sub">${escapeHtml(item.summary)}</div>` : ''}
          ${actionBtns ? `<div class="jarvis-actions">${actionBtns}</div>` : ''}
        </article>
      `
    }).join('')

    return `
      ${this.renderTelemetrySummaryStripHtml()}
      <div class="jarvis-quota-hero-card">
        <div class="jarvis-quota-hero-meta">
          <div class="jarvis-quota-hero-title">统一只读决策收件箱（0 自动越权执行 · Git 线性祖先链去重）</div>
          <div class="jarvis-sub">${escapeHtml(typeof inbox.summary === 'string' ? inbox.summary : (inbox.summary?.headline || '一页聚合待确认候选记忆、待验收研发单与活跃异常摘要'))}</div>
        </div>
        <div class="jarvis-ws-counts">
          <span class="jarvis-count-pill tone-iris">候选记忆 <strong>${Number(byCat.memory_candidate || 0)}</strong></span>
          <span class="jarvis-count-pill tone-cyan">有效待验收 <strong>${Number(counts.pending_review_effective ?? byCat.pending_review_task ?? 0)}</strong></span>
          <span class="jarvis-count-pill tone-muted">已取代旧单 <strong>${Number(counts.superseded_total || 0)}</strong></span>
          <span class="jarvis-count-pill ${Number(byCat.anomaly_digest || 0) > 0 ? 'tone-err' : 'tone-ok'}">活跃异常 <strong>${Number(byCat.anomaly_digest || 0)}</strong></span>
        </div>
      </div>
      <div class="jarvis-gov-cards-grid">
        ${itemsHtml || '<div class="jarvis-route-line">✓ 当前决策收件箱全部清空，无待办审批或活跃异常。</div>'}
      </div>
    `
  }

  renderAssetsHtml() {
    const h = this.assetsHealth
    if (!h) return '<div class="jarvis-sub">正在加载设备与能力状态…</div>'
    const rows = (h.assets || []).map(a => `
      <tr>
        <td><strong>${escapeHtml(a.executor_id)}</strong><div class="jarvis-sub">${escapeHtml(a.display_name)}</div></td>
        <td>${escapeHtml(a.asset_category)}</td>
        <td>${escapeHtml(a.onboarding_wave)}</td>
        <td><span class="jarvis-badge ${a.status === 'online' ? 'jarvis-st-completed' : 'jarvis-st-routed'}">${escapeHtml(a.status)}</span></td>
        <td>白名单 ${Number(a.capability_count || 0)} 项 · 裸Shell=${String(a.allow_raw_shell)}</td>
        <td>排队 ${Number(a.offline_queue_depth || 0)} / 已补发 ${Number(a.offline_delivered_count || 0)}
          ${Number(a.offline_queue_depth || 0) > 0 ? `<button type="button" class="btn outline sm" data-flush-device="${escapeHtml(a.node_id)}">补发队列</button>` : ''}
        </td>
      </tr>
    `).join('')
    const sunsetNote = this.extensionSunset?.sunset_note
      ? `<div class="jarvis-route-line"><strong>浏览器插件收敛状态：</strong>${escapeHtml(this.extensionSunset.sunset_note)}</div>`
      : ''
    return `
      <div class="jarvis-sub">已纳入资产大类：<strong>${Number(h.total_asset_categories || 0)} / 8</strong> · 中继配置：${h.relay_url_configured ? '已配置 HTTPS/WSS 443' : '局域网直连'} · GPU 在途作业：${(h.gpu_active_jobs || []).length} 个</div>
      ${sunsetNote}
      <div class="jarvis-table-wrap">
        <table class="jarvis-diff-table jarvis-assets-table">
          <thead><tr><th>执行器</th><th>资产大类</th><th>波次</th><th>状态</th><th>安全边界</th><th>离线队列</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `
  }

  renderAuditHtml() {
    if (!this.auditEvents) return '<div class="jarvis-sub">正在加载操作审计日志…</div>'
    const rows = this.auditEvents.slice(0, 60).map(e => `
      <tr>
        <td>${escapeHtml(e.timestamp)}</td>
        <td>${e.task_id ? `<button type="button" class="jarvis-task-id-chip mono" data-copy-task-id="${escapeHtml(e.task_id)}" title="点击复制完整任务 ID：${escapeHtml(e.task_id)}">${escapeHtml(e.task_id)}</button>` : '<span class="jarvis-sub">—</span>'}</td>
        <td><span class="jarvis-badge ${e.risk_level === 'L3' ? 'jarvis-st-failed' : 'jarvis-st-routed'}">${escapeHtml(e.risk_level)}</span></td>
        <td>${escapeHtml(e.initiator?.surface)} / ${escapeHtml(e.routed_to?.executor_id)}</td>
        <td>${escapeHtml(e.action_scope?.summary || '')}</td>
        <td>${escapeHtml(e.confirmation?.decision || '')}${e.confirmation?.confirmed_by ? ` (${escapeHtml(e.confirmation.confirmed_by)})` : ''}</td>
        <td>${escapeHtml(e.outcome?.status || '')}</td>
      </tr>
    `).join('')
    return `
      <div class="jarvis-actions">
        ${['', 'L0', 'L1', 'L2', 'L3'].map(lv => `<button type="button" class="jarvis-pill ${this.auditRiskFilter === lv ? 'active' : ''}" data-audit-risk="${lv}">${lv || '全部风险级'}</button>`).join('')}
        <button type="button" class="btn outline sm" id="jarvis-export-json">${pulseIconSvg('download')}<span>导出脱敏 JSON</span></button>
        <button type="button" class="btn outline sm" id="jarvis-export-csv">${pulseIconSvg('download')}<span>导出脱敏 CSV</span></button>
      </div>
      <div class="jarvis-table-wrap">
        <table class="jarvis-diff-table jarvis-audit-table">
          <thead><tr><th>时间</th><th>任务 ID</th><th>风险级</th><th>入口 / 执行器</th><th>脱敏动作摘要</th><th>审批结论</th><th>结果</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="7" class="jarvis-sub">暂无审计记录。</td></tr>'}</tbody>
        </table>
      </div>
    `
  }

  renderQuotasHtml() {
    const q = this.quotaLeaderboard
    if (!q) return '<div class="jarvis-sub">正在加载额度消耗概览…</div>'
    const tightestRaw = this.quotasSummary?.tightest_remaining_pct
    const pct = tightestRaw != null && Number.isFinite(Number(tightestRaw))
      ? Math.max(0, Math.min(100, Math.round(Number(tightestRaw))))
      : 100
    const toneCls = pct >= 50 ? 'tone-ok' : (pct >= 20 ? 'tone-warn' : 'tone-err')
    const heroCard = `
      <div class="jarvis-quota-hero-card">
        <div class="jarvis-quota-hero-meta">
          <div class="jarvis-quota-hero-title">全通道剩余额度水位（Pulse Bayer 标尺）</div>
          <div class="jarvis-sub">${tightestRaw != null ? `当前最紧通道剩余 ${pct}% · 实时动态防过载` : '当前各模型通道水位充裕，无短窗告警'}</div>
        </div>
        <div class="jarvis-quota-hero-bar-wrap">
          ${renderPulseDitherBarSvg(pct, {width: 224, height: 16, cols: 28, rows: 4})}
          <span class="jarvis-quota-pct ${toneCls}">${pct}%</span>
        </div>
      </div>
    `
    const anomalies = (q.anomalies || []).map(a => `
      <div class="jarvis-egress-banner"><strong>[${escapeHtml(a.code)}]</strong> ${escapeHtml(a.message)}</div>
    `).join('') || '<div class="jarvis-route-line">当前无额度突增或短窗熔断异常告警。</div>'
    const mkRows = list => (list || []).map(r => `
      <tr>
        <td><strong>${escapeHtml(r.executor_id)}</strong></td>
        <td>${Number(r.task_count || 0)}</td>
        <td>${Number(r.total_tokens || 0)}</td>
        <td>$${Number(r.estimated_cost_usd || 0).toFixed(4)}</td>
        <td>${Number(r.failed_count || 0)}</td>
      </tr>
    `).join('') || '<tr><td colspan="5" class="jarvis-sub">暂无统计数据。</td></tr>'
    return `
      ${this.renderTelemetrySummaryStripHtml()}
      ${heroCard}
      ${this.renderQuotaAlertSwitchesHtml()}
      ${anomalies}
      <div class="jarvis-sub">近 24 小时执行器消耗排行</div>
      <div class="jarvis-table-wrap">
        <table class="jarvis-diff-table jarvis-quotas-table">
          <thead><tr><th>执行器</th><th>任务数</th><th>Tokens</th><th>估算费用</th><th>失败数</th></tr></thead>
          <tbody>${mkRows(q.daily_leaderboard)}</tbody>
        </table>
      </div>
      <div class="jarvis-sub">近 7 天执行器消耗排行</div>
      <div class="jarvis-table-wrap">
        <table class="jarvis-diff-table jarvis-quotas-table">
          <thead><tr><th>执行器</th><th>任务数</th><th>Tokens</th><th>估算费用</th><th>失败数</th></tr></thead>
          <tbody>${mkRows(q.weekly_leaderboard)}</tbody>
        </table>
      </div>
    `
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 7. One-Time Persistent Shell Event Binding + Delegation (Zero Rebind!)
  // ─────────────────────────────────────────────────────────────────────────

  autoGrowTextarea(el) {
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(140, Math.max(36, el.scrollHeight))}px`
  }

  flashCopiedFeedback(btn, restoreHtml) {
    if (!btn) return
    const original = restoreHtml ?? btn.innerHTML
    btn.classList.add('copied')
    btn.innerHTML = `${pulseIconSvg('check')}<span>已复制</span>`
    clearTimeout(btn._copyTimer)
    btn._copyTimer = setTimeout(() => {
      btn.classList.remove('copied')
      btn.innerHTML = original
    }, 1300)
  }

  bindShellEvents(stage) {
    const getDetail = () => document.getElementById('task-detail')

    // Global delegated copy Task ID & quota alert line switches inside stage
    stage.addEventListener('click', async ev => {
      const copyIdBtn = ev.target?.closest?.('[data-copy-task-id]')
      if (!copyIdBtn) return
      ev.stopPropagation()
      const tid = copyIdBtn.dataset.copyTaskId
      if (!tid) return
      try {
        await navigator.clipboard.writeText(tid)
        const prevText = copyIdBtn.textContent
        copyIdBtn.classList.add('copied')
        copyIdBtn.textContent = '已复制'
        clearTimeout(copyIdBtn._copyTimer)
        copyIdBtn._copyTimer = setTimeout(() => {
          copyIdBtn.classList.remove('copied')
          copyIdBtn.textContent = prevText
        }, 1200)
      } catch {}
    })

    stage.addEventListener('change', async ev => {
      const cb = ev.target?.closest?.('[data-quota-alert-line]')
      if (!cb) return
      const key = cb.dataset.quotaAlertLine
      if (!key) return
      cb.disabled = true
      await this.toggleQuotaAlertLine(key, cb.checked)
    })

    // Header quota pill -> jump to Quotas subview
    stage.querySelector('#jarvis-header-quota')?.addEventListener('click', () => {
      if (this.activeSubView !== 'quotas') {
        this.activeSubView = 'quotas'
        this.mountInlineStageIntoDetail({forceRebuild: false})
        void this.loadSubViewData('quotas')
      }
    })

    // Sub-view segmented switches
    for (const btn of stage.querySelectorAll('[data-subview]')) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.subview
        if (!next || next === this.activeSubView) return
        this.activeSubView = next
        this.mountInlineStageIntoDetail({forceRebuild: false})
        if (next !== 'chat') void this.loadSubViewData(next)
      })
    }

    stage.querySelector('#jarvis-stage-new-conv')?.addEventListener('click', () => {
      this.activeConversationId = `conv-web-${Date.now()}`
      this.isDraftNewConversation = true
      this.activeSubView = 'chat'
      this.canvasOpen = false
      this.activeArtifactKey = null
      this.lastErrorMessage = null
      this.mountInlineStageIntoDetail({forceRebuild: false})
      stage.querySelector('#jarvis-stage-prompt')?.focus()
    })

    stage.querySelector('#jarvis-stage-refresh')?.addEventListener('click', () => {
      if (this.activeSubView === 'chat') {
        void this.fetchConversations({refreshActiveTurns: true})
      } else {
        void this.loadSubViewData(this.activeSubView)
      }
    })

    stage.querySelector('#jarvis-toggle-canvas')?.addEventListener('click', () => {
      this.canvasOpen = !this.canvasOpen
      this.mountInlineStageIntoDetail({forceRebuild: false})
    })

    // Active Alice Permission Grants Popover & Voice Auto-Report Toggle
    stage.querySelector('#jarvis-grants-pill')?.addEventListener('click', ev => {
      ev.stopPropagation()
      if (this.grantsPopoverOpen) {
        this.closeGrantsPopover()
      } else {
        this.openGrantsPopover(getDetail())
      }
    })
    stage.querySelector('#jarvis-grants-refresh-btn')?.addEventListener('click', () => {
      void this.fetchPermissionGrants()
    })
    stage.querySelector('#jarvis-grants-close-btn')?.addEventListener('click', () => {
      this.closeGrantsPopover()
    })
    stage.querySelector('#jarvis-grants-popover')?.addEventListener('click', ev => {
      const revBtn = ev.target?.closest?.('[data-revoke-grant]')
      if (revBtn?.dataset?.revokeGrant) {
        void this.revokePermissionGrant(revBtn.dataset.revokeGrant)
      }
    })
    stage.querySelector('#jarvis-voice-auto-btn')?.addEventListener('click', () => {
      this.toggleAutoVoiceReport(getDetail())
    })

    // Chief Butler Live Strip & WS Alert Banner delegation
    const openButlerView = () => {
      if (this.activeSubView !== 'butler') {
        this.activeSubView = 'butler'
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
      void this.loadSubViewData('butler')
    }
    stage.querySelector('#jarvis-butler-strip')?.addEventListener('click', ev => {
      if (ev.target?.closest?.('[data-open-butler]')) {
        openButlerView()
      }
    })
    stage.querySelector('#jarvis-butler-alerts')?.addEventListener('click', ev => {
      const target = ev.target
      if (!target?.closest) return
      const toggleBtn = target.closest('[data-toggle-butler-alerts]')
      if (toggleBtn) {
        this.butlerAlertsExpanded = toggleBtn.dataset.toggleButlerAlerts === 'expand'
        this.syncButlerAlertsDom(stage)
        return
      }
      const dismissBtn = target.closest('[data-dismiss-butler-alert]')
      if (dismissBtn) {
        const dismissId = dismissBtn.dataset.dismissButlerAlert
        if (dismissId === '__all_passive__') {
          const isUrgent = a => Boolean(a.requiresDecision || ['critical', 'error', 'danger'].includes(a.severity))
          for (const a of this.butlerAlerts) {
            if (!isUrgent(a)) this.dismissedButlerAlertIds.add(a.id)
          }
          this.butlerAlerts = this.butlerAlerts.filter(isUrgent)
          this.butlerAlertsExpanded = false
          this.syncButlerAlertsDom(stage)
        } else {
          this.dismissButlerAlert(dismissId)
        }
        return
      }
      const bossBtn = target.closest('[data-boss-decision-act]')
      if (bossBtn) {
        void this.handleBossDecision(bossBtn, stage)
        return
      }
      if (target.closest('[data-open-butler]')) {
        openButlerView()
      }
    })

    // Persistent Composer textarea with strict Chinese IME guard, detach-safe focus & ⌘V image paste
    const ta = stage.querySelector('#jarvis-stage-prompt')
    const acEl = stage.querySelector('#jarvis-stage-autocomplete')
    if (ta) {
      const syncCaret = () => {
        try {
          this._composerSelStart = ta.selectionStart
          this._composerSelEnd = ta.selectionEnd
        } catch {}
      }
      ta.addEventListener('focus', () => {
        this._composerWasFocused = true
        syncCaret()
      })
      ta.addEventListener('blur', () => {
        // Ignore synthetic blur caused by host #task-detail replaceChildren() detaching persistentStageEl
        // or programmatic stage remount / archive queue auto-switch!
        if (!ta.isConnected || this._isMountingInlineStage) return
        if (Date.now() - this._lastAutoArchiveSwitchAt < 450) return
        this._composerWasFocused = false
        setTimeout(() => { if (acEl) acEl.hidden = true }, 150)
      })
      ta.addEventListener('keyup', syncCaret)
      ta.addEventListener('mouseup', syncCaret)
      ta.addEventListener('select', syncCaret)
      ta.addEventListener('compositionstart', () => {
        this.isComposingIme = true
        if (acEl) acEl.hidden = true
      })
      ta.addEventListener('compositionend', () => {
        this.isComposingIme = false
        this.updateAutocomplete(ta, acEl)
      })
      ta.addEventListener('input', () => {
        this.draftPromptText = ta.value
        syncCaret()
        this.autoGrowTextarea(ta)
        this.syncComposerSendStop(getDetail())
        if (!this.isComposingIme) this.updateAutocomplete(ta, acEl)
      })
      ta.addEventListener('keydown', ev => {
        if (ev.isComposing || this.isComposingIme || ev.keyCode === 229) return
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.altKey) {
          ev.preventDefault()
          void this.submitPrompt(getDetail())
        }
      })
      ta.addEventListener('paste', ev => {
        const items = Array.from(ev.clipboardData?.items || [])
        const imgItem = items.find(it => it.type && it.type.startsWith('image/'))
        if (!imgItem) return
        const file = imgItem.getAsFile()
        if (!file) return
        ev.preventDefault()
        void this.addPendingFiles([file], getDetail())
      })
    }

    // Semantic @ directive pills (preserve textarea focus on mousedown)
    for (const btn of stage.querySelectorAll('[data-insert-directive]')) {
      btn.addEventListener('mousedown', ev => ev.preventDefault())
      btn.addEventListener('click', () => {
        const prefix = btn.dataset.insertDirective || ''
        if (!ta) return
        ta.value = ta.value.startsWith(prefix) ? ta.value : `${prefix}${ta.value}`
        this.draftPromptText = ta.value
        this.autoGrowTextarea(ta)
        this.syncComposerSendStop(getDetail())
        this._composerWasFocused = true
        ta.focus({preventScroll: true})
      })
    }

    // 2-Level Searchable Magpie Model Picker & Executor selector
    const modelPickerBtn = stage.querySelector('#jarvis-model-picker-btn')
    const modelPopover = stage.querySelector('#jarvis-model-popover')
    const modelSearchIn = stage.querySelector('#jarvis-model-search-input')
    const modelClearBtn = stage.querySelector('#jarvis-model-search-clear')
    const modelToggleAllBtn = stage.querySelector('#jarvis-model-toggle-all')
    const modelRefreshBtn = stage.querySelector('#jarvis-model-refresh-btn')

    modelPickerBtn?.addEventListener('click', ev => {
      ev.stopPropagation()
      if (this.modelPopoverOpen) {
        this.closeModelPopover({focusComposer: true})
      } else {
        this.openModelPopover(getDetail())
      }
    })

    if (modelSearchIn) {
      modelSearchIn.addEventListener('compositionstart', () => {
        this.isComposingModelSearch = true
      })
      modelSearchIn.addEventListener('compositionend', () => {
        this.isComposingModelSearch = false
        this.modelSearchQuery = modelSearchIn.value
        this.renderModelPopoverList(getDetail())
      })
      modelSearchIn.addEventListener('input', () => {
        this.modelSearchQuery = modelSearchIn.value
        if (!this.isComposingModelSearch) {
          this.renderModelPopoverList(getDetail())
        }
      })
      modelSearchIn.addEventListener('keydown', ev => {
        if (ev.isComposing || this.isComposingModelSearch || ev.keyCode === 229) return
        if (ev.key === 'Escape') {
          ev.preventDefault()
          ev.stopPropagation()
          if (this.modelSearchQuery) {
            this.modelSearchQuery = ''
            modelSearchIn.value = ''
            this.renderModelPopoverList(getDetail())
          } else {
            this.closeModelPopover({focusComposer: true})
          }
          return
        }
        if (ev.key === 'Enter') {
          ev.preventDefault()
          const firstOption = modelPopover?.querySelector('[data-mp-model]')
          if (firstOption?.dataset?.mpModel) {
            this.persistModelPreference(firstOption.dataset.mpModel)
            this.closeModelPopover({focusComposer: true})
          }
        }
      })
    }

    modelClearBtn?.addEventListener('click', () => {
      this.modelSearchQuery = ''
      if (modelSearchIn) {
        modelSearchIn.value = ''
        modelSearchIn.focus({preventScroll: true})
      }
      this.renderModelPopoverList(getDetail())
    })

    modelToggleAllBtn?.addEventListener('click', () => {
      const allGroups = this.magpieModelGroups.length > 0 ? this.magpieModelGroups : DEFAULT_MAGPIE_GROUPS
      if (this.modelSearchQuery.trim()) {
        this.modelSearchQuery = ''
        if (modelSearchIn) modelSearchIn.value = ''
        this.expandedModelGroups = new Set(['smart'])
      } else {
        const allExpanded = allGroups.every(g => this.expandedModelGroups.has(g.id))
        if (allExpanded) {
          this.expandedModelGroups.clear()
        } else {
          for (const g of allGroups) this.expandedModelGroups.add(g.id)
        }
      }
      this.renderModelPopoverList(getDetail())
      modelSearchIn?.focus({preventScroll: true})
    })

    modelRefreshBtn?.addEventListener('click', () => {
      void this.fetchMagpieModels({force: true})
    })

    modelPopover?.addEventListener('click', ev => {
      const target = ev.target
      if (!target?.closest) return

      if (target.closest('[data-mp-clear-query]')) {
        this.modelSearchQuery = ''
        if (modelSearchIn) {
          modelSearchIn.value = ''
          modelSearchIn.focus({preventScroll: true})
        }
        this.renderModelPopoverList(getDetail())
        return
      }

      const grpBtn = target.closest('[data-mp-group]')
      if (grpBtn) {
        const gid = grpBtn.dataset.mpGroup
        if (!gid) return
        if (this.modelSearchQuery.trim()) {
          // Clicking group header during search toggles its wrapper directly
          const wrapEl = grpBtn.closest('[data-mp-group-wrap]')
          const itemsEl = wrapEl?.querySelector('.jarvis-mp-group-items')
          if (itemsEl) {
            const nextOpen = itemsEl.hidden
            itemsEl.hidden = !nextOpen
            grpBtn.setAttribute('aria-expanded', String(nextOpen))
            wrapEl.classList.toggle('is-expanded', nextOpen)
          }
          return
        }
        if (this.expandedModelGroups.has(gid)) {
          this.expandedModelGroups.delete(gid)
        } else {
          this.expandedModelGroups.add(gid)
        }
        this.renderModelPopoverList(getDetail())
        return
      }

      const modelBtn = target.closest('[data-mp-model]')
      if (modelBtn && modelBtn.dataset.mpModel) {
        this.persistModelPreference(modelBtn.dataset.mpModel)
        this.closeModelPopover({focusComposer: true})
      }
    })

    const execSel = stage.querySelector('#jarvis-stage-executor')
    execSel?.addEventListener('change', () => {
      this.selectedExecutor = execSel.value || ''
    })

    // Attachments upload, drop, remove & Voice Entry (语音派活) delegation
    const voiceMicBtn = stage.querySelector('#jarvis-voice-mic-btn')
    voiceMicBtn?.addEventListener('mousedown', ev => ev.preventDefault())
    voiceMicBtn?.addEventListener('click', () => {
      this.toggleVoiceDictation(getDetail())
    })
    stage.querySelector('#jarvis-voice-listening-strip')?.addEventListener('click', ev => {
      const target = ev.target
      if (!target?.closest) return
      if (target.closest('[data-voice-send-now]')) {
        this.stopVoiceDictation(getDetail())
        void this.submitPrompt(getDetail())
        return
      }
      if (target.closest('[data-voice-stop-now]')) {
        this.stopVoiceDictation(getDetail())
        if (ta && ta.isConnected) {
          this._composerWasFocused = true
          ta.focus({preventScroll: true})
        }
      }
    })

    const fileInput = stage.querySelector('#jarvis-stage-file-input')
    stage.querySelector('#jarvis-stage-attach-btn')?.addEventListener('click', () => fileInput?.click())
    fileInput?.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void this.addPendingFiles(Array.from(fileInput.files), getDetail())
        fileInput.value = ''
      }
    })
    const dropzone = stage.querySelector('#jarvis-composer-dropzone')
    dropzone?.addEventListener('dragover', ev => {
      ev.preventDefault()
      dropzone.classList.add('is-dragover')
    })
    dropzone?.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover')
    })
    dropzone?.addEventListener('drop', ev => {
      dropzone.classList.remove('is-dragover')
      const files = Array.from(ev.dataTransfer?.files || [])
      if (files.length === 0) return
      ev.preventDefault()
      void this.addPendingFiles(files, getDetail())
    })
    stage.querySelector('#jarvis-attach-chips')?.addEventListener('click', ev => {
      const btn = ev.target?.closest?.('[data-remove-attach]')
      if (!btn) return
      const idx = Number(btn.dataset.removeAttach)
      if (idx >= 0 && idx < this.pendingAttachments.length) {
        this.pendingAttachments.splice(idx, 1)
        const curDetail = getDetail()
        this.syncAttachChips(curDetail)
        this.syncComposerSendStop(curDetail)
      }
    })

    // Persistent Send & Stop buttons (never recreated; mousedown preserves composer focus!)
    const sendBtnEl = stage.querySelector('#jarvis-stage-send-btn')
    sendBtnEl?.addEventListener('mousedown', ev => ev.preventDefault())
    sendBtnEl?.addEventListener('click', () => {
      void this.submitPrompt(getDetail())
    })
    stage.querySelector('#jarvis-stage-stop-btn')?.addEventListener('click', async ev => {
      const tid = ev.currentTarget.dataset.stopTask
      if (!tid) return
      try {
        this.terminalTaskIds.add(tid)
        this.streamingReplies.delete(tid)
        this.pendingStreamTaskIds.delete(tid)
        this.syncComposerSendStop(getDetail(), null)
        const res = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(tid)}/cancel`, {
          method: 'POST',
          body: JSON.stringify({reason: '用户在网页端停止了回答'})
        })
        if (res?.task) this.upsertTaskInState(res.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      } catch (err) {
        this.lastErrorMessage = err.message
        this.syncErrorBanner(getDetail())
      }
      if (ta && ta.isConnected) {
        this._composerWasFocused = true
        ta.focus({preventScroll: true})
      }
    })

    // In-stage Photo Lightbox close handlers
    stage.querySelector('#jarvis-lb-close')?.addEventListener('click', () => this.closePhotoLightbox())
    stage.querySelector('#jarvis-lb-stage')?.addEventListener('click', ev => {
      if (ev.target?.id === 'jarvis-lb-stage') this.closePhotoLightbox()
    })

    // Delegated click & image-error handlers on #jarvis-thread-stream (0 inline onerror -> 0 CSP violations!)
    const streamEl = stage.querySelector('#jarvis-thread-stream')
    streamEl?.addEventListener('error', ev => {
      const img = ev.target
      if (img?.tagName === 'IMG' && img.classList?.contains('jarvis-md-img')) {
        img.closest('.jarvis-photo-card')?.classList.add('is-load-error')
      }
    }, true)

    streamEl?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return

      const zoomBtn = target.closest('[data-zoom-image]')
      if (zoomBtn) {
        this.openPhotoLightbox({
          displaySrc: zoomBtn.dataset.zoomImage || '',
          rawUrl: zoomBtn.dataset.zoomRaw || '',
          caption: zoomBtn.dataset.zoomCaption || ''
        })
        return
      }

      const quickBtn = target.closest('[data-quick-start]')
      if (quickBtn) {
        const item = QUICK_START_PROMPTS[Number(quickBtn.dataset.quickStart)]
        if (item && ta) {
          ta.value = item.text
          this.draftPromptText = item.text
          this.autoGrowTextarea(ta)
          ta.focus()
        }
        return
      }

      const copyCodeBtn = target.closest('[data-copy-code]')
      if (copyCodeBtn) {
        const code = this.codeStore.get(copyCodeBtn.dataset.copyCode)
        if (code == null) return
        try {
          await navigator.clipboard.writeText(code)
          this.flashCopiedFeedback(copyCodeBtn, `${pulseIconSvg('copy')}<span>复制代码</span>`)
        } catch {}
        return
      }

      const openArtEl = target.closest('[data-open-artifact]')
      if (openArtEl) {
        const key = openArtEl.dataset.openArtifact
        if (!key || !this.artifactStore.has(key)) return
        this.activeArtifactKey = key
        this.canvasOpen = true
        this.canvasShowSource = false
        const detail = getDetail()
        this.updateCanvasPaneInPlace(detail)
        this.syncHeaderCanvasButton(detail)
        return
      }

      const copyArtBtn = target.closest('[data-copy-artifact]')
      if (copyArtBtn) {
        const art = this.artifactStore.get(copyArtBtn.dataset.copyArtifact)
        if (!art) return
        try {
          await navigator.clipboard.writeText(art.source)
          this.flashCopiedFeedback(copyArtBtn, `${pulseIconSvg('copy')}<span>复制</span>`)
        } catch {}
        return
      }

      const dlArtBtn = target.closest('[data-download-artifact]')
      if (dlArtBtn) {
        const art = this.artifactStore.get(dlArtBtn.dataset.downloadArtifact)
        if (art) this.downloadArtifact(art)
        return
      }

      const speakReplyBtn = target.closest('[data-speak-reply]')
      if (speakReplyBtn) {
        const tid = speakReplyBtn.dataset.speakReply
        const task = this.findCachedTaskById(tid)
        const md = task?.final_result?.summary_markdown
        if (md) this.speakText(md, {taskId: tid})
        return
      }

      const copyReplyBtn = target.closest('[data-copy-reply]')
      if (copyReplyBtn) {
        const task = this.findCachedTaskById(copyReplyBtn.dataset.copyReply)
        const md = task?.final_result?.summary_markdown
        if (!md) return
        try {
          await navigator.clipboard.writeText(md)
          this.flashCopiedFeedback(copyReplyBtn, `${pulseIconSvg('copy')}<span>复制回复</span>`)
        } catch {}
        return
      }

      const aliceApproveBtn = target.closest('[data-alice-approve-task]')
      if (aliceApproveBtn) {
        void this.handleAliceApprovalDecision(aliceApproveBtn, stage)
        return
      }

      const bossDecisionBtn = target.closest('[data-boss-decision-act]')
      if (bossDecisionBtn) {
        void this.handleBossDecision(bossDecisionBtn, stage)
        return
      }

      const approveBtn = target.closest('[data-confirm-approve]')
      if (approveBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(approveBtn.dataset.confirmApprove)}/confirm`, {
          decision: 'approve',
          confirmed_by: 'owner',
          confirmation_device: 'web-dashboard'
        })
        return
      }

      const rejectBtn = target.closest('[data-confirm-reject]')
      if (rejectBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(rejectBtn.dataset.confirmReject)}/confirm`, {
          decision: 'reject',
          confirmed_by: 'owner',
          confirmation_device: 'web-dashboard'
        })
        return
      }

      const retryBtn = target.closest('[data-retry-task]')
      if (retryBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(retryBtn.dataset.retryTask)}/retry`, {
          action_id: retryBtn.dataset.retryAction,
          target_executor: retryBtn.dataset.retryTarget || null,
          async_execution: true
        })
        return
      }

      const rollbackBtn = target.closest('[data-rollback]')
      if (rollbackBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(rollbackBtn.dataset.rollback)}/rollback`, {})
        return
      }

      const rerouteBtn = target.closest('[data-reroute-task]')
      if (rerouteBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(rerouteBtn.dataset.rerouteTask)}/reroute`, {
          target_executor: rerouteBtn.dataset.rerouteTarget,
          async_execution: true
        })
        return
      }

      const orchBtn = target.closest('[data-orch-action]')
      if (orchBtn) {
        void this.runTaskAction(`/jarvis/v1/tasks/${encodeURIComponent(orchBtn.dataset.orchAction)}/orchestration-action`, {
          action: orchBtn.dataset.orchAct
        })
        return
      }

      const followBtn = target.closest('[data-card-followup]')
      if (followBtn && ta) {
        const nextPrompt = String(followBtn.dataset.cardFollowup || '').trim()
        if (!nextPrompt) return
        ta.value = nextPrompt
        this.draftPromptText = nextPrompt
        this.autoGrowTextarea(ta)
        const stopBtn = stage.querySelector('#jarvis-stage-stop-btn')
        if (stopBtn && !stopBtn.hidden) {
          ta.focus()
        } else {
          void this.submitPrompt(getDetail())
        }
        return
      }

      const cardHttpBtn = target.closest('[data-card-http-endpoint]')
      if (cardHttpBtn) {
        const endpoint = cardHttpBtn.dataset.cardHttpEndpoint
        const method = cardHttpBtn.dataset.cardHttpMethod || 'POST'
        let payload = {}
        try { payload = JSON.parse(cardHttpBtn.dataset.cardHttpPayload || '{}') } catch {}
        if (endpoint) {
          void this.runTaskAction(endpoint, payload, method)
        }
        return
      }

      const candConfirmBtn = target.closest('[data-mem-cand-confirm]')
      if (candConfirmBtn) {
        void this.handleCandidateDecision(candConfirmBtn.dataset.memCandConfirm, 'confirm')
        return
      }

      const candRejectBtn = target.closest('[data-mem-cand-reject]')
      if (candRejectBtn) {
        void this.handleCandidateDecision(candRejectBtn.dataset.memCandReject, 'reject')
      }
    })

    // Delegated toggle for raw orchestration outputs (toggle does not bubble -> capture phase!)
    streamEl?.addEventListener('toggle', async ev => {
      const det = ev.target
      if (!det?.matches?.('details[data-load-outputs]') || !det.open || det.dataset.loaded === '1') return
      det.dataset.loaded = '1'
      const bodyEl = det.querySelector('.jarvis-raw-body')
      try {
        const data = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(det.dataset.loadOutputs)}/outputs`)
        const items = Array.isArray(data.outputs) ? data.outputs : []
        bodyEl.innerHTML = items.map(item => `
          <div class="jarvis-raw-item">
            <strong>${escapeHtml(item.role)} (${escapeHtml(friendlyExecutor(item.executor_id))} · ${escapeHtml(item.status)})</strong>
            <pre>${escapeHtml(item.content || '无输出')}</pre>
          </div>
        `).join('') || '<div class="jarvis-sub">暂无原文产出。</div>'
      } catch (err) {
        bodyEl.textContent = `加载原文失败：${err.message}`
      }
    }, true)

    // Delegated Canvas controls (Pulse Segmented Controls + Copy/Download/Close)
    const canvasPane = stage.querySelector('#jarvis-canvas-pane')
    canvasPane?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return

      const viewBtn = target.closest('[data-canvas-view]')
      if (viewBtn) {
        const nextShowSource = viewBtn.dataset.canvasView === 'source'
        if (nextShowSource !== this.canvasShowSource) {
          this.canvasShowSource = nextShowSource
          delete canvasPane.dataset.renderedArtKey
          this.updateCanvasPaneInPlace(getDetail())
        }
        return
      }

      const themeBtn = target.closest('[data-canvas-theme]')
      if (themeBtn) {
        const nextTheme = themeBtn.dataset.canvasTheme
        if (nextTheme && (nextTheme !== this.canvasStageTheme || this.canvasShowSource)) {
          this.canvasStageTheme = nextTheme
          this.canvasShowSource = false
          delete canvasPane.dataset.renderedArtKey
          this.updateCanvasPaneInPlace(getDetail())
        }
        return
      }

      const copyBtn = target.closest('#jarvis-canvas-copy')
      if (copyBtn) {
        const art = this.activeArtifactKey ? this.artifactStore.get(this.activeArtifactKey) : null
        if (!art) return
        try {
          await navigator.clipboard.writeText(art.source)
          this.flashCopiedFeedback(copyBtn, `${pulseIconSvg('copy')}<span>复制</span>`)
        } catch {}
        return
      }

      if (target.closest('#jarvis-canvas-download')) {
        const art = this.activeArtifactKey ? this.artifactStore.get(this.activeArtifactKey) : null
        if (art) this.downloadArtifact(art)
        return
      }

      if (target.closest('#jarvis-canvas-close')) {
        this.canvasOpen = false
        const detail = getDetail()
        this.updateCanvasPaneInPlace(detail)
        this.syncHeaderCanvasButton(detail)
      }
    })

    // Delegated Governance Subview Controls
    stage.querySelector('#jarvis-subview-butler')?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return
      if (target.closest('#jarvis-butler-refresh-btn')) {
        await this.loadSubViewData('butler')
        return
      }
      if (target.closest('#jarvis-butler-wd-tick-btn')) {
        try {
          await this.api('/jarvis/v1/butler/watchdog/tick', {method: 'POST', body: '{}'})
          await this.loadSubViewData('butler')
        } catch (err) {
          this.lastErrorMessage = `看门狗巡检触发失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
        return
      }
      const dispatchBtn = target.closest('[data-butler-dispatch-harness]')
      if (dispatchBtn) {
        const prefix = dispatchBtn.dataset.butlerDispatchHarness || ''
        this.activeSubView = 'chat'
        this.mountInlineStageIntoDetail({forceRebuild: false})
        if (ta) {
          ta.value = ta.value.startsWith(prefix) ? ta.value : `${prefix}${ta.value}`
          this.draftPromptText = ta.value
          this.autoGrowTextarea(ta)
          this.syncComposerSendStop(getDetail())
          this._composerWasFocused = true
          ta.focus({preventScroll: true})
        }
        return
      }
      const bossBtn = target.closest('[data-boss-decision-act]')
      if (bossBtn) {
        await this.handleBossDecision(bossBtn, stage)
        return
      }
      const revBtn = target.closest('[data-revoke-grant]')
      if (revBtn?.dataset?.revokeGrant) {
        await this.revokePermissionGrant(revBtn.dataset.revokeGrant)
        return
      }
      const delSchedBtn = target.closest('[data-delete-butler-sched]')
      if (delSchedBtn?.dataset?.deleteButlerSched) {
        try {
          await this.api(`/jarvis/v1/butler/schedules/${encodeURIComponent(delSchedBtn.dataset.deleteButlerSched)}`, {method: 'DELETE'})
          await this.loadSubViewData('butler')
        } catch (err) {
          this.lastErrorMessage = `删除定时任务失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
        return
      }
      if (target.closest('#jarvis-butler-sched-add-btn')) {
        const specIn = stage.querySelector('#jarvis-butler-sched-spec')
        const titleIn = stage.querySelector('#jarvis-butler-sched-title')
        const title = String(titleIn?.value || '').trim()
        const spec = String(specIn?.value || '').trim() || '09:00'
        if (!title) return
        try {
          const schedBody = {title, prep_prompt: title}
          const hhmm = spec.match(/^(\d{1,2}):(\d{2})$/)
          const intervalMatch = spec.match(/^(\d+)\s*(s|m|h|d)$/i)
          if (hhmm) {
            const hh = Math.min(23, Math.max(0, Number(hhmm[1])))
            const mm = Math.min(59, Math.max(0, Number(hhmm[2])))
            schedBody.schedule_type = 'cron'
            schedBody.cron_expr = `${mm} ${hh} * * *`
          } else if (intervalMatch) {
            const mult = {s: 1, m: 60, h: 3600, d: 86400}[intervalMatch[2].toLowerCase()] || 60
            schedBody.schedule_type = 'interval'
            schedBody.interval_seconds = Math.max(10, Number(intervalMatch[1]) * mult)
          } else if (spec.split(/\s+/).length === 5) {
            schedBody.schedule_type = 'cron'
            schedBody.cron_expr = spec
          } else {
            schedBody.schedule_type = 'once'
            schedBody.run_at = spec
          }
          await this.api('/jarvis/v1/butler/schedules', {
            method: 'POST',
            body: JSON.stringify(schedBody)
          })
          if (titleIn) titleIn.value = ''
          if (specIn) specIn.value = ''
          await this.loadSubViewData('butler')
        } catch (err) {
          this.lastErrorMessage = `新建定时任务失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
      }
    })

    stage.querySelector('#jarvis-subview-memory')?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return
      const candConfirm = target.closest('[data-mem-cand-confirm]')
      if (candConfirm) {
        await this.handleCandidateDecision(candConfirm.dataset.memCandConfirm, 'confirm')
        return
      }
      const candReject = target.closest('[data-mem-cand-reject]')
      if (candReject) {
        await this.handleCandidateDecision(candReject.dataset.memCandReject, 'reject')
        return
      }
      const forgetBtn = target.closest('[data-mem-forget]')
      if (forgetBtn) {
        const memId = forgetBtn.dataset.memForget
        if (!memId) return
        try {
          await this.api('/jarvis/v1/memories/forget', {
            method: 'POST',
            body: JSON.stringify({id: memId, reason: 'web_explicit_forget'})
          })
          await this.loadSubViewData('memory')
        } catch (err) {
          this.lastErrorMessage = `物理遗忘失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
        return
      }
      if (target.closest('#jarvis-mem-search-btn')) {
        const qInput = stage.querySelector('#jarvis-mem-search-input')
        this.memorySearchQuery = String(qInput?.value || '').trim()
        await this.loadSubViewData('memory')
        return
      }
      if (target.closest('#jarvis-mem-add-btn')) {
        const kindEl = stage.querySelector('#jarvis-mem-add-kind')
        const contentEl = stage.querySelector('#jarvis-mem-add-content')
        const content = String(contentEl?.value || '').trim()
        if (!content) return
        try {
          await this.api('/jarvis/v1/memories', {
            method: 'POST',
            body: JSON.stringify({
              content,
              kind: kindEl?.value || 'preference',
              scope: 'global',
              source: 'web_explicit'
            })
          })
          if (contentEl) contentEl.value = ''
          await this.loadSubViewData('memory')
        } catch (err) {
          this.lastErrorMessage = `写入记忆失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
      }
    })
    stage.querySelector('#jarvis-subview-memory')?.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && ev.target?.id === 'jarvis-mem-search-input') {
        ev.preventDefault()
        this.memorySearchQuery = String(ev.target.value || '').trim()
        void this.loadSubViewData('memory')
      }
    })

    stage.querySelector('#jarvis-subview-inbox')?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return
      const candConfirm = target.closest('[data-mem-cand-confirm]')
      if (candConfirm) {
        await this.handleCandidateDecision(candConfirm.dataset.memCandConfirm, 'confirm')
        return
      }
      const candReject = target.closest('[data-mem-cand-reject]')
      if (candReject) {
        await this.handleCandidateDecision(candReject.dataset.memCandReject, 'reject')
        return
      }
      const aliceBtn = target.closest('[data-alice-approve-task]')
      if (aliceBtn) {
        await this.handleAliceApprovalDecision(aliceBtn, stage)
        return
      }
      const bossBtn = target.closest('[data-boss-decision-act]')
      if (bossBtn) {
        await this.handleBossDecision(bossBtn, stage)
        return
      }
      const httpBtn = target.closest('[data-inbox-http-endpoint]')
      if (httpBtn) {
        const endpoint = httpBtn.dataset.inboxHttpEndpoint
        let payload = {}
        try { payload = JSON.parse(httpBtn.dataset.inboxHttpPayload || '{}') } catch {}
        if (!endpoint) return
        try {
          await this.api(endpoint, {
            method: httpBtn.dataset.inboxHttpMethod || 'POST',
            body: JSON.stringify(payload)
          })
          await this.loadSubViewData('inbox')
        } catch (err) {
          this.lastErrorMessage = `执行收件箱动作失败：${err.message}`
          this.syncErrorBanner(getDetail())
        }
      }
    })

    stage.querySelector('#jarvis-subview-assets')?.addEventListener('click', async ev => {
      const btn = ev.target?.closest?.('[data-flush-device]')
      if (!btn) return
      try {
        await this.api('/jarvis/v1/relay/flush', {method: 'POST', body: JSON.stringify({target_device: btn.dataset.flushDevice})})
        await this.loadSubViewData('assets')
      } catch (err) {
        this.lastErrorMessage = err.message
        this.syncErrorBanner(getDetail())
      }
    })
    stage.querySelector('#jarvis-subview-audit')?.addEventListener('click', ev => {
      const riskBtn = ev.target?.closest?.('[data-audit-risk]')
      if (riskBtn) {
        this.auditRiskFilter = riskBtn.dataset.auditRisk || ''
        void this.loadSubViewData('audit')
        return
      }
      if (ev.target?.closest?.('#jarvis-export-json')) {
        void this.triggerAuditDownload('json')
        return
      }
      if (ev.target?.closest?.('#jarvis-export-csv')) {
        void this.triggerAuditDownload('csv')
      }
    })
  }

  updateAutocomplete(ta, acEl) {
    if (!ta || !acEl || this.isComposingIme) {
      if (acEl) acEl.hidden = true
      return
    }
    const val = ta.value
    if (!val || (!val.startsWith('@') && !val.startsWith('/')) || val.includes(' ') || val.includes('\n')) {
      acEl.hidden = true
      return
    }
    const q = val.toLowerCase()
    const matches = DIRECTIVES_CATALOG.filter(d =>
      d.trigger.toLowerCase().startsWith(q)
      || (d.aliases || []).some(a => a.toLowerCase().startsWith(q))
    )
    if (matches.length === 0) {
      acEl.hidden = true
      return
    }
    if (this.modelPopoverOpen) {
      this.closeModelPopover({focusComposer: false})
    }
    acEl.hidden = false
    acEl.innerHTML = matches.map(d => `
      <button type="button" class="jarvis-ac-item" data-ac-trigger="${escapeHtml(d.trigger)}">
        <strong>${escapeHtml(d.trigger)}</strong>
        <span class="jarvis-sub">${escapeHtml(d.title)} · ${escapeHtml(d.description)}</span>
      </button>
    `).join('')
    for (const item of acEl.querySelectorAll('[data-ac-trigger]')) {
      item.addEventListener('mousedown', ev => {
        ev.preventDefault()
        ta.value = `${item.dataset.acTrigger} `
        this.draftPromptText = ta.value
        acEl.hidden = true
        this.autoGrowTextarea(ta)
        ta.focus()
      })
    }
  }

  async addPendingFiles(files, detail) {
    const maxBytes = 25 * 1024 * 1024
    for (const file of files.slice(0, 6)) {
      if (file.size > maxBytes) {
        this.lastErrorMessage = `文件 ${file.name} 超过 25 MB 限制`
        continue
      }
      const b64 = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const raw = String(reader.result || '')
          resolve(raw.includes(',') ? raw.split(',')[1] : raw)
        }
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
      const isImg = (file.type || '').startsWith('image/')
      this.pendingAttachments.push({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        filename: file.name || `clipboard-${Date.now()}.png`,
        kind: isImg ? 'image' : 'file',
        mimeType: file.type || (isImg ? 'image/png' : 'application/octet-stream'),
        contentBase64: b64,
        sizeBytes: file.size
      })
    }
    this.syncErrorBanner(detail)
    this.syncAttachChips(detail)
    this.syncComposerSendStop(detail)
    detail?.querySelector('#jarvis-stage-prompt')?.focus()
  }

  async submitPrompt(detail) {
    if (this._isSubmittingPrompt) return
    const root = detail || this.persistentStageEl || document.getElementById('task-detail')
    const ta = root?.querySelector('#jarvis-stage-prompt')
    const prompt = String(ta?.value || '').trim()
    if (!prompt && this.pendingAttachments.length === 0) return
    let finalPrompt = prompt || '请分析我附带的图片/文件并给出关键结论。'

    if (!this.activeConversationId) {
      this.activeConversationId = `conv-web-${Date.now()}`
    }
    if (this.modelPopoverOpen) {
      this.closeModelPopover({focusComposer: false})
    }

    const chosenModel = String(this.selectedModel || 'auto').trim() || 'auto'
    const isLocalModelSelected = chosenModel === 'local'
    const isAutoModelSelected = chosenModel === 'auto'
    if (isLocalModelSelected && !finalPrompt.startsWith('@本地') && !finalPrompt.startsWith('/local')) {
      finalPrompt = `@本地 ${finalPrompt}`
    }
    const explicitPreferredModel = (!isLocalModelSelected && !isAutoModelSelected) ? chosenModel : null
    const manualExecutor = this.selectedExecutor || null
    const attachments = [...this.pendingAttachments]
    const prevDraft = ta?.value || ''

    this._isSubmittingPrompt = true

    // Clear composer optimistically without EVER setting disabled/readOnly or losing focus!
    if (ta) {
      ta.disabled = false
      ta.readOnly = false
      ta.value = ''
      this.draftPromptText = ''
      this._composerSelStart = 0
      this._composerSelEnd = 0
      this._composerWasFocused = true
      this.autoGrowTextarea(ta)
      ta.focus({preventScroll: true})
    }
    this.clearHostDetailFreeze(root)
    this.syncComposerSendStop(root)
    this.lastJarvisSubmitAt = Date.now()

    try {
      this.lastErrorMessage = null
      this.syncErrorBanner(root)
      const modelFields = isLocalModelSelected
        ? {model: 'local'}
        : (isAutoModelSelected
          ? {model: 'auto'}
          : {
              model: explicitPreferredModel,
              preferred_model: explicitPreferredModel,
              model_id: explicitPreferredModel,
              action_params: {
                model: explicitPreferredModel,
                model_id: explicitPreferredModel,
                preferred_model: explicitPreferredModel
              }
            })

      if (attachments.length === 0) {
        const created = await this.api('/jarvis/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({
            prompt: finalPrompt,
            source_surface: 'web',
            manual_executor: manualExecutor,
            ...modelFields,
            conversation_id: this.activeConversationId,
            execute_immediately: true,
            async_execution: true
          })
        })
        // Preserve any new draft text the user already typed while POST was in flight!
        this.draftPromptText = ta ? ta.value : ''
        this.isDraftNewConversation = false
        this._isSubmittingPrompt = false
        if (created?.task) this.upsertTaskInState(created.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      } else {
        this.pendingAttachments = []
        this.syncAttachChips(root)
        const created = await this.api('/jarvis/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({
            prompt: finalPrompt,
            source_surface: 'web',
            manual_executor: manualExecutor,
            ...modelFields,
            conversation_id: this.activeConversationId,
            execute_immediately: false,
            async_execution: false
          })
        })
        let latest = created?.task
        if (latest) this.upsertTaskInState(latest)
        for (const att of attachments) {
          const up = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(latest.task_id)}/attachments`, {
            method: 'POST',
            body: JSON.stringify({
              filename: att.filename,
              kind: att.kind,
              mime_type: att.mimeType,
              content_base64: att.contentBase64,
              sensitivity: 'sensitive',
              exif_stripped: false
            })
          })
          if (up?.task) latest = up.task
        }
        const executed = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(latest.task_id)}/reroute`, {
          method: 'POST',
          body: JSON.stringify({
            target_executor: manualExecutor,
            ...modelFields,
            async_execution: true
          })
        })
        this.draftPromptText = ta ? ta.value : ''
        this.isDraftNewConversation = false
        this._isSubmittingPrompt = false
        if (executed?.task) this.upsertTaskInState(executed.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      }
      this.connectWs()
    } catch (err) {
      this._isSubmittingPrompt = false
      if (attachments.length > 0 && this.pendingAttachments.length === 0) {
        this.pendingAttachments = attachments
        this.syncAttachChips(root)
      }
      if (ta && !ta.value && prevDraft) {
        ta.value = prevDraft
        this.draftPromptText = prevDraft
        this.autoGrowTextarea(ta)
      }
      this.lastErrorMessage = `提交失败：${err.message}`
      this.syncErrorBanner(root)
    } finally {
      this._isSubmittingPrompt = false
      this.clearHostDetailFreeze(root)
      this.syncComposerSendStop(root)
      if (ta && ta.isConnected && !this.modelPopoverOpen && this.activeSubView === 'chat') {
        ta.focus({preventScroll: true})
      }
    }
  }

  async handleCandidateDecision(candidateId, action) {
    const cid = String(candidateId || '').trim()
    if (!cid) return
    const detail = document.getElementById('task-detail')
    try {
      this.lastErrorMessage = null
      const body = action === 'confirm' ? {} : {reason_code: 'explicit_reject'}
      await this.api(`/jarvis/v1/memories/candidates/${encodeURIComponent(cid)}/${action}`, {
        method: 'POST',
        body: JSON.stringify(body)
      })
      this.candidateActionStates.set(cid, action === 'confirm' ? 'confirmed' : 'rejected')
      if (this.activeSubView === 'memory' || this.activeSubView === 'inbox') {
        await this.loadSubViewData(this.activeSubView)
      } else if (this.inlineStageActive) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    } catch (err) {
      this.lastErrorMessage = `处理候选记忆失败：${err.message}`
      this.syncErrorBanner(detail)
    }
  }

  async handleAliceApprovalDecision(btn, rootEl) {
    const taskId = String(btn?.dataset?.aliceApproveTask || '').trim()
    const decision = String(btn?.dataset?.aliceDecision || 'allow_once').trim()
    const approvalKey = String(btn?.dataset?.aliceKey || taskId).trim()
    const confirmId = String(btn?.dataset?.aliceConfirmId || '').trim()
    if (!taskId) return

    const detail = document.getElementById('task-detail')
    const cardScope = btn.closest?.('.jarvis-sc-card') || rootEl || detail
    let ttlSeconds = 3600
    if (decision === 'allow_ttl' && approvalKey && cardScope) {
      const sel = cardScope.querySelector(`[data-alice-ttl-for="${CSS.escape(approvalKey)}"]`)
      const parsed = Number(sel?.value)
      if (Number.isFinite(parsed) && parsed > 0) ttlSeconds = parsed
    }

    try {
      this.lastErrorMessage = null
      this.syncErrorBanner(detail)
      let res = null
      try {
        res = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(taskId)}/approve`, {
          method: 'POST',
          body: JSON.stringify({
            decision,
            ...(decision === 'allow_ttl' ? {ttl_seconds: ttlSeconds} : {}),
            ...(confirmId ? {confirmation_id: confirmId} : {}),
            confirmed_by: 'owner',
            confirmation_device: 'web-dashboard'
          })
        })
      } catch (err) {
        if (err?.status === 404) {
          const fallbackPath = decision === 'deny'
            ? `/jarvis/v1/tasks/${encodeURIComponent(taskId)}/deny`
            : `/jarvis/v1/tasks/${encodeURIComponent(taskId)}/confirm`
          const fallbackBody = decision === 'deny'
            ? {reason: 'web_owner_deny'}
            : {decision: 'approve', confirmed_by: 'owner', confirmation_device: 'web-dashboard'}
          res = await this.api(fallbackPath, {
            method: 'POST',
            body: JSON.stringify(fallbackBody)
          })
        } else {
          throw err
        }
      }

      const appliedDecision = res?.decision_applied || decision
      this.approvalActionStates.set(approvalKey, {
        decision: appliedDecision,
        ttlSeconds: res?.grant?.ttl_seconds || (appliedDecision === 'allow_ttl' ? ttlSeconds : null),
        expiresAt: res?.grant?.expires_at || null
      })

      if (res?.grant && typeof res.grant === 'object') {
        const gid = String(res.grant.grant_id || res.grant.id || '')
        const rest = this.permissionGrants.filter(g => String(g.grant_id || g.id) !== gid)
        this.permissionGrants = [res.grant, ...rest]
        this.syncGrantsUi(detail)
      }
      if (appliedDecision === 'allow_standing' || appliedDecision === 'allow_ttl') {
        void this.fetchPermissionGrants()
      }

      if (res?.task) {
        this.upsertTaskInState(res.task)
      } else if (this.activeConversationId) {
        await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      }
      if (this.activeSubView === 'inbox' || this.activeSubView === 'butler') {
        await this.loadSubViewData(this.activeSubView)
      } else if (this.inlineStageActive) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
      const ta = this.persistentStageEl?.querySelector('#jarvis-stage-prompt')
      if (ta && ta.isConnected && this.activeSubView === 'chat' && !this.modelPopoverOpen && !this.grantsPopoverOpen) {
        ta.focus({preventScroll: true})
      }
    } catch (err) {
      this.lastErrorMessage = `处理事项审批失败：${err.message}`
      this.syncErrorBanner(detail)
    }
  }

  async handleBossDecision(btn, rootEl) {
    const choice = String(btn?.dataset?.bossDecisionAct || 'continue').trim()
    const decisionId = String(btn?.dataset?.bossDecisionId || '').trim()
    const taskId = String(btn?.dataset?.bossTaskId || '').trim()
    const decisionKey = String(btn?.dataset?.bossKey || decisionId || taskId).trim()
    const detail = document.getElementById('task-detail')
    const cardScope = btn.closest?.('.jarvis-sc-card') || rootEl || detail

    let targetRoute = String(btn?.dataset?.bossTargetRoute || '').trim()
    if (choice === 'switch_route' && !targetRoute && decisionKey && cardScope) {
      const sel = cardScope.querySelector(`[data-boss-route-for="${CSS.escape(decisionKey)}"]`)
      targetRoute = String(sel?.value || '').trim()
    }
    if (choice === 'switch_route' && !targetRoute) targetRoute = 'claude'

    try {
      this.lastErrorMessage = null
      this.syncErrorBanner(detail)
      let res = null
      if (decisionId) {
        res = await this.api(`/jarvis/v1/butler/decisions/${encodeURIComponent(decisionId)}/resolve`, {
          method: 'POST',
          body: JSON.stringify({
            choice,
            ...(choice === 'switch_route' ? {target_route: targetRoute} : {}),
            ...(taskId ? {task_id: taskId} : {})
          })
        })
      }

      if (res?.task) {
        this.upsertTaskInState(res.task)
      } else if (taskId) {
        if (!decisionId) {
          if (choice === 'pause') {
            const cancelled = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
              method: 'POST',
              body: JSON.stringify({reason: '主人拍板终止任务'})
            }).catch(() => null)
            if (cancelled?.task) this.upsertTaskInState(cancelled.task)
          } else {
            const retried = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(taskId)}/retry`, {
              method: 'POST',
              body: JSON.stringify({
                action_id: choice === 'switch_route' ? 'switch_executor' : 'retry_same',
                target_executor: choice === 'switch_route' ? targetRoute : null,
                async_execution: true
              })
            }).catch(() => null)
            if (retried?.task) this.upsertTaskInState(retried.task)
          }
        } else {
          const snap = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(taskId)}`).catch(() => null)
          if (snap?.task) {
            if (snap.task.status === 'failed' && choice !== 'pause') {
              const retried = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(taskId)}/retry`, {
                method: 'POST',
                body: JSON.stringify({
                  action_id: choice === 'switch_route' ? 'switch_executor' : 'retry_same',
                  target_executor: choice === 'switch_route' ? targetRoute : null,
                  async_execution: true
                })
              }).catch(() => null)
              this.upsertTaskInState(retried?.task || snap.task)
            } else {
              this.upsertTaskInState(snap.task)
            }
          }
        }
      }

      const resolvedLabel = choice === 'switch_route'
        ? `已按主人拍板换路至 ${friendlyExecutor(targetRoute)}`
        : (choice === 'pause' ? '已按主人指令暂停/终止' : '已按主人拍板继续重试')
      if (decisionKey) {
        this.bossDecisionStates.set(decisionKey, {choice, label: resolvedLabel})
      }
      if (decisionId) {
        this.butlerAlerts = this.butlerAlerts.filter(a => a.decisionId !== decisionId)
      }
      this.syncButlerAlertsDom(detail)
      void this.fetchButlerLiveStatus()
      if (this.activeSubView === 'butler' || this.activeSubView === 'inbox') {
        await this.loadSubViewData(this.activeSubView)
      } else if (this.inlineStageActive) {
        this.mountInlineStageIntoDetail({forceRebuild: false})
      }
    } catch (err) {
      this.lastErrorMessage = `执行拍板动作失败：${err.message}`
      this.syncErrorBanner(detail)
    }
  }

  async runTaskAction(path, body, method = 'POST') {
    try {
      this.lastErrorMessage = null
      const res = await this.api(path, {
        method,
        ...(method === 'GET' ? {} : {body: JSON.stringify(body || {})})
      })
      if (res?.task) this.upsertTaskInState(res.task)
      else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
    } catch (err) {
      this.lastErrorMessage = err.message
      this.syncErrorBanner(document.getElementById('task-detail'))
    }
  }

  downloadArtifact(art) {
    const ext = art.kind === 'svg' ? 'svg' : (art.kind === 'html' ? 'html' : 'mmd')
    const mime = art.kind === 'svg'
      ? 'image/svg+xml;charset=utf-8'
      : (art.kind === 'html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8')
    const safeSource = art.kind === 'svg' ? sanitizeSvgMarkup(art.source) : art.source
    const blob = new Blob([safeSource], {type: mime})
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `jarvis-${art.key}.${ext}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  resetForLogout() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      try { this.ws.close() } catch {}
      this.ws = null
    }
    this.conversations = []
    this.conversationTurnsCache.clear()
    this._inflightConvFetches.clear()
    this.hubTaskIdToConvId.clear()
    this.candidateActionStates.clear()
    this.sandboxPreviewUrlCache.clear()
    this._inflightSandboxPreviews.clear()
    this.streamingReplies.clear()
    this.pendingStreamTaskIds.clear()
    this.artifactStore.clear()
    this.codeStore.clear()
    this.taskArtifactKeys.clear()
    this.taskCodeKeys.clear()
    this.pendingAttachments = []
    try { this.stopVoiceDictation?.() } catch {}
    try { this.stopSpeaking?.() } catch {}
    this.butlerStatus = null
    this.butlerAlerts = []
    this.butlerSchedules = null
    this.butlerCalendar = null
    this.butlerAssets = null
    this.permissionGrants = []
    this.approvalActionStates?.clear?.()
    this.bossDecisionStates?.clear?.()
    this.dismissedButlerAlertIds?.clear?.()
    this.taskRelayMeta?.clear?.()
    this.memoriesList = null
    this.memoryCandidates = null
    this.auditEvents = null
    this.telemetrySummary = null
    this.decisionInbox = null
    this.state = null
  }

  async triggerAuditDownload(format) {
    const q = this.auditRiskFilter ? `&risk_level=${encodeURIComponent(this.auditRiskFilter)}` : ''
    const data = await this.api(`/jarvis/v1/audit/export?format=${encodeURIComponent(format)}${q}`)
    const content = format === 'csv' ? `\uFEFF${String(data.csv || '')}` : JSON.stringify(data.events || [], null, 2)
    const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8'
    const blob = new Blob([content], {type: mime})
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = data.filename || `jarvis-audit.${format}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    window.__jarvisController = new JarvisSingleStageController()
  })
} else {
  window.__jarvisController = new JarvisSingleStageController()
}
