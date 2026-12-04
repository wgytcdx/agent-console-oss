# 可插拔与组件化架构手册（Pluggable Architecture）

Agent Console 将 **调度状态机内核（Ledger + Worktree + Collaboration + MCP Bus）** 与 **外围环境实现（Agent 执行器、个人智能体、飞书/Webhook、额度网关、账号、外部资产）** 彻底解耦。不同团队和个人开发者可根据自身条件自由裁剪、替换或扩展任意模块。

> **架构设计哲学：解耦是为了零门槛起步，合体才能释放十倍效能**  
> 单机单模型即可跑通全部核心链路；而当你将 **多 Agent（任务处理）+ 个人 Agent（盯任务进度+任务分配）+ 飞书（运维告警提醒）+ 多端（Mac、Win、手机端）+ Tailscale（局域网组网）+ Magpie（聚合各类 API 与免费额度）** 全部插装就位时，这套组件化系统将进化为 7×24 小时自动分单、自动省钱、自动二审落仓且随时随地移动可控的完全体智能体研发中心。

---

## 一、组件化全景与插拔矩阵

```mermaid
flowchart TB
  UI["Web 看板 / Android 客户端 / 外部 MCP 客户端"] --> MCP["统一控制平面 (REST API + 双传输 MCP: stdio & POST /mcp)"]
  MCP --> CORE["核心状态机与 Git Worktree 沙箱账本 (Node 22 + node:sqlite)"]
  CORE --> P_AGENT["可插拔执行器与个人智能体 (PluginRegistry)"]
  CORE --> P_COLLAB["纯 MCP / 内置双模多智能体协作引擎"]
  CORE --> P_QUOTA["双模额度与账号体系 (本地账本 ⇄ Magpie 网关)"]
  CORE --> P_ASSET["可插拔外部资产台账 (clean 零预置 / 自定义资源包)"]
  CORE --> P_NOTIFY["多通道通知插件 (Slack / Discord / 飞书 / 企微 / 钉钉 / JSON)"]
```

| 组件域 | 是否必需 | 默认开箱形态 | 可插拔扩展方式 |
| :--- | :--- | :--- | :--- |
| **1. Agent 执行器** | 任选其一 | 内置 `mcp-worker` 零配置可用；不用的内置角色可一键停用隐藏 | `plugins.disabledAgents` / `POST /api/plugins/components` |
| **2. 个人智能体** | 可选 | 支持动态注册任意数量的专属智能体角色并持久化至 SQLite | 4 种标准驱动：`mcp-worker` / `openai-compatible` / `cli` / `webhook` |
| **3. 协作与代码二审** | 内置就绪 | **已抽取为通用 MCP 协作协议**（`collab_*`），无私有 CLI 也可多智能体双盲+二审 | 既可由本机 CLI 自动跑，也可由任意外部 MCP 智能体认领提交 |
| **4. 飞书与消息通知** | 可选 | 默认静默，不配飞书完全不影响任务流转 | 支持飞书双向信箱 + 通用 Webhook（`auto/slack/discord/feishu/wecom/dingtalk/json`） |
| **5. 额度监控与保护** | 可选 | 本地 SQLite `quota_accounts` 轻量记账 | 可选挂载 Magpie (`:3425`) 自动激活多供应商实时窗口与短期 Key 核销 |
| **6. 账号与身份展示** | 可选 | 中性化角色与渠道标签（`管理员`、`OpenAI 兼容直连`） | `identityLabels` 自定义展示名 + `POST /api/quotas/accounts` 增删配额账号 |
| **7. 外部资产台账** | 可选 | `externalAssets.seedPreset: "clean"` 零预置干净启动 | 通过 `POST /api/assets` / `/api/assets/delete` 或 MCP `plugin_manage` 动态增删 |

---

## 二、各模块配置化与插拔详解

### 1. 个人智能体与内置 Agent 插拔（Personal & Pluggable Agents）

支持在 `hub/config.json` 预置，或在运行时通过 Web「🧭 接入与插件」面板、REST API、MCP 工具 `plugin_manage` 热插拔，**无需重启 Hub 即刻生效**：

| 驱动类型 (`driver`) | 适用场景 | 核心配置字段 (`config`) | 执行机制 |
| :--- | :--- | :--- | :--- |
| **`mcp-worker`** | OpenClaw、Claude Code、Cursor、自建 MCP 智能体 | 无需密钥配置 | 任务进入执行态后等待外部智能体通过 MCP `task_claim` 领单、`task_report_progress` 报进度、`task_submit_result` 交单 |
| **`openai-compatible`** | OpenAI、DeepSeek、硅基流动、百炼、Ollama、vLLM、OneAPI | `baseUrl`, `apiKeyEnv`（推荐环境变量名）, `systemPrompt` | Hub 在隔离 Worktree 上下文自动拼装任务书并发起直连推理，自动提取文件补丁与 `REPLY.md` |
| **`cli`** | Aider、自研 Python/Node Agent 脚本、本地封装 CLI | `command`, `args` | Hub 以隔离 Worktree 为 `cwd` 启动子进程，通过 `stdin` 与 `AGENT_CONSOLE_TASK_FILE` 注入需求，收集 `REPLY.md` 或标准输出 |
| **`webhook`** | 部署在云端、容器、n8n/Dify/Coze 自建网关的异步 Agent | `webhookUrl`, `secretEnv`（HMAC-SHA256 签名） | Hub 向远端发送带 `X-Agent-Console-Signature` 的任务负载（含回调地址），远端完成后回调 `/tasks/:id/agent-submit` |

**配置示例（`hub/config.json`）**：

```json
{
  "plugins": {
    "disabledAgents": ["grok", "cloudbase-image"],
    "customAgents": [
      {
        "id": "openclaw-dev",
        "name": "OpenClaw 研发助手",
        "driver": "mcp-worker",
        "supports_lead": true,
        "supports_code": true
      },
      {
        "id": "ollama-qwen",
        "name": "本地 Qwen Coder",
        "driver": "openai-compatible",
        "model": "qwen2.5-coder:32b",
        "config": {
          "baseUrl": "http://127.0.0.1:11434/v1",
          "apiKeyEnv": "OLLAMA_API_KEY"
        }
      },
      {
        "id": "remote-bot",
        "name": "云端异步智能体",
        "driver": "webhook",
        "config": {
          "webhookUrl": "https://agent.example.com/hooks/console",
          "secretEnv": "REMOTE_BOT_WEBHOOK_SECRET"
        }
      }
    ]
  }
}
```

---

### 2. 飞书与通用消息通知插拔（Feishu & Generic Webhook）

- **零通知模式（默认）**：不配置任何 Webhook 或飞书凭据，所有待办集中在 Web 看板顶部的「待我处理」收件箱与浏览器原生通知中。
- **通用 Webhook 模式（推荐开源团队使用）**：无需注册飞书企业应用，一条 URL 即可接入主流协作软件：

```json
{
  "notifications": {
    "webhook": {
      "enabled": true,
      "url": "https://hooks.slack.com/services/...",
      "format": "auto",
      "secretEnv": "CONSOLE_WEBHOOK_SECRET"
    }
  }
}
```

- `format` 支持：`'auto'`（按域名自动识别 Slack / Discord / 飞书 / 企业微信 / 钉钉）、`'slack'`、`'discord'`、`'feishu'`、`'wecom'`、`'dingtalk'`、`'json'`（标准结构化事件负载，附带 `X-Agent-Console-Signature` 签名头）。
- **飞书深度协同模式（可选）**：当你需要用飞书群异步派发远程浏览器/GPU 任务时，再按需开启 `phase2.aliceFeishu` 与 `phase2.sweepFeishuRecipient`。

---

### 3. 额度、账号与网关解耦（Quotas & Accounts）

不同用户的模型订阅与计费方式差异极大，控制台支持三级渐进式配额管理：

1. **无感直连 / 自带智能体模式**：使用 `mcp-worker` 或 `directProvider` 时，配额门禁自动放行，不强依赖任何第三方额度探针，每次运行的实际 Token 仍精确记录在 `task_runs` 中。
2. **自定义本地配额账本（`quota_accounts`）**：可通过 REST API 或 MCP 工具随时新增、修改或删除你自己的模型订阅账号预算：
   - 新增/更新：`POST /api/quotas/accounts`（字段：`id`, `name`, `provider`, `hourly_limit`, `weekly_limit`）
   - 删除自定义账号：`POST /api/quotas/accounts/delete`（字段：`id`）
3. **Magpie 多渠道网关模式（进阶选配）**：当本机 `:3425` 运行 Magpie 时，自动解锁多账号负载均衡、5h/7d 窗口保护、今日异常线路隔离与会话级临时 API Key 自动吊销对账。

---

### 4. 外部云资产台账配置化（External Assets）

针对代金券、临期流量包、生图次数包、免费 GPU 实例等非标准配额资产：

- **开源干净起步模式**：`npm --prefix hub run setup` 生成的配置默认写入：
  ```json
  {
    "externalAssets": {
      "seedPreset": "clean"
    }
  }
  ```
  在此模式下，数据库**不会注入任何个人预置资产种子**，看板保持 100% 干净。
- **按需动态登记与清理**：
  - 新增或更新资产：`POST /api/assets`（或 MCP `plugin_manage` 的 `upsert_asset`）
  - 删除资产：`POST /api/assets/delete`（或 MCP `plugin_manage` 的 `delete_asset`）
  - 扣减失败自动生成待补偿单（`/api/assets/compensate`），确保云资源消耗可追溯。

---

### 5. 多智能体协作链路 MCP 化说明（MCP Collaboration Bus）

控制台原先的多智能体协作（双盲方案 A/B、方案汇总、只读代码审查、第三方 AI 裁判）在底层通过创建关联协作子任务（`collaboration_jobs`）流转。在 `v0.12.0` 中，我们将整条协作与执行链路**完整抽取为标准双传输 MCP 服务**（`hub/src/mcp-server.mjs`）：

- **双传输一致**：同时支持本机 `stdio`（`./hub/scripts/mcp-server.mjs`）与 HTTP JSON-RPC 2.0（`POST /mcp`），共享同一套权限校验、脱敏守卫与审计日志（`X-Console-Actor`）。
- **彻底解耦专有 CLI**：即便宿主机未安装 `codex` / `agy` / `dsh` 等 CLI，任何连接了 MCP 的智能体都可以通过：
  - `collab_configure` → `collab_launch` → `collab_get_packet` → `collab_submit_job` → `collab_resolve`
  完整驱动双盲方案比选、Git Diff 只读代码二审与分歧裁决，确保开源用户开箱即可体验完整的多智能体工程质量门禁。
