package local.agentconsole

import org.json.JSONObject

internal enum class JarvisTaskStatus(val raw: String, val label: String) {
    CREATED("created", "已创建"),
    ROUTED("routed", "已路由"),
    RUNNING("running", "执行中"),
    AWAITING_CONFIRMATION("awaiting_confirmation", "等待确认"),
    COMPLETED("completed", "已完成"),
    FAILED("failed", "已失败"),
    CANCELLED("cancelled", "已取消"),
    UNKNOWN("unknown", "未知");

    val isActive: Boolean get() = this == CREATED || this == ROUTED || this == RUNNING
    val isTerminal: Boolean get() = this == COMPLETED || this == FAILED || this == CANCELLED

    companion object {
        fun fromRaw(raw: String?): JarvisTaskStatus =
            entries.firstOrNull { it.raw == raw } ?: UNKNOWN
    }
}

internal data class JarvisCloudEgress(
    val willSendToCloud: Boolean,
    val containsSensitiveData: Boolean,
    val targetProvider: String?,
    val targetModel: String?,
    val disclosureBanner: String?,
    val localFallbackAvailable: Boolean
)

internal data class JarvisRoutingDecision(
    val taskType: String,
    val targetExecutor: String,
    val reasonText: String,
    val manualOverride: Boolean,
    val orchestrationMode: String,
    val cloudEgress: JarvisCloudEgress?
)

internal data class JarvisActionScope(
    val capabilityId: String,
    val targets: List<String>,
    val summary: String,
    val irreversible: Boolean,
    val estimatedCostUsd: Double
)

internal data class JarvisPendingConfirmation(
    val confirmationId: String,
    val stepId: String,
    val riskLevel: String,
    val targetDeviceId: String,
    val actionScope: JarvisActionScope,
    val actionScopeSha256: String,
    val expiresAt: String,
    val failClosed: Boolean
)

internal data class JarvisRetryOption(
    val actionId: String,
    val label: String,
    val targetExecutor: String?,
    val mode: String
)

internal data class JarvisFailureInfo(
    val category: String,
    val code: String,
    val reasonText: String,
    val retryOptions: List<JarvisRetryOption>
)

internal data class JarvisQuotaUsage(
    val poolName: String,
    val inputTokens: Int,
    val outputTokens: Int,
    val estimatedCostUsd: Double,
    val quotaPctDelta: Double,
    val durationMs: Int
)

internal data class JarvisOrchestrationParticipant(
    val participantId: String,
    val role: String,
    val executorId: String,
    val channel: String,
    val status: JarvisTaskStatus,
    val durationMs: Int,
    val tokens: Int,
    val errorCode: String?,
    val outputRef: String?
)

internal data class JarvisComparisonRow(
    val dimension: String,
    val positions: Map<String, String>,
    val consensus: Boolean,
    val recommendation: String?
)

internal data class JarvisOrchestrationFallback(
    val degraded: Boolean,
    val timeoutSeconds: Int,
    val completedCount: Int,
    val totalCount: Int,
    val statusBanner: String,
    val fallbackExecutor: String?,
    val availableActions: List<String>
)

internal data class JarvisOrchestrationView(
    val mode: String,
    val isolationVerified: Boolean,
    val isolationBadgeText: String,
    val participants: List<JarvisOrchestrationParticipant>,
    val consensusPoints: List<String>,
    val divergenceMatrix: List<JarvisComparisonRow>,
    val rawOutputsExpandable: Boolean,
    val fallbackState: JarvisOrchestrationFallback
)

internal data class JarvisAttachmentMeta(
    val id: String,
    val kind: String,
    val sha256: String,
    val sizeBytes: Int,
    val storageRef: String,
    val mimeType: String,
    val exifStripped: Boolean
)

internal data class JarvisTask(
    val taskId: String,
    val idempotencyKey: String,
    val seq: Int,
    val status: JarvisTaskStatus,
    val hubStatus: String,
    val originalPrompt: String,
    val sourceSurface: String,
    val attachments: List<JarvisAttachmentMeta>,
    val routingDecision: JarvisRoutingDecision?,
    val summaryMarkdown: String?,
    val reversibleSnapshotId: String?,
    val quotaUsage: JarvisQuotaUsage,
    val failureInfo: JarvisFailureInfo?,
    val pendingConfirmation: JarvisPendingConfirmation?,
    val orchestrationView: JarvisOrchestrationView?,
    val createdAt: String,
    val updatedAt: String,
    val externalConversationId: String? = null
) {
    val conversationKey: String
        get() = externalConversationId?.takeIf { it.isNotBlank() } ?: taskId
}

internal data class JarvisConversationListItem(
    val conversationId: String,
    val hubTaskId: String? = null,
    val title: String,
    val turnCount: Int = 1,
    val latestSeq: Int = 0,
    val latestTaskId: String? = null,
    val status: JarvisTaskStatus = JarvisTaskStatus.COMPLETED,
    val sourceSurface: String = "mac",
    val executorId: String? = null,
    val hasSvg: Boolean = false,
    val hasArtifact: Boolean = false,
    val updatedAt: String? = null
) {
    val needsConfirmation: Boolean get() = status == JarvisTaskStatus.AWAITING_CONFIRMATION
    val hasActive: Boolean get() = status.isActive
}

internal data class JarvisConversationsSnapshot(
    val epoch: String,
    val seq: Int,
    val totalConversations: Int,
    val activeCount: Int,
    val awaitingConfirmationCount: Int,
    val tightestQuotaPct: Double?,
    val conversations: List<JarvisConversationListItem>,
    val hubConversationLinks: Map<String, String> = emptyMap()
)

internal data class JarvisStateSnapshot(
    val epoch: String,
    val seq: Int,
    val totalCount: Int,
    val activeCount: Int,
    val awaitingConfirmationCount: Int,
    val tightestQuotaPct: Double?,
    val tasks: List<JarvisTask>,
    val conversations: List<JarvisConversationListItem> = emptyList(),
    val loadedConversationSeqs: Map<String, Int> = emptyMap()
) {
    fun mergeCompactConversations(
        compact: JarvisConversationsSnapshot,
        resetLoaded: Boolean = false
    ): JarvisStateSnapshot {
        val serverIds = compact.conversations.mapTo(HashSet()) { it.conversationId }
        val newerLocal = conversations.filter { it.conversationId !in serverIds && it.latestSeq > compact.seq }
        val mergedConvs = (compact.conversations + newerLocal).sortedByDescending { it.latestSeq }
        return JarvisStateSnapshot(
            epoch = compact.epoch.ifBlank { epoch },
            seq = maxOf(seq, compact.seq),
            totalCount = maxOf(compact.totalConversations, mergedConvs.size),
            activeCount = compact.activeCount,
            awaitingConfirmationCount = compact.awaitingConfirmationCount,
            tightestQuotaPct = compact.tightestQuotaPct ?: tightestQuotaPct,
            tasks = tasks,
            conversations = mergedConvs,
            loadedConversationSeqs = if (resetLoaded) emptyMap() else loadedConversationSeqs
        )
    }

    fun mergeConversationTurns(
        conversationId: String,
        turns: List<JarvisTask>,
        fetchedSeq: Int? = null
    ): JarvisStateSnapshot {
        val nextTasks = (turns + tasks.filterNot { it.conversationKey == conversationId })
            .sortedByDescending { it.seq }
        val maxTurnSeq = maxOf(fetchedSeq ?: 0, turns.maxOfOrNull { it.seq } ?: 0)
        val nextLoaded = loadedConversationSeqs + (conversationId to maxTurnSeq)
        val nextConvs = if (turns.isEmpty()) {
            conversations
        } else {
            val asc = turns.sortedBy { it.seq }
            val latest = asc.last()
            val status = when {
                asc.any { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION } -> JarvisTaskStatus.AWAITING_CONFIRMATION
                asc.any { it.status.isActive } -> JarvisTaskStatus.RUNNING
                else -> latest.status
            }
            val existing = conversations.firstOrNull { it.conversationId == conversationId }
            val hasSvg = (existing?.hasSvg == true) || asc.any { it.summaryMarkdown?.contains("<svg", ignoreCase = true) == true }
            val hasArtifact = hasSvg || (existing?.hasArtifact == true) || asc.any {
                val md = it.summaryMarkdown.orEmpty()
                md.contains("```html", ignoreCase = true) || md.contains("```mermaid", ignoreCase = true) || md.contains("```svg", ignoreCase = true)
            }
            val updated = JarvisConversationListItem(
                conversationId = conversationId,
                hubTaskId = existing?.hubTaskId,
                title = existing?.title ?: clipJarvisTitle(asc.first().originalPrompt),
                turnCount = asc.size,
                latestSeq = maxOf(existing?.latestSeq ?: 0, latest.seq),
                latestTaskId = latest.taskId,
                status = status,
                sourceSurface = latest.sourceSurface,
                executorId = latest.routingDecision?.targetExecutor ?: existing?.executorId,
                hasSvg = hasSvg,
                hasArtifact = hasArtifact,
                updatedAt = latest.updatedAt.ifBlank { existing?.updatedAt }
            )
            (listOf(updated) + conversations.filterNot { it.conversationId == conversationId })
                .sortedByDescending { it.latestSeq }
        }
        val unloadedConvs = nextConvs.filter { it.conversationId !in nextLoaded }
        val nextActive = nextTasks.count { it.status.isActive } + unloadedConvs.count { it.status.isActive }
        val nextAwaiting = nextTasks.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION } +
            unloadedConvs.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }
        return JarvisStateSnapshot(
            epoch = epoch,
            seq = maxOf(seq, maxTurnSeq),
            totalCount = maxOf(totalCount, nextConvs.size, nextTasks.size),
            activeCount = nextActive,
            awaitingConfirmationCount = nextAwaiting,
            tightestQuotaPct = tightestQuotaPct,
            tasks = nextTasks,
            conversations = nextConvs,
            loadedConversationSeqs = nextLoaded
        )
    }

    fun upsertTask(task: JarvisTask): JarvisStateSnapshot {
        val convId = task.conversationKey
        val nextTasks = (listOf(task) + tasks.filterNot { it.taskId == task.taskId })
            .sortedByDescending { it.seq }
        val convTurns = nextTasks.filter { it.conversationKey == convId }.sortedBy { it.seq }
        val existing = conversations.firstOrNull { it.conversationId == convId }
        val latest = convTurns.lastOrNull() ?: task
        val nextStatus = when {
            convTurns.any { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION } -> JarvisTaskStatus.AWAITING_CONFIRMATION
            convTurns.any { it.status.isActive } -> JarvisTaskStatus.RUNNING
            else -> latest.status
        }
        val hasSvg = (existing?.hasSvg == true) || (task.summaryMarkdown?.contains("<svg", ignoreCase = true) == true)
        val hasArtifact = hasSvg || (existing?.hasArtifact == true) || run {
            val md = task.summaryMarkdown.orEmpty()
            md.contains("```html", ignoreCase = true) || md.contains("```mermaid", ignoreCase = true) || md.contains("```svg", ignoreCase = true)
        }
        val updatedItem = JarvisConversationListItem(
            conversationId = convId,
            hubTaskId = existing?.hubTaskId,
            title = existing?.title ?: clipJarvisTitle(convTurns.firstOrNull()?.originalPrompt ?: task.originalPrompt),
            turnCount = maxOf(existing?.turnCount ?: 0, convTurns.size),
            latestSeq = maxOf(existing?.latestSeq ?: 0, task.seq),
            latestTaskId = if (task.seq >= (existing?.latestSeq ?: 0)) task.taskId else existing?.latestTaskId ?: task.taskId,
            status = nextStatus,
            sourceSurface = latest.sourceSurface,
            executorId = task.routingDecision?.targetExecutor ?: existing?.executorId,
            hasSvg = hasSvg,
            hasArtifact = hasArtifact,
            updatedAt = task.updatedAt.ifBlank { existing?.updatedAt }
        )
        val nextConvs = (listOf(updatedItem) + conversations.filterNot { it.conversationId == convId })
            .sortedByDescending { it.latestSeq }
        val nextLoaded = when {
            convId in loadedConversationSeqs -> loadedConversationSeqs + (convId to maxOf(loadedConversationSeqs[convId] ?: 0, task.seq))
            existing == null -> loadedConversationSeqs + (convId to task.seq)
            else -> loadedConversationSeqs
        }
        val unloadedConvs = nextConvs.filter { it.conversationId !in nextLoaded }
        val nextActive = nextTasks.count { it.status.isActive } + unloadedConvs.count { it.status.isActive }
        val nextAwaiting = nextTasks.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION } +
            unloadedConvs.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }
        return JarvisStateSnapshot(
            epoch = epoch,
            seq = maxOf(seq, task.seq),
            totalCount = maxOf(totalCount, nextConvs.size, nextTasks.size),
            activeCount = nextActive,
            awaitingConfirmationCount = nextAwaiting,
            tightestQuotaPct = tightestQuotaPct,
            tasks = nextTasks,
            conversations = nextConvs,
            loadedConversationSeqs = nextLoaded
        )
    }

    companion object {
        fun fromCompact(compact: JarvisConversationsSnapshot): JarvisStateSnapshot =
            JarvisStateSnapshot(
                epoch = compact.epoch,
                seq = compact.seq,
                totalCount = compact.totalConversations,
                activeCount = compact.activeCount,
                awaitingConfirmationCount = compact.awaitingConfirmationCount,
                tightestQuotaPct = compact.tightestQuotaPct,
                tasks = emptyList(),
                conversations = compact.conversations,
                loadedConversationSeqs = emptyMap()
            )
    }
}

internal fun clipJarvisTitle(raw: String, maxChars: Int = 44): String {
    val clean = raw.replace(Regex("\\s+"), " ").trim()
    if (clean.isBlank()) return "未命名对话"
    return if (clean.length > maxChars) clean.take(maxChars) + "…" else clean
}

internal data class JarvisParticipantStream(
    val participantId: String,
    val role: String,
    val executor: String,
    val text: String,
    val stepText: String
)

internal data class JarvisStreamState(
    val taskId: String,
    val partialReply: String = "",
    val stepText: String = "正在回复…",
    val participants: Map<String, JarvisParticipantStream> = emptyMap()
)

internal data class JarvisEventFrame(
    val seq: Int,
    val epoch: String,
    val eventType: String,
    val taskId: String?,
    val task: JarvisTask?,
    val streaming: Boolean = false,
    val delta: String? = null,
    val offset: Int? = null,
    val isReset: Boolean = false,
    val partialReply: String? = null,
    val stepText: String? = null,
    val participantId: String? = null,
    val participantRole: String? = null,
    val participantExecutor: String? = null
)

internal object JarvisStreamReducer {
    private val terminalEventTypes = setOf("task.completed", "task.failed", "task.cancelled")

    fun isTerminalEvent(frame: JarvisEventFrame): Boolean {
        if (frame.task != null) return frame.task.status.isTerminal
        return frame.eventType in terminalEventTypes
    }

    fun applyDelta(
        existing: String,
        delta: String?,
        offset: Int?,
        isReset: Boolean,
        fallbackPartial: String?
    ): String {
        if (isReset) {
            if (!delta.isNullOrEmpty()) return delta
            return fallbackPartial.orEmpty()
        }
        if (!delta.isNullOrEmpty()) {
            if (offset != null && offset >= 0) {
                if (offset == existing.length) return existing + delta
                if (offset < existing.length) return existing.substring(0, offset) + delta
            }
            return existing + delta
        }
        if (!fallbackPartial.isNullOrEmpty()) return fallbackPartial
        return existing
    }

    fun applyFrame(
        current: Map<String, JarvisStreamState>,
        frame: JarvisEventFrame,
        terminalTaskIds: Set<String> = emptySet()
    ): Map<String, JarvisStreamState> {
        val tid = frame.taskId?.takeIf { it.isNotBlank() }
            ?: frame.task?.taskId?.takeIf { it.isNotBlank() }
            ?: return current
        if (!frame.streaming) {
            val task = frame.task
            if ((task != null && !task.status.isActive) || isTerminalEvent(frame)) {
                return if (current.containsKey(tid)) current - tid else current
            }
            return current
        }
        if (tid in terminalTaskIds) {
            return if (current.containsKey(tid)) current - tid else current
        }

        val prev = current[tid] ?: JarvisStreamState(taskId = tid)
        val nextStep = frame.stepText?.takeIf { it.isNotBlank() } ?: prev.stepText
        val pid = frame.participantId?.takeIf { it.isNotBlank() }
        val nextState = if (pid != null) {
            val oldP = prev.participants[pid]
            val updatedText = applyDelta(
                existing = oldP?.text.orEmpty(),
                delta = frame.delta,
                offset = frame.offset,
                isReset = frame.isReset,
                fallbackPartial = frame.partialReply
            )
            val updatedP = JarvisParticipantStream(
                participantId = pid,
                role = frame.participantRole?.takeIf { it.isNotBlank() } ?: oldP?.role ?: "方案",
                executor = frame.participantExecutor?.takeIf { it.isNotBlank() } ?: oldP?.executor ?: pid,
                text = updatedText,
                stepText = nextStep
            )
            prev.copy(
                stepText = nextStep,
                participants = prev.participants + (pid to updatedP)
            )
        } else {
            val updatedReply = applyDelta(
                existing = prev.partialReply,
                delta = frame.delta,
                offset = frame.offset,
                isReset = frame.isReset,
                fallbackPartial = frame.partialReply
            )
            prev.copy(
                partialReply = updatedReply,
                stepText = nextStep
            )
        }
        return current + (tid to nextState)
    }
}

internal data class JarvisRawOutputItem(
    val participantId: String,
    val role: String,
    val executorId: String,
    val status: String,
    val content: String
)

internal object JarvisParser {
    private fun Any?.asInt(default: Int = 0): Int = when (this) {
        is Number -> this.toInt()
        is String -> this.toIntOrNull() ?: default
        else -> default
    }

    private fun Any?.asDouble(default: Double = 0.0): Double = when (this) {
        is Number -> this.toDouble()
        is String -> this.toDoubleOrNull() ?: default
        else -> default
    }

    private fun Any?.asBool(default: Boolean = false): Boolean = when (this) {
        is Boolean -> this
        is String -> this.equals("true", ignoreCase = true)
        else -> default
    }

    @Suppress("UNCHECKED_CAST")
    private fun Any?.asMap(): Map<String, Any?>? = this as? Map<String, Any?>

    @Suppress("UNCHECKED_CAST")
    private fun Any?.asList(): List<Any?> = this as? List<Any?> ?: emptyList()

    private fun Any?.asStr(): String? = (this as? String)?.takeIf { it.isNotEmpty() }

    fun parseState(json: JSONObject): JarvisStateSnapshot = parseStateFromMap(json.dashboardJson())

    fun parseStateFromMap(map: Map<String, Any?>): JarvisStateSnapshot {
        val counts = map["counts"].asMap().orEmpty()
        val quotas = map["quotas"].asMap()
        val tasks = map["tasks"].asList().mapNotNull { it.asMap()?.let(::parseTaskFromMap) }
        val grouped = tasks.groupBy { it.conversationKey }
        val convItems = grouped.map { (convId, list) ->
            val asc = list.sortedBy { it.seq }
            val latest = asc.last()
            val status = when {
                asc.any { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION } -> JarvisTaskStatus.AWAITING_CONFIRMATION
                asc.any { it.status.isActive } -> JarvisTaskStatus.RUNNING
                else -> latest.status
            }
            val hasSvg = asc.any { it.summaryMarkdown?.contains("<svg", ignoreCase = true) == true }
            val hasArtifact = hasSvg || asc.any {
                val md = it.summaryMarkdown.orEmpty()
                md.contains("```html", ignoreCase = true) || md.contains("```mermaid", ignoreCase = true) || md.contains("```svg", ignoreCase = true)
            }
            JarvisConversationListItem(
                conversationId = convId,
                title = clipJarvisTitle(asc.first().originalPrompt),
                turnCount = asc.size,
                latestSeq = latest.seq,
                latestTaskId = latest.taskId,
                status = status,
                sourceSurface = latest.sourceSurface,
                executorId = latest.routingDecision?.targetExecutor,
                hasSvg = hasSvg,
                hasArtifact = hasArtifact,
                updatedAt = latest.updatedAt.ifBlank { latest.createdAt }
            )
        }.sortedByDescending { it.latestSeq }
        val loadedSeqs = convItems.associate { it.conversationId to it.latestSeq }
        return JarvisStateSnapshot(
            epoch = map["epoch"].asStr().orEmpty(),
            seq = map["seq"].asInt(0),
            totalCount = counts["total"].asInt(tasks.size),
            activeCount = counts["active"].asInt(tasks.count { it.status.isActive }),
            awaitingConfirmationCount = counts["awaiting_confirmation"].asInt(tasks.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }),
            tightestQuotaPct = (quotas?.get("tightest_remaining_pct") as? Number)?.toDouble(),
            tasks = tasks,
            conversations = convItems,
            loadedConversationSeqs = loadedSeqs
        )
    }

    fun parseConversationListItemFromMap(map: Map<String, Any?>): JarvisConversationListItem {
        val convId = map["conversation_id"].asStr().orEmpty()
        val rawTitle = map["title"].asStr().orEmpty()
        return JarvisConversationListItem(
            conversationId = convId,
            hubTaskId = map["hub_task_id"].asStr(),
            title = clipJarvisTitle(rawTitle),
            turnCount = map["turn_count"].asInt(1).coerceAtLeast(1),
            latestSeq = map["latest_seq"].asInt(0),
            latestTaskId = map["latest_task_id"].asStr(),
            status = JarvisTaskStatus.fromRaw(map["status"].asStr()),
            sourceSurface = map["source_surface"].asStr() ?: "mac",
            executorId = map["executor_id"].asStr(),
            hasSvg = map["has_svg"].asBool(false),
            hasArtifact = map["has_artifact"].asBool(false),
            updatedAt = map["updated_at"].asStr()
        )
    }

    fun parseConversations(json: JSONObject): JarvisConversationsSnapshot =
        parseConversationsFromMap(json.dashboardJson())

    fun parseConversationsFromMap(map: Map<String, Any?>): JarvisConversationsSnapshot {
        val counts = map["counts"].asMap()
        val quotas = map["quotas"].asMap()
        val links = map["hub_conversation_links"].asMap().orEmpty()
            .mapNotNull { (k, v) ->
                val s = v.asStr()
                if (k.isNotBlank() && s != null) k to s else null
            }.toMap()
        val items = map["conversations"].asList()
            .mapNotNull { it.asMap()?.let(::parseConversationListItemFromMap) }
            .filter { it.conversationId.isNotBlank() }
            .map { item ->
                if (item.hubTaskId == null && links.containsKey(item.conversationId)) {
                    item.copy(hubTaskId = links[item.conversationId])
                } else item
            }
            .sortedByDescending { it.latestSeq }
        val activeFromCounts = counts?.get("active")?.let { if (it is Number || it is String) it.asInt(-1) else -1 }
            ?.takeIf { it >= 0 }
        val awaitingFromCounts = counts?.get("awaiting_confirmation")?.let { if (it is Number || it is String) it.asInt(-1) else -1 }
            ?.takeIf { it >= 0 }
        val tightest = (quotas?.get("tightest_remaining_pct") as? Number)?.toDouble()
            ?: (map["tightest_remaining_pct"] as? Number)?.toDouble()
        return JarvisConversationsSnapshot(
            epoch = map["epoch"].asStr().orEmpty(),
            seq = map["seq"].asInt(0),
            totalConversations = map["total_conversations"].asInt(items.size),
            activeCount = activeFromCounts ?: items.count { it.status.isActive },
            awaitingConfirmationCount = awaitingFromCounts ?: items.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION },
            tightestQuotaPct = tightest,
            conversations = items,
            hubConversationLinks = links
        )
    }

    fun parseConversationTurns(json: JSONObject): List<JarvisTask> =
        parseConversationTurnsFromMap(json.dashboardJson())

    fun parseConversationTurnsFromMap(map: Map<String, Any?>): List<JarvisTask> {
        val raw = map["turns"].asList().ifEmpty { map["tasks"].asList() }
        return raw.mapNotNull { it.asMap()?.let(::parseTaskFromMap) }.sortedBy { it.seq }
    }

    fun parseEventFrame(json: JSONObject): JarvisEventFrame = parseEventFrameFromMap(json.dashboardJson())

    fun parseEventFrameFromMap(map: Map<String, Any?>): JarvisEventFrame {
        val payload = map["payload"].asMap()
        val task = payload?.get("task").asMap()?.let(::parseTaskFromMap)
        val rawOffset = payload?.get("offset")
        val parsedOffset = when (rawOffset) {
            is Number -> rawOffset.toInt()
            is String -> rawOffset.toIntOrNull()
            else -> null
        }
        return JarvisEventFrame(
            seq = map["seq"].asInt(0),
            epoch = map["epoch"].asStr().orEmpty(),
            eventType = map["event_type"].asStr().orEmpty(),
            taskId = map["task_id"].asStr(),
            task = task,
            streaming = payload?.get("streaming").asBool(false),
            delta = payload?.get("delta") as? String,
            offset = parsedOffset,
            isReset = payload?.get("is_reset").asBool(false),
            partialReply = payload?.get("partial_reply") as? String,
            stepText = payload?.get("step_text").asStr(),
            participantId = payload?.get("participant_id").asStr(),
            participantRole = payload?.get("participant_role").asStr(),
            participantExecutor = payload?.get("participant_executor").asStr()
        )
    }

    fun parseTask(json: JSONObject): JarvisTask = parseTaskFromMap(json.dashboardJson())

    fun parseTaskFromMap(map: Map<String, Any?>): JarvisTask {
        val rdMap = map["routing_decision"].asMap()
        val rd = rdMap?.let { m ->
            val egMap = m["cloud_egress_disclosure"].asMap()
            val eg = egMap?.let { e ->
                JarvisCloudEgress(
                    willSendToCloud = e["will_send_to_cloud"].asBool(false),
                    containsSensitiveData = e["contains_sensitive_data"].asBool(false),
                    targetProvider = e["target_provider"].asStr(),
                    targetModel = e["target_model"].asStr(),
                    disclosureBanner = e["disclosure_banner"].asStr(),
                    localFallbackAvailable = e["local_fallback_available"].asBool(true)
                )
            }
            JarvisRoutingDecision(
                taskType = m["task_type"].asStr() ?: "simple_qa",
                targetExecutor = m["target_executor"].asStr() ?: "dsh",
                reasonText = m["reason_text"].asStr() ?: "",
                manualOverride = m["manual_override"].asBool(false),
                orchestrationMode = m["orchestration_mode"].asStr() ?: "none",
                cloudEgress = eg
            )
        }

        val pcMap = map["pending_confirmation"].asMap()
        val pc = pcMap?.let { p ->
            val sc = p["action_scope"].asMap().orEmpty()
            JarvisPendingConfirmation(
                confirmationId = p["confirmation_id"].asStr().orEmpty(),
                stepId = p["step_id"].asStr().orEmpty(),
                riskLevel = p["risk_level"].asStr() ?: "L2",
                targetDeviceId = p["target_device_id"].asStr() ?: "mac-primary",
                actionScope = JarvisActionScope(
                    capabilityId = sc["capability_id"].asStr().orEmpty(),
                    targets = sc["targets"].asList().mapNotNull { it?.toString() },
                    summary = sc["summary"].asStr().orEmpty(),
                    irreversible = sc["irreversible"].asBool(false),
                    estimatedCostUsd = sc["estimated_cost_usd"].asDouble(0.0)
                ),
                actionScopeSha256 = p["action_scope_sha256"].asStr().orEmpty(),
                expiresAt = p["expires_at"].asStr().orEmpty(),
                failClosed = p["fail_closed"].asBool(true)
            )
        }

        val fiMap = map["failure_info"].asMap()
        val fi = fiMap?.let { f ->
            val opts = f["retry_options"].asList().mapNotNull { o ->
                val om = o.asMap() ?: return@mapNotNull null
                JarvisRetryOption(
                    actionId = om["action_id"].asStr() ?: "retry_same",
                    label = om["label"].asStr() ?: "重试",
                    targetExecutor = om["target_executor"].asStr(),
                    mode = om["mode"].asStr() ?: "none"
                )
            }
            JarvisFailureInfo(
                category = f["category"].asStr() ?: "unknown",
                code = f["code"].asStr() ?: "FAILED",
                reasonText = f["reason_text"].asStr() ?: "",
                retryOptions = opts
            )
        }

        val ovMap = map["orchestration_view"].asMap()
        val ov = ovMap?.let(::parseOrchestrationViewFromMap)

        val frMap = map["final_result"].asMap()
        val qMap = map["quota_usage"].asMap().orEmpty()
        val atts = map["attachments"].asList().mapNotNull { a ->
            val am = a.asMap() ?: return@mapNotNull null
            JarvisAttachmentMeta(
                id = am["id"].asStr().orEmpty(),
                kind = am["kind"].asStr() ?: "file",
                sha256 = am["sha256"].asStr().orEmpty(),
                sizeBytes = am["size_bytes"].asInt(0),
                storageRef = am["storage_ref"].asStr().orEmpty(),
                mimeType = am["mime_type"].asStr() ?: "application/octet-stream",
                exifStripped = am["exif_stripped"].asBool(true)
            )
        }

        return JarvisTask(
            taskId = map["task_id"].asStr().orEmpty(),
            idempotencyKey = map["idempotency_key"].asStr().orEmpty(),
            seq = map["seq"].asInt(0),
            status = JarvisTaskStatus.fromRaw(map["status"].asStr()),
            hubStatus = map["hub_status"].asStr().orEmpty(),
            originalPrompt = map["original_prompt"].asStr().orEmpty(),
            sourceSurface = map["source_surface"].asStr() ?: "android",
            attachments = atts,
            routingDecision = rd,
            summaryMarkdown = frMap?.get("summary_markdown").asStr(),
            reversibleSnapshotId = frMap?.get("reversible_snapshot_id").asStr(),
            quotaUsage = JarvisQuotaUsage(
                poolName = qMap["pool_name"].asStr() ?: "none",
                inputTokens = qMap["input_tokens"].asInt(0),
                outputTokens = qMap["output_tokens"].asInt(0),
                estimatedCostUsd = qMap["estimated_cost_usd"].asDouble(0.0),
                quotaPctDelta = qMap["quota_pct_delta"].asDouble(0.0),
                durationMs = qMap["duration_ms"].asInt(0)
            ),
            failureInfo = fi,
            pendingConfirmation = pc,
            orchestrationView = ov,
            createdAt = map["created_at"].asStr().orEmpty(),
            updatedAt = map["updated_at"].asStr().orEmpty(),
            externalConversationId = map["external_conversation_id"].asStr()
        )
    }

    fun parseOrchestrationViewFromMap(o: Map<String, Any?>): JarvisOrchestrationView {
        val participants = o["participants"].asList().mapNotNull { p ->
            val pm = p.asMap() ?: return@mapNotNull null
            val pq = pm["quota_usage"].asMap()
            JarvisOrchestrationParticipant(
                participantId = pm["participant_id"].asStr().orEmpty(),
                role = pm["role"].asStr().orEmpty(),
                executorId = pm["executor_id"].asStr().orEmpty(),
                channel = pm["channel"].asStr().orEmpty(),
                status = JarvisTaskStatus.fromRaw(pm["status"].asStr()),
                durationMs = pm["duration_ms"].asInt(0),
                tokens = pq?.get("input_tokens").asInt(0) + pq?.get("output_tokens").asInt(0),
                errorCode = pm["error_code"].asStr(),
                outputRef = pm["output_ref"].asStr()
            )
        }
        val matrix = o["divergence_matrix"].asList().mapNotNull { r ->
            val rm = r.asMap() ?: return@mapNotNull null
            val pos = rm["positions"].asMap().orEmpty().mapValues { it.value?.toString().orEmpty() }
            JarvisComparisonRow(
                dimension = rm["dimension"].asStr().orEmpty(),
                positions = pos,
                consensus = rm["consensus"].asBool(false),
                recommendation = rm["recommendation"].asStr()
            )
        }
        val fb = o["fallback_state"].asMap().orEmpty()
        return JarvisOrchestrationView(
            mode = o["mode"].asStr() ?: "none",
            isolationVerified = o["isolation_verified"].asBool(false),
            isolationBadgeText = o["isolation_badge_text"].asStr().orEmpty(),
            participants = participants,
            consensusPoints = o["consensus_points"].asList().mapNotNull { it?.toString() },
            divergenceMatrix = matrix,
            rawOutputsExpandable = o["raw_outputs_expandable"].asBool(false),
            fallbackState = JarvisOrchestrationFallback(
                degraded = fb["degraded"].asBool(false),
                timeoutSeconds = fb["timeout_seconds"].asInt(180),
                completedCount = fb["completed_count"].asInt(0),
                totalCount = fb["total_count"].asInt(1),
                statusBanner = fb["status_banner"].asStr().orEmpty(),
                fallbackExecutor = fb["fallback_executor"].asStr(),
                availableActions = fb["available_actions"].asList().mapNotNull { it?.toString() }
            )
        )
    }

    fun parseRawOutputs(json: JSONObject): List<JarvisRawOutputItem> {
        val arr = json.optJSONArray("outputs") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { idx ->
            val obj = arr.optJSONObject(idx) ?: return@mapNotNull null
            JarvisRawOutputItem(
                participantId = obj.optString("participant_id"),
                role = obj.optString("role"),
                executorId = obj.optString("executor_id"),
                status = obj.optString("status"),
                content = obj.optString("content")
            )
        }
    }
}

internal object JarvisAlertDetector {
    data class Transition(
        val taskId: String,
        val title: String,
        val body: String,
        val urgent: Boolean
    )

    fun detectTransitions(
        previous: Map<String, JarvisTaskStatus>?,
        tasks: List<JarvisTask>
    ): Pair<Map<String, JarvisTaskStatus>, List<Transition>> {
        val next = LinkedHashMap<String, JarvisTaskStatus>(tasks.size)
        val alerts = mutableListOf<Transition>()
        for (task in tasks) {
            next[task.taskId] = task.status
            if (previous == null) continue
            val prev = previous[task.taskId]
            if (prev == task.status) continue
            val promptShort = task.originalPrompt.take(44)
            when (task.status) {
                JarvisTaskStatus.AWAITING_CONFIRMATION -> {
                    val level = task.pendingConfirmation?.riskLevel ?: "L2"
                    val summary = task.pendingConfirmation?.actionScope?.summary?.take(80) ?: promptShort
                    alerts += Transition(task.taskId, "Jarvis [$level] 动作待确认", summary, urgent = true)
                }
                JarvisTaskStatus.COMPLETED -> {
                    val snippet = task.summaryMarkdown?.lineSequence()?.firstOrNull { it.isNotBlank() }?.take(80) ?: promptShort
                    alerts += Transition(task.taskId, "Jarvis 任务已完成", snippet, urgent = false)
                }
                JarvisTaskStatus.FAILED -> {
                    val reason = task.failureInfo?.reasonText?.take(80) ?: promptShort
                    alerts += Transition(task.taskId, "Jarvis 任务需处理", reason, urgent = true)
                }
                else -> Unit
            }
        }
        return next to alerts
    }
}
