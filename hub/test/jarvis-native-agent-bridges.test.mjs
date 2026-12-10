import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  AntigravityAcpBridge,
  CodexAppServerBridge,
  DshNativeBridge,
  JARVIS_NOT_HANDLED,
  JarvisNativeAgentSessionManager,
  createJarvisRouter,
  createJarvisRuntime
} from '../src/jarvis/index.mjs'
import {runJarvisAgentChatTurn} from '../src/jarvis/agent-chat-runner.mjs'
import {createWsFrameParser} from '../src/ws-v2.mjs'

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

async function startMockDshBridgeServer(t, {expectedToken = 'tok-dsh-mock-001'} = {}) {
  const state = {
    pairedConnections: 0,
    maxConcurrentPaired: 0,
    unpairedProbes: 0,
    createdSessions: [],
    prompts: [],
    interrupts: [],
    approvals: [],
    pongs: 0,
    renames: []
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })

  const openSockets = new Set()
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '', ''
    ].join('\r\n'))

    const isPaired = url.searchParams.get('token') === expectedToken
    if (isPaired) {
      state.pairedConnections += 1
      if (state.pairedConnections > state.maxConcurrentPaired) {
        state.maxConcurrentPaired = state.pairedConnections
      }
    } else {
      state.unpairedProbes += 1
    }

    openSockets.add(socket)
    let closed = false
    const onClose = () => {
      if (closed) return
      closed = true
      openSockets.delete(socket)
      if (isPaired) state.pairedConnections = Math.max(0, state.pairedConnections - 1)
    }
    socket.on('close', onClose)
    socket.on('end', onClose)

    let declaredAgentsCap = false
    let seq = 0
    const sendJson = obj => {
      if (!closed && !socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify(obj)))
    }

    const parser = createWsFrameParser({
      requireMasked: true,
      onClose: () => {
        try { socket.write(Buffer.from([0x88, 0x00])) } catch {}
        socket.end()
      },
      onMessage: (opcode, payload) => {
        if (opcode === 0x8) {
          try { socket.write(Buffer.from([0x88, 0x00])) } catch {}
          socket.end()
          return
        }
        let frame
        try { frame = JSON.parse(payload.toString('utf8')) } catch { return }
        if (frame.t === 'pong') {
          state.pongs += 1
          return
        }
        if (frame.t !== 'req') return

        if (frame.m === 'hello') {
          const caps = Array.isArray(frame.p?.cap) ? frame.p.cap : []
          declaredAgentsCap = caps.includes('agents.v1')
          sendJson({
            t: 'res',
            id: frame.id,
            ok: true,
            r: {
              proto: 1,
              minor: 11,
              server: 'dsh-remote-bridge',
              capabilities: ['agents.v1', 'delta.v1', 'approvals.v1'],
              auth: isPaired ? 'paired' : 'unpaired'
            }
          })
          return
        }

        if (!isPaired) {
          sendJson({t: 'res', id: frame.id, ok: false, e: {code: 'unpaired', msg: 'unpaired'}})
          return
        }

        if (frame.m === 'session.create') {
          if (!declaredAgentsCap) {
            sendJson({t: 'res', id: frame.id, ok: false, e: {code: 'unknown-method', msg: 'missing agents.v1'}})
            return
          }
          // Enforce strict Zod codec keys: only workspaceId, cwd, sessionId, agentPreset allowed
          const allowed = new Set(['workspaceId', 'cwd', 'sessionId', 'agentPreset'])
          const extraKeys = Object.keys(frame.p || {}).filter(k => !allowed.has(k))
          if (extraKeys.length > 0) {
            sendJson({t: 'res', id: frame.id, ok: false, e: {code: 'invalid-args', msg: `unexpected keys: ${extraKeys.join(',')}`}})
            return
          }
          const sid = `dsh-sess-${state.createdSessions.length + 1}`
          state.createdSessions.push({sessionId: sid, params: frame.p})
          sendJson({t: 'res', id: frame.id, ok: true, r: {sessionId: sid, agentPreset: 'standard'}})
          return
        }

        if (frame.m === 'session.rename') {
          state.renames.push(frame.p)
          sendJson({t: 'res', id: frame.id, ok: true, r: {ok: true}})
          return
        }

        if (frame.m === 'approval.resolve') {
          state.approvals.push(frame.p)
          sendJson({t: 'res', id: frame.id, ok: true, r: {ok: true}})
          return
        }

        if (frame.m === 'session.interrupt') {
          state.interrupts.push(frame.p)
          sendJson({t: 'res', id: frame.id, ok: true, r: {ok: true}})
          return
        }

        if (frame.m === 'session.prompt') {
          state.prompts.push(frame.p)
          const sid = frame.p.sessionId
          const text = String(frame.p.text || '')
          sendJson({t: 'res', id: frame.id, ok: true, r: {accepted: true}})

          if (text.includes('触发取消')) {
            sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'reasoning', text: 'thinking'}})
            return
          }

          sendJson({t: 'ping', ts: Date.now()})
          sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'user-message', text}})
          sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'reasoning', text: 'step1'}})
          sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'tool-call', callId: 'c1', name: 'read_file', argumentsDelta: '{}'}})
          sendJson({t: 'ev', seq: ++seq, m: 'approval.request', p: {sessionId: sid, id: 'apr-safe-1', summary: '读取工作区文件', toolName: 'read_file'}})
          sendJson({t: 'ev', seq: ++seq, m: 'approval.request', p: {sessionId: sid, id: 'apr-danger-2', summary: 'rm -rf /', toolName: 'shell'}})
          sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'tool-result', callId: 'c1', output: 'ok', isError: false}})
          setTimeout(() => {
            sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'text', text: 'DSH 原生回复：', blockIndex: 0}})
            sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'text', text: `${sid} 收到「${text}」`, blockIndex: 0}})
            sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'usage', usage: {inputTokens: 42, outputTokens: 19}}})
            sendJson({t: 'ev', seq: ++seq, m: 'session.delta', p: {sessionId: sid, kind: 'turn-end', reason: 'completed'}})
          }, 20)
        }
      }
    })
    socket.on('data', chunk => parser.push(chunk))
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const s of openSockets) try { s.destroy() } catch {}
    server.close()
  })
  return {addr: `127.0.0.1:${server.address().port}`, state}
}

function writeMockCodexScript(dir) {
  const scriptPath = path.join(dir, 'mock-codex-app-server.mjs')
  const logPath = path.join(dir, 'mock-codex-log.jsonl')
  fs.writeFileSync(scriptPath, `
import fs from 'node:fs'
import {createInterface} from 'node:readline'

const logPath = ${JSON.stringify(logPath)}
const log = obj => fs.appendFileSync(logPath, JSON.stringify({...obj, pid: process.pid}) + '\\n')
let threadSeq = 0
let turnSeq = 0

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = createInterface({input: process.stdin, crlfDelay: Infinity})
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log(msg)
  if (msg.method === 'initialize') {
    send({jsonrpc: '2.0', id: msg.id, result: {userAgent: 'mock-codex/1.0', platformOs: 'macos'}})
    return
  }
  if (msg.method === 'initialized') return
  if (msg.method === 'thread/start') {
    const tid = 'codex-thread-' + (++threadSeq)
    send({jsonrpc: '2.0', id: msg.id, result: {thread: {id: tid}, model: 'gpt-6.2-sol', cwd: msg.params.cwd}})
    return
  }
  if (msg.method === 'thread/resume') {
    send({jsonrpc: '2.0', id: msg.id, result: {thread: {id: msg.params.threadId}, model: 'gpt-6.2-sol'}})
    return
  }
  if (msg.method === 'turn/interrupt') {
    send({jsonrpc: '2.0', id: msg.id, result: {}})
    send({jsonrpc: '2.0', method: 'turn/completed', params: {threadId: msg.params.threadId, turn: {id: msg.params.turnId, status: 'interrupted', items: []}}})
    return
  }
  if (msg.method === 'turn/start') {
    const tid = msg.params.threadId
    const turnId = 'turn-' + (++turnSeq)
    const textInput = (msg.params.input || []).find(i => i.type === 'text')?.text || ''
    const hasImg = (msg.params.input || []).some(i => i.type === 'localImage')
    send({jsonrpc: '2.0', id: msg.id, result: {turn: {id: turnId, status: 'inProgress', items: []}}})
    if (textInput.includes('触发取消')) {
      send({jsonrpc: '2.0', method: 'item/started', params: {threadId: tid, turnId, item: {id: 'r1', type: 'reasoning'}}})
      return
    }
    setTimeout(() => {
      send({jsonrpc: '2.0', method: 'item/started', params: {threadId: tid, turnId, item: {id: 'cmd1', type: 'commandExecution'}}})
      send({jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {threadId: tid, turnId, itemId: 'msg1', delta: 'Codex 常驻回复：'}})
      send({jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {threadId: tid, turnId, itemId: 'msg1', delta: tid + (hasImg ? '[含图片]' : '') + ' -> ' + textInput}})
      send({jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: {threadId: tid, tokenUsage: {last: {inputTokens: 55, outputTokens: 21}}}})
      send({jsonrpc: '2.0', method: 'turn/completed', params: {threadId: tid, turn: {id: turnId, status: 'completed', items: []}}})
    }, 15)
  }
})
`, 'utf8')
  return {scriptPath, logPath}
}

function writeMockAcpScript(dir) {
  const scriptPath = path.join(dir, 'mock-agy-acp.mjs')
  const logPath = path.join(dir, 'mock-acp-log.jsonl')
  fs.writeFileSync(scriptPath, `
import fs from 'node:fs'
import {createInterface} from 'node:readline'

const logPath = ${JSON.stringify(logPath)}
const log = obj => fs.appendFileSync(logPath, JSON.stringify({...obj, pid: process.pid}) + '\\n')
let sessSeq = 0
const sessionModels = new Map()
const pendingPrompts = new Map()

const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n')
const rl = createInterface({input: process.stdin, crlfDelay: Infinity})
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  log(msg)
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {loadSession: true, promptCapabilities: {image: true}},
        agentInfo: {name: 'Mock Antigravity ACP', version: '1.0.0'}
      }
    })
    return
  }
  if (msg.method === 'notifications/initialized') return
  if (msg.method === 'session/new') {
    const sid = 'acp-sess-' + (++sessSeq)
    sessionModels.set(sid, 'gemini-4-neon-high')
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            {modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)'},
            {modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)'},
            {modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)'}
          ]
        }
      }
    })
    return
  }
  if (msg.method === 'session/close') {
    send({jsonrpc: '2.0', id: msg.id, result: {}})
    return
  }
  if (msg.method === 'session/set_model') {
    sessionModels.set(msg.params.sessionId, msg.params.modelId)
    send({jsonrpc: '2.0', id: msg.id, result: {}})
    return
  }
  if (msg.method === 'session/cancel') {
    const p = pendingPrompts.get(msg.params.sessionId)
    if (p) {
      clearTimeout(p.timer)
      pendingPrompts.delete(msg.params.sessionId)
      send({jsonrpc: '2.0', id: p.id, result: {stopReason: 'cancelled', usage: {inputTokens: 0, outputTokens: 0}}})
    }
    return
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const model = sessionModels.get(sid) || 'gemini-4-neon-high'
    const text = (msg.params.prompt || []).find(b => b.type === 'text')?.text || ''
    const hasImg = (msg.params.prompt || []).some(b => b.type === 'image')
    if (text.includes('触发取消')) {
      const timer = setTimeout(() => {
        send({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'end_turn', usage: {inputTokens: 1, outputTokens: 1}}})
      }, 5000)
      pendingPrompts.set(sid, {id: msg.id, timer})
      return
    }
    setTimeout(() => {
      send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: '...'}}}})
      send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'tool_call', title: '检查目录'}}})
      send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: model + ' 常驻回复：'}}}})
      send({jsonrpc: '2.0', method: 'session/update', params: {sessionId: sid, update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: sid + (hasImg ? '[含图片]' : '') + ' 完成'}}}})
      send({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'end_turn', usage: {inputTokens: 88, outputTokens: 33}}})
    }, 15)
  }
})
`, 'utf8')
  return {scriptPath, logPath}
}

test('DshNativeBridge: unpaired health probe keeps pairedClients=0, multi-turn reuses sessionId, handles ping/approvals/cancel, and closes socket after turn', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-dsh-bridge-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({db, rootDir, epoch: 'dsh-test', enableNativeBridges: false})
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })

  const {addr, state} = await startMockDshBridgeServer(t, {expectedToken: 'tok-dsh-mock-001'})
  const credFile = path.join(rootDir, 'dsh-creds.json')
  fs.writeFileSync(credFile, JSON.stringify({deviceToken: 'tok-dsh-mock-001'}), {mode: 0o600})

  const bridge = new DshNativeBridge({bridgeAddr: addr, credFile})
  t.after(() => bridge.close())

  // 1. Unpaired health probe leaves pairedClients === 0
  const status = await bridge.probeStatus()
  assert.equal(status.ready, true)
  assert.equal(status.protocol, 'dsh-ws-v1')
  assert.equal(state.unpairedProbes, 1)
  assert.equal(state.maxConcurrentPaired, 0, 'probeStatus must NOT open a paired socket that hijacks DSH desktop approvals')

  // 2. Turn 1 creates session with strict {cwd} and streams reasoning/tool-call/text deltas
  const convId = 'conv-dsh-multi-1'
  const cwd = runtime.jarvisLedger.conversationSessionWorkspaceDir(convId)
  const steps = []
  const turn1 = await bridge.runTurn({
    conversationId: convId,
    task: {task_id: 'jtask-dsh-1', original_prompt: '记住暗号 7749', external_conversation_id: convId},
    cwd,
    jarvisLedger: runtime.jarvisLedger,
    onDelta: (_txt, meta) => { if (meta?.stepText) steps.push(meta.stepText) }
  })
  assert.equal(turn1.sessionId, 'dsh-sess-1')
  assert.match(turn1.text, /DSH 原生回复：dsh-sess-1 收到「记住暗号 7749」/)
  assert.equal(turn1.usage.input_tokens, 42)
  assert.equal(turn1.usage.output_tokens, 19)
  assert.ok(steps.some(s => s.includes('深度思考')))
  assert.ok(steps.some(s => s.includes('调用工具：read_file')))
  assert.equal(state.createdSessions.length, 1)
  assert.equal(state.pongs >= 1, true, 'must reply pong to bridge ping')
  assert.deepEqual(
    state.approvals.map(a => `${a.id}:${a.decision}`),
    ['apr-safe-1:allowed-once', 'apr-danger-2:rejected']
  )

  // Allow socket close event to settle on mock server
  await new Promise(r => setTimeout(r, 30))
  assert.equal(state.pairedConnections, 0, 'paired socket must close after turn completes')

  // 3. Turn 2 reuses the exact same dshSessionId without calling session.create again
  const turn2 = await bridge.runTurn({
    conversationId: convId,
    task: {task_id: 'jtask-dsh-2', original_prompt: '刚才暗号是多少？', external_conversation_id: convId},
    cwd,
    jarvisLedger: runtime.jarvisLedger
  })
  assert.equal(turn2.sessionId, 'dsh-sess-1')
  assert.equal(state.createdSessions.length, 1, 'Turn 2 must reuse persisted DSH sessionId')

  // 4. Cancel sends session.interrupt and rejects USER_CANCELLED
  const abortCtrl = new AbortController()
  setTimeout(() => abortCtrl.abort(), 30)
  await assert.rejects(
    () => bridge.runTurn({
      conversationId: convId,
      task: {task_id: 'jtask-dsh-3', original_prompt: '触发取消测试', external_conversation_id: convId},
      cwd,
      jarvisLedger: runtime.jarvisLedger,
      signal: abortCtrl.signal
    }),
    err => err?.code === 'USER_CANCELLED'
  )
  await new Promise(r => setTimeout(r, 30))
  assert.equal(state.interrupts.length, 1)
  assert.equal(state.interrupts[0].sessionId, 'dsh-sess-1')
  assert.equal(state.pairedConnections, 0)
})

test('CodexAppServerBridge & AntigravityAcpBridge: warm single-daemon reuse, model switch, cross-agent handoff, cancel, and /jarvis/v1/agents/status', async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-native-daemons-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const codexMock = writeMockCodexScript(rootDir)
  const acpMock = writeMockAcpScript(rootDir)

  const codexBridge = new CodexAppServerBridge({
    executable: process.execPath,
    spawnArgs: [codexMock.scriptPath]
  })
  const acpBridge = new AntigravityAcpBridge({
    executable: process.execPath,
    spawnArgs: [acpMock.scriptPath]
  })
  const manager = new JarvisNativeAgentSessionManager({
    rootDir,
    dshBridge: {
      probeStatus: async () => ({ready: true, protocol: 'dsh-ws-v1', summary_zh: '已直连本机会话桥'}),
      runTurn: async () => { throw new Error('unused') },
      close() {}
    },
    codexBridge,
    acpBridge,
    fetchImpl: async () => ({ok: true, json: async () => ({data: []})})
  })

  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'native-epoch',
    agentSessionManager: manager,
    enableNativeBridges: true,
    prewarmNativeBridges: false
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })

  // 1. Prewarm ACP once
  assert.equal(await acpBridge.warmup(), true)
  const status1 = await manager.getStatusSnapshot({refresh: true})
  assert.equal(status1.channels.gemini.ready, true)
  assert.equal(status1.channels.gemini.warm, true)
  assert.equal(status1.channels.codex.ready, true)
  assert.match(status1.summary_zh, /DSH：已直连本机会话桥/)
  assert.match(status1.summary_zh, /Codex：常驻会话服务已就绪/)
  assert.match(status1.summary_zh, /Gemini\/Claude：常驻会话已预热就绪/)

  // 2. Gemini Turn 1 & Turn 2 in same conversation reuse exact ACP sessionId and single daemon PID
  const convId = 'conv-cross-agent-1'
  const geminiSteps = []
  const resG1 = await runtime.service.submitTask({
    prompt: '请记住秘钥 BLUE-99',
    manualExecutor: 'gemini',
    conversationId: convId,
    sourceSurface: 'mac'
  })
  assert.equal(resG1.task.status, 'completed')
  assert.equal(resG1.task.quota_usage.pool_name, 'antigravity-acp/gemini-4-neon-high')
  assert.equal(resG1.task.agent_session_id, 'acp-sess-2', 'warmup used acp-sess-1, first real session is acp-sess-2')
  assert.match(resG1.task.final_result.summary_markdown, /gemini-4-neon-high 常驻回复：acp-sess-2/)

  const resG2 = await runtime.service.submitTask({
    prompt: '重复一下刚才的秘钥',
    manualExecutor: 'gemini',
    conversationId: convId,
    sourceSurface: 'mac'
  })
  assert.equal(resG2.task.status, 'completed')
  assert.equal(resG2.task.agent_session_id, 'acp-sess-2', 'Gemini Turn 2 must reuse acp-sess-2')

  // 3. Switch to Claude in same conversation -> selects claude-sonnet-5-5-high & injects prior Gemini turns
  const resCl = await runtime.service.submitTask({
    prompt: '用一句话总结我们前面的对话',
    manualExecutor: 'claude',
    conversationId: convId,
    sourceSurface: 'mac'
  })
  assert.equal(resCl.task.status, 'completed')
  assert.equal(resCl.task.quota_usage.pool_name, 'antigravity-acp/claude-sonnet-5-5-high')
  assert.equal(resCl.task.agent_session_id, 'acp-sess-3')

  // 4. Switch to Codex in same conversation -> Turn 1 injects prior history, Turn 2 does NOT duplicate history
  const resC1 = await runtime.service.submitTask({
    prompt: '基于前面秘钥写一行注释',
    manualExecutor: 'codex',
    conversationId: convId,
    sourceSurface: 'mac'
  })
  assert.equal(resC1.task.status, 'completed')
  assert.equal(resC1.task.quota_usage.pool_name, 'codex-app-server/gpt-6.2-sol')
  assert.equal(resC1.task.agent_session_id, 'codex-thread-1')
  assert.match(resC1.task.final_result.summary_markdown, /【前文对话上下文】/, 'first Codex turn after Gemini must receive cross-agent context')
  assert.match(resC1.task.final_result.summary_markdown, /BLUE-99/)

  const resC2 = await runtime.service.submitTask({
    prompt: '再补充第二行注释',
    manualExecutor: 'codex',
    conversationId: convId,
    sourceSurface: 'mac'
  })
  assert.equal(resC2.task.status, 'completed')
  assert.equal(resC2.task.agent_session_id, 'codex-thread-1', 'Codex Turn 2 must reuse codex-thread-1')
  assert.doesNotMatch(resC2.task.final_result.summary_markdown, /【前文对话上下文】/, 'consecutive same-agent Codex turn must not duplicate full history')

  // 5. Codex localImage attachment forwarding + cancel on Codex & ACP
  const imgTask = runtime.jarvisLedger.createTask({
    prompt: '分析截图',
    sourceSurface: 'mac',
    externalConversationId: 'conv-img-1'
  }).task
  runtime.jarvisLedger.saveInputAttachment(imgTask.task_id, {
    filename: 'shot.png',
    kind: 'screenshot',
    mimeType: 'image/png',
    contentBuffer: Buffer.from('89504e470d0a1a0a', 'hex')
  })
  const loadedImgTask = runtime.jarvisLedger.getTask(imgTask.task_id)
  const codexSteps = []
  const imgRes = await manager.runTurn({
    targetAgent: 'codex',
    task: loadedImgTask,
    jarvisLedger: runtime.jarvisLedger,
    onDelta: (_t, meta) => { if (meta?.stepText) codexSteps.push(meta.stepText) }
  })
  assert.match(imgRes.summary_markdown, /\[含图片\]/)
  assert.ok(codexSteps.some(s => s.includes('执行命令')))

  const acpCancelCtrl = new AbortController()
  setTimeout(() => acpCancelCtrl.abort(), 30)
  await assert.rejects(
    () => manager.runTurn({
      targetAgent: 'gemini',
      task: {task_id: 'jtask-acp-cancel', original_prompt: '触发取消', external_conversation_id: convId},
      jarvisLedger: runtime.jarvisLedger,
      signal: acpCancelCtrl.signal
    }),
    err => err?.code === 'USER_CANCELLED'
  )

  const codexCancelCtrl = new AbortController()
  setTimeout(() => codexCancelCtrl.abort(), 30)
  await assert.rejects(
    () => manager.runTurn({
      targetAgent: 'codex',
      task: {task_id: 'jtask-codex-cancel', original_prompt: '触发取消', external_conversation_id: convId},
      jarvisLedger: runtime.jarvisLedger,
      signal: codexCancelCtrl.signal
    }),
    err => err?.code === 'USER_CANCELLED'
  )

  // Allow child stdio mock servers to flush final interrupt/cancel log lines
  await new Promise(r => setTimeout(r, 40))

  // Verify single warm PID for Codex and ACP across all turns!
  const codexLogs = fs.readFileSync(codexMock.logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(new Set(codexLogs.map(x => x.pid)).size, 1, 'Codex must reuse ONE warm daemon PID')
  assert.equal(codexLogs.filter(x => x.method === 'initialize').length, 1)
  assert.ok(codexLogs.some(x => x.method === 'turn/interrupt'))

  const acpLogs = fs.readFileSync(acpMock.logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(new Set(acpLogs.map(x => x.pid)).size, 1, 'ACP must reuse ONE warm daemon PID')
  assert.equal(acpLogs.filter(x => x.method === 'initialize').length, 1)
  assert.ok(acpLogs.some(x => x.method === 'session/cancel'))
  assert.ok(acpLogs.some(x => x.method === 'session/set_model' && x.params?.modelId === 'claude-sonnet-5-5-high'))

  // 6. Verify GET /jarvis/v1/agents/status HTTP route
  const handleRoute = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async () => ({})
  })
  const headers = {}
  const statusRes = await handleRoute(
    {method: 'GET', headers: {}},
    {setHeader: (k, v) => { headers[k] = v }},
    new URL('http://127.0.0.1/jarvis/v1/agents/status?refresh=1')
  )
  assert.notEqual(statusRes, JARVIS_NOT_HANDLED)
  assert.equal(statusRes.contract_version, '1.0')
  assert.equal(statusRes.channels.codex.ready, true)
  assert.equal(statusRes.channels.gemini.ready, true)
  assert.equal(statusRes.channels.claude.ready, true)
  assert.equal(geminiSteps.length, 0)
})

test('runJarvisAgentChatTurn fails over from unavailable native bridge to direct Magpie HTTP SSE without ever spawning agy -p', async t => {
  const seenModels = []
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      seenModels.push(payload.model)
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"HTTP 直连兜底回复"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })

  const gwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-gw-cfg-'))
  t.after(() => fs.rmSync(gwDir, {recursive: true, force: true}))
  fs.writeFileSync(path.join(gwDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${mockMagpie.address().port}`}))

  const revoked = []
  const fakeDispatcher = {
    source: {directory: gwDir},
    recommend: () => ({
      candidates: [{kind: 'agy', provider: 'antigravity', model: 'gemini-4-neon-high'}]
    }),
    gateway: {
      issue: async () => ({id: 'k-failover-1', key: 'sk-failover-1'}),
      revoke: async id => revoked.push(id)
    }
  }
  const failingManager = {
    runTurn: async () => { throw new Error('ACP 暂未启动') }
  }

  const out = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-fo-1', original_prompt: '测试无 CLI 兜底', routing_decision: {target_executor: 'gemini', manual_override: true}},
    targetAgent: 'gemini',
    capabilityId: 'agent.qa.answer',
    hubDispatcher: fakeDispatcher,
    agentSessionManager: failingManager
  })
  assert.equal(out.summary_markdown, 'HTTP 直连兜底回复')
  assert.equal(seenModels[0], 'antigravity/gemini-4-neon', 'must fail over to Magpie HTTP SSE instead of agy -p CLI')
  assert.deepEqual(revoked, ['k-failover-1'])
})
