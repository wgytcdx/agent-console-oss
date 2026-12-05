# 贡献指南

感谢参与 Agent Console。提交代码前请先阅读根目录的 [`TASK_LIFECYCLE.md`](TASK_LIFECYCLE.md) 和 [`AGENTS.md`](AGENTS.md)，它们定义了任务状态、验收门禁、发布流程和文档同步要求。

## 开发环境

- Hub 需要 Node.js 22.13 或更高版本。
- Android 客户端需要 JDK 21、Android SDK Platform 35 和仓库内的 Gradle Wrapper。
- Windows Worker 的开发和测试需要 Windows 环境。配置文件使用 `win-worker/config.example.json` 复制生成的本地文件。

## 开始开发

```sh
git clone https://github.com/wgytcdx/agent-console-oss.git
cd agent-console-oss
```

运行 Hub 测试和冒烟门禁：

```sh
node --test hub/test/*.test.mjs
node hub/scripts/smoke-gate.mjs --skip-ui
```

运行 Android 单元测试：

```sh
cd android
./gradlew :app:testDebugUnitTest --no-daemon
```

涉及 Dashboard 的改动还需要按 `hub/scripts/smoke-gate.mjs` 的默认模式执行页面实测。真实令牌、账号配置、SQLite 台账、运行日志和任务工作区均应保留在被 `.gitignore` 排除的本地目录中。

## 提交变更

1. 从最新 `main` 创建主题分支，分支名使用 `codex/` 前缀或能清楚表达目的的名称。
2. 保持改动聚焦，沿用现有 Node.js、Kotlin 和 Markdown 风格。
3. 新增状态、门禁、策略、参与方或编译发布行为时，同步更新 `TASK_LIFECYCLE.md`。
4. 新增第三方依赖或资源时，更新 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) 及对应许可证说明。
5. 提交前运行与改动相关的测试，并在 Pull Request 中写明实际命令和结果。
6. 不要提交令牌、密钥、个人配置、日志、数据库文件、构建产物或真实任务数据。

## Pull Request 要求

Pull Request 描述应包含以下内容：

- 变更目的和用户可见行为
- 受影响的模块或平台
- 已运行的测试、构建或页面实测命令
- 需要维护者关注的兼容性变化

维护者会检查测试结果、敏感信息、许可证记录、流程契约同步和发布影响。提交前可运行公开历史审计：

```sh
./hub/scripts/node22 hub/scripts/audit-public-history.mjs
```

