# Agent Console 任务全流程处理场景、参与方默认模型与全分支全景

> [!IMPORTANT]
> **研发前后强制维护规范（开发前必看 · 开发后必核）**
> 1. **开发前（先查看）**：凡在本项目开展需求分析、方案设计、功能开发、重构或缺陷修复，动手前**必须先阅读本文档**，对齐从新建任务、派单门禁、隔离执行、协作二审、验收到自动编译发布的完整链路、参与方（含默认模型）与分支规则，严禁在不了解既有状态机和门禁契约的情况下盲改。
> 2. **开发后（再确认并更新）**：代码修改完成后、运行门禁测试与提交前，**必须再次对照本文档逐项确认本轮改动是否调整、新增或删除了本文档包含的流程阶段、状态流转、参与方、默认/升档/备选模型、并发/超时/预算阈值、策略开关、门禁分支或编译发布逻辑**；若涉及其中任一内容，**必须同步更新本文档对应的表格、思维导图与基线信息**，确保本文档始终与最新代码保持 100% 一致。

> [!NOTE]
> **当前代码基线**：`v0.15.0`（Hub 内核 Phase 1 底座与双通道 `Hub API v2` 就绪：新增独立防重启原生 `arm64` Go `pty-daemon` 守护进程 + `0700/0600` Unix Socket + `4 MiB` 字节环形回放缓冲，Hub `DrainReloader` / 重启仅断本地连接并发送 WS `1012`、绝不杀任何交互式 PTY 子进程，新 Hub `<1s` `reconcileWithDaemon()` 无损接管活跃会话；新增单一事实源 `Hub API v2` 契约 `2.0` 与 `X-Hub-Contract-Version: 2.0` 响应头，涵盖 `<20 KB` 轻量 `GET /v2/state`、非阻塞单任务聚合 `GET /tasks/:id/bundle`、逐文件无 64KB 截断 `diff/files` & `diff/file`、控制面 `/v2/events?since=&epoch=`（3000 帧环形缓冲 + `resync_required`）与数据面 `/v2/pty/:id?cursor=&mode=interactive|observer` 物理双通道 WS、`quota_samples` 7d 采样与斜率估算（经 `recordHeartbeatOnlyWrite` 严格隔离零 `dbStamp()` 失效）、交互式 PTY 两步 `land/push` 状态机（Step 1 `land` 严禁 push，Step 2 强校验 `expected_commit` 显式区分 `push_only` / `push_and_package`）及 CLI 感知按需 Seatbelt 防嵌套沙箱切换，同时 100% 向后兼容 v1 全部路由；延续 Phase 0 止血降载、macOS 原生桌面工作台解耦至 `../shero`、`v0.14.0` Web `Kettu` 主题与 `v0.13.7` 通用输入附件）。
> 核心源码索引：[hub/src/ledger.mjs](./hub/src/ledger.mjs) · [hub/src/dispatch.mjs](./hub/src/dispatch.mjs) · [hub/src/task-watchdog.mjs](./hub/src/task-watchdog.mjs) · [hub/src/anomaly-digest.mjs](./hub/src/anomaly-digest.mjs) · [hub/src/anomaly-digest-consumer.mjs](./hub/src/anomaly-digest-consumer.mjs) · [hub/src/health.mjs](./hub/src/health.mjs) · [hub/src/server.mjs](./hub/src/server.mjs) · [hub/contract/v2/v2.schema.json](./hub/contract/v2/v2.schema.json) · [hub/src/contract-v2.mjs](./hub/src/contract-v2.mjs) · [hub/src/v2-routes.mjs](./hub/src/v2-routes.mjs) · [hub/src/ws-v2.mjs](./hub/src/ws-v2.mjs) · [hub/src/pty-client.mjs](./hub/src/pty-client.mjs) · [hub/src/pty-sessions.mjs](./hub/src/pty-sessions.mjs) · [hub/src/quota-samples.mjs](./hub/src/quota-samples.mjs) · [hub/pty-daemon/main.go](./hub/pty-daemon/main.go) · [hub/scripts/pty-daemon-ctl.mjs](./hub/scripts/pty-daemon-ctl.mjs) · [hub/src/input-attachments.mjs](./hub/src/input-attachments.mjs) · [hub/src/plugin-registry.mjs](./hub/src/plugin-registry.mjs) · [hub/src/mcp-server.mjs](./hub/src/mcp-server.mjs) · [hub/src/onboarding.mjs](./hub/src/onboarding.mjs) · [hub/src/webhook-notify.mjs](./hub/src/webhook-notify.mjs) · [hub/src/identity.mjs](./hub/src/identity.mjs) · [hub/src/adapters/direct-openai.mjs](./hub/src/adapters/direct-openai.mjs) · [hub/src/worktree.mjs](./hub/src/worktree.mjs) · [hub/src/sandbox-policy.mjs](./hub/src/sandbox-policy.mjs) · [hub/src/workspace-refs.mjs](./hub/src/workspace-refs.mjs) · [hub/src/nodes.mjs](./hub/src/nodes.mjs) · [hub/src/rsi.mjs](./hub/src/rsi.mjs) · [hub/src/sweep.mjs](./hub/src/sweep.mjs) · [hub/src/feishu-notify.mjs](./hub/src/feishu-notify.mjs) · [hub/src/title-normalizer.mjs](./hub/src/title-normalizer.mjs) · [hub/src/adapters/agy.mjs](./hub/src/adapters/agy.mjs) · [hub/src/adapters/dot.mjs](./hub/src/adapters/dot.mjs) · [hub/scripts/mcp-server.mjs](./hub/scripts/mcp-server.mjs) · [hub/scripts/setup.mjs](./hub/scripts/setup.mjs) · [hub/scripts/dot-console.mjs](./hub/scripts/dot-console.mjs) · [hub/scripts/dot-mcp-server.mjs](./hub/scripts/dot-mcp-server.mjs) · [hub/scripts/oss-sync.mjs](./hub/scripts/oss-sync.mjs) · [hub/scripts/release-sync.mjs](./hub/scripts/release-sync.mjs) · [hub/src/quota-policy.mjs](./hub/src/quota-policy.mjs) · [hub/src/routing-policy.mjs](./hub/src/routing-policy.mjs) · [hub/src/collaboration.mjs](./hub/src/collaboration.mjs) · [hub/src/gate-question.mjs](./hub/src/gate-question.mjs) · [hub/src/failure-taxonomy.mjs](./hub/src/failure-taxonomy.mjs) · [hub/src/daily-quarantine.mjs](./hub/src/daily-quarantine.mjs) · [hub/src/image-eval.mjs](./hub/src/image-eval.mjs) · [hub/src/self-iterate.mjs](./hub/src/self-iterate.mjs) · [hub/src/jarvis/memory.mjs](./hub/src/jarvis/memory.mjs) · [hub/src/jarvis/memory-candidates.mjs](./hub/src/jarvis/memory-candidates.mjs) · [hub/src/jarvis/telemetry.mjs](./hub/src/jarvis/telemetry.mjs) · [hub/src/jarvis/golden-eval.mjs](./hub/src/jarvis/golden-eval.mjs) · [hub/scripts/jarvis-golden-eval.mjs](./hub/scripts/jarvis-golden-eval.mjs) · [win-worker/src/server.mjs](./win-worker/src/server.mjs) · [win-worker/src/supervisor.mjs](./win-worker/src/supervisor.mjs) · [win-worker/scripts/watchdog-win-worker.ps1](./win-worker/scripts/watchdog-win-worker.ps1) · [win-worker/src/release.mjs](./win-worker/src/release.mjs)

> 当前基线的任务视图由 [ops-badge.mjs](./hub/src/ops-badge.mjs) 派生只读运维徽章、由 `taskScope()` 派生 `task_scope`（`mine` / `system`），详情经脱敏后供列表与详情接口共用。

---

## 一、全链路思维导图

### 1.1 可视化辐射思维导图（全景架构与分支脉络）

```mermaid
flowchart LR
    ROOT(("Agent Console 任务全生命周期全景"))

    ROOT --> M1["1. 建单与编排入口"]
    ROOT --> M2["2. 全参与方与默认模型"]
    ROOT --> M3["3. 派单门禁与前置双盲"]
    ROOT --> M4["4. 沙箱执行与运行中分支"]
    ROOT --> M5["5. 结算品控与二审验收"]
    ROOT --> M6["6. 自动落仓与编译发布"]

    M1 --> M1A["交互入口: Shero macOS 原生端 / Web 工作台 / Android 尾网客户端 / Hub API v2 (X-Hub-Contract-Version 2.0 双通道 WS) / 通用双传输 MCP (POST /mcp & stdio) / 本机 Codex 全权限 / 临期卡建单 / RSI 立项"]
    M1 --> M1B["任务形态: 单体任务 / 父子拆分 split / 多通道对比 fanout / 依赖链 depends_on"]
    M1 --> M1C["初始状态: 未指派为 待拆解, 已指派为 已分派 (默认节点 mac, 默认负责人 whale)"]
    M1 --> M1D["前置拦截: Win 禁指派 macOS .app 与 远端协同/本机 Codex/Grok/混元; Flow/Gemini 网页资产仅限 远端协同"]
    M1 --> M1E["列表视图与整理: 我的/系统/全部双轨分流 + 三色行内血缘树 + 零现金免费池/本地规则整理标题"]
    M1 --> M1F["RSI 自检与秘书简报: 只读聚合七分类/二审阻断/去重避让 -> Sweep 16:00 摘要与飞书可选推送 -> 提案幂等立项(待拆解·严禁静默改策略)"]

    M2 --> M2A["DSH (whale/dsh): 免费池健康优选 -> 兜底 auto/deepseek-v4.1-flash 或 direct/<model> 免网关直连; 生图默认 cloudbase/hy-image-v3.5-preview"]
    M2 --> M2G["本机 Codex (dot): Mac 本机 ~/.codex 原生环境, 默认 auto/gpt-6.2-sol, 支持全权限编排或 dot.isolated 受控宿主隔离"]
    M2 --> M2B["Codex: 默认 auto/gpt-6.2-sol (Magpie 路由组调度; 无网关时支持 direct/<model> OpenAI 兼容直连)"]
    M2 --> M2C["Gemini (agy): 默认 antigravity/gemini-4-neon-high -> 充裕升档 gemini-4-neon-xhigh"]
    M2 --> M2D["Claude (agy): 默认 antigravity/claude-sonnet-5-5-high -> 充裕升档 claude-opus-5-5-high"]
    M2 --> M2E["Grok / 混元 / 远端协同: grok/grok-4.7 · cloudbase/hy-image-v3.5-preview · alice/feishu-collab"]
    M2 --> M2F["受管专职角色: 双盲默认 plan-dsh+plan-codex · 汇总 dsh · 二审 codex-review · 裁判 dsh/claude/gemini · 支持纯 MCP 认领提交协作结论"]
    M2 --> M2H["个人智能体插件 (PluginRegistry): mcp-worker · openai-compatible · cli · webhook 四类驱动动态热插拔"]

    M3 --> M3A["双盲方案 (blind=true): A/B 独立方案并行 -> dsh 汇总 (512KiB 首尾保留) -> 注入 TASK.md"]
    M3 --> M3B["入队等待: 依赖未过 waiting_dependency · 池满 pool_busy · 短窗<20% waiting_quota · 断路器 waiting_breaker · Win 离线 waiting_node_health · 外部派单门禁 waiting_manual (持久化 detail, 实时排队覆盖历史中断)"]
    M3 --> M3C["硬拦截: paused_at 暂停(HTTP /dispatch 默认解暂停, 后台保持锁定) · 就绪线 not_ready · 死信 dead_lettered(双端死信待重投+一键重投) · 待门禁提问 · 共享池<$5 确认 · agy 五分类认证门禁 · 仓库白名单 · 严格跨工作区引用缺失"]
    M3 --> M3E["agy/Codex 门禁模式: 默认 magpie 强校验; local 支持本机 CLI 核验; magpie-fallback-local 优先 Magpie 并在快照缺行/未核实时降级本机 CLI (严禁绕过 WINDOW_PROTECTION 与冷却)"]
    M3 --> M3D["临期/受限预检: 今日曾避让线路先发 ping 解封验证, 未解封直接中止且严禁回退常规付费池"]

    M4 --> M4A["隔离环境与状态固化: 支持已建单补绑/切换仓库 + Worktree 对齐 base_head/include_uncommitted + 重派刷新基线 + 自动提交固化至任务分支; Seatbelt 与 agy 沙箱放行 Node/JDK/Android SDK/RO node_modules/外部参考/本地服与无头 Chrome (.sandbox-audit.json); Win 同步仓刷新与双层看门狗自愈"]
    M4 --> M4B["自包含任务书 TASK.md: 验收标准 + 前置报告(48k字) + 跨工作区引用自动物化 inputs/refs/ 与告警 + 双盲汇总 + 门禁批注 + TASK_LIFECYCLE 同步规范 + 基线与源仓快照"]
    M4 --> M4C["沙箱外网与仓库门禁 ask_question: 产出 ASK_QUESTION.json (network_access / repository_access) 暂停 -> 管理员通过自动开网或自动绑仓挂载 Worktree 续跑; 支持执行中预审批与暂停态写入"]
    M4 --> M4D["运行控制与远端收敛: 暂停/终止前固化分支; 429/5xx 切最多 2 条备选线路; Win .run-result.json 持久化 + /status 拉态 + 15s/120s 有界收敛与真实 tokens/updated_at 回填"]
    M4 --> M4E["独立 Go arm64 pty-daemon 与交互式 PTY: 4MiB 字节环形回放 + /v2/pty/:id 二进制流与反压; CLI 感知 Seatbelt 切换 (codex/dot 防嵌套 sandbox_apply); 关闭/重拉前自动固化 Worktree 零丢代码"]

    M5 --> M5A["结算与分类: 默认会员制吊销短期 Key 即时结算 (严格模式进 reconciling); 失败自动写入 task_failures 七分类并驱动断路器/死信计数"]
    M5 --> M5B["强产物与评图门禁: 实施类零改动拦截 delivery_requires_diff; 仓库走查未读源码拦截 sourceInspectionBlock; 远端协同真实媒体头校验; 生图 0-100 视觉评分"]
    M5 --> M5C["只读二审 (review=true): codex-review 最多 2 轮 (>21k字挂只读 Worktree) -> 零阻断放行 / 有阻断调 AI 裁判或人工裁决 / 2轮未决进阻塞待裁决"]
    M5 --> M5D["验收与自动化总闸: 批准并自动发布 · 仅验收不发布 (auto_release=false) · 打回重做; automation 三路总闸可按需停自动派发/自动验收/自动发布"]

    M6 --> M6A["落仓测试门禁: DrainReloader 加发布锁 -> Worktree 单测门禁 (配 smoke-gate 冒烟清单) -> 主仓干净校验 -> Dashboard 改动 CDP 实测 -> git merge (--ff-only 优先)"]
    M6 --> M6B["Mac 编译打包: agent_console 编 APK(OTA) · Android Gradle 产 APK · 通用 macos_app_script 签名+覆盖 /Applications · Node 产 dist.zip · Swift/Rust/Go Release"]
    M6 --> M6C["Win 编译打包: Win 单测 + 合入 -> Android APK / Node dist.zip / .NET·Electron·Tauri·InnoSetup 安装包回传 Hub"]
    M6 --> M6D["远端同步与自迭代: git push origin main -> agent-console 按改动执行免重启 / WS 前端热刷新 / 排空平滑重启 (WS 1012 断连不杀 pty-daemon, 新 Hub <1s 接管)"]
    M6 --> M6E["交互式 PTY 两步落仓推送 (DEC-07): Step 1 POST /v2/sessions/:id/land 单仓互斥单测合入本地 (严禁 push) -> Step 2 POST /v2/sessions/:id/push 校验 expected_commit 显式 push_only 或 push_and_package"]
    M5C --> OPS["任务视图 ops_badge：隔离副本 / 已查 / 热更新 / 发布异常"]
    M6D --> OPS
```

### 1.2 端到端主干状态机与回流闭环图

```mermaid
flowchart TD
    S0["新建任务 (POST /tasks)"] --> C_ASSIGN{"是否已指定 assignee?"}
    C_ASSIGN -->|"否 (或 fanout 拆分前)"| ST_UNASSIGNED["待拆解 (waiting_on: 待分派)"]
    C_ASSIGN -->|"是"| ST_ASSIGNED["已分派"]
    ST_UNASSIGNED -->|"指派执行者 / 拆分 split / 多通道 fanout"| ST_ASSIGNED

    ST_ASSIGNED --> C_BLIND{"开启双盲方案 (blind=true) 且未汇总?"}
    C_BLIND -->|"是"| BLIND_FLOW["并行运行 2 路独立方案 (默认 plan-dsh + plan-codex) -> dsh 汇总写入 TASK.md"]
    BLIND_FLOW --> ST_ASSIGNED
    C_BLIND -->|"否"| C_GATE{"派单门禁与就绪线/断路器/死信核验"}

    C_GATE -->|"依赖未过 / 池满 / 短窗<20% / 断路器冷却 / Win 未就绪"| QUEUE["进入 dispatch_queue 排队 (支持 FIFO 或 fairQueue 父任务公平轮转)"]
    QUEUE --> ST_ASSIGNED
    C_GATE -->|"硬阻断 (暂停 / 未达就绪线 / 死信待重投 / 余额<$5 / 未登录 / 临期受限)"| ST_ASSIGNED
    C_GATE -->|"Mac Codex local 核验且 CLI 未就绪"| ST_ASSIGNED
    C_GATE -->|"门禁通过 + 选定路由模型 + 签发短期受限 Key"| ST_RUNNING["执行中 (挂载 Git Worktree / Seatbelt 沙箱 / Win 远端节点)"]

    ST_RUNNING -->|"Win 本地仓库同步失败：记录原因并清理预留运行"| ST_ASSIGNED
    ST_RUNNING --> C_MID{"运行期事件与结果分支"}
    C_MID -->|"写出 ASK_QUESTION.json"| GATE_Q["已分派 · 待门禁确认"]
    GATE_Q -->|"管理员通过(开外网) / 不通过(离线续跑)"| ST_ASSIGNED
    GATE_Q -->|"管理员不通过并结案"| ST_REJECTED["已打回"]

    C_MID -->|"手动暂停 (pause，先固化未提交改动至任务分支)"| PAUSED["已分派 · 已暂停 (paused_at 锁定; answer-question 一次调用成功)"]
    PAUSED -->|"HTTP POST /dispatch (默认解暂停) 或 /resume 或 resume=true"| ST_ASSIGNED
    C_MID -->|"手动终止 (cancel，先固化未提交改动至任务分支)"| ST_REJECTED

    C_MID -->|"429/5xx 瞬态失败 (非手动模型/非临期)"| FAILOVER["自动切换最多 2 条备选线路 + 当日避让记账"]
    FAILOVER --> ST_RUNNING
    C_MID -->|"执行报错 / 超时 / Win 失踪15s或失联120s收敛 / 实施零改动拦截 / 无效媒体拦截"| ERR_BACK["自动固化未提交改动 -> 回填真实 tokens -> 记录 task_failures 七分类 -> 退回 已分派"]
    ERR_BACK --> ST_ASSIGNED

    C_MID -->|"正常产出交付物 (自动固化未提交改动) + Key 吊销对账 / Win .run-result 回执"| ST_REVIEW["待验收 (输出只读 taskChecks 清单 + 生图自动触发 0-100 视觉评分)"]

    ST_REVIEW --> C_REV{"开启只读审查 (review=true)?"}
    C_REV -->|"是"| CODEX_REV["codex-review 只读审查 (最多 2 轮)"]
    CODEX_REV -->|"blockers = 0"| APPROVE_DECISION
    CODEX_REV -->|"blockers > 0"| ARBITER["第三方 AI 裁判 (arbiter) 或人工裁决 (resolve)"]
    ARBITER -->|"裁判/人工建议返修 (保留 Worktree)"| ST_ASSIGNED
    ARBITER -->|"裁判/人工放行"| APPROVE_DECISION
    C_REV -->|"否"| APPROVE_DECISION{"验收决策 (非待验收态返回可读 409 review_invalid_status)"}

    APPROVE_DECISION -->|"打回重做 (reject)"| REJ_WT["先自动提交固化未提交改动至任务分支 -> 移除目录 -> 已打回 -> 自动回退 已分派"]
    REJ_WT --> ST_ASSIGNED
    APPROVE_DECISION -->|"通过 (仅验收 auto_release=false 或 autoPublish 总闸关)"| ST_APPROVED_ONLY["已通过 (跳过自动编译发布, 唤醒下游依赖与父任务)"]
    APPROVE_DECISION -->|"通过并自动发布 (默认 autoReleaseOnApprove=true 且总闸开)"| ST_APPROVED["已通过 -> 启动自动合入编译流水线"]

    ST_APPROVED --> REL1["1. DrainReloader 加发布锁 + 隔离 Worktree 单测门禁"]
    REL1 -->|"单测失败 / 主仓脏 / 合并冲突 (自动 abort 回滚)"| REL_FAIL["保持 已通过 · 记录 落仓待处理 (可手动 /land 重试)"]
    REL1 --> UI_SMOKE{"agent_console 的 dashboard 改动"}
    UI_SMOKE -->|"浏览器报错或巡检失败"| REL_FAIL
    UI_SMOKE -->|"通过、环境受限跳过或无 dashboard 改动"| REL_MERGE["git merge --ff-only / --no-edit"]
    REL_MERGE -->|"合并成功"| REL2["2. 按 9 类工程特征自动编译打包 -> 注册至安装包面板"]
    REL2 -->|"编译失败"| BUILD_FAIL["记录 自动编译失败 (可修复后手动 /release 重编)"]
    REL2 -->|"编译成功 (macOS .app 自动签名并覆盖 /Applications)"| REL3["3. git push origin 推送远端 + 解锁触发热更新/排空重启"]
```

### 1.3 全分支细项树状思维导图（文本速查版）

```text
Agent Console 任务全流程全景 (v0.15.0)
├── [阶段 0] 新建任务与任务编排 (Ledger.create / split / fanoutTask)
│   ├── 发起渠道：macOS 纯原生座舱 (`AgentConsole.app` 主窗/Bento 托盘/灵动岛) ｜ Web 工作台 (:42861) ｜ Android 客户端 (Tailscale + OTA) ｜ 本机 Codex 全权限 MCP/CLI (`actor='dot'`) ｜ 临期资产卡片一键建单 ｜ 已完成任务「据此新建」
│   ├── 拓扑模式
│   │   ├── 单体叶子任务：常规研发 (general) / 生图 (image) / 生视频 (video)
│   │   ├── 父子任务拆解 (split)：父任务转「执行中(跟进子任务)」，支持人工、本机 Codex 或远端协同负责人拆出 1~100 个子任务（远端协同拆单自动入队 alice_split）
│   │   ├── 多通道对比生成 (fanout)：父任务转「执行中」，按所选通道并行建子任务并拷贝 inputs/ 参考图（单通道上限 20 张；任一步失败全量事务回滚）
│   │   └── 串行依赖链 (depends_on)：前置任务未「已通过」前自动挂起，通过后自动提取其 Markdown 交付物注入下游
│   ├── 双轨分流、标题整理与 RSI 自检立项 (taskScope / title-normalizer.mjs / rsi.mjs)
│   │   ├── 双轨归属：协作受管节点 (managed_job)、sweep 自动派单 (spec.origin='sweep_auto') 及 hub/sweep/system 根单归「系统」；人工主任务与拆分/扇出子任务归「我的」；列表支持三色垂直血缘树（青蓝方案/翠绿执行/琥珀审查）与「全部折叠」
│   │   ├── 零现金标题整理：POST /tasks/:id/normalize-title 与批量接口仅允许调用已验证零现金 DSH 免费池（cost_limit_usd=0），不可证明或超时自动回退本地确定性算法（≤26 字素、保留 [n/m] 序号）；首次改名留存 spec.original_title 并记「标题整理」事件且不递增 status_version
│   │   └── RSI 自检周报与秘书简报：GET /api/console/rsi（1~90 天只读聚合：主单吞吐、七分类失败、二审阻断/打回聚类、去重避让热点、提案与 proposal_key）+ GET/POST /api/console/secretary/brief（一屏汇总在途/积压/告警/48h临期/Top提案，飞书未配置优雅降级 notified=false）+ POST /api/console/rsi/create-task（按未完结 proposal_key 事务幂等防重，固定绑定 agent-console 仓库、落「待拆解」，严禁静默派单或篡改策略）
│   └── 创建前置校验分支
│       ├── 节点兼容性：Win 节点禁指派 macOS .app 工程，禁指派 alice / dot / grok / cloudbase-image
│       ├── 专属资产锁：Flow / Gemini 网页浏览器资产强制仅允许 assignee = alice
│       └── 手动指定模型：校验 provider/model 格式；后续切换执行者时自动清除旧手动模型防跨渠道错配
│
├── [阶段 1] 前置双盲方案协作（可选：blind = true）
│   ├── 独立方案并行（任选 2 方，默认 plan-dsh + plan-codex；可选 plan-gemini / plan-claude；只读预算 1h ceiling / 15m idle）
│   ├── 方案汇总（merge，固定 dsh）：读取两路 REPLY.md（上限 512KiB，>12,500 字采用前 9,500 + 后 2,800 首尾双保留），产出共识步骤注入主任务 TASK.md
│   └── 分支项：任一路中断可单点重试 ｜ 开启 auto_approve 且 automation.autoApprove=true 时「方案 -> 汇总 -> 启动主任务」全自动零点击串联
│
├── [阶段 2] 派单门禁、策略队列与动态额度路由 (Dispatcher.start / drainQueue / rankRoutes)
│   ├── agy/Codex 门禁模式：默认 magpie 核验 Magpie 额度窗口；local 使用本机 CLI 核验（Mac Codex auto 路由缺行临时补齐，CLI 不可用报 CODEX_CLI_UNAVAILABLE）；magpie-fallback-local 优先已核实 Magpie 窗口，快照缺条目/未核实且本机 CLI 健康时记 MAGPIE_FALLBACK_LOCAL 放行，严禁绕过 WINDOW_PROTECTION 与 429 冷却
│   ├── 触发源：人工点击「开始执行」｜ 建单 start_now=true ｜ 依赖/子任务完成触发 drainQueue（受 automation.dispatch 总闸控制）｜ 每日 16:00 / 每小时整点 Sweep 巡检
│   ├── 队列调度策略：默认 FIFO 先进先出 ｜ 开启 fairQueue.enabled=true 时按父任务 (parent_id) 轮转取单防大扇出饿死其他任务
│   ├── 入队等待分支（进入 dispatch_queue，条件恢复自动续派）
│   │   ├── waiting_dependency：前置 depends_on 任务尚未「已通过」
│   │   ├── waiting_breaker：开启断路器 (breaker.enabled) 时，目标池连续 infra/auth 失败达阈值 (默认 3 次) 处于 300s 冷却熔断或半开单任务试探期
│   │   ├── pool_busy：并发池已满（antigravity=3, dot=3, codex=3, dsh=3, grok=3, cloudbase-image=1）
│   │   ├── waiting_quota：短窗余量 < 20% 保护、额度陈旧 STALE_QUOTA 或未知 UNKNOWN_QUOTA（展示真实读数与 UTC+8 重置时间）
│   │   └── waiting_node_health：Win 节点三项探活（① Tailscale 在线 ② 心跳 ≤90s ③ 目标 Agent 与本地 Magpie 3425 就绪）任一未过
│   ├── 硬阻断分支（直接返回 409，需人工处理）
│   │   ├── 手动暂停锁：后台队列/脚本不传 resume 时锁定；HTTP POST /tasks/:id/dispatch 默认解暂停（显式 resume=false 仍报 409 paused），同步提供 POST /tasks/:id/resume
│   │   ├── 就绪线拦截 (not_ready)：开启 readiness.enforce 或 spec.require_ready=true 时，缺「执行人 / 目标说明 / 验收标准」任一项即拦截
│   │   ├── 死信拦截 (dead_lettered)：开启 deadLetter.enabled=true 且连续失败达阈值 (默认 5 次) 已移入死信，需人工 POST /tasks/:id/requeue 重投
│   │   ├── 门禁待答 / 待对账锁：存在 pending_question 待审批，或 run_state = reconciling 待对账
│   │   ├── 跨工作区引用物化与告警：派发时自动物化任务书内 hub/workspaces/<id>/... 至 inputs/refs/<shortId>/...；无法物化时写「引用物化告警」并在派发响应附 warnings（strict_cross_workspace_refs=true 时返回 409 cross_workspace_ref_missing）
│   │   ├── 账户与白名单：agy 只读兼容探针拦截 (CLI缺失 AGY_CLI_MISSING / 未登录 AGY_AUTH_UNREADY / 账号不匹配 AGY_ACCOUNT_MISMATCH / 版本不兼容无法验证 AGY_AUTH_INCOMPATIBLE / 超时 AGY_AUTH_TIMEOUT, 60s 缓存) ｜ Codex 仓库未入白名单 ｜ Grok 携带了代码仓库 ｜ 共享池余额 < $5 待确认
│   │   └── 临期受限探活失败：今日曾避让线路或临期快消包调用前发 $0.2 探针 ping 仍受限 -> 立即停止且严禁回退常规付费池
│   └── 动态选模优先级：手动指定模型 (manual) > 任务预设资产模型 (preset) > 充裕窗口自动升档 (16:00后/重置≤72h且余量≥50%) > 临期批次优先 > 健康基线默认模型
│
├── [阶段 3 & 4] 隔离沙箱执行与运行中控制分支 (execute / executeRemote / notifyAlice)
│   ├── 执行空间、基线状态固化与声明式沙箱
│   │   ├── Mac 代码工作区基线与固化：切出独立 Git Worktree (agent-task/<id>)，支持 base_head 对齐与 include_uncommitted=true 带入主仓未提交改动（未声明且主仓脏时在 TASK.md 与事件显式提示）；重派自动无损刷新至最新基线 HEAD；提交/暂停/终止/打回/重派前自动提交固化未提交改动至任务分支杜绝清零
│   │   ├── 短期受限 Key (Gateway.issue)：按 maxCeilingMs 动态签发 TTL = max(20m, ceil(timeout/60s)+5m)，强制锁死 mcp=none 与 concurrency=1
│   │   ├── Mac Seatbelt 与 agy 隔离沙箱：默认保持离线收紧，基础放行系统 Node/npm、本机 JDK/Android SDK 只读目录与源仓只读 node_modules（软链并写入 git info/exclude，agy 同步挂载任务工作区与 `~/.gradle`）；按任务声明精确放行只读外部参考路径、本地回环静态服务与无头 Chrome，全部放行落盘 .sandbox-audit.json 可审计
│   │   ├── Win 远端任务与双层看门狗：HTTP 投递至 配置的 Tailscale 地址:42862 独立工作区（同步仓重派自动刷新 HEAD 且先固化未提交改动；同步 referenced_documents 至 inputs/refs/）；Win 侧持久化 .run-result.json 并指数退避重投 /complete，提供 GET /worker/tasks/:id/status；watchdog-win-worker.ps1（独立进程组 + 15s 健康探活 + 2–15s 重启）+ 1 分钟守护计划任务 + supervisor.mjs 实现 ≤5s / ≤60s 双层自愈
│   │   └── 远端协同 (alice) 异步：飞书群投递 + 本地收发件箱 (alice-inbox / alice-outbox，单图 ≤20MB、最多 24 张、信箱包 ≤32MB)
│   ├── 运行中动态分支
│   │   ├── 独立 Go arm64 pty-daemon 与交互式 PTY (/v2/sessions & WS /v2/pty/:id)：独立 LaunchAgent 进程管理真实 PTY（默认 4 MiB 字节环形回放、0700/0600 Unix Socket），控制面 /v2/events 与数据面 /v2/pty/:id 物理隔离（2 MiB 高水位 pause/resume 反压、observer 只读代理禁止注入 stdin/signal）；POST /v2/sessions/:id/sandbox 先固化未提交改动再保 Worktree 重拉（codex/dot 默认 codex_native 或外层 seatbelt + 禁用内层防嵌套 sandbox_apply；claude/gemini/agy/shell 复用 sandbox-policy.mjs）；关闭/强杀前必先自动固化 Worktree 改动（零静默丢代码）
│   │   ├── 沙箱外网与仓库挂载门禁 (ASK_QUESTION.json & answer-question & POST /tasks/:id/repository)：支持已建单在待拆解/已分派/已打回态直接补绑仓库；执行中写出 network_access 或 repository_access 暂停待审，通过后分别放开外网或自动绑定 requested_repository 挂载隔离 Worktree 续跑（仅批仓库不额外开外网）；支持执行中预审批与暂停态写入
│   │   ├── 人工暂停 (pause) 与终止 (cancel)：先自动固化 Worktree 未提交改动 -> 中止进程（Win 调 taskkill /T /F 杀进程树）+ 吊销短期 Key；pause 记 paused_at 级联暂停子任务，cancel 转「已打回」
│   │   ├── Win 远端有界收敛 (reconcileRemoteRuns)：心跳与进度实时刷新 updated_at；任务从 active_tasks 消失满 15s 主动拉 /status 收敛（≤20s），节点离线/心跳陈旧 120s 或超时硬上限+60s 自动收敛释放，多格式解析并回填真实 tokens
│   │   └── 上游 429/5xx 容灾与每日避让：非手动模型且非临期任务自动重签 Key 切换最多 2 条备选线路；429 一次或报错两次记入当日避让（auto/grok/cloudbase 与本地 Relay 429 豁免；antigravity 按单模型隔离不连坐）
│   └── 动态活动续期：只读 1h/15m、Codex 3h/30m、DSH 4h/15m、其他 4h/30m（支持 spec.timeout_ms 放宽；只读 agy 排除源仓外部 mtime 干扰）
│
├── [阶段 5 & 6] 结算对账、失败分类、交付品控与只读二审
│   ├── 用量结算与失败七分类
│   │   ├── 默认会员模式 (reconcileRemoteUsage=false) 直接吊销 Key 统计 tokens 结算 ｜ 严格模式进 reconciling 待人工 release/close
│   │   └── 失败运行自动归入 task_failures 七分类 (quota / gate / auth / timeout / infra / executor / unknown)，驱动断路器与死信计数
│   ├── 五重产物与视觉品控门禁 + 只读 Checks 清单
│   │   ├── 实施类空交付门禁 (spec.delivery_requires_diff=true)：Worktree 相对基线 changed_files=0 时拦截进「待验收」，退回「已分派」续作
│   │   ├── 仓库走查源码核验门禁 (sourceInspectionBlock)：绑定代码仓的方案/走查任务若未能打开源码（沙箱拦截或仅产出未核实清单），严禁视作走查完成进入「待验收」/「汇总」/「通过」
│   │   ├── 远端协同强媒体核验：叶子生图/视频任务无真实有效媒体文件（严查 nlink=1 无软硬链及 PNG/JPEG/WebP/GIF/MP4/MOV/WebM 容器结构）严禁进「待验收」
│   │   ├── CloudBase 台账扣减：扣减失败保留图片并自动写 LEDGER_COMPENSATION.json 待补偿单告警
│   │   ├── 负责人自动视觉评图：生图进「待验收」后三级视觉模型链打 0-100 分（脸不一致、六指/缺指、关节扭曲、五官崩坏一票否决记 0 分）
│   │   └── 视图只读 taskChecks 清单：自动计算「产物已提交 / 指定产物存在 / 改动非空 / 源码已核验 / 最近运行成功」状态辅助验收
│   └── 只读代码/交付二审（可选：review = true）
│       ├── codex-review 第 1~2 轮审查（>21,000 字自动挂只读 Worktree）-> JSON {blockers, suggestions}
│       ├── blockers = 0：零阻断放行（auto_approve 且 automation.autoApprove=true 时自动验收通过）
│       └── blockers > 0：调第三方 AI 裁判 (arbiter) 自动/一键采纳放行或保留 Worktree 返修，或人工裁决 (resolve)；满 2 轮未决进「阻塞待裁决」
│
└── [阶段 7 & 8] 验收决策、归档交接与自动落仓编译发布
    ├── 验收决策三分支（非待验收态返回结构化可读 409 review_invalid_status）
    │   ├── 打回重做 (reject)：reject_count+1，先将工作区未提交改动自动提交固化至 agent-task/<id> 分支再移除目录（AI 裁判返修保留目录），重派可无损续改，置「已打回」后自动回退「已分派」
    │   ├── 仅验收不发布 (auto_release=false 或 automation.autoPublish=false)：转「已通过」，唤醒下游依赖与刷新父任务，跳过自动编译发布
    │   └── 批准并自动发布 (默认)：转「已通过」+ 唤醒 depends_on 下游 + 刷新父任务汇聚 child-artifacts/ + 异步启动 runTaskReleasePipeline
    ├── 媒体选片归档分支：全屏灯箱筛片（支持 ≥80 分筛选）-> 四段式命名归档（生活/工作，跨任务+磁盘全局 MD5 去重）-> Infinite Canvas (:3000) 交接
    └── 自动落仓、编译打包与发布流水线（DrainReloader 全程持有 activeReleases 锁防自杀重启）
        ├── Step 1 落仓与测试门禁：先归位误写至 `repository/outputs/` 的未跟踪任务交付物至工作区 `outputs/` -> Worktree 跑全量单测 (Node 工程自动复用源仓 `node_modules` 跑 `test:integration` 或按缺失 `dist/` 前置构建并无痕回收；配 smoke-gate.mjs 四主链路冒烟清单) -> 校验主仓干净 -> 自动 commit -> Dashboard 改动时 CDP 点击巡检 -> git merge (--ff-only / --no-edit；冲突自动 abort 回滚)
        ├── Step 2 按工程类型自动编译打包（产物写入 workspaces/<id>/outputs/ 注册至「📦 安装包与构建资源包」面板）
        │   ├── agent_console：Mac 改 android/（或强制重编）时跑 testDebugUnitTest + assembleDebug 产 APK 供 OTA（macOS 桌面端已解耦至 ../shero，不再由平台自迭代编译/覆写）；Win 跑 assembleDebug
        │   ├── android_gradle：Mac / Win 注入 JDK 21 + Android SDK 编出 <project>-debug.apk（Win 自动 Base64 回传 Hub）
        │   ├── macos_app_script (macOS 桌面应用，仅 Mac)：Tools/build.sh -> codesign --strict -> 打 .app.zip -> 平稳退出旧实例并用 ditto 覆盖 /Applications/<App>.app 再验签
        │   ├── windows_desktop (仅 Win)：dotnet publish / electron-builder / tauri / iscc 产出 .exe/.msi/.msix/.zip 回传 Hub
        │   ├── node_package (Mac / Win)：pnpm/yarn/npm 运行 build/build:web/build:cli，dist/ (≤120MB) 打为 <project>-dist.zip
        │   └── swift_package / cargo_rust / go_module (Mac 自动 Release 编译校验) / macos_app / git_static / plain (合入直通)
        ├── Step 3 远端同步与双仓分流：自动执行 git push origin <branch>（Win 节点经 wincredman 非 GUI 推送；agent_console 自迭代与日常 `npm --prefix hub run release:sync` 仅推送私有开发主仓并重编本机 Android OTA APK，开源生产仓 `../agent-console-oss` 默认每累计满 3 个版本且本地全套门禁通过后由 `npm --prefix hub run release:promote-oss` 晋级同步）；交互式 PTY 走独立两步发布（Step 1 `POST /v2/sessions/:id/land` 单仓 `withRepoLock` 互斥 + 默认单测门禁/可选 `skip_tests` + 本地合入写 `landed_local` 绝不 push；Step 2 `POST /v2/sessions/:id/push` 校验 `expected_commit` 幂等防覆盖并显式选择 `push_only` 或 `push_and_package`）
        └── Step 4 解锁与平台自迭代三档热更新（仅 agent_console 自身更新时）
            ├── hot_config（仅文档/测试/配置改动）：免重启直通
            ├── hot_assets（仅 hub/src/dashboard/ 前端改动）：广播 WS assets_updated 浏览器无感热刷新
            └── drain_restart（涉及 hub/src/ 后端或迁移）：广播 v1 hub_draining 与 v2 hub.draining (active_sessions_preserved=true) 等待在途任务与发布归零 -> 发送 WS 1012 (service_restart)、停止 quotaSamples、仅 disconnect ptyClient（绝不杀 pty-daemon 任何子进程）-> 平稳退出由 launchd 拉起，新 Hub <1s reconcileWithDaemon() 接管全部存活终端，客户端凭 /v2/events resync_required + /v2/pty/:id?cursor=... 无损续接
```

---

## 二、全链路参与方、运行通道与默认/升档/备选模型总表

| 参与方类别 | 角色展示名与内部 ID | 运行节点与底层通道 | 默认模型（未手动指定时） | 自动升档 / 备选回退 / 手动可选模型 | 并发池、预算与默认超时 | 核心职责与准入边界 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **指挥与决策端** | **管理员**（`admin`） | macOS 纯原生座舱（`AgentConsole.app`）<br/>PC / 移动 Web（`:42861`）<br/>Android 客户端（Tailscale） | 人工决策（支持按任务手动覆写模型） | 可在建单或 `待拆解 / 已分派 / 已打回` 态切换模型 | 不限 | 建单拆解、外网/仓库门禁审批、三路总闸开关、死信重投、选片归档、审查裁决、最终验收（含「仅验收」与「验收并发布」） |
| **主执行器 / 全权编排者** | **本机 Codex**（`dot`，支持作 `assignee` 执行者与 `lead` 负责人） | **仅 Mac 本机**：继承真实 `~/.codex`（配置、记忆、技能与 MCP）+ 专属全权限令牌 `data/dot-auth.json`（内置 `agent-console` MCP 与 `dot-console.mjs` 免确认 CLI） | 读取 `~/.codex/config.toml` 本机默认模型（当前为 **`auto/gpt-6.2-sol`**） | • **本机模型目录**：自动同步 `~/.codex/magpie-desktop-models.json`（`auto/fast`、`auto/gpt-6.2-astra`、`gpt-reserve`、`codex-auto-review` 等）并支持自定义输入 | `dot` 池上限 **`3`**<br/>超时 **`4h` ceiling / `30m` idle** | 代码研发（隔离 Git Worktree，不受 Codex 白名单限制）、无仓跨项目编排，并获授 **Agent Console 100% 全量 HTTP/WS 接口调用权限**（操作审计记录 `actor='dot'`；禁接直出生图/视频） |
| **自动巡检调度** | **智能巡检与 RSI 简报**（`Sweep` + `rsi.mjs`） | Hub 内置 30s 轮询器 + `FeishuNotify` 飞书通知（可选降级） | 复用目标任务既有 `assignee` 的实时推荐路由；RSI 与简报零 LLM 纯确定性聚合 | 每日 `16:00` 全局建议巡检（同步写入 `sweep_run_meta.rsi_summary` 精简健康摘要，不含原始任务标题）；每小时整点零现金免费池巡检 | 自动巡检单次 `600k`、日上限 `3M tokens`；RSI `days=1~90` | 识别 48h/24h 临期批次与 `≥50%` 充裕窗口；聚合七分类失败/二审阻断/去重避让生成带 `proposal_key` 提案（仅人工确认幂等立项至 `待拆解`，严禁静默改策略） |
| **中枢与网关底座** | **Mac Hub + Go `pty-daemon` + Magpie + Win Worker** | Mac Hub（`:42861`，v1 + 双通道 `Hub API v2`）· 独立 Go `arm64` `pty-daemon`（`data/run/pty.sock` 0700/0600，LaunchAgent 常驻）· Magpie（`:3425`）· Win（`配置的 Tailscale 地址:42862`，含双层看门狗与 1 分钟守护计划任务） | 按角色调用 `rankRoutes()` 决策并签发短期受限 Key | **准实时 Magpie + Antigravity 双源同步 + `quota_samples` 7d 采样**：每 **15 秒**轻量拉取本机 `/v1/magpie/quotas`（权威实时对齐，自动剔除已下线/零余额/非周期耗尽/停用无余额渠道及未返回余量的影子空卡）+ 联动 `agy-powertools` 采样缓存与零 Token `agy -p /usage` 同步 `Google AI Ultra(20x)`（付费首档 `rank=0`）`5h/7d` 四窗口 + `~/.config/magpie` 与 `agy-powertools` 文件变更 `400ms` 防抖监听 + 变更即并行广播 v1 `quotas_updated` 与 v2 `quota.updated`；`QuotaSampleStore` 每 5 分钟写 SQLite `quota_samples`（保留 8 天、经 `recordHeartbeatOnlyWrite` 严格隔离零 `dbStamp()` 失效）提供 `/v2/quotas/samples` 7d 曲线、重置容错斜率与 48h 临期聚合；短期 Key 强制 `mcp=none`、`concurrency=1`、`TTL=max(20m, ceil(timeout/60s)+5m)`；Win 节点持久化 `.run-result.json` + `/status` 供 Hub `15s/120s` 有界收敛 | SQLite `WAL` 可重入事务 + `DrainReloader` 发布锁（WS `1012` 零杀 `pty-daemon`）+ `4 MiB` PTY 环形缓冲 + `3000` 帧 v2 事件缓冲 + Win 进程 `≤5s/≤60s` 自愈 | 状态机、双通道 `Hub API v2`（`GET /v2/state` / `GET /tasks/:id/bundle` / 逐文件无 64KB 截断 Diff）、防重启交互式 PTY 托管与两步 `land/push`、Git Worktree 基线对齐与自动固化、CLI 感知声明式 Seatbelt 沙箱、跨工作区引用物化、短期 Key 签发对账、断路器/死信管理与自动编译发布 |
| **主执行器 · 综合/免费主力** | **DSH**（`whale` / `dsh`，新建任务默认 `lead`） | Mac（Seatbelt 沙箱）/ Win（独立实例 ID）受控执行器；生图直调混元/百炼桥 | • **代码/文本**：当前健康优选零现金免费池（如 `workbuddy/deepseek-v4.1-flash` 等）；无候选兜底 **`auto/deepseek-v4.1-flash`**<br/>• **默认生图**：**`cloudbase/hy-image-v3.5-preview`** | • **准入免费/体验池**：`workbuddy`、`minimax-code`、`raccoon`、`codearts`、`atomcode`、`aws-quick`、`our-free-model`、`opencode-zen-free`、`zhipu`、`zhipu-2`（临期优先）<br/>• **生图回退/百炼**：混元不可用回退 `bailian/qwen-image-2.1-pro`；百炼临期包默认 **`bailian/qwen-mt-image-2.0`**<br/>• **自定义桥接**：支持 `carbon-bridge/gemini-4-carbon` 等网关启用渠道 | `dsh` 池上限 **`3`**<br/>会员模式预算 `600k tokens` / `768KiB` / `$2`（`phase1` 显式配置或严格对账模式默认 `120k` / `256KiB`）<br/>超时 **`4h` ceiling / `15m` idle** | 全能主力执行器与默认任务负责人；支持代码研发、方案汇总、临期体验包定向快消及关联生图 |
| **主执行器 · 付费受控研发** | **Codex**（`codex`） | Mac（Seatbelt 沙箱）/ Win（强制内置 CLI 绝对路径，自动适配 Microsoft Store `OpenAI.Codex_*` MSIX 版本升级）+ Magpie `auto` 路由组 | **`auto/gpt-6.2-sol`**（Magpie 路由组自动调度 Business + Plus + 合规关闭自动重置的 Free） | • **可选路由组**：`auto/gpt-6.2-astra`、`auto/gpt-6.1-terra` 等网关启用模型<br/>• 充裕升档窗口自动附加 `effort: xhigh` | `codex` 池上限 **`3`**<br/>预算 `600k tokens` / `$2` 硬上限<br/>超时 **`3h` ceiling / `30m` idle** | 仅限代码与文本任务（**禁接生图/视频**）；目标 Git 仓库须属于已扫描工程或白名单 |
| **主执行器 · 多模态/前端** | **Gemini**（`gemini`） | Mac / Win 本机 `agy` CLI（先探旧版 `agy auth status`，不支持时回退新版只读零消耗 `agy -p /usage --output-format json --log-file <tmp>` 核验 `配置的 Antigravity 账号` 登录态，60s 缓存；内置 `HUB_UI_SMOKE`/空目录短路、`NO_BROWSER` 垫片、macOS Seatbelt `(deny lsopen)` 与交互式 OAuth 日志即时中止四层防浏览器弹窗保护） | **`antigravity/gemini-4-neon-high`**（tier 1 基线） | • **充裕自动升档**（`16:00` 后或周重置 `≤72h` 且全窗 `≥50%`）：**`antigravity/gemini-4-neon-xhigh`**<br/>• **策略备选**：`gemini-4-argon-high`、`gemini-3.8-flash-high`<br/>• **手动可选**：`gemini-4-carbon-high/medium/low`、`gemini-4-hydrogen-high/xhigh` 等 11 款 | `antigravity` 池上限 **`3`**（与 Claude 共享池并发、独立额度窗）<br/>超时 **`4h` ceiling / `30m` idle** | UI/文案、前端工程、复杂推理与创意多模态任务；支持 OAuth `401` 刷新与 `--resume` 断点续跑 |
| **主执行器 · 架构/深度编码** | **Claude(Anti)**（`claude`） | Mac / Win 本机 `agy` CLI（Antigravity Claude 独立额度窗口） | **`antigravity/claude-sonnet-5-5-high`**（tier 1 基线） | • **充裕自动升档**（`16:00` 后或周重置 `≤72h` 且全窗 `≥50%`）：**`antigravity/claude-opus-5-5-high`**<br/>• **手动可选**：`claude-sonnet-5-5-medium`、`claude-opus-5-5-medium` | `antigravity` 池上限 **`3`**（单模型避让隔离，Claude 限流不连坐 Gemini）<br/>超时 **`4h` ceiling / `30m` idle** | 高难度代码重构、前端精修与架构实现 |
| **主执行器 · 实时联网调研** | **Grok**（`grok`） | **仅 Mac**：本机 `~/.grok/bin/grok` 临时目录只读沙箱 CLI | **`grok/grok-4.7`** | • **手动可选**：`grok/grok-4.7@500k` | `grok` 池上限 **`3`**<br/>硬超时 **`2 分钟`**（单轮直出） | **仅限无 `repository` 的纯文本/外部网页检索调研**（开启 `web_search,web_fetch`），不扣 Hub 账本 |
| **主执行器 · 混元主力生图** | **CloudBase 混元**（`cloudbase-image`） | **仅 Mac**：本机混元桥（`127.0.0.1:8788`）+ 腾讯 COS 安全下载 | **`cloudbase/hy-image-v3.5-preview`** | 单次/单通道上限 `20` 张并行生成，自动校验 PNG `CRC32/IDAT` 并无损转码 | `cloudbase-image` 池上限 **`1`**<br/>超时 **`4h` ceiling / `30m` idle** | 10 万张混元生图大池主力；内置防 DNS 重绑定与台账扣减失败补偿机制 |
| **主执行器 / 异构负责人** | **远端协同**（`alice`） | **仅 Mac 中枢收发**：飞书群投递 + 本地收发件箱（`alice-inbox` / `alice-outbox`） | **`alice/feishu-collab`**（远端飞书协同回执） | • **专属网页间接执行**：**`remote-collab/flow-browser`**（Flow 点券）、**`remote-collab/gemini-browser`**（Gemini 网页）<br/>• **远程算力**：**`alice/remote-gpu`**（Kaggle T4×2 / Colab ComfyUI） | 异步信箱制，不占本地并发池（单图 `≤20MB`、最多 `24` 张、信箱包 `≤32MB`） | 作 `assignee` 执行跨端协同、专属浏览器生图/视频与远程 GPU 渲染；作 `lead` 负责人可通过信箱执行 `split` / `approve` / `reject` |
| **可插拔个人智能体 / 外部 MCP 执行器** | **自定义智能体**（`registered_agents` / `plugins.customAgents`，如 `my-agent`、`openclaw` 等） | **双传输通用 MCP**（`POST /mcp` 或 `stdio mcp-server.mjs`）或 Hub 直调 `openai-compatible` / 本地 `cli` / 远端 `webhook` | 按注册配置决定（`mcp/external`、`gpt-4o-mini`、`cli/custom`、`webhook/remote` 等） | 支持在 Web「🧭 接入与插件」面板、REST `/api/plugins/agents` 或 MCP `plugin_manage` 运行时热注册、改模与移除；内置角色亦可通过 `disabledAgents` 按需停用隐藏 | `mcp-worker` / `webhook` 为异步回执制（Hub 重启保留运行态）；`openai-compatible` / `cli` 遵循任务超时预算 | 零私有网关/零专有 CLI 开箱即用；通过 `task_claim` 领单获取隔离 Worktree 与 `TASK.md`、`task_report_progress` 报进度、`task_ask_question` 提门禁、`task_submit_result` 交单，并可通过 `collab_*` 驱动双盲方案与只读二审 |
| **受管协作 · 双盲独立方案** | **方案 A / 方案 B**（`plan-dsh` / `plan-codex` / `plan-gemini` / `plan-claude`，对应 Agent ID：`dsh` / `codex-plan` / `gemini-plan` / `claude-plan`） | 由 `Collaboration` 自动创建的受管只读子任务 | 默认组合 **`plan-dsh` + `plan-codex`**：<br/>• `dsh`：DSH 默认优选 / `auto/deepseek-v4.1-flash`<br/>• `codex-plan`：**`auto/gpt-6.2-sol`** | • `gemini-plan` 默认：**`antigravity/gemini-4-neon-high`**<br/>• `claude-plan` 默认：**`antigravity/claude-sonnet-5-5-high`** | 计入各自执行池<br/>只读超时 **`1h` ceiling / `15m` idle** | 主任务派单前互不可见地独立输出技术方案、取舍与验证路径 |
| **受管协作 · 双盲方案汇总** | **双盲方案汇总**（`merge` → 固定 `dsh`） | DSH 执行器 | 同 `dsh` 默认优选（兜底 **`auto/deepseek-v4.1-flash`**） | 瞬态失败自动切换备选免费池线路 | 计入 `dsh` 池<br/>超时 **`4h` ceiling / `15m` idle** | 融合 A/B 两路方案共识与分歧取舍，生成可执行步骤清单注入主任务 `TASK.md` |
| **受管协作 · 只读代码审查** | **Codex 只读审查**（`review` → 固定 `codex-review`） | Codex 只读沙箱（`>21,000` 字自动挂载主任务 Worktree 只读检视） | **`auto/gpt-6.2-sol`** | 同 Codex Magpie `auto` 路由组策略 | 计入 `codex` 池<br/>只读超时 **`1h` ceiling / `15m` idle** | 主任务进 `待验收` 后审查 Git Diff 与交付文本（最多 **2 轮**），仅输出 JSON `{blockers, suggestions}` |
| **受管协作 · 第三方 AI 裁判** | **第三方 AI 裁判**（`arbiter` → 动态选派） | 按 `pickArbiterAssignee()` 自动避开主任务执行者 | ① 负责人为 `whale/dsh` 且健康：优先 **`dsh`**<br/>② 否则避开主执行者选 **`claude-plan`**（`claude-sonnet-5-5-high`）→ **`gemini-plan`**（`gemini-4-neon-high`） | 兜底回退链：`dsh` → `codex-plan`（`auto/gpt-6.2-sol`） | 计入对应池 | 审查出现阻断项时客观区分真缺陷与吹毛求疵，输出 `approve` 或 `reject` 结论 |
| **自动品控 · 视觉评图器** | **负责人视觉评图**（`evaluateTaskImages`） | 本机混元视觉桥 / Magpie 多模态网关 | **第 1 顺位**：**`cloudbase/hy-vision-2.0-instruct`**（`:8788`） | **第 2 顺位**：`zhipu-2/glm-4.6v-flash`<br/>**第 3 顺位**：`antigravity-plugin/gemini-3-flash`<br/>支持人工覆写（`lead-manual`） | 后台异步非阻塞（单图 22s 超时） | 比对参考图与成片人物脸部一致性，排查手脚/关节/五官畸变（**任一异常一票否决打 `0` 分**） |
| **轻量工具 · 零现金标题整理** | **AI 标题规范化**（`title-normalizer.mjs`） | Magpie 短期 Key（`cost_limit_usd=0`）或本地确定性规则 | 仅准入当前健康已验证的**零现金 DSH 免费池**（`defaultPolicy.freeModels` 白名单 + 免费账号校验） | **严禁调用付费主池、临期体验包或 `dshAutoFallback`**；无可用免费池、超时、429 或异常输出时 100% 自动回退本地确定性规则算法 | 单条 `3.5s` 超时；批量 `8s` 整批预算 + 最多 `3` 路并发 | 统一提炼为 `[类别]·[动宾核心目标]`（`Intl.Segmenter` ≤26 字素、保留 `[n/m]` 序号），首次留痕 `spec.original_title` 且审计事件不递增 `status_version` |

---

## 三、完整任务处理流程场景与分支项全景表（Stage 0 → Stage 8）

| 阶段 | 核心动作与触发条件 | 参与方（含默认模型） | 正常主路径（Happy Path） | 全部分支项、门禁拦截与异常处理 | 阶段产出与状态变迁 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Stage 0<br/>新建任务与编排** | macOS 原生客户端 / Web / Android 新建任务、本机 Codex MCP/CLI 全权调用、临期卡一键建单、或从三端已完成任务与媒体卡片点击「据此新建 / 衍生」（`POST /tasks`）；支持随时触发单条/批量标题整理 | • `admin` / `dot` / `alice`（发起人或负责人）<br/>• `Hub Ledger`<br/>• `title-normalizer`（零现金免费池 / 本地规则） | 校验标题（留空自动取首行 24 字）、持久化 `created_by`、说明、仓库路径、节点（默认 `mac`）、负责人（默认 `whale`）及可选 `manual_model`、交付契约（`delivery_requires_diff` / `required_artifacts` / `require_ready`），自带可重入事务落库 | • **未指定 vs 已指定执行者**：未传 `assignee` 进 **`待拆解`**；传了 `assignee` 进 **`已分派`**<br/>• **双轨归属（`task_scope`）**：协作受管节点（`managed_job`）、`spec.system_task`、`spec.origin='sweep_auto'`（含旧库 `auto_sweep_state` `sug:*` 自动迁移）及 `hub`/`sweep`/`system` 根任务归 **`system`**；人工与拆分/扇出子任务归 **`mine`**，工作台默认聚焦「我的」并支持展开三色行内血缘树<br/>• **零现金标题整理（`/tasks/:id/normalize-title` · `/api/console/tasks/normalize-titles`）**：仅用已验证零现金 DSH 免费池或本地确定性算法规整至 `≤26` 字素；已规范或含 `[n/m]` 序号默认跳过（`force=true` 强整并保留序号）；首次改名写 `spec.original_title` 与 `标题整理` 事件且**不递增 `status_version`**<br/>• **通用输入附件（`input-attachments.mjs` · `POST /tasks` `input_files` · `POST/DELETE /tasks/:id/inputs`）**：Web 端支持输入框直接粘贴、拖拽与「+」直选文件，Android 端提供克制微感知「+」三项菜单（Photo Picker 相册 / 相机 / SAF 多选文档）与 `contentReceiver` 粘贴；支持常见图片与 Word / Excel / PPT / Markdown / PDF / CSV / TXT / ZIP（单文件 `≤25MB`、单任务 `≤50MB`、最多 `24` 个），安全落盘 `workspaces/<id>/inputs/` 且不误锁代码执行者<br/>• **父子拆解（`split`）**：父任务转为 `执行中`（跟进子任务），批量创建 `1~100` 个子任务（`alice` 拆单自动入队 `alice_split`）<br/>• **多通道对比生图（`fanout_channels`）**：父任务进 `执行中`，按通道创建并行子任务并拷贝 `inputs/` 参考图；任一步失败**全量事务回滚**<br/>• **串行依赖链（`depends_on`）**：绑定前置任务 ID；「据此新建」自动带入依赖与前序摘要<br/>• **创建硬拦截（400）**：① Win 节点选了 `macos_app` 工程或选了 `alice`/`dot`/`grok`/`cloudbase-image`；② `Flow/Gemini` 浏览器资产未指派 `alice`；③ 手动模型名称格式非法 | `待拆解` 或 `已分派`<br/>（拆分/扇出父任务为 `执行中`） |
| **Stage 1<br/>前置双盲方案<br/>（可选）** | 开启 `blind=true` 后点击「启动双盲方案」或建单勾选 `start_now=true`（`collaboration.launch('plan')`） | • **方案 A/B**：默认 `plan-dsh` + `plan-codex`（`auto/gpt-6.2-sol`）<br/>• **汇总方**：`dsh` | 并行创建并启动 2 个只读方案子任务（`codex-plan` 由外层单层只读 Seatbelt 守护仓库与 `/Library/Developer` 只读访问，避免嵌套 `sandbox_apply` 拒绝）→ 各自核实源码产出 `REPLY.md` 进入 `待验收` → 启动 `merge` 汇总任务读取两路方案（上限 `512 KiB`）产出可执行步骤清单 | • **自动 vs 手动串联**：父任务开启 `auto_approve=true` 且总闸 `automation.autoApprove=true` 时，两路方案完成自动通过 → 自动发起 `merge` → 汇总完成自动通过并**自动启动主任务**；否则通过前端引导条一键点击推进<br/>• **超长截断容错**：单路方案 `>12,500` 字时采用「前 `9,500` + 后 `2,800` 字」首尾双保留<br/>• **未启动恢复入口与未读源码阻断（409）**：① 双盲汇总未完成前直接派发主任务被 `beforeDispatch` 拦截（`collaboration_plan_pending`）；② 任一分支未启动（`已分派`）或中断时，协作引导条、DAG 节点与父任务操作区均提供单路「▶ 恢复启动 / ↻ 重试」入口；③ 方案若未查到仓库源码（`source_unverified`）严禁进入汇总（`collaboration_source_unverified`），直接暴露「↩ 打回并重跑」入口 | 汇总结论落库，主任务保持 `已分派` |
| **Stage 2<br/>派单门禁、队列<br/>与动态选模** | 手动点击「开始执行」/ `POST /tasks/:id/resume` / `drainQueue` 自动出队 / `16:00` 或每小时 `Sweep` 巡检执行（`dispatcher.start`） | • `Hub Dispatcher`<br/>• `MagpieSource`<br/>• `NodeManager` | 核验门禁通过 → 自动物化任务书跨工作区引用至 `inputs/refs/` → 按「手动模型 > 预设资产模型 > 充裕升档 > 临期优先 > 默认基线」选定 `provider/model` → 写入 `task_runs(reserved)` | • **队列总闸与公平轮转**：`automation.dispatch=false` 时暂停后台自动出队（手动派发不受影响）；`fairQueue.enabled=true` 时按父任务轮转取单防大扇出占满并发池<br/>• **跨工作区引用物化与告警（`workspace-refs.mjs`）**：自动识别 `hub/workspaces/<id>/...`（含 8 位短 ID），脱敏复制至 `inputs/refs/<shortId>/...` 并记 `跨工作区物化` 事件；无法物化时写 `引用物化告警` 事件并在派发响应附加 `warnings`（`spec.strict_cross_workspace_refs=true` 时硬拦截 `409 cross_workspace_ref_missing`）<br/>• **5 类自动入队等待（防丢单，恢复自动续派）**：<br/>  1) `waiting_dependency`：前置 `depends_on` 任务未 `已通过`<br/>  2) `waiting_breaker`：断路器开启且目标池连续 `infra`/`auth` 失败达阈值处于冷却熔断中<br/>  3) `pool_busy`：并发池已满（四大池上限 `3`，混元池上限 `1`）<br/>  4) `waiting_quota`：短窗余量 `<20%`、读数陈旧或未知（展示读数与 `UTC+8` 重置时间）<br/>  5) `waiting_node_health`：Win 节点 Tailscale、心跳或本地 Agent/Magpie 未就绪<br/>• **8 类硬阻断（409）**：① `paused_at` 手动暂停（后台队列与显式 `resume:false` 保持锁定；HTTP `POST /tasks/:id/dispatch` 省略 `resume` 时默认解暂停，同步提供 `POST /tasks/:id/resume`）；② `not_ready` 未达就绪线（缺执行人/说明/验收标准）；③ `dead_lettered` 已入死信待人工 `/requeue` 重投；④ `pending_gate_question` 待门禁确认；⑤ `reconciling` 待对账；⑥ `agy` 认证门禁未过（细分 `AGY_CLI_MISSING` / `AGY_AUTH_UNREADY` / `AGY_ACCOUNT_MISMATCH` / `AGY_AUTH_INCOMPATIBLE` / `AGY_AUTH_TIMEOUT`，严禁凭文件存在或退出码 `0` 放行，无法核验时明确报不兼容而非误判未登录）；⑦ Codex 选了媒体或仓库未入白名单 / Grok 带了仓库；⑧ 共享池现金余额 `<$5` 待确认 | `已分派` → `执行中`<br/>（或留在 `dispatch_queue` 排队；无法物化引用附带 `warnings`） |
| **Stage 3<br/>工作区隔离、<br/>基线固化与<br/>任务书组装** | `execute()`（Mac 本地）或 `executeRemote()`（Win 尾网投递）或 `notifyAlice()`（飞书投递） | • `Hub Worktree`<br/>• `SandboxPolicy`<br/>• `Magpie Gateway`<br/>• 所选主执行器 | 创建 `workspaces/<id>/` → 代码任务切出或复用独立 Git Worktree `agent-task/<id>`（对齐 `base_head`、按 `include_uncommitted` 带入主仓未提交状态、重派先固化未提交改动再无损刷新至最新 HEAD）→ 生成声明式 Seatbelt 策略并写 `.sandbox-audit.json` → 组装自包含 `TASK.md` → 签发短期受限 Key → 启动进程 | • **工作区基线与状态固化（`worktree.mjs`）**：① 首次创建按 `base_head` 对齐并支持 `include_uncommitted=true` 将主仓未提交/未追踪改动固化为基线提交（未声明且主仓脏时在 `TASK.md` 与 `工作区基线` 事件显式提示）；② 重派复用旧工作区或重建分支时先自动提交固化未提交改动，再快进或无损合入最新基线 HEAD（冲突自动回滚保留前轮成果；Win 同步仓同步刷新 HEAD 并固化）；③ 任何情况下严禁静默清零未提交改动<br/>• **Mac Seatbelt 声明式精确放行（`sandbox-policy.mjs`）**：默认保持离线收紧；基础放行系统 Node/npm 只读目录与源仓只读 `node_modules`（工作区软链并写 `git info/exclude` 保工作区干净）；按任务声明精确放行外部只读参考路径（`read_only_paths` / 任务书 `只读参考路径：` 声明，严禁敏感目录）、本地回环静态服务（`allow_local_server`）与无头 Chrome（`allow_headless_browser` / `allow_visual_check`），全部放行项落盘 `.sandbox-audit.json` 可审计<br/>• **自包含 `TASK.md` 组装内容**：验收标准 + 临期包约束 + 上次打回意见 + **任务输入附件清单（`inputs/*` 类型、大小及独立 Worktree 下的直接读取路径提示）** + 门禁裁决说明 + **`TASK_LIFECYCLE.md` 开发前后必读与更新要求（仓库含该文档时自动注入）** + **工作区基线与前轮固化提交摘要** + **跨工作区引用映射表（`inputs/refs/<shortId>/...`）与告警** + 前置依赖报告（`48,000` 字上限，附属 `.md` 脱敏拷入 `inputs/`）+ 双盲方案汇总 + 源仓未提交快照<br/>• **调用前解封会话探活（`verifyRouteUnblocked`）**：今日曾避让线路或临期快消包调用前先签发 `$0.2` 探针发 `ping`；**通过则自动清除今日避让继续执行；仍受限则立即停止退回 `已分派`，严禁切换常规付费池**<br/>• **Win 投递与引用同步**：同步 `input_attachments`（`inputs/*`）与 `referenced_documents` 至 Win 工作区 `inputs/`；节点连接异常清理预留 `run` 并回 `waiting_node_health`；Hub 本地源仓物化、打包或 Win 校验失败则清理预留 `run`、记录原因并回「已分派」，修复后手动派单 | `task_runs.state = launched`<br/>生成 `TASK.md`、`.sandbox-audit.json`、实时 `logs/<id>.log`、`PROGRESS.md` |
| **Stage 4<br/>运行中交互、<br/>控制、容灾与<br/>远端自愈收敛** | 执行器在沙箱/Worktree 内编码、调研、生图或等待远端回执 | • 主执行器（默认模型见表 1）<br/>• `admin`（门禁审批 / 补绑仓库 / 暂停终止）<br/>• `Win Watchdog` | 在动态活动续期预算内（只读 `1h/15m`、Codex `3h/30m`、DSH `4h/15m`、其他 `4h/30m`）产出 `REPLY.md`、仓库代码变更或 `outputs/*` 媒体产物 | • **分支 A · 沙箱外网与仓库挂载门禁 `ask_question`（兼容执行中/暂停态 + `POST /tasks/:id/repository`）**：已建任务支持在 `待拆解 / 已分派 / 已打回` 态补绑或切换仓库；默认安全沙箱中执行者写出 `ASK_QUESTION.json`（`network_access` 申请外网，或未绑仓任务写 `repository_access` 附 `requested_repository` 申请挂载仓库）→ 暂停回 `已分派（待门禁确认）` 并推送通知 → 管理员三选一：① **通过**（按申请范围放开外网或自动绑定仓库挂载隔离 Worktree 续跑；仅批仓库不额外开外网）；② **不通过**（写 `QUESTION_ANSWER.md` 保持原边界续跑）；③ **不通过并结案**（直接 `已打回`）。**执行中调用 `answer-question`** 直接落盘网络预审批返回 `200`；**暂停态调用 `answer-question`** 一次调用写入并返回 `200`（传 `resume:true` 立即解暂停续跑）<br/>• **分支 B · 手动暂停（`pause`）与终止（`cancel`）**：先将 Worktree 未提交改动自动固化至任务分支，再中止进程（Win 调 `taskkill /T /F`）并吊销短期 Key；`pause` 写 `paused_at` 级联暂停子任务（HTTP `/dispatch` 或 `/resume` 可恢复）；`cancel` 进 `已打回`<br/>• **分支 C · 上游 `429/5xx` 自动容灾与每日避让**：非手动模型且非临期任务自动重签 Key **切换最多 2 条备选线路**；`429` 一次或常规报错两次记入 `model_daily_quarantine`（`auto`/`grok`/`cloudbase` 与本地 `Relay HTTP 429` 豁免；`antigravity` 按单模型隔离）<br/>• **分支 D · `agy` 鉴权自愈**：遇 OAuth `401` / `EOF` 自动刷新凭证并 `--resume` 断点续跑<br/>• **分支 E · Win 远端有界收敛与双层看门狗自愈**：Win 心跳与进度回调实时刷新 `task_runs.updated_at` 与 `tasks.updated_at`；Win 运行结束持久化 `.run-result.json` 并按 `[0, 1.5s, 4s, 8s]` 重试 `/complete`；Hub `reconcileRemoteRuns()`（5s 周期 + 心跳触发）对 `active_tasks` 失踪满 `15s` 的任务拉取 `GET /worker/tasks/:id/status`（`≤20s` 收敛），节点离线/心跳陈旧满 `120s` 或超出硬上限 `+60s` 自动收敛释放并回填日志真实 `tokens`。Win 侧由 `watchdog-win-worker.ps1`（独立 Hidden 进程组 + 命名互斥锁 + 每 15s `/worker/health` 探活 + 2–15s 重启）与 1 分钟守护计划任务 `${TaskName}Guardian`（及跨平台 `supervisor.mjs`）保障退出 `≤5s`、看门狗异常 `≤60s` 自动拉起恢复接单 | 正常结束进入结算；或转入 `待门禁确认` / `已暂停` / `已打回` / 有界收敛释放 |
| **Stage 5<br/>结算对账、失败分类<br/>与产物/评图门禁** | 执行进程退出、Win 回调 `/complete`（或 Hub 拉取 `/status` 收敛）、或远端协同提交飞书/信箱回执 | • `Hub Dispatcher`<br/>• `MagpieSource`<br/>• `FailureTaxonomy`<br/>• **视觉评图器**（默认 `cloudbase/hy-vision-2.0-instruct`） | 先自动固化 Worktree 未提交改动至任务分支（`consolidateWorktree`）→ 吊销短期 Key → 核对/多格式回填真实 `tokens`（支持 Codex 多行 `tokens used`、`total_tokens`、JSONL 用量累加与日志兜底）及 `updated_at` 写入账本与节点矩阵 → 通过交付门禁进入 `待验收` 并生成只读 `taskChecks` 核验清单 | • **会员制 vs 严格对账分支**：默认 `reconcileRemoteUsage=false` 直接结算；严格模式进 `执行中（待对账 reconciling）`，需人工 `POST /reconcile` 选 `release`（回 `已分派`）或 `close`（进 `已打回`）<br/>• **失败七分类、断路器与死信**：失败时 `classifyFailure` 自动按 `quota / gate / auth / timeout / infra / executor / unknown` 写入 `task_failures`，按开关驱动池断路器熔断（连续 3 次 `infra`/`auth`）或死信隔离（连续 5 次中断）<br/>• **实施类空交付门禁（`delivery_requires_diff=true`）**：Worktree 相对基线 `changed_files === 0` 时拦截进 `待验收`，退回 `已分派` 续作<br/>• **源码走查核验门禁（`sourceInspectionBlock`）**：绑定代码仓的方案/走查任务若未能打开源码（沙箱命令全阻断或报告声明仓库未读取/仅含未核实清单），结算时拦截进 `待验收` 退回 `已分派`；对历史已入 `待验收` 的同类任务同步标记 `源码已核验=fail` 并拦截验收通过（`source_unverified`）<br/>• **远端协同实质媒体强门禁**：生图/视频/浏览器/GPU 叶子任务无有效媒体文件（严查 `nlink===1` 及图片/视频容器头）严禁进 `待验收`<br/>• **CloudBase 台账补偿**：扣减失败保留图片并写 `LEDGER_COMPENSATION.json` 待补偿单<br/>• **负责人自动视觉打分**：生图进 `待验收` 后三级视觉模型链打 `0–100` 分（崩脸、手脚/关节/五官畸变**一票否决打 `0` 分**） | 成功：`执行中` → **`待验收`**<br/>失败：`执行中` → **`已分派`**（记录 `执行中断` 及失败分类） |
| **Stage 6<br/>只读代码二审<br/>与分歧裁决<br/>（可选）** | 任务处于 `待验收` 且开启 `review=true`（手动发起或 `auto_approve` 自动发起） | • **二审**：`codex-review`（默认 `auto/gpt-6.2-sol`）<br/>• **AI 裁判**：`arbiter`（默认 `dsh` 或 `claude-plan` / `gemini-plan`）<br/>• `admin` | 打包说明（标题以首次 `spec.original_title \|\| task.title` 为摘要基准，防止整理标题误触发重审） + 验收标准 + Git Patch + 交付文本（`>21,000` 字自动挂载只读 Worktree）→ `codex-review` 输出 `{"blockers":[],"suggestions":[]}` | • **零阻断直通**：`blockers.length === 0` 解锁通过门禁（`auto_approve` 且总闸允许时自动验收通过）<br/>• **有阻断项（`blockers > 0`）三条路径**：<br/>  1) **第三方 AI 裁判（`arbiter`）**：输出 `approve` 直接记录裁决并放行通过；输出 `reject` 则**保留 Worktree（`keepWorktree=true`）**打回返修（`auto_approve` 且返修 `≤2` 次自动重派）<br/>  2) **人工快捷裁决（`resolve`）**：填写裁决说明豁免阻断（支持一键同步通过）<br/>  3) **第 2 轮复审与阻塞态**：满 2 轮仍有阻断且未裁决时进入 **`阻塞待裁决`**，裁决前严禁通过；交付内容变动后旧审查哈希自动失效需重审 | `待验收`（`待审查` / `阻塞待裁决` / `分歧已裁决`） |
| **Stage 7<br/>最终验收、归档<br/>与依赖接续** | 人工点击「验收通过 / 仅验收 / 打回」（`POST /tasks/:id/review`）、远端信箱验收、或流水线自动通过 | • `admin` / `alice` / `hub`<br/>• `MediaArchive` | 校验任务处于 `待验收`（非待验收态返回结构化可读原因 `409 review_invalid_status` 与可执行指引）、子任务全部已通过、远端媒体已落盘、二审已清零或已裁决 → 更新状态并唤醒下游依赖与父任务 | • **分支 1 · 打回重做（`reject`）**：必填原因，`reject_count + 1`，**先将工作区未提交改动自动提交固化至 `agent-task/<id>` 分支留痕**，再移除隔离目录（AI 裁判返修保留目录），重派可无损续改；置 `已打回` 后**自动回退 `已分派`**；若有父任务同步退回 `执行中`<br/>• **分支 2 · 仅验收不发布（`auto_release: false` 或总闸 `automation.autoPublish=false`）**：置为 **`已通过`**，唤醒下游 `depends_on` 依赖任务入队并刷新父任务（全部子任务通过时汇聚 `child-artifacts/` 进 `待验收`），**跳过自动编译发布**（若因总闸关闭则记 `自动化总闸拦截` 事件）<br/>• **分支 3 · 验收并自动编译发布（默认）**：置为 **`已通过`**，唤醒依赖与父任务，异步启动 Stage 8 编译发布流水线<br/>• **分支 4 · 媒体四段式归档与无限画布**：灯箱挑片（支持 `≥80分` 筛选）→ 按 `日期_模型_场景_序号` 归档至「工作 / 生活」（全局 `MD5` 去重）→ 一键交接 `Infinite Canvas (:3000)` | **`已通过`**（或打回重回 **`已分派`**） |
| **Stage 8<br/>自动落仓、单测、<br/>编译打包与发布** | 验收通过钩子自动触发，或人工点击「手动合入 `/land`」「重新编译发布 `/release`」（默认毫秒级异步静默投递，`wait=true` 支持同步等待） | • `SelfIterate`（Mac 构建引擎）<br/>• `WinRelease`（Win 构建引擎）<br/>• `DrainReloader` | **① 毫秒级标记 `running` 并加活跃发布锁、归位未跟踪 `repository/outputs/` 产物** → **② 后台异步子进程执行 Worktree 单测与 Dashboard CDP 门禁（零阻塞事件循环）** → **③ 合并入主分支并清理 Worktree** → **④ 按工程类型编译打包注册安装包** → **⑤ 通用 macOS 工程本机 `.app` 覆盖 / 推送 GitHub `origin`** → **⑥ 主动推送完成/异常通知，解锁并按需热重载** | • **异步静默执行与完成通知**：确认合入发布后立即关闭弹窗，运行期列表显示 `后台静默发布中` 徽章且详情横幅按 `test / merge / build / push` 静默刷新阶段；完成或受阻时通过 WebSocket 事件直推与状态对比双通道触发 Web 右上角 Toast + `消息` + 失焦/后台系统原生桌面通知及 Android `App_Push`（覆盖 `succeeded` / `partial` / `failed` 及重试 `updated_at` 变更）<br/>• **单测与冒烟门禁（`land_tests_failed`）**：合入前在隔离 Worktree 跑全量单测 `hub/test/*.test.mjs` 或 Node `test:integration` / `npm test`（依赖清单一致时临时挂载源仓 `node_modules`，`npm test` 报 `dist/` 缺失自动执行 `build` / `build:mock` 后复跑并在 `finally` 清理临时软链与 `dist/`；人工/脚本合并清单同步配套 `node hub/scripts/smoke-gate.mjs` 四链路冒烟及默认页面实测，`--skip-ui` 可单次跳过 CLI 页面实测）；失败精准提炼报错行号并**阻断合入**，保留 Worktree 记 `落仓待处理`<br/>• **工作区交付物防污染归位**：执行器误写至 `<worktree>/outputs/` 或未跟踪根级 `TASK.md / PROGRESS.md / REPLY.md` 的交付文件在暂存提交前自动迁回 `<workspace>/outputs/` 并同步重写 `task.artifacts`，严禁合入污染目标业务仓库<br/>• **页面实测（`land_ui_smoke_failed`）**：Mac Hub 与 Win Worker 在 `agent_console` 候选改动包含 `hub/src/dashboard/` 时合入前运行 Node 22 原生 Chrome CDP。临时 Ledger 与随机回环端口提供配对和任务样例。约 20 秒内验证首屏、弹窗、导航、筛选、任务详情，「我的 / 系统 / 全部」计数切换、三色行内血缘树展开与 `REPLY.md` 回执、全部折叠、单条/批量标题整理，以及巡检页 RSI 自检、秘书简报未配置飞书降级与提案确认立项并回收浏览器和 Hub。浏览器缺失或沙箱拒绝启动时记录跳过并继续合入。页面报错与交互失败阻断合入<br/>• **主仓脏 / 合并冲突回滚（`land_repo_dirty` / `land_merge_conflict`）**：主仓有未提交受控改动时拒合；合并冲突立即 `git merge --abort` **无损回滚**并列出冲突文件<br/>• **编译失败（`stage='build'`）**：记录编译器核心报错并发出 `自动编译失败` 通知，修复后可点 `/release` 重试<br/>• **远端推送部分完成（`state='partial'`）**：`git push` 失败时保留本地合入与构建包，标记为 `自动发布部分完成`<br/>• **平台自迭代与三档热更新（`agent_console`）**：遵循 8 处版本锁步契约，仅按需编译 Android OTA APK，不再触发旧 `macos/` Swift 单测、编译或 `/Applications/AgentConsole.app` 覆盖（独立桌面端 `../shero` 按通用 `macos_app_script` 工程独立构建，且 `.ossignore` 排除 `macos/` 与 `docs/macos/`）；合入推送后按改动执行 ① `hot_config` 免重启；② `hot_assets` 广播 WS 刷新前端资源；③ `drain_restart` 等待在途任务与发布锁归零后平滑退出由 `launchd` 拉起 | 代码落入主分支 `HEAD` + 安装包入库 + 本机应用/远端 `origin` 同步完成 |

---

| 任务视图字段 | 依据 | 卡片展示 |
| :--- | :--- | :--- |
| `task_scope` | `managed_job`、`spec.system_task`、`spec.origin='sweep_auto'` 与根任务 `created_by` | 驱动「我的 / 系统 / 全部」双轨分流精确计数（`我的 + 系统 = 全部`）与批量标题整理范围过滤。 |
| `spec.original_title` | 首次标题整理前持久化保留的原始标题（只读视图同步脱敏） | 详情区标题旁悬浮及下方展示原标题，并作为 `Collaboration.packet()` 审查摘要的稳定标题基准。 |
| `ops_badge` | 隔离副本差异、二审或裁决、`last_landed`、`release` 与验收检查 | 异常优先展示。落仓后显示热更新模式和产物，UI 冒烟通过可附加「已点过」。仅验收且保留副本时仍显示副本状态。 |
| `last_landed.ui_smoke` / `release.ui_smoke` | UI 实测结果、候选提交、检查项、耗时和时间或跳过原因 | `taskChecks` 显示「页面实测已点过」。通过为 pass，跳过为 pending，失败为 fail。通过时点亮运维徽章「已点过」。 |
| `watchdog` / `heartbeat_at` | [task-watchdog.mjs](./hub/src/task-watchdog.mjs) 结合内存/持久化心跳（`POST /tasks/:id/heartbeat`、日志/进度回调、`spec.last_heartbeat_at`）、运行态与子任务/依赖活跃度只读派生 | 对「执行中 / 已分派」超阈值无活动任务显式标出 `stalled`、`stuck_at`、`reason_code`、`reason`、`last_activity_at`、`stalled_seconds`、`suggested_action`（支持 `GET /tasks?stalled=1` 筛选）；有心跳续命的长任务、手动暂停任务与活跃子任务父单免误报；只读标记，绝不自动删除或重跑。同步在 `GET /health` 的 `task_watchdog`、`component_details`（含 `infinite_canvas:false` 原因/影响/降级/动作）与 `degradations` 中可行动暴露。 |
| `anomaly_digest`（`/api/anomalies/digest`） | [anomaly-digest.mjs](./hub/src/anomaly-digest.mjs) 消费看门狗、`health` 降级信号与「待验收 / 已打回」积压老化分桶（`<24h` / `1–3天` / `3–7天` / `≥7天` + 最老 Top N），经 SQLite `anomaly_digest_state` / `anomaly_digest_runs` 持久化差量去重；[anomaly-digest-consumer.mjs](./hub/src/anomaly-digest-consumer.mjs) 经 SQLite `anomaly_digest_deliveries`（全部经 `recordHeartbeatOnlyWrite` 零 `dbStamp()` 失效）提供 Hub 内定时评估与主动消费闭环 | 生成只报变化的异常摘要（`changes.new` / `changes.worsened` / `changes.recovered` + `active` + `backlog_aging`），每条包含 `what`、`since`、`severity`、`suggested_action`；同一异常不重复轰炸，严重度上升或停滞跨阈值档（`1×/2×/4×/8×`）才再报，恢复报一次并清状态，支持 `idempotency_key` 幂等重放与重启持久化；`GET /health` 与 `GET /api/anomalies/digest` 为只读预览（附 `consumer` 状态），`POST /api/anomalies/digest` 原子推进状态。主动消费端默认关闭（`enabled: false`），显式开启后按 `intervalSeconds` 定时评估、仅在有变化时经已有 `AnomalyNotify.sendDigest`（飞书群 / 巡检飞书 / 已配 Webhook）发一条合并可行动摘要，受 `minIntervalSeconds` / `maxPerHour` / `maxPerDay` 与 `retryBackoffSeconds` 防轰炸保护；`dryRun`、节流或发送失败绝不提前推进已报状态（不吞变化），发送失败通过日志与 `/health`（`anomaly_digest.consumer` + `health_status/health_summary`）可观测，且绝不自动删单、改态或重跑。 |

### 3.1 Phase 1 双通道 `Hub API v2` 与独立 `pty-daemon` 交互式会话契约速查

| 能力域 | 接口 / 通道 | 核心契约与保护红线 |
| :--- | :--- | :--- |
| **契约版本与错误信封** | 全部 `/v2/*` 与 `/(api\|v2)/tasks/:id/bundle` | 全部 2xx/3xx/4xx/5xx 响应一律附带 `X-Hub-Contract-Version: 2.0`，错误统一返回 `V2ErrorResponse`（`{contract_version, ok:false, error:{code, message, details}}`）；严格遵守单一事实源 `hub/contract/v2/v2.schema.json`，绝不破坏任何既有 v1 路由 |
| **轻量聚合态与单任务 Bundle** | `GET /v2/state` · `GET /tasks/:id/bundle` | `GET /v2/state` 剥离 `description`/`artifacts` 并对采样曲线自适应降采样，首屏 `< 20 KB`（含 `pty_daemon` 连通态/架构/`4 MiB` 缓冲、`urgent_counts`、`tasks`、`sessions`、`quotas`、`nodes`、`automation`、`boot_epoch`、`seq`）；`GET /tasks/:id/bundle` 单次非阻塞并发聚合 `task`/`checks`/`collaboration`/`manifest`/`diff_summary`/`events`/`outputs` |
| **逐文件无截断 Diff** | `GET /v2/{tasks,sessions}/:id/diff/files` · `diff/file?path=&max_bytes=` | 走异步 `listWorktreeDiffFilesAsync` / `getWorktreeFileDiffAsync`，突破旧 `diffWorktree` `64 KiB` 总补丁上限；路径逃逸、绝对路径与 `.git` 内部路径严格返回 `400 invalid_diff_path` |
| **7d 额度采样与斜率** | `GET /v2/quotas/samples?days=7&provider=` | `QuotaSampleStore` 每 5 分钟写 SQLite `quota_samples`（保留 8 天）并包裹于 `ledger.recordHeartbeatOnlyWrite`，零 `dbStamp()` 失效与零缓存雪崩；按重置跳变切段估算消耗斜率、距 20% 余量小时数与 48h 临期批次 |
| **双通道 WebSocket v2** | `WS /v2/events?since=&epoch=` · `WS /v2/pty/:id?cursor=&mode=interactive\|observer` | 控制面与数据面物理分离：控制面维持 `3000` 帧环形缓冲、epoch 失配或越界立即发送 `resync_required`；数据面走二进制帧与 `12ms/32KB` 聚合、`2 MiB` 高水位反压（`interactive` 暂停 master fd 零丢字节、`observer` 只读隔离降级摘要且禁注 stdin/signal） |
| **独立防重启 `pty-daemon` 与热重载** | `hub/pty-daemon`（原生 `arm64` Go）+ `DrainReloader` / `shutdown()` | `pty-daemon` 独立运行于 `0700/0600` Unix Socket，默认单会话 `4 MiB` 字节环形缓冲；Hub 重启前广播 `hub.draining` (`active_sessions_preserved=true`) → 以 WS `1012` 关闭客户端 → 停 `quotaSamples` → 仅 `ptyClient.disconnect()`（**绝不杀任何 PTY 子进程**）；新 Hub 启动 `< 1s` `reconcileWithDaemon()` 接管全量存活会话，客户端凭游标无损补全中文与 ANSI 输出（0 丢字、0 重复、0 `U+FFFD`） |
| **交互式 PTY 两步 `land/push`（`DEC-07=B`）** | `POST /v2/sessions/:id/land` · `POST /v2/sessions/:id/push` | 共享单仓 `withRepoLock` 串行互斥锁。Step 1 `land` 自动固化未提交改动 → 默认执行单测门禁（可选 `{skip_tests:true}`）→ 脏仓/冲突自动 `git merge --abort` 回滚 → 合入本地主分支写 `landed_local` + `landed_commit`（**严禁 `git push`**）；Step 2 `push` 强校验 `{expected_commit}` 幂等防覆盖，显式支持 `push_only` 与 `push_and_package` |
| **CLI 感知按需沙箱切换与只读二审** | `POST /v2/sessions/:id/sandbox` · `POST /v2/sessions/:id/review` · `DELETE /v2/sessions/:id` | 切换沙箱或关闭/强杀前必先自动固化 Worktree 未提交改动（零静默丢代码）；`codex`/`dot` 默认走 `codex_native`（`--sandbox workspace-write` 不套外层 `sandbox-exec`）或在显式 `seatbelt` 模式禁用内层沙箱防 macOS 嵌套 `sandbox_apply` 拒绝；`claude`/`gemini`/`agy`/`shell`/`dsh` 走 `sandbox-policy.mjs` 外层 Seatbelt；`review` 支持按需只读 `codex-review` 不改 Worktree 文件 |

## 四、全局策略与自动化开关对照表（`quota-policy.mjs`）

| 策略配置项 | 默认值 | 默认态行为 | 切换后分支行为 |
| :--- | :--- | :--- | :--- |
| `reconcileRemoteUsage` | `false` | 会员/周期额度模式：任务结束立即吊销短期 Key 核对用量并直接进入 `待验收`（Hub 重启自动释放未完运行免卡死） | `true` 时进入严格对账模式：运行结束先进 `reconciling`（`待对账`），未核清前禁止重派，可由人工 `POST /reconcile` 执行 `release` 或 `close` |
| `autoReleaseOnApprove` | `true` | 验收通过且有关联代码仓时自动执行落仓单测、编译打包、本机 `.app` 覆盖与 `git push` | `false` 时全局关闭验收后自动合入编译（仍可在任务详情手动点 `/land` 或 `/release`） |
| `automation` | `{dispatch: true, autoApprove: true, autoPublish: true}` | 三路自动化总闸全开（队列自动派发、流水线自动验收、验收后自动发布均生效） | 任一子开关设为 `false` 仅停对应自动化并记 `自动化总闸拦截` 事件，人工手动派发/验收/发布完全不受影响 |
| `agyGate.mode` | `'magpie'` | 派发 `gemini` / `claude` 前同时要求本机 `agy` 只读兼容探针通过（`配置的 Antigravity 账号` 已认证）且 Magpie 同步到已验证、短窗 `≥20%` 的 `antigravity` 额度窗口 | `'local'` 保持纯本机核验（缺行临时补齐，仍受健康度与 429 冷却约束）；`'magpie-fallback-local'` 优先使用已核实 Magpie 窗口，快照缺条目/未核实（含占位/拉取失败行）且本机 CLI 健康时记录 `MAGPIE_FALLBACK_LOCAL` 放行，存在已上报耗尽/短窗保护时仍硬拦 `WINDOW_PROTECTION` 且不绕过 429 冷却 |
| `codexGate.mode` | `'magpie'` | 派发 Codex 默认要求 Magpie `auto` 路由组存在已核实可用额度行 | `'local'` 下 Mac Codex 的 `auto` 路由以本机 Codex CLI 检查替代额度窗口（缺行仅派单临时补齐，CLI 不可用报 `CODEX_CLI_UNAVAILABLE`，仍要求启用 Codex 成员、计费硬上限与冷却检查）；`'magpie-fallback-local'` 优先已核实 Magpie 路由组，快照缺条目/未核实或空目录且 Mac 本机 Codex CLI 健康时记录 `MAGPIE_FALLBACK_LOCAL` 放行，窗口耗尽仍硬拦 `WINDOW_PROTECTION` 且保留 429 冷却与计费硬上限（Win 保持 Magpie 核验） |
| `readiness.enforce` | `false` | 允许简化建单（标题留空自动取首行，验收标准可留空）；单任务可通过 `spec.require_ready=true` 独立开启 | `true` 时全局强制 Definition of Ready：缺 `执行人`、`目标说明`、`验收标准` 任一项在派单口拦截报 `409 not_ready` |
| `breaker` | `{enabled: false, threshold: 3, cooldownSeconds: 300}` | `task_failures` 表照常做 7 类失败归档记录，但不触发池级熔断拦截 | `enabled: true` 时同一池连续 `infra`/`auth` 失败达 `3` 次熔断 `300s`（入队 `waiting_breaker`），冷却后半开单任务试探恢复 |
| `deadLetter` | `{enabled: false, threshold: 5}` | 失败任务退回 `已分派` 可无限重试，不自动打死信标记 | `enabled: true` 时连续 `执行中断` 达 `5` 次自动写 `dead_lettered_at` 移出队列，需人工 `/tasks/:id/requeue` 重投 |
| `fairQueue.enabled` | `false` | `drainQueue` 按入队时间 FIFO 顺序取单 | `true` 时按来源父任务（`parent_id || task_id`）轮转取单，防止单个多通道扇出批次饿死其他任务 |
| `dot.isolated` | `false` | 本机全功能模式：继承 `~/.codex` 配置/技能并注入 `dot-auth.json` 全量控制台接口权限 | `true`（或 `phase2.dotIsolated: true` / `AGENT_CONSOLE_DOT_ISOLATED=1`）时启用宿主隔离，使用临时 HOME、空 SSH 代理且不注入 Hub 管理令牌（开源示例配置默认开启） |
| `autoSweep.enabled` | `false` | 每日 `16:00` / 每小时巡检仅生成待确认建议卡片与飞书提醒，由人工确认派发 | `true` 时对零现金免费池就绪任务自动派发（受单次 `600k`、日上限 `3M tokens` 与巡检熔断器保护） |
| `watchdog` | `{runningStaleSeconds: 1800, reservedStaleSeconds: 300, asyncRunningStaleSeconds: 7200, orphanRunningStaleSeconds: 600, assignedStaleSeconds: 21600, heartbeatGraceSeconds: 1800}` | 只读监测「执行中 / 已分派」任务停滞状态：有心跳续命（`POST /tasks/:id/heartbeat`、进度/日志更新）或已手动暂停任务绝不误报；超阈值在 `/tasks` 与 `/health` 显式暴露卡滞位置、原因、最后活动时间与已停滞时长，绝不自动删除或重跑 | 可通过 `/api/policy`、`config.json` 或单任务 `spec.watchdog_threshold_seconds` 调整各场景阈值 |
| `anomalyDigest` | `{stallTierMultipliers: [1, 2, 4, 8], backlogAging: {warnSeconds: 86400, escalateSeconds: 259200, criticalSeconds: 604800, oldestLimit: 5}, maxRunHistory: 50, notify: {enabled: false, dryRun: false, intervalSeconds: 300, minIntervalSeconds: 600, maxPerHour: 6, maxPerDay: 24, retryBackoffSeconds: 120, maxItemsPerSection: 5}}` | 异常主动闭环（只报变化）默认策略：停滞任务按 `1×/2×/4×/8×` 阈值跨档恶化再报；「待验收 / 已打回」按 `<24h / 1–3天 / 3–7天 / ≥7天` 分桶并给出最老 5 条；SQLite 持久化已报状态、恢复报一次并清状态；定时主动推送默认关闭（`notify.enabled: false`），显式开启前零外部发送且不吞变化 | 可通过 `/api/policy` 或 `config.json` 覆写停滞跨档倍率、积压老化阈值，或开启 `notify`（`enabled: true` / `dryRun: true`）、调整 `intervalSeconds`、防轰炸阈值（`minIntervalSeconds` / `maxPerHour` / `maxPerDay`）与失败退避（`retryBackoffSeconds`） |
| `jarvisMemory` | `{injectionEnabled: true, maxInjectBytes: 2048, maxInjectItems: 8, maxSingleMemoryBytes: 4096, defaultScopes: ['global'], includeStandingPreferences: true}` | Jarvis 统一记忆/上下文层默认保守策略：100% 本地 SQLite 存储、仅显式写入（`/jarvis/v1/memories*`，绝不自动吞聊天/文件/任务）、写入与召回双层密钥脱敏自检、`forget` 物理真删与过期自动不召回均留不含明文内容的只增审计；对话上下文按相关性/新鲜度在 `2048 B` 预算内可观测裁剪注入（仅 `global` + 当前对话 `conv:<id>`），记忆内容不进日志明文 | 可通过 `/api/policy`、`config.json`、`JARVIS_MEMORY_INJECTION_ENABLED=0` 或单任务 `memory_injection_enabled=false` 关闭注入（零注入）；亦支持调整 `maxInjectBytes`（`128–16384`）、`maxInjectItems`、`defaultScopes` 与 `includeStandingPreferences` |
| `jarvisMemoryCandidates` | `{enabled: true, retentionDays: 7, maxPending: 100, maxPendingPerScope: 50, duplicateThreshold: 0.65, conflictThreshold: 0.35}` | Jarvis 候选记忆确认队列默认策略：仅接受显式 API 提议（`/jarvis/v1/memories/candidates*`，代码无任何聊天/文件/任务自动采集路径），未确认候选独立存表、绝不进入 `jarvis_memories`、零召回零注入；提议即复用记忆层同一套密钥脱敏自检命中拒收、同 `scope` 重复/疑似冲突仅标提示不自动合并或覆盖；仅执行令牌 + 同源可确认/拒绝，确认经事务写入第 6 轮记忆层并物理删除候选行，拒绝与超过 `7` 天过期均物理删除且仅留不含明文的只增审计；只读令牌仅可查看无明文队列摘要/计数/最老候选年龄及无明文元数据列表，不可确认或拒绝 | 可通过 `/api/policy`、`config.json` 或 `JARVIS_MEMORY_CANDIDATES_ENABLED=0` 关闭（关断时提议接口返回 `403 MEMORY_CANDIDATES_DISABLED` 且零 SQLite 写入/零副作用）；可调 `retentionDays`（`1–30`）、`maxPending`（`1–1000`）、`maxPendingPerScope` 与重复/冲突阈值 |
| `jarvisTelemetry` | `{enabled: true, retentionDays: 30, maxRows: 5000, secretPolicy: 'reject', pruneIntervalWrites: 25}` | Jarvis 本地脱敏回合遥测默认策略：SQLite `jarvis_turn_telemetry` 仅存结构化元数据（路由类别、`fast/deep` lane、首帧与总时长、记忆注入计数与字节、额度消耗、成败与标准失败码），严禁对话明文/记忆原文/密钥落库；写入前脱敏自检默认命中拒绝（`reject`），写入异常完全隔离零回合副作用，按保留期与最大行数自动裁剪防膨胀；聚合接口 `/jarvis/v1/telemetry/*` 与离线黄金评测门禁 `npm --prefix hub run eval:golden`（零外部调用、零额度消耗）提供可量化回归校验 | 可通过 `/api/policy`、`config.json` 或 `JARVIS_TELEMETRY_ENABLED=0` 关闭（零写入）；可调 `retentionDays`（`1–365`）、`maxRows`（`1–100000`）与 `secretPolicy`（`'reject'` / `'mask'`） |

---

## 五、多工程自动识别与编译、打包、本机替换及热更新矩阵

| 工程类型标识（`kind`） | 自动识别特征 | 允许派单执行节点 | 自动编译打包节点与命令 | 归集交付产物（注册至安装包面板） | 本机覆盖安装 / OTA / 热更新特殊处理 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`agent_console`**<br/>（平台自迭代） | 同时存在 `hub/src/server.mjs` 与 `android/gradlew` | **Mac** / **Win** | • **落仓前（Mac/Win）**：`node --test hub/test/*.test.mjs`；Dashboard 改动执行 CDP 点击巡检（不再触发旧 `macos/` Swift 单测）<br/>• **Mac 编译**：改动含 `android/`（或强制重编）时跑 `./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon`（不再编译旧 `macos/`）<br/>• **Win 编译**：`gradlew.bat :app:assembleDebug --no-daemon` | `outputs/agent-console-v<versionName>.apk`（未触及 `android/` 且非强制重编时按需跳过） | • 新 APK 自动供手机端 `/api/app/update` 检测与 `/api/app/apk` 流式 OTA 升级<br/>• macOS 桌面端已解耦独立演进至平级私有仓 `../shero`（按通用 `macos_app_script` 工程独立构建，不再由 `agent_console` 自迭代或 `release:sync` 覆写 `/Applications/AgentConsole.app`）<br/>• 推送 `origin/main` 后 Mac Hub 按改动文件触发 `DrainReloader`（`hot_config` / `hot_assets` / `drain_restart`） |
| **`macos_app_script`**<br/>（macOS 桌面应用脚本工程） | 同时存在 `Tools/build.sh` 与 `Package.swift` | **仅限 Mac**<br/>（Win 派单与发布双层拦截） | **仅 Mac**：<br/>1. `/bin/bash Tools/build.sh .build/<App>.app .build`<br/>2. `/usr/bin/codesign --verify --strict .build/<App>.app` | `outputs/<App>.app.zip`（经 `ditto -c -k --sequesterRsrc --keepParent` 打包） | 若本机存在 `/Applications/<App>.app`：<br/>1. `osascript` 平稳退出运行中的旧实例<br/>2. `ditto` 覆盖更新 `/Applications/<App>.app`<br/>3. 再次 `codesign --verify --strict` 校验签名 |
| **`android_gradle`**<br/>（常规安卓工程） | 根目录或 `android/` 下存在 `gradlew` / `gradlew.bat` | **Mac** / **Win** | **Mac & Win**：自动注入 `JAVA_HOME`（JDK 21）与 `ANDROID_HOME`，执行 `testDebugUnitTest`（Mac 含 `src/test` 时）+ `assembleDebug --no-daemon` | `outputs/<project>-debug.apk`（Win 节点自动 Base64 回传 Hub `outputs/`） | 双端可在任务详情「📦 安装包与构建资源包」流式断点下载安装，随后自动 `git push origin` |
| **`windows_desktop`**<br/>（Windows 桌面应用） | 含 `.sln`/`.csproj`/`.iss`/`.nsi`、`tauri.conf.json` 或 `electron-builder` 依赖 | **Mac** / **Win** | **Win 专属编译打包**：<br/>• `.NET`：`dotnet publish -c Release -r win-x64`<br/>• `Electron/Tauri`：`npm.cmd run build:win / dist / build`<br/>• `InnoSetup`：`iscc.exe <script>.iss` | `outputs/*.exe`、`*.msi`、`*.msix` 或 `outputs/<project>-win-x64.zip`（`≤20MB` 自动回传 Hub） | Win 节点通过 `wincredman`（`GCM_INTERACTIVE=never`，`LogonType=Password` 服务会话）非 GUI 推送 `origin` |
| **`node_package`**<br/>（Web / CLI / Node 工程） | 存在 `package.json`（非桌面打包器工程） | **Mac** / **Win** | **Mac & Win**：<br/>• 含 `node --test` 时落仓前复用源仓 `node_modules`（或 `npm ci`）优先跑 `test:integration`，缺失 `dist/` 时自动前置 `build` / `build:mock` 并在结束后无痕回收临时软链与 `dist/`<br/>• 合入后按锁文件识别 `pnpm` / `yarn` / `npm` 执行 `build` / `build:web` / `build:cli` | 若存在 `dist/`（Win 亦兼容 `build/`、`out/`）且 `≤120MB`，打包为 `outputs/<project>-dist.zip` | 无 `build` 脚本或未装 `node_modules` 时安全跳过构建不报错，正常 `git push origin` |
| **`macos_app`**<br/>（原生 Xcode 工程） | 含 `.xcodeproj` / `.xcworkspace` 且无跨平台标记 | **仅限 Mac** | 合入主分支并校验 Git 状态 | 代码变更清单（`diff_summary`） | 禁止指派至 Win 节点，在 Mac 完成合入与 `git push origin` |
| **`swift_package`** | 存在 `Package.swift`（无 `Tools/build.sh`） | **Mac** / **Win** | **Mac 自动编译**：`swift build -c release` | Release 编译校验通过摘要 | 编译通过后自动 `git push origin` |
| **`cargo_rust`** | 存在 `Cargo.toml` | **Mac** / **Win** | **Mac 自动编译**：`cargo build --release`（Win 节点合入后免额外编译直推） | Release 编译校验通过摘要 | 合入校验通过后自动 `git push origin` |
| **`go_module`** | 存在 `go.mod` | **Mac** / **Win** | **Mac 自动编译**：`go build ./...`（Win 节点合入后免额外编译直推） | 全包编译校验通过摘要 | 合入校验通过后自动 `git push origin` |
| **`git_static` / `plain`** | 普通静态文档仓库或无仓库任务 | **Mac** / **Win** | 跳过编译步骤 | 工作区 `REPLY.md` 及 `outputs/*` 交付物 | 有 Git 远端则推送 `origin`；无仓库任务直接归档完结 |

---

## 六、后续研发自检与文档同步核对清单（每次改动提交前必查）

每次对本项目完成代码修改后、执行提交前，请逐项核对以下 6 个问题；**只要任一项为「是」，必须在同一提交中同步更新本文档**：

- [ ] **状态与子状态**：是否新增或修改了 `tasks.status`、`task_runs.state` 或 `computeWaiting()` 的 `waiting_on` 等待子状态？
- [ ] **参与方与模型**：是否新增/下线了 `agents` 角色，或调整了任一执行器、协作子任务、AI 裁判、视觉评图器的**默认模型、自动升档条件或备选回退链**？
- [ ] **门禁与队列规则**：是否调整了派单门禁、就绪线、断路器、死信阈值、并发池上限、动态超时预算、`ask_question` 沙箱门禁、每日限流避让或实质产物门禁？
- [ ] **协作与验收分支**：是否修改了双盲方案、汇总截断、只读二审轮次/阈值、AI 裁判、`taskChecks` 清单、「仅验收不发布」或媒体归档去重逻辑？
- [ ] **策略开关默认值**：是否新增或修改了 `quota-policy.mjs` 中 `defaultPolicy` 的策略开关及其默认态行为？
- [ ] **落仓、编译与发布**：是否调整了落仓前单测/冒烟门禁、`detectProjectReleaseKind` 工程识别、Mac/Win 构建打包命令、本机 `.app` 覆盖、Android OTA 或 `DrainReloader` 热重载策略？
