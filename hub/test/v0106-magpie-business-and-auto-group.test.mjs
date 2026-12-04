import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {normalizeQuotas, publicAutoGroups} from '../src/magpie-sync.mjs'
import {classify, rankRows} from '../src/quota-tiers.mjs'
import {collectQuotaHints} from '../src/sweep.mjs'
import {runCodexWin} from '../../win-worker/src/executors.mjs'
import {normalizeWorkerConfig} from '../../win-worker/src/config.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

test('v0.10.6：ChatGPT Business (plan=team/business) 纳入付费会员台账并支持余量提示', () => {
  const bizTeam = classify({provider: 'codex', plan: 'team', account: 'team-fixture@example.com · Team'})
  assert.equal(bizTeam.group, 'paid')
  assert.equal(bizTeam.label, 'ChatGPT Business')

  const bizExplicit = classify({provider: 'codex', plan: 'business', account: 'ops@company.com'})
  assert.equal(bizExplicit.group, 'paid')
  assert.equal(bizExplicit.label, 'ChatGPT Business')

  const plus = classify({provider: 'codex', plan: 'plus', account: 'plus-fixture@example.com'})
  assert.equal(plus.group, 'paid')
  assert.equal(plus.label, 'ChatGPT Plus')

  const nowDate = new Date('2026-11-30T11:15:00Z')
  const readAt = '2026-11-30T11:10:00Z'
  const snap = normalizeQuotas({
    providers: {
      providers: [{id: 'codex', name: 'ChatGPT', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], off: false}],
      groups: [
        {
          id: 'auto-gpt-6-2-sol',
          name: 'GPT-6.2 Sol',
          members: ['codex/gpt-6.2-sol', 'codex-pool/gpt-6.2-sol'],
          accounts: ['codex/1f4ba02e2a8464a7', 'codex/59f1c81e42430828']
        },
        {
          id: 'auto-gpt-6-1-sol',
          name: 'GPT-6.1 Sol',
          members: ['codex/gpt-6.1-sol'],
          disabled: true
        }
      ]
    },
    quotas: {
      'codex/team-fixture@example.com · team': {
        quota: {
          provider: 'codex',
          user: 'team-fixture@example.com · Team',
          plan: 'team',
          until: '2026-12-30T05:06:15Z',
          readAt,
          windows: [
            {name: '5 hours', used: 0, resetsAt: '2026-11-30T15:23:29Z'},
            {name: '7 days', used: 0, resetsAt: '2026-12-07T06:23:29Z'}
          ]
        }
      },
      'codex/plus-fixture@example.com': {
        quota: {
          provider: 'codex',
          user: 'plus-fixture@example.com',
          plan: 'plus',
          until: '2026-12-01T03:04:15Z',
          readAt,
          windows: [
            {name: '5 hours', used: 81, resetsAt: '2026-11-30T13:49:14Z'},
            {name: '7 days', used: 13, resetsAt: '2026-12-07T08:49:14Z'}
          ]
        }
      }
    }
  }, nowDate)

  const groups = publicAutoGroups({
    groups: [
      {id: 'auto-gpt-6-2-sol', name: 'GPT-6.2 Sol', members: ['codex/gpt-6.2-sol', 'codex-pool/gpt-6.2-sol']},
      {id: 'auto-gpt-6-1-sol', name: 'GPT-6.1 Sol', members: ['codex/gpt-6.1-sol'], disabled: true}
    ]
  })
  assert.equal(groups.length, 2)
  assert.equal(groups[0].model, 'gpt-6.2-sol')
  assert.equal(groups[0].disabled, false)
  assert.equal(groups[1].disabled, true)

  const ranked = rankRows(snap.rows, undefined, +nowDate)
  const bizRow = ranked.find(r => r.plan === 'team')
  assert.ok(bizRow)
  assert.equal(bizRow.tier_group, 'paid')
  assert.equal(bizRow.tier_label, 'ChatGPT Business')
  assert.equal(bizRow.level, 'ample')

  const hints = collectQuotaHints(snap, {backend: {route: {provider: 'auto', model: 'gpt-6.2-sol'}}}, nowDate)
  assert.ok(hints.some(h => h.title === 'ChatGPT Business 周期余量充裕' && h.detail.includes('auto/gpt-6.2-sol')))
})

test('v0.10.6：Codex 全链路通过 auto 路由组签发短期 Key（不锁单账号）、精确核对多成员账单并同步 Win 节点与版本', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v0106-auto-'))
  for (const sub of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(tmpDir, sub), {recursive: true})
  }
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}))

  const ledger = new Ledger(tmpDir)
  const nowDate = new Date()
  const readAt = new Date(nowDate.getTime() - 30_000).toISOString()
  const reset5h = new Date(nowDate.getTime() + 3 * 3600_000).toISOString()
  const reset7d = new Date(nowDate.getTime() + 6 * 86400_000).toISOString()

  const snap = normalizeQuotas({
    providers: {
      providers: [
        {id: 'codex', name: 'ChatGPT', models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'], off: false},
        {id: 'codex-pool', name: '共享池', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], off: false}
      ],
      groups: [
        {
          id: 'auto-gpt-6-2-sol',
          name: 'GPT-6.2 Sol',
          members: ['codex/gpt-6.2-sol', 'codex-pool/gpt-6.2-sol'],
          accounts: ['codex/1f4ba02e2a8464a7', 'codex/59f1c81e42430828']
        },
        {
          id: 'auto-gpt-6-2-astra',
          name: 'GPT-6.2 Astra',
          members: ['codex/gpt-6.2-astra', 'codex-pool/gpt-6.2-astra'],
          accounts: ['codex/1f4ba02e2a8464a7', 'codex/59f1c81e42430828']
        }
      ]
    },
    quotas: {
      'codex/team-fixture@example.com · team': {
        quota: {
          provider: 'codex',
          plan: 'team',
          readAt,
          windows: [
            {name: '5 hours', used: 0, resetsAt: reset5h},
            {name: '7 days', used: 0, resetsAt: reset7d}
          ]
        }
      },
      'codex/plus-fixture@example.com': {
        quota: {
          provider: 'codex',
          plan: 'plus',
          readAt,
          windows: [
            {name: '5 hours', used: 81, resetsAt: reset5h},
            {name: '7 days', used: 13, resetsAt: reset7d}
          ]
        }
      }
    }
  }, nowDate)

  const usageRows = []
  const issuedRoutes = []
  let activeCountDuringRun = 0

  const dispatcher = new Dispatcher(
    ledger,
    {
      token: 'v0106-test-token-0123456789abcdef0123456789',
      port: 42861,
      phase1: {codexEnabled: true},
      phase2: {codexFullRouting: true}
    },
    () => {},
    {
      root: tmpDir,
      source: {
        directory: tmpDir,
        snapshot: () => snap,
        publicSnapshot: () => ({...snap, rows: rankRows(snap.rows)}),
        usage: () => usageRows,
        probes: {}
      },
      codexHealth: () => true,
      gateway: {
        issue: async (runId, route) => {
          issuedRoutes.push({runId, route})
          return {id: 'abcdef1234567890', key: 'sk-magpie-auto-ephemeral'}
        },
        revoke: async () => true
      },
      codexExecutor: async ({task, workspace, route, checkRoute, beforeRequest}) => {
        assert.equal(route.provider, 'auto')
        assert.equal(route.account, '', '不得绑定单账号，交由 Magpie 路由组调度')
        assert.equal(checkRoute(), true)
        activeCountDuringRun = dispatcher.activePoolCount('codex')
        beforeRequest()
        beforeRequest()
        // Simulate Magpie smart-routing turn 1 to Business (team) and turn 2 to Plus!
        usageRows.push(
          {
            ts: new Date().toISOString(),
            provider: 'codex',
            model: 'gpt-6.2-sol',
            account: 'team-fixture@example.com · Team',
            callerKeyId: 'abcdef1234567890',
            requestId: 'resp_turn_1',
            status: 200,
            input: 1200,
            output: 300,
            usd: null
          },
          {
            ts: new Date().toISOString(),
            provider: 'codex',
            model: 'gpt-6.2-sol',
            account: 'plus-fixture@example.com',
            callerKeyId: 'abcdef1234567890',
            requestId: 'resp_turn_2',
            status: 200,
            input: 800,
            output: 200,
            usd: null
          }
        )
        fs.writeFileSync(path.join(workspace, 'REPLY.md'), '# Codex auto group ok\n')
        return {detail: 'Codex 已完成'}
      }
    }
  )

  const cat = dispatcher.modelCatalog()
  assert.equal(cat.executors.codex.default_model, 'auto/gpt-6.2-sol')
  assert.ok(cat.executors.codex.options.some(o => o.value === 'auto/gpt-6.2-astra'))

  const task = ledger.tx(() => ledger.create({
    description: '验证 Codex 默认经 auto/gpt-6.2-sol 路由组调度',
    assignee: 'codex',
    lead: 'whale'
  }))
  const started = dispatcher.start(task.id)
  assert.equal(started.execution_model, 'auto/gpt-6.2-sol')
  await dispatcher.jobs.get(task.id).done

  assert.equal(issuedRoutes.length, 1)
  assert.equal(issuedRoutes[0].route.provider, 'auto')
  assert.equal(issuedRoutes[0].route.model, 'gpt-6.2-sol')
  assert.equal(issuedRoutes[0].route.account, '')
  assert.equal(activeCountDuringRun, 1, 'provider=auto 时仍正确计入 codex 并发池')

  const settled = dispatcher.view(ledger.task(task.id))
  assert.equal(settled.status, '待验收')
  assert.equal(settled.tokens_known, 2500)
  assert.equal(settled.execution_model, 'auto/gpt-6.2-sol')
  assert.equal(dispatcher.dashboard().unauthorized_charges, 0)

  // Manual selection of auto/gpt-6.2-astra also routes via Magpie auto group
  const manualTask = ledger.tx(() => ledger.create({
    description: '验证手动选择 auto/gpt-6.2-astra 路由组',
    assignee: 'codex',
    lead: 'whale',
    manual_model: 'auto/gpt-6.2-astra'
  }))
  dispatcher.start(manualTask.id)
  await dispatcher.jobs.get(manualTask.id).done
  assert.equal(issuedRoutes[1].route.provider, 'auto')
  assert.equal(issuedRoutes[1].route.model, 'gpt-6.2-astra')

  // Win worker runCodexWin passes --model auto/gpt-6.2-sol when route.provider === 'auto'
  const fakeCodexBin = path.join(tmpDir, 'fake-codex')
  fs.writeFileSync(fakeCodexBin, '#!/bin/sh\nexit 0\n', {mode: 0o755})
  const winCfg = normalizeWorkerConfig({
    tailscaleIp: '100.64.0.10',
    token: 't'.repeat(40),
    codexBinary: fakeCodexBin
  })
  assert.equal(winCfg.codexModel, 'auto/gpt-6.2-sol')
  let capturedWinArgs = null
  const winWs = path.join(tmpDir, 'win-ws')
  fs.mkdirSync(winWs, {recursive: true})
  await runCodexWin({
    cfg: winCfg,
    task: {task_id: 'w1', title: 'win auto test', assignee: 'codex'},
    workspace: winWs,
    cwd: winWs,
    route: {provider: 'auto', model: 'gpt-6.2-sol', kind: 'auto-group'},
    brief: 'ping',
    onLine: () => {},
    spawnRunner: async (_cmd, args) => {
      capturedWinArgs = args
      return {code: 0, stdout: 'ok', stderr: ''}
    }
  })
  const modelFlagIdx = capturedWinArgs.indexOf('--model')
  assert.equal(capturedWinArgs[modelFlagIdx + 1], 'auto/gpt-6.2-sol')

  const gradleKts = fs.readFileSync(path.join(repoRoot, 'android', 'app', 'build.gradle.kts'), 'utf8')
  assert.match(gradleKts, /versionCode\s*=\s*(?:3[8-9]|[4-9]\d)/)
  assert.match(gradleKts, /versionName\s*=\s*"0\.(?:10\.[6-9]|[1-9]\d\.\d+)"/)

  ledger.db.close()
})
