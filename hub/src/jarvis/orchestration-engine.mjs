import fs from 'node:fs'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {
  BLIND_DEFAULT_CONFIG,
  DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS,
  DEFAULT_PARALLEL_MAX_CONCURRENCY,
  anonymizeBlindOutputs,
  createBlindIsolationPackets,
  evaluateOrchestrationFallback,
  parseOrchestrationDirective
} from './orchestration.mjs'

export const DIRECTIVE_AUTOCOMPLETE_CATALOG = Object.freeze([
  {trigger: '@双盲', aliases: ['/blind'], mode: 'blind', title: '双盲对比', description: 'Codex + Gemini 物理隔离并发 -> DSH 匿名汇总分歧'},
  {trigger: '@评审', aliases: ['/review'], mode: 'review', title: '主作者 + 评审官', description: '先出稿再由异构评审官挑刺，输出 P0/P1/P2 分级问题并支持一键打回修订'},
  {trigger: '@并行', aliases: ['/parallel'], mode: 'parallel', title: '并行拆单 (<=4路)', description: '拆分子任务并发执行（默认上限 4 路防炸额度），单路失败仅局部重试'},
  {trigger: '@本地', aliases: ['/local'], mode: 'local', title: '本地隐私模式', description: '硬锁定本机 DSH 回环通道，严格 0 字节外发云端'},
  {trigger: '@codex', aliases: ['/agent codex'], mode: 'target_agent', title: '强制直派 Codex', description: '手动指定 Codex 执行（不可用时报错不擅自偷换）'},
  {trigger: '@gemini', aliases: ['/agent gemini'], mode: 'target_agent', title: '强制直派 Gemini', description: '手动指定直连 Gemini 会话执行'},
  {trigger: '@dsh', aliases: ['/agent dsh'], mode: 'target_agent', title: '强制直派本地 DSH', description: '手动指定本地 DSH 执行'},
  {trigger: '@claude', aliases: ['/agent claude'], mode: 'target_agent', title: '强制直派 Claude', description: '手动指定 Claude 执行'},
  {trigger: '@mac', aliases: ['/agent mac'], mode: 'target_agent', title: '强制直派 Mac 本机执行器', description: '白名单受控扫描/搜索/整理/清理本机文件'}
])

const CLOUD_EXECUTORS = new Set(['codex', 'gemini', 'claude', 'image', 'codex-readonly'])

export function isCloudExecutorId(executorId) {
  return CLOUD_EXECUTORS.has(String(executorId || '').trim().toLowerCase())
}

function withHardTimeout(promise, timeoutMs, label) {
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} 超过 ${Math.round(timeoutMs / 1000)}s 未返回，已触发编排硬超时降级`)
      err.code = 'PARTICIPANT_TIMEOUT'
      err.timedOut = true
      reject(err)
    }, Math.max(20, timeoutMs))
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function aggregateQuotaUsage(participants, summarizerUsage = null, totalDurationMs = 0) {
  const breakdown = []
  let inputTokens = 0
  let outputTokens = 0
  let estimatedCostUsd = 0
  let quotaPctDelta = 0

  for (const p of participants) {
    if (!p.quota_usage) continue
    breakdown.push(p.quota_usage)
    inputTokens += Number(p.quota_usage.input_tokens || 0)
    outputTokens += Number(p.quota_usage.output_tokens || 0)
    estimatedCostUsd += Number(p.quota_usage.estimated_cost_usd || 0)
    quotaPctDelta += Number(p.quota_usage.quota_pct_delta || 0)
  }
  if (summarizerUsage) {
    breakdown.push(summarizerUsage)
    inputTokens += Number(summarizerUsage.input_tokens || 0)
    outputTokens += Number(summarizerUsage.output_tokens || 0)
    estimatedCostUsd += Number(summarizerUsage.estimated_cost_usd || 0)
    quotaPctDelta += Number(summarizerUsage.quota_pct_delta || 0)
  }

  return {
    pool_name: breakdown.length > 1 ? 'orchestration-mixed' : (breakdown[0]?.pool_name || 'dsh-local'),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    estimated_cost_usd: Number(estimatedCostUsd.toFixed(4)),
    quota_pct_delta: Number(quotaPctDelta.toFixed(3)),
    duration_ms: Math.max(0, Math.trunc(totalDurationMs)),
    breakdown
  }
}

function splitParallelSubtasks(cleanPrompt, maxConcurrency) {
  const cap = Math.max(1, Math.min(DEFAULT_PARALLEL_MAX_CONCURRENCY, Math.trunc(maxConcurrency || DEFAULT_PARALLEL_MAX_CONCURRENCY)))
  const explicitParts = String(cleanPrompt || '')
    .split(/[;\n；]+/)
    .map(s => s.trim())
    .filter(Boolean)

  if (explicitParts.length >= 2) {
    return explicitParts.slice(0, cap).map((part, idx) => ({
      subtask_index: idx + 1,
      title: `子任务 ${idx + 1}`,
      prompt: part
    }))
  }

  // Deterministic 3-angle split for single-sentence parallel requests
  const templates = [
    {title: '架构与实现路径', prompt: `聚焦核心实现与架构设计，回答：${cleanPrompt}`},
    {title: '边界风险与安全评审', prompt: `聚焦边界条件、安全隐患与性能瓶颈，分析：${cleanPrompt}`},
    {title: '验证计划与落地清单', prompt: `聚焦自动化测试、验收标准与落地步骤，梳理：${cleanPrompt}`}
  ]
  return templates.slice(0, Math.min(cap, templates.length)).map((t, idx) => ({
    subtask_index: idx + 1,
    title: t.title,
    prompt: t.prompt
  }))
}

function buildComparisonFromAnonymous(anonymized, mode) {
  const v1 = anonymized[0]?.content || ''
  const v2 = anonymized[1]?.content || ''
  const consensus = [
    '各方均聚焦原需求核心目标并给出了可执行落地路径',
    '所有执行结果与原文附件均独立隔离落盘 outputs/，可随时展开复核'
  ]
  const matrix = []
  if (anonymized.length >= 2) {
    matrix.push({
      dimension: mode === 'blind' ? '核心方案与侧重点' : '各方结论对照',
      positions: {
        [anonymized[0].label]: v1.slice(0, 180),
        [anonymized[1].label]: v2.slice(0, 180)
      },
      consensus: v1 === v2,
      recommendation: '优先采纳双方共识主干，分歧细节建议结合本地约束与可回滚验证小步推进'
    })
  } else if (anonymized.length === 1) {
    matrix.push({
      dimension: '部分完成结论（降级模式）',
      positions: {
        [anonymized[0].label]: v1.slice(0, 220)
      },
      consensus: false,
      recommendation: '当前仅基于已完成分支生成汇总，可随时补跑超时方或切换替补补充对照'
    })
  }
  return {consensus, matrix}
}

function buildDegradedRetryOptions(fallbackState, mode) {
  const fallbackExec = fallbackState.fallback_executor || 'claude'
  const validMode = ['blind', 'review', 'parallel', 'local', 'target_agent'].includes(mode) ? mode : 'none'
  return [
    {
      action_id: 'retry_same',
      label: '重试失败/超时方',
      target_executor: null,
      mode: validMode
    },
    {
      action_id: 'switch_executor',
      label: `改派替补 ${fallbackExec} 补位`,
      target_executor: fallbackExec,
      mode: validMode
    },
    {
      action_id: 'switch_local',
      label: `基于已完成 (${fallbackState.completed_count}/${fallbackState.total_count}) 直接本地汇总`,
      target_executor: 'dsh',
      mode: 'local'
    }
  ]
}

export class JarvisOrchestrationEngine {
  constructor({
    jarvisLedger,
    quotaGuard,
    executors,
    timeoutMs = DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS * 1000,
    nowFn = () => Date.now()
  }) {
    this.jarvisLedger = jarvisLedger
    this.quotaGuard = quotaGuard
    this.executors = executors
    this.timeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS * 1000)
    this.nowFn = nowFn
    this.states = new Map()
  }

  getDirectivesCatalog() {
    return DIRECTIVE_AUTOCOMPLETE_CATALOG
  }

  /**
   * Checks budget/concurrency/quota floor BEFORE launching multi-agent orchestration (M2-06).
   */
  preflightBudgetAndQuota(directive, actionParams = {}) {
    const requestedConcurrency = Number(actionParams.max_concurrency || directive.max_concurrency || 1)
    if (directive.mode === 'parallel' && requestedConcurrency > DEFAULT_PARALLEL_MAX_CONCURRENCY && actionParams.confirm_high_concurrency !== true) {
      return {
        ok: false,
        needsConfirmation: true,
        code: 'PARALLEL_CONCURRENCY_EXCEEDS_LIMIT',
        reason: `@并行 请求并发数 ${requestedConcurrency} 超过默认安全上限 ${DEFAULT_PARALLEL_MAX_CONCURRENCY} 路，为防止打爆额度已挂起等待确认`
      }
    }

    const blocked = []
    for (const p of directive.participants || []) {
      const q = this.quotaGuard ? this.quotaGuard.evaluateExecutor(p.executor_id) : {eligible: true}
      if (!q.eligible) {
        blocked.push({executor_id: p.executor_id, reason: q.blocked_reason || q.note})
      }
    }
    if (blocked.length > 0 && actionParams.allow_quota_override !== true) {
      return {
        ok: false,
        needsConfirmation: false,
        code: 'ORCHESTRATION_QUOTA_PROTECTED',
        reason: `编排参与方命中 <20% 短窗熔断保护（${blocked.map(b => `${b.executor_id}: ${b.reason}`).join('；')}），已拦截启动防止耗尽核心池`,
        blocked
      }
    }

    return {ok: true}
  }

  async runOrchestration({task, directive, actionParams = {}}) {
    const started = this.nowFn()
    const effectiveTimeoutMs = Number(actionParams.timeout_ms) > 0
      ? Number(actionParams.timeout_ms)
      : (Number(actionParams.timeout_seconds) > 0 ? Number(actionParams.timeout_seconds) * 1000 : this.timeoutMs)

    if (directive.mode === 'blind') {
      return this._runBlind({task, directive, actionParams, timeoutMs: effectiveTimeoutMs, started})
    }
    if (directive.mode === 'review') {
      return this._runReview({task, directive, actionParams, timeoutMs: effectiveTimeoutMs, started})
    }
    if (directive.mode === 'parallel') {
      return this._runParallel({task, directive, actionParams, timeoutMs: effectiveTimeoutMs, started})
    }
    throw Object.assign(new Error(`不支持的编排模式: ${directive.mode}`), {status: 400, code: 'UNSUPPORTED_ORCHESTRATION_MODE'})
  }

  _rehydrateSavedStateFromTask(task) {
    const ov = task?.orchestration_view
    if (!ov || !['blind', 'review', 'parallel'].includes(ov.mode)) return null
    let directive = null
    try {
      directive = parseOrchestrationDirective(task.original_prompt)
    } catch {
      return null
    }
    const baseDir = this.jarvisLedger.taskWorkspaceDir(task.task_id)
    const participants = Array.isArray(ov.participants) ? ov.participants.map(p => ({...p})) : []
    const rawOutputs = participants.map(p => {
      if (p.output_ref && p.output_ref.startsWith('outputs/')) {
        const full = path.join(baseDir, p.output_ref)
        try {
          if (fs.existsSync(full)) return fs.readFileSync(full, 'utf8')
        } catch {}
      }
      return ''
    })
    const packets = participants.map((p, idx) => ({
      packet_id: `${task.task_id}-${ov.mode}-rehydrated-${idx + 1}`,
      participant_id: p.participant_id,
      role: p.role,
      executor_id: p.executor_id,
      channel: p.channel,
      model_id: p.model_id,
      isolated_workspace_dir: `workspaces/${task.task_id}/${ov.mode}-${idx + 1}`,
      shared_peer_context: null,
      visible_peers: [],
      prompt: directive.clean_prompt || task.original_prompt,
      attachments: (task.attachments || []).map(a => ({...a}))
    }))
    const artifactsByIdx = participants.map(p => (
      p.output_ref
        ? (task.final_result?.artifacts || []).find(a => a.storage_ref === p.output_ref) || null
        : null
    ))
    return {
      mode: ov.mode,
      directive,
      timeoutMs: Math.max(50, Number(ov.fallback_state?.timeout_seconds || DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS) * 1000),
      packets,
      participants,
      rawOutputs,
      artifactsByIdx
    }
  }

  async handleAction({task, action, targetExecutor = null, actionParams = {}}) {
    let saved = this.states.get(task.task_id)
    if (!saved) {
      saved = this._rehydrateSavedStateFromTask(task)
      if (saved) this.states.set(task.task_id, saved)
    }
    if (!saved) {
      throw Object.assign(new Error('该任务没有可恢复的编排上下文（可能已终结或非编排任务）'), {status: 409, code: 'ORCHESTRATION_STATE_MISSING'})
    }
    const started = this.nowFn()
    const effectiveTimeoutMs = Number(actionParams.timeout_ms) > 0 ? Number(actionParams.timeout_ms) : saved.timeoutMs

    if (action === 'revise_draft' && saved.mode === 'review') {
      return this._runReviewRevision({task, saved, timeoutMs: effectiveTimeoutMs, started})
    }

    if (action === 'continue_partial') {
      return this._finalizeWithSummarizer({
        task,
        saved,
        partialOverride: true,
        timeoutMs: effectiveTimeoutMs,
        started
      })
    }

    if (action === 'retry_failed' || action === 'switch_fallback') {
      const replacement = action === 'switch_fallback'
        ? (targetExecutor || saved.directive.fallback_chain?.[0] || 'claude')
        : null

      const nextParticipants = [...saved.participants]
      const failedIndices = nextParticipants
        .map((p, idx) => (p.status === 'failed' ? idx : -1))
        .filter(idx => idx >= 0)

      if (failedIndices.length === 0) {
        return this._finalizeWithSummarizer({task, saved, partialOverride: false, timeoutMs: effectiveTimeoutMs, started})
      }

      // Re-run ONLY failed branches, preserving every already-completed branch (M2-03, M2-06)
      await Promise.all(failedIndices.map(async idx => {
        const orig = nextParticipants[idx]
        const nextExec = replacement || orig.executor_id
        const nextChannel = nextExec === 'gemini' ? 'agy' : (nextExec === 'dsh' ? 'local-loopback' : (nextExec === 'claude' ? 'agy' : 'magpie'))
        const packet = {
          ...saved.packets[idx],
          executor_id: nextExec,
          channel: nextChannel,
          isolated_workspace_dir: `workspaces/${task.task_id}/${saved.mode}-retry-${idx + 1}`
        }
        const res = await this._runSingleBranch({
          task,
          mode: saved.mode,
          participant: {...orig, executor_id: nextExec, channel: nextChannel},
          packet,
          timeoutMs: effectiveTimeoutMs,
          isLocalOnly: false
        })
        nextParticipants[idx] = res.participant
        saved.rawOutputs[idx] = res.rawOutput
        saved.artifactsByIdx[idx] = res.artifact
      }))

      saved.participants = nextParticipants
      return this._evaluateAndFinalize({task, saved, timeoutMs: effectiveTimeoutMs, started})
    }

    throw Object.assign(new Error(`未知编排操作: ${action}`), {status: 400, code: 'UNKNOWN_ORCHESTRATION_ACTION'})
  }

  async _runBlind({task, directive, actionParams, timeoutMs, started}) {
    const packets = createBlindIsolationPackets({
      taskId: task.task_id,
      cleanPrompt: directive.clean_prompt,
      attachments: task.attachments || [],
      directive
    })

    // Physically create distinct workspace dirs per blind side to enforce context isolation (M2-02 / W-07)
    for (const pkt of packets) {
      const fullDir = path.join(this.jarvisLedger.taskWorkspaceDir(task.task_id), pkt.isolated_workspace_dir)
      fs.mkdirSync(fullDir, {recursive: true})
    }

    const branchResults = await Promise.all(packets.map((packet, idx) => {
      const pSpec = directive.participants[idx]
      return this._runSingleBranch({
        task,
        mode: 'blind',
        participant: pSpec,
        packet,
        timeoutMs,
        isLocalOnly: false
      })
    }))

    const saved = {
      mode: 'blind',
      directive,
      timeoutMs,
      packets,
      participants: branchResults.map(r => r.participant),
      rawOutputs: branchResults.map(r => r.rawOutput),
      artifactsByIdx: branchResults.map(r => r.artifact)
    }
    this.states.set(task.task_id, saved)
    return this._evaluateAndFinalize({task, saved, timeoutMs, started})
  }

  async _runReview({task, directive, timeoutMs, started}) {
    const authorSpec = directive.participants[0]
    const reviewerSpec = directive.participants[1]
    const authorPacket = {
      packet_id: `${task.task_id}-review-author`,
      participant_id: authorSpec.participant_id,
      executor_id: authorSpec.executor_id,
      channel: authorSpec.channel,
      model_id: authorSpec.model_id,
      isolated_workspace_dir: `workspaces/${task.task_id}/review-author`,
      shared_peer_context: null,
      visible_peers: [],
      prompt: directive.clean_prompt,
      attachments: (task.attachments || []).map(a => ({...a}))
    }
    const authorRes = await this._runSingleBranch({
      task,
      mode: 'review',
      participant: authorSpec,
      packet: authorPacket,
      timeoutMs,
      isLocalOnly: false
    })

    const reviewPrompt = authorRes.participant.status === 'completed'
      ? `请以严格只读评审官身份审查以下主作者方案，按 P0(阻塞)/P1(严重)/P2(建议) 列出分级问题清单并给出修改建议：\n\n原需求：${directive.clean_prompt}\n\n主作者初稿：\n${authorRes.rawOutput}`
      : directive.clean_prompt

    const reviewerPacket = {
      packet_id: `${task.task_id}-review-reviewer`,
      participant_id: reviewerSpec.participant_id,
      executor_id: reviewerSpec.executor_id,
      channel: reviewerSpec.channel,
      model_id: reviewerSpec.model_id,
      isolated_workspace_dir: `workspaces/${task.task_id}/review-readonly`,
      shared_peer_context: null,
      visible_peers: ['author_1'],
      prompt: reviewPrompt,
      attachments: []
    }
    const reviewerRes = authorRes.participant.status === 'completed'
      ? await this._runSingleBranch({
          task,
          mode: 'review',
          participant: reviewerSpec,
          packet: reviewerPacket,
          timeoutMs,
          isLocalOnly: false
        })
      : {
          participant: {
            participant_id: reviewerSpec.participant_id,
            role: reviewerSpec.role,
            executor_id: reviewerSpec.executor_id,
            channel: reviewerSpec.channel,
            model_id: reviewerSpec.model_id,
            status: 'failed',
            isolated_context: true,
            duration_ms: 0,
            quota_usage: null,
            error_code: 'AUTHOR_FAILED_SKIPPED_REVIEW',
            output_ref: null
          },
          rawOutput: '',
          artifact: null
        }

    const saved = {
      mode: 'review',
      directive,
      timeoutMs,
      packets: [authorPacket, reviewerPacket],
      participants: [authorRes.participant, reviewerRes.participant],
      rawOutputs: [authorRes.rawOutput, reviewerRes.rawOutput],
      artifactsByIdx: [authorRes.artifact, reviewerRes.artifact]
    }
    this.states.set(task.task_id, saved)
    return this._evaluateAndFinalize({task, saved, timeoutMs, started})
  }

  async _runReviewRevision({task, saved, timeoutMs, started}) {
    const authorSpec = saved.directive.participants[0]
    const authorDraft = saved.rawOutputs[0] || ''
    const reviewFindings = saved.rawOutputs[1] || ''
    const revisePacket = {
      ...saved.packets[0],
      packet_id: `${task.task_id}-review-revise`,
      prompt: `请根据评审官的分级问题清单修订初稿，解决所有 P0/P1 问题并输出修订后终稿：\n\n原需求：${saved.directive.clean_prompt}\n\n初稿：\n${authorDraft}\n\n评审意见：\n${reviewFindings}`
    }
    const revised = await this._runSingleBranch({
      task,
      mode: 'review',
      participant: {...authorSpec, participant_id: `author_rev_${saved.participants.length + 1}`, role: 'author'},
      packet: revisePacket,
      timeoutMs,
      isLocalOnly: false
    })
    saved.participants.push(revised.participant)
    saved.rawOutputs.push(revised.rawOutput)
    saved.artifactsByIdx.push(revised.artifact)
    return this._finalizeWithSummarizer({task, saved, partialOverride: false, timeoutMs, started})
  }

  async _runParallel({task, directive, actionParams, timeoutMs, started}) {
    const maxConc = Math.min(
      DEFAULT_PARALLEL_MAX_CONCURRENCY,
      Math.max(1, Number(actionParams.max_concurrency || directive.max_concurrency || DEFAULT_PARALLEL_MAX_CONCURRENCY))
    )
    const subtasks = splitParallelSubtasks(directive.clean_prompt, maxConc)
    const pool = directive.participants || []
    const packets = subtasks.map((st, idx) => {
      const pSpec = pool[idx % pool.length] || BLIND_DEFAULT_CONFIG.sideA
      return {
        packet_id: `${task.task_id}-parallel-${idx + 1}`,
        participant_id: `worker_${idx + 1}`,
        role: 'worker',
        subtask_title: st.title,
        executor_id: pSpec.executor_id,
        channel: pSpec.channel,
        model_id: pSpec.model_id,
        isolated_workspace_dir: `workspaces/${task.task_id}/parallel-${idx + 1}`,
        shared_peer_context: null,
        visible_peers: [],
        prompt: st.prompt,
        attachments: (task.attachments || []).map(a => ({...a}))
      }
    })

    const branchResults = await Promise.all(packets.map(pkt => this._runSingleBranch({
      task,
      mode: 'parallel',
      participant: pkt,
      packet: pkt,
      timeoutMs,
      isLocalOnly: false
    })))

    const saved = {
      mode: 'parallel',
      directive,
      timeoutMs,
      packets,
      participants: branchResults.map(r => r.participant),
      rawOutputs: branchResults.map(r => r.rawOutput),
      artifactsByIdx: branchResults.map(r => r.artifact)
    }
    this.states.set(task.task_id, saved)
    return this._evaluateAndFinalize({task, saved, timeoutMs, started})
  }

  async _runSingleBranch({task, mode, participant, packet, timeoutMs, isLocalOnly}) {
    const branchStart = this.nowFn()
    if (isLocalOnly && isCloudExecutorId(participant.executor_id)) {
      throw Object.assign(
        new Error(`@本地 隐私模式硬拦截：禁止调用云端执行者 ${participant.executor_id}`),
        {code: 'LOCAL_PRIVACY_EGRESS_BLOCKED', status: 403}
      )
    }

    try {
      const syntheticTask = {
        ...task,
        original_prompt: packet.prompt
      }
      const execPromise = this.executors.executeCapability({
        task: syntheticTask,
        capabilityId: 'agent.qa.answer',
        executorId: participant.executor_id,
        args: {
          orchestration_mode: mode,
          participant_id: participant.participant_id,
          role: participant.role,
          isolated_workspace_dir: packet.isolated_workspace_dir,
          shared_peer_context: packet.shared_peer_context,
          visible_peers: packet.visible_peers,
          local_only_hard_block: isLocalOnly
        },
        nowMs: this.nowFn()
      })
      const execRes = await withHardTimeout(execPromise, timeoutMs, `${participant.executor_id}(${participant.participant_id})`)
      const dur = Math.max(1, this.nowFn() - branchStart)
      const content = String(execRes?.summary_markdown || '').trim()
      const artifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
        filename: `${mode}-${participant.participant_id}-${participant.executor_id}.md`,
        kind: 'markdown',
        mimeType: 'text/markdown',
        content
      })
      const q = execRes?.quota_usage || {}
      return {
        participant: {
          participant_id: participant.participant_id,
          role: participant.role,
          executor_id: participant.executor_id,
          channel: participant.channel || 'magpie',
          model_id: participant.model_id ?? null,
          status: 'completed',
          isolated_context: true,
          duration_ms: dur,
          quota_usage: {
            participant_id: participant.participant_id,
            executor_id: participant.executor_id,
            pool_name: q.pool_name || `${participant.executor_id}-${participant.channel || 'default'}`,
            input_tokens: Number(q.input_tokens || 0),
            output_tokens: Number(q.output_tokens || 0),
            estimated_cost_usd: Number(q.estimated_cost_usd || 0),
            quota_pct_delta: Number(q.quota_pct_delta || 0),
            duration_ms: dur
          },
          error_code: null,
          output_ref: artifact.storage_ref
        },
        rawOutput: content,
        artifact
      }
    } catch (err) {
      const dur = Math.max(1, this.nowFn() - branchStart)
      const errCode = err?.timedOut ? `PARTICIPANT_TIMEOUT_${Math.round(timeoutMs / 1000)}S` : (err?.code || 'PARTICIPANT_FAILED')
      return {
        participant: {
          participant_id: participant.participant_id,
          role: participant.role,
          executor_id: participant.executor_id,
          channel: participant.channel || 'magpie',
          model_id: participant.model_id ?? null,
          status: 'failed',
          isolated_context: true,
          duration_ms: dur,
          quota_usage: null,
          error_code: errCode,
          output_ref: null
        },
        rawOutput: '',
        artifact: null
      }
    }
  }

  async _evaluateAndFinalize({task, saved, timeoutMs, started}) {
    const fallbackState = evaluateOrchestrationFallback({
      participants: saved.participants,
      timeoutSeconds: Math.max(10, Math.round(timeoutMs / 1000)),
      fallbackExecutor: saved.directive.fallback_chain?.[0] || 'claude'
    })

    if (fallbackState.degraded) {
      const totalDuration = Math.max(1, this.nowFn() - started)
      const quotaUsage = aggregateQuotaUsage(saved.participants, null, totalDuration)
      const badge = saved.mode === 'blind'
        ? `双盲物理隔离 · 仅完成 ${fallbackState.completed_count}/${fallbackState.total_count}（已触发超时/失败降级）`
        : `${saved.directive.primary_prefix} 编排 · 仅完成 ${fallbackState.completed_count}/${fallbackState.total_count}（可局部重试或换替补）`

      const orchView = {
        contract_version: JARVIS_CONTRACT_VERSION,
        mode: saved.mode,
        isolation_verified: true,
        isolation_badge_text: badge,
        anonymized_labels: saved.mode === 'blind' ? [...BLIND_DEFAULT_CONFIG.summarizer.anonymized_labels] : [],
        participants: saved.participants,
        summarizer_executor: saved.directive.summarizer?.executor_id || 'dsh',
        summarizer_status: 'awaiting_confirmation',
        summary_markdown: null,
        consensus_points: [],
        divergence_matrix: [],
        raw_outputs_expandable: true,
        fallback_state: fallbackState
      }

      return {
        status: 'failed',
        orchestration_view: orchView,
        quota_usage: quotaUsage,
        failure_info: {
          category: 'timeout',
          code: 'ORCHESTRATION_PARTIAL_DEGRADED',
          reason_text: fallbackState.status_banner,
          retry_options: buildDegradedRetryOptions(fallbackState, saved.mode)
        },
        artifacts: saved.artifactsByIdx.filter(Boolean)
      }
    }

    return this._finalizeWithSummarizer({task, saved, partialOverride: false, timeoutMs, started})
  }

  async _finalizeWithSummarizer({task, saved, partialOverride, timeoutMs, started}) {
    const completedEntries = saved.participants
      .map((p, idx) => ({p, content: saved.rawOutputs[idx] || ''}))
      .filter(x => x.p.status === 'completed' && x.content)

    const anonymized = saved.mode === 'blind'
      ? anonymizeBlindOutputs(completedEntries.map(x => ({content: x.content})))
      : completedEntries.map((x, idx) => ({label: `${x.p.role}(${x.p.executor_id})`, content: x.content}))

    // Run local DSH summarizer (strictly local-loopback, 0 cloud egress)
    const sumStart = this.nowFn()
    const summaryPromptLines = [
      `你是本地匿名汇总引擎（dsh），请基于以下${saved.mode === 'blind' ? '去标识化双盲观点（严禁泄露模型名）' : '多方执行产出'}生成统一结论、共识点与分歧对照：`,
      `原需求：${saved.directive.clean_prompt}`
    ]
    for (const item of anonymized) {
      summaryPromptLines.push(`\n### ${item.label}\n${item.content}`)
    }

    let summaryMarkdown = ''
    let summarizerUsage = null
    try {
      const sumRes = await withHardTimeout(
        this.executors.executeCapability({
          task: {...task, original_prompt: summaryPromptLines.join('\n')},
          capabilityId: 'agent.qa.answer',
          executorId: 'dsh',
          args: {
            orchestration_mode: saved.mode,
            role: 'local_summarizer',
            local_only_hard_block: true,
            anonymized_inputs: anonymized
          },
          nowMs: this.nowFn()
        }),
        timeoutMs,
        'dsh(local_summarizer)'
      )
      const sumDur = Math.max(1, this.nowFn() - sumStart)
      summaryMarkdown = String(sumRes?.summary_markdown || '').trim()
      const sq = sumRes?.quota_usage || {}
      summarizerUsage = {
        participant_id: 'local_summarizer',
        executor_id: 'dsh',
        pool_name: sq.pool_name || 'dsh-local',
        input_tokens: Number(sq.input_tokens || 0),
        output_tokens: Number(sq.output_tokens || 0),
        estimated_cost_usd: Number(sq.estimated_cost_usd || 0),
        quota_pct_delta: Number(sq.quota_pct_delta || 0),
        duration_ms: sumDur
      }
    } catch {
      summaryMarkdown = `已完成 ${completedEntries.length}/${saved.participants.length} 分支执行（本地汇总降级为结构化拼装）。`
    }

    const {consensus, matrix} = buildComparisonFromAnonymous(anonymized, saved.mode)
    if (partialOverride) {
      summaryMarkdown = `> **部分完成降级汇总（已完成 ${completedEntries.length}/${saved.participants.length}）**\n\n${summaryMarkdown}`
    }

    const summaryArtifact = this.jarvisLedger.writeOutputArtifact(task.task_id, {
      filename: `${saved.mode}-summary.md`,
      kind: 'report',
      mimeType: 'text/markdown',
      content: summaryMarkdown
    })

    const totalDuration = Math.max(1, this.nowFn() - started)
    const quotaUsage = aggregateQuotaUsage(saved.participants, summarizerUsage, totalDuration)
    const fallbackState = evaluateOrchestrationFallback({
      participants: saved.participants,
      timeoutSeconds: Math.max(10, Math.round(timeoutMs / 1000)),
      fallbackExecutor: saved.directive.fallback_chain?.[0] || 'claude'
    })
    if (partialOverride) {
      fallbackState.degraded = false
      fallbackState.available_actions = []
      fallbackState.status_banner = `已按用户选择基于已完成 ${completedEntries.length}/${saved.participants.length} 分支完成本地 dsh 汇总`
    }

    const badge = saved.mode === 'blind'
      ? `双盲物理隔离 · ${saved.participants.map(p => `${p.executor_id}(${p.channel})`).join(' + ')} 互不可见 · 本地 dsh 匿名汇总`
      : (saved.mode === 'review'
        ? `异构评审流程 · 主作者 ${saved.participants[0]?.executor_id} → 评审官 ${saved.participants[1]?.executor_id}`
        : `并发拆单合流 · ${saved.participants.length} 路隔离执行（<=4 路护栏）· 本地 dsh 汇总`)

    const orchView = {
      contract_version: JARVIS_CONTRACT_VERSION,
      mode: saved.mode,
      isolation_verified: true,
      isolation_badge_text: badge,
      anonymized_labels: saved.mode === 'blind' ? anonymized.map(a => a.label) : [],
      participants: saved.participants,
      summarizer_executor: 'dsh',
      summarizer_status: 'completed',
      summary_markdown: summaryMarkdown,
      consensus_points: consensus,
      divergence_matrix: matrix,
      raw_outputs_expandable: true,
      fallback_state: fallbackState
    }

    return {
      status: 'completed',
      orchestration_view: orchView,
      summary_markdown: summaryMarkdown,
      comparison_matrix: matrix,
      quota_usage: quotaUsage,
      artifacts: [...saved.artifactsByIdx.filter(Boolean), summaryArtifact]
    }
  }
}
