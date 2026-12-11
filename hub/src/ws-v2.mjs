import { createHash, randomUUID } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_WS_PAYLOAD = 4 * 1024 * 1024 // 4 MiB incoming frame guard

export const WS_OP_CONTINUATION = 0x0
export const WS_OP_TEXT = 0x1
export const WS_OP_BINARY = 0x2
export const WS_OP_CLOSE = 0x8
export const WS_OP_PING = 0x9
export const WS_OP_PONG = 0xa

export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = bytes.length
  let header
  if (len < 126) {
    header = Buffer.from([0x80 | (opcode & 0x0f), len])
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return len === 0 ? header : Buffer.concat([header, bytes], header.length + len)
}

export function encodeWsClose(code = 1000, reason = '') {
  const reasonBuf = reason ? Buffer.from(reason, 'utf8') : Buffer.alloc(0)
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
  payload.writeUInt16BE(code, 0)
  if (reasonBuf.length > 0) reasonBuf.copy(payload, 2)
  return encodeWsFrame(WS_OP_CLOSE, payload)
}

/**
 * Full RFC 6455 server-side frame parser supporting:
 * - 7-bit, 16-bit, and 64-bit extended payload lengths
 * - Client-to-server masking enforcement and XOR unmasking
 * - Fragmented data frames (Text/Binary) with interleaved Ping/Pong/Close
 */
export function createWsFrameParser({
  maxPayloadBytes = DEFAULT_MAX_WS_PAYLOAD,
  requireMasked = true,
  onMessage,
  onPing,
  onPong,
  onClose,
  onProtocolError
} = {}) {
  let buf = Buffer.alloc(0)
  let fragOpcode = null
  let fragChunks = []
  let fragLen = 0
  let failed = false

  function fail(code, reason) {
    if (failed) return
    failed = true
    buf = Buffer.alloc(0)
    fragOpcode = null
    fragChunks = []
    fragLen = 0
    onProtocolError?.(code, reason)
  }

  function push(chunk) {
    if (failed || !chunk || chunk.length === 0) return
    buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk])

    let offset = 0
    while (!failed && buf.length - offset >= 2) {
      const b0 = buf[offset]
      const b1 = buf[offset + 1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f

      if (rsv !== 0) {
        fail(1002, 'non-zero RSV bits')
        return
      }
      if (requireMasked && !masked) {
        fail(1002, 'unmasked client frame')
        return
      }

      const isControl = opcode >= 0x8
      if (isControl) {
        if (!fin || len7 > 125 || (opcode !== WS_OP_CLOSE && opcode !== WS_OP_PING && opcode !== WS_OP_PONG)) {
          fail(1002, 'invalid control frame')
          return
        }
      } else if (opcode !== WS_OP_CONTINUATION && opcode !== WS_OP_TEXT && opcode !== WS_OP_BINARY) {
        fail(1002, 'unsupported opcode')
        return
      }

      let hdrLen = 2
      let payloadLen = len7
      if (len7 === 126) {
        if (buf.length - offset < 4) break
        payloadLen = buf.readUInt16BE(offset + 2)
        hdrLen = 4
      } else if (len7 === 127) {
        if (buf.length - offset < 10) break
        if ((buf[offset + 2] & 0x80) !== 0) {
          fail(1002, 'invalid 64-bit length high bit')
          return
        }
        const bigLen = buf.readBigUInt64BE(offset + 2)
        if (bigLen > BigInt(maxPayloadBytes)) {
          fail(1009, 'frame too large')
          return
        }
        payloadLen = Number(bigLen)
        hdrLen = 10
      }

      if (payloadLen > maxPayloadBytes) {
        fail(1009, 'frame too large')
        return
      }

      const maskLen = masked ? 4 : 0
      const frameLen = hdrLen + maskLen + payloadLen
      if (buf.length - offset < frameLen) break

      let payload = Buffer.allocUnsafe(payloadLen)
      const dataStart = offset + hdrLen + maskLen
      if (payloadLen > 0) {
        buf.copy(payload, 0, dataStart, dataStart + payloadLen)
        if (masked) {
          const m0 = buf[offset + hdrLen]
          const m1 = buf[offset + hdrLen + 1]
          const m2 = buf[offset + hdrLen + 2]
          const m3 = buf[offset + hdrLen + 3]
          const mask = [m0, m1, m2, m3]
          for (let i = 0; i < payloadLen; i++) {
            payload[i] ^= mask[i & 3]
          }
        }
      }
      offset += frameLen

      if (isControl) {
        if (opcode === WS_OP_CLOSE) {
          if (payloadLen === 1) {
            fail(1002, 'invalid 1-byte close frame')
            return
          }
          onClose?.(payload)
          return
        }
        if (opcode === WS_OP_PING) {
          onPing?.(payload)
          continue
        }
        if (opcode === WS_OP_PONG) {
          onPong?.(payload)
          continue
        }
      }

      if (opcode === WS_OP_CONTINUATION) {
        if (fragOpcode === null) {
          fail(1002, 'unexpected continuation frame')
          return
        }
        fragLen += payloadLen
        if (fragLen > maxPayloadBytes) {
          fail(1009, 'fragmented message too large')
          return
        }
        fragChunks.push(payload)
        if (fin) {
          const op = fragOpcode
          const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks, fragLen)
          fragOpcode = null
          fragChunks = []
          fragLen = 0
          onMessage?.(op, full)
        }
      } else {
        if (fragOpcode !== null) {
          fail(1002, 'interleaved data frame during fragmentation')
          return
        }
        if (fin) {
          onMessage?.(opcode, payload)
        } else {
          fragOpcode = opcode
          fragChunks = [payload]
          fragLen = payloadLen
        }
      }
    }

    if (offset > 0) {
      buf = offset >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset))
    }
  }

  return { push }
}

function validateUpgradeRequest(req, socket, authorized) {
  if (!authorized) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    return null
  }
  const key = req.headers['sec-websocket-key']
  if (
    req.method !== 'GET' ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key || '')
  ) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    return null
  }
  return createHash('sha1').update(key + WS_GUID).digest('base64')
}

function writeHandshake101(socket, accept, contractVersion) {
  socket.setNoDelay?.(true)
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n` +
    `X-Hub-Contract-Version: ${contractVersion}\r\n` +
    '\r\n'
  )
}

export function createWsV2({
  bootEpoch = randomUUID(),
  ringSize = 3000,
  contractVersion = '2.0',
  hubVersion = '0.14.1',
  ptyHighWaterBytes = 2 * 1024 * 1024,
  batchMs = 12,
  batchBytes = 32768
} = {}) {
  const effectiveRingSize = Math.max(1, Math.floor(Number(ringSize) || 3000))
  const effectiveHighWater = Math.max(16 * 1024, Math.floor(Number(ptyHighWaterBytes) || 2 * 1024 * 1024))
  const effectiveBatchMs = Math.max(1, Math.floor(Number(batchMs) || 12))
  const effectiveBatchBytes = Math.max(1024, Math.floor(Number(batchBytes) || 32768))

  let seq = 0
  // Fixed-capacity O(1) circular ring buffer: avoids O(N) Array.shift() on every event once full.
  const ringBuf = new Array(effectiveRingSize)
  let ringStart = 0
  let ringCount = 0
  const eventClients = new Set()
  const ptyClients = new Set()

  function ringOldest() {
    return ringCount > 0 ? ringBuf[ringStart] : null
  }

  function ringSliceAfter(sinceSeq) {
    if (ringCount === 0) return []
    const oldest = ringBuf[ringStart]
    const skip = Math.max(0, sinceSeq - oldest.seq + 1)
    if (skip >= ringCount) return []
    const out = new Array(ringCount - skip)
    for (let i = skip; i < ringCount; i++) {
      out[i - skip] = ringBuf[(ringStart + i) % effectiveRingSize]
    }
    return out
  }

  function buildEventFrame(event, payload, seqNum = seq) {
    return {
      contract_version: contractVersion,
      epoch: bootEpoch,
      seq: seqNum,
      event,
      ts: new Date().toISOString(),
      payload: payload ?? {}
    }
  }

  function publish(event, payload = {}) {
    seq += 1
    const frameObj = buildEventFrame(event, payload, seq)
    const encoded = encodeWsFrame(WS_OP_TEXT, JSON.stringify(frameObj))
    if (ringCount < effectiveRingSize) {
      ringBuf[(ringStart + ringCount) % effectiveRingSize] = { seq, frameObj, encoded }
      ringCount += 1
    } else {
      ringBuf[ringStart] = { seq, frameObj, encoded }
      ringStart = (ringStart + 1) % effectiveRingSize
    }
    for (const client of eventClients) {
      if (client.socket.destroyed) {
        eventClients.delete(client)
        continue
      }
      // Events are tiny JSON frames; generous cap avoids killing healthy clients while preventing unbounded OOM.
      if (client.socket.writableLength > 8 * 1024 * 1024) {
        try { client.socket.end(encodeWsClose(1008, 'event_backpressure')) } catch { client.socket.destroy() }
        eventClients.delete(client)
        continue
      }
      try {
        client.socket.write(encoded)
      } catch {
        client.socket.destroy()
        eventClients.delete(client)
      }
    }
    return frameObj
  }

  function upgradeEvents(req, socket, head, authorized) {
    const accept = validateUpgradeRequest(req, socket, authorized)
    if (!accept) return false

    const parsedUrl = new URL(req.url || '/', 'http://localhost')
    if (parsedUrl.pathname !== '/v2/events') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return false
    }

    writeHandshake101(socket, accept, contractVersion)

    const client = { socket }
    const epochParam = parsedUrl.searchParams.get('epoch')
    const sinceParam = parsedUrl.searchParams.get('since')
    const oldestEntry = ringOldest()
    const oldestAvailableSeq = oldestEntry ? oldestEntry.seq : seq

    let replayEntries = []
    let resyncPayload = null

    const parsedSince = sinceParam !== null && sinceParam !== '' ? Number(sinceParam) : null
    const validSinceInt = parsedSince !== null && Number.isInteger(parsedSince) && parsedSince >= 0
      ? parsedSince
      : null

    if (epochParam !== null && epochParam !== '' && epochParam !== bootEpoch) {
      resyncPayload = {
        reason: 'epoch_mismatch',
        requested_since: validSinceInt,
        requested_epoch: epochParam,
        current_epoch: bootEpoch,
        oldest_available_seq: oldestAvailableSeq,
        latest_seq: seq
      }
    } else if (sinceParam !== null && sinceParam !== '') {
      if (validSinceInt === null || validSinceInt > seq) {
        resyncPayload = {
          reason: 'seq_out_of_window',
          requested_since: validSinceInt,
          requested_epoch: epochParam || null,
          current_epoch: bootEpoch,
          oldest_available_seq: oldestAvailableSeq,
          latest_seq: seq
        }
      } else if (validSinceInt < seq) {
        const earliestSeq = oldestEntry ? oldestEntry.seq : seq + 1
        if (ringCount > 0 && validSinceInt >= earliestSeq - 1) {
          replayEntries = ringSliceAfter(validSinceInt)
        } else {
          resyncPayload = {
            reason: 'ring_evicted',
            requested_since: validSinceInt,
            requested_epoch: epochParam || null,
            current_epoch: bootEpoch,
            oldest_available_seq: oldestAvailableSeq,
            latest_seq: seq
          }
        }
      }
    }

    // Send hello handshake frame first (100% aligned with v2.schema.json WsV2EventFrame).
    const helloObj = buildEventFrame('hello', {
      hub_version: hubVersion,
      boot_epoch: bootEpoch,
      latest_seq: seq,
      replayed_count: replayEntries.length,
      ring_capacity: effectiveRingSize
    }, seq)
    socket.write(encodeWsFrame(WS_OP_TEXT, JSON.stringify(helloObj)))

    if (resyncPayload) {
      const resyncObj = buildEventFrame('resync_required', resyncPayload, seq)
      socket.write(encodeWsFrame(WS_OP_TEXT, JSON.stringify(resyncObj)))
    } else {
      for (const entry of replayEntries) {
        socket.write(entry.encoded)
      }
    }

    // Add to active set AFTER synchronous catch-up writes so live publish() cannot overtake replay.
    eventClients.add(client)

    const cleanup = () => {
      eventClients.delete(client)
    }
    socket.on('close', cleanup)
    socket.on('error', () => {
      cleanup()
      socket.destroy()
    })

    const parser = createWsFrameParser({
      onPing: payload => {
        if (!socket.destroyed) socket.write(encodeWsFrame(WS_OP_PONG, payload))
      },
      onClose: payload => {
        cleanup()
        if (!socket.destroyed) socket.end(encodeWsFrame(WS_OP_CLOSE, payload))
      },
      onProtocolError: code => {
        cleanup()
        if (!socket.destroyed) socket.end(encodeWsClose(code))
      },
      onMessage: (op, payload) => {
        // Control plane is server->client; tolerate client ping/keepalive text gracefully.
        if (op === WS_OP_TEXT && payload.length > 0 && payload.length <= 256) {
          try {
            const msg = JSON.parse(payload.toString('utf8'))
            if (msg?.type === 'ping') {
              socket.write(encodeWsFrame(WS_OP_TEXT, JSON.stringify(buildEventFrame('pong', { ts: Date.now() }, seq))))
            }
          } catch {}
        }
      }
    })

    socket.on('data', chunk => parser.push(chunk))
    if (head && head.length > 0) parser.push(head)
    return true
  }

  function upgradePty(req, socket, head, authorized, {
    sessionId,
    cursor,
    mode,
    ptyClient,
    onActivity
  } = {}) {
    const accept = validateUpgradeRequest(req, socket, authorized)
    if (!accept) return false

    const parsedUrl = new URL(req.url || '/', 'http://localhost')
    const urlMatch = parsedUrl.pathname.match(/^\/v2\/pty\/([^/]+)$/)
    const resolvedSessionId = sessionId || (urlMatch ? decodeURIComponent(urlMatch[1]) : '')
    if (!resolvedSessionId || !ptyClient) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return false
    }

    const queryCursor = parsedUrl.searchParams.get('cursor')
    const resolvedCursor = cursor !== undefined
      ? Number(cursor)
      : (queryCursor !== null && queryCursor !== '' ? Number(queryCursor) : 0)
    const resolvedMode = (mode || parsedUrl.searchParams.get('mode') || 'interactive') === 'observer'
      ? 'observer'
      : 'interactive'

    writeHandshake101(socket, accept, contractVersion)

    let closed = false
    let handle = null
    let batchBufs = []
    let batchLen = 0
    let batchTimer = null
    let lastCursor = Number.isFinite(resolvedCursor) && resolvedCursor > 0 ? Math.floor(resolvedCursor) : 0
    let interactivePaused = false
    let observerDegraded = false
    let observerDroppedBytes = 0
    let lastObserverSummaryMs = 0
    const earlyActions = []
    let earlyActionBytes = 0
    const MAX_EARLY_ACTIONS = 64
    const MAX_EARLY_ACTION_BYTES = 256 * 1024
    const hardInteractiveCap = Math.max(32 * 1024 * 1024, effectiveHighWater * 16)

    const ptyConn = {
      sessionId: resolvedSessionId,
      mode: resolvedMode,
      socket,
      closeForRestart() {
        cleanup(true)
        if (!socket.destroyed) {
          try { socket.end(encodeWsClose(1012, 'service_restart')) } catch { socket.destroy() }
        }
      }
    }
    ptyClients.add(ptyConn)

    function sendCtrlJson(obj) {
      if (closed || socket.destroyed) return
      try {
        socket.write(encodeWsFrame(WS_OP_TEXT, JSON.stringify(obj)))
      } catch {}
    }

    function sendPtyError(code, message, recoverable = true) {
      sendCtrlJson({
        type: 'error',
        code,
        message,
        recoverable,
        details: { session_id: resolvedSessionId }
      })
    }

    function sendBackpressure(action, bufferedBytes, droppedBytes = 0) {
      sendCtrlJson({
        type: 'backpressure',
        session_id: resolvedSessionId,
        action,
        mode: resolvedMode,
        buffered_bytes: Math.max(0, Math.floor(bufferedBytes)),
        high_water_bytes: effectiveHighWater,
        dropped_bytes: Math.max(0, Math.floor(droppedBytes))
      })
    }

    function clearBatchTimer() {
      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
    }

    function checkAndApplyBackpressure(payloadBuf) {
      const writable = socket.writableLength
      if (writable > effectiveHighWater) {
        if (resolvedMode === 'observer') {
          observerDegraded = true
          observerDroppedBytes += payloadBuf.length
          const now = Date.now()
          if (now - lastObserverSummaryMs >= 500) {
            lastObserverSummaryMs = now
            sendBackpressure('degraded_summary', writable, observerDroppedBytes)
          }
          return false // drop raw bytes for observer; keep connection alive
        }
        // Interactive mode: NEVER destroy at 256KB; pause master fd reading instead!
        if (!interactivePaused && handle) {
          interactivePaused = true
          handle.setPaused(true)
          sendBackpressure('paused', writable, 0)
        }
        if (writable + payloadBuf.length > hardInteractiveCap) {
          sendPtyError('interactive_backpressure_exceeded', 'terminal client stalled beyond 32 MiB socket buffer ceiling', true)
          cleanup(true)
          if (!socket.destroyed) {
            try { socket.end(encodeWsClose(1008, 'pty_backpressure')) } catch { socket.destroy() }
          }
          return false
        }
        return true // still flush already-buffered chunk without dropping bytes
      }
      if (observerDegraded && writable < effectiveHighWater / 2) {
        observerDegraded = false
        const dropped = observerDroppedBytes
        observerDroppedBytes = 0
        sendBackpressure('resumed', writable, dropped)
      }
      return true
    }

    function flushBatch() {
      clearBatchTimer()
      if (closed || socket.destroyed || batchLen === 0) {
        batchBufs = []
        batchLen = 0
        return
      }
      const payload = batchBufs.length === 1 ? batchBufs[0] : Buffer.concat(batchBufs, batchLen)
      batchBufs = []
      batchLen = 0
      if (!checkAndApplyBackpressure(payload)) return
      try {
        socket.write(encodeWsFrame(WS_OP_BINARY, payload))
      } catch {}
    }

    function enqueueLiveChunk(chunk, meta) {
      if (closed || socket.destroyed || !chunk || chunk.length === 0) return
      if (meta?.cursor !== undefined) lastCursor = meta.cursor
      onActivity?.({ type: 'stdout', sessionId: resolvedSessionId, bytes: chunk.length, cursor: lastCursor })
      batchBufs.push(chunk)
      batchLen += chunk.length
      if (batchLen >= effectiveBatchBytes) {
        flushBatch()
      } else if (batchTimer === null) {
        batchTimer = setTimeout(flushBatch, effectiveBatchMs)
        batchTimer.unref?.()
      }
    }

    function handleDrain() {
      if (closed || socket.destroyed) return
      const writable = socket.writableLength
      if (interactivePaused && handle && writable < effectiveHighWater / 2) {
        interactivePaused = false
        handle.setPaused(false)
        sendBackpressure('resumed', writable, 0)
      }
      if (observerDegraded && writable < effectiveHighWater / 2) {
        observerDegraded = false
        const dropped = observerDroppedBytes
        observerDroppedBytes = 0
        sendBackpressure('resumed', writable, dropped)
      }
    }

    function cleanup(keepSocketOpen = false) {
      if (closed) return
      closed = true
      clearBatchTimer()
      batchBufs = []
      batchLen = 0
      earlyActions.length = 0
      earlyActionBytes = 0
      ptyClients.delete(ptyConn)
      const h = handle
      handle = null
      if (h) {
        if (interactivePaused) {
          interactivePaused = false
          try { h.setPaused(false) } catch {}
        }
        // Detach subscription ONLY — NEVER kill the PTY process!
        void Promise.resolve(h.detach()).catch(() => {})
      }
      if (!keepSocketOpen && !socket.destroyed) {
        socket.destroy()
      }
    }

    function dispatchClientMessage(op, payload) {
      if (closed) return
      if (!handle) {
        const byteLen = Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(String(payload || ''))
        if (earlyActions.length < MAX_EARLY_ACTIONS && earlyActionBytes + byteLen <= MAX_EARLY_ACTION_BYTES) {
          earlyActions.push({ op, payload })
          earlyActionBytes += byteLen
        }
        return
      }
      if (op === WS_OP_BINARY) {
        if (payload.length > 0) {
          handle.sendStdin(payload)
          onActivity?.({ type: 'stdin', sessionId: resolvedSessionId, bytes: payload.length })
        }
        return
      }
      if (op === WS_OP_TEXT) {
        let msg
        try {
          msg = JSON.parse(payload.toString('utf8'))
        } catch {
          sendPtyError('invalid_json', 'control frame must be valid JSON', true)
          return
        }
        const kind = msg?.type || msg?.op
        if (kind === 'resize') {
          const cols = Number(msg.cols)
          const rows = Number(msg.rows)
          if (Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0) {
            void Promise.resolve(handle.resize(cols, rows)).catch(err => {
              sendPtyError('resize_failed', err.message, true)
            })
            onActivity?.({ type: 'resize', sessionId: resolvedSessionId, cols, rows })
          } else {
            sendPtyError('invalid_resize', 'invalid cols/rows', true)
          }
          return
        }
        if (kind === 'signal') {
          const sig = msg.signal ?? msg.sig ?? 'SIGINT'
          void Promise.resolve(handle.signal(sig)).catch(err => {
            sendPtyError('signal_failed', err.message, true)
          })
          onActivity?.({ type: 'signal', sessionId: resolvedSessionId, signal: sig })
          return
        }
        if (kind === 'detach') {
          cleanup(true)
          if (!socket.destroyed) socket.end(encodeWsClose(1000, 'detached'))
          return
        }
        if (kind === 'stdin' && typeof msg.data === 'string') {
          const raw = Buffer.from(msg.data, 'utf8')
          handle.sendStdin(raw)
          onActivity?.({ type: 'stdin', sessionId: resolvedSessionId, bytes: raw.length })
          return
        }
        sendPtyError('unknown_control_type', `unsupported control type: ${String(kind)}`, true)
      }
    }

    const parser = createWsFrameParser({
      onPing: payload => {
        if (!closed && !socket.destroyed) socket.write(encodeWsFrame(WS_OP_PONG, payload))
      },
      onClose: payload => {
        cleanup(true)
        if (!socket.destroyed) socket.end(encodeWsFrame(WS_OP_CLOSE, payload))
      },
      onProtocolError: code => {
        cleanup(true)
        if (!socket.destroyed) socket.end(encodeWsClose(code))
      },
      onMessage: (op, payload) => dispatchClientMessage(op, payload)
    })

    socket.on('drain', handleDrain)
    socket.on('close', () => cleanup(true))
    socket.on('error', () => cleanup(false))
    socket.on('data', chunk => parser.push(chunk))
    if (head && head.length > 0) parser.push(head)

    // Attach to pty-daemon asynchronously and replay queued client inputs on ready.
    Promise.resolve(
      ptyClient.attachSession(resolvedSessionId, {
        cursor: lastCursor,
        mode: resolvedMode,
        onReplayChunk: (chunk, meta) => {
          if (closed || socket.destroyed || !chunk || chunk.length === 0) return
          if (meta?.cursor !== undefined) lastCursor = meta.cursor
          if (!checkAndApplyBackpressure(chunk)) return
          try {
            socket.write(encodeWsFrame(WS_OP_BINARY, chunk))
          } catch {}
        },
        onData: (chunk, meta) => enqueueLiveChunk(chunk, meta),
        onReplayEnd: info => {
          flushBatch()
          if (info?.cursor !== undefined) lastCursor = info.cursor
          sendCtrlJson({
            type: 'replay_end',
            session_id: resolvedSessionId,
            cursor: info?.cursor ?? lastCursor,
            valid_start: info?.valid_start ?? 0,
            cols: info?.cols ?? 120,
            rows: info?.rows ?? 36,
            exited: Boolean(info?.exited),
            exit_code: info?.exit_code ?? null,
            truncated: Boolean(info?.truncated)
          })
        },
        onExited: info => {
          flushBatch()
          if (info?.cursor !== undefined) lastCursor = info.cursor
          sendCtrlJson({
            type: 'exited',
            session_id: resolvedSessionId,
            exit_code: info?.exit_code ?? null,
            signal: info?.signal ?? null,
            cursor: info?.cursor ?? lastCursor,
            exited_at: new Date().toISOString()
          })
        },
        onError: err => {
          sendPtyError(err?.code || 'pty_error', err?.message || 'pty stream error', true)
        }
      })
    ).then(attached => {
      if (closed) {
        void Promise.resolve(attached.detach()).catch(() => {})
        return
      }
      handle = attached
      while (earlyActions.length > 0 && !closed) {
        const next = earlyActions.shift()
        dispatchClientMessage(next.op, next.payload)
      }
    }).catch(err => {
      if (closed) return
      sendPtyError(err?.code || 'attach_failed', err?.message || 'failed to attach session', false)
      cleanup(true)
      if (!socket.destroyed) socket.end(encodeWsClose(1011, 'attach_failed'))
    })

    return true
  }

  /**
   * Gracefully closes all v2 WS connections with RFC 6455 status 1012 (Service Restart).
   * NEVER kills any pty-daemon session!
   */
  function closeForRestart() {
    const restartFrame = encodeWsClose(1012, 'service_restart')
    for (const client of Array.from(eventClients)) {
      eventClients.delete(client)
      try { client.socket.end(restartFrame) } catch { client.socket.destroy() }
    }
    for (const ptyConn of Array.from(ptyClients)) {
      ptyConn.closeForRestart()
    }
    ptyClients.clear()
  }

  return {
    bootEpoch,
    contractVersion,
    currentSeq: () => seq,
    publish,
    upgradeEvents,
    upgradePty,
    closeForRestart,
    eventsClientCount: () => eventClients.size,
    ptyClientCount: () => ptyClients.size,
    stats: () => ({
      boot_epoch: bootEpoch,
      contract_version: contractVersion,
      seq,
      ring_len: ring.length,
      ring_size: effectiveRingSize,
      events_clients: eventClients.size,
      pty_clients: ptyClients.size
    })
  }
}
