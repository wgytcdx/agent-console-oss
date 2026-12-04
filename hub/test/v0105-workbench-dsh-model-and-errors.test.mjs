import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {extractSseDeltaPreview,summarizeDshSessionEntry} from '../src/adapters/dsh-run.mjs'
import {summarizeTestGateFailure} from '../src/self-iterate.mjs'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')
const androidUiDir = path.join(repoRoot, 'android', 'app', 'src', 'main', 'java', 'local', 'agentconsole')

test('v0.10.5：工作台下拉双栏动态等高对齐（解决左栏固定减 178px 导致底部高低错位）', () => {
  const css = fs.readFileSync(path.join(dashDir, 'dashboard.css'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')

  assert.match(css, /\.workbench\{[^}]*--wb-pane-h:calc\(100dvh - var\(--wb-sticky-top,178px\) - var\(--main-pad-b,32px\)\)/)
  assert.match(css, /\.wb-sidebar\{[^}]*min-height:var\(--wb-pane-h\);max-height:var\(--wb-pane-h\)/)
  assert.match(css, /\.wb-main>\.detail-pane>\.detail-card\{flex:1;align-content:start;min-height:var\(--wb-pane-h\)\}/)
  assert.match(js, /function syncWorkbenchPaneHeight\(\)/)
  assert.match(js, /wb\.style\.setProperty\('--wb-sticky-top',nextVal\)/)
})

test('v0.10.5：DSH 会话实时日志提取（session.v4.jsonl 步骤/工具/思考/进展 + SSE 流式增量预览）', () => {
  const roots = ['/Users/demo/repo', '/Users/demo/ws']

  const assistantEntries = summarizeDshSessionEntry({
    type: 'assistant/message',
    seq: 15,
    data: {
      step: 2,
      message: {
        role: 'assistant',
        content: [
          {type: 'reasoning', text: '先检查工作台布局样式。定位左右高度差异原因。'},
          {type: 'text', text: '已找到左侧边栏高度计算偏差，准备读取详情样式。'}
        ]
      }
    }
  }, {roots})

  assert.equal(assistantEntries.length, 2)
  assert.match(assistantEntries[0].log, /^\[步骤 2\] \[思考\] 先检查工作台布局样式/)
  assert.equal(assistantEntries[0].progress, false)
  assert.match(assistantEntries[1].log, /^\[步骤 2\] \[进展\] 已找到左侧边栏高度计算偏差/)
  assert.equal(assistantEntries[1].progress, true)

  const writeCall = summarizeDshSessionEntry({
    type: 'tool/call',
    seq: 18,
    data: {
      step: 3,
      name: 'write',
      arguments: JSON.stringify({path: '/Users/demo/repo/design/checklist.html', content: '<html></html>'})
    }
  }, {roots})
  assert.equal(writeCall.length, 1)
  assert.equal(writeCall[0].log, '[步骤 3] [修改文件] design/checklist.html')
  assert.equal(writeCall[0].progress, true)

  const sseSample = [
    'data: {"choices":[{"index":0,"delta":{"content":"正在生成视觉走查"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{"content":"确认清单 HTML…"},"finish_reason":null}]}'
  ].join('\n')
  assert.equal(extractSseDeltaPreview(sseSample), '正在生成视觉走查确认清单 HTML…')
})

test('v0.10.5：任务模型目录、手动指派模型路由（默认选中不变）与运行态清晰透出当前模型名', async t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-v0105-model-'))
  fs.mkdirSync(path.join(tmpRoot, 'data'), {recursive: true})
  fs.mkdirSync(path.join(tmpRoot, 'logs'), {recursive: true})
  fs.mkdirSync(path.join(tmpRoot, 'workspaces'), {recursive: true})
  t.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}))

  const ledger = new Ledger(tmpRoot)
  let capturedRoute = null
  let resolveRun = null
  const runStarted = new Promise(r => { resolveRun = r })

  const mockSource = {
    directory: null,
    live: [],
    usage: () => [],
    refresh: async () => {},
    snapshot: () => ({
      collected_at: new Date().toISOString(),
      providers: [
        {id: 'raccoon', name: 'Raccoon', models: ['sn-glm-5-3-flash', 'sn-kimi-k3-1-pro'], off: false},
        {id: 'carbon-bridge', name: '谷歌Carbon桥', models: [], off: false},
        {id: 'codex', name: 'Codex', models: ['gpt-6.2-sol', 'gpt-6.2-astra'], off: false}
      ],
      rows: [
        {
          provider: 'raccoon',
          account: 'demo-user',
          account_id: 'acc-raccoon',
          availability: 'verified',
          healthy: true,
          windows: [{name: 'Daily pool', pool: 'daily', remaining_pct: 80, duration_seconds: 86400, provider_read_at: new Date().toISOString()}],
          expiring_batches: []
        }
      ]
    })
  }

  const dispatcher = new Dispatcher(ledger, {
    token: 't-exec',
    readOnlyToken: 't-ro',
    phase1: {codexEnabled: true, admittedDshProviders: ['raccoon']},
    phase2: {agyEnabled: true}
  }, () => {}, {
    root: tmpRoot,
    source: mockSource,
    dshHealth: () => true,
    gateway: {
      issue: async (runId, route) => ({id: 'abcdef0123456789', key: 'sk-test-' + runId + '-' + route.model}),
      revoke: async () => true
    },
    executor: async ({route, log}) => {
      capturedRoute = route
      log(`模拟执行 ${route.provider}/${route.model}`)
      resolveRun()
      await new Promise(r => setTimeout(r, 40))
      return {requests: 1, detail: 'DSH 返回结果'}
    }
  })

  // 1) Model catalog keeps current default selected model unchanged while exposing bridge & manual models
  const catalog = dispatcher.modelCatalog()
  assert.equal(catalog.executors.whale.default_model, 'raccoon/sn-glm-5-3-flash')
  assert.ok(catalog.executors.whale.options.some(o => o.value === 'carbon-bridge/gemini-4-carbon'))
  assert.ok(catalog.executors.gemini.options.some(o => o.value === 'antigravity/gemini-4-carbon-high'))
  assert.equal(catalog.executors.codex.default_model, 'auto/gpt-6.2-sol')

  // 2) Default task creation (manual_model omitted/blank) keeps default routing unchanged
  const defaultTask = ledger.tx(() => ledger.create({
    description: '默认选模不变校验',
    assignee: 'whale',
    lead: 'whale'
  }))
  const preDefaultView = dispatcher.view(defaultTask)
  assert.equal(preDefaultView.manual_model, null)
  assert.equal(preDefaultView.execution_model, 'raccoon/sn-glm-5-3-flash')
  assert.equal(preDefaultView.model_source, 'default')

  // 3) Manual model assignment routes directly to carbon-bridge/gemini-4-carbon and exposes execution_model while running!
  const manualTask = ledger.tx(() => ledger.create({
    description: '手动指定 carbon-bridge/gemini-4-carbon 视觉走查',
    assignee: 'whale',
    lead: 'whale',
    manual_model: 'carbon-bridge/gemini-4-carbon'
  }))
  const preManualView = dispatcher.view(manualTask)
  assert.equal(preManualView.manual_model, 'carbon-bridge/gemini-4-carbon')
  assert.equal(preManualView.execution_model, 'carbon-bridge/gemini-4-carbon')
  assert.equal(preManualView.model_source, 'manual')

  const runningView = dispatcher.start(manualTask.id)
  assert.equal(runningView.status, '执行中')
  assert.equal(runningView.execution_model, 'carbon-bridge/gemini-4-carbon')
  assert.match(runningView.blocker_detail, /DSH 正在运行 · 当前模型 carbon-bridge\/gemini-4-carbon/)

  await runStarted
  assert.equal(capturedRoute?.provider, 'carbon-bridge')
  assert.equal(capturedRoute?.model, 'gemini-4-carbon')
  assert.equal(capturedRoute?.manual, true)
  await dispatcher.jobs.get(manualTask.id)?.done

  const settledView = dispatcher.view(ledger.task(manualTask.id))
  assert.equal(settledView.execution_model, 'carbon-bridge/gemini-4-carbon')

  // 4) Switching executor automatically clears stale incompatible manual_model
  const switched = ledger.tx(() => {
    const t2 = ledger.create({description: '改派清理旧模型', assignee: 'gemini', manual_model: 'antigravity/gemini-4-carbon-high'})
    return ledger.assign(t2.id, 'codex')
  })
  assert.equal(switched.spec.manual_model, undefined)

  ledger.db.close()
})

test('v0.10.5：落仓单测门禁失败摘要提取（剥离冗长 ok 通过项，精准提取 not ok 失败用例与位置）及双端同步校验', () => {
  const sampleTap = [
    'TAP version 13',
    '# Subtest: 实际 DSH Node 22 按会话 ID 使用受控模型并解析流式回复',
    'not ok 9 - 实际 DSH Node 22 按会话 ID 使用受控模型并解析流式回复',
    '  ---',
    '  duration_ms: 10089.24',
    "  type: 'test'",
    "  location: '/Users/example/agent-console/hub/test/dsh-run.test.mjs:22:1'",
    '  error: |-',
    '    DSH 未完成：SIGKILL',
    '  ...',
    ...Array.from({length: 80}, (_, idx) => `# Subtest: 通过项 ${idx + 10}\nok ${idx + 10} - 通过项 ${idx + 10}\n  ---\n  duration_ms: 12.3\n  ...`),
    '1..92',
    '# tests 92',
    '# pass 91',
    '# fail 1'
  ].join('\n')

  const summary = summarizeTestGateFailure(sampleTap, '')
  assert.match(summary, /统计：共 92 项 · 通过 91 项 · 失败 1 项/)
  assert.match(summary, /• 失败用例 #9：实际 DSH Node 22 按会话 ID 使用受控模型并解析流式回复/)
  assert.match(summary, /位置 hub\/test\/dsh-run\.test\.mjs:22:1/)
  assert.match(summary, /原因：DSH 未完成：SIGKILL/)
  assert.doesNotMatch(summary, /ok 85 - 通过项/)

  const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')
  const composerKt = fs.readFileSync(path.join(androidUiDir, 'Composer.kt'), 'utf8')
  const pagesKt = fs.readFileSync(path.join(androidUiDir, 'Pages.kt'), 'utf8')
  const gradleKts = fs.readFileSync(path.join(repoRoot, 'android', 'app', 'build.gradle.kts'), 'utf8')

  assert.match(html, /id="c-model"/, 'Web 新建任务提供执行模型选择器')
  assert.match(js, /function renderReleaseErrorBox\(rawError\)/, 'Web 合并报错采用结构化可读面板渲染')
  assert.match(composerKt, /val manualModel: String = ""/, 'Android 新建任务支持手动指派模型且默认保持为空自动优选')
  assert.match(pagesKt, /fun formatAndroidReleaseError\(/, 'Android 合并报错支持结构化精简展示')
  assert.match(gradleKts, /versionCode\s*=\s*(?:3[7-9]|[4-9]\d)/, 'Android versionCode >= 37')
  assert.match(gradleKts, /versionName\s*=\s*"0\.(?:10\.[5-9]|[1-9]\d\.\d+)"/, 'Android versionName >= 0.10.5')
})
