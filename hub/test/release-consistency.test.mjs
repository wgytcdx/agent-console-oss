import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {computeOssPromotionStatus, runFullReleaseSync, verifyReleaseConsistency} from '../scripts/release-sync.mjs'
import {installOssReadonlyHook, isOssIgnored, loadOssIgnoreSet} from '../scripts/oss-sync.mjs'
import {
  detectProjectReleaseKind,
  runProjectBuildAndPackage,
  runWorktreeTestGate,
  runWorktreeTestGateAsync
} from '../src/self-iterate.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

test('Release consistency gate: all 8 version & contract files stay 100% in lockstep', () => {
  const res = verifyReleaseConsistency({repoRoot, checkWorktreeAudit: false})
  assert.equal(
    res.ok,
    true,
    `Version/contract mismatch detected — update all listed files together:\n${JSON.stringify(res.mismatches, null, 2)}`
  )
  assert.equal('macosBuildNumber' in res, false, 'Decoupled macOS build number must not be part of lockstep output')
})

test('Release consistency gate catches forgotten README/TASK_LIFECYCLE/Android version bumps (8-point lockstep, decoupled from macos/)', () => {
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

    // 1. All 8 lockstep files pass without macos/Resources/Info.plist present
    const aligned = verifyReleaseConsistency({repoRoot: tmp, checkWorktreeAudit: false})
    assert.equal(aligned.ok, true)

    // 2. Divergent macos/Resources/Info.plist must NOT fail the 8-point release lockstep
    const macPlistDst = path.join(tmp, 'macos/Resources/Info.plist')
    fs.mkdirSync(path.dirname(macPlistDst), {recursive: true})
    fs.writeFileSync(
      macPlistDst,
      '<plist><dict><key>CFBundleShortVersionString</key><string>0.0.1</string><key>CFBundleVersion</key><string>9999</string></dict></plist>'
    )
    const alignedWithDivergentMac = verifyReleaseConsistency({repoRoot: tmp, checkWorktreeAudit: false})
    assert.equal(alignedWithDivergentMac.ok, true)

    // 3. Simulate an agent bumping hub/package.json to 9.9.9 while forgetting the other 7 lockstep files
    const pkgPath = path.join(tmp, 'hub/package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    pkg.version = '9.9.9'
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2))

    const broken = verifyReleaseConsistency({repoRoot: tmp, checkWorktreeAudit: false})
    assert.equal(broken.ok, false)
    assert.equal(broken.mismatches.length, 8, 'Must report every lagging lockstep check across the other 7 files')
    assert.equal(
      broken.mismatches.some(m => String(m.file || '').includes('macos/')),
      false,
      'Must never report macos/Resources/Info.plist mismatches'
    )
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

test('macOS decoupling: .ossignore excludes macos/, agent_console skips macos/ build & tests, generic macos_app_script remains intact', async () => {
  const ossIgnoreFile = path.join(repoRoot, '.ossignore')
  if (fs.existsSync(ossIgnoreFile)) {
    const ignoreSet = loadOssIgnoreSet(repoRoot)
    assert.equal(isOssIgnored('macos/Package.swift', ignoreSet), true)
    assert.equal(isOssIgnored('macos/Resources/Info.plist', ignoreSet), true)
    assert.equal(isOssIgnored('docs/macos/design-document.md', ignoreSet), true)
    assert.equal(isOssIgnored('docs/jarvis-round5-release-readiness.md', ignoreSet), true)
    assert.equal(isOssIgnored('hub/package.json', ignoreSet), false)
  } else {
    // Public OSS repository intentionally omits .ossignore and macos/ altogether
    assert.equal(fs.existsSync(path.join(repoRoot, 'macos')), false)
    assert.equal(fs.existsSync(path.join(repoRoot, 'docs', 'macos')), false)
    assert.equal(fs.existsSync(path.join(repoRoot, 'docs', 'jarvis-round5-release-readiness.md')), false)
    const sampleSet = new Set(['.ossignore', 'macos/', 'docs/macos/'])
    assert.equal(isOssIgnored('macos/Package.swift', sampleSet), true)
    assert.equal(isOssIgnored('docs/macos/design-document.md', sampleSet), true)
    assert.equal(isOssIgnored('hub/package.json', sampleSet), false)
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mac-decouple-'))
  try {
    // 1. Synthetic agent_console repo with legacy macos/ dir
    const acRepo = path.join(tmp, 'agent-console')
    const acWs = path.join(tmp, 'ws-ac')
    fs.mkdirSync(path.join(acRepo, 'hub/src'), {recursive: true})
    fs.mkdirSync(path.join(acRepo, 'hub/test'), {recursive: true})
    fs.mkdirSync(path.join(acRepo, 'android'), {recursive: true})
    fs.mkdirSync(path.join(acRepo, 'macos/Tools'), {recursive: true})
    fs.writeFileSync(path.join(acRepo, 'hub/package.json'), JSON.stringify({name: 'ac-hub', version: '0.14.0', type: 'module'}))
    fs.writeFileSync(path.join(acRepo, 'hub/src/server.mjs'), 'export const ok = true\n')
    fs.writeFileSync(
      path.join(acRepo, 'hub/test/basic.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1))\n"
    )
    fs.writeFileSync(path.join(acRepo, 'android/gradlew'), '#!/bin/sh\nexit 0\n', {mode: 0o755})
    // Deliberately invalid Package.swift to prove swift test is NOT invoked for agent_console/macos/
    fs.writeFileSync(path.join(acRepo, 'macos/Package.swift'), 'INVALID SWIFT SYNTAX SHOULD NEVER BE RUN\n')
    fs.writeFileSync(path.join(acRepo, 'macos/Tools/build.sh'), '#!/bin/bash\nexit 99\n', {mode: 0o755})

    assert.equal(detectProjectReleaseKind(acRepo), 'agent_console')

    const syncGate = runWorktreeTestGate(acRepo, {changedFiles: ['macos/Sources/main.swift']})
    assert.equal(syncGate.passed, true)
    assert.equal(syncGate.summary.includes('macOS Swift'), false)

    const asyncGate = await runWorktreeTestGateAsync(acRepo, {changedFiles: ['macos/Sources/main.swift']})
    assert.equal(asyncGate.passed, true)
    assert.equal(asyncGate.summary.includes('macOS Swift'), false)

    const calls = []
    const mockRunner = async (cmd, args) => {
      calls.push({cmd, args})
      return {stdout: '', stderr: ''}
    }

    // Touching only macos/ in agent_console triggers NO build and NO /Applications/AgentConsole.app replace
    const macOnlyBuild = await runProjectBuildAndPackage({
      targetDir: acRepo,
      workspaceDir: acWs,
      changedFiles: ['macos/Sources/main.swift'],
      forceBuild: false,
      allowSystemAppReplace: true,
      execRunner: mockRunner
    })
    assert.equal(macOnlyBuild.ok, true)
    assert.equal(macOnlyBuild.installedApp, null)
    assert.deepEqual(macOnlyBuild.packaged, [])
    assert.deepEqual(calls, [])

    // Even with forceBuild=true, agent_console ONLY runs android/gradlew and never macos/Tools/build.sh
    const forcedBuild = await runProjectBuildAndPackage({
      targetDir: acRepo,
      workspaceDir: acWs,
      changedFiles: [],
      forceBuild: true,
      allowSystemAppReplace: true,
      execRunner: mockRunner
    })
    assert.equal(forcedBuild.ok, true)
    assert.equal(forcedBuild.installedApp, null)
    assert.equal(calls.length, 1)
    assert.ok(calls[0].cmd.endsWith(path.join('android', 'gradlew')))
    assert.equal(calls.some(c => c.args.some(a => String(a).includes('macos/Tools/build.sh') || String(a).includes('AgentConsole.app'))), false)

    // 2. Generic macos_app_script project (e.g. ../demo-mac-app) continues to be detected & built via Tools/build.sh
    const demoAppRepo = path.join(tmp, 'demo-mac-app')
    const demoAppWs = path.join(tmp, 'ws-demo-mac-app')
    fs.mkdirSync(path.join(demoAppRepo, 'Tools'), {recursive: true})
    fs.writeFileSync(path.join(demoAppRepo, 'Package.swift'), '// swift-tools-version: 6.0\nname: "DemoApp"\n')
    fs.writeFileSync(path.join(demoAppRepo, 'Tools/build.sh'), '#!/bin/bash\n# /DemoApp.app\nexit 0\n', {mode: 0o755})

    assert.equal(detectProjectReleaseKind(demoAppRepo), 'macos_app_script')
    const demoAppCalls = []
    const demoAppRes = await runProjectBuildAndPackage({
      targetDir: demoAppRepo,
      workspaceDir: demoAppWs,
      allowSystemAppReplace: false,
      execRunner: async (cmd, args) => {
        demoAppCalls.push({cmd, args})
        return {stdout: '', stderr: ''}
      }
    })
    assert.equal(demoAppRes.ok, true)
    assert.equal(demoAppRes.kind, 'macos_app_script')
    assert.equal(demoAppCalls.length, 1)
    assert.equal(demoAppCalls[0].cmd, '/bin/bash')
    assert.ok(demoAppCalls[0].args[0].endsWith(path.join('Tools', 'build.sh')))
    assert.ok(demoAppCalls[0].args[1].endsWith('DemoApp.app'))
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})
