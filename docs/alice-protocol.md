# 远端信箱账本文件协议 v1

Hub 每 5 秒在 hub/alice-inbox/ 发布负责人或执行者为远端协同通道（`alice`）的任务快照，文件名为任务 ID 加 .json。该通道可为自己负责的任务拆分、验收或打回。由管理员审核的其他负责人任务可在 Web 或手机上操作。

## 收件快照

以下 ID、时间和任务内容为合成样例。children 是直接子任务清单，每个子任务使用同样的任务字段。event_id 是该任务最新事件编号，回写前应使用最后一次读到的值。

```json
{
  "protocol": 1,
  "event_id": 101,
  "task": {
    "id": "11111111-1111-4111-8111-111111111111",
    "parent_id": null,
    "title": "生成合成问候",
    "description": "给指挥台写一句问候。",
    "created_by": "admin",
    "lead": "alice",
    "assignee": null,
    "status": "待拆解",
    "acceptance_criteria": "有一份可读的中文回执。",
    "artifacts": [],
    "log_ref": null,
    "tokens_used": 0,
    "quota_account_id": null,
    "created_at": "2026-11-20T12:00:00.000Z",
    "updated_at": "2026-11-20T12:00:00.000Z",
    "review_note": "",
    "reject_count": 0,
    "run_id": null
  },
  "children": []
}
```

## 回写

在 hub/alice-outbox/ 内先写临时文件，关闭后通过 rename 原子发布为 `<task_id>.json`。每个任务的一个动作收到回执后再投下一个。文件为 UTF-8 JSON，最大 256 KiB。每项新动作用新的 UUID 作为 operation_id。expected_event_id、task_id 均来自目标任务快照。

**拆分。** 可在待拆解或尚无子项的已分派任务上使用。子项 lead 缺省继承父项，assignee 可留空。指定执行者的子项在事务提交后进入持久派发队列，Hub 自动检查额度并启动；未指定执行者的子项等待分派。

```json
{
  "protocol": 1,
  "task_id": "11111111-1111-4111-8111-111111111111",
  "operation_id": "22222222-2222-4222-8222-222222222222",
  "expected_event_id": 101,
  "action": "split",
  "children": [
    {
      "title": "生成一份模拟回执",
      "description": "使用本机无 key 的 Gemini 模拟执行。",
      "lead": "alice",
      "assignee": "gemini",
      "acceptance_criteria": "REPLY.md 含模拟回执标记。"
    }
  ]
}
```

**通过。** 对处于待验收的目标提交 approve。子项需用子项自己的 ID 和 event_id；全部直接子项通过后，Hub 自动为父项生成待验收快照，再提交父项意见。

```json
{
  "protocol": 1,
  "task_id": "11111111-1111-4111-8111-111111111111",
  "operation_id": "33333333-3333-4333-8333-333333333333",
  "expected_event_id": 118,
  "action": "approve",
  "note": "已核对全部子任务产物，符合父任务验收标准。"
}
```

**打回。** note 必填。Hub 增加 reject_count，记录意见，并将任务分回执行者。可以在手机上再次开始执行；已打回的父任务可用新的 split 动作追加整改子项，保留原有子项历史。

```json
{
  "protocol": 1,
  "task_id": "44444444-4444-4444-8444-444444444444",
  "operation_id": "55555555-5555-4555-8555-555555555555",
  "expected_event_id": 121,
  "action": "reject",
  "note": "回执缺少验收标准要求的中文问候，请补充。"
}
```

## 处理结果

读取 `hub/alice-outbox/receipts/<task_id>.<operation_id>.json`。applied 表示已提交；相同 operation_id 与相同文件字节重投返回 duplicate，保持第一次的账本效果。相同 ID 改动内容、目标负责人不匹配、状态不符或快照版本过期时，返回 refused 和 reason。需要修改时，读取最新收件，用新 operation_id 提交。无法解析 operation_id 时，回执文件名使用 Hub 分配的接收编号。

```json
{
  "task_id": "11111111-1111-4111-8111-111111111111",
  "operation_id": "22222222-2222-4222-8222-222222222222",
  "ts": "2026-11-20T12:00:05.000Z",
  "status": "applied"
}
```

Hub 先认领文件，再把账本更新和操作去重标记写进同一 SQLite 事务，最后发布回执。服务重启后会继续处理已认领文件并从账本重建收件快照。可执行 `hub/scripts/node22 --test hub/test/m5.test.mjs` 在隔离目录复现协议全流程。
