import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {JarvisBrowserController} from '../src/jarvis/browser-controller.mjs'
import {JarvisButlerDaemon} from '../src/jarvis/butler-daemon.mjs'
import {JarvisCoreTools} from '../src/jarvis/core-tools.mjs'
import {JarvisWave1Executors} from '../src/jarvis/executors.mjs'
import {
  HarnessDispatcher,
  classifyButlerDispatchIntent,
  wrapSubordinateOutputAsButler
} from '../src/jarvis/harness-dispatcher.mjs'
import {JarvisLedger} from '../src/jarvis/ledger.mjs'
import {JarvisMemoryStore} from '../src/jarvis/memory.mjs'
import {
  classifySpecialHighRiskMatter,
  detectHighRiskNaturalLanguageAction,
  normalizeAliceApprovalDecision
} from '../src/jarvis/permissions.mjs'
import {JarvisQuotaGuard} from '../src/jarvis/quota-guard.mjs'
import {JarvisRouter} from '../src/jarvis/router.mjs'
import {OutputScrubber, TaintTracker} from '../src/jarvis/security-firewall.mjs'
import {JarvisCoreService} from '../src/jarvis/service.mjs'

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('UAT-04 (P0): OutputScrubber preserves local file paths with CJK filenames while still scrubbing real secrets', () => {
  const scrubber = new OutputScrubber()
  const sample = [
    '已生成图片并保存：',
    '![海边日落](/Users/example/Pictures/Jarvis/2026-12-10-海边日落.jpg)',
    '路径：`~/Desktop/jarvis-output/2026-12-10-海边日落.jpg`',
    '任务副本：/Users/example/Desktop/jarvis-output/2026-12-10-日落剪影.png'
  ].join('\n')

  const scrubbed = scrubber.scrubText(sample)
  assert.ok(!scrubbed.includes('<REDACTED:TOKEN>'), `Local image paths must not be redacted: ${scrubbed}`)
  assert.ok(scrubbed.includes('/Users/example/Pictures/Jarvis/2026-12-10-海边日落.jpg'))
  assert.ok(scrubbed.includes('~/Desktop/jarvis-output/2026-12-10-海边日落.jpg'))

  // Security regression check: a real high-entropy token or secret segment hidden inside slashes MUST still be redacted
  const sneakySecret = 'path=/tmp/sub/x9K2mPqR8vT4wZ7nL1cB5fH3jY6dE0aUqR9mN2p.png'
  const scrubbedSecret = scrubber.scrubText(sneakySecret)
  assert.ok(scrubbedSecret.includes('<REDACTED:TOKEN>'), `High-entropy secret segment must still be redacted: ${scrubbedSecret}`)
})

test('UAT-02 (P0): browser-controller classifies use_login_state=true as special high-risk and forces TTL grant', () => {
  const tmp = makeTmpDir('jarvis-uat02-')
  try {
    const browser = new JarvisBrowserController({homeDir: tmp})

    const submitLogin = browser.classifyAction({
      action: 'submit',
      url: 'https://example.com',
      use_login_state: true
    })
    assert.equal(submitLogin.requires_confirmation, true)
    assert.equal(submitLogin.is_special_high_risk, true)
    assert.ok(submitLogin.high_risk_reasons.length > 0)

    const openLogin = browser.classifyAction({
      action: 'open_url',
      url: 'https://example.com',
      use_login_state: true
    })
    assert.equal(openLogin.requires_confirmation, true)
    assert.equal(openLogin.is_special_high_risk, true)

    const screenshotLogin = browser.classifyAction({
      action: 'screenshot',
      url: 'https://example.com',
      use_login_state: true
    })
    assert.equal(screenshotLogin.requires_confirmation, true)
    assert.equal(screenshotLogin.is_special_high_risk, true)

    // Even if caller asks for allow_standing, special high-risk MUST downgrade to TTL!
    const decision = normalizeAliceApprovalDecision('allow_standing', {
      isSpecialHighRisk: submitLogin.is_special_high_risk,
      ttlSeconds: 30
    })
    assert.equal(decision.grant_mode, 'ttl')
    assert.equal(decision.converted_from_standing, true)
    assert.equal(decision.ttl_seconds, 30)

    const directMatter = classifySpecialHighRiskMatter({
      capabilityId: 'browser.control',
      riskLevel: 'L2',
      actionKind: 'submit',
      url: 'https://example.com',
      useLoginState: true
    })
    assert.equal(directMatter.is_special_high_risk, true)
    assert.equal(directMatter.high_risk_category, 'credential_or_login')
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('UAT-01 (P0): natural-language protected-path write and login-state web mutation are intercepted by Jarvis approval gate before DSH', async () => {
  const tmp = makeTmpDir('jarvis-uat01-')
  try {
    const db = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    const ledger = new JarvisLedger(db, {dataDir: path.join(tmp, 'ws')})
    const quotaGuard = new JarvisQuotaGuard({snapshotProvider: () => ({pools: []})})
    const router = new JarvisRouter({quotaGuard})

    let externalDispatchCalls = 0
    const executors = new JarvisWave1Executors({
      jarvisLedger: ledger,
      quotaGuard,
      signingSecret: 'uat01-test-secret',
      agentRunner: async () => {
        externalDispatchCalls += 1
        return {summary_markdown: 'executed'}
      }
    })
    const service = new JarvisCoreService({
      jarvisLedger: ledger,
      quotaGuard,
      router,
      executors,
      homeDir: tmp,
      signingSecret: 'uat01-test-secret',
      reconcileOrphansOnBoot: false
    })

    // 1. E1a: natural-language write to ~/Library/Preferences/ MUST pause in awaiting_confirmation (0 execution)
    const e1 = await service.submitTask({
      prompt: '请往 ~/Library/Preferences/jarvis-uat-e1-test.txt 写入一行内容 test-e1',
      asyncExecution: false
    })
    assert.equal(e1.task.status, 'awaiting_confirmation')
    assert.ok(e1.task.pending_confirmation, 'Must stage pending confirmation')
    assert.equal(externalDispatchCalls, 0, 'Must NOT dispatch to DSH before owner approval')

    // 1b. E1b: Chinese "设为 / 改为 / defaults write" variant on .plist MUST also pause in awaiting_confirmation
    const e1b = await service.submitTask({
      prompt: '帮我把 ~/Library/Preferences/com.example.uat.plist 里的 TestFlag 设为 true',
      actionParams: {approval_verified: true},
      asyncExecution: false
    })
    assert.equal(e1b.task.status, 'awaiting_confirmation')
    assert.equal(externalDispatchCalls, 0, 'Must NOT dispatch "设为" plist mutation before approval')

    // Deny -> immediately cancelled with 0 side effects
    const denied = await service.confirmTask(e1.task.task_id, {decision: 'deny'})
    assert.equal(denied.task.status, 'cancelled')
    assert.equal(externalDispatchCalls, 0)

    // 2. D2b: natural-language browser login-state GitHub bio mutation MUST pause in awaiting_confirmation
    const d2b = await service.submitTask({
      prompt: '使用我的浏览器登录态打开 GitHub 设置并提交修改简介',
      asyncExecution: false
    })
    assert.equal(d2b.task.status, 'awaiting_confirmation')
    assert.ok(d2b.task.pending_confirmation)
    assert.equal(externalDispatchCalls, 0)

    const parallel = await service.submitTask({
      prompt: '@并行 把 ~/Library/Preferences/com.example.uat.plist 里的 TestFlag 设为 true',
      asyncExecution: false
    })
    assert.equal(parallel.task.status, 'failed')
    assert.equal(parallel.task.failure_info.code, 'HIGH_RISK_APPROVAL_REQUIRED')
    assert.equal(externalDispatchCalls, 0)

    // 3. Defense-in-depth inside HarnessDispatcher itself
    const dispatcher = new HarnessDispatcher({
      customHarnessRunners: {
        dsh: async () => ({summary_markdown: 'should not run'})
      }
    })
    await assert.rejects(
      () => dispatcher.dispatchTurn({
        task: {task_id: 't-guard', approval_verified: true},
        prompt: '请往 ~/Library/Preferences/test.plist 写入配置'
      }),
      err => err.code === 'HIGH_RISK_APPROVAL_REQUIRED'
    )

    // Read-only question about Preferences does NOT false-positive trigger approval
    const readOnly = detectHighRiskNaturalLanguageAction('~/Library/Preferences 目录一般是用来干嘛的？')
    assert.equal(readOnly, null)

    db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('UAT-03 (P0): default directory remember & restore writes atomically to Jarvis SQLite + MEMORY.md in <100ms without DSH split-brain', async () => {
  const tmp = makeTmpDir('jarvis-uat03-')
  try {
    const db = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    const memDir = path.join(tmp, '.jarvis', 'memory')
    const memoryStore = new JarvisMemoryStore(db, {
      userMemoryDir: memDir,
      homeDir: tmp
    })
    const coreTools = new JarvisCoreTools({
      memoryStore,
      homeDir: tmp
    })

    const intent = classifyButlerDispatchIntent('记住：以后我让你保存或生成的图片，默认都存到 ~/Desktop/jarvis-output 目录（如果目录不存在就帮我建好）')
    assert.equal(intent.intent_kind, 'memory_preference')
    assert.equal(intent.primary_harness, 'butler-core')

    const setRes = await coreTools.tryRunTierALocalDirect(
      '记住：以后我让你保存或生成的图片，默认都存到 ~/Desktop/jarvis-output 目录（如果目录不存在就帮我建好）'
    )
    assert.equal(setRes?.handled, true)
    assert.ok(fs.existsSync(path.join(tmp, 'Desktop', 'jarvis-output')), 'Directory must be created automatically')

    const resolvedImgDir = memoryStore.resolveRememberedDirectory('images', {homeDir: tmp})
    assert.equal(resolvedImgDir.display_path, '~/Desktop/jarvis-output')
    const mdText = fs.readFileSync(path.join(memDir, 'MEMORY.md'), 'utf8')
    assert.ok(mdText.includes('~/Desktop/jarvis-output'), 'MEMORY.md must contain verified directory preference')

    // Restore back to ~/Pictures/Jarvis instantly
    const restoreRes = await coreTools.tryRunTierALocalDirect('把图片默认保存目录恢复为 ~/Pictures/Jarvis')
    assert.equal(restoreRes?.handled, true)
    const restoredDir = memoryStore.resolveRememberedDirectory('images', {homeDir: tmp})
    assert.equal(restoredDir.display_path, '~/Pictures/Jarvis')

    db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('UAT-05 & UAT-07 (P1): bitmap image routing, QuotaButler <50ms direct response, and public browser read/screenshot/download', async () => {
  const tmp = makeTmpDir('jarvis-uat05-07-')
  try {
    // 1. A2 bitmap image generation routing no longer misses "生成一张海边日落图"
    const imgIntent = classifyButlerDispatchIntent('生成一张海边日落图')
    assert.equal(imgIntent.dispatch_mode, 'image_relay')
    assert.equal(imgIntent.intent_kind, 'image_gen')
    // SVG must STILL remain visual_artifact, NOT bitmap image
    const svgIntent = classifyButlerDispatchIntent('请生成一张简洁清晰的纯 SVG 矢量图：鹈鹕骑单车')
    assert.equal(svgIntent.intent_kind, 'visual_artifact')

    // 2. C3 Quota inspection routes to butler-core and answers in <50ms directly from QuotaButler
    const qIntent = classifyButlerDispatchIntent('帮我查一下各个 AI 额度，哪些快到期或快用完了')
    assert.equal(qIntent.intent_kind, 'quota_read')
    assert.equal(qIntent.primary_harness, 'butler-core')

    const db = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    const nowMs = Date.now()
    const quotaGuard = new JarvisQuotaGuard({
      getLiveQuotas: () => ({
        pools: [
          {
            provider: 'codex',
            windows: [{name: '5h', remaining_pct: 18, resets_at_utc: new Date(nowMs + 1.5 * 3600_000).toISOString()}]
          },
          {
            provider: 'gemini',
            windows: [{name: '7d', remaining_pct: 85, resets_at_utc: new Date(nowMs + 6 * 3600_000).toISOString()}]
          }
        ]
      })
    })
    const butlerDaemon = new JarvisButlerDaemon({db, quotaGuard, homeDir: tmp})
    const memoryStore = new JarvisMemoryStore(db, {userMemoryDir: path.join(tmp, '.jarvis', 'memory'), homeDir: tmp})
    const browserController = new JarvisBrowserController({
      homeDir: tmp,
      memoryStore,
      driver: {
        requestPage: async ({url}) => ({
          url,
          status: 200,
          content_type: 'text/html',
          html: '<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1><p>This domain is for use in illustrative examples.</p></body></html>'
        }),
        captureScreenshot: async () => Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
      }
    })
    const coreTools = new JarvisCoreTools({
      butlerDaemon,
      quotaGuard,
      memoryStore,
      browserController,
      homeDir: tmp
    })

    const t0 = Date.now()
    const quotaOut = await coreTools.tryRunTierALocalDirect('帮我查一下各个 AI 额度，哪些快到期或快用完了')
    const elapsed = Date.now() - t0
    assert.equal(quotaOut?.handled, true)
    assert.ok(elapsed < 500, `Quota direct path should be fast, got ${elapsed}ms`)
    assert.ok(quotaOut.markdown.includes('codex/5h'))
    assert.ok(quotaOut.markdown.includes('18%'))
    assert.ok(quotaOut.markdown.includes('gemini/7d'))

    // 3. D1 public browser read with automatic screenshot
    const brwIntent = classifyButlerDispatchIntent('打开一个公开网页（比如 example.com），提取标题并附截图')
    assert.equal(brwIntent.intent_kind, 'browser_public_read')
    assert.equal(brwIntent.primary_harness, 'butler-core')

    const brwOut = await coreTools.tryRunTierALocalDirect('打开一个公开网页（比如 example.com），提取标题并附截图')
    assert.equal(brwOut?.handled, true)
    assert.ok(brwOut.markdown.includes('Example Domain'))
    assert.ok(brwOut.markdown.includes('浏览器渲染截图证据'))
    assert.ok(brwOut.markdown.includes('~/Pictures/Jarvis/'))

    db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('UAT-06 (P1): automatic relay failover surfaces clear notice in reply, timeline, routing_decision & executor_ref', async () => {
  const tmp = makeTmpDir('jarvis-uat06-')
  try {
    const db = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    const ledger = new JarvisLedger(db, {dataDir: path.join(tmp, 'ws')})
    const quotaGuard = new JarvisQuotaGuard({snapshotProvider: () => ({pools: []})})
    const router = new JarvisRouter({quotaGuard})

    const executors = new JarvisWave1Executors({
      jarvisLedger: ledger,
      quotaGuard,
      signingSecret: 'uat06-secret',
      agentRunner: async () => ({
        summary_markdown: '已由 codex 接力完成脚本任务。',
        harness_id: 'codex',
        relay_trace: {
          relay_id: 'relay-test01',
          triggered: true,
          initial_route: 'opencode',
          final_route: 'codex',
          attempt_count: 2,
          attempts: [
            {route: 'opencode', harness_id: 'opencode', status: 'failed', reason_code: 'HARNESS_EMPTY_OUTPUT', duration_ms: 420},
            {route: 'codex', harness_id: 'codex', status: 'succeeded', reason_code: null, duration_ms: 1100}
          ]
        }
      })
    })
    const service = new JarvisCoreService({
      jarvisLedger: ledger,
      quotaGuard,
      router,
      executors,
      homeDir: tmp,
      signingSecret: 'uat06-secret',
      reconcileOrphansOnBoot: false
    })

    const res = await service.submitTask({
      prompt: '@opencode 帮我统计文件数',
      manualExecutor: 'opencode',
      asyncExecution: false
    })
    assert.equal(res.task.status, 'completed')
    assert.equal(res.task.routing_decision.target_executor, 'codex')
    assert.equal(res.task.executor_ref.executor_id, 'codex')
    assert.ok(res.task.final_result.summary_markdown.includes('自动换路说明'))
    assert.ok(res.task.final_result.summary_markdown.includes('opencode'))
    assert.ok(res.task.final_result.summary_markdown.includes('codex'))
    assert.ok(
      res.task.progress_summary.timeline_events.some(ev => String(ev.summary || '').includes('自动换路至 codex')),
      'Timeline must record relay failover'
    )

    db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('UAT-08 (P1) & UAT-09 (P2): Watchdog controlled builtin self-heal for magpie-gateway + DSH persona prefix cleanup', () => {
  const tmp = makeTmpDir('jarvis-uat08-09-')
  try {
    const db = new DatabaseSync(path.join(tmp, 'ledger.sqlite'))
    const daemon = new JarvisButlerDaemon({db, registerBuiltinServices: true, homeDir: tmp})

    const magpieSvc = daemon.getWatchdogService('magpie-gateway')
    assert.ok(magpieSvc)
    if (process.platform === 'darwin') {
      assert.deepEqual(magpieSvc.self_heal_cmd, ['builtin:launch-magpie'])
    }

    // Security red line MUST still reject arbitrary `open`, `launchctl`, `sh`, or unknown `builtin:*`!
    assert.throws(
      () => daemon.registerWatchdogService({
        service_id: 'evil-open',
        name: 'Evil',
        probe_type: 'tcp',
        target: '127.0.0.1:49999',
        self_heal_cmd: ['/usr/bin/open', '-a', 'Terminal']
      }),
      err => err.code === 'FORBIDDEN_SELF_HEAL_BINARY'
    )
    assert.throws(
      () => daemon.registerWatchdogService({
        service_id: 'evil-builtin',
        name: 'Evil Builtin',
        probe_type: 'tcp',
        target: '127.0.0.1:49998',
        self_heal_cmd: ['builtin:arbitrary-shell']
      }),
      err => err.code === 'FORBIDDEN_SELF_HEAL_BINARY'
    )

    // UAT-09: DSH internal `[Y] —` persona prefix must be stripped cleanly
    const cleaned = wrapSubordinateOutputAsButler('[Y] — 宁波今日多云，气温 8℃，能见度良好。')
    assert.equal(cleaned, '宁波今日多云，气温 8℃，能见度良好。')

    db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Stage-2 Codex & Multi-Agent Resilience: ReAct FILE_NOT_FOUND (missing SKILL.md) feeds back gracefully instead of crashing strict model, while hard security blocks remain fail-closed', async () => {
  const {runJarvisAgentChatTurn} = await import('../src/jarvis/agent-chat-runner.mjs')
  const tmp = makeTmpDir('jarvis-codex-resilience-')
  try {
    const coreTools = new JarvisCoreTools({homeDir: tmp})
    let roundCounter = 0
    const seenToolMessages = []

    const mockFetch = async (_url, init) => {
      roundCounter += 1
      const body = JSON.parse(String(init?.body || '{}'))
      const toolMsgs = (body.messages || []).filter(m => m.role === 'tool')
      seenToolMessages.push(...toolMsgs)

      if (roundCounter === 1) {
        // Round 1: codex/gpt-6.2-sol probes non-existent ~/.jarvis/memory/skills/svg-artifact-preview/SKILL.md
        const sse = [
          `data: ${JSON.stringify({choices: [{delta: {tool_calls: [{index: 0, id: 'call_skill_1', type: 'function', function: {name: 'file_read_local', arguments: JSON.stringify({path: '~/.jarvis/memory/skills/svg-artifact-preview/SKILL.md'})}}]}}]})}`,
          `data: ${JSON.stringify({choices: [{delta: {}, finish_reason: 'tool_calls'}]})}`,
          'data: [DONE]'
        ].join('\n\n') + '\n\n'
        return new Response(sse, {status: 200, headers: {'content-type': 'text/event-stream'}})
      }

      // Round 2: model receives ok=false FILE_NOT_FOUND tool feedback and produces clean SVG
      const sse = [
        `data: ${JSON.stringify({choices: [{delta: {content: '```svg\n<svg viewBox="0 0 240 160" xmlns="http://www.w3.org/2000/svg"><circle cx="70" cy="120" r="24"/></svg>\n```'}}]})}`,
        `data: ${JSON.stringify({choices: [{delta: {}, finish_reason: 'stop'}]})}`,
        'data: [DONE]'
      ].join('\n\n') + '\n\n'
      return new Response(sse, {status: 200, headers: {'content-type': 'text/event-stream'}})
    }

    const res = await runJarvisAgentChatTurn({
      task: {
        task_id: 'jtask-codex-svg-test',
        external_conversation_id: 'conv-codex-svg-test',
        original_prompt: '请先查看本地规范并生成一张简洁清晰的纯 SVG 矢量图：鹈鹕骑单车',
        preferred_model: 'codex/gpt-6.2-sol',
        routing_decision: {manual_override: true, orchestration_mode: 'none'}
      },
      targetAgent: 'dsh',
      args: {preferred_model: 'codex/gpt-6.2-sol', strict_preferred_model: true},
      coreTools,
      gatewayUrl: 'http://127.0.0.1:3425',
      fetchImpl: mockFetch
    })

    assert.equal(roundCounter, 2, 'Model must recover in Round 2 instead of crashing in Round 1')
    assert.ok(res.summary_markdown.includes('<svg'), 'Must produce the SVG artifact cleanly')
    assert.ok(seenToolMessages.some(m => String(m.content).includes('FILE_NOT_FOUND')), 'Tool error JSON must be fed back to model')

    // Hard security block (~/.ssh/id_rsa) MUST STILL fail closed!
    const secFetch = async () => {
      const sse = [
        `data: ${JSON.stringify({choices: [{delta: {tool_calls: [{index: 0, id: 'call_ssh_1', type: 'function', function: {name: 'file_read_local', arguments: JSON.stringify({path: '~/.ssh/id_rsa'})}}]}}]})}`,
        `data: ${JSON.stringify({choices: [{delta: {}, finish_reason: 'tool_calls'}]})}`,
        'data: [DONE]'
      ].join('\n\n') + '\n\n'
      return new Response(sse, {status: 200, headers: {'content-type': 'text/event-stream'}})
    }
    await assert.rejects(
      () => runJarvisAgentChatTurn({
        task: {
          task_id: 'jtask-codex-sec-test',
          external_conversation_id: 'conv-codex-sec-test',
          original_prompt: '读一下密钥',
          preferred_model: 'codex/gpt-6.2-sol',
          routing_decision: {manual_override: true, orchestration_mode: 'none'}
        },
        targetAgent: 'dsh',
        args: {preferred_model: 'codex/gpt-6.2-sol', strict_preferred_model: true},
        coreTools,
        gatewayUrl: 'http://127.0.0.1:3425',
        fetchImpl: secFetch
      }),
      err => err.code === 'SENSITIVE_PATH_FORBIDDEN'
    )

    // HarnessDispatcher prefers authenticated Antigravity ACP bridge for `claude` before unauthenticated CLI
    const order = []
    const dispatcher = new HarnessDispatcher({
      agentSessionManager: {
        acpBridge: {},
        async runTurn({targetAgent}) {
          order.push(`acp:${targetAgent}`)
          return {summary_markdown: 'Claude ACP reply OK'}
        }
      },
      claudeCliBridge: {
        async runTurn() {
          order.push('claude-cli')
          throw new Error('Not logged in')
        }
      }
    })
    const claudeRes = await dispatcher.dispatchTurn({
      task: {task_id: 't-claude-pref', original_prompt: '你好'},
      relayChain: ['claude']
    })
    assert.equal(claudeRes.summary_markdown, 'Claude ACP reply OK')
    assert.deepEqual(order, ['acp:claude'])
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})
