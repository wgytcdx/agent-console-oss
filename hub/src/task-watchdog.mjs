import {hasPendingGateQuestion} from './gate-question.mjs'

/**
 * 卡死任务看门狗默认阈值（秒）与第一性原理理由。
 * 所有阈值均可通过 quota-policy.mjs 中的 `watchdog` 配置项覆盖，
 * 单任务亦可通过 `spec.watchdog_threshold_seconds` 显式覆写。
 */
export const DEFAULT_WATCHDOG_THRESHOLDS = Object.freeze({
  // 执行中（常规本地/远端同步执行器）：对齐 task-budget.mjs 最大单轮 idleTimeoutMs (30m)。
  // 正常运行中的长任务会持续产生日志/进度/心跳续命，不会触发；超过 30m 零活动视为疑似卡死。
  runningStaleSeconds: 30 * 60,

  // 执行中 · 预留未启动 (run.state === 'reserved')：正常 <45s 切入 launched，超过 5m 属于派发卡滞。
  reservedStaleSeconds: 5 * 60,

  // 执行中 · 异步外部协同（alice 飞书回执 / mcp-worker / webhook）：无高频本地日志流，给予 2h 静默窗口。
  asyncRunningStaleSeconds: 2 * 60 * 60,

  // 执行中 · 孤儿态（无活跃本地进程、无在线 Win 活跃记录且无有效心跳）：10m 足以区分重启过渡与僵尸任务。
  orphanRunningStaleSeconds: 10 * 60,

  // 已分派（未暂停）：常规排队与短窗保护重置通常在 5h 内，超过 6h 仍停在已分派无推进即提示停滞积压。
  assignedStaleSeconds: 6 * 60 * 60,

  // 心跳续命有效窗口：收到显式心跳/进度的任务，在距上次心跳未超过此窗口前绝不因总运行时间长而误报。
  heartbeatGraceSeconds: 30 * 60
})

export const WATCHDOG_THRESHOLD_RATIONALE = Object.freeze({
  runningStaleSeconds: '对齐执行器最大单轮静默预算（30 分钟）；有心跳/日志/进度续命的长任务不触发，仅在连续无活动超期时标记',
  reservedStaleSeconds: '派发预留态（reserved）正常在数十秒内转入 launched，超过 5 分钟未启动即视为派发卡滞',
  asyncRunningStaleSeconds: '异步外部协同（alice/mcp-worker/webhook）无本地流式日志，给予 2 小时等待窗口避免误报',
  orphanRunningStaleSeconds: '执行中但既无本机活跃进程也无远端活跃上报与心跳续命时，10 分钟后标记疑似孤儿卡死',
  assignedStaleSeconds: '已分派（未暂停）超过 6 小时无推进（覆盖常规 5 小时额度短窗周期）即暴露为停滞积压',
  heartbeatGraceSeconds: '心跳续命保护窗（30 分钟）：只要在窗口内收到心跳或进度回调，长耗时任务绝不误报卡死'
})

const ASYNC_ASSIGNEES = new Set(['alice'])
const MAX_THRESHOLD_SECONDS = 365 * 24 * 3600

function clampSeconds(val, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(MAX_THRESHOLD_SECONDS, Math.round(n)))
}

export function resolveWatchdogThresholds(policyWatchdog = null) {
  const src = policyWatchdog && typeof policyWatchdog === 'object' ? policyWatchdog : {}
  const running = clampSeconds(src.runningStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.runningStaleSeconds)
  const defaultOrphan = Math.min(running, DEFAULT_WATCHDOG_THRESHOLDS.orphanRunningStaleSeconds)
  return {
    runningStaleSeconds: running,
    reservedStaleSeconds: clampSeconds(src.reservedStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.reservedStaleSeconds),
    asyncRunningStaleSeconds: clampSeconds(src.asyncRunningStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.asyncRunningStaleSeconds),
    orphanRunningStaleSeconds: clampSeconds(src.orphanRunningStaleSeconds, defaultOrphan),
    assignedStaleSeconds: clampSeconds(src.assignedStaleSeconds, DEFAULT_WATCHDOG_THRESHOLDS.assignedStaleSeconds),
    heartbeatGraceSeconds: clampSeconds(src.heartbeatGraceSeconds, running)
  }
}

function parseIsoMs(value) {
  if (!value || typeof value !== 'string') return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

export function formatStalledDuration(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0))
  if (sec < 60) return `${sec}秒`
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins}分钟`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) return remMins > 0 ? `${hours}小时${remMins}分钟` : `${hours}小时`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}天${remHours}小时` : `${days}天`
}

function pickLatestCandidate(candidates) {
  let best = null
  for (const c of candidates) {
    if (!c) continue
    const ms = typeof c.ms === 'number' && Number.isFinite(c.ms) && c.ms > 0 ? c.ms : parseIsoMs(c.ts)
    if (!ms) continue
    if (!best || ms > best.ms) {
      best = {
        ms,
        ts: c.ts && parseIsoMs(c.ts) === ms ? c.ts : new Date(ms).toISOString(),
        source: c.source || 'task_update'
      }
    }
  }
  return best
}

function isAsyncExecutor(task, isCustomAsync = false) {
  if (isCustomAsync) return true
  if (ASYNC_ASSIGNEES.has(task?.assignee)) return true
  return false
}

/**
 * 评估单个任务的卡死看门狗状态（纯只读计算，绝不修改数据库、不删除、不重跑任务）。
 *
 * @param {object} task - 任务记录
 * @param {object} ctx - 上下文信号
 * @returns {object} watchdog 结构化诊断对象
 */
export function evaluateTaskWatchdog(task, ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' && Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now()
  const thresholds = resolveWatchdogThresholds(ctx.thresholds || ctx.policy?.watchdog)
  const status = task?.status || '待拆解'

  const memHb = ctx.memoryHeartbeat || null
  const specHbTs = typeof task?.spec?.last_heartbeat_at === 'string' ? task.spec.last_heartbeat_at : null
  const specHbMs = parseIsoMs(specHbTs)
  const memHbMs = memHb ? (typeof memHb.ms === 'number' ? memHb.ms : parseIsoMs(memHb.ts)) : 0
  const remoteProgressMs = parseIsoMs(ctx.remoteLastProgressAt)
  const winNodeHbMs = ctx.winNodeActiveForTask ? parseIsoMs(ctx.winNodeLastHeartbeatAt) : 0

  const latestHeartbeat = pickLatestCandidate([
    memHbMs ? {ms: memHbMs, ts: memHb.ts || new Date(memHbMs).toISOString(), source: memHb.source || 'heartbeat'} : null,
    specHbMs ? {ms: specHbMs, ts: specHbTs, source: 'heartbeat'} : null,
    remoteProgressMs ? {ms: remoteProgressMs, ts: ctx.remoteLastProgressAt, source: 'progress'} : null,
    winNodeHbMs ? {ms: winNodeHbMs, ts: ctx.winNodeLastHeartbeatAt, source: 'node_heartbeat'} : null
  ])

  const heartbeatAt = latestHeartbeat?.ts || null
  const heartbeatMs = latestHeartbeat?.ms || 0

  // 非「执行中 / 已分派」状态（待拆解 / 待验收 / 已通过 / 已打回）不纳入执行卡死告警
  if (status !== '执行中' && status !== '已分派') {
    const baseActivity = pickLatestCandidate([
      latestHeartbeat,
      {ts: ctx.latestEventAt, source: 'event'},
      {ts: task?.updated_at, source: 'task_update'},
      {ts: task?.created_at, source: 'created'}
    ])
    return {
      state: 'not_applicable',
      stalled: false,
      severity: 'none',
      task_status: status,
      stuck_at: null,
      reason_code: 'not_applicable',
      reason: `任务当前为「${status}」，不在执行中/已分派看门狗监控范围内`,
      last_activity_at: baseActivity?.ts || null,
      last_activity_source: baseActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: false,
      idle_seconds: baseActivity ? Math.max(0, Math.floor((nowMs - baseActivity.ms) / 1000)) : null,
      stalled_seconds: 0,
      threshold_seconds: null,
      suggested_action: null
    }
  }

  // 收集全部合法活动信号（最后活动时间 = 所有有效活动来源中的最新时间戳）
  const run = ctx.run || null
  const logMtimeMs = typeof ctx.logMtimeMs === 'number' && Number.isFinite(ctx.logMtimeMs) && ctx.logMtimeMs > 0
    ? ctx.logMtimeMs
    : 0
  const childActivityMs = parseIsoMs(ctx.latestChildActivityAt)

  const activityCandidates = [
    latestHeartbeat,
    logMtimeMs ? {ms: logMtimeMs, source: 'log'} : null,
    run?.updated_at ? {ts: run.updated_at, source: 'run_update'} : null,
    run?.launched_at ? {ts: run.launched_at, source: 'run_launched'} : null,
    run?.reserved_at ? {ts: run.reserved_at, source: 'run_reserved'} : null,
    ctx.latestEventAt ? {ts: ctx.latestEventAt, source: 'event'} : null,
    task?.updated_at ? {ts: task.updated_at, source: 'task_update'} : null,
    task?.created_at ? {ts: task.created_at, source: 'created'} : null
  ]
  if (status === '执行中' && !task.run_id && childActivityMs > 0) {
    activityCandidates.push({ms: childActivityMs, ts: ctx.latestChildActivityAt, source: 'child_activity'})
  }

  const lastActivity = pickLatestCandidate(activityCandidates)
  const lastActivityMs = lastActivity?.ms || 0
  const idleSeconds = lastActivityMs > 0 ? Math.max(0, Math.floor((nowMs - lastActivityMs) / 1000)) : 0

  // 单任务显式覆写阈值（若有）
  const taskOverrideRaw = task?.spec?.watchdog_threshold_seconds
  const taskOverrideSeconds = Number.isFinite(Number(taskOverrideRaw)) && Number(taskOverrideRaw) > 0
    ? clampSeconds(taskOverrideRaw, thresholds.runningStaleSeconds)
    : null

  // 误报防护 1：手动暂停任务绝不误报卡死
  if (task.paused_at) {
    return {
      state: 'paused',
      stalled: false,
      severity: 'none',
      task_status: status,
      stuck_at: null,
      reason_code: 'paused',
      reason: '任务已手动暂停，看门狗免告警',
      last_activity_at: lastActivity?.ts || null,
      last_activity_source: lastActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: false,
      idle_seconds: idleSeconds,
      stalled_seconds: 0,
      threshold_seconds: null,
      suggested_action: null
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 分支 A：执行中（running）
  // ─────────────────────────────────────────────────────────────────────────
  if (status === '执行中') {
    const children = Array.isArray(ctx.children) ? ctx.children : []
    const hasLocalJob = Boolean(ctx.hasLocalJob)
    const isWin = (task.execution_node || 'mac') === 'win'
    const isAsync = isAsyncExecutor(task, Boolean(ctx.isCustomAsync))
    const hasRemoteActive = Boolean(ctx.winNodeActiveForTask)

    // A1. 无 run_id 的执行中任务（拆单/扇出父任务或孤儿态）
    if (!task.run_id) {
      const pendingKids = children.filter(c => c.status !== '已通过')
      // 若子任务全部手动暂停，视为受控暂停而非卡死
      if (children.length > 0 && pendingKids.length > 0 && pendingKids.every(c => c.status === '已分派' && c.paused_at)) {
        return {
          state: 'paused',
          stalled: false,
          severity: 'none',
          task_status: status,
          stuck_at: null,
          reason_code: 'parent_children_paused',
          reason: '父任务下所有待办子任务均已手动暂停，看门狗免告警',
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: false,
          idle_seconds: idleSeconds,
          stalled_seconds: 0,
          threshold_seconds: null,
          suggested_action: null
        }
      }

      // 情况 A1a：既无 run_id 也无任何子任务 -> 孤儿执行中任务
      if (children.length === 0) {
        const threshold = taskOverrideSeconds ?? thresholds.orphanRunningStaleSeconds
        const heartbeatAlive = heartbeatMs > 0 && (nowMs - heartbeatMs) < Math.max(threshold, thresholds.heartbeatGraceSeconds) * 1000
        if (heartbeatAlive || idleSeconds < threshold) {
          return {
            state: 'healthy',
            stalled: false,
            severity: 'none',
            task_status: status,
            stuck_at: null,
            reason_code: heartbeatAlive ? 'heartbeat_alive' : 'ok',
            reason: heartbeatAlive ? '近期收到有效心跳续命，任务仍在活动窗口内' : '任务处于正常活动窗口内',
            last_activity_at: lastActivity?.ts || null,
            last_activity_source: lastActivity?.source || null,
            heartbeat_at: heartbeatAt,
            heartbeat_alive: heartbeatAlive,
            idle_seconds: idleSeconds,
            stalled_seconds: 0,
            threshold_seconds: threshold,
            suggested_action: null
          }
        }
        return {
          state: 'stalled',
          stalled: true,
          severity: 'critical',
          task_status: status,
          stuck_at: `${task.execution_node || 'mac'}/${task.assignee || '未指派'} · 无运行记录与子任务`,
          reason_code: 'running_without_run_or_children',
          reason: `任务状态为「执行中」但既无关联 run_id 也无子任务，已连续 ${formatStalledDuration(idleSeconds)} 无心跳与状态更新，疑似历史异常遗留或状态未收敛`,
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: false,
          idle_seconds: idleSeconds,
          stalled_seconds: idleSeconds,
          threshold_seconds: threshold,
          suggested_action: '核查任务事件与产物后，人工决定转入待验收、/pause 或 /cancel（看门狗不自动修改或删除）'
        }
      }

      // 情况 A1b：全部子任务已通过但父任务未收敛
      if (pendingKids.length === 0) {
        const threshold = taskOverrideSeconds ?? thresholds.orphanRunningStaleSeconds
        if (idleSeconds < threshold) {
          return {
            state: 'healthy',
            stalled: false,
            severity: 'none',
            task_status: status,
            stuck_at: null,
            reason_code: 'ok',
            reason: '全部子任务已通过，正在等待父任务状态收敛',
            last_activity_at: lastActivity?.ts || null,
            last_activity_source: lastActivity?.source || null,
            heartbeat_at: heartbeatAt,
            heartbeat_alive: false,
            idle_seconds: idleSeconds,
            stalled_seconds: 0,
            threshold_seconds: threshold,
            suggested_action: null
          }
        }
        return {
          state: 'stalled',
          stalled: true,
          severity: 'critical',
          task_status: status,
          stuck_at: `父任务收敛 · ${children.length}/${children.length} 子任务已通过`,
          reason_code: 'parent_not_converged',
          reason: `全部 ${children.length} 个子任务已通过，但父任务停留在「执行中」已达 ${formatStalledDuration(idleSeconds)} 未收敛至待验收`,
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: false,
          idle_seconds: idleSeconds,
          stalled_seconds: idleSeconds,
          threshold_seconds: threshold,
          suggested_action: '核查父任务汇总状态与子任务产物，确认是否需要手动触发收敛或验收'
        }
      }

      // 情况 A1c：父任务等待未完成子任务
      const threshold = taskOverrideSeconds ?? thresholds.runningStaleSeconds
      const childAlive = childActivityMs > 0 && Math.floor((nowMs - childActivityMs) / 1000) < threshold
      const heartbeatAlive = heartbeatMs > 0 && Math.floor((nowMs - heartbeatMs) / 1000) < Math.max(threshold, thresholds.heartbeatGraceSeconds)
      if (childAlive || heartbeatAlive || idleSeconds < threshold) {
        return {
          state: 'healthy',
          stalled: false,
          severity: 'none',
          task_status: status,
          stuck_at: null,
          reason_code: childAlive ? 'child_active' : (heartbeatAlive ? 'heartbeat_alive' : 'ok'),
          reason: childAlive ? '子任务仍有近期活动，父任务正常跟进中' : '父任务处于正常跟进窗口内',
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: heartbeatAlive || childAlive,
          idle_seconds: idleSeconds,
          stalled_seconds: 0,
          threshold_seconds: threshold,
          suggested_action: null
        }
      }
      return {
        state: 'stalled',
        stalled: true,
        severity: 'warning',
        task_status: status,
        stuck_at: `父任务等待子任务 · ${pendingKids.length}/${children.length} 未通过`,
        reason_code: 'parent_children_stalled',
        reason: `父任务等待 ${pendingKids.length}/${children.length} 个未完成子任务，且父子任务已连续 ${formatStalledDuration(idleSeconds)} 无任何活动更新`,
        last_activity_at: lastActivity?.ts || null,
        last_activity_source: lastActivity?.source || null,
        heartbeat_at: heartbeatAt,
        heartbeat_alive: false,
        idle_seconds: idleSeconds,
        stalled_seconds: idleSeconds,
        threshold_seconds: threshold,
        suggested_action: '检查未通过子任务的卡滞原因（待启动/执行中断/待验收）后分别处理'
      }
    }

    // A2. 有 run_id 的执行中任务
    const runState = run?.state || null

    // A2a. 严格对账态 reconciling
    if (runState === 'reconciling') {
      const threshold = taskOverrideSeconds ?? thresholds.runningStaleSeconds
      if (idleSeconds < threshold) {
        return {
          state: 'healthy',
          stalled: false,
          severity: 'none',
          task_status: status,
          stuck_at: null,
          reason_code: 'ok',
          reason: '任务处于远端用量待对账（reconciling）窗口内',
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: false,
          idle_seconds: idleSeconds,
          stalled_seconds: 0,
          threshold_seconds: threshold,
          suggested_action: null
        }
      }
      return {
        state: 'stalled',
        stalled: true,
        severity: 'critical',
        task_status: status,
        stuck_at: `${task.execution_node || 'mac'}/${task.assignee || '未知'} · 待对账 (reconciling)`,
        reason_code: 'running_reconciling_stalled',
        reason: `任务停留在待对账（reconciling）已达 ${formatStalledDuration(idleSeconds)}，等待人工确认后才能释放或结案`,
        last_activity_at: lastActivity?.ts || null,
        last_activity_source: lastActivity?.source || null,
        heartbeat_at: heartbeatAt,
        heartbeat_alive: false,
        idle_seconds: idleSeconds,
        stalled_seconds: idleSeconds,
        threshold_seconds: threshold,
        suggested_action: '核对远端用量后调用 POST /tasks/:id/reconcile 执行 release 或 close'
      }
    }

    // A2b. 派发预留态 reserved
    if (runState === 'reserved') {
      const threshold = taskOverrideSeconds ?? thresholds.reservedStaleSeconds
      const heartbeatAlive = heartbeatMs > 0 && Math.floor((nowMs - heartbeatMs) / 1000) < threshold
      if (heartbeatAlive || idleSeconds < threshold) {
        return {
          state: 'healthy',
          stalled: false,
          severity: 'none',
          task_status: status,
          stuck_at: null,
          reason_code: heartbeatAlive ? 'heartbeat_alive' : 'ok',
          reason: '任务处于派发预留启动窗口内',
          last_activity_at: lastActivity?.ts || null,
          last_activity_source: lastActivity?.source || null,
          heartbeat_at: heartbeatAt,
          heartbeat_alive: heartbeatAlive,
          idle_seconds: idleSeconds,
          stalled_seconds: 0,
          threshold_seconds: threshold,
          suggested_action: null
        }
      }
      return {
        state: 'stalled',
        stalled: true,
        severity: 'critical',
        task_status: status,
        stuck_at: `${task.execution_node || 'mac'}/${task.assignee || '未知'} · 派发预留未启动 (reserved)`,
        reason_code: 'running_reserved_timeout',
        reason: `运行记录停留在 reserved 预留态已达 ${formatStalledDuration(idleSeconds)} 仍未转入 launched，疑似签发/派发流程中断`,
        last_activity_at: lastActivity?.ts || null,
        last_activity_source: lastActivity?.source || null,
        heartbeat_at: heartbeatAt,
        heartbeat_alive: false,
        idle_seconds: idleSeconds,
        stalled_seconds: idleSeconds,
        threshold_seconds: threshold,
        suggested_action: '查看 Hub 日志并决定调用 /pause 或 /cancel 释放预留运行'
      }
    }

    // A2c. 正常运行态（launched 或 run 缺失）
    // 判定适用阈值：
    // - 有显式心跳续命（且距最近心跳 < heartbeatThreshold）：绝不误报！
    // - 异步外部协同（alice/mcp-worker/webhook）：使用 asyncRunningStaleSeconds
    // - 既无本机活跃进程、又非异步、且非在线 Win 活跃运行：使用 orphanRunningStaleSeconds
    // - 有活跃进程（本机 jobs 或 Win active_tasks）：使用 runningStaleSeconds
    const isOrphan = !isAsync && !hasLocalJob && !hasRemoteActive
    const baseThreshold = taskOverrideSeconds ?? (
      isAsync
        ? thresholds.asyncRunningStaleSeconds
        : (isOrphan ? thresholds.orphanRunningStaleSeconds : thresholds.runningStaleSeconds)
    )
    const hbWindow = taskOverrideSeconds ?? (
      isAsync
        ? thresholds.asyncRunningStaleSeconds
        : thresholds.heartbeatGraceSeconds
    )
    const heartbeatAlive = heartbeatMs > 0 && Math.floor((nowMs - heartbeatMs) / 1000) < hbWindow

    if (heartbeatAlive) {
      return {
        state: 'healthy',
        stalled: false,
        severity: 'none',
        task_status: status,
        stuck_at: null,
        reason_code: 'heartbeat_alive',
        reason: `长任务近期收到有效心跳续命（${formatStalledDuration(Math.max(0, Math.floor((nowMs - heartbeatMs) / 1000)))}前），运行正常`,
        last_activity_at: lastActivity?.ts || null,
        last_activity_source: lastActivity?.source || null,
        heartbeat_at: heartbeatAt,
        heartbeat_alive: true,
        idle_seconds: idleSeconds,
        stalled_seconds: 0,
        threshold_seconds: hbWindow,
        suggested_action: null
      }
    }

    if (idleSeconds < baseThreshold) {
      return {
        state: 'healthy',
        stalled: false,
        severity: 'none',
        task_status: status,
        stuck_at: null,
        reason_code: 'ok',
        reason: '任务在预期活动阈值内，运行正常',
        last_activity_at: lastActivity?.ts || null,
        last_activity_source: lastActivity?.source || null,
        heartbeat_at: heartbeatAt,
        heartbeat_alive: false,
        idle_seconds: idleSeconds,
        stalled_seconds: 0,
        threshold_seconds: baseThreshold,
        suggested_action: null
      }
    }

    // 已超阈值：细分具体疑似卡死原因与卡滞位置
    const nodeLabel = task.execution_node || 'mac'
    const assigneeLabel = task.assignee || '未知执行者'
    let reasonCode = 'running_heartbeat_timeout'
    let stuckAt = `${nodeLabel}/${assigneeLabel} · 执行无心跳`
    let reason = `任务「执行中」已连续 ${formatStalledDuration(idleSeconds)} 无心跳或进度更新（阈值 ${formatStalledDuration(baseThreshold)}），疑似执行器僵死或上游请求挂起`
    let suggestedAction = '检查任务日志 logs/<id>.log 与活动进程，确认卡死后手动调用 /pause 或 /cancel（看门狗不自动重跑）'

    if (isAsync) {
      reasonCode = task.assignee === 'alice' ? 'running_alice_timeout' : 'running_async_timeout'
      stuckAt = `${nodeLabel}/${assigneeLabel} · 等待外部回执`
      reason = task.assignee === 'alice'
        ? `远端协同（alice）已连续 ${formatStalledDuration(idleSeconds)} 无心跳与回执更新（阈值 ${formatStalledDuration(baseThreshold)}），可能飞书投递/信箱回执遗漏`
        : `异步外部执行器（${assigneeLabel}）已连续 ${formatStalledDuration(idleSeconds)} 无进度或回执（阈值 ${formatStalledDuration(baseThreshold)}）`
      suggestedAction = task.assignee === 'alice'
        ? '检查飞书协同会话与 alice-inbox/outbox，确认进度或手动介入'
        : '检查外部智能体/Webhook 回调链路，必要时手动 /pause 或 /cancel'
    } else if (isWin && !hasRemoteActive) {
      reasonCode = 'running_win_worker_lost'
      stuckAt = `win/${assigneeLabel} · Win 远端失联`
      reason = `Win 节点任务已连续 ${formatStalledDuration(idleSeconds)} 无远端心跳与进度回调（阈值 ${formatStalledDuration(baseThreshold)}），且当前不在 Win 活跃任务列表中`
      suggestedAction = '调用 GET /api/nodes/win/health 检查 Win Worker 在线态，确认后决定是否手动 /cancel 或等待收敛'
    } else if (isOrphan) {
      reasonCode = 'running_orphan_no_process'
      stuckAt = `${nodeLabel}/${assigneeLabel} · 执行进程失联`
      reason = `任务标记为「执行中」但本机无对应活跃执行进程且已连续 ${formatStalledDuration(idleSeconds)} 无心跳更新（阈值 ${formatStalledDuration(baseThreshold)}），疑似进程异常退出或 Hub 重启后未收敛`
      suggestedAction = '核查任务日志与 Worktree 变更后，人工调用 /pause 或 /cancel 清理僵死状态（不自动删除或重跑）'
    }

    return {
      state: 'stalled',
      stalled: true,
      severity: 'critical',
      task_status: status,
      stuck_at: stuckAt,
      reason_code: reasonCode,
      reason,
      last_activity_at: lastActivity?.ts || null,
      last_activity_source: lastActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: false,
      idle_seconds: idleSeconds,
      stalled_seconds: idleSeconds,
      threshold_seconds: baseThreshold,
      suggested_action: suggestedAction
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 分支 B：已分派（assigned）
  // ─────────────────────────────────────────────────────────────────────────
  const threshold = taskOverrideSeconds ?? thresholds.assignedStaleSeconds

  // 误报防护：如果该「已分派」任务有近期心跳续命（例如外部协作/手动探活），不误报
  const assignedHbAlive = heartbeatMs > 0 && Math.floor((nowMs - heartbeatMs) / 1000) < Math.min(threshold, thresholds.heartbeatGraceSeconds)
  if (assignedHbAlive) {
    return {
      state: 'healthy',
      stalled: false,
      severity: 'none',
      task_status: status,
      stuck_at: null,
      reason_code: 'heartbeat_alive',
      reason: '已分派任务近期收到心跳/活动更新，未停滞',
      last_activity_at: lastActivity?.ts || null,
      last_activity_source: lastActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: true,
      idle_seconds: idleSeconds,
      stalled_seconds: 0,
      threshold_seconds: threshold,
      suggested_action: null
    }
  }

  // 误报防护：如果正在等待一个「活跃执行中」的前置依赖任务，不误报为卡死
  if (ctx.dependencyActive === true) {
    return {
      state: 'healthy',
      stalled: false,
      severity: 'none',
      task_status: status,
      stuck_at: null,
      reason_code: 'waiting_active_dependency',
      reason: '正在等待前置依赖任务正常执行完成，暂不判定为停滞',
      last_activity_at: lastActivity?.ts || null,
      last_activity_source: lastActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: false,
      idle_seconds: idleSeconds,
      stalled_seconds: 0,
      threshold_seconds: threshold,
      suggested_action: null
    }
  }

  if (idleSeconds < threshold) {
    return {
      state: 'healthy',
      stalled: false,
      severity: 'none',
      task_status: status,
      stuck_at: null,
      reason_code: 'ok',
      reason: '已分派任务在合理等待窗口内',
      last_activity_at: lastActivity?.ts || null,
      last_activity_source: lastActivity?.source || null,
      heartbeat_at: heartbeatAt,
      heartbeat_alive: false,
      idle_seconds: idleSeconds,
      stalled_seconds: 0,
      threshold_seconds: threshold,
      suggested_action: null
    }
  }

  // 已超过 assignedStaleSeconds：精准归因卡滞点
  const waitingOn = ctx.waitingOn || '待启动'
  const queueReason = ctx.queueReason || null
  const blockerDetail = ctx.blockerDetail || ''
  const durText = formatStalledDuration(idleSeconds)
  const thrText = formatStalledDuration(threshold)

  let reasonCode = 'assigned_idle_stalled'
  let stuckAt = `已分派 · ${waitingOn}`
  let reason = `任务停留在「已分派（${waitingOn}）」已达 ${durText} 无推进（阈值 ${thrText}）`
  let suggestedAction = '核实任务是否仍需执行：手动调用 /dispatch 启动、改派执行者，或 /cancel 结案'

  if (task.dead_lettered_at) {
    reasonCode = 'assigned_dead_lettered'
    stuckAt = '已分派 · 死信待重投'
    reason = `任务因连续失败已进入死信队列并停滞 ${durText}，需人工排查后重投`
    suggestedAction = '排查历史失败原因后调用 POST /tasks/:id/requeue 重投，或 /cancel 关闭'
  } else if (hasPendingGateQuestion(task)) {
    reasonCode = 'assigned_gate_question_stalled'
    stuckAt = '已分派 · 待门禁确认'
    reason = `任务正在等待人工门禁审批（ASK_QUESTION）已达 ${durText} 未处理（阈值 ${thrText}）`
    suggestedAction = '查看门禁问题并调用 POST /tasks/:id/answer-question 批复通过、拒绝或结案'
  } else if (queueReason === 'waiting_quota') {
    reasonCode = 'assigned_queue_quota_stalled'
    stuckAt = '已分派 · 排队等待额度窗口'
    reason = `任务因额度窗口保护/读数陈旧长期排队已达 ${durText} 未派发（${blockerDetail || '等待额度恢复'}）`
    suggestedAction = '检查 /api/quotas/live 额度状态，或改派至当前充裕的执行者'
  } else if (queueReason === 'waiting_node_health') {
    reasonCode = 'assigned_queue_node_stalled'
    stuckAt = '已分派 · 排队等待节点就绪'
    reason = `目标执行节点（${task.execution_node || 'win'}）长期未就绪，任务已滞留 ${durText}`
    suggestedAction = '恢复目标节点在线与心跳，或将任务切换至可用节点'
  } else if (queueReason === 'waiting_breaker') {
    reasonCode = 'assigned_queue_breaker_stalled'
    stuckAt = '已分派 · 执行池熔断排队'
    reason = `目标执行池处于断路器熔断状态，任务已滞留 ${durText}`
    suggestedAction = '检查 /health 中的 breakers 状态，修复通道异常或改派执行者'
  } else if (queueReason === 'waiting_dependency') {
    reasonCode = 'assigned_queue_dependency_stalled'
    stuckAt = '已分派 · 等待前置依赖'
    reason = `任务等待前置依赖任务通过已滞留 ${durText}，且前置任务近期无推进`
    suggestedAction = '先处理前置依赖任务的卡滞或验收问题'
  } else if (queueReason === 'pool_busy') {
    reasonCode = 'assigned_queue_pool_busy_stalled'
    stuckAt = '已分派 · 执行池排队拥堵'
    reason = `任务因并发池占满持续排队已达 ${durText} 未出队`
    suggestedAction = '检查同池是否有卡死的执行中任务占坑'
  } else if (queueReason === 'waiting_manual' || waitingOn === '待人工确认') {
    reasonCode = 'assigned_waiting_manual_stalled'
    stuckAt = '已分派 · 门禁阻断待人工处理'
    reason = `任务因派单门禁受阻已滞留 ${durText}（${blockerDetail || '需人工确认后重试'}）`
    suggestedAction = '按 blocker_detail 修复门禁条件（如认证/余额/白名单）后重试派发'
  } else if (ctx.interrupted) {
    reasonCode = 'assigned_interrupted_stalled'
    stuckAt = '已分派 · 执行中断未重试'
    reason = `任务上次执行异常中断后停留在「已分派」已达 ${durText} 未重试或改派（上次中断：${String(ctx.interrupted.detail || '未知原因').slice(0, 120)}）`
    suggestedAction = '查看中断原因，决定手动重试 /dispatch、切换执行者或 /cancel'
  } else if (!ctx.hasPriorRuns) {
    reasonCode = 'assigned_never_dispatched'
    stuckAt = '已分派 · 从未派发启动'
    reason = `任务已分派给 ${task.assignee || '未指派'} 但从未启动执行，已滞留 ${durText}（阈值 ${thrText}）`
    suggestedAction = '确认该任务是否仍有效：手动调用 /dispatch 启动，或 /cancel 清理'
  }

  return {
    state: 'stalled',
    stalled: true,
    severity: 'warning',
    task_status: status,
    stuck_at: stuckAt,
    reason_code: reasonCode,
    reason,
    last_activity_at: lastActivity?.ts || null,
    last_activity_source: lastActivity?.source || null,
    heartbeat_at: heartbeatAt,
    heartbeat_alive: false,
    idle_seconds: idleSeconds,
    stalled_seconds: idleSeconds,
    threshold_seconds: threshold,
    suggested_action: suggestedAction
  }
}

/**
 * 基于任务视图列表汇总全局看门狗报告（供 GET /health 与巡检使用，纯只读）。
 */
export function buildWatchdogReport(taskViews = [], {nowMs = Date.now(), thresholds = null, maxItems = 50} = {}) {
  const resolvedThresholds = resolveWatchdogThresholds(thresholds)
  const statusCounts = {
    '待拆解': 0,
    '已分派': 0,
    '执行中': 0,
    '待验收': 0,
    '已通过': 0,
    '已打回': 0
  }
  let activeRunning = 0
  let activeAssigned = 0
  let pausedCount = 0
  let healthyRunningWithHeartbeat = 0
  const stalledItems = []

  for (const t of taskViews) {
    if (!t) continue
    if (Object.hasOwn(statusCounts, t.status)) statusCounts[t.status]++
    if (t.status === '执行中') activeRunning++
    if (t.status === '已分派') activeAssigned++
    const wd = t.watchdog
    if (!wd) continue
    if (wd.state === 'paused') pausedCount++
    if (t.status === '执行中' && wd.state === 'healthy' && wd.heartbeat_alive) {
      healthyRunningWithHeartbeat++
    }
    if (wd.stalled) {
      stalledItems.push({
        id: t.id,
        title: t.title,
        status: t.status,
        assignee: t.assignee || null,
        execution_node: t.execution_node || 'mac',
        waiting_on: t.waiting_on || null,
        severity: wd.severity,
        stuck_at: wd.stuck_at,
        reason_code: wd.reason_code,
        reason: wd.reason,
        last_activity_at: wd.last_activity_at,
        last_activity_source: wd.last_activity_source,
        heartbeat_at: wd.heartbeat_at,
        stalled_seconds: wd.stalled_seconds,
        stalled_human: formatStalledDuration(wd.stalled_seconds),
        threshold_seconds: wd.threshold_seconds,
        suggested_action: wd.suggested_action
      })
    }
  }

  const severityOrder = {critical: 0, warning: 1, info: 2, none: 3}
  stalledItems.sort((a, b) =>
    (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9) ||
    (b.stalled_seconds - a.stalled_seconds) ||
    String(a.id).localeCompare(String(b.id))
  )

  const stalledRunning = stalledItems.filter(i => i.status === '执行中').length
  const stalledAssigned = stalledItems.filter(i => i.status === '已分派').length
  const stalledTotal = stalledItems.length

  let status = 'ok'
  if (stalledRunning > 0) status = 'critical'
  else if (stalledAssigned > 0) status = 'warning'

  let summary = '执行中与已分派任务均在正常活动窗口内，无疑似卡死任务'
  if (stalledTotal > 0) {
    const parts = []
    if (stalledRunning > 0) parts.push(`${stalledRunning} 个执行中疑似卡死`)
    if (stalledAssigned > 0) parts.push(`${stalledAssigned} 个已分派停滞`)
    summary = `看门狗检测到 ${parts.join('、')}（只读标记，不自动删除或重跑）`
  }

  return {
    checked_at: new Date(nowMs).toISOString(),
    status,
    summary,
    non_destructive: true,
    stalled_total: stalledTotal,
    stalled_running: stalledRunning,
    stalled_assigned: stalledAssigned,
    active_running: activeRunning,
    active_assigned: activeAssigned,
    paused_count: pausedCount,
    healthy_running_with_heartbeat: healthyRunningWithHeartbeat,
    status_counts: statusCounts,
    thresholds: resolvedThresholds,
    threshold_rationale: WATCHDOG_THRESHOLD_RATIONALE,
    stalled_tasks: stalledItems.slice(0, Math.max(1, Number(maxItems) || 50)),
    truncated: stalledItems.length > Math.max(1, Number(maxItems) || 50)
  }
}
