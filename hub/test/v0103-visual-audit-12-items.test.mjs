import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')
const androidUiDir = path.join(repoRoot, 'android', 'app', 'src', 'main', 'java', 'local', 'agentconsole')

test('v0.10.3：Mac 全屏首页 8 项视觉走查优化（M-01 ~ M-08）完整落地校验', () => {
  const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
  const css = fs.readFileSync(path.join(dashDir, 'dashboard.css'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')

  // M-01: Topbar normal full-online hides redundant #auth-badge & aligns right controls to 32px
  assert.match(js, /badge\.hidden=Boolean\(isExec && !down\)/, 'M-01: 正常全功能在线时隐藏左上角重复全功能徽章')
  assert.match(css, /\.avatar-trigger\{[^}]*height:32px;[^}]*border-radius:var\(--r-sm\)/, 'M-01: 头像触发器与右侧消息/新建按钮 32px 等高同构')

  // M-02: Main tabs single-row nowrap on desktop + Antigravity luminous gradient active pill + compact quarantine pill
  assert.match(css, /\.main-tabs\{[^}]*flex-wrap:nowrap/, 'M-02: 桌面全屏主导航默认单行不折行')
  assert.match(css, /\.nav-tab\[aria-selected=true\]\{background:var\(--sf3\);color:var\(--tx\);border-color:transparent;box-shadow:none\}/, 'M-02（v0.13.0 安静版）: 选中 Tab 统一为中性底色，无描边与发光')
  assert.doesNotMatch(css, /\[data-style=antigravity\] \.nav-tab\[aria-selected=true\]\{[^}]*linear-gradient/, 'M-02（v0.13.0 安静版）: 移除 Antigravity 选中 Tab 渐变微光')
  assert.match(css, /\.quarantine-pill\{[^}]*max-width:110px;overflow:hidden;text-overflow:ellipsis/, 'M-02: 今日避让极简计数徽标单行省略防撑断导航')

  // M-03: Left sidebar sticky compact filter box with top scroll mask
  assert.match(css, /\.wb-filter-box\{position:sticky;top:0;z-index:6/, 'M-03: 左侧筛选框吸顶常驻')
  assert.match(css, /\.wb-filter-box \.field\{height:30px/, 'M-03: 筛选框控件紧凑高度释放视口')

  // M-04: <= 5 stage pipeline fluid full-width fit without duplicate waiting status tag in pipe-head
  assert.match(js, /if\(!hasFork && stageCount<=5\)\s*\{\s*track\.classList\.add\('is-fit'\)/, 'M-04: <=5 步线性链路启用一屏自适应全显模式')
  assert.match(css, /\.pipe-track\.is-fit \.pipe-step\{flex:1 1 0;min-width:0/, 'M-04: 链路卡片弹性等分宽度防止第 5 步截断')

  // M-05: Detail header deduplicates status/waiting tags & turns repo/worktree into copyable path chips
  assert.match(js, /待验收 · 等待人工确认/, 'M-05: 合并待验收与待人工确认重复标签')
  assert.match(js, /path-chip-row/, 'M-05: 仓库目录与隔离分支渲染为单行可复制代码胶囊')
  assert.match(css, /\.path-chip\{/, 'M-05: 代码路径胶囊样式已定义')

  // M-06: Composer bar two-tier layout + inline agent icon omits overlapping Anti sub-badge
  assert.match(html, /class="composer-row-primary"/, 'M-06: 新建任务弹窗主选择器行')
  assert.match(html, /class="composer-row-drawers"/, 'M-06: 新建任务弹窗抽屉按钮独立成行')
  assert.match(js, /agentIconEl\(assignee,\{size:18,showAntiBadge:false\}\)/, 'M-06: 行内小图标隐藏重叠 Anti 角标')

  // M-07: Farm node pills & preflight box replace undefined --line / --surface-2 with --bd / --sf2
  assert.doesNotMatch(css, /var\(--line[,)]/, 'M-07: 已彻底清理未定义变量 --line')
  assert.doesNotMatch(css, /var\(--surface-2[,)]/, 'M-07: 已彻底清理未定义变量 --surface-2')
  assert.match(css, /\.node-agent-pill\{[^}]*border:1px solid var\(--bd\)/, 'M-07: 节点 Agent 槽位使用标准 --bd 边框')

  // M-08: Quota ledger tables right-align numeric columns & fit 100% width on desktop
  assert.match(html, /<th class="num">累计 Tokens<\/th>/, 'M-08: 节点用量表数值表头右对齐')
  assert.match(html, /<th class="num">Tokens<\/th>/, 'M-08: 最近运行表数值表头右对齐')
  assert.match(css, /th\.num,td\.num[^{]*\{text-align:right;font-variant-numeric:tabular-nums/, 'M-08: 数值列右对齐且启用等宽数字对齐')
  assert.match(css, /table\.quota-ledger-table\{min-width:0;width:100%\}/, 'M-08: 桌面全屏统计表免横向滚动')
})

test('v0.10.3：安卓常规竖屏 4 项视觉走查优化（A-01 ~ A-04）源码契约校验', () => {
  const componentsKt = fs.readFileSync(path.join(androidUiDir, 'Components.kt'), 'utf8')
  const pagesKt = fs.readFileSync(path.join(androidUiDir, 'Pages.kt'), 'utf8')
  const pipeKt = fs.readFileSync(path.join(androidUiDir, 'TaskPipelineStrip.kt'), 'utf8')

  // A-01: StatusTag uses theme token t.tagShape instead of hardcoded 6.dp
  assert.match(componentsKt, /val shape = t\.tagShape/, 'A-01: StatusTag 已接入主题圆角令牌 t.tagShape')

  // A-02: Task card blocker highlighted with left accent bar & compact card row1 without horizontalScroll slicing
  assert.match(pagesKt, /drawBehind\s*\{\s*drawRect\(barColor/, 'A-02: 任务卡片中断/阻塞摘要采用左侧警示竖条容器')
  assert.match(pagesKt, /compactCardTime/, 'A-02: 任务卡片首行紧凑时间保障标签区不截半字')

  // A-03: Detail 2x2 metric grid + single-line copyable abbreviated path row
  assert.match(pagesKt, /fun DetailMetricCell\(/, 'A-03: 任务详情启用 2x2 核心指标小卡')
  assert.match(pagesKt, /fun abbreviateDisplayPath\(/, 'A-03: 任务详情启用单行可复制缩写路径条')

  // A-04: <= 3 steps pipeline uses weight(1f) full-width portrait fit
  assert.match(pipeKt, /val compactFit = nodes\.size <= 3/, 'A-04: <=3 步链路启用竖屏一屏等比全显')
  assert.match(pipeKt, /if \(compactFit\) Modifier\.weight\(1f\)/, 'A-04: <=3 步链路胶囊按权重均分宽度')
})
