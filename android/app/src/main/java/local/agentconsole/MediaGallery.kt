package local.agentconsole

import android.graphics.BitmapFactory
import android.net.Uri
import android.util.LruCache
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

private val IMAGE_EXT_REGEX = Regex("""\.(png|jpe?g|webp)$""", RegexOption.IGNORE_CASE)

internal fun isImageArtifactName(name: String): Boolean =
    IMAGE_EXT_REGEX.containsMatchIn(name.trim())

internal fun isGenerativeMediaTaskJson(task: JSONObject): Boolean {
    if (task.optString("task_type") in listOf("image", "video")) return true
    if (task.optString("assignee") == "cloudbase-image") return true
    val sp = task.optJSONObject("spec") ?: return false
    if (sp.optString("target_asset_id") in setOf("alice-flow-browser", "alice-gemini-browser") ||
        sp.optString("execution_mode") == "alice_browser" ||
        sp.optString("target_provider") == "remote-collab" ||
        sp.optString("channel") in setOf("alice-flow", "alice-gemini-web")
    ) return true
    return sp.has("fanout_parent") || sp.has("gpu_target")
}

internal fun channelDisplayLabel(ch: String): String = when (ch) {
    "cloudbase-image" -> "CloudBase 混元"
    "bailian-expiring" -> "百炼临期包"
    "alice" -> "远端 GPU"
    "alice-flow" -> "远端 · Flow 浏览器"
    "alice-gemini-web" -> "远端 · Gemini 浏览器"
    "gemini" -> "Gemini 创意"
    "grok" -> "Grok 探索"
    else -> agentLabel(ch)
}

internal data class PhotoEvalInfo(
    val score: Int,
    val hasAnomaly: Boolean,
    val faceConsistent: Boolean,
    val lead: String,
    val summary: String,
    val compositionScore: Int? = null,
    val lightingScore: Int? = null
)

private fun parseEvalMap(taskObj: JSONObject): Map<String, PhotoEvalInfo> {
    val arr = taskObj.optJSONArray("media_evaluations") ?: return emptyMap()
    val out = HashMap<String, PhotoEvalInfo>()
    for (i in 0 until arr.length()) {
        val item = arr.optJSONObject(i) ?: continue
        val art = item.optString("artifact")
        if (art.isBlank()) continue
        val anomaliesArr = item.optJSONArray("anomalies")
        val anomalies = if (anomaliesArr != null) {
            (0 until anomaliesArr.length()).mapNotNull { anomaliesArr.optString(it).takeIf { s -> s.isNotBlank() } }
        } else emptyList()
        val hasAnom = item.optBoolean("has_anomaly", false) || !item.optBoolean("face_consistent", true) || anomalies.isNotEmpty()
        val rawScore = item.optInt("score", 0)
        val finalScore = if (hasAnom) 0 else rawScore.coerceIn(0, 100)
        val summary = if (hasAnom && anomalies.isNotEmpty()) anomalies.joinToString("、")
            else item.optString("summary", "")
        out[art] = PhotoEvalInfo(
            score = finalScore,
            hasAnomaly = hasAnom,
            faceConsistent = item.optBoolean("face_consistent", true),
            lead = item.optString("evaluator_lead", "whale"),
            summary = summary,
            compositionScore = if (item.has("composition_score") && !item.isNull("composition_score")) item.optInt("composition_score") else null,
            lightingScore = if (item.has("lighting_score") && !item.isNull("lighting_score")) item.optInt("lighting_score") else null
        )
    }
    return out
}

internal data class GalleryPhoto(
    val sourceTaskId: String,
    val artifact: String,
    val channelTitle: String,
    val shortCaption: String,
    val eval: PhotoEvalInfo? = null
) {
    val selectionKey: String get() = "$sourceTaskId::$artifact"
    val lightboxLabel: String get() = "$channelTitle · $shortCaption"
}

internal data class GalleryVideo(
    val sourceTaskId: String,
    val artifact: String,
    val channelTitle: String,
    val shortCaption: String
) {
    val selectionKey: String get() = "$sourceTaskId::$artifact"
}

internal data class ChannelPhotoGroup(
    val childId: String?,
    val channelTitle: String,
    val variant: String,
    val statusSpec: StatusSpec,
    val photos: List<GalleryPhoto>,
    val videos: List<GalleryVideo> = emptyList()
)

internal fun collectTaskPhotoGroups(task: JSONObject, children: List<JSONObject>): List<ChannelPhotoGroup> {
    val groups = mutableListOf<ChannelPhotoGroup>()
    val taskId = task.optString("id")
    val selfIsGen = isGenerativeMediaTaskJson(task)

    // 1) Direct children output media (Arena / multi-channel image & video subtasks)
    val userChildren = children.filter { !it.optBoolean("managed_job") && (selfIsGen || isGenerativeMediaTaskJson(it)) }
    for (child in userChildren) {
        val cid = child.optString("id")
        val spec = child.optJSONObject("spec")
        val ch = spec?.nullableString("channel") ?: child.nullableString("assignee") ?: "default"
        val chTitle = channelDisplayLabel(ch)
        val variant = spec?.nullableString("variant") ?: ch
        val arts = child.optJSONArray("artifacts")
        val imgs = mutableListOf<String>()
        val vids = mutableListOf<String>()
        if (arts != null) {
            for (i in 0 until arts.length()) {
                val name = arts.optString(i)
                if (name.startsWith("inputs/") || name.startsWith(".thumbs/")) continue
                if (isImageArtifactName(name)) imgs += name
                else if (isVideoArtifactName(name)) vids += name
            }
        }
        val isArenaChild = spec?.nullableString("fanout_parent") == taskId
        if (imgs.isNotEmpty() || vids.isNotEmpty() || isArenaChild) {
            val childEvals = parseEvalMap(child)
            val photos = imgs.mapIndexed { idx, art ->
                val shortName = art.substringAfterLast('/')
                GalleryPhoto(
                    sourceTaskId = cid,
                    artifact = art,
                    channelTitle = chTitle,
                    shortCaption = "#%02d · %s".format(idx + 1, shortName),
                    eval = childEvals[art]
                )
            }
            val videos = vids.mapIndexed { idx, art ->
                val shortName = art.substringAfterLast('/')
                GalleryVideo(
                    sourceTaskId = cid,
                    artifact = art,
                    channelTitle = chTitle,
                    shortCaption = "#%02d · %s".format(idx + 1, shortName)
                )
            }
            groups += ChannelPhotoGroup(
                childId = cid,
                channelTitle = chTitle,
                variant = variant,
                statusSpec = child.taskStatus(),
                photos = photos,
                videos = videos
            )
        }
    }

    // 2) Current task's own output media (ONLY for generative media tasks, never for regular R&D tasks!)
    val selfArts = if (selfIsGen) task.optJSONArray("artifacts") else null
    val selfImgs = mutableListOf<String>()
    val selfVids = mutableListOf<String>()
    if (selfArts != null) {
        for (i in 0 until selfArts.length()) {
            val name = selfArts.optString(i)
            if (name.startsWith("inputs/") || name.startsWith(".thumbs/")) continue
            if (isImageArtifactName(name)) selfImgs += name
            else if (isVideoArtifactName(name)) selfVids += name
        }
    }
    if (selfImgs.isNotEmpty() || selfVids.isNotEmpty()) {
        val spec = task.optJSONObject("spec")
        val ch = spec?.nullableString("channel") ?: task.nullableString("assignee") ?: "default"
        val chTitle = channelDisplayLabel(ch)
        val variant = spec?.nullableString("variant") ?: ch
        val selfEvals = parseEvalMap(task)
        val photos = selfImgs.mapIndexed { idx, art ->
            val shortName = art.substringAfterLast('/')
            GalleryPhoto(
                sourceTaskId = taskId,
                artifact = art,
                channelTitle = chTitle,
                shortCaption = "#%02d · %s".format(idx + 1, shortName),
                eval = selfEvals[art]
            )
        }
        val videos = selfVids.mapIndexed { idx, art ->
            val shortName = art.substringAfterLast('/')
            GalleryVideo(
                sourceTaskId = taskId,
                artifact = art,
                channelTitle = chTitle,
                shortCaption = "#%02d · %s".format(idx + 1, shortName)
            )
        }
        groups += ChannelPhotoGroup(
            childId = null,
            channelTitle = chTitle,
            variant = variant,
            statusSpec = task.taskStatus(),
            photos = photos,
            videos = videos
        )
    }
    return groups
}

internal fun summarizeAndroidArchives(records: List<JSONObject>): String {
    if (records.isEmpty()) return ""
    val byCat = LinkedHashMap<String, Int>()
    val byModel = LinkedHashMap<String, Int>()
    for (rec in records) {
        val cat = rec.nullableString("category") ?: "工作"
        byCat[cat] = (byCat[cat] ?: 0) + 1
        val model = rec.nullableString("model_tag") ?: "默认模型"
        byModel[model] = (byModel[model] ?: 0) + 1
    }
    val catText = byCat.entries.joinToString(" / ") { "${it.key} ${it.value} 张" }
    val modText = byModel.entries.joinToString("、") { "${it.key} × ${it.value}" }
    return if (modText.isNotEmpty()) "$catText（$modText）" else catText
}

private val imageFetchPermits = Semaphore(4)
private val imageKeyLocks = ConcurrentHashMap<String, Mutex>()
private val lastDiskCachePruneAt = AtomicLong(0L)
private const val DISK_MEDIA_CACHE_MAX_BYTES = 96L * 1024L * 1024L

private object TaskBitmapCache {
    // 32 MiB LRU cache measured in KiB (RGB_565 for thumbs = 2 bytes/px, ARGB_8888 for full = 4 bytes/px)
    private val lru = object : LruCache<String, ImageBitmap>(32 * 1024) {
        override fun sizeOf(key: String, value: ImageBitmap): Int {
            val bytesPerPx = if (key.endsWith("::thumb")) 2L else 4L
            return ((value.width.toLong() * value.height.toLong() * bytesPerPx) / 1024L).toInt().coerceAtLeast(1)
        }
    }

    fun get(key: String): ImageBitmap? = synchronized(lru) { lru.get(key) }
    fun put(key: String, bmp: ImageBitmap) = synchronized(lru) { lru.put(key, bmp) }
}

private fun diskCacheFileFor(cacheDir: File?, cacheKey: String): File? {
    if (cacheDir == null) return null
    val dir = File(cacheDir, "media_thumbs").apply { mkdirs() }
    val sha = MessageDigest.getInstance("SHA-256")
        .digest(cacheKey.toByteArray(Charsets.UTF_8))
        .take(16)
        .joinToString("") { "%02x".format(it) }
    return File(dir, "$sha.img")
}

private fun pruneDiskMediaCacheIfNeeded(cacheDir: File?) {
    if (cacheDir == null) return
    val nowMs = System.currentTimeMillis()
    val prev = lastDiskCachePruneAt.get()
    if (nowMs - prev < 120_000L || !lastDiskCachePruneAt.compareAndSet(prev, nowMs)) return
    runCatching {
        val dir = File(cacheDir, "media_thumbs")
        val files = dir.listFiles()?.filter { it.isFile } ?: return
        var total = files.sumOf { it.length() }
        if (total <= DISK_MEDIA_CACHE_MAX_BYTES) return
        for (f in files.sortedBy { it.lastModified() }) {
            val len = f.length()
            if (f.delete()) total -= len
            if (total <= (DISK_MEDIA_CACHE_MAX_BYTES * 3L) / 4L) break
        }
    }
}

internal fun Hub.cachedThumbBitmap(taskId: String, artifact: String): ImageBitmap? =
    TaskBitmapCache.get("${connectionKey()}::$taskId::$artifact::512::thumb")

internal suspend fun Hub.loadTaskBitmap(
    taskId: String,
    artifact: String,
    maxDimPx: Int,
    thumb: Boolean = false,
    cacheDir: File? = null
): ImageBitmap? {
    val modeTag = if (thumb) "thumb" else "raw"
    val cacheKey = "${connectionKey()}::$taskId::$artifact::$maxDimPx::$modeTag"
    TaskBitmapCache.get(cacheKey)?.let { return it }
    return withContext(Dispatchers.IO) {
        val keyMutex = imageKeyLocks.computeIfAbsent(cacheKey) { Mutex() }
        keyMutex.withLock {
            TaskBitmapCache.get(cacheKey)?.let { return@withContext it }
            // Disk-cache BOTH thumbnails AND full-res Lightbox images so repeat opens & swipes cost 0 network bytes!
            val diskFile = diskCacheFileFor(cacheDir, cacheKey)
            var rawBytes: ByteArray? = diskFile?.takeIf { it.exists() && it.length() > 0L }?.let {
                runCatching { it.readBytes() }.getOrNull()
            }
            if (rawBytes == null || rawBytes.isEmpty()) {
                val urlPath = "/tasks/$taskId/raw?name=" + Uri.encode(artifact) + (if (thumb) "&thumb=1" else "")
                var lastErr: Throwable? = null
                for (attempt in 0 until 3) {
                    try {
                        val fetched = imageFetchPermits.withPermit { bytes(urlPath) }
                        if (fetched.isNotEmpty()) {
                            rawBytes = fetched
                            if (diskFile != null) {
                                runCatching {
                                    diskFile.writeBytes(fetched)
                                    pruneDiskMediaCacheIfNeeded(cacheDir)
                                }
                            }
                            break
                        }
                    } catch (e: CancellationException) {
                        throw e
                    } catch (t: Throwable) {
                        lastErr = t
                    }
                    if (attempt < 2) delay(if (attempt == 0) 300L else 700L)
                }
                if ((rawBytes == null || rawBytes.isEmpty()) && lastErr != null) throw lastErr
            }
            val raw = rawBytes ?: return@withContext null
            if (raw.isEmpty()) return@withContext null
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@withContext null
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= maxDimPx || bounds.outHeight / (sample * 2) >= maxDimPx) {
                sample *= 2
            }
            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = if (thumb) android.graphics.Bitmap.Config.RGB_565 else android.graphics.Bitmap.Config.ARGB_8888
            }
            val decoded = BitmapFactory.decodeByteArray(raw, 0, raw.size, decodeOpts) ?: return@withContext null
            decoded.asImageBitmap().also { TaskBitmapCache.put(cacheKey, it) }
        }
    }
}

private val mediaReviewPresets = listOf(
    "✓ 选片定稿符合预期，验收通过" to "选片定稿符合预期，验收通过",
    "✓ 交付符合预期，验收通过" to "交付符合预期，验收通过",
    "✗ 人物面部或风格存在偏差，请重生成" to "人物面部或风格存在偏差，请按要求重新生成",
    "✗ 未覆盖全部场景要求，请补齐重交" to "未覆盖全部场景要求，请补齐后重新提交"
)

@Composable
internal fun MediaGalleryPanel(
    task: JSONObject,
    groups: List<ChannelPhotoGroup>,
    archives: List<JSONObject>,
    hub: Hub,
    enabled: Boolean,
    onSelectTask: (String) -> Unit,
    onArchiveCompleted: () -> Unit,
    onDeriveFromMedia: (sourceTaskId: String, artifact: String?) -> Unit = { _, _ -> },
    onReviewDecision: (String, String) -> Unit
) {
    val t = tk
    val p = t.p
    val scope = rememberCoroutineScope()
    val taskId = task.optString("id")
    val status = task.optString("status")
    val allPhotos = remember(groups) { groups.flatMap { it.photos } }
    val allVideos = remember(groups) { groups.flatMap { it.videos } }
    val allSelectableCount = allPhotos.size + allVideos.size
    val videoOnly = allVideos.isNotEmpty() && allPhotos.isEmpty()
    val mediaUnit = if (videoOnly) "段" else "张"

    var selectedKeys by rememberSaveable(taskId) { mutableStateOf(emptyList<String>()) }
    var category by rememberSaveable(taskId) { mutableStateOf("工作") }
    var archiving by remember(taskId) { mutableStateOf(false) }
    var evaluating by remember(taskId) { mutableStateOf(false) }
    var autoEvalFired by rememberSaveable(taskId) { mutableStateOf(false) }
    var feedback by remember(taskId) { mutableStateOf<String?>(null) }
    var feedbackErr by remember(taskId) { mutableStateOf(false) }
    var showArchiveDetails by rememberSaveable(taskId) { mutableStateOf(false) }
    var reviewNote by rememberSaveable(taskId, status) { mutableStateOf(mediaReviewPresets.first().second) }
    var lightboxIndex by remember { mutableStateOf<Int?>(null) }

    LaunchedEffect(taskId, allPhotos.size, status) {
        if (!autoEvalFired && enabled && allPhotos.isNotEmpty() && allPhotos.any { it.eval == null } && status in listOf("待验收", "已通过")) {
            autoEvalFired = true
            runCatching {
                hub.post("/tasks/$taskId/evaluate-media", json("force" to false))
                onArchiveCompleted()
            }
        }
    }

    val validKeys = remember(allPhotos, allVideos) {
        (allPhotos.map { it.selectionKey } + allVideos.map { it.selectionKey }).toSet()
    }
    LaunchedEffect(validKeys) {
        if (selectedKeys.any { it !in validKeys }) {
            selectedKeys = selectedKeys.filter { it in validKeys }
        }
    }

    suspend fun performArchiveSelected(): Boolean {
        val chosenPairs = allPhotos.filter { it.selectionKey in selectedKeys }.map { it.sourceTaskId to it.artifact } +
            allVideos.filter { it.selectionKey in selectedKeys }.map { it.sourceTaskId to it.artifact }
        if (chosenPairs.isEmpty()) return false
        val selectionsArr = JSONArray()
        for ((srcId, art) in chosenPairs) {
            selectionsArr.put(JSONObject().apply {
                put("source_task_id", srcId)
                put("artifact", art)
            })
        }
        val payload = JSONObject().apply {
            put("selections", selectionsArr)
            put("category", category)
            put("scene", task.optString("title").replace(Regex("""^\[[^\]]+\]\s*"""), "").take(24))
        }
        val res = hub.post("/tasks/$taskId/archive-media", payload)
        val archivedArr = res.optJSONArray("archived") ?: res.optJSONArray("items")
        val itemsList = archivedArr?.objects().orEmpty()
        val cnt = res.optInt("count", itemsList.size)
        val summary = summarizeAndroidArchives(itemsList).ifEmpty { "$category $cnt $mediaUnit" }
        feedbackErr = false
        feedback = "✓ 本次已定稿归档 $cnt $mediaUnit：$summary"
        selectedKeys = emptyList()
        onArchiveCompleted()
        return true
    }

    Panel {
        // Row 1: Clean Flat Header + Quick Select Text Chips (Zero nested borders, Zero ellipsis!)
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                if (groups.size > 1) "多通道画廊" else if (videoOnly) "视频预览" else "图片画廊",
                color = p.text,
                fontWeight = FontWeight.SemiBold,
                fontSize = 15.sp,
                maxLines = 1,
                softWrap = false
            )
            Num(
                if (selectedKeys.isNotEmpty()) "已选 ${selectedKeys.size}/$allSelectableCount"
                else if (groups.size > 1) "${groups.size} 通道 · $allSelectableCount $mediaUnit"
                else "共 $allSelectableCount $mediaUnit",
                color = if (selectedKeys.isNotEmpty()) p.text else p.muted,
                size = 12.sp,
                modifier = Modifier.weight(1f)
            )
            if (allSelectableCount > 0) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    if (allPhotos.isNotEmpty()) {
                        Text(
                            "≥80分",
                            color = p.text,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier
                                .clip(RoundedCornerShape(5.dp))
                                .clickable {
                                    selectedKeys = allPhotos
                                        .filter { (it.eval?.score ?: -1) >= 80 && it.eval?.hasAnomaly == false }
                                        .map { it.selectionKey }
                                }
                                .padding(horizontal = 6.dp, vertical = 4.dp)
                        )
                    }
                    Text(
                        "全选",
                        color = p.text,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier
                            .clip(RoundedCornerShape(5.dp))
                            .clickable { selectedKeys = validKeys.toList() }
                            .padding(horizontal = 6.dp, vertical = 4.dp)
                    )
                    if (selectedKeys.isNotEmpty()) {
                        Text(
                            "清空",
                            color = p.muted,
                            fontSize = 12.sp,
                            modifier = Modifier
                                .clip(RoundedCornerShape(5.dp))
                                .clickable { selectedKeys = emptyList() }
                                .padding(horizontal = 6.dp, vertical = 4.dp)
                        )
                    }
                }
            }
        }

        // Row 2: Pixel-Aligned 32dp Category + Evaluate + Primary Archive Action (Full label, never "📦 ...")
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Segmented(listOf("工作" to "工作", "生活" to "生活"), category) { category = it }
            if (!videoOnly) {
                AppButton(
                    text = "评图",
                    onClick = {
                        evaluating = true
                        scope.launch {
                            try {
                                hub.post("/tasks/$taskId/evaluate-media", json("force" to true))
                                feedbackErr = false
                                feedback = "✓ 已更新人物脸一致性与异常项评分"
                                onArchiveCompleted()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: HttpFailure) {
                                feedbackErr = true
                                feedback = e.message ?: "评图失败"
                            } catch (_: Exception) {
                                feedbackErr = true
                                feedback = "评图请求失败"
                            } finally {
                                evaluating = false
                            }
                        }
                    },
                    kind = BtnKind.OUTLINE,
                    enabled = enabled && !evaluating && allPhotos.isNotEmpty(),
                    loading = evaluating,
                    small = true
                )
            }
            AppButton(
                text = if (selectedKeys.isNotEmpty()) "归档定稿 (${selectedKeys.size})" else "归档定稿",
                onClick = {
                    if (selectedKeys.isEmpty()) {
                        feedbackErr = true
                        feedback = if (videoOnly) "请先勾选视频下方「选入定稿」" else "请先点图片下方「选片」或在大图中勾选"
                        return@AppButton
                    }
                    archiving = true
                    scope.launch {
                        try {
                            performArchiveSelected()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: HttpFailure) {
                            feedbackErr = true
                            feedback = e.message ?: "归档失败"
                        } catch (_: Exception) {
                            feedbackErr = true
                            feedback = "归档失败，请检查网络连接"
                        } finally {
                            archiving = false
                        }
                    }
                },
                modifier = Modifier.weight(1f),
                enabled = enabled && !archiving && allSelectableCount > 0,
                loading = archiving,
                small = true
            )
        }

        AppButton(
            text = "以此任务继续衍生",
            onClick = { onDeriveFromMedia(taskId, null) },
            modifier = Modifier.fillMaxWidth(),
            kind = BtnKind.OUTLINE,
            enabled = enabled,
            small = true,
            icon = UiIcons.Repeat
        )

        if (!feedback.isNullOrBlank()) {
            Text(
                feedback!!,
                color = if (feedbackErr) p.err else p.ok,
                fontSize = 12.sp,
                lineHeight = 17.sp
            )
        }

        if (archives.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag("已归档 ${archives.size} 张", Tone.OK)
                    Text(
                        summarizeAndroidArchives(archives),
                        color = p.muted,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Text(
                        if (showArchiveDetails) "收起" else "明细",
                        color = p.muted,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier
                            .clip(RoundedCornerShape(4.dp))
                            .clickable { showArchiveDetails = !showArchiveDetails }
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
                if (showArchiveDetails) {
                    Column(
                        Modifier.fillMaxWidth().clip(t.shapeSm).background(p.surface2).padding(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        for (rec in archives.take(20)) {
                            Mono(
                                "[${rec.optString("category", "工作")}] ${rec.optString("file_name")}",
                                color = p.muted,
                                size = 11.sp,
                                lines = 2
                            )
                        }
                    }
                }
            }
        }

        // Inline Review Step (Flat, compact, harmonious — no nested brown box, no 3-line squeezed text!)
        if (status == "待验收") {
            HorizontalDivider(color = p.border, thickness = 1.dp)
            PresetSelectField(
                label = "验收结论",
                presets = mediaReviewPresets,
                value = reviewNote,
                onValueChange = { reviewNote = it },
                customPlaceholder = "补充自定义验收或打回说明…",
                enabled = enabled && !archiving,
                compact = true
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AppButton(
                    text = if (selectedKeys.isNotEmpty()) "定稿并通过 (${selectedKeys.size})" else "验收通过",
                    icon = Icons.Default.Check,
                    onClick = {
                        if (selectedKeys.isNotEmpty()) {
                            archiving = true
                            scope.launch {
                                try {
                                    performArchiveSelected()
                                    onReviewDecision("approve", reviewNote.trim().ifEmpty { "选片定稿符合预期，验收通过" })
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: HttpFailure) {
                                    feedbackErr = true
                                    feedback = e.message ?: "定稿归档失败"
                                } catch (_: Exception) {
                                    feedbackErr = true
                                    feedback = "定稿归档失败，请重试"
                                } finally {
                                    archiving = false
                                }
                            }
                        } else {
                            onReviewDecision("approve", reviewNote.trim().ifEmpty { "交付符合预期，验收通过" })
                        }
                    },
                    modifier = Modifier.weight(1f),
                    enabled = enabled && !archiving && allSelectableCount > 0,
                    loading = archiving,
                    small = true
                )
                AppButton(
                    text = "打回重做",
                    icon = Icons.Default.Close,
                    onClick = { onReviewDecision("reject", reviewNote.trim()) },
                    modifier = Modifier.weight(1f),
                    kind = BtnKind.DANGER,
                    enabled = enabled && !archiving && reviewNote.isNotBlank(),
                    small = true
                )
            }
        }

        HorizontalDivider(color = p.border.copy(alpha = .7f), thickness = 1.dp)

        // Photo Grids (Flat & edge-to-edge when single channel; clean section header when multi-channel!)
        var runningOffset = 0
        groups.forEachIndexed { gIdx, group ->
            val groupStartOffset = runningOffset
            runningOffset += group.photos.size

            if (gIdx > 0) {
                HorizontalDivider(color = p.border.copy(alpha = .6f), thickness = 1.dp)
            }
            if (groups.size > 1) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        group.channelTitle,
                        color = p.text,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    StatusTag(group.statusSpec)
                    Spacer(Modifier.weight(1f))
                    if (group.childId != null) {
                        Text(
                            "子任务 ›",
                            color = p.muted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier
                                .clip(RoundedCornerShape(4.dp))
                                .clickable { onSelectTask(group.childId) }
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        )
                    }
                }
            }
            if (group.videos.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (video in group.videos) {
                        val isVidSelected = video.selectionKey in selectedKeys
                        LightweightVideoCard(
                            hub = hub,
                            sourceTaskId = video.sourceTaskId,
                            artifact = video.artifact,
                            caption = video.shortCaption,
                            selected = isVidSelected,
                            onToggleSelect = {
                                selectedKeys = if (isVidSelected) selectedKeys - video.selectionKey
                                else selectedKeys + video.selectionKey
                            }
                        )
                    }
                }
            }
            if (group.photos.isEmpty() && group.videos.isEmpty()) {
                Muted("该通道当前暂无媒体输出（${group.statusSpec.label}）")
            } else if (group.photos.isNotEmpty()) {
                val rows = group.photos.chunked(2)
                rows.forEachIndexed { rIdx, pair ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        pair.forEachIndexed { cIdx, photo ->
                            val globalIndex = groupStartOffset + rIdx * 2 + cIdx
                            val isSelected = photo.selectionKey in selectedKeys
                            PhotoThumbCard(
                                photo = photo,
                                indexLabel = "#%02d".format(cIdx + rIdx * 2 + 1),
                                hub = hub,
                                selected = isSelected,
                                enabled = enabled,
                                modifier = Modifier.weight(1f),
                                onOpenLightbox = { lightboxIndex = globalIndex },
                                onDerivePhoto = { onDeriveFromMedia(photo.sourceTaskId, photo.artifact) },
                                onToggleSelect = {
                                    selectedKeys = if (isSelected) selectedKeys - photo.selectionKey
                                    else selectedKeys + photo.selectionKey
                                }
                            )
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }
    }

    val openIdx = lightboxIndex
    if (openIdx != null && allPhotos.isNotEmpty()) {
        LightboxPagerDialog(
            photos = allPhotos,
            initialIndex = openIdx.coerceIn(0, allPhotos.lastIndex),
            hub = hub,
            selectedKeys = selectedKeys.toSet(),
            enabled = enabled,
            onToggleSelect = { key ->
                selectedKeys = if (key in selectedKeys) selectedKeys - key else selectedKeys + key
            },
            onDerivePhoto = { photo ->
                lightboxIndex = null
                onDeriveFromMedia(photo.sourceTaskId, photo.artifact)
            },
            onDismiss = { lightboxIndex = null }
        )
    }
}

@Composable
private fun EvalScoreSmallLine(eval: PhotoEvalInfo?, maxLines: Int = 2) {
    val p = tk.p
    if (eval == null) {
        Text(
            "待负责人评图",
            color = p.muted,
            fontSize = 11.sp,
            lineHeight = 15.sp,
            maxLines = 1
        )
        return
    }
    val scoreColor = when {
        eval.score == 0 || eval.hasAnomaly || !eval.faceConsistent -> p.err
        eval.score >= 85 -> p.ok
        eval.score >= 70 -> p.info
        else -> p.warn
    }
    val label = if (eval.score == 0 || eval.hasAnomaly || !eval.faceConsistent) {
        "0分 · ${eval.summary.ifBlank { "检出异常项" }}"
    } else {
        "${eval.score}分 · ${eval.summary.ifBlank { "脸一致·无异常" }}"
    }
    Text(
        label,
        color = scoreColor,
        fontSize = 11.5.sp,
        lineHeight = 15.5.sp,
        fontWeight = FontWeight.Medium,
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis
    )
}

@Composable
private fun LightboxEvalOverlayCard(eval: PhotoEvalInfo?) {
    val p = tk.p
    if (eval == null) {
        Row(
            Modifier.fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(Color(0x990D1322))
                .border(1.dp, Color(0x26FFFFFF), RoundedCornerShape(8.dp))
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text("待负责人评估打分（可点击画廊「评图」触发评估）", color = Color(0xFFCBD5E1), fontSize = 12.sp, lineHeight = 17.sp)
        }
        return
    }
    val isZero = eval.score == 0 || eval.hasAnomaly || !eval.faceConsistent
    val scoreColor = when {
        isZero -> p.err
        eval.score >= 85 -> p.ok
        eval.score >= 70 -> p.info
        else -> p.warn
    }
    val leadName = agentLabel(eval.lead)
    val subMetrics = if (!isZero && (eval.compositionScore != null || eval.lightingScore != null)) {
        " · 构图 ${eval.compositionScore ?: "-"} / 光线 ${eval.lightingScore ?: "-"}"
    } else ""
    val detailText = if (isZero) {
        "0分（检出异常一票否决）· ${eval.summary.ifBlank { "人物面部不一致或肢体五官异常" }} · 负责人 $leadName"
    } else {
        "${eval.score}分 · ${eval.summary.ifBlank { "人物脸一致·五官手脚正常" }}$subMetrics · 负责人 $leadName"
    }
    Box(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(Color(0xA60B101E))
            .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
        Text(
            text = detailText,
            color = scoreColor,
            fontSize = 12.5.sp,
            lineHeight = 18.sp,
            fontWeight = FontWeight.Medium,
            softWrap = true
        )
    }
}

@Composable
private fun PhotoThumbCard(
    photo: GalleryPhoto,
    indexLabel: String,
    hub: Hub,
    selected: Boolean,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onOpenLightbox: () -> Unit,
    onDerivePhoto: () -> Unit = {},
    onToggleSelect: () -> Unit
) {
    val t = tk
    val p = t.p
    val context = LocalContext.current
    var bitmap by remember(photo.selectionKey) { mutableStateOf(hub.cachedThumbBitmap(photo.sourceTaskId, photo.artifact)) }
    var loadFailed by remember(photo.selectionKey) { mutableStateOf(false) }
    var retryTick by remember(photo.selectionKey) { mutableIntStateOf(0) }

    LaunchedEffect(photo.selectionKey, retryTick) {
        if (bitmap != null && retryTick == 0) return@LaunchedEffect
        loadFailed = false
        try {
            bitmap = hub.loadTaskBitmap(
                taskId = photo.sourceTaskId,
                artifact = photo.artifact,
                maxDimPx = 512,
                thumb = true,
                cacheDir = context.cacheDir
            )
            if (bitmap == null) loadFailed = true
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            loadFailed = true
        }
    }

    val cardShape = RoundedCornerShape(10.dp)
    // 安静版：选中图卡用中性加深描边（不再用强调色）。
    val borderCol = if (selected) p.text.copy(alpha = .7f) else p.border
    Column(
        modifier
            .clip(cardShape)
            .background(p.surface2)
            .border(if (selected) 1.5.dp else 1.dp, borderCol, cardShape)
            .padding(5.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        // Clean 1:1 image area — NO badges covering image pixels!
        Box(
            Modifier.fillMaxWidth()
                .aspectRatio(1f)
                .clip(RoundedCornerShape(7.dp))
                .background(p.surface3)
                .clickable {
                    if (loadFailed) retryTick++ else onOpenLightbox()
                },
            contentAlignment = Alignment.Center
        ) {
            when {
                bitmap != null -> Image(
                    bitmap = bitmap!!,
                    contentDescription = photo.shortCaption,
                    modifier = Modifier.fillMaxSize(),
                    contentScale = ContentScale.Crop
                )
                loadFailed -> Text("点击重试", color = p.muted, fontSize = 12.sp)
                else -> CircularProgressIndicator(Modifier.size(22.dp), color = p.accent, strokeWidth = 2.dp)
            }
        }

        Column(
            Modifier.fillMaxWidth().padding(horizontal = 2.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            EvalScoreSmallLine(photo.eval, maxLines = 2)

            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                Row(
                    Modifier.weight(1f)
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (selected) tk.selectedBg else p.surface)
                        .clickable(onClick = onToggleSelect)
                        .padding(horizontal = 7.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Mono(indexLabel, color = p.muted, size = 11.sp)
                    Text(
                        if (selected) "☑ 已选" else "☐ 选片",
                        color = p.text,
                        fontSize = 11.5.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                        maxLines = 1,
                        softWrap = false
                    )
                }
                Box(
                    Modifier.clip(RoundedCornerShape(6.dp))
                        .background(p.surface)
                        .clickable(enabled = enabled, onClick = onDerivePhoto)
                        .padding(horizontal = 7.dp, vertical = 5.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                        InlineIcon(UiIcons.Repeat, p.muted, 12.dp)
                        Text("衍生", color = p.text, fontSize = 11.5.sp, maxLines = 1, softWrap = false)
                    }
                }
            }
        }
    }
}

@Composable
private fun LightboxPagerDialog(
    photos: List<GalleryPhoto>,
    initialIndex: Int,
    hub: Hub,
    selectedKeys: Set<String>,
    enabled: Boolean = true,
    onToggleSelect: (String) -> Unit,
    onDerivePhoto: (GalleryPhoto) -> Unit = {},
    onDismiss: () -> Unit
) {
    val p = tk.p
    val context = LocalContext.current
    val pagerState = rememberPagerState(initialPage = initialIndex, pageCount = { photos.size })
    val currentPhoto = photos.getOrNull(pagerState.currentPage) ?: photos.first()
    val isSelected = currentPhoto.selectionKey in selectedKeys
    var activePageZoom by remember { mutableFloatStateOf(1f) }
    var hudVisible by remember { mutableStateOf(true) }

    LaunchedEffect(pagerState.currentPage) {
        activePageZoom = 1f
        // Preload adjacent neighbor images into RAM + Disk cache so horizontal swipe is 0ms instant!
        if (photos.size > 1) {
            for (delta in listOf(1, -1)) {
                val neighborIdx = (pagerState.currentPage + delta + photos.size) % photos.size
                val neighbor = photos[neighborIdx]
                launch(Dispatchers.IO) {
                    runCatching {
                        hub.loadTaskBitmap(
                            taskId = neighbor.sourceTaskId,
                            artifact = neighbor.artifact,
                            maxDimPx = 2048,
                            thumb = false,
                            cacheDir = context.cacheDir
                        )
                    }
                }
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Color(0xFA05070E),
            contentColor = Color(0xFFF3F5FC)
        ) {
            // Full-Viewport Stage: Image fills 100% of screen; Close & Bottom Translucent Scrim float over without shrinking viewport!
            Box(Modifier.fillMaxSize()) {
                HorizontalPager(
                    state = pagerState,
                    userScrollEnabled = activePageZoom <= 1.02f,
                    modifier = Modifier.fillMaxSize()
                ) { page ->
                    val item = photos[page]
                    val thumbFallback = remember(item.selectionKey) {
                        hub.cachedThumbBitmap(item.sourceTaskId, item.artifact)
                    }
                    var fullBmp by remember(item.selectionKey) { mutableStateOf<ImageBitmap?>(null) }
                    var failed by remember(item.selectionKey) { mutableStateOf(false) }
                    var retryCount by remember(item.selectionKey) { mutableIntStateOf(0) }
                    var zoomScale by remember(item.selectionKey) { mutableFloatStateOf(1f) }
                    var panX by remember(item.selectionKey) { mutableFloatStateOf(0f) }
                    var panY by remember(item.selectionKey) { mutableFloatStateOf(0f) }

                    LaunchedEffect(pagerState.currentPage, page) {
                        if (pagerState.currentPage != page) {
                            zoomScale = 1f
                            panX = 0f
                            panY = 0f
                        }
                    }
                    LaunchedEffect(zoomScale, pagerState.currentPage) {
                        if (pagerState.currentPage == page) {
                            activePageZoom = zoomScale
                        }
                    }

                    LaunchedEffect(item.selectionKey, retryCount) {
                        failed = false
                        try {
                            fullBmp = hub.loadTaskBitmap(
                                taskId = item.sourceTaskId,
                                artifact = item.artifact,
                                maxDimPx = 2048,
                                thumb = false,
                                cacheDir = context.cacheDir
                            )
                            if (fullBmp == null && thumbFallback == null) failed = true
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            if (thumbFallback == null) failed = true
                        }
                    }

                    val displayBmp = fullBmp ?: thumbFallback
                    Box(
                        Modifier.fillMaxSize()
                            .pointerInput(item.selectionKey) {
                                detectTapGestures(
                                    onTap = { hudVisible = !hudVisible },
                                    onDoubleTap = {
                                        if (zoomScale > 1.05f) {
                                            zoomScale = 1f
                                            panX = 0f
                                            panY = 0f
                                        } else {
                                            zoomScale = 2.4f
                                            panX = 0f
                                            panY = 0f
                                        }
                                    }
                                )
                            }
                            .pointerInput(item.selectionKey) {
                                awaitEachGesture {
                                    awaitFirstDown(requireUnconsumed = false)
                                    do {
                                        val event = awaitPointerEvent()
                                        val pressedCount = event.changes.count { it.pressed }
                                        if (pressedCount >= 2) {
                                            val zoomChange = event.calculateZoom()
                                            val panChange = event.calculatePan()
                                            val nextZoom = (zoomScale * zoomChange).coerceIn(1f, 4f)
                                            zoomScale = nextZoom
                                            if (nextZoom > 1.02f) {
                                                val maxX = ((nextZoom - 1f) * size.width * 0.5f).coerceAtLeast(1f)
                                                val maxY = ((nextZoom - 1f) * size.height * 0.5f).coerceAtLeast(1f)
                                                panX = (panX + panChange.x).coerceIn(-maxX, maxX)
                                                panY = (panY + panChange.y).coerceIn(-maxY, maxY)
                                            } else {
                                                panX = 0f
                                                panY = 0f
                                            }
                                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                                        } else if (pressedCount == 1 && zoomScale > 1.02f) {
                                            val panChange = event.calculatePan()
                                            val maxX = ((zoomScale - 1f) * size.width * 0.5f).coerceAtLeast(1f)
                                            val maxY = ((zoomScale - 1f) * size.height * 0.5f).coerceAtLeast(1f)
                                            panX = (panX + panChange.x).coerceIn(-maxX, maxX)
                                            panY = (panY + panChange.y).coerceIn(-maxY, maxY)
                                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                                        }
                                    } while (event.changes.any { it.pressed })
                                    if (zoomScale <= 1.03f) {
                                        zoomScale = 1f
                                        panX = 0f
                                        panY = 0f
                                    }
                                }
                            },
                        contentAlignment = Alignment.Center
                    ) {
                        when {
                            displayBmp != null -> {
                                Image(
                                    bitmap = displayBmp,
                                    contentDescription = item.lightboxLabel,
                                    modifier = Modifier.fillMaxSize().graphicsLayer {
                                        scaleX = zoomScale
                                        scaleY = zoomScale
                                        translationX = panX
                                        translationY = panY
                                    },
                                    contentScale = ContentScale.Fit
                                )
                                if (fullBmp == null) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.align(Alignment.Center).size(24.dp),
                                        color = p.accent,
                                        strokeWidth = 2.dp
                                    )
                                }
                            }
                            failed -> Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text("原图加载超时，点击重试", color = Color(0xFF94A3B8), fontSize = 13.sp)
                                AppButton("重新加载", { retryCount++ }, kind = BtnKind.OUTLINE, small = true, icon = Icons.Default.Refresh)
                            }
                            else -> CircularProgressIndicator(color = p.accent)
                        }
                    }
                }

                // Floating Top-Right Close Button (Fixed position, steals 0dp of vertical viewport!)
                Box(
                    Modifier.align(Alignment.TopEnd)
                        .statusBarsPadding()
                        .padding(top = 10.dp, end = 12.dp)
                        .clip(RoundedCornerShape(20.dp))
                        .background(Color(0x990A0E1A))
                        .border(1.dp, Color(0x33FFFFFF), RoundedCornerShape(20.dp))
                        .clickable(onClick = onDismiss)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text("✕", color = Color(0xFFF8FAFC), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                }

                // Bottom Semi-Transparent Scrim Overlay: Full-width multi-line evaluation + page counter & select button!
                AnimatedVisibility(
                    visible = hudVisible,
                    enter = fadeIn(),
                    exit = fadeOut(),
                    modifier = Modifier.align(Alignment.BottomCenter)
                ) {
                    Column(
                        Modifier.fillMaxWidth()
                            .background(
                                Brush.verticalGradient(
                                    colors = listOf(
                                        Color.Transparent,
                                        Color(0xA8060913),
                                        Color(0xE6060913)
                                    )
                                )
                            )
                            .navigationBarsPadding()
                            .padding(start = 14.dp, top = 28.dp, end = 14.dp, bottom = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        // Tier 1: Full-width evaluation text (never squeezed in the middle, never single-line truncated!)
                        LightboxEvalOverlayCard(currentPhoto.eval)

                        // Tier 2: Page counter + channel caption on left, Select/Finalize action on right
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            StatusTag("${pagerState.currentPage + 1} / ${photos.size}", Tone.NEU)
                            Text(
                                "${currentPhoto.channelTitle} · #%02d".format(pagerState.currentPage + 1),
                                color = Color(0xFFE2E8F0),
                                fontSize = 12.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            Box(
                                Modifier.clip(RoundedCornerShape(8.dp))
                                    .background(Color(0x990F172A))
                                    .border(1.dp, Color(0x40FFFFFF), RoundedCornerShape(8.dp))
                                    .clickable(enabled = enabled) { onDerivePhoto(currentPhoto) }
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    InlineIcon(UiIcons.Repeat, Color(0xFFF8FAFC), 13.dp)
                                    Text(
                                        "衍生",
                                        color = Color(0xFFF8FAFC),
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            }
                            Box(
                                Modifier.clip(RoundedCornerShape(8.dp))
                                    .background(if (isSelected) Color(0xFFF1F1F3) else Color(0x990F172A))
                                    .border(
                                        1.dp,
                                        if (isSelected) Color.Transparent else Color(0x40FFFFFF),
                                        RoundedCornerShape(8.dp)
                                    )
                                    .clickable { onToggleSelect(currentPhoto.selectionKey) }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    if (isSelected) "☑ 已选定稿" else "☐ 选片定稿",
                                    color = if (isSelected) Color(0xFF0B0B0C) else Color(0xFFF8FAFC),
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
