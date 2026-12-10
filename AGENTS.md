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
   - **macOS 桌面端解耦说明**：macOS 原生桌面工作台已解耦独立演进至平级私有仓 `../shero`，不再受 `agent-console` 的 8 处版本锁步约束，也不再由 `release:sync` 或 `agent_console` 平台自迭代自动编译、覆写 `/Applications/AgentConsole.app`；旧 `macos/` 与 `docs/macos/` 均已登记在 `.ossignore` 中，不随主仓进入开源镜像 `../agent-console-oss`。

3. **「开发主仓实时迭代 ↔ 开源生产仓稳定版门禁晋级」双阶段发布规范**：
   - **定位区分**：`agent-console` 为**日常高频迭代主仓**（保持最新）；`../agent-console-oss` 等同于**对外生产环境（Production）**，严禁把未充分验证的中间开发提交直接推向开源仓。
   - **日常开发收尾命令（仅同步私有开发仓 + 热重载本机 Hub，不动开源仓）**：
     ```bash
     npm --prefix hub run release:sync
     ```
     该命令自动完成：① 8 处版本与工作区隐私校验（`release:check`）；② 按需重编对齐版本码的本机 Android OTA APK（不再编译旧 `macos/` 或覆盖 `/Applications/AgentConsole.app`）；③ 推送私有远端 `agent-console` `origin/main`；④ 平滑热重载本机 Hub（`:42861`）；⑤ 输出当前领先开源生产仓的版本数（默认满 `3` 个版本提示可晋级，配置见 [`hub/release-policy.json`](./hub/release-policy.json)）。工作台自迭代（[`hub/src/self-iterate.mjs`](./hub/src/self-iterate.mjs)）同样仅推送私有开发仓，不直接写开源仓。
   - **开源生产仓稳定版晋级命令（默认累计满 3 个小版本且本地全套门禁通过后执行）**：
     ```bash
     npm --prefix hub run release:promote-oss
     ```
     该命令强制先在本地跑通全套生产门禁（`init.defaultBranch=master` 兼容模式下的 `hub` 单测、`win-worker` 单测、`smoke-gate` 冒烟 + 页面实测、Android 单测与 APK 构建），全绿后才调用 [`oss-sync.mjs`](./hub/scripts/oss-sync.mjs) 同步 `../agent-console-oss`、执行全量 Git 历史与提交作者隐私审计并推送公开远端（若遇生产紧急修复需不满 3 版提前晋级，须本地验证无误后显式传 `npm --prefix hub run release:promote-oss -- --force-cadence`）。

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
   - 提交前运行测试与门禁校验（`npm --prefix hub test`、`npm --prefix hub run smoke`；涉及 Android 改动时同步运行 `./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon`；独立 macOS 桌面端请在平级私有仓 `../shero` 单独构建与校验），核对 `git status` 与 `git diff --stat`。
   - 仅暂存本轮任务涉及的受控文件，严禁将私密配置（`hub/config.json`）、本地 SQLite 数据库或运行日志纳入版本库；源码与非 `.md` 文件中严禁写入匹配真实密钥前缀（如长串 `sk-...`）或真实个人系统路径的字符串。
2. **硬性一致性约束**：
   - **日常迭代**：本机运行中的 Hub 与私有开发仓 `origin/main` 必须保持实时同步（执行 `npm --prefix hub run release:sync` 一次完成）。
   - **生产开源晋级**：开源生产仓 `../agent-console-oss` 仅在累计满稳定步长（默认 `3` 个版本）且本地全量测试、冒烟与 Android 构建验证无误后，通过 `npm --prefix hub run release:promote-oss` 晋级发布并配套上传对应版本 APK。
3. **安全边界**：
   - 仅执行常规快进推送（`git push`），除非用户单次明确指示，否则严禁使用 `--force`、`--force-with-lease`、`--amend` 或 `--no-verify`。
