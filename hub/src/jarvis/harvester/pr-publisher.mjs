import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {expandUserPath, toTildeDisplay} from '../safe-path.mjs'
import {runManagedCommand} from '../safe-proc.mjs'

const SEV_RANK = Object.freeze({critical: 4, high: 3, medium: 2, low: 1})
const SAFE_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'protocol.ext.allow=never'
])

export function parseGithubRepoSlug(remoteUrl) {
  const raw = String(remoteUrl || '').trim()
  if (!raw) return null
  const httpsMatch = raw.match(/^https?:\/\/(?:[^/@]+@)?github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i)
  if (httpsMatch) return httpsMatch[1]
  const sshMatch = raw.match(/^git@github\.com:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/i)
  if (sshMatch) return sshMatch[1]
  return null
}

export function buildConsensusFingerprint(repoDisplay, findings = []) {
  const sig = findings
    .map(f => `${String(f.file || f.title || '').toLowerCase()}:${Number(f.line || 0)}:${String(f.severity || '').toLowerCase()}`)
    .sort()
    .join('|')
  return createHash('sha256').update(`${repoDisplay}|${sig}`).digest('hex').slice(0, 10)
}

/**
 * Unified 4-section PR Markdown format requested by owner:
 * 1. 为什么改  2. 怎么改  3. 有什么效果  4. 是否有风险
 */
export function formatStructuredFourSectionPrMarkdown({
  heading,
  dateKey,
  repoDisplay,
  models = [],
  items = [],
  sourceLabel = '夜间双盲代码体检'
}) {
  const lines = [
    `# ${heading}`,
    '',
    `- **来源**：Jarvis 临期算力收割（${sourceLabel}） · 日期 \`${dateKey}\``,
    `- **目标仓库**：\`${repoDisplay}\``,
    `- **参与模型**：${models.map(m => `\`${m}\``).join(' × ') || '`multi-model`'}`,
    `- **提案/共性问题数**：**${items.length}** 项`,
    ''
  ]

  lines.push('## 1. 为什么改', '')
  items.forEach((it, idx) => {
    const loc = it.file ? `\`${it.file}${it.line ? `:${it.line}` : ''}\`` : `**${it.title || `事项 #${idx + 1}`}**`
    const sev = it.severity ? `[${String(it.severity).toUpperCase()}] ` : ''
    const why = it.why || it.summary || '发现双盲共性缺陷/体验痛点'
    lines.push(`${idx + 1}. ${sev}${loc}：${why}`)
    if (it.corroboration) {
      lines.push(`   - **互证/证据**：${it.corroboration}`)
    }
  })

  lines.push('', '## 2. 怎么改', '')
  items.forEach((it, idx) => {
    const loc = it.file ? `\`${it.file}${it.line ? `:${it.line}` : ''}\`` : `**${it.title || `事项 #${idx + 1}`}**`
    const how = it.how || it.suggestion || '按目标文件最小范围定点修复并补齐对应回归测试'
    lines.push(`${idx + 1}. ${loc}：${how}`)
  })

  lines.push('', '## 3. 有什么效果', '')
  items.forEach((it, idx) => {
    const label = it.title || it.file || `事项 #${idx + 1}`
    const impact = it.impact || '消除双盲共识确认的稳定性/安全/体验隐患，降低后续回归风险'
    lines.push(`${idx + 1}. **${label}**：${impact}`)
  })

  lines.push('', '## 4. 是否有风险', '')
  items.forEach((it, idx) => {
    const label = it.title || it.file || `事项 #${idx + 1}`
    const risk = it.risk || '改动聚焦局部边界逻辑，低回归风险；合并前需跑通对应单测，若异常可直接 revert 本分支提交'
    lines.push(`${idx + 1}. **${label}**：${risk}`)
  })

  return lines.join('\n').trim() + '\n'
}

export function formatDualBlindAuditPrMarkdown({dateKey, repoDisplay, models = [], findings = []}) {
  return formatStructuredFourSectionPrMarkdown({
    heading: `夜间双盲代码体检共识报告（${dateKey}）`,
    dateKey,
    repoDisplay,
    models,
    items: findings,
    sourceLabel: '双盲代码体检'
  })
}

/**
 * Decoupled publisher that turns verified dual-blind consensus findings or UX evolution proposals
 * into clean, idempotent GitHub Draft PRs using isolated temporary git worktrees
 * (never touches the user's primary working directory or active branch).
 */
function resolveGhBinary(explicit = null) {
  if (explicit && explicit !== 'gh') return explicit
  for (const cand of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    try {
      if (fs.existsSync(cand)) return cand
    } catch {}
  }
  return explicit || 'gh'
}

export class DualBlindPrPublisher {
  constructor({
    homeDir = os.homedir(),
    runCommandFn = runManagedCommand,
    ghBinary = null,
    gitBinary = '/usr/bin/git'
  } = {}) {
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.runCommandFn = typeof runCommandFn === 'function' ? runCommandFn : runManagedCommand
    this.ghBinary = runCommandFn !== runManagedCommand ? (ghBinary || 'gh') : resolveGhBinary(ghBinary)
    this.gitBinary = gitBinary
  }

  async publishStructuredPr({
    repoPath,
    dateKey,
    category = 'audit',
    sourceLabel = '夜间双盲代码体检',
    models = [],
    items = [],
    minSeverity = null,
    draft = true
  }) {
    const minRank = minSeverity ? (SEV_RANK[String(minSeverity).toLowerCase()] || 0) : 0
    const qualified = (Array.isArray(items) ? items : []).filter(item => {
      if (!minRank) return true
      return (SEV_RANK[String(item?.severity || 'medium').toLowerCase()] || 0) >= minRank
    })

    const repoAbs = expandUserPath(repoPath, this.homeDir)
    const repoDisplay = toTildeDisplay(repoAbs, this.homeDir)

    if (qualified.length === 0) {
      return {repo: repoDisplay, created: false, skipped: true, reason: 'below_min_severity'}
    }
    if (!fs.existsSync(path.join(repoAbs, '.git'))) {
      return {repo: repoDisplay, created: false, skipped: true, reason: 'not_a_git_repo'}
    }

    const remoteRes = await this.runCommandFn(
      this.gitBinary,
      [...SAFE_GIT_FLAGS, '-C', repoAbs, 'remote', 'get-url', 'origin'],
      {cwd: repoAbs, timeoutMs: 5000}
    )
    const slug = remoteRes.ok ? parseGithubRepoSlug(remoteRes.stdout) : null
    if (!slug) {
      return {repo: repoDisplay, created: false, skipped: true, reason: 'no_github_remote'}
    }

    const safeCat = String(category || 'audit').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'audit'
    const fingerprint = buildConsensusFingerprint(`${safeCat}:${repoDisplay}`, qualified)
    const branchName = `harvester/${safeCat}-${dateKey}-${fingerprint}`

    const existingRes = await this.runCommandFn(
      this.ghBinary,
      ['pr', 'list', '--repo', slug, '--state', 'open', '--head', branchName, '--json', 'url,number'],
      {cwd: repoAbs, timeoutMs: 12_000}
    )
    if (existingRes.ok) {
      try {
        const list = JSON.parse(existingRes.stdout || '[]')
        if (Array.isArray(list) && list.length > 0 && list[0]?.url) {
          return {
            repo: repoDisplay,
            github_repo: slug,
            created: false,
            skipped: true,
            reason: 'pr_already_open',
            pr_url: list[0].url,
            branch: branchName
          }
        }
      } catch {}
    }

    let baseBranch = 'main'
    const baseRefRes = await this.runCommandFn(
      this.gitBinary,
      [...SAFE_GIT_FLAGS, '-C', repoAbs, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      {cwd: repoAbs, timeoutMs: 5000}
    )
    if (baseRefRes.ok && baseRefRes.stdout.trim()) {
      baseBranch = baseRefRes.stdout.trim().replace(/^origin\//, '')
    }

    const tmpWt = fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-hv-${safeCat}-`))
    let worktreeAdded = false
    try {
      const startRef = `origin/${baseBranch}`
      let addRes = await this.runCommandFn(
        this.gitBinary,
        [...SAFE_GIT_FLAGS, '-C', repoAbs, 'worktree', 'add', '-B', branchName, tmpWt, startRef],
        {cwd: repoAbs, timeoutMs: 20_000}
      )
      if (!addRes.ok) {
        addRes = await this.runCommandFn(
          this.gitBinary,
          [...SAFE_GIT_FLAGS, '-C', repoAbs, 'worktree', 'add', '-B', branchName, tmpWt, 'HEAD'],
          {cwd: repoAbs, timeoutMs: 20_000}
        )
      }
      if (!addRes.ok) {
        return {repo: repoDisplay, github_repo: slug, created: false, skipped: false, error: `worktree_add_failed: ${addRes.stderr.slice(0, 180)}`}
      }
      worktreeAdded = true

      const reportRel = path.posix.join('docs', 'harvester-audits', `${safeCat}-${dateKey}-${fingerprint}.md`)
      const reportAbs = path.join(tmpWt, reportRel)
      fs.mkdirSync(path.dirname(reportAbs), {recursive: true})
      const heading = safeCat === 'ux-evolution'
        ? `Jarvis 真实会话体验复盘与自进化提案（${dateKey}）`
        : `夜间双盲代码体检共识报告（${dateKey}）`
      const reportMd = formatStructuredFourSectionPrMarkdown({
        heading,
        dateKey,
        repoDisplay,
        models,
        items: qualified,
        sourceLabel
      })
      fs.writeFileSync(reportAbs, reportMd, 'utf8')

      const addFileRes = await this.runCommandFn(
        this.gitBinary,
        [...SAFE_GIT_FLAGS, '-C', tmpWt, 'add', '--', reportRel],
        {cwd: tmpWt, timeoutMs: 10_000}
      )
      if (!addFileRes.ok) {
        return {repo: repoDisplay, github_repo: slug, created: false, skipped: false, error: `git_add_failed: ${addFileRes.stderr.slice(0, 180)}`}
      }

      const commitMsg = safeCat === 'ux-evolution'
        ? `chore(ux-evolution): Jarvis session review & self-evolution proposals (${dateKey}, ${qualified.length} items)`
        : `chore(audit): nightly dual-blind consensus report (${dateKey}, ${qualified.length} findings)`
      const commitRes = await this.runCommandFn(
        this.gitBinary,
        [...SAFE_GIT_FLAGS, '-C', tmpWt, 'commit', '-m', commitMsg],
        {cwd: tmpWt, timeoutMs: 15_000}
      )
      if (!commitRes.ok) {
        return {repo: repoDisplay, github_repo: slug, created: false, skipped: false, error: `git_commit_failed: ${commitRes.stderr.slice(0, 180)}`}
      }

      const pushRes = await this.runCommandFn(
        this.gitBinary,
        [...SAFE_GIT_FLAGS, '-C', tmpWt, 'push', '-u', 'origin', branchName],
        {cwd: tmpWt, timeoutMs: 30_000}
      )
      if (!pushRes.ok) {
        return {repo: repoDisplay, github_repo: slug, created: false, skipped: false, error: `git_push_failed: ${pushRes.stderr.slice(0, 180)}`}
      }

      const topSev = String(qualified[0]?.severity || 'medium').toUpperCase()
      const prTitle = safeCat === 'ux-evolution'
        ? `feat(jarvis-evolution): ${dateKey} 真实会话体验复盘提出 ${qualified.length} 项优化提案`
        : `audit(jarvis): ${dateKey} 双盲共识发现 ${qualified.length} 项缺陷（最高 ${topSev}）`
      const ghArgs = [
        'pr', 'create',
        '--repo', slug,
        '--base', baseBranch,
        '--head', branchName,
        '--title', prTitle,
        '--body', reportMd
      ]
      if (draft) ghArgs.push('--draft')

      const prRes = await this.runCommandFn(this.ghBinary, ghArgs, {cwd: tmpWt, timeoutMs: 25_000})
      if (!prRes.ok) {
        return {repo: repoDisplay, github_repo: slug, created: false, skipped: false, branch: branchName, error: `gh_pr_create_failed: ${prRes.stderr.slice(0, 200)}`}
      }
      const prUrl = String(prRes.stdout || '').trim().split(/\s+/).find(s => /^https:\/\/github\.com\//i.test(s)) || String(prRes.stdout || '').trim()
      return {
        repo: repoDisplay,
        github_repo: slug,
        created: true,
        skipped: false,
        branch: branchName,
        pr_url: prUrl,
        findings_count: qualified.length
      }
    } finally {
      if (worktreeAdded) {
        await this.runCommandFn(
          this.gitBinary,
          [...SAFE_GIT_FLAGS, '-C', repoAbs, 'worktree', 'remove', '--force', tmpWt],
          {cwd: repoAbs, timeoutMs: 10_000}
        ).catch(() => {})
      }
      try { fs.rmSync(tmpWt, {recursive: true, force: true}) } catch {}
    }
  }

  async publishRepoConsensusPr({repoPath, dateKey, models = [], findings = [], minSeverity = 'medium', draft = true}) {
    return await this.publishStructuredPr({
      repoPath,
      dateKey,
      category: 'audit',
      sourceLabel: '双盲代码体检',
      models,
      items: findings,
      minSeverity,
      draft
    })
  }

  async publishFromCodeAuditData({auditData, dateKey, minSeverity = 'medium', draft = true} = {}) {
    const repos = Array.isArray(auditData?.repos) ? auditData.repos : []
    const results = []
    for (const r of repos) {
      if (!r?.repo || !Array.isArray(r.consensus) || r.consensus.length === 0) continue
      const res = await this.publishRepoConsensusPr({
        repoPath: r.repo,
        dateKey,
        models: r.models || [],
        findings: r.consensus,
        minSeverity,
        draft
      })
      results.push(res)
    }
    return results
  }

  async publishFromUxEvolutionData({uxData, dateKey, draft = true} = {}) {
    const proposals = Array.isArray(uxData?.proposals) ? uxData.proposals : []
    if (proposals.length === 0) return []
    const byRepo = new Map()
    for (const p of proposals) {
      const repo = p.repo || '~/agent-console'
      if (!byRepo.has(repo)) byRepo.set(repo, [])
      byRepo.get(repo).push(p)
    }
    const results = []
    for (const [repo, items] of byRepo.entries()) {
      const res = await this.publishStructuredPr({
        repoPath: repo,
        dateKey,
        category: 'ux-evolution',
        sourceLabel: '真实会话复盘与体验自进化',
        models: uxData?.models || [],
        items,
        minSeverity: null,
        draft
      })
      results.push(res)
    }
    return results
  }
}
