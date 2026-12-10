import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  JARVIS_NOT_HANDLED,
  createJarvisRouter,
  createJarvisRuntime
} from '../src/jarvis/index.mjs'
import {
  buildConversationMessages,
  parseOpenAISseLine,
  parseResponsesSseLine,
  runJarvisAgentChatTurn
} from '../src/jarvis/agent-chat-runner.mjs'
import {createWsFrameParser} from '../src/ws-v2.mjs'

function makeEnv(t, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-chat-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'jarvis-chat-epoch',
    signingSecret: 'jarvis-chat-test-signing-secret-2026',
    ...opts
  })
  t.after(() => {
    try { runtime.ws.closeForRestart() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, db, runtime}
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
        resolve({socket, frames})
      } else {
        parser.push(chunk)
      }
    })
    socket.on('error', reject)
  })
}

test('SSE parsers handle OpenAI Chat Completions & Responses API lines cleanly', () => {
  const c1 = parseOpenAISseLine('data: {"choices":[{"delta":{"content":"你好"}}]}')
  assert.equal(c1.textDelta, '你好')
  const c2 = parseOpenAISseLine('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}')
  assert.deepEqual(c2.usage, {input_tokens: 12, output_tokens: 8})
  assert.equal(parseOpenAISseLine('data: [DONE]').done, true)

  const r1 = parseResponsesSseLine('data: {"type":"response.output_text.delta","delta":"世界"}')
  assert.equal(r1.textDelta, '世界')
  const r2 = parseResponsesSseLine('data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"你好世界"}]}],"usage":{"input_tokens":15,"output_tokens":9}}}')
  assert.equal(r2.done, true)
  assert.equal(r2.finalText, '你好世界')
  assert.deepEqual(r2.usage, {input_tokens: 15, output_tokens: 9})
})

test('runJarvisAgentChatTurn streams real reply via Magpie, revokes key in finally, and falls back to /v1/responses', async t => {
  const requests = []
  let mode = 'chat_sse'
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push({url: req.url, auth: req.headers.authorization, payload})

      if (mode === 'responses_fallback' && req.url === '/v1/chat/completions') {
        res.writeHead(404, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({error: {message: 'use /v1/responses'}}))
        return
      }
      if (mode === 'error_always') {
        res.writeHead(503, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({error: {message: 'upstream busy'}}))
        return
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, {'Content-Type': 'text/event-stream'})
        res.write('data: {"type":"response.output_text.delta","delta":"已通过 "}\n\n')
        res.write('data: {"type":"response.output_text.delta","delta":"Responses 接口回复"}\n\n')
        res.write('data: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":11}}}\n\n')
        res.end()
        return
      }
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n')
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"我是 Jarvis。"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":18,"completion_tokens":9}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      }, 15)
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })
  const gwUrl = `http://127.0.0.1:${mockMagpie.address().port}`

  const issuedKeys = []
  const revokedKeys = []
  const fakeDispatcher = {
    recommend: () => ({
      candidates: [{kind: 'free', provider: 'workbuddy', model: 'deepseek-test', token_limit: 32768}]
    }),
    gateway: {
      issue: async (runId, route) => {
        const id = `key${issuedKeys.length + 1}abcdef1234`
        issuedKeys.push({runId, id, route})
        return {id, key: `sk-mock-${id}`}
      },
      revoke: async id => {
        revokedKeys.push(id)
      }
    }
  }

  // 1. Streaming /v1/chat/completions
  const streamedChunks = []
  const out1 = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-s1', original_prompt: '自我介绍一下', routing_decision: {target_executor: 'dsh'}},
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl,
    onTransientEvent: ev => streamedChunks.push(ev)
  })
  assert.equal(out1.summary_markdown, '你好，我是 Jarvis。')
  assert.equal(out1.input_tokens, 18)
  assert.equal(out1.output_tokens, 9)
  assert.ok(streamedChunks.some(e => e.partialReply.includes('我是 Jarvis')))
  assert.deepEqual(revokedKeys, [issuedKeys[0].id])

  // 2. Fallback 404 on /v1/chat/completions -> /v1/responses
  mode = 'responses_fallback'
  const out2 = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-s2', original_prompt: '测试 Responses 降级', routing_decision: {target_executor: 'dsh'}},
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl
  })
  assert.equal(out2.summary_markdown, '已通过 Responses 接口回复')
  assert.equal(revokedKeys.length, 2)

  // 3. Even on error, key MUST be revoked in finally
  mode = 'error_always'
  await assert.rejects(
    () => runJarvisAgentChatTurn({
      task: {task_id: 'jtask-s3', original_prompt: '测试异常撤销', routing_decision: {target_executor: 'dsh'}},
      targetAgent: 'dsh',
      capabilityId: 'agent.qa.answer',
      hubDispatcher: fakeDispatcher,
      gatewayUrl: gwUrl
    }),
    /获取回复失败/
  )
  assert.equal(revokedKeys.length, 3, 'Magpie short-lived key must always be revoked in finally')

  // 4. @本地 privacy mode NEVER hits cloud fetch
  const reqCountBeforeLocal = requests.length
  const localOut = await runJarvisAgentChatTurn({
    task: {
      task_id: 'jtask-local',
      original_prompt: '@本地 总结私密日记',
      routing_decision: {target_executor: 'dsh', orchestration_mode: 'local'}
    },
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl
  })
  assert.equal(requests.length, reqCountBeforeLocal, '@本地 must never call cloud gateway')
  assert.match(localOut.summary_markdown, /本地隐私模式/)
})

test('Multi-turn conversation_id context, async_execution streaming WS frames (0 SQLite bloat), and cancel abort', async t => {
  const seenTurns = []
  const {db, runtime} = makeEnv(t, {
    agentRunner: async ({task, onTransientEvent, signal}) => {
      const {messages} = buildConversationMessages({task, jarvisLedger: runtime.jarvisLedger})
      seenTurns.push({taskId: task.task_id, messages})

      if (task.original_prompt.includes('慢速任务')) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 4000)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
          }, {once: true})
        })
      }

      onTransientEvent?.({taskId: task.task_id, partialReply: '第一段流式内容…', stepText: '正在生成回复…'})
      await new Promise(r => setTimeout(r, 35))
      onTransientEvent?.({taskId: task.task_id, partialReply: '第一段流式内容…完整答案！', stepText: '正在生成回复…'})
      await new Promise(r => setTimeout(r, 20))
      return {
        summary_markdown: `回复：${task.original_prompt} -> 完整答案！`,
        output_markdown: `回复：${task.original_prompt} -> 完整答案！`,
        input_tokens: 24,
        output_tokens: 18
      }
    }
  })

  const token = 'chat-stream-token'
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

  const wsConn = await connectJarvisWs(port, '/jarvis/v1/events?since=0&epoch=jarvis-chat-epoch', {
    Authorization: `Bearer ${token}`
  })
  t.after(() => wsConn.socket.destroy())

  const convId = 'conv-multi-turn-1'
  const res1 = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      prompt: '什么是防抖？',
      source_surface: 'mac',
      conversation_id: convId,
      async_execution: true
    })
  })
  const json1 = await res1.json()
  assert.equal(res1.status, 200)
  assert.equal(json1.task.status, 'running', 'async_execution must return immediately in running state')
  assert.equal(json1.task.external_conversation_id, convId)

  // Wait for streaming frames + completion over WS
  const waitUntil = async pred => {
    for (let i = 0; i < 60; i++) {
      if (pred()) return true
      await new Promise(r => setTimeout(r, 25))
    }
    return false
  }
  const finished1 = await waitUntil(() =>
    wsConn.frames.some(f => f.event_type === 'task.completed' && f.task_id === json1.task.task_id)
  )
  assert.equal(finished1, true, 'must receive task.completed via WS')

  const transientFrames = wsConn.frames.filter(f => f.task_id === json1.task.task_id && f.payload?.streaming === true)
  assert.ok(transientFrames.length >= 2, 'must receive live transient partial_reply frames')
  assert.ok(transientFrames.some(f => f.payload.partial_reply.includes('完整答案')))

  // Verify transient frames did NOT write to jarvis_events SQLite table
  const dbRows = db.prepare('SELECT event_type, payload_json FROM jarvis_events WHERE task_id = ?').all(json1.task.task_id)
  assert.equal(dbRows.some(r => r.payload_json.includes('partial_reply')), false, 'transient chunks must never bloat SQLite')

  // Turn 2 in same conversation_id -> must carry Turn 1 Q&A in messages!
  const res2 = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      prompt: '再举一个 JS 例子',
      source_surface: 'mac',
      conversation_id: convId,
      async_execution: false
    })
  })
  const json2 = await res2.json()
  assert.equal(json2.task.status, 'completed')
  assert.equal(seenTurns.length, 2)
  const turn2Msgs = seenTurns[1].messages
  assert.equal(turn2Msgs[1].role, 'user')
  assert.equal(turn2Msgs[1].content, '什么是防抖？')
  assert.equal(turn2Msgs[2].role, 'assistant')
  assert.match(turn2Msgs[2].content, /完整答案/)
  assert.equal(turn2Msgs[3].role, 'user')
  assert.equal(turn2Msgs[3].content, '再举一个 JS 例子')

  // Turn 3: async cancel immediately aborts in-flight runner
  const res3 = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      prompt: '执行一个慢速任务',
      source_surface: 'mac',
      conversation_id: convId,
      async_execution: true
    })
  })
  const json3 = await res3.json()
  assert.equal(json3.task.status, 'running')
  const cancelRes = await fetch(`http://127.0.0.1:${port}/jarvis/v1/tasks/${json3.task.task_id}/cancel`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({reason: '用户点击停止'})
  })
  const cancelJson = await cancelRes.json()
  assert.equal(cancelJson.task.status, 'cancelled')
})
