# Jarvis 回合遥测与离线黄金任务评测门禁（本地、脱敏、无明文）

本模块为 Jarvis 提供「可测量、可验证、可防回归」的两项基础能力，完全运行在本地 SQLite 与离线注入环境中，**零外部网络调用、零额度消耗、零明文/密钥落库**。

## 一、回合遥测（`hub/src/jarvis/telemetry.mjs`）

### 1.1 采集字段与无明文/脱敏红线

数据持久化于本地 SQLite `jarvis_turn_telemetry` 表，Schema 从结构上**不包含任何对话明文、回复正文、记忆原文或原始参数列**，仅记录结构化元数据与数值指标：

| 维度 | 记录字段 |
| :--- | :--- |
| 路由与通道 | `route_category`、`sub_intent`、`lane`（`fast`/`deep`/`unknown`）、`executor_id`、`executor_type`、`model_id`、`capability_id`、`risk_level`、`orchestration_mode`、`manual_override` |
| 延迟指标 | `first_frame_ms`（首帧流式延迟，非流式可为 `null`）、`total_duration_ms`（回合总时长） |
| 记忆注入 | `memory_enabled`、`memory_injected_count`、`memory_injected_bytes`、`memory_budget_bytes`、`memory_candidate_count` |
| 额度消耗 | `quota_pool_name`、`input_tokens`、`output_tokens`、`total_tokens`、`estimated_cost_usd`、`quota_pct_delta`（有则记） |
| 成败与原因 | `outcome`（`succeeded`/`failed`/`cancelled`/`awaiting_confirmation`/`denied`）、`failure_category`、`failure_code`（仅标准错误码） |

**写入前脱敏自检**：
- 任意字段写入前均执行敏感模式检测（API Key、JWT/OAuth、PEM 私钥、Bearer、密钥 KV、运行时配置密钥、私有/Tailscale IP、用户家目录路径、飞书 ID、证件/银行卡号等）。
- 默认 `secretPolicy: "reject"`：命中敏感模式直接拒绝落库并累计 `rejected_secret_writes`；设为 `"mask"` 时将命中字段替换为 `[REDACTED]` / `REDACTED_SECRET` 并做二次全行扫描，仍不洁净则拒绝。
- 非标准长自由文本（含换行、空格或超长错误描述）在编码列会被归一化，防止异常消息明文混入 `failure_code` 等列。

### 1.2 零副作用、开关与防膨胀策略

在 `hub/src/quota-policy.mjs` 的 `defaultPolicy.jarvisTelemetry`（及 `config.json` / `quota-policy.json`）配置：

```json
{
  "jarvisTelemetry": {
    "enabled": true,
    "retentionDays": 30,
    "maxRows": 5000,
    "secretPolicy": "reject",
    "pruneIntervalWrites": 25
  }
}
```

- **开关关闭**：将 `jarvisTelemetry.enabled` 设为 `false`，或设置环境变量 `JARVIS_TELEMETRY_ENABLED=0`，即刻跳过全部写入（零 SQLite 写入）。
- **零副作用**：`recordTurn` 与 `JarvisCoreService` 遥测钩子均内置异常隔离，即使 SQLite 异常或只读，也绝不影响对话/任务回合执行与返回。
- **防无限膨胀**：自动按 `retentionDays`（1~365 天）与 `maxRows`（1~100000 行）清理过期与超上限旧记录，亦支持通过 API 手动触发清理。

### 1.3 聚合查询 API（`/jarvis/v1/telemetry*`）

沿用 Jarvis 既定 RBAC（只读凭证允许 `GET`，执行凭证 + 同源校验允许 `POST`），响应均附带 `X-Jarvis-Contract-Version: 1.0`：

- `GET /jarvis/v1/telemetry/summary`（别名 `/jarvis/v1/telemetry/aggregate`）
  - 查询参数：`window`（如 `1h`、`6h`、`24h`、`7d`、`30d`、`all`）、`since`、`until`、`route_category`（或 `route`）、`lane`、`executor_id`（或 `agent`）。
  - 返回：`summary`（成功率 `success_rate` / `completion_success_rate`、`latency_ms` 与 `first_frame_ms` 的 `min/avg/p50/p90/p95/p99/max`、记忆注入统计、额度汇总）、`by_route`、`by_executor`、`by_lane`、`failure_codes`、`health`。
- `GET /jarvis/v1/telemetry/turns`（别名 `/jarvis/v1/telemetry`）
  - 返回时间窗与过滤条件下的脱敏回合明细列表（`limit` 默认 100，最大 500）。
- `GET /jarvis/v1/telemetry/stats`
  - 返回当前策略、存储行数、时间范围与健康计数。
- `POST /jarvis/v1/telemetry/prune`
  - 按当前策略或请求体 `{retention_days, max_rows}` 立即执行保留期与上限清理。

---

## 二、离线黄金任务评测门禁（`hub/src/jarvis/golden-eval.mjs`）

### 2.1 一键运行方式（从仓库根目录执行）

```bash
# 运行全部 4 个契约套件（零外部调用、零额度消耗）
npm --prefix hub run eval:golden

# 仅运行指定套件
node hub/scripts/run-node22.mjs hub/scripts/jarvis-golden-eval.mjs --suite routing,memory

# 输出机器可读 JSON 报告（适用于 CI / 自动化门禁）
node hub/scripts/run-node22.mjs hub/scripts/jarvis-golden-eval.mjs --json
```

### 2.2 覆盖的 4 大契约套件（共 25 条离线用例）

| 套件 | 用例数 | 核心验证契约 |
| :--- | :---: | :--- |
| `routing` | 7 | 简单问答 `fast/dsh`、编程 `deep/codex`、SVG/Mermaid 优先 `visual_artifact` 不误派位图、截图排错归 `coding/deep`、`@本地` 0 上云硬锁、短窗 `<20%` 自动避让与手动 Fail-Closed、`@深度` 升级与路径不误劫持 |
| `memory` | 9 | 仅显式写入绝不自动吸纳对话/候选、跨 `scope` 严格隔离与相关性排序、UTF-8 字节预算硬上限与截断统计、真删 SQLite 行且审计无明文+过期排除与清理、写入密钥拦截、策略/单任务关断零注入；以及候选记忆未确认零召回/零注入+确认转正并物理删行、候选密钥拒收+拒绝/过期真删、同 `scope` 重复/冲突提示不覆盖与关断零副作用 |
| `permissions` | 5 | `L0/L1` 放行与隔离输出、`L2` 回滚快照放行 vs 无快照拦截、`L3` 拒信 `llmClaimsUserAgreed` + 一次性 HMAC 令牌（防重放/防漂移/过期 Fail-Closed）、`L3` 伪装降级与 `>=20` 批量拆单拦截、`@本地` 云端外发与生图阻断 |
| `watchdog_anomaly` | 4 | 看门狗健康心跳 vs 超期卡死判定且严格只读不改任务对象、已分派超期与人工暂停豁免、异常摘要只报变化去重（`new -> suppressed -> worsened -> recovered`）、端到端假执行器回合遥测采集与零明文落库 |

### 2.3 回归阈值与失败定位

默认门禁阈值（`DEFAULT_GOLDEN_EVAL_THRESHOLDS`）：
- `minOverallPassRate = 1.0`（总体通过率 100%）
- `maxCriticalFailures = 0`（critical 契约允许失败数 0）
- `minSuitePassRate`：四个套件均为 `1.0`（100%）
- `maxTotalDurationMs = 15000`（离线评测总耗时不超过 15 秒）

任一契约失败或阈值击穿时，CLI 以退出码 `1` 退出，并精确输出：
- 失败用例 ID（如 `route.visual_artifact_over_image`）、所属套件与严重级别
- 被破坏的具体契约描述（`contract`）
- 报错原因与 `expected` / `actual` 对照
- 击穿的门禁阈值条目（`threshold_breaches`）
