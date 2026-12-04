import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {listExternalAssets, registerExternalAsset, deleteExternalAsset} from '../src/external-assets.mjs'
import {formatWebhookPayload, sendPluggableWebhook} from '../src/webhook-notify.mjs'
import {initializeHubWorkspace} from '../scripts/setup.mjs'
import {inspectOnboardingStatus} from '../src/onboarding.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..')

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address()
      srv.close(err => err ? reject(err) : resolve(port))
    })
    srv.on('error', reject)
  })
}

async function waitUntil(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 80))
  }
  throw new Error('Timeout waiting for condition')
}

test('Setup wizard, clean externalAssets preset, pluggable quotas/assets/webhooks & custom CLI/Webhook agents', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'console-pluggable-')))
  const initRes = initializeHubWorkspace({hubRoot: tmp, port: 43999})
  assert.equal(initRes.created, true)
  const st = fs.statSync(initRes.cfgPath)
  assert.equal(st.mode & 0o077, 0, 'config.json must be mode 0600')
  assert.equal(initRes.cfg.externalAssets.seedPreset, 'clean')

  const ledger = new Ledger(tmp, () => {}, {cfg: initRes.cfg})
  try {
    // 1. Clean preset starts with 0 personal external assets, supports dynamic register + delete
    assert.equal(listExternalAssets(ledger.db, {includeExpired: true}).length, 0)
    const regAsset = registerExternalAsset(ledger.db, {
      id: 'team-gpu-pack',
      category: 'compute',
      name: '团队算力体验包',
      provider: 'custom-cloud',
      total: 100,
      remaining: 80,
      unit: 'hours'
    })
    assert.equal(regAsset.id, 'team-gpu-pack')
    assert.equal(listExternalAssets(ledger.db).length, 1)
    deleteExternalAsset(ledger.db, 'team-gpu-pack')
    assert.equal(listExternalAssets(ledger.db).length, 0)

    // 2. Pluggable quota_accounts upsert & delete (protecting built-in seeds)
    assert.equal(ledger.quotas().length, 7)
    const customQuota = ledger.upsertQuotaAccount({
      id: 'my-team-pool',
      name: '团队专属额度池',
      provider: 'openai-team',
      hourly_limit: 50000,
      weekly_limit: 500000
    })
    assert.equal(customQuota.id, 'my-team-pool')
    assert.equal(ledger.quotas().length, 8)
    assert.throws(() => ledger.deleteQuotaAccount('whale'), /系统基础额度账户/)
    ledger.deleteQuotaAccount('my-team-pool')
    assert.equal(ledger.quotas().length, 7)

    // 3. Generic pluggable Webhook formatting & signed delivery
    assert.ok(formatWebhookPayload('slack', {title: 'T', text: 'B'}).text.includes('*T*'))
    assert.ok(formatWebhookPayload('discord', {title: 'T', text: 'B'}).content.includes('**T**'))
    assert.equal(formatWebhookPayload('feishu', {title: 'T', text: 'B'}).msg_type, 'text')

    let receivedWebhookHeaders = null
    let receivedWebhookBody = null
    const hookSrv = http.createServer(async (req, res) => {
      let raw = ''
      for await (const c of req) raw += c
      receivedWebhookHeaders = req.headers
      receivedWebhookBody = JSON.parse(raw)
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end('{"ok":true}')
    })
    await new Promise(r => hookSrv.listen(0, '127.0.0.1', r))
    const hookPort = hookSrv.address().port
    try {
      const whRes = await sendPluggableWebhook({
        notifications: {
          webhook: {
            enabled: true,
            url: `http://127.0.0.1:${hookPort}/alert`,
            format: 'json',
            secret: 'local-hmac-secret'
          }
        }
      }, {event: 'test_alert', title: '测试告警', text: '链路正常'})
      assert.equal(whRes.sent, true)
      assert.equal(receivedWebhookBody.event, 'test_alert')
      assert.match(receivedWebhookHeaders['x-agent-console-signature'] || '', /^sha256=[0-9a-f]{64}$/)

      // 4. Custom CLI Agent & Disabled Built-in Agent
      const cliScript = path.join(tmp, 'my-cli-agent.mjs')
      fs.writeFileSync(cliScript, [
        'import fs from "node:fs"',
        'let input = ""',
        'for await (const c of process.stdin) input += c',
        'fs.writeFileSync(process.env.AGENT_CONSOLE_REPLY_FILE, "# CLI 个人智能体交付\\n\\n已读取任务字节数：" + input.length + "\\n")',
        'console.log("CLI agent completed")'
      ].join('\n'), {mode: 0o755})

      ledger.plugins.upsertAgent({
        id: 'local-cli-bot',
        name: '本地脚本智能体',
        driver: 'cli',
        config: {command: process.execPath, args: [cliScript]}
      })
      ledger.plugins.setDisabledBuiltins(['grok'])

      const dispatcher = new Dispatcher(ledger, initRes.cfg, () => {}, {root: tmp})
      const blockedTask = ledger.create({title: '测试已停用内置角色', description: '测试', assignee: 'grok'})
      assert.throws(() => dispatcher.start(blockedTask.id), {code: 'agent_disabled'})

      const cliTask = ledger.create({title: '测试自定义 CLI 智能体', description: '请输出交付回执', assignee: 'local-cli-bot'})
      dispatcher.start(cliTask.id)
      await waitUntil(() => ledger.task(cliTask.id).status === '待验收', 6000)
      const replyContent = fs.readFileSync(path.join(tmp, 'workspaces', cliTask.id, 'REPLY.md'), 'utf8')
      assert.match(replyContent, /CLI 个人智能体交付/)

      // 5. Onboarding diagnostic report contains zero raw secrets
      const obReport = inspectOnboardingStatus({
        cfg: initRes.cfg,
        root: tmp,
        ledger,
        dispatcher,
        repoRootHint: '/Users/example/agent-console'
      })
      assert.equal(obReport.ok, true)
      assert.equal(obReport.agent_prompts.length, 4)
      assert.ok(!JSON.stringify(obReport).includes(initRes.cfg.token), 'Onboarding report must never leak admin token')
    } finally {
      await new Promise(r => hookSrv.close(r))
    }
  } finally {
    ledger.db.close()
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})

test('Live Hub E2E: Zero-Gateway Pure MCP Multi-Agent Collaboration (Blind Plan A/B + Merge + Worker Claim/Gate/Submit + Read-Only Review)', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-collab-e2e-')))
  const port = await getFreePort()
  const initRes = initializeHubWorkspace({hubRoot: tmp, port})

  // Create a clean temporary Git repository for isolated worktree verification
  const sampleRepo = path.join(tmp, 'sample-project')
  fs.mkdirSync(sampleRepo, {recursive: true})
  execFileSync('git', ['init', '-b', 'main'], {cwd: sampleRepo})
  execFileSync('git', ['config', 'user.name', 'Test Bot'], {cwd: sampleRepo})
  execFileSync('git', ['config', 'user.email', 'bot@example.local'], {cwd: sampleRepo})
  fs.writeFileSync(path.join(sampleRepo, 'README.md'), '# Sample Project\n')
  execFileSync('git', ['add', 'README.md'], {cwd: sampleRepo})
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], {cwd: sampleRepo})

  // Explicitly ensure no local proprietary CLIs or Magpie gateway are enabled
  const cfgPath = path.join(tmp, 'config.json')
  const testCfg = {
    ...initRes.cfg,
    port,
    projectRoots: [tmp],
    phase1: {codexEnabled: false, codexRepositories: [sampleRepo], admittedDshProviders: []},
    phase2: {agyEnabled: false, sweepEnabled: false}
  }
  fs.writeFileSync(cfgPath, JSON.stringify(testCfg, null, 2) + '\n', {mode: 0o600})

  const serverProc = spawn(process.execPath, [path.join(repoRoot, 'hub', 'src', 'server.mjs')], {
    env: {...process.env, HUB_HOME: tmp},
    stdio: ['ignore', 'pipe', 'pipe']
  })

  try {
    const mcpUrl = `http://127.0.0.1:${port}/mcp`
    await waitUntil(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
          headers: {Authorization: `Bearer ${testCfg.token}`}
        })
        return r.status === 200
      } catch {
        return false
      }
    }, 8000)

    // 0. Root URL GET / MUST serve HTML dashboard directly (never 401 JSON), and /api/console/session sets port-scoped cookie
    const rootRes = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(rootRes.status, 200, 'GET / must serve 200 dashboard HTML without auth')
    assert.match(rootRes.headers.get('content-type') || '', /text\/html/i)
    assert.match(await rootRes.text(), /<!doctype html>/i)

    const sessionRes = await fetch(`http://127.0.0.1:${port}/api/console/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        Host: `127.0.0.1:${port}`
      },
      body: JSON.stringify({token: testCfg.token})
    })
    assert.equal(sessionRes.status, 200)
    const setCookies = sessionRes.headers.getSetCookie()
    assert.ok(setCookies.some(c => c.startsWith(`console_exec_${port}=`)), 'Must issue port-isolated exec cookie')
    // Even if generic console_exec has another port's stale token, port-scoped cookie keeps this port authenticated!
    const portCookieOnly = setCookies.find(c => c.startsWith(`console_exec_${port}=`)).split(';')[0]
    const meWithStaleGeneric = await fetch(`http://127.0.0.1:${port}/api/console/me`, {
      headers: {Cookie: `console_exec=stale_other_port_cookie; ${portCookieOnly}`}
    }).then(r => r.json())
    assert.equal(meWithStaleGeneric.authenticated, true)
    assert.equal(meWithStaleGeneric.mode, 'exec')

    let rpcId = 1
    const mcpRpc = async (method, params = {}, actor = 'mcp-orchestrator') => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${testCfg.token}`,
          'Content-Type': 'application/json',
          'X-Console-Actor': actor
        },
        body: JSON.stringify({jsonrpc: '2.0', id: rpcId++, method, params})
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const mcpTool = async (name, args = {}, actor = 'mcp-orchestrator') => {
      const rpc = await mcpRpc('tools/call', {name, arguments: args}, actor)
      assert.equal(rpc.result?.isError, false, rpc.result?.content?.[0]?.text)
      return JSON.parse(rpc.result.content[0].text)
    }

    // 1. Protocol capabilities, prompts & resources over HTTP /mcp
    const expectedPkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
    const initRpc = await mcpRpc('initialize', {protocolVersion: '2024-11-05'})
    assert.equal(initRpc.result.serverInfo.version, expectedPkgVersion)
    assert.ok(initRpc.result.capabilities.prompts)
    assert.ok(initRpc.result.capabilities.resources)

    const toolsList = await mcpRpc('tools/list')
    assert.equal(toolsList.result.tools.length, 19)

    const promptGet = await mcpRpc('prompts/get', {name: 'personal-worker', arguments: {agent_id: 'my-coder'}})
    assert.match(promptGet.result.messages[0].content.text, /my-coder/)

    const resRead = await mcpRpc('resources/read', {uri: 'console://onboarding/status'})
    const parsedOb = JSON.parse(resRead.result.contents[0].text)
    assert.equal(parsedOb.ok, true)

    // 2. Register Personal Agent "my-coder" via MCP plugin_manage
    const regAgent = await mcpTool('plugin_manage', {
      operation: 'upsert_agent',
      payload: {
        id: 'my-coder',
        name: '个人智能体 Coder',
        driver: 'mcp-worker',
        supports_lead: true,
        supports_code: true
      }
    }, 'my-coder')
    assert.equal(regAgent.agent.id, 'my-coder')

    // 3. Create task assigned to "my-coder" and enable Blind Plan + Read-Only Review
    const task = await mcpTool('console_create_task', {
      title: '实现问候模块并完成双盲二审',
      description: '在仓库中新增 hello.mjs 导出 greet() 函数，并通过双盲设计与只读代码二审。',
      acceptance_criteria: '仓库包含 hello.mjs 且审查零阻断通过',
      lead: 'my-coder',
      assignee: 'my-coder',
      repository: sampleRepo,
      start_now: false
    }, 'mcp-lead')

    await mcpTool('collab_configure', {
      task_id: task.id,
      blind: true,
      review: true
    }, 'mcp-lead')

    // 4. Launch Blind Plan stage & submit Plan A + Plan B over MCP (zero local CLI required!)
    const launchedPlan = await mcpTool('collab_launch', {
      task_id: task.id,
      stage: 'plan'
    }, 'mcp-lead')
    assert.equal(launchedPlan.jobs.length, 2)

    await mcpTool('collab_submit_job', {
      task_id: task.id,
      kind: 'plan-dsh',
      content: '### 方案 A（架构视角）\n在根目录创建 `hello.mjs`，导出纯函数 `greet(name)`，零外部依赖。'
    }, 'planner-a')

    await mcpTool('collab_submit_job', {
      task_id: task.id,
      kind: 'plan-codex',
      content: '### 方案 B（稳健视角）\n创建 `hello.mjs`，对空参默认回退 `world`，保持 ESM 纯净导出。'
    }, 'planner-b')

    // 5. Launch Merge stage, inspect packet, and submit Merge synthesis over MCP
    await mcpTool('collab_launch', {task_id: task.id, stage: 'merge'}, 'mcp-lead')
    const planPacket = await mcpTool('collab_get_packet', {task_id: task.id}, 'mcp-lead')
    assert.equal(planPacket.plans.length, 2)
    assert.match(planPacket.plans[0].reply, /方案 A/)
    assert.match(planPacket.plans[1].reply, /方案 B/)

    await mcpTool('collab_submit_job', {
      task_id: task.id,
      kind: 'merge',
      content: '1. 新增 ESM 模块 `hello.mjs`；\n2. 默认参数 `name = "world"` 返回 `Hello, ${name}!`。'
    }, 'merger-agent')

    // 6. Dispatch main task -> Personal Agent claims via task_claim, reports progress, asks gate question, resumes & submits!
    await mcpTool('console_task_action', {task_id: task.id, action: 'dispatch'}, 'mcp-lead')

    const claimed = await mcpTool('task_claim', {assignee: 'my-coder'}, 'my-coder')
    assert.equal(claimed.claimed, true)
    assert.equal(claimed.task.id, task.id)
    assert.match(claimed.brief, /双盲方案汇总/)
    assert.ok(claimed.worktree_path && fs.existsSync(claimed.worktree_path), 'Isolated Git worktree must be prepared')

    await mcpTool('task_report_progress', {
      task_id: task.id,
      summary: '已读取双盲汇总结论，准备写入 hello.mjs'
    }, 'my-coder')

    // Raise a gate question & answer it
    const asked = await mcpTool('task_ask_question', {
      task_id: task.id,
      question: '是否允许在导出函数中保留默认参数 world？',
      reason: '对齐方案 B 边界约定'
    }, 'my-coder')
    assert.equal(asked.task.waiting_on, '待门禁确认')

    await mcpTool('console_task_action', {
      task_id: task.id,
      action: 'answer-question',
      payload: {decision: 'approve', note: '同意保留默认参数 world'}
    }, 'mcp-lead')

    const reclaimed = await mcpTool('task_claim', {task_id: task.id}, 'my-coder')
    assert.match(fs.readFileSync(path.join(reclaimed.workspace, 'QUESTION_ANSWER.md'), 'utf8'), /同意保留默认参数/)

    // Write code change inside isolated Git worktree and submit deliverable
    fs.writeFileSync(
      path.join(reclaimed.worktree_path, 'hello.mjs'),
      'export function greet(name = "world") {\n  return `Hello, ${name}!`\n}\n'
    )

    const submittedMain = await mcpTool('task_submit_result', {
      task_id: task.id,
      reply: '## 交付说明\n已在隔离 Worktree 完成 `hello.mjs` 实现并通过自检。',
      tokens: 1280
    }, 'my-coder')
    assert.equal(submittedMain.status, '待验收')
    assert.equal(submittedMain.tokens_known, 1280)

    // 7. Launch Read-Only Code Second Review, fetch Git Diff review packet, and submit zero-blocker verdict over MCP!
    await mcpTool('collab_launch', {
      task_id: task.id,
      stage: 'review',
      checks: '已验证 ESM 导出与默认参数行为'
    }, 'reviewer-agent')

    const revPacket = await mcpTool('collab_get_packet', {task_id: task.id}, 'reviewer-agent')
    assert.ok(revPacket.review_packet?.text.includes('export function greet'), 'Review packet must include real Git worktree diff')

    const revSubmitted = await mcpTool('collab_submit_job', {
      task_id: task.id,
      kind: 'review',
      blockers: [],
      suggestions: ['后续可补充单元测试用例']
    }, 'reviewer-agent')
    assert.equal(revSubmitted.collaboration.next_guide?.action_key, 'approve')

    // 8. Final approval succeeds cleanly!
    const approved = await mcpTool('console_task_action', {
      task_id: task.id,
      action: 'review',
      payload: {decision: 'approve', note: '双盲与 MCP 代码二审全链路验证通过', auto_release: false}
    }, 'mcp-lead')
    assert.equal(approved.status, '已通过')
  } finally {
    serverProc.kill('SIGTERM')
    await new Promise(r => serverProc.once('exit', r))
    fs.rmSync(tmp, {recursive: true, force: true})
  }
})
