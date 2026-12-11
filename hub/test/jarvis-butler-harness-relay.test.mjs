import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {
  ClaudeCodeCliBridge,
  CodexExecCliBridge,
  DshHeadlessCliBridge,
  JarvisNativeAgentSessionManager,
  OpenCodeCliBridge,
  buildNativeTurnPayload
} from '../src/jarvis/native-agent-bridges.mjs'
import {
  HARNESS_CATALOG,
  HarnessDispatcher,
  ROUND11_MERGE_AND_BACKLOG_HOLD,
  TaskRelayController,
  assertRound11HoldGuard,
  classifyButlerDispatchIntent,
  detectSemanticFailure,
  wrapSubordinateOutputAsButler
} from '../src/jarvis/harness-dispatcher.mjs'
import {
  JarvisCoreTools,
  JarvisLedger,
  JarvisRouter,
  validateAgainstJarvisSchema,
  validateJarvisTaskInvariants
} from '../src/jarvis/index.mjs'
import {buildConversationMessages, runJarvisAgentChatTurn} from '../src/jarvis/agent-chat-runner.mjs'

function makeTempDir(t, prefix = 'jarvis-harness-relay-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true}) } catch {}
  })
  return dir
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('1) 2026-12-10 Positioning: Bare Magpie restricted to trivial Q&A / explicit model lock; real work routes to mature Harnesses', async t => {
  // A. Trivial conversational Q&A & pure SVG -> direct_magpie_trivial_qa (0 tools, 0 heavy harness)
  const qa1 = classifyButlerDispatchIntent('你好')
  assert.equal(qa1.dispatch_mode, 'direct_magpie_trivial_qa')
  assert.equal(qa1.requires_harness, false)
  assert.equal(qa1.requires_tools, false)

  const qa2 = classifyButlerDispatchIntent('解释一下什么是 TCP 三次握手')
  assert.equal(qa2.dispatch_mode, 'direct_magpie_trivial_qa')
  assert.equal(qa2.requires_harness, false)

  const svgIntent = classifyButlerDispatchIntent('画一张鹈鹕骑单车的纯svg')
  assert.equal(svgIntent.dispatch_mode, 'direct_magpie_trivial_qa')
  assert.equal(svgIntent.intent_kind, 'visual_artifact')

  // B. Explicit user-selected bare Magpie model -> direct_magpie_explicit
  const explicitMagpie = classifyButlerDispatchIntent('帮我写一段架构对比分析', {
    preferredModel: 'workbuddy/glm-5.3',
    strictPreferredModel: true
  })
  assert.equal(explicitMagpie.dispatch_mode, 'direct_magpie_explicit')
  assert.equal(explicitMagpie.primary_harness, 'magpie-direct')

  // C. Real work -> mature_harness with act_first=true!
  const weather = classifyButlerDispatchIntent('宁波天气')
  assert.equal(weather.dispatch_mode, 'mature_harness')
  assert.equal(weather.intent_kind, 'live_info')
  assert.equal(weather.act_first, true)
  assert.equal(weather.primary_harness, 'dsh')

  const fileSearch = classifyButlerDispatchIntent('帮我找一下桌面上关于季度复盘的 PDF 文件')
  assert.equal(fileSearch.dispatch_mode, 'mature_harness')
  assert.equal(fileSearch.intent_kind, 'butler_local')
  assert.equal(fileSearch.act_first, true)
  assert.equal(fileSearch.primary_harness, 'dsh')

  const coding = classifyButlerDispatchIntent('帮我排查 router.mjs 的编译报错并补齐单测修 bug')
  assert.equal(coding.dispatch_mode, 'mature_harness')
  assert.equal(coding.intent_kind, 'coding')
  assert.equal(coding.primary_harness, 'codex')
  assert.deepEqual(coding.relay_chain.slice(0, 4), ['codex', 'agy', 'opencode', 'claude'])

  // D. Router supports @opencode, @agy, @agent-console, @codex, @dsh, @claude
  const router = new JarvisRouter()
  const routedOpenCode = await router.route({prompt: '@opencode 帮我重构这个脚本函数'})
  assert.equal(routedOpenCode.ok, true)
  assert.equal(routedOpenCode.routing_decision.target_executor, 'opencode')
  assert.equal(routedOpenCode.routing_decision.task_type, 'coding')

  const routedAgy = await router.route({prompt: '@agy 分析当前仓库的模块依赖'})
  assert.equal(routedAgy.ok, true)
  assert.equal(routedAgy.routing_decision.target_executor, 'agy')

  // E. Verify trivial Q&A sends tools: undefined to Magpie and invokes 0 native bridges
  const capturedBodies = []
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      res.write('data: {"choices":[{"delta":{"content":"TCP 三次握手用于建立可靠连接。"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => {
    mockMagpie.closeAllConnections?.()
    mockMagpie.close()
  })

  const rootDir = makeTempDir(t, 'jarvis-pos-1-')
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })
  const coreTools = new JarvisCoreTools({homeDir: rootDir})
  let nativeCalls = 0

  const trivialOut = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-triv-1', original_prompt: '解释一下什么是 TCP 三次握手'},
    targetAgent: 'dsh',
    coreTools,
    agentSessionManager: {
      runTurn: async () => {
        nativeCalls += 1
        return {summary_markdown: 'should not run'}
      }
    },
    gatewayUrl: `http://127.0.0.1:${mockMagpie.address().port}`
  })

  assert.equal(nativeCalls, 0, 'Trivial Q&A must NOT spawn heavy Harness')
  assert.equal(trivialOut.dispatch_mode, 'direct_magpie_trivial_qa')
  assert.equal(trivialOut.harness_id, 'magpie-direct')
  assert.equal(capturedBodies[0].tools, undefined, 'Trivial Q&A bare Magpie call must omit tools payload')
})

test('2) Mature CLI Harnesses (DSH Headless + H-46 wrapper, Codex Exec, OpenCode + SIGKILL guard, Claude Code) & 0-zombie process-group cleanup', async t => {
  const dir = makeTempDir(t, 'jarvis-cli-bridges-')
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })
  const ledger = new JarvisLedger(db, {rootDir: dir, epoch: 'cli-test-epoch'})
  t.after(() => ledger.close())

  // 2A. DSH Headless JS + #!/bin/sh wrapper (H-46 regression test!)
  const dshJsPath = path.join(dir, 'mock-dsh-bin.mjs')
  fs.writeFileSync(dshJsPath, `#!/usr/bin/env node
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const stdinPrompt = Buffer.concat(chunks).toString('utf8').trim()
const args = process.argv.slice(2)
const sidIdx = args.indexOf('--session-id')
const passedSid = sidIdx >= 0 ? args[sidIdx + 1] : null
if (passedSid === 'stale-session-999') {
  process.stdout.write(JSON.stringify({type: 'error', message: 'session "stale-session-999" does not exist; omit --session-id'}) + '\\n')
  process.exit(1)
}
const sid = passedSid || 'dsh-hl-sess-1'
process.stderr.write('(node:99999) ExperimentalWarning: SQLite is an experimental feature\\n')
process.stdout.write(JSON.stringify({type: 'session', sessionId: sid, cwd: process.cwd()}) + '\\n')
process.stdout.write(JSON.stringify({type: 'thinking', text: '正在检索'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'tool_call', callId: 'tc1', tool: 'web_search', input: {q: stdinPrompt}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'tool_result', callId: 'tc1', status: 'completed', result: 'ok'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'text', text: '我是 DeepSeek Harness CLI。宁波今日晴，15°C–22°C。'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'status', phase: 'step_end', turn: 1, step: 1, usage: {inputTokens: 88, outputTokens: 34, cacheReadTokens: 60}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'final', text: '我是 DeepSeek Harness CLI。宁波今日晴，15°C–22°C（会话 ' + sid + '）。'}) + '\\n')
`, {mode: 0o755})

  const dshWrapperPath = path.join(dir, 'dsh')
  fs.writeFileSync(dshWrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${dshJsPath}" "$@"\n`, {mode: 0o755})

  // Seed a stale session to verify automatic recovery!
  ledger.upsertAgentSession({
    conversationId: 'conv-dsh-hl',
    targetAgent: 'dsh-headless',
    protocol: 'dsh-headless-json-v1',
    nativeSessionId: 'stale-session-999',
    modelId: 'deepseek-harness-headless',
    cwd: dir
  })

  const dshHeadless = new DshHeadlessCliBridge({executable: dshWrapperPath, homeDir: dir})
  t.after(() => dshHeadless.close())
  const dshSteps = []
  const dshOut = await dshHeadless.runTurn({
    conversationId: 'conv-dsh-hl',
    task: {task_id: 'jtask-dsh-hl-1', original_prompt: '查一下宁波天气'},
    cwd: dir,
    jarvisLedger: ledger,
    onDelta: (_txt, meta) => { if (meta?.stepText) dshSteps.push(meta.stepText) }
  })
  assert.equal(dshOut.sessionId, 'dsh-hl-sess-1')
  assert.equal(dshOut.usage.input_tokens, 88)
  assert.equal(dshOut.usage.cached_input_tokens, 60)
  assert.ok(dshSteps.some(s => s.includes('web_search')))
  const butlerCleaned = wrapSubordinateOutputAsButler(dshOut.text)
  assert.doesNotMatch(butlerCleaned, /我是 DeepSeek Harness/, 'Chief Butler wrapper must strip subordinate self-intro')
  assert.match(butlerCleaned, /宁波今日晴/)

  // 2B. CodexExecCliBridge (JSONL streaming via stdin)
  const codexMockPath = path.join(dir, 'mock-codex-exec.mjs')
  fs.writeFileSync(codexMockPath, `#!/usr/bin/env node
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const prompt = Buffer.concat(chunks).toString('utf8').trim()
process.stdout.write(JSON.stringify({type: 'thread.started', thread_id: 'codex-exec-th-1'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'item.started', item: {type: 'command_execution'}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: '[结果] 已完成代码修复与单测校验：' + prompt.slice(0, 20)}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 120, output_tokens: 45}}) + '\\n')
`, {mode: 0o755})

  const codexExec = new CodexExecCliBridge({executable: codexMockPath, homeDir: dir})
  t.after(() => codexExec.close())
  const codexOut = await codexExec.runTurn({
    conversationId: 'conv-codex-exec',
    task: {task_id: 'jtask-cx-1', original_prompt: '修复 router.mjs 边界条件'},
    cwd: dir,
    jarvisLedger: ledger
  })
  assert.equal(codexOut.sessionId, 'codex-exec-th-1')
  assert.match(codexOut.text, /已完成代码修复与单测校验/)
  assert.equal(codexOut.usage.input_tokens, 120)

  // 2C. OpenCodeCliBridge: both healthy JSON stream AND SIGKILL crash detection
  const opencodeHealthyPath = path.join(dir, 'mock-opencode-ok.mjs')
  fs.writeFileSync(opencodeHealthyPath, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type: 'step_start', sessionID: 'oc-sess-1'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'tool_use', part: {tool: 'edit_file'}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'text', sessionID: 'oc-sess-1', part: {text: 'OpenCode 已完成重构补丁。'}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'step_finish', part: {tokens: {input: 64, output: 28}}}) + '\\n')
`, {mode: 0o755})

  const ocOk = new OpenCodeCliBridge({executable: opencodeHealthyPath, homeDir: dir})
  t.after(() => ocOk.close())
  const ocRes = await ocOk.runTurn({
    conversationId: 'conv-oc-1',
    task: {task_id: 'jtask-oc-1', original_prompt: '重构工具函数'},
    cwd: dir,
    jarvisLedger: ledger
  })
  assert.equal(ocRes.sessionId, 'oc-sess-1')
  assert.equal(ocRes.text, 'OpenCode 已完成重构补丁。')

  const opencodeSigkillPath = path.join(dir, 'mock-opencode-sigkill.mjs')
  fs.writeFileSync(opencodeSigkillPath, `#!/usr/bin/env node\nprocess.kill(process.pid, 'SIGKILL')\n`, {mode: 0o755})
  const ocKilled = new OpenCodeCliBridge({executable: opencodeSigkillPath, homeDir: dir})
  t.after(() => ocKilled.close())
  await assert.rejects(
    () => ocKilled.runTurn({
      conversationId: 'conv-oc-kill',
      task: {task_id: 'jtask-oc-kill', original_prompt: '测试进程异常终止'},
      cwd: dir
    }),
    err => err?.code === 'HARNESS_PROCESS_KILLED' && err?.signal === 'SIGKILL'
  )
  const ocStatusAfterKill = await ocKilled.probeStatus()
  assert.equal(ocStatusAfterKill.ready, false)
  assert.equal(ocStatusAfterKill.degraded, true)

  // 2D. ClaudeCodeCliBridge (stream-json, zero permission-bypass flags)
  const claudeMockPath = path.join(dir, 'mock-claude.mjs')
  const forbiddenBypassPart = ['dangerously', 'skip-permissions'].join('-')
  fs.writeFileSync(claudeMockPath, `#!/usr/bin/env node
const argv = process.argv.slice(2)
if (argv.some(a => a.includes(${JSON.stringify(forbiddenBypassPart)}))) {
  process.stderr.write('FORBIDDEN_FLAG_DETECTED\\n')
  process.exit(99)
}
process.stdout.write(JSON.stringify({type: 'system', subtype: 'init', session_id: 'claude-sess-77', model: 'claude-sonnet-5-5'}) + '\\n')
process.stdout.write(JSON.stringify({type: 'assistant', message: {content: [{type: 'tool_use', name: 'Read'}, {type: 'text', text: 'Claude 审阅通过，共 0 项阻塞缺陷。'}]}}) + '\\n')
process.stdout.write(JSON.stringify({type: 'result', subtype: 'success', is_error: false, session_id: 'claude-sess-77', result: 'Claude 审阅通过，共 0 项阻塞缺陷。', usage: {input_tokens: 95, output_tokens: 22, cache_read_input_tokens: 40}}) + '\\n')
`, {mode: 0o755})

  const claudeBridge = new ClaudeCodeCliBridge({executable: claudeMockPath, homeDir: dir})
  t.after(() => claudeBridge.close())
  const claudeRes = await claudeBridge.runTurn({
    conversationId: 'conv-claude-1',
    task: {task_id: 'jtask-cl-1', original_prompt: '审阅变更'},
    cwd: dir,
    jarvisLedger: ledger
  })
  assert.equal(claudeRes.sessionId, 'claude-sess-77')
  assert.equal(claudeRes.text, 'Claude 审阅通过，共 0 项阻塞缺陷。')

  // 2E. Strict Zero-Zombie Child + Grandchild Process Group Cleanup on Timeout!
  const grandchildPidFile = path.join(dir, 'grandchild.pid')
  const hangingCliPath = path.join(dir, 'mock-hanging-cli.mjs')
  fs.writeFileSync(hangingCliPath, `#!/usr/bin/env node
import {spawn} from 'node:child_process'
import fs from 'node:fs'
const sub = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'})
fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(sub.pid))
setInterval(() => {}, 1000)
`, {mode: 0o755})

  const hangingBridge = new ClaudeCodeCliBridge({
    executable: hangingCliPath,
    homeDir: dir,
    turnTimeoutMs: 180,
    idleTimeoutMs: 150
  })
  await assert.rejects(
    () => hangingBridge.runTurn({
      conversationId: 'conv-hang-1',
      task: {task_id: 'jtask-hang-1', original_prompt: '超时回收测试'},
      cwd: dir
    }),
    err => err?.code === 'HARNESS_EXEC_TIMEOUT'
  )
  await new Promise(r => setTimeout(r, 140))
  const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim())
  assert.ok(grandchildPid > 0)
  assert.equal(isPidAlive(grandchildPid), false, 'Process-group SIGKILL must reap grandchild process leaving 0 zombies')
})

test('3) Tool Discipline ("先动手再说话"): "宁波天气" acts on Turn 1 and auto-relays past URL-begging or live-info refusal', async t => {
  const dir = makeTempDir(t, 'jarvis-act-first-')

  // Mock Magpie model that lazily refuses / asks the user for a URL instead of calling web_search!
  const reluctantMagpie = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      res.write('data: {"choices":[{"delta":{"content":"抱歉，我目前无法联网查询实时天气，请您提供具体的天气网站 URL 链接。"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  reluctantMagpie.listen(0, '127.0.0.1')
  await once(reluctantMagpie, 'listening')
  t.after(() => {
    reluctantMagpie.closeAllConnections?.()
    reluctantMagpie.close()
  })

  // Deterministic offline fetchImpl for coreTools web_search so test runs with 0 external network!
  const mockWebFetch = async (url, init) => {
    const u = String(url)
    if (u.startsWith(`http://127.0.0.1:${reluctantMagpie.address().port}`)) {
      return fetch(url, init)
    }
    if (u.includes('wikipedia.org')) {
      return new Response(JSON.stringify({query: {search: []}}), {
        status: 200,
        headers: {'content-type': 'application/json; charset=utf-8'}
      })
    }
    const html = [
      '<html><body><ul>',
      '<li class="res-list"><h3><a href="https://weather.example.com/ningbo" data-mdurl="https://weather.example.com/ningbo">浙江宁波今日天气预报</a></h3>',
      '<p>宁波今日晴转多云，气温 14°C ~ 21°C，东风 2 级，空气质量优。</p></li>',
      '</ul></body></html>'
    ].join('\n')
    return new Response(html, {
      status: 200,
      headers: {'content-type': 'text/html; charset=utf-8'}
    })
  }

  const coreTools = new JarvisCoreTools({
    homeDir: dir,
    fetchImpl: mockWebFetch
  })

  const relayEvents = []
  const out = await runJarvisAgentChatTurn({
    task: {
      task_id: 'jtask-ningbo-1',
      original_prompt: '宁波天气'
    },
    targetAgent: 'dsh',
    coreTools,
    gatewayUrl: `http://127.0.0.1:${reluctantMagpie.address().port}`,
    fetchImpl: mockWebFetch,
    onRelayAttempt: ev => relayEvents.push(ev)
  })

  assert.doesNotMatch(out.summary_markdown, /请您提供|URL|无法联网/, 'Must NEVER expose URL-begging or refusal to boss')
  assert.match(out.summary_markdown, /宁波/, 'Must deliver real Ningbo weather result on Turn 1')
  assert.match(out.summary_markdown, /14°C|晴转多云/)
  assert.equal(out.relay_trace.triggered, true, 'Must record automatic failover past semantic URL-begging refusal')
  assert.equal(out.relay_trace.attempts[0].reason_code, 'ACT_FIRST_URL_BEGGING_BLOCKED')
  assert.equal(relayEvents.length, 1)
})

test('4) TaskRelayController Multi-Hop Failover ("单点失败换路，只汇报结果") & Image Refusal -> web_image_search Failover', async t => {
  const dir = makeTempDir(t, 'jarvis-multi-relay-')
  const handoffPromptsSeen = []

  const dispatcher = new HarnessDispatcher({
    homeDir: dir,
    customHarnessRunners: {
      codex: async () => {
        const err = new Error('Codex 触发 429 速率限制')
        err.httpStatus = 429
        throw err
      },
      agy: async () => {
        throw Object.assign(new Error('Antigravity 响应超时'), {code: 'HARNESS_EXEC_TIMEOUT'})
      },
      opencode: async () => {
        throw Object.assign(new Error('OpenCode 进程异常终止 (SIGKILL)'), {code: 'HARNESS_PROCESS_KILLED', signal: 'SIGKILL'})
      },
      claude: async ({prompt}) => {
        handoffPromptsSeen.push(prompt)
        return {
          text: '\x1b[32m我是 Claude Code。\x1b[0m\n[结果] 已完成 `harness-dispatcher.mjs` 故障转移加固，全量测试通过。',
          usage: {input_tokens: 140, output_tokens: 52}
        }
      }
    }
  })
  t.after(() => dispatcher.close())

  const out = await runJarvisAgentChatTurn({
    task: {
      task_id: 'jtask-relay-code-1',
      original_prompt: '帮我修复 harness-dispatcher.mjs 的超时处理 bug 并跑通单测'
    },
    targetAgent: 'codex',
    harnessDispatcher: dispatcher
  })

  assert.equal(out.harness_id, 'claude')
  assert.equal(out.relay_trace.triggered, true)
  assert.equal(out.relay_trace.initial_route, 'codex')
  assert.equal(out.relay_trace.final_route, 'claude')
  assert.equal(out.relay_trace.attempt_count, 4)
  assert.deepEqual(
    out.relay_trace.attempts.map(a => [a.harness_id, a.status]),
    [
      ['codex', 'failed'],
      ['agy', 'failed'],
      ['opencode', 'failed'],
      ['claude', 'succeeded']
    ]
  )
  // Boss sees ONLY clean final result without raw ANSI or intermediate crash stack!
  assert.doesNotMatch(out.summary_markdown, /SIGKILL|429|超时|我是 Claude Code/)
  assert.match(out.summary_markdown, /已完成 `harness-dispatcher\.mjs` 故障转移加固/)
  assert.match(handoffPromptsSeen[0], /总管家任务接力指令/, 'Compact relay handoff context must be passed to successor agent')

  // Image Relay: primary Magpie image gen refuses -> automatically fails over to web_image_search!
  const refusingImgGateway = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'})
      res.end(JSON.stringify({
        choices: [{message: {content: '抱歉，当前模型不支持直接生成图片。'}}]
      }))
    })
  })
  refusingImgGateway.listen(0, '127.0.0.1')
  await once(refusingImgGateway, 'listening')
  t.after(() => {
    refusingImgGateway.closeAllConnections?.()
    refusingImgGateway.close()
  })

  const pngMagic = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const mockImgSearchFetch = async (url, init) => {
    const u = String(url)
    if (u.startsWith(`http://127.0.0.1:${refusingImgGateway.address().port}`)) {
      return fetch(url, init)
    }
    if (u.includes('cdn.example.com/cyberpunk.png')) {
      return new Response(pngMagic, {status: 200, headers: {'content-type': 'image/png'}})
    }
    const bingHtml = `<div class="iusc" m="{&quot;murl&quot;:&quot;https://cdn.example.com/cyberpunk.png&quot;,&quot;turl&quot;:&quot;https://cdn.example.com/cyberpunk.png&quot;,&quot;t&quot;:&quot;赛博朋克夜景海报&quot;}"></div>`
    return new Response(bingHtml, {status: 200, headers: {'content-type': 'text/html; charset=utf-8'}})
  }

  const imgTools = new JarvisCoreTools({
    homeDir: dir,
    fetchImpl: mockImgSearchFetch
  })

  const imgRelayRes = await runJarvisAgentChatTurn({
    task: {
      task_id: 'jtask-img-relay-1',
      original_prompt: '@image 画一张赛博朋克城市夜景海报'
    },
    targetAgent: 'image',
    coreTools: imgTools,
    gatewayUrl: `http://127.0.0.1:${refusingImgGateway.address().port}`,
    fetchImpl: mockImgSearchFetch
  })

  assert.equal(imgRelayRes.relay_trace.triggered, true)
  assert.match(imgRelayRes.summary_markdown, /!\[.*\]\(https:\/\/cdn\.example\.com\/cyberpunk\.png\)/)
})

test('5) Turn-N Refusal/Failure Isolation: failed/refused Turn N NEVER poisons Turn N+1 default directory memory write', async t => {
  const dir = makeTempDir(t, 'jarvis-turn-isolation-')
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })
  const ledger = new JarvisLedger(db, {rootDir: dir, epoch: 'iso-epoch'})
  t.after(() => ledger.close())

  // Turn 1 recorded an old refusal message in conversation history
  const t1 = ledger.createRunningTaskFast({
    prompt: '帮我生图并存盘',
    sourceSurface: 'mac',
    externalConversationId: 'conv-iso-1',
    routingDecision: {
      task_type: 'simple_qa',
      target_executor: 'dsh',
      reason_text: 'test',
      candidates: [],
      manual_override: false,
      orchestration_mode: 'none',
      cloud_egress_disclosure: null
    },
    executorRef: {
      executor_id: 'dsh',
      executor_type: 'agent',
      model_id: 'auto/deepseek-v4.1-flash',
      node_id: 'mac-primary',
      channel: 'magpie-react'
    }
  }).task
  ledger.transitionTask(t1.task_id, {
    toStatus: 'completed',
    progressStep: 'done',
    progressPercent: 100,
    timelineSummary: 'done',
    finalResult: {
      summary_markdown: '抱歉，我目前无法直接生成图片，请提供具体的 URL 链接。',
      artifacts: [],
      comparison_matrix: null,
      reversible_snapshot_id: null
    }
  })

  // Turn 2: Boss sets default image save folder ~/Pictures/Jarvis
  const turn2Task = {
    task_id: 'jtask-iso-2',
    external_conversation_id: 'conv-iso-1',
    original_prompt: '把以后默认保存图片的目录记到 ~/Pictures/Jarvis'
  }

  const builtChat = buildConversationMessages({
    task: turn2Task,
    jarvisLedger: ledger
  })
  const historyAssistantMsg = builtChat.messages.find(m => m.role === 'assistant')
  assert.ok(historyAssistantMsg)
  assert.doesNotMatch(historyAssistantMsg.content, /无法直接生成图片|请提供具体的 URL/, 'Turn-1 refusal text MUST be scrubbed from Turn-2 context')
  assert.match(historyAssistantMsg.content, /已隔离/)

  const builtNative = buildNativeTurnPayload({
    task: turn2Task,
    targetAgent: 'dsh',
    hasExistingNativeSession: false,
    jarvisLedger: ledger
  })
  assert.doesNotMatch(builtNative.promptText, /无法直接生成图片|请提供具体的 URL/)
})

test('6) All Relay Routes Exhausted -> Schema-Valid Boss Decision Card (继续重试/换路执行/终止任务) & Strict Round-11 Hold Red Line', async t => {
  const dir = makeTempDir(t, 'jarvis-boss-decision-')
  const bossDecisions = []
  const emittedCards = []

  const allFailDispatcher = new HarnessDispatcher({
    homeDir: dir,
    onBossDecision: bd => bossDecisions.push(bd),
    customHarnessRunners: {
      codex: async () => { throw new Error('Codex 通道离线') },
      agy: async () => { throw new Error('Antigravity 通道超时') },
      opencode: async () => { throw Object.assign(new Error('OpenCode SIGKILL'), {code: 'HARNESS_PROCESS_KILLED'}) },
      claude: async () => { throw new Error('Claude CLI 未登录') },
      dsh: async () => { throw new Error('DSH 会话桥未配对') },
      'agent-console': async () => { throw new Error('Worker 忙') },
      'butler-core': async () => { throw new Error('本机兜底未命中') }
    }
  })
  t.after(() => allFailDispatcher.close())

  const res = await runJarvisAgentChatTurn({
    task: {
      task_id: 'jtask-all-fail-1',
      external_conversation_id: 'conv-boss-1',
      original_prompt: '帮我跨文件重构整个认证模块并跑集成测试'
    },
    targetAgent: 'codex',
    args: {emit_boss_decision_card: true},
    harnessDispatcher: allFailDispatcher,
    onStructuredCard: card => emittedCards.push(card)
  })

  assert.equal(bossDecisions.length, 1, 'Must emit structured Boss Decision to decision-inbox hook')
  assert.equal(emittedCards.length, 1, 'Must emit immediate WS Boss Decision StructuredCard')
  assert.ok(res.boss_decision)
  assert.equal(res.relay_trace.escalated_to_boss, true)

  const card = res.structured_cards[0]
  assert.equal(card.card_type, 'tiered_approval_card')
  assert.equal(card.card_variant, 'boss_decision')
  assert.deepEqual(
    card.actions.map(a => a.label),
    ['继续重试', '换路执行', '终止任务']
  )

  // Validate Boss Decision card against frozen jarvis-v1.schema.json StructuredCard!
  const schemaCheck = validateAgainstJarvisSchema('StructuredCard', card)
  assert.equal(schemaCheck.ok, true, `Boss Decision card must pass jarvis-v1 schema: ${JSON.stringify(schemaCheck.errors)}`)

  // Subordinate Harnesses Status includes configurable dispatch hold (default unlocked per R5) & all subordinate execution backends
  const status = await allFailDispatcher.getSubordinateHarnessesStatus({refresh: true})
  assert.equal(status.round11_backlog_hold.active, false)
  assert.equal(status.round11_backlog_hold.configurable, true)
  assert.equal(status.round11_backlog_hold.auto_resume_dispatch, true)
  assert.equal(status.round11_backlog_hold.auto_merge_round11, true)
  for (const key of ['dsh', 'codex', 'agy', 'opencode', 'claude', 'agent_console', 'butler_core', 'magpie']) {
    assert.ok(status.harnesses[key], `Missing harness status entry for ${key}`)
  }
  assert.ok(HARNESS_CATALOG.dsh && HARNESS_CATALOG.opencode)

  // R5 Configurable Hold: default unlocked allows auto-resume without 409; explicit policy lock still blocks with 409!
  assert.equal(ROUND11_MERGE_AND_BACKLOG_HOLD.active, false)
  assert.equal(assertRound11HoldGuard({autoResumeRound11: true}), true)
  assert.equal(assertRound11HoldGuard({auto_resume_backlog: true}), true)
  assert.throws(
    () => assertRound11HoldGuard({autoResumeRound11: true}, {holdPolicy: {active: true, reason: 'explicit lock'}}),
    err => err?.code === 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN' && err?.status === 409
  )
  assert.throws(
    () => assertRound11HoldGuard({auto_resume_backlog: true}, {holdPolicy: {active: true, reason: 'explicit lock'}}),
    err => err?.code === 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN' && err?.status === 409
  )

  // Router retry options remain 100% jarvis-v1 Task invariant compliant
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })
  const ledger = new JarvisLedger(db, {rootDir: dir, epoch: 'inv-epoch'})
  t.after(() => ledger.close())
  const router = new JarvisRouter()
  const r = await router.route({prompt: '宁波天气'})
  const created = ledger.createRunningTaskFast({
    prompt: '宁波天气',
    sourceSurface: 'mac',
    routingDecision: r.routing_decision,
    executorRef: r.executor_ref
  }).task
  assert.equal(validateJarvisTaskInvariants(created).ok, true)
})

test('7) Agent-Console isolated worker dispatch, proactive schedule prep, <20% quota relay & Red-Line static audit', async t => {
  const dir = makeTempDir(t, 'jarvis-worker-prep-')
  const workerCalls = []

  const quotaGuard = {
    evaluateExecutor(id) {
      if (id === 'codex') {
        return {eligible: false, blocked_code: 'BLOCKED_WINDOW_PROTECTION', blocked_reason: '5h 短窗余量 11% < 20%'}
      }
      return {eligible: true, note: '健康'}
    }
  }

  const dispatcher = new HarnessDispatcher({
    homeDir: dir,
    quotaGuard,
    hubDispatcher: {
      executors: {
        codex: async ({brief, workspace}) => {
          workerCalls.push({brief, workspace})
          return {output: 'Agent Console 隔离工作区已完成构建校验。', usage: {input_tokens: 77, output_tokens: 18}}
        }
      }
    }
  })
  t.after(() => dispatcher.close())

  // Codex is <20% quota-protected -> automatically relays to agent-console worker!
  const workerOut = await dispatcher.dispatchTurn({
    task: {task_id: 'jtask-ac-worker-1', original_prompt: '执行隔离工作区构建校验'},
    relayChain: ['codex', 'agent-console']
  })
  assert.equal(workerOut.harness_id, 'agent-console')
  assert.equal(workerOut.relay_trace.triggered, true)
  assert.equal(workerOut.relay_trace.attempts[0].reason_code, 'BLOCKED_WINDOW_PROTECTION')
  assert.equal(workerCalls.length, 1)
  assert.match(workerOut.summary_markdown, /隔离工作区已完成构建校验/)

  // Proactive schedule/calendar preparation via HarnessDispatcher
  const prepDispatcher = new HarnessDispatcher({
    homeDir: dir,
    customHarnessRunners: {
      dsh: async ({prompt}) => ({text: `已提前准备好会议材料摘要：${prompt}`})
    }
  })
  t.after(() => prepDispatcher.close())
  const prepOut = await prepDispatcher.dispatchProactivePrep({
    title: '下午架构评审',
    prompt: '汇总双仓最新测试基线与未决事项'
  })
  assert.equal(prepOut.harness_id, 'dsh')
  assert.match(prepOut.summary_markdown, /已提前准备好会议材料摘要/)

  // Static Red-Line & Privacy Self-Audit on our owned modules
  const repoHubDir = path.resolve(import.meta.dirname, '..')
  const auditedSrcFiles = [
    'src/jarvis/harness-dispatcher.mjs',
    'src/jarvis/router.mjs',
    'src/jarvis/native-agent-bridges.mjs',
    'src/jarvis/agent-chat-runner.mjs'
  ]
  const skipPermFlag = ['--dangerously', 'skip-permissions'].join('-')
  const rawHomePathPrefix = `/Users/${path.basename(os.homedir())}/`
  for (const rel of auditedSrcFiles) {
    const content = fs.readFileSync(path.join(repoHubDir, rel), 'utf8')
    assert.equal(content.includes(skipPermFlag), false, `${rel} MUST NOT contain permission-bypass CLI flag`)
    assert.equal(/shell\s*:\s*true/.test(content), false, `${rel} MUST NOT enable shell spawning`)
    if (path.basename(os.homedir()) !== 'example') {
      assert.equal(content.includes(rawHomePathPrefix), false, `${rel} MUST NOT hardcode literal host username path`)
    }
  }
  const selfTestContent = fs.readFileSync(path.join(repoHubDir, 'test/jarvis-butler-harness-relay.test.mjs'), 'utf8')
  if (path.basename(os.homedir()) !== 'example') {
    assert.equal(selfTestContent.includes(rawHomePathPrefix), false, 'test file MUST NOT hardcode literal host username path')
  }
})

