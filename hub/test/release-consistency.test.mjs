import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {computeOssPromotionStatus, runFullReleaseSync, verifyReleaseConsistency} from '../scripts/release-sync.mjs'
import {installOssReadonlyHook} from '../scripts/oss-sync.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

test('Release consistency gate: all 8 version & contract files stay 100% in lockstep', () => {
  const res = verifyReleaseConsistency({repoRoot, checkWorktreeAudit: false})
  assert.equal(
    res.ok,
    true,
    `Version/contract mismatch detected — update all listed files together:\n${JSON.stringify(res.mismatches, null, 2)}`
  )
})

test('Release consistency gate catches forgotten README/TASK_LIFECYCLE/Android version bumps', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-consistency-'))
  try {
    for (const rel of [
      'hub/package.json',
      'win-worker/package.json',
      'win-worker/src/config.mjs',
      'hub/src/nodes.mjs',
      'hub/src/mcp-server.mjs',
      'android/app/build.gradle.kts',
      'README.md',
      'TASK_LIFECYCLE.md'
    ]) {
      const dst = path.join(tmp, rel)
      fs.mkdirSync(path.dirname(dst), {recursive: true})
      fs.copyFileSync(path.join(repoRoot, rel), dst)
    }

    // Simulate an agent bumping hub/package.json to 9.9.9 while forgetting other files
    const pkgPath = path.join(tmp, 'hub/package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    pkg.version = '9.9.9'
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

    const broken = verifyReleaseConsistency({repoRoot: tmp, checkWorktreeAudit: false})
    assert.equal(broken.ok, false)
    assert.ok(broken.mismatches.length >= 6, 'Must report every lagging version file')
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('OSS mirror read-only pre-commit hook blocks accidental manual commits while allowing oss-sync', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-hook-guard-'))
  try {
    execFileSync('git', ['init', '-b', 'main'], {cwd: tmp})
    execFileSync('git', ['config', 'user.name', 'Test'], {cwd: tmp})
    execFileSync('git', ['config', 'user.email', 'test@example.local'], {cwd: tmp})
    installOssReadonlyHook(tmp)

    fs.writeFileSync(path.join(tmp, 'README.md'), 'accidental manual edit\n')
    execFileSync('git', ['add', 'README.md'], {cwd: tmp})

    // 1. Accidental commit without AGENT_CONSOLE_OSS_SYNC=1 MUST be rejected by pre-commit hook!
    const blocked = spawnSync('git', ['commit', '-m', 'manual edit'], {
      cwd: tmp,
      encoding: 'utf8',
      env: {...process.env, AGENT_CONSOLE_OSS_SYNC: '0'}
    })
    assert.notEqual(blocked.status, 0, 'Manual commit inside OSS mirror must be blocked')
    assert.match(`${blocked.stdout}\n${blocked.stderr}`, /BLOCKED/)

    // 2. Official sync commit with AGENT_CONSOLE_OSS_SYNC=1 MUST succeed!
    const allowed = spawnSync('git', ['commit', '-m', 'chore(oss): official sync'], {
      cwd: tmp,
      encoding: 'utf8',
      env: {...process.env, AGENT_CONSOLE_OSS_SYNC: '1'}
    })
    assert.equal(allowed.status, 0, allowed.stderr)
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Dev vs OSS Production cadence gate: release:sync defers OSS by default and enforces cadence on promote', async () => {
  const tmpOss = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-cadence-test-'))
  try {
    fs.mkdirSync(path.join(tmpOss, 'hub'), {recursive: true})
    const devVer = JSON.parse(fs.readFileSync(path.join(repoRoot, 'hub/package.json'), 'utf8')).version
    const [maj, min, pat] = devVer.split('.').map(Number)

    // Case 1: OSS is only 1 patch behind -> cadenceMet is false when cadenceVersions=3
    const laggingBy1 = `${maj}.${min}.${Math.max(0, pat - 1)}`
    fs.writeFileSync(path.join(tmpOss, 'hub/package.json'), JSON.stringify({version: laggingBy1}))
    const st1 = computeOssPromotionStatus({repoRoot, ossTargetRoot: tmpOss, cadenceVersions: 3})
    if (pat >= 1) {
      assert.equal(st1.versionsAhead, 1)
      assert.equal(st1.cadenceMet, false)
      await assert.rejects(
        () => runFullReleaseSync({
          repoRoot,
          ossTargetRoot: tmpOss,
          promoteOss: true,
          forceCadence: false,
          skipPreflightTests: true,
          buildAndroidApk: false,
          pushDev: false,
          pushOss: false,
          reloadHub: false
        }),
        /未满稳定晋级步长/
      )
    }

    // Case 2: OSS is 3 patches behind -> cadenceMet is true
    const laggingBy3 = pat >= 3 ? `${maj}.${min}.${pat - 3}` : `${maj}.${Math.max(0, min - 1)}.0`
    fs.writeFileSync(path.join(tmpOss, 'hub/package.json'), JSON.stringify({version: laggingBy3}))
    const st3 = computeOssPromotionStatus({repoRoot, ossTargetRoot: tmpOss, cadenceVersions: 3})
    assert.equal(st3.cadenceMet, true)
  } finally {
    fs.rmSync(tmpOss, {recursive: true, force: true})
  }
})
