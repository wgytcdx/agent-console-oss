import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {
  DEFAULT_AGY_CLI_BACKOFF_STEPS_MS,
  MagpieSource,
  USAGE_INDEX_SYMBOL,
  UsageTailIndex,
  WATCHED_MAGPIE_FILES,
  parseUsage,
  stability,
  watchMagpieQuotas
} from '../src/magpie-sync.mjs'
import {
  USAGE_WATERMARK_OVERLAP_MS,
  applyDailyQuarantine,
  shanghaiDay,
  shanghaiDayFromMs,
  syncTodayQuarantineFromHistory
} from '../src/daily-quarantine.mjs'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

function makeTmpDir(t, prefix = 'usage-tail-perf-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

function jline(obj) {
  return JSON.stringify(obj) + '\n'
}

test('1) 含 10 分钟跨午夜乱序与 >14 天 callerKeyId 的 usage.jsonl 固件与暴力全扫 100% 一致', t => {
  const dir = makeTmpDir(t, 'usage-parity-')
  const usageFile = path.join(dir, 'usage.jsonl')
  const hubRoot = makeTmpDir(t, 'usage-parity-hub-')
  for (const sub of ['data', 'logs', 'workspaces']) fs.mkdirSync(path.join(hubRoot, sub), {recursive: true})

  // Anchor around Asia/Shanghai midnight 2026-12-08 00:00:00+08:00 === 2026-12-07T16:00:00.000Z
  const midnightUtcMs = Date.parse('2026-12-07T16:00:00.000Z')
  const nowMs = midnightUtcMs + 12 * 60_000 // 2026-12-08 00:12:00+08:00
  const DAY = 24 * 3600_000
  const HOUR = 3600_000
  const WEEK = 7 * DAY

  const initialEntries = [
    // >14 days ago: callerKeyId audit rows MUST be retained across full history
    {
      t: new Date(nowMs - 20 * DAY).toISOString(),
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      status: 200,
      rid: 'req-20d-1',
      callerKeyId: 'key-old-20d',
      providerAccount: 'free-a',
      in: 1200,
      out: 300,
      usd: 0
    },
    {
      t: new Date(nowMs - 16 * DAY).toISOString(),
      provider: null,
      model: null,
      status: 403,
      rejected: true,
      rid: 'req-16d-unattr',
      callerKeyId: 'key-unattr-16d',
      in: 0,
      out: 0,
      usd: 0,
      err: 'blocked model'
    },
    {
      t: new Date(nowMs - 15 * DAY).toISOString(),
      provider: 'codex',
      served: 'gpt-6.2-sol',
      status: 200,
      rid: 'req-15d-unauth',
      callerKeyId: 'key-unauth-15d',
      providerAccount: 'paid-a',
      in: 500,
      out: 250,
      actualCostUsd: 0.05
    },
    // 9 days ago: outside 7d stability window & outside 2d error retention
    {
      t: new Date(nowMs - 9 * DAY).toISOString(),
      provider: 'raccoon',
      model: 'sn-deepseek-v4-1-flash-1017',
      status: 429,
      rid: 'req-9d-err',
      err: 'HTTP 429 rate limited'
    },
    {
      t: new Date(nowMs - 8 * DAY).toISOString(),
      provider: 'codearts',
      model: 'glm-5',
      status: 200,
      rid: 'req-8d-ok'
    },
    // Exact 7d sliding window boundary: all 3 inside the SAME clock hour (nowMs - 7d is 16:12Z)
    {
      t: new Date(nowMs - WEEK - 30_000).toISOString(), // 16:11:30Z -> strictly > 7d old -> EXCLUDED
      provider: 'boundary-prov',
      model: 'm1',
      status: 500,
      rid: 'req-7d-out'
    },
    {
      t: new Date(nowMs - WEEK).toISOString(), // 16:12:00Z -> exact 7d -> INCLUDED
      provider: 'boundary-prov',
      model: 'm1',
      status: 200,
      rid: 'req-7d-exact'
    },
    {
      t: new Date(nowMs - WEEK + 30_000).toISOString(), // 16:12:30Z -> inside 7d -> INCLUDED
      provider: 'boundary-prov',
      model: 'm1',
      status: 503,
      rid: 'req-7d-in'
    },
    // Interior 7d traffic + rejected filtering + noise filtering + equal-timestamp tie-break
    {
      t: new Date(nowMs - 3 * DAY).toISOString(),
      provider: 'codearts',
      model: 'glm-5',
      status: 200,
      rid: 'req-3d-ok'
    },
    {
      t: new Date(nowMs - 2 * DAY).toISOString(),
      provider: 'codearts',
      model: 'glm-5',
      status: 403,
      rejected: true, // excluded by stability()
      rid: 'req-2d-rej403'
    },
    {
      t: new Date(nowMs - 2 * DAY + 1000).toISOString(),
      provider: 'codearts',
      model: 'glm-5',
      status: 429,
      rejected: true, // included by stability() because status === 429
      rid: 'req-2d-rej429'
    },
    {
      t: new Date(nowMs - 2 * HOUR).toISOString(),
      provider: 'codearts',
      model: 'glm-5',
      status: 500,
      rid: 'req-tie-1'
    },
    {
      t: new Date(nowMs - 2 * HOUR).toISOString(), // identical ms -> later line wins lastStatus=200
      provider: 'codearts',
      model: 'glm-5',
      status: 200,
      rid: 'req-tie-2'
    },
    // Noise rows MUST be skipped identically
    {
      t: new Date(nowMs - 60_000).toISOString(),
      agent: 'alice-acceptance',
      provider: 'raccoon',
      model: 'glm-5',
      status: 429,
      rid: 'req-noise-1'
    },
    {
      t: new Date(nowMs - 55_000).toISOString(),
      provider: 'raccoon',
      model: 'missing-model',
      status: 500,
      rid: 'req-noise-2'
    },
    // Cross-midnight out-of-order entries around Asia/Shanghai 2026-12-08 00:00:00+08:00:
    // 1) 2026-12-08 00:04:00+08:00 arrives FIRST
    {
      t: new Date(midnightUtcMs + 4 * 60_000).toISOString(),
      provider: 'raccoon',
      model: 'sn-deepseek-v4-1-flash-1017',
      status: 429,
      rid: 'req-today-0004',
      err: 'HTTP 429 Too Many Requests'
    },
    // 2) 2026-12-07 23:54:00+08:00 arrives AFTER (10 minutes earlier, previous Shanghai day!)
    {
      t: new Date(midnightUtcMs - 6 * 60_000).toISOString(),
      provider: 'zhipu',
      model: 'glm-4.5',
      status: 429,
      rid: 'req-yest-2354',
      err: 'HTTP 429 rate_limit'
    },
    // 3) 2026-12-08 00:10:00+08:00 advances today's watermark to 00:10:00+08:00
    {
      t: new Date(midnightUtcMs + 10 * 60_000).toISOString(),
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      status: 503,
      rid: 'req-today-0010',
      callerKeyId: 'key-today-1',
      providerAccount: 'free-a',
      in: 0,
      out: 0,
      usd: 0,
      err: 'Service temporarily unavailable'
    }
  ]

  fs.writeFileSync(usageFile, initialEntries.map(jline).join(''))

  const src = new MagpieSource(dir, '/usr/bin/false', {useGatewayHttp: false})
  const dbIndexed = new DatabaseSync(':memory:')
  t.after(() => dbIndexed.close())

  // First quarantine poll at 2026-12-08 00:11:00+08:00 (advances watermark to 00:10:00+08:00)
  syncTodayQuarantineFromHistory(dbIndexed, {
    usage: src.usage(),
    now: new Date(midnightUtcMs + 11 * 60_000)
  })

  // Now append late-arriving out-of-order entries:
  // - 590.6 seconds (9m50.6s) earlier than watermark 00:10:00 -> 00:00:09.400+08:00 (MUST be caught by 15m overlap!)
  // - cross-midnight late entry at 2026-12-07 23:59:30+08:00 (belongs to yesterday, NOT today!)
  // - a future entry at nowMs + 5m (same hour as nowMs -> MUST be excluded from stability(usage, nowMs)!)
  const lateEntries = [
    {
      t: new Date(midnightUtcMs + 10 * 60_000 - 590_600).toISOString(), // 00:00:09.400+08:00
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      status: 502,
      rid: 'req-today-late-590s',
      err: 'Bad Gateway'
    },
    {
      t: new Date(midnightUtcMs + 10 * 60_000 - 580_000).toISOString(), // 00:00:20+08:00
      provider: 'minimax-code',
      model: 'minimax-m2',
      status: 429,
      rid: 'req-today-late-429',
      err: 'rate_limit exceeded'
    },
    {
      t: new Date(midnightUtcMs - 30_000).toISOString(), // 2026-12-07 23:59:30+08:00
      provider: 'zhipu',
      model: 'glm-4.5',
      status: 500,
      rid: 'req-yest-late-2359',
      err: 'Internal Server Error'
    },
    {
      t: new Date(nowMs + 5 * 60_000).toISOString(), // > nowMs in same hour -> excluded from stability(usage, nowMs)
      provider: 'codearts',
      model: 'glm-5',
      status: 502,
      rid: 'req-future-5m'
    }
  ]
  fs.appendFileSync(usageFile, lateEntries.map(jline).join(''))

  // Second incremental poll after late out-of-order append
  const indexedUsage = src.usage()
  syncTodayQuarantineFromHistory(dbIndexed, {
    usage: indexedUsage,
    now: new Date(nowMs)
  })
  // Third repeated poll MUST be idempotent
  syncTodayQuarantineFromHistory(dbIndexed, {
    usage: src.usage(),
    now: new Date(nowMs)
  })

  // Brute-force baseline from full file read
  const fullContent = fs.readFileSync(usageFile, 'utf8')
  const bfRows = parseUsage(fullContent, {includeUnattributed: true})
  const dbBrute = new DatabaseSync(':memory:')
  t.after(() => dbBrute.close())
  syncTodayQuarantineFromHistory(dbBrute, {usage: bfRows, now: new Date(nowMs)})

  // A) Quarantine parity on today (2026-12-08)
  const qIndexed = dbIndexed.prepare('SELECT day,scope_key,provider,model,fail_count,banned FROM model_daily_quarantine ORDER BY day,scope_key').all()
  const qBrute = dbBrute.prepare('SELECT day,scope_key,provider,model,fail_count,banned FROM model_daily_quarantine ORDER BY day,scope_key').all()
  assert.deepEqual(qIndexed, qBrute, '当日 quarantine 增量索引结果必须与暴力全扫 100% 一致')

  // Verify the 590.6s late-arriving errors were captured (workbuddy hit 503 + late 502 => fail_count=2, banned=1; minimax-code late 429 => banned=1)
  const wbToday = qIndexed.find(r => r.scope_key === 'workbuddy/deepseek-v4.1-flash')
  assert.equal(wbToday?.fail_count, 2, '590.6 秒晚到 502 必须被 15 分钟重叠窗捕获')
  assert.equal(wbToday?.banned, 1)
  assert.ok(qIndexed.some(r => r.scope_key === 'minimax-code/minimax-m2' && r.banned === 1), '580 秒晚到 429 必须触发避让')
  assert.ok(!qIndexed.some(r => r.provider === 'zhipu'), '跨午夜前一日 23:54/23:59 错误不得污染今日避让')

  // B) Quarantine parity on yesterday (2026-12-07) — retained in todayErrorsByDay!
  const yestNow = new Date(midnightUtcMs - 10_000)
  const dbYestIdx = new DatabaseSync(':memory:')
  const dbYestBf = new DatabaseSync(':memory:')
  t.after(() => { dbYestIdx.close(); dbYestBf.close() })
  syncTodayQuarantineFromHistory(dbYestIdx, {usage: indexedUsage, now: yestNow})
  syncTodayQuarantineFromHistory(dbYestBf, {usage: bfRows, now: yestNow})
  assert.deepEqual(
    dbYestIdx.prepare('SELECT day,scope_key,fail_count,banned FROM model_daily_quarantine ORDER BY day,scope_key').all(),
    dbYestBf.prepare('SELECT day,scope_key,fail_count,banned FROM model_daily_quarantine ORDER BY day,scope_key').all(),
    '前一日跨午夜乱序错误索引必须与暴力全扫 100% 一致'
  )

  // C) 7-day sliding stability parity (including sub-hour boundary & future > nowMs exclusion & tie-break)
  const stabIndexed = stability(indexedUsage, nowMs)
  const stabBrute = stability(bfRows, nowMs)
  assert.equal(stabIndexed.size, stabBrute.size, '7d stability 线路数量必须与全扫完全一致')
  for (const [key, expected] of stabBrute) {
    assert.deepEqual(stabIndexed.get(key), expected, `7d stability 指标不一致: ${key}`)
  }
  // Confirm boundary-prov excluded the -7d-30s row and kept the exact -7d and -7d+30s rows
  assert.deepEqual(stabIndexed.get('boundary-prov/m1'), {
    total: 2,
    success: 1,
    lastStatus: 503,
    lastAt: nowMs - WEEK + 30_000
  })
  // Confirm future +5m row was NOT counted in stability(usage, nowMs)
  assert.equal(stabIndexed.get('codearts/glm-5').lastStatus, 200)
  // Confirm index compactness: only 2 days in todayErrorsByDay, <= 169 hourly buckets covering 168h
  const idx = src.usageIndex()
  assert.ok(idx.todayErrorsByDay.size <= 2, `todayErrorsByDay 应仅保留当日与前一日，实际=${idx.todayErrorsByDay.size}`)
  assert.ok(idx.stabilityBuckets.size <= 169, `stabilityBuckets 不得超过 168h 滑窗，实际=${idx.stabilityBuckets.size}`)

  // D) Compatibility: parseUsage(filePath) & stability(filePath, nowMs)
  assert.equal(parseUsage(usageFile, {includeUnattributed: true}).length, bfRows.length)
  assert.deepEqual([...stability(usageFile, nowMs).entries()], [...stabBrute.entries()])

  // E) Full >14d callerKeyId audit parity via real Dispatcher.dashboard() (dispatch.mjs:4281-4295)
  const bfCallerRows = bfRows.filter(r => r.callerKeyId)
  assert.equal(indexedUsage.length, bfCallerRows.length, '全量 callerKeyId 记录（含 >14 天历史）必须 100% 保留')
  assert.equal(idx.callerKeyAudit.size, 4)
  assert.equal(idx.getCallerRows('key-old-20d').length, 1)
  assert.equal(idx.getCallerRows('key-unattr-16d').length, 1)
  assert.equal(idx.getCallerRows('key-unauth-15d').length, 1)

  const ledger = new Ledger(hubRoot)
  t.after(() => ledger.db.close())
  const t1 = ledger.tx(() => ledger.create({title: '旧运行审计1', description: '20天前', lead: 'whale', assignee: 'whale'}))
  const t2 = ledger.tx(() => ledger.create({title: '旧运行审计2', description: '15天前越权', lead: 'whale', assignee: 'whale'}))
  const tsOld = new Date(nowMs - 20 * DAY).toISOString()
  ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,provider,model,account,state,outcome,request_count,gateway_key_id,reserved_at,updated_at)
    VALUES(?,?,?,?,?,?,'settled','complete',1,?,?,?)`)
    .run('run-20d', t1.id, 'idem-20d', 'workbuddy', 'deepseek-v4.1-flash', null, 'key-old-20d', tsOld, tsOld)
  ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,provider,model,account,state,outcome,request_count,gateway_key_id,reserved_at,updated_at)
    VALUES(?,?,?,?,?,?,'settled','complete',1,?,?,?)`)
    .run('run-15d-unauth', t2.id, 'idem-15d-unauth', 'workbuddy', 'deepseek-v4.1-flash', null, 'key-unauth-15d', tsOld, tsOld)

  const makeDash = usageSource => {
    const d = new Dispatcher(ledger, {token: 't'.repeat(40)}, () => {}, {
      root: hubRoot,
      source: usageSource,
      gateway: {issue: async () => ({id: 'k', key: 'k'}), revoke: async () => true}
    })
    return d.dashboard()
  }
  const dashIndexed = makeDash(src)
  const dashBrute = makeDash({
    directory: dir,
    live: [],
    probes: {},
    snapshot: () => src.snapshot(),
    publicSnapshot: () => src.publicSnapshot(),
    usage: () => bfRows
  })
  assert.equal(dashIndexed.unauthorized_charges, 1, '15 天前的越权扣费必须在 dashboard 审计中检出')
  assert.equal(dashIndexed.unauthorized_charges, dashBrute.unauthorized_charges)
  assert.equal(dashIndexed.unverified_runs, dashBrute.unverified_runs)
})

test('2) 增量 tail 末行 \\n 保护、截断 UTF-8 字节安全拼接、跨块读取与文件截断/轮转/删除重置', t => {
  const dir = makeTmpDir(t, 'usage-tail-edge-')
  const usageFile = path.join(dir, 'usage.jsonl')
  const tail = new UsageTailIndex(usageFile)
  const baseMs = Date.parse('2026-12-08T04:00:00.000Z')

  // Missing file returns empty without crashing
  assert.equal(tail.sync().length, 0)
  assert.equal(tail.lastOffset, 0)

  // Step 1: Write 1 complete line + 1 incomplete half JSON line (no trailing \n)
  const line1 = jline({
    t: new Date(baseMs).toISOString(),
    provider: 'codearts',
    model: 'glm-5',
    status: 200,
    rid: 'r1',
    callerKeyId: 'k1',
    in: 10,
    out: 20
  })
  const line2Full = jline({
    t: new Date(baseMs + 1000).toISOString(),
    provider: 'raccoon',
    model: 'sn-deepseek',
    status: 429,
    rid: 'r2',
    callerKeyId: 'k2',
    err: '上游限流触发429·中文完整校验'
  })
  const line1Bytes = Buffer.byteLength(line1, 'utf8')
  const line2Buf = Buffer.from(line2Full, 'utf8')
  // Split strictly inside the 3-byte UTF-8 sequence of '限' (0xE9 0x99 0x90)
  const utf8Mark = Buffer.from('限', 'utf8')
  const markOffset = line2Buf.indexOf(utf8Mark)
  assert.ok(markOffset > 0, 'fixture must contain multi-byte UTF-8 marker')
  const splitPoint = markOffset + 2 // cut after 2 of 3 bytes!

  fs.writeFileSync(usageFile, Buffer.concat([Buffer.from(line1, 'utf8'), line2Buf.subarray(0, splitPoint)]))
  tail.sync()
  assert.equal(tail.lastOffset, line1Bytes, '字节偏移严禁越过最后一个完整 \\n')
  assert.equal(tail.linesIngested, 1, '未以 \\n 结尾的半行与截断 UTF-8 绝不可提前解析')
  assert.equal(tail.callerRows.length, 1)
  assert.equal(tail.getErrorsForDay(shanghaiDayFromMs(baseMs)).length, 0)

  // Repeated sync with no new bytes is an instant no-op
  tail.sync()
  assert.equal(tail.lastOffset, line1Bytes)
  assert.equal(tail.linesIngested, 1)

  // Step 2: Append remaining byte of '限' + rest of JSON + '\n'
  fs.appendFileSync(usageFile, line2Buf.subarray(splitPoint))
  tail.sync()
  assert.equal(tail.lastOffset, line1Bytes + line2Buf.length, '补齐 \\n 后偏移推进到完整末尾')
  assert.equal(tail.linesIngested, 2)
  assert.equal(tail.callerRows.length, 2)
  const row2 = tail.getCallerRows('k2')[0]
  assert.equal(row2.err, '上游限流触发429·中文完整校验', '跨次追加拼接的 UTF-8 中文不得出现乱码/替换符')
  assert.ok(!row2.err.includes('\uFFFD'))
  assert.equal(tail.getErrorsForDay(shanghaiDayFromMs(baseMs + 1000)).length, 1)

  // Step 3: Append >300KB burst to cross the 256KB chunk boundary mid-line
  const burstLines = []
  for (let i = 0; i < 2200; i++) {
    burstLines.push(jline({
      t: new Date(baseMs + 2000 + i * 100).toISOString(),
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      status: 200,
      rid: `burst-${i}`,
      padding: 'x'.repeat(80)
    }))
  }
  const burstStr = burstLines.join('')
  assert.ok(Buffer.byteLength(burstStr, 'utf8') > 300 * 1024, 'burst must exceed 256KB tail chunk size')
  fs.appendFileSync(usageFile, burstStr)
  tail.sync()
  assert.equal(tail.linesIngested, 2202)
  assert.equal(tail.getStability(baseMs + 300_000).get('workbuddy/deepseek-v4.1-flash').total, 2200)

  // Step 4: In-place truncation (size < lastOffset on same inode) resets and rebuilds all 3 indexes
  const resetBeforeTrunc = tail.resetCount
  const shortAfterTrunc = jline({
    t: new Date(baseMs + 500_000).toISOString(),
    provider: 'codearts',
    model: 'glm-5',
    status: 502,
    rid: 'after-trunc',
    callerKeyId: 'k-trunc',
    err: 'HTTP 502'
  })
  fs.writeFileSync(usageFile, shortAfterTrunc)
  tail.sync()
  assert.equal(tail.resetCount, resetBeforeTrunc + 1, '文件截断必须触发归零重建')
  assert.equal(tail.linesIngested, 1)
  assert.equal(tail.callerRows.length, 1)
  assert.equal(tail.getCallerRows('k1').length, 0, '截断前的旧 callerKey 索引必须清空')
  assert.equal(tail.getCallerRows('k-trunc').length, 1)
  assert.equal(tail.getStability(baseMs + 600_000).has('workbuddy'), false, '截断前的旧 stability 桶必须清空')

  // Step 5: Log rotation (rename old file, create brand-new LARGER file with new inode)
  const resetBeforeRot = tail.resetCount
  fs.renameSync(usageFile, usageFile + '.1')
  const rotatedContent = [
    jline({t: new Date(baseMs + 700_000).toISOString(), provider: 'minimax-code', model: 'm2', status: 200, rid: 'rot-1', callerKeyId: 'k-rot-1', padding: 'y'.repeat(120)}),
    jline({t: new Date(baseMs + 701_000).toISOString(), provider: 'minimax-code', model: 'm2', status: 429, rid: 'rot-2', callerKeyId: 'k-rot-2', err: 'HTTP 429', padding: 'z'.repeat(120)})
  ].join('')
  assert.ok(Buffer.byteLength(rotatedContent) > tail.lastOffset, '轮转新文件更大，专门验证 stat.ino !== lastIno 检测')
  fs.writeFileSync(usageFile, rotatedContent)
  tail.sync()
  assert.equal(tail.resetCount, resetBeforeRot + 1, '文件轮转 (inode 变化) 必须触发归零重建')
  assert.equal(tail.linesIngested, 2)
  assert.equal(tail.getCallerRows('k-trunc').length, 0)
  assert.equal(tail.getCallerRows('k-rot-1').length, 1)
  assert.equal(tail.getCallerRows('k-rot-2').length, 1)
  assert.equal(tail.getErrorsForDay(shanghaiDayFromMs(baseMs + 701_000)).length, 1)

  // Step 6: File deletion resets cleanly
  fs.unlinkSync(usageFile)
  assert.equal(tail.sync().length, 0)
  assert.equal(tail.lastOffset, 0)
  assert.equal(tail.linesIngested, 0)
})

test('3) WATCHED_MAGPIE_FILES 已移除 usage.jsonl，写入 usage.jsonl 不触发 fs.watch 配额刷新', async t => {
  assert.equal(WATCHED_MAGPIE_FILES.has('usage.jsonl'), false, 'usage.jsonl 必须从 WATCHED_MAGPIE_FILES 移除')
  assert.equal(WATCHED_MAGPIE_FILES.has('quotas.json'), true)

  const dir = makeTmpDir(t, 'watch-no-usage-')
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({providers: []}))
  fs.writeFileSync(path.join(dir, 'quotas.json'), '{}')
  fs.writeFileSync(path.join(dir, 'quota-history.json'), '{}')
  fs.writeFileSync(path.join(dir, 'credits-daily.json'), '{}')
  fs.writeFileSync(path.join(dir, 'usage.jsonl'), '')

  const src = new MagpieSource(dir, '/usr/bin/false', {useGatewayHttp: false, liveThrottleMs: 0})
  let refreshCalls = 0
  src.refresh = async () => { refreshCalls++ }

  const watcher = watchMagpieQuotas(src, {debounceMs: 30})
  t.after(() => watcher.close())
  // Wait for macOS FSEvents to flush buffered initial file-creation events before measuring
  await new Promise(r => setTimeout(r, 150))
  refreshCalls = 0

  // Repeated appends to usage.jsonl must NOT trigger refresh()
  for (let i = 0; i < 3; i++) {
    fs.appendFileSync(path.join(dir, 'usage.jsonl'), jline({t: new Date().toISOString(), provider: 'codex', model: 'gpt-6.2-sol', status: 200}))
    await new Promise(r => setTimeout(r, 30))
  }
  await new Promise(r => setTimeout(r, 150))
  assert.equal(refreshCalls, 0, '追加 usage.jsonl 绝不可触发 fs.watch 刷新配额')

  // Writing quotas.json STILL triggers debounced refresh()
  fs.writeFileSync(path.join(dir, 'quotas.json'), JSON.stringify({}))
  await new Promise(resolve => {
    const start = Date.now()
    const check = () => {
      if (refreshCalls > 0 || Date.now() - start > 3000) return resolve()
      setTimeout(check, 25)
    }
    check()
  })
  assert.ok(refreshCalls >= 1, '写入 quotas.json 仍应正常触发配额刷新')
})

test('4) computeFingerprint() 剔除 provider_read_at/readAt/probe_at 易变时间戳，数值不变绝不触发虚假广播', t => {
  const dir = makeTmpDir(t, 'fingerprint-stable-')
  const t0 = Date.now() - 60_000
  const resetIso = new Date(Date.now() + 4 * 3600_000).toISOString()

  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'codex', name: 'codex', models: ['gpt-6.2-sol']},
      {id: 'deepseek', name: 'deepseek', models: ['deepseek-chat']}
    ]
  }))
  const writeQuotas = (readAtIso, usedPct, resetSecs) => {
    fs.writeFileSync(path.join(dir, 'quotas.json'), JSON.stringify({
      'codex/u@example.com': {
        at: readAtIso,
        quota: {
          provider: 'codex',
          user: 'u@example.com',
          plan: 'plus',
          readAt: readAtIso,
          windows: [
            {name: '5 hours', used: usedPct, resetsAt: resetIso},
            {name: 'Daily', used: 20, resetSecs}
          ]
        }
      },
      'deepseek/default': {
        at: readAtIso,
        quota: {
          provider: 'deepseek',
          user: 'default',
          readAt: readAtIso,
          balance: '¥15.50',
          windows: []
        }
      }
    }))
  }
  fs.writeFileSync(path.join(dir, 'quota-history.json'), '{}')
  fs.writeFileSync(path.join(dir, 'credits-daily.json'), '{}')
  writeQuotas(new Date(t0).toISOString(), 15, 7200)

  const src = new MagpieSource(dir, '/usr/bin/false', {
    useGatewayHttp: false,
    directProvider: {enabled: true, model: 'gpt-4o-mini'}
  })
  src.probes = {
    deepseek: {api_ok: true, balance: {amount: 15.5, unit: 'CNY'}, probe_at: new Date(t0).toISOString()}
  }
  const events = []
  src.onChange(ev => events.push(ev))

  assert.equal(src.notifyIfChanged(), true, '首次初始化记录基线指纹')
  assert.equal(events.length, 1)
  const fp1 = src.computeFingerprint().fingerprint

  // Advance provider_read_at, readAt, probe_at, and jitter resetSecs by 4s with SAME quota values
  const t1 = t0 + 15_000
  writeQuotas(new Date(t1).toISOString(), 15, 7185)
  src.probes = {
    deepseek: {api_ok: true, balance: {amount: 15.5, unit: 'CNY'}, probe_at: new Date(t1).toISOString()}
  }
  src.snapCache = {stamp: '', liveRef: null, liveAuth: false, at: 0, value: null}

  const fp2 = src.computeFingerprint().fingerprint
  assert.equal(fp2, fp1, '仅 provider_read_at / readAt / probe_at 变化时指纹必须完全不变')
  assert.equal(src.notifyIfChanged(), false, '额度未变化时绝不得触发虚假 quotas_updated 通知')
  assert.equal(events.length, 1)

  // Real quota change (used 15 -> 32) MUST change fingerprint and notify
  writeQuotas(new Date(t0 + 30_000).toISOString(), 32, 7170)
  src.snapCache = {stamp: '', liveRef: null, liveAuth: false, at: 0, value: null}
  const fp3 = src.computeFingerprint().fingerprint
  assert.notEqual(fp3, fp1, '真实余量变化必须更新指纹')
  assert.equal(src.notifyIfChanged(), true)
  assert.equal(events.length, 2)

  // Real balance change via probe MUST also change fingerprint and notify
  src.probes = {
    deepseek: {api_ok: true, balance: {amount: 14.2, unit: 'CNY'}, probe_at: new Date(t0 + 45_000).toISOString()}
  }
  src.snapCache = {stamp: '', liveRef: null, liveAuth: false, at: 0, value: null}
  assert.equal(src.notifyIfChanged(), true)
  assert.equal(events.length, 3)
})

test('5) agyCliQuota 拉取失败按 60s → 120s → 300s 退避冷却，杜绝 15 秒重试风暴，成功后重置退避', async t => {
  assert.deepEqual(DEFAULT_AGY_CLI_BACKOFF_STEPS_MS, [60_000, 120_000, 300_000])

  const dir = makeTmpDir(t, 'agy-backoff-')
  const fakeHome = makeTmpDir(t, 'agy-home-')
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), {recursive: true})
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({providers: []}))
  fs.writeFileSync(path.join(dir, 'quotas.json'), '{}')
  fs.writeFileSync(path.join(dir, 'quota-history.json'), '{}')
  fs.writeFileSync(path.join(dir, 'credits-daily.json'), '{}')

  const countFile = path.join(dir, 'agy-invocations.log')
  const okFlag = path.join(dir, 'agy-succeed.flag')
  const fakeAgy = path.join(dir, 'fake-agy.sh')
  const resetIso = new Date(Date.now() + 3 * 3600_000).toISOString()
  fs.writeFileSync(fakeAgy, `#!/bin/sh
echo tick >> "${countFile}"
if [ -f "${okFlag}" ]; then
  printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","remaining_fraction":0.8,"reset_time":"${resetIso}"}]}]}}}'
  exit 0
fi
echo "transient error" >&2
exit 1
`, {mode: 0o755})

  const invocations = () => fs.existsSync(countFile)
    ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length
    : 0

  let clockMs = 1_700_000_000_000
  const src = new MagpieSource(dir, '/usr/bin/false', {
    useGatewayHttp: false,
    liveThrottleMs: 0,
    agyBinary: fakeAgy,
    agyHomeDir: fakeHome,
    agyAccount: 'ultra-test@example.com',
    allowProbeInCi: true,
    nowFn: () => clockMs
  })
  src.fetchLiveQuotas = async () => []

  // t = 0s: 1st attempt fails -> backoff 60s (retryAfter = +60s)
  await src.refresh()
  assert.equal(invocations(), 1)
  assert.equal(src.agyCliQuota, null)
  assert.equal(src.agyCliFailCount, 1)
  assert.equal(src.agyCliRetryAfter, clockMs + 60_000)

  // t = 15s, 30s, 45s: 15s timer ticks must NOT respawn agy
  for (const deltaSec of [15, 30, 45]) {
    clockMs = 1_700_000_000_000 + deltaSec * 1000
    await src.refresh()
  }
  assert.equal(invocations(), 1, '60s 冷却期内每 15s 刷新不得拉起 agy 子进程')

  // t = 60s: 2nd attempt fails -> backoff 120s (retryAfter = +180s)
  clockMs = 1_700_000_000_000 + 60_000
  await src.refresh()
  assert.equal(invocations(), 2)
  assert.equal(src.agyCliFailCount, 2)
  assert.equal(src.agyCliRetryAfter, clockMs + 120_000)

  // t = 75s .. 165s (including t = 120s probe tick!): must NOT respawn agy
  for (let sec = 75; sec <= 165; sec += 15) {
    clockMs = 1_700_000_000_000 + sec * 1000
    await src.refresh()
  }
  assert.equal(invocations(), 2, '120s 冷却期内（含 120s probe 周期）不得拉起 agy 子进程')

  // t = 180s: 3rd attempt fails -> backoff 300s (retryAfter = +480s)
  clockMs = 1_700_000_000_000 + 180_000
  await src.refresh()
  assert.equal(invocations(), 3)
  assert.equal(src.agyCliFailCount, 3)
  assert.equal(src.agyCliRetryAfter, clockMs + 300_000)

  // t = 195s .. 465s (19 consecutive 15s ticks): must NOT respawn agy
  for (let sec = 195; sec <= 465; sec += 15) {
    clockMs = 1_700_000_000_000 + sec * 1000
    await src.refresh()
  }
  assert.equal(invocations(), 3, '300s 冷却期内 19 次 15s 轮询均不得拉起 agy 子进程')

  // liveOnly: true at t = 480s must also NOT spawn agy
  clockMs = 1_700_000_000_000 + 480_000
  await src.refresh({liveOnly: true})
  assert.equal(invocations(), 3, 'liveOnly 刷新不得拉起 agy 子进程')

  // Enable success and run normal refresh at t = 480s -> recovers & clears backoff
  fs.writeFileSync(okFlag, 'ok')
  await src.refresh()
  assert.equal(invocations(), 4)
  assert.ok(src.agyCliQuota, '恢复后成功写入 agyCliQuota')
  assert.equal(src.agyCliQuota.windows[0]?.name, 'Gemini · 5 hours')
  assert.equal(src.agyCliFailCount, 0)
  assert.equal(src.agyCliRetryAfter, 0)
})

test('6) daily-quarantine 纯算术 shanghaiDay 精度、无 Intl 热路径、15m 重叠窗及 <0.5ms 热路径耗时', t => {
  assert.ok(USAGE_WATERMARK_OVERLAP_MS >= 15 * 60_000, '乱序重叠窗必须 >= 15 分钟以覆盖 590.6s 乱序')
  const dqSource = fs.readFileSync(new URL('../src/daily-quarantine.mjs', import.meta.url), 'utf8')
  assert.equal(dqSource.includes('Intl.DateTimeFormat'), false, 'daily-quarantine.mjs 热路径必须彻底移除 Intl.DateTimeFormat')

  // Verify arithmetic shanghaiDay matches Intl.DateTimeFormat across midnight/leap/year boundaries
  const refFmt = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'})
  const probes = [
    '2026-11-25T15:59:59.999Z',
    '2026-11-25T16:00:00.000Z',
    '2026-11-25T14:00:00+08:00',
    '2026-11-26T00:05:00+08:00',
    '2026-12-31T15:59:59.999Z',
    '2026-12-31T16:00:00.000Z',
    '2028-02-28T15:59:59.999Z',
    '2028-02-28T16:00:00.000Z',
    '2028-02-29T15:59:59.999Z',
    '2028-02-29T16:00:00.000Z'
  ]
  for (const iso of probes) {
    const d = new Date(iso)
    assert.equal(shanghaiDay(d), refFmt.format(d), `shanghaiDay(Date) 不一致: ${iso}`)
    assert.equal(shanghaiDay(iso), refFmt.format(d), `shanghaiDay(string) 不一致: ${iso}`)
    assert.equal(shanghaiDayFromMs(+d), refFmt.format(d), `shanghaiDayFromMs 不一致: ${iso}`)
  }

  // Hot-path latency budget check (< 0.5 ms per sync/apply on 5,000-line usage.jsonl)
  const dir = makeTmpDir(t, 'quarantine-perf-')
  const usageFile = path.join(dir, 'usage.jsonl')
  const nowMs = Date.parse('2026-12-08T08:00:00.000Z')
  const lines = []
  for (let i = 0; i < 4980; i++) {
    lines.push(jline({
      t: new Date(nowMs - (5000 - i) * 1000).toISOString(),
      provider: 'workbuddy',
      model: 'deepseek-v4.1-flash',
      status: 200,
      rid: `ok-${i}`
    }))
  }
  for (let i = 0; i < 20; i++) {
    lines.push(jline({
      t: new Date(nowMs - (20 - i) * 1000).toISOString(),
      provider: 'raccoon',
      model: 'sn-deepseek-v4-1-flash-1017',
      status: 429,
      rid: `err-${i}`,
      err: 'HTTP 429'
    }))
  }
  fs.writeFileSync(usageFile, lines.join(''))
  const src = new MagpieSource(dir, '/usr/bin/false', {useGatewayHttp: false})
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())

  const usage = src.usage()
  assert.ok(usage[USAGE_INDEX_SYMBOL], 'MagpieSource.usage() 必须挂载紧凑 UsageTailIndex 索引')
  const baseRanked = {
    candidates: [
      {provider: 'raccoon', model: 'sn-deepseek-v4-1-flash-1017', account_id: 'r1'},
      {provider: 'workbuddy', model: 'deepseek-v4.1-flash', account_id: 'w1'}
    ],
    traces: [],
    code: null
  }
  // Cold sync records the 20 errors
  const first = applyDailyQuarantine(db, baseRanked, {usage, now: new Date(nowMs)})
  assert.equal(first.candidates[0].provider, 'workbuddy')

  // Warm hot-path calls (100 iterations) must average well below 0.5 ms per call
  const tStart = performance.now()
  for (let i = 0; i < 100; i++) {
    applyDailyQuarantine(db, baseRanked, {usage: src.usage(), now: new Date(nowMs)})
  }
  const avgMs = (performance.now() - tStart) / 100
  assert.ok(avgMs < 0.5, `daily-quarantine 紧凑索引热路径单次耗时应 < 0.5ms，实际=${avgMs.toFixed(4)}ms`)

  // Plain-array fallback also catches 590.6s late-arriving out-of-order error within 15m overlap window
  const dbPlain = new DatabaseSync(':memory:')
  t.after(() => dbPlain.close())
  const arr = [
    {requestId: 'p-1', ts: new Date(nowMs).toISOString(), provider: 'codearts', model: 'glm-5', status: 503, err: 'HTTP 503'}
  ]
  syncTodayQuarantineFromHistory(dbPlain, {usage: arr, now: new Date(nowMs)})
  arr.push({
    requestId: 'p-late-590s',
    ts: new Date(nowMs - 590_600).toISOString(),
    provider: 'codearts',
    model: 'glm-5',
    status: 502,
    err: 'HTTP 502'
  })
  syncTodayQuarantineFromHistory(dbPlain, {usage: arr, now: new Date(nowMs)})
  const plainRow = dbPlain.prepare("SELECT fail_count, banned FROM model_daily_quarantine WHERE scope_key='codearts/glm-5'").get()
  assert.equal(plainRow?.fail_count, 2, '纯数组回退路径也必须覆盖 590.6s 乱序晚到错误')
  assert.equal(plainRow?.banned, 1)
})

test('7) 168 小时滑动窗口增量推进自动淘汰过期小时桶，无滑动漂移且与暴力全扫一致', t => {
  const dir = makeTmpDir(t, 'usage-168h-evict-')
  const usageFile = path.join(dir, 'usage.jsonl')
  const tail = new UsageTailIndex(usageFile)
  const HOUR = 3600_000
  const startMs = Date.parse('2026-12-01T00:30:00.000Z')

  // Write 210 consecutive hours in two incremental batches (0..120, then 121..209)
  const batch1 = []
  for (let h = 0; h <= 120; h++) {
    batch1.push(jline({
      t: new Date(startMs + h * HOUR).toISOString(),
      provider: 'slide-prov',
      model: 'm1',
      status: h % 4 === 0 ? 500 : 200,
      rid: `h-${h}`
    }))
  }
  fs.writeFileSync(usageFile, batch1.join(''))
  tail.sync()
  assert.equal(tail.stabilityBuckets.size, 121)

  const batch2 = []
  for (let h = 121; h <= 209; h++) {
    batch2.push(jline({
      t: new Date(startMs + h * HOUR).toISOString(),
      provider: 'slide-prov',
      model: 'm1',
      status: h % 4 === 0 ? 500 : 200,
      rid: `h-${h}`
    }))
  }
  fs.appendFileSync(usageFile, batch2.join(''))
  tail.sync()

  // Old hours (< maxHour - 168) MUST be naturally evicted
  assert.ok(tail.stabilityBuckets.size <= 169, `桶数不得超过 169，实际=${tail.stabilityBuckets.size}`)
  const queryNowMs = startMs + 209 * HOUR + 15 * 60_000 // +15m after last entry
  const idxStab = stability(tail, queryNowMs)
  const bfStab = stability(parseUsage(fs.readFileSync(usageFile, 'utf8')), queryNowMs)
  assert.deepEqual([...idxStab.entries()], [...bfStab.entries()], '210 小时增量推进后的 7d 滑窗统计必须与全扫 100% 一致')
  assert.equal(idxStab.get('slide-prov/m1').total, 168, '精准覆盖最近 168 小时无滑动漂移')
})
