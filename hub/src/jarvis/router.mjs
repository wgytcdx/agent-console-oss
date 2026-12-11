import {DEFAULT_REACT_BRAIN_MODEL} from './fast-lane-pool.mjs'
import {ROUND11_MERGE_AND_BACKLOG_HOLD, assertRound11HoldGuard, classifyButlerDispatchIntent} from './harness-dispatcher.mjs'
import {parseOrchestrationDirective} from './orchestration.mjs'
import {detectHighRiskNaturalLanguageAction, evaluateCloudEgress} from './permissions.mjs'

const EXECUTOR_CATALOG = Object.freeze({
  dsh: {executor_id: 'dsh', executor_type: 'agent', model_id: DEFAULT_REACT_BRAIN_MODEL, node_id: 'mac-primary', channel: 'magpie-react', isCloud: true, provider: 'magpie/fast-lane'},
  codex: {executor_id: 'codex', executor_type: 'agent', model_id: 'auto/gpt-6.2-sol', node_id: 'mac-primary', channel: 'magpie', isCloud: true, provider: 'magpie/codex'},
  gemini: {executor_id: 'gemini', executor_type: 'agent', model_id: 'antigravity/gemini-4-neon', node_id: 'mac-primary', channel: 'agy', isCloud: true, provider: 'antigravity/gemini'},
  agy: {executor_id: 'agy', executor_type: 'agent', model_id: 'antigravity/gemini-4-neon', node_id: 'mac-primary', channel: 'agy', isCloud: true, provider: 'antigravity/gemini'},
  opencode: {executor_id: 'opencode', executor_type: 'agent', model_id: 'opencode/default', node_id: 'mac-primary', channel: 'opencode-cli', isCloud: true, provider: 'opencode/cli'},
  claude: {executor_id: 'claude', executor_type: 'agent', model_id: 'antigravity/claude-sonnet-5-5', node_id: 'mac-primary', channel: 'magpie', isCloud: true, provider: 'antigravity/claude'},
  'agent-console': {executor_id: 'agent-console', executor_type: 'agent', model_id: 'worker/isolated', node_id: 'mac-primary', channel: 'agent-console-worker', isCloud: true, provider: 'agent-console/worker'},
  image: {executor_id: 'image', executor_type: 'agent', model_id: 'codex-aeon/gpt-image-2', node_id: 'mac-primary', channel: 'image-router', isCloud: true, provider: 'magpie/image'},
  'mac-local-executor': {executor_id: 'mac-local-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'magpie-quota-executor': {executor_id: 'magpie-quota-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'knowledge-index-executor': {executor_id: 'knowledge-index-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'android-device-executor': {executor_id: 'android-device-executor', executor_type: 'device', model_id: null, node_id: 'android-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'win-worker-executor': {executor_id: 'win-worker-executor', executor_type: 'device', model_id: null, node_id: 'win-worker-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'cloud-server-executor': {executor_id: 'cloud-server-executor', executor_type: 'cloud', model_id: null, node_id: 'cloud-vps-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'gpu-job-executor': {executor_id: 'gpu-job-executor', executor_type: 'cloud', model_id: null, node_id: 'gpu-node-primary', channel: 'relay_wss', isCloud: false, provider: null}
})

const CAPABILITY_PREFIX_TO_EXECUTOR = Object.freeze({
  mac: 'mac-local-executor',
  magpie: 'magpie-quota-executor',
  knowledge: 'knowledge-index-executor',
  android: 'android-device-executor',
  win: 'win-worker-executor',
  cloud: 'cloud-server-executor',
  gpu: 'gpu-job-executor'
})

function normalizeExecutorAlias(raw) {
  const key = String(raw || '').trim().toLowerCase()
  if (!key) return ''
  if (key === 'antigravity') return 'agy'
  if (key === 'open-code') return 'opencode'
  if (key === 'claude-code' || key === 'claude-cli') return 'claude'
  if (key === 'console-worker' || key === 'worker') return 'agent-console'
  if (key === 'mac' || key === 'mac-local') return 'mac-local-executor'
  if (key === 'magpie' || key === 'quota') return 'magpie-quota-executor'
  if (key === 'knowledge' || key === 'history') return 'knowledge-index-executor'
  if (key === 'android' || key === 'android-device') return 'android-device-executor'
  if (key === 'win' || key === 'windows' || key === 'win-worker') return 'win-worker-executor'
  if (key === 'cloud' || key === 'vps' || key === 'cloud-server') return 'cloud-server-executor'
  if (key === 'gpu' || key === 'gpu-job') return 'gpu-job-executor'
  return key
}

function resolveExplicitCapabilityExecutor(actionParams) {
  const cap = String(actionParams?.capability_id || '').trim().toLowerCase()
  if (!cap.includes('.')) return null
  const prefix = cap.split('.')[0]
  return CAPABILITY_PREFIX_TO_EXECUTOR[prefix] || null
}

const DEEP_LANE_PREFIX_RE = /^(?:@深度|\/deep|@agent)\s+/i

function stripDeepLanePrefix(raw) {
  const s = String(raw || '').trim()
  if (!DEEP_LANE_PREFIX_RE.test(s)) return {forceDeep: false, prompt: s}
  return {forceDeep: true, prompt: s.replace(DEEP_LANE_PREFIX_RE, '').trim() || s}
}

function normalizeRouterPreferredModel(rawModel) {
  const s = typeof rawModel === 'string' ? rawModel.trim() : ''
  if (!s || s.toLowerCase() === 'auto') return {mode: 'auto', model: null, provider: null}
  const lower = s.toLowerCase()
  if (lower === 'local' || lower === '@本地' || lower === '/local' || lower === 'local/dsh') {
    return {mode: 'local', model: null, provider: 'local'}
  }
  const slashIdx = s.indexOf('/')
  const provider = slashIdx > 0 ? s.slice(0, slashIdx) : 'auto'
  return {mode: 'explicit', model: s, provider}
}

export function resolveExecutionLane({taskType, subIntent, orchestrationMode, forceDeep = false} = {}) {
  if (forceDeep) return 'deep'
  if (['blind', 'review', 'parallel'].includes(orchestrationMode)) return 'fast'
  if (taskType === 'coding' || taskType === 'complex_evaluation' || taskType === 'device_action' || taskType === 'long_running') {
    return 'deep'
  }
  if (subIntent === 'debug_with_screenshot' || subIntent === 'code_edit') return 'deep'
  return 'fast'
}

export function buildRetryOptions({failedExecutor, taskType = 'simple_qa', isLocalMode = false} = {}) {
  const options = []
  if (failedExecutor) {
    options.push({
      action_id: 'retry_same',
      label: `继续重试 (${failedExecutor})`,
      target_executor: failedExecutor,
      mode: isLocalMode ? 'local' : 'target_agent'
    })
  }
  const fallbackTarget = failedExecutor === 'codex'
    ? 'gemini'
    : (failedExecutor === 'gemini' || failedExecutor === 'agy'
      ? 'claude'
      : (failedExecutor === 'opencode' ? 'codex' : 'codex'))
  if (!isLocalMode && taskType !== 'device_action') {
    options.push({
      action_id: 'switch_executor',
      label: `换路执行 (${fallbackTarget})`,
      target_executor: fallbackTarget,
      mode: 'target_agent'
    })
    options.push({
      action_id: 'switch_local',
      label: '换用 @本地 零上云断网模式继续',
      target_executor: 'dsh',
      mode: 'local'
    })
    options.push({
      action_id: 'cancel',
      label: '终止任务',
      target_executor: null,
      mode: 'none'
    })
  } else {
    options.push({
      action_id: 'cancel',
      label: '终止任务',
      target_executor: null,
      mode: 'none'
    })
  }
  return options
}

/**
 * Jarvis v2.0 @-Directive Parser & ReAct Primary Brain Router (DEC-09 / V2-P1-02 / JBUG-22).
 * Zero 6-category regex guessing: ONLY explicit `@` directives (`@本地`, `@深度`, `@双盲`, `@评审`, `@并行`, `@<agent>`),
 * explicit `manualExecutor`, or explicit `actionParams.capability_id` branch away from the built-in
 * `auto/deepseek-v4.1-flash` parallel ReAct brain!
 */
export class JarvisRouter {
  constructor({quotaGuard = null, intentClassifier = null} = {}) {
    this.quotaGuard = quotaGuard
    this.intentClassifier = typeof intentClassifier === 'function' ? intentClassifier : null
  }

  async route({prompt, attachments = [], manualExecutor = null, actionParams = null, preferredModel = null}) {
    assertRound11HoldGuard(actionParams)
    void ROUND11_MERGE_AND_BACKLOG_HOLD
    const rawPreferred = preferredModel ?? actionParams?.model ?? actionParams?.preferred_model ?? actionParams?.model_id ?? null
    const normModel = normalizeRouterPreferredModel(rawPreferred)
    const explicitPreferredModel = normModel.model
    const {forceDeep, prompt: rawPrompt} = stripDeepLanePrefix(prompt)
    let directive = {mode: 'none', clean_prompt: rawPrompt}
    try { directive = parseOrchestrationDirective(rawPrompt) } catch {}
    if (directive.mode === 'none') {
      const extHarnessMatch = /^@(opencode|open-code|agy|antigravity|agent-console)\s+([\s\S]+)$/i.exec(String(rawPrompt || '').trim())
      if (extHarnessMatch) {
        directive = {
          mode: 'target_agent',
          primary_prefix: '@指定',
          target_agent: normalizeExecutorAlias(extHarnessMatch[1]),
          clean_prompt: extHarnessMatch[2].trim()
        }
      }
    }
    if (normModel.mode === 'local' && directive.mode === 'none') {
      directive = {mode: 'local', primary_prefix: '@本地', clean_prompt: rawPrompt}
    }
    const cleanPrompt = directive.clean_prompt || rawPrompt
    const poolHealth = this.quotaGuard
      ? (typeof this.quotaGuard.getPoolHealth === 'function' ? this.quotaGuard.getPoolHealth() : this.quotaGuard.getSnapshot?.())
      : null

    // 1. @本地 Socket-Level Airgap Mode (0 bytes to cloud, honest Tier-A/Tier-B local semantics)
    if (directive.mode === 'local') {
      const egress = evaluateCloudEgress({
        prompt: cleanPrompt, attachments, targetExecutor: 'dsh', isCloudTarget: false, isLocalMode: true, orchestrationMode: 'local'
      })
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive,
        sub_intent: 'local_airgap',
        execution_lane: forceDeep ? 'deep' : 'fast',
        routing_decision: {
          task_type: 'simple_qa',
          target_executor: 'dsh',
          reason_text: '用户指定 @本地 · 零上云断网模式（Socket 级硬锁定 127.0.0.1/::1，0 字节外发云端）',
          candidates: [{executor_id: 'dsh', model_id: 'local-airgap/tier-a', channel: 'local-loopback', score: 100, eligible: true, note: '@本地 断网直跑 0 上云'}],
          manual_override: true,
          orchestration_mode: 'local',
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {executor_id: 'dsh', executor_type: 'agent', model_id: 'local-airgap/tier-a', node_id: 'mac-primary', channel: 'local-loopback'}
      }
    }

    // 2. Multi-Agent Orchestration (@双盲 / @评审 / @并行)
    if (['blind', 'review', 'parallel'].includes(directive.mode)) {
      if (detectHighRiskNaturalLanguageAction(cleanPrompt)) {
        return this._buildEgressBlockedResult({
          cleanPrompt, directive, targetExecutor: `orchestrator:${directive.mode}`, mode: directive.mode,
          egress: {
            code: 'HIGH_RISK_APPROVAL_REQUIRED',
            reason: '这项操作需要逐项审批，请通过单任务提交。',
            disclosure: null
          }
        })
      }
      const participants = directive.participants || []
      const egress = evaluateCloudEgress({
        prompt: cleanPrompt,
        attachments,
        targetProvider: participants.map(p => p.executor_id).join('+'),
        targetModel: participants.map(p => p.model_id || p.executor_id).join(' + '),
        isCloudTarget: true,
        isLocalMode: false,
        orchestrationMode: directive.mode
      })
      if (egress.blocked) return this._buildEgressBlockedResult({cleanPrompt, directive, egress, targetExecutor: `orchestrator:${directive.mode}`, mode: directive.mode})
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive,
        sub_intent: directive.mode,
        execution_lane: forceDeep ? 'deep' : 'fast',
        routing_decision: {
          task_type: 'complex_evaluation',
          target_executor: `orchestrator:${directive.mode}`,
          reason_text: `命中 ${directive.primary_prefix} 指令，按编排协议调度 ${participants.map(p => p.executor_id).join(' + ')}`,
          candidates: participants.map((p, idx) => {
            const q = this.quotaGuard ? this.quotaGuard.evaluateExecutor(p.executor_id, {poolHealth}) : {eligible: true, note: '就绪'}
            return {executor_id: p.executor_id, model_id: p.model_id, channel: p.channel, score: 95 - idx * 3, eligible: q.eligible, note: `${p.role} · ${q.note}`}
          }),
          manual_override: true,
          orchestration_mode: directive.mode,
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {executor_id: `orchestrator:${directive.mode}`, executor_type: 'orchestration', model_id: null, node_id: 'mac-primary', channel: 'local-orchestrator'}
      }
    }

    // 3. Explicit @<agent>, manualExecutor, or explicit structured actionParams.capability_id
    const explicitCapExec = resolveExplicitCapabilityExecutor(actionParams)
    const explicitTarget = manualExecutor
      ? normalizeExecutorAlias(manualExecutor)
      : (directive.mode === 'target_agent' ? normalizeExecutorAlias(directive.target_agent) : explicitCapExec)

    if (explicitTarget) {
      return this._routeToExplicitExecutor({
        explicitTarget,
        cleanPrompt,
        attachments,
        directive,
        forceDeep,
        poolHealth,
        preferredModel: explicitPreferredModel,
        preferredProvider: normModel.provider,
        isCapDispatch: Boolean(explicitCapExec && !manualExecutor && directive.mode !== 'target_agent')
      })
    }

    // 4. Default: Built-in Parallel ReAct Brain (auto/deepseek-v4.1-flash on Magpie :3425, or user-selected Magpie model)
    return this._routeToReActBrain({
      cleanPrompt,
      attachments,
      directive,
      forceDeep,
      poolHealth,
      preferredModel: explicitPreferredModel,
      preferredProvider: normModel.provider
    })
  }

  _buildEgressBlockedResult({cleanPrompt, directive, egress, targetExecutor, mode = 'none'}) {
    return {
      ok: false,
      clean_prompt: cleanPrompt,
      directive,
      sub_intent: 'egress_blocked',
      failure_info: {
        category: 'permission_denied',
        code: egress.code || 'CLOUD_EGRESS_BLOCKED',
        reason_text: egress.reason || 'D4 上云隐私防火墙硬阻断高敏明文外发',
        retry_options: buildRetryOptions({failedExecutor: targetExecutor, taskType: 'simple_qa'})
      },
      routing_decision: {
        task_type: 'simple_qa',
        target_executor: targetExecutor,
        reason_text: egress.reason || 'D4 上云隐私防火墙首字节前硬阻断',
        candidates: [],
        manual_override: mode !== 'none',
        orchestration_mode: mode,
        cloud_egress_disclosure: egress.disclosure
      }
    }
  }

  _routeToExplicitExecutor({explicitTarget, cleanPrompt, attachments, directive, forceDeep, poolHealth, preferredModel, preferredProvider = null, isCapDispatch}) {
    const baseProfile = EXECUTOR_CATALOG[explicitTarget] || {
      executor_id: explicitTarget, executor_type: 'agent', model_id: preferredModel || null, node_id: 'mac-primary', channel: 'custom', isCloud: true, provider: explicitTarget
    }
    const effectiveModel = preferredModel || baseProfile.model_id
    const effectiveProvider = (preferredModel && preferredProvider)
      ? `magpie/${preferredProvider}`
      : baseProfile.provider
    const evalQuota = this.quotaGuard ? this.quotaGuard.evaluateExecutor(baseProfile.executor_id, {poolHealth}) : {eligible: true, note: '直通就绪'}
    const taskType = baseProfile.executor_id === 'image'
      ? 'content_generation'
      : ((baseProfile.executor_id === 'codex' || baseProfile.executor_id === 'opencode')
        ? 'coding'
        : (baseProfile.executor_type === 'agent' ? 'simple_qa' : 'device_action'))

    if (!evalQuota.eligible) {
      return {
        ok: false,
        clean_prompt: cleanPrompt,
        directive,
        sub_intent: 'manual_quota_blocked',
        failure_info: {
          category: 'quota',
          code: evalQuota.blocked_code || 'BLOCKED_WINDOW_PROTECTION',
          reason_text: `手动指定的 ${baseProfile.executor_id} 触发额度护栏（${evalQuota.blocked_reason}），未擅自偷换执行者`,
          retry_options: buildRetryOptions({failedExecutor: baseProfile.executor_id, taskType})
        },
        routing_decision: {
          task_type: taskType,
          target_executor: baseProfile.executor_id,
          reason_text: `用户指定 ${baseProfile.executor_id}，因短窗额度保护熔断暂停直派`,
          candidates: [{executor_id: baseProfile.executor_id, model_id: effectiveModel, channel: baseProfile.channel, score: 100, eligible: false, note: evalQuota.note}],
          manual_override: true,
          orchestration_mode: isCapDispatch ? 'none' : 'target_agent',
          cloud_egress_disclosure: null
        }
      }
    }

    const isExplicitMagpieModel = Boolean(preferredModel && String(preferredModel).includes('/'))
    const executionLane = baseProfile.executor_type === 'agent'
      ? (isExplicitMagpieModel && !forceDeep ? 'fast' : resolveExecutionLane({taskType, forceDeep}))
      : 'deep'
    const egress = evaluateCloudEgress({
      prompt: cleanPrompt,
      attachments,
      targetExecutor: baseProfile.executor_id,
      targetProvider: effectiveProvider,
      targetModel: effectiveModel,
      isCloudTarget: Boolean(baseProfile.isCloud),
      isLocalMode: false,
      orchestrationMode: isCapDispatch ? 'none' : 'target_agent'
    })
    if (egress.blocked) {
      return this._buildEgressBlockedResult({cleanPrompt, directive, egress, targetExecutor: baseProfile.executor_id, mode: isCapDispatch ? 'none' : 'target_agent'})
    }
    const laneTag = baseProfile.executor_type === 'agent' ? (executionLane === 'deep' ? '（@深度 · 深度 Agent 通道）' : '（极速直连通道）') : ''
    const modelNote = preferredModel ? ` · 模型 ${effectiveModel}` : ''
    return {
      ok: true,
      clean_prompt: cleanPrompt,
      directive,
      sub_intent: isCapDispatch ? 'explicit_capability' : 'target_agent',
      execution_lane: executionLane,
      routing_decision: {
        task_type: taskType,
        target_executor: baseProfile.executor_id,
        reason_text: `${isCapDispatch ? '显式能力直派' : '用户指定'} ${baseProfile.executor_id}${modelNote} · ${evalQuota.note}${laneTag}`,
        candidates: [{executor_id: baseProfile.executor_id, model_id: effectiveModel, channel: baseProfile.channel, score: 100, eligible: true, note: evalQuota.note}],
        manual_override: !isCapDispatch,
        orchestration_mode: isCapDispatch ? 'none' : 'target_agent',
        cloud_egress_disclosure: egress.disclosure
      },
      executor_ref: {
        executor_id: baseProfile.executor_id,
        executor_type: baseProfile.executor_type,
        model_id: effectiveModel,
        node_id: baseProfile.node_id,
        channel: isExplicitMagpieModel ? 'magpie' : baseProfile.channel
      }
    }
  }

  _routeToReActBrain({cleanPrompt, attachments, directive, forceDeep, poolHealth, preferredModel, preferredProvider = null}) {
    const candidateIds = ['dsh', 'gemini', 'codex']
    const scored = candidateIds.map((id, idx) => {
      const profile = EXECUTOR_CATALOG[id]
      const q = this.quotaGuard ? this.quotaGuard.evaluateExecutor(id, {poolHealth}) : {eligible: true, prefer_expiring: false, note: '14池HA就绪'}
      let score = 96 - idx * 6
      if (q.prefer_expiring) score = Math.min(100, score + 4)
      if (!q.eligible) score = 0
      return {profile, q, score}
    }).sort((a, b) => b.score - a.score)

    const winner = scored.find(s => s.q.eligible)
    if (!winner) {
      const topBlocked = scored[0]
      return {
        ok: false,
        clean_prompt: cleanPrompt,
        directive,
        sub_intent: 'all_protected',
        failure_info: {
          category: 'quota',
          code: 'ALL_CANDIDATES_PROTECTED',
          reason_text: `所有候选池均触发 <20% 短窗熔断保护（${topBlocked?.q?.blocked_reason || '额度不足'}），请切换 @本地 或稍后重试`,
          retry_options: buildRetryOptions({failedExecutor: 'dsh', taskType: 'simple_qa'})
        },
        routing_decision: {
          task_type: 'simple_qa',
          target_executor: 'dsh',
          reason_text: '全部候选池命中短窗熔断保护',
          candidates: scored.map(s => ({executor_id: s.profile.executor_id, model_id: s.profile.model_id, channel: s.profile.channel, score: s.score, eligible: false, note: s.q.note})),
          manual_override: false,
          orchestration_mode: 'none',
          cloud_egress_disclosure: null
        }
      }
    }

    const chosen = winner.profile
    const effectiveModel = chosen.executor_id === 'dsh'
      ? (preferredModel || DEFAULT_REACT_BRAIN_MODEL)
      : (preferredModel || chosen.model_id)
    const effectiveProvider = (preferredModel && preferredProvider)
      ? `magpie/${preferredProvider}`
      : chosen.provider
    const executionLane = forceDeep ? 'deep' : 'fast'
    const laneTag = executionLane === 'deep' ? '（@深度 · 深度 Agent 通道）' : '（极速直连通道）'
    const egress = evaluateCloudEgress({
      prompt: cleanPrompt,
      attachments,
      targetExecutor: chosen.executor_id,
      targetProvider: effectiveProvider,
      targetModel: effectiveModel,
      isCloudTarget: true,
      isLocalMode: false,
      orchestrationMode: 'none'
    })
    if (egress.blocked) {
      return this._buildEgressBlockedResult({cleanPrompt, directive, egress, targetExecutor: chosen.executor_id, mode: 'none'})
    }

    const butlerTriage = classifyButlerDispatchIntent(cleanPrompt, {
      attachments,
      preferredModel,
      strictPreferredModel: Boolean(preferredModel),
      forceDeep
    })

    // UAT-05 (A2): Natural-language bitmap image generation routes directly to dedicated `image` relay
    if (!preferredModel && butlerTriage.dispatch_mode === 'image_relay') {
      const imgProfile = EXECUTOR_CATALOG.image
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive,
        sub_intent: 'image_gen',
        butler_dispatch: butlerTriage,
        execution_lane: 'fast',
        routing_decision: {
          task_type: 'content_generation',
          target_executor: 'image',
          reason_text: `总管家意图分流：位图生图任务进入专用生图接力链 (${butlerTriage.relay_chain.slice(0, 3).join('→')}) · ${winner.q.note}`,
          candidates: scored.map(s => ({
            executor_id: s.profile.executor_id,
            model_id: s.profile.executor_id === 'dsh' ? effectiveModel : s.profile.model_id,
            channel: s.profile.channel,
            score: s.score,
            eligible: s.q.eligible,
            note: s.q.note
          })),
          manual_override: false,
          orchestration_mode: 'none',
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {
          executor_id: imgProfile.executor_id,
          executor_type: imgProfile.executor_type,
          model_id: imgProfile.model_id,
          node_id: imgProfile.node_id,
          channel: imgProfile.channel
        }
      }
    }

    const effectiveChosen = chosen
    const effectiveChosenModel = effectiveModel

    const reasonPrefix = preferredModel
      ? `用户锁定 Magpie 模型 (${effectiveModel}) 直连`
      : (butlerTriage.dispatch_mode === 'direct_magpie_trivial_qa'
        ? `总管家意图分流：简单问答直连 Magpie 极速快答 (${effectiveModel})`
        : (butlerTriage.intent_kind === 'memory_preference'
          ? `总管家意图分流：默认目录与偏好单一事实源直写本机记忆库 (butler-core)`
          : (butlerTriage.intent_kind === 'quota_read'
            ? `总管家意图分流：本地额度与临期预警直查 QuotaButler (butler-core)`
            : (butlerTriage.intent_kind === 'browser_public_read'
              ? `总管家意图分流：公开网页读取/截图/下载直走本机浏览器原语 (butler-core)`
              : (butlerTriage.intent_kind === 'coding'
                ? `总管家意图分流：编程与仓库任务调度成熟 Harness 接力链 (${butlerTriage.relay_chain.slice(0, 3).join('→')})`
                : (butlerTriage.intent_kind === 'live_info' || butlerTriage.intent_kind === 'photo_search'
                  ? `总管家意图分流：实时信息先动手直派 DSH / 本机管家工具链`
                  : `总管家意图分流：实务派活调度 DSH Harness 与本机管家原语 (${effectiveModel})`))))))

    return {
      ok: true,
      clean_prompt: cleanPrompt,
      directive,
      sub_intent: butlerTriage.intent_kind || 'react_brain',
      butler_dispatch: butlerTriage,
      execution_lane: executionLane,
      routing_decision: {
        task_type: 'simple_qa',
        target_executor: effectiveChosen.executor_id,
        reason_text: `${reasonPrefix} · ${winner.q.note}${laneTag}`,
        candidates: scored.map(s => ({
          executor_id: s.profile.executor_id,
          model_id: s.profile.executor_id === 'dsh' ? effectiveModel : s.profile.model_id,
          channel: s.profile.channel,
          score: s.score,
          eligible: s.q.eligible,
          note: s.q.note
        })),
        manual_override: Boolean(preferredModel),
        orchestration_mode: 'none',
        cloud_egress_disclosure: egress.disclosure
      },
      executor_ref: {
        executor_id: effectiveChosen.executor_id,
        executor_type: effectiveChosen.executor_type,
        model_id: effectiveChosenModel,
        node_id: effectiveChosen.node_id,
        channel: effectiveChosen.channel
      }
    }
  }
}

/**
 * Lightweight legacy classification helper kept strictly for backward-compatible contract/unit imports.
 * Live JarvisRouter.route() NEVER calls 6-category regex guessing (V2-P1-02).
 */
export function deterministicClassifyIntent(prompt, {attachments = []} = {}) {
  const text = String(prompt || '').trim()
  const hasImageAttachment = Array.isArray(attachments) && attachments.some(a => a?.kind === 'image' || a?.kind === 'screenshot')
  if (/\b(?:svg|mermaid|html|canvas|echarts|d3|chart\.js)\b|矢量图?|流程图|架构图|时序图|状态图|思维导图|甘特图/i.test(text)) {
    return {taskType: 'content_generation', subIntent: 'visual_artifact'}
  }
  if (/(写脚本|改代码|修\s*bug|报错|堆栈|编译失败|重构|单测|diff|worktree|补丁|排查.*错误)/i.test(text) ||
      (hasImageAttachment && /(代码|swift|kotlin|node\.js|python|sql|接口|函数|错误|异常)/i.test(text))) {
    return {taskType: 'coding', subIntent: hasImageAttachment ? 'debug_with_screenshot' : 'code_edit'}
  }
  if (/(画一张|画图|生图|生成.*图片|海报|插画|壁纸)/i.test(text)) {
    return {taskType: 'content_generation', subIntent: 'image_gen'}
  }
  return {taskType: 'simple_qa', subIntent: hasImageAttachment ? 'vision_qa' : 'general_qa'}
}
