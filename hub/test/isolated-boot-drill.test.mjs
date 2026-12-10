import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {
  BOOT_DRILL_SCHEMA_VERSION,
  PRODUCTION_HUB_PORT,
  REQUIRED_SQLITE_TABLES,
  formatBootDrillReport,
  runIsolatedBootDrill,
  sanitizeLogText
} from '../src/isolated-boot-drill.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HUB_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(HUB_ROOT, '..')
const CLI_SCRIPT = path.join(HUB_ROOT, 'scripts', 'isolated-boot-drill.mjs')

test('isolated boot drill succeeds end-to-end against candidate Hub, verifies defaults/SQLite/RBAC/zero-outbound, and cleans up', async () => {
  const report = await runIsolatedBootDrill({
    repoRoot: REPO_ROOT,
    skipLiveHub: true
  })

  assert.equal(report.schema_version, BOOT_DRILL_SCHEMA_VERSION)
  assert.equal(report.ok, true, `Expected PASS, got failure: ${JSON.stringify(report.failure, null, 2)}`)
  assert.equal(report.verdict, 'PASS')
  assert.equal(report.failure, null)

  // Port & config isolation
  assert.ok(Number.isInteger(report.isolation.drill_port) && report.isolation.drill_port > 0)
  assert.notEqual(report.isolation.drill_port, PRODUCTION_HUB_PORT)
  assert.equal(report.isolation.config_mode, '0600')
  assert.equal(report.isolation.external_channels_disabled, true)
  assert.equal(report.isolation.paths_isolated_from_main, true)

  // /health + /v2/state assertions
  assert.equal(report.assertions.health.status_code, 200)
  assert.equal(report.assertions.health.hub_ok, true)
  assert.equal(report.assertions.health.has_component_details, true)
  assert.equal(report.assertions.health.has_task_watchdog, true)
  assert.equal(report.assertions.health.has_anomaly_digest, true)
  assert.equal(report.assertions.health.v2_state_under_20kb, true)
  assert.ok(report.assertions.health.v2_state_bytes > 0 && report.assertions.health.v2_state_bytes < 20480)

  // SQLite migration & tables
  const expectedTableCount = Object.values(REQUIRED_SQLITE_TABLES).flat().length
  assert.equal(report.assertions.sqlite.user_version, 1)
  assert.equal(report.assertions.sqlite.journal_mode, 'wal')
  assert.equal(report.assertions.sqlite.tables_verified_count, expectedTableCount)
  assert.deepEqual(report.assertions.sqlite.missing_tables, [])

  // Default states
  assert.equal(report.assertions.defaults.anomaly_notify_enabled, false)
  assert.equal(report.assertions.defaults.anomaly_consumer_health, 'disabled')
  assert.equal(report.assertions.defaults.memory_injection_enabled, true)
  assert.equal(report.assertions.defaults.telemetry_enabled, true)
  assert.equal(report.assertions.defaults.candidates_enabled, true)
  assert.equal(report.assertions.defaults.watchdog_non_destructive, true)
  assert.equal(report.assertions.defaults.unconfirmed_candidate_isolated, true)
  assert.equal(report.assertions.defaults.candidate_ro_plaintext_hidden, true)

  // RBAC
  assert.ok(report.assertions.rbac.unauth_blocked >= 4)
  assert.ok(report.assertions.rbac.ro_writes_blocked >= 6)
  assert.equal(report.assertions.rbac.ro_reads_allowed, true)
  assert.equal(report.assertions.rbac.exec_writes_allowed, true)
  assert.equal(report.assertions.rbac.cross_origin_blocked, true)

  // Zero outbound push
  assert.equal(report.assertions.zero_outbound_push.consumer_enabled, false)
  assert.equal(report.assertions.zero_outbound_push.channel_configured, false)
  assert.equal(report.assertions.zero_outbound_push.consumer_sent, 0)
  assert.equal(report.assertions.zero_outbound_push.deliveries_rows, 0)
  assert.equal(report.assertions.zero_outbound_push.alert_rows, 0)
  assert.equal(report.assertions.zero_outbound_push.secretary_notified, false)
  assert.equal(report.assertions.zero_outbound_push.mock_magpie_writes, 0)

  // Clean shutdown & temp directory removal
  assert.equal(report.cleanup.process_exited, true)
  assert.equal(report.cleanup.exit_code, 0)
  assert.equal(report.cleanup.forced_kill, false)
  assert.equal(report.cleanup.process_alive_after, false)
  assert.equal(report.cleanup.tmp_removed, true)
  assert.equal(report.cleanup.tmp_exists_after, false)
  assert.equal(fs.existsSync(report.isolation.tmp_root), false)

  // Zero-touch verification
  assert.equal(report.zero_touch.ok, true)
  assert.equal(report.zero_touch.port_isolated, true)

  const formatted = formatBootDrillReport(report)
  assert.match(formatted, /\[isolated-boot-drill\] PASS/)
  assert.match(formatted, /零触碰证明: ok=true/)
})

test('isolated boot drill rejects production port 42861 before spawning or creating temp files', async () => {
  const report = await runIsolatedBootDrill({
    repoRoot: REPO_ROOT,
    port: PRODUCTION_HUB_PORT,
    skipLiveHub: true
  })

  assert.equal(report.ok, false)
  assert.equal(report.verdict, 'FAIL')
  assert.equal(report.failure?.step, 'preflight_snapshot')
  assert.equal(report.failure?.code, 'FORBIDDEN_PRODUCTION_PORT')
  assert.match(String(report.failure?.expected || ''), /42861/)
  assert.equal(report.isolation.tmp_root, null)
  assert.equal(report.cleanup.tmp_removed, true)
})

test('isolated boot drill strips hostile inherited external-channel and feature-override env vars', () => {
  const res = spawnSync(process.execPath, [CLI_SCRIPT, '--skip-live-hub', '--json'], {
    cwd: HUB_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      AGENT_CONSOLE_WEBHOOK_URL: 'http://127.0.0.1:1/should-never-be-used',
      AGENT_CONSOLE_FEISHU_CHAT_ID: 'oc_should_be_stripped',
      JARVIS_TELEMETRY_ENABLED: '0',
      JARVIS_MEMORY_CANDIDATES_ENABLED: '0'
    }
  })

  assert.equal(res.status, 0, `Expected exit 0, stderr=${res.stderr}\nstdout=${res.stdout}`)
  const report = JSON.parse(res.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.assertions.defaults.telemetry_enabled, true)
  assert.equal(report.assertions.defaults.candidates_enabled, true)
  assert.equal(report.assertions.defaults.anomaly_notify_enabled, false)
  assert.equal(report.assertions.zero_outbound_push.deliveries_rows, 0)
  assert.equal(report.cleanup.tmp_removed, true)
  assert.equal(fs.existsSync(report.isolation.tmp_root), false)
})

test('isolated boot drill reports actionable failure with sanitized logs and cleans up on early Hub crash', () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-drill-crash-test-'))
  const fakeServer = path.join(scratchDir, 'crash-server.mjs')
  try {
    fs.writeFileSync(fakeServer, [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "const cfg = JSON.parse(fs.readFileSync(path.join(process.env.HUB_HOME, 'config.json'), 'utf8'))",
      "console.error('Simulated migration failure with token=' + cfg.token)",
      "console.error('Authorization: Bearer ' + cfg.token)",
      'process.exit(2)'
    ].join('\n'))

    const res = spawnSync(
      process.execPath,
      [CLI_SCRIPT, '--skip-live-hub', '--json', '--server-script', fakeServer],
      {cwd: HUB_ROOT, encoding: 'utf8'}
    )

    assert.notEqual(res.status, 0, 'CLI must exit non-zero on boot failure')
    const report = JSON.parse(res.stdout)
    assert.equal(report.ok, false)
    assert.equal(report.verdict, 'FAIL')
    assert.equal(report.failure?.step, 'boot_candidate_hub')
    assert.ok(report.failure?.expected)
    assert.match(String(report.failure?.actual || ''), /code=2/)
    assert.ok(report.failure?.hint)
    assert.ok(Array.isArray(report.failure?.log_tail) && report.failure.log_tail.length >= 1)

    const joinedLogs = report.failure.log_tail.join('\n')
    assert.match(joinedLogs, /\[REDACTED\]/)
    assert.doesNotMatch(joinedLogs, /Bearer\s+[A-Za-z0-9_-]{20,}/)

    // Temp dir MUST be cleaned up even on failure
    assert.equal(report.cleanup.tmp_removed, true)
    assert.equal(report.cleanup.tmp_exists_after, false)
    assert.equal(fs.existsSync(report.isolation.tmp_root), false)
  } finally {
    fs.rmSync(scratchDir, {recursive: true, force: true})
  }
})

test('isolated boot drill catches missing /health fields, terminates synthetic server, and cleans temp dir', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-drill-badhealth-test-'))
  const fakeServer = path.join(scratchDir, 'bad-health-server.mjs')
  try {
    fs.writeFileSync(fakeServer, [
      "import fs from 'node:fs'",
      "import http from 'node:http'",
      "import path from 'node:path'",
      "import {randomBytes} from 'node:crypto'",
      "const hubHome = process.env.HUB_HOME",
      "const cfg = JSON.parse(fs.readFileSync(path.join(hubHome, 'config.json'), 'utf8'))",
      "const dataDir = path.join(hubHome, 'data')",
      "fs.mkdirSync(dataDir, {recursive: true, mode: 0o700})",
      "fs.writeFileSync(path.join(dataDir, 'dashboard-auth.json'), JSON.stringify({token: randomBytes(32).toString('base64url')}), {mode: 0o600})",
      "fs.chmodSync(path.join(dataDir, 'dashboard-auth.json'), 0o600)",
      "fs.writeFileSync(path.join(dataDir, 'dot-auth.json'), JSON.stringify({token: randomBytes(32).toString('base64url')}), {mode: 0o600})",
      "fs.chmodSync(path.join(dataDir, 'dot-auth.json'), 0o600)",
      "const srv = http.createServer((req, res) => {",
      "  res.writeHead(200, {'Content-Type': 'application/json'})",
      "  res.end(JSON.stringify({components: {hub: true}, build: {pid: process.pid}}))",
      "})",
      "srv.listen(cfg.port, '127.0.0.1')",
      "process.on('SIGTERM', () => srv.close(() => process.exit(0)))"
    ].join('\n'))

    const report = await runIsolatedBootDrill({
      repoRoot: REPO_ROOT,
      serverScript: fakeServer,
      skipLiveHub: true
    })

    assert.equal(report.ok, false)
    assert.equal(report.verdict, 'FAIL')
    assert.equal(report.failure?.step, 'assert_health_contract')
    assert.ok(report.failure?.expected)
    assert.ok(report.failure?.hint)
    assert.equal(report.cleanup.process_exited, true)
    assert.equal(report.cleanup.process_alive_after, false)
    assert.equal(report.cleanup.tmp_removed, true)
    assert.equal(fs.existsSync(report.isolation.tmp_root), false)

    const formatted = formatBootDrillReport(report)
    assert.match(formatted, /\[isolated-boot-drill\] FAIL/)
    assert.match(formatted, /失败定位（可行动诊断）/)
    assert.match(formatted, /assert_health_contract/)
  } finally {
    fs.rmSync(scratchDir, {recursive: true, force: true})
  }
})

test('isolated boot drill detects live Hub mutation during zero-touch verification', async () => {
  let probeCall = 0
  const mockFetch = async url => {
    const u = String(url)
    if (u.endsWith('/api/console/me')) {
      probeCall += 1
      const pid = probeCall === 1 ? 11111 : 22222
      return new Response(JSON.stringify({
        authenticated: true,
        mode: 'exec',
        build: {pid, started_at: '2026-01-01T00:00:00.000Z', head: '7ee2ff4', disk_head: '23cb3f7', reload_needed: true}
      }), {status: 200, headers: {'Content-Type': 'application/json'}})
    }
    if (u.endsWith('/health')) {
      const pid = probeCall === 1 ? 11111 : 22222
      return new Response(JSON.stringify({
        health_status: 'ok',
        components: {hub: true, magpie: true},
        build: {pid, started_at: '2026-01-01T00:00:00.000Z', head: '7ee2ff4', disk_head: '23cb3f7', reload_needed: true}
      }), {status: 200, headers: {'Content-Type': 'application/json'}})
    }
    return new Response('{}', {status: 404})
  }

  const report = await runIsolatedBootDrill({
    repoRoot: REPO_ROOT,
    liveHubUrl: 'http://127.0.0.1:42861',
    liveHubToken: 'synthetic-live-probe-token-for-mock-fetch-1234',
    skipLiveHub: false,
    fetchImpl: mockFetch
  })

  assert.equal(report.ok, false)
  assert.equal(report.failure?.step, 'assert_zero_touch')
  assert.equal(report.failure?.code, 'ZERO_TOUCH_VIOLATION')
  assert.equal(report.zero_touch.ok, false)
  assert.equal(report.zero_touch.live_hub.unchanged, false)
  assert.ok(report.zero_touch.live_hub.diff.some(d => d.includes('build.pid')))
  assert.equal(report.cleanup.tmp_removed, true)
  assert.equal(fs.existsSync(report.isolation.tmp_root), false)
})

test('sanitizeLogText redacts explicit secrets, bearer tokens, and key prefixes', () => {
  const fakeKey = ['sk', 'SyntheticKeyValue123456'].join('-')
  const fakeTok = 'mySuperSecretDrillTokenValue9876543210'
  const lines = sanitizeLogText([
    `booting with token=${fakeTok}`,
    `Authorization: Bearer ${fakeTok}`,
    `vendor key leaked ${fakeKey}`,
    'clean normal line'
  ].join('\n'), [fakeTok])

  const joined = lines.join('\n')
  assert.doesNotMatch(joined, new RegExp(fakeTok))
  assert.doesNotMatch(joined, new RegExp(fakeKey))
  assert.match(joined, /\[REDACTED\]/)
  assert.match(joined, /clean normal line/)
})

test('isolated boot drill rejects tmpBaseDir inside repository and CLI --help exits 0', async () => {
  const report = await runIsolatedBootDrill({
    repoRoot: REPO_ROOT,
    tmpBaseDir: path.join(REPO_ROOT, 'hub'),
    skipLiveHub: true
  })
  assert.equal(report.ok, false)
  assert.equal(report.failure?.step, 'prepare_isolation')
  assert.equal(report.cleanup.tmp_removed, true)
  assert.equal(fs.existsSync(report.isolation.tmp_root), false)

  const helpRes = spawnSync(process.execPath, [CLI_SCRIPT, '--help'], {cwd: HUB_ROOT, encoding: 'utf8'})
  assert.equal(helpRes.status, 0)
  assert.match(helpRes.stdout, /release:boot-drill/)
})
