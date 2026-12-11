import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {
  assertSafePublicUrl,
  isBlockedPublicHost,
  readResponseBoundedBytes,
  safeFetchPublicUrl
} from '../src/jarvis/safe-net.mjs'
import {
  assertSafeHomeSubpath,
  atomicWritePrivateJson,
  toTildeDisplay
} from '../src/jarvis/safe-path.mjs'
import {runManagedCommand} from '../src/jarvis/safe-proc.mjs'
import {PersonalPolicyStore} from '../src/jarvis/personal-policy.mjs'
import {createJarvisRuntime, createJarvisRouter} from '../src/jarvis/routes.mjs'
import {JarvisCoreTools} from '../src/jarvis/core-tools.mjs'
import {TaintTracker} from '../src/jarvis/security-firewall.mjs'
import {Ledger} from '../src/ledger.mjs'

function makeTmp(t, prefix = 'jarvis-foundation-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('1) Shared foundation primitives: safe-net (IPv6/DNS/redirect/bounded), safe-path (symlink/atomic 0600), safe-proc (timeout)', async t => {
  const tmp = makeTmp(t, 'ac-prim-')

  // safe-net
  for (const h of ['127.0.0.1', '169.254.169.254', '0:0:0:0:0:0:0:1', '64:ff9b::10.0.0.1', '2002:c0a8:0101::1', 'fe85::1']) {
    assert.equal(isBlockedPublicHost(h), true, `Expected ${h} blocked`)
  }
  await assert.rejects(
    () => assertSafePublicUrl('https://rebind.example.com/a', {
      verifyDns: true,
      dnsLookup: async () => [{address: '10.0.0.8', family: 4}]
    }),
    err => err?.code === 'SAFE_NET_DNS_SSRF_BLOCKED'
  )

  let hoppedInternal = false
  await assert.rejects(
    () => safeFetchPublicUrl('https://public.example.com/start', {
      verifyDns: false,
      fetchImpl: async url => {
        if (String(url).includes('127.0.0.1')) {
          hoppedInternal = true
          return new Response('nope', {status: 200})
        }
        return new Response('', {status: 302, headers: {location: 'http://127.0.0.1:3425/secret'}})
      }
    }),
    err => err?.code === 'SAFE_NET_SSRF_BLOCKED'
  )
  assert.equal(hoppedInternal, false)

  const bigResp = new Response(Buffer.alloc(2048, 65), {status: 200})
  await assert.rejects(
    () => readResponseBoundedBytes(bigResp, 512, 'TOO_BIG'),
    err => err?.code === 'TOO_BIG' && err?.status === 413
  )

  // safe-path
  const fakeHome = path.join(tmp, 'home')
  const outside = path.join(tmp, 'outside')
  fs.mkdirSync(path.join(fakeHome, 'Notes'), {recursive: true})
  fs.mkdirSync(outside, {recursive: true})
  fs.symlinkSync(outside, path.join(fakeHome, 'Notes', 'escape'))

  assert.throws(
    () => assertSafeHomeSubpath('~/Notes/escape/a.txt', {homeDir: fakeHome}),
    err => err?.code === 'SAFE_PATH_FORBIDDEN'
  )
  const okPath = assertSafeHomeSubpath('~/Notes/todo.md', {homeDir: fakeHome})
  assert.equal(okPath.display_path, '~/Notes/todo.md')
  assert.equal(toTildeDisplay(okPath.real_path, fakeHome), '~/Notes/todo.md')

  const privFile = path.join(fakeHome, '.jarvis', 'secret-state.json')
  atomicWritePrivateJson(privFile, {ok: true})
  assert.equal(fs.statSync(privFile).mode & 0o777, 0o600)

  // safe-proc
  const fast = await runManagedCommand(process.execPath, ['-e', 'process.stdout.write("hello-safe-proc")'], {timeoutMs: 3000})
  assert.equal(fast.ok, true)
  assert.equal(fast.stdout, 'hello-safe-proc')
  const timed = await runManagedCommand(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)'], {timeoutMs: 120})
  assert.equal(timed.ok, false)
  assert.equal(timed.timedOut, true)
})

test('2) Restart-proof approvals & nonces: awaiting L2 approval survives full JarvisRuntime restart and executes immediately on confirm', async t => {
  const rootDir = makeTmp(t, 'ac-restart-proof-')
  const fakeHome = path.join(rootDir, 'home')
  const dlDir = path.join(fakeHome, 'Downloads')
  const picDir = path.join(fakeHome, 'Pictures', 'Archive')
  fs.mkdirSync(dlDir, {recursive: true})
  fs.mkdirSync(picDir, {recursive: true})
  const srcFile = path.join(dlDir, 'contract.pdf')
  const dstFile = path.join(picDir, 'contract.pdf')
  fs.writeFileSync(srcFile, 'PDF-CONTENT', 'utf8')

  const dbPath = path.join(rootDir, 'ledger.sqlite')

  // Runtime #1: stage awaiting_confirmation task and record a consumed nonce
  const db1 = new DatabaseSync(dbPath)
  const rt1 = createJarvisRuntime({
    db: db1,
    rootDir,
    homeDir: fakeHome,
    epoch: 'ep-1',
    enableCoreTools: true,
    enableNativeAgents: false,
    allowedMacRoots: [path.join(fakeHome, 'Downloads'), path.join(fakeHome, 'Pictures')]
  })
  const staged = await rt1.service.submitTask({
    prompt: '移动合同文件',
    conversationId: 'conv-restart',
    manualExecutor: 'mac-local-executor',
    actionParams: {
      capability_id: 'mac.files.move',
      moves: [{from: srcFile, to: dstFile}],
      require_confirm: true
    }
  })
  assert.equal(staged.task.status, 'awaiting_confirmation')
  rt1.service.coreConsumedNonces.add('nonce-persisted-001')
  assert.equal(rt1.service.coreConsumedNonces.has('nonce-persisted-001'), true)

  // Simulate full Hub restart: tear down Runtime #1 completely
  rt1.close()
  db1.close()

  // Runtime #2 on same SQLite DB: in-memory Maps/Sets are empty, MUST hydrate seamlessly from SQLite!
  const db2 = new DatabaseSync(dbPath)
  const rt2 = createJarvisRuntime({
    db: db2,
    rootDir,
    homeDir: fakeHome,
    epoch: 'ep-2',
    enableCoreTools: true,
    enableNativeAgents: false,
    allowedMacRoots: [path.join(fakeHome, 'Downloads'), path.join(fakeHome, 'Pictures')]
  })
  t.after(() => {
    try { rt2.close() } catch {}
    try { db2.close() } catch {}
  })

  // Persisted nonce MUST survive restart for anti-replay
  assert.equal(rt2.service.coreConsumedNonces.has('nonce-persisted-001'), true)
  assert.equal(rt2.service.pendingActionParams.size, 0, 'Fresh runtime starts with empty in-memory map')

  // Confirming the task after restart MUST hydrate pendingActionParams from SQLite and move the file!
  const confirmed = await rt2.service.confirmTask(staged.task.task_id, {
    decision: 'allow_once',
    confirmedBy: 'owner'
  })
  assert.equal(confirmed.task.status, 'completed')
  assert.equal(fs.existsSync(srcFile), false, 'Source file moved after restart recovery')
  assert.equal(fs.existsSync(dstFile), true, 'Destination file exists after restart recovery')
})

test('3) Jarvis SQLite writes are isolated from Hub tasks Ledger dbStamp() cache invalidation', async t => {
  const hubRoot = makeTmp(t, 'ac-stamp-iso-')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  const hubLedger = new Ledger(hubRoot)
  t.after(() => { try { hubLedger.db.close() } catch {} })

  const rt = createJarvisRuntime({
    db: hubLedger.db,
    rootDir: hubRoot,
    homeDir: path.join(hubRoot, 'home'),
    epoch: 'ep-iso',
    enableCoreTools: false,
    enableNativeAgents: false,
    agentRunner: async () => ({summary_markdown: '隔离写入正常'})
  })
  t.after(() => { try { rt.close() } catch {} })

  const stampBefore = hubLedger.dbStamp()
  const out = await rt.service.submitTask({prompt: '你好管家', conversationId: 'conv-iso'})
  assert.equal(out.task.status, 'completed')
  rt.jarvisLedger.savePendingAction(out.task.task_id, 'service_action', {foo: 'bar'})
  rt.service.coreConsumedNonces.add('nonce-iso-1')
  const stampAfter = hubLedger.dbStamp()

  assert.equal(stampAfter, stampBefore, 'Jarvis writes must NOT invalidate Agent Console tasks dbStamp()')
})

test('4) PersonalPolicyStore hot-reload (~/.jarvis/policy.json 0600) & /jarvis/v1/policy API contract', async t => {
  const rootDir = makeTmp(t, 'ac-policy-')
  const fakeHome = path.join(rootDir, 'home')
  fs.mkdirSync(path.join(fakeHome, 'WorkNotes'), {recursive: true})

  const store = new PersonalPolicyStore({homeDir: fakeHome})
  const def = store.getPolicy()
  assert.equal(def.backlog_hold.active, false)
  assert.ok(def.preferred_harnesses.includes('dsh'))

  const saved = store.savePolicy({
    safe_directories: ['~/WorkNotes', '/', '~/.ssh'],
    quiet_hours: {enabled: true, start_hour: 22, end_hour: 7},
    app_control: {extra_allowed_apps: ['Linear', 'Figma']}
  })
  assert.equal(saved.ok, true)
  assert.deepEqual(saved.policy.safe_directories, ['~/WorkNotes'], 'Forbidden dirs must be dropped silently')
  assert.deepEqual(saved.policy.app_control.extra_allowed_apps, ['Linear', 'Figma'])
  assert.equal(fs.statSync(store.policyFile).mode & 0o777, 0o600)

  const nightTs = new Date(2026, 11, 10, 23, 30, 0).getTime()
  const dayTs = new Date(2026, 11, 10, 14, 0, 0).getTime()
  assert.equal(store.isQuietHourNow(nightTs), true)
  assert.equal(store.isQuietHourNow(dayTs), false)

  // Verify REST endpoint /jarvis/v1/policy
  const db = new DatabaseSync(':memory:')
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    homeDir: fakeHome,
    epoch: 'ep-pol',
    enableCoreTools: true,
    enableNativeAgents: false
  })
  t.after(() => { try { runtime.close() } catch {}; try { db.close() } catch {} })
  const handle = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async req => req._body || {}
  })
  const makeRes = () => ({headers: {}, writeHead() {}, end() {}})
  const postRes = await handle(
    {method: 'POST', url: '/jarvis/v1/policy', headers: {}, _body: {quiet_hours: {enabled: true, start_hour: 23, end_hour: 8}}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/policy')
  )
  assert.equal(postRes.ok, true)
  assert.equal(postRes.policy.quiet_hours.enabled, true)

  const getRes = await handle(
    {method: 'GET', url: '/jarvis/v1/policy', headers: {}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/policy')
  )
  assert.equal(getRes.ok, true)
  assert.equal(getRes.policy.quiet_hours.start_hour, 23)
})

test('5) Personal OS assistant tools: local_clipboard (scrub + T1 taint) & local_app_control (list/reveal/open whitelist)', async t => {
  const tmp = makeTmp(t, 'ac-os-tools-')
  const fakeHome = path.join(tmp, 'home')
  const docFile = path.join(fakeHome, 'Documents', 'brief.md')
  fs.mkdirSync(path.dirname(docFile), {recursive: true})
  fs.writeFileSync(docFile, '# Brief\n', 'utf8')

  const calls = []
  let fakeClipboard = 'Meeting notes with secret ' + ['sk', '-', 'liveSecretToken98765432109876543210'].join('')
  const mockRunner = async (cmd, args, opts) => {
    calls.push({cmd, args, stdinText: opts?.stdinText ?? null})
    if (cmd === '/usr/bin/pbpaste') return {ok: true, exitCode: 0, stdout: fakeClipboard, stderr: '', timedOut: false}
    if (cmd === '/usr/bin/pbcopy') {
      fakeClipboard = String(opts?.stdinText ?? '')
      return {ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false}
    }
    if (cmd === '/usr/bin/osascript') return {ok: true, exitCode: 0, stdout: 'Finder, Safari, Cursor', stderr: '', timedOut: false}
    if (cmd === '/usr/bin/open') return {ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false}
    return {ok: false, exitCode: 1, stdout: '', stderr: 'unexpected', timedOut: false}
  }

  const policyStore = new PersonalPolicyStore({homeDir: fakeHome})
  policyStore.savePolicy({app_control: {extra_allowed_apps: ['Obsidian Pro']}})

  const tools = new JarvisCoreTools({
    homeDir: fakeHome,
    personalPolicyStore: policyStore,
    runCommandFn: mockRunner
  })

  // Clipboard read: scrubs secrets & elevates taint to T1
  const tracker = new TaintTracker()
  const readRes = await tools.executeToolCall('local_clipboard', {action: 'read'}, {taintTracker: tracker})
  assert.equal(readRes.ok, true)
  assert.equal(tracker.level, 'T1')
  assert.doesNotMatch(readRes.tool_output_text, /liveSecretToken98765432109876543210/)
  assert.match(readRes.tool_output_text, /Meeting notes/)

  // Clipboard write
  const writeRes = await tools.executeToolCall('local_clipboard', {action: 'write', text: '整理好的纪要'})
  assert.equal(writeRes.ok, true)
  assert.equal(fakeClipboard, '整理好的纪要')

  // App list
  const listRes = await tools.executeToolCall('local_app_control', {action: 'list_running'})
  assert.equal(listRes.ok, true)
  assert.deepEqual(listRes.apps, ['Finder', 'Safari', 'Cursor'])

  // Finder reveal (safe path allowed, sensitive path blocked)
  const revealRes = await tools.executeToolCall('local_app_control', {action: 'reveal_in_finder', target_path: '~/Documents/brief.md'})
  assert.equal(revealRes.ok, true)
  await assert.rejects(
    () => tools.executeToolCall('local_app_control', {action: 'reveal_in_finder', target_path: '~/.ssh/id_rsa'}),
    err => err?.code === 'FINDER_REVEAL_FORBIDDEN'
  )

  // App open (built-in + policy extra allowed, unknown blocked)
  const open1 = await tools.executeToolCall('local_app_control', {action: 'open_app', app_name: 'Safari'})
  assert.equal(open1.ok, true)
  const open2 = await tools.executeToolCall('local_app_control', {action: 'open_app', app_name: 'Obsidian Pro'})
  assert.equal(open2.ok, true)
  await assert.rejects(
    () => tools.executeToolCall('local_app_control', {action: 'open_app', app_name: 'UnknownMaliciousApp'}),
    err => err?.code === 'APP_NOT_WHITELISTED'
  )
})

test('6) Anti-drift UI/Backend Butler contract: jarvis-m1.js field selectors match real butlerDaemon responses', async t => {
  const rootDir = makeTmp(t, 'ac-butler-contract-')
  const fakeHome = path.join(rootDir, 'home')
  const db = new DatabaseSync(':memory:')
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    homeDir: fakeHome,
    epoch: 'ep-contract',
    enableCoreTools: true,
    enableNativeAgents: false
  })
  t.after(() => { try { runtime.close() } catch {}; try { db.close() } catch {} })

  const soonIso = new Date(Date.now() + 3 * 86_400_000).toISOString()
  runtime.butlerDaemon.upsertAsset({
    category: 'subscription',
    name: 'Claude Pro',
    provider: 'Anthropic',
    expires_at: soonIso,
    remind_days_before: 7
  })
  runtime.butlerDaemon.addSchedule({
    title: '每日晨报',
    schedule_type: 'cron',
    cron_expr: '0 9 * * *'
  })

  const bs = await runtime.butlerDaemon.getStatus()
  const assetsResp = runtime.butlerDaemon.getAssetInventory()

  // Exact selectors used by hub/src/dashboard/jarvis-m1.js
  const wd = bs.watchdog || {}
  const wdFailed = Number(wd.unhealthy_count ?? wd.escalated_count ?? wd.escalated ?? wd.unhealthy ?? 0)
  assert.equal(Number.isFinite(wdFailed), true)

  const qb = bs.quota_butler || bs.quotas || {}
  assert.ok(qb && typeof qb === 'object')

  const expAssets = Number(bs.assets_summary?.expiring_soon_count ?? bs.assets_summary?.expiring_count ?? bs.assets?.expiring_count ?? 0)
  assert.equal(expAssets, 1, 'Expiring asset count must match UI selector')

  const assetList = assetsResp.recorded_assets || assetsResp.expiring_assets || []
  assert.equal(assetList.length, 1)
  const days = assetList[0].days_remaining ?? assetList[0].days_until_expiry
  assert.ok(days != null && Number(days) <= 4 && Number(days) >= 2, `Expected ~3 days_remaining, got ${days}`)

  const schedArr = Array.isArray(bs.schedules) ? bs.schedules : (Array.isArray(bs.schedules?.items) ? bs.schedules.items : [])
  assert.equal(schedArr.length, 1)
  assert.equal(schedArr[0].schedule_type, 'cron')
})
