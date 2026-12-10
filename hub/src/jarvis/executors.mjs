import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {runJarvisAgentChatTurn, stripDirectivePrefix} from './agent-chat-runner.mjs'
import {ExecutorRegistry} from './executor-protocol.mjs'
import {verifyAndConsumeConfirmationToken} from './permissions.mjs'
import {
  buildWave2And3Manifests,
  deepSearchLocalDocsAndPhotos,
  executeWave2Or3Capability,
  JarvisGpuJobQueue
} from './wave3-executors.mjs'

function expandHome(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return path.resolve(s)
}

function canonicalRoot(rawRoot) {
  const abs = path.resolve(expandHome(rawRoot))
  try {
    return fs.existsSync(abs) ? fs.realpathSync(abs) : abs
  } catch {
    return abs
  }
}

function isWithinAllowedRoots(targetPath, allowedRoots) {
  const resolved = path.resolve(targetPath)
  return allowedRoots.some(root => {
    const absRoot = canonicalRoot(root)
    return resolved === absRoot || resolved.startsWith(absRoot + path.sep)
  })
}

function assertSafePathNoSymlinkEscape(rawPath, allowedRoots, {mustExist = true} = {}) {
  const expanded = expandHome(rawPath)
  if (!expanded) {
    throw Object.assign(new Error('目标路径不能为空'), {code: 'INVALID_PATH', status: 400})
  }
  const normalizedRoots = allowedRoots.map(canonicalRoot)
  if (mustExist) {
    if (!fs.existsSync(expanded)) {
      throw Object.assign(new Error(`目标路径不存在: ${path.basename(expanded)}`), {code: 'PATH_NOT_FOUND', status: 404})
    }
    const stat = fs.lstatSync(expanded)
    if (stat.isSymbolicLink()) {
      throw Object.assign(new Error('拒绝操作符号链接（防止路径逃逸）'), {code: 'SYMLINK_ESCAPE_BLOCKED', status: 403})
    }
    const real = fs.realpathSync(expanded)
    if (!isWithinAllowedRoots(real, normalizedRoots)) {
      throw Object.assign(new Error('真实路径超出白名单范围（防止软链逃逸）'), {code: 'REALPATH_ESCAPE_BLOCKED', status: 403})
    }
    return real
  } else {
    // Walk up to nearest existing ancestor to resolve symlinks (e.g. macOS /var -> /private/var)
    let ancestor = path.dirname(expanded)
    const tail = [path.basename(expanded)]
    while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
      tail.unshift(path.basename(ancestor))
      ancestor = path.dirname(ancestor)
    }
    const realAncestor = fs.existsSync(ancestor) ? fs.realpathSync(ancestor) : ancestor
    const realTarget = path.join(realAncestor, ...tail)
    if (!isWithinAllowedRoots(realTarget, normalizedRoots)) {
      throw Object.assign(new Error('目标路径超出执行器白名单目录范围'), {code: 'PATH_OUTSIDE_WHITELIST', status: 403})
    }
    return realTarget
  }
}

function scanDirectorySizes(rootDir, {maxEntries = 12, maxDepth = 2} = {}) {
  const entries = []
  function dirSize(dir, depth) {
    let total = 0
    let list = []
    try {
      list = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      return 0
    }
    for (const item of list) {
      if (item.isSymbolicLink()) continue
      const full = path.join(dir, item.name)
      try {
        if (item.isDirectory()) {
          const sub = depth < maxDepth ? dirSize(full, depth + 1) : 0
          total += sub
          if (depth === 0) entries.push({name: item.name, kind: 'dir', bytes: sub})
        } else if (item.isFile()) {
          const st = fs.statSync(full)
          total += st.size
          if (depth === 0) entries.push({name: item.name, kind: 'file', bytes: st.size})
        }
      } catch {}
    }
    return total
  }
  const totalBytes = dirSize(rootDir, 0)
  entries.sort((a, b) => b.bytes - a.bytes)
  return {total_bytes: totalBytes, top_entries: entries.slice(0, maxEntries)}
}

function searchFilesInDir(rootDir, keyword, {maxResults = 25, maxDepth = 4} = {}) {
  const needle = String(keyword || '').trim().toLowerCase()
  const matches = []
  function walk(dir, depth) {
    if (depth > maxDepth || matches.length >= maxResults) return
    let list = []
    try {
      list = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      return
    }
    for (const item of list) {
      if (matches.length >= maxResults) break
      if (item.name.startsWith('.git') || item.name === 'node_modules') continue
      if (item.isSymbolicLink()) continue
      const full = path.join(dir, item.name)
      const rel = path.relative(rootDir, full)
      if (!needle || item.name.toLowerCase().includes(needle)) {
        try {
          const st = fs.statSync(full)
          matches.push({relative_path: rel, kind: item.isDirectory() ? 'dir' : 'file', bytes: st.size})
        } catch {}
      }
      if (item.isDirectory()) walk(full, depth + 1)
    }
  }
  walk(rootDir, 0)
  return matches
}

function inferMacRootDirFromPrompt(prompt, allowedRoots) {
  const text = String(prompt || '')
  const tildeMatch = text.match(/~\/[A-Za-z0-9._/-]+/)
  if (tildeMatch) {
    const raw = tildeMatch[0].replace(/[，。,.;；:：)）]+$/, '')
    const abs = expandHome(raw)
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return abs
    const parent = path.dirname(abs)
    if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) return parent
  }
  if (/(desktop|桌面)/i.test(text)) {
    const hit = allowedRoots.find(r => path.basename(r).toLowerCase() === 'desktop')
    if (hit) return hit
  }
  if (/(documents|文稿|文档目录)/i.test(text)) {
    const hit = allowedRoots.find(r => path.basename(r).toLowerCase() === 'documents')
    if (hit) return hit
  }
  if (/(downloads|下载目录|下载)/i.test(text)) {
    const hit = allowedRoots.find(r => path.basename(r).toLowerCase() === 'downloads')
    if (hit) return hit
  }
  return allowedRoots[0]
}

function inferSearchKeywordFromPrompt(prompt) {
  const text = String(prompt || '').trim()
  const quoted = text.match(/[「"'`]([^」"'`]{1,40})[」"'`]/)
  if (quoted) return quoted[1].trim()
  const aboutMatch = text.match(/关于\s*([A-Za-z0-9._\u4e00-\u9fa5-]{1,24}?)(?:\s*(?:的|文件|照片|图片|文档|合同|日志|报告|记录)|\s|$)/)
  if (aboutMatch) return aboutMatch[1].trim()
  const ext = text.match(/\b([a-z0-9_-]+\.[a-z0-9]{1,5}|\.[a-z0-9]{1,5})\b/i)
  if (ext) return ext[1].trim()
  const afterFind = text.match(/(?:查找|搜索|找一下|找)\s*(?:本地|电脑|目录|里|中|的|包含|关于|名[称为叫]?)?\s*([A-Za-z0-9._\u4e00-\u9fa5-]{2,24}?)(?:\s*(?:文件|照片|图片|文档|日志|报告|记录)|\s|$)/)
  if (afterFind) {
    const candidate = afterFind[1].replace(/^(本地|文件|一下|目录|下载|桌面|文稿|文档|照片)/, '').trim()
    if (candidate) return candidate
  }
  return ''
}

function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

export function buildWave1Manifests() {
  return [
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'agent-pool-executor',
      display_name: '多 Agent 直连执行池（Codex / Gemini / DSH / Claude / 生图）',
      asset_category: 'agent_pool',
      onboarding_wave: 'wave_1_m1_m2',
      executor_type: 'agent',
      node_id: 'mac-primary',
      transport: 'local_process',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'agent.qa.answer',
          description: '只读问答与分析（直连 Codex / Gemini / DSH / Claude 原生会话）',
          risk_level: 'L0',
          input_schema: {type: 'object', required: ['prompt'], properties: {prompt: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'none',
          timeout_seconds: 180
        },
        {
          capability_id: 'agent.content.generate',
          description: '内容写作与生图生成（产物强制隔离落盘 outputs/）',
          risk_level: 'L1',
          input_schema: {type: 'object', required: ['prompt'], properties: {prompt: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'isolated_outputs',
          timeout_seconds: 300
        },
        {
          capability_id: 'agent.code.worktree_edit',
          description: '编程改动（隔离 Worktree，codex 原生防嵌套 Seatbelt）',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['prompt'], properties: {prompt: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'git_worktree',
          timeout_seconds: 600
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'magpie-quota-executor',
      display_name: 'Magpie 额度与渠道监控执行器',
      asset_category: 'magpie_quota',
      onboarding_wave: 'wave_1_m1_m2',
      executor_type: 'device',
      node_id: 'mac-primary',
      transport: 'loopback_http_ws',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 15,
      capabilities: [
        {
          capability_id: 'magpie.quota.read',
          description: '只读查询 Magpie 实时水位、48h 临期池与消耗统计',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {include_samples: {type: 'boolean'}}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 15
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'mac-local-executor',
      display_name: 'Mac 主力机受控执行器',
      asset_category: 'mac_host',
      onboarding_wave: 'wave_1_m1_m2',
      executor_type: 'device',
      node_id: 'mac-primary',
      transport: 'loopback_http_ws',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'mac.disk.scan',
          description: '只读扫描白名单目录磁盘占用 Top 排行',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {root_dir: {type: 'string'}}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 60
        },
        {
          capability_id: 'mac.files.search',
          description: '在白名单目录内只读搜索文件',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {root_dir: {type: 'string'}, keyword: {type: 'string'}}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 60
        },
        {
          capability_id: 'mac.files.move',
          description: '在白名单目录内整理移动文件并记录无损回滚快照',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['moves'], properties: {moves: {type: 'array'}}},
          supports_async_progress: false,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        },
        {
          capability_id: 'mac.files.trash',
          description: '将明确确认的文件移入废纸篓（执行器二次校验 L3 令牌）',
          risk_level: 'L3',
          input_schema: {type: 'object', required: ['paths'], properties: {paths: {type: 'array'}}},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 60
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'knowledge-index-executor',
      display_name: '任务历史与本地报告索引执行器',
      asset_category: 'knowledge_index',
      onboarding_wave: 'wave_1_m1_m2',
      executor_type: 'device',
      node_id: 'mac-primary',
      transport: 'loopback_http_ws',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 60,
      capabilities: [
        {
          capability_id: 'knowledge.search',
          description: '只读检索 Jarvis 任务历史与输出报告摘要',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {query: {type: 'string'}}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'knowledge.docs_photos.search',
          description: '本地只读深度索引白名单文档与照片（按关键词/日期/标签，默认敏感数据）',
          risk_level: 'L0',
          input_schema: {
            type: 'object',
            properties: {
              query: {type: 'string'},
              media_type: {type: 'string'},
              date_prefix: {type: 'string'},
              tag: {type: 'string'}
            }
          },
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 60
        },
        {
          capability_id: 'knowledge.archive.organize',
          description: '将匹配的本地文档或照片整理归档至受控目录（L2 自动回滚快照）',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['moves'], properties: {moves: {type: 'array'}}},
          supports_async_progress: false,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        }
      ],
      mcp_bridge: null
    }
  ]
}

export class JarvisWave1Executors {
  constructor({
    jarvisLedger,
    memoryStore = null,
    quotaGuard,
    hubLedger = null,
    hubDispatcher = null,
    allowedMacRoots = null,
    trashDir = null,
    signingSecret,
    executorConsumedNonces = new Set(),
    agentRunner = null,
    agentSessionManager = null,
    scopedKeyPool = null,
    onTransientEvent = null,
    relayBridge = null,
    remoteAdapters = {},
    gpuQueue = null
  }) {
    this.jarvisLedger = jarvisLedger
    this.memoryStore = memoryStore || null
    this.quotaGuard = quotaGuard
    this.hubLedger = hubLedger
    this.hubDispatcher = hubDispatcher
    this.allowedMacRoots = Array.isArray(allowedMacRoots) && allowedMacRoots.length > 0
      ? allowedMacRoots.map(r => path.resolve(expandHome(r)))
      : [
          path.join(os.homedir(), 'Downloads'),
          path.join(os.homedir(), 'Desktop'),
          path.join(os.homedir(), 'Documents')
        ]
    this.trashDir = trashDir ? path.resolve(expandHome(trashDir)) : path.join(os.homedir(), '.Trash')
    this.signingSecret = signingSecret
    this.executorConsumedNonces = executorConsumedNonces
    this.agentRunner = typeof agentRunner === 'function' ? agentRunner : null
    this.agentSessionManager = agentSessionManager || null
    this.scopedKeyPool = scopedKeyPool || null
    this.onTransientEvent = typeof onTransientEvent === 'function' ? onTransientEvent : null
    this.relayBridge = relayBridge || null
    this.remoteAdapters = remoteAdapters || {}
    this.gpuQueue = gpuQueue || new JarvisGpuJobQueue()

    this.registry = new ExecutorRegistry()
    for (const manifest of [...buildWave1Manifests(), ...buildWave2And3Manifests()]) {
      this.registry.register(manifest)
    }
  }

  listManifests() {
    return this.registry.listByWave()
  }

  getAssetsHealth() {
    const queueSummary = this.relayBridge ? this.relayBridge.summaryByDevice() : {relay_url_configured: false, by_device: []}
    const queueMap = new Map(queueSummary.by_device.map(r => [r.target_device, r]))
    const manifests = this.listManifests()
    const assets = manifests.map(m => {
      const adapter = this.remoteAdapters?.[m.executor_id] || null
      const q = queueMap.get(m.node_id) || {queued_count: 0, delivered_count: 0, expired_count: 0}
      const isLocalWave1 = m.onboarding_wave === 'wave_1_m1_m2'
      let status = isLocalWave1 ? 'online' : 'standby_relay'
      if (adapter && typeof adapter.online === 'boolean') {
        status = adapter.online ? 'online' : 'offline_queued'
      } else if (m.executor_id === 'gpu-job-executor' && this.gpuQueue.list().length > 0) {
        status = 'online'
      }
      return {
        executor_id: m.executor_id,
        display_name: m.display_name,
        asset_category: m.asset_category,
        onboarding_wave: m.onboarding_wave,
        node_id: m.node_id,
        transport: m.transport,
        status,
        allow_raw_shell: m.allow_raw_shell,
        allow_raw_ssh: m.allow_raw_ssh,
        capability_count: m.capabilities.length,
        offline_queue_depth: q.queued_count,
        offline_delivered_count: q.delivered_count,
        offline_expired_count: q.expired_count
      }
    })
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      total_asset_categories: new Set(assets.map(a => a.asset_category)).size,
      relay_url_configured: queueSummary.relay_url_configured,
      gpu_active_jobs: this.gpuQueue.list(),
      assets
    }
  }

  async executeCapability({
    task,
    capabilityId,
    executorId,
    args = {},
    confirmationToken = null,
    expectedActionScope = null,
    signal = null,
    nowMs = Date.now()
  }) {
    const started = Date.now()

    if (capabilityId === 'magpie.quota.read') {
      const snap = this.quotaGuard.getSnapshot()
      const lines = [
        `### Magpie 实时额度概览`,
        `- 采样时间：\`${snap.collected_at}\``,
        `- 最紧窗口余量：${snap.tightest_remaining_pct !== null ? `**${Math.round(snap.tightest_remaining_pct)}%**` : '暂无在线窗口读数'}（保护线 \`<${snap.protection_floor_pct}%\`）`,
        `- 触发短窗保护池：${snap.protected_pools.length} 个`,
        `- 48h 临期优先池：${snap.expiring_48h.length} 个`
      ]
      for (const p of snap.pools.slice(0, 8)) {
        lines.push(`  - \`${p.provider}\` / ${p.window}：${p.remaining_pct !== null ? `${Math.round(p.remaining_pct)}%` : '--'}${p.hours_until_reset !== null ? `（约 ${p.hours_until_reset}h 后重置）` : ''}`)
      }
      if (snap.spend_by_executor.length > 0) {
        lines.push('', '#### Jarvis 累计任务消耗')
        for (const row of snap.spend_by_executor.slice(0, 6)) {
          lines.push(`  - \`${row.executor_id}\`：${row.task_count} 次任务 · ${row.input_tokens + row.output_tokens} tokens · $${row.estimated_cost_usd}`)
        }
      }
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-magpie',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'knowledge.search') {
      const query = String(args.query || task.original_prompt || '').replace(/(查一下|搜索|查找|历史任务|任务历史)/g, '').trim()
      const hits = this.jarvisLedger.searchTasks(query, 10).filter(t => t.task_id !== task.task_id)
      const lines = [
        `### 任务历史检索结果（共命中 ${hits.length} 条）`
      ]
      for (const hit of hits) {
        lines.push(`- \`${hit.task_id}\` [${hit.status}] ${hit.original_prompt.slice(0, 80)}（执行者：${hit.routing_decision?.target_executor || '未路由'}）`)
      }
      if (hits.length === 0) lines.push('- 暂无匹配的既有 Jarvis 任务记录。')
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-knowledge',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'knowledge.docs_photos.search') {
      const mediaType = args.media_type || (/(照片|图片|相册|截图|photo|image)/i.test(task.original_prompt) ? 'photo' : (/(文档|报告|合同|发票|doc|pdf)/i.test(task.original_prompt) ? 'doc' : 'all'))
      const dateMatch = String(args.date_prefix || '').trim() || (String(task.original_prompt || '').match(/\b(20\d{2}(?:-\d{2}(?:-\d{2})?)?)\b/)?.[1] || '')
      const query = String(args.query ?? inferSearchKeywordFromPrompt(task.original_prompt) ?? '').trim()
      const hits = deepSearchLocalDocsAndPhotos({
        roots: this.allowedMacRoots,
        query,
        mediaType,
        datePrefix: dateMatch,
        tag: args.tag || '',
        cfg: this.jarvisLedger.cfg
      })
      const lines = [
        `### 本地文档与照片深度检索（L0 · 默认敏感数据，本机 0 上云）`,
        `- 检索范围：白名单目录（${this.allowedMacRoots.map(r => `\`${path.basename(r)}\``).join(' / ')}）· 类型：\`${mediaType}\`${query ? ` · 关键词：\`${query}\`` : ''}${dateMatch ? ` · 日期：\`${dateMatch}\`` : ''}`,
        `- 命中 **${hits.length}** 项（均标记 \`default_sensitive: true\`，如需外发云端分析将先提示并支持 \`@本地\`）`
      ]
      for (const h of hits.slice(0, 15)) {
        lines.push(`  - [${h.media_type === 'photo' ? '照片' : '文档'}] \`${h.root_label}/${h.relative_path}\` (${h.modified_date} · ${formatBytes(h.bytes)} · 标签: ${h.tags.slice(0, 3).join('/')})${h.snippet ? ` — ${h.snippet}` : ''}`)
      }
      const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
        filename: 'local-docs-photos-index.json',
        kind: 'report',
        mimeType: 'application/json',
        content: JSON.stringify({media_type: mediaType, query, date_prefix: dateMatch, default_sensitive: true, count: hits.length, hits}, null, 2)
      })
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [artifact],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'local-knowledge', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (capabilityId === 'knowledge.archive.organize') {
      const moves = Array.isArray(args.moves) ? args.moves : []
      if (moves.length === 0) {
        throw Object.assign(new Error('归档整理需要提供至少一条 {from, to} 映射'), {code: 'EMPTY_MOVES', status: 400})
      }
      const executed = []
      for (const mv of moves) {
        const src = assertSafePathNoSymlinkEscape(mv.from, this.allowedMacRoots, {mustExist: true})
        const dst = assertSafePathNoSymlinkEscape(mv.to, this.allowedMacRoots, {mustExist: false})
        if (fs.existsSync(dst)) {
          throw Object.assign(new Error(`归档目标已存在，拒绝覆盖: ${path.basename(dst)}`), {code: 'DESTINATION_EXISTS', status: 409})
        }
        fs.mkdirSync(path.dirname(dst), {recursive: true})
        fs.renameSync(src, dst)
        executed.push({from: src, to: dst})
      }
      const snapshotId = this.jarvisLedger.saveRollbackSnapshot({
        taskId: task.task_id,
        capabilityId: 'knowledge.archive.organize',
        moves: executed,
        nowMs
      })
      return {
        summary_markdown: `### 本地文档/照片受控归档完成（L2 可回滚）\n- 共安全归档 **${executed.length}** 项\n- 回滚快照编号：\`${snapshotId}\`（支持一键无损还原）`,
        artifacts: [],
        reversible_snapshot_id: snapshotId,
        quota_usage: {pool_name: 'local-knowledge', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (['android-device-executor', 'win-worker-executor', 'cloud-server-executor', 'gpu-job-executor'].includes(executorId)) {
      return executeWave2Or3Capability({
        capabilityId,
        executorId,
        task,
        args,
        confirmationToken,
        expectedActionScope,
        signingSecret: this.signingSecret,
        consumedNonces: this.executorConsumedNonces,
        relayBridge: this.relayBridge,
        remoteAdapters: this.remoteAdapters,
        gpuQueue: this.gpuQueue,
        nowMs
      })
    }

    if (capabilityId === 'mac.disk.scan') {
      const requestedDir = args.root_dir || inferMacRootDirFromPrompt(task.original_prompt, this.allowedMacRoots)
      const safeRoot = assertSafePathNoSymlinkEscape(requestedDir, this.allowedMacRoots, {mustExist: true})
      const result = scanDirectorySizes(safeRoot)
      const lines = [
        `### Mac 磁盘空间只读分析（L0）`,
        `- 扫描范围：\`${path.basename(safeRoot)}\`（白名单受控目录）`,
        `- 总计占用：**${formatBytes(result.total_bytes)}**`
      ]
      for (const item of result.top_entries.slice(0, 10)) {
        lines.push(`  - [${item.kind === 'dir' ? '目录' : '文件'}] \`${item.name}\` — ${formatBytes(item.bytes)}`)
      }
      const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
        filename: 'disk-scan.json',
        kind: 'report',
        mimeType: 'application/json',
        content: JSON.stringify(result, null, 2)
      })
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [artifact],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-device',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'mac.files.search') {
      const requestedDir = args.root_dir || inferMacRootDirFromPrompt(task.original_prompt, this.allowedMacRoots)
      const safeRoot = assertSafePathNoSymlinkEscape(requestedDir, this.allowedMacRoots, {mustExist: true})
      const keyword = String(args.keyword || inferSearchKeywordFromPrompt(task.original_prompt) || '').trim()
      const hits = searchFilesInDir(safeRoot, keyword)
      const lines = [
        `### Mac 本地文件只读搜索（L0）`,
        `- 搜索目录：\`${path.basename(safeRoot)}\`${keyword ? ` · 关键词：\`${keyword}\`` : ''} · 命中 **${hits.length}** 项`
      ]
      for (const h of hits.slice(0, 15)) {
        lines.push(`  - \`${h.relative_path}\` (${formatBytes(h.bytes)})`)
      }
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-device',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'mac.files.move') {
      const moves = Array.isArray(args.moves) ? args.moves : []
      if (moves.length === 0) {
        throw Object.assign(new Error('文件整理移动需要提供至少一条 {from, to} 映射'), {code: 'EMPTY_MOVES', status: 400})
      }
      const executed = []
      for (const mv of moves) {
        const src = assertSafePathNoSymlinkEscape(mv.from, this.allowedMacRoots, {mustExist: true})
        const dst = assertSafePathNoSymlinkEscape(mv.to, this.allowedMacRoots, {mustExist: false})
        if (fs.existsSync(dst)) {
          throw Object.assign(new Error(`目标路径已存在，拒绝覆盖: ${path.basename(dst)}`), {code: 'DESTINATION_EXISTS', status: 409})
        }
        fs.mkdirSync(path.dirname(dst), {recursive: true})
        fs.renameSync(src, dst)
        executed.push({from: src, to: dst})
      }
      const snapshotId = this.jarvisLedger.saveRollbackSnapshot({
        taskId: task.task_id,
        capabilityId: 'mac.files.move',
        moves: executed,
        nowMs
      })
      const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
        filename: 'move-manifest.json',
        kind: 'report',
        mimeType: 'application/json',
        content: JSON.stringify({snapshot_id: snapshotId, count: executed.length}, null, 2)
      })
      return {
        summary_markdown: `### Mac 受控文件整理完成（L2 可回滚）\n- 共安全移动 **${executed.length}** 项文件\n- 回滚快照编号：\`${snapshotId}\`（支持一键无损还原）`,
        artifacts: [artifact],
        reversible_snapshot_id: snapshotId,
        quota_usage: {
          pool_name: 'local-device',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'mac.files.trash') {
      // Executor-side SECOND enforcement layer (Red Line #3 & W-10 TOCTOU guard)
      if (!confirmationToken) {
        throw Object.assign(new Error('执行器本地二次校验拒绝：L3 删除动作缺少一次性确认令牌'), {code: 'EXECUTOR_L3_TOKEN_REQUIRED', status: 403})
      }
      const verify = verifyAndConsumeConfirmationToken({
        token: confirmationToken,
        expectedTaskId: task.task_id,
        expectedStepId: confirmationToken.step_id,
        expectedRiskLevel: 'L3',
        expectedActionScope: expectedActionScope || confirmationToken.action_scope,
        expectedDeviceId: 'mac-primary',
        secretKey: this.signingSecret,
        consumedNonces: this.executorConsumedNonces,
        nowMs
      })
      if (!verify.ok) {
        throw Object.assign(new Error(`执行器本地二次验签拒绝：${verify.reason}`), {code: verify.code, status: 403})
      }

      const paths = Array.isArray(args.paths) ? args.paths : []
      if (paths.length === 0) {
        throw Object.assign(new Error('L3 清理缺少明确的目标文件列表'), {code: 'EMPTY_TRASH_PATHS', status: 400})
      }
      fs.mkdirSync(this.trashDir, {recursive: true})
      const trashed = []
      for (const raw of paths) {
        const src = assertSafePathNoSymlinkEscape(raw, this.allowedMacRoots, {mustExist: true})
        const destName = `${Date.now()}-${path.basename(src)}`
        const dst = path.join(this.trashDir, destName)
        fs.renameSync(src, dst)
        trashed.push({original_name: path.basename(src), trash_name: destName})
      }
      return {
        summary_markdown: `### Mac L3 受控清理已完成\n- 通过 Core 与执行器双重验签放行\n- 已将 **${trashed.length}** 个确认目标移入废纸篓：${trashed.map(t => `\`${t.original_name}\``).join('、')}`,
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-device',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    // Agent Pool execution (Codex / Gemini[agy] / DSH / Claude / Image)
    return this._executeAgentPool({task, capabilityId, executorId, args, started, signal, nowMs})
  }

  rollbackSnapshot(snapshotId) {
    const snap = this.jarvisLedger.getRollbackSnapshot(snapshotId)
    if (!snap) {
      throw Object.assign(new Error(`回滚快照不存在: ${snapshotId}`), {code: 'SNAPSHOT_NOT_FOUND', status: 404})
    }
    if (snap.rolled_back_at) {
      throw Object.assign(new Error(`回滚快照已还原过: ${snapshotId}`), {code: 'SNAPSHOT_ALREADY_ROLLED_BACK', status: 409})
    }
    for (let i = snap.moves.length - 1; i >= 0; i--) {
      const {from, to} = snap.moves[i]
      const cur = assertSafePathNoSymlinkEscape(to, this.allowedMacRoots, {mustExist: true})
      const orig = assertSafePathNoSymlinkEscape(from, this.allowedMacRoots, {mustExist: false})
      fs.mkdirSync(path.dirname(orig), {recursive: true})
      fs.renameSync(cur, orig)
    }
    this.jarvisLedger.markSnapshotRolledBack(snapshotId)
    return {snapshot_id: snapshotId, restored_count: snap.moves.length}
  }

  async _executeAgentPool({task, capabilityId, executorId, args, started, signal = null, nowMs = Date.now()}) {
    const targetAgent = executorId || task.routing_decision?.target_executor || 'dsh'
    const isLocalHardBlock = Boolean(args?.local_only_hard_block || task.routing_decision?.orchestration_mode === 'local')
    const cloudTargets = new Set(['codex', 'gemini', 'claude', 'image', 'codex-readonly'])
    if (isLocalHardBlock && cloudTargets.has(String(targetAgent).toLowerCase())) {
      throw Object.assign(
        new Error(`@本地 隐私模式网络层硬拦截：严禁向云端执行者 ${targetAgent} 外发任何字节`),
        {code: 'LOCAL_PRIVACY_EGRESS_BLOCKED', status: 403}
      )
    }

    // BUG-04 guard: codex uses native sandbox flags, NEVER outer nested Seatbelt
    const sandboxStrategy = targetAgent === 'codex' ? 'codex_native_no_nested_seatbelt' : 'cli_aware_sandbox'
    const channel = targetAgent === 'gemini' ? 'agy' : (targetAgent === 'dsh' ? 'local-loopback' : 'magpie')
    const externalConversationId = task.external_conversation_id || `conv-${task.task_id}`

    // Budgeted local-first memory context assembly (never logs raw memory plaintext)
    const memoryInjection = targetAgent !== 'image' && this.memoryStore && typeof this.memoryStore.buildContextInjection === 'function'
      ? this.memoryStore.buildContextInjection({
          prompt: stripDirectivePrefix(task?.original_prompt || ''),
          taskId: task?.task_id || null,
          conversationId: task?.external_conversation_id || null,
          scope: args?.memory_scope ?? null,
          scopes: args?.memory_scopes ?? null,
          tags: args?.memory_tags ?? [],
          budgetBytes: args?.memory_budget_bytes ?? null,
          enabledOverride: args?.memory_injection_enabled ?? null,
          nowMs
        })
      : null

    if (this.agentRunner) {
      const res = await this.agentRunner({
        task,
        capabilityId,
        targetAgent,
        channel,
        sandboxStrategy,
        hubTaskId: null,
        args,
        signal,
        onTransientEvent: this.onTransientEvent,
        memoryInjection,
        memoryBlock: memoryInjection?.injected ? memoryInjection.text : '',
        memoryContext: memoryInjection?.meta || null
      })
      const artifacts = []
      if (res?.output_markdown) {
        artifacts.push(this.jarvisLedger.writeOutputArtifact(task.task_id, {
          filename: res.output_filename || 'result.md',
          kind: capabilityId === 'agent.code.worktree_edit' ? 'diff' : 'markdown',
          mimeType: 'text/markdown',
          content: res.output_markdown
        }))
      }
      return {
        hub_task_id: null,
        external_conversation_id: externalConversationId,
        summary_markdown: res?.summary_markdown || '执行完成',
        artifacts,
        reversible_snapshot_id: res?.reversible_snapshot_id ?? null,
        first_frame_ms: res?.first_frame_ms ?? null,
        memory_context: memoryInjection?.meta || null,
        quota_usage: {
          pool_name: res?.pool_name || `${targetAgent}-${channel}`,
          input_tokens: Number(res?.input_tokens || 0),
          output_tokens: Number(res?.output_tokens || 0),
          estimated_cost_usd: Number(res?.estimated_cost_usd || 0),
          quota_pct_delta: Number(res?.quota_pct_delta || 0),
          duration_ms: Number.isFinite(Number(res?.duration_ms)) ? Number(res.duration_ms) : (Date.now() - started),
          breakdown: []
        }
      }
    }

    // Direct real Agent conversational execution (Adaptive Fast-Lane Magpie SSE <-> Deep-Lane Native Persistent Sessions)
    const chatRes = await runJarvisAgentChatTurn({
      task,
      targetAgent,
      capabilityId,
      args,
      jarvisLedger: this.jarvisLedger,
      memoryStore: this.memoryStore,
      memoryInjection,
      hubDispatcher: this.hubDispatcher,
      agentSessionManager: this.agentSessionManager,
      scopedKeyPool: this.scopedKeyPool,
      onTransientEvent: this.onTransientEvent,
      signal
    })

    const replyText = String(chatRes?.summary_markdown || '').trim() || '已完成处理。'
    const extraArtifacts = Array.isArray(chatRes?.artifacts) ? chatRes.artifacts : []
    const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
      filename: 'reply.md',
      kind: 'markdown',
      mimeType: 'text/markdown',
      content: chatRes?.output_markdown || replyText
    })

    return {
      hub_task_id: null,
      external_conversation_id: externalConversationId,
      summary_markdown: replyText,
      artifacts: [...extraArtifacts, artifact],
      reversible_snapshot_id: null,
      first_frame_ms: chatRes?.first_frame_ms ?? null,
      memory_context: memoryInjection?.meta || null,
      quota_usage: {
        pool_name: chatRes?.pool_name || `${targetAgent}-${channel}`,
        input_tokens: Number(chatRes?.input_tokens || 0),
        output_tokens: Number(chatRes?.output_tokens || 0),
        estimated_cost_usd: Number(chatRes?.estimated_cost_usd || 0),
        quota_pct_delta: 0,
        duration_ms: Date.now() - started,
        breakdown: []
      }
    }
  }
}
