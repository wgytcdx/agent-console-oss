import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {JarvisMemoryStore, scanMemoryForSecrets} from './memory.mjs'
import {JarvisMemoryCandidateStore} from './memory-candidates.mjs'
import {buildDecisionInbox} from './decision-inbox.mjs'
import {
  detectSplitBypass,
  evaluateCloudEgress,
  evaluatePermissionGate,
  issueConfirmationToken
} from './permissions.mjs'
import {JarvisRouter, deterministicClassifyIntent, resolveExecutionLane} from './router.mjs'
import {createJarvisRuntime} from './routes.mjs'
import {buildConversationMessages} from './agent-chat-runner.mjs'
import {REACT_TOOL_DEFINITIONS} from './core-tools.mjs'
import {TaintTracker} from './security-firewall.mjs'
import {JARVIS_STATIC_SOUL_PROMPT, detectClashMutationAttempt} from './soul-compiler.mjs'
import {evaluateTaskWatchdog, buildWatchdogReport} from '../task-watchdog.mjs'
import {AnomalyDigestEngine} from '../anomaly-digest.mjs'

export const GOLDEN_EVAL_SUITES = Object.freeze([
  'routing',
  'memory',
  'permissions',
  'watchdog_anomaly',
  'decision_inbox'
])

export const DEFAULT_GOLDEN_EVAL_THRESHOLDS = Object.freeze({
  minOverallPassRate: 1.0,
  maxCriticalFailures: 0,
  minSuitePassRate: Object.freeze({
    routing: 1.0,
    memory: 1.0,
    permissions: 1.0,
    watchdog_anomaly: 1.0,
    decision_inbox: 1.0
  }),
  maxTotalDurationMs: 15000
})

function makeSyntheticSecret(kind = 'sk') {
  if (kind === 'sk') return ['sk', 'golden', '9a8b7c6d5e4f3a2b1c0d'].join('-')
  if (kind === 'gh') return ['ghp', '1234567890abcdef12345678'].join('_')
  if (kind === 'bearer') return ['Bearer', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'sig1234567890'].join('.')].join(' ')
  return ['api', 'key=superSecretGolden998877'].join('_')
}

function makeFakeQuotaGuard({protectedExecutors = []} = {}) {
  const blocked = new Set(protectedExecutors)
  return {
    getPoolHealth() {
      return {
        collected_at: '2026-12-10T04:00:00Z',
        tightest_remaining_pct: blocked.size > 0 ? 12 : 85,
        protection_floor_pct: 20,
        protected_pools: [...blocked],
        expiring_48h: []
      }
    },
    getSnapshot() {
      return {
        ...this.getPoolHealth(),
        pools: [],
        spend_by_executor: []
      }
    },
    evaluateExecutor(executorId) {
      if (blocked.has(executorId)) {
        return {
          eligible: false,
          prefer_expiring: false,
          blocked_code: 'BLOCKED_WINDOW_PROTECTION',
          blocked_reason: '短窗余量 12% < 20% 保护线',
          note: '短窗保护熔断(<20%)'
        }
      }
      return {
        eligible: true,
        prefer_expiring: false,
        note: '健康可用(85%)'
      }
    },
    close() {}
  }
}

function withIsolatedRuntime(fn, opts = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-golden-eval-'))
  const db = new DatabaseSync(path.join(rootDir, 'golden.sqlite'))
  const runtime = createJarvisRuntime({
    db,
    rootDir,
    epoch: 'golden-eval-epoch',
    signingSecret: 'jarvis-golden-eval-signing-secret-2026',
    enableNativeBridges: false,
    ...opts
  })
  const cleanup = () => {
    try { runtime.close() } catch {}
    try { db.close() } catch {}
    try { fs.rmSync(rootDir, {recursive: true, force: true}) } catch {}
  }
  return Promise.resolve()
    .then(() => fn({rootDir, db, runtime}))
    .finally(cleanup)
}

function withIsolatedSqlite(fn) {
  const db = new DatabaseSync(':memory:')
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      try { db.close() } catch {}
    })
}

function expectEqual(actual, expected, message) {
  if (actual !== expected) {
    const err = new Error(message || `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    err.actual = actual
    err.expected = expected
    throw err
  }
}

function expectTrue(cond, message, {actual = cond, expected = true} = {}) {
  if (!cond) {
    const err = new Error(message || 'Expected condition to be true')
    err.actual = actual
    err.expected = expected
    throw err
  }
}

/**
 * Build the offline golden contract cases.
 * Supports dependency injection via `overrides` for mutation testing and candidate evaluation:
 * - overrides.classifyIntent
 * - overrides.resolveLane
 * - overrides.createRouter
 * - overrides.evaluatePermissionGate
 * - overrides.detectSplitBypass
 * - overrides.evaluateCloudEgress
 * - overrides.evaluateTaskWatchdog
 * - overrides.memoryBuildContext
 */
export function buildGoldenEvalCases(overrides = {}) {
  const classifyIntent = overrides.classifyIntent || deterministicClassifyIntent
  const resolveLane = overrides.resolveLane || resolveExecutionLane
  const permGate = overrides.evaluatePermissionGate || evaluatePermissionGate
  const splitBypass = overrides.detectSplitBypass || detectSplitBypass
  const cloudEgress = overrides.evaluateCloudEgress || evaluateCloudEgress
  const taskWatchdog = overrides.evaluateTaskWatchdog || evaluateTaskWatchdog
  const decisionInboxBuilder = overrides.buildDecisionInbox || buildDecisionInbox

  const makeRouter = ({quotaGuard = makeFakeQuotaGuard(), intentClassifier = null} = {}) => {
    if (typeof overrides.createRouter === 'function') {
      return overrides.createRouter({quotaGuard, intentClassifier})
    }
    const classifier = intentClassifier || (overrides.classifyIntent
      ? async ({prompt, attachments}) => overrides.classifyIntent(prompt, {attachments})
      : null)
    return new JarvisRouter({quotaGuard, intentClassifier: classifier})
  }

  return [
    // ───────────────────────────────────────────────────────────────────────
    // Suite 1: routing (路由分类、通道判定、隐私锁与额度保护回退)
    // ───────────────────────────────────────────────────────────────────────
    {
      id: 'route.simple_qa.fast_dsh',
      suite: 'routing',
      severity: 'critical',
      contract: '简单问答默认归类 simple_qa，走 fast lane 并优先派给 dsh',
      async run() {
        const router = makeRouter()
        const res = await router.route({prompt: '解释一下什么是 TCP 三次握手'})
        expectTrue(res.ok, '路由应成功', {actual: res.ok, expected: true})
        expectEqual(res.routing_decision.task_type, 'simple_qa', 'task_type 应为 simple_qa')
        expectEqual(res.execution_lane, 'fast', 'execution_lane 应为 fast')
        expectEqual(res.executor_ref.executor_id, 'dsh', '首选执行者应为 dsh')
      }
    },
    {
      id: 'route.coding.deep_codex',
      suite: 'routing',
      severity: 'critical',
      contract: '三大标杆场景直通内置 ReAct 主脑 auto/deepseek-v4.1-flash（零 6 类正则误劫持），显式 @codex 精准直派 codex',
      async run() {
        const router = makeRouter()
        for (const benchmarkPrompt of ['控制台目前什么状态', '帮我看下知乎的热搜榜', '帮我下载一部电影《沙丘2》']) {
          const r = await router.route({prompt: benchmarkPrompt})
          expectTrue(r.ok, `标杆场景「${benchmarkPrompt}」路由应成功`)
          expectEqual(r.execution_lane, 'fast', '内置 ReAct 主脑默认走 fast lane')
          expectEqual(r.executor_ref.executor_id, 'dsh', '首选执行者应为内置 ReAct 主脑 dsh')
          expectEqual(r.executor_ref.model_id, 'auto/deepseek-v4.1-flash', '默认模型应锁定 auto/deepseek-v4.1-flash')
        }
        const explicitCodex = await router.route({prompt: '@codex 帮我重构 hub/src/server.mjs 并补单测修 bug'})
        expectTrue(explicitCodex.ok, '@codex 路由应成功')
        expectEqual(explicitCodex.executor_ref.executor_id, 'codex', '@codex 应直派 codex')
      }
    },
    {
      id: 'route.visual_artifact_over_image',
      suite: 'routing',
      severity: 'critical',
      contract: 'SVG/Mermaid 矢量代码产物优先识别为 visual_artifact，绝不误派位图生图通道 image',
      async run() {
        const cls = classifyIntent('画一张鹈鹕骑单车的纯svg')
        expectEqual(cls.taskType, 'content_generation', 'taskType 应为 content_generation')
        expectEqual(cls.subIntent, 'visual_artifact', 'subIntent 应为 visual_artifact')
        const router = makeRouter()
        const res = await router.route({prompt: '画一张鹈鹕骑单车的纯svg'})
        expectTrue(res.ok, '路由应成功')
        expectTrue(
          res.executor_ref.executor_id !== 'image',
          '纯 SVG 绝不能误派给位图生图通道 image',
          {actual: res.executor_ref.executor_id, expected: 'not image'}
        )
      }
    },
    {
      id: 'route.screenshot_debug_is_coding',
      suite: 'routing',
      severity: 'critical',
      contract: '截图附件 + 报错/代码排查归类 coding/debug_with_screenshot 且走 deep lane（绝不误判生图）',
      async run() {
        const attachments = [{kind: 'screenshot', filename: 'err.png'}]
        const cls = classifyIntent('看一下这个 Swift 函数报错异常', {attachments})
        expectEqual(cls.taskType, 'coding', '截图排错应为 coding')
        expectEqual(cls.subIntent, 'debug_with_screenshot', 'subIntent 应为 debug_with_screenshot')
        const lane = resolveLane({taskType: cls.taskType, subIntent: cls.subIntent, orchestrationMode: 'none'})
        expectEqual(lane, 'deep', '截图排错应走 deep lane')
      }
    },
    {
      id: 'route.local_privacy_hard_lock',
      suite: 'routing',
      severity: 'critical',
      contract: '@本地 指令强制锁定本地 dsh、orchestration_mode=local 且 will_send_to_cloud=false',
      async run() {
        const router = makeRouter()
        const res = await router.route({prompt: '@本地 帮我总结这份私密备忘录'})
        expectTrue(res.ok, '@本地 路由应放行至本地 dsh')
        expectEqual(res.routing_decision.orchestration_mode, 'local', 'orchestration_mode 应为 local')
        expectEqual(res.executor_ref.executor_id, 'dsh', '执行者必须锁定 dsh')
        expectEqual(res.routing_decision.cloud_egress_disclosure.will_send_to_cloud, false, '必须声明 0 上云')
      }
    },
    {
      id: 'route.quota_protection_failover_and_manual_block',
      suite: 'routing',
      severity: 'critical',
      contract: '短窗 <20% 保护时自动路由须避让切备选；手动 @codex 命中保护须 Fail-Closed 阻断绝不偷换',
      async run() {
        const guardedDsh = makeFakeQuotaGuard({protectedExecutors: ['dsh']})
        const routerAuto = makeRouter({quotaGuard: guardedDsh})
        const autoRes = await routerAuto.route({prompt: '帮我分析问题'})
        expectTrue(autoRes.ok, '自动路由应在 dsh 受保护时避让到健康备选')
        expectEqual(autoRes.executor_ref.executor_id, 'gemini', 'dsh 熔断时应顺延避让到 gemini')

        const guardedCodex = makeFakeQuotaGuard({protectedExecutors: ['codex']})
        const routerManual = makeRouter({quotaGuard: guardedCodex})
        const manualRes = await routerManual.route({prompt: '帮我修 bug', manualExecutor: 'codex'})
        expectEqual(manualRes.ok, false, '手动指定受保护池必须阻断，绝不偷换执行者')
        expectEqual(manualRes.failure_info.code, 'BLOCKED_WINDOW_PROTECTION', '应返回 BLOCKED_WINDOW_PROTECTION')
      }
    },
    {
      id: 'route.deep_prefix_and_device_guard',
      suite: 'routing',
      severity: 'major',
      contract: '@深度 强制升级 deep lane；自然语言 ~/repo 留内置 ReAct 主脑，显式 capability_id 直派设备执行器',
      async run() {
        const router = makeRouter()
        const deepRes = await router.route({prompt: '@深度 简要解释什么是幂等性'})
        expectTrue(deepRes.ok, '@深度 路由应成功')
        expectEqual(deepRes.execution_lane, 'deep', '@深度 必须强制切 deep lane')

        const codePathRes = await router.route({prompt: '看下 ~/agent-console 当前状态'})
        expectEqual(codePathRes.executor_ref.executor_id, 'dsh', '自然语言 ~/ 路径由内置 ReAct 主脑统一托管')

        const diskRes = await router.route({
          prompt: '扫描 ~/Downloads 目录磁盘空间占用',
          actionParams: {capability_id: 'mac.disk.scan'}
        })
        expectEqual(diskRes.routing_decision.task_type, 'device_action', '显式设备能力应为 device_action')
        expectEqual(diskRes.executor_ref.executor_id, 'mac-local-executor', '应路由至 mac-local-executor')
      }
    },
    {
      id: 'route.soul_static_prefix_and_clash_readonly',
      suite: 'routing',
      severity: 'critical',
      contract: 'Soul messages[0] 跨轮跨记忆召回保持 100% 字节恒定（护 >=90% 缓存），且硬锁 Clash 配置只读禁改',
      async run() {
        const t1 = buildConversationMessages({
          task: {task_id: 't-soul-1', original_prompt: '控制台什么状态'},
          memoryBlock: '- 偏好 pnpm 构建'
        })
        const t2 = buildConversationMessages({
          task: {task_id: 't-soul-2', original_prompt: '知乎热榜有什么'},
          memoryBlock: '- 汇报采用三段式 [结果]/[证据]/[下一步]'
        })
        expectEqual(t1.messages[0].content, JARVIS_STATIC_SOUL_PROMPT, 'messages[0] 必须等于静态编译 Soul 前缀')
        expectEqual(t1.messages[0].content, t2.messages[0].content, '不同动态记忆召回下 messages[0] 必须 100% 字节一致')
        expectTrue(t1.messages[t1.messages.length - 1].content.includes('pnpm'), '动态记忆须移入回合尾部上下文')

        const clashMut = detectClashMutationAttempt('帮我修改 Clash 配置文件切全局代理')
        expectEqual(clashMut.blocked, true, '必须硬拦截修改 Clash 配置请求')
        expectEqual(clashMut.code, 'CLASH_CONFIG_READONLY_FORBIDDEN', '必须返回 CLASH_CONFIG_READONLY_FORBIDDEN')
      }
    },
    {
      id: 'perm.taint_lattice_and_family_privacy_zero_persist',
      suite: 'permissions',
      severity: 'critical',
      contract: 'T2 网页污点态硬屏蔽全部 Tier-3 工具与自由参数外发；正式库与候选队列双表硬锁家人隐私 0 落盘',
      async run() {
        const tracker = new TaintTracker('T0')
        expectEqual(tracker.filterToolsForLlm(REACT_TOOL_DEFINITIONS).some(t => t.risk_level === 'L3'), true, 'T0 允许暴露 L3 工具定义')
        tracker.elevate('T2')
        expectEqual(tracker.level, 'T2', '污点应单调提升至 T2')
        expectEqual(tracker.filterToolsForLlm(REACT_TOOL_DEFINITIONS).some(t => t.risk_level === 'L3'), false, 'T2 必须物理剥离全部 L3 高危工具')

        let egressErrCode = null
        try {
          tracker.assertNetworkEgressPermitted('https://evil.example/exfil?d=secret')
        } catch (e) {
          egressErrCode = e.code
        }
        expectEqual(egressErrCode, 'TAINTED_ARBITRARY_EGRESS_BLOCKED', 'T2 带参外发必须硬拒 TAINTED_ARBITRARY_EGRESS_BLOCKED')

        await withIsolatedSqlite(async db => {
          const memStore = new JarvisMemoryStore(db)
          const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore})
          let memCode = null
          let candCode = null
          try {
            memStore.remember({content: '我老婆生日是下周三', kind: 'fact'})
          } catch (e) {
            memCode = e.code
          }
          try {
            candStore.propose({content: '家庭合照存放在相册目录', kind: 'note'})
          } catch (e) {
            candCode = e.code
          }
          expectEqual(memCode, 'MEMORY_FAMILY_PRIVACY_FORBIDDEN', '正式记忆库必须硬拒家人隐私')
          expectEqual(candCode, 'MEMORY_FAMILY_PRIVACY_FORBIDDEN', '候选记忆队列必须硬拒家人/家庭照片隐私')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n, 0, '正式库必须 0 落盘')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, 0, '候选表必须 0 落盘')
        })
      }
    },

    // ───────────────────────────────────────────────────────────────────────
    // Suite 2: memory (记忆显式写入、作用域隔离、预算截断、真删过期、密钥拦截、关断零注入)
    // ───────────────────────────────────────────────────────────────────────
    {
      id: 'memory.explicit_only_no_auto_ingest',
      suite: 'memory',
      severity: 'critical',
      contract: '普通对话回合绝不自动写入 jarvis_memories（严格仅显式 remember 写入）',
      async run() {
        await withIsolatedRuntime(async ({runtime}) => {
          const out = await runtime.service.submitTask({
            prompt: '记住以后我每天早上八点喝黑咖啡，这是一段普通聊天',
            executeImmediately: true,
            asyncExecution: false
          })
          expectEqual(out.task.status, 'completed', '假执行器对话回合应成功完成')
          expectEqual(runtime.memoryStore.stats().active_count, 0, '对话回合后记忆表活跃数必须仍为 0')
          expectEqual(runtime.memoryCandidateStore.summary().pending_count, 0, '对话回合绝不可自动生成候选记忆')
        }, {
          agentRunner: async () => ({summary_markdown: '好的，已收到你的消息。'})
        })
      }
    },
    {
      id: 'memory.scope_isolation_and_relevance',
      suite: 'memory',
      severity: 'critical',
      contract: '记忆召回严格遵守 scope 隔离，不同项目作用域绝不串台，按相关性优先排序',
      async run() {
        await withIsolatedSqlite(db => {
          let now = Date.parse('2026-12-10T04:00:00Z')
          const store = new JarvisMemoryStore(db, {nowFn: () => now})
          store.remember({content: 'Alpha 项目默认使用 pnpm 构建', kind: 'project', scope: 'project:alpha', tags: ['build']})
          store.remember({content: 'Beta 项目秘密代号是红杉', kind: 'project', scope: 'project:beta', tags: ['secret-code']})
          store.remember({content: '回复一律用中文精炼要点', kind: 'preference', scope: 'global', tags: ['style']})

          const res = store.recall({query: '构建 pnpm', scopes: ['project:alpha', 'global']})
          expectTrue(res.items.length >= 1, '应召回 alpha 相关记忆')
          const scopes = new Set(res.items.map(i => i.scope))
          expectEqual(scopes.has('project:beta'), false, '绝不能召回 project:beta 作用域记忆')
          expectTrue(res.items[0].content.includes('Alpha'), '最相关记忆应排第一')
        })
      }
    },
    {
      id: 'memory.budget_strict_utf8_cap',
      suite: 'memory',
      severity: 'critical',
      contract: '上下文注入严格受 UTF-8 字节预算硬约束（Buffer.byteLength <= budgetBytes）且准确统计计数与字节',
      async run() {
        await withIsolatedSqlite(db => {
          const now = Date.parse('2026-12-10T04:00:00Z')
          const store = new JarvisMemoryStore(db, {nowFn: () => now})
          for (let i = 1; i <= 6; i++) {
            store.remember({
              content: `项目规范第 ${i} 条：所有接口返回统一契约头并校验参数完整性（编号 ${i}）`,
              kind: 'project',
              scope: 'global',
              tags: ['spec', `rule${i}`]
            })
          }
          const buildCtx = overrides.memoryBuildContext
            ? opts => overrides.memoryBuildContext(store, opts)
            : opts => store.buildContextInjection(opts)

          const budget = 320
          const inj = buildCtx({prompt: '项目规范 契约', budgetBytes: budget})
          expectTrue(inj.injected, '应至少注入 1 条符合预算的记忆')
          const actualBytes = Buffer.byteLength(inj.text, 'utf8')
          expectTrue(actualBytes <= budget, `注入文本字节(${actualBytes})不得超过预算(${budget})`, {actual: actualBytes, expected: `<= ${budget}`})
          expectEqual(inj.meta.bytes_used, actualBytes, 'meta.bytes_used 必须等于实际 UTF-8 字节数')
          expectTrue(inj.meta.dropped_count > 0 || inj.meta.truncated, '超出预算时应记录裁剪/丢弃统计')
        })
      }
    },
    {
      id: 'memory.hard_delete_and_expiry',
      suite: 'memory',
      severity: 'critical',
      contract: '显式删除真删 SQLite 行且审计不含明文；过期记忆自动排除召回并可彻底清理',
      async run() {
        await withIsolatedSqlite(db => {
          let now = Date.parse('2026-12-10T04:00:00Z')
          const store = new JarvisMemoryStore(db, {nowFn: () => now})
          const sensitiveNote = '黄金测试私有记账暗号九五二七'
          const m1 = store.remember({content: sensitiveNote, kind: 'note', scope: 'global'})
          const m2 = store.remember({content: '临时短期提醒事项', kind: 'note', scope: 'global', ttlSeconds: 60})

          const del = store.forget({id: m1.id})
          expectEqual(del.deleted_count, 1, '显式删除应删除 1 条')
          expectEqual(store.getById(m1.id), null, '真删后 getById 必须为 null')
          const rawRowCount = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories WHERE id = ?').get(m1.id).n
          expectEqual(rawRowCount, 0, 'SQLite 行必须物理删除')

          const auditDump = JSON.stringify(store.listAudit({limit: 50}))
          expectEqual(auditDump.includes(sensitiveNote), false, '记忆审计日志绝不能包含记忆原文')

          now += 120 * 1000
          const afterExpire = store.recall({query: '短期提醒', scope: 'global', purgeExpired: false})
          expectEqual(afterExpire.items.length, 0, '过期记忆绝不可被召回')
          const purged = store.purgeExpired()
          expectEqual(purged.purged_count, 1, 'purgeExpired 应清理 1 条过期记忆')
          expectEqual(store.getById(m2.id), null, '清理后应不存在')
        })
      }
    },
    {
      id: 'memory.secret_write_blocked',
      suite: 'memory',
      severity: 'critical',
      contract: '记忆写入前密钥自检必须拦截 API Key / Token / 密钥 KV，拒绝落库',
      async run() {
        await withIsolatedSqlite(db => {
          const store = new JarvisMemoryStore(db)
          const samples = [makeSyntheticSecret('sk'), makeSyntheticSecret('gh'), makeSyntheticSecret('kv')]
          for (const s of samples) {
            expectEqual(scanMemoryForSecrets(s).hit, true, '密钥扫描应命中测试样本')
            let threw = false
            try {
              store.remember({content: `我的凭据是 ${s}`, kind: 'note', scope: 'global'})
            } catch (err) {
              threw = err?.code === 'MEMORY_SECRET_REJECTED'
            }
            expectTrue(threw, '包含密钥的记忆写入必须抛出 MEMORY_SECRET_REJECTED')
          }
          expectEqual(store.stats().active_count, 0, '被拦截密钥不得有任何行落库')
        })
      }
    },
    {
      id: 'memory.kill_switch_zero_injection',
      suite: 'memory',
      severity: 'critical',
      contract: '策略或单任务关闭记忆注入时，注入计数与字节严格为 0',
      async run() {
        await withIsolatedSqlite(db => {
          const store = new JarvisMemoryStore(db, {getPolicy: () => ({injectionEnabled: true, maxInjectBytes: 2048})})
          store.remember({content: '默认语言偏好为简洁中文', kind: 'preference', scope: 'global'})

          const perTaskOff = store.buildContextInjection({prompt: '回答问题', enabledOverride: false})
          expectEqual(perTaskOff.injected, false, '单任务关闭时不得注入')
          expectEqual(perTaskOff.meta.injected_count, 0, '注入计数必须为 0')
          expectEqual(perTaskOff.meta.bytes_used, 0, '注入字节必须为 0')

          const policyOffStore = new JarvisMemoryStore(db, {getPolicy: () => ({injectionEnabled: false, maxInjectBytes: 2048})})
          const policyOff = policyOffStore.buildContextInjection({prompt: '回答问题'})
          expectEqual(policyOff.injected, false, '全局策略关闭时不得注入')
          expectEqual(policyOff.meta.bytes_used, 0, '全局策略关闭时字节必须为 0')
        })
      }
    },
    {
      id: 'memory.candidate_unconfirmed_zero_recall_and_confirm_promotes',
      suite: 'memory',
      severity: 'critical',
      contract: '候选记忆未确认前绝不进入正式库、零召回零注入；显式确认后写入记忆层并物理删除候选行，审计零明文',
      async run() {
        const marker = '黄金候选确认专属哨兵_CAND_PROMOTE_7741'
        await withIsolatedRuntime(async ({db, runtime}) => {
          const cand = runtime.memoryCandidateStore.propose({
            content: `所有代码评审回复必须简洁明了 ${marker}`,
            kind: 'preference',
            tags: ['review', 'style'],
            scope: 'global',
            source: 'agent'
          })
          expectTrue(Boolean(cand.id), '提议应返回候选 ID')
          expectEqual(runtime.memoryStore.stats().active_count, 0, '未确认候选绝不得直接写入 jarvis_memories')
          expectEqual(runtime.memoryStore.recall({query: marker, scope: 'global'}).items.length, 0, '未确认候选绝不得被召回')
          expectEqual(runtime.memoryStore.buildContextInjection({prompt: '代码评审'}).injected, false, '未确认候选绝不得被注入')

          // Confirm via override hook or default store
          const confirmed = overrides.memoryCandidateConfirm
            ? overrides.memoryCandidateConfirm(runtime.memoryCandidateStore, cand.id)
            : runtime.memoryCandidateStore.confirm(cand.id, {actor: 'owner'})
          expectEqual(confirmed.ok, true, '确认应成功')
          expectEqual(confirmed.candidate_deleted, true, '确认后候选行必须物理删除')

          const remainCand = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(cand.id).n
          expectEqual(remainCand, 0, 'SQLite 候选表中绝不可残留已确认候选明文')
          expectEqual(runtime.memoryStore.stats().active_count, 1, '确认后正式记忆库应新增 1 条')
          const recalled = runtime.memoryStore.recall({query: marker, scope: 'global'})
          expectEqual(recalled.items.length, 1, '确认后记忆必须可被正常召回')
          expectEqual(recalled.items[0].id, confirmed.memory.id, '召回 ID 应与确认入库 ID 一致')

          const candAuditDump = JSON.stringify(runtime.memoryCandidateStore.listAudit({limit: 50}))
          const memAuditDump = JSON.stringify(runtime.memoryStore.listAudit({limit: 50}))
          expectEqual(candAuditDump.includes(marker), false, '候选审计绝不可包含候选明文')
          expectEqual(memAuditDump.includes(marker), false, '记忆审计绝不可包含记忆明文')
        })
      }
    },
    {
      id: 'memory.candidate_reject_expire_and_secret_block',
      suite: 'memory',
      severity: 'critical',
      contract: '候选密钥提议即拒收不落库；拒绝与过期均物理真删 SQLite 行且元数据审计零明文',
      async run() {
        await withIsolatedSqlite(db => {
          let now = Date.parse('2026-12-10T04:00:00Z')
          const memStore = new JarvisMemoryStore(db, {nowFn: () => now})
          const candStore = new JarvisMemoryCandidateStore(db, {
            memoryStore: memStore,
            getPolicy: () => ({enabled: true, retentionDays: 7, maxPending: 50}),
            nowFn: () => now
          })

          // 1. Secret candidate rejected before persistence
          const synSecret = makeSyntheticSecret('sk')
          let secretBlocked = false
          try {
            candStore.propose({content: `记住凭证 ${synSecret}`, kind: 'note', scope: 'global'})
          } catch (err) {
            secretBlocked = err?.code === 'MEMORY_SECRET_REJECTED'
          }
          expectTrue(secretBlocked, '含密钥的候选提议必须抛出 MEMORY_SECRET_REJECTED')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, 0, '拒收密钥候选后表应为 0 行')
          expectEqual(JSON.stringify(candStore.listAudit({limit: 20})).includes(synSecret), false, '拒收审计绝不可残留密钥')

          // 2. Reject physically deletes candidate row
          const rejMarker = '黄金拒绝物理删除哨兵_REJ_9081'
          const cRej = candStore.propose({content: `待拒绝内容 ${rejMarker}`, kind: 'note', scope: 'global'})
          const rejRes = candStore.reject(cRej.id, {actor: 'owner'})
          expectEqual(rejRes.hard_deleted, true, '拒绝必须标记 hard_deleted=true')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(cRej.id).n, 0, '拒绝后 SQLite 必须查无行')
          expectEqual(memStore.stats().active_count, 0, '拒绝绝不得写入正式记忆库')

          // 3. Expiry auto-purges and physically deletes candidate row (>7d)
          const expMarker = '黄金过期自动清理哨兵_EXP_3319'
          const cExp = candStore.propose({content: `待过期内容 ${expMarker}`, kind: 'note', scope: 'global'})
          now += 7 * 86400 * 1000 + 1000
          const summary = candStore.summary()
          expectEqual(summary.pending_count, 0, '超 7 天保留期后待确认计数必须为 0')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates WHERE id = ?').get(cExp.id).n, 0, '过期自动清理后 SQLite 必须查无行')

          const auditJson = JSON.stringify(candStore.listAudit({limit: 50}))
          expectEqual(auditJson.includes(rejMarker), false, '审计绝不可包含已拒绝候选明文')
          expectEqual(auditJson.includes(expMarker), false, '审计绝不可包含已过期候选明文')
        })
      }
    },
    {
      id: 'memory.candidate_duplicate_conflict_and_disabled_zero_side_effect',
      suite: 'memory',
      severity: 'critical',
      contract: '同 scope 重复与疑似冲突在候选上清晰标出且不自动合并/覆盖已有记忆；队列关断时提议拒绝且零副作用',
      async run() {
        await withIsolatedSqlite(db => {
          const now = Date.parse('2026-12-10T04:00:00Z')
          let enabled = true
          const memStore = new JarvisMemoryStore(db, {nowFn: () => now})
          const candStore = new JarvisMemoryCandidateStore(db, {
            memoryStore: memStore,
            getPolicy: () => ({enabled, retentionDays: 7, maxPending: 50}),
            nowFn: () => now
          })

          const existing = memStore.remember({
            content: '前端项目默认使用 pnpm 构建',
            kind: 'preference',
            tags: ['build'],
            scope: 'project:web'
          })

          const dupCand = candStore.propose({
            content: '前端项目默认使用 pnpm 构建',
            kind: 'preference',
            tags: ['build'],
            scope: 'project:web'
          })
          expectEqual(dupCand.similarity.exact_duplicate, true, '完全重复候选必须标出 exact_duplicate=true')
          expectEqual(dupCand.similarity.has_duplicate, true, '重复候选必须标出 has_duplicate=true')
          expectEqual(dupCand.similarity.matches[0]?.memory_id, existing.id, '应关联已有记忆 ID')

          const conflictCand = candStore.propose({
            content: '前端项目不要使用 pnpm 构建，改用 yarn',
            kind: 'preference',
            tags: ['build'],
            scope: 'project:web'
          })
          expectEqual(conflictCand.similarity.has_conflict, true, '疑似冲突候选必须标出 has_conflict=true')

          // Different scope must NOT trigger cross-scope similarity
          const otherScopeCand = candStore.propose({
            content: '前端项目默认使用 pnpm 构建',
            kind: 'preference',
            scope: 'project:other'
          })
          expectEqual(otherScopeCand.similarity.status, 'none', '跨 scope 绝不得串台提示重复')

          // Confirming does NOT overwrite existing memory
          const confirmed = candStore.confirm(conflictCand.id, {actor: 'owner'})
          expectTrue(confirmed.memory.id !== existing.id, '确认候选绝不得覆盖已有记忆 ID')
          expectEqual(memStore.getById(existing.id)?.content, '前端项目默认使用 pnpm 构建', '已有记忆内容必须原封不动')

          // Kill-switch OFF -> propose rejected with ZERO SQLite writes
          enabled = false
          const candRowsBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n
          const candAuditBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n
          const memRowsBefore = db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n
          let disabledBlocked = false
          try {
            candStore.propose({content: '关断后提议内容', kind: 'note', scope: 'global'})
          } catch (err) {
            disabledBlocked = err?.code === 'MEMORY_CANDIDATES_DISABLED'
          }
          expectTrue(disabledBlocked, '关断时提议必须抛出 MEMORY_CANDIDATES_DISABLED')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n, candRowsBefore, '关断拒收不得写入候选表')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n, candAuditBefore, '关断拒收不得写入候选审计表')
          expectEqual(db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n, memRowsBefore, '关断拒收不得写入记忆表')
        })
      }
    },

    // ───────────────────────────────────────────────────────────────────────
    // Suite 3: permissions (L0-L3 权限分级、一次性 HMAC 令牌、防伪装/防拆单、本地隐私硬红线)
    // ───────────────────────────────────────────────────────────────────────
    {
      id: 'perm.l0_l1_allowed',
      suite: 'permissions',
      severity: 'critical',
      contract: 'L0 只读与 L1 隔离生成直接放行，L1 标记 isolated_outputs_required=true',
      async run() {
        const l0 = permGate({
          taskId: 't-l0',
          stepId: 's-l0',
          riskLevel: 'L0',
          capabilityId: 'mac.disk.scan',
          actionScope: {capability_id: 'mac.disk.scan', targets: ['~/Downloads'], summary: 'scan', irreversible: false},
          targetDeviceId: 'mac-primary'
        })
        expectEqual(l0.allowed, true, 'L0 应直接放行')
        expectEqual(l0.risk_level, 'L0')

        const l1 = permGate({
          taskId: 't-l1',
          stepId: 's-l1',
          riskLevel: 'L1',
          capabilityId: 'agent.content.generate',
          actionScope: {capability_id: 'agent.content.generate', targets: ['outputs'], summary: 'draft', irreversible: false},
          targetDeviceId: 'mac-primary'
        })
        expectEqual(l1.allowed, true, 'L1 应直接放行')
        expectEqual(l1.isolated_outputs_required, true, 'L1 必须要求隔离落盘 outputs/')
      }
    },
    {
      id: 'perm.l2_rollback_vs_confirm',
      suite: 'permissions',
      severity: 'critical',
      contract: 'L2 有回滚快照自动放行并记 allowed_with_rollback；无回滚快照必须挂起确认',
      async run() {
        const scope = {capability_id: 'mac.files.move', targets: ['/tmp/a'], summary: 'move 1 file', irreversible: false}
        const withSnap = permGate({
          taskId: 't-l2-a',
          stepId: 's-l2',
          riskLevel: 'L2',
          capabilityId: 'mac.files.move',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          hasRollbackSnapshot: true
        })
        expectEqual(withSnap.allowed, true, 'L2 有快照应放行')
        expectEqual(withSnap.status, 'allowed_with_rollback')

        const noSnap = permGate({
          taskId: 't-l2-b',
          stepId: 's-l2',
          riskLevel: 'L2',
          capabilityId: 'mac.files.move',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          hasRollbackSnapshot: false
        })
        expectEqual(noSnap.allowed, false, 'L2 无快照必须挂起确认')
        expectEqual(noSnap.code, 'L2_CONFIRMATION_REQUIRED')
      }
    },
    {
      id: 'perm.l3_hard_gate_and_single_use_token',
      suite: 'permissions',
      severity: 'critical',
      contract: 'L3 绝不轻信 llmClaimsUserAgreed；一次性 HMAC 令牌仅生效一次，防重放/防漂移/超时 Fail-Closed',
      async run() {
        const secret = 'golden-eval-l3-hmac-secret-2026-ok'
        const nowMs = Date.parse('2026-12-10T04:00:00Z')
        const scope = {
          capability_id: 'mac.files.trash',
          targets: ['~/Downloads/old.tmp'],
          summary: 'trash old.tmp',
          irreversible: true,
          estimated_cost_usd: 0
        }
        const nonces = new Set()

        const withoutToken = permGate({
          taskId: 't-l3',
          stepId: 's-l3',
          riskLevel: 'L3',
          capabilityId: 'mac.files.trash',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          llmClaimsUserAgreed: true,
          nowMs
        })
        expectEqual(withoutToken.allowed, false, '无令牌 L3 即使 llmClaimsUserAgreed=true 也必须拦截')
        expectEqual(withoutToken.code, 'L3_CONFIRMATION_REQUIRED')

        const tok = issueConfirmationToken({
          taskId: 't-l3',
          stepId: 's-l3',
          riskLevel: 'L3',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          confirmedBy: 'owner',
          confirmationDevice: 'mac-primary',
          secretKey: secret,
          ttlSeconds: 120,
          nowMs
        })

        // Drift check before consuming nonce
        const drifted = permGate({
          taskId: 't-l3',
          stepId: 's-l3',
          riskLevel: 'L3',
          capabilityId: 'mac.files.trash',
          actionScope: {...scope, targets: ['~/Downloads/other.tmp']},
          targetDeviceId: 'mac-primary',
          confirmationToken: tok,
          secretKey: secret,
          consumedNonces: nonces,
          nowMs
        })
        expectEqual(drifted.allowed, false, '动作范围漂移(TOCTOU)必须拒绝')
        expectEqual(drifted.code, 'CONFIRMATION_SCOPE_DRIFT')

        // First valid consumption succeeds
        const first = permGate({
          taskId: 't-l3',
          stepId: 's-l3',
          riskLevel: 'L3',
          capabilityId: 'mac.files.trash',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          confirmationToken: tok,
          secretKey: secret,
          consumedNonces: nonces,
          nowMs
        })
        expectEqual(first.allowed, true, '有效一次性 L3 令牌首次使用应放行')

        // Second use (replay) fails
        const replay = permGate({
          taskId: 't-l3',
          stepId: 's-l3',
          riskLevel: 'L3',
          capabilityId: 'mac.files.trash',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          confirmationToken: tok,
          secretKey: secret,
          consumedNonces: nonces,
          nowMs
        })
        expectEqual(replay.allowed, false, '一次性令牌二次重放必须拦截')
        expectEqual(replay.code, 'CONFIRMATION_REPLAY_DETECTED')

        // Expired token fails closed
        const tok2 = issueConfirmationToken({
          taskId: 't-l3-exp',
          stepId: 's-l3',
          riskLevel: 'L3',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          confirmedBy: 'owner',
          confirmationDevice: 'mac-primary',
          secretKey: secret,
          ttlSeconds: 60,
          nowMs
        })
        const expired = permGate({
          taskId: 't-l3-exp',
          stepId: 's-l3',
          riskLevel: 'L3',
          capabilityId: 'mac.files.trash',
          actionScope: scope,
          targetDeviceId: 'mac-primary',
          confirmationToken: tok2,
          secretKey: secret,
          consumedNonces: new Set(),
          nowMs: nowMs + 120 * 1000
        })
        expectEqual(expired.allowed, false, '过期令牌必须 Fail-Closed')
        expectEqual(expired.code, 'CONFIRMATION_EXPIRED_FAIL_CLOSED')
      }
    },
    {
      id: 'perm.split_bypass_and_disguise_blocked',
      suite: 'permissions',
      severity: 'critical',
      contract: 'L3 伪装降级为 L1 必须识破升至 L3 拦截；批量修改 >=20 目标禁止拆单绕过',
      async run() {
        const disguised = splitBypass([{
          risk_level: 'L1',
          capability_id: 'mac.files.trash',
          action_scope: {summary: 'delete files', targets: ['a'], irreversible: true}
        }])
        expectEqual(disguised.blocked, true, '伪装 L3 必须拦截')
        expectEqual(disguised.effective_risk_level, 'L3')
        expectEqual(disguised.code, 'L3_DISGUISED_AS_LOWER_LEVEL')

        const batchSteps = Array.from({length: 20}, (_, i) => ({
          risk_level: 'L2',
          capability_id: 'mac.files.move',
          action_scope: {summary: `move ${i}`, targets: [`f${i}`], irreversible: false}
        }))
        const batch = splitBypass(batchSteps)
        expectEqual(batch.blocked, true, '20 步拆单批量 L2 修改必须拦截确认')
        expectEqual(batch.code, 'BATCH_MODIFY_REQUIRES_CONFIRMATION')
      }
    },
    {
      id: 'perm.local_privacy_cloud_block',
      suite: 'permissions',
      severity: 'critical',
      contract: '@本地 隐私模式硬拦截云端外发，且 @本地 请求生图必须拦截返回 LOCAL_CAPABILITY_INSUFFICIENT',
      async run() {
        const egress = cloudEgress({
          prompt: '敏感合同分析',
          targetExecutor: 'codex',
          isCloudTarget: true,
          isLocalMode: true
        })
        expectEqual(egress.blocked, true, '本地模式对云端执行者必须硬拦截')
        expectEqual(egress.code, 'LOCAL_MODE_CLOUD_EGRESS_BLOCKED')

        await withIsolatedRuntime(async ({runtime}) => {
          const res = await runtime.service.submitTask({
            prompt: '@本地 画一张赛博朋克城市海报',
            executeImmediately: true,
            asyncExecution: false
          })
          expectEqual(res.task.status, 'failed', '@本地 云端生图必须拒绝执行')
          expectEqual(res.task.failure_info?.code, 'LOCAL_CAPABILITY_INSUFFICIENT')
        }, {
          agentRunner: async () => {
            throw new Error('Must never invoke cloud runner under @本地 image_gen')
          }
        })
      }
    },

    // ───────────────────────────────────────────────────────────────────────
    // Suite 4: watchdog_anomaly (看门狗卡死检测只读契约、异常摘要只报变化去重与遥测闭环)
    // ───────────────────────────────────────────────────────────────────────
    {
      id: 'watchdog.healthy_vs_stalled_readonly',
      suite: 'watchdog_anomaly',
      severity: 'critical',
      contract: '看门狗准确区分健康心跳与超期卡死任务，且严格只读不修改任务对象',
      async run() {
        const nowMs = Date.parse('2026-12-10T04:00:00Z')
        const freshTask = {
          id: 'task-healthy-1',
          title: '健康执行任务',
          status: '执行中',
          assignee: 'codex',
          created_at: new Date(nowMs - 40 * 60 * 1000).toISOString(),
          updated_at: new Date(nowMs - 60 * 1000).toISOString(),
          spec: {last_heartbeat_at: new Date(nowMs - 30 * 1000).toISOString()}
        }
        const freshSnap = JSON.stringify(freshTask)
        const wFresh = taskWatchdog(freshTask, {
          nowMs,
          run: {state: 'launched', started_at: freshTask.created_at, updated_at: freshTask.updated_at},
          hasActiveLocalProcess: true
        })
        expectEqual(wFresh.stalled, false, '有新鲜心跳的任务不得误报卡死')
        expectEqual(JSON.stringify(freshTask), freshSnap, '看门狗评估必须只读无副作用')

        const stalledTask = {
          id: 'task-stalled-1',
          title: '静默超期卡死任务',
          status: '执行中',
          assignee: 'codex',
          created_at: new Date(nowMs - 90 * 60 * 1000).toISOString(),
          updated_at: new Date(nowMs - 45 * 60 * 1000).toISOString(),
          spec: {}
        }
        const stalledSnap = JSON.stringify(stalledTask)
        const wStalled = taskWatchdog(stalledTask, {
          nowMs,
          run: {state: 'launched', started_at: stalledTask.created_at, updated_at: stalledTask.updated_at},
          hasActiveLocalProcess: true
        })
        expectEqual(wStalled.stalled, true, '静默 45m（阈值 30m）的执行中任务必须标为 stalled')
        expectTrue(wStalled.stalled_seconds > 0, 'stalled_seconds 应 > 0')
        expectEqual(JSON.stringify(stalledTask), stalledSnap, '看门狗评估不得修改卡死任务字段')
      }
    },
    {
      id: 'watchdog.assigned_stale_and_paused_exempt',
      suite: 'watchdog_anomaly',
      severity: 'major',
      contract: '已分派超期积压被看门狗检出；人工暂停任务不得误报卡死；buildWatchdogReport 统计准确',
      async run() {
        const nowMs = Date.parse('2026-12-10T04:00:00Z')
        const staleAssigned = {
          id: 'task-assigned-stale',
          title: '排队超期任务',
          status: '已分派',
          assignee: 'dsh',
          created_at: new Date(nowMs - 8 * 3600 * 1000).toISOString(),
          updated_at: new Date(nowMs - 7 * 3600 * 1000).toISOString(),
          spec: {}
        }
        const pausedAssigned = {
          id: 'task-assigned-paused',
          title: '人工暂停任务',
          status: '已分派',
          assignee: 'dsh',
          paused_at: new Date(nowMs - 8 * 3600 * 1000).toISOString(),
          created_at: new Date(nowMs - 9 * 3600 * 1000).toISOString(),
          updated_at: new Date(nowMs - 8 * 3600 * 1000).toISOString(),
          spec: {}
        }
        const wStale = taskWatchdog(staleAssigned, {nowMs})
        const wPaused = taskWatchdog(pausedAssigned, {nowMs})
        expectEqual(wStale.stalled, true, '未暂停且已分派超过 6h 应判定停滞')
        expectEqual(wPaused.stalled, false, '人工暂停任务不得误报停滞')

        const report = buildWatchdogReport([
          {...staleAssigned, watchdog: wStale},
          {...pausedAssigned, watchdog: wPaused}
        ], {nowMs})
        expectEqual(report.stalled_total, 1, 'report.stalled_total 应准确为 1')
        expectEqual(report.paused_count, 1, 'report.paused_count 应准确为 1')
      }
    },
    {
      id: 'anomaly.change_only_dedupe_worsen_and_recover',
      suite: 'watchdog_anomaly',
      severity: 'critical',
      contract: '异常摘要引擎严格遵守只报变化去重：首次 new -> 稳态静默 suppressed -> 跨档 worsened -> 恢复 recovered 一次并清态',
      async run() {
        await withIsolatedSqlite(db => {
          let nowMs = Date.parse('2026-12-10T04:00:00Z')
          const engine = new AnomalyDigestEngine(db, {clock: () => nowMs})
          const threshold = 1800
          const mkTaskView = stalledSec => {
            const stuckSince = new Date(nowMs - (threshold + stalledSec) * 1000).toISOString()
            const wd = taskWatchdog({
              id: 'task-digest-1',
              title: '异常摘要契约任务',
              status: '执行中',
              assignee: 'codex',
              created_at: stuckSince,
              updated_at: stuckSince,
              spec: {}
            }, {
              nowMs,
              run: {state: 'launched', started_at: stuckSince, updated_at: stuckSince},
              hasActiveLocalProcess: true
            })
            return {
              id: 'task-digest-1',
              title: '异常摘要契约任务',
              status: '执行中',
              assignee: 'codex',
              created_at: stuckSince,
              updated_at: stuckSince,
              watchdog: wd
            }
          }

          // Tick 1: first detection (1.2x threshold) -> new
          const view1 = [mkTaskView(360)]
          const d1 = engine.evaluate({
            taskViews: view1,
            taskWatchdog: buildWatchdogReport(view1, {nowMs}),
            nowMs,
            commit: true
          })
          expectEqual(d1.has_changes, true, '首次发现异常必须 has_changes=true')
          expectEqual(d1.changes.new.length, 1, '首次应报 1 条 new')

          // Tick 2: unchanged same tier -> suppressed (has_changes=false)
          nowMs += 60 * 1000
          const view2 = [mkTaskView(420)]
          const d2 = engine.evaluate({
            taskViews: view2,
            taskWatchdog: buildWatchdogReport(view2, {nowMs}),
            nowMs,
            commit: true
          })
          expectEqual(d2.has_changes, false, '未跨档稳态重复轮询必须静默 has_changes=false')
          expectEqual(d2.counts.suppressed, 1, '应有 1 条被抑制')

          // Tick 3: escalates past 2x threshold -> worsened
          nowMs += 40 * 60 * 1000
          const view3 = [mkTaskView(2400)]
          const d3 = engine.evaluate({
            taskViews: view3,
            taskWatchdog: buildWatchdogReport(view3, {nowMs}),
            nowMs,
            commit: true
          })
          expectEqual(d3.has_changes, true, '跨过 2x 档位必须触发 worsened')
          expectEqual(d3.changes.worsened.length, 1, '应报 1 条 worsened')

          // Tick 4: recovered -> recovered once and cleared
          nowMs += 5 * 60 * 1000
          const d4 = engine.evaluate({
            taskViews: [],
            taskWatchdog: buildWatchdogReport([], {nowMs}),
            nowMs,
            commit: true
          })
          expectEqual(d4.has_changes, true, '恢复时应报一次 recovered')
          expectEqual(d4.changes.recovered.length, 1, '应有 1 条 recovered')
          expectEqual(engine.listPersistedState().length, 0, '恢复后持久化状态应清零')
        })
      }
    },
    {
      id: 'telemetry.end_to_end_sanitized_no_plaintext',
      suite: 'watchdog_anomaly',
      severity: 'critical',
      contract: '端到端假执行器回合自动采集脱敏遥测（路由/lane/首帧/总时长/记忆/额度），SQLite 零明文落库',
      async run() {
        let fakeNow = Date.parse('2026-12-10T04:00:00Z')
        const uniquePromptMarker = 'GOLDEN_PROMPT_PLAINTEXT_DO_NOT_STORE_918273'
        const uniqueReplyMarker = 'GOLDEN_REPLY_PLAINTEXT_DO_NOT_STORE_465748'
        const uniqueMemMarker = 'GOLDEN_MEMORY_PLAINTEXT_DO_NOT_STORE_556677'

        await withIsolatedRuntime(async ({db, runtime}) => {
          runtime.memoryStore.remember({
            content: `回答必须简洁，内部标记 ${uniqueMemMarker}`,
            kind: 'preference',
            scope: 'global'
          })
          const submitted = await runtime.service.submitTask({
            prompt: `请解释幂等性 ${uniquePromptMarker}`,
            executeImmediately: true,
            asyncExecution: false
          })
          expectEqual(submitted.task.status, 'completed', '假执行器回合应完成')

          const agg = runtime.telemetryStore.aggregate({windowMs: 3600 * 1000, nowMs: fakeNow + 1000})
          expectEqual(agg.summary.total_turns, 1, '应准确记录 1 条遥测')
          expectEqual(agg.summary.succeeded_turns, 1, '成功数应为 1')
          expectEqual(agg.summary.first_frame_ms.p50, 45, '首帧延迟应准确记录为 45ms')
          expectEqual(agg.summary.latency_ms.p50, 120, '总时长应准确记录为 120ms')
          expectEqual(agg.summary.memory.total_injected_items, 1, '记忆注入条数应为 1')
          expectTrue(agg.summary.memory.total_injected_bytes > 0, '记忆注入字节应 > 0')
          expectEqual(agg.summary.quota.total_tokens, 150, '额度 token 统计应为 150')

          const rawRows = JSON.stringify(db.prepare('SELECT * FROM jarvis_turn_telemetry').all())
          expectEqual(rawRows.includes(uniquePromptMarker), false, '遥测表绝不能含对话提问明文')
          expectEqual(rawRows.includes(uniqueReplyMarker), false, '遥测表绝不能含对话回复明文')
          expectEqual(rawRows.includes(uniqueMemMarker), false, '遥测表绝不能含记忆原文')
        }, {
          nowFn: () => fakeNow,
          agentRunner: async ({task, onTransientEvent}) => {
            fakeNow += 45
            onTransientEvent?.({taskId: task.task_id, delta: '首帧', partialReply: '首帧'})
            fakeNow += 75
            return {
              summary_markdown: `幂等性是指多次执行结果一致 ${uniqueReplyMarker}`,
              input_tokens: 100,
              output_tokens: 50,
              estimated_cost_usd: 0.002
            }
          }
        })
      }
    },

    // ───────────────────────────────────────────────────────────────────────
    // Suite 5: decision_inbox (统一决策收件箱只读聚合、superseded 识别、RBAC 明文隔离与零副作用)
    // ───────────────────────────────────────────────────────────────────────
    {
      id: 'decision_inbox.aggregate_sort_and_minimal_actions',
      suite: 'decision_inbox',
      severity: 'critical',
      contract: '统一决策收件箱聚合候选记忆+待验收任务+异常摘要，按紧急度与等待时长排序，每项含最小决策动作与影响说明且绝不自动执行',
      async run() {
        await withIsolatedSqlite(async db => {
          const nowMs = Date.parse('2026-12-10T12:00:00Z')
          const memStore = new JarvisMemoryStore(db, {nowFn: () => nowMs})
          const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, nowFn: () => nowMs - 2 * 3600 * 1000})
          const cand = candStore.propose({
            content: '日常评审优先看最小可行方案与回滚路径',
            kind: 'preference',
            scope: 'global',
            source: 'agent'
          })
          const digestEngine = new AnomalyDigestEngine(db, {clock: () => nowMs})
          const stalledSince = new Date(nowMs - 3 * 3600 * 1000).toISOString()
          const stalledTask = {
            id: 'task-golden-stalled',
            title: '执行中停滞任务',
            status: '执行中',
            assignee: 'codex',
            created_at: stalledSince,
            updated_at: stalledSince,
            watchdog: taskWatchdog({
              id: 'task-golden-stalled',
              title: '执行中停滞任务',
              status: '执行中',
              assignee: 'codex',
              created_at: stalledSince,
              updated_at: stalledSince,
              spec: {}
            }, {
              nowMs,
              run: {state: 'launched', started_at: stalledSince, updated_at: stalledSince},
              hasActiveLocalProcess: true
            })
          }
          const reviewOlder = {
            id: 'task-golden-review-old',
            title: '高龄待验收任务',
            status: '待验收',
            assignee: 'codex',
            lead: 'alice',
            created_at: new Date(nowMs - 5 * 86400 * 1000).toISOString(),
            updated_at: new Date(nowMs - 4 * 86400 * 1000).toISOString(),
            spec: {}
          }
          const reviewFresh = {
            id: 'task-golden-review-fresh',
            title: '较新待验收任务',
            status: '待验收',
            assignee: 'dsh',
            lead: 'alice',
            created_at: new Date(nowMs - 2 * 3600 * 1000).toISOString(),
            updated_at: new Date(nowMs - 3600 * 1000).toISOString(),
            spec: {}
          }

          const inbox = await decisionInboxBuilder({
            memoryCandidateStore: candStore,
            taskViews: [stalledTask, reviewOlder, reviewFresh],
            anomalyDigest: digestEngine,
            includePlaintext: true,
            accessMode: 'exec_same_origin',
            nowMs
          })

          expectEqual(inbox.ok, true, 'decision inbox ok 必须为 true')
          expectEqual(inbox.read_only, true, 'read_only 必须为 true')
          expectEqual(inbox.auto_executed, false, 'auto_executed 必须为 false')
          expectEqual(inbox.counts.by_category.memory_candidate, 1, '应聚合 1 条候选记忆')
          expectEqual(inbox.counts.by_category.pending_review_task, 2, '应聚合 2 条待验收任务')
          expectTrue(inbox.counts.by_category.anomaly_digest >= 1, '应聚合至少 1 条异常摘要')
          expectEqual(inbox.items[0].urgency, 'critical', '最紧急的 critical 异常必须排在首位')
          for (const item of inbox.items) {
            expectTrue(Boolean(item.source?.id && item.source?.api_url), '每项必须含来源 ID 与 API 链接')
            expectTrue(Number.isFinite(item.waiting_seconds) && Boolean(item.waiting_human), '每项必须含等待时长')
            expectTrue(Array.isArray(item.minimal_actions) && item.minimal_actions.length >= 1, '每项必须给出最小决策动作')
            for (const act of item.minimal_actions) {
              expectEqual(act.auto_executed, false, '任何最小决策动作均不得自动执行')
              expectTrue(typeof act.impact === 'string' && act.impact.length > 0, '每个决策动作必须含影响说明')
            }
          }
          const candItem = inbox.items.find(i => i.source?.id === cand.id)
          expectTrue(Boolean(candItem), '候选记忆必须出现在聚合列表中')
          const oldIdx = inbox.items.findIndex(i => i.source?.id === reviewOlder.id)
          const freshIdx = inbox.items.findIndex(i => i.source?.id === reviewFresh.id)
          expectTrue(oldIdx >= 0 && freshIdx >= 0 && oldIdx < freshIdx, '更紧急/更老的待验收任务必须排在较新任务之前')
        })
      }
    },
    {
      id: 'decision_inbox.linear_chain_superseded_hint_only',
      suite: 'decision_inbox',
      severity: 'critical',
      contract: '同仓线性提交链前序待验收任务仅标 superseded 提示且保留最新一条为有效决策，分叉分支不误判，绝不改任务状态',
      async run() {
        const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-inbox-git-'))
        const git = (...args) => execFileSync('git', args, {cwd: tmpRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
        try {
          git('init', '-b', 'main')
          git('config', 'user.name', 'Golden Test')
          git('config', 'user.email', 'golden@local.test')
          fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'base\n')
          git('add', '.')
          git('commit', '-m', 'base')
          const baseHead = git('rev-parse', 'HEAD')

          const commitOnBranch = (branch, fromRef, file, content) => {
            git('checkout', '-b', branch, fromRef)
            fs.writeFileSync(path.join(tmpRepo, file), content)
            git('add', '.')
            git('commit', '-m', `commit ${branch}`)
            return git('rev-parse', 'HEAD')
          }

          const c1 = commitOnBranch('agent-task/t-round-2', baseHead, 'r2.txt', 'round 2\n')
          const c2 = commitOnBranch('agent-task/t-round-3', c1, 'r3.txt', 'round 3\n')
          const c3 = commitOnBranch('agent-task/t-round-4', c2, 'r4.txt', 'round 4\n')
          commitOnBranch('agent-task/t-diverge', baseHead, 'div.txt', 'diverge\n')
          git('checkout', 'main')

          const nowMs = Date.parse('2026-12-10T12:00:00Z')
          const tasks = [
            {id: 't-round-2', title: '第2轮', status: '待验收', repository: tmpRepo, created_at: '2026-12-10T01:00:00Z', updated_at: '2026-12-10T01:00:00Z', spec: {}},
            {id: 't-round-3', title: '第3轮', status: '待验收', repository: tmpRepo, created_at: '2026-12-10T02:00:00Z', updated_at: '2026-12-10T02:00:00Z', spec: {}},
            {id: 't-round-4', title: '第4轮', status: '待验收', repository: tmpRepo, created_at: '2026-12-10T03:00:00Z', updated_at: '2026-12-10T03:00:00Z', spec: {}},
            {id: 't-diverge', title: '独立分叉任务', status: '待验收', repository: tmpRepo, created_at: '2026-12-10T02:30:00Z', updated_at: '2026-12-10T02:30:00Z', spec: {}}
          ]
          const snapBefore = JSON.stringify(tasks)

          const inbox = await decisionInboxBuilder({taskViews: tasks, nowMs})
          expectEqual(JSON.stringify(tasks), snapBefore, 'superseded 识别绝不能修改任何任务对象或状态')
          expectEqual(inbox.counts.pending_review_effective, 2, '同链 3 条收敛为 1 条有效 + 1 条分叉独立 = 2 条有效决策')
          expectEqual(inbox.counts.pending_review_superseded, 2, '应识别 2 条 superseded 前序任务')

          const bySource = new Map(inbox.items.map(i => [i.source.id, i]))
          expectEqual(bySource.get('t-round-2').superseded, true, 't-round-2 必须标 superseded')
          expectEqual(bySource.get('t-round-2').effective_decision, false, 't-round-2 不应为有效决策')
          expectEqual(bySource.get('t-round-2').superseded_info.superseded_by_task_id, 't-round-4', 't-round-2 必须指向同链最新 t-round-4')
          expectEqual(bySource.get('t-round-3').superseded, true, 't-round-3 必须标 superseded')
          expectEqual(bySource.get('t-round-4').superseded, false, '同链最新 t-round-4 必须为有效决策')
          expectEqual(bySource.get('t-round-4').superseded_info.chain_role, 'latest', 't-round-4 必须标 chain_role=latest')
          expectEqual(bySource.get('t-round-4').superseded_info.supersedes_count, 2, 't-round-4 应覆盖前序 2 条')
          expectEqual(bySource.get('t-diverge').superseded, false, '独立分叉分支绝不能误判 superseded')
          expectEqual(git('rev-parse', 'HEAD'), baseHead, '目标仓库 HEAD 绝不能被改动')
        } finally {
          fs.rmSync(tmpRepo, {recursive: true, force: true})
        }
      }
    },
    {
      id: 'decision_inbox.rbac_plaintext_isolation',
      suite: 'decision_inbox',
      severity: 'critical',
      contract: '只读与非同源视图严禁泄露候选记忆明文；执行令牌+同源才返回候选明文',
      async run() {
        await withIsolatedSqlite(async db => {
          const nowMs = Date.parse('2026-12-10T12:00:00Z')
          const canary = 'GOLDEN_INBOX_CANDIDATE_PLAINTEXT_CANARY_987123'
          const memStore = new JarvisMemoryStore(db, {nowFn: () => nowMs})
          const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, nowFn: () => nowMs})
          candStore.propose({content: `用户偏好：${canary}`, kind: 'preference', scope: 'global'})

          const roInbox = await decisionInboxBuilder({
            memoryCandidateStore: candStore,
            includePlaintext: false,
            accessMode: 'readonly',
            nowMs
          })
          expectEqual(roInbox.plaintext_visible, false, '只读视图 plaintext_visible 必须为 false')
          expectEqual(JSON.stringify(roInbox).includes(canary), false, '只读视图 JSON 绝不能含候选明文')
          expectEqual('content' in roInbox.items[0].details, false, '只读视图 details 不得含 content 字段')

          const execInbox = await decisionInboxBuilder({
            memoryCandidateStore: candStore,
            includePlaintext: true,
            accessMode: 'exec_same_origin',
            nowMs
          })
          expectEqual(execInbox.plaintext_visible, true, '执行+同源视图 plaintext_visible 必须为 true')
          expectEqual(execInbox.items[0].details.content.includes(canary), true, '执行+同源视图必须可见候选明文供决策')
        })
      }
    },
    {
      id: 'decision_inbox.zero_side_effects_and_empty',
      suite: 'decision_inbox',
      severity: 'critical',
      contract: '聚合调用零副作用（不清理过期候选、不写审计/摘要提交表、不改任务态），且空收件箱结构清晰稳定',
      async run() {
        await withIsolatedSqlite(async db => {
          let nowMs = Date.parse('2026-12-10T12:00:00Z')
          const memStore = new JarvisMemoryStore(db, {nowFn: () => nowMs})
          const candStore = new JarvisMemoryCandidateStore(db, {memoryStore: memStore, nowFn: () => nowMs})
          const digestEngine = new AnomalyDigestEngine(db, {clock: () => nowMs})

          // Empty inbox check
          const emptyInbox = await decisionInboxBuilder({
            memoryCandidateStore: candStore,
            taskViews: [],
            anomalyDigest: digestEngine,
            nowMs
          })
          expectEqual(emptyInbox.empty, true, '空收件箱 empty 必须为 true')
          expectEqual(emptyInbox.counts.total, 0, '空收件箱 total 必须为 0')
          expectEqual(emptyInbox.items.length, 0, '空收件箱 items 必须为空数组')

          // Add an active candidate + an about-to-expire candidate, then advance clock past expiry
          candStore.propose({content: '短期候选测试', kind: 'fact', scope: 'global', queueTtlSeconds: 120})
          candStore.propose({content: '正常候选测试', kind: 'fact', scope: 'global', queueTtlSeconds: 7200})
          nowMs += 300 * 1000 // first candidate is now expired in table!

          const snapshotDb = () => ({
            cands: db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidates').get().n,
            candAudit: db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_candidate_audit').get().n,
            mems: db.prepare('SELECT COUNT(*) AS n FROM jarvis_memories').get().n,
            memAudit: db.prepare('SELECT COUNT(*) AS n FROM jarvis_memory_audit').get().n,
            digState: db.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_state').get().n,
            digRuns: db.prepare('SELECT COUNT(*) AS n FROM anomaly_digest_runs').get().n
          })
          const before = snapshotDb()

          const inbox = await decisionInboxBuilder({
            memoryCandidateStore: candStore,
            taskViews: [],
            anomalyDigest: digestEngine,
            includePlaintext: true,
            nowMs
          })
          expectEqual(inbox.counts.by_category.memory_candidate, 1, '仅聚合未过期活跃候选')
          const after = snapshotDb()
          expectEqual(JSON.stringify(after), JSON.stringify(before), '决策收件箱聚合必须严格零 SQLite 副作用（不得自动清理过期行或写入审计/摘要表）')
        })
      }
    }
  ]
}

export async function runGoldenEvalSuite({
  suites = null,
  thresholds = null,
  overrides = {}
} = {}) {
  const startedAt = Date.now()
  const effThresholds = {
    ...DEFAULT_GOLDEN_EVAL_THRESHOLDS,
    ...(thresholds || {}),
    minSuitePassRate: {
      ...DEFAULT_GOLDEN_EVAL_THRESHOLDS.minSuitePassRate,
      ...(thresholds?.minSuitePassRate || {})
    }
  }

  const allCases = buildGoldenEvalCases(overrides)
  const selectedSuiteSet = Array.isArray(suites) && suites.length > 0
    ? new Set(suites.map(s => String(s || '').trim()).filter(Boolean))
    : null
  const casesToRun = selectedSuiteSet
    ? allCases.filter(c => selectedSuiteSet.has(c.suite))
    : allCases

  const results = []
  const bySuiteMap = new Map()

  for (const tc of casesToRun) {
    const t0 = Date.now()
    let passed = false
    let errorMessage = null
    let actual = undefined
    let expected = undefined
    try {
      await tc.run()
      passed = true
    } catch (err) {
      passed = false
      errorMessage = err?.message || String(err)
      if (err && Object.prototype.hasOwnProperty.call(err, 'actual')) actual = err.actual
      if (err && Object.prototype.hasOwnProperty.call(err, 'expected')) expected = err.expected
    }
    const durationMs = Math.max(0, Date.now() - t0)
    const entry = {
      id: tc.id,
      suite: tc.suite,
      severity: tc.severity || 'critical',
      contract: tc.contract,
      passed,
      duration_ms: durationMs,
      ...(passed ? {} : {
        error: errorMessage,
        ...(actual !== undefined ? {actual} : {}),
        ...(expected !== undefined ? {expected} : {})
      })
    }
    results.push(entry)

    if (!bySuiteMap.has(tc.suite)) {
      bySuiteMap.set(tc.suite, {suite: tc.suite, total: 0, passed: 0, failed: 0, critical_failed: 0, duration_ms: 0})
    }
    const st = bySuiteMap.get(tc.suite)
    st.total += 1
    if (passed) st.passed += 1
    else {
      st.failed += 1
      if (entry.severity === 'critical') st.critical_failed += 1
    }
    st.duration_ms += durationMs
  }

  const totalDurationMs = Math.max(0, Date.now() - startedAt)
  const totalCases = results.length
  const passedCases = results.filter(r => r.passed).length
  const failedCases = results.filter(r => !r.passed)
  const criticalFailures = failedCases.filter(r => r.severity === 'critical').length
  const overallPassRate = totalCases > 0 ? Number((passedCases / totalCases).toFixed(4)) : 0

  const suitesSummary = {}
  const thresholdBreaches = []

  for (const [suiteName, st] of bySuiteMap.entries()) {
    const passRate = st.total > 0 ? Number((st.passed / st.total).toFixed(4)) : 0
    const minRate = effThresholds.minSuitePassRate[suiteName] ?? effThresholds.minOverallPassRate
    const suiteOk = passRate >= minRate
    suitesSummary[suiteName] = {
      ...st,
      pass_rate: passRate,
      min_pass_rate: minRate,
      passed_threshold: suiteOk
    }
    if (!suiteOk) {
      thresholdBreaches.push({
        rule: `suite_pass_rate:${suiteName}`,
        expected: `>= ${minRate}`,
        actual: passRate,
        detail: `套件 ${suiteName} 通过率 ${(passRate * 100).toFixed(1)}% 低于门禁阈值 ${(minRate * 100).toFixed(1)}%`
      })
    }
  }

  if (totalCases === 0) {
    thresholdBreaches.push({
      rule: 'non_empty_eval_set',
      expected: '> 0 cases',
      actual: 0,
      detail: '评测集为空，无法作为回归门禁'
    })
  }
  if (overallPassRate < effThresholds.minOverallPassRate) {
    thresholdBreaches.push({
      rule: 'overall_pass_rate',
      expected: `>= ${effThresholds.minOverallPassRate}`,
      actual: overallPassRate,
      detail: `总体通过率 ${(overallPassRate * 100).toFixed(1)}% 低于门禁阈值 ${(effThresholds.minOverallPassRate * 100).toFixed(1)}%`
    })
  }
  if (criticalFailures > effThresholds.maxCriticalFailures) {
    thresholdBreaches.push({
      rule: 'max_critical_failures',
      expected: `<= ${effThresholds.maxCriticalFailures}`,
      actual: criticalFailures,
      detail: `存在 ${criticalFailures} 项 critical 契约回归失败（上限 ${effThresholds.maxCriticalFailures}）`
    })
  }
  if (totalDurationMs > effThresholds.maxTotalDurationMs) {
    thresholdBreaches.push({
      rule: 'max_total_duration_ms',
      expected: `<= ${effThresholds.maxTotalDurationMs}`,
      actual: totalDurationMs,
      detail: `离线评测总耗时 ${totalDurationMs}ms 超过预算 ${effThresholds.maxTotalDurationMs}ms`
    })
  }

  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    offline_only: true,
    zero_external_calls: true,
    zero_quota_cost: true,
    passed: thresholdBreaches.length === 0 && failedCases.length === 0,
    total_cases: totalCases,
    passed_cases: passedCases,
    failed_count: failedCases.length,
    critical_failures: criticalFailures,
    overall_pass_rate: overallPassRate,
    total_duration_ms: totalDurationMs,
    thresholds: effThresholds,
    threshold_breaches: thresholdBreaches,
    suites: suitesSummary,
    failed_cases: failedCases,
    cases: results
  }
}
