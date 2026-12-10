import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher, redact} from '../src/dispatch.mjs'
import {formatHealthSnapshot} from '../src/health.mjs'
import {AnomalyNotify} from '../src/anomaly-notify.mjs'
import {FeishuNotify} from '../src/feishu-notify.mjs'
import {createAnomalyDigestEngine} from '../src/anomaly-digest.mjs'
import {
  DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY,
  createAnomalyDigestConsumer,
  formatAnomalyDigestMessage,
  resolveAnomalyDigestNotifyPolicy
} from '../src/anomaly-digest-consumer.mjs'
import {defaultPolicy, loadQuotaPolicy, updateQuotaPolicy} from '../src/quota-policy.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')

function makeTempHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-anomaly-consumer-'))
  for (const sub of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(dir, sub), {recursive: true})
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

function writeConfig0600(filePath, obj) {
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function freePort() {
  const srv = net.createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const {port} = srv.address()
  await new Promise(r => srv.close(r))
  return port
}

function makeFakeSource() {
  return {
    snapshot: () => ({providers: [], rows: [], collected_at: new Date().toISOString()}),
    publicSnapshot: () => ({providers: [], rows: [], collected_at: new Date().toISOString()}),
    usage: () => [],
    live: [],
    probes: {},
    lastFingerprint: 'fp-anomaly-consumer-test'
  }
}

function makeAllOkComponents() {
  return {
    hub: true,
    whale: true,
    magpie: true,
    codex: true,
    dot: true,
    agy: true,
    tailscale: true,
    cloudbase: true,
    infinite_canvas: true
  }
}

function createStuckRunningTask(ledger, nowMs, {title = '孤儿卡死任务', minutesAgo = 25, assignee = 'codex'} = {}) {
  const task = ledger.tx(() => ledger.create({title, description: '测试停滞任务', assignee}))
  const ts = new Date(nowMs - minutesAgo * 60 * 1000).toISOString()
  ledger.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL,created_at=?,updated_at=? WHERE id=?")
    .run(ts, ts, task.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(ts, task.id)
  return task
}

function createAgedBacklogTask(ledger, nowMs, {title = '积压待验收任务', status = '待验收', hoursAgo = 36, assignee = 'whale'} = {}) {
  const task = ledger.tx(() => ledger.create({title, description: '测试积压老化', assignee}))
  const ts = new Date(nowMs - hoursAgo * 3600 * 1000).toISOString()
  ledger.db.prepare('UPDATE tasks SET status=?,created_at=?,updated_at=? WHERE id=?')
    .run(status, ts, ts, task.id)
  ledger.db.prepare('UPDATE task_events SET ts=? WHERE task_id=?').run(ts, task.id)
  return task
}

async function startHubServer(t, {root, port, token}) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: hubDir,
    env: {...process.env, HUB_HOME: root, AGENT_CONSOLE_MAGPIE_ENABLED: '0'},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([once(child, 'exit'), sleep(4000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
  t.after(stop)
  const base = `http://127.0.0.1:${port}`
  const auth = {Authorization: `Bearer ${token}`}
  let ready = false
  for (let i = 0; i < 80; i++) {
    ready = await fetch(`${base}/health`, {headers: auth}).then(r => r.ok, () => false)
    if (ready) break
    await sleep(100)
  }
  assert.equal(ready, true, `Hub server failed to start:\n${stderr}`)
  return {child, base, stop, getStderr: () => stderr}
}

async function startMockWebhookServer(t) {
  const received = []
  let mode = 'ok' // 'ok' | 'fail503'
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body = null
      try { body = JSON.parse(raw) } catch {}
      received.push({
        ts: Date.now(),
        method: req.method,
        url: req.url,
        mode,
        body,
        raw
      })
      if (mode === 'fail503') {
        res.writeHead(503, {'Content-Type': 'application/json'})
        res.end(JSON.stringify({ok: false, error: 'simulated upstream outage'}))
        return
      }
      res.writeHead(200, {'Content-Type': 'application/json'})
      res.end(JSON.stringify({ok: true}))
    })
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(() => new Promise(r => srv.close(r)))
  const {port} = srv.address()
  return {
    url: `http://127.0.0.1:${port}/mock-anomaly-notify`,
    received,
    setMode(next) { mode = next }
  }
}

test('1) 默认关闭与 dry-run 零发送且绝不吞变化，切回 live 后完整发出一条合并摘要', async t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 确认全局策略默认关闭（自然显式开启前绝不真发外部消息）
  assert.equal(defaultPolicy.anomalyDigest.notify.enabled, false)
  assert.equal(DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY.enabled, false)
  const loadedDefault = loadQuotaPolicy(root, {})
  assert.equal(loadedDefault.anomalyDigest.notify.enabled, false)

  const baseNow = Date.parse('2026-12-10T08:00:00.000Z')
  let fakeNow = baseNow
  const dispatcher = new Dispatcher(ledger, {token: 'tok-c1'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  // 构造 3 类并发异常：停滞任务 + 组件降级 + 待验收积压
  const stuck = createStuckRunningTask(ledger, baseNow, {title: '卡死研发单', minutesAgo: 25})
  createAgedBacklogTask(ledger, baseNow, {title: '超期验收单', status: '待验收', hoursAgo: 40})
  const healthSnap = formatHealthSnapshot(
    {...makeAllOkComponents(), infinite_canvas: false},
    [],
    {componentSince: {infinite_canvas: '2026-12-10T07:00:00.000Z'}}
  )

  const sentPayloads = []
  let notifyPolicy = {enabled: false, dryRun: false, minIntervalSeconds: 0, retryBackoffSeconds: 60}
  const consumer = createAnomalyDigestConsumer({
    ledger,
    engine,
    notifier: {
      hasDigestChannel: () => true,
      async sendDigest(text, opts) {
        sentPayloads.push({text, opts})
        return {sent: true, configured: true, channel: 'feishu_room'}
      }
    },
    policy: () => ({anomalyDigest: {notify: notifyPolicy}}),
    clock: () => fakeNow,
    collectInputs: () => ({
      taskViews: dispatcher.views(ledger.list()),
      healthSnapshot: healthSnap
    })
  })

  const stampBefore = ledger.dbStamp()

  // 1a) 默认关闭：零发送、零 commit、待报变化原样保留
  const resDisabled = await consumer.evaluateAndNotify()
  assert.equal(resDisabled.action, 'disabled')
  assert.equal(resDisabled.sent, false)
  assert.equal(resDisabled.committed, false)
  assert.equal(sentPayloads.length, 0)
  assert.equal(consumer.status().health, 'disabled')
  assert.equal(engine.peek({taskViews: dispatcher.views(ledger.list()), healthSnapshot: healthSnap, nowMs: fakeNow}).counts.new, 3)

  // 1b) 开启 dry-run：评估并产出预览，但零发送且绝不吞变化
  notifyPolicy = {enabled: true, dryRun: true, minIntervalSeconds: 0, retryBackoffSeconds: 60}
  const resDry = await consumer.evaluateAndNotify()
  assert.equal(resDry.action, 'dry_run')
  assert.equal(resDry.sent, false)
  assert.equal(resDry.committed, false)
  assert.equal(sentPayloads.length, 0)
  assert.ok(resDry.message && resDry.message.includes('卡死研发单'))
  assert.equal(consumer.status().health, 'dry_run')
  assert.equal(consumer.status().totals.dry_run_hits, 1)
  // 确认 dry-run 未推进已报状态（3 项变化仍待报）
  assert.equal(engine.peek({taskViews: dispatcher.views(ledger.list()), healthSnapshot: healthSnap, nowMs: fakeNow}).counts.new, 3)

  // 1c) 显式开启 live：3 项并发异常合并为「唯一一条」可行动摘要发送并推进状态
  notifyPolicy = {enabled: true, dryRun: false, minIntervalSeconds: 0, retryBackoffSeconds: 60}
  const resLive = await consumer.evaluateAndNotify()
  assert.equal(resLive.ok, true)
  assert.equal(resLive.action, 'sent')
  assert.equal(resLive.sent, true)
  assert.equal(resLive.committed, true)
  assert.equal(resLive.channel, 'feishu_room')
  assert.equal(sentPayloads.length, 1, '多项异常必须合并为单条摘要消息')

  const msg = sentPayloads[0].text
  assert.ok(msg.includes('新增 3'), '摘要头应含合并变化计数')
  assert.ok(msg.includes('卡死研发单'), '应包含停滞任务异常')
  assert.ok(msg.includes('infinite_canvas'), '应包含组件健康异常')
  assert.ok(msg.includes('待验收'), '应包含积压老化异常')
  assert.ok(msg.includes('起始(since)'), '每条异常应包含 since 时间')
  assert.ok(msg.includes('严重度：'), '每条异常应包含严重度')
  assert.ok(msg.includes('建议动作：'), '每条异常应包含建议动作')
  assert.ok(sentPayloads[0].opts.uuid.startsWith('adig-'))
  assert.ok(sentPayloads[0].opts.uuid.length <= 50, '飞书 uuid 长度须 <= 50')

  // 确认全过程零 dbStamp() 失效、任务零篡改
  assert.equal(ledger.dbStamp(), stampBefore, '异常摘要消费写入须经 recordHeartbeatOnlyWrite 零 dbStamp 失效')
  assert.equal(ledger.task(stuck.id).status, '执行中')
})

test('2) 无变化零发送 + 重复评估不重复发 + 恶化/恢复各发一条合并摘要 + 重启不重复', async t => {
  const root = makeTempHub(t)
  let ledger = new Ledger(root)
  const cleanupLedgers = [ledger]
  t.after(() => {
    for (const l of cleanupLedgers) {
      try { l.db.close() } catch {}
    }
  })

  const baseNow = Date.parse('2026-12-10T09:00:00.000Z')
  let fakeNow = baseNow
  const makeDispatcher = l => new Dispatcher(l, {token: 'tok-c2'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  let dispatcher = makeDispatcher(ledger)
  let engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  const sent = []
  const fakeNotifier = {
    hasDigestChannel: () => true,
    async sendDigest(text, opts) {
      sent.push({text, opts, at: fakeNow})
      return {sent: true, configured: true, channel: 'feishu_room'}
    }
  }
  const notifyCfg = {anomalyDigest: {notify: {enabled: true, dryRun: false, minIntervalSeconds: 0, retryBackoffSeconds: 60}}}
  let healthSnap = formatHealthSnapshot(makeAllOkComponents(), [])

  const makeConsumer = (l, d, e) => createAnomalyDigestConsumer({
    ledger: l,
    engine: e,
    notifier: fakeNotifier,
    policy: () => notifyCfg,
    clock: () => fakeNow,
    collectInputs: () => ({
      taskViews: d.views(l.list()),
      healthSnapshot: healthSnap
    })
  })

  let consumer = makeConsumer(ledger, dispatcher, engine)

  // 2a) 完全无异常：评估多次 -> 零发送
  const clean1 = await consumer.evaluateAndNotify()
  const clean2 = await consumer.evaluateAndNotify()
  assert.equal(clean1.action, 'no_changes')
  assert.equal(clean2.action, 'no_changes')
  assert.equal(sent.length, 0, '无变化时必须零发送')

  // 2b) 新增停滞任务（12 分钟 > 10 分钟阈值 -> 1x 档）-> 发送 1 条
  const stuck = createStuckRunningTask(ledger, fakeNow, {title: '跨档测试任务', minutesAgo: 12})
  const firstNew = await consumer.evaluateAndNotify()
  assert.equal(firstNew.action, 'sent')
  assert.equal(sent.length, 1)

  // 2c) 重复评估（仅过 2 分钟，未跨 2x 档）-> 零发送
  fakeNow += 2 * 60 * 1000
  const dup1 = await consumer.evaluateAndNotify()
  const dup2 = await consumer.evaluateAndNotify()
  assert.equal(dup1.action, 'no_changes')
  assert.equal(dup2.action, 'no_changes')
  assert.equal(sent.length, 1, '重复评估不得重复发送')

  // 2d) 模拟重启（关闭 SQLite 并用同一目录新建 Ledger / Engine / Consumer）-> 绝不重复发！
  ledger.db.close()
  ledger = new Ledger(root)
  cleanupLedgers.push(ledger)
  dispatcher = makeDispatcher(ledger)
  engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })
  consumer = makeConsumer(ledger, dispatcher, engine)

  const afterRestart = await consumer.evaluateAndNotify()
  assert.equal(afterRestart.action, 'no_changes')
  assert.equal(afterRestart.sent, false)
  assert.equal(sent.length, 1, '重启后已持久化异常不得重复发送')

  // 2e) 停滞跨 2x 档（再过 10 分钟，总停滞 24 分钟 >= 20 分钟）-> 发 1 条 worsened
  fakeNow += 10 * 60 * 1000
  const worsened = await consumer.evaluateAndNotify()
  assert.equal(worsened.action, 'sent')
  assert.equal(sent.length, 2)
  assert.ok(sent[1].text.includes('恶化 1'))

  // 2f) 续命恢复（心跳）-> 只发 1 条 recovered；再评零发送
  dispatcher.recordTaskHeartbeat(stuck.id, {source: 'executor', detail: 'alive', ts: new Date(fakeNow).toISOString()})
  const recovered = await consumer.evaluateAndNotify()
  assert.equal(recovered.action, 'sent')
  assert.equal(sent.length, 3)
  assert.ok(sent[2].text.includes('已恢复 1'))

  const afterRecovered = await consumer.evaluateAndNotify()
  assert.equal(afterRecovered.action, 'no_changes')
  assert.equal(sent.length, 3, '恢复通知只发一次，不重复轰炸')
})

test('3) 发送失败不吞变化 + 失败退避防轰炸 + 失败日志与健康信号可观测 + 重试成功后恢复健康', async t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const baseNow = Date.parse('2026-12-10T10:00:00.000Z')
  let fakeNow = baseNow
  const secretTok = 'sk-test-redact-fixture-1234567890'
  const dispatcher = new Dispatcher(ledger, {token: secretTok}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy(),
    redactFn: text => redact(text, {token: secretTok})
  })

  createStuckRunningTask(ledger, baseNow, {title: '断网期间停滞任务', minutesAgo: 30})
  const healthSnap = formatHealthSnapshot(makeAllOkComponents(), [])

  let shouldFail = true
  let attempts = 0
  const sent = []
  const errorLogs = []

  const consumer = createAnomalyDigestConsumer({
    ledger,
    engine,
    notifier: {
      hasDigestChannel: () => true,
      async sendDigest(text, opts) {
        attempts += 1
        if (shouldFail) {
          throw new Error(`飞书 HTTP 503 upstream error token=${secretTok}`)
        }
        sent.push({text, opts})
        return {sent: true, configured: true, channel: 'feishu_room'}
      }
    },
    policy: () => ({
      anomalyDigest: {
        notify: {
          enabled: true,
          dryRun: false,
          minIntervalSeconds: 0,
          retryBackoffSeconds: 120
        }
      }
    }),
    clock: () => fakeNow,
    redactFn: text => redact(text, {token: secretTok}),
    logger: {error: msg => errorLogs.push(String(msg))}
  ,
    collectInputs: () => ({
      taskViews: dispatcher.views(ledger.list()),
      healthSnapshot: healthSnap
    })
  })

  // 3a) 首次发送失败 -> 状态不推进（变化不丢），日志与健康信号可观测，且脱敏无泄漏
  const fail1 = await consumer.evaluateAndNotify()
  assert.equal(fail1.ok, false)
  assert.equal(fail1.action, 'send_failed')
  assert.equal(fail1.sent, false)
  assert.equal(fail1.committed, false)
  assert.equal(attempts, 1)
  assert.equal(sent.length, 0)
  assert.equal(errorLogs.length, 1)
  assert.equal(errorLogs[0].includes(secretTok), false, '失败日志不得泄露敏感令牌')

  const stFail = consumer.status()
  assert.equal(stFail.health, 'degraded')
  assert.equal(stFail.consecutive_failures, 1)
  assert.ok(stFail.last_failure_at)
  assert.ok(stFail.last_error && !stFail.last_error.includes(secretTok), '健康信号错误信息须脱敏')
  assert.ok(stFail.next_retry_at)

  // 关键断言：engine.peek 仍看到这条待报变化（绝未吞掉）
  const pending = engine.peek({taskViews: dispatcher.views(ledger.list()), healthSnapshot: healthSnap, nowMs: fakeNow})
  assert.equal(pending.has_changes, true)
  assert.equal(pending.counts.new, 1)

  // 3b) 退避窗口内再次评估（仅过 30 秒 < 120 秒）-> 触发 backoff，绝不重复轰炸失败通道
  fakeNow += 30 * 1000
  const backedOff = await consumer.evaluateAndNotify()
  assert.equal(backedOff.ok, true)
  assert.equal(backedOff.action, 'backoff')
  assert.equal(backedOff.sent, false)
  assert.equal(backedOff.committed, false)
  assert.equal(attempts, 1, '退避窗口内不得重复调用通知通道')

  // 3c) 超过退避窗口（再过 100 秒，总计 130 秒 >= 120 秒），通道恢复 -> 重试成功送出原待报变化并 commit
  shouldFail = false
  fakeNow += 100 * 1000
  const retried = await consumer.evaluateAndNotify()
  assert.equal(retried.ok, true)
  assert.equal(retried.action, 'sent')
  assert.equal(retried.sent, true)
  assert.equal(retried.committed, true)
  assert.equal(attempts, 2)
  assert.equal(sent.length, 1)
  assert.ok(sent[0].text.includes('断网期间停滞任务'))

  // 恢复健康状态 & 待报变化已消费
  const stOk = consumer.status()
  assert.equal(stOk.health, 'ok')
  assert.equal(stOk.consecutive_failures, 0)
  assert.equal(stOk.next_retry_at, null)
  assert.ok(stOk.last_sent_at)
  assert.equal(engine.peek({taskViews: dispatcher.views(ledger.list()), healthSnapshot: healthSnap, nowMs: fakeNow}).has_changes, false)
})

test('4) 最小发送间隔与小时/日防轰炸上限（节流不吞变化，窗口放开后自动补发）', async t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  const baseNow = Date.parse('2026-12-10T11:00:00.000Z')
  let fakeNow = baseNow
  const dispatcher = new Dispatcher(ledger, {token: 'tok-c4'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => fakeNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => fakeNow,
    policy: () => dispatcher.policy()
  })

  const sent = []
  let notifyPolicy = {
    enabled: true,
    dryRun: false,
    minIntervalSeconds: 600, // 10 分钟最小间隔
    maxPerHour: 2,
    maxPerDay: 3,
    retryBackoffSeconds: 60
  }
  const healthSnap = formatHealthSnapshot(makeAllOkComponents(), [])
  const consumer = createAnomalyDigestConsumer({
    ledger,
    engine,
    notifier: {
      hasDigestChannel: () => true,
      async sendDigest(text) {
        sent.push({text, at: fakeNow})
        return {sent: true, configured: true, channel: 'feishu_room'}
      }
    },
    policy: () => ({anomalyDigest: {notify: notifyPolicy}}),
    clock: () => fakeNow,
    collectInputs: () => ({
      taskViews: dispatcher.views(ledger.list()),
      healthSnapshot: healthSnap
    })
  })

  // 第 1 条发送成功（T+0）
  createStuckRunningTask(ledger, fakeNow, {title: '节流测试-1', minutesAgo: 20})
  assert.equal((await consumer.evaluateAndNotify()).action, 'sent')
  assert.equal(sent.length, 1)

  // T+2m 新增第 2 个异常 -> 命中 minIntervalSeconds(10m) 节流，不发且不吞变化
  fakeNow += 2 * 60 * 1000
  createStuckRunningTask(ledger, fakeNow, {title: '节流测试-2', minutesAgo: 20})
  const rMin = await consumer.evaluateAndNotify()
  assert.equal(rMin.action, 'throttled_min_interval')
  assert.equal(rMin.sent, false)
  assert.equal(rMin.committed, false)
  assert.equal(sent.length, 1)
  assert.equal(engine.peek({taskViews: dispatcher.views(ledger.list()), healthSnapshot: healthSnap, nowMs: fakeNow}).counts.new, 1)

  // T+11m 越过最小间隔 -> 自动发出被暂存的「节流测试-2」（本小时第 2 条）
  fakeNow += 9 * 60 * 1000
  const r2 = await consumer.evaluateAndNotify()
  assert.equal(r2.action, 'sent')
  assert.equal(sent.length, 2)
  assert.ok(sent[1].text.includes('节流测试-2'))

  // T+25m 新增第 3 个异常 -> 满足最小间隔但命中 maxPerHour(2) 上限，不发且不吞变化
  fakeNow += 14 * 60 * 1000
  createStuckRunningTask(ledger, fakeNow, {title: '节流测试-3', minutesAgo: 20})
  const rHour = await consumer.evaluateAndNotify()
  assert.equal(rHour.action, 'throttled_hourly_cap')
  assert.equal(rHour.committed, false)
  assert.equal(sent.length, 2)

  // T+65m 滑出第 1 条的 1 小时窗 -> 发出「节流测试-3」（本日第 3 条）
  fakeNow += 40 * 60 * 1000
  const r3 = await consumer.evaluateAndNotify()
  assert.equal(r3.action, 'sent')
  assert.equal(sent.length, 3)
  assert.ok(sent[2].text.includes('节流测试-3'))

  // T+130m 新增第 4 个异常 -> 命中 maxPerDay(3) 上限，不发且不吞变化
  fakeNow += 65 * 60 * 1000
  createStuckRunningTask(ledger, fakeNow, {title: '节流测试-4', minutesAgo: 20})
  const rDay = await consumer.evaluateAndNotify()
  assert.equal(rDay.action, 'throttled_daily_cap')
  assert.equal(rDay.committed, false)
  assert.equal(sent.length, 3)
  assert.equal(consumer.status().sent_last_day, 3)
})

test('5) 真实 AnomalyNotify.sendDigest 接线（假 request 注入，绝不真发飞书）+ 定时调度与并发防重入锁', async t => {
  const root = makeTempHub(t)
  const ledger = new Ledger(root)
  t.after(() => ledger.db.close())

  // 5a) feishu_room 通道：假 request 拦截 tenant_access_token 与 im/v1/messages
  const calls = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({url, body})
    if (url.includes('/tenant_access_token/')) {
      return {ok: true, status: 200, json: async () => ({code: 0, tenant_access_token: 'mock-tok', expire: 3600})}
    }
    return {ok: true, status: 200, json: async () => ({code: 0, data: {message_id: 'om_mock_1'}})}
  }
  const notifyRoom = new AnomalyNotify(ledger, {phase2: {anomalyFeishu: true, feishuRoomId: 'oc_mock_room_123456'}}, {
    request: fakeFetch,
    credentials: () => ({app_id: 'cli_mock', app_secret: 'sec_mock'})
  })
  assert.equal(notifyRoom.hasDigestChannel(), true)
  const resRoom = await notifyRoom.sendDigest('测试合并异常摘要', {uuid: 'adig-test-1'})
  assert.equal(resRoom.sent, true)
  assert.equal(resRoom.channel, 'feishu_room')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].body.receive_id, 'oc_mock_room_123456')
  assert.equal(calls[1].body.uuid, 'adig-test-1')

  // 5b) sweep_feishu 回退通道（feishu_room 未开启时走 sweepNotify）
  const sweepCalls = []
  const fakeSweepFetch = async (url, init) => {
    sweepCalls.push({url, body: JSON.parse(init.body)})
    if (url.includes('/tenant_access_token/')) {
      return {ok: true, status: 200, json: async () => ({code: 0, tenant_access_token: 'mock-sweep-tok'})}
    }
    return {ok: true, status: 200, json: async () => ({code: 0})}
  }
  const sweepNotify = new FeishuNotify(ledger.db, 'ou_mock_user_12345678', {
    request: fakeSweepFetch,
    credentials: () => ({app_id: 'cli_s', app_secret: 'sec_s'})
  })
  const notifySweepFallback = new AnomalyNotify(ledger, {}, {enabled: false, sweepNotify})
  const resSweep = await notifySweepFallback.sendDigest('巡检回退异常摘要', {uuid: 'adig-sweep-1'})
  assert.equal(resSweep.sent, true)
  assert.equal(resSweep.channel, 'sweep_feishu')
  assert.equal(sweepCalls.length, 2)

  // 5c) 未配置任何通道时返回 configured:false，且不报错崩溃
  const notifyEmpty = new AnomalyNotify(ledger, {}, {enabled: false, sweepNotify: null})
  assert.equal(notifyEmpty.hasDigestChannel(), false)
  const resEmpty = await notifyEmpty.sendDigest('无通道摘要')
  assert.equal(resEmpty.sent, false)
  assert.equal(resEmpty.configured, false)

  // 5d) 失败向上抛出错误，绝不静默吞错
  const notifyFail = new AnomalyNotify(ledger, {phase2: {anomalyFeishu: true, feishuRoomId: 'oc_mock_room_123456'}}, {
    request: async () => ({ok: false, status: 500, json: async () => ({code: 999})}),
    credentials: () => ({app_id: 'cli_mock', app_secret: 'sec_mock'})
  })
  await assert.rejects(() => notifyFail.sendDigest('失败测试摘要'), /飞书鉴权失败/)

  // 5e) 定时调度器（start/stop）+ 并发慢发送防重入锁
  const baseNow = Date.parse('2026-12-10T12:00:00.000Z')
  const dispatcher = new Dispatcher(ledger, {token: 'tok-c5'}, () => {}, {
    root,
    source: makeFakeSource(),
    clock: () => baseNow,
    dshHealth: () => true
  })
  const engine = createAnomalyDigestEngine(ledger, {
    clock: () => baseNow,
    policy: () => dispatcher.policy()
  })
  createStuckRunningTask(ledger, baseNow, {title: '定时与并发测试任务', minutesAgo: 30})
  const healthSnap = formatHealthSnapshot(makeAllOkComponents(), [])

  let slowSendCount = 0
  const consumer = createAnomalyDigestConsumer({
    ledger,
    engine,
    notifier: {
      hasDigestChannel: () => true,
      async sendDigest() {
        slowSendCount += 1
        await sleep(80)
        return {sent: true, configured: true, channel: 'feishu_room'}
      }
    },
    policy: () => ({
      anomalyDigest: {
        notify: {enabled: true, dryRun: false, intervalMs: 25, minIntervalSeconds: 0}
      }
    }),
    clock: () => baseNow,
    collectInputs: () => ({
      taskViews: dispatcher.views(ledger.list()),
      healthSnapshot: healthSnap
    })
  })
  t.after(() => consumer.stop())

  consumer.start({immediate: true})
  // 在慢发送进行期间再手动触发并发调用 -> 必须命中 skipped_inflight，绝不双发
  await sleep(10)
  const overlap = await consumer.evaluateAndNotify()
  assert.equal(overlap.action, 'skipped_inflight')
  await sleep(140)
  consumer.stop()
  assert.equal(slowSendCount, 1, '并发重叠与多轮定时器触发最终仅发 1 条')
})

test('6) 端到端真实 Hub 定时消费 + 假本地回环通知 + 失败可观测与不吞变化 + 真实重启零重复', async t => {
  const root = makeTempHub(t)
  const port = await freePort()
  const unusedCanvasPort = await freePort()
  const mockWebhook = await startMockWebhookServer(t)

  const token = randomBytes(24).toString('hex')
  const readOnlyToken = randomBytes(24).toString('hex')
  const execAuth = {Authorization: `Bearer ${token}`}

  // 显式以 0600 写 config.json（默认 umask 022 稳定通过）；默认不开启 anomalyDigest.notify，并隔离宿主 Magpie/Tailscale 抖动
  writeConfig0600(path.join(root, 'config.json'), {
    port,
    token,
    readOnlyToken,
    canvasPort: unusedCanvasPort,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false},
    notifications: {
      webhook: {
        enabled: true,
        url: mockWebhook.url,
        format: 'json'
      }
    }
  })

  // 预置 1 条卡死执行中任务 + 1 条 4 天前待验收积压任务
  const seedLedger = new Ledger(root)
  const nowMs = Date.now()
  const tStuck = createStuckRunningTask(seedLedger, nowMs, {title: 'E2E 主动消费停滞任务', minutesAgo: 35})
  const tReview = createAgedBacklogTask(seedLedger, nowMs, {title: 'E2E 积压验收任务', status: '待验收', hoursAgo: 96})
  seedLedger.db.close()

  // ── 启动 Hub 实例 1 ──
  const hub1 = await startHubServer(t, {root, port, token})

  // 1) 默认关闭态：/health 反映 disabled，本地假通知端 0 收到，且待报变化未吞
  await sleep(300)
  assert.equal(mockWebhook.received.length, 0, '默认关闭时绝不外发')
  const hDisabled = await (await fetch(`${hub1.base}/health`, {headers: execAuth})).json()
  assert.equal(hDisabled.anomaly_digest.consumer.enabled, false)
  assert.equal(hDisabled.anomaly_digest.consumer.health, 'disabled')
  assert.equal(hDisabled.anomaly_digest.has_changes, true)

  // 2) 通过 /api/policy 开启 dry-run（intervalSeconds: 1）-> 定时器触发但零发送、不吞变化
  const pDry = await fetch(`${hub1.base}/api/policy`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      patch: {
        anomalyDigest: {
          notify: {
            enabled: true,
            dryRun: true,
            intervalSeconds: 1,
            minIntervalSeconds: 1,
            retryBackoffSeconds: 1
          }
        }
      }
    })
  })
  assert.equal(pDry.status, 200)

  let dryObserved = null
  for (let i = 0; i < 30; i++) {
    await sleep(150)
    const h = await (await fetch(`${hub1.base}/health`, {headers: execAuth})).json()
    if (h.anomaly_digest?.consumer?.totals?.dry_run_hits >= 1) {
      dryObserved = h
      break
    }
  }
  assert.ok(dryObserved, 'dry-run 定时评估应在数秒内运行一次')
  assert.equal(dryObserved.anomaly_digest.consumer.health, 'dry_run')
  assert.equal(mockWebhook.received.length, 0, 'dry-run 必须零发送')
  assert.equal(dryObserved.anomaly_digest.has_changes, true, 'dry-run 绝不可吞掉待报变化')

  // 3) 模拟下游通知端 503 故障，切为 live -> 失败可观测（/health degraded + 日志），且待报变化不丢
  mockWebhook.setMode('fail503')
  const pLive = await fetch(`${hub1.base}/api/policy`, {
    method: 'POST',
    headers: {...execAuth, 'Content-Type': 'application/json'},
    body: JSON.stringify({
      patch: {
        anomalyDigest: {
          notify: {
            enabled: true,
            dryRun: false,
            intervalSeconds: 1,
            minIntervalSeconds: 1,
            retryBackoffSeconds: 1
          }
        }
      }
    })
  })
  assert.equal(pLive.status, 200)

  let failHealth = null
  for (let i = 0; i < 35; i++) {
    await sleep(150)
    const h = await (await fetch(`${hub1.base}/health`, {headers: execAuth})).json()
    if (h.anomaly_digest?.consumer?.consecutive_failures >= 1) {
      failHealth = h
      break
    }
  }
  assert.ok(failHealth, '发送失败必须反映在 /health 消费端健康信号上')
  assert.equal(failHealth.anomaly_digest.consumer.health, 'degraded')
  assert.ok(failHealth.anomaly_digest.consumer.last_error)
  assert.ok(failHealth.anomaly_digest.consumer.next_retry_at)
  assert.ok(failHealth.health_summary.includes('异常摘要推送连续失败'), '/health 顶层 health_summary 应暴露推送失败')
  assert.ok(hub1.getStderr().includes('[anomaly-digest-consumer]'), '发送失败必须写入可观测错误日志')

  // 验证发送失败后待报变化绝未被吞掉
  const digestAfterFail = await (await fetch(`${hub1.base}/api/anomalies/digest`, {headers: execAuth})).json()
  assert.equal(digestAfterFail.has_changes, true)
  assert.ok(digestAfterFail.changes.new.some(x => x.key === `task_stalled:${tStuck.id}`))

  // 4) 模拟下游恢复 200 -> 退避后自动重试，恰好发出 1 条合并摘要并提交状态，健康恢复
  const failedAttemptsCount = mockWebhook.received.length
  mockWebhook.setMode('ok')

  let okHealth = null
  for (let i = 0; i < 40; i++) {
    await sleep(150)
    const h = await (await fetch(`${hub1.base}/health`, {headers: execAuth})).json()
    if (h.anomaly_digest?.consumer?.health === 'ok' && h.anomaly_digest?.consumer?.last_sent_at) {
      okHealth = h
      break
    }
  }
  assert.ok(okHealth, '下游恢复后应自动重试成功并恢复健康态')
  assert.equal(okHealth.anomaly_digest.consumer.consecutive_failures, 0)
  assert.equal(okHealth.anomaly_digest.has_changes, false)

  // 再等 1.5s 确认稳定期零重复发送
  await sleep(1500)
  const okDeliveries = mockWebhook.received.slice(failedAttemptsCount).filter(r => r.mode === 'ok')
  assert.equal(okDeliveries.length, 1, '重试成功后稳定期仅应有 1 条合并摘要')
  const sentText = okDeliveries[0].body?.text || ''
  assert.ok(sentText.includes('E2E 主动消费停滞任务'))
  assert.ok(sentText.includes('待验收'))
  assert.ok(sentText.includes('起始(since)'))
  assert.ok(sentText.includes('严重度：'))
  assert.ok(sentText.includes('建议动作：'))

  // 5) 真实重启 Hub（同 HUB_HOME 启实例 2），等 > 2 个评估间隔 -> 零重复发送！
  await hub1.stop()
  const countBeforeRestart = mockWebhook.received.length
  const hub2 = await startHubServer(t, {root, port, token})
  await sleep(2300)
  assert.equal(mockWebhook.received.length, countBeforeRestart, '真实重启 Hub 后绝不可重复发送已提交异常')

  // 最终确认：原始 2 条任务仍在、状态零篡改
  const allTasks = await (await fetch(`${hub2.base}/tasks`, {headers: execAuth})).json()
  assert.equal(allTasks.length, 2)
  assert.equal(allTasks.find(x => x.id === tStuck.id).status, '执行中')
  assert.equal(allTasks.find(x => x.id === tReview.id).status, '待验收')
})

test('7) formatAnomalyDigestMessage 折叠超长分组与策略解析边界校验', () => {
  const manyNew = Array.from({length: 7}, (_, idx) => ({
    key: `task_stalled:t-${idx}`,
    title: `任务停滞 · #t${idx}`,
    what: `第 ${idx + 1} 条停滞`,
    since: '2026-12-10T01:00:00.000Z',
    duration_human: '3小时',
    severity: 'critical',
    tier_label: '持续滞留 (≥2×阈值)',
    suggested_action: '检查日志'
  }))
  const text = formatAnomalyDigestMessage({
    generated_at: '2026-12-10T04:00:00.000Z',
    summary: '异常变化：新增 7 项',
    counts: {new: 7, worsened: 0, recovered: 0, active: 7, suppressed: 0, active_by_severity: {critical: 7, warning: 0, info: 0}},
    changes: {new: manyNew, worsened: [], recovered: []}
  }, {maxItemsPerSection: 3})

  assert.ok(text.includes('新增 7'))
  assert.ok(text.includes('其余 4 项未展开'))

  const pol = resolveAnomalyDigestNotifyPolicy({
    anomalyDigest: {
      notify: {enabled: true, dryRun: false, intervalSeconds: 0, minIntervalSeconds: -5, maxPerHour: 0, maxPerDay: 999999}
    }
  })
  assert.equal(pol.enabled, true)
  assert.equal(pol.intervalSeconds, 1)
  assert.equal(pol.minIntervalSeconds, 0)
  assert.equal(pol.maxPerHour, 1)
  assert.equal(pol.maxPerDay, 5000)
})
