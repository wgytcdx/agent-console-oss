import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {scanProjects} from '../projects.mjs'

/**
 * Canonical natural-language workspace aliases (DEC-09 / V2-P1-03).
 * Uses `~/` notation for static prompt rendering (0 real username leakage)
 * and resolves to real filesystem paths at tool execution time in < 2ms.
 */
export const PRIMARY_WORKSPACE_ALIASES = Object.freeze([
  {
    id: 'agent-console',
    canonical_alias: '控制台',
    tilde_path: '~/agent-console',
    role_zh: 'Jarvis Core 中枢后端 (:42861)、Web 单舞台看板、Android 工程与任务账本',
    aliases: ['控制台', 'agent-console', 'hub', '中枢', '中枢后端', '任务中心', '看板仓']
  },
  {
    id: 'jarvis',
    canonical_alias: 'Jarvis 主仓',
    tilde_path: '~/jarvis',
    role_zh: 'macOS 纯原生 Swift 6 / AppKit 常驻桌面端 (JarvisCore/JarvisApp -> /Applications/Jarvis.app)、Go 加密中继 (relay/)、契约镜像 (contracts/jarvis-v1) 与三大核心文档 (DESIGN/TASKS/OPERATIONS)',
    aliases: ['jarvis', '架构仓', '浮窗', '浮窗仓', '客户端', '客户端仓', '桌面端', 'mac端', 'jarvis.app', '原生客户端', '主仓', '文档仓', '中继仓', 'jarvis主仓']
  },
  {
    id: 'movies',
    canonical_alias: '下载区',
    tilde_path: '~/Movies',
    role_zh: '受控影视与媒体下载落盘区（硬守 >= 15 GiB 剩余磁盘保留线，aria2c + yt-dlp + ffprobe 验真）',
    aliases: ['下载区', '影视区', '电影目录', '视频目录', 'movies', '~/movies']
  },
  {
    id: 'downloads',
    canonical_alias: '默认下载目录',
    tilde_path: '~/Downloads',
    role_zh: 'macOS 日常下载与临时归档白名单目录',
    aliases: ['下载目录', 'downloads', '~/downloads']
  }
])

export const MAGPIE_WATERFALL_TIERS = Object.freeze([
  {
    tier: 1,
    id: 'expiring_48h',
    label_zh: '第一顺位：48h 临期优先池',
    policy_zh: '距离重置不足 48 小时且余量充裕的周期包优先消纳，零浪费过期额度'
  },
  {
    tier: 2,
    id: 'daily_free_flash',
    label_zh: '第二顺位：极速免费/高频主脑池',
    policy_zh: '默认内置主脑 auto/deepseek-v4.1-flash（优选 siliconflow / workbuddy 264ms 直连 + 14 池 HA 自动容灾）'
  },
  {
    tier: 3,
    id: 'subscription_pro',
    label_zh: '第三顺位：高配订阅重兵池',
    policy_zh: '跨多文件编码或 @双盲/@深度 按需调度 codex / antigravity (gemini, claude)，严守 <20% 短窗熔断保护线'
  },
  {
    tier: 4,
    id: 'payg_cash_fallback',
    label_zh: '第四顺位：按量现金兜底池',
    policy_zh: '仅在前三层均不可用且经额度护栏允许时兜底，涉及大额付费前必先询问确认'
  }
])

export const CORE_DAEMON_TOPOLOGY = Object.freeze([
  {id: 'hub', name: 'agent-console Hub', port: 42861, role_zh: 'Jarvis Core 中枢 HTTP/WS 与 SQLite WAL 账本'},
  {id: 'magpie', name: 'Magpie AI Gateway', port: 3425, role_zh: '本机回环多渠道模型网关（38 渠道 / 106 模型 / 14 池 HA）'},
  {id: 'pty-daemon', name: 'Go pty-daemon', port: null, role_zh: '隔离终端会话守护进程（2.2 MB arm64）'},
  {id: 'jarvis-mac', name: 'Jarvis.app', port: null, role_zh: 'macOS 菜单栏与全局热键浮窗客户端（M1 SEP Touch ID 核身）'}
])

function expandTildePath(tildePath, homeDir = os.homedir()) {
  const s = String(tildePath || '').trim()
  if (s === '~') return homeDir
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2))
  return path.resolve(s)
}

function toTildeDisplay(absPath, homeDir = os.homedir()) {
  const norm = path.resolve(String(absPath || ''))
  if (norm === homeDir) return '~'
  if (norm.startsWith(homeDir + path.sep)) {
    return `~/${norm.slice(homeDir.length + 1)}`
  }
  return norm
}

export class CustodyGraph {
  constructor({
    homeDir = os.homedir(),
    roots = null,
    quotaGuard = null,
    scanProjectsFn = scanProjects,
    cacheTtlMs = 60_000,
    nowFn = () => Date.now()
  } = {}) {
    this.homeDir = homeDir
    this.roots = roots
    this.quotaGuard = quotaGuard
    this.scanProjectsFn = scanProjectsFn
    this.cacheTtlMs = cacheTtlMs
    this.nowFn = nowFn
    this._cachedProjects = null
    this._cachedAt = 0
  }

  getProjects({force = false} = {}) {
    const now = this.nowFn()
    if (!force && this._cachedProjects && now - this._cachedAt < this.cacheTtlMs) {
      return this._cachedProjects
    }
    let scanned = []
    try {
      scanned = this.scanProjectsFn(this.roots ? {roots: this.roots, force} : {force}) || []
    } catch {
      scanned = []
    }
    this._cachedProjects = scanned.map(p => ({
      name: p.name,
      path: p.path,
      tilde_path: toTildeDisplay(p.path, this.homeDir),
      group: p.group || '项目',
      is_git: Boolean(p.is_git),
      branch: p.branch || null,
      dirty_count: Number(p.dirty_count || 0)
    }))
    this._cachedAt = now
    return this._cachedProjects
  }

  /**
   * Resolves a natural-language alias ("控制台", "浮窗", "架构仓", "下载区", project name, or ~/path)
   * into an exact local directory descriptor in < 1ms.
   */
  resolveWorkspace(queryOrAlias = '') {
    const raw = String(queryOrAlias || '').trim()
    const lower = raw.toLowerCase().replace(/^["'「『]|["'」』]$/g, '').trim()

    if (!lower) {
      const def = PRIMARY_WORKSPACE_ALIASES[0]
      return {
        matched: true,
        alias: def.canonical_alias,
        project_id: def.id,
        tilde_path: def.tilde_path,
        abs_path: expandTildePath(def.tilde_path, this.homeDir),
        role_zh: def.role_zh
      }
    }

    // 1. Direct primary alias match (exact or substring)
    for (const entry of PRIMARY_WORKSPACE_ALIASES) {
      if (
        entry.id === lower ||
        entry.tilde_path.toLowerCase() === lower ||
        entry.aliases.some(a => lower === a.toLowerCase())
      ) {
        const absPath = expandTildePath(entry.tilde_path, this.homeDir)
        return {
          matched: true,
          alias: entry.canonical_alias,
          project_id: entry.id,
          tilde_path: entry.tilde_path,
          abs_path: absPath,
          role_zh: entry.role_zh
        }
      }
    }

    for (const entry of PRIMARY_WORKSPACE_ALIASES) {
      if (entry.aliases.some(a => a.length >= 2 && lower.includes(a.toLowerCase()))) {
        const absPath = expandTildePath(entry.tilde_path, this.homeDir)
        return {
          matched: true,
          alias: entry.canonical_alias,
          project_id: entry.id,
          tilde_path: entry.tilde_path,
          abs_path: absPath,
          role_zh: entry.role_zh
        }
      }
    }

    // 2. Explicit ~/ or absolute path within homeDir
    if (raw.startsWith('~/') || raw === '~' || path.isAbsolute(raw)) {
      const absPath = expandTildePath(raw, this.homeDir)
      const normHome = path.resolve(this.homeDir)
      if (absPath === normHome || absPath.startsWith(normHome + path.sep)) {
        const matchedPrimary = PRIMARY_WORKSPACE_ALIASES.find(
          e => expandTildePath(e.tilde_path, this.homeDir) === absPath
        )
        return {
          matched: fs.existsSync(absPath),
          alias: matchedPrimary?.canonical_alias || path.basename(absPath) || '~',
          project_id: matchedPrimary?.id || path.basename(absPath),
          tilde_path: toTildeDisplay(absPath, this.homeDir),
          abs_path: absPath,
          role_zh: matchedPrimary?.role_zh || '用户本地受控目录'
        }
      }
    }

    // 3. Scanned 45-project registry lookup
    const projects = this.getProjects()
    const exactProj = projects.find(p => p.name.toLowerCase() === lower || p.tilde_path.toLowerCase() === lower)
    const fuzzyProj = exactProj || projects.find(p => lower.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(lower))
    if (fuzzyProj) {
      return {
        matched: true,
        alias: fuzzyProj.name,
        project_id: fuzzyProj.name,
        tilde_path: fuzzyProj.tilde_path,
        abs_path: fuzzyProj.path,
        role_zh: `${fuzzyProj.group} 本地工程仓`
      }
    }

    // Fallback to primary agent-console workspace
    const fallback = PRIMARY_WORKSPACE_ALIASES[0]
    return {
      matched: false,
      alias: fallback.canonical_alias,
      project_id: fallback.id,
      tilde_path: fallback.tilde_path,
      abs_path: expandTildePath(fallback.tilde_path, this.homeDir),
      role_zh: fallback.role_zh
    }
  }

  getWaterfallQuotaSummary() {
    const health = this.quotaGuard
      ? (typeof this.quotaGuard.getPoolHealth === 'function'
        ? this.quotaGuard.getPoolHealth()
        : this.quotaGuard.getSnapshot?.())
      : null
    return {
      tiers: MAGPIE_WATERFALL_TIERS,
      tightest_remaining_pct: health?.tightest_remaining_pct ?? null,
      protection_floor_pct: health?.protection_floor_pct ?? 20,
      protected_pools: health?.protected_pools ?? [],
      expiring_48h: health?.expiring_48h ?? []
    }
  }

  getSnapshot() {
    const projects = this.getProjects()
    return {
      primary_aliases: PRIMARY_WORKSPACE_ALIASES,
      project_count: projects.length,
      projects,
      daemons: CORE_DAEMON_TOPOLOGY,
      quota_waterfall: this.getWaterfallQuotaSummary()
    }
  }
}

/**
 * Pure static, deterministic workspace & asset topology block for Soul Compiler.
 * Contains ZERO timestamps, ZERO git SHAs, ZERO mutable numbers, and ZERO `/Users/<name>` paths
 * so `messages[0]` remains 100% byte-identical across turns and restarts!
 */
export function buildStaticCustodyDirectoryMarkdown() {
  const aliasLines = PRIMARY_WORKSPACE_ALIASES.map(
    a => `- 「${a.canonical_alias}」（同义词：${a.aliases.join(' / ')}） -> \`${a.tilde_path}\`：${a.role_zh}`
  )
  const tierLines = MAGPIE_WATERFALL_TIERS.map(
    t => `- Tier-${t.tier} ${t.label_zh}：${t.policy_zh}`
  )
  const daemonLines = CORE_DAEMON_TOPOLOGY.map(
    d => `- \`${d.name}\`${d.port ? ` (127.0.0.1:${d.port})` : ''}：${d.role_zh}`
  )
  return [
    '## 四、本机托管工作区与核心资产地图（自然语言别名直连，零猜测）',
    ...aliasLines,
    '',
    '### 常驻守护进程拓扑（严禁误杀）',
    ...daemonLines,
    '',
    '### Magpie 模型与配额四级消纳瀑布',
    ...tierLines
  ].join('\n')
}
