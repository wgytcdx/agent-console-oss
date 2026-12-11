import fs from 'node:fs'
import path from 'node:path'
import {createHmac} from 'node:crypto'
import {spawn} from 'node:child_process'
import {fail, now, privateJson} from './config.mjs'
import {directOpenaiRun} from './adapters/direct-openai.mjs'
import {identityLabels} from './identity.mjs'

export const CUSTOM_AGENT_ID_RE = /^[a-z][a-z0-9_-]{1,39}$/
export const VALID_AGENT_DRIVERS = new Set(['mcp-worker', 'openai-compatible', 'cli', 'webhook'])

export const BUILTIN_AGENT_CATALOG = [
  {id: 'whale', name: 'DSH', category: 'builtin', driver: 'dsh-or-direct', supports_lead: true, supports_code: true, supports_media: true, description: '默认主力执行器与负责人（支持 Magpie 免费池或免网关 OpenAI 兼容直连）'},
  {id: 'codex', name: 'Codex', category: 'builtin', driver: 'codex-or-direct', supports_lead: true, supports_code: true, supports_media: false, description: '受控代码研发与只读审查通道（支持 Magpie 路由组或免网关直连）'},
  {id: 'dot', name: '本机 Codex', category: 'builtin', driver: 'dot-local', supports_lead: true, supports_code: true, supports_media: false, description: 'Mac 本机 Codex 实例（支持全权限编排或 dot.isolated 受控隔离）'},
  {id: 'gemini', name: 'Gemini', category: 'builtin', driver: 'agy-cli', supports_lead: true, supports_code: true, supports_media: true, description: 'Antigravity CLI 多模态与前端研发通道'},
  {id: 'claude', name: 'Claude(Anti)', category: 'builtin', driver: 'agy-cli', supports_lead: true, supports_code: true, supports_media: false, description: 'Antigravity CLI 架构与深度编码通道'},
  {id: 'grok', name: 'Grok', category: 'builtin', driver: 'grok-cli', supports_lead: true, supports_code: false, supports_media: false, description: '无仓库联网检索与文本调研 CLI（可选插件）'},
  {id: 'cloudbase-image', name: 'CloudBase 混元', category: 'builtin', driver: 'cloudbase-bridge', supports_lead: true, supports_code: false, supports_media: true, description: '混元生图本地桥接通道（可选插件）'},
  {id: 'alice', name: '远端协同', category: 'builtin', driver: 'feishu-or-mcp', supports_lead: true, supports_code: false, supports_media: true, description: '异步协同与远程 GPU/浏览器通道（支持飞书信箱或 MCP 回执）'}
]

export function ensurePluginTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS registered_agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      driver TEXT NOT NULL CHECK(driver IN ('mcp-worker','openai-compatible','cli','webhook')),
      enabled INTEGER NOT NULL DEFAULT 1,
      supports_lead INTEGER NOT NULL DEFAULT 1,
      supports_code INTEGER NOT NULL DEFAULT 1,
      supports_media INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      description TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS component_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `)
}

const BLOCKED_PLUGIN_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  ['100', '100', '100', '200'].join('.'),
  'metadata.google.internal',
  'metadata.goog',
  '0.0.0.0',
  '[fd00:ec2::254]',
  'fd00:ec2::254'
])

const ALLOWED_PLUGIN_SECRET_ENV_RE = /^(?:AGENT_CONSOLE_PLUGIN_[A-Z0-9_]+|AGENT_CONSOLE_OPENAI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|[A-Z][A-Z0-9_]{1,48}_(?:API_KEY|WEBHOOK_SECRET))$/
const FORBIDDEN_PLUGIN_ENV_PREFIX_RE = /^(?:AGENT_CONSOLE_TOKEN|HUB_|MAGPIE_|JARVIS_|AWS_|GITHUB_|GH_|GITLAB_|NPM_|KUBE|DOCKER_|SSH_|GOOGLE_APPLICATION_CREDENTIALS)/i

const SAFE_CLI_CHILD_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'TMPDIR', 'TEMP', 'TMP', 'TERM', 'COLORTERM', 'NODE_PATH',
  'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GOPATH', 'GOROOT',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE'
]

function validatePluginEndpointUrl(rawUrl, label = 'URL') {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    fail(`${label} 格式无效`, 400, 'invalid_agent_config')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(`${label} 仅支持 http 或 https 协议`, 400, 'invalid_agent_config')
  }
  if (parsed.username || parsed.password) {
    fail(`${label} 禁止在 URL 内嵌账号凭据`, 400, 'invalid_agent_config')
  }
  const host = parsed.hostname.toLowerCase()
  if (BLOCKED_PLUGIN_HOSTS.has(host) || host.startsWith('169.254.')) {
    fail(`${label} 禁止指向云元数据或保留链路本地地址`, 400, 'forbidden_plugin_endpoint')
  }
  return parsed.toString().replace(/\/+$/, '')
}

function validatePluginSecretEnvName(envName, fieldLabel) {
  const trimmed = String(envName || '').trim()
  if (!trimmed) return ''
  if (FORBIDDEN_PLUGIN_ENV_PREFIX_RE.test(trimmed) || !ALLOWED_PLUGIN_SECRET_ENV_RE.test(trimmed)) {
    fail(
      `${fieldLabel} 仅允许使用专用插件环境变量（推荐 AGENT_CONSOLE_PLUGIN_<NAME> 或 <PROVIDER>_API_KEY / <NAME>_WEBHOOK_SECRET），禁止引用宿主内部凭据变量`,
      400,
      'forbidden_plugin_env'
    )
  }
  return trimmed
}

function buildSanitizedCliChildEnv(extra = {}) {
  const cleanEnv = {}
  for (const key of SAFE_CLI_CHILD_ENV_KEYS) {
    if (typeof process.env[key] === 'string' && process.env[key]) {
      cleanEnv[key] = process.env[key]
    }
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('AGENT_CONSOLE_PLUGIN_') && typeof v === 'string') {
      cleanEnv[k] = v
    }
  }
  return {...cleanEnv, ...extra}
}

function parseJsonSafe(raw, fallback = {}) {
  try {
    const v = JSON.parse(raw || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : fallback
  } catch {
    return fallback
  }
}

export function normalizeCustomAgentInput(input = {}, {reservedIds = new Set()} = {}) {
  const id = String(input.id || '').trim().toLowerCase()
  if (!CUSTOM_AGENT_ID_RE.test(id)) {
    fail('自定义智能体 id 须以小写字母开头，仅含小写字母、数字、下划线或连字符（2–40 字符）', 400, 'invalid_agent_id')
  }
  if (reservedIds.has(id)) {
    fail(`智能体标识 "${id}" 为系统保留内置角色，请换用其他 id（如 my-agent、openclaw、claude-code）`, 400, 'reserved_agent_id')
  }
  const name = String(input.name || id).trim().slice(0, 60)
  if (!name) fail('请填写智能体展示名称', 400, 'invalid_agent_name')
  const driver = String(input.driver || 'mcp-worker').trim()
  if (!VALID_AGENT_DRIVERS.has(driver)) {
    fail(`不支持的智能体驱动类型：${driver}（可选：mcp-worker / openai-compatible / cli / webhook）`, 400, 'invalid_agent_driver')
  }
  const model = String(input.model || (driver === 'mcp-worker' ? 'mcp/external' : driver === 'cli' ? 'cli/custom' : driver === 'webhook' ? 'webhook/remote' : 'gpt-4o-mini')).trim().slice(0, 120)
  const description = String(input.description || '').trim().slice(0, 240)
  const rawCfg = input.config && typeof input.config === 'object' && !Array.isArray(input.config) ? input.config : input

  const config = {}
  if (driver === 'openai-compatible') {
    const rawBase = String(rawCfg.baseUrl || rawCfg.base_url || 'https://api.openai.com/v1').trim()
    if (!/^https?:\/\//i.test(rawBase)) fail('openai-compatible 驱动需要有效的 http(s) baseUrl', 400, 'invalid_agent_config')
    config.baseUrl = validatePluginEndpointUrl(rawBase, 'openai-compatible baseUrl')
    if (typeof rawCfg.apiKeyEnv === 'string' && rawCfg.apiKeyEnv.trim()) {
      config.apiKeyEnv = validatePluginSecretEnvName(rawCfg.apiKeyEnv, 'apiKeyEnv')
    }
    if (typeof rawCfg.apiKey === 'string' && rawCfg.apiKey.trim()) config.apiKey = rawCfg.apiKey.trim()
    if (typeof rawCfg.systemPrompt === 'string' && rawCfg.systemPrompt.trim()) config.systemPrompt = rawCfg.systemPrompt.trim().slice(0, 4000)
  } else if (driver === 'cli') {
    const command = String(rawCfg.command || '').trim()
    if (!command) fail('cli 驱动需要填写可执行命令 command（如 claude、aider 或绝对脚本路径）', 400, 'invalid_agent_config')
    config.command = command
    config.args = Array.isArray(rawCfg.args) ? rawCfg.args.map(a => String(a)) : []
  } else if (driver === 'webhook') {
    const rawHook = String(rawCfg.webhookUrl || rawCfg.webhook_url || '').trim()
    if (!/^https?:\/\//i.test(rawHook)) fail('webhook 驱动需要有效的 http(s) webhookUrl', 400, 'invalid_agent_config')
    config.webhookUrl = validatePluginEndpointUrl(rawHook, 'webhook webhookUrl')
    if (typeof rawCfg.secretEnv === 'string' && rawCfg.secretEnv.trim()) {
      config.secretEnv = validatePluginSecretEnvName(rawCfg.secretEnv, 'secretEnv')
    }
    if (typeof rawCfg.secret === 'string' && rawCfg.secret.trim()) config.secret = rawCfg.secret.trim()
  }

  return {
    id,
    name,
    driver,
    enabled: input.enabled !== false,
    supports_lead: input.supports_lead !== false,
    supports_code: input.supports_code !== false,
    supports_media: input.supports_media === true,
    model,
    config,
    description
  }
}

function hydrateAgentRow(row) {
  if (!row) return null
  const cfg = parseJsonSafe(row.config_json)
  const publicCfg = {...cfg}
  if (publicCfg.apiKey) {
    publicCfg.hasApiKey = true
    delete publicCfg.apiKey
  }
  if (publicCfg.secret) {
    publicCfg.hasSecret = true
    delete publicCfg.secret
  }
  return {
    id: row.id,
    name: row.name,
    category: 'custom',
    driver: row.driver,
    enabled: Boolean(row.enabled),
    supports_lead: Boolean(row.supports_lead),
    supports_code: Boolean(row.supports_code),
    supports_media: Boolean(row.supports_media),
    model: row.model || `${row.driver}/default`,
    config: publicCfg,
    description: row.description || '',
    updated_at: row.updated_at,
    _rawConfig: cfg
  }
}

export class PluginRegistry {
  constructor(db, cfg = {}, {reservedIds = []} = {}) {
    this.db = db
    this.cfg = cfg
    this.reservedIds = new Set(reservedIds)
    ensurePluginTables(db)
    this.seedFromConfig(cfg)
  }

  seedFromConfig(cfg = {}) {
    const list = Array.isArray(cfg?.plugins?.customAgents) ? cfg.plugins.customAgents
      : (Array.isArray(cfg?.customAgents) ? cfg.customAgents : [])
    for (const item of list) {
      try {
        const norm = normalizeCustomAgentInput(item, {reservedIds: this.reservedIds})
        const existing = this.db.prepare('SELECT id FROM registered_agents WHERE id=?').get(norm.id)
        if (!existing) {
          this.upsertAgent(norm)
        }
      } catch {}
    }
  }

  listCustomAgents({includeDisabled = false, includeSecrets = false} = {}) {
    const rows = this.db.prepare('SELECT * FROM registered_agents ORDER BY updated_at ASC, id ASC').all()
      .map(hydrateAgentRow)
      .filter(row => includeDisabled || row.enabled)
    return rows.map(({_rawConfig, ...pub}) => includeSecrets ? {...pub, _rawConfig} : pub)
  }

  getCustomAgent(id, {includeSecrets = false} = {}) {
    const row = this.db.prepare('SELECT * FROM registered_agents WHERE id=?').get(String(id || '').trim().toLowerCase())
    if (!row) return null
    const hydrated = hydrateAgentRow(row)
    if (includeSecrets) return hydrated
    const {_rawConfig, ...pub} = hydrated
    return pub
  }

  hasEnabledCustomAgent(id) {
    const a = this.getCustomAgent(id)
    return Boolean(a && a.enabled)
  }

  upsertAgent(input) {
    const existing = this.getCustomAgent(input?.id, {includeSecrets: true})
    const mergedInput = existing
      ? {
          ...existing,
          ...input,
          config: {...(existing._rawConfig || {}), ...(input.config || {})}
        }
      : input
    const norm = normalizeCustomAgentInput(mergedInput, {reservedIds: this.reservedIds})
    const ts = now()
    this.db.prepare(`
      INSERT INTO registered_agents(id, name, driver, enabled, supports_lead, supports_code, supports_media, model, config_json, description, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        driver=excluded.driver,
        enabled=excluded.enabled,
        supports_lead=excluded.supports_lead,
        supports_code=excluded.supports_code,
        supports_media=excluded.supports_media,
        model=excluded.model,
        config_json=excluded.config_json,
        description=excluded.description,
        updated_at=excluded.updated_at
    `).run(
      norm.id,
      norm.name,
      norm.driver,
      norm.enabled ? 1 : 0,
      norm.supports_lead ? 1 : 0,
      norm.supports_code ? 1 : 0,
      norm.supports_media ? 1 : 0,
      norm.model,
      JSON.stringify(norm.config),
      norm.description,
      ts
    )
    return this.getCustomAgent(norm.id)
  }

  removeAgent(id) {
    const cleanId = String(id || '').trim().toLowerCase()
    const info = this.db.prepare('DELETE FROM registered_agents WHERE id=?').run(cleanId)
    if (!info.changes) fail('未找到该自定义智能体', 404, 'agent_not_found')
    return {deleted: true, id: cleanId}
  }

  disabledBuiltinSet() {
    const fromCfg = Array.isArray(this.cfg?.plugins?.disabledAgents) ? this.cfg.plugins.disabledAgents : []
    const row = this.db.prepare("SELECT value_json FROM component_settings WHERE key='disabled_agents'").get()
    let fromDb = []
    if (row?.value_json) {
      try {
        const parsed = JSON.parse(row.value_json)
        if (Array.isArray(parsed)) fromDb = parsed
      } catch {}
    }
    return new Set([...fromCfg, ...fromDb].map(x => String(x || '').trim().toLowerCase()).filter(Boolean))
  }

  setDisabledBuiltins(ids = []) {
    if (!Array.isArray(ids)) fail('disabledAgents 需要字符串数组')
    const clean = [...new Set(ids.map(x => String(x || '').trim().toLowerCase()).filter(Boolean))]
    this.db.prepare(`
      INSERT INTO component_settings(key, value_json, updated_at) VALUES('disabled_agents', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
    `).run(JSON.stringify(clean), now())
    return clean
  }

  componentOverrides() {
    const row = this.db.prepare("SELECT value_json FROM component_settings WHERE key='components'").get()
    return {
      ...(this.cfg?.components && typeof this.cfg.components === 'object' ? this.cfg.components : {}),
      ...(this.cfg?.plugins?.components && typeof this.cfg.plugins.components === 'object' ? this.cfg.plugins.components : {}),
      ...(row ? parseJsonSafe(row.value_json) : {})
    }
  }

  updateComponentOverrides(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('components 配置需要 JSON 对象')
    const current = this.componentOverrides()
    const next = {...current, ...patch}
    this.db.prepare(`
      INSERT INTO component_settings(key, value_json, updated_at) VALUES('components', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
    `).run(JSON.stringify(next), now())
    return next
  }

  allVisibleAgents() {
    const disabled = this.disabledBuiltinSet()
    const labels = identityLabels(this.cfg).agents || {}
    const builtins = BUILTIN_AGENT_CATALOG.map(b => ({
      ...b,
      name: labels[b.id] || b.name,
      enabled: !disabled.has(b.id)
    }))
    const customs = this.listCustomAgents({includeDisabled: true})
    return [...builtins, ...customs]
  }
}

export async function runCustomCliAgent({agentDef, task, cwd, workspace, brief, signal, log = () => {}, clean = x => String(x ?? ''), timeoutMs = 15 * 60 * 1000}) {
  const cfg = agentDef?._rawConfig || agentDef?.config || {}
  const command = String(cfg.command || '').trim()
  if (!command) return {error: true, detail: `自定义 CLI 智能体 ${agentDef?.id} 缺少 command 配置`}
  const args = Array.isArray(cfg.args) ? cfg.args.map(String) : []
  const replyFile = path.join(workspace, 'REPLY.md')

  return new Promise(resolve => {
    const useGroup = process.platform !== 'win32'
    const child = spawn(command, args, {
      cwd,
      detached: useGroup,
      env: buildSanitizedCliChildEnv({
        AGENT_CONSOLE_TASK_ID: task.id,
        AGENT_CONSOLE_WORKSPACE: workspace,
        AGENT_CONSOLE_WORKTREE: cwd,
        AGENT_CONSOLE_TASK_FILE: path.join(workspace, 'TASK.md'),
        AGENT_CONSOLE_REPLY_FILE: replyFile
      }),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const killGroup = () => {
      if (useGroup && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
      }
      try { child.kill('SIGKILL') } catch {}
    }
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killGroup()
    }, timeoutMs)
    const onAbort = () => { killGroup() }
    signal?.addEventListener('abort', onAbort, {once: true})

    child.stdout.on('data', chunk => {
      const txt = chunk.toString('utf8')
      if (stdout.length < 256 * 1024) stdout += txt
      const line = clean(txt.trim().split(/\r?\n/)[0] || '').slice(0, 140)
      if (line) log(`[${agentDef.id}] ${line}`)
    })
    child.stderr.on('data', chunk => {
      const txt = chunk.toString('utf8')
      if (stderr.length < 64 * 1024) stderr += txt
    })
    child.stdin.on('error', () => {})
    child.stdin.end(brief)

    child.on('error', err => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({error: true, detail: `CLI 智能体 ${agentDef.id} 启动失败：${clean(err.message)}`})
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (timedOut) return resolve({error: true, detail: `CLI 智能体 ${agentDef.id} 执行超时`})
      let hasReply = false
      try { hasReply = fs.existsSync(replyFile) && fs.readFileSync(replyFile, 'utf8').trim().length > 0 } catch {}
      if (!hasReply && code === 0 && stdout.trim()) {
        fs.writeFileSync(replyFile, clean(stdout.trim()) + '\n', {mode: 0o600})
        hasReply = true
      }
      if (code !== 0 || !hasReply) {
        return resolve({
          error: true,
          detail: `CLI 智能体 ${agentDef.id} 未完成交付 (code=${code})：${clean((stderr || stdout).trim()).slice(0, 220)}`
        })
      }
      resolve({error: false, detail: `自定义 CLI 智能体 ${agentDef.name} (${agentDef.id}) 执行完成`})
    })
  })
}

export async function runCustomOpenaiAgent({agentDef, task, cwd, workspace, brief, route, signal, log, clean, beforeRequest}) {
  const cfg = agentDef?._rawConfig || agentDef?.config || {}
  const envKeyName = cfg.apiKeyEnv ? validatePluginSecretEnvName(cfg.apiKeyEnv, 'apiKeyEnv') : ''
  const apiKey = String(cfg.apiKey || (envKeyName ? process.env[envKeyName] : '') || process.env.AGENT_CONSOLE_OPENAI_API_KEY || '').trim()
  if (!apiKey) {
    return {error: true, detail: `自定义智能体 ${agentDef.id} 未配置 API Key（请配置 apiKey 或环境变量 ${cfg.apiKeyEnv || 'AGENT_CONSOLE_OPENAI_API_KEY'}）`}
  }
  const enrichedBrief = cfg.systemPrompt ? `## 智能体专属角色设定\n\n${cfg.systemPrompt}\n\n---\n\n${brief}` : brief
  return directOpenaiRun({
    task,
    cwd,
    workspace,
    brief: enrichedBrief,
    route: {...route, model: route?.model || agentDef.model || 'gpt-4o-mini'},
    signal,
    log,
    clean,
    beforeRequest,
    directConfig: {
      enabled: true,
      baseUrl: cfg.baseUrl || 'https://api.openai.com/v1',
      apiKey,
      model: agentDef.model || 'gpt-4o-mini',
      reviewModel: agentDef.model || 'gpt-4o-mini'
    }
  })
}

export async function triggerCustomWebhookAgent({agentDef, task, brief, hubPort = 42861, fetchImpl = fetch}) {
  const cfg = agentDef?._rawConfig || agentDef?.config || {}
  const url = validatePluginEndpointUrl(String(cfg.webhookUrl || '').trim(), 'webhook webhookUrl')
  const secretEnvName = cfg.secretEnv ? validatePluginSecretEnvName(cfg.secretEnv, 'secretEnv') : ''
  const secret = String(cfg.secret || (secretEnvName ? process.env[secretEnvName] : '') || '').trim()
  const payload = JSON.stringify({
    event: 'task.dispatched',
    task_id: task.id,
    title: task.title,
    description: task.description,
    acceptance_criteria: task.acceptance_criteria,
    assignee: task.assignee,
    repository: task.repository || null,
    brief,
    mcp_endpoint: `http://127.0.0.1:${hubPort}/mcp`,
    submit_endpoint: `http://127.0.0.1:${hubPort}/tasks/${task.id}/agent-submit`,
    dispatched_at: now()
  })
  const headers = {'Content-Type': 'application/json'}
  if (secret) {
    headers['X-Agent-Console-Signature'] = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex')
  }
  const res = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
    headers,
    body: payload
  })
  if (!res.ok) {
    throw new Error(`Webhook 返回 HTTP ${res.status}`)
  }
  let data = {}
  try { data = await res.json() } catch {}
  return data
}
