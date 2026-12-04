package local.agentconsole

import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

internal enum class PipeNodeState {
    PENDING, ACTIVE, DONE, WARN, ERR
}

internal data class PipelineNodeSpec(
    val stepNum: String,
    val title: String,
    val subtitle: String,
    val state: PipeNodeState,
    val targetTaskId: String? = null,
    val focused: Boolean = false
)

private fun Map<String, Any?>.str(key: String, def: String = ""): String =
    (this[key] as? String) ?: def

private fun Map<String, Any?>.nstr(key: String): String? =
    (this[key] as? String)?.takeIf { it.isNotEmpty() }

private fun Map<String, Any?>.bool(key: String): Boolean =
    (this[key] as? Boolean) == true

private fun Map<String, Any?>.intVal(key: String, def: Int = 0): Int =
    (this[key] as? Number)?.toInt() ?: def

@Suppress("UNCHECKED_CAST")
private fun Map<String, Any?>.obj(key: String): Map<String, Any?>? =
    this[key] as? Map<String, Any?>

@Suppress("UNCHECKED_CAST")
private fun Map<String, Any?>.objList(key: String): List<Map<String, Any?>> =
    (this[key] as? List<*>)?.mapNotNull { it as? Map<String, Any?> }.orEmpty()

private fun Map<String, Any?>.strList(key: String): List<String> =
    (this[key] as? List<*>)?.mapNotNull { it as? String }.orEmpty()

internal fun JSONObject.toPipeMap(): Map<String, Any?> {
    val out = LinkedHashMap<String, Any?>()
    val keys = keys()
    while (keys.hasNext()) {
        val k = keys.next()
        if (isNull(k)) {
            out[k] = null
            continue
        }
        when (val v = opt(k)) {
            is JSONObject -> out[k] = v.toPipeMap()
            is org.json.JSONArray -> {
                val list = ArrayList<Any?>(v.length())
                for (i in 0 until v.length()) {
                    val el = if (v.isNull(i)) null else v.opt(i)
                    list += when (el) {
                        is JSONObject -> el.toPipeMap()
                        else -> el
                    }
                }
                out[k] = list
            }
            else -> out[k] = v
        }
    }
    return out
}

private fun jobPipeStateMap(job: Map<String, Any?>?): PipeNodeState {
    if (job == null) return PipeNodeState.PENDING
    if (job["interrupted"] != null || job.str("status") in listOf("已打回", "已终止")) return PipeNodeState.ERR
    return when (job.str("status")) {
        "已通过", "待验收" -> PipeNodeState.DONE
        "执行中" -> if (job.nstr("waiting_on") == "已暂停") PipeNodeState.WARN else PipeNodeState.ACTIVE
        else -> PipeNodeState.PENDING
    }
}

internal fun buildTaskPipelineNodes(
    task: JSONObject,
    allTasks: List<JSONObject>,
    children: List<JSONObject>,
    collaboration: JSONObject? = null,
    archivesCount: Int = 0,
    focusedTaskId: String = task.optString("id")
): List<PipelineNodeSpec> = buildTaskPipelineNodesFromMaps(
    task = task.toPipeMap(),
    allTasks = allTasks.map { it.toPipeMap() },
    children = children.map { it.toPipeMap() },
    collaboration = collaboration?.toPipeMap(),
    archivesCount = archivesCount,
    focusedTaskId = focusedTaskId
)

internal fun buildTaskPipelineNodesFromMaps(
    task: Map<String, Any?>,
    allTasks: List<Map<String, Any?>>,
    children: List<Map<String, Any?>>,
    collaboration: Map<String, Any?>? = null,
    archivesCount: Int = 0,
    focusedTaskId: String = task.str("id")
): List<PipelineNodeSpec> {
    val parentId = task.nstr("collab_parent_id") ?: task.nstr("parent_id")
    val root = if (parentId != null) allTasks.firstOrNull { it.str("id") == parentId } ?: task else task
    val rootId = root.str("id")
    val rootStatus = root.str("status")
    val rootWaiting = root.nstr("waiting_on")
    val rootDur = formatDurationSeconds((root["duration_seconds"] as? Number)?.toLong())

    val effCollab = collaboration?.takeIf { !it.bool("managed_job") } ?: root.obj("collab_pipeline")
    val hasBlind = effCollab?.bool("blind") == true
    val hasReview = effCollab?.bool("review") == true

    // 1) Collaboration Pipeline (Dual-Blind / Read-Only Review / AI Arbiter)
    if (effCollab != null && (hasBlind || hasReview)) {
        val jobs = effCollab.objList("jobs")
        val nodes = mutableListOf<PipelineNodeSpec>()
        var idx = 1
        if (hasBlind) {
            val plans = jobs.filter { it.str("kind").startsWith("plan-") }
            val readyN = plans.count { it.str("status") in listOf("待验收", "已通过") }
            val planState = when {
                plans.any { it["interrupted"] != null || it.str("status") == "已打回" } -> PipeNodeState.ERR
                plans.size == 2 && readyN == 2 -> PipeNodeState.DONE
                plans.any { it.str("status") == "执行中" } -> PipeNodeState.ACTIVE
                plans.isNotEmpty() -> PipeNodeState.WARN
                else -> PipeNodeState.PENDING
            }
            nodes += PipelineNodeSpec(
                stepNum = "${idx++}",
                title = "双盲方案",
                subtitle = if (plans.isNotEmpty()) "$readyN/2 就绪" else "待启动",
                state = planState,
                targetTaskId = plans.firstOrNull()?.nstr("id"),
                focused = plans.any { it.str("id") == focusedTaskId }
            )
            val mergeJob = jobs.firstOrNull { it.str("kind") == "merge" }
            nodes += PipelineNodeSpec(
                stepNum = "${idx++}",
                title = "方案汇总",
                subtitle = mergeJob?.nstr("status") ?: if (readyN == 2) "待汇总" else "等待双盲",
                state = if (mergeJob != null) jobPipeStateMap(mergeJob) else if (readyN == 2) PipeNodeState.WARN else PipeNodeState.PENDING,
                targetTaskId = mergeJob?.nstr("id"),
                focused = mergeJob?.str("id") == focusedTaskId
            )
        }
        val mainState = when {
            root["interrupted"] != null || rootStatus in listOf("已打回", "已终止") -> PipeNodeState.ERR
            rootStatus == "已通过" || (rootStatus == "待验收" && hasReview) -> PipeNodeState.DONE
            rootStatus == "执行中" -> if (rootWaiting == "已暂停") PipeNodeState.WARN else PipeNodeState.ACTIVE
            rootStatus == "待验收" -> PipeNodeState.WARN
            else -> PipeNodeState.PENDING
        }
        nodes += PipelineNodeSpec(
            stepNum = "${idx++}",
            title = "主方案 · ${agentLabel(root.str("assignee"))}",
            subtitle = if (root["interrupted"] != null) "执行中断" else rootStatus,
            state = mainState,
            targetTaskId = rootId,
            focused = focusedTaskId == rootId
        )
        if (hasReview) {
            val revs = jobs.filter { it.str("kind") == "review" }
            val lastRev = revs.lastOrNull()
            val hasRes = effCollab.nstr("resolution") != null
            val blockerCnt = (lastRev?.obj("verdict")?.get("blockers") as? List<*>)?.size ?: 0
            val zeroBlockers = lastRev != null && lastRev.str("status") in listOf("待验收", "已通过") && blockerCnt == 0
            val revState = when {
                hasRes || zeroBlockers || rootStatus == "已通过" -> PipeNodeState.DONE
                effCollab.str("state") == "阻塞待裁决" -> PipeNodeState.ERR
                lastRev?.str("status") == "执行中" -> PipeNodeState.ACTIVE
                lastRev != null -> PipeNodeState.WARN
                else -> PipeNodeState.PENDING
            }
            nodes += PipelineNodeSpec(
                stepNum = "${idx++}",
                title = if (lastRev != null) "只读审查 R${lastRev.intVal("round", 1)}" else "只读审查",
                subtitle = when {
                    zeroBlockers -> "零阻断通过"
                    effCollab.str("state") == "阻塞待裁决" -> "有分歧待裁决"
                    lastRev != null -> lastRev.str("status")
                    else -> "待启动"
                },
                state = revState,
                targetTaskId = lastRev?.nstr("id"),
                focused = lastRev?.str("id") == focusedTaskId
            )
            val lastArb = jobs.lastOrNull { it.str("kind") == "arbiter" }
            if (lastArb != null) {
                val av = lastArb.obj("arbiter_verdict")
                nodes += PipelineNodeSpec(
                    stepNum = "⚖",
                    title = "AI 裁判",
                    subtitle = if (lastArb.str("status") == "执行中") "评估中"
                    else if (av?.str("decision") == "reject") "建议打回" else "建议放行",
                    state = if (lastArb.str("status") == "执行中") PipeNodeState.ACTIVE else PipeNodeState.DONE,
                    targetTaskId = lastArb.nstr("id"),
                    focused = lastArb.str("id") == focusedTaskId
                )
            }
        }
        nodes += PipelineNodeSpec(
            stepNum = "$idx",
            title = "终审结案",
            subtitle = if (rootStatus == "已通过") "已通过" else if (rootStatus == "待验收") "待验收" else "等待前序",
            state = if (rootStatus == "已通过") PipeNodeState.DONE else if (rootStatus == "待验收") PipeNodeState.WARN else PipeNodeState.PENDING,
            targetTaskId = rootId,
            focused = false
        )
        return nodes
    }

    // 2) General Lifecycle Pipeline (Standard / Multi-Channel Arena / Remote Media Gate / Parent-Child / Dependency)
    val effKids = if (rootId == task.str("id")) {
        children.filter { !it.bool("managed_job") }
    } else {
        val inline = root.objList("children")
        (if (inline.isNotEmpty()) inline else allTasks.filter { it.str("parent_id") == rootId })
            .filter { !it.bool("managed_job") }
    }

    fun countOutImgs(obj: Map<String, Any?>): Int =
        obj.strList("artifacts").count { isImageArtifactName(it) && !it.startsWith("inputs/") }

    fun isGenMediaMap(obj: Map<String, Any?>): Boolean {
        if (obj.str("task_type") in listOf("image", "video")) return true
        if (obj.str("assignee") == "cloudbase-image") return true
        val spec = obj.obj("spec") ?: return false
        if (spec.str("target_asset_id") in setOf("alice-flow-browser", "alice-gemini-browser") ||
            spec.str("execution_mode") == "alice_browser" ||
            spec.str("target_provider") == "remote-collab" ||
            spec.str("channel") in setOf("alice-flow", "alice-gemini-web")
        ) return true
        return spec["fanout_parent"] != null || spec["gpu_target"] != null
    }

    val selfImgs = countOutImgs(root)
    val childImgs = effKids.sumOf { countOutImgs(it) }
    val totalImgs = selfImgs + childImgs
    val isMedia = isGenMediaMap(root) || effKids.any { isGenMediaMap(it) }
    val sp = root.obj("spec")
    val isAliceOnly = sp != null && (
        sp.str("target_asset_id") in setOf("alice-flow-browser", "alice-gemini-browser") ||
            sp.str("execution_mode") == "alice_browser" ||
            sp.str("target_provider") == "remote-collab" ||
            sp.str("channel") in setOf("alice-flow", "alice-gemini-web")
        )
    val isAlice = root.str("assignee") == "alice" || isAliceOnly
    val cancelled = rootStatus == "已终止" || rootWaiting == "已终止"

    val nodes = mutableListOf<PipelineNodeSpec>()
    var seq = 1

    val depId = root.nstr("depends_on")
    if (depId != null) {
        val dep = allTasks.firstOrNull { it.str("id") == depId }
        val depDone = if (dep != null) dep.str("status") == "已通过" else rootWaiting != "待前置依赖"
        val depState = when {
            depDone -> PipeNodeState.DONE
            dep?.str("status") == "执行中" -> PipeNodeState.ACTIVE
            dep?.get("interrupted") != null || dep?.str("status") == "已打回" -> PipeNodeState.ERR
            else -> PipeNodeState.WARN
        }
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = "前置依赖",
            subtitle = dep?.let { "#${depId.take(6)} · ${it.str("status")}" } ?: "#${depId.take(6)}",
            state = depState,
            targetTaskId = depId,
            focused = focusedTaskId == depId
        )
    }

    val started = rootStatus !in listOf("待拆解", "已分派") || effKids.isNotEmpty()
    val setupState = when {
        started -> PipeNodeState.DONE
        root["interrupted"] != null -> PipeNodeState.ERR
        rootWaiting == "排队中" -> PipeNodeState.ACTIVE
        else -> PipeNodeState.WARN
    }
    nodes += PipelineNodeSpec(
        stepNum = "${seq++}",
        title = if (effKids.isNotEmpty()) "多路派发" else "立项分派",
        subtitle = if (effKids.isNotEmpty()) "拆分 ${effKids.size} 路"
        else "${agentLabel(root.str("assignee"))} · ${if (started) "已派发" else (rootWaiting ?: rootStatus)}",
        state = setupState,
        targetTaskId = if (parentId != null) rootId else null,
        focused = parentId != null && focusedTaskId == rootId
    )

    if (effKids.isNotEmpty()) {
        val readyKids = effKids.count { it.str("status") in listOf("待验收", "已通过") }
        val runKids = effKids.count { it.str("status") == "执行中" }
        val errKids = effKids.count { it["interrupted"] != null || it.str("status") in listOf("已打回", "已终止") }
        val parState = when {
            errKids > 0 -> PipeNodeState.ERR
            readyKids == effKids.size -> PipeNodeState.DONE
            runKids > 0 -> PipeNodeState.ACTIVE
            else -> PipeNodeState.PENDING
        }
        val focusKid = effKids.firstOrNull { it.str("id") == focusedTaskId }
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = if (isMedia) "多路生图" else "并行子任务",
            subtitle = if (runKids > 0) "$runKids/${effKids.size} 执行中" else "$readyKids/${effKids.size} 已就绪",
            state = parState,
            targetTaskId = (focusKid ?: effKids.firstOrNull())?.nstr("id"),
            focused = focusKid != null
        )
    } else if (isAlice) {
        val execDone = rootStatus in listOf("待验收", "已通过")
        val execRun = rootStatus == "执行中"
        val execErr = cancelled || root["interrupted"] != null
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = if (isAliceOnly) "远端浏览器" else "远端执行",
            subtitle = when {
                cancelled -> "已终止"
                root["interrupted"] != null -> "执行中断"
                execDone -> rootDur
                rootWaiting == "已暂停" -> "⏸ 已暂停"
                execRun -> "运行中 · $rootDur"
                else -> "待投递"
            },
            state = when {
                execErr -> PipeNodeState.ERR
                execDone -> PipeNodeState.DONE
                rootWaiting == "已暂停" -> PipeNodeState.WARN
                execRun -> PipeNodeState.ACTIVE
                else -> PipeNodeState.PENDING
            }
        )
        val arts = root.strList("artifacts")
        val mediaCnt = arts.count {
            !it.startsWith("inputs/") && Regex("""\.(png|jpe?g|webp|gif|mp4|webm|mov)$""", RegexOption.IGNORE_CASE).containsMatchIn(it)
        }
        val hasReply = !isMedia && arts.contains("REPLY.md")
        val verified = mediaCnt > 0 || hasReply || rootStatus == "已通过"
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = "产物核验",
            subtitle = when {
                mediaCnt > 0 -> "已核验 $mediaCnt 件"
                verified -> "产物已落盘"
                execRun -> "等待产物回传"
                else -> "门禁待核验"
            },
            state = when {
                verified -> PipeNodeState.DONE
                execRun -> PipeNodeState.ACTIVE
                cancelled -> PipeNodeState.ERR
                else -> PipeNodeState.PENDING
            }
        )
    } else {
        val execDone = rootStatus in listOf("待验收", "已通过")
        val execRun = rootStatus == "执行中" && root.nstr("run_state") != "reconciling"
        val execErr = cancelled || root["interrupted"] != null || rootStatus == "已打回"
        val isWinNode = root.nstr("execution_node") == "win"
        val rawExecModel = root.nstr("execution_model") ?: root.nstr("manual_model")
        val compactModel = rawExecModel?.let { m ->
            if (root.str("assignee") in setOf("whale", "dsh")) m.substringAfterLast('/') else m.substringAfter('/')
        }
        val mdlPrefix = if (!compactModel.isNullOrEmpty()) "$compactModel · " else ""
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = "执行 · ${agentLabel(root.str("assignee"))}" + if (isWinNode) " [Win]" else "",
            subtitle = when {
                cancelled -> "已终止"
                root["interrupted"] != null -> "${mdlPrefix}执行中断"
                rootStatus == "已打回" -> "已打回"
                rootWaiting == "待门禁确认" -> "🔒 待门禁确认"
                rootWaiting == "待节点就绪" -> "待 Win 就绪"
                rootWaiting == "已暂停" -> "⏸ 已暂停"
                execRun -> "${mdlPrefix}运行中 · $rootDur"
                execDone -> "$mdlPrefix$rootDur"
                else -> if (root.nstr("manual_model") != null && compactModel != null) "指定 $compactModel" else "待启动"
            },
            state = when {
                execErr -> PipeNodeState.ERR
                execDone -> PipeNodeState.DONE
                rootWaiting in listOf("已暂停", "待节点就绪", "待门禁确认") -> PipeNodeState.WARN
                execRun -> PipeNodeState.ACTIVE
                else -> PipeNodeState.PENDING
            }
        )
    }

    if (isMedia) {
        val selfEvals = (root["media_evaluations"] as? List<*>)?.size ?: 0
        val kidEvals = effKids.sumOf { (it["media_evaluations"] as? List<*>)?.size ?: 0 }
        val scoredN = (selfEvals + kidEvals).coerceAtMost(totalImgs)
        val evalDone = totalImgs > 0 && scoredN >= totalImgs
        val evalActive = totalImgs > 0 && rootStatus in listOf("待验收", "已通过") && !evalDone
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = "视觉评图",
            subtitle = when {
                evalDone -> "$scoredN 张已评"
                totalImgs > 0 -> "已评 $scoredN/$totalImgs"
                else -> "出片后评图"
            },
            state = when {
                evalDone -> PipeNodeState.DONE
                evalActive -> PipeNodeState.ACTIVE
                else -> PipeNodeState.PENDING
            }
        )
    } else if (root.nstr("run_state") == "reconciling" || root.obj("diff_summary") != null) {
        val reconciling = root.nstr("run_state") == "reconciling"
        val ds = root.obj("diff_summary")
        nodes += PipelineNodeSpec(
            stepNum = "${seq++}",
            title = if (reconciling) "计量对账" else "变更核验",
            subtitle = if (reconciling) "待人工确认" else "${ds?.intVal("changed_files") ?: 0} 文件变更",
            state = if (reconciling) PipeNodeState.WARN else if (rootStatus in listOf("待验收", "已通过")) PipeNodeState.DONE else PipeNodeState.ACTIVE
        )
    }

    val finalState = when {
        cancelled || rootStatus == "已打回" -> PipeNodeState.ERR
        rootStatus == "已通过" -> PipeNodeState.DONE
        rootStatus == "待验收" -> PipeNodeState.WARN
        else -> PipeNodeState.PENDING
    }
    nodes += PipelineNodeSpec(
        stepNum = "$seq",
        title = if (isMedia) "验收归档" else "验收结案",
        subtitle = when {
            cancelled -> "已终止"
            rootStatus == "已打回" -> "打回待重做"
            rootStatus == "已通过" -> if (archivesCount > 0) "已归档 $archivesCount 张" else "已通过"
            rootStatus == "待验收" -> if (archivesCount > 0) "已归档 $archivesCount 张" else "待验收确认"
            else -> "等待前序"
        },
        state = finalState,
        targetTaskId = if (parentId != null) rootId else null
    )

    val releaseMap = root.obj("spec")?.obj("release")
    val hasUnmergedWt = rootStatus == "已通过" && root.nstr("worktree_path") != null
    if (!isMedia && (releaseMap != null || hasUnmergedWt)) {
        seq++
        val relState = releaseMap?.nstr("state")
        val pkgCount = (releaseMap?.get("packaged_files") as? List<*>)?.size ?: 0
        val commitShort = releaseMap?.nstr("commit")
        nodes += PipelineNodeSpec(
            stepNum = "$seq",
            title = "合入发布",
            subtitle = when (relState) {
                "running" -> if (releaseMap.nstr("stage") == "push") "推送远端中" else "编译打包中"
                "succeeded" -> when {
                    pkgCount > 0 -> "已出包 $pkgCount 项"
                    commitShort != null -> "已发布 $commitShort"
                    else -> "已编译发布"
                }
                "partial" -> "已出包·待推送"
                "failed" -> if (releaseMap.nstr("stage") == "merge") "合入受阻" else "编译失败"
                else -> "待合入发布"
            },
            state = when (relState) {
                "running" -> PipeNodeState.ACTIVE
                "succeeded" -> PipeNodeState.DONE
                "failed" -> PipeNodeState.ERR
                "partial" -> PipeNodeState.WARN
                else -> PipeNodeState.WARN
            }
        )
    }

    return nodes
}

@Composable
internal fun TaskPipelineFlowStrip(
    nodes: List<PipelineNodeSpec>,
    onSelectTask: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    if (nodes.isEmpty()) return
    val t = tk
    val p = t.p
    val hasFlowingEdge = !t.reduceMotion && nodes.zipWithNext().any { (prev, next) ->
        next.state == PipeNodeState.ACTIVE || prev.state == PipeNodeState.ACTIVE ||
            (prev.state == PipeNodeState.DONE && next.state == PipeNodeState.WARN)
    }
    val beamProgress = if (hasFlowingEdge) {
        rememberInfiniteTransition(label = "pipeBeam").animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1350, easing = LinearEasing)),
            label = "beamShift"
        ).value
    } else 0f

    val compactFit = nodes.size <= 3
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(if (compactFit) Modifier else Modifier.horizontalScroll(rememberScrollState()))
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        nodes.forEachIndexed { idx, node ->
            if (idx > 0) {
                val prev = nodes[idx - 1]
                PipeAnimatedConnector(
                    prev = prev.state,
                    next = node.state,
                    beamProgress = beamProgress,
                    reduceMotion = t.reduceMotion,
                    compact = compactFit
                )
            }
            PipeStageCapsule(
                node = node,
                onSelectTask = onSelectTask,
                modifier = if (compactFit) Modifier.weight(1f) else Modifier,
                compact = compactFit
            )
        }
    }
}

@Composable
private fun PipeAnimatedConnector(
    prev: PipeNodeState,
    next: PipeNodeState,
    beamProgress: Float,
    reduceMotion: Boolean,
    compact: Boolean = false
) {
    val t = tk
    val p = t.p
    val isFlowingActive = next == PipeNodeState.ACTIVE || prev == PipeNodeState.ACTIVE
    val isFlowingWarn = !isFlowingActive && prev == PipeNodeState.DONE && next == PipeNodeState.WARN
    val isDone = prev == PipeNodeState.DONE && next == PipeNodeState.DONE
    val isErr = next == PipeNodeState.ERR

    val baseColor = when {
        isErr -> p.err.copy(alpha = .75f)
        isDone -> p.ok
        isFlowingActive -> p.accent.copy(alpha = .26f)
        isFlowingWarn -> p.warn.copy(alpha = .32f)
        else -> p.border
    }

    Canvas(Modifier.width(if (compact) 12.dp else 24.dp).height(12.dp)) {
        val trackH = 2.8.dp.toPx()
        val topY = (size.height - trackH) / 2f
        val radius = CornerRadius(trackH / 2f, trackH / 2f)
        if (isDone) {
            drawRoundRect(
                color = p.ok.copy(alpha = .24f),
                topLeft = Offset(0f, topY - 1.5.dp.toPx()),
                size = Size(size.width, trackH + 3.dp.toPx()),
                cornerRadius = CornerRadius(trackH, trackH)
            )
        }
        drawRoundRect(
            color = baseColor,
            topLeft = Offset(0f, topY),
            size = Size(size.width, trackH),
            cornerRadius = radius
        )
        if (!reduceMotion && (isFlowingActive || isFlowingWarn)) {
            val beamColor = if (isFlowingActive) p.accent else p.warn
            val tailColor = if (isFlowingActive) p.ok else p.warn
            val span = size.width * 0.85f
            val startX = -span + (size.width + span) * beamProgress
            val endX = startX + span
            drawRoundRect(
                brush = Brush.linearGradient(
                    colors = listOf(Color.Transparent, beamColor, tailColor, Color.Transparent),
                    start = Offset(startX, size.height / 2f),
                    end = Offset(endX, size.height / 2f)
                ),
                topLeft = Offset(0f, topY),
                size = Size(size.width, trackH),
                cornerRadius = radius
            )
        }
    }
}

@Composable
private fun PipeStageCapsule(
    node: PipelineNodeSpec,
    onSelectTask: (String) -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false
) {
    val t = tk
    val p = t.p
    val toneColor = when (node.state) {
        PipeNodeState.DONE -> p.ok
        PipeNodeState.ACTIVE -> p.accent
        PipeNodeState.WARN -> p.warn
        PipeNodeState.ERR -> p.err
        PipeNodeState.PENDING -> p.muted
    }
    val containerBg = when (node.state) {
        PipeNodeState.DONE -> p.ok.copy(alpha = .08f)
        PipeNodeState.ACTIVE -> p.accent.copy(alpha = .12f)
        PipeNodeState.WARN -> p.warn.copy(alpha = .09f)
        PipeNodeState.ERR -> p.err.copy(alpha = .09f)
        PipeNodeState.PENDING -> p.surface2
    }
    val borderColor = when {
        node.focused -> p.accent
        node.state == PipeNodeState.PENDING -> p.border
        node.state == PipeNodeState.ACTIVE -> p.accent.copy(alpha = .75f)
        else -> toneColor.copy(alpha = .42f)
    }
    val shape = RoundedCornerShape(8.dp)
    val clickableId = node.targetTaskId
    val interaction = remember { MutableInteractionSource() }

    Row(
        modifier = modifier
            .then(if (clickableId != null) Modifier.pressScale(interaction, .97f) else Modifier)
            .clip(shape)
            .background(containerBg)
            .border(if (node.focused) 1.5.dp else 1.dp, borderColor, shape)
            .then(
                if (clickableId != null) {
                    Modifier.clickable(interaction, LocalIndication.current) { onSelectTask(clickableId) }
                } else Modifier
            )
            .padding(horizontal = if (compact) 7.dp else 9.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(if (compact) 5.dp else 7.dp)
    ) {
        if (node.state == PipeNodeState.ACTIVE) {
            Box(Modifier.size(18.dp), contentAlignment = Alignment.Center) {
                Lamp(color = p.accent, pulse = true, size = 7.dp)
            }
        } else {
            val badgeBg = if (node.state == PipeNodeState.PENDING) p.surface3 else toneColor
            val badgeFg = when (node.state) {
                PipeNodeState.PENDING -> p.muted
                PipeNodeState.WARN -> Color(0xFF141416)
                PipeNodeState.ERR -> Color.White
                else -> p.bg
            }
            Box(
                Modifier.size(18.dp).clip(CircleShape).background(badgeBg),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = if (node.state == PipeNodeState.DONE) "✓" else node.stepNum,
                    color = badgeFg,
                    fontSize = 10.5.sp,
                    lineHeight = 12.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }
        Column(
            modifier = if (compact) Modifier.weight(1f, fill = false) else Modifier,
            verticalArrangement = Arrangement.spacedBy(1.dp)
        ) {
            Text(
                text = node.title,
                color = if (node.state == PipeNodeState.PENDING) p.muted else p.text,
                fontSize = 12.sp,
                lineHeight = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
            Text(
                text = node.subtitle,
                color = if (node.state == PipeNodeState.ACTIVE) p.accent else p.muted,
                fontSize = 10.5.sp,
                lineHeight = 13.5.sp,
                style = MonoStyle,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}
