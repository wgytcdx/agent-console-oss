package local.agentconsole

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

data class SweepItem(
    val taskId: String,
    val title: String,
    val assignee: String,
    val route: String,
    val repository: String?,
    val state: String,
    val autoEligible: Boolean
)

data class SweepSuggestion(
    val suggestionId: String,
    val title: String,
    val reason: String,
    val project: String?,
    val repository: String?,
    val assignee: String,
    val route: String,
    val state: String,
    val taskId: String?
)

data class SweepQuotaHint(val kind: String, val title: String, val detail: String, val provider: String?, val expiresAt: String?)

data class SweepSnapshot(
    val id: String?,
    val createdAt: String?,
    val items: List<SweepItem>,
    val suggestions: List<SweepSuggestion>,
    val quotaHints: List<SweepQuotaHint>,
    val autoEnabled: Boolean,
    val autoTripped: Boolean
)

data class RsiProposal(val key: String, val title: String, val severity: String, val category: String, val evidence: String, val existingTaskId: String?)

data class RsiSummary(
    val healthScore: Int?,
    val failures: Int,
    val completed: Int,
    val totalCreated: Int,
    val firstPassPct: Double?,
    val avgRework: Double?,
    val proposals: List<RsiProposal>
)

private fun JSONObject.routeLabel(): String {
    val r = optJSONObject("route") ?: return ""
    val provider = r.nullableString("provider")
    val model = r.nullableString("model")
    return listOfNotNull(provider, model).joinToString("/")
}

private fun JSONObject.optNumber(field: String): Double? =
    if (!has(field) || isNull(field)) null else optDouble(field).takeIf { !it.isNaN() }

internal fun parseSweep(root: JSONObject): SweepSnapshot {
    val s = root.optJSONObject("sweep")
    val auto = root.optJSONObject("auto")
    val items = s?.optJSONArray("items")?.objects().orEmpty().mapNotNull { o ->
        val id = o.nullableString("task_id") ?: return@mapNotNull null
        SweepItem(id, o.optString("title", "未命名任务"), o.nullableString("assignee").orEmpty(), o.routeLabel(),
            o.nullableString("repository"), o.optString("state", "pending"), o.optBoolean("auto_eligible"))
    }
    val suggestions = s?.optJSONArray("suggestions")?.objects().orEmpty().mapNotNull { o ->
        val id = o.nullableString("suggestion_id") ?: return@mapNotNull null
        SweepSuggestion(id, o.optString("title", "未命名建议"), o.optString("reason"), o.nullableString("project"),
            o.nullableString("repository"), o.nullableString("assignee").orEmpty(), o.routeLabel(), o.optString("state", "pending"),
            o.nullableString("task_id"))
    }
    val hints = s?.optJSONArray("quota_hints")?.objects().orEmpty().map { o ->
        SweepQuotaHint(o.optString("kind"), o.optString("title"), o.optString("detail"),
            o.nullableString("provider"), o.nullableString("expires_at_utc"))
    }
    return SweepSnapshot(s?.nullableString("id"), s?.nullableString("created_at"), items, suggestions, hints,
        auto?.optBoolean("enabled") == true, auto?.optBoolean("tripped") == true)
}

internal fun parseRsi(o: JSONObject): RsiSummary {
    val tp = o.optJSONObject("throughput")
    val proposals = o.optJSONArray("proposals")?.objects().orEmpty().map { p ->
        RsiProposal(p.optString("proposal_key"), p.optString("title"), p.optString("severity"), p.optString("category"),
            p.optString("evidence"), p.nullableString("existing_task_id"))
    }
    return RsiSummary(
        healthScore = o.optNumber("health_score")?.toInt(),
        failures = o.optJSONObject("failures")?.optInt("total") ?: 0,
        completed = tp?.optInt("completed_count") ?: 0,
        totalCreated = tp?.optInt("total_created") ?: 0,
        firstPassPct = tp?.optNumber("first_pass_pct"),
        avgRework = tp?.optNumber("avg_rework_rounds"),
        proposals = proposals
    )
}

internal fun sweepStateLabel(state: String): Pair<String, Tone> = when (state) {
    "pending" -> "待确认" to Tone.ACT
    "dispatched" -> "已启动" to Tone.RUN
    "auto_dispatched" -> "已自动启动" to Tone.RUN
    "stale" -> "已失效" to Tone.NEU
    "ignored" -> "不再建议" to Tone.NEU
    else -> state to Tone.NEU
}

/** 待我处理行动条中单个胶囊的点击目标。 */
enum class ActionTarget { GATE, REVIEW, ERR, SWEEP, EXPIRING, NODES }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ActionBar(counts: ActionCounts, onClick: (ActionTarget) -> Unit) {
    val p = tk.p
    Panel(accent = if (counts.total > 0) p.act else null) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("待我处理", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = p.text, modifier = Modifier.weight(1f))
            if (counts.total > 0) StatusTag("${counts.total} 项", Tone.ACT, solid = true)
        }
        if (counts.total == 0) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("✓", color = p.ok, fontSize = 13.5.sp)
                Text("当前没有需要你处理的事项", color = p.muted, fontSize = 13.5.sp)
            }
        } else {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val chips = listOf(
                    Triple("门禁", counts.gate, ActionTarget.GATE) to Tone.ACT,
                    Triple("待验收", counts.review, ActionTarget.REVIEW) to Tone.ACT,
                    Triple("异常", counts.err, ActionTarget.ERR) to Tone.ERR,
                    Triple("巡检", counts.sweepPending, ActionTarget.SWEEP) to Tone.INFO,
                    Triple("48h 临期", counts.expiring, ActionTarget.EXPIRING) to Tone.WARN,
                    Triple("节点离线", counts.nodesOffline, ActionTarget.NODES) to Tone.ERR
                )
                for ((spec, tone) in chips) {
                    val (label, n, target) = spec
                    if (n > 0) ActionChip(label, n, tk.tone(tone)) { onClick(target) }
                }
            }
        }
    }
}

@Composable
private fun ActionChip(label: String, count: Int, color: Color, onClick: () -> Unit) {
    val t = tk
    val shape = t.tagShape
    // 安静版：行动胶囊 = 约 11% 语义淡底 + 正文色标签 + 语义色计数，无描边、不实心填充。
    Row(
        Modifier.clip(shape)
            .background(color.copy(alpha = .11f))
            .clickable(onClick = onClick)
            .heightIn(min = 32.dp)
            .padding(horizontal = 10.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        Text(label, color = t.p.text, fontSize = 12.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false)
        Text(count.toString(), color = color, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, style = NumStyle, maxLines = 1, softWrap = false)
        Text("›", color = t.p.muted, fontSize = 12.5.sp)
    }
}

/** 巡检确认动作：开始执行 / 不再建议。 */
private data class SweepConfirm(val execute: Boolean, val title: String, val body: JSONObject)

@Composable
internal fun SweepPage(
    sweep: SweepSnapshot?,
    sweepLoaded: Boolean,
    rsi: RsiSummary?,
    rsiError: Boolean,
    enabled: Boolean,
    onExecute: (title: String, body: JSONObject) -> Unit,
    onIgnore: (title: String, body: JSONObject) -> Unit,
    openTask: (String) -> Unit
) {
    val p = tk.p
    var confirm by remember { mutableStateOf<SweepConfirm?>(null) }
    confirm?.let { c ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            containerColor = p.surface2,
            titleContentColor = p.text,
            textContentColor = p.muted,
            title = { Text(if (c.execute) "确认开始执行" else "确认不再建议") },
            text = {
                Text(if (c.execute) "将按推荐线路立即创建并派发「${c.title}」，确认开始执行？"
                else "「${c.title}」将不再出现在巡检建议中，确认忽略？")
            },
            confirmButton = {
                AppButton(if (c.execute) "开始执行" else "不再建议", {
                    confirm = null
                    if (c.execute) onExecute(c.title, c.body) else onIgnore(c.title, c.body)
                }, kind = if (c.execute) BtnKind.PRIMARY else BtnKind.DANGER, small = true)
            },
            dismissButton = { AppButton("取消", { confirm = null }, kind = BtnKind.GHOST, small = true) }
        )
    }

    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text("智能巡检", style = MaterialTheme.typography.headlineSmall, color = p.text)
            Muted(sweep?.createdAt?.let { "巡检时间 ${localTime(it)} · 下拉刷新" } ?: "下拉刷新巡检结果")
        }
        if (sweep != null) {
            if (sweep.autoTripped) StatusTag("自动派发已熔断", Tone.ERR)
            else if (sweep.autoEnabled) StatusTag("自动派发开启", Tone.OK)
        }
    }

    // b) 待确认建议：可执行项优先
    val runId = sweep?.id
    val pendingItems = sweep?.items.orEmpty().filter { it.state == "pending" }
    val pendingSugs = sweep?.suggestions.orEmpty().filter { it.state == "pending" }
    val doneItems = sweep?.items.orEmpty().filter { it.state != "pending" && it.state != "stale" }
    val doneSugs = sweep?.suggestions.orEmpty().filter { it.state != "pending" }
    val pendingCount = pendingItems.size + pendingSugs.size
    Panel(accent = if (pendingCount > 0) p.act else null) {
        Heading("待确认建议 · $pendingCount 项")
        when {
            sweep == null && !sweepLoaded -> Muted("正在读取巡检结果…")
            sweep == null -> Muted("暂未获取到巡检结果，下拉重试。")
            pendingCount == 0 && doneItems.isEmpty() && doneSugs.isEmpty() -> Muted("本轮巡检没有需要确认的建议。")
            pendingCount == 0 -> Muted("待确认建议已全部处理。")
        }
        for (item in pendingItems) {
            SweepCard(
                title = item.title,
                reason = if (item.autoEligible) "符合自动派发条件" else null,
                assignee = item.assignee,
                route = item.route,
                project = item.repository?.substringAfterLast('/'),
                state = item.state,
                taskId = null,
                enabled = enabled && runId != null,
                onExecute = {
                    confirm = SweepConfirm(true, item.title, json("sweep_run_id" to runId.orEmpty(), "task_id" to item.taskId))
                },
                onIgnore = { confirm = SweepConfirm(false, item.title, json("task_id" to item.taskId, "title" to item.title)) },
                openTask = openTask
            )
        }
        for (s in pendingSugs) {
            SweepCard(
                title = s.title,
                reason = s.reason.takeIf { it.isNotBlank() },
                assignee = s.assignee,
                route = s.route,
                project = s.project ?: s.repository?.substringAfterLast('/'),
                state = s.state,
                taskId = s.taskId,
                enabled = enabled && runId != null,
                onExecute = {
                    confirm = SweepConfirm(true, s.title, json("sweep_run_id" to runId.orEmpty(), "suggestion_id" to s.suggestionId))
                },
                onIgnore = {
                    val body = json("suggestion_id" to s.suggestionId, "title" to s.title)
                    s.repository?.let { body.put("repository", it) }
                    confirm = SweepConfirm(false, s.title, body)
                },
                openTask = openTask
            )
        }
        for (item in doneItems) SweepCard(item.title, null, item.assignee, item.route, item.repository?.substringAfterLast('/'),
            item.state, item.taskId, enabled, {}, {}, openTask)
        for (s in doneSugs) SweepCard(s.title, null, s.assignee, s.route, s.project ?: s.repository?.substringAfterLast('/'),
            s.state, s.taskId, enabled, {}, {}, openTask)
    }

    // c) 临期额度提醒（只读）
    val hints = sweep?.quotaHints.orEmpty()
    if (hints.isNotEmpty()) Panel(accent = p.warn) {
        Heading("临期额度提醒 · ${hints.size} 条")
        for (h in hints) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag(if (h.kind == "expiring_batch") "临期" else "额度", if (h.kind == "expiring_batch") Tone.WARN else Tone.INFO)
                    Text(h.title.ifBlank { h.provider ?: "额度提醒" }, Modifier.weight(1f), color = p.text, fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                val tail = listOfNotNull(h.detail.takeIf { it.isNotBlank() }, h.expiresAt?.let { "到期 ${localTime(it)}" })
                if (tail.isNotEmpty()) Muted(tail.joinToString(" · "), maxLines = 3)
            }
        }
    }

    // d) 系统健康（RSI）
    Panel {
        Heading("系统健康 · 近 7 天")
        if (rsi == null) {
            Muted(if (rsiError) "自检数据暂不可用，稍后自动重试。" else "正在读取自检数据…")
        } else {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                Column {
                    Text(rsi.healthScore?.toString() ?: "—", color = tk.tone(healthScoreTone(rsi.healthScore)),
                        fontSize = 40.sp, lineHeight = 44.sp, fontWeight = FontWeight.Bold, style = MonoStyle)
                    Muted("健康分")
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    HealthLine("失败次数", rsi.failures.toString())
                    HealthLine("一次通过率", rsi.firstPassPct?.let { "${java.math.BigDecimal.valueOf(it).stripTrailingZeros().toPlainString()}%" } ?: "—")
                    HealthLine("主单完单", "${rsi.completed} / ${rsi.totalCreated}")
                }
            }
            val (top, rest) = topBySeverity(rsi.proposals) { it.severity }
            if (top.isNotEmpty()) {
                HorizontalDivider(color = p.border.copy(alpha = .65f), thickness = 1.dp)
                Text("自演进提议", color = p.text, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                for (pr in top) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            StatusTag(when (pr.severity) { "critical", "high" -> "高"; "medium" -> "中"; else -> "低" },
                                when (pr.severity) { "critical", "high" -> Tone.ERR; "medium" -> Tone.WARN; else -> Tone.NEU })
                            Text(pr.title, Modifier.weight(1f), color = p.text, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        Muted(listOf(pr.category, pr.evidence).filter { it.isNotBlank() }.joinToString(" · "), maxLines = 1)
                        pr.existingTaskId?.let { tid ->
                            Text("已建任务 ›", color = p.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium, modifier = Modifier.clickable { openTask(tid) })
                        }
                    }
                }
                if (rest > 0) Muted("其余 $rest 条请在 Web 端查看")
            }
        }
    }
}

@Composable
private fun HealthLine(name: String, value: String) {
    Row(Modifier.fillMaxWidth()) { Muted(name, Modifier.weight(1f)); Num(value, color = tk.p.text) }
}

@Composable
private fun SweepCard(
    title: String,
    reason: String?,
    assignee: String,
    route: String,
    project: String?,
    state: String,
    taskId: String?,
    enabled: Boolean,
    onExecute: () -> Unit,
    onIgnore: () -> Unit,
    openTask: (String) -> Unit
) {
    val p = tk.p
    Column(
        Modifier.fillMaxWidth().clip(tk.shapeSm).background(p.surface2).padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            val (label, tone) = sweepStateLabel(state)
            StatusTag(label, tone, solid = state == "pending")
            Text(title, Modifier.weight(1f), color = p.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        reason?.let { Muted(it, maxLines = 2) }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (assignee.isNotBlank()) AgentAvatar(assignee, size = 18.dp)
            Muted(
                listOfNotNull(
                    assignee.takeIf { it.isNotBlank() }?.let(::agentLabel),
                    route.takeIf { it.isNotBlank() },
                    project?.takeIf { it.isNotBlank() }
                ).joinToString(" · ").ifBlank { "待分派" },
                Modifier.weight(1f),
                maxLines = 1
            )
        }
        if (state == "pending") {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AppButton("开始执行", onExecute, enabled = enabled, small = true)
                AppButton("不再建议", onIgnore, kind = BtnKind.OUTLINE, enabled = enabled, small = true)
            }
        } else if (taskId != null) {
            AppButton("查看任务 ›", { openTask(taskId) }, kind = BtnKind.GHOST, small = true)
        }
    }
}
