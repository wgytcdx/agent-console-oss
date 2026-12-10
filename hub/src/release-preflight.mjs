import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {defaultPolicy, mergePolicy} from './quota-policy.mjs'
import {DEFAULT_WATCHDOG_THRESHOLDS} from './task-watchdog.mjs'
import {DEFAULT_ANOMALY_DIGEST_POLICY} from './anomaly-digest.mjs'
import {DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY} from './anomaly-digest-consumer.mjs'
import {DEFAULT_JARVIS_MEMORY_POLICY} from './jarvis/memory.mjs'
import {DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY} from './jarvis/memory-candidates.mjs'
import {DEFAULT_JARVIS_TELEMETRY_POLICY} from './jarvis/telemetry.mjs'

export const RELEASE_PREFLIGHT_SCHEMA_VERSION = '1.0'

const DEFAULT_REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))
const DEFAULT_HUB_URL = 'http://127.0.0.1:42861'
const WATCHED_HOTSPOT_FILES = Object.freeze([
  'hub/src/server.mjs',
  'hub/src/jarvis/routes.mjs',
  'hub/src/self-iterate.mjs',
  'hub/src/dashboard/dashboard.html',
  'hub/src/dashboard/dashboard.js'
])
const REQUIRED_HEALTH_COMPONENTS = new Set(['hub', 'magpie'])

function defaultGitExec(args, {cwd, env, input, timeoutMs = 15000} = {}) {
  const res = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd,
    env: env ? {...process.env, ...env} : process.env,
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs
  })
  return {
    status: res.status ?? (res.error ? 1 : 0),
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  }
}

function readJsonReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function resolveGitPaths(repoRoot, gitExec = defaultGitExec) {
  const res = gitExec(['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir'], {cwd: repoRoot})
  if (res.status !== 0) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || res.error?.message || 'not a git repository').trim(),
      toplevel: path.resolve(repoRoot),
      gitCommonDir: null,
      gitDir: null
    }
  }
  const lines = res.stdout.trim().split(/\r?\n/)
  const toplevel = path.resolve(repoRoot, lines[0] || '.')
  const gitCommonDir = path.resolve(repoRoot, lines[1] || '.git')
  const gitDir = path.resolve(repoRoot, lines[2] || '.git')
  return {ok: true, toplevel, gitCommonDir, gitDir}
}

function resolveRefInfo(repoRoot, ref, gitExec = defaultGitExec) {
  if (!ref) return {exists: false, ref: null, sha: null, short_sha: null}
  const full = gitExec(['rev-parse', '--verify', `${ref}^{commit}`], {cwd: repoRoot})
  if (full.status !== 0) {
    return {exists: false, ref, sha: null, short_sha: null}
  }
  const sha = full.stdout.trim()
  const shortRes = gitExec(['rev-parse', '--short', sha], {cwd: repoRoot})
  const shortSha = shortRes.status === 0 ? shortRes.stdout.trim() : sha.slice(0, 7)
  const subjRes = gitExec(['show', '-s', '--format=%s', sha], {cwd: repoRoot})
  const subject = subjRes.status === 0 ? subjRes.stdout.trim() : ''
  return {exists: true, ref, sha, short_sha: shortSha, subject}
}

function parseWorktreePorcelain(text) {
  const entries = []
  let current = null
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line) {
      if (current) {
        entries.push(current)
        current = null
      }
      continue
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = {
        path: line.slice('worktree '.length).trim(),
        head: null,
        branch: null,
        detached: false,
        bare: false
      }
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim()
    } else if (current && line.startsWith('branch ')) {
      const fullRef = line.slice('branch '.length).trim()
      current.branch = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : fullRef
    } else if (current && line === 'detached') {
      current.detached = true
    } else if (current && line === 'bare') {
      current.bare = true
    }
  }
  if (current) entries.push(current)
  return entries
}

function unquoteGitPath(rawPath) {
  const p = String(rawPath || '').trim()
  if (p.startsWith('"') && p.endsWith('"')) {
    return p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return p
}

export function parseGitStatusPorcelain(stdout) {
  const files = []
  const staged = []
  const unstaged = []
  const untracked = []
  const deleted = []
  const renamed = []

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue
    const code = rawLine.slice(0, 2)
    const rest = rawLine.slice(3)
    let filePath = rest
    let originalPath = null
    if (code.includes('R') || code.includes('C')) {
      const arrowIdx = rest.indexOf(' -> ')
      if (arrowIdx >= 0) {
        originalPath = unquoteGitPath(rest.slice(0, arrowIdx))
        filePath = unquoteGitPath(rest.slice(arrowIdx + 4))
      } else {
        filePath = unquoteGitPath(rest)
      }
    } else {
      filePath = unquoteGitPath(rest)
    }

    const indexCode = code[0]
    const worktreeCode = code[1]
    let kind = 'modified'
    if (code === '??') {
      kind = 'untracked'
      untracked.push(filePath)
    } else {
      if (indexCode === 'R' || worktreeCode === 'R') {
        kind = 'renamed'
        renamed.push({from: originalPath, to: filePath})
      } else if (indexCode === 'D' || worktreeCode === 'D') {
        kind = 'deleted'
        deleted.push(filePath)
      } else if (indexCode === 'A') {
        kind = 'added'
      }
      if (indexCode !== ' ' && indexCode !== '?') staged.push(filePath)
      if (worktreeCode !== ' ' && worktreeCode !== '?') unstaged.push(filePath)
    }

    files.push({
      code,
      path: filePath,
      ...(originalPath ? {original_path: originalPath} : {}),
      kind
    })
  }

  return {
    dirty: files.length > 0,
    dirty_count: files.length,
    tracked_count: files.length - untracked.length,
    untracked_count: untracked.length,
    files,
    staged,
    unstaged,
    untracked,
    deleted,
    renamed
  }
}

export function checkGitAncestry({
  repoRoot = DEFAULT_REPO_ROOT,
  targetRef = 'main',
  candidateRef = 'HEAD',
  remoteRef = 'origin/main',
  gitExec = defaultGitExec
} = {}) {
  const target = resolveRefInfo(repoRoot, targetRef, gitExec)
  const candidate = resolveRefInfo(repoRoot, candidateRef, gitExec)
  const remote = remoteRef ? resolveRefInfo(repoRoot, remoteRef, gitExec) : {exists: false, ref: null, sha: null, short_sha: null}

  const branchRes = gitExec(['rev-parse', '--abbrev-ref', candidateRef], {cwd: repoRoot})
  const candidateBranch = branchRes.status === 0 ? branchRes.stdout.trim() : null

  if (!target.exists || !candidate.exists) {
    return {
      ok: false,
      target,
      candidate: {...candidate, branch: candidateBranch},
      remote,
      merge_base: null,
      target_is_ancestor_of_candidate: false,
      candidate_is_ancestor_of_target: false,
      fast_forward_possible: false,
      already_merged: false,
      linear_history: false,
      ahead_count: 0,
      behind_count: 0,
      commits: [],
      changed_files: [],
      remote_sync: null
    }
  }

  const isTargetAnc = gitExec(['merge-base', '--is-ancestor', target.sha, candidate.sha], {cwd: repoRoot}).status === 0
  const isCandAnc = gitExec(['merge-base', '--is-ancestor', candidate.sha, target.sha], {cwd: repoRoot}).status === 0
  const mbRes = gitExec(['merge-base', target.sha, candidate.sha], {cwd: repoRoot})
  const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : null

  const countsRes = gitExec(['rev-list', '--left-right', '--count', `${target.sha}...${candidate.sha}`], {cwd: repoRoot})
  let behindCount = 0
  let aheadCount = 0
  if (countsRes.status === 0) {
    const [left, right] = countsRes.stdout.trim().split(/\s+/).map(n => Number(n) || 0)
    behindCount = left
    aheadCount = right
  }

  const mergeCountRes = gitExec(['rev-list', '--merges', '--count', `${target.sha}..${candidate.sha}`], {cwd: repoRoot})
  const mergeCommits = mergeCountRes.status === 0 ? Number(mergeCountRes.stdout.trim()) || 0 : 0
  const linearHistory = isTargetAnc && mergeCommits === 0

  const logRes = gitExec(['log', '--max-count=50', '--format=%h\t%H\t%s', `${target.sha}..${candidate.sha}`], {cwd: repoRoot})
  const commits = logRes.status === 0
    ? logRes.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [short_sha, sha, ...rest] = line.split('\t')
      return {short_sha, sha, subject: rest.join('\t')}
    })
    : []

  const diffFilesRes = gitExec(['diff', '--name-only', `${mergeBase || target.sha}..${candidate.sha}`], {cwd: repoRoot})
  const changedFiles = diffFilesRes.status === 0
    ? diffFilesRes.stdout.trim().split(/\r?\n/).filter(Boolean)
    : []

  let remoteSync = null
  if (remote.exists) {
    const rCounts = gitExec(['rev-list', '--left-right', '--count', `${remote.sha}...${target.sha}`], {cwd: repoRoot})
    const [rBehind, rAhead] = rCounts.status === 0
      ? rCounts.stdout.trim().split(/\s+/).map(n => Number(n) || 0)
      : [0, 0]
    const remoteAncOfCand = gitExec(['merge-base', '--is-ancestor', remote.sha, candidate.sha], {cwd: repoRoot}).status === 0
    remoteSync = {
      ref: remote.ref,
      sha: remote.sha,
      short_sha: remote.short_sha,
      target_ahead_of_remote: rAhead,
      target_behind_remote: rBehind,
      remote_is_ancestor_of_candidate: remoteAncOfCand
    }
  }

  return {
    ok: true,
    target,
    candidate: {...candidate, branch: candidateBranch},
    remote,
    merge_base: mergeBase,
    merge_base_short: mergeBase ? mergeBase.slice(0, 7) : null,
    target_is_ancestor_of_candidate: isTargetAnc,
    candidate_is_ancestor_of_target: isCandAnc,
    fast_forward_possible: isTargetAnc,
    already_merged: isCandAnc,
    linear_history: linearHistory,
    merge_commit_count: mergeCommits,
    ahead_count: aheadCount,
    behind_count: behindCount,
    commits,
    changed_files: changedFiles,
    remote_sync: remoteSync
  }
}

export function inspectMainWorktree({
  repoRoot = DEFAULT_REPO_ROOT,
  mainWorktreePath = null,
  targetRef = 'main',
  gitExec = defaultGitExec
} = {}) {
  const wtRes = gitExec(['worktree', 'list', '--porcelain'], {cwd: repoRoot})
  const worktrees = wtRes.status === 0 ? parseWorktreePorcelain(wtRes.stdout) : []
  const primary = worktrees[0] || null

  const resolvedPath = mainWorktreePath
    ? path.resolve(mainWorktreePath)
    : (primary?.path ? path.resolve(primary.path) : path.resolve(repoRoot))

  const branchFromList = (!mainWorktreePath && primary) ? primary.branch : null
  const headFromList = (!mainWorktreePath && primary) ? primary.head : null

  let accessible = true
  let accessError = null
  try {
    fs.accessSync(resolvedPath, fs.constants.R_OK)
  } catch (err) {
    accessible = false
    accessError = err?.code || err?.message || 'inaccessible'
  }

  if (!accessible) {
    return {
      path: resolvedPath,
      accessible: false,
      access_error: accessError,
      branch: branchFromList,
      head: headFromList,
      head_short: headFromList ? headFromList.slice(0, 7) : null,
      on_target_branch: branchFromList ? branchFromList === targetRef : null,
      dirty: null,
      dirty_count: null,
      tracked_count: null,
      untracked_count: null,
      files: [],
      staged: [],
      unstaged: [],
      untracked: [],
      deleted: [],
      renamed: []
    }
  }

  const statusRes = gitExec(['status', '--porcelain=v1', '-uall'], {cwd: resolvedPath})
  if (statusRes.status !== 0) {
    return {
      path: resolvedPath,
      accessible: false,
      access_error: (statusRes.stderr || statusRes.error?.message || 'git_status_failed').trim(),
      branch: branchFromList,
      head: headFromList,
      head_short: headFromList ? headFromList.slice(0, 7) : null,
      on_target_branch: branchFromList ? branchFromList === targetRef : null,
      dirty: null,
      dirty_count: null,
      tracked_count: null,
      untracked_count: null,
      files: [],
      staged: [],
      unstaged: [],
      untracked: [],
      deleted: [],
      renamed: []
    }
  }

  const branchRes = gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], {cwd: resolvedPath})
  const headRes = gitExec(['rev-parse', 'HEAD'], {cwd: resolvedPath})
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : branchFromList
  const head = headRes.status === 0 ? headRes.stdout.trim() : headFromList
  const parsed = parseGitStatusPorcelain(statusRes.stdout)

  return {
    path: resolvedPath,
    accessible: true,
    access_error: null,
    branch,
    head,
    head_short: head ? head.slice(0, 7) : null,
    on_target_branch: branch ? branch === targetRef : null,
    ...parsed
  }
}

function parseNameStatusMap(stdout) {
  const map = new Map()
  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const status = parts[0].trim()[0]
    const filePath = parts[1].trim()
    if (filePath) map.set(filePath, status)
  }
  return map
}

function runZeroWriteBranchMerge({repoRoot, refA, refB, gitExec = defaultGitExec}) {
  // Fast-forward / ancestor fast path: strictly read-only, zero writes and zero object freshening
  if (gitExec(['merge-base', '--is-ancestor', refA, refB], {cwd: repoRoot}).status === 0) {
    const treeRes = gitExec(['rev-parse', `${refB}^{tree}`], {cwd: repoRoot})
    return {
      checked: true,
      clean: true,
      method: 'fast_forward_ancestor',
      tree_oid: treeRes.status === 0 ? treeRes.stdout.trim() : null,
      conflicts: [],
      messages: []
    }
  }
  if (gitExec(['merge-base', '--is-ancestor', refB, refA], {cwd: repoRoot}).status === 0) {
    const treeRes = gitExec(['rev-parse', `${refA}^{tree}`], {cwd: repoRoot})
    return {
      checked: true,
      clean: true,
      method: 'already_ancestor',
      tree_oid: treeRes.status === 0 ? treeRes.stdout.trim() : null,
      conflicts: [],
      messages: []
    }
  }

  // Diverged branches: pure read-only 3-way diff + in-/tmp git merge-file (zero writes/utimes to .git)
  const mbRes = gitExec(['merge-base', refA, refB], {cwd: repoRoot})
  const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : null
  if (!mergeBase) {
    return {
      checked: true,
      clean: false,
      method: 'three_way_zero_write',
      tree_oid: null,
      conflicts: ['(unrelated-histories)'],
      messages: ['分支无共同祖先（unrelated histories）']
    }
  }

  const diffA = parseNameStatusMap(
    gitExec(['diff', '--name-status', '--no-renames', `${mergeBase}..${refA}`], {cwd: repoRoot}).stdout
  )
  const diffB = parseNameStatusMap(
    gitExec(['diff', '--name-status', '--no-renames', `${mergeBase}..${refB}`], {cwd: repoRoot}).stdout
  )

  const conflicts = []
  const messages = []
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-preflight-branch-'))
  try {
    for (const [relPath, stA] of diffA.entries()) {
      if (!diffB.has(relPath)) continue
      const stB = diffB.get(relPath)
      if (stA === 'D' && stB === 'D') continue

      const oidA = getBlobOid(repoRoot, refA, relPath, gitExec)
      const oidB = getBlobOid(repoRoot, refB, relPath, gitExec)
      if (oidA && oidB && oidA === oidB) continue

      if (stA === 'D' || stB === 'D') {
        conflicts.push(relPath)
        messages.push(`CONFLICT (modify/delete): ${relPath}`)
        continue
      }

      const baseText = readBlobContent(repoRoot, mergeBase, relPath, gitExec) ?? ''
      const oursText = readBlobContent(repoRoot, refA, relPath, gitExec) ?? ''
      const theirsText = readBlobContent(repoRoot, refB, relPath, gitExec) ?? ''
      const baseFile = path.join(tmpDir, 'base')
      const oursFile = path.join(tmpDir, 'ours')
      const theirsFile = path.join(tmpDir, 'theirs')
      fs.writeFileSync(baseFile, baseText, 'utf8')
      fs.writeFileSync(oursFile, oursText, 'utf8')
      fs.writeFileSync(theirsFile, theirsText, 'utf8')

      const mf = gitExec(['merge-file', '-p', oursFile, baseFile, theirsFile], {cwd: tmpDir})
      if (mf.status !== 0) {
        conflicts.push(relPath)
        const kind = stA === 'A' && stB === 'A' ? 'add/add' : 'content'
        messages.push(`CONFLICT (${kind}): ${relPath} (${mf.status > 0 ? mf.status : 1} hunk(s))`)
      }
    }
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  }

  return {
    checked: true,
    clean: conflicts.length === 0,
    method: 'three_way_zero_write',
    merge_base: mergeBase,
    tree_oid: null,
    conflicts,
    messages
  }
}

function getBlobOid(repoRoot, ref, filePath, gitExec = defaultGitExec) {
  const res = gitExec(['rev-parse', '--verify', `${ref}:${filePath}`], {cwd: repoRoot})
  return res.status === 0 ? res.stdout.trim() : null
}

function readBlobContent(repoRoot, ref, filePath, gitExec = defaultGitExec) {
  const res = gitExec(['show', `${ref}:${filePath}`], {cwd: repoRoot})
  return res.status === 0 ? res.stdout : null
}

function countDiffHunksAndOffset(baseText, oursText, theirsText) {
  const baseLines = String(baseText || '').split('\n')
  const oursLines = String(oursText || '').split('\n')
  const theirsLines = String(theirsText || '').split('\n')
  let firstChangedBase = -1
  for (let i = 0; i < Math.max(baseLines.length, theirsLines.length); i++) {
    if (baseLines[i] !== theirsLines[i]) {
      firstChangedBase = i
      break
    }
  }
  return {
    base_lines: baseLines.length,
    candidate_lines: oursLines.length,
    dirty_lines: theirsLines.length,
    candidate_line_delta: oursLines.length - baseLines.length,
    first_dirty_line_in_base: firstChangedBase >= 0 ? firstChangedBase + 1 : null
  }
}

function parsePatchFiles(patchText) {
  const files = []
  for (const line of String(patchText || '').split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
    if (m) files.push(m[2])
  }
  return [...new Set(files)]
}

function rehearsePatchViaApplyCheck({repoRoot, candidateRef, patchText, candidateChangedSet, gitExec = defaultGitExec}) {
  const patchFiles = parsePatchFiles(patchText)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-preflight-patch-'))
  try {
    for (const relPath of patchFiles) {
      const content = readBlobContent(repoRoot, candidateRef, relPath, gitExec)
      if (content !== null) {
        const dst = path.join(tmpDir, relPath)
        fs.mkdirSync(path.dirname(dst), {recursive: true})
        fs.writeFileSync(dst, content, 'utf8')
      }
    }
    const res = gitExec(['apply', '--check', '--verbose', '--unsafe-paths'], {
      cwd: tmpDir,
      input: patchText
    })
    const overlapping = patchFiles.filter(f => candidateChangedSet.has(f))
    const combinedOutput = `${res.stdout}\n${res.stderr}`.trim()
    const clean = res.status === 0
    const conflicts = []
    if (!clean) {
      for (const line of combinedOutput.split(/\r?\n/)) {
        const m = line.match(/error:\s+(?:patch failed:\s+)?([^\s:]+)(?::(\d+))?/i)
        if (m) {
          conflicts.push({
            path: m[1],
            kind: 'patch_apply_conflict',
            detail: line.trim()
          })
        }
      }
      if (conflicts.length === 0) {
        conflicts.push({
          path: overlapping[0] || patchFiles[0] || '(patch)',
          kind: 'patch_apply_conflict',
          detail: combinedOutput || 'git apply --check failed'
        })
      }
    }
    return {
      checked: true,
      method: 'apply_check_scratch',
      clean,
      overlapping_files: overlapping,
      tracked_checked: patchFiles.length,
      untracked_checked: 0,
      conflicts,
      details: patchFiles.map(p => ({
        path: p,
        overlaps_candidate: candidateChangedSet.has(p),
        status: clean ? 'clean' : (conflicts.some(c => c.path === p) ? 'conflict' : 'checked')
      })),
      apply_output: combinedOutput ? combinedOutput.split(/\r?\n/).slice(0, 30) : []
    }
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  }
}

export function rehearseConflicts({
  repoRoot = DEFAULT_REPO_ROOT,
  gitCommonDir = null,
  targetRef = 'main',
  candidateRef = 'HEAD',
  remoteRef = 'origin/main',
  mainWorktree = null,
  ancestry = null,
  dirtyPatch = null,
  dirtyUntrackedFiles = null,
  gitExec = defaultGitExec
} = {}) {
  const paths = gitCommonDir ? {ok: true, gitCommonDir} : resolveGitPaths(repoRoot, gitExec)
  if (!paths.ok) {
    return {
      ok: false,
      error: paths.error,
      branch_rehearsals: {},
      dirty_rehearsal: {checked: false, clean: null, reason: 'not_a_git_repo', overlapping_files: [], conflicts: []},
      hotspot_matrix: []
    }
  }

  const branchTargets = [{label: targetRef, ref: targetRef}]
  if (mainWorktree?.branch && mainWorktree.branch !== 'HEAD' && mainWorktree.branch !== targetRef) {
    branchTargets.push({label: mainWorktree.branch, ref: mainWorktree.branch})
  }
  if (remoteRef && remoteRef !== targetRef) {
    const rInfo = resolveRefInfo(repoRoot, remoteRef, gitExec)
    if (rInfo.exists) branchTargets.push({label: remoteRef, ref: remoteRef})
  }

  const branchRehearsals = {}
  for (const item of branchTargets) {
    const rInfo = resolveRefInfo(repoRoot, item.ref, gitExec)
    if (!rInfo.exists) {
      branchRehearsals[item.label] = {checked: false, clean: null, reason: 'ref_not_found', conflicts: [], messages: []}
      continue
    }
    branchRehearsals[item.label] = runZeroWriteBranchMerge({
      repoRoot,
      refA: rInfo.sha,
      refB: candidateRef,
      gitExec
    })
  }

  const candidateChanged = ancestry?.changed_files || (() => {
    const mb = gitExec(['merge-base', targetRef, candidateRef], {cwd: repoRoot})
    const base = mb.status === 0 ? mb.stdout.trim() : targetRef
    const d = gitExec(['diff', '--name-only', `${base}..${candidateRef}`], {cwd: repoRoot})
    return d.status === 0 ? d.stdout.trim().split(/\r?\n/).filter(Boolean) : []
  })()
  const candidateChangedSet = new Set(candidateChanged)

  let dirtyRehearsal
  if (typeof dirtyPatch === 'string' && dirtyPatch.trim()) {
    dirtyRehearsal = rehearsePatchViaApplyCheck({
      repoRoot,
      candidateRef,
      patchText: dirtyPatch,
      candidateChangedSet,
      gitExec
    })
    if (Array.isArray(dirtyUntrackedFiles) && dirtyUntrackedFiles.length > 0) {
      const lsRes = gitExec(['ls-tree', '-r', '--name-only', candidateRef], {cwd: repoRoot})
      const candidateTreeSet = new Set(lsRes.status === 0 ? lsRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [])
      dirtyRehearsal.untracked_checked = dirtyUntrackedFiles.length
      for (const uPath of dirtyUntrackedFiles) {
        if (candidateTreeSet.has(uPath)) {
          dirtyRehearsal.clean = false
          dirtyRehearsal.conflicts.push({
            path: uPath,
            kind: 'untracked_path_collision',
            detail: `主工作区未跟踪文件 ${uPath} 与候选分支已跟踪路径冲突`
          })
        }
      }
    }
  } else if (!mainWorktree || mainWorktree.accessible === false) {
    dirtyRehearsal = {
      checked: false,
      method: 'none',
      clean: null,
      reason: 'main_worktree_inaccessible',
      overlapping_files: [],
      tracked_checked: 0,
      untracked_checked: 0,
      conflicts: [],
      details: []
    }
  } else if (!mainWorktree.dirty) {
    dirtyRehearsal = {
      checked: true,
      method: 'three_way_merge_file',
      clean: true,
      reason: 'main_worktree_clean',
      overlapping_files: [],
      tracked_checked: 0,
      untracked_checked: 0,
      conflicts: [],
      details: []
    }
  } else {
    const mainHead = mainWorktree.head || targetRef
    const mbRes = gitExec(['merge-base', mainHead, candidateRef], {cwd: repoRoot})
    const mergeBase = mbRes.status === 0 ? mbRes.stdout.trim() : mainHead
    const candidateDiffFromBaseRes = gitExec(['diff', '--name-only', `${mergeBase}..${candidateRef}`], {cwd: repoRoot})
    const candidateDiffFromBaseSet = new Set(
      candidateDiffFromBaseRes.status === 0
        ? candidateDiffFromBaseRes.stdout.trim().split(/\r?\n/).filter(Boolean)
        : candidateChanged
    )

    const trackedDirtyFiles = mainWorktree.files.filter(f => f.kind !== 'untracked')
    const untrackedDirtyFiles = mainWorktree.untracked || []
    const overlappingFiles = []
    const conflicts = []
    const details = []

    const tmpMergeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-preflight-3way-'))
    try {
      for (const entry of trackedDirtyFiles) {
        const relPath = entry.path
        const overlaps = candidateDiffFromBaseSet.has(relPath)
        if (overlaps) overlappingFiles.push(relPath)

        const baseOid = getBlobOid(repoRoot, mergeBase, relPath, gitExec)
        const candOid = getBlobOid(repoRoot, candidateRef, relPath, gitExec)

        if (baseOid === candOid) {
          details.push({
            path: relPath,
            dirty_kind: entry.kind,
            overlaps_candidate: false,
            status: 'clean',
            note: '候选分支未改动该文件，零冲突'
          })
          continue
        }

        const absMainFile = path.join(mainWorktree.path, relPath)
        const existsInMain = fs.existsSync(absMainFile)

        if (!existsInMain || entry.kind === 'deleted') {
          conflicts.push({
            path: relPath,
            kind: 'modify_delete_conflict',
            detail: `主工作区删除了 ${relPath}，但候选分支对该文件有改动`
          })
          details.push({
            path: relPath,
            dirty_kind: entry.kind,
            overlaps_candidate: true,
            status: 'conflict',
            note: 'modify/delete 冲突'
          })
          continue
        }

        if (candOid === null) {
          conflicts.push({
            path: relPath,
            kind: 'delete_modify_conflict',
            detail: `候选分支删除了 ${relPath}，但主工作区对该文件有未提交改动`
          })
          details.push({
            path: relPath,
            dirty_kind: entry.kind,
            overlaps_candidate: true,
            status: 'conflict',
            note: 'delete/modify 冲突'
          })
          continue
        }

        const baseText = baseOid ? (readBlobContent(repoRoot, mergeBase, relPath, gitExec) ?? '') : ''
        const oursText = readBlobContent(repoRoot, candidateRef, relPath, gitExec) ?? ''
        const theirsText = fs.readFileSync(absMainFile, 'utf8')

        const baseFile = path.join(tmpMergeDir, 'base')
        const oursFile = path.join(tmpMergeDir, 'ours')
        const theirsFile = path.join(tmpMergeDir, 'theirs')
        fs.writeFileSync(baseFile, baseText, 'utf8')
        fs.writeFileSync(oursFile, oursText, 'utf8')
        fs.writeFileSync(theirsFile, theirsText, 'utf8')

        const mf = gitExec(
          ['merge-file', '-p', '-L', 'candidate', '-L', 'base', '-L', 'main-dirty', oursFile, baseFile, theirsFile],
          {cwd: tmpMergeDir}
        )
        const metrics = countDiffHunksAndOffset(baseText, oursText, theirsText)

        if (mf.status === 0) {
          details.push({
            path: relPath,
            dirty_kind: entry.kind,
            overlaps_candidate: true,
            status: 'clean',
            line_metrics: metrics,
            note: `三方自动合入干净（候选相对基线行差 ${metrics.candidate_line_delta >= 0 ? '+' : ''}${metrics.candidate_line_delta} 行）`
          })
        } else {
          const conflictHunks = mf.status > 0 ? mf.status : 1
          const conflictMarkers = mf.stdout
            .split(/\r?\n/)
            .filter(l => l.startsWith('<<<<<<<') || l.startsWith('=======') || l.startsWith('>>>>>>>'))
            .slice(0, 6)
          conflicts.push({
            path: relPath,
            kind: 'text_merge_conflict',
            conflict_hunks: conflictHunks,
            detail: `${relPath} 在候选分支与主工作区脏改动间存在 ${conflictHunks} 处文本冲突`,
            markers_preview: conflictMarkers
          })
          details.push({
            path: relPath,
            dirty_kind: entry.kind,
            overlaps_candidate: true,
            status: 'conflict',
            conflict_hunks: conflictHunks,
            line_metrics: metrics,
            note: `存在 ${conflictHunks} 处三方文本冲突`
          })
        }
      }

      if (untrackedDirtyFiles.length > 0) {
        const lsRes = gitExec(['ls-tree', '-r', '--name-only', candidateRef], {cwd: repoRoot})
        const candidateTreeSet = new Set(lsRes.status === 0 ? lsRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [])
        for (const uPath of untrackedDirtyFiles) {
          if (candidateTreeSet.has(uPath)) {
            overlappingFiles.push(uPath)
            conflicts.push({
              path: uPath,
              kind: 'untracked_path_collision',
              detail: `主工作区未跟踪文件 ${uPath} 与候选分支已跟踪路径冲突`
            })
            details.push({
              path: uPath,
              dirty_kind: 'untracked',
              overlaps_candidate: true,
              status: 'conflict',
              note: '未跟踪文件路径碰撞'
            })
          }
        }
      }
    } finally {
      fs.rmSync(tmpMergeDir, {recursive: true, force: true})
    }

    dirtyRehearsal = {
      checked: true,
      method: 'three_way_merge_file',
      clean: conflicts.length === 0,
      reason: conflicts.length === 0 ? 'clean_three_way_rehearsal' : 'conflicts_detected',
      overlapping_files: [...new Set(overlappingFiles)],
      tracked_checked: trackedDirtyFiles.length,
      untracked_checked: untrackedDirtyFiles.length,
      conflicts,
      details
    }
  }

  const dirtySet = new Set((mainWorktree?.files || []).map(f => f.path))
  const hotspotMatrix = WATCHED_HOTSPOT_FILES.map(filePath => {
    const inCandidate = candidateChangedSet.has(filePath)
    const inMainDirty = dirtySet.has(filePath)
    const detail = (dirtyRehearsal.details || []).find(d => d.path === filePath) || null
    const hasConflict = (dirtyRehearsal.conflicts || []).some(c => c.path === filePath)
    return {
      path: filePath,
      touched_by_candidate: inCandidate,
      touched_by_main_dirty: mainWorktree?.accessible ? inMainDirty : null,
      overlap: mainWorktree?.accessible ? (inCandidate && inMainDirty) : null,
      rehearsal_status: hasConflict ? 'conflict' : (detail?.status || (inCandidate ? 'candidate_only' : (inMainDirty ? 'dirty_only' : 'untouched'))),
      note: detail?.note || (inCandidate && !inMainDirty ? '仅候选分支修改，与主工作区零交集' : (!inCandidate && inMainDirty ? '仅主工作区脏改，与候选分支零交集' : '无重叠'))
    }
  })

  return {
    ok: true,
    branch_rehearsals: branchRehearsals,
    dirty_rehearsal: dirtyRehearsal,
    hotspot_matrix: hotspotMatrix
  }
}

function discoverReadOnlyHubToken({hubRoot, explicitToken = null} = {}) {
  if (explicitToken && String(explicitToken).trim()) {
    return {token: String(explicitToken).trim(), source: 'explicit_arg'}
  }
  if (process.env.HUB_TOKEN && process.env.HUB_TOKEN.trim()) {
    return {token: process.env.HUB_TOKEN.trim(), source: 'env:HUB_TOKEN'}
  }
  if (process.env.AGENT_CONSOLE_TOKEN && process.env.AGENT_CONSOLE_TOKEN.trim()) {
    return {token: process.env.AGENT_CONSOLE_TOKEN.trim(), source: 'env:AGENT_CONSOLE_TOKEN'}
  }
  if (!hubRoot) return {token: null, source: null}

  const dotAuth = readJsonReadOnly(path.join(hubRoot, 'data', 'dot-auth.json'))
  if (typeof dotAuth?.token === 'string' && dotAuth.token.trim()) {
    return {token: dotAuth.token.trim(), source: 'file:dot-auth.json'}
  }
  const cfg = readJsonReadOnly(path.join(hubRoot, 'config.json'))
  if (typeof cfg?.token === 'string' && cfg.token.trim()) {
    return {token: cfg.token.trim(), source: 'file:config.json'}
  }
  const roAuth = readJsonReadOnly(path.join(hubRoot, 'data', 'dashboard-auth.json'))
  if (typeof roAuth?.token === 'string' && roAuth.token.trim()) {
    return {token: roAuth.token.trim(), source: 'file:dashboard-auth.json'}
  }
  return {token: null, source: null}
}

async function fetchJsonReadOnly(url, {headers = {}, timeoutMs = 2500, fetchImpl = globalThis.fetch} = {}) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: {Accept: 'application/json', ...headers},
    signal: AbortSignal.timeout(timeoutMs)
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  return {ok: res.ok, status: res.status, data}
}

function countCommitsBetween(repoRoot, fromSha, toSha, gitExec = defaultGitExec) {
  if (!fromSha || !toSha) return null
  if (fromSha === toSha) return 0
  const fromInfo = resolveRefInfo(repoRoot, fromSha, gitExec)
  const toInfo = resolveRefInfo(repoRoot, toSha, gitExec)
  if (!fromInfo.exists || !toInfo.exists) return null
  const res = gitExec(['rev-list', '--count', `${fromInfo.sha}..${toInfo.sha}`], {cwd: repoRoot})
  if (res.status !== 0) return null
  return Number(res.stdout.trim())
}

export async function probeRunningHub({
  hubUrl = DEFAULT_HUB_URL,
  hubRoot = null,
  token = null,
  timeoutMs = 2500,
  skip = false,
  fetchImpl = globalThis.fetch,
  repoRoot = DEFAULT_REPO_ROOT,
  candidateSha = null,
  targetSha = null,
  gitExec = defaultGitExec
} = {}) {
  const cleanUrl = String(hubUrl || DEFAULT_HUB_URL).replace(/\/+$/, '')
  if (skip) {
    return {
      skipped: true,
      url: cleanUrl,
      reachable: null,
      error: null,
      build: null,
      health: null
    }
  }

  const tokenInfo = discoverReadOnlyHubToken({hubRoot, explicitToken: token})
  const authHeaders = tokenInfo.token ? {Authorization: `Bearer ${tokenInfo.token}`} : {}

  let meRes = null
  try {
    meRes = await fetchJsonReadOnly(`${cleanUrl}/api/console/me`, {headers: authHeaders, timeoutMs, fetchImpl})
  } catch (err) {
    return {
      skipped: false,
      url: cleanUrl,
      reachable: false,
      error: err?.cause?.code || err?.code || err?.name || err?.message || 'unreachable',
      token_source: tokenInfo.source,
      build: null,
      health: null
    }
  }

  let healthRes = null
  let healthError = null
  try {
    healthRes = await fetchJsonReadOnly(`${cleanUrl}/health`, {headers: authHeaders, timeoutMs, fetchImpl})
  } catch (err) {
    healthError = err?.cause?.code || err?.code || err?.name || err?.message || 'health_fetch_failed'
  }

  const rawBuild = (healthRes?.ok && healthRes.data?.build) || (meRes?.ok && meRes.data?.build) || null
  const runningHead = rawBuild?.head || null
  const diskHead = rawBuild?.disk_head || targetSha || null

  const commitsBehindDisk = countCommitsBetween(repoRoot, runningHead, diskHead, gitExec)
  const commitsBehindCandidate = countCommitsBetween(repoRoot, runningHead, candidateSha, gitExec)
  const buildDriftVsDisk = Boolean(runningHead && diskHead && runningHead !== diskHead)
  const buildDriftVsCandidate = Boolean(runningHead && candidateSha && !candidateSha.startsWith(runningHead) && !runningHead.startsWith(candidateSha))

  const build = rawBuild
    ? {
      pid: rawBuild.pid ?? null,
      started_at: rawBuild.started_at ?? null,
      running_head: runningHead,
      disk_head: diskHead,
      reload_needed: Boolean(rawBuild.reload_needed || buildDriftVsDisk),
      draining: Boolean(rawBuild.draining),
      commits_behind_disk: commitsBehindDisk,
      commits_behind_candidate: commitsBehindCandidate,
      restart_required_for_candidate: buildDriftVsCandidate || Boolean(rawBuild.reload_needed)
    }
    : null

  let health = null
  if (healthRes?.ok && healthRes.data && typeof healthRes.data === 'object') {
    const h = healthRes.data
    const components = h.components && typeof h.components === 'object' ? h.components : {}
    const details = h.component_details && typeof h.component_details === 'object' ? h.component_details : null
    const requiredDown = []
    const optionalDown = []
    for (const [comp, ok] of Object.entries(components)) {
      if (ok !== false) continue
      const isRequired = details && Object.hasOwn(details, comp)
        ? details[comp].optional === false
        : REQUIRED_HEALTH_COMPONENTS.has(comp)
      if (isRequired) requiredDown.push(comp)
      else optionalDown.push(comp)
    }

    const legacyHealthSchema = !details || !h.task_watchdog || !h.anomaly_digest
    health = {
      status: 'ok',
      http_status: healthRes.status,
      health_status: h.health_status || (requiredDown.length > 0 ? 'critical' : (optionalDown.length > 0 ? 'degraded' : 'ok')),
      health_summary: h.health_summary || null,
      legacy_health_schema: legacyHealthSchema,
      components,
      required_down: requiredDown,
      optional_down: optionalDown,
      degradations: Array.isArray(h.degradations) ? h.degradations : [],
      task_watchdog: h.task_watchdog || null,
      anomaly_digest_consumer: h.anomaly_digest?.consumer || null,
      dispatch_gates: {
        codex: h.codex_dispatch ?? null,
        dot: h.dot_dispatch ?? null,
        agy: h.agy_dispatch ?? null,
        grok: h.grok_dispatch ?? null
      },
      automation: h.automation || null,
      nodes: Array.isArray(h.nodes)
        ? h.nodes.map(n => ({id: n.id, online: n.online, status: n.status}))
        : []
    }
  } else if (healthRes && (healthRes.status === 401 || healthRes.status === 403)) {
    health = {
      status: 'unauthorized',
      http_status: healthRes.status,
      note: '缺少执行/只读令牌，未能读取 /health；已从 /api/console/me 读取 build 差距。请在宿主机传 --hub-token 或设置 HUB_TOKEN 复核 /health。'
    }
  } else {
    health = {
      status: 'unavailable',
      http_status: healthRes?.status ?? null,
      error: healthError || `http_${healthRes?.status ?? 'error'}`
    }
  }

  return {
    skipped: false,
    url: cleanUrl,
    reachable: true,
    error: null,
    token_source: tokenInfo.source,
    authenticated_mode: meRes?.data?.mode || null,
    build,
    health
  }
}

export function loadEffectivePolicyReadOnly(hubRoot) {
  let merged = structuredClone(defaultPolicy)
  const sources = ['code:defaultPolicy']
  if (!hubRoot) return {policy: merged, sources}

  const cfg = readJsonReadOnly(path.join(hubRoot, 'config.json'))
  if (cfg && typeof cfg === 'object') {
    if (cfg.anomalyDigest) merged = mergePolicy(merged, {anomalyDigest: cfg.anomalyDigest})
    if (cfg.jarvisMemory) merged = mergePolicy(merged, {jarvisMemory: cfg.jarvisMemory})
    if (cfg.jarvisMemoryCandidates) merged = mergePolicy(merged, {jarvisMemoryCandidates: cfg.jarvisMemoryCandidates})
    if (cfg.jarvisTelemetry) merged = mergePolicy(merged, {jarvisTelemetry: cfg.jarvisTelemetry})
    if (cfg.phase2?.anomalyDigestNotify) merged = mergePolicy(merged, {anomalyDigest: {notify: cfg.phase2.anomalyDigestNotify}})
    if (cfg.quotaPolicy) merged = mergePolicy(merged, cfg.quotaPolicy)
    sources.push('disk:config.json')
  }

  const policyOverride = readJsonReadOnly(path.join(hubRoot, 'data', 'quota-policy.json'))
  if (policyOverride && typeof policyOverride === 'object') {
    merged = mergePolicy(merged, policyOverride)
    sources.push('disk:data/quota-policy.json')
  }
  return {policy: merged, sources}
}

export function buildDefaultSwitchesCatalog(effectivePolicy = defaultPolicy, policySources = ['code:defaultPolicy']) {
  const eff = effectivePolicy || defaultPolicy
  const notifyDef = DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY
  const digestDef = DEFAULT_ANOMALY_DIGEST_POLICY
  const wdDef = DEFAULT_WATCHDOG_THRESHOLDS
  const memDef = DEFAULT_JARVIS_MEMORY_POLICY
  const telDef = DEFAULT_JARVIS_TELEMETRY_POLICY
  const candDef = DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY

  const envTelOff = ['0', 'false', 'off', 'no'].includes(String(process.env.JARVIS_TELEMETRY_ENABLED || '').trim().toLowerCase())
  const envCandOff = ['0', 'false', 'off', 'no'].includes(String(process.env.JARVIS_MEMORY_CANDIDATES_ENABLED || '').trim().toLowerCase())

  const rolloutSwitches = [
    {
      id: 'anomaly_digest_notify',
      name: '异常摘要主动通知',
      policy_path: 'anomalyDigest.notify.enabled',
      default_state: notifyDef.enabled ? 'ON' : 'OFF',
      default_value: notifyDef.enabled,
      effective_value: eff.anomalyDigest?.notify?.enabled === true,
      retention: `摘要运行历史保留最近 ${digestDef.maxRunHistory} 条；积压老化分桶 ${digestDef.backlogAging.warnSeconds / 3600}h / ${digestDef.backlogAging.escalateSeconds / 3600}h / ${digestDef.backlogAging.criticalSeconds / 86400}d（oldestLimit=${digestDef.backlogAging.oldestLimit}）`,
      limits: {
        dryRun: notifyDef.dryRun,
        intervalSeconds: notifyDef.intervalSeconds,
        minIntervalSeconds: notifyDef.minIntervalSeconds,
        maxPerHour: notifyDef.maxPerHour,
        maxPerDay: notifyDef.maxPerDay,
        retryBackoffSeconds: notifyDef.retryBackoffSeconds,
        maxItemsPerSection: notifyDef.maxItemsPerSection
      },
      impact: '默认关闭（零外部推送、零打扰）；仅开放只读 /health 与 /api/anomalies/digest 预览。开启 dryRun 仅记演练不外发；开启 live 后仅在出现 new/worsened/recovered 变化时合并发送，受每小时 6 条 / 每日 24 条 / 最小间隔 600s 防轰炸保护。',
      env_override: null,
      toggle_hint: 'POST /api/policy {"patch":{"anomalyDigest":{"notify":{"enabled":false}}}}'
    },
    {
      id: 'jarvis_memory_injection',
      name: 'Jarvis 统一记忆上下文注入',
      policy_path: 'jarvisMemory.injectionEnabled',
      default_state: memDef.injectionEnabled ? 'ON' : 'OFF',
      default_value: memDef.injectionEnabled,
      effective_value: eff.jarvisMemory?.injectionEnabled !== false,
      retention: '默认永久（仅接受显式写入，绝不自动吸纳聊天记录）；单条支持可选 expires_at 到期自动排除与清理；删除为物理 DELETE + 只增无明文审计',
      limits: {
        maxInjectBytes: memDef.maxInjectBytes,
        maxInjectItems: memDef.maxInjectItems,
        maxSingleMemoryBytes: memDef.maxSingleMemoryBytes,
        defaultScopes: [...memDef.defaultScopes],
        includeStandingPreferences: memDef.includeStandingPreferences
      },
      impact: '默认开启；但记忆库为空时零注入，仅在本人显式写入或确认候选入库后，按 scope 严格隔离并在 2048 B / 8 条硬预算内注入上下文；内置密钥扫描拒收。',
      env_override: null,
      toggle_hint: 'POST /api/policy {"patch":{"jarvisMemory":{"injectionEnabled":false}}}'
    },
    {
      id: 'jarvis_telemetry',
      name: 'Jarvis 本地脱敏回合遥测',
      policy_path: 'jarvisTelemetry.enabled',
      default_state: telDef.enabled ? 'ON' : 'OFF',
      default_value: telDef.enabled,
      effective_value: !envTelOff && eff.jarvisTelemetry?.enabled !== false,
      retention: `保留 ${telDef.retentionDays} 天（可配 1–365 天），每写 ${telDef.pruneIntervalWrites} 次自动触发过期与超限清理`,
      limits: {
        retentionDays: telDef.retentionDays,
        maxRows: telDef.maxRows,
        secretPolicy: telDef.secretPolicy,
        pruneIntervalWrites: telDef.pruneIntervalWrites
      },
      impact: '默认开启；仅写本地 SQLite jarvis_turn_telemetry（零外部网络、零对话/回复明文列、命中敏感模式直接 reject 拒写），记录路由/延迟/token/成败元数据；异常隔离绝不影响主回合执行。',
      env_override: 'JARVIS_TELEMETRY_ENABLED=0',
      toggle_hint: 'POST /api/policy {"patch":{"jarvisTelemetry":{"enabled":false}}}'
    },
    {
      id: 'jarvis_memory_candidates',
      name: 'Jarvis 候选记忆确认队列',
      policy_path: 'jarvisMemoryCandidates.enabled',
      default_state: candDef.enabled ? 'ON' : 'OFF',
      default_value: candDef.enabled,
      effective_value: !envCandOff && eff.jarvisMemoryCandidates?.enabled !== false,
      retention: `队列默认保留 ${candDef.retentionDays} 天（硬上限 30 天），拒绝或过期均物理 DELETE 零残留`,
      limits: {
        retentionDays: candDef.retentionDays,
        maxPending: candDef.maxPending,
        maxPendingPerScope: candDef.maxPendingPerScope,
        duplicateThreshold: candDef.duplicateThreshold,
        conflictThreshold: candDef.conflictThreshold
      },
      impact: '默认开启；仅接受显式 API 提议（零自动采集），未确认前零召回/零注入，仅执行令牌+同源可确认转正或拒绝，同 scope 重复/冲突只提示不覆盖，密钥直接拒收。关断后提议返回 403 且零写入。',
      env_override: 'JARVIS_MEMORY_CANDIDATES_ENABLED=0',
      toggle_hint: 'POST /api/policy {"patch":{"jarvisMemoryCandidates":{"enabled":false}}}'
    },
    {
      id: 'task_watchdog',
      name: '卡死任务只读看门狗',
      policy_path: 'watchdog.*',
      default_state: 'ON (read-only)',
      default_value: true,
      effective_value: true,
      retention: '无额外持久化表，纯实时只读计算 + 可选显式 /heartbeat 续命时间戳',
      limits: {
        runningStaleSeconds: wdDef.runningStaleSeconds,
        reservedStaleSeconds: wdDef.reservedStaleSeconds,
        asyncRunningStaleSeconds: wdDef.asyncRunningStaleSeconds,
        orphanRunningStaleSeconds: wdDef.orphanRunningStaleSeconds,
        assignedStaleSeconds: wdDef.assignedStaleSeconds,
        heartbeatGraceSeconds: wdDef.heartbeatGraceSeconds
      },
      impact: '默认常开且严格只读：仅在 /health 与 /tasks?stalled=1 暴露疑似卡死/停滞状态，绝不自动删单、改态或重跑有副作用任务。',
      env_override: null,
      toggle_hint: '阈值可通过 POST /api/policy {"patch":{"watchdog":{"runningStaleSeconds":...}}} 调整'
    }
  ]

  const existingCoreGuards = [
    {
      id: 'automation_master',
      policy_path: 'automation',
      default_value: defaultPolicy.automation,
      effective_value: eff.automation || defaultPolicy.automation,
      impact: '既有三路自动化总闸（dispatch/autoApprove/autoPublish），本轮未改动其默认值'
    },
    {
      id: 'auto_release_on_approve',
      policy_path: 'autoReleaseOnApprove',
      default_value: defaultPolicy.autoReleaseOnApprove,
      effective_value: eff.autoReleaseOnApprove ?? defaultPolicy.autoReleaseOnApprove,
      impact: '既有验收后自动落仓编译开关，本轮未改动其默认值'
    },
    {
      id: 'auto_sweep',
      policy_path: 'autoSweep.enabled',
      default_value: defaultPolicy.autoSweep.enabled,
      effective_value: eff.autoSweep?.enabled === true,
      impact: '既有自动巡检派单开关（默认关，仅出建议卡片）'
    },
    {
      id: 'reconcile_remote_usage',
      policy_path: 'reconcileRemoteUsage',
      default_value: defaultPolicy.reconcileRemoteUsage,
      effective_value: eff.reconcileRemoteUsage === true,
      impact: '既有会员即时结算模式（默认关，避免停在待对账）'
    }
  ]

  return {
    policy_sources: policySources,
    rollout_switches: rolloutSwitches,
    existing_core_guards: existingCoreGuards
  }
}

function buildMinimalDecisions({ancestry, mainWorktree, runningHub, defaultSwitches}) {
  const dirtyNote = mainWorktree?.dirty
    ? `前置动作：主工作区当前在 ${mainWorktree.branch || '未知分支'} 有 ${mainWorktree.dirty_count} 项未提交改动（含多主题 v2–v4），须先在主题分支独立提交或 stash，再切回 ${ancestry?.target?.ref || 'main'} 执行快进合并。`
    : (mainWorktree?.accessible === false
      ? `前置动作：当前为隔离只读检查未能直读主工作区，合并前请先在宿主机复跑本检查器确认主工作区干净。`
      : `主工作区干净，可直接快进合并。`)

  const runningHead = runningHub?.build?.running_head || '未知（Hub 离线或未探活）'
  const candShort = ancestry?.candidate?.short_sha || 'HEAD'

  const swMap = Object.fromEntries((defaultSwitches?.rollout_switches || []).map(s => [s.id, s]))

  return [
    {
      id: 'merge_to_main',
      question: `是否将候选提交 ${candShort}（领先 ${ancestry?.target?.ref || 'main'} ${ancestry?.ahead_count ?? '?'} 个提交）快进合并到 ${ancestry?.target?.ref || 'main'}？`,
      recommended: ancestry?.fast_forward_possible ? '是（快进合并，先保护主工作区未提交改动）' : '否（须先解决非快进/冲突阻断项）',
      note: dirtyNote,
      options: ['合并（先 checkpoint 主题分支再 --ff-only）', '暂不合并（留在任务分支）']
    },
    {
      id: 'push_private_origin',
      question: '合并到本地 main 后，是否推送私有开发仓 origin/main？（不触碰开源镜像 ../agent-console-oss）',
      recommended: '是（常规 git push origin main，不推 OSS）',
      note: '仅同步私有开发仓；开源生产仓仍按既有门禁单独 release:promote-oss。',
      options: ['推送私有 origin/main', '仅保留本地 main 暂不推送']
    },
    {
      id: 'restart_hub',
      question: `是否平滑排空重启运行中 Hub（当前运行 ${runningHead} → 目标 ${candShort}）以激活全部新能力？`,
      recommended: '是（drain_restart，绝不杀 pty-daemon 存活终端）',
      note: '涉及 hub/src/*.mjs 后端改动，重启前广播 WS 1012 且新 Hub <1s 无损接管终端；不重启则看门狗/摘要/记忆/遥测/候选队列均不生效。',
      options: ['平滑重启 Hub（drain_restart）', '暂不重启（保持旧运行态）']
    },
    {
      id: 'enable_anomaly_notify',
      question: '上线后是否开启异常摘要主动通知（anomalyDigest.notify.enabled）？',
      recommended: '先保持默认关闭（OFF），验证稳定后先开 dryRun 观察 2–3 个周期再开 live',
      note: `默认状态=${swMap.anomaly_digest_notify?.default_state || 'OFF'}，防轰炸上限：最小间隔 600s / 每小时 6 条 / 每日 24 条。`,
      options: ['保持默认关（仅只读预览）', '先开 dryRun（enabled=true, dryRun=true）', '直接开启 live 推送']
    },
    {
      id: 'accept_default_switches',
      question: '是否接受其余默认开启的新能力及其保留期/上限？（记忆注入 ON 2KB/8条 · 本地遥测 ON 30天/5000行 · 候选队列 ON 7天/100条 · 看门狗 ON 只读）',
      recommended: '是（全部为本地/显式/零外发/可秒关安全默认态）',
      note: '若需关闭任意一项，可在重启前写入 config.json / 环境变量或重启后立即调用 POST /api/policy 秒级关断。',
      options: ['全部接受默认态', '接受部分（指定需先关闭的开关）']
    }
  ]
}

export async function evaluateReleasePreflight({
  repoRoot = DEFAULT_REPO_ROOT,
  targetRef = 'main',
  candidateRef = 'HEAD',
  remoteRef = 'origin/main',
  mainWorktreePath = null,
  hubUrl = DEFAULT_HUB_URL,
  hubRoot = null,
  hubToken = null,
  skipHub = false,
  hubTimeoutMs = 2500,
  dirtyPatch = null,
  dirtyUntrackedFiles = null,
  gitExec = defaultGitExec,
  fetchImpl = globalThis.fetch
} = {}) {
  const checkedAt = new Date().toISOString()
  const gitPaths = resolveGitPaths(repoRoot, gitExec)
  if (!gitPaths.ok) {
    return {
      schema_version: RELEASE_PREFLIGHT_SCHEMA_VERSION,
      checked_at: checkedAt,
      dry_run: true,
      side_effects: 'none',
      writes_performed: 0,
      decision: 'NO_GO',
      blockers: [{code: 'not_a_git_repo', severity: 'blocker', message: gitPaths.error}],
      warnings: [],
      error: gitPaths.error
    }
  }

  const ancestry = checkGitAncestry({
    repoRoot: gitPaths.toplevel,
    targetRef,
    candidateRef,
    remoteRef,
    gitExec
  })

  const mainWorktree = inspectMainWorktree({
    repoRoot: gitPaths.toplevel,
    mainWorktreePath,
    targetRef,
    gitExec
  })

  const conflicts = rehearseConflicts({
    repoRoot: gitPaths.toplevel,
    gitCommonDir: gitPaths.gitCommonDir,
    targetRef,
    candidateRef: ancestry.candidate?.sha || candidateRef,
    remoteRef,
    mainWorktree,
    ancestry,
    dirtyPatch,
    dirtyUntrackedFiles,
    gitExec
  })

  const resolvedHubRoot = hubRoot || (
    mainWorktree.accessible && fs.existsSync(path.join(mainWorktree.path, 'hub'))
      ? path.join(mainWorktree.path, 'hub')
      : path.join(gitPaths.toplevel, 'hub')
  )

  const runningHub = await probeRunningHub({
    hubUrl,
    hubRoot: resolvedHubRoot,
    token: hubToken,
    timeoutMs: hubTimeoutMs,
    skip: skipHub,
    fetchImpl,
    repoRoot: gitPaths.toplevel,
    candidateSha: ancestry.candidate?.sha || null,
    targetSha: ancestry.target?.sha || null,
    gitExec
  })

  const {policy: effectivePolicy, sources: policySources} = loadEffectivePolicyReadOnly(resolvedHubRoot)
  const defaultSwitches = buildDefaultSwitchesCatalog(effectivePolicy, policySources)

  const blockers = []
  const warnings = []

  if (!ancestry.target?.exists) {
    blockers.push({
      code: 'target_ref_missing',
      severity: 'blocker',
      message: `目标分支/引用不存在：${targetRef}`
    })
  }
  if (!ancestry.candidate?.exists) {
    blockers.push({
      code: 'candidate_ref_missing',
      severity: 'blocker',
      message: `候选分支/引用不存在：${candidateRef}`
    })
  }

  if (ancestry.ok && !ancestry.fast_forward_possible) {
    blockers.push({
      code: 'not_fast_forward',
      severity: 'blocker',
      message: `候选 ${ancestry.candidate.short_sha} 无法对 ${targetRef} (${ancestry.target.short_sha}) 快进合并（落后 ${ancestry.behind_count} 个提交，领先 ${ancestry.ahead_count} 个提交），须先 rebase 或合入基线`,
      behind_count: ancestry.behind_count,
      ahead_count: ancestry.ahead_count
    })
  } else if (ancestry.ok && ancestry.already_merged) {
    warnings.push({
      code: 'already_merged',
      severity: 'warning',
      message: `候选 ${ancestry.candidate.short_sha} 已完全包含于 ${targetRef}（领先 0 个提交）`
    })
  }

  if (ancestry.ok && ancestry.fast_forward_possible && !ancestry.linear_history) {
    warnings.push({
      code: 'non_linear_history',
      severity: 'warning',
      message: `提交栈包含 ${ancestry.merge_commit_count} 个合并提交（非严格线性提交链）`
    })
  }

  for (const [label, res] of Object.entries(conflicts.branch_rehearsals || {})) {
    if (res.checked && res.clean === false) {
      blockers.push({
        code: 'branch_merge_conflict',
        severity: 'blocker',
        branch: label,
        conflicts: res.conflicts,
        message: `与分支 ${label} 的只读三方合并预演存在 ${res.conflicts.length} 个冲突文件：${res.conflicts.join(', ')}`
      })
    }
  }

  if (conflicts.dirty_rehearsal?.checked && conflicts.dirty_rehearsal.clean === false) {
    blockers.push({
      code: 'dirty_merge_conflict',
      severity: 'blocker',
      conflicts: conflicts.dirty_rehearsal.conflicts,
      message: `候选改动与主工作区未提交改动存在 ${conflicts.dirty_rehearsal.conflicts.length} 处冲突：${conflicts.dirty_rehearsal.conflicts.map(c => c.path).join(', ')}`
    })
  }

  if (mainWorktree.accessible === false) {
    warnings.push({
      code: 'main_worktree_inaccessible',
      severity: 'warning',
      message: `当前环境无法直接读取主工作区 ${mainWorktree.path}（${mainWorktree.access_error}），请在宿主机复跑本检查器以实时校验主工作区脏改动`
    })
  } else {
    if (mainWorktree.dirty) {
      warnings.push({
        code: 'main_worktree_dirty',
        severity: 'warning',
        dirty_count: mainWorktree.dirty_count,
        branch: mainWorktree.branch,
        message: `主工作区（${mainWorktree.branch || 'detached'}）存在 ${mainWorktree.dirty_count} 项未提交改动（${mainWorktree.tracked_count} 跟踪修改 + ${mainWorktree.untracked_count} 未跟踪新增），直接合入会触发 land_repo_dirty，须先在原分支提交或 stash`
      })
    }
    if (mainWorktree.branch && mainWorktree.branch !== targetRef) {
      warnings.push({
        code: 'main_worktree_wrong_branch',
        severity: 'warning',
        current_branch: mainWorktree.branch,
        target_branch: targetRef,
        message: `主工作区当前停留在分支 ${mainWorktree.branch} 而非 ${targetRef}，合入前须先切换回干净的 ${targetRef}`
      })
    }
  }

  if (!runningHub.skipped) {
    if (!runningHub.reachable) {
      warnings.push({
        code: 'hub_unreachable',
        severity: 'warning',
        message: `运行中 Hub（${runningHub.url}）当前不可达（${runningHub.error}），未能核验运行 build 与 /health`
      })
    } else {
      if (runningHub.build?.draining) {
        blockers.push({
          code: 'hub_draining',
          severity: 'blocker',
          message: '运行中 Hub 当前正处于 draining 排空重启中，请等待重启完成后再复检'
        })
      }
      if (runningHub.build?.restart_required_for_candidate || runningHub.build?.reload_needed) {
        const behindDisk = runningHub.build?.commits_behind_disk
        const behindCand = runningHub.build?.commits_behind_candidate
        warnings.push({
          code: 'hub_build_drift',
          severity: 'warning',
          running_head: runningHub.build.running_head,
          disk_head: runningHub.build.disk_head,
          candidate_head: ancestry.candidate?.short_sha || null,
          commits_behind_disk: behindDisk,
          commits_behind_candidate: behindCand,
          message: `运行中 Hub build（${runningHub.build.running_head || '?'}）落后磁盘 HEAD（${runningHub.build.disk_head || '?'}${behindDisk != null ? `，差 ${behindDisk} 提交` : ''}）与候选 HEAD（${ancestry.candidate?.short_sha || '?'}${behindCand != null ? `，差 ${behindCand} 提交` : ''}），合并后须执行 drain_restart 生效`
        })
      }
      if (runningHub.health?.status === 'unauthorized') {
        warnings.push({
          code: 'hub_health_unauthorized',
          severity: 'warning',
          message: 'GET /health 返回 401（缺少只读/执行令牌），未能核验关键组件；请设置 HUB_TOKEN 或传 --hub-token 复核'
        })
      } else if (runningHub.health?.status === 'ok') {
        if (runningHub.health.required_down.length > 0) {
          blockers.push({
            code: 'hub_critical_component_down',
            severity: 'blocker',
            components: runningHub.health.required_down,
            message: `运行中 Hub 核心组件异常：${runningHub.health.required_down.join(', ')}`
          })
        }
        if (runningHub.health.optional_down.length > 0) {
          warnings.push({
            code: 'hub_optional_components_degraded',
            severity: 'warning',
            components: runningHub.health.optional_down,
            message: `运行中 Hub 可选组件离线已降级（非阻断）：${runningHub.health.optional_down.join(', ')}`
          })
        }
      }
    }
  }

  const decision = blockers.length > 0
    ? 'NO_GO'
    : (warnings.length > 0 ? 'CONDITIONAL_GO' : 'GO')

  const minimalDecisions = buildMinimalDecisions({
    ancestry,
    mainWorktree,
    runningHub,
    defaultSwitches
  })

  return {
    schema_version: RELEASE_PREFLIGHT_SCHEMA_VERSION,
    checked_at: checkedAt,
    dry_run: true,
    side_effects: 'none',
    writes_performed: 0,
    decision,
    summary: {
      blockers_count: blockers.length,
      warnings_count: warnings.length,
      fast_forward_possible: ancestry.fast_forward_possible,
      main_worktree_dirty: mainWorktree.dirty,
      conflict_free: Boolean(
        Object.values(conflicts.branch_rehearsals || {}).every(r => !r.checked || r.clean !== false) &&
        (!conflicts.dirty_rehearsal?.checked || conflicts.dirty_rehearsal.clean !== false)
      ),
      hub_reachable: runningHub.reachable,
      restart_required: Boolean(runningHub.build?.restart_required_for_candidate || ancestry.ahead_count > 0)
    },
    blockers,
    warnings,
    ancestry,
    main_worktree: mainWorktree,
    conflicts,
    running_hub: runningHub,
    default_switches: defaultSwitches,
    minimal_decisions: minimalDecisions
  }
}

export function formatReleasePreflightReport(report) {
  const lines = []
  const badge = report.decision === 'GO'
    ? 'GO (可直接推进)'
    : (report.decision === 'CONDITIONAL_GO' ? 'CONDITIONAL_GO (无代码冲突，须先完成前置动作再合并)' : 'NO_GO (存在阻断项，禁止合并)')

  lines.push('====================================================================')
  lines.push(`Jarvis 上线前一键 Dry-Run 发布检查 | 结论: ${badge}`)
  lines.push(`模式: dry_run=${report.dry_run} | side_effects=${report.side_effects} | writes=${report.writes_performed} | ts=${report.checked_at}`)
  lines.push('====================================================================')

  if (report.blockers?.length) {
    lines.push('\n[阻断项 Blockers — 必须先解决]')
    for (const b of report.blockers) {
      lines.push(`  [X] (${b.code}) ${b.message}`)
    }
  }
  if (report.warnings?.length) {
    lines.push('\n[前置动作与提示 Warnings]')
    for (const w of report.warnings) {
      lines.push(`  [!] (${w.code}) ${w.message}`)
    }
  }

  const anc = report.ancestry
  if (anc) {
    lines.push('\n1. Git 祖先与快进关系')
    lines.push(`  - 目标分支: ${anc.target?.ref} (${anc.target?.short_sha || 'missing'})`)
    lines.push(`  - 候选提交: ${anc.candidate?.branch || anc.candidate?.ref} (${anc.candidate?.short_sha || 'missing'})`)
    lines.push(`  - 快进关系: fast_forward=${anc.fast_forward_possible} | linear=${anc.linear_history} | ahead=${anc.ahead_count} | behind=${anc.behind_count} | merge_base=${anc.merge_base_short || '-'}`)
    if (anc.remote_sync) {
      lines.push(`  - 远端对照: ${anc.remote_sync.ref} (${anc.remote_sync.short_sha}) | target ahead=${anc.remote_sync.target_ahead_of_remote}, behind=${anc.remote_sync.target_behind_remote}`)
    }
    if (anc.commits?.length) {
      lines.push(`  - 待合入提交 (${anc.commits.length} 条):`)
      for (const c of anc.commits.slice(0, 12)) {
        lines.push(`      * ${c.short_sha} ${c.subject}`)
      }
      if (anc.commits.length > 12) lines.push(`      ... 其余 ${anc.commits.length - 12} 条省略`)
    }
  }

  const mw = report.main_worktree
  if (mw) {
    lines.push('\n2. 主工作区脏改动清单（只读检查，零触碰）')
    lines.push(`  - 路径: ${mw.path}`)
    lines.push(`  - 当前分支: ${mw.branch || 'unknown'} (${mw.head_short || '-'}) | 在目标分支=${mw.on_target_branch}`)
    if (!mw.accessible) {
      lines.push(`  - 状态: 当前环境不可直读 (${mw.access_error})`)
    } else if (!mw.dirty) {
      lines.push('  - 状态: 干净 (0 项未提交改动)')
    } else {
      lines.push(`  - 状态: 脏工作区 (共 ${mw.dirty_count} 项: ${mw.tracked_count} 跟踪修改 + ${mw.untracked_count} 未跟踪新增)`)
      for (const f of mw.files.slice(0, 25)) {
        lines.push(`      ${f.code} ${f.path}`)
      }
      if (mw.files.length > 25) lines.push(`      ... 其余 ${mw.files.length - 25} 项省略`)
    }
  }

  const conf = report.conflicts
  if (conf?.ok) {
    lines.push('\n3. 只读冲突预演（merge-tree / 3-way merge-file）')
    for (const [label, r] of Object.entries(conf.branch_rehearsals || {})) {
      const status = !r.checked ? `SKIP(${r.reason})` : (r.clean ? 'CLEAN (0 冲突)' : `CONFLICT (${r.conflicts.join(', ')})`)
      lines.push(`  - 分支合入预演 [${label} <- candidate]: ${status}`)
    }
    const dr = conf.dirty_rehearsal
    if (dr) {
      const dStatus = !dr.checked
        ? `UNCHECKED (${dr.reason})`
        : (dr.clean ? `CLEAN (重叠 ${dr.overlapping_files.length} 个文件，0 冲突)` : `CONFLICT (${dr.conflicts.length} 处冲突)`)
      lines.push(`  - 主工作区脏改动三方预演 (${dr.method}): ${dStatus}`)
      for (const d of dr.details || []) {
        if (d.overlaps_candidate || d.status === 'conflict') {
          lines.push(`      * ${d.path}: [${d.status}] ${d.note || ''}`)
        }
      }
      for (const c of dr.conflicts || []) {
        lines.push(`      ! CONFLICT ${c.path} (${c.kind}): ${c.detail}`)
      }
    }
    if (conf.hotspot_matrix?.length) {
      lines.push('  - 关键焦点文件重叠矩阵:')
      for (const h of conf.hotspot_matrix) {
        lines.push(`      * ${h.path}: candidate=${h.touched_by_candidate} | main_dirty=${h.touched_by_main_dirty} | status=${h.rehearsal_status}`)
      }
    }
  }

  const hub = report.running_hub
  if (hub) {
    lines.push('\n4. 运行中 Hub Build 差距与 /health 关键组件')
    if (hub.skipped) {
      lines.push(`  - 已跳过 (--skip-hub) | 目标地址: ${hub.url}`)
    } else if (!hub.reachable) {
      lines.push(`  - 不可达: ${hub.url} (${hub.error})`)
    } else {
      if (hub.build) {
        lines.push(`  - 运行 Build: ${hub.build.running_head || '?'} (pid=${hub.build.pid ?? '?'}, reload_needed=${hub.build.reload_needed}, draining=${hub.build.draining})`)
        lines.push(`  - 磁盘 HEAD:  ${hub.build.disk_head || '?'} (落后磁盘 ${hub.build.commits_behind_disk ?? '?'} 提交；落后候选 ${hub.build.commits_behind_candidate ?? '?'} 提交)`)
      }
      if (hub.health?.status === 'ok') {
        lines.push(`  - /health 状态: ${hub.health.health_status} | legacy_schema=${hub.health.legacy_health_schema}`)
        if (hub.health.health_summary) lines.push(`  - /health 摘要: ${hub.health.health_summary}`)
        const compList = Object.entries(hub.health.components || {}).map(([k, v]) => `${k}=${v ? 'ok' : 'down'}`).join(', ')
        lines.push(`  - 关键组件: ${compList || '(none)'}`)
        if (hub.health.required_down.length > 0) {
          lines.push(`  - 核心异常组件: ${hub.health.required_down.join(', ')}`)
        }
        if (hub.health.optional_down.length > 0) {
          lines.push(`  - 可选降级组件: ${hub.health.optional_down.join(', ')}`)
        }
        if (hub.health.legacy_health_schema) {
          lines.push('  - 提示: 运行中 Hub 为旧版本构建，重启后将激活 component_details / task_watchdog / anomaly_digest 字段')
        }
      } else {
        lines.push(`  - /health 检查: ${hub.health?.status || 'unavailable'} (${hub.health?.note || hub.health?.error || ''})`)
      }
    }
  }

  const sw = report.default_switches
  if (sw?.rollout_switches?.length) {
    lines.push('\n5. 全部默认开关清单与每项影响（保留期 / 上限）')
    for (const item of sw.rollout_switches) {
      lines.push(`  - ${item.name} [${item.default_state}] (${item.policy_path})`)
      lines.push(`      保留期: ${item.retention}`)
      lines.push(`      上限:   ${JSON.stringify(item.limits)}`)
      lines.push(`      影响:   ${item.impact}`)
      lines.push(`      关断:   ${item.env_override ? `${item.env_override} 或 ` : ''}${item.toggle_hint}`)
    }
  }

  if (report.minimal_decisions?.length) {
    lines.push('\n6. 上线前最小拍板决策项（仅需逐项确认）')
    report.minimal_decisions.forEach((d, idx) => {
      lines.push(`  ${idx + 1}) ${d.question}`)
      lines.push(`     建议: ${d.recommended}`)
      lines.push(`     说明: ${d.note}`)
    })
  }

  lines.push('\n====================================================================')
  return lines.join('\n')
}
