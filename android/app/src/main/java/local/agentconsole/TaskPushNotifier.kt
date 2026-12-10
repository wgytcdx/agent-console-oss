package local.agentconsole

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

internal const val EXTRA_OPEN_TASK_ID = "open_task_id"
private const val PUSH_CHANNEL_ID = "agent_console_task_push"

internal data class TaskMilestoneSnap(
    val status: String,
    val waitingOn: String,
    val releaseState: String,
    val releaseUpdatedAt: String = ""
)

internal data class TaskPushAlert(
    val taskId: String,
    val title: String,
    val body: String,
    val urgent: Boolean = false
)

internal fun detectTaskMilestoneTransitions(
    previous: Map<String, TaskMilestoneSnap>?,
    tasks: List<JSONObject>
): Pair<Map<String, TaskMilestoneSnap>, List<TaskPushAlert>> =
    detectTaskMilestoneTransitionsFromMaps(previous, tasks.map { it.dashboardJson() })

@Suppress("UNCHECKED_CAST")
internal fun detectTaskMilestoneTransitionsFromMaps(
    previous: Map<String, TaskMilestoneSnap>?,
    tasks: List<Map<String, Any?>>
): Pair<Map<String, TaskMilestoneSnap>, List<TaskPushAlert>> {
    val userTasks = tasks.filter { it["managed_job"] != true }
    val nextMap = LinkedHashMap<String, TaskMilestoneSnap>(userTasks.size)
    val alerts = mutableListOf<TaskPushAlert>()

    for (t in userTasks) {
        val id = (t["id"] as? String)?.trim().orEmpty()
        if (id.isBlank()) continue
        val specMap = t["spec"] as? Map<String, Any?>
        val relMap = specMap?.get("release") as? Map<String, Any?>
        val cur = TaskMilestoneSnap(
            status = (t["status"] as? String).orEmpty(),
            waitingOn = (t["waiting_on"] as? String)?.takeIf { it.isNotBlank() }.orEmpty(),
            releaseState = (relMap?.get("state") as? String)?.takeIf { it.isNotBlank() }.orEmpty(),
            releaseUpdatedAt = (relMap?.get("updated_at") as? String)?.takeIf { it.isNotBlank() }.orEmpty()
        )
        nextMap[id] = cur
        if (previous == null) continue // Initial seed: record baseline without spamming existing tasks

        val prev = previous[id]
        val shortTitle = ((t["title"] as? String)?.takeIf { it.isNotBlank() } ?: "#${id.take(6)}").take(38)
        val agent = agentLabel((t["assignee"] as? String).orEmpty())

        if (prev == null) {
            when {
                cur.waitingOn == "待门禁确认" -> alerts += TaskPushAlert(id, "🔒 待确认放开沙箱门禁", "$agent 申请放开门禁「$shortTitle」", urgent = true)
                cur.status == "执行中" -> alerts += TaskPushAlert(id, "🚀 新任务开始执行", "$agent · $shortTitle")
                cur.status == "待验收" -> alerts += TaskPushAlert(id, "🔔 任务待验收", "$agent 已完成「$shortTitle」", urgent = true)
            }
            continue
        }

        if (cur.waitingOn == "待门禁确认" && prev.waitingOn != "待门禁确认") {
            val rawBlk = (t["blocker_detail"] as? String).orEmpty()
            val reason = summarizeCardBlocker(rawBlk, "待门禁确认")
            alerts += TaskPushAlert(
                id,
                "🔒 待确认放开沙箱门禁",
                "$agent 提问「$shortTitle」" + if (reason.isNotEmpty()) "：$reason" else "",
                urgent = true
            )
        } else if (cur.waitingOn == "执行中断" && prev.waitingOn != "执行中断") {
            val rawBlk = (t["blocker_detail"] as? String).orEmpty()
            val reason = summarizeCardBlocker(rawBlk, "执行中断")
            alerts += TaskPushAlert(
                id,
                "⚠️ 任务执行中断",
                "「$shortTitle」" + if (reason.isNotEmpty()) "：$reason" else "",
                urgent = true
            )
        } else if (cur.waitingOn == "阻塞待裁决" && prev.waitingOn != "阻塞待裁决") {
            alerts += TaskPushAlert(id, "⚖️ 审查待人工裁决", "「$shortTitle」存在审查阻断项，请确认", urgent = true)
        } else if (cur.waitingOn == "待对账" && prev.waitingOn != "待对账") {
            alerts += TaskPushAlert(id, "🧾 任务进入待对账", "「$shortTitle」等待远端用量核对", urgent = true)
        } else if (cur.status != prev.status) {
            when (cur.status) {
                "待验收" -> alerts += TaskPushAlert(id, "🔔 任务已完成 · 待验收", "$agent 已交付「$shortTitle」", urgent = true)
                "已通过" -> if (cur.releaseState != "running") {
                    alerts += TaskPushAlert(id, "✅ 任务已验收通过", "「$shortTitle」已完成验收闭环")
                }
                "已打回" -> alerts += TaskPushAlert(id, "↩ 任务已打回重做", "「$shortTitle」已退回待修改", urgent = true)
                "执行中" -> alerts += TaskPushAlert(id, "🚀 任务开始执行", "$agent 正在执行「$shortTitle」")
            }
        }

        val releaseFinished = cur.releaseState.isNotEmpty() && cur.releaseState != "running" && (
            cur.releaseState != prev.releaseState ||
                (cur.releaseUpdatedAt.isNotEmpty() && cur.releaseUpdatedAt != prev.releaseUpdatedAt)
            )
        if (releaseFinished) {
            val commitTag = (relMap?.get("commit") as? String)?.takeIf { it.isNotBlank() }?.let { "@$it" }.orEmpty()
            val buildSum = (relMap?.get("build_summary") as? String)?.takeIf { it.isNotBlank() }.orEmpty()
            val pushDetail = (relMap?.get("push_detail") as? String)?.takeIf { it.isNotBlank() }.orEmpty()
            val summarySuffix = listOf(commitTag, buildSum, pushDetail).filter { it.isNotEmpty() }.joinToString(" · ").take(100)
            when (cur.releaseState) {
                "succeeded" -> alerts += TaskPushAlert(
                    id,
                    "🎉 自动合入与编译发布完成",
                    if (summarySuffix.isNotEmpty()) "「$shortTitle」$summarySuffix" else "「$shortTitle」已完成合入打包与远端同步"
                )
                "partial" -> alerts += TaskPushAlert(
                    id,
                    "⚠️ 本地合入构建完成（远端待同步）",
                    if (summarySuffix.isNotEmpty()) "「$shortTitle」$summarySuffix" else "「$shortTitle」本地已出包，远端推送待确认",
                    urgent = true
                )
                "failed" -> {
                    val stage = (relMap?.get("stage") as? String).orEmpty()
                    val errFirst = ((relMap?.get("error") as? String) ?: "")
                        .lineSequence()
                        .map { it.trim() }
                        .firstOrNull { it.isNotEmpty() }
                        ?.take(90)
                        ?: "自动发布需人工处理"
                    val failTitle = if (stage == "test" || stage == "merge") "❌ 后台落仓门禁未通过" else "❌ 后台自动编译发布失败"
                    alerts += TaskPushAlert(id, failTitle, "「$shortTitle」$errFirst", urgent = true)
                }
            }
        }
    }

    return nextMap to alerts
}

internal object TaskPushCenter {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private var activeAddress: String? = null
    private var milestones: Map<String, TaskMilestoneSnap>? = null
    private var jarvisStatuses: Map<String, JarvisTaskStatus>? = null
    private var bgJob: Job? = null

    fun ensureChannel(context: Context) {
        val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channel = NotificationChannel(
            PUSH_CHANNEL_ID,
            "任务关键节点提醒",
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "任务开始、待验收、通过、打回、执行中断及自动编译发布等关键节点应用级通知"
            enableVibration(true)
        }
        mgr.createNotificationChannel(channel)
    }

    fun hasNotifyPermission(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= 33) {
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else true

    fun onTasksObserved(context: Context, address: String, tasks: List<JSONObject>) {
        if (address.isBlank()) return
        val alertsToPost: List<TaskPushAlert>
        synchronized(lock) {
            if (activeAddress != address) {
                activeAddress = address
                milestones = null
            }
            val (nextMap, alerts) = detectTaskMilestoneTransitions(milestones, tasks)
            milestones = nextMap
            alertsToPost = alerts.take(4)
        }
        if (alertsToPost.isEmpty()) return
        val appCtx = context.applicationContext
        ensureChannel(appCtx)
        if (!hasNotifyPermission(appCtx)) return
        val mgr = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        for (alert in alertsToPost) {
            postSystemPush(appCtx, mgr, alert)
        }
    }

    fun onJarvisTasksObserved(context: Context, address: String, tasks: List<JarvisTask>) {
        if (address.isBlank()) return
        val alertsToPost: List<JarvisAlertDetector.Transition>
        synchronized(lock) {
            if (activeAddress != address) {
                jarvisStatuses = null
            }
            val (nextMap, alerts) = JarvisAlertDetector.detectTransitions(jarvisStatuses, tasks)
            jarvisStatuses = nextMap
            alertsToPost = alerts.take(4)
        }
        if (alertsToPost.isEmpty()) return
        val appCtx = context.applicationContext
        ensureChannel(appCtx)
        if (!hasNotifyPermission(appCtx)) return
        val mgr = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        for (alert in alertsToPost) {
            val openIntent = Intent(appCtx, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_JARVIS_TAB, true)
                putExtra(EXTRA_OPEN_JARVIS_TASK_ID, alert.taskId)
            }
            val reqCode = ("jarvis:" + alert.taskId).hashCode()
            val pending = PendingIntent.getActivity(
                appCtx,
                reqCode,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notification = Notification.Builder(appCtx, PUSH_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(alert.title)
                .setContentText(alert.body)
                .setStyle(Notification.BigTextStyle().bigText(alert.body))
                .setCategory(Notification.CATEGORY_STATUS)
                .setAutoCancel(true)
                .setContentIntent(pending)
                .build()
            runCatching { mgr.notify(reqCode, notification) }
        }
    }

    private fun postSystemPush(context: Context, mgr: NotificationManager, alert: TaskPushAlert) {
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_OPEN_TASK_ID, alert.taskId)
        }
        val reqCode = alert.taskId.hashCode()
        val pending = PendingIntent.getActivity(
            context,
            reqCode,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notification = Notification.Builder(context, PUSH_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(alert.title)
            .setContentText(alert.body)
            .setStyle(Notification.BigTextStyle().bigText(alert.body))
            .setCategory(Notification.CATEGORY_STATUS)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        runCatching { mgr.notify(reqCode, notification) }
    }

    /** Keeps a lightweight background WebSocket + 30s fallback listener alive when UI is backgrounded so App_Push still fires. */
    fun syncBackgroundWatch(context: Context, connection: Connection?, foreground: Boolean) {
        val appCtx = context.applicationContext
        bgJob?.cancel()
        bgJob = null
        if (connection == null || foreground) return
        val hub = Hub(connection)
        val jarvis = JarvisClient(connection)
        bgJob = scope.launch {
            val wake = Channel<Unit>(Channel.CONFLATED)
            val wsLoop = launch {
                while (true) {
                    val closed = Channel<Unit>(1)
                    val sock = hub.subscribe(
                        onChange = { wake.trySend(Unit) },
                        onClose = { closed.trySend(Unit) }
                    )
                    try { closed.receive() } finally { sock.cancel() }
                    delay(6_000)
                }
            }
            val jarvisWsLoop = launch {
                var lastSeq = 0
                var epoch = ""
                while (true) {
                    val closed = Channel<Unit>(1)
                    val sock = jarvis.subscribeEvents(
                        sinceSeq = lastSeq,
                        epoch = epoch,
                        onFrame = { frame ->
                            if (frame.seq > lastSeq) lastSeq = frame.seq
                            if (frame.epoch.isNotBlank()) epoch = frame.epoch
                            wake.trySend(Unit)
                        },
                        onClosed = { closed.trySend(Unit) }
                    )
                    try { closed.receive() } finally { sock.cancel() }
                    delay(6_000)
                }
            }
            try {
                while (true) {
                    runCatching { hub.tasksCached() }.onSuccess { list ->
                        onTasksObserved(appCtx, connection.address, list)
                    }
                    runCatching { jarvis.fetchState(20) }.onSuccess { snap ->
                        onJarvisTasksObserved(appCtx, connection.address, snap.tasks)
                    }
                    withTimeoutOrNull(30_000L) { wake.receive() }
                    delay(600)
                }
            } finally {
                wsLoop.cancel()
                jarvisWsLoop.cancel()
            }
        }
    }
}
