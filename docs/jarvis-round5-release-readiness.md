# Jarvis 上线就绪包（刷新至 `9905434` + 第 10 轮候选 Hub 隔离启动演练）

> **本文档状态**：由第 5/9 轮上线就绪包刷新升级至当前集成基线 **`9905434`**（覆盖 Rounds 2–9 全部 8 个线性提交）及第 10 轮**候选 Hub 隔离启动演练**（上线前最后一道运行期实证，合并前必跑项）。
> **基线提交**：`23cb3f7`（`main` / `origin/main` · `v0.15.0`）；当前运行中 Hub 为旧 build **`7ee2ff4`**（`reload_needed: true`，落后磁盘 HEAD `1` 提交、落后 `9905434` `9` 提交）。
> **热更新级别**：`drain_restart`（涉及 `hub/src/*.mjs` 与 `hub/src/jarvis/*.mjs` 后端改动；重启窗口广播 WS `1012`、绝不杀 `pty-daemon` 存活终端、新 Hub `<1s` 无损接管）。
> **默认安全态**：异常主动通知默认**关**（`anomalyDigest.notify.enabled = false`，零外发）；记忆注入（仅显式写入、空库零注入）、本地脱敏遥测（零明文/零外网）、候选记忆确认队列（显式提议、未确认零召回/零注入）默认**开**，且均支持秒级关断。

---

## 一、一键只读 Dry-Run 发布检查器（上线前首步）

在执行任何合并、推送或重启前，先运行一条**默认 dry-run、零副作用、零写入**的只读检查命令：

```bash
# 人类可读全景报告（含 Go/No-Go、脏改动、冲突预演、Hub build 差距、默认开关与最小拍板项）
npm --prefix hub run release:preflight -- --candidate 9cc678e

# 机器可读 JSON（适合脚本/验收自动比对）
npm --prefix hub run release:preflight -- --candidate 9cc678e --json

# 严格模式（存在 CONDITIONAL_GO 前置动作也返回退出码 1）
npm --prefix hub run release:preflight -- --candidate 9cc678e --strict
```

检查器内部全部 Git 命令使用 `--no-optional-locks`，分支与主工作区脏改动的三方冲突预演均在临时 `/tmp` 沙箱完成，对仓库与 `.git` **零写入、零对象刷新、零 mtime 触碰**；Hub 探活仅发 `GET /api/console/me` 与 `GET /health`，绝不创建令牌文件或修改任何配置。

---

## 二、线性提交栈总览（`23cb3f7` → `9cc678e` + 第 9 轮）

全部 7 轮功能提交构成**严格线性、无合并提交、可 `--ff-only` 快进**的提交链（`ahead=7, behind=0`）：

| 轮次 | 分支 / 提交 | 核心能力 | 主要文件 | SQLite / 兼容性与默认态 |
| :--- | :--- | :--- | :--- | :--- |
| **Round 2** | `agent-task/8cefa3a5…` (`a3ca78b`) | 只读卡死任务看门狗 + 真实健康信号（`component_details` / `degradations` / `POST /tasks/:id/heartbeat` / `GET /tasks?stalled=1`） | `task-watchdog.mjs`, `dispatch.mjs`, `health.mjs`, `quota-policy.mjs`, `server.mjs` | 纯只读标记，零新表，100% 向后兼容 |
| **Round 3** | `agent-task/0f890833…` (`f4881ea`) | 异常差量摘要闭环（只报 `new/worsened/recovered`、积压老化分桶、`GET/POST /api/anomalies/digest`）+ E2E `0600` 权限修复 | `anomaly-digest.mjs`, `health.mjs`, `quota-policy.mjs`, `server.mjs` | 新增 `anomaly_digest_state` / `anomaly_digest_runs`（走 `recordHeartbeatOnlyWrite`） |
| **Round 4** | `agent-task/86cf0d3d…` (`9b9c40c`) | 定时主动消费端接线至 `AnomalyNotify.sendDigest`（防轰炸配额、失败退避不吞变化、支持 `dryRun`） | `anomaly-digest-consumer.mjs`, `anomaly-notify.mjs`, `quota-policy.mjs`, `server.mjs` | 新增 `anomaly_digest_deliveries`；**默认 `enabled: false` 零外发** |
| **Round 5** | `agent-task/0f1ccac5…` (`4403971`) | `GET /v2/state` `<20 KB` 四阶段压缩护栏 + E2E 宿主 Magpie/Tailscale 隔离 + 上线就绪包 | `v2-routes.mjs`, `p1-e2e-integration.test.mjs`, `p1-diff-and-quota-samples.test.mjs`, `docs/jarvis-round5-release-readiness.md` | 生产 32 窗口实测 `GET /v2/state = 13.5 KB < 20 KB` |
| **Round 6** | `agent-task/3e79192f…` (`6bbe284`) | 本地优先统一记忆/上下文层（仅显式写入、scope 隔离、UTF-8 字节硬预算注入、密钥拦截、物理删除 + 无明文只增审计） | `jarvis/memory.mjs`, `jarvis/routes.mjs`, `jarvis/service.mjs`, `jarvis/agent-chat-runner.mjs`, `jarvis/executors.mjs`, `jarvis/native-agent-bridges.mjs`, `quota-policy.mjs`, `server.mjs` | 新增 `jarvis_memories` / `jarvis_memory_audit`；**默认开**（空库零注入） |
| **Round 7** | `agent-task/e3b000c1…` (`fcb9056`) | 本地脱敏回合遥测（零明文列、密钥拒收、保留期与行数上限防膨胀）+ 离线零额度黄金评测门禁 + Worktree `go buildvcs` 修复 | `jarvis/telemetry.mjs`, `jarvis/golden-eval.mjs`, `scripts/jarvis-golden-eval.mjs`, `jarvis/routes.mjs`, `jarvis/service.mjs`, `pty-client.mjs`, `pty_test.go`, `package.json` | 新增 `jarvis_turn_telemetry`；**默认开**（零外网/零明文） |
| **Round 8** | `agent-task/29876401…` (`9cc678e`) | 候选记忆确认队列（显式提议、未确认零召回/零注入、确认才入库并删候选、拒绝/过期物理删行、重复/冲突只提示不覆盖、RBAC 明文矩阵） | `jarvis/memory-candidates.mjs`, `jarvis/routes.mjs`, `jarvis/golden-eval.mjs`, `quota-policy.mjs`, `docs/jarvis-memory-candidates.md` | 新增 `jarvis_memory_candidates` / `jarvis_memory_candidate_audit`；**默认开**（零自动采集） |
| **Round 9** | `agent-task/0e562dce…` (`9905434`) | 上线前一键只读 dry-run 发布检查器 + 完整单测 + 就绪包刷新至 `9cc678e`（不叠新运行期功能） | `hub/src/release-preflight.mjs`, `hub/scripts/release-preflight.mjs`, `hub/test/release-preflight.test.mjs`, `hub/package.json`, `docs/jarvis-round5-release-readiness.md` | 纯只读 CLI 工具与文档，不改 `server.mjs` / `routes.mjs` 运行态 |
| **Round 10** | `agent-task/f74775cf…`（本轮） | 候选 Hub 隔离启动演练（临时 DB / `0600` 配置 / 随机端口 / 外部通道全关 / Mock Magpie）+ 零触碰证明 + 完整单测 | `hub/src/isolated-boot-drill.mjs`, `hub/scripts/isolated-boot-drill.mjs`, `hub/test/isolated-boot-drill.test.mjs`, `hub/package.json`, `docs/jarvis-round5-release-readiness.md` | 隔离演练 CLI 工具与文档，不改 `server.mjs` / `routes.mjs` 运行态 |

---

## 三、全部默认开关清单与每项影响（拍板前知情表）

| 能力项 | 策略路径 | 默认态 | 保留期 | 硬上限 / 配额 | 运行期影响与安全边界 | 秒级关断方式 |
| :--- | :--- | :---: | :--- | :--- | :--- | :--- |
| **异常摘要主动通知** | `anomalyDigest.notify.enabled` | **关 (`false`)** | 摘要历史最近 **`50`** 次；积压老化分桶 `24h / 72h / 7d`（`oldestLimit=5`） | `dryRun=false`，轮询 `300s`，最小间隔 `600s`，每小时 **`6`** 条 / 每日 **`24`** 条，失败退避 `120s`，每段最多 `5` 条 | **合并重启后零外部消息发送**；仅开放只读 `/health` 与 `/api/anomalies/digest` 预览。按需手动切 `dryRun` 或 `live` | `POST /api/policy` `{"patch":{"anomalyDigest":{"notify":{"enabled":false}}}}` |
| **Jarvis 统一记忆注入** | `jarvisMemory.injectionEnabled` | **开 (`true`)** | 默认永久（单条可选 `expires_at` 到期自动排除与清理）；遗忘即物理 `DELETE` + 只增无明文审计 | 单次注入 **`2048 B`** / **`8` 条**；单条上限 **`4096 B`**；默认域 `["global"]`；含常驻偏好 `true` | **零自动吸纳**，记忆库为空时零注入；仅本人显式写入或确认候选后按 `scope` 隔离注入，内置密钥拦截 | `POST /api/policy` `{"patch":{"jarvisMemory":{"injectionEnabled":false}}}` |
| **Jarvis 本地脱敏回合遥测** | `jarvisTelemetry.enabled` | **开 (`true`)** | **`30` 天**（可配 `1–365` 天），每写 `25` 次自动清理过期与超限行 | 上限 **`5000` 行**；`secretPolicy="reject"`（命中敏感模式拒写） | **纯本地 SQLite、零外网、零对话/回复明文列**；记录路由/延迟/token/成败元数据，写入异常隔离不影响主流程 | `JARVIS_TELEMETRY_ENABLED=0` 或 `POST /api/policy` `{"patch":{"jarvisTelemetry":{"enabled":false}}}` |
| **Jarvis 候选记忆确认队列** | `jarvisMemoryCandidates.enabled` | **开 (`true`)** | 队列默认 **`7` 天**（硬上限 `30` 天）；拒绝/过期物理 `DELETE` 零残留 | 全局上限 **`100` 条**；单 `scope` 上限 **`50` 条**；重复阈值 `0.65` / 冲突阈值 `0.35` | **零自动采集**，仅显式提议；未确认零召回/零注入；同 `scope` 重复/冲突只提示不覆盖；仅执行令牌 + 同源可确认/拒绝；关断返 `403` 且零写入 | `JARVIS_MEMORY_CANDIDATES_ENABLED=0` 或 `POST /api/policy` `{"patch":{"jarvisMemoryCandidates":{"enabled":false}}}` |
| **卡死任务只读看门狗** | `watchdog.*` | **开（只读）** | 无新增表，实时只读计算 + 可选 `/heartbeat` 续命时间戳 | `running=30m`、`reserved=5m`、`asyncRunning=2h`、`orphanRunning=10m`、`assigned=6h`、`heartbeatGrace=30m` | 严格只读标记，在 `/health` 与 `/tasks?stalled=1` 暴露停滞状态，绝不删单/改态/重跑 | 通过 `POST /api/policy` 调整 `watchdog.*` 阈值 |

> **既有总闸核对（本轮未变更默认值）**：`automation = {dispatch: true, autoApprove: true, autoPublish: true}`、`autoReleaseOnApprove = true`、`autoSweep.enabled = false`、`reconcileRemoteUsage = false`。

---

## 四、冲突面按 `9cc678e` 实测重演报告

### 4.1 焦点文件与主工作区 16 项脏改动重叠矩阵

当前主工作区停留在分支 **`feat/dashboard-themes-v2-v4`**（指向 `23cb3f7`），包含 **16 项未提交改动**（5 个跟踪修改：`.ossignore`、`hub/src/dashboard/dashboard.html`、`hub/src/dashboard/dashboard.js`、`hub/src/self-iterate.mjs`、`hub/src/server.mjs`；11 个未跟踪文件：`design/{index,v1-focus,v2-command,v3-paper}.html`、`hub/src/dashboard/theme-runtime.css`、`hub/src/dashboard/themes/v{2,3,4}/theme.{css,js}`）。

使用 `npm --prefix hub run release:preflight -- --candidate 9cc678e` 对 `9cc678e` 实测三方重演结果：

| 焦点文件 | `23cb3f7..9cc678e` 是否修改 | 主工作区脏改动是否修改 | 重叠情况 | 实测三方预演结果 | 说明 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`hub/src/server.mjs`** | 是（`+145 / -12`，净增 `+133` 行） | 是（仅在 `const dashboardFiles={` 增加 7 行主题静态路由） | **唯一重叠文件** | **CLEAN（0 处文本冲突）** | `const dashboardFiles={` 在 `23cb3f7` 位于第 `2143` 行，在 `9cc678e` 位于第 `2274` 行（偏移 `+131` 行）；Rounds 2–8 改动集中在顶部导入、`cachedHttpHealth`、`/api/anomalies/digest`、`/health`、`/tasks`、`/heartbeat` 与 `createJarvisRouter`，与 `dashboardFiles` 完全分离 |
| **`hub/src/jarvis/routes.mjs`** | 是（`+429 / -3`，新增 memories / candidates / telemetry 路由） | **否** | **零重叠** | **CLEAN（candidate_only）** | 16 项多主题脏改动完全未触及 `hub/src/jarvis/routes.mjs` |
| `hub/src/self-iterate.mjs` | 否 | 是（`computeAssetHash` 扫描 `themes/`） | 零重叠 | **CLEAN（dirty_only）** | 候选分支未触及 |
| `hub/src/dashboard/dashboard.{html,js}` | 否 | 是（主题切换器与运行时） | 零重叠 | **CLEAN（dirty_only）** | 候选分支未触及；前端消费的 `/health`、`/tasks` 新增字段均为向后兼容增量 |
| `.ossignore` 与 11 个未跟踪文件 | 否 | 是 | 零重叠 / 零路径碰撞 | **CLEAN** | 11 个未跟踪文件在 `9cc678e` 树中均不存在同名路径 |

### 4.2 活跃分支零写入 `merge-tree` 预演

| 目标分支 | 干跑结果 | 处置建议 |
| :--- | :---: | :--- |
| `main` (`23cb3f7`) | **CLEAN（可 `--ff-only` 快进）** | 唯一主合入目标 |
| `origin/main` (`23cb3f7`) | **CLEAN（可 `--ff-only` 快进）** | 合并本地 `main` 后常规 `git push origin main` |
| `feat/dashboard-themes-v2-v4` (`23cb3f7`) | **CLEAN（含 16 项脏改动亦 0 冲突）** | 先在主题分支独立提交或 `stash`，待 `main` 合并后再 `git rebase main` |
| `codex/oss-release-readiness` (`aa9a9b6`) | **CONFLICT** | 历史旧分支，**禁止合并** |

> **实操硬提示**：主工作区当前在 `feat/dashboard-themes-v2-v4` 且脏（16 项），**禁止在脏工作区直接合入或运行 `release:sync`**（会被 `land_repo_dirty` 拦截）。务必先按步骤 1 保护主题改动并切回干净 `main`。

---

## 五、上线前最小拍板决策项（共 5 项）

| 序号 | 需拍板决策项 | 建议选项 | 备注 |
| :---: | :--- | :--- | :--- |
| **1** | **是否合并到 `main`？**（含前置保护 `feat/dashboard-themes-v2-v4` 16 项未提交改动） | **是**（先 checkpoint 主题分支再切 `main` 执行 `--ff-only`） | 当前 7 个功能提交全部叠在任务分支未上线，零代码冲突 |
| **2** | **是否推送私有开发仓 `origin/main`？** | **是**（仅推私有开发仓，不触碰开源镜像 `../agent-console-oss`） | 开源生产仓仍按既有门禁单独执行 `release:promote-oss` |
| **3** | **是否平滑排空重启运行中 Hub？** | **是**（`drain_restart`，从 `7ee2ff4` 升至目标 HEAD） | 不重启则看门狗/摘要/记忆/遥测/候选队列全不生效；重启广播 WS `1012` 且不杀 `pty-daemon` 存活终端 |
| **4** | **是否开启异常摘要主动通知？** | **先保持默认关** → 稳定后开 `dryRun` 观察 2–3 周期 → 再按需开 `live` | 默认 `enabled: false`；`live` 带 `600s` 最小间隔、每小时 `6` / 每日 `24` 防轰炸 |
| **5** | **是否接受其余默认开关与上限？**（记忆注入开 `2KB/8条` · 遥测开 `30天/5000行` · 候选队列开 `7天/100条` · 看门狗开只读） | **全部接受**（均为本地/显式/零外发/可秒关） | 如某项想先关，可在重启前写 `config.json` / env 或重启后立即 `POST /api/policy` 关闭 |

---

## 六、上线全流程逐步清单（合并 → 重启 Hub → Dry-Run 开启 → 真开启 → 回滚）

> 下方 `<RELEASE_REF>` 为最终待合入提交（如第 8 轮 `9cc678e`，或包含第 9 轮检查器的最新任务分支提交 SHA）。

### Step 0 · 宿主机一键只读 Dry-Run 复核（零副作用）

```bash
npm --prefix hub run release:preflight -- --candidate <RELEASE_REF>
```

- **预期输出**：
  - `结论: CONDITIONAL_GO`（0 个 Blockers；仅列出主工作区脏/分支不在 `main`、Hub build 落后与可选 `infinite_canvas` 降级）
  - `fast_forward=true | linear=true | behind=0`
  - `分支合入预演 [main <- candidate]: CLEAN`
  - `主工作区脏改动三方预演: CLEAN (重叠 1 个文件，0 冲突)`
- **失败回退点**：若出现任意 `NO_GO`（如 `not_fast_forward`、`dirty_merge_conflict`、`hub_critical_component_down`），**立即停止，不执行任何合并**，零改动需要回退。

### Step 0.5 · 候选代码隔离启动演练（合并前必跑实证，零触碰）

在 Step 0 Git 预演通过后、执行 Step 1 真合并前，**必须运行**候选代码隔离启动演练，实证候选 Hub 进程可真实启动、SQLite 迁移建表成功、所有新端点按默认安全态与 RBAC 契约工作且默认零外部推送：

```bash
# 人类可读 PASS 摘要 + 零触碰证明（默认避开 42861，系统临时目录 + 0600 配置 + Mock Magpie，结束自动清理）
npm --prefix hub run release:boot-drill

# 机器可读 JSON 报告（适合验收留档或脚本断言）
npm --prefix hub run release:boot-drill -- --json
```

- **预期输出（退出码 `0`）**：
  - `[isolated-boot-drill] PASS | 10/10 steps`
  - **隔离与配置**：随机回环端口（严禁占用 `42861`）、临时 `config.json` 与令牌文件权限 `0600`、外部通道与通知全关、Mock Magpie 隔离、结束自动 `SIGTERM` 优雅退出并删除临时目录（`tmp_removed=true`）。
  - **`/health` 与 `/v2/state`**：`HTTP 200` 含 `component_details` / `task_watchdog` / `anomaly_digest`（`consumer.enabled=false, health=disabled`）及 `GET /v2/state < 20 KB`（`X-Hub-Contract-Version: 2.0`）。
  - **SQLite 迁移**：`PRAGMA user_version=1`、`journal_mode=wal`，全部 18 张必需表（含记忆/候选/遥测/异常摘要 8 张新表）建表就绪。
  - **默认态与 RBAC**：异常通知 **OFF**、记忆注入/本地遥测/候选队列 **ON**、看门狗只读；未鉴权 `401`、只读令牌禁写 `401/403` 且候选列表隐藏明文、执行令牌可读写、跨站 `Origin` 写入 `403`；默认态零外部推送（`anomaly_digest_deliveries=0`、`alert_notifications=0`、`consumer.totals.sent=0`）。
  - **零触碰证明**：`zero_touch.ok=true`，演练前后运行中 Hub（`127.0.0.1:42861`）PID/build/health 不变，主工作区 `git status`（16 项多主题未提交改动）与真实 `hub/config.json` 零变化。
- **失败回退点**：
  - 若演练返回非零退出码（`FAIL`），输出会直接给出失败步骤、预期/实际对比、排查建议与脱敏日志尾部，且自动终止临时进程并清理临时目录。**立即停止，禁止进入 Step 1 合并**，无任何仓库或运行态变更需要回退。

### Step 1 · 保护主工作区多主题改动并快进合并到 `main`

```bash
# 1) 在主工作区保护 16 项多主题改动（推荐选项 A：独立提交到主题分支；备选 B：git stash push -u）
git status --short
git add .ossignore hub/src/dashboard/ hub/src/self-iterate.mjs hub/src/server.mjs design/
git commit -m "wip(dashboard): checkpoint multi-theme v2-v4 before Jarvis rollout"

# 2) 切回干净 main 并快进合并
git checkout main
git status --short
git merge --ff-only <RELEASE_REF>
```

- **验证命令与预期输出**：
  ```bash
  git rev-parse --short HEAD          # 期望：等于 <RELEASE_REF> 短 SHA
  npm --prefix hub run eval:golden    # 期望：PASS | 25/25 cases (100.0%)
  npm --prefix hub test               # 期望：宿主机全绿，0 fail（含新增 preflight 单测）
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=init.defaultBranch GIT_CONFIG_VALUE_0=master npm --prefix hub test
  npm --prefix win-worker test        # 期望：6/6 pass
  npm --prefix hub run smoke          # 期望：4/4 冒烟 + UI 页面实测 passed:true
  npm --prefix hub run release:check  # 期望：ok:true, worktreeAuditOk:true
  ```
- **失败回退点（尚未推送前）**：
  - 若 `git merge --ff-only` 或任一宿主机门禁未通过，立即执行本地无损回退：
    ```bash
    git reset --hard 23cb3f7
    ```
  - 主题分支 `feat/dashboard-themes-v2-v4` 上的 checkpoint 提交完整保留、零损失。

### Step 2 · 推送私有开发仓并平滑排空重启 Hub（`drain_restart`）

```bash
# 选项 A：仅推私有开发仓并平滑热重载（推荐，不触碰 ../agent-console-oss）
npm --prefix hub run release:sync

# 选项 B：若希望分步控制推送与重启
# git push origin main
# curl -sS -X POST -H "Authorization: Bearer $HUB_TOKEN" -H "Content-Type: application/json" \
#   -d '{"mode":"drain_restart","reason":"Jarvis Rounds 2-9 rollout"}' \
#   http://127.0.0.1:42861/api/console/reload
```

- **验证命令与预期输出（重启后 3–5 秒执行）**：
  ```bash
  # 1) 验证 running build 已更新且 reload_needed === false，且新健康字段已激活、主动通知默认关闭
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/health | node -e '
    const d = JSON.parse(require("fs").readFileSync(0,"utf8"));
    console.log({
      running_head: d.build?.head,
      disk_head: d.build?.disk_head,
      reload_needed: d.build?.reload_needed,
      health_status: d.health_status,
      has_component_details: Boolean(d.component_details),
      stalled_total: d.task_watchdog?.stalled_total,
      consumer_enabled: d.anomaly_digest?.consumer?.enabled,
      consumer_health: d.anomaly_digest?.consumer?.health
    });
  '
  # 期望：running_head === disk_head, reload_needed: false, has_component_details: true,
  #       consumer_enabled: false, consumer_health: "disabled"

  # 2) 验证 GET /v2/state 严格 < 20 KB（< 20480 bytes）
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/v2/state | wc -c

  # 3) 验证只读接口全部就绪（零副作用）
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/api/anomalies/digest | head -c 300
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/jarvis/v1/memories/stats
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/jarvis/v1/memories/candidates/summary
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/jarvis/v1/telemetry/stats
  ```
- **可选同步主题分支**（验证 Hub 健康后执行）：
  ```bash
  git checkout feat/dashboard-themes-v2-v4
  git rebase main   # 预演已确认 0 冲突（server.mjs dashboardFiles 自动落于新行号）
  ```
- **失败回退点**：
  - 若重启后某个新能力（记忆/遥测/候选队列）出现非预期行为，先用 **Step 5 Tier 1** 策略秒级关闭对应开关（免重启）；
  - 若 Hub 核心健康异常或 `/v2/state` 超限，立即执行 **Step 5 Tier 2** 逆序 `git revert` 并推送重启。

### Step 3 · 异常摘要主动通知 Dry-Run 演练开启（可选，零外发）

```bash
curl -sS -X POST -H "Authorization: Bearer $HUB_TOKEN" -H "Content-Type: application/json" \
  -d '{"patch":{"anomalyDigest":{"notify":{"enabled":true,"dryRun":true,"intervalSeconds":300}}},"summary":"Jarvis anomaly digest Phase 1 dry-run"}' \
  http://127.0.0.1:42861/api/policy
```

- **验证命令与预期输出（等待 1–2 个周期后，或立即核对状态）**：
  ```bash
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/health | node -e '
    const c = JSON.parse(require("fs").readFileSync(0,"utf8")).anomaly_digest?.consumer;
    console.log({enabled: c?.enabled, dry_run: c?.dry_run, health: c?.health, totals: c?.totals, last_error: c?.last_error});
  '
  # 期望：enabled: true, dry_run: true, health: "dry_run", last_error: null；外部渠道 0 消息发送
  ```
- **失败回退点**：连续 2–3 个周期若出现 `last_error` 或摘要内容不合预期，立即执行 **Step 5 Tier 1** 关闭 `anomalyDigest.notify.enabled`（`<5 秒`，零重启）。

### Step 4 · 异常摘要主动通知真开启（Live 推送，仅在 Step 3 验证通过且拍板同意后执行）

```bash
curl -sS -X POST -H "Authorization: Bearer $HUB_TOKEN" -H "Content-Type: application/json" \
  -d '{"patch":{"anomalyDigest":{"notify":{"enabled":true,"dryRun":false,"intervalSeconds":300,"minIntervalSeconds":600,"maxPerHour":6,"maxPerDay":24,"retryBackoffSeconds":120}}},"summary":"Jarvis anomaly digest Phase 2 live"}' \
  http://127.0.0.1:42861/api/policy
```

- **验证命令与预期输出**：
  ```bash
  curl -sS -H "Authorization: Bearer $HUB_TOKEN" http://127.0.0.1:42861/health | node -e '
    const c = JSON.parse(require("fs").readFileSync(0,"utf8")).anomaly_digest?.consumer;
    console.log({enabled: c?.enabled, dry_run: c?.dry_run, health: c?.health, consecutive_failures: c?.consecutive_failures, totals: c?.totals});
  '
  # 期望：enabled: true, dry_run: false, health: "ok"（或 "idle"）, consecutive_failures: 0
  # 观察 24h：无变化时 0 推送；仅有 new/worsened/recovered 时发 1 条合并摘要；重启后 0 重复发送
  ```
- **失败回退点**：若出现连续失败（`consecutive_failures > 0`）或频次不合预期，立即执行 **Step 5 Tier 1** 秒级熔断关闭。

### Step 5 · 三级回滚清单（Rollback Runbook）

#### Tier 1：秒级业务开关熔断（`< 5 秒`，免重启，零代码改动）

按需单独关闭任一开关（可合并在一次 `POST /api/policy` 中）：

```bash
# 关闭异常摘要主动通知
curl -sS -X POST -H "Authorization: Bearer $HUB_TOKEN" -H "Content-Type: application/json" \
  -d '{"patch":{"anomalyDigest":{"notify":{"enabled":false}}},"summary":"rollback: disable anomaly digest notify"}' \
  http://127.0.0.1:42861/api/policy

# （按需）同时关闭记忆注入、本地遥测与候选记忆队列
curl -sS -X POST -H "Authorization: Bearer $HUB_TOKEN" -H "Content-Type: application/json" \
  -d '{"patch":{"jarvisMemory":{"injectionEnabled":false},"jarvisTelemetry":{"enabled":false},"jarvisMemoryCandidates":{"enabled":false}},"summary":"rollback: disable Jarvis memory/telemetry/candidates"}' \
  http://127.0.0.1:42861/api/policy
```

- **验证**：`/health` 返回 `anomaly_digest.consumer.enabled === false`；`/jarvis/v1/telemetry/stats` 返回 `policy.enabled === false`；`/jarvis/v1/memories/candidates/summary` 返回 `policy.enabled === false`（提议返回 `403` 且零写入）。

#### Tier 2：已推送 `origin/main` 后的安全代码回滚（`< 30 秒`，严禁 `--force`）

```bash
# 1) 先执行 Tier 1 关闭主动通知
# 2) 在干净 main 上按逆序生成安全回滚提交（若含 Round 9/10 提交，按最新到最早放最前）
git checkout main
git revert --no-edit <ROUND10_SHA> 9905434 9cc678e fcb9056 6bbe284 4403971 9b9c40c f4881ea a3ca78b

# 3) 验证回滚树健康
npm --prefix hub test && npm --prefix hub run release:check

# 4) 常规快进推送并重载 Hub
git push origin main
```

- **SQLite 数据零破坏说明**：Rounds 3–8 新增的 8 张表（`anomaly_digest_state`、`anomaly_digest_runs`、`anomaly_digest_deliveries`、`jarvis_memories`、`jarvis_memory_audit`、`jarvis_turn_telemetry`、`jarvis_memory_candidates`、`jarvis_memory_candidate_audit`）及 `tasks.spec_json` 可选字段均为纯增量结构；回退至 `23cb3f7` 后旧版代码完全忽略这些表，无需迁移或删表，既有任务、工作区、额度采样与 `pty-daemon` 终端会话 100% 无损保留。

#### Tier 3：尚未推送远端前的本地快速回退

```bash
git checkout main
git reset --hard 23cb3f7
```

---

## 七、历史回归与 Flaky 根因修复台账摘要（Rounds 5–8 累计实证）

- **Round 8 宿主机独立验收实证（`9cc678e`，`node v22.22.2`）**：
  - 离线黄金门禁：`npm --prefix hub run eval:golden` → **`25/25 PASS`**（`117ms`，`routing 7/7`、`memory 9/9`、`permissions 5/5`、`watchdog_anomaly 4/4`）。
  - 定向回归集：**`89/89 PASS`**；全量 `npm --prefix hub test`：**`388/388` 全绿**（0 失败）。
- **已根治的 P0/P1 Flaky 与缺陷**：
  1. `GET /v2/state` `<20 KB` 护栏（`compactV2StatePayload` 4 阶段压缩 + E2E 隔离宿主机 Magpie）：生产 32 窗口实测从 `21.3–26.2 KB` 压降至 **`13.5 KB`**。
  2. Round 2–4 E2E 宿主 Magpie/Tailscale 抖动隔离：注入 `AGENT_CONSOLE_MAGPIE_ENABLED=0` 与 `tailscaleIp: ''`。
  3. Worktree 下 Go 测试 `buildvcs` 失败修复（`pty_test.go` / `pty-client.mjs`）。
- **隔离沙箱说明**：在受控执行器外层 macOS Seatbelt 沙箱中运行全量单测时，7 项涉及嵌套 `sandbox-exec`（exit 71）或 `/bin/ps`（EPERM）的用例属纯外层沙箱限制；合入 `main` 前须按 Step 1 在宿主机复跑确认 0 失败。

---

## 八、当前上线结论（Go / No-Go）

- **当前实测结论**：**`CONDITIONAL_GO`**（**0 个代码冲突 / 0 个阻断项**，仅需执行标准前置动作）
  - **已就绪**：8 轮前置提交（`a3ca78b → 9905434`）+ 第 10 轮隔离启动演练严格线性可快进；`hub/src/server.mjs` 与主工作区多主题改动三方预演 **0 冲突**，`hub/src/jarvis/routes.mjs` **零重叠**；候选代码隔离启动演练 `release:boot-drill` 10/10 PASS 实证通过（启动、SQLite 迁移、默认态、RBAC、零外发与零触碰全部闭环）；运行中 Hub 关键核心组件（`hub=ok, magpie=ok, codex=ok, dot=ok, agy=ok, tailscale=ok, cloudbase=ok`）全部健康（仅可选伴随服务 `infinite_canvas` 离线已降级）。
  - **待拍板与唯一前置动作**：确认第五节 **5 项最小决策** → 在宿主机跑 Step 0（`release:preflight`）与 Step 0.5（`release:boot-drill`）复核 → 保护 `feat/dashboard-themes-v2-v4` 16 项未提交改动 → 切回 `main` 快进合入并复跑宿主机全绿门禁 → 推私有仓并 `drain_restart` 激活全部新能力。
