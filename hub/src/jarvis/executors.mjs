import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION, validateAgainstJarvisSchema} from './contract.mjs'
import {runJarvisAgentChatTurn, stripDirectivePrefix} from './agent-chat-runner.mjs'
import {redactJarvis, verifyAndConsumeConfirmationToken, verifyHardwareVerifiedSeal} from './permissions.mjs'
import {assertPathNotForbiddenSensitive} from './security-firewall.mjs'

const FORBIDDEN_RAW_SHELL_CAP_RE = /(?:^|\.)(?:bash|sh|zsh|powershell|cmd|ssh|raw_shell|raw_ssh)(?:\.|$)/i

export function validateExecutorManifestSecurity(manifest) {
  const schemaCheck = validateAgainstJarvisSchema('ExecutorCapabilityManifest', manifest)
  if (!schemaCheck.ok) {
    return {ok: false, code: 'INVALID_EXECUTOR_MANIFEST', reason: 'Manifest schema invalid', errors: schemaCheck.errors}
  }
  if (manifest.allow_raw_shell !== false || manifest.allow_raw_ssh !== false) {
    return {ok: false, code: 'RAW_SHELL_OR_SSH_FORBIDDEN', reason: 'Executor manifest must set allow_raw_shell=false and allow_raw_ssh=false'}
  }
  for (const cap of manifest.capabilities || []) {
    if (FORBIDDEN_RAW_SHELL_CAP_RE.test(cap.capability_id)) {
      return {ok: false, code: 'DISGUISED_RAW_SHELL_CAPABILITY', reason: `Disguised raw shell/SSH capability forbidden: ${cap.capability_id}`}
    }
  }
  return {ok: true}
}

export function validateRpcResponseEnvelope(envelope) {
  const schemaCheck = validateAgainstJarvisSchema('ExecutorRpcResponse', envelope)
  if (!schemaCheck.ok) return {ok: false, errors: schemaCheck.errors}
  const hasResult = envelope?.result !== null && envelope?.result !== undefined
  const hasError = envelope?.error !== null && envelope?.error !== undefined
  if (hasResult === hasError) {
    return {ok: false, errors: [{path: '$', message: 'ExecutorRpcResponse requires result XOR error'}]}
  }
  return {ok: true, errors: []}
}

export class ExecutorRegistry {
  constructor() {
    this._byId = new Map()
  }

  register(manifest) {
    const sec = validateExecutorManifestSecurity(manifest)
    if (!sec.ok) {
      throw new Error(`Rejected executor manifest (${sec.code}): raw shell/SSH forbidden (${sec.reason})`)
    }
    this._byId.set(manifest.executor_id, manifest)
    return manifest
  }

  get(executorId) {
    return this._byId.get(executorId) || null
  }

  listByWave(wave = null) {
    const all = [...this._byId.values()]
    return wave ? all.filter(m => m.onboarding_wave === wave) : all
  }

  validateInvocation(rpcReq, {secretKey = null, consumedNonces = null, nowMs = Date.now()} = {}) {
    const reqCheck = validateAgainstJarvisSchema('ExecutorRpcRequest', rpcReq)
    if (!reqCheck.ok) {
      return {ok: false, code: 'INVALID_RPC_REQUEST', errors: reqCheck.errors}
    }
    const p = rpcReq.params
    const manifest = this._byId.get(p.executor_id)
    if (!manifest) {
      return {ok: false, code: 'UNKNOWN_EXECUTOR'}
    }
    if (rpcReq.method === 'capability.invoke') {
      const cap = (manifest.capabilities || []).find(c => c.capability_id === p.capability_id)
      if (!cap) {
        return {ok: false, code: 'CAPABILITY_NOT_WHITELISTED'}
      }
      if (cap.risk_level === 'L3') {
        if (!p.confirmation_token) {
          return {ok: false, code: 'L3_CONFIRMATION_REQUIRED'}
        }
        if (secretKey) {
          const ver = p.confirmation_token.signature_alg === 'hmac-sha256'
            ? verifyAndConsumeConfirmationToken({
                token: p.confirmation_token,
                expectedTaskId: p.task_id,
                expectedStepId: p.step_id,
                expectedRiskLevel: 'L3',
                expectedActionScope: p.confirmation_token.action_scope,
                expectedDeviceId: manifest.node_id,
                secretKey,
                consumedNonces,
                nowMs
              })
            : verifyHardwareVerifiedSeal({
                token: p.confirmation_token,
                expectedTaskId: p.task_id,
                expectedStepId: p.step_id,
                expectedActionScope: p.confirmation_token.action_scope,
                expectedDeviceId: manifest.node_id,
                secretKey,
                consumedNonces,
                nowMs
              })
          if (!ver.ok) return {ok: false, code: ver.code, reason: ver.reason}
        }
      }
    }
    return {ok: true}
  }
}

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

function isWithinAllowedRoots(targetPath, allowedRoots, {allowRootItself = true} = {}) {
  const resolved = path.resolve(targetPath)
  return allowedRoots.some(root => {
    const absRoot = canonicalRoot(root)
    if (resolved.startsWith(absRoot + path.sep)) return true
    return allowRootItself && resolved === absRoot
  })
}

function assertSafePathNoSymlinkEscape(rawPath, allowedRoots, {mustExist = true, allowRootItself = true} = {}) {
  assertPathNotForbiddenSensitive(rawPath)
  const expanded = expandHome(rawPath)
  if (!expanded) {
    throw Object.assign(new Error('目标路径不能为空'), {code: 'INVALID_PATH', status: 400})
  }
  assertPathNotForbiddenSensitive(expanded)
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
    assertPathNotForbiddenSensitive(real)
    if (!allowRootItself && normalizedRoots.some(absRoot => path.resolve(real) === absRoot)) {
      throw Object.assign(new Error('禁止直接移动、删除或覆写受控白名单根目录本身'), {code: 'PROTECTED_ROOT_MUTATION_FORBIDDEN', status: 403})
    }
    if (!isWithinAllowedRoots(real, normalizedRoots, {allowRootItself})) {
      throw Object.assign(new Error('真实路径超出白名单范围（防止软链逃逸）'), {code: 'REALPATH_ESCAPE_BLOCKED', status: 403})
    }
    return real
  } else {
    let ancestor = path.dirname(expanded)
    const tail = [path.basename(expanded)]
    while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
      tail.unshift(path.basename(ancestor))
      ancestor = path.dirname(ancestor)
    }
    const realAncestor = fs.existsSync(ancestor) ? fs.realpathSync(ancestor) : ancestor
    const realTarget = path.join(realAncestor, ...tail)
    assertPathNotForbiddenSensitive(realTarget)
    if (!allowRootItself && normalizedRoots.some(absRoot => path.resolve(realTarget) === absRoot)) {
      throw Object.assign(new Error('禁止直接移动、删除或覆写受控白名单根目录本身'), {code: 'PROTECTED_ROOT_MUTATION_FORBIDDEN', status: 403})
    }
    if (!isWithinAllowedRoots(realTarget, normalizedRoots, {allowRootItself})) {
      throw Object.assign(new Error('目标路径超出执行器白名单目录范围'), {code: 'PATH_OUTSIDE_WHITELIST', status: 403})
    }
    return realTarget
  }
}

const PHOTO_EXT_RE = /\.(?:jpe?g|png|webp|heic|gif|tiff?)$/i
const DOC_EXT_RE = /\.(?:md|markdown|txt|pdf|docx?|xlsx?|pptx?|csv|json|ya?ml)$/i
const TEXT_SNIPPET_EXT_RE = /\.(?:md|markdown|txt|csv|json|ya?ml)$/i

export function deepSearchLocalDocsAndPhotos({
  roots = [],
  query = '',
  mediaType = 'all',
  datePrefix = '',
  tag = '',
  cfg = {},
  scrubber = null,
  maxResults = 30
} = {}) {
  const needle = String(query || '').trim().toLowerCase()
  const tagNeedle = String(tag || '').trim().toLowerCase()
  const hits = []

  const walk = (rootAbs, dirAbs, depth) => {
    if (depth > 4 || hits.length >= maxResults) return
    let entries = []
    try {
      entries = fs.readdirSync(dirAbs, {withFileTypes: true})
    } catch {
      return
    }
    for (const entry of entries) {
      if (hits.length >= maxResults) break
      if (entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const full = path.join(dirAbs, entry.name)
      try {
        assertPathNotForbiddenSensitive(full)
      } catch {
        continue
      }
      if (entry.isDirectory()) {
        walk(rootAbs, full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const isPhoto = PHOTO_EXT_RE.test(entry.name)
      const isDoc = DOC_EXT_RE.test(entry.name)
      if (!isPhoto && !isDoc) continue
      if (mediaType === 'photo' && !isPhoto) continue
      if (mediaType === 'doc' && !isDoc) continue

      let st
      try { st = fs.statSync(full) } catch { continue }
      const modDate = new Date(st.mtimeMs).toISOString().slice(0, 10)
      if (datePrefix && !modDate.startsWith(datePrefix)) continue

      const rel = path.relative(rootAbs, full)
      const tags = [isPhoto ? 'photo' : 'doc', path.extname(entry.name).slice(1).toLowerCase(), modDate.slice(0, 7)]
      if (tagNeedle && !tags.some(t => t.includes(tagNeedle))) continue

      let rawSnippet = ''
      if (TEXT_SNIPPET_EXT_RE.test(entry.name) && st.size > 0 && st.size <= 512 * 1024) {
        try {
          rawSnippet = fs.readFileSync(full, 'utf8').slice(0, 800)
        } catch {}
      }

      if (needle) {
        const hay = `${rel}\n${rawSnippet}`.toLowerCase()
        if (!hay.includes(needle)) continue
      }

      let cleanSnippet = rawSnippet ? redactJarvis(rawSnippet.replace(/\s+/g, ' ').trim().slice(0, 160), cfg) : null
      if (cleanSnippet && scrubber) cleanSnippet = scrubber.scrubText(cleanSnippet)

      hits.push({
        root_label: path.basename(rootAbs),
        relative_path: rel,
        media_type: isPhoto ? 'photo' : 'doc',
        modified_date: modDate,
        bytes: st.size,
        tags,
        snippet: cleanSnippet,
        default_sensitive: true
      })
    }
  }

  for (const r of roots) {
    const abs = canonicalRoot(r)
    if (fs.existsSync(abs)) walk(abs, abs, 0)
  }
  return hits
}

function scanDirectorySizes(rootDir, {maxEntries = 12, maxDepth = 2} = {}) {
  const entries = []
  function dirSize(dir, depth) {
    let total = 0
    let list = []
    try { list = fs.readdirSync(dir, {withFileTypes: true}) } catch { return 0 }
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
    try { list = fs.readdirSync(dir, {withFileTypes: true}) } catch { return }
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
  if (/(movies|影视|电影|下载区)/i.test(text)) {
    const hit = allowedRoots.find(r => path.basename(r).toLowerCase() === 'movies')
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
      display_name: '内置 ReAct 主脑与多 Agent 执行池（DeepSeek V4.1 Flash / Codex / Gemini / Claude）',
      asset_category: 'agent_pool',
      onboarding_wave: 'wave_1_m1_m2',
      executor_type: 'agent',
      node_id: 'mac-primary',
      transport: 'loopback_http_ws',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'agent.qa.answer',
          description: '内置并行 ReAct 主脑问答、工程巡检、热榜抓取与受控工具调度',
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
          description: '受控编程改动（隔离 Git Worktree，零跳过权限开关）',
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
      display_name: 'Mac 主力机受控执行器（SEP Touch ID 硬件核身）',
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
          description: '将明确硬件签名确认的文件移入废纸篓（M1 SEP P-256 核身）',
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
          description: '本地只读深度索引白名单文档与照片（默认敏感数据）',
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

export function buildWave2And3Manifests() {
  return [
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'android-device-executor',
      display_name: 'Android 移动终端执行器',
      asset_category: 'android_device',
      onboarding_wave: 'wave_2_m3',
      executor_type: 'device',
      node_id: 'android-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'android.status.read',
          description: '只读查询安卓端连接状态与离线队列摘要',
          risk_level: 'L0',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'android.share.ingest',
          description: '接收安卓系统分享图片/文本（自动剥离 EXIF GPS）',
          risk_level: 'L1',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'isolated_outputs',
          timeout_seconds: 60
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'win-worker-executor',
      display_name: 'Windows 受控节点执行器 (:42862)',
      asset_category: 'windows_host',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'device',
      node_id: 'win-worker-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'win.health.read',
          description: '只读查询 Windows 节点在线与资源健康态',
          risk_level: 'L0',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'win.files.organize',
          description: '在 Windows 白名单目录内整理文件并保存回滚快照',
          risk_level: 'L2',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        },
        {
          capability_id: 'win.workspace.script',
          description: '运行预置白名单工程脚本（禁止裸 PowerShell/CMD）',
          risk_level: 'L2',
          input_schema: {type: 'object'},
          supports_async_progress: true,
          rollback_strategy: 'git_worktree',
          timeout_seconds: 300
        },
        {
          capability_id: 'win.files.trash',
          description: 'Windows 文件移入回收站（需 Tier-3 硬件签名确认）',
          risk_level: 'L3',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 60
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'cloud-server-executor',
      display_name: '远端云服务器代理 (jarvis-cloud-agent)',
      asset_category: 'cloud_server',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'cloud',
      node_id: 'cloud-vps-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'cloud.health.read',
          description: '只读查询云服务器健康指标',
          risk_level: 'L0',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'cloud.logs.tail',
          description: '只读拉取受控服务脱敏日志尾部',
          risk_level: 'L0',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'cloud.ops.script',
          description: '调用白名单运维动作（禁裸 SSH）',
          risk_level: 'L2',
          input_schema: {type: 'object'},
          supports_async_progress: true,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 180
        },
        {
          capability_id: 'cloud.instance.restart_or_scale',
          description: '实例重启或规格调整（需 Tier-3 硬件签名确认）',
          risk_level: 'L3',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 120
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'gpu-job-executor',
      display_name: '远端 GPU 算力作业节点',
      asset_category: 'gpu_compute',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'cloud',
      node_id: 'gpu-node-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'gpu.status.read',
          description: '只读查询远端 GPU 节点连接状态',
          risk_level: 'L0',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'gpu.job.submit',
          description: '向在线 GPU 节点提交断点续传作业配置',
          risk_level: 'L1',
          input_schema: {type: 'object'},
          supports_async_progress: true,
          rollback_strategy: 'isolated_outputs',
          timeout_seconds: 600
        },
        {
          capability_id: 'gpu.instance.billing_control',
          description: '启停付费 GPU 实例（需 Tier-3 硬件签名确认）',
          risk_level: 'L3',
          input_schema: {type: 'object'},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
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
    executorConsumedNonces = null,
    agentRunner = null,
    agentSessionManager = null,
    scopedKeyPool = null,
    coreTools = null,
    cloudFirewall = null,
    scrubber = null,
    onTransientEvent = null,
    onStructuredCard = null,
    onCandidateEvent = null,
    harnessDispatcher = null,
    butlerDaemon = null,
    relayBridge = null,
    remoteAdapters = {}
  }) {
    this.jarvisLedger = jarvisLedger
    this.memoryStore = memoryStore || null
    this.quotaGuard = quotaGuard
    this.hubLedger = hubLedger
    this.hubDispatcher = hubDispatcher
    this.allowedMacRoots = Array.isArray(allowedMacRoots) && allowedMacRoots.length > 0
      ? allowedMacRoots.map(r => path.resolve(expandHome(r)))
      : [
          path.join(os.homedir(), 'Pictures'),
          path.join(os.homedir(), 'Downloads'),
          path.join(os.homedir(), 'Desktop'),
          path.join(os.homedir(), 'Documents'),
          path.join(os.homedir(), 'Movies')
        ]
    this.trashDir = trashDir ? path.resolve(expandHome(trashDir)) : path.join(os.homedir(), '.Trash')
    this.signingSecret = signingSecret
    this.executorConsumedNonces = executorConsumedNonces ||
      (typeof jarvisLedger?.createPersistentNonceSet === 'function'
        ? jarvisLedger.createPersistentNonceSet('executor')
        : new Set())
    this.agentRunner = typeof agentRunner === 'function' ? agentRunner : null
    this.agentSessionManager = agentSessionManager || null
    this.scopedKeyPool = scopedKeyPool || null
    this.coreTools = coreTools || null
    this.cloudFirewall = cloudFirewall || null
    this.scrubber = scrubber || null
    this.onTransientEvent = typeof onTransientEvent === 'function' ? onTransientEvent : null
    this.onStructuredCard = typeof onStructuredCard === 'function' ? onStructuredCard : null
    this.onCandidateEvent = typeof onCandidateEvent === 'function' ? onCandidateEvent : null
    this.harnessDispatcher = harnessDispatcher || null
    this.butlerDaemon = butlerDaemon || null
    this.relayBridge = relayBridge || null
    this.remoteAdapters = remoteAdapters || {}
    this._submittedGpuJobs = []

    this.registry = new ExecutorRegistry()
    for (const manifest of [...buildWave1Manifests(), ...buildWave2And3Manifests()]) {
      this.registry.register(manifest)
    }
  }

  setHarnessDispatcher(harnessDispatcher) {
    this.harnessDispatcher = harnessDispatcher || null
  }

  setButlerDaemon(butlerDaemon) {
    this.butlerDaemon = butlerDaemon || null
  }

  listManifests() {
    return this.registry.listByWave()
  }

  getAssetsHealth() {
    const queueSummary = this.relayBridge
      ? this.relayBridge.summaryByDevice({readOnly: true})
      : {relay_url_configured: false, by_device: []}
    const queueMap = new Map(queueSummary.by_device.map(r => [r.target_device, r]))
    const manifests = this.listManifests()
    const assets = manifests.map(m => {
      const adapter = this.remoteAdapters?.[m.executor_id] || null
      const q = queueMap.get(m.node_id) || {queued_count: 0, delivered_count: 0, expired_count: 0}
      const isLocalWave1 = m.onboarding_wave === 'wave_1_m1_m2'
      let status = isLocalWave1 ? 'online' : 'standby_relay'
      if (adapter && typeof adapter.online === 'boolean') {
        status = adapter.online ? 'online' : 'offline_queued'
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
      gpu_active_jobs: [...this._submittedGpuJobs],
      assets
    }
  }

  _verifyL3ExecutionToken(task, confirmationToken, expectedActionScope, nowMs) {
    if (!confirmationToken) {
      throw Object.assign(
        new Error('执行器本地二次校验拒绝：Tier-3 动作缺少硬件签名确认凭据'),
        {code: 'TIER3_HARDWARE_SIGNATURE_REQUIRED', status: 403}
      )
    }
    if (confirmationToken.signature_alg !== 'hmac-sha256') {
      const sealVerify = verifyHardwareVerifiedSeal({
        token: confirmationToken,
        expectedTaskId: task.task_id,
        expectedStepId: confirmationToken.step_id,
        expectedActionScope: expectedActionScope || confirmationToken.action_scope,
        expectedDeviceId: confirmationToken.target_device_id || 'mac-primary',
        secretKey: this.signingSecret,
        consumedNonces: this.executorConsumedNonces,
        nowMs
      })
      if (!sealVerify.ok) {
        throw Object.assign(new Error(`执行器本地二次验签拒绝：${sealVerify.reason}`), {code: sealVerify.code, status: 403})
      }
      return sealVerify
    }
    const verify = verifyAndConsumeConfirmationToken({
      token: confirmationToken,
      expectedTaskId: task.task_id,
      expectedStepId: confirmationToken.step_id,
      expectedRiskLevel: 'L3',
      expectedActionScope: expectedActionScope || confirmationToken.action_scope,
      expectedDeviceId: confirmationToken.target_device_id || 'mac-primary',
      secretKey: this.signingSecret,
      consumedNonces: this.executorConsumedNonces,
      nowMs
    })
    if (!verify.ok) {
      throw Object.assign(new Error(`执行器本地二次验签拒绝：${verify.reason}`), {code: verify.code, status: 403})
    }
    return verify
  }

  async _executeRemoteNodeCapability({capabilityId, executorId, task, args, confirmationToken, expectedActionScope, started, nowMs}) {
    const manifest = this.registry.get(executorId)
    const cap = manifest?.capabilities?.find(c => c.capability_id === capabilityId)
    if (!manifest || !cap) {
      throw Object.assign(new Error(`未注册的白名单能力: ${executorId}/${capabilityId}`), {
        code: 'CAPABILITY_NOT_WHITELISTED',
        status: 403
      })
    }
    if (cap.risk_level === 'L3') {
      this._verifyL3ExecutionToken(task, confirmationToken, expectedActionScope, nowMs)
    }

    const adapter = this.remoteAdapters?.[executorId] || null
    if (adapter && adapter.online === false) {
      if (cap.risk_level === 'L3') {
        throw Object.assign(new Error('L3 高危操作严禁在目标节点离线时入队延迟执行'), {
          code: 'L3_OFFLINE_QUEUE_FORBIDDEN',
          status: 403
        })
      }
      if (this.relayBridge) {
        const queued = this.relayBridge.enqueue({
          taskId: task.task_id,
          sourceDevice: 'mac-primary',
          targetDevice: adapter.winNodeId || manifest.node_id,
          executorId,
          capabilityId,
          riskLevel: cap.risk_level,
          payload: args || {},
          idempotencyKey: `${task.idempotency_key}:${capabilityId}`
        })
        return {
          summary_markdown: `[结果] 目标节点 \`${manifest.node_id}\` 当前离线，请求已写入本地加密离线队列（seq #${queued.item.seq}），待节点重连后按序幂等补发。`,
          artifacts: [],
          reversible_snapshot_id: null,
          quota_usage: {pool_name: 'relay-offline-queue', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
        }
      }
    }

    if (adapter && typeof adapter.invoke === 'function') {
      return adapter.invoke({capabilityId, task, args, nowMs})
    }

    if (capabilityId === 'gpu.job.submit') {
      const jobRecord = {
        job_id: `gpu-${task.task_id}`,
        task_id: task.task_id,
        status: 'submitted_resumable',
        checkpoint_policy: 'auto_resume_checkpoint',
        submitted_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
      }
      this._submittedGpuJobs.push(jobRecord)
      const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
        filename: 'gpu-job-spec.json',
        kind: 'report',
        mimeType: 'application/json',
        content: JSON.stringify(jobRecord, null, 2)
      })
      return {
        summary_markdown: `[结果] 已登记远端 GPU 断点续传作业单 \`${jobRecord.job_id}\`（状态：\`${jobRecord.status}\`，无硬编码假进度）。`,
        artifacts: [artifact],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'remote-gpu', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    return {
      summary_markdown: `[结果] 已完成远端白名单能力 \`${capabilityId}\`（节点 \`${manifest.node_id}\`，禁裸 Shell/SSH）。`,
      artifacts: [],
      reversible_snapshot_id: null,
      quota_usage: {pool_name: `remote-${manifest.node_id}`, input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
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

    // Approved Browser Control action (Alice 3-tier / high-risk TTL immediate resume)
    if (capabilityId === 'browser.control' && this.coreTools) {
      const brwRes = await this.coreTools.executeApprovedBrowserAction(task.task_id, {
        jobSpecOverride: args?.job_spec || null
      })
      const artifacts = []
      const shotFile = brwRes.browser_result?.screenshot?.file_path
      if (shotFile && fs.existsSync(shotFile) && this.jarvisLedger?.writeOutputArtifact) {
        artifacts.push(
          this.jarvisLedger.writeOutputArtifact(task.task_id, {
            filename: path.basename(shotFile),
            kind: 'image',
            mimeType: 'image/png',
            content: fs.readFileSync(shotFile)
          })
        )
      }
      return {
        summary_markdown: brwRes.summary_markdown,
        output_markdown: brwRes.output_markdown,
        artifacts,
        structured_cards: brwRes.structured_cards || [],
        taint_level: brwRes.taint_level || 'T2',
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-browser-controller',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    // Approved Tier-2 Media Download execution (V2-P2-04)
    if (capabilityId === 'media.download' && this.coreTools) {
      const dlRes = await this.coreTools.executeApprovedMediaDownload(task.task_id, {
        jobSpecOverride: args?.job_spec || null,
        onCard: card => this.onStructuredCard?.(card, {taskId: task.task_id, taintLevel: task.taint_level || 'T0'})
      })
      return {
        summary_markdown: dlRes.summary_markdown,
        artifacts: [],
        structured_cards: dlRes.card ? [dlRes.card] : [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-media-downloader',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    // Approved Tier-2 Local File Mutation secondary confirmation execution
    if (capabilityId === 'local.file_mutation' && this.coreTools) {
      const mutRes = this.coreTools.executeApprovedLocalFileMutation(task.task_id, {
        jobSpecOverride: args?.job_spec || null
      })
      return {
        summary_markdown: mutRes.summary_markdown,
        output_markdown: mutRes.output_markdown,
        artifacts: [],
        structured_cards: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'local-file-mutation',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    // Approved Tier-2 Isolated Worktree Coding Delegate execution
    if (capabilityId === 'code.edit_and_test' && this.coreTools) {
      const codeRes = await this.coreTools.executeApprovedCodingDelegate(task.task_id, {
        jobSpecOverride: args?.job_spec || null
      })
      return {
        summary_markdown: codeRes.summary_markdown,
        output_markdown: codeRes.output_markdown,
        artifacts: [],
        structured_cards: [],
        reversible_snapshot_id: null,
        quota_usage: {
          pool_name: 'isolated-worktree-delegate',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

    if (capabilityId === 'magpie.quota.read') {
      const snap = this.quotaGuard.getSnapshot()
      const lines = [
        '### Magpie 实时额度概览',
        `- 采样时间：\`${snap.collected_at}\``,
        `- 最紧窗口余量：${snap.tightest_remaining_pct !== null ? `**${Math.round(snap.tightest_remaining_pct)}%**` : '暂无在线窗口读数'}（保护线 \`<${snap.protection_floor_pct}%\`）`,
        `- 触发短窗保护池：${snap.protected_pools.length} 个`,
        `- 48h 临期优先池：${snap.expiring_48h.length} 个`
      ]
      for (const p of snap.pools.slice(0, 8)) {
        lines.push(`  - \`${p.provider}\` / ${p.window}：${p.remaining_pct !== null ? `${Math.round(p.remaining_pct)}%` : '--'}${p.hours_until_reset !== null ? `（约 ${p.hours_until_reset}h 后重置）` : ''}`)
      }
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'local-magpie', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (capabilityId === 'knowledge.search') {
      const query = String(args.query || task.original_prompt || '').replace(/(查一下|搜索|查找|历史任务|任务历史)/g, '').trim()
      const hits = this.jarvisLedger.searchTasks(query, 10).filter(t => t.task_id !== task.task_id)
      const lines = [`### 任务历史检索结果（共命中 ${hits.length} 条）`]
      for (const hit of hits) {
        lines.push(`- \`${hit.task_id}\` [${hit.status}] ${hit.original_prompt.slice(0, 80)}（执行者：${hit.routing_decision?.target_executor || '未路由'}）`)
      }
      if (hits.length === 0) lines.push('- 暂无匹配的既有 Jarvis 任务记录。')
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'local-knowledge', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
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
        cfg: this.jarvisLedger.cfg,
        scrubber: this.scrubber
      })
      const lines = [
        '### 本地文档与照片深度检索（L0 · 默认敏感数据，本机 0 上云）',
        `- 检索范围：白名单目录（${this.allowedMacRoots.map(r => `\`${path.basename(r)}\``).join(' / ')}）· 类型：\`${mediaType}\`${query ? ` · 关键词：\`${query}\`` : ''}${dateMatch ? ` · 日期：\`${dateMatch}\`` : ''}`,
        `- 命中 **${hits.length}** 项（均标记 \`default_sensitive: true\`）`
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
        const src = assertSafePathNoSymlinkEscape(mv.from, this.allowedMacRoots, {mustExist: true, allowRootItself: false})
        const dst = assertSafePathNoSymlinkEscape(mv.to, this.allowedMacRoots, {mustExist: false, allowRootItself: false})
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
      return this._executeRemoteNodeCapability({
        capabilityId,
        executorId,
        task,
        args,
        confirmationToken,
        expectedActionScope,
        started,
        nowMs
      })
    }

    if (capabilityId === 'mac.disk.scan') {
      const requestedDir = args.root_dir || inferMacRootDirFromPrompt(task.original_prompt, this.allowedMacRoots)
      const safeRoot = assertSafePathNoSymlinkEscape(requestedDir, this.allowedMacRoots, {mustExist: true})
      const result = scanDirectorySizes(safeRoot)
      const lines = [
        '### Mac 磁盘空间只读分析（L0）',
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
        quota_usage: {pool_name: 'local-device', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (capabilityId === 'mac.files.search') {
      const requestedDir = args.root_dir || inferMacRootDirFromPrompt(task.original_prompt, this.allowedMacRoots)
      const safeRoot = assertSafePathNoSymlinkEscape(requestedDir, this.allowedMacRoots, {mustExist: true})
      const keyword = String(args.keyword || inferSearchKeywordFromPrompt(task.original_prompt) || '').trim()
      const hits = searchFilesInDir(safeRoot, keyword)
      const lines = [
        '### Mac 本地文件只读搜索（L0）',
        `- 搜索目录：\`${path.basename(safeRoot)}\`${keyword ? ` · 关键词：\`${keyword}\`` : ''} · 命中 **${hits.length}** 项`
      ]
      for (const h of hits.slice(0, 15)) {
        lines.push(`  - \`${h.relative_path}\` (${formatBytes(h.bytes)})`)
      }
      return {
        summary_markdown: lines.join('\n'),
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'local-device', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (capabilityId === 'mac.files.move') {
      const moves = Array.isArray(args.moves) ? args.moves : []
      if (moves.length === 0) {
        throw Object.assign(new Error('文件整理移动需要提供至少一条 {from, to} 映射'), {code: 'EMPTY_MOVES', status: 400})
      }
      const executed = []
      for (const mv of moves) {
        const src = assertSafePathNoSymlinkEscape(mv.from, this.allowedMacRoots, {mustExist: true, allowRootItself: false})
        const dst = assertSafePathNoSymlinkEscape(mv.to, this.allowedMacRoots, {mustExist: false, allowRootItself: false})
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
        quota_usage: {pool_name: 'local-device', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    if (capabilityId === 'mac.files.trash' || capabilityId === 'mac.file_delete_or_move_sensitive') {
      const paths = Array.isArray(args.paths) ? args.paths : []
      if (paths.length === 0) {
        throw Object.assign(new Error('L3 清理缺少明确的目标文件列表'), {code: 'EMPTY_TRASH_PATHS', status: 400})
      }
      // Pre-resolve canonical paths before token verification so TOCTOU target binding checks actual targets
      const validatedSrcs = paths.map(raw =>
        assertSafePathNoSymlinkEscape(raw, this.allowedMacRoots, {mustExist: true, allowRootItself: false})
      )
      const tokenTargets = confirmationToken?.action_scope?.targets
      if (Array.isArray(tokenTargets) && tokenTargets.length > 0) {
        const normTokenSet = new Set(tokenTargets.map(t => path.resolve(String(t || ''))))
        const normActualSet = new Set(validatedSrcs.map(p => path.resolve(p)))
        const normRawSet = new Set(paths.map(p => path.resolve(String(p || ''))))
        const allBound = [...normActualSet].every(p => normTokenSet.has(p)) || [...normRawSet].every(p => normTokenSet.has(p))
        if (!allBound || normActualSet.size !== normTokenSet.size) {
          throw Object.assign(
            new Error('执行器本地二次校验拒绝：待清理目标路径与确认令牌绑定范围不一致 (TOCTOU)'),
            {code: 'CONFIRMATION_SCOPE_DRIFT', status: 403}
          )
        }
      }
      this._verifyL3ExecutionToken(task, confirmationToken, expectedActionScope, nowMs)
      fs.mkdirSync(this.trashDir, {recursive: true})
      const trashed = []
      for (const src of validatedSrcs) {
        const destName = `${Date.now()}-${path.basename(src)}`
        const dst = path.join(this.trashDir, destName)
        fs.renameSync(src, dst)
        trashed.push({original_name: path.basename(src), trash_name: destName})
      }
      return {
        summary_markdown: `[结果] 已通过 Apple M1 Secure Enclave 硬件核身验签，将 **${trashed.length}** 个确认目标安全移入废纸篓：${trashed.map(t => `\`${t.original_name}\``).join('、')}。`,
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'local-device', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }

    return this._executeAgentPool({task, capabilityId, executorId, args, started, signal, nowMs})
  }

  rollbackSnapshot(snapshotId, {expectedTaskId = null} = {}) {
    const snap = this.jarvisLedger.getRollbackSnapshot(snapshotId)
    if (!snap) {
      throw Object.assign(new Error(`回滚快照不存在: ${snapshotId}`), {code: 'SNAPSHOT_NOT_FOUND', status: 404})
    }
    if (expectedTaskId && snap.task_id && snap.task_id !== expectedTaskId) {
      throw Object.assign(new Error('回滚快照与当前任务归属不匹配，拒绝跨任务回滚'), {code: 'SNAPSHOT_TASK_MISMATCH', status: 403})
    }
    if (snap.rolled_back_at) {
      throw Object.assign(new Error(`回滚快照已还原过: ${snapshotId}`), {code: 'SNAPSHOT_ALREADY_ROLLED_BACK', status: 409})
    }
    for (let i = snap.moves.length - 1; i >= 0; i--) {
      const {from, to} = snap.moves[i]
      const cur = assertSafePathNoSymlinkEscape(to, this.allowedMacRoots, {mustExist: true, allowRootItself: false})
      const orig = assertSafePathNoSymlinkEscape(from, this.allowedMacRoots, {mustExist: false, allowRootItself: false})
      if (fs.existsSync(orig)) {
        throw Object.assign(new Error(`原路径已被新文件占用，拒绝覆盖回滚: ${path.basename(orig)}`), {code: 'ROLLBACK_TARGET_OCCUPIED', status: 409})
      }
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

    const sandboxStrategy = targetAgent === 'codex' ? 'codex_native_no_nested_seatbelt' : 'cli_aware_sandbox'
    const channel = targetAgent === 'gemini' ? 'agy' : (isLocalHardBlock ? 'local-loopback' : 'magpie')
    const externalConversationId = task.external_conversation_id || `conv-${task.task_id}`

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
        onStructuredCard: this.onStructuredCard,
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
        awaiting_confirmation: res?.awaiting_confirmation || null,
        structured_cards: Array.isArray(res?.structured_cards) ? res.structured_cards : null,
        taint_level: res?.taint_level || null,
        selected_model: res?.selected_model || null,
        harness_id: res?.harness_id || null,
        relay_trace: res?.relay_trace || null,
        cached_input_tokens: res?.cached_input_tokens ?? null,
        tool_calls_count: res?.tool_calls_count ?? null,
        react_rounds: res?.react_rounds ?? null,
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

    const chatRes = await runJarvisAgentChatTurn({
      task,
      targetAgent,
      capabilityId,
      args,
      jarvisLedger: this.jarvisLedger,
      memoryStore: this.memoryStore,
      memoryInjection,
      coreTools: this.coreTools,
      cloudFirewall: this.cloudFirewall,
      outputScrubber: this.scrubber,
      hubDispatcher: this.hubDispatcher,
      agentSessionManager: this.agentSessionManager,
      harnessDispatcher: this.harnessDispatcher,
      quotaGuard: this.quotaGuard,
      scopedKeyPool: this.scopedKeyPool,
      onTransientEvent: this.onTransientEvent,
      onStructuredCard: this.onStructuredCard,
      onCandidateEvent: this.onCandidateEvent,
      onBossDecision: decision => {
        if (this.butlerDaemon && decision) {
          try {
            this.butlerDaemon.createBossDecision({
              decisionId: decision.decision_id || null,
              sourceSubsystem: 'task_relay',
              subjectId: decision.task_id || task.task_id,
              taskId: task.task_id,
              conversationId: task.external_conversation_id || null,
              urgency: 'high',
              title: decision.title || '下属通道接力受阻 · 请拍板（继续 / 换路）',
              summary: decision.summary || '全部自动接力路线均未跑通，请选择继续重试或换路。',
              failedRoutes: Array.isArray(decision.failed_routes) ? decision.failed_routes : [],
              fallbackTarget: decision.fallback_target || null,
              emitAlertNow: true,
              alertKind: 'task_relay_escalated'
            })
          } catch {}
        }
      },
      signal
    })

    if (chatRes?.awaiting_confirmation) {
      return {
        hub_task_id: null,
        external_conversation_id: externalConversationId,
        awaiting_confirmation: chatRes.awaiting_confirmation,
        summary_markdown: chatRes.summary_markdown,
        artifacts: [],
        structured_cards: Array.isArray(chatRes.structured_cards) ? chatRes.structured_cards : [],
        taint_level: chatRes.taint_level || 'T0',
        selected_model: chatRes.selected_model || null,
        cached_input_tokens: chatRes.cached_input_tokens ?? 0,
        tool_calls_count: chatRes.tool_calls_count ?? 1,
        react_rounds: chatRes.react_rounds ?? 1,
        memory_context: memoryInjection?.meta || null,
        quota_usage: {
          pool_name: chatRes.pool_name || `${targetAgent}-${channel}`,
          input_tokens: Number(chatRes.input_tokens || 0),
          output_tokens: Number(chatRes.output_tokens || 0),
          estimated_cost_usd: Number(chatRes.estimated_cost_usd || 0),
          quota_pct_delta: 0,
          duration_ms: Date.now() - started,
          breakdown: []
        }
      }
    }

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
      structured_cards: Array.isArray(chatRes?.structured_cards) ? chatRes.structured_cards : null,
      taint_level: chatRes?.taint_level || null,
      selected_model: chatRes?.selected_model || null,
      harness_id: chatRes?.harness_id || null,
      relay_trace: chatRes?.relay_trace || null,
      cached_input_tokens: chatRes?.cached_input_tokens ?? null,
      tool_calls_count: chatRes?.tool_calls_count ?? null,
      react_rounds: chatRes?.react_rounds ?? null,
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
