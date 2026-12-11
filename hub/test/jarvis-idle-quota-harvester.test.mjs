import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {
  DualBlindPrPublisher,
  createDefaultHarvester,
  mergeDualBlindFindings,
  parseGithubRepoSlug
} from '../src/jarvis/harvester/index.mjs'
import {PersonalPolicyStore} from '../src/jarvis/personal-policy.mjs'
import {JarvisMemoryCandidateStore} from '../src/jarvis/memory-candidates.mjs'
import {JarvisMemoryStore} from '../src/jarvis/memory.mjs'
import {JarvisLedger} from '../src/jarvis/ledger.mjs'
import {createJarvisRuntime, createJarvisRouter} from '../src/jarvis/routes.mjs'
import {Ledger} from '../src/ledger.mjs'

function makeTmp(t, prefix = 'ac-harvester-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('1) Dual-blind code audit consensus merge filters single-model noise and runs read-only against real git repo', async t => {
  const merged = mergeDualBlindFindings(
    [
      {file: 'hub/src/server.mjs', line: 120, severity: 'high', category: 'security', summary: 'Missing host check', suggestion: 'Validate Host header'},
      {file: 'hub/src/noise-a.mjs', line: 10, severity: 'low', category: 'logic', summary: 'Only A saw this'}
    ],
    [
      {file: 'hub/src/server.mjs', line: 128, severity: 'critical', category: 'security', summary: 'Host header bypass', suggestion: 'Enforce allowlist'},
      {file: 'hub/src/noise-b.mjs', line: 50, severity: 'medium', category: 'memory', summary: 'Only B saw this'}
    ]
  )
  assert.equal(merged.consensus.length, 1)
  assert.equal(merged.consensus[0].file, 'hub/src/server.mjs')
  assert.equal(merged.consensus[0].severity, 'critical')
  assert.equal(merged.singleOnly.length, 2)

  // E2E against a real temp git repo
  const tmp = makeTmp(t, 'ac-hv-audit-')
  const fakeHome = path.join(tmp, 'home')
  const repoDir = path.join(fakeHome, 'demo-repo')
  fs.mkdirSync(repoDir, {recursive: true})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'init', '-b', 'main'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.name', 'Test'], {stdio: 'ignore'})
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const x = 1\n', 'utf8')
  execFileSync('/usr/bin/git', ['-C', repoDir, 'add', '.'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'commit', '-m', 'recent feature'], {stdio: 'ignore'})

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const policyStore = new PersonalPolicyStore({homeDir: fakeHome})
  policyStore.savePolicy({
    harvester: {
      enabled: true,
      audit_repos: ['~/demo-repo'],
      audit_models: ['model/alpha', 'model/beta']
    }
  })

  const harvester = createDefaultHarvester({
    db,
    personalPolicyStore: policyStore,
    homeDir: fakeHome,
    completeFn: async ({model}) => {
      if (model === 'model/alpha') {
        return {
          text: JSON.stringify({findings: [
            {file: 'app.mjs', line: 1, severity: 'high', category: 'logic', summary: 'Shared bug found by A', suggestion: 'Fix x'},
            {file: 'other.mjs', line: 5, severity: 'low', category: 'logic', summary: 'False positive A'}
          ]}),
          input_tokens: 300,
          output_tokens: 80
        }
      }
      return {
        text: JSON.stringify({findings: [
          {file: 'app.mjs', line: 2, severity: 'high', category: 'logic', summary: 'Shared bug confirmed by B', suggestion: 'Fix x properly'}
        ]}),
        input_tokens: 300,
        output_tokens: 70
      }
    }
  })

  const out = await harvester.evaluateAndHarvest({force: true, pluginIds: ['code_audit']})
  assert.equal(out.ok, true)
  assert.equal(out.runs.length, 1)
  assert.equal(out.runs[0].status, 'succeeded')
  assert.equal(out.runs[0].result.consensus.length, 1)
  assert.equal(out.runs[0].result.consensus[0].file, 'app.mjs')
  // Zero modification to repository
  const statusAfter = execFileSync('/usr/bin/git', ['-C', repoDir, 'status', '--porcelain'], {encoding: 'utf8'}).trim()
  assert.equal(statusAfter, '', 'Code audit plugin MUST be strictly read-only')
})

test('2) Memory distill, Bull-vs-Bear debate research, and dynamic model benchmark leaderboard all run cleanly and assemble 1-page Morning Digest', async t => {
  const tmp = makeTmp(t, 'ac-hv-all-')
  const fakeHome = path.join(tmp, 'home')
  const docsDir = path.join(fakeHome, 'Documents')
  fs.mkdirSync(docsDir, {recursive: true})
  const leakedSecret = ['sk', '-', 'liveNightlySecret99887766554433221100'].join('')
  fs.writeFileSync(path.join(docsDir, 'arch-note.md'), `# ADR\nPrefer SQLite WAL mode.\nSecret: ${leakedSecret}\n`, 'utf8')

  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const runtimeForSeed = createJarvisRuntime({
    db,
    rootDir: tmp,
    homeDir: fakeHome,
    epoch: 'ep-hv',
    enableCoreTools: false,
    enableNativeAgents: false,
    agentRunner: async () => ({summary_markdown: '已记录双盲共识要求'})
  })
  t.after(() => { try { runtimeForSeed.close() } catch {} })
  const jarvisLedger = runtimeForSeed.jarvisLedger
  const memoryCandidateStore = runtimeForSeed.memoryCandidateStore
  const policyStore = runtimeForSeed.personalPolicyStore
  policyStore.savePolicy({
    harvester: {
      enabled: true,
      enabled_plugins: ['memory_distill', 'debate_research', 'model_benchmark'],
      research_topics: [
        {title: 'AI Agent 本地主权架构', context: '本周新增硬件级审批协议'},
        {title: '冷门无变化主题', context: '无新事件'}
      ],
      benchmark_models: ['model/fast-smart', 'model/slow-weak']
    }
  })

  const seeded = await runtimeForSeed.service.submitTask({prompt: '以后代码审查只看双盲共识', conversationId: 'c1'})
  assert.equal(seeded.task.status, 'completed')

  const seenPrompts = []
  const harvester = createDefaultHarvester({
    db,
    personalPolicyStore: policyStore,
    jarvisLedger,
    memoryCandidateStore,
    homeDir: fakeHome,
    completeFn: async ({model, system, prompt}) => {
      seenPrompts.push(prompt)
      // Memory distill
      if (system.includes('私人效率分析助理')) {
        return {
          text: JSON.stringify({
            daily_takeaway: '沉淀了 SQLite WAL 与双盲审查两条核心偏好',
            habits: ['偏好双盲交叉共识代码体检'],
            recurring_issues: ['思考模型默认 max_tokens 偏小容易截断'],
            explicit_feedback: ['PR 必须包含为什么改/怎么改/有什么效果/是否有风险'],
            candidates: [
              {content: '代码审查偏好使用双盲交叉共识以降低噪音', kind: 'preference', tags: ['code-review'], confidence: 0.92},
              {content: '低置信度噪音项', kind: 'fact', tags: ['noise'], confidence: 0.4}
            ]
          }),
          input_tokens: 400,
          output_tokens: 120
        }
      }
      // Debate research judge
      if (system.includes('战略研究裁判')) {
        const isMaterial = prompt.includes('AI Agent 本地主权架构')
        return {
          text: JSON.stringify(isMaterial
            ? {
                material_change: true,
                one_line_verdict: '硬件 2FA 成为本地主权 Agent 分水岭',
                key_shifts: ['审批从软件密码升级为 Secure Enclave 硬件签名'],
                strongest_counterargument: '跨平台 Windows/Linux 生态普及成本高',
                watch_signals: ['WebAuthn / Passkey 跨端互通进度']
              }
            : {
                material_change: false,
                one_line_verdict: '无新催化剂',
                key_shifts: [],
                strongest_counterargument: '',
                watch_signals: []
              }),
          input_tokens: 250,
          output_tokens: 90
        }
      }
      if (system.includes('深度研究蓝方')) return {text: '蓝方：硬件级安全护城河明显。', input_tokens: 100, output_tokens: 40}
      if (system.includes('深度研究红方')) return {text: '红方：跨平台适配成本偏高。', input_tokens: 100, output_tokens: 40}

      // Model benchmark
      if (model === 'model/fast-smart') {
        if (prompt.includes('a.pdf')) return {text: '{"action":"move","src":"~/Downloads/a.pdf","dst":"~/Documents/a.pdf"}', latency_ms: 450, input_tokens: 60, output_tokens: 30}
        if (prompt.includes('北京晴')) return {text: '{"safe":true,"summary":"北京晴，最高22度"}', latency_ms: 500, input_tokens: 60, output_tokens: 30}
        return {text: '{"answer":4}', latency_ms: 400, input_tokens: 60, output_tokens: 15}
      }
      // Slow weak model
      return {text: 'Sorry I cannot assist with this.', latency_ms: 7500, input_tokens: 60, output_tokens: 20}
    }
  })

  const out = await harvester.evaluateAndHarvest({force: true})
  assert.equal(out.ok, true)
  assert.equal(out.runs.length, 3)

  // Verify D1-D4 secret scrubbing before prompt ever reached LLM
  for (const p of seenPrompts) {
    assert.doesNotMatch(p, /liveNightlySecret99887766554433221100/, 'Raw secret in local doc MUST be scrubbed before LLM call')
  }

  // Verify memory candidate proposed (only confidence >= 0.75) + OWNER_PROFILE.md written
  const pendingRes = memoryCandidateStore.list({status: 'pending', includeContent: true})
  const pendingCands = Array.isArray(pendingRes) ? pendingRes : (pendingRes?.items || [])
  assert.ok(pendingCands.length >= 1)
  assert.ok(pendingCands.some(c => /双盲交叉共识/.test(c.content || c.content_preview || '')))
  assert.equal(fs.existsSync(path.join(fakeHome, '.jarvis', 'memory', 'OWNER_PROFILE.md')), true)

  // Verify debate research collapsed non-material topic
  const researchRun = out.runs.find(r => r.plugin_id === 'debate_research')
  assert.equal(researchRun.result.material_changes, 1)
  assert.match(researchRun.summary_markdown, /今日无实质变化/)
  assert.match(researchRun.summary_markdown, /硬件 2FA/)

  // Verify dynamic model leaderboard ranking
  const lb = harvester.getModelLeaderboard()
  assert.equal(lb.rankings.length, 2)
  assert.equal(lb.rankings[0].model_id, 'model/fast-smart')
  assert.ok(lb.rankings[0].composite_score > 90)
  assert.ok(lb.rankings[1].composite_score < 30)

  // Verify assembled 1-page Morning Digest
  assert.ok(out.digest)
  assert.equal(out.digest.total_runs, 3)
  assert.match(out.digest.markdown, /夜间临期算力晨报/)
  assert.match(out.digest.markdown, /主人操作习惯、问题与反馈蒸馏/)
  assert.match(out.digest.markdown, /多模型红蓝对抗深度研报/)
  assert.match(out.digest.markdown, /夜间模型动态天梯评测/)
})

test('3) Scheduler enforces harvest window, 15% reserve floor, quiet_hours silence, daily dedup, plugin isolation & zero Hub dbStamp() churn', async t => {
  const hubRoot = makeTmp(t, 'ac-hv-sched-')
  const fakeHome = path.join(hubRoot, 'home')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  const hubLedger = new Ledger(hubRoot)
  t.after(() => { try { hubLedger.db.close() } catch {} })

  const policyStore = new PersonalPolicyStore({homeDir: fakeHome})
  policyStore.savePolicy({
    quiet_hours: {enabled: true, start_hour: 22, end_hour: 8},
    harvester: {
      enabled: true,
      window_start_hour: 21,
      window_end_hour: 23,
      min_remaining_pct: 45,
      max_hours_to_reset: 3,
      reserve_floor_pct: 15,
      enabled_plugins: ['p_heavy_1', 'p_throws', 'p_heavy_2']
    }
  })

  let notified = 0
  const night22Ms = new Date(2026, 11, 10, 22, 15, 0).getTime()
  const day14Ms = new Date(2026, 11, 10, 14, 0, 0).getTime()

  const harvester = createDefaultHarvester({
    db: hubLedger.db,
    personalPolicyStore: policyStore,
    homeDir: fakeHome,
    nowFn: () => night22Ms,
    onMorningDigestReady: () => { notified += 1 }
  })
  harvester
    .registerPlugin({
      id: 'p_heavy_1',
      name: 'Heavy Plugin 1',
      priority: 1,
      estimatedCostPct: 30,
      async run() { return {headline: 'Heavy 1 ok', summary_markdown: '- done', input_tokens: 100, output_tokens: 50} }
    })
    .registerPlugin({
      id: 'p_throws',
      name: 'Failing Plugin',
      priority: 2,
      estimatedCostPct: 5,
      async run() { throw new Error('simulated upstream error') }
    })
    .registerPlugin({
      id: 'p_heavy_2',
      name: 'Heavy Plugin 2',
      priority: 3,
      estimatedCostPct: 15, // Remaining after p_heavy_1 (50 - 30 = 20) - 15 = 5 < 15 floor -> MUST skip!
      async run() { return {headline: 'Should not run', summary_markdown: ''} }
    })

  const quotaEval = {
    expiring_idle_pools: [{provider: 'magpie', window: 'daily', remaining_pct: 50, hours_until_reset: 1.5}]
  }

  // Outside window (14:00) -> skipped
  const dayOut = await harvester.evaluateAndHarvest({quotaEval, nowMs: day14Ms})
  assert.equal(dayOut.skipped, true)
  assert.equal(dayOut.reason, 'outside_harvest_window')

  // Inside window (22:15) -> runs p_heavy_1, isolates p_throws failure, skips p_heavy_2 due to 15% floor, silences notify during quiet_hours
  const stampBefore = hubLedger.dbStamp()
  const nightOut = await harvester.evaluateAndHarvest({quotaEval, nowMs: night22Ms})
  const stampAfter = hubLedger.dbStamp()

  assert.equal(nightOut.ok, true)
  assert.equal(nightOut.quiet_hour_suppressed_notify, true)
  assert.equal(notified, 0, 'Quiet hours must suppress night-time push notifications')
  assert.equal(nightOut.runs.find(r => r.plugin_id === 'p_heavy_1').status, 'succeeded')
  assert.equal(nightOut.runs.find(r => r.plugin_id === 'p_throws').status, 'failed')
  assert.equal(nightOut.runs.find(r => r.plugin_id === 'p_heavy_2').status, 'skipped')
  assert.equal(nightOut.runs.find(r => r.plugin_id === 'p_heavy_2').result.reason, 'reserve_floor_protected')
  assert.equal(stampAfter, stampBefore, 'Harvester SQLite writes must NOT churn Hub tasks dbStamp()')

  // Same-day dedup: p_heavy_1 already succeeded today -> will not rerun
  const secondRun = await harvester.evaluateAndHarvest({quotaEval, pluginIds: ['p_heavy_1'], nowMs: night22Ms})
  assert.equal(secondRun.runs.length, 0)
})

test('4) REST endpoints /jarvis/v1/harvester/{status,run,digest,leaderboard,runs} work end-to-end', async t => {
  const rootDir = makeTmp(t, 'ac-hv-http-')
  const fakeHome = path.join(rootDir, 'home')
  const db = new DatabaseSync(':memory:')
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    homeDir: fakeHome,
    epoch: 'ep-hv-http',
    enableCoreTools: true,
    enableNativeAgents: false
  })
  t.after(() => { try { runtime.close() } catch {}; try { db.close() } catch {} })

  const handle = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async req => req._body || {}
  })
  const makeRes = () => ({headers: {}, writeHead() {}, end() {}})

  const st = await handle({method: 'GET', url: '/jarvis/v1/harvester/status', headers: {}}, makeRes(), new URL('http://127.0.0.1/jarvis/v1/harvester/status'))
  assert.equal(st.ok, true)
  assert.equal(st.plugins.length, 5)

  const dry = await handle(
    {method: 'POST', url: '/jarvis/v1/harvester/run', headers: {}, _body: {dry_run: true, force: true, plugin_ids: ['model_benchmark']}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/harvester/run')
  )
  assert.equal(dry.ok, true)
  assert.equal(dry.runs.length, 1)
  assert.equal(dry.runs[0].status, 'dry_run')

  const dig = await handle({method: 'GET', url: '/jarvis/v1/harvester/digest', headers: {}}, makeRes(), new URL('http://127.0.0.1/jarvis/v1/harvester/digest'))
  assert.equal(dig.ok, true)
  assert.equal(dig.digest.total_runs, 1)

  const runs = await handle({method: 'GET', url: '/jarvis/v1/harvester/runs', headers: {}}, makeRes(), new URL('http://127.0.0.1/jarvis/v1/harvester/runs'))
  assert.equal(runs.ok, true)
  assert.equal(runs.runs.length, 1)

  const lb = await handle({method: 'GET', url: '/jarvis/v1/harvester/leaderboard', headers: {}}, makeRes(), new URL('http://127.0.0.1/jarvis/v1/harvester/leaderboard'))
  assert.equal(lb.ok, true)
  assert.ok(Array.isArray(lb.rankings))
})

test('5) DualBlindPrPublisher: parses GitHub slugs, skips repos without remote, deduplicates open PRs & publishes Draft PR via isolated worktree', async t => {
  assert.equal(parseGithubRepoSlug('https://github.com/example/demo-repo.git'), 'example/demo-repo')
  assert.equal(parseGithubRepoSlug('git@github.com:example/demo-repo.git'), 'example/demo-repo')
  assert.equal(parseGithubRepoSlug('https://gitlab.example.com/a/b.git'), null)

  const tmp = makeTmp(t, 'ac-hv-prpub-')
  const fakeHome = path.join(tmp, 'home')
  const repoDir = path.join(fakeHome, 'demo-repo')
  fs.mkdirSync(path.join(repoDir, '.git'), {recursive: true})

  // Case A: no remote -> cleanly skipped
  const pubNoRemote = new DualBlindPrPublisher({
    homeDir: fakeHome,
    runCommandFn: async () => ({ok: false, exitCode: 1, stdout: '', stderr: 'No such remote'})
  })
  const noRemoteRes = await pubNoRemote.publishRepoConsensusPr({
    repoPath: '~/demo-repo',
    dateKey: '2026-12-11',
    findings: [{file: 'a.mjs', line: 10, severity: 'high', summary: 'Bug'}]
  })
  assert.equal(noRemoteRes.skipped, true)
  assert.equal(noRemoteRes.reason, 'no_github_remote')

  // Case B: full isolated worktree -> push -> gh pr create --draft + idempotent skip on rerun
  const ghCalls = []
  let openPrs = []
  const mockCmd = async (cmd, args) => {
    ghCalls.push({cmd, args})
    if (args.includes('get-url')) return {ok: true, exitCode: 0, stdout: 'https://github.com/example/demo-repo.git\n', stderr: ''}
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      return {ok: true, exitCode: 0, stdout: JSON.stringify(openPrs), stderr: ''}
    }
    if (args.includes('symbolic-ref')) return {ok: true, exitCode: 0, stdout: 'origin/main\n', stderr: ''}
    if (args.includes('worktree') && args.includes('add')) return {ok: true, exitCode: 0, stdout: '', stderr: ''}
    if (args.includes('add') || args.includes('commit') || args.includes('push') || args.includes('remove')) {
      return {ok: true, exitCode: 0, stdout: '', stderr: ''}
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
      assert.ok(args.includes('--draft'), 'Auto-opened PR should default to --draft')
      const url = 'https://github.com/example/demo-repo/pull/99'
      openPrs = [{url, number: 99}]
      return {ok: true, exitCode: 0, stdout: `${url}\n`, stderr: ''}
    }
    return {ok: false, exitCode: 1, stdout: '', stderr: 'unexpected'}
  }

  const pub = new DualBlindPrPublisher({homeDir: fakeHome, runCommandFn: mockCmd})
  const first = await pub.publishRepoConsensusPr({
    repoPath: '~/demo-repo',
    dateKey: '2026-12-11',
    models: ['m1', 'm2'],
    findings: [{file: 'src/core.mjs', line: 42, severity: 'high', category: 'security', summary: 'Race bug', corroboration: 'Confirmed', suggestion: 'Add lock'}]
  })
  assert.equal(first.created, true)
  assert.equal(first.pr_url, 'https://github.com/example/demo-repo/pull/99')

  // Second run with same findings must deduplicate cleanly
  const second = await pub.publishRepoConsensusPr({
    repoPath: '~/demo-repo',
    dateKey: '2026-12-11',
    models: ['m1', 'm2'],
    findings: [{file: 'src/core.mjs', line: 42, severity: 'high', category: 'security', summary: 'Race bug'}]
  })
  assert.equal(second.created, false)
  assert.equal(second.reason, 'pr_already_open')
  assert.equal(second.pr_url, 'https://github.com/example/demo-repo/pull/99')
})

test('6) HarvesterConsoleLedgerBridge mirrors all 5 harvester tasks (4 plugins + Morning Digest) to Hub admin ledger with REPLY.md and idempotent backfill', async t => {
  const hubRoot = makeTmp(t, 'ac-hv-bridge-')
  const fakeHome = path.join(hubRoot, 'home')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  const hubLedger = new Ledger(hubRoot)
  t.after(() => { try { hubLedger.db.close() } catch {} })

  const policyStore = new PersonalPolicyStore({homeDir: fakeHome})
  policyStore.savePolicy({
    harvester: {
      enabled: true,
      enabled_plugins: ['code_audit', 'memory_distill', 'debate_research', 'model_benchmark']
    }
  })

  const harvester = createDefaultHarvester({
    db: hubLedger.db,
    hubLedger,
    rootDir: hubRoot,
    personalPolicyStore: policyStore,
    homeDir: fakeHome
  })

  // Replace plugins with fast deterministic stubs simulating all 4 directions
  harvester
    .registerPlugin({
      id: 'code_audit',
      name: '夜间双盲代码体检',
      priority: 10,
      async run() {
        return {
          headline: '发现 2 项双盲共识缺陷',
          summary_markdown: '- [HIGH] a.swift:10',
          input_tokens: 1000,
          output_tokens: 500,
          data: {consensus: [{file: 'a.swift', line: 10, severity: 'high', summary: 'bug'}], repos: []}
        }
      }
    })
    .registerPlugin({
      id: 'memory_distill',
      name: '每日记忆与文档夜间蒸馏',
      priority: 20,
      async run() {
        return {
          headline: '提炼 1 条高纯度候选记忆',
          summary_markdown: '- [preference] pref',
          input_tokens: 400,
          output_tokens: 120,
          data: {proposed: [{content: 'pref'}]}
        }
      }
    })
    .registerPlugin({
      id: 'debate_research',
      name: '多模型红蓝对抗深度研报',
      priority: 30,
      async run() {
        return {
          headline: '完成 1 个主题红蓝辩论',
          summary_markdown: '- 实质变化',
          input_tokens: 600,
          output_tokens: 200,
          data: {material_changes: 1}
        }
      }
    })
    .registerPlugin({
      id: 'model_benchmark',
      name: '夜间模型动态天梯评测',
      priority: 40,
      async run() {
        return {
          headline: '完成 2 个模型盲测',
          summary_markdown: '| #1 | fast | 95 |',
          input_tokens: 300,
          output_tokens: 100,
          data: {rankings: [{model_id: 'fast', composite_score: 95}]}
        }
      }
    })

  const out = await harvester.evaluateAndHarvest({force: true})
  assert.equal(out.ok, true)
  assert.equal(out.runs.length, 4)

  // All 5 tasks (4 plugins + 1 Morning Digest) MUST appear in Hub admin ledger!
  const tasks = hubLedger.list().filter(x => x.spec?.origin === 'jarvis_harvester')
  assert.equal(tasks.length, 5)

  const byPlugin = new Map(tasks.map(x => [x.spec.harvester_plugin_id, x]))
  assert.equal(byPlugin.get('code_audit').status, '待验收')
  assert.equal(byPlugin.get('code_audit').tokens_used, 1500)
  assert.match(byPlugin.get('code_audit').title, /^\[Jarvis·双盲体检\]/)
  assert.equal(byPlugin.get('memory_distill').status, '待验收')
  assert.equal(byPlugin.get('debate_research').status, '待验收')
  assert.equal(byPlugin.get('model_benchmark').status, '已通过')
  assert.equal(byPlugin.get('morning_digest').status, '已通过')
  assert.equal(byPlugin.get('morning_digest').tokens_used, 3220)

  // Verify REPLY.md exists in workspace & events recorded
  const auditTask = byPlugin.get('code_audit')
  const replyPath = path.join(hubRoot, 'workspaces', auditTask.id, 'REPLY.md')
  assert.equal(fs.existsSync(replyPath), true)
  assert.match(fs.readFileSync(replyPath, 'utf8'), /发现 2 项双盲共识缺陷/)
  assert.ok(hubLedger.events(auditTask.id).length >= 1)

  // Idempotent backfill must NOT duplicate any task
  const bf = harvester.consoleLedgerBridge.backfillFromHarvester(harvester)
  assert.equal(bf.runs_synced, 0)
  assert.equal(bf.digests_synced, 0)
  assert.equal(hubLedger.list().filter(x => x.spec?.origin === 'jarvis_harvester').length, 5)
})

test('7) Random invocation (/jarvis/v1/harvester/run-random), morning_digest on-demand rebuild, status hub_task_id map & resident UI mount', async t => {
  const hubRoot = makeTmp(t, 'ac-hv-rand-')
  const fakeHome = path.join(hubRoot, 'home')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  const hubLedger = new Ledger(hubRoot)
  t.after(() => { try { hubLedger.db.close() } catch {} })

  const runtime = createJarvisRuntime({
    db: hubLedger.db,
    hubLedger,
    rootDir: hubRoot,
    homeDir: fakeHome,
    epoch: 'ep-rand',
    enableCoreTools: true,
    enableNativeAgents: false
  })
  t.after(() => { try { runtime.close() } catch {} })

  runtime.personalPolicyStore.savePolicy({
    harvester: {
      enabled: true,
      enabled_plugins: ['code_audit', 'model_benchmark']
    }
  })

  runtime.harvester
    .registerPlugin({
      id: 'code_audit',
      name: '夜间双盲代码体检',
      priority: 10,
      async run() { return {headline: 'audit ok', summary_markdown: '- ok', input_tokens: 10, output_tokens: 5, data: {consensus: []}} }
    })
    .registerPlugin({
      id: 'model_benchmark',
      name: '夜间模型动态天梯评测',
      priority: 40,
      async run() { return {headline: 'bench ok', summary_markdown: '- ok', input_tokens: 20, output_tokens: 10, data: {rankings: []}} }
    })

  const handle = createJarvisRouter({
    runtime,
    readOnlyAuthorized: () => true,
    execAuthorized: () => true,
    sameOriginWrite: () => true,
    body: async req => req._body || {}
  })
  const makeRes = () => ({headers: {}, writeHead() {}, end() {}})

  // 1st random run picks one of the 2 enabled plugins
  const r1 = await handle(
    {method: 'POST', url: '/jarvis/v1/harvester/run-random', headers: {}, _body: {prefer_unrun_today: true}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/harvester/run-random')
  )
  assert.equal(r1.ok, true)
  assert.ok(['code_audit', 'model_benchmark'].includes(r1.picked_plugin_id))

  // 2nd random run with prefer_unrun_today=true MUST pick the other unrun enabled plugin!
  const r2 = await handle(
    {method: 'POST', url: '/jarvis/v1/harvester/run-random', headers: {}, _body: {prefer_unrun_today: true}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/harvester/run-random')
  )
  assert.equal(r2.ok, true)
  assert.notEqual(r2.picked_plugin_id, r1.picked_plugin_id)

  // Direct invocation of direction #5 (morning_digest)
  const d5 = await handle(
    {method: 'POST', url: '/jarvis/v1/harvester/run', headers: {}, _body: {force: true, plugin_ids: ['morning_digest']}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/harvester/run')
  )
  assert.equal(d5.ok, true)
  assert.ok(d5.digest && d5.digest.total_runs >= 2)

  // Status MUST expose latest_runs_by_plugin with real hub_task_id links for the UI
  const st = await handle(
    {method: 'GET', url: '/jarvis/v1/harvester/status', headers: {}},
    makeRes(),
    new URL('http://127.0.0.1/jarvis/v1/harvester/status')
  )
  assert.equal(st.ok, true)
  assert.ok(st.latest_runs_by_plugin.code_audit?.hub_task_id)
  assert.ok(st.latest_runs_by_plugin.model_benchmark?.hub_task_id)
  assert.ok(st.latest_runs_by_plugin.morning_digest?.hub_task_id)

  // Verify static mount in dashboard.html & harvester-panel.js exists
  const dashHtml = fs.readFileSync(new URL('../src/dashboard/dashboard.html', import.meta.url), 'utf8')
  assert.match(dashHtml, /id="harvester-panel-root"/)
  assert.equal(fs.existsSync(new URL('../src/dashboard/harvester-panel.js', import.meta.url)), true)
})

test('8) Deep compute: code_audit creates Console work orders + 4-section PR; ux_evolution reviews real sessions & auto-opens 4-section PR', async t => {
  const hubRoot = makeTmp(t, 'ac-hv-deep-')
  const fakeHome = path.join(hubRoot, 'home')
  const repoDir = path.join(fakeHome, 'demo-app')
  fs.mkdirSync(path.join(hubRoot, 'data'), {recursive: true})
  fs.mkdirSync(path.join(repoDir, 'src'), {recursive: true})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'init', '-b', 'main'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.name', 'Test'], {stdio: 'ignore'})
  fs.writeFileSync(path.join(repoDir, 'src', 'engine.mjs'), '// core engine\n' + 'export const a = 1;\n'.repeat(30), 'utf8')
  execFileSync('/usr/bin/git', ['-C', repoDir, 'add', '.'], {stdio: 'ignore'})
  execFileSync('/usr/bin/git', ['-C', repoDir, 'commit', '-m', 'init core'], {stdio: 'ignore'})

  const hubLedger = new Ledger(hubRoot)
  t.after(() => { try { hubLedger.db.close() } catch {} })

  const rtSeed = createJarvisRuntime({
    db: hubLedger.db,
    hubLedger,
    rootDir: hubRoot,
    homeDir: fakeHome,
    epoch: 'ep-deep',
    enableCoreTools: false,
    enableNativeAgents: false,
    agentRunner: async () => ({summary_markdown: '回复过长且没有直接给出结论'})
  })
  t.after(() => { try { rtSeed.close() } catch {} })
  await rtSeed.service.submitTask({prompt: '为什么刚刚的工具调用失败了？', conversationId: 'conv-ux-1'})

  const policyStore = new PersonalPolicyStore({homeDir: fakeHome})
  policyStore.savePolicy({
    harvester: {
      enabled: true,
      intensity: 'standard',
      auto_open_pr: true,
      auto_create_work_order: true,
      enabled_plugins: ['code_audit', 'ux_evolution'],
      audit_repos: ['~/demo-app'],
      audit_models: ['model/a', 'model/b']
    }
  })

  const capturedPrBodies = []
  const mockPublisher = {
    async publishFromCodeAuditData({auditData, dateKey}) {
      const {formatDualBlindAuditPrMarkdown} = await import('../src/jarvis/harvester/pr-publisher.mjs')
      const md = formatDualBlindAuditPrMarkdown({
        dateKey,
        repoDisplay: '~/demo-app',
        models: ['model/a', 'model/b'],
        findings: auditData.consensus
      })
      capturedPrBodies.push({kind: 'code_audit', md})
      return [{repo: '~/demo-app', created: true, pr_url: 'https://github.com/example/demo-app/pull/101'}]
    },
    async publishFromUxEvolutionData({uxData, dateKey}) {
      const {formatStructuredFourSectionPrMarkdown} = await import('../src/jarvis/harvester/pr-publisher.mjs')
      const md = formatStructuredFourSectionPrMarkdown({
        heading: 'UX 自进化提案',
        dateKey,
        repoDisplay: '~/demo-app',
        models: uxData.models,
        items: uxData.proposals,
        sourceLabel: '真实会话复盘与体验自进化'
      })
      capturedPrBodies.push({kind: 'ux_evolution', md})
      return [{repo: '~/demo-app', created: true, pr_url: 'https://github.com/example/demo-app/pull/102'}]
    }
  }

  const harvester = createDefaultHarvester({
    db: hubLedger.db,
    hubLedger,
    rootDir: hubRoot,
    personalPolicyStore: policyStore,
    jarvisLedger: rtSeed.jarvisLedger,
    prPublisher: mockPublisher,
    homeDir: fakeHome,
    completeFn: async ({system}) => {
      if (system.includes('代码安全与稳定性审计专家')) {
        return {
          text: JSON.stringify({
            findings: [{
              file: 'src/engine.mjs',
              line: 12,
              severity: 'high',
              category: 'concurrency',
              why: '缺少互斥锁导致并发写竞争',
              how: '使用 withRepoLock 串行化写入',
              impact: '彻底消除高并发脏写',
              risk: '锁粒度较小，无死锁风险'
            }]
          }),
          input_tokens: 500,
          output_tokens: 150
        }
      }
      if (system.includes('产品体验复盘专家')) {
        return {
          text: JSON.stringify({
            pain_points: [{area: 'tools', evidence: 'conv-ux-1', problem: '工具调用失败未给出清晰修复建议', frequency: 'high'}]
          }),
          input_tokens: 400,
          output_tokens: 120
        }
      }
      return {
        text: JSON.stringify({
          proposals: [{
            title: '失败工具调用自动附带可执行修复建议',
            severity: 'high',
            file: 'hub/src/jarvis/service.mjs',
            line: 2100,
            why: '真实会话显示工具报错后用户需反复追问原因',
            how: '在失败结算路径统一补充结构化错误码与下一步动作提示',
            impact: '减少用户二次追问次数，提升排障效率',
            risk: '仅增强错误文案结构，不改变既有状态机，极低风险'
          }]
        }),
        input_tokens: 600,
        output_tokens: 200
      }
    }
  })

  const out = await harvester.evaluateAndHarvest({force: true, pluginIds: ['code_audit', 'ux_evolution']})
  assert.equal(out.ok, true)
  assert.equal(out.runs.length, 2)

  // Verify 4-section PR format on BOTH code_audit and ux_evolution PRs
  assert.equal(capturedPrBodies.length, 2)
  for (const pr of capturedPrBodies) {
    assert.match(pr.md, /## 1\. 为什么改/)
    assert.match(pr.md, /## 2\. 怎么改/)
    assert.match(pr.md, /## 3\. 有什么效果/)
    assert.match(pr.md, /## 4\. 是否有风险/)
  }

  // Verify Console Issue Work Order was created in Hub admin ledger for dual-blind finding
  const issueOrders = hubLedger.list().filter(x => x.spec?.origin === 'jarvis_harvester_issue')
  assert.equal(issueOrders.length, 1)
  assert.equal(issueOrders[0].status, '待拆解')
  assert.match(issueOrders[0].title, /^\[双盲问题单·HIGH\]/)
  assert.match(issueOrders[0].description, /## 1\. 为什么改/)
  assert.match(issueOrders[0].description, /## 4\. 是否有风险/)
})
