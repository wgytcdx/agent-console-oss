import fs from 'node:fs'
import path from 'node:path'
import {parseJsonFromLlmText} from '../llm-client.mjs'
import {expandUserPath, toTildeDisplay} from '../../safe-path.mjs'
import {runManagedCommand} from '../../safe-proc.mjs'

const SOURCE_EXTS = new Set(['.mjs', '.js', '.ts', '.tsx', '.go', '.swift', '.kt', '.py'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist', '.build', '.gradle', 'workspaces', 'data', 'logs', 'test', 'tests', '__tests__', 'fixtures', 'contract'])
const CHUNK_CHAR_BUDGET = 11_000

const INTENSITY_SHARDS = Object.freeze({
  standard: 3,
  deep: 6,
  burn_expiring: 10
})

export function mergeDualBlindFindings(findingsA = [], findingsB = []) {
  const norm = (list, reviewer) => (Array.isArray(list) ? list : [])
    .filter(x => x && typeof x === 'object' && x.file && (x.why || x.summary))
    .map(x => ({
      file: String(x.file).trim().replace(/^\.?\//, ''),
      line: Number.isFinite(Number(x.line)) ? Math.max(0, Math.trunc(Number(x.line))) : 0,
      severity: ['critical', 'high', 'medium', 'low'].includes(String(x.severity || '').toLowerCase())
        ? String(x.severity).toLowerCase()
        : 'medium',
      category: String(x.category || 'general').trim().slice(0, 48),
      summary: String(x.why || x.summary || '').trim().slice(0, 260),
      why: String(x.why || x.summary || '').trim().slice(0, 280),
      how: String(x.how || x.suggestion || '').trim().slice(0, 280),
      suggestion: String(x.how || x.suggestion || '').trim().slice(0, 280),
      impact: String(x.impact || '').trim().slice(0, 220),
      risk: String(x.risk || '').trim().slice(0, 220),
      reviewer
    }))

  const aList = norm(findingsA, 'model_a')
  const bList = norm(findingsB, 'model_b')
  const usedB = new Set()
  const consensus = []
  const singleOnly = []
  const sevRank = {critical: 4, high: 3, medium: 2, low: 1}

  for (const fa of aList) {
    let matchedIdx = -1
    for (let i = 0; i < bList.length; i++) {
      if (usedB.has(i)) continue
      const fb = bList[i]
      const sameFile = fa.file.toLowerCase() === fb.file.toLowerCase() ||
        path.basename(fa.file).toLowerCase() === path.basename(fb.file).toLowerCase()
      const closeLine = fa.line === 0 || fb.line === 0 || Math.abs(fa.line - fb.line) <= 25
      if (sameFile && closeLine) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx >= 0) {
      usedB.add(matchedIdx)
      const fb = bList[matchedIdx]
      const higherSev = (sevRank[fa.severity] || 0) >= (sevRank[fb.severity] || 0) ? fa.severity : fb.severity
      consensus.push({
        file: fa.file,
        line: fa.line || fb.line,
        severity: higherSev,
        category: fa.category || fb.category,
        summary: fa.summary,
        why: fa.why || fb.why,
        corroboration: fb.summary,
        how: fa.how || fb.how,
        suggestion: fa.suggestion || fb.suggestion,
        impact: fa.impact || fb.impact || '消除双盲共识确认的安全/稳定性缺陷',
        risk: fa.risk || fb.risk || '定点修复边界逻辑，合并前通过仓库单测即可控',
        confidence: 'consensus_high'
      })
    } else {
      singleOnly.push(fa)
    }
  }
  for (let i = 0; i < bList.length; i++) {
    if (!usedB.has(i)) singleOnly.push(bList[i])
  }

  consensus.sort((x, y) => (sevRank[y.severity] || 0) - (sevRank[x.severity] || 0))
  return {consensus, singleOnly}
}

async function listCoreSourceFiles(repoAbs, maxFiles = 200) {
  const results = []
  const walk = async (dir, relBase, depth) => {
    if (depth > 5 || results.length >= maxFiles) return
    let entries
    try {
      entries = await fs.promises.readdir(dir, {withFileTypes: true})
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const ent of entries) {
      if (results.length >= maxFiles) break
      if (!ent?.name || ent.name.startsWith('.')) continue
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue
        await walk(path.join(dir, ent.name), relBase ? `${relBase}/${ent.name}` : ent.name, depth + 1)
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase()
        if (!SOURCE_EXTS.has(ext)) continue
        if (/\.test\.|\.spec\.|Test\.swift$|Test\.kt$/i.test(ent.name)) continue
        const full = path.join(dir, ent.name)
        try {
          const st = await fs.promises.lstat(full)
          if (st.isSymbolicLink() || st.size < 400 || st.size > 180_000) continue
          results.push({rel: relBase ? `${relBase}/${ent.name}` : ent.name, full, size: st.size, mtimeMs: st.mtimeMs})
        } catch {}
      }
    }
  }
  await walk(repoAbs, '', 0)
  // Prioritize recently modified files first, deterministic tie-break by rel path
  results.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel))
  return results
}

function buildNumberedExcerpt(content, maxChars) {
  const lines = String(content || '').split('\n')
  const out = []
  let chars = 0
  for (let i = 0; i < lines.length; i++) {
    const line = `${i + 1}: ${lines[i]}`
    if (chars + line.length + 1 > maxChars) break
    out.push(line)
    chars += line.length + 1
  }
  return out.join('\n')
}

export function createCodeAuditPlugin({runCommandFn = runManagedCommand} = {}) {
  return {
    id: 'code_audit',
    name: '夜间双盲代码体检',
    description: '滚动分片深审核心源码 + 近 24h Diff，两路模型双盲共识去噪，自动提 4 段式 Draft PR 并落控制台修复工单',
    priority: 10,
    estimatedCostPct: 16,

    async run({policy, homeDir, llmClient, getState, setState}) {
      const repos = Array.isArray(policy.audit_repos) ? policy.audit_repos.filter(Boolean) : []
      if (repos.length === 0) {
        return {
          status: 'skipped',
          headline: '未配置待体检仓库（audit_repos 为空）',
          summary_markdown: '- 可在 `~/.jarvis/policy.json` 的 `harvester.audit_repos` 中配置关注的本地 Git 仓库路径。',
          data: {repos_checked: 0, consensus: []}
        }
      }

      const [modelA, modelB] = policy.audit_models.length >= 2
        ? [policy.audit_models[0], policy.audit_models[1]]
        : ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol']
      const intensity = String(policy.intensity || 'deep')
      const shardsPerRepo = INTENSITY_SHARDS[intensity] || INTENSITY_SHARDS.deep

      let totalIn = 0
      let totalOut = 0
      const repoReports = []
      const allConsensus = []

      const system = [
        '你是严格的代码安全与稳定性审计专家。',
        '仅输出合法 JSON 对象：{"findings":[{"file":"","line":0,"severity":"critical|high|medium|low","category":"security|concurrency|memory|logic","why":"为什么改(精确问题根因,<=80字)","how":"怎么改(具体修复方法,<=80字)","impact":"有什么效果(<=60字)","risk":"是否有风险与回归点(<=60字)"}]}。',
        '严格要求：只报告真实存在的高价值缺陷，每片最多返回 3 条；无真实缺陷返回 {"findings":[]}。'
      ].join('')

      for (const rawRepo of repos.slice(0, 4)) {
        const repoAbs = expandUserPath(rawRepo, homeDir)
        if (!fs.existsSync(path.join(repoAbs, '.git'))) continue
        const repoDisplay = toTildeDisplay(repoAbs, homeDir)

        // Build deep audit shards: Shard 0 = recent 24h core diff (if any) + rolling full-file shards across repo
        const shards = []
        const gitRes = await runCommandFn(
          '/usr/bin/git',
          [
            '-c', 'core.hooksPath=/dev/null',
            '-c', 'core.fsmonitor=false',
            '-c', 'protocol.ext.allow=never',
            '-C', repoAbs,
            'log', '--since=24 hours ago', '-n', '8', '-p', '--stat', '--',
            ':!*.json', ':!*.lock', ':!*.svg', ':!*.webp', ':!*.png', ':!*.gif', ':!*test*'
          ],
          {cwd: repoAbs, timeoutMs: 12_000, maxBytes: 128 * 1024}
        )
        const diffText = String(gitRes.stdout || '').trim()
        if (diffText) {
          shards.push({
            label: 'recent-24h-diff',
            payload: `【近24小时核心变更 Diff】\n${diffText.slice(0, CHUNK_CHAR_BUDGET)}`
          })
        }

        const sourceFiles = await listCoreSourceFiles(repoAbs, 160)
        const cursorKey = `code_audit_cursor:${repoDisplay}`
        const savedCursor = Number(typeof getState === 'function' ? (getState(cursorKey) ?? 0) : 0)
        let cursor = Number.isInteger(savedCursor) && savedCursor >= 0 && savedCursor < sourceFiles.length ? savedCursor : 0

        const fileShardTarget = Math.max(0, shardsPerRepo - shards.length)
        let filesRead = 0
        for (let s = 0; s < fileShardTarget && sourceFiles.length > 0 && filesRead < sourceFiles.length; s++) {
          const f = sourceFiles[cursor % sourceFiles.length]
          cursor = (cursor + 1) % sourceFiles.length
          filesRead += 1
          try {
            const raw = await fs.promises.readFile(f.full, 'utf8')
            const numbered = buildNumberedExcerpt(raw, CHUNK_CHAR_BUDGET)
            if (numbered.trim()) {
              shards.push({
                label: f.rel,
                payload: `【完整源码精读文件: ${f.rel}】\n${numbered}`
              })
            }
          } catch {}
        }
        if (typeof setState === 'function' && sourceFiles.length > 0) {
          setState(cursorKey, cursor)
        }

        if (shards.length === 0) {
          repoReports.push({repo: repoDisplay, models: [modelA, modelB], shards_audited: 0, consensus: [], single_only: [], single_only_count: 0, model_status: []})
          continue
        }

        const repoFindingsA = []
        const repoFindingsB = []
        const statusAgg = {
          [modelA]: {ok_shards: 0, fail_shards: 0, tokens: 0, latency_ms: 0, last_error: null},
          [modelB]: {ok_shards: 0, fail_shards: 0, tokens: 0, latency_ms: 0, last_error: null}
        }

        for (const shard of shards) {
          const prompt = `仓库：${repoDisplay} · 分片：${shard.label}\n请精读以下源码并找出真实的安全、并发竞态、内存泄漏或关键逻辑缺陷：\n\n${shard.payload}`
          const [resA, resB] = await Promise.all([
            llmClient.complete({model: modelA, system, prompt, temperature: 0.1, maxTokens: 4096, enableThinking: false, timeoutMs: 90_000}),
            llmClient.complete({model: modelB, system, prompt, temperature: 0.1, maxTokens: 4096, enableThinking: false, timeoutMs: 90_000})
          ])
          totalIn += (resA.input_tokens || 0) + (resB.input_tokens || 0)
          totalOut += (resA.output_tokens || 0) + (resB.output_tokens || 0)

          const parsedA = resA.ok ? parseJsonFromLlmText(resA.text) : null
          const parsedB = resB.ok ? parseJsonFromLlmText(resB.text) : null

          statusAgg[modelA].tokens += (resA.input_tokens || 0) + (resA.output_tokens || 0)
          statusAgg[modelA].latency_ms += resA.latency_ms || 0
          if (resA.ok && parsedA && Array.isArray(parsedA.findings)) {
            statusAgg[modelA].ok_shards += 1
            repoFindingsA.push(...parsedA.findings)
          } else {
            statusAgg[modelA].fail_shards += 1
            statusAgg[modelA].last_error = resA.error || 'INVALID_JSON'
          }

          statusAgg[modelB].tokens += (resB.input_tokens || 0) + (resB.output_tokens || 0)
          statusAgg[modelB].latency_ms += resB.latency_ms || 0
          if (resB.ok && parsedB && Array.isArray(parsedB.findings)) {
            statusAgg[modelB].ok_shards += 1
            repoFindingsB.push(...parsedB.findings)
          } else {
            statusAgg[modelB].fail_shards += 1
            statusAgg[modelB].last_error = resB.error || 'INVALID_JSON'
          }
        }

        const merged = mergeDualBlindFindings(repoFindingsA, repoFindingsB)
        const modelStatus = [modelA, modelB].map(m => ({
          model: m,
          ok: statusAgg[m].ok_shards > 0,
          ok_shards: statusAgg[m].ok_shards,
          fail_shards: statusAgg[m].fail_shards,
          findings_count: m === modelA ? repoFindingsA.length : repoFindingsB.length,
          tokens: statusAgg[m].tokens,
          latency_ms: statusAgg[m].latency_ms,
          error: statusAgg[m].ok_shards > 0 ? null : (statusAgg[m].last_error || 'FAILED')
        }))

        repoReports.push({
          repo: repoDisplay,
          models: [modelA, modelB],
          shards_audited: shards.length,
          shard_labels: shards.map(s => s.label),
          model_status: modelStatus,
          consensus: merged.consensus,
          single_only: merged.singleOnly,
          single_only_count: merged.singleOnly.length
        })
        for (const item of merged.consensus) {
          allConsensus.push({repo: repoDisplay, ...item})
        }
      }

      const totalShards = repoReports.reduce((s, r) => s + Number(r.shards_audited || 0), 0)
      const totalSingle = repoReports.reduce((s, r) => s + Number(r.single_only_count || 0), 0)
      const degradedModels = repoReports.flatMap(r => (r.model_status || []).filter(m => !m.ok).map(m => `${r.repo}/${m.model}: ${m.error}`))

      const bothFailedAll = repoReports.length > 0 && repoReports.every(r => (r.model_status || []).length > 0 && r.model_status.every(m => !m.ok))
      if (bothFailedAll) {
        throw new Error(`双盲深度审计两路模型均未返回有效 JSON（${degradedModels.join('; ')}）`)
      }

      const mdLines = []
      mdLines.push(`- 算力档位：**${intensity}** · 累计深审 **${repoReports.length}** 仓 **${totalShards}** 个核心源码分片（\`${modelA}\` × \`${modelB}\` 双盲交叉）。`)
      if (allConsensus.length === 0) {
        mdLines.push(`- **零双盲共识缺陷**（过滤单模型噪音 ${totalSingle} 条）。`)
      } else {
        mdLines.push(`- 命中 **${allConsensus.length}** 项双盲共识缺陷（过滤单模型噪音 ${totalSingle} 条）：`)
        for (const f of allConsensus.slice(0, 8)) {
          mdLines.push(`  - **[${f.severity.toUpperCase()}]** \`${f.repo}\` · \`${f.file}:${f.line}\``)
          mdLines.push(`    - 为什么改：${f.why}`)
          mdLines.push(`    - 怎么改：${f.how}`)
          mdLines.push(`    - 有什么效果：${f.impact}`)
          mdLines.push(`    - 是否有风险：${f.risk}`)
        }
      }
      if (degradedModels.length > 0) {
        mdLines.push(`- ⚠️ 局部模型降级：${degradedModels.slice(0, 4).join('；')}`)
      }

      return {
        status: 'succeeded',
        headline: allConsensus.length > 0
          ? `深审 ${totalShards} 分片发现 ${allConsensus.length} 项双盲共识缺陷`
          : `深审 ${repoReports.length} 仓 ${totalShards} 分片，零双盲共识缺陷`,
        summary_markdown: mdLines.join('\n'),
        input_tokens: totalIn,
        output_tokens: totalOut,
        data: {intensity, total_shards: totalShards, repos: repoReports, consensus: allConsensus, degraded_models: degradedModels}
      }
    }
  }
}
