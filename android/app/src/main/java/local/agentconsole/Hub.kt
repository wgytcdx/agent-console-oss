package local.agentconsole

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.LruCache
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.Proxy
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class Connection(val address: String, val token: String, val relayAddress: String? = null) {
    override fun toString() = "Connection"
}

fun hubAddress(input: String, allowCleartextTraffic: Boolean = BuildConfig.DEBUG): String {
    val uri = URI(input.trim())
    val host = requireNotNull(uri.host) { "请输入有效的 Hub 主机名" }
    val octets = host.split(".")
    val tail = octets.size == 4 && octets.all { it.toIntOrNull()?.toString() == it && it.toInt() in 0..255 } &&
        octets[0] == "100" && octets[1].toInt() in 64..127
    val scheme = uri.scheme?.lowercase()
    val debugHttp = allowCleartextTraffic && scheme == "http" &&
        (tail || host in listOf("127.0.0.1", "localhost", "[::1]"))
    require((scheme == "https" || debugHttp) && uri.rawAuthority == host + (if (uri.port == -1) "" else ":${uri.port}") &&
        (uri.port == -1 || uri.port in 1..65535) && uri.rawQuery == null && uri.rawFragment == null && uri.rawPath in listOf("", "/")) {
        "请输入 HTTPS Hub 地址。调试版也接受回环或尾网 IPv4 的 HTTP 地址。"
    }
    return "$scheme://${uri.rawAuthority}"
}

class Pairing(context: Context) {
    private val prefs = context.getSharedPreferences("connection", Context.MODE_PRIVATE)
    private val alias = "agent-console-token"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        return generator.generateKey()
    }

    fun load(): Connection? {
        val address = prefs.getString("address", null) ?: return null
        return runCatching {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            val iv = Base64.decode(prefs.getString("iv", ""), Base64.NO_WRAP)
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
            cipher.updateAAD(address.toByteArray())
            val token = cipher.doFinal(Base64.decode(prefs.getString("token", ""), Base64.NO_WRAP))
            val savedRelay = prefs.getString("relay_address", null)?.takeIf { it.isNotBlank() }?.let {
                runCatching { hubAddress(it, allowCleartextTraffic = false) }.getOrNull()
            }
            Connection(hubAddress(address), token.toString(Charsets.UTF_8), savedRelay)
        }.getOrNull()
    }

    fun save(connection: Connection) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(connection.address.toByteArray())
        val encrypted = cipher.doFinal(connection.token.toByteArray())
        val editor = prefs.edit().putString("address", connection.address)
            .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .putString("token", Base64.encodeToString(encrypted, Base64.NO_WRAP))
        if (!connection.relayAddress.isNullOrBlank()) {
            editor.putString("relay_address", connection.relayAddress)
        } else {
            editor.remove("relay_address")
        }
        editor.apply()
    }

    fun lastSeen(address: String) = prefs.getString("seen-$address", "") ?: ""
    fun recordSeen(address: String, instant: String) = prefs.edit().putString("seen-$address", instant).apply()
}

class HttpFailure(val status: Int, val code: String?, message: String) : IOException(message)

internal fun hubCodeMessage(code: String) = when (code) {
    "unsupported_agent" -> "该执行器暂未接入 Hub。"
    "codex_guard_pending" -> "Codex 派单等待计费硬上限验收。"
    "agy_guard_pending" -> "Antigravity CLI 派单尚未启用。"
    "codex_repository_not_allowed" -> "此 Git 仓库尚未加入 Codex 执行白名单。"
    "codex_busy" -> "另一项 Codex 任务正在运行或待对账。"
    "agy_busy" -> "另一项 Gemini/Claude 任务正在运行。"
    "alice_delivery_failed" -> "飞书投递失败，请稍后重试。"
    "alice_missing_artifacts" -> "远端协同通道尚未回传有效图片/视频产物文件，暂不可放行至待验收。"
    "children_not_approved" -> "尚有子任务未验收通过，父任务暂不可验收通过。"
    "codex_free_quota_unavailable" -> "当前没有通过门禁的 Codex 可用线路。"
    "grok_text_only" -> "Grok 仅接受文本调研任务，请留空 Git 仓库。"
    "grok_no_image" -> "Grok 无生图能力，请改选生图执行器或 DSH。"
    "node_project_incompatible", "win_macos_project_unsupported" -> "macOS .app 类工程仅支持在 Mac 节点构建与发布，不支持落 Win 节点。"
    "node_agent_unsupported" -> "远端协同或该执行器不支持派发到 Win 节点。"
    "node_tailscale_offline" -> "Win 节点 Tailscale 离线或不可达，任务已留在 Hub 排队。"
    "node_worker_offline" -> "Win 执行端服务离线或心跳超时，任务已留在 Hub 排队。"
    "node_agent_not_ready" -> "Win 节点目标 Agent 或 Magpie 3425 未就绪，任务已留在 Hub 排队。"
    "collaboration_disabled" -> "请先为此任务开启对应的协作选项。"
    "collaboration_plan_pending" -> "双盲方案或汇总尚未交付。"
    "collaboration_review_pending" -> "请先完成当前交付的只读审查。"
    "collaboration_decision_required" -> "两轮审查已结束，请核对结果或记录人工裁决。"
    "collaboration_evidence" -> "缺少可审查的文本交付，或审查输入超出大小限制。"
    "collaboration_source_unverified", "source_unverified" -> "方案或走查报告未能读取仓库源码，不能当成走查完成，请先打回重跑。"
    "AGY_CLI_MISSING" -> "未找到本机 Antigravity CLI (agy)，请先安装确认。"
    "AGY_AUTH_UNREADY" -> "Antigravity CLI 当前未登录受控账号，请先完成登录。"
    "AGY_ACCOUNT_MISMATCH" -> "Antigravity CLI 当前登录账号与受控账号不匹配。"
    "AGY_AUTH_INCOMPATIBLE" -> "Antigravity CLI 认证检查不兼容／无法验证，门禁保持拦截。"
    "AGY_AUTH_TIMEOUT" -> "Antigravity CLI 登录状态检查超时，请检查代理与钥匙串后重测。"
    "reconciling" -> "本次运行待对账，已暂停重派。"
    "BLOCKED_NO_ALLOWED_ROUTE" -> "当前没有通过门禁的执行线路。"
    "BLOCKED_UNVERIFIED_QUOTA" -> "额度或计费限制尚未核验，已暂停派单。"
    "DAILY_RATE_LIMIT_QUARANTINE" -> "目标临期模型今日已受限避让，停止派单以免浪费正常额度。"
    "BLOCKED_DAILY_QUARANTINE" -> "今日可用线路均已触发限流避让。"
    "input_file_too_large" -> "单个附件不能超过 25MB 上限，请精简后再添加。"
    "input_total_too_large" -> "单任务附件总大小不能超过 50MB 上限。"
    "too_many_input_files" -> "单任务最多支持添加 24 个输入附件。"
    "unsupported_input_type" -> "暂不支持该文件格式，支持常见图片与 Word/Excel/PPT/Markdown/PDF/CSV/TXT/ZIP。"
    "invalid_image_signature" -> "图片文件格式或签名异常，请重新选择有效图片。"
    else -> "当前执行线路不可用。"
}

internal fun httpFailure(status: Int, code: String?): HttpFailure {
    val message = when (code) {
        "unsupported_agent", "codex_guard_pending", "agy_guard_pending", "codex_repository_not_allowed",
        "codex_busy", "agy_busy", "alice_delivery_failed", "alice_missing_artifacts", "children_not_approved", "codex_free_quota_unavailable", "reconciling", "BLOCKED_NO_ALLOWED_ROUTE",
        "BLOCKED_UNVERIFIED_QUOTA", "DAILY_RATE_LIMIT_QUARANTINE", "BLOCKED_DAILY_QUARANTINE",
        "grok_text_only", "grok_no_image", "node_project_incompatible", "win_macos_project_unsupported",
        "node_agent_unsupported", "node_tailscale_offline", "node_worker_offline", "node_agent_not_ready",
        "collaboration_disabled", "collaboration_plan_pending",
        "collaboration_review_pending", "collaboration_decision_required", "collaboration_evidence",
        "collaboration_source_unverified", "source_unverified",
        "AGY_CLI_MISSING", "AGY_AUTH_UNREADY", "AGY_ACCOUNT_MISMATCH", "AGY_AUTH_INCOMPATIBLE", "AGY_AUTH_TIMEOUT",
        "input_file_too_large", "input_total_too_large", "too_many_input_files", "unsupported_input_type", "invalid_image_signature" -> hubCodeMessage(code)
        else -> when (status) {
            400 -> "请求内容无效，请检查输入。"
            401 -> "配对令牌无效，请检查连接设置。"
            403 -> "当前连接没有操作权限。"
            404 -> "Hub 上找不到此任务或接口。"
            409 -> "任务当前无法执行此操作，请刷新后核对状态。"
            413 -> "上传文件体积超出上限（单文件 ≤25MB，总计 ≤50MB）。"
            else -> "Hub 请求失败（HTTP $status）。"
        }
    }
    return HttpFailure(status, code, message)
}

class Hub(connection: Connection) {
    private val connection = connection.copy(address = hubAddress(connection.address))
    private data class CachedHttpEntry(val etag: String, val body: String)

    companion object {
        private val httpDispatcher = okhttp3.Dispatcher().apply {
            maxRequests = 32
            maxRequestsPerHost = 12
        }
        private val client = OkHttpClient.Builder().dispatcher(httpDispatcher).proxy(Proxy.NO_PROXY)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(true)
            .connectTimeout(8, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build()
        private val apkClient = client.newBuilder()
            .connectTimeout(10, TimeUnit.SECONDS).writeTimeout(120, TimeUnit.SECONDS).readTimeout(120, TimeUnit.SECONDS).build()
        private val mediaClient = client.newBuilder()
            .retryOnConnectionFailure(true)
            .connectTimeout(10, TimeUnit.SECONDS).readTimeout(35, TimeUnit.SECONDS).build()
        private val videoClient = mediaClient.newBuilder()
            .readTimeout(90, TimeUnit.SECONDS).build()
        private val SHA256_HEX_REGEX = Regex("^[0-9a-fA-F]{64}$")
    }

    private val etagCache = object : LruCache<String, CachedHttpEntry>(96) {}
    private var cachedTasksBody: String? = null
    private var cachedTasksList: List<JSONObject> = emptyList()
    private var cachedLiveQuotaBody: String? = null
    private var cachedLiveQuotaBoard: QuotaDashboard? = null

    internal fun connectionKey(): String = connection.address

    internal fun lastCachedRaw(path: String): String? =
        synchronized(etagCache) { etagCache.get(path)?.body }

    private fun request(path: String) = Request.Builder().url(connection.address + path)
        .header("Authorization", "Bearer " + connection.token)

    private suspend fun call(path: String, payload: JSONObject? = null): String = suspendCancellableCoroutine { continuation ->
        val isGet = payload == null
        val cached = if (isGet) synchronized(etagCache) { etagCache.get(path) } else null
        val req = request(path)
        if (isGet && cached != null) {
            req.header("If-None-Match", cached.etag)
        }
        if (payload != null) req.post(payload.toString().toRequestBody("application/json".toMediaType()))
        val useLongTimeout = payload != null && (path.endsWith("/inputs") || payload.has("input_files"))
        val call = (if (useLongTimeout) apkClient else client).newCall(req.build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                continuation.resumeWithException(IOException("无法连接 Hub"))
            }

            override fun onResponse(call: Call, response: Response) {
                val result = runCatching {
                    response.use {
                        if (isGet && it.code == 304 && cached != null) {
                            return@use cached.body
                        }
                        val body = it.body?.string().orEmpty()
                        if (!it.isSuccessful) {
                            val code = runCatching { JSONObject(body).nullableString("code") }.getOrNull()
                            throw httpFailure(it.code, code)
                        }
                        if (isGet) {
                            val etag = it.header("ETag")
                            if (!etag.isNullOrBlank()) {
                                synchronized(etagCache) { etagCache.put(path, CachedHttpEntry(etag, body)) }
                            }
                        }
                        body
                    }
                }
                result.fold(continuation::resume) { e ->
                    continuation.resumeWithException(if (e is HttpFailure) e else IOException("无法读取 Hub 响应"))
                }
            }
        })
    }

    suspend fun verifyConnection(): JSONObject {
        withContext(Dispatchers.IO) {
            val probe = Request.Builder().url(connection.address + "/health").build()
            client.newCall(probe).execute().use { response ->
                require(response.code == 401 && response.header("X-Agent-Console") == "1") { "该地址未返回 Hub 标识，请检查端口" }
            }
        }
        return obj("/health")
    }

    suspend fun bytes(path: String): ByteArray = suspendCancellableCoroutine { continuation ->
        val call = mediaClient.newCall(request(path).build())
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                continuation.resumeWithException(IOException("无法读取图片产物"))
            }

            override fun onResponse(call: Call, response: Response) {
                val result = runCatching {
                    response.use {
                        if (!it.isSuccessful) throw httpFailure(it.code, null)
                        it.body?.bytes() ?: ByteArray(0)
                    }
                }
                result.fold(continuation::resume) { e ->
                    continuation.resumeWithException(if (e is HttpFailure) e else IOException("读取图片响应失败"))
                }
            }
        })
    }

    suspend fun cachedVideoFile(
        taskId: String,
        artifact: String,
        cacheDir: File,
        onProgress: (Int) -> Unit = {}
    ): File = withContext(Dispatchers.IO) {
        val dir = File(cacheDir, "media_videos").apply { mkdirs() }
        val ext = artifact.substringAfterLast('.', "mp4").lowercase().take(6).filter { it.isLetterOrDigit() }.ifEmpty { "mp4" }
        val keySha = MessageDigest.getInstance("SHA-256")
            .digest("${connection.address}|$taskId|$artifact".toByteArray(Charsets.UTF_8))
            .take(14)
            .joinToString("") { "%02x".format(it) }
        val target = File(dir, "$keySha.$ext")
        if (target.exists() && target.length() > 0L) {
            target.setLastModified(System.currentTimeMillis())
            onProgress(100)
            return@withContext target
        }
        val tmp = File(dir, "$keySha.${System.nanoTime()}.tmp")
        val encodedTask = android.net.Uri.encode(taskId)
        val encoded = android.net.Uri.encode(artifact)
        val call = videoClient.newCall(request("/tasks/$encodedTask/raw?name=$encoded").build())
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) throw httpFailure(response.code, null)
                val body = response.body ?: throw IOException("视频响应为空")
                val total = body.contentLength().coerceAtLeast(0L)
                var downloaded = 0L
                val buf = ByteArray(32 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(tmp).use { out ->
                        while (true) {
                            ensureActive()
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            downloaded += n
                            if (total > 0L) {
                                onProgress(((downloaded * 100L) / total).toInt().coerceIn(1, 99))
                            }
                        }
                        out.fd.sync()
                    }
                }
                if (downloaded <= 0L) throw IOException("视频文件内容为空")
            }
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            // Prune video disk cache above 160 MiB (LRU by mtime)
            runCatching {
                val files = dir.listFiles()?.filter { it.isFile && !it.name.endsWith(".tmp") }.orEmpty()
                var sum = files.sumOf { it.length() }
                if (sum > 160L * 1024L * 1024L) {
                    for (old in files.sortedBy { it.lastModified() }) {
                        if (sum <= 120L * 1024L * 1024L) break
                        if (old.name == target.name) continue
                        val len = old.length()
                        if (old.delete()) sum -= len
                    }
                }
            }
            onProgress(100)
            target
        } catch (e: Throwable) {
            tmp.delete()
            throw e
        }
    }

    suspend fun obj(path: String) = JSONObject(call(path))
    suspend fun items(path: String) = JSONArray(call(path)).objects()
    suspend fun tasksCached(): List<JSONObject> {
        val raw = call("/tasks")
        synchronized(this) {
            if (raw === cachedTasksBody) return cachedTasksList
            val parsed = JSONArray(raw).objects()
            cachedTasksBody = raw
            cachedTasksList = parsed
            return parsed
        }
    }
    suspend fun post(path: String, payload: JSONObject = JSONObject()) = JSONObject(call(path, payload))
    internal suspend fun liveDashboard() = dashboardOrLegacy {
        val raw = call("/api/quotas/live")
        synchronized(this) {
            if (raw === cachedLiveQuotaBody && cachedLiveQuotaBoard != null) {
                return@dashboardOrLegacy cachedLiveQuotaBoard!!
            }
        }
        val parsed = parseQuotaDashboard(JSONObject(raw).dashboardJson())
        synchronized(this) {
            cachedLiveQuotaBody = raw
            cachedLiveQuotaBoard = parsed
        }
        parsed
    }

    suspend fun downloadApk(targetDir: File, expectedSha256: String?, onProgress: (Long, Long) -> Unit): File = withContext(Dispatchers.IO) {
        targetDir.mkdirs()
        targetDir.listFiles()?.forEach { if (it.name.endsWith(".tmp")) it.delete() }
        val tmpFile = File(targetDir, "agent-console-update.apk.tmp")
        val finalFile = File(targetDir, "agent-console-update.apk")
        val call = apkClient.newCall(request("/api/app/apk").build())
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) throw httpFailure(response.code, null)
                val body = response.body ?: throw IOException("安装包响应为空")
                val total = body.contentLength().coerceAtLeast(0L)
                val headerSha = response.header("X-APK-SHA256")?.trim()?.takeIf { SHA256_HEX_REGEX.matches(it) }
                val wantSha = expectedSha256?.trim()?.takeIf { SHA256_HEX_REGEX.matches(it) } ?: headerSha
                    ?: throw IOException("安装包缺少有效 SHA-256 校验摘要，已拒绝不安全更新")
                val digest = MessageDigest.getInstance("SHA-256")
                var downloaded = 0L
                val buf = ByteArray(32 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(tmpFile).use { out ->
                        while (true) {
                            ensureActive()
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            digest.update(buf, 0, n)
                            downloaded += n
                            onProgress(downloaded, total)
                        }
                        out.fd.sync()
                    }
                }
                if (total > 0L && downloaded != total) {
                    throw IOException("安装包下载不完整（$downloaded / $total 字节）")
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!actualSha.equals(wantSha, ignoreCase = true)) {
                    throw IOException("安装包完整性校验未通过，请重试")
                }
            }
            if (finalFile.exists()) finalFile.delete()
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }
            finalFile
        } catch (e: Throwable) {
            tmpFile.delete()
            throw e
        }
    }

    suspend fun downloadTaskArtifact(
        taskId: String,
        artifact: String,
        targetDir: File,
        onProgress: (Long, Long) -> Unit = { _, _ -> }
    ): File = withContext(Dispatchers.IO) {
        targetDir.mkdirs()
        targetDir.listFiles()?.forEach { if (it.name.endsWith(".tmp")) it.delete() }
        val rawLeaf = artifact.substringAfterLast('/').trim()
        val safeLeaf = rawLeaf.replace(Regex("""[^\w.\-\u4e00-\u9fa5]"""), "_").trimStart('.').take(96).ifBlank { "artifact.bin" }
        val canonicalDir = targetDir.canonicalFile
        val tmpFile = File(canonicalDir, "$safeLeaf.${System.nanoTime()}.tmp")
        val finalFile = File(canonicalDir, safeLeaf)
        if (finalFile.canonicalFile.parentFile != canonicalDir || tmpFile.canonicalFile.parentFile != canonicalDir) {
            throw IOException("非法交付包文件名")
        }
        val encodedTask = android.net.Uri.encode(taskId)
        val encoded = android.net.Uri.encode(artifact)
        val call = apkClient.newCall(request("/tasks/$encodedTask/download?name=$encoded").build())
        try {
            call.execute().use { response ->
                if (!response.isSuccessful) throw httpFailure(response.code, null)
                val body = response.body ?: throw IOException("交付包响应为空")
                val total = body.contentLength().coerceAtLeast(0L)
                var downloaded = 0L
                val buf = ByteArray(32 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(tmpFile).use { out ->
                        while (true) {
                            ensureActive()
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                            downloaded += n
                            onProgress(downloaded, total)
                        }
                        out.fd.sync()
                    }
                }
                if (total > 0L && downloaded != total) {
                    throw IOException("交付包下载不完整（$downloaded / $total 字节）")
                }
            }
            if (finalFile.exists()) finalFile.delete()
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }
            finalFile
        } catch (e: Throwable) {
            tmpFile.delete()
            throw e
        }
    }

    fun subscribe(onChange: () -> Unit, onClose: () -> Unit, onOpen: () -> Unit = {}): WebSocket =
        client.newWebSocket(request("/events").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onOpen()
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.contains("\"进度更新\"") || text.contains("\"hub_hello\"")) return
                onChange()
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onClose()
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onClose()
        })
}

internal class HubSnapshotStore(context: Context) {
    private val dir = File(context.cacheDir, "hub_snapshots").apply { mkdirs() }

    private fun slotFile(address: String, slot: String): File {
        val sha = MessageDigest.getInstance("SHA-256")
            .digest(address.toByteArray(Charsets.UTF_8))
            .take(10)
            .joinToString("") { "%02x".format(it) }
        return File(dir, "${sha}_$slot.json")
    }

    fun readRaw(address: String, slot: String): String? = runCatching {
        val f = slotFile(address, slot)
        if (f.exists() && f.length() in 1L..(4L * 1024L * 1024L)) f.readText(Charsets.UTF_8) else null
    }.getOrNull()

    fun writeRaw(address: String, slot: String, raw: String?) {
        if (raw.isNullOrBlank() || raw.length > 4 * 1024 * 1024) return
        runCatching {
            val target = slotFile(address, slot)
            val tmp = File(dir, target.name + ".tmp")
            tmp.writeText(raw, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }
    }
}

fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
fun JSONObject.label(field: String, fallback: String = "—") =
    if (isNull(field) || optString(field).isBlank()) fallback else getString(field)
internal fun JSONObject.nullableString(field: String) =
    if (isNull(field)) null else (opt(field) as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
fun json(vararg pairs: Pair<String, Any>) = JSONObject().apply { pairs.forEach { put(it.first, it.second) } }
