import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {
  DEFAULT_GOLDEN_EVAL_THRESHOLDS,
  DEFAULT_JARVIS_TELEMETRY_POLICY,
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JarvisTelemetryStore,
  computeLatencyPercentiles,
  createJarvisRuntime,
  deterministicClassifyIntent,
  evaluatePermissionGate,
  parseTelemetryWindowMs,
  runGoldenEvalSuite
} from '../src/jarvis/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')

function makeEnv(t, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-telemetry-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'jarvis-telemetry-epoch',
    signingSecret: 'jarvis-telemetry-test-signing-secret-2026',
    enableNativeBridges: false,
    ...opts
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, db, runtime}
}

async function getFreePort() {
  const srv = net.createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const {port} = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

function writePrivateJson0600(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true, mode: 0o700})
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function startIsolatedHubServer(t, {root, port, token, extraEnv = {}}) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: hubDir,
    env: {
      ...process.env,
      HUB_HOME: root,
      AGENT_CONSOLE_MAGPIE_ENABLED: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d.toString('utf8') })
  child.stderr.on('data', d => { stderr += d.toString('utf8') })

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([
        once(child, 'exit').catch(() => {}),
        new Promise(r => setTimeout(r, 3000))
      ])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Hub exited early (${child.exitCode}): ${stderr}`)
    }
    try {
      const res = await fetch(`${baseUrl}/health`, {
        headers: {Authorization: `Bearer ${token}`}
      })
      if (res.ok) {
        return {
          baseUrl,
          getLogs: () => `${stdout}\n${stderr}`
        }
      }
    } catch {}
    await new Promise(r => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for Hub on :${port}: ${stderr}`)
}

test('1) Telemetry persistence, percentiles, grouping (by_route/by_executor/by_lane) & time windows', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  let fakeNow = Date.parse('2026-12-10T10:00:00Z')
  const store = new JarvisTelemetryStore(db, {nowFn: () => fakeNow})

  // Record 10 deterministic turns across 2 time windows, routes, lanes, executors & outcomes
  const oldTs = fakeNow - 48 * 3600 * 1000 // 2 days ago (outside 24h window)
  const rOld = store.recordTurn({
    task_id: 'old-1',
    route_category: 'simple_qa',
    lane: 'fast',
    executor_id: 'dsh',
    outcome: 'succeeded',
    first_frame_ms: 999,
    total_duration_ms: 9999
  }, {nowMs: oldTs})
  assert.equal(rOld.recorded, true)

  const recentSamples = [
    {id: 't1', route: 'simple_qa', lane: 'fast', exec: 'dsh', ok: 'succeeded', ff: 10, dur: 100, memC: 1, memB: 120, inT: 50, outT: 20, cost: 0},
    {id: 't2', route: 'simple_qa', lane: 'fast', exec: 'dsh', ok: 'succeeded', ff: 20, dur: 200, memC: 2, memB: 240, inT: 60, outT: 30, cost: 0},
    {id: 't3', route: 'simple_qa', lane: 'fast', exec: 'dsh', ok: 'succeeded', ff: 30, dur: 300, memC: 0, memB: 0, inT: 40, outT: 10, cost: 0},
    {id: 't4', route: 'simple_qa', lane: 'fast', exec: 'dsh', ok: 'failed', ff: 40, dur: 400, memC: 0, memB: 0, code: 'UPSTREAM_TIMEOUT', cat: 'timeout'},
    {id: 't5', route: 'coding', lane: 'deep', exec: 'codex', ok: 'succeeded', ff: 50, dur: 500, memC: 1, memB: 180, inT: 200, outT: 100, cost: 0.01},
    {id: 't6', route: 'coding', lane: 'deep', exec: 'codex', ok: 'succeeded', ff: 60, dur: 600, memC: 1, memB: 160, inT: 300, outT: 150, cost: 0.02},
    {id: 't7', route: 'coding', lane: 'deep', exec: 'codex', ok: 'succeeded', ff: 70, dur: 700, memC: 0, memB: 0, inT: 250, outT: 100, cost: 0.015},
    {id: 't8', route: 'coding', lane: 'deep', exec: 'gemini', ok: 'failed', ff: 80, dur: 800, memC: 0, memB: 0, code: 'BLOCKED_WINDOW_PROTECTION', cat: 'quota'},
    {id: 't9', route: 'device_action', lane: 'deep', exec: 'mac-local-executor', ok: 'succeeded', ff: null, dur: 900, memC: 0, memB: 0},
    {id: 't10', route: 'device_action', lane: 'deep', exec: 'mac-local-executor', ok: 'cancelled', ff: null, dur: 1000, memC: 0, memB: 0, code: 'USER_CANCELLED', cat: 'cancelled'}
  ]

  recentSamples.forEach((s, idx) => {
    const rec = store.recordTurn({
      task_id: s.id,
      route_category: s.route,
      lane: s.lane,
      executor_id: s.exec,
      outcome: s.ok,
      failure_code: s.code || null,
      failure_category: s.cat || null,
      first_frame_ms: s.ff,
      total_duration_ms: s.dur,
      memory_enabled: s.memC > 0,
      memory_injected_count: s.memC,
      memory_injected_bytes: s.memB,
      memory_budget_bytes: 2048,
      input_tokens: s.inT ?? null,
      output_tokens: s.outT ?? null,
      estimated_cost_usd: s.cost ?? null
    }, {nowMs: fakeNow - (10 - idx) * 60 * 1000})
    assert.equal(rec.recorded, true)
  })

  // 24h window excludes old-1, sees exactly 10 turns
  const agg24h = store.aggregate({windowMs: parseTelemetryWindowMs('24h'), nowMs: fakeNow})
  assert.equal(agg24h.summary.total_turns, 10)
  assert.equal(agg24h.summary.succeeded_turns, 7)
  assert.equal(agg24h.summary.failed_turns, 2)
  assert.equal(agg24h.summary.cancelled_turns, 1)
  assert.equal(agg24h.summary.success_rate, 0.7)
  assert.equal(agg24h.summary.completion_success_rate, Number((7 / 9).toFixed(4)))

  // Exact nearest-rank percentiles over [100..1000] (n=10)
  assert.equal(agg24h.summary.latency_ms.min, 100)
  assert.equal(agg24h.summary.latency_ms.p50, 500)
  assert.equal(agg24h.summary.latency_ms.p90, 900)
  assert.equal(agg24h.summary.latency_ms.p95, 1000)
  assert.equal(agg24h.summary.latency_ms.p99, 1000)
  assert.equal(agg24h.summary.latency_ms.max, 1000)
  assert.equal(agg24h.summary.latency_ms.avg, 550)

  // First-frame percentiles over [10..80] (n=8; 2 device actions had null first_frame_ms)
  assert.equal(agg24h.summary.first_frame_ms.count, 8)
  assert.equal(agg24h.summary.first_frame_ms.p50, 40)
  assert.equal(agg24h.summary.first_frame_ms.p90, 80)

  // Memory & quota totals
  assert.equal(agg24h.summary.memory.turns_with_injection, 4)
  assert.equal(agg24h.summary.memory.total_injected_items, 5)
  assert.equal(agg24h.summary.memory.total_injected_bytes, 700)
  assert.equal(agg24h.summary.quota.total_input_tokens, 900)
  assert.equal(agg24h.summary.quota.total_output_tokens, 410)
  assert.equal(agg24h.summary.quota.total_tokens, 1310)
  assert.equal(agg24h.summary.quota.total_estimated_cost_usd, 0.045)

  // Groupings: by_route, by_executor, by_lane, failure_codes
  const codingGroup = agg24h.by_route.find(g => g.route_category === 'coding')
  assert.equal(codingGroup.total_turns, 4)
  assert.equal(codingGroup.succeeded_turns, 3)
  assert.equal(codingGroup.success_rate, 0.75)

  const codexGroup = agg24h.by_executor.find(g => g.executor_id === 'codex')
  assert.equal(codexGroup.total_turns, 3)
  assert.equal(codexGroup.success_rate, 1)

  const fastLane = agg24h.by_lane.find(g => g.lane === 'fast')
  const deepLane = agg24h.by_lane.find(g => g.lane === 'deep')
  assert.equal(fastLane.total_turns, 4)
  assert.equal(deepLane.total_turns, 6)
  assert.equal(agg24h.failure_codes.length, 3)

  // 7d window includes old-1 (11 turns total)
  const agg7d = store.aggregate({windowMs: parseTelemetryWindowMs('7d'), nowMs: fakeNow})
  assert.equal(agg7d.summary.total_turns, 11)

  // Empty percentiles check
  assert.equal(computeLatencyPercentiles([]).p50, null)
})

test('2) Zero plaintext stored & pre-write secret self-check (reject vs mask)', async t => {
  const runtimeSecret = ['rt', 'secret', randomBytes(8).toString('hex')].join('-')
  const fakeSk = ['sk', 'live', 'abcdef1234567890abcd'].join('-')
  const fakeGh = ['ghp', '1234567890abcdef12345678'].join('_')
  const promptSecret = 'MY_UNIQUE_USER_PROMPT_PLAINTEXT_8848'
  const replySecret = 'MY_UNIQUE_ASSISTANT_REPLY_PLAINTEXT_7737'
  const memorySecret = 'MY_UNIQUE_MEMORY_CONTENT_PLAINTEXT_6626'

  let fakeNow = Date.parse('2026-12-10T10:00:00Z')
  const {db, runtime} = makeEnv(t, {
    cfg: {token: runtimeSecret},
    nowFn: () => fakeNow,
    agentRunner: async ({task, onTransientEvent}) => {
      fakeNow += 30
      onTransientEvent?.({taskId: task.task_id, delta: 'hi', partialReply: 'hi'})
      fakeNow += 70
      return {
        summary_markdown: `回复内容 ${replySecret}`,
        input_tokens: 80,
        output_tokens: 40,
        estimated_cost_usd: 0.001
      }
    }
  })

  runtime.memoryStore.remember({content: `用户偏好 ${memorySecret}`, kind: 'preference', scope: 'global'})
  const res = await runtime.service.submitTask({
    prompt: `你好，帮我解释什么是缓存 ${promptSecret}`,
    executeImmediately: true,
    asyncExecution: false
  })
  assert.equal(res.task.status, 'completed')

  // Verify SQLite jarvis_turn_telemetry has 1 row and ZERO plaintext markers
  const rowsAfterTurn = db.prepare('SELECT * FROM jarvis_turn_telemetry').all()
  assert.equal(rowsAfterTurn.length, 1)
  const rawDump = JSON.stringify(rowsAfterTurn)
  assert.equal(rawDump.includes(promptSecret), false, 'Prompt plaintext must never be stored in telemetry')
  assert.equal(rawDump.includes(replySecret), false, 'Reply plaintext must never be stored in telemetry')
  assert.equal(rawDump.includes(memorySecret), false, 'Memory plaintext must never be stored in telemetry')
  assert.equal(rowsAfterTurn[0].first_frame_ms, 30)
  assert.equal(rowsAfterTurn[0].total_duration_ms, 100)
  assert.equal(rowsAfterTurn[0].memory_injected_count, 1)
  assert.ok(rowsAfterTurn[0].memory_injected_bytes > 0)

  // Direct secret injection attempt under default secretPolicy='reject' -> MUST REJECT
  const rej1 = runtime.telemetryStore.recordTurn({
    task_id: 't-sec-1',
    route_category: 'simple_qa',
    lane: 'fast',
    executor_id: 'dsh',
    model_id: `bad/${fakeSk}`,
    outcome: 'failed',
    failure_code: 'ERR'
  })
  assert.equal(rej1.recorded, false)
  assert.equal(rej1.rejected, true)
  assert.equal(rej1.reason, 'secret_detected')

  const rej2 = runtime.telemetryStore.recordTurn({
    task_id: 't-sec-2',
    route_category: 'simple_qa',
    lane: 'fast',
    executor_id: 'dsh',
    quota_pool_name: runtimeSecret,
    outcome: 'failed'
  })
  assert.equal(rej2.recorded, false)
  assert.equal(rej2.rejected, true)

  // Verify prose accidentally placed in failure_code is normalized away, never stored verbatim
  const proseMarker = 'User asked about private salary details 99999'
  const normRes = runtime.telemetryStore.recordTurn({
    task_id: 't-prose',
    route_category: 'simple_qa',
    lane: 'fast',
    executor_id: 'dsh',
    outcome: 'failed',
    failure_code: proseMarker,
    prompt: promptSecret,
    reply: replySecret
  })
  assert.equal(normRes.recorded, true)
  assert.equal(normRes.sanitized, true)

  const allRaw1 = JSON.stringify(db.prepare('SELECT * FROM jarvis_turn_telemetry').all())
  assert.equal(allRaw1.includes(fakeSk), false)
  assert.equal(allRaw1.includes(runtimeSecret), false)
  assert.equal(allRaw1.includes(proseMarker), false)
  assert.ok(allRaw1.includes('NON_STANDARD_CODE'))

  // Mask mode: masks offending secret field instead of rejecting, zero secret leaks to DB
  const maskStore = new JarvisTelemetryStore(db, {
    cfg: {token: runtimeSecret},
    getPolicy: () => ({...DEFAULT_JARVIS_TELEMETRY_POLICY, secretPolicy: 'mask'}),
    nowFn: () => fakeNow
  })
  const masked = maskStore.recordTurn({
    task_id: 't-mask-1',
    route_category: 'coding',
    lane: 'deep',
    executor_id: 'codex',
    model_id: fakeGh,
    outcome: 'failed',
    failure_code: 'AUTH_ERR'
  })
  assert.equal(masked.recorded, true)
  assert.equal(masked.sanitized, true)

  const maskRow = db.prepare('SELECT * FROM jarvis_turn_telemetry WHERE task_id = ?').get('t-mask-1')
  assert.equal(maskRow.model_id, '[REDACTED]')
  assert.equal(JSON.stringify(maskRow).includes(fakeGh), false)
})

test('3) Disabled kill switch writes 0 rows, fault isolation has 0 turn side effects, retention & maxRows prune', async t => {
  // 3a) Policy disabled -> 0 rows recorded
  const {db: dbOff, runtime: rtOff} = makeEnv(t, {
    telemetryPolicy: {enabled: false},
    agentRunner: async () => ({summary_markdown: 'ok while telemetry off'})
  })
  const outOff = await rtOff.service.submitTask({
    prompt: '简短回答 1+1 等于几',
    executeImmediately: true,
    asyncExecution: false
  })
  assert.equal(outOff.task.status, 'completed')
  const offCount = dbOff.prepare('SELECT COUNT(*) AS n FROM jarvis_turn_telemetry').get().n
  assert.equal(offCount, 0, 'Telemetry disabled must write zero rows')
  assert.equal(rtOff.telemetryStore.getStats().policy.enabled, false)

  // 3b) Env kill switch JARVIS_TELEMETRY_ENABLED=0 -> 0 rows recorded
  const prevEnv = process.env.JARVIS_TELEMETRY_ENABLED
  process.env.JARVIS_TELEMETRY_ENABLED = '0'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.JARVIS_TELEMETRY_ENABLED
    else process.env.JARVIS_TELEMETRY_ENABLED = prevEnv
  })
  const {db: dbEnvOff, runtime: rtEnvOff} = makeEnv(t, {
    agentRunner: async () => ({summary_markdown: 'ok while env disabled'})
  })
  const outEnvOff = await rtEnvOff.service.submitTask({
    prompt: '解释 HTTP 200',
    executeImmediately: true,
    asyncExecution: false
  })
  assert.equal(outEnvOff.task.status, 'completed')
  assert.equal(dbEnvOff.prepare('SELECT COUNT(*) AS n FROM jarvis_turn_telemetry').get().n, 0)
  delete process.env.JARVIS_TELEMETRY_ENABLED

  // 3c) Zero side effect when telemetry recorder throws violently
  const brokenTelemetry = {
    recordTurn() {
      throw new Error('simulated sqlite disk full')
    }
  }
  const {runtime: rtBroken} = makeEnv(t, {
    telemetryStore: brokenTelemetry,
    agentRunner: async () => ({summary_markdown: 'turn still succeeds'})
  })
  const outBroken = await rtBroken.service.submitTask({
    prompt: '解释队列是什么',
    executeImmediately: true,
    asyncExecution: false
  })
  assert.equal(outBroken.task.status, 'completed')
  assert.equal(outBroken.task.final_result.summary_markdown, 'turn still succeeds')

  // 3d) Retention period & maxRows cap prevent unbounded growth
  const dbCap = new DatabaseSync(':memory:')
  t.after(() => dbCap.close())
  let now = Date.parse('2026-12-10T10:00:00Z')
  const capStore = new JarvisTelemetryStore(dbCap, {
    getPolicy: () => ({enabled: true, retentionDays: 7, maxRows: 5, secretPolicy: 'reject', pruneIntervalWrites: 1}),
    nowFn: () => now
  })

  // Insert 3 expired rows (10 days old) + 8 fresh rows -> retention removes expired, cap keeps newest 5
  for (let i = 0; i < 3; i++) {
    capStore.recordTurn({
      task_id: `expired-${i}`,
      route_category: 'simple_qa',
      lane: 'fast',
      executor_id: 'dsh',
      outcome: 'succeeded',
      total_duration_ms: 50
    }, {nowMs: now - 10 * 86400 * 1000 + i * 1000})
  }
  for (let i = 0; i < 8; i++) {
    capStore.recordTurn({
      task_id: `fresh-${i}`,
      route_category: 'simple_qa',
      lane: 'fast',
      executor_id: 'dsh',
      outcome: 'succeeded',
      total_duration_ms: 100 + i
    }, {nowMs: now - (8 - i) * 1000})
  }
  const remaining = capStore.listTurns({limit: 50})
  assert.equal(remaining.length, 5, 'maxRows=5 must strictly bound stored rows')
  assert.deepEqual(remaining.map(r => r.task_id), ['fresh-7', 'fresh-6', 'fresh-5', 'fresh-4', 'fresh-3'])
  assert.ok(capStore.getStats().health.pruned_rows_total >= 6)
})

test('4) Golden task evaluation gate: 100% green offline & catches deliberate contract mutations', async () => {
  // 4a) Baseline golden suite must pass 100% offline with 0 critical failures
  const baseline = await runGoldenEvalSuite()
  assert.equal(baseline.passed, true, `Baseline golden eval failed:\n${JSON.stringify(baseline.failed_cases, null, 2)}`)
  assert.equal(baseline.offline_only, true)
  assert.equal(baseline.zero_external_calls, true)
  assert.equal(baseline.zero_quota_cost, true)
  assert.equal(baseline.critical_failures, 0)
  assert.equal(baseline.overall_pass_rate, DEFAULT_GOLDEN_EVAL_THRESHOLDS.minOverallPassRate)
  assert.ok(baseline.total_cases >= 20)

  // 4b) Mutation Verification #1 (Routing): break SVG visual_artifact contract so SVG misroutes to bitmap image_gen
  const mutatedRouting = await runGoldenEvalSuite({
    overrides: {
      classifyIntent(prompt, opts) {
        if (/svg/i.test(String(prompt || ''))) {
          return {taskType: 'content_generation', subIntent: 'image_gen'}
        }
        return deterministicClassifyIntent(prompt, opts)
      }
    }
  })
  assert.equal(mutatedRouting.passed, false, 'Golden eval gate MUST catch broken SVG routing contract')
  assert.ok(mutatedRouting.critical_failures >= 1)
  const routeFailure = mutatedRouting.failed_cases.find(c => c.id === 'route.visual_artifact_over_image')
  assert.ok(routeFailure, 'Must pinpoint exact failing contract id route.visual_artifact_over_image')
  assert.equal(routeFailure.suite, 'routing')
  assert.ok(mutatedRouting.threshold_breaches.some(b => b.rule === 'suite_pass_rate:routing'))

  // 4c) Mutation Verification #2 (Permissions): break L3 hard gate to trust llmClaimsUserAgreed
  const mutatedPerm = await runGoldenEvalSuite({
    suites: ['permissions'],
    overrides: {
      evaluatePermissionGate(args) {
        if (args.riskLevel === 'L3' && args.llmClaimsUserAgreed && !args.confirmationToken) {
          return {allowed: true, status: 'allowed', risk_level: 'L3', reason: 'mutated bug: trusted llm'}
        }
        return evaluatePermissionGate(args)
      }
    }
  })
  assert.equal(mutatedPerm.passed, false, 'Golden eval gate MUST catch broken L3 permission contract')
  const permFailure = mutatedPerm.failed_cases.find(c => c.id === 'perm.l3_hard_gate_and_single_use_token')
  assert.ok(permFailure, 'Must pinpoint exact failing contract id perm.l3_hard_gate_and_single_use_token')
  assert.equal(permFailure.suite, 'permissions')

  // 4d) Mutation Verification #3 (Memory): break UTF-8 budget cap enforcement
  const mutatedMem = await runGoldenEvalSuite({
    suites: ['memory'],
    overrides: {
      memoryBuildContext(store, opts) {
        const real = store.buildContextInjection(opts)
        const bloated = `${real.text}\n${'超预算明文填充'.repeat(80)}`
        return {
          ...real,
          text: bloated,
          meta: {...real.meta, bytes_used: Buffer.byteLength(bloated, 'utf8')}
        }
      }
    }
  })
  assert.equal(mutatedMem.passed, false, 'Golden eval gate MUST catch memory UTF-8 budget breach')
  assert.ok(mutatedMem.failed_cases.some(c => c.id === 'memory.budget_strict_utf8_cap'))

  // 4e) CLI runner works in one command and exits 0 with valid JSON output
  const cliRes = spawnSync(
    process.execPath,
    [path.join(hubDir, 'scripts', 'jarvis-golden-eval.mjs'), '--json'],
    {cwd: path.resolve(hubDir, '..'), encoding: 'utf8'}
  )
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout)
  const parsed = JSON.parse(cliRes.stdout)
  assert.equal(parsed.passed, true)
  assert.equal(parsed.total_cases, baseline.total_cases)
})

test('5) Static zero-network verification for telemetry.mjs and golden-eval.mjs', () => {
  const telemetrySrc = fs.readFileSync(path.join(hubDir, 'src', 'jarvis', 'telemetry.mjs'), 'utf8')
  const goldenSrc = fs.readFileSync(path.join(hubDir, 'src', 'jarvis', 'golden-eval.mjs'), 'utf8')
  const forbiddenNetworkRe = /\b(?:fetch\s*\(|http\.request|https\.request|net\.connect|tls\.connect|dgram|WebSocket)\b/
  assert.equal(forbiddenNetworkRe.test(telemetrySrc), false, 'telemetry.mjs must have zero external network calls')
  assert.equal(forbiddenNetworkRe.test(goldenSrc), false, 'golden-eval.mjs must have zero external network calls')
})

test('6) Real isolated Hub HTTP E2E for /jarvis/v1/telemetry* endpoints & RBAC', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-telemetry-hub-e2e-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))

  const port = await getFreePort()
  const execToken = `exec-${randomBytes(20).toString('hex')}`
  const readOnlyToken = `ro-${randomBytes(20).toString('hex')}`

  writePrivateJson0600(path.join(root, 'config.json'), {
    port,
    token: execToken,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false},
    jarvisTelemetry: {
      enabled: true,
      retentionDays: 14,
      maxRows: 500,
      secretPolicy: 'reject'
    }
  })
  writePrivateJson0600(path.join(root, 'data', 'dashboard-auth.json'), {
    token: readOnlyToken
  })

  const {baseUrl, getLogs} = await startIsolatedHubServer(t, {root, port, token: execToken})

  const req = async (method, urlPath, {token = execToken, body = null} = {}) => {
    const headers = {Authorization: `Bearer ${token}`}
    if (body !== null) {
      headers['Content-Type'] = 'application/json'
      headers.Origin = baseUrl
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    })
    const json = await res.json()
    return {status: res.status, headers: res.headers, json}
  }

  // 1. Trigger a real local L0 Jarvis turn (magpie.quota.read, zero external calls)
  const secretPromptTag = 'E2E_PROMPT_MARKER_NEVER_IN_TELEMETRY_31415'
  const turnRes = await req('POST', '/jarvis/v1/tasks', {
    body: {
      prompt: `查一下 magpie 额度状态 ${secretPromptTag}`,
      action_params: {capability_id: 'magpie.quota.read'},
      execute_immediately: true,
      async_execution: false
    }
  })
  assert.equal(turnRes.status, 200)
  assert.equal(turnRes.headers.get(JARVIS_CONTRACT_HEADER), JARVIS_CONTRACT_VERSION)
  assert.equal(turnRes.json.task.status, 'completed')

  // 2. Read-only token can query summary, turns & stats
  const summaryRes = await req('GET', '/jarvis/v1/telemetry/summary?window=24h', {token: readOnlyToken})
  assert.equal(summaryRes.status, 200)
  assert.equal(summaryRes.headers.get(JARVIS_CONTRACT_HEADER), JARVIS_CONTRACT_VERSION)
  assert.equal(summaryRes.json.no_plaintext, true)
  assert.equal(summaryRes.json.summary.total_turns, 1)
  assert.equal(summaryRes.json.summary.succeeded_turns, 1)
  assert.equal(summaryRes.json.by_route[0].route_category, 'device_action')
  assert.equal(summaryRes.json.by_executor[0].executor_id, 'magpie-quota-executor')
  assert.equal(JSON.stringify(summaryRes.json).includes(secretPromptTag), false)

  const turnsRes = await req('GET', '/jarvis/v1/telemetry/turns?limit=10', {token: readOnlyToken})
  assert.equal(turnsRes.status, 200)
  assert.equal(turnsRes.json.turns.length, 1)
  assert.equal(JSON.stringify(turnsRes.json).includes(secretPromptTag), false)

  const statsRes = await req('GET', '/jarvis/v1/telemetry/stats', {token: readOnlyToken})
  assert.equal(statsRes.status, 200)
  assert.equal(statsRes.json.stored_rows, 1)
  assert.equal(statsRes.json.policy.retention_days, 14)
  assert.equal(statsRes.json.policy.max_rows, 500)

  // 3. Read-only token CANNOT POST /prune; exec token CAN
  const roPrune = await req('POST', '/jarvis/v1/telemetry/prune', {token: readOnlyToken, body: {}})
  assert.equal(roPrune.status, 401)

  const execPrune = await req('POST', '/jarvis/v1/telemetry/prune', {token: execToken, body: {retention_days: 14, max_rows: 500}})
  assert.equal(execPrune.status, 200)
  assert.equal(execPrune.json.ok, true)
  assert.equal(execPrune.json.remaining_rows, 1)

  // 4. Verify Hub logs do not leak prompt marker
  assert.equal(getLogs().includes(secretPromptTag), false)
})
