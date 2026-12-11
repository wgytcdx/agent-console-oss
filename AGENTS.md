# agent-console 开源协作与贡献规范（AI 智能体与开发者必读）

## 一、任务全流程全景文档（`TASK_LIFECYCLE.md`）开发前后必读与同步更新规范

项目根目录下的 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md) 是本项目的权威流程契约（涵盖从新建任务、派单门禁、沙箱执行、协作二审、验收到自动落仓与多工程编译发布的全部参与方、默认模型及分支项）。所有研发任务与 Pull Request 均须执行「开发前先查看、开发后核对更新」闭环：

1. **开发前（先查看）**：
   - 在开展需求分析、技术方案设计、功能编码、重构或缺陷修复前，必须先阅读根目录 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md)，完整了解当前状态机、各参与方、策略开关、门禁分支与编译发布链路，避免破坏既有流程契约。
2. **开发后（再确认并同步更新）**：
   - 在代码修改完成后、运行测试与提交版本前，必须再次对照 [`TASK_LIFECYCLE.md`](./TASK_LIFECYCLE.md) 底部的自检核对清单确认本轮改动是否调整、新增或删除了流程链路、状态/子状态、参与方或默认模型、并发/超时/预算参数、策略开关、门禁分支或编译发布逻辑；若涉及任一内容，须在同一提交中同步更新该文档。

## 二、版本号 8 处锁步与测试安全门禁

1. **版本号递增 8 处锁步契约（由 `hub/test/release-consistency.test.mjs` 自动校验）**：
   - 凡涉及版本号变更（如 `0.x.y` 更新），须在同一提交中同步对齐：`hub/package.json`、`win-worker/package.json`、`win-worker/src/config.mjs`、`hub/src/nodes.mjs`、`hub/src/mcp-server.mjs`、`android/app/build.gradle.kts`、`README.md`（徽章与 Changelog）及 `TASK_LIFECYCLE.md`（顶部代码基线）。
2. **提交前全栈校验与隐私红线**：
   - 提交前运行 `npm --prefix hub test`、`(cd hub/pty-daemon && go vet ./... && go test -race -count=1 ./...)`、`npm --prefix win-worker test`、`npm --prefix hub run smoke -- --skip-ui`（涉及 Android 改动时同步运行 `./gradlew :app:testDebugUnitTest :app:assembleDebug --no-daemon`）。
   - 严禁将本地私密配置（`hub/config.json`、`win-worker/config.json`）、SQLite 数据库、密钥文件或运行日志纳入版本库；运行 `npm --prefix hub run audit:public -- --worktree-only` 确保零凭据与零个人隐私残留。
