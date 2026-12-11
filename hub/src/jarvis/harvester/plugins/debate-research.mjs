import {parseJsonFromLlmText} from '../llm-client.mjs'
import {readResponseBoundedBytes, safeFetchPublicUrl} from '../../safe-net.mjs'

export const DEFAULT_RESEARCH_TOPICS = Object.freeze([
  {
    title: '个人主权 AI 助理（OS 级操控 + 本地安全边界）的下一代产品形态',
    context: '探索 Jarvis 如何做到“通用云端对话模型做不了、普通 Coding Agent 也做不了”：持久记忆、桌面/浏览器/文件协同、硬件级确认与零泄露隐私。',
    urls: []
  },
  {
    title: '多模型异构路由与临期算力 Map-Reduce 工程实践',
    context: '如何利用每日过期免费/多渠道大额度做双盲审计、深度蒸馏与自进化，同时控制延迟与噪音。',
    urls: []
  },
  {
    title: 'macOS 原生悬浮交互与 Web 指挥台协同体验范式',
    context: '围绕低延迟流式渲染、无打扰主动守护、一键审批与跨端无缝衔接的最佳实践。',
    urls: []
  }
])

const INTENSITY_ROUNDS = Object.freeze({
  standard: 1,
  deep: 2,
  burn_expiring: 3
})

async function fetchTopicSourceSnippets(urls = [], {fetchImpl = globalThis.fetch} = {}) {
  const out = []
  for (const rawUrl of (Array.isArray(urls) ? urls : []).slice(0, 3)) {
    const u = String(rawUrl || '').trim()
    if (!u) continue
    try {
      const {resp, finalUrl} = await safeFetchPublicUrl(u, {
        fetchImpl,
        method: 'GET',
        maxRedirects: 3,
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(8000)
          : undefined
      })
      if (!resp.ok) {
        try { await resp.body?.cancel?.() } catch {}
        continue
      }
      const buf = await readResponseBoundedBytes(resp, 256 * 1024, 'RESEARCH_SOURCE_TOO_LARGE')
      const text = buf.toString('utf8').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      if (text) out.push({url: finalUrl, excerpt: text.slice(0, 2200)})
    } catch {}
  }
  return out
}

export function createDebateResearchPlugin({fetchImpl = globalThis.fetch} = {}) {
  return {
    id: 'debate_research',
    name: '多模型红蓝对抗深度研报',
    description: '针对关注主题（含默认个人探索主题）运行多轮 Bull vs Bear 交叉质询与裁判压缩，无实质变化不灌水',
    priority: 30,
    estimatedCostPct: 16,

    async run({policy, llmClient}) {
      const configured = Array.isArray(policy.research_topics) ? policy.research_topics.slice(0, 5) : []
      const topics = configured.length > 0 ? configured : DEFAULT_RESEARCH_TOPICS
      const intensity = String(policy.intensity || 'deep')
      const debateRounds = INTENSITY_ROUNDS[intensity] || INTENSITY_ROUNDS.deep

      const models = Array.isArray(policy.audit_models) && policy.audit_models.length >= 2
        ? [policy.audit_models[0], policy.audit_models[1]]
        : ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol']
      const [bullModel, bearModel] = models
      const judgeModel = models.find(m => /workbuddy/i.test(m)) || models[models.length - 1]

      let totalIn = 0
      let totalOut = 0
      const reports = []

      for (const rawTopic of topics) {
        const topicObj = typeof rawTopic === 'string'
          ? {title: rawTopic, context: '', urls: []}
          : {
              title: String(rawTopic?.title || '').trim(),
              context: String(rawTopic?.context || '').trim(),
              urls: Array.isArray(rawTopic?.urls) ? rawTopic.urls : []
            }
        if (!topicObj.title) continue

        const fetchedSources = await fetchTopicSourceSnippets(topicObj.urls, {fetchImpl})
        const evidenceBlock = [
          topicObj.context ? `背景/最新资料：\n${topicObj.context.slice(0, 4000)}` : '',
          ...fetchedSources.map((s, idx) => `一手来源[${idx + 1}] (${s.url}):\n${s.excerpt}`)
        ].filter(Boolean).join('\n\n')

        let bullTranscript = ''
        let bearTranscript = ''

        for (let round = 1; round <= debateRounds; round++) {
          const roundContext = round === 1
            ? `研究主题：${topicObj.title}\n\n${evidenceBlock}`
            : `研究主题：${topicObj.title}\n\n第 ${round} 轮交叉质询：请直接针对上一轮对手的论据漏洞进行反驳与深化。\n【上一轮蓝方】\n${bullTranscript}\n\n【上一轮红方】\n${bearTranscript}`

          const [bullRes, bearRes] = await Promise.all([
            llmClient.complete({
              model: bullModel,
              system: '你是深度研究蓝方（Bull/建设性架构与机会视角）。提出具体、可落地的核心机会与正方证据，禁止空话，350 字以内。',
              prompt: roundContext,
              temperature: 0.3,
              maxTokens: 2048,
              enableThinking: false,
              timeoutMs: 90_000
            }),
            llmClient.complete({
              model: bearModel,
              system: '你是深度研究红方（Bear/批判性反方）。专门挑战核心假设、指出最强反证、工程陷阱与下行风险，禁止空话，350 字以内。',
              prompt: roundContext,
              temperature: 0.3,
              maxTokens: 2048,
              enableThinking: false,
              timeoutMs: 90_000
            })
          ])
          totalIn += (bullRes.input_tokens || 0) + (bearRes.input_tokens || 0)
          totalOut += (bullRes.output_tokens || 0) + (bearRes.output_tokens || 0)
          bullTranscript += `\n[Round ${round}] ${bullRes.text || '(无输出)'}`
          bearTranscript += `\n[Round ${round}] ${bearRes.text || '(无输出)'}`
        }

        const judgeRes = await llmClient.complete({
          model: judgeModel,
          system: '你是冷静的战略研究裁判。综合多轮蓝红对抗辩论，仅输出严格 JSON：{"material_change":true|false,"one_line_verdict":"","key_shifts":["..."],"strongest_counterargument":"","watch_signals":["..."]}。无实质洞察才设 material_change=false。',
          prompt: `主题：${topicObj.title}（共 ${debateRounds} 轮对抗）\n\n【蓝方完整论点】${bullTranscript}\n\n【红方完整反驳】${bearTranscript}`,
          temperature: 0.1,
          maxTokens: 2048,
          enableThinking: false,
          timeoutMs: 90_000
        })
        totalIn += judgeRes.input_tokens || 0
        totalOut += judgeRes.output_tokens || 0

        const judged = parseJsonFromLlmText(judgeRes.text) || {
          material_change: false,
          one_line_verdict: '无实质变化',
          key_shifts: [],
          strongest_counterargument: bearTranscript.slice(0, 180),
          watch_signals: []
        }
        reports.push({
          title: topicObj.title,
          rounds: debateRounds,
          material_change: Boolean(judged.material_change),
          one_line_verdict: String(judged.one_line_verdict || '').slice(0, 220),
          key_shifts: Array.isArray(judged.key_shifts) ? judged.key_shifts.slice(0, 3).map(String) : [],
          strongest_counterargument: String(judged.strongest_counterargument || '').slice(0, 240),
          watch_signals: Array.isArray(judged.watch_signals) ? judged.watch_signals.slice(0, 3).map(String) : []
        })
      }

      const materialCount = reports.filter(r => r.material_change).length
      const mdLines = [
        `- 算力档位：**${intensity}**（每主题 ${debateRounds} 轮红蓝交叉质询 · \`${bullModel}\` vs \`${bearModel}\`）。`
      ]
      for (const r of reports) {
        if (!r.material_change) {
          mdLines.push(`- **${r.title}**：今日无实质变化（${r.one_line_verdict || '维持原有假设'}）`)
        } else {
          mdLines.push(`- **${r.title}**（实质变化）：${r.one_line_verdict}`)
          if (r.key_shifts.length > 0) mdLines.push(`  - 关键变化：${r.key_shifts.join('；')}`)
          if (r.strongest_counterargument) mdLines.push(`  - 红方最强质疑：${r.strongest_counterargument}`)
          if (r.watch_signals.length > 0) mdLines.push(`  - 后续观察信号：${r.watch_signals.join('、')}`)
        }
      }

      return {
        status: 'succeeded',
        headline: `完成 ${reports.length} 主题 × ${debateRounds} 轮红蓝对抗（${materialCount} 项实质结论）`,
        summary_markdown: mdLines.join('\n') || '- 无研报产出。',
        input_tokens: totalIn,
        output_tokens: totalOut,
        data: {intensity, rounds: debateRounds, reports, material_changes: materialCount}
      }
    }
  }
}
