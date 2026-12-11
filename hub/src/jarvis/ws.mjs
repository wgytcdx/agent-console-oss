import {createHash} from 'node:crypto'
import {JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {createWsFrameParser, encodeWsClose, encodeWsFrame, WS_OP_PONG, WS_OP_TEXT} from '../ws-v2.mjs'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function createJarvisWs({jarvisLedger, ringSize = 2000} = {}) {
  void ringSize
  const clients = new Set()

  function sendEncoded(socket, encodedFrame) {
    if (socket.destroyed || !socket.writable) return false
    if (socket.writableLength > 512 * 1024) {
      socket.end(encodeWsClose(1008, 'slow_consumer'))
      clients.delete(socket)
      return false
    }
    socket.write(encodedFrame)
    return true
  }

  function sendJson(socket, obj) {
    if (socket.destroyed || !socket.writable) return false
    const encodedFrame = encodeWsFrame(WS_OP_TEXT, Buffer.from(JSON.stringify(obj), 'utf8'))
    return sendEncoded(socket, encodedFrame)
  }

  function broadcast(frame) {
    if (clients.size === 0) return
    const encodedFrame = encodeWsFrame(WS_OP_TEXT, Buffer.from(JSON.stringify(frame), 'utf8'))
    for (const socket of [...clients]) {
      sendEncoded(socket, encodedFrame)
    }
  }

  function broadcastTransient(frame) {
    if (clients.size === 0) return
    const encodedFrame = encodeWsFrame(WS_OP_TEXT, Buffer.from(JSON.stringify(frame), 'utf8'))
    for (const socket of [...clients]) {
      sendEncoded(socket, encodedFrame)
    }
  }

  function upgradeEvents(req, socket, head, authorized) {
    if (!authorized) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
    const url = new URL(req.url || '/jarvis/v1/events', 'http://localhost')
    const sinceParam = url.searchParams.get('since')
    const epochParam = url.searchParams.get('epoch')

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      `${JARVIS_CONTRACT_HEADER}: ${JARVIS_CONTRACT_VERSION}\r\n\r\n`
    )

    clients.add(socket)
    const parser = createWsFrameParser({
      onPing: payload => {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(WS_OP_PONG, payload))
        }
      },
      onClose: () => {
        clients.delete(socket)
        if (!socket.destroyed) socket.end(encodeWsClose(1000, 'bye'))
      },
      onProtocolError: (code, reason) => {
        clients.delete(socket)
        if (!socket.destroyed) socket.end(encodeWsClose(code, reason))
      }
    })
    socket.on('data', chunk => parser.push(chunk))
    socket.on('close', () => clients.delete(socket))
    socket.on('error', () => clients.delete(socket))
    if (head && head.length > 0) parser.push(head)

    // Replay missed events since `since` or emit `resync_required` on epoch mismatch / gap
    const currentEpoch = jarvisLedger?.epoch || 'jarvis'
    const currentSeq = jarvisLedger ? jarvisLedger.currentSeq() : 0
    const oldestSeq = jarvisLedger ? jarvisLedger.oldestSeq() : 0
    const sinceSeq = sinceParam !== null ? Number(sinceParam) : null

    if (epochParam && epochParam !== currentEpoch) {
      sendJson(socket, {
        contract_version: JARVIS_CONTRACT_VERSION,
        seq: Math.max(1, currentSeq),
        epoch: currentEpoch,
        event_type: 'resync_required',
        task_id: null,
        timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        idempotency_key: null,
        payload: {reason: 'epoch_changed', current_epoch: currentEpoch, latest_seq: currentSeq}
      })
      return
    }

    if (sinceSeq !== null && Number.isFinite(sinceSeq) && sinceSeq >= 0 && jarvisLedger) {
      if (oldestSeq > 1 && sinceSeq < oldestSeq - 1) {
        sendJson(socket, {
          contract_version: JARVIS_CONTRACT_VERSION,
          seq: Math.max(1, currentSeq),
          epoch: currentEpoch,
          event_type: 'resync_required',
          task_id: null,
          timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
          idempotency_key: null,
          payload: {reason: 'cursor_behind_history', oldest_available_seq: oldestSeq, latest_seq: currentSeq}
        })
        return
      }
      const missed = jarvisLedger.eventsSince(sinceSeq, 500)
      for (const frame of missed) {
        sendJson(socket, frame)
      }
    }
  }

  function closeForRestart() {
    for (const socket of [...clients]) {
      try {
        if (!socket.destroyed && socket.writable) {
          socket.end(encodeWsClose(1012, 'service_restart'))
        }
      } catch {}
    }
    clients.clear()
  }

  return {
    broadcast,
    broadcastTransient,
    upgradeEvents,
    closeForRestart,
    clientCount: () => clients.size
  }
}
