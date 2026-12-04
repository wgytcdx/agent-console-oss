import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {isExpiredOrInvalidQuotaRow, pruneExpiredBatches} from '../src/quota-tiers.mjs'
import {DEFAULT_QUOTA_REFRESH_INTERVAL_MS, MagpieSource, normalizeQuotas, parseAgyCliUsageOutput, readAgyPowertoolsQuota, watchMagpieQuotas} from '../src/magpie-sync.mjs'
import {isExternalAssetExpired, listExternalAssets} from '../src/external-assets.mjs'
import {Ledger} from '../src/ledger.mjs'
import {createAssetTestLedger} from './fixtures/external-assets.mjs'

test('额度模块自动清除过期与失效非付费账号及过期赠包，同时严格保留全部付费会员与健康渠道', t => {
  const nowMs = Date.parse('2026-12-02T15:30:00Z')

  // 1) Pure helpers
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'antigravity', tier_group: 'paid', healthy: true, availability: 'stale'}, undefined, nowMs), false, '付费会员始终保留')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'codex', tier_group: 'free', expiry_state: 'expired', expired_plan: true, healthy: false}, undefined, nowMs), true, '已过期套餐清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'zcode', tier_group: 'unknown', expiry_state: 'expired', healthy: false}, undefined, nowMs), true, '停用且过期清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'aws-quick', tier_group: 'trial', availability: 'stale', healthy: true, needs_relogin: true}, undefined, nowMs), true, '非付费登录凭证过期失效清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'google-vertex', tier_group: 'unknown', availability: 'unknown', healthy: false}, undefined, nowMs), true, '不健康失效渠道清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'zed', tier_group: 'unknown', availability: 'unknown', healthy: true, balance: null}, undefined, nowMs), true, '已停用且无余量账号清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'agnes', tier_group: 'unknown', availability: 'verified', healthy: true, balance: {amount: 0.1, unit: 'USD'}}, undefined, nowMs), true, '已下线残余小额渠道清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'zhipu', tier_group: 'free', availability: 'verified', healthy: true, balance: {amount: 0, unit: 'CNY'}, windows: []}, undefined, nowMs), true, '零现金余额账号自动清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'qoder', tier_group: 'free', availability: 'verified', healthy: true, windows: [{name: 'Credits', remaining_pct: 0, resets_at_utc: null, duration_seconds: null}]}, undefined, nowMs), true, '非周期性额度耗尽账号自动清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'atomcode', tier_group: 'trial', availability: 'verified', healthy: true, windows: [{name: '5h window', remaining_pct: 0, resets_at_utc: '2026-12-02T18:00:00Z', duration_seconds: 18000}]}, undefined, nowMs), false, '周期性重置窗口归零保留')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'google', tier_group: 'cash', availability: 'verified', healthy: true, provider_off: true, balance: null, windows: []}, undefined, nowMs), true, 'Magpie 已停用且无余额渠道清除')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'deepseek', tier_group: 'cash', availability: 'verified', healthy: true, provider_off: true, balance: {amount: 13.47, unit: 'CNY'}, windows: []}, undefined, nowMs), false, 'Magpie 已停用但有真实余额渠道保留')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'carbon-bridge', tier_group: 'unknown', availability: 'verified', healthy: true}, undefined, nowMs), false, '有效已核验桥接保留')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'workbuddy', tier_group: 'free', availability: 'verified', healthy: true, expiry_state: 'expiring'}, undefined, nowMs), false, '健康临期免费包保留')

  const pruned = pruneExpiredBatches([
    {name: '旧赠包', expires_at_utc: '2026-11-30T00:00:00Z', remaining_amount: 50},
    {name: '新赠包', expires_at_utc: '2026-12-10T00:00:00Z', remaining_amount: 100}
  ], nowMs)
  assert.deepEqual(pruned.map(b => b.name), ['新赠包'])

  // 2) MagpieSource.publicSnapshot filters expired/invalid rows while keeping snapshot() intact
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cleanup-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  const readAt = new Date().toISOString()
  const futureReset = new Date(Date.now() + 3 * 3600 * 1000).toISOString()
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'codex', name: 'codex', models: ['gpt-6.2-sol']},
      {id: 'zcode', name: 'zcode', models: []},
      {id: 'workbuddy', name: 'workbuddy', models: ['deepseek-v4.1-flash']}
    ]
  }))
  fs.writeFileSync(path.join(dir, 'quotas.json'), JSON.stringify({
    'codex/paid-user@example.com': {
      at: readAt,
      quota: {provider: 'codex', user: 'paid-user@example.com', plan: 'plus', readAt, windows: [{name: '5 hours', used: 10, resetsAt: futureReset}]}
    },
    'codex/expired-free@example.com': {
      at: readAt,
      quota: {provider: 'codex', user: 'expired-free@example.com', plan: 'free', readAt, error: 'plan expired', windows: []}
    },
    'workbuddy/healthy-free': {
      at: readAt,
      quota: {provider: 'workbuddy', user: 'healthy-free', plan: 'Free plan', readAt, windows: [{name: 'daily', used: 20, resetsAt: futureReset}]}
    }
  }))
  fs.writeFileSync(path.join(dir, 'quota-history.json'), '{}')
  fs.writeFileSync(path.join(dir, 'credits-daily.json'), '{}')

  const src = new MagpieSource(dir, '/usr/bin/false')
  assert.equal(src.snapshot().rows.length, 4, '内部原始快照保留全量记录（含 zcode 占位行）')
  const pub = src.publicSnapshot()
  assert.equal(pub.rows.length, 2, '实时额度面板自动剔除过期与已停用失效账号')
  assert.equal(pub.filtered_expired_count, 2)
  assert.ok(pub.rows.some(r => r.account === 'paid-user@example.com'))
  assert.ok(pub.rows.some(r => r.provider === 'workbuddy'))
  assert.ok(!pub.rows.some(r => r.account === 'expired-free@example.com'))
  assert.ok(!pub.rows.some(r => r.provider === 'zcode'))
})

test('外部资产台账 listExternalAssets({includeExpired: false}) 自动过滤过期与耗尽资产', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-asset-cleanup-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  const ledger = createAssetTestLedger(root)
  t.after(() => ledger.db.close())

  const now = new Date('2040-04-11T15:30:00Z')
  const all = listExternalAssets(ledger.db, {includeExpired: true, date: now})
  const active = listExternalAssets(ledger.db, {includeExpired: false, date: now})
  assert.equal(all.length, 14)
  assert.equal(active.length, 12, '2040-04-11 时自动清除已过期合成资产')
  assert.ok(!all.some(a => a.id === 'google-ultra-flow'), '已移除 Google AI Ultra 外部资产种子')
  assert.equal(all.find(a => a.id === 'colab-pro-plus')?.provider, 'google-colab')
  assert.ok(!active.some(a => a.id === 'bailian-qwen-mt-image'))
  assert.ok(!active.some(a => a.id === 'qiniu-conatus'))
  assert.ok(active.some(a => a.id === 'zhipu-starter-media'))
  assert.equal(isExternalAssetExpired({id: 'x', status: 'active', total: 10, remaining: 0, resets_at: null}, +now), true)
  assert.equal(isExternalAssetExpired({id: 'y', status: 'active', total: 10, remaining: 0, resets_at: '2026-12-10T00:00:00Z'}, +now), false, '可周期重置的配额不因暂时归零被清除')
})

test('Google AI Ultra(20x) 双源实时额度同步 + Magpie 权威实时对齐与文件变更准实时同步', async t => {
  assert.equal(DEFAULT_QUOTA_REFRESH_INTERVAL_MS, 15000, '后台准实时轮询周期缩短为 15 秒')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'antigravity', account: 'ultra-fixture@example.com', plan: 'Google AI Ultra(20x)', tier_group: 'paid', healthy: true, availability: 'verified'}), false, 'Google AI Ultra(20x) 付费账户正常保留')
  assert.equal(isExpiredOrInvalidQuotaRow({provider: 'antigravity', account: 'ghost@example.com', plan: 'Google AI Pro', tier_group: 'paid', healthy: false, availability: 'unknown', windows: []}), true, 'Magpie 未返回余量的 Antigravity 影子空卡自动隐藏')

  const agyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-'))
  t.after(() => fs.rmSync(agyDir, {recursive: true, force: true}))
  const nowMs = Date.now()
  const reset5h = nowMs + 3 * 3600000
  const reset7d = nowMs + 6 * 86400000
  fs.writeFileSync(path.join(agyDir, 'account-timeline.json'), JSON.stringify([
    {email: 'ultra-fixture@example.com', sinceMs: nowMs - 60000}
  ]))
  fs.writeFileSync(path.join(agyDir, 'quota-samples.json'), JSON.stringify([
    {id: 'ultra-fixture@example.com::gemini-5h', resetTimeMs: reset5h, lastAt: nowMs - 2000, checkpoints: [{atMs: nowMs - 2000, fraction: 0.76}]},
    {id: 'ultra-fixture@example.com::gemini-weekly', resetTimeMs: reset7d, lastAt: nowMs - 2000, checkpoints: [{atMs: nowMs - 2000, fraction: 0.94}]},
    {id: 'ultra-fixture@example.com::3p-5h', resetTimeMs: reset5h, lastAt: nowMs - 2000, checkpoints: [{atMs: nowMs - 2000, fraction: 0.25}]},
    {id: 'ultra-fixture@example.com::3p-weekly', resetTimeMs: reset7d, lastAt: nowMs - 2000, checkpoints: [{atMs: nowMs - 2000, fraction: 0.5}]}
  ]))
  const parsedPowertools = readAgyPowertoolsQuota(agyDir, {account: 'Ultra-Fixture@example.com', plan: 'Google AI Ultra(20x)', nowMs})
  assert.equal(parsedPowertools.user, 'Ultra-Fixture@example.com')
  assert.deepEqual(parsedPowertools.windows.map(w => [w.name, w.used]), [
    ['Gemini · 5 hours', 24],
    ['Gemini · 7 days', 6],
    ['Claude & GPT · 5 hours', 75],
    ['Claude & GPT · 7 days', 50]
  ])

  const parsedCli = parseAgyCliUsageOutput(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {name: 'Gemini Models', buckets: [{id: 'gemini-weekly', remaining_fraction: 0.93, reset_time: new Date(reset7d).toISOString()}, {id: 'gemini-5h', remaining_fraction: 0.75, reset_time: new Date(reset5h).toISOString()}]},
          {name: 'Claude and GPT models', buckets: [{id: '3p-weekly', remaining_fraction: 0.5, reset_time: new Date(reset7d).toISOString()}, {id: '3p-5h', remaining_fraction: 0, reset_time: new Date(reset5h).toISOString()}]}
        ]
      }
    }
  }), {account: 'ultra-fixture@example.com', plan: 'Google AI Ultra(20x)'})
  assert.deepEqual(parsedCli.windows.map(w => [w.name, w.used]), [
    ['Gemini · 5 hours', 25],
    ['Gemini · 7 days', 7],
    ['Claude & GPT · 5 hours', 100],
    ['Claude & GPT · 7 days', 50]
  ])

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-realtime-'))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  const nowIso = new Date().toISOString()
  const resetIso = new Date(Date.now() + 3600000).toISOString()
  const staleIso = '2026-11-29T09:33:04.000Z'

  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({
    providers: [
      {id: 'antigravity', name: 'antigravity', models: []},
      {id: 'codex', name: 'codex', models: ['gpt-6.2-sol']},
      {id: 'codex-pool', name: '共享池', models: ['gpt-6.2-sol']},
      {id: 'codearts', name: 'codearts', models: ['deepseek-v4.1-flash']}
    ]
  }))
  fs.writeFileSync(path.join(dir, 'quotas.json'), JSON.stringify({
    'antigravity/ultra-old@example.com': {
      at: staleIso,
      quota: {provider: 'antigravity', user: 'ultra-old@example.com', plan: 'Google AI Ultra', readAt: staleIso, windows: [{name: 'Gemini 4 Carbon (High)', used: 0}]}
    },
    'codex/deleted-account@example.com': {
      at: staleIso,
      quota: {provider: 'codex', user: 'deleted-account@example.com', plan: 'team', readAt: staleIso, windows: [{name: '5 hours', used: 20}]}
    },
    'codex/active@example.com': {
      at: nowIso,
      spans: [{span: 18000000000000}],
      quota: {provider: 'codex', user: 'active@example.com', plan: 'plus', readAt: nowIso, windows: [{name: '5 hours', used: 10, resetsAt: resetIso}]}
    },
    'codearts/iam::acct1': {
      at: nowIso,
      spans: [{}, {aside: true}],
      quota: {provider: 'codearts', user: '152****9907', plan: '体验版', readAt: nowIso, windows: [{name: '总积分', used: 5, limit: 1000}, {name: '参考子池', used: 1, limit: 500}]}
    }
  }))
  fs.writeFileSync(path.join(dir, 'quota-history.json'), JSON.stringify({
    'codex|deleted-account@example.com': {'5 hours': [{at: nowIso, left: 80, resetsAt: resetIso}]}
  }))
  fs.writeFileSync(path.join(dir, 'credits-daily.json'), '{}')

  const long401 = '401 Unauthorized: {"error":{"code":null,"message":"the API key ending in deba is not an enabled magpie gateway key: it is disabled, removed or mistyped","param":null,"type":"authentication_error"}}'
  const liveFeed = [
    {provider: 'codex', user: 'active@example.com', plan: 'plus', readAt: nowIso, windows: [{name: '5 hours', used: 12, resetsAt: resetIso}]},
    {provider: 'codearts', alias: '152****9907', user: 'iam::acct1', plan: '体验版', readAt: nowIso, windows: [{name: '总积分', used: 5, limit: 1000}, {name: '参考子池', used: 1, limit: 500}]},
    {provider: 'codex-pool', error: long401, windows: []}
  ]

  // 1) Authoritative live sync drops ghost accounts from stale quotas.json & history while preserving spans & >160-char errors
  const src = new MagpieSource(dir, '/usr/bin/false', {useGatewayHttp: false, liveThrottleMs: 0})
  src.fetchLiveQuotas = async () => liveFeed
  const changes = []
  const unsub = src.onChange(ev => changes.push(ev))
  t.after(unsub)

  await src.refresh({force: true, liveOnly: true})
  const pub = src.publicSnapshot()
  assert.equal(src.liveAuthoritative, true)
  assert.equal(changes.length, 1, '首次实时同步变更后触发 onChange 事件供 WebSocket 推送')
  assert.ok(!pub.rows.some(r => r.provider === 'antigravity'), '未配置本地 Antigravity 数据源时，已下线的 antigravity 空占位不再出现')

  // Verify MagpieSource with agyPowertoolsDir injects ultra-fixture@example.com as rank-0 Paid row with all 4 pool windows
  const srcWithUltra = new MagpieSource(dir, '/usr/bin/false', {
    useGatewayHttp: false,
    liveThrottleMs: 0,
    agyPowertoolsDir: agyDir,
    agyAccount: 'ultra-fixture@example.com',
    agyPlan: 'Google AI Ultra(20x)'
  })
  srcWithUltra.fetchLiveQuotas = async () => liveFeed
  await srcWithUltra.refresh({force: true, liveOnly: true})
  const pubUltra = srcWithUltra.publicSnapshot()
  assert.equal(pubUltra.rows[0]?.account, 'ultra-fixture@example.com', 'Google AI Ultra(20x) 排在付费会员首位')
  assert.equal(pubUltra.rows[0]?.tier_label, 'Google AI Ultra(20x)')
  assert.deepEqual(pubUltra.rows[0]?.windows.map(w => [w.name, w.remaining_pct]), [
    ['Gemini · 5 hours', 76],
    ['Gemini · 7 days', 94],
    ['Claude & GPT · 5 hours', 25],
    ['Claude & GPT · 7 days', 50]
  ])
  assert.ok(!pub.rows.some(r => r.account === 'deleted-account@example.com'), 'Magpie 已移除的 codex 历史账号不再残留')
  assert.equal(pub.rows.find(r => r.account === 'active@example.com')?.windows?.[0]?.remaining_pct, 88)
  const codeartsRow = pub.rows.find(r => r.provider === 'codearts')
  assert.equal(codeartsRow?.windows?.find(w => w.name === '参考子池')?.pool, 'reference', '权威实时模式下保留 quotas.json 的 spans 池分类')
  const fkRow = pub.rows.find(r => r.provider === 'codex-pool')
  assert.equal(fkRow?.needs_relogin, true, '超 160 字符的 401 报错完整保留并触发需重登诊断')

  // 2) File watcher detects Magpie file write and triggers debounced live sync + onChange push
  let usedPct = 12
  src.fetchLiveQuotas = async () => [
    {provider: 'codex', user: 'active@example.com', plan: 'plus', readAt: new Date().toISOString(), windows: [{name: '5 hours', used: usedPct, resetsAt: resetIso}]}
  ]
  const watcher = watchMagpieQuotas(src, {debounceMs: 40})
  t.after(() => watcher.close())
  await new Promise(r => setTimeout(r, 80))
  usedPct = 35
  fs.writeFileSync(path.join(dir, 'quotas.json'), JSON.stringify({'codex/active@example.com': {at: new Date().toISOString(), quota: {provider: 'codex', user: 'active@example.com', plan: 'plus', readAt: new Date().toISOString(), windows: [{name: '5 hours', used: 35, resetsAt: resetIso}]}}}))
  await new Promise(resolve => {
    const start = Date.now()
    const check = () => {
      if (src.publicSnapshot().rows.find(r => r.account === 'active@example.com')?.windows?.[0]?.remaining_pct === 65) return resolve()
      if (Date.now() - start > 5000) return resolve()
      setTimeout(check, 40)
    }
    check()
  })
  assert.equal(src.publicSnapshot().rows.find(r => r.account === 'active@example.com')?.windows?.[0]?.remaining_pct, 65, 'Magpie 配置文件变更后准实时同步最新余量')
  assert.ok(changes.length >= 2, '余量变化触发新一轮 onChange 通知')
})
