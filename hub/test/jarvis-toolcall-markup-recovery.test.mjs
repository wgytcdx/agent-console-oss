import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {
  buildConversationMessages,
  extractTextEmbeddedToolCalls,
  runJarvisAgentChatTurn,
  sanitizeStreamingToolMarkup
} from '../src/jarvis/agent-chat-runner.mjs'
import {
  classifyButlerDispatchIntent,
  detectSemanticFailure
} from '../src/jarvis/harness-dispatcher.mjs'

test('JBUG-43A: photo lookup intent covers "给我发一张 XXX 的照片" and detects leaked <tool_call>/<｜DSML｜> markup', () => {
  const intent1 = classifyButlerDispatchIntent('给我发一张 示例人物的照片')
  assert.equal(intent1.dispatch_mode, 'mature_harness')
  assert.equal(intent1.intent_kind, 'photo_search')
  assert.equal(intent1.primary_harness, 'butler-core')
  assert.equal(intent1.relay_chain[0], 'butler-core')
  assert.equal(intent1.requires_tools, true)
  assert.equal(intent1.act_first, true)

  const intent2 = classifyButlerDispatchIntent('来几张风景高清壁纸')
  assert.equal(intent2.intent_kind, 'photo_search')
  assert.equal(intent2.requires_tools, true)

  const trivial = classifyButlerDispatchIntent('解释一下什么是 TCP 三次握手')
  assert.equal(trivial.dispatch_mode, 'direct_magpie_trivial_qa')

  const leak1 = detectSemanticFailure('<tool_call>\n{"name":"web_image_search","arguments":{"query":"cat"}}\n</tool_call>')
  assert.equal(leak1.failed, true)
  assert.equal(leak1.code, 'RAW_TOOL_CALL_MARKUP_LEAKED')

  const leak2 = detectSemanticFailure('<｜DSML｜ calls>\n<｜DSML｜ invoke name="web_image_search">\n</｜DSML｜ invoke>\n</｜DSML｜ calls>')
  assert.equal(leak2.failed, true)
  assert.equal(leak2.code, 'RAW_TOOL_CALL_MARKUP_LEAKED')
})

test('JBUG-43B: extractTextEmbeddedToolCalls recovers Hermes XML, DeepSeek DSML, and V3 tags while enforcing allowedToolNames', () => {
  const allowed = new Set(['web_image_search', 'web_search'])

  const hermes = extractTextEmbeddedToolCalls(
    '马上为您搜索。\n\n<tool_call>\n{"name": "web_image_search", "arguments": {"query": "富士山 樱花", "count": 4}}\n</tool_call>',
    allowed
  )
  assert.equal(hermes.hadToolMarkup, true)
  assert.equal(hermes.toolCalls.length, 1)
  assert.equal(hermes.toolCalls[0].function.name, 'web_image_search')
  assert.deepEqual(JSON.parse(hermes.toolCalls[0].function.arguments), {query: '富士山 樱花', count: 4})
  assert.equal(hermes.cleanedText, '马上为您搜索。')

  const dsml = extractTextEmbeddedToolCalls(
    '<｜DSML｜ calls>\n<｜DSML｜ invoke name="web_image_search">\n<｜DSML｜ parameter name="query" string="true">樱花风景</｜DSML｜ parameter>\n<｜DSML｜ parameter name="count" string="false">6</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
    allowed
  )
  assert.equal(dsml.hadToolMarkup, true)
  assert.equal(dsml.toolCalls.length, 1)
  assert.equal(dsml.toolCalls[0].function.name, 'web_image_search')
  assert.deepEqual(JSON.parse(dsml.toolCalls[0].function.arguments), {query: '樱花风景', count: 6})
  assert.equal(dsml.cleanedText, '')

  const dsV3 = extractTextEmbeddedToolCalls(
    '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>web_search\n```json\n{"query":"宁波天气"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
    allowed
  )
  assert.equal(dsV3.toolCalls.length, 1)
  assert.equal(dsV3.toolCalls[0].function.name, 'web_search')
  assert.deepEqual(JSON.parse(dsV3.toolCalls[0].function.arguments), {query: '宁波天气'})

  // Security check: disallowed tool name (e.g. Tier-3 blocked tool) MUST be dropped
  const blocked = extractTextEmbeddedToolCalls(
    '<tool_call>{"name": "dangerous_shell", "arguments": {"cmd": "rm -rf /"}}</tool_call>',
    allowed
  )
  assert.equal(blocked.hadToolMarkup, true)
  assert.equal(blocked.toolCalls.length, 0)
  assert.equal(blocked.cleanedText, '')
})

test('JBUG-43C: sanitizeStreamingToolMarkup suppresses partial & full tool markup and buildConversationMessages isolates poisoned turns', () => {
  const s1 = sanitizeStreamingToolMarkup('正在为您检索<tool')
  assert.equal(s1.visibleText, '正在为您检索')
  assert.equal(s1.suppressingToolMarkup, false)

  const s2 = sanitizeStreamingToolMarkup('正在为您检索\n<tool_call>\n{"name":"web_image_search"')
  assert.equal(s2.visibleText, '正在为您检索')
  assert.equal(s2.suppressingToolMarkup, true)

  const s3 = sanitizeStreamingToolMarkup('<｜DSML｜ calls><｜DSML｜ invoke name="web_image_search">')
  assert.equal(s3.visibleText, '')
  assert.equal(s3.suppressingToolMarkup, true)

  const built = buildConversationMessages({
    task: {task_id: 'jtask-cur', external_conversation_id: 'conv-1', original_prompt: '结果呢'},
    jarvisLedger: {
      listCompletedConversationHistory() {
        return [
          {
            task_id: 'jtask-prev-1',
            original_prompt: '给我发一张风景照片',
            summary_markdown: '<tool_call>\n{"name":"web_image_search","arguments":{"query":"风景"}}\n</tool_call>'
          }
        ]
      }
    }
  })
  const prevAssistant = built.messages.find(m => m.role === 'assistant')
  assert.ok(prevAssistant, 'prior assistant turn should be preserved as isolated placeholder')
  assert.ok(!prevAssistant.content.includes('<tool_call>'), 'must NEVER feed raw <tool_call> history back to model')
})

test('JBUG-43D: ReAct recovers text-embedded DSML & Hermes tool calls mid-loop without streaming raw XML to user', async t => {
  let reqCount = 0
  const capturedReqs = []
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      reqCount += 1
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      capturedReqs.push(body)
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      if (reqCount === 1) {
        // Simulate SiliconFlow DeepSeek V4.1 Flash outputting DSML inside delta.content instead of delta.tool_calls
        res.write('data: {"choices":[{"delta":{"content":"<｜DSML｜ calls>\\n<｜DSML｜ invoke name=\\"web_image_search\\">\\n"}}]}\n\n')
        res.write('data: {"choices":[{"delta":{"content":"<｜DSML｜ parameter name=\\"query\\" string=\\"true\\">京都樱花</｜DSML｜ parameter>\\n</｜DSML｜ invoke>\\n</｜DSML｜ calls>"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      } else {
        res.write('data: {"choices":[{"delta":{"content":"已为您找到京都樱花实拍照片：\\n\\n![京都樱花](https://cdn.example.com/kyoto-sakura.jpg)"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      }
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => {
    mockMagpie.closeAllConnections?.()
    mockMagpie.close()
  })

  const streamedDeltas = []
  const executedTools = []
  const fakeCoreTools = {
    getAvailableTools() {
      return [
        {
          type: 'function',
          function: {
            name: 'web_image_search',
            description: 'Search verified web photos',
            parameters: {type: 'object', properties: {query: {type: 'string'}, count: {type: 'number'}}, required: ['query']}
          }
        }
      ]
    },
    async executeToolCall(fnName, fnArgs) {
      executedTools.push({fnName, fnArgs: JSON.parse(fnArgs)})
      return {
        tool_output_text: JSON.stringify({
          ok: true,
          items: [{title: '京都樱花', image_url: 'https://cdn.example.com/kyoto-sakura.jpg'}]
        })
      }
    }
  }

  const out = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-dsml-1', original_prompt: '给我发一张 京都樱花的照片'},
    targetAgent: 'dsh',
    coreTools: fakeCoreTools,
    gatewayUrl: `http://127.0.0.1:${mockMagpie.address().port}`,
    onTransientEvent: ev => {
      if (ev.delta) streamedDeltas.push(ev.delta)
      if (ev.partialReply) streamedDeltas.push(ev.partialReply)
    }
  })

  assert.equal(executedTools.length, 1, 'DSML text tool call must execute web_image_search')
  assert.equal(executedTools[0].fnName, 'web_image_search')
  assert.equal(executedTools[0].fnArgs.query, '京都樱花')
  assert.equal(out.tool_calls_count, 1)
  assert.equal(out.react_rounds, 2)
  assert.ok(out.summary_markdown.includes('![京都樱花](https://cdn.example.com/kyoto-sakura.jpg)'))
  assert.ok(!out.summary_markdown.includes('DSML') && !out.summary_markdown.includes('tool_call'))
  assert.equal(
    streamedDeltas.some(d => d.includes('DSML') || d.includes('tool_call')),
    false,
    'Live streamed deltas must NEVER leak raw DSML/tool_call markup'
  )
  // Round 2 request must contain clean structured tool_calls + role=tool message
  const round2Msgs = capturedReqs[1].messages
  assert.ok(round2Msgs.some(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls[0].function.name === 'web_image_search'))
  assert.ok(round2Msgs.some(m => m.role === 'tool' && m.content.includes('kyoto-sakura.jpg')))
})

test('JBUG-43E: Bare trivial_qa lane leaking <tool_call> automatically relays to butler-react-fallback with tools enabled', async t => {
  let reqCount = 0
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      reqCount += 1
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      if (!body.tools) {
        // Turn classified as trivial_qa ("结果呢") -> bare model without tools emits raw <tool_call>
        res.write('data: {"choices":[{"delta":{"content":"<tool_call>\\n{\\"name\\":\\"web_image_search\\",\\"arguments\\":{\\"query\\":\\"富士山\\"}}\\n</tool_call>"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      } else if (reqCount === 2) {
        // Fallback lane HAS tools -> emits Hermes <tool_call> which ReAct executes!
        res.write('data: {"choices":[{"delta":{"content":"<tool_call>\\n{\\"name\\":\\"web_image_search\\",\\"arguments\\":{\\"query\\":\\"富士山\\"}}\\n</tool_call>"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      } else {
        res.write('data: {"choices":[{"delta":{"content":"这是刚才为您查到的富士山高清照片：\\n\\n![富士山](https://cdn.example.com/fuji.jpg)"}}]}\n\n')
        res.end('data: [DONE]\n\n')
      }
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => {
    mockMagpie.closeAllConnections?.()
    mockMagpie.close()
  })

  const fakeCoreTools = {
    getAvailableTools() {
      return [{type: 'function', function: {name: 'web_image_search', description: 'Search photos', parameters: {type: 'object', properties: {query: {type: 'string'}}}}}]
    },
    async executeToolCall(fnName, fnArgs) {
      return {tool_output_text: JSON.stringify({ok: true, items: [{title: '富士山', image_url: 'https://cdn.example.com/fuji.jpg'}]})}
    }
  }

  const out = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-bare-rescue', original_prompt: '结果呢'},
    targetAgent: 'dsh',
    coreTools: fakeCoreTools,
    gatewayUrl: `http://127.0.0.1:${mockMagpie.address().port}`
  })

  assert.ok(out.summary_markdown.includes('![富士山](https://cdn.example.com/fuji.jpg)'))
  assert.ok(!out.summary_markdown.includes('<tool_call>'))
  assert.equal(out.tool_calls_count, 1)
  assert.equal(out.relay_trace?.triggered, true)
})

test('JBUG-44: Standalone /jarvis page files exist, enforce zero inline scripts/styles (strict CSP), and server.mjs registers /jarvis routes', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const {fileURLToPath} = await import('node:url')
  const hubDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const html = fs.readFileSync(path.join(hubDir, 'src/dashboard/jarvis.html'), 'utf8')
  const css = fs.readFileSync(path.join(hubDir, 'src/dashboard/jarvis-standalone.css'), 'utf8')
  const srv = fs.readFileSync(path.join(hubDir, 'src/server.mjs'), 'utf8')

  assert.ok(html.includes('data-jarvis-standalone="1"'), 'jarvis.html must declare standalone marker')
  assert.ok(html.includes('href="/jarvis-standalone.css"'), 'jarvis.html must load jarvis-standalone.css')
  assert.ok(html.includes('src="/jarvis-m1.js"'), 'jarvis.html must load jarvis-m1.js')
  assert.ok(!/<style\b/i.test(html), 'jarvis.html must have 0 inline <style> blocks for strict CSP')
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'jarvis.html must have 0 inline <script> blocks for strict CSP')
  assert.ok(css.includes('html[data-jarvis-standalone="1"][data-mode="light"]'), 'jarvis-standalone.css must support dark & light themes')
  assert.ok(srv.includes("'/jarvis':['jarvis.html'"), 'server.mjs must serve /jarvis standalone route')
  assert.ok(srv.includes("'/jarvis-standalone.css':['jarvis-standalone.css'"), 'server.mjs must serve /jarvis-standalone.css')
})

