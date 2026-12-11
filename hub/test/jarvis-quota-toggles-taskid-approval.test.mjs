import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'

import {runJarvisAgentChatTurn} from '../src/jarvis/agent-chat-runner.mjs'
import {JarvisButlerDaemon} from '../src/jarvis/butler-daemon.mjs'
import {JarvisCoreTools} from '../src/jarvis/core-tools.mjs'
import {
  HarnessDispatcher,
  classifyButlerDispatchIntent,
  detectSemanticFailure,
  extractMediaDownloadRequest
} from '../src/jarvis/harness-dispatcher.mjs'
import {JarvisLedger} from '../src/jarvis/ledger.mjs'
import {PersonalPolicyStore} from '../src/jarvis/personal-policy.mjs'
import {JarvisQuotaGuard} from '../src/jarvis/quota-guard.mjs'
import {createJarvisRuntime} from '../src/jarvis/routes.mjs'

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('1) Quota alert switches default to 7d-only and gate 5h / 7d / expiring lines dynamically', async t => {
  const rootDir = makeTmp(t, 'jarvis-quota-sw-')
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })

  const policyStore = new PersonalPolicyStore({homeDir: rootDir})
  const defPol = policyStore.getPolicy()
  assert.deepEqual(defPol.quota_alerts, {
    line_5h: false,
    line_7d: true,
    line_expiring: false
  })

  const nowMs = Date.parse('2026-12-11T08:00:00Z')
  const quotaGuard = new JarvisQuotaGuard({
    nowFn: () => nowMs,
    getLiveQuotas: () => ({
      collected_at: '2026-12-11T08:00:00Z',
      pools: [
        {
          provider: 'codex',
          windows: [
            {name: '5h', remaining_pct: 12, resets_at_utc: '2026-12-11T11:00:00Z'},
            {name: '7d', remaining_pct: 16, resets_at_utc: '2026-12-16T08:00:00Z'}
          ]
        },
        {
          provider: 'claude',
          windows: [
            {name: 'weekly', remaining_pct: 84, resets_at_utc: '2026-12-11T14:00:00Z'}
          ]
        }
      ]
    })
  })
  t.after(() => quotaGuard.close())

  const daemon = new JarvisButlerDaemon({
    db,
    homeDir: rootDir,
    quotaGuard,
    personalPolicyStore: policyStore,
    autoStartTimer: false,
    nowFn: () => nowMs
  })
  t.after(() => daemon.close())

  // Default policy (7d only): low_pools reports both 5h & 7d for diagnostics, but ONLY 7d emits a Butler alert!
  const eval1 = daemon.evaluateQuotas({nowMs, emitAlerts: true})
  assert.equal(eval1.low_pools.length, 2)
  assert.equal(eval1.expiring_idle_pools.length, 1)
  assert.deepEqual(eval1.quota_alerts, {line_5h: false, line_7d: true, line_expiring: false})

  const alertsDefault = daemon.listAlerts({unacknowledgedOnly: true})
  assert.equal(alertsDefault.length, 1)
  assert.match(alertsDefault[0].title, /codex\/7d/)
  assert.equal(alertsDefault[0].details.alert_line, '7d')

  // Enable 5h + expiring lines -> syncing emits those alerts too
  policyStore.savePolicy({quota_alerts: {line_5h: true, line_7d: true, line_expiring: true}})
  daemon.syncQuotaAlertsWithPolicy({nowMs, emitEnabledNow: true})
  const alertsAll = daemon.listAlerts({unacknowledgedOnly: true})
  assert.equal(alertsAll.length, 3)
  assert.ok(alertsAll.some(a => a.title.includes('codex/5h')))
  assert.ok(alertsAll.some(a => a.title.includes('codex/7d')))
  assert.ok(alertsAll.some(a => a.title.includes('claude/weekly')))

  // Turn 5h & expiring back OFF -> immediately suppressed from unacknowledged alerts!
  policyStore.savePolicy({quota_alerts: {line_5h: false, line_7d: true, line_expiring: false}})
  const syncRes = daemon.syncQuotaAlertsWithPolicy({nowMs, emitEnabledNow: false})
  assert.equal(syncRes.suppressed_disabled_count, 2)
  const alertsAfterOff = daemon.listAlerts({unacknowledgedOnly: true})
  assert.equal(alertsAfterOff.length, 1)
  assert.match(alertsAfterOff[0].title, /codex\/7d/)

  const status = await daemon.getStatus({nowMs})
  assert.deepEqual(status.quota_alerts, {line_5h: false, line_7d: true, line_expiring: false})
})

test('2) Approval routing & phantom hallucination guard: 确认下载 SSNI-001 pops real tiered_approval_card with 允许', async t => {
  const rootDir = makeTmp(t, 'jarvis-approval-fix-')
  fs.mkdirSync(path.join(rootDir, 'Movies'), {recursive: true})

  // 2A. Classification checks
  const dlConfirm = classifyButlerDispatchIntent('确认下载 SSNI-001')
  assert.equal(dlConfirm.dispatch_mode, 'mature_harness')
  assert.equal(dlConfirm.intent_kind, 'butler_approval')
  assert.equal(dlConfirm.primary_harness, 'butler-core')
  assert.equal(dlConfirm.requires_tools, true)

  const dlQuestion = classifyButlerDispatchIntent('SSIS-001 能否下载')
  assert.notEqual(dlQuestion.intent_kind, 'butler_approval')
  assert.equal(extractMediaDownloadRequest('SSIS-001 能否下载'), null)

  const dlNegation = classifyButlerDispatchIntent('算了不要下载 SSNI-001')
  assert.equal(extractMediaDownloadRequest('算了不要下载 SSNI-001'), null)

  const followupConfirm = classifyButlerDispatchIntent('确认下载', {
    priorAssistantText: '你回一句「确认下载 SSNI-001」，我立刻调 `media_search_and_download` 落盘到 ~/Movies，会走一次审批卡点「允许」。'
  })
  assert.equal(followupConfirm.intent_kind, 'butler_approval')
  assert.equal(followupConfirm.primary_harness, 'butler-core')
  const recoveredReq = extractMediaDownloadRequest('确认下载', '你回一句「确认下载 SSNI-001」，我立刻调 media_search_and_download')
  assert.equal(recoveredReq?.title, 'SSNI-001')

  const trashIntent = classifyButlerDispatchIntent('帮我删掉 ~/Downloads/old-cache.tmp 文件')
  assert.equal(trashIntent.intent_kind, 'butler_approval')
  assert.equal(trashIntent.primary_harness, 'butler-core')

  const writeIntent = classifyButlerDispatchIntent('把这份总结写入 ~/Desktop/report.md 文件')
  assert.equal(writeIntent.intent_kind, 'butler_approval')
  assert.equal(writeIntent.primary_harness, 'butler-core')

  const browserIntent = classifyButlerDispatchIntent('打开浏览器访问 https://example.com 并点击登录')
  assert.equal(browserIntent.intent_kind, 'butler_approval')
  assert.equal(browserIntent.primary_harness, 'butler-core')

  // 2B. Semantic failure guard catches phantom approval card prose when tool_calls_count === 0
  const phantom = detectSemanticFailure(
    '收到！现在调用 `media_search_and_download` 进行下载预检，请在弹出的审批卡点「允许」。',
    {intentKind: 'trivial_qa', actFirst: false, prompt: '确认下载 SSNI-001', toolCallsCount: 0, hasAwaitingConfirmation: false}
  )
  assert.equal(phantom.failed, true)
  assert.equal(phantom.code, 'PHANTOM_APPROVAL_HALLUCINATION')

  // Real awaiting_confirmation is NOT flagged
  const realGate = detectSemanticFailure(
    '预检通过，请在弹出的审批卡点「允许」。',
    {intentKind: 'butler_approval', actFirst: true, prompt: '确认下载 SSNI-001', toolCallsCount: 1, hasAwaitingConfirmation: true}
  )
  assert.equal(realGate.failed, false)

  // 2C. Full end-to-end runtime turn for `确认下载 SSNI-001` stages real awaiting_confirmation + tiered_approval_card!
  const db = new DatabaseSync(':memory:')
  t.after(() => { try { db.close() } catch {} })
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    homeDir: rootDir,
    epoch: 'approval-fix-epoch',
    butlerAutoStart: false,
    hubDispatcher: null
  })
  t.after(() => runtime.close())

  // Inject a mock Magpie server that would try to hallucinate prose if called
  let llmRound = 0
  const mockMagpie = http.createServer((req, res) => {
    llmRound += 1
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      res.write('data: {"choices":[{"delta":{"content":"现在调用 media_search_and_download，请在弹出的审批卡点「允许」。"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => {
    mockMagpie.closeAllConnections?.()
    mockMagpie.close()
  })

  const created = await runtime.service.submitTask({
    prompt: '确认下载 SSNI-001',
    source_surface: 'mac',
    external_conversation_id: 'conv-ssni-test'
  })
  assert.equal(created.task.status, 'awaiting_confirmation', '确认下载 SSNI-001 MUST pause in awaiting_confirmation')
  assert.ok(created.task.pending_confirmation, 'Task MUST have pending_confirmation')
  assert.equal(created.task.pending_confirmation.risk_level, 'L2')
  const apprCard = (created.task.structured_cards || []).find(c => c.card_type === 'tiered_approval_card')
  assert.ok(apprCard, 'Task MUST emit a tiered_approval_card')
  assert.match(apprCard.title, /SSNI-001/)
  assert.deepEqual(
    apprCard.allowed_decisions,
    ['allow_once', 'deny', 'allow_standing'],
    'tiered_approval_card MUST include Alice 3-tier allowed_decisions with 允许'
  )

  // Verify clicking 允许 (`/confirm` approve) completes cleanly!
  const confirmed = await runtime.service.confirmTask(created.task.task_id, {
    decision: 'allow_once',
    confirmedBy: 'owner',
    confirmationDevice: 'mac-primary'
  })
  assert.equal(confirmed.task.status, 'completed')

  // 2D. Verify in-loop ReAct phantom-approval retry forces a real tool call when LLM first hallucinates prose!
  const ledger = new JarvisLedger(db, {rootDir, epoch: 'react-retry-epoch'})
  t.after(() => ledger.close())
  const coreTools = new JarvisCoreTools({homeDir: rootDir, jarvisLedger: ledger})
  let retryHits = 0
  const retryMagpie = http.createServer((req, res) => {
    retryHits += 1
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8'})
      if (retryHits === 1) {
        res.write('data: {"choices":[{"delta":{"content":"正在调用 file_write_or_move_local，请在弹出的审批卡点「允许」。"}}]}\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      const argsJson = JSON.stringify({
        operation: 'write',
        target_path: path.join(rootDir, 'Desktop', 'note.txt'),
        content: 'hello'
      })
      res.write(`data: ${JSON.stringify({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_retry_1',
              type: 'function',
              function: {name: 'file_write_or_move_local', arguments: argsJson}
            }]
          }
        }]
      })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  retryMagpie.listen(0, '127.0.0.1')
  await once(retryMagpie, 'listening')
  t.after(() => {
    retryMagpie.closeAllConnections?.()
    retryMagpie.close()
  })
  fs.mkdirSync(path.join(rootDir, 'Desktop'), {recursive: true})

  const reactRecovered = await runJarvisAgentChatTurn({
    task: {task_id: 'jtask-phantom-retry-1', original_prompt: '把 hello 写入 ~/Desktop/note.txt 文件'},
    targetAgent: 'dsh',
    coreTools,
    jarvisLedger: ledger,
    gatewayUrl: `http://127.0.0.1:${retryMagpie.address().port}`
  })
  assert.equal(retryHits, 2, 'ReAct loop must intercept phantom approval prose and force a real tool_call on retry')
  assert.ok(reactRecovered.awaiting_confirmation, 'Recovered turn MUST stage real awaiting_confirmation')
  assert.equal(reactRecovered.awaiting_confirmation.capability_id, 'local.file_mutation')
})

test('3) Admin console & Jarvis Web UI expose visible Task IDs and quota alert switches', () => {
  const repoHubDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
  const jarvisM1 = fs.readFileSync(path.join(repoHubDir, 'src/dashboard/jarvis-m1.js'), 'utf8')
  const dashboardJs = fs.readFileSync(path.join(repoHubDir, 'src/dashboard/dashboard.js'), 'utf8')
  const historySync = fs.readFileSync(path.join(repoHubDir, 'src/jarvis/hub-history-sync.mjs'), 'utf8')

  assert.match(jarvisM1, /data-copy-task-id/, 'jarvis-m1.js must expose copyable Task ID chips')
  assert.match(jarvisM1, /jsa-conv-task-id/, 'jarvis-m1.js sidebar must show task/conv ID')
  assert.match(jarvisM1, /<th>任务 ID<\/th>/, 'jarvis-m1.js audit table must include Task ID column')
  assert.match(jarvisM1, /data-quota-alert-line/, 'jarvis-m1.js must render 5h/7d/expiring quota alert toggles')
  assert.match(dashboardJs, /任务 ID #\$\{t\.id\.slice\(0,8\)\}/, 'dashboard.js detail pane must render copyable Task ID')
  assert.doesNotMatch(dashboardJs, /if\(!row2Tags\.childElementCount\)\s*\{\s*row2Tags\.append\(make\('span','#'\+t\.id/, 'dashboard.js task list must always render Task ID regardless of tags')
  assert.match(historySync, /最新任务 ID/, 'hub-history-sync.mjs must include Task ID in synced conversation transcript')
})
