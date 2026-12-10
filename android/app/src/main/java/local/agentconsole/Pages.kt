package local.agentconsole

import android.content.Intent
import android.widget.Toast
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import org.json.JSONObject

private val agents = linkedMapOf(
    "alice" to "远端协同",
    "whale" to "DSH",
    "dot" to "本机 Codex",
    "codex" to "Codex",
    "gemini" to "Gemini",
    "claude" to "Claude(Anti)",
    "grok" to "Grok",
    "cloudbase-image" to "CloudBase 混元"
)
private val clock = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss").withZone(EAST8_ZONE)
private val cardClock = DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(EAST8_ZONE)
private val heartbeatClock = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(EAST8_ZONE)
fun localTime(value: String): String = runCatching { clock.format(Instant.parse(value)) }.getOrDefault(value)
private fun shortTime(value: String): String = localTime(value)
private fun compactCardTime(value: String): String = runCatching { cardClock.format(Instant.parse(value)) }.getOrDefault(localTime(value))

internal fun compactHeartbeatTime(value: String?): String {
    val v = value?.trim().orEmpty()
    if (v.isEmpty()) return "尚无心跳"
    val formatted = runCatching { heartbeatClock.format(Instant.parse(v)) }.getOrNull()
    return if (formatted != null) "心跳 $formatted" else "心跳 ${localTime(v)}"
}

internal fun childToggleBadgeText(total: Int, doneCount: Int, expanded: Boolean): String {
    val arrow = if (expanded) "▾" else "▸"
    return if (doneCount in 1..total) "$arrow 子任务 $doneCount/$total" else "$arrow 子任务 ($total)"
}

internal fun abbreviateDisplayPath(raw: String?, isWorktree: Boolean = false): String {
    val p = raw?.trim().orEmpty()
    if (p.isEmpty()) return ""
    if (isWorktree) {
        val m = Regex("""workspaces/([a-f0-9]{8})[a-f0-9-]*/(.+)$""", RegexOption.IGNORE_CASE).find(p)
        if (m != null) return "workspaces/${m.groupValues[1]}…/${m.groupValues[2]}"
    }
    return p.replace(Regex("""^/Users/[^/]+"""), "~")
}

internal fun JSONObject.displayExecutionModel(includeDefaultPending: Boolean = false): String? {
    val source = nullableString("model_source")
    if (!includeDefaultPending && source == "default" && optString("status") in setOf("待拆解", "已分派")) {
        return null
    }
    val raw = nullableString("execution_model")
        ?: nullableString("manual_model")
        ?: optJSONObject("spec")?.nullableString("target_model")
        ?: return null
    val ag = optString("assignee")
    if (ag in setOf("whale", "dsh") || raw.startsWith("auto/") || raw.startsWith("group/")) return raw
    return if (raw.contains('/')) raw.substringAfter('/') else raw
}

internal fun formatAndroidReleaseError(raw: String): String {
    val text = raw.trim()
    if (text.isEmpty()) return ""
    val isTap = Regex("""(?:#|ℹ)\s*tests\s+\d+|not ok\s+\d+""").containsMatchIn(text)
    if (!isTap) return text
    val total = Regex("""(?:#|ℹ)\s*tests\s+(\d+)""").find(text)?.groupValues?.get(1)
    val pass = Regex("""(?:#|ℹ)\s*pass\s+(\d+)""").find(text)?.groupValues?.get(1)
    val fail = Regex("""(?:#|ℹ)\s*fail\s+(\d+)""").find(text)?.groupValues?.get(1)
    val notOk = Regex("""^not ok\s+(\d+)\s*-\s*(.+)$""", RegexOption.MULTILINE).findAll(text)
        .map { "• 失败用例 #${it.groupValues[1]}：${it.groupValues[2].trim()}" }
        .toList()
    return buildString {
        append("落仓前单测门禁未通过")
        if (total != null || fail != null) append("（共 ${total ?: "?"} 项 · 通过 ${pass ?: "0"} · 失败 ${fail ?: "1"}）")
        if (notOk.isNotEmpty()) {
            append("\n")
            append(notOk.take(4).joinToString("\n"))
        } else if (Regex("""ok\s+\d+\s*-""").containsMatchIn(text)) {
            append("\n旧日志仅保留了末尾通过用例输出，可点击下方按钮重跑合入校验。")
        }
    }
}

@Composable
private fun DetailMetricCell(label: String, value: String, modifier: Modifier = Modifier) {
    val p = tk.p
    Column(
        modifier = modifier
            .clip(tk.shapeSm)
            .background(p.surface2)
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
        Text(label, color = p.muted, fontSize = 11.sp, lineHeight = 14.sp, maxLines = 1, softWrap = false)
        Text(
            value,
            color = p.text,
            fontSize = 12.5.sp,
            lineHeight = 16.5.sp,
            fontWeight = FontWeight.Medium,
            style = NumStyle,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis
        )
    }
}

private val reviewNotePresets = listOf(
    "✓ 产物与代码核验通过，符合预期" to "产物与代码核验通过，符合预期",
    "✓ 审查建议属非阻断项，准予放行通过" to "审查建议已评估为非阻断项，准予放行通过",
    "✗ 核心需求未完整覆盖，请补齐后重交" to "核心需求未完整覆盖，请按任务说明补齐后重新提交",
    "✗ 存在运行报错或测试回归，请修复重交" to "存在运行报错或测试回归风险，请修复并验证后重新提交",
    "✗ 回执输出不完整或格式异常，请重新生成" to "回执输出不完整或格式异常，请重新执行并输出完整结果"
)

internal fun JSONObject.taskStatus(): StatusSpec = taskSpec(getString("status"), nullableString("run_state"),
    nullableString("assignee"), !isNull("run_id"), nullableString("collaboration_state"), has("interrupted"))

@Composable
private fun AgentChoice(
    name: String,
    value: String,
    optional: Boolean = false,
    hasGrok: Boolean,
    aliceOnly: Boolean = false,
    hideCodex: Boolean = false,
    hideCloudbaseImage: Boolean = false,
    change: (String) -> Unit
) {
    var open by remember { mutableStateOf(false) }
    val p = tk.p
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(name, color = p.muted, fontSize = 13.sp, modifier = Modifier.width(52.dp))
        Box {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (value.isNotEmpty()) AgentAvatar(value)
                FilterPill(if (aliceOnly) "远端协同 (仅限浏览器)  ▾" else "${agentLabel(value)}  ▾", false, { open = true })
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = p.surface2, shape = tk.shapeSm) {
                if (optional && !aliceOnly) DropdownMenuItem(text = { Text("待分派", color = p.muted) }, onClick = { change(""); open = false })
                for ((id, label) in agents) {
                    if (aliceOnly && id != "alice") continue
                    if (id == "grok" && !hasGrok) continue
                    if (hideCodex && (id == "codex" || id == "dot")) continue
                    if (hideCloudbaseImage && id == "cloudbase-image") continue
                    DropdownMenuItem(text = { Text(label, color = p.text, fontWeight = if (id == value) FontWeight.SemiBold else FontWeight.Normal) },
                        leadingIcon = { AgentAvatar(id) }, onClick = { change(id); open = false })
                }
            }
        }
    }
}

internal val taskFilters = listOf("全部", "需处理", "门禁", "待验收", "异常", "进行中")
private fun JSONObject.matches(filter: String): Boolean {
    val spec = taskStatus()
    return when (filter) {
        "进行中" -> spec.label != "阻塞待裁决" && getString("status") in listOf("已分派", "执行中")
        "待验收" -> spec.label != "阻塞待裁决" && matchesActionFilter(taskFacts(), filter)
        "需处理", "门禁", "异常" -> matchesActionFilter(taskFacts(), filter)
        else -> true
    }
}

/** 分级所需字段：status、waiting_on、ops_badge{tone,text}、spec.release.state。 */
internal fun JSONObject.taskFacts(): TaskFacts {
    val badge = optJSONObject("ops_badge")
    return TaskFacts(
        status = optString("status"),
        waitingOn = nullableString("waiting_on"),
        badgeTone = badge?.nullableString("tone"),
        badgeText = badge?.nullableString("text"),
        releaseState = optJSONObject("spec")?.optJSONObject("release")?.nullableString("state"),
        managed = optBoolean("managed_job")
    )
}

internal fun JSONObject.tier(): TaskTier = taskTier(taskFacts())

/** 卡片状态标签：文字仍是具体状态词（待门禁确认 / 待验收…），颜色按 5 级 tier。 */
private fun JSONObject.waitingBadge(): StatusSpec =
    tierSpec(nullableString("waiting_on")?.let(::waitingSpec) ?: taskStatus(), taskFacts())

private fun JSONObject.durationLabel(): String =
    formatDurationSeconds(if (isNull("duration_seconds")) null else optLong("duration_seconds", -1).takeIf { it >= 0 })

private fun JSONObject.tokensLabel(): String = when {
    optString("assignee") == "grok" -> "用量未知"
    has("tokens_known") && !isNull("tokens_known") -> "${optLong("tokens_known")} tok"
    !has("tokens_known") && optInt("tokens_used") > 0 -> "${optInt("tokens_used")} tok"
    else -> "用量未知"
}

@Composable
fun TaskList(
    tasks: List<JSONObject>,
    enabled: Boolean,
    create: () -> Unit,
    select: (String) -> Unit,
    hasDraft: Boolean = false,
    modifier: Modifier = Modifier,
    filter: String = "全部",
    onFilterChange: (String) -> Unit = {},
    actionBar: (@Composable () -> Unit)? = null
) {
    val p = tk.p
    var expandedParents by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val userTasks = remember(tasks) { tasks.filter { !it.optBoolean("managed_job") } }
    val running = remember(userTasks) { userTasks.count { it.optString("status") == "执行中" } }
    val shown = remember(userTasks, filter) { userTasks.filter { it.matches(filter) } }
    val shownIds = remember(shown) { shown.map { it.optString("id") }.toSet() }
    val byParent = remember(shown, shownIds) {
        val map = LinkedHashMap<String, MutableList<JSONObject>>()
        for (item in shown) {
            val pid = item.nullableString("parent_id")
            if (pid != null && pid in shownIds) {
                map.getOrPut(pid) { mutableListOf() }.add(item)
            }
        }
        map
    }
    val roots = remember(shown, shownIds) {
        shown.filter { item ->
            val pid = item.nullableString("parent_id")
            pid == null || pid !in shownIds
        }
    }

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        if (actionBar != null) item(key = "task-action-bar") { actionBar() }
        item(key = "task-header") {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("任务账本", style = MaterialTheme.typography.titleMedium, color = p.text)
                    Muted("共 ${userTasks.size} 项 · $running 项执行中")
                }
                AppButton(if (hasDraft) "＋ 创建 (草稿)" else "＋ 创建", create, enabled = enabled, small = true)
            }
        }
        item(key = "task-filters") {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (f in taskFilters) FilterPill(f, filter == f, { onFilterChange(if (filter == f && f != "全部") "全部" else f) })
            }
        }
        if (roots.isEmpty()) {
            item(key = "task-empty") {
                Panel { Muted(if (userTasks.isEmpty()) "暂无任务，点击「创建」开始" else "没有符合条件的任务") }
            }
        } else {
            items(roots, key = { it.optString("id") }) { t ->
                val tid = t.getString("id")
                val kids = byParent[tid].orEmpty()
                val hasKids = kids.isNotEmpty()
                val isExpanded = hasKids && tid in expandedParents
                val toggleExpand = {
                    expandedParents = if (tid in expandedParents) expandedParents - tid else expandedParents + tid
                }

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Panel(onClick = { if (hasKids) toggleExpand() else select(tid) }) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(
                                Modifier.weight(1f),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                StatusTag(t.waitingBadge())
                                when {
                                    t.optString("execution_node") == "win" -> StatusTag("Win", Tone.INFO)
                                    t.optJSONObject("collab_pipeline")?.optBoolean("blind") == true -> StatusTag("双盲", Tone.INFO)
                                    !t.isNull("parent_id") -> StatusTag("子任务", Tone.NEU)
                                    else -> StatusTag("Mac", Tone.NEU)
                                }
                            }
                            if (hasKids) {
                                val doneKids = kids.count { it.optString("status") in setOf("已通过", "待验收") }
                                Num(t.durationLabel(), size = 11.sp)
                                Box(
                                    Modifier.clip(tk.tagShape)
                                        .background(tk.selectedBg)
                                        .clickable(onClick = toggleExpand)
                                        .padding(horizontal = 9.dp, vertical = 3.dp)
                                ) {
                                    Text(
                                        childToggleBadgeText(kids.size, doneKids, isExpanded),
                                        color = p.text,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        style = NumStyle,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            } else {
                                Num("${t.durationLabel()} · ${compactCardTime(t.getString("updated_at"))}", size = 11.5.sp)
                            }
                        }
                        Heading(t.getString("title"))
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            AgentAvatar(t.optString("assignee"))
                            val approxSuffix = if (t.nullableString("attribution_mode") == "approx") " · 近似" else ""
                            val cardMdl = t.displayExecutionModel(includeDefaultPending = false)?.let { " · $it" } ?: ""
                            Muted(
                                "${agentLabel(t.optString("assignee"))}$cardMdl · ${t.tokensLabel()}$approxSuffix" +
                                    (t.nullableString("repository")?.let { " · " + it.substringAfterLast('/') } ?: ""),
                                Modifier.weight(1f),
                                maxLines = 1
                            )
                            if (hasKids) {
                                Box(
                                    Modifier.clip(tk.tagShape)
                                        .background(p.surface2)
                                        .clickable { select(tid) }
                                        .padding(horizontal = 9.dp, vertical = 3.dp)
                                ) {
                                    Text("详情 ›", color = p.text, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false)
                                }
                            }
                        }
                        val waiting = t.nullableString("waiting_on")
                        val blocker = t.nullableString("blocker_detail")
                        if (blocker != null && waiting in listOf("排队中", "待节点就绪", "待门禁确认", "待父任务", "待对账", "阻塞待裁决", "执行中断", "已暂停", "待额度窗口", "待审查")) {
                            val compactBlocker = remember(blocker, waiting) { summarizeCardBlocker(blocker, waiting) }
                            val isErrBlocker = waiting in listOf("执行中断", "阻塞待裁决")
                            val isWarnBlocker = waiting in listOf("待门禁确认", "待节点就绪", "待审查", "待对账", "已暂停", "待额度窗口")
                            val barColor = when {
                                isErrBlocker -> p.err
                                isWarnBlocker -> p.warn
                                else -> p.neu
                            }
                            Box(
                                Modifier.fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(p.surface2)
                                    .drawBehind { drawRect(barColor, size = Size(3.dp.toPx(), size.height)) }
                                    .padding(start = 10.dp, end = 8.dp, top = 6.dp, bottom = 6.dp)
                            ) {
                                Text(
                                    compactBlocker,
                                    color = if (isErrBlocker) p.err.copy(alpha = .95f) else p.text.copy(alpha = .88f),
                                    fontSize = 12.sp,
                                    lineHeight = 17.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }

                    if (isExpanded) {
                        Column(
                            Modifier.fillMaxWidth().padding(start = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            for (child in kids.asReversed()) {
                                val cid = child.getString("id")
                                key(cid) {
                                    Panel(accent = p.border, onClick = { select(cid) }) {
                                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            StatusTag(child.waitingBadge())
                                            if (child.nullableString("attribution_mode") == "approx") StatusTag("近似归因", Tone.NEU)
                                            Spacer(Modifier.weight(1f))
                                            Mono("#${cid.take(6)} · ${child.durationLabel()}")
                                        }
                                        Text("↳ ${child.getString("title")}", color = p.text, fontSize = 13.5.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            AgentAvatar(child.optString("assignee"), size = 18.dp)
                                            Muted("${agentLabel(child.optString("assignee"))} · ${child.tokensLabel()}")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun Detail(t: JSONObject, all: List<JSONObject>, events: List<JSONObject>, output: JSONObject,
           enabled: Boolean, hasGrok: Boolean, collaboration: JSONObject?, select: (String) -> Unit,
           preview: suspend (String) -> JSONObject, hub: Hub? = null,
           projects: List<JSONObject> = emptyList(),
           archives: List<JSONObject> = emptyList(), onRefreshDetail: () -> Unit = {},
           onDeriveTask: (sourceTask: JSONObject, artifact: String?, includeConclusion: Boolean) -> Unit = { _, _, _ -> },
           act: (String, JSONObject) -> Unit) {
    val p = tk.p
    val id = t.getString("id")
    val status = t.getString("status")
    val assigned = t.nullableString("assignee").orEmpty()
    val reconciling = status == "执行中" && t.nullableString("run_state") == "reconciling"
    val inlineChildren = t.optJSONArray("children")?.objects().orEmpty()
    val children = remember(t, all, id) {
        if (inlineChildren.isNotEmpty()) inlineChildren else all.filter { it.nullableString("parent_id") == id }
    }
    val photoGroups = remember(t, children) { collectTaskPhotoGroups(t, children) }
    val isImageTask = t.optString("task_type") in listOf("image", "video")
    val isAliceOnlyTask = remember(t) {
        val sp = t.optJSONObject("spec")
        sp != null && (
            sp.optString("target_asset_id") in setOf("alice-flow-browser", "alice-gemini-browser") ||
            sp.optString("execution_mode") == "alice_browser" ||
            sp.optString("target_provider") == "remote-collab" ||
            sp.optString("channel") in setOf("alice-flow", "alice-gemini-web")
        )
    }
    val waitingOn = t.nullableString("waiting_on")
    var showChildList by rememberSaveable(id) { mutableStateOf(false) }
    var assignee by rememberSaveable(id, assigned) { mutableStateOf(assigned.ifEmpty { "whale" }) }
    var note by rememberSaveable(id, status) { mutableStateOf("") }
    var gateNote by rememberSaveable(id, waitingOn) { mutableStateOf("") }
    var pending by remember(id) { mutableStateOf<String?>(null) }
    var confirmCancelOpen by remember(id) { mutableStateOf(false) }
    val run: (String, JSONObject) -> Unit = { action, body -> pending = action; act(action, body) }
    val loading = { action: String -> !enabled && pending == action }
    val releaseTarget = t.optJSONObject("auto_release_target")
    var approvalNote by remember(id) { mutableStateOf<String?>(null) }
    val approve: (String) -> Unit = { text ->
        if (releaseTarget != null) approvalNote = text
        else run("review", json("decision" to "approve", "note" to text))
    }
    if (approvalNote != null && releaseTarget != null) {
        val repo = releaseTarget.optString("repository")
        val branch = releaseTarget.optString("branch")
        AlertDialog(
            onDismissRequest = { approvalNote = null },
            title = { Text("确认验收并发布") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("将合入 $repo 的 $branch 分支、编译打包并推送 origin。")
                    AppButton("仅验收通过、不自动发布", {
                        run("review", json("decision" to "approve", "note" to approvalNote.orEmpty(), "auto_release" to false))
                        approvalNote = null
                    }, kind = BtnKind.OUTLINE, small = true)
                }
            },
            confirmButton = {
                AppButton("验收通过并发布", {
                    run("review", json("decision" to "approve", "note" to approvalNote.orEmpty()))
                    approvalNote = null
                }, small = true)
            },
            dismissButton = { AppButton("取消", { approvalNote = null }, kind = BtnKind.GHOST, small = true) }
        )
    }

    if (confirmCancelOpen) {
        AlertDialog(
            onDismissRequest = { confirmCancelOpen = false },
            containerColor = p.surface2,
            titleContentColor = p.text,
            textContentColor = p.muted,
            title = { Text("确认终止任务") },
            text = { Text("确认立即终止任务「${t.getString("title")}」？系统将立即停止当前进程、吊销临时凭证并结案，不再自动重跑。") },
            confirmButton = {
                AppButton("确认终止", {
                    confirmCancelOpen = false
                    run("cancel", json("note" to "手机端手动终止任务"))
                }, kind = BtnKind.DANGER, small = true)
            },
            dismissButton = {
                AppButton("取消", { confirmCancelOpen = false }, kind = BtnKind.GHOST, small = true)
            }
        )
    }

    Panel {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            val facts = t.taskFacts()
            val statusSpec = tierSpec(t.taskStatus(), facts)
            val wOn = t.nullableString("waiting_on")
            if (status == "待验收" && wOn == "待人工确认") {
                StatusTag("待验收 · 待确认", statusSpec.tone, solid = statusSpec.solid)
            } else {
                StatusTag(statusSpec)
                wOn?.takeIf { it != statusSpec.label }?.let {
                    StatusTag(waitingSpec(it).copy(tone = statusSpec.tone, solid = false))
                }
            }
            val nodeId = t.nullableString("execution_node") ?: "mac"
            StatusTag(executionNodeShort(nodeId), if (nodeId == "win") Tone.INFO else Tone.NEU)
            if (t.optJSONObject("spec")?.optJSONObject("gate_approval")?.optBoolean("approved") == true) {
                StatusTag("外网已放行", Tone.OK)
            }
            Spacer(Modifier.weight(1f))
            Mono("#" + id.take(8), size = 11.5.sp)
        }
        Text(
            t.getString("title"),
            color = p.text,
            fontSize = 17.sp,
            lineHeight = 23.sp,
            fontWeight = FontWeight.SemiBold
        )
        val leadId = t.getString("lead")
        val creatorId = t.optString("created_by", "admin")
        val roleLine = if (assigned.isNotEmpty() && assigned == leadId) {
            "${agentLabel(assigned)} 执行并负责 · ${agentLabel(creatorId)} 创建"
        } else {
            "执行 ${agentLabel(assigned)} · 负责人 ${agentLabel(leadId)}"
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AgentAvatar(assigned.ifEmpty { leadId })
            Muted(roleLine, Modifier.weight(1f), maxLines = 1)
        }
        val pipelineNodes = remember(t, all, children, collaboration, archives.size, id) {
            buildTaskPipelineNodes(
                task = t,
                allTasks = all,
                children = children,
                collaboration = collaboration,
                archivesCount = archives.size,
                focusedTaskId = id
            )
        }
        HorizontalDivider(color = p.border.copy(alpha = .65f), thickness = 1.dp)
        TaskPipelineFlowStrip(nodes = pipelineNodes, onSelectTask = select)
        if (!t.isNull("collab_parent_id")) {
            AppButton("← 返回所属主方案", { select(t.getString("collab_parent_id")) }, kind = BtnKind.OUTLINE, small = true)
        }
        if (!t.isNull("parent_id")) {
            AppButton("← 查看主任务与汇总画廊", { select(t.getString("parent_id")) }, kind = BtnKind.OUTLINE, small = true)
        }
    }

    // Render Photo Gallery + Concise Finalize + Inline Step-2 Review right at the top!
    if (hub != null && photoGroups.isNotEmpty()) {
        MediaGalleryPanel(
            task = t,
            groups = photoGroups,
            archives = archives,
            hub = hub,
            enabled = enabled,
            onSelectTask = select,
            onArchiveCompleted = onRefreshDetail,
            onDeriveFromMedia = { srcTaskId, artifact ->
                val srcObj = if (srcTaskId == id) t
                else children.firstOrNull { it.optString("id") == srcTaskId }
                    ?: all.firstOrNull { it.optString("id") == srcTaskId }
                    ?: JSONObject().put("id", srcTaskId).put("title", t.optString("title")).put("task_type", t.optString("task_type"))
                onDeriveTask(srcObj, artifact, false)
            },
            onReviewDecision = { decision, reviewNote ->
                if (decision == "approve") approve(reviewNote)
                else run("review", json("decision" to decision, "note" to reviewNote))
            }
        )
    }

    Panel {
        val clipboard = LocalClipboardManager.current
        val ctx = LocalContext.current
        t.nullableString("blocker_detail")?.takeIf { it.isNotEmpty() }?.let { bd ->
            val wLabel = t.nullableString("waiting_on") ?: status
            val calloutColor = when (wLabel) {
                "执行中断", "阻塞待裁决" -> p.err
                "待门禁确认", "待节点就绪", "待审查", "待对账", "待人工确认", "已暂停" -> p.warn
                else -> p.neu
            }
            Box(
                Modifier.fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(p.surface2)
                    .drawBehind { drawRect(calloutColor, size = Size(3.dp.toPx(), size.height)) }
                    .padding(start = 11.dp, end = 9.dp, top = 7.dp, bottom = 7.dp)
            ) {
                Text(
                    "$wLabel — $bd",
                    color = if (calloutColor == p.err) p.err.copy(alpha = .95f) else p.text,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        val specObj = t.optJSONObject("spec")
        val typeText = when (t.optString("task_type")) {
            "image" -> "图片生成"
            "video" -> "视频生成"
            else -> "常规研发"
        }
        val plannedCnt = specObj?.takeIf { it.has("count") && !it.isNull("count") }?.optInt("count", 0)?.takeIf { it > 0 }
        val isGenMedia = isGenerativeMediaTaskJson(t) || children.any { !it.optBoolean("managed_job") && isGenerativeMediaTaskJson(it) }
        val selfOutMedia = if (isGenMedia) (0 until (t.optJSONArray("artifacts")?.length() ?: 0)).mapNotNull { idx ->
            val nm = t.optJSONArray("artifacts")?.optString(idx).orEmpty()
            nm.takeIf { (isImageArtifactName(it) || isVideoArtifactName(it)) && !it.startsWith("inputs/") && !it.startsWith(".thumbs/") }
        } else emptyList()
        val kidOutMedia = if (isGenMedia) children.filter { !it.optBoolean("managed_job") }.flatMap { ch ->
            val ca = ch.optJSONArray("artifacts")
            (0 until (ca?.length() ?: 0)).mapNotNull { idx ->
                val nm = ca?.optString(idx).orEmpty()
                nm.takeIf { (isImageArtifactName(it) || isVideoArtifactName(it)) && !it.startsWith("inputs/") && !it.startsWith(".thumbs/") }
            }
        } else emptyList()
        val allOutMedia = selfOutMedia + kidOutMedia
        val actualCnt = allOutMedia.size
        val hasOnlyVideos = allOutMedia.isNotEmpty() && allOutMedia.all { isVideoArtifactName(it) }
        val unitLabel = if (t.optString("task_type") == "video" || hasOnlyVideos) "段" else "张"
        val countMeta = when {
            plannedCnt != null && actualCnt > 0 -> " · $actualCnt/$plannedCnt$unitLabel"
            plannedCnt != null -> " · 计划$plannedCnt$unitLabel"
            actualCnt > 0 -> " · 实出$actualCnt$unitLabel"
            else -> ""
        }
        val execNodeText = executionNodeShort(t.nullableString("execution_node") ?: "mac")
        val tokFormatted = if (t.has("tokens_known") && !t.isNull("tokens_known")) {
            NumberFormat.getIntegerInstance(Locale.US).format(t.getLong("tokens_known"))
        } else "未知"
        val createdSuffix = t.nullableString("created_at")?.let { " · ${compactCardTime(it)}" } ?: ""
        val execModelText = t.displayExecutionModel(includeDefaultPending = true)
            ?: agentLabel(assigned.ifEmpty { t.optString("lead") })
        val manualSuffix = if (t.nullableString("manual_model") != null || t.nullableString("model_source") == "manual") " (指定)" else ""
        val rejectCount = t.optInt("reject_count", 0)
        val tokWithReject = if (rejectCount > 0) "$tokFormatted · 打回${rejectCount}次" else tokFormatted
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                DetailMetricCell("类型与节点", "$typeText · $execNodeText$countMeta", Modifier.weight(1f))
                DetailMetricCell("执行模型", "$execModelText$manualSuffix", Modifier.weight(1f))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                DetailMetricCell("运行时长", "${t.durationLabel()}$createdSuffix", Modifier.weight(1f))
                DetailMetricCell("累计 Tokens", tokWithReject, Modifier.weight(1f))
            }
        }
        specObj?.optJSONObject("node_health_blocker")?.takeIf { waitingOn == "待节点就绪" }?.let { nb ->
            val ch = nb.optJSONObject("checks")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusTag(if (ch?.optJSONObject("tailscale")?.optBoolean("ok") == true) "① Tailscale 在线" else "① Tailscale 离线",
                    if (ch?.optJSONObject("tailscale")?.optBoolean("ok") == true) Tone.OK else Tone.ERR)
                StatusTag(if (ch?.optJSONObject("worker")?.optBoolean("ok") == true) "② 心跳新鲜" else "② 服务离线/超时",
                    if (ch?.optJSONObject("worker")?.optBoolean("ok") == true) Tone.OK else Tone.ERR)
                StatusTag(if (ch?.optJSONObject("agent")?.optBoolean("ok") == true) "③ Agent 就绪" else "③ Agent/Magpie 未就绪",
                    if (ch?.optJSONObject("agent")?.optBoolean("ok") == true) Tone.OK else Tone.ERR)
            }
        }

        // Task Internal Reference Images (Shown INSIDE Task Info card, NOT in Output Artifacts!)
        val inputRefNames = remember(t) {
            val refs = linkedSetOf<String>()
            specObj?.nullableString("reference_image")?.let { refs += it }
            val refArr = specObj?.optJSONArray("reference_images")
            if (refArr != null) {
                for (i in 0 until refArr.length()) {
                    refArr.optString(i).takeIf { it.isNotBlank() }?.let { refs += it }
                }
            }
            val arts = t.optJSONArray("artifacts")
            if (arts != null) {
                for (i in 0 until arts.length()) {
                    val nm = arts.optString(i)
                    if (nm.startsWith("inputs/") && isImageArtifactName(nm)) refs += nm
                }
            }
            refs.toList()
        }
        if (hub != null && inputRefNames.isNotEmpty()) {
            val refCtx = LocalContext.current
            var previewRef by rememberSaveable(id) { mutableStateOf<String?>(null) }
            var previewRefBmp by remember(id, previewRef) { mutableStateOf<ImageBitmap?>(null) }
            var previewRefBytes by remember(id, previewRef) { mutableStateOf<ByteArray?>(null) }
            var refLightboxIdx by remember(id) { mutableStateOf<Int?>(null) }
            val refPhotos = remember(id, inputRefNames) {
                inputRefNames.map { r ->
                    GalleryPhoto(
                        sourceTaskId = id,
                        artifact = r,
                        channelTitle = "参考图",
                        shortCaption = r.substringAfterLast('/'),
                        plainAsset = true
                    )
                }
            }
            LaunchedEffect(previewRef) {
                previewRefBmp = null
                previewRefBytes = null
                previewRef?.let { nm ->
                    if (isWebViewImageArtifactName(nm)) {
                        previewRefBytes = runCatching {
                            hub.loadTaskArtifactBytes(id, nm, thumb = false, cacheDir = refCtx.cacheDir)
                        }.getOrNull()
                    } else {
                        previewRefBmp = runCatching {
                            hub.loadTaskBitmap(id, nm, maxDimPx = 1400, cacheDir = refCtx.cacheDir)
                        }.getOrNull()
                    }
                }
            }
            Column(
                Modifier.fillMaxWidth().clip(tk.shapeSm).background(p.surface2).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag("输入参考图 (${inputRefNames.size})", Tone.INFO)
                    Muted("归属任务输入条件，点击可展开预览", Modifier.weight(1f), maxLines = 1)
                }
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (rName in inputRefNames) {
                        val shortRef = rName.substringAfterLast('/')
                        FilterPill(shortRef, previewRef == rName, { previewRef = if (previewRef == rName) null else rName })
                    }
                }
                val curRef = previewRef
                if (curRef != null) {
                    val curIdx = inputRefNames.indexOf(curRef).coerceAtLeast(0)
                    if (isWebViewImageArtifactName(curRef) && previewRefBytes != null) {
                        Box(
                            Modifier.fillMaxWidth()
                                .height(260.dp)
                                .clip(tk.shapeSm)
                                .imagePreviewBackdrop(ImagePreviewBackdrop.CHECKER)
                                .clickable { refLightboxIdx = curIdx }
                        ) {
                            SandboxedSvgOrGifView(
                                bytes = previewRefBytes!!,
                                artifactName = curRef,
                                backdrop = ImagePreviewBackdrop.CHECKER,
                                modifier = Modifier.fillMaxSize()
                            )
                        }
                    } else if (previewRefBmp != null) {
                        Image(
                            bitmap = previewRefBmp!!,
                            contentDescription = curRef,
                            modifier = Modifier.fillMaxWidth()
                                .heightIn(max = 280.dp)
                                .clip(tk.shapeSm)
                                .imagePreviewBackdrop(ImagePreviewBackdrop.CHECKER)
                                .clickable { refLightboxIdx = curIdx },
                            contentScale = ContentScale.Fit
                        )
                    }
                }
            }
            val openRefIdx = refLightboxIdx
            if (openRefIdx != null && refPhotos.isNotEmpty()) {
                LightboxPagerDialog(
                    photos = refPhotos,
                    initialIndex = openRefIdx.coerceIn(0, refPhotos.lastIndex),
                    hub = hub,
                    onDismiss = { refLightboxIdx = null }
                )
            }
        }
        val inputDocNames = remember(specObj, t.optJSONArray("artifacts")) {
            val docs = linkedSetOf<String>()
            val inFiles = specObj?.optJSONArray("input_files")
            if (inFiles != null) {
                for (i in 0 until inFiles.length()) {
                    val pth = inFiles.optJSONObject(i)?.optString("path").orEmpty().trim()
                    if (pth.startsWith("inputs/") && !isImageArtifactName(pth)) docs += pth
                }
            }
            val arts = t.optJSONArray("artifacts")
            if (arts != null) {
                for (i in 0 until arts.length()) {
                    val nm = arts.optString(i).trim()
                    if (nm.startsWith("inputs/") && !nm.startsWith("inputs/refs/") &&
                        !nm.matches(Regex("^inputs/[a-f0-9]{8}-\\d+-.*", RegexOption.IGNORE_CASE)) &&
                        !isImageArtifactName(nm)
                    ) {
                        docs += nm
                    }
                }
            }
            docs.toList()
        }
        if (hub != null && inputDocNames.isNotEmpty()) {
            val docCtx = LocalContext.current
            val docScope = rememberCoroutineScope()
            var downloadingDoc by remember(id) { mutableStateOf<String?>(null) }
            Column(
                Modifier.fillMaxWidth().clip(tk.shapeSm).background(p.surface2).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag("任务输入文档 (${inputDocNames.size})", Tone.INFO)
                    Muted("点击下载并用本机应用打开", Modifier.weight(1f), maxLines = 1)
                }
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (docRel in inputDocNames) {
                        val leaf = docRel.substringAfterLast('/')
                        val meta = classifyAndroidAttachment(leaf)
                        FilterPill(
                            label = if (downloadingDoc == docRel) "下载中… $leaf" else "[${meta.badge}] $leaf",
                            selected = downloadingDoc == docRel,
                            enabled = downloadingDoc == null,
                            onClick = {
                                downloadingDoc = docRel
                                docScope.launch {
                                    runCatching {
                                        val dir = docCtx.cacheDir.resolve("task_downloads")
                                        val saved = hub.downloadTaskArtifact(id, docRel, dir)
                                        val uri = FileProvider.getUriForFile(docCtx, "${docCtx.packageName}.fileprovider", saved)
                                        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                                            setDataAndType(uri, docCtx.contentResolver.getType(uri) ?: "*/*")
                                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                        }
                                        runCatching { docCtx.startActivity(Intent.createChooser(viewIntent, leaf)) }
                                            .onFailure { Toast.makeText(docCtx, "已下载至缓存：${saved.name}", Toast.LENGTH_SHORT).show() }
                                    }.onFailure {
                                        Toast.makeText(docCtx, "文档下载失败：${it.message ?: "网络异常"}", Toast.LENGTH_SHORT).show()
                                    }
                                    downloadingDoc = null
                                }
                            }
                        )
                    }
                }
            }
        }

        if (t.label("description", "").isNotEmpty()) {
            CollapsibleMarkdown("desc:$id", t.getString("description"), collapsedLines = 10)
        }
        if (t.label("acceptance_criteria", "").isNotEmpty()) {
            Muted("验收标准")
            CollapsibleMarkdown("ac:$id", t.getString("acceptance_criteria"), collapsedLines = 8)
        }
        val repoRaw = t.nullableString("repository")
        val wtRaw = t.nullableString("worktree_path")
        if (repoRaw != null || wtRaw != null) {
            val shortSegments = buildList {
                repoRaw?.let { add(abbreviateDisplayPath(it, false)) }
                wtRaw?.let { add(abbreviateDisplayPath(it, true)) }
            }.joinToString(" · ")
            val fullCopyText = buildList {
                repoRaw?.let { add("项目目录: $it") }
                wtRaw?.let { add("隔离分支: $it") }
            }.joinToString("\n")
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(p.surface2)
                    .clickable {
                        clipboard.setText(AnnotatedString(fullCopyText))
                        Toast.makeText(ctx, "已复制仓库与隔离分支路径", Toast.LENGTH_SHORT).show()
                    }
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                InlineIcon(UiIcons.Folder, p.muted, 14.dp)
                Mono(shortSegments, Modifier.weight(1f), color = p.text, size = 11.5.sp, lines = 1)
                Text("复制", color = p.muted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false)
            }
        }
        t.optJSONObject("diff_summary")?.let { ds ->
            StatusTag("代码变更 ${ds.optInt("changed_files")} 文件 · +${ds.optInt("additions")} / -${ds.optInt("deletions")}", Tone.INFO)
        }
        if (t.label("review_note", "").isNotEmpty()) Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            StatusTag("验收意见", Tone.WARN)
            val reviewMd = t.getString("review_note")
            MarkdownView(remember(reviewMd) { parseMarkdown(reviewMd) })
        }
        if (status in listOf("已通过", "已完成") && !t.optBoolean("managed_job")) {
            AppButton(
                text = "据此新建任务",
                onClick = { onDeriveTask(t, null, true) },
                modifier = Modifier.fillMaxWidth(),
                kind = BtnKind.OUTLINE,
                enabled = enabled,
                small = true,
                icon = UiIcons.Repeat
            )
        }
    }
    if (children.isNotEmpty()) Panel {
        Row(
            Modifier.fillMaxWidth().clickable { showChildList = !showChildList },
            verticalAlignment = Alignment.CenterVertically
        ) {
            Heading("子任务 (${children.size})", Modifier.weight(1f))
            Text(if (showChildList) "▾ 收起" else "▸ 点击展开", color = p.muted, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
        }
        if (showChildList) {
            for (child in children) Panel(onClick = { select(child.getString("id")) }) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StatusTag(child.taskStatus())
                    Text(child.getString("title"), color = p.text, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                }
            }
        }
    }
    val pendingQuestion = t.optJSONObject("spec")?.optJSONObject("pending_question")
        ?.takeIf { it.optString("status") == "pending" }
    if (pendingQuestion != null && status == "已分派") {
        val isRepoGate = pendingQuestion.optString("kind") == "repository_access"
        val reqRepo = pendingQuestion.nullableString("requested_repository")
        Panel(accent = p.act) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusTag(if (isRepoGate) "仓库挂载确认" else "沙箱门禁确认", Tone.ACT)
                AgentAvatar(pendingQuestion.optString("asked_by", assigned), size = 20.dp)
                Spacer(Modifier.weight(1f))
                pendingQuestion.nullableString("asked_at")?.let { Num(shortTime(it)) }
            }
            Heading(pendingQuestion.optString("question", if (isRepoGate) "执行者申请绑定目标仓库并挂载隔离 Worktree，是否通过？" else "执行者申请放开沙箱外网与检索门禁，是否通过？"))
            Text(
                "申请原因：${pendingQuestion.optString("reason", if (isRepoGate) "当前任务需要修改本地仓库源码，需挂载隔离 Git Worktree" else "当前任务涉及外部网络信息检索，默认离线沙箱无法访问外网")}",
                color = p.text,
                fontSize = 13.sp,
                lineHeight = 19.sp
            )
            if (reqRepo != null) Mono("目标仓库：$reqRepo", color = p.text, lines = 2)
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusTag(if (isRepoGate) "申请挂载隔离 Worktree" else "申请外网与检索权限", Tone.INFO)
                StatusTag(if (isRepoGate) "主仓保持受保护" else "文件写入仍锁定工作区", Tone.OK)
            }
            Field(gateNote, { gateNote = it }, "补充批注或限定说明（可选）")
            AppButton(
                text = "通过：放开门禁并继续执行",
                icon = Icons.Default.Check,
                onClick = {
                    run("answer-question", json("decision" to "approve", "note" to gateNote.trim(), "auto_dispatch" to true))
                },
                modifier = Modifier.fillMaxWidth(),
                kind = BtnKind.PRIMARY,
                enabled = enabled,
                loading = loading("answer-question")
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AppButton(
                    text = "不通过（保持沙箱）",
                    onClick = {
                        run("answer-question", json("decision" to "deny", "close_task" to false, "note" to gateNote.trim(), "auto_dispatch" to true))
                    },
                    modifier = Modifier.weight(1f),
                    kind = BtnKind.OUTLINE,
                    enabled = enabled,
                    loading = loading("answer-question"),
                    small = true
                )
                AppButton(
                    text = "不通过并打回",
                    onClick = {
                        run("answer-question", json(
                            "decision" to "deny",
                            "close_task" to true,
                            "note" to gateNote.trim().ifEmpty { "管理员未批准放开外网门禁并打回" },
                            "auto_dispatch" to false
                        ))
                    },
                    modifier = Modifier.weight(1f),
                    kind = BtnKind.DANGER,
                    enabled = enabled,
                    loading = loading("answer-question"),
                    small = true
                )
            }
        }
    }

    if (status in listOf("待拆解", "已分派")) Panel {
        val managed = collaboration?.optBoolean("managed_job") == true
        val dirtyAssign = !managed && assigned != assignee
        val hasBoundRepo = !t.nullableString("repository").isNullOrBlank()
        if (!managed) {
            AgentChoice(
                "执行者",
                assignee,
                hasGrok = hasGrok && !isImageTask && !hasBoundRepo,
                aliceOnly = isAliceOnlyTask,
                hideCodex = isImageTask,
                hideCloudbaseImage = !isImageTask && hasBoundRepo
            ) {
                assignee = it
                // Immediately persist executor change when user taps a different executor pill so UI & Hub never diverge!
                if (enabled && it != assigned) {
                    run("assign", json("assignee" to it))
                }
            }
            val currentNode = t.nullableString("execution_node") ?: "mac"
            val winAgentAllowed = assignee !in listOf("alice", "dot", "grok", "cloudbase-image") && !isImageTask
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("节点", color = p.muted, fontSize = 13.sp, modifier = Modifier.width(52.dp))
                FilterPill("Mac 本机", currentNode == "mac", {
                    if (enabled && currentNode != "mac") run("node", json("execution_node" to "mac"))
                })
                FilterPill("Win (win-worker)", currentNode == "win", {
                    if (enabled && currentNode != "win") run("node", json("execution_node" to "win"))
                }, enabled = enabled && winAgentAllowed)
            }
            if (!isImageTask && assignee !in listOf("grok", "cloudbase-image")) {
                var repoMenuOpen by remember { mutableStateOf(false) }
                val curRepo = t.nullableString("repository").orEmpty()
                val repoChoices = remember(projects, currentNode) {
                    projects.filter { proj ->
                        val pth = proj.nullableString("path")
                        !pth.isNullOrBlank() && !(currentNode == "win" && proj.has("win_supported") && !proj.optBoolean("win_supported", true))
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("仓库", color = p.muted, fontSize = 13.sp, modifier = Modifier.width(52.dp))
                    Box {
                        FilterPill(
                            if (curRepo.isBlank()) "未绑仓（点选绑定） ▾" else "${curRepo.substringAfterLast('/')} ▾",
                            curRepo.isNotBlank(),
                            { if (enabled) repoMenuOpen = true },
                            enabled = enabled,
                            icon = UiIcons.Folder
                        )
                        DropdownMenu(repoMenuOpen, { repoMenuOpen = false }, containerColor = p.surface2, shape = tk.shapeSm) {
                            DropdownMenuItem(
                                text = { Text("不绑定仓库（仅任务工作区）", color = p.muted) },
                                onClick = {
                                    repoMenuOpen = false
                                    if (curRepo.isNotBlank()) run("repository", json("repository" to ""))
                                }
                            )
                            for (proj in repoChoices) {
                                val pth = proj.optString("path")
                                val nm = proj.optString("name").ifBlank { pth.substringAfterLast('/') }
                                DropdownMenuItem(
                                    text = { Text(nm, color = p.text, fontWeight = if (pth == curRepo) FontWeight.SemiBold else FontWeight.Normal) },
                                    onClick = {
                                        repoMenuOpen = false
                                        if (pth != curRepo) run("repository", json("repository" to pth))
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!managed) AppButton("保存分派", { run("assign", json("assignee" to assignee)) }, Modifier.weight(1f), BtnKind.OUTLINE,
                enabled = enabled && dirtyAssign, loading = loading("assign"))
            if (waitingOn == "死信待重投") AppButton("死信重投", { run("requeue", JSONObject()) }, Modifier.weight(1f), BtnKind.PRIMARY,
                enabled = enabled, loading = loading("requeue"), icon = Icons.Default.Refresh)
            if ((status == "已分派" && waitingOn !in listOf("待门禁确认", "死信待重投")) || dirtyAssign) AppButton(
                text = when {
                    dirtyAssign && t.has("interrupted") -> "保存并重试"
                    dirtyAssign -> "保存并开始"
                    waitingOn == "已暂停" -> "继续执行"
                    waitingOn == "待节点就绪" -> "重测节点并启动"
                    t.has("interrupted") -> "重试"
                    assignee == "alice" -> "投递给远端协同"
                    else -> "开始执行"
                },
                onClick = {
                    if (dirtyAssign) run("assign_and_dispatch", json("assignee" to assignee, "resume" to (waitingOn == "已暂停")))
                    else run("dispatch", json("resume" to (waitingOn == "已暂停")))
                },
                modifier = Modifier.weight(1f),
                enabled = enabled,
                loading = loading("dispatch") || loading("assign_and_dispatch")
            )
        }
        if (waitingOn in listOf("排队中", "已暂停")) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (waitingOn == "排队中") {
                    AppButton("暂停排队", { run("pause", JSONObject()) }, Modifier.weight(1f), BtnKind.OUTLINE,
                        enabled = enabled, loading = loading("pause"), small = true, icon = UiIcons.Pause)
                }
                AppButton("终止任务", { confirmCancelOpen = true }, Modifier.weight(1f), BtnKind.DANGER,
                    enabled = enabled, loading = loading("cancel"), small = true, icon = UiIcons.Stop)
            }
        }
    }
    t.optJSONObject("interrupted")?.let { info ->
        Panel(accent = p.err) {
            Row(verticalAlignment = Alignment.CenterVertically) { StatusTag("执行中断", Tone.ERR); Spacer(Modifier.weight(1f)); Num(formatEast8Millis(info.optString("ts"))) }
            Text(info.optString("detail"), color = p.text, fontSize = 13.sp)
            Muted("排除原因后点击「重试」重新派单，或换一个执行者。")
        }
    }
    if (status == "执行中" && !reconciling) Panel(accent = if (waitingOn == "已暂停") p.warn else p.run) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Lamp(if (waitingOn == "已暂停") p.warn else p.run, pulse = waitingOn != "已暂停", size = 9.dp)
            Column(Modifier.weight(1f)) {
                Text(if (waitingOn == "已暂停") "任务已暂停" else "正在执行", color = p.text)
                Muted(if (waitingOn == "已暂停") "可点击「继续执行」恢复运行，或直接终止结案" else "支持随时暂停挂起或立即终止进程")
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (waitingOn == "已暂停") {
                AppButton("继续执行", { run("dispatch", json("resume" to true)) }, Modifier.weight(1f), BtnKind.PRIMARY,
                    enabled = enabled, loading = loading("dispatch"), small = true, icon = Icons.Default.PlayArrow)
            } else {
                AppButton("暂停执行", { run("pause", JSONObject()) }, Modifier.weight(1f), BtnKind.OUTLINE,
                    enabled = enabled, loading = loading("pause"), small = true, icon = UiIcons.Pause)
            }
            AppButton("终止任务", { confirmCancelOpen = true }, Modifier.weight(1f), BtnKind.DANGER,
                enabled = enabled, loading = loading("cancel"), small = true, icon = UiIcons.Stop)
        }
    }
    if (collaboration != null && !collaboration.optBoolean("managed_job") && status in listOf("待拆解", "已分派", "待验收")) {
        CollaborationPanel(id, status, collaboration, enabled, select) { run("collaboration", it) }
    }
    if (reconciling) Panel(accent = p.act) {
        var reason by rememberSaveable(id, t.nullableString("run_id")) { mutableStateOf("") }
        StatusTag("待对账人工处理", Tone.ACT)
        Text("本次运行可能已触发远端请求且尚未自动结平，已暂停重派。核对 Magpie 用量后请选择处理方式。", color = p.text, fontSize = 13.sp)
        Field(reason, { reason = it }, "核对说明（必填）", 2)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("释放重派", { run("reconcile", json("decision" to "release", "note" to reason.trim())) }, Modifier.weight(1f),
                enabled = enabled && reason.isNotBlank(), loading = loading("reconcile"))
            AppButton("结案打回", { run("reconcile", json("decision" to "close", "note" to reason.trim())) }, Modifier.weight(1f), BtnKind.DANGER,
                enabled = enabled && reason.isNotBlank())
        }
    }
    if (status == "执行中" && !reconciling && assigned == "alice" && !t.isNull("run_id")) Panel(accent = p.info) {
        val failed = events.lastOrNull { it.optString("event") in listOf("已投递", "投递失败") }?.optString("event") == "投递失败"
        val directKids = children.filter { !it.optBoolean("managed_job") }
        val isParent = directKids.isNotEmpty()
        val unapprovedChildren = directKids.count { it.optString("status") != "已通过" }
        val artsArr = t.optJSONArray("artifacts")
        val hasMediaOut = (0 until (artsArr?.length() ?: 0)).any { idx ->
            val name = artsArr?.optString(idx).orEmpty()
            !name.startsWith("inputs/") && Regex("""\.(png|jpe?g|webp|gif|mp4|webm|mov)$""", RegexOption.IGNORE_CASE).containsMatchIn(name)
        }
        val needsMedia = !isParent && (isImageTask || isAliceOnlyTask || (t.optJSONObject("spec")?.let {
            it.has("channel") || it.has("gpu_target") || it.has("fanout_parent")
        } == true))
        val submitBlocked = if (isParent) unapprovedChildren > 0 else (needsMedia && !hasMediaOut)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Lamp(if (failed) p.err else p.info, pulse = !failed, size = 9.dp)
            Column(Modifier.weight(1f)) {
                Text(if (failed) "飞书投递失败" else "已投递到飞书聊天室", color = p.text)
                Muted(
                    when {
                        isParent && unapprovedChildren > 0 -> "父任务等待全部直接子任务通过（剩 $unapprovedChildren/${directKids.size}）"
                        isParent -> "全部直接子任务已通过，可直接提交验收"
                        needsMedia -> "等待远端协同回传有效图片/视频产物文件后自动转为待验收"
                        else -> "等待远端协同回复「回执 #" + id.take(8) + "」，收到后自动转为待验收"
                    }
                )
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("重新投递", { run("notify-alice", JSONObject()) }, Modifier.weight(1f), BtnKind.OUTLINE, enabled = enabled, loading = loading("notify-alice"))
            AppButton(
                if (submitBlocked) (if (isParent) "等待子任务通过" else "等待产物回传") else "手动提交验收",
                { run("submit", JSONObject()) },
                Modifier.weight(1f),
                BtnKind.GHOST,
                enabled = enabled && !submitBlocked,
                loading = loading("submit")
            )
        }
    }
    val releaseObj = t.optJSONObject("spec")?.optJSONObject("release")
    val isWinTask = t.nullableString("execution_node") == "win"
    val canLandNow = status == "已通过" && (!t.isNull("worktree_path") || (isWinTask && !t.optJSONObject("spec")?.nullableString("remote_worktree_path").isNullOrBlank() && releaseObj?.nullableString("commit").isNullOrBlank()))
    val canRerunRelease = status == "已通过" && !canLandNow && (
        !t.isNull("repository") || releaseObj != null || t.optJSONObject("spec")?.optJSONObject("last_landed") != null
    )
    if (releaseObj != null || canLandNow) {
        val rState = releaseObj?.optString("state").orEmpty()
        // 安静版：成功不再整条绿边，仅异常 / 部分 / 待你点击合入时保留左侧竖条。
        val rAccent = when (rState) {
            "succeeded" -> null
            "failed" -> p.err
            "partial" -> p.warn
            "running" -> p.run
            else -> if (canLandNow) p.act else null
        }
        Panel(accent = rAccent) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusTag(
                    when (rState) {
                        "running" -> when (releaseObj?.nullableString("stage")) {
                            "test" -> "后台单测门禁校验中"
                            "merge" -> "后台合入主分支中"
                            "push" -> "后台同步远端中"
                            else -> "后台静默编译发布中"
                        }
                        "succeeded" -> "已编译发布"
                        "partial" -> "本地已出包 · 推送待核"
                        "failed" -> "合入或编译异常"
                        else -> "待合入编译发布"
                    },
                    when (rState) {
                        "succeeded" -> Tone.OK
                        "failed" -> Tone.ERR
                        "partial" -> Tone.WARN
                        else -> Tone.INFO
                    },
                    pulse = rState == "running"
                )
                releaseObj?.nullableString("commit")?.let { Mono("HEAD $it", color = p.muted, size = 11.5.sp) }
            }
            val summaryParts = listOfNotNull(
                releaseObj?.nullableString("build_summary"),
                releaseObj?.nullableString("installed_app")?.let { "本机应用已更新：$it" },
                releaseObj?.nullableString("push_detail")
            )
            if (summaryParts.isNotEmpty()) {
                Text(summaryParts.joinToString(" · "), color = p.text, fontSize = 12.5.sp)
            }
            releaseObj?.nullableString("error")?.let {
                Text(formatAndroidReleaseError(it), color = p.err, fontSize = 12.sp, lineHeight = 17.sp)
            }
            if (canLandNow) {
                AppButton(
                    if (rState == "running") "后台静默合入发布中…" else "合入主分支并自动编译发布",
                    { run("land", JSONObject()) },
                    Modifier.fillMaxWidth(),
                    enabled = enabled && rState != "running",
                    loading = loading("land"),
                    icon = if (rState == "running") null else Icons.Default.Build
                )
            } else if (canRerunRelease && rState != "running") {
                AppButton(
                    "重新编译打包并同步远端",
                    { run("release", json("force_build" to true)) },
                    Modifier.fillMaxWidth(),
                    BtnKind.OUTLINE,
                    enabled = enabled,
                    loading = loading("release"),
                    icon = Icons.Default.Refresh
                )
            }
        }
    }
    val artifacts = t.optJSONArray("artifacts")
    val hasReply = (0 until (artifacts?.length() ?: 0)).any { artifacts?.optString(it) == "REPLY.md" }
    if (hasReply && status in listOf("待验收", "已通过", "已打回")) ReplyPanel(id, t.opt("status_version") ?: t.optString("updated_at"), status == "待验收", preview)
    val hasInlineGalleryReview = hub != null && photoGroups.isNotEmpty()
    if (status == "待验收" && !hasInlineGalleryReview) Panel(accent = p.act) {
        Heading("验收确认")
        PresetSelectField("验收快捷选项（支持下拉预设或自定义）", reviewNotePresets, note, { note = it }, "填写自定义验收或打回原因…", enabled = enabled)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            AppButton("验收通过", { approve(note.trim()) }, Modifier.weight(1f),
                enabled = enabled, loading = loading("review"), icon = Icons.Default.Check)
            AppButton("打回重做", { run("review", json("decision" to "reject", "note" to note.trim())) }, Modifier.weight(1f), BtnKind.DANGER,
                enabled = enabled && note.isNotBlank(), icon = Icons.Default.Close)
        }
    }
    val filesArr = t.optJSONArray("artifacts")
    val outputArtifactNames = remember(filesArr) {
        if (filesArr == null) emptyList()
        else (0 until filesArr.length())
            .map { filesArr.getString(it) }
            .filter { it != "TASK.md" && !it.startsWith("inputs/") && !it.startsWith(".thumbs/") }
    }
    var manifestJson by remember(id) { mutableStateOf<JSONObject?>(null) }
    LaunchedEffect(id, t.opt("status_version"), outputArtifactNames.size, hub) {
        if (hub != null && outputArtifactNames.isNotEmpty()) {
            manifestJson = runCatching { hub.obj("/tasks/$id/manifest") }.getOrNull()
        }
    }
    val manifestUi = remember(manifestJson, outputArtifactNames) {
        parseArtifactManifest(manifestJson, outputArtifactNames)
    }
    if (hub != null && manifestUi.packages.isNotEmpty()) {
        TaskPackagesPanel(taskId = id, packages = manifestUi.packages, hub = hub)
    }

    Panel {
        Heading("进度与产物（最新置顶）")
        val prog = output.label("progress", "")
        if (prog.isNotBlank()) {
            val revProg = remember(prog) { reverseProgressMarkdown(prog) }
            CollapsibleMarkdown("prog:$id", revProg, collapsedLines = 10)
        } else Muted("暂无进度记录")
        val artCtx = LocalContext.current
        var opened by rememberSaveable(id) { mutableStateOf<String?>(null) }
        LaunchedEffect(outputArtifactNames) {
            if (opened != null && opened !in outputArtifactNames) opened = null
        }
        var content by remember(id, opened) { mutableStateOf("") }
        var openedBitmap by remember(id, opened) { mutableStateOf<ImageBitmap?>(null) }
        var openedMediaBytes by remember(id, opened) { mutableStateOf<ByteArray?>(null) }
        var loadingMedia by remember(id, opened) { mutableStateOf(false) }
        var mediaLoadFailed by remember(id, opened) { mutableStateOf(false) }
        var mediaRetryTick by remember(id, opened) { mutableIntStateOf(0) }
        var backdropKey by rememberSaveable(id) { mutableStateOf(ImagePreviewBackdrop.CHECKER.key) }
        var svgSourceMode by rememberSaveable(id, opened) { mutableStateOf(false) }
        var fullHeight by rememberSaveable(id, opened) { mutableStateOf(false) }
        var assetLightboxIndex by remember(id) { mutableStateOf<Int?>(null) }

        val plainImageArtifacts = remember(outputArtifactNames) {
            outputArtifactNames.filter { isImageArtifactName(it) }
        }
        val plainLightboxPhotos = remember(id, plainImageArtifacts) {
            plainImageArtifacts.map { art ->
                GalleryPhoto(
                    sourceTaskId = id,
                    artifact = art,
                    channelTitle = "产物",
                    shortCaption = art.substringAfterLast('/'),
                    plainAsset = true
                )
            }
        }

        LaunchedEffect(opened, mediaRetryTick) {
            openedBitmap = null
            openedMediaBytes = null
            loadingMedia = false
            mediaLoadFailed = false
            opened?.let { name ->
                if (hub != null && isImageArtifactName(name)) {
                    loadingMedia = true
                    try {
                        if (isWebViewImageArtifactName(name)) {
                            openedMediaBytes = hub.loadTaskArtifactBytes(id, name, thumb = false, cacheDir = artCtx.cacheDir)
                            if (openedMediaBytes == null) {
                                mediaLoadFailed = true
                                content = "读取图片产物失败"
                            } else if (isSvgArtifactName(name)) {
                                content = decodeSvgSourcePreview(openedMediaBytes!!)
                            }
                        } else {
                            openedBitmap = hub.loadTaskBitmap(id, name, maxDimPx = 1600, cacheDir = artCtx.cacheDir)
                            if (openedBitmap == null) {
                                mediaLoadFailed = true
                                content = "当前设备无法直接解码该图片产物"
                            }
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        mediaLoadFailed = true
                        content = "读取图片产物失败"
                    } finally {
                        loadingMedia = false
                    }
                } else if (hub != null && isVideoArtifactName(name)) {
                    content = ""
                } else if (classifyPackageArtifactName(name) != null) {
                    content = "独立安装包或资源包，请使用上方「安装包与资源包」面板直接下载或安装。"
                } else {
                    try {
                        val item = preview(name)
                        content = if (item.optBoolean("binary")) "二进制产物，可在 Mac 工作目录查看或通过交付包下载。"
                            else item.optString("preview") + if (item.optBoolean("truncated")) "\n（只显示前 64 KiB）" else ""
                    } catch (e: CancellationException) { throw e }
                      catch (e: HttpFailure) { content = e.message.orEmpty() }
                      catch (_: Exception) { content = "读取产物失败" }
                }
            }
        }
        val isGenTask = remember(t) { isGenerativeMediaTaskJson(t) }
        if (!isGenTask && manifestUi.entries.isNotEmpty()) {
            GitArtifactTreeSection(
                taskId = id,
                manifest = manifestUi,
                selectedArtifact = opened,
                onSelectArtifact = { clicked -> opened = if (opened == clicked) null else clicked }
            )
        } else {
            val pillFiles = remember(outputArtifactNames, isGenTask) {
                if (isGenTask) {
                    outputArtifactNames.filter { !isImageArtifactName(it) && !isVideoArtifactName(it) && classifyPackageArtifactName(it) == null }
                } else outputArtifactNames
            }
            if (pillFiles.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (name in pillFiles) { FilterPill(name, opened == name, { opened = if (opened == name) null else name }) }
            }
        }
        opened?.let {
            if (hub != null && isVideoArtifactName(it)) {
                LightweightVideoCard(
                    hub = hub,
                    sourceTaskId = id,
                    artifact = it,
                    caption = it.substringAfterLast('/')
                )
            } else if (hub != null && isImageArtifactName(it)) {
                val isSvg = isSvgArtifactName(it)
                val isWebViewImg = isWebViewImageArtifactName(it)
                val backdrop = ImagePreviewBackdrop.fromKey(backdropKey)
                val openFullscreen: () -> Unit = {
                    val idx = plainImageArtifacts.indexOf(it).coerceAtLeast(0)
                    assetLightboxIndex = idx
                }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        StatusTag(imageFormatBadgeLabel(it), if (isSvg) Tone.INFO else Tone.NEU)
                        if (!isSvg || !svgSourceMode) {
                            for (opt in ImagePreviewBackdrop.entries) {
                                FilterPill(opt.label, backdrop == opt, { backdropKey = opt.key })
                            }
                        }
                        if (isSvg) {
                            FilterPill(
                                if (svgSourceMode) "切回图形" else "XML 源码",
                                svgSourceMode,
                                { svgSourceMode = !svgSourceMode }
                            )
                        }
                        AppButton(
                            text = "全屏放大",
                            onClick = openFullscreen,
                            kind = BtnKind.OUTLINE,
                            small = true,
                            icon = UiIcons.Fullscreen
                        )
                    }
                    when {
                        isSvg && svgSourceMode -> {
                            val srcText = content.ifBlank { if (loadingMedia) "正在读取 SVG 源码…" else "(空 SVG 文件)" }
                            val srcLines = remember(srcText) { srcText.lines() }
                            val isLongSrc = srcLines.size > 32 || srcText.length > 1400
                            val shownSrc = remember(srcText, fullHeight, isLongSrc) {
                                if (isLongSrc && !fullHeight) srcLines.take(32).joinToString("\n") + "\n…（已折叠，点击展开全文）" else srcText
                            }
                            if (isLongSrc) {
                                AppButton(
                                    if (fullHeight) "收起长文本" else "展开全文（共 ${srcLines.size} 行）",
                                    { fullHeight = !fullHeight },
                                    kind = BtnKind.GHOST,
                                    small = true
                                )
                            }
                            Box(Modifier.fillMaxWidth().background(p.surface2, tk.shapeSm).padding(10.dp).animateContentSize()) {
                                Mono(shownSrc, color = p.text, lines = if (fullHeight) 2000 else 36)
                            }
                        }
                        loadingMedia -> {
                            Box(
                                Modifier.fillMaxWidth()
                                    .height(200.dp)
                                    .clip(tk.shapeSm)
                                    .background(p.surface2),
                                contentAlignment = Alignment.Center
                            ) {
                                CircularProgressIndicator(Modifier.size(24.dp), color = p.accent, strokeWidth = 2.dp)
                            }
                        }
                        isWebViewImg && openedMediaBytes != null -> {
                            Box(
                                Modifier.fillMaxWidth()
                                    .height(300.dp)
                                    .clip(tk.shapeSm)
                                    .border(1.dp, p.border, tk.shapeSm)
                                    .imagePreviewBackdrop(backdrop)
                                    .clickable(onClick = openFullscreen)
                            ) {
                                SandboxedSvgOrGifView(
                                    bytes = openedMediaBytes!!,
                                    artifactName = it,
                                    backdrop = backdrop,
                                    modifier = Modifier.fillMaxSize()
                                )
                            }
                        }
                        openedBitmap != null -> {
                            Box(
                                Modifier.fillMaxWidth()
                                    .heightIn(min = 140.dp, max = 420.dp)
                                    .clip(tk.shapeSm)
                                    .border(1.dp, p.border, tk.shapeSm)
                                    .imagePreviewBackdrop(backdrop)
                                    .clickable(onClick = openFullscreen)
                                    .padding(6.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Image(
                                    bitmap = openedBitmap!!,
                                    contentDescription = it,
                                    modifier = Modifier.fillMaxWidth().heightIn(max = 408.dp),
                                    contentScale = ContentScale.Fit
                                )
                            }
                        }
                        mediaLoadFailed -> {
                            Column(
                                Modifier.fillMaxWidth()
                                    .clip(tk.shapeSm)
                                    .background(p.surface2)
                                    .padding(12.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Muted(content.ifBlank { "图片产物预览加载失败" })
                                AppButton("重新加载", { mediaRetryTick++ }, kind = BtnKind.OUTLINE, small = true, icon = Icons.Default.Refresh)
                            }
                        }
                    }
                }
            } else if (it.endsWith(".md")) {
                Box(Modifier.fillMaxWidth().background(p.surface2, tk.shapeSm).padding(10.dp).animateContentSize()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        CollapsibleMarkdown("art:$id:$it", content, collapsedLines = 24)
                    }
                }
            } else {
                val contentLines = remember(content) { content.lines() }
                val isLongArt = contentLines.size > 32 || content.length > 1400
                val shownText = remember(content, fullHeight, isLongArt) {
                    if (isLongArt && !fullHeight) contentLines.take(32).joinToString("\n") + "\n…（已折叠，点击展开全文）" else content
                }
                if (isLongArt) {
                    AppButton(
                        if (fullHeight) "收起长文本" else "展开全文（共 ${contentLines.size} 行）",
                        { fullHeight = !fullHeight },
                        kind = BtnKind.GHOST,
                        small = true
                    )
                }
                Box(Modifier.fillMaxWidth().background(p.surface2, tk.shapeSm).padding(10.dp).animateContentSize()) {
                    Mono(shownText, color = p.text, lines = if (fullHeight) 2000 else 36)
                }
            }
        }
        val openAssetLbIdx = assetLightboxIndex
        if (hub != null && openAssetLbIdx != null && plainLightboxPhotos.isNotEmpty()) {
            LightboxPagerDialog(
                photos = plainLightboxPhotos,
                initialIndex = openAssetLbIdx.coerceIn(0, plainLightboxPhotos.lastIndex),
                hub = hub,
                onDismiss = { assetLightboxIndex = null }
            )
        }
    }
    Panel {
        var showAllEvents by rememberSaveable(id) { mutableStateOf(false) }
        val reversedEvents = events.asReversed()
        val shownEvents = if (showAllEvents || reversedEvents.size <= 8) reversedEvents else reversedEvents.take(8)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Heading("时间线（最新置顶）", Modifier.weight(1f))
            if (reversedEvents.size > 8) AppButton(if (showAllEvents) "收起旧事件" else "展开全部 (${reversedEvents.size})",
                { showAllEvents = !showAllEvents }, kind = BtnKind.GHOST, small = true)
        }
        shownEvents.forEachIndexed { i, e ->
            val event = e.getString("event")
            val rawDetail = e.label("detail", "")
            val compact = remember(event, rawDetail) { summarizeTimelineDetail(event, rawDetail) }
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.width(9.dp), contentAlignment = Alignment.Center) {
                        Lamp(tk.tone(eventTone(event)), pulse = i == 0 && event == "执行中" && status == "执行中")
                    }
                    Text("$event · ${agentLabel(e.getString("actor"))}", color = p.text, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Num(localTime(e.getString("ts")), size = 11.sp)
                }
                if (compact.isNotEmpty()) Text(compact, color = p.muted, fontSize = 12.sp, lineHeight = 18.sp, maxLines = 4, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 19.dp))
            }
        }
    }
    Panel {
        var show by rememberSaveable(id) { mutableStateOf(status == "执行中") }
        var fullLog by rememberSaveable(id) { mutableStateOf(false) }
        val rawLog = output.label("log", "")
        val codexLive = remember(rawLog) { parseCodexLiveStatus(rawLog) }
        val compacted = remember(rawLog) { compressExecutionLog(rawLog) }
        val logLines = remember(compacted) { compacted.lines() }
        val isLongLog = logLines.size > 36 || compacted.length > 1600
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Heading("实时执行日志（东八区 · 最新置顶）", Modifier.weight(1f), maxLines = 1)
            if (show && isLongLog) {
                AppButton(if (fullLog) "收起长日志" else "全部(${logLines.size})", { fullLog = !fullLog }, kind = BtnKind.GHOST, small = true)
            }
            AppButton(if (show) "收起" else "展开", { show = !show }, kind = BtnKind.GHOST, small = true)
        }
        if (codexLive != null) {
            val running = status == "执行中" && !codexLive.finished
            val pct = if (codexLive.limit > 0) ((codexLive.round.toDouble() / codexLive.limit) * 100.0).coerceIn(2.0, 100.0) else 0.0
            Column(
                Modifier.fillMaxWidth()
                    .background(p.surface2, tk.shapeSm)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag(
                        if (running) "Codex 多轮执行中" else "Codex 会话已结束",
                        if (running) Tone.RUN else Tone.OK,
                        pulse = running
                    )
                    StatusTag("第 ${codexLive.round}/${codexLive.limit} 轮", Tone.INFO)
                    Spacer(Modifier.weight(1f))
                    codexLive.sessionId?.let { Mono("#$it", size = 11.sp) }
                }
                QuotaBar(pct, progress = true)
                Text(codexLive.latestAction, color = p.text, fontSize = 12.sp, lineHeight = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (show) {
            val shownLog = remember(compacted, fullLog, isLongLog) {
                if (isLongLog && !fullLog) logLines.take(36).joinToString("\n") + "\n…（仅展示最新 36 行，点击上方展开全部）" else compacted
            }
            Box(Modifier.fillMaxWidth().background(p.surface2, tk.shapeSm).padding(10.dp).animateContentSize()) {
                Mono(shownLog, color = p.text, lines = if (fullLog) 3000 else 40)
            }
        }
    }
}

@Composable
fun Farm(data: JSONObject, tasks: List<JSONObject> = emptyList(), nodes: List<JSONObject> = emptyList(), online: Boolean, enabled: Boolean,
         openTask: (String) -> Unit = {}, wake: () -> Unit) {
    val states = data.optJSONObject("agents")
    var waking by remember { mutableStateOf(false) }
    LaunchedEffect(enabled) { if (enabled) waking = false }
    Text("农场", style = MaterialTheme.typography.headlineSmall, color = tk.p.text)
    val activeOrBlocked = tasks.filter {
        it.optString("status") == "执行中" || it.nullableString("waiting_on") in listOf("排队中", "待节点就绪", "待门禁确认", "待父任务", "待对账", "阻塞待裁决", "执行中断", "待审查")
    }
    if (activeOrBlocked.isNotEmpty()) Panel {
        Heading("进行中与卡点任务 (${activeOrBlocked.size})")
        for (t in activeOrBlocked.take(12)) Panel(onClick = { openTask(t.getString("id")) }) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusTag(t.waitingBadge())
                if (t.optString("execution_node") == "win") StatusTag("Win", Tone.INFO)
                Text(t.getString("title"), Modifier.weight(1f), color = tk.p.text, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Num(t.durationLabel())
            }
            t.nullableString("blocker_detail")?.let { raw ->
                val shortBlk = remember(raw, t.nullableString("waiting_on")) { summarizeCardBlocker(raw, t.nullableString("waiting_on")) }
                Muted("${agentLabel(t.optString("assignee"))} · $shortBlk", maxLines = 2)
            }
        }
    }
    val effectiveNodes = nodes.ifEmpty { data.optJSONArray("nodes")?.objects().orEmpty() }
    if (effectiveNodes.isNotEmpty()) Panel {
        Heading("执行节点状态（Mac / Win）")
        for (node in effectiveNodes) {
            val nid = node.optString("id", "mac")
            val nodeOnline = node.optBoolean("online")
            val tailOk = node.optBoolean("tailscale_online")
            val workerOk = node.optBoolean("worker_online") && node.optBoolean("heartbeat_fresh")
            val magpieOk = node.optBoolean("magpie_ok")
            Panel(accent = if (nodeOnline) null else if (nid == "win") tk.p.warn else null) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "${if (nid == "win") "Win 执行节点" else "Mac 主节点"} · ${node.optString("name", nid)}",
                        Modifier.weight(1f),
                        color = tk.p.text,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 14.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    StatusTag(if (nodeOnline) "在线" else "离线", if (nodeOnline) Tone.OK else Tone.ERR, pulse = nodeOnline && nid == "win")
                }
                val hb = compactHeartbeatTime(node.nullableString("last_heartbeat_at"))
                Mono("Tailscale ${node.optString("tailscale_ip", "—")}:${node.optInt("port", 0)} · $hb", size = 11.5.sp)
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag(if (tailOk) "① Tailscale 在线" else "① Tailscale 离线", if (tailOk) Tone.OK else Tone.ERR)
                    StatusTag(if (workerOk) "② 心跳新鲜" else "② 服务离线/超时", if (workerOk) Tone.OK else Tone.ERR)
                    StatusTag(if (magpieOk) "③ Magpie 3425 正常" else "③ Magpie 不可达", if (magpieOk) Tone.OK else Tone.WARN)
                }
                val agentsObj = node.optJSONObject("agents")
                val keys = if (nid == "win") listOf("dsh", "codex", "antigravity", "gemini", "claude")
                else listOf("alice", "dsh", "dot", "codex", "antigravity", "gemini", "claude")
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (pair in keys.chunked(2)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (aKey in pair) {
                                val aObj = agentsObj?.optJSONObject(aKey)
                                val ready = aObj?.optBoolean("ready") == true
                                Row(
                                    Modifier.weight(1f)
                                        .clip(tk.shapeSm)
                                        .background(tk.p.surface2)
                                        .border(1.dp, if (ready) Color.Transparent else tk.p.err.copy(alpha = .3f), tk.shapeSm)
                                        .padding(horizontal = 9.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(7.dp)
                                ) {
                                    AgentAvatar(aKey, size = 18.dp)
                                    Text(
                                        agentLabel(aKey),
                                        Modifier.weight(1f),
                                        color = tk.p.text,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Lamp(if (ready) tk.p.ok else tk.p.err)
                                }
                            }
                            if (pair.size == 1) Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }
    }
    Panel {
        Heading("智能体")
        for ((id, label) in agents) if (id != "grok" || data.has("grok_dispatch")) {
            val spec = agentSpec(id, online, states?.optString(id) == "忙", data.nullableString("codex_dispatch"),
                data.nullableString("agy_dispatch"), data.nullableString("grok_dispatch"), data.nullableString("dot_dispatch"))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AgentAvatar(id); Text(label, Modifier.weight(1f), color = tk.p.text); StatusTag(spec)
            }
        }
    }
    Panel {
        Heading("节点与组件")
        val checks = data.optJSONObject("components")
        for ((id, label, sub) in listOf(
            Triple("hub", "Hub 中枢", null),
            Triple("dot", "本机 Codex", "继承 ~/.codex · 控制台全接口权限"),
            Triple("codex", "Codex CLI", null),
            Triple("agy", "Antigravity CLI", null),
            Triple("whale", "DSH 桥", null),
            Triple("magpie", "Magpie 网关", null),
            Triple("tailscale", "Tailscale 尾网", "Mac、安卓、Windows、远端节点")
        )) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(label, color = tk.p.text)
                    if (sub != null) Muted(sub, maxLines = 1)
                }
                StatusTag(componentSpec(online, checks?.optBoolean(id) == true))
            }
        }
    }
    Panel {
        Heading("池级并发上限与策略")
        val pc = data.optJSONObject("pool_concurrency")
        val agyLim = pc?.optInt("antigravity", 3) ?: 3
        val dotLim = pc?.optInt("dot", 3) ?: 3
        val codexLim = pc?.optInt("codex", 3) ?: 3
        val dshLim = pc?.optInt("dsh", 3) ?: 3
        val grokLim = pc?.optInt("grok", 3) ?: 3
        Num("Antigravity = $agyLim · 本机 Codex = $dotLim · Codex = $codexLim · DSH = $dshLim · Grok = $grokLim", color = tk.p.text)
        Muted("支持任务关键节点应用级通知推送与验收自动编译发布")
    }
    AppButton("唤醒并探活", { waking = true; wake() }, Modifier.fillMaxWidth(), BtnKind.OUTLINE, enabled = enabled, loading = waking && !enabled)
}

@Composable
internal fun LegacyQuota(a: JSONObject) {
    Panel {
        val remaining = if (a.isNull("total")) null else a.getDouble("total") - a.getDouble("used")
        val expires = a.label("expires_at", "")
        val expired = expires.isNotEmpty() && runCatching { !Instant.parse(expires).isAfter(Instant.now()) }.getOrDefault(false)
        val warning = a.label("alert", "")
        val near = remaining != null && !a.isNull("stop_line") && remaining <= a.getDouble("stop_line") * 1.1
        Row(verticalAlignment = Alignment.CenterVertically) {
            Heading(a.getString("provider"), Modifier.weight(1f))
            when {
                expired -> StatusTag("已过期", Tone.ERR)
                warning.isNotEmpty() -> StatusTag(warning, Tone.WARN)
                near -> StatusTag("接近止派线", Tone.WARN)
                else -> StatusTag("正常", Tone.OK)
            }
        }
        val unit = a.getString("unit")
        LegacyLine("已用", "${a.label("used")} $unit")
        LegacyLine("总量", a.label("total", "待补"))
        LegacyLine("剩余", remaining?.let { java.math.BigDecimal.valueOf(it).stripTrailingZeros().toPlainString() } ?: "待补")
        if (!a.isNull("stop_line")) LegacyLine("止派线", a.label("stop_line"))
        LegacyLine("到期", if (expires.isEmpty()) "未设置" else localTime(expires))
        if (!a.isNull("resets_at")) LegacyLine("重置", localTime(a.getString("resets_at")))
    }
}

@Composable
private fun LegacyLine(name: String, value: String) {
    Row(Modifier.fillMaxWidth()) { Muted(name, Modifier.weight(1f)); Num(value, color = tk.p.text) }
}
