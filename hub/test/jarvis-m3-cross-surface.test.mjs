import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash, createSign, generateKeyPairSync} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JARVIS_NOT_HANDLED,
  createJarvisRouter,
  createJarvisRuntime
} from '../src/jarvis/index.mjs'
import {createWsFrameParser} from '../src/ws-v2.mjs'

async function connectWs(port, wsPath, headers = {}) {
  const socket = net.createConnection({host: '127.0.0.1', port})
  await once(socket, 'connect')
  const key = Buffer.from('jarvis-m3-sync-k').toString('base64')
  const reqLines = [
    `GET ${wsPath} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    '',
    ''
  ]
  socket.write(reqLines.join('\r\n'))
  const frames = []
  let upgraded = false
  let headBuf = Buffer.alloc(0)
  const parser = createWsFrameParser({
    requireMasked: false,
    onMessage: (_op, payload) => {
      try { frames.push(JSON.parse(payload.toString('utf8'))) } catch {}
    }
  })
  await new Promise((resolve, reject) => {
    const onData = chunk => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk])
        const idx = headBuf.indexOf('\r\n\r\n')
        if (idx >= 0) {
          const headerText = headBuf.subarray(0, idx).toString('utf8')
          if (!headerText.startsWith('HTTP/1.1 101')) return reject(new Error(headerText))
          upgraded = true
          const rest = headBuf.subarray(idx + 4)
          if (rest.length > 0) parser.push(rest)
          resolve()
        }
      } else {
        parser.push(chunk)
      }
    }
    socket.on('data', onData)
    socket.on('error', reject)
  })
  return {socket, frames}
}

test('M3-07: Android share-image -> Mac & Web real-time WS sync -> Android signed L3 approval -> 3-surface ledger consistency', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-m3-sync-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  const macRoot = path.join(dir, 'Downloads')
  const trashDir = path.join(dir, 'Trash')
  fs.mkdirSync(macRoot, {recursive: true})
  const sampleTarget = path.join(macRoot, 'stale-installer.dmg')
  fs.writeFileSync(sampleTarget, 'dmg-bytes')

  const db = new DatabaseSync(path.join(dir, 'jarvis-m3.db'))
  t.after(() => db.close())
  const token = 'test-android-mac-web-token-0123456789'
  const runtime = createJarvisRuntime({
    db,
    rootDir: dir,
    epoch: 'jarvis-m3-epoch',
    allowedMacRoots: [macRoot],
    trashDir,
    agentRunner: async ({targetAgent}) => ({
      summary_markdown: `三端协同完成（${targetAgent}）`,
      input_tokens: 120,
      output_tokens: 80,
      estimated_cost_usd: 0.002
    })
  })
  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    execAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    sameOriginWrite: () => true,
    body: async req => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    }
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    try {
      const out = await handleRoute(req, res, url)
      if (out === JARVIS_NOT_HANDLED) { res.writeHead(404); res.end(); return }
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(out))
    } catch (err) {
      res.writeHead(err.status || 500, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(err.jarvisPayload || {error: err.message}))
    }
  })
  server.on('upgrade', (req, s, head) => {
    runtime.ws.upgradeEvents(req, s, head, req.headers.authorization === `Bearer ${token}`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const port = server.address().port
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    [JARVIS_CONTRACT_HEADER]: JARVIS_CONTRACT_VERSION
  }

  // Mac & Web clients subscribe over WS simultaneously
  const macWs = await connectWs(port, '/jarvis/v1/events?since=0&epoch=jarvis-m3-epoch', {Authorization: `Bearer ${token}`})
  const webWs = await connectWs(port, '/jarvis/v1/events?since=0&epoch=jarvis-m3-epoch', {Authorization: `Bearer ${token}`})
  t.after(() => { macWs.socket.destroy(); webWs.socket.destroy() })

  // 1. Android initiates shared-image task (execute_immediately: false -> upload EXIF-stripped image -> route+execute)
  const fakeImg = Buffer.from('jpeg-stripped-content-from-android-share')
  const expectedSha = createHash('sha256').update(fakeImg).digest('hex')
  const created = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: '帮我分析这张手机相册分享过来的报错截图',
      source_surface: 'android',
      execute_immediately: false
    })
  })).json()
  assert.equal(created.ok, true)
  const taskId = created.task.task_id

  const uploaded = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks/${taskId}/attachments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      filename: 'share-01.jpg',
      kind: 'screenshot',
      mime_type: 'image/jpeg',
      content_base64: fakeImg.toString('base64'),
      sensitivity: 'sensitive',
      exif_stripped: true
    })
  })).json()
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.attachment.sha256, expectedSha)
  assert.equal(uploaded.attachment.exif_stripped, true)
  assert.ok(uploaded.attachment.storage_ref.startsWith('inputs/'))

  const ran = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks/${taskId}/reroute`, {
    method: 'POST',
    headers,
    body: JSON.stringify({execute_immediately: true})
  })).json()
  assert.equal(ran.task.status, 'completed')
  assert.notEqual(ran.task.routing_decision.target_executor, 'image', 'screenshot+error must NOT misroute to bitmap image generator')
  assert.equal(ran.task.routing_decision.target_executor, 'dsh', 'v2.0 routes unprefixed turns to built-in ReAct brain')
  assert.equal(ran.task.routing_decision.cloud_egress_disclosure.will_send_to_cloud, true)
  assert.ok(ran.task.routing_decision.cloud_egress_disclosure.disclosure_banner.includes('即将外发云端'))

  // 2. Mac initiates an L3 trash task -> hardware P-256 signature approves (`confirmation_device: 'android-primary'`)
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'})
  const spkiB64 = publicKey.export({format: 'der', type: 'spki'}).toString('base64')
  await fetch(`http://127.0.0.1:${port}/jarvis/v1/security/register-approver`, {
    method: 'POST',
    headers,
    body: JSON.stringify({device_id: 'android-primary', surface: 'android', public_key_spki_b64: spkiB64})
  })

  const l3Task = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: '清理下载目录旧包',
      source_surface: 'mac',
      action_params: {capability_id: 'mac.files.trash', paths: [sampleTarget]}
    })
  })).json()
  assert.equal(l3Task.task.status, 'awaiting_confirmation')
  assert.equal(l3Task.task.pending_confirmation.risk_level, 'L3')

  const signer = createSign('SHA256')
  signer.update(Buffer.from(l3Task.task.pending_confirmation.action_scope_sha256, 'utf8'))
  signer.end()
  const hwSigB64 = signer.sign(privateKey).toString('base64')

  const approved = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks/${l3Task.task.task_id}/confirm`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      decision: 'approve',
      confirmed_by: 'owner',
      confirmation_device: 'android-primary',
      challenge_nonce: l3Task.task.pending_confirmation.challenge_nonce,
      action_scope_sha256: l3Task.task.pending_confirmation.action_scope_sha256,
      hardware_signature_b64: hwSigB64
    })
  })).json()
  assert.equal(approved.task.status, 'completed')
  assert.equal(fs.existsSync(sampleTarget), false)

  // Verify audit trail records android-primary signer
  const audit = await (await fetch(`http://127.0.0.1:${port}/jarvis/v1/audit?task_id=${l3Task.task.task_id}`, {headers})).json()
  assert.ok(audit.events.some(e => e.confirmation?.confirmation_device === 'android-primary' && e.confirmation?.decision === 'approved'))

  // 3. Both Mac and Web WS clients received identical final seq & task state in real time
  await new Promise(r => setTimeout(r, 80))
  const macCompleted = macWs.frames.find(f => f.task_id === l3Task.task.task_id && f.event_type === 'task.completed')
  const webCompleted = webWs.frames.find(f => f.task_id === l3Task.task.task_id && f.event_type === 'task.completed')
  assert.ok(macCompleted && webCompleted)
  assert.equal(macCompleted.seq, webCompleted.seq)
  assert.equal(macCompleted.payload.task.status, 'completed')
  assert.equal(webCompleted.payload.task.status, 'completed')
})
