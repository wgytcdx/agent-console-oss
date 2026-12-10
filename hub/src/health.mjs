import net from 'node:net'
import fs from 'node:fs/promises'
import {cli, localTail, now} from './config.mjs'
import {agyBinary} from './adapters/agy.mjs'
import {dotAvailable} from './adapters/dot.mjs'

export const DEFAULT_HEALTH_AGENTS = ['alice', 'whale', 'codex', 'dot', 'gemini', 'claude', 'grok', 'cloudbase-image']
export const DEFAULT_HEALTH_REFRESH_INTERVAL_MS = 15_000

function probeTcp(host, port, timeout = 500) {
  return new Promise(resolve => {
    const s = net.connect({host, port, timeout})
    let settled = false
    const done = (ok, code) => {
      if (settled) return
      settled = true
      s.destroy()
      resolve({ok, code})
    }
    s.once('connect', () => done(true, 'ok'))
    s.once('timeout', () => done(false, 'timeout'))
    s.once('error', err => {
      const c = err?.code
      if (c === 'ECONNREFUSED') return done(false, 'connection_refused')
      if (c === 'ETIMEDOUT') return done(false, 'timeout')
      return done(false, c ? `tcp_${String(c).toLowerCase()}` : 'unreachable')
    })
  })
}

function probeFailureLabel(code) {
  if (code === 'connection_refused') return '端口未监听（连接被拒绝，服务未启动）'
  if (code === 'timeout') return '探活连接超时'
  if (code === 'not_configured') return '未配置或本机未接入'
  if (code === 'binary_missing') return '可执行文件缺失或无执行权限'
  if (code === 'http_unreachable') return 'HTTP 健康探活失败或未启动'
  return '服务未启动或当前不可达'
}

export function buildComponentDetails(components = {}, opts = {}) {
  const meta = components && typeof components === 'object' && components._probeMeta ? components._probeMeta : {}
  const port = opts.port ?? meta.port ?? 42861
  const tailIP = opts.tailIP ?? meta.tailIP ?? ''
  const cloudbasePort = opts.cloudbasePort ?? meta.cloudbasePort ?? 8788
  const canvasPort = opts.canvasPort ?? meta.canvasPort ?? 3000
  const codes = meta.codes || {}
  const componentSince = opts.componentSince && typeof opts.componentSince === 'object' ? opts.componentSince : (meta.since || {})

  const details = {}
  const degradations = []

  const register = (name, ok, spec) => {
    const isOk = Boolean(ok)
    const optional = spec.optional !== false
    const since = !isOk && typeof componentSince[name] === 'string' && componentSince[name] ? componentSince[name] : null
    const entry = {
      ok: isOk,
      status: isOk ? 'ok' : (optional ? 'degraded' : 'unavailable'),
      optional,
      severity: isOk ? 'none' : (spec.severity || (optional ? 'info' : 'critical')),
      target: spec.target,
      reason_code: isOk ? 'ok' : (spec.reason_code || 'service_not_running'),
      reason: isOk ? spec.okReason : spec.failReason,
      impact: isOk ? '无影响，功能完整可用' : spec.impact,
      degradation: isOk ? '无降级，组件运行正常' : spec.degradation,
      action: isOk ? '无需操作' : spec.action,
      ...(since ? {since} : {})
    }
    details[name] = entry
    if (!isOk) {
      degradations.push({component: name, ...entry})
    }
  }

  register('hub', components.hub !== false, {
    optional: false,
    severity: 'critical',
    target: `127.0.0.1:${port}`,
    okReason: `Hub 控制面正在 127.0.0.1:${port} 正常响应`,
    failReason: 'Hub 服务不可用',
    impact: '控制面 API 与任务调度不可用',
    degradation: '核心服务无自动降级',
    action: '检查 Hub 进程与日志并重启服务'
  })

  if (Object.hasOwn(components, 'magpie')) {
    const code = codes.magpie || 'http_unreachable'
    register('magpie', components.magpie, {
      optional: false,
      severity: 'critical',
      target: 'http://127.0.0.1:3425/v1/models',
      reason_code: code,
      okReason: '本机 Magpie 网关（127.0.0.1:3425）响应正常',
      failReason: `本机 Magpie 网关（127.0.0.1:3425）${probeFailureLabel(code)}`,
      impact: '短期受限 Key 签发、Magpie 实时额度同步与依赖 Magpie 门禁的路由派发将受限',
      degradation: '依赖 Magpie 门禁的任务将暂留队列；已配置直连或本机 CLI 降级（local / magpie-fallback-local）的执行器仍可按策略运行',
      action: '启动或重启本机 Magpie（127.0.0.1:3425），随后调用 GET /health?fresh=1 复核'
    })
  }

  if (Object.hasOwn(components, 'whale')) {
    const code = codes.whale || 'connection_refused'
    register('whale', components.whale, {
      optional: true,
      severity: 'info',
      target: '127.0.0.1:51585',
      reason_code: code,
      okReason: '本机 Whale 辅助桥接（127.0.0.1:51585）监听正常',
      failReason: `本机 Whale 辅助端口（127.0.0.1:51585）${probeFailureLabel(code)}`,
      impact: '仅影响旧版 Whale 本地端口桥接；DSH 通过 Magpie 免费池与直连路由执行任务不受影响',
      degradation: '已自动降级忽略本地 51585 桥接，DSH 任务继续由 Magpie 网关/直连通道承载',
      action: '如未使用旧版 Whale 本地服务可安全忽略；如需启用请启动 51585 服务后复核'
    })
  }

  if (Object.hasOwn(components, 'codex')) {
    const code = codes.codex || 'binary_missing'
    register('codex', components.codex, {
      optional: true,
      severity: 'warning',
      target: cli,
      reason_code: code,
      okReason: '本机 Codex CLI 可执行文件就绪',
      failReason: `本机 Codex CLI（${cli}）${probeFailureLabel(code)}`,
      impact: 'Mac 节点上的 Codex 研发与只读二审（codex / codex-plan / codex-review）无法派发',
      degradation: '已降级禁用本机 Codex 派发，其余执行器（DSH / Gemini / Claude 等）不受影响',
      action: '安装 Codex CLI 或检查 hub/config.json 中的 CLI 路径权限后复核'
    })
  }

  if (Object.hasOwn(components, 'dot')) {
    const code = codes.dot || 'binary_missing'
    register('dot', components.dot, {
      optional: true,
      severity: 'info',
      target: '~/.codex (dot local)',
      reason_code: code,
      okReason: '本机全权 Codex（dot）环境可用',
      failReason: `本机全权 Codex（dot）${probeFailureLabel(code)}`,
      impact: '仅影响 assignee=dot 的本机全权编排任务；其他执行器不受影响',
      degradation: '已标记 dot_dispatch=cli_missing，不会向 dot 派发任务',
      action: '如不使用 dot 可忽略；如需使用请确认本机 Codex CLI 与 ~/.codex 就绪'
    })
  }

  if (Object.hasOwn(components, 'agy')) {
    const code = codes.agy || 'binary_missing'
    register('agy', components.agy, {
      optional: true,
      severity: 'warning',
      target: agyBinary,
      reason_code: code,
      okReason: '本机 Antigravity CLI（agy）可执行文件就绪',
      failReason: `本机 Antigravity CLI（${agyBinary}）${probeFailureLabel(code)}`,
      impact: 'Mac 节点上的 Gemini / Claude（agy）任务无法派发',
      degradation: 'agy 相关任务将拦截在已分派态等待处理，其他执行器（DSH / Codex 等）不受影响',
      action: '安装并登录 agy CLI，随后调用 GET /health?fresh=1 复核'
    })
  }

  if (Object.hasOwn(components, 'tailscale')) {
    const code = codes.tailscale || (tailIP ? 'unreachable' : 'not_configured')
    register('tailscale', components.tailscale, {
      optional: true,
      severity: 'info',
      target: tailIP ? `${tailIP}:${port}` : 'tailscale (unconfigured)',
      reason_code: code,
      okReason: `Tailscale 尾网地址（${tailIP}:${port}）可达`,
      failReason: tailIP
        ? `Tailscale 尾网地址（${tailIP}:${port}）${probeFailureLabel(code)}`
        : '未配置 Tailscale IP 或本机未接入 Tailscale 尾网',
      impact: '仅影响 Android 尾网客户端远程接入与 Win 尾网节点通信；Mac 本机回环（127.0.0.1）完全正常',
      degradation: '已降级为本机回环模式；Win 节点任务将留在待节点就绪队列等待尾网恢复',
      action: '仅本机使用时可安全忽略；如需手机或 Win 节点互联，请启动 Tailscale 并核对 tailscaleIp 配置'
    })
  }

  if (Object.hasOwn(components, 'cloudbase')) {
    const code = codes.cloudbase || 'connection_refused'
    register('cloudbase', components.cloudbase, {
      optional: true,
      severity: 'info',
      target: `127.0.0.1:${cloudbasePort}`,
      reason_code: code,
      okReason: `本机 CloudBase 混元生图桥（127.0.0.1:${cloudbasePort}）监听正常`,
      failReason: `本机 CloudBase 混元生图桥（127.0.0.1:${cloudbasePort}）${probeFailureLabel(code)}`,
      impact: '仅影响混元主力生图（cloudbase-image）与视觉评图第一顺位；代码、调研与对话任务不受影响',
      degradation: '生图可切换至其他可用通道（如百炼/远端协同），视觉评图自动回退至二/三顺位模型',
      action: `如暂不生图可安全忽略；如需使用混元生图，启动 127.0.0.1:${cloudbasePort} 桥接服务后复核`
    })
  }

  if (Object.hasOwn(components, 'infinite_canvas')) {
    const code = codes.infinite_canvas || 'connection_refused'
    register('infinite_canvas', components.infinite_canvas, {
      optional: true,
      severity: 'info',
      target: `127.0.0.1:${canvasPort}`,
      reason_code: code,
      okReason: `本机 Infinite Canvas 无限画布服务（127.0.0.1:${canvasPort}）监听正常`,
      failReason: `未检测到本机 Infinite Canvas 无限画布服务监听 127.0.0.1:${canvasPort}（${probeFailureLabel(code)}）`,
      impact: '仅影响「媒体一键交接至无限画布（canvas-handoff）」功能；Hub 核心任务调度、对话、执行、验收与媒体归档均完全不受影响',
      degradation: '已自动降级为可选伴随服务离线态：任务产出与媒体文件仍在 Hub 工作区及媒体归档目录正常留存，可直接在 Hub 预览或下载，无需依赖无限画布',
      action: `如无需使用无限画布可安全忽略；如需启用，启动本机 Infinite Canvas 服务（监听 127.0.0.1:${canvasPort}）后调用 GET /health?fresh=1 复核`
    })
  }

  // 兜底保留任何未知扩展组件，避免裸 false 无解释
  for (const [k, v] of Object.entries(components || {})) {
    if (Object.hasOwn(details, k)) continue
    register(k, v, {
      optional: true,
      severity: 'info',
      target: k,
      reason_code: 'service_not_running',
      okReason: `组件 ${k} 探活正常`,
      failReason: `组件 ${k} 当前探活未通过`,
      impact: `依赖 ${k} 的扩展功能暂不可用，不影响 Hub 核心任务流`,
      degradation: `已降级标记 ${k} 为离线态`,
      action: `检查组件 ${k} 运行状态后调用 GET /health?fresh=1 复核`
    })
  }

  return {details, degradations}
}

export async function probeComponents(port, tailIP, {cloudbasePort = 8788, canvasPort = 3000} = {}) {
  const tail = Boolean(localTail(tailIP))
  const dot = dotAvailable()
  const [whaleRes, magpieRes, codexRes, agyRes, tailscaleRes, cloudbaseRes, canvasRes] = await Promise.all([
    probeTcp('127.0.0.1', 51585, 450),
    fetch('http://127.0.0.1:3425/v1/models', {signal: AbortSignal.timeout(800), redirect: 'error'})
      .then(async r => {
        await r.body?.cancel()
        const ok = r.ok || r.status === 401 || r.status === 403
        return {ok, code: ok ? 'ok' : `http_${r.status}`}
      })
      .catch(err => ({ok: false, code: err?.name === 'TimeoutError' ? 'timeout' : 'http_unreachable'})),
    fs.access(cli, fs.constants.X_OK).then(() => ({ok: true, code: 'ok'}), () => ({ok: false, code: 'binary_missing'})),
    fs.access(agyBinary, fs.constants.X_OK).then(() => ({ok: true, code: 'ok'}), () => ({ok: false, code: 'binary_missing'})),
    tail
      ? probeTcp(tailIP, port, 700)
      : Promise.resolve({ok: false, code: 'not_configured'}),
    probeTcp('127.0.0.1', cloudbasePort, 450),
    probeTcp('127.0.0.1', canvasPort, 350)
  ])
  const out = {
    hub: true,
    whale: whaleRes.ok,
    magpie: magpieRes.ok,
    codex: codexRes.ok,
    dot,
    agy: agyRes.ok,
    tailscale: tailscaleRes.ok,
    cloudbase: cloudbaseRes.ok,
    infinite_canvas: canvasRes.ok
  }
  Object.defineProperty(out, '_probeMeta', {
    value: {
      port,
      tailIP,
      cloudbasePort,
      canvasPort,
      codes: {
        whale: whaleRes.code,
        magpie: magpieRes.code,
        codex: codexRes.code,
        dot: dot ? 'ok' : 'binary_missing',
        agy: agyRes.code,
        tailscale: tailscaleRes.code,
        cloudbase: cloudbaseRes.code,
        infinite_canvas: canvasRes.code
      }
    },
    enumerable: false
  })
  return out
}

export function summarizeHealthTruth({degradations = [], taskWatchdog = null} = {}) {
  const requiredDown = degradations.filter(d => !d.optional)
  const optionalDown = degradations.filter(d => d.optional)
  const stalledRunning = Number(taskWatchdog?.stalled_running) || 0
  const stalledAssigned = Number(taskWatchdog?.stalled_assigned) || 0

  let health_status = 'ok'
  if (requiredDown.length > 0 || stalledRunning > 0) {
    health_status = 'critical'
  } else if (stalledAssigned > 0 || optionalDown.length > 0) {
    health_status = 'degraded'
  }

  const parts = []
  if (stalledRunning > 0) parts.push(`${stalledRunning} 个执行中任务疑似卡死`)
  if (stalledAssigned > 0) parts.push(`${stalledAssigned} 个已分派任务长期停滞`)
  if (requiredDown.length > 0) {
    parts.push(`核心组件异常：${requiredDown.map(d => d.component).join('、')}`)
  }
  if (optionalDown.length > 0) {
    parts.push(`可选组件离线已降级：${optionalDown.map(d => d.component).join('、')}`)
  }

  const health_summary = parts.length > 0
    ? parts.join('；')
    : '所有核心与可选组件运行正常，无停滞任务'

  return {health_status, health_summary}
}

export function formatHealthSnapshot(components, busyAgents = [], {
  extraAgents = [],
  port,
  tailIP,
  cloudbasePort,
  canvasPort,
  taskWatchdog = null,
  componentSince = null
} = {}) {
  const allAgents = extraAgents.length ? [...new Set([...DEFAULT_HEALTH_AGENTS, ...extraAgents])] : DEFAULT_HEALTH_AGENTS
  const {details: component_details, degradations} = buildComponentDetails(components, {
    port,
    tailIP,
    cloudbasePort,
    canvasPort,
    componentSince
  })
  const {health_status, health_summary} = summarizeHealthTruth({degradations, taskWatchdog})
  return {
    ts: now(),
    health_status,
    health_summary,
    components: {...components},
    component_details,
    degradations,
    agents: Object.fromEntries(allAgents.map(a => [a, busyAgents.includes(a) ? '忙' : '空闲'])),
    ...(taskWatchdog ? {task_watchdog: taskWatchdog} : {})
  }
}

export async function health(port, busyAgents = [], tailIP = '', {cloudbasePort = 8788, canvasPort = 3000, extraAgents = [], taskWatchdog = null} = {}) {
  const components = await probeComponents(port, tailIP, {cloudbasePort, canvasPort})
  return formatHealthSnapshot(components, busyAgents, {extraAgents, port, tailIP, cloudbasePort, canvasPort, taskWatchdog})
}

export class HealthMonitor {
  constructor({
    port,
    tailIP = '',
    cloudbasePort = 8788,
    canvasPort = 3000,
    intervalMs = DEFAULT_HEALTH_REFRESH_INTERVAL_MS,
    probeFn = null
  } = {}) {
    this._port = port
    this._tailIP = tailIP
    this._cloudbasePort = cloudbasePort
    this._canvasPort = canvasPort
    this.intervalMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_HEALTH_REFRESH_INTERVAL_MS
    this._probeFn = typeof probeFn === 'function' ? probeFn : probeComponents
    this._components = null
    this._componentSince = new Map()
    this._updatedAt = 0
    this._inflight = null
    this._timer = null
    this._stopped = false
  }

  _resolveOpts() {
    const val = v => (typeof v === 'function' ? v() : v)
    return {
      port: val(this._port),
      tailIP: val(this._tailIP) || '',
      cloudbasePort: val(this._cloudbasePort) ?? 8788,
      canvasPort: val(this._canvasPort) ?? 3000
    }
  }

  start() {
    this._stopped = false
    if (!this._inflight) {
      void this.refresh().catch(() => {})
    }
    if (!this._timer) {
      this._timer = setInterval(() => {
        if (this._stopped) return
        void this.refresh().catch(() => {})
      }, this.intervalMs)
      this._timer.unref?.()
    }
    return this
  }

  stop() {
    this._stopped = true
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }

  refresh() {
    if (this._inflight) return this._inflight
    const {port, tailIP, cloudbasePort, canvasPort} = this._resolveOpts()
    const run = Promise.resolve()
      .then(() => this._probeFn(port, tailIP, {cloudbasePort, canvasPort}))
      .then(components => {
        this._components = components
        this._updatedAt = Date.now()
        const observedIso = new Date(this._updatedAt).toISOString()
        for (const [k, v] of Object.entries(components || {})) {
          if (!v) {
            if (!this._componentSince.has(k)) this._componentSince.set(k, observedIso)
          } else {
            this._componentSince.delete(k)
          }
        }
        return components
      })
      .finally(() => {
        if (this._inflight === run) this._inflight = null
      })
    this._inflight = run
    return run
  }

  async getComponents({fresh = false} = {}) {
    if (fresh) return await this.refresh()
    if (this._components) return this._components
    return await this.refresh()
  }

  async snapshot(busyAgents = [], {fresh = false, extraAgents = [], taskWatchdog = null} = {}) {
    const components = await this.getComponents({fresh})
    const opts = this._resolveOpts()
    return formatHealthSnapshot(components, busyAgents, {
      extraAgents,
      port: opts.port,
      tailIP: opts.tailIP,
      cloudbasePort: opts.cloudbasePort,
      canvasPort: opts.canvasPort,
      taskWatchdog,
      componentSince: Object.fromEntries(this._componentSince)
    })
  }

  isWarm() {
    return Boolean(this._components)
  }

  updatedAt() {
    return this._updatedAt
  }
}

export function createHealthMonitor(options = {}) {
  return new HealthMonitor(options)
}
