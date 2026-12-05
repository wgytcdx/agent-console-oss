package local.agentconsole

import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

enum class Tone { OK, WARN, ERR, INFO, NEU, ACCENT, ACT, RUN, WAIT, DONE }

data class StatusSpec(val label: String, val tone: Tone, val pulse: Boolean = false, val solid: Boolean = false)

/** 统一 5 级状态语义（与 Web 端一致）：需处理 / 异常 / 运行中 / 等待中 / 已完成。 */
enum class TaskTier(val label: String, val tone: Tone) {
    ACTION("需处理", Tone.ACT),
    ERR("异常", Tone.ERR),
    RUN("运行中", Tone.RUN),
    WAIT("等待中", Tone.WAIT),
    DONE("已完成", Tone.DONE)
}

/** 分级与行动条计数所需的任务字段（纯值，便于 JVM 单测）。 */
data class TaskFacts(
    val status: String,
    val waitingOn: String? = null,
    val badgeTone: String? = null,
    val badgeText: String? = null,
    val releaseState: String? = null,
    val managed: Boolean = false
)

private val tierActionWaits = setOf("待门禁确认", "待人工确认", "阻塞待裁决", "待对账")
private val tierErrWaits = setOf("执行中断", "执行器熔断", "死信待重投", "已打回", "已终止")
private val tierErrStatuses = setOf("已打回", "已终止")
private val liveQueueStatuses = setOf("待拆解", "已分派", "执行中", "待验收")
private val liveReleaseStates = setOf("failed", "partial", "running")

fun taskTier(f: TaskFacts): TaskTier {
    if (f.status == "已通过") {
        return when {
            f.releaseState in setOf("failed", "partial") || f.badgeTone in setOf("err", "warn") -> TaskTier.ERR
            f.releaseState == "running" || f.badgeText?.contains("发布中") == true -> TaskTier.RUN
            else -> TaskTier.DONE
        }
    }
    return when {
        f.waitingOn in tierActionWaits -> TaskTier.ACTION
        f.status == "待验收" -> TaskTier.ACTION
        f.waitingOn in tierErrWaits || f.status in tierErrStatuses -> TaskTier.ERR
        f.status == "执行中" -> TaskTier.RUN
        else -> TaskTier.WAIT
    }
}

/** 已通过任务出现发布异常 / 发布中时，标签文字改用发布态，避免「已通过」配异常色。 */
fun tierLabelOverride(f: TaskFacts, tier: TaskTier): String? {
    if (f.status != "已通过" || tier == TaskTier.DONE) return null
    return f.badgeText?.takeIf { it.isNotBlank() } ?: when (f.releaseState) {
        "failed" -> "发布失败"
        "partial" -> "部分发布"
        "running" -> "发布中"
        else -> null
    }
}

/** 把具体状态词的标签按 tier 着色：需处理实心最醒目，运行中保留脉冲。 */
fun tierSpec(base: StatusSpec, f: TaskFacts): StatusSpec {
    val tier = taskTier(f)
    return StatusSpec(
        label = tierLabelOverride(f, tier) ?: base.label,
        tone = tier.tone,
        pulse = when (tier) {
            TaskTier.RUN -> base.pulse || f.status == "执行中" || f.releaseState == "running"
            TaskTier.ACTION -> base.pulse
            else -> false
        },
        solid = tier == TaskTier.ACTION
    )
}

/** 工作队列活单：进行中四态，或已通过但发布失败 / 部分 / 进行中。 */
fun isWorkQueueLive(f: TaskFacts): Boolean =
    f.status in liveQueueStatuses || (f.status == "已通过" && f.releaseState in liveReleaseStates)

data class ActionCounts(
    val gate: Int = 0,
    val review: Int = 0,
    val err: Int = 0,
    val sweepPending: Int = 0,
    val expiring: Int = 0,
    val nodesOffline: Int = 0
) {
    val total get() = gate + review + err + sweepPending + expiring + nodesOffline
}

/** 任务列表各筛选口径（与行动条计数共用，保证点击后看到的条数一致）。 */
fun matchesActionFilter(f: TaskFacts, filter: String): Boolean = when (filter) {
    "门禁" -> isWorkQueueLive(f) && f.waitingOn == "待门禁确认"
    "待验收" -> f.status == "待验收" && f.waitingOn != "阻塞待裁决"
    "异常" -> isWorkQueueLive(f) && taskTier(f) == TaskTier.ERR
    "需处理" -> taskTier(f) == TaskTier.ACTION
    else -> true
}

/**
 * 首页「待我处理」行动条计数：任务口径只统计工作队列活单（不区分我的 / 系统），
 * 巡检计数 = 待确认巡检项 + 待确认建议，临期 = expiring_batch 提醒，节点离线按节点 online 字段。
 */
fun actionCounts(
    tasks: List<TaskFacts>,
    sweepItemStates: List<String> = emptyList(),
    suggestionStates: List<String> = emptyList(),
    quotaHintKinds: List<String> = emptyList(),
    nodeOnline: List<Boolean> = emptyList()
): ActionCounts {
    val live = tasks.filter { !it.managed && isWorkQueueLive(it) }
    return ActionCounts(
        gate = live.count { matchesActionFilter(it, "门禁") },
        review = live.count { matchesActionFilter(it, "待验收") },
        err = live.count { taskTier(it) == TaskTier.ERR },
        sweepPending = sweepItemStates.count { it == "pending" } + suggestionStates.count { it == "pending" },
        expiring = quotaHintKinds.count { it == "expiring_batch" },
        nodesOffline = nodeOnline.count { !it }
    )
}

/** RSI 健康分着色：≥85 正常，≥60 警告，其余异常。 */
fun healthScoreTone(score: Int?): Tone = when {
    score == null -> Tone.NEU
    score >= 85 -> Tone.OK
    score >= 60 -> Tone.WARN
    else -> Tone.ERR
}

fun severityRank(severity: String?): Int = when (severity?.lowercase()) {
    "critical" -> 0
    "high" -> 1
    "medium" -> 2
    "low" -> 3
    else -> 4
}

/** 自演进提议按严重度排序后取前 [limit] 条，返回（展示项, 折叠条数）。 */
fun <T> topBySeverity(items: List<T>, limit: Int = 3, severity: (T) -> String?): Pair<List<T>, Int> {
    val sorted = items.sortedBy { severityRank(severity(it)) }
    return sorted.take(limit) to (sorted.size - limit).coerceAtLeast(0)
}

/** Task and sub-task status lamp: 执行中 and 待对账 breathe, 阻塞待裁决 is solid. */
fun taskSpec(status: String, runState: String?, assignee: String?, hasRun: Boolean, collaboration: String?, interrupted: Boolean = false): StatusSpec = when {
    status == "已分派" && interrupted -> StatusSpec("执行中断", Tone.ERR)
    status == "待验收" && collaboration == "阻塞待裁决" -> StatusSpec("阻塞待裁决", Tone.ERR, solid = true)
    status == "执行中" && runState == "reconciling" -> StatusSpec("待对账", Tone.WARN, pulse = true)
    status == "执行中" -> StatusSpec(taskStateLabel(status, runState, assignee, hasRun), Tone.RUN, pulse = hasRun)
    status == "待拆解" -> StatusSpec(status, Tone.NEU)
    status == "已分派" -> StatusSpec(status, Tone.INFO)
    status == "待验收" -> StatusSpec(status, Tone.WARN)
    status == "已通过" -> StatusSpec(status, Tone.OK)
    status == "已打回" -> StatusSpec(status, Tone.ERR)
    else -> StatusSpec(status, Tone.NEU)
}

fun runSpec(state: String?, outcome: String?): StatusSpec = when (state) {
    "reserved" -> StatusSpec("已预留", Tone.INFO)
    "launched" -> StatusSpec("执行中", Tone.RUN, pulse = true)
    "reconciling" -> StatusSpec("待对账", Tone.WARN, pulse = true)
    "settled" -> if (outcome == "failed") StatusSpec("失败", Tone.ERR) else StatusSpec("已结算", Tone.OK)
    else -> StatusSpec("未知", Tone.NEU)
}

fun agentSpec(id: String, online: Boolean, busy: Boolean, codex: String?, agy: String?, grok: String?, dot: String? = null): StatusSpec = when {
    !online -> StatusSpec("离线", Tone.NEU)
    busy -> StatusSpec("忙", Tone.RUN, pulse = true)
    id == "gemini" || id == "claude" -> when (agy) {
        "disabled" -> StatusSpec("派单未开启", Tone.NEU)
        "checking" -> StatusSpec("核验登录中", Tone.INFO)
        "cli_missing" -> StatusSpec("CLI 缺失", Tone.ERR)
        "unauthenticated" -> StatusSpec("未登录", Tone.WARN)
        "account_mismatch" -> StatusSpec("账号不匹配", Tone.ERR)
        "incompatible" -> StatusSpec("认证无法验证", Tone.WARN)
        "timeout" -> StatusSpec("检查超时", Tone.WARN)
        "unavailable" -> StatusSpec("CLI 未就绪", Tone.WARN)
        "blocked" -> StatusSpec("等待额度窗口", Tone.WARN)
        "ready" -> StatusSpec("可派单", Tone.OK)
        else -> StatusSpec("空闲", Tone.OK)
    }
    id == "grok" -> if (grok == "unavailable") StatusSpec("CLI 未就绪", Tone.WARN) else StatusSpec("免费 CLI · 可派单", Tone.OK)
    id == "dot" -> if (dot == "cli_missing") StatusSpec("CLI 未就绪", Tone.WARN) else StatusSpec("本机全权限 · 可派单", Tone.OK)
    id == "codex" -> when (codex) {
        "disabled" -> StatusSpec("派单未开启", Tone.NEU)
        "blocked" -> StatusSpec("等待可用额度", Tone.WARN)
        "ready" -> StatusSpec("可派单", Tone.OK)
        else -> StatusSpec("空闲", Tone.OK)
    }
    else -> StatusSpec("空闲", Tone.OK)
}

fun componentSpec(online: Boolean, reachable: Boolean): StatusSpec = when {
    !online -> StatusSpec("离线", Tone.NEU)
    reachable -> StatusSpec("可达", Tone.OK)
    else -> StatusSpec("未就绪", Tone.WARN)
}

/** Provider card tags: availability first, then balance, expiry and short-window warnings. */
internal fun quotaTags(row: ProviderQuota, now: Instant): List<StatusSpec> = buildList {
    add(when (row.status) {
        QuotaStatus.VERIFIED -> StatusSpec("已核验", Tone.OK)
        QuotaStatus.STALE -> StatusSpec("读数陈旧", Tone.WARN)
        QuotaStatus.UNKNOWN -> StatusSpec("未知", Tone.NEU)
    })
    if (row.lowBalance) add(StatusSpec("低余额", Tone.ERR))
    when {
        row.expiryState == "expired" -> add(StatusSpec("已到期", Tone.ERR))
        row.expiryState == "expiring" || row.batches.any { it.expiringWithinWeek(now) } -> add(StatusSpec("临期", Tone.WARN))
    }
    if (row.needsRelogin) add(StatusSpec("需重登", Tone.ERR))
    if (row.windows.any { (it.remaining ?: 100.0) < 20.0 }) add(StatusSpec("窗口<20%", Tone.ERR))
}

fun windowTone(remaining: Double?): Tone = when {
    remaining == null -> Tone.NEU
    remaining >= 50 -> Tone.OK
    remaining >= 20 -> Tone.WARN
    else -> Tone.ERR
}

/** 安静版额度条着色：健康（≥30% 或未知）为中性 NEU，<30% 为 ACT，<10% 为 ERR。 */
fun meterTone(remaining: Double?): Tone = when {
    remaining == null -> Tone.NEU
    remaining < 10 -> Tone.ERR
    remaining < 30 -> Tone.ACT
    else -> Tone.NEU
}

fun eventTone(event: String): Tone = when (event) {
    "创建", "协作选项", "等待依赖" -> Tone.NEU
    "已分派", "人工裁决", "第三方辅助判定", "已投递", "排队等待", "会话验证", "自动发布更新", "远端派单", "切换节点" -> Tone.INFO
    "执行中", "推荐路线" -> Tone.RUN
    "待验收", "待对账", "已暂停", "等待节点", "门禁提问", "自动发布部分完成", "落仓待处理" -> Tone.WARN
    "已通过", "已落仓", "自动发布完成", "已归档选片", "探活解封", "门禁裁决" -> Tone.OK
    "已打回", "已终止", "执行中断", "拒绝派单", "投递失败", "自动编译失败" -> Tone.ERR
    else -> Tone.NEU
}

fun waitingSpec(waitingOn: String?): StatusSpec = when (waitingOn) {
    "执行中" -> StatusSpec("执行中", Tone.RUN, pulse = true)
    "排队中" -> StatusSpec("排队中", Tone.INFO, pulse = true)
    "待节点就绪" -> StatusSpec("待节点就绪", Tone.WARN, pulse = true)
    "待门禁确认" -> StatusSpec("待门禁确认", Tone.WARN, pulse = true)
    "待审查" -> StatusSpec("待审查", Tone.WARN)
    "待对账" -> StatusSpec("待对账", Tone.WARN, pulse = true)
    "待人工确认" -> StatusSpec("待人工确认", Tone.WARN)
    "阻塞待裁决" -> StatusSpec("阻塞待裁决", Tone.ERR, solid = true)
    "待父任务" -> StatusSpec("待父任务", Tone.NEU)
    "待额度窗口" -> StatusSpec("待额度窗口", Tone.WARN)
    "执行器熔断" -> StatusSpec("执行器熔断", Tone.ERR)
    "死信待重投" -> StatusSpec("死信待重投", Tone.ERR, solid = true)
    "未就绪" -> StatusSpec("未就绪", Tone.WARN)
    "执行中断" -> StatusSpec("执行中断", Tone.ERR)
    "已暂停" -> StatusSpec("已暂停", Tone.WARN)
    "待启动" -> StatusSpec("待启动", Tone.INFO)
    "待分派" -> StatusSpec("待分派", Tone.NEU)
    "已通过" -> StatusSpec("已通过", Tone.OK)
    "已打回" -> StatusSpec("已打回", Tone.ERR)
    else -> StatusSpec(waitingOn ?: "未知", Tone.NEU)
}

private val waitingActionLabels = mapOf(
    "pause" to "暂停排队",
    "cancel" to "终止任务",
    "resume" to "继续执行",
    "retry" to "重试执行",
    "switch_assignee" to "切换执行者",
    "switch_node" to "切换节点",
    "requeue" to "死信重投",
    "approve_gate" to "通过门禁",
    "deny_gate" to "拒绝门禁",
    "reconcile" to "处理对账",
    "resolve" to "提交裁决",
    "dispatch" to "开始执行",
    "assign" to "保存指派",
    "edit" to "补齐任务资料",
    "approve" to "验收通过",
    "reject" to "打回重做",
    "review" to "完成审查"
)

internal fun formatWaitingHint(recoveryMode: String?, nextCheckAt: String?, actions: List<String>): String {
    val actionLabels = actions.map { waitingActionLabels[it] ?: it }.filter { it.isNotBlank() }
    val next = nextCheckAt?.let { " · 下次评估 ${localTime(it)}" }.orEmpty()
    return when (recoveryMode) {
        "automatic" -> "恢复条件：系统会在条件满足后自动重试$next"
        "automatic_or_manual" -> "恢复条件：系统自动重试，也可${actionLabels.joinToString("、").ifBlank { "手动处理" }}$next"
        else -> if (actionLabels.isNotEmpty()) "下一步：${actionLabels.joinToString("、")}$next" else ""
    }
}

internal fun waitingHint(task: org.json.JSONObject): String {
    val actions = task.optJSONArray("allowed_actions")
        ?.let { array -> (0 until array.length()).map { array.optString(it) } }
        .orEmpty()
    return formatWaitingHint(task.nullableString("recovery_mode"), task.nullableString("next_check_at"), actions)
}

fun formatDurationSeconds(seconds: Long?): String {
    if (seconds == null || seconds < 0) return "未启动"
    if (seconds < 60) return "${seconds}s"
    val m = seconds / 60
    val s = seconds % 60
    if (m < 60) return if (s > 0) "${m}m ${s}s" else "${m}m"
    return "${m / 60}h ${m % 60}m"
}

fun agentInitials(id: String) = when (id) {
    "alice", "remote" -> "远"
    "whale", "dsh" -> "D"
    "antigravity" -> "A"
    "dot" -> "Cx"
    "codex", "codex-plan", "codex-review" -> "Cx"
    "gemini", "gemini-plan" -> "G"
    "claude", "claude-plan" -> "C"
    "grok" -> "X"
    "cloudbase-image" -> "混"
    else -> "—"
}

private val ruleObjRegex = Regex("""\{"priority":(\d+),"provider":"([^"]+)","model":"([^"]+)"[^}]*"rule":"([^"]+)"\}""")
private val codeFieldRegex = Regex(""""code"\s*:\s*(?:"([^"]+)"|null)""")

fun ruleCnLabel(rule: String): String = when (rule) {
    "EARLIEST_ACTIVE_BATCH" -> "临期批次优先"
    "SUBSCRIPTION_UPGRADE" -> "充裕窗口升档"
    "ROLE_BASELINE" -> "常规健康基线"
    "BALANCE_GUARD_NO_UPGRADE" -> "余额上限保护"
    "WINDOW_PROTECTION" -> "短窗<20%保护"
    "STALE_QUOTA" -> "读数陈旧"
    "UNKNOWN_QUOTA" -> "额度未知"
    "BALANCE_CONFIRMATION_REQUIRED" -> "低于\$5需确认"
    "ADMISSION_OR_HEALTH_FAILED" -> "未准入或限流冷却"
    "DAILY_RATE_LIMIT_QUARANTINE" -> "今日限流/报错已避让"
    "BLOCKED_DAILY_QUARANTINE" -> "今日可用线路均已避让"
    else -> rule
}

fun summarizeTimelineDetail(event: String, detail: String): String {
    val raw = detail.trim()
    if (raw.isEmpty()) return ""
    if (raw.startsWith("{") && (event == "推荐路线" || event == "拒绝派单") && raw.contains("\"rules\"")) {
        val matches = ruleObjRegex.findAll(raw).map { m ->
            Triple(m.groupValues[1].toIntOrNull() ?: 0, "${m.groupValues[2]}/${m.groupValues[3]}", m.groupValues[4])
        }.toList()
        if (matches.isNotEmpty()) {
            val passed = matches.filter { it.first >= 4 }
            val providers = matches.map { it.second.substringBefore('/') }.toSet()
            return if (passed.isNotEmpty()) {
                val top = matches.firstOrNull { it.first == 5 } ?: passed.first()
                "优选候选：${top.second}（${ruleCnLabel(top.third)} · 核验 ${providers.size} 渠道 / ${passed.size} 可用模型）"
            } else {
                val code = codeFieldRegex.find(raw)?.groupValues?.getOrNull(1)?.takeIf { it.isNotEmpty() } ?: "无可用路线"
                val skip = setOf("VERIFIED_ALLOWLIST_AND_QUOTA", "ADMITTED_AND_HEALTHY", "WINDOWS_VERIFIED", "ROLE_BASELINE", "UPGRADE_CANDIDATE")
                val blocked = LinkedHashMap<String, String>()
                for ((_, pm, rule) in matches) {
                    val p = pm.substringBefore('/')
                    if (rule !in skip && p !in blocked) blocked[p] = ruleCnLabel(rule)
                }
                val tail = blocked.entries.take(4).joinToString("，") { "${it.key}:${it.value}" }
                "门禁拦截（$code）" + if (tail.isNotEmpty()) " · $tail" else ""
            }
        }
    }
    return raw
}

val EAST8_ZONE: ZoneId = ZoneId.of("Asia/Shanghai")
private val east8MillisFmt: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS").withZone(EAST8_ZONE)
private val isoTimestampInline = Regex("""\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})""")
private val logTimePrefix = Regex("""^(\d{4}-\d{2}-\d{2}T\S+|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?|\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)\s+(.*)$""")

/** Converts ISO-8601 timestamps into East-8 (Asia/Shanghai) `yyyy-MM-dd HH:mm:ss.SSS`. */
fun formatEast8Millis(ts: String): String =
    runCatching { east8MillisFmt.format(Instant.parse(ts)) }
        .recoverCatching { east8MillisFmt.format(OffsetDateTime.parse(ts).toInstant()) }
        .getOrDefault(ts)

private fun replaceInlineIsoTimestamps(text: String): String =
    isoTimestampInline.replace(text) { formatEast8Millis(it.value) }

fun summarizeCardBlocker(detail: String, waitingOn: String? = null): String {
    val full = replaceInlineIsoTimestamps(detail.trim())
    if (full.isEmpty()) return ""
    val stopSwitch = full.contains("停止切换常规备选线路")
    if (Regex("""RATE_LIMIT|HTTP\s*429|rate\s*limit|触发限流|\b429\b""", RegexOption.IGNORE_CASE).containsMatchIn(full)) {
        val vendorMatch = Regex("""Magpie\s+HTTP\s+429[：:]\s*([^:：（(]+)""", RegexOption.IGNORE_CASE).find(full)
        var vendor = vendorMatch?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (vendor.isEmpty()) {
            vendor = when {
                Regex("""七牛|qnaigc""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "七牛云"
                Regex("""百炼|bailian|qwen-cn""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "百炼"
                Regex("""raccoon""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "小浣熊"
                Regex("""codearts""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "CodeArts"
                Regex("""codex""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "Codex"
                Regex("""antigravity|claude|gemini""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> "Antigravity"
                else -> ""
            }
        }
        val metric = when {
            Regex("""\bRPM\b""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> " (RPM)"
            Regex("""\bTPM\b""", RegexOption.IGNORE_CASE).containsMatchIn(full) -> " (TPM)"
            else -> ""
        }
        val head = if (vendor.isNotEmpty()) "${vendor}触发 429 速率限制$metric" else "上游触发 429 速率限制$metric"
        return if (stopSwitch) "$head · 临期线路已停切备选" else head
    }
    var clean = full
        .replace(Regex("""^(?:DSH|Codex|Antigravity|Grok)\s*未完成[：:]\s*""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""^dsh:\s*""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""\{[^{}]*"message"\s*:\s*"([^"]+)"[^{}]*\}"""), "$1")
        .replace(Regex("""\(\s*request_id\s*:\s*[^)]+\)""", RegexOption.IGNORE_CASE), "")
        .replace(Regex("""（临期快消目标线路\s+([^\s）]+)\s+受限或异常，已按策略停止切换常规备选线路）"""), " · 临期线路已停切备选")
        .replace(Regex("""\s+"""), " ")
        .trim()
    if (clean.length > 58) clean = clean.take(57) + "…"
    return clean
}

data class CodexLiveStatus(
    val sessionId: String?,
    val round: Int,
    val limit: Int,
    val finished: Boolean,
    val latestAction: String
)

private val codexStartRegex = Regex("""^开始\s+codex\s+([0-9a-f-]{8,})$""", RegexOption.IGNORE_CASE)
private val codexReqRegex = Regex("""^正在提交\s+Codex\s+模型请求\s+(\d+)/(\d+)$""", RegexOption.IGNORE_CASE)
private val codexStartAnyRegex = Regex("""开始\s+codex\s+([0-9a-f-]{8,})""", RegexOption.IGNORE_CASE)
private val codexReqAnyRegex = Regex("""正在提交\s+Codex\s+模型请求\s+(\d+)/(\d+)""", RegexOption.IGNORE_CASE)
private val codexStepAnyRegex = Regex("""\[第\s*\d+\s*轮\]\s*(\[(?:进展|修改文件|执行命令|调用工具|思考)\]\s*[^\r\n]+)""")

fun parseCodexLiveStatus(log: String): CodexLiveStatus? {
    if (log.isBlank()) return null
    val startMatch = codexStartAnyRegex.find(log)
    val reqMatches = codexReqAnyRegex.findAll(log).toList()
    if (startMatch == null && reqMatches.isEmpty()) return null
    val lastReq = reqMatches.lastOrNull()
    val round = lastReq?.groupValues?.getOrNull(1)?.toIntOrNull() ?: 0
    val limit = lastReq?.groupValues?.getOrNull(2)?.toIntOrNull() ?: 160
    val finished = log.contains("Codex 已返回最终回执")
    val lastStep = codexStepAnyRegex.findAll(log).lastOrNull()?.groupValues?.getOrNull(1)
    val action = when {
        finished -> "✓ 已生成最终回执 REPLY.md"
        lastStep != null -> lastStep
        round > 0 -> "已完成 ${(round - 1).coerceAtLeast(0)} 轮分析与工具交互，正在进行第 $round 轮推理…"
        else -> "正在初始化受控沙箱环境…"
    }
    return CodexLiveStatus(
        sessionId = startMatch?.groupValues?.getOrNull(1)?.take(8),
        round = round,
        limit = limit,
        finished = finished,
        latestAction = action
    )
}

fun compressExecutionLog(log: String): String {
    if (log.isBlank()) return "暂无执行日志"
    data class Entry(
        var ts: String,
        var core: String,
        val extra: MutableList<String> = mutableListOf(),
        var repeat: Int = 0,
        var codexStartRound: Int = 0,
        var codexEndRound: Int = 0,
        var codexLimit: Int = 0,
        var codexCount: Int = 0
    )
    val entries = mutableListOf<Entry>()
    for (rawLine in log.replace("\r\n", "\n").split('\n')) {
        if (rawLine.isBlank() && entries.isEmpty()) continue
        val m = logTimePrefix.find(rawLine)
        if (m != null) {
            val ts = formatEast8Millis(m.groupValues[1])
            var core = replaceInlineIsoTimestamps(m.groupValues[2]).trim()
            codexStartRegex.find(core)?.let { sm ->
                core = "🚀 启动 Codex 受控执行会话（#${sm.groupValues[1].take(8)}）"
            }
            val rm = codexReqRegex.find(core)
            val prev = entries.lastOrNull()
            if (rm != null) {
                val rNum = rm.groupValues[1].toIntOrNull() ?: 0
                val rLim = rm.groupValues[2].toIntOrNull() ?: 160
                if (prev != null && prev.codexCount > 0 && prev.codexLimit == rLim && prev.extra.isEmpty()) {
                    prev.ts = ts
                    prev.codexEndRound = rNum
                    prev.codexCount++
                } else {
                    entries += Entry(
                        ts = ts,
                        core = core,
                        codexStartRound = rNum,
                        codexEndRound = rNum,
                        codexLimit = rLim,
                        codexCount = 1
                    )
                }
            } else if (prev != null && prev.codexCount == 0 && core.isNotEmpty() && core == prev.core && prev.extra.isEmpty()) {
                prev.ts = ts
                prev.repeat++
            } else {
                entries += Entry(ts = ts, core = core)
            }
        } else if (rawLine.isNotBlank()) {
            val clean = replaceInlineIsoTimestamps(rawLine)
            if (entries.isNotEmpty()) entries.last().extra += clean else entries += Entry(ts = "", core = clean)
        }
    }
    if (entries.isEmpty()) return "暂无执行日志"
    return entries.asReversed().joinToString("\n") { e ->
        val displayCore = if (e.codexCount > 0) {
            if (e.codexCount > 1) {
                "⚡ Codex 多轮推理与沙箱工具调用中 · 第 ${e.codexEndRound}/${e.codexLimit} 轮（前序第 ${e.codexStartRound}~${e.codexEndRound - 1} 轮连续请求已自动折叠）"
            } else {
                "[第 ${e.codexEndRound}/${e.codexLimit} 轮] 提交 Codex 模型推理请求"
            }
        } else e.core
        val headBase = if (e.ts.isNotEmpty()) "${e.ts} $displayCore" else displayCore
        val suffix = if (e.repeat > 0) "  …（连续相同输出折叠 ${e.repeat} 行）" else ""
        if (e.extra.isEmpty()) headBase + suffix
        else (listOf(headBase + suffix) + e.extra.map { "  $it" }).joinToString("\n")
    }
}

fun reverseProgressMarkdown(md: String): String {
    val src = md.trim()
    if (src.isEmpty()) return ""
    val lines = src.replace("\r\n", "\n").split('\n')
    var header = ""
    var i = 0
    while (i < lines.size && lines[i].isBlank()) i++
    if (i < lines.size && lines[i].trim().startsWith("# ")) {
        header = lines[i].trim()
        i++
    }
    val blocks = mutableListOf<MutableList<String>>()
    for (idx in i until lines.size) {
        val ln = lines[idx]
        if (ln.isBlank()) continue
        if (Regex("""^([-*+]|\d+[.)])\s+.*""").matches(ln) || Regex("""^#{2,4}\s+.*""").matches(ln) || blocks.isEmpty()) {
            blocks += mutableListOf(ln)
        } else {
            blocks.last() += ln
        }
    }
    if (blocks.size <= 1) return src
    val body = blocks.asReversed().joinToString("\n") { it.joinToString("\n") }
    return if (header.isNotEmpty()) "$header\n\n$body" else body
}
