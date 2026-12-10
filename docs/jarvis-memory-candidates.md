# Jarvis 候选记忆确认队列设计说明（显式提议 · 确认才入库）

本模块（[memory-candidates.mjs](../hub/src/jarvis/memory-candidates.mjs)）为第 6 轮统一记忆层（[memory.mjs](../hub/src/jarvis/memory.mjs)）提供一条**低摩擦、但不越界**的显式喂入路径：Agent 或用户只能通过显式 API 提议候选记忆，候选在经本人（执行令牌 + 同源）显式确认前绝不进入正式记忆库、绝不参与召回与上下文注入。

---

## 一、数据流（显式提议 → 确认入库 / 拒绝或过期物理清除）

```text
Agent / 用户显式调用 POST /jarvis/v1/memories/candidates(.propose)
  │
  ├─(1) 策略开关检查：jarvisMemoryCandidates.enabled === false
  │      └─> 立即返回 403 MEMORY_CANDIDATES_DISABLED（零 SQLite 写入、零审计、零副作用）
  │
  ├─(2) 输入校验 + 复用记忆层同一套密钥脱敏扫描（scanMemoryEntryForSecrets）
  │      └─> 命中敏感模式 -> 写元数据审计 propose_rejected（无明文）-> 返回 400 MEMORY_SECRET_REJECTED（不落库）
  │
  ├─(3) 自动清理过期候选 + 数量上限防膨胀（maxPending / maxPendingPerScope）
  │      └─> 超上限 -> 写元数据审计 queue_full_rejected -> 返回 429 MEMORY_CANDIDATE_QUEUE_FULL
  │
  ├─(4) 同 scope 已有记忆相似与冲突检测（仅扫描 jarvis_memories 同 scope 活跃记忆，不跨 scope）
  │      └─> 仅写入无明文 similarity_json（exact_duplicate / near_duplicate / potential_conflict + memory_id）
  │      └─> 严禁自动合并、严禁自动覆盖已有记忆
  │
  └─(5) 写入本地 SQLite 独立表 jarvis_memory_candidates（默认队列保留期 ≤ 7 天）
         │  ※ 此阶段绝不写入 jarvis_memories，recall() 与 buildContextInjection() 完全不可见（零召回/零注入）
         │
         ├─ 确认：POST /jarvis/v1/memories/candidates/:id/confirm（仅执行令牌 + 同源）
         │    └─> SAVEPOINT 事务内调用 memoryStore.remember(...) 写入 jarvis_memories（复用其校验与 jarvis_memory_audit）
         │    └─> 物理 DELETE jarvis_memory_candidates 对应行 + 写无明文 confirm 审计
         │
         ├─ 拒绝：POST /jarvis/v1/memories/candidates/:id/reject 或 DELETE .../:id（仅执行令牌 + 同源）
         │    └─> 物理 DELETE jarvis_memory_candidates 对应行 + 写无明文 reject 审计（绝不入记忆库）
         │
         └─ 过期：超过 queue_expires_at（默认 7 天）
              └─> 访问/维护或 POST /purge-expired 自动物理 DELETE 过期行 + 写无明文 expire_purge 审计
              └─> 尝试确认已过期候选返回 410 MEMORY_CANDIDATE_EXPIRED
```

**零自动采集红线**：`service.mjs`、`agent-chat-runner.mjs`、`executors.mjs`、`ledger.mjs`、`native-agent-bridges.mjs` 与 `dispatch.mjs` 均不持有 `memoryCandidateStore`，代码内不存在从聊天记录、文件或任务结果自动生成候选记忆的路径（已由静态回归测试与黄金评测门禁锁定）。

---

## 二、明文存活期与防泄漏约束

| 存储/输出面 | 是否允许包含候选明文 | 说明 |
| :--- | :---: | :--- |
| `jarvis_memory_candidates` 待确认行 | **仅限待确认期间** | 明文唯一存活位置；最短按 `queue_ttl_seconds`，默认最长 **7 天** |
| 确认后（`confirm`） | **候选表零残留** | 同一 `SAVEPOINT` 事务内转入 `jarvis_memories` 后立即物理 `DELETE` 候选行 |
| 拒绝后（`reject` / `DELETE`） | **零残留** | 物理 `DELETE` SQLite 行，`SELECT COUNT(*) = 0`，不写入 `jarvis_memories` |
| 过期后（`expire_purge`） | **零残留** | 物理 `DELETE` SQLite 行，`SELECT COUNT(*) = 0`，不写入 `jarvis_memories` |
| `similarity_json` 列 | **严禁明文** | 仅存 `status`、`memory_id`、`relation`、`score`、`kind`、`scope`、`reason`、`shared_tags_count` |
| `jarvis_memory_candidate_audit`（只增表） | **严禁明文** | 触发器禁止 `UPDATE`/`DELETE`；仅记元数据 ID/范围/规则名/字节数，强制剔除明文字段 |
| `GET /summary`、`/stats`、`/audit` | **严禁明文** | 响应显式标记 `no_plaintext: true`，无论只读或执行令牌均不返回明文 |
| Hub 标准输出 / 错误日志 | **严禁明文** | 不打印候选正文或被拒密钥 |

---

## 三、权限矩阵（沿用 Hub 既有 RBAC + 同源校验口径）

| 接口 | 未认证 | 只读令牌（`readOnlyToken` / 只读 Cookie） | 执行令牌 + 跨站 `Origin` | 执行令牌 + 同源（或非浏览器 Bearer） |
| :--- | :---: | :---: | :---: | :---: |
| `GET /jarvis/v1/memories/candidates/summary`（别名 `/stats`） | `401` | `200`（队列计数/最老候选年龄，**无明文**） | `200`（只读聚合，**无明文**） | `200`（队列计数/最老候选年龄，**无明文**） |
| `GET /jarvis/v1/memories/candidates/audit` | `401` | `200`（只增元数据审计，**无明文**） | `200`（**无明文**） | `200`（**无明文**） |
| `GET /jarvis/v1/memories/candidates` | `401` | `200`（仅元数据与重复/冲突标记，**不含 `content`**，`plaintext_visible: false`） | `200`（按同源/凭证判定） | `200`（含 `content` 供本人审阅确认，`plaintext_visible: true`，含读侧脱敏自检） |
| `GET /jarvis/v1/memories/candidates/:id` | `401` | `200`（仅元数据，**不含 `content`**） | `200`（按同源/凭证判定） | `200`（含 `content` 供本人审阅） |
| `POST /jarvis/v1/memories/candidates`（别名 `/propose`） | `401` | **`401` 拒绝** | **`403 ORIGIN_FORBIDDEN`** | `200` 写入待确认队列（关断态返回 `403 MEMORY_CANDIDATES_DISABLED` 且零副作用） |
| `POST /jarvis/v1/memories/candidates/:id/confirm` | `401` | **`401` 拒绝** | **`403 ORIGIN_FORBIDDEN`** | `200` 转正入第 6 轮记忆层并物理删除候选行 |
| `POST /jarvis/v1/memories/candidates/:id/reject` / `DELETE .../:id` | `401` | **`401` 拒绝** | **`403 ORIGIN_FORBIDDEN`** | `200` 物理删除候选明文并写元数据审计 |
| `POST /jarvis/v1/memories/candidates/purge-expired` | `401` | **`401` 拒绝** | **`403 ORIGIN_FORBIDDEN`** | `200` 立即物理清理过期候选并审计 |

---

## 四、与第 6 轮统一记忆层的关系与策略配置

1. **物理隔离**：候选队列独立于 `jarvis_memories`，存于 `jarvis_memory_candidates`；`JarvisMemoryStore.recall()` 与 `buildContextInjection()` 只查 `jarvis_memories`，结构上保证未确认候选**零召回、零注入**。
2. **校验与审计复用**：提议与确认统一复用 `memory.mjs` 的 `normalizeKind` / `normalizeTags` / `normalizeScope` / `normalizeSource` / `parseOptionalExpiry` / `scanMemoryEntryForSecrets`；确认动作直接委托 `memoryStore.remember()` 落库并生成 `jarvis_memory_audit` 的 `remember` 记录，同时在 `jarvis_memory_candidate_audit` 记录 `confirm`（关联 `candidate_id -> memory_id`）。
3. **只提示、不覆盖**：提议时与同 `scope` 已有活跃记忆进行离线确定性相似与冲突检测（支持完全重复、高重合近似重复、极性反转冲突、互斥工具/语言/模式冲突及同主题数值/时间冲突），在 `candidate.similarity` 标出供本人判断；确认后永远新增独立 `mem-*` 条目，**不自动合并、不自动覆盖**已有记忆。
4. **策略与开关**（`quota-policy.mjs` `defaultPolicy.jarvisMemoryCandidates`，支持 `config.json`、`POST /api/policy` 热更新及环境变量 `JARVIS_MEMORY_CANDIDATES_ENABLED=0` 关断）：
   - `enabled`: `true`（关断时 `propose` 拒绝且零副作用）
   - `retentionDays`: `7`（默认不超过 7 天，过期自动物理清理并审计）
   - `maxPending`: `100`，`maxPendingPerScope`: `50`（防队列膨胀）
   - `duplicateThreshold`: `0.65`，`conflictThreshold`: `0.35`
