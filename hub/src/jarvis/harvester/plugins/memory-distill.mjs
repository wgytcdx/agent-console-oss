import fs from 'node:fs'
import path from 'node:path'
import {parseJsonFromLlmText} from '../llm-client.mjs'
import {assertSafeHomeSubpath, atomicWritePrivateJson, toTildeDisplay} from '../../safe-path.mjs'

const DISTILLABLE_EXTS = new Set(['.md', '.txt', '.json', '.csv', '.log'])
const MAX_LOCAL_FILE_BYTES = 64 * 1024

const INTENSITY_BATCHES = Object.freeze({
  standard: {days: 3, maxTasks: 24, batchSize: 12},
  deep: {days: 7, maxTasks: 60, batchSize: 15},
  burn_expiring: {days: 14, maxTasks: 120, batchSize: 15}
})

async function collectRecentSafeLocalDocs({homeDir, extraDirs = [], sinceMs, limit = 8}) {
  const dirs = [
    path.join(homeDir, 'Documents'),
    path.join(homeDir, 'Downloads'),
    ...extraDirs
  ]
  const seen = new Set()
  const docs = []

  for (const rawDir of dirs) {
    let checked
    try {
      checked = assertSafeHomeSubpath(rawDir, {homeDir})
    } catch {
      continue
    }
    if (seen.has(checked.real_path) || !fs.existsSync(checked.real_path)) continue
    seen.add(checked.real_path)

    let entries
    try {
      entries = await fs.promises.readdir(checked.real_path, {withFileTypes: true})
    } catch {
      continue
    }
    for (const ent of entries) {
      if (docs.length >= limit) break
      if (!ent?.isFile?.() || ent.name.startsWith('.')) continue
      const ext = path.extname(ent.name).toLowerCase()
      if (!DISTILLABLE_EXTS.has(ext)) continue
      const full = path.join(checked.real_path, ent.name)
      try {
        const st = await fs.promises.lstat(full)
        if (st.isSymbolicLink() || st.size === 0 || st.size > MAX_LOCAL_FILE_BYTES) continue
        if (st.mtimeMs < sinceMs) continue
        const content = await fs.promises.readFile(full, 'utf8')
        docs.push({
          path: toTildeDisplay(full, homeDir),
          excerpt: content.slice(0, 2200)
        })
      } catch {}
    }
  }
  return docs
}

function writeOwnerProfileMarkdown({homeDir, dateKey, habits, recurringIssues, explicitFeedback, takeaway}) {
  const memDir = path.join(homeDir, '.jarvis', 'memory')
  const jsonFile = path.join(memDir, 'owner-profile.json')
  const mdFile = path.join(memDir, 'OWNER_PROFILE.md')
  atomicWritePrivateJson(jsonFile, {
    schema_version: '1.0',
    updated_date: dateKey,
    daily_takeaway: takeaway,
    habits,
    recurring_issues: recurringIssues,
    explicit_feedback: explicitFeedback
  }, {dirMode: 0o700, fileMode: 0o600})

  const lines = [
    `# 主人操作习惯、问题与反馈画像（更新于 ${dateKey}）`,
    '',
    takeaway ? `> ${takeaway}` : '',
    '',
    '## 1. 操作习惯（Habits）',
    ...(habits.length ? habits.map(h => `- ${h}`) : ['- 暂无新增记录']),
    '',
    '## 2. 高频问题与卡点（Recurring Issues）',
    ...(recurringIssues.length ? recurringIssues.map(i => `- ${i}`) : ['- 暂无新增记录']),
    '',
    '## 3. 明确反馈与红线（Explicit Feedback）',
    ...(explicitFeedback.length ? explicitFeedback.map(f => `- ${f}`) : ['- 暂无新增记录']),
    ''
  ]
  fs.mkdirSync(memDir, {recursive: true, mode: 0o700})
  fs.writeFileSync(mdFile, lines.join('\n'), {encoding: 'utf8', mode: 0o600})
  return toTildeDisplay(mdFile, homeDir)
}

export function createMemoryDistillPlugin() {
  return {
    id: 'memory_distill',
    name: '主人操作习惯、问题与反馈蒸馏',
    description: '多批深度精读 Jarvis 对话、后管打回/批注与本地文档，专门沉淀「操作习惯 / 高频问题 / 明确反馈」画像与候选记忆',
    priority: 20,
    estimatedCostPct: 12,

    async run({dateKey, nowMs, policy, homeDir, llmClient, jarvisLedger, hubLedger, memoryCandidateStore}) {
      const intensity = String(policy.intensity || 'deep')
      const tier = INTENSITY_BATCHES[intensity] || INTENSITY_BATCHES.deep
      const sinceMs = nowMs - tier.days * 86_400_000

      const recentJarvisTasks = typeof jarvisLedger?.listTasks === 'function'
        ? jarvisLedger.listTasks({limit: tier.maxTasks}).filter(t => {
            const ts = Date.parse(t.updated_at || t.created_at || '')
            return Number.isFinite(ts) && ts >= sinceMs
          })
        : []

      const recentHubTasks = typeof hubLedger?.list === 'function'
        ? hubLedger.list().filter(t => {
            const ts = Date.parse(t.updated_at || t.created_at || '')
            return Number.isFinite(ts) && ts >= sinceMs && t.spec?.origin !== 'jarvis_harvester'
          }).slice(0, 30)
        : []

      const localDocs = await collectRecentSafeLocalDocs({
        homeDir,
        extraDirs: policy.safe_directories || [],
        sinceMs
      })

      if (recentJarvisTasks.length === 0 && recentHubTasks.length === 0 && localDocs.length === 0) {
        return {
          status: 'skipped',
          headline: `近 ${tier.days} 天无新增对话、后管任务或本地文档`,
          summary_markdown: '- 无待蒸馏素材。',
          data: {tasks_scanned: 0, hub_tasks_scanned: 0, docs_scanned: 0, habits: [], recurring_issues: [], explicit_feedback: [], proposed: []}
        }
      }

      // Prefer non-thinking fast model first (e.g. workbuddy) with fallback to audit_models[0]
      const models = Array.isArray(policy.audit_models) && policy.audit_models.length > 0
        ? policy.audit_models
        : ['auto/deepseek-v4.1-flash']
      const primaryModel = models.find(m => /workbuddy/i.test(m)) || models[models.length - 1]
      const backupModel = models.find(m => m !== primaryModel) || primaryModel

      const allCorpus = [
        ...recentJarvisTasks.map((t, idx) =>
          `[Jarvis#${idx + 1} ${t.status}] 提问: ${String(t.original_prompt || '').slice(0, 260)}\n结果: ${String(t.summary_markdown || t.failure_info?.message || '').slice(0, 300)}`
        ),
        ...recentHubTasks.map((t, idx) =>
          `[后管#${idx + 1} ${t.status} reject=${t.reject_count || 0}] 标题: ${String(t.title || '').slice(0, 120)}\n说明: ${String(t.description || '').slice(0, 220)}${t.review_note ? `\n验收/打回批注: ${String(t.review_note).slice(0, 200)}` : ''}`
        ),
        ...localDocs.map((d, idx) =>
          `[文档#${idx + 1} ${d.path}]\n${d.excerpt.slice(0, 700)}`
        )
      ]

      const batches = []
      for (let i = 0; i < allCorpus.length; i += tier.batchSize) {
        batches.push(allCorpus.slice(i, i + tier.batchSize))
      }

      const mapSystem = [
        '你是主人的私人效率分析助理。请从历史交互中精准提取三类信号，严禁包含任何密码/密钥/家人隐私。',
        '仅输出严格 JSON：{"habits":["操作习惯"],"recurring_issues":["反复遇到的问题或卡点"],"explicit_feedback":["主人明确表达的纠偏/红线/反馈"],"candidates":[{"content":"","kind":"preference|fact|decision|workflow","tags":["habit|issue|feedback"],"confidence":0.85}],"daily_takeaway":""}。'
      ].join('')

      let totalIn = 0
      let totalOut = 0
      const habits = []
      const recurringIssues = []
      const explicitFeedback = []
      const rawCandidates = []
      const takeaways = []

      for (let bIdx = 0; bIdx < batches.length; bIdx++) {
        const prompt = `【第 ${bIdx + 1}/${batches.length} 批交互素材（近 ${tier.days} 天）】\n\n${batches[bIdx].join('\n\n')}`
        let res = await llmClient.complete({model: primaryModel, system: mapSystem, prompt, temperature: 0.2, maxTokens: 4096, enableThinking: false, timeoutMs: 90_000})
        if ((!res.ok || !parseJsonFromLlmText(res.text)) && backupModel !== primaryModel) {
          res = await llmClient.complete({model: backupModel, system: mapSystem, prompt, temperature: 0.2, maxTokens: 4096, enableThinking: false, timeoutMs: 90_000})
        }
        totalIn += res.input_tokens || 0
        totalOut += res.output_tokens || 0
        const parsed = res.ok ? parseJsonFromLlmText(res.text) : null
        if (!parsed) continue
        if (Array.isArray(parsed.habits)) habits.push(...parsed.habits.map(String).filter(Boolean))
        if (Array.isArray(parsed.recurring_issues)) recurringIssues.push(...parsed.recurring_issues.map(String).filter(Boolean))
        if (Array.isArray(parsed.explicit_feedback)) explicitFeedback.push(...parsed.explicit_feedback.map(String).filter(Boolean))
        if (Array.isArray(parsed.candidates)) rawCandidates.push(...parsed.candidates)
        if (parsed.daily_takeaway) takeaways.push(String(parsed.daily_takeaway))
      }

      const dedup = arr => [...new Set(arr.map(s => s.trim()).filter(Boolean))].slice(0, 12)
      const uniqHabits = dedup(habits)
      const uniqIssues = dedup(recurringIssues)
      const uniqFeedback = dedup(explicitFeedback)
      const finalTakeaway = takeaways.filter(Boolean).slice(0, 2).join('；').slice(0, 260)

      // Persist owner profile markdown locally (0600)
      let profileFile = null
      if (uniqHabits.length || uniqIssues.length || uniqFeedback.length) {
        try {
          profileFile = writeOwnerProfileMarkdown({
            homeDir,
            dateKey,
            habits: uniqHabits,
            recurringIssues: uniqIssues,
            explicitFeedback: uniqFeedback,
            takeaway: finalTakeaway
          })
        } catch {}
      }

      // Also auto-convert top habits/feedback into candidates if model didn't explicitly emit enough
      const mergedCandidates = [
        ...rawCandidates,
        ...uniqHabits.slice(0, 2).map(h => ({content: `[操作习惯] ${h}`, kind: 'preference', tags: ['owner-habit'], confidence: 0.85})),
        ...uniqFeedback.slice(0, 2).map(f => ({content: `[主人反馈] ${f}`, kind: 'decision', tags: ['owner-feedback'], confidence: 0.88}))
      ]

      const proposed = []
      const rejected = []
      const seenContent = new Set()
      for (const c of mergedCandidates) {
        if (proposed.length >= 8) break
        const content = String(c?.content || '').trim()
        const confidence = Number(c?.confidence ?? 0.8)
        if (!content || confidence < 0.75 || seenContent.has(content)) continue
        seenContent.add(content)
        if (memoryCandidateStore && typeof memoryCandidateStore.propose === 'function') {
          try {
            const created = memoryCandidateStore.propose({
              content,
              kind: ['preference', 'fact', 'decision', 'workflow'].includes(c.kind) ? c.kind : 'preference',
              tags: Array.isArray(c.tags) ? c.tags.slice(0, 6).map(String) : ['owner-profile'],
              scope: 'global',
              source: 'nightly_harvester',
              proposedBy: 'harvester:memory_distill',
              taintLevel: 'T1',
              nowMs
            })
            proposed.push({candidate_id: created?.candidate?.id || created?.id || null, content, kind: c.kind || 'preference', confidence})
          } catch (err) {
            rejected.push({content: content.slice(0, 60), reason: err?.code || err?.message || 'rejected'})
          }
        } else {
          proposed.push({candidate_id: null, content, kind: c.kind || 'preference', confidence})
        }
      }

      const mdLines = [
        `- 档位：**${intensity}** · 深度精读近 ${tier.days} 天 **${recentJarvisTasks.length}** 条 Jarvis 对话、**${recentHubTasks.length}** 条后管任务与 **${localDocs.length}** 份本地文档（共 ${batches.length} 批）。`,
        profileFile ? `- 已同步更新个人画像：\`${profileFile}\`（0600 权限）` : '',
        finalTakeaway ? `- 核心洞察：${finalTakeaway}` : '',
        '',
        '### 1. 操作习惯',
        ...(uniqHabits.length ? uniqHabits.map(x => `- ${x}`) : ['- 本轮未识别新习惯']),
        '',
        '### 2. 高频问题与卡点',
        ...(uniqIssues.length ? uniqIssues.map(x => `- ${x}`) : ['- 本轮未识别高频卡点']),
        '',
        '### 3. 主人明确反馈与红线',
        ...(uniqFeedback.length ? uniqFeedback.map(x => `- ${x}`) : ['- 本轮未识别新反馈']),
        '',
        `- 已投递 **${proposed.length}** 条高置信度候选记忆至审批队列。`
      ].filter(x => x !== '')

      return {
        status: 'succeeded',
        headline: `沉淀 ${uniqHabits.length} 习惯 / ${uniqIssues.length} 问题 / ${uniqFeedback.length} 反馈（${proposed.length} 候选记忆）`,
        summary_markdown: mdLines.join('\n'),
        input_tokens: totalIn,
        output_tokens: totalOut,
        data: {
          intensity,
          batches: batches.length,
          tasks_scanned: recentJarvisTasks.length,
          hub_tasks_scanned: recentHubTasks.length,
          docs_scanned: localDocs.length,
          profile_file: profileFile,
          daily_takeaway: finalTakeaway,
          habits: uniqHabits,
          recurring_issues: uniqIssues,
          explicit_feedback: uniqFeedback,
          proposed,
          rejected
        }
      }
    }
  }
}
