#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {auditPublicRepository} from './audit-public-history.mjs'
import {syncOssRepository} from './oss-sync.mjs'
import {callConsoleApi} from './dot-console.mjs'
import {resolveAndroidRelease} from '../src/app-update.mjs'
import {buildReleaseEnv, resolveAndroidSdk, resolveJavaHome} from '../src/self-iterate.mjs'

const defaultRepoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))

function readText(repoRoot, relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

export function verifyReleaseConsistency({repoRoot = defaultRepoRoot, checkWorktreeAudit = true} = {}) {
  const mismatches = []
  const hubPkg = JSON.parse(readText(repoRoot, 'hub/package.json'))
  const expected = String(hubPkg.version || '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(expected)) {
    mismatches.push({file: 'hub/package.json', issue: `无效版本号 "${expected}"`})
  }

  const winPkg = JSON.parse(readText(repoRoot, 'win-worker/package.json'))
  if (winPkg.version !== expected) {
    mismatches.push({file: 'win-worker/package.json', expected, actual: winPkg.version})
  }

  const winCfg = readText(repoRoot, 'win-worker/src/config.mjs')
  const winVerMatch = winCfg.match(/WORKER_VERSION\s*=\s*['"]([^'"]+)['"]/)
  if (winVerMatch?.[1] !== expected) {
    mismatches.push({file: 'win-worker/src/config.mjs', expected, actual: winVerMatch?.[1] || null})
  }

  const nodesSrc = readText(repoRoot, 'hub/src/nodes.mjs')
  const nodesVerMatch = nodesSrc.match(/version:\s*['"]([^'"]+)['"]/)
  if (nodesVerMatch?.[1] !== expected) {
    mismatches.push({file: 'hub/src/nodes.mjs', expected, actual: nodesVerMatch?.[1] || null})
  }

  const mcpSrc = readText(repoRoot, 'hub/src/mcp-server.mjs')
  const mcpVerMatch = mcpSrc.match(/version:\s*['"]([^'"]+)['"]/)
  if (mcpVerMatch?.[1] !== expected) {
    mismatches.push({file: 'hub/src/mcp-server.mjs', expected, actual: mcpVerMatch?.[1] || null})
  }

  const gradleSrc = readText(repoRoot, 'android/app/build.gradle.kts')
  const gradleVerName = gradleSrc.match(/versionName\s*=\s*"([^"]+)"/)?.[1] || null
  const gradleVerCode = Number(gradleSrc.match(/versionCode\s*=\s*(\d+)/)?.[1] || 0)
  if (gradleVerName !== expected) {
    mismatches.push({file: 'android/app/build.gradle.kts (versionName)', expected, actual: gradleVerName})
  }
  if (!Number.isInteger(gradleVerCode) || gradleVerCode < 1) {
    mismatches.push({file: 'android/app/build.gradle.kts (versionCode)', expected: '>=1', actual: gradleVerCode})
  }

  const readme = readText(repoRoot, 'README.md')
  const badgeVer = readme.match(/badge\/version-v([0-9.]+)-/)?.[1] || null
  if (badgeVer !== expected) {
    mismatches.push({file: 'README.md (顶部版本徽章)', expected, actual: badgeVer})
  }
  if (!readme.includes(`- **v${expected}`)) {
    mismatches.push({file: 'README.md (## Changelog)', expected: `- **v${expected} ...`, actual: '缺少当前版本的 Changelog 条目'})
  }

  const lifecycle = readText(repoRoot, 'TASK_LIFECYCLE.md')
  const lifecycleVer = lifecycle.match(/\*\*当前代码基线\*\*[：:]\s*`v([0-9.]+)`/)?.[1] || null
  if (lifecycleVer !== expected) {
    mismatches.push({file: 'TASK_LIFECYCLE.md (当前代码基线)', expected, actual: lifecycleVer})
  }

  let audit = {ok: true, findings: []}
  if (checkWorktreeAudit && fs.existsSync(path.join(repoRoot, '.git'))) {
    audit = auditPublicRepository({repoDir: repoRoot, worktreeOnly: true})
    if (!audit.ok) {
      mismatches.push({file: 'audit-public-history (worktree)', issue: audit.findings})
    }
  }

  return {
    ok: mismatches.length === 0,
    version: expected,
    androidVersionCode: gradleVerCode,
    mismatches,
    worktreeAuditOk: audit.ok
  }
}

export async function runFullReleaseSync({
  repoRoot = defaultRepoRoot,
  ossTargetRoot = process.env.AGENT_CONSOLE_OSS_DIR
    ? path.resolve(process.env.AGENT_CONSOLE_OSS_DIR)
    : path.resolve(repoRoot, '..', 'agent-console-oss'),
  checkOnly = false,
  buildAndroidApk = true,
  pushDev = true,
  pushOss = true,
  reloadHub = true
} = {}) {
  const git = args => execFileSync('git', ['-C', repoRoot, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})

  // 1. 8-point version & contract lockstep check + public audit
  const consistency = verifyReleaseConsistency({repoRoot, checkWorktreeAudit: true})
  if (!consistency.ok) {
    const err = new Error(`发布前一致性门禁未通过（共 ${consistency.mismatches.length} 项不一致）：\n${JSON.stringify(consistency.mismatches, null, 2)}`)
    err.consistency = consistency
    throw err
  }
  if (checkOnly) {
    return {ok: true, mode: 'check_only', consistency}
  }

  // 2. Ensure dev repository working tree is completely clean (no forgotten uncommitted files)
  const dirty = git(['status', '--porcelain']).trim()
  if (dirty) {
    throw new Error(`开发主仓存在未提交改动，请先完成 git commit 后再运行 release:sync：\n${dirty}`)
  }

  // 2b. Ensure local Android OTA debug APK matches current versionCode/versionName when Android toolchain is available
  let androidApk = {status: 'skipped'}
  if (buildAndroidApk) {
    const hubRoot = path.join(repoRoot, 'hub')
    const androidDir = path.join(repoRoot, 'android')
    const gradlew = path.join(androidDir, 'gradlew')
    const currentApk = resolveAndroidRelease({hubRoot})
    if (currentApk && currentApk.version_code === consistency.androidVersionCode && currentApk.version_name === consistency.version) {
      androidApk = {status: 'already_current', version_code: currentApk.version_code, version_name: currentApk.version_name, file_name: currentApk.file_name}
    } else if (fs.existsSync(gradlew) && resolveJavaHome() && resolveAndroidSdk()) {
      execFileSync(gradlew, [':app:assembleDebug', '--no-daemon'], {
        cwd: androidDir,
        env: buildReleaseEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 300000
      })
      const headMsg = git(['log', '-1', '--pretty=%B']).trim()
      const apkOutDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug')
      if (fs.existsSync(apkOutDir) && headMsg) {
        fs.writeFileSync(path.join(apkOutDir, 'release-notes.txt'), headMsg.slice(0, 600) + '\n', 'utf8')
      }
      const builtApk = resolveAndroidRelease({hubRoot})
      androidApk = builtApk
        ? {status: 'rebuilt', version_code: builtApk.version_code, version_name: builtApk.version_name, file_name: builtApk.file_name}
        : {status: 'build_ran_metadata_missing'}
    } else {
      androidApk = {status: 'toolchain_unavailable'}
    }
  }

  // 3. Push dev repository main -> origin/main so dev remote never lags behind
  let devPush = {status: 'skipped', head: git(['rev-parse', '--short', 'HEAD']).trim()}
  if (pushDev) {
    let hasOrigin = false
    try { hasOrigin = Boolean(git(['remote', 'get-url', 'origin']).trim()) } catch {}
    if (hasOrigin) {
      git(['push', 'origin', 'main'])
      devPush = {status: 'pushed', head: git(['rev-parse', '--short', 'HEAD']).trim(), remote: 'origin/main'}
    }
  }

  // 4. Sync read-only OSS mirror repository, enforce pre-commit guard, audit full history & push if remote bound
  const ossSync = syncOssRepository({
    sourceRoot: repoRoot,
    targetRoot: ossTargetRoot,
    commit: true,
    pushRemote: pushOss
  })

  // 5. Smoothly reload local running Hub if needed so local runtime matches origin/main & oss mirror
  let hubReload = {status: 'skipped'}
  if (reloadHub) {
    try {
      const hubRoot = path.join(repoRoot, 'hub')
      const me = (await callConsoleApi({hubRoot, method: 'GET', path: '/api/console/me', timeoutMs: 3000})).data
      if (me?.build?.reload_needed) {
        const rel = (await callConsoleApi({
          hubRoot,
          method: 'POST',
          path: '/api/console/reload',
          body: {reason: `release:sync 自动同步热重载 v${consistency.version} (${devPush.head})`, mode: 'drain_restart'},
          timeoutMs: 5000
        })).data
        let verifiedHead = null
        const deadline = Date.now() + 12000
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 600))
          try {
            const after = (await callConsoleApi({hubRoot, method: 'GET', path: '/api/console/me', timeoutMs: 2000})).data
            if (after?.build?.head && !after.build.reload_needed) {
              verifiedHead = after.build.head
              break
            }
          } catch {}
        }
        hubReload = {status: verifiedHead ? 'reloaded_and_verified' : 'triggered', verifiedHead, ...rel}
      } else {
        hubReload = {status: 'already_up_to_date', head: me?.build?.head || devPush.head}
      }
    } catch {
      hubReload = {status: 'hub_not_running'}
    }
  }

  return {
    ok: true,
    version: consistency.version,
    androidVersionCode: consistency.androidVersionCode,
    androidApk,
    devPush,
    ossSync: {
      targetRoot: ossSync.targetRoot,
      ossHead: ossSync.ossHead,
      filesCount: ossSync.filesCount,
      readonlyHookInstalled: ossSync.readonlyHookInstalled,
      ossPush: ossSync.ossPush,
      auditOk: ossSync.audit.ok
    },
    hubReload
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const checkOnly = argv.includes('--check')
  const noPushDev = argv.includes('--no-push-dev')
  const noPushOss = argv.includes('--no-push-oss')
  const noReload = argv.includes('--no-reload')
  const noApk = argv.includes('--no-apk')
  const tIdx = argv.indexOf('--target')
  const ossTargetRoot = tIdx >= 0 && argv[tIdx + 1] ? path.resolve(argv[tIdx + 1]) : undefined

  runFullReleaseSync({
    checkOnly,
    buildAndroidApk: !noApk,
    pushDev: !noPushDev,
    pushOss: !noPushOss,
    reloadHub: !noReload,
    ...(ossTargetRoot ? {ossTargetRoot} : {})
  }).then(res => {
    console.log(JSON.stringify(res, null, 2))
  }).catch(err => {
    console.error(err.message || err)
    process.exitCode = 1
  })
}
