import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {
  DECISION_INBOX_CATEGORIES,
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JarvisMemoryCandidateStore,
  JarvisMemoryStore,
  buildDecisionInbox,
  detectSupersededPendingTasks,
  runGoldenEvalSuite
} from '../src/jarvis/index.mjs'
import {AnomalyDigestEngine} from '../src/anomaly-digest.mjs'
import {evaluateTaskWatchdog} from '../src/task-watchdog.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')
const serverEntry = path.join(hubDir, 'src', 'server.mjs')

function makeTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-decision-inbox-'))
  const dbPath = path.join(dir, 'inbox.db')
  const db = new DatabaseSync(dbPath)
  t.after(() => {
    try { db.close() } catch {}
    fs.rmSync(dir, {recursive: true, force: true})
  })
  return {db, dir, dbPath}
}

function makeTempGitRepo(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-inbox-repo-'))
  t.after(() => fs.rmSync(repoDir, {recursive: true, force: true}))
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
  git('init', '-b', 'main')
  git('config', 'user.name', 'Decision Inbox Test')
  git('config', 'user.email', 'decision-inbox@local.test')
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base commit\n')
  git('add', '.')
  git('commit', '-m', 'chore: base commit')
  const baseHead = git('rev-parse', 'HEAD')

  const commitBranch = (branchName, fromRef, file, content) => {
    git('checkout', '-b', branchName, fromRef)
    fs.writeFileSync(path.join(repoDir, file), content)
    git('add', '.')
    git('commit', '-m', `feat: ${branchName}`)
    const sha = git('rev-parse', 'HEAD')
    git('checkout', 'main')
    return sha
  }

  return {repoDir, git, baseHead, commitBranch}
}

function writePrivateJson0600(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true, mode: 0o700})
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function startIsolatedHubServer(t, {root, port, token, extraEnv = {}}) {
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: hubDir,
    env: {
      ...process.env,
      HUB_HOME: root,
      AGENT_CONSOLE_MAGPIE_ENABLED: '0',
      AGENT_CONSOLE_PTY_DAEMON: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const logs = []
  proc.stdout.on('data', chunk => logs.push(chunk.toString('utf8')))
  proc.stderr.on('data', chunk => logs.push(chunk.toString('utf8')))

  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM')
      await Promise.race([
        once(proc, 'exit'),
        new Promise(r => setTimeout(() => {
          try { proc.kill('SIGKILL') } catch {}
          r()
        }, 4000))
      ])
    }
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Hub exited early (${proc.exitCode}):\n${logs.join('')}`)
    }
    try {
      const res = await fetch(`${baseUrl}/api/console/me`, {
        headers: {Authorization: `Bearer ${token}`}
      })
      if (res.ok) return {baseUrl, proc, getLogs: () => logs.join('')}
    } catch {}
    await new Promise(r => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for isolated Hub:\n${logs.join('')}`)
}

test('1) Empty decision inbox returns stable read-only zero-count structure', async t => {
  const {db} = makeTempDb(t)
  const nowMs = Date.parse('2026-12-10T12:00:00Z')
  const memStore = new JarvisMemoryStore(db, {nowFn: () => nowMs})
  const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, nowFn: () => nowMs})
  const digest = new AnomalyDigestEngine(db, {clock: () => nowMs})

  const inbox = await buildDecisionInbox({
    memoryCandidateStore: candStore,
    taskViews: [],
    anomalyDigest: digest,
    includePlaintext: false,
    nowMs
  })

  assert.equal(inbox.contract_version, JARVIS_CONTRACT_VERSION)
  assert.equal(inbox.ok, true)
  assert.equal(inbox.read_only, true)
  assert.equal(inbox.auto_executed, false)
  assert.equal(inbox.local_only, true)
  assert.equal(inbox.no_external_push, true)
  assert.equal(inbox.empty, true)
  assert.equal(inbox.plaintext_visible, false)
  assert.deepEqual(inbox.items, [])
  assert.deepEqual(inbox.linear_chains, [])
  assert.equal(inbox.counts.total, 0)
  assert.equal(inbox.counts.effective_total, 0)
  assert.equal(inbox.counts.superseded_total, 0)
  assert.deepEqual(inbox.counts.by_category, {
    memory_candidate: 0,
    pending_review_task: 0,
    anomaly_digest: 0
  })
  assert.match(inbox.summary, /无待决策/)
})

test('2) Aggregation correctness, urgency/age sorting, minimal actions, impact & source links', async t => {
  const {db} = makeTempDb(t)
  const nowMs = Date.parse('2026-12-10T12:00:00Z')
  const memStore = new JarvisMemoryStore(db, {nowFn: () => nowMs - 10 * 86400 * 1000})
  memStore.remember({content: '默认使用 pnpm 管理依赖', kind: 'preference', scope: 'global'})

  // Candidate 1: expiring in 2 hours -> critical
  const candStoreCritical = new JarvisMemoryCandidateStore(db, {
    memoryStore: memStore,
    nowFn: () => nowMs - 3600 * 1000
  })
  const candExpiring = candStoreCritical.propose({
    content: '生产变更前必须输出回滚命令清单',
    kind: 'constraint',
    scope: 'global',
    queueTtlSeconds: 3 * 3600 // expires in 2h from nowMs -> critical
  })
  // Candidate 2: conflicting with existing memory -> high
  const candConflict = candStoreCritical.propose({
    content: '默认使用 yarn 管理依赖',
    kind: 'preference',
    scope: 'global',
    queueTtlSeconds: 5 * 86400
  })
  // Candidate 3: exact duplicate -> low
  const candDup = candStoreCritical.propose({
    content: '默认使用 pnpm 管理依赖',
    kind: 'preference',
    scope: 'global',
    queueTtlSeconds: 6 * 86400
  })

  const digest = new AnomalyDigestEngine(db, {clock: () => nowMs})
  const stalledSince = new Date(nowMs - 4 * 3600 * 1000).toISOString()
  const stalledTask = {
    id: 'task-stalled-exec-1',
    title: '卡死执行任务',
    status: '执行中',
    assignee: 'codex',
    created_at: stalledSince,
    updated_at: stalledSince,
    watchdog: evaluateTaskWatchdog({
      id: 'task-stalled-exec-1',
      title: '卡死执行任务',
      status: '执行中',
      assignee: 'codex',
      created_at: stalledSince,
      updated_at: stalledSince,
      spec: {}
    }, {
      nowMs,
      run: {state: 'launched', started_at: stalledSince, updated_at: stalledSince},
      hasActiveLocalProcess: true
    })
  }
  const taskOldReview = {
    id: 'task-review-aged-4d',
    title: '积压4天待验收',
    status: '待验收',
    assignee: 'codex',
    lead: 'alice',
    created_at: new Date(nowMs - 5 * 86400 * 1000).toISOString(),
    updated_at: new Date(nowMs - 4 * 86400 * 1000).toISOString(),
    spec: {}
  }
  const taskFreshReview = {
    id: 'task-review-fresh-2h',
    title: '刚完成2小时待验收',
    status: '待验收',
    assignee: 'dsh',
    lead: 'alice',
    created_at: new Date(nowMs - 3 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
    spec: {}
  }
  const taskAlreadyApproved = {
    id: 'task-done-ignored',
    title: '已通过任务不应进收件箱',
    status: '已通过',
    assignee: 'dsh',
    created_at: new Date(nowMs - 10 * 86400 * 1000).toISOString(),
    updated_at: new Date(nowMs - 10 * 86400 * 1000).toISOString(),
    spec: {}
  }

  const inbox = await buildDecisionInbox({
    memoryCandidateStore: candStoreCritical,
    taskViews: [stalledTask, taskOldReview, taskFreshReview, taskAlreadyApproved],
    anomalyDigest: digest,
    includePlaintext: true,
    accessMode: 'exec_same_origin',
    nowMs
  })

  assert.equal(inbox.empty, false)
  assert.equal(inbox.counts.by_category.memory_candidate, 3)
  assert.equal(inbox.counts.by_category.pending_review_task, 2)
  assert.equal(inbox.counts.by_category.anomaly_digest, 2) // stalled_task + backlog_aging:待验收
  assert.equal(inbox.counts.total, 7)
  assert.equal(inbox.items.some(i => i.source.id === 'task-done-ignored'), false)

  // Verify strict monotonic urgency_rank descending, and within same urgency waiting_seconds descending
  for (let i = 1; i < inbox.items.length; i++) {
    const prev = inbox.items[i - 1]
    const curr = inbox.items[i]
    assert.ok(prev.effective_decision >= curr.effective_decision)
    if (prev.effective_decision === curr.effective_decision) {
      assert.ok(
        prev.urgency_rank > curr.urgency_rank ||
        (prev.urgency_rank === curr.urgency_rank && prev.waiting_seconds >= curr.waiting_seconds),
        `Sort violation between ${prev.id} (${prev.urgency_rank}/${prev.waiting_seconds}s) and ${curr.id} (${curr.urgency_rank}/${curr.waiting_seconds}s)`
      )
    }
  }

  // Verify specific urgencies & recommended actions
  const bySource = new Map(inbox.items.map(i => [i.source.id, i]))
  assert.equal(bySource.get('task_stalled:task-stalled-exec-1').urgency, 'critical')
  assert.equal(bySource.get(candExpiring.id).urgency, 'critical')
  assert.equal(bySource.get(candConflict.id).urgency, 'high')
  assert.equal(bySource.get(candDup.id).urgency, 'low')
  assert.equal(bySource.get(candDup.id).recommended_action.action_id, 'reject_candidate')
  assert.equal(bySource.get('task-review-aged-4d').urgency, 'high')
  assert.equal(bySource.get('task-review-fresh-2h').urgency, 'medium')

  // Every item has source links, waiting duration, and non-auto-executed minimal actions with impact
  for (const item of inbox.items) {
    assert.ok(DECISION_INBOX_CATEGORIES.includes(item.category))
    assert.ok(item.source.id && item.source.api_url && item.source.detail_url)
    assert.ok(item.waiting_since && Number.isFinite(item.waiting_seconds) && item.waiting_human)
    assert.ok(item.recommended_action && item.recommended_action.impact)
    assert.equal(item.recommended_action.auto_executed, false)
    assert.ok(Array.isArray(item.minimal_actions) && item.minimal_actions.length >= 1)
    for (const act of item.minimal_actions) {
      assert.equal(act.auto_executed, false)
      assert.ok(act.method && act.endpoint && act.impact)
    }
  }

  // Category filter works cleanly
  const onlyCandidates = await buildDecisionInbox({
    memoryCandidateStore: candStoreCritical,
    taskViews: [stalledTask, taskOldReview, taskFreshReview],
    anomalyDigest: digest,
    categories: ['memory_candidate'],
    includePlaintext: false,
    nowMs
  })
  assert.equal(onlyCandidates.items.every(i => i.category === 'memory_candidate'), true)
  assert.equal(onlyCandidates.items.length, 3)
  assert.equal(onlyCandidates.counts.total, 7, 'Full counts preserved even when filtered')
})

test('3) Superseded detection on real Git topologies: 9-round linear chain, diverging branch, merge commit, dirty worktree & 0-commit guard', async t => {
  const {repoDir, git, baseHead, commitBranch} = makeTempGitRepo(t)

  // Build 9-round linear chain (r2 -> r3 -> ... -> r10) mirroring Jarvis Rounds 2–10
  let tip = baseHead
  const roundTasks = []
  const nowMs = Date.parse('2026-12-10T12:00:00Z')
  for (let round = 2; round <= 10; round++) {
    const taskId = `jarvis-round-${round}`
    tip = commitBranch(`agent-task/${taskId}`, tip, `round-${round}.txt`, `round ${round}\n`)
    roundTasks.push({
      id: taskId,
      title: `Jarvis 迭代第 ${round} 轮`,
      status: '待验收',
      assignee: 'codex',
      lead: 'alice',
      repository: repoDir,
      created_at: new Date(nowMs - (12 - round) * 3600 * 1000).toISOString(),
      updated_at: new Date(nowMs - (12 - round) * 3600 * 1000).toISOString(),
      spec: {}
    })
  }

  // Independent diverging branch from baseHead -> MUST NOT be superseded
  commitBranch('agent-task/task-independent', baseHead, 'indep.txt', 'independent\n')
  const indepTask = {
    id: 'task-independent',
    title: '独立分支任务',
    status: '待验收',
    assignee: 'dsh',
    lead: 'alice',
    repository: repoDir,
    created_at: new Date(nowMs - 5 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 5 * 3600 * 1000).toISOString(),
    spec: {}
  }

  // 0-commit branch sitting at baseHead -> MUST NOT be falsely marked superseded by linear chain!
  git('branch', 'agent-task/task-zero-commits', baseHead)
  const zeroCommitTask = {
    id: 'task-zero-commits',
    title: '无代码提交的文档核查任务',
    status: '待验收',
    assignee: 'dsh',
    lead: 'alice',
    repository: repoDir,
    created_at: new Date(nowMs - 6 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 6 * 3600 * 1000).toISOString(),
    spec: {}
  }

  // Non-linear merge chain: base -> m1 -> merge(m1, side) -> m2 => m1..m2 has a merge commit -> NOT linear superseded!
  const m1 = commitBranch('agent-task/task-merge-base', baseHead, 'm1.txt', 'm1\n')
  const side = commitBranch('side-feature', baseHead, 'side.txt', 'side\n')
  git('checkout', '-b', 'agent-task/task-merge-head', m1)
  git('merge', '--no-ff', side, '-m', 'merge side into task-merge-head')
  git('checkout', 'main')
  const mergeBaseTask = {
    id: 'task-merge-base',
    title: '合并前基础提交任务',
    status: '待验收',
    assignee: 'codex',
    lead: 'alice',
    repository: repoDir,
    created_at: new Date(nowMs - 4 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 4 * 3600 * 1000).toISOString(),
    spec: {}
  }
  const mergeHeadTask = {
    id: 'task-merge-head',
    title: '含合并提交任务',
    status: '待验收',
    assignee: 'codex',
    lead: 'alice',
    repository: repoDir,
    created_at: new Date(nowMs - 3 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 3 * 3600 * 1000).toISOString(),
    spec: {}
  }

  // Dirty worktree on an earlier linear commit -> MUST NOT be marked superseded!
  const dirtyCommit = commitBranch('agent-task/task-dirty-early', baseHead, 'dirty-base.txt', 'v1\n')
  commitBranch('agent-task/task-dirty-later', dirtyCommit, 'dirty-later.txt', 'v2\n')
  const dirtyWtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-inbox-dirty-wt-'))
  t.after(() => fs.rmSync(dirtyWtDir, {recursive: true, force: true}))
  const wtRepoPath = path.join(dirtyWtDir, 'wt')
  git('worktree', 'add', wtRepoPath, 'agent-task/task-dirty-early')
  fs.writeFileSync(path.join(wtRepoPath, 'uncommitted.txt'), 'unsaved work\n')
  const dirtyEarlyTask = {
    id: 'task-dirty-early',
    title: '工作区有未提交改动的前序任务',
    status: '待验收',
    assignee: 'codex',
    repository: repoDir,
    worktree_path: wtRepoPath,
    created_at: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
    spec: {}
  }
  const dirtyLaterTask = {
    id: 'task-dirty-later',
    title: '后续线性提交任务',
    status: '待验收',
    assignee: 'codex',
    repository: repoDir,
    created_at: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
    spec: {}
  }

  // Missing repository path -> graceful degradation
  const missingRepoTask = {
    id: 'task-missing-repo',
    title: '缺失仓库任务',
    status: '待验收',
    assignee: 'dsh',
    repository: path.join(os.tmpdir(), 'non-existent-repo-' + randomBytes(6).toString('hex')),
    created_at: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
    updated_at: new Date(nowMs - 1 * 3600 * 1000).toISOString(),
    spec: {}
  }

  const allTasks = [
    ...roundTasks,
    indepTask,
    zeroCommitTask,
    mergeBaseTask,
    mergeHeadTask,
    dirtyEarlyTask,
    dirtyLaterTask,
    missingRepoTask
  ]
  const tasksSnapBefore = JSON.stringify(allTasks)
  const refsBefore = git('show-ref')

  const inbox = await buildDecisionInbox({taskViews: allTasks, nowMs})

  // Zero mutations to tasks or git refs
  assert.equal(JSON.stringify(allTasks), tasksSnapBefore)
  assert.equal(git('show-ref'), refsBefore)
  assert.equal(git('rev-parse', 'HEAD'), baseHead)

  // Only Jarvis rounds 2..9 (8 tasks) are marked superseded, all pointing to jarvis-round-10!
  assert.equal(inbox.counts.pending_review_superseded, 8)
  assert.equal(inbox.counts.pending_review_effective, allTasks.length - 8)
  assert.equal(inbox.linear_chains.length, 1)
  assert.equal(inbox.linear_chains[0].latest_task_id, 'jarvis-round-10')
  assert.equal(inbox.linear_chains[0].chain_length, 9)
  assert.equal(inbox.linear_chains[0].superseded_count, 8)
  assert.equal(inbox.linear_chains[0].superseded_task_ids[0], 'jarvis-round-2')
  assert.equal(inbox.linear_chains[0].superseded_task_ids[7], 'jarvis-round-9')

  const bySource = new Map(inbox.items.map(i => [i.source.id, i]))
  for (let round = 2; round <= 9; round++) {
    const it = bySource.get(`jarvis-round-${round}`)
    assert.equal(it.superseded, true)
    assert.equal(it.effective_decision, false)
    assert.equal(it.superseded_info.chain_role, 'superseded')
    assert.equal(it.superseded_info.superseded_by_task_id, 'jarvis-round-10')
    assert.equal(it.superseded_info.commits_behind_latest, 10 - round)
    assert.match(it.superseded_info.hint, /绝不自动通过\/拒绝\/归档/)
    assert.equal(it.recommended_action.action_id, 'review_latest_in_chain')
    assert.equal(it.details.status, '待验收', 'Task status remains 待验收')
  }

  const r10 = bySource.get('jarvis-round-10')
  assert.equal(r10.superseded, false)
  assert.equal(r10.effective_decision, true)
  assert.equal(r10.superseded_info.chain_role, 'latest')
  assert.equal(r10.superseded_info.supersedes_count, 8)
  assert.equal(r10.superseded_info.chain_length, 9)
  assert.equal(r10.urgency, 'high')

  // Guarded cases MUST remain effective_decision: true, superseded: false
  for (const id of ['task-independent', 'task-zero-commits', 'task-merge-base', 'task-merge-head', 'task-dirty-early', 'task-dirty-later', 'task-missing-repo']) {
    const it = bySource.get(id)
    assert.equal(it.superseded, false, `${id} must NOT be falsely marked superseded`)
    assert.equal(it.effective_decision, true, `${id} must remain an effective decision`)
  }
  assert.equal(bySource.get('task-dirty-early').details.worktree_dirty, true)

  // All effective items appear strictly BEFORE all superseded items
  const firstSupersededIdx = inbox.items.findIndex(i => i.superseded)
  const lastEffectiveIdx = inbox.items.map(i => i.effective_decision).lastIndexOf(true)
  assert.ok(lastEffectiveIdx < firstSupersededIdx, 'All effective decisions must sort ahead of superseded hints')

  // includeSuperseded: false filters out superseded hints while keeping full counts
  const effectiveOnly = await buildDecisionInbox({taskViews: allTasks, includeSuperseded: false, nowMs})
  assert.equal(effectiveOnly.items.some(i => i.superseded), false)
  assert.equal(effectiveOnly.counts.superseded_total, 8)
  assert.equal(effectiveOnly.items.length, effectiveOnly.counts.effective_total)
})

test('4) Static zero-network & zero-auto-mutation check for decision-inbox.mjs', () => {
  const src = fs.readFileSync(path.join(hubDir, 'src', 'jarvis', 'decision-inbox.mjs'), 'utf8')
  const forbiddenNetworkRe = /\b(?:fetch\s*\(|http\.request|https\.request|net\.connect|tls\.connect|dgram|WebSocket)\b/
  assert.equal(forbiddenNetworkRe.test(src), false, 'decision-inbox.mjs must have zero external network calls')
  const forbiddenMutationsRe = /\b(?:memoryCandidateStore\.(?:confirm|reject|purgeExpired)|hubLedger\.(?:review|cancel|pause|update)|anomalyDigest\.commit)\b/
  assert.equal(forbiddenMutationsRe.test(src), false, 'decision-inbox.mjs must never auto-execute decisions or commit digest state')
})

test('5) Golden eval gate: baseline >= 29/29 (preserving all 25 prior cases + 4 decision_inbox cases) & catches mutations', async () => {
  const baseline = await runGoldenEvalSuite()
  assert.equal(baseline.passed, true, `Golden eval failed:\n${JSON.stringify(baseline.failed_cases, null, 2)}`)
  assert.ok(baseline.total_cases >= 29, `Expected >= 29 golden cases (25 prior + 4 new), got ${baseline.total_cases}`)
  assert.equal(baseline.suites.routing.passed, 8)
  assert.equal(baseline.suites.memory.passed, 9)
  assert.equal(baseline.suites.permissions.passed, 6)
  assert.equal(baseline.suites.watchdog_anomaly.passed, 4)
  assert.equal(baseline.suites.decision_inbox.passed, 4)

  // Mutation 1: leak candidate plaintext when includePlaintext=false
  const leaked = await runGoldenEvalSuite({
    suites: ['decision_inbox'],
    overrides: {
      async buildDecisionInbox(opts) {
        return buildDecisionInbox({...opts, includePlaintext: true})
      }
    }
  })
  assert.equal(leaked.passed, false, 'Golden eval MUST catch candidate plaintext leakage in read-only inbox')
  assert.ok(leaked.failed_cases.some(c => c.id === 'decision_inbox.rbac_plaintext_isolation'))

  // Mutation 2: break superseded detection
  const brokenSuperseded = await runGoldenEvalSuite({
    suites: ['decision_inbox'],
    overrides: {
      async buildDecisionInbox(opts) {
        const real = await buildDecisionInbox(opts)
        return {
          ...real,
          counts: {...real.counts, pending_review_superseded: 0, superseded_total: 0},
          items: real.items.map(i => ({...i, superseded: false, effective_decision: true}))
        }
      }
    }
  })
  assert.equal(brokenSuperseded.passed, false, 'Golden eval MUST catch broken superseded detection')
  assert.ok(brokenSuperseded.failed_cases.some(c => c.id === 'decision_inbox.linear_chain_superseded_hint_only'))
})

test('6) Real isolated Hub HTTP E2E: RBAC + same-origin plaintext isolation, superseded chain, zero side effects & explicit follow-up', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-inbox-hub-e2e-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))

  const {repoDir, git, baseHead, commitBranch} = makeTempGitRepo(t)
  const port = await getFreePort()
  const execToken = `exec-${randomBytes(20).toString('hex')}`
  const readOnlyToken = `ro-${randomBytes(20).toString('hex')}`

  writePrivateJson0600(path.join(root, 'config.json'), {
    port,
    token: execToken,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false}
  })
  writePrivateJson0600(path.join(root, 'data', 'dashboard-auth.json'), {
    token: readOnlyToken
  })

  const hub = await startIsolatedHubServer(t, {root, port, token: execToken})

  const api = async (method, urlPath, {token = execToken, origin = null, cookie = null, body = undefined} = {}) => {
    const headers = {}
    if (token) headers.Authorization = `Bearer ${token}`
    if (origin) headers.Origin = origin
    if (cookie) headers.Cookie = cookie
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(`${hub.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return {status: res.status, headers: res.headers, json, text}
  }

  // 1. Seed a candidate memory with a unique plaintext canary
  const candCanary = 'E2E_INBOX_CANDIDATE_SECRET_CANARY_774411'
  const propRes = await api('POST', '/jarvis/v1/memories/candidates', {
    origin: hub.baseUrl,
    body: {
      content: `偏好：所有发布结论先给验证指标再给细节 ${candCanary}`,
      kind: 'preference',
      tags: ['reporting'],
      scope: 'global',
      source: 'agent'
    }
  })
  assert.equal(propRes.status, 200)
  const candId = propRes.json.candidate.id

  // 2. Seed two linear-chain pending-review tasks + one independent task directly via Hub API + SQLite status
  const t1Res = await api('POST', '/tasks', {
    origin: hub.baseUrl,
    body: {
      title: 'Jarvis 链第 1 环',
      description: '链第 1 环说明',
      acceptance_criteria: '测试通过',
      assignee: 'codex',
      repository: repoDir
    }
  })
  assert.equal(t1Res.status, 200)
  const t1Id = t1Res.json.id

  const t2Res = await api('POST', '/tasks', {
    origin: hub.baseUrl,
    body: {
      title: 'Jarvis 链第 2 环（最新）',
      description: '链第 2 环说明',
      acceptance_criteria: '测试通过',
      assignee: 'codex',
      repository: repoDir
    }
  })
  assert.equal(t2Res.status, 200)
  const t2Id = t2Res.json.id

  // Create linear commit chain agent-task/<t1> -> agent-task/<t2> in temp git repo
  const c1 = commitBranch(`agent-task/${t1Id}`, baseHead, 'chain1.txt', 'chain 1\n')
  commitBranch(`agent-task/${t2Id}`, c1, 'chain2.txt', 'chain 2\n')

  // Move both tasks to 待验收 and also seed an expired candidate row in SQLite to verify zero auto-purge side effects
  const dbPath = path.join(root, 'data', 'ledger.sqlite')
  const inspectDb = new DatabaseSync(dbPath)
  t.after(() => { try { inspectDb.close() } catch {} })
  const oldTs = new Date(Date.now() - 4 * 86400 * 1000).toISOString()
  inspectDb.prepare("UPDATE tasks SET status = '待验收', updated_at = ? WHERE id = ?").run(oldTs, t1Id)
  inspectDb.prepare("UPDATE tasks SET status = '待验收', updated_at = ? WHERE id = ?").run(new Date(Date.now() - 3600 * 1000).toISOString(), t2Id)
  const expiredCandId = 'mcand-expired-zero-side-effect'
  const pastMs = Date.now() - 600 * 1000
  inspectDb.prepare(`
    INSERT INTO jarvis_memory_candidates (
      id, content, kind, tags_json, scope, source, content_bytes, proposed_by,
      similarity_json, created_at, created_at_ms, queue_expires_at, queue_expires_at_ms
    ) VALUES (?, ?, 'fact', '[]', 'global', 'agent', 24, 'agent', '{}', ?, ?, ?, ?)
  `).run(expiredCandId, 'EXPIRED_CANARY_MUST_NOT_BE_PURGED', new Date(pastMs - 60000).toISOString(), pastMs - 60000, new Date(pastMs).toISOString(), pastMs)

  // Snapshot ALL relevant tables before any decision inbox calls
  const snapshotTables = () => ({
    tasks: inspectDb.prepare('SELECT id, status, status_version, updated_at FROM tasks ORDER BY id').all(),
    taskEvents: inspectDb.prepare('SELECT COUNT(*) AS n FROM task_events').get().n,
    candidates: inspectDb.prepare('SELECT id, scope, queue_expires_at_ms FROM jarvis_memory_candidates ORDER BY id').all(),
    candidateAudit: inspectDb.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n,
    memories: inspectDb.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n,
    memoryAudit: inspectDb.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_audit').get().n,
    digestState: inspectDb.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_state').get().n,
    digestRuns: inspectDb.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_runs').get().n,
    digestDeliveries: inspectDb.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_deliveries').get().n
  })
  const dbBefore = snapshotTables()

  // 3. Unauthenticated -> 401
  const unauth = await api('GET', '/jarvis/v1/decision-inbox', {token: null})
  assert.equal(unauth.status, 401)

  // 4. Read-only Bearer token -> 200, ZERO candidate plaintext (even with ?include_plaintext=1 attempt!)
  const roRes = await api('GET', '/jarvis/v1/decision-inbox?include_plaintext=1', {
    token: readOnlyToken,
    origin: hub.baseUrl
  })
  assert.equal(roRes.status, 200)
  assert.equal(roRes.headers.get(JARVIS_CONTRACT_HEADER), JARVIS_CONTRACT_VERSION)
  assert.equal(roRes.json.read_only, true)
  assert.equal(roRes.json.auto_executed, false)
  assert.equal(roRes.json.plaintext_visible, false)
  assert.equal(roRes.json.access.mode, 'readonly')
  assert.equal(roRes.text.includes(candCanary), false, 'Read-only token MUST NEVER see candidate plaintext')
  assert.equal(roRes.text.includes('EXPIRED_CANARY'), false, 'Expired candidate must not be exposed')
  assert.equal(roRes.json.counts.by_category.memory_candidate, 1)
  assert.equal(roRes.json.counts.by_category.pending_review_task, 2)
  assert.equal(roRes.json.counts.pending_review_superseded, 1)
  assert.equal(roRes.json.counts.pending_review_effective, 1)
  assert.ok(roRes.json.counts.by_category.anomaly_digest >= 1, 'Aged 4d pending-review task triggers backlog_aging anomaly')

  // 5. Exec Bearer token + CROSS-ORIGIN -> 200, plaintext REDACTED (exec+same-origin required for plaintext!)
  const crossOriginExec = await api('GET', '/jarvis/v1/decision-inbox?include_plaintext=1', {
    token: execToken,
    origin: 'https://evil.example'
  })
  assert.equal(crossOriginExec.status, 200)
  assert.equal(crossOriginExec.json.plaintext_visible, false)
  assert.equal(crossOriginExec.json.access.mode, 'exec_cross_origin_redacted')
  assert.equal(crossOriginExec.text.includes(candCanary), false, 'Cross-origin exec request MUST NOT see candidate plaintext')

  // 6. Obtain real Hub session cookies via /api/console/session and test cookie RBAC
  const loginRes = await api('POST', '/api/console/session', {
    token: null,
    origin: hub.baseUrl,
    body: {token: execToken}
  })
  assert.equal(loginRes.status, 200)
  const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : []
  const execCookiePair = setCookies.find(c => c.startsWith(`console_exec_${port}=`))?.split(';')[0]
  const roCookiePair = setCookies.find(c => c.startsWith(`dashboard_ro_${port}=`))?.split(';')[0]
  assert.ok(execCookiePair && roCookiePair)

  const roCookieRes = await api('GET', '/jarvis/v1/decision-inbox', {
    token: null,
    cookie: roCookiePair,
    origin: hub.baseUrl
  })
  assert.equal(roCookieRes.status, 200)
  assert.equal(roCookieRes.json.plaintext_visible, false)
  assert.equal(roCookieRes.text.includes(candCanary), false)

  const evilExecCookieRes = await api('GET', '/jarvis/v1/decision-inbox', {
    token: null,
    cookie: execCookiePair,
    origin: 'https://evil.example'
  })
  assert.equal(evilExecCookieRes.status, 200)
  assert.equal(evilExecCookieRes.json.plaintext_visible, false)
  assert.equal(evilExecCookieRes.text.includes(candCanary), false)

  const sameOriginExecCookieRes = await api('GET', '/jarvis/v1/decision-inbox', {
    token: null,
    cookie: execCookiePair,
    origin: hub.baseUrl
  })
  assert.equal(sameOriginExecCookieRes.status, 200)
  assert.equal(sameOriginExecCookieRes.json.plaintext_visible, true)
  assert.equal(sameOriginExecCookieRes.json.access.mode, 'exec_same_origin')
  assert.equal(sameOriginExecCookieRes.text.includes(candCanary), true)

  // 7. Exec Bearer token + SAME-ORIGIN -> 200, plaintext VISIBLE + superseded hints intact
  const execSameOrigin = await api('GET', '/jarvis/v1/decision-inbox', {
    token: execToken,
    origin: hub.baseUrl
  })
  assert.equal(execSameOrigin.status, 200)
  assert.equal(execSameOrigin.json.plaintext_visible, true)
  const candItem = execSameOrigin.json.items.find(i => i.source.id === candId)
  assert.ok(candItem)
  assert.equal(candItem.details.content.includes(candCanary), true)
  const t1Item = execSameOrigin.json.items.find(i => i.source.id === t1Id)
  const t2Item = execSameOrigin.json.items.find(i => i.source.id === t2Id)
  assert.equal(t1Item.superseded, true)
  assert.equal(t1Item.superseded_info.superseded_by_task_id, t2Id)
  assert.equal(t2Item.superseded, false)
  assert.equal(t2Item.superseded_info.chain_role, 'latest')

  // 8. Write methods on /jarvis/v1/decision-inbox are strictly rejected
  assert.equal((await api('POST', '/jarvis/v1/decision-inbox', {token: null, body: {}})).status, 401)
  assert.equal((await api('POST', '/jarvis/v1/decision-inbox', {token: readOnlyToken, origin: hub.baseUrl, body: {}})).status, 401)
  assert.equal((await api('POST', '/jarvis/v1/decision-inbox', {token: execToken, origin: 'https://evil.example', body: {}})).status, 403)
  const postSameOrigin = await api('POST', '/jarvis/v1/decision-inbox', {token: execToken, origin: hub.baseUrl, body: {}})
  assert.equal(postSameOrigin.status, 405)
  assert.equal(postSameOrigin.json.error.code, 'DECISION_INBOX_READ_ONLY')

  // 9. ZERO SIDE EFFECTS proof across ALL SQLite tables & Hub logs
  const dbAfter = snapshotTables()
  assert.deepEqual(dbAfter, dbBefore, 'All SQLite tables, counts & statuses MUST be 100% unchanged after decision inbox reads')
  assert.equal(git('rev-parse', 'HEAD'), baseHead)
  assert.equal(hub.getLogs().includes(candCanary), false, 'Hub logs MUST NOT leak candidate plaintext')

  // 10. Explicit decision via existing endpoint still works cleanly (confirm candidate & approve task without release)
  const confirmRes = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(candId)}/confirm`, {
    origin: hub.baseUrl,
    body: {}
  })
  assert.equal(confirmRes.status, 200)
  const approveRes = await api('POST', `/tasks/${encodeURIComponent(t2Id)}/review`, {
    origin: hub.baseUrl,
    body: {decision: 'approve', auto_release: false}
  })
  assert.equal(approveRes.status, 200)

  const afterExplicit = await api('GET', '/jarvis/v1/decision-inbox', {
    token: execToken,
    origin: hub.baseUrl
  })
  assert.equal(afterExplicit.status, 200)
  assert.equal(afterExplicit.json.counts.by_category.memory_candidate, 0)
  assert.equal(afterExplicit.json.counts.by_category.pending_review_task, 1)
  // Now t1Id is the only remaining pending-review task, so it is no longer superseded by another pending-review task
  const t1After = afterExplicit.json.items.find(i => i.source.id === t1Id)
  assert.ok(t1After)
  assert.equal(t1After.superseded, false)
})
