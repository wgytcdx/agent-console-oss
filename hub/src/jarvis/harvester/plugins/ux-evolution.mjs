import fs from 'node:fs'
import path from 'node:path'
import {parseJsonFromLlmText} from '../llm-client.mjs'
import {expandUserPath} from '../../safe-path.mjs'

const INTENSITY_LIMITS = Object.freeze({
  standard: {days: 3, maxSessions: 20, batchSize: 10, maxSourceFiles: 2},
  deep: {days: 7, maxSessions: 50, batchSize: 12, maxSourceFiles: 4},
  burn_expiring: {days: 14, maxSessions: 100, batchSize: 15, maxSourceFiles: 6}
})

const CANDIDATE_JARVIS_MODULES = Object.freeze([
  'hub/src/jarvis/service.mjs',
  'hub/src/jarvis/router.mjs',
  'hub/src/jarvis/core-tools.mjs',
  'hub/src/jarvis/harness-dispatcher.mjs',
  'hub/src/jarvis/permissions.mjs',
  'hub/src/jarvis/butler-daemon.mjs',
  'hub/src/jarvis/browser-controller.mjs',
  'hub/src/jarvis/soul-compiler.mjs'
])

function pickRelevantSourceSnippets(repoAbs, painPointsText, maxFiles = 4) {
  const text = String(painPointsText || '').toLowerCase()
  const scored = CANDIDATE_JARVIS_MODULES.map(rel => {
    const full = path.join(repoAbs, rel)
    if (!fs.existsSync(full)) return null
    let score = 1
    if (/路由|模型|换路|harness|relay|慢|超时/.test(text) && /router|harness-dispatcher|service/.test(rel)) score += 5
    if (/审批|确认|权限|弹窗|ttl/.test(text) && /permissions|service/.test(rel)) score += 5
    if (/工具|搜索|剪贴板|文件|下载|browser|网页/.test(text) && /core-tools|browser-controller/.test(rel)) score += 5
    if (/管家|定时|日程|资产|额度|butler/.test(text) && /butler-daemon/.test(rel)) score += 5
    if (/人设|啰嗦|风格|格式|soul|回复/.test(text) && /soul-compiler|service/.test(rel)) score += 5
    return {rel, full, score}
  }).filter(Boolean)

  scored.sort((a, b) => b.score - a.score)
  const out = []
  for (const item of scored.slice(0, maxFiles)) {
    try {
      const raw = fs.readFileSync(item.full, 'utf8')
      out.push({rel: item.rel, excerpt: raw.slice(0, 3200)})
    } catch {}
  }
  return out
}

/**
 * Direction #4 (replaces toy benchmarks):
 * Real Conversation QA & Jarvis Product Self-Evolution Officer.
 * Replays recent real Jarvis sessions & failed/rejected tasks, cross-references real source code,
 * and produces 4-section proposals (为什么改 / 怎么改 / 有什么效果 / 是否有风险) ready for auto Draft PR.
 */
export function createUxEvolutionPlugin() {
  return {
    id: 'ux_evolution',
    name: '真实会话复盘与体验自进化',
    description: '深度复盘近 7–14 天真实 Jarvis 对话与失败/打回任务，结合源码定位体验根因，自动按「为什么改/怎么改/有什么效果/是否有风险」提 PR',
    priority: 40,
    estimatedCostPct: 18,

    async run({nowMs, policy, homeDir, llmClient, jarvisLedger, hubLedger}) {
      const intensity = String(policy.intensity || 'deep')
      const tier = INTENSITY_LIMITS[intensity] || INTENSITY_LIMITS.deep
      const sinceMs = nowMs - tier.days * 86_400_000

      const recentJarvis = typeof jarvisLedger?.listTasks === 'function'
        ? jarvisLedger.listTasks({limit: tier.maxSessions}).filter(t => {
            const ts = Date.parse(t.updated_at || t.created_at || '')
            return Number.isFinite(ts) && ts >= sinceMs
          })
        : []

      const failedOrRejectedHub = typeof hubLedger?.list === 'function'
        ? hubLedger.list().filter(t => {
            const ts = Date.parse(t.updated_at || t.created_at || '')
            const hasFriction = Number(t.reject_count || 0) > 0 || t.status === '已打回' || Boolean(t.review_note)
            return Number.isFinite(ts) && ts >= sinceMs && hasFriction && t.spec?.origin !== 'jarvis_harvester'
          }).slice(0, 20)
        : []

      if (recentJarvis.length === 0 && failedOrRejectedHub.length === 0) {
        return {
          status: 'skipped',
          headline: `近 ${tier.days} 天无可供复盘的真实会话或打回记录`,
          summary_markdown: '- 暂无足够真实交互样本进行体验复盘。',
          data: {sessions_reviewed: 0, proposals: []}
        }
      }

      const models = Array.isArray(policy.audit_models) && policy.audit_models.length > 0
        ? policy.audit_models
        : ['auto/deepseek-v4.1-flash']
      const primaryModel = models.find(m => /workbuddy/i.test(m)) || models[models.length - 1]
      const reviewerModel = models.find(m => m !== primaryModel) || primaryModel

      // Stage 1: Map real conversation friction signals across batches
      const corpus = [
        ...recentJarvis.map((t, i) =>
          `[会话#${i + 1} status=${t.status} model=${t.selected_model || 'auto'}]\n用户: ${String(t.original_prompt || '').slice(0, 280)}\n回复/错误: ${String(t.failure_info?.message || t.summary_markdown || '').slice(0, 360)}`
        ),
        ...failedOrRejectedHub.map((t, i) =>
          `[后管打回#${i + 1} status=${t.status} reject=${t.reject_count || 0}]\n标题: ${String(t.title || '').slice(0, 140)}\n批注: ${String(t.review_note || '').slice(0, 260)}`
        )
      ]

      const batches = []
      for (let i = 0; i < corpus.length; i += tier.batchSize) {
        batches.push(corpus.slice(i, i + tier.batchSize))
      }

      let totalIn = 0
      let totalOut = 0
      const rawPainPoints = []
      const stage1System = '你是资深 AI 助理产品体验复盘专家。请从真实交互记录中找出具体、可落地的产品/工程痛点（如答非所问、工具调用失败、审批摩擦、延迟超时、输出啰嗦、功能缺失）。仅输出 JSON：{"pain_points":[{"area":"routing|tools|approval|ui|memory|reliability","evidence":"","problem":"","frequency":"high|medium|low"}]}。'

      for (let idx = 0; idx < batches.length; idx++) {
        const res = await llmClient.complete({
          model: primaryModel,
          system: stage1System,
          prompt: `【第 ${idx + 1}/${batches.length} 批真实会话与打回记录】\n\n${batches[idx].join('\n\n')}`,
          temperature: 0.2,
          maxTokens: 3072,
          enableThinking: false,
          timeoutMs: 90_000
        })
        totalIn += res.input_tokens || 0
        totalOut += res.output_tokens || 0
        const parsed = res.ok ? parseJsonFromLlmText(res.text) : null
        if (Array.isArray(parsed?.pain_points)) {
          rawPainPoints.push(...parsed.pain_points)
        }
      }

      // Stage 2: Cross-reference real source code in ~/agent-console and synthesize 4-section PR proposals
      const primaryRepo = (Array.isArray(policy.audit_repos) && policy.audit_repos[0]) || '~/agent-console'
      const primaryRepoAbs = expandUserPath(primaryRepo, homeDir)
      const painSummaryText = JSON.stringify(rawPainPoints.slice(0, 16))
      const sourceSnippets = fs.existsSync(primaryRepoAbs)
        ? pickRelevantSourceSnippets(primaryRepoAbs, painSummaryText, tier.maxSourceFiles)
        : []

      const stage2System = [
        '你是 Jarvis 首席架构师。请基于真实会话痛点与相关源码，输出 1–3 项最高 ROI 的工程/体验优化提案（严格 4 段式 PR 结构）。',
        '仅输出严格 JSON：{"proposals":[{"title":"简明标题","severity":"high|medium","file":"相对源码路径","line":0,"why":"为什么改（结合真实对话证据与源码根因）","how":"怎么改（具体到函数/策略/交互改动）","impact":"有什么效果（量化或明确体验提升）","risk":"是否有风险（回归面与回滚方案）"}]}。'
      ].join('')

      const stage2Prompt = [
        `【近 ${tier.days} 天真实交互提炼痛点（共 ${rawPainPoints.length} 条）】`,
        painSummaryText,
        '',
        '【关联核心源码片段】',
        ...sourceSnippets.map(s => `--- ${s.rel} ---\n${s.excerpt}`)
      ].join('\n\n')

      let propRes = await llmClient.complete({
        model: primaryModel,
        system: stage2System,
        prompt: stage2Prompt,
        temperature: 0.2,
        maxTokens: 4096,
        enableThinking: false,
        timeoutMs: 90_000
      })
      if ((!propRes.ok || !parseJsonFromLlmText(propRes.text)) && reviewerModel !== primaryModel) {
        propRes = await llmClient.complete({
          model: reviewerModel,
          system: stage2System,
          prompt: stage2Prompt,
          temperature: 0.2,
          maxTokens: 4096,
          enableThinking: false,
          timeoutMs: 90_000
        })
      }
      totalIn += propRes.input_tokens || 0
      totalOut += propRes.output_tokens || 0

      const parsedProp = propRes.ok ? parseJsonFromLlmText(propRes.text) : null
      const proposals = (Array.isArray(parsedProp?.proposals) ? parsedProp.proposals : [])
        .filter(p => p && p.title && p.why && p.how)
        .slice(0, 3)
        .map(p => ({
          repo: primaryRepo,
          title: String(p.title).trim().slice(0, 100),
          severity: ['critical', 'high', 'medium', 'low'].includes(String(p.severity || '').toLowerCase())
            ? String(p.severity).toLowerCase()
            : 'medium',
          file: String(p.file || '').trim().replace(/^\.?\//, ''),
          line: Number.isFinite(Number(p.line)) ? Math.max(0, Math.trunc(Number(p.line))) : 0,
          why: String(p.why).trim().slice(0, 320),
          how: String(p.how).trim().slice(0, 320),
          impact: String(p.impact || '直接消除复盘发现的用户体验摩擦').trim().slice(0, 260),
          risk: String(p.risk || '局部聚焦修改，合入前跑通回归单测，风险低且易回滚').trim().slice(0, 260)
        }))

      const mdLines = [
        `- 算力档位：**${intensity}** · 复盘近 ${tier.days} 天 **${recentJarvis.length}** 条 Jarvis 会话与 **${failedOrRejectedHub.length}** 条后管打回记录，结合 **${sourceSnippets.length}** 个核心源码模块定位根因，产出 **${proposals.length}** 项自进化 PR 提案：`
      ]
      proposals.forEach((p, idx) => {
        mdLines.push('', `### 提案 ${idx + 1}：[${p.severity.toUpperCase()}] ${p.title}${p.file ? `（\`${p.file}${p.line ? `:${p.line}` : ''}\`）` : ''}`)
        mdLines.push(`- **1. 为什么改**：${p.why}`)
        mdLines.push(`- **2. 怎么改**：${p.how}`)
        mdLines.push(`- **3. 有什么效果**：${p.impact}`)
        mdLines.push(`- **4. 是否有风险**：${p.risk}`)
      })

      return {
        status: 'succeeded',
        headline: proposals.length > 0
          ? `复盘 ${recentJarvis.length} 会话，提出 ${proposals.length} 项体验自进化 PR 提案`
          : `复盘 ${recentJarvis.length} 会话，暂未发现高优体验退化`,
        summary_markdown: mdLines.join('\n'),
        input_tokens: totalIn,
        output_tokens: totalOut,
        data: {
          intensity,
          models: [primaryModel, reviewerModel],
          sessions_reviewed: recentJarvis.length,
          hub_friction_reviewed: failedOrRejectedHub.length,
          source_files_inspected: sourceSnippets.map(s => s.rel),
          pain_points_count: rawPainPoints.length,
          proposals
        }
      }
    }
  }
}
