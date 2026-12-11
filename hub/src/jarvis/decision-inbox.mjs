import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {
  DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS,
  classifySpecialHighRiskMatter,
  formatTtlHumanZh,
  normalizeMatterScope
} from './permissions.mjs'
import {formatStalledDuration} from '../task-watchdog.mjs'
import {DEFAULT_BACKLOG_AGING_THRESHOLDS, resolveBacklogAgingThresholds} from '../anomaly-digest.mjs'

export const DECISION_INBOX_CATEGORIES = Object.freeze([
  'memory_candidate',
  'pending_review_task',
  'anomaly_digest'
])

export const DECISION_URGENCY_RANK = Object.freeze({
  critical: 4,
  high: 3,
  medium: 2,
  low: 1
})

const CATEGORY_SORT_ORDER = Object.freeze({
  anomaly_digest: 0,
  pending_review_task: 1,
  memory_candidate: 2
})

const CATEGORY_LABELS = Object.freeze({
  memory_candidate: '候选记忆待确认',
  pending_review_task: '待验收任务',
  anomaly_digest: '异常摘要待处理'
})

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i
const GIT_BIN = fs.existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git'
const GIT_BASE_ARGS = Object.freeze(['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'])
const CANDIDATE_EXPIRING_SOON_SECONDS = 24 * 3600
const CANDIDATE_EXPIRING_CRITICAL_SECONDS = 6 * 3600

function utcIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function parseIsoMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value !== 'string' || !value.trim()) return 0
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function clampLimit(raw, fallback = 100, max = 500) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.max(1, Math.min(max, Math.floor(n)))
}

function cleanText(text, redactFn = null) {
  const s = String(text ?? '')
  return typeof redactFn === 'function' ? redactFn(s) : s
}

function shortId(id) {
  return String(id || '').slice(0, 8)
}

function runGitReadOnly(cwd, args, {timeoutMs = 8000} = {}) {
  try {
    const stdout = execFileSync(GIT_BIN, [...GIT_BASE_ARGS, '-C', cwd, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    })
    return {ok: true, stdout: stdout.trim()}
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err?.stdout === 'string' ? err.stdout.trim() : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr.trim() : '',
      status: typeof err?.status === 'number' ? err.status : 1
    }
  }
}

export function createReadOnlyGitInspector({timeoutMs = 8000} = {}) {
  return {
    resolveRepoRoot(repoPath) {
      if (typeof repoPath !== 'string' || !repoPath.trim()) return null
      try {
        const real = fs.realpathSync(repoPath.trim())
        const top = runGitReadOnly(real, ['rev-parse', '--show-toplevel'], {timeoutMs})
        if (!top.ok || !top.stdout) return null
        return fs.realpathSync(top.stdout)
      } catch {
        return null
      }
    },

    getRepoHead(repoRoot) {
      const res = runGitReadOnly(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeoutMs})
      return res.ok && res.stdout ? res.stdout : null
    },

    listTaskBranchRefs(repoRoot) {
      const refs = new Map()
      const res = runGitReadOnly(
        repoRoot,
        ['for-each-ref', '--format=%(refname:short)\t%(objectname)', 'refs/heads/agent-task'],
        {timeoutMs}
      )
      if (!res.ok || !res.stdout) return refs
      for (const line of res.stdout.split(/\r?\n/)) {
        const tab = line.indexOf('\t')
        if (tab <= 0) continue
        const branch = line.slice(0, tab).trim()
        const sha = line.slice(tab + 1).trim()
        if (branch && HEX_SHA_RE.test(sha)) {
          refs.set(branch, sha)
        }
      }
      return refs
    },

    resolveCommit(repoRoot, refOrSha) {
      if (typeof refOrSha !== 'string' || !refOrSha.trim()) return null
      const res = runGitReadOnly(repoRoot, ['rev-parse', '--verify', `${refOrSha.trim()}^{commit}`], {timeoutMs})
      return res.ok && res.stdout ? res.stdout : null
    },

    inspectWorktree(worktreePath) {
      if (typeof worktreePath !== 'string' || !worktreePath.trim()) {
        return {exists: false, head: null, dirty: false}
      }
      try {
        if (!fs.existsSync(worktreePath)) return {exists: false, head: null, dirty: false}
      } catch {
        return {exists: false, head: null, dirty: false}
      }
      const headRes = runGitReadOnly(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeoutMs})
      const statusRes = runGitReadOnly(worktreePath, ['status', '--porcelain'], {timeoutMs})
      return {
        exists: true,
        head: headRes.ok && headRes.stdout ? headRes.stdout : null,
        dirty: statusRes.ok ? Boolean(statusRes.stdout.trim()) : false
      }
    },

    isAncestor(repoRoot, ancestorSha, descendantSha) {
      if (!ancestorSha || !descendantSha) return false
      if (ancestorSha === descendantSha) return true
      const res = runGitReadOnly(repoRoot, ['merge-base', '--is-ancestor', ancestorSha, descendantSha], {timeoutMs})
      return res.ok
    },

    countCommits(repoRoot, fromSha, toSha) {
      if (!fromSha || !toSha || fromSha === toSha) return 0
      const res = runGitReadOnly(repoRoot, ['rev-list', '--count', `${fromSha}..${toSha}`], {timeoutMs})
      if (!res.ok) return null
      const n = Number(res.stdout)
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
    },

    countMergeCommits(repoRoot, fromSha, toSha) {
      if (!fromSha || !toSha || fromSha === toSha) return 0
      const res = runGitReadOnly(repoRoot, ['rev-list', '--merges', '--count', `${fromSha}..${toSha}`], {timeoutMs})
      if (!res.ok) return null
      const n = Number(res.stdout)
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
    },

    getParentGraph(repoRoot, commitShas, excludeRef = null) {
      const unique = [...new Set((commitShas || []).filter(s => typeof s === 'string' && HEX_SHA_RE.test(s)))]
      if (unique.length === 0) return new Map()
      const args = ['rev-list', '--parents', ...unique]
      if (excludeRef && HEX_SHA_RE.test(excludeRef)) args.push(`^${excludeRef}`)
      const res = runGitReadOnly(repoRoot, args, {timeoutMs})
      if (!res.ok) return null
      const graph = new Map()
      if (!res.stdout) return graph
      for (const line of res.stdout.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/).filter(Boolean)
        if (parts.length === 0) continue
        graph.set(parts[0], parts.slice(1))
      }
      return graph
    }
  }
}

/**
 * Pure read-only detection of pending-review tasks superseded by a subsequent linear commit chain
 * in the same repository.
 *
 * Strictly NEVER modifies task state, git refs, worktrees, or SQLite rows.
 */
export function detectSupersededPendingTasks(pendingTasks = [], {
  gitInspector = null,
  redactFn = null
} = {}) {
  const inspector = gitInspector || createReadOnlyGitInspector()
  const byTaskId = new Map()
  const linearChains = []

  const defaultInfo = (reason = 'not_applicable') => ({
    applicable: false,
    status: reason,
    repository_root: null,
    repo_head: null,
    branch: null,
    commit: null,
    short_commit: null,
    commits_ahead_of_head: null,
    already_in_head: false,
    worktree_dirty: false,
    superseded: false,
    effective_decision: true,
    chain_role: 'standalone',
    superseded_by: null,
    superseded_by_task_ids: [],
    supersedes_task_ids: [],
    supersedes_count: 0,
    chain_length: 1,
    hint: null
  })

  if (!Array.isArray(pendingTasks) || pendingTasks.length === 0) {
    return {byTaskId, linearChains}
  }

  // Group tasks by canonical repository root
  const repoGroups = new Map()
  for (const task of pendingTasks) {
    if (!task?.id) continue
    if (!task.repository || typeof task.repository !== 'string' || !task.repository.trim()) {
      byTaskId.set(task.id, defaultInfo('no_repository'))
      continue
    }
    const repoRoot = inspector.resolveRepoRoot(task.repository)
    if (!repoRoot) {
      byTaskId.set(task.id, defaultInfo('repository_unavailable'))
      continue
    }
    if (!repoGroups.has(repoRoot)) repoGroups.set(repoRoot, [])
    repoGroups.get(repoRoot).push(task)
  }

  for (const [repoRoot, groupTasks] of repoGroups.entries()) {
    const repoHead = inspector.getRepoHead(repoRoot)
    const branchRefs = inspector.listTaskBranchRefs(repoRoot) || new Map()

    const nodes = []
    const resolvedEntries = []
    for (const task of groupTasks) {
      const expectedBranch = `agent-task/${task.id}`
      let commit = branchRefs.get(expectedBranch) || null
      let branch = commit ? expectedBranch : null

      const wt = inspector.inspectWorktree(task.worktree_path)
      if (!commit && wt.head) {
        commit = wt.head
        branch = expectedBranch
      }
      if (!commit) {
        const specCommit = task.spec?.last_commit || task.spec?.commit_sha || task.spec?.head_commit || null
        if (typeof specCommit === 'string' && HEX_SHA_RE.test(specCommit.trim())) {
          const resolved = inspector.resolveCommit(repoRoot, specCommit.trim())
          if (resolved) commit = resolved
        }
      }

      if (!commit) {
        byTaskId.set(task.id, {
          ...defaultInfo('commit_unresolved'),
          applicable: true,
          repository_root: repoRoot,
          repo_head: repoHead
        })
        continue
      }
      resolvedEntries.push({task, commit, branch, wt})
    }

    // Batch-fetch the commit DAG strictly ahead of repoHead in ONE read-only `git rev-list --parents` call!
    const parentGraph = typeof inspector.getParentGraph === 'function' && resolvedEntries.length > 0
      ? inspector.getParentGraph(repoRoot, resolvedEntries.map(e => e.commit), repoHead)
      : null

    const countAheadInGraph = startSha => {
      if (!parentGraph || !parentGraph.has(startSha)) return 0
      const visited = new Set([startSha])
      const stack = [startSha]
      while (stack.length > 0) {
        const cur = stack.pop()
        const parents = parentGraph.get(cur) || []
        for (const p of parents) {
          if (parentGraph.has(p) && !visited.has(p)) {
            visited.add(p)
            stack.push(p)
          }
        }
      }
      return visited.size
    }

    for (const {task, commit, branch, wt} of resolvedEntries) {
      let alreadyInHead = false
      let commitsAhead = null
      if (repoHead) {
        if (parentGraph) {
          if (commit === repoHead || !parentGraph.has(commit)) {
            alreadyInHead = true
            commitsAhead = 0
          } else {
            commitsAhead = countAheadInGraph(commit)
          }
        } else if (commit === repoHead || inspector.isAncestor(repoRoot, commit, repoHead)) {
          alreadyInHead = true
          commitsAhead = 0
        } else {
          commitsAhead = inspector.countCommits(repoRoot, repoHead, commit)
        }
      }

      const info = {
        ...defaultInfo('evaluated'),
        applicable: true,
        repository_root: repoRoot,
        repo_head: repoHead,
        branch,
        commit,
        short_commit: commit.slice(0, 7),
        commits_ahead_of_head: commitsAhead,
        already_in_head: alreadyInHead,
        worktree_dirty: Boolean(wt.dirty),
        superseded: false,
        effective_decision: true,
        chain_role: 'standalone',
        hint: wt.dirty
          ? '工作区存在未提交改动，暂不判定为被后续提交取代，请核对工作区差异。'
          : null
      }
      byTaskId.set(task.id, info)

      // Only clean tasks with at least 1 commit strictly ahead of repo HEAD participate in superseded chain
      if (!wt.dirty && !alreadyInHead && (commitsAhead === null || commitsAhead > 0)) {
        nodes.push({
          task,
          id: task.id,
          title: cleanText(task.title || '', redactFn),
          updatedAtMs: parseIsoMs(task.updated_at) || parseIsoMs(task.created_at) || 0,
          commit,
          branch,
          commitsAhead: commitsAhead ?? 1,
          info
        })
      }
    }

    if (nodes.length < 2) continue

    // Sort ascending by commitsAhead so potential ancestors come before descendants
    nodes.sort((a, b) =>
      (a.commitsAhead - b.commitsAhead) ||
      (a.updatedAtMs - b.updatedAtMs) ||
      String(a.id).localeCompare(String(b.id))
    )

    // Linear ancestor DAG edges: A -> B iff A.commit != B.commit, A is strict ancestor of B, and A..B has 0 merge commits
    const descendantsByTask = new Map(nodes.map(n => [n.id, new Map()]))
    const ancestorsByTask = new Map(nodes.map(n => [n.id, new Map()]))
    const nodeById = new Map(nodes.map(n => [n.id, n]))

    if (parentGraph) {
      // Fast O(N * chain_depth) pure in-memory walk along strictly single-parent commits!
      const nodesByCommit = new Map()
      for (const n of nodes) {
        if (!nodesByCommit.has(n.commit)) nodesByCommit.set(n.commit, [])
        nodesByCommit.get(n.commit).push(n)
      }
      for (const b of nodes) {
        let cur = b.commit
        let dist = 0
        const seen = new Set([cur])
        while (parentGraph.has(cur)) {
          const parents = parentGraph.get(cur) || []
          // Stop immediately at any merge commit (parents.length > 1) or root (0) -> strict linearity!
          if (parents.length !== 1) break
          const parentSha = parents[0]
          if (!parentGraph.has(parentSha) || seen.has(parentSha)) break
          seen.add(parentSha)
          dist += 1
          const ancNodes = nodesByCommit.get(parentSha)
          if (ancNodes) {
            for (const a of ancNodes) {
              if (a.commit !== b.commit) {
                descendantsByTask.get(a.id).set(b.id, dist)
                ancestorsByTask.get(b.id).set(a.id, dist)
              }
            }
          }
          cur = parentSha
        }
      }
    } else {
      // Fallback for custom gitInspector implementations without getParentGraph
      const pairCache = new Map()
      const checkLinearDescendant = (fromSha, toSha) => {
        if (fromSha === toSha) return null
        const cacheKey = `${fromSha}..${toSha}`
        if (pairCache.has(cacheKey)) return pairCache.get(cacheKey)
        let result = null
        if (inspector.isAncestor(repoRoot, fromSha, toSha)) {
          const merges = inspector.countMergeCommits(repoRoot, fromSha, toSha)
          if (merges === 0) {
            const dist = inspector.countCommits(repoRoot, fromSha, toSha)
            if (typeof dist === 'number' && dist > 0) {
              result = {distance: dist}
            }
          }
        }
        pairCache.set(cacheKey, result)
        return result
      }

      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i]
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j]
          if (a.commit === b.commit) continue
          if (repoHead && a.commitsAhead >= b.commitsAhead) continue
          const rel = checkLinearDescendant(a.commit, b.commit)
          if (rel) {
            descendantsByTask.get(a.id).set(b.id, rel.distance)
            ancestorsByTask.get(b.id).set(a.id, rel.distance)
          }
        }
      }
    }

    // Identify maximal tips (nodes with no linear descendants among pending-review tasks)
    const tipsSet = new Set(
      nodes
        .filter(n => descendantsByTask.get(n.id).size === 0)
        .map(n => n.id)
    )

    // Mark superseded nodes -> point to their maximal tip(s)
    const supersededByTip = new Map()
    for (const node of nodes) {
      const descMap = descendantsByTask.get(node.id)
      if (descMap.size === 0) continue

      const reachableTips = [...descMap.entries()]
        .filter(([descId]) => tipsSet.has(descId))
        .map(([descId, distance]) => ({tip: nodeById.get(descId), distance}))
        .sort((x, y) =>
          (y.tip.commitsAhead - x.tip.commitsAhead) ||
          (y.distance - x.distance) ||
          (y.tip.updatedAtMs - x.tip.updatedAtMs) ||
          String(x.tip.id).localeCompare(String(y.tip.id))
        )

      if (reachableTips.length === 0) continue

      const primary = reachableTips[0]
      const tipNode = primary.tip
      const tipShortCommit = tipNode.commit.slice(0, 7)
      const tipShortId = shortId(tipNode.id)
      const info = node.info

      info.superseded = true
      info.effective_decision = false
      info.chain_role = 'superseded'
      info.superseded_by = {
        task_id: tipNode.id,
        title: tipNode.title,
        commit: tipNode.commit,
        short_commit: tipShortCommit,
        branch: tipNode.branch,
        commits_behind: primary.distance
      }
      info.superseded_by_task_ids = reachableTips.map(r => r.tip.id)
      info.hint = `已被同仓后续线性提交链任务 #${tipShortId}（${tipShortCommit}，领先 ${primary.distance} 个提交）覆盖；仅作提示，绝不自动通过/拒绝/归档，建议聚焦验收最新节点。`

      if (!supersededByTip.has(tipNode.id)) supersededByTip.set(tipNode.id, [])
      supersededByTip.get(tipNode.id).push({node, distance: primary.distance})
    }

    // Annotate chain tips that supersede >= 1 earlier pending-review task
    for (const [tipId, coveredList] of supersededByTip.entries()) {
      const tipNode = nodeById.get(tipId)
      if (!tipNode) continue
      // Order covered tasks from oldest (furthest behind tip) to newest (closest to tip)
      coveredList.sort((a, b) =>
        (b.distance - a.distance) ||
        (a.node.commitsAhead - b.node.commitsAhead) ||
        String(a.node.id).localeCompare(String(b.node.id))
      )
      const coveredIds = coveredList.map(c => c.node.id)
      const chainLen = coveredIds.length + 1
      const info = tipNode.info
      info.superseded = false
      info.effective_decision = true
      info.chain_role = 'latest'
      info.supersedes_task_ids = coveredIds
      info.supersedes_count = coveredIds.length
      info.chain_length = chainLen
      info.hint = `同仓线性提交链最新节点（覆盖前序 ${coveredIds.length} 条待验收任务，共 ${chainLen} 条可合并为 1 次验收决策）。`

      linearChains.push({
        repository: repoRoot,
        repo_head: repoHead,
        latest_task_id: tipNode.id,
        latest_title: tipNode.title,
        latest_commit: tipNode.commit,
        latest_short_commit: tipNode.commit.slice(0, 7),
        latest_branch: tipNode.branch,
        commits_ahead_of_head: tipNode.commitsAhead,
        chain_length: chainLen,
        superseded_count: coveredIds.length,
        superseded_task_ids: coveredIds
      })
    }
  }

  linearChains.sort((a, b) =>
    (b.superseded_count - a.superseded_count) ||
    (b.commits_ahead_of_head - a.commits_ahead_of_head) ||
    String(a.latest_task_id).localeCompare(String(b.latest_task_id))
  )

  return {byTaskId, linearChains}
}

function normalizeCategoryFilter(raw) {
  if (!raw) return null
  const list = Array.isArray(raw)
    ? raw
    : String(raw).split(',').map(s => s.trim()).filter(Boolean)
  const valid = new Set(list.filter(c => DECISION_INBOX_CATEGORIES.includes(c)))
  return valid.size > 0 ? valid : null
}

function buildCandidateDecisionItem(cand, {includePlaintext, nowMs}) {
  const waitingSeconds = Math.max(0, Math.floor(Number(cand.age_seconds) || 0))
  const waitingSince = cand.created_at || utcIso(Math.max(0, nowMs - waitingSeconds * 1000))
  const waitingHuman = formatStalledDuration(waitingSeconds)
  const ttlRemaining = Math.max(0, Math.floor(Number(cand.queue_ttl_remaining_seconds) || 0))
  const sim = cand.similarity || {
    status: 'none',
    has_duplicate: false,
    has_conflict: false,
    exact_duplicate: false,
    matches: []
  }

  let urgency = 'medium'
  let urgencyReason = '待确认候选记忆（未确认前零召回、零注入）'
  if (ttlRemaining <= CANDIDATE_EXPIRING_CRITICAL_SECONDS && !sim.exact_duplicate) {
    urgency = 'critical'
    urgencyReason = `候选记忆将于 ${formatStalledDuration(ttlRemaining)} 后过期自动清除`
  } else if (sim.has_conflict) {
    urgency = 'high'
    urgencyReason = '与同作用域已有记忆存在潜在冲突，需本人审阅拍板'
  } else if (ttlRemaining <= CANDIDATE_EXPIRING_SOON_SECONDS && !sim.exact_duplicate) {
    urgency = 'high'
    urgencyReason = `候选记忆将于 24h 内（${formatStalledDuration(ttlRemaining)}）过期自动清除`
  } else if (sim.exact_duplicate) {
    urgency = 'low'
    urgencyReason = '与已有记忆完全重复，可直接拒绝清理'
  }

  const encodedId = encodeURIComponent(cand.id)
  const confirmNote = sim.has_conflict
    ? '注意：检测到潜在冲突，确认后将新增独立条目，不自动合并或覆盖已有记忆。'
    : (sim.has_duplicate
      ? '注意：与已有记忆高度相似，确认前建议核对是否重复入库。'
      : '确认后转正写入本地 jarvis_memories 供后续召回/注入，并立即物理删除候选表原行。')

  const confirmAction = {
    action_id: 'confirm_candidate',
    label: '确认入正式记忆库',
    method: 'POST',
    endpoint: `/jarvis/v1/memories/candidates/${encodedId}/confirm`,
    payload_hint: {},
    impact: confirmNote,
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }
  const rejectAction = {
    action_id: 'reject_candidate',
    label: '拒绝并物理删除',
    method: 'POST',
    endpoint: `/jarvis/v1/memories/candidates/${encodedId}/reject`,
    payload_hint: {reason_code: sim.exact_duplicate ? 'duplicate_existing' : 'explicit_reject'},
    impact: '立即物理删除该候选记忆明文并写入无明文审计，绝不进入正式记忆库。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }
  const inspectAction = {
    action_id: 'inspect_candidate',
    label: includePlaintext ? '查看候选完整详情' : '使用执行令牌 + 同源查看候选明文',
    method: 'GET',
    endpoint: `/jarvis/v1/memories/candidates/${encodedId}`,
    payload_hint: null,
    impact: '只读核对候选记忆上下文与相似匹配，不产生任何状态变更。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }

  const recommendedAction = sim.exact_duplicate
    ? rejectAction
    : (includePlaintext ? confirmAction : inspectAction)

  // Title & summary MUST NEVER contain candidate plaintext (strict RBAC safety)
  const tagText = Array.isArray(cand.tags) && cand.tags.length > 0 ? ` #${cand.tags.slice(0, 3).join(' #')}` : ''
  const simBadge = sim.has_conflict
    ? ' · 潜在冲突'
    : (sim.exact_duplicate ? ' · 完全重复' : (sim.has_duplicate ? ' · 近似重复' : ''))
  const title = `候选记忆待确认 · [${cand.kind}/${cand.scope}]${simBadge}`
  const summary = `来源 ${cand.proposed_by || cand.source || 'agent'} · ${cand.content_bytes}B${tagText} · 剩余保留期 ${formatStalledDuration(ttlRemaining)}${includePlaintext ? '' : '（只读/非同源已隐藏明文）'}`

  const details = {
    candidate_id: cand.id,
    kind: cand.kind,
    scope: cand.scope,
    tags: Array.isArray(cand.tags) ? [...cand.tags] : [],
    source: cand.source,
    proposed_by: cand.proposed_by,
    content_bytes: cand.content_bytes,
    similarity: sim,
    queue_expires_at: cand.queue_expires_at,
    queue_ttl_remaining_seconds: ttlRemaining,
    suggested_expires_at: cand.suggested_expires_at ?? null,
    suggested_ttl_seconds: cand.suggested_ttl_seconds ?? null,
    plaintext_visible: Boolean(includePlaintext)
  }
  if (includePlaintext && typeof cand.content === 'string') {
    details.content = cand.content
  }

  return {
    id: `decision:memory_candidate:${cand.id}`,
    category: 'memory_candidate',
    category_label: CATEGORY_LABELS.memory_candidate,
    urgency,
    urgency_rank: DECISION_URGENCY_RANK[urgency],
    urgency_reason: urgencyReason,
    effective_decision: true,
    superseded: false,
    title,
    summary,
    source: {
      type: 'memory_candidate',
      id: cand.id,
      subject_id: cand.id,
      api_url: `/jarvis/v1/memories/candidates/${encodedId}`,
      detail_url: `/jarvis/v1/memories/candidates/${encodedId}`
    },
    waiting: {
      since: waitingSince,
      seconds: waitingSeconds,
      human: waitingHuman
    },
    waiting_since: waitingSince,
    waiting_seconds: waitingSeconds,
    waiting_human: waitingHuman,
    recommended_action: recommendedAction,
    minimal_actions: sim.exact_duplicate
      ? [rejectAction, confirmAction]
      : (includePlaintext ? [confirmAction, rejectAction] : [inspectAction, confirmAction, rejectAction]),
    superseded_info: null,
    details
  }
}

function buildPendingTaskDecisionItem(task, chainInfo, {nowMs, thresholds, redactFn}) {
  const since = (parseIsoMs(task.updated_at) ? task.updated_at : null) ||
    (parseIsoMs(task.created_at) ? task.created_at : null) ||
    utcIso(nowMs)
  const sinceMs = parseIsoMs(since) || nowMs
  const waitingSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  const waitingHuman = formatStalledDuration(waitingSeconds)
  const cleanTitle = cleanText(task.title || '未命名任务', redactFn)
  const taskShort = shortId(task.id)
  const encodedId = encodeURIComponent(task.id)

  const isSuperseded = Boolean(chainInfo?.superseded)
  const isChainLatest = chainInfo?.chain_role === 'latest' && (chainInfo?.supersedes_count || 0) > 0

  let urgency = 'medium'
  let urgencyRank = DECISION_URGENCY_RANK.medium
  let urgencyReason = '待验收任务等待本人确认通过或打回'

  if (isSuperseded) {
    urgency = 'low'
    urgencyRank = 0 // Strictly below all effective decisions
    urgencyReason = `已被同仓后续线性提交链任务 #${shortId(chainInfo.superseded_by?.task_id)} 覆盖（仅提示，不自动处置）`
  } else if (waitingSeconds >= thresholds.criticalSeconds) {
    urgency = 'critical'
    urgencyRank = DECISION_URGENCY_RANK.critical
    urgencyReason = `待验收积压已达 ${waitingHuman}（超过严重老化阈值 ${formatStalledDuration(thresholds.criticalSeconds)}）`
  } else if (waitingSeconds >= thresholds.escalateSeconds) {
    urgency = 'high'
    urgencyRank = DECISION_URGENCY_RANK.high
    urgencyReason = `待验收积压已达 ${waitingHuman}（超过升级阈值 ${formatStalledDuration(thresholds.escalateSeconds)}）`
  } else if (isChainLatest) {
    urgency = 'high'
    urgencyRank = DECISION_URGENCY_RANK.high
    urgencyReason = `线性提交链最新节点（单次验收可覆盖共 ${chainInfo.chain_length} 条同链任务）`
  } else if (waitingSeconds >= thresholds.warnSeconds) {
    urgency = 'medium'
    urgencyRank = DECISION_URGENCY_RANK.medium
    urgencyReason = `待验收已等待 ${waitingHuman}（超过 24h 提醒阈值）`
  }

  let minimalActions
  let recommendedAction
  if (isSuperseded) {
    const latestId = chainInfo.superseded_by?.task_id
    const latestEncoded = encodeURIComponent(latestId || '')
    const latestShort = shortId(latestId)
    const reviewLatestAction = {
      action_id: 'review_latest_in_chain',
      label: `转向核验同链最新任务 #${latestShort}`,
      method: 'GET',
      endpoint: `/v2/tasks/${latestEncoded}/bundle`,
      payload_hint: null,
      impact: '本任务提交已包含在后续线性提交链中；核验最新节点即可涵盖整链变更，不会自动修改本任务状态。',
      requires_exec_token: false,
      requires_same_origin: false,
      auto_executed: false
    }
    const manualApproveAction = {
      action_id: 'manual_approve_no_release',
      label: '仍需单独标记本任务已通过（不发布）',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/review`,
      payload_hint: {decision: 'approve', auto_release: false},
      impact: '显式手动将本任务置为「已通过」且不触发自动合入/发布（仅作手工清理记录用）。',
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    }
    recommendedAction = reviewLatestAction
    minimalActions = [reviewLatestAction, manualApproveAction]
  } else {
    const chainImpactSuffix = isChainLatest
      ? `（该节点已线性包含前序 ${chainInfo.supersedes_count} 条同链待验收任务的全部提交）`
      : ''
    const approveNoRelease = {
      action_id: 'approve_no_release',
      label: '仅验收通过（不自动发布）',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/review`,
      payload_hint: {decision: 'approve', auto_release: false},
      impact: `将任务置为「已通过」并唤醒下游依赖，但不触发自动合入主线、推送或重启（最小影响验收）${chainImpactSuffix}。`,
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    }
    const approveAndRelease = {
      action_id: 'approve_and_release',
      label: '验收通过并触发落仓发布',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/review`,
      payload_hint: {decision: 'approve', auto_release: true},
      impact: `通过后在隔离 Worktree 跑全量单测门禁，通过后合入目标仓库主分支并按策略执行发布${chainImpactSuffix}。`,
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    }
    const rejectTask = {
      action_id: 'reject_task',
      label: '打回重做',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/review`,
      payload_hint: {decision: 'reject', note: '<请填写具体打回原因>'},
      impact: '先自动固化工作区未提交改动至任务分支留痕，再回退「已分派」等待重派，不删除提交历史。',
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    }
    recommendedAction = approveNoRelease
    minimalActions = task.repository
      ? [approveNoRelease, approveAndRelease, rejectTask]
      : [approveNoRelease, rejectTask]
  }

  const prefix = isSuperseded
    ? '[superseded] '
    : (isChainLatest ? `[同链最新·含${chainInfo.chain_length}条] ` : '')
  const title = `${prefix}#${taskShort} ${cleanTitle}`
  const summaryParts = [
    `执行者 ${task.assignee || '未指定'}`,
    `负责人 ${task.lead || '未指定'}`,
    chainInfo?.short_commit ? `提交 ${chainInfo.short_commit}` : null,
    isSuperseded
      ? chainInfo.hint
      : (isChainLatest ? chainInfo.hint : `已等待 ${waitingHuman}`)
  ].filter(Boolean)

  return {
    id: `decision:pending_review_task:${task.id}`,
    category: 'pending_review_task',
    category_label: CATEGORY_LABELS.pending_review_task,
    urgency,
    urgency_rank: urgencyRank,
    urgency_reason: urgencyReason,
    effective_decision: !isSuperseded,
    superseded: isSuperseded,
    title,
    summary: summaryParts.join(' · '),
    source: {
      type: 'hub_task',
      id: task.id,
      subject_id: task.id,
      api_url: `/tasks/${encodedId}`,
      detail_url: `/v2/tasks/${encodedId}/bundle`
    },
    waiting: {
      since,
      seconds: waitingSeconds,
      human: waitingHuman
    },
    waiting_since: since,
    waiting_seconds: waitingSeconds,
    waiting_human: waitingHuman,
    recommended_action: recommendedAction,
    minimal_actions: minimalActions,
    superseded_info: {
      superseded: isSuperseded,
      chain_role: chainInfo?.chain_role || 'standalone',
      superseded_by_task_id: chainInfo?.superseded_by?.task_id || null,
      superseded_by_title: chainInfo?.superseded_by?.title || null,
      superseded_by_commit: chainInfo?.superseded_by?.commit || null,
      superseded_by_short_commit: chainInfo?.superseded_by?.short_commit || null,
      superseded_by_task_ids: Array.isArray(chainInfo?.superseded_by_task_ids) ? [...chainInfo.superseded_by_task_ids] : [],
      commits_behind_latest: chainInfo?.superseded_by?.commits_behind ?? null,
      supersedes_task_ids: Array.isArray(chainInfo?.supersedes_task_ids) ? [...chainInfo.supersedes_task_ids] : [],
      supersedes_count: Number(chainInfo?.supersedes_count || 0),
      chain_length: Number(chainInfo?.chain_length || 1),
      hint: chainInfo?.hint || null
    },
    details: {
      task_id: task.id,
      status: task.status,
      task_scope: task.task_scope || 'mine',
      assignee: task.assignee || null,
      lead: task.lead || null,
      execution_node: task.execution_node || 'mac',
      repository: task.repository || null,
      branch: chainInfo?.branch || (task.repository ? `agent-task/${task.id}` : null),
      commit: chainInfo?.commit || null,
      short_commit: chainInfo?.short_commit || null,
      commits_ahead_of_head: chainInfo?.commits_ahead_of_head ?? null,
      already_in_head: Boolean(chainInfo?.already_in_head),
      worktree_dirty: Boolean(chainInfo?.worktree_dirty),
      reject_count: Number(task.reject_count || 0),
      parent_id: task.parent_id || null
    }
  }
}

function buildAnomalyDecisionItem(anomaly, {nowMs, redactFn}) {
  const severity = String(anomaly.severity || 'info').toLowerCase()
  let urgency = 'medium'
  if (severity === 'critical') urgency = 'critical'
  else if (severity === 'warning') urgency = 'high'
  else urgency = 'medium'

  const waitingSeconds = Math.max(0, Math.floor(Number(anomaly.duration_seconds) || 0))
  const waitingSince = anomaly.since || utcIso(Math.max(0, nowMs - waitingSeconds * 1000))
  const waitingHuman = anomaly.duration_human || formatStalledDuration(waitingSeconds)
  const cleanTitle = cleanText(anomaly.title || anomaly.key || '未知异常', redactFn)
  const cleanWhat = cleanText(anomaly.what || cleanTitle, redactFn)
  const cleanSuggested = cleanText(anomaly.suggested_action || '', redactFn)

  let sourceApiUrl = '/api/anomalies/digest'
  let sourceDetailUrl = '/api/anomalies/digest'
  const minimalActions = []

  if (anomaly.category === 'stalled_task' && anomaly.subject_id) {
    const encodedId = encodeURIComponent(anomaly.subject_id)
    sourceApiUrl = `/tasks/${encodedId}`
    sourceDetailUrl = `/v2/tasks/${encodedId}/bundle`
    minimalActions.push({
      action_id: 'inspect_stalled_task',
      label: '查看停滞任务详情与日志',
      method: 'GET',
      endpoint: `/v2/tasks/${encodedId}/bundle`,
      payload_hint: null,
      impact: '只读查看任务日志、最后心跳与运行状态，确认是否仍在推进或已卡死（零副作用）。',
      requires_exec_token: false,
      requires_same_origin: false,
      auto_executed: false
    })
    minimalActions.push({
      action_id: 'pause_stalled_task',
      label: '暂停停滞任务（保留分支改动）',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/pause`,
      payload_hint: {reason: 'stalled_manual_review'},
      impact: '先固化未提交改动至任务分支再中止当前进程并释放并发池，后续可 /resume 恢复。',
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    })
    minimalActions.push({
      action_id: 'cancel_stalled_task',
      label: '终止停滞任务并打回',
      method: 'POST',
      endpoint: `/tasks/${encodedId}/cancel`,
      payload_hint: {reason: 'stalled_manual_cancel'},
      impact: '先固化未提交改动再终止进程并将任务置为「已打回」，不删除提交历史。',
      requires_exec_token: true,
      requires_same_origin: true,
      auto_executed: false
    })
  } else if (anomaly.category === 'health_degradation') {
    sourceApiUrl = '/health'
    sourceDetailUrl = '/api/anomalies/digest'
    minimalActions.push({
      action_id: 'refresh_health_check',
      label: `复核组件 ${anomaly.subject_id} 健康探活`,
      method: 'GET',
      endpoint: '/health?fresh=1',
      payload_hint: null,
      impact: '主动刷新一次组件健康探活以确认故障持续或已恢复（只读，不自动重启服务）。',
      requires_exec_token: false,
      requires_same_origin: false,
      auto_executed: false
    })
    minimalActions.push({
      action_id: 'inspect_anomaly_digest',
      label: '查看异常摘要详情',
      method: 'GET',
      endpoint: '/api/anomalies/digest?fresh=1',
      payload_hint: null,
      impact: '查看降级影响范围与历史变化，人工决定是否介入修复对应组件。',
      requires_exec_token: false,
      requires_same_origin: false,
      auto_executed: false
    })
  } else {
    // backlog_aging or other anomaly categories
    minimalActions.push({
      action_id: 'inspect_anomaly_digest',
      label: '查看积压老化分桶与最老清单',
      method: 'GET',
      endpoint: '/api/anomalies/digest',
      payload_hint: null,
      impact: cleanSuggested || '只读查看老化任务清单，人工逐项验收、重派或清理（绝不自动改状态）。',
      requires_exec_token: false,
      requires_same_origin: false,
      auto_executed: false
    })
    const oldestTask = Array.isArray(anomaly.details?.oldest) ? anomaly.details.oldest[0] : null
    if (oldestTask?.id) {
      const encodedOldest = encodeURIComponent(oldestTask.id)
      const oldestShort = shortId(oldestTask.id)
      if (anomaly.subject_id === '待验收') {
        minimalActions.push({
          action_id: 'inspect_oldest_backlog_task',
          label: `核验最老待验收任务 #${oldestShort}`,
          method: 'GET',
          endpoint: `/v2/tasks/${encodedOldest}/bundle`,
          payload_hint: null,
          impact: '打开最老超期「待验收」任务详情，显式决定验收通过或打回。',
          requires_exec_token: false,
          requires_same_origin: false,
          auto_executed: false
        })
      } else if (anomaly.subject_id === '已打回') {
        minimalActions.push({
          action_id: 'redispatch_oldest_rejected_task',
          label: `核对并重派最老已打回任务 #${oldestShort}`,
          method: 'POST',
          endpoint: `/tasks/${encodedOldest}/dispatch`,
          payload_hint: {},
          impact: '确认任务说明与目标仍有效后重新派发执行；若已废弃请忽略（不自动删除）。',
          requires_exec_token: true,
          requires_same_origin: true,
          auto_executed: false
        })
      }
    }
  }

  return {
    id: `decision:anomaly_digest:${anomaly.key}`,
    category: 'anomaly_digest',
    category_label: CATEGORY_LABELS.anomaly_digest,
    urgency,
    urgency_rank: DECISION_URGENCY_RANK[urgency],
    urgency_reason: `异常严重度 ${severity}${anomaly.tier_label ? `（${anomaly.tier_label}）` : ''}，已持续 ${waitingHuman}`,
    effective_decision: true,
    superseded: false,
    title: cleanTitle,
    summary: cleanWhat,
    source: {
      type: 'anomaly_digest',
      id: anomaly.key,
      subject_id: anomaly.subject_id || anomaly.key,
      api_url: sourceApiUrl,
      detail_url: sourceDetailUrl
    },
    waiting: {
      since: waitingSince,
      seconds: waitingSeconds,
      human: waitingHuman
    },
    waiting_since: waitingSince,
    waiting_seconds: waitingSeconds,
    waiting_human: waitingHuman,
    recommended_action: minimalActions[0],
    minimal_actions: minimalActions,
    superseded_info: null,
    details: {
      anomaly_key: anomaly.key,
      anomaly_category: anomaly.category || 'unknown',
      anomaly_source: anomaly.source || 'digest',
      severity,
      tier: Number(anomaly.tier || 1),
      tier_label: anomaly.tier_label || '',
      change: anomaly.change || 'unchanged',
      reason_code: anomaly.reason_code || '',
      report_count: Number(anomaly.report_count || 1),
      suggested_action: cleanSuggested,
      ...(anomaly.category === 'backlog_aging' && anomaly.subject_id === '待验收'
        ? {related_category: 'pending_review_task'}
        : {})
    }
  }
}

export function buildBossDecisionCard({
  decisionId,
  sourceSubsystem = 'watchdog',
  taskId = null,
  conversationId = null,
  title = '总管家请示 · 需要拍板下一步',
  summary = '自动自愈或默认通道受阻，请选择继续重试、换路执行或暂停。',
  failedRoutes = [],
  fallbackTarget = null,
  recommendedOption = 'switch_route',
  pauseLabel = null
} = {}) {
  const safeId = String(decisionId || `bdec-${Date.now().toString(36)}`)
  const encodedId = encodeURIComponent(safeId)
  const resolveEndpoint = `/jarvis/v1/butler/decisions/${encodedId}/resolve`
  const isRelay = sourceSubsystem === 'task_relay' || sourceSubsystem === 'task_relay_escalation'
  const effectivePauseLabel = pauseLabel || (isRelay ? '终止任务' : '暂停守护')
  const switchLabel = fallbackTarget ? `换路执行（${fallbackTarget}）` : (isRelay ? '换路执行' : '换路降级')

  const continueAction = {
    action_id: 'continue_retry',
    label: '继续重试',
    kind: 'confirm',
    method: 'POST',
    endpoint: resolveEndpoint,
    payload: {
      decision_id: safeId,
      choice: 'continue',
      ...(taskId ? {task_id: taskId} : {})
    }
  }
  const switchAction = {
    action_id: 'switch_route',
    label: switchLabel,
    kind: 'http_action',
    method: 'POST',
    endpoint: resolveEndpoint,
    payload: {
      decision_id: safeId,
      choice: 'switch_route',
      ...(fallbackTarget ? {target_route: fallbackTarget} : {}),
      ...(taskId ? {task_id: taskId} : {})
    }
  }
  const pauseAction = {
    action_id: 'pause_or_abort',
    label: effectivePauseLabel,
    kind: 'reject',
    method: 'POST',
    endpoint: resolveEndpoint,
    payload: {
      decision_id: safeId,
      choice: isRelay ? 'abort' : 'pause',
      ...(taskId ? {task_id: taskId} : {})
    }
  }

  return {
    card_type: 'tiered_approval_card',
    card_id: `card-boss-${safeId}`,
    card_variant: 'boss_decision',
    decision_id: safeId,
    source_subsystem: sourceSubsystem,
    task_id: taskId || null,
    conversation_id: conversationId || null,
    risk_level: 'L2',
    tier: 2,
    title,
    summary,
    targets: Array.isArray(failedRoutes) && failedRoutes.length > 0 ? failedRoutes : [sourceSubsystem],
    failed_routes: Array.isArray(failedRoutes) ? failedRoutes : [],
    fallback_target: fallbackTarget || null,
    recommended_option: recommendedOption,
    requires_hardware_signature: false,
    status: 'pending',
    actions: [continueAction, switchAction, pauseAction]
  }
}

function buildJarvisApprovalInboxItem(jTask, {nowMs, redactFn}) {
  const conf = jTask.pending_confirmation || {}
  const scope = conf.action_scope || {}
  const since = jTask.updated_at || jTask.created_at || utcIso(nowMs)
  const sinceMs = parseIsoMs(since) || nowMs
  const waitingSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  const waitingHuman = formatStalledDuration(waitingSeconds)
  const encodedTaskId = encodeURIComponent(jTask.task_id)
  const scopeInfo = normalizeMatterScope({
    capabilityId: scope.capability_id || 'local.action',
    targets: scope.targets || [],
    cwd: scope.cwd || '~'
  })
  const highRisk = classifySpecialHighRiskMatter({
    capabilityId: scopeInfo.capability_id,
    riskLevel: conf.risk_level || 'L2',
    actionKind: scopeInfo.action_kind,
    targets: scope.targets || [],
    summary: scope.summary || '',
    estimatedCostUsd: scope.estimated_cost_usd || 0
  })

  const allowOnce = {
    action_id: 'allow_once',
    label: '允许',
    method: 'POST',
    endpoint: `/jarvis/v1/tasks/${encodedTaskId}/approve`,
    payload_hint: {decision: 'allow_once', confirmation_id: conf.confirmation_id || null},
    impact: '批准本次执行并立即恢复完成当前挂起动作（批准即过）。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }
  const allowSecondTier = highRisk.is_special_high_risk
    ? {
        action_id: 'allow_ttl',
        label: `时效授权（${formatTtlHumanZh(DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS)}，过期重审）`,
        method: 'POST',
        endpoint: `/jarvis/v1/tasks/${encodedTaskId}/approve`,
        payload_hint: {
          decision: 'allow_ttl',
          ttl_seconds: DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS,
          confirmation_id: conf.confirmation_id || null,
          matter_scope_key: scopeInfo.matter_scope_key
        },
        impact: '特别高危事项仅授予带时效授权，时效内同范围事项免重复弹窗，过期后自动重新审批。',
        requires_exec_token: true,
        requires_same_origin: true,
        auto_executed: false
      }
    : {
        action_id: 'allow_standing',
        label: '此事项长期允许',
        method: 'POST',
        endpoint: `/jarvis/v1/tasks/${encodedTaskId}/approve`,
        payload_hint: {
          decision: 'allow_standing',
          confirmation_id: conf.confirmation_id || null,
          matter_scope_key: scopeInfo.matter_scope_key
        },
        impact: `批准本次执行并持久化长期授权（${scopeInfo.matter_scope_label}），后续同类事项零打扰直过。`,
        requires_exec_token: true,
        requires_same_origin: true,
        auto_executed: false
      }
  const denyAction = {
    action_id: 'deny',
    label: '拒绝',
    method: 'POST',
    endpoint: `/jarvis/v1/tasks/${encodedTaskId}/deny`,
    payload_hint: {decision: 'deny', confirmation_id: conf.confirmation_id || null},
    impact: '拒绝本次高权限动作，不阻塞当前对话，总管家可尝试非特权替代方案或直接汇报。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }

  return {
    id: `decision:alice_approval:${jTask.task_id}`,
    category: 'pending_review_task',
    category_label: highRisk.is_special_high_risk ? '特别高危审批（时效授权）' : '操作权限审批（三档）',
    decision_subtype: 'alice_approval',
    urgency: highRisk.is_special_high_risk ? 'critical' : 'high',
    urgency_rank: highRisk.is_special_high_risk ? DECISION_URGENCY_RANK.critical : DECISION_URGENCY_RANK.high,
    urgency_reason: highRisk.reason || '挂起等待主人三档审批（批准即过）',
    effective_decision: true,
    superseded: false,
    title: cleanText(`${highRisk.is_special_high_risk ? '[特别高危] ' : '[权限审批] '}${scopeInfo.matter_scope_label}`, redactFn),
    summary: cleanText(scope.summary || jTask.original_prompt || '', redactFn),
    source: {
      type: 'jarvis_approval',
      id: jTask.task_id,
      subject_id: conf.confirmation_id || jTask.task_id,
      api_url: `/jarvis/v1/tasks/${encodedTaskId}`,
      detail_url: `/jarvis/v1/tasks/${encodedTaskId}`
    },
    waiting: {
      since,
      seconds: waitingSeconds,
      human: waitingHuman
    },
    waiting_since: since,
    waiting_seconds: waitingSeconds,
    waiting_human: waitingHuman,
    recommended_action: allowOnce,
    minimal_actions: [allowOnce, allowSecondTier, denyAction],
    superseded_info: null,
    details: {
      task_id: jTask.task_id,
      confirmation_id: conf.confirmation_id || null,
      capability_id: scopeInfo.capability_id,
      action_kind: scopeInfo.action_kind,
      matter_scope_key: scopeInfo.matter_scope_key,
      is_special_high_risk: highRisk.is_special_high_risk,
      high_risk_category: highRisk.high_risk_category,
      requires_hardware_signature: Boolean(conf.requires_hardware_signature)
    }
  }
}

function buildBossDecisionInboxItem(bdec, {nowMs, redactFn}) {
  const since = bdec.created_at || utcIso(nowMs)
  const sinceMs = parseIsoMs(since) || nowMs
  const waitingSeconds = Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
  const waitingHuman = formatStalledDuration(waitingSeconds)
  const encodedId = encodeURIComponent(bdec.decision_id)
  const endpoint = `/jarvis/v1/butler/decisions/${encodedId}/resolve`
  const isRelay = bdec.source_subsystem === 'task_relay' || bdec.source_subsystem === 'task_relay_escalation'

  const continueAction = {
    action_id: 'continue_retry',
    label: '继续重试',
    method: 'POST',
    endpoint,
    payload_hint: {choice: 'continue'},
    impact: isRelay ? '沿首选执行通道立即重新尝试执行当前任务。' : '立即对该常驻服务重新执行一次自愈拉起与健康复检。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }
  const switchAction = {
    action_id: 'switch_route',
    label: bdec.fallback_target ? `换路执行（${bdec.fallback_target}）` : '换路降级',
    method: 'POST',
    endpoint,
    payload_hint: {choice: 'switch_route', ...(bdec.fallback_target ? {target_route: bdec.fallback_target} : {})},
    impact: '切换至备用 Agent / 降级路线继续完成任务，只汇报最终结果。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }
  const pauseAction = {
    action_id: 'pause_or_abort',
    label: isRelay ? '终止任务' : '暂停守护',
    method: 'POST',
    endpoint,
    payload_hint: {choice: isRelay ? 'abort' : 'pause'},
    impact: isRelay ? '安全终止该受阻任务并释放状态。' : '暂停对该服务的自动自愈重试，等待人工排查。',
    requires_exec_token: true,
    requires_same_origin: true,
    auto_executed: false
  }

  return {
    id: `decision:boss_decision:${bdec.decision_id}`,
    category: 'anomaly_digest',
    category_label: '总管家异常请示（继续/换路）',
    decision_subtype: 'boss_decision',
    urgency: bdec.urgency === 'critical' ? 'critical' : 'high',
    urgency_rank: bdec.urgency === 'critical' ? DECISION_URGENCY_RANK.critical : DECISION_URGENCY_RANK.high,
    urgency_reason: '自动自愈或接力失败，等待主人一键拍板（继续 / 换路）',
    effective_decision: true,
    superseded: false,
    title: cleanText(bdec.title || '总管家异常请示', redactFn),
    summary: cleanText(bdec.summary || '', redactFn),
    source: {
      type: 'butler_boss_decision',
      id: bdec.decision_id,
      subject_id: bdec.task_id || bdec.subject_id || bdec.decision_id,
      api_url: '/jarvis/v1/butler/decisions',
      detail_url: '/jarvis/v1/butler/status'
    },
    waiting: {
      since,
      seconds: waitingSeconds,
      human: waitingHuman
    },
    waiting_since: since,
    waiting_seconds: waitingSeconds,
    waiting_human: waitingHuman,
    recommended_action: bdec.recommended_option === 'continue' ? continueAction : switchAction,
    minimal_actions: [continueAction, switchAction, pauseAction],
    superseded_info: null,
    details: {
      decision_id: bdec.decision_id,
      source_subsystem: bdec.source_subsystem || 'watchdog',
      task_id: bdec.task_id || null,
      failed_routes: Array.isArray(bdec.failed_routes) ? bdec.failed_routes : [],
      fallback_target: bdec.fallback_target || null
    }
  }
}

function buildInboxSummary({
  total,
  effectiveTotal,
  supersededTotal,
  byCategory,
  pendingReviewEffective,
  pendingReviewSuperseded
}) {
  if (total === 0) {
    return '当前无待决策事项（候选记忆、待验收任务与异常摘要均已清空）'
  }
  const parts = []
  if (byCategory.anomaly_digest > 0) parts.push(`异常摘要 ${byCategory.anomaly_digest}`)
  if (byCategory.pending_review_task > 0) {
    parts.push(
      pendingReviewSuperseded > 0
        ? `待验收任务 ${byCategory.pending_review_task}（有效 ${pendingReviewEffective} / superseded ${pendingReviewSuperseded}）`
        : `待验收任务 ${byCategory.pending_review_task}`
    )
  }
  if (byCategory.memory_candidate > 0) parts.push(`候选记忆 ${byCategory.memory_candidate}`)

  const head = supersededTotal > 0
    ? `共 ${total} 项待决策（有效决策 ${effectiveTotal} 项，已识别同链 superseded ${supersededTotal} 项）`
    : `共 ${total} 项待决策`
  return `${head}：${parts.join(' · ')}`
}

/**
 * Strictly read-only unified decision inbox aggregator.
 *
 * Aggregates:
 *   1. Pending candidate memories (JarvisMemoryCandidateStore, autoPurge: false)
 *   2. Pending review tasks (Hub Ledger status='待验收', with read-only linear-chain superseded detection)
 *   3. Active anomaly digest items (AnomalyDigestEngine.peek / commit: false)
 *
 * Invariants:
 *   - ZERO writes to SQLite, audit logs, git refs, or external channels
 *   - NEVER auto-confirms, auto-approves, auto-rejects, or auto-archives any item
 *   - Candidate memory plaintext is ONLY included when `includePlaintext === true`
 *     (enforced by caller as `execAuthorized(req) && sameOriginWrite(req)`).
 */
export async function buildDecisionInbox({
  memoryCandidateStore = null,
  hubLedger = null,
  hubDispatcher = null,
  taskViews = null,
  anomalyDigest = null,
  anomalyDigestSnapshot = null,
  evaluateAnomalyDigest = null,
  jarvisPendingApprovals = null,
  butlerDecisions = null,
  includePlaintext = false,
  accessMode = null,
  includeSuperseded = true,
  categories = null,
  limit = 100,
  fresh = false,
  nowMs = Date.now(),
  redactFn = null,
  gitInspector = null,
  backlogThresholds = null
} = {}) {
  const effectiveNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const safeLimit = clampLimit(limit, 100, 500)
  const categoryFilter = normalizeCategoryFilter(categories)
  const plaintextVisible = Boolean(includePlaintext)
  const resolvedAccessMode = accessMode || (plaintextVisible ? 'exec_same_origin' : 'readonly')
  const resolvedBacklogThresholds = resolveBacklogAgingThresholds(backlogThresholds || DEFAULT_BACKLOG_AGING_THRESHOLDS)

  // 1) Collect candidate memories (STRICTLY autoPurge: false -> zero DB writes/deletes/audits!)
  let candidateResult = {
    enabled: false,
    pending_count: 0,
    oldest_pending_at: null,
    oldest_pending_age_seconds: null,
    items: [],
    secret_guard: {triggered: false, blocked_count: 0, rules: []}
  }
  if (memoryCandidateStore && typeof memoryCandidateStore.list === 'function') {
    candidateResult = memoryCandidateStore.list({
      limit: 200,
      includeContent: plaintextVisible,
      autoPurge: false,
      nowMs: effectiveNowMs,
      actor: plaintextVisible ? 'exec_same_origin' : 'readonly'
    })
  }

  // 2) Collect Hub tasks & pending-review tasks (STRICTLY read-only)
  let resolvedTaskViews = Array.isArray(taskViews) ? taskViews : null
  if (!resolvedTaskViews) {
    if (hubDispatcher && typeof hubDispatcher.views === 'function' && hubLedger && typeof hubLedger.list === 'function') {
      resolvedTaskViews = hubDispatcher.views(hubLedger.list(), {nowMs: effectiveNowMs})
    } else if (hubLedger && typeof hubLedger.list === 'function') {
      resolvedTaskViews = hubLedger.list()
    } else {
      resolvedTaskViews = []
    }
  }

  const pendingReviewTasks = resolvedTaskViews.filter(t => t && t.status === '待验收')
  const {byTaskId: chainInfoByTaskId, linearChains} = detectSupersededPendingTasks(pendingReviewTasks, {
    gitInspector,
    redactFn
  })

  // 3) Collect active anomaly digest items (STRICTLY peek / commit: false -> zero DB writes & zero notifications!)
  let digestData = anomalyDigestSnapshot || null
  if (!digestData) {
    if (typeof evaluateAnomalyDigest === 'function') {
      digestData = await evaluateAnomalyDigest({commit: false, fresh: Boolean(fresh)})
    } else if (anomalyDigest && typeof anomalyDigest.peek === 'function') {
      digestData = anomalyDigest.peek({
        taskViews: resolvedTaskViews,
        nowMs: effectiveNowMs
      })
    }
  }
  const activeAnomalies = Array.isArray(digestData?.active) ? digestData.active : []

  // Build uniform decision items
  const allItems = []
  for (const cand of (candidateResult.items || [])) {
    allItems.push(buildCandidateDecisionItem(cand, {
      includePlaintext: plaintextVisible,
      nowMs: effectiveNowMs
    }))
  }
  for (const task of pendingReviewTasks) {
    allItems.push(buildPendingTaskDecisionItem(task, chainInfoByTaskId.get(task.id) || null, {
      nowMs: effectiveNowMs,
      thresholds: resolvedBacklogThresholds,
      redactFn
    }))
  }
  for (const anomaly of activeAnomalies) {
    allItems.push(buildAnomalyDecisionItem(anomaly, {
      nowMs: effectiveNowMs,
      redactFn
    }))
  }
  const approvalTasks = Array.isArray(jarvisPendingApprovals)
    ? jarvisPendingApprovals.filter(t => t && t.status === 'awaiting_confirmation' && t.pending_confirmation)
    : []
  for (const jTask of approvalTasks) {
    allItems.push(buildJarvisApprovalInboxItem(jTask, {
      nowMs: effectiveNowMs,
      redactFn
    }))
  }
  const pendingBossDecisions = Array.isArray(butlerDecisions)
    ? butlerDecisions.filter(d => d && d.status === 'pending')
    : []
  for (const bdec of pendingBossDecisions) {
    allItems.push(buildBossDecisionInboxItem(bdec, {
      nowMs: effectiveNowMs,
      redactFn
    }))
  }

  // Sort deterministically:
  // 1. effective_decision (true before false)
  // 2. urgency_rank desc (critical > high > medium > low > superseded)
  // 3. waiting_seconds desc (longest waiting first)
  // 4. category order (anomaly_digest, pending_review_task, memory_candidate)
  // 5. id asc
  allItems.sort((a, b) =>
    (Number(b.effective_decision) - Number(a.effective_decision)) ||
    (b.urgency_rank - a.urgency_rank) ||
    (b.waiting_seconds - a.waiting_seconds) ||
    ((CATEGORY_SORT_ORDER[a.category] ?? 9) - (CATEGORY_SORT_ORDER[b.category] ?? 9)) ||
    String(a.id).localeCompare(String(b.id))
  )

  // Compute complete counts across all aggregated items (before display filter/limit)
  const byCategory = {
    memory_candidate: 0,
    pending_review_task: 0,
    anomaly_digest: 0
  }
  const byUrgency = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0
  }
  let effectiveTotal = 0
  let supersededTotal = 0
  let pendingReviewEffective = 0
  let pendingReviewSuperseded = 0

  for (const item of allItems) {
    if (Object.hasOwn(byCategory, item.category)) byCategory[item.category] += 1
    if (Object.hasOwn(byUrgency, item.urgency)) byUrgency[item.urgency] += 1
    if (item.effective_decision) effectiveTotal += 1
    if (item.superseded) supersededTotal += 1
    if (item.category === 'pending_review_task') {
      if (item.superseded) pendingReviewSuperseded += 1
      else pendingReviewEffective += 1
    }
  }

  // Apply optional response view filters
  const filtered = allItems.filter(item => {
    if (categoryFilter && !categoryFilter.has(item.category)) return false
    if (!includeSuperseded && item.superseded) return false
    return true
  })
  const returnedItems = filtered.slice(0, safeLimit)

  const summary = buildInboxSummary({
    total: allItems.length,
    effectiveTotal,
    supersededTotal,
    byCategory,
    pendingReviewEffective,
    pendingReviewSuperseded
  })

  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    ok: true,
    read_only: true,
    auto_executed: false,
    local_only: true,
    no_external_push: true,
    generated_at: utcIso(effectiveNowMs),
    empty: allItems.length === 0,
    plaintext_visible: plaintextVisible,
    access: {
      mode: resolvedAccessMode,
      plaintext_visible: plaintextVisible,
      same_origin_required_for_plaintext: true
    },
    summary,
    counts: {
      total: allItems.length,
      effective_total: effectiveTotal,
      superseded_total: supersededTotal,
      filtered_total: filtered.length,
      returned: returnedItems.length,
      by_category: byCategory,
      by_urgency: byUrgency,
      pending_review_effective: pendingReviewEffective,
      pending_review_superseded: pendingReviewSuperseded
    },
    linear_chains: linearChains,
    sources: {
      memory_candidate: {
        enabled: Boolean(candidateResult.enabled),
        pending_count: Number(candidateResult.pending_count || 0),
        oldest_pending_at: candidateResult.oldest_pending_at || null,
        oldest_pending_age_seconds: candidateResult.oldest_pending_age_seconds ?? null,
        plaintext_visible: plaintextVisible,
        secret_guard_blocked_count: Number(candidateResult.secret_guard?.blocked_count || 0)
      },
      pending_review_task: {
        total: pendingReviewTasks.length,
        effective: pendingReviewEffective,
        superseded: pendingReviewSuperseded,
        linear_chains_count: linearChains.length
      },
      anomaly_digest: {
        mode: digestData?.mode || 'preview',
        active_count: activeAnomalies.length,
        has_changes: Boolean(digestData?.has_changes),
        summary: digestData?.summary || '当前无活跃异常，系统与任务队列运行平稳',
        last_committed: digestData?.last_committed || null
      },
      ...(approvalTasks.length > 0 || Array.isArray(jarvisPendingApprovals)
        ? {alice_approval: {pending_count: approvalTasks.length}}
        : {}),
      ...(pendingBossDecisions.length > 0 || Array.isArray(butlerDecisions)
        ? {boss_decision: {pending_count: pendingBossDecisions.length}}
        : {})
    },
    items: returnedItems
  }
}
