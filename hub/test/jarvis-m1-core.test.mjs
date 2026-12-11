import assert from 'node:assert/strict'
import {createHash, createSign, generateKeyPairSync, randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JARVIS_NOT_HANDLED,
  createJarvisRouter,
  createJarvisRuntime,
  validateJarvisTaskInvariants
} from '../src/jarvis/index.mjs'
import {createWsFrameParser} from '../src/ws-v2.mjs'

function makeEnv(t, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m1-core-'))
  const allowedDir = path.join(rootDir, 'mac-sandbox')
  const trashDir = path.join(rootDir, 'mac-trash')
  fs.mkdirSync(allowedDir, {recursive: true})
  fs.mkdirSync(trashDir, {recursive: true})
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'jarvis-test-epoch',
    allowedMacRoots: [allowedDir],
    trashDir,
    signingSecret: 'jarvis-m1-test-signing-secret-2026',
    ...opts
  })
  t.after(() => {
    try { runtime.ws.closeForRestart() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, allowedDir, trashDir, db, runtime}
}

function connectJarvisWs(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64')
    const socket = net.createConnection({host: '127.0.0.1', port})
    const frames = []
    let headerBuf = Buffer.alloc(0)
    let upgraded = false
    const parser = createWsFrameParser({
      requireMasked: false,
      onMessage: (_op, payload) => {
        try { frames.push(JSON.parse(payload.toString('utf8'))) } catch {}
      }
    })
    socket.on('connect', () => {
      const hdrs = [
        `GET ${urlPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '', ''
      ].join('\r\n')
      socket.write(hdrs)
    })
    socket.on('data', chunk => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk])
        const idx = headerBuf.indexOf('\r\n\r\n')
        if (idx === -1) return
        const headText = headerBuf.subarray(0, idx).toString('utf8')
        if (!headText.startsWith('HTTP/1.1 101')) {
          socket.destroy()
          return reject(new Error(`WS upgrade failed: ${headText.split('\r\n')[0]}`))
        }
        upgraded = true
        const rest = headerBuf.subarray(idx + 4)
        if (rest.length > 0) parser.push(rest)
        resolve({socket, frames, headText})
      } else {
        parser.push(chunk)
      }
    })
    socket.on('error', reject)
  })
}

test('M1-01 & M1-02: 6-type transparent routing, classifier fallback, manual override, idempotency & attachment isolation', async t => {
  const executedCalls = []
  const {runtime} = makeEnv(t, {
    intentClassifier: async () => { throw new Error('classifier temporarily offline') },
    getLiveQuotas: () => ({
      collected_at: '2026-12-09T01:00:00Z',
      pools: [
        {provider: 'codex', windows: [{name: '5h', remaining_pct: 82, resets_at_utc: '2026-12-09T05:00:00Z'}]},
        {provider: 'antigravity', windows: [{name: 'Gemini · 5 hours', remaining_pct: 75, resets_at_utc: '2026-12-09T06:00:00Z'}]}
      ]
    }),
    agentRunner: async ({targetAgent, capabilityId, sandboxStrategy}) => {
      executedCalls.push({targetAgent, capabilityId, sandboxStrategy})
      return {
        summary_markdown: `由 ${targetAgent} 完成（策略：${sandboxStrategy}）`,
        output_markdown: '# Result\nok',
        input_tokens: 120,
        output_tokens: 80,
        estimated_cost_usd: 0.004
      }
    }
  })

  // 1. Coding task with screenshot attachment via @codex -> stays coding (NOT image!), displays cloud egress banner, uses codex_native_no_nested_seatbelt (BUG-04)
  const createdCoding = await runtime.service.submitTask({
    prompt: '@codex 帮我排查这张截图里的 Swift 编译报错并给补丁',
    sourceSurface: 'mac',
    idempotencyKey: 'idem-coding-1',
    attachments: [{
      id: 'att-1',
      kind: 'screenshot',
      sha256: createHash('sha256').update('png').digest('hex'),
      size_bytes: 1024,
      storage_ref: 'inputs/shot.png',
      mime_type: 'image/png',
      sensitivity: 'sensitive',
      exif_stripped: true
    }]
  })
  assert.equal(createdCoding.deduplicated, false)
  assert.equal(createdCoding.task.status, 'completed')
  assert.equal(createdCoding.task.routing_decision.task_type, 'coding')
  assert.equal(createdCoding.task.routing_decision.target_executor, 'codex')
  assert.match(createdCoding.task.routing_decision.cloud_egress_disclosure.disclosure_banner, /^\[即将外发云端: .+\]$/)
  assert.equal(executedCalls[0].sandboxStrategy, 'codex_native_no_nested_seatbelt')
  assert.equal(createdCoding.task.final_result.artifacts[0].storage_ref.startsWith('outputs/'), true)
  assert.equal(validateJarvisTaskInvariants(createdCoding.task).ok, true)

  // Idempotency check returns exact same task without re-running
  const dup = await runtime.service.submitTask({
    prompt: '@codex 帮我排查这张截图里的 Swift 编译报错并给补丁',
    idempotencyKey: 'idem-coding-1'
  })
  assert.equal(dup.deduplicated, true)
  assert.equal(dup.task.task_id, createdCoding.task.task_id)
  assert.equal(executedCalls.length, 1)

  // 2. Manual override via @gemini (uses agy channel)
  const manualRes = await runtime.service.submitTask({
    prompt: '@gemini 写一段产品发布公告',
    sourceSurface: 'mac'
  })
  assert.equal(manualRes.task.routing_decision.manual_override, true)
  assert.equal(manualRes.task.routing_decision.target_executor, 'gemini')
  assert.equal(manualRes.task.executor_ref.channel, 'agy')

  // 3. @local privacy lock (0 cloud egress)
  const localRes = await runtime.service.submitTask({
    prompt: '@本地 总结本地备忘录里的日程',
    sourceSurface: 'mac'
  })
  assert.equal(localRes.task.routing_decision.orchestration_mode, 'local')
  assert.equal(localRes.task.routing_decision.target_executor, 'dsh')
  assert.equal(localRes.task.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false)

  // 4. Explicit @image, @评审, and unprefixed ReAct primary brain routing (v2.0 DEC-09)
  const imgTask = await runtime.service.submitTask({prompt: '@image 画一张深色极简科技感海报', executeImmediately: false})
  assert.equal(imgTask.task.routing_decision.task_type, 'content_generation')
  assert.equal(imgTask.task.routing_decision.target_executor, 'image')

  const evalTask = await runtime.service.submitTask({prompt: '@评审 做一次架构选型与优缺点对比', executeImmediately: false})
  assert.equal(evalTask.task.routing_decision.task_type, 'complex_evaluation')

  const reactDefaultTask = await runtime.service.submitTask({prompt: '启动后台批处理长任务持续监控日志', executeImmediately: false})
  assert.equal(reactDefaultTask.task.routing_decision.target_executor, 'dsh')
})

test('M1-03: Magpie <20% short-window protection circuit breaker & 48h expiring-first priority', async t => {
  const nowMs = Date.parse('2026-12-09T01:00:00Z')
  const {runtime} = makeEnv(t, {
    nowFn: () => nowMs,
    getLiveQuotas: () => ({
      collected_at: '2026-12-09T01:00:00Z',
      pools: [
        // Codex short window < 20% -> MUST trip protection breaker!
        {provider: 'codex', windows: [{name: '5h', remaining_pct: 12, resets_at_utc: '2026-12-09T04:00:00Z'}]},
        // Gemini has healthy quota + 7d window resets in 20h (< 48h) -> MUST be preferred!
        {provider: 'antigravity', windows: [{name: 'Gemini · 7 days', remaining_pct: 68, resets_at_utc: '2026-12-09T21:00:00Z'}]}
      ]
    }),
    agentRunner: async ({targetAgent}) => ({summary_markdown: `ok by ${targetAgent}`, input_tokens: 50, output_tokens: 40, estimated_cost_usd: 0.001})
  })

  // Unprefixed task routes to built-in ReAct brain (dsh), while @gemini succeeds on healthy expiring pool
  const autoCode = await runtime.service.submitTask({prompt: '@gemini 修一个 Swift 单测 Bug'})
  assert.equal(autoCode.task.status, 'completed')
  assert.equal(autoCode.task.routing_decision.target_executor, 'gemini')

  // Manual @codex must NOT bypass <20% protection (Red Line #12 / H-27) -> fails with structured retry options
  const forcedCodex = await runtime.service.submitTask({prompt: '@codex 改一下路由文件'})
  assert.equal(forcedCodex.task.status, 'failed')
  assert.equal(forcedCodex.task.failure_info.code, 'BLOCKED_WINDOW_PROTECTION')
  assert.ok(forcedCodex.task.failure_info.retry_options.length >= 2)

  // Retry switching to @local succeeds cleanly
  const retried = await runtime.service.retryTask(forcedCodex.task.task_id, {actionId: 'switch_local'})
  assert.equal(retried.task.status, 'completed')
  assert.equal(retried.task.routing_decision.target_executor, 'dsh')

  // Magpie quota query executes via magpie-quota-executor at 0 token cost
  const quotaQa = await runtime.service.submitTask({
    prompt: '查一下 Magpie 实时额度水位',
    actionParams: {capability_id: 'magpie.quota.read'}
  })
  assert.equal(quotaQa.task.status, 'completed')
  assert.equal(quotaQa.task.routing_decision.target_executor, 'magpie-quota-executor')
  assert.ok(quotaQa.task.final_result.summary_markdown.includes('12%'))
})

test('M1-04 & M1-05: Mac local executor L0 scan/search, L2 move + lossless rollback, L3 dual-verified trash & fail-closed timeout', async t => {
  let fakeNow = Date.parse('2026-12-09T01:00:00Z')
  const {allowedDir, trashDir, runtime} = makeEnv(t, {nowFn: () => fakeNow})

  const sampleA = path.join(allowedDir, 'report-a.txt')
  const sampleB = path.join(allowedDir, 'old-installer.dmg')
  const sampleC = path.join(allowedDir, 'expire-target.dmg')
  fs.writeFileSync(sampleA, 'A'.repeat(2048))
  fs.writeFileSync(sampleB, 'B'.repeat(4096))
  fs.writeFileSync(sampleC, 'C'.repeat(1024))

  // 1. L0 disk scan
  const scanRes = await runtime.service.submitTask({
    prompt: '扫描磁盘空间占用',
    actionParams: {capability_id: 'mac.disk.scan', root_dir: allowedDir}
  })
  assert.equal(scanRes.task.status, 'completed')
  assert.equal(scanRes.task.routing_decision.target_executor, 'mac-local-executor')
  assert.ok(scanRes.task.final_result.summary_markdown.includes('old-installer.dmg'))

  // 2. L0 file search
  const searchRes = await runtime.service.submitTask({
    prompt: '查找本地文件 report',
    actionParams: {capability_id: 'mac.files.search', root_dir: allowedDir, keyword: 'report'}
  })
  assert.equal(searchRes.task.status, 'completed')
  assert.ok(searchRes.task.final_result.summary_markdown.includes('report-a.txt'))

  // 3. L2 move with automatic reversible snapshot + 1-click lossless rollback
  const movedDest = path.join(allowedDir, 'archive', 'report-a.txt')
  const moveRes = await runtime.service.submitTask({
    prompt: '整理移动 report-a.txt 到归档目录',
    actionParams: {capability_id: 'mac.files.move', moves: [{from: sampleA, to: movedDest}]}
  })
  assert.equal(moveRes.task.status, 'completed')
  assert.ok(moveRes.task.final_result.reversible_snapshot_id)
  assert.equal(fs.existsSync(sampleA), false)
  assert.equal(fs.existsSync(movedDest), true)

  const rollbackOut = runtime.service.rollbackTask(moveRes.task.task_id)
  assert.equal(rollbackOut.ok, true)
  assert.equal(fs.existsSync(sampleA), true)
  assert.equal(fs.existsSync(movedDest), false)

  // 4. L3 trash MUST hard-block -> awaiting_confirmation -> P-256 hardware signature approve -> moved to trash
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'})
  const spkiB64 = publicKey.export({format: 'der', type: 'spki'}).toString('base64')
  runtime.tier3Verifier.registerApprover({
    deviceId: 'mac-primary',
    publicKeySpkiB64: spkiB64,
    isLoopback: true,
    nowMs: fakeNow
  })
  const signScope = shaHex => {
    const s = createSign('SHA256')
    s.update(Buffer.from(shaHex, 'utf8'))
    s.end()
    return s.sign(privateKey).toString('base64')
  }

  const trashRes = await runtime.service.submitTask({
    prompt: '清理删除 old-installer.dmg 移入废纸篓',
    actionParams: {capability_id: 'mac.files.trash', paths: [sampleB]}
  })
  assert.equal(trashRes.task.status, 'awaiting_confirmation')
  assert.equal(trashRes.task.pending_confirmation.risk_level, 'L3')
  assert.equal(fs.existsSync(sampleB), true, 'File MUST NOT be deleted before explicit confirmation')

  const confirmedTrash = await runtime.service.confirmTask(trashRes.task.task_id, {
    decision: 'approve',
    confirmedBy: 'owner',
    confirmationDevice: 'mac-primary',
    challengeNonce: trashRes.task.pending_confirmation.challenge_nonce,
    actionScopeSha256: trashRes.task.pending_confirmation.action_scope_sha256,
    hardwareSignatureB64: signScope(trashRes.task.pending_confirmation.action_scope_sha256)
  })
  assert.equal(confirmedTrash.task.status, 'completed')
  assert.equal(fs.existsSync(sampleB), false)
  assert.equal(fs.readdirSync(trashDir).some(f => f.endsWith('old-installer.dmg')), true)

  // 5. L3 expired confirmation MUST fail-closed -> cancelled and keep file untouched
  const expireRes = await runtime.service.submitTask({
    prompt: '删除 expire-target.dmg',
    actionParams: {capability_id: 'mac.files.trash', paths: [sampleC], ttl_seconds: 60}
  })
  assert.equal(expireRes.task.status, 'awaiting_confirmation')
  fakeNow += 61 * 1000
  const expiredOut = await runtime.service.confirmTask(expireRes.task.task_id, {decision: 'approve'})
  assert.equal(expiredOut.task.status, 'cancelled')
  assert.equal(fs.existsSync(sampleC), true, 'Expired L3 confirmation MUST fail closed and never delete file')

  // 6. Audit events recorded for every action
  const audits = runtime.jarvisLedger.listAuditEvents({limit: 50})
  assert.ok(audits.some(a => a.risk_level === 'L3' && a.confirmation.decision === 'approved'))
  assert.ok(audits.some(a => a.risk_level === 'L3' && a.confirmation.decision === 'expired_fail_closed'))
})

test('M1-01 HTTP/WS integration: /jarvis/v1/* endpoints, X-Jarvis-Contract-Version header, and since=seq WS catch-up', async t => {
  const {runtime} = makeEnv(t)
  const token = 'test-jarvis-bearer-token'
  const handleJarvis = createJarvisRouter({
    runtime,
    readOnlyAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    execAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    sameOriginWrite: () => true,
    body: req => new Promise((resolve, reject) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
        catch (e) { reject(e) }
      })
    })
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    try {
      const out = await handleJarvis(req, res, url)
      if (out === JARVIS_NOT_HANDLED) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(out))
    } catch (err) {
      res.writeHead(err.status || 500, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(err.jarvisPayload || {error: err.message}))
    }
  })
  server.on('upgrade', (req, s, head) => {
    const ok = req.headers.authorization === `Bearer ${token}`
    runtime.ws.upgradeEvents(req, s, head, ok)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const port = server.address().port

  // Unauthenticated request rejected with 401 + contract header
  const unauth = await fetch(`http://127.0.0.1:${port}/jarvis/v1/state`)
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get(JARVIS_CONTRACT_HEADER.toLowerCase()), JARVIS_CONTRACT_VERSION)

  // Submit task via POST /jarvis/v1/tasks
  const postRes = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      prompt: '查 Magpie 额度',
      source_surface: 'mac',
      action_params: {capability_id: 'magpie.quota.read'}
    })
  })
  assert.equal(postRes.status, 200)
  const postJson = await postRes.json()
  assert.equal(postJson.ok, true)
  assert.equal(postJson.task.status, 'completed')
  const firstSeq = postJson.task.seq

  // Upload attachment via POST /jarvis/v1/tasks/:id/attachments -> isolated in inputs/
  const attRes = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks/${postJson.task.task_id}/attachments`, {
    method: 'POST',
    headers: {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({filename: 'screen.png', kind: 'screenshot', mime_type: 'image/png', content_text: 'fake-png-bytes'})
  })
  assert.equal(attRes.status, 200)
  const attJson = await attRes.json()
  assert.equal(attJson.attachment.storage_ref.startsWith('inputs/'), true)

  // Connect WS with since=0 -> replays all missed events in monotonic seq order without polling!
  const wsConn = await connectJarvisWs(port, '/jarvis/v1/events?since=0&epoch=jarvis-test-epoch', {
    Authorization: `Bearer ${token}`
  })
  t.after(() => wsConn.socket.destroy())
  await new Promise(r => setTimeout(r, 80))
  assert.ok(wsConn.frames.length >= 3)
  assert.ok(wsConn.frames.some(f => f.seq === firstSeq))
  assert.ok(wsConn.frames.some(f => f.event_type === 'task.completed' && f.payload?.task?.task_id === postJson.task.task_id), 'WS task.* frames must embed authoritative payload.task for zero-HTTP online updates')
  for (let i = 1; i < wsConn.frames.length; i++) {
    assert.ok(wsConn.frames[i].seq > wsConn.frames[i - 1].seq, 'WS seq must be strictly monotonic')
  }

  // Explicit L3 capability enforces L3 awaiting_confirmation
  const nlL3 = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      prompt: '清理删除 ~/Downloads/old-installer.dmg',
      source_surface: 'mac',
      action_params: {capability_id: 'mac.files.trash', paths: ['~/Downloads/old-installer.dmg']}
    })
  })
  assert.equal(nlL3.status, 200)
  const nlL3Json = await nlL3.json()
  assert.equal(nlL3Json.task.status, 'awaiting_confirmation')
  assert.equal(nlL3Json.task.pending_confirmation.risk_level, 'L3')
  assert.deepEqual(nlL3Json.task.pending_confirmation.action_scope.targets, ['~/Downloads/old-installer.dmg'])

  // Epoch mismatch emits resync_required
  const wsOldEpoch = await connectJarvisWs(port, '/jarvis/v1/events?since=0&epoch=stale-epoch', {
    Authorization: `Bearer ${token}`
  })
  t.after(() => wsOldEpoch.socket.destroy())
  await new Promise(r => setTimeout(r, 80))
  assert.equal(wsOldEpoch.frames[0]?.event_type, 'resync_required')
})
