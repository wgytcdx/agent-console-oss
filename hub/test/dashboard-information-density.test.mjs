import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import {fileURLToPath} from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')
const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
const css = fs.readFileSync(path.join(dashDir, 'dashboard.css'), 'utf8')
const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')

function loadQueueAndFilterHelpers() {
  const start = js.indexOf('const taskFilterDefs=[')
  const end = js.indexOf('function usageSummaryText(')
  assert.ok(start > 0 && end > start, 'dashboard.js should contain queue & filter helpers')
  const snippet = js.slice(start, end)
  const ctx = vm.createContext({
    taskQueueMode: 'active',
    taskProjFilter: '',
    taskSearch: ''
  })
  vm.runInContext(snippet, ctx)
  return ctx
}

test('看板信息密度 Batch B：活单队列判定、子任务向上冒泡、紧急度排序与 5 个子筛选全状态覆盖', () => {
  const ctx = loadQueueAndFilterHelpers()
  const tasks = [
    {id: 't-unassigned', title: '待拆解任务', status: '待拆解', waiting_on: '待分派', updated_at: '2026-12-02T10:00:00Z'},
    {id: 't-breaker', title: '熔断任务', status: '已分派', waiting_on: '执行器熔断', updated_at: '2026-12-02T10:01:00Z'},
    {id: 't-not-ready', title: '未就绪任务', status: '已分派', waiting_on: '未就绪', updated_at: '2026-12-02T10:02:00Z'},
    {id: 't-assigned-confirm', title: '已分派待确认', status: '已分派', waiting_on: '待人工确认', updated_at: '2026-12-02T10:03:00Z'},
    {id: 't-rel-fail', title: '已通过发布失败', status: '已通过', waiting_on: '已通过', spec: {release: {state: 'failed'}}, updated_at: '2026-12-02T10:04:00Z'},
    {id: 't-rel-run', title: '已通过发布中', status: '已通过', waiting_on: '已通过', spec: {release: {state: 'running'}}, updated_at: '2026-12-02T10:05:00Z'},
    {id: 't-done', title: '历史归档完成单', status: '已通过', waiting_on: '已通过', spec: {release: {state: 'succeeded'}}, updated_at: '2026-12-02T10:06:00Z'},
    {id: 't-rejected', title: '已打回历史单', status: '已打回', waiting_on: '已打回', updated_at: '2026-12-02T10:07:00Z'},
    {id: 't-parent-done', title: '已通过但有活单子任务的父单', status: '已通过', waiting_on: '已通过', updated_at: '2026-12-02T10:08:00Z'},
    {id: 't-child-active', title: '活单子任务', parent_id: 't-parent-done', status: '执行中', waiting_on: '执行中', updated_at: '2026-12-02T10:09:00Z'},
    {id: 't-gate', title: '待门禁任务', status: '已分派', waiting_on: '待门禁确认', updated_at: '2026-12-02T09:00:00Z'},
    {id: 't-review', title: '待验收任务', status: '待验收', waiting_on: '待人工确认', updated_at: '2026-12-02T09:30:00Z'},
    {id: 't-running', title: '执行中任务', status: '执行中', waiting_on: '执行中', updated_at: '2026-12-02T09:40:00Z'}
  ]
  const byId = new Map(tasks.map(t => [t.id, t]))
  const activeSet = ctx.buildActiveQueueSet(tasks, byId)

  // Active queue membership
  for (const id of ['t-unassigned', 't-breaker', 't-not-ready', 't-assigned-confirm', 't-rel-fail', 't-rel-run', 't-parent-done', 't-child-active', 't-gate', 't-review', 't-running']) {
    assert.equal(activeSet.has(id), true, `${id} 应进入默认活单队列`)
  }
  assert.equal(activeSet.has('t-done'), false, '普通已通过终态应归入历史归档')
  assert.equal(activeSet.has('t-rejected'), false, '无活单子任务的已打回终态应归入历史归档')

  // Urgency ranking: gate/fail/breaker (0) < review (1) < running/rel-run (2) < queued/unassigned (3)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-gate')), 0)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-rel-fail')), 0)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-breaker')), 0)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-review')), 1)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-running')), 2)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-rel-run')), 2)
  assert.equal(ctx.activeQueueUrgencyRank(byId.get('t-unassigned')), 3)

  // All 5 previously missing states covered cleanly by sub-filters (G2 semantic tiers: 等待系统→queued，需要你处理→action)
  assert.equal(ctx.matchesTaskFilter(byId.get('t-unassigned'), 'queued', byId), true, '待拆解归入等待中')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-not-ready'), 'queued', byId), true, '未就绪归入等待中')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-assigned-confirm'), 'action', byId), true, '已分派待人工确认归入需处理')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-gate'), 'action', byId), true, '待门禁确认归入需处理')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-review'), 'action', byId), true, '待验收归入需处理')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-gate'), 'queued', byId), false, '需要人拍板的单不再混入等待中')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-breaker'), 'anomaly', byId), true, '执行器熔断归入异常')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-rel-fail'), 'anomaly', byId), true, '已通过但发布失败归入异常')
  assert.equal(ctx.matchesTaskFilter(byId.get('t-rel-run'), 'running', byId), true, '已通过且发布中归入进行中')

  // G2 five-tier mapping (mirrored by Android Status.kt taskTier)
  const tierOf = id => ctx.taskTier(byId.get(id))
  assert.equal(tierOf('t-gate'), 'action')
  assert.equal(tierOf('t-review'), 'action')
  assert.equal(tierOf('t-assigned-confirm'), 'action')
  assert.equal(tierOf('t-breaker'), 'err')
  assert.equal(tierOf('t-rel-fail'), 'err')
  assert.equal(tierOf('t-rejected'), 'err')
  assert.equal(tierOf('t-running'), 'run')
  assert.equal(tierOf('t-rel-run'), 'run')
  assert.equal(tierOf('t-unassigned'), 'wait')
  assert.equal(tierOf('t-not-ready'), 'wait')
  assert.equal(tierOf('t-done'), 'done')
  assert.deepEqual([...vm.runInContext('TIER_ORDER', ctx)], ['action', 'err', 'run', 'wait', 'done'], '分组视图按决策优先级排列')

  // Strict latest-time descending order: newest updated/created task always ranks first regardless of status
  const ordered = [byId.get('t-gate'), byId.get('t-unassigned'), byId.get('t-running'), byId.get('t-done')]
    .sort((a, b) => ctx.compareTasksByLatestTimeDesc(a, b))
  assert.deepEqual(ordered.map(t => t.id), ['t-done', 't-unassigned', 't-running', 't-gate'], '工作台列表严格按最新时间倒序排列，最新置顶')
})

test('看板信息密度 Batch A/C/D：HTML/CSS/JS 结构契约与缺陷修复校验', () => {
  // A-⑤: True 3-line fade clamp strictly scoped to 任务说明 & 验收标准, never REPLY.md or logs
  assert.match(js, /wrapClampedMd\('任务说明',t\.description,\{lines:3\}\)/)
  assert.match(js, /wrapClampedMd\('验收标准',t\.acceptance_criteria,\{lines:t\.status==='待验收'\?3:2\}\)/)
  assert.match(js, /wrapCollapsibleMd\(`Markdown 预览 · \$\{artifactName\}`/)
  assert.match(css, /\.md-clamp-box\.is-clamped\{max-height:76px;overflow:hidden\}/)
  assert.match(css, /\.md-clamp-box\.is-clamped\.clamp-2\{max-height:50px\}/)
  assert.match(css, /\.md-clamp-box\.is-clamped::after\{[^}]*linear-gradient/)

  // A-⑥: Compact quarantine badge + readonly detail modal + compact #route
  assert.match(js, /setIconText\(qPill,`:alert: 避让 \$\{qCnt\}`\)/, 'v0.13.1: 避让计数使用 :alert: 线性图标标识')
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(js), false, 'v0.13.1: dashboard.js 源码不含装饰性彩色 emoji 字符')
  assert.match(js, /hideOk:true/)
  assert.match(css, /\.nav-tools #route\{[^}]*max-width:155px/)

  // A-④: 4-layer detail layout, alert zone, latest event bar, compact linear pipeline, collapsible collab DAG & addKpiCell fix
  assert.match(js, /detail-alert-zone/)
  assert.match(js, /detail-latest-event/)
  assert.match(js, /panel\.classList\.add\('is-compact-linear'\)/)
  assert.match(js, /collab-dag-summary-bar/)
  assert.match(js, /展开协作图 ▾/)
  assert.match(js, /const durValNodes=\[\s*make\('span',`\$\{fmtDuration\(t\.duration_seconds\)\}/)
  // Preserve every critical [data-keep] key
  for (const key of ['dag-scroll', 'pipe-track', 'gate-answer-note', 'assign', 'node', 'detail-model', 'reconcile-note', 'artifact-pre', 'diff-pre', 'exec-log', 'timeline']) {
    assert.ok(js.includes(`'${key}'`), `保留 [data-keep] 键：${key}`)
  }

  // B & C: 3-way queue switch, 2-row compact filter without .task-list-actions, 2-line task card + conditional row 3
  assert.match(html, /id="t-queue"/)
  assert.match(html, /data-queue="active"/)
  assert.match(html, /data-queue="archive"/)
  assert.match(html, /id="t-archive-hint"/)
  assert.doesNotMatch(html, /class="task-list-actions"/)
  assert.match(css, /\.task-node\{content-visibility:auto;contain-intrinsic-size:auto 60px\}/)
  assert.match(css, /\.task-node \.title\{[^}]*text-overflow:ellipsis;white-space:nowrap\}/)
  assert.match(js, /get\('nav-tasks-count'\)\.textContent=String\(tasksData\.filter\(t=>scopeOf\(t\)==='mine' && activeSet\.has\(t\.id\)\)\.length\)/)

  // D: taskChecks lamp strip + localStorage state persistence + keyboard ↑/↓ / j/k
  assert.match(js, /function renderTaskChecksStrip\(t\)/)
  assert.match(css, /\.detail-checks-strip\{/)
  assert.match(js, /dashboard-workbench-state-v1/)
  assert.match(js, /function saveWorkbenchState\(\)/)
  assert.match(js, /function loadWorkbenchState\(\)/)
  assert.match(js, /e\.key==='ArrowDown' \|\| e\.key==='j'/)
  assert.match(js, /e\.key==='ArrowUp' \|\| e\.key==='k'/)
})

test('看板去红降噪优化版二：三框合一运行诊断卡、顶栏胶囊收束、左栏按需展开与流水线去连坐误红', () => {
  // 1. 三框合一《运行收敛诊断卡》整合核验条、异常说明与最新事件，且异常正文回归清晰主文字色
  assert.match(js, /detail-unified-diag/)
  assert.match(js, /detail-callout-bar in-diag/)
  assert.match(css, /\.detail-unified-diag\{/)
  assert.match(css, /\.detail-callout-bar\.is-err\{[^}]*color:var\(--tx\)/)

  // 2. 顶栏附属环境与门禁属性收束至中性 .tag.s-calm，右上角消息角标去除常驻正红
  assert.match(css, /\.tag\.s-calm\{/)
  assert.match(js, /calmMetaParts\.join\(' · '\),'calm'/)
  assert.doesNotMatch(css, /\.notif-badge\{background:var\(--err\)/)

  // 3. 左栏仅当前选中任务展开第 3 行卡点摘要，且已通过但落仓/编译受阻单首行状态签诚实反映待办态
  assert.match(css, /\.task-node:not\(\.active\) \.card-blocker\{display:none\}/)
  assert.match(css, /\.task-node \.card-blocker\{[^}]*color:var\(--mu\)/)
  assert.match(js, /\/落仓\/\.test\(opTxt\) \? '待落仓' : \/编译\/\.test\(opTxt\) \? '编译待修'/)

  // 4. 流水线第 1 步在已派发过的中断/暂停/待门禁单上保持 done，不再连坐标红
  assert.match(js, /const hasDispatched=Boolean\(root\.interrupted \|\| root\.run_id/)

  // 5. 工作台筛选框顶部边框防遮挡、农场节点区底距与实时额度双表翻页
  assert.match(css, /\.wb-filter-box::before\{[^}]*top:-8px;height:7px;background:var\(--bg\);z-index:-1/)
  assert.match(css, /#nodes-status-section\{margin-bottom:var\(--sp-4\)\}/)
  assert.match(html, /id="node-usage-pager"/)
  assert.match(html, /id="runs-pager"/)
  assert.match(js, /function renderLedgerPager\(/)
  assert.match(js, /function renderRunsLedger\(\)/)
  assert.match(js, /function renderNodeUsagePage\(\)/)
  assert.match(css, /\.ledger-pager\{/)
  assert.match(js, /roots\.sort\(\(a,b\)=>compareTasksByLatestTimeDesc\(a,b,origIdx\)\)/)
})
