# Jarvis 统一决策收件箱（只读聚合 · superseded 识别）

本模块（[decision-inbox.mjs](../hub/src/jarvis/decision-inbox.mjs)）提供一条**严格只读、零副作用、绝不自动执行**的统一决策收件箱 API，将原本散落在三处的「真正需要本人拍板」事项收敛为同一条优先队列，解决多轮线性迭代待验收积压与决策上下文分散问题。

---

## 一、接口契约

- **端点**：`GET /jarvis/v1/decision-inbox`
- **响应头**：`X-Jarvis-Contract-Version: 1.0`
- **写方法拦截**：`POST` / `PUT` / `PATCH` / `DELETE` 一律拒绝（跨站 `403 ORIGIN_FORBIDDEN`，未鉴权/只读 `401 UNAUTHORIZED`，执行令牌+同源 `405 DECISION_INBOX_READ_ONLY`）；所有确认、拒绝、验收动作必须由本人显式调用各事项 `minimal_actions` 指向的既有端点。

### 查询参数

| 参数 | 类型 / 默认值 | 说明 |
| :--- | :--- | :--- |
| `category` / `categories` | 可选，逗号分隔 | 过滤展示类别：`memory_candidate`、`pending_review_task`、`anomaly_digest`（`counts` 仍保留全量聚合统计） |
| `include_superseded` | 布尔，默认 `true` | 为 `0`/`false` 时从 `items` 中隐藏已被同链取代的 `superseded` 提示项（`counts.superseded_total` 仍保留） |
| `effective_only` | 布尔，默认 `false` | 为 `1`/`true` 时等价于 `include_superseded=false`，仅返回有效决策项 |
| `limit` | 整数，默认 `100`（上限 `500`） | 返回的 `items` 最大条数 |
| `fresh` | 布尔，默认 `false` | 为 `1`/`true` 时刷新一次只读健康快照用于异常摘要预览（仍严格 `commit: false`） |
| `include_plaintext` | 布尔，仅支持降级关闭 | 传入 `0`/`false` 可让执行+同源请求主动省略候选明文；传入 `1`/`true` **绝不可提权**绕过 RBAC 与同源校验 |

---

## 二、聚合范围与排序规则

### 三类聚合来源

| 类别（`category`） | 来源 | 零副作用读取方式 |
| :--- | :--- | :--- |
| `memory_candidate` | 候选记忆待确认队列（`jarvis_memory_candidates`） | 调用 `memoryCandidateStore.list({autoPurge: false})`：不触发过期清理删除、不写审计 |
| `pending_review_task` | Hub 账本中 `status = '待验收'` 的任务 | 只读读取任务视图，并运行只读 Git `superseded` 链分析（`git --no-optional-locks`） |
| `anomaly_digest` | 活跃异常摘要（停滞任务、组件降级、积压老化） | 调用 `anomalyDigest.peek(...)`（`commit: false`）：不写摘要状态/运行/投递表、不发外部通知 |

### 紧急度与年龄排序（确定性）

所有事项严格按以下五级顺序排列：
1. **有效决策优先**：`effective_decision: true` 永远排在 `superseded: true` 提示项之前。
2. **紧急度降序（`urgency_rank`）**：
   - `critical`（`4`）：`severity = critical` 异常、等待 `≥7 天` 的有效待验收任务、剩余队列寿命 `≤6h` 的非重复候选记忆。
   - `high`（`3`）：`severity = warning` 异常、等待 `≥72h` 的有效待验收任务、覆盖前序任务的线性链最新节点（`chain_role = 'latest'`）、存在潜在冲突或 `≤24h` 过期的候选记忆。
   - `medium`（`2`）：常规有效待验收任务、常规候选记忆、`severity = info` 异常。
   - `low`（`1`）：完全重复（`exact_duplicate`）候选记忆。
   - `superseded`（`0`）：已被同仓后续线性提交链覆盖的待验收提示项。
3. **等待时长降序（`waiting_seconds`）**：同紧急度下等待越久越靠前。
4. **类别顺序**：`anomaly_digest` → `pending_review_task` → `memory_candidate`。
5. **事项 `id` 字典序**：保证完全确定性。

每条事项统一返回：
- `source`：`{type, id, subject_id, api_url, detail_url}`
- `waiting` / `waiting_since` / `waiting_seconds` / `waiting_human`
- `recommended_action` 与 `minimal_actions[]`：每项均含 `action_id`、`label`、`method`、`endpoint`、`payload_hint`、`impact`（影响说明）、`requires_exec_token`、`requires_same_origin` 及固定 `auto_executed: false`。

---

## 三、线性提交链 `superseded` 识别规则（只提示、不自动处置）

针对同一规范 Git 仓库路径下处于 `待验收` 状态的任务，仅使用 `git --no-optional-locks` 只读命令分析 `refs/heads/agent-task/<task_id>`（回退工作区 `HEAD` / `spec.last_commit`）：

1. **严格前置保护**：
   - 与主线 `HEAD` 相同或已合入主线（`commits_ahead_of_head === 0`）的零提交任务**不参与**取代判定，避免无提交文档任务被其他分支误标。
   - 工作区存在未提交改动（`worktree_dirty === true`）的任务**不标为** `superseded`，防止遮蔽未固化修改。
   - 缺失或不可用仓库路径优雅降级为 `standalone`，绝不阻塞整份收件箱。
2. **线性提交链判定**：任务 `A` 被任务 `B` 线性取代当且仅当同时满足：
   - 同仓库且 `commit(A) !== commit(B)`，两者均严格领先仓库 `HEAD`；
   - `git merge-base --is-ancestor commit(A) commit(B)` 为真；
   - `git rev-list --merges --count commit(A)..commit(B) === 0`（严格线性提交链，不含合并提交）；
   - `git rev-list --count commit(A)..commit(B) > 0`。
3. **输出语义（零自动变更）**：
   - 同链最新节点：`superseded: false`、`effective_decision: true`、`superseded_info.chain_role = 'latest'`，列出 `supersedes_task_ids` 与 `chain_length`，并汇总于顶层 `linear_chains`。
   - 前序被取代节点：`superseded: true`、`effective_decision: false`、`superseded_info.chain_role = 'superseded'`，给出 `superseded_by_task_id`、`commits_behind_latest` 与中文提示；**绝不自动通过、打回或归档**，任务状态保持 `待验收`。
   - 独立分叉分支互不为祖先，双方均保持 `effective_decision: true`。

---

## 四、权限与明文隔离矩阵

| 请求凭证与来源 | HTTP 状态 | `plaintext_visible` | `access.mode` | 候选记忆内容 |
| :--- | :---: | :---: | :--- | :--- |
| 未认证（无 Token / 无 Cookie） | `401` | — | — | 拒绝访问 |
| 只读令牌（`readOnlyToken` 或 `dashboard_ro` Cookie） | `200` | `false` | `readonly` | **仅元数据**（`title`/`summary`/`details` 均不含明文） |
| 执行令牌 / `console_exec` Cookie + 跨站 `Origin` | `200` | `false` | `exec_cross_origin_redacted` / `readonly` | **隐藏明文**（仅执行令牌 + 同源可见） |
| 执行令牌 / `console_exec` Cookie + 同源（或本机无 `Origin` Bearer） | `200` | `true` | `exec_same_origin` | `details.content` 可见（仍过读侧密钥脱敏自检） |
| 任意非 `GET`/`HEAD` 写请求 | `401` / `403` / `405` | — | — | 禁止通过收件箱执行决策 |

---

## 五、零副作用与离线门禁保证

- **SQLite 零写入**：调用前后 `tasks`、`task_events`、`jarvis_memory_candidates`（含已过期但未清理行）、`jarvis_memory_candidate_audit`、`jarvis_memories`、`jarvis_memory_audit`、`anomaly_digest_state`、`anomaly_digest_runs`、`anomaly_digest_deliveries` 行数与内容 100% 不变。
- **日志零明文、外部零外发**：不打印候选明文至 Hub 日志、不发外部网络请求、不触发飞书/Webhook 通知。
- **黄金回归门禁**：已纳入 `hub/src/jarvis/golden-eval.mjs` 的 `decision_inbox` 套件（4 项 `critical` 契约用例，全量门禁升级至 `29/29`，保留既有 `25/25` 全部绿色）。
