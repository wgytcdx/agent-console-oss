package local.agentconsole

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.io.IOException
import java.net.Proxy
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.TimeUnit

internal const val JARVIS_CONTRACT_HEADER = "X-Jarvis-Contract-Version"
internal const val JARVIS_CONTRACT_VERSION = "1.0"

internal class JarvisClient(
    private val connection: Connection,
    private val relayBaseUrl: String? = connection.relayAddress
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val http = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var preferredBaseUrl: String? = null

    private val _streamingState = MutableStateFlow<Map<String, JarvisStreamState>>(emptyMap())
    val streamingState: StateFlow<Map<String, JarvisStreamState>> = _streamingState.asStateFlow()

    /** Isolated per-task stream flow for 0-recomposition streaming in child composables. */
    fun streamFlowFor(taskId: String): Flow<JarvisStreamState?> =
        streamingState.map { it[taskId] }.distinctUntilChanged()

    private val terminalTasksLock = Any()
    private val terminalTaskIds = LinkedHashSet<String>()

    internal fun markTaskTerminal(taskId: String) {
        if (taskId.isBlank()) return
        synchronized(terminalTasksLock) {
            terminalTaskIds.remove(taskId)
            terminalTaskIds.add(taskId)
            while (terminalTaskIds.size > 512) {
                val oldest = terminalTaskIds.firstOrNull() ?: break
                terminalTaskIds.remove(oldest)
            }
        }
        _streamingState.update { cur -> if (cur.containsKey(taskId)) cur - taskId else cur }
    }

    internal fun markTaskActive(taskId: String) {
        if (taskId.isBlank()) return
        synchronized(terminalTasksLock) {
            terminalTaskIds.remove(taskId)
        }
    }

    internal fun isTaskTerminal(taskId: String): Boolean =
        synchronized(terminalTasksLock) { taskId in terminalTaskIds }

    internal fun handleIncomingFrame(frame: JarvisEventFrame, onFrame: (JarvisEventFrame) -> Unit) {
        val tid = frame.taskId?.takeIf { it.isNotBlank() }
            ?: frame.task?.taskId?.takeIf { it.isNotBlank() }
        if ((frame.streaming || frame.isCardFrame) && tid != null) {
            val terminalSnapshot = synchronized(terminalTasksLock) { terminalTaskIds.toSet() }
            if (tid in terminalSnapshot) {
                if (frame.streaming) return
            } else if (!JarvisStreamReducer.isTerminalEvent(frame) && frame.task?.status?.isTerminal != true) {
                _streamingState.update { cur -> JarvisStreamReducer.applyFrame(cur, frame, terminalSnapshot) }
                if (frame.streaming || frame.task == null) {
                    return
                }
            }
        }
        if (tid != null) {
            val task = frame.task
            if (task != null) {
                when {
                    task.status.isTerminal -> markTaskTerminal(task.taskId)
                    task.status.isActive -> markTaskActive(task.taskId)
                    else -> _streamingState.update { cur -> cur - task.taskId }
                }
            } else if (JarvisStreamReducer.isTerminalEvent(frame)) {
                markTaskTerminal(tid)
            } else if (frame.eventType == "task.routed" || frame.eventType == "task.running") {
                markTaskActive(tid)
            }
        }
        onFrame(frame)
    }

    internal fun resolveEndpoints(): List<String> {
        val primary = connection.address.trimEnd('/')
        val relay = relayBaseUrl?.trim()?.takeIf { it.isNotEmpty() }?.trimEnd('/')
        val list = mutableListOf<String>()
        val preferred = preferredBaseUrl
        if (preferred != null) list.add(preferred)
        if (!list.contains(primary)) list.add(primary)
        if (relay != null && !list.contains(relay)) list.add(relay)
        return list
    }

    private fun baseUrl(): String = resolveEndpoints().first()

    internal fun buildRequest(method: String, path: String, bodyJson: String? = null, overrideBaseUrl: String? = null): Request {
        val base = (overrideBaseUrl ?: baseUrl()).trimEnd('/')
        val url = "$base$path"
        // Security invariant (H-20): NEVER attach a browser Origin header on native Android Bearer requests.
        val builder = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${connection.token}")
            .header("Accept", "application/json")
            .header(JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION)
        if (bodyJson != null) {
            builder.method(method, bodyJson.toRequestBody(jsonMedia))
        } else {
            builder.method(method, null)
        }
        return builder.build()
    }

    private suspend fun executeJson(method: String, path: String, body: JSONObject? = null): JSONObject =
        withContext(Dispatchers.IO) {
            val endpoints = resolveEndpoints()
            var lastIoError: IOException? = null
            for (endpoint in endpoints) {
                val req = buildRequest(method, path, body?.toString(), overrideBaseUrl = endpoint)
                try {
                    http.newCall(req).execute().use { resp ->
                        val raw = resp.body?.string().orEmpty()
                        val parsed = runCatching { JSONObject(raw) }.getOrNull()
                        if (!resp.isSuccessful) {
                            val errObj = parsed?.optJSONObject("error")
                            val code = errObj?.optString("code")?.takeIf { it.isNotBlank() }
                            val msg = errObj?.optString("message")?.takeIf { it.isNotBlank() }
                                ?: parsed?.optString("error")?.takeIf { it.isNotBlank() }
                                ?: "Jarvis 请求失败 (HTTP ${resp.code})"
                            throw HttpFailure(resp.code, code, msg)
                        }
                        preferredBaseUrl = endpoint
                        return@withContext parsed ?: throw IOException("Jarvis 响应不是合法 JSON")
                    }
                } catch (httpErr: HttpFailure) {
                    throw httpErr
                } catch (ioErr: IOException) {
                    lastIoError = ioErr
                }
            }
            throw (lastIoError ?: IOException("无法连接 Jarvis Hub 或中继服务"))
        }

    suspend fun fetchState(limit: Int = 40): JarvisStateSnapshot {
        val json = executeJson("GET", "/jarvis/v1/state?limit=${limit.coerceIn(1, 100)}")
        val snap = JarvisParser.parseState(json)
        for (task in snap.tasks) {
            if (task.status.isTerminal) markTaskTerminal(task.taskId)
            else if (task.status.isActive) markTaskActive(task.taskId)
        }
        return snap
    }

    /** Compact boot payload (~4–11 KB vs ~148 KB full state) listing recent conversations. */
    suspend fun fetchConversations(limit: Int = 30): JarvisConversationsSnapshot {
        val json = executeJson("GET", "/jarvis/v1/conversations?limit=${limit.coerceIn(1, 200)}")
        return JarvisParser.parseConversations(json)
    }

    /** Lazily fetch full turns for a single conversation, falling back to fetchState on HTTP 404. */
    suspend fun fetchConversation(conversationId: String): List<JarvisTask> {
        val turns = try {
            val json = executeJson("GET", "/jarvis/v1/conversations/${encodeSeg(conversationId)}")
            JarvisParser.parseConversationTurns(json)
        } catch (err: HttpFailure) {
            if (err.status == 404) {
                fetchState(40).tasks.filter { it.conversationKey == conversationId }.sortedBy { it.seq }
            } else {
                throw err
            }
        }
        for (task in turns) {
            if (task.status.isTerminal) markTaskTerminal(task.taskId)
            else if (task.status.isActive) markTaskActive(task.taskId)
        }
        return turns
    }

    suspend fun submitPrompt(
        prompt: String,
        manualExecutor: String? = null,
        attachments: List<JarvisLocalAttachment> = emptyList(),
        idempotencyKey: String = "idem-android-${UUID.randomUUID()}",
        conversationId: String? = null,
        preferredModel: String? = JARVIS_DEFAULT_MODEL
    ): JarvisTask {
        val trimmedModel = preferredModel?.trim()?.takeIf { it.isNotEmpty() }
        val isLocalZeroCloud = trimmedModel == JARVIS_LOCAL_MODEL_ID
        val effectivePrompt = if (isLocalZeroCloud && !prompt.trimStart().startsWith("@本地")) {
            "@本地 $prompt"
        } else {
            prompt
        }
        val cloudPreferredModel = trimmedModel?.takeUnless { it == JARVIS_LOCAL_MODEL_ID }
        val createBody = JSONObject().apply {
            put("prompt", effectivePrompt)
            put("source_surface", "android")
            put("idempotency_key", idempotencyKey)
            if (!manualExecutor.isNullOrBlank()) put("manual_executor", manualExecutor)
            if (!conversationId.isNullOrBlank()) put("conversation_id", conversationId)
            if (!cloudPreferredModel.isNullOrBlank()) {
                put("preferred_model", cloudPreferredModel)
                put("action_params", JSONObject().apply {
                    put("model_id", cloudPreferredModel)
                    put("preferred_model", cloudPreferredModel)
                })
            }
            put("execute_immediately", attachments.isEmpty())
            put("async_execution", attachments.isEmpty())
        }
        val createdJson = executeJson("POST", "/jarvis/v1/tasks", createBody)
        var latestTask = JarvisParser.parseTask(createdJson.getJSONObject("task"))
        if (attachments.isEmpty()) return latestTask

        for (att in attachments) {
            val bytes = withContext(Dispatchers.IO) { att.cachedFile.readBytes() }
            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            val upBody = JSONObject().apply {
                put("filename", att.filename)
                put("kind", att.kind)
                put("mime_type", att.mimeType)
                put("content_base64", b64)
                put("sensitivity", "sensitive")
                put("exif_stripped", att.exifStripped)
            }
            val upJson = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(latestTask.taskId)}/attachments", upBody)
            latestTask = JarvisParser.parseTask(upJson.getJSONObject("task"))
            withContext(Dispatchers.IO) {
                runCatching {
                    if (att.cachedFile.parentFile?.name == "jarvis_shared") {
                        att.cachedFile.delete()
                    }
                }
            }
        }

        val runBody = JSONObject().apply {
            if (!manualExecutor.isNullOrBlank()) put("target_executor", manualExecutor)
            if (!cloudPreferredModel.isNullOrBlank()) put("preferred_model", cloudPreferredModel)
            put("execute_immediately", true)
            put("async_execution", true)
        }
        val execJson = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(latestTask.taskId)}/reroute", runBody)
        return JarvisParser.parseTask(execJson.getJSONObject("task"))
    }

    suspend fun cancelTask(taskId: String, reason: String = "用户在手机端停止了回答"): JarvisTask {
        val body = JSONObject().apply { put("reason", reason) }
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/cancel", body)
        val task = JarvisParser.parseTask(json.getJSONObject("task"))
        if (task.status.isTerminal) markTaskTerminal(task.taskId)
        return task
    }

    suspend fun confirmTask(taskId: String, decision: String): JarvisTask {
        val body = JSONObject().apply {
            put("decision", decision)
            put("confirmed_by", "owner")
            put("confirmation_device", "android-primary")
        }
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/confirm", body)
        val task = JarvisParser.parseTask(json.getJSONObject("task"))
        if (task.status.isTerminal) markTaskTerminal(task.taskId)
        else if (task.status.isActive) markTaskActive(task.taskId)
        return task
    }

    suspend fun rerouteTask(taskId: String, targetExecutor: String): JarvisTask {
        val body = JSONObject().apply { put("target_executor", targetExecutor) }
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/reroute", body)
        val task = JarvisParser.parseTask(json.getJSONObject("task"))
        if (task.status.isActive) markTaskActive(task.taskId)
        else if (task.status.isTerminal) markTaskTerminal(task.taskId)
        return task
    }

    suspend fun retryTask(taskId: String, actionId: String, targetExecutor: String?): JarvisTask {
        val body = JSONObject().apply {
            put("action_id", actionId)
            if (!targetExecutor.isNullOrBlank()) put("target_executor", targetExecutor)
        }
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/retry", body)
        val task = JarvisParser.parseTask(json.getJSONObject("task"))
        if (task.status.isActive) markTaskActive(task.taskId)
        else if (task.status.isTerminal) markTaskTerminal(task.taskId)
        return task
    }

    suspend fun performOrchestrationAction(taskId: String, action: String, targetExecutor: String? = null): JarvisTask {
        val body = JSONObject().apply {
            put("action", action)
            if (!targetExecutor.isNullOrBlank()) put("target_executor", targetExecutor)
        }
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/orchestration-action", body)
        return JarvisParser.parseTask(json.getJSONObject("task"))
    }

    suspend fun rollbackTask(taskId: String): JarvisTask {
        val json = executeJson("POST", "/jarvis/v1/tasks/${encodeSeg(taskId)}/rollback", JSONObject())
        return JarvisParser.parseTask(json.getJSONObject("task"))
    }

    suspend fun fetchTaskOutputs(taskId: String): List<JarvisRawOutputItem> {
        val json = executeJson("GET", "/jarvis/v1/tasks/${encodeSeg(taskId)}/outputs")
        return JarvisParser.parseRawOutputs(json)
    }

    internal fun buildMemoryCandidatesPath(limit: Int = 50): String =
        "/jarvis/v1/memories/candidates?auto_purge=0&limit=${limit.coerceIn(1, 200)}"

    internal fun buildConfirmMemoryCandidatePath(candidateId: String): String =
        "/jarvis/v1/memories/candidates/${encodeSeg(candidateId)}/confirm"

    internal fun buildRejectMemoryCandidatePath(candidateId: String): String =
        "/jarvis/v1/memories/candidates/${encodeSeg(candidateId)}/reject"

    /** Read-only GET (?auto_purge=0) of candidate memories awaiting owner confirmation (JBUG-28). */
    suspend fun fetchMemoryCandidates(limit: Int = 50): List<JarvisMemoryCandidateItem> {
        val json = executeJson("GET", buildMemoryCandidatesPath(limit))
        return JarvisParser.parseMemoryCandidates(json)
    }

    suspend fun confirmMemoryCandidate(candidateId: String): JSONObject =
        executeJson("POST", buildConfirmMemoryCandidatePath(candidateId), JSONObject())

    suspend fun rejectMemoryCandidate(
        candidateId: String,
        reasonCode: String = "explicit_reject"
    ): JSONObject {
        val body = JSONObject().apply { put("reason_code", reasonCode) }
        return executeJson("POST", buildRejectMemoryCandidatePath(candidateId), body)
    }

    /** Zero-polling WebSocket subscription to `/jarvis/v1/events?since=<seq>&epoch=<epoch>`. */
    fun subscribeEvents(
        sinceSeq: Int,
        epoch: String,
        onFrame: (JarvisEventFrame) -> Unit,
        onClosed: () -> Unit
    ): WebSocket {
        val wsBase = baseUrl()
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        val qEpoch = if (epoch.isNotBlank()) "&epoch=${encodeSeg(epoch)}" else ""
        val req = Request.Builder()
            .url("$wsBase/jarvis/v1/events?since=${sinceSeq.coerceAtLeast(0)}$qEpoch")
            .header("Authorization", "Bearer ${connection.token}")
            .header(JARVIS_CONTRACT_HEADER, JARVIS_CONTRACT_VERSION)
            .build()
        return http.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching { JarvisParser.parseEventFrame(JSONObject(text)) }
                    .onSuccess { frame -> handleIncomingFrame(frame, onFrame) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onClosed()
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onClosed()
        })
    }

    private fun encodeSeg(raw: String): String = URLEncoder.encode(raw, "UTF-8").replace("+", "%20")
}
