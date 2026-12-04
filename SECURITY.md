# 安全策略

Agent Console 面向本机或受控尾网环境运行，配置文件、执行令牌、第三方服务凭据、SQLite 台账和任务产物都属于敏感数据。请不要在 Issue、Pull Request、截图或公开日志中发布这些内容。

## 报告安全问题

请通过 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 提交私密报告。报告至少包含：

- 受影响的提交、版本或文件
- 可复现步骤和最小复现样例
- 影响范围，例如令牌泄露、越权访问、沙箱逃逸或敏感数据暴露
- 临时缓解措施（如有）

没有可用的私密报告入口时，请先联系仓库维护者，再决定是否公开。请勿利用真实账号、真实令牌或生产数据验证漏洞。

## 凭据处理

- Hub 配置使用本地 `hub/config.json`，Windows Worker 配置使用本地 `win-worker/config.json`。
- 令牌通过 `Authorization` 请求头传递，不能写入 URL、提交记录或测试夹具。
- 发现凭据进入 Git 历史时，应立即撤销并轮换凭据，再按 [`docs/open-source-release.md`](docs/open-source-release.md) 的历史审计流程处理。
- 修复安全问题时，新增回归测试应使用虚构令牌和临时数据目录。

## 支持范围

安全修复优先处理当前 `main` 分支和最近发布版本。外部 CLI、模型网关、Tailscale、Android、Windows 运行环境及第三方服务的漏洞应同时向对应项目报告。

