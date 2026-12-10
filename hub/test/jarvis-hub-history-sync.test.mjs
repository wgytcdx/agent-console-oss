import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {Ledger, taskScope} from '../src/ledger.mjs'
import {
  JarvisHubHistorySync,
  JarvisLedger,
  createJarvisRuntime,
  extractSvgBlocks,
  normalizeSvgMarkup
} from '../src/jarvis/index.mjs'

function makeHubAndJarvisEnv(t, {agentRunner} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-hub-sync-'))
  const rootDir = fs.realpathSync(tmp)
  fs.mkdirSync(path.join(rootDir, 'data'), {recursive: true})
  const hubEvents = []
  const hubLedger = new Ledger(rootDir, ev => hubEvents.push(ev), {externalAssetSeeds: []})
  const runtime = createJarvisRuntime({
    db: hubLedger.db,
    rootDir,
    epoch: 'jarvis-sync-test-epoch',
    hubLedger,
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    signingSecret: 'jarvis-sync-test-secret-2026',
    agentRunner
  })
  t.after(() => {
    try { runtime.close() } catch {}
    try { hubLedger.db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, hubLedger, hubEvents, runtime}
}

test('extractSvgBlocks normalizes missing xmlns and strips scripts/event handlers', () => {
  const md = [
    '这是一个鹈鹕骑单车的纯 SVG：',
    '```svg',
    '<svg viewBox="0 0 200 120" onclick="alert(1)"><script>evil()</script><circle cx="60" cy="80" r="24" /></svg>',
    '```',
    '希望你喜欢！'
  ].join('\n')

  const blocks = extractSvgBlocks(md)
  assert.equal(blocks.length, 1)
  assert.match(blocks[0].svgContent, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.doesNotMatch(blocks[0].svgContent, /<script/i)
  assert.doesNotMatch(blocks[0].svgContent, /onclick=/i)
  assert.match(blocks[0].svgContent, /<circle cx="60" cy="80" r="24" \/>/)

  const alreadyXmlns = normalizeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')
  assert.equal((alreadyXmlns.match(/xmlns=/g) || []).length, 1)
})

test('multi-turn Jarvis conversation merges into a single Hub history task with Jarvis tag and SVG artifact', async t => {
  let callIndex = 0
  const {rootDir, hubLedger, hubEvents, runtime} = makeHubAndJarvisEnv(t, {
    agentRunner: async ({prompt}) => {
      callIndex += 1
      if (callIndex === 1) {
        return {
          summary_markdown: '你好！我可以帮你直接生成矢量图形。',
          input_tokens: 18,
          output_tokens: 24,
          duration_ms: 420
        }
      }
      return {
        summary_markdown: [
          `已为「${prompt}」绘制纯 SVG：`,
          '```svg',
          '<svg viewBox="0 0 320 200"><rect width="320" height="200" fill="#eef6ff"/><circle cx="95" cy="145" r="32" stroke="#1f2937" fill="none" stroke-width="5"/><circle cx="225" cy="145" r="32" stroke="#1f2937" fill="none" stroke-width="5"/></svg>',
          '```'
        ].join('\n'),
        input_tokens: 35,
        output_tokens: 190,
        duration_ms: 1150
      }
    }
  })

  const convId = 'conv-pelican-sync-001'
  const turn1 = await runtime.service.submitTask({
    prompt: '你好，准备帮我画图',
    sourceSurface: 'mac',
    manualExecutor: 'gemini',
    conversationId: convId,
    asyncExecution: false
  })
  assert.equal(turn1.task.status, 'completed')

  const turn2 = await runtime.service.submitTask({
    prompt: '请生成鹈鹕骑单车的纯svg',
    sourceSurface: 'mac',
    manualExecutor: 'gemini',
    conversationId: convId,
    asyncExecution: false
  })
  assert.equal(turn2.task.status, 'completed')

  // Hub history sync is deferred via setImmediate on terminal/confirmation events so it never blocks WS/hot path.
  await new Promise(r => setImmediate(r))

  // Must create EXACTLY 1 Hub task for the 2-turn conversation.
  const hubTasks = hubLedger.list().filter(item => item.created_by === 'jarvis')
  assert.equal(hubTasks.length, 1)

  const merged = hubTasks[0]
  assert.equal(taskScope(merged, null), 'mine')
  assert.equal(merged.status, '已通过')
  assert.equal(merged.run_id, null)
  assert.equal(merged.assignee, 'gemini')
  assert.equal(merged.task_type, 'image')
  assert.match(merged.title, /^\[Jarvis\].*（2 轮）$/)
  assert.equal(merged.spec.origin, 'jarvis')
  assert.equal(merged.spec.source_tag, 'Jarvis')
  assert.equal(merged.spec.jarvis_conversation_id, convId)
  assert.equal(merged.spec.jarvis_turn_count, 2)
  assert.equal(merged.spec.has_svg, true)
  assert.equal(merged.tokens_used, 18 + 24 + 35 + 190)
  assert.ok(merged.artifacts.includes('REPLY.md'))
  assert.ok(merged.artifacts.includes('outputs/turn-2-svg-1.svg'))

  // Verify independent regular files (nlink === 1) for Hub output.mjs security checks.
  const wsDir = path.join(rootDir, 'workspaces', merged.id)
  const replyFile = path.join(wsDir, 'REPLY.md')
  const svgFile = path.join(wsDir, 'outputs', 'turn-2-svg-1.svg')
  const replyStat = fs.statSync(replyFile)
  const svgStat = fs.statSync(svgFile)
  assert.equal(replyStat.isFile(), true)
  assert.equal(replyStat.nlink, 1)
  assert.equal(svgStat.isFile(), true)
  assert.equal(svgStat.nlink, 1)

  const replyText = fs.readFileSync(replyFile, 'utf8')
  assert.match(replyText, /第 1 轮 · 提问/)
  assert.match(replyText, /第 2 轮 · 提问/)
  assert.match(replyText, /请生成鹈鹕骑单车的纯svg/)
  assert.match(replyText, /outputs\/turn-2-svg-1\.svg/)
  assert.doesNotMatch(replyText, /<svg\b/i)

  const svgText = fs.readFileSync(svgFile, 'utf8')
  assert.match(svgText, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svgText, /<circle cx="95" cy="145"/)

  // Verify jarvis_tasks.hub_task_id and hub_conversation_links map match.
  const linkedRows = hubLedger.db.prepare(
    'SELECT hub_task_id FROM jarvis_tasks WHERE external_conversation_id = ?'
  ).all(convId)
  assert.equal(linkedRows.length, 2)
  assert.ok(linkedRows.every(r => r.hub_task_id === merged.id))
  assert.equal(runtime.hubHistorySync.getConversationLinksMap()[convId], merged.id)
  assert.ok(hubEvents.some(e => e.task_id === merged.id))
})

test('backfillAll imports pre-existing jarvis_tasks into Hub history idempotently', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-backfill-'))
  const rootDir = fs.realpathSync(tmp)
  fs.mkdirSync(path.join(rootDir, 'data'), {recursive: true})
  const hubLedger = new Ledger(rootDir, () => {}, {externalAssetSeeds: []})
  // Seed historical jarvis_tasks BEFORE JarvisHubHistorySync was attached (hubLedger: null).
  let turn = 0
  const legacyRuntime = createJarvisRuntime({
    db: hubLedger.db,
    rootDir,
    epoch: 'legacy-epoch',
    hubLedger: null,
    enableNativeBridges: false,
    prewarmNativeBridges: false,
    signingSecret: 'jarvis-legacy-backfill-secret',
    agentRunner: async () => {
      turn += 1
      if (turn === 1) return {summary_markdown: '你好！有什么可以帮你？', input_tokens: 8, output_tokens: 12}
      return {
        summary_markdown: '<svg width="100" height="80"><path d="M10 40 L90 40" stroke="black"/></svg>',
        input_tokens: 16,
        output_tokens: 48
      }
    }
  })
  t.after(() => {
    try { legacyRuntime.close() } catch {}
    try { hubLedger.db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })

  await legacyRuntime.service.submitTask({
    prompt: '你好？',
    sourceSurface: 'mac',
    manualExecutor: 'gemini',
    conversationId: 'conv-legacy-01',
    asyncExecution: false
  })
  await legacyRuntime.service.submitTask({
    prompt: '请生成鹈鹕骑单车的纯svg',
    sourceSurface: 'mac',
    manualExecutor: 'gemini',
    conversationId: 'conv-legacy-01',
    asyncExecution: false
  })

  // Confirm Hub tasks table has 0 Jarvis tasks before backfill.
  assert.equal(hubLedger.list().filter(x => x.created_by === 'jarvis').length, 0)

  const sync = new JarvisHubHistorySync({
    db: hubLedger.db,
    hubLedger,
    jarvisLedger: legacyRuntime.jarvisLedger,
    rootDir
  })
  const firstRun = sync.backfillAll()
  assert.equal(firstRun.total, 1)
  assert.equal(firstRun.synced, 1)
  assert.equal(firstRun.skipped, 0)

  const hubTasksAfterFirst = hubLedger.list().filter(x => x.created_by === 'jarvis')
  assert.equal(hubTasksAfterFirst.length, 1)
  assert.equal(hubTasksAfterFirst[0].task_type, 'image')
  assert.equal(hubTasksAfterFirst[0].title, '[Jarvis] 请生成鹈鹕骑单车的纯svg（2 轮）')
  assert.ok(hubTasksAfterFirst[0].artifacts.includes('outputs/turn-2-svg-1.svg'))

  const eventCountAfterFirst = hubLedger.events(hubTasksAfterFirst[0].id).length
  assert.equal(eventCountAfterFirst, 1)

  // Second backfillAll() must be 100% idempotent (0 new tasks, 0 duplicate events).
  const secondRun = sync.backfillAll()
  assert.equal(secondRun.total, 1)
  assert.equal(secondRun.synced, 0)
  assert.equal(secondRun.skipped, 1)
  assert.equal(hubLedger.list().filter(x => x.created_by === 'jarvis').length, 1)
  assert.equal(hubLedger.events(hubTasksAfterFirst[0].id).length, eventCountAfterFirst)
})
