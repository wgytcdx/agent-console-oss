import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {spawn, spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {probeRunningHub, parseGitStatusPorcelain} from './release-preflight.mjs'
import {secretPattern} from './magpie-sync.mjs'

export const BOOT_DRILL_SCHEMA_VERSION = '1.0'
export const PRODUCTION_HUB_PORT = 42861
export const DEFAULT_LIVE_HUB_URL = `http://127.0.0.1:${PRODUCTION_HUB_PORT}`

const DEFAULT_REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))

export const REQUIRED_SQLITE_TABLES = Object.freeze({
  core: [
    'tasks',
    'task_runs',
    'task_events',
    'quota_accounts',
    'dispatch_queue',
    'task_failures',
    'alert_notifications'
  ],
  anomaly_digest: [
    'anomaly_digest_state',
    'anomaly_digest_runs',
    'anomaly_digest_deliveries'
  ],
  jarvis_core: [
    'jarvis_tasks',
    'jarvis_events',
    'jarvis_confirmations'
  ],
  jarvis_memory: [
    'jarvis_memories',
    'jarvis_memory_audit'
  ],
  jarvis_telemetry: [
    'jarvis_turn_telemetry'
  ],
  jarvis_memory_candidates: [
    'jarvis_memory_candidates',
    'jarvis_memory_candidate_audit'
  ]
})

const SENSITIVE_ENV_KEYS_TO_STRIP = [
  'AGENT_CONSOLE_WEBHOOK_URL',
  'AGENT_CONSOLE_WEBHOOK_SECRET',
  'AGENT_CONSOLE_WEBHOOK_FORMAT',
  'AGENT_CONSOLE_FEISHU_CHAT_ID',
  'AGENT_CONSOLE_FEISHU_CREDENTIALS',
  'AGENT_CONSOLE_TOKEN',
  'AGENT_CONSOLE_URL',
  'AGENT_CONSOLE_AGY_ACCOUNT',
  'AGENT_CONSOLE_DOT_ISOLATED',
  'HUB_TOKEN',
  'HUB_UI_SMOKE',
  'HUB_UI_SMOKE_ASSETS',
  'JARVIS_RELAY_URL',
  'JARVIS_TELEMETRY_ENABLED',
  'JARVIS_MEMORY_CANDIDATES_ENABLED',
  'JARVIS_MEMORY_INJECTION_ENABLED',
  'JARVIS_LOCAL_LLM_URL',
  'JARVIS_LOCAL_LLM_MODEL',
  'JARVIS_LOCAL_LLM_KEY',
  'PTY_DAEMON_SOCKET',
  'AGENT_CONSOLE_PTY_SOCK',
  'MAGPIE_URL'
]

class DrillFailure extends Error {
  constructor(step, title, message, {expected = null, actual = null, hint = null, code = 'DRILL_ASSERTION_FAILED'} = {}) {
    super(message)
    this.name = 'DrillFailure'
    this.step = step
    this.title = title
    this.expected = expected
    this.actual = actual
    this.hint = hint
    this.code = code
  }
}

function defaultGitExec(args, {cwd, timeoutMs = 15000} = {}) {
  const res = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs
  })
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  }
}

function parsePortFromUrl(rawUrl, fallback = PRODUCTION_HUB_PORT) {
  try {
    const u = new URL(String(rawUrl || DEFAULT_LIVE_HUB_URL))
    if (u.port) return Number(u.port)
    return u.protocol === 'https:' ? 443 : 80
  } catch {
    return fallback
  }
}

function isSubPathOrSame(childPath, parentPath) {
  if (!childPath || !parentPath) return false
  const resolvedChild = path.resolve(childPath)
  const resolvedParent = path.resolve(parentPath)
  const rel = path.relative(resolvedParent, resolvedChild)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid)) || Number(pid) <= 1) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}

async function allocateLoopbackPort(excludedPorts = new Set()) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    const addr = srv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    await new Promise(resolve => srv.close(resolve))
    if (port > 0 && !excludedPorts.has(port)) {
      return port
    }
  }
  throw new Error('无法分配非冲突回环临时端口')
}

async function startMockMagpieServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    const method = req.method || 'GET'
    const urlPath = req.url || '/'
    requests.push({method, path: urlPath, at: new Date().toISOString()})
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (method === 'GET' && urlPath.startsWith('/v1/models')) {
      res.writeHead(200)
      res.end(JSON.stringify({object: 'list', data: []}))
      return
    }
    if (method === 'GET' && urlPath.startsWith('/v1/magpie/quotas')) {
      res.writeHead(200)
      res.end(JSON.stringify({data: []}))
      return
    }
    res.writeHead(200)
    res.end(JSON.stringify({ok: true, mock: true}))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function sanitizeLogText(text, secrets = [], {maxLines = 30, maxLineLen = 260} = {}) {
  let cleaned = String(text || '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      cleaned = cleaned.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
    }
  }
  cleaned = cleaned
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{3,}|eyJ[A-Za-z0-9._-]{3,}|AIza[\w-]{10,})/gi, '[REDACTED]')
    .replace(/(token["']?\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi, '$1[REDACTED]$3')
    .replace(/(authorization["']?\s*[:=]\s*["']?)([^\r\n"']+)(["']?)/gi, '$1[REDACTED]$3')
  // Final safety net against magpie-sync secretPattern
  if (secretPattern.test(cleaned)) {
    cleaned = cleaned.replace(new RegExp(secretPattern.source, 'gi'), '[REDACTED]')
  }
  const lines = cleaned
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(Boolean)
  const tail = lines.slice(-Math.max(1, maxLines)).map(l => (
    l.length > maxLineLen ? `${l.slice(0, maxLineLen)}…` : l
  ))
  return tail
}

function detectMainWorktreePath(repoRoot, explicitMainWorktree, gitExec) {
  if (explicitMainWorktree) return path.resolve(explicitMainWorktree)
  const res = gitExec(['worktree', 'list', '--porcelain'], {cwd: repoRoot})
  if (res.status !== 0) return path.resolve(repoRoot)
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      return path.resolve(line.slice('worktree '.length).trim())
    }
  }
  return path.resolve(repoRoot)
}

function captureGitSnapshot(worktreePath, gitExec) {
  if (!worktreePath) {
    return {accessible: false, path: null, head: null, status_raw: null, dirty_count: null}
  }
  try {
    if (!fs.existsSync(worktreePath)) {
      return {accessible: false, path: worktreePath, head: null, status_raw: null, dirty_count: null}
    }
  } catch {
    return {accessible: false, path: worktreePath, head: null, status_raw: null, dirty_count: null}
  }
  const headRes = gitExec(['rev-parse', 'HEAD'], {cwd: worktreePath})
  const stRes = gitExec(['status', '--porcelain=v1', '-uall'], {cwd: worktreePath})
  if (headRes.status !== 0 || stRes.status !== 0) {
    return {
      accessible: false,
      path: worktreePath,
      head: null,
      status_raw: null,
      dirty_count: null,
      error: (stRes.stderr || headRes.stderr || 'git_inaccessible').trim()
    }
  }
  const parsed = parseGitStatusPorcelain(stRes.stdout)
  return {
    accessible: true,
    path: worktreePath,
    head: headRes.stdout.trim(),
    status_raw: stRes.stdout,
    dirty_count: parsed.dirty_count
  }
}

function captureFileStatSnapshot(filePath) {
  if (!filePath) return {exists: false, accessible: false}
  try {
    const st = fs.statSync(filePath)
    return {
      exists: true,
      accessible: true,
      ino: st.ino,
      size: st.size,
      mtime_ms: st.mtimeMs,
      mode: `0${(st.mode & 0o777).toString(8)}`
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return {exists: false, accessible: true}
    return {exists: null, accessible: false, error: err?.code || 'stat_error'}
  }
}

function fileStatEqual(a, b) {
  if (!a || !b) return true
  if (a.accessible === false && b.accessible === false) return true
  if (a.exists !== b.exists) return false
  if (!a.exists) return true
  return a.ino === b.ino && a.size === b.size && a.mtime_ms === b.mtime_ms && a.mode === b.mode
}

function summarizeLiveHubSnapshot(probe) {
  if (!probe) return null
  return {
    skipped: Boolean(probe.skipped),
    url: probe.url,
    reachable: probe.reachable,
    error: probe.error || null,
    build: probe.build
      ? {
        pid: probe.build.pid ?? null,
        started_at: probe.build.started_at ?? null,
        running_head: probe.build.running_head ?? null,
        disk_head: probe.build.disk_head ?? null,
        reload_needed: Boolean(probe.build.reload_needed)
      }
      : null,
    health: probe.health
      ? {
        status: probe.health.status ?? null,
        http_status: probe.health.http_status ?? null,
        health_status: probe.health.health_status ?? null
      }
      : null
  }
}

function compareLiveHubSnapshots(before, after) {
  if (!before || !after) return {unchanged: true, diff: []}
  if (before.skipped && after.skipped) return {unchanged: true, diff: []}
  const diff = []
  if (before.reachable !== after.reachable) {
    diff.push(`reachable: ${before.reachable} -> ${after.reachable}`)
  }
  if (before.reachable && after.reachable) {
    const bBuild = before.build || {}
    const aBuild = after.build || {}
    for (const key of ['pid', 'started_at', 'running_head', 'disk_head', 'reload_needed']) {
      if (bBuild[key] !== aBuild[key]) {
        diff.push(`build.${key}: ${JSON.stringify(bBuild[key])} -> ${JSON.stringify(aBuild[key])}`)
      }
    }
    const bHealth = before.health || {}
    const aHealth = after.health || {}
    for (const key of ['status', 'http_status', 'health_status']) {
      if (bHealth[key] !== aHealth[key]) {
        diff.push(`health.${key}: ${JSON.stringify(bHealth[key])} -> ${JSON.stringify(aHealth[key])}`)
      }
    }
  }
  return {unchanged: diff.length === 0, diff}
}

async function httpReqJson(baseUrl, reqPath, {method = 'GET', token = null, origin = undefined, body = undefined, timeoutMs = 5000} = {}) {
  const headers = {Accept: 'application/json'}
  if (token) headers.Authorization = `Bearer ${token}`
  if (origin !== undefined) headers.Origin = origin
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  })
  const text = await res.text()
  const byteLength = Buffer.byteLength(text, 'utf8')
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  return {
    ok: res.ok,
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    text,
    byteLength,
    data
  }
}

function buildIsolatedChildEnv({tmpHome, hubHome, ptySock, mockMagpieUrl}) {
  const env = {...process.env}
  for (const key of SENSITIVE_ENV_KEYS_TO_STRIP) {
    delete env[key]
  }
  env.HOME = tmpHome
  env.HUB_HOME = hubHome
  env.AGENT_CONSOLE_PTY_SOCK = ptySock
  env.AGENT_CONSOLE_MAGPIE_ENABLED = '0'
  env.AGENT_CONSOLE_DISABLE_AGY_PROBE = '1'
  env.MAGPIE_URL = mockMagpieUrl
  return env
}

async function stopChildGracefully(child, shutdownTimeoutMs = 5000) {
  if (!child) {
    return {process_exited: true, exit_code: null, exit_signal: null, forced_kill: false}
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      process_exited: true,
      exit_code: child.exitCode,
      exit_signal: child.signalCode,
      forced_kill: false
    }
  }
  const exited = once(child, 'exit').catch(() => {})
  try {
    child.kill('SIGTERM')
  } catch {}
  await Promise.race([exited, sleep(shutdownTimeoutMs)])
  let forcedKill = false
  if (child.exitCode === null && child.signalCode === null) {
    forcedKill = true
    try {
      child.kill('SIGKILL')
    } catch {}
    await Promise.race([exited, sleep(2000)])
  }
  return {
    process_exited: child.exitCode !== null || child.signalCode !== null,
    exit_code: child.exitCode,
    exit_signal: child.signalCode,
    forced_kill: forcedKill
  }
}

export async function runIsolatedBootDrill({
  repoRoot = DEFAULT_REPO_ROOT,
  serverScript = null,
  port = null,
  liveHubUrl = DEFAULT_LIVE_HUB_URL,
  liveHubToken = null,
  skipLiveHub = false,
  liveHubTimeoutMs = 2500,
  startupTimeoutMs = 15000,
  shutdownTimeoutMs = 5000,
  requestTimeoutMs = 5000,
  tmpBaseDir = os.tmpdir(),
  keepTmp = false,
  mainWorktreePath = null,
  fetchImpl = globalThis.fetch,
  gitExec = defaultGitExec,
  configOverrides = null
} = {}) {
  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  const resolvedRepoRoot = path.resolve(repoRoot)
  const resolvedServerScript = serverScript
    ? path.resolve(serverScript)
    : path.join(resolvedRepoRoot, 'hub', 'src', 'server.mjs')
  const resolvedMainWorktree = detectMainWorktreePath(resolvedRepoRoot, mainWorktreePath, gitExec)
  const realMainHubRoot = path.join(resolvedMainWorktree, 'hub')
  const realMainConfigPath = path.join(realMainHubRoot, 'config.json')
  const liveHubPort = parsePortFromUrl(liveHubUrl, PRODUCTION_HUB_PORT)

  const steps = []
  const secrets = []
  let rawLogs = ''
  const appendLog = chunk => {
    rawLogs += chunk.toString('utf8')
    if (rawLogs.length > 64 * 1024) {
      rawLogs = rawLogs.slice(-64 * 1024)
    }
  }

  let tmpRoot = null
  let hubHome = null
  let dbPath = null
  let configPath = null
  let drillPort = null
  let mockMagpie = null
  let child = null
  let execToken = null
  let readOnlyToken = null
  let dotToken = null

  let beforeMainGit = null
  let beforeCandGit = null
  let beforeMainCfgStat = null
  let beforeLiveHub = null

  const assertions = {
    health: null,
    sqlite: null,
    defaults: null,
    rbac: null,
    zero_outbound_push: null
  }
  const cleanup = {
    process_exited: null,
    exit_code: null,
    exit_signal: null,
    forced_kill: false,
    process_alive_after: null,
    tmp_removed: null,
    tmp_exists_after: null,
    mock_magpie_closed: false
  }
  const zeroTouch = {
    ok: false,
    port_isolated: false,
    paths_isolated: false,
    live_hub: null,
    main_worktree: null,
    candidate_worktree: null
  }

  async function runStep(id, title, fn) {
    const t0 = Date.now()
    try {
      const detail = await fn()
      steps.push({
        id,
        title,
        ok: true,
        duration_ms: Date.now() - t0,
        detail: detail || 'ok'
      })
      return detail
    } catch (err) {
      const df = err instanceof DrillFailure
        ? err
        : new DrillFailure(id, title, err?.message || String(err), {
          expected: '步骤执行无异常',
          actual: err?.message || String(err),
          hint: '检查下方脱敏日志与参数配置'
        })
      steps.push({
        id,
        title,
        ok: false,
        duration_ms: Date.now() - t0,
        detail: df.message,
        expected: df.expected,
        actual: df.actual,
        hint: df.hint
      })
      throw df
    }
  }

  let failure = null
  try {
    // Step 1: Pre-drill zero-touch baseline & port guard
    await runStep('preflight_snapshot', '演练前零触碰基线快照与端口隔离检查', async () => {
      if (!fs.existsSync(resolvedServerScript)) {
        throw new DrillFailure(
          'preflight_snapshot',
          '演练前零触碰基线快照与端口隔离检查',
          `候选 Hub 入口文件不存在: ${resolvedServerScript}`,
          {
            expected: 'hub/src/server.mjs 存在',
            actual: resolvedServerScript,
            hint: '检查 --repo 或 --server-script 路径是否正确'
          }
        )
      }

      if (port !== null && port !== undefined) {
        const numPort = Number(port)
        if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
          throw new DrillFailure(
            'preflight_snapshot',
            '演练前零触碰基线快照与端口隔离检查',
            `无效的演练端口: ${port}`,
            {
              expected: '1..65535 范围内的非生产端口',
              actual: String(port),
              hint: '省略 --port 以自动分配系统随机临时端口'
            }
          )
        }
        if (numPort === PRODUCTION_HUB_PORT || (!skipLiveHub && numPort === liveHubPort)) {
          throw new DrillFailure(
            'preflight_snapshot',
            '演练前零触碰基线快照与端口隔离检查',
            `严禁占用运行中 Hub 生产端口 (${numPort})`,
            {
              expected: `port !== ${PRODUCTION_HUB_PORT} 且 !== liveHubPort (${liveHubPort})`,
              actual: `port=${numPort}`,
              hint: '移除 --port 42861 或改用随机临时端口',
              code: 'FORBIDDEN_PRODUCTION_PORT'
            }
          )
        }
        drillPort = numPort
      } else {
        const excluded = new Set([PRODUCTION_HUB_PORT, liveHubPort])
        drillPort = await allocateLoopbackPort(excluded)
      }

      zeroTouch.port_isolated = drillPort !== PRODUCTION_HUB_PORT && (skipLiveHub || drillPort !== liveHubPort)
      beforeMainGit = captureGitSnapshot(resolvedMainWorktree, gitExec)
      beforeCandGit = resolvedMainWorktree === resolvedRepoRoot
        ? beforeMainGit
        : captureGitSnapshot(resolvedRepoRoot, gitExec)
      beforeMainCfgStat = captureFileStatSnapshot(realMainConfigPath)

      const liveProbe = await probeRunningHub({
        hubUrl: liveHubUrl,
        hubRoot: realMainHubRoot,
        token: liveHubToken,
        timeoutMs: liveHubTimeoutMs,
        skip: skipLiveHub,
        fetchImpl,
        repoRoot: resolvedRepoRoot,
        gitExec
      })
      beforeLiveHub = summarizeLiveHubSnapshot(liveProbe)

      return `drill_port=${drillPort} (excluded=${PRODUCTION_HUB_PORT}), live_hub=${beforeLiveHub.skipped ? 'skipped' : (beforeLiveHub.reachable ? `reachable(pid=${beforeLiveHub.build?.pid},head=${beforeLiveHub.build?.running_head})` : `unreachable(${beforeLiveHub.error})`)}`
    })

    // Step 2: Create isolated temp workspace, mock Magpie, 0600 config
    await runStep('prepare_isolation', '创建系统临时隔离沙箱、0600 配置与 Mock 依赖', async () => {
      const baseTmp = path.resolve(tmpBaseDir || os.tmpdir())
      tmpRoot = fs.mkdtempSync(path.join(baseTmp, 'ac-boot-drill-'))
      fs.chmodSync(tmpRoot, 0o700)

      if (isSubPathOrSame(tmpRoot, resolvedRepoRoot) || isSubPathOrSame(tmpRoot, resolvedMainWorktree)) {
        throw new DrillFailure(
          'prepare_isolation',
          '创建系统临时隔离沙箱、0600 配置与 Mock 依赖',
          `临时目录落入仓库目录内: ${tmpRoot}`,
          {
            expected: '系统临时目录严格位于主仓库与候选工作区之外',
            actual: tmpRoot,
            hint: '不要将 --tmp-dir 指向仓库内目录'
          }
        )
      }

      hubHome = path.join(tmpRoot, 'hub')
      const tmpHome = path.join(tmpRoot, 'home')
      const runDir = path.join(tmpRoot, 'run')
      fs.mkdirSync(hubHome, {recursive: true, mode: 0o700})
      fs.mkdirSync(tmpHome, {recursive: true, mode: 0o700})
      fs.mkdirSync(runDir, {recursive: true, mode: 0o700})
      fs.chmodSync(hubHome, 0o700)
      fs.chmodSync(tmpHome, 0o700)
      fs.chmodSync(runDir, 0o700)

      dbPath = path.join(hubHome, 'data', 'ledger.sqlite')
      configPath = path.join(hubHome, 'config.json')
      const realMainDbPath = path.join(realMainHubRoot, 'data', 'ledger.sqlite')
      zeroTouch.paths_isolated = (
        path.resolve(hubHome) !== path.resolve(realMainHubRoot) &&
        path.resolve(configPath) !== path.resolve(realMainConfigPath) &&
        path.resolve(dbPath) !== path.resolve(realMainDbPath) &&
        !isSubPathOrSame(tmpRoot, resolvedMainWorktree) &&
        !isSubPathOrSame(tmpRoot, resolvedRepoRoot)
      )

      mockMagpie = await startMockMagpieServer()
      const unusedCanvasPort = await allocateLoopbackPort(new Set([PRODUCTION_HUB_PORT, liveHubPort, drillPort, mockMagpie.port]))

      execToken = randomBytes(32).toString('base64url')
      secrets.push(execToken)

      const cfgObj = {
        token: execToken,
        port: drillPort,
        tailscaleIp: 'disabled',
        canvasPort: unusedCanvasPort,
        magpie: {
          enabled: false,
          url: mockMagpie.url
        },
        externalAssets: {
          seedPreset: 'clean'
        },
        feishu: {},
        notifications: {
          webhook: {
            enabled: false,
            url: ''
          }
        },
        phase2: {
          sweepEnabled: false,
          agyEnabled: false,
          aliceFeishu: null,
          anomalyFeishu: false,
          sweepFeishuRecipient: ''
        },
        ...(configOverrides && typeof configOverrides === 'object' ? configOverrides : {})
      }

      fs.writeFileSync(configPath, JSON.stringify(cfgObj, null, 2) + '\n', {mode: 0o600})
      fs.chmodSync(configPath, 0o600)

      const mode = fs.statSync(configPath).mode & 0o777
      if (mode !== 0o600) {
        throw new DrillFailure(
          'prepare_isolation',
          '创建系统临时隔离沙箱、0600 配置与 Mock 依赖',
          `临时 config.json 权限不符合 0600 要求`,
          {
            expected: '0600',
            actual: `0${mode.toString(8)}`,
            hint: '检查文件系统权限掩码或 chmod 支持'
          }
        )
      }

      return `tmp_root=${tmpRoot}, config_mode=0600, mock_magpie=127.0.0.1:${mockMagpie.port}`
    })

    const baseUrl = `http://127.0.0.1:${drillPort}`

    // Step 3: Spawn candidate Hub and wait until /health 200
    await runStep('boot_candidate_hub', '启动候选隔离 Hub 实例并等待就绪', async () => {
      const childEnv = buildIsolatedChildEnv({
        tmpHome: path.join(tmpRoot, 'home'),
        hubHome,
        ptySock: path.join(tmpRoot, 'run', 'pty.sock'),
        mockMagpieUrl: mockMagpie.url
      })

      child = spawn(process.execPath, [resolvedServerScript], {
        cwd: path.join(resolvedRepoRoot, 'hub'),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      child.stdout?.on('data', appendLog)
      child.stderr?.on('data', appendLog)

      const deadline = Date.now() + Math.max(500, Number(startupTimeoutMs) || 15000)
      let lastErr = 'not_ready_yet'
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new DrillFailure(
            'boot_candidate_hub',
            '启动候选隔离 Hub 实例并等待就绪',
            `候选 Hub 进程提前退出 (code=${child.exitCode}, signal=${child.signalCode})`,
            {
              expected: `进程常驻并在 127.0.0.1:${drillPort}/health 返回 HTTP 200`,
              actual: `exited(code=${child.exitCode}, signal=${child.signalCode})`,
              hint: '查看下方脱敏日志尾部定位启动/迁移报错行'
            }
          )
        }
        try {
          const r = await httpReqJson(baseUrl, '/health', {token: execToken, timeoutMs: 1200})
          if (r.status === 200 && r.data && typeof r.data === 'object') {
            break
          }
          lastErr = `HTTP ${r.status}`
        } catch (err) {
          lastErr = err?.cause?.code || err?.code || err?.message || 'connect_failed'
        }
        await sleep(60)
      }

      if (child.exitCode !== null || child.signalCode !== null) {
        throw new DrillFailure(
          'boot_candidate_hub',
          '启动候选隔离 Hub 实例并等待就绪',
          `候选 Hub 进程在就绪前退出 (code=${child.exitCode}, signal=${child.signalCode})`,
          {
            expected: `HTTP 200 on 127.0.0.1:${drillPort}/health`,
            actual: `exited(code=${child.exitCode}, signal=${child.signalCode})`,
            hint: '查看脱敏日志定位崩溃原因'
          }
        )
      }

      // Final readiness probe if loop ended on timeout
      let readyProbe
      try {
        readyProbe = await httpReqJson(baseUrl, '/health', {token: execToken, timeoutMs: 1500})
      } catch (err) {
        readyProbe = {status: 0, error: err?.cause?.code || err?.message || lastErr}
      }
      if (readyProbe.status !== 200) {
        throw new DrillFailure(
          'boot_candidate_hub',
          '启动候选隔离 Hub 实例并等待就绪',
          `等待候选 Hub 就绪超时 (${startupTimeoutMs}ms)`,
          {
            expected: `HTTP 200 on 127.0.0.1:${drillPort}/health`,
            actual: readyProbe.status ? `HTTP ${readyProbe.status}` : String(readyProbe.error || lastErr),
            hint: '检查端口监听、SQLite 初始化阻塞或调大 --startup-timeout-ms'
          }
        )
      }

      // Read auto-bootstrapped readOnlyToken & dotToken and assert 0600 permissions
      const roPath = path.join(hubHome, 'data', 'dashboard-auth.json')
      const dotPath = path.join(hubHome, 'data', 'dot-auth.json')
      for (const [label, filePath] of [['dashboard-auth.json', roPath], ['dot-auth.json', dotPath]]) {
        if (!fs.existsSync(filePath)) {
          throw new DrillFailure(
            'boot_candidate_hub',
            '启动候选隔离 Hub 实例并等待就绪',
            `Hub 启动后未生成 ${label}`,
            {
              expected: `${filePath} 存在且权限 0600`,
              actual: 'file_missing',
              hint: '检查 hub/src/config.mjs configure() 令牌初始化流程'
            }
          )
        }
        const m = fs.statSync(filePath).mode & 0o777
        if (m !== 0o600) {
          throw new DrillFailure(
            'boot_candidate_hub',
            '启动候选隔离 Hub 实例并等待就绪',
            `${label} 权限非 0600`,
            {
              expected: '0600',
              actual: `0${m.toString(8)}`,
              hint: '检查 configure() umask 0077 与 writeFileSync 0600'
            }
          )
        }
      }
      readOnlyToken = JSON.parse(fs.readFileSync(roPath, 'utf8')).token
      dotToken = JSON.parse(fs.readFileSync(dotPath, 'utf8')).token
      if (readOnlyToken) secrets.push(readOnlyToken)
      if (dotToken) secrets.push(dotToken)
      if (!readOnlyToken || readOnlyToken === execToken) {
        throw new DrillFailure(
          'boot_candidate_hub',
          '启动候选隔离 Hub 实例并等待就绪',
          '只读令牌缺失或与执行令牌相同',
          {
            expected: 'distinct readOnlyToken (>= 32 chars)',
            actual: readOnlyToken ? 'same_as_exec_token' : 'missing',
            hint: '检查 hub/src/config.mjs 只读令牌生成逻辑'
          }
        )
      }

      return `pid=${child.pid}, port=${drillPort}, auth_files_0600=ok`
    })

    // Step 4: Assert /health 200 and new fields + /v2/state < 20KB
    await runStep('assert_health_contract', '断言 /health 200 新字段与 /v2/state 体积护栏', async () => {
      const hRes = await httpReqJson(baseUrl, '/health', {token: execToken, timeoutMs: requestTimeoutMs})
      if (hRes.status !== 200 || !hRes.data || typeof hRes.data !== 'object') {
        throw new DrillFailure(
          'assert_health_contract',
          '断言 /health 200 新字段与 /v2/state 体积护栏',
          `/health 返回异常状态 ${hRes.status}`,
          {
            expected: 'HTTP 200 JSON object',
            actual: `HTTP ${hRes.status}`,
            hint: '检查 server.mjs /health 路由处理与异常处理'
          }
        )
      }
      const h = hRes.data
      const checks = [
        [h.components?.hub === true, 'components.hub === true', JSON.stringify(h.components?.hub)],
        [typeof h.health_status === 'string' && ['ok', 'degraded', 'critical'].includes(h.health_status), 'health_status in [ok,degraded,critical]', JSON.stringify(h.health_status)],
        [typeof h.health_summary === 'string' && h.health_summary.length > 0, 'non-empty health_summary', JSON.stringify(h.health_summary)],
        [Boolean(h.component_details && typeof h.component_details === 'object' && h.component_details.hub?.ok === true), 'component_details.hub.ok === true', JSON.stringify(h.component_details?.hub)],
        [h.component_details?.hub?.target === `127.0.0.1:${drillPort}`, `component_details.hub.target === 127.0.0.1:${drillPort}`, JSON.stringify(h.component_details?.hub?.target)],
        [Array.isArray(h.degradations), 'Array.isArray(degradations)', typeof h.degradations],
        [Boolean(h.task_watchdog && h.task_watchdog.non_destructive === true && h.task_watchdog.status === 'ok' && h.task_watchdog.stalled_total === 0), 'task_watchdog{non_destructive:true,status:ok,stalled_total:0}', JSON.stringify(h.task_watchdog ? {non_destructive: h.task_watchdog.non_destructive, status: h.task_watchdog.status, stalled_total: h.task_watchdog.stalled_total} : null)],
        [Boolean(h.anomaly_digest && h.anomaly_digest.endpoint === '/api/anomalies/digest' && h.anomaly_digest.consumer), 'anomaly_digest with endpoint & consumer', JSON.stringify(h.anomaly_digest ? {endpoint: h.anomaly_digest.endpoint, has_consumer: Boolean(h.anomaly_digest.consumer)} : null)],
        [h.anomaly_digest?.consumer?.enabled === false && h.anomaly_digest?.consumer?.health === 'disabled', 'anomaly_digest.consumer{enabled:false,health:disabled}', JSON.stringify(h.anomaly_digest?.consumer ? {enabled: h.anomaly_digest.consumer.enabled, health: h.anomaly_digest.consumer.health} : null)],
        [h.build?.pid === child.pid, `build.pid === ${child.pid}`, JSON.stringify(h.build?.pid)]
      ]
      for (const [ok, expected, actual] of checks) {
        if (!ok) {
          throw new DrillFailure(
            'assert_health_contract',
            '断言 /health 200 新字段与 /v2/state 体积护栏',
            `/health 字段断言失败: 期望 ${expected}`,
            {
              expected,
              actual,
              hint: '检查 hub/src/health.mjs、task-watchdog.mjs 与 server.mjs /health 组装逻辑'
            }
          )
        }
      }

      // Bonus Round 5 guardrail: GET /v2/state < 20KB with X-Hub-Contract-Version: 2.0
      const v2Res = await httpReqJson(baseUrl, '/v2/state', {token: execToken, timeoutMs: requestTimeoutMs})
      if (v2Res.status !== 200 || v2Res.headers['x-hub-contract-version'] !== '2.0' || v2Res.byteLength >= 20480) {
        throw new DrillFailure(
          'assert_health_contract',
          '断言 /health 200 新字段与 /v2/state 体积护栏',
          `/v2/state 契约或 <20KB 体积护栏未通过`,
          {
            expected: 'HTTP 200, X-Hub-Contract-Version: 2.0, bytes < 20480',
            actual: `HTTP ${v2Res.status}, header=${v2Res.headers['x-hub-contract-version']}, bytes=${v2Res.byteLength}`,
            hint: '检查 hub/src/v2-routes.mjs compactV2StatePayload'
          }
        )
      }

      assertions.health = {
        status_code: hRes.status,
        health_status: h.health_status,
        hub_ok: h.components.hub,
        has_component_details: true,
        has_task_watchdog: true,
        has_anomaly_digest: true,
        v2_state_bytes: v2Res.byteLength,
        v2_state_under_20kb: v2Res.byteLength < 20480
      }

      return `health=200(${h.health_status}), component_details/task_watchdog/anomaly_digest=ok, v2/state=${v2Res.byteLength}B(<20KB)`
    })

    // Step 5: Verify SQLite migrations & all required tables in read-only mode
    await runStep('assert_sqlite_migrations', '断言 SQLite 迁移版本与新能力建表完整', async () => {
      if (!fs.existsSync(dbPath)) {
        throw new DrillFailure(
          'assert_sqlite_migrations',
          '断言 SQLite 迁移版本与新能力建表完整',
          `临时 SQLite 数据库文件未创建: ${dbPath}`,
          {
            expected: `${dbPath} 存在`,
            actual: 'file_missing',
            hint: '检查 HUB_HOME 环境变量与 Ledger 初始化路径'
          }
        )
      }
      const roDb = new DatabaseSync(dbPath, {readOnly: true})
      try {
        const userVersion = roDb.prepare('PRAGMA user_version').get()?.user_version
        const journalMode = String(roDb.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase()
        const tables = new Set(
          roDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
        )
        const allRequired = Object.values(REQUIRED_SQLITE_TABLES).flat()
        const missing = allRequired.filter(name => !tables.has(name))

        if (userVersion !== 1) {
          throw new DrillFailure(
            'assert_sqlite_migrations',
            '断言 SQLite 迁移版本与新能力建表完整',
            `SQLite PRAGMA user_version 不匹配`,
            {
              expected: 'user_version === 1',
              actual: `user_version === ${userVersion}`,
              hint: '检查 hub/migrations/001_route_and_reconcile.sql 与 Ledger.migrate()'
            }
          )
        }
        if (journalMode !== 'wal') {
          throw new DrillFailure(
            'assert_sqlite_migrations',
            '断言 SQLite 迁移版本与新能力建表完整',
            `SQLite journal_mode 非 WAL`,
            {
              expected: 'wal',
              actual: journalMode,
              hint: '检查 Ledger 构造函数 PRAGMA journal_mode=WAL'
            }
          )
        }
        if (missing.length > 0) {
          throw new DrillFailure(
            'assert_sqlite_migrations',
            '断言 SQLite 迁移版本与新能力建表完整',
            `SQLite 缺失必需表: ${missing.join(', ')}`,
            {
              expected: `全部 ${allRequired.length} 张表均已建表`,
              actual: `missing=[${missing.join(', ')}]`,
              hint: '检查 anomaly-digest / jarvis/memory / jarvis/memory-candidates / jarvis/telemetry 初始化逻辑'
            }
          )
        }

        assertions.sqlite = {
          user_version: userVersion,
          journal_mode: journalMode,
          tables_verified_count: allRequired.length,
          missing_tables: [],
          required_groups: Object.fromEntries(
            Object.entries(REQUIRED_SQLITE_TABLES).map(([k, list]) => [k, list.length])
          )
        }
        return `user_version=${userVersion}, journal_mode=${journalMode}, verified_tables=${allRequired.length}/${allRequired.length}`
      } finally {
        roDb.close()
      }
    })

    // Step 6: Verify default states & functional round-trip on watchdog, anomaly digest, memory, candidates, telemetry
    await runStep('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', async () => {
      // 6.1 Policy defaults
      const polRes = await httpReqJson(baseUrl, '/api/policy', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (polRes.status !== 200 || !polRes.data?.policy) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', `GET /api/policy 失败 (${polRes.status})`, {
          expected: 'HTTP 200 with policy object',
          actual: `HTTP ${polRes.status}`,
          hint: '检查 server.mjs /api/policy 只读鉴权与 loadQuotaPolicy'
        })
      }
      const pol = polRes.data.policy
      const policyChecks = [
        [pol.anomalyDigest?.notify?.enabled === false, 'policy.anomalyDigest.notify.enabled === false', JSON.stringify(pol.anomalyDigest?.notify?.enabled)],
        [pol.jarvisMemory?.injectionEnabled === true, 'policy.jarvisMemory.injectionEnabled === true', JSON.stringify(pol.jarvisMemory?.injectionEnabled)],
        [pol.jarvisTelemetry?.enabled === true, 'policy.jarvisTelemetry.enabled === true', JSON.stringify(pol.jarvisTelemetry?.enabled)],
        [pol.jarvisMemoryCandidates?.enabled === true, 'policy.jarvisMemoryCandidates.enabled === true', JSON.stringify(pol.jarvisMemoryCandidates?.enabled)]
      ]
      for (const [ok, expected, actual] of policyChecks) {
        if (!ok) {
          throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', `默认策略开关偏离预期: ${expected}`, {
            expected,
            actual,
            hint: '检查 hub/src/quota-policy.mjs defaultPolicy 默认值'
          })
        }
      }

      // 6.2 Watchdog endpoints
      const wdExec = await httpReqJson(baseUrl, '/tasks?stalled=1', {token: execToken, timeoutMs: requestTimeoutMs})
      const wdRo = await httpReqJson(baseUrl, '/api/dashboard/tasks?stalled=1', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (wdExec.status !== 200 || !Array.isArray(wdExec.data) || wdExec.data.length !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /tasks?stalled=1 响应异常', {
          expected: 'HTTP 200 []',
          actual: `HTTP ${wdExec.status}, len=${Array.isArray(wdExec.data) ? wdExec.data.length : typeof wdExec.data}`,
          hint: '检查 server.mjs /tasks?stalled=1 过滤逻辑'
        })
      }
      if (wdRo.status !== 200 || !Array.isArray(wdRo.data?.tasks) || wdRo.data.tasks.length !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /api/dashboard/tasks?stalled=1 响应异常', {
          expected: 'HTTP 200 {tasks: []}',
          actual: `HTTP ${wdRo.status}`,
          hint: '检查 server.mjs /api/dashboard/tasks?stalled=1'
        })
      }

      // 6.3 Anomaly digest preview (GET read-only & POST dry_run)
      const digGet = await httpReqJson(baseUrl, '/api/anomalies/digest', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (digGet.status !== 200 || digGet.data?.consumer?.enabled !== false || digGet.data?.consumer?.health !== 'disabled' || !digGet.data?.backlog_aging) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /api/anomalies/digest 默认态预览不符合预期', {
          expected: 'HTTP 200, consumer.enabled=false, consumer.health=disabled, backlog_aging present',
          actual: `HTTP ${digGet.status}, enabled=${digGet.data?.consumer?.enabled}, health=${digGet.data?.consumer?.health}`,
          hint: '检查 anomaly-digest.mjs 与 anomaly-digest-consumer.mjs 默认态'
        })
      }
      const digDry = await httpReqJson(baseUrl, '/api/anomalies/digest', {
        method: 'POST',
        token: execToken,
        body: {dry_run: true},
        timeoutMs: requestTimeoutMs
      })
      if (digDry.status !== 200 || digDry.data?.consumer?.enabled !== false || digDry.data?.consumer?.totals?.sent !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'POST /api/anomalies/digest dry_run 异常', {
          expected: 'HTTP 200, consumer.enabled=false, totals.sent=0',
          actual: `HTTP ${digDry.status}, enabled=${digDry.data?.consumer?.enabled}, sent=${digDry.data?.consumer?.totals?.sent}`,
          hint: '检查 server.mjs POST /api/anomalies/digest dry_run 处理'
        })
      }

      // 6.4 Memory default state + explicit remember/recall/forget round-trip
      const memStats = await httpReqJson(baseUrl, '/jarvis/v1/memories/stats', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (memStats.status !== 200 || memStats.data?.policy?.injection_enabled !== true || memStats.data?.explicit_write_only !== true || memStats.data?.active_count !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /jarvis/v1/memories/stats 默认态不符合预期', {
          expected: 'HTTP 200, injection_enabled=true, explicit_write_only=true, active_count=0',
          actual: JSON.stringify({status: memStats.status, injection_enabled: memStats.data?.policy?.injection_enabled, active_count: memStats.data?.active_count}),
          hint: '检查 hub/src/jarvis/memory.mjs stats() 与默认策略'
        })
      }
      const memWrite = await httpReqJson(baseUrl, '/jarvis/v1/memories/remember', {
        method: 'POST',
        token: execToken,
        body: {
          content: 'boot-drill explicit memory entry for isolated verification',
          kind: 'preference',
          scope: 'boot-drill',
          tags: ['boot-drill']
        },
        timeoutMs: requestTimeoutMs
      })
      const writtenMemId = memWrite.data?.memory?.id
      if (memWrite.status !== 200 || !writtenMemId) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'POST /jarvis/v1/memories/remember 显式写入失败', {
          expected: 'HTTP 200 with memory.id',
          actual: `HTTP ${memWrite.status}`,
          hint: '检查 jarvis/routes.mjs 与 memory.mjs remember()'
        })
      }
      const memRecall = await httpReqJson(baseUrl, '/jarvis/v1/memories/recall?q=isolated+verification&scope=boot-drill', {
        token: readOnlyToken,
        timeoutMs: requestTimeoutMs
      })
      const recalledItems = memRecall.data?.items || memRecall.data?.memories || []
      if (memRecall.status !== 200 || !recalledItems.some(m => m.id === writtenMemId)) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /jarvis/v1/memories/recall 未召回刚写入记忆', {
          expected: `recalled items includes ${writtenMemId}`,
          actual: `HTTP ${memRecall.status}, count=${recalledItems.length}`,
          hint: '检查 memory.mjs recall() 作用域检索逻辑'
        })
      }
      const memDel = await httpReqJson(baseUrl, `/jarvis/v1/memories/${encodeURIComponent(writtenMemId)}`, {
        method: 'DELETE',
        token: execToken,
        timeoutMs: requestTimeoutMs
      })
      if (memDel.status !== 200 || memDel.data?.deleted_count !== 1) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'DELETE /jarvis/v1/memories/:id 物理删除失败', {
          expected: 'HTTP 200, deleted_count=1',
          actual: `HTTP ${memDel.status}, deleted_count=${memDel.data?.deleted_count}`,
          hint: '检查 memory.mjs forget() 物理删除路径'
        })
      }

      // 6.5 Candidate memory queue default state + unconfirmed isolation + metadata masking + reject
      const candSummary = await httpReqJson(baseUrl, '/jarvis/v1/memories/candidates/summary', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (candSummary.status !== 200 || candSummary.data?.enabled !== true || candSummary.data?.policy?.enabled !== true || candSummary.data?.pending_count !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /jarvis/v1/memories/candidates/summary 默认态不符合预期', {
          expected: 'HTTP 200, enabled=true, policy.enabled=true, pending_count=0',
          actual: JSON.stringify({status: candSummary.status, enabled: candSummary.data?.enabled, pending: candSummary.data?.pending_count}),
          hint: '检查 jarvis/memory-candidates.mjs summary()'
        })
      }
      const candPropose = await httpReqJson(baseUrl, '/jarvis/v1/memories/candidates/propose', {
        method: 'POST',
        token: execToken,
        body: {
          content: 'boot-drill unconfirmed candidate zebra-token-phrase',
          kind: 'preference',
          scope: 'boot-drill',
          tags: ['boot-drill']
        },
        timeoutMs: requestTimeoutMs
      })
      const candId = candPropose.data?.candidate?.id
      if (candPropose.status !== 200 || !candId) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'POST /jarvis/v1/memories/candidates/propose 提议失败', {
          expected: 'HTTP 200 with candidate.id',
          actual: `HTTP ${candPropose.status}`,
          hint: '检查 jarvis/memory-candidates.mjs propose()'
        })
      }
      // Unconfirmed candidate MUST NOT appear in memory recall
      const candRecall = await httpReqJson(baseUrl, '/jarvis/v1/memories/recall?q=zebra-token-phrase&scope=boot-drill', {
        token: readOnlyToken,
        timeoutMs: requestTimeoutMs
      })
      const candRecallItems = candRecall.data?.items || candRecall.data?.memories || []
      if (candRecall.status !== 200 || candRecallItems.length !== 0) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '未确认候选记忆泄露进了 recall 召回', {
          expected: '0 items recalled for unconfirmed candidate',
          actual: `count=${candRecallItems.length}`,
          hint: '未确认候选必须与正式记忆库严格隔离'
        })
      }
      // Read-only candidate list must hide plaintext; exec list must show plaintext
      const candListRo = await httpReqJson(baseUrl, '/jarvis/v1/memories/candidates?scope=boot-drill', {
        token: readOnlyToken,
        timeoutMs: requestTimeoutMs
      })
      const roItem = (candListRo.data?.items || []).find(i => i.id === candId)
      const roHidesPlaintext = Boolean(
        candListRo.status === 200 &&
        candListRo.data?.plaintext_visible === false &&
        roItem &&
        roItem.plaintext_visible === false &&
        !Object.hasOwn(roItem, 'content')
      )
      if (!roHidesPlaintext) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '只读令牌列出候选记忆时未隐藏明文', {
          expected: 'plaintext_visible=false and no content property',
          actual: JSON.stringify(roItem || {status: candListRo.status}),
          hint: '检查 jarvis/routes.mjs GET /jarvis/v1/memories/candidates includeContent 判定'
        })
      }
      const candListExec = await httpReqJson(baseUrl, '/jarvis/v1/memories/candidates?scope=boot-drill', {
        token: execToken,
        timeoutMs: requestTimeoutMs
      })
      const execItem = (candListExec.data?.items || []).find(i => i.id === candId)
      if (candListExec.status !== 200 || execItem?.plaintext_visible !== true || typeof execItem?.content !== 'string') {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '执行令牌列出候选记忆未返回明文', {
          expected: 'plaintext_visible=true with content string',
          actual: JSON.stringify(execItem || {status: candListExec.status}),
          hint: '检查 jarvis/routes.mjs GET /jarvis/v1/memories/candidates exec 路径'
        })
      }
      const candReject = await httpReqJson(baseUrl, `/jarvis/v1/memories/candidates/${encodeURIComponent(candId)}/reject`, {
        method: 'POST',
        token: execToken,
        body: {reason_code: 'boot_drill_cleanup'},
        timeoutMs: requestTimeoutMs
      })
      if (candReject.status !== 200 || candReject.data?.hard_deleted !== true) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'POST /jarvis/v1/memories/candidates/:id/reject 物理删除失败', {
          expected: 'HTTP 200, hard_deleted=true',
          actual: `HTTP ${candReject.status}`,
          hint: '检查 jarvis/memory-candidates.mjs reject()'
        })
      }

      // 6.5b Confirm path: propose -> confirm promotes into memory store & removes candidate -> delete promoted memory
      const candPropose2 = await httpReqJson(baseUrl, '/jarvis/v1/memories/candidates/propose', {
        method: 'POST',
        token: execToken,
        body: {
          content: 'boot-drill confirmed candidate quartz-promotion-check',
          kind: 'fact',
          scope: 'boot-drill',
          tags: ['boot-drill']
        },
        timeoutMs: requestTimeoutMs
      })
      const candId2 = candPropose2.data?.candidate?.id
      if (candPropose2.status !== 200 || !candId2) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '第二条候选记忆提议失败', {
          expected: 'HTTP 200 with candidate.id',
          actual: `HTTP ${candPropose2.status}`,
          hint: '检查 jarvis/memory-candidates.mjs propose()'
        })
      }
      const candConfirm = await httpReqJson(baseUrl, `/jarvis/v1/memories/candidates/${encodeURIComponent(candId2)}/confirm`, {
        method: 'POST',
        token: execToken,
        body: {},
        timeoutMs: requestTimeoutMs
      })
      const promotedMemId = candConfirm.data?.memory?.id
      if (candConfirm.status !== 200 || !promotedMemId) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'POST /jarvis/v1/memories/candidates/:id/confirm 确认转正失败', {
          expected: 'HTTP 200 with promoted memory.id',
          actual: `HTTP ${candConfirm.status}`,
          hint: '检查 jarvis/memory-candidates.mjs confirm()'
        })
      }
      const promotedRecall = await httpReqJson(baseUrl, '/jarvis/v1/memories/recall?q=quartz-promotion-check&scope=boot-drill', {
        token: readOnlyToken,
        timeoutMs: requestTimeoutMs
      })
      const promotedItems = promotedRecall.data?.items || promotedRecall.data?.memories || []
      if (promotedRecall.status !== 200 || !promotedItems.some(m => m.id === promotedMemId)) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '确认转正后的记忆未能通过 recall 召回', {
          expected: `recalled items includes ${promotedMemId}`,
          actual: `HTTP ${promotedRecall.status}, count=${promotedItems.length}`,
          hint: '检查 candidate confirm -> memoryStore.remember 事务一致性'
        })
      }
      const promotedDel = await httpReqJson(baseUrl, `/jarvis/v1/memories/${encodeURIComponent(promotedMemId)}`, {
        method: 'DELETE',
        token: execToken,
        timeoutMs: requestTimeoutMs
      })
      if (promotedDel.status !== 200 || promotedDel.data?.deleted_count !== 1) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '清理转正记忆失败', {
          expected: 'HTTP 200, deleted_count=1',
          actual: `HTTP ${promotedDel.status}`,
          hint: '检查 DELETE /jarvis/v1/memories/:id'
        })
      }

      // 6.6 Telemetry default state
      const telStats = await httpReqJson(baseUrl, '/jarvis/v1/telemetry/stats', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      const telSummary = await httpReqJson(baseUrl, '/jarvis/v1/telemetry/summary?window=24h', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      const telTurns = await httpReqJson(baseUrl, '/jarvis/v1/telemetry/turns?limit=10', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (telStats.status !== 200 || telStats.data?.ready !== true || telStats.data?.policy?.enabled !== true || telStats.data?.local_only !== true || telStats.data?.no_plaintext !== true) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', 'GET /jarvis/v1/telemetry/stats 默认态不符合预期', {
          expected: 'HTTP 200, ready=true, policy.enabled=true, local_only=true, no_plaintext=true',
          actual: JSON.stringify({status: telStats.status, ready: telStats.data?.ready, enabled: telStats.data?.policy?.enabled}),
          hint: '检查 jarvis/telemetry.mjs getStats()'
        })
      }
      if (telSummary.status !== 200 || telTurns.status !== 200 || !Array.isArray(telTurns.data?.turns)) {
        throw new DrillFailure('assert_default_endpoints', '断言看门狗/异常摘要/记忆/候选队列/遥测默认态与读写契约', '遥测 summary/turns 端点响应异常', {
          expected: 'summary HTTP 200, turns HTTP 200 with turns array',
          actual: `summary=${telSummary.status}, turns=${telTurns.status}`,
          hint: '检查 jarvis/routes.mjs /jarvis/v1/telemetry*'
        })
      }

      assertions.defaults = {
        anomaly_notify_enabled: false,
        anomaly_consumer_health: digGet.data.consumer.health,
        memory_injection_enabled: true,
        telemetry_enabled: true,
        candidates_enabled: true,
        watchdog_non_destructive: true,
        unconfirmed_candidate_isolated: true,
        candidate_ro_plaintext_hidden: roHidesPlaintext
      }
      return 'notify=OFF, memory_inject=ON, telemetry=ON, candidates=ON, watchdog=readonly, roundtrips=ok'
    })

    // Step 7: RBAC matrix (unauth blocked, readOnly cannot write, readOnly can read, exec can write, cross-origin blocked)
    await runStep('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', async () => {
      // 7.1 Unauthenticated requests must be rejected with 401
      const unauthTargets = ['/health', '/api/anomalies/digest', '/jarvis/v1/memories/stats', '/jarvis/v1/telemetry/stats']
      for (const p of unauthTargets) {
        const r = await httpReqJson(baseUrl, p, {timeoutMs: requestTimeoutMs})
        if (r.status !== 401) {
          throw new DrillFailure('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', `未鉴权访问 ${p} 未被拦截`, {
            expected: 'HTTP 401',
            actual: `HTTP ${r.status}`,
            hint: '检查 server.mjs / jarvis/routes.mjs 鉴权拦截'
          })
        }
      }

      // 7.2 Identity check for readOnly vs exec token
      const meRo = await httpReqJson(baseUrl, '/api/console/me', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      const meExec = await httpReqJson(baseUrl, '/api/console/me', {token: execToken, timeoutMs: requestTimeoutMs})
      if (meRo.status !== 200 || meRo.data?.mode !== 'readonly' || meExec.status !== 200 || meExec.data?.mode !== 'exec') {
        throw new DrillFailure('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', '/api/console/me 令牌身份识别异常', {
          expected: 'ro->readonly, exec->exec',
          actual: `ro=${meRo.data?.mode}(${meRo.status}), exec=${meExec.data?.mode}(${meExec.status})`,
          hint: '检查 server.mjs /api/console/me 令牌判定'
        })
      }

      // 7.3 Read-only token MUST be blocked (401/403) on ALL write endpoints
      const roWriteCases = [
        {path: '/api/policy', body: {patch: {anomalyDigest: {notify: {enabled: true}}}}},
        {path: '/api/anomalies/digest', body: {dry_run: true}},
        {path: '/jarvis/v1/memories/remember', body: {content: 'should be blocked', scope: 'boot-drill'}},
        {path: '/jarvis/v1/memories/candidates/propose', body: {content: 'should be blocked', scope: 'boot-drill'}},
        {path: '/jarvis/v1/telemetry/prune', body: {}},
        {path: '/tasks', body: {title: 'should be blocked', description: 'blocked', acceptance_criteria: 'none'}}
      ]
      for (const tc of roWriteCases) {
        const r = await httpReqJson(baseUrl, tc.path, {
          method: 'POST',
          token: readOnlyToken,
          body: tc.body,
          timeoutMs: requestTimeoutMs
        })
        if (r.status !== 401 && r.status !== 403) {
          throw new DrillFailure('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', `只读令牌写入 ${tc.path} 未被拦截`, {
            expected: 'HTTP 401 or 403',
            actual: `HTTP ${r.status}`,
            hint: `检查 ${tc.path} 是否强制要求 execAuthorized(req)`
          })
        }
      }

      // 7.4 Exec token succeeds on write endpoint (/jarvis/v1/telemetry/prune)
      const execPrune = await httpReqJson(baseUrl, '/jarvis/v1/telemetry/prune', {
        method: 'POST',
        token: execToken,
        body: {},
        timeoutMs: requestTimeoutMs
      })
      if (execPrune.status !== 200) {
        throw new DrillFailure('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', '执行令牌调用 POST /jarvis/v1/telemetry/prune 失败', {
          expected: 'HTTP 200',
          actual: `HTTP ${execPrune.status}`,
          hint: '检查 jarvis/routes.mjs telemetry/prune 路由'
        })
      }

      // 7.5 Cross-origin write with exec token must be rejected with 403
      const crossOriginRes = await httpReqJson(baseUrl, '/jarvis/v1/memories/remember', {
        method: 'POST',
        token: execToken,
        origin: 'http://evil.invalid',
        body: {content: 'cross origin blocked', scope: 'boot-drill'},
        timeoutMs: requestTimeoutMs
      })
      if (crossOriginRes.status !== 403) {
        throw new DrillFailure('assert_rbac', '断言只读令牌与执行令牌 RBAC 边界（只读禁写、跨源拦截）', '跨站 Origin 写入未被 403 拦截', {
          expected: 'HTTP 403',
          actual: `HTTP ${crossOriginRes.status}`,
          hint: '检查 server.mjs sameOriginWrite 与 jarvis/routes.mjs ORIGIN_FORBIDDEN'
        })
      }

      assertions.rbac = {
        unauth_blocked: unauthTargets.length,
        ro_writes_blocked: roWriteCases.length,
        ro_reads_allowed: true,
        exec_writes_allowed: true,
        cross_origin_blocked: true,
        candidate_ro_plaintext_hidden: Boolean(assertions.defaults?.candidate_ro_plaintext_hidden)
      }
      return `unauth_401=${unauthTargets.length}, ro_write_blocked=${roWriteCases.length}, exec_write=200, cross_origin=403`
    })

    // Step 8: Verify zero outbound pushes in default state
    await runStep('assert_zero_outbound_push', '断言默认态零外部推送（零飞书/Webhook/外发记录）', async () => {
      const briefRes = await httpReqJson(baseUrl, '/api/console/secretary/brief', {token: readOnlyToken, timeoutMs: requestTimeoutMs})
      if (briefRes.status !== 200 || briefRes.data?.feishu_configured !== false || briefRes.data?.notified !== false) {
        throw new DrillFailure('assert_zero_outbound_push', '断言默认态零外部推送（零飞书/Webhook/外发记录）', '秘书简报检测到外部飞书通道未关闭或触发了推送', {
          expected: 'feishu_configured=false, notified=false',
          actual: JSON.stringify({status: briefRes.status, feishu_configured: briefRes.data?.feishu_configured, notified: briefRes.data?.notified}),
          hint: '确认临时配置与子进程环境中已关闭所有飞书/Webhook 参数'
        })
      }

      const hRes = await httpReqJson(baseUrl, '/health', {token: execToken, timeoutMs: requestTimeoutMs})
      const consumer = hRes.data?.anomaly_digest?.consumer
      if (!consumer || consumer.enabled !== false || consumer.channel_configured !== false || Number(consumer.totals?.sent || 0) !== 0 || Number(consumer.sent_last_hour || 0) !== 0 || Number(consumer.sent_last_day || 0) !== 0) {
        throw new DrillFailure('assert_zero_outbound_push', '断言默认态零外部推送（零飞书/Webhook/外发记录）', '异常摘要消费端在默认态不满足零外发约束', {
          expected: 'enabled=false, channel_configured=false, sent=0',
          actual: JSON.stringify(consumer ? {enabled: consumer.enabled, channel_configured: consumer.channel_configured, sent: consumer.totals?.sent} : null),
          hint: '检查 anomaly-digest-consumer.mjs 默认策略'
        })
      }

      const roDb = new DatabaseSync(dbPath, {readOnly: true})
      let deliveriesCount = 0
      let alertsCount = 0
      try {
        deliveriesCount = Number(roDb.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_deliveries').get()?.n || 0)
        alertsCount = Number(roDb.prepare('SELECT COUNT(*) AS n FROM alert_notifications').get()?.n || 0)
      } finally {
        roDb.close()
      }
      if (deliveriesCount !== 0 || alertsCount !== 0) {
        throw new DrillFailure('assert_zero_outbound_push', '断言默认态零外部推送（零飞书/Webhook/外发记录）', 'SQLite 发现非零外部推送记录', {
          expected: 'anomaly_digest_deliveries=0, alert_notifications=0',
          actual: `deliveries=${deliveriesCount}, alerts=${alertsCount}`,
          hint: '检查默认态下为何触发了外发投递'
        })
      }

      const mockMagpieWrites = mockMagpie.requests.filter(r => r.method !== 'GET' && r.method !== 'HEAD').length
      if (mockMagpieWrites !== 0) {
        throw new DrillFailure('assert_zero_outbound_push', '断言默认态零外部推送（零飞书/Webhook/外发记录）', '隔离状态下对 Mock Magpie 发起了写请求', {
          expected: 'mock_magpie_writes === 0',
          actual: `mock_magpie_writes=${mockMagpieWrites}`,
          hint: '确认 AGENT_CONSOLE_MAGPIE_ENABLED=0 且 magpie.enabled=false'
        })
      }

      assertions.zero_outbound_push = {
        consumer_enabled: false,
        channel_configured: false,
        consumer_sent: 0,
        deliveries_rows: deliveriesCount,
        alert_rows: alertsCount,
        secretary_notified: false,
        mock_magpie_writes: mockMagpieWrites
      }
      return `deliveries=0, alerts=0, consumer_sent=0, feishu_configured=false, mock_magpie_writes=0`
    })
  } catch (err) {
    const df = err instanceof DrillFailure
      ? err
      : new DrillFailure('unknown', '隔离启动演练异常', err?.message || String(err), {
        expected: '演练正常完成',
        actual: err?.message || String(err),
        hint: '检查下方脱敏日志'
      })
    failure = {
      step: df.step,
      title: df.title,
      code: df.code,
      message: df.message,
      expected: df.expected,
      actual: df.actual,
      hint: df.hint,
      log_tail: sanitizeLogText(rawLogs, secrets)
    }
  } finally {
    // Always cleanly stop child, close mock Magpie, and remove tmpRoot (even on failure!)
    const tCleanup = Date.now()
    const childPid = child?.pid || null
    const stopRes = await stopChildGracefully(child, shutdownTimeoutMs)
    cleanup.process_exited = stopRes.process_exited
    cleanup.exit_code = stopRes.exit_code
    cleanup.exit_signal = stopRes.exit_signal
    cleanup.forced_kill = stopRes.forced_kill
    cleanup.process_alive_after = childPid ? isPidAlive(childPid) : false

    if (mockMagpie) {
      try {
        await mockMagpie.close()
        cleanup.mock_magpie_closed = true
      } catch {
        cleanup.mock_magpie_closed = false
      }
    }

    if (tmpRoot) {
      if (keepTmp) {
        cleanup.tmp_removed = false
        cleanup.tmp_exists_after = fs.existsSync(tmpRoot)
      } else {
        try {
          fs.rmSync(tmpRoot, {recursive: true, force: true})
        } catch {}
        cleanup.tmp_exists_after = fs.existsSync(tmpRoot)
        cleanup.tmp_removed = !cleanup.tmp_exists_after
      }
    } else {
      cleanup.tmp_removed = true
      cleanup.tmp_exists_after = false
    }

    const cleanupOk = (
      cleanup.process_exited !== false &&
      cleanup.process_alive_after === false &&
      (keepTmp || cleanup.tmp_removed === true)
    )
    steps.push({
      id: 'shutdown_and_cleanup',
      title: '干净关停隔离 Hub 并清理临时目录',
      ok: cleanupOk,
      duration_ms: Date.now() - tCleanup,
      detail: `exit_code=${cleanup.exit_code}, forced_kill=${cleanup.forced_kill}, tmp_removed=${cleanup.tmp_removed}`
    })
    if (!cleanupOk && !failure) {
      failure = {
        step: 'shutdown_and_cleanup',
        title: '干净关停隔离 Hub 并清理临时目录',
        code: 'CLEANUP_INCOMPLETE',
        message: '隔离 Hub 退出或临时目录清理未完全成功',
        expected: 'process_alive_after=false, tmp_removed=true',
        actual: JSON.stringify({alive: cleanup.process_alive_after, tmp_exists: cleanup.tmp_exists_after}),
        hint: '检查残余进程或临时目录文件句柄锁',
        log_tail: sanitizeLogText(rawLogs, secrets)
      }
    }
  }

  // Step 10: Post-drill zero-touch verification (always runs even after failure to prove zero collateral damage)
  const tZt = Date.now()
  try {
    const afterMainGit = captureGitSnapshot(resolvedMainWorktree, gitExec)
    const afterCandGit = resolvedMainWorktree === resolvedRepoRoot
      ? afterMainGit
      : captureGitSnapshot(resolvedRepoRoot, gitExec)
    const afterMainCfgStat = captureFileStatSnapshot(realMainConfigPath)
    const afterLiveProbe = await probeRunningHub({
      hubUrl: liveHubUrl,
      hubRoot: realMainHubRoot,
      token: liveHubToken,
      timeoutMs: liveHubTimeoutMs,
      skip: skipLiveHub,
      fetchImpl,
      repoRoot: resolvedRepoRoot,
      gitExec
    })
    const afterLiveHub = summarizeLiveHubSnapshot(afterLiveProbe)
    const liveCompare = compareLiveHubSnapshots(beforeLiveHub, afterLiveHub)

    const mainStatusUnchanged = !beforeMainGit?.accessible || !afterMainGit?.accessible
      ? true
      : (beforeMainGit.head === afterMainGit.head && beforeMainGit.status_raw === afterMainGit.status_raw)
    const candStatusUnchanged = !beforeCandGit?.accessible || !afterCandGit?.accessible
      ? true
      : (beforeCandGit.head === afterCandGit.head && beforeCandGit.status_raw === afterCandGit.status_raw)
    const mainCfgUnchanged = fileStatEqual(beforeMainCfgStat, afterMainCfgStat)

    zeroTouch.live_hub = {
      skipped: Boolean(skipLiveHub),
      url: liveHubUrl,
      reachable_before: beforeLiveHub?.reachable ?? null,
      reachable_after: afterLiveHub?.reachable ?? null,
      unchanged: liveCompare.unchanged,
      build_before: beforeLiveHub?.build ?? null,
      build_after: afterLiveHub?.build ?? null,
      health_before: beforeLiveHub?.health ?? null,
      health_after: afterLiveHub?.health ?? null,
      diff: liveCompare.diff
    }
    zeroTouch.main_worktree = {
      accessible: Boolean(beforeMainGit?.accessible && afterMainGit?.accessible),
      path: resolvedMainWorktree,
      head_before: beforeMainGit?.head ?? null,
      head_after: afterMainGit?.head ?? null,
      status_unchanged: mainStatusUnchanged,
      dirty_count_before: beforeMainGit?.dirty_count ?? null,
      dirty_count_after: afterMainGit?.dirty_count ?? null,
      config_file_unchanged: mainCfgUnchanged
    }
    zeroTouch.candidate_worktree = {
      accessible: Boolean(beforeCandGit?.accessible && afterCandGit?.accessible),
      path: resolvedRepoRoot,
      head_before: beforeCandGit?.head ?? null,
      head_after: afterCandGit?.head ?? null,
      status_unchanged: candStatusUnchanged,
      dirty_count_before: beforeCandGit?.dirty_count ?? null,
      dirty_count_after: afterCandGit?.dirty_count ?? null
    }
    zeroTouch.ok = Boolean(
      zeroTouch.port_isolated &&
      (tmpRoot === null || zeroTouch.paths_isolated) &&
      liveCompare.unchanged &&
      mainStatusUnchanged &&
      candStatusUnchanged &&
      mainCfgUnchanged
    )

    steps.push({
      id: 'assert_zero_touch',
      title: '零触碰证明（运行中 Hub 与主/候选工作区前后一致）',
      ok: zeroTouch.ok,
      duration_ms: Date.now() - tZt,
      detail: zeroTouch.ok
        ? `port_isolated=true, live_hub_unchanged=${liveCompare.unchanged}, main_git_unchanged=${mainStatusUnchanged}, main_cfg_unchanged=${mainCfgUnchanged}`
        : `zero_touch_violation: live_diff=${JSON.stringify(liveCompare.diff)}, main_git=${mainStatusUnchanged}, cand_git=${candStatusUnchanged}, main_cfg=${mainCfgUnchanged}`
    })

    if (!zeroTouch.ok && !failure) {
      failure = {
        step: 'assert_zero_touch',
        title: '零触碰证明（运行中 Hub 与主/候选工作区前后一致）',
        code: 'ZERO_TOUCH_VIOLATION',
        message: '演练前后检测到运行中 Hub 或工作区状态发生变化',
        expected: 'live_hub unchanged, main_worktree git status unchanged, main hub config unchanged',
        actual: JSON.stringify({
          live_diff: liveCompare.diff,
          main_git_unchanged: mainStatusUnchanged,
          cand_git_unchanged: candStatusUnchanged,
          main_cfg_unchanged: mainCfgUnchanged
        }),
        hint: '核查演练期间是否有外部进程变动或隔离路径失效',
        log_tail: sanitizeLogText(rawLogs, secrets)
      }
    }
  } catch (err) {
    steps.push({
      id: 'assert_zero_touch',
      title: '零触碰证明（运行中 Hub 与主/候选工作区前后一致）',
      ok: false,
      duration_ms: Date.now() - tZt,
      detail: err?.message || String(err)
    })
    if (!failure) {
      failure = {
        step: 'assert_zero_touch',
        title: '零触碰证明（运行中 Hub 与主/候选工作区前后一致）',
        code: 'ZERO_TOUCH_CHECK_ERROR',
        message: err?.message || String(err),
        expected: '零触碰比对正常完成',
        actual: err?.message || String(err),
        hint: '检查 git 或运行中 Hub 探活权限',
        log_tail: sanitizeLogText(rawLogs, secrets)
      }
    }
  }

  const finishedMs = Date.now()
  const ok = failure === null && steps.every(s => s.ok)

  return {
    schema_version: BOOT_DRILL_SCHEMA_VERSION,
    ok,
    verdict: ok ? 'PASS' : 'FAIL',
    started_at: startedAt,
    finished_at: new Date(finishedMs).toISOString(),
    duration_ms: finishedMs - startedMs,
    isolation: {
      tmp_root: tmpRoot,
      hub_home: hubHome,
      db_path: dbPath,
      config_path: configPath,
      config_mode: '0600',
      drill_port: drillPort,
      mock_magpie_port: mockMagpie?.port ?? null,
      production_port_excluded: PRODUCTION_HUB_PORT,
      external_channels_disabled: true,
      paths_isolated_from_main: zeroTouch.paths_isolated
    },
    steps,
    assertions,
    cleanup,
    zero_touch: zeroTouch,
    failure
  }
}

export function formatBootDrillReport(report) {
  const lines = []
  const passCount = (report.steps || []).filter(s => s.ok).length
  const totalCount = (report.steps || []).length
  lines.push(`[isolated-boot-drill] ${report.verdict} | ${passCount}/${totalCount} steps | ${report.duration_ms}ms`)
  lines.push(`  • 隔离实例: port=${report.isolation?.drill_port ?? 'n/a'} (避开 ${report.isolation?.production_port_excluded}), config=${report.isolation?.config_mode}, external_channels=OFF, tmp_removed=${report.cleanup?.tmp_removed}`)
  if (report.assertions?.health) {
    const h = report.assertions.health
    lines.push(`  • /health & v2: HTTP ${h.status_code} (${h.health_status}), component_details/task_watchdog/anomaly_digest=OK, /v2/state=${h.v2_state_bytes}B (<20KB)`)
  }
  if (report.assertions?.sqlite) {
    const s = report.assertions.sqlite
    lines.push(`  • SQLite 迁移: user_version=${s.user_version}, journal_mode=${s.journal_mode}, tables=${s.tables_verified_count} 全部就绪`)
  }
  if (report.assertions?.defaults) {
    const d = report.assertions.defaults
    lines.push(`  • 默认态验证: 异常通知=OFF (${d.anomaly_consumer_health}), 记忆注入=ON, 遥测=ON, 候选队列=ON, 看门狗=只读`)
  }
  if (report.assertions?.rbac) {
    const r = report.assertions.rbac
    lines.push(`  • RBAC 隔离: 未鉴权拦截=${r.unauth_blocked}, 只读禁写=${r.ro_writes_blocked}, 候选只读隐藏明文=${r.candidate_ro_plaintext_hidden}, 跨源拦截=${r.cross_origin_blocked}`)
  }
  if (report.assertions?.zero_outbound_push) {
    const z = report.assertions.zero_outbound_push
    lines.push(`  • 零外部推送: deliveries=${z.deliveries_rows}, alerts=${z.alert_rows}, consumer_sent=${z.consumer_sent}, mock_magpie_writes=${z.mock_magpie_writes}`)
  }
  if (report.zero_touch) {
    const lh = report.zero_touch.live_hub
    const mw = report.zero_touch.main_worktree
    const liveDesc = lh?.skipped
      ? 'skipped'
      : (lh?.reachable_before
        ? `unchanged=${lh.unchanged} (pid=${lh.build_after?.pid}, head=${lh.build_after?.running_head}, health=${lh.health_after?.health_status})`
        : `unreachable(unchanged=${lh?.unchanged})`)
    const mainDesc = mw?.accessible
      ? `unchanged=${mw.status_unchanged} (head=${mw.head_after?.slice(0, 7)}, dirty=${mw.dirty_count_after}, cfg_unchanged=${mw.config_file_unchanged})`
      : 'inaccessible'
    lines.push(`  • 零触碰证明: ok=${report.zero_touch.ok} | live_hub(${lh?.url}): ${liveDesc} | main_worktree: ${mainDesc}`)
  }

  lines.push('')
  lines.push('步骤明细:')
  for (const s of report.steps || []) {
    lines.push(`  [${s.ok ? 'PASS' : 'FAIL'}] ${s.id} (${s.duration_ms}ms) — ${s.title}: ${s.detail}`)
  }

  if (report.failure) {
    lines.push('')
    lines.push('失败定位（可行动诊断）:')
    lines.push(`  • 失败步骤: ${report.failure.step} (${report.failure.title})`)
    lines.push(`  • 失败原因: ${report.failure.message}`)
    if (report.failure.expected !== null) lines.push(`  • 预期状态: ${report.failure.expected}`)
    if (report.failure.actual !== null) lines.push(`  • 实际结果: ${report.failure.actual}`)
    if (report.failure.hint) lines.push(`  • 排查建议: ${report.failure.hint}`)
    if (Array.isArray(report.failure.log_tail) && report.failure.log_tail.length > 0) {
      lines.push('  • 隔离 Hub 脱敏日志尾部:')
      for (const l of report.failure.log_tail) {
        lines.push(`      ${l}`)
      }
    }
  }
  return lines.join('\n')
}
