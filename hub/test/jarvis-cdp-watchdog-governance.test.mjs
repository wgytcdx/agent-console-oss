import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {JarvisBrowserController} from '../src/jarvis/browser-controller.mjs'
import {CdpBrowserDriver, resolveCdpChromeBinary} from '../src/jarvis/cdp-browser-driver.mjs'
import {JarvisButlerDaemon, assertButlerNeverResumesRound11OrBacklog} from '../src/jarvis/butler-daemon.mjs'
import {PersonalPolicyStore} from '../src/jarvis/personal-policy.mjs'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('R1 Real Chrome CDP: hydrates JS SPA, persists login cookie session, fills & submits form, and captures real PNG', async t => {
  const chromeBin = resolveCdpChromeBinary()
  if (!chromeBin) {
    t.skip('Chrome binary not installed on host')
    return
  }

  const tmpHome = makeTempDir('jarvis-cdp-e2e-')
  t.after(() => fs.rmSync(tmpHome, {recursive: true, force: true}))

  let receivedSubmission = null
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const cookie = String(req.headers.cookie || '')
    const isAuthed = cookie.includes('jarvis_session=ok_member')

    if (url.pathname === '/spa') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
      res.end(`<!doctype html>
<html><head><title>SPA Demo</title></head>
<body>
  <div id="app">Loading...</div>
  <script>
    setTimeout(() => {
      document.title = 'SPA Hydrated Ready';
      document.getElementById('app').innerHTML =
        '<h1>动态 SPA 控制台</h1>' +
        '<p id="status">JS已执行完成</p>' +
        '<button id="counter-btn" type="button">触发SPA状态变更</button>';
      document.getElementById('counter-btn').addEventListener('click', () => {
        document.getElementById('status').textContent = 'SPA按钮点击成功:状态已更新';
      });
    }, 60);
  </script>
</body></html>`)
      return
    }

    if (url.pathname === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'jarvis_session=ok_member; Path=/; HttpOnly'
      })
      res.end('<!doctype html><html><head><title>已登录会话</title></head><body><h1>会话已建立</h1><a href="/portal">进入后台表单</a></body></html>')
      return
    }

    if (url.pathname === '/portal') {
      if (!isAuthed) {
        res.writeHead(403, {'Content-Type': 'text/html; charset=utf-8'})
        res.end('<html><body>未登录拒绝访问</body></html>')
        return
      }
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
      res.end(`<!doctype html>
<html><head><title>登录态后台工单</title></head>
<body>
  <h1>内部工单提交</h1>
  <form id="ticket-form" method="POST" action="/portal/submit">
    <input name="title" placeholder="工单标题" />
    <textarea name="note"></textarea>
    <button type="submit">提交工单</button>
  </form>
</body></html>`)
      return
    }

    if (url.pathname === '/portal/submit' && req.method === 'POST') {
      if (!isAuthed) {
        res.writeHead(403, {'Content-Type': 'text/html; charset=utf-8'})
        res.end('<html><body>缺少登录态 Cookie</body></html>')
        return
      }
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const params = Object.fromEntries(new URLSearchParams(raw).entries())
        receivedSubmission = {params, cookie}
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
        res.end(`<!doctype html><html><head><title>提交回执</title></head><body><h1>工单已受理</h1><p>标题: ${params.title || ''}</p><p>备注: ${params.note || ''}</p></body></html>`)
      })
      return
    }

    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  const driver = new CdpBrowserDriver({
    homeDir: tmpHome,
    profileDir: path.join(tmpHome, '.jarvis', 'browser-profile'),
    allowLoopbackForTest: true,
    idleShutdownMs: 60_000
  })
  t.after(async () => { await driver.close() })

  const ctrl = new JarvisBrowserController({
    homeDir: tmpHome,
    driver,
    allowLoopbackForTest: true
  })

  // 1. Open JS SPA page -> raw fetch would only see "Loading...", CDP must see JS-hydrated DOM + button
  const spaOpen = await ctrl.execute({action: 'open_url', url: `${baseUrl}/spa`, wait_ms: 400}, {sessionId: 'spa-sess'})
  assert.equal(spaOpen.engine, 'cdp')
  assert.equal(spaOpen.spa_hydrated, true)
  assert.equal(spaOpen.title, 'SPA Hydrated Ready')
  assert.match(spaOpen.framed_content, /动态 SPA 控制台/)
  assert.match(spaOpen.framed_content, /JS已执行完成/)
  assert.ok(spaOpen.buttons_count >= 1)

  // 2. Click real JS button in SPA -> DOM mutates without full page reload
  const spaClick = await ctrl.execute({action: 'click', url: `${baseUrl}/spa`, selector: '#counter-btn'}, {sessionId: 'spa-sess'})
  assert.equal(spaClick.engine, 'cdp')
  assert.match(spaClick.framed_content, /SPA按钮点击成功:状态已更新/)

  // 3. Establish login cookie session in real Chrome tab, navigate to protected portal, fill & submit form
  await ctrl.execute({action: 'open_url', url: `${baseUrl}/login`}, {sessionId: 'auth-sess'})
  const portalOpen = await ctrl.execute({action: 'open_url', url: `${baseUrl}/portal`}, {sessionId: 'auth-sess'})
  assert.equal(portalOpen.title, '登录态后台工单')

  const filled = await ctrl.execute({
    action: 'fill',
    url: `${baseUrl}/portal`,
    fields: {title: '真机CDP联调验收', note: '带登录态Cookie提交'}
  }, {sessionId: 'auth-sess'})
  assert.equal(filled.engine, 'cdp')
  assert.deepEqual(filled.unmatched_field_names, [])

  const submitted = await ctrl.execute({
    action: 'submit',
    url: `${baseUrl}/portal`,
    capture_screenshot: true
  }, {sessionId: 'auth-sess'})
  assert.equal(submitted.engine, 'cdp')
  assert.equal(submitted.title, '提交回执')
  assert.match(submitted.framed_content, /工单已受理/)
  assert.ok(receivedSubmission, 'Server must receive authenticated POST with browser session cookie')
  assert.equal(receivedSubmission.params.title, '真机CDP联调验收')
  assert.equal(receivedSubmission.params.note, '带登录态Cookie提交')
  assert.equal(submitted.screenshot.backend, 'chrome_cdp')
  assert.ok(submitted.screenshot.bytes > 2000, `Real CDP PNG must be >2KB (got ${submitted.screenshot.bytes})`)
})

test('R3+R4+R5+R7: Expanded Watchdog (real process kill + stalled task), 3-tier alert SQLite dedup/expiry, configurable hold & push receipts', async t => {
  const tmpHome = makeTempDir('jarvis-butler-gov-')
  t.after(() => fs.rmSync(tmpHome, {recursive: true, force: true}))

  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })

  // Create jarvis_tasks & jarvis_pending_confirmations tables to verify stalled-task & stale-confirmation hygiene
  db.exec(`
    CREATE TABLE jarvis_tasks (
      task_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      original_prompt TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE jarvis_pending_confirmations (
      nonce TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
  `)

  let nowMs = Date.parse('2026-12-11T04:00:00Z')
  const policyStore = new PersonalPolicyStore({homeDir: tmpHome})
  const wsFrames = []
  const externalPushes = []

  const daemon = new JarvisButlerDaemon({
    db,
    personalPolicyStore: policyStore,
    registerBuiltinServices: true,
    stalledTaskThresholdMs: 10 * 60_000,
    alertCooldownMs: 60_000,
    onBroadcastAlert: frame => wsFrames.push(frame),
    onExternalPush: async payload => {
      externalPushes.push(payload)
      return {sent: true, configured: true, channel: 'feishu_test', detail: 'ok'}
    },
    pushChannelsMeta: {feishu_or_webhook_configured: true},
    nowFn: () => nowMs
  })
  t.after(() => daemon.close())

  // R3: Verify 7 builtin watchdog targets are registered
  const services = daemon.listWatchdogServices()
  const ids = new Set(services.map(s => s.service_id))
  for (const expected of ['magpie-gateway', 'hub-self-health', 'harness-dsh', 'harness-agy', 'harness-codex', 'disk-waterline', 'stalled-tasks']) {
    assert.ok(ids.has(expected), `Missing builtin watchdog target: ${expected}`)
  }

  // R3 Real process kill detection: spawn a real child process, register PID watchdog, kill it, verify escalation!
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'})
  t.after(() => { try { sleeper.kill('SIGKILL') } catch {} })
  daemon.registerWatchdogService({
    service_id: 'real-ephemeral-proc',
    name: '实机守护子进程测试',
    probe_type: 'process',
    target: String(sleeper.pid),
    fallback_route: 'dsh',
    nowMs
  })
  const aliveCheck = await daemon._checkSingleWatchdogService('real-ephemeral-proc', {nowMs})
  assert.equal(aliveCheck.status, 'healthy')

  sleeper.kill('SIGKILL')
  await new Promise(resolve => sleeper.once('exit', resolve))

  const deadCheck = await daemon._checkSingleWatchdogService('real-ephemeral-proc', {nowMs: nowMs + 1000})
  assert.equal(deadCheck.status, 'escalated')
  const decisions = daemon.listDecisions({status: 'pending'})
  assert.ok(decisions.some(d => d.subject_id === 'real-ephemeral-proc'), 'Killed process must trigger Boss Decision')

  // R7: Verify urgent escalation pushed to both WS & external push channel, while info alerts NEVER push externally
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(externalPushes.some(p => p.title.includes('实机守护子进程测试')))
  const pushCountBeforeInfo = externalPushes.length
  daemon.emitAlert({
    kind: 'routine_info',
    severity: 'info',
    subsystem: 'butler',
    title: '普通信息级通知',
    summary: '不应外推打扰',
    nowMs
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(externalPushes.length, pushCountBeforeInfo, 'Info-tier alerts must NOT push externally')

  // R3: Stalled task probe catches task stuck > 10 minutes
  db.prepare('INSERT INTO jarvis_tasks VALUES (?, ?, ?, ?)').run(
    'jtask-stuck-01',
    'running',
    '卡死的长耗时任务',
    new Date(nowMs - 20 * 60_000).toISOString()
  )
  const stalledCheck = await daemon._checkSingleWatchdogService('stalled-tasks', {nowMs})
  assert.equal(stalledCheck.status, 'escalated')
  assert.match(stalledCheck.detail, /jtask-stuck-01/)

  // R4: Persistent SQLite dedup/merge across fluctuating percentages & cooldown expiry
  const a1 = daemon.emitAlert({
    kind: 'quota_low',
    severity: 'warning',
    subsystem: 'quota',
    title: '额度低水位预警：antigravity/7d (19.9%)',
    summary: 'first',
    dedupKey: 'quota_low:antigravity/7d',
    nowMs
  })
  const a2 = daemon.emitAlert({
    kind: 'quota_low',
    severity: 'warning',
    subsystem: 'quota',
    title: '额度低水位预警：antigravity/7d (19.5%)',
    summary: 'second after cooldown',
    dedupKey: 'quota_low:antigravity/7d',
    nowMs: nowMs + 120_000
  })
  assert.equal(a2.alert_id, a1.alert_id, 'Duplicate unacked alert must merge in place rather than inserting a second row')
  assert.equal(a2.deduplicated, true)
  assert.equal(a2.occurrence_count, 2)
  const quotaRows = db.prepare("SELECT COUNT(*) as n FROM jarvis_butler_alerts WHERE kind = 'quota_low'").get().n
  assert.equal(quotaRows, 1)

  // R4: Auto-expiry of info alerts (>2h) & expired pending confirmations
  db.prepare('INSERT INTO jarvis_pending_confirmations VALUES (?, ?, ?)').run('nonce-stale-1', 'pending', nowMs - 60_000)
  const hygiene = daemon.maintainAlertAndConfirmationHygiene({nowMs: nowMs + 3 * 3600_000})
  assert.ok(hygiene.expired_info_alerts >= 1)
  assert.equal(hygiene.expired_pending_confirmations, 1)
  const cfmStatus = db.prepare("SELECT status FROM jarvis_pending_confirmations WHERE nonce = 'nonce-stale-1'").get().status
  assert.equal(cfmStatus, 'expired')

  // R5: Configurable backlog_hold via personalPolicyStore
  assert.equal(daemon.getDispatchHoldState().active, false)
  assert.equal(assertButlerNeverResumesRound11OrBacklog({drainHubQueue: true}, {personalPolicyStore: policyStore}), true)
  policyStore.savePolicy({backlog_hold: {active: true, label: '临时手工锁单'}})
  assert.equal(daemon.getDispatchHoldState().active, true)
  assert.throws(
    () => assertButlerNeverResumesRound11OrBacklog({drainHubQueue: true}, {personalPolicyStore: policyStore}),
    err => err?.code === 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN' && err?.status === 409
  )
  policyStore.savePolicy({backlog_hold: {active: false}})
  assert.equal(daemon.getDispatchHoldState().active, false)
})
