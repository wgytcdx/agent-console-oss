# 开箱接入指南与智能体提示词库（Human & Agent Onboarding）

本文档同时面向 **人类开发者** 与 **AI 智能体（Claude Code / Codex / Cursor / Antigravity / OpenClaw / 自建 Agent）** 设计：人类用户可按 3 步完成最小化部署，也可直接复制文末的 **提示词卡片** 粘贴给自己的智能体，由智能体自动完成环境自检、MCP 挂载、个人角色注册与多智能体双盲协作。

---

## 一、必要环境与选配组件边界（Prerequisites vs Optional）

在接入前，请先明确控制台的 **硬性必须条件** 与 **可插拔选配模块**——**所有选配模块在未安装/未配置时均不会阻塞主流程运行**。

### 1. 必须环境与必要条件（Required）

| 检查项 | 最低要求 | 作用说明 | 快速自检 / 修复命令 |
| :--- | :--- | :--- | :--- |
| **Node.js 运行时** | `>= 22.13.0` | 运行 Hub 服务、内置 `node:sqlite` 事务账本与双传输 MCP 服务（**零原生 C++ 编译依赖，无需 `npm install` 即可直接跑 Hub**） | `node -v`（或使用 `./hub/scripts/node22`） |
| **私密配置 `hub/config.json`** | 文件权限 `0600`，`token >= 24` 字符 | 存储本机监听端口与鉴权令牌，启动时强校验 `0600` 防止同机泄露 | `npm --prefix hub run setup` 自动生成 |
| **Git 命令行** | `git >= 2.30`（代码任务必需） | 为每个研发任务创建隔离 Git Worktree（`agent-task/<id>`）并在验收后安全合入；纯文本/调研任务无 Git 也可运行 | `git --version` |
| **至少 1 种任务执行来源** | 四选一即可（见下） | 控制台本身是调度中枢与沙箱账本，只需任一智能体来源即可闭环执行任务 | `npm --prefix hub run doctor` |

> **四种任务执行来源（满足任意一种即可开箱跑通全流程）**：
> 1. **零网关 MCP 接入（最推荐 · 零额外配置）**：把你现成的 Claude Code / Cursor / Codex / 个人智能体通过 MCP 连上控制台，智能体直接领单、在 Worktree 改代码并回传结果，**无需在控制台填写任何 API Key**。
> 2. **OpenAI 兼容 API 直连（`directProvider`）**：配置任意支持 `/v1/chat/completions` 的云端或本地 Ollama/vLLM 接口。
> 3. **自定义个人智能体（`plugins.customAgents`）**：挂载你自己的本地 CLI 脚本或远端 HTTP Webhook 智能体。
> 4. **本机 CLI / Magpie 网关（进阶可选）**：本机已登录的 Codex CLI、Antigravity CLI 或 Magpie (`:3425`) 多渠道额度池。

### 2. 可插拔选配模块（Optional — 不配即自动跳过）

| 模块 | 默认行为（未配置时） | 何时按需开启 |
| :--- | :--- | :--- |
| **飞书协同与消息推送** | 关闭，所有交互在 Web / MCP 内完成 | 需要手机端飞书群回执（远端协同通道）或异常告警时配置飞书或通用 Slack/Discord/企微/钉钉 Webhook |
| **Magpie 额度网关 (`:3425`)** | 自动降级为本地 SQLite 配额账本 + MCP/直连模式 | 有多供应商 API 池、需要 5h/7d 实时窗口保护与短期会话级 Key 核销时部署 |
| **个人外部云资产与账号** | `seedPreset: "clean"` 下零预置个人资产，内置 7 个基础逻辑账本 | 需要跟踪云厂商资源包（如百炼生图券、算力时长）或新增团队专属配额账号时通过 API/MCP 添加 |
| **Tailscale 与 Windows 节点** | 仅绑定 `127.0.0.1:42861` 本机回环 | 需要手机 Android 客户端异地直连或调用另一台 Windows 主机算力时开启 |
| **Android 原生客户端** | 不影响 Web 与 MCP 全功能使用 | 需要移动端随时审批门禁、挑图或语音派单时安装 APK |

### 3. 从「最小可运行」到「完全体黄金六件套」

> [!TIP]
> **如何真正发挥本项目的最大优势？**  
> 最小环境让你能在 30 秒内零门槛跑起来；而在日常主力研发中，强烈推荐逐步拼齐 **「多 Agent（专职任务处理）+ 个人 Agent（盯任务进度与拆单分配）+ 飞书（实时运维告警提醒）+ 多端（Mac 主枢 / Win 算力端 / 手机随身端）+ Tailscale（零公网暴露私域组网）+ Magpie（聚合各类付费/免费 API 与体验额度）」** 六位一体架构——由个人 Agent 替你全天候统筹派单盯盘、多 Agent 双盲交叉保质量、Magpie 榨干免费与周期额度、飞书与手机端经 Tailscale 随时随地告警拍板。详见 [《全功能实机演示与产品宣传手册》](./product-showcase.md)。

---

## 二、人类用户 3 步快速接入

### 第 1 步：一键自检并初始化 `0600` 私密配置

```bash
git clone <your-repo-url> agent-console
cd agent-console

# 自动校验 Node >= 22.13 / Git，并生成 0600 权限的 hub/config.json（默认开启干净资产台账）
npm --prefix hub run setup
```

随时可运行环境医生检查各项条件状态：

```bash
npm --prefix hub run doctor
```

### 第 2 步：启动控制台并完成浏览器配对

```bash
npm --prefix hub start
```

1. 浏览器打开 `http://127.0.0.1:42861`；
2. 查看本机生成的配对口令（仅保存在本机 `hub/config.json` 的 `"token"` 字段），填入登录框完成一次性 `HttpOnly` Cookie 配对；
3. 点击顶部导航栏的 **「🧭 接入与插件」** 按钮，即可可视化查看环境状态、一键复制 MCP 配置与提示词、或直接注册你的个人智能体。

### 第 3 步：把 Agent Console MCP 挂载到你的智能体

Agent Console 原生内置 **双传输通用 MCP 服务**（既支持本机零配置 `stdio`，也支持远程/容器 `Streamable HTTP POST /mcp`）：

- **方式 A：Claude Code 一行命令挂载（推荐）**
  ```bash
  claude mcp add agent-console -- "/Users/example/agent-console/hub/scripts/node22" "/Users/example/agent-console/hub/scripts/mcp-server.mjs"
  ```
- **方式 B：Cursor / Claude Desktop / Windsurf / Cline（`mcp.json`）**
  ```json
  {
    "mcpServers": {
      "agent-console": {
        "command": "/Users/example/agent-console/hub/scripts/node22",
        "args": ["/Users/example/agent-console/hub/scripts/mcp-server.mjs"]
      }
    }
  }
  ```
- **方式 C：Codex（`~/.codex/config.toml`）**
  ```toml
  [mcp_servers.agent_console]
  command = "/Users/example/agent-console/hub/scripts/node22"
  args = ["/Users/example/agent-console/hub/scripts/mcp-server.mjs"]
  ```
- **方式 D：远程 / Docker / 个人智能体框架（HTTP MCP `POST /mcp`）**
  ```json
  {
    "mcpServers": {
      "agent-console-http": {
        "url": "http://127.0.0.1:42861/mcp",
        "headers": {
          "Authorization": "Bearer <YOUR_CONSOLE_TOKEN>",
          "X-Console-Actor": "my-agent"
        }
      }
    }
  }
  ```

---

## 三、即粘即用：给智能体的标准接入提示词（Copy-Paste Prompts）

你可以直接复制以下任意一段提示词发送给你正在使用的智能体，让智能体自主完成接入、注册或协作。

### 提示词 1：让本地编程智能体自动完成部署自检与接入

> 适用对象：Claude Code、Codex、Cursor、Antigravity、Windsurf 等具备终端工具的本地智能体（把路径替换为你克隆的实际目录即可）。

```markdown
请帮我初始化并接入本地的 Agent Console（仓库路径：`/Users/example/agent-console`）：
1. 先阅读仓库根目录的 `llms.txt` 与 `docs/pluggable-architecture.md`，掌握控制台的必要条件与 MCP 接口；
2. 执行 `./hub/scripts/node22 ./hub/scripts/setup.mjs --init` 完成环境自检与 `0600` 私密配置初始化；
3. 检查 `http://127.0.0.1:42861/health` 是否在线，若未启动请在后台运行 `npm --prefix hub start`；
4. 将 `./hub/scripts/node22 ./hub/scripts/mcp-server.mjs` 挂载为你的 MCP 服务（或通过 `POST http://127.0.0.1:42861/mcp` 调用）；
5. 调用 MCP 工具 `console_onboarding_status`，用简明列表向我汇报：① 必要条件是否全部就绪；② 当前可用的执行通道；③ 我如何在浏览器打开看板（注意：严禁在对话输出中打印任何明文 Token 或 API Key）。
```

### 提示词 2：将你的个人智能体注册为专属执行器（Worker 领单模式）

> 适用对象：OpenClaw、自建 Agent、或任何已连接 Agent Console MCP 的个人智能体。无需额外网关，即可在控制台「新建任务 → 执行者」下拉框中拥有你自己的智能体名字！

```markdown
你已连接我的 Agent Console MCP 服务。请将你自己接入为我的个人智能体执行器并处理任务：
1. 调用 `plugin_manage`（`operation: "upsert_agent"`），参数设为：
   - `id`: `"my-agent"`（可改为你的专属英文标识）
   - `name`: `"我的个人智能体"`
   - `driver`: `"mcp-worker"`
   - `supports_lead`: `true`, `supports_code`: `true`
2. 调用 `task_claim`（传入 `assignee: "my-agent"`, `actor: "my-agent"`）认领分配给你的待执行任务：
   - 若返回 `claimed: false`，告诉我当前队列空闲，等待我在看板派单；
   - 若返回 `claimed: true`，仔细阅读返回的 `brief`（完整需求与验收标准），若包含 `worktree_path`，请严格在该隔离 Git Worktree 目录内修改代码并运行测试，切勿污染主仓库；
3. 执行期间每完成一个关键里程碑，调用 `task_report_progress` 同步进度；若遇到高风险操作或需求歧义，调用 `task_ask_question` 发起门禁确认并等待我批复；
4. 验证通过后调用 `task_submit_result` 提交结构化交付报告（含改动摘要、测试结果与风险说明），将任务推进至「待验收」。
```

### 提示词 3：让主力智能体担任「研发总控指挥官」（拆单 + 编排 + 验收）

> 适用对象：希望让 Claude / GPT / Codex 等强推理智能体替你管理多个执行器、拆解大需求并把关代码质量。

```markdown
请通过 Agent Console MCP 工具担任我的「研发总控指挥官」：
1. 先调用 `console_quotas_and_health(target="plugins")` 与 `console_quotas_and_health(target="projects")`，确认当前已启用的智能体角色与本机可绑定的 Git 仓库；
2. 针对我接下来提出的需求，先调用 `console_create_task` 创建总父任务（`start_now: false`），再调用 `task_split` 拆解为 2~5 个边界清晰、验收标准可量化的子任务，按各智能体专长指派 `assignee`；
3. 按依赖顺序启动子任务（`console_task_action` 的 `dispatch`），定期用 `console_list_tasks` 跟进状态；
4. 当子任务进入「待验收」时，调用 `console_get_task(include_diff=true, artifact_name="REPLY.md")` 审查代码补丁与测试证据：符合验收标准则 `review(decision="approve")`，存在缺陷则附具体修改清单 `review(decision="reject")`。
```

### 提示词 4：纯 MCP 驱动「双盲独立方案 + 只读代码二审」高可靠协作

> 适用对象：即使没有安装任何专有 CLI 或网关，也可让 1~2 个接入 MCP 的智能体完整跑通控制台内置的双盲设计与代码二审状态机！

```markdown
请使用 Agent Console 的纯 MCP 协作工具链，为任务 `<TASK_ID>` 执行「双盲方案设计 → 方案融合 → 编码交付 → 只读代码二审」全流程：
1. **开启协作契约**：调用 `collab_configure(task_id="<TASK_ID>", blind=true, review=true)`；
2. **双盲独立方案**：调用 `collab_launch(task_id="<TASK_ID>", stage="plan")`，随后从两个独立视角（例如架构稳健视角 vs 极简落地视角）分别调用 `collab_submit_job` 提交 `kind="plan-dsh"` 与 `kind="plan-codex"` 的方案正文；
3. **方案融合汇总**：调用 `collab_launch(task_id="<TASK_ID>", stage="merge")` 与 `collab_get_packet(task_id="<TASK_ID>")`，对比两路方案后调用 `collab_submit_job(task_id="<TASK_ID>", kind="merge", content="...")` 输出可执行共识清单；
4. **主方案编码交付**：调用 `task_claim(task_id="<TASK_ID>")` 获取自动注入了双盲汇总结论的 `TASK.md` 与 `worktree_path`，完成编码与单测后调用 `task_submit_result`；
5. **只读代码二审**：调用 `collab_launch(task_id="<TASK_ID>", stage="review", checks="已完成单元测试与回归核验")`，通过 `collab_get_packet` 读取真实 Git Diff 审查包，严格逐行审查后调用 `collab_submit_job(task_id="<TASK_ID>", kind="review", blockers=[], suggestions=[...])` 提交审查结论。
```

### 提示词 5：接入外部 OpenAI 兼容 API 或本地 Ollama / vLLM 模型

```markdown
请帮我在 Agent Console 中注册一个基于 OpenAI 兼容接口的自定义智能体（无需暴露明文 Key）：
1. 调用 MCP 工具 `plugin_manage`，设置 `operation: "upsert_agent"`，`payload` 为：
   - `id`: `"local-llm"`
   - `name`: `"本地推理模型"`
   - `driver`: `"openai-compatible"`
   - `model`: `"qwen2.5-coder:32b"`（或对应模型名）
   - `config`: `{"baseUrl": "http://127.0.0.1:11434/v1", "apiKeyEnv": "LOCAL_LLM_API_KEY"}`
2. 注册完成后调用 `console_quotas_and_health(target="models")` 确认 `local-llm` 已出现在执行器目录中。
```

### 提示词 6：按我的实际情况定制配额账号、外部资产与通知组件

```markdown
请根据我的实际账号与资源情况，通过 Agent Console MCP 的 `plugin_manage` 帮我完成组件化配置：
1. 先调用 `plugin_manage(operation="list")` 和 `console_quotas_and_health(target="assets")` 查看现有智能体、配额账户与外部资产；
2. 将我当前未安装的内置 CLI 角色（例如 `grok`、`cloudbase-image`）通过 `plugin_manage(operation="set_disabled_builtins", payload={ids:["grok","cloudbase-image"]})` 隐藏，保持派单界面清爽；
3. 为我的主力 API 渠道登记自定义配额账本（`operation="upsert_account"`）或云厂商资源包（`operation="upsert_asset"`）。
```
