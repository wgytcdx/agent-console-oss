import fs from 'node:fs'
import path from 'node:path'
import {fail, root as defaultHubRoot} from './config.mjs'
import {redact} from './dispatch.mjs'
import {shanghaiDay, listTodayQuarantined} from './daily-quarantine.mjs'
import {collectExternalAssetHints, listExternalAssets} from './external-assets.mjs'

export const FAILURE_CATEGORIES = [
  'quota',
  'gate',
  'auth',
  'timeout',
  'infra',
  'executor',
  'unknown'
]

export const FAILURE_CATEGORY_LABELS = {
  quota: '额度/限流',
  gate: '门禁拦截',
  auth: '认证/登录',
  timeout: '超时中断',
  infra: '网络/基础',
  executor: '执行报错',
  unknown: '未知原因'
}

const ROOT_CAUSE_RULES = [
  {
    pattern: 'missing_tests',
    label: '缺少单测/回归校验不足',
    category: 'gate',
    regex: /单测|单元测试|测试未|缺少测试|补充测试|补齐测试|回归测试|coverage|test.*fail|测试失败|未跑测试|未运行测试/i,
    proposalTitle: '增强交付单测与回归校验门禁规范',
    proposalSummary: '近期二审阻断或打回中多次出现缺少单测或回归校验不足，建议在任务书与 AGENTS.md 中明确改动对应测试补齐要求，并在验收 checks 中突出测试覆盖检查。'
  },
  {
    pattern: 'uninspected_source',
    label: '未核验源码/凭空臆断',
    category: 'governance',
    regex: /未核验源码|未读取源码|source_unverified|sourceInspectionBlock|未打开源码|未查看源码|未读仓库|未核实|只读走查/i,
    proposalTitle: '收紧仓库走查源码核验与只读沙箱指引',
    proposalSummary: '近期多次出现未读取仓库源码即提交走查报告的问题，建议补充只读沙箱命令白名单指引与 AGENTS.md 源码引用核验规范。'
  },
  {
    pattern: 'empty_delivery',
    label: '空交付/无实质改动',
    category: 'gate',
    regex: /空交付|delivery_requires_diff|changed_files|无改动|零改动|空产物|未产出|empty reply|无有效媒体/i,
    proposalTitle: '完善实施类任务空交付前置检查与回执校验',
    proposalSummary: '近期存在多次空交付或无实质改动的阻断与打回，建议排查触发场景并在任务模板中默认强调落地文件与产物检查。'
  },
  {
    pattern: 'sandbox_boundary',
    label: '沙箱越界/权限与网络门禁',
    category: 'gate',
    regex: /沙箱|sandbox|越界|路径越界|permission denied|\bEPERM\b|\bEACCES\b|外网门禁|ASK_QUESTION/i,
    proposalTitle: '梳理沙箱读写边界与外网门禁提示模板',
    proposalSummary: '近期多次触发沙箱路径/权限越界或外网门禁阻断，建议核对隔离 Worktree 写权限配置并完善 TASK.md 沙箱边界提示。'
  },
  {
    pattern: 'doc_unsynced',
    label: '流程文档/Changelog 未同步',
    category: 'governance',
    regex: /TASK_LIFECYCLE|README|Changelog|文档未同步|未更新文档|AGENTS\.md|全景文档/i,
    proposalTitle: '强化 TASK_LIFECYCLE 与 Changelog 同步自检',
    proposalSummary: '近期多次因未同步更新 TASK_LIFECYCLE.md 或 README Changelog 被二审阻断或打回，建议在自检脚本或二审提示词中强化文档一致性核验。'
  },
  {
    pattern: 'quota_or_rate_limit',
    label: '限流/额度不足或上游故障',
    category: 'routing',
    regex: /\b429\b|限流|额度|quota|rate.?limit|\b503\b|\b502\b|上游|避让/i,
    proposalTitle: '优化上游限流容灾与备选线路切换策略',
    proposalSummary: '近期多次因上游限流或 5xx 异常引发中断与返修，建议复核渠道权重、健康探针阈值与每日避让恢复策略。'
  },
  {
    pattern: 'regression_or_bug',
    label: '逻辑缺陷/边界回归报错',
    category: 'governance',
    regex: /报错|异常|\bbug\b|缺陷|空指针|未处理|边界|冲突|回归|不兼容|语法|undefined|ReferenceError|TypeError|阻断/i,
    proposalTitle: '沉淀高频边界缺陷清单至 AGENTS.md 协作规范',
    proposalSummary: '近期二审阻断与打回集中在逻辑边界与回归报错，建议提炼高频缺陷模式补充至 AGENTS.md 与双盲评审核对项。'
  }
]

const ROOT_CAUSE_MAP = new Map(ROOT_CAUSE_RULES.map(r => [r.pattern, r]))

export function validateWindowDays(raw, defaultDays = 7) {
  if (raw === undefined || raw === null || raw === '') return defaultDays
  if (typeof raw === 'boolean') fail('days 参数需为 1~90 的整数', 400, 'invalid_rsi_days')
  const str = String(raw).trim()
  if (!/^\d+$/.test(str)) fail('days 参数需为 1~90 的整数', 400, 'invalid_rsi_days')
  const n = Number(str)
  if (!Number.isSafeInteger(n) || n < 1 || n > 90) {
    fail('days 参数需为 1~90 的整数', 400, 'invalid_rsi_days')
  }
  return n
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  } catch {
    return false
  }
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function cleanSnippet(text, cfg, maxLen = 140) {
  const s = redact(String(text || '').replace(/\s+/g, ' ').trim(), cfg || {})
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s
}

function classifyRootCause(text) {
  const s = String(text || '').trim()
  if (!s) return 'other'
  for (const rule of ROOT_CAUSE_RULES) {
    if (rule.regex.test(s)) return rule.pattern
  }
  return 'other'
}

export function resolveAgentConsoleRepo(hubRoot = defaultHubRoot) {
  const resolvedHub = path.resolve(hubRoot || defaultHubRoot)
  const parent = path.resolve(resolvedHub, '..')
  if (fs.existsSync(path.join(parent, 'hub', 'src', 'server.mjs'))) return parent
  return parent
}

function collectExpiringHints(db, dispatcher, nowDate) {
  const hints = []
  const nowMs = +nowDate
  try {
    const policy = dispatcher?.policy?.() || undefined
    const snapshot = dispatcher?.source?.publicSnapshot?.(policy) || dispatcher?.source?.snapshot?.() || null
    if (snapshot && Array.isArray(snapshot.rows)) {
      for (const row of snapshot.rows) {
        if (row.availability !== 'verified' || !row.healthy) continue
        for (const batch of row.expiring_batches || []) {
          const expires = Date.parse(batch.expires_at_utc)
          if (Number.isFinite(expires) && expires > nowMs && expires - nowMs <= 48 * 3600000 && batch.remaining_amount > 0) {
            hints.push({
              kind: 'expiring_batch',
              urgent: expires - nowMs <= 24 * 3600000,
              provider: row.provider,
              title: `${row.name || row.provider} · ${batch.name}`,
              detail: `临期余量 ${batch.remaining_amount}${batch.unit ? ' ' + batch.unit : ''}，将于 ${batch.expires_at_utc} 到期`,
              expires_at_utc: batch.expires_at_utc
            })
          }
        }
      }
    }
  } catch {}
  try {
    if (tableExists(db, 'external_assets')) {
      const extHints = collectExternalAssetHints(listExternalAssets(db), nowDate)
        .filter(h => h.kind === 'expiring_batch')
      for (const h of extHints) hints.push(h)
    }
  } catch {}
  return hints
}

/**
 * Deduplicate model_daily_quarantine rows against provider/* wildcard dual-writes:
 * recordRouteFailure() writes both `provider/model` and `provider/*` on the same day for shared-pool providers.
 * For each (day, provider), if at least one fine-grained model row exists, only count fine-grained rows;
 * otherwise fall back to the wildcard row so counts are never doubled.
 */
export function aggregateQuarantineRows(rows) {
  const byDayProvider = new Map()
  for (const row of rows || []) {
    const key = `${row.day}\0${row.provider}`
    if (!byDayProvider.has(key)) byDayProvider.set(key, [])
    byDayProvider.get(key).push(row)
  }

  const deduped = []
  for (const group of byDayProvider.values()) {
    const fine = group.filter(r => r.model !== null && r.model !== undefined && String(r.model).trim() !== '' && !String(r.scope_key || '').endsWith('/*'))
    if (fine.length > 0) {
      deduped.push(...fine)
    } else {
      deduped.push(...group)
    }
  }

  let totalQuarantineEvents = 0
  let bannedChannelDays = 0
  const byScope = new Map()
  const byProvider = new Map()

  for (const r of deduped) {
    const fails = Number(r.fail_count || 0)
    const banned = Number(r.banned || 0) === 1
    totalQuarantineEvents += fails
    if (banned) bannedChannelDays += 1

    const scopeKey = r.scope_key || (r.model ? `${r.provider}/${r.model}` : `${r.provider}/*`)
    if (!byScope.has(scopeKey)) {
      byScope.set(scopeKey, {
        scope_key: scopeKey,
        provider: r.provider,
        model: r.model || null,
        days_hit: 0,
        banned_days: 0,
        total_fails: 0,
        latest_reason: '',
        last_day: ''
      })
    }
    const entry = byScope.get(scopeKey)
    entry.days_hit += 1
    if (banned) entry.banned_days += 1
    entry.total_fails += fails
    if (!entry.last_day || String(r.day) >= entry.last_day) {
      entry.last_day = String(r.day)
      if (r.reason) entry.latest_reason = String(r.reason)
    }

    if (!byProvider.has(r.provider)) {
      byProvider.set(r.provider, {
        provider: r.provider,
        days_set: new Set(),
        banned_days_set: new Set(),
        total_fails: 0,
        models: new Set(),
        latest_reason: ''
      })
    }
    const pe = byProvider.get(r.provider)
    pe.days_set.add(r.day)
    if (banned) pe.banned_days_set.add(r.day)
    pe.total_fails += fails
    if (r.model) pe.models.add(r.model)
    if (r.reason) pe.latest_reason = String(r.reason)
  }

  const hotspots = [...byScope.values()]
    .sort((a, b) => (b.banned_days - a.banned_days) || (b.total_fails - a.total_fails) || a.scope_key.localeCompare(b.scope_key))
    .slice(0, 10)

  const providers = [...byProvider.values()]
    .map(p => ({
      provider: p.provider,
      days_hit: p.days_set.size,
      banned_days: p.banned_days_set.size,
      total_fails: p.total_fails,
      models: [...p.models].sort(),
      latest_reason: p.latest_reason
    }))
    .sort((a, b) => (b.banned_days - a.banned_days) || (b.total_fails - a.total_fails) || a.provider.localeCompare(b.provider))

  return {
    total_quarantine_events: totalQuarantineEvents,
    banned_channel_days: bannedChannelDays,
    hotspots,
    providers
  }
}

function readReviewReplyVerdict(hubRoot, jobId) {
  if (!hubRoot || !jobId) return null
  const file = path.join(hubRoot, 'workspaces', jobId, 'REPLY.md')
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size <= 0 || st.size > 512 * 1024) return null
    const raw = fs.readFileSync(file, 'utf8').trim()
    if (!raw) return null
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
    let parsed = null
    try {
      parsed = JSON.parse(cleaned)
    } catch {
      const m = cleaned.match(/\{[\s\S]*\}/)
      if (m) {
        try { parsed = JSON.parse(m[0]) } catch {}
      }
    }
    if (!parsed || !Array.isArray(parsed.blockers)) return null
    const blockers = parsed.blockers.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
    const suggestions = Array.isArray(parsed.suggestions)
      ? parsed.suggestions.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
      : []
    return { blockers, suggestions }
  } catch {
    return null
  }
}

function findActiveProposalTasks(db) {
  const map = new Map()
  try {
    const rows = db.prepare(`
      SELECT id, status, title, created_at, json_extract(spec_json, '$.proposal_key') AS proposal_key
      FROM tasks
      WHERE status NOT IN ('已通过', '已打回')
        AND json_extract(spec_json, '$.proposal_key') IS NOT NULL
      ORDER BY created_at DESC
    `).all()
    for (const r of rows) {
      if (r.proposal_key && !map.has(r.proposal_key)) {
        map.set(r.proposal_key, { id: r.id, status: r.status, title: r.title })
      }
    }
  } catch {}
  return map
}

function buildProposals({
  windowDays,
  throughput,
  failures,
  executors,
  reviewAndRejects,
  quarantine,
  deadLetterCount,
  repoPath,
  activeProposalMap
}) {
  const proposals = []
  const addProposal = ({
    proposal_key,
    category,
    severity,
    title,
    summary,
    evidence,
    metrics,
    acceptance_criteria
  }) => {
    if (proposals.some(p => p.proposal_key === proposal_key)) return
    const existing = activeProposalMap.get(proposal_key) || null
    const taskTitle = `自检优化·${title}`.slice(0, 60)
    const description = [
      `## RSI 系统自检改进提案（近 ${windowDays} 天）`,
      '',
      `- 提案指纹：\`${proposal_key}\``,
      `- 建议类别：${category}`,
      `- 优先级：${severity}`,
      `- 客观证据：${evidence}`,
      '',
      '## 改进目标与建议动作',
      summary,
      '',
      '## 治理边界声明',
      '- 本任务由 RSI 自检周报生成，默认落入「待拆解」等待管理员评估与分派；',
      '- 任何对 `quota-policy.json`、`AGENTS.md` 或门禁规则的调整均须经代码评审与单测门禁后合入。'
    ].join('\n')
    proposals.push({
      proposal_key,
      category,
      severity,
      title,
      summary,
      evidence,
      metrics,
      existing_task_id: existing?.id || null,
      existing_task_status: existing?.status || null,
      task_template: {
        title: taskTitle,
        description,
        acceptance_criteria: acceptance_criteria || '完成对应根因排查与工程优化，补齐单元测试并通过全量回归与冒烟门禁；如调整流程契约须同步更新 TASK_LIFECYCLE.md。',
        lead: 'whale',
        assignee: null,
        repository: repoPath,
        spec: {
          origin: 'rsi_proposal',
          proposal_key,
          rsi_category: category
        }
      }
    })
  }

  // 1. 高频避让渠道路由调优
  for (const prov of quarantine.providers) {
    if (prov.banned_days >= 2 || prov.total_fails >= 3) {
      const modelHint = prov.models.length ? `（涉及模型：${prov.models.slice(0, 3).join(', ')}）` : ''
      addProposal({
        proposal_key: `rsi:route-quarantine:${prov.provider}`,
        category: 'routing',
        severity: prov.banned_days >= 3 || prov.total_fails >= 5 ? 'high' : 'medium',
        title: `优化 ${prov.provider} 渠道路由优先级与避让策略`,
        summary: `渠道 ${prov.provider}${modelHint} 在近 ${windowDays} 天内高频触发限流/报错避让，建议核查其账号健康度、调整路由降级优先级或在免费池候选中降低权重。`,
        evidence: `近 ${windowDays} 天累计去重避让失败 ${prov.total_fails} 次，触及当日封禁 ${prov.banned_days} 天${prov.latest_reason ? `；最近原因：${prov.latest_reason}` : ''}`,
        metrics: { provider: prov.provider, banned_days: prov.banned_days, total_fails: prov.total_fails },
        acceptance_criteria: `核查 ${prov.provider} 近期限流与失败日志，提出并落地路由/探针或降级改进方案，补齐单测并通过全量校验。`
      })
    }
  }

  // 2. 七分类失败热点治理
  const failureAdvice = {
    quota: {
      category: 'routing',
      title: '优化额度短窗保护与免费/临期池分流',
      summary: '近期失败中额度/限流占比显著，建议检查短窗保护线、临期优先策略及免费池并发分配，减少任务在运行中途触达限流。'
    },
    gate: {
      category: 'gate',
      title: '前置就绪线与交付门禁自检提示',
      summary: '近期门禁拦截频次较高，建议优化 TASK.md 前置提示与就绪线校验提示，降低执行器触碰空交付或源码未核验门禁的概率。'
    },
    auth: {
      category: 'reliability',
      title: '加固 CLI 认证探针与自动凭证续期',
      summary: '近期出现多次认证/登录失败，建议检查 agy/gateway 探针缓存与 OAuth 续期逻辑，确保派单前准确暴露失效账号。'
    },
    timeout: {
      category: 'reliability',
      title: '核查长耗时任务超时预算与活动心跳续期',
      summary: '近期超时中断偏高，建议排查对应执行器的 idle/ceiling 阈值与实时进度心跳刷新机制，避免活跃任务被误杀或僵死。'
    },
    infra: {
      category: 'reliability',
      title: '增强网关/子进程基础链路容错与断路器配置',
      summary: '近期网络与基础设施类失败偏高，建议核查本地中继连接稳定性、退避重试策略及执行池断路器阈值。'
    },
    executor: {
      category: 'reliability',
      title: '排查执行器高频报错与回执解析兼容',
      summary: '近期执行器业务报错集中，建议抽样核查失败运行日志，修复适配器输出解析或命令参数兼容缺陷。'
    }
  }
  for (const cat of failures.categories) {
    if (cat.category === 'unknown') continue
    const share = failures.total > 0 ? cat.count / failures.total : 0
    if (cat.count >= 3 || (cat.count >= 2 && share >= 0.4)) {
      const tpl = failureAdvice[cat.category]
      if (!tpl) continue
      addProposal({
        proposal_key: `rsi:failure-hotspot:${cat.category}`,
        category: tpl.category,
        severity: cat.count >= 5 || share >= 0.5 ? 'high' : 'medium',
        title: tpl.title,
        summary: tpl.summary,
        evidence: `近 ${windowDays} 天「${cat.label}」失败 ${cat.count} 次（占全部 ${failures.total} 次失败的 ${cat.pct}%）${cat.top_route ? `，最高关联线路 ${cat.top_route}` : cat.top_executor ? `，最高关联执行器 ${cat.top_executor}` : ''}`,
        metrics: { category: cat.category, count: cat.count, pct: cat.pct, top_route: cat.top_route, top_executor: cat.top_executor }
      })
    }
  }

  // 3. 二审阻断与打回高频根因固化
  for (const cluster of reviewAndRejects.clusters) {
    if (cluster.pattern === 'other') continue
    if (cluster.count >= 2) {
      const rule = ROOT_CAUSE_MAP.get(cluster.pattern)
      if (!rule) continue
      addProposal({
        proposal_key: `rsi:root-cause:${cluster.pattern}`,
        category: rule.category,
        severity: cluster.count >= 3 ? 'high' : 'medium',
        title: rule.proposalTitle,
        summary: rule.proposalSummary,
        evidence: `近 ${windowDays} 天累计出现 ${cluster.count} 次「${cluster.label}」（二审阻断 ${cluster.review_blocker_count} 次，打回 ${cluster.reject_count} 次）`,
        metrics: { pattern: cluster.pattern, count: cluster.count, review_blocker_count: cluster.review_blocker_count, reject_count: cluster.reject_count }
      })
    }
  }

  // 4. 一次验收通过率偏低 / 返修轮次偏高
  if (throughput.completed_count >= 3 && (
    (throughput.first_pass_rate !== null && throughput.first_pass_rate < 0.7) ||
    throughput.avg_rework_rounds >= 0.8
  )) {
    addProposal({
      proposal_key: 'rsi:rework-rate:low-fpy',
      category: 'process',
      severity: throughput.first_pass_rate !== null && throughput.first_pass_rate < 0.5 ? 'high' : 'medium',
      title: '提升任务一次验收通过率与前置澄清质量',
      summary: '近期完单一次验收通过率低于 70% 或平均返修偏高，建议对复杂研发任务默认开启双盲方案、细化验收标准（DoR）并在 AGENTS.md 固化自检项。',
      evidence: `近 ${windowDays} 天完单 ${throughput.completed_count} 项，一次通过率 ${throughput.first_pass_pct}%，平均返修 ${throughput.avg_rework_rounds} 轮`,
      metrics: {
        completed_count: throughput.completed_count,
        first_pass_pct: throughput.first_pass_pct,
        avg_rework_rounds: throughput.avg_rework_rounds
      }
    })
  }

  // 5. 执行器低成功率告警
  for (const ex of executors) {
    if (ex.total_runs >= 3 && ex.success_rate !== null && ex.success_rate < 0.6) {
      addProposal({
        proposal_key: `rsi:executor-health:${ex.agent}`,
        category: 'reliability',
        severity: ex.success_rate < 0.4 ? 'high' : 'medium',
        title: `排查 ${ex.agent} 执行器稳定性与默认线路健康度`,
        summary: `执行器 ${ex.agent} 近 ${windowDays} 天运行成功率偏低，建议核查其默认模型表现、超时配置及历史失败日志。`,
        evidence: `近 ${windowDays} 天 ${ex.agent} 运行 ${ex.total_runs} 次，成功 ${ex.completed_runs} 次、失败 ${ex.failed_runs} 次（成功率 ${Math.round(ex.success_rate * 100)}%）`,
        metrics: { agent: ex.agent, total_runs: ex.total_runs, failed_runs: ex.failed_runs, success_rate: ex.success_rate }
      })
    }
  }

  // 6. 死信积压清理建议
  if (deadLetterCount >= 2) {
    addProposal({
      proposal_key: 'rsi:dead-letter:backlog',
      category: 'reliability',
      severity: 'high',
      title: '复盘并治理连续失败死信任务共性缺陷',
      summary: `当前账本存在 ${deadLetterCount} 项已移入死信队列的反复失败任务，建议集中复盘其失败根因并补强前置门禁或降级路径。`,
      evidence: `当前死信积压 ${deadLetterCount} 项`,
      metrics: { dead_letters: deadLetterCount }
    })
  }

  const sevOrder = { high: 0, medium: 1, low: 2 }
  proposals.sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9) || a.proposal_key.localeCompare(b.proposal_key))
  return proposals
}

function computeHealthScore({ throughput, failures, quarantine, deadLetterCount, reviewAndRejects }) {
  let score = 100
  if (failures.total > 0) {
    score -= Math.min(35, failures.total * 4)
  }
  if (throughput.completed_count > 0 && throughput.first_pass_rate !== null && throughput.first_pass_rate < 1) {
    score -= Math.round((1 - throughput.first_pass_rate) * 25)
  }
  if (quarantine.banned_channel_days > 0) {
    score -= Math.min(18, quarantine.banned_channel_days * 4)
  }
  if (reviewAndRejects.total_blockers > 0) {
    score -= Math.min(12, reviewAndRejects.total_blockers * 2)
  }
  if (deadLetterCount > 0) {
    score -= Math.min(15, deadLetterCount * 5)
  }
  return Math.max(0, Math.min(100, Math.round(score)))
}

export function generateRsiReport(ledger, {
  dispatcher = null,
  cfg = null,
  days = 7,
  now = new Date(),
  hubRoot = null
} = {}) {
  const db = ledger.db
  const windowDays = validateWindowDays(days, 7)
  const endDate = now instanceof Date ? now : new Date(now)
  const startDate = new Date(endDate.getTime() - windowDays * 86400000)
  const sinceIso = startDate.toISOString()
  const untilIso = endDate.toISOString()
  const sinceDay = shanghaiDay(startDate)
  const untilDay = shanghaiDay(endDate)
  const effectiveHubRoot = hubRoot || dispatcher?.root || defaultHubRoot
  const repoPath = resolveAgentConsoleRepo(effectiveHubRoot)

  // 1. Identify managed collaboration jobs to exclude from main-task throughput denominator
  const managedJobIds = new Set()
  const collabRows = []
  if (tableExists(db, 'collaboration_jobs')) {
    const rows = db.prepare('SELECT task_id, kind, round, job_id FROM collaboration_jobs').all()
    for (const r of rows) {
      managedJobIds.add(r.job_id)
      collabRows.push(r)
    }
  }

  // 2. Throughput & First-Pass Yield (main tasks only; managed collab jobs reported transparently)
  const allTasks = db.prepare(`
    SELECT id, parent_id, title, assignee, status, reject_count, review_note,
           tokens_used, spec_json, created_at, updated_at, dead_lettered_at, paused_at
    FROM tasks
  `).all()

  let totalCreated = 0
  let managedCollabJobsCreated = 0
  let completedCount = 0
  let firstPassCount = 0
  let completedRejectSum = 0
  let reworkTaskCount = 0
  let deadLetterCount = 0
  const expiringTaskIds = new Set()
  const mainTaskById = new Map()

  for (const t of allTasks) {
    const isManaged = managedJobIds.has(t.id)
    const spec = parseJsonSafe(t.spec_json, {})
    if (spec.expiring_batch || spec.target_provider || spec.expiring_preset || spec.expiring_asset_id) {
      expiringTaskIds.add(t.id)
    }
    if (t.dead_lettered_at) deadLetterCount += 1

    if (isManaged) {
      if (t.created_at >= sinceIso && t.created_at <= untilIso) managedCollabJobsCreated += 1
      continue
    }
    mainTaskById.set(t.id, { ...t, spec })
    const createdInWin = t.created_at >= sinceIso && t.created_at <= untilIso
    const updatedInWin = t.updated_at >= sinceIso && t.updated_at <= untilIso
    if (createdInWin) totalCreated += 1
    if (t.status === '已通过' && (updatedInWin || createdInWin)) {
      completedCount += 1
      const rc = Number(t.reject_count || 0)
      completedRejectSum += rc
      if (rc === 0) firstPassCount += 1
      else reworkTaskCount += 1
    } else if (updatedInWin && Number(t.reject_count || 0) > 0) {
      reworkTaskCount += 1
    }
  }

  const firstPassRate = completedCount > 0 ? Number((firstPassCount / completedCount).toFixed(4)) : null
  const firstPassPct = completedCount > 0 ? Math.round((firstPassCount / completedCount) * 1000) / 10 : null
  const avgReworkRounds = completedCount > 0 ? Number((completedRejectSum / completedCount).toFixed(2)) : 0

  const throughput = {
    total_created: totalCreated,
    completed_count: completedCount,
    first_pass_count: firstPassCount,
    first_pass_rate: firstPassRate,
    first_pass_pct: firstPassPct,
    avg_rework_rounds: avgReworkRounds,
    rework_task_count: reworkTaskCount,
    managed_collab_jobs: managedCollabJobsCreated
  }

  // 3. Failure 7-category taxonomy (ALL runs including managed collab jobs)
  const counts = Object.fromEntries(FAILURE_CATEGORIES.map(c => [c, 0]))
  const catExecutorCounts = Object.fromEntries(FAILURE_CATEGORIES.map(c => [c, new Map()]))
  const catRouteCounts = Object.fromEntries(FAILURE_CATEGORIES.map(c => [c, new Map()]))
  const routeFailureMap = new Map()
  const executorFailCats = new Map()
  let totalFailures = 0

  if (tableExists(db, 'task_failures')) {
    const hasRuns = tableExists(db, 'task_runs')
    const failRows = hasRuns
      ? db.prepare(`
          SELECT f.id, f.task_id, f.run_id, f.category, f.detail, f.ts,
                 COALESCE(r.agent, t.assignee, 'unknown') AS agent,
                 r.provider, r.model
          FROM task_failures f
          LEFT JOIN task_runs r ON r.id = f.run_id
          LEFT JOIN tasks t ON t.id = f.task_id
          WHERE f.ts >= ? AND f.ts <= ?
          ORDER BY f.id DESC
        `).all(sinceIso, untilIso)
      : db.prepare(`
          SELECT f.id, f.task_id, f.run_id, f.category, f.detail, f.ts,
                 COALESCE(t.assignee, 'unknown') AS agent,
                 NULL AS provider, NULL AS model
          FROM task_failures f
          LEFT JOIN tasks t ON t.id = f.task_id
          WHERE f.ts >= ? AND f.ts <= ?
          ORDER BY f.id DESC
        `).all(sinceIso, untilIso)

    for (const f of failRows) {
      const cat = FAILURE_CATEGORIES.includes(f.category) ? f.category : 'unknown'
      counts[cat] += 1
      totalFailures += 1
      const agent = f.agent || 'unknown'
      const routeKey = f.provider && f.model ? `${f.provider}/${f.model}` : (f.provider || null)

      catExecutorCounts[cat].set(agent, (catExecutorCounts[cat].get(agent) || 0) + 1)
      if (routeKey) {
        catRouteCounts[cat].set(routeKey, (catRouteCounts[cat].get(routeKey) || 0) + 1)
        if (!routeFailureMap.has(routeKey)) {
          routeFailureMap.set(routeKey, { route: routeKey, provider: f.provider, model: f.model || null, count: 0, categories: {} })
        }
        const rf = routeFailureMap.get(routeKey)
        rf.count += 1
        rf.categories[cat] = (rf.categories[cat] || 0) + 1
      }
      if (!executorFailCats.has(agent)) executorFailCats.set(agent, {})
      const ef = executorFailCats.get(agent)
      ef[cat] = (ef[cat] || 0) + 1
    }
  }

  const topMapKey = m => {
    let best = null
    let max = 0
    for (const [k, v] of m.entries()) {
      if (v > max || (v === max && best && k < best)) {
        best = k
        max = v
      }
    }
    return best
  }

  const categories = FAILURE_CATEGORIES.map(cat => ({
    category: cat,
    label: FAILURE_CATEGORY_LABELS[cat],
    count: counts[cat],
    pct: totalFailures > 0 ? Math.round((counts[cat] / totalFailures) * 1000) / 10 : 0,
    top_executor: topMapKey(catExecutorCounts[cat]),
    top_route: topMapKey(catRouteCounts[cat])
  }))

  const topRoutes = [...routeFailureMap.values()]
    .sort((a, b) => b.count - a.count || a.route.localeCompare(b.route))
    .slice(0, 8)

  const failures = {
    total: totalFailures,
    counts,
    categories,
    top_routes: topRoutes
  }

  // 4. Executor & pool efficiency (ALL runs in window)
  const executorMap = new Map()
  let expiringRunsTotal = 0
  let expiringRunsCompleted = 0
  let expiringTokensTotal = 0
  let expiringDurationSum = 0
  let expiringDurationCount = 0

  if (tableExists(db, 'task_runs')) {
    const runRows = db.prepare(`
      SELECT r.id, r.task_id, r.state, r.outcome, r.provider, r.model, r.tokens,
             r.actual_cost_usd, r.launched_at, r.reserved_at, r.updated_at,
             COALESCE(r.agent, t.assignee, 'unknown') AS agent
      FROM task_runs r
      LEFT JOIN tasks t ON t.id = r.task_id
      WHERE r.reserved_at >= ? AND r.reserved_at <= ?
    `).all(sinceIso, untilIso)

    for (const r of runRows) {
      const agent = r.agent || 'unknown'
      if (!executorMap.has(agent)) {
        executorMap.set(agent, {
          agent,
          total_runs: 0,
          completed_runs: 0,
          failed_runs: 0,
          cancelled_runs: 0,
          total_tokens: 0,
          total_cost_usd: 0,
          _durSum: 0,
          _durCount: 0,
          routes: new Set()
        })
      }
      const ex = executorMap.get(agent)
      ex.total_runs += 1
      if (r.outcome === 'complete') ex.completed_runs += 1
      else if (r.outcome === 'failed') ex.failed_runs += 1
      else if (r.outcome === 'cancelled') ex.cancelled_runs += 1

      const toks = Number(r.tokens || 0)
      const cost = Number(r.actual_cost_usd || 0)
      if (Number.isFinite(toks) && toks > 0) ex.total_tokens += toks
      if (Number.isFinite(cost) && cost > 0) ex.total_cost_usd += cost
      if (r.provider && r.model) ex.routes.add(`${r.provider}/${r.model}`)

      let durSec = null
      if (r.state === 'settled') {
        const startTs = Date.parse(r.launched_at || r.reserved_at)
        const endTs = Date.parse(r.updated_at)
        if (Number.isFinite(startTs) && Number.isFinite(endTs) && endTs >= startTs) {
          durSec = Math.min(24 * 3600, (endTs - startTs) / 1000)
          ex._durSum += durSec
          ex._durCount += 1
        }
      }

      if (expiringTaskIds.has(r.task_id)) {
        expiringRunsTotal += 1
        if (r.outcome === 'complete') expiringRunsCompleted += 1
        if (Number.isFinite(toks) && toks > 0) expiringTokensTotal += toks
        if (durSec !== null) {
          expiringDurationSum += durSec
          expiringDurationCount += 1
        }
      }
    }
  }

  const executors = [...executorMap.values()]
    .map(ex => {
      const settled = ex.completed_runs + ex.failed_runs
      return {
        agent: ex.agent,
        total_runs: ex.total_runs,
        completed_runs: ex.completed_runs,
        failed_runs: ex.failed_runs,
        cancelled_runs: ex.cancelled_runs,
        success_rate: settled > 0 ? Number((ex.completed_runs / settled).toFixed(4)) : null,
        total_tokens: ex.total_tokens,
        avg_tokens: ex.total_runs > 0 ? Math.round(ex.total_tokens / ex.total_runs) : 0,
        total_cost_usd: Number(ex.total_cost_usd.toFixed(4)),
        avg_duration_sec: ex._durCount > 0 ? Math.round(ex._durSum / ex._durCount) : null,
        failure_categories: executorFailCats.get(ex.agent) || {},
        routes: [...ex.routes].sort().slice(0, 5)
      }
    })
    .sort((a, b) => b.total_runs - a.total_runs || a.agent.localeCompare(b.agent))

  // 5. Codex-review blockers & rejection root-cause clustering
  const clusterMap = new Map()
  const addClusterHit = (text, source) => {
    const cleaned = cleanSnippet(text, cfg, 160)
    if (!cleaned) return
    const pattern = classifyRootCause(cleaned)
    const rule = ROOT_CAUSE_MAP.get(pattern)
    if (!clusterMap.has(pattern)) {
      clusterMap.set(pattern, {
        pattern,
        label: rule ? rule.label : '其他审查/打回原因',
        count: 0,
        review_blocker_count: 0,
        reject_count: 0,
        samples: []
      })
    }
    const entry = clusterMap.get(pattern)
    entry.count += 1
    if (source === 'review') entry.review_blocker_count += 1
    else entry.reject_count += 1
    if (entry.samples.length < 3 && !entry.samples.includes(cleaned)) {
      entry.samples.push(cleaned)
    }
  }

  let reviewRuns = 0
  let reviewWithBlockers = 0
  let totalBlockers = 0

  for (const cr of collabRows) {
    if (cr.kind !== 'review') continue
    const jobRow = allTasks.find(t => t.id === cr.job_id)
    if (!jobRow) continue
    if (jobRow.updated_at < sinceIso || jobRow.updated_at > untilIso) continue
    const verdict = readReviewReplyVerdict(effectiveHubRoot, cr.job_id)
    if (!verdict) continue
    reviewRuns += 1
    if (verdict.blockers.length > 0) {
      reviewWithBlockers += 1
      totalBlockers += verdict.blockers.length
      for (const b of verdict.blockers) addClusterHit(b, 'review')
    }
  }

  let totalRejects = 0
  const seenRejectKeys = new Set()
  if (tableExists(db, 'task_events')) {
    const rejectEvents = db.prepare(`
      SELECT task_id, detail, ts
      FROM task_events
      WHERE event = '已打回' AND ts >= ? AND ts <= ?
      ORDER BY id DESC
    `).all(sinceIso, untilIso)
    for (const ev of rejectEvents) {
      if (managedJobIds.has(ev.task_id)) continue
      totalRejects += 1
      const note = String(ev.detail || '').trim()
      if (note) {
        seenRejectKeys.add(`${ev.task_id}:${note}`)
        addClusterHit(note, 'reject')
      }
    }
  }
  // Fallback for tasks with review_note & reject_count > 0 updated in window without matching event detail
  for (const t of mainTaskById.values()) {
    if (Number(t.reject_count || 0) > 0 && t.updated_at >= sinceIso && t.updated_at <= untilIso) {
      const note = String(t.review_note || '').trim()
      if (note && !seenRejectKeys.has(`${t.id}:${note}`)) {
        totalRejects += 1
        addClusterHit(note, 'reject')
      }
    }
  }

  const clusters = [...clusterMap.values()]
    .sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern))

  const reviewAndRejects = {
    review_runs: reviewRuns,
    review_with_blockers: reviewWithBlockers,
    total_blockers: totalBlockers,
    total_rejects: totalRejects,
    clusters
  }

  // 6. Quarantine hotspots (deduplicated against provider/* wildcard dual-writes) & expiring quota efficiency
  let rawQuarantineRows = []
  if (tableExists(db, 'model_daily_quarantine')) {
    rawQuarantineRows = db.prepare(`
      SELECT day, scope_key, provider, model, fail_count, banned, reason, updated_at
      FROM model_daily_quarantine
      WHERE day >= ? AND day <= ?
      ORDER BY day DESC, updated_at DESC
    `).all(sinceDay, untilDay)
  }
  const quarantineAgg = aggregateQuarantineRows(rawQuarantineRows)
  const expiringSoon48h = collectExpiringHints(db, dispatcher, endDate)

  const quarantineAndQuota = {
    total_quarantine_events: quarantineAgg.total_quarantine_events,
    banned_channel_days: quarantineAgg.banned_channel_days,
    hotspots: quarantineAgg.hotspots.map(h => ({
      ...h,
      latest_reason: cleanSnippet(h.latest_reason, cfg, 120)
    })),
    expiring_soon_48h: expiringSoon48h,
    expiring_efficiency: {
      total_runs: expiringRunsTotal,
      completed_runs: expiringRunsCompleted,
      success_rate: expiringRunsTotal > 0 ? Number((expiringRunsCompleted / expiringRunsTotal).toFixed(4)) : null,
      total_tokens: expiringTokensTotal,
      avg_duration_sec: expiringDurationCount > 0 ? Math.round(expiringDurationSum / expiringDurationCount) : null
    }
  }

  // 7. Actionable proposals with stable proposal_key & idempotent active-task lookup
  const activeProposalMap = findActiveProposalTasks(db)
  const proposals = buildProposals({
    windowDays,
    throughput,
    failures,
    executors,
    reviewAndRejects,
    quarantine: quarantineAgg,
    deadLetterCount,
    repoPath,
    activeProposalMap
  })

  const healthScore = computeHealthScore({
    throughput,
    failures,
    quarantine: quarantineAgg,
    deadLetterCount,
    reviewAndRejects
  })

  return {
    generated_at: untilIso,
    window: {
      days: windowDays,
      since: sinceIso,
      until: untilIso,
      since_day: sinceDay,
      until_day: untilDay
    },
    health_score: healthScore,
    throughput,
    failures,
    executors,
    review_and_rejects: reviewAndRejects,
    quarantine_and_quota: quarantineAndQuota,
    proposals
  }
}

/**
 * Compact RSI summary strictly WITHOUT any raw task titles (safe for Sweep & FeishuNotify assertions).
 */
export function generateCompactRsiSummary(ledger, {
  dispatcher = null,
  cfg = null,
  days = 7,
  now = new Date(),
  hubRoot = null
} = {}) {
  const report = generateRsiReport(ledger, { dispatcher, cfg, days, now, hubRoot })
  const topCat = [...report.failures.categories]
    .filter(c => c.count > 0)
    .sort((a, b) => b.count - a.count)[0] || null
  const quarantinedChannels = report.quarantine_and_quota.hotspots.length
  const proposalCount = report.proposals.length
  const fpyText = report.throughput.first_pass_pct !== null
    ? `（一次通过 ${report.throughput.first_pass_pct}%）`
    : ''
  const failText = report.failures.total > 0
    ? `失败 ${report.failures.total} 次${topCat ? `（主因 ${topCat.label}）` : ''}`
    : '失败 0 次'
  const parts = [
    `近${report.window.days}天自检：健康分 ${report.health_score}`,
    `完单 ${report.throughput.completed_count}${fpyText}`,
    failText
  ]
  if (quarantinedChannels > 0) parts.push(`避让热点 ${quarantinedChannels} 路`)
  if (proposalCount > 0) parts.push(`待决策建议 ${proposalCount} 项`)
  else if (report.failures.total === 0) parts.push('运行平稳')

  return {
    days: report.window.days,
    generated_at: report.generated_at,
    health_score: report.health_score,
    total_created: report.throughput.total_created,
    completed_count: report.throughput.completed_count,
    first_pass_pct: report.throughput.first_pass_pct,
    failure_total: report.failures.total,
    top_failure_category: topCat?.category || null,
    top_failure_label: topCat?.label || null,
    quarantined_channels: quarantinedChannels,
    proposal_count: proposalCount,
    text: parts.join('｜')
  }
}

export function createRsiProposalTask(ledger, input = {}, {
  actor = 'admin',
  dispatcher = null,
  cfg = null,
  hubRoot = null,
  now = new Date()
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('请求参数需为 JSON 对象', 400, 'invalid_proposal_input')
  }
  const proposalKey = typeof input.proposal_key === 'string' ? input.proposal_key.trim() : ''
  if (!proposalKey || proposalKey.length > 120 || !/^[\w:./-]+$/.test(proposalKey)) {
    fail('proposal_key 格式无效或缺失', 400, 'invalid_proposal_key')
  }

  const effectiveHubRoot = hubRoot || dispatcher?.root || defaultHubRoot
  const repoPath = resolveAgentConsoleRepo(effectiveHubRoot)
  const reportDays = input.days !== undefined ? validateWindowDays(input.days, 7) : 7
  const report = generateRsiReport(ledger, { dispatcher, cfg, days: reportDays, now, hubRoot: effectiveHubRoot })
  const matched = report.proposals.find(p => p.proposal_key === proposalKey) || null

  const rawTitle = typeof input.title === 'string' && input.title.trim()
    ? input.title.trim().slice(0, 80)
    : matched?.task_template?.title || ''
  const rawDescription = typeof input.description === 'string' && input.description.trim()
    ? input.description.trim()
    : matched?.task_template?.description || ''
  const rawCriteria = typeof input.acceptance_criteria === 'string' && input.acceptance_criteria.trim()
    ? input.acceptance_criteria.trim()
    : matched?.task_template?.acceptance_criteria || '完成 RSI 自检建议项的工程落地，补齐单测并确保全量单测与冒烟门禁通过；如涉及流程变更须同步更新 TASK_LIFECYCLE.md。'

  if (!rawTitle && !rawDescription) {
    fail(`未找到提案 ${proposalKey} 且未提供 title/description`, 404, 'proposal_not_found')
  }

  const finalTitle = rawTitle || rawDescription.split('\n')[0].slice(0, 60)
  const finalDescription = rawDescription || `落实 RSI 自检建议（${proposalKey}）：${finalTitle}`
  const rsiCategory = typeof input.category === 'string' && input.category.trim()
    ? input.category.trim().slice(0, 32)
    : (matched?.category || 'governance')

  const result = ledger.tx(() => {
    const existing = ledger.db.prepare(`
      SELECT id, status
      FROM tasks
      WHERE status NOT IN ('已通过', '已打回')
        AND json_extract(spec_json, '$.proposal_key') = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(proposalKey)

    if (existing) {
      const existingTask = ledger.task(existing.id)
      return {
        ok: true,
        created: false,
        deduplicated: true,
        proposal_key: proposalKey,
        task: dispatcher?.view ? dispatcher.view(existingTask) : existingTask
      }
    }

    // Governance boundary: always bind agent-console repo, land in '待拆解' (assignee=null), never auto-dispatch or silently mutate policy.
    const createdTask = ledger.create({
      title: finalTitle,
      description: finalDescription,
      acceptance_criteria: rawCriteria,
      lead: 'whale',
      assignee: null,
      repository: repoPath,
      spec: {
        origin: 'rsi_proposal',
        proposal_key: proposalKey,
        rsi_category: rsiCategory,
        created_from_rsi_at: (now instanceof Date ? now : new Date(now)).toISOString()
      }
    }, actor || 'admin')

    return {
      ok: true,
      created: true,
      deduplicated: false,
      proposal_key: proposalKey,
      task: dispatcher?.view ? dispatcher.view(createdTask) : createdTask
    }
  })

  return result
}

export function buildSecretaryBrief(ledger, {
  dispatcher = null,
  cfg = null,
  sweep = null,
  days = 7,
  now = new Date(),
  hubRoot = null
} = {}) {
  const db = ledger.db
  const endDate = now instanceof Date ? now : new Date(now)
  const rsi = generateRsiReport(ledger, { dispatcher, cfg, days, now: endDate, hubRoot })

  const managedJobIds = new Set()
  if (tableExists(db, 'collaboration_jobs')) {
    for (const r of db.prepare('SELECT job_id FROM collaboration_jobs').all()) {
      managedJobIds.add(r.job_id)
    }
  }

  const allTasks = db.prepare(`
    SELECT id, status, assignee, spec_json, dead_lettered_at, paused_at, updated_at
    FROM tasks
  `).all()

  let runningTotal = 0
  let runningMain = 0
  let pendingReview = 0
  let pendingGateQuestions = 0
  let pendingUnassigned = 0
  let pendingAssigned = 0
  let deadLetters = 0

  for (const t of allTasks) {
    const isManaged = managedJobIds.has(t.id)
    const spec = parseJsonSafe(t.spec_json, {})
    if (t.status === '执行中') {
      runningTotal += 1
      if (!isManaged) runningMain += 1
    }
    if (spec.pending_question?.status === 'pending') {
      pendingGateQuestions += 1
    }
    if (t.dead_lettered_at) {
      deadLetters += 1
    }
    if (!isManaged) {
      if (t.status === '待验收') pendingReview += 1
      else if (t.status === '待拆解') pendingUnassigned += 1
      else if (t.status === '已分派' && !t.paused_at && !t.dead_lettered_at) pendingAssigned += 1
    }
  }

  let reconcilingCount = 0
  if (tableExists(db, 'task_runs')) {
    reconcilingCount = Number(db.prepare("SELECT count(*) AS n FROM task_runs WHERE state='reconciling'").get()?.n || 0)
  }

  let recentFailures24h = 0
  if (tableExists(db, 'task_failures')) {
    const since24h = new Date(endDate.getTime() - 24 * 3600000).toISOString()
    recentFailures24h = Number(db.prepare('SELECT count(*) AS n FROM task_failures WHERE ts >= ? AND ts <= ?').get(since24h, endDate.toISOString())?.n || 0)
  }

  const openBreakers = []
  try {
    const bStatus = dispatcher?.breakerStatus?.() || {}
    for (const [pool, info] of Object.entries(bStatus)) {
      if (info && (info.state === 'open' || info.state === 'half_open' || info.tripped)) {
        openBreakers.push({ pool, state: info.state || 'open', failures: info.consecutive_failures || 0 })
      }
    }
  } catch {}

  let quarantinedToday = []
  if (tableExists(db, 'model_daily_quarantine')) {
    try {
      quarantinedToday = listTodayQuarantined(db, endDate, { readOnly: true })
    } catch {}
  }

  let sweepPendingCount = 0
  try {
    const latestSweep = sweep?.latest?.()?.sweep
    if (latestSweep) {
      sweepPendingCount = (latestSweep.items || []).filter(i => i.state === 'pending').length +
        (latestSweep.suggestions || []).filter(s => s.state === 'pending').length
    }
  } catch {}

  const expiring48h = rsi.quarantine_and_quota.expiring_soon_48h || []
  const topProposals = rsi.proposals.slice(0, 2).map(p => ({
    proposal_key: p.proposal_key,
    category: p.category,
    severity: p.severity,
    title: p.title,
    evidence: p.evidence,
    existing_task_id: p.existing_task_id
  }))

  const dayStr = shanghaiDay(endDate)
  const lines = [
    `【Agent Console · 秘书简报 (${dayStr})】`,
    `• 运行态势：在途 ${runningMain} 项主任务（全链路 ${runningTotal} 项）｜近 ${rsi.window.days} 天健康分 ${rsi.health_score}（完单 ${rsi.throughput.completed_count}${rsi.throughput.first_pass_pct !== null ? `，一次通过 ${rsi.throughput.first_pass_pct}%` : ''}）`,
    `• 待办积压：待验收 ${pendingReview} 项｜待门禁确认 ${pendingGateQuestions} 项｜待拆解 ${pendingUnassigned} 项｜已分派待跑 ${pendingAssigned} 项${sweepPendingCount ? `｜巡检待确认 ${sweepPendingCount} 项` : ''}`,
    `• 异常告警：死信 ${deadLetters} 项｜待对账 ${reconcilingCount} 项｜近 24h 失败 ${recentFailures24h} 次｜今日避让 ${quarantinedToday.length} 路${openBreakers.length ? `｜断路器熔断 ${openBreakers.map(b => b.pool).join(',')}` : ''}`
  ]

  if (expiring48h.length > 0) {
    const expSummary = expiring48h.slice(0, 3).map(h => `${h.title}（${h.urgent ? '<24h' : '<48h'}）`).join('；')
    lines.push(`• 48h 临期额度：共 ${expiring48h.length} 项 —— ${expSummary}`)
  } else {
    lines.push('• 48h 临期额度：暂无即将到期批次')
  }

  if (topProposals.length > 0) {
    lines.push(`• RSI 自检洞察（Top ${topProposals.length}）：`)
    for (const p of topProposals) {
      lines.push(`  - [${p.severity === 'high' ? '高优' : '建议'}] ${p.title}（${p.evidence}）`)
    }
  } else {
    lines.push('• RSI 自检洞察：近期系统指标平稳，暂无高优改进提案')
  }

  const text = redact(lines.join('\n'), cfg || {})

  return {
    generated_at: endDate.toISOString(),
    day: dayStr,
    window_days: rsi.window.days,
    health_score: rsi.health_score,
    running: {
      main: runningMain,
      total: runningTotal
    },
    backlog: {
      pending_review: pendingReview,
      pending_gate_questions: pendingGateQuestions,
      pending_unassigned: pendingUnassigned,
      pending_assigned: pendingAssigned,
      sweep_pending: sweepPendingCount
    },
    alerts: {
      dead_letters: deadLetters,
      reconciling: reconcilingCount,
      recent_failures_24h: recentFailures24h,
      open_breakers: openBreakers,
      quarantined_today_count: quarantinedToday.length
    },
    expiring_48h: expiring48h,
    top_proposals: topProposals,
    text
  }
}

export async function sendSecretaryBrief(ledger, {
  dispatcher = null,
  cfg = null,
  sweep = null,
  sweepNotify = null,
  anomalyNotify = null,
  notify = false,
  days = 7,
  now = new Date(),
  hubRoot = null
} = {}) {
  const brief = buildSecretaryBrief(ledger, { dispatcher, cfg, sweep, days, now, hubRoot })
  const feishuConfigured = Boolean(sweepNotify || anomalyNotify?.enabled)

  if (!notify) {
    return {
      ok: true,
      brief,
      feishu_configured: feishuConfigured,
      notified: false,
      notify_status: 'skipped',
      channel: null
    }
  }

  if (!feishuConfigured) {
    return {
      ok: true,
      brief,
      feishu_configured: false,
      notified: false,
      notify_status: 'unconfigured',
      channel: null,
      reason: '未配置飞书通知通道，简报已在控制台生成'
    }
  }

  const uuid = `secretary-brief-${brief.day}-${Date.now().toString(36)}`
  let channel = null
  try {
    if (sweepNotify) {
      channel = 'sweep_feishu'
      if (typeof sweepNotify.notifyBrief === 'function') {
        await sweepNotify.notifyBrief(brief.text, uuid)
      } else if (typeof sweepNotify.notifyText === 'function') {
        await sweepNotify.notifyText(brief.text, uuid)
      } else {
        throw new Error('FeishuNotify 缺少文本发送能力')
      }
      return {
        ok: true,
        brief,
        feishu_configured: true,
        notified: true,
        notify_status: 'ok',
        channel
      }
    }
    if (anomalyNotify?.enabled && typeof anomalyNotify.sendChatText === 'function') {
      channel = 'feishu_room'
      const sent = await anomalyNotify.sendChatText(brief.text, uuid)
      return {
        ok: true,
        brief,
        feishu_configured: true,
        notified: Boolean(sent),
        notify_status: sent ? 'ok' : 'unconfigured',
        channel
      }
    }
  } catch (err) {
    return {
      ok: true,
      brief,
      feishu_configured: true,
      notified: false,
      notify_status: 'failed',
      channel,
      error: redact(err?.message || '飞书推送失败', cfg || {})
    }
  }

  return {
    ok: true,
    brief,
    feishu_configured: false,
    notified: false,
    notify_status: 'unconfigured',
    channel: null
  }
}
