import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  BLIND_DEFAULT_CONFIG,
  DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS,
  DEFAULT_PARALLEL_MAX_CONCURRENCY,
  ExecutorRegistry,
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JARVIS_FIXTURES_DIR,
  JARVIS_PRIMARY_DEFS,
  JARVIS_STATUSES,
  anonymizeBlindOutputs,
  appendAuditEvent,
  computeActionScopeSha256,
  createBlindIsolationPackets,
  detectSplitBypass,
  ensureAuditEventsTable,
  evaluateCloudEgress,
  evaluateOrchestrationFallback,
  evaluatePermissionGate,
  findNonSnakeCaseProperties,
  isJarvisContractVersionCompatible,
  isValidJarvisTransition,
  issueConfirmationToken,
  jarvisErrorResponse,
  loadJarvisSchema,
  mapHubToJarvisStatus,
  mapJarvisToHubStatus,
  parseOrchestrationDirective,
  readJarvisContractVersionFile,
  redactJarvis,
  validateAgainstJarvisSchema,
  validateExecutorManifestSecurity,
  validateJarvisSchemaSyntax,
  validateJarvisTaskInvariants,
  validateRpcResponseEnvelope,
  verifyAndConsumeConfirmationToken
} from '../src/jarvis/index.mjs'

const FIXTURE_MAPPING = [
  {defName: 'JarvisTask', file: 'task-lifecycle.json', isArray: true},
  {defName: 'HubStatusMappingRecord', file: 'hub-status-mapping.json', isArray: true},
  {defName: 'JarvisEventFrame', file: 'ws-events.json', isArray: true},
  {defName: 'JarvisErrorResponse', file: 'error.json', isArray: false},
  {defName: 'PermissionPolicyMatrix', file: 'permission-policy.json', isArray: false},
  {defName: 'ConfirmationTokenEnvelope', file: 'confirmation-token.json', isArray: true},
  {defName: 'AuditEvent', file: 'audit-events.json', isArray: true},
  {defName: 'OrchestrationDirectiveSpec', file: 'orchestration-directives.json', isArray: true},
  {defName: 'OrchestrationTransparentView', file: 'orchestration-views.json', isArray: true},
  {defName: 'ExecutorCapabilityManifest', file: 'executor-manifests.json', isArray: true},
  {defName: 'ExecutorRpcRequest', file: 'executor-rpc-requests.json', isArray: true},
  {defName: 'ExecutorRpcResponse', file: 'executor-rpc-responses.json', isArray: true}
]

function loadFixture(fileName) {
  return JSON.parse(fs.readFileSync(path.join(JARVIS_FIXTURES_DIR, fileName), 'utf8'))
}

function deepClone(val) {
  return JSON.parse(JSON.stringify(val))
}

test('M0-03: jarvis-v1 schema syntax, CONTRACT_VERSION, snake_case properties and all 12 golden fixtures pass', () => {
  assert.equal(JARVIS_CONTRACT_VERSION, '1.0')
  assert.equal(JARVIS_CONTRACT_HEADER, 'X-Jarvis-Contract-Version')
  assert.equal(readJarvisContractVersionFile(), '1.0')
  assert.equal(isJarvisContractVersionCompatible('1.0'), true)
  assert.equal(isJarvisContractVersionCompatible('1.3'), true)
  assert.equal(isJarvisContractVersionCompatible('2.0'), false)

  const schema = loadJarvisSchema({reload: true})
  const syntax = validateJarvisSchemaSyntax(schema)
  assert.equal(syntax.ok, true, `Schema syntax errors:\n${JSON.stringify(syntax.errors, null, 2)}`)

  assert.equal(JARVIS_PRIMARY_DEFS.length, 12)
  for (const defName of JARVIS_PRIMARY_DEFS) {
    assert.ok(Object.hasOwn(schema.$defs, defName), `Missing $defs.${defName}`)
  }

  const nonSnake = findNonSnakeCaseProperties(schema)
  assert.deepEqual(nonSnake, [], `Non-snake_case properties found: ${nonSnake.join(', ')}`)

  const actualFiles = fs.readdirSync(JARVIS_FIXTURES_DIR).filter(f => f.endsWith('.json')).sort()
  const expectedFiles = FIXTURE_MAPPING.map(m => m.file).sort()
  assert.deepEqual(actualFiles, expectedFiles)

  for (const {defName, file, isArray} of FIXTURE_MAPPING) {
    const data = loadFixture(file)
    if (isArray) {
      assert.ok(Array.isArray(data) && data.length > 0, `${file} must be non-empty array`)
      data.forEach((item, idx) => {
        const res = validateAgainstJarvisSchema(defName, item)
        assert.equal(res.ok, true, `${file}[${idx}] failed ${defName}:\n${JSON.stringify(res.errors, null, 2)}`)
      })
    } else {
      const res = validateAgainstJarvisSchema(defName, data)
      assert.equal(res.ok, true, `${file} failed ${defName}:\n${JSON.stringify(res.errors, null, 2)}`)
    }
  }
})

test('M0-03: 7-state lifecycle invariants enforce non-empty reason_text, inputs/ isolation, UTC timestamps and seq', () => {
  const tasks = loadFixture('task-lifecycle.json')
  const seenStatuses = new Set(tasks.map(t => t.status))
  assert.deepEqual([...seenStatuses].sort(), [...JARVIS_STATUSES].sort(), 'Fixture must cover all 7 Jarvis states')

  for (const task of tasks) {
    const res = validateJarvisTaskInvariants(task)
    assert.equal(res.ok, true, `Task ${task.task_id} failed invariants:\n${JSON.stringify(res.errors, null, 2)}`)
  }

  // Negative 1: routed task with blank reason_text must fail
  const blankReason = deepClone(tasks.find(t => t.status === 'routed'))
  blankReason.routing_decision.reason_text = '   '
  assert.equal(validateJarvisTaskInvariants(blankReason).ok, false)

  // Negative 2: input attachment pointing to outputs/ or path traversal must fail
  const badAttachment = deepClone(tasks.find(t => t.status === 'routed'))
  badAttachment.attachments[0].storage_ref = 'outputs/leak.png'
  assert.equal(validateJarvisTaskInvariants(badAttachment).ok, false)

  const traversalAttachment = deepClone(tasks.find(t => t.status === 'routed'))
  traversalAttachment.attachments[0].storage_ref = 'inputs/../outputs/escape.png'
  assert.equal(validateJarvisTaskInvariants(traversalAttachment).ok, false)

  // Negative 3: non-UTC timestamp must fail
  const nonUtc = deepClone(tasks.find(t => t.status === 'created'))
  nonUtc.created_at = '2026-12-09T08:10:00+08:00'
  assert.equal(validateJarvisTaskInvariants(nonUtc).ok, false)

  // Negative 4: non-positive seq must fail
  const badSeq = deepClone(tasks.find(t => t.status === 'created'))
  badSeq.seq = 0
  assert.equal(validateJarvisTaskInvariants(badSeq).ok, false)

  // Terminal states cannot transition further
  assert.equal(isValidJarvisTransition('created', 'routed'), true)
  assert.equal(isValidJarvisTransition('failed', 'routed'), true)
  assert.equal(isValidJarvisTransition('completed', 'running'), false)
  assert.equal(isValidJarvisTransition('cancelled', 'routed'), false)
})

test('M0-03: deterministic bidirectional mapping between Jarvis 7 states and Hub legacy Chinese statuses', () => {
  const cases = loadFixture('hub-status-mapping.json')
  for (const c of cases) {
    const mappedToJarvis = mapHubToJarvisStatus({
      hubStatus: c.hub_status,
      hasPendingConfirmation: c.hub_flags.has_pending_confirmation,
      hasPendingQuestion: c.hub_flags.has_pending_question,
      isCancelled: c.hub_flags.is_cancelled,
      hasTerminalFailure: c.hub_flags.has_terminal_failure
    })
    assert.equal(mappedToJarvis, c.jarvis_status, `Forward mapping failed for ${c.case_id}`)

    if (c.bidirectional_exact) {
      const reversed = mapJarvisToHubStatus(c.jarvis_status)
      assert.equal(reversed.hub_status, c.hub_status, `Reverse status mismatch for ${c.case_id}`)
      assert.deepEqual(reversed.hub_flags, c.hub_flags, `Reverse flags mismatch for ${c.case_id}`)
    }
  }

  // Error helper stays compliant with JarvisErrorResponse
  const errObj = jarvisErrorResponse('INVALID_STATE', '无法从终态回退', {category: 'validation'})
  assert.equal(validateAgainstJarvisSchema('JarvisErrorResponse', errObj).ok, true)
})

test('M0-04: L0-L3 permission gate, anti-split bypass, one-time TTL confirmation token and fail-closed timeout', () => {
  const secret = 'jarvis-unit-test-hmac-secret-key-2026'
  const consumed = new Set()
  const nowMs = Date.parse('2026-12-09T00:13:05Z')

  const l3Scope = {
    capability_id: 'mac.files.trash',
    targets: ['~/Downloads/old.dmg'],
    summary: '移入废纸篓',
    irreversible: true,
    estimated_cost_usd: 0
  }

  // L0 & L1 execute directly
  assert.equal(
    evaluatePermissionGate({taskId: 't1', stepId: 's1', riskLevel: 'L0', capabilityId: 'mac.disk.scan', actionScope: l3Scope, targetDeviceId: 'mac-primary'}).allowed,
    false // because l3Scope has irreversible=true -> anti-split promotes it to L3!
  )
  const l0Scope = {capability_id: 'mac.disk.scan', targets: ['~/Downloads'], summary: '只读扫描', irreversible: false, estimated_cost_usd: 0}
  assert.equal(
    evaluatePermissionGate({taskId: 't1', stepId: 's1', riskLevel: 'L0', capabilityId: 'mac.disk.scan', actionScope: l0Scope, targetDeviceId: 'mac-primary'}).allowed,
    true
  )

  // L2 allowed with rollback snapshot, blocked without rollback or confirmation
  const l2Scope = {capability_id: 'mac.files.move', targets: ['~/Desktop/a.pdf'], summary: '移动单个文件', irreversible: false, estimated_cost_usd: 0}
  assert.equal(
    evaluatePermissionGate({taskId: 't2', stepId: 's2', riskLevel: 'L2', capabilityId: 'mac.files.move', actionScope: l2Scope, targetDeviceId: 'mac-primary', hasRollbackSnapshot: true}).allowed,
    true
  )
  assert.equal(
    evaluatePermissionGate({taskId: 't2', stepId: 's2', riskLevel: 'L2', capabilityId: 'mac.files.move', actionScope: l2Scope, targetDeviceId: 'mac-primary', hasRollbackSnapshot: false}).status,
    'awaiting_confirmation'
  )

  // Anti-split bypass: disguising delete as L2 or splitting 25 L2 targets triggers interception
  const disguised = detectSplitBypass([{risk_level: 'L2', capability_id: 'mac.files.delete', action_scope: {targets: ['~/a'], summary: 'delete file', irreversible: false, estimated_cost_usd: 0}}])
  assert.equal(disguised.blocked, true)
  assert.equal(disguised.effective_risk_level, 'L3')

  const batchSplit = detectSplitBypass(Array.from({length: 20}, (_, i) => ({
    risk_level: 'L2',
    capability_id: 'mac.files.move',
    action_scope: {targets: [`~/Desktop/f${i}.txt`], summary: 'move file', irreversible: false, estimated_cost_usd: 0}
  })))
  assert.equal(batchSplit.blocked, true)
  assert.equal(batchSplit.code, 'BATCH_MODIFY_REQUIRES_CONFIRMATION')

  // L3 hard block even if LLM claims user already agreed
  const blockedL3 = evaluatePermissionGate({
    taskId: 't3',
    stepId: 's3',
    riskLevel: 'L3',
    capabilityId: 'mac.files.trash',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    llmClaimsUserAgreed: true
  })
  assert.equal(blockedL3.allowed, false)
  assert.equal(blockedL3.code, 'L3_CONFIRMATION_REQUIRED')

  // Issue valid one-time token -> succeeds once -> replay rejected -> scope drift rejected -> expired fail-closed
  const token = issueConfirmationToken({
    taskId: 't3',
    stepId: 's3',
    riskLevel: 'L3',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    confirmedBy: 'owner',
    confirmationDevice: 'android-primary',
    secretKey: secret,
    ttlSeconds: 300,
    nowMs
  })
  assert.equal(validateAgainstJarvisSchema('ConfirmationTokenEnvelope', token).ok, true)

  const firstUse = evaluatePermissionGate({
    taskId: 't3',
    stepId: 's3',
    riskLevel: 'L3',
    capabilityId: 'mac.files.trash',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    confirmationToken: token,
    secretKey: secret,
    consumedNonces: consumed,
    nowMs: nowMs + 5000
  })
  assert.equal(firstUse.allowed, true)

  const replayUse = evaluatePermissionGate({
    taskId: 't3',
    stepId: 's3',
    riskLevel: 'L3',
    capabilityId: 'mac.files.trash',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    confirmationToken: token,
    secretKey: secret,
    consumedNonces: consumed,
    nowMs: nowMs + 6000
  })
  assert.equal(replayUse.allowed, false)
  assert.equal(replayUse.code, 'CONFIRMATION_REPLAY_DETECTED')

  // TOCTOU scope drift
  const freshToken = issueConfirmationToken({
    taskId: 't4',
    stepId: 's4',
    riskLevel: 'L3',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    confirmedBy: 'owner',
    confirmationDevice: 'mac-primary',
    secretKey: secret,
    ttlSeconds: 300,
    nowMs
  })
  const tamperedScope = {...l3Scope, targets: ['~/Downloads/old.dmg', '~/Documents/important.db']}
  const driftRes = verifyAndConsumeConfirmationToken({
    token: freshToken,
    expectedTaskId: 't4',
    expectedStepId: 's4',
    expectedRiskLevel: 'L3',
    expectedActionScope: tamperedScope,
    expectedDeviceId: 'mac-primary',
    secretKey: secret,
    consumedNonces: new Set(),
    nowMs: nowMs + 1000
  })
  assert.equal(driftRes.ok, false)
  assert.equal(driftRes.code, 'CONFIRMATION_SCOPE_DRIFT')

  // Expired token -> fail-closed cancelled
  const expiredRes = evaluatePermissionGate({
    taskId: 't4',
    stepId: 's4',
    riskLevel: 'L3',
    capabilityId: 'mac.files.trash',
    actionScope: l3Scope,
    targetDeviceId: 'mac-primary',
    confirmationToken: freshToken,
    secretKey: secret,
    consumedNonces: new Set(),
    nowMs: nowMs + 301 * 1000
  })
  assert.equal(expiredRes.allowed, false)
  assert.equal(expiredRes.status, 'cancelled')
  assert.equal(expiredRes.code, 'CONFIRMATION_EXPIRED_FAIL_CLOSED')
})

test('M0-04: append-only SQLite audit_events blocks UPDATE/DELETE and redaction leaks zero secrets/cookies/private IPs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-audit-test-'))
  let db
  try {
    db = new DatabaseSync(path.join(tmpDir, 'audit.sqlite'))
    ensureAuditEventsTable(db)
    const sampleEvents = loadFixture('audit-events.json')
    for (const ev of sampleEvents) {
      appendAuditEvent(db, ev)
    }
    const count = db.prepare('SELECT COUNT(*) AS cnt FROM audit_events').get().cnt
    assert.equal(count, sampleEvents.length)

    assert.throws(
      () => db.prepare("UPDATE audit_events SET risk_level='L0' WHERE event_id='aud-003'").run(),
      /append-only/
    )
    assert.throws(
      () => db.prepare("DELETE FROM audit_events WHERE event_id='aud-003'").run(),
      /append-only/
    )
  } finally {
    if (db) db.close()
    fs.rmSync(tmpDir, {recursive: true, force: true})
  }

  // Construct synthetic sensitive strings dynamically to keep repo source free of secret-shaped literals
  const fakeSk = ['sk', 'unitTestSecretToken0123456789abcdef'].join('-')
  const fakeBearer = ['Bearer', 'jwtPartA.jwtPartB.jwtPartC'].join(' ')
  const fakeCookie = ['Cookie:', 'session_token=abc123xyz987; csrf=def456'].join(' ')
  const fakeTailscale = [100, 77, 12, 34].join('.')
  const fakeLanIp = [192, 168, 1, 88].join('.')
  const fakeFeishu = ['oc', '9876543210abcdef'].join('_')
  const fakeHome = ['', 'Users', 'aliceuser', 'Documents', 'secret.txt'].join('/')
  const fakePem = [
    ['-----', 'BEGIN ', 'PRIVATE KEY', '-----'].join(''),
    'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA',
    ['-----', 'END ', 'PRIVATE KEY', '-----'].join('')
  ].join('\n')

  const raw = [fakeSk, fakeBearer, fakeCookie, fakeTailscale, fakeLanIp, fakeFeishu, fakeHome, fakePem].join(' | ')
  const redacted = redactJarvis(raw)
  for (const leak of [fakeSk, 'jwtPartA.jwtPartB.jwtPartC', 'abc123xyz987', fakeTailscale, fakeLanIp, fakeFeishu, 'aliceuser', 'MIIBVQIBADAN']) {
    assert.equal(redacted.includes(leak), false, `Redaction leaked sensitive value: ${leak}`)
  }

  // Sensitive cloud egress disclosure & @local hard block
  const egress = evaluateCloudEgress({
    prompt: '帮我看下这张报错截图',
    attachments: [{kind: 'screenshot', sensitivity: 'sensitive'}],
    targetProvider: 'magpie/codex',
    targetModel: 'auto/gpt-6.2-sol',
    isCloudTarget: true,
    isLocalMode: false
  })
  assert.equal(egress.blocked, false)
  assert.match(egress.disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)

  const localBlocked = evaluateCloudEgress({
    prompt: '分析本地财报',
    attachments: [],
    targetProvider: 'magpie/codex',
    targetModel: 'auto/gpt-6.2-sol',
    isCloudTarget: true,
    isLocalMode: true
  })
  assert.equal(localBlocked.blocked, true)
  assert.equal(localBlocked.code, 'LOCAL_MODE_CLOUD_EGRESS_BLOCKED')
})

test('M0-05: 5 orchestration directives (@ and / aliases), DEC-03 Plan A1 blind isolation and 180s timeout fallback', () => {
  assert.equal(BLIND_DEFAULT_CONFIG.sideA.executor_id, 'codex')
  assert.equal(BLIND_DEFAULT_CONFIG.sideB.executor_id, 'gemini')
  assert.equal(BLIND_DEFAULT_CONFIG.sideB.channel, 'agy')
  assert.equal(BLIND_DEFAULT_CONFIG.summarizer.executor_id, 'dsh')
  assert.equal(BLIND_DEFAULT_CONFIG.fallback_chain[0], 'claude')
  assert.equal(DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS, 180)
  assert.equal(DEFAULT_PARALLEL_MAX_CONCURRENCY, 4)

  const inputs = [
    {raw: '@双盲 对比方案 A 与 B', mode: 'blind'},
    {raw: '/blind 对比方案 A 与 B', mode: 'blind'},
    {raw: '@评审 审查路由状态机代码', mode: 'review'},
    {raw: '/review 审查路由状态机代码', mode: 'review'},
    {raw: '@并行 同时整理四端契约清单', mode: 'parallel'},
    {raw: '/parallel 同时整理四端契约清单', mode: 'parallel'},
    {raw: '@本地 总结私密会议纪要', mode: 'local'},
    {raw: '/local 总结私密会议纪要', mode: 'local'},
    {raw: '@gemini 优化前端动效方案', mode: 'target_agent'}
  ]

  for (const {raw, mode} of inputs) {
    const parsed = parseOrchestrationDirective(raw)
    assert.equal(parsed.mode, mode)
    const valid = validateAgainstJarvisSchema('OrchestrationDirectiveSpec', parsed)
    assert.equal(valid.ok, true, `Parsed directive for "${raw}" failed schema:\n${JSON.stringify(valid.errors, null, 2)}`)
  }

  // @parallel clamps max_concurrency to 4
  const clamped = parseOrchestrationDirective('@并行 拆出 10 个子任务', {maxConcurrency: 10})
  assert.equal(clamped.max_concurrency, 4)

  // @blind physical isolation packets & anonymized summary input
  const blindSpec = parseOrchestrationDirective('@双盲 对比缓存策略')
  const packets = createBlindIsolationPackets({taskId: 'jtask-blind-1', cleanPrompt: blindSpec.clean_prompt, directive: blindSpec})
  assert.equal(packets.length, 2)
  assert.notEqual(packets[0].isolated_workspace_dir, packets[1].isolated_workspace_dir)
  assert.equal(packets[0].shared_peer_context, null)
  assert.deepEqual(packets[0].visible_peers, [])

  const anonymized = anonymizeBlindOutputs([
    {executor_id: 'codex', content: '建议方案 A'},
    {executor_id: 'gemini', content: '建议方案 B'}
  ])
  assert.deepEqual(anonymized, [
    {label: '观点 1', content: '建议方案 A'},
    {label: '观点 2', content: '建议方案 B'}
  ])

  // Timeout fallback produces explicit 1/2 banner + 3 recovery actions
  const degraded = evaluateOrchestrationFallback({
    participants: [
      {executor_id: 'codex', status: 'completed'},
      {executor_id: 'gemini', status: 'failed'}
    ],
    timeoutSeconds: 180,
    fallbackExecutor: 'claude'
  })
  assert.equal(degraded.degraded, true)
  assert.equal(degraded.completed_count, 1)
  assert.equal(degraded.total_count, 2)
  assert.deepEqual(degraded.available_actions, ['retry_failed', 'switch_fallback', 'continue_partial'])
  assert.equal(validateAgainstJarvisSchema('OrchestrationFallbackState', degraded).ok, true)
})

test('M0-06: executor capability registry blocks raw shell/SSH, enforces whitelist + L3 token and validates MCP bridge', () => {
  const manifests = loadFixture('executor-manifests.json')
  const registry = new ExecutorRegistry()
  for (const m of manifests) {
    registry.register(m)
  }

  // All 8 asset categories covered across 3 DEC-05 waves
  const categories = new Set(manifests.map(m => m.asset_category))
  assert.equal(categories.size, 8)
  assert.ok(registry.listByWave('wave_1_m1_m2').length >= 4)
  assert.equal(registry.listByWave('wave_2_m3').length, 1)
  assert.equal(registry.listByWave('wave_3_m4').length, 3)

  // Reject raw shell / raw SSH manifest
  const rawShellManifest = deepClone(manifests[0])
  rawShellManifest.executor_id = 'bad-shell-exec'
  rawShellManifest.allow_raw_shell = true
  assert.equal(validateExecutorManifestSecurity(rawShellManifest).ok, false)

  const disguisedShellCap = deepClone(manifests[2])
  disguisedShellCap.executor_id = 'bad-cap-exec'
  disguisedShellCap.capabilities.push({
    capability_id: 'mac.bash.run',
    description: 'run arbitrary bash',
    risk_level: 'L2',
    input_schema: {type: 'object'},
    supports_async_progress: false,
    rollback_strategy: 'none',
    timeout_seconds: 30
  })
  assert.equal(validateExecutorManifestSecurity(disguisedShellCap).ok, false)
  assert.throws(() => registry.register(disguisedShellCap), /raw shell\/SSH/i)

  // Reject non-whitelisted capability invoke
  const unwhitelistedReq = {
    jsonrpc: '2.0',
    id: 'rpc-bad-1',
    method: 'capability.invoke',
    params: {
      executor_id: 'mac-local-executor',
      task_id: 't-exec-1',
      step_id: 's-1',
      idempotency_key: 'idem-bad-1',
      capability_id: 'mac.system.reboot',
      risk_level: 'L3',
      arguments: {},
      confirmation_token: null,
      ttl_expires_at: null,
      trace_seq: 1
    }
  }
  const unwhitelistedRes = registry.validateInvocation(unwhitelistedReq)
  assert.equal(unwhitelistedRes.ok, false)
  assert.equal(unwhitelistedRes.code, 'CAPABILITY_NOT_WHITELISTED')

  // L3 invocation rejected without valid token, accepted with valid signed token
  const secret = 'jarvis-executor-rpc-secret-key-2026'
  const nowMs = Date.parse('2026-12-09T00:13:05Z')
  const trashScope = {
    capability_id: 'mac.files.trash',
    targets: ['~/Downloads/temp.dmg'],
    summary: '移入废纸篓',
    irreversible: true,
    estimated_cost_usd: 0
  }
  const l3ReqNoToken = {
    jsonrpc: '2.0',
    id: 'rpc-l3-1',
    method: 'capability.invoke',
    params: {
      executor_id: 'mac-local-executor',
      task_id: 't-l3-exec',
      step_id: 's-trash',
      idempotency_key: 'idem-l3-1',
      capability_id: 'mac.files.trash',
      risk_level: 'L3',
      arguments: {paths: ['~/Downloads/temp.dmg']},
      confirmation_token: null,
      ttl_expires_at: '2026-12-09T00:18:05Z',
      trace_seq: 2
    }
  }
  assert.equal(registry.validateInvocation(l3ReqNoToken).code, 'L3_CONFIRMATION_REQUIRED')

  const validL3Token = issueConfirmationToken({
    taskId: 't-l3-exec',
    stepId: 's-trash',
    riskLevel: 'L3',
    actionScope: trashScope,
    targetDeviceId: 'mac-primary',
    confirmedBy: 'owner',
    confirmationDevice: 'mac-primary',
    secretKey: secret,
    ttlSeconds: 300,
    nowMs
  })
  assert.equal(validL3Token.action_scope_sha256, computeActionScopeSha256(trashScope))
  const l3ReqWithToken = deepClone(l3ReqNoToken)
  l3ReqWithToken.params.confirmation_token = validL3Token
  const okInvoke = registry.validateInvocation(l3ReqWithToken, {
    secretKey: secret,
    consumedNonces: new Set(),
    nowMs: nowMs + 1000
  })
  assert.equal(okInvoke.ok, true)

  // Validate RPC response oneOf (result XOR error)
  const rpcResponses = loadFixture('executor-rpc-responses.json')
  for (const r of rpcResponses) {
    assert.equal(validateRpcResponseEnvelope(r).ok, true)
  }
  assert.equal(validateRpcResponseEnvelope({jsonrpc: '2.0', id: 'bad', result: null, error: null}).ok, false)
})
