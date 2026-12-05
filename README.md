# Agent Console · 智能体指挥台

[![Version](https://img.shields.io/badge/version-v0.13.0-10b981)](./android/app/build.gradle.kts)
[![License](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
[![Runtime](https://img.shields.io/badge/Hub-Node.js%2022%20%2B%20SQLite%20WAL-2563eb)](./hub)
[![Android](https://img.shields.io/badge/Android-Jetpack%20Compose%20(minSdk%2026)-3ddc84)](./android)
[![Zero Deps](https://img.shields.io/badge/dependencies-0%20npm%20packages-f59e0b)](./hub/src)
[![Tests](https://img.shields.io/badge/tests-Node%2022%20CI-10b981)](./.github/workflows/ci.yml)
[![LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-ffb000)](https://linux.do)

**简体中文** | [English](./README.en.md)

面向多模型协同研发、实时额度统筹与多模态交付品控的**零外部依赖轻量中枢与双端（Web + Android）指挥工作台**。

[实机演示图集](docs/product-showcase.md) · [完全体六件套](#-完全体推荐形态六位一体发挥十倍协同威力) · [核心特性](#-核心特性) · [典型使用场景](#-典型使用场景) · [系统架构](#-系统架构) · [快速开始](#-开箱即用快速开始human--agent-friendly) · [目录与文档](#-目录结构与文档索引) · [社区与致谢](#-社区与致谢) · [Changelog](#changelog)

---

## 📖 项目简介

在同时调度多个 AI 编程 CLI、网关订阅窗口、云厂商临期体验包以及远程 GPU/浏览器节点时，常见痛点包括：**跨端派单割裂、临期额度浪费或误耗付费主池、异步通道无产物空转、多路生图缺乏统一品控与归档闭环**。

**Agent Console** 以运行在本机/内网的 **Node.js 22 零第三方依赖中枢（Hub）** 为核心，结合内置 `node:sqlite`（WAL 模式）统一账本、原生 Web 工作台与通过 Tailscale 互联的 Jetpack Compose Android 客户端，将**任务编排、双盲审查、动态额度路由、多通道视觉生成评分与规范归档**收敛至同一套可审计闭环中。

---

## 🖼️ 全功能实机演示概览（[查看完整 10 幕高清产品宣传手册 →](docs/product-showcase.md)）

![Agent Console 全景指挥工作台实机截图](docs/images/showcase/01-workbench-collab.webp)

| 隔离 Git Worktree 与双盲二审 DAG | 多通道对比生图与 100 分制品控（异常 0 分否决） |
| :---: | :---: |
| ![Git Worktree Diff](docs/images/showcase/02-worktree-code-diff.webp) | ![多通道视觉品控](docs/images/showcase/03-visual-arena-qa.webp) |
| **多档位实时额度四窗监控与双维对账** | **Mac + Win 异构算力农场与 4 驱动可插拔智能体** |
| ![实时额度看板](docs/images/showcase/05-quotas-and-ledger.webp) | ![可插拔个人智能体中心](docs/images/showcase/08-onboarding-plugins.webp) |

> 📸 更多实机大图（**全视口沉浸审片灯箱、每小时智能巡检与 RSI 健康分简报、Mac/Win 节点探活矩阵、智能流水线建单器与移动端随身工作台**）请查阅 **[《Agent Console 全功能实机演示与产品宣传手册》](docs/product-showcase.md)**。

---

## 🏆 完全体推荐形态：六位一体发挥十倍协同威力

Agent Console 采用可插拔架构，**单机仅需 Node.js 22 + 任一智能体即可 30 秒轻量跑通**；但若要真正释放本项目的全部设计潜力、跑出「全天候自治研发与多模态产线」的十倍乘数效应，强烈推荐组合以下**黄金六件套**：

```mermaid
flowchart TB
    PA["🧠 个人主控 Agent<br/>(盯任务进度 · 拆单分配 · 预审把关)"] <-->|"双传输 MCP 总线"| HUB["⚡ Agent Console 中枢<br/>(状态机 · Git Worktree 沙箱 · 品控账本)"]
    FS["🔔 飞书协同与告警<br/>(中断/待裁决/门禁提醒 · 每日秘书简报)"] <-->|"主动推送 & 异步回执"| HUB
    MP["💎 Magpie 额度聚合网关<br/>(多源 API 路由 · 5h/7d 窗保 · 免费池消纳)"] <-->|"短期受限 Key · 实时探针"| HUB
    HUB <-->|"并行调度 · 双盲方案 · 只读二审"| MA["🤖 多 Agent 专职执行群<br/>(Codex · Gemini · Claude · DSH · 混元/远端GPU)"]
    TS["🌐 Tailscale 局域尾网组网<br/>(零公网暴露 · 跨设备端到端加密互联)"] --- DEV["💻📱 多端无缝协同<br/>Mac 主枢 · Windows 算力端 · 手机随身端"]
    DEV <--> HUB
```

| 黄金组件 | 角色定位 | 为什么接入后会产生质变？ |
| :--- | :--- | :--- |
| **1. 多 Agent 专职执行群**<br/>*（任务处理主力）* | 异构并行实施与交叉审查 | 让不同模型各司其职（如 `Codex` 攻坚核心代码与只读二审、`Gemini / Claude` 处理前端视觉与长上下文架构、`DSH` 快速迭代、`混元 / 远端 GPU` 并行出图），通过**双盲独立方案 + 只读二审**消除单一模型盲区。 |
| **2. 个人主控 Agent**<br/>*（盯任务进度 + 任务分配）* | 你的 7×24h 研发参谋长 | 将你日常对话的个人主力智能体（如 OpenClaw、Claude Code、本机 Codex 或自建秘书智能体）经内置 MCP 接入：自动替你**拆解大需求、按专长分配子任务、轮询紧盯在途进度与异常卡点**，只把最终拍板权留给你。 |
| **3. 飞书通知与回执**<br/>*（运维告警提醒）* | 免盯盘主动触达神经末梢 | 任务执行中断、沙箱外网门禁待批、审查分歧阻塞、48h 临期额度预警与每日 `16:00` RSI 秘书简报实时推送到飞书，彻底告别人工守在屏幕前刷网页看板。 |
| **4. 多端异构协同**<br/>*（Mac · Win · 手机端）* | 全场景算力与随身指挥权 | **Mac** 常驻核心中枢与全栈/Apple 构建，闲置 **Windows** 主机运行 `win-worker` 分担重型测试与桌面/安卓编译，离席外出时用 **Android 原生客户端 / 移动 Web** 一指审批门禁、看 Diff、挑片归档。 |
| **5. Tailscale 局域网组网**<br/>*（私域安全互联）* | 零公网暴露跨端网络底座 | 免公网 IP、免繁琐端口映射与反向代理，一键将异地/局域网内的 Mac、Windows 节点与随身手机组成加密虚拟局域网，实现低延迟直连、跨机仓库同步与手机端流式 APK OTA 升级。 |
| **6. Magpie 额度聚合网关**<br/>*（聚合各类 API 与免费额度）* | 算力成本最优调度大脑 | 统一纳管各家付费订阅周期窗（`5h/7d` 余量 `<20%` 自动排队保护、余量充裕自动升档旗舰模型）并**深度聚合各类免费 API 池与赠送体验包**——日常任务、巡检与标题整理优先吃满免费/临期额度，按任务签发短期受限 Key 实现零超支风险。 |

---

## ✨ 核心特性

### 1. 多智能体协同编排与质量门禁
- **异构执行器统一接入**：原生驱动 **DSH（本机桥或网关免费池）**、**本机 Codex（原生实例 · 全接口控制台权限）**、**Codex CLI**（受控编码与只读沙箱审查）、**Gemini / Claude**（`agy-cli` 分窗门禁与串行锁）、**Grok CLI**、**CloudBase 混元生图**、**百炼图像/视觉模型**及**远端协同通道**（飞书协同、远程 ComfyUI GPU 与 Flow / Gemini 专属浏览器间接执行）。
- **严谨任务流转**：支持父子任务拆分事务、`A → B → C` 依赖链零点击自动接续、执行中随时**暂停或终止**，以及中断现场恢复。
- **双盲审查与强产物核验**：支持按需开启「双盲独立生成 → 汇总 → 只读 Git Worktree 审查 → 第三方 AI 一键裁决」；针对远端协同等外部异步通道内置**实质交付物门禁**，未检出有效成片严禁流转至待验收。

### 2. 精细化额度账本、临期快消与自动容灾
- **全形态实时账本**：覆盖 6 类额度计量形态与 15+ 外部资产台账，按会员价值自动分档（`付费 > 免费 > 体验 > 现金`），联动 Magpie 本地网关实时探针与精确用量对账。
- **临期快消防浪费**：自动识别 72 小时 / 7 天内临期资源并提供一键定向建单；调用前自动执行会话级解封探活，若上游仍受限则**直接中止并禁止切换常规备选线路**，防止白花正常付费额度。
- **故障避让与双频巡检**：当日上游 `429` 限流一次即避让、常规报错两次避让，自动降级至次优可用线路并在次日零点恢复（支持弹窗一键解除）；内置每日 `16:00` 全局智能巡检与每小时免费池巡检熔断。

### 3. 多通道对比生图、负责人视觉评分与规范归档
- **多通道并行对比生成**：单任务可并行分发至多个生图通道横向对比效果；参考图与远端成片均经过文件头签名校验、DNS 重绑定防护（已校验 IP 直连 + TLS SNI 校验）及 PNG `CRC32/IDAT` 解压完整性校验，统一无损转码落盘（单通道/每通道上限支持 `20` 张）。
- **负责人人物一致性评估（100 分制 / 异常一票否决）**：成片返回后自动评估人物脸部一致性及五官、手脚、关节畸变情况，结合构图与光线给出 `0–100` 分（检出任一异常项即记 `0` 分），以分级色号在缩略图与大图蒙层展示。
- **沉浸选片与归档交接**：双端提供 **100% 全视口大图预览舞台 + 底部全宽半透明渐变评价蒙层**（支持单击显隐蒙层、双指缩放、`≥80分` 快捷筛片），支持四段式规范重命名归档及 **Infinite Canvas（无限画布）** 一键交接。

### 4. 双端丝滑体验与全链路缓存优化
- **原生双端工作台**：Web 端采用零构建原生 ES Module，支持一次配对免密会话与新建任务弹窗草稿持久化；Android 端基于 Jetpack Compose 构建，支持 Tailscale 尾网直连与**应用内流式 OTA 检测升级**。
- **多级缓存与低延迟传输**：后端启用 SQLite `WAL` 16MB 页缓存、批量视图查询、静态与接口 `ETag 304` 协商缓存及 `Gzip` 压缩；移动端具备 `0ms` 本地快照冷启动、`RGB_565` 内存 LRU + `96MB` 磁盘双级图片缓存。

### 5. 安全边界与平台自迭代底座
- **最小权限与凭据脱敏**：分离只读令牌与执行令牌，日志流自动拦截并脱敏各类 API Key、Bearer Token 与私钥。
- **沙箱隔离与平滑热重载**：代码类任务运行于独立 Git Worktree；平台自迭代支持落仓前单测门禁拦截、静态资源热推送与活跃任务排空重启（WebSocket `1012/hello` 协议自动重连）。

---

## 🎯 典型使用场景

| 场景 | 痛点解决与工作流闭环 |
| :--- | :--- |
| **跨设备移动研发指挥** | 离席或外出时在手机端通过 Tailscale 建单派发，由 DSH / Claude 编码、Codex 在只读沙箱做代码审查，手机端直接查看 Diff、日志与 AI 裁决建议并完成验收。 |
| **多平台额度统筹与临期消纳** | 集中观测各订阅窗口余量与即将过期的模型体验包，点击临期卡片一键预填匹配任务定向消耗，既避免体验包过期作废，又杜绝受限回退误扣主力额度。 |
| **AI 视觉多路出片与品控归档** | 上传人物参考图发起多通道对比生成或指派远端协同操控 Flow / Gemini 浏览器出片，由负责人自动给崩脸、手脚关节异常废片打 `0` 分，在全屏灯箱中挑片并按标准命名一键归档。 |
| **远程 GPU / 浏览器异构协同** | 通过飞书回执与本地信箱协议调度远端协同节点执行 ComfyUI 渲染或浏览器间接任务，全流程追踪状态并强制核验回收产物后再放行验收。 |

---

## 🏗️ 系统架构

```mermaid
flowchart LR
    subgraph Clients["双端交互层"]
        Web["PC / 移动 Web 工作台<br/>(零构建 ESM + WS 实时流)"]
        App["Android 原生客户端<br/>(Jetpack Compose + Tailscale OTA)"]
    end

    subgraph Hub["Agent Console Hub (Node.js 22 零依赖中枢)"]
        Router["动态路由与巡检引擎<br/>(价值分档 / 临期直调 / 当日避让)"]
        Collab["协同与门禁状态机<br/>(父子拆分 / 双盲二审 / 产物核验)"]
        Media["视觉品控与归档流水线<br/>(安全下载 / 负责人评图 / 规范归档)"]
        DB[("SQLite WAL 账本<br/>任务 · 事件 · 额度 · 资产")]
    end

    subgraph Executors["多模态受控执行层"]
        CodeAgents["研发与文本通道<br/>DSH · Codex · Gemini · Claude · Grok"]
        ImageAPIs["云端视觉通道<br/>CloudBase 混元 · 百炼图像/视觉"]
        RemoteNode["远端异构协同通道<br/>飞书协同 · 远程 GPU · Flow/Gemini 浏览器"]
    end

    Web <-->|"HTTP ETag/Gzip + WS"| Hub
    App <-->|"Tailscale 内网直连"| Hub
    Router <--> DB
    Collab <--> DB
    Media <--> DB
    Hub --> CodeAgents
    Hub --> ImageAPIs
    Hub <-->|"信箱协议 / 飞书回执"| RemoteNode
```

**核心任务状态流转**：`待分派` → `执行中`（支持 `已暂停` / `已终止`）→ `待对账 / 待审查` → `待验收`（自动触发负责人视觉打分或代码二审）→ `已通过`（或 `打回重做` 重新派单）。

---

## 🚀 开箱即用快速开始（Human & Agent Friendly）

### 一、明确边界：必要环境 vs 可插拔选配模块

| 维度 | 项目 | 是否必需 | 说明 |
| :--- | :--- | :--- | :--- |
| **必要条件** | **Node.js `>= 22.13.0`** | **必须** | 使用内置 `node:sqlite` 与原生 `fetch`，**Hub 零第三方 npm 依赖，无需编译原生模块** |
| **必要条件** | **`hub/config.json` (`0600`)** | **必须** | 执行 `npm --prefix hub run setup` 一键自动生成（默认开启 `clean` 零预置干净资产台账） |
| **必要条件** | **Git CLI** | **代码任务必须** | 用于创建隔离 Git Worktree（`agent-task/<id>`）与自动落仓；纯文本/调研任务无 Git 也可运行 |
| **必要条件** | **任一智能体执行来源** | **四选一** | ① **外部/个人智能体经内置 MCP 领单回执（零网关、零 API Key 开箱即用）**；② `directProvider` OpenAI 兼容直连；③ 自定义 CLI/Webhook 个人智能体；④ 本机 CLI / Magpie 网关 |
| **可插拔选配** | **飞书 / 通用 Webhook** | 选配 | 不配即静默；按需配置飞书双向协同或 `Slack / Discord / 企微 / 钉钉 / JSON` 告警 Webhook |
| **可插拔选配** | **Magpie 额度网关 (`:3425`)** | 选配 | 不装即使用本地 SQLite 配额账本与 MCP/直连；安装后解锁多渠道实时窗口保护与短期 Key 核销 |
| **可插拔选配** | **配额账号与外部资产** | 选配 | 支持按需增删自定义配额账号（`/api/quotas/accounts`）与云资源包（`/api/assets`） |
| **可插拔选配** | **Tailscale / Win 节点 / Android** | 选配 | 单机默认仅监听 `127.0.0.1:42861`；跨设备与远程 Windows 算力按需开启 |

---

### 二、人类用户 3 步接入

```bash
# 0. 克隆公开仓库
git clone https://github.com/wgytcdx/agent-console-oss.git && cd agent-console-oss

# 1. 一键环境自检并自动初始化 0600 私密配置（随时可跑 npm --prefix hub run doctor 复检）
npm --prefix hub run setup

# 2. 启动控制台（默认监听 http://127.0.0.1:42861，首次打开输入本机 hub/config.json 中的 token 配对）
npm --prefix hub start

# 3. 一行命令把内置通用 MCP 协作服务挂载到你的智能体（支持 stdio 与 HTTP POST /mcp 双传输）
claude mcp add agent-console -- "$PWD/hub/scripts/node22" "$PWD/hub/scripts/mcp-server.mjs"
```

> 打开 Web 控制台后，点击右上角 **「🧭 接入与插件」** 即可查看实时环境自检、一键复制 Cursor / Codex / HTTP MCP 配置片段，或在线注册你的个人智能体。

---

### 三、智能体一键接入提示词（直接复制粘贴给你的 AI 智能体）

不想手动翻文档？把下面这段提示词直接粘贴给你的 **Claude Code / Codex / Cursor / Antigravity / OpenClaw**：

```markdown
请帮我初始化并接入本地的 Agent Console（仓库路径：`<替换为你的本地克隆路径>`）：
1. 先阅读根目录 `llms.txt` 与 `docs/agent-onboarding.md`，了解必要环境与 MCP 工具；
2. 运行 `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` 完成环境自检与 `0600` 私密配置初始化；
3. 若 `http://127.0.0.1:42861/health` 未响应，在后台启动 `npm --prefix hub start`；
4. 挂载 `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs`（或连接 `POST http://127.0.0.1:42861/mcp`），调用 `console_onboarding_status` 向我汇报就绪状态，并按需用 `plugin_manage` 将你注册为我的个人智能体执行器（严禁在对话中输出明文 Token 或 API Key）。
```

> 更多场景提示词（**个人智能体 Worker 领单、总控拆单指挥官、纯 MCP 双盲方案 + 只读代码二审、本地 Ollama 接入**）详见 **[开箱接入指南与智能体提示词库](docs/agent-onboarding.md)**。

---

### 四、测试与构建校验
```bash
# 运行 Hub 全量端到端与回归测试套件（隔离沙箱数据库，不影响正式账本）
./hub/scripts/node22 --test hub/test/*.test.mjs

# 运行 Android 单元测试并构建 Debug APK
cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon
```

---

## 📂 目录结构与文档索引

```text
agent-console/
├── hub/                        # Node.js 22 零外部依赖核心中枢
│   ├── src/                    # 路由调度、协同状态机、额度探针、生图评图、Web 看板源码
│   ├── scripts/                # launchd 常驻脚本、Node 22 入口、配对与巡检工具
│   └── test/                   # 单元、冒烟门禁与 HTTP/WS 端到端集成测试
├── android/                    # Jetpack Compose 原生 Android 客户端
│   └── app/src/main/java/      # 任务工作台、全屏画廊灯箱、额度看板、OTA 升级模块
├── win-worker/                 # Windows 零依赖尾网常驻执行与桌面构建节点
├── docs/                       # 架构规范、部署配对与远端异构通信协议文档
├── TASK_LIFECYCLE.md           # 任务全流程场景、参与方默认模型与全分支全景（开发前必看·开发后同步更新）
└── AGENTS.md                   # 项目级 AI 协同、流程文档同步与版本发布规范
```

| 专题文档 | 说明 |
| :--- | :--- |
| [English Documentation (`README.en.md`)](README.en.md) | Full English README covering architecture, quick start, MCP onboarding, and features |
| [全功能实机演示与产品宣传手册](docs/product-showcase.md) | **直观速览**：10 幕 `@2x` 真实运行高清截图，完整覆盖双盲二审、Git Diff、视觉品控灯箱、多档额度、RSI 巡检、双端农场与插件中心 |
| [开箱接入指南与智能体提示词库](docs/agent-onboarding.md) | **推荐首读**：必要环境 vs 选配组件清单、3 步快速接入及 **6 段即粘即用智能体接入提示词** |
| [可插拔与组件化架构手册](docs/pluggable-architecture.md) | Agent、个人智能体、飞书/Webhook、额度网关、配额账号与外部资产全模块插拔配置参考 |
| [LLM & Agent 机器索引 (`llms.txt`)](llms.txt) | 面向 AI 智能体快速检索的仓库结构、双传输 MCP 协议与 19 个工具速查表 |
| [任务全流程处理场景与分支全景](TASK_LIFECYCLE.md) | **开发前必看 · 开发后必核**：从新建任务到完成到编译的全参与方（含默认模型）与全部分支表格 + 思维导图 |
| [Hub 运行与脚本说明](hub/README.md) | 服务端启动参数、合并/发布检查清单、辅助脚本与本地运行数据目录结构 |
| [Android 工程说明](android/README.md) | 移动端编译环境、包结构与签名校验说明 |
| [系统架构与接口契约](docs/architecture.md) | 任务状态机、REST / WebSocket 协议与计量对账细节 |
| [部署、Tailscale 与配对指南](docs/deployment.md) | 尾网配置、双级令牌轮换与 LaunchAgent 运维 |
| [开源发布核对](docs/open-source-release.md) | 公开历史审计、凭据轮换、第三方许可与发布前门禁 |
| [Android 真机验收清单](docs/android-real-device-acceptance.md) | USB、Tailscale、HTTPS 配对、OTA 与断网恢复验收 |
| [远端异构文件与回执协议](docs/alice-protocol.md) | 本地收发件箱、远程 GPU `exec_*` 协议与幂等版本控制 |

---

## 🤝 社区与致谢

- **完整开源协议**：本项目基于 [MIT License](./LICENSE) 完整开源（包含 `hub` 核心中枢、Web 工作台、`win-worker` 节点与 `android` 原生客户端全部源码），无未开源模块。
- **社区认可与致谢**：本项目认可并支持 [LINUX DO](https://linux.do) 社区的开源分享精神，感谢社区与各位佬友提供的技术交流与反馈平台。

---

## Changelog

> 后续每次版本变更均在此处简要记录核心更新。

- **v0.13.0 安静版视觉改版：降噪状态色、去嵌套边框、统一线性图标（Web & Android Build 54）**（2026-12-05）
  - **正常不说话，异常才说话**：Codex 主题强调色改为中性灰白，与「成功绿」彻底分离；就绪/充足/通过/在线等常态改为圆点 + 灰字，只有「需要你处理」（橙）与「错误」（红）保留无描边的柔和色块；额度进度条健康时为中性灰，低余量才着色。
  - **层级靠留白而非描边**：验收区、裁决区、协作流水线、交付包等去掉彩色外框与渐变底，改为左侧色条与分隔线；去除全部发光阴影；同一决策区只保留一个实心主按钮。
  - **字体与图标**：等宽字体仅用于哈希、路径与模型 ID，时间与用量改为等宽数字；界面中的 emoji 统一替换为 16px 线性 SVG 图标，窄屏顶栏次要按钮仅显示图标；Android 端同步调色板与状态标签规则。
- **v0.12.7 PC / 手机双端视觉走查修复：额度卡片叠压、详情操作栏窄屏溢出与新建任务细节（Web & Android Build 53）**（2026-12-05）
  - **修复额度卡片内容叠压（PC + 移动 Web）**：`v0.12.4` 给 `.card` 加的 `contain:layout` 使 `aligned-card` 的 `subgrid` 失效，配额窗口、重置时间与标签互相覆盖；现对齐卡片豁免布局隔离并补回归测试。
  - **窄屏溢出与细节**：任务详情「执行者 / 节点 / 模型」改为成组换行、≤640px 单列铺满，消除横向滚动及由此导致的新建弹窗偏移；新建任务输入框恢复内边距；巡检 RSI 长标签可换行；Android 新建任务「即跑」移入自动换行首行，底部按钮在 360dp 真机宽度下不再裁切。
- **v0.12.6 Android 移动端样式优化：新建任务工具栏防溢出、模型选择弹窗与待我处理紧凑化（Android Build 52）**（2026-12-05）
  - **新建任务工具栏不再裁切**：执行者/模型/节点/项目一行改为自动换行布局并限制长模型名宽度，修复「选择项目」被挤成空胶囊；底部操作行左侧可横滑、「创建并开始」始终完整可点。
  - **模型选择改为分组弹窗 + 「待我处理」紧凑化**：长模型列表改为按 provider 分组、可筛选、带选中勾的弹窗，默认项拆为主/副标题不再折行；首页行动条缩短标签并收紧胶囊尺寸，由 3 行降至约 2 行。
- **v0.12.5 开源环境零耦合加固：跨版本 Node/CLI 动态探测、纯净空 HOME 单测隔离与 CI 审计门禁补齐（Web & Android Build 51）**（2026-12-05）
  - **解除本机 Node 补丁版本与安装路径硬编码**：`dsh-run.mjs`、`agy.mjs`、`self-iterate.mjs` 与 `sandbox-policy.mjs` 全面切换为跨版本动态探测（兼容 `PATH`、任意 `nvm v22+`、`Homebrew`、`volta`、`~/.local/bin` 与 `AGY_BIN` / `DSH_BIN` 覆盖），消除对特定 `.nvm/versions/node/v22.22.2` 目录的隐式假设。
  - **补齐纯净无配置 `HOME` 环境单测确定性与 GitHub Actions 门禁**：`image-eval.mjs` 在未检测到本地 Magpie `gateway.json` 时跳过网关临时 Key 申请；`.github/workflows/ci.yml` 补充 Ubuntu `ffmpeg` 保障、`win-worker` 单测与 `release:check` 版本/公开隐私审计门禁，并修复 `oss-sync.mjs` 顶层空目录清理。

- **v0.12.4 全栈六维深度性能优化：毫秒级任务视图、首屏关键路径直出与有界内存治理（Web & Android Build 50）**（2026-12-05）
  - **服务端资源与接口耗时数量级压缩**：修复 `Dispatcher.view` 在命中终态缓存前调用 `taskChecks` 与重复派生 Git 子进程的瓶颈，支持完结态双盲/二审任务进入 `settledViewCache`；新增基于 SQLite `total_changes + data_version` 的全表变更指纹、`views()` 批量预载与 JSON 序列化缓存、纯 JS `.git/HEAD` / Worktree 元数据快速核验及 `Brotli (br)` 静态预压缩与动态异步压缩，实测 165 任务压测集 `GET /tasks` 稳态 P50 由 `2021 ms` 降至 `1.50 ms`（`GET /tasks/:id` P50 由 `167.18 ms` 降至 `0.68 ms`）。
  - **前端首屏耗时、DOM 渲染与 CSS 布局隔离优化**：HTML 新增 `modulepreload` 预加载，`doRefreshAll` 首屏按当前激活视图拆分关键路径优先渲染任务树、消除等待后台额度接口导致的队头阻塞（实测首屏任务列表可交互耗时由 `2111 ms` 降至 `59 ms`）；卡片点击、键盘巡检与队列切换升级为 `O(1)` 原位激活切换并引入列表签名跳过无变化重排，同步补齐 `.card` / `.git-tree-panel` 等 `contain: layout style` 与折叠区 `content-visibility: auto`。
  - **前后端全链路有界内存治理**：为 `diffCache`、`diffDetailCache`、`settledViewCache`、`manifestCache`、`sourceCheckCache`、`jobReplyCache`、`gitStateCache`、`headCache`、`dynamicCompressedCache` 以及前端 `detailUiState`（`BoundedMap`）与 `thumbImgPool`（淘汰离屏节点时主动释放解码位图 `src`）建立严格容量上限，彻底根治长稳运行内存线性增长。

- **v0.12.3 增补「黄金六件套」完全体协同架构指南与宣传手册深化（Web & Android Build 49）**（2026-12-05）
  - **在首页与核心文档系统阐述完全体六位一体协同范式**：在 `README.md`、`docs/product-showcase.md`、`docs/agent-onboarding.md` 与 `docs/pluggable-architecture.md` 补齐「多 Agent（任务处理）+ 个人 Agent（盯进度与分配）+ 飞书（运维告警提醒）+ 多端（Mac/Win/手机）+ Tailscale（私域组网）+ Magpie（聚合各类 API 与免费额度）」完整协同拓扑、分工矩阵与分阶段演进路线。

- **v0.12.2 全功能实机演示图集与产品宣传手册、Mac 节点主机名掩码配置（Web & Android Build 48）**（2026-12-05）
  - **新增 10 幕 `@2x` 高清实机演示图集与《产品宣传手册》**：落地 [`docs/product-showcase.md`](docs/product-showcase.md) 与 `docs/images/showcase/*.webp` 全套实机渲染截图，并在首页 `README.md` 嵌入主视觉与 2×2 核心特性画廊，直观呈现三色血缘树、双盲二审 DAG、Worktree Diff、多通道视觉品控与全屏灯箱、多档实时额度、RSI 秘书简报、Mac+Win 算力农场与 4 驱动个人智能体中心。
  - **新增 Mac 节点展示主机名可配置覆盖与公开审计增强**：`nodes.mjs` 支持通过 `nodes.mac.name / hostname` 自定义或脱敏展示本机节点名称，`audit-public-history.mjs` 同步扩充设备主机名摘要指纹校验。

- **v0.12.1 全栈角色与账户标识彻底中性化、实例级自定义命名隔离与根路径/多实例启动体验优化（Web & Android Build 47）**（2026-12-05）
  - **全栈清理用户自定义角色与私密账户名**：将代码库、Web 工作台、Android 客户端、SQLite 默认种子、图标资源（`remote.png` / `ic_agent_remote.png`）与飞书通知模块（`feishu-notify.mjs`）中的所有个人自定义命名统一收敛为通用中性默认值（`admin` / `管理员`、`DSH`、`本机 Codex`、`远端协同`、`codex-sub`、`codex-pool`、`remote-collab`），个人自定义昵称与凭据路径完全收口至本地 `.gitignore` 隔离的 `hub/config.json`（`identityLabels` / `feishu`）。
  - **升级公开历史门禁审计（`audit-public-history.mjs`）**：基于零明文泄露的摘要指纹与 `.ossignore` 过滤机制拦截自定义代号、内网标识与个人路径回流，确保公开镜像仓全量 Git 历史与文件树零私人自定义名称。
  - **完善根路径访问与跨版本 Node 启动引导**：`GET /` 直接呈现工作台首页、按监听端口隔离本地会话 Cookie（`console_exec_<port>`）、新增 `run-node22.mjs` 自动寻址 Node 22+ 并静默实验性警告，启动后直接输出可点击控制台与 HTTP MCP 地址。

- **v0.12.0 开箱即用可插拔架构升级、双传输通用 MCP 协作总线与人机双友好接入向导（Web & Android Build 46）**（2026-12-04）
  - **抽取通用双传输 MCP 协作与执行总线（`POST /mcp` + `stdio`）**：新增 `hub/src/mcp-server.mjs` 与 `hub/scripts/mcp-server.mjs`（19 项工具 + 4 项提示词 + 2 项资源），将双盲方案比选、方案融合、Git Diff 只读代码二审、第三方裁判及智能体领单/报进度/门禁提问/交单全链路标准化为 MCP 协议，彻底解除多智能体协作对本地私有 CLI 或网关的依赖。
  - **全模块可插拔与个人智能体注册体系**：新增 `plugin-registry.mjs` 与 `webhook-notify.mjs`，支持运行时热插拔内置角色与注册 4 类个人智能体（`mcp-worker` / `openai-compatible` / `cli` / `webhook`），支持 `externalAssets.seedPreset="clean"` 零预置干净台账、自定义配额账户增删及 `Slack / Discord / 飞书 / 企微 / 钉钉 / JSON` 通用告警 Webhook。
  - **落地环境自检向导、看板接入面板与人机双友好文档库**：新增 `npm --prefix hub run setup` / `doctor` 环境自检初始化工具、Web 顶部「🧭 接入与插件」三页签引导弹窗，以及 `docs/agent-onboarding.md`（含 6 段即粘即用智能体提示词）、`docs/pluggable-architecture.md` 与 `llms.txt`。

- **v0.11.5 开源上架全闭环：免网关直连开箱模式、队列/死信治理与双轨发布体系（Web & Android Build 45）**（2026-12-04）
  - **新增路线 B 免私有网关 OpenAI 兼容直连模式与跨平台探测**：落地零外部依赖 `direct-openai.mjs` 工具循环执行器与 `hub/config.example.json` 模板，未安装 Magpie 网关时配置 `OPENAI_API_KEY`（或 `directProvider`）即可跑通「隔离 Git Worktree 编码 → `codex-review` 只读二审 → 单测门禁自动落仓」全闭环，并补齐 Linux/macOS `PATH` CLI 与 `tailscale0` 网卡自动探测。
  - **合入身份标签中性化与队列/死信治理升级**：新增 `identity.mjs` 可配置中性展示名与 `dot.isolated` 宿主隔离配置开关；升级 `dispatch_queue.detail` 持久化、实时排队优先覆盖历史中断、精确模型/资产路线额度出队核验、自清理 `409` 防误入队、统一恢复元数据及对齐 `v0.11.3` 五级语义色的 Web/Android `死信待重投` 一键重投入口。
  - **构建本地开发版 ↔ 纯净开源发布版同源双轨同步门禁**：彻底清零主干硬编码个人邮箱与内网尾网 IP（改为实例配置自动注入），新增 `oss-sync.mjs` 一键增量同步、`generate-oss-icons.mjs` 原创 MIT 几何通道图标生成及覆盖路径/密钥/隐私标识的增强版 `audit-public-history.mjs` 上架门禁。

- **v0.11.4 Google AI Ultra(20x) 实时额度接入与无额度/过期账户治理（Web & Android Build 44）**（2026-12-04）
  - **接入 Google AI Ultra(20x) 付费首档与双源实时额度同步**：恢复 `paidOrder.antigravityUltra`（付费首档 `rank = 0`），打通 `agy-powertools` 本地采样缓存（`400ms` 文件变更监听）与 `agy -p /usage` 零 Token 探针双源同步，准实时呈现 `Gemini · 5 hours / 7 days` 与 `Claude & GPT · 5 hours / 7 days` 四窗余量及重置时间，联动 `agyGate` 窗口保护与充裕升档。
  - **升级额度管理自动过滤与双端展示归一化**：`quota-tiers.mjs`、Web 端与 `external-assets.mjs` 自动剔除零现金余额（`0 CNY/USD`）、非周期额度归零、Magpie 停用无余额渠道、已下线残余小额与已到期外部资产（周期重置窗口与有真实余额渠道正常保留）；Web 端 Antigravity 卡片采用 `2×2` 双列仪表对齐同行高度，Android 端同步支持四窗池与传统双模型窗口自适应解析（Build 44 OTA 就绪）。

- **v0.11.3 双端控制台 P0 展示重构（Web & Android Build 43）**（2026-12-04）
  - **全局「待我处理」行动条与 5 级语义色对齐**：Web 与 Android 首页统一聚合门禁待确认、待验收、异常、巡检待确认、48h 临期额度与节点离线并支持一键直达；统一 `需处理 / 异常 / 运行中 / 等待中 / 已完成` 五级语义着色消除黄色过载。
  - **工作台平铺/分组切换、详情决策置顶与手机端分页**：工作台新增「平铺 / 分组」切换（默认平铺，分组内保持最新时间倒序）；详情页将门禁提问卡与待验收操作置顶去重；手机 Web 端拆分列表/详情独立视图（支持系统返回恢复滚动位置）并将多行筛选收折为单行。
  - **巡检建议前置、额度默认聚焦与 Android 巡检 Tab**：巡检页将可执行建议与临期提醒移至 RSI 诊断之前，RSI 提议展示前 3 条并按类别折叠其余项；额度页切换为资源余量 KPI 并默认折叠充裕/长期资产与非付费常规渠道；Android 新增「巡检」Tab（Build 43 OTA 就绪）。

- **v0.11.2 工作台纯前端视觉精修**（2026-12-04）
  - 降噪：筛选框、弹窗、通知/头像下拉与门禁提问卡去掉强调色粗描边，改为中性边框 + 主题化阴影；状态灯由外发光改为柔和光环，内部分隔线统一为 `--bd-soft`。
  - 交互：任务卡 hover 去除位移抖动并在触屏设备不再"粘住"，静态容器不再响应 hover，输入框补齐 hover/禁用态，统一焦点环 `--ring`，弹窗与下拉面板加入轻量进入过渡（尊重"减少动效"）。
  - 层次：浅色模式卡片/表格/导航补充静息阴影，主题化细滚动条与选区色，登录/启动卡片居中，农场页标题与子 Tab 选中态间距和指示更清晰。

- **v0.11.2 移除 Google Ultra 付费会员与 Magpie 供应商额度准实时同步**（2026-12-03）
  - 移除 `Google AI Ultra` 付费会员档位配置与关联资产（清理 `quota-policy.mjs` `paidOrder.antigravityUltra`、`quota-tiers.mjs` Ultra 分类、外部资产 `google-ultra-flow` 种子与既有库记录，将 `colab-pro-plus` 归属调整为 `google-colab`，同步清理节点与路由层 Ultra 文案）。
  - 升级 `MagpieSource` 为权威实时对齐模式：实时拉取 `/v1/magpie/quotas` 时不再从历史 `quotas.json` / `quota-history.json` 复活已移除账号与空占位项，保留 `spans` 池分类并放宽厂商诊断错误截断上限至 320 字。
  - 实现供应商额度与 Magpie 准实时同步：将网关快刷新节流缩短至 `3s`、后台轮询缩短至 `15s`（外部 API 探针解耦为 `120s`），新增 `~/.config/magpie` 文件变更 `400ms` 防抖监听、任务结算后自动触发及 WebSocket `quotas_updated` 增量推送，Web/Android 双端自动无感刷新最新额度。
- **v0.11.2 开源发布基础设施补齐**（2026-12-03）
  - 新增 MIT 许可证、贡献指南、安全策略、行为准则、第三方许可清单和 GitHub Actions，统一 Node.js 22.13.0 测试与 Android 单元测试入口。
  - 清理已跟踪的运行日志、SQLite 台账和交付快照，新增公开历史审计脚本与 Android 真机验收清单。
  - 审计脚本只报告目标 revision 中仍存在的敏感文件，删除提交不会产生路径误报。

- **v0.11.1 工作台任务列表统一改为最新时间倒序置顶**（2026-12-03）
  - 移除工作台「工作队列」按紧急度分桶强排逻辑，全队列（工作队列 / 历史归档 / 全部）统一按任务最新时间倒序（`updated_at` / `created_at` 降序）排列，确保新建与刚有最新进展的任务始终置顶。
- **v0.11.1 工作台样式对齐修复与额度台账翻页**（2026-12-03）
  - 修复工作台左侧 `.wb-filter-box::before` 遮盖自身顶部边框导致的双栏顶部视觉错位与微调详情卡顶内边距；为农场页 `#nodes-status-section` 补齐底边距消除与下方组件卡片紧贴问题。
  - 为实时额度页「节点 × Agent 双维度用量台账」与「最近运行与对账」新增完整分页控制栏（支持首页/上下页/末页、紧凑页码跳转与每页条数切换，轮询刷新自动保持当前页码）。
- **v0.11.1 实时额度与外部资产自动清除过期失效项**（2026-12-02）
  - 实时额度快照（`MagpieSource.publicSnapshot`）与看板前端自动清除已到期套餐、过期赠包批次、非付费登录失效/不健康账号及已停用无余量渠道（严格保留全部付费会员与健康渠道），同步将筛选标签收敛为「临期优先 / 其他渠道」并在顶部展示已清理计数。
  - 外部资产接口 `GET /api/assets` 默认自动过滤已过期及非周期耗尽体验包（支持 `?include_expired=1` 查全量台账），同步覆盖 Web 看板与 Android 客户端展示。
- **v0.11.1 工作台异常单去红降噪与三框合一诊断卡**（2026-12-02）
  - 重构任务详情上半屏状态区为《运行收敛诊断卡》（`.detail-unified-diag`）：将核验清单、阻塞/中断说明与最新事件时间线入口三框合一，告警正文由整句标红恢复为清晰主文字色（仅保留左侧细色线与状态微签定性），消除重复框体与满屏红字焦虑。
  - 收束详情顶栏与全局辅件色彩噪音：顶栏仅保留单枚核心状态签着色，节点、归因与外网门禁收归低调蓝灰胶囊（`.tag.s-calm`），右上角消息未读角标切换为主题强调色；同时修复流水线第 1 步「立项分派」在执行中断单上被连坐标红的问题。
  - 精简左侧任务列表视觉负担：未选中卡片默认收起第 3 行阻塞横条（仅当前选中卡展开次要色单行摘要），并将「已通过但落仓/编译受阻」卡片的首行状态签统一对齐为 `待落仓` / `编译待修` / `部分发布`，消除顶绿底红的语义冲突。
- **v0.11.1 异步静默合入编译发布与结果通知（Android Build 42）**（2026-12-02）
  - 重构 `POST /tasks/:id/land`、`/release` 与 `landTaskWorktreeAsync`：`land` 默认改为毫秒级异步投递（保留 `wait=true` 兼容），单测门禁、Chrome CDP 页面冒烟与 Git 合入全面切换为异步子进程执行，彻底消除确认弹窗长时间转圈与 Hub 事件循环阻塞。
  - 升级双端静默执行体验：点击「确认后台静默发布」或「验收并后台静默发布」后立即关闭弹窗、运行期零弹窗打扰，列表运维徽章（`后台静默发布中`）与详情横幅按 `test / merge / build / push` 静默展示实时阶段。
  - 补齐发布完成/部分完成/阻断双通道通知：通过 WebSocket 发布事件实时直推 + 轮询里程碑去重，在发布结束时主动触发 Web 右上角带「查看」按钮的 Toast、`🔔 消息` 未读记录、失焦/切后台时的系统原生桌面通知及 Android 高优 `App_Push` 系统通知（附提交号与构建包摘要）。
- **v0.11.1 隔离 Worktree 构建单测门禁、产物归位与沙箱工具链修复**（2026-12-02）
  - 修复 Node/Vite 工程在全新 Git Worktree 落仓前因未检出 `node_modules/` 与 `dist/` 导致构建产物断言单测（`ENOENT`）误阻断合入的问题：`runWorktreeTestGate` 与 `runWinTestGate` 在依赖清单未变时临时挂载源仓 `node_modules`（或回退 `npm ci`），优先执行构建集成测试 `test:integration`，或在 `npm test` 缺失 `dist/` 时自动前置执行 `build` / `build:mock`，并在 `finally` 无痕清理临时软链与 `dist/`。
  - 新增落仓前未跟踪工作区产物归位保护：执行器在隔离 Worktree 内误写的未跟踪 `repository/outputs/*` 及根级 `TASK.md / PROGRESS.md / REPLY.md` 在 `git add -A` 前自动迁回任务工作区 `outputs/` 并同步重写 `task.artifacts`，防止验收报告/补丁污染目标业务仓库主干或在回收 Worktree 后丢失。
  - 补齐 Mac `Seatbelt` 沙箱 `/usr/local`、Node 22 工具链与源仓 `node_modules` 只读访问路径，消除沙箱内调用 `/usr/local/bin/npm` 时的 `EPERM` 读取限制。
- **v0.11.1 工程级 RSI 系统自检周报与秘书简报闭环**（2026-12-02）
  - 新增零依赖 RSI 结构化诊断与立项引擎（`hub/src/rsi.mjs`）：按 1~90 天窗口只读聚合主单吞吐与一次通过率（剥离受管协作子任务）、全量七分类失败、二审阻断/打回根因聚类及去重避让热点，按客观阈值生成带 `proposal_key` 的自演进提案；提供 `GET /api/console/rsi` 与 `POST /api/console/rsi/create-task`（事务级未完结幂等防重，固定绑定 `agent-console` 落「待拆解」，严禁静默改策略）。
  - 新增秘书简报接口（`GET/POST /api/console/secretary/brief`）并集成每日 `16:00` `Sweep` 巡检精简 RSI 健康摘要与 `FeishuNotify` 飞书可选推送（未配置优雅降级 `notified: false`），同步扩展 `dot-console.mjs`（`rsi` / `rsi-task` / `brief`）与 `dot-mcp-server.mjs`。
  - Web 工作台巡检页新增清爽的「系统自检（RSI）与秘书简报」面板（七分类健康条、一屏简报、刷新/推送与提案一键确认立项），补齐 `hub/test/rsi.test.mjs` 与 Chrome CDP 真点冒烟校验。
- **v0.11.1 双轨分流、行内血缘树与零现金整理标题**（2026-12-02）
  - 任务列表新增「我的 / 系统 / 全部」互斥计数分流（默认聚焦「我的」）与「全部折叠」，后端持久化 `created_by` 并自动迁移历史 `sweep` 派生单归属。
  - 主任务行内支持展开分色垂直血缘树（青蓝方案/汇总、翠绿拆分/扇出、琥珀橙审查/裁判），直观展示轮次与 `✓ 已查`/阻断徽章，点击节点直达详情与 `REPLY.md`。
  - 新增单条与批量 `✨ 整理标题` 接口、Web 入口及本机 Codex CLI/MCP 命令：严格仅用已验证零现金 DSH 免费池或本地确定性规则兜底，留痕 `spec.original_title` 且不递增 `status_version`。
- **v0.11.1 前端冒烟门禁**（2026-12-02）
  - Dashboard 改动合入前用零依赖 Chrome CDP 配对并点击新建任务、主导航、筛选和任务详情。页面异常阻断合入，环境受限时记录跳过，通过后点亮「已点过」。
  - `node hub/scripts/smoke-gate.mjs` 默认包含页面实测，支持 `--skip-ui`。也可单独执行 `node hub/scripts/ui-smoke.mjs`。
- **v0.11.1 任务卡片更新**（2026-12-02）
  - 任务接口与 Web 列表卡片显示隔离副本、只读审查、热更新、重启和发布结果，执行者与子任务入口显示运行状态点。
- **v0.11.1 维护更新**（2026-12-01）
  - Win 派单支持同步 Hub 本地仓库，接单前校验 Git 基线、包摘要与工作树清单。Win Codex 可向任务工作区写入产物和门禁文件，已批准的外网门禁同步开放 shell 出网。
- **v0.11.1**（2026-12-01）
  - **新增本机 Codex（`agent id: dot`）执行者与负责人全栈支持（Android Build 41）**：Hub、Web 工作台与 Android 客户端同步接入 Mac 本机原生 `~/.codex` 实例（完整继承本机配置、记忆、技能与模型目录，默认 `auto/gpt-6.2-sol`，独立 `dot = 3` 并发池），支持任意本地 Git Worktree 代码研发与无仓库跨工程编排，保留原有受控沙箱 `codex` 100% 兼容。
  - **授予本机 Codex 接口控制台 100% 全量调用权限与专属工具链**：自动签发 `0600` 专属全权限令牌 `hub/data/dot-auth.json`（全脱敏保护，操作事件与策略变更精确记录 `actor = dot`），放行全部读写、任务编排、审批落仓、策略配置、智能巡检、热重载 HTTP 接口与 `/events` WebSocket 流；配套落地零依赖 `hub/scripts/dot-mcp-server.mjs`（已注册至 `~/.codex` 全局 `agent-console` MCP）、`hub/scripts/dot-console.mjs` 免确认 CLI 与专属技能，并同步更新 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md)。
  - **修复 `Antigravity CLI 1.5+` 登录核验误判、只读沙箱嵌套冲突并补齐源码走查与分支恢复门禁**：`createAgyAuthHealth()` 在旧子命令不受支持时自动回退零消耗只读 `-p /usage --output-format json --log-file <tmp>` 探针并细分五类认证门禁（`AGY_CLI_MISSING` / `AGY_AUTH_UNREADY` / `AGY_ACCOUNT_MISMATCH` / `AGY_AUTH_INCOMPATIBLE` / `AGY_AUTH_TIMEOUT`）；消除 `codex-plan`/`codex-review` 内外双层 `sandbox-exec` 嵌套报错并补齐「未查源码严禁当成走查完成」门禁（`sourceInspectionBlock`）、「未启动分支一键单路恢复」入口以及 `build.head` 进程内存版本诚实标识。
- **v0.11.0**（2026-12-01）
  - **派单、弹性门禁与队列治理**：手动暂停持久化，Antigravity 校验真实认证和健康状态，额度队列保留并按窗口恢复派发；新增就绪线（DoR）、失败七分类与执行器断路器、死信队列与按父任务公平轮转排队、自动化三路总闸及实施类任务空交付门禁。
  - **验收衔接、检查清单与冒烟门禁**：自动流水线异常留痕，支持交付 `checks` 清单与跨任务审计映射，发布前确认目标并支持仅验收，可从已通过任务派生后续任务并带入子任务产物与完整 Markdown；新增 `smoke-gate` 四主链路冒烟门禁。
  - **全流程全景契约与交付治理**：校验远端协同媒体格式及文件路径、按任务类型动态设置超时与短期 Key 期限；落地根目录 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md) 全流程全景文档（表格 + 思维导图），并在 `AGENTS.md` 与任务派发链路注入「开发前先查看、开发后核对更新」强制规范。
- **v0.10.7**（2026-11-30）
  - **修复 `agy` 方案产物重复拼接与 `read_file` 误采**：`parseAgyOutput` 仅归集写入类工具（`write_file / edit_file`）生成的文档并忽略 `read_file` 参考文档，当最终 `result.response` 已包含完整报告时不再重复前置拼接草稿，同时在只读方案任务结束前自动归集临时目录 `outputs/` 下的文本交付物。
  - **放宽双盲方案汇总读取上限并透出真实异常（Android Build 39）**：`collaborationEvidence` 默认文本上限由 `64 KiB` 提升至 `512 KiB`（双盲汇总支持超长截断容错与首尾双保留以兼顾逐条证据和总体结论），移除 `reply()` 对读取异常的静默吞错并在汇总失败时明确透出具体原因。
- **v0.10.6**（2026-11-30）
  - **接入 ChatGPT Business（`plan=team/business`）付费会员台账与余量识别**：`magpie-sync`、`quota-tiers` 与 `sweep` 原生识别 Magpie 新增的 ChatGPT Business 账户并归入「付费会员」档位，同步提取 `providers.json` 中的 `auto-*` 路由组元数据。
  - **Codex / GPT 全链路切换至 Magpie `auto` 路由组调用（Android Build 38）**：默认及可选 Codex 路由统一改为 `auto/gpt-6.2-sol`（及 `auto/gpt-6.2-astra`、`auto/gpt-6.1-terra`），签发网关短期 Key 时不再绑定单一账号，将 Business、Plus 与组成员间的智能调度、会话保持与容灾策略全权交由 Magpie 处理，并同步适配 Mac / Win 执行端、并发池计数与双端模型展示。
- **v0.10.5**（2026-11-30）
  - **修复工作台下拉双栏高度错位与合并报错可读性**：网页工作台引入 `--wb-sticky-top` 动态视口预算使左右双栏下拉吸顶后底边始终严丝合缝对齐；重构 Hub / Win 落仓单测门禁失败摘要提取器（自动剥离冗长 `ok` 通过行，精准定位 `not ok` 失败用例、文件行号与异常堆栈，兼容结构化渲染存量历史报错），并放宽 `dsh-run` 并发测试超时阈值消除高负载误杀。
  - **补齐 DSH 执行器全链路实时日志流与进度透出**：新增 `session.v4.jsonl` 450ms 字节偏移增量监听（实时输出 `[步骤 N]` 思考、进展、文件读写、代码检索、命令执行与上下文整理轨迹并同步生成 `PROGRESS.md`）、本地中继轮次开始与 8s 长流增量心跳日志，以及 `Dispatcher` 600ms 首尾双保底日志刷新机制。
  - **任务执行清晰标注当前模型名称并支持手动指派模型（Android Build 37）**：双端（Web + Android）在任务卡片、运行态提示条、实时任务链路、详情「执行模型」指标卡与实时日志条清晰展示当前/最近执行模型；新建任务与待启动任务支持按执行者手动指派模型（各执行者默认选中模型 `value=""` 保持 100% 不变，完整覆盖 `carbon-bridge/gemini-4-carbon`、`gemini-4-carbon-high` 等网关桥与 CLI 模型）。
- **v0.10.4**（2026-11-30）
  - **落地 Mac 全屏（`1440×900`）8 项视觉体验优化并无冲突融合并发 Web 改进（`M-01 ~ M-08`）**：修复左侧栏 `calc(100dvh - 178px)` 消除双层嵌套滚动条并将 5 枚状态胶囊改为单行等分网格；任务卡片卡点升级为左侧语义色条框并自动去重 `Claude(Anti)` 行内重叠 `Anti` 角标；详情概览重构为 4 列 Bento 指标小卡与「左配置 + 右主次操作」双组派发栏（移除自动保存下拉旁冗余保存按钮）；新建任务弹窗消除水平溢出、生图抽屉改为 3 列网格、多通道对比升级为 `3×2` 网格并吸底提交栏；通知浮层放宽至 `420px` 且补齐语义圆点与紧凑时间；最近运行表任务标题修复半字硬切为标准省略号。
  - **落地安卓常规竖屏（`vivo X300 Pro · 412×915 dp`）4 项视觉体验优化（`A-01 ~ A-04`，Build 36）**：顶栏增加表面抬升与微光底部分隔线及等高矢量齿轮按钮，底部导航升级为 `Canvas` 矢量图标、活跃任务角标与 `Antigravity` 蓝紫微光胶囊；父任务卡片子任务按钮与详情入口统一接入 `tk.tagShape` 胶囊并消除行内头像重复 `Anti` 角标与仓库名截断；新建任务弹窗底部重构为竖屏双层操作栏（首行全宽可见项目选择，次行功能芯片 + 渐变提交胶囊）；农场节点心跳精简为 `HH:mm:ss` 且 Agent 状态改为 2 列紧凑网格，设置页分段控件支持全宽同心圆角。
- **Web 视觉走查**（2026-11-30）
  - 调整 Mac 新建任务、任务详情、巡检确认和节点卡布局，完善筛选空状态、会话说明、外观选中态与空消息反馈。
  - 移动 Web 首屏显示四个导航入口、两列额度概览与完整的常规任务步骤，验收控件适应竖屏宽度，用量和对账记录支持展开查看。
  - 额度卡用文字标识未知比例，平铺产物隐藏目录操作。
- **v0.10.3**（2026-11-30）
  - **落地 Mac 全屏桌面端 8 项视觉体验优化（`M-01 ~ M-08`）**：正常全功能在线时收起顶栏左上重复连接签并将右侧三枚入口（新建任务、消息、头像）统一为 `32px` 等高圆角；桌面主导航锁定单行稳态且 `Antigravity` 选中 Tab 升级为蓝紫微光胶囊；左侧筛选框吸顶常驻并紧凑释放列表视口；`≤5` 步实时任务链路弹性均分一屏全显；详情头部去重同义「待人工确认」标签并将仓库/隔离分支收纳为一键复制缩写胶囊；新建任务弹窗属性栏重构为双层对齐并消除行内小图标重复 `Anti` 角标；修复农场节点卡未定义边框变量并将实时额度统计表数值列改为千分位右对齐全屏免横滚。
  - **落地安卓常规竖屏客户端 4 项视觉体验优化（`A-01 ~ A-04`，Build 35）**：全局 `StatusTag` 接入主题令牌 `tk.tagShape`（`Antigravity` 深色下呈现 `999dp` 微光胶囊）；任务账本卡片首行消除多标签半字硬截断并为异常中断摘要增加左侧警示竖条高亮框；任务详情首屏由多行纯文本堆叠升级为 `2×2` 核心指标小卡与单行可复制折叠路径条；常规 `≤3` 步实时任务链路采用等比权重一屏完整展示。
- **v0.10.2**（2026-11-30）
  - **新增沙箱外网门禁 `ask_question` 交互审批闭环**：默认离线安全沙箱中的执行者（`Codex` / `DSH` / `Win` 节点等）判定需联网检索时可输出 `ASK_QUESTION.json` 进入「待门禁确认」并触发 Web 右上角消息与 Android `App_Push` 提醒；管理员在双端门禁确认卡片选择「通过」后按任务放开 `Seatbelt` 外网与在线检索能力并自动续跑（文件写入仍严格锁定在工作区），选择「不通过」则写入 `QUESTION_ANSWER.md` 保持离线沙箱续跑或直接打回结案。
  - **重构网页端顶部配置栏与最右侧头像分类下拉菜单**：顶部右侧精简保留「＋ 新建任务」与右侧「🔔 消息」，并在最右侧新增个人头像按钮；点击头像下拉按「账户与连接会话 / 外观与主题风格 / 交互与通知偏好」三层功能分类收纳连接身份、断开会话、界面风格、深浅模式、减少动效与桌面通知授权。
- **v0.10.1**（2026-11-30）
  - **修复 Win 执行端 Windows Node 22 子进程与进程树问题（B1 / S3）**：新增 `win-worker/src/proc.mjs`，统一对 `agy.cmd`、`npm.cmd`、`gradlew.bat` 等 `.cmd/.bat` 封装经 `cmd.exe /d /s /c` + `windowsVerbatimArguments` 与完整参数转义调用（彻底规避 Node 22 `spawn EINVAL`，普通 `.exe` 保持直调）；取消/超时时在 `win32` 下调用 `taskkill.exe /PID <pid> /T /F` 清理整棵子进程树。
  - **对齐 Win 常驻服务身份与非 GUI Git 凭据路径（B2）**：`install-win-service.ps1` 由 `-LogonType S4U` 升级为 `LogonType=Password`（通过 `Register-ScheduledTask -User -Password` 存入 Windows LSA Secrets 解锁用户 DPAPI 主密钥，保障开机无 GUI 会话下 `wincredman` 可读），并在 `setup-win-git-credentials.ps1` 与 `git-credentials.mjs` 主动拦截 `LocalSystem` / `S4U` 误配。
  - **合入主线 `cf6186c` 与 `v0.9.1`（`9b86c4d`）并修复落仓单测门禁与次要校验（B3 / S1–S5）**：按约定解清 `quota-policy.mjs`、`dispatch.mjs`、`dashboard.js`、`Pages.kt` 等合并冲突，保留 `agyGate` 门禁与 `v0.9.1` 全部体验升级；将 Hub 与 Win 落仓单测门禁 `cwd` 统一改为仓库根 `worktreeDir` 消除 `v088` 路径触发失败；同步清理 Web/Android 展示层旧名残留、对齐 `grok`/`cloudbase-image` 创建与切节点拦截、放行 Win 路径/远端 Git URL 避免被 Mac Codex 白名单误拒，并为 `node_usage_entries` 补齐查询读路径。
- **v0.10.0**（2026-11-29）
  - **通道名称与图标双端统一（纯展示层）**：Web 与 Android 共用同一套 PNG 图标资源（`远端协同` / `DSH` / `Codex` / `Antigravity` / `Gemini` / `Claude(Anti)` 加 `Anti` 角标，以及 `Grok` / `CloudBase 混元`），完全保留既有内部 agent ID、路由、历史任务与台账。
  - **Win 执行节点与三项健康检查门禁**：新增 Hub 节点注册中心与 `win-worker/` 零依赖常驻执行端（面向 `win-worker` / Tailscale `配置的 Tailscale 地址`，仅监听尾网与 Hub 同源 Token 鉴权、支持开机自启/崩溃自拉起、每任务独立工作区、`agy`/`Codex 内置 CLI 路径`/`DSH 独立实例` 与本地 `Magpie 3425` 适配）；派单前强制校验「① Tailscale 在线 ② 服务心跳新鲜 ③ 目标 Agent 及 Magpie 3425 就绪」，任一不通过自动留 Hub 排队防丢单并在恢复后续派，同时新增「节点 × Agent」双维度用量台账与双节点一致的 `BLOCKED_UNVERIFIED_QUOTA` 额度门禁。
  - **Win 自动发布闭环与非 GUI Git 凭据专项适配**：打通 Win 节点 `autoReleaseOnApprove` 及 `/land`、`/release` 手动重试（含活跃发布锁、Android Gradle / Node.js `dist.zip` / Windows 桌面工程打包回传、macOS `.app` 工程派单与构建禁落 Win 限制），并专项适配 Windows 凭据管理器（`wincredman`、`GCM_INTERACTIVE=never`、非 `LocalSystem` 用户服务会话检测与配置脚本）实现服务/SSH 非 GUI 会话可靠推送 `origin`。
- **v0.9.1**（2026-11-30）
  - 精简 `antigravity` 付费会员额度与调整农场策略：双端仅展示 `Gemini 4 Carbon` 与 `Claude Opus 5.5` 两项额度（去除思考等级后缀与冗长模型列表），Tailscale 尾网补充「Mac、安卓、Windows、远端节点」节点说明，并将四大执行池并发上限统一调整为 `3`。
  - 双端上线任务关键节点通知：网页端将全局 Toast 统一迁至右上角并新增右上角「🔔 消息」通知中心（覆盖开始执行、待验收、通过、打回、执行中断、待裁决、自动发布完成/异常，支持一键跳转与后台桌面提醒）；Android 端新增系统级高优先级 `App_Push` 通知与后台 WebSocket 守护监听，点击系统推送直达对应任务详情。
  - 优化任务卡片中断文案与 Codex 执行日志体验：自动提炼 `429` 限流等冗长网关 JSON 报错为双行内可读摘要；`codex-run` 新增 `/v1/responses` 流式响应摘要解析（输出思考、阶段进展、命令执行与文件修改轨迹及 `PROGRESS.md`），双端日志页新增 Codex 实时执行态势条并自动折叠连续多轮模型请求日志。
- **v0.9.0**（2026-11-29）
  - 开启全项目「验收通过即自动合入、自动编译打包、本机应用覆盖与 GitHub 远端推送」统一闭环（`autoReleaseOnApprove = true`）：按工程特征自动识别 `agent-console` 自迭代、Android Gradle（自动注入 JDK 21 与 Android SDK 打出 `.apk`）、macOS `.app` 脚本工程（执行 `Tools/build.sh`、`codesign --strict` 校验、产出 `.app.zip` 并用 `ditto` 自动覆盖 `/Applications/<App>.app`）、Node.js 构建工程（自动执行 `npm/pnpm/yarn run build` 并归集 `dist.zip`）以及 Swift / Rust / Go 仓库，所有构建产物自动注册至「📦 安装包与构建资源包」面板并推送 `origin`。
  - 升级 `DrainReloader` 活跃发布锁与双端（Web + Android）实时发布流水线视图：在编译与远端推送完成前锁定平滑重启防止自杀中断，任务链路图新增「自动编译发布 / 合入发布」动态阶段，详情页展示发布状态横幅并提供一键手动合入或强制重编同步入口（`/tasks/:id/land`、`/tasks/:id/release`）。
- **v0.8.9**（2026-11-29）
  - 完善扇出父任务门禁联动与状态自愈：统一区分叶子任务与父任务产物门禁，新增 `Ledger.syncParentStatus` 在子任务状态变更及 Hub 启动 `recover()` 时自动刷新父任务可验收状态，并修复 Android `Pages.kt` 子任务状态统计的编译类型匹配问题（`58e73e6` 补全重编）。
  - 升级媒体归档 `MD5` 判重范围为目标分类归档区全局去重（跨任务记录 + 归档目录存量磁盘文件 + 同批去重，按文件字节数预筛避免无效读取）。
- **v0.8.8**（2026-11-28）
  - 调整 Codex 调度策略：后续派单严格仅分配给 `ChatGPT Plus` 订阅账号且模型固定为 `gpt-6.2-sol`（不再分配共享池 `codex-pool`、Free 账号或 `astra` 模型），上调单轮受控请求预算至 `160` 轮并避免本地窗口保护 `Relay HTTP 429` 误触发当日全局封禁。
  - 重构常规研发任务（如 `#5248a6dd`）产物展示：自动剔除 `node_modules` 等依赖缓存目录并关闭常规研发任务的图片打分与选片工具栏（研发图片资源直接罗列预览），双端新增类 Git 彩色状态文件树（区分修改、更新、新增、删除，文件 `<=20` 默认全展开、`>20` 默认折叠目录并支持一键全展/全折与状态筛选）。
  - 双端产物清单顶部新增独立的「📦 安装包与构建资源包」交付面板与 `/download` 流式断点下载接口：自动识别 `.apk`、`.dmg`、`.pkg`、`.zip`、`.tar.gz` 等交付包，支持 Mac/手机浏览器一键直链下载及 Android 客户端直接流式下载安装 APK 或分享保存。
- **v0.8.7**（2026-11-26）
  - 采纳并合入 Web 工作台阶段二前端检查与美化升级（`#a60e61aa`，覆盖 S14 项稳定性/防重入保护、U17 项骨架屏/顶层 Popover Toast/窄屏返回浮钮/触屏 `40px` 热区交互、P8 项统一字阶/间距/阴影/灯箱 CSS 设计 Token 收敛）。
  - 完成与 `v0.8.2 ~ v0.8.6` 新特性的无损融合：将内置轻量流式视频播放器全面对齐至新版主题 Token 体系，同时完整保留选片追加勾选、MD5 去重提示与执行者改派即时落库能力。
- **v0.8.6**（2026-11-26）
  - 新增 `agy` 长耗时任务 OAuth `401 UNAUTHENTICATED` / 鉴权网络 `EOF` 自动凭证刷新与 `--resume` 无缝断点续跑机制（修正非零退出码下优先读取 `stderr` 鉴权报错而非历史阶段文本），并支持 `.agy-session.json` 同家族会话接力与跨家族隔离。
  - 全面打通 7 类负责人（`whale` / `alice` / `codex` / `gemini` / `claude` / `grok` / `cloudbase-image`）与全执行者的输入输出兼容：补齐 `Codex` / `DSH` 在 Git Worktree 沙箱下对源仓库 `.git` 与隔离 `worktrees/<id>` 的读写挂载，修复扇出父任务误标负责人忙碌及非 `alice` 负责人拆解专属资产冲突。
  - 收紧跨执行者转派与媒体路由防呆：转派其他执行者后自动剥离旧渠道临期模型约束并将混元生图模型安全归一化，补齐 DSH 默认生图兜底与 `Gemini` 出图后自动触发负责人视觉评图，新增 70 项全矩阵自动化回归。
- **v0.8.5**（2026-11-26）
  - 修复重新指派执行者后仍显示旧执行者的问题：Web 端下拉切换执行者与 Android 点击执行者胶囊即自动持久化落库（直接点「开始/重试」亦先自动保存新指派并立即淘汰本地详情缓存），防止后台轮询冲掉改派选项或沿用旧执行者派单。
  - 细化 `antigravity` 多模型家族避让隔离：`Claude` 触发第三方额度上限时仅避让对应 `Claude` 模型，不再连坐封禁额度窗口独立的 `Gemini` 模型。
- **v0.8.4**（2026-11-26）
  - 重构手机端（Android 与移动 H5）视频全屏横竖屏体验：采用全画幅自适应比例容器与安全区半透明渐变悬浮控制层消除横屏控件越界裁剪；初始竖屏全屏右下角提供横屏切换图标，转为横屏后移除右上角「退出全屏」并替换为同系竖屏切换图标，点击无缝切回竖屏。
  - 修复 `dsh-run` 长文流式输出满 45 秒被本地中继硬超时重置连接（`ECONNRESET`）及 `Dispatcher` 单次失败重复记两次避让计数的问题，保障商汤小浣熊等流式长文任务稳定完赛。
- **v0.8.3**（2026-11-26）
  - 修复多通道扇出父任务无法验收结案死锁：严格区分叶子任务与含直接子任务的父任务，保留叶子任务无产物防空过门禁，父任务改为按全部直接子任务「已通过」放行验收（任一子任务未通过则明确返回未通过数量拦截），并收敛此前被误退回执行中的存量父任务。
  - 新增媒体定稿归档内容级 `MD5` 判重：同一任务重复执行归档选片时自动跳过同分类下已存在相同 `MD5` 的产物文件并在响应中返回跳过说明，避免生成重复的 `_01`/`_02` 文件。
- **v0.8.2**（2026-11-26）
  - 双端内置零依赖轻量级视频播放器：后端 `/raw` 支持 `.mp4/.webm/.mov` 零拷贝 HTTP `Range`（`206 Partial Content`）流式传输与 CSP `media-src` 放行，PC/手机 Web 与 Android 全面支持按需分片加载、视口离屏自动暂停、倍速/循环/全屏播放及多通道视频对比定稿归档。
  - 补全 `agy` 阶段性执行日志与 `PROGRESS.md` 里程碑：完整透出每步 `agent_response` 阶段回复、思考转移摘要、`update_focus/update_steps` 及去除冗长 `cd` 前缀后的 `[toolSummary]` 工具说明。
  - 将 `agy` / `codex` / `dsh` 执行器由固定短时总墙钟截断升级为基于真实输出、会话日志与工作区文件活动的动态续期超时机制（`agy` 默认 30 分钟无活动超时、12 小时安全上限），避免长耗时活跃研发任务被中途误杀。
- **v0.8.1**（2026-11-26）
  - 修复 WebSocket 实时增量日志刷新直接覆盖原始 UTC 正序文本的问题，确保全场景实时日志严格按东八区（`YYYY-MM-DD HH:mm:ss.SSS`）且最新时间置顶展示。
  - 增强 `agy` 执行器多轮后台续跑会话感知：新增 `transcript.jsonl` 实时心跳与步骤日志同步，消除后台任务/定时器唤醒轮次期间因 `stdout` 静默导致的 10 分钟误超时中断。
- **v0.8.0**（2026-11-26）
  - 全面将「赛马扇出」调整为通俗的「多通道对比生成」；修正临期模板模型命名，扩展人物、景观、人文、地理、静物等生图模板类别并新增末尾随机刷新提示词按钮，生图张数上限提升至 `20` 张。
  - 输入参考图与 `.thumbs/` 缓存彻底脱离产物列表，参考图内聚至任务基本信息区展示并补齐计划/实出张数与目标模型信息；百炼 `qwen-mt-image-2.0` 新增非翻译重绘提示词前置拦截防呆。
- **v0.7.9**（2026-11-26）
  - 双端恢复并升级「实时任务链路流光动画图」：统一嵌入任务详情标题下方，支持普通研发任务、多路生图赛马（Web 端 SVG 动态分叉汇聚曲线）、远端异构产物门禁及双盲审查全链路流光推进与节点点击跳转。
- **v0.7.8**（2026-11-26）
  - 升级双端图片详情为 100% 全视口沉浸舞台（支持单击显隐浮层），将负责人图片评价改为底部全宽半透明渐变蒙层多行完整展示。
  - 重塑手机端任务详情与图片画廊扁平化排布，去除多层嵌套边框，统一 `32dp` 控件高度并彻底消除按钮与统计文字省略号截断。
- **v0.7.7**（2026-11-26）
  - 收紧远端协同全通道实质交付物核验门禁并支持启动自愈；隐藏首页冗余 `HEAD/PID` 与 `DSH 总控` 文案，统一全站非日志时间为 `YYYY-MM-DD HH:mm:ss`，精简避让解除弹窗为四项核心字段。
- **v0.7.6**（2026-11-25）
  - 全链路性能与缓存升级：SQLite `WAL` 16MB 缓存与索引优化、`ETag 304` + `Gzip` 协商传输、Android `0ms` 快照冷启动及内存 `RGB_565` + 96MB 磁盘双级图片缓存。
- **v0.7.5**（2026-11-25）
  - 新建任务升级为独立弹窗并支持收起后草稿自动持久化；新增负责人图片人物脸一致性与五官/手脚/关节异常评估打分（满分 100 分，检出异常一票否决记 0 分）。
- **v0.7.4**（2026-11-25）
  - 新增 `Flow`（实测点券制）与 `Gemini`（官方限流制）两项仅限指派远端协同通道通过浏览器间接执行的生图/生视频资产。
- **v0.7.3**（2026-11-25）
  - 完成 PC Web 与 Android 双端全局组件样式、渐进式抽屉交互与文字排版一致性走查升级。
- **v0.7.2**（2026-11-25）
  - 支持执行中任务随时暂停与终止；新增临期快消受限模型调用前会话解封验证，严格阻断临期任务向常规备选线路回退；修复七牛云短期单 Key 签发与百炼图像体验包联动。
- **v0.7.0 – v0.7.1**（2026-11-24）
  - 上线双端生图画廊灯箱预览、一步选片定稿验收、父子任务折叠聚合、临期卡片一键预建任务及当日限流/报错模型自动避让机制。
- **v0.6.0 – v0.6.1**（2026-11-23 ~ 11-24）
  - 上线外部真实资产台账、多通道生图赛马扇出、远端 GPU 回执协议、四段式规范归档与无限画布联动、平台自迭代热更新底座，以及 Android Tailscale 应用内流式 OTA 升级与 AI 审查裁决器。
- **v0.5.0 – v0.5.3**（2026-11-20 ~ 11-23）
  - 完成 Hub 零依赖中枢、SQLite 账本、DSH / Codex / Gemini / Claude / Grok 多通道适配、Web 全功能配对工作台、每小时/每日智能巡检与 Android 客户端首版闭环。
