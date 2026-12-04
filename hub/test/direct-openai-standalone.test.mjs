import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher, redact} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {MagpieSource} from '../src/magpie-sync.mjs'
import {landTaskWorktree} from '../src/self-iterate.mjs'

async function waitUntil(pred, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await pred()
    if (val) return val
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('waitUntil timed out')
}

test('Route B Standalone Direct OpenAI-compatible mode: zero-Magpie Worktree coding -> codex-review -> approve & land', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-direct-oss-')))
  t.after(() => fs.rmSync(tmp, {recursive: true, force: true}))

  // 1. Initialize an isolated Git repository with a real node --test suite
  const repoDir = path.join(tmp, 'sample-repo')
  fs.mkdirSync(repoDir, {recursive: true})
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], {stdio: 'ignore'})
  fs.writeFileSync(path.join(repoDir, 'math.mjs'), 'export const add = (a, b) => a + b\n')
  fs.writeFileSync(path.join(repoDir, 'math.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import {add, multiply} from './math.mjs'",
    "test('math ops', () => { assert.equal(add(2, 3), 5); assert.equal(multiply(3, 4), 12) })"
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'sample-repo',
    type: 'module',
    scripts: {test: `${process.execPath} --test math.test.mjs`}
  }, null, 2) + '\n')
  execFileSync('git', ['-C', repoDir, 'add', '-A'], {stdio: 'ignore'})
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=OSS', '-c', 'user.email=oss@example.com', 'commit', '-m', 'init'], {stdio: 'ignore'})

  // 2. Start a mock OpenAI-compatible /v1/chat/completions server
  const requests = []
  const mockApi = http.createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw || '{}')
    requests.push({url: req.url, auth: req.headers.authorization, body})

    const sys = String(body.messages?.[0]?.content || '')
    const isReview = sys.includes('codex-review')
    const toolMsgs = (body.messages || []).filter(m => m.role === 'tool')

    let message
    if (isReview) {
      message = {
        role: 'assistant',
        content: JSON.stringify({blockers: [], suggestions: ['建议后续补充负数边界测试']})
      }
    } else if (toolMsgs.length === 0) {
      message = {
        role: 'assistant',
        content: '正在读取现有 math.mjs 文件…',
        tool_calls: [{
          id: 'call_read_1',
          type: 'function',
          function: {name: 'read_file', arguments: JSON.stringify({path: 'math.mjs'})}
        }]
      }
    } else if (toolMsgs.length === 1) {
      message = {
        role: 'assistant',
        content: '正在补充 multiply 导出函数…',
        tool_calls: [{
          id: 'call_write_1',
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'math.mjs',
              content: 'export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n'
            })
          }
        }]
      }
    } else {
      message = {
        role: 'assistant',
        content: '已在隔离 Git Worktree 中补齐 `multiply(a, b)` 实现并通过契约核对。'
      }
    }

    res.writeHead(200, {'Content-Type': 'application/json'})
    res.end(JSON.stringify({
      id: 'chatcmpl-mock',
      model: body.model,
      choices: [{index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
      usage: {prompt_tokens: 120, completion_tokens: 45, total_tokens: 165}
    }))
  })
  mockApi.listen(0, '127.0.0.1')
  await once(mockApi, 'listening')
  t.after(() => mockApi.close())
  const apiPort = mockApi.address().port

  // 3. Boot Hub Dispatcher with ZERO Magpie directory, ZERO local DSH/Codex CLIs — ONLY directProvider!
  const hubRoot = path.join(tmp, 'hub')
  for (const sub of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(hubRoot, sub), {recursive: true, mode: 0o700})
  const emptyMagpieDir = path.join(tmp, 'no-magpie')
  fs.mkdirSync(emptyMagpieDir, {recursive: true})

  const secretKey = ['sk', 'fixture', 'standalone1234567890'].join('-')
  const cfg = {
    token: 't'.repeat(40),
    readOnlyToken: 'r'.repeat(40),
    port: 42861,
    directProvider: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${apiPort}/v1`,
      apiKey: secretKey,
      model: 'deepseek-chat',
      reviewModel: 'deepseek-reasoner'
    }
  }
  assert.ok(!redact(`Authorization: Bearer ${secretKey} key=${secretKey}`, cfg).includes(secretKey), 'directProvider apiKey must be redacted')

  const ledger = new Ledger(hubRoot)
  t.after(() => ledger.db.close())
  const source = new MagpieSource(emptyMagpieDir, '/usr/bin/false', {
    useGatewayHttp: false,
    agyPowertoolsDir: null,
    agyBinary: null,
    directProvider: cfg.directProvider
  })
  // Force local CLI checks false to simulate Linux / clean community machine without proprietary CLIs
  const dispatcher = new Dispatcher(ledger, cfg, () => {}, {
    root: hubRoot,
    source,
    dshHealth: () => true,
    codexHealth: () => true,
    gateway: {
      issue: async () => { throw new Error('Magpie Gateway must NOT be called in direct-openai mode') },
      revoke: async () => {}
    }
  })
  const collaboration = dispatcher.collaboration = new Collaboration(ledger, dispatcher, cfg)
  t.after(() => dispatcher.stop())

  // Quota snapshot surfaces Direct API cleanly
  const pubSnap = source.publicSnapshot()
  assert.ok(pubSnap.rows.some(r => r.provider === 'direct' && r.availability === 'verified'), 'publicSnapshot surfaces verified direct provider')

  // 4. Create task with review=true, dispatch via whale (DSH) -> runs directOpenaiRun in Git Worktree!
  const task = ledger.tx(() => ledger.create({
    title: '补充 multiply 乘法函数',
    description: '在 math.mjs 中新增 multiply(a, b) 导出函数',
    acceptance_criteria: '单测 math.test.mjs 通过',
    assignee: 'whale',
    repository: repoDir,
    delivery_requires_diff: true
  }))
  collaboration.configure(task.id, {blind: false, review: true})

  dispatcher.start(task.id)
  const inReview = await waitUntil(() => {
    const v = dispatcher.view(ledger.task(task.id))
    return v.status === '待验收' ? v : null
  })
  assert.equal(inReview.active_provider || inReview.execution_model?.split('/')[0], 'direct')
  assert.equal(inReview.tokens_known, 495, '3 rounds × 165 tokens exact attribution')
  assert.equal(inReview.attribution_mode, 'exact')

  // 5. Launch read-only codex-review via Direct API -> returns 0 blockers!
  collaboration.launch(task.id, 'review', '已执行单测并核对 Git Diff')
  await waitUntil(() => {
    const st = collaboration.view(task.id)
    const revJob = (st.jobs || []).find(j => j.kind === 'review')
    const jobId = revJob?.job_id || revJob?.id
    return jobId && ['待验收', '已通过'].includes(ledger.task(jobId).status) ? jobId : null
  })
  const stAfter = collaboration.view(task.id)
  const revJobId = stAfter.jobs.find(j => j.kind === 'review')?.job_id || stAfter.jobs.find(j => j.kind === 'review')?.id
  if (ledger.task(revJobId).status === '待验收') {
    dispatcher.review(revJobId, 'approve', '审查完成')
  }

  // 6. Approve & land Git Worktree into main (runs real npm test gate inside worktree!)
  dispatcher.review(task.id, 'approve', '开箱即用闭环验证通过', 'admin', {autoRelease: false})
  const landed = landTaskWorktree(ledger, dispatcher, task.id, {hubRoot, runTests: true})
  assert.ok(landed.commit, 'landTaskWorktree returns merged commit SHA')
  assert.equal(landed.branch, 'main')
  assert.match(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8'), /multiply/)
  assert.ok(requests.length >= 4)
})
