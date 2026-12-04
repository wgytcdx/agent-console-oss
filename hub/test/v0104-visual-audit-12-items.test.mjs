import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')
const androidUiDir = path.join(repoRoot, 'android', 'app', 'src', 'main', 'java', 'local', 'agentconsole')

test('v0.10.4：Mac 全屏 8 项视觉优化（M-01 ~ M-08）与并发会话 18 项改动无冲突融合校验', () => {
  const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
  const css = fs.readFileSync(path.join(dashDir, 'dashboard.css'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')

  // M-01: Left sidebar dynamically aligns pane height with detail card & uses 5-col equal filter grid
  assert.match(css, /\.wb-sidebar\{[^}]*max-height:var\(--wb-pane-h\)/, 'M-01: 左侧栏高度动态跟随视口与顶栏滚动位置避免双滚动条与底部错位')
  assert.match(css, /#t-filters\{display:grid;grid-template-columns:repeat\(5,minmax\(0,1fr\)\);gap:5px\}/, 'M-01: 5 枚状态胶囊桌面单行等分对齐')
  assert.match(js, /\['queued','等待中'/, 'M-01: 精简状态筛选标签为单行友好短词（v0.11.3 G2：待处理→等待中，与「需处理」区分）')
  assert.match(js, /\['action','需处理'/, 'v0.11.3 G2：新增「需处理」语义筛选')
  assert.match(js, /\['anomaly','异常'/, 'M-01: 精简异常筛选标签并保留悬浮提示')

  // M-02: Task card left-accent blocker callout & deduplicated inline Anti badge next to Claude(Anti)
  assert.match(css, /\.task-node \.card-blocker\{[^}]*border-left:3px solid var\(--ac\)/, 'M-02: 任务卡片卡点摘要升级为左侧语义色条高亮框')
  assert.match(js, /const hideDupAnti=\/\\\(Anti\\\)\/i\.test\(String\(resolvedLabel \|\| ''\)\)/, 'M-02: 行内文案已含 (Anti) 时自动隐藏图标重复 Anti 角标')

  // M-03 & M-04: Detail 4-column Bento KPI strip + left/right action bar without redundant Save button
  assert.match(css, /\.detail-kpi-grid\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/, 'M-03: 详情概览重构为 4 列等宽指标小卡')
  assert.match(css, /\.detail-callout-bar\{/, 'M-03: 详情卡点提示独立高亮条样式已定义')
  assert.match(js, /make\('div',null,'detail-action-bar'\)/, 'M-04: 详情指派与派发操作栏按左配置/右动作重构')
  assert.doesNotMatch(js, /make\('button','保存指派'/, 'M-04: 已移除自动保存下拉旁冗余的「保存指派」按钮')

  // M-05: Composer modal overflow-x guard, 3-col image bar, 3x2 arena grid & sticky submit row
  assert.match(css, /\.composer-card\{[^}]*overflow-x:hidden\}/, 'M-05: 新建任务弹窗消除水平溢出裁切')
  assert.match(html, /title="目标生图\/生视频模型与资产">目标模型<\/span>/, 'M-05: 生图抽屉采用精炼字段标签防挤压')
  assert.match(css, /\.arena-channel-list\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/, 'M-05: 多通道对比勾选升级为 3x2 网格')
  assert.match(css, /\.composer-submit-row\{position:sticky;bottom:0/, 'M-05: 弹窗底部提交栏吸底常驻')

  // M-06: Notification center 420px width + tone lamp + compact MM-DD HH:mm timestamp
  assert.match(css, /\.notif-panel\{[^}]*width:min\(420px,calc\(100vw - 24px\)\)/, 'M-06: 通知浮层放宽至 420px')
  assert.match(js, /function compactNotifTime\(ts\)/, 'M-06: 通知列表采用紧凑时间展示保障标题完整')

  // M-07 & M-08: Full-width 2-col nodes grid + 3-col node agents + #runs task title clean ellipsis
  assert.match(css, /#nodes-grid\{grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,480px\),1fr\)\)\}/, 'M-07: 执行节点双卡 50%/50% 铺满桌面宽屏')
  assert.match(css, /#nodes-grid \.node-agent-grid\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/, 'M-07: 节点内 Agent 状态呈 3 列规整网格')
  assert.match(css, /\.runs-ledger-table td:nth-child\(3\) \.agent-badge>span:last-child\{overflow:hidden;text-overflow:ellipsis/, 'M-08: 最近运行表任务标题超长显示标准省略号防半字硬切')

  // Concurrent session (c2c234f) regression guard: all 18-item Web additions remain intact
  assert.match(html, /class="connection-modes"/, '并发改动保留：登录连接模式说明列表')
  assert.match(html, /id="task-filter-empty"/, '并发改动保留：筛选无结果空状态引导区')
  assert.match(js, /function clearTaskFilters\(\)/, '并发改动保留：一键清除筛选逻辑')
  assert.match(js, /function quotaMeter\(pct,unknownLabel\)/, '并发改动保留：未知额度比例文字标识')
  assert.match(js, /function addLedgerDisclosure\(/, '并发改动保留：窄屏用量与运行账本折叠展开')
})

test('v0.10.4：安卓竖屏（vivo X300 Pro · Build 36）4 项视觉优化（A-01 ~ A-04）与版本号同步校验', () => {
  const nodesMjs = fs.readFileSync(path.join(repoRoot, 'hub', 'src', 'nodes.mjs'), 'utf8')
  const winCfg = fs.readFileSync(path.join(repoRoot, 'win-worker', 'src', 'config.mjs'), 'utf8')
  const gradleKts = fs.readFileSync(path.join(repoRoot, 'android', 'app', 'build.gradle.kts'), 'utf8')
  const mainKt = fs.readFileSync(path.join(androidUiDir, 'MainActivity.kt'), 'utf8')
  const controlsKt = fs.readFileSync(path.join(androidUiDir, 'Controls.kt'), 'utf8')
  const componentsKt = fs.readFileSync(path.join(androidUiDir, 'Components.kt'), 'utf8')
  const pagesKt = fs.readFileSync(path.join(androidUiDir, 'Pages.kt'), 'utf8')
  const composerKt = fs.readFileSync(path.join(androidUiDir, 'Composer.kt'), 'utf8')
  const settingsKt = fs.readFileSync(path.join(androidUiDir, 'Settings.kt'), 'utf8')
  const quotaKt = fs.readFileSync(path.join(androidUiDir, 'QuotaPage.kt'), 'utf8')

  // Version sync across Hub, Win Worker, and Android APK (>= 0.10.4 / Build >= 36)
  assert.match(nodesMjs, /version:\s*'0\.(?:10\.(?:[4-9]|[1-9]\d+)|(?:1[1-9]|[2-9]\d+)\.\d+)'/, 'Hub 节点版本号同步 >= 0.10.4')
  assert.match(winCfg, /WORKER_VERSION\s*=\s*'0\.(?:10\.(?:[4-9]|[1-9]\d+)|(?:1[1-9]|[2-9]\d+)\.\d+)'/, 'Win Worker 版本号同步 >= 0.10.4')
  assert.match(gradleKts, /versionCode\s*=\s*(?:3[6-9]|[4-9]\d|\d{3,})\b/, 'Android versionCode >= 36')
  assert.match(gradleKts, /versionName\s*=\s*"0\.(?:10\.(?:[4-9]|[1-9]\d+)|(?:1[1-9]|[2-9]\d+)\.\d+)"/, 'Android versionName >= 0.10.4')

  // A-01: TopBar surface separation + SettingsGearButton + BottomNav vector icons & active badge
  assert.match(mainKt, /SettingsGearButton\s*\{\s*settings = true\s*\}/, 'A-01: 顶栏设置入口升级为等高圆角矢量齿轮按钮')
  assert.match(mainKt, /fun countActiveRootTasks\(/, 'A-01: 统计活跃主任务数用于底栏角标')
  assert.match(controlsKt, /fun NavTabVectorIcon\(/, 'A-01: 底部导航升级为 Canvas 矢量图标替代原始符号字符')

  // A-02: Deduplicated AgentAvatar Anti sub-badge + capsule child toggle & compact parent detail button
  assert.match(componentsKt, /internal fun AgentAvatar\(id: String, size: Dp = 24\.dp, showAntiBadge: Boolean = false\)/, 'A-02: 行内小头像默认不叠加重复 Anti 角标')
  assert.match(pagesKt, /fun childToggleBadgeText\(/, 'A-02: 父卡片子任务胶囊支持完成进度显示')
  assert.match(pagesKt, /Text\("详情 ›"/, 'A-02: 父卡片采用紧凑「详情 ›」胶囊避免挤断仓库名')

  // A-03: Composer 2-row portrait control bar without off-screen horizontal clipping
  assert.match(composerKt, /private fun SubmitTaskPill\(/, 'A-03: 新建任务弹窗底部主提交胶囊按钮')
  assert.match(composerKt, /"📁 选择项目 ▾"/, 'A-03: 首行全宽可见项目选择入口')

  // A-04: Farm compact heartbeat + 2-column agent grid + fullWidth concentric Segmented + tk.shapeSm banners
  assert.match(pagesKt, /fun compactHeartbeatTime\(/, 'A-04: 农场节点心跳紧凑显示 HH:mm:ss 防折行截断')
  assert.match(pagesKt, /keys\.chunked\(2\)/, 'A-04: 农场节点 Agent 列表重构为 2 列紧凑网格')
  assert.match(controlsKt, /fun segmentedInnerRadius\(/, 'A-04: Segmented 内外同心圆角计算')
  assert.match(settingsKt, /fullWidth = true/, 'A-04: 设置页显示模式分段控件铺满卡片宽度')
  assert.doesNotMatch(quotaKt, /RoundedCornerShape\(6\.dp\)/, 'A-04: 额度临期横幅统一接入主题圆角令牌 tk.shapeSm')
})
