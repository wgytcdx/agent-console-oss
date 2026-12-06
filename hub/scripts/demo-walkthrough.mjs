#!/usr/bin/env node
import {spawn, execFileSync} from 'node:child_process'
import {randomBytes, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const serverEntry = path.resolve(__dirname, '../src/server.mjs')

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.local', '-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

export async function runMinimalDemo({keepOpen = false, quiet = false} = {}) {
  const log = (...args) => { if (!quiet) console.log(...args) }
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-minimal-demo-')))
  const hubHome = path.join(tmp, 'hub')
  const demoRepo = path.join(tmp, 'rate-limiter-demo')
  fs.mkdirSync(path.join(hubHome, 'data'), {recursive: true, mode: 0o700})
  fs.mkdirSync(path.join(hubHome, 'workspaces'), {recursive: true, mode: 0o700})
  fs.mkdirSync(path.join(demoRepo, 'src'), {recursive: true})
  fs.mkdirSync(path.join(demoRepo, 'test'), {recursive: true})

  // 1. Seed a real Git repository with an initially incomplete function & failing test
  git(demoRepo, 'init', '-b', 'main')
  fs.writeFileSync(path.join(demoRepo, 'package.json'), JSON.stringify({
    name: 'rate-limiter-demo',
    version: '0.1.0',
    type: 'module',
    scripts: {
      test: `${process.execPath} --test test/limiter.test.mjs`
    }
  }, null, 2) + '\n')
  fs.writeFileSync(path.join(demoRepo, 'src/limiter.mjs'), [
    'export function slidingWindowAllow(_timestamps, _nowMs, _windowMs, _limit) {',
    '  // TODO: implement sliding-window request limiter',
    '  return true',
    '}',
    ''
  ].join('\n'))
  fs.writeFileSync(path.join(demoRepo, 'test/limiter.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import {slidingWindowAllow} from '../src/limiter.mjs'",
    '',
    "test('blocks requests once window limit is reached and allows after expiry', () => {",
    '  const history = [1000, 1200, 1500]',
    '  assert.equal(slidingWindowAllow(history, 1800, 1000, 3).allowed, false)',
    '  assert.equal(slidingWindowAllow(history, 2300, 1000, 3).allowed, true)',
    '})',
    ''
  ].join('\n'))
  git(demoRepo, 'add', '-A')
  git(demoRepo, 'commit', '-m', 'chore: initial rate-limiter skeleton with failing test')
  const initialHead = git(demoRepo, 'rev-parse', '--short', 'HEAD').trim()

  // 2. Start isolated zero-dependency Hub (No Magpie, No Feishu, No Android, No API Key!)
  const token = randomBytes(24).toString('hex')
  fs.writeFileSync(path.join(hubHome, 'data/quota-policy.json'), JSON.stringify({
    automation: {dispatch: false, autoApprove: false, autoPublish: false}
  }, null, 2), {mode: 0o600})
  fs.writeFileSync(path.join(hubHome, 'config.json'), JSON.stringify({
    token,
    port: 42861,
    tailscaleIp: 'disabled',
    projectRoots: [tmp],
    externalAssets: {seedPreset: 'clean'},
    phase1: {admittedDshProviders: [], codexEnabled: false},
    phase2: {agyEnabled: false, sweepEnabled: false}
  }, null, 2), {mode: 0o600})

  const hubProc = spawn(process.execPath, [serverEntry], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      ...process.env,
      HUB_HOME: hubHome,
      HUB_UI_SMOKE: '1',
      AGENT_CONSOLE_MAGPIE_ENABLED: '0',
      AGENT_CONSOLE_DISABLE_AGY_PROBE: '1'
    }
  })

  let stderrBuf = ''
  hubProc.stderr.setEncoding('utf8').on('data', c => { stderrBuf += c })

  const cleanup = async () => {
    try { hubProc.kill('SIGTERM') } catch {}
    await new Promise(r => setTimeout(r, 120))
    try { fs.rmSync(tmp, {recursive: true, force: true}) } catch {}
  }

  try {
    const port = await new Promise((resolve, reject) => {
      hubProc.on('message', m => { if (m?.uiSmokePort) resolve(m.uiSmokePort) })
      hubProc.once('exit', code => reject(new Error(`Hub exited early (${code}): ${stderrBuf}`)))
    })
    const baseUrl = `http://127.0.0.1:${port}`
    const headers = {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}

    const api = async (method, p, body) => {
      const res = await fetch(`${baseUrl}${p}`, {
        method,
        headers,
        ...(body !== undefined ? {body: JSON.stringify(body)} : {})
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`)
        err.status = res.status
        err.data = data
        throw err
      }
      return data
    }

    const mcp = async (name, args = {}) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: randomUUID(),
          method: 'tools/call',
          params: {name, arguments: args}
        })
      })
      const payload = await res.json()
      if (payload.error) throw new Error(JSON.stringify(payload.error))
      const text = payload.result?.content?.[0]?.text || '{}'
      if (payload.result?.isError) throw new Error(text)
      return JSON.parse(text)
    }

    log('=== Agent Console 最小可复跑闭环演示（零 Magpie / 零飞书 / 零 Android / 零 API Key）===')
    log(`隔离工作目录: ${tmp}`)
    log(`本地 Hub 地址: ${baseUrl} (基线提交 ${initialHead})\n`)

    // Step 1: Health & local SQLite quota ledger check via MCP
    const healthSnap = await mcp('console_quotas_and_health', {target: 'quotas_ledger'})
    const quotaCount = Array.isArray(healthSnap) ? healthSnap.length : (healthSnap.quotas?.length ?? 0)
    log(`[1/5] 配额与服务自检通过: SQLite 本地账本就绪（配额条目 ${quotaCount} 项，免外部网关）`)

    // Step 2: Create coding task with blind A/B planning + read-only review + non-empty diff gate
    const created = await api('POST', '/tasks', {
      title: '实现滑动窗口限流函数 slidingWindowAllow 并通过边界单测',
      description: '完善 src/limiter.mjs 中的 slidingWindowAllow(timestamps, nowMs, windowMs, limit)，确保 test/limiter.test.mjs 全部通过。',
      acceptance_criteria: '1. 窗口内达到上限时拒绝请求；2. 过期记录滑出后恢复放行；3. 单测全绿。',
      assignee: 'codex',
      lead: 'whale',
      repository: demoRepo,
      spec: {delivery_requires_diff: true},
      blind: true,
      review: true,
      start_now: false
    })
    const taskId = created.id
    log(`[2/5] 已创建任务 #${taskId.slice(0, 8)}: 开启「双盲独立方案 + 强产物门禁 + 只读代码二审」`)

    // Step 3: Run A/B blind plans & synthesis over MCP, then prove empty-diff gate blocks fake completion!
    await mcp('collab_submit_job', {
      task_id: taskId,
      kind: 'plan-dsh',
      actor: 'dsh',
      content: '# 方案 A\n过滤 `(nowMs - windowMs, nowMs]` 区间内的有效时间戳，比较长度与 `limit`。'
    })
    await mcp('collab_submit_job', {
      task_id: taskId,
      kind: 'plan-codex',
      actor: 'codex',
      content: '# 方案 B\n返回 `{allowed, activeCount, retryAfterMs}` 结构化结果，保持纯函数零副作用。'
    })
    await mcp('collab_submit_job', {
      task_id: taskId,
      kind: 'merge',
      actor: 'dsh',
      content: '# 双盲汇总\n采用纯函数过滤窗口内请求并返回 `{allowed, activeCount}`。'
    })

    const claimed = await mcp('task_claim', {task_id: taskId, actor: 'codex'})
    const wtDir = claimed.worktree_path
    // Deliberately submit WITHOUT touching any code in wtDir -> MUST be blocked by delivery_requires_diff!
    await mcp('task_submit_result', {
      task_id: taskId,
      actor: 'codex',
      reply: '声称已完成修改，但实际上未改动任何源码文件。'
    })
    const afterEmptySubmit = await api('GET', `/tasks/${taskId}`)
    if (afterEmptySubmit.status !== '已分派') {
      throw new Error(`Expected empty-diff submission to be rejected back to 已分派, got ${afterEmptySubmit.status}`)
    }
    log(`[3/5] 交付门禁验证通过: 零代码改动的虚假交单已被硬拦截（状态退回「${afterEmptySubmit.status}」，主分支 main 保持干净）`)

    // Step 4: Re-claim isolated Git Worktree, write real implementation, pass delivery gate & read-only review!
    await mcp('task_claim', {task_id: taskId, actor: 'codex'})
    fs.writeFileSync(path.join(wtDir, 'src/limiter.mjs'), [
      'export function slidingWindowAllow(timestamps = [], nowMs = Date.now(), windowMs = 1000, limit = 10) {',
      '  const floor = nowMs - Math.max(1, Number(windowMs) || 1)',
      '  const active = timestamps.filter(ts => ts > floor && ts <= nowMs)',
      '  const allowed = active.length < limit',
      '  return { allowed, activeCount: active.length }',
      '}',
      ''
    ].join('\n'))

    await mcp('task_submit_result', {
      task_id: taskId,
      actor: 'codex',
      tokens: 1840,
      reply: '已在隔离分支 `agent-task/' + taskId.slice(0, 8) + '` 完成 `slidingWindowAllow` 实现并通过本地自测。'
    })
    await mcp('collab_submit_job', {
      task_id: taskId,
      kind: 'review',
      actor: 'codex-review',
      overwrite: true,
      blockers: [],
      suggestions: ['后续可支持返回 retryAfterMs 供响应头使用']
    })
    const readyTask = await api('GET', `/tasks/${taskId}`)
    if (readyTask.status !== '待验收') {
      throw new Error(`Expected task in 待验收 after valid diff + 0-blocker review, got ${readyTask.status}`)
    }
    log(`[4/5] 隔离 Worktree 编码与只读二审通过: 状态进入「${readyTask.status}」（0 阻断项，精确记账 ${readyTask.tokens_used} tokens）`)

    // Step 5: Human sign-off + automated Worktree unit test gate & fast-forward merge into main!
    await api('POST', `/tasks/${taskId}/review`, {
      decision: 'approve',
      note: '最小闭环验收通过',
      auto_release: false
    })
    const landed = await api('POST', `/tasks/${taskId}/land`, {
      wait: true,
      run_tests: true,
      auto_push: false,
      auto_reload: false
    })
    const finalHead = git(demoRepo, 'rev-parse', '--short', 'HEAD').trim()
    if (!landed.ok || !landed.landed || finalHead === initialHead) {
      throw new Error(`Expected Worktree test gate & merge to advance main, got ${JSON.stringify(landed)}`)
    }
    log(`[5/5] 验收合入闭环完成: 隔离分支单测门禁通过并合入 main (${initialHead} -> ${finalHead})\n`)

    if (keepOpen) {
      log(`Web 控制台保持运行中，可在浏览器打开查看完整血缘树、协作流水线与代码 Diff：`)
      log(`  地址: ${baseUrl}/`)
      log(`  配对口令: ${token}`)
      log(`按 Ctrl+C 退出并自动清理临时目录。`)
      await new Promise(resolve => {
        process.once('SIGINT', resolve)
        process.once('SIGTERM', resolve)
      })
    }

    const summary = {
      ok: true,
      taskId,
      initialHead,
      mergedHead: finalHead,
      emptyDeliveryBlocked: true,
      reviewBlockers: 0,
      tokensUsed: readyTask.tokens_used
    }
    if (!keepOpen) log('结果摘要:', JSON.stringify(summary))
    await cleanup()
    return summary
  } catch (err) {
    await cleanup()
    throw err
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const keepOpen = process.argv.includes('--keep-open')
  const quiet = process.argv.includes('--quiet')
  runMinimalDemo({keepOpen, quiet}).catch(err => {
    console.error('Demo 执行失败:', err.message || err)
    process.exitCode = 1
  })
}
