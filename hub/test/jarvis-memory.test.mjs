import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {
  DEFAULT_JARVIS_MEMORY_POLICY,
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JarvisMemoryStore,
  createJarvisRuntime,
  scanMemoryForSecrets
} from '../src/jarvis/index.mjs'
import {
  buildAgyPromptFromMessages,
  buildConversationMessages,
  runJarvisAgentChatTurn
} from '../src/jarvis/agent-chat-runner.mjs'
import {buildNativeTurnPayload} from '../src/jarvis/native-agent-bridges.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')

function makeEnv(t, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-test-'))
  const db = new DatabaseSync(path.join(rootDir, 'ledger.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'jarvis-memory-epoch',
    signingSecret: 'jarvis-memory-test-signing-secret-2026',
    ...opts
  })
  t.after(() => {
    try { runtime.ws.closeForRestart() } catch {}
    try { db.close() } catch {}
    fs.rmSync(rootDir, {recursive: true, force: true})
  })
  return {rootDir, db, runtime}
}

async function getFreePort() {
  const srv = net.createServer()
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const {port} = srv.address()
  await new Promise(resolve => srv.close(resolve))
  return port
}

function writePrivateJson0600(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true, mode: 0o700})
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function startIsolatedHubServer(t, {root, port, token, extraEnv = {}}) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: hubDir,
    env: {
      ...process.env,
      HUB_HOME: root,
      AGENT_CONSOLE_MAGPIE_ENABLED: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d.toString('utf8') })
  child.stderr.on('data', d => { stderr += d.toString('utf8') })

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([
        once(child, 'exit').catch(() => {}),
        new Promise(r => setTimeout(r, 3000))
      ])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Hub exited early (${child.exitCode}): ${stderr}`)
    }
    try {
      const res = await fetch(`${baseUrl}/health`, {
        headers: {Authorization: `Bearer ${token}`}
      })
      if (res.ok) {
        return {
          baseUrl,
          getLogs: () => `${stdout}\n${stderr}`
        }
      }
    } catch {}
    await new Promise(r => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for Hub on :${port}: ${stderr}`)
}

test('1) Explicit write only (never auto-ingests chats), metadata fidelity & append-only content-free audit', async t => {
  let fakeNow = Date.parse('2026-12-10T04:00:00Z')
  const {db, runtime} = makeEnv(t, {
    nowFn: () => fakeNow,
    agentRunner: async () => ({
      summary_markdown: '好的，我记住了这段对话但绝不应自动入库。',
      output_markdown: 'chat reply'
    })
  })
  const store = runtime.memoryStore

  // Running normal Jarvis chat tasks MUST NOT auto-ingest anything into jarvis_memories
  await runtime.service.submitTask({
    prompt: '我平时喜欢喝美式咖啡，也住在杭州，今天帮我写个日程',
    sourceSurface: 'mac',
    conversationId: 'conv-no-auto-ingest'
  })
  assert.equal(store.stats().active_count, 0, 'Jarvis chat turns must never auto-write to memory store')

  // Explicit remember writes with full metadata
  const mem = store.remember({
    content: '汇报默认结论先行，用简洁中文列表输出。',
    kind: 'preference',
    tags: ['Writing', '汇报', 'writing'],
    scope: 'global',
    source: 'mac',
    ttlSeconds: 86400
  })
  assert.match(mem.id, /^mem-[a-f0-9]{12}$/)
  assert.equal(mem.kind, 'preference')
  assert.deepEqual(mem.tags, ['writing', '汇报'])
  assert.equal(mem.scope, 'global')
  assert.equal(mem.source, 'mac')
  assert.equal(mem.created_at, '2026-12-10T04:00:00Z')
  assert.equal(mem.expires_at, '2026-12-11T04:00:00Z')
  assert.equal(mem.content_bytes, Buffer.byteLength(mem.content, 'utf8'))

  // Append-only audit table blocks UPDATE and DELETE, and never leaks plaintext content
  const auditEvents = store.listAudit()
  assert.equal(auditEvents.length, 1)
  assert.equal(auditEvents[0].action, 'remember')
  assert.equal(auditEvents[0].memory_id, mem.id)
  assert.equal(JSON.stringify(auditEvents).includes('汇报默认结论先行'), false, 'Audit must never store memory plaintext')

  assert.throws(
    () => db.prepare('UPDATE jarvis_memory_audit SET affected_count = 99').run(),
    /append-only/
  )
  assert.throws(
    () => db.prepare('DELETE FROM jarvis_memory_audit').run(),
    /append-only/
  )
})

test('2) Recall ranking (relevance > freshness) with Chinese/English keywords, tags, source & timestamps', async t => {
  let fakeNow = Date.parse('2026-12-01T00:00:00Z')
  const {runtime} = makeEnv(t, {nowFn: () => fakeNow})
  const store = runtime.memoryStore

  const olderDeploy = store.remember({
    content: '项目部署默认使用 pnpm 构建产物。',
    kind: 'fact',
    tags: ['build'],
    scope: 'global',
    source: 'web'
  })

  fakeNow = Date.parse('2026-12-09T12:00:00Z')
  const newerDeploy = store.remember({
    content: '项目部署默认使用 pnpm 构建产物，并在合入前跑单测。',
    kind: 'fact',
    tags: ['build'],
    scope: 'global',
    source: 'mac'
  })

  fakeNow = Date.parse('2026-12-05T00:00:00Z')
  const exactTagMatch = store.remember({
    content: '生产部署端口固定为 8091，使用 pnpm 触发部署流程。',
    kind: 'project',
    tags: ['部署', 'pnpm', 'port'],
    scope: 'global',
    source: 'android'
  })

  fakeNow = Date.parse('2026-12-10T00:00:00Z')
  const unrelated = store.remember({
    content: '周末计划去西湖骑行。',
    kind: 'note',
    tags: ['life'],
    scope: 'global',
    source: 'mac'
  })

  const res = store.recall({query: '部署 pnpm 端口', nowMs: fakeNow})
  assert.equal(res.items.length, 3, 'Unrelated note must not be recalled on keyword search')
  assert.equal(res.items.some(i => i.id === unrelated.id), false)
  // Highest relevance (matches 部署 + pnpm + 端口 + tags) ranks first
  assert.equal(res.items[0].id, exactTagMatch.id)
  assert.equal(res.items[0].source, 'android')
  assert.equal(res.items[0].created_at, '2026-12-05T00:00:00Z')
  // Between the two remaining deploy/pnpm facts, the fresher one ranks strictly ahead of the older one
  assert.equal(res.items[1].id, newerDeploy.id)
  assert.equal(res.items[2].id, olderDeploy.id)
  assert.ok(res.items[1].freshness_score > res.items[2].freshness_score)

  // Tag-filtered recall returns exact tagged subset
  const byTag = store.recall({tags: ['port'], nowMs: fakeNow})
  assert.deepEqual(byTag.items.map(i => i.id), [exactTagMatch.id])
})

test('3) Strict scope isolation across global, project scopes, and per-conversation scopes', async t => {
  const {runtime} = makeEnv(t)
  const store = runtime.memoryStore

  const mGlobal = store.remember({content: '全局偏好：所有技术方案先给风险清单。', kind: 'preference', scope: 'global', source: 'mac'})
  const mAlpha = store.remember({content: 'Alpha 项目使用 Go 1.23 与 SQLite WAL。', kind: 'project', scope: 'project:alpha', source: 'mac'})
  const mBeta = store.remember({content: 'Beta 项目使用 Rust 与 PostgreSQL。', kind: 'project', scope: 'project:beta', source: 'web'})
  const mConv1 = store.remember({content: '本次对话 C1 聚焦性能优化。', kind: 'note', scope: 'conv:c1', source: 'mac'})
  const mConv2 = store.remember({content: '本次对话 C2 聚焦文案润色。', kind: 'note', scope: 'conv:c2', source: 'android'})

  // Single-scope recall is strictly isolated
  const alphaOnly = store.recall({scope: 'project:alpha'})
  assert.deepEqual(alphaOnly.items.map(i => i.id), [mAlpha.id])

  // Multi-scope recall excludes unspecified scopes
  const globalAndBeta = store.recall({scopes: ['global', 'project:beta']})
  assert.deepEqual(new Set(globalAndBeta.items.map(i => i.id)), new Set([mGlobal.id, mBeta.id]))

  // Context injection for conv c1 defaults to global + conv:c1 (never leaks alpha/beta/c2)
  const injC1 = store.buildContextInjection({
    prompt: '帮我分析 Alpha Beta 性能优化 文案润色',
    taskId: 'task-c1',
    conversationId: 'c1'
  })
  assert.equal(injC1.injected, true)
  const idsC1 = new Set(injC1.meta.memory_ids)
  assert.equal(idsC1.has(mGlobal.id), true)
  assert.equal(idsC1.has(mConv1.id), true)
  assert.equal(idsC1.has(mAlpha.id), false)
  assert.equal(idsC1.has(mBeta.id), false)
  assert.equal(idsC1.has(mConv2.id), false)

  // Explicit scope override on context injection isolates to project:alpha only
  const injAlpha = store.buildContextInjection({
    prompt: '查看 Alpha 的 SQLite 架构',
    taskId: 'task-alpha',
    scope: 'project:alpha'
  })
  assert.deepEqual(injAlpha.meta.memory_ids, [mAlpha.id])
})

test('4) Hard delete (forget by id & by scope) physically removes rows and audits without deleted content', async t => {
  const {db, runtime} = makeEnv(t)
  const store = runtime.memoryStore

  const secretLikeNote = '私有记账规则：每周五下午三点核对预算表'
  const scopedA = '临时草稿甲：下周出差高铁票已订'
  const scopedB = '临时草稿乙：酒店靠近南站'

  const m1 = store.remember({content: secretLikeNote, kind: 'workflow', scope: 'global', source: 'mac'})
  const m2 = store.remember({content: scopedA, kind: 'note', scope: 'trip:2026', source: 'android'})
  const m3 = store.remember({content: scopedB, kind: 'note', scope: 'trip:2026', source: 'android'})

  // Hard delete by id
  const delOne = store.forget({id: m1.id, reason: 'user_requested'})
  assert.equal(delOne.hard_deleted, true)
  assert.equal(delOne.deleted_count, 1)
  assert.deepEqual(delOne.deleted_ids, [m1.id])
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories WHERE id = ?').get(m1.id).n,
    0,
    'forget(id) must physically DELETE the row from SQLite (not soft-mark)'
  )
  assert.equal(store.getById(m1.id), null)

  // Hard delete by scope
  const delScope = store.forget({scope: 'trip:2026', reason: 'trip_completed'})
  assert.equal(delScope.hard_deleted, true)
  assert.equal(delScope.deleted_count, 2)
  assert.deepEqual(new Set(delScope.deleted_ids), new Set([m2.id, m3.id]))
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories WHERE scope = ?').get('trip:2026').n,
    0,
    'forget(scope) must physically DELETE all rows in that scope'
  )

  // Verify audit records exist and contain ZERO plaintext of deleted memories
  const audits = store.listAudit()
  const forgetIdEvent = audits.find(a => a.action === 'forget_id' && a.memory_id === m1.id)
  const forgetScopeEvent = audits.find(a => a.action === 'forget_scope' && a.scope === 'trip:2026')
  assert.ok(forgetIdEvent)
  assert.equal(forgetIdEvent.affected_count, 1)
  assert.ok(forgetScopeEvent)
  assert.equal(forgetScopeEvent.affected_count, 2)

  const rawAuditDump = JSON.stringify(db.prepare('SELECT * FROM jarvis_memory_audit').all())
  assert.equal(rawAuditDump.includes(secretLikeNote), false)
  assert.equal(rawAuditDump.includes(scopedA), false)
  assert.equal(rawAuditDump.includes(scopedB), false)
})

test('5) Expired memories are automatically excluded from recall and audited on expiry without content leakage', async t => {
  let fakeNow = Date.parse('2026-12-10T04:00:00Z')
  const {db, runtime} = makeEnv(t, {nowFn: () => fakeNow})
  const store = runtime.memoryStore

  const transientText = '临时提醒：今晚八点前把会议纪要发给研发组'
  const permanentText = '长期偏好：会议纪要统一按背景/结论/待办三段式整理'

  const expMem = store.remember({content: transientText, kind: 'note', scope: 'global', source: 'mac', ttlSeconds: 30, nowMs: fakeNow})
  const permMem = store.remember({content: permanentText, kind: 'preference', scope: 'global', source: 'mac', nowMs: fakeNow})

  // Reject already-expired write
  assert.throws(
    () => store.remember({content: '已过期内容', expiresAt: '2026-12-10T03:59:59Z', nowMs: fakeNow}),
    err => err.code === 'MEMORY_ALREADY_EXPIRED' && err.status === 400
  )

  // Before expiry: both recalled
  fakeNow += 10_000
  const before = store.recall({query: '会议纪要', nowMs: fakeNow})
  assert.equal(before.items.length, 2)

  // After expiry: expired item is NOT recalled, stats before recall sees pending purge, recall purges & audits cleanly
  fakeNow += 60_000
  assert.equal(store.stats({nowMs: fakeNow}).expired_pending_purge, 1)
  assert.equal(store.getById(expMem.id, {nowMs: fakeNow}), null)

  const after = store.recall({query: '会议纪要', nowMs: fakeNow})
  assert.deepEqual(after.items.map(i => i.id), [permMem.id])
  assert.equal(after.expired_purged_count, 1)
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories WHERE id = ?').get(expMem.id).n,
    0,
    'Expired row must be physically purged'
  )

  const expireAudits = store.listAudit({action: 'expire_purge'})
  assert.equal(expireAudits.length, 1)
  assert.equal(expireAudits[0].affected_count, 1)
  assert.deepEqual(expireAudits[0].detail.expired_ids, [expMem.id])
  assert.equal(JSON.stringify(expireAudits).includes(transientText), false, 'Expiry audit must never contain expired memory plaintext')
})

test('6) Predictable UTF-8 byte-budget truncation & observability under tight budgets', async t => {
  let fakeNow = Date.parse('2026-12-10T00:00:00Z')
  const {runtime} = makeEnv(t, {nowFn: () => fakeNow})
  const store = runtime.memoryStore

  const mHigh = store.remember({
    content: '性能调优核心原则：优先测量 P95 延迟与冷启动耗时再做定向优化。',
    kind: 'fact',
    tags: ['性能', '延迟'],
    scope: 'global',
    source: 'mac',
    nowMs: fakeNow
  })
  fakeNow += 60_000
  const mMid = store.remember({
    content: '性能基准记录：当前目标是将首字响应控制在 800ms 内，并保持内存稳定。',
    kind: 'fact',
    tags: ['性能'],
    scope: 'global',
    source: 'mac',
    nowMs: fakeNow
  })
  fakeNow += 60_000
  const mLow = store.remember({
    content: '通用习惯：性能报告里附带基线与改动后两列对比表格，同时记录测试命令和样本数以便后续复核。',
    kind: 'note',
    tags: ['report'],
    scope: 'global',
    source: 'web',
    nowMs: fakeNow
  })

  // Tight budget: enough for header + top-ranked item(s), must drop lower-ranked items predictably
  const budget = 290
  const inj = store.buildContextInjection({
    prompt: '帮我分析性能延迟优化方案',
    taskId: 'task-budget-1',
    budgetBytes: budget,
    nowMs: fakeNow + 1000
  })

  assert.equal(inj.enabled, true)
  assert.equal(inj.injected, true)
  const actualBytes = Buffer.byteLength(inj.text, 'utf8')
  assert.ok(actualBytes <= budget, `Injected UTF-8 bytes (${actualBytes}) must not exceed budget (${budget})`)
  assert.equal(inj.meta.bytes_used, actualBytes)
  assert.equal(inj.meta.budget_bytes, budget)
  assert.equal(inj.meta.truncated, true)
  assert.equal(inj.meta.matched_count, 3)
  assert.equal(inj.meta.injected_count + inj.meta.dropped_count, 3)
  assert.equal(inj.meta.memory_ids[0], mHigh.id, 'Highest-relevance memory must survive budget truncation first')
  assert.ok(inj.meta.dropped_ids.includes(mLow.id), 'Lowest-relevance memory must be dropped first')
  assert.ok(inj.text.includes('src:mac'))
  assert.ok(inj.text.includes(mHigh.created_at))

  // Tiny budget where even #1 item overflows whole -> graceful UTF-8 safe prefix clip without replacement char U+FFFD
  const tinyBudget = 160
  const tinyInj = store.buildContextInjection({
    prompt: '帮我分析性能延迟优化方案',
    taskId: 'task-budget-tiny',
    budgetBytes: tinyBudget,
    nowMs: fakeNow + 2000
  })
  assert.ok(Buffer.byteLength(tinyInj.text, 'utf8') <= tinyBudget)
  assert.equal(tinyInj.meta.truncated, true)
  assert.equal(tinyInj.text.includes('\uFFFD'), false, 'UTF-8 truncation must never split multi-byte Chinese characters')

  // Verify stats & audit observability without plaintext
  const st = store.stats({nowMs: fakeNow + 2000})
  assert.equal(st.injection_telemetry.total_injections, 2)
  assert.equal(st.injection_telemetry.total_truncated_injections, 2)
  assert.equal(st.injection_telemetry.last_injection.task_id, 'task-budget-tiny')
  const injAudits = store.listAudit({action: 'inject_context'})
  assert.equal(injAudits.length, 2)
  assert.equal(JSON.stringify(injAudits).includes('P95'), false)
  assert.equal(JSON.stringify(injAudits).includes('800ms'), false)
  void mMid
})

test('7) Security self-check rejects secrets on write, blocks/redacts tampered secrets on recall, and leaks zero secrets', async t => {
  const runtimeSecret = `hubtok_${randomBytes(12).toString('hex')}`
  const {db, runtime} = makeEnv(t, {cfg: {token: runtimeSecret}})
  const store = runtime.memoryStore

  // Construct synthetic secret strings dynamically (never embed literal secret prefixes in source)
  const fakeSkKey = ['sk', 'proj', 'AbCdEf1234567890GhIjKl'].join('-')
  const fakeBearer = ['Bearer', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'sig1234567890'].join('.')].join(' ')
  const fakePem = ['-----BEGIN', 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END', 'RSA PRIVATE KEY-----'].join(' ')
  const fakeGh = ['ghp', '1234567890abcdefABCDEF123456'].join('_')
  const fakeKv = ['api_key', 'superSecretValue998877'].join('=')

  for (const sample of [fakeSkKey, fakeBearer, fakePem, fakeGh, fakeKv, `我的令牌是 ${runtimeSecret}`]) {
    assert.equal(scanMemoryForSecrets(sample, {token: runtimeSecret}).hit, true)
    assert.throws(
      () => store.remember({content: `请记住这个配置：${sample}`, kind: 'note', scope: 'global'}),
      err => err.code === 'MEMORY_SECRET_REJECTED' && err.status === 400
    )
  }
  assert.equal(store.stats().active_count, 0, 'Rejected secret memories must never be written to DB')

  // Secret in search query is also rejected
  assert.throws(
    () => store.recall({query: `查找 ${fakeSkKey}`}),
    err => err.code === 'MEMORY_QUERY_SECRET_REJECTED' && err.status === 400
  )

  // Defense-in-depth: simulate direct SQLite tampering inserting a secret row
  const tamperedId = 'mem-tampered0001'
  const tamperedContent = `部署脚本凭证 ${fakeSkKey}`
  const nowIso = '2026-12-10T04:00:00Z'
  db.prepare(`
    INSERT INTO jarvis_memories (
      id, content, kind, tags_json, scope, source, content_bytes,
      created_at, created_at_ms, updated_at, expires_at, expires_at_ms
    ) VALUES (?, ?, 'fact', '["deploy"]', 'global', 'tampered', ?, ?, ?, ?, NULL, NULL)
  `).run(tamperedId, tamperedContent, Buffer.byteLength(tamperedContent, 'utf8'), nowIso, Date.parse(nowIso), nowIso)

  // Clean memory alongside tampered row
  const cleanMem = store.remember({content: '部署脚本位于 scripts/deploy.sh', kind: 'fact', tags: ['deploy'], scope: 'global', source: 'mac'})

  // getById rejects tampered secret row with 422
  assert.throws(
    () => store.getById(tamperedId),
    err => err.code === 'MEMORY_SECRET_DETECTED' && err.status === 422
  )

  // recall excludes tampered row from clean items and reports redacted hit + secret_guard error
  const recalled = store.recall({query: '部署脚本'})
  assert.deepEqual(recalled.items.map(i => i.id), [cleanMem.id])
  assert.equal(recalled.secret_guard.triggered, true)
  assert.equal(recalled.secret_guard.code, 'MEMORY_SECRET_DETECTED')
  assert.deepEqual(recalled.secret_guard.blocked_ids, [tamperedId])
  assert.equal(recalled.secret_guard.redacted_hits[0].content, '[已拦截:检测到敏感密钥/令牌模式]')
  assert.equal(JSON.stringify(recalled).includes(fakeSkKey), false, 'Recall output must never expose raw secret')

  // strictSecretCheck=true rejects with 422
  assert.throws(
    () => store.recall({query: '部署脚本', strictSecretCheck: true}),
    err => err.code === 'MEMORY_SECRET_DETECTED' && err.status === 422
  )

  // Context injection excludes tampered row completely (0 secret bytes sent to LLM!)
  const inj = store.buildContextInjection({prompt: '查看部署脚本位置', taskId: 'task-sec-1'})
  assert.equal(inj.text.includes(fakeSkKey), false)
  assert.equal(inj.text.includes('scripts/deploy.sh'), true)
  assert.equal(inj.meta.blocked_secret_count, 1)
  assert.deepEqual(inj.meta.blocked_secret_ids, [tamperedId])

  // Verify audit table contains ZERO secret values
  const allAuditRaw = JSON.stringify(db.prepare('SELECT * FROM jarvis_memory_audit').all())
  for (const s of [fakeSkKey, fakeBearer, fakePem, fakeGh, fakeKv, runtimeSecret]) {
    assert.equal(allAuditRaw.includes(s), false, 'Audit table must never contain raw secret values')
  }
})

test('8) Real consumption in Jarvis chat context assembly (Fast-Lane SSE, Native payload, Agy prompt) & kill-switch zero injection', async t => {
  const capturedBodies = []
  const mockMagpie = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"已收到，将按您的偏好执行。"}}]}\n\n')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":32,"completion_tokens":14}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockMagpie.listen(0, '127.0.0.1')
  await once(mockMagpie, 'listening')
  t.after(() => { mockMagpie.close(); mockMagpie.closeAllConnections() })
  const gwUrl = `http://127.0.0.1:${mockMagpie.address().port}`

  const fakeDispatcher = {
    recommend: () => ({
      candidates: [{kind: 'free', provider: 'workbuddy', model: 'deepseek-test', token_limit: 32768}]
    }),
    gateway: {
      issue: async runId => ({id: `k-${runId}`, key: `temp-${runId}`}),
      revoke: async () => {}
    }
  }

  let injectionEnabledFlag = true
  const {runtime} = makeEnv(t, {
    hubDispatcher: fakeDispatcher,
    enableNativeBridges: false
  })
  // Override policy getter dynamically to test live switch
  runtime.memoryStore._getPolicyFn = () => ({...DEFAULT_JARVIS_MEMORY_POLICY, injectionEnabled: injectionEnabledFlag})

  const prefMem = runtime.memoryStore.remember({
    content: '回答技术问题时务必先给一句话结论，再给可执行命令，默认使用 pnpm。',
    kind: 'preference',
    tags: ['style', 'pnpm'],
    scope: 'global',
    source: 'mac'
  })

  // A) Enabled -> real runJarvisAgentChatTurn injects memory into system message sent to mock Magpie
  const task1 = {
    task_id: 'jtask-mem-on-1',
    external_conversation_id: 'conv-mem-1',
    original_prompt: '帮我初始化一个 TypeScript 项目'
  }
  await runJarvisAgentChatTurn({
    task: task1,
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    jarvisLedger: runtime.jarvisLedger,
    memoryStore: runtime.memoryStore,
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl
  })

  assert.equal(capturedBodies.length, 1)
  const sysContentOn = String(capturedBodies[0].messages?.[0]?.content || '')
  const tailContentOn = String(capturedBodies[0].messages?.[capturedBodies[0].messages.length - 1]?.content || '')
  assert.equal(sysContentOn.includes('默认使用 pnpm'), false, 'v2.0 JBUG-21: messages[0] system prompt must remain byte-stable static Soul')
  assert.ok(tailContentOn.includes('已显式保存的长期记忆'), 'Turn-tail context must include memory section when enabled')
  assert.ok(tailContentOn.includes('默认使用 pnpm'), 'Turn-tail context must include recalled preference content')
  assert.ok(tailContentOn.includes('src:mac'), 'Injected memory must include provenance source')
  assert.equal(runtime.memoryStore.getTaskInjectionMeta('jtask-mem-on-1').injected_count, 1)
  assert.deepEqual(runtime.memoryStore.getTaskInjectionMeta('jtask-mem-on-1').memory_ids, [prefMem.id])

  // Also verify buildNativeTurnPayload & buildAgyPromptFromMessages consume memoryBlock cleanly
  const injObj = runtime.memoryStore.buildContextInjection({prompt: task1.original_prompt, taskId: 'native-check'})
  const nativePayload = buildNativeTurnPayload({task: task1, targetAgent: 'codex', memoryBlock: injObj.text, includeSystemPrompt: true})
  assert.ok(nativePayload.promptText.includes('默认使用 pnpm'))
  const {plainTextMessages} = buildConversationMessages({task: task1, memoryBlock: injObj.text})
  const agyPrompt = buildAgyPromptFromMessages(plainTextMessages)
  assert.ok(agyPrompt.includes('默认使用 pnpm'))

  // B) Policy switch OFF -> ZERO injection into LLM request!
  injectionEnabledFlag = false
  const task2 = {
    task_id: 'jtask-mem-off-2',
    external_conversation_id: 'conv-mem-1',
    original_prompt: '再帮我初始化另一个 TypeScript 项目'
  }
  await runJarvisAgentChatTurn({
    task: task2,
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    jarvisLedger: runtime.jarvisLedger,
    memoryStore: runtime.memoryStore,
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl
  })
  assert.equal(capturedBodies.length, 2)
  const allOffText = JSON.stringify(capturedBodies[1].messages || [])
  assert.equal(allOffText.includes('已显式保存的长期记忆'), false, 'Kill switch OFF must produce ZERO injection')
  assert.equal(allOffText.includes('默认使用 pnpm'), false, 'Kill switch OFF must leak ZERO memory content')
  const offMeta = runtime.memoryStore.getTaskInjectionMeta('jtask-mem-off-2')
  assert.equal(offMeta.enabled, false)
  assert.equal(offMeta.injected_count, 0)
  assert.equal(offMeta.bytes_used, 0)

  // C) Re-enable global policy, disable per-task via args.memory_injection_enabled=false -> ZERO injection
  injectionEnabledFlag = true
  const task3 = {
    task_id: 'jtask-mem-per-task-off',
    external_conversation_id: 'conv-mem-1',
    original_prompt: '单次关闭注入测试'
  }
  await runJarvisAgentChatTurn({
    task: task3,
    targetAgent: 'dsh',
    capabilityId: 'agent.qa.answer',
    args: {memory_injection_enabled: false},
    jarvisLedger: runtime.jarvisLedger,
    memoryStore: runtime.memoryStore,
    hubDispatcher: fakeDispatcher,
    gatewayUrl: gwUrl
  })
  assert.equal(capturedBodies.length, 3)
  assert.equal(JSON.stringify(capturedBodies[2].messages || []).includes('默认使用 pnpm'), false)

  // D) Env var kill switch JARVIS_MEMORY_INJECTION_ENABLED=0 -> ZERO injection
  const prevEnv = process.env.JARVIS_MEMORY_INJECTION_ENABLED
  process.env.JARVIS_MEMORY_INJECTION_ENABLED = '0'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.JARVIS_MEMORY_INJECTION_ENABLED
    else process.env.JARVIS_MEMORY_INJECTION_ENABLED = prevEnv
  })
  const envOff = runtime.memoryStore.buildContextInjection({prompt: 'pnpm', taskId: 'env-off'})
  assert.equal(envOff.enabled, false)
  assert.equal(envOff.injected, false)
  assert.equal(envOff.text, '')
})

test('9) E2E real temporary Hub (isolated from host Magpie/Tailscale, 0600 config under default umask): API, RBAC, live policy switch & zero log leakage', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-e2e-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))

  const port = await getFreePort()
  const execToken = randomBytes(24).toString('hex')
  const readOnlyToken = randomBytes(24).toString('hex')

  // Local loopback mock LLM to prove REAL spawned Hub injects memory when enabled and injects 0 bytes when switched off
  const e2eLlmRequests = []
  const mockLocalLlm = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      e2eLlmRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"本地回环模型已回复。"}}]}\n\n')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":10}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockLocalLlm.listen(0, '127.0.0.1')
  await once(mockLocalLlm, 'listening')
  t.after(() => { mockLocalLlm.close(); mockLocalLlm.closeAllConnections() })
  const localLlmUrl = `http://127.0.0.1:${mockLocalLlm.address().port}`

  // Strict 0600 permissions + host Magpie/Tailscale isolation (Round 5 pattern)
  writePrivateJson0600(path.join(root, 'config.json'), {
    port,
    token: execToken,
    tailscaleIp: '',
    magpie: {enabled: false},
    phase2: {sweepEnabled: false, agyEnabled: false}
  })
  writePrivateJson0600(path.join(root, 'data', 'dashboard-auth.json'), {
    token: readOnlyToken
  })

  const hub = await startIsolatedHubServer(t, {
    root,
    port,
    token: execToken,
    extraEnv: {
      JARVIS_LOCAL_LLM_URL: localLlmUrl,
      JARVIS_LOCAL_LLM_MODEL: 'e2e-local-model'
    }
  })
  const execHeaders = {
    Authorization: `Bearer ${execToken}`,
    'Content-Type': 'application/json'
  }
  const roHeaders = {
    Authorization: `Bearer ${readOnlyToken}`,
    'Content-Type': 'application/json'
  }

  // 1. Auth grading: unauthenticated -> 401
  const unauthRes = await fetch(`${hub.baseUrl}/jarvis/v1/memories/stats`)
  assert.equal(unauthRes.status, 401)
  assert.equal(unauthRes.headers.get(JARVIS_CONTRACT_HEADER), JARVIS_CONTRACT_VERSION)

  // 2. Read-only token can read stats/list/search/audit, CANNOT write or delete
  const roStats = await fetch(`${hub.baseUrl}/jarvis/v1/memories/stats`, {headers: roHeaders})
  assert.equal(roStats.status, 200)
  const roStatsBody = await roStats.json()
  assert.equal(roStatsBody.local_only, true)
  assert.equal(roStatsBody.explicit_write_only, true)
  assert.equal(roStatsBody.active_count, 0)
  assert.equal(roStatsBody.policy.injection_enabled, true)

  const roWrite = await fetch(`${hub.baseUrl}/jarvis/v1/memories`, {
    method: 'POST',
    headers: roHeaders,
    body: JSON.stringify({content: '只读令牌不应能写入记忆'})
  })
  assert.equal(roWrite.status, 401)

  const roForget = await fetch(`${hub.baseUrl}/jarvis/v1/memories/forget`, {
    method: 'POST',
    headers: roHeaders,
    body: JSON.stringify({scope: 'global'})
  })
  assert.equal(roForget.status, 401)

  // 3. Exec token writes valid memories across scopes
  const uniqueCanaryContent = '周报汇总E2E专属记忆哨兵：统一保留三位关键指标并附风险项'
  const scopedProjectContent = '项目E2E架构约束：数据库默认启用 WAL 且禁止外网同步'

  const w1Res = await fetch(`${hub.baseUrl}/jarvis/v1/memories`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      content: uniqueCanaryContent,
      kind: 'preference',
      tags: ['周报', '指标'],
      scope: 'global',
      source: 'mac'
    })
  })
  assert.equal(w1Res.status, 200)
  const w1 = await w1Res.json()
  assert.equal(w1.ok, true)
  assert.ok(w1.memory.id)

  const w2Res = await fetch(`${hub.baseUrl}/jarvis/v1/memories`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      content: scopedProjectContent,
      kind: 'constraint',
      tags: ['wal', 'sqlite'],
      scope: 'project:e2e',
      source: 'web'
    })
  })
  assert.equal(w2Res.status, 200)
  const w2 = await w2Res.json()

  // 4. Secret rejection via HTTP API (400 MEMORY_SECRET_REJECTED)
  const fakeHttpSecret = ['sk', 'live', 'E2ESecretToken1234567890'].join('-')
  const badRes = await fetch(`${hub.baseUrl}/jarvis/v1/memories`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      content: `请帮我记住我的密钥 ${fakeHttpSecret}`,
      scope: 'global'
    })
  })
  assert.equal(badRes.status, 400)
  const badBody = await badRes.json()
  assert.equal(badBody.ok, false)
  assert.equal(badBody.error.code, 'MEMORY_SECRET_REJECTED')
  assert.equal(JSON.stringify(badBody).includes(fakeHttpSecret), false)

  // 5. Read-only token search + scope isolation + byte budget truncation
  const searchGlobal = await fetch(
    `${hub.baseUrl}/jarvis/v1/memories/search?q=${encodeURIComponent('周报')}&scope=global`,
    {headers: roHeaders}
  )
  assert.equal(searchGlobal.status, 200)
  const searchGlobalBody = await searchGlobal.json()
  assert.equal(searchGlobalBody.items.length, 1)
  assert.equal(searchGlobalBody.items[0].id, w1.memory.id)
  assert.equal(searchGlobalBody.items[0].source, 'mac')

  const searchProject = await fetch(
    `${hub.baseUrl}/jarvis/v1/memories/search?q=${encodeURIComponent('周报')}&scope=${encodeURIComponent('project:e2e')}`,
    {headers: roHeaders}
  )
  assert.equal(searchProject.status, 200)
  const searchProjectBody = await searchProject.json()
  assert.equal(searchProjectBody.items.length, 0, 'Global memory must not leak into project:e2e scope')

  // 5b. Real spawned Hub consumes explicit memory during POST /jarvis/v1/tasks (@本地 loopback LLM)
  const taskOnRes = await fetch(`${hub.baseUrl}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      prompt: '@本地 请帮我整理本周周报模板',
      source_surface: 'mac',
      conversation_id: 'conv-e2e-mem-1',
      execute_immediately: true
    })
  })
  assert.equal(taskOnRes.status, 200)
  const taskOnBody = await taskOnRes.json()
  assert.equal(taskOnBody.ok, true)
  assert.equal(taskOnBody.memory_context?.enabled, true)
  assert.equal(taskOnBody.memory_context?.injected_count, 1)
  assert.deepEqual(taskOnBody.memory_context?.memory_ids, [w1.memory.id])
  assert.equal(e2eLlmRequests.length, 1)
  assert.equal(
    String(e2eLlmRequests[0].messages?.[0]?.content || '').includes(uniqueCanaryContent),
    false,
    'v2.0 JBUG-21: messages[0] stays static for >=90% KV cache hit'
  )
  assert.equal(
    String(e2eLlmRequests[0].messages?.[e2eLlmRequests[0].messages.length - 1]?.content || '').includes(uniqueCanaryContent),
    true,
    'Real Hub must inject matching global memory into Jarvis turn-tail context'
  )
  assert.equal(
    JSON.stringify(e2eLlmRequests[0].messages || []).includes(scopedProjectContent),
    false,
    'Real Hub must NOT leak unrelated project:e2e scope into default global conversation'
  )

  // 6. Live policy toggle via /api/policy disables memory injection immediately without restarting Hub
  const policyRes = await fetch(`${hub.baseUrl}/api/policy`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      patch: {jarvisMemory: {injectionEnabled: false}},
      summary: '测试关闭 Jarvis 记忆注入开关'
    })
  })
  assert.equal(policyRes.status, 200)

  const statsAfterOff = await (await fetch(`${hub.baseUrl}/jarvis/v1/memories/stats`, {headers: roHeaders})).json()
  assert.equal(statsAfterOff.policy.injection_enabled, false)
  assert.equal(statsAfterOff.active_count, 2)

  // 6b. Real spawned Hub injects ZERO memory bytes after kill-switch toggled OFF
  const taskOffRes = await fetch(`${hub.baseUrl}/jarvis/v1/tasks`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({
      prompt: '@本地 再帮我整理一份周报模板',
      source_surface: 'mac',
      conversation_id: 'conv-e2e-mem-2',
      execute_immediately: true
    })
  })
  assert.equal(taskOffRes.status, 200)
  const taskOffBody = await taskOffRes.json()
  assert.equal(taskOffBody.memory_context?.enabled, false)
  assert.equal(taskOffBody.memory_context?.injected_count, 0)
  assert.equal(taskOffBody.memory_context?.bytes_used, 0)
  assert.equal(e2eLlmRequests.length, 2)
  assert.equal(
    JSON.stringify(e2eLlmRequests[1].messages || []).includes(uniqueCanaryContent),
    false,
    'Real Hub must inject ZERO memory content once policy switch is OFF'
  )

  // 7. Hard delete via DELETE /jarvis/v1/memories/:id and POST /jarvis/v1/memories/forget (by scope)
  const roDel = await fetch(`${hub.baseUrl}/jarvis/v1/memories/${encodeURIComponent(w1.memory.id)}`, {
    method: 'DELETE',
    headers: roHeaders
  })
  assert.equal(roDel.status, 401)

  const del1 = await fetch(`${hub.baseUrl}/jarvis/v1/memories/${encodeURIComponent(w1.memory.id)}`, {
    method: 'DELETE',
    headers: execHeaders
  })
  assert.equal(del1.status, 200)
  const del1Body = await del1.json()
  assert.equal(del1Body.hard_deleted, true)
  assert.equal(del1Body.deleted_count, 1)

  const getDeleted = await fetch(`${hub.baseUrl}/jarvis/v1/memories/${encodeURIComponent(w1.memory.id)}`, {
    headers: roHeaders
  })
  assert.equal(getDeleted.status, 404)

  const delScope = await fetch(`${hub.baseUrl}/jarvis/v1/memories/forget`, {
    method: 'POST',
    headers: execHeaders,
    body: JSON.stringify({scope: 'project:e2e'})
  })
  assert.equal(delScope.status, 200)
  const delScopeBody = await delScope.json()
  assert.equal(delScopeBody.hard_deleted, true)
  assert.equal(delScopeBody.deleted_count, 1)
  assert.deepEqual(delScopeBody.deleted_ids, [w2.memory.id])

  // 8. Verify audit log & Hub stdout/stderr contain ZERO plaintext memory content or secrets
  const auditRes = await fetch(`${hub.baseUrl}/jarvis/v1/memories/audit`, {headers: roHeaders})
  assert.equal(auditRes.status, 200)
  const auditBody = await auditRes.json()
  const actions = new Set(auditBody.events.map(e => e.action))
  assert.ok(actions.has('remember'))
  assert.ok(actions.has('remember_rejected'))
  assert.ok(actions.has('forget_id'))
  assert.ok(actions.has('forget_scope'))

  const auditJson = JSON.stringify(auditBody)
  assert.equal(auditJson.includes(uniqueCanaryContent), false, 'Audit API must never expose deleted memory plaintext')
  assert.equal(auditJson.includes(scopedProjectContent), false, 'Audit API must never expose scoped memory plaintext')
  assert.equal(auditJson.includes(fakeHttpSecret), false, 'Audit API must never expose rejected secret')

  const hubLogs = hub.getLogs()
  assert.equal(hubLogs.includes(uniqueCanaryContent), false, 'Hub logs must never contain memory plaintext')
  assert.equal(hubLogs.includes(scopedProjectContent), false, 'Hub logs must never contain memory plaintext')
  assert.equal(hubLogs.includes(fakeHttpSecret), false, 'Hub logs must never contain rejected secret')
})
