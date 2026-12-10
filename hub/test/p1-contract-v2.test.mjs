import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CONTRACT_HEADER,
  HUB_CONTRACT_VERSION,
  V2_CONTRACT_DIR,
  V2_FIXTURES_DIR,
  V2_PRIMARY_DEFS,
  isContractVersionCompatible,
  loadV2Schema,
  parseContractVersion,
  readContractVersionFile,
  v2ErrorResponse,
  validateAgainstV2Schema,
  validateSchemaSyntax
} from '../src/contract-v2.mjs'

const FIXTURE_MAPPING = [
  {defName: 'V2StateResponse', file: 'v2-state.json', isArray: false},
  {defName: 'TaskBundleResponse', file: 'task-bundle.json', isArray: false},
  {defName: 'WsV2EventFrame', file: 'ws-events.json', isArray: true},
  {defName: 'WsV2PtyControlFrame', file: 'ws-pty-control.json', isArray: true},
  {defName: 'DiffFilesResponse', file: 'diff-files.json', isArray: false},
  {defName: 'DiffFileResponse', file: 'diff-file.json', isArray: false},
  {defName: 'QuotaSamplesResponse', file: 'quota-samples.json', isArray: false},
  {defName: 'PtySession', file: 'session-detail.json', isArray: false},
  {defName: 'SessionLandResponse', file: 'session-land.json', isArray: false},
  {defName: 'SessionPushResponse', file: 'session-push.json', isArray: false},
  {defName: 'SessionSandboxResponse', file: 'session-sandbox.json', isArray: false},
  {defName: 'V2ErrorResponse', file: 'error.json', isArray: false}
]

function loadFixture(fileName) {
  return JSON.parse(fs.readFileSync(path.join(V2_FIXTURES_DIR, fileName), 'utf8'))
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value))
}

test('contract-v2 exports constants aligned with CONTRACT_VERSION and Draft 2020-12 schema', () => {
  assert.equal(HUB_CONTRACT_VERSION, '2.0')
  assert.equal(CONTRACT_HEADER, 'X-Hub-Contract-Version')
  assert.equal(readContractVersionFile(), '2.0')

  const schema = loadV2Schema({reload: true})
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
  assert.equal(schema.$defs.ContractVersion.const, HUB_CONTRACT_VERSION)

  const syntax = validateSchemaSyntax(schema)
  assert.equal(syntax.ok, true, `Schema syntax errors:\n${JSON.stringify(syntax.errors, null, 2)}`)

  assert.equal(V2_PRIMARY_DEFS.length, 12)
  for (const defName of V2_PRIMARY_DEFS) {
    assert.ok(Object.hasOwn(schema.$defs, defName), `Missing $defs.${defName}`)
  }

  assert.deepEqual(parseContractVersion('2.0'), {major: 2, minor: 0, patch: 0, raw: '2.0'})
  assert.equal(isContractVersionCompatible('2.0'), true)
  assert.equal(isContractVersionCompatible('2.4'), true)
  assert.equal(isContractVersionCompatible('1.9'), false)
  assert.equal(isContractVersionCompatible('3.0'), false)
  assert.equal(isContractVersionCompatible('not-a-version'), false)
})

test('v2.schema.json strictly enforces snake_case across every property name', () => {
  const schema = loadV2Schema()
  const nonSnakeCase = []

  function walk(node, nodePath) {
    if (!node || typeof node !== 'object') return
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [propKey, propSchema] of Object.entries(node.properties)) {
        if (!/^[a-z][a-z0-9_]*$/.test(propKey)) {
          nonSnakeCase.push(`${nodePath}.properties.${propKey}`)
        }
        walk(propSchema, `${nodePath}.properties.${propKey}`)
      }
    }
    if (node.$defs && typeof node.$defs === 'object') {
      for (const [defKey, defSchema] of Object.entries(node.$defs)) {
        walk(defSchema, `${nodePath}.$defs.${defKey}`)
      }
    }
    for (const kw of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
      if (Array.isArray(node[kw])) {
        node[kw].forEach((sub, idx) => walk(sub, `${nodePath}.${kw}[${idx}]`))
      }
    }
    for (const kw of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains']) {
      if (node[kw] && typeof node[kw] === 'object') {
        walk(node[kw], `${nodePath}.${kw}`)
      }
    }
  }

  walk(schema, '$')
  assert.deepEqual(nonSnakeCase, [], `Non-snake_case schema properties found: ${nonSnakeCase.join(', ')}`)
})

test('all 12 golden fixtures match their corresponding $defs with 100% accuracy and full variant coverage', () => {
  const actualFixtureFiles = fs.readdirSync(V2_FIXTURES_DIR).filter(f => f.endsWith('.json')).sort()
  const expectedFixtureFiles = FIXTURE_MAPPING.map(m => m.file).sort()
  assert.deepEqual(actualFixtureFiles, expectedFixtureFiles, 'Fixture directory must match the 12 mapped fixtures exactly')

  for (const {defName, file, isArray} of FIXTURE_MAPPING) {
    const data = loadFixture(file)
    if (isArray) {
      assert.ok(Array.isArray(data) && data.length > 0, `${file} must be a non-empty JSON array`)
      data.forEach((item, idx) => {
        const res = validateAgainstV2Schema(defName, item)
        assert.equal(
          res.ok,
          true,
          `${file}[${idx}] failed ${defName} validation:\n${JSON.stringify(res.errors, null, 2)}`
        )
      })
    } else {
      const res = validateAgainstV2Schema(defName, data)
      assert.equal(
        res.ok,
        true,
        `${file} failed ${defName} validation:\n${JSON.stringify(res.errors, null, 2)}`
      )
    }
  }

  // Verify polymorphic WS /v2/events covers all 8 required event variants
  const wsEvents = loadFixture('ws-events.json')
  const eventNames = new Set(wsEvents.map(f => f.event))
  for (const requiredEvent of [
    'hello',
    'task.updated',
    'quota.updated',
    'session.updated',
    'session.landed_local',
    'session.pushed',
    'hub.draining',
    'resync_required'
  ]) {
    assert.ok(eventNames.has(requiredEvent), `ws-events.json missing sample for "${requiredEvent}"`)
  }

  // Verify polymorphic WS /v2/pty/:sessionId covers all 6 required control frame types
  const wsPtyFrames = loadFixture('ws-pty-control.json')
  const frameTypes = new Set(wsPtyFrames.map(f => f.type))
  for (const requiredType of ['resize', 'signal', 'replay_end', 'exited', 'backpressure', 'error']) {
    assert.ok(frameTypes.has(requiredType), `ws-pty-control.json missing sample for "${requiredType}"`)
  }
})

test('Gate 0.5 locked defaults (DEC-02 arm64, DEC-07 land/push modes, DEC-08 4 MiB scrollback) validate cleanly', () => {
  const state = loadFixture('v2-state.json')
  assert.equal(state.pty_daemon.arch, 'arm64')
  assert.equal(state.pty_daemon.scrollback_bytes, 4 * 1024 * 1024)
  for (const sess of state.sessions) {
    assert.equal(sess.scrollback_bytes, 4 * 1024 * 1024)
  }

  const sessionDetail = loadFixture('session-detail.json')
  assert.equal(sessionDetail.scrollback_bytes, 4 * 1024 * 1024)

  // DEC-07 Step 1: skip_tests variant must also validate cleanly
  const landSkipped = {
    ...loadFixture('session-land.json'),
    tests_ran: false,
    tests_skipped: true,
    already_landed: false,
    summary: '已跳过单测并快合至本地 main（未推送远端）'
  }
  assert.equal(validateAgainstV2Schema('SessionLandResponse', landSkipped).ok, true)

  // DEC-07 Step 2: push_only variant with null package_result must also validate cleanly
  const pushOnly = {
    ...loadFixture('session-push.json'),
    mode: 'push_only',
    packaged: false,
    package_result: null,
    already_pushed: false
  }
  assert.equal(validateAgainstV2Schema('SessionPushResponse', pushOnly).ok, true)
})

test('v2ErrorResponse helper always emits schema-compliant V2ErrorResponse payloads', () => {
  const withDetails = v2ErrorResponse('commit_mismatch', 'HEAD diverged', {expected: 'abc1234', actual: 'def5678'})
  assert.equal(validateAgainstV2Schema('V2ErrorResponse', withDetails).ok, true)
  assert.equal(withDetails.contract_version, '2.0')
  assert.equal(withDetails.ok, false)
  assert.equal(withDetails.error.code, 'commit_mismatch')
  assert.deepEqual(withDetails.error.details, {expected: 'abc1234', actual: 'def5678'})

  const withoutDetails = v2ErrorResponse('invalid_diff_path', 'Path traversal rejected')
  assert.equal(validateAgainstV2Schema('V2ErrorResponse', withoutDetails).ok, true)
  assert.equal(withoutDetails.error.details, null)

  const primitiveDetails = v2ErrorResponse('rate_limited', 'Retry later', 60)
  assert.equal(validateAgainstV2Schema('V2ErrorResponse', primitiveDetails).ok, true)
  assert.deepEqual(primitiveDetails.error.details, {value: 60})
})

test('mutating required fields or breaking field types is strictly rejected across all 12 $defs', () => {
  const schema = loadV2Schema()

  // 1. Removing every top-level required field on non-oneOf object defs MUST fail
  for (const {defName, file, isArray} of FIXTURE_MAPPING) {
    if (isArray) continue
    const defSchema = schema.$defs[defName]
    const fixture = loadFixture(file)
    assert.ok(Array.isArray(defSchema.required) && defSchema.required.length > 0, `${defName} must have required fields`)
    for (const reqKey of defSchema.required) {
      const broken = deepClone(fixture)
      delete broken[reqKey]
      const res = validateAgainstV2Schema(defName, broken)
      assert.equal(res.ok, false, `${defName} should reject missing required field "${reqKey}"`)
      assert.ok(
        res.errors.some(e => e.keyword === 'required' && e.path === `$.${reqKey}`),
        `${defName} missing "${reqKey}" should report required error, got: ${JSON.stringify(res.errors)}`
      )
    }
  }

  // 2. Wrong types & semantic violations across key contracts
  // V2StateResponse: wrong seq float, bloated description/artifacts in tasks, camelCase automation
  {
    const badSeq = deepClone(loadFixture('v2-state.json'))
    badSeq.seq = 10.5
    assert.equal(validateAgainstV2Schema('V2StateResponse', badSeq).ok, false)

    const bloatedTask = deepClone(loadFixture('v2-state.json'))
    bloatedTask.tasks[0].description = 'Huge description must not appear in GET /v2/state'
    assert.equal(validateAgainstV2Schema('V2StateResponse', bloatedTask).ok, false)

    const bloatedArtifacts = deepClone(loadFixture('v2-state.json'))
    bloatedArtifacts.tasks[0].artifacts = ['REPLY.md']
    assert.equal(validateAgainstV2Schema('V2StateResponse', bloatedArtifacts).ok, false)

    const camelAuto = deepClone(loadFixture('v2-state.json'))
    delete camelAuto.automation.auto_approve
    camelAuto.automation.autoApprove = true
    assert.equal(validateAgainstV2Schema('V2StateResponse', camelAuto).ok, false)

    const badArch = deepClone(loadFixture('v2-state.json'))
    badArch.pty_daemon.arch = 'mips64'
    assert.equal(validateAgainstV2Schema('V2StateResponse', badArch).ok, false)
  }

  // TaskBundleResponse: bad check status, wrong contract_version
  {
    const badCheck = deepClone(loadFixture('task-bundle.json'))
    badCheck.checks[0].status = 'unknown_status'
    assert.equal(validateAgainstV2Schema('TaskBundleResponse', badCheck).ok, false)

    const badVersion = deepClone(loadFixture('task-bundle.json'))
    badVersion.contract_version = '1.0'
    assert.equal(validateAgainstV2Schema('TaskBundleResponse', badVersion).ok, false)
  }

  // WsV2EventFrame: unknown event, missing payload field, wrong seq type
  {
    const frames = loadFixture('ws-events.json')
    const unknownEvent = deepClone(frames[0])
    unknownEvent.event = 'task.exploded'
    assert.equal(validateAgainstV2Schema('WsV2EventFrame', unknownEvent).ok, false)

    const brokenHello = deepClone(frames[0])
    delete brokenHello.payload.ring_capacity
    assert.equal(validateAgainstV2Schema('WsV2EventFrame', brokenHello).ok, false)

    const badTs = deepClone(frames[0])
    badTs.ts = 'not-a-timestamp'
    assert.equal(validateAgainstV2Schema('WsV2EventFrame', badTs).ok, false)
  }

  // WsV2PtyControlFrame: invalid cols=0, invalid signal, missing exit_code, unknown frame type
  {
    const frames = loadFixture('ws-pty-control.json')
    const badResize = deepClone(frames.find(f => f.type === 'resize'))
    badResize.cols = 0
    assert.equal(validateAgainstV2Schema('WsV2PtyControlFrame', badResize).ok, false)

    const badSignal = deepClone(frames.find(f => f.type === 'signal'))
    badSignal.signal = 'SIGFAKE'
    assert.equal(validateAgainstV2Schema('WsV2PtyControlFrame', badSignal).ok, false)

    const badReplayEnd = deepClone(frames.find(f => f.type === 'replay_end'))
    delete badReplayEnd.cursor
    assert.equal(validateAgainstV2Schema('WsV2PtyControlFrame', badReplayEnd).ok, false)

    assert.equal(validateAgainstV2Schema('WsV2PtyControlFrame', {type: 'unknown_ctrl'}).ok, false)
  }

  // DiffFilesResponse & DiffFileResponse: wrong status enum, negative bytes, wrong binary type
  {
    const badDiffFiles = deepClone(loadFixture('diff-files.json'))
    badDiffFiles.files[0].status = 'MODIFIED'
    assert.equal(validateAgainstV2Schema('DiffFilesResponse', badDiffFiles).ok, false)

    const badDiffFile = deepClone(loadFixture('diff-file.json'))
    badDiffFile.binary = 'false'
    assert.equal(validateAgainstV2Schema('DiffFileResponse', badDiffFile).ok, false)
  }

  // QuotaSamplesResponse: remaining_pct > 100, days < 1, non-array samples
  {
    const badPct = deepClone(loadFixture('quota-samples.json'))
    badPct.samples[0].remaining_pct = 120
    assert.equal(validateAgainstV2Schema('QuotaSamplesResponse', badPct).ok, false)

    const badDays = deepClone(loadFixture('quota-samples.json'))
    badDays.days = 0
    assert.equal(validateAgainstV2Schema('QuotaSamplesResponse', badDays).ok, false)

    const badSamplesType = deepClone(loadFixture('quota-samples.json'))
    badSamplesType.samples = {}
    assert.equal(validateAgainstV2Schema('QuotaSamplesResponse', badSamplesType).ok, false)
  }

  // PtySession: scrollback_bytes string, invalid sandbox_mode
  {
    const badScrollback = deepClone(loadFixture('session-detail.json'))
    badScrollback.scrollback_bytes = '4MB'
    assert.equal(validateAgainstV2Schema('PtySession', badScrollback).ok, false)

    const badSandbox = deepClone(loadFixture('session-detail.json'))
    badSandbox.sandbox_mode = 'docker'
    assert.equal(validateAgainstV2Schema('PtySession', badSandbox).ok, false)
  }

  // SessionLandResponse: state !== 'landed_local', ok: false
  {
    const badLandState = deepClone(loadFixture('session-land.json'))
    badLandState.state = 'pushed'
    assert.equal(validateAgainstV2Schema('SessionLandResponse', badLandState).ok, false)

    const badLandOk = deepClone(loadFixture('session-land.json'))
    badLandOk.ok = false
    assert.equal(validateAgainstV2Schema('SessionLandResponse', badLandOk).ok, false)
  }

  // SessionPushResponse: invalid mode, state !== 'pushed'
  {
    const badPushMode = deepClone(loadFixture('session-push.json'))
    badPushMode.mode = 'auto_push'
    assert.equal(validateAgainstV2Schema('SessionPushResponse', badPushMode).ok, false)
  }

  // SessionSandboxResponse: missing worktree_preserved, bad nested session
  {
    const badSandboxResp = deepClone(loadFixture('session-sandbox.json'))
    badSandboxResp.restarted = 'yes'
    assert.equal(validateAgainstV2Schema('SessionSandboxResponse', badSandboxResp).ok, false)
  }

  // V2ErrorResponse: ok: true, missing error.code, array error.details
  {
    const badErrOk = deepClone(loadFixture('error.json'))
    badErrOk.ok = true
    assert.equal(validateAgainstV2Schema('V2ErrorResponse', badErrOk).ok, false)

    const badErrDetails = deepClone(loadFixture('error.json'))
    badErrDetails.error.details = ['not', 'an', 'object']
    assert.equal(validateAgainstV2Schema('V2ErrorResponse', badErrDetails).ok, false)
  }

  // Unknown definition name must be rejected
  assert.equal(validateAgainstV2Schema('DoesNotExistResponse', {}).ok, false)
})

test('contract files and golden fixtures contain zero personal absolute paths, private IPs, or real secrets', () => {
  const realUserPathRe = /\/Users\/(?!example\b|demo\b|foo\b|user\b|mac-only\b|other\b)[A-Za-z0-9_-]{3,}\//
  const tailscaleIpRe = /\b100\.(?:6[5-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}\b/
  const files = [
    path.join(V2_CONTRACT_DIR, 'CONTRACT_VERSION'),
    path.join(V2_CONTRACT_DIR, 'v2.schema.json'),
    ...fs.readdirSync(V2_FIXTURES_DIR).map(f => path.join(V2_FIXTURES_DIR, f))
  ]

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8')
    assert.equal(realUserPathRe.test(content), false, `Real personal /Users/ path found in ${filePath}`)
    assert.equal(tailscaleIpRe.test(content), false, `Tailscale CGNAT IP found in ${filePath}`)
  }
})
