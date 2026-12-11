import assert from 'node:assert/strict'
import {createSign, generateKeyPairSync, randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {
  JARVIS_NOT_HANDLED,
  JARVIS_STREAMED,
  ROUND11_AND_BACKLOG_HOLD,
  assertButlerNeverResumesRound11OrBacklog,
  compileJarvisSoul,
  createJarvisRouter,
  createJarvisRuntime
} from '../src/jarvis/index.mjs'

function generateTestP256KeyPair() {
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'})
  const publicKeySpkiB64 = publicKey.export({format: 'der', type: 'spki'}).toString('base64')
  const signHexScope = actionScopeSha256 => {
    const signer = createSign('SHA256')
    signer.update(Buffer.from(actionScopeSha256, 'utf8'))
    signer.end()
    return signer.sign(privateKey).toString('base64')
  }
  return {publicKey, privateKey, publicKeySpkiB64, signHexScope}
}

function createButlerTestHarness({
  allowLoopbackMediaForTest = true,
  fetchImpl = fetch,
  hubDispatcher = null,
  getLiveQuotas = null,
  calendarProvider = null,
  initialNowMs = Date.parse('2026-12-10T12:00:00Z')
} = {}) {
  let currentNowMs = initialNowMs
  const nowFn = () => currentNowMs
  const advanceClockMs = deltaMs => {
    currentNowMs += deltaMs
    return currentNowMs
  }

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-butler-e2e-'))
  const downloadsDir = path.join(rootDir, 'Downloads')
  const picturesDir = path.join(rootDir, 'Pictures')
  const documentsDir = path.join(rootDir, 'Documents')
  const moviesDir = path.join(rootDir, 'Movies')
  const trashDir = path.join(rootDir, '.Trash')
  const vaultDir = path.join(rootDir, 'vault')
  for (const dir of [downloadsDir, picturesDir, documentsDir, moviesDir, trashDir, vaultDir]) {
    fs.mkdirSync(dir, {recursive: true})
  }

  const execToken = `exec-${randomBytes(16).toString('hex')}`
  const roToken = `ro-${randomBytes(16).toString('hex')}`
  const db = new DatabaseSync(':memory:')

  const wsBroadcastFrames = []
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    homeDir: rootDir,
    epoch: 'butler-2026-12-10',
    cfg: {token: execToken, readOnlyToken: roToken},
    allowedMacRoots: [downloadsDir, picturesDir, documentsDir, moviesDir],
    trashDir,
    vaultDir,
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    butlerAutoStart: false,
    allowLoopbackMediaForTest,
    hubDispatcher,
    getLiveQuotas,
    calendarProvider,
    fetchImpl,
    nowFn
  })

  // Spy on transient WS broadcasts to verify real-time `butler.alert` delivery
  const origBroadcastTransient = runtime.ws.broadcastTransient.bind(runtime.ws)
  runtime.ws.broadcastTransient = frame => {
    wsBroadcastFrames.push(frame)
    return origBroadcastTransient(frame)
  }

  const handleJarvis = createJarvisRouter({
    runtime,
    readOnlyAuthorized: req => req.headers?.authorization === `Bearer ${roToken}`,
    execAuthorized: req => req.headers?.authorization === `Bearer ${execToken}`,
    sameOriginWrite: req => req.headers?.origin === 'http://127.0.0.1:42861',
    requestActor: req => req.headers?.['x-test-actor'] || 'owner',
    body: async req => req._jsonBody || {}
  })

  const callApi = async (method, urlStr, jsonBody = null, {
    token = execToken,
    origin = 'http://127.0.0.1:42861',
    remoteAddress = '127.0.0.1',
    actor = 'owner'
  } = {}) => {
    const url = new URL(urlStr, 'http://127.0.0.1:42861')
    const headers = {
      ...(token ? {authorization: `Bearer ${token}`} : {}),
      ...(origin ? {origin} : {}),
      ...(actor ? {'x-test-actor': actor} : {})
    }
    let resStatus = 200
    const resHeaders = {}
    let rawBody = null
    const req = {
      method,
      url: url.pathname + url.search,
      headers,
      remoteAddress,
      socket: {remoteAddress},
      _jsonBody: jsonBody
    }
    const res = {
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v },
      getHeader(k) { return resHeaders[String(k).toLowerCase()] },
      writeHead(code, hdrs = {}) {
        resStatus = code
        for (const [hk, hv] of Object.entries(hdrs)) {
          resHeaders[String(hk).toLowerCase()] = hv
        }
      },
      end(buf) {
        rawBody = buf ? (Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)) : ''
      }
    }
    const out = await handleJarvis(req, res, url)
    assert.notEqual(out, JARVIS_NOT_HANDLED)
    if (out === JARVIS_STREAMED) {
      return {status: resStatus, headers: resHeaders, body: rawBody}
    }
    return out
  }

  const cleanup = () => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
    try { fs.rmSync(rootDir, {recursive: true, force: true}) } catch {}
  }

  return {
    rootDir,
    downloadsDir,
    picturesDir,
    documentsDir,
    moviesDir,
    trashDir,
    db,
    runtime,
    callApi,
    wsBroadcastFrames,
    nowFn,
    advanceClockMs,
    execToken,
    roToken,
    cleanup
  }
}

test('1) Alice 3-Tier Approval Model: allow_once ("批准即过"), clean non-wedging deny, allow_standing zero-friction reuse, inline chat replies & grant revocation', async t => {
  const h = createButlerTestHarness()
  t.after(() => h.cleanup())

  const studioDir = path.join(h.picturesDir, 'Studio')
  const archiveDir = path.join(h.picturesDir, 'Archive')
  fs.mkdirSync(studioDir, {recursive: true})
  fs.mkdirSync(archiveDir, {recursive: true})

  const file1Src = path.join(studioDir, 'shot-1.txt')
  const file1Dst = path.join(archiveDir, 'shot-1.txt')
  fs.writeFileSync(file1Src, 'frame-1')

  // 1A. Trigger L2 confirmation with Alice 3-tier approval card
  const staged1 = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '把 shot-1 归档移动到 Archive',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.files.move',
      require_confirm: true,
      moves: [{from: file1Src, to: file1Dst}]
    }
  })
  assert.equal(staged1.task.status, 'awaiting_confirmation')
  const card1 = staged1.task.structured_cards[0]
  assert.equal(card1.card_type, 'tiered_approval_card')
  assert.equal(card1.card_variant, 'alice_approval')
  assert.equal(card1.is_special_high_risk, false)
  assert.deepEqual(card1.allowed_decisions, ['allow_once', 'deny', 'allow_standing'])
  assert.deepEqual(card1.actions.map(a => a.action_id), ['allow_once', 'allow_standing', 'deny'])
  assert.equal(fs.existsSync(file1Dst), false, '0 side effects before owner approves')

  // 1B. `allow_once` (`允许`) -> "批准即过": immediately resumes & completes without persisting standing grant
  const approvedOnce = await h.callApi('POST', `/jarvis/v1/tasks/${staged1.task.task_id}/approve`, {
    decision: 'allow_once',
    confirmation_id: staged1.task.pending_confirmation.confirmation_id
  })
  assert.equal(approvedOnce.decision_applied, 'allow_once')
  assert.equal(approvedOnce.grant, null)
  assert.equal(approvedOnce.task.status, 'completed')
  assert.equal(fs.existsSync(file1Dst), true, 'File move must complete immediately upon allow_once')

  const grantsAfterOnce = await h.callApi('GET', '/jarvis/v1/permissions/grants')
  assert.equal(grantsAfterOnce.count, 0)

  // 1C. `deny` (`拒绝`) -> clean rejection with 0 side effects & non-wedged conversation
  const file2Src = path.join(studioDir, 'shot-2.txt')
  const file2Dst = path.join(archiveDir, 'shot-2.txt')
  fs.writeFileSync(file2Src, 'frame-2')

  const staged2 = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '把 shot-2 归档移动到 Archive',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.files.move',
      require_confirm: true,
      moves: [{from: file2Src, to: file2Dst}]
    }
  })
  assert.equal(staged2.task.status, 'awaiting_confirmation')

  const denied = await h.callApi('POST', `/jarvis/v1/tasks/${staged2.task.task_id}/deny`, {})
  assert.equal(denied.decision_applied, 'deny')
  assert.equal(denied.conversation_ready, true)
  assert.equal(denied.task.status, 'cancelled')
  assert.equal(fs.existsSync(file2Dst), false)
  assert.equal(fs.existsSync(file2Src), true)

  // Immediately run a read-only turn in the SAME conversation to prove zero wedging!
  const followUpAfterDeny = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '那先只读扫描 Pictures 目录大小',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.disk.scan',
      root_dir: h.picturesDir
    }
  })
  assert.equal(followUpAfterDeny.task.status, 'completed')

  // 1D. `allow_standing` (`此事项长期允许`) via inline chat reply -> persists standing grant & immediately executes!
  const staged3 = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '再次移动 shot-2 到 Archive 并长期授权该目录事项',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.files.move',
      require_confirm: true,
      moves: [{from: file2Src, to: file2Dst}]
    }
  })
  assert.equal(staged3.task.status, 'awaiting_confirmation')

  const inlineStanding = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '此事项长期允许',
    conversation_id: 'conv-alice-3tier'
  })
  assert.equal(inlineStanding.decision_applied, 'allow_standing')
  assert.ok(inlineStanding.grant?.grant_id)
  assert.equal(inlineStanding.grant.grant_mode, 'standing')
  assert.equal(inlineStanding.grant.expires_at, null)
  assert.equal(inlineStanding.task.status, 'completed')
  assert.equal(fs.existsSync(file2Dst), true)

  // 1E. Next matching move into ~/Pictures/Archive auto-passes in 1 step with ZERO confirmation prompt!
  const file3Src = path.join(studioDir, 'shot-3.txt')
  const file3Dst = path.join(archiveDir, 'shot-3.txt')
  fs.writeFileSync(file3Src, 'frame-3')

  const autoPassed = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '把 shot-3 也移动到 Archive',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.files.move',
      require_confirm: true,
      moves: [{from: file3Src, to: file3Dst}]
    }
  })
  assert.equal(autoPassed.task.status, 'completed', 'Matching standing grant must auto-pass without awaiting_confirmation')
  assert.equal(fs.existsSync(file3Dst), true)

  const activeGrants = await h.callApi('GET', '/jarvis/v1/permissions/grants')
  assert.equal(activeGrants.count, 1)
  assert.ok(activeGrants.items[0].hit_count >= 1)

  // 1F. Revoke grant -> subsequent matching action prompts approval again!
  const revoked = await h.callApi('DELETE', `/jarvis/v1/permissions/grants/${inlineStanding.grant.grant_id}`)
  assert.equal(revoked.revoked, true)

  const file4Src = path.join(studioDir, 'shot-4.txt')
  const file4Dst = path.join(archiveDir, 'shot-4.txt')
  fs.writeFileSync(file4Src, 'frame-4')

  const rePrompted = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '移动 shot-4 到 Archive',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-alice-3tier',
    action_params: {
      capability_id: 'mac.files.move',
      require_confirm: true,
      moves: [{from: file4Src, to: file4Dst}]
    }
  })
  assert.equal(rePrompted.task.status, 'awaiting_confirmation')
})

test('2) Special High-Risk TTL Grants & D3 SEP Hardware Touch ID: permanent standing forbidden, auto-pass before expiry, mandatory re-approval after expiry', async t => {
  const h = createButlerTestHarness()
  t.after(() => h.cleanup())

  const sepKey = generateTestP256KeyPair()
  await h.callApi('POST', '/jarvis/v1/security/register-approver', {
    device_id: 'mac-primary',
    public_key_spki_b64: sepKey.publicKeySpkiB64
  })

  const tempDropDir = path.join(h.downloadsDir, 'CleanupBatch')
  fs.mkdirSync(tempDropDir, {recursive: true})
  const f1 = path.join(tempDropDir, 'old-1.tmp')
  const f2 = path.join(tempDropDir, 'old-2.tmp')
  const f3 = path.join(tempDropDir, 'old-3.tmp')
  fs.writeFileSync(f1, 'trash-1')
  fs.writeFileSync(f2, 'trash-2')
  fs.writeFileSync(f3, 'trash-3')

  // 2A. Trigger L3 destructive trash -> classified as Special High-Risk (TTL-only + SEP Touch ID required)
  const stagedL3 = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '清理 CleanupBatch 下的 old-1.tmp 到废纸篓',
    manual_executor: 'mac-local-executor',
    action_params: {
      capability_id: 'mac.files.trash',
      paths: [f1]
    }
  })
  assert.equal(stagedL3.task.status, 'awaiting_confirmation')
  const card = stagedL3.task.structured_cards[0]
  assert.equal(card.is_special_high_risk, true)
  assert.equal(card.requires_hardware_signature, true)
  assert.deepEqual(card.allowed_decisions, ['allow_once', 'deny', 'allow_ttl'])
  assert.equal(card.actions.some(a => a.action_id === 'allow_standing'), false, 'Permanent allow_standing must never appear on special high-risk cards')

  // 2B. Attempting to approve L3 without SEP hardware signature fails closed (403)
  await assert.rejects(
    () => h.callApi('POST', `/jarvis/v1/tasks/${stagedL3.task.task_id}/approve`, {
      decision: 'allow_ttl',
      ttl_seconds: 120
    }),
    err => err?.status === 403
  )
  assert.equal(fs.existsSync(f1), true)

  // 2C.Even if caller requests `allow_standing`, special high-risk converts it to time-bounded `allow_ttl` (120s) AFTER verifying SEP P-256 signature
  const pendingConf = stagedL3.task.pending_confirmation
  const sig1 = sepKey.signHexScope(pendingConf.action_scope_sha256)
  const approvedTtl = await h.callApi('POST', `/jarvis/v1/tasks/${stagedL3.task.task_id}/approve`, {
    decision: 'allow_standing',
    ttl_seconds: 120,
    challenge_nonce: pendingConf.challenge_nonce,
    action_scope_sha256: pendingConf.action_scope_sha256,
    hardware_signature_b64: sig1
  })
  assert.equal(approvedTtl.decision_applied, 'allow_ttl')
  assert.equal(approvedTtl.converted_from_standing, true)
  assert.equal(approvedTtl.grant.grant_mode, 'ttl')
  assert.equal(approvedTtl.grant.ttl_seconds, 120)
  assert.equal(approvedTtl.grant.hardware_verified, true)
  assert.ok(approvedTtl.grant.expires_at)
  assert.equal(approvedTtl.task.status, 'completed')
  assert.equal(fs.existsSync(f1), false, 'File 1 moved to Trash immediately upon approval')

  // 2D. Advance clock +45s (still within 120s TTL window) -> matching L3 action in same scope passes via sealed grant token
  h.advanceClockMs(45_000)
  const withinTtl = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '继续清理 CleanupBatch 下的 old-2.tmp',
    manual_executor: 'mac-local-executor',
    action_params: {
      capability_id: 'mac.files.trash',
      paths: [f2]
    }
  })
  assert.equal(withinTtl.task.status, 'completed')
  assert.equal(fs.existsSync(f2), false, 'File 2 trashed within active hardware-verified TTL window')

  // 2E. Advance clock +90s (total +135s > 120s TTL) -> grant automatically expires and re-prompts Touch ID approval!
  h.advanceClockMs(90_000)
  const afterExpiry = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '清理 CleanupBatch 下的 old-3.tmp',
    manual_executor: 'mac-local-executor',
    action_params: {
      capability_id: 'mac.files.trash',
      paths: [f3]
    }
  })
  assert.equal(afterExpiry.task.status, 'awaiting_confirmation', 'Expired TTL grant MUST re-prompt approval')
  assert.equal(fs.existsSync(f3), true, 'File 3 untouched after TTL expiry')

  const remainingActiveGrants = await h.callApi('GET', '/jarvis/v1/permissions/grants')
  assert.equal(remainingActiveGrants.count, 0)
})

test('3) Verified Dual-Path Memory Preferences & Automatic Default Directory Binding (Images, Documents, Downloads) + Post-Denial Recovery', async t => {
  const MIN_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l9i8AAAAASUVORK5CYII=',
    'base64'
  )
  const h = createButlerTestHarness({
    fetchImpl: async url => {
      const u = String(url)
      if (u.endsWith('/v1/images/generations')) {
        return new Response(
          JSON.stringify({data: [{b64_json: MIN_PNG.toString('base64')}]}),
          {status: 200, headers: {'content-type': 'application/json'}}
        )
      }
      return new Response('not found', {status: 404})
    }
  })
  t.after(() => h.cleanup())

  // 3A. Simulate a denied high-privilege turn first, then immediately write default directory preferences
  const blockedWrite = await h.callApi('POST', '/jarvis/v1/tasks', {
    prompt: '移动文件',
    manual_executor: 'mac-local-executor',
    conversation_id: 'conv-mem-verify',
    action_params: {
      capability_id: 'mac.files.trash',
      paths: [path.join(h.downloadsDir, 'nonexistent.txt')]
    }
  })
  assert.equal(blockedWrite.task.status, 'awaiting_confirmation')
  await h.callApi('POST', `/jarvis/v1/tasks/${blockedWrite.task.task_id}/deny`, {})

  // 3B. Save verified default directories via REST API & ReAct tool `memory_save_verified`
  const imgPref = await h.callApi('POST', '/jarvis/v1/memories/preferences', {
    category: 'images',
    directory: '~/Pictures/CustomAI'
  })
  assert.equal(imgPref.ok, true)
  assert.equal(imgPref.verified, true)
  assert.equal(imgPref.key, 'default_dir.images')
  assert.equal(imgPref.value, '~/Pictures/CustomAI')
  assert.equal(imgPref.verification_proof.sqlite_verified, true)
  assert.equal(imgPref.verification_proof.markdown_verified, true)

  const docToolPref = await h.runtime.coreTools.executeToolCall('memory_save_verified', {
    category: 'documents',
    directory: '~/Documents/ButlerNotes'
  })
  assert.equal(docToolPref.verified, true)
  assert.equal(docToolPref.verification_proof.sqlite_verified, true)
  assert.equal(docToolPref.verification_proof.markdown_verified, true)

  const dlToolPref = await h.runtime.coreTools.executeToolCall('memory_save_verified', {
    category: 'downloads',
    directory: '~/Downloads/ButlerInbox'
  })
  assert.equal(dlToolPref.verified, true)

  // Verify on-disk ~/.jarvis/memory/MEMORY.md permissions (0600) and exact lines
  const mdFile = path.join(h.rootDir, '.jarvis', 'memory', 'MEMORY.md')
  assert.equal(fs.existsSync(mdFile), true)
  const mdMode = fs.statSync(mdFile).mode & 0o777
  assert.equal(mdMode, 0o600)
  const mdContent = fs.readFileSync(mdFile, 'utf8')
  assert.match(mdContent, /\[偏好:default_dir\.images\].*~\/Pictures\/CustomAI/)
  assert.match(mdContent, /\[偏好:default_dir\.documents\].*~\/Documents\/ButlerNotes/)
  assert.match(mdContent, /\[偏好:default_dir\.downloads\].*~\/Downloads\/ButlerInbox/)

  const getPrefs = await h.callApi('GET', '/jarvis/v1/memories/preferences')
  assert.equal(getPrefs.directories.images.display_path, '~/Pictures/CustomAI')
  assert.equal(getPrefs.directories.documents.display_path, '~/Documents/ButlerNotes')
  assert.equal(getPrefs.directories.downloads.display_path, '~/Downloads/ButlerInbox')

  // 3C. `image_generate` automatically saves copy into remembered `~/Pictures/CustomAI`!
  const {task: imgTask} = h.runtime.jarvisLedger.createTask({prompt: '画一张竹林水墨画', nowMs: h.nowFn()})
  const genOut = await h.runtime.coreTools.generateImageArtifact(
    {prompt: '竹林水墨画'},
    {taskId: imgTask.task_id, gatewayUrl: 'http://127.0.0.1:3425'}
  )
  assert.ok(genOut.saved_tilde_path?.startsWith('~/Pictures/CustomAI/'), `Expected ~/Pictures/CustomAI/*, got ${genOut.saved_tilde_path}`)
  assert.equal(fs.existsSync(path.join(h.rootDir, genOut.saved_tilde_path.slice(2))), true)

  // 3D. `file_write_or_move_local` with bare filename automatically targets remembered `~/Documents/ButlerNotes`!
  const stagedDoc = h.runtime.coreTools.stageLocalFileMutation(
    {operation: 'write', target_path: 'daily-summary.md', content: '# 今日纪要\n一切正常'},
    {taskId: 'task-doc-default-dir'}
  )
  assert.equal(stagedDoc.targets[0], '~/Documents/ButlerNotes/daily-summary.md')
  h.runtime.coreTools.executeApprovedLocalFileMutation('task-doc-default-dir')
  assert.equal(
    fs.readFileSync(path.join(h.rootDir, 'Documents', 'ButlerNotes', 'daily-summary.md'), 'utf8'),
    '# 今日纪要\n一切正常'
  )
})

test('4) ProcessWatchdog: auto self-heal first ("自动自愈"), immediate Boss Decision escalation on failure ("继续/换路"), and resolution', async t => {
  const h = createButlerTestHarness()
  t.after(() => h.cleanup())

  // 4A. Service 1: Unhealthy -> self-heal succeeds -> 0 Boss Decision, emits `watchdog_self_healed`
  let svc1Healthy = false
  let svc1HealCalls = 0
  h.runtime.butlerDaemon.registerWatchdogService({
    service_id: 'local-helper-daemon',
    name: '本地辅助守护进程',
    target: '127.0.0.1:19400',
    fallback_route: 'dsh',
    probeFn: async () => ({ok: svc1Healthy, detail: svc1Healthy ? 'listening' : 'ECONNREFUSED'}),
    selfHealFn: async () => {
      svc1HealCalls += 1
      svc1Healthy = true
      return {detail: 'respawned clean daemon'}
    }
  })

  // 4B. Service 2: Unhealthy -> self-heal fails -> escalates WS `butler.alert` + Boss Decision card!
  let svc2HealCalls = 0
  h.runtime.butlerDaemon.registerWatchdogService({
    service_id: 'broken-bridge-daemon',
    name: '故障桥接服务',
    target: '127.0.0.1:19401',
    fallback_route: 'dsh',
    probeFn: async () => ({ok: false, detail: 'process crashed with code 1'}),
    selfHealFn: async () => {
      svc2HealCalls += 1
      throw new Error('port 19401 bind failed')
    }
  })

  const tickRes = await h.callApi('POST', '/jarvis/v1/butler/watchdog/tick', {})
  assert.equal(tickRes.ok, true)
  assert.equal(svc1HealCalls, 1)
  assert.equal(svc2HealCalls, 1)

  const watchdogList = await h.callApi('GET', '/jarvis/v1/butler/watchdog')
  const s1 = watchdogList.services.find(s => s.service_id === 'local-helper-daemon')
  const s2 = watchdogList.services.find(s => s.service_id === 'broken-bridge-daemon')
  assert.equal(s1.status, 'healthy')
  assert.equal(s2.status, 'escalated')

  // Verify WS `butler.alert` frames emitted for both self-heal and escalation
  const alertFrames = h.wsBroadcastFrames.filter(f => f.event_type === 'butler.alert')
  assert.ok(alertFrames.some(f => f.payload.kind === 'watchdog_self_healed' && f.payload.requires_decision === false))
  const escalatedFrame = alertFrames.find(f => f.payload.kind === 'watchdog_escalated' && f.payload.requires_decision === true)
  assert.ok(escalatedFrame, 'Must broadcast real-time watchdog_escalated butler.alert frame')
  assert.equal(escalatedFrame.payload.card.card_type, 'tiered_approval_card')
  assert.equal(escalatedFrame.payload.card.card_variant, 'boss_decision')

  // Resolve Boss Decision by choosing `switch_route` -> switches service to degraded_fallback & acknowledges alert
  const pendingDecisions = await h.callApi('GET', '/jarvis/v1/butler/decisions?status=pending')
  assert.equal(pendingDecisions.count, 1)
  const decisionId = pendingDecisions.items[0].decision_id

  const resolved = await h.callApi('POST', `/jarvis/v1/butler/decisions/${decisionId}/resolve`, {
    choice: 'switch_route',
    target_route: 'dsh'
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.decision.status, 'resolved')
  assert.equal(resolved.follow_up.watchdog_action, 'switched_fallback')

  const s2After = h.runtime.butlerDaemon.getWatchdogService('broken-bridge-daemon')
  assert.equal(s2After.status, 'degraded_fallback')
  assert.equal(s2After.paused, true)
})

test('5) QuotaButler (<20% low quota & expiring-idle alerts) + CRITICAL RED LINE: Round-11 merge & backlog hold never auto-resumes', async t => {
  let drainQueueCalls = 0
  let releaseCalls = 0
  const spyHubDispatcher = {
    drainQueue() {
      drainQueueCalls += 1
      throw new Error('FORBIDDEN: drainQueue must never be called by Butler!')
    },
    release() {
      releaseCalls += 1
      throw new Error('FORBIDDEN: Round-11 release/merge must never be called by Butler!')
    }
  }

  const h = createButlerTestHarness({
    hubDispatcher: spyHubDispatcher,
    getLiveQuotas: () => ({
      collected_at: '2026-12-10T12:00:00Z',
      pools: [
        {
          provider: 'codex',
          windows: [
            {
              name: '5h',
              remaining_pct: 14,
              resets_at_utc: '2026-12-10T15:30:00Z'
            }
          ]
        },
        {
          provider: 'claude',
          windows: [
            {
              name: 'weekly',
              remaining_pct: 82,
              resets_at_utc: '2026-12-10T18:00:00Z'
            }
          ]
        }
      ]
    })
  })
  t.after(() => h.cleanup())

  const quotaReport = await h.callApi('GET', '/jarvis/v1/butler/quotas')
  assert.equal(quotaReport.round11_backlog_hold.active, false)
  assert.equal(quotaReport.round11_backlog_hold.configurable, true)
  assert.equal(quotaReport.round11_backlog_hold.auto_resume_dispatch, true)
  assert.equal(quotaReport.round11_backlog_hold.auto_merge_round11, true)
  assert.equal(quotaReport.low_pools.length, 1)
  assert.equal(quotaReport.low_pools[0].provider, 'codex')
  assert.equal(quotaReport.expiring_idle_pools.length, 1)
  assert.equal(quotaReport.expiring_idle_pools[0].provider, 'claude')

  // Run full butler tick and verify alerts fire while 0 unrequested queue drains occur
  const tickOut = await h.callApi('POST', '/jarvis/v1/butler/tick', {})
  assert.equal(tickOut.ok, true)
  assert.equal(tickOut.low_quota_count, 1)
  assert.equal(tickOut.expiring_idle_quota_count, 1)
  assert.equal(drainQueueCalls, 0, 'Butler tick MUST NOT drain Hub backlog queue unrequested')
  assert.equal(releaseCalls, 0, 'Butler tick MUST NOT auto-merge unrequested')

  // R5: Configurable hold — default unlocked allows explicit auto-resume without 409; explicit policy lock throws 409
  assert.equal(ROUND11_AND_BACKLOG_HOLD.active, false)
  assert.equal(assertButlerNeverResumesRound11OrBacklog({autoResumeRound11: true}), true)
  assert.equal(assertButlerNeverResumesRound11OrBacklog({drainHubQueue: true}), true)
  assert.throws(
    () => assertButlerNeverResumesRound11OrBacklog({autoResumeRound11: true}, {holdPolicy: {active: true, reason: 'locked'}}),
    err => err?.code === 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN' && err?.status === 409
  )
  assert.throws(
    () => assertButlerNeverResumesRound11OrBacklog({drainHubQueue: true}, {holdPolicy: {active: true, reason: 'locked'}}),
    err => err?.code === 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN' && err?.status === 409
  )
})

test('6) ScheduleAndCalendarButler: quasi-real-time schedules, proactive Harness preparation & upcoming Calendar prep', async t => {
  const h = createButlerTestHarness({
    calendarProvider: async ({nowMs}) => [
      {
        id: 'cal-arch-review-1',
        title: '下午产品架构评审会',
        start_at: new Date(nowMs + 40 * 60_000).toISOString(),
        location: '线上会议室',
        prep_prompt: '提炼本周核心指标与待拍板议题'
      }
    ]
  })
  t.after(() => h.cleanup())

  const prepCalls = []
  h.runtime.harnessDispatcher.dispatchProactivePrep = async req => {
    prepCalls.push(req)
    return {
      summary_markdown: `已完成「${req.title}」材料准备：共整理 3 项关键指标与议程。`
    }
  }

  // Create one-shot reminder (+10s) and recurring harness_prep (+20s, interval 300s)
  const oneShot = await h.callApi('POST', '/jarvis/v1/butler/schedules', {
    title: '喝水休息提醒',
    kind: 'reminder',
    schedule_type: 'once',
    delay_seconds: 10
  })
  const recurringPrep = await h.callApi('POST', '/jarvis/v1/butler/schedules', {
    title: '每日晨会简报预备',
    kind: 'harness_prep',
    schedule_type: 'interval',
    delay_seconds: 20,
    interval_seconds: 300,
    prep_prompt: '汇总昨日完成项与今日重点日程'
  })
  assert.equal(oneShot.schedule.status, 'active')
  assert.equal(recurringPrep.schedule.status, 'active')

  // Advance clock +25s and tick butler daemon
  h.advanceClockMs(25_000)
  const tickOut = await h.callApi('POST', '/jarvis/v1/butler/tick', {})
  assert.equal(tickOut.schedules_fired, 2)
  assert.equal(prepCalls.length, 1)
  assert.equal(prepCalls[0].title, '每日晨会简报预备')

  const afterOneShot = h.runtime.butlerDaemon.getSchedule(oneShot.schedule.schedule_id)
  const afterRecurring = h.runtime.butlerDaemon.getSchedule(recurringPrep.schedule.schedule_id)
  assert.equal(afterOneShot.status, 'completed')
  assert.equal(afterOneShot.run_count, 1)
  assert.equal(afterRecurring.status, 'active')
  assert.equal(afterRecurring.run_count, 1)
  assert.ok(afterRecurring.last_result_summary.includes('已完成「每日晨会简报预备」材料准备'))

  // Inspect upcoming calendar with proactive preparation
  const calRes = await h.callApi('GET', '/jarvis/v1/butler/calendar?within_hours=4&prepare=1')
  assert.equal(calRes.events.length, 1)
  assert.equal(calRes.events[0].title, '下午产品架构评审会')
  assert.equal(calRes.preparations.length, 1)
  assert.equal(prepCalls.length, 2)
})

test('7) AssetInventoryButler (0600 ledger, Mac probe, near-expiry alert, secret guard) & Spotlight natural-language file search without path', async t => {
  const h = createButlerTestHarness()
  t.after(() => h.cleanup())

  // 7A. Record custom cloud subscription expiring in 3 days (remind_days_before = 7)
  const expIso = new Date(h.nowFn() + 3 * 86_400_000).toISOString()
  const added = await h.callApi('POST', '/jarvis/v1/butler/assets', {
    category: 'subscription',
    name: '主力开发域名与云盘续费',
    provider: 'CloudProvider',
    expires_at: expIso,
    remind_days_before: 7,
    notes: '到期前核对账单续期'
  })
  assert.equal(added.ok, true)

  const ledgerFile = path.join(h.rootDir, '.jarvis', 'assets', 'inventory.json')
  assert.equal(fs.existsSync(ledgerFile), true)
  assert.equal(fs.statSync(ledgerFile).mode & 0o777, 0o600, 'Asset inventory file must enforce 0600 permissions')

  // Reject storing plaintext secrets in asset inventory
  await assert.rejects(
    () => h.callApi('POST', '/jarvis/v1/butler/assets', {
      category: 'account',
      name: '测试密钥拦截',
      notes: 'api_key=sk-test-abcdefghijklmnopqrstuvwxyz123456'
    }),
    err => err?.status === 400
  )

  const inv = await h.callApi('GET', '/jarvis/v1/butler/assets')
  assert.ok(inv.live_mac.cpu_cores >= 1)
  assert.ok(inv.live_mac.ram_total_gib > 0)
  assert.equal(inv.recorded_assets.length, 1)
  assert.equal(inv.expiring_assets.length, 1)
  assert.equal(inv.expiring_assets[0].expiring_soon, true)

  await h.callApi('POST', '/jarvis/v1/butler/tick', {})
  assert.ok(h.wsBroadcastFrames.some(f => f.event_type === 'butler.alert' && f.payload.kind === 'asset_expiring'))

  // 7B. Spotlight natural-language search (`local_spotlight_search`) without providing directory path
  const nestedProjectDir = path.join(h.documentsDir, '2026规划', '架构组')
  fs.mkdirSync(nestedProjectDir, {recursive: true})
  const targetDoc = path.join(nestedProjectDir, 'Q4总管家升级方案定稿.md')
  fs.writeFileSync(targetDoc, '# 总管家升级方案')

  // Sensitive .ssh file MUST never leak into search results
  const sshDir = path.join(h.rootDir, '.ssh')
  fs.mkdirSync(sshDir, {recursive: true})
  fs.writeFileSync(path.join(sshDir, 'Q4总管家升级_id_rsa'), 'SENSITIVE')

  const searchRes = await h.runtime.coreTools.executeToolCall('local_spotlight_search', {
    query: '总管家升级方案',
    kind: 'documents'
  })
  assert.equal(searchRes.ok, true)
  assert.ok(searchRes.total_found >= 1)
  assert.equal(searchRes.items[0].tilde_path, '~/Documents/2026规划/架构组/Q4总管家升级方案定稿.md')
  assert.equal(searchRes.items.some(i => i.tilde_path.includes('.ssh')), false)
})

test('8) Real Browser Automation E2E & Chief Butler Soul Framing: L0 read/screenshot/safe-download direct, High-Risk form submit -> TTL approval -> immediate browser execution', async t => {
  let submittedPayloads = []
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && u.pathname === '/portal') {
      res.writeHead(200, {'content-type': 'text/html; charset=utf-8'})
      res.end(`<!doctype html>
        <html>
          <head><title>内部控制台门户</title></head>
          <body>
            <h1>欢迎来到门户</h1>
            <a href="/docs/guide">使用指南</a>
            <form method="POST" action="/portal/login-submit">
              <input type="text" name="account" value="owner" />
              <input type="password" name="password" />
              <input type="submit" value="登录提交" />
            </form>
          </body>
        </html>`)
      return
    }
    if (req.method === 'GET' && u.pathname === '/files/manual.pdf') {
      res.writeHead(200, {'content-type': 'application/pdf'})
      res.end(Buffer.from('%PDF-1.4-jarvis-butler-manual'))
      return
    }
    if (req.method === 'POST' && u.pathname === '/portal/login-submit') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8')
        submittedPayloads.push(bodyStr)
        res.writeHead(200, {'content-type': 'text/html; charset=utf-8'})
        res.end('<html><head><title>登录提交成功</title></head><body><h1>操作已生效</h1></body></html>')
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const {port} = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const h = createButlerTestHarness({allowLoopbackMediaForTest: true})
  // Inject deterministic fast screenshot capture so unit test never launches GUI Chrome
  h.runtime.browserController.driver = {
    captureScreenshot: async () =>
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l9i8AAAAASUVORK5CYII=', 'base64')
  }
  t.after(() => {
    try { server.close() } catch {}
    h.cleanup()
  })

  // Save custom downloads & screenshots default directories first
  await h.callApi('POST', '/jarvis/v1/memories/preferences', {
    category: 'downloads',
    directory: '~/Downloads/BrowserDrops'
  })
  await h.callApi('POST', '/jarvis/v1/memories/preferences', {
    category: 'screenshots',
    directory: '~/Pictures/BrowserShots'
  })

  // 8A. L0 read-only `open_url` runs directly without confirmation and frames DOM snapshot in T2 <untrusted_data>
  const opened = await h.callApi('POST', '/jarvis/v1/browser/control', {
    action: 'open_url',
    url: `${baseUrl}/portal`,
    conversation_id: 'conv-browser-e2e'
  })
  assert.equal(opened.ok, true)
  assert.equal(opened.requires_confirmation, false)
  assert.equal(opened.title, '内部控制台门户')
  assert.equal(opened.forms_count, 1)
  assert.equal(opened.forms[0].has_password_field, true)
  assert.match(opened.framed_content, /<untrusted_data .*taint="T2">/)

  // 8B. `screenshot` runs at L1 directly and saves PNG into remembered `~/Pictures/BrowserShots`
  const shotRes = await h.callApi('POST', '/jarvis/v1/browser/control', {
    action: 'screenshot',
    url: `${baseUrl}/portal`,
    filename: 'portal-home.png',
    conversation_id: 'conv-browser-e2e'
  })
  assert.equal(shotRes.requires_confirmation, false)
  assert.equal(shotRes.screenshot.display_path, '~/Pictures/BrowserShots/portal-home.png')
  assert.equal(fs.existsSync(path.join(h.rootDir, 'Pictures', 'BrowserShots', 'portal-home.png')), true)

  // 8C. Safe `download` into remembered default downloads directory runs directly at L1
  const dlRes = await h.callApi('POST', '/jarvis/v1/browser/control', {
    action: 'download',
    url: `${baseUrl}/files/manual.pdf`,
    conversation_id: 'conv-browser-e2e'
  })
  assert.equal(dlRes.requires_confirmation, false)
  assert.equal(dlRes.display_path, '~/Downloads/BrowserDrops/manual.pdf')
  assert.equal(fs.existsSync(path.join(h.rootDir, 'Downloads', 'BrowserDrops', 'manual.pdf')), true)

  // 8D. Login/password form `submit` stages Special High-Risk TTL approval card (0 POSTs before approval!)
  const stagedSubmit = await h.callApi('POST', '/jarvis/v1/browser/control', {
    action: 'submit',
    url: `${baseUrl}/portal`,
    action_url: `${baseUrl}/portal/login-submit`,
    method: 'POST',
    fields: {account: 'owner', password: 'demo-login-pass'},
    conversation_id: 'conv-browser-e2e'
  })
  assert.equal(stagedSubmit.requires_confirmation, true)
  assert.equal(stagedSubmit.task.status, 'awaiting_confirmation')
  assert.equal(stagedSubmit.card.is_special_high_risk, true)
  assert.deepEqual(stagedSubmit.card.allowed_decisions, ['allow_once', 'deny', 'allow_ttl'])
  assert.equal(submittedPayloads.length, 0, '0 browser form submissions before approval!')

  // Approve with 60s TTL -> immediately executes form POST in browser & captures post-submit title + screenshot!
  const approvedSubmit = await h.callApi('POST', `/jarvis/v1/tasks/${stagedSubmit.task.task_id}/approve`, {
    decision: 'allow_ttl',
    ttl_seconds: 60
  })
  assert.equal(approvedSubmit.decision_applied, 'allow_ttl')
  assert.equal(approvedSubmit.task.status, 'completed')
  assert.equal(submittedPayloads.length, 1, 'Browser POST must execute immediately upon approval')
  assert.match(approvedSubmit.task.final_result.summary_markdown, /登录提交成功/)

  // 8E. Verify unified `/jarvis/v1/butler/status` snapshot & non-destructive Chief Local Butler Soul compilation
  const statusSnap = await h.callApi('GET', '/jarvis/v1/butler/status')
  assert.equal(statusSnap.round11_backlog_hold.active, false)
  assert.equal(statusSnap.round11_backlog_hold.configurable, true)
  assert.equal(statusSnap.remembered_directories.downloads.display_path, '~/Downloads/BrowserDrops')
  assert.ok(statusSnap.permissions.active_grants_count >= 1)

  // Verify Soul compiler frames Chief Local Butler identity AND preserves existing user SOUL.md untouched
  const personaDir = path.join(h.rootDir, '.jarvis', 'persona')
  fs.mkdirSync(personaDir, {recursive: true})
  const customSoulPath = path.join(personaDir, 'SOUL.md')
  fs.writeFileSync(customSoulPath, '# 用户自定义人格保留校验\n- 保持干练简洁\n')
  const compiled = compileJarvisSoul({personaDir, homeDir: h.rootDir, forceReload: true})
  assert.match(compiled.prompt, /常驻本地总管家/)
  assert.match(compiled.prompt, /用户自定义人格保留校验/)
  assert.equal(fs.readFileSync(customSoulPath, 'utf8'), '# 用户自定义人格保留校验\n- 保持干练简洁\n')
})
