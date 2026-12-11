package local.agentconsole

import android.Manifest
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.LruCache
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    private val activityIoScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var foreground by mutableStateOf(false)
    private var sessionSeq by mutableIntStateOf(0)
    private var pushOpenTaskId by mutableStateOf<String?>(null)
    private var jarvisOpenTabSignal by mutableIntStateOf(0)
    private var jarvisFocusTaskId by mutableStateOf<String?>(null)
    private var pendingShareIntake by mutableStateOf<JarvisShareIntake?>(null)

    private fun consumeIntent(intent: Intent?) {
        if (intent == null) return
        normalizeJsonId(intent.getStringExtra(EXTRA_OPEN_TASK_ID))?.let {
            pushOpenTaskId = it
        }
        val openJarvis = intent.getBooleanExtra(EXTRA_OPEN_JARVIS_TAB, false)
        val jarvisTask = normalizeJsonId(intent.getStringExtra(EXTRA_OPEN_JARVIS_TASK_ID))
        if (openJarvis || jarvisTask != null) {
            jarvisFocusTaskId = jarvisTask
            jarvisOpenTabSignal++
        }
        // W-03: Copy shared content:// URIs immediately on IO thread before temporary permissions expire,
        // without blocking the UI thread during multi-image JPEG EXIF stripping.
        val action = intent.action
        if (action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE) {
            jarvisOpenTabSignal++
            val appCtx = applicationContext
            activityIoScope.launch {
                val intake = JarvisMediaPipeline.intakeFromShareIntent(appCtx, intent)
                if (intake != null) {
                    withContext(Dispatchers.Main) {
                        pendingShareIntake = intake
                    }
                }
            }
        }
    }

    override fun onStart() { super.onStart(); sessionSeq++; foreground = true }
    override fun onStop() { foreground = false; super.onStop() }
    override fun onDestroy() {
        activityIoScope.cancel()
        super.onDestroy()
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntent(intent)
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.decorView.filterTouchesWhenObscured = true
        TaskPushCenter.ensureChannel(this)
        consumeIntent(intent)
        enableEdgeToEdge()
        val pairing = Pairing(this)
        val store = AppearanceStore(this)
        setContent {
            var appearance by remember { mutableStateOf(store.load()) }
            AgentTheme(appearance) {
                val dark = tk.dark
                LaunchedEffect(dark) {
                    val bars = if (dark) SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                        else SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                    enableEdgeToEdge(bars, bars)
                }
                Console(
                    pairing = pairing,
                    foreground = foreground,
                    sessionSeq = sessionSeq,
                    pushOpenTaskId = pushOpenTaskId,
                    onConsumePushTask = { pushOpenTaskId = null },
                    jarvisOpenTabSignal = jarvisOpenTabSignal,
                    jarvisFocusTaskId = jarvisFocusTaskId,
                    pendingShareIntake = pendingShareIntake,
                    onConsumeShareIntake = { pendingShareIntake = null },
                    appearance = appearance
                ) { appearance = it; store.save(it) }
            }
        }
    }
}

private fun screenDepth(key: String) = if (key.startsWith("tab:")) 0 else 1

private data class CachedDetailBundle(
    val task: JSONObject,
    val events: List<JSONObject>,
    val output: JSONObject,
    val archives: List<JSONObject>,
    val collaboration: JSONObject?
)

@Composable
private fun Console(
    pairing: Pairing,
    foreground: Boolean,
    sessionSeq: Int,
    pushOpenTaskId: String?,
    onConsumePushTask: () -> Unit,
    jarvisOpenTabSignal: Int,
    jarvisFocusTaskId: String?,
    pendingShareIntake: JarvisShareIntake?,
    onConsumeShareIntake: () -> Unit,
    appearance: Appearance,
    changeAppearance: (Appearance) -> Unit
) {
    val context = LocalContext.current
    val (localVerCode, localVerName) = remember { installedAppVersion(context) }
    var dismissedUpdate by remember { mutableStateOf<Pair<Int, Long>?>(null) }
    var manualUpdateInfo by remember { mutableStateOf<AppUpdateInfo?>(null) }
    var downloadingApk by remember { mutableStateOf(false) }
    var dlBytes by remember { mutableLongStateOf(0L) }
    var dlTotal by remember { mutableLongStateOf(0L) }
    var dlError by remember { mutableStateOf<String?>(null) }
    var pendingApkFile by remember { mutableStateOf<File?>(null) }
    var awaitingPerm by remember { mutableStateOf(false) }
    var downloadJob by remember { mutableStateOf<Job?>(null) }
    var connection by remember { mutableStateOf(pairing.load()) }
    var settings by rememberSaveable { mutableStateOf(connection == null) }
    var tab by rememberSaveable { mutableStateOf("Jarvis") }
    var detail by rememberSaveable { mutableStateOf<String?>(null) }
    var creating by rememberSaveable { mutableStateOf(false) }
    val hub = remember(connection) { connection?.let(::Hub) }
    val jarvisClient = remember(connection) { connection?.let { JarvisClient(it) } }
    var jarvisState by remember(jarvisClient) { mutableStateOf<JarvisStateSnapshot?>(null) }
    var jarvisMemoryTick by remember(jarvisClient) { mutableIntStateOf(0) }
    val jarvisRefresh = remember(jarvisClient) { Channel<Unit>(Channel.CONFLATED) }
    val snapshotStore = remember { HubSnapshotStore(context) }
    val detailBundleCache = remember(hub) { object : LruCache<String, CachedDetailBundle>(20) {} }
    val refresh = remember(hub) { Channel<Unit>(Channel.CONFLATED) }
    val taskRefresh = remember(hub) { Channel<Unit>(Channel.CONFLATED) }
    val detailRefresh = remember(hub) { Channel<Unit>(Channel.CONFLATED) }
    val scope = rememberCoroutineScope()
    val notices = remember { SnackbarHostState() }
    var busy by remember { mutableStateOf(false) }
    var online by remember(hub) { mutableStateOf(false) }
    var wsConnected by remember(hub) { mutableStateOf(false) }
    var connectionError by remember(hub) { mutableStateOf("") }
    var seen by remember(hub) { mutableStateOf(connection?.let { pairing.lastSeen(it.address) }.orEmpty()) }
    var health by remember(hub) { mutableStateOf(JSONObject()) }
    var nodes by remember(hub) { mutableStateOf(emptyList<JSONObject>()) }
    var tasks by remember(hub) { mutableStateOf(emptyList<JSONObject>()) }
    var projects by remember(hub) { mutableStateOf(emptyList<JSONObject>()) }
    var modelCatalog by remember(hub) { mutableStateOf<JSONObject?>(null) }
    var quotas by remember(hub) { mutableStateOf(emptyList<JSONObject>()) }
    var dashboard by remember(hub) { mutableStateOf<QuotaDashboard?>(null) }
    var externalAssets by remember(hub) { mutableStateOf(emptyList<ExternalAssetItem>()) }
    var expiringDraft by remember { mutableStateOf<ExpiringSource?>(null) }
    var legacyOnly by remember(hub) { mutableStateOf(false) }
    var legacyExpanded by rememberSaveable { mutableStateOf(false) }
    var quotaRefreshing by remember(hub) { mutableStateOf(false) }
    var quotaError by remember(hub) { mutableStateOf<String?>(null) }
    var legacyError by remember(hub) { mutableStateOf<String?>(null) }
    var detailTask by remember(hub, detail) { mutableStateOf(detail?.let { detailBundleCache.get(it)?.task }) }
    var events by remember(hub, detail) { mutableStateOf(detail?.let { detailBundleCache.get(it)?.events }.orEmpty()) }
    var output by remember(hub, detail) { mutableStateOf(detail?.let { detailBundleCache.get(it)?.output } ?: JSONObject()) }
    var archives by remember(hub, detail) { mutableStateOf(detail?.let { detailBundleCache.get(it)?.archives }.orEmpty()) }
    var collaboration by remember(hub, detail) { mutableStateOf(detail?.let { detailBundleCache.get(it)?.collaboration }) }
    var detailPulled by remember(hub, detail) { mutableStateOf(false) }
    var detailLoadError by remember(hub, detail) { mutableStateOf<String?>(null) }
    var tasksPulled by remember(hub) { mutableStateOf(false) }
    var quotaPulled by remember(hub) { mutableStateOf(false) }
    var farmWaking by remember(hub) { mutableStateOf(false) }
    var sweep by remember(hub) { mutableStateOf<SweepSnapshot?>(null) }
    var sweepLoaded by remember(hub) { mutableStateOf(false) }
    var sweepPulled by remember(hub) { mutableStateOf(false) }
    var rsi by remember(hub) { mutableStateOf<RsiSummary?>(null) }
    var rsiError by remember(hub) { mutableStateOf(false) }
    var taskFilter by rememberSaveable { mutableStateOf("全部") }
    val sweepRefresh = remember(hub) { Channel<Unit>(Channel.CONFLATED) }
    val rsiRefresh = remember(hub) { Channel<Unit>(Channel.CONFLATED) }
    val quotaVisible = !settings && !creating && detail == null && tab == "额度"
    val sweepVisible = !settings && !creating && detail == null && tab == "巡检"
    val wantsLegacy by rememberUpdatedState(legacyExpanded)
    val wantsCreating by rememberUpdatedState(creating)
    fun openDetail(rawId: String?) {
        normalizeJsonId(rawId)?.let { detail = it }
    }
    LaunchedEffect(detail) {
        if (detail != null && normalizeJsonId(detail) == null) detail = null
    }
    LaunchedEffect(creating) {
        if (creating) taskRefresh.trySend(Unit)
    }
    val remoteUpdate = remember(health) {
        health.optJSONObject("android_update")?.let { parseAppUpdate(it.dashboardJson()) }
    }
    val activeUpdatePrompt = manualUpdateInfo ?: remoteUpdate?.takeIf {
        online && shouldPromptUpdate(localVerCode, it, dismissedUpdate, sessionSeq)
    }

    val notifPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { }
    var notifPermPrompted by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(connection, foreground) {
        TaskPushCenter.syncBackgroundWatch(context, connection, foreground)
        if (foreground && connection != null && !notifPermPrompted && Build.VERSION.SDK_INT >= 33 && !TaskPushCenter.hasNotifyPermission(context)) {
            notifPermPrompted = true
            runCatching { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
        }
    }
    LaunchedEffect(jarvisOpenTabSignal) {
        if (jarvisOpenTabSignal > 0) {
            settings = false
            creating = false
            detail = null
            tab = "Jarvis"
            jarvisRefresh.trySend(Unit)
        }
    }
    LaunchedEffect(jarvisClient, foreground) {
        val jc = jarvisClient ?: return@LaunchedEffect
        val addr = connection?.address.orEmpty()
        fun upsertTaskLocal(task: JarvisTask) {
            val base = jarvisState ?: JarvisStateSnapshot("", 0, 0, 0, 0, null, emptyList())
            val next = base.upsertTask(task)
            jarvisState = next
            TaskPushCenter.onJarvisTasksObserved(context, addr, next.tasks)
        }
        suspend fun pullJarvis(forceReloadActive: Boolean = false) {
            try {
                val compact = jc.fetchConversations(limit = 30)
                val cur = jarvisState
                jarvisState = cur?.mergeCompactConversations(compact, resetLoaded = forceReloadActive)
                    ?: JarvisStateSnapshot.fromCompact(compact)
            } catch (e: CancellationException) {
                throw e
            } catch (err: HttpFailure) {
                if (err.status == 404) {
                    runCatching { jc.fetchState(40) }.onSuccess { snap ->
                        jarvisState = snap
                        TaskPushCenter.onJarvisTasksObserved(context, addr, snap.tasks)
                    }
                }
            } catch (_: Exception) {
                // Keep cached state on transient network failure.
            }
        }
        pullJarvis(forceReloadActive = false)
        val wsJob = launch(Dispatchers.IO) {
            while (true) {
                val closed = Channel<Unit>(1)
                val cur = jarvisState
                val sock = jc.subscribeEvents(
                    sinceSeq = cur?.seq ?: 0,
                    epoch = cur?.epoch.orEmpty(),
                    onFrame = { frame ->
                        if (frame.eventType == "resync_required") {
                            jarvisRefresh.trySend(Unit)
                        } else if (frame.eventType.startsWith("memory.")) {
                            scope.launch { jarvisMemoryTick += 1 }
                        } else if (frame.task != null) {
                            scope.launch {
                                upsertTaskLocal(frame.task)
                                if (frame.task.structuredCards.any { it is JarvisStructuredCard.MemoryCandidate }) {
                                    jarvisMemoryTick += 1
                                }
                            }
                        } else if (frame.eventType.startsWith("task.") && !frame.isCardFrame) {
                            jarvisRefresh.trySend(Unit)
                        }
                    },
                    onClosed = { closed.trySend(Unit) }
                )
                try { closed.receive() } finally { sock.cancel() }
                delay(3_000)
            }
        }
        try {
            for (ignored in jarvisRefresh) {
                pullJarvis(forceReloadActive = true)
            }
        } finally {
            wsJob.cancel()
        }
    }
    LaunchedEffect(pushOpenTaskId) {
        val targetId = normalizeJsonId(pushOpenTaskId)
        if (targetId == null) {
            if (pushOpenTaskId != null) onConsumePushTask()
            return@LaunchedEffect
        }
        settings = false
        creating = false
        tab = "任务"
        detail = targetId
        onConsumePushTask()
    }

    LaunchedEffect(foreground) {
        val apk = pendingApkFile
        if (foreground && awaitingPerm && apk != null && apk.exists() && canInstallPackages(context)) {
            awaitingPerm = false
            pendingApkFile = null
            val targetVer = (manualUpdateInfo ?: remoteUpdate)?.versionCode
            manualUpdateInfo = null
            if (targetVer != null) dismissedUpdate = sessionSeq to targetVer
            runCatching { installDownloadedApk(context, apk) }
        }
    }

    // Instant 0ms cold-start hydration from local disk snapshots before Tailscale RTT finishes!
    LaunchedEffect(hub) {
        val addr = connection?.address ?: return@LaunchedEffect
        withContext(Dispatchers.IO) {
            val snapTasks = snapshotStore.readRaw(addr, "tasks")?.let { runCatching { JSONArray(it).objects() }.getOrNull() }
            val snapProjs = snapshotStore.readRaw(addr, "projects")?.let { runCatching { JSONObject(it).optJSONArray("projects")?.objects() }.getOrNull() }
            val snapCatalog = snapshotStore.readRaw(addr, "model_catalog")?.let { runCatching { JSONObject(it) }.getOrNull() }
            val snapHealth = snapshotStore.readRaw(addr, "health")?.let { runCatching { JSONObject(it) }.getOrNull() }
            val snapQuota = snapshotStore.readRaw(addr, "quotas_live")?.let {
                runCatching { parseQuotaDashboard(JSONObject(it).dashboardJson()) }.getOrNull()
            }
            val snapAssets = snapshotStore.readRaw(addr, "assets")?.let {
                runCatching { parseExternalAssets(JSONObject(it)) }.getOrNull()
            }
            val snapSweep = snapshotStore.readRaw(addr, "sweep")?.let { runCatching { parseSweep(JSONObject(it)) }.getOrNull() }
            withContext(Dispatchers.Main) {
                if (tasks.isEmpty() && !snapTasks.isNullOrEmpty()) tasks = snapTasks
                if (projects.isEmpty() && !snapProjs.isNullOrEmpty()) projects = snapProjs
                if (modelCatalog == null && snapCatalog != null) modelCatalog = snapCatalog
                if (health.length() == 0 && snapHealth != null) health = snapHealth
                if (dashboard == null && snapQuota != null) dashboard = snapQuota
                if (externalAssets.isEmpty() && !snapAssets.isNullOrEmpty()) externalAssets = snapAssets
                if (sweep == null && snapSweep != null) sweep = snapSweep
            }
        }
    }

    // 巡检结果：首页行动条也要计数，前台时每 30s 拉一次（或被动作 / 下拉唤醒），失败安静降级。
    LaunchedEffect(hub, foreground) {
        if (hub == null || !foreground) return@LaunchedEffect
        val addr = connection?.address.orEmpty()
        while (true) {
            try {
                val raw = hub.obj("/api/dashboard/sweep")
                sweep = parseSweep(raw)
                launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "sweep", raw.toString()) }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) { }
            finally { sweepLoaded = true; sweepPulled = false }
            withTimeoutOrNull(30_000L) { sweepRefresh.receive() }
        }
    }
    // RSI 自检仅在巡检 Tab 可见时拉取。
    LaunchedEffect(hub, foreground, sweepVisible) {
        if (hub == null || !foreground || !sweepVisible) return@LaunchedEffect
        while (true) {
            try { rsi = parseRsi(hub.obj("/api/console/rsi?days=7")); rsiError = false }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { rsiError = true }
            withTimeoutOrNull(60_000L) { rsiRefresh.receive() }
        }
    }

    LaunchedEffect(hub, foreground) {
        if (hub == null || !foreground) return@LaunchedEffect
        while (true) {
            val closed = Channel<Unit>(1)
            val socket = hub.subscribe(
                onChange = { taskRefresh.trySend(Unit); detailRefresh.trySend(Unit); refresh.trySend(Unit) },
                onClose = { wsConnected = false; closed.trySend(Unit) },
                onOpen = { wsConnected = true }
            )
            try { closed.receive() } finally { wsConnected = false; socket.cancel() }
            delay(4000)
        }
    }
    LaunchedEffect(hub, foreground) {
        if (hub == null || !foreground) return@LaunchedEffect
        val addr = connection?.address.orEmpty()
        var healthFailStreak = 0
        while (true) {
            var healthOk = false
            try {
                val h = hub.obj("/health")
                health = h
                h.optJSONArray("nodes")?.objects()?.let { if (it.isNotEmpty()) nodes = it }
                val stamp = h.optString("ts")
                if (stamp.isNotBlank()) {
                    pairing.recordSeen(addr, stamp)
                    seen = stamp
                }
                hub.lastCachedRaw("/health")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "health", raw) } }
                healthFailStreak = 0
                online = true
                connectionError = ""
                healthOk = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: HttpFailure) {
                if (e.status == 401 || e.status == 403) {
                    online = false
                    connectionError = e.message.orEmpty()
                } else {
                    healthFailStreak++
                    if (healthFailStreak >= 2 || seen.isBlank()) {
                        online = false
                        connectionError = e.message.orEmpty()
                    }
                }
            } catch (_: Exception) {
                healthFailStreak++
                if (healthFailStreak >= 2 || seen.isBlank()) {
                    online = false
                    connectionError = "Mac 掉线"
                }
            }

            if (healthOk) {
                runCatching { hub.tasksCached() }.onSuccess { nextTasks ->
                    if (nextTasks !== tasks) {
                        tasks = nextTasks
                        TaskPushCenter.onTasksObserved(context, addr, nextTasks)
                        hub.lastCachedRaw("/tasks")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "tasks", raw) } }
                    }
                }
                if (projects.isEmpty() || wantsCreating) {
                    runCatching { hub.obj("/api/projects").optJSONArray("projects")?.objects().orEmpty() }
                        .onSuccess {
                            projects = it
                            hub.lastCachedRaw("/api/projects")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "projects", raw) } }
                        }
                }
                if (modelCatalog == null || wantsCreating) {
                    runCatching { hub.obj("/api/models/catalog") }
                        .onSuccess {
                            modelCatalog = it
                            hub.lastCachedRaw("/api/models/catalog")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "model_catalog", raw) } }
                        }
                }
            }
            tasksPulled = false
            val idleIntervalMs = if (wsConnected && online) 15_000L else 5_000L
            val signaled = withTimeoutOrNull(idleIntervalMs) { taskRefresh.receive() } != null
            if (signaled) delay(450)
        }
    }
    LaunchedEffect(hub, foreground, detail) {
        val id = normalizeJsonId(detail) ?: return@LaunchedEffect
        if (hub == null || !foreground) return@LaunchedEffect
        while (true) {
            detailRefresh.tryReceive()
            var latestTask = detailTask?.takeIf { it.nullableString("id") == id }
            var latestEvents = events
            var latestOut = output
            var latestArch = archives
            var latestCollab = collaboration
            hub.runCatching { obj("/tasks/$id") }
                .onSuccess { fetched ->
                    latestTask = fetched
                    detailTask = fetched
                    detailLoadError = null
                    online = true
                    connectionError = ""
                    tasks = upsertTaskSnapshot(tasks, fetched)
                }
                .onFailure { e ->
                    if (e is CancellationException) throw e
                    if (latestTask == null && tasks.none { it.nullableString("id") == id }) {
                        detailLoadError = (e as? HttpFailure)?.message ?: "暂时无法读取任务详情，请检查连接后重试。"
                    }
                }
            val taskRef = latestTask ?: tasks.firstOrNull { it.nullableString("id") == id }
            if (taskRef != null) {
                runCatching { hub.items("/tasks/$id/events") }.onSuccess { latestEvents = it; events = it }
                runCatching { hub.obj("/tasks/$id/output") }.onSuccess { latestOut = it; output = it }
                runCatching { hub.obj("/tasks/$id/archives").optJSONArray("items")?.objects().orEmpty() }
                    .onSuccess { latestArch = it; archives = it }
                val needsCollab = health.optBoolean("collaboration_available", true) && (
                    !taskRef.isNull("collab_pipeline") ||
                        taskRef.nullableString("collab_parent_id") != null ||
                        taskRef.nullableString("collaboration_state") != null
                    )
                if (needsCollab) {
                    runCatching { hub.obj("/tasks/$id/collaboration") }.onSuccess { latestCollab = it; collaboration = it }
                } else {
                    latestCollab = null
                    collaboration = null
                }
                detailBundleCache.put(id, CachedDetailBundle(taskRef, latestEvents, latestOut, latestArch, latestCollab))
            }
            detailPulled = false
            val idleIntervalMs = if (wsConnected && online) 12_000L else 4_000L
            val signaled = withTimeoutOrNull(idleIntervalMs) { detailRefresh.receive() } != null
            if (signaled) delay(300)
        }
    }
    LaunchedEffect(hub, foreground, quotaVisible) {
        if (hub == null || !foreground || !quotaVisible) return@LaunchedEffect
        val addr = connection?.address.orEmpty()
        while (true) {
            refresh.tryReceive()
            quotaRefreshing = true
            try {
                val nextDash = hub.liveDashboard()
                if (nextDash !== dashboard) {
                    dashboard = nextDash
                    hub.lastCachedRaw("/api/quotas/live")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "quotas_live", raw) } }
                }
                runCatching { parseExternalAssets(hub.obj("/api/assets")) }.onSuccess {
                    externalAssets = it
                    hub.lastCachedRaw("/api/assets")?.let { raw -> launch(Dispatchers.IO) { snapshotStore.writeRaw(addr, "assets", raw) } }
                }
                legacyOnly = dashboard == null
                quotaError = null
                if (legacyOnly || wantsLegacy) {
                    try { quotas = hub.items("/quotas"); legacyError = null }
                    catch (e: CancellationException) { throw e }
                    catch (_: Exception) { legacyError = "旧账本账户读取失败，请重试。" }
                }
            } catch (e: CancellationException) { throw e }
              catch (e: HttpFailure) { quotaError = e.message }
              catch (_: Exception) { quotaError = "实时额度读取失败，请重试。" }
            finally { quotaRefreshing = false; quotaPulled = false }
            withTimeoutOrNull(if (wsConnected && online) 15_000L else 6_000L) { refresh.receive() }
        }
    }

    fun act(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            try { block() }
            catch (e: CancellationException) { throw e }
            catch (e: HttpFailure) { launch { notices.showSnackbar(e.message ?: "Hub 操作失败") } }
            catch (_: Exception) { launch { notices.showSnackbar("操作失败，请检查连接后重试。") } }
            finally { busy = false; taskRefresh.trySend(Unit); detailRefresh.trySend(Unit); refresh.trySend(Unit); sweepRefresh.trySend(Unit) }
        }
    }
    val draftStore = remember { ComposerDraftStore(context) }
    var composerDraft by remember { mutableStateOf(draftStore.load()) }
    LaunchedEffect(composerDraft) {
        delay(240)
        draftStore.save(composerDraft)
    }
    fun updateComposerDraft(next: ComposerDraft) {
        composerDraft = next
    }
    fun clearComposerDraft() {
        composerDraft = ComposerDraft()
        draftStore.clear()
        expiringDraft = null
    }
    fun openDeriveComposer(sourceTask: JSONObject, artifact: String? = null, includeConclusion: Boolean = artifact.isNullOrBlank()) {
        expiringDraft = null
        composerDraft = buildDerivedComposerDraft(
            sourceTask = sourceTask,
            artifact = artifact,
            includeConclusion = includeConclusion,
            baseDraft = composerDraft
        )
        draftStore.save(composerDraft)
        creating = true
    }
    fun notify(message: String) { scope.launch { notices.showSnackbar(message) } }
    fun back() {
        when {
            creating -> creating = false // Preserve composerDraft & expiringDraft when collapsed!
            settings && connection != null -> settings = false
            detail != null -> detail = null
            else -> tab = "任务"
        }
    }
    BackHandler((settings && connection != null) || creating || detail != null || tab != "任务") { back() }

    val p = tk.p
    val hasDraft = composerDraft.hasContent || expiringDraft != null
    val activeTaskCount = remember(tasks) {
        countActiveRootTasks(tasks.map { it.optBoolean("managed_job") to it.optString("status") })
    }
    val actionCountsNow = remember(tasks, sweep, nodes, health) {
        val effNodes = nodes.ifEmpty { health.optJSONArray("nodes")?.objects().orEmpty() }
        actionCounts(
            tasks = tasks.map { it.taskFacts() },
            sweepItemStates = sweep?.items.orEmpty().map { it.state },
            suggestionStates = sweep?.suggestions.orEmpty().map { it.state },
            quotaHintKinds = sweep?.quotaHints.orEmpty().map { it.kind },
            nodeOnline = effNodes.map { it.optBoolean("online") }
        )
    }
    val screen = when { settings -> "settings"; detail != null -> "detail:$detail"; else -> "tab:$tab" }
    val sub = settings || detail != null
    Scaffold(containerColor = p.bg, contentColor = p.text, snackbarHost = { SnackbarHost(notices) { AppSnackbar(it) } },
        topBar = {
            val topBg = androidx.compose.ui.graphics.lerp(p.bg, p.surface, 0.72f)
            val divColor = if (tk.style == AppStyle.ANTIGRAVITY) {
                androidx.compose.ui.graphics.lerp(p.border, p.accent, 0.24f)
            } else p.border
            Column(Modifier.fillMaxWidth().background(topBg)) {
                Row(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (sub && !(settings && connection == null)) AppButton("‹ 返回", ::back, kind = BtnKind.GHOST, small = true)
                    if (!sub) Image(painterResource(R.drawable.console_mark), contentDescription = null,
                        modifier = Modifier.padding(start = 4.dp).size(26.dp))
                    Text(when { settings -> "设置"; detail != null -> "任务详情"; else -> "智能体指挥台" },
                        Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, color = p.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (hub != null && !settings) StatusTag(if (online) "在线" else "离线", if (online) Tone.OK else Tone.ERR)
                    if (!settings) SettingsGearButton { settings = true }
                }
                HorizontalDivider(color = divColor, thickness = 1.dp)
            }
        },
        bottomBar = {
            if (!sub) BottomNav(
                listOf("Jarvis" to "jarvis", "任务" to "tasks", "巡检" to "sweep", "农场" to "farm", "额度" to "quotas"),
                tab,
                badges = buildMap {
                    val jarvisBadge = (jarvisState?.awaitingConfirmationCount ?: 0) + (jarvisState?.activeCount ?: 0)
                    if (jarvisBadge > 0) put("Jarvis", jarvisBadge)
                    if (activeTaskCount > 0) put("任务", activeTaskCount)
                    if (actionCountsNow.sweepPending > 0) put("巡检", actionCountsNow.sweepPending)
                }
            ) { tab = it }
        }
    ) { pad ->
        AnimatedContent(screen, Modifier.padding(pad).fillMaxSize(), label = "screen", transitionSpec = {
            if (appearance.reduceMotion) EnterTransition.None togetherWith ExitTransition.None
            else if (screenDepth(targetState) > screenDepth(initialState))
                (slideInHorizontally(tween(260)) { it / 6 } + fadeIn(tween(220))) togetherWith fadeOut(tween(120))
            else if (screenDepth(targetState) < screenDepth(initialState))
                fadeIn(tween(220)) togetherWith (slideOutHorizontally(tween(220)) { it / 6 } + fadeOut(tween(160)))
            else (fadeIn(tween(220)) + slideInVertically(tween(240)) { it / 40 }) togetherWith fadeOut(tween(120))
        }) { target ->
            if (hub != null && target == "tab:Jarvis") {
                JarvisScreen(
                    client = jarvisClient,
                    state = jarvisState,
                    focusedTaskId = jarvisFocusTaskId,
                    pendingIntake = pendingShareIntake,
                    memoryCandidatesTick = jarvisMemoryTick,
                    onConsumeIntake = onConsumeShareIntake,
                    onStateRefresh = { jarvisRefresh.trySend(Unit) },
                    onConversationLoaded = { convId, fetchedSeq, turns ->
                        val base = jarvisState ?: JarvisStateSnapshot("", 0, 0, 0, 0, null, emptyList())
                        val next = base.mergeConversationTurns(convId, turns, fetchedSeq)
                        jarvisState = next
                        TaskPushCenter.onJarvisTasksObserved(context, connection?.address.orEmpty(), next.tasks)
                    },
                    onTaskMutated = { mutated ->
                        val base = jarvisState ?: JarvisStateSnapshot("", 0, 0, 0, 0, null, emptyList())
                        jarvisState = base.upsertTask(mutated)
                    },
                    onNotify = ::notify
                )
            } else if (hub != null && target == "tab:额度") PullBox(true, quotaPulled, { quotaPulled = true; refresh.trySend(Unit) }) {
                QuotaPage(dashboard, quotas, legacyOnly, legacyExpanded, quotaRefreshing, quotaError, legacyError,
                    externalAssets = externalAssets,
                    onSelectExpiring = { src -> expiringDraft = src; creating = true },
                    refresh = { refresh.trySend(Unit) },
                    toggleLegacy = { legacyExpanded = !legacyExpanded; if (legacyExpanded) refresh.trySend(Unit) },
                    openTask = ::openDetail)
            } else if (hub != null && target == "tab:巡检") PullBox(true, sweepPulled, {
                sweepPulled = true; sweepRefresh.trySend(Unit); rsiRefresh.trySend(Unit)
            }) {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (!online) Panel(accent = p.err) {
                        StatusTag("离线", Tone.ERR)
                        Text((connectionError.ifBlank { "正在连接 Mac" }) + (if (seen.isBlank()) "" else " · 最后在线 ${localTime(seen)}"),
                            color = p.text, fontSize = 13.sp)
                    }
                    SweepPage(
                        sweep = sweep,
                        sweepLoaded = sweepLoaded,
                        rsi = rsi,
                        rsiError = rsiError,
                        enabled = online && !busy,
                        onExecute = { title, body ->
                            act {
                                val res = hub.post("/api/console/sweep/execute", body)
                                val newId = res.nullableString("task_id") ?: res.nullableString("id")
                                notify(if (newId != null) "已开始执行：$title" else "已提交执行：$title")
                                rsiRefresh.trySend(Unit)
                            }
                        },
                        onIgnore = { title, body ->
                            act {
                                hub.post("/api/console/sweep/ignore", body)
                                notify("已不再建议：$title")
                            }
                        },
                        openTask = ::openDetail
                    )
                    Spacer(Modifier.height(16.dp))
                }
            } else if (hub != null && target == "tab:任务") PullBox(true, tasksPulled, { tasksPulled = true; taskRefresh.trySend(Unit); sweepRefresh.trySend(Unit) }) {
                Column(Modifier.fillMaxSize()) {
                    if (!online) {
                        Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                            Panel(accent = p.err) {
                                StatusTag("离线", Tone.ERR)
                                Text((connectionError.ifBlank { "正在连接 Mac" }) + (if (seen.isBlank()) "" else " · 最后在线 ${localTime(seen)}"),
                                    color = p.text, fontSize = 13.sp)
                            }
                        }
                    }
                    TaskList(
                        tasks = tasks,
                        enabled = online && !busy,
                        create = { creating = true },
                        select = ::openDetail,
                        hasDraft = hasDraft,
                        modifier = Modifier.weight(1f),
                        filter = taskFilter,
                        onFilterChange = { taskFilter = it },
                        actionBar = {
                            ActionBar(actionCountsNow) { target ->
                                when (target) {
                                    ActionTarget.GATE -> taskFilter = "门禁"
                                    ActionTarget.REVIEW -> taskFilter = "待验收"
                                    ActionTarget.ERR -> taskFilter = "异常"
                                    ActionTarget.SWEEP, ActionTarget.EXPIRING -> tab = "巡检"
                                    ActionTarget.NODES -> tab = "农场"
                                }
                            }
                        }
                    )
                }
            } else PullBox(
                enabled = hub != null && (target.startsWith("tab:") || target.startsWith("detail:")),
                refreshing = when {
                    target == "tab:农场" -> farmWaking
                    target.startsWith("detail:") -> detailPulled
                    else -> tasksPulled
                },
                onRefresh = {
                    when {
                        target == "tab:农场" -> {
                            if (!busy && hub != null) {
                                farmWaking = true
                                act { try { health = hub.post("/wake"); notify("探活结果已更新") } finally { farmWaking = false } }
                            }
                        }
                        target.startsWith("detail:") -> {
                            detailPulled = true
                            detailLoadError = null
                            detailRefresh.trySend(Unit)
                            taskRefresh.trySend(Unit)
                        }
                        else -> {
                            tasksPulled = true
                            taskRefresh.trySend(Unit)
                        }
                    }
                }
            ) { Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (target == "settings") {
                    SettingsPage(
                        current = connection,
                        busy = busy,
                        appearance = appearance,
                        localVersionName = localVerName,
                        localVersionCode = localVerCode,
                        remoteUpdate = remoteUpdate,
                        onCheckUpdate = {
                            if (hub == null) { notify("请先连接 Mac Hub"); return@SettingsPage }
                            act {
                                val res = hub.obj("/api/app/update")
                                val info = res.optJSONObject("update")?.let { parseAppUpdate(it.dashboardJson()) }
                                if (info != null && info.versionCode > localVerCode) {
                                    dlError = null
                                    manualUpdateInfo = info
                                } else {
                                    notify("当前已是最新版本 v$localVerName")
                                }
                            }
                        },
                        changeAppearance = changeAppearance
                    ) { c ->
                        act {
                            val verifiedHealth = Hub(c).verifyConnection()
                            pairing.save(c)
                            dismissedUpdate = null
                            manualUpdateInfo = null
                            health = verifiedHealth
                            online = true
                            connectionError = ""
                            connection = c; settings = false; detail = null; creating = false
                            notify("已连接 Mac")
                        }
                    }
                } else if (hub != null) {
                    if (!online) Panel(accent = p.err) {
                        StatusTag("离线", Tone.ERR)
                        Text((connectionError.ifBlank { "正在连接 Mac" }) + (if (seen.isBlank()) "" else " · 最后在线 ${localTime(seen)}"),
                            color = p.text, fontSize = 13.sp)
                    }
                    val enabled = online && !busy
                    val hasGrok = health.has("grok_dispatch")
                    when {
                        target.startsWith("detail:") -> {
                            val id = target.removePrefix("detail:")
                            val t = detailTask?.takeIf { it.nullableString("id") == id }
                                ?: tasks.firstOrNull { it.nullableString("id") == id }
                            if (t == null) {
                                val err = detailLoadError
                                if (err != null) {
                                    Panel(accent = p.err) {
                                        StatusTag("加载失败", Tone.ERR)
                                        Text(err, color = p.text, fontSize = 13.sp)
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            AppButton("重试加载", {
                                                detailLoadError = null
                                                detailPulled = true
                                                detailRefresh.trySend(Unit)
                                                taskRefresh.trySend(Unit)
                                            }, small = true)
                                            AppButton("返回列表", { detail = null }, kind = BtnKind.OUTLINE, small = true)
                                        }
                                    }
                                } else {
                                    Panel { Muted("正在加载任务详情…") }
                                }
                            } else Detail(
                                t = t,
                                all = tasks,
                                events = events,
                                output = output,
                                enabled = enabled,
                                hasGrok = hasGrok,
                                collaboration = collaboration,
                                select = ::openDetail,
                                preview = { name -> hub.obj("/tasks/$id/artifact?name=" + Uri.encode(name)) },
                                hub = hub,
                                projects = projects,
                                archives = archives,
                                onRefreshDetail = { detailRefresh.trySend(Unit); taskRefresh.trySend(Unit) },
                                onDeriveTask = { srcTask, artifact, includeConclusion ->
                                    openDeriveComposer(srcTask, artifact, includeConclusion)
                                }
                            ) { action, body ->
                                act {
                                    detailBundleCache.remove(id)
                                    val updated = if (action == "assign_and_dispatch") {
                                        hub.post("/tasks/$id/assign", body)
                                        hub.post("/tasks/$id/dispatch", json("resume" to body.optBoolean("resume")))
                                    } else {
                                        hub.post("/tasks/$id/$action", body)
                                    }
                                    if (action == "collaboration") collaboration = updated
                                    else {
                                        val taskPayload = updated.optJSONObject("task") ?: updated
                                        detailTask = taskPayload
                                        tasks = tasks.map { if (it.optString("id") == id) taskPayload else it }
                                        if (action == "land" || action == "release") taskRefresh.trySend(Unit)
                                    }
                                    val effTask = updated.optJSONObject("task") ?: updated
                                    val message = when (action) {
                                        "assign" -> "已切换执行者为 ${agentLabel(effTask.optString("assignee"))}"
                                        "node" -> "已切换执行节点为 ${executionNodeLabel(effTask.nullableString("execution_node"))}"
                                        "repository" -> effTask.nullableString("repository")
                                            ?.let { "已绑定仓库：${it.substringAfterLast('/')}" }
                                            ?: "已清除仓库绑定"
                                        "dispatch", "assign_and_dispatch" -> when {
                                            effTask.nullableString("waiting_on") == "待节点就绪" -> "Win 节点尚未就绪，任务已留 Hub 排队防丢单"
                                            effTask.optString("assignee") == "alice" -> "已投递至远端协同通道，等待回执"
                                            else -> "已提交运行"
                                        }
                                        "notify-alice" -> "已重新投递到飞书聊天室"
                                        "submit" -> "已提交验收"
                                        "pause" -> "已暂停任务执行，可随时继续运行"
                                        "cancel" -> "已终止任务"
                                        "requeue" -> "已清除死信标记，可重新派发"
                                        "answer-question" -> when {
                                            effTask.optJSONObject("spec")?.optJSONObject("gate_approval")?.nullableString("allow_repository") != null -> "已授权绑定仓库，任务已自动继续执行"
                                            effTask.optJSONObject("spec")?.optJSONObject("gate_approval")?.optBoolean("approved") == true -> "已批准放开门禁，任务已自动继续执行"
                                            effTask.optString("status") == "已打回" -> "已拒绝门禁申请并打回任务"
                                            else -> "已记录不通过门禁，保持离线沙箱继续执行"
                                        }
                                        "land" -> null
                                        "release" -> null
                                        "review", "reconcile" -> if (body.optBoolean("auto_release", true) && !effTask.isNull("repository") && effTask.optString("status") == "已通过") null else "任务状态已更新"
                                        "collaboration" -> {
                                            val outcomes = updated.optJSONArray("outcomes")
                                            (0 until (outcomes?.length() ?: 0)).mapNotNull { outcomes?.optJSONObject(it)?.nullableString("message") }
                                                .firstOrNull() ?: "协作状态已更新"
                                        }
                                        else -> null
                                    }
                                    if (message != null) notify(message)
                                }
                            }
                        }
                        target == "tab:任务" -> TaskList(tasks, enabled, hasDraft = hasDraft, create = { creating = true }, select = ::openDetail,
                            filter = taskFilter, onFilterChange = { taskFilter = it })
                        target == "tab:农场" -> Farm(health, tasks, nodes, online, enabled, ::openDetail) {
                            act {
                                val woken = hub.post("/wake")
                                health = woken
                                woken.optJSONArray("nodes")?.objects()?.let { nodes = it }
                                runCatching { hub.obj("/api/nodes?refresh=1").optJSONArray("nodes")?.objects().orEmpty() }
                                    .onSuccess { if (it.isNotEmpty()) nodes = it }
                                notify("探活结果已更新")
                            }
                        }
                    }
                }
                Spacer(Modifier.height(16.dp))
            } }
        }
        if (creating && hub != null) {
            NewTaskDialog(
                enabled = online && !busy,
                hasGrok = health.has("grok_dispatch"),
                projects = projects,
                tasks = tasks,
                nodes = nodes,
                modelCatalog = modelCatalog,
                draft = composerDraft,
                onDraftChange = ::updateComposerDraft,
                onResetDraft = ::clearComposerDraft,
                initialDraft = expiringDraft,
                onClearDraft = { expiringDraft = null },
                onDismiss = { creating = false }
            ) { body ->
                val stagedAtts = composerDraft.attachments
                act {
                    val isFanout = body.has("fanout_channels")
                    val filesArr = if (stagedAtts.isNotEmpty()) {
                        withContext(Dispatchers.IO) { encodeStagedAttachmentsJson(stagedAtts) }
                    } else null
                    val hasUploads = filesArr != null && filesArr.length() > 0
                    val deferDispatch = hasUploads && !isFanout && body.optBoolean("start_now", false) && body.optString("assignee").isNotBlank()
                    val createBody = JSONObject(body.toString()).apply {
                        if (hasUploads && isFanout) put("input_files", filesArr)
                        if (deferDispatch) put("start_now", false)
                    }
                    var result = hub.post("/tasks", createBody)
                    var (targetId, createdTask) = resolveCreatedTaskTarget(result)
                    if (hasUploads && !isFanout && targetId != null) {
                        val upRes = hub.post("/tasks/$targetId/inputs", json("files" to filesArr))
                        upRes.optJSONObject("task")?.let { createdTask = it }
                        if (deferDispatch) {
                            result = hub.post("/tasks/$targetId/dispatch", JSONObject())
                            createdTask = result
                        }
                    }
                    val childItems = result.optJSONArray("children")?.objects().orEmpty()
                    if (targetId != null && createdTask != null) {
                        detailBundleCache.put(
                            targetId,
                            CachedDetailBundle(createdTask!!, emptyList(), JSONObject(), emptyList(), null)
                        )
                        tasks = upsertTaskSnapshot(tasks, createdTask!!, childItems)
                    }
                    clearComposerDraft()
                    creating = false
                    openDetail(targetId)
                }
            }
        }
        if (activeUpdatePrompt != null && hub != null) {
            UpdateDialog(
                localVersionName = localVerName,
                remote = activeUpdatePrompt,
                downloading = downloadingApk,
                downloadedBytes = dlBytes,
                totalBytes = dlTotal,
                awaitingPermission = awaitingPerm,
                error = dlError,
                onConfirmUpgrade = {
                    val readyFile = pendingApkFile
                    if (readyFile != null && readyFile.exists()) {
                        val launched = runCatching { installDownloadedApk(context, readyFile) }.getOrElse {
                            dlError = "无法调起系统安装器：${it.message ?: "未知错误"}"
                            return@UpdateDialog
                        }
                        if (launched) {
                            awaitingPerm = false
                            pendingApkFile = null
                            manualUpdateInfo = null
                            dismissedUpdate = sessionSeq to activeUpdatePrompt.versionCode
                        } else {
                            awaitingPerm = true
                        }
                        return@UpdateDialog
                    }
                    downloadingApk = true
                    dlBytes = 0L
                    dlTotal = activeUpdatePrompt.sizeBytes
                    dlError = null
                    downloadJob = scope.launch {
                        try {
                            val file = hub.downloadApk(File(context.cacheDir, "updates"), activeUpdatePrompt.sha256) { got, tot ->
                                dlBytes = got
                                if (tot > 0L) dlTotal = tot
                            }
                            pendingApkFile = file
                            val launched = installDownloadedApk(context, file)
                            if (launched) {
                                awaitingPerm = false
                                pendingApkFile = null
                                manualUpdateInfo = null
                                dismissedUpdate = sessionSeq to activeUpdatePrompt.versionCode
                            } else {
                                awaitingPerm = true
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: HttpFailure) {
                            dlError = e.message ?: "下载更新包失败"
                        } catch (e: Exception) {
                            dlError = e.message ?: "尾网下载中断，请检查 Tailscale 连接后重试"
                        } finally {
                            downloadingApk = false
                        }
                    }
                },
                onCancel = {
                    downloadJob?.cancel()
                    downloadJob = null
                    downloadingApk = false
                    awaitingPerm = false
                    dlError = null
                    manualUpdateInfo = null
                    dismissedUpdate = sessionSeq to activeUpdatePrompt.versionCode
                }
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PullBox(enabled: Boolean, refreshing: Boolean, onRefresh: () -> Unit, content: @Composable () -> Unit) {
    if (!enabled) { content(); return }
    val state = rememberPullToRefreshState()
    val p = tk.p
    PullToRefreshBox(refreshing, onRefresh, Modifier.fillMaxSize(), state = state, indicator = {
        PullToRefreshDefaults.Indicator(state = state, isRefreshing = refreshing, modifier = Modifier.align(Alignment.TopCenter),
            containerColor = p.surface2, color = p.text)
    }) { content() }
}

internal fun countActiveRootTasks(statuses: Iterable<Pair<Boolean, String>>): Int =
    statuses.count { (managed, status) -> !managed && status in setOf("执行中", "已分派", "待验收") }

private val SAFE_TASK_OR_ENTITY_ID_REGEX = Regex("^[A-Za-z0-9._:-]{1,96}$")

internal fun normalizeJsonId(raw: String?): String? =
    raw?.trim()?.takeIf {
        it.isNotEmpty() &&
            !it.equals("null", ignoreCase = true) &&
            !it.contains("..") &&
            SAFE_TASK_OR_ENTITY_ID_REGEX.matches(it)
    }

internal fun resolveCreatedTaskIdFromFields(parentId: String?, taskPayloadId: String?, rootId: String?): String? =
    normalizeJsonId(parentId)
        ?: normalizeJsonId(taskPayloadId)
        ?: normalizeJsonId(rootId)

internal fun resolveCreatedTaskTarget(result: JSONObject): Pair<String?, JSONObject?> {
    val taskObj = result.optJSONObject("task") ?: result
    val targetId = resolveCreatedTaskIdFromFields(
        parentId = result.nullableString("parent_id"),
        taskPayloadId = taskObj.nullableString("id"),
        rootId = result.nullableString("id")
    )
    val hydratedTask = taskObj.takeIf { it.nullableString("id") == targetId && it.has("status") }
        ?: result.takeIf { it.nullableString("id") == targetId && it.has("status") }
    return targetId to hydratedTask
}

internal fun upsertTaskSnapshot(
    existing: List<JSONObject>,
    primary: JSONObject,
    extraChildren: List<JSONObject> = emptyList()
): List<JSONObject> {
    val updates = buildList {
        add(primary)
        addAll(extraChildren)
    }
    val updatedIds = updates.mapNotNull { it.nullableString("id") }.toSet()
    if (updatedIds.isEmpty()) return existing
    return updates + existing.filterNot { it.nullableString("id") in updatedIds }
}
