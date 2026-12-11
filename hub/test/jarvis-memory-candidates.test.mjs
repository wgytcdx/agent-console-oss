import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {fileURLToPath} from 'node:url'
import {
  DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY,
  JARVIS_CONTRACT_HEADER,
  JARVIS_CONTRACT_VERSION,
  JarvisMemoryCandidateStore,
  JarvisMemoryStore,
  createJarvisRuntime,
  normalizeJarvisMemoryCandidatesPolicy,
  runGoldenEvalSuite
} from '../src/jarvis/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hubDir = path.resolve(__dirname, '..')
const serverEntry = path.join(hubDir, 'src', 'server.mjs')

function makeTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mem-cand-'))
  const dbPath = path.join(dir, 'jarvis-candidates.db')
  const db = new DatabaseSync(dbPath)
  t.after(() => {
    try { db.close() } catch {}
    fs.rmSync(dir, {recursive: true, force: true})
  })
  return {db, dir, dbPath}
}

function writePrivateJson0600(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true, mode: 0o700})
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), {mode: 0o600})
  fs.chmodSync(filePath, 0o600)
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

async function startIsolatedHubServer(t, {root, port, token, extraEnv = {}}) {
  const proc = spawn(process.execPath, [serverEntry], {
    cwd: hubDir,
    env: {
      ...process.env,
      HUB_HOME: root,
      AGENT_CONSOLE_MAGPIE_ENABLED: '0',
      AGENT_CONSOLE_PTY_DAEMON: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const logs = []
  proc.stdout.on('data', chunk => logs.push(chunk.toString('utf8')))
  proc.stderr.on('data', chunk => logs.push(chunk.toString('utf8')))

  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill('SIGTERM')
      await Promise.race([
        once(proc, 'exit'),
        new Promise(r => setTimeout(() => {
          try { proc.kill('SIGKILL') } catch {}
          r()
        }, 4000))
      ])
    }
  })

  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Hub exited early (${proc.exitCode}):\n${logs.join('')}`)
    }
    try {
      const res = await fetch(`${baseUrl}/api/console/me`, {
        headers: {Authorization: `Bearer ${token}`}
      })
      if (res.ok) return {baseUrl, proc, getLogs: () => logs.join('')}
    } catch {}
    await new Promise(r => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for isolated Hub:\n${logs.join('')}`)
}

test('1) Unconfirmed candidate: ZERO recall & ZERO injection; confirm promotes to Round 6 memory & physically deletes candidate row', async t => {
  const {db, dir} = makeTempDb(t)
  let now = Date.parse('2026-12-10T04:00:00Z')
  const capturedPrompts = []
  const runtime = createJarvisRuntime({
    db,
    rootDir: dir,
    epoch: 'cand-test-1',
    nowFn: () => now,
    agentRunner: async ({prompt, memoryInjection}) => {
      capturedPrompts.push({prompt, injectedText: memoryInjection?.text || ''})
      return {summary_markdown: '已收到。'}
    }
  })
  t.after(() => runtime.close())

  const canary = '候选未确认专属记忆哨兵_UNCONFIRMED_4421'
  const cand = runtime.memoryCandidateStore.propose({
    content: `每次输出架构文档必须附带权限矩阵 ${canary}`,
    kind: 'preference',
    tags: ['docs', 'security'],
    scope: 'global',
    source: 'agent',
    proposedBy: 'codex',
    suggestedTtlSeconds: 3600
  })
  assert.ok(cand.id.startsWith('mcand-'))
  assert.equal(cand.scope, 'global')
  assert.equal(cand.kind, 'preference')
  assert.equal(cand.source, 'agent')
  assert.equal(cand.proposed_by, 'codex')
  assert.equal(cand.suggested_ttl_seconds, 3600)
  assert.equal(cand.plaintext_visible, true)

  // Unconfirmed candidate MUST NOT exist in jarvis_memories, MUST NOT be recalled, MUST NOT be injected
  assert.equal(runtime.memoryStore.stats().active_count, 0)
  assert.equal(runtime.memoryStore.recall({query: canary, scope: 'global'}).items.length, 0)
  assert.equal(runtime.memoryStore.recall({query: '架构文档', scope: 'global', includeStandingPreferences: true}).items.length, 0)
  const injBefore = runtime.memoryStore.buildContextInjection({prompt: '帮我写一份架构文档'})
  assert.equal(injBefore.injected, false)
  assert.equal(injBefore.meta.injected_count, 0)
  assert.equal(injBefore.text, '')

  // End-to-end turn before confirmation: zero injection & zero auto-generated extra candidates
  const turnBefore = await runtime.service.submitTask({
    prompt: '请帮我写一份架构文档说明',
    executeImmediately: true,
    asyncExecution: false
  })
  assert.equal(turnBefore.task.status, 'completed')
  assert.equal(capturedPrompts.length, 1)
  assert.equal(capturedPrompts[0].injectedText.includes(canary), false)
  assert.equal(runtime.memoryCandidateStore.summary().pending_count, 1, 'Chat turn must not auto-generate candidates')

  // Advance clock by 2 hours, then confirm -> suggested_ttl_seconds (3600s) starts from confirm time!
  now += 2 * 3600 * 1000
  const confirmed = runtime.memoryCandidateStore.confirm(cand.id, {actor: 'owner'})
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.candidate_deleted, true)
  assert.ok(confirmed.memory.id.startsWith('mem-'))
  assert.equal(confirmed.memory.content, `每次输出架构文档必须附带权限矩阵 ${canary}`)
  assert.equal(confirmed.memory.expires_at, new Date(now + 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'))

  // Physical deletion check on jarvis_memory_candidates
  const candRowCount = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(cand.id).n
  assert.equal(candRowCount, 0, 'Confirmed candidate row MUST be physically deleted from SQLite')
  assert.equal(runtime.memoryCandidateStore.getById(cand.id, {includeContent: true}), null)

  // Re-confirming the same candidate ID fails with 404 (idempotently safe, no double memory)
  assert.throws(
    () => runtime.memoryCandidateStore.confirm(cand.id, {actor: 'owner'}),
    err => err?.code === 'MEMORY_CANDIDATE_NOT_FOUND' && err?.status === 404
  )

  // Now memory IS recallable and injectable via Round 6 memory layer
  assert.equal(runtime.memoryStore.stats().active_count, 1)
  const recalled = runtime.memoryStore.recall({query: canary, scope: 'global'})
  assert.equal(recalled.items.length, 1)
  assert.equal(recalled.items[0].id, confirmed.memory.id)

  const injAfter = runtime.memoryStore.buildContextInjection({prompt: '帮我写一份架构文档'})
  assert.equal(injAfter.injected, true)
  assert.equal(injAfter.text.includes(canary), true)

  // Audit trails in BOTH Round 6 memory audit and candidate audit exist with ZERO plaintext
  const memAudits = runtime.memoryStore.listAudit({limit: 50})
  const candAudits = runtime.memoryCandidateStore.listAudit({limit: 50})
  assert.ok(memAudits.some(e => e.action === 'remember' && e.memory_id === confirmed.memory.id))
  assert.ok(candAudits.some(e => e.action === 'propose' && e.candidate_id === cand.id))
  assert.ok(candAudits.some(e => e.action === 'confirm' && e.candidate_id === cand.id && e.memory_id === confirmed.memory.id))
  assert.equal(JSON.stringify(memAudits).includes(canary), false)
  assert.equal(JSON.stringify(candAudits).includes(canary), false)
})

test('2) Reject & expiry physically delete SQLite rows, append-only audit holds ZERO plaintext, expired cannot be confirmed', t => {
  const {db} = makeTempDb(t)
  let now = Date.parse('2026-12-10T04:00:00Z')
  const memStore = new JarvisMemoryStore(db, {nowFn: () => now})
  const candStore = new JarvisMemoryCandidateStore(db, {
    memoryStore: memStore,
    getPolicy: () => ({enabled: true, retentionDays: 7, maxPending: 50}),
    nowFn: () => now
  })

  // Default policy retention must be <= 7 days
  assert.ok(DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.retentionDays <= 7)

  const rejectMarker = '待拒绝明文哨兵_REJECT_PHYSICAL_9012'
  const c1 = candStore.propose({content: `需要删除的提议 ${rejectMarker}`, kind: 'note', scope: 'global'})
  const rej = candStore.reject(c1.id, {actor: 'owner', reasonCode: 'not_needed'})
  assert.equal(rej.ok, true)
  assert.equal(rej.hard_deleted, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(c1.id).n, 0)
  assert.equal(memStore.stats().active_count, 0)

  // Candidate with default 7-day retention expires and auto-purges
  const expireMarker = '待过期明文哨兵_EXPIRE_PHYSICAL_6634'
  const c2 = candStore.propose({content: `7天过期提议 ${expireMarker}`, kind: 'fact', scope: 'project:alpha'})
  const c3 = candStore.propose({
    content: '更短队列过期提议',
    kind: 'fact',
    scope: 'project:alpha',
    queueTtlSeconds: 1800
  })

  // Advance 1 hour: c3 expires, c2 stays
  now += 3600 * 1000
  const sumAfter1h = candStore.summary()
  assert.equal(sumAfter1h.pending_count, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(c3.id).n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(c2.id).n, 1)

  // Advance past 7 days: c2 expires; attempting confirm returns 410 MEMORY_CANDIDATE_EXPIRED and SQLite has 0 rows
  now += 7 * 86400 * 1000
  assert.throws(
    () => candStore.confirm(c2.id, {actor: 'owner'}),
    err => err?.code === 'MEMORY_CANDIDATE_EXPIRED' && err?.status === 410
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, 0)
  assert.equal(memStore.stats().active_count, 0)

  // Append-only audit triggers block UPDATE and DELETE
  const audits = candStore.listAudit({limit: 50})
  assert.ok(audits.some(e => e.action === 'reject' && e.candidate_id === c1.id))
  assert.ok(audits.some(e => e.action === 'expire_purge'))
  const auditDump = JSON.stringify(audits)
  assert.equal(auditDump.includes(rejectMarker), false)
  assert.equal(auditDump.includes(expireMarker), false)
  assert.throws(() => db.prepare("UPDATE jarvis_memory_candidate_audit SET actor = 'tamper'").run(), /append-only/)
  assert.throws(() => db.prepare('DELETE FROM jarvis_memory_candidate_audit').run(), /append-only/)
})

test('3) Secret check on propose blocks API keys/tokens/KV/runtime secrets with zero persistence & zero audit leakage', t => {
  const {db} = makeTempDb(t)
  const runtimeToken = `rt-${randomBytes(16).toString('hex')}`
  const cfg = {token: runtimeToken}
  const memStore = new JarvisMemoryStore(db, {cfg})
  const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, cfg})

  const syntheticSecrets = [
    ['sk', 'live', 'CandTestSecret1234567890'].join('-'),
    ['ghp', 'abcdef1234567890abcdef12'].join('_'),
    `-----BEGIN ${'RSA PRIVATE KEY'}-----\nMIIEpAIBAAKCAQEA`,
    `Authorization: Bearer ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig9988776655'].join('.')}`,
    ['api', 'key=MyTopSecretValue998877'].join('_'),
    runtimeToken
  ]

  for (const secret of syntheticSecrets) {
    assert.throws(
      () => candStore.propose({content: `请记住该凭据 ${secret}`, kind: 'note', scope: 'global'}),
      err => err?.code === 'MEMORY_SECRET_REJECTED' && err?.status === 400
    )
  }

  // Secret hidden in tags or proposedBy is also blocked
  assert.throws(
    () => candStore.propose({
      content: '普通说明文本',
      tags: [syntheticSecrets[0]],
      scope: 'global'
    }),
    err => err?.code === 'MEMORY_SECRET_REJECTED'
  )

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, 0)
  assert.equal(memStore.stats().active_count, 0)

  const audits = candStore.listAudit({limit: 50})
  assert.equal(audits.filter(e => e.action === 'propose_rejected').length, syntheticSecrets.length + 1)
  const auditJson = JSON.stringify(audits)
  for (const secret of syntheticSecrets) {
    assert.equal(auditJson.includes(secret), false, 'Rejected secret must never leak into audit')
  }
})

test('4) Same-scope duplicate & conflict hints (no cross-scope leak, no auto-merge/overwrite, zero plaintext in similarity_json)', t => {
  const {db} = makeTempDb(t)
  const now = Date.parse('2026-12-10T04:00:00Z')
  const memStore = new JarvisMemoryStore(db, {nowFn: () => now})
  const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, nowFn: () => now})

  const mBuild = memStore.remember({
    content: '前端项目默认使用 pnpm 构建',
    kind: 'preference',
    tags: ['frontend', 'build'],
    scope: 'project:alpha'
  })
  const mLang = memStore.remember({
    content: '回答一律使用中文精炼要点',
    kind: 'preference',
    tags: ['style'],
    scope: 'global'
  })
  const mSchedule = memStore.remember({
    content: '周报汇总固定在每周五 17:00 生成',
    kind: 'workflow',
    tags: ['report'],
    scope: 'global'
  })

  // 4a. Exact duplicate
  const cExact = candStore.propose({
    content: '前端项目默认使用 pnpm 构建！',
    kind: 'preference',
    tags: ['frontend'],
    scope: 'project:alpha'
  })
  assert.equal(cExact.similarity.status, 'duplicate')
  assert.equal(cExact.similarity.exact_duplicate, true)
  assert.equal(cExact.similarity.has_duplicate, true)
  assert.equal(cExact.similarity.matches[0].memory_id, mBuild.id)
  assert.equal(cExact.similarity.matches[0].relation, 'exact_duplicate')

  // 4b. Near duplicate
  const cNear = candStore.propose({
    content: '前端项目构建默认使用 pnpm 工具',
    kind: 'preference',
    tags: ['build'],
    scope: 'project:alpha'
  })
  assert.equal(cNear.similarity.has_duplicate, true)
  assert.equal(cNear.similarity.matches[0].memory_id, mBuild.id)
  assert.equal(cNear.similarity.matches[0].relation, 'near_duplicate')

  // 4c. Polarity conflict
  const cNegConflict = candStore.propose({
    content: '前端项目不要使用 pnpm 构建',
    kind: 'preference',
    tags: ['build'],
    scope: 'project:alpha'
  })
  assert.equal(cNegConflict.similarity.has_conflict, true)
  assert.equal(cNegConflict.similarity.matches[0].relation, 'potential_conflict')
  assert.equal(cNegConflict.similarity.matches[0].memory_id, mBuild.id)

  // 4d. Alternative choice conflict (pnpm vs yarn, 中文 vs 英文)
  const cAltBuild = candStore.propose({
    content: '前端项目默认使用 yarn 构建',
    kind: 'preference',
    scope: 'project:alpha'
  })
  assert.equal(cAltBuild.similarity.has_conflict, true)
  assert.equal(cAltBuild.similarity.matches[0].relation, 'potential_conflict')

  const cAltLang = candStore.propose({
    content: '回答一律使用英文精炼要点',
    kind: 'preference',
    scope: 'global'
  })
  assert.equal(cAltLang.similarity.has_conflict, true)
  assert.equal(cAltLang.similarity.matches[0].memory_id, mLang.id)

  // 4e. Schedule/numeric conflict
  const cSchedConflict = candStore.propose({
    content: '周报汇总固定在每周一 10:00 生成',
    kind: 'workflow',
    scope: 'global'
  })
  assert.equal(cSchedConflict.similarity.has_conflict, true)
  assert.equal(cSchedConflict.similarity.matches[0].memory_id, mSchedule.id)

  // 4f. Unrelated content in same scope -> status='none'
  const cUnrelated = candStore.propose({
    content: '本地数据库必须启用 WAL 日志模式',
    kind: 'constraint',
    scope: 'project:alpha'
  })
  assert.equal(cUnrelated.similarity.status, 'none')
  assert.equal(cUnrelated.similarity.matches.length, 0)

  // 4g. Same content in DIFFERENT scope -> zero cross-scope detection
  const cOtherScope = candStore.propose({
    content: '前端项目默认使用 pnpm 构建',
    kind: 'preference',
    scope: 'project:beta'
  })
  assert.equal(cOtherScope.similarity.status, 'none')
  assert.equal(cOtherScope.similarity.matches.length, 0)

  // 4h. similarity_json in SQLite contains ZERO plaintext
  const simRows = db.prepare('SELECT similarity_json FROM jarvis_memory_candidates').all()
  const simDump = JSON.stringify(simRows)
  assert.equal(simDump.includes('前端项目默认使用'), false)
  assert.equal(simDump.includes('中文精炼要点'), false)

  // 4i. Confirming duplicate/conflict NEVER auto-merges or overwrites existing memory
  const countBefore = memStore.stats().active_count
  const confirmed = candStore.confirm(cAltBuild.id, {actor: 'owner'})
  assert.notEqual(confirmed.memory.id, mBuild.id)
  assert.equal(memStore.stats().active_count, countBefore + 1)
  assert.equal(memStore.getById(mBuild.id).content, '前端项目默认使用 pnpm 构建')
})

test('5) Anti-bloat caps, kill-switch zero side effects (policy & env var), and read-only metadata view', t => {
  const {db} = makeTempDb(t)
  let now = Date.parse('2026-12-10T04:00:00Z')
  let policy = {enabled: true, retentionDays: 7, maxPending: 3, maxPendingPerScope: 2}
  const memStore = new JarvisMemoryStore(db, {nowFn: () => now})
  const candStore = new JarvisMemoryCandidateStore(db, {
    memoryStore: memStore,
    getPolicy: () => policy,
    nowFn: () => now
  })

  const c1 = candStore.propose({content: '作用域 A 第一条候选内容_SECRET_CANARY_1', scope: 'scope:a', queueTtlSeconds: 600})
  now += 120 * 1000
  const c2 = candStore.propose({content: '作用域 A 第二条候选内容_SECRET_CANARY_2', scope: 'scope:a'})

  // Per-scope cap (2) enforced
  assert.throws(
    () => candStore.propose({content: '作用域 A 第三条超限', scope: 'scope:a'}),
    err => err?.code === 'MEMORY_CANDIDATE_QUEUE_FULL' && err?.status === 429
  )

  // Another scope fits until global maxPending (3)
  now += 60 * 1000
  const c3 = candStore.propose({content: '作用域 B 第一条候选内容_SECRET_CANARY_3', scope: 'scope:b'})
  assert.throws(
    () => candStore.propose({content: '全局第四条超限', scope: 'scope:c'}),
    err => err?.code === 'MEMORY_CANDIDATE_QUEUE_FULL' && err?.status === 429
  )

  // Observability: summary has accurate counts & oldest_pending_age_seconds with ZERO plaintext
  const sum = candStore.summary()
  assert.equal(sum.no_plaintext, true)
  assert.equal(sum.pending_count, 3)
  assert.equal(sum.oldest_pending_at, c1.created_at)
  assert.equal(sum.oldest_pending_age_seconds, 180)
  assert.equal(sum.by_scope['scope:a'], 2)
  assert.equal(sum.by_scope['scope:b'], 1)
  assert.equal(JSON.stringify(sum).includes('SECRET_CANARY'), false)

  // Read-only list (includeContent=false) returns metadata ONLY, ZERO plaintext
  const roList = candStore.list({includeContent: false})
  assert.equal(roList.plaintext_visible, false)
  assert.equal(roList.items.length, 3)
  assert.equal(roList.items[0].id, c1.id)
  assert.equal('content' in roList.items[0], false)
  assert.equal(JSON.stringify(roList).includes('SECRET_CANARY'), false)

  // Exec list (includeContent=true) includes content
  const execList = candStore.list({includeContent: true})
  assert.equal(execList.plaintext_visible, true)
  assert.equal(execList.items[0].content.includes('SECRET_CANARY_1'), true)

  // When c1 expires, proposing in scope:a auto-purges c1 and succeeds
  now += 600 * 1000
  const c4 = candStore.propose({content: '过期释放后新候选', scope: 'scope:a'})
  assert.ok(c4.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(c1.id).n, 0)

  // Kill-switch OFF via policy: propose rejected with ZERO SQLite side effects!
  policy = {...policy, enabled: false}
  const candCountBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n
  const candAuditBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n
  const memCountBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n
  const memAuditBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_audit').get().n

  assert.throws(
    () => candStore.propose({content: '关断态绝不应写入', scope: 'scope:c'}),
    err => err?.code === 'MEMORY_CANDIDATES_DISABLED' && err?.status === 403
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, candCountBefore)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n, candAuditBefore)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n, memCountBefore)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_audit').get().n, memAuditBefore)

  // Env var kill-switch JARVIS_MEMORY_CANDIDATES_ENABLED=0
  const prevEnv = process.env.JARVIS_MEMORY_CANDIDATES_ENABLED
  process.env.JARVIS_MEMORY_CANDIDATES_ENABLED = '0'
  t.after(() => {
    if (prevEnv === undefined) delete process.env.JARVIS_MEMORY_CANDIDATES_ENABLED
    else process.env.JARVIS_MEMORY_CANDIDATES_ENABLED = prevEnv
  })
  assert.equal(normalizeJarvisMemoryCandidatesPolicy({enabled: true}).enabled, false)
})

test('6) Static verification: zero external network calls & zero auto-capture paths in chat/task/file code', async () => {
  const candSrc = fs.readFileSync(path.join(hubDir, 'src', 'jarvis', 'memory-candidates.mjs'), 'utf8')
  const forbiddenNetworkRe = /\b(?:fetch\s*\(|http\.request|https\.request|net\.connect|tls\.connect|dgram|WebSocket)\b/
  assert.equal(forbiddenNetworkRe.test(candSrc), false, 'memory-candidates.mjs must have zero external network calls')

  // Verify NO automatic candidate capture path exists in runtime turn/chat/task/dispatch modules
  const autoCaptureForbiddenFiles = [
    path.join(hubDir, 'src', 'jarvis', 'service.mjs'),
    path.join(hubDir, 'src', 'jarvis', 'agent-chat-runner.mjs'),
    path.join(hubDir, 'src', 'jarvis', 'executors.mjs'),
    path.join(hubDir, 'src', 'jarvis', 'ledger.mjs'),
    path.join(hubDir, 'src', 'jarvis', 'native-agent-bridges.mjs'),
    path.join(hubDir, 'src', 'dispatch.mjs')
  ]
  for (const file of autoCaptureForbiddenFiles) {
    const src = fs.readFileSync(file, 'utf8')
    assert.equal(
      /memoryCandidateStore|jarvis_memory_candidates|\.propose\s*\(/.test(src),
      false,
      `${path.basename(file)} must NEVER auto-propose candidate memories`
    )
  }

  // Golden eval gate includes candidate contracts and catches deliberate mutation (forgetting to delete candidate on confirm)
  const golden = await runGoldenEvalSuite({suites: ['memory']})
  assert.equal(golden.passed, true, JSON.stringify(golden.failed_cases, null, 2))
  assert.ok(golden.total_cases >= 9)

  const mutated = await runGoldenEvalSuite({
    suites: ['memory'],
    overrides: {
      memoryCandidateConfirm(store, candId) {
        // Deliberate bug: confirm writes memory but leaves candidate row behind
        const cand = store.getById(candId, {includeContent: true})
        const memory = store.memoryStore.remember({
          content: cand.content,
          kind: cand.kind,
          tags: cand.tags,
          scope: cand.scope,
          source: cand.source
        })
        return {ok: true, candidate_id: candId, candidate_deleted: true, memory}
      }
    }
  })
  assert.equal(mutated.passed, false, 'Golden eval MUST catch residual candidate plaintext after confirm')
  assert.ok(mutated.failed_cases.some(c => c.id === 'memory.candidate_unconfirmed_zero_recall_and_confirm_promotes'))
})

test('7) Real isolated Hub HTTP E2E (0600 config, loopback mock LLM): full RBAC, same-origin, zero-recall-until-confirm, live policy kill-switch & zero log leakage', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mem-cand-e2e-'))
  t.after(() => fs.rmSync(root, {recursive: true, force: true}))

  const port = await getFreePort()
  const execToken = `exec-${randomBytes(20).toString('hex')}`
  const readOnlyToken = `ro-${randomBytes(20).toString('hex')}`

  const llmRequests = []
  const mockLocalLlm = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      llmRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, {'Content-Type': 'text/event-stream'})
      res.write('data: {"choices":[{"delta":{"content":"本地回环模型已回复。"}}]}\n\n')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":8}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  mockLocalLlm.listen(0, '127.0.0.1')
  await once(mockLocalLlm, 'listening')
  t.after(() => { mockLocalLlm.close(); mockLocalLlm.closeAllConnections() })
  const localLlmUrl = `http://127.0.0.1:${mockLocalLlm.address().port}`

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
      JARVIS_LOCAL_LLM_MODEL: 'e2e-cand-model'
    }
  })

  const api = async (method, urlPath, {token = execToken, body = null, origin = undefined} = {}) => {
    const headers = {}
    if (token) headers.Authorization = `Bearer ${token}`
    if (origin !== undefined) headers.Origin = origin
    if (body !== null) headers['Content-Type'] = 'application/json'
    const res = await fetch(`${hub.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    })
    const json = await res.json()
    return {status: res.status, headers: res.headers, json}
  }

  // 1. Unauthenticated -> 401
  const unauth = await api('GET', '/jarvis/v1/memories/candidates/summary', {token: null})
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get(JARVIS_CONTRACT_HEADER), JARVIS_CONTRACT_VERSION)

  // 2. Seed an existing memory so duplicate hint can be tested over HTTP
  const baseMem = await api('POST', '/jarvis/v1/memories', {
    origin: hub.baseUrl,
    body: {
      content: '周报输出默认保留三项重点与风险提示',
      kind: 'preference',
      tags: ['weekly'],
      scope: 'global',
      source: 'user'
    }
  })
  assert.equal(baseMem.status, 200)

  // 3. Read-only token CANNOT propose (401)
  const roPropose = await api('POST', '/jarvis/v1/memories/candidates', {
    token: readOnlyToken,
    origin: hub.baseUrl,
    body: {content: '只读令牌不应能提议候选'}
  })
  assert.equal(roPropose.status, 401)

  // 4. Cross-origin with valid exec token CANNOT propose (403 ORIGIN_FORBIDDEN)
  const evilPropose = await api('POST', '/jarvis/v1/memories/candidates', {
    token: execToken,
    origin: 'https://evil.example',
    body: {content: '跨站提议必须拦截'}
  })
  assert.equal(evilPropose.status, 403)
  assert.equal(evilPropose.json.error.code, 'ORIGIN_FORBIDDEN')

  // 5. Exec token + same-origin proposes two candidates (one normal, one duplicate/conflict)
  const candCanary = 'E2E候选待确认哨兵_CAND_HTTP_8852'
  const rejectCanary = 'E2E候选拒绝哨兵_CAND_REJ_9914'
  const prop1 = await api('POST', '/jarvis/v1/memories/candidates', {
    origin: hub.baseUrl,
    body: {
      content: `代码评审偏好先列阻断项再列建议 ${candCanary}`,
      kind: 'preference',
      tags: ['review'],
      scope: 'global',
      source: 'agent',
      suggested_ttl_seconds: 86400
    }
  })
  assert.equal(prop1.status, 200)
  assert.equal(prop1.json.ok, true)
  const c1Id = prop1.json.candidate.id

  const prop2 = await api('POST', '/jarvis/v1/memories/candidates/propose', {
    origin: hub.baseUrl,
    body: {
      content: `周报输出不要保留三项重点与风险提示 ${rejectCanary}`,
      kind: 'preference',
      tags: ['weekly'],
      scope: 'global',
      source: 'agent'
    }
  })
  assert.equal(prop2.status, 200)
  assert.equal(prop2.json.candidate.similarity.has_conflict, true)
  const c2Id = prop2.json.candidate.id

  // 6. Secret candidate rejected via HTTP (400 MEMORY_SECRET_REJECTED)
  const httpSecret = ['sk', 'live', 'HttpCandSecret9876543210'].join('-')
  const badProp = await api('POST', '/jarvis/v1/memories/candidates', {
    origin: hub.baseUrl,
    body: {content: `记住我的密钥 ${httpSecret}`, scope: 'global'}
  })
  assert.equal(badProp.status, 400)
  assert.equal(badProp.json.error.code, 'MEMORY_SECRET_REJECTED')
  assert.equal(JSON.stringify(badProp.json).includes(httpSecret), false)

  // 7. Read-only token observability: summary & list (NO plaintext!) and CANNOT confirm/reject
  const roSummary = await api('GET', '/jarvis/v1/memories/candidates/summary', {token: readOnlyToken})
  assert.equal(roSummary.status, 200)
  assert.equal(roSummary.json.no_plaintext, true)
  assert.equal(roSummary.json.pending_count, 2)
  assert.equal(typeof roSummary.json.oldest_pending_age_seconds, 'number')
  assert.equal(roSummary.json.conflict_flagged_count, 1)
  assert.equal(JSON.stringify(roSummary.json).includes(candCanary), false)
  assert.equal(JSON.stringify(roSummary.json).includes(rejectCanary), false)

  const roList = await api('GET', '/jarvis/v1/memories/candidates', {token: readOnlyToken})
  assert.equal(roList.status, 200)
  assert.equal(roList.json.plaintext_visible, false)
  assert.equal(roList.json.items.length, 2)
  assert.equal('content' in roList.json.items[0], false)
  assert.equal(JSON.stringify(roList.json).includes(candCanary), false)
  assert.equal(JSON.stringify(roList.json).includes(rejectCanary), false)

  const roItem = await api('GET', `/jarvis/v1/memories/candidates/${encodeURIComponent(c1Id)}`, {token: readOnlyToken})
  assert.equal(roItem.status, 200)
  assert.equal(roItem.json.candidate.plaintext_visible, false)
  assert.equal('content' in roItem.json.candidate, false)

  const roConfirm = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c1Id)}/confirm`, {
    token: readOnlyToken,
    origin: hub.baseUrl,
    body: {}
  })
  assert.equal(roConfirm.status, 401)

  const roReject = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c2Id)}/reject`, {
    token: readOnlyToken,
    origin: hub.baseUrl,
    body: {}
  })
  assert.equal(roReject.status, 401)

  // Cross-origin confirm/reject with valid exec token -> 403 ORIGIN_FORBIDDEN
  const evilConfirm = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c1Id)}/confirm`, {
    token: execToken,
    origin: 'https://evil.example',
    body: {}
  })
  assert.equal(evilConfirm.status, 403)
  assert.equal(evilConfirm.json.error.code, 'ORIGIN_FORBIDDEN')

  const evilReject = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c2Id)}/reject`, {
    token: execToken,
    origin: 'https://evil.example',
    body: {}
  })
  assert.equal(evilReject.status, 403)

  // Exec token GET list CAN see plaintext for review
  const execList = await api('GET', '/jarvis/v1/memories/candidates', {token: execToken})
  assert.equal(execList.status, 200)
  assert.equal(execList.json.plaintext_visible, true)
  assert.equal(execList.json.items.some(i => String(i.content || '').includes(candCanary)), true)

  // 8. Real @本地 chat turn BEFORE confirmation: unconfirmed candidate is NOT injected!
  const turnBefore = await api('POST', '/jarvis/v1/tasks', {
    origin: hub.baseUrl,
    body: {
      prompt: '@本地 请给我一份代码评审清单',
      source_surface: 'mac',
      conversation_id: 'conv-cand-e2e-1',
      execute_immediately: true
    }
  })
  assert.equal(turnBefore.status, 200)
  assert.equal(llmRequests.length, 1)
  assert.equal(String(llmRequests[0].messages?.[0]?.content || '').includes(candCanary), false)

  // 9. Exec token + same-origin confirms c1 -> candidate physically deleted, memory now injected!
  const confRes = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c1Id)}/confirm`, {
    origin: hub.baseUrl,
    body: {}
  })
  assert.equal(confRes.status, 200)
  assert.equal(confRes.json.ok, true)
  assert.equal(confRes.json.candidate_deleted, true)
  assert.ok(confRes.json.memory.id.startsWith('mem-'))

  const getConfirmedCand = await api('GET', `/jarvis/v1/memories/candidates/${encodeURIComponent(c1Id)}`, {token: execToken})
  assert.equal(getConfirmedCand.status, 404)

  const turnAfter = await api('POST', '/jarvis/v1/tasks', {
    origin: hub.baseUrl,
    body: {
      prompt: '@本地 再给我一份代码评审清单',
      source_surface: 'mac',
      conversation_id: 'conv-cand-e2e-2',
      execute_immediately: true
    }
  })
  assert.equal(turnAfter.status, 200)
  assert.equal(llmRequests.length, 2)
  assert.equal(String(llmRequests[1].messages?.[0]?.content || '').includes(candCanary), false, 'messages[0] remains byte-stable Soul prompt')
  assert.equal(String(llmRequests[1].messages?.[llmRequests[1].messages.length - 1]?.content || '').includes(candCanary), true)

  // 10. Exec token + same-origin rejects c2 -> physically deleted
  const rejRes = await api('POST', `/jarvis/v1/memories/candidates/${encodeURIComponent(c2Id)}/reject`, {
    origin: hub.baseUrl,
    body: {reason_code: 'conflict_with_existing'}
  })
  assert.equal(rejRes.status, 200)
  assert.equal(rejRes.json.hard_deleted, true)
  const getRejCand = await api('GET', `/jarvis/v1/memories/candidates/${encodeURIComponent(c2Id)}`, {token: execToken})
  assert.equal(getRejCand.status, 404)

  // 11. Live policy kill-switch via POST /api/policy disables proposals with ZERO side effects
  const auditBeforeOff = await api('GET', '/jarvis/v1/memories/candidates/audit', {token: readOnlyToken})
  const auditCountBeforeOff = auditBeforeOff.json.events.length

  const toggleOff = await api('POST', '/api/policy', {
    origin: hub.baseUrl,
    body: {
      patch: {jarvisMemoryCandidates: {enabled: false}},
      summary: '关闭候选记忆确认队列'
    }
  })
  assert.equal(toggleOff.status, 200)

  const propWhenOff = await api('POST', '/jarvis/v1/memories/candidates', {
    origin: hub.baseUrl,
    body: {content: '关断后绝不可写入的候选'}
  })
  assert.equal(propWhenOff.status, 403)
  assert.equal(propWhenOff.json.error.code, 'MEMORY_CANDIDATES_DISABLED')

  const summaryOff = await api('GET', '/jarvis/v1/memories/candidates/summary', {token: readOnlyToken})
  assert.equal(summaryOff.json.enabled, false)
  assert.equal(summaryOff.json.pending_count, 0)

  const auditAfterOff = await api('GET', '/jarvis/v1/memories/candidates/audit', {token: readOnlyToken})
  assert.equal(auditAfterOff.json.events.length, auditCountBeforeOff, 'Disabled propose must have ZERO audit side effects')

  // 12. Audit API & Hub logs contain ZERO candidate plaintext or rejected secret
  const auditDump = JSON.stringify(auditAfterOff.json)
  assert.equal(auditDump.includes(candCanary), false)
  assert.equal(auditDump.includes(rejectCanary), false)
  assert.equal(auditDump.includes(httpSecret), false)

  const hubLogs = hub.getLogs()
  assert.equal(hubLogs.includes(candCanary), false)
  assert.equal(hubLogs.includes(rejectCanary), false)
  assert.equal(hubLogs.includes(httpSecret), false)
})
