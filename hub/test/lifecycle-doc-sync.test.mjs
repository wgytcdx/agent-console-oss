import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {Ledger, agents} from '../src/ledger.mjs'
import {
  Dispatcher,
  LIFECYCLE_DOC_FILENAME,
  buildLifecycleDocBrief,
  hasLifecycleDoc
} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {defaultPolicy} from '../src/quota-policy.mjs'
import {grokModel} from '../src/adapters/grok.mjs'
import {defaultImageModel} from '../src/adapters/cloudbase-image.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('TASK_LIFECYCLE.md 与 AGENTS.md 保持最新代码基线对齐并包含开发前后必读更新规范', () => {
  const lifecyclePath = path.join(repoRoot, LIFECYCLE_DOC_FILENAME)
  const agentsMdPath = path.join(repoRoot, 'AGENTS.md')
  assert.equal(fs.existsSync(lifecyclePath), true, '根目录必须存在 TASK_LIFECYCLE.md')

  const doc = fs.readFileSync(lifecyclePath, 'utf8')
  const agentsMd = fs.readFileSync(agentsMdPath, 'utf8')

  // 1. 开发前查看 + 开发后核对更新要求在两份根文档均明确声明
  assert.match(doc, /开发前（先查看）/)
  assert.match(doc, /开发后（再确认并更新）/)
  assert.match(agentsMd, /TASK_LIFECYCLE\.md/)
  assert.match(agentsMd, /开发前（先查看）/)
  assert.match(agentsMd, /开发后（再确认并同步更新）/)

  // 2. 同时包含 Mermaid 思维导图与全链路表格
  assert.match(doc, /```mermaid\s+flowchart LR/)
  assert.match(doc, /```mermaid\s+flowchart TD/)
  assert.match(doc, /全链路参与方、运行通道与默认\/升档\/备选模型总表/)
  assert.match(doc, /完整任务处理流程场景与分支项全景表/)

  // 3. 覆盖 ledger.mjs 全部内部 agent ID，防止新增/改名角色后漏更文档
  for (const ag of agents) {
    assert.equal(doc.includes(`\`${ag}\``), true, `TASK_LIFECYCLE.md 应涵盖参与方 agent ID: ${ag}`)
  }

  // 4. 覆盖核心默认模型与升档模型，防止切换默认模型后漏更文档
  const expectedModels = [
    defaultPolicy.roleModels.codex[0].model,
    defaultPolicy.roleModels.gemini[0].model,
    defaultPolicy.roleModels.claude[0].model,
    defaultPolicy.dshAutoFallback.model,
    grokModel,
    defaultImageModel,
    'hy-vision-2.0-instruct'
  ]
  for (const mdl of expectedModels) {
    assert.equal(doc.includes(mdl), true, `TASK_LIFECYCLE.md 应涵盖核心默认模型: ${mdl}`)
  }

  // 5. 覆盖 quota-policy.mjs 核心策略开关
  for (const key of ['reconcileRemoteUsage', 'autoReleaseOnApprove', 'automation', 'agyGate', 'readiness', 'breaker', 'deadLetter', 'fairQueue', 'autoSweep']) {
    assert.equal(doc.includes(key), true, `TASK_LIFECYCLE.md 应涵盖全局策略开关: ${key}`)
  }
})

test('含 TASK_LIFECYCLE.md 的仓库在派发主任务与双盲方案时自动注入开发前后必读与更新要求', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-lifecycle-doc-'))
  try {
    const hubHome = path.join(tmp, 'hub')
    fs.mkdirSync(path.join(hubHome, 'data'), {recursive: true, mode: 0o700})
    fs.mkdirSync(path.join(hubHome, 'logs'), {recursive: true, mode: 0o700})
    fs.mkdirSync(path.join(hubHome, 'workspaces'), {recursive: true, mode: 0o700})

    const repoWithDoc = path.join(tmp, 'repo-with-doc')
    const repoPlain = path.join(tmp, 'repo-plain')
    for (const dir of [repoWithDoc, repoPlain]) {
      fs.mkdirSync(dir, {recursive: true})
      execFileSync('/usr/bin/git', ['-C', dir, 'init', '-b', 'main'])
      fs.writeFileSync(path.join(dir, 'index.js'), 'export const ok = 1\n')
    }
    fs.writeFileSync(path.join(repoWithDoc, LIFECYCLE_DOC_FILENAME), '# Lifecycle\n')
    for (const dir of [repoWithDoc, repoPlain]) {
      execFileSync('/usr/bin/git', ['-C', dir, 'add', '.'])
      execFileSync('/usr/bin/git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=t@local', 'commit', '-m', 'init'])
    }

    assert.equal(hasLifecycleDoc(repoWithDoc), true)
    assert.equal(hasLifecycleDoc(repoPlain), false)
    assert.equal(hasLifecycleDoc('C:\\work\\agent-console', {executionNode: 'win'}), true)

    let capturedWithDoc = ''
    let capturedPlain = ''
    const cfg = {
      token: 'x'.repeat(32),
      readOnlyToken: 'y'.repeat(32),
      port: 42861,
      phase1: {admittedDshProviders: ['workbuddy'], codexEnabled: true, codexRepositories: [repoWithDoc, repoPlain]},
      phase2: {agyEnabled: true, codexFullRouting: true}
    }
    const ledger = new Ledger(hubHome)
    const fakeSnapshot = () => ({
      collected_at: new Date().toISOString(),
      providers: [{id: 'workbuddy', off: false, models: ['deepseek-v4.1-flash']}],
      rows: [{
        provider: 'workbuddy',
        account: 'wb',
        account_id: 'wb-1',
        availability: 'verified',
        healthy: true,
        windows: [{name: '5h', pool: 'daily', duration_seconds: 18000, remaining_pct: 80, resets_at_utc: new Date(Date.now() + 7200000).toISOString()}]
      }]
    })
    const dispatcher = new Dispatcher(ledger, cfg, () => {}, {
      root: hubHome,
      source: {snapshot: fakeSnapshot, usage: () => [], live: [], probes: {}, refresh: async () => {}},
      gateway: {
        issue: async (runId) => ({id: 'deadbeef1234', key: 'k-' + runId, expiresAt: new Date(Date.now() + 1800000).toISOString()}),
        revoke: async () => {}
      },
      dshHealth: () => true,
      executor: async ({task, workspace, brief}) => {
        if (task.repository === repoWithDoc) capturedWithDoc = brief
        if (task.repository === repoPlain) capturedPlain = brief
        fs.writeFileSync(path.join(workspace, 'REPLY.md'), '# Done\n')
        return {error: false, detail: 'ok'}
      }
    })
    const collab = (dispatcher.collaboration = new Collaboration(ledger, dispatcher, cfg))

    const t1 = ledger.create({title: '迭代控制台', description: '新增门禁', acceptance_criteria: '单测通过', assignee: 'dsh', repository: repoWithDoc})
    dispatcher.start(t1.id)
    await dispatcher.jobs.get(t1.id)?.done
    assert.match(capturedWithDoc, /TASK_LIFECYCLE\.md/)
    assert.match(capturedWithDoc, /开发前（先查看）/)
    assert.match(capturedWithDoc, /开发后（再确认并更新）/)

    const t2 = ledger.create({title: '普通项目开发', description: '改样式', acceptance_criteria: '构建通过', assignee: 'dsh', repository: repoPlain})
    dispatcher.start(t2.id)
    await dispatcher.jobs.get(t2.id)?.done
    assert.equal(capturedPlain.includes(LIFECYCLE_DOC_FILENAME), false, '不含 TASK_LIFECYCLE.md 的普通仓库不注入该专属段落')

    // 验证双盲方案子任务同样注入先读与同步更新提示
    const t3 = ledger.create({title: '双盲架构设计', description: '调整状态机', acceptance_criteria: '输出方案', assignee: 'dsh', repository: repoWithDoc})
    collab.configure(t3.id, {blind: true, review: true})
    const launched = collab.launch(t3.id, 'plan')
    for (const j of launched.jobs) {
      const jt = ledger.task(j.id)
      assert.match(jt.description, /TASK_LIFECYCLE\.md/)
    }

    assert.equal(buildLifecycleDocBrief({task_type: 'image', repository: repoWithDoc, assignee: 'dsh'}), '')
    await dispatcher.stop()
    ledger.db.close()
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})
