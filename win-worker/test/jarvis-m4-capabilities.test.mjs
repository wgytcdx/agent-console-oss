import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildWinWorkerJarvisManifest,
  computeActionScopeSha256,
  computeTokenSignature
} from '../src/jarvis-capabilities.mjs'
import {WinWorkerServer} from '../src/server.mjs'

async function reqJson(baseUrl, token, method, pathname, body = null) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? {'Content-Type': 'application/json'} : {})
    },
    ...(body ? {body: JSON.stringify(body)} : {})
  })
  return {status: res.status, data: await res.json()}
}

test('win-worker M4-04 exposes Jarvis Capability Manifest, enforces L3 dual verify, rollback & symlink block', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-jarvis-m4-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'win-jarvis-outside-'))
  const token = 'win-worker-test-secret-token-20261209'
  const signingSecret = `${token}-hmac-v1-padding`

  fs.writeFileSync(path.join(root, 'report.txt'), 'quarterly-data', 'utf8')
  fs.writeFileSync(path.join(root, 'obsolete.tmp'), 'trash-me', 'utf8')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'DO_NOT_ESCAPE', 'utf8')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape-link.txt'))

  const srv = new WinWorkerServer({
    nodeId: 'win-worker-test',
    tailscaleIp: '127.0.0.1',
    allowLoopbackTest: true,
    port: 0,
    token,
    workerRoot: root,
    hubUrl: '',
    gitBinary: 'git',
    heartbeatIntervalMs: 60000
  })
  const addr = await srv.start({enableHeartbeat: false})
  const baseUrl = `http://${addr.host}:${addr.port}`

  try {
    // 1. Manifest declares allow_raw_shell=false & allow_raw_ssh=false
    const mRes = await reqJson(baseUrl, token, 'GET', '/jarvis/v1/manifest')
    assert.equal(mRes.status, 200)
    assert.equal(mRes.data.executor_id, 'win-worker-executor')
    assert.equal(mRes.data.allow_raw_shell, false)
    assert.equal(mRes.data.allow_raw_ssh, false)
    assert.equal(mRes.data.capabilities.length, buildWinWorkerJarvisManifest('win-worker-test').capabilities.length)

    // 2. Raw shell capability MUST be rejected (403)
    const rawRes = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-raw',
      capability_id: 'win.powershell.exec',
      arguments: {cmd: 'Remove-Item -Recurse'}
    })
    assert.equal(rawRes.status, 403)

    // 3. Whitelisted script OK, non-whitelisted script rejected
    const scOK = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-sc-1',
      capability_id: 'win.workspace.script',
      arguments: {script_name: 'git-status'}
    })
    assert.equal(scOK.status, 200)
    const scBad = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-sc-2',
      capability_id: 'win.workspace.script',
      arguments: {script_name: 'rm-rf'}
    })
    assert.equal(scBad.status, 403)

    // 4. L2 organize + symlink block + lossless rollback
    const symBad = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-sym',
      capability_id: 'win.files.organize',
      arguments: {moves: [{from: 'escape-link.txt', to: 'archived/escape.txt'}]}
    })
    assert.equal(symBad.status, 403)

    // Batch >=20 moves without L2 confirmation token MUST be rejected locally (anti-split)
    const batch20Bad = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-batch20',
      capability_id: 'win.files.organize',
      arguments: {moves: Array.from({length: 20}, (_, i) => ({from: `f${i}.txt`, to: `arc/f${i}.txt`}))}
    })
    assert.equal(batch20Bad.status, 403)

    const orgOK = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-org',
      capability_id: 'win.files.organize',
      arguments: {moves: [{from: 'report.txt', to: 'archived/report.txt'}]}
    })
    assert.equal(orgOK.status, 200)
    assert.ok(fs.existsSync(path.join(root, 'archived/report.txt')))
    assert.ok(!fs.existsSync(path.join(root, 'report.txt')))

    const rbOK = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-org',
      capability_id: 'win.files.rollback',
      arguments: {snapshot_id: orgOK.data.reversible_snapshot_id}
    })
    assert.equal(rbOK.status, 200)
    assert.ok(fs.existsSync(path.join(root, 'report.txt')))

    // 5. L3 trash without token MUST fail closed (403)
    const l3NoTok = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-l3',
      capability_id: 'win.files.trash',
      arguments: {paths: ['obsolete.tmp']}
    })
    assert.equal(l3NoTok.status, 403)
    assert.ok(fs.existsSync(path.join(root, 'obsolete.tmp')))

    // 6. L3 trash with valid signed token succeeds ONCE and blocks replay
    const actionScope = {
      capability_id: 'win.files.trash',
      targets: ['obsolete.tmp'],
      summary: '清理过期临时文件',
      irreversible: true,
      estimated_cost_usd: 0
    }
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const expIso = new Date(Date.now() + 300000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const unsigned = {
      contract_version: '1.0',
      token_id: 'tok-win-l3-1',
      task_id: 'task-l3',
      step_id: 'step-win.files.trash',
      risk_level: 'L3',
      action_scope: actionScope,
      action_scope_sha256: computeActionScopeSha256(actionScope),
      target_device_id: 'win-worker-test',
      nonce: 'nonce-win-l3-single-use',
      issued_at: nowIso,
      expires_at: expIso,
      single_use: true,
      fail_closed: true,
      confirmed_by: 'owner',
      confirmation_device: 'mac-primary',
      confirmed_at: nowIso,
      signature_alg: 'hmac-sha256'
    }
    const signedToken = {...unsigned, signature: computeTokenSignature(unsigned, signingSecret)}

    const l3OK = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-l3',
      capability_id: 'win.files.trash',
      arguments: {paths: ['obsolete.tmp']},
      confirmation_token: signedToken,
      expected_action_scope: actionScope
    })
    assert.equal(l3OK.status, 200)
    assert.ok(!fs.existsSync(path.join(root, 'obsolete.tmp')))

    // Replay with exact same nonce MUST be rejected (403)
    const l3Replay = await reqJson(baseUrl, token, 'POST', '/jarvis/v1/execute', {
      task_id: 'task-l3',
      capability_id: 'win.files.trash',
      arguments: {paths: ['report.txt']},
      confirmation_token: signedToken,
      expected_action_scope: actionScope
    })
    assert.equal(l3Replay.status, 403)
    assert.equal(l3Replay.data.code, 'CONFIRMATION_REPLAY_DETECTED')
  } finally {
    await srv.stop()
    fs.rmSync(root, {recursive: true, force: true})
    fs.rmSync(outside, {recursive: true, force: true})
  }
})
