import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HUB_ROOT = path.resolve(__dirname, '..')

export const FRAME_VERSION = 1
export const FRAME_CTRL = 1
export const FRAME_STDIN = 2
export const FRAME_STDOUT = 3
export const FRAME_REPLAY_CHUNK = 4
export const FRAME_HEADER_SIZE = 5
export const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024
export const DEFAULT_SCROLLBACK_BYTES = 4 * 1024 * 1024 // 4 MiB (DEC-08 locked)

// Mach-O 64-bit little-endian constants for fast native arm64 verification.
const MH_MAGIC_64 = 0xfeedfacf
const CPU_TYPE_ARM64 = 0x0100000c

export function encodeFrame(type, payload = Buffer.alloc(0)) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  if (buf.length > MAX_FRAME_PAYLOAD) {
    throw new Error(`pty frame payload exceeds max (${buf.length} > ${MAX_FRAME_PAYLOAD})`)
  }
  const out = Buffer.allocUnsafe(FRAME_HEADER_SIZE + buf.length)
  out[0] = ((FRAME_VERSION & 0x0f) << 4) | (type & 0x0f)
  out.writeUInt32BE(buf.length, 1)
  if (buf.length > 0) buf.copy(out, FRAME_HEADER_SIZE)
  return out
}

export function encodeCtrlFrame(obj) {
  return encodeFrame(FRAME_CTRL, Buffer.from(JSON.stringify(obj), 'utf8'))
}

export function encodeStdinFrame(sessionId, rawBytes) {
  const sidBuf = Buffer.from(String(sessionId), 'utf8')
  const dataBuf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)
  const payload = Buffer.allocUnsafe(2 + sidBuf.length + dataBuf.length)
  payload.writeUInt16BE(sidBuf.length, 0)
  sidBuf.copy(payload, 2)
  if (dataBuf.length > 0) dataBuf.copy(payload, 2 + sidBuf.length)
  return encodeFrame(FRAME_STDIN, payload)
}

export function decodeStdinPayload(payload) {
  if (!Buffer.isBuffer(payload) || payload.length < 2) {
    throw new Error('malformed stdin payload')
  }
  const sidLen = payload.readUInt16BE(0)
  if (2 + sidLen > payload.length) {
    throw new Error('truncated stdin session id')
  }
  return {
    sessionId: payload.subarray(2, 2 + sidLen).toString('utf8'),
    data: payload.subarray(2 + sidLen)
  }
}

export function decodeDataPayload(payload) {
  if (!Buffer.isBuffer(payload) || payload.length < 10) {
    throw new Error('malformed data payload')
  }
  const sidLen = payload.readUInt16BE(0)
  if (2 + sidLen + 8 > payload.length) {
    throw new Error('truncated data payload header')
  }
  const sessionId = payload.subarray(2, 2 + sidLen).toString('utf8')
  const cursor = Number(payload.readBigUInt64BE(2 + sidLen))
  const data = payload.subarray(2 + sidLen + 8)
  return { sessionId, cursor, data }
}

export class FrameDecoder {
  constructor(onFrame, onError) {
    this._onFrame = onFrame
    this._onError = onError
    this._buf = Buffer.alloc(0)
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return
    this._buf = this._buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this._buf, chunk])

    let offset = 0
    while (this._buf.length - offset >= FRAME_HEADER_SIZE) {
      const hdr = this._buf[offset]
      const version = (hdr >> 4) & 0x0f
      const type = hdr & 0x0f
      const len = this._buf.readUInt32BE(offset + 1)
      if (version !== FRAME_VERSION) {
        this._buf = Buffer.alloc(0)
        this._onError?.(new Error(`unsupported pty frame version: ${version}`))
        return
      }
      if (len > MAX_FRAME_PAYLOAD) {
        this._buf = Buffer.alloc(0)
        this._onError?.(new Error(`pty frame payload too large: ${len}`))
        return
      }
      const total = FRAME_HEADER_SIZE + len
      if (this._buf.length - offset < total) {
        break
      }
      const payload = Buffer.from(this._buf.subarray(offset + FRAME_HEADER_SIZE, offset + total))
      offset += total
      this._onFrame({ type, payload })
    }

    if (offset > 0) {
      this._buf = offset >= this._buf.length ? Buffer.alloc(0) : Buffer.from(this._buf.subarray(offset))
    }
  }

  reset() {
    this._buf = Buffer.alloc(0)
  }
}

export function isAppleSiliconDarwin() {
  if (process.platform !== 'darwin') return false
  if (process.arch === 'arm64') return true
  try {
    const out = execFileSync('sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return out.trim() === '1'
  } catch {
    return false
  }
}

export function detectTargetGoTarget() {
  if (process.platform === 'darwin') {
    return {
      goos: 'darwin',
      goarch: isAppleSiliconDarwin() ? 'arm64' : (process.arch === 'arm64' ? 'arm64' : 'amd64')
    }
  }
  const goos = process.platform === 'win32' ? 'windows' : process.platform
  const archMap = { arm64: 'arm64', x64: 'amd64', ia32: '386' }
  return { goos, goarch: archMap[process.arch] || 'amd64' }
}

export function findGoBinary(explicitGoBin) {
  if (explicitGoBin && fs.existsSync(explicitGoBin)) return explicitGoBin
  const candidates = [
    process.env.GO_BIN,
    '/opt/homebrew/bin/go',
    '/usr/local/bin/go',
    '/usr/local/go/bin/go'
  ].filter(Boolean)

  // Check PATH first via standard env lookup.
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const p = path.join(dir, 'go')
    if (fs.existsSync(p)) return p
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error('go compiler not found in PATH or standard locations')
}

export function isMachOArm64(filePath) {
  let fd = null
  try {
    fd = fs.openSync(filePath, 'r')
    const hdr = Buffer.alloc(8)
    const n = fs.readSync(fd, hdr, 0, 8, 0)
    if (n < 8) return false
    const magic = hdr.readUInt32LE(0)
    const cputype = hdr.readInt32LE(4)
    return magic === MH_MAGIC_64 && cputype === CPU_TYPE_ARM64
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function latestGoSourceMtimeMs(ptyDaemonDir) {
  let latest = 0
  if (!fs.existsSync(ptyDaemonDir)) return latest
  for (const entry of fs.readdirSync(ptyDaemonDir)) {
    if (entry === 'go.mod' || (entry.endsWith('.go') && !entry.endsWith('_test.go'))) {
      const st = fs.statSync(path.join(ptyDaemonDir, entry))
      if (st.mtimeMs > latest) latest = st.mtimeMs
    }
  }
  return latest
}

/**
 * Ensures the native static Go pty-daemon binary exists and matches the host
 * architecture (always CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 on Apple Silicon,
 * even when the installed go toolchain itself runs under Rosetta amd64).
 */
export function ensurePtyDaemonBinary({
  ptyDaemonDir = path.join(DEFAULT_HUB_ROOT, 'pty-daemon'),
  outPath = path.join(DEFAULT_HUB_ROOT, 'data', 'bin', 'pty-daemon'),
  forceRebuild = false,
  goBin
} = {}) {
  const target = detectTargetGoTarget()
  const resolvedSrc = path.resolve(ptyDaemonDir)
  const resolvedOut = path.resolve(outPath)

  let needsBuild = forceRebuild || !fs.existsSync(resolvedOut)
  if (!needsBuild) {
    const binStat = fs.statSync(resolvedOut)
    const srcMtime = latestGoSourceMtimeMs(resolvedSrc)
    if (binStat.mtimeMs < srcMtime) {
      needsBuild = true
    } else if (target.goos === 'darwin' && target.goarch === 'arm64' && !isMachOArm64(resolvedOut)) {
      needsBuild = true
    }
  }

  if (!needsBuild) {
    return {
      binPath: resolvedOut,
      rebuilt: false,
      goos: target.goos,
      arch: target.goarch
    }
  }

  const goExe = findGoBinary(goBin)
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true })
  const tmpOut = `${resolvedOut}.tmp.${process.pid}.${Date.now()}`
  try {
    execFileSync(
      goExe,
      ['build', '-buildvcs=false', '-trimpath', '-ldflags=-s -w', '-o', tmpOut, '.'],
      {
        cwd: resolvedSrc,
        env: {
          ...process.env,
          CGO_ENABLED: '0',
          GOOS: target.goos,
          GOARCH: target.goarch
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000
      }
    )
    fs.chmodSync(tmpOut, 0o755)
    fs.renameSync(tmpOut, resolvedOut)
  } catch (err) {
    try { fs.rmSync(tmpOut, { force: true }) } catch {}
    const stderr = err?.stderr ? String(err.stderr).trim() : ''
    throw new Error(`failed to build pty-daemon (${target.goos}/${target.goarch}): ${stderr || err.message}`)
  }

  if (target.goos === 'darwin' && target.goarch === 'arm64' && !isMachOArm64(resolvedOut)) {
    throw new Error(`built pty-daemon at ${resolvedOut} is not a native arm64 Mach-O binary`)
  }

  return {
    binPath: resolvedOut,
    rebuilt: true,
    goos: target.goos,
    arch: target.goarch
  }
}

export class PtyClient extends EventEmitter {
  constructor(opts = {}) {
    super()
    const normalized = typeof opts === 'string' ? { socketPath: opts } : opts
    this.socketPath = normalized.socketPath || path.join(DEFAULT_HUB_ROOT, 'data', 'run', 'pty.sock')
    this.secretPath = normalized.secretPath
      || process.env.PTY_DAEMON_SECRET_FILE
      || path.join(path.dirname(this.socketPath), 'pty.secret')
    this.authToken = normalized.authToken ?? null
    this.connectTimeoutMs = normalized.connectTimeoutMs ?? 5000
    this.requestTimeoutMs = normalized.requestTimeoutMs ?? 15000
    this._isAuxClient = Boolean(normalized._isAuxClient)
    this._manualDisconnect = false

    this._socket = null
    this._connected = false
    this._connecting = null
    this._decoder = null
    this._pending = new Map()
    this._attachments = new Map() // sessionId -> attachment handler on primary socket
    this._auxClients = new Set()  // auxiliary PtyClient instances for multi-viewer same-session attaches
  }

  _readAuthToken() {
    if (typeof this.authToken === 'string' && this.authToken.trim()) {
      return this.authToken.trim()
    }
    try {
      if (this.secretPath && fs.existsSync(this.secretPath)) {
        const st = fs.lstatSync(this.secretPath)
        if (st.isFile() && !st.isSymbolicLink()) {
          return fs.readFileSync(this.secretPath, 'utf8').trim()
        }
      }
    } catch {}
    return ''
  }

  isConnected() {
    return this._connected && this._socket !== null && !this._socket.destroyed
  }

  async connect() {
    if (this.isConnected()) return this
    if (this._connecting) return this._connecting

    this._manualDisconnect = false
    this._connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath })
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          this._connecting = null
          sock.destroy()
          reject(new Error(`timed out connecting to pty-daemon at ${this.socketPath}`))
        }
      }, this.connectTimeoutMs)
      timer.unref?.()

      const decoder = new FrameDecoder(
        frame => this._handleFrame(frame),
        err => {
          if (this.listenerCount('error') > 0) this.emit('error', err)
          sock.destroy()
        }
      )

      sock.once('connect', () => {
        this._socket = sock
        this._decoder = decoder
        const token = this._readAuthToken()
        if (!token) {
          clearTimeout(timer)
          settled = true
          this._connected = true
          this._connecting = null
          this.emit('connect')
          resolve(this)
          return
        }

        const authReqId = randomUUID()
        const authTimer = setTimeout(() => {
          this._pending.delete(authReqId)
          if (!settled) {
            settled = true
            this._connecting = null
            sock.destroy()
            reject(new Error('pty-daemon auth handshake timed out'))
          }
        }, this.connectTimeoutMs)
        authTimer.unref?.()

        this._pending.set(authReqId, {
          timer: authTimer,
          resolve: () => {
            clearTimeout(timer)
            if (settled) return
            settled = true
            this._connected = true
            this._connecting = null
            this.emit('connect')
            resolve(this)
          },
          reject: err => {
            clearTimeout(timer)
            if (!settled) {
              settled = true
              this._connecting = null
              sock.destroy()
              reject(err)
            }
          }
        })
        try {
          sock.write(encodeCtrlFrame({ op: 'auth', token, req_id: authReqId }))
        } catch (err) {
          clearTimeout(authTimer)
          clearTimeout(timer)
          this._pending.delete(authReqId)
          if (!settled) {
            settled = true
            this._connecting = null
            sock.destroy()
            reject(err)
          }
        }
      })

      sock.on('data', chunk => decoder.push(chunk))

      sock.on('error', err => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          this._connecting = null
          reject(err)
          return
        }
        if (this.listenerCount('error') > 0) {
          this.emit('error', err)
        }
      })

      sock.on('close', () => {
        clearTimeout(timer)
        const wasConnected = this._connected
        const manual = this._manualDisconnect
        this._connected = false
        if (this._socket === sock) {
          this._socket = null
          this._decoder = null
        }
        this._connecting = null
        const staleAttachments = Array.from(this._attachments.values())
        this._attachments.clear()
        const closeErr = new Error('pty-daemon socket closed')
        this._rejectAllPending(closeErr)
        if (wasConnected && !manual) {
          for (const att of staleAttachments) {
            try { att?.onError?.(closeErr) } catch {}
          }
        }
        if (wasConnected) {
          this.emit('close')
        }
      })
    })

    return this._connecting
  }

  /**
   * Disconnects the local Unix Socket client ONLY.
   * NEVER sends kill/signal to pty-daemon — all managed PTY sessions keep running.
   */
  disconnect() {
    this._manualDisconnect = true
    for (const aux of Array.from(this._auxClients)) {
      try { aux.disconnect() } catch {}
    }
    this._auxClients.clear()
    this._attachments.clear()
    this._connected = false
    this._connecting = null
    this._rejectAllPending(new Error('pty-client disconnected'))
    if (this._socket) {
      try { this._socket.destroy() } catch {}
      this._socket = null
      this._decoder = null
    }
  }

  close() {
    this.disconnect()
  }

  _rejectAllPending(err) {
    for (const [reqId, entry] of this._pending.entries()) {
      clearTimeout(entry.timer)
      this._pending.delete(reqId)
      entry.reject(err)
    }
  }

  _writeRaw(buf) {
    if (!this.isConnected()) {
      throw new Error('pty-client is not connected')
    }
    this._socket.write(buf)
  }

  async _request(payload, timeoutMs = this.requestTimeoutMs) {
    if (!this.isConnected()) {
      await this.connect()
    }
    const reqId = randomUUID()
    const body = { ...payload, req_id: reqId }
    const frame = encodeCtrlFrame(body)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(reqId)
        reject(new Error(`pty-daemon request ${payload.op} timed out`))
      }, timeoutMs)
      timer.unref?.()

      this._pending.set(reqId, { resolve, reject, timer })
      try {
        this._writeRaw(frame)
      } catch (err) {
        clearTimeout(timer)
        this._pending.delete(reqId)
        reject(err)
      }
    })
  }

  _handleFrame(frame) {
    if (frame.type === FRAME_CTRL) {
      let msg
      try {
        msg = JSON.parse(frame.payload.toString('utf8'))
      } catch (err) {
        this.emit('error', new Error(`invalid ctrl json from pty-daemon: ${err.message}`))
        return
      }

      if (msg.req_id && this._pending.has(msg.req_id)) {
        const entry = this._pending.get(msg.req_id)
        this._pending.delete(msg.req_id)
        clearTimeout(entry.timer)
        if (msg.ok === false || msg.op === 'error') {
          const err = new Error(msg.message || msg.code || 'pty-daemon error')
          err.code = msg.code || 'pty_daemon_error'
          entry.reject(err)
        } else {
          entry.resolve(msg)
        }
        return
      }

      const att = msg.id ? this._attachments.get(msg.id) : null
      if (msg.op === 'replay_end') {
        att?.onReplayEnd?.(msg)
        this.emit('replay_end', msg)
      } else if (msg.op === 'exited') {
        att?.onExited?.(msg)
        this.emit('exited', msg)
      } else if (msg.op === 'error') {
        const err = new Error(msg.message || msg.code || 'pty-daemon error')
        err.code = msg.code || 'pty_daemon_error'
        err.sessionId = msg.id || null
        if (att?.onError) {
          att.onError(err)
        } else if (this.listenerCount('error') > 0) {
          this.emit('error', err)
        }
      }
      return
    }

    if (frame.type === FRAME_STDOUT || frame.type === FRAME_REPLAY_CHUNK) {
      let parsed
      try {
        parsed = decodeDataPayload(frame.payload)
      } catch (err) {
        this.emit('error', err)
        return
      }
      const isReplay = frame.type === FRAME_REPLAY_CHUNK
      const att = this._attachments.get(parsed.sessionId)
      if (!att) return
      const meta = { sessionId: parsed.sessionId, cursor: parsed.cursor, replay: isReplay }
      if (isReplay && att.onReplayChunk) {
        att.onReplayChunk(parsed.data, meta)
      } else {
        att.onData?.(parsed.data, meta)
      }
    }
  }

  async ping() {
    return this._request({ op: 'ping' })
  }

  async listSessions() {
    const res = await this._request({ op: 'list' })
    return Array.isArray(res.sessions) ? res.sessions : []
  }

  async createSession({
    id,
    command,
    args = [],
    cwd,
    env,
    cols = 120,
    rows = 36,
    scrollbackBytes = DEFAULT_SCROLLBACK_BYTES
  } = {}) {
    const res = await this._request({
      op: 'create',
      ...(id ? { id } : {}),
      command,
      args,
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      cols,
      rows,
      scrollback_bytes: scrollbackBytes
    })
    return res.session
  }

  async attachSession(id, {
    cursor = 0,
    mode = 'interactive',
    onData,
    onReplayChunk,
    onReplayEnd,
    onExited,
    onError
  } = {}) {
    if (!this.isConnected()) {
      await this.connect()
    }

    // If this sessionId is already attached on the primary socket, OR if this is an
    // observer attachment on the primary client (so observer read-only enforcement in
    // pty-daemon never taints Hub's primary control socket), open an isolated auxiliary
    // Unix socket connection.
    if (this._attachments.has(id) || (mode === 'observer' && !this._isAuxClient)) {
      const aux = new PtyClient({
        socketPath: this.socketPath,
        secretPath: this.secretPath,
        authToken: this.authToken,
        connectTimeoutMs: this.connectTimeoutMs,
        requestTimeoutMs: this.requestTimeoutMs,
        _isAuxClient: true
      })
      aux.on('error', err => {
        try { onError?.(err) } catch {}
      })
      aux.on('close', () => {
        this._auxClients.delete(aux)
      })
      await aux.connect()
      this._auxClients.add(aux)
      try {
        const inner = await aux.attachSession(id, {
          cursor,
          mode,
          onData,
          onReplayChunk,
          onReplayEnd,
          onExited,
          onError
        })
        let detached = false
        return {
          session: inner.session,
          detach: async () => {
            if (detached) return
            detached = true
            try { await inner.detach() } catch {}
            this._auxClients.delete(aux)
            aux.disconnect()
          },
          sendStdin: data => inner.sendStdin(data),
          resize: (cols, rows) => inner.resize(cols, rows),
          signal: sig => inner.signal(sig),
          setPaused: paused => inner.setPaused(paused)
        }
      } catch (err) {
        this._auxClients.delete(aux)
        aux.disconnect()
        throw err
      }
    }

    const handler = { onData, onReplayChunk, onReplayEnd, onExited, onError }
    this._attachments.set(id, handler)

    let res
    try {
      res = await this._request({
        op: 'attach',
        id,
        last_cursor: Number.isFinite(Number(cursor)) && Number(cursor) > 0 ? Math.floor(Number(cursor)) : 0,
        mode: mode === 'observer' ? 'observer' : 'interactive'
      })
    } catch (err) {
      if (this._attachments.get(id) === handler) {
        this._attachments.delete(id)
      }
      throw err
    }

    let detached = false
    return {
      session: res.session,
      detach: async () => {
        if (detached) return
        detached = true
        if (this._attachments.get(id) === handler) {
          this._attachments.delete(id)
        }
        if (this.isConnected()) {
          try {
            await this._request({ op: 'detach', id })
          } catch {}
        }
      },
      sendStdin: data => {
        if (detached || !this.isConnected()) return
        this._writeRaw(encodeStdinFrame(id, data))
      },
      resize: (cols, rows) => this.resizeSession(id, cols, rows),
      signal: sig => this.signalSession(id, sig),
      setPaused: paused => {
        if (detached || !this.isConnected()) return
        this._writeRaw(encodeCtrlFrame({
          op: paused ? 'pause_read' : 'resume_read',
          id
        }))
      }
    }
  }

  async resizeSession(id, cols, rows) {
    return this._request({ op: 'resize', id, cols, rows })
  }

  async signalSession(id, sig = 'SIGINT') {
    return this._request({ op: 'signal', id, signal: sig })
  }

  async killSession(id, { remove = true } = {}) {
    this._attachments.delete(id)
    return this._request({ op: 'kill', id, remove })
  }
}
