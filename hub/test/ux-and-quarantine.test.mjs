import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Gateway} from '../src/gateway.mjs'
import {getExternalAsset} from '../src/external-assets.mjs'
import {createAssetTestLedger} from './fixtures/external-assets.mjs'
import {isValidPngBuffer} from '../src/adapters/cloudbase-image.mjs'
import {bailianImageRun, buildSampleTranslationPosterPng, isNonTranslationRestylePrompt} from '../src/adapters/bailian-image.mjs'
import {agyRun, summarizeAgyToolCall, summarizeStageText} from '../src/adapters/agy.mjs'
import {evaluateTaskImages, normalizeEvaluationVerdict} from '../src/image-eval.mjs'
import {
  applyDailyQuarantine,
  clearDailyQuarantine,
  listTodayQuarantined,
  recordRouteFailure,
  shanghaiDay,
  syncTodayQuarantineFromHistory
} from '../src/daily-quarantine.mjs'

function makeTempRoot(t, prefix = 'hub-ux-q-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  for (const dir of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(root, dir), {recursive: true})
  }
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  return root
}

async function freePort() {
  const s = net.createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const {port} = s.address()
  await new Promise(resolve => s.close(resolve))
  return port
}

test('当日限流/429 一次即避让、普通报错两次避让、次优先级自动接管且次日零点自动恢复', t => {
  const root = makeTempRoot(t)
  const ledger = createAssetTestLedger(root)
  const day1 = new Date('2026-11-25T14:00:00+08:00')
  const day2 = new Date('2026-11-26T00:05:00+08:00')
  assert.equal(shanghaiDay(day1), '2026-11-25')
  assert.equal(shanghaiDay(day2), '2026-11-26')

  const baseRanked = {
    candidates: [
      {kind: 'free', provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017', account_id: 'rac-1'},
      {kind: 'free', provider: 'codearts', model: 'glm-5', account_id: 'ca-1'},
      {kind: 'free', provider: 'workbuddy', model: 'glm-5-turbo', account_id: 'wb-1'}
    ],
    traces: [],
    code: null
  }

  // Initially raccoon is top recommendation
  assert.equal(applyDailyQuarantine(ledger.db, baseRanked, {now: day1}).candidates[0].provider, 'raccoon')

  // 1) raccoon hits 429 once -> immediately quarantined for all of 2026-11-25, next-priority codearts recommended!
  const r1 = recordRouteFailure(ledger.db, {
    provider: 'raccoon',
    model: 'sn-deepseek-v4-1-flash-1017',
    status: 429,
    detail: 'HTTP 429 RATE_LIMIT: Too Many Requests',
    now: day1
  })
  assert.equal(r1.banned, true)

  const afterRaccoon429 = applyDailyQuarantine(ledger.db, baseRanked, {now: day1})
  assert.equal(afterRaccoon429.candidates[0].provider, 'codearts')
  assert.equal(afterRaccoon429.candidates.some(c => c.provider === 'raccoon'), false)
  assert.ok(afterRaccoon429.traces.some(tr => tr.provider === 'raccoon' && tr.rule === 'DAILY_RATE_LIMIT_QUARANTINE'))

  // 2) codearts hits a single 500 error -> fail_count = 1, NOT banned yet; 2nd 502 error -> banned today, workbuddy takes over!
  const cErr1 = recordRouteFailure(ledger.db, {
    provider: 'codearts',
    model: 'glm-5',
    status: 500,
    detail: 'Internal Server Error',
    now: day1
  })
  assert.equal(cErr1.fail_count, 1)
  assert.equal(cErr1.banned, false)
  assert.equal(applyDailyQuarantine(ledger.db, baseRanked, {now: day1}).candidates[0].provider, 'codearts')

  const cErr2 = recordRouteFailure(ledger.db, {
    provider: 'codearts',
    model: 'glm-5',
    status: 502,
    detail: 'Bad Gateway',
    now: day1
  })
  assert.equal(cErr2.fail_count, 2)
  assert.equal(cErr2.banned, true)
  assert.equal(applyDailyQuarantine(ledger.db, baseRanked, {now: day1}).candidates[0].provider, 'workbuddy')

  // 3) Next day (Asia/Shanghai 2026-11-26) -> raccoon automatically returns to #1 without manual intervention!
  const nextDayRanked = applyDailyQuarantine(ledger.db, baseRanked, {now: day2})
  assert.equal(nextDayRanked.candidates[0].provider, 'raccoon')
  assert.equal(listTodayQuarantined(ledger.db, day2).length, 0)

  // 4) Manual clear on day1 restores provider immediately
  clearDailyQuarantine(ledger.db, {provider: 'raccoon', now: day1})
  assert.equal(applyDailyQuarantine(ledger.db, baseRanked, {now: day1}).candidates[0].provider, 'raccoon')
})

test('历史日志与 Magpie usage 回溯自动识别当日限流切换并联动 Dispatcher 推荐次优模型', t => {
  const root = makeTempRoot(t)
  const ledger = createAssetTestLedger(root)
  const todayIso = new Date().toISOString()

  const task = ledger.tx(() => ledger.create({title: '测试回溯限流切换', description: '验证日志回溯', lead: 'whale', assignee: 'whale'}))
  fs.writeFileSync(
    path.join(root, 'logs', `${task.id}.log`),
    `${todayIso} 主选线路 raccoon/sn-deepseek-v4-1-flash-1017 上游受限或异常，自动切换备选线路 auto/deepseek-v4.1-flash\n`
  )
  ledger.tx(() => ledger.event(task.id, 'hub', '推荐路线', '自动故障切换 → auto/deepseek-v4.1-flash'))

  syncTodayQuarantineFromHistory(ledger.db, {
    usage: [],
    logsDir: path.join(root, 'logs'),
    now: new Date(todayIso)
  })
  const banned = listTodayQuarantined(ledger.db, new Date(todayIso))
  assert.ok(banned.some(q => q.provider === 'raccoon'), '应从当日故障切换日志自动隔离 raccoon')

  const snap = {
    collected_at: todayIso,
    providers: [
      {id: 'raccoon', name: 'raccoon', models: ['sn-deepseek-v4-1-flash-1017'], off: false},
      {id: 'codearts', name: 'codearts', models: ['deepseek-v4.1-flash-1017'], off: false}
    ],
    rows: [
      {
        provider: 'raccoon',
        name: 'raccoon',
        account: 'u1',
        account_id: 'rac-acc',
        availability: 'verified',
        healthy: true,
        provider_read_at: todayIso,
        windows: [{name: 'Daily', remaining_pct: 90, resets_at_utc: null}],
        expiring_batches: [
          {name: '临期包', remaining_amount: 50, unit: 'credits', expires_at_utc: new Date(Date.now() + 6 * 3600000).toISOString()}
        ],
        balance: null
      },
      {
        provider: 'codearts',
        name: 'codearts',
        account: 'u2',
        account_id: 'ca-acc',
        availability: 'verified',
        healthy: true,
        provider_read_at: todayIso,
        windows: [{name: 'Total', remaining_pct: 80, resets_at_utc: null}],
        expiring_batches: [],
        balance: null
      }
    ]
  }
  const fakeSource = {
    snapshot: () => snap,
    publicSnapshot: () => ({...snap}),
    usage: () => [],
    refresh: async () => {},
    directory: root
  }
  const cfg = {
    token: 'tok-test',
    readOnlyToken: 'ro-test',
    phase1: {admittedDshProviders: ['raccoon', 'codearts']}
  }
  const dispatcher = new Dispatcher(ledger, cfg, () => {}, {root, source: fakeSource, dshHealth: () => true})
  const rec = dispatcher.recommend('dsh', snap)
  assert.equal(rec.candidates[0]?.provider, 'codearts', '即使 raccoon 有临期包优先级更高，当日限流后也必须推荐次优先级 codearts')
  const board = dispatcher.dashboard()
  assert.equal(board.recommendation?.provider, 'codearts')
  assert.ok(board.quarantined_today.some(q => q.provider === 'raccoon'))
})

test('Web 看板 7 项交互升级契约与隔离管理 HTTP 接口端到端验证', async t => {
  const hubRoot = makeTempRoot(t, 'hub-ux-e2e-')
  const port = await freePort()
  const token = randomBytes(32).toString('hex')
  const ro = randomBytes(32).toString('hex')
  fs.writeFileSync(
    path.join(hubRoot, 'config.json'),
    JSON.stringify({
      port,
      tailscaleIp: '',
      token,
      phase1: {admittedDshProviders: ['raccoon', 'codearts']}
    }),
    {mode: 0o600}
  )
  fs.writeFileSync(path.join(hubRoot, 'data', 'dashboard-auth.json'), JSON.stringify({token: ro}), {mode: 0o600})
  const badgeLedger = createAssetTestLedger(hubRoot)
  t.after(() => badgeLedger.db.close())
  const badgeTask = badgeLedger.create({title: '运维徽章接口验证', description: '发布字段缓存验证'})
  const badgeSpec = {
    last_landed: {mode: 'drain_restart', commit: 'abc123', test_gate: {passed: true, tests: 12}},
    release: {state: 'running'}
  }
  badgeLedger.db.prepare("UPDATE tasks SET status='已通过',artifacts=?,spec_json=? WHERE id=?")
    .run(JSON.stringify(['REPLY.md']), JSON.stringify(badgeSpec), badgeTask.id)

  const serverEntry = fileURLToPath(new URL('../src/server.mjs', import.meta.url))
  const child = spawn(process.execPath, [serverEntry], {
    env: {...process.env, HUB_HOME: hubRoot},
    stdio: 'ignore'
  })
  t.after(() => {
    try { child.kill('SIGTERM') } catch {}
  })

  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`, {headers: {Authorization: `Bearer ${token}`}})
      if (r.ok) break
    } catch {}
    await sleep(80)
  }

  const getTaskJson = async (route, key = token) => {
    const response = await fetch(base + route, {headers: {Authorization: `Bearer ${key}`}})
    assert.equal(response.status, 200)
    return response.json()
  }
  const detailRoute = `/tasks/${badgeTask.id}`
  assert.equal((await getTaskJson(detailRoute)).ops_badge.text, '已合入 · 排空重启中')
  const updateBadgeSpec = () => badgeLedger.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?')
    .run(JSON.stringify(badgeSpec), badgeTask.id)
  badgeSpec.release = {state: 'succeeded', ui_smoke: {passed: true}}
  updateBadgeSpec()
  const listBadge = (await getTaskJson('/tasks')).find(task => task.id === badgeTask.id).ops_badge
  assert.equal(listBadge.text, '已重启 · 已点过 · 验收绿灯')
  assert.deepEqual((await getTaskJson(detailRoute)).ops_badge, listBadge)
  const readOnlyBadge = (await getTaskJson('/api/dashboard/tasks', ro)).tasks
    .find(task => task.id === badgeTask.id).ops_badge
  assert.deepEqual(readOnlyBadge, listBadge)
  badgeSpec.release = {state: 'failed', stage: 'build', error: 'Bearer sk-badge-secret'}
  updateBadgeSpec()
  const failedReadOnlyTask = await getTaskJson('/api/dashboard' + detailRoute, ro)
  assert.equal(failedReadOnlyTask.ops_badge.text, '自动编译失败')
  assert.doesNotMatch(JSON.stringify(failedReadOnlyTask), /sk-badge-secret/)

  // Fetch HTML, CSS, JS assets
  const [html, css, js] = await Promise.all([
    fetch(`${base}/dashboard`).then(r => r.text()),
    fetch(`${base}/dashboard.css`).then(r => r.text()),
    fetch(`${base}/dashboard.js`).then(r => r.text())
  ])

  // 1) No obstructing corner badge over thumbnail images
  assert.doesNotMatch(js, /arena-corner-badge/, '缩略图上方不得再渲染遮挡图片的角标')
  assert.doesNotMatch(css, /\.arena-corner-badge/, '样式表已移除遮挡图片的悬浮角标样式')

  // 2) Fullscreen Lightbox with PC Arrow/Button page flip & APP horizontal touch swipe
  assert.match(html, /id="lightbox-dialog"/)
  assert.match(html, /id="lb-prev"/)
  assert.match(html, /id="lb-next"/)
  assert.match(html, /id="lb-stage"/)
  assert.match(js, /openLightbox/)
  assert.match(js, /ArrowLeft/)
  assert.match(js, /ArrowRight/)
  assert.match(js, /touchstart/)
  assert.match(js, /touchmove/)
  assert.match(js, /touchend/)

  // 3) Concise archive summary + collapsible details list
  assert.match(js, /summarizeArchiveRecords/)
  assert.match(js, /展开查看归档文件名明细/)

  // 4) Review & Finalize placed right after Finalize step inside top media toolbar
  assert.match(js, /② 下一步 · 任务验收结案/)
  assert.match(js, /data-review-archive-btn/)
  assert.match(css, /\.media-review-step/)

  // 5) Parent task click-to-expand and click-again-to-collapse subtasks
  assert.match(js, /expandedParentIds/)
  assert.match(js, /child-toggle-btn/)
  assert.match(css, /\.child-toggle-btn/)

  // 6) Expiring external assets & quotas click-to-jump and auto-precreate tasks by model type
  assert.match(html, /id="c-expiring-preset-bar"/)
  assert.match(js, /openExpiringTaskCreator/)
  assert.match(js, /buildExpiringPresets/)
  assert.match(js, /代码型/)
  assert.match(js, /文字创作型/)
  assert.match(js, /评审型/)
  assert.match(js, /图片生成模型临期快消/)

  // 7) Quarantine HTTP endpoints auth & clear flow
  const unauthQ = await fetch(`${base}/api/console/quarantine`)
  assert.equal(unauthQ.status, 401)
  const roQ = await fetch(`${base}/api/console/quarantine`, {headers: {Authorization: `Bearer ${ro}`}})
  assert.equal(roQ.status, 200)
  const qJson = await roQ.json()
  assert.ok(Array.isArray(qJson.quarantined_today))

  const clearRes = await fetch(`${base}/api/console/quarantine/clear`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: base,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({provider: 'raccoon'})
  })
  assert.equal(clearRes.status, 200)
  const clearJson = await clearRes.json()
  assert.equal(clearJson.ok, true)

  // 8) Verify aligned peer cards, single-model image selector, bottom lightbox controls, pause/cancel controls & global typography/style rules
  assert.match(css, /\.aligned-grid/)
  assert.match(css, /\.aligned-card/)
  assert.match(css, /select\.field,\.field\.select\{[^}]*appearance:none/)
  assert.match(css, /input\[type=file\]\.field::file-selector-button/)
  assert.match(css, /\.expiring-cta-bar>span:last-child\{flex:none;white-space:nowrap\}/)
  assert.match(css, /#metrics \.card\{min-height:92px/)
  assert.match(html, /id="composer-dialog"/)
  assert.match(html, /id="composer-reset"/)
  assert.match(html, /id="c-image-toggle"/)
  assert.match(html, /id="c-image-target"/)
  assert.match(html, /stack-field-wide/)
  assert.match(html, /<th>启动时间<\/th>/)
  assert.doesNotMatch(html, /value="grok".*arena-channel-cb/)
  assert.doesNotMatch(html, /DSH 总控/, '顶部副标题已去除 DSH 总控文案')
  assert.match(css, /\.lightbox-dialog\{width:100vw;height:100dvh/, '图片详情灯箱扩展为 100vw x 100dvh 全视口舞台')
  assert.match(css, /\.lb-eval-overlay/, '图片详情评价采用底部全宽半透明蒙层完整展示')
  assert.match(css, /@keyframes pipeBeam/, '任务链路图保留流动光束动画')
  assert.match(js, /renderTaskLifecycleFlow/, '任务详情内置全任务形态实时流光链路图')
  assert.match(js, /createMultiCurveSvg/, '多路并行子任务支持 SVG 分叉汇聚动画曲线')
  assert.doesNotMatch(js, /赛马扇出/, '已将晦涩的赛马扇出术语全面调整为通俗的多通道对比生成')
  assert.doesNotMatch(html, /赛马扇出/, 'HTML 已移除赛马扇出晦涩表述')
  assert.match(html, /max="20"/, '图片生成张数上限已提升为 20 张')
  assert.match(js, /exp-refresh-prompt/, '临期图片生成模板末尾提供随机刷新提示词按钮')
  assert.match(js, /人物写真/, '临期生图模板涵盖人物类')
  assert.match(js, /自然景观/, '临期生图模板涵盖景观类')
  assert.match(js, /人文纪实/, '临期生图模板涵盖人文类')
  assert.match(js, /地理风貌/, '临期生图模板涵盖地理类')
  assert.match(js, /task-input-refs/, '输入参考图在任务内部展示且不混入产物清单')
  assert.match(js, /exec-log-box/, 'WebSocket 实时增量日志刷新保持东八区转换与最新时间排最上')
  assert.doesNotMatch(js, /boxes\[boxes\.length-1\]\.textContent=out\.log/, '严禁直接用原始未转换正序日志覆盖日志框')
  assert.match(js, /formatFullDateTime/, '全站非日志时间统一采用年月日时分秒格式')
  assert.match(js, /parseQuarantineDisplayItems/, '解除限流弹框精简为时间、问题、涉及模型、报错四要素')
  assert.match(js, /saveComposerDraft/)
  assert.match(js, /restoreComposerDraft/)
  assert.match(js, /formatImageEvalDisplay/)
  assert.match(js, /evaluate-media/)
  assert.match(js, /syncComposerImageDrawer/)
  assert.match(js, /暂停执行/)
  assert.match(js, /终止任务/)
  assert.match(js, /thumb=1/)

  // 10) Verify Lead Portrait Evaluation & 1-Veto 0-Score Rule (满分100，任一异常项即为0分) + HTTP endpoint
  const cleanVerdict = normalizeEvaluationVerdict({
    has_person: true,
    face_consistent: true,
    has_anomaly: false,
    anomalies: [],
    composition_score: 92,
    lighting_score: 90,
    score: 91,
    summary: '脸一致·五官手脚正常·光影自然'
  }, {lead: 'whale'})
  assert.equal(cleanVerdict.score, 91)
  assert.equal(cleanVerdict.has_anomaly, false)

  // Hand/joint/facial-feature anomaly -> MUST force score = 0 even if raw score was 82!
  const handAnomalyVerdict = normalizeEvaluationVerdict({
    has_person: true,
    face_consistent: true,
    anomalies: ['左手六指畸形'],
    composition_score: 88,
    lighting_score: 86,
    score: 82
  }, {lead: 'whale'})
  assert.equal(handAnomalyVerdict.score, 0, '存在手脚/关节/五官异常项时必须强制判 0 分')
  assert.equal(handAnomalyVerdict.has_anomaly, true)

  // Face mismatch -> MUST force score = 0 even if raw score was 89!
  const faceMismatchVerdict = normalizeEvaluationVerdict({
    has_person: true,
    face_consistent: false,
    anomalies: [],
    composition_score: 90,
    lighting_score: 88,
    score: 89
  }, {lead: 'gemini'})
  assert.equal(faceMismatchVerdict.score, 0, '人物脸部不一致时必须强制判 0 分')
  assert.ok(faceMismatchVerdict.anomalies.some(a => /脸/.test(a)))

  // 9) Create a PNG in a task workspace and verify ?thumb=1 thumbnail endpoint returns valid image bytes
  const imgTaskRes = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: base,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      title: '测试缩略图接口',
      description: '验证 sips 缩略图生成与回退',
      assignee: 'cloudbase-image',
      task_type: 'image',
      start_now: false
    })
  })
  assert.equal(imgTaskRes.status, 200)
  const imgTask = await imgTaskRes.json()
  const onePxBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const upRes = await fetch(`${base}/tasks/${imgTask.id}/inputs`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: base,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({name: 'sample.png', data_url: `data:image/png;base64,${onePxBase64}`})
  })
  assert.equal(upRes.status, 200)
  const upJson = await upRes.json()

  const thumbRes = await fetch(`${base}/tasks/${imgTask.id}/raw?name=${encodeURIComponent(upJson.name)}&thumb=1`, {
    headers: {Authorization: `Bearer ${token}`}
  })
  assert.equal(thumbRes.status, 200)
  assert.match(thumbRes.headers.get('content-type') || '', /^image\/(jpeg|png)$/)
  const thumbBuf = Buffer.from(await thumbRes.arrayBuffer())
  assert.ok(thumbBuf.length > 0)

  const evalGetRes = await fetch(`${base}/api/dashboard/tasks/${imgTask.id}/evaluations`, {
    headers: {Authorization: `Bearer ${ro}`}
  })
  assert.equal(evalGetRes.status, 200)
  const evalGetJson = await evalGetRes.json()
  assert.equal(evalGetJson.ok, true)

  // Verify CSP allows self/blob media-src AND /raw supports HTTP 206 Partial Content byte-range streaming for MP4 video!
  const dashHtmlRes = await fetch(`${base}/dashboard`)
  assert.equal(dashHtmlRes.status, 200)
  assert.match(dashHtmlRes.headers.get('content-security-policy') || '', /media-src 'self' blob:/)

  const vidTaskRes = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: base,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      title: '多通道云海日出视频流测试',
      description: '验证 MP4 HTTP Range 206 分片流式播放与视频定稿归档',
      assignee: 'alice',
      task_type: 'video',
      start_now: true
    })
  })
  assert.equal(vidTaskRes.status, 200)
  const vidTask = await vidTaskRes.json()
  const vidOutDir = path.join(hubRoot, 'workspaces', vidTask.id, 'outputs')
  fs.mkdirSync(vidOutDir, {recursive: true})
  // Synthetic 4096-byte MP4 box header + deterministic payload
  const fakeMp4 = Buffer.alloc(4096)
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(fakeMp4, 0)
  for (let i = 12; i < fakeMp4.length; i++) fakeMp4[i] = i & 0xff
  fs.writeFileSync(path.join(vidOutDir, 'flow-cloudsea-sunrise.mp4'), fakeMp4)

  const subVidRes = await fetch(`${base}/tasks/${vidTask.id}/submit`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, Origin: base, 'Content-Type': 'application/json'},
    body: JSON.stringify({})
  })
  assert.equal(subVidRes.status, 200)

  // Safari/WebKit style initial 2-byte Range probe: bytes=0-1 -> 206 Partial Content
  const rangeProbe = await fetch(`${base}/api/dashboard/tasks/${vidTask.id}/raw?name=${encodeURIComponent('outputs/flow-cloudsea-sunrise.mp4')}`, {
    headers: {Authorization: `Bearer ${ro}`, Range: 'bytes=0-1'}
  })
  assert.equal(rangeProbe.status, 206)
  assert.equal(rangeProbe.headers.get('content-type'), 'video/mp4')
  assert.equal(rangeProbe.headers.get('accept-ranges'), 'bytes')
  assert.equal(rangeProbe.headers.get('content-range'), 'bytes 0-1/4096')
  const probeBytes = Buffer.from(await rangeProbe.arrayBuffer())
  assert.equal(probeBytes.length, 2)
  assert.deepEqual(probeBytes, fakeMp4.subarray(0, 2))

  // Mid-stream chunk seek: bytes=100-299 -> 200 bytes
  const midRange = await fetch(`${base}/tasks/${vidTask.id}/raw?name=${encodeURIComponent('outputs/flow-cloudsea-sunrise.mp4')}`, {
    headers: {Authorization: `Bearer ${token}`, Range: 'bytes=100-299'}
  })
  assert.equal(midRange.status, 206)
  assert.equal(midRange.headers.get('content-range'), 'bytes 100-299/4096')
  const midBytes = Buffer.from(await midRange.arrayBuffer())
  assert.equal(midBytes.length, 200)
  assert.deepEqual(midBytes, fakeMp4.subarray(100, 300))

  // Invalid out-of-bounds range -> 416 Range Not Satisfiable
  const badRange = await fetch(`${base}/tasks/${vidTask.id}/raw?name=${encodeURIComponent('outputs/flow-cloudsea-sunrise.mp4')}`, {
    headers: {Authorization: `Bearer ${token}`, Range: 'bytes=9999-10000'}
  })
  assert.equal(badRange.status, 416)
  assert.equal(badRange.headers.get('content-range'), 'bytes */4096')
})

test('临期快消定向关联调用、禁止切备选浪费常规额度、受限模型调用前会话解封验证、qnaigc 单 Key 签发与百炼图翻闭环', async t => {
  const root = makeTempRoot(t, 'hub-pause-expiring-')
  const ledger = createAssetTestLedger(root)
  const todayIso = new Date().toISOString()

  const snap = {
    collected_at: todayIso,
    providers: [
      {id: 'qnaigc', name: '七牛', models: ['deepseek/deepseek-v4.1-flash-1017'], off: false},
      {id: 'raccoon', name: 'raccoon', models: ['sn-deepseek-v4-1-flash-1017'], off: false},
      {id: 'codearts', name: 'codearts', models: ['deepseek-v4.1-flash-1017'], off: false}
    ],
    rows: [
      {
        provider: 'raccoon',
        name: 'raccoon',
        account: 'u1',
        account_id: 'rac-acc',
        availability: 'verified',
        healthy: true,
        provider_read_at: todayIso,
        windows: [{name: 'Daily', remaining_pct: 90, resets_at_utc: null}],
        expiring_batches: [{name: 'Daily pool', remaining_amount: 100, unit: 'credits', expires_at_utc: new Date(Date.now() + 8 * 3600000).toISOString()}],
        balance: null
      },
      {
        provider: 'codearts',
        name: 'codearts',
        account: 'u2',
        account_id: 'ca-acc',
        availability: 'verified',
        healthy: true,
        provider_read_at: todayIso,
        windows: [{name: 'Total', remaining_pct: 90, resets_at_utc: null}],
        expiring_batches: [],
        balance: null
      }
    ]
  }

  const executorCalls = []
  const bailianCalls = []
  const probeCalls = []
  let probeShouldUnblock = false
  let activeHoldResolve = null

  const fakeGateway = {
    issued: [],
    revoked: [],
    issue: async (runId, route) => {
      const k = {id: 'aabbccddeeff0011', key: 'sk-test-' + runId.slice(0, 8)}
      fakeGateway.issued.push({runId, route, keyId: k.id})
      return k
    },
    revoke: async keyId => {
      fakeGateway.revoked.push(keyId)
    }
  }
  const fakeSource = {
    snapshot: () => snap,
    publicSnapshot: () => ({...snap}),
    usage: () => [],
    refresh: async () => {},
    directory: root
  }

  const dispatcher = new Dispatcher(ledger, {
    token: 'tok',
    readOnlyToken: 'ro',
    phase1: {admittedDshProviders: ['raccoon', 'codearts']}
  }, () => {}, {
    root,
    source: fakeSource,
    gateway: fakeGateway,
    dshHealth: () => true,
    grokHealth: () => true,
    bailianImageHealth: () => true,
    bailianImageExecutor: async ({task, workspace, route}) => {
      bailianCalls.push({taskId: task.id, provider: route.provider, model: route.model})
      const samplePng = buildSampleTranslationPosterPng()
      assert.equal(isValidPngBuffer(samplePng), true)
      fs.mkdirSync(path.join(workspace, 'outputs'), {recursive: true})
      fs.writeFileSync(path.join(workspace, 'outputs', 'bailian-01.png'), samplePng)
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), '# 百炼翻译完成\n')
      return {ok: true, error: false, files: ['outputs/bailian-01.png'], used: 1, detail: '百炼完成'}
    },
    sessionVerifier: async route => {
      probeCalls.push({provider: route.provider, model: route.model})
      if (probeShouldUnblock) return {ok: true, status: 200, detail: '会话验证正常'}
      return {ok: false, status: 429, detail: 'HTTP 429 账号仍受限'}
    },
    executor: async ({task, route, brief, signal}) => {
      executorCalls.push({taskId: task.id, provider: route.provider, model: route.model, brief})
      if (task.spec?.simulate_429) {
        return {error: true, upstreamStatus: 429, detail: 'HTTP 429 RATE_LIMIT: Raccoon throttled'}
      }
      if (task.spec?.hold_running) {
        await new Promise((resolve, reject) => {
          activeHoldResolve = resolve
          if (signal.aborted) return reject(new Error('aborted'))
          signal.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        })
      }
      fs.writeFileSync(path.join(root, 'workspaces', task.id, 'REPLY.md'), '# 完成\n')
      return {error: false, detail: '完成'}
    }
  })

  // 1) Grok rejected on image tasks
  const grokImg = ledger.tx(() => ledger.create({
    title: 'Grok生图拦截测试',
    description: '测试',
    assignee: 'grok',
    task_type: 'image'
  }))
  assert.throws(() => dispatcher.start(grokImg.id), err => err.code === 'grok_no_image')

  // 2) Issue #2: Verify Gateway.issue handles single-key provider qnaigc/deepseek/deepseek-v4.1-flash-1017 (empty account, slashes in model)
  const capturedGatewayArgs = []
  const unitGateway = new Gateway('/bin/echo')
  unitGateway.command = async (...args) => {
    capturedGatewayArgs.push(args)
    if (args[0] === 'issue') {
      return JSON.stringify({
        id: '11223344556677889900aabb',
        key: 'mgp_short_lived',
        name: args[args.indexOf('--name') + 1],
        models: [args[args.indexOf('--models') + 1]],
        limit: {tokens: Number(args[args.indexOf('--tokens') + 1]), cost: Number(args[args.indexOf('--cost') + 1])},
        expires: new Date(Date.now() + 19 * 60000).toISOString()
      })
    }
    return ''
  }
  const issuedQiniu = await unitGateway.issue('run-qnaigc', {
    kind: 'free',
    provider: 'qnaigc',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    account: '',
    token_limit: 120000
  })
  assert.equal(issuedQiniu.id, '11223344556677889900aabb')
  const issueCallArgs = capturedGatewayArgs[0]
  assert.equal(issueCallArgs.includes('--accounts'), false, '单 Key 渠道 qnaigc 不得传入 --accounts qnaigc/')
  assert.equal(issueCallArgs[issueCallArgs.indexOf('--models') + 1], 'qnaigc/deepseek/deepseek-v4.1-flash-1017')
  assert.equal(issueCallArgs[issueCallArgs.indexOf('--cost') + 1], '1')

  // 3) Expiring fast-consume hits 429 -> stops immediately without switching to codearts!
  const exp429 = ledger.tx(() => ledger.create({
    title: '[临期快消] raccoon 首次触发限流',
    description: '测试不切备选',
    lead: 'whale',
    assignee: 'whale',
    spec: {
      expiring_consume: true,
      simulate_429: true,
      target_asset_id: 'raccoon',
      target_provider: 'raccoon',
      target_model: 'sn-deepseek-v4-1-flash-1017'
    }
  }))
  dispatcher.start(exp429.id)
  await sleep(100)
  assert.equal(executorCalls.length, 1, '临期快消遇到 429 严禁自动切换到 codearts 常规额度')
  assert.equal(executorCalls[0].provider, 'raccoon')
  assert.ok(listTodayQuarantined(ledger.db).some(q => q.provider === 'raccoon'))

  // 4) Issue #1: Re-calling quarantined expiring model performs pre-call session verification!
  // 4a) Upstream still restricted -> probe fails, task stops without invoking executor or wasting normal quota
  const expProbeFail = ledger.tx(() => ledger.create({
    title: '[临期快消] raccoon 探活仍受限',
    description: '验证调用前探活未解封时安全停止',
    lead: 'whale',
    assignee: 'whale',
    spec: {
      expiring_consume: true,
      target_provider: 'raccoon',
      target_model: 'sn-deepseek-v4-1-flash-1017'
    }
  }))
  probeShouldUnblock = false
  dispatcher.start(expProbeFail.id)
  await sleep(100)
  assert.equal(probeCalls.length, 1)
  assert.equal(executorCalls.length, 1, '探活未通过时不得启动实际 DSH 执行器')
  assert.equal(ledger.task(expProbeFail.id).status, '已分派')
  assert.ok(ledger.events(expProbeFail.id).some(e => e.event === '会话验证'))

  // 4b) Upstream unblocks -> pre-call session verification succeeds, clears quarantine & runs normal flow!
  probeShouldUnblock = true
  dispatcher.start(expProbeFail.id)
  await sleep(120)
  assert.equal(probeCalls.length, 2)
  assert.equal(executorCalls.length, 2, '探活解封后应立即恢复执行正常流程')
  assert.equal(executorCalls[1].provider, 'raccoon')
  assert.equal(ledger.task(expProbeFail.id).status, '待验收')
  assert.ok(ledger.events(expProbeFail.id).some(e => e.event === '探活解封'))
  assert.equal(listTodayQuarantined(ledger.db).some(q => q.provider === 'raccoon'), false, '解封后已自动移出今日避让名单')

  // 5) Issue #3: Quarantine ALL text DSH providers (raccoon & codearts), then run Bailian qwen-mt-image-2.0 expiring pack!
  // Must NOT fail with BLOCKED_DAILY_QUARANTINE — routes directly to bailian/qwen-mt-image-2.0 and finishes cleanly!
  recordRouteFailure(ledger.db, {provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017', status: 429, detail: '429'})
  recordRouteFailure(ledger.db, {provider: 'codearts', model: 'deepseek-v4.1-flash-1017', status: 429, detail: '429'})
  const bailianTask = ledger.tx(() => ledger.create({
    title: '[临期快消] 百炼 qwen-mt-image-2.0 体验包',
    description: '即使文本 DSH 全部避让，百炼图翻体验包仍应通过 qwen-cn 正常启动产出',
    lead: 'whale',
    assignee: 'whale',
    task_type: 'image',
    spec: {
      count: 1,
      expiring_consume: true,
      target_asset_id: 'bailian-qwen-mt-image',
      target_provider: 'bailian',
      target_model: 'qwen-mt-image-2.0',
      target_name: '百炼 qwen-mt-image-2.0 体验包'
    }
  }))
  dispatcher.start(bailianTask.id)
  await sleep(120)
  assert.equal(bailianCalls.length, 1)
  assert.equal(bailianCalls[0].model, 'qwen-mt-image-2.0')
  const finishedBailian = ledger.task(bailianTask.id)
  assert.equal(finishedBailian.status, '待验收')
  assert.ok(finishedBailian.artifacts.includes('outputs/bailian-01.png'))

  // Verify evaluateTaskImages by task lead with custom visionCaller (testing both 93-pt clean & 0-pt anomaly)
  const evalRows1 = await evaluateTaskImages({
    ledger,
    hubRoot: root,
    taskId: bailianTask.id,
    force: true,
    visionCaller: async () => ({
      verdict: {
        has_person: true,
        face_consistent: true,
        has_anomaly: false,
        anomalies: [],
        composition_score: 94,
        lighting_score: 92,
        score: 93,
        summary: '脸一致·五官手脚正常·构图佳'
      },
      model: 'mock-vision'
    })
  })
  assert.equal(evalRows1.length, 1)
  assert.equal(evalRows1[0].score, 93)
  assert.equal(dispatcher.view(ledger.task(bailianTask.id)).media_evaluations?.[0]?.score, 93)

  const evalRowsZero = await evaluateTaskImages({
    ledger,
    hubRoot: root,
    taskId: bailianTask.id,
    force: true,
    visionCaller: async () => ({
      verdict: {
        has_person: true,
        face_consistent: true,
        anomalies: ['右手手指粘连异常'],
        composition_score: 85,
        lighting_score: 88,
        score: 79
      },
      model: 'mock-vision'
    })
  })
  assert.equal(evalRowsZero[0].score, 0, '检出手指异常时即使模型给 79 分也必须强制记 0 分')
  assert.equal(dispatcher.view(ledger.task(bailianTask.id)).media_evaluations?.[0]?.score, 0)

  // Also unit-test bailianImageRun end-to-end with mock DashScope OSS upload + image2image synthesis + ledger deduction
  const wsUnit = path.join(root, 'workspaces', 'unit-bailian-mt')
  fs.mkdirSync(wsUnit, {recursive: true})
  const sampleOutPng = buildSampleTranslationPosterPng()
  const mockBailianRes = await bailianImageRun({
    task: {id: 'unit-bailian-mt', title: '图翻单测', description: '英文译中文', spec: {count: 1, target_asset_id: 'bailian-qwen-mt-image', target_model: 'qwen-mt-image-2.0'}},
    workspace: wsUnit,
    db: ledger.db,
    config: {apiKey: 'sk-mock-bailian', baseUrl: 'https://dashscope.aliyuncs.com', providerId: 'qwen-cn'},
    fetchImpl: async url => {
      const u = String(url)
      if (u.includes('action=getPolicy')) {
        return new Response(JSON.stringify({
          data: {
            policy: 'p', signature: 's', upload_dir: 'tmp', upload_host: 'https://upload.example.com',
            oss_access_key_id: 'ak', x_oss_object_acl: 'private', x_oss_forbid_overwrite: 'true'
          }
        }), {status: 200})
      }
      if (u.startsWith('https://upload.example.com')) {
        return new Response('', {status: 200})
      }
      if (u.includes('image2image/image-synthesis')) {
        return new Response(JSON.stringify({
          output: {image_url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/result.png'}
        }), {status: 200})
      }
      throw new Error('unexpected url: ' + u)
    },
    lookupImpl: async () => [{address: '47.95.1.1', family: 4}],
    downloadRequestImpl: (_opts, cb) => {
      const ee = new net.Socket()
      queueMicrotask(() => {
        const fakeRes = Object.assign(new net.Socket(), {
          statusCode: 200,
          headers: {'content-type': 'image/png', 'content-length': String(sampleOutPng.length)},
          complete: true
        })
        if (cb) cb(fakeRes)
        ee.emit('response', fakeRes)
        fakeRes.emit('data', sampleOutPng)
        fakeRes.emit('end')
      })
      ee.end = () => {}
      return ee
    },
    transcodeImpl: async bytes => bytes
  })
  assert.equal(mockBailianRes.ok, true)
  assert.deepEqual(mockBailianRes.files, ['outputs/bailian-01.png'])
  assert.equal(getExternalAsset(ledger.db, 'bailian-qwen-mt-image').remaining, 8)

  // Clear codearts quarantine so Pause -> Resume -> Cancel test has a healthy route
  clearDailyQuarantine(ledger.db, {provider: 'codearts'})

  // 6) Pause -> Resume -> Cancel lifecycle on a running task
  const runTask = ledger.tx(() => ledger.create({
    title: '长耗时可控任务',
    description: '验证暂停、继续执行与终止',
    lead: 'whale',
    assignee: 'whale',
    spec: {hold_running: true}
  }))
  const started = dispatcher.start(runTask.id)
  assert.equal(started.status, '执行中')
  await sleep(60)
  assert.equal(dispatcher.jobs.has(runTask.id), true)

  // Pause!
  const paused = await dispatcher.stopTask(runTask.id, {mode: 'pause', note: '测试手动暂停'})
  assert.equal(paused.status, '已分派')
  assert.equal(paused.waiting_on, '已暂停')
  assert.equal(paused.run_id, null)
  assert.equal(dispatcher.jobs.has(runTask.id), false)
  assert.equal(paused.interrupted, undefined, '手动暂停不应被标红为异常执行中断')

  // Resume!
  const resumed = dispatcher.start(runTask.id,{resume:true})
  assert.equal(resumed.status, '执行中')
  assert.notEqual(resumed.run_id, started.run_id, '恢复执行应分配全新 run_id')
  await sleep(60)
  assert.equal(dispatcher.jobs.has(runTask.id), true)

  // Cancel / Terminate!
  const cancelled = await dispatcher.stopTask(runTask.id, {mode: 'cancel', note: '测试手动终止'})
  assert.equal(cancelled.status, '已打回')
  assert.equal(cancelled.run_id, null)
  assert.equal(dispatcher.jobs.has(runTask.id), false)
  const evs = ledger.events(runTask.id).map(e => e.event)
  assert.ok(evs.includes('已暂停'))
  assert.ok(evs.includes('已终止'))
  if (activeHoldResolve) activeHoldResolve()

  // 7) Verify dispatcher.views() batch equivalence & settled view cache consistency
  const allTasks = ledger.list()
  const singleViews = allTasks.map(t => dispatcher.view(t))
  const batchViews = dispatcher.views(allTasks)
  assert.equal(batchViews.length, singleViews.length)
  for (let i = 0; i < allTasks.length; i++) {
    assert.equal(batchViews[i].id, singleViews[i].id)
    assert.equal(batchViews[i].waiting_on, singleViews[i].waiting_on)
    assert.deepEqual(batchViews[i].media_evaluations, singleViews[i].media_evaluations)
  }
  // Second call hits settledViewCache and dashboardCache cleanly
  const batchViewsCached = dispatcher.views(ledger.list())
  assert.equal(batchViewsCached.length, batchViews.length)
  const dash1 = dispatcher.dashboard()
  const dash2 = dispatcher.dashboard()
  assert.equal(dash1, dash2, '未发生数据库与额度变更时应命中 dashboard 短期内存缓存')

  // 8) Verify 远端协同 channel tasks MUST NOT advance to 待验收 or 已通过 without verified output media files!
  const aliceImgTask = ledger.tx(() => ledger.create({
    title: '[远端协同 · Flow 浏览器] 个人写真生图门禁测试',
    description: '无图片产物时严禁放行至待验收',
    lead: 'alice',
    assignee: 'alice',
    task_type: 'image',
    spec: {
      count: 4,
      channel: 'alice-flow',
      execution_mode: 'alice_browser',
      target_asset_id: 'alice-flow-browser',
      target_provider: 'remote-collab'
    }
  }))
  const startedRemote = dispatcher.start(aliceImgTask.id)
  assert.equal(startedRemote.status, '执行中')

  // 8a) Calling submitAlice (/tasks/:id/submit) with empty outputs MUST throw 409 alice_missing_artifacts and stay 执行中!
  assert.throws(
    () => dispatcher.submitAlice(aliceImgTask.id),
    err => err?.status === 409 && err?.code === 'alice_missing_artifacts'
  )
  assert.equal(ledger.task(aliceImgTask.id).status, '执行中')
  assert.ok(ledger.events(aliceImgTask.id).some(e => e.event === '产物缺失'))

  // 8b) Plain text Feishu receipt without output images MUST keep task in 执行中 (log 远端进度 instead of 待验收)!
  const afterTextReceipt = dispatcher.acceptAliceReceipt({
    task_id: aliceImgTask.id,
    short: aliceImgTask.id.slice(0, 8),
    body: '已收到任务，正在打开 Flow 浏览器生成中',
    message_id: 'msg-text-only-01'
  })
  assert.equal(afterTextReceipt.status, '执行中', '仅收到文字回执而无图片产物时不得提前放行至待验收')

  // 8c) Once a real valid image is written to outputs/, submitAlice succeeds and transitions to 待验收!
  const aliceOutDir = path.join(root, 'workspaces', aliceImgTask.id, 'outputs')
  fs.mkdirSync(aliceOutDir, {recursive: true})
  fs.writeFileSync(path.join(aliceOutDir, 'portrait-01.png'), buildSampleTranslationPosterPng())
  const submittedRemote = dispatcher.submitAlice(aliceImgTask.id)
  assert.equal(submittedRemote.status, '待验收')
  assert.ok(submittedRemote.artifacts.includes('outputs/portrait-01.png'))

  // 8d) Simulate historical premature 待验收 远端协同 image task (zero outputs) and verify recover() auto-heals it back to 执行中!
  const prematureRemote = ledger.tx(() => {
    const created = ledger.create({
      title: '[远端协同 · Gemini 浏览器] 历史误放行自愈测试',
      description: '模拟无图误入待验收',
      lead: 'alice',
      assignee: 'alice',
      task_type: 'image',
      spec: {channel: 'alice-gemini-web', execution_mode: 'alice_browser', target_asset_id: 'alice-gemini-browser'}
    })
    const b = ledger.begin(created.id)
    return ledger.finish(created.id, b.run_id, {amount: 1, artifacts: [], detail: '账本协作提交'})
  })
  assert.equal(prematureRemote.status, '待验收')
  await dispatcher.recover()
  const healedRemote = ledger.task(prematureRemote.id)
  assert.equal(healedRemote.status, '执行中', 'recover() 应自动将无图误入待验收的 远端协同 生图任务退回执行中')
  assert.ok(healedRemote.run_id, '退回执行中后应恢复有效 run_id 以继续接收回执')

  // 9) qwen-mt-image-2.0 blocks non-translation portrait/restyle prompts upfront without deducting quota or returning raw photo
  assert.equal(isNonTranslationRestylePrompt('请调用「百炼 qwen-mt-image-2.0 」，基于参考图，严格保持人脸统一，生成一张不同场景、标签、服装的个人写真照'), true)
  assert.equal(isNonTranslationRestylePrompt('请调用「百炼 qwen-mt-image-2.0」将输入原图中的英文视觉文案精准翻译为简体中文'), false)
  const mtWs = path.join(root, 'workspaces', 'mt-restyle-guard')
  fs.mkdirSync(mtWs, {recursive: true})
  const blockedMt = await bailianImageRun({
    task: {
      id: 'mt-restyle-guard',
      description: '请调用「百炼 qwen-mt-image-2.0 」，基于参考图，严格保持人脸统一，生成一张不同场景、标签、服装的个人写真照',
      spec: {count: 9, target_asset_id: 'bailian-qwen-mt-image', target_model: 'qwen-mt-image-2.0'}
    },
    workspace: mtWs,
    config: {apiKey: 'sk-fake-test-key', baseUrl: 'https://dashscope.aliyuncs.com', providerId: 'qwen-cn'}
  })
  assert.equal(blockedMt.error, true)
  assert.equal(blockedMt.code, 'E_MT_MODEL_NOT_GENERATIVE')
  assert.equal(blockedMt.used, 0)
  assert.match(blockedMt.detail, /图片文字翻译专用模型/)

  // 10) .thumbs/ internal thumbnail cache never leaks into hydrated task.artifacts
  const thumbLeakTask = ledger.create({title: '缩略图隔离测试', description: '验证 .thumbs 不进入产物', lead: 'whale', assignee: 'whale'})
  const bThumb = ledger.begin(thumbLeakTask.id)
  const finThumb = ledger.finish(thumbLeakTask.id, bThumb.run_id, {
    amount: 0,
    artifacts: ['.thumbs/abc123.jpg', 'inputs/face.png', 'outputs/out-01.png', 'REPLY.md'],
    detail: 'done'
  })
  assert.deepEqual(finThumb.artifacts, ['inputs/face.png', 'outputs/out-01.png', 'REPLY.md'])

  // 11) agy stage log formatting & live PROGRESS.md milestone recording
  const toolDesc = summarizeAgyToolCall('run_command', {
    toolSummary: 'S6 verification and regression',
    CommandLine: 'cd /Users/example/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/scratch && node verify_s6.mjs'
  })
  assert.match(toolDesc, /\[S6 verification and regression\]/)
  assert.match(toolDesc, /node verify_s6\.mjs/)
  assert.doesNotMatch(toolDesc, /scratc$/)

  const focusDesc = summarizeAgyToolCall('update_steps', {
    steps: [
      {title: '排查媒体路由', status: 'done'},
      {title: '实现视频流播放器', status: 'in_progress'}
    ]
  })
  assert.match(focusDesc, /1\/2 完成/)
  assert.match(focusDesc, /实现视频流播放器/)
  assert.match(summarizeStageText('## 阶段结论\n- 已通过 S1-S5 回归测试\n- 下一步验证 S6'), /已通过 S1-S5 回归测试/)

  const agyStageWs = path.join(root, 'workspaces', 'agy-stage-log')
  fs.mkdirSync(agyStageWs, {recursive: true})
  const fakeStageAgy = path.join(root, 'fake-stage-agy.sh')
  fs.writeFileSync(fakeStageAgy, `#!/bin/sh
printf '%s\\n' '{"event":"init","conversation_id":"conv-stage-test"}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"已完成首轮样式排查，"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"接下来执行移动端 390px 回归脚本。","usage":{"total_tokens":120}}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"toolSummary":"Run 390px regression","CommandLine":"cd /tmp/very/long/scratch/path && node check_390.mjs"}}}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-stage-test","status":"SUCCESS","response":"## 最终验收报告\\n\\n全部 8 项测试通过。","usage":{"total_tokens":360}}}'
`, {mode: 0o700})
  const capturedLogs = []
  const stageRes = await agyRun({
    task: {assignee: 'claude'},
    cwd: agyStageWs,
    workspace: agyStageWs,
    brief: '执行前端响应式回归验证',
    route: {provider: 'antigravity', model: 'claude-opus-5-5-high'},
    log: line => capturedLogs.push(line)
  }, fakeStageAgy)
  assert.equal(stageRes.error, undefined)
  assert.ok(capturedLogs.some(l => l.includes('💬 agy 阶段回复 #1') && l.includes('移动端 390px 回归脚本')))
  assert.ok(capturedLogs.some(l => l.includes('[Run 390px regression]') && l.includes('node check_390.mjs')))
  const writtenProgress = fs.readFileSync(path.join(agyStageWs, 'PROGRESS.md'), 'utf8')
  assert.match(writtenProgress, /阶段回复 #1.*移动端 390px 回归脚本/)

  // 12) Leaf vs Fanout Parent review gatekeeper & recover() convergence:
  // (a) Leaf 远端协同 media task without outputs: approve MUST still be rejected with alice_missing_artifacts!
  const leafNoMedia = ledger.tx(() => {
    const c = ledger.create({
      title: '叶子 远端协同 无产物防空过验证',
      description: '验证叶子任务门禁未削弱',
      lead: 'alice',
      assignee: 'alice',
      task_type: 'image',
      spec: {channel: 'alice-flow', execution_mode: 'alice_browser', target_asset_id: 'alice-flow-browser'}
    })
    const b = ledger.begin(c.id)
    return ledger.finish(c.id, b.run_id, {amount: 1, artifacts: [], detail: '模拟空产物待验收'})
  })
  assert.throws(
    () => dispatcher.review(leafNoMedia.id, 'approve', '尝试空过'),
    err => err?.status === 409 && err?.code === 'alice_missing_artifacts'
  )

  // (b) Fanout Parent task (lead/assignee = alice, zero own outputs):
  // - While 1/2 child is not 已通过, approve is rejected with children_not_approved and unapproved count
  // - Once all children are 已通过 (even if previously stuck in 执行中 by legacy alice-recover run), recover() converges to 待验收,
  //   approve succeeds -> 已通过, and subsequent recover() cycles NEVER revert it back to 执行中!
  const fanParent = ledger.tx(() => ledger.create({
    title: '扇出父任务结案验证',
    description: '母任务无自身 outputs，产物均在子任务',
    lead: 'alice',
    task_type: 'image',
    spec: {count: 1}
  }))
  ledger.tx(() => ledger.split(fanParent.id, [
    {title: '子通道1', lead: 'alice', assignee: 'alice', task_type: 'image', spec: {channel: 'alice-flow'}},
    {title: '子通道2', lead: 'alice', assignee: 'alice', task_type: 'image', spec: {channel: 'alice-gemini-web'}}
  ], 'admin'))
  const [fKid1, fKid2] = ledger.children(fanParent.id)
  for (const kid of [fKid1, fKid2]) {
    const kOut = path.join(root, 'workspaces', kid.id, 'outputs')
    fs.mkdirSync(kOut, {recursive: true})
    fs.writeFileSync(path.join(kOut, 'out.png'), buildSampleTranslationPosterPng())
    ledger.tx(() => {
      const b = ledger.begin(kid.id)
      ledger.finish(kid.id, b.run_id, {amount: 1, artifacts: ['outputs/out.png'], detail: 'ok'})
    })
  }
  // Approve only kid 1 -> kid 2 still 待验收 -> parent approve MUST be rejected with 1/2 count!
  dispatcher.review(fKid1.id, 'approve', '子任务1通过')
  assert.throws(
    () => dispatcher.review(fanParent.id, 'approve', '过早验收父任务'),
    err => err?.status === 409 && err?.code === 'children_not_approved' && /1\/2/.test(err.message)
  )

  // Approve kid 2 -> parent transitions to 待验收
  dispatcher.review(fKid2.id, 'approve', '子任务2通过')
  assert.equal(ledger.task(fanParent.id).status, '待验收')

  // Simulate legacy stuck state (status='执行中' + alice-recover synthetic run) and verify recover() converges back to 待验收!
  const legacyRunId = 'legacy-recover-run-01'
  ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,launched_at,reserved_at,updated_at)
    VALUES(?,?,?,'launched','remote-collab','alice_browser',?,?,?)`).run(
    legacyRunId, fanParent.id, `alice-recover:${legacyRunId}`, todayIso, todayIso, todayIso
  )
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=? WHERE id=?").run(legacyRunId, fanParent.id)
  await dispatcher.recover()
  assert.equal(ledger.task(fanParent.id).status, '待验收', '子任务全通过的存量父任务应在纠偏后恢复为待验收')
  assert.equal(ledger.task(fanParent.id).run_id, null)
  // Run recover() a second time while in 待验收 -> MUST stay 待验收 (never reverted to 执行中)!
  await dispatcher.recover()
  assert.equal(ledger.task(fanParent.id).status, '待验收', '父任务不得被无产物纠偏退回执行中')

  // Now approve parent -> succeeds cleanly -> 已通过, and stays 已通过 across recover()!
  const approvedParent = dispatcher.review(fanParent.id, 'approve', '全部子任务已验收通过，结案')
  assert.equal(approvedParent.status, '已通过')
  await dispatcher.recover()
  assert.equal(ledger.task(fanParent.id).status, '已通过')

  // 12c) Dynamic parent refresh on child status changes, submitAlice parent gate, and legacy stuck variants (b07a9944/1ac5a8ce):
  const videoParent = ledger.tx(() => ledger.create({
    title: '云海视频扇出父任务动态刷新验证',
    description: '模拟存量卡死与子任务状态变更联动刷新',
    lead: 'alice',
    task_type: 'video',
    spec: {count: 1}
  }))
  ledger.tx(() => ledger.split(videoParent.id, [
    {title: '视频通道1', lead: 'alice', assignee: 'alice', task_type: 'video', spec: {channel: 'alice-flow'}},
    {title: '视频通道2', lead: 'alice', assignee: 'alice', task_type: 'video', spec: {channel: 'alice-gemini-web'}}
  ], 'admin'))
  const [vKid1, vKid2] = ledger.children(videoParent.id)
  for (const kid of [vKid1, vKid2]) {
    const kOut = path.join(root, 'workspaces', kid.id, 'outputs')
    fs.mkdirSync(kOut, {recursive: true})
    fs.writeFileSync(path.join(kOut, 'clip.mp4'), Buffer.from('00000018667479706d7034320000000069736f6d6d703432', 'hex'))
    ledger.tx(() => {
      const b = ledger.begin(kid.id)
      ledger.finish(kid.id, b.run_id, {amount: 1, artifacts: ['outputs/clip.mp4'], detail: 'ok'})
    })
  }
  // submitAlice on parent while children are NOT all 已通过 -> MUST fail with children_not_approved (NOT alice_missing_artifacts)!
  assert.throws(
    () => dispatcher.submitAlice(videoParent.id),
    err => err?.status === 409 && err?.code === 'children_not_approved'
  )
  // Approve both children while parent had a stale 远端协同 launched run -> approving last child cleans run_id & refreshes parent to 待验收!
  const staleRemoteRun = 'stale-alice-parent-run-01'
  ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,launched_at,reserved_at,updated_at)
    VALUES(?,?,?,'launched','remote-collab','alice_browser',?,?,?)`).run(
    staleRemoteRun, videoParent.id, `alice-exec:${staleRemoteRun}`, todayIso, todayIso, todayIso
  )
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=? WHERE id=?").run(staleRemoteRun, videoParent.id)
  dispatcher.review(vKid1.id, 'approve', '视频1通过')
  assert.equal(ledger.task(videoParent.id).status, '执行中')
  dispatcher.review(vKid2.id, 'approve', '视频2通过')
  assert.equal(ledger.task(videoParent.id).status, '待验收', '最后一个子任务通过后应自动刷新父任务为待验收')
  assert.equal(ledger.task(videoParent.id).run_id, null, '刷新父任务为待验收时应清理旧的 run_id')

  // Simulate legacy paused/dispatched parent (status='已分派', reject_count=0, run_id=NULL) -> recover() refreshes to 待验收!
  ledger.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL WHERE id=?").run(videoParent.id)
  await dispatcher.recover()
  assert.equal(ledger.task(videoParent.id).status, '待验收', '已分派且无打回记录但全部子任务已通过的父任务应在启动重算时恢复待验收')

  // Simulate adding a new unapproved child under a 待验收 parent -> parent automatically reverts to 执行中!
  const vKid3 = ledger.tx(() => ledger.create({
    title: '追加视频通道3',
    description: '新增未通过子任务',
    lead: 'alice',
    assignee: 'alice',
    task_type: 'video',
    spec: {channel: 'alice-flow'}
  }, 'admin', videoParent.id))
  assert.equal(ledger.task(videoParent.id).status, '执行中', '父任务新增未通过子任务后应自动退出待验收')
  // Force parent back to 待验收 while vKid3 is still 已分派 -> recover() MUST revert parent to 执行中!
  ledger.db.prepare("UPDATE tasks SET status='待验收' WHERE id=?").run(videoParent.id)
  await dispatcher.recover()
  assert.equal(ledger.task(videoParent.id).status, '执行中', '启动重算应将含未通过子任务的待验收父任务退回执行中')
  // Finish & approve vKid3 -> parent refreshes to 待验收 -> approve parent cleanly without own outputs!
  const k3Out = path.join(root, 'workspaces', vKid3.id, 'outputs')
  fs.mkdirSync(k3Out, {recursive: true})
  fs.writeFileSync(path.join(k3Out, 'clip3.mp4'), Buffer.from('00000018667479706d7034320000000069736f6d6d703432', 'hex'))
  ledger.tx(() => {
    const b = ledger.begin(vKid3.id)
    ledger.finish(vKid3.id, b.run_id, {amount: 1, artifacts: ['outputs/clip3.mp4'], detail: 'ok'})
  })
  dispatcher.review(vKid3.id, 'approve', '视频3通过')
  assert.equal(ledger.task(videoParent.id).status, '待验收')
  assert.match(dispatcher.view(ledger.task(videoParent.id)).blocker_detail, /全部 3 个子任务已通过/)
  assert.equal(dispatcher.review(videoParent.id, 'approve', '云海视频父任务结案').status, '已通过')

  // 13) Single transient transport error on expiring model MUST record fail_count = 1 (not double-counted to banned = 1!)
  clearDailyQuarantine(ledger.db, {provider: 'raccoon'})
  const expTransient = ledger.tx(() => ledger.create({
    title: '[临期快消] 单次网络闪断不误判二次封禁',
    description: '验证单次 ECONNRESET 只计 1 次失败',
    lead: 'whale',
    assignee: 'whale',
    spec: {
      expiring_consume: true,
      target_asset_id: 'raccoon',
      target_provider: 'raccoon',
      target_model: 'sn-deepseek-v4-1-flash-1017'
    }
  }))
  const origExec = dispatcher.executors.whale
  dispatcher.executors.whale = async () => ({error: true, detail: 'DSH 未完成：dsh: TRANSPORT: connection lost mid-reply (ECONNRESET)'})
  try {
    dispatcher.start(expTransient.id)
    await sleep(100)
  } finally {
    dispatcher.executors.whale = origExec
  }
  const qRowsAfterOne = ledger.db.prepare("SELECT fail_count, banned FROM model_daily_quarantine WHERE day=? AND scope_key='raccoon/sn-deepseek-v4-1-flash-1017'").get(shanghaiDay())
  assert.equal(qRowsAfterOne.fail_count, 1, '单次传输层闪断只应记录 1 次失败，不得重复累加为 2 次')
  assert.equal(qRowsAfterOne.banned, 0, '单次非 429 传输层闪断不得直接将模型拉黑避让')

  // 14) Antigravity model-isolated quarantine + task reassignment from Claude -> Gemini:
  // Claude failing twice MUST NOT ban antigravity/* or block Gemini, and reassigning clears old Claude interruption!
  clearDailyQuarantine(ledger.db, {provider: 'antigravity'})
  recordRouteFailure(ledger.db, {provider: 'antigravity', model: 'claude-opus-5-5-high', detail: 'Third-party quota reached'})
  recordRouteFailure(ledger.db, {provider: 'antigravity', model: 'claude-opus-5-5-high', detail: 'Third-party quota reached'})
  const agyFiltered = applyDailyQuarantine(ledger.db, {
    candidates: [
      {provider: 'antigravity', model: 'claude-opus-5-5-high', account_id: 'agy-1'},
      {provider: 'antigravity', model: 'gemini-4-neon-xhigh', account_id: 'agy-1'}
    ],
    traces: []
  })
  assert.equal(agyFiltered.candidates.length, 1, 'Claude 避让不得连坐封禁同属 antigravity 但额度独立的 Gemini 模型')
  assert.equal(agyFiltered.candidates[0].model, 'gemini-4-neon-xhigh')

  const switchTask = ledger.tx(() => {
    const c = ledger.create({title: 'Claude 切 Gemini 接续测试', description: '验证重新指派同步更新', lead: 'alice', assignee: 'claude'})
    const b = ledger.begin(c.id)
    ledger.finish(c.id, b.run_id, {amount: null, error: true, detail: 'Third-party quota reached'})
    ledger.event(c.id, 'hub', '已分派', '可手动重试 claude')
    return ledger.task(c.id)
  })
  assert.equal(dispatcher.view(switchTask).assignee, 'claude')
  assert.ok(dispatcher.view(switchTask).interrupted, '重派前存在旧 Claude 中断提示')
  const reassigned = dispatcher.view(ledger.tx(() => ledger.assign(switchTask.id, 'gemini', 'admin')))
  assert.equal(reassigned.assignee, 'gemini')
  assert.equal(reassigned.interrupted, undefined, '改派给 Gemini 后应自动清除旧 Claude 执行中断标记')

  // 15) agyRun auto-refreshes & resumes (--resume <convId>) on mid-run OAuth 401 UNAUTHENTICATED without losing prior progress!
  const oauthWs = path.join(root, 'workspaces', 'agy-oauth-resume')
  fs.mkdirSync(oauthWs, {recursive: true})
  const flagFile = path.join(root, 'oauth-first-attempt.flag')
  const fakeOauthAgy = path.join(root, 'fake-oauth-agy.sh')
  fs.writeFileSync(fakeOauthAgy, `#!/bin/sh
if [ ! -f "${flagFile}" ]; then
  touch "${flagFile}"
  printf '%s\\n' '{"event":"init","conversation_id":"conv-oauth-202"}'
  printf '%s\\n' '{"event":"step_update","step_update":{"step_index":202,"state":"DONE","step_type":"agent_response","text_delta":"已完成全部前序步骤，准备汇总报告。","usage":{"total_tokens":1000}}}'
  printf '%s\\n' 'UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token.' >&2
  exit 3
fi
echo "$@" | grep -q -- "--resume conv-oauth-202" || exit 9
printf '%s\\n' '{"event":"init","conversation_id":"conv-oauth-202"}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-oauth-202","status":"SUCCESS","response":"## 断点续跑完成\\n\\n已从第 202 步无缝恢复并输出最终验收报告。","usage":{"total_tokens":250}}}'
exit 0
`, {mode: 0o700})
  const oauthLogs = []
  const oauthRes = await agyRun({
    task: {assignee: 'gemini'},
    cwd: oauthWs,
    workspace: oauthWs,
    brief: '长耗时任务 OAuth 轮换自愈测试',
    route: {provider: 'antigravity', model: 'gemini-4-neon-xhigh'},
    log: l => oauthLogs.push(l)
  }, fakeOauthAgy)
  assert.equal(oauthRes.error, undefined, oauthRes.detail)
  assert.equal(oauthRes.tokens, 1250, '自动重连续跑应精确累加两轮用量')
  assert.ok(oauthLogs.some(l => l.includes('正在自动刷新凭证并续跑会话 #conv-oau')))
  assert.match(fs.readFileSync(path.join(oauthWs, 'REPLY.md'), 'utf8'), /已从第 202 步无缝恢复/)
  assert.equal(fs.existsSync(path.join(oauthWs, '.agy-session.json')), false, '正常完结后应自动清理临时断点文件')
})
