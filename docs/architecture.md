# 架构与接口

Android 通过 Tailscale 向 Mac Hub 下单。Node 22 使用 SQLite WAL 持久化 tasks、task_events、quota_accounts、usage_entries、远端信箱已处理动作和待派发子任务队列。Hub 仅使用 Node 内置模块。Android 工程采用 Kotlin、Compose Material 3 和 OkHttp，实现 REST 与带鉴权头的 WebSocket。

## 任务和执行

```text
待拆解 → 已分派 → 执行中 → 待验收 → 已通过
                              └→ 已打回 → 已分派
```

默认创建者标识为 admin（可通过 `identityLabels` 自定义展示名称）。负责人 lead 管理拆分和验收，assignee 执行具体任务。分派动作选择执行者；开始执行时检查账户到期时间和止派线。子任务使用同一状态机。拆分事务创建子项并将父项转为执行中，所有直接子项通过后父项才进入待验收。打回保留原因和次数，时间线同时记录已打回与重新分派。父项打回后可补充子项或由负责人再提交。运行失败回到已分派，保留该次日志和执行中断事件供人工核对。

Codex 使用独立工作目录、空 stdin、stdout/stderr 分流落盘。DSH 使用本机桥，单会话串行派单，按任务唯一指令的回显关联回复，仅保存对应完成回合的文本。Gemini 无 key 时在本机生成带 mock 标记的回执；真实分支以 HTTPS 向 Google 请求。远端协同通道（`alice`）读取任务快照并用 JSON 文件回写。各执行者共用结算路径，run_id 作为唯一扣账键。Hub 意外退出后，下次启动会把未结算的外部运行标记中断并记录用量未知，保留工作目录供核对。人工提交的远端协同任务可跨重启等待提交。

## HTTP 接口

所有请求携带 `Authorization: Bearer <配对令牌>`。POST 使用 JSON 对象。成功返回 JSON；400 表示字段无效，401 为鉴权失败，404 为对象或接口不存在，409 为状态、额度或路径冲突，413 为请求超限。错误对象格式为 `{"error":"原因"}`。

| 方法及路径 | 参数与结果 |
| --- | --- |
| GET /health | 时间、五项组件探活、四个 agent 的忙闲 |
| POST /wake | 立即轮询文件、恢复可用的尾网监听、返回新探活 |
| GET /quotas | 所有账户及 remaining、blocked、alert、到期和重置时间 |
| GET /tasks | 按创建时间倒序返回任务列表 |
| POST /tasks | title、lead、acceptance_criteria 必填；description、assignee 可选 |
| GET /tasks/{id} | 含 parent_id、状态、验收意见、累计 tokens、日志引用、产物清单 |
| POST /tasks/{id}/assign | assignee，待拆解或已分派时设置执行者 |
| POST /tasks/{id}/split | children 数组，每项含 title、acceptance_criteria，可补 lead、assignee、description |
| POST /tasks/{id}/dispatch | 启动已分派任务；自动执行者后台运行，远端协同通道可人工提交 |
| POST /tasks/{id}/submit | 提交当前人工执行的远端协同任务进入待验收 |
| POST /tasks/{id}/review | decision 为 approve 或 reject，打回必须传非空 note |
| GET /tasks/{id}/events | 按事件 id 升序返回时间、操作者、动作与说明 |
| GET /tasks/{id}/output | progress 和 log 各返回末尾至多 64 KiB |
| GET /tasks/{id}/artifact?name=… | 已登记普通文件的 UTF-8 文本预览，上限 64 KiB，二进制返回标识 |

WS /events 使用相同鉴权，提交事务后推送 task_id、id、ts、actor、event、detail。运行中日志更新额外发送 task_id、ts 和「进度更新」。手机收到通知后重新读取账本；断线重连和前台每 5 秒刷新会补上漏掉的状态。事件表是时间线的持久化来源。

## 计量和额度

- Codex 使用 CLI 输出的 tokens used，任务和账户在同一事务累计。没有计量行时保留用量未知记录。
- Gemini 真实账户使用 Google 响应计量；无 key 时独立账户 gemini-mock 使用请求与回执 UTF-8 字节总数除以 4 向上取整，作为确定性的合成 tokens。
- DSH 本机桥以已接收的调用次数计量。远端协同手动执行任务并提交记一次协作提交；文件回执另有按 operation_id 去重的动作表。
- 账户达到过期时间，或可计算的剩余量严格低于 stop_line 时拒绝启动。相等可启动；余额在止派线的 110% 以内、或到期在 24 小时内时显示预警。拒绝原因在任务时间线可见。
- APP 优先显示服务端的预警，Mac 与手机间传输 UTC 时间，界面按手机本地时区显示。两个种子时间按北京时间录入。
