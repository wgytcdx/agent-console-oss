# Mac Hub

Node 22.13 或更高版本，使用 Node 内置 SQLite、HTTP、WebSocket 客户端和加密库。无需 npm install。从项目根目录执行以下命令。

| 命令 | 行为 |
| --- | --- |
| `hub/scripts/install-launchd.sh` | 安装或更新本人 LaunchAgent，启动 Hub |
| `hub/scripts/node22 hub/src/server.mjs` | 前台启动，用于尚未安装常驻服务的环境 |
| `hub/scripts/node22 hub/scripts/dsh-pair.mjs` | 配对 Hub 独立设备并检查 DSH 目标会话 |
| `hub/scripts/node22 hub/scripts/status.mjs` | 核验本机服务标识、鉴权和各组件探活 |
| `hub/scripts/node22 hub/scripts/quota.mjs` | 查看额度、告警、止派原因 |
| `HUB_HOME=/绝对路径/隔离账本 hub/scripts/node22 hub/src/server.mjs` | 用独立数据目录启动 Hub 验证实例 |

## 合并/发布检查清单

任何改动合入主线或发布之前，在仓库根目录依次跑完下面两步，全绿才许合并/发布；任一步非零退出即停下修链路，不许绕过：

1. 全量测试：`node --test hub/test/*.test.mjs`（从仓库根目录跑，沙箱外、Node 22）。
2. 冒烟门禁：`node hub/scripts/smoke-gate.mjs`（或在 `hub/` 下 `npm run smoke`）。只验四条主链路的连通性——任务全生命周期、拆分扇出、额度门禁拦截与放行、派发队列——用最简输入输出各跑通一遍，不验业务深度。

## Phase 1

- 额度看板入口为 `/dashboard`。登录使用 `data/dashboard-auth.json` 中独立生成的只读令牌。`GET /api/quotas/live` 接受该令牌，返回 UTC 读数、额度窗口、临期批次和对账记录。
- 旧 Android 继续使用原 Bearer 令牌和 `{}` 派单。远端协同通道（`alice`）保留文件协议和自动派单队列。未开启 `phase2.agyEnabled` 时，`gemini`/`claude` 派单返回 HTTP 409 `agy_guard_pending`；开启后通过本机 `agy` CLI 无头受控派单，并按 Magpie `antigravity` 分窗余量门禁拦截。
- DSH 派单使用明确的 `provider/model` 和账号。`dsh` 与旧 `whale` ID 共用受控 DSH 执行器。Hub 配置的 `phase1.admittedDshProviders` 记录已获准的零现金供应商（如 `codearts`、`raccoon`、`workbuddy`、`minimax-code`），默认清单为空。
- 现有实例可在 `config.json` 内配置 `"phase1": {"admittedDshProviders": ["codearts", "raccoon"], "codexEnabled": true}` 与 `"phase2": {"agyEnabled": true, "codexFullRouting": true, "sweepEnabled": true}`。正式切换前核对执行中任务与远端信箱派单队列，启动后核对数据库版本、备份权限、看板与推荐接口。
- 免费池每次运行默认预算为 120,000 tokens，单请求体上限为 256 KiB。可通过 `phase1.dshTokenLimit` 和 `phase1.dshMaxRequestBytes` 调整。Relay 用近似输入 token 数与预留输出量控制转发，Magpie 按用量记录执行 Key 限额。
- Codex 启用 `codexFullRouting` 后接入 5 层动态路由：优先 `codex-pool/gpt-6.2-sol`（单次 \$2 网关硬上限、余额 < \$5 需确认、空窗禁升档），其次 `codex` Plus（`gpt-6.2-sol`，16:00 后或距周重置 ≤ 72h 且全窗 ≥ 50% 自动升档 `gpt-6.2-astra`），兜底关闭自动重置的 `codex/gpt-6-luna` Free 账号。未开启 `phase1.codexEnabled` 时返回 HTTP 409 `codex_guard_pending`。
- 写代码任务可在创建时传入已提交初始版本的 Git 仓库绝对路径 `repository`。派单在 `workspaces/<任务ID>/repository` 创建 `agent-task/<任务ID>` Worktree。验收通过后由人合入，驳回时移除该 Worktree。
- 对账状态通过任务的 `run_state` 查看。可确认无计费的失败可重新派单。重启后结果未知的运行会回填可观测用量并继续暂停派单。持执行令牌的调用者核对后可向 `/tasks/<任务ID>/reconcile` 提交 `decision` 为 `close` 或 `release`，并填写 `note`。缺失用量以 `NULL` 保留。
- 看板按短期 Key 的 Magpie 记录统计已观测未授权计费，另外展示待对账和用量待核实的运行数。估算金额、余额变化与实扣金额分别处理。缺少逐次实扣字段时，实扣金额显示为未知。

## 数据位置

| 路径（相对于 hub/） | 用途 |
| --- | --- |
| config.json | 0600 私有配置，包含 APP 配对令牌、端口、尾网地址以及 DSH 免费线路准入 |
| data/ledger.sqlite | SQLite 账本，运行中使用 WAL |
| data/ledger.sqlite.pre-v1.bak | 旧库首次迁移时生成的 0600 一致性备份 |
| data/dashboard-auth.json | 0600 看板只读令牌 |
| workspaces/任务ID/ | TASK.md 和执行者产物 |
| logs/任务ID.log | 带时间的执行日志；Codex 标记 stdout 与 stderr |
| logs/service.log、logs/service-error.log | 常驻服务的启动和错误记录 |
| alice-inbox/、alice-outbox/ | 远端协同收件快照和动作回执 |

`HUB_HOME` 可指向隔离的数据目录。测试会自动创建并清理自己的临时目录。正式服务使用 hub/。DSH 设备凭据由系统用户保存，路径见 [部署与配对](../docs/deployment.md)。

## 维护额度

修改额度前先用 quota.mjs 查看账户 ID。在以下命令中，1000 和 100 是示例值。

```sh
hub/scripts/node22 hub/scripts/quota.mjs remote-collab '{"total":1000,"stop_line":100}'
```

允许更新 total、stop_line、expires_at、resets_at、note。日期须带时区，null 表示清除相应额度或日期设置。used 由执行结算更新。额度修改即时生效。总量未知时余额显示为「待补」。远端协同账本通道沿用本地账户额度，模型派单按 Magpie 实时额度门禁裁决。
