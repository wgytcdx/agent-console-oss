import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {
  classifySpecialHighRiskMatter,
  doesGrantMatchMatterScope,
  normalizeAliceApprovalDecision,
  normalizeMatterScope
} from '../src/jarvis/permissions.mjs'
import {normalizePreferenceDirectoryValue} from '../src/jarvis/memory.mjs'
import {JarvisBrowserController, isBlockedBrowserHost} from '../src/jarvis/browser-controller.mjs'
import {JarvisButlerDaemon} from '../src/jarvis/butler-daemon.mjs'
import {getWorktreeFileDiff, getWorktreeFileDiffAsync} from '../src/worktree.mjs'
import {resolveSafeHubCallbackBase} from '../../win-worker/src/server.mjs'
import {verifyWinConfirmationToken} from '../../win-worker/src/jarvis-capabilities.mjs'

test('Permissions: Fail-Closed on unknown decision, no explicitSpecialHighRisk=false bypass, move binds src+dst', () => {
  const unknown = normalizeAliceApprovalDecision('refuse_everything')
  assert.equal(unknown.decision, 'deny')
  assert.equal(unknown.is_approved, false)
  assert.equal(unknown.invalid_decision, true)

  const ok = normalizeAliceApprovalDecision('allow_once')
  assert.equal(ok.decision, 'allow_once')
  assert.equal(ok.is_approved, true)

  const highRisk = classifySpecialHighRiskMatter({
    capabilityId: 'mac.files.trash',
    riskLevel: 'L3',
    actionKind: 'trash',
    explicitSpecialHighRisk: false
  })
  assert.equal(highRisk.is_special_high_risk, true)

  const home = '/Users/example'
  const grantScope = normalizeMatterScope({
    capabilityId: 'mac.files.move',
    actionKind: 'move',
    targets: ['~/Downloads/a.png', '~/Pictures/Archive/a.png'],
    homeDir: home
  })
  const sameSrcCand = normalizeMatterScope({
    capabilityId: 'mac.files.move',
    actionKind: 'move',
    targets: ['~/Downloads/b.png', '~/Pictures/Archive/b.png'],
    homeDir: home
  })
  const diffSrcCand = normalizeMatterScope({
    capabilityId: 'mac.files.move',
    actionKind: 'move',
    targets: ['~/Library/secret.plist', '~/Pictures/Archive/secret.plist'],
    homeDir: home
  })
  assert.equal(doesGrantMatchMatterScope({...grantScope, status: 'active'}, sameSrcCand), true)
  assert.equal(doesGrantMatchMatterScope({...grantScope, status: 'active'}, diffSrcCand), false)
})

test('Memory: normalizePreferenceDirectoryValue blocks root, home itself, LaunchAgents, and symlink escape', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-pref-dir-'))
  try {
    const fakeHome = path.join(tmp, 'home')
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(path.join(fakeHome, 'Downloads'), {recursive: true})
    fs.mkdirSync(outside, {recursive: true})
    fs.symlinkSync(outside, path.join(fakeHome, 'Downloads', 'escape'))

    for (const bad of ['/', '~', '/Applications', '~/Library/LaunchAgents', '~/Downloads/escape']) {
      assert.throws(
        () => normalizePreferenceDirectoryValue(bad, {homeDir: fakeHome}),
        err => err?.code === 'PREFERENCE_DIRECTORY_FORBIDDEN',
        `Expected ${bad} to be rejected`
      )
    }

    const ok = normalizePreferenceDirectoryValue('~/Pictures/AI', {homeDir: fakeHome})
    assert.equal(ok.display_path, '~/Pictures/AI')
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('BrowserController: blocks expanded/NAT64/6to4 IPv6, manual redirect SSRF, cross-host submit action_url & symlink download dir', async () => {
  for (const ip of ['0:0:0:0:0:0:0:1', '::127.0.0.1', '64:ff9b::127.0.0.1', '2002:7f00:0001::', 'fe90::1']) {
    assert.equal(isBlockedBrowserHost(ip), true, `Expected ${ip} to be blocked`)
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-browser-sec-'))
  try {
    const fakeHome = path.join(tmp, 'home')
    const sshDir = path.join(fakeHome, '.ssh')
    fs.mkdirSync(path.join(fakeHome, 'Downloads'), {recursive: true})
    fs.mkdirSync(sshDir, {recursive: true})
    fs.symlinkSync(sshDir, path.join(fakeHome, 'Downloads', 'link-ssh'))

    let innerHit = false
    const mockFetch = async url => {
      if (String(url).includes('127.0.0.1')) {
        innerHit = true
        return new Response('secret', {status: 200})
      }
      return new Response('', {status: 302, headers: {location: 'http://127.0.0.1:42861/health'}})
    }

    const bc = new JarvisBrowserController({homeDir: fakeHome, fetchImpl: mockFetch})

    // Manual redirect SSRF must block BEFORE hitting 127.0.0.1
    await assert.rejects(
      () => bc.execute({action: 'read_page', url: 'https://example.com/redir'}),
      err => err?.code === 'BROWSER_REDIRECT_SSRF_BLOCKED'
    )
    assert.equal(innerHit, false, 'Internal loopback target must NEVER be fetched on redirect')

    // Cross-host submit action_url must escalate to special high risk and bind target site
    const cls = bc.classifyAction({
      action: 'submit',
      url: 'https://example.com/form',
      action_url: 'https://payments.other.example/checkout'
    })
    assert.equal(cls.is_special_high_risk, true)
    assert.equal(cls.host, 'payments.other.example')
    assert.equal(cls.matter_scope_key.includes('site:payments.other.example'), true)

    // Symlink parent dir escape on download must be rejected
    assert.throws(
      () => bc.resolveDownloadDestination({target_dir: '~/Downloads/link-ssh', filename: 'a.txt'}, new URL('https://example.com/a.txt')),
      err => err?.status === 403
    )
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('ButlerDaemon: blocks interpreter self_heal_cmd & non-loopback/Clash HTTP probes', async () => {
  const db = new DatabaseSync(':memory:')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-butler-sec-'))
  try {
    const daemon = new JarvisButlerDaemon({db, homeDir: tmp, autoStartTimer: false})
    for (const badBin of ['node', '/usr/bin/python3', '/usr/bin/osascript', 'curl', 'launchctl']) {
      assert.throws(
        () => daemon.registerWatchdogService({
          service_id: 'bad-svc',
          display_name: 'Bad',
          probe_type: 'process',
          target: 'dummy',
          self_heal_cmd: [badBin, '-e', '1']
        }),
        err => err?.code === 'FORBIDDEN_SELF_HEAL_BINARY',
        `Expected ${badBin} to be rejected`
      )
    }

    const r1 = await daemon._probeWatchdogTarget({probe_type: 'http', target: 'http://169.254.169.254/latest/meta-data/'})
    assert.equal(r1.ok, false)
    assert.match(r1.detail, /blocked non-loopback/i)

    const r2 = await daemon._probeWatchdogTarget({probe_type: 'http', target: 'http://127.0.0.1:9090/configs'})
    assert.equal(r2.ok, false)
    assert.match(r2.detail, /blocked non-loopback/i)
  } finally {
    db.close()
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Win-Worker: hub_callback_url locked to hubUrl origin & empty token targets rejected', () => {
  const cfg = {hubUrl: 'http://100.64.0.10:42861', allowLoopbackTest: false}
  // Must refuse drifting to another Tailscale host/port when cfg.hubUrl is configured
  assert.equal(
    resolveSafeHubCallbackBase('http://100.64.0.99:9999', cfg),
    'http://100.64.0.10:42861'
  )
  assert.equal(
    resolveSafeHubCallbackBase('http://100.64.0.10:42861/sub', cfg),
    'http://100.64.0.10:42861/sub'
  )

  const check = verifyWinConfirmationToken({
    token: {
      task_id: 't1',
      step_id: 's1',
      risk_level: 'L3',
      target_device_id: 'win-1',
      nonce: 'n-1',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      action_scope: {},
      action_scope_sha256: 'deadbeef',
      signature_hmac_sha256: 'deadbeef'
    },
    expectedTaskId: 't1',
    expectedRiskLevel: 'L3',
    expectedDeviceId: 'win-1',
    expectedTargets: ['C:\\data\\secret.txt'],
    secretKey: 'test-secret-key-at-least-32-chars-long',
    consumedNonces: new Set()
  })
  assert.equal(check.ok, false)
})

test('Worktree: getWorktreeFileDiff/Async block untracked hardlink exfiltration', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-wt-hardlink-'))
  try {
    const ws = path.join(tmp, 'ws')
    const repo = path.join(ws, 'repo')
    const outsideSecret = path.join(tmp, 'outside-secret.txt')
    fs.mkdirSync(repo, {recursive: true})
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_HARDLINK_PAYLOAD\n', 'utf8')
    execFileSync('/usr/bin/git', ['-C', repo, 'init', '-b', 'main'], {stdio: 'ignore'})
    execFileSync('/usr/bin/git', ['-C', repo, 'config', 'user.email', 'test@example.com'], {stdio: 'ignore'})
    execFileSync('/usr/bin/git', ['-C', repo, 'config', 'user.name', 'Test'], {stdio: 'ignore'})
    fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n', 'utf8')
    execFileSync('/usr/bin/git', ['-C', repo, 'add', '.'], {stdio: 'ignore'})
    execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'init'], {stdio: 'ignore'})
    const head = execFileSync('/usr/bin/git', ['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim()

    fs.linkSync(outsideSecret, path.join(repo, 'leaked.txt'))
    assert.throws(
      () => getWorktreeFileDiff(repo, 'leaked.txt', {baseHead: head}),
      err => err?.code === 'diff_hardlink_forbidden'
    )
    await assert.rejects(
      () => getWorktreeFileDiffAsync(repo, 'leaked.txt', {baseHead: head}),
      err => err?.code === 'diff_hardlink_forbidden'
    )
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})
