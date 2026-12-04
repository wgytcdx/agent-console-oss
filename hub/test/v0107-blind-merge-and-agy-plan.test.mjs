import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {parseAgyOutput} from '../src/adapters/agy.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../..')

test('v0.10.7：parseAgyOutput 仅归集写入类工具产物（忽略 read_file 读取的参考 .md），且完整回复不再重复前置拼接', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v0107-agy-'))
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}))

  const refDoc = path.join(tmpDir, 'ref-input.md')
  const outDoc = path.join(tmpDir, 'review-gemini.md')
  fs.writeFileSync(refDoc, '# 参考输入文档（仅通过 read_file 读取，严禁拼入 REPLY.md）\n\n' + 'R'.repeat(300))
  fs.writeFileSync(outDoc, '# 独立评审完整草稿\n\n' + 'D'.repeat(800))

  const fullResponse = '# agent-console 代码问题清单双盲评审报告（Gemini）\n\n' + '正文详尽结论。'.repeat(120)

  const streamFull = [
    JSON.stringify({event: 'init', conversation_id: 'conv-72317e'}),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: {name: 'read_file', parameters: {Path: refDoc}}
      }
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: {name: 'write_file', parameters: {Path: outDoc}}
      }
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-72317e',
        status: 'SUCCESS',
        response: fullResponse,
        usage: {total_tokens: 12000}
      }
    })
  ].join('\n')

  const parsedFull = parseAgyOutput(streamFull, {readOnly: true})
  assert.equal(parsedFull.response, fullResponse, 'result.response 已完整时不得重复拼接草稿或参考文档')
  assert.doesNotMatch(parsedFull.response, /参考输入文档/)
  assert.doesNotMatch(parsedFull.response, /独立评审完整草稿/)

  // Short pointer response (< 600 chars) still rescues write_file artifact while still ignoring read_file!
  const streamShort = [
    JSON.stringify({event: 'init', conversation_id: 'conv-short'}),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: {name: 'read_file', parameters: {Path: refDoc}}
      }
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'write_file',
        tool_info: {name: 'write_file', parameters: {Path: outDoc}}
      }
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-short',
        status: 'SUCCESS',
        response: '完整评审报告已写入 outputs/review-gemini.md，请查收。'
      }
    })
  ].join('\n')

  const parsedShort = parseAgyOutput(streamShort, {readOnly: true})
  assert.match(parsedShort.response, /独立评审完整草稿/)
  assert.doesNotMatch(parsedShort.response, /参考输入文档/, 'read_file 读取的外部 .md 严禁混入 REPLY.md')
})

test('v0.10.7：双盲汇总支持 >64 KiB 超长 REPLY.md（首尾保留总体结论），且异常时透出真实原因而非静默判空 (#72317e)', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-v0107-merge-'))
  for (const sub of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(tmpDir, sub), {recursive: true})
  }
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}))

  const ledger = new Ledger(tmpDir)
  let mergedBrief = ''
  const dispatcher = new Dispatcher(
    ledger,
    {token: 'v0107-test-token-0123456789abcdef0123456789', port: 42861},
    () => {},
    {
      root: tmpDir,
      source: {
        directory: tmpDir,
        snapshot: () => ({
          providers: [{id: 'raccoon', name: 'Raccoon', models: ['sn-glm-5-3-flash'], off: false}],
          groups: [],
          rows: [{
            provider: 'raccoon',
            account: 'r1',
            account_id: 'r1',
            availability: 'verified',
            healthy: true,
            provider_read_at: new Date().toISOString(),
            windows: [{name: 'Daily pool', pool: 'daily', remaining_pct: 90, provider_read_at: new Date().toISOString(), resets_at_utc: new Date(Date.now() + 3600_000).toISOString()}]
          }]
        }),
        publicSnapshot: () => ({providers: [], rows: []}),
        usage: () => [],
        probes: {}
      },
      dshHealth: () => true,
      gateway: {
        issue: async () => ({id: 'abcdef1234567890', key: 'sk-merge-key'}),
        revoke: async () => true
      },
      executor: async ({brief, workspace}) => {
        mergedBrief = brief
        fs.writeFileSync(path.join(workspace, 'REPLY.md'), '# 双盲汇总结论\n\n共识与分歧已梳理。\n')
        return {requests: 1, detail: '汇总完成'}
      }
    }
  )
  dispatcher.recommend = () => ({
    candidates: [{provider: 'raccoon', model: 'sn-glm-5-3-flash', kind: 'free', account: 'r1', account_id: 'r1', token_limit: 600000, cost_limit_usd: 0}],
    traces: [],
    code: null
  })
  const collab = new Collaboration(ledger, dispatcher, {token: 'v0107-test-token-0123456789abcdef0123456789'})
  dispatcher.collaboration = collab

  const parent = ledger.tx(() => ledger.create({
    title: '代码问题清单双盲评审（高+中 8 条）',
    description: '独立核查 8 条问题',
    lead: 'whale',
    assignee: 'dsh'
  }))
  collab.configure(parent.id, {blind: true, review: false, sides: ['plan-gemini', 'plan-codex']})

  // Create plan-gemini & plan-codex manually in 已通过 state, with plan-gemini REPLY.md = ~96 KiB (> 64 KiB)
  const planGeminiId = collab.createJob(parent, 'plan-gemini', 0, '独立方案 A')
  const planCodexId = collab.createJob(parent, 'plan-codex', 0, '独立方案 B')

  const wsGemini = path.join(tmpDir, 'workspaces', planGeminiId)
  const wsCodex = path.join(tmpDir, 'workspaces', planCodexId)
  fs.mkdirSync(wsGemini, {recursive: true})
  fs.mkdirSync(wsCodex, {recursive: true})

  const hugeGeminiReport =
    '# Gemini 独立评审开头证据\n\n' +
    '逐条代码核查详述内容。\n'.repeat(3000) +
    '\n## 总体结论\n\nGemini 最终核定：8 条中 3 条属实、5 条部分属实。\n'
  assert.ok(Buffer.byteLength(hugeGeminiReport) > 90 * 1024, '构造超过 90 KiB 的 REPLY.md 复现 #72317e 场景')
  fs.writeFileSync(path.join(wsGemini, 'REPLY.md'), hugeGeminiReport)
  fs.writeFileSync(path.join(wsCodex, 'REPLY.md'), '# Codex 独立评审\n\nCodex 最终核定结论。\n')

  ledger.db.prepare("UPDATE tasks SET status='已通过', artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md', 'TASK.md']), planGeminiId)
  ledger.db.prepare("UPDATE tasks SET status='已通过', artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md', 'TASK.md']), planCodexId)

  // Launch merge -> succeeds instead of failing with 409 collaboration_plan_pending!
  const launched = collab.launch(parent.id, 'merge')
  const mergeJob = launched.jobs.find(j => j.kind === 'merge')
  assert.ok(mergeJob, '96 KiB REPLY.md 下应成功创建并启动 merge 汇总任务')
  await dispatcher.jobs.get(mergeJob.id)?.done

  assert.match(mergedBrief, /Gemini 独立评审开头证据/, '汇总输入保留长方案头部逐条证据')
  assert.match(mergedBrief, /Gemini 最终核定：8 条中 3 条属实/, '汇总输入保留长方案尾部总体结论')
  assert.match(mergedBrief, /Codex 最终核定结论/)

  // Also verify explicit error surfacing when a ready plan job lacks REPLY.md on disk
  const parent2 = ledger.tx(() => ledger.create({title: '异常透出校验', description: '校验报错原因', lead: 'whale', assignee: 'dsh'}))
  collab.configure(parent2.id, {blind: true, review: false, sides: ['plan-gemini', 'plan-codex']})
  const p2a = collab.createJob(parent2, 'plan-gemini', 0, 'A')
  const p2b = collab.createJob(parent2, 'plan-codex', 0, 'B')
  const ws2a = path.join(tmpDir, 'workspaces', p2a)
  const ws2b = path.join(tmpDir, 'workspaces', p2b)
  fs.mkdirSync(ws2a, {recursive: true})
  fs.mkdirSync(ws2b, {recursive: true})
  // Write binary null byte in p2a REPLY.md
  fs.writeFileSync(path.join(ws2a, 'REPLY.md'), Buffer.from([0x00, 0x01, 0x02]))
  fs.writeFileSync(path.join(ws2b, 'REPLY.md'), '正常方案 B')
  ledger.db.prepare("UPDATE tasks SET status='已通过', artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md']), p2a)
  ledger.db.prepare("UPDATE tasks SET status='已通过', artifacts=? WHERE id=?").run(JSON.stringify(['REPLY.md']), p2b)

  assert.throws(
    () => collab.launch(parent2.id, 'merge'),
    err => err.code === 'collaboration_evidence' && /无法汇总双盲方案.*二进制/.test(err.message)
  )

  const gradleKts = fs.readFileSync(path.join(repoRoot, 'android', 'app', 'build.gradle.kts'), 'utf8')
  assert.match(gradleKts, /versionCode\s*=\s*(?:39|[4-9]\d|\d{3,})\b/)
  assert.match(gradleKts, /versionName\s*=\s*"0\.(?:10\.(?:[7-9]|[1-9]\d+)|(?:1[1-9]|[2-9]\d+)\.\d+)"/)

  ledger.db.close()
})
