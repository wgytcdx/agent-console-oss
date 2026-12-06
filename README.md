# Agent Console

[![Version](https://img.shields.io/badge/version-v0.13.5-10b981)](./android/app/build.gradle.kts)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-64748b)](./hub/src)
[![Tests](https://img.shields.io/badge/tests-Node%2022%20CI-10b981)](./.github/workflows/ci.yml)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)

**简体中文** | [English](./README.en.md)

面向多智能体并行开发、订阅额度窗口控制与交付物核验的本地调度中枢与多端控制台（Web + Windows Worker + Android）。

[界面图集](docs/product-showcase.md) · [协同拓扑](#协同拓扑) · [核心能力](#核心能力) · [系统架构](#系统架构) · [快速开始](#快速开始) · [目录与文档](#目录与文档) · [许可与致谢](#许可与致谢) · [Changelog](#changelog)

---

## 简介

同时使用多个编程智能体（Codex、Claude、Gemini 等 CLI 或 API）、订阅周期窗口与远程构建节点时，常见问题集中在三处：任务分散在多个终端难以跟踪状态、订阅短窗口超限或临期体验额度闲置过期、异步执行缺少实质产物校验就结束交付。

**Agent Console** 以单进程 **Node.js 22 零第三方 npm 依赖服务（Hub）** 为核心，使用内置 `node:sqlite`（WAL 模式）维护任务、事件与配额账本，配合原生 ES Module Web 界面、Windows 常驻执行端（`win-worker`）和 Jetpack Compose Android 客户端，把任务分派、Git Worktree 隔离执行、只读代码审查、配额门禁与构建归档收敛到同一套本地可审计流程中。

---

## 界面预览（[完整 10 幕图集 →](docs/product-showcase.md)）

![演示](docs/images/demo.gif)

![工作台任务与审查视图](docs/images/showcase/01-workbench-collab.webp)

| 隔离 Git Worktree 与代码 Diff 审查 | 多通道图像生成评估与选片 |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![多通道图像评估](docs/images/showcase/03-visual-arena-qa.webp) |
| **订阅窗口监控与用量统计** | **接入向导与自定义执行器管理** |
| ![订阅额度看板](docs/images/showcase/05-quotas-and-ledger.webp) | ![接入与插件面板](docs/images/showcase/08-onboarding-plugins.webp) |

---

## 协同拓扑

项目采用模块化设计：**最小环境仅需本机 Node.js 22 与任一智能体即可运行**；多设备或多渠道场景下可按需组合外围模块。

```mermaid
flowchart TB
    PA["主控智能体<br/>(拆单 · 跟踪进度 · 预审)"] <-->|"MCP (stdio / HTTP)"| HUB["Agent Console Hub<br/>(状态机 · Git Worktree · SQLite 账本)"]
    WH["通知渠道 (可选)<br/>(飞书 / Slack / Discord / Webhook)"] <-->|"门禁与异常推送"| HUB
    GW["配额网关 (可选)<br/>(5h/7d 窗口门禁 · 短期受限 Key)"] <-->|"额度探针与核销"| HUB
    HUB <-->|"并行派发 · 双盲方案 · 只读审查"| MA["执行器集群<br/>(Codex · Claude · Gemini · DSH · 视觉通道)"]
    TS["Tailscale 内网 (可选)"] --- DEV["多端访问与执行<br/>macOS 主节点 · Windows 执行节点 · Android 客户端"]
    DEV <--> HUB
```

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

```mermaid
flowchart LR
    subgraph Clients["客户端"]
        Web["Web 控制台<br/>(原生 ESM + WebSocket)"]
        App["Android 客户端<br/>(Jetpack Compose + OTA)"]
    end

    subgraph Hub["Agent Console Hub (Node.js 22 · 零第三方依赖)"]
        Router["路由与配额门禁"]
        Collab["状态机与协作审查"]
        Media["媒体校验与归档"]
        DB[("SQLite WAL<br/>任务 · 事件 · 配额 · 资产")]
    end

    subgraph Executors["执行层"]
        CodeAgents["代码与文本执行器<br/>MCP · OpenAI 直连 · Codex · Claude · Gemini · DSH"]
        ImageAPIs["视觉通道<br/>混元 · 百炼"]
        RemoteNode["远端节点<br/>win-worker · 异步协同"]
    end

    Web <-->|"HTTP / WS"| Hub
    App <-->|"Tailscale HTTP / WS"| Hub
    Router <--> DB
    Collab <--> DB
    Media <--> DB
    Hub --> CodeAgents
    Hub --> ImageAPIs
    Hub <-->|"HTTP / 信箱协议"| RemoteNode
```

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

### 2. 本地启动（3 步）

```bash
# 1. 克隆仓库并初始化 0600 配置文件（可随时运行 npm --prefix hub run doctor 复检）
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss
npm --prefix hub run setup

# 2. 启动 Hub（默认监听 http://127.0.0.1:42861，首次打开输入 hub/config.json 中的 token 配对）
npm --prefix hub start

# 3. 按需将内置 MCP 服务（支持 stdio 与 POST /mcp）挂载到你的编程智能体
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

打开 Web 界面后，点击右上角「接入与插件」可查看环境自检结果、复制 Cursor / Codex / HTTP MCP 配置片段，或在线注册自定义执行器。

### 3. 智能体自助接入提示词

也可将以下内容直接发送给本地智能体（Claude Code / Codex / Cursor / Antigravity 等）自动完成初始化：

```markdown
请初始化并接入本地 Agent Console（仓库路径：`<本地克隆路径>`）：
1. 阅读根目录 `llms.txt` 与 `docs/agent-onboarding.md`；
2. 运行 `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` 完成环境检查与 `0600` 配置初始化；
3. 若 `http://127.0.0.1:42861/health` 未响应，后台启动 `npm --prefix hub start`；
4. 连接 `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs`（或 `POST http://127.0.0.1:42861/mcp`），调用 `console_onboarding_status` 汇报状态，并按需用 `plugin_manage` 注册执行器（请勿在对话中输出明文 Token 或 API Key）。
```

### 4. 测试与构建

```bash
# 运行 Hub 单元、集成与一致性测试（使用独立临时 SQLite，不影响本地数据）
npm --prefix hub test && npm --prefix hub run smoke -- --skip-ui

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
| [界面与工作流图集 (`docs/product-showcase.md`)](docs/product-showcase.md) | 10 幕真实运行界面截图与功能点说明 |
| [接入指南与提示词库 (`docs/agent-onboarding.md`)](docs/agent-onboarding.md) | 环境边界、MCP 挂载配置与 6 段智能体接入提示词 |
| [可插拔架构说明 (`docs/pluggable-architecture.md`)](docs/pluggable-architecture.md) | 自定义执行器、通知 Webhook、配额账号与外部资源包配置参考 |
| [机器索引 (`llms.txt`)](llms.txt) | 面向 LLM 检索的目录索引与 19 项 MCP 工具契约速查 |
| [任务全流程契约 (`TASK_LIFECYCLE.md`)](TASK_LIFECYCLE.md) | 状态流转、参与方模型、门禁分支与多工程构建矩阵 |
| [系统架构与接口 (`docs/architecture.md`)](docs/architecture.md) | REST / WebSocket 接口与计量对账说明 |
| [部署与 Tailscale 配对 (`docs/deployment.md`)](docs/deployment.md) | 内网组网、双级令牌轮换与常驻服务配置 |
| [开源发布核对 (`docs/open-source-release.md`)](docs/open-source-release.md) | Git 历史隐私审计、凭据隔离与第三方许可说明 |

---

## 许可与致谢

- **开源协议**：本项目基于 [MIT License](./LICENSE) 完整开源，包含 `hub`、Web 控制台、`win-worker` 与 `android` 客户端全部源码。
- **社区致谢**：本项目认可并支持 [LINUX DO](https://linux.do) 社区的开源分享精神，感谢社区成员的交流与反馈。

---

## Changelog

> 仅保留最近 5 个版本摘要，更早记录可通过 `git log` 查看。

- **v0.13.5 已建任务仓库补绑、`repository_access` 门禁与沙箱构建权限放行（Web & Android Build 59）**（2026-12-06）
  - 新增 `POST /tasks/:id/repository` 与 Web/Android 任务详情页「仓库」一键补绑/切换入口，支持未绑仓任务无需重建即可挂载隔离 Git Worktree；`ask_question` 同步新增 `repository_access` 仓库挂载申请，审批通过即自动绑仓续跑且不额外放开外网。
  - 为 `agy`（Gemini / Claude）与 Seatbelt 隔离沙箱补齐工作区目录、源仓只读 `node_modules` 软链以及本地 JDK 21 / Android SDK / `~/.gradle` 构建工具链权限，保障隔离 Worktree 内可直接跑通 Hub 与 Android 单测构建。
- **v0.13.4 Android 端新建任务跳转详情卡加载修复（Android Build 58）**（2026-12-06）
  - 修复 Android `JSONObject.optString("parent_id")` 在值为 `null` 时返回字符串 `"null"` 导致新建任务后跳转至 `detail:null` 并一直停留在「正在加载任务详情…」的缺陷；同步加固全端可空 JSON 字符串解析。
  - 新建任务成功后直接将返回快照写入详情缓存与任务列表实现 0ms 首帧渲染，将详情页拉取从 `/health` 轮询瀑布中解耦，并补齐详情页下拉刷新与加载失败重试入口。
- **v0.13.3 Android 端「据此新建 / 衍生」能力对齐（Android Build 57）**（2026-12-06）
  - 在 Android 原生客户端任务详情页、媒体选片工具栏、单张图片卡片与全屏灯箱四处补齐一键「据此新建任务 / 衍生」入口，自动带入 `depends_on` 前置依赖、标题、目标仓库、执行节点、生图通道与前置结论摘要。
  - 新建任务弹窗支持展示已关联前置任务提示条与一键取消关联，自动展开更多选项并确保衍生前置任务始终出现在依赖下拉列表。
- **v0.13.2 全链路连通回归与跨节点修复（Web & Android Build 56）**（2026-12-06）
  - 修复 Win 节点三路执行器断链：支持 Microsoft Store `OpenAI.Codex_*` MSIX 自动更新动态寻址、对齐新版 `agy 1.5.20+` 登录探针与 `-p` 无头执行、补齐 `DSH 0.2` `--profile headless` 会话与网关配置，并为 Tailscale DERP 冷启动探活增加单次重连与 `/worker/self-update` 接口。
  - 修复 `daily-quarantine` 单日超 500 条异常记录时的游标环形驱逐重复累加问题；加固 `launchd` 精简 `PATH` 下的 CLI 自检与 `setup --check` 实时探活、MCP 参数别名兼容、标题整理截断收尾及 `release:sync` 安卓 OTA 安装包自动对齐编译。
- **v0.13.1 界面细节与文档收敛（Web & Android Build 55）**（2026-12-06）
  - 清理 `dashboard.js` 源码内残留装饰 emoji，统一改为 `:icon:` 线性 SVG 标识；精简主导航与各板块冗长复合标题。
  - 修复窄屏顶栏标题挤压与草稿后缀占位问题，加固额度卡片 `2×2` 子网格单行布局防止百分比与时间折行；重写中英双语文档并精简历史变更记录。
