import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {JARVIS_STREAMED, createJarvisRouter, createJarvisRuntime} from '../src/jarvis/routes.mjs'

function createTestServer({apkDir, token = 't'.repeat(40)}) {
  const db = new DatabaseSync(':memory:')
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-apk-hub-'))
  const runtime = createJarvisRuntime({
    db,
    rootDir: tmpRoot,
    cfg: {token},
    jarvisApkDir: apkDir,
    enableNativeBridges: false,
    butlerAutoStart: false
  })
  const handleJarvis = createJarvisRouter({
    runtime,
    readOnlyAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    execAuthorized: req => req.headers.authorization === `Bearer ${token}`,
    sameOriginWrite: () => true,
    body: async () => ({})
  })
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const out = await handleJarvis(req, res, url)
      if (out === JARVIS_STREAMED) return
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(out))
    } catch (err) {
      const code = Number(err?.status || 500)
      res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify(err?.jarvisPayload || {error: String(err?.message || err)}))
    }
  })
  return {
    db,
    tmpRoot,
    runtime,
    server,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      return `http://127.0.0.1:${addr.port}`
    },
    async close() {
      await runtime.closeAsync()
      await new Promise(resolve => server.close(resolve))
      try { db.close() } catch {}
      fs.rmSync(tmpRoot, {recursive: true, force: true})
    }
  }
}

test('Jarvis Android OTA endpoints require auth, hide local paths, validate appId, and stream APK with SHA-256', async () => {
  const apkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-apk-out-'))
  const token = 'a'.repeat(40)
  const harness = createTestServer({apkDir, token})
  const baseUrl = await harness.listen()

  try {
    // 1. Unauthenticated access must fail with 401
    const unauth = await fetch(`${baseUrl}/jarvis/v1/app/update`)
    assert.equal(unauth.status, 401)

    // 2. Missing APK metadata returns update: null and /app/apk returns 404 APK_NOT_FOUND
    const emptyRes = await fetch(`${baseUrl}/jarvis/v1/app/update`, {
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal(emptyRes.status, 200)
    const emptyJson = await emptyRes.json()
    assert.equal(emptyJson.ok, true)
    assert.equal(emptyJson.update, null)

    const missingApk = await fetch(`${baseUrl}/jarvis/v1/app/apk`, {
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal(missingApk.status, 404)

    // 3. Mismatched applicationId (e.g. local.agentconsole) must be rejected so Console APK never overwrites Jarvis
    const fakeBytes = Buffer.from('PK\x03\x04jarvis-native-apk-binary-payload-v1.0.0', 'utf8')
    fs.writeFileSync(path.join(apkDir, 'app-debug.apk'), fakeBytes)
    fs.writeFileSync(path.join(apkDir, 'output-metadata.json'), JSON.stringify({
      version: 3,
      applicationId: 'local.agentconsole',
      elements: [{versionCode: 99, versionName: '9.9.9', outputFile: 'app-debug.apk'}]
    }))
    const wrongAppRes = await fetch(`${baseUrl}/jarvis/v1/app/update`, {
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal((await wrongAppRes.json()).update, null)

    // 4. Valid local.jarvis.android APK metadata & release notes
    fs.writeFileSync(path.join(apkDir, 'release-notes.txt'), '首版独立 Jarvis 安卓延伸：尾网直连 + 一键权限 + 三大预设场景')
    fs.writeFileSync(path.join(apkDir, 'output-metadata.json'), JSON.stringify({
      version: 3,
      applicationId: 'local.jarvis.android',
      elements: [{versionCode: 3, versionName: '1.0.2', outputFile: 'app-debug.apk'}]
    }))

    const expectedSha = createHash('sha256').update(fakeBytes).digest('hex')
    const metaRes = await fetch(`${baseUrl}/api/jarvis/app/update`, {
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal(metaRes.status, 200)
    const metaJson = await metaRes.json()
    assert.equal(metaJson.ok, true)
    assert.equal(metaJson.update.app_id, 'local.jarvis.android')
    assert.equal(metaJson.update.version_code, 3)
    assert.equal(metaJson.update.version_name, '1.0.2')
    assert.equal(metaJson.update.size_bytes, fakeBytes.length)
    assert.equal(metaJson.update.sha256, expectedSha)
    assert.equal(metaJson.update.apk_path, undefined)
    assert.match(metaJson.update.notes, /三大预设场景/)

    // 5. HEAD and GET streaming download verification
    const headRes = await fetch(`${baseUrl}/jarvis/v1/app/apk`, {
      method: 'HEAD',
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('x-apk-app-id'), 'local.jarvis.android')
    assert.equal(headRes.headers.get('x-apk-version-code'), '3')
    assert.equal(headRes.headers.get('x-apk-sha256'), expectedSha)

    const dlRes = await fetch(`${baseUrl}/jarvis/v1/app/apk`, {
      headers: {Authorization: `Bearer ${token}`}
    })
    assert.equal(dlRes.status, 200)
    assert.equal(dlRes.headers.get('content-type'), 'application/vnd.android.package-archive')
    const dlBuf = Buffer.from(await dlRes.arrayBuffer())
    assert.deepEqual(dlBuf, fakeBytes)
  } finally {
    await harness.close()
    fs.rmSync(apkDir, {recursive: true, force: true})
  }
})
