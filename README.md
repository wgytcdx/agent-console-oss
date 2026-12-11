# Agent Console

[![Version](https://img.shields.io/badge/version-v0.16.0-10b981)](./android/app/build.gradle.kts)
[![CI](https://github.com/wgytcdx/agent-console-oss/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wgytcdx/agent-console-oss/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![PTY Daemon](https://img.shields.io/badge/PTY%20Daemon-Go%201.22%2B%20(0%20CGO)-00add8)](./hub/pty-daemon)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-64748b)](./hub/src)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)
[![M8ven Score](https://m8ven.ai/badge/mcp/wgytcdx-agent-console-oss-mkw2sm?v=61d7e56df3931a0dfe964f35d259ba56)](https://m8ven.ai/mcp/wgytcdx-agent-console-oss-mkw2sm?s=readme)

**简体中文** | [English](./README.en.md)

面向多智能体并行开发、订阅额度窗口控制与交付物核验的本地调度中枢与多端控制台（Node.js Hub + Go `pty-daemon` + Web + Windows Worker + Android）。

[界面图集](docs/product-showcase.md) · [同类对比](#与同类工具对比) · [协同拓扑](#协同拓扑) · [核心能力](#核心能力) · [系统架构](#系统架构) · [快速开始](#快速开始) · [目录与文档](#目录与文档) · [许可与致谢](#许可与致谢) · [Changelog](#changelog)

---

## 简介

同时使用多个编程智能体（Codex、Claude、Gemini 等 CLI 或 API）、订阅周期窗口与远程构建节点时，常见问题集中在三处：任务分散在多个终端难以跟踪状态、订阅短窗口超限或临期体验额度闲置过期、异步执行缺少实质产物校验就结束交付。

**Agent Console** 以单进程 **Node.js 22 零第三方 npm 依赖服务（Hub）** 与独立防重启原生 **Go `pty-daemon` 守护进程**为核心，使用内置 `node:sqlite`（WAL 模式）维护任务、事件与配额账本，配合原生 ES Module Web 界面、标准化 `Hub API v2` 双通道契约、Windows 常驻执行端（`win-worker`）和 Jetpack Compose Android 客户端，把任务分派、Git Worktree 隔离执行、只读代码审查、配额门禁与构建归档收敛到同一套本地可审计流程中。

---

## 界面预览（[完整 11 幕图集 →](docs/product-showcase.md)）

> 以下主预览基于最新 **`v5 · 液态玻璃（浅色版）`** 实机渲染（极光环境背景、Canvas Rim Light 边缘高光、Chromium 实时斜面折射与按压弹性形变）。Web 控制台支持 **5 套独立布局主题与深色 / 浅色 / 跟随系统无刷新即时切换**：`v1 · 经典指挥台`（内置 `Codex` / `Antigravity` / `Claude Code` / `Kettu` 4 套风格）、`v2 · 聚焦`（三栏降噪）、`v3 · 指挥舱`（一屏全景表 + `⌘K` 命令面板）、`v4 · 纸感`（文档阅读流）与 `v5 · 液态玻璃`，并全套适配 390px 移动端窄屏。

![演示：v5 液态玻璃浅色版工作流与多主题切换](docs/images/demo.gif)

![v5 液态玻璃浅色版 · 工作台任务与审查视图](docs/images/showcase/01-workbench-collab.webp)

| 隔离 Git Worktree 与代码 Diff 审查 | 多通道图像生成评估与选片 |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![多通道图像评估](docs/images/showcase/03-visual-arena-qa.webp) |
| **订阅窗口监控与用量统计** | **巡检计划与夜间临期算力收割（5 项常驻）** |
| ![订阅额度看板](docs/images/showcase/05-quotas-and-ledger.webp) | ![巡检与夜间临期算力收割](docs/images/showcase/06-sweep-and-rsi.webp) |

### 多主题与深浅双模无刷新切换

顶栏一键切换 `v1`–`v5` 布局主题，个人菜单与液态玻璃导航栏支持深色 / 浅色 / 跟随系统即时切换，保持当前任务与 WebSocket 会话不中断：

![多主题即时切换预览：v5 深色 · v2 聚焦 · v3 指挥舱 · v4 纸感](docs/images/showcase/11-multi-theme-gallery.webp)

---

## 与同类工具对比

如果你主要需要在单机终端里切换多个 CLI 会话，`claude-squad` 更轻快；如果你侧重在本地浏览器里以敏捷看板管理编码工单，`vibe-kanban` 开箱体验直观。**Agent Console** 则聚焦于解决**多账号订阅窗口易超限、异步代理空交差、以及跨机器与手机随身验收**这三个工程痛点：

| 对比维度 | Agent Console | vibe-kanban | claude-squad |
| :--- | :--- | :--- | :--- |
| **配额窗口控制** | **内置 `5h / 7d` 周期窗口门禁（`<20%` 自动排队保护）、48h 临期额度定向消耗、`429` 单日避让切换与双维 Token 台账** | 无内置订阅周期门禁，超限后由底层 CLI 报错中止 | 无内置配额感知与窗口排队控制 |
| **交付与审查门禁** | **零改动硬拦截（`delivery_requires_diff`）、可选 A/B 双盲独立方案汇总、最多 2 轮只读代码审查 + 第三方裁判、合入前自动单测门禁** | 提供可视化 Git Worktree Diff 与手动合并操作，无内置双盲方案或自动二审门禁 | 仅管理隔离分支与终端会话，测试与代码审查需人工在终端执行 |
| **本地 Hub 与运行时依赖** | **Node.js 22 零第三方 npm 依赖** + 内置 `node:sqlite` WAL 审计账本 + 原生 ESM Web 界面（免构建、无需 `npm install`） | Rust 后端 + React 前端构建产物（通过 `npx` 分发） | Go 二进制 + 强依赖本机 `tmux` 终端复用器 |
| **多端与跨机节点** | **macOS/Linux 本地 Hub + 防重启 Go `pty-daemon` + Windows 常驻执行节点（`win-worker`） + Android 原生客户端** + 双传输 MCP 服务（`stdio` / `HTTP`） + `Hub API v2` | 单机本地 Web 界面（支持暴露 MCP 创建工单，无跨系统构建节点或原生移动端） | 单机本地终端 TUI |

---

## 协同拓扑

项目采用模块化设计：**最小环境仅需本机 Node.js 22 与任一智能体即可运行**；多设备或多渠道场景下可按需组合外围模块。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/topology-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/diagrams/topology-zh-light.svg">
  <img alt="Agent Console 协同拓扑" src="docs/images/diagrams/topology-zh-light.svg" width="100%">
</picture>

| 组件 | 定位 | 说明 |
| :--- | :--- | :--- |
| **执行器集群** | 代码实施、审查与生成 | 支持按任务指派不同模型，可选开启两路独立方案（双盲）汇总与 `codex-review` 只读代码审查。 |
| **主控智能体** | 需求拆解与进度跟踪 | 通过内置 MCP 服务挂载常用对话智能体，协助拆分子任务、轮询阻塞项并汇总待验收结果。 |
| **多端节点** | 跨系统构建与移动审批 | macOS 运行核心 Hub 与 Apple 构建，`win-worker` 承接 Windows 测试与桌面打包，Android 端支持查看 Diff 与审批验收。 |
| **配额账本 / 网关** | 周期窗口保护与用量记账 | 默认使用本地 SQLite 配额表；接入 Magpie 后支持 `5h / 7d` 窗口低于阈值自动排队、短期受限 Key 签发与临期额度识别。 |
| **Tailscale 与通知** | 私域互联与异步提醒 | 免公网端口暴露连接跨机节点与手机端；门禁提问、执行中断与每日自检摘要可推送至 Webhook 或飞书。 |

---

## 核心能力

### 1. 任务编排与交付门禁
- **多驱动执行器接入**：内置标准 MCP Worker、OpenAI 兼容接口直连（`directProvider`）、本机 Codex（`dot`）、Codex CLI、Antigravity CLI（Gemini / Claude）、DSH、Grok CLI、混元/百炼图像接口及异步信箱协议。
- **确定性状态流转**：支持父子任务拆分（`split`）、前置依赖链（`depends_on`）自动接续、运行中暂停/恢复/终止（先自动提交保存未完成分支改动），以及进程重启后的现场恢复。
- **双盲方案与实质产物校验**：支持按需开启「两路独立方案 → 汇总 → 隔离 Worktree 实施 → 只读代码审查（最多 2 轮）→ 第三方裁判」；实施类任务无有效代码改动（`delivery_requires_diff`）、源码走查未实际读取代码（`sourceInspectionBlock`）或异步通道无有效落盘文件时，均拦截在待验收之前。

### 2. 配额窗口控制与故障隔离
- **多类型配额账本**：按订阅周期、免费池、体验资源包与按量余额分类统计，支持节点与执行器双维度用量记录。
- **临期资源定向消耗**：识别 48 小时 / 7 天内即将到期的资源包并支持预填任务；调用前先做可用性探活，上游受限时直接中止，避免静默回退消耗常规付费额度。
- **限流避让与定期自检**：单日上游 `429` 限流或连续报错自动转入当日避让并切换备选线路，次日零点恢复；内置每小时巡检与基于 7 类失败归因的运行自检（RSI）。

### 3. 多通道图像评估与归档
- **多通道并行生成与安全校验**：单任务可分发至多个图像通道对比效果；下载链路执行文件头签名校验、DNS 重绑定防护（已校验 IP 直连 + TLS SNI）与 PNG `CRC32/IDAT` 完整性校验。
- **结构异常否决评分**：由视觉模型对构图、光线与人物面部一致性给出 `0–100` 分，检出五官或肢体关节畸变时直接记 `0` 分以便筛除。
- **灯箱预览与去重归档**：Web 与 Android 端均支持全屏缩放预览、按分数筛选、规范化命名归档与全局 `MD5` 内容去重。

### 4. 安全边界与自迭代发布
- **隔离沙箱与令牌分级**：代码任务运行在独立 `agent-task/<id>` Git Worktree 中，配合 macOS `Seatbelt` 沙箱（默认禁外网，可通过 `ASK_QUESTION.json` 申请单任务放行）与 Windows 写目录白名单；区分只读令牌与执行令牌，日志自动脱敏密钥。
- **测试门禁与平滑热重载**：支持验收后自动运行工作树单测门禁、合入主干、按工程类型编译打包及 `drain_restart` 排空重启。

---

## 系统架构

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/architecture-zh-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/diagrams/architecture-zh-light.svg">
  <img alt="Agent Console 系统架构" src="docs/images/diagrams/architecture-zh-light.svg" width="100%">
</picture>

**任务主状态流**：`待拆解` → `已分派` → `执行中`（支持 `已暂停` / `门禁提问` / `已终止`）→ `待验收`（可选只读代码审查或视觉评分）→ `已通过`（可选自动单测合入与构建发布）或 `已打回`。

---

## 快速开始

### 1. 必要环境与可选模块

| 类别 | 项目 | 是否必需 | 说明 |
| :--- | :--- | :--- | :--- |
| **必需** | **Node.js `>= 22.13.0`** | 是 | 使用内置 `node:sqlite` 与原生 `fetch`，Hub 无需安装第三方 npm 包 |
| **必需** | **`hub/config.json` (`0600`)** | 是 | 运行 `npm --prefix hub run setup` 自动生成 |
| **必需** | **Git CLI** | 代码任务必需 | 创建独立 Git Worktree 与执行合入门禁；纯文本任务可不装 |
| **必需** | **任一执行来源** | 四选一 | ① 内置 MCP 服务（免 API Key）；② `directProvider` OpenAI 兼容接口；③ 自定义 CLI/Webhook 插件；④ 本机 CLI / Magpie |
| **可选** | **Webhook / 飞书通知** | 否 | 未配置时保持静默；支持 Slack、Discord、飞书、企微、钉钉或通用 JSON Webhook |
| **可选** | **Magpie 网关 (`:3425`)** | 否 | 未安装时使用本地 SQLite 配额表与直连/MCP 模式 |
| **可选** | **Tailscale / `win-worker` / Android** | 否 | 默认仅监听 `127.0.0.1:42861`；跨设备访问与 Windows 节点按需启用 |

### 2. 一键复跑最小闭环任务（无需 Magpie / 飞书 / Android / API Key）

只需本机装有 **Node.js `>= 22.13` 与 Git**，克隆后无需配置任何网关、通知或大模型密钥，即可在隔离临时目录中跑通一次完整的「双盲方案 → 虚假零改动拦截 → 隔离 Git Worktree 修复 → 只读审查 → 单测门禁自动合入 `main`」闭环：

```bash
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss

# 自动走完 5 步交付门禁闭环并打印验证结果（约 3 秒，不影响本机任何现有配置）
npm --prefix hub run demo

# 若希望保留演示现场并在浏览器中查看血缘树、协作图与真实 Git Diff，可附加 --keep-open：
npm --prefix hub run demo -- --keep-open
```

预期终端输出：
```text
[1/5] 配额与服务自检通过: SQLite 本地账本就绪（配额条目 7 项，免外部网关）
[2/5] 已创建任务 #ef0337dd: 开启「双盲独立方案 + 强产物门禁 + 只读代码二审」
[3/5] 交付门禁验证通过: 零代码改动的虚假交单已被硬拦截（状态退回「已分派」，主分支 main 保持干净）
[4/5] 隔离 Worktree 编码与只读二审通过: 状态进入「待验收」（0 阻断项，精确记账 1840 tokens）
[5/5] 验收合入闭环完成: 隔离分支单测门禁通过并合入 main (1e769ee -> fab56eb)
```

### 3. 常规本地启动（3 步）

```bash
# 1. 初始化 0600 配置文件（可随时运行 npm --prefix hub run doctor 复检）
npm --prefix hub run setup

# 2. 启动常驻 Hub（默认监听 http://127.0.0.1:42861，首次打开输入 hub/config.json 中的 token 配对）
npm --prefix hub start

# 3. 按需将内置 MCP 服务（支持 stdio 与 POST /mcp）挂载到你的编程智能体
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

打开 Web 界面后，点击右上角「接入与插件」可查看环境自检结果、复制 Cursor / Codex / HTTP MCP 配置片段，或在线注册自定义执行器。

### 4. 智能体自助接入提示词

也可将以下内容直接发送给本地智能体（Claude Code / Codex / Cursor / Antigravity 等）自动完成初始化：

```markdown
请初始化并接入本地 Agent Console（仓库路径：`<本地克隆路径>`）：
1. 阅读根目录 `llms.txt` 与 `docs/agent-onboarding.md`；
2. 运行 `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` 完成环境检查与 `0600` 配置初始化；
3. 若 `http://127.0.0.1:42861/health` 未响应，后台启动 `npm --prefix hub start`；
4. 连接 `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs`（或 `POST http://127.0.0.1:42861/mcp`），调用 `console_onboarding_status` 汇报状态，并按需用 `plugin_manage` 注册执行器（请勿在对话中输出明文 Token 或 API Key）。
```

### 5. 测试与构建

```bash
# 运行 Hub 单元、集成与一致性测试（使用独立临时 SQLite，不影响本地数据）
npm --prefix hub test && npm --prefix hub run smoke -- --skip-ui

# 运行 Go pty-daemon 静态检查与竞态单元测试
(cd hub/pty-daemon && go vet ./... && go test -race -count=1 ./...)

# 运行 Windows 执行端测试
npm --prefix win-worker test

# 运行 Android 单元测试与 Debug APK 构建
cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

---

## 目录与文档

```text
agent-console/
├── hub/                        # Node.js 22 核心服务与原生 ESM Web 控制台
│   ├── pty-daemon/             # 纯 Go 标准库防重启交互式 PTY 守护进程（零 CGO）
│   ├── src/                    # 路由门禁、协作状态机、配额同步、图像评估、前端源码
│   ├── scripts/                # Node 22 启动器、MCP 入口、环境自检、双仓同步与隐私审计脚本
│   └── test/                   # 单元测试、冒烟门禁与 HTTP/WebSocket 集成测试
├── android/                    # Jetpack Compose Android 客户端（minSdk 26）
├── win-worker/                 # Windows 零依赖常驻执行与构建节点
├── docs/                       # 架构、接入、可插拔配置与运维文档
├── TASK_LIFECYCLE.md           # 任务生命周期、默认模型与分支状态契约
├── README.md                   # 简体中文说明（默认）
└── README.en.md                # 英文说明
```

| 文档 | 内容说明 |
| :--- | :--- |
| [English README (`README.en.md`)](README.en.md) | 英文项目说明与快速开始 |
| [界面与工作流图集 (`docs/product-showcase.md`)](docs/product-showcase.md) | 11 幕 `v5` 浅色版实机界面截图、多主题对比与功能说明 |
| [接入指南与提示词库 (`docs/agent-onboarding.md`)](docs/agent-onboarding.md) | 环境边界、MCP 挂载配置与 6 段智能体接入提示词 |
| [可插拔架构说明 (`docs/pluggable-architecture.md`)](docs/pluggable-architecture.md) | 自定义执行器、通知 Webhook、配额账号与外部资源包配置参考 |
| [机器索引 (`llms.txt`)](llms.txt) | 面向 LLM 检索的目录索引与 19 项 MCP 工具契约速查 |
| [任务全流程契约 (`TASK_LIFECYCLE.md`)](TASK_LIFECYCLE.md) | 状态流转、参与方模型、门禁分支与多工程构建矩阵 |
| [系统架构与接口 (`docs/architecture.md`)](docs/architecture.md) | REST / WebSocket 接口与计量对账说明 |
| [部署与 Tailscale 配对 (`docs/deployment.md`)](docs/deployment.md) | 内网组网、双级令牌轮换与常驻服务配置 |
| [开源发布核对 (`docs/open-source-release.md`)](docs/open-source-release.md) | Git 历史隐私审计、凭据隔离与第三方许可说明 |

---

## 许可与致谢

- **开源协议**：本项目基于 [MIT License](./LICENSE) 完整开源，包含 `hub`、`hub/pty-daemon`、Web 控制台、`win-worker` 与 `android` 客户端全部源码。
- **社区致谢**：本项目认可并支持 [LINUX DO](https://linux.do) 社区的开源分享精神，感谢社区成员的交流与反馈。

---

## Changelog

> 仅保留最近 5 个版本摘要，更早记录可通过 `git log` 查看。

- **v0.16.0**（2026-12-11）
  - 新增 Web 端第 5 套 **`v5 · 液态玻璃（Glisse + 极光）`** 按需主题插件（复刻 Apple Liquid Glass Canvas Rim Light 边缘高光、Chromium SVG 实时斜面折射与按压弹性形变，支持深浅双模与 390px 移动端自适应，并完成两轮无头 Chrome 全页面零溢出、零嵌套模糊视觉回归精修），完整保留 `v1–v4`。
  - 新增解耦式 **夜间临期算力收割引擎（Idle Quota Harvester）与后管常驻 5 项任务面板**：支持全仓滚动双盲体检（自动开 4 段式 Draft PR 并落控制台工单）、主人习惯/问题/反馈蒸馏、多轮红蓝对抗研报、真实会话体验自进化 PR 与每日一页算力晨报，全量产出自动同步控制台台账留痕并支持按需单项/随机唤起。
  - 全面强化个人 OS 助理与运行稳健性：上线独立 `/jarvis` 网页端、真实 Chrome CDP 浏览器驱动、7 目标看门狗（含 Hub `/health` 鉴权与 SQLite 活性探针）、3 级告警治理、可配置额度告警开关与审批检查点护栏，并补齐 Jarvis 权限/沙箱/Worktree 与 Win-Worker 安全稳定加固。
- **v0.15.0**（2026-12-08）
  - 新增独立防重启原生 `arm64` Go 守护层 `pty-daemon`（纯 Go 标准库零 CGO、Unix Socket 定长头二进制帧、`4 MB` UTF-8/ANSI 对齐环形回放缓冲与 `setsid`+`TIOCSCTTY` 真实控制终端），Hub `DrainReloader` 热重启期间活跃 PTY 进程 `0` 退出、`<1s` 无损接管续接。
  - 落地单一事实源 `Hub API v2`（`hub/contract/v2/v2.schema.json`、`X-Hub-Contract-Version: 2.0` 与 12 份黄金固件）与双通道物理隔离 WebSocket（控制面 `/v2/events?since=&epoch=` 3000 帧补发/`resync_required` ⊥ 数据面 `/v2/pty/:id` 裸字节微合批与 2 MB 两级背压），100% 兼容既有 v1 路由。
  - 新增 `<20 KB` 首屏 `GET /v2/state`、非阻塞单任务聚合 `GET /tasks/:id/bundle`、破 64 KB 截断的按文件 Diff 接口（`diff/files` & `diff/file`）、零缓存失效的 SQLite `quota_samples` 7d 采样斜率表，以及交互式 PTY 两步 `land/push` 幂等落仓状态机与 CLI 感知防嵌套 Seatbelt 沙箱切换。
- **v0.14.1**（2026-12-08）
  - Hub 内核全面止血降载：`usage.jsonl` 改用字节偏移增量 tail 与三张紧凑内存索引（支持 590s 跨午夜乱序、168 桶 7d 滑窗与全历史 `callerKeyId` 审计），移除 `usage.jsonl` 文件监听与易变时间戳指纹抖动，新增 `agy` 探活失败指数退避，并补齐 5 处 SQLite 索引与视图批量查询去 N+1。
  - 终结空载高频风暴与阻塞 I/O：Win 节点常规心跳 45s 落库节流并隔离业务缓存版本号（`total_changes - heartbeatDbWrites` + `PRAGMA data_version`）、仅状态变化广播 `node_status`、`sweep` 熔断不再重建 `dashboard()`、`/health` 改后台异步缓存、`/manifest` 嵌套仓检视改异步与 TTL/状态令牌缓存，新增安全工作区 GC（`hub/scripts/workspace-gc.mjs`）并根治 `watchdog` 单测子进程泄漏。
  - 解除 `macos/` 9 处发版锁步与开源同步绑定（调整为 8 处锁步并将 `macos/` 纳入 `.ossignore`），独立原生桌面端解耦至独立工程演进，同时完整保留 Hub 对通用 `macos_app_script` 工程的自动构建与替换能力。
- **v0.14.0**（2026-12-08）
  - 新增 `macos/` 纯原生 Swift 6（AppKit + SwiftUI）桌面座舱（`AgentConsole.app`，零外部 Swift 依赖）：包含高信息密度 Desk & Sheets 主窗口（动态休眠毛玻璃、32pt 血缘树、单排胶囊检视器、双击 `⌘Q` 倒计时护栏与 macOS Keychain 自动免输配对）、340pt 4 列可编排 Bento 菜单栏面板，以及不抢夺键盘焦点的轻量预览版刘海灵动岛。
  - Web 工作台同步新增第 4 套 `Kettu` 高密度主题（中性石墨/雪白底色、`0.5px` Retina 细边线与待办专属醒目橙），并将 `macos/Resources/Info.plist` 与 `/Applications/AgentConsole.app` 自动构建验签替换纳入 9 处版本锁步与自迭代发布链路。
- **v0.13.7**（2026-12-07）
  - 双端新建任务支持插入图片与常规文件（Word / Excel / PPT / Markdown / PDF / CSV / TXT / ZIP 等，单文件 ≤25MB、单任务 ≤50MB）：Web 端支持输入框直接粘贴、拖拽与「+」选择本地文件并配 64px 等高混排架与撤销删除；Android 端采用克制微感知「+」菜单（相册选图 / 拍照 / 本地文件）、静默粘贴与 52dp 单行横向附件条。
  - 任务输入附件统一落盘工作区 `inputs/`、自动注入 `TASK.md` 输入附件清单并同步至 Win 远端节点，与输出交付物严格隔离且不误锁代码执行者。
