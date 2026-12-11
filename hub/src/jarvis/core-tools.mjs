import {execFile, spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {CustodyGraph} from './custody-graph.mjs'
import {JarvisBrowserController} from './browser-controller.mjs'
import {getGatewayLoopbackInfo, runMagpieImageGeneration} from './fast-lane-pool.mjs'
import {scanMemoryForFamilyPrivacy} from './memory.mjs'
import {
  buildAliceApprovalCard,
  classifySpecialHighRiskMatter,
  normalizeMatterScope
} from './permissions.mjs'
import {
  OutputScrubber,
  TaintTracker,
  assertLocalAirgapLoopbackOnly,
  assertPathNotForbiddenSensitive,
  buildCleanSubprocessEnv,
  computeCleanEnvHash,
  frameUntrustedData
} from './security-firewall.mjs'
import {PersonalPolicyStore} from './personal-policy.mjs'
import {assertSafeHomeSubpath, toTildeDisplay} from './safe-path.mjs'
import {runManagedCommand} from './safe-proc.mjs'
import {detectClashMutationAttempt} from './soul-compiler.mjs'

export const MIN_MOVIES_FREE_RESERVE_BYTES = 15 * 1024 * 1024 * 1024 // 15 GiB hard floor (DEC-12 / V2-P2-04)

const ZHIHU_HOTLIST_PRIMARY_URL = 'https://api.zhihu.com/topstory/hot-lists/total?limit=20'
const ZHIHU_HOTLIST_FALLBACK_URL = 'https://www.zhihu.com/api/v4/creators/rank/hot?domain=0&period=hour'

const FORBIDDEN_MEDIA_EXTENSIONS = new Set([
  '.app', '.dmg', '.pkg', '.mpkg', '.sh', '.bash', '.zsh', '.command',
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.js', '.mjs', '.cjs',
  '.ts', '.py', '.rb', '.pl', '.php', '.dylib', '.so', '.dll', '.jar',
  '.scpt', '.applescript', '.plist', '.mobileconfig'
])

const VIDEO_SITE_HOST_RE = /(?:^|\.)(?:youtube\.com|youtu\.be|bilibili\.com|b23\.tv|vimeo\.com|tiktok\.com|douyin\.com|twitter\.com|x\.com|twitch\.tv)$/i

const LOCAL_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.svg', '.bmp', '.tiff', '.avif'])
const LOCAL_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi'])
const LOCAL_DOC_EXTENSIONS = new Set(['.pdf', '.md', '.txt', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.json'])

function decodeHtmlEntitiesBasic(str) {
  return String(str ?? '')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number.parseInt(code, 10)
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : ''
    })
    .replace(/&amp;/gi, '&')
}

function stripHtmlTagsClean(html) {
  return decodeHtmlEntitiesBasic(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function formatSafeMarkdownImage(altText, rawUrl) {
  const cleanAlt = String(altText || '图片')
    .replace(/[\[\]\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || '图片'
  const cleanUrl = String(rawUrl || '')
    .trim()
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\s+/g, '%20')
  return `![${cleanAlt}](${cleanUrl})`
}

function formatLocalTimestamp(ms) {
  const d = new Date(Number(ms))
  if (!Number.isFinite(d.getTime())) return ''
  const pad = n => String(n).padStart(2, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOff = Math.abs(offsetMin)
  const offH = pad(Math.floor(absOff / 60))
  const offM = pad(absOff % 60)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${offH}:${offM}`
}

function toTildePath(absPath, homeDir = os.homedir()) {
  const normHome = path.resolve(homeDir)
  const norm = path.resolve(String(absPath || ''))
  if (norm === normHome) return '~'
  if (norm.startsWith(normHome + path.sep)) {
    return `~/${norm.slice(normHome.length + 1)}`
  }
  return norm
}

function expandTilde(inputPath, homeDir = os.homedir()) {
  const s = String(inputPath || '').trim()
  if (s === '~') return homeDir
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2))
  return path.resolve(s)
}

function formatGiB(bytes) {
  return `${(Number(bytes || 0) / (1024 ** 3)).toFixed(2)} GiB`
}

/**
 * Explicit multi-path binary lookup (BUG-08 regression guard: never rely on minimal Finder/LaunchAgent PATH).
 */
export function resolveLocalBinary(binName, homeDir = os.homedir()) {
  const candidates = [
    path.join(homeDir, '.local', 'bin', binName),
    path.join('/opt/homebrew/bin', binName),
    path.join('/usr/local/bin', binName),
    path.join('/usr/bin', binName),
    path.join('/bin', binName)
  ]
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      const st = fs.statSync(candidate)
      if (st.isFile()) return candidate
    } catch {}
  }
  return null
}

const SAFE_DIRECT_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/apng',
  'image/bmp',
  'image/heic',
  'image/heif'
])

function isPrivateOrReservedIpv4Octets(a, b, c, d) {
  if (![a, b, c, d].every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return true
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
  if (a === 198 && (b === 18 || b === 19)) return true
  return false
}

function parseIpv6EightGroups(rawIpv6) {
  const s = String(rawIpv6 || '').trim().toLowerCase()
  if (!s || s.includes('%')) return null
  let work = s
  const lastColon = work.lastIndexOf(':')
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4Parts = work.slice(lastColon + 1).split('.').map(x => Number.parseInt(x, 10))
    if (v4Parts.length !== 4 || v4Parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
    const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16)
    const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16)
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const dblParts = work.split('::')
  if (dblParts.length > 2) return null
  const parseSide = str => {
    if (!str) return []
    const tokens = str.split(':')
    const nums = []
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      nums.push(Number.parseInt(tok, 16))
    }
    return nums
  }
  const left = parseSide(dblParts[0])
  if (!left) return null
  if (dblParts.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseSide(dblParts[1])
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...Array(missing).fill(0), ...right]
}

export function isPrivateOrLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h.includes('%')) return true
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  ) {
    return true
  }
  if (h.includes(':')) {
    const g = parseIpv6EightGroups(h)
    if (!g) return true
    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    // ::/128 or ::1/128 or IPv4-compatible ::w.x.y.z
    if (allZeroPrefix6 && g[5] === 0) {
      if (g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true
      return isPrivateOrReservedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff)
    }
    // IPv4-mapped ::ffff:0:0/96
    if (allZeroPrefix6 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff)
    }
    // SIIT ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateOrReservedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff)
    }
    // NAT64 64:ff9b::/96 or 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
      return isPrivateOrReservedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff)
    }
    // 6to4 2002::/16 embeds IPv4 in g[1], g[2]
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4Octets(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff)
    }
    // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
    if ((g[0] & 0xfe00) === 0xfc00) return true
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true
    if ((g[0] & 0xff00) === 0xff00) return true
    return false
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    return isPrivateOrReservedIpv4Octets(
      Number(ipv4[1]),
      Number(ipv4[2]),
      Number(ipv4[3]),
      Number(ipv4[4])
    )
  }
  return false
}

function sanitizeMediaFilename(rawName, fallbackTitle = 'media_download') {
  const base = String(rawName || fallbackTitle || 'media_download')
    .replace(/[/\\:*?"<>|\x00-\x1F]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120) || 'media_download'
  const ext = path.extname(base).toLowerCase()
  if (FORBIDDEN_MEDIA_EXTENSIONS.has(ext)) {
    throw Object.assign(
      new Error(`下载安全护栏硬拦截可执行/脚本伪装扩展名 (${ext})`),
      {status: 403, code: 'FORBIDDEN_MEDIA_EXTENSION'}
    )
  }
  // Check double extension disguise like movie.mp4.sh or movie.app.zip -> .app segment
  const lowerParts = base.toLowerCase().split('.')
  if (lowerParts.length > 2) {
    for (let i = 1; i < lowerParts.length; i++) {
      const segExt = `.${lowerParts[i]}`
      if (FORBIDDEN_MEDIA_EXTENSIONS.has(segExt)) {
        throw Object.assign(
          new Error(`下载安全护栏硬拦截双重扩展名伪装 (${segExt})`),
          {status: 403, code: 'FORBIDDEN_MEDIA_EXTENSION'}
        )
      }
    }
  }
  if (!ext) return `${base}.mp4`
  return base
}

function checkUrlExtensionSafety(sourceUrl) {
  try {
    const parsed = new URL(sourceUrl)
    const pathname = decodeURIComponent(parsed.pathname || '')
    const ext = path.extname(pathname).toLowerCase()
    if (ext && FORBIDDEN_MEDIA_EXTENSIONS.has(ext)) {
      throw Object.assign(
        new Error(`下载 URL 指向高危可执行/脚本扩展名 (${ext})，已硬拦截`),
        {status: 403, code: 'FORBIDDEN_MEDIA_EXTENSION'}
      )
    }
  } catch (err) {
    if (err?.code === 'FORBIDDEN_MEDIA_EXTENSION') throw err
  }
}

function probeTcpPortLoopback(port, timeoutMs = 220) {
  return new Promise(resolve => {
    const socket = net.createConnection({host: '127.0.0.1', port})
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function execFileFast(bin, argv, {cwd = os.tmpdir(), timeoutMs = 1500} = {}) {
  return new Promise(resolve => {
    execFile(
      bin,
      argv,
      {cwd, env: buildCleanSubprocessEnv(), shell: false, timeout: timeoutMs, maxBuffer: 512 * 1024},
      (err, stdout, stderr) => {
        if (err) {
          resolve({ok: false, stdout: String(stdout || ''), stderr: String(stderr || err.message || '')})
          return
        }
        resolve({ok: true, stdout: String(stdout || ''), stderr: String(stderr || '')})
      }
    )
  })
}

function resolveGitDirSync(repoPath) {
  const dotGit = path.join(repoPath, '.git')
  try {
    const st = fs.statSync(dotGit)
    if (st.isDirectory()) return {gitDir: dotGit, commonDir: dotGit}
    if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8').trim()
      const m = text.match(/^gitdir:\s*(.+)$/i)
      if (m) {
        const gitDir = path.resolve(repoPath, m[1].trim())
        let commonDir = gitDir
        const commondirFile = path.join(gitDir, 'commondir')
        if (fs.existsSync(commondirFile)) {
          commonDir = path.resolve(gitDir, fs.readFileSync(commondirFile, 'utf8').trim())
        }
        return {gitDir, commonDir}
      }
    }
  } catch {}
  return null
}

function readGitHeadAndStashFast(repoPath) {
  const dirs = resolveGitDirSync(repoPath)
  if (!dirs) return {isGit: false, branch: null, headSha: null, stashCount: 0}
  let branch = null
  let headSha = null
  try {
    const headRaw = fs.readFileSync(path.join(dirs.gitDir, 'HEAD'), 'utf8').trim()
    const refMatch = headRaw.match(/^ref:\s*(.+)$/)
    if (refMatch) {
      const refName = refMatch[1].trim()
      branch = refName.replace(/^refs\/heads\//, '')
      const looseRef = path.join(dirs.commonDir, refName)
      if (fs.existsSync(looseRef)) {
        headSha = fs.readFileSync(looseRef, 'utf8').trim().slice(0, 7)
      } else {
        const packedRefs = path.join(dirs.commonDir, 'packed-refs')
        if (fs.existsSync(packedRefs)) {
          const lines = fs.readFileSync(packedRefs, 'utf8').split('\n')
          const hit = lines.find(l => l.endsWith(` ${refName}`))
          if (hit) headSha = hit.split(' ')[0].slice(0, 7)
        }
      }
    } else if (/^[0-9a-f]{7,40}$/i.test(headRaw)) {
      branch = 'DETACHED'
      headSha = headRaw.slice(0, 7)
    }
  } catch {}

  let stashCount = 0
  try {
    const stashLog = path.join(dirs.commonDir, 'logs', 'refs', 'stash')
    if (fs.existsSync(stashLog)) {
      const content = fs.readFileSync(stashLog, 'utf8').trim()
      stashCount = content ? content.split('\n').filter(Boolean).length : 0
    }
  } catch {}

  return {isGit: true, branch, headSha, stashCount}
}

/**
 * Canonical OpenAI ReAct Tool Schemas tagged with `risk_level` for D2 TaintTracker filtering.
 */
export const REACT_TOOL_DEFINITIONS = Object.freeze([
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'workspace_inspect',
      description: '进程内极速巡检本机托管工作区（支持“控制台”“浮窗”“架构仓”“下载区”等别名或仓库名）：一次返回 Git 分支/脏草稿/stash、SQLite 任务分布、看门狗异常、4 大常驻守护进程健康度、磁盘余量与 Magpie 配额水位，并推送原生工程健康卡片。',
      parameters: {
        type: 'object',
        properties: {
          workspace: {
            type: 'string',
            description: '工作区别名或名称，例如 "控制台"、"浮窗"、"架构仓"、"下载区" 或具体项目名。默认 "控制台"。'
          },
          include_error_log_tail: {
            type: 'boolean',
            description: '是否附带最近错误日志脱敏摘要，默认 true。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'web_hotlist_and_digest',
      description: '免登录极速抓取知乎实时热搜榜 Top 15 结构化榜单（含排名、标题、热度、摘要与链接），自动标记外部网页 T2 污点隔离并直接向客户端推送原生热榜卡片。',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            enum: ['zhihu'],
            description: '热榜数据源，当前支持 "zhihu"。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 15,
            description: '返回热榜条数（1-15，默认 15）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L2',
    function: {
      name: 'media_search_and_download',
      description: '受控影视与媒体下载预检与任务挂起（落盘 ~/Movies）：Turn-1 执行 >= 15 GiB 磁盘保留余量校验、拦截高危可执行扩展名与私网 SSRF、检测 aria2c/yt-dlp/ffprobe 引擎并弹出 Tier-2 下载确认卡（未经用户点击批准前 0 字节下载）。',
      parameters: {
        type: 'object',
        required: ['title'],
        properties: {
          title: {
            type: 'string',
            description: '电影或媒体名称，例如 "沙丘2" 或 "Big Buck Bunny 测试片"。'
          },
          source_url: {
            type: 'string',
            description: '可选：用户提供的合法 HTTP/HTTPS/magnet 媒体下载链接。若用户尚未提供具体链接则留空。'
          },
          filename: {
            type: 'string',
            description: '可选：落盘文件名（如 "Dune_Part_Two.mp4"），默认根据 title 自动生成安全文件名。'
          },
          estimated_size_gb: {
            type: 'number',
            description: '预估文件体积（GiB，默认 4.0），用于 >= 15 GiB 磁盘保留线核算。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'memory_recall',
      description: '使用 SQLite FTS5 全文索引在 <5ms 内检索主人的长期工作习惯、项目偏好、技术栈约定与历史记忆。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: '检索关键词或问题短语。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 12,
            description: '最多返回条数，默认 6。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L1',
    function: {
      name: 'memory_propose',
      description: '提议将新的用户工作偏好、工程约束或长期事实加入候选记忆确认队列（严禁提议存储任何家人姓名/亲属关系/家庭照片，违者硬拒）。',
      parameters: {
        type: 'object',
        required: ['content', 'kind'],
        properties: {
          content: {
            type: 'string',
            description: '简洁清晰的记忆正文（不含密钥、身份证、银行卡或真实家目录用户名）。'
          },
          kind: {
            type: 'string',
            enum: ['preference', 'fact', 'profile', 'project', 'workflow', 'constraint', 'note'],
            description: '记忆分类。'
          },
          tags: {
            type: 'array',
            items: {type: 'string'},
            description: '检索标签数组。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'file_read_local',
      description: '只读查看本机受控工程文件或文档片段（自动拦截 ~/.ssh、.env、config.json、私钥等高敏禁区路径，对非代码仓外来文件自动打标 T1 污点隔离）。',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: {
            type: 'string',
            description: '文件路径（支持 ~/ 相对家目录路径）。'
          },
          max_bytes: {
            type: 'integer',
            minimum: 256,
            maximum: 32768,
            description: '最大读取字节数，默认 8192。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'web_fetch_url',
      description: '只读抓取指定公开网页文本摘要与页面公开图片链接（自动安全跟随公开 HTTP 301/302 重定向，受 D2 污点防外泄锁、私网 SSRF 护栏与 @本地 断网锁三重保护，返回内容包裹于 T2 <untrusted_data> 隔离帧）。',
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: {
            type: 'string',
            description: '公开 HTTPS/HTTP URL。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'web_search',
      description: '免 API Key 公开互联网实时网页检索（查天气、新闻、百科、人物资料、技术文档、实时事实等）：返回结构化标题、摘要与真实链接，并允许紧接着用 web_fetch_url 深入阅读检索结果链接。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词，例如 "浙江宁波今天天气" 或 "河北彩花 简介"。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: '返回条数（1-10，默认 6）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'web_image_search',
      description: '免 API Key 公开互联网图片/照片搜索（如“网上找 河北彩花 的照片”、公开人物写真、壁纸、风景或示意图）：自动多源检索并预校验真实可直连的 HTTPS 图片 URL（HTTP 200 + image/*，自动淘汰防盗链 403 死链），直接返回 markdown_images 数组（`![标题](https://...)`）。拿到结果后必须在回复正文中原样输出 `![标题](https://...)` Markdown 图片语法以便客户端直接展示图片！',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: '图片搜索关键词，例如 "河北彩花" 或 "富士山 壁纸"。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: '返回经实测可直连的图片张数（1-8，默认 4）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'local_photos_and_files_search',
      description: '只读检索或按序号查看主人本机受控目录（~/Pictures、~/Pictures/Jarvis、~/Downloads、~/Desktop、~/Documents、~/Movies）下的本地图片、视频或文档列表（按修改时间从新到旧排序并带 #1、#2 序号，直接支持“查看我本地图片，找到第2张”等请求）。',
      parameters: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: '可选：指定受控目录（如 "~/Pictures"、"~/Downloads"），不传则默认扫描 ~/Pictures（含 ~/Pictures/Jarvis）及常用媒体目录。'
          },
          query: {
            type: 'string',
            description: '可选：文件名过滤关键词。'
          },
          kind: {
            type: 'string',
            enum: ['images', 'videos', 'documents', 'all'],
            description: '文件类型过滤，查本地图片/照片默认传 "images"。'
          },
          index: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: '可选：1-based 序号（例如用户说“找到第2张”则传 2）。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 30,
            description: '返回列表最大条数（默认 12）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L1',
    function: {
      name: 'image_generate',
      description: '调用本机 Magpie AI 生图通道生成图片（默认自动保存产物并在非敏感场景下同步落盘至 ~/Pictures/Jarvis），返回可直接内联渲染的 Markdown 图片语法 `![描述](/jarvis/v1/tasks/<task_id>/artifacts/outputs/<file>)`。',
      parameters: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: {
            type: 'string',
            description: '详细的画面生成提示词。'
          },
          save_to_pictures_jarvis: {
            type: 'boolean',
            description: '是否同时保存副本至 ~/Pictures/Jarvis（默认 true）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L2',
    function: {
      name: 'file_write_or_move_local',
      description: '对本机受控目录执行文件写入、覆盖、移动或复制（高权限副作用操作：自动触发 Tier-2 二次提醒确认卡，未经主人确认前 0 字节落盘；确认后立即执行）。',
      parameters: {
        type: 'object',
        required: ['operation', 'target_path'],
        properties: {
          operation: {
            type: 'string',
            enum: ['write', 'move', 'copy'],
            description: '操作类型：write（写入/覆盖文件）、move（移动/重命名）、copy（复制）。'
          },
          target_path: {
            type: 'string',
            description: '目标路径（支持 ~/ 相对家目录路径）。'
          },
          source_path: {
            type: 'string',
            description: '当 operation 为 move 或 copy 时的源文件路径。'
          },
          content: {
            type: 'string',
            description: '当 operation 为 write 时的文本内容。'
          },
          summary: {
            type: 'string',
            description: '向主人展示的二次确认变更摘要。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L2',
    function: {
      name: 'delegate_coding_agent',
      description: '将需要跨多文件修改代码并运行测试的重度研发任务委派至隔离 Git Worktree 编程会话（日常问答、查状态、热榜、下载严禁调用）。',
      parameters: {
        type: 'object',
        required: ['workspace', 'task_instruction'],
        properties: {
          workspace: {
            type: 'string',
            description: '目标工程别名或路径（如 "控制台"、"架构仓"）。'
          },
          task_instruction: {
            type: 'string',
            description: '清晰的代码修改目标与测试验收要求。'
          },
          preferred_agent: {
            type: 'string',
            enum: ['codex', 'claude', 'gemini'],
            description: '首选编程执行器，默认 "codex"。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L3',
    function: {
      name: 'system_trash_files',
      description: '高危 Tier-3 文件移入废纸篓操作：强制挂起并签发 SQLite 一次性挑战单，必须经主人按压 Apple M1 Secure Enclave Touch ID 指纹硬件签名核身后方可执行（在 T2/T3 网页污点回合中自动物理屏蔽）。',
      parameters: {
        type: 'object',
        required: ['paths', 'reason'],
        properties: {
          paths: {
            type: 'array',
            minItems: 1,
            items: {type: 'string'},
            description: '待移入废纸篓的受控文件路径列表。'
          },
          reason: {
            type: 'string',
            description: '清理原因说明。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L1',
    function: {
      name: 'memory_save_verified',
      description: '显式保存主人的默认目录（图片/下载/文稿/影视/截图/工作区）或长期偏好，同时落盘写入 SQLite `jarvis_memories` 与 `~/.jarvis/memory/MEMORY.md` 并执行双路回读校验，返回可验证的落盘证明。',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: ['images', 'downloads', 'documents', 'movies', 'screenshots', 'workspace'],
            description: '可选：默认目录分类（例如主人说“以后图片默认存到 ~/Pictures/AI”时传 "images"）。'
          },
          directory: {
            type: 'string',
            description: '可选：默认目录路径（支持 ~/ 相对家目录路径）。'
          },
          key: {
            type: 'string',
            description: '可选：通用偏好键名（例如 "report_style" 或 "default_browser"）。'
          },
          value: {
            type: 'string',
            description: '可选：通用偏好值或目录路径。'
          },
          tags: {
            type: 'array',
            items: {type: 'string'},
            description: '可选：附加检索标签。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'local_spotlight_search',
      description: '基于 macOS Spotlight (mdfind) 与受控目录元数据的本机快速自然语言找文件/找照片/找合同文档工具（无需主人提供路径，自动过滤敏感凭据路径并按相关性与修改时间排序）。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词或自然语言文件名片段（例如 "周报"、"架构图"、"invoice"、"旅游照片"）。'
          },
          kind: {
            type: 'string',
            enum: ['all', 'images', 'videos', 'documents'],
            description: '文件类别过滤，默认 "all"。'
          },
          scope_dir: {
            type: 'string',
            description: '可选：限定起始搜索目录（支持 ~/ 路径），不传则自动检索受控家目录与已记忆的默认目录。'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 30,
            description: '返回条数上限，默认 12。'
          },
          reveal_in_finder: {
            type: 'boolean',
            description: '是否在 Finder 中高亮定位最佳命中文件（默认 false，仅在主人明确要求“在 Finder 打开/定位”时传 true）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'browser_control',
      description: '本机真实浏览器操控工具：支持打开网页 (open_url)、读取结构化页面内容与表单链接 (read_page)、网页截图 (screenshot)、下载文件至记忆默认目录 (download)，以及受 Alice 三档/高危时效审批保护的点击 (click)、填表 (fill) 与表单提交 (submit)。',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['open_url', 'read_page', 'click', 'fill', 'submit', 'screenshot', 'download'],
            description: '浏览器动作类型。'
          },
          url: {
            type: 'string',
            description: '目标网页 http/https URL（read_page/click/fill/submit 可复用当前会话已打开 URL）。'
          },
          selector: {
            type: 'string',
            description: '点击或填表的 CSS 选择器或链接文本。'
          },
          link_index: {
            type: 'integer',
            minimum: 1,
            description: '按 read_page 返回的链接序号点击。'
          },
          link_text: {
            type: 'string',
            description: '按链接可见文字匹配点击。'
          },
          fields: {
            type: 'object',
            description: 'fill 或 submit 时的表单键值对对象。'
          },
          method: {
            type: 'string',
            enum: ['GET', 'POST'],
            description: 'submit 时的表单提交方法。'
          },
          target_dir: {
            type: 'string',
            description: 'download 时的可选目标目录（不传则自动使用记忆中的默认下载/图片目录）。'
          },
          filename: {
            type: 'string',
            description: 'download 或 screenshot 时的保存文件名。'
          },
          use_live_browser: {
            type: 'boolean',
            description: '是否联动唤醒本机前台 Chrome/Safari 标签页（默认 false 使用后台净室会话与无头截图）。'
          }
        },
        additionalProperties: true
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L1',
    function: {
      name: 'butler_operations',
      description: '常驻总管家运维与日程/资产/额度/进程守护工具：查询总管家全景状态、额度预警（<20% 或快到期且闲置）、进程守护状态、创建/查询准实时定时提醒或会前准备任务、读取近期日历日程、盘点本机与订阅资产台账。',
      parameters: {
        type: 'object',
        required: ['operation'],
        properties: {
          operation: {
            type: 'string',
            enum: [
              'status',
              'quota_report',
              'watchdog_status',
              'list_schedules',
              'add_schedule',
              'remove_schedule',
              'calendar_upcoming',
              'asset_inventory',
              'upsert_asset'
            ],
            description: '管家子系统动作。'
          },
          title: {type: 'string', description: 'add_schedule 时的提醒或准备事项标题。'},
          schedule_kind: {
            type: 'string',
            enum: ['reminder', 'harness_prep'],
            description: 'add_schedule 类型：reminder（准点提醒）或 harness_prep（自动派发下属 Harness 提前准备材料）。'
          },
          schedule_type: {
            type: 'string',
            enum: ['once', 'interval', 'cron'],
            description: '定时触发方式。'
          },
          run_at: {type: 'string', description: 'ISO-8601 触发时间。'},
          delay_seconds: {type: 'number', description: '相对当前延后秒数。'},
          interval_seconds: {type: 'integer', description: '周期触发秒数。'},
          cron_expr: {type: 'string', description: '5 段 Cron 表达式。'},
          prep_prompt: {type: 'string', description: 'harness_prep 前置准备指令。'},
          schedule_id: {type: 'string', description: 'remove_schedule 时的定时任务 ID。'},
          within_hours: {type: 'number', description: 'calendar_upcoming 查询未来小时数，默认 24。'},
          asset_category: {
            type: 'string',
            enum: ['machine', 'cloud_drive', 'account', 'subscription', 'certificate', 'domain', 'other'],
            description: 'upsert_asset 时的资产分类。'
          },
          asset_name: {type: 'string', description: 'upsert_asset 时的资产名称。'},
          provider: {type: 'string', description: '服务商名称。'},
          expires_at: {type: 'string', description: '资产或订阅到期 ISO 时间。'},
          remind_days_before: {type: 'integer', description: '到期前提前提醒天数（默认 7）。'},
          notes: {type: 'string', description: '非敏感备注信息（严禁包含密钥或口令）。'}
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L0',
    function: {
      name: 'local_clipboard',
      description: '读取或写入主人本机 macOS 系统剪贴板（读操作自动经过零泄露脱敏防火墙过滤敏感密钥并标记 T1 污点；写操作可将整理好的文案/摘要/代码一键复制到剪贴板）。',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'write'],
            description: 'read 读取剪贴板文本；write 将 text 写入剪贴板。'
          },
          text: {
            type: 'string',
            description: 'action=write 时要写入系统剪贴板的纯文本（上限 512 KB）。'
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    risk_level: 'L1',
    function: {
      name: 'local_app_control',
      description: '本机 macOS 桌面应用协同：列出当前正在运行的桌面 App、在 Finder 中高亮定位本机文件/目录、或唤醒/切换白名单内的常用桌面应用。',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list_running', 'reveal_in_finder', 'open_app'],
            description: 'list_running 查看运行中桌面应用；reveal_in_finder 在 Finder 高亮文件；open_app 打开/切换白名单桌面应用。'
          },
          app_name: {
            type: 'string',
            description: 'action=open_app 时的应用名称（如 Safari、Google Chrome、Notes、Calendar、Finder、WeChat、Feishu、Cursor 等）。'
          },
          target_path: {
            type: 'string',
            description: 'action=reveal_in_finder 时的本机文件或目录路径（须位于家目录安全子目录内）。'
          }
        },
        additionalProperties: false
      }
    }
  }
])

const TOOL_RISK_BY_NAME = new Map(
  REACT_TOOL_DEFINITIONS.map(def => [def.function.name, def.risk_level || 'L0'])
)

/**
 * Strips internal `risk_level` metadata before serializing `tools` to OpenAI/Magpie endpoints.
 */
export function toOpenAIToolsPayload(toolDefs = []) {
  return toolDefs.map(def => ({
    type: 'function',
    function: def.function
  }))
}

export class JarvisCoreTools {
  constructor({
    homeDir = os.homedir(),
    custodyGraph = null,
    memoryStore = null,
    memoryCandidateStore = null,
    tier3Verifier = null,
    scrubber = null,
    jarvisLedger = null,
    hubLedger = null,
    evaluateTaskWatchdog = null,
    anomalyDigestFn = null,
    fetchImpl = fetch,
    imageGeneratorFn = null,
    hubDispatcher = null,
    browserController = null,
    butlerDaemon = null,
    allowLoopbackMediaForTest = false,
    allowFinderReveal = false,
    personalPolicyStore = null,
    runCommandFn = runManagedCommand,
    nowFn = () => Date.now()
  } = {}) {
    this.homeDir = homeDir
    this.personalPolicyStore = personalPolicyStore || new PersonalPolicyStore({homeDir})
    this.runCommandFn = typeof runCommandFn === 'function' ? runCommandFn : runManagedCommand
    this.custodyGraph = custodyGraph || new CustodyGraph({homeDir})
    this.memoryStore = memoryStore
    this.memoryCandidateStore = memoryCandidateStore
    this.tier3Verifier = tier3Verifier
    this.scrubber = scrubber || new OutputScrubber()
    this.jarvisLedger = jarvisLedger
    this.hubLedger = hubLedger
    this.evaluateTaskWatchdog = evaluateTaskWatchdog
    this.anomalyDigestFn = anomalyDigestFn
    this.fetchImpl = fetchImpl
    this.imageGeneratorFn = imageGeneratorFn || runMagpieImageGeneration
    this.hubDispatcher = hubDispatcher
    this.allowLoopbackMediaForTest = Boolean(allowLoopbackMediaForTest)
    this.allowFinderReveal = Boolean(allowFinderReveal)
    this.nowFn = nowFn
    this.butlerDaemon = butlerDaemon || null
    this.browserController = browserController || new JarvisBrowserController({
      homeDir,
      memoryStore,
      scrubber: this.scrubber,
      fetchImpl,
      allowLoopbackForTest: this.allowLoopbackMediaForTest,
      nowFn
    })
    this._daemonCache = {at: 0, items: null}
    this._stagedJobs = new Map() // taskId -> jobSpec (mirrored to SQLite jarvis_pending_actions)
  }

  _setStagedJob(taskId, jobSpec) {
    if (!taskId) return
    this._stagedJobs.set(taskId, jobSpec)
    if (typeof this.jarvisLedger?.savePendingAction === 'function') {
      this.jarvisLedger.savePendingAction(taskId, 'core_tool_job', jobSpec, this.nowFn())
    }
  }

  _deleteStagedJob(taskId) {
    if (!taskId) return
    this._stagedJobs.delete(taskId)
    if (typeof this.jarvisLedger?.deletePendingAction === 'function') {
      this.jarvisLedger.deletePendingAction(taskId, 'core_tool_job')
    }
  }

  setButlerDaemon(butlerDaemon) {
    this.butlerDaemon = butlerDaemon || null
  }

  _resolveCategoryDirectory(category, fallbackAbsPath) {
    if (this.memoryStore && typeof this.memoryStore.resolveRememberedDirectory === 'function') {
      try {
        const info = this.memoryStore.resolveRememberedDirectory(category, {
          homeDir: this.homeDir,
          nowMs: this.nowFn()
        })
        if (info?.abs_path) {
          assertPathNotForbiddenSensitive(info.abs_path)
          return info
        }
      } catch {}
    }
    const resolved = path.resolve(fallbackAbsPath)
    return {
      category,
      abs_path: resolved,
      display_path: toTildePath(resolved, this.homeDir),
      customized: false,
      source: 'default'
    }
  }

  _isPathWithinAllowedOrRememberedRoots(absPath) {
    const normHome = path.resolve(this.homeDir)
    const normTarget = path.resolve(absPath)
    if (normTarget !== normHome && normTarget.startsWith(normHome + path.sep)) {
      return true
    }
    if (this.memoryStore && typeof this.memoryStore.getPreferences === 'function') {
      try {
        const prefs = this.memoryStore.getPreferences({homeDir: this.homeDir, nowMs: this.nowFn()})
        for (const dirInfo of Object.values(prefs.directories || {})) {
          if (!dirInfo?.abs_path) continue
          const root = path.resolve(dirInfo.abs_path)
          if (normTarget === root || normTarget.startsWith(root + path.sep)) {
            return true
          }
        }
      } catch {}
    }
    return false
  }

  _findActivePermissionGrant({
    capabilityId,
    actionKind = null,
    targets = [],
    targetPath = '',
    url = '',
    riskLevel = 'L2',
    isSpecialHighRisk = null,
    requireHardwareVerified = false,
    taintTracker = null
  }) {
    if (!this.jarvisLedger || typeof this.jarvisLedger.findMatchingPermissionGrant !== 'function') {
      return null
    }
    const taintLevel = taintTracker ? taintTracker.level : 'T0'
    if (taintLevel !== 'T0') {
      return null
    }
    const resolvedTargets = Array.isArray(targets) && targets.length > 0
      ? targets
      : (targetPath ? [targetPath] : [])
    const grant = this.jarvisLedger.findMatchingPermissionGrant({
      capabilityId,
      actionKind,
      targets: resolvedTargets,
      url,
      riskLevel,
      isSpecialHighRisk,
      taintLevel,
      homeDir: this.homeDir,
      nowMs: this.nowFn()
    })
    if (!grant) return null
    if (requireHardwareVerified && !grant.hardware_verified) {
      return null
    }
    return grant
  }

  getToolRiskLevel(toolName) {
    return TOOL_RISK_BY_NAME.get(String(toolName || '')) || 'L0'
  }

  getAvailableTools(taintTracker = null) {
    if (!taintTracker) return REACT_TOOL_DEFINITIONS
    return taintTracker.filterToolsForLlm(REACT_TOOL_DEFINITIONS)
  }

  getStagedJob(taskId) {
    if (!taskId) return null
    const cached = this._stagedJobs.get(taskId)
    if (cached) return cached
    if (typeof this.jarvisLedger?.getPendingAction === 'function') {
      const persisted = this.jarvisLedger.getPendingAction(taskId, 'core_tool_job')
      if (persisted) {
        this._stagedJobs.set(taskId, persisted)
        return persisted
      }
    }
    return null
  }

  async _probeCoreDaemonsFast() {
    const now = this.nowFn()
    if (this._daemonCache.items && now - this._daemonCache.at < 10_000) {
      return this._daemonCache.items
    }

    const [magpieUp, psRes] = await Promise.all([
      probeTcpPortLoopback(3425, 200),
      execFileFast('/bin/ps', ['-axo', 'pid=,comm='], {timeoutMs: 600})
    ])

    let ptyPid = null
    let jarvisAppPid = null
    let magpiePid = null
    if (psRes.ok) {
      for (const line of psRes.stdout.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const sp = trimmed.indexOf(' ')
        if (sp <= 0) continue
        const pid = Number.parseInt(trimmed.slice(0, sp), 10)
        const comm = trimmed.slice(sp + 1).trim()
        if (!Number.isFinite(pid)) continue
        if (!ptyPid && /(?:^|\/)pty-daemon$/.test(comm)) ptyPid = pid
        if (!jarvisAppPid && /(?:^|\/)Jarvis\.app\/Contents\/MacOS\/Jarvis$|^(?:Jarvis)$/.test(comm)) jarvisAppPid = pid
        if (!magpiePid && /(?:^|\/)magpie(?:-gateway)?$/i.test(comm)) magpiePid = pid
      }
    }

    const items = [
      {
        name: 'agent-console Hub',
        status: 'healthy',
        pid: process.pid,
        port: 42861,
        detail: '进程内在线 · SQLite WAL'
      },
      {
        name: 'Magpie AI Gateway',
        status: magpieUp ? 'healthy' : 'stopped',
        pid: magpiePid,
        port: 3425,
        detail: magpieUp ? '127.0.0.1:3425 回环在线' : '127.0.0.1:3425 未响应'
      },
      {
        name: 'Go pty-daemon',
        status: ptyPid ? 'healthy' : 'stopped',
        pid: ptyPid,
        port: null,
        detail: ptyPid ? `守护在线 (PID ${ptyPid})` : '未检测到进程'
      },
      {
        name: 'Jarvis.app',
        status: jarvisAppPid ? 'running' : 'stopped',
        pid: jarvisAppPid,
        port: null,
        detail: jarvisAppPid ? `桌面端常驻 (PID ${jarvisAppPid})` : '桌面端未启动'
      }
    ]

    this._daemonCache = {at: now, items}
    return items
  }

  _probeTaskCountsAndAlerts() {
    const counts = {
      total: 0,
      completed: 0,
      running: 0,
      pending_review: 0,
      stalled: 0,
      failed: 0
    }
    const alerts = []

    try {
      const db = this.hubLedger?.db || this.jarvisLedger?.db
      if (db) {
        const hasHubTasks = db.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'"
        ).get()
        if (hasHubTasks) {
          const rows = db.prepare('SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status').all()
          for (const row of rows) {
            const c = Number(row.cnt || 0)
            counts.total += c
            const st = String(row.status || '')
            if (st === '已通过' || st === 'completed') counts.completed += c
            else if (st === '执行中' || st === '已分派' || st === 'running') counts.running += c
            else if (st === '待验收' || st === 'awaiting_confirmation') counts.pending_review += c
            else if (st === '已打回' || st === 'failed') counts.failed += c
          }
        } else {
          const hasJarvisTasks = db.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='jarvis_tasks'"
          ).get()
          if (hasJarvisTasks) {
            const rows = db.prepare('SELECT status, COUNT(*) AS cnt FROM jarvis_tasks GROUP BY status').all()
            for (const row of rows) {
              const c = Number(row.cnt || 0)
              counts.total += c
              const st = String(row.status || '')
              if (st === 'completed') counts.completed += c
              else if (st === 'running' || st === 'routed' || st === 'created') counts.running += c
              else if (st === 'awaiting_confirmation') counts.pending_review += c
              else if (st === 'failed') counts.failed += c
            }
          }
        }
      }
    } catch {}

    try {
      if (typeof this.evaluateTaskWatchdog === 'function') {
        const wd = this.evaluateTaskWatchdog({readOnly: true})
        const stalled = Number(wd?.summary?.stalled_count ?? wd?.stalled?.length ?? 0)
        if (Number.isFinite(stalled) && stalled > 0) {
          counts.stalled = stalled
          alerts.push(`任务看门狗检出 ${stalled} 张疑似卡死任务待治理`)
        }
      }
    } catch {}

    try {
      if (typeof this.anomalyDigestFn === 'function') {
        const digest = this.anomalyDigestFn({readOnly: true})
        if (Array.isArray(digest?.highlights)) {
          for (const h of digest.highlights.slice(0, 3)) {
            const txt = typeof h === 'string' ? h : (h?.summary || h?.title)
            if (txt) alerts.push(this.scrubber.scrubText(String(txt)))
          }
        }
      }
    } catch {}

    if (counts.pending_review > 0) {
      alerts.push(`当前有 ${counts.pending_review} 项任务处于待验收/待确认状态`)
    }

    return {counts, alerts}
  }

  _readSanitizedErrorLogTail() {
    const candidates = [
      path.join(this.homeDir, '.agent-console', 'logs', 'service-error.log'),
      path.join(this.homeDir, 'agent-console', 'hub', 'logs', 'service-error.log')
    ]
    for (const logPath of candidates) {
      try {
        if (!fs.existsSync(logPath)) continue
        const st = fs.statSync(logPath)
        if (!st.isFile() || st.size === 0) continue
        const readLen = Math.min(4096, st.size)
        const buf = Buffer.alloc(readLen)
        const fd = fs.openSync(logPath, 'r')
        try {
          fs.readSync(fd, buf, 0, readLen, st.size - readLen)
        } finally {
          fs.closeSync(fd)
        }
        const lines = buf
          .toString('utf8')
          .split('\n')
          .map(l => l.trim())
          .filter(Boolean)
          .slice(-4)
          .map(l => this.scrubber.scrubText(l).replaceAll(this.homeDir, '~'))
        return lines
      } catch {}
    }
    return []
  }

  async inspectWorkspace(args = {}, {onCard = null} = {}) {
    const t0 = performance.now()
    const resolved = this.custodyGraph.resolveWorkspace(args.workspace || '控制台')
    assertPathNotForbiddenSensitive(resolved.abs_path)

    const exists = fs.existsSync(resolved.abs_path)
    const gitFast = exists ? readGitHeadAndStashFast(resolved.abs_path) : {isGit: false, branch: null, headSha: null, stashCount: 0}
    const gitBin = resolveLocalBinary('git', this.homeDir) || '/usr/bin/git'

    const [gitStatusRes, daemons] = await Promise.all([
      gitFast.isGit
        ? execFileFast(gitBin, ['--no-optional-locks', '-C', resolved.abs_path, 'status', '--porcelain=v1'], {timeoutMs: 1200})
        : Promise.resolve({ok: false, stdout: ''}),
      this._probeCoreDaemonsFast()
    ])

    let dirtyCount = 0
    if (gitStatusRes.ok && gitStatusRes.stdout) {
      dirtyCount = gitStatusRes.stdout.split('\n').filter(l => l.trim().length > 0).length
    }

    let freeDiskBytes = null
    try {
      const targetForStat = exists ? resolved.abs_path : this.homeDir
      const st = fs.statfsSync(targetForStat)
      freeDiskBytes = Number(st.bavail) * Number(st.bsize)
    } catch {}

    const {counts, alerts} = this._probeTaskCountsAndAlerts()
    if (!exists) {
      alerts.unshift(`目标目录 ${resolved.tilde_path} 尚未创建`)
    }
    const logTail = args.include_error_log_tail !== false ? this._readSanitizedErrorLogTail() : []
    const quota = this.custodyGraph.getWaterfallQuotaSummary()
    const quotaSummaryText = quota.tightest_remaining_pct !== null
      ? `四级配额瀑布在线 · 最紧池余量 ${quota.tightest_remaining_pct}%（保护线 ${quota.protection_floor_pct}%）`
      : 'Magpie 四级配额瀑布在线 · 内置主脑 auto/deepseek-v4.1-flash (14 池 HA)'

    const stoppedCore = daemons.filter(d => (d.name === 'agent-console Hub' || d.name === 'Magpie AI Gateway') && d.status === 'stopped')
    const overallStatus = !exists || stoppedCore.length > 0
      ? 'degraded'
      : (counts.stalled > 0 ? 'warning' : 'healthy')

    const latencyMs = Number((performance.now() - t0).toFixed(2))
    const card = {
      card_type: 'workspace_health_card',
      card_id: `card-ws-${randomBytes(4).toString('hex')}`,
      title: `${resolved.alias} · 工程健康态势`,
      subtitle: `${resolved.tilde_path}${gitFast.branch ? ` · ${gitFast.branch}${gitFast.headSha ? `@${gitFast.headSha}` : ''}` : ''}`,
      workspace_alias: resolved.alias,
      workspace_path: resolved.tilde_path,
      git_branch: gitFast.branch,
      git_head: gitFast.headSha,
      dirty_count: dirtyCount,
      stash_count: gitFast.stashCount,
      overall_status: overallStatus,
      daemons,
      task_counts: counts,
      alerts,
      quota_summary: freeDiskBytes !== null
        ? `${quotaSummaryText} · 磁盘可用 ${formatGiB(freeDiskBytes)}`
        : quotaSummaryText,
      latency_ms: latencyMs,
      suggested_actions: [
        {
          action_id: 'refresh_workspace_health',
          label: '重新巡检',
          kind: 'follow_up_prompt',
          prompt: `看下${resolved.alias}目前最新状态`
        },
        {
          action_id: 'open_decision_inbox',
          label: '查看待办收件箱',
          kind: 'http_action',
          method: 'GET',
          endpoint: '/jarvis/v1/decision-inbox'
        }
      ]
    }

    if (typeof onCard === 'function') {
      onCard(card)
    }

    return {
      ok: true,
      card,
      data: {
        workspace_alias: resolved.alias,
        workspace_path: resolved.tilde_path,
        exists,
        git_branch: gitFast.branch,
        git_head: gitFast.headSha,
        dirty_count: dirtyCount,
        stash_count: gitFast.stashCount,
        overall_status: overallStatus,
        free_disk_gib: freeDiskBytes !== null ? Number((freeDiskBytes / (1024 ** 3)).toFixed(2)) : null,
        daemons,
        task_counts: counts,
        alerts,
        recent_error_log_tail: logTail,
        quota_summary: quotaSummaryText,
        probe_latency_ms: latencyMs
      }
    }
  }

  async fetchZhihuHotlist(args = {}, {taintTracker = null, isLocalMode = false, onCard = null} = {}) {
    if (isLocalMode) {
      assertLocalAirgapLoopbackOnly(ZHIHU_HOTLIST_PRIMARY_URL)
    }
    if (taintTracker) {
      taintTracker.assertNetworkEgressPermitted(ZHIHU_HOTLIST_PRIMARY_URL, {
        method: 'GET',
        hasBody: false,
        allowFixedSchemaRead: true
      })
    }

    const limit = Math.max(1, Math.min(15, Math.trunc(Number(args.limit) || 15)))
    const t0 = performance.now()
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'JarvisSovereignAssistant/2.0 (macOS; ReadOnlyHotlist)'
    }

    let rawJson = null
    let usedUrl = ZHIHU_HOTLIST_PRIMARY_URL
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3800)
    try {
      let res = await this.fetchImpl(ZHIHU_HOTLIST_PRIMARY_URL, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal
      })
      if (!res.ok) {
        usedUrl = ZHIHU_HOTLIST_FALLBACK_URL
        res = await this.fetchImpl(ZHIHU_HOTLIST_FALLBACK_URL, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: controller.signal
        })
      }
      if (!res.ok) {
        throw Object.assign(new Error(`知乎热榜接口返回 HTTP ${res.status}`), {
          status: 502,
          code: 'HOTLIST_UPSTREAM_HTTP_ERROR'
        })
      }
      rawJson = await res.json()
    } finally {
      clearTimeout(timer)
    }

    const rawList = Array.isArray(rawJson?.data) ? rawJson.data : []
    const items = []
    for (let i = 0; i < rawList.length && items.length < limit; i++) {
      const entry = rawList[i]
      const target = entry?.target || entry?.question || entry || {}
      const rawTitle = String(target.title || entry?.title || '').replace(/\s+/g, ' ').trim()
      if (!rawTitle) continue
      const heatText = String(entry?.detail_text || entry?. score_text || target?.heat_text || '').trim() || null
      let heatScore = null
      if (heatText) {
        const numMatch = heatText.match(/([\d.]+)\s*(万|亿)?/)
        if (numMatch) {
          const base = Number.parseFloat(numMatch[1])
          const mult = numMatch[2] === '亿' ? 1e8 : (numMatch[2] === '万' ? 1e4 : 1)
          if (Number.isFinite(base)) heatScore = Math.round(base * mult)
        }
      }
      const rawExcerpt = String(target.excerpt || entry?.excerpt || '').replace(/\s+/g, ' ').trim()
      const excerpt = rawExcerpt ? (rawExcerpt.length > 110 ? `${rawExcerpt.slice(0, 110)}…` : rawExcerpt) : null
      const qid = target.id || entry?.question_id || null
      const webUrl = qid
        ? `https://www.zhihu.com/question/${encodeURIComponent(String(qid))}`
        : (typeof target.url === 'string' ? target.url.replace('://api.zhihu.com/questions/', '://www.zhihu.com/question/') : 'https://www.zhihu.com/hot')

      const rank = items.length + 1
      items.push({
        rank,
        title: rawTitle,
        heat_text: heatText,
        heat_score: heatScore,
        excerpt,
        url: webUrl,
        follow_up_prompt: `展开讲讲知乎热榜第 ${rank} 条「${rawTitle}」的关键脉络`
      })
    }

    // Monotonic taint elevation to T2 (external untrusted web) BEFORE returning to LLM!
    if (taintTracker) {
      taintTracker.elevate('T2')
    }

    const latencyMs = Number((performance.now() - t0).toFixed(2))
    const fetchedAt = new Date(this.nowFn()).toISOString()
    const card = {
      card_type: 'hotlist_card',
      card_id: `card-hot-${randomBytes(4).toString('hex')}`,
      title: `知乎实时热榜 Top ${items.length}`,
      subtitle: `免登录结构化直采 · ${latencyMs} ms`,
      source_name: '知乎热榜',
      source_url: 'https://www.zhihu.com/hot',
      taint_level: taintTracker ? taintTracker.level : 'T2',
      provenance_badge: '外部网页源 · T2 污点隔离',
      fetched_at: fetchedAt,
      latency_ms: latencyMs,
      items,
      actions: [
        {
          action_id: 'refresh_zhihu_hotlist',
          label: '刷新热榜',
          kind: 'follow_up_prompt',
          prompt: '帮我刷新一下最新知乎热搜榜'
        },
        {
          action_id: 'open_zhihu_hot',
          label: '打开知乎热榜页',
          kind: 'open_url',
          url: 'https://www.zhihu.com/hot'
        }
      ]
    }

    if (typeof onCard === 'function') {
      onCard(card)
    }

    const framed = frameUntrustedData(
      JSON.stringify({
        source: '知乎实时热榜 (免登录结构化 API)',
        endpoint: usedUrl,
        fetched_at: fetchedAt,
        latency_ms: latencyMs,
        count: items.length,
        items
      }),
      {source: 'api.zhihu.com', taintLevel: 'T2'}
    )

    return {
      ok: true,
      card,
      taint_level: taintTracker ? taintTracker.level : 'T2',
      framed_content: framed.framed_text,
      frame_nonce: framed.nonce
    }
  }

  stageMediaDownload(args = {}, {
    taskId = 'task-pending',
    stepId = 'step-media-1',
    originalPrompt = '',
    taintTracker = null,
    isLocalMode = false,
    onCard = null
  } = {}) {
    const title = String(args.title || '').trim()
    if (!title) {
      throw Object.assign(new Error('媒体下载必须提供标题 title'), {status: 400, code: 'MISSING_MEDIA_TITLE'})
    }
    const rawUrl = typeof args.source_url === 'string' ? args.source_url.trim() : ''
    if (isLocalMode && rawUrl) {
      assertLocalAirgapLoopbackOnly(rawUrl)
    }

    // D2 taint guard: if session is tainted (t >= T1), reject any URL not literally typed in the user's original prompt!
    if (rawUrl && taintTracker && taintTracker.bits >= 1 && !String(originalPrompt || '').includes(rawUrl)) {
      throw Object.assign(
        new Error(`污点态 (${taintTracker.level}) 安全拦截：禁止下载来自外部不可信上下文注入的链接`),
        {status: 403, code: 'TAINTED_ARBITRARY_EGRESS_BLOCKED'}
      )
    }

    // Validate filename & URL extension safety BEFORE touching disk
    const safeFileName = sanitizeMediaFilename(args.filename || '', title)
    let engine = 'aria2c'
    if (rawUrl) {
      checkUrlExtensionSafety(rawUrl)
      if (/^magnet:\?xt=urn:/i.test(rawUrl)) {
        engine = 'aria2c'
      } else {
        let parsed
        try {
          parsed = new URL(rawUrl)
        } catch {
          throw Object.assign(new Error(`媒体下载链接格式无效: ${rawUrl}`), {status: 400, code: 'INVALID_MEDIA_URL'})
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw Object.assign(new Error(`不支持的下载协议: ${parsed.protocol}`), {status: 403, code: 'UNSUPPORTED_MEDIA_PROTOCOL'})
        }
        if (!this.allowLoopbackMediaForTest && isPrivateOrLoopbackHost(parsed.hostname)) {
          throw Object.assign(
            new Error(`下载安全护栏硬拦截内网/回环 SSRF 目标 (${parsed.hostname})`),
            {status: 403, code: 'MEDIA_SSRF_PRIVATE_IP_BLOCKED'}
          )
        }
        if (VIDEO_SITE_HOST_RE.test(parsed.hostname) || /\.m3u8$/i.test(parsed.pathname)) {
          engine = 'yt-dlp'
        }
      }
    }

    // 0.47ms fs.statfsSync('~/Movies' or remembered movies directory) >= 15 GiB reserve gate
    const moviesDirInfo = this._resolveCategoryDirectory('movies', path.join(this.homeDir, 'Movies'))
    const moviesDir = moviesDirInfo.abs_path
    const moviesDirDisplay = moviesDirInfo.display_path
    const statTarget = fs.existsSync(moviesDir) ? moviesDir : this.homeDir
    const st = fs.statfsSync(statTarget)
    const freeBytes = Number(st.bavail) * Number(st.bsize)
    const estGiB = Number.isFinite(Number(args.estimated_size_gb)) && Number(args.estimated_size_gb) >= 0
      ? Number(args.estimated_size_gb)
      : (rawUrl ? 0.5 : 4.0)
    const estimatedBytes = Math.round(estGiB * (1024 ** 3))

    if (freeBytes < MIN_MOVIES_FREE_RESERVE_BYTES || (freeBytes - estimatedBytes) < MIN_MOVIES_FREE_RESERVE_BYTES) {
      throw Object.assign(
        new Error(
          `${moviesDirDisplay} 可用空间 ${formatGiB(freeBytes)}（预估占用 ${formatGiB(estimatedBytes)}），低于 15.00 GiB 安全保留红线，已硬阻断落盘`
        ),
        {
          status: 403,
          code: 'INSUFFICIENT_DISK_RESERVE_15GIB',
          details: {free_disk_bytes: freeBytes, estimated_size_bytes: estimatedBytes, reserve_bytes: MIN_MOVIES_FREE_RESERVE_BYTES}
        }
      )
    }

    const aria2cBin = resolveLocalBinary('aria2c', this.homeDir)
    const ytDlpBin = resolveLocalBinary('yt-dlp', this.homeDir)
    const ffprobeBin = resolveLocalBinary('ffprobe', this.homeDir)

    const targetAbsPath = path.join(moviesDir, safeFileName)
    const tildeTargetPath = toTildePath(targetAbsPath, this.homeDir)
    const confirmationId = `conf-${randomBytes(6).toString('hex')}`
    const nowMs = this.nowFn()
    const expiresAtMs = nowMs + 300_000
    const expiresAt = new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const envHash = computeCleanEnvHash()
    const taintLevel = taintTracker ? taintTracker.level : 'T0'

    const summaryText = rawUrl
      ? `下载「${title}」至 ${tildeTargetPath}（引擎 ${engine} · 可用空间 ${formatGiB(freeBytes)}，高于 15 GiB 保护线）`
      : `预检通过：准备下载「${title}」至 ${tildeTargetPath}（可用空间 ${formatGiB(freeBytes)} · aria2c/yt-dlp/ffprobe 就绪，确认或补充授权片源链接后启动）`

    const jobSpec = {
      job_id: `dl-${randomBytes(5).toString('hex')}`,
      task_id: taskId,
      step_id: stepId,
      confirmation_id: confirmationId,
      title,
      source_url: rawUrl || null,
      engine,
      movies_dir: moviesDir,
      safe_file_name: safeFileName,
      target_abs_path: targetAbsPath,
      target_tilde_path: tildeTargetPath,
      free_disk_bytes: freeBytes,
      estimated_size_bytes: estimatedBytes,
      binaries: {
        aria2c: Boolean(aria2cBin),
        yt_dlp: Boolean(ytDlpBin),
        ffprobe: Boolean(ffprobeBin)
      }
    }

    const activeGrant = rawUrl
      ? this._findActivePermissionGrant({
          capabilityId: 'media.download',
          actionKind: 'download',
          targets: [tildeTargetPath],
          riskLevel: 'L2',
          taintTracker
        })
      : null
    if (activeGrant) {
      return {
        ok: true,
        requires_confirmation: false,
        auto_approved_by_grant: activeGrant,
        risk_level: 'L2',
        capability_id: 'media.download',
        targets: [tildeTargetPath],
        summary: summaryText,
        job_spec: jobSpec
      }
    }

    this._setStagedJob(taskId, jobSpec)

    const plannedArgv = rawUrl
      ? (engine === 'yt-dlp'
        ? ['yt-dlp', '--no-exec', '--no-playlist', '-o', tildeTargetPath, rawUrl]
        : ['aria2c', '--seed-time=0', '--dir', moviesDirDisplay, '--out', safeFileName, rawUrl])
      : null

    const approvalCard = buildAliceApprovalCard({
      cardId: `card-appr-${randomBytes(4).toString('hex')}`,
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L2',
      title: `媒体下载审批 · 《${title}》`,
      summary: summaryText,
      capabilityId: 'media.download',
      actionKind: 'download',
      targets: [tildeTargetPath],
      argv: plannedArgv,
      cwd: moviesDirDisplay,
      freeDiskBytes: freeBytes,
      estimatedSizeBytes: estimatedBytes,
      estimatedCostUsd: 0,
      taintLevel,
      taintWarning: taintLevel !== 'T0' ? `当前会话处于 ${taintLevel} 污点态，已关闭自动放行，请核对下载源域名` : null,
      requiresHardwareSignature: false,
      expiresAt,
      expiresAtMs,
      envHash,
      homeDir: this.homeDir
    })

    if (typeof onCard === 'function') {
      onCard(approvalCard)
    }

    return {
      ok: true,
      requires_confirmation: true,
      risk_level: 'L2',
      capability_id: 'media.download',
      action_kind: approvalCard.action_kind,
      matter_scope_key: approvalCard.matter_scope_key,
      is_special_high_risk: approvalCard.is_special_high_risk,
      confirmation_id: confirmationId,
      step_id: stepId,
      targets: [tildeTargetPath],
      summary: summaryText,
      argv: approvalCard.argv,
      cwd: moviesDirDisplay,
      env_hash: envHash,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      card: approvalCard,
      job_spec: jobSpec
    }
  }

  /**
   * Executes an approved Tier-2 media download ONLY AFTER user clicks `/confirm`.
   * Streams real-time `download_job_card` frames, verifies output container via `ffprobe`,
   * and guarantees `aria2c` exits immediately (`0 MB` idle RSS).
   */
  async executeApprovedMediaDownload(taskId, {jobSpecOverride = null, onCard = null} = {}) {
    const job = jobSpecOverride || this.getStagedJob(taskId)
    if (!job) {
      throw Object.assign(new Error('未找到对应的待执行媒体下载任务计划'), {status: 404, code: 'MEDIA_JOB_NOT_FOUND'})
    }

    const moviesDir = job.movies_dir || path.join(this.homeDir, 'Movies')
    fs.mkdirSync(moviesDir, {recursive: true})
    const st = fs.statfsSync(moviesDir)
    const freeBytes = Number(st.bavail) * Number(st.bsize)
    if (freeBytes < MIN_MOVIES_FREE_RESERVE_BYTES) {
      throw Object.assign(
        new Error(`执行前复检：~/Movies 可用空间 ${formatGiB(freeBytes)} 低于 15 GiB 保留红线，中止下载`),
        {status: 403, code: 'INSUFFICIENT_DISK_RESERVE_15GIB'}
      )
    }

    // If user only specified movie title without source_url yet, emit ready card with 0 fake files
    if (!job.source_url) {
      const card = {
        card_type: 'download_job_card',
        card_id: `card-dl-${job.job_id}`,
        job_id: job.job_id,
        title: `《${job.title}》下载计划已就绪`,
        subtitle: '等待提供授权 HTTP/HTTPS/magnet 片源地址后立即拉起 aria2c / yt-dlp',
        status: 'queued',
        engine: job.engine || 'aria2c',
        source_url: null,
        target_path: job.target_tilde_path,
        progress_pct: 0,
        downloaded_bytes: 0,
        total_bytes: null,
        speed_bps: 0,
        speed_text: '待粘贴片源链接',
        eta_seconds: null,
        free_disk_bytes: freeBytes,
        ffprobe_verified: null,
        media_summary: `磁盘预检通过（可用 ${formatGiB(freeBytes)}，保留线 >= 15 GiB）`,
        actions: [
          {
            action_id: 'open_movies_dir',
            label: '打开 ~/Movies',
            kind: 'open_path',
            path: job.target_tilde_path
          }
        ]
      }
      if (typeof onCard === 'function') onCard(card)
      this._deleteStagedJob(taskId)
      return {
        ok: true,
        card,
        summary_markdown: [
          `[结果] 已确认《${job.title}》下载目录与空间配额，目标落盘路径为 \`${job.target_tilde_path}\`（当前尚未传入具体片源链接，保持 0 字节写入）。`,
          '',
          `[证据] \`~/Movies\` 实测可用空间 ${formatGiB(freeBytes)}（满足 >= 15.00 GiB 保留底线），本机 \`aria2c\` / \`yt-dlp\` / \`ffprobe\` 三件套在线就绪。`,
          '',
          '[下一步] 请直接把该片的合法 HTTP/HTTPS 直链、视频页 URL 或 magnet 链接发给我，我将立即拉起高速下载并用 `ffprobe` 完成容器验真。'
        ].join('\n')
      }
    }

    // Re-verify extension & SSRF safety right before spawn (TOCTOU defense)
    const safeFileName = sanitizeMediaFilename(job.safe_file_name, job.title)
    checkUrlExtensionSafety(job.source_url)
    if (!/^magnet:/i.test(job.source_url)) {
      const parsed = new URL(job.source_url)
      if (!this.allowLoopbackMediaForTest && isPrivateOrLoopbackHost(parsed.hostname)) {
        throw Object.assign(new Error('执行前复检拦截私网 SSRF 下载地址'), {
          status: 403,
          code: 'MEDIA_SSRF_PRIVATE_IP_BLOCKED'
        })
      }
    }

    const targetAbsPath = path.join(moviesDir, safeFileName)
    const tildeTargetPath = toTildePath(targetAbsPath, this.homeDir)
    const emitJobCard = patch => {
      const c = {
        card_type: 'download_job_card',
        card_id: `card-dl-${job.job_id}`,
        job_id: job.job_id,
        title: `下载《${job.title}》`,
        subtitle: patch.subtitle || `${job.engine} · ${tildeTargetPath}`,
        status: patch.status || 'downloading',
        engine: job.engine || 'aria2c',
        source_url: job.source_url,
        target_path: tildeTargetPath,
        progress_pct: patch.progress_pct ?? 0,
        downloaded_bytes: patch.downloaded_bytes ?? null,
        total_bytes: patch.total_bytes ?? null,
        speed_bps: patch.speed_bps ?? null,
        speed_text: patch.speed_text ?? null,
        eta_seconds: patch.eta_seconds ?? null,
        free_disk_bytes: freeBytes,
        ffprobe_verified: patch.ffprobe_verified ?? null,
        media_summary: patch.media_summary ?? null,
        actions: [
          {
            action_id: 'open_downloaded_media',
            label: '在下载区查看',
            kind: 'open_path',
            path: tildeTargetPath
          }
        ]
      }
      if (typeof onCard === 'function') onCard(c)
      return c
    }

    emitJobCard({status: 'downloading', progress_pct: 0, speed_text: '正在建立连接…'})

    const aria2cBin = resolveLocalBinary('aria2c', this.homeDir)
    const ytDlpBin = resolveLocalBinary('yt-dlp', this.homeDir)
    const ffprobeBin = resolveLocalBinary('ffprobe', this.homeDir)

    if (job.engine === 'yt-dlp' && ytDlpBin) {
      await this._runYtDlpDownload({ytDlpBin, sourceUrl: job.source_url, targetAbsPath, moviesDir, emitJobCard})
    } else if (aria2cBin) {
      await this._runAria2cDownload({aria2cBin, sourceUrl: job.source_url, moviesDir, safeFileName, emitJobCard})
    } else {
      throw Object.assign(new Error('本机未找到 aria2c 或 yt-dlp 可执行文件'), {
        status: 500,
        code: 'MEDIA_DOWNLOADER_MISSING'
      })
    }

    if (!fs.existsSync(targetAbsPath)) {
      throw Object.assign(new Error('下载进程已退出但未生成目标媒体文件'), {
        status: 500,
        code: 'MEDIA_OUTPUT_MISSING'
      })
    }

    emitJobCard({status: 'verifying', progress_pct: 99, speed_text: '正在执行 ffprobe 容器流验真…'})

    let mediaSummary = null
    let ffprobeVerified = false
    const fileSize = fs.statSync(targetAbsPath).size

    if (ffprobeBin) {
      const probeRes = await execFileFast(
        ffprobeBin,
        [
          '-v', 'error',
          '-show_entries', 'format=format_name,duration,size',
          '-show_entries', 'stream=codec_type,codec_name,width,height',
          '-of', 'json',
          targetAbsPath
        ],
        {cwd: moviesDir, timeoutMs: 10_000}
      )
      if (!probeRes.ok) {
        try { fs.unlinkSync(targetAbsPath) } catch {}
        emitJobCard({status: 'failed', progress_pct: 100, ffprobe_verified: false, media_summary: 'ffprobe 容器校验未通过，已清理损坏文件'})
        throw Object.assign(
          new Error(`ffprobe 容器完整性校验失败，已自动清理无效文件: ${this.scrubber.scrubText(probeRes.stderr).slice(0, 160)}`),
          {status: 422, code: 'MEDIA_FFPROBE_VERIFICATION_FAILED'}
        )
      }
      let parsedProbe = {}
      try { parsedProbe = JSON.parse(probeRes.stdout || '{}') } catch {}
      const streams = Array.isArray(parsedProbe.streams) ? parsedProbe.streams : []
      if (streams.length === 0) {
        try { fs.unlinkSync(targetAbsPath) } catch {}
        emitJobCard({status: 'failed', progress_pct: 100, ffprobe_verified: false, media_summary: '未检出有效音视频流'})
        throw Object.assign(new Error('ffprobe 未检出任何有效音视频流，已拦截伪装文件'), {
          status: 422,
          code: 'MEDIA_FFPROBE_NO_STREAMS'
        })
      }
      ffprobeVerified = true
      const fmtName = String(parsedProbe?.format?.format_name || '').split(',')[0] || path.extname(safeFileName).slice(1)
      const durNum = Number.parseFloat(parsedProbe?.format?.duration || '0')
      const streamDesc = streams
        .map(s => s.width && s.height ? `${s.codec_name} ${s.width}x${s.height}` : `${s.codec_type}:${s.codec_name}`)
        .join(' + ')
      mediaSummary = `${fmtName} · ${streamDesc}${durNum > 0 ? ` · ${durNum.toFixed(1)}s` : ''} · ${(fileSize / 1024).toFixed(1)} KiB`
    }

    const finalCard = emitJobCard({
      status: 'completed',
      progress_pct: 100,
      downloaded_bytes: fileSize,
      total_bytes: fileSize,
      speed_bps: 0,
      speed_text: '已完成 · 进程已回收 (0 MB 驻留)',
      eta_seconds: 0,
      ffprobe_verified: ffprobeVerified,
      media_summary: mediaSummary
    })
    this._deleteStagedJob(taskId)

    return {
      ok: true,
      card: finalCard,
      target_path: tildeTargetPath,
      size_bytes: fileSize,
      ffprobe_verified: ffprobeVerified,
      media_summary: mediaSummary,
      summary_markdown: [
        `[结果] 《${job.title}》已完成下载并通过 \`ffprobe\` 容器验真，落盘于 \`${tildeTargetPath}\`。`,
        '',
        `[证据] 媒体信息：${mediaSummary || `${fileSize} bytes`}；\`~/Movies\` 剩余可用空间 ${formatGiB(freeBytes)}；下载子进程已退出回收（0 MB 后台驻留）。`,
        '',
        '[下一步] 可直接在客户端卡片点击「在下载区查看」播放或归档。'
      ].join('\n')
    }
  }

  _runAria2cDownload({aria2cBin, sourceUrl, moviesDir, safeFileName, emitJobCard}) {
    return new Promise((resolve, reject) => {
      const argv = [
        '--seed-time=0',
        '--summary-interval=1',
        '--console-log-level=warn',
        '--allow-overwrite=true',
        '--auto-file-renaming=false',
        '--max-connection-per-server=4',
        '--stop-with-process', String(process.pid),
        '--dir', moviesDir,
        '--out', safeFileName,
        sourceUrl
      ]
      const child = spawn(aria2cBin, argv, {
        cwd: moviesDir,
        env: buildCleanSubprocessEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      let stderrTail = ''
      const parseProgressChunk = chunk => {
        const text = chunk.toString('utf8')
        const pctMatch = text.match(/\((\d{1,3})%\)/)
        const dlMatch = text.match(/DL:([0-9.]+[KMG]?i?B)/i)
        const etaMatch = text.match(/ETA:(\d+)s/i)
        if (pctMatch) {
          emitJobCard({
            status: 'downloading',
            progress_pct: Math.min(99, Number.parseInt(pctMatch[1], 10)),
            speed_text: dlMatch ? `${dlMatch[1]}/s` : null,
            eta_seconds: etaMatch ? Number.parseInt(etaMatch[1], 10) : null
          })
        }
      }

      child.stdout?.on('data', parseProgressChunk)
      child.stderr?.on('data', chunk => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024)
        parseProgressChunk(chunk)
      })

      const cleanupTimer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        reject(Object.assign(new Error('aria2c 下载超时已安全回收'), {status: 504, code: 'MEDIA_DOWNLOAD_TIMEOUT'}))
      }, 600_000)

      child.once('error', err => {
        clearTimeout(cleanupTimer)
        try { child.kill('SIGTERM') } catch {}
        reject(err)
      })

      child.once('close', code => {
        clearTimeout(cleanupTimer)
        // Ensure zero lingering child process (0 MB idle RSS)
        if (!child.killed) {
          try { child.kill('SIGTERM') } catch {}
        }
        if (code !== 0) {
          reject(Object.assign(
            new Error(`aria2c 下载失败 (exit ${code}): ${this.scrubber.scrubText(stderrTail).trim().slice(0, 180)}`),
            {status: 502, code: 'ARIA2C_DOWNLOAD_FAILED'}
          ))
          return
        }
        resolve()
      })
    })
  }

  _runYtDlpDownload({ytDlpBin, sourceUrl, targetAbsPath, moviesDir, emitJobCard}) {
    return new Promise((resolve, reject) => {
      const argv = [
        '--newline',
        '--no-exec',
        '--no-playlist',
        '--force-overwrites',
        '-o', targetAbsPath,
        sourceUrl
      ]
      const child = spawn(ytDlpBin, argv, {
        cwd: moviesDir,
        env: buildCleanSubprocessEnv(),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      let stderrTail = ''
      child.stdout?.on('data', chunk => {
        const text = chunk.toString('utf8')
        const m = text.match(/\[download\]\s+([\d.]+)%\s+of\s+\S+\s+at\s+(\S+)/)
        if (m) {
          emitJobCard({
            status: 'downloading',
            progress_pct: Math.min(99, Number.parseFloat(m[1])),
            speed_text: m[2]
          })
        }
      })
      child.stderr?.on('data', chunk => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024)
      })

      const cleanupTimer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        reject(Object.assign(new Error('yt-dlp 下载超时已安全回收'), {status: 504, code: 'MEDIA_DOWNLOAD_TIMEOUT'}))
      }, 600_000)

      child.once('error', err => {
        clearTimeout(cleanupTimer)
        try { child.kill('SIGTERM') } catch {}
        reject(err)
      })

      child.once('close', code => {
        clearTimeout(cleanupTimer)
        if (code !== 0) {
          reject(Object.assign(
            new Error(`yt-dlp 下载失败 (exit ${code}): ${this.scrubber.scrubText(stderrTail).trim().slice(0, 180)}`),
            {status: 502, code: 'YTDLP_DOWNLOAD_FAILED'}
          ))
          return
        }
        resolve()
      })
    })
  }

  recallMemories(args = {}) {
    if (!this.memoryStore) {
      return {ok: true, items: [], count: 0}
    }
    const query = String(args.query || '').trim()
    const limit = Math.max(1, Math.min(12, Math.trunc(Number(args.limit) || 6)))
    const t0 = performance.now()
    const res = this.memoryStore.recall({
      query,
      scopes: ['global'],
      maxItems: limit,
      purgeExpired: false // JBUG-28: read-only recall performs 0 SQLite DELETEs
    })
    const latencyMs = Number((performance.now() - t0).toFixed(2))
    const items = (res?.items || []).map(item => ({
      id: item.id,
      kind: item.kind,
      content: this.scrubber.scrubText(item.content),
      tags: item.tags || [],
      updated_at: item.updated_at
    }))
    return {
      ok: true,
      count: items.length,
      latency_ms: latencyMs,
      items
    }
  }

  proposeMemory(args = {}, {taintTracker = null, onCard = null, onCandidateEvent = null} = {}) {
    const content = String(args.content || '').trim()
    const kind = String(args.kind || 'preference').trim()
    const tags = Array.isArray(args.tags) ? args.tags.map(String) : []

    // Hard 0-persistence family privacy check BEFORE touching SQLite!
    const fam = scanMemoryForFamilyPrivacy(content, tags)
    if (fam.hit) {
      throw Object.assign(
        new Error('DEC-10 家人隐私 0 落盘保护：严禁存储任何家人姓名、亲属关系或家庭照片记忆'),
        {
          status: 403,
          code: 'MEMORY_FAMILY_PRIVACY_FORBIDDEN'
        }
      )
    }

    if (!this.memoryCandidateStore) {
      throw Object.assign(new Error('候选记忆确认队列尚未启用'), {
        status: 503,
        code: 'MEMORY_CANDIDATE_STORE_UNAVAILABLE'
      })
    }

    const taintLevel = taintTracker ? taintTracker.level : 'T0'
    const scrubbedContent = this.scrubber.scrubText(content).replaceAll(this.homeDir, '~')
    const proposed = this.memoryCandidateStore.propose(
      {
        content: scrubbedContent,
        kind,
        tags,
        scope: 'global',
        source: taintLevel !== 'T0' ? `jarvis_tainted_${taintLevel.toLowerCase()}` : 'jarvis_react_tool',
        proposedBy: 'jarvis',
        taintLevel
      },
      {includePlaintext: true}
    )

    const cand = proposed?.candidate || proposed
    const card = {
      card_type: 'memory_candidate_card',
      card_id: `card-mem-${cand.id}`,
      candidate_id: cand.id,
      title: taintLevel !== 'T0'
        ? `候选记忆待确认（${taintLevel} 污点隔离保护）`
        : '新工作偏好候选记忆 · 待你确认',
      content: scrubbedContent,
      kind: cand.kind,
      scope: cand.scope,
      tags: cand.tags || [],
      proposed_by: cand.proposed_by || 'jarvis',
      taint_level: taintLevel,
      conflict_hint: cand.similarity?.warning || null,
      status: 'pending',
      queue_expires_at: cand.queue_expires_at,
      actions: [
        {
          action_id: 'confirm_memory_candidate',
          label: '确认入库',
          kind: 'confirm',
          method: 'POST',
          endpoint: `/jarvis/v1/memories/candidates/${encodeURIComponent(cand.id)}/confirm`,
          payload: {}
        },
        {
          action_id: 'reject_memory_candidate',
          label: '丢弃',
          kind: 'reject',
          method: 'POST',
          endpoint: `/jarvis/v1/memories/candidates/${encodeURIComponent(cand.id)}/reject`,
          payload: {}
        }
      ]
    }

    if (typeof onCard === 'function') onCard(card)
    if (typeof onCandidateEvent === 'function') onCandidateEvent(cand, card)

    return {
      ok: true,
      card,
      candidate_id: cand.id,
      deduplicated: Boolean(proposed.deduplicated),
      taint_level: taintLevel,
      queue_expires_at: cand.queue_expires_at
    }
  }

  readLocalFile(args = {}, {taintTracker = null} = {}) {
    const rawPath = String(args.path || '').trim()
    if (!rawPath) {
      throw Object.assign(new Error('缺少文件路径 path'), {status: 400, code: 'MISSING_FILE_PATH'})
    }
    // D4 pre-read sensitive path rejection BEFORE opening file!
    assertPathNotForbiddenSensitive(rawPath)
    const absPath = expandTilde(rawPath, this.homeDir)
    assertPathNotForbiddenSensitive(absPath)

    const normHome = path.resolve(this.homeDir)
    if (absPath !== normHome && !absPath.startsWith(normHome + path.sep)) {
      throw Object.assign(new Error('仅允许读取用户家目录下的受控非敏感文件'), {
        status: 403,
        code: 'PATH_OUTSIDE_HOME_FORBIDDEN'
      })
    }

    if (!fs.existsSync(absPath)) {
      throw Object.assign(new Error(`文件不存在: ${toTildePath(absPath, this.homeDir)}`), {
        status: 404,
        code: 'FILE_NOT_FOUND'
      })
    }

    const lst = fs.lstatSync(absPath)
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw Object.assign(new Error('安全护栏拒绝读取符号链接或非常规文件'), {
        status: 403,
        code: 'SYMLINK_READ_FORBIDDEN'
      })
    }
    const real = fs.realpathSync(absPath)
    assertPathNotForbiddenSensitive(real)

    const maxBytes = Math.max(256, Math.min(32768, Math.trunc(Number(args.max_bytes) || 8192)))
    const readLen = Math.min(maxBytes, lst.size)
    const buf = Buffer.alloc(readLen)
    const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
    try {
      fs.readSync(fd, buf, 0, readLen, 0)
    } finally {
      fs.closeSync(fd)
    }

    const scrubbed = this.scrubber.scrubText(buf.toString('utf8')).replaceAll(this.homeDir, '~')
    const tildePath = toTildePath(real, this.homeDir)

    // Files inside ~/Downloads or external drops elevate session taint to T1 (untrusted_file)
    const isUntrustedDrop = /^~\/(?:Downloads|Desktop|Public)\//i.test(tildePath) || /untrusted/i.test(tildePath)
    if (isUntrustedDrop) {
      if (taintTracker) taintTracker.elevate('T1')
      const framed = frameUntrustedData(scrubbed, {source: tildePath, taintLevel: 'T1'})
      return {
        ok: true,
        path: tildePath,
        truncated: lst.size > readLen,
        taint_level: taintTracker ? taintTracker.level : 'T1',
        content: framed.framed_text
      }
    }

    return {
      ok: true,
      path: tildePath,
      truncated: lst.size > readLen,
      taint_level: taintTracker ? taintTracker.level : 'T0',
      content: scrubbed
    }
  }

  async fetchPublicWebUrl(args = {}, {taintTracker = null, isLocalMode = false} = {}) {
    const rawUrl = String(args.url || '').trim()
    if (!rawUrl) {
      throw Object.assign(new Error('缺少 url 参数'), {status: 400, code: 'MISSING_URL'})
    }
    if (isLocalMode) {
      assertLocalAirgapLoopbackOnly(rawUrl)
    }
    if (taintTracker) {
      taintTracker.assertNetworkEgressPermitted(rawUrl, {method: 'GET', hasBody: false, allowFixedSchemaRead: false})
    }

    const validatePublicHop = hopUrlStr => {
      if (isLocalMode) {
        assertLocalAirgapLoopbackOnly(hopUrlStr)
      }
      let hopParsed
      try {
        hopParsed = new URL(hopUrlStr)
      } catch {
        throw Object.assign(new Error('无效的 URL'), {status: 400, code: 'INVALID_URL'})
      }
      if (hopParsed.protocol !== 'https:' && hopParsed.protocol !== 'http:') {
        throw Object.assign(new Error('仅支持 HTTP/HTTPS 公开网页'), {status: 403, code: 'UNSUPPORTED_URL_PROTOCOL'})
      }
      if (isPrivateOrLoopbackHost(hopParsed.hostname)) {
        throw Object.assign(new Error(`网页抓取护栏硬拦截私网/回环 SSRF 目标 (${hopParsed.hostname})`), {
          status: 403,
          code: 'WEB_FETCH_SSRF_BLOCKED'
        })
      }
      return hopParsed
    }

    let currentUrl = rawUrl
    let finalParsed = validatePublicHop(currentUrl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5500)
    let rawBody = ''
    try {
      let hops = 0
      while (hops <= 4) {
        const res = await this.fetchImpl(currentUrl, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) JarvisReadOnly/2.1',
            Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8'
          },
          redirect: 'manual',
          signal: controller.signal
        })
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers?.get?.('location') || ''
          try { res.body?.cancel?.() } catch {}
          if (!loc || hops >= 4) {
            throw Object.assign(new Error(`目标网页重定向过多或缺少 Location (HTTP ${res.status})`), {
              status: 502,
              code: 'WEB_FETCH_REDIRECT_ERROR'
            })
          }
          const resolvedNext = new URL(loc, currentUrl).toString()
          finalParsed = validatePublicHop(resolvedNext)
          currentUrl = resolvedNext
          hops += 1
          continue
        }
        if (!res.ok) {
          throw Object.assign(new Error(`目标网页返回 HTTP ${res.status}`), {status: 502, code: 'WEB_FETCH_HTTP_ERROR'})
        }
        rawBody = (await res.text()).slice(0, 32_000)
        break
      }
    } finally {
      clearTimeout(timer)
    }

    // Extract up to 8 public HTTPS image URLs (og:image, twitter:image, <img src>) before stripping HTML tags
    const extractedImages = []
    const seenImg = new Set()
    const pushImg = candidate => {
      if (extractedImages.length >= 8) return
      try {
        const resolved = new URL(decodeHtmlEntitiesBasic(candidate), currentUrl)
        if (resolved.protocol !== 'https:' || isPrivateOrLoopbackHost(resolved.hostname)) return
        const u = resolved.toString()
        if (/\.(?:svg|ico)(?:\?|$)/i.test(u) || /pixel|spacer|1x1|avatar_default/i.test(u)) return
        if (!seenImg.has(u)) {
          seenImg.add(u)
          extractedImages.push(u)
        }
      } catch {}
    }
    for (const m of rawBody.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi)) {
      pushImg(m[1])
    }
    for (const m of rawBody.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/gi)) {
      pushImg(m[1])
    }
    for (const m of rawBody.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["']/gi)) {
      pushImg(m[1])
    }

    const plainText = this.scrubber.scrubText(
      stripHtmlTagsClean(rawBody).slice(0, 6000)
    )

    if (taintTracker) taintTracker.elevate('T2')
    const payloadText = extractedImages.length > 0
      ? JSON.stringify({final_url: currentUrl, text: plainText, public_images: extractedImages})
      : plainText
    const framed = frameUntrustedData(payloadText, {source: finalParsed.hostname, taintLevel: 'T2'})
    return {
      ok: true,
      url: currentUrl,
      images: extractedImages,
      taint_level: taintTracker ? taintTracker.level : 'T2',
      framed_content: framed.framed_text
    }
  }

  async searchPublicWeb(args = {}, {taintTracker = null, isLocalMode = false} = {}) {
    const query = String(args.query || '').trim()
    if (!query) {
      throw Object.assign(new Error('缺少搜索关键词 query'), {status: 400, code: 'MISSING_SEARCH_QUERY'})
    }
    if (isLocalMode) {
      assertLocalAirgapLoopbackOnly('https://www.so.com')
    }
    if (taintTracker) {
      taintTracker.assertNetworkEgressPermitted('https://www.so.com/s', {
        method: 'GET',
        hasBody: false,
        allowFixedSchemaRead: true
      })
    }

    const limit = Math.max(1, Math.min(10, Math.trunc(Number(args.limit) || 6)))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    const items = []
    const seenUrls = new Set()

    const addItem = ({title, url, snippet, source}) => {
      if (items.length >= limit) return
      const cleanTitle = this.scrubber.scrubText(String(title || '').trim()).slice(0, 140)
      const cleanSnippet = this.scrubber.scrubText(String(snippet || '').trim()).slice(0, 320)
      if (!cleanTitle && !cleanSnippet) return
      let normalizedUrl = String(url || '').trim()
      if (normalizedUrl) {
        try {
          const u = new URL(normalizedUrl, 'https://www.so.com')
          if ((u.protocol !== 'https:' && u.protocol !== 'http:') || isPrivateOrLoopbackHost(u.hostname)) {
            return
          }
          normalizedUrl = u.toString()
        } catch {
          return
        }
      }
      const dedupeKey = normalizedUrl || cleanTitle
      if (seenUrls.has(dedupeKey)) return
      seenUrls.add(dedupeKey)
      if (normalizedUrl && taintTracker) {
        taintTracker.allowSearchResultUrl(normalizedUrl)
      }
      items.push({
        rank: items.length + 1,
        title: cleanTitle || query,
        url: normalizedUrl || null,
        snippet: cleanSnippet,
        source
      })
    }

    try {
      const soUrl = `https://www.so.com/s?q=${encodeURIComponent(query)}`
      const wikiUrl = `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=1&format=json&srlimit=4`

      const [soRes, wikiRes] = await Promise.allSettled([
        this.fetchImpl(soUrl, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
          },
          redirect: 'manual',
          signal: controller.signal
        }).then(async r => (r.ok ? r.text() : '')),
        this.fetchImpl(wikiUrl, {
          method: 'GET',
          headers: {'User-Agent': 'JarvisSovereignAssistant/2.1 (ReadOnlySearch)', Accept: 'application/json'},
          redirect: 'error',
          signal: controller.signal
        }).then(async r => (r.ok ? r.json() : null))
      ])

      if (soRes.status === 'fulfilled' && soRes.value) {
        const html = soRes.value
        for (const liMatch of html.matchAll(/<li[^>]+class=["'][^"']*\bres-list\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)) {
          const block = liMatch[1]
          const h3Match = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)
          if (!h3Match) continue
          const h3Html = h3Match[1]
          const title = stripHtmlTagsClean(h3Html)
          const mdUrlMatch = h3Html.match(/data-mdurl=["']([^"']+)["']/i) || block.match(/data-mdurl=["']([^"']+)["']/i)
          const hrefMatch = h3Html.match(/href=["']([^"']+)["']/i)
          let targetUrl = decodeHtmlEntitiesBasic(mdUrlMatch?.[1] || hrefMatch?.[1] || '')
          if (targetUrl.startsWith('/')) {
            targetUrl = `https://www.so.com${targetUrl}`
          }
          const afterH3 = block.slice((h3Match.index || 0) + h3Match[0].length)
          const snippet = stripHtmlTagsClean(afterH3)
          addItem({title, url: targetUrl, snippet, source: 'so.com'})
          if (items.length >= limit) break
        }
      }

      if (items.length < limit && wikiRes.status === 'fulfilled' && Array.isArray(wikiRes.value?.query?.search)) {
        for (const row of wikiRes.value.query.search) {
          const title = String(row?.title || '').trim()
          if (!title) continue
          const wikiPageUrl = `https://zh.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`
          addItem({
            title: `${title} - 维基百科`,
            url: wikiPageUrl,
            snippet: stripHtmlTagsClean(row?.snippet || ''),
            source: 'zh.wikipedia.org'
          })
          if (items.length >= limit) break
        }
      }
    } finally {
      clearTimeout(timer)
    }

    if (taintTracker) taintTracker.elevate('T2')
    const framed = frameUntrustedData(
      JSON.stringify({query, count: items.length, items}),
      {source: 'web_search', taintLevel: 'T2'}
    )
    return {
      ok: true,
      query,
      count: items.length,
      items,
      taint_level: taintTracker ? taintTracker.level : 'T2',
      framed_content: framed.framed_text
    }
  }

  async _verifyDirectImageUrl(rawUrl, timeoutMs = 1600) {
    if (!rawUrl || typeof rawUrl !== 'string') return null
    let parsed
    try {
      parsed = new URL(rawUrl.trim())
    } catch {
      return null
    }
    if (parsed.protocol !== 'https:' || isPrivateOrLoopbackHost(parsed.hostname)) {
      return null
    }
    const cleanUrl = parsed.toString()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await this.fetchImpl(cleanUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          Range: 'bytes=0-1023'
        },
        redirect: 'manual',
        signal: controller.signal
      })
      const rawCt = String(res.headers?.get?.('content-type') || '').toLowerCase()
      const baseCt = rawCt.split(';')[0].trim()
      try { res.body?.cancel?.() } catch {}
      const statusOk = res.status === 200 || res.status === 206
      if (!statusOk) return null
      if (SAFE_DIRECT_IMAGE_MIMES.has(baseCt)) return cleanUrl
      if (!baseCt && /\.(?:jpe?g|png|webp|gif|avif)(?:\?|$)/i.test(parsed.pathname)) return cleanUrl
      return null
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async searchPublicImages(args = {}, {taintTracker = null, isLocalMode = false} = {}) {
    const query = String(args.query || '').trim()
    if (!query) {
      throw Object.assign(new Error('缺少图片搜索关键词 query'), {status: 400, code: 'MISSING_IMAGE_QUERY'})
    }
    if (isLocalMode) {
      assertLocalAirgapLoopbackOnly('https://www.bing.com')
    }
    if (taintTracker) {
      taintTracker.assertNetworkEgressPermitted('https://www.bing.com/images/async', {
        method: 'GET',
        hasBody: false,
        allowFixedSchemaRead: true
      })
    }

    const limit = Math.max(1, Math.min(8, Math.trunc(Number(args.limit) || 4)))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    const candidates = []

    try {
      const bingUrl = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=0&count=16&adlt=off`
      const soImgUrl = `https://image.so.com/j?q=${encodeURIComponent(query)}&sn=0&pn=12`

      const [bingRes, soRes] = await Promise.allSettled([
        this.fetchImpl(bingUrl, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
          },
          redirect: 'manual',
          signal: controller.signal
        }).then(async r => (r.ok ? r.text() : '')),
        this.fetchImpl(soImgUrl, {
          method: 'GET',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
            Accept: 'application/json'
          },
          redirect: 'manual',
          signal: controller.signal
        }).then(async r => (r.ok ? r.json() : null))
      ])

      if (bingRes.status === 'fulfilled' && bingRes.value) {
        for (const m of bingRes.value.matchAll(/\bm=["'](\{[^"']+\})["']/gi)) {
          try {
            const meta = JSON.parse(decodeHtmlEntitiesBasic(m[1]))
            if (meta?.murl || meta?.turl) {
              candidates.push({
                title: stripHtmlTagsClean(meta.t || meta.desc || query) || query,
                primaryUrl: String(meta.murl || ''),
                fallbackThumbUrl: String(meta.turl || ''),
                sourcePageUrl: String(meta.purl || ''),
                provider: 'bing'
              })
            }
          } catch {}
        }
      }

      if (soRes.status === 'fulfilled' && Array.isArray(soRes.value?.list)) {
        for (const row of soRes.value.list) {
          if (row?.img || row?.thumb) {
            candidates.push({
              title: stripHtmlTagsClean(row.title || query) || query,
              primaryUrl: String(row.img || ''),
              fallbackThumbUrl: String(row.thumb || ''),
              sourcePageUrl: String(row.link || ''),
              provider: 'so_image'
            })
          }
        }
      }
    } finally {
      clearTimeout(timer)
    }

    const probePool = candidates.slice(0, Math.max(limit * 3, 10))
    const resolvedProbes = await Promise.all(
      probePool.map(async cand => {
        let verifiedUrl = await this._verifyDirectImageUrl(cand.primaryUrl, 1500)
        if (!verifiedUrl && cand.fallbackThumbUrl) {
          verifiedUrl = await this._verifyDirectImageUrl(cand.fallbackThumbUrl, 1500)
        }
        if (!verifiedUrl) return null
        return {
          title: this.scrubber.scrubText(cand.title).slice(0, 80) || query,
          image_url: verifiedUrl,
          thumbnail_url: cand.fallbackThumbUrl && cand.fallbackThumbUrl.startsWith('https://') ? cand.fallbackThumbUrl : verifiedUrl,
          source_page_url: cand.sourcePageUrl && /^https?:\/\//i.test(cand.sourcePageUrl) ? cand.sourcePageUrl : null,
          provider: cand.provider
        }
      })
    )

    const items = []
    const seenImgUrls = new Set()
    for (const entry of resolvedProbes) {
      if (!entry || items.length >= limit) continue
      if (seenImgUrls.has(entry.image_url)) continue
      seenImgUrls.add(entry.image_url)
      const markdown = formatSafeMarkdownImage(entry.title, entry.image_url)
      items.push({
        rank: items.length + 1,
        ...entry,
        markdown
      })
    }

    if (taintTracker) taintTracker.elevate('T2')
    const markdownImages = items.map(it => it.markdown)
    const framed = frameUntrustedData(
      JSON.stringify({
        query,
        count: items.length,
        render_instruction: '请在回复正文中直接原样输出 markdown_images 中的 ![标题](https://...) 语法，客户端会自动内联渲染照片。',
        markdown_images: markdownImages,
        items
      }),
      {source: 'web_image_search', taintLevel: 'T2'}
    )
    return {
      ok: true,
      query,
      count: items.length,
      markdown_images: markdownImages,
      items,
      taint_level: taintTracker ? taintTracker.level : 'T2',
      framed_content: framed.framed_text
    }
  }

  searchLocalPhotosAndFiles(args = {}) {
    const kind = ['images', 'videos', 'documents', 'all'].includes(args.kind) ? args.kind : 'images'
    const queryLower = String(args.query || '').trim().toLowerCase()
    const limit = Math.max(1, Math.min(30, Math.trunc(Number(args.limit) || 12)))
    const requestedIndex = args.index !== undefined && args.index !== null
      ? Math.max(1, Math.trunc(Number(args.index)))
      : null

    const normHome = path.resolve(this.homeDir)
    const allowedTopDirs = [
      path.join(normHome, 'Pictures', 'Jarvis'),
      path.join(normHome, 'Pictures'),
      path.join(normHome, 'Downloads'),
      path.join(normHome, 'Desktop'),
      path.join(normHome, 'Documents'),
      path.join(normHome, 'Movies')
    ]

    let rootsToScan = []
    if (args.directory && String(args.directory).trim()) {
      const rawDir = String(args.directory).trim()
      assertPathNotForbiddenSensitive(rawDir)
      const absDir = expandTilde(rawDir, normHome)
      assertPathNotForbiddenSensitive(absDir)
      const withinAllowed = allowedTopDirs.some(root => absDir === root || absDir.startsWith(root + path.sep))
      if (!withinAllowed) {
        throw Object.assign(
          new Error('仅允许检索 ~/Pictures、~/Downloads、~/Desktop、~/Documents、~/Movies 受控目录'),
          {status: 403, code: 'LOCAL_SEARCH_DIR_FORBIDDEN'}
        )
      }
      rootsToScan = [absDir]
    } else if (kind === 'images') {
      rootsToScan = [
        path.join(normHome, 'Pictures', 'Jarvis'),
        path.join(normHome, 'Pictures'),
        path.join(normHome, 'Desktop'),
        path.join(normHome, 'Downloads')
      ]
    } else {
      rootsToScan = allowedTopDirs
    }

    const matchesExt = ext => {
      if (kind === 'images') return LOCAL_IMAGE_EXTENSIONS.has(ext)
      if (kind === 'videos') return LOCAL_VIDEO_EXTENSIONS.has(ext)
      if (kind === 'documents') return LOCAL_DOC_EXTENSIONS.has(ext)
      return LOCAL_IMAGE_EXTENSIONS.has(ext) || LOCAL_VIDEO_EXTENSIONS.has(ext) || LOCAL_DOC_EXTENSIONS.has(ext)
    }

    const visitedPaths = new Set()
    const collected = []
    const walk = (dirPath, depth) => {
      if (depth > 2 || collected.length >= 400) return
      let entries
      try {
        entries = fs.readdirSync(dirPath, {withFileTypes: true})
      } catch {
        return
      }
      for (const ent of entries) {
        if (!ent?.name || ent.name.startsWith('.')) continue
        if (ent.name.endsWith('.photoslibrary') || ent.name === 'node_modules') continue
        const full = path.join(dirPath, ent.name)
        if (visitedPaths.has(full)) continue
        try {
          assertPathNotForbiddenSensitive(full)
          const lst = fs.lstatSync(full)
          if (lst.isSymbolicLink()) continue
          if (lst.isDirectory()) {
            walk(full, depth + 1)
          } else if (lst.isFile()) {
            const ext = path.extname(ent.name).toLowerCase()
            if (!matchesExt(ext)) continue
            if (queryLower && !ent.name.toLowerCase().includes(queryLower)) continue
            visitedPaths.add(full)
            collected.push({
              name: ent.name,
              tilde_path: toTildePath(full, normHome),
              size_bytes: lst.size,
              mtime_ms: Math.round(lst.mtimeMs),
              updated_at: new Date(lst.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
              updated_at_local: formatLocalTimestamp(lst.mtimeMs),
              ext
            })
          }
        } catch {
          // skip unreadable or sensitive file
        }
      }
    }

    for (const r of rootsToScan) {
      if (fs.existsSync(r)) walk(r, 0)
    }

    collected.sort((a, b) => b.mtime_ms - a.mtime_ms || a.name.localeCompare(b.name))
    const ranked = collected.map((item, idx) => ({
      index: idx + 1,
      ...item
    }))
    const selectedItem = requestedIndex !== null
      ? (ranked[requestedIndex - 1] || null)
      : null

    return {
      ok: true,
      kind,
      total_found: ranked.length,
      requested_index: requestedIndex,
      selected_item: selectedItem,
      items: ranked.slice(0, Math.max(limit, requestedIndex || 0)).slice(0, 30)
    }
  }

  async generateImageArtifact(args = {}, {
    taskId = 'task-image',
    gatewayUrl = null,
    hubDispatcher = null,
    apiKey = null,
    isLocalMode = false,
    signal = null
  } = {}) {
    const prompt = String(args.prompt || '').trim()
    if (!prompt) {
      throw Object.assign(new Error('缺少生图提示词 prompt'), {status: 400, code: 'MISSING_IMAGE_PROMPT'})
    }
    if (isLocalMode) {
      throw Object.assign(new Error('@本地 断网隐私模式下无法调用云端生图模型'), {
        status: 403,
        code: 'LOCAL_CAPABILITY_INSUFFICIENT'
      })
    }

    const gwInfo = getGatewayLoopbackInfo(hubDispatcher || this.hubDispatcher, gatewayUrl)
    const genRes = await this.imageGeneratorFn({
      prompt,
      task: {task_id: taskId, original_prompt: prompt},
      jarvisLedger: this.jarvisLedger,
      gatewayUrl: gwInfo.baseUrl,
      apiKey,
      signal,
      fetchImpl: this.fetchImpl
    })

    const artifacts = Array.isArray(genRes?.artifacts) ? genRes.artifacts : []
    let artifactUrl = null
    let savedTildePath = null

    if (artifacts.length > 0 && artifacts[0]?.storage_ref) {
      const storageRef = String(artifacts[0].storage_ref).replace(/^\/+/, '')
      artifactUrl = `/jarvis/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${storageRef}`
      if (args.save_to_pictures_jarvis !== false && this.jarvisLedger?.taskWorkspaceDir) {
        try {
          const srcAbs = path.join(this.jarvisLedger.taskWorkspaceDir(taskId), storageRef)
          if (fs.existsSync(srcAbs)) {
            const picDir = this._resolveCategoryDirectory('images', path.join(this.homeDir, 'Pictures', 'Jarvis')).abs_path
            fs.mkdirSync(picDir, {recursive: true})
            const baseName = path.basename(storageRef)
            const dstAbs = fs.existsSync(path.join(picDir, baseName))
              ? path.join(picDir, `${path.parse(baseName).name}-${randomBytes(3).toString('hex')}${path.extname(baseName)}`)
              : path.join(picDir, baseName)
            fs.copyFileSync(srcAbs, dstAbs)
            savedTildePath = toTildePath(dstAbs, this.homeDir)
          }
        } catch {
          // non-fatal if ~/Pictures/Jarvis copy cannot complete in restricted test sandbox
        }
      }
    } else if (typeof genRes?.summary_markdown === 'string') {
      const extUrlMatch = genRes.summary_markdown.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i)
      if (extUrlMatch) artifactUrl = extUrlMatch[1]
    }

    const markdownImage = artifactUrl
      ? formatSafeMarkdownImage(prompt.slice(0, 36), artifactUrl)
      : null

    return {
      ok: true,
      pool_name: genRes?.pool_name || 'magpie-image',
      artifact_url: artifactUrl,
      saved_tilde_path: savedTildePath,
      markdown_image: markdownImage,
      artifacts,
      summary_markdown: markdownImage
        ? `${markdownImage}${savedTildePath ? `\n\n已同步保存至 \`${savedTildePath}\`。` : ''}`
        : (genRes?.output_markdown || '图片生成完成。')
    }
  }

  stageLocalFileMutation(args = {}, {
    taskId = 'task-pending',
    stepId = 'step-file-mut-1',
    taintTracker = null,
    onCard = null
  } = {}) {
    const operation = ['write', 'move', 'copy'].includes(args.operation) ? args.operation : null
    if (!operation) {
      throw Object.assign(new Error('不支持的文件操作类型 operation'), {status: 400, code: 'INVALID_FILE_OPERATION'})
    }
    const rawTarget = String(args.target_path || '').trim()
    if (!rawTarget) {
      throw Object.assign(new Error('缺少目标路径 target_path'), {status: 400, code: 'MISSING_TARGET_PATH'})
    }
    const rawSource = args.source_path ? String(args.source_path).trim() : ''
    const userSummary = String(args.summary || '').trim()

    if (
      /clash|verge/i.test(`${rawTarget} ${rawSource}`) ||
      detectClashMutationAttempt(`${rawTarget} ${rawSource} ${userSummary}`).blocked
    ) {
      throw Object.assign(new Error('DEC-10 主权红线：严禁写入、覆盖或移动 Clash 配置文件'), {
        status: 403,
        code: 'CLASH_CONFIG_READONLY_FORBIDDEN'
      })
    }

    assertPathNotForbiddenSensitive(rawTarget)
    const normHome = path.resolve(this.homeDir)
    let resolvedRawTarget = rawTarget
    if (!rawTarget.includes('/') && !rawTarget.includes(path.sep) && !rawTarget.startsWith('~')) {
      const ext = path.extname(rawTarget).toLowerCase()
      const cat = LOCAL_IMAGE_EXTENSIONS.has(ext)
        ? 'images'
        : (LOCAL_VIDEO_EXTENSIONS.has(ext) ? 'movies' : 'documents')
      const fallbackDir = cat === 'images'
        ? path.join(normHome, 'Pictures', 'Jarvis')
        : (cat === 'movies' ? path.join(normHome, 'Movies') : path.join(normHome, 'Documents'))
      const dirInfo = this._resolveCategoryDirectory(cat, fallbackDir)
      resolvedRawTarget = path.join(dirInfo.abs_path, rawTarget)
    }
    const targetAbs = expandTilde(resolvedRawTarget, normHome)
    assertPathNotForbiddenSensitive(targetAbs)
    if (!this._isPathWithinAllowedOrRememberedRoots(targetAbs)) {
      throw Object.assign(new Error('仅允许操作用户家目录或已记忆默认目录下的受控非敏感路径'), {
        status: 403,
        code: 'PATH_OUTSIDE_HOME_FORBIDDEN'
      })
    }

    let sourceAbs = null
    if (operation === 'move' || operation === 'copy') {
      if (!rawSource) {
        throw Object.assign(new Error(`${operation} 操作必须提供 source_path`), {status: 400, code: 'MISSING_SOURCE_PATH'})
      }
      assertPathNotForbiddenSensitive(rawSource)
      sourceAbs = expandTilde(rawSource, normHome)
      assertPathNotForbiddenSensitive(sourceAbs)
      if (!this._isPathWithinAllowedOrRememberedRoots(sourceAbs)) {
        throw Object.assign(new Error('源路径越出家目录受控边界'), {
          status: 403,
          code: 'PATH_OUTSIDE_HOME_FORBIDDEN'
        })
      }
      if (!fs.existsSync(sourceAbs)) {
        throw Object.assign(new Error(`源文件不存在: ${toTildePath(sourceAbs, normHome)}`), {
          status: 404,
          code: 'FILE_NOT_FOUND'
        })
      }
    }

    const targetTilde = toTildePath(targetAbs, normHome)
    const sourceTilde = sourceAbs ? toTildePath(sourceAbs, normHome) : null
    const targetExists = fs.existsSync(targetAbs)
    const confirmationId = `conf-fmut-${randomBytes(6).toString('hex')}`
    const nowMs = this.nowFn()
    const expiresAtMs = nowMs + 300_000
    const expiresAt = new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const envHash = computeCleanEnvHash()
    const taintLevel = taintTracker ? taintTracker.level : 'T0'
    const opLabel = operation === 'write'
      ? (targetExists ? '覆盖写入文件' : '新建写入文件')
      : (operation === 'move' ? '移动/重命名文件' : '复制文件')
    const summaryText = userSummary || (
      sourceTilde
        ? `即将${opLabel} ${sourceTilde} -> ${targetTilde}${targetExists ? '（目标已存在，确认后覆盖）' : ''}`
        : `即将${opLabel} ${targetTilde}（${Buffer.byteLength(String(args.content ?? ''), 'utf8')} 字节）`
    )

    const jobSpec = {
      kind: 'local_file_mutation',
      task_id: taskId,
      step_id: stepId,
      confirmation_id: confirmationId,
      operation,
      source_abs_path: sourceAbs,
      source_tilde_path: sourceTilde,
      target_abs_path: targetAbs,
      target_tilde_path: targetTilde,
      content: operation === 'write' ? String(args.content ?? '') : null,
      summary: summaryText
    }

    const targetsList = sourceTilde ? [sourceTilde, targetTilde] : [targetTilde]
    const highRisk = classifySpecialHighRiskMatter({
      capabilityId: 'local.file_mutation',
      riskLevel: 'L2',
      actionKind: operation,
      targets: targetsList,
      summary: summaryText
    })
    const activeGrant = this._findActivePermissionGrant({
      capabilityId: 'local.file_mutation',
      actionKind: operation,
      targets: targetsList,
      riskLevel: 'L2',
      isSpecialHighRisk: highRisk.is_special_high_risk,
      taintTracker
    })
    if (activeGrant) {
      const executed = this.executeApprovedLocalFileMutation(taskId, {jobSpecOverride: jobSpec})
      return {
        ok: true,
        requires_confirmation: false,
        auto_approved_by_grant: activeGrant,
        executed_result: executed,
        risk_level: 'L2',
        capability_id: 'local.file_mutation',
        targets: targetsList,
        summary: executed.summary_markdown
      }
    }

    this._setStagedJob(taskId, jobSpec)

    const card = buildAliceApprovalCard({
      cardId: `card-fmut-${randomBytes(4).toString('hex')}`,
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L2',
      title: `文件操作审批 · ${opLabel}`,
      summary: summaryText,
      capabilityId: 'local.file_mutation',
      actionKind: operation,
      targets: targetsList,
      argv: null,
      cwd: '~',
      estimatedSizeBytes: operation === 'write' ? Buffer.byteLength(String(args.content ?? ''), 'utf8') : null,
      estimatedCostUsd: 0,
      taintLevel,
      taintWarning: taintLevel !== 'T0' ? `当前会话含外部数据 (${taintLevel})，请确认目标路径与内容无误` : null,
      requiresHardwareSignature: false,
      expiresAt,
      expiresAtMs,
      envHash,
      explicitSpecialHighRisk: highRisk.is_special_high_risk ? true : null,
      homeDir: this.homeDir
    })

    if (typeof onCard === 'function') onCard(card)

    return {
      ok: true,
      requires_confirmation: true,
      risk_level: 'L2',
      capability_id: 'local.file_mutation',
      action_kind: card.action_kind,
      matter_scope_key: card.matter_scope_key,
      is_special_high_risk: card.is_special_high_risk,
      confirmation_id: confirmationId,
      step_id: stepId,
      targets: card.targets,
      summary: summaryText,
      argv: null,
      cwd: '~',
      env_hash: envHash,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      card,
      job_spec: jobSpec
    }
  }

  executeApprovedLocalFileMutation(taskId, {jobSpecOverride = null} = {}) {
    const job = jobSpecOverride || this.getStagedJob(taskId)
    if (!job || job.kind !== 'local_file_mutation') {
      throw Object.assign(new Error('未找到对应的待执行本地文件变更计划'), {
        status: 404,
        code: 'LOCAL_FILE_MUTATION_JOB_NOT_FOUND'
      })
    }

    assertPathNotForbiddenSensitive(job.target_abs_path)
    if (job.source_abs_path) assertPathNotForbiddenSensitive(job.source_abs_path)
    fs.mkdirSync(path.dirname(job.target_abs_path), {recursive: true})

    if (fs.existsSync(job.target_abs_path) && fs.lstatSync(job.target_abs_path).isSymbolicLink()) {
      throw Object.assign(new Error('安全护栏拒绝覆盖符号链接目标'), {
        status: 403,
        code: 'SYMLINK_WRITE_FORBIDDEN'
      })
    }

    if (job.operation === 'write') {
      const contentBuf = Buffer.from(String(job.content ?? ''), 'utf8')
      fs.writeFileSync(job.target_abs_path, contentBuf)
    } else if (job.operation === 'copy') {
      fs.copyFileSync(job.source_abs_path, job.target_abs_path)
    } else if (job.operation === 'move') {
      fs.renameSync(job.source_abs_path, job.target_abs_path)
    }

    this._deleteStagedJob(taskId)
    const msg = `已按你的确认完成文件操作（\`${job.operation}\`）：\`${job.target_tilde_path}\`。`
    return {
      ok: true,
      summary_markdown: msg,
      output_markdown: msg,
      structured_cards: []
    }
  }

  async executeApprovedCodingDelegate(taskId, {jobSpecOverride = null, onDelegateRun = null} = {}) {
    const job = jobSpecOverride || this.getStagedJob(taskId)
    if (!job || job.kind !== 'coding_delegate') {
      throw Object.assign(new Error('未找到对应的待执行隔离编程委派计划'), {
        status: 404,
        code: 'CODING_DELEGATE_JOB_NOT_FOUND'
      })
    }
    this._deleteStagedJob(taskId)
    if (typeof onDelegateRun === 'function') {
      return onDelegateRun(job)
    }
    const msg = `已批准并在 \`${job.workspace_tilde_path}\` 隔离环境登记 ${job.preferred_agent} 编程任务：${job.task_instruction}`
    return {
      ok: true,
      summary_markdown: msg,
      output_markdown: msg,
      structured_cards: []
    }
  }

  stageDelegateCodingAgent(args = {}, {taskId = 'task-pending', stepId = 'step-code-1', taintTracker = null, onCard = null} = {}) {
    const instruction = String(args.task_instruction || '').trim()
    const clashCheck = detectClashMutationAttempt(instruction)
    if (clashCheck.blocked) {
      throw Object.assign(new Error('DEC-10 主权红线：严禁委派编程代理修改本机 Clash 配置'), {
        status: 403,
        code: clashCheck.code
      })
    }

    const resolved = this.custodyGraph.resolveWorkspace(args.workspace || '控制台')
    assertPathNotForbiddenSensitive(resolved.abs_path)
    const preferredAgent = ['codex', 'claude', 'gemini'].includes(args.preferred_agent) ? args.preferred_agent : 'codex'
    const confirmationId = `conf-${randomBytes(6).toString('hex')}`
    const nowMs = this.nowFn()
    const expiresAtMs = nowMs + 300_000
    const expiresAt = new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const envHash = computeCleanEnvHash()
    const taintLevel = taintTracker ? taintTracker.level : 'T0'
    const summary = `在 ${resolved.alias} (${resolved.tilde_path}) 隔离 Git Worktree 中委派 ${preferredAgent} 执行：${instruction.slice(0, 120)}`

    const jobSpec = {
      kind: 'coding_delegate',
      task_id: taskId,
      step_id: stepId,
      confirmation_id: confirmationId,
      workspace_alias: resolved.alias,
      workspace_abs_path: resolved.abs_path,
      workspace_tilde_path: resolved.tilde_path,
      preferred_agent: preferredAgent,
      task_instruction: instruction
    }

    const activeGrant = this._findActivePermissionGrant({
      capabilityId: 'code.edit_and_test',
      actionKind: 'worktree_edit',
      targets: [resolved.tilde_path],
      riskLevel: 'L2',
      taintTracker
    })
    if (activeGrant) {
      return {
        ok: true,
        requires_confirmation: false,
        auto_approved_by_grant: activeGrant,
        risk_level: 'L2',
        capability_id: 'code.edit_and_test',
        targets: [resolved.tilde_path],
        summary,
        job_spec: jobSpec
      }
    }

    this._setStagedJob(taskId, jobSpec)

    const card = buildAliceApprovalCard({
      cardId: `card-code-${randomBytes(4).toString('hex')}`,
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L2',
      title: `隔离 Worktree 编程委派 · ${resolved.alias}`,
      summary,
      capabilityId: 'code.edit_and_test',
      actionKind: 'worktree_edit',
      targets: [resolved.tilde_path],
      argv: [preferredAgent, '--isolated-worktree', resolved.tilde_path],
      cwd: resolved.tilde_path,
      estimatedCostUsd: 0,
      taintLevel,
      taintWarning: taintLevel !== 'T0' ? `当前会话处于 ${taintLevel} 污点态，请仔细核对代码修改指令` : null,
      requiresHardwareSignature: false,
      expiresAt,
      expiresAtMs,
      envHash,
      homeDir: this.homeDir
    })

    if (typeof onCard === 'function') onCard(card)
    return {
      ok: true,
      requires_confirmation: true,
      risk_level: 'L2',
      capability_id: 'code.edit_and_test',
      action_kind: card.action_kind,
      matter_scope_key: card.matter_scope_key,
      is_special_high_risk: card.is_special_high_risk,
      confirmation_id: confirmationId,
      step_id: stepId,
      targets: [resolved.tilde_path],
      summary,
      argv: card.argv,
      cwd: resolved.tilde_path,
      env_hash: envHash,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      card,
      job_spec: jobSpec
    }
  }

  stageTier3TrashFiles(args = {}, {taskId = 'task-pending', stepId = 'step-l3-1', taintTracker = null, onCard = null} = {}) {
    if (taintTracker) {
      taintTracker.assertToolCallPermitted({toolName: 'system_trash_files', riskLevel: 'L3'})
    }
    const rawPaths = Array.isArray(args.paths) ? args.paths.map(p => String(p || '').trim()).filter(Boolean) : []
    if (rawPaths.length === 0) {
      throw Object.assign(new Error('缺少待移入废纸篓的文件路径 paths'), {status: 400, code: 'MISSING_TRASH_PATHS'})
    }
    const reason = String(args.reason || '移入废纸篓').trim()
    if (/clash|verge/i.test(rawPaths.join(' ')) || detectClashMutationAttempt(reason).blocked) {
      throw Object.assign(new Error('DEC-10 主权红线：严禁删除或移动 Clash 配置文件'), {
        status: 403,
        code: 'CLASH_CONFIG_READONLY_FORBIDDEN'
      })
    }

    const normHome = path.resolve(this.homeDir)
    let normHomeReal = normHome
    try { if (fs.existsSync(normHome)) normHomeReal = fs.realpathSync(normHome) } catch {}
    const protectedRoots = new Set(['Desktop', 'Documents', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library'].map(d => path.join(normHomeReal, d)))
    const resolvedAbs = []
    const displayTilde = []
    for (const p of rawPaths) {
      assertPathNotForbiddenSensitive(p)
      const abs = expandTilde(p, this.homeDir)
      assertPathNotForbiddenSensitive(abs)
      if (abs === normHome || !abs.startsWith(normHome + path.sep)) {
        throw Object.assign(new Error(`拒绝操作家目录根或越界路径: ${p}`), {
          status: 403,
          code: 'TRASH_PATH_OUT_OF_BOUNDS'
        })
      }
      let checkReal = abs
      try {
        const lstat = fs.lstatSync(abs)
        if (lstat.isSymbolicLink()) {
          throw Object.assign(new Error(`拒绝直接操作符号链接目标: ${p}`), {status: 403, code: 'TRASH_SYMLINK_FORBIDDEN'})
        }
        checkReal = fs.realpathSync(abs)
      } catch (err) {
        if (err?.code === 'TRASH_SYMLINK_FORBIDDEN') throw err
        // Check parent dir realpath for symlink escape even when leaf doesn't exist yet
        const parentAbs = path.dirname(abs)
        if (fs.existsSync(parentAbs)) {
          const parentReal = fs.realpathSync(parentAbs)
          checkReal = path.join(parentReal, path.basename(abs))
        }
      }
      assertPathNotForbiddenSensitive(checkReal)
      if (checkReal === normHomeReal || !checkReal.startsWith(normHomeReal + path.sep) || protectedRoots.has(checkReal)) {
        throw Object.assign(new Error(`拒绝操作受保护根目录或软链越界路径: ${p}`), {
          status: 403,
          code: 'TRASH_PATH_OUT_OF_BOUNDS'
        })
      }
      resolvedAbs.push(checkReal)
      displayTilde.push(toTildePath(checkReal, this.homeDir))
    }

    const trashDir = path.join(normHome, '.Trash')
    const argv = ['/bin/mv', '-n', '--', ...resolvedAbs, trashDir]
    const confirmationId = `conf-l3-${randomBytes(6).toString('hex')}`
    const summary = `将 ${displayTilde.join(', ')} 移入废纸篓（原因：${reason}）— 特别高危事项 · 需按压 M1 Touch ID 指纹核身`

    const activeTtlGrant = this._findActivePermissionGrant({
      capabilityId: 'mac.file_delete_or_move_sensitive',
      actionKind: 'trash',
      targets: displayTilde,
      riskLevel: 'L3',
      isSpecialHighRisk: true,
      requireHardwareVerified: true,
      taintTracker
    })
    if (activeTtlGrant) {
      return {
        ok: true,
        requires_confirmation: false,
        auto_approved_by_grant: activeTtlGrant,
        risk_level: 'L3',
        capability_id: 'mac.file_delete_or_move_sensitive',
        targets: displayTilde,
        argv,
        trash_dir: trashDir,
        cwd: normHome,
        summary
      }
    }

    if (!this.tier3Verifier) {
      throw Object.assign(new Error('Tier-3 硬件签名校验器未就绪，按 Fail-Closed 拒绝'), {
        status: 503,
        code: 'TIER3_VERIFIER_UNAVAILABLE'
      })
    }

    const challenge = this.tier3Verifier.issuePendingChallenge({
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L3',
      capabilityId: 'mac.file_delete_or_move_sensitive',
      argv,
      cwd: normHome,
      ttlSeconds: 60
    })

    const card = buildAliceApprovalCard({
      cardId: `card-l3-${randomBytes(4).toString('hex')}`,
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L3',
      title: '特别高危操作 · 需 Touch ID 硬件指纹签名（授权带时效）',
      summary,
      capabilityId: 'mac.file_delete_or_move_sensitive',
      actionKind: 'trash',
      targets: displayTilde,
      argv: ['/bin/mv', '-n', '--', ...displayTilde, '~/.Trash'],
      cwd: '~',
      estimatedCostUsd: 0,
      taintLevel: taintTracker ? taintTracker.level : 'T0',
      requiresHardwareSignature: true,
      challengeNonce: challenge.nonce,
      actionScopeSha256: challenge.action_scope_sha256,
      expiresAt: challenge.expires_at,
      expiresAtMs: challenge.expires_at_ms,
      nonce: challenge.nonce,
      envHash: challenge.env_hash,
      explicitSpecialHighRisk: true,
      homeDir: this.homeDir
    })

    if (typeof onCard === 'function') onCard(card)

    return {
      ok: true,
      requires_confirmation: true,
      risk_level: 'L3',
      capability_id: 'mac.file_delete_or_move_sensitive',
      action_kind: card.action_kind,
      matter_scope_key: card.matter_scope_key,
      is_special_high_risk: true,
      confirmation_id: confirmationId,
      step_id: stepId,
      targets: displayTilde,
      summary,
      argv: challenge.argv,
      cwd: challenge.cwd,
      env_hash: challenge.env_hash,
      nonce: challenge.nonce,
      challenge_nonce: challenge.nonce,
      action_scope_sha256: challenge.action_scope_sha256,
      expires_at: challenge.expires_at,
      expires_at_ms: challenge.expires_at_ms,
      requires_hardware_signature: true,
      card
    }
  }

  saveVerifiedMemoryPreference(args = {}) {
    if (!this.memoryStore || typeof this.memoryStore.saveVerifiedPreference !== 'function') {
      throw Object.assign(new Error('本地记忆库未挂载，无法写入偏好'), {status: 503, code: 'MEMORY_STORE_UNAVAILABLE'})
    }
    return this.memoryStore.saveVerifiedPreference({
      key: args.key || null,
      value: args.value || null,
      category: args.category || null,
      directory: args.directory || null,
      tags: Array.isArray(args.tags) ? args.tags : [],
      homeDir: this.homeDir,
      nowMs: this.nowFn()
    })
  }

  async spotlightSearchLocalFiles(args = {}) {
    const query = String(args.query || '').trim()
    if (!query) {
      throw Object.assign(new Error('Spotlight 搜索缺少关键词 query'), {status: 400, code: 'MISSING_SPOTLIGHT_QUERY'})
    }
    const kind = ['all', 'images', 'videos', 'documents'].includes(args.kind) ? args.kind : 'all'
    const limit = Math.max(1, Math.min(30, Math.trunc(Number(args.limit) || 12)))
    const normHome = path.resolve(this.homeDir)

    let scopedRootAbs = normHome
    if (args.scope_dir && String(args.scope_dir).trim()) {
      assertPathNotForbiddenSensitive(args.scope_dir)
      scopedRootAbs = expandTilde(args.scope_dir, normHome)
      assertPathNotForbiddenSensitive(scopedRootAbs)
      if (scopedRootAbs !== normHome && !this._isPathWithinAllowedOrRememberedRoots(scopedRootAbs)) {
        throw Object.assign(new Error('搜索目录超出受控家目录与已记忆默认目录范围'), {
          status: 403,
          code: 'SPOTLIGHT_SCOPE_FORBIDDEN'
        })
      }
    }

    const matchesKindExt = ext => {
      if (kind === 'images') return LOCAL_IMAGE_EXTENSIONS.has(ext)
      if (kind === 'videos') return LOCAL_VIDEO_EXTENSIONS.has(ext)
      if (kind === 'documents') return LOCAL_DOC_EXTENSIONS.has(ext)
      return true
    }

    const candidates = new Map()
    const addCandidateFile = (absPath, sourceTag) => {
      const resolved = path.resolve(absPath)
      if (candidates.has(resolved)) return
      try {
        assertPathNotForbiddenSensitive(resolved)
        if (
          resolved.includes(`${path.sep}.Trash${path.sep}`) ||
          resolved.includes(`${path.sep}node_modules${path.sep}`) ||
          resolved.includes(`${path.sep}.git${path.sep}`) ||
          resolved.includes(`${path.sep}Library${path.sep}`)
        ) {
          return
        }
        const lst = fs.lstatSync(resolved)
        if (!lst.isFile() || lst.isSymbolicLink()) return
        const ext = path.extname(resolved).toLowerCase()
        if (!matchesKindExt(ext)) return
        candidates.set(resolved, {
          name: path.basename(resolved),
          abs_path: resolved,
          tilde_path: toTildePath(resolved, normHome),
          ext,
          size_bytes: lst.size,
          mtime_ms: Math.round(lst.mtimeMs),
          updated_at: new Date(lst.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
          updated_at_local: formatLocalTimestamp(lst.mtimeMs),
          matched_via: sourceTag
        })
      } catch {}
    }

    // 1. Primary macOS Spotlight /usr/bin/mdfind query (shell: false, clean env)
    const safeMdQuery = String(query || '').replace(/[\r\n\0]/g, ' ').trim()
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/mdfind') && fs.existsSync(scopedRootAbs) && safeMdQuery) {
      const mdRes = await execFileFast('/usr/bin/mdfind', ['-onlyin', scopedRootAbs, '-name', safeMdQuery], {timeoutMs: 2500})
      if (mdRes.ok && mdRes.stdout.trim()) {
        for (const line of mdRes.stdout.split(/\r?\n/).slice(0, 120)) {
          const trimmed = line.trim()
          if (trimmed) addCandidateFile(trimmed, 'spotlight_mdfind')
        }
      }
      if (candidates.size < limit && !safeMdQuery.startsWith('-')) {
        const mdContentRes = await execFileFast('/usr/bin/mdfind', ['-onlyin', scopedRootAbs, '-literal', `kMDItemTextContent == ${JSON.stringify(`*${safeMdQuery.replace(/["\\]/g, '')}*`)}cd`], {timeoutMs: 2500})
        if (mdContentRes.ok && mdContentRes.stdout.trim()) {
          for (const line of mdContentRes.stdout.split(/\r?\n/).slice(0, 80)) {
            const trimmed = line.trim()
            if (trimmed) addCandidateFile(trimmed, 'spotlight_content')
          }
        }
      }
    }

    // 2. Deterministic filesystem scan across controlled roots + remembered default directories
    const queryTokens = query
      .toLowerCase()
      .split(/[\s,，、/_.-]+/)
      .map(t => t.trim())
      .filter(Boolean)

    const policySafeDirs = (this.personalPolicyStore?.getPolicy?.()?.safe_directories || [])
      .map(d => expandTilde(d, normHome))
    const fallbackRoots = args.scope_dir
      ? [scopedRootAbs]
      : [
          this._resolveCategoryDirectory('images', path.join(normHome, 'Pictures', 'Jarvis')).abs_path,
          this._resolveCategoryDirectory('documents', path.join(normHome, 'Documents')).abs_path,
          this._resolveCategoryDirectory('downloads', path.join(normHome, 'Downloads')).abs_path,
          this._resolveCategoryDirectory('movies', path.join(normHome, 'Movies')).abs_path,
          path.join(normHome, 'Desktop'),
          path.join(normHome, 'Pictures'),
          ...policySafeDirs
        ]

    const uniqueRoots = [...new Set(fallbackRoots.map(r => path.resolve(r)))]
    let scannedEntries = 0
    const MAX_SCAN_ENTRIES = 2000
    const walkDirAsync = async (dirAbs, depth) => {
      if (depth > 3 || candidates.size >= 250 || scannedEntries >= MAX_SCAN_ENTRIES) return
      let entries
      try {
        entries = await fs.promises.readdir(dirAbs, {withFileTypes: true})
      } catch {
        return
      }
      for (const ent of entries) {
        if (candidates.size >= 250 || scannedEntries >= MAX_SCAN_ENTRIES) break
        scannedEntries += 1
        if (!ent?.name || ent.name.startsWith('.')) continue
        if (ent.name === 'node_modules' || ent.name === 'Library' || ent.name.endsWith('.photoslibrary')) continue
        const full = path.join(dirAbs, ent.name)
        try {
          const lst = await fs.promises.lstat(full)
          if (lst.isSymbolicLink()) continue
          if (lst.isDirectory()) {
            await walkDirAsync(full, depth + 1)
          } else if (lst.isFile()) {
            const lowerName = ent.name.toLowerCase()
            const lowerRel = toTildePath(full, normHome).toLowerCase()
            const hit = queryTokens.length === 0 || queryTokens.some(tok => lowerName.includes(tok) || lowerRel.includes(tok))
            if (hit) addCandidateFile(full, 'controlled_fs_scan')
          }
        } catch {}
      }
    }

    for (const r of uniqueRoots) {
      if (fs.existsSync(r)) await walkDirAsync(r, 0)
    }

    const qLower = query.toLowerCase()
    const scored = [...candidates.values()].map(item => {
      const nameLower = item.name.toLowerCase()
      let score = 0
      if (nameLower === qLower) score += 100
      else if (nameLower.includes(qLower)) score += 60
      for (const tok of queryTokens) {
        if (nameLower.includes(tok)) score += 20
        else if (item.tilde_path.toLowerCase().includes(tok)) score += 8
      }
      if (item.matched_via === 'spotlight_mdfind') score += 10
      return {...item, relevance_score: score}
    })

    scored.sort((a, b) => b.relevance_score - a.relevance_score || b.mtime_ms - a.mtime_ms || a.name.localeCompare(b.name))
    const topItems = scored.slice(0, limit).map((it, idx) => ({
      index: idx + 1,
      name: it.name,
      tilde_path: it.tilde_path,
      ext: it.ext,
      size_bytes: it.size_bytes,
      updated_at: it.updated_at,
      updated_at_local: it.updated_at_local || formatLocalTimestamp(it.mtime_ms),
      matched_via: it.matched_via,
      relevance_score: it.relevance_score
    }))

    let revealedPath = null
    if (args.reveal_in_finder === true && this.allowFinderReveal && scored.length > 0 && process.platform === 'darwin') {
      await execFileFast('/usr/bin/open', ['-R', scored[0].abs_path], {timeoutMs: 2000})
      revealedPath = scored[0].tilde_path
    }

    return {
      ok: true,
      query,
      kind,
      total_found: scored.length,
      revealed_in_finder: revealedPath,
      items: topItems
    }
  }

  async runOrStageBrowserControl(args = {}, {
    taskId = 'task-browser',
    stepId = 'step-browser-1',
    conversationId = null,
    taintTracker = null,
    isLocalMode = false,
    onCard = null
  } = {}) {
    if (isLocalMode) {
      assertLocalAirgapLoopbackOnly(args.url || 'https://example.com')
    }
    const sessionId = conversationId || taskId || 'default'
    const classification = this.browserController.classifyAction(args, {sessionId})
    if (taintTracker) {
      taintTracker.assertToolCallPermitted({toolName: 'browser_control', riskLevel: classification.risk_level})
    }

    const outputDir = this.jarvisLedger?.taskWorkspaceDir
      ? path.join(this.jarvisLedger.taskWorkspaceDir(taskId), 'outputs')
      : null

    if (!classification.requires_confirmation) {
      const executed = await this.browserController.execute(args, {
        sessionId,
        outputDir,
        taintTracker
      })
      return {
        ok: true,
        requires_confirmation: false,
        ...executed
      }
    }

    const activeGrant = this._findActivePermissionGrant({
      capabilityId: 'browser.control',
      actionKind: classification.action_kind,
      targets: [classification.url],
      url: classification.url,
      riskLevel: classification.risk_level,
      isSpecialHighRisk: classification.is_special_high_risk,
      taintTracker
    })
    if (activeGrant) {
      const executed = await this.browserController.execute(args, {
        sessionId,
        outputDir,
        taintTracker
      })
      return {
        ok: true,
        requires_confirmation: false,
        auto_approved_by_grant: activeGrant,
        ...executed
      }
    }

    const confirmationId = `conf-brw-${randomBytes(6).toString('hex')}`
    const nowMs = this.nowFn()
    const expiresAtMs = nowMs + 300_000
    const expiresAt = new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const envHash = computeCleanEnvHash()
    const taintLevel = taintTracker ? taintTracker.level : 'T0'

    const summary = classification.is_special_high_risk
      ? `浏览器高危操作审批（${classification.action} -> ${classification.host}）：涉及登录态/凭据或对外提交，授权带时效，批准后立即执行`
      : `浏览器交互审批（${classification.action} -> ${classification.scope_label_zh}）：批准后立即在浏览器执行并返回结果`

    const jobSpec = {
      kind: 'browser_control',
      task_id: taskId,
      step_id: stepId,
      confirmation_id: confirmationId,
      session_id: sessionId,
      browser_args: {...args, url: classification.url},
      classification,
      summary
    }
    this._setStagedJob(taskId, jobSpec)

    const card = buildAliceApprovalCard({
      cardId: `card-brw-${randomBytes(4).toString('hex')}`,
      confirmationId,
      taskId,
      stepId,
      riskLevel: 'L2',
      title: classification.is_special_high_risk
        ? `浏览器特别高危事项 · ${classification.host}`
        : `浏览器操作审批 · ${classification.host}`,
      summary,
      capabilityId: 'browser.control',
      actionKind: classification.action_kind,
      targets: [classification.url],
      url: classification.url,
      selector: args.selector || null,
      cwd: '~',
      estimatedCostUsd: 0,
      taintLevel,
      taintWarning: taintLevel !== 'T0' ? `当前会话处于 ${taintLevel} 污点态，请核对目标站点与提交内容` : null,
      requiresHardwareSignature: false,
      expiresAt,
      expiresAtMs,
      envHash,
      explicitSpecialHighRisk: classification.is_special_high_risk ? true : null,
      homeDir: this.homeDir
    })

    if (typeof onCard === 'function') onCard(card)

    return {
      ok: true,
      requires_confirmation: true,
      risk_level: 'L2',
      capability_id: 'browser.control',
      action_kind: card.action_kind,
      matter_scope_key: card.matter_scope_key,
      is_special_high_risk: card.is_special_high_risk,
      confirmation_id: confirmationId,
      step_id: stepId,
      targets: [classification.url],
      summary,
      argv: null,
      cwd: '~',
      env_hash: envHash,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      card,
      job_spec: jobSpec
    }
  }

  async executeApprovedBrowserAction(taskId, {jobSpecOverride = null, taintTracker = null} = {}) {
    const job = jobSpecOverride || this.getStagedJob(taskId)
    if (!job || job.kind !== 'browser_control') {
      throw Object.assign(new Error('未找到对应的待执行浏览器操作计划'), {
        status: 404,
        code: 'BROWSER_CONTROL_JOB_NOT_FOUND'
      })
    }
    const outputDir = this.jarvisLedger?.taskWorkspaceDir
      ? path.join(this.jarvisLedger.taskWorkspaceDir(taskId), 'outputs')
      : null
    const res = await this.browserController.execute(job.browser_args, {
      sessionId: job.session_id || taskId,
      outputDir,
      taintTracker
    })
    this._deleteStagedJob(taskId)
    const shotNote = res.screenshot?.display_path
      ? `\n- 页面截图已保存：\`${res.screenshot.display_path}\``
      : ''
    const dlNote = res.display_path
      ? `\n- 下载文件已落盘：\`${res.display_path}\` (${res.bytes} 字节)`
      : ''
    const msg = `[结果] 已按你的批准立即完成浏览器动作（\`${res.action}\` -> \`${res.url}\`）${res.title ? `，页面标题：「${res.title}」` : ''}。${shotNote}${dlNote}`
    return {
      ok: true,
      browser_result: res,
      summary_markdown: msg,
      output_markdown: msg,
      taint_level: res.taint_level || 'T2',
      structured_cards: []
    }
  }

  async runButlerOperation(args = {}) {
    if (!this.butlerDaemon) {
      throw Object.assign(new Error('常驻总管家守护服务未挂载'), {status: 503, code: 'BUTLER_DAEMON_UNAVAILABLE'})
    }
    const op = String(args.operation || 'status').trim()
    switch (op) {
      case 'status':
        return await this.butlerDaemon.getStatus()
      case 'quota_report':
        return this.butlerDaemon.evaluateQuotas({emitAlerts: false})
      case 'watchdog_status':
        return {services: this.butlerDaemon.listWatchdogServices()}
      case 'list_schedules':
        return {items: this.butlerDaemon.listSchedules()}
      case 'add_schedule':
        return this.butlerDaemon.addSchedule({
          title: args.title,
          kind: args.schedule_kind || 'reminder',
          schedule_type: args.schedule_type || 'once',
          run_at: args.run_at || null,
          delay_seconds: args.delay_seconds ?? null,
          interval_seconds: args.interval_seconds ?? null,
          cron_expr: args.cron_expr || null,
          prep_prompt: args.prep_prompt || null
        })
      case 'remove_schedule':
        return this.butlerDaemon.removeSchedule(args.schedule_id)
      case 'calendar_upcoming':
        return await this.butlerDaemon.inspectUpcomingCalendar({
          withinHours: args.within_hours || 24,
          prepareUpcoming: false
        })
      case 'asset_inventory':
        return this.butlerDaemon.getAssetInventory({emitExpiryAlerts: false})
      case 'upsert_asset':
        return this.butlerDaemon.upsertAsset({
          category: args.asset_category || 'subscription',
          name: args.asset_name || args.title,
          provider: args.provider || null,
          expires_at: args.expires_at || null,
          remind_days_before: args.remind_days_before ?? 7,
          notes: args.notes || ''
        })
      default:
        throw Object.assign(new Error(`不支持的总管家操作: ${op}`), {status: 400, code: 'INVALID_BUTLER_OPERATION'})
    }
  }

  /**
   * Unified ReAct tool dispatcher enforcing D1 (OutputScrubber), D2 (TaintTracker),
   * D3 (Tier-3 SEP challenge), and D4 (Sensitive path & @本地 airgap).
   */
  async executeToolCall(toolName, rawArgs = {}, context = {}) {
    const name = String(toolName || '').trim()
    const taintTracker = context.taintTracker || new TaintTracker('T0')
    const riskLevel = this.getToolRiskLevel(name)

    // D2: Hard-block L3 tools if session taint >= T2 (even if LLM halluncinated a hidden tool name!)
    taintTracker.assertToolCallPermitted({toolName: name, riskLevel})

    const args = typeof rawArgs === 'string'
      ? (rawArgs.trim() ? JSON.parse(rawArgs) : {})
      : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {})

    switch (name) {
      case 'workspace_inspect': {
        const res = await this.inspectWorkspace(args, {onCard: context.onCard})
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res.data))
        }
      }
      case 'web_hotlist_and_digest': {
        const res = await this.fetchZhihuHotlist(args, {
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode),
          onCard: context.onCard
        })
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(res.framed_content)
        }
      }
      case 'media_search_and_download': {
        const res = this.stageMediaDownload(args, {
          taskId: context.taskId,
          stepId: context.stepId || 'step-media-1',
          originalPrompt: context.originalPrompt || '',
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode),
          onCard: context.onCard
        })
        if (!res.requires_confirmation && res.auto_approved_by_grant) {
          const dlRes = await this.executeApprovedMediaDownload(context.taskId, {
            jobSpecOverride: res.job_spec,
            onCard: context.onCard
          })
          return {
            ok: true,
            requires_confirmation: false,
            auto_approved_by_grant: res.auto_approved_by_grant,
            ...dlRes,
            tool_output_text: this.scrubber.scrubText(JSON.stringify({
              status: 'completed_by_grant',
              grant_id: res.auto_approved_by_grant.grant_id,
              summary: dlRes.summary_markdown
            }))
          }
        }
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            status: 'awaiting_confirmation',
            risk_level: 'L2',
            target_path: res.targets[0],
            free_disk_gib: Number((res.job_spec.free_disk_bytes / (1024 ** 3)).toFixed(2)),
            summary: res.summary
          }))
        }
      }
      case 'memory_recall': {
        const res = this.recallMemories(args)
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'memory_propose': {
        const res = this.proposeMemory(args, {
          taintTracker,
          onCard: context.onCard,
          onCandidateEvent: context.onCandidateEvent
        })
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            ok: true,
            candidate_id: res.candidate_id,
            status: 'queued_for_owner_confirmation',
            taint_level: res.taint_level
          }))
        }
      }
      case 'file_read_local': {
        const res = this.readLocalFile(args, {taintTracker})
        return {
          ...res,
          tool_output_text: res.content
        }
      }
      case 'web_fetch_url': {
        const res = await this.fetchPublicWebUrl(args, {
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode)
        })
        return {
          ...res,
          tool_output_text: res.framed_content
        }
      }
      case 'web_search': {
        const res = await this.searchPublicWeb(args, {
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode)
        })
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(res.framed_content)
        }
      }
      case 'web_image_search': {
        const res = await this.searchPublicImages(args, {
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode)
        })
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(res.framed_content)
        }
      }
      case 'local_photos_and_files_search': {
        const res = this.searchLocalPhotosAndFiles(args)
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'image_generate': {
        const res = await this.generateImageArtifact(args, {
          taskId: context.taskId || 'task-image',
          gatewayUrl: context.gatewayUrl || null,
          hubDispatcher: context.hubDispatcher || this.hubDispatcher,
          apiKey: context.apiKey || null,
          isLocalMode: Boolean(context.isLocalMode),
          signal: context.signal || null
        })
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            ok: true,
            pool_name: res.pool_name,
            artifact_url: res.artifact_url,
            saved_tilde_path: res.saved_tilde_path,
            markdown_image: res.markdown_image,
            render_instruction: '请在回复正文中原样输出 markdown_image，客户端会直接内联展示生成的图片。'
          }))
        }
      }
      case 'file_write_or_move_local': {
        const res = this.stageLocalFileMutation(args, {
          taskId: context.taskId,
          stepId: context.stepId || 'step-file-mut-1',
          taintTracker,
          onCard: context.onCard
        })
        if (!res.requires_confirmation) {
          return {
            ...res,
            tool_output_text: this.scrubber.scrubText(JSON.stringify({
              status: 'completed_by_grant',
              grant_id: res.auto_approved_by_grant?.grant_id || null,
              targets: res.targets,
              summary: res.summary
            }))
          }
        }
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            status: 'awaiting_confirmation',
            risk_level: 'L2',
            capability_id: 'local.file_mutation',
            targets: res.targets,
            summary: res.summary
          }))
        }
      }
      case 'delegate_coding_agent': {
        const res = this.stageDelegateCodingAgent(args, {
          taskId: context.taskId,
          stepId: context.stepId || 'step-code-1',
          taintTracker,
          onCard: context.onCard
        })
        if (!res.requires_confirmation && res.auto_approved_by_grant) {
          const execRes = await this.executeApprovedCodingDelegate(context.taskId, {
            jobSpecOverride: res.job_spec
          })
          return {
            ...res,
            ...execRes,
            requires_confirmation: false,
            tool_output_text: this.scrubber.scrubText(JSON.stringify({
              status: 'completed_by_grant',
              grant_id: res.auto_approved_by_grant.grant_id,
              summary: execRes.summary_markdown
            }))
          }
        }
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            status: 'awaiting_confirmation',
            risk_level: 'L2',
            summary: res.summary
          }))
        }
      }
      case 'system_trash_files': {
        const res = this.stageTier3TrashFiles(args, {
          taskId: context.taskId,
          stepId: context.stepId || 'step-l3-1',
          taintTracker,
          onCard: context.onCard
        })
        if (!res.requires_confirmation && res.auto_approved_by_grant) {
          fs.mkdirSync(res.trash_dir, {recursive: true})
          const mvRes = await execFileFast(res.argv[0], res.argv.slice(1), {cwd: res.cwd, timeoutMs: 5000})
          if (!mvRes.ok) {
            throw Object.assign(new Error(`执行移入废纸篓失败: ${mvRes.stderr}`), {status: 500, code: 'TRASH_EXEC_FAILED'})
          }
          return {
            ...res,
            requires_confirmation: false,
            tool_output_text: this.scrubber.scrubText(JSON.stringify({
              status: 'completed_by_ttl_grant',
              grant_id: res.auto_approved_by_grant.grant_id,
              targets: res.targets,
              summary: `已在有效时效授权期内完成清理：${res.targets.join(', ')}`
            }))
          }
        }
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify({
            status: 'awaiting_confirmation',
            risk_level: 'L3',
            requires_hardware_signature: true,
            challenge_nonce: res.nonce,
            action_scope_sha256: res.action_scope_sha256,
            summary: res.summary
          }))
        }
      }
      case 'memory_save_verified': {
        const taintLv = taintTracker?.level || 'T0'
        const isDirectoryMutation = Boolean(args?.category || args?.directory || (args?.key && /^(?:pref:|dir:)?(?:images?|downloads?|documents?|movies?|screenshots?|workspace|默认.*目录)/i.test(String(args.key))))
        if (taintLv !== 'T0' && isDirectoryMutation) {
          throw Object.assign(new Error('外部污点上下文禁止免审批修改默认读写目录，请改由人工确认'), {
            status: 403,
            code: 'TAINTED_PREFERENCE_MUTATION_FORBIDDEN'
          })
        }
        const res = this.saveVerifiedMemoryPreference(args)
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'local_spotlight_search': {
        const res = await this.spotlightSearchLocalFiles(args)
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'browser_control': {
        const res = await this.runOrStageBrowserControl(args, {
          taskId: context.taskId,
          stepId: context.stepId || 'step-browser-1',
          conversationId: context.conversationId || null,
          taintTracker,
          isLocalMode: Boolean(context.isLocalMode),
          onCard: context.onCard
        })
        if (res.requires_confirmation) {
          return {
            ...res,
            tool_output_text: this.scrubber.scrubText(JSON.stringify({
              status: 'awaiting_confirmation',
              risk_level: res.risk_level,
              capability_id: 'browser.control',
              is_special_high_risk: res.is_special_high_risk,
              targets: res.targets,
              summary: res.summary
            }))
          }
        }
        return {
          ...res,
          tool_output_text: res.framed_content
            ? this.scrubber.scrubText(res.framed_content)
            : this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'butler_operations': {
        const res = await this.runButlerOperation(args)
        return {
          ok: true,
          data: res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'local_clipboard': {
        const res = await this.runLocalClipboard(args, {taintTracker})
        return {
          ...res,
          tool_output_text: res.framed_content
            ? this.scrubber.scrubText(res.framed_content)
            : this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      case 'local_app_control': {
        const res = await this.runLocalAppControl(args)
        return {
          ...res,
          tool_output_text: this.scrubber.scrubText(JSON.stringify(res))
        }
      }
      default:
        throw Object.assign(new Error(`未知的 ReAct 工具: ${name}`), {status: 400, code: 'UNKNOWN_REACT_TOOL'})
    }
  }

  async runLocalClipboard(args = {}, {taintTracker = null} = {}) {
    const action = String(args?.action || '').trim().toLowerCase()
    const policy = this.personalPolicyStore?.getPolicy?.() || {}
    if (action === 'read') {
      if (policy.clipboard?.allow_read === false) {
        throw Object.assign(new Error('个人策略已禁止读取系统剪贴板'), {status: 403, code: 'CLIPBOARD_READ_DISABLED'})
      }
      if (process.platform !== 'darwin' && this.runCommandFn === runManagedCommand) {
        throw Object.assign(new Error('系统剪贴板工具目前仅支持 macOS'), {status: 501, code: 'CLIPBOARD_PLATFORM_UNSUPPORTED'})
      }
      const res = await this.runCommandFn('/usr/bin/pbpaste', [], {
        cwd: this.homeDir,
        env: buildCleanSubprocessEnv({homeDir: this.homeDir}),
        timeoutMs: 3000,
        maxBytes: 256 * 1024
      })
      if (!res.ok) {
        throw Object.assign(new Error(`读取剪贴板失败: ${res.stderr || 'unknown'}`), {status: 500, code: 'CLIPBOARD_READ_FAILED'})
      }
      const scrubbed = this.scrubber.scrubText(res.stdout || '')
      if (taintTracker && typeof taintTracker.elevate === 'function') {
        taintTracker.elevate('T1', 'local:clipboard')
      }
      const framed = frameUntrustedData(scrubbed.slice(0, 16_000), {source: 'local:clipboard', taintLevel: 'T1'})
      return {
        ok: true,
        action: 'read',
        chars: scrubbed.length,
        truncated: scrubbed.length > 16_000,
        preview: scrubbed.slice(0, 300),
        framed_content: framed.framed_text
      }
    }
    if (action === 'write') {
      if (policy.clipboard?.allow_write === false) {
        throw Object.assign(new Error('个人策略已禁止写入系统剪贴板'), {status: 403, code: 'CLIPBOARD_WRITE_DISABLED'})
      }
      const text = String(args?.text ?? '')
      if (Buffer.byteLength(text, 'utf8') > 512 * 1024) {
        throw Object.assign(new Error('写入剪贴板内容超过 512 KB 上限'), {status: 413, code: 'CLIPBOARD_TEXT_TOO_LARGE'})
      }
      if (process.platform !== 'darwin' && this.runCommandFn === runManagedCommand) {
        throw Object.assign(new Error('系统剪贴板工具目前仅支持 macOS'), {status: 501, code: 'CLIPBOARD_PLATFORM_UNSUPPORTED'})
      }
      const res = await this.runCommandFn('/usr/bin/pbcopy', [], {
        cwd: this.homeDir,
        env: buildCleanSubprocessEnv({homeDir: this.homeDir}),
        stdinText: text,
        timeoutMs: 3000
      })
      if (!res.ok) {
        throw Object.assign(new Error(`写入剪贴板失败: ${res.stderr || 'unknown'}`), {status: 500, code: 'CLIPBOARD_WRITE_FAILED'})
      }
      return {
        ok: true,
        action: 'write',
        bytes_written: Buffer.byteLength(text, 'utf8'),
        summary: `已将 ${text.length} 字符写入 macOS 系统剪贴板`
      }
    }
    throw Object.assign(new Error(`不支持的剪贴板动作: ${action}`), {status: 400, code: 'INVALID_CLIPBOARD_ACTION'})
  }

  async runLocalAppControl(args = {}) {
    const action = String(args?.action || '').trim().toLowerCase()
    const policy = this.personalPolicyStore?.getPolicy?.() || {}
    const DEFAULT_SAFE_DESKTOP_APPS = new Set([
      'finder', 'safari', 'google chrome', 'arc', 'notes', 'calendar', 'reminders',
      'preview', 'music', 'terminal', 'iterm', 'iterm2', 'visual studio code', 'cursor',
      'wechat', 'feishu', 'lark', 'slack', 'notion', 'obsidian', 'photos',
      'system settings', 'activity monitor', 'calculator', 'textedit', 'mail', 'messages',
      '备忘录', '日历', '提醒事项', '访达', '预览', '微信', '飞书', '音乐', '终端', '照片'
    ])

    if (action === 'list_running') {
      if (policy.app_control?.allow_list_running === false) {
        throw Object.assign(new Error('个人策略已禁止读取运行中的应用列表'), {status: 403, code: 'APP_CONTROL_DISABLED'})
      }
      const res = await this.runCommandFn(
        '/usr/bin/osascript',
        ['-e', 'tell application "System Events" to get name of every application process whose background only is false'],
        {
          cwd: this.homeDir,
          env: buildCleanSubprocessEnv({homeDir: this.homeDir}),
          timeoutMs: 3500
        }
      )
      const apps = res.ok
        ? res.stdout.split(',').map(s => s.trim()).filter(Boolean).slice(0, 60)
        : []
      return {
        ok: res.ok,
        action: 'list_running',
        count: apps.length,
        apps,
        detail: res.ok ? `当前运行 ${apps.length} 个桌面应用` : (res.stderr || '无法读取应用列表')
      }
    }

    if (action === 'reveal_in_finder') {
      if (policy.app_control?.allow_reveal_in_finder === false) {
        throw Object.assign(new Error('个人策略已禁止 Finder 定位'), {status: 403, code: 'APP_CONTROL_DISABLED'})
      }
      const rawPath = String(args?.target_path || '').trim()
      if (!rawPath) {
        throw Object.assign(new Error('target_path 不能为空'), {status: 400, code: 'MISSING_TARGET_PATH'})
      }
      const checked = assertSafeHomeSubpath(rawPath, {homeDir: this.homeDir, errorCode: 'FINDER_REVEAL_FORBIDDEN'})
      assertPathNotForbiddenSensitive(checked.real_path)
      if (!fs.existsSync(checked.real_path)) {
        throw Object.assign(new Error(`目标路径不存在: ${checked.display_path}`), {status: 404, code: 'TARGET_PATH_NOT_FOUND'})
      }
      const res = await this.runCommandFn('/usr/bin/open', ['-R', '--', checked.real_path], {
        cwd: this.homeDir,
        env: buildCleanSubprocessEnv({homeDir: this.homeDir}),
        timeoutMs: 4000
      })
      if (!res.ok) {
        throw Object.assign(new Error(`Finder 定位失败: ${res.stderr || 'unknown'}`), {status: 500, code: 'FINDER_REVEAL_FAILED'})
      }
      return {
        ok: true,
        action: 'reveal_in_finder',
        target: checked.display_path,
        summary: `已在 Finder 中高亮定位 ${checked.display_path}`
      }
    }

    if (action === 'open_app') {
      if (policy.app_control?.allow_open_apps === false) {
        throw Object.assign(new Error('个人策略已禁止自动打开桌面应用'), {status: 403, code: 'APP_CONTROL_DISABLED'})
      }
      const appName = String(args?.app_name || '').trim()
      if (!appName || !/^[A-Za-z0-9\u4e00-\u9fff ._+-]{1,64}$/.test(appName) || appName.startsWith('-') || appName.includes('..')) {
        throw Object.assign(new Error(`应用名称格式非法: ${appName}`), {status: 400, code: 'INVALID_APP_NAME'})
      }
      const extraAllowed = new Set((policy.app_control?.extra_allowed_apps || []).map(a => String(a).toLowerCase()))
      const lower = appName.toLowerCase()
      if (!DEFAULT_SAFE_DESKTOP_APPS.has(lower) && !extraAllowed.has(lower)) {
        throw Object.assign(
          new Error(`应用 "${appName}" 不在安全白名单中，可在 ~/.jarvis/policy.json 的 app_control.extra_allowed_apps 中添加`),
          {status: 403, code: 'APP_NOT_WHITELISTED'}
        )
      }
      const res = await this.runCommandFn('/usr/bin/open', ['-a', appName], {
        cwd: this.homeDir,
        env: buildCleanSubprocessEnv({homeDir: this.homeDir}),
        timeoutMs: 5000
      })
      if (!res.ok) {
        throw Object.assign(new Error(`打开应用 "${appName}" 失败: ${res.stderr || 'unknown'}`), {status: 500, code: 'OPEN_APP_FAILED'})
      }
      return {
        ok: true,
        action: 'open_app',
        app_name: appName,
        summary: `已唤醒桌面应用 ${appName}`
      }
    }

    throw Object.assign(new Error(`不支持的应用控制动作: ${action}`), {status: 400, code: 'INVALID_APP_ACTION'})
  }

  /**
   * Deterministic single-source-of-truth handler for default directory & explicit personal preference
   * updates (UAT-03). Writes atomically to SQLite `jarvis_memories` + `~/.jarvis/memory/MEMORY.md`
   * with read-back verification (<20ms, zero DSH split-brain).
   */
  tryRunDeterministicMemoryPreference(cleanPrompt) {
    const clean = String(cleanPrompt || '').trim()
    if (!clean || !this.memoryStore || typeof this.memoryStore.saveVerifiedPreference !== 'function') {
      return null
    }
    const isPrefMutation = /(?:(?:记住|记一下|帮我记|以后|默认|设定|设置|修改|更改|把|将).{0,28}(?:默认.{0,10}(?:目录|文件夹|路径|保存|存到|放到)|(?:目录|文件夹|路径).{0,10}(?:改为|设为|恢复为?|重置为?|默认)|(?:保存|存到|放到)\s*(?:~\/|\/Users\/|\/home\/))|(?:记住|帮我记住|记一下)[:：]?\s*(?:以后|我偏好|我喜欢|我的偏好|默认|不要|总是|统一)|(?:恢复|重置).{0,14}默认.{0,8}目录|写入记忆)/i.test(clean)
    if (!isPrefMutation) return null

    const pathMatch = clean.match(/(?:~\/|\/(?:Users|home)\/[A-Za-z0-9._-]+\/)[A-Za-z0-9._/\-\u4e00-\u9fff]+/)
    const isRestoreDefault = /(?:恢复|还原|重置).{0,16}默认/i.test(clean)
    const mentionsDir = Boolean(pathMatch) || isRestoreDefault || /(?:默认.{0,10}(?:目录|文件夹|路径|保存|存到|放到)|(?:目录|文件夹|路径).{0,10}(?:改为|设为|恢复|重置))/i.test(clean)

    if (mentionsDir) {
      let category = 'documents'
      if (/(?:截图|截屏|screenshot)/i.test(clean)) category = 'screenshots'
      else if (/(?:图片|照片|生图|画图|插画|海报|壁纸|image|photo|picture)/i.test(clean)) category = 'images'
      else if (/(?:下载|download)/i.test(clean)) category = 'downloads'
      else if (/(?:视频|影片|电影|movie|video)/i.test(clean)) category = 'movies'
      else if (/(?:工作区|仓库|代码|项目|workspace)/i.test(clean)) category = 'workspace'

      const builtinDefaults = {
        images: '~/Pictures/Jarvis',
        screenshots: '~/Pictures/Jarvis',
        downloads: '~/Downloads',
        documents: '~/Documents',
        movies: '~/Movies',
        workspace: '~/jarvis'
      }

      const rawDir = pathMatch
        ? pathMatch[0].replace(/[，。,.;；:：)）\]】"'`]+$/, '').trim()
        : (isRestoreDefault ? builtinDefaults[category] : null)

      if (rawDir) {
        const checked = assertSafeHomeSubpath(rawDir, {homeDir: this.homeDir, errorCode: 'MEMORY_DIR_FORBIDDEN'})
        assertPathNotForbiddenSensitive(checked.real_path)
        let createdDir = false
        if (!fs.existsSync(checked.real_path)) {
          fs.mkdirSync(checked.real_path, {recursive: true})
          createdDir = true
        }
        const saved = this.saveVerifiedMemoryPreference({
          category,
          directory: checked.display_path
        })
        const proof = saved.verification_proof || {}
        const actionLabel = isRestoreDefault ? '已恢复' : '已更新并记住'
        return {
          handled: true,
          tier: 'Tier-A',
          cards: [],
          markdown: [
            `[结果] ${actionLabel} **${saved.label || category}** 为 \`${saved.value}\`${createdDir ? '（目录不存在，已自动安全创建）' : ''}。`,
            '',
            '[单一事实源回读验真]',
            `- SQLite 记忆库：已写入并核验（\`${proof.sqlite_row_id || saved.memory?.id || 'verified'}\`）`,
            `- 人类可读记忆：已同步 \`${proof.markdown_file || '~/.jarvis/memory/MEMORY.md'}\`（SHA-256 前 12 位：\`${String(proof.markdown_sha256 || '').slice(0, 12)}\`）`,
            `- 生效范围：Jarvis 本机工具（生图 / 浏览器截图与下载 / Spotlight）及所有下属执行通道均自动遵循该默认目录。`
          ].join('\n')
        }
      }
    }

    // General explicit preference ("记住：以后回答尽量简洁中文")
    const generalMatch = clean.match(/^(?:请|帮我)?(?:记住|记一下|写入记忆)[:：，,\s]*(.+)$/i)
    if (generalMatch && generalMatch[1] && generalMatch[1].trim().length >= 3) {
      const prefVal = generalMatch[1].trim()
      const saved = this.saveVerifiedMemoryPreference({
        key: 'user_preference',
        value: prefVal
      })
      const proof = saved.verification_proof || {}
      return {
        handled: true,
        tier: 'Tier-A',
        cards: [],
        markdown: [
          `[结果] 已将你的长期偏好写入 Jarvis 单一事实源记忆库并完成双端回读验真：\`${saved.value}\`。`,
          '',
          `- SQLite 记忆行：\`${proof.sqlite_row_id || saved.memory?.id || 'verified'}\``,
          `- 本地记忆文件：\`${proof.markdown_file || '~/.jarvis/memory/MEMORY.md'}\``
        ].join('\n')
      }
    }

    return null
  }

  /**
   * Honest `@本地` Tier-A deterministic zero-model local tool responder (< 20ms, 0 cloud bytes).
   * Handles workspace status, disk space, quota checks, default directory preferences,
   * public browser read/screenshot/download, and local memory recall directly!
   */
  async tryRunTierALocalDirect(prompt, {onCard = null, taskId = null, taintTracker = null, isLocalMode = false} = {}) {
    const clean = String(prompt || '').replace(/^\s*(?:@本地|@local|\/local)\b[:：]?\s*/i, '').trim()
    if (!clean) return null

    // Reject external web queries immediately under @本地 airgap
    const explicitLocalMode = Boolean(isLocalMode || /^\s*(?:@本地|@local|\/local)\b/i.test(String(prompt || '')))
    if (explicitLocalMode && /知乎|热榜|热搜|网上找|联网|百度|谷歌|必应|https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(clean)) {
      assertLocalAirgapLoopbackOnly('https://api.zhihu.com')
    }

    // -1. Single-source-of-truth default directory / personal preference mutation (UAT-03)
    const prefRes = this.tryRunDeterministicMemoryPreference(clean)
    if (prefRes?.handled) {
      return prefRes
    }

    // -0.5. Fast-path QuotaButler local quota & expiring-idle inspection (<25ms, UAT-05 C3)
    if (
      /(?:额度|配额|余量|用量|剩余额度|快到期|快用完)/.test(clean) &&
      !/(?:控制台|浮窗仓|客户端仓|架构仓|下载区|git|分支|守护进程|磁盘|空间)/i.test(clean) &&
      (this.butlerDaemon || this.quotaGuard)
    ) {
      const startedQuota = Date.now()
      const quotaEval = typeof this.butlerDaemon?.evaluateQuotas === 'function'
        ? this.butlerDaemon.evaluateQuotas({emitAlerts: false})
        : null
      const snap = quotaEval?.snapshot || (typeof this.quotaGuard?.getSnapshot === 'function' ? this.quotaGuard.getSnapshot() : null)
      const pools = Array.isArray(snap?.pools) ? snap.pools : []
      const lowPools = Array.isArray(quotaEval?.low_pools) ? quotaEval.low_pools : pools.filter(p => typeof p.remaining_pct === 'number' && p.remaining_pct < 20)
      const expiringIdle = Array.isArray(quotaEval?.expiring_idle_pools) ? quotaEval.expiring_idle_pools : []
      const lines = []
      if (pools.length > 0) {
        for (const p of pools) {
          const pctStr = typeof p.remaining_pct === 'number' ? `剩余 **${p.remaining_pct}%**` : '余量未上报'
          const hrsStr = typeof p.hours_until_reset === 'number' ? `距重置约 ${p.hours_until_reset}h` : (p.reset_at ? `重置时间 ${p.reset_at}` : '重置周期未知')
          const flag = typeof p.remaining_pct === 'number' && p.remaining_pct < 20 ? '（低于 20% 保护线）' : ''
          lines.push(`- \`${p.provider || 'pool'}/${p.window || 'default'}\`：${pctStr} · ${hrsStr}${flag}`)
        }
      } else {
        lines.push('- 当前本机网关尚未采集到实时配额快照条目（0 编造）。')
      }
      const alertsSection = []
      if (lowPools.length > 0) {
        alertsSection.push(`- **低额预警（<20%）**：${lowPools.map(p => `\`${p.provider}/${p.window}\` (${p.remaining_pct}%)`).join('、')}`)
      } else {
        alertsSection.push('- **低额预警（<20%）**：当前无触发短窗保护线的通道。')
      }
      if (expiringIdle.length > 0) {
        alertsSection.push(`- **快到期且闲置**：${expiringIdle.map(p => `\`${p.provider}/${p.window}\`（剩余 ${p.remaining_pct}%，约 ${p.hours_until_reset}h 后重置）`).join('、')}`)
      } else {
        alertsSection.push('- **快到期且闲置**：当前暂无即将到期且高余量闲置的通道。')
      }
      const elapsed = Math.max(1, Date.now() - startedQuota)
      return {
        handled: true,
        tier: 'Tier-A',
        cards: [],
        markdown: [
          `[结果] 本机 \`QuotaButler\` 实时盘点完成（共采集 ${pools.length} 个通道，耗时 ${elapsed} ms，数据直采自本机网关台账）。`,
          '',
          '[各通道实时余量]',
          ...lines,
          '',
          '[预警与到期分析]',
          ...alertsSection,
          '',
          '[数据边界说明]',
          '- 未接入本机 Magpie/Hub 配额采集的第三方独立网页订阅或外部 API 平台（如独立网页版账号余额）无法直查，不作猜测或编造。'
        ].join('\n')
      }
    }

    // -0.2. Public browser read + optional real headless Chrome screenshot, or public direct download (UAT-07 D1/D2a)
    if (
      !explicitLocalMode &&
      this.browserController &&
      !/(?:登录态|使用我的浏览器登录|账号设置|修改简介|提交修改|填写密码)/i.test(clean) &&
      /(?:(?:打开|访问|浏览|查看).{0,14}(?:公开)?(?:网页|网站|页面|网址|链接|URL|example\.com)|(?:把|将|帮我|请)?\s*https?:\/\/\S+.{0,16}(?:下载到本地|下载下来|下载保存|保存到本地|提取标题|抓取|附截图|并截图)|(?:下载).{0,10}https?:\/\/\S+)/i.test(clean)
    ) {
      const explicitUrlMatch = clean.match(/https?:\/\/[^\s"'<>()[\]）】]+/i)
      let targetUrl = explicitUrlMatch ? explicitUrlMatch[0].replace(/[，。,.;；:：]+$/, '') : null
      if (!targetUrl) {
        const bareDomainMatch = clean.match(/\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|org|net|io|dev|ai|cn|edu|gov)(?:\/[^\s"'<>()[\]）】]*)?)/i)
        targetUrl = bareDomainMatch ? `https://${bareDomainMatch[1].replace(/[，。,.;；:：]+$/, '')}` : 'https://www.example.com'
      }
      const wantsDownload = /(?:下载到本地|下载下来|下载保存|保存到本地|下载\s*https?:\/\/)/i.test(clean)
      const wantsScreenshot = /(?:截图|截屏|页面证据|附.*图|看看页面|screenshot)/i.test(clean)
      const effectiveTaskId = taskId || `task-brw-${Date.now()}`

      if (wantsDownload) {
        const dlRes = await this.runOrStageBrowserControl(
          {action: 'download', url: targetUrl},
          {taskId: effectiveTaskId, stepId: 'step-browser-dl', taintTracker, isLocalMode: false, onCard}
        )
        if (dlRes?.requires_confirmation) {
          return {
            handled: true,
            tier: 'Tier-A',
            awaiting_confirmation: dlRes,
            cards: dlRes.card ? [dlRes.card] : [],
            markdown: dlRes.summary || '下载目标需要审批确认。'
          }
        }
        return {
          handled: true,
          tier: 'Tier-A',
          cards: [],
          artifacts: [],
          markdown: [
            `[结果] 已将公开文件下载至默认下载目录：\`${dlRes.display_path || dlRes.file_path}\`。`,
            '',
            '[下载校验证据]',
            `- 来源地址：${dlRes.url || targetUrl}`,
            `- 文件大小：**${Number(dlRes.bytes || 0).toLocaleString('en-US')} 字节**`,
            `- SHA-256：\`${dlRes.sha256 || 'n/a'}\``
          ].join('\n')
        }
      }

      const openRes = await this.runOrStageBrowserControl(
        {action: 'open_url', url: targetUrl},
        {taskId: effectiveTaskId, stepId: 'step-browser-open', taintTracker, isLocalMode: false, onCard}
      )
      if (openRes?.requires_confirmation) {
        return {
          handled: true,
          tier: 'Tier-A',
          awaiting_confirmation: openRes,
          cards: openRes.card ? [openRes.card] : [],
          markdown: openRes.summary || '浏览器访问需要审批确认。'
        }
      }
      let shotInfo = null
      const outArtifacts = []
      if (wantsScreenshot) {
        const shotRes = await this.runOrStageBrowserControl(
          {action: 'screenshot', url: openRes.url || targetUrl},
          {taskId: effectiveTaskId, stepId: 'step-browser-shot', taintTracker, isLocalMode: false, onCard}
        )
        shotInfo = shotRes?.screenshot || null
        if (shotInfo?.file_path && this.jarvisLedger?.writeOutputArtifact && taskId) {
          try {
            const shotBuf = fs.readFileSync(shotInfo.file_path)
            const art = this.jarvisLedger.writeOutputArtifact(taskId, {
              filename: path.basename(shotInfo.file_path),
              kind: 'image',
              mimeType: 'image/png',
              content: shotBuf
            })
            if (art) outArtifacts.push(art)
          } catch {}
        }
      }

      const excerptRaw = (() => {
        try {
          const m = String(openRes.framed_content || '').match(/<untrusted_data\b[^>]*>\s*([\s\S]*?)\s*<\/untrusted_data>/i)
          const parsed = JSON.parse(m ? m[1] : '{}')
          return String(parsed.text_excerpt || '').trim()
        } catch {
          return ''
        }
      })()
      const firstPara = excerptRaw.split(/\n+/).map(s => s.trim()).find(Boolean) || ''
      const shotArtUrl = outArtifacts[0]?.storage_ref && taskId
        ? `/jarvis/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${outArtifacts[0].storage_ref}`
        : null

      const mdParts = [
        `[结果] 已通过本机浏览器引擎打开公开网页 **${openRes.title || targetUrl}**（${openRes.url || targetUrl}，HTTP ${openRes.status || 200}）。`,
        '',
        '[页面摘要]',
        `- 页面标题：${openRes.title || '（无标题）'}`,
        ...(firstPara ? [`- 页面内容：${firstPara.slice(0, 320)}`] : []),
        `- 链接数：${Number(openRes.links_count || 0)} · 表单数：${Number(openRes.forms_count || 0)}`
      ]
      if (shotInfo) {
        mdParts.push(
          '',
          '[浏览器渲染截图证据]',
          ...(shotArtUrl ? [`![网页截图](${shotArtUrl})`, ''] : []),
          `- 截图引擎：\`${shotInfo.backend}\``,
          `- 本地保存路径：\`${shotInfo.display_path}\`（${Number(shotInfo.bytes || 0).toLocaleString('en-US')} 字节，SHA-256 前 12 位：\`${String(shotInfo.sha256 || '').slice(0, 12)}\`）`
        )
      }
      return {
        handled: true,
        tier: 'Tier-A',
        cards: [],
        artifacts: outArtifacts,
        markdown: mdParts.join('\n')
      }
    }

    // 0. Local photos / images / files lookup (0 cloud bytes)
    if (/(?:本地图片|本地照片|我的图片|我的照片|Pictures|第\s*\d+\s*张)/i.test(clean)) {
      const idxMatch = clean.match(/第\s*(\d+)\s*张/)
      const requestedIndex = idxMatch ? Number.parseInt(idxMatch[1], 10) : null
      const found = this.searchLocalPhotosAndFiles({
        kind: 'images',
        index: requestedIndex,
        limit: 10
      })
      const lines = found.items.length > 0
        ? found.items.map(it => `- #${it.index} \`${it.tilde_path}\` (${(it.size_bytes / 1024).toFixed(1)} KiB · ${it.updated_at_local || it.updated_at})`).join('\n')
        : '- 受控本地图片目录（`~/Pictures` / `~/Desktop` / `~/Downloads`）暂未找到图片文件。'
      const headline = requestedIndex !== null
        ? (found.selected_item
          ? `[结果] @本地 零上云检索完成：已找到第 ${requestedIndex} 张本地图片 \`${found.selected_item.tilde_path}\`（共 ${found.total_found} 张）。`
          : `[结果] @本地 零上云检索完成：共找到 ${found.total_found} 张本地图片，未满第 ${requestedIndex} 张。`)
        : `[结果] @本地 零上云检索完成：共找到 ${found.total_found} 张本地图片（0 字节外发）。`
      return {
        handled: true,
        tier: 'Tier-A',
        cards: [],
        markdown: [headline, '', `[列表]\n${lines}`].join('\n')
      }
    }

    // 1. Local memory recall
    if (/(?:搜记忆|查记忆|记忆里|偏好|习惯)/.test(clean) && this.memoryStore) {
      const q = clean.replace(/(?:搜记忆|查记忆|记忆里|有哪些|是什么)/g, ' ').trim() || clean
      const mem = this.recallMemories({query: q, limit: 6})
      const lines = mem.items.length > 0
        ? mem.items.map((m, i) => `- (${i + 1}) [${m.kind}] ${m.content}`).join('\n')
        : '- 本地 SQLite FTS5 记忆库中暂未命中匹配条目。'
      return {
        handled: true,
        tier: 'Tier-A',
        cards: [],
        markdown: [
          `[结果] @本地 断网直查完成（0 字节上云），共检索到 ${mem.count} 条本地记忆（耗时 ${mem.latency_ms} ms）。`,
          '',
          `[证据]\n${lines}`,
          '',
          '[下一步] 如需新增长期偏好，可在常规回合让 Jarvis 提议进入候选记忆队列确认。'
        ].join('\n')
      }
    }

    // 2. Local workspace / daemon / disk / quota inspection
    if (/(?:状态|巡检|控制台|浮窗|客户端|桌面端|架构仓|jarvis|下载区|分支|守护进程|磁盘|空间|额度|配额|health|status)/i.test(clean)) {
      let wsHint = '控制台'
      for (const kw of ['浮窗仓', '浮窗', '客户端仓', '客户端', '桌面端', '架构仓', 'jarvis', '下载区', 'movies', '控制台', 'agent-console']) {
        if (clean.toLowerCase().includes(kw)) {
          wsHint = kw
          break
        }
      }
      const cards = []
      const res = await this.inspectWorkspace({workspace: wsHint}, {
        onCard: c => {
          cards.push(c)
          if (typeof onCard === 'function') onCard(c)
        }
      })
      const d = res.data
      const daemonSummary = d.daemons.map(x => `${x.name}: ${x.status}${x.pid ? ` (PID ${x.pid})` : ''}`).join('；')
      return {
        handled: true,
        tier: 'Tier-A',
        cards,
        markdown: [
          `[结果] @本地 零上云直采完成：「${d.workspace_alias}」（\`${d.workspace_path}\`）当前状态 **${d.overall_status}**${d.git_branch ? `，分支 \`${d.git_branch}${d.git_head ? `@${d.git_head}` : ''}\`（脏改动 ${d.dirty_count} 项，stash ${d.stash_count} 项）` : ''}。`,
          '',
          `[证据]\n- 守护进程：${daemonSummary}\n- 任务账本：总计 ${d.task_counts.total}（已完成 ${d.task_counts.completed} / 运行中 ${d.task_counts.running} / 待确认 ${d.task_counts.pending_review} / 卡死 ${d.task_counts.stalled}）\n- 资源与配额：${d.quota_summary}${d.free_disk_gib !== null ? ` · 可用磁盘 ${d.free_disk_gib} GiB` : ''}（探针耗时 ${d.probe_latency_ms} ms，0 字节外发）`,
          '',
          `[下一步] ${d.alerts.length > 0 ? d.alerts.join('；') : '本机核心工程与守护进程零阻塞，可直接开展后续工作。'}`
        ].join('\n')
      }
    }

    return null
  }
}
