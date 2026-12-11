import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {buildBossDecisionCard} from './decision-inbox.mjs'
import {
  ROUND11_MERGE_AND_BACKLOG_HOLD,
  assertRound11HoldGuard,
  buildDispatchHoldState
} from './harness-dispatcher.mjs'
import {scanMemoryForFamilyPrivacy, scanMemoryForSecrets} from './memory.mjs'
import {
  resolveAgyExecutable,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveDshExecutable,
  resolveOpenCodeBinary
} from './native-agent-bridges.mjs'
import {assertPathNotForbiddenSensitive, buildCleanSubprocessEnv} from './security-firewall.mjs'
import {atomicWritePrivateJson} from './safe-path.mjs'
import {detectClashMutationAttempt} from './soul-compiler.mjs'

/**
 * Configurable Dispatch & Merge Hold Guard (R5 / 2026-12-11):
 * Reads personal-policy `backlog_hold` (default `active: false`).
 * When explicitly locked via policy (`active: true`), auto-resume dispatch is blocked with 409;
 * when unlocked (`active: false`), normal scheduling & auto-resume proceed unobstructed.
 */
export const ROUND11_AND_BACKLOG_HOLD = ROUND11_MERGE_AND_BACKLOG_HOLD

export function assertButlerNeverResumesRound11OrBacklog(
  options = {},
  {holdPolicy = null, personalPolicyStore = null} = {}
) {
  const effectiveHold = holdPolicy || (personalPolicyStore ? buildDispatchHoldState(personalPolicyStore) : ROUND11_AND_BACKLOG_HOLD)
  assertRound11HoldGuard(options, {holdPolicy: effectiveHold})
  if (!effectiveHold.active) return true
  if (
    options &&
    typeof options === 'object' &&
    (options.drainHubQueue === true ||
      options.drain_hub_queue === true ||
      options.resumeOvernightDispatch === true ||
      options.resume_overnight_dispatch === true)
  ) {
    throw Object.assign(
      new Error(`策略暂停锁生效中：${effectiveHold.reason || '管家守护禁止自动恢复派单队列'}`),
      {code: 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN', status: 409}
    )
  }
  return true
}

export const JARVIS_BUTLER_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_schedules (
  schedule_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'reminder' CHECK (kind IN ('reminder', 'harness_prep')),
  schedule_type TEXT NOT NULL DEFAULT 'once' CHECK (schedule_type IN ('once', 'interval', 'cron')),
  run_at TEXT,
  run_at_ms INTEGER,
  interval_seconds INTEGER,
  cron_expr TEXT,
  next_run_at_ms INTEGER,
  prep_prompt TEXT,
  preferred_harness TEXT NOT NULL DEFAULT 'dsh',
  conversation_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'paused', 'failed')),
  run_count INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_result_summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_schedules_due ON jarvis_schedules(status, enabled, next_run_at_ms);

CREATE TABLE IF NOT EXISTS jarvis_butler_decisions (
  decision_id TEXT PRIMARY KEY,
  source_subsystem TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  task_id TEXT,
  conversation_id TEXT,
  urgency TEXT NOT NULL DEFAULT 'high',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  failed_routes_json TEXT NOT NULL DEFAULT '[]',
  fallback_target TEXT,
  recommended_option TEXT NOT NULL DEFAULT 'switch_fallback',
  context_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
  chosen_action TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jarvis_butler_decisions_status ON jarvis_butler_decisions(status, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS jarvis_butler_alerts (
  alert_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  tier TEXT NOT NULL DEFAULT 'info',
  subsystem TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  requires_decision INTEGER NOT NULL DEFAULT 0,
  decision_id TEXT,
  card_json TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  dedup_key TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT,
  last_seen_at_ms INTEGER,
  expires_at_ms INTEGER,
  escalated_count INTEGER NOT NULL DEFAULT 0,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_butler_alerts_created ON jarvis_butler_alerts(created_at_ms DESC);

CREATE TABLE IF NOT EXISTS jarvis_watchdog_services (
  service_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  probe_type TEXT NOT NULL CHECK (probe_type IN ('tcp', 'process', 'http', 'custom')),
  target TEXT NOT NULL,
  self_heal_cmd_json TEXT,
  fallback_route TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  self_heal_attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at TEXT,
  last_healed_at TEXT,
  detail TEXT,
  updated_at TEXT NOT NULL
);
`

function utcIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function toTildePath(absPath, homeDir = os.homedir()) {
  const normHome = path.resolve(String(homeDir || os.homedir()))
  const norm = path.resolve(String(absPath || ''))
  if (norm === normHome) return '~'
  if (norm.startsWith(`${normHome}${path.sep}`)) {
    return `~/${norm.slice(normHome.length + 1).split(path.sep).join('/')}`
  }
  return norm.replace(/^\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//, '~/')
}

function probeTcpPort(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const socket = new net.Socket()
    let settled = false
    const finish = (ok, detail) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolve({ok, detail})
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true, `TCP ${host}:${port} reachable`))
    socket.once('timeout', () => finish(false, `TCP ${host}:${port} timeout`))
    socket.once('error', err => finish(false, `TCP ${host}:${port} error: ${err?.code || err?.message || 'unreachable'}`))
    try {
      socket.connect(Number(port), host)
    } catch (err) {
      finish(false, err?.message || 'connect failed')
    }
  })
}

function execFileSafe(bin, args = [], {timeoutMs = 5000} = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 2 * 1024 * 1024,
        env: buildCleanSubprocessEnv(),
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error(stderr || err.message || 'execFile failed'), {stdout, stderr, cause: err}))
          return
        }
        resolve({stdout: String(stdout || ''), stderr: String(stderr || '')})
      }
    )
    child.on('error', reject)
  })
}

function matchesCronField(fieldExpr, value, min, max) {
  const expr = String(fieldExpr || '*').trim()
  if (expr === '*') return true
  for (const part of expr.split(',')) {
    const stepParts = part.trim().split('/')
    const rangePart = stepParts[0]
    const step = stepParts.length > 1 ? Number.parseInt(stepParts[1], 10) : 1
    if (!Number.isInteger(step) || step <= 0) return false
    let start = min
    let end = max
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(x => Number.parseInt(x, 10))
        if (!Number.isInteger(a) || !Number.isInteger(b)) return false
        start = a
        end = b
      } else {
        const exact = Number.parseInt(rangePart, 10)
        if (!Number.isInteger(exact)) return false
        if (stepParts.length === 1) {
          if (value === exact) return true
          continue
        }
        start = exact
      }
    }
    if (value >= start && value <= end && (value - start) % step === 0) {
      return true
    }
  }
  return false
}

/**
 * Computes next run timestamp (ms) strictly after `afterMs` for a standard 5-field cron expression.
 */
export function computeNextCronRunMs(cronExpr, afterMs = Date.now()) {
  const parts = String(cronExpr || '').trim().split(/\s+/)
  if (parts.length !== 5) {
    throw Object.assign(new Error('cron_expr 必须为标准 5 段格式（分 时 日 月 周）'), {
      status: 400,
      code: 'INVALID_CRON_EXPRESSION'
    })
  }
  const [minExpr, hourExpr, domExpr, monExpr, dowExpr] = parts
  // Start at the next whole minute
  const cursor = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000)
  // Search up to 366 days ahead (max ~527040 minutes, stepped cleanly)
  for (let i = 0; i < 527_040; i++) {
    const mon = cursor.getMonth() + 1
    if (!matchesCronField(monExpr, mon, 1, 12)) {
      cursor.setMonth(cursor.getMonth() + 1, 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    const dom = cursor.getDate()
    const dow = cursor.getDay()
    if (!matchesCronField(domExpr, dom, 1, 31) || !matchesCronField(dowExpr, dow, 0, 6)) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }
    const hr = cursor.getHours()
    if (!matchesCronField(hourExpr, hr, 0, 23)) {
      cursor.setHours(hr + 1, 0, 0, 0)
      continue
    }
    const mn = cursor.getMinutes()
    if (matchesCronField(minExpr, mn, 0, 59)) {
      return cursor.getTime()
    }
    cursor.setMinutes(mn + 1, 0, 0)
  }
  throw Object.assign(new Error(`无法在未来 366 天内匹配 cron_expr: ${cronExpr}`), {
    status: 400,
    code: 'UNREACHABLE_CRON_EXPRESSION'
  })
}

const FORBIDDEN_SELF_HEAL_BIN_RE = /(?:^|\/)(?:sh|bash|zsh|dash|ksh|csh|tcsh|sudo|su|rm|dd|mkfs|diskutil|node|nodejs|python|python2|python3|perl|ruby|php|osascript|curl|wget|env|open|launchctl|eval|exec|awk|sed|nc|ncat|ssh|scp|rsync|chmod|chown)$/i
const ALLOWED_BUILTIN_SELF_HEAL_TOKENS = new Set(['builtin:launch-magpie', 'builtin:launch-dsh'])

function classifyAlertTier({severity = 'info', requiresDecision = false, tier = null} = {}) {
  const explicit = String(tier || '').trim().toLowerCase()
  if (explicit === 'urgent' || explicit === 'important' || explicit === 'info') return explicit
  const sev = String(severity || 'info').trim().toLowerCase()
  if (requiresDecision || sev === 'critical' || sev === 'urgent') return 'urgent'
  if (sev === 'warning' || sev === 'important') return 'important'
  return 'info'
}

function deriveAlertDedupKey({kind = 'info', subsystem = 'butler', title = '', dedupKey = null} = {}) {
  if (dedupKey && String(dedupKey).trim()) {
    return String(dedupKey).trim().slice(0, 140)
  }
  const normalizedTitle = String(title || '')
    .replace(/\(\s*\d+(?:\.\d+)?%\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${String(subsystem || 'butler')}:${String(kind || 'info')}:${normalizedTitle}`.slice(0, 140)
}

function validateSafeSelfHealCommand(cmdArray) {
  if (cmdArray === null || cmdArray === undefined) return null
  if (!Array.isArray(cmdArray) || cmdArray.length === 0) {
    throw Object.assign(new Error('self_heal_cmd 必须为非空参数数组 [executable, ...args]，严禁拼接原始 shell 字符串'), {
      status: 400,
      code: 'INVALID_SELF_HEAL_CMD'
    })
  }
  const bin = String(cmdArray[0] || '').trim()
  if (bin.startsWith('builtin:')) {
    if (ALLOWED_BUILTIN_SELF_HEAL_TOKENS.has(bin) && cmdArray.length === 1) return [bin]
    throw Object.assign(new Error(`安全边界拦截：未登记的内置自愈动作 (${bin})`), {
      status: 403,
      code: 'FORBIDDEN_SELF_HEAL_BINARY'
    })
  }
  if (!bin || /[\r\n\0]/.test(bin) || bin.includes('..') || FORBIDDEN_SELF_HEAL_BIN_RE.test(bin)) {
    throw Object.assign(new Error(`安全边界拦截：自愈命令不允许调用 Shell、脚本解释器、网络下载或特权破坏工具 (${bin})`), {
      status: 403,
      code: 'FORBIDDEN_SELF_HEAL_BINARY'
    })
  }
  const joined = cmdArray.map(String).join(' ')
  if (detectClashMutationAttempt(joined).blocked) {
    throw Object.assign(new Error('Clash 只读红线：自愈命令严禁改写 Clash 配置'), {
      status: 403,
      code: 'CLASH_CONFIG_READONLY'
    })
  }
  return cmdArray.map(x => String(x))
}

export class JarvisButlerDaemon {
  constructor({
    db,
    jarvisLedger = null,
    quotaGuard = null,
    harnessDispatcher = null,
    memoryStore = null,
    personalPolicyStore = null,
    onBroadcastAlert = null,
    onExternalPush = null,
    pushChannelsMeta = null,
    onRelayDecisionResolved = null,
    calendarProvider = null,
    enableMacCalendarOsascript = false,
    registerBuiltinServices = false,
    magpiePort = 3425,
    hubPort = 42861,
    hubToken = null,
    diskWarnFreeGiB = 15,
    diskCriticalFreeGiB = 8,
    diskWarnUsedPct = 88,
    diskCriticalUsedPct = 94,
    stalledTaskThresholdMs = 15 * 60_000,
    homeDir = os.homedir(),
    tickIntervalMs = 15_000,
    alertCooldownMs = 30 * 60_000,
    autoStartTimer = false,
    harvester = null,
    fetchImpl = fetch,
    nowFn = () => Date.now()
  } = {}) {
    if (!db) throw new Error('JarvisButlerDaemon requires a SQLite DatabaseSync instance')
    this.db = db
    this.jarvisLedger = jarvisLedger || null
    this.quotaGuard = quotaGuard || null
    this.harnessDispatcher = harnessDispatcher || null
    this.memoryStore = memoryStore || null
    this.personalPolicyStore = personalPolicyStore || null
    this.harvester = harvester || null
    this.onBroadcastAlert = typeof onBroadcastAlert === 'function' ? onBroadcastAlert : null
    this.onExternalPush = typeof onExternalPush === 'function' ? onExternalPush : null
    this.pushChannelsMeta = pushChannelsMeta && typeof pushChannelsMeta === 'object' ? pushChannelsMeta : null
    this.onRelayDecisionResolved = typeof onRelayDecisionResolved === 'function' ? onRelayDecisionResolved : null
    this.calendarProvider = typeof calendarProvider === 'function' ? calendarProvider : null
    this.enableMacCalendarOsascript = Boolean(enableMacCalendarOsascript)
    this.magpiePort = Number(magpiePort) || 3425
    this.hubPort = Number(hubPort) || 42861
    this.hubToken = hubToken ? String(hubToken).trim() : null
    this.diskWarnFreeGiB = Math.max(1, Number(diskWarnFreeGiB) || 15)
    this.diskCriticalFreeGiB = Math.max(0.5, Number(diskCriticalFreeGiB) || 8)
    this.diskWarnUsedPct = Math.min(99, Math.max(50, Number(diskWarnUsedPct) || 88))
    this.diskCriticalUsedPct = Math.min(99.5, Math.max(60, Number(diskCriticalUsedPct) || 94))
    this.stalledTaskThresholdMs = Math.max(60_000, Number(stalledTaskThresholdMs) || 15 * 60_000)
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.tickIntervalMs = Math.max(250, Number(tickIntervalMs) || 15_000)
    this.alertCooldownMs = Math.max(0, Number(alertCooldownMs ?? 30 * 60_000))
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : fetch
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()

    this._timer = null
    this._tickInFlight = false
    this._closed = false
    this._lastTickAt = null
    this._customWatchdogHandlers = new Map()
    this._alertDedupMap = new Map()
    this._pushDeliveryLog = []
    this._preparedCalendarEventIds = new Set()
    this._liveMacAssetsCache = {at: 0, value: null}

    this.db.exec(JARVIS_BUTLER_DDL)
    this._ensureAlertGovernanceSchema()

    if (registerBuiltinServices) {
      this._ensureBuiltinWatchdogServices()
    }
    if (autoStartTimer) {
      this.start()
    }
  }

  _ensureAlertGovernanceSchema() {
    try {
      const cols = new Set(
        this.db.prepare('PRAGMA table_info(jarvis_butler_alerts)').all().map(r => r.name)
      )
      const migrations = [
        ['tier', "ALTER TABLE jarvis_butler_alerts ADD COLUMN tier TEXT NOT NULL DEFAULT 'info'"],
        ['dedup_key', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN dedup_key TEXT'],
        ['occurrence_count', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 1'],
        ['last_seen_at', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN last_seen_at TEXT'],
        ['last_seen_at_ms', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN last_seen_at_ms INTEGER'],
        ['expires_at_ms', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN expires_at_ms INTEGER'],
        ['escalated_count', 'ALTER TABLE jarvis_butler_alerts ADD COLUMN escalated_count INTEGER NOT NULL DEFAULT 0']
      ]
      for (const [col, sql] of migrations) {
        if (!cols.has(col)) {
          this.db.exec(sql)
        }
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_jarvis_butler_alerts_dedup ON jarvis_butler_alerts(acknowledged, dedup_key)')
    } catch {}
  }

  getDispatchHoldState() {
    return buildDispatchHoldState(this.personalPolicyStore)
  }

  _recordPushDelivery(entry) {
    this._pushDeliveryLog.unshift({
      ...entry,
      recorded_at: utcIso(this.nowFn())
    })
    if (this._pushDeliveryLog.length > 30) {
      this._pushDeliveryLog.length = 30
    }
  }

  _runWrite(fn) {
    if (typeof this.db?._recordHeartbeatOnlyWrite === 'function') {
      return this.db._recordHeartbeatOnlyWrite(fn)
    }
    return fn()
  }

  _ensureBuiltinWatchdogServices() {
    // Purge legacy disabled UAT probe entries from older verification runs
    try {
      this._runWrite(() => {
        this.db.prepare("DELETE FROM jarvis_watchdog_services WHERE service_id LIKE 'uat-%' AND enabled = 0").run()
      })
    } catch {}

    const upsertIfMissing = spec => {
      const existing = this.db.prepare('SELECT service_id FROM jarvis_watchdog_services WHERE service_id = ?').get(spec.service_id)
      if (!existing) {
        this.registerWatchdogService(spec)
      } else if (spec.probeFn || spec.selfHealFn) {
        this._customWatchdogHandlers.set(spec.service_id, {
          probeFn: typeof spec.probeFn === 'function' ? spec.probeFn : null,
          selfHealFn: typeof spec.selfHealFn === 'function' ? spec.selfHealFn : null
        })
      }
    }

    // 1. Magpie local gateway (:3425)
    upsertIfMissing({
      service_id: 'magpie-gateway',
      name: `Magpie 本地网关 (:${this.magpiePort})`,
      probe_type: 'tcp',
      target: `127.0.0.1:${this.magpiePort}`,
      self_heal_cmd: ['builtin:launch-magpie'],
      fallback_route: 'dsh'
    })

    // 2. Hub self health (authenticated /health + SQLite liveness)
    const hubHealthSpec = {
      service_id: 'hub-self-health',
      name: `Hub 本地服务健康 (:${this.hubPort})`,
      probe_type: 'custom',
      target: `http://127.0.0.1:${this.hubPort}/health`,
      fallback_route: 'local',
      probeFn: async () => {
        try {
          this.db.prepare('SELECT 1').get()
        } catch (err) {
          return {ok: false, detail: `SQLite 读写异常: ${err?.message || 'db_error'}`}
        }
        const headers = this.hubToken
          ? {Authorization: `Bearer ${this.hubToken}`, 'X-Jarvis-Contract-Version': JARVIS_CONTRACT_VERSION}
          : {'X-Jarvis-Contract-Version': JARVIS_CONTRACT_VERSION}
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 2000)
        try {
          const resp = await this.fetchImpl(`http://127.0.0.1:${this.hubPort}/health`, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: controller.signal
          })
          try { await resp.body?.cancel?.() } catch {}
          if (resp.ok) {
            return {ok: true, detail: `HTTP ${resp.status} + SQLite 健康`}
          }
          // When token isn't supplied in unit tests, 401 still proves the HTTP server is responsive on loopback
          if (!this.hubToken && resp.status === 401) {
            return {ok: true, detail: 'HTTP 401 (服务监听正常，未注入自检令牌)'}
          }
          return {ok: false, detail: `HTTP ${resp.status}`}
        } catch (err) {
          return {ok: false, detail: `Hub 探活失败: ${err?.message || 'unreachable'}`}
        } finally {
          clearTimeout(timer)
        }
      }
    }
    const existingHubHealth = this.db.prepare('SELECT probe_type, target FROM jarvis_watchdog_services WHERE service_id = ?').get('hub-self-health')
    if (!existingHubHealth || existingHubHealth.probe_type !== 'custom' || existingHubHealth.target !== hubHealthSpec.target) {
      this.registerWatchdogService(hubHealthSpec)
    } else {
      this._customWatchdogHandlers.set('hub-self-health', {probeFn: hubHealthSpec.probeFn, selfHealFn: null})
    }

    // 3. DeepSeek Harness (DSH) resident process
    upsertIfMissing({
      service_id: 'harness-dsh',
      name: 'DeepSeek Harness (DSH) 进程',
      probe_type: 'process',
      target: 'DeepSeek Harness',
      self_heal_cmd: ['builtin:launch-dsh'],
      fallback_route: 'codex'
    })

    // 4. Antigravity (Anti) resident process
    upsertIfMissing({
      service_id: 'harness-agy',
      name: 'Antigravity (Anti) 进程',
      probe_type: 'process',
      target: 'Antigravity',
      fallback_route: 'dsh'
    })

    // 5. Codex resident process / CLI readiness
    upsertIfMissing({
      service_id: 'harness-codex',
      name: 'Codex 进程/通道',
      probe_type: 'custom',
      target: 'process:Codex',
      fallback_route: 'dsh',
      probeFn: async () => {
        try {
          const {stdout} = await execFileSafe('/usr/bin/pgrep', ['-f', '--', 'Codex'], {timeoutMs: 2000})
          const pids = stdout.trim().split(/\s+/).filter(Boolean)
          if (pids.length > 0) return {ok: true, detail: `Codex 进程存活 (PID: ${pids.slice(0, 3).join(',')})`}
        } catch {}
        const bin = resolveCodexBinary()
        if (bin) {
          return {ok: true, detail: `Codex CLI 就绪 (${path.basename(bin)}，按需拉起模式)`}
        }
        return {ok: false, detail: 'Codex 进程未运行且未检测到 CLI 可执行文件'}
      }
    })

    // 6. Local disk waterline monitor (warn <15 GiB / >88%, critical/decision <8 GiB / >94%)
    upsertIfMissing({
      service_id: 'disk-waterline',
      name: '本机磁盘水位监测',
      probe_type: 'custom',
      target: 'disk:home',
      fallback_route: 'cleanup',
      probeFn: async () => {
        try {
          const st = fs.statfsSync(this.homeDir)
          const totalBytes = Number(st.bsize) * Number(st.blocks)
          const freeBytes = Number(st.bsize) * Number(st.bavail)
          if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
            return {ok: true, detail: '磁盘统计暂不可用'}
          }
          const freeGiB = Number((freeBytes / (1024 ** 3)).toFixed(2))
          const totalGiB = Number((totalBytes / (1024 ** 3)).toFixed(2))
          const usedPct = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1))
          if (freeGiB < this.diskCriticalFreeGiB || usedPct >= this.diskCriticalUsedPct) {
            return {
              ok: false,
              detail: `磁盘空间严重不足：剩余 ${freeGiB} GiB / ${totalGiB} GiB（已用 ${usedPct}%，红线 <${this.diskCriticalFreeGiB} GiB 或 >=${this.diskCriticalUsedPct}%）`
            }
          }
          if (freeGiB < this.diskWarnFreeGiB || usedPct >= this.diskWarnUsedPct) {
            this.emitAlert({
              kind: 'disk_waterline_warning',
              severity: 'warning',
              tier: 'important',
              subsystem: 'watchdog',
              title: `本机磁盘水位预警（剩余 ${freeGiB} GiB）`,
              summary: `当前磁盘已用 ${usedPct}%（剩余 ${freeGiB} GiB / ${totalGiB} GiB），建议清理构建缓存或临时下载目录。`,
              dedupKey: 'watchdog:disk_waterline_warning',
              details: {free_gib: freeGiB, total_gib: totalGiB, used_pct: usedPct}
            })
            return {ok: true, detail: `预警水位：剩余 ${freeGiB} GiB (${usedPct}% 已用)`}
          }
          return {ok: true, detail: `健康：剩余 ${freeGiB} GiB / ${totalGiB} GiB (${usedPct}% 已用)`}
        } catch (err) {
          return {ok: true, detail: `跳过磁盘探针: ${err?.message || 'statfs unavailable'}`}
        }
      }
    })

    // 7. Long-running stalled task detector (>15 min with zero progress)
    upsertIfMissing({
      service_id: 'stalled-tasks',
      name: '长任务卡死监测',
      probe_type: 'custom',
      target: 'tasks:stalled',
      fallback_route: 'dsh',
      probeFn: async () => {
        try {
          const hasTasksTable = this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jarvis_tasks'")
            .get()
          if (!hasTasksTable) return {ok: true, detail: '无活跃卡死任务'}
          const nowMs = this.nowFn()
          const rows = this.db.prepare(`
            SELECT task_id, status, original_prompt, updated_at
            FROM jarvis_tasks
            WHERE status IN ('running', 'queued')
            ORDER BY updated_at ASC
            LIMIT 20
          `).all()
          const stalled = []
          for (const row of rows) {
            const updMs = Date.parse(String(row.updated_at || ''))
            if (Number.isFinite(updMs) && nowMs - updMs >= this.stalledTaskThresholdMs) {
              const mins = Math.round((nowMs - updMs) / 60_000)
              stalled.push({
                task_id: row.task_id,
                status: row.status,
                stalled_minutes: mins,
                prompt: String(row.original_prompt || '').slice(0, 60)
              })
            }
          }
          if (stalled.length > 0) {
            const first = stalled[0]
            return {
              ok: false,
              detail: `检测到 ${stalled.length} 个长任务超时无进展：${first.task_id}（已停滞 ${first.stalled_minutes} 分钟，状态 ${first.status}）`
            }
          }
          return {ok: true, detail: `健康（活跃任务 ${rows.length} 个，无卡死）`}
        } catch (err) {
          return {ok: true, detail: `任务探针跳过: ${err?.message || 'error'}`}
        }
      }
    })
  }

  start() {
    if (this._closed || this._timer) return
    this._timer = setInterval(() => {
      this.tick().catch(() => {})
    }, this.tickIntervalMs)
    if (typeof this._timer.unref === 'function') {
      this._timer.unref()
    }
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }

  close() {
    this._closed = true
    this.stop()
    try { this.harvester?.close?.() } catch {}
  }

  // ===========================================================================
  // Alerts & Boss Decisions
  // ===========================================================================

  emitAlert({
    kind,
    severity = 'info',
    tier = null,
    subsystem = 'butler',
    title,
    summary,
    requiresDecision = false,
    decisionId = null,
    card = null,
    details = {},
    dedupKey = null,
    forceExternalPush = false,
    nowMs = this.nowFn()
  }) {
    const cleanTitle = String(title || '总管家提醒').slice(0, 140)
    const cleanSummary = String(summary || '').slice(0, 1000)
    const alertTier = classifyAlertTier({severity, requiresDecision, tier})
    const effectiveDedupKey = deriveAlertDedupKey({kind, subsystem, title: cleanTitle, dedupKey})
    const createdAt = utcIso(nowMs)
    const expiresAtMs = alertTier === 'info'
      ? Math.floor(nowMs + 2 * 3600_000)
      : (alertTier === 'important' ? Math.floor(nowMs + 12 * 3600_000) : null)

    if (dedupKey && this.alertCooldownMs > 0) {
      const lastEmitted = this._alertDedupMap.get(dedupKey)
      if (typeof lastEmitted === 'number' && nowMs - lastEmitted < this.alertCooldownMs) {
        // Still bump persistent occurrence counter if an unacked row exists in SQLite
        try {
          this._runWrite(() => {
            this.db.prepare(`
              UPDATE jarvis_butler_alerts
              SET occurrence_count = COALESCE(occurrence_count, 1) + 1,
                  title = ?,
                  summary = ?,
                  last_seen_at = ?,
                  last_seen_at_ms = ?
              WHERE acknowledged = 0 AND dedup_key = ?
            `).run(cleanTitle, cleanSummary, createdAt, Math.floor(nowMs), effectiveDedupKey)
          })
        } catch {}
        return null
      }
      this._alertDedupMap.set(dedupKey, nowMs)
      if (this._alertDedupMap.size > 512) {
        const oldestKey = this._alertDedupMap.keys().next().value
        if (oldestKey !== undefined) this._alertDedupMap.delete(oldestKey)
      }
    }

    // Persistent SQLite deduplication/merge: never flood duplicate rows across restarts or fluctuating percentages!
    let existingUnacked = null
    try {
      existingUnacked = this.db.prepare(`
        SELECT * FROM jarvis_butler_alerts
        WHERE acknowledged = 0 AND dedup_key = ?
        ORDER BY created_at_ms DESC
        LIMIT 1
      `).get(effectiveDedupKey)
    } catch {}

    if (existingUnacked) {
      const nextCount = Number(existingUnacked.occurrence_count || 1) + 1
      const prevSeenMs = Number(existingUnacked.last_seen_at_ms || existingUnacked.created_at_ms || 0)
      const shouldEscalateUrgent = alertTier === 'urgent' && (nowMs - prevSeenMs) >= 30 * 60_000
      const nextEscalated = Number(existingUnacked.escalated_count || 0) + (shouldEscalateUrgent ? 1 : 0)

      this._runWrite(() => {
        this.db.prepare(`
          UPDATE jarvis_butler_alerts
          SET title = ?,
              summary = ?,
              severity = ?,
              tier = ?,
              details_json = ?,
              occurrence_count = ?,
              last_seen_at = ?,
              last_seen_at_ms = ?,
              expires_at_ms = COALESCE(?, expires_at_ms),
              escalated_count = ?
          WHERE alert_id = ?
        `).run(
          cleanTitle,
          cleanSummary,
          String(severity || existingUnacked.severity || 'info'),
          alertTier,
          JSON.stringify(details || {}),
          nextCount,
          createdAt,
          Math.floor(nowMs),
          expiresAtMs,
          nextEscalated,
          existingUnacked.alert_id
        )
      })

      const mergedPayload = {
        alert_id: existingUnacked.alert_id,
        kind: String(kind || existingUnacked.kind || 'info'),
        severity: String(severity || existingUnacked.severity || 'info'),
        tier: alertTier,
        silent: alertTier === 'info',
        subsystem: String(subsystem || existingUnacked.subsystem || 'butler'),
        title: cleanTitle,
        summary: cleanSummary,
        requires_decision: Boolean(requiresDecision || existingUnacked.requires_decision),
        decision_id: decisionId || existingUnacked.decision_id || null,
        card: card || parseJsonSafe(existingUnacked.card_json, null),
        details: details || {},
        dedup_key: effectiveDedupKey,
        occurrence_count: nextCount,
        deduplicated: true,
        acknowledged: false,
        created_at: existingUnacked.created_at,
        last_seen_at: createdAt
      }

      if (shouldEscalateUrgent) {
        this._dispatchAlertToChannels(mergedPayload, {createdAt, forceExternalPush: true})
      }
      return mergedPayload
    }

    const alertId = `balert-${randomUUID().replace(/-/g, '').slice(0, 12)}`

    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_butler_alerts (
          alert_id, kind, severity, tier, subsystem, title, summary,
          requires_decision, decision_id, card_json, details_json,
          dedup_key, occurrence_count, last_seen_at, last_seen_at_ms,
          expires_at_ms, escalated_count, acknowledged, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 0, 0, ?, ?)
      `).run(
        alertId,
        String(kind || 'info'),
        String(severity || 'info'),
        alertTier,
        String(subsystem || 'butler'),
        cleanTitle,
        cleanSummary,
        requiresDecision ? 1 : 0,
        decisionId || null,
        card ? JSON.stringify(card) : null,
        JSON.stringify(details || {}),
        effectiveDedupKey,
        createdAt,
        Math.floor(nowMs),
        expiresAtMs,
        createdAt,
        Math.floor(nowMs)
      )
    })

    const alertPayload = {
      alert_id: alertId,
      kind: String(kind || 'info'),
      severity: String(severity || 'info'),
      tier: alertTier,
      silent: alertTier === 'info',
      subsystem: String(subsystem || 'butler'),
      title: cleanTitle,
      summary: cleanSummary,
      requires_decision: Boolean(requiresDecision),
      decision_id: decisionId || null,
      card: card || null,
      details: details || {},
      dedup_key: effectiveDedupKey,
      occurrence_count: 1,
      deduplicated: false,
      acknowledged: false,
      created_at: createdAt,
      last_seen_at: createdAt
    }

    this._dispatchAlertToChannels(alertPayload, {createdAt, forceExternalPush})
    return alertPayload
  }

  _dispatchAlertToChannels(alertPayload, {createdAt, forceExternalPush = false} = {}) {
    if (this.onBroadcastAlert) {
      try {
        this.onBroadcastAlert({
          contract_version: JARVIS_CONTRACT_VERSION,
          type: 'butler.alert',
          timestamp: createdAt || utcIso(this.nowFn()),
          payload: alertPayload
        })
        this._recordPushDelivery({
          channel: 'ws_desktop_web',
          alert_id: alertPayload.alert_id,
          tier: alertPayload.tier,
          title: alertPayload.title,
          ok: true
        })
      } catch (err) {
        this._recordPushDelivery({
          channel: 'ws_desktop_web',
          alert_id: alertPayload.alert_id,
          tier: alertPayload.tier,
          title: alertPayload.title,
          ok: false,
          error: err?.message || 'ws_broadcast_failed'
        })
      }
    }

    // External push (Feishu / Webhook): strictly urgent / requires_decision (or explicit test), NEVER spam info alerts!
    const shouldPushExternal = forceExternalPush || alertPayload.tier === 'urgent' || alertPayload.requires_decision
    if (shouldPushExternal && this.onExternalPush) {
      Promise.resolve()
        .then(() => this.onExternalPush(alertPayload))
        .then(res => {
          this._recordPushDelivery({
            channel: res?.channel || 'external_push',
            alert_id: alertPayload.alert_id,
            tier: alertPayload.tier,
            title: alertPayload.title,
            ok: Boolean(res?.sent || res?.ok),
            detail: res?.detail || (res?.configured === false ? 'not_configured' : 'delivered')
          })
        })
        .catch(err => {
          this._recordPushDelivery({
            channel: 'external_push',
            alert_id: alertPayload.alert_id,
            tier: alertPayload.tier,
            title: alertPayload.title,
            ok: false,
            error: err?.message || 'external_push_failed'
          })
        })
    }
  }

  maintainAlertAndConfirmationHygiene({nowMs = this.nowFn()} = {}) {
    let expiredInfoAlerts = 0
    let expiredImportantAlerts = 0
    let expiredPendingConfirmations = 0
    try {
      this._runWrite(() => {
        // Auto-archive expired info alerts (> 2h) and important alerts (> 12h)
        const rInfo = this.db.prepare(`
          UPDATE jarvis_butler_alerts
          SET acknowledged = 1
          WHERE acknowledged = 0
            AND COALESCE(tier, CASE WHEN requires_decision = 1 OR severity = 'critical' THEN 'urgent' WHEN severity = 'warning' THEN 'important' ELSE 'info' END) = 'info'
            AND (
              (expires_at_ms IS NOT NULL AND expires_at_ms <= ?)
              OR (expires_at_ms IS NULL AND COALESCE(last_seen_at_ms, created_at_ms) <= ?)
            )
        `).run(Math.floor(nowMs), Math.floor(nowMs - 2 * 3600_000))
        expiredInfoAlerts = Number(rInfo?.changes || 0)

        const rImp = this.db.prepare(`
          UPDATE jarvis_butler_alerts
          SET acknowledged = 1
          WHERE acknowledged = 0
            AND COALESCE(tier, CASE WHEN requires_decision = 1 OR severity = 'critical' THEN 'urgent' WHEN severity = 'warning' THEN 'important' ELSE 'info' END) = 'important'
            AND (
              (expires_at_ms IS NOT NULL AND expires_at_ms <= ?)
              OR (expires_at_ms IS NULL AND COALESCE(last_seen_at_ms, created_at_ms) <= ?)
            )
        `).run(Math.floor(nowMs), Math.floor(nowMs - 12 * 3600_000))
        expiredImportantAlerts = Number(rImp?.changes || 0)

        // Auto-expire past-due pending Tier-3 confirmations so stale QA probes never linger as pending
        const hasPendingCfm = this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jarvis_pending_confirmations'")
          .get()
        if (hasPendingCfm) {
          const rCfm = this.db.prepare(`
            UPDATE jarvis_pending_confirmations
            SET status = 'expired'
            WHERE status = 'pending' AND expires_at_ms <= ?
          `).run(Math.floor(nowMs))
          expiredPendingConfirmations = Number(rCfm?.changes || 0)
        }
      })
    } catch {}
    return {
      expired_info_alerts: expiredInfoAlerts,
      expired_important_alerts: expiredImportantAlerts,
      expired_pending_confirmations: expiredPendingConfirmations
    }
  }

  cleanupLegacyAlertBacklog({nowMs = this.nowFn(), purgeAcknowledgedOlderThanHours = 0} = {}) {
    const hygiene = this.maintainAlertAndConfirmationHygiene({nowMs})
    let deduplicatedAlerts = 0
    let removedUatServices = 0
    let prunedOldAcked = 0

    this._runWrite(() => {
      // 1. Backfill tier & dedup_key on legacy rows that predate alert governance
      const unacked = this.db.prepare(`
        SELECT * FROM jarvis_butler_alerts
        WHERE acknowledged = 0
        ORDER BY created_at_ms DESC, alert_id DESC
      `).all()
      const seenKeys = new Map()
      for (const row of unacked) {
        const tier = classifyAlertTier({
          severity: row.severity,
          requiresDecision: Boolean(row.requires_decision),
          tier: row.tier && row.tier !== 'info' ? row.tier : null
        })
        const key = row.dedup_key || deriveAlertDedupKey({kind: row.kind, subsystem: row.subsystem, title: row.title})
        if (seenKeys.has(key)) {
          const keeperId = seenKeys.get(key)
          this.db.prepare('UPDATE jarvis_butler_alerts SET occurrence_count = COALESCE(occurrence_count, 1) + 1 WHERE alert_id = ?').run(keeperId)
          this.db.prepare('UPDATE jarvis_butler_alerts SET acknowledged = 1, tier = ?, dedup_key = ? WHERE alert_id = ?').run(tier, key, row.alert_id)
          deduplicatedAlerts++
        } else {
          seenKeys.set(key, row.alert_id)
          this.db.prepare('UPDATE jarvis_butler_alerts SET tier = ?, dedup_key = ?, last_seen_at = COALESCE(last_seen_at, created_at), last_seen_at_ms = COALESCE(last_seen_at_ms, created_at_ms) WHERE alert_id = ?').run(tier, key, row.alert_id)
        }
      }

      // 2. Clean disabled legacy UAT watchdog entries
      const uatRes = this.db.prepare("DELETE FROM jarvis_watchdog_services WHERE service_id LIKE 'uat-%' AND enabled = 0").run()
      removedUatServices = Number(uatRes?.changes || 0)

      // 3. Optionally prune already-acknowledged historical duplicate noise rows
      if (purgeAcknowledgedOlderThanHours >= 0) {
        const cutoffMs = purgeAcknowledgedOlderThanHours === 0
          ? nowMs + 1
          : nowMs - purgeAcknowledgedOlderThanHours * 3600_000
        const pruneRes = this.db.prepare(`
          DELETE FROM jarvis_butler_alerts
          WHERE acknowledged = 1
            AND created_at_ms <= ?
            AND kind IN ('quota_expiring_idle', 'quota_low', 'quota_expiring_batch', 'schedule_fired', 'watchdog_self_healed')
        `).run(Math.floor(cutoffMs))
        prunedOldAcked = Number(pruneRes?.changes || 0)
      }
    })

    const remainingTotal = this.db.prepare('SELECT COUNT(*) as n FROM jarvis_butler_alerts').get().n
    const remainingUnacked = this.db.prepare('SELECT COUNT(*) as n FROM jarvis_butler_alerts WHERE acknowledged = 0').get().n
    return {
      ok: true,
      ...hygiene,
      deduplicated_alerts: deduplicatedAlerts,
      removed_uat_services: removedUatServices,
      pruned_historical_acked_noise: prunedOldAcked,
      remaining_total_alerts: remainingTotal,
      remaining_unacked_alerts: remainingUnacked
    }
  }

  getQuotaAlertPolicy() {
    const qa = this.personalPolicyStore?.getPolicy?.()?.quota_alerts
    return {
      line_5h: qa?.line_5h === true,
      line_7d: qa?.line_7d !== undefined ? Boolean(qa.line_7d) : true,
      line_expiring: qa?.line_expiring === true
    }
  }

  classifyQuotaAlertLine({kind = '', title = '', details = null, pool = null} = {}) {
    const k = String(kind || '').toLowerCase()
    if (k === 'quota_expiring_idle' || k === 'quota_expiring' || k === 'quota_expiring_batch') {
      return 'expiring'
    }
    const explicit = String(details?.alert_line || pool?.alert_line || '').trim().toLowerCase()
    if (explicit === '5h' || explicit === '7d' || explicit === 'expiring') {
      return explicit
    }
    const rawWindow = String(details?.pool?.window || pool?.window || title || '').trim()
    if (/expiring|临期|到期/i.test(rawWindow)) return 'expiring'
    if (/(?:^|[\s·_/:(-])(?:7\s*(?:days?|d)|1\s*(?:weeks?|w)|weekly)\b/i.test(rawWindow) || /7\s*天|周池|每周/.test(rawWindow)) {
      return '7d'
    }
    if (/(?:^|[\s·_/:(-])(?:5\s*(?:hours?|hrs?|h)|24\s*(?:hours?|hrs?|h)|daily)\b/i.test(rawWindow) || /5\s*小时|日池|每日/.test(rawWindow)) {
      return '5h'
    }
    return 'expiring'
  }

  isQuotaAlertLineEnabled(line, policy = null) {
    const cfg = policy || this.getQuotaAlertPolicy()
    if (line === '5h') return cfg.line_5h === true
    if (line === '7d') return cfg.line_7d !== false
    return cfg.line_expiring === true
  }

  syncQuotaAlertsWithPolicy({nowMs = this.nowFn(), emitEnabledNow = true} = {}) {
    const cfg = this.getQuotaAlertPolicy()
    const unackedQuota = this.db.prepare(`
      SELECT alert_id, kind, title, details_json
      FROM jarvis_butler_alerts
      WHERE acknowledged = 0 AND subsystem = 'quota'
    `).all()
    const disabledIds = []
    for (const row of unackedQuota) {
      const line = this.classifyQuotaAlertLine({
        kind: row.kind,
        title: row.title,
        details: parseJsonSafe(row.details_json, {})
      })
      if (!this.isQuotaAlertLineEnabled(line, cfg)) {
        disabledIds.push(row.alert_id)
      }
    }
    if (disabledIds.length > 0) {
      this._runWrite(() => {
        const stmt = this.db.prepare('UPDATE jarvis_butler_alerts SET acknowledged = 1 WHERE alert_id = ?')
        for (const id of disabledIds) stmt.run(id)
      })
    }
    if (emitEnabledNow) {
      const existingUnackedKeys = new Set(
        this.db.prepare(`
          SELECT kind, title FROM jarvis_butler_alerts
          WHERE acknowledged = 0 AND subsystem = 'quota'
        `).all().map(r => `${r.kind}:${r.title}`)
      )
      for (const [key, ts] of Array.from(this._alertDedupMap.entries())) {
        if (key.startsWith('quota_')) this._alertDedupMap.delete(key)
      }
      // Keep cooldown active for quota alerts already unacknowledged so toggling one line doesn't duplicate another!
      const rawSnap = this.quotaGuard?.getSnapshot?.()
      for (const pool of Array.isArray(rawSnap?.pools) ? rawSnap.pools : []) {
        const label = `${pool.provider || 'pool'}/${pool.window || 'default'}`
        const pct = typeof pool.remaining_pct === 'number' ? pool.remaining_pct : null
        if (pct !== null && existingUnackedKeys.has(`quota_low:额度低水位预警：${label} (${pct}%)`)) {
          this._alertDedupMap.set(`quota_low:${label}`, nowMs)
        }
        if (existingUnackedKeys.has(`quota_expiring_idle:额度快到期且闲置提醒：${label}`)) {
          this._alertDedupMap.set(`quota_expiring_idle:${label}`, nowMs)
        }
      }
      this.evaluateQuotas({nowMs, emitAlerts: true})
    }
    return {
      ok: true,
      quota_alerts: cfg,
      suppressed_disabled_count: disabledIds.length
    }
  }

  listAlerts({unacknowledgedOnly = false, limit = 50, includeDisabledQuotaLines = false} = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
    const fetchLimit = unacknowledgedOnly && !includeDisabledQuotaLines
      ? Math.min(200, Math.max(safeLimit * 3, 60))
      : safeLimit
    const rows = unacknowledgedOnly
      ? this.db.prepare(`
          SELECT * FROM jarvis_butler_alerts
          WHERE acknowledged = 0
          ORDER BY created_at_ms DESC, alert_id DESC
          LIMIT ?
        `).all(fetchLimit)
      : this.db.prepare(`
          SELECT * FROM jarvis_butler_alerts
          ORDER BY created_at_ms DESC, alert_id DESC
          LIMIT ?
        `).all(fetchLimit)
    const quotaCfg = unacknowledgedOnly && !includeDisabledQuotaLines ? this.getQuotaAlertPolicy() : null
    const mapped = []
    for (const r of rows) {
      const details = parseJsonSafe(r.details_json, {})
      if (quotaCfg && r.subsystem === 'quota') {
        const line = this.classifyQuotaAlertLine({kind: r.kind, title: r.title, details})
        if (!this.isQuotaAlertLineEnabled(line, quotaCfg)) continue
      }
      const resolvedTier = classifyAlertTier({
        severity: r.severity,
        requiresDecision: Boolean(r.requires_decision),
        tier: r.tier
      })
      mapped.push({
        alert_id: r.alert_id,
        kind: r.kind,
        severity: r.severity,
        tier: resolvedTier,
        silent: resolvedTier === 'info',
        subsystem: r.subsystem,
        title: r.title,
        summary: r.summary,
        requires_decision: Boolean(r.requires_decision),
        decision_id: r.decision_id || null,
        card: parseJsonSafe(r.card_json, null),
        details,
        dedup_key: r.dedup_key || null,
        occurrence_count: Number(r.occurrence_count || 1),
        last_seen_at: r.last_seen_at || r.created_at,
        acknowledged: Boolean(r.acknowledged),
        created_at: r.created_at
      })
      if (mapped.length >= safeLimit) break
    }
    return mapped
  }

  acknowledgeAlert(alertId) {
    const id = String(alertId || '').trim()
    if (!id) throw Object.assign(new Error('缺少 alert_id'), {status: 400, code: 'INVALID_ALERT_ID'})
    const res = this._runWrite(() =>
      this.db.prepare('UPDATE jarvis_butler_alerts SET acknowledged = 1 WHERE alert_id = ?').run(id)
    )
    return {ok: Number(res?.changes || 0) > 0, alert_id: id}
  }

  createBossDecision({
    decisionId = null,
    sourceSubsystem = 'watchdog',
    subjectId,
    taskId = null,
    conversationId = null,
    urgency = 'high',
    title,
    summary,
    failedRoutes = [],
    fallbackTarget = null,
    recommendedOption = 'switch_fallback',
    continueLabel = '继续重试',
    switchLabel = null,
    pauseLabel = null,
    context = {},
    emitAlertNow = true,
    alertKind = 'watchdog_escalated',
    nowMs = this.nowFn()
  }) {
    const existingPending = this.db.prepare(`
      SELECT * FROM jarvis_butler_decisions
      WHERE source_subsystem = ? AND subject_id = ? AND status = 'pending'
      ORDER BY created_at_ms DESC LIMIT 1
    `).get(String(sourceSubsystem), String(subjectId))

    if (existingPending) {
      return this._hydrateDecisionRow(existingPending)
    }

    const id = decisionId || `bdec-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const createdAt = utcIso(nowMs)
    const cleanTitle = String(title || '需要拍板（继续 / 换路）').slice(0, 140)
    const cleanSummary = String(summary || '').slice(0, 1000)

    const card = buildBossDecisionCard({
      decisionId: id,
      sourceSubsystem,
      taskId,
      conversationId,
      title: cleanTitle,
      summary: cleanSummary,
      failedRoutes,
      fallbackTarget,
      recommendedOption,
      pauseLabel: pauseLabel || (sourceSubsystem === 'watchdog' ? '暂停守护' : '终止任务')
    })

    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_butler_decisions (
          decision_id, source_subsystem, subject_id, task_id, conversation_id,
          urgency, title, summary, failed_routes_json, fallback_target,
          recommended_option, context_json, status, created_at, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        id,
        String(sourceSubsystem),
        String(subjectId),
        taskId || null,
        conversationId || null,
        String(urgency || 'high'),
        cleanTitle,
        cleanSummary,
        JSON.stringify(Array.isArray(failedRoutes) ? failedRoutes : []),
        fallbackTarget || null,
        String(recommendedOption || 'switch_fallback'),
        JSON.stringify(context || {}),
        createdAt,
        Math.floor(nowMs)
      )
    })

    const decision = this.getDecision(id)
    if (emitAlertNow) {
      this.emitAlert({
        kind: alertKind,
        severity: urgency === 'critical' ? 'critical' : 'warning',
        subsystem: sourceSubsystem,
        title: cleanTitle,
        summary: cleanSummary,
        requiresDecision: true,
        decisionId: id,
        card,
        details: {
          subject_id: subjectId,
          failed_routes: failedRoutes,
          fallback_target: fallbackTarget
        },
        nowMs
      })
    }
    return decision
  }

  _hydrateDecisionRow(row) {
    if (!row) return null
    const failedRoutes = parseJsonSafe(row.failed_routes_json, [])
    const card = buildBossDecisionCard({
      decisionId: row.decision_id,
      sourceSubsystem: row.source_subsystem,
      taskId: row.task_id || null,
      conversationId: row.conversation_id || null,
      title: row.title,
      summary: row.summary,
      failedRoutes,
      fallbackTarget: row.fallback_target || null,
      recommendedOption: row.recommended_option || 'switch_route'
    })
    return {
      decision_id: row.decision_id,
      source_subsystem: row.source_subsystem,
      subject_id: row.subject_id,
      task_id: row.task_id || null,
      conversation_id: row.conversation_id || null,
      urgency: row.urgency,
      title: row.title,
      summary: row.summary,
      failed_routes: failedRoutes,
      fallback_target: row.fallback_target || null,
      recommended_option: row.recommended_option,
      context: parseJsonSafe(row.context_json, {}),
      status: row.status,
      chosen_action: row.chosen_action || null,
      resolution_note: row.resolution_note || null,
      created_at: row.created_at,
      resolved_at: row.resolved_at || null,
      card
    }
  }

  getDecision(decisionId) {
    const row = this.db.prepare('SELECT * FROM jarvis_butler_decisions WHERE decision_id = ?').get(String(decisionId || ''))
    return this._hydrateDecisionRow(row)
  }

  listDecisions({status = null, limit = 50} = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM jarvis_butler_decisions
          WHERE status = ?
          ORDER BY created_at_ms DESC, decision_id DESC
          LIMIT ?
        `).all(String(status), safeLimit)
      : this.db.prepare(`
          SELECT * FROM jarvis_butler_decisions
          ORDER BY created_at_ms DESC, decision_id DESC
          LIMIT ?
        `).all(safeLimit)
    return rows.map(r => this._hydrateDecisionRow(r))
  }

  async resolveDecision(decisionId, {
    action = null,
    choice = null,
    target_harness = null,
    target_route = null,
    note = null,
    nowMs = this.nowFn()
  } = {}) {
    assertButlerNeverResumesRound11OrBacklog()
    const existing = this.getDecision(decisionId)
    if (!existing) {
      throw Object.assign(new Error(`未找到待决策项 ${decisionId}`), {status: 404, code: 'DECISION_NOT_FOUND'})
    }
    if (existing.status !== 'pending') {
      throw Object.assign(new Error(`决策项 ${decisionId} 已处理 (${existing.status})`), {
        status: 409,
        code: 'DECISION_ALREADY_RESOLVED'
      })
    }

    const rawChoice = String(choice ?? action ?? '').trim().toLowerCase()
    let normAction = rawChoice
    if (['continue', 'continue_retry', 'retry', '继续', '继续重试'].includes(rawChoice)) {
      normAction = 'continue_retry'
    } else if (['switch_route', 'switch_fallback', 'switch', '换路', '换路执行', '换路降级'].includes(rawChoice)) {
      normAction = 'switch_fallback'
    } else if (['pause', 'abort', 'pause_or_abort', 'stop', 'cancel', '暂停', '暂停守护', '终止任务'].includes(rawChoice)) {
      normAction = 'pause_or_abort'
    } else {
      throw Object.assign(
        new Error('choice/action 必须为 continue | switch_route | pause | abort（或 continue_retry | switch_fallback | pause_or_abort）'),
        {status: 400, code: 'INVALID_DECISION_ACTION'}
      )
    }

    const resolvedAt = utcIso(nowMs)
    const fallbackChosen = target_route || target_harness || existing.fallback_target || null
    let followUpOutcome = null

    if (existing.source_subsystem === 'watchdog') {
      const svcId = existing.subject_id
      if (normAction === 'pause_or_abort') {
        this._runWrite(() => {
          this.db.prepare(`
            UPDATE jarvis_watchdog_services
            SET paused = 1, status = 'paused', detail = ?, updated_at = ?
            WHERE service_id = ?
          `).run(note || '已按主人决策暂停该项守护', resolvedAt, svcId)
        })
        followUpOutcome = {service_id: svcId, watchdog_action: 'paused'}
      } else if (normAction === 'switch_fallback') {
        this._runWrite(() => {
          this.db.prepare(`
            UPDATE jarvis_watchdog_services
            SET paused = 1, status = 'degraded_fallback', fallback_route = COALESCE(?, fallback_route), detail = ?, updated_at = ?
            WHERE service_id = ?
          `).run(fallbackChosen, `已按主人拍板换路降级至 ${fallbackChosen || '备用通道'}`, resolvedAt, svcId)
        })
        followUpOutcome = {service_id: svcId, watchdog_action: 'switched_fallback', fallback_route: fallbackChosen}
      } else if (normAction === 'continue_retry') {
        this._runWrite(() => {
          this.db.prepare(`
            UPDATE jarvis_watchdog_services
            SET paused = 0, consecutive_failures = 0, updated_at = ?
            WHERE service_id = ?
          `).run(resolvedAt, svcId)
        })
        const recheck = await this._checkSingleWatchdogService(svcId, {nowMs, allowEscalate: false})
        followUpOutcome = {service_id: svcId, watchdog_action: 'retried', check_result: recheck}
      }
    } else if (existing.source_subsystem === 'task_relay' && this.onRelayDecisionResolved) {
      followUpOutcome = await this.onRelayDecisionResolved({
        decision: existing,
        action: normAction,
        targetHarness: fallbackChosen
      })
    }

    this._runWrite(() => {
      this.db.prepare(`
        UPDATE jarvis_butler_decisions
        SET status = 'resolved',
            chosen_action = ?,
            resolution_note = ?,
            resolved_at = ?
        WHERE decision_id = ?
      `).run(
        normAction,
        note ? String(note).slice(0, 400) : (fallbackChosen ? `route:${fallbackChosen}` : normAction),
        resolvedAt,
        existing.decision_id
      )
      this.db.prepare(`
        UPDATE jarvis_butler_alerts
        SET acknowledged = 1
        WHERE decision_id = ?
      `).run(existing.decision_id)
    })

    return {
      ok: true,
      decision: this.getDecision(existing.decision_id),
      follow_up: followUpOutcome
    }
  }

  // ===========================================================================
  // Subsystem 1: ProcessWatchdog (进程守护 + 自动自愈 + 失败找主人拍板)
  // ===========================================================================

  registerWatchdogService({
    service_id,
    name,
    probe_type = 'tcp',
    target,
    self_heal_cmd = null,
    fallback_route = null,
    enabled = true,
    probeFn = null,
    selfHealFn = null,
    nowMs = this.nowFn()
  }) {
    const id = String(service_id || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64)
    if (!id) {
      throw Object.assign(new Error('service_id 不能为空'), {status: 400, code: 'INVALID_WATCHDOG_SERVICE_ID'})
    }
    const normProbeType = probeFn ? 'custom' : String(probe_type || 'tcp').trim().toLowerCase()
    if (!['tcp', 'process', 'http', 'custom'].includes(normProbeType)) {
      throw Object.assign(new Error('probe_type 必须为 tcp | process | http | custom'), {
        status: 400,
        code: 'INVALID_WATCHDOG_PROBE_TYPE'
      })
    }
    const cleanTarget = String(target || id).trim().slice(0, 240)
    const validCmd = validateSafeSelfHealCommand(self_heal_cmd)
    const ts = utcIso(nowMs)

    if (probeFn || selfHealFn) {
      this._customWatchdogHandlers.set(id, {
        probeFn: typeof probeFn === 'function' ? probeFn : null,
        selfHealFn: typeof selfHealFn === 'function' ? selfHealFn : null
      })
    }

    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_watchdog_services (
          service_id, name, probe_type, target, self_heal_cmd_json,
          fallback_route, enabled, paused, consecutive_failures,
          self_heal_attempts, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 'unknown', ?)
        ON CONFLICT(service_id) DO UPDATE SET
          name = excluded.name,
          probe_type = excluded.probe_type,
          target = excluded.target,
          self_heal_cmd_json = excluded.self_heal_cmd_json,
          fallback_route = excluded.fallback_route,
          enabled = excluded.enabled,
          paused = 0,
          updated_at = excluded.updated_at
      `).run(
        id,
        String(name || id).slice(0, 120),
        normProbeType,
        cleanTarget,
        validCmd ? JSON.stringify(validCmd) : null,
        fallback_route ? String(fallback_route).slice(0, 64) : null,
        enabled ? 1 : 0,
        ts
      )
    })

    return this.getWatchdogService(id)
  }

  getWatchdogService(serviceId) {
    const row = this.db.prepare('SELECT * FROM jarvis_watchdog_services WHERE service_id = ?').get(String(serviceId || ''))
    return row ? this._hydrateWatchdogRow(row) : null
  }

  _hydrateWatchdogRow(row) {
    return {
      service_id: row.service_id,
      name: row.name,
      probe_type: row.probe_type,
      target: row.target,
      self_heal_cmd: parseJsonSafe(row.self_heal_cmd_json, null),
      fallback_route: row.fallback_route || null,
      enabled: Boolean(row.enabled),
      paused: Boolean(row.paused),
      consecutive_failures: Number(row.consecutive_failures || 0),
      self_heal_attempts: Number(row.self_heal_attempts || 0),
      status: row.status,
      last_checked_at: row.last_checked_at || null,
      last_healed_at: row.last_healed_at || null,
      detail: row.detail || null,
      updated_at: row.updated_at
    }
  }

  listWatchdogServices() {
    const rows = this.db.prepare('SELECT * FROM jarvis_watchdog_services ORDER BY service_id ASC').all()
    return rows.map(r => this._hydrateWatchdogRow(r))
  }

  async _probeWatchdogTarget(svc) {
    const handlers = this._customWatchdogHandlers.get(svc.service_id)
    if (handlers?.probeFn) {
      const res = await handlers.probeFn(svc)
      if (typeof res === 'boolean') return {ok: res, detail: res ? 'healthy' : 'custom probe unhealthy'}
      return {ok: Boolean(res?.ok), detail: String(res?.detail || (res?.ok ? 'healthy' : 'unhealthy'))}
    }

    if (svc.probe_type === 'tcp') {
      const [hostPart, portPart] = svc.target.includes(':')
        ? svc.target.split(':')
        : ['127.0.0.1', svc.target]
      return await probeTcpPort(hostPart || '127.0.0.1', Number(portPart || 80), 1500)
    }

    if (svc.probe_type === 'process') {
      const pidNum = Number(svc.target)
      if (Number.isInteger(pidNum) && pidNum > 0) {
        try {
          process.kill(pidNum, 0)
          return {ok: true, detail: `PID ${pidNum} alive`}
        } catch (err) {
          return {ok: false, detail: `PID ${pidNum} not running (${err?.code || 'ESRCH'})`}
        }
      }
      try {
        const {stdout} = await execFileSafe('/usr/bin/pgrep', ['-f', '--', String(svc.target || '')], {timeoutMs: 2000})
        const pids = stdout.trim().split(/\s+/).filter(Boolean)
        return {ok: pids.length > 0, detail: pids.length > 0 ? `matched PIDs: ${pids.slice(0, 3).join(',')}` : 'no process matched'}
      } catch {
        return {ok: false, detail: `process "${svc.target}" not found`}
      }
    }

    if (svc.probe_type === 'http') {
      let parsedProbe
      try {
        parsedProbe = new URL(String(svc.target || ''))
      } catch {
        return {ok: false, detail: 'invalid HTTP probe URL'}
      }
      const probeHost = parsedProbe.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const probePort = Number(parsedProbe.port || (parsedProbe.protocol === 'https:' ? 443 : 80))
      if (
        (parsedProbe.protocol !== 'http:' && parsedProbe.protocol !== 'https:') ||
        !['127.0.0.1', 'localhost', '::1'].includes(probeHost) ||
        probePort === 9090 ||
        probePort === 9097
      ) {
        return {ok: false, detail: `blocked non-loopback or protected HTTP probe target: ${probeHost}:${probePort}`}
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2000)
      try {
        const resp = await this.fetchImpl(parsedProbe.toString(), {method: 'GET', redirect: 'error', signal: controller.signal})
        try { await resp.body?.cancel?.() } catch {}
        return {ok: resp.ok, detail: `HTTP ${resp.status}`}
      } catch (err) {
        return {ok: false, detail: `HTTP error: ${err?.message || 'failed'}`}
      } finally {
        clearTimeout(timer)
      }
    }

    return {ok: true, detail: 'no-op custom probe'}
  }

  async _attemptWatchdogSelfHeal(svc) {
    const handlers = this._customWatchdogHandlers.get(svc.service_id)
    if (handlers?.selfHealFn) {
      try {
        const res = await handlers.selfHealFn(svc)
        return {attempted: true, ok: res !== false, detail: typeof res === 'object' ? (res.detail || 'custom self-heal') : 'custom self-heal executed'}
      } catch (err) {
        return {attempted: true, ok: false, detail: err?.message || 'custom self-heal threw'}
      }
    }

    if (Array.isArray(svc.self_heal_cmd) && svc.self_heal_cmd.length > 0) {
      try {
        const valid = validateSafeSelfHealCommand(svc.self_heal_cmd)
        if (valid[0] === 'builtin:launch-magpie') {
          if (process.platform !== 'darwin') {
            return {attempted: false, ok: false, detail: 'builtin:launch-magpie requires macOS'}
          }
          await execFileSafe('/usr/bin/open', ['-gj', '-a', 'magpie'], {timeoutMs: 6000})
          await new Promise(resolve => setTimeout(resolve, 1500))
          return {attempted: true, ok: true, detail: 'builtin:launch-magpie executed'}
        }
        if (valid[0] === 'builtin:launch-dsh') {
          if (process.platform !== 'darwin') {
            return {attempted: false, ok: false, detail: 'builtin:launch-dsh requires macOS'}
          }
          await execFileSafe('/usr/bin/open', ['-gj', '-a', 'DeepSeek Harness'], {timeoutMs: 6000})
          await new Promise(resolve => setTimeout(resolve, 1500))
          return {attempted: true, ok: true, detail: 'builtin:launch-dsh executed'}
        }
        await execFileSafe(valid[0], valid.slice(1), {timeoutMs: 6000})
        return {attempted: true, ok: true, detail: `executed ${path.basename(valid[0])}`}
      } catch (err) {
        return {attempted: true, ok: false, detail: err?.message || 'self_heal_cmd failed'}
      }
    }

    return {attempted: false, ok: false, detail: 'no_self_heal_configured'}
  }

  async _checkSingleWatchdogService(serviceId, {nowMs = this.nowFn(), allowEscalate = true} = {}) {
    const svc = this.getWatchdogService(serviceId)
    if (!svc || !svc.enabled || svc.paused) return svc
    const checkedIso = utcIso(nowMs)
    const initialProbe = await this._probeWatchdogTarget(svc)

    if (initialProbe.ok) {
      this._runWrite(() => {
        this.db.prepare(`
          UPDATE jarvis_watchdog_services
          SET consecutive_failures = 0,
              status = 'healthy',
              last_checked_at = ?,
              detail = ?,
              updated_at = ?
          WHERE service_id = ?
        `).run(checkedIso, initialProbe.detail, checkedIso, svc.service_id)
      })
      return this.getWatchdogService(svc.service_id)
    }

    // Unhealthy -> try auto self-heal FIRST before bothering the owner!
    const healOutcome = await this._attemptWatchdogSelfHeal(svc)
    const postHealProbe = healOutcome.attempted ? await this._probeWatchdogTarget(svc) : initialProbe

    if (postHealProbe.ok) {
      this._runWrite(() => {
        this.db.prepare(`
          UPDATE jarvis_watchdog_services
          SET consecutive_failures = 0,
              self_heal_attempts = self_heal_attempts + 1,
              status = 'healthy',
              last_checked_at = ?,
              last_healed_at = ?,
              detail = ?,
              updated_at = ?
          WHERE service_id = ?
        `).run(
          checkedIso,
          checkedIso,
          `自愈恢复成功 (${healOutcome.detail})`,
          checkedIso,
          svc.service_id
        )
      })
      this.emitAlert({
        kind: 'watchdog_self_healed',
        severity: 'info',
        subsystem: 'watchdog',
        title: `进程守护已自动自愈：${svc.name}`,
        summary: `检测到 ${svc.name} (${svc.target}) 异常（${initialProbe.detail}），总管家已执行自动自愈并验证恢复健康。`,
        requiresDecision: false,
        details: {
          service_id: svc.service_id,
          initial_error: initialProbe.detail,
          heal_detail: healOutcome.detail
        },
        nowMs
      })
      return this.getWatchdogService(svc.service_id)
    }

    // Self-heal failed or unavailable -> immediately escalate Boss Decision ("出错立刻找主人决策（继续/换路）")
    const nextFailures = svc.consecutive_failures + 1
    const failDetail = healOutcome.attempted
      ? `探测异常 (${initialProbe.detail})，自动自愈未恢复 (${healOutcome.detail})`
      : `探测异常 (${initialProbe.detail})，无自动自愈指令`

    this._runWrite(() => {
      this.db.prepare(`
        UPDATE jarvis_watchdog_services
        SET consecutive_failures = ?,
            self_heal_attempts = self_heal_attempts + ?,
            status = 'escalated',
            last_checked_at = ?,
            detail = ?,
            updated_at = ?
        WHERE service_id = ?
      `).run(
        nextFailures,
        healOutcome.attempted ? 1 : 0,
        checkedIso,
        failDetail,
        checkedIso,
        svc.service_id
      )
    })

    if (allowEscalate) {
      this.createBossDecision({
        sourceSubsystem: 'watchdog',
        subjectId: svc.service_id,
        urgency: 'critical',
        title: `守护服务异常需拍板：${svc.name}`,
        summary: `${svc.name} (${svc.target}) ${failDetail}。请选择继续重试自愈、换路降级${svc.fallback_route ? `至 ${svc.fallback_route}` : ''}，或暂时静默该项守护。`,
        failedRoutes: [{route: svc.service_id, reason: failDetail}],
        fallbackTarget: svc.fallback_route || 'dsh',
        recommendedOption: svc.fallback_route ? 'switch_fallback' : 'continue_retry',
        alertKind: 'watchdog_escalated',
        nowMs
      })
    }

    return this.getWatchdogService(svc.service_id)
  }

  async tickWatchdog({nowMs = this.nowFn()} = {}) {
    assertButlerNeverResumesRound11OrBacklog({}, {personalPolicyStore: this.personalPolicyStore})
    const services = this.listWatchdogServices().filter(s => s.enabled && !s.paused)
    const results = []
    for (const svc of services) {
      results.push(await this._checkSingleWatchdogService(svc.service_id, {nowMs}))
    }
    return {
      checked_at: utcIso(nowMs),
      total_services: services.length,
      services: results
    }
  }

  // ===========================================================================
  // Subsystem 2: QuotaButler (额度管家：<20% 低额预警 + 快到期且闲置提醒；严守第 11 轮暂停红线)
  // ===========================================================================

  evaluateQuotas({
    nowMs = this.nowFn(),
    emitAlerts = false,
    expiringIdleHoursThreshold = 18,
    expiringIdleMinRemainingPct = 50
  } = {}) {
    const holdState = this.getDispatchHoldState()
    assertButlerNeverResumesRound11OrBacklog({}, {holdPolicy: holdState})
    const rawSnap = this.quotaGuard && typeof this.quotaGuard.getSnapshot === 'function'
      ? this.quotaGuard.getSnapshot()
      : {
          collected_at: utcIso(nowMs),
          tightest_remaining_pct: 100,
          protection_floor_pct: 20,
          pools: [],
          protected_pools: [],
          expiring_48h: [],
          spend_by_executor: {}
        }

    const quotaAlertPolicy = this.getQuotaAlertPolicy()
    const pools = Array.isArray(rawSnap.pools) ? rawSnap.pools : []
    const lowPools = []
    const expiringIdlePools = []
    const recommendations = []
    const emittedExpiringLabels = new Set()

    for (const pool of pools) {
      const pct = typeof pool.remaining_pct === 'number' ? pool.remaining_pct : null
      const hrs = typeof pool.hours_until_reset === 'number' ? pool.hours_until_reset : null
      const poolLabel = `${pool.provider || 'pool'}/${pool.window || 'default'}`
      const lowAlertLine = this.classifyQuotaAlertLine({kind: 'quota_low', pool})

      if (pct !== null && pct < 20) {
        lowPools.push({
          provider: pool.provider,
          window: pool.window,
          alert_line: lowAlertLine,
          remaining_pct: pct,
          hours_until_reset: hrs,
          reset_at: pool.reset_at || pool.resets_at_utc || null
        })
        const rec = `${poolLabel} 剩余额度仅 ${pct}%（低于 20% 保护线），建议后续任务优先切至 DSH 或余量充裕通道。`
        recommendations.push({kind: 'low_quota', alert_line: lowAlertLine, pool: poolLabel, message: rec})
        if (emitAlerts && this.isQuotaAlertLineEnabled(lowAlertLine, quotaAlertPolicy)) {
          this.emitAlert({
            kind: 'quota_low',
            severity: 'warning',
            tier: 'important',
            subsystem: 'quota',
            title: `额度低水位预警：${poolLabel} (${pct}%)`,
            summary: rec,
            details: {pool, alert_line: lowAlertLine, round11_backlog_hold: holdState.active},
            dedupKey: `quota_low:${poolLabel}`,
            nowMs
          })
        }
      } else if (
        pct !== null &&
        hrs !== null &&
        hrs > 0 &&
        hrs <= expiringIdleHoursThreshold &&
        pct >= expiringIdleMinRemainingPct
      ) {
        expiringIdlePools.push({
          provider: pool.provider,
          window: pool.window,
          alert_line: 'expiring',
          remaining_pct: pct,
          hours_until_reset: hrs,
          reset_at: pool.reset_at || pool.resets_at_utc || null
        })
        emittedExpiringLabels.add(poolLabel)
        const rec = `${poolLabel} 距窗口重置仅剩 ${hrs}h 且余量仍有 ${pct}%（快到期且闲置），日常重活可优先分配给该通道。`
        recommendations.push({kind: 'expiring_idle', alert_line: 'expiring', pool: poolLabel, message: rec})
        if (emitAlerts && this.isQuotaAlertLineEnabled('expiring', quotaAlertPolicy)) {
          this.emitAlert({
            kind: 'quota_expiring_idle',
            severity: 'info',
            tier: 'info',
            subsystem: 'quota',
            title: `额度快到期且闲置提醒：${poolLabel}`,
            summary: rec,
            details: {pool, alert_line: 'expiring', round11_backlog_hold: holdState.active},
            dedupKey: `quota_expiring_idle:${poolLabel}`,
            nowMs
          })
        }
      }
    }

    // Also emit expiring batch reminders when 临期线 (`line_expiring`) is enabled
    const expiringBatches = Array.isArray(rawSnap.expiring_48h) ? rawSnap.expiring_48h : []
    if (emitAlerts && this.isQuotaAlertLineEnabled('expiring', quotaAlertPolicy)) {
      for (const batch of expiringBatches) {
        const bLabel = `${batch.provider || 'pool'}/${batch.window || 'expiring_batch'}`
        if (emittedExpiringLabels.has(bLabel)) continue
        const hrs = typeof batch.hours_until_reset === 'number' ? batch.hours_until_reset : null
        const pctTxt = typeof batch.remaining_pct === 'number' ? `（余量 ${Math.round(batch.remaining_pct)}%）` : ''
        this.emitAlert({
          kind: 'quota_expiring_batch',
          severity: 'info',
          tier: 'info',
          subsystem: 'quota',
          title: `临期额度即将到期：${bLabel}`,
          summary: `${bLabel}${pctTxt} 将在约 ${hrs !== null ? `${hrs}h` : '48h 内'} 到期，可优先消耗该通道。`,
          details: {pool: batch, alert_line: 'expiring', round11_backlog_hold: holdState.active},
          dedupKey: `quota_expiring_batch:${bLabel}`,
          nowMs
        })
      }
    }

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      evaluated_at: utcIso(nowMs),
      round11_backlog_hold: holdState,
      quota_alerts: quotaAlertPolicy,
      tightest_remaining_pct: rawSnap.tightest_remaining_pct ?? null,
      protection_floor_pct: rawSnap.protection_floor_pct ?? 20,
      low_pools: lowPools,
      expiring_idle_pools: expiringIdlePools,
      recommendations,
      snapshot: rawSnap
    }
  }

  // ===========================================================================
  // Subsystem 3: ScheduleAndCalendarButler (准实时定时任务 + 日程前置准备)
  // ===========================================================================

  addSchedule({
    title,
    kind = 'reminder',
    schedule_type = 'once',
    run_at = null,
    delay_seconds = null,
    interval_seconds = null,
    cron_expr = null,
    prep_prompt = null,
    preferred_harness = 'dsh',
    conversation_id = null,
    nowMs = this.nowFn()
  } = {}) {
    assertButlerNeverResumesRound11OrBacklog()
    const cleanTitle = String(title || '').trim().slice(0, 160)
    if (!cleanTitle) {
      throw Object.assign(new Error('定时任务 title 不能为空'), {status: 400, code: 'INVALID_SCHEDULE_TITLE'})
    }
    const normKind = kind === 'harness_prep' ? 'harness_prep' : 'reminder'
    const normType = String(schedule_type || 'once').trim().toLowerCase()
    if (!['once', 'interval', 'cron'].includes(normType)) {
      throw Object.assign(new Error('schedule_type 必须为 once | interval | cron'), {
        status: 400,
        code: 'INVALID_SCHEDULE_TYPE'
      })
    }

    let runAtIso = null
    let runAtMs = null
    let intervalSec = null
    let cleanCron = null
    let nextRunAtMs = null

    if (normType === 'once') {
      if (delay_seconds !== null && delay_seconds !== undefined && Number.isFinite(Number(delay_seconds))) {
        runAtMs = Math.floor(nowMs + Math.max(0, Number(delay_seconds)) * 1000)
      } else if (run_at !== null && run_at !== undefined) {
        const parsed = typeof run_at === 'number' ? run_at : Date.parse(String(run_at).trim())
        if (!Number.isFinite(parsed)) {
          throw Object.assign(new Error('run_at 不是有效的 ISO 时间戳'), {status: 400, code: 'INVALID_SCHEDULE_RUN_AT'})
        }
        runAtMs = Math.floor(parsed)
      } else {
        runAtMs = Math.floor(nowMs + 60_000)
      }
      runAtIso = utcIso(runAtMs)
      nextRunAtMs = runAtMs
    } else if (normType === 'interval') {
      intervalSec = Math.max(1, Math.trunc(Number(interval_seconds || delay_seconds || 300)))
      if (delay_seconds !== null && delay_seconds !== undefined && Number.isFinite(Number(delay_seconds))) {
        nextRunAtMs = Math.floor(nowMs + Math.max(0, Number(delay_seconds)) * 1000)
      } else if (run_at) {
        const parsed = typeof run_at === 'number' ? run_at : Date.parse(String(run_at).trim())
        if (Number.isFinite(parsed)) nextRunAtMs = Math.floor(parsed)
      }
      if (nextRunAtMs === null) {
        nextRunAtMs = Math.floor(nowMs + intervalSec * 1000)
      }
    } else if (normType === 'cron') {
      cleanCron = String(cron_expr || '').trim()
      nextRunAtMs = computeNextCronRunMs(cleanCron, nowMs)
    }

    const scheduleId = `jsched-${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const ts = utcIso(nowMs)

    this._runWrite(() => {
      this.db.prepare(`
        INSERT INTO jarvis_schedules (
          schedule_id, title, kind, schedule_type, run_at, run_at_ms,
          interval_seconds, cron_expr, next_run_at_ms, prep_prompt,
          preferred_harness, conversation_id, enabled, status,
          run_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0, ?, ?)
      `).run(
        scheduleId,
        cleanTitle,
        normKind,
        normType,
        runAtIso,
        runAtMs,
        intervalSec,
        cleanCron,
        nextRunAtMs,
        prep_prompt ? String(prep_prompt).slice(0, 2000) : null,
        String(preferred_harness || 'dsh').slice(0, 32),
        conversation_id ? String(conversation_id).slice(0, 96) : null,
        ts,
        ts
      )
    })

    return this.getSchedule(scheduleId)
  }

  _hydrateScheduleRow(row) {
    if (!row) return null
    return {
      schedule_id: row.schedule_id,
      title: row.title,
      kind: row.kind,
      schedule_type: row.schedule_type,
      run_at: row.run_at || null,
      interval_seconds: row.interval_seconds !== null ? Number(row.interval_seconds) : null,
      cron_expr: row.cron_expr || null,
      next_run_at: row.next_run_at_ms ? utcIso(Number(row.next_run_at_ms)) : null,
      next_run_at_ms: row.next_run_at_ms !== null ? Number(row.next_run_at_ms) : null,
      prep_prompt: row.prep_prompt || null,
      preferred_harness: row.preferred_harness,
      conversation_id: row.conversation_id || null,
      enabled: Boolean(row.enabled),
      status: row.status,
      run_count: Number(row.run_count || 0),
      last_run_at: row.last_run_at || null,
      last_result_summary: row.last_result_summary || null,
      created_at: row.created_at,
      updated_at: row.updated_at
    }
  }

  getSchedule(scheduleId) {
    const row = this.db.prepare('SELECT * FROM jarvis_schedules WHERE schedule_id = ?').get(String(scheduleId || ''))
    return this._hydrateScheduleRow(row)
  }

  listSchedules({status = null, limit = 100} = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 100)))
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM jarvis_schedules
          WHERE status = ?
          ORDER BY COALESCE(next_run_at_ms, 9999999999999) ASC, created_at DESC
          LIMIT ?
        `).all(String(status), safeLimit)
      : this.db.prepare(`
          SELECT * FROM jarvis_schedules
          ORDER BY COALESCE(next_run_at_ms, 9999999999999) ASC, created_at DESC
          LIMIT ?
        `).all(safeLimit)
    return rows.map(r => this._hydrateScheduleRow(r))
  }

  removeSchedule(scheduleId) {
    const id = String(scheduleId || '').trim()
    if (!id) throw Object.assign(new Error('缺少 schedule_id'), {status: 400, code: 'INVALID_SCHEDULE_ID'})
    const res = this._runWrite(() =>
      this.db.prepare('DELETE FROM jarvis_schedules WHERE schedule_id = ?').run(id)
    )
    return {ok: Number(res?.changes || 0) > 0, deleted: Number(res?.changes || 0) > 0, schedule_id: id}
  }

  async tickSchedules({nowMs = this.nowFn()} = {}) {
    assertButlerNeverResumesRound11OrBacklog()
    const dueRows = this.db.prepare(`
      SELECT * FROM jarvis_schedules
      WHERE status = 'active' AND enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
      ORDER BY next_run_at_ms ASC
      LIMIT 25
    `).all(Math.floor(nowMs))

    const fired = []
    for (const row of dueRows) {
      const sched = this._hydrateScheduleRow(row)
      const firedIso = utcIso(nowMs)
      let summaryText = `准实时定时提醒触发：${sched.title}`
      let runFailed = false

      if (sched.kind === 'harness_prep') {
        const promptText = sched.prep_prompt || `请提前准备以下事项所需材料与简报：${sched.title}`
        if (this.harnessDispatcher && typeof this.harnessDispatcher.dispatchProactivePrep === 'function') {
          try {
            const prepRes = await this.harnessDispatcher.dispatchProactivePrep({
              title: sched.title,
              prompt: promptText,
              preferredHarness: sched.preferred_harness || 'dsh',
              conversationId: sched.conversation_id,
              jarvisLedger: this.jarvisLedger,
              timeoutMs: 30_000
            })
            summaryText = String(prepRes?.summary_markdown || prepRes?.output_markdown || '已完成前置准备').slice(0, 600)
          } catch (err) {
            runFailed = true
            summaryText = `前置准备执行异常：${err?.message || 'unknown error'}`
          }
        } else {
          summaryText = `已生成前置准备清单：${promptText.slice(0, 300)}`
        }
      }

      let nextStatus = 'active'
      let nextRunMs = null
      if (sched.schedule_type === 'once') {
        nextStatus = runFailed ? 'failed' : 'completed'
        nextRunMs = null
      } else if (sched.schedule_type === 'interval') {
        const stepMs = Math.max(1000, Number(sched.interval_seconds || 60) * 1000)
        nextRunMs = Math.floor(nowMs + stepMs)
      } else if (sched.schedule_type === 'cron') {
        nextRunMs = computeNextCronRunMs(sched.cron_expr, nowMs)
      }

      this._runWrite(() => {
        this.db.prepare(`
          UPDATE jarvis_schedules
          SET status = ?,
              next_run_at_ms = ?,
              run_count = run_count + 1,
              last_run_at = ?,
              last_result_summary = ?,
              updated_at = ?
          WHERE schedule_id = ?
        `).run(
          nextStatus,
          nextRunMs,
          firedIso,
          summaryText,
          firedIso,
          sched.schedule_id
        )
      })

      this.emitAlert({
        kind: 'schedule_fired',
        severity: runFailed ? 'warning' : 'info',
        subsystem: 'schedule',
        title: `${sched.kind === 'harness_prep' ? '定时前置准备完成' : '定时提醒'}：${sched.title}`,
        summary: summaryText,
        requiresDecision: false,
        details: {
          schedule_id: sched.schedule_id,
          kind: sched.kind,
          schedule_type: sched.schedule_type
        },
        nowMs
      })

      fired.push(this.getSchedule(sched.schedule_id))
    }

    return {
      checked_at: utcIso(nowMs),
      fired_count: fired.length,
      fired
    }
  }

  async inspectUpcomingCalendar({
    withinHours = 24,
    prepareUpcoming = false,
    nowMs = this.nowFn()
  } = {}) {
    assertButlerNeverResumesRound11OrBacklog()
    const safeHours = Math.max(1, Math.min(168, Number(withinHours) || 24))
    let events = []
    let source = 'none'

    if (this.calendarProvider) {
      const provided = await this.calendarProvider({withinHours: safeHours, nowMs})
      events = Array.isArray(provided) ? provided : (Array.isArray(provided?.events) ? provided.events : [])
      source = 'custom_provider'
    } else if (this.enableMacCalendarOsascript && process.platform === 'darwin') {
      const jxa = `
        function run(argv) {
          var hours = Number(argv[0] || 24);
          var now = new Date();
          var end = new Date(now.getTime() + hours * 3600 * 1000);
          var out = [];
          try {
            var cal = Application('Calendar');
            var cals = cal.calendars();
            for (var i = 0; i < Math.min(cals.length, 6); i++) {
              var evs = cals[i].events.whose({startDate: {_greaterThan: now, _lessThan: end}})();
              for (var j = 0; j < Math.min(evs.length, 10); j++) {
                out.push({
                  id: String(evs[j].uid()),
                  title: String(evs[j].summary() || ''),
                  start_at: evs[j].startDate().toISOString(),
                  location: String(evs[j].location() || '')
                });
              }
            }
          } catch (e) {
            return JSON.stringify({available: false, reason: String(e), events: []});
          }
          return JSON.stringify({available: true, events: out});
        }
      `
      try {
        const {stdout} = await execFileSafe('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa, String(safeHours)], {
          timeoutMs: 2500
        })
        const parsed = parseJsonSafe(stdout.trim(), {available: false, events: []})
        events = Array.isArray(parsed.events) ? parsed.events : []
        source = parsed.available ? 'macos_calendar' : 'macos_calendar_unavailable'
      } catch {
        source = 'macos_calendar_timeout_or_denied'
        events = []
      }
    }

    const normalizedEvents = events.map((ev, idx) => {
      const startMs = ev.start_at ? Date.parse(ev.start_at) : nowMs + 3600_000
      const minutesUntil = Number.isFinite(startMs) ? Math.round((startMs - nowMs) / 60_000) : null
      return {
        id: String(ev.id || `cal-${idx + 1}`),
        title: String(ev.title || '未命名日程').slice(0, 160),
        start_at: Number.isFinite(startMs) ? utcIso(startMs) : null,
        minutes_until: minutesUntil,
        location: ev.location ? String(ev.location).slice(0, 140) : null,
        notes: ev.notes ? String(ev.notes).slice(0, 300) : null,
        prep_prompt: ev.prep_prompt || null
      }
    })

    const preparations = []
    if (prepareUpcoming && normalizedEvents.length > 0) {
      for (const ev of normalizedEvents) {
        if (this._preparedCalendarEventIds.has(ev.id)) continue
        if (ev.minutes_until !== null && ev.minutes_until > safeHours * 60) continue
        this._preparedCalendarEventIds.add(ev.id)
        if (this._preparedCalendarEventIds.size > 512) {
          const oldest = this._preparedCalendarEventIds.values().next().value
          if (oldest !== undefined) this._preparedCalendarEventIds.delete(oldest)
        }

        let prepSummary = `已为即将到来的日程「${ev.title}」生成会前提醒`
        if (this.harnessDispatcher && typeof this.harnessDispatcher.dispatchProactivePrep === 'function') {
          try {
            const res = await this.harnessDispatcher.dispatchProactivePrep({
              title: ev.title,
              prompt: ev.prep_prompt || `主人即将参加日程「${ev.title}」（${ev.start_at || '近期'}），请简明整理前置准备要点。`,
              preferredHarness: 'dsh',
              jarvisLedger: this.jarvisLedger,
              timeoutMs: 25_000
            })
            prepSummary = String(res?.summary_markdown || res?.output_markdown || prepSummary).slice(0, 500)
          } catch {}
        }

        const alert = this.emitAlert({
          kind: 'calendar_prep_ready',
          severity: 'info',
          subsystem: 'calendar',
          title: `日程前置准备就绪：${ev.title}`,
          summary: prepSummary,
          details: {event: ev},
          nowMs
        })
        preparations.push({event_id: ev.id, title: ev.title, summary: prepSummary, alert_id: alert?.alert_id || null})
      }
    }

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      inspected_at: utcIso(nowMs),
      within_hours: safeHours,
      source,
      events: normalizedEvents,
      preparations
    }
  }

  // ===========================================================================
  // Subsystem 4: AssetInventoryButler (本机 + 云盘/订阅/证书 统一资产盘点与到期提醒)
  // ===========================================================================

  _resolveAssetsFilePath() {
    const dir = path.join(this.homeDir, '.jarvis', 'assets')
    return {dir, file: path.join(dir, 'inventory.json')}
  }

  _readRecordedAssetsDisk() {
    const {file} = this._resolveAssetsFilePath()
    try {
      if (!fs.existsSync(file)) return []
      if (fs.lstatSync(file).isSymbolicLink()) return []
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return Array.isArray(parsed?.items) ? parsed.items : []
    } catch {
      return []
    }
  }

  _writeRecordedAssetsDisk(items, nowMs = this.nowFn()) {
    const {file} = this._resolveAssetsFilePath()
    assertPathNotForbiddenSensitive(file)
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
      throw Object.assign(new Error('拒绝写入符号链接资产账本文件'), {status: 403, code: 'ASSET_SYMLINK_FORBIDDEN'})
    }
    return atomicWritePrivateJson(
      file,
      {
        schema_version: '1.0',
        updated_at: utcIso(nowMs),
        items
      },
      {dirMode: 0o700, fileMode: 0o600}
    )
  }

  upsertAsset({
    id = null,
    category = 'subscription',
    name,
    provider = null,
    status = 'active',
    expires_at = null,
    remind_days_before = 7,
    notes = '',
    nowMs = this.nowFn()
  } = {}) {
    const cleanName = String(name || '').trim().slice(0, 120)
    if (!cleanName) {
      throw Object.assign(new Error('资产名称 name 不能为空'), {status: 400, code: 'INVALID_ASSET_NAME'})
    }
    const normCat = String(category || 'subscription').trim().toLowerCase()
    if (!['machine', 'cloud_drive', 'account', 'subscription', 'certificate', 'domain', 'other'].includes(normCat)) {
      throw Object.assign(
        new Error('资产分类 category 必须为 machine | cloud_drive | account | subscription | certificate | domain | other'),
        {status: 400, code: 'INVALID_ASSET_CATEGORY'}
      )
    }

    const combinedText = `${cleanName} ${provider || ''} ${notes || ''}`
    if (scanMemoryForFamilyPrivacy(combinedText, [normCat]).hit) {
      throw Object.assign(new Error('隐私红线拦截（DEC-10）：严禁在资产台账中写入家人私人信息'), {
        status: 403,
        code: 'ASSET_FAMILY_PRIVACY_FORBIDDEN'
      })
    }
    const secretCheck = scanMemoryForSecrets(combinedText)
    if (secretCheck.hit) {
      throw Object.assign(
        new Error(`安全红线拦截：资产台账仅记录元数据与到期时间，严禁存入明文密钥或口令 (${secretCheck.rules.join(', ')})`),
        {status: 400, code: 'ASSET_SECRET_FORBIDDEN'}
      )
    }

    let expiresIso = null
    if (expires_at !== null && expires_at !== undefined && String(expires_at).trim() !== '') {
      const parsed = typeof expires_at === 'number' ? expires_at : Date.parse(String(expires_at).trim())
      if (!Number.isFinite(parsed)) {
        throw Object.assign(new Error('expires_at 不是有效的 ISO 日期'), {status: 400, code: 'INVALID_ASSET_EXPIRES_AT'})
      }
      expiresIso = utcIso(parsed)
    }

    const items = this._readRecordedAssetsDisk()
    const assetId = id ? String(id).trim() : `asset-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    const ts = utcIso(nowMs)
    const entry = {
      id: assetId,
      category: normCat,
      name: cleanName,
      provider: provider ? String(provider).trim().slice(0, 80) : null,
      status: String(status || 'active').trim().slice(0, 32),
      expires_at: expiresIso,
      remind_days_before: Math.max(1, Math.min(90, Math.trunc(Number(remind_days_before) || 7))),
      notes: String(notes || '')
        .replace(/\/(?:Users|home)\/(?!example\/)[A-Za-z0-9._-]+\//g, '~/')
        .trim()
        .slice(0, 300),
      updated_at: ts
    }

    const existingIdx = items.findIndex(x => x.id === assetId)
    if (existingIdx >= 0) {
      entry.created_at = items[existingIdx].created_at || ts
      items[existingIdx] = entry
    } else {
      entry.created_at = ts
      items.push(entry)
    }

    const filePath = this._writeRecordedAssetsDisk(items, nowMs)
    return {
      ok: true,
      asset: entry,
      ledger_file: toTildePath(filePath, this.homeDir)
    }
  }

  deleteAsset(assetId, {nowMs = this.nowFn()} = {}) {
    const id = String(assetId || '').trim()
    if (!id) throw Object.assign(new Error('缺少资产 id'), {status: 400, code: 'INVALID_ASSET_ID'})
    const items = this._readRecordedAssetsDisk()
    const filtered = items.filter(x => x.id !== id)
    const deleted = filtered.length !== items.length
    if (deleted) {
      this._writeRecordedAssetsDisk(filtered, nowMs)
    }
    return {ok: deleted, deleted, id}
  }

  probeLocalMacAssets({nowMs = this.nowFn()} = {}) {
    const cpus = os.cpus() || []
    let diskTotalBytes = null
    let diskFreeBytes = null
    try {
      const st = fs.statfsSync(this.homeDir)
      diskTotalBytes = Number(st.bsize) * Number(st.blocks)
      diskFreeBytes = Number(st.bsize) * Number(st.bavail)
    } catch {}

    const icloudDir = path.join(this.homeDir, 'Library', 'Mobile Documents', 'com~apple~CloudDocs')
    const icloudMounted = fs.existsSync(icloudDir)

    let externalVolumes = []
    try {
      if (fs.existsSync('/Volumes')) {
        externalVolumes = fs.readdirSync('/Volumes')
          .filter(n => !n.startsWith('.'))
          .slice(0, 12)
      }
    } catch {}

    const installedAgentClis = {
      dsh: Boolean(resolveDshExecutable(null, {homeDir: this.homeDir})),
      codex: Boolean(resolveCodexBinary(null, {homeDir: this.homeDir})),
      agy: Boolean(resolveAgyExecutable(null, {homeDir: this.homeDir})),
      opencode: Boolean(resolveOpenCodeBinary(null, {homeDir: this.homeDir})),
      claude: Boolean(resolveClaudeBinary(null, {homeDir: this.homeDir}))
    }

    const codesignDir = path.join(this.homeDir, '.jarvis', 'codesign')
    const sepCodesignPresent = fs.existsSync(codesignDir)

    return {
      probed_at: utcIso(nowMs),
      platform: process.platform,
      arch: process.arch,
      cpu_model: cpus[0]?.model || 'Apple Silicon / Mac',
      cpu_cores: cpus.length,
      ram_total_gib: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
      ram_free_gib: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
      disk_total_gib: diskTotalBytes !== null ? Number((diskTotalBytes / (1024 ** 3)).toFixed(2)) : null,
      disk_free_gib: diskFreeBytes !== null ? Number((diskFreeBytes / (1024 ** 3)).toFixed(2)) : null,
      icloud_drive_available: icloudMounted,
      mounted_volumes: externalVolumes,
      installed_agent_clis: installedAgentClis,
      sep_codesign_initialized: sepCodesignPresent
    }
  }

  getAssetInventory({emitExpiryAlerts = false, nowMs = this.nowFn()} = {}) {
    const {file} = this._resolveAssetsFilePath()
    const rawItems = this._readRecordedAssetsDisk()
    const expiringAssets = []

    const enrichedItems = rawItems.map(item => {
      let daysRemaining = null
      let expiringSoon = false
      let expired = false
      if (item.expires_at) {
        const expMs = Date.parse(item.expires_at)
        if (Number.isFinite(expMs)) {
          daysRemaining = Number(((expMs - nowMs) / 86_400_000).toFixed(2))
          expired = expMs <= nowMs
          expiringSoon = daysRemaining <= Number(item.remind_days_before || 7)
        }
      }
      const enriched = {
        ...item,
        days_remaining: daysRemaining,
        expiring_soon: expiringSoon,
        expired
      }
      if (expiringSoon) {
        expiringAssets.push(enriched)
        if (emitExpiryAlerts) {
          this.emitAlert({
            kind: 'asset_expiring',
            severity: expired ? 'critical' : 'warning',
            subsystem: 'assets',
            title: `${expired ? '资产已到期' : '资产即将到期'}：${item.name}`,
            summary: `${item.name}${item.provider ? ` (${item.provider})` : ''} ${
              expired ? '已过期' : `将在 ${Math.max(0, Math.ceil(daysRemaining))} 天后到期`
            }（到期时间：${item.expires_at}），请及时续期或处理。`,
            details: {asset_id: item.id, category: item.category, expires_at: item.expires_at, days_remaining: daysRemaining},
            dedupKey: `asset_expiring:${item.id}`,
            nowMs
          })
        }
      }
      return enriched
    })

    const useCachedMac = this._liveMacAssetsCache.value && (nowMs - this._liveMacAssetsCache.at) < 60_000
    const liveMac = useCachedMac ? this._liveMacAssetsCache.value : this.probeLocalMacAssets({nowMs})
    if (!useCachedMac) {
      this._liveMacAssetsCache = {at: nowMs, value: liveMac}
    }
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      ledger_file: toTildePath(file, this.homeDir),
      live_mac: liveMac,
      recorded_assets: enrichedItems,
      expiring_assets: expiringAssets
    }
  }

  // ===========================================================================
  // Unified Butler Daemon Tick & Status Snapshot
  // ===========================================================================

  async tick({nowMs = this.nowFn()} = {}) {
    if (this._closed || this._tickInFlight) {
      return {skipped: true}
    }
    const holdState = this.getDispatchHoldState()
    assertButlerNeverResumesRound11OrBacklog({}, {holdPolicy: holdState})
    this._tickInFlight = true
    try {
      const hygiene = this.maintainAlertAndConfirmationHygiene({nowMs})
      const watchdog = await this.tickWatchdog({nowMs})
      const schedules = await this.tickSchedules({nowMs})
      const quotas = this.evaluateQuotas({nowMs, emitAlerts: true})
      const assets = this.getAssetInventory({emitExpiryAlerts: true, nowMs})
      const harvesterTriggered = Boolean(this.harvester?.maybeRunScheduledTick?.({quotaEval: quotas, nowMs}))
      this._lastTickAt = utcIso(nowMs)
      return {
        ok: true,
        ticked_at: this._lastTickAt,
        round11_backlog_hold: holdState,
        hygiene,
        harvester_triggered: harvesterTriggered,
        watchdog_checked: watchdog.total_services,
        schedules_fired: schedules.fired_count,
        low_quota_count: quotas.low_pools.length,
        expiring_idle_quota_count: quotas.expiring_idle_pools.length,
        expiring_assets_count: assets.expiring_assets.length
      }
    } finally {
      this._tickInFlight = false
    }
  }

  async getStatus({nowMs = this.nowFn(), refreshHarnesses = false} = {}) {
    const holdState = this.getDispatchHoldState()
    assertButlerNeverResumesRound11OrBacklog({}, {holdPolicy: holdState})
    const services = this.listWatchdogServices()
    const activeSchedules = this.listSchedules({status: 'active', limit: 20})
    const pendingDecisions = this.listDecisions({status: 'pending', limit: 20})
    const unackedAlerts = this.listAlerts({unacknowledgedOnly: true, limit: 20})
    const quotas = this.evaluateQuotas({nowMs, emitAlerts: false})
    const assets = this.getAssetInventory({emitExpiryAlerts: false, nowMs})

    let subordinateHarnesses = []
    if (this.harnessDispatcher && typeof this.harnessDispatcher.getSubordinateHarnessesStatus === 'function') {
      try {
        subordinateHarnesses = await this.harnessDispatcher.getSubordinateHarnessesStatus({refresh: refreshHarnesses})
      } catch {}
    }

    const rememberedDirectories = this.memoryStore && typeof this.memoryStore.getPreferences === 'function'
      ? this.memoryStore.getPreferences({homeDir: this.homeDir, nowMs}).directories
      : {}

    const activeGrantsCount = this.jarvisLedger && typeof this.jarvisLedger.listPermissionGrants === 'function'
      ? this.jarvisLedger.listPermissionGrants({nowMs, includeExpired: false}).length
      : 0

    const alertTiers = {
      urgent: unackedAlerts.filter(a => a.tier === 'urgent').length,
      important: unackedAlerts.filter(a => a.tier === 'important').length,
      info: unackedAlerts.filter(a => a.tier === 'info').length
    }

    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      daemon_running: Boolean(this._timer),
      tick_interval_ms: this.tickIntervalMs,
      last_tick_at: this._lastTickAt,
      round11_backlog_hold: holdState,
      subordinate_harnesses: subordinateHarnesses,
      watchdog: {
        total: services.length,
        healthy: services.filter(s => s.status === 'healthy').length,
        escalated: services.filter(s => s.status === 'escalated').length,
        services
      },
      quotas: {
        quota_alerts: quotas.quota_alerts,
        tightest_remaining_pct: quotas.tightest_remaining_pct,
        low_pools: quotas.low_pools,
        expiring_idle_pools: quotas.expiring_idle_pools,
        recommendations: quotas.recommendations
      },
      quota_alerts: quotas.quota_alerts,
      schedules: {
        active_count: activeSchedules.length,
        next_due: activeSchedules[0] || null,
        items: activeSchedules
      },
      assets: {
        live_mac: assets.live_mac,
        recorded_count: assets.recorded_assets.length,
        expiring_count: assets.expiring_assets.length,
        expiring_assets: assets.expiring_assets
      },
      permissions: {
        active_grants_count: activeGrantsCount
      },
      remembered_directories: rememberedDirectories,
      alert_tiers: alertTiers,
      push_channels: {
        primary: 'mac_floating_panel_and_notification',
        ws_broadcast: Boolean(this.onBroadcastAlert),
        external_push_wired: Boolean(this.onExternalPush),
        ...(this.pushChannelsMeta || {}),
        recent_deliveries: this._pushDeliveryLog.slice(0, 10)
      },
      pending_decisions_count: pendingDecisions.length,
      pending_decisions: pendingDecisions,
      unacknowledged_alerts_count: unackedAlerts.length,
      actionable_alerts_count: alertTiers.urgent + alertTiers.important,
      recent_alerts: unackedAlerts
    }
  }
}
