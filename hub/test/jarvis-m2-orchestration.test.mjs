import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createJarvisRuntime} from '../src/jarvis/index.mjs'

function makeM2Runtime(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m2-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  const db = new DatabaseSync(path.join(dir, 'jarvis-m2.db'))
  t.after(() => db.close())
  const runtime = createJarvisRuntime({
    db,
    rootDir: dir,
    epoch: 'jarvis-m2-epoch',
    ...opts
  })
  return {dir, db, runtime}
}

test('M2-02: @双盲 enforces physical isolation (DEC-03 Plan A1: Codex + Gemini[agy] -> local dsh) with per-participant quota & divergence matrix', async t => {
  const calls = []
  const {runtime} = makeM2Runtime(t, {
    agentRunner: async ({targetAgent, channel, args, task}) => {
      calls.push({targetAgent, channel, args, prompt: task.original_prompt})
      if (args.role === 'local_summarizer') {
        assert.equal(targetAgent, 'dsh')
        assert.equal(args.local_only_hard_block, true)
        assert.deepEqual(args.anonymized_inputs.map(x => x.label), ['观点 1', '观点 2'])
        assert.ok(!task.original_prompt.includes('codex'), 'Blind summarizer prompt must be anonymized')
        return {
          summary_markdown: '本地 dsh 匿名汇总结论：推荐采用方案 A 主干，结合方案 B 的离线清理兜底。',
          pool_name: 'dsh-local',
          input_tokens: 420,
          output_tokens: 180,
          estimated_cost_usd: 0,
          quota_pct_delta: 0
        }
      }
      assert.equal(args.shared_peer_context, null, 'Blind branch must not see peer context')
      assert.deepEqual(args.visible_peers, [], 'Blind branch visible_peers must be empty')
      if (targetAgent === 'codex') {
        return {
          summary_markdown: '方案 A 主张采用单调 seq + 立即释放中继附件以降低存储占用。',
          pool_name: 'codex-magpie',
          input_tokens: 1200,
          output_tokens: 600,
          estimated_cost_usd: 0.025,
          quota_pct_delta: 0.2
        }
      }
      if (targetAgent === 'gemini') {
        assert.equal(channel, 'agy', 'DEC-03 Plan A1 requires Gemini via local agy channel')
        return {
          summary_markdown: '方案 B 主张采用单调 seq + 保留 7 天加密离线队列以防弱网丢图。',
          pool_name: 'antigravity',
          input_tokens: 1100,
          output_tokens: 700,
          estimated_cost_usd: 0,
          quota_pct_delta: 0.3
        }
      }
      return {summary_markdown: 'ok'}
    }
  })

  const res = await runtime.service.submitTask({
    prompt: '@双盲 对比本地缓存方案 A 和方案 B 的一致性风险',
    sourceSurface: 'mac'
  })
  assert.equal(res.task.status, 'completed')
  assert.equal(res.task.routing_decision.orchestration_mode, 'blind')
  assert.equal(res.task.orchestration_view.isolation_verified, true)
  assert.equal(res.task.orchestration_view.participants.length, 2)
  assert.equal(res.task.orchestration_view.summarizer_executor, 'dsh')
  assert.equal(res.task.orchestration_view.raw_outputs_expandable, true)
  assert.ok(res.task.orchestration_view.consensus_points.length >= 1)
  assert.ok(res.task.orchestration_view.divergence_matrix.length >= 1)

  // Verify distinct physical workspace directories were created for side_a and side_b
  const blindCalls = calls.filter(c => c.args.role !== 'local_summarizer')
  assert.equal(blindCalls.length, 2)
  assert.notEqual(blindCalls[0].args.isolated_workspace_dir, blindCalls[1].args.isolated_workspace_dir)

  // Per-participant quota breakdown aggregated cleanly (codex + gemini + local dsh)
  assert.equal(res.task.quota_usage.breakdown.length, 3)
  assert.equal(res.task.quota_usage.input_tokens, 1200 + 1100 + 420)
  assert.equal(res.task.quota_usage.output_tokens, 600 + 700 + 180)
  assert.equal(res.task.quota_usage.estimated_cost_usd, 0.025)
})

test('M2-06: @双盲 1/2 timeout degradation offers 3 recovery actions and switch_fallback (Claude) preserves completed Codex branch', async t => {
  let codexCount = 0
  let claudeCount = 0
  const {runtime} = makeM2Runtime(t, {
    orchestrationTimeoutMs: 80,
    agentRunner: async ({targetAgent, args}) => {
      if (args.role === 'local_summarizer') {
        return {summary_markdown: '本地 dsh 汇总（Codex + Claude 替补）：已收敛一致方案。', input_tokens: 100, output_tokens: 80}
      }
      if (targetAgent === 'codex') {
        codexCount += 1
        return {summary_markdown: 'Codex 独立评估已完成', input_tokens: 500, output_tokens: 300, estimated_cost_usd: 0.01}
      }
      if (targetAgent === 'gemini') {
        // Simulate 180s timeout hang
        await new Promise(r => setTimeout(r, 400))
        return {summary_markdown: 'too late'}
      }
      if (targetAgent === 'claude') {
        claudeCount += 1
        return {summary_markdown: 'Claude 替补独立评估已完成', input_tokens: 450, output_tokens: 280, estimated_cost_usd: 0.012}
      }
      return {summary_markdown: 'ok'}
    }
  })

  const first = await runtime.service.submitTask({
    prompt: '/blind 评估自建 Go 中继与 Tailscale 架构差异',
    sourceSurface: 'mac'
  })
  assert.equal(first.task.status, 'failed')
  assert.equal(first.task.failure_info.code, 'ORCHESTRATION_PARTIAL_DEGRADED')
  assert.equal(first.task.orchestration_view.fallback_state.degraded, true)
  assert.equal(first.task.orchestration_view.fallback_state.completed_count, 1)
  assert.equal(first.task.orchestration_view.fallback_state.total_count, 2)
  assert.deepEqual(
    first.task.orchestration_view.fallback_state.available_actions,
    ['retry_failed', 'switch_fallback', 'continue_partial']
  )
  assert.equal(codexCount, 1)

  // Switch ONLY the timed-out Gemini branch to fallback Claude (must NOT re-run completed Codex!)
  const recovered = await runtime.service.handleOrchestrationAction(first.task.task_id, {
    action: 'switch_fallback',
    targetExecutor: 'claude'
  })
  assert.equal(recovered.task.status, 'completed')
  assert.equal(codexCount, 1, 'Completed Codex branch must be preserved and NOT re-run')
  assert.equal(claudeCount, 1, 'Fallback Claude must fill the failed slot')
  assert.equal(recovered.task.orchestration_view.fallback_state.degraded, false)

  // Also test continue_partial directly on a fresh degraded task
  const second = await runtime.service.submitTask({
    prompt: '@双盲 对比方案 X 与方案 Y',
    sourceSurface: 'web'
  })
  assert.equal(second.task.status, 'failed')
  const partialDone = await runtime.service.retryTask(second.task.task_id, {actionId: 'continue_partial'})
  assert.equal(partialDone.task.status, 'completed')
  assert.ok(partialDone.task.final_result.summary_markdown.includes('部分完成降级汇总'))
})

test('M2-03: @评审 supports author -> reviewer -> 1-click revise_draft, and @并行 enforces <=4 cap + partial retry', async t => {
  let worker2Attempts = 0
  let worker1Attempts = 0
  const {runtime} = makeM2Runtime(t, {
    agentRunner: async ({targetAgent, args}) => {
      if (args.role === 'local_summarizer') {
        return {summary_markdown: '汇总完成', input_tokens: 50, output_tokens: 50}
      }
      if (args.orchestration_mode === 'review') {
        if (args.participant_id?.startsWith('author_rev_')) return {summary_markdown: '主作者修订终稿 v2（已解决全部 P0/P1）', input_tokens: 260, output_tokens: 200}
        if (args.role === 'author') return {summary_markdown: '主作者初稿 v1', input_tokens: 200, output_tokens: 150}
        if (args.role === 'reviewer') return {summary_markdown: 'P0: 缺少超时降级；P1: 需补齐脱敏测试', input_tokens: 220, output_tokens: 140}
      }
      if (args.orchestration_mode === 'parallel') {
        if (args.participant_id === 'worker_1') {
          worker1Attempts += 1
          return {summary_markdown: '子任务 1 架构分析完成', input_tokens: 100, output_tokens: 80}
        }
        if (args.participant_id === 'worker_2') {
          worker2Attempts += 1
          if (worker2Attempts === 1) throw Object.assign(new Error('模拟子任务 2 偶发 429'), {code: 'UPSTREAM_429'})
          return {summary_markdown: '子任务 2 重试成功', input_tokens: 100, output_tokens: 80}
        }
        return {summary_markdown: '子任务 3 验证清单完成', input_tokens: 100, output_tokens: 80}
      }
      return {summary_markdown: `ok-${targetAgent}`}
    }
  })

  // 1. @评审 author -> reviewer -> revise_draft
  const rev = await runtime.service.submitTask({prompt: '@评审 设计权限审批令牌校验器', sourceSurface: 'mac'})
  assert.equal(rev.task.status, 'completed')
  assert.equal(rev.task.orchestration_view.mode, 'review')
  assert.equal(rev.task.orchestration_view.participants.length, 2)
  const revised = await runtime.service.handleOrchestrationAction(rev.task.task_id, {action: 'revise_draft'})
  assert.equal(revised.task.status, 'completed')
  assert.equal(revised.task.orchestration_view.participants.length, 3)

  // 2. @并行 >4 concurrency triggers L2 awaiting_confirmation
  const overCap = await runtime.service.submitTask({
    prompt: '@并行 子任务A；子任务B；子任务C；子任务D；子任务E',
    sourceSurface: 'mac',
    actionParams: {max_concurrency: 6}
  })
  assert.equal(overCap.task.status, 'awaiting_confirmation')
  assert.equal(overCap.task.pending_confirmation.risk_level, 'L2')

  // 3. @并行 normal 3-way with single failure -> retry_failed re-runs ONLY worker_2
  const par = await runtime.service.submitTask({prompt: '@并行 分析架构；排查风险；编写清单', sourceSurface: 'mac'})
  assert.equal(par.task.status, 'failed')
  assert.equal(worker1Attempts, 1)
  assert.equal(worker2Attempts, 1)
  const parFixed = await runtime.service.handleOrchestrationAction(par.task.task_id, {action: 'retry_failed'})
  assert.equal(parFixed.task.status, 'completed')
  assert.equal(worker1Attempts, 1, 'Completed worker_1 must NOT be re-run')
  assert.equal(worker2Attempts, 2, 'Only failed worker_2 must be retried')
})

test('M2-04: @本地 enforces 0-byte cloud egress at routing + executor layers, and @指定 refuses silent swap', async t => {
  const cloudCalls = []
  const {runtime} = makeM2Runtime(t, {
    getLiveQuotas: () => ({
      collected_at: '2026-12-09T01:00:00Z',
      pools: [{provider: 'codex', windows: [{name: '5h', remaining_pct: 12, resets_at_utc: '2026-12-09T04:00:00Z'}]}]
    }),
    agentRunner: async ({targetAgent}) => {
      if (targetAgent !== 'dsh') cloudCalls.push(targetAgent)
      return {summary_markdown: `local-reply-from-${targetAgent}`, input_tokens: 40, output_tokens: 30}
    }
  })

  // 1. @本地 runs strictly on local dsh and produces green privacy badge
  const localOk = await runtime.service.submitTask({
    prompt: '@本地 总结这段敏感账单与内部配置摘要',
    sourceSurface: 'mac'
  })
  assert.equal(localOk.task.status, 'completed')
  assert.equal(localOk.task.routing_decision.target_executor, 'dsh')
  assert.equal(localOk.task.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false)
  assert.ok(localOk.task.orchestration_view.isolation_badge_text.includes('本地隐私模式'))
  assert.equal(cloudCalls.length, 0)

  // 2. Direct executor-layer guard blocks any cloud executor when local_only_hard_block=true
  await assert.rejects(
    () => runtime.executors.executeCapability({
      task: localOk.task,
      capabilityId: 'agent.qa.answer',
      executorId: 'codex',
      args: {local_only_hard_block: true}
    }),
    err => err.code === 'LOCAL_PRIVACY_EGRESS_BLOCKED'
  )
  assert.equal(cloudCalls.length, 0)

  // 3. @本地 with cloud-only capability (image_gen) explicitly blocks and asks user instead of silently uploading
  const localImg = await runtime.service.submitTask({
    prompt: '@本地 画一张海报图片',
    sourceSurface: 'mac'
  })
  assert.equal(localImg.task.status, 'failed')
  assert.equal(localImg.task.failure_info.code, 'LOCAL_CAPABILITY_INSUFFICIENT')
  assert.equal(cloudCalls.length, 0)

  // 4. @codex when Codex is <20% protected fails cleanly without silently swapping
  const strictCodex = await runtime.service.submitTask({
    prompt: '@codex 重构解析模块',
    sourceSurface: 'mac'
  })
  assert.equal(strictCodex.task.status, 'failed')
  assert.equal(strictCodex.task.routing_decision.target_executor, 'codex')
  assert.equal(strictCodex.task.routing_decision.manual_override, true)
  assert.equal(cloudCalls.length, 0)

  // 5. Directives catalog exposes all 5 orchestration modes for autocomplete
  const catalog = runtime.service.getDirectivesCatalog()
  assert.ok(catalog.some(d => d.trigger === '@双盲' && d.aliases.includes('/blind')))
  assert.ok(catalog.some(d => d.trigger === '@评审' && d.aliases.includes('/review')))
  assert.ok(catalog.some(d => d.trigger === '@并行' && d.aliases.includes('/parallel')))
  assert.ok(catalog.some(d => d.trigger === '@本地' && d.aliases.includes('/local')))

  // 6. M2 Audit: @双盲 preflight blocks when a participant hits <20% short-window protection
  const blockedBlind = await runtime.service.submitTask({
    prompt: '@双盲 对比数据库方案',
    sourceSurface: 'mac'
  })
  assert.equal(blockedBlind.task.status, 'failed')
  assert.equal(blockedBlind.task.failure_info.code, 'ORCHESTRATION_QUOTA_PROTECTED')

  // 7. M2 Audit: Restart-resilient recovery works even after clearing in-memory orchestration states
  const {runtime: r2} = makeM2Runtime(t, {
    orchestrationTimeoutMs: 60,
    agentRunner: async ({targetAgent, args}) => {
      if (args.role === 'local_summarizer') return {summary_markdown: '重启后仍成功本地汇总', input_tokens: 30, output_tokens: 30}
      if (targetAgent === 'gemini') {
        await new Promise(r => setTimeout(r, 300))
        return {summary_markdown: 'late'}
      }
      return {summary_markdown: `ok-${targetAgent}`, input_tokens: 50, output_tokens: 40}
    }
  })
  const deg = await r2.service.submitTask({prompt: '@双盲 演练跨重启恢复', sourceSurface: 'mac'})
  assert.equal(deg.task.status, 'failed')
  r2.service.orchestrationEngine.states.clear() // Simulate Hub restart wiping memory!
  const afterRestart = await r2.service.handleOrchestrationAction(deg.task.task_id, {action: 'switch_fallback', targetExecutor: 'claude'})
  assert.equal(afterRestart.task.status, 'completed')
  assert.ok(afterRestart.task.final_result.summary_markdown.includes('重启后仍成功本地汇总'))
})
