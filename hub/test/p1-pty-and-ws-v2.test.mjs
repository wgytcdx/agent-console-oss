import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_SCROLLBACK_BYTES,
  PtyClient,
  ensurePtyDaemonBinary,
  isAppleSiliconDarwin
} from '../src/pty-client.mjs'
import {
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_PING,
  WS_OP_PONG,
  WS_OP_TEXT,
  createWsFrameParser,
  createWsV2
} from '../src/ws-v2.mjs'
import {
  buildDaemon,
  daemonStatus,
  installDaemonPlist,
  renderPlistTemplate,
  startDaemon,
  stopDaemon
} from '../scripts/pty-daemon-ctl.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HUB_ROOT = path.resolve(__dirname, '..')
const PTY_DAEMON_DIR = path.join(HUB_ROOT, 'pty-daemon')

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function encodeClientWsFrame(opcode, payload = Buffer.alloc(0), { force64BitLen = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = data.length
  const mask = randomBytes(4)
  let hdr
  if (!force64BitLen && len < 126) {
    hdr = Buffer.allocUnsafe(2)
    hdr[0] = 0x80 | (opcode & 0x0f)
    hdr[1] = 0x80 | len
  } else if (!force64BitLen && len <= 0xffff) {
    hdr = Buffer.allocUnsafe(4)
    hdr[0] = 0x80 | (opcode & 0x0f)
    hdr[1] = 0x80 | 126
    hdr.writeUInt16BE(len, 2)
  } else {
    hdr = Buffer.allocUnsafe(10)
    hdr[0] = 0x80 | (opcode & 0x0f)
    hdr[1] = 0x80 | 127
    hdr.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = data[i] ^ mask[i & 3]
  }
  return Buffer.concat([hdr, mask, masked])
}

/**
 * Minimal RFC 6455 raw WS test client (zero external dependencies) that exposes
 * raw socket pause/resume, handshake headers, close code, binary/text/pong frames,
 * and 16-bit / 64-bit masked client frames.
 */
function connectRawWs({ port, path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64')
    const sock = net.createConnection({ host: '127.0.0.1', port })
    sock.setNoDelay(true)

    let handshakeDone = false
    let headerBuf = Buffer.alloc(0)
    let closed = false
    let closeCode = null
    const textQueue = []
    const binaryQueue = []
    const pongQueue = []
    const waiters = []

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]
        if (w.check()) {
          waiters.splice(i, 1)
          clearTimeout(w.timer)
          w.resolve()
        }
      }
    }

    const parser = createWsFrameParser({
      requireMasked: false,
      maxPayloadBytes: 16 * 1024 * 1024,
      onMessage: (op, payload) => {
        if (op === WS_OP_TEXT) {
          const str = payload.toString('utf8')
          let parsed = null
          try { parsed = JSON.parse(str) } catch {}
          textQueue.push({ raw: str, json: parsed, receivedAt: performance.now() })
        } else if (op === WS_OP_BINARY) {
          binaryQueue.push(payload)
        }
        notifyWaiters()
      },
      onPong: payload => {
        pongQueue.push(payload)
        notifyWaiters()
      },
      onPing: payload => {
        if (!sock.destroyed) sock.write(encodeClientWsFrame(WS_OP_PONG, payload))
      },
      onClose: payload => {
        if (payload.length >= 2) closeCode = payload.readUInt16BE(0)
        closed = true
        notifyWaiters()
        if (!sock.destroyed) sock.end()
      }
    })

    const api = {
      socket: sock,
      headers: {},
      statusCode: 0,
      textMessages: textQueue,
      binaryMessages: binaryQueue,
      pongs: pongQueue,
      get closed() { return closed },
      get closeCode() { return closeCode },
      sendText(str, opts) {
        sock.write(encodeClientWsFrame(WS_OP_TEXT, Buffer.from(str, 'utf8'), opts))
      },
      sendJson(obj, opts) {
        sock.write(encodeClientWsFrame(WS_OP_TEXT, Buffer.from(JSON.stringify(obj), 'utf8'), opts))
      },
      sendBinary(buf, opts) {
        sock.write(encodeClientWsFrame(WS_OP_BINARY, buf, opts))
      },
      sendPing(buf = Buffer.from('ping')) {
        sock.write(encodeClientWsFrame(WS_OP_PING, buf))
      },
      close() {
        if (!sock.destroyed) {
          try { sock.end(encodeClientWsFrame(WS_OP_CLOSE, Buffer.from([0x03, 0xe8]))) } catch { sock.destroy() }
        }
      },
      waitFor(checkFn, timeoutMs = 5000, label = 'condition') {
        if (checkFn()) return Promise.resolve()
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry)
            if (idx >= 0) waiters.splice(idx, 1)
            rej(new Error(`timed out waiting for ${label} (${timeoutMs}ms)`))
          }, timeoutMs)
          timer.unref?.()
          const entry = { check: checkFn, resolve: res, timer }
          waiters.push(entry)
        })
      }
    }

    sock.once('connect', () => {
      const extraLines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n' +
        extraLines +
        '\r\n'
      )
    })

    sock.on('data', chunk => {
      if (!handshakeDone) {
        headerBuf = Buffer.concat([headerBuf, chunk])
        const idx = headerBuf.indexOf('\r\n\r\n')
        if (idx === -1) return
        const headStr = headerBuf.subarray(0, idx).toString('utf8')
        const rest = headerBuf.subarray(idx + 4)
        const lines = headStr.split('\r\n')
        const m = lines[0].match(/^HTTP\/1\.1\s+(\d+)/)
        api.statusCode = m ? Number(m[1]) : 0
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':')
          if (colon > 0) {
            api.headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
          }
        }
        handshakeDone = true
        if (api.statusCode !== 101) {
          sock.destroy()
          reject(Object.assign(new Error(`WS upgrade rejected with HTTP ${api.statusCode}`), { statusCode: api.statusCode }))
          return
        }
        if (rest.length > 0) parser.push(rest)
        resolve(api)
        return
      }
      parser.push(chunk)
    })

    sock.on('close', () => {
      closed = true
      notifyWaiters()
    })

    sock.on('error', err => {
      if (!handshakeDone) reject(err)
      closed = true
      notifyWaiters()
    })
  })
}

async function waitForCondition(fn, timeoutMs = 8000, intervalMs = 20, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label} (${timeoutMs}ms)`)
}

// Keep temp dir under /tmp so macOS Unix domain socket path stays well below 104 bytes.
const tmpRoot = fs.mkdtempSync('/tmp/p1-pty-ws-')
const tmpBinDir = path.join(tmpRoot, 'bin')
const tmpRunDir = path.join(tmpRoot, 'run')
const tmpBinPath = path.join(tmpBinDir, 'pty-daemon')
const tmpSockPath = path.join(tmpRunDir, 'pty.sock')
const tmpPidPath = path.join(tmpRunDir, 'pty.pid')

let daemonProc = null
let daemonStderr = ''
const spawnedChildPids = new Set()

before(async () => {
  const built = ensurePtyDaemonBinary({
    ptyDaemonDir: PTY_DAEMON_DIR,
    outPath: tmpBinPath,
    forceRebuild: true
  })
  assert.equal(built.binPath, tmpBinPath)

  daemonProc = spawn(tmpBinPath, [
    '-socket', tmpSockPath,
    '-pidfile', tmpPidPath,
    '-scrollback', String(DEFAULT_SCROLLBACK_BYTES)
  ], {
    stdio: ['ignore', 'pipe', 'pipe']
  })
  daemonProc.stderr.on('data', chunk => { daemonStderr += chunk.toString('utf8') })

  await waitForCondition(async () => {
    if (!fs.existsSync(tmpSockPath)) return false
    const c = new PtyClient(tmpSockPath)
    try {
      await c.connect()
      const p = await c.ping()
      return Boolean(p?.ok)
    } catch {
      return false
    } finally {
      c.disconnect()
    }
  }, 6000, 30, `pty-daemon ready (${daemonStderr})`)
})

after(async () => {
  // Gracefully stop daemon (which kills all managed PTY process groups), then verify 0 residual processes.
  if (daemonProc && isPidAlive(daemonProc.pid)) {
    const exitPromise = new Promise(resolve => daemonProc.once('exit', resolve))
    try { daemonProc.kill('SIGTERM') } catch {}
    const done = await Promise.race([
      exitPromise.then(() => true),
      sleep(3000).then(() => false)
    ])
    if (!done && isPidAlive(daemonProc.pid)) {
      try { daemonProc.kill('SIGKILL') } catch {}
      await sleep(200)
    }
  }

  for (const pid of spawnedChildPids) {
    if (isPidAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL') } catch {}
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
  }
  await sleep(100)

  if (daemonProc?.pid) {
    assert.equal(isPidAlive(daemonProc.pid), false, `daemon pid ${daemonProc.pid} still alive after teardown`)
  }
  for (const pid of spawnedChildPids) {
    assert.equal(isPidAlive(pid), false, `child PTY pid ${pid} still alive after teardown`)
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

const SKIP_NON_DARWIN_PTY = process.platform !== 'darwin' ? 'native pty-daemon PTY is darwin-only' : false

test('1. Native arm64 Go binary, 0700/0600 socket perms, plist template, and child uname -m === arm64', {skip: SKIP_NON_DARWIN_PTY}, async () => {
  if (isAppleSiliconDarwin()) {
    const fileOut = execFileSync('file', [tmpBinPath], { encoding: 'utf8' })
    assert.match(fileOut, /arm64/, `expected arm64 binary, got: ${fileOut}`)
    assert.doesNotMatch(fileOut, /x86_64/, `binary must not be x86_64/Rosetta: ${fileOut}`)
  }

  // Verify run dir 0700 and socket 0600 permissions.
  assert.equal(fs.statSync(tmpRunDir).mode & 0o777, 0o700, 'socket directory must be 0700')
  assert.equal(fs.statSync(tmpSockPath).mode & 0o777, 0o600, 'pty.sock must be 0600')

  // Verify LaunchAgent plist rendering + plutil -lint (dry-run to temp path).
  const tmpPlist = path.join(tmpRoot, 'local.agent-console.pty-daemon.plist')
  const rendered = renderPlistTemplate({
    hubRoot: HUB_ROOT,
    binPath: tmpBinPath,
    socketPath: tmpSockPath,
    pidFile: tmpPidPath
  })
  assert.match(rendered, /<string>local\.agent-console\.pty-daemon<\/string>/)
  assert.match(rendered, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(rendered, /<string>4194304<\/string>/)

  if (process.platform === 'darwin') {
    const installed = installDaemonPlist({
      hubRoot: HUB_ROOT,
      binPath: tmpBinPath,
      socketPath: tmpSockPath,
      pidFile: tmpPidPath,
      logsDir: path.join(tmpRoot, 'logs'),
      plistPath: tmpPlist,
      skipBuild: true,
      dryRun: true
    })
    assert.equal(installed.ok, true)
    assert.equal(installed.loaded, false)
    assert.equal(fs.existsSync(tmpPlist), true)
  }

  // Verify ping arch & default 4MB scrollback + spawned PTY child uname -m === arm64.
  const client = new PtyClient(tmpSockPath)
  try {
    await client.connect()
    const ping = await client.ping()
    assert.equal(ping.ok, true)
    assert.equal(ping.default_scrollback_bytes, 4 * 1024 * 1024)
    if (isAppleSiliconDarwin()) {
      assert.equal(ping.arch, 'arm64')
    }

    const sess = await client.createSession({
      id: 'test-uname',
      command: '/bin/sh',
      args: ['-c', 'echo CHILD_UNAME=$(uname -m)']
    })
    spawnedChildPids.add(sess.pid)

    let out = ''
    let exited = false
    const handle = await client.attachSession(sess.id, {
      cursor: 0,
      onData: buf => { out += buf.toString('utf8') },
      onReplayEnd: info => { if (info.exited) exited = true },
      onExited: () => { exited = true }
    })
    await waitForCondition(() => exited && out.includes('CHILD_UNAME='), 5000, 20, 'uname output')
    await handle.detach()
    await client.killSession(sess.id)

    if (isAppleSiliconDarwin()) {
      assert.match(out, /CHILD_UNAME=arm64/, `PTY child must run natively as arm64, got: ${out}`)
    }
  } finally {
    client.disconnect()
  }
})

test('2. Real controlling PTY: TIOCSWINSZ resize + Ctrl+C (\\x03) foreground SIGINT delivery', {skip: SKIP_NON_DARWIN_PTY}, async () => {
  const client = new PtyClient(tmpSockPath)
  try {
    await client.connect()
    const script = [
      'trap "echo CAUGHT_INT_OK; exit 130" INT',
      'stty size',
      'echo STEP1_READY',
      'read dummy',
      'stty size',
      'echo STEP2_READY',
      'read wait_int'
    ].join('; ')

    const sess = await client.createSession({
      id: 'test-ctrlc-resize',
      command: '/bin/sh',
      args: ['-c', script],
      cols: 92,
      rows: 29
    })
    spawnedChildPids.add(sess.pid)

    let output = ''
    let exitInfo = null
    const handle = await client.attachSession(sess.id, {
      cursor: 0,
      onData: buf => { output += buf.toString('utf8') },
      onExited: info => { exitInfo = info },
      onReplayEnd: info => { if (info.exited) exitInfo = info }
    })

    await waitForCondition(() => output.includes('STEP1_READY'), 5000, 20, 'STEP1_READY')
    assert.match(output, /29\s+92/, `expected initial stty size 29 92, got:\n${output}`)

    await handle.resize(138, 42)
    handle.sendStdin('go\n')
    await waitForCondition(() => output.includes('STEP2_READY'), 5000, 20, 'STEP2_READY')
    assert.match(output, /42\s+138/, `expected resized stty size 42 138, got:\n${output}`)

    // Send raw Ctrl+C byte (\x03) over PTY stdin.
    handle.sendStdin(Buffer.from([0x03]))
    await waitForCondition(() => output.includes('CAUGHT_INT_OK') && exitInfo !== null, 5000, 20, 'Ctrl+C exit')
    assert.equal(exitInfo.exit_code, 130)

    await handle.detach()
    await client.killSession(sess.id)
  } finally {
    client.disconnect()
  }
})

test('3. 5 MB Chinese + 24-bit ANSI ring overwrite (default 4 MB + custom 64 KB) replays with 0 U+FFFD and 0 duplicates', {skip: SKIP_NON_DARWIN_PTY}, async () => {
  const client = new PtyClient(tmpSockPath)
  try {
    await client.connect()

    // 3a. Default 4 MB scrollback: emit > 5.2 MB of Chinese + 24-bit TrueColor ANSI lines.
    const producerCode = [
      'const line = (i) => `\\x1b[38;2;${i%255};140;42m你好世界・环形回放测试\\x1b[0m row=${String(i).padStart(6, "0")}\\n`;',
      'let total = 0, i = 0;',
      'const chunk = [];',
      'while (total < 5400000) {',
      '  const s = line(i++);',
      '  chunk.push(s);',
      '  total += Buffer.byteLength(s);',
      '  if (chunk.length >= 256) { process.stdout.write(chunk.join("")); chunk.length = 0; }',
      '}',
      'if (chunk.length) process.stdout.write(chunk.join(""));',
      'process.stdout.write("END_MARKER_5MB_OK\\n");'
    ].join('')

    const sess4m = await client.createSession({
      id: 'test-5mb-default-4mb',
      command: process.execPath,
      args: ['-e', producerCode]
    })
    spawnedChildPids.add(sess4m.pid)
    assert.equal(sess4m.scrollback_bytes, 4 * 1024 * 1024)

    // Wait for process to finish emitting >5.2 MB before replaying.
    await waitForCondition(async () => {
      const list = await client.listSessions()
      const found = list.find(s => s.id === sess4m.id)
      return found?.exited === true
    }, 15000, 50, '5MB producer exit')

    const replayChunks = []
    let replayEnd = null
    let prevCursor = 0
    const h1 = await client.attachSession(sess4m.id, {
      cursor: 0,
      onReplayChunk: (buf, meta) => {
        assert.ok(meta.cursor > prevCursor, `replay cursor must strictly increase (${meta.cursor} <= ${prevCursor})`)
        prevCursor = meta.cursor
        replayChunks.push(buf)
      },
      onReplayEnd: info => { replayEnd = info }
    })
    await waitForCondition(() => replayEnd !== null, 5000, 20, '4MB replay_end')
    await h1.detach()

    const fullReplay = Buffer.concat(replayChunks)
    assert.equal(replayEnd.truncated, true, '5.4 MB stream must wrap 4 MB default ring')
    assert.ok(replayEnd.cursor > 5 * 1024 * 1024, `expected cursor > 5MB, got ${replayEnd.cursor}`)
    assert.ok(replayEnd.valid_start > 0, `expected valid_start > 0, got ${replayEnd.valid_start}`)
    assert.ok(fullReplay.length > 3.5 * 1024 * 1024 && fullReplay.length <= 4 * 1024 * 1024,
      `unexpected 4MB replay size: ${fullReplay.length}`)

    const decoded = fullReplay.toString('utf8')
    assert.equal(decoded.includes('\uFFFD'), false, '4MB replay must contain ZERO U+FFFD replacement characters')
    assert.ok(decoded.startsWith('\x1b[38;2;'), `replay must align to clean ANSI line start, got: ${JSON.stringify(decoded.slice(0, 48))}`)
    assert.ok(decoded.includes('END_MARKER_5MB_OK'), 'replay must end with final marker')

    // Verify incremental cursor resume returns exact suffix with 0 duplicates & 0 loss.
    const resumeFrom = replayEnd.cursor - 8192
    const incChunks = []
    let incEnd = null
    const h2 = await client.attachSession(sess4m.id, {
      cursor: resumeFrom,
      onReplayChunk: buf => incChunks.push(buf),
      onReplayEnd: info => { incEnd = info }
    })
    await waitForCondition(() => incEnd !== null, 5000, 20, 'incremental replay_end')
    await h2.detach()

    const incBuf = Buffer.concat(incChunks)
    assert.equal(incEnd.truncated, false)
    assert.equal(incBuf.length, 8192)
    assert.deepEqual(incBuf, fullReplay.subarray(fullReplay.length - 8192))
    await client.killSession(sess4m.id)

    // 3b. Custom small ring window (64 KB) override with continuous Chinese + 24-bit ANSI WITHOUT newlines.
    const noNlCode = [
      'const u = "\\x1b[38;2;200;100;50m中文无换行校验🚀\\x1b[0m";',
      'process.stdout.write(u.repeat(5000));'
    ].join('')
    const sess64k = await client.createSession({
      id: 'test-small-64k-ring',
      command: process.execPath,
      args: ['-e', noNlCode],
      scrollbackBytes: 64 * 1024
    })
    spawnedChildPids.add(sess64k.pid)
    assert.equal(sess64k.scrollback_bytes, 64 * 1024)

    await waitForCondition(async () => {
      const list = await client.listSessions()
      return list.find(s => s.id === sess64k.id)?.exited === true
    }, 8000, 30, '64KB producer exit')

    const smallChunks = []
    let smallEnd = null
    const h3 = await client.attachSession(sess64k.id, {
      cursor: 0,
      onReplayChunk: buf => smallChunks.push(buf),
      onReplayEnd: info => { smallEnd = info }
    })
    await waitForCondition(() => smallEnd !== null, 5000, 20, '64KB replay_end')
    await h3.detach()

    const smallBuf = Buffer.concat(smallChunks)
    assert.equal(smallEnd.truncated, true)
    assert.ok(smallBuf.length > 0 && smallBuf.length <= 64 * 1024)
    const smallStr = smallBuf.toString('utf8')
    assert.equal(smallStr.includes('\uFFFD'), false, '64KB no-newline replay must have 0 U+FFFD')
    assert.equal(smallBuf[0], 0x1b, `expected clean ESC alignment, got prefix=${JSON.stringify(smallStr.slice(0, 32))}`)
    await client.killSession(sess64k.id)
  } finally {
    client.disconnect()
  }
})

test('4. Simulated Hub disconnect & reconnect: 4 active PTYs keep identical PIDs, 0 exits, and lossless cursor catch-up', {skip: SKIP_NON_DARWIN_PTY}, async () => {
  const client1 = new PtyClient(tmpSockPath)
  await client1.connect()

  const origSessions = []
  const preCursors = new Map()
  const preData = new Map()

  for (let i = 0; i < 4; i++) {
    const id = `survive-${i + 1}`
    const sess = await client1.createSession({
      id,
      command: '/bin/sh',
      args: ['-c', `echo PRE_${i}_PID=$$; sleep 0.25; echo DURING_${i}_OK; sleep 30`]
    })
    spawnedChildPids.add(sess.pid)
    origSessions.push(sess)
    preData.set(id, '')
    preCursors.set(id, 0)
  }

  const handles = []
  for (const s of origSessions) {
    const h = await client1.attachSession(s.id, {
      cursor: 0,
      onData: (buf, meta) => {
        preData.set(s.id, preData.get(s.id) + buf.toString('utf8'))
        preCursors.set(s.id, meta.cursor)
      }
    })
    handles.push(h)
  }

  await waitForCondition(
    () => origSessions.every((s, idx) => preData.get(s.id).includes(`PRE_${idx}_PID=`)),
    5000,
    20,
    'all 4 sessions initial PRE output'
  )

  // Simulate abrupt Hub restart / disconnect (MUST NOT kill any PTY session).
  client1.disconnect()
  await sleep(400)

  // Reconnect with brand-new PtyClient (simulating newly booted Hub).
  const client2 = new PtyClient(tmpSockPath)
  try {
    await client2.connect()
    const listed = await client2.listSessions()

    for (let i = 0; i < 4; i++) {
      const orig = origSessions[i]
      const now = listed.find(s => s.id === orig.id)
      assert.ok(now, `session ${orig.id} missing after Hub reconnect`)
      assert.equal(now.pid, orig.pid, `session ${orig.id} PID changed (${orig.pid} -> ${now.pid})`)
      assert.equal(now.exited, false, `session ${orig.id} unexpectedly exited across Hub disconnect`)
      assert.equal(isPidAlive(now.pid), true, `OS process ${now.pid} must still be alive`)

      // Re-attach from last pre-disconnect cursor and confirm DURING_i_OK arrives seamlessly with no duplicate PRE!
      let postReplay = ''
      let replayDone = false
      const h = await client2.attachSession(orig.id, {
        cursor: preCursors.get(orig.id),
        onData: buf => { postReplay += buf.toString('utf8') },
        onReplayEnd: () => { replayDone = true }
      })
      await waitForCondition(() => replayDone && postReplay.includes(`DURING_${i}_OK`), 5000, 20, `catch-up ${orig.id}`)
      assert.equal(postReplay.includes(`PRE_${i}_PID=`), false, `cursor catch-up must not duplicate pre-disconnect output`)
      await h.detach()
      await client2.killSession(orig.id)
    }
  } finally {
    client2.disconnect()
  }
})

test('5. Dual-channel WS v2: events ring/epoch/resync, RFC6455 16b/64b frames, >5MB/s flood isolation (<10ms events), backpressure & 1012 closeForRestart', {skip: SKIP_NON_DARWIN_PTY}, async () => {
  const ptyClient = new PtyClient(tmpSockPath)
  await ptyClient.connect()

  const bootEpoch = 'epoch-p1-test-001'
  const wsV2 = createWsV2({
    bootEpoch,
    ringSize: 50,
    contractVersion: '2.0',
    ptyHighWaterBytes: 2 * 1024 * 1024,
    batchMs: 10,
    batchBytes: 32768
  })

  // Second WS instance with low watermark (32 KB) to deterministically exercise observer & interactive backpressure.
  const wsLowWater = createWsV2({
    bootEpoch: 'epoch-bp-test',
    ringSize: 50,
    contractVersion: '2.0',
    ptyHighWaterBytes: 32 * 1024,
    batchMs: 8,
    batchBytes: 16384
  })

  const server = http.createServer((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (url.pathname === '/v2/events') {
      wsV2.upgradeEvents(req, socket, head, true)
      return
    }
    const ptyMatch = url.pathname.match(/^\/v2\/pty\/([^/]+)$/)
    if (ptyMatch) {
      const target = url.searchParams.get('lowwater') === '1' ? wsLowWater : wsV2
      target.upgradePty(req, socket, head, true, {
        sessionId: decodeURIComponent(ptyMatch[1]),
        ptyClient
      })
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const openClients = []
  try {
    // 5a. Verify /v2/events 101 header, since incremental replay, epoch mismatch & window overflow resync_required.
    for (let i = 1; i <= 15; i++) {
      wsV2.publish('task.updated', { id: `t-${i}` })
    }

    const evCatchup = await connectRawWs({ port, path: `/v2/events?since=10&epoch=${bootEpoch}` })
    openClients.push(evCatchup)
    assert.equal(evCatchup.headers['x-hub-contract-version'], '2.0')
    await evCatchup.waitFor(() => evCatchup.textMessages.length >= 6, 3000, 'events since=10 catch-up')
    assert.equal(evCatchup.textMessages[0].json.event, 'hello')
    const replayedSeqs = evCatchup.textMessages.slice(1, 6).map(m => m.json.seq)
    assert.deepEqual(replayedSeqs, [11, 12, 13, 14, 15])

    // Epoch mismatch -> resync_required
    const evWrongEpoch = await connectRawWs({ port, path: '/v2/events?since=10&epoch=old-epoch-xyz' })
    openClients.push(evWrongEpoch)
    await evWrongEpoch.waitFor(() => evWrongEpoch.textMessages.some(m => m.json?.event === 'resync_required'), 3000, 'epoch resync_required')
    const epochResync = evWrongEpoch.textMessages.find(m => m.json?.event === 'resync_required')
    assert.equal(epochResync.json.payload.reason, 'epoch_mismatch')
    evWrongEpoch.close()

    // Ring window overflow (ringSize=50; push 60 more events so seq=1..25 fall off) -> resync_required
    for (let i = 16; i <= 75; i++) {
      wsV2.publish('quota.updated', { n: i })
    }
    const evOverflow = await connectRawWs({ port, path: `/v2/events?since=5&epoch=${bootEpoch}` })
    openClients.push(evOverflow)
    await evOverflow.waitFor(() => evOverflow.textMessages.some(m => m.json?.event === 'resync_required'), 3000, 'overflow resync_required')
    const overflowResync = evOverflow.textMessages.find(m => m.json?.event === 'resync_required')
    assert.equal(overflowResync.json.payload.reason, 'ring_evicted')
    assert.equal(overflowResync.json.payload.requested_since, 5)
    assert.equal(overflowResync.json.payload.current_epoch, bootEpoch)
    evOverflow.close()

    // 5b. RFC 6455 bidirectional /v2/pty/:id (16-bit & 64-bit masked Binary stdin + Text resize + Ping/Pong).
    const echoSess = await ptyClient.createSession({
      id: 'ws-rfc6455-echo',
      command: '/bin/sh',
      args: ['-c', 'stty -echo; cat'],
      cols: 80,
      rows: 24
    })
    spawnedChildPids.add(echoSess.pid)

    const ptyWs = await connectRawWs({ port, path: `/v2/pty/${echoSess.id}?cursor=0&mode=interactive` })
    openClients.push(ptyWs)
    assert.equal(ptyWs.headers['x-hub-contract-version'], '2.0')
    await ptyWs.waitFor(() => ptyWs.textMessages.some(m => m.json?.type === 'replay_end'), 3000, 'echo replay_end')

    // Ping -> Pong
    ptyWs.sendPing(Buffer.from('hb-42'))
    await ptyWs.waitFor(() => ptyWs.pongs.length >= 1, 2000, 'WS pong')
    assert.equal(ptyWs.pongs[0].toString('utf8'), 'hb-42')

    // 16-bit extended length masked Binary frame (> 126 bytes)
    const payload16 = `B16:${'x'.repeat(240)}:END16\n`
    ptyWs.sendBinary(Buffer.from(payload16, 'utf8'))

    // 64-bit extended length masked Binary frame (forced 64-bit length encoding!)
    const payload64 = `B64:${'y'.repeat(160)}:END64\n`
    ptyWs.sendBinary(Buffer.from(payload64, 'utf8'), { force64BitLen: true })

    // Text JSON resize control frame
    ptyWs.sendJson({ type: 'resize', cols: 144, rows: 48 })

    await ptyWs.waitFor(() => {
      const joined = Buffer.concat(ptyWs.binaryMessages).toString('utf8')
      return joined.includes('END16') && joined.includes('END64')
    }, 5000, '16-bit and 64-bit binary stdin echo')

    const echoed = Buffer.concat(ptyWs.binaryMessages).toString('utf8')
    assert.ok(echoed.includes(`B16:${'x'.repeat(240)}:END16`))
    assert.ok(echoed.includes(`B64:${'y'.repeat(160)}:END64`))
    ptyWs.close()
    await ptyClient.killSession(echoSess.id)

    // 5c. Dual-channel physical isolation stress test:
    //     One WS /v2/pty/:id flooding > 5 MB/s while WS /v2/events delivers events with < 10 ms latency & 0 disconnects!
    const floodBytesTarget = 12 * 1024 * 1024 // 12 MiB burst
    const floodScript = [
      'const block = Buffer.from("A".repeat(4095) + "\\n");',
      'let sent = 0;',
      'const target = ' + floodBytesTarget + ';',
      'function pump() {',
      '  while (sent < target) {',
      '    sent += block.length;',
      '    if (!process.stdout.write(block)) { process.stdout.once("drain", pump); return; }',
      '  }',
      '  process.stdout.write("FLOOD_COMPLETE\\n");',
      '}',
      'setTimeout(pump, 60);'
    ].join('')

    const floodSess = await ptyClient.createSession({
      id: 'ws-flood-5mbps',
      command: process.execPath,
      args: ['-e', floodScript],
      scrollbackBytes: 4 * 1024 * 1024
    })
    spawnedChildPids.add(floodSess.pid)

    const evIso = await connectRawWs({ port, path: `/v2/events?epoch=${bootEpoch}` })
    openClients.push(evIso)
    await evIso.waitFor(() => evIso.textMessages.length >= 1, 2000, 'evIso hello')

    const ptyFloodWs = await connectRawWs({ port, path: `/v2/pty/${floodSess.id}?cursor=0&mode=interactive` })
    openClients.push(ptyFloodWs)

    const floodStart = performance.now()
    const latencies = []
    let floodDone = false
    let receivedFloodBytes = 0
    let processedBinIdx = 0

    const scanFlood = () => {
      while (processedBinIdx < ptyFloodWs.binaryMessages.length) {
        const chunk = ptyFloodWs.binaryMessages[processedBinIdx++]
        receivedFloodBytes += chunk.length
        if (chunk.includes('FLOOD_COMPLETE')) floodDone = true
      }
    }

    // While the >5 MB/s PTY flood runs, publish 20 control-plane events and measure exact receive latency.
    for (let i = 0; i < 20; i++) {
      scanFlood()
      const tag = `iso-probe-${i}`
      const t0 = performance.now()
      wsV2.publish('task.updated', { probe: tag })
      await evIso.waitFor(
        () => evIso.textMessages.some(m => m.json?.payload?.probe === tag),
        2000,
        `event ${tag}`
      )
      const matched = evIso.textMessages.find(m => m.json?.payload?.probe === tag)
      latencies.push(matched.receivedAt - t0)
      await sleep(15)
    }

    await waitForCondition(() => {
      scanFlood()
      return floodDone || ptyFloodWs.textMessages.some(m => m.json?.type === 'exited')
    }, 15000, 20, 'PTY flood completion')
    scanFlood()

    const elapsedSec = (performance.now() - floodStart) / 1000
    const throughputMBs = receivedFloodBytes / (1024 * 1024) / Math.max(elapsedSec, 0.001)
    const sortedLat = [...latencies].sort((a, b) => a - b)
    const p95Lat = sortedLat[Math.min(sortedLat.length - 1, Math.floor(sortedLat.length * 0.95))]
    const maxLat = sortedLat[sortedLat.length - 1]

    assert.equal(evIso.closed, false, '/v2/events must have 0 disconnects under PTY flood')
    assert.equal(ptyFloodWs.closed, false, '/v2/pty must have 0 disconnects under PTY flood')
    assert.ok(receivedFloodBytes >= floodBytesTarget * 0.9, `expected >=90% of 12MB flood, got ${receivedFloodBytes}`)
    assert.ok(throughputMBs > 5.0, `expected > 5 MB/s flood throughput, got ${throughputMBs.toFixed(2)} MB/s`)
    assert.ok(p95Lat < 10, `expected /v2/events p95 latency < 10 ms under >5MB/s flood, got p95=${p95Lat.toFixed(2)}ms max=${maxLat.toFixed(2)}ms`)

    ptyFloodWs.close()
    await ptyClient.killSession(floodSess.id)

    // 5d. Backpressure check (observer summary degradation + interactive pause_read without killing socket).
    const bpSess = await ptyClient.createSession({
      id: 'ws-backpressure',
      command: process.execPath,
      args: ['-e', 'const b = "Z".repeat(4095) + "\\n"; const iv = setInterval(() => { for (let i = 0; i < 16; i++) process.stdout.write(b); }, 15); setTimeout(() => clearInterval(iv), 4000);']
    })
    spawnedChildPids.add(bpSess.pid)

    const obsWs = await connectRawWs({ port, path: `/v2/pty/${bpSess.id}?cursor=0&mode=observer&lowwater=1` })
    openClients.push(obsWs)
    // Pause client TCP reads so server socket writableLength exceeds 32 KB lowwater.
    obsWs.socket.pause()
    await sleep(350)
    obsWs.socket.resume()
    await obsWs.waitFor(() => obsWs.binaryMessages.length > 0 || obsWs.textMessages.length > 0, 3000, 'observer post-pause activity')
    assert.equal(obsWs.closed, false, 'observer socket must NOT be destroyed under backpressure')
    obsWs.close()

    const intWs = await connectRawWs({ port, path: `/v2/pty/${bpSess.id}?cursor=0&mode=interactive&lowwater=1` })
    openClients.push(intWs)
    intWs.socket.pause()
    await sleep(250)
    intWs.socket.resume()
    await intWs.waitFor(() => intWs.binaryMessages.length > 0, 3000, 'interactive post-pause resume')
    assert.equal(intWs.closed, false, 'interactive socket must NOT be destroyed under backpressure')
    intWs.close()
    await ptyClient.killSession(bpSess.id)

    // 5e. closeForRestart() emits WS 1012 to all clients and NEVER kills pty-daemon sessions!
    const restartSess = await ptyClient.createSession({
      id: 'ws-restart-survive',
      command: '/bin/sh',
      args: ['-c', 'echo ALIVE_BEFORE_RESTART; sleep 30']
    })
    spawnedChildPids.add(restartSess.pid)

    const evRestart = await connectRawWs({ port, path: `/v2/events?epoch=${bootEpoch}` })
    openClients.push(evRestart)
    const ptyRestart = await connectRawWs({ port, path: `/v2/pty/${restartSess.id}?cursor=0` })
    openClients.push(ptyRestart)
    await ptyRestart.waitFor(() => ptyRestart.textMessages.some(m => m.json?.type === 'replay_end'), 3000, 'restart replay_end')

    wsV2.closeForRestart()
    await evRestart.waitFor(() => evRestart.closed, 3000, 'events closeForRestart')
    await ptyRestart.waitFor(() => ptyRestart.closed, 3000, 'pty closeForRestart')
    assert.equal(evRestart.closeCode, 1012, 'events client must receive WS 1012 Service Restart')
    assert.equal(ptyRestart.closeCode, 1012, 'pty client must receive WS 1012 Service Restart')

    // Confirm session in pty-daemon is STILL alive with exact same PID!
    const afterList = await ptyClient.listSessions()
    const stillAlive = afterList.find(s => s.id === restartSess.id)
    assert.ok(stillAlive, 'session must survive closeForRestart()')
    assert.equal(stillAlive.pid, restartSess.pid)
    assert.equal(stillAlive.exited, false)
    assert.equal(isPidAlive(stillAlive.pid), true)
    await ptyClient.killSession(restartSess.id)
  } finally {
    for (const c of openClients) {
      try { c.close() } catch {}
    }
    wsV2.closeForRestart()
    wsLowWater.closeForRestart()
    await new Promise(resolve => server.close(resolve))
    ptyClient.disconnect()
  }
})

test('6. pty-daemon-ctl.mjs build / start / status / stop lifecycle against isolated temp socket', async () => {
  const ctlDir = fs.mkdtempSync('/tmp/p1-ctl-')
  const ctlBin = path.join(ctlDir, 'bin', 'pty-daemon')
  const ctlSock = path.join(ctlDir, 'run', 'pty.sock')
  const ctlPid = path.join(ctlDir, 'run', 'pty.pid')
  const ctlLogs = path.join(ctlDir, 'logs')
  let startedPid = null
  try {
    const ctlOpts = { hubRoot: HUB_ROOT, binPath: ctlBin, socketPath: ctlSock, pidFile: ctlPid, logsDir: ctlLogs }
    const built = buildDaemon(ctlOpts)
    assert.equal(built.ok, true)
    if (isAppleSiliconDarwin()) {
      assert.equal(built.arch, 'arm64')
    }

    const stBefore = await daemonStatus(ctlOpts)
    assert.equal(stBefore.running, false)

    const started = await startDaemon(ctlOpts)
    assert.equal(started.ok, true)
    assert.equal(started.started, true)
    startedPid = started.pid
    assert.ok(startedPid > 1)

    const stRunning = await daemonStatus(ctlOpts)
    assert.equal(stRunning.running, true)
    assert.equal(stRunning.pid, startedPid)
    assert.equal(stRunning.default_scrollback_bytes, 4 * 1024 * 1024)

    const stopped = await stopDaemon(ctlOpts)
    assert.equal(stopped.ok, true)
    assert.equal(stopped.stopped, true)
    assert.equal(isPidAlive(startedPid), false, 'stopped pty-daemon process must exit cleanly')

    const stAfter = await daemonStatus(ctlOpts)
    assert.equal(stAfter.running, false)
  } finally {
    if (startedPid && isPidAlive(startedPid)) {
      try { process.kill(startedPid, 'SIGKILL') } catch {}
    }
    fs.rmSync(ctlDir, { recursive: true, force: true })
  }
})
