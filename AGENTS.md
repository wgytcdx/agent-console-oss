# agent-console 项目协作规则（所有 AI 智能体与开发者必读）

## 一、双目录同源架构与防错乱发布闭环规范（Mandatory Dual-Repo SOP）

本机采用 **「唯一开发主仓（`agent-console`） → 自动生成只读开源镜像仓（`../agent-console-oss`）」** 同源双轨制。**后续任何接手本项目的 AI 智能体（Antigravity / Claude Code / Codex / Cursor / 工作台子任务）均须无条件遵守以下防错乱铁律**：

1. **严禁在 `agent-console-oss` 直接改代码或手动提交（防脑裂锁）**：
   - 若当前工作目录名为 `agent-console-oss` 且同级存在 `../agent-console`：**本目录是 100% 由脚本生成的只读发布镜像**（已挂载 `.git/hooks/pre-commit` 物理拦截手动提交）。请立即切回 `../agent-console` 开展一切需求开发、缺陷修复与配置调整。
   - 任何只应保留在私有开发仓的内部记账或草稿文件，统一登记在 `agent-console/.ossignore` 中，切勿到镜像仓手动删文件。

2. **版本号递增 8 处锁步契约（由 `hub/test/release-consistency.test.mjs` 自动强校验）**：
   - 凡涉及版本号变更（如 `0.x.y` 更新），必须在**同一次提交**中同步对齐以下 8 处（漏改任意一处 `npm --prefix hub test` 将直接报错拦截）：
     1) `hub/package.json`（`"version"`）
     2) `win-worker/package.json`（`"version"`）
     3) `win-worker/src/config.mjs`（`WORKER_VERSION`）
     4) `hub/src/nodes.mjs`（Mac 节点 `version`）
     5) `hub/src/mcp-server.mjs`（`MCP_SERVER_INFO.version`）
     6) `android/app/build.gradle.kts`（递增 `versionCode` 并同步 `versionName`）
     7) `README.md`（顶部 `version-vX.Y.Z` 徽章 + 底部 `## Changelog` 新增 `1–3` 条精炼更新要点）
     8) `TASK_LIFECYCLE.md`（顶部 `**当前代码基线**：\`vX.Y.Z\``）

3. **标准一键收尾与双仓同步命令（杜绝人工多步遗漏）**：
   - 每次在 `agent-console` 完成编码、通过测试并完成本地 `git commit` 后，**统一执行一条收尾命令**：
     ```bash
     npm --prefix hub run release:sync
     ```
   - 该命令（[`hub/scripts/release-sync.mjs`](./hub/scripts/release-sync.mjs)）将按固定顺序自动闭环以下全部动作，零遗漏：
     1) 校验 8 处版本号/契约文档一致性与工作区公开隐私/密钥审计（`release:check`）；
     2) 校验 `agent-console` 工作区无遗漏未提交文件；
     3) 将 `agent-console` 主干推送至私有远端 `origin/main`；
     4) 调用 [`oss-sync.mjs`](./hub/scripts/oss-sync.mjs) 增量同步 `../agent-console-oss`（过滤 `.ossignore`、注入 MIT 原创几何图标、刷新只读 `pre-commit` 钩子、执行全量 Git 历史隐私/密钥审计，若已绑定公开 `origin` 则自动推送）；
     5) 检测本机运行中的 Hub（`:42861`），若落后于新提交则自动触发 `drain_restart` 平滑热重载。
   - **工作台自迭代自动联动**：通过控制台自身派单合入 `agent-console` 的任务，[`hub/src/self-iterate.mjs`](./hub/src/self-iterate.mjs) 在推送 `origin/main` 后亦会自动同步 `../agent-console-oss`。

---

## 二、任务全流程全景文档（`TASK_LIFECYCLE.md`）开发前后必读与同步更新规范

项目根目录下的 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md) 是本项目的权威流程契约（涵盖从新建任务、派单门禁、沙箱执行、协作二审、验收到自动落仓与多工程编译发布的全部参与方、默认模型及分支项）。**后续所有研发任务（含 IDE/CLI 会话与工作台自迭代派单）均须严格执行「开发前先查看、开发后核对更新」闭环**：

1. **开发前（先查看）**：
   - 在开展需求分析、技术方案设计、功能编码、重构或缺陷修复前，**必须先阅读根目录 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md)**，完整了解当前状态机、各参与方（含默认/升档/备选模型）、策略开关、门禁分支与编译发布链路，避免破坏既有流程契约。
2. **开发后（再确认并同步更新）**：
   - 在代码修改完成后、运行测试与提交版本前，**必须再次对照 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md)（及其底部的自检核对清单）确认本轮改动是否调整、新增或删除了该文档所包含的流程链路、状态/子状态、参与方或默认模型、并发/超时/预算参数、策略开关、门禁分支或编译发布逻辑**。
   - **若本轮改动涉及其中任一内容，必须在同一提交中同步更新 `TASK_LIFECYCLE.md` 的表格、思维导图与顶部代码基线说明**，确保该文档始终保持最新。

---

## 三、Git 提交校验与安全边界规范

1. **先校验再提交**：
   - 提交前运行测试与门禁校验（`npm --prefix hub test`、`npm --prefix hub run smoke`；涉及 Android 改动时同步运行 `./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon`），核对 `git status` 与 `git diff --stat`。
   - 仅暂存本轮任务涉及的受控文件，严禁将私密配置（`hub/config.json`）、本地 SQLite 数据库或运行日志纳入版本库；源码与非 `.md` 文件中严禁写入匹配真实密钥前缀（如长串 `sk-...`）或真实个人系统路径的字符串。
2. **硬性一致性约束**：
   - **任何代码或配置调整一旦更新/热重载至本机运行中的 Hub，必须同步推送 `origin/main` 并同步 `../agent-console-oss`**（直接执行 `npm --prefix hub run release:sync` 即可一次完成），严禁出现本机运行态、私有开发仓与开源镜像仓三者脱节。
3. **安全边界**：
   - 仅执行常规快进推送（`git push`），除非用户单次明确指示，否则严禁使用 `--force`、`--force-with-lease`、`--amend` 或 `--no-verify`。
