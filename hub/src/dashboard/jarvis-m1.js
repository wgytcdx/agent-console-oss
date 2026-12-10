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

const DIRECTIVES_CATALOG = [
  {trigger: '@双盲', aliases: ['/blind'], title: '双盲对比', description: '双模型独立盲答 + 匿名提炼共识与分歧'},
  {trigger: '@评审', aliases: ['/review'], title: '起草+评审', description: '主作者起草、独立评审官审查，支持打回修订'},
  {trigger: '@并行', aliases: ['/parallel'], title: '并行拆单', description: '拆单并发执行（最多 4 路），单路失败可局部重试'},
  {trigger: '@深度', aliases: ['/deep', '@agent'], title: '深度 Agent', description: '强制切入持久代码 Agent 通道执行仓库级分析'},
  {trigger: '@本地', aliases: ['/local'], title: '本地隐私', description: '严格 0 字节外发云端，仅使用本机通道'},
  {trigger: '@codex', aliases: ['/agent codex'], title: '指定 Codex', description: '强制直派 Codex'},
  {trigger: '@gemini', aliases: ['/agent gemini'], title: '指定 Gemini', description: '强制直派 Gemini'},
  {trigger: '@dsh', aliases: ['/agent dsh'], title: '指定 DSH', description: '强制直派本地 DSH'},
  {trigger: '@claude', aliases: ['/agent claude'], title: '指定 Claude', description: '强制直派 Claude'},
  {trigger: '@mac', aliases: ['/agent mac'], title: '本机文件助手', description: '白名单受控操作本机文件'}
]

const QUICK_START_PROMPTS = [
  {
    label: '矢量架构图',
    desc: '实时绘制可缩放 SVG 画布',
    accentKey: 'accent',
    icon: 'canvas',
    text: '请用纯 SVG 画一张简洁现代的系统架构图：'
  },
  {
    label: '提炼要点',
    desc: '快速压缩长文本核心结论',
    accentKey: 'ok',
    icon: 'summary',
    text: '请帮我提炼以下内容的核心要点：\n'
  },
  {
    label: '翻译润色',
    desc: '自然流畅的中英文润色',
    accentKey: 'cyan',
    icon: 'translate',
    text: '请把下面这段内容翻译并润色为自然流畅的简体中文：\n'
  },
  {
    label: '@双盲 方案对比',
    desc: '双模型匿名盲答与分歧矩阵',
    accentKey: 'orchid',
    icon: 'blind',
    text: '@双盲 '
  },
  {
    label: '@深度 代码排障',
    desc: '切入持久 Agent 仓库级诊断',
    accentKey: 'iris',
    icon: 'deep',
    text: '@深度 '
  },
  {
    label: '@本地 隐私模式',
    desc: '零字节外发云端的本机通道',
    accentKey: 'warn',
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
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>'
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

function normalizeSvgForPreview(rawSvg) {
  let svg = String(rawSvg || '').trim()
  if (!svg) return ''
  svg = svg.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  svg = svg.replace(/<svg\b([^>]*)>/i, (match, attrs) => {
    if (/\bxmlns\s*=/i.test(attrs)) return match
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`
  })
  return svg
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
    codex: 'Codex',
    'codex-readonly': 'Codex',
    gemini: 'Gemini',
    dsh: 'DSH',
    claude: 'Claude',
    image: '生图助手',
    'mac-local-executor': '本机文件助手',
    'magpie-quota-executor': '额度助手',
    'knowledge-index-executor': '知识检索',
    'win-worker-executor': 'Windows 节点',
    'cloud-server-executor': '云服务器',
    'gpu-job-executor': 'GPU 算力',
    'android-device-executor': '手机端'
  }
  return map[executorId] || String(executorId || 'Jarvis')
}

function friendlyAssistantLabel(task) {
  const mode = task?.routing_decision?.orchestration_mode
  if (mode === 'blind') return 'Jarvis · 双盲对比'
  if (mode === 'review') return 'Jarvis · 起草与评审'
  if (mode === 'parallel') return 'Jarvis · 并行处理'
  if (mode === 'local') return 'Jarvis · 本地隐私模式'
  const exec = task?.routing_decision?.target_executor
  return exec ? `Jarvis · ${friendlyExecutor(exec)}` : 'Jarvis'
}

function formatInlineMarkdown(raw) {
  let s = escapeHtml(raw)
  s = s.replace(/`([^`\n]+)`/g, '<code class="jarvis-md-inline-code">$1</code>')
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a class="jarvis-md-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  return s
}

function buildSandboxedHtmlDoc(source, stageTheme) {
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">`
  const raw = String(source || '')
  if (/<head\b/i.test(raw)) {
    return raw.replace(/<head\b[^>]*>/i, m => `${m}${csp}`)
  }
  const bg = stageTheme === 'dark' ? '#141413' : '#FAF9F7'
  const fg = stageTheme === 'dark' ? '#EBEBEB' : '#1C1C1B'
  return `<!doctype html><html><head><meta charset="utf-8">${csp}<style>body{margin:12px;background:${bg};color:${fg};font-family:-apple-system,BlinkMacSystemFont,sans-serif}</style></head><body>${raw}</body></html>`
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
    this.extensionSunset = null
    this.auditRiskFilter = ''

    this.ws = null
    this.reconnectTimer = null
    this.lastSeq = 0
    this.epoch = ''
    this.hasFetchedState = false
    this.isFetchingState = false

    // Persistent stage shell & single-stage UI state
    this.persistentStageEl = null
    this._composerWasFocused = false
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
    this.selectedExecutor = ''
    this.draftPromptText = ''
    this.isComposingIme = false

    window.__jarvisBoard = this
    this.upgradeHeaderTrigger()
    this.mountWorkbenchIntegration()
    this.handleDeepLinkOnLoad()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 1. Header Trigger & Hub Workbench Non-Invasive Integration
  // ─────────────────────────────────────────────────────────────────────────

  upgradeHeaderTrigger() {
    const btn = document.getElementById('open-jarvis-btn')
    if (!btn) return
    btn.innerHTML = `${renderPulseEmblemSvg(15, 'topbtn', 'jarvis-btn-emblem')}<span>Jarvis</span>`
    btn.title = '切换到 Jarvis 单舞台对话与实时画布'
    btn.addEventListener('click', () => {
      this.activateJarvisWorkbenchView({preferExisting: true})
    })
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

    // Clear auto-archive pin on any real user navigation so Clean Yielding is instantaneous
    document.addEventListener('keydown', ev => {
      if (ev.isTrusted) {
        this._suppressAutoSwitchUntil = 0
        this._pinnedConvIdDuringAutoSwitch = null
      }
    }, true)

    // Clean Yielding across ALL themes (v1/v2/v4 #task-tree .task-node + v3 .v3-table .v3-row)
    document.addEventListener('click', ev => {
      if (ev.isTrusted) {
        this._suppressAutoSwitchUntil = 0
        this._pinnedConvIdDuringAutoSwitch = null
      }
      const target = ev.target
      if (!target?.closest) return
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
        const onlyHidden = mutations.every(m => m.type === 'attributes' && m.attributeName === 'hidden')
        if (!onlyHidden) {
          this.enhanceTaskDetailDom()
        }
      })
      detailObserver.observe(detail, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ['data-task-id', 'hidden']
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

  yieldToHostTaskDetail(detail = document.getElementById('task-detail')) {
    this.isDraftNewConversation = false
    this.inlineStageActive = false
    this.activeSubView = 'chat'
    this.canvasOpen = false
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
    if (!this.inlineStageActive || this._guardingVisibility) return
    const detail = document.getElementById('task-detail')
    const emptyBanner = document.getElementById('task-filter-empty')
    if (!detail) return

    const wasHidden = detail.hidden || Boolean(emptyBanner && !emptyBanner.hidden)
    this._guardingVisibility = true
    try {
      if (emptyBanner && !emptyBanner.hidden) emptyBanner.hidden = true
      if (detail.hidden) detail.hidden = false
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
    }
  }

  handleDeepLinkOnLoad() {
    const params = new URLSearchParams(window.location.search)
    const viewParam = params.get('view')
    const wantJarvis = viewParam === 'jarvis'
      || window.location.hash === '#jarvis'
      || params.get('jarvis_drawer') === '1'
      || window.location.hash === '#jarvis-drawer'

    if (wantJarvis) {
      const targetHubTaskId = params.get('hub_task') || null
      let tries = 0
      const waitForDashboard = () => {
        const dash = document.getElementById('dashboard')
        const tree = document.getElementById('task-tree')
        const ready = dash && !dash.hidden && tree && tree.children.length > 0
        if (ready || tries >= 22) {
          this.installWorkbenchJarvisFilterButton()
          this.activateJarvisWorkbenchView({targetHubTaskId, preferExisting: true})
          return
        }
        tries += 1
        setTimeout(waitForDashboard, 220)
      }
      setTimeout(waitForDashboard, 160)
    } else {
      // Quietly warm compact conversations list (~2.6 KB gzip) once dashboard is unlocked
      setTimeout(() => {
        const dash = document.getElementById('dashboard')
        if (dash && !dash.hidden) {
          void this.ensureLoadedAndConnected()
        }
      }, 650)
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
    if (detail.classList.contains('is-loading')) return

    const ctx = this.detectJarvisContextInDetail(detail)
    if (!ctx.isJarvis) {
      this.yieldToHostTaskDetail(detail)
      return
    }

    this.inlineStageActive = true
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
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Jarvis-Contract-Version': '1.0',
        ...(options.headers || {})
      },
      ...options
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.error || `HTTP ${res.status}`)
      err.status = res.status
      throw err
    }
    return json
  }

  async ensureLoadedAndConnected() {
    if (!this.hasFetchedState && !this.isFetchingState) {
      await this.fetchConversations()
    }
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

        turns = [...turns].sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
        // Merge with any newer real-time WS turns already cached for this conversation
        const existingCached = this.conversationTurnsCache.get(id)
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
            this.streamingReplies.delete(t.task_id)
            this.pendingStreamTaskIds.delete(t.task_id)
          } else {
            this.terminalTaskIds.delete(t.task_id)
          }
        }
        this.conversationTurnsCache.set(id, turns)
        if (data.hub_task_id) {
          this.hubConversationLinks[id] = String(data.hub_task_id)
          this.hubTaskIdToConvId.set(String(data.hub_task_id), id)
        }
        if (turns.length > 0) {
          this.upsertConversationSummaryFromTurns(id, turns)
        }
        this.syncStateMirror()
        if (this.inlineStageActive && this.activeSubView === 'chat' && this.activeConversationId === id) {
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
    const isRunning = ascTurns.some(t => ['created', 'routed', 'running'].includes(t.status))
    const awaiting = ascTurns.some(t => t.status === 'awaiting_confirmation')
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
      status: awaiting ? 'awaiting_confirmation' : (isRunning ? 'running' : (latest?.status || 'completed')),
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
    ws.onmessage = ev => {
      try {
        const frame = JSON.parse(ev.data)
        this.handleWsFrame(frame)
      } catch {}
    }
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        if (this.inlineStageActive || this.hasFetchedState) this.connectWs()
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
        participants: new Map()
      }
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

    if (['task.completed', 'task.failed', 'task.cancelled'].includes(frame.event_type) && frame.task_id) {
      const tid = String(frame.task_id)
      this.terminalTaskIds.add(tid)
      this.streamingReplies.delete(tid)
      this.pendingStreamTaskIds.delete(tid)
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

    const activeStatuses = ['created', 'routed', 'running']
    const terminalStatuses = ['completed', 'failed', 'cancelled']
    const activeRank = {created: 0, routed: 1, running: 2}
    const taskConvId = conversationKeyForTask(task)
    if (!taskConvId) return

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

    existingList.sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
    // Only cache full conversation turns if already cached OR it's the active/newly created conversation
    if (this.conversationTurnsCache.has(taskConvId) || taskConvId === this.activeConversationId) {
      this.conversationTurnsCache.set(taskConvId, existingList)
    }

    this.upsertConversationSummaryFromTurns(taskConvId, existingList)
    this.syncStateMirror()

    if (this.isDraftNewConversation && taskConvId === this.activeConversationId) {
      this.isDraftNewConversation = false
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
        if ((lang === 'html' || lang === 'htm') && /<(?:html|body|canvas|style)\b/i.test(code)) {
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

      // List
      if (/^(?:[-*+]\s+|\d+[.)]\s+)/.test(trimmed)) {
        const ordered = /^\d+[.)]\s+/.test(trimmed)
        const items = []
        while (i < lines.length) {
          const lt = lines[i].trim()
          const lm = ordered ? lt.match(/^\d+[.)]\s+(.+)$/) : lt.match(/^[-*+]\s+(.+)$/)
          if (!lm) break
          items.push(`<li>${formatInlineMarkdown(lm[1])}</li>`)
          i += 1
        }
        out.push(ordered ? `<ol class="jarvis-md-list">${items.join('')}</ol>` : `<ul class="jarvis-md-list">${items.join('')}</ul>`)
        continue
      }

      // Paragraph
      const para = []
      while (i < lines.length) {
        const lt = lines[i].trim()
        if (!lt || lt.startsWith('```') || /^(#{1,3})\s+/.test(lt) || lt.startsWith('>') || /^(?:[-*+]\s+|\d+[.)]\s+)/.test(lt)) {
          break
        }
        para.push(lines[i])
        i += 1
      }
      out.push(`<p class="jarvis-md-p">${formatInlineMarkdown(para.join('\n'))}</p>`)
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
                <button type="button" class="jarvis-subtab" data-subview="assets">设备与能力</button>
                <button type="button" class="jarvis-subtab" data-subview="audit">操作审计</button>
                <button type="button" class="jarvis-subtab" data-subview="quotas">额度概览</button>
              </div>
              <button type="button" class="btn outline sm" id="jarvis-toggle-canvas" hidden>${pulseIconSvg('split')}<span class="jarvis-toggle-canvas-label">画布</span></button>
              <button type="button" class="btn outline sm" id="jarvis-stage-new-conv">${pulseIconSvg('plus')}<span>新对话</span></button>
              <button type="button" class="btn ghost sm" id="jarvis-stage-refresh">${pulseIconSvg('refresh')}<span>刷新</span></button>
            </div>
          </header>

          <div class="jarvis-egress-banner jarvis-stage-error" id="jarvis-stage-error" hidden></div>

          <div class="jarvis-stage-workspace" id="jarvis-stage-workspace">
            <div class="jarvis-chat-pane">
              <div class="jarvis-thread-stream" id="jarvis-thread-stream"></div>
              <div class="jarvis-composer-shell">
                <div class="jarvis-composer-box" id="jarvis-composer-dropzone">
                  <div id="jarvis-stage-autocomplete" class="jarvis-autocomplete" hidden></div>
                  <div id="jarvis-attach-chips" class="jarvis-attach-chips" hidden></div>
                  <textarea id="jarvis-stage-prompt" class="jarvis-composer-textarea" rows="1" placeholder="输入问题（Enter 发送 · Shift+Enter 换行 · @ 选模式 · ⌘V 贴图）"></textarea>
                  <div class="jarvis-composer-bar">
                    <div class="jarvis-composer-left">
                      <button type="button" class="jarvis-pill" data-insert-directive="@双盲 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@双盲</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@评审 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@评审</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@深度 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@深度</button>
                      <button type="button" class="jarvis-pill" data-insert-directive="@本地 "><i class="jarvis-pill-dot" aria-hidden="true"></i>@本地</button>
                      <select id="jarvis-stage-executor" class="jarvis-composer-select" aria-label="选择助手">
                        <option value="">自动选择</option>
                        <option value="codex">Codex</option>
                        <option value="gemini">Gemini</option>
                        <option value="dsh">本地 DSH</option>
                        <option value="claude">Claude</option>
                        <option value="mac-local-executor">本机文件助手</option>
                        <option value="win-worker-executor">Windows 节点</option>
                        <option value="cloud-server-executor">云服务器</option>
                        <option value="gpu-job-executor">GPU 算力</option>
                      </select>
                      <input type="file" id="jarvis-stage-file-input" hidden multiple />
                      <button type="button" class="btn ghost sm" id="jarvis-stage-attach-btn" title="附带图片或文件">${pulseIconSvg('paperclip')}<span>附带</span></button>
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
    if (ta && !ta.value && this.draftPromptText) {
      ta.value = this.draftPromptText
    }
    const execSel = stage.querySelector('#jarvis-stage-executor')
    if (execSel) execSel.value = this.selectedExecutor

    this._isMountingInlineStage = true
    try {
      detail.classList.add('jarvis-inline-host')
      detail.replaceChildren(stage)
      if (this._composerWasFocused && ta) {
        ta.focus({preventScroll: true})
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

    // 3. Patch stage header, subtabs, error banner, attachments, composer CTA & canvas in place
    this.syncStageHeader(detail, currentSummary, currentTurns)
    this.syncErrorBanner(detail)
    this.syncAttachChips(detail)
    this.syncHeaderCanvasButton(detail)

    const activeRunningTask = currentTurns.slice().reverse().find(t => ['created', 'routed', 'running'].includes(t.status)) || null
    this.syncComposerSendStop(detail, activeRunningTask)

    // 4. Subviews visibility & content
    const workspaceEl = stage.querySelector('#jarvis-stage-workspace')
    const assetsEl = stage.querySelector('#jarvis-subview-assets')
    const auditEl = stage.querySelector('#jarvis-subview-audit')
    const quotasEl = stage.querySelector('#jarvis-subview-quotas')
    if (workspaceEl) workspaceEl.hidden = this.activeSubView !== 'chat'
    if (assetsEl) {
      assetsEl.hidden = this.activeSubView !== 'assets'
      if (this.activeSubView === 'assets') assetsEl.innerHTML = this.renderAssetsHtml()
    }
    if (auditEl) {
      auditEl.hidden = this.activeSubView !== 'audit'
      if (this.activeSubView === 'audit') auditEl.innerHTML = this.renderAuditHtml()
    }
    if (quotasEl) {
      quotasEl.hidden = this.activeSubView !== 'quotas'
      if (this.activeSubView === 'quotas') quotasEl.innerHTML = this.renderQuotasHtml()
    }
    for (const btn of stage.querySelectorAll('[data-subview]')) {
      btn.classList.toggle('active', btn.dataset.subview === this.activeSubView)
    }

    // 5. Canvas pane sync
    this.updateCanvasPaneInPlace(detail)

    // 6. Scroll to bottom only on conversation switch or explicit new/completed turn
    const streamEl = stage.querySelector('#jarvis-thread-stream')
    if (streamEl && (forceRebuild || didMutateTurns || this._lastScrolledConvId !== activeConvId)) {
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
    return [
      turnNo,
      t.task_id,
      t.status,
      t.seq || 0,
      t.updated_at || '',
      rd?.target_executor || '',
      rd?.orchestration_mode || '',
      rd?.cloud_egress_disclosure?.disclosure_banner || '',
      fastStringDigest(fr?.summary_markdown || ''),
      fr?.reversible_snapshot_id || '',
      pc?.risk_level || '',
      fi?.code || '',
      t.quota_usage?.duration_ms || 0,
      partsDigest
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
        <div class="jarvis-hero-sub">日常问答、翻译润色与 SVG/HTML 生成直连极速通道秒回；仓库代码分析可自动或使用 <code>@深度</code> 切入持久 Agent；支持 <code>⌘V</code> 直接贴图。</div>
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
    const titleEl = detail.querySelector('#jarvis-stage-title')
    const subEl = detail.querySelector('#jarvis-stage-sub')
    const quotaBtn = detail.querySelector('#jarvis-header-quota')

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
    const errEl = detail.querySelector('#jarvis-stage-error')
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
    const chipsEl = detail.querySelector('#jarvis-attach-chips')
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
    const btn = detail.querySelector('#jarvis-toggle-canvas')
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

  syncComposerSendStop(detail, activeRunningTask) {
    const sendBtn = detail?.querySelector('#jarvis-stage-send-btn')
    const stopBtn = detail?.querySelector('#jarvis-stage-stop-btn')
    const streamInd = detail?.querySelector('#jarvis-stream-indicator')
    if (!sendBtn || !stopBtn) return
    if (activeRunningTask && activeRunningTask.task_id) {
      sendBtn.hidden = true
      stopBtn.hidden = false
      stopBtn.dataset.stopTask = activeRunningTask.task_id
      if (streamInd) streamInd.hidden = false
    } else {
      sendBtn.hidden = false
      stopBtn.hidden = true
      delete stopBtn.dataset.stopTask
      if (streamInd) streamInd.hidden = true
    }
  }

  renderTurnGroup(t, turnNo) {
    const stLabel = STATUS_LABELS[t.status] || t.status
    const rd = t.routing_decision
    const durMs = Number(t.quota_usage?.duration_ms || 0)
    const durPill = durMs > 0 ? `<span class="jarvis-timing-pill">${(durMs / 1000).toFixed(1)}s</span>` : ''
    const isRunning = ['created', 'routed', 'running'].includes(t.status)

    const egressBanner = rd?.cloud_egress_disclosure?.disclosure_banner
      ? `<div class="jarvis-egress-banner">${escapeHtml(rd.cloud_egress_disclosure.disclosure_banner)}</div>`
      : ''

    const confirmBox = t.status === 'awaiting_confirmation' && t.pending_confirmation
      ? `<div class="jarvis-confirm-box">
          <div class="jarvis-confirm-head">${pulseIconSvg('shieldAlert')}<strong>[${escapeHtml(t.pending_confirmation.risk_level)}] 高风险动作待确认（超时自动安全拒绝）</strong></div>
          <div>${escapeHtml(t.pending_confirmation.action_scope.summary)}</div>
          <div class="jarvis-sub">涉及对象：${escapeHtml((t.pending_confirmation.action_scope.targets || []).join('、'))}</div>
          <div class="jarvis-actions">
            <button type="button" class="btn tinted-ok sm" data-confirm-approve="${escapeHtml(t.task_id)}">${pulseIconSvg('check')}<span>确认执行</span></button>
            <button type="button" class="btn danger sm" data-confirm-reject="${escapeHtml(t.task_id)}">${pulseIconSvg('close')}<span>拒绝并取消</span></button>
          </div>
        </div>`
      : ''

    const failureBox = t.status === 'failed' && t.failure_info
      ? `<div class="jarvis-confirm-box is-failure">
          <div class="jarvis-confirm-head">${pulseIconSvg('shieldAlert')}<strong>未能完成 [${escapeHtml(t.failure_info.code)}]</strong></div>
          <div>${escapeHtml(t.failure_info.reason_text)}</div>
          <div class="jarvis-actions">
            ${(t.failure_info.retry_options || []).map(opt => `
              <button type="button" class="btn outline sm" data-retry-task="${escapeHtml(t.task_id)}" data-retry-action="${escapeHtml(opt.action_id)}" data-retry-target="${escapeHtml(opt.target_executor || '')}">${escapeHtml(opt.label)}</button>
            `).join('')}
          </div>
        </div>`
      : ''

    const orchBox = this.renderOrchestrationView(t)
    let bodyHtml = ''
    if (isRunning) {
      const live = this.streamingReplies.get(t.task_id)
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
      actions.push(`<button type="button" class="btn ghost sm" data-reroute-task="${escapeHtml(t.task_id)}" data-reroute-target="${target}">${pulseIconSvg('reroute')}<span>${target === 'codex' ? '改派 Codex' : '改派本地 DSH'}</span></button>`)
    }

    const attachTag = Array.isArray(t.attachments) && t.attachments.length > 0 ? ` · 附带 ${t.attachments.length} 项材料` : ''

    return `
      <div class="jarvis-turn-group" data-turn-task-id="${escapeHtml(t.task_id)}">
        <div class="jarvis-turn-user">
          <div class="jarvis-turn-user-body">${escapeHtml(t.original_prompt)}</div>
          <div class="jarvis-turn-user-meta">第 ${turnNo} 轮 · ${escapeHtml(friendlySurface(t.source_surface))}${escapeHtml(attachTag)}</div>
        </div>
        <article class="jarvis-card" data-assistant-task-id="${escapeHtml(t.task_id)}" data-task-status="${escapeHtml(t.status)}">
          <div class="jarvis-card-top">
            <span class="jarvis-assistant-name">
              <i class="jarvis-status-dot st-${escapeHtml(t.status)}" aria-hidden="true"></i>
              <span class="jarvis-assistant-label-text">${escapeHtml(friendlyAssistantLabel(t))}</span>
            </span>
            <span class="jarvis-card-top-right">
              ${durPill}
              <span class="jarvis-badge jarvis-st-${escapeHtml(t.status)}" data-live-status-id="${escapeHtml(t.task_id)}">${escapeHtml(stLabel)}</span>
            </span>
          </div>
          ${egressBanner}
          ${orchBox}
          ${confirmBox}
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
      const doc = buildSandboxedHtmlDoc(art.source, this.canvasStageTheme)
      bodyHtml = `
        <div class="jarvis-canvas-stage stage-${escapeHtml(this.canvasStageTheme)}">
          <iframe class="jarvis-canvas-iframe" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeHtml(doc)}"></iframe>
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
    pane.dataset.renderedArtKey = art.key
    pane.dataset.renderedTheme = this.canvasStageTheme
    pane.innerHTML = this.renderCanvasInnerHtml()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 6. Governance Sub-Views Inline (Assets / Audit / Quotas + Bayer Dither)
  // ─────────────────────────────────────────────────────────────────────────

  async loadSubViewData(view) {
    try {
      if (view === 'assets') {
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
        const [lb, qSnap] = await Promise.all([
          this.api('/jarvis/v1/quotas/leaderboard'),
          this.quotasSummary?.tightest_remaining_pct != null
            ? Promise.resolve(this.quotasSummary)
            : this.api('/jarvis/v1/quotas').catch(() => null)
        ])
        this.quotaLeaderboard = lb
        if (qSnap && typeof qSnap === 'object') this.quotasSummary = qSnap
      }
      this.lastErrorMessage = null
    } catch (err) {
      this.lastErrorMessage = `加载视图数据失败：${err.message}`
    }
    if (this.inlineStageActive) {
      this.mountInlineStageIntoDetail({forceRebuild: false})
    }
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
          <thead><tr><th>时间</th><th>风险级</th><th>入口 / 执行器</th><th>脱敏动作摘要</th><th>审批结论</th><th>结果</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="6" class="jarvis-sub">暂无审计记录。</td></tr>'}</tbody>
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
      ${heroCard}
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

    // Persistent Composer textarea with strict Chinese IME guard & ⌘V image paste
    const ta = stage.querySelector('#jarvis-stage-prompt')
    const acEl = stage.querySelector('#jarvis-stage-autocomplete')
    if (ta) {
      ta.addEventListener('focus', () => { this._composerWasFocused = true })
      ta.addEventListener('blur', () => {
        this._composerWasFocused = false
        setTimeout(() => { if (acEl) acEl.hidden = true }, 150)
      })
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
        this.autoGrowTextarea(ta)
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

    // Semantic @ directive pills
    for (const btn of stage.querySelectorAll('[data-insert-directive]')) {
      btn.addEventListener('click', () => {
        const prefix = btn.dataset.insertDirective || ''
        if (!ta) return
        ta.value = ta.value.startsWith(prefix) ? ta.value : `${prefix}${ta.value}`
        this.draftPromptText = ta.value
        this.autoGrowTextarea(ta)
        ta.focus()
      })
    }

    // Executor pill selector
    const execSel = stage.querySelector('#jarvis-stage-executor')
    execSel?.addEventListener('change', () => {
      this.selectedExecutor = execSel.value || ''
    })

    // Attachments upload, drop & remove delegation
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
        this.syncAttachChips(getDetail())
      }
    })

    // Persistent Send & Stop buttons (never recreated!)
    stage.querySelector('#jarvis-stage-send-btn')?.addEventListener('click', () => {
      void this.submitPrompt(getDetail())
    })
    stage.querySelector('#jarvis-stage-stop-btn')?.addEventListener('click', async ev => {
      const tid = ev.currentTarget.dataset.stopTask
      if (!tid) return
      try {
        const res = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(tid)}/cancel`, {
          method: 'POST',
          body: JSON.stringify({reason: '用户在网页端停止了回答'})
        })
        this.terminalTaskIds.add(tid)
        this.streamingReplies.delete(tid)
        this.pendingStreamTaskIds.delete(tid)
        if (res?.task) this.upsertTaskInState(res.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      } catch (err) {
        this.lastErrorMessage = err.message
        this.syncErrorBanner(getDetail())
      }
    })

    // Delegated click handler on #jarvis-thread-stream (works seamlessly with keyed turn patching!)
    const streamEl = stage.querySelector('#jarvis-thread-stream')
    streamEl?.addEventListener('click', async ev => {
      const target = ev.target
      if (!target?.closest) return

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
    detail?.querySelector('#jarvis-stage-prompt')?.focus()
  }

  async submitPrompt(detail) {
    const ta = detail?.querySelector('#jarvis-stage-prompt')
    const prompt = String(ta?.value || '').trim()
    if (!prompt && this.pendingAttachments.length === 0) return
    const finalPrompt = prompt || '请分析我附带的图片/文件并给出关键结论。'

    if (!this.activeConversationId) {
      this.activeConversationId = `conv-web-${Date.now()}`
    }
    const manualExecutor = this.selectedExecutor || null
    const attachments = [...this.pendingAttachments]
    const prevDraft = ta?.value || ''

    // Clear composer optimistically without touching <textarea> DOM node
    if (ta) {
      ta.value = ''
      this.draftPromptText = ''
      this.autoGrowTextarea(ta)
    }
    this.lastJarvisSubmitAt = Date.now()

    try {
      this.lastErrorMessage = null
      this.syncErrorBanner(detail)
      if (attachments.length === 0) {
        const created = await this.api('/jarvis/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({
            prompt: finalPrompt,
            source_surface: 'web',
            manual_executor: manualExecutor,
            conversation_id: this.activeConversationId,
            execute_immediately: true,
            async_execution: true
          })
        })
        this.draftPromptText = ''
        this.isDraftNewConversation = false
        if (created?.task) this.upsertTaskInState(created.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      } else {
        const created = await this.api('/jarvis/v1/tasks', {
          method: 'POST',
          body: JSON.stringify({
            prompt: finalPrompt,
            source_surface: 'web',
            manual_executor: manualExecutor,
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
              exif_stripped: true
            })
          })
          if (up?.task) latest = up.task
        }
        const executed = await this.api(`/jarvis/v1/tasks/${encodeURIComponent(latest.task_id)}/reroute`, {
          method: 'POST',
          body: JSON.stringify({target_executor: manualExecutor, async_execution: true})
        })
        this.draftPromptText = ''
        this.pendingAttachments = []
        this.syncAttachChips(detail)
        this.isDraftNewConversation = false
        if (executed?.task) this.upsertTaskInState(executed.task)
        else await this.ensureConversationTurnsLoaded(this.activeConversationId, {force: true})
      }
      this.connectWs()
    } catch (err) {
      if (!this.draftPromptText && prevDraft && ta) {
        ta.value = prevDraft
        this.draftPromptText = prevDraft
        this.autoGrowTextarea(ta)
      }
      this.lastErrorMessage = `提交失败：${err.message}`
      this.syncErrorBanner(detail)
    }
  }

  async runTaskAction(path, body) {
    try {
      this.lastErrorMessage = null
      const res = await this.api(path, {method: 'POST', body: JSON.stringify(body || {})})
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
    const blob = new Blob([art.source], {type: mime})
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `jarvis-${art.key}.${ext}`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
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
  document.addEventListener('DOMContentLoaded', () => { new JarvisSingleStageController() })
} else {
  new JarvisSingleStageController()
}
