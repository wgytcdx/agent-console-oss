import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {
  evaluateReleasePreflight,
  formatReleasePreflightReport,
  parseGitStatusPorcelain
} from '../src/release-preflight.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const cliScript = path.resolve(__dirname, '..', 'scripts', 'release-preflight.mjs')

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.local',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.local'
    }
  }).trim()
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath)
  fs.mkdirSync(path.dirname(full), {recursive: true})
  fs.writeFileSync(full, content, 'utf8')
}

function snapshotTree(dir) {
  const entries = []
  function walk(cur) {
    const names = fs.readdirSync(cur).sort()
    for (const name of names) {
      const full = path.join(cur, name)
      const st = fs.lstatSync(full)
      const rel = path.relative(dir, full)
      entries.push({
        rel,
        type: st.isDirectory() ? 'd' : (st.isSymbolicLink() ? 'l' : 'f'),
        size: st.isFile() ? st.size : 0,
        mtimeMs: Math.round(st.mtimeMs)
      })
      if (st.isDirectory()) walk(full)
    }
  }
  walk(dir)
  return entries
}

function createFixtureRepo() {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-preflight-test-'))
  const mainRepo = path.join(baseTmp, 'main-repo')
  const taskWorktree = path.join(baseTmp, 'task-wt')
  fs.mkdirSync(mainRepo, {recursive: true})

  git(mainRepo, ['init', '-b', 'main'])
  writeRel(mainRepo, 'hub/src/server.mjs', [
    '// header',
    'import {a} from "./a.mjs"',
    '',
    'function route() {',
    '  return "base"',
    '}',
    '',
    '// padding-1',
    '// padding-2',
    '// padding-3',
    '// padding-4',
    '// padding-5',
    'const dashboardFiles = {',
    '  "/dashboard.js": ["dashboard.js", "text/javascript"]',
    '}',
    ''
  ].join('\n'))
  writeRel(mainRepo, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 1 }\n')
  writeRel(mainRepo, 'README.md', '# fixture\n')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: base commit'])
  const baseSha = git(mainRepo, ['rev-parse', 'HEAD'])

  git(mainRepo, ['worktree', 'add', '-b', 'agent-task/cand', taskWorktree, 'main'])

  return {
    baseTmp,
    mainRepo,
    taskWorktree,
    baseSha,
    cleanup() {
      fs.rmSync(baseTmp, {recursive: true, force: true})
    }
  }
}

function makeMockFetch(routes) {
  return async (url) => {
    const pathname = new URL(url).pathname
    const spec = routes[pathname]
    if (!spec) {
      return {
        ok: false,
        status: 404,
        async text() { return JSON.stringify({error: 'not found'}) }
      }
    }
    if (spec instanceof Error) throw spec
    const status = spec.status ?? 200
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() { return JSON.stringify(spec.body ?? {}) }
    }
  }
}

test('dry-run preflight performs strictly zero writes to repository, .git objects, index, or worktrees', async () => {
  const fx = createFixtureRepo()
  try {
    // Candidate branch adds non-overlapping changes at top of server.mjs + routes.mjs
    writeRel(fx.taskWorktree, 'hub/src/server.mjs', [
      '// header',
      'import {a} from "./a.mjs"',
      'import {watchdog} from "./task-watchdog.mjs"',
      '',
      'function route() {',
      '  return watchdog("cand")',
      '}',
      '',
      '// padding-1',
      '// padding-2',
      '// padding-3',
      '// padding-4',
      '// padding-5',
      'const dashboardFiles = {',
      '  "/dashboard.js": ["dashboard.js", "text/javascript"]',
      '}',
      ''
    ].join('\n'))
    writeRel(fx.taskWorktree, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 2 }\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: candidate change'])

    // Main worktree checks out theme branch and has dirty tracked + untracked changes
    git(fx.mainRepo, ['checkout', '-b', 'feat/dashboard-themes-v2-v4'])
    writeRel(fx.mainRepo, 'hub/src/server.mjs', [
      '// header',
      'import {a} from "./a.mjs"',
      '',
      'function route() {',
      '  return "base"',
      '}',
      '',
      '// padding-1',
      '// padding-2',
      '// padding-3',
      '// padding-4',
      '// padding-5',
      'const dashboardFiles = {',
      '  "/dashboard.js": ["dashboard.js", "text/javascript"],',
      '  "/theme-runtime.css": ["theme-runtime.css", "text/css"]',
      '}',
      ''
    ].join('\n'))
    writeRel(fx.mainRepo, 'hub/src/dashboard/theme-runtime.css', '.theme-seg{}\n')

    const beforeMainSnap = snapshotTree(fx.mainRepo)
    const beforeTaskSnap = snapshotTree(fx.taskWorktree)
    const beforeStatus = git(fx.mainRepo, ['--no-optional-locks', 'status', '--porcelain=v1', '-uall'])
    const beforeHead = git(fx.mainRepo, ['rev-parse', 'HEAD'])

    const report = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      skipHub: true
    })

    const afterMainSnap = snapshotTree(fx.mainRepo)
    const afterTaskSnap = snapshotTree(fx.taskWorktree)
    const afterStatus = git(fx.mainRepo, ['--no-optional-locks', 'status', '--porcelain=v1', '-uall'])
    const afterHead = git(fx.mainRepo, ['rev-parse', 'HEAD'])

    assert.deepEqual(afterMainSnap, beforeMainSnap, 'Main worktree and .git directory must have ZERO writes')
    assert.deepEqual(afterTaskSnap, beforeTaskSnap, 'Task worktree must have ZERO writes')
    assert.equal(afterStatus, beforeStatus)
    assert.equal(afterHead, beforeHead)

    assert.equal(report.dry_run, true)
    assert.equal(report.side_effects, 'none')
    assert.equal(report.writes_performed, 0)
    assert.equal(report.decision, 'CONDITIONAL_GO')
    assert.equal(report.blockers.length, 0)
    assert.equal(report.ancestry.fast_forward_possible, true)
    assert.equal(report.ancestry.linear_history, true)
    assert.equal(report.ancestry.ahead_count, 1)
    assert.equal(report.ancestry.behind_count, 0)
    assert.equal(report.main_worktree.dirty, true)
    assert.equal(report.main_worktree.dirty_count, 2)
    assert.equal(report.main_worktree.branch, 'feat/dashboard-themes-v2-v4')
    assert.equal(report.main_worktree.on_target_branch, false)
    assert.equal(report.conflicts.dirty_rehearsal.checked, true)
    assert.equal(report.conflicts.dirty_rehearsal.clean, true)
    assert.deepEqual(report.conflicts.dirty_rehearsal.overlapping_files, ['hub/src/server.mjs'])
    assert.ok(report.warnings.some(w => w.code === 'main_worktree_dirty'))
    assert.ok(report.warnings.some(w => w.code === 'main_worktree_wrong_branch'))

    const routesHotspot = report.conflicts.hotspot_matrix.find(h => h.path === 'hub/src/jarvis/routes.mjs')
    assert.equal(routesHotspot.touched_by_candidate, true)
    assert.equal(routesHotspot.touched_by_main_dirty, false)
    assert.equal(routesHotspot.overlap, false)
  } finally {
    fx.cleanup()
  }
})

test('reports text conflict and untracked path collision against dirty main worktree as NO_GO', async () => {
  const fx = createFixtureRepo()
  try {
    // Candidate modifies line 5 of server.mjs AND adds hub/src/collide.mjs
    writeRel(fx.taskWorktree, 'hub/src/server.mjs', [
      '// header',
      'import {a} from "./a.mjs"',
      '',
      'function route() {',
      '  return "candidate-override"',
      '}',
      '',
      '// padding-1',
      '// padding-2',
      '// padding-3',
      '// padding-4',
      '// padding-5',
      'const dashboardFiles = {',
      '  "/dashboard.js": ["dashboard.js", "text/javascript"]',
      '}',
      ''
    ].join('\n'))
    writeRel(fx.taskWorktree, 'hub/src/collide.mjs', 'export const fromCandidate = true\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: conflicting change'])

    // Main worktree edits the exact same line 5 of server.mjs AND has an untracked hub/src/collide.mjs
    writeRel(fx.mainRepo, 'hub/src/server.mjs', [
      '// header',
      'import {a} from "./a.mjs"',
      '',
      'function route() {',
      '  return "dirty-main-override"',
      '}',
      '',
      '// padding-1',
      '// padding-2',
      '// padding-3',
      '// padding-4',
      '// padding-5',
      'const dashboardFiles = {',
      '  "/dashboard.js": ["dashboard.js", "text/javascript"]',
      '}',
      ''
    ].join('\n'))
    writeRel(fx.mainRepo, 'hub/src/collide.mjs', 'export const fromUntracked = true\n')

    const report = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      skipHub: true
    })

    assert.equal(report.decision, 'NO_GO')
    assert.equal(report.conflicts.dirty_rehearsal.clean, false)
    assert.ok(report.conflicts.dirty_rehearsal.conflicts.some(c => c.path === 'hub/src/server.mjs' && c.kind === 'text_merge_conflict'))
    assert.ok(report.conflicts.dirty_rehearsal.conflicts.some(c => c.path === 'hub/src/collide.mjs' && c.kind === 'untracked_path_collision'))
    assert.ok(report.blockers.some(b => b.code === 'dirty_merge_conflict'))
  } finally {
    fx.cleanup()
  }
})

test('reports non-fast-forward diverged target branch as NO_GO (both clean and conflicting branch merge)', async () => {
  const fx = createFixtureRepo()
  try {
    // Advance main on a separate file (clean merge, but non-fast-forward!)
    writeRel(fx.mainRepo, 'README.md', '# diverged main\n')
    git(fx.mainRepo, ['add', 'README.md'])
    git(fx.mainRepo, ['commit', '-m', 'docs: advance main'])

    // Candidate advances on routes.mjs
    writeRel(fx.taskWorktree, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 99 }\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: candidate commit'])

    const nonFfClean = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      skipHub: true
    })

    assert.equal(nonFfClean.decision, 'NO_GO')
    assert.equal(nonFfClean.ancestry.fast_forward_possible, false)
    assert.equal(nonFfClean.ancestry.behind_count, 1)
    assert.equal(nonFfClean.ancestry.ahead_count, 1)
    assert.equal(nonFfClean.conflicts.branch_rehearsals.main.clean, true)
    assert.ok(nonFfClean.blockers.some(b => b.code === 'not_fast_forward'))
    assert.equal(nonFfClean.blockers.some(b => b.code === 'branch_merge_conflict'), false)

    // Now also introduce a branch-level conflict on routes.mjs
    writeRel(fx.mainRepo, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 42 }\n')
    git(fx.mainRepo, ['add', 'hub/src/jarvis/routes.mjs'])
    git(fx.mainRepo, ['commit', '-m', 'feat: conflicting main commit'])

    const branchConflict = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      skipHub: true
    })

    assert.equal(branchConflict.decision, 'NO_GO')
    assert.equal(branchConflict.conflicts.branch_rehearsals.main.clean, false)
    assert.ok(branchConflict.conflicts.branch_rehearsals.main.conflicts.includes('hub/src/jarvis/routes.mjs'))
    assert.ok(branchConflict.blockers.some(b => b.code === 'branch_merge_conflict'))
    assert.ok(branchConflict.blockers.some(b => b.code === 'not_fast_forward'))
  } finally {
    fx.cleanup()
  }
})

test('probes running Hub build drift, legacy health schema, critical vs optional down, and auth/unreachable fallbacks', async () => {
  const fx = createFixtureRepo()
  try {
    writeRel(fx.taskWorktree, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 3 }\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: ahead commit'])
    const candSha = git(fx.taskWorktree, ['rev-parse', 'HEAD'])

    // Case 1: Legacy build running on baseSha, optional infinite_canvas down -> CONDITIONAL_GO
    const r1 = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      hubToken: 'test-token',
      fetchImpl: makeMockFetch({
        '/api/console/me': {
          status: 200,
          body: {
            authenticated: true,
            mode: 'exec',
            build: {pid: 1234, head: fx.baseSha.slice(0, 7), disk_head: fx.baseSha.slice(0, 7), reload_needed: false, draining: false}
          }
        },
        '/health': {
          status: 200,
          body: {
            components: {hub: true, magpie: true, codex: true, infinite_canvas: false},
            build: {pid: 1234, head: fx.baseSha.slice(0, 7), disk_head: fx.baseSha.slice(0, 7), reload_needed: false, draining: false}
          }
        }
      })
    })
    assert.equal(r1.decision, 'CONDITIONAL_GO')
    assert.equal(r1.running_hub.reachable, true)
    assert.equal(r1.running_hub.build.commits_behind_candidate, 1)
    assert.equal(r1.running_hub.build.restart_required_for_candidate, true)
    assert.equal(r1.running_hub.health.legacy_health_schema, true)
    assert.deepEqual(r1.running_hub.health.required_down, [])
    assert.deepEqual(r1.running_hub.health.optional_down, ['infinite_canvas'])
    assert.ok(r1.warnings.some(w => w.code === 'hub_build_drift'))
    assert.ok(r1.warnings.some(w => w.code === 'hub_optional_components_degraded'))

    // Case 2: Required component magpie down -> NO_GO
    const r2 = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      hubToken: 'test-token',
      fetchImpl: makeMockFetch({
        '/api/console/me': {status: 200, body: {build: {head: candSha.slice(0, 7), disk_head: candSha.slice(0, 7)}}},
        '/health': {
          status: 200,
          body: {
            health_status: 'critical',
            components: {hub: true, magpie: false},
            component_details: {hub: {optional: false, ok: true}, magpie: {optional: false, ok: false}},
            task_watchdog: {stalled_total: 0},
            anomaly_digest: {consumer: {enabled: false, health: 'disabled'}}
          }
        }
      })
    })
    assert.equal(r2.decision, 'NO_GO')
    assert.ok(r2.blockers.some(b => b.code === 'hub_critical_component_down'))

    // Case 3: Unauthorized /health still reports build from /api/console/me without throwing
    const r3 = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      fetchImpl: makeMockFetch({
        '/api/console/me': {status: 200, body: {authenticated: false, build: {head: fx.baseSha.slice(0, 7), disk_head: fx.baseSha.slice(0, 7), reload_needed: false}}},
        '/health': {status: 401, body: {error: 'unauthorized'}}
      })
    })
    assert.equal(r3.running_hub.reachable, true)
    assert.equal(r3.running_hub.health.status, 'unauthorized')
    assert.ok(r3.warnings.some(w => w.code === 'hub_health_unauthorized'))

    // Case 4: Unreachable Hub degrades cleanly to warning
    const r4 = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      fetchImpl: makeMockFetch({
        '/api/console/me': Object.assign(new Error('connect ECONNREFUSED'), {code: 'ECONNREFUSED'})
      })
    })
    assert.equal(r4.running_hub.reachable, false)
    assert.ok(r4.warnings.some(w => w.code === 'hub_unreachable'))
  } finally {
    fx.cleanup()
  }
})

test('outputs complete default switches catalog, retention/limits, and 5 minimal owner decisions', async () => {
  const fx = createFixtureRepo()
  try {
    writeRel(fx.taskWorktree, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 5 }\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: clean advance'])

    const report = await evaluateReleasePreflight({
      repoRoot: fx.taskWorktree,
      targetRef: 'main',
      candidateRef: 'HEAD',
      remoteRef: null,
      skipHub: true
    })

    assert.equal(report.decision, 'GO')
    const byId = Object.fromEntries(report.default_switches.rollout_switches.map(s => [s.id, s]))

    assert.equal(byId.anomaly_digest_notify.default_value, false)
    assert.equal(byId.anomaly_digest_notify.limits.maxPerHour, 6)
    assert.equal(byId.anomaly_digest_notify.limits.maxPerDay, 24)
    assert.equal(byId.anomaly_digest_notify.limits.minIntervalSeconds, 600)

    assert.equal(byId.jarvis_memory_injection.default_value, true)
    assert.equal(byId.jarvis_memory_injection.limits.maxInjectBytes, 2048)
    assert.equal(byId.jarvis_memory_injection.limits.maxInjectItems, 8)

    assert.equal(byId.jarvis_telemetry.default_value, true)
    assert.equal(byId.jarvis_telemetry.limits.retentionDays, 30)
    assert.equal(byId.jarvis_telemetry.limits.maxRows, 5000)
    assert.equal(byId.jarvis_telemetry.limits.secretPolicy, 'reject')

    assert.equal(byId.jarvis_memory_candidates.default_value, true)
    assert.equal(byId.jarvis_memory_candidates.limits.retentionDays, 7)
    assert.equal(byId.jarvis_memory_candidates.limits.maxPending, 100)
    assert.equal(byId.jarvis_memory_candidates.limits.maxPendingPerScope, 50)

    assert.equal(byId.task_watchdog.default_value, true)

    const decisionIds = report.minimal_decisions.map(d => d.id)
    assert.deepEqual(decisionIds, [
      'merge_to_main',
      'push_private_origin',
      'restart_hub',
      'enable_anomaly_notify',
      'accept_default_switches'
    ])

    const rendered = formatReleasePreflightReport(report)
    assert.match(rendered, /GO/)
    assert.match(rendered, /异常摘要主动通知 \[OFF\]/)
    assert.match(rendered, /Jarvis 统一记忆上下文注入 \[ON\]/)
    assert.match(rendered, /Jarvis 本地脱敏回合遥测 \[ON\]/)
    assert.match(rendered, /Jarvis 候选记忆确认队列 \[ON\]/)
  } finally {
    fx.cleanup()
  }
})

test('CLI supports --json, --strict, --dirty-patch-file, and returns accurate exit codes', () => {
  const fx = createFixtureRepo()
  try {
    writeRel(fx.taskWorktree, 'hub/src/jarvis/routes.mjs', 'export function jarvisRoutes() { return 7 }\n')
    git(fx.taskWorktree, ['add', '.'])
    git(fx.taskWorktree, ['commit', '-m', 'feat: cli test'])

    // 1. Clean GO -> exit 0
    const goRun = spawnSync(process.execPath, [
      cliScript, '--repo', fx.taskWorktree, '--target', 'main', '--candidate', 'HEAD', '--remote', '', '--skip-hub', '--json'
    ], {encoding: 'utf8'})
    assert.equal(goRun.status, 0, goRun.stderr)
    const goData = JSON.parse(goRun.stdout)
    assert.equal(goData.decision, 'GO')

    // 2. Dirty main worktree -> exit 0 normal, exit 1 under --strict
    writeRel(fx.mainRepo, 'README.md', '# dirty change\n')
    const warnRun = spawnSync(process.execPath, [
      cliScript, '--repo', fx.taskWorktree, '--target', 'main', '--candidate', 'HEAD', '--remote', '', '--skip-hub', '--json'
    ], {encoding: 'utf8'})
    assert.equal(warnRun.status, 0, warnRun.stderr)
    assert.equal(JSON.parse(warnRun.stdout).decision, 'CONDITIONAL_GO')

    const strictRun = spawnSync(process.execPath, [
      cliScript, '--repo', fx.taskWorktree, '--target', 'main', '--candidate', 'HEAD', '--remote', '', '--skip-hub', '--strict', '--json'
    ], {encoding: 'utf8'})
    assert.equal(strictRun.status, 1)
    assert.equal(JSON.parse(strictRun.stdout).decision, 'CONDITIONAL_GO')

    // 3. Offline conflicting patch file -> NO_GO, exit 1
    const patchFile = path.join(fx.baseTmp, 'conflict.patch')
    fs.writeFileSync(patchFile, [
      'diff --git a/hub/src/jarvis/routes.mjs b/hub/src/jarvis/routes.mjs',
      '--- a/hub/src/jarvis/routes.mjs',
      '+++ b/hub/src/jarvis/routes.mjs',
      '@@ -1 +1 @@',
      '-export function jarvisRoutes() { return 1 }',
      '+export function jarvisRoutes() { return 999 }',
      ''
    ].join('\n'))
    const conflictRun = spawnSync(process.execPath, [
      cliScript, '--repo', fx.taskWorktree, '--target', 'main', '--candidate', 'HEAD', '--remote', '', '--skip-hub', '--dirty-patch-file', patchFile, '--json'
    ], {encoding: 'utf8'})
    assert.equal(conflictRun.status, 1)
    const conflictData = JSON.parse(conflictRun.stdout)
    assert.equal(conflictData.decision, 'NO_GO')
    assert.ok(conflictData.blockers.some(b => b.code === 'dirty_merge_conflict'))
  } finally {
    fx.cleanup()
  }
})

test('parseGitStatusPorcelain accurately classifies staged, unstaged, untracked, deleted, and renamed entries', () => {
  const parsed = parseGitStatusPorcelain([
    ' M .ossignore',
    'M  hub/src/server.mjs',
    ' D removed.txt',
    'R  old.mjs -> new.mjs',
    '?? hub/src/dashboard/themes/v2/theme.css'
  ].join('\n'))
  assert.equal(parsed.dirty, true)
  assert.equal(parsed.dirty_count, 5)
  assert.equal(parsed.tracked_count, 4)
  assert.equal(parsed.untracked_count, 1)
  assert.deepEqual(parsed.untracked, ['hub/src/dashboard/themes/v2/theme.css'])
  assert.deepEqual(parsed.deleted, ['removed.txt'])
  assert.deepEqual(parsed.renamed, [{from: 'old.mjs', to: 'new.mjs'}])
})
