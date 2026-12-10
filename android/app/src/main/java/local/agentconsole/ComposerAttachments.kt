package local.agentconsole

import android.content.ClipData
import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Image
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Base64
import java.util.Date
import java.util.Locale

internal const val MAX_ANDROID_SINGLE_BYTES: Long = 25L * 1024L * 1024L
internal const val MAX_ANDROID_TOTAL_BYTES: Long = 50L * 1024L * 1024L
internal const val MAX_ANDROID_ATTACHMENT_COUNT: Int = 24

internal data class StagedAttachment(
    val id: String,
    val name: String,
    val localPath: String,
    val size: Long,
    val mime: String = ""
)

internal data class AndroidAttachmentMeta(
    val isImage: Boolean,
    val kind: String,
    val badge: String,
    val stem: String,
    val extDisplay: String,
    val ext: String,
    val supported: Boolean
)

private val androidAllowedInputExtensions = setOf(
    "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif", "tif", "tiff", "heic", "heif",
    "doc", "docx", "wps", "rtf", "xls", "xlsx", "csv", "tsv", "numbers", "ppt", "pptx", "key",
    "md", "markdown", "mdx", "pdf", "txt", "log", "json", "jsonl", "yaml", "yml", "toml", "xml",
    "sql", "html", "css", "zip", "tgz", "tar.gz"
)

private val mimeToFallbackExt = mapOf(
    "image/png" to "png",
    "image/jpeg" to "jpg",
    "image/jpg" to "jpg",
    "image/webp" to "webp",
    "image/gif" to "gif",
    "image/svg+xml" to "svg",
    "application/msword" to "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
    "application/vnd.ms-excel" to "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" to "xlsx",
    "text/csv" to "csv",
    "application/vnd.ms-powerpoint" to "ppt",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation" to "pptx",
    "text/markdown" to "md",
    "text/x-markdown" to "md",
    "application/pdf" to "pdf",
    "text/plain" to "txt",
    "application/json" to "json",
    "application/zip" to "zip"
)

internal fun classifyAndroidAttachment(name: String, mime: String = ""): AndroidAttachmentMeta {
    val raw = name.trim()
    val lower = raw.lowercase(Locale.ROOT)
    val isTarGz = lower.endsWith(".tar.gz")
    val dot = if (isTarGz) raw.length - 7 else raw.lastIndexOf('.')
    val rawExt = when {
        isTarGz -> "tar.gz"
        dot > 0 -> lower.substring(dot + 1)
        else -> ""
    }
    val cleanMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
    val ext = if (rawExt.isNotEmpty() && rawExt in androidAllowedInputExtensions) rawExt
    else mimeToFallbackExt[cleanMime] ?: rawExt
    val stem = if (dot > 0) raw.substring(0, dot) else raw
    val extDisplay = when {
        dot > 0 -> raw.substring(dot)
        ext.isNotEmpty() -> ".$ext"
        else -> ""
    }
    val isImg = cleanMime.startsWith("image/") || ext in setOf(
        "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif", "tif", "tiff", "heic", "heif"
    )
    if (isImg) {
        val badge = (ext.ifEmpty { "IMG" }).uppercase(Locale.ROOT).take(4)
        return AndroidAttachmentMeta(true, "image", badge, stem, extDisplay, ext.ifEmpty { "png" }, ext.isEmpty() || ext in androidAllowedInputExtensions || cleanMime.startsWith("image/"))
    }
    val kind = when (ext) {
        "doc", "docx", "wps", "rtf" -> "word"
        "xls", "xlsx", "csv", "tsv", "numbers" -> "excel"
        "ppt", "pptx", "key" -> "ppt"
        "md", "markdown", "mdx" -> "markdown"
        "pdf" -> "pdf"
        else -> "file"
    }
    val badge = when (ext) {
        "doc" -> "DOC"
        "docx", "wps", "rtf" -> "DOCX"
        "csv" -> "CSV"
        "tsv" -> "TSV"
        "xls", "xlsx", "numbers" -> "XLSX"
        "ppt" -> "PPT"
        "pptx", "key" -> "PPTX"
        "md", "markdown", "mdx" -> "MD"
        "pdf" -> "PDF"
        else -> ext.uppercase(Locale.ROOT).take(4).ifEmpty { "FILE" }
    }
    return AndroidAttachmentMeta(
        isImage = false,
        kind = kind,
        badge = badge,
        stem = stem,
        extDisplay = extDisplay,
        ext = ext,
        supported = ext in androidAllowedInputExtensions
    )
}

internal fun deduplicateAndroidAttachmentName(
    rawName: String?,
    mime: String = "",
    existingNames: Set<String> = emptySet(),
    fallbackSeq: Int = 1
): String {
    val cleanMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
    val ts = SimpleDateFormat("HHmmss", Locale.US).format(Date())
    var candidateRaw = rawName?.trim().orEmpty()
    if (candidateRaw.isEmpty() || candidateRaw.matches(Regex("^image\\.(png|jpe?g|webp|gif)$", RegexOption.IGNORE_CASE))) {
        val ext = mimeToFallbackExt[cleanMime] ?: if (cleanMime.startsWith("image/")) cleanMime.substringAfter('/').take(4) else "bin"
        candidateRaw = if (cleanMime.startsWith("image/")) "图片_${ts}_$fallbackSeq.$ext" else "附件_${ts}_$fallbackSeq.$ext"
    }
    candidateRaw = candidateRaw.replace(Regex("[\\\\/:\\u0000\\s]+"), "_")
    val meta = classifyAndroidAttachment(candidateRaw, cleanMime)
    val extPart = meta.extDisplay.ifEmpty { if (meta.ext.isNotEmpty()) ".${meta.ext}" else "" }
    val safeStem = meta.stem
        .replace(Regex("[^\\p{L}\\p{N}._()\\[\\]-]+"), "_")
        .trim('.', '_', '-')
        .ifEmpty { if (meta.isImage) "image" else "attachment" }
        .take(68)
    val lowerSet = existingNames.map { it.lowercase(Locale.ROOT) }.toSet()
    var finalName = "$safeStem$extPart"
    var idx = 2
    while (finalName.lowercase(Locale.ROOT) in lowerSet) {
        finalName = "${safeStem}_$idx$extPart"
        idx++
    }
    return finalName
}

internal fun formatAndroidAttachmentBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    if (bytes < 1024L) return "$bytes B"
    if (bytes < 1024L * 1024L) {
        val kb = bytes / 1024.0
        return if (bytes < 10240L) String.format(Locale.US, "%.1f KB", kb) else "${kb.toLong()} KB"
    }
    return String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

internal fun serializeStagedAttachments(items: List<StagedAttachment>): String {
    if (items.isEmpty()) return ""
    return items.joinToString("\n") { item ->
        val cleanId = item.id.replace("\t", " ").replace("\n", " ")
        val cleanName = item.name.replace("\t", "_").replace("\n", "_")
        val cleanMime = item.mime.replace("\t", " ").replace("\n", " ")
        val cleanPath = item.localPath.replace("\t", " ").replace("\n", " ")
        "$cleanId\t$cleanName\t${item.size}\t$cleanMime\t$cleanPath"
    }
}

internal fun deserializeStagedAttachments(raw: String, verifyExists: Boolean = true): List<StagedAttachment> {
    if (raw.isBlank()) return emptyList()
    return buildList {
        for ((i, line) in raw.lineSequence().withIndex()) {
            if (line.isBlank()) continue
            val parts = line.split('\t', limit = 5)
            if (parts.size < 5) continue
            val path = parts[4]
            if (path.isBlank()) continue
            val f = File(path)
            if (verifyExists && (!f.isFile || f.length() <= 0L)) continue
            val parsedSize = parts[2].toLongOrNull() ?: 0L
            add(
                StagedAttachment(
                    id = parts[0].ifBlank { "att-$i" },
                    name = parts[1].ifBlank { f.name },
                    localPath = path,
                    size = if (verifyExists) f.length() else parsedSize,
                    mime = parts[3]
                )
            )
        }
    }
}

internal fun encodeStagedAttachmentsEntries(items: List<StagedAttachment>): List<Map<String, String>> {
    val encoder = Base64.getEncoder()
    return buildList {
        for (item in items) {
            val file = File(item.localPath)
            if (!file.isFile || file.length() <= 0L) continue
            val bytes = file.readBytes()
            val entry = linkedMapOf(
                "name" to item.name,
                "data_base64" to encoder.encodeToString(bytes)
            )
            if (item.mime.isNotBlank()) entry["mime"] = item.mime
            add(entry)
        }
    }
}

internal fun encodeStagedAttachmentsJson(items: List<StagedAttachment>): JSONArray {
    val arr = JSONArray()
    for (entry in encodeStagedAttachmentsEntries(items)) {
        val obj = JSONObject()
        for ((k, v) in entry) obj.put(k, v)
        arr.put(obj)
    }
    return arr
}

internal fun extractUrisFromClipData(clipData: ClipData?): List<Uri> {
    if (clipData == null) return emptyList()
    val out = ArrayList<Uri>(clipData.itemCount)
    for (i in 0 until clipData.itemCount) {
        val u = clipData.getItemAt(i)?.uri
        if (u != null) out.add(u)
    }
    return out
}

internal fun clearComposerStagedDir(context: Context) {
    runCatching {
        context.cacheDir.resolve("composer_staged").deleteRecursively()
        context.cacheDir.resolve("composer_captures").deleteRecursively()
    }
}

internal fun stageComposerUris(
    context: Context,
    uris: List<Uri>,
    existing: List<StagedAttachment>,
    defaultPrefixName: String? = null
): Pair<List<StagedAttachment>, String?> {
    if (uris.isEmpty()) return existing to null
    if (existing.size + uris.size > MAX_ANDROID_ATTACHMENT_COUNT) {
        return existing to "单任务最多添加 $MAX_ANDROID_ATTACHMENT_COUNT 个附件"
    }
    val resolver = context.contentResolver
    val stageDir = context.cacheDir.resolve("composer_staged").apply { mkdirs() }
    val nextList = existing.toMutableList()
    val usedNames = nextList.map { it.name }.toMutableSet()
    var totalBytes = nextList.sumOf { it.size }
    var firstWarning: String? = null

    for ((idx, uri) in uris.withIndex()) {
        val mime = runCatching { resolver.getType(uri).orEmpty() }.getOrDefault("")
        var displayName: String? = defaultPrefixName
        if (displayName == null) {
            runCatching {
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val col = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (col >= 0 && !cursor.isNull(col)) displayName = cursor.getString(col)
                    }
                }
            }
            if (displayName.isNullOrBlank()) displayName = uri.lastPathSegment?.substringAfterLast('/')
        }
        val finalName = deduplicateAndroidAttachmentName(displayName, mime, usedNames, nextList.size + idx + 1)
        val meta = classifyAndroidAttachment(finalName, mime)
        if (!meta.supported) {
            if (firstWarning == null) firstWarning = "暂不支持「$finalName」格式"
            continue
        }
        if (finalName.matches(Regex("^(?:\\.env.*|config\\.json|dot-auth\\.json)$", RegexOption.IGNORE_CASE))) {
            if (firstWarning == null) firstWarning = "禁止上传敏感配置文件「$finalName」"
            continue
        }

        val id = "satt-${System.nanoTime()}-$idx"
        val targetFile = File(stageDir, "${id}_$finalName")
        var copied = 0L
        var tooLargeSingle = false
        var tooLargeTotal = false
        val ok = runCatching {
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(targetFile).use { out ->
                    val buf = ByteArray(32 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        copied += n
                        if (copied > MAX_ANDROID_SINGLE_BYTES) {
                            tooLargeSingle = true
                            break
                        }
                        if (totalBytes + copied > MAX_ANDROID_TOTAL_BYTES) {
                            tooLargeTotal = true
                            break
                        }
                        out.write(buf, 0, n)
                    }
                }
            } != null
        }.getOrDefault(false)

        if (!ok || tooLargeSingle || tooLargeTotal || copied <= 0L) {
            targetFile.delete()
            if (firstWarning == null) {
                firstWarning = when {
                    tooLargeSingle -> "「$finalName」超过 25MB 单文件上限"
                    tooLargeTotal -> "附件总体积超过 50MB 上限"
                    else -> "无法读取文件「$finalName」"
                }
            }
            if (tooLargeTotal) break
            continue
        }
        totalBytes += copied
        usedNames.add(finalName)
        nextList.add(StagedAttachment(id = id, name = finalName, localPath = targetFile.absolutePath, size = copied, mime = mime))
    }
    return nextList to firstWarning
}

private fun decodeStagedThumbnail(path: String, reqPx: Int = 180): ImageBitmap? = runCatching {
    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, opts)
    if (opts.outWidth <= 0 || opts.outHeight <= 0) return null
    var sample = 1
    while (opts.outWidth / (sample * 2) >= reqPx && opts.outHeight / (sample * 2) >= reqPx) {
        sample *= 2
    }
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
    BitmapFactory.decodeFile(path, decodeOpts)?.asImageBitmap()
}.getOrNull()

private fun docAccentColor(kind: String, fallback: Color): Color = when (kind) {
    "word" -> Color(0xFF5B8DEF)
    "excel" -> Color(0xFF4AA87D)
    "ppt" -> Color(0xFFD98245)
    "markdown" -> Color(0xFF9577D4)
    "pdf" -> Color(0xFFD46868)
    else -> fallback
}

/**
 * Quiet UI 单行 52dp 横向附件条（仅在存在已选图片/文件时展开，零冗余统计顶栏）。
 */
@Composable
internal fun QuietComposerAttachmentStrip(
    attachments: List<StagedAttachment>,
    onRemove: (StagedAttachment) -> Unit,
    onInsertRef: (StagedAttachment) -> Unit,
    modifier: Modifier = Modifier
) {
    if (attachments.isEmpty()) return
    val p = tk.p
    var previewItem by remember { mutableStateOf<StagedAttachment?>(null) }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, bottom = 10.dp)
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(7.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        for (att in attachments) {
            key(att.id) {
                val meta = remember(att.name, att.mime) { classifyAndroidAttachment(att.name, att.mime) }
                if (meta.isImage) {
                    val thumb by produceState<ImageBitmap?>(initialValue = null, att.localPath) {
                        value = withContext(Dispatchers.IO) { decodeStagedThumbnail(att.localPath, 192) }
                    }
                    Box(
                        Modifier
                            .size(52.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(p.surface2)
                            .border(1.dp, p.border, RoundedCornerShape(8.dp))
                            .clickable { previewItem = att }
                    ) {
                        if (thumb != null) {
                            Image(
                                bitmap = thumb!!,
                                contentDescription = att.name,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize()
                            )
                        } else {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Text(meta.badge, color = p.muted, fontSize = 10.sp, fontWeight = FontWeight.Bold)
                            }
                        }
                        Box(
                            Modifier
                                .align(Alignment.TopEnd)
                                .padding(3.dp)
                                .size(18.dp)
                                .clip(CircleShape)
                                .background(Color(0xB80C0E14))
                                .clickable(role = Role.Button) { onRemove(att) },
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Default.Close, contentDescription = "移除 ${att.name}", tint = Color(0xFFF4F4F6), modifier = Modifier.size(11.dp))
                        }
                    }
                } else {
                    val badgeColor = docAccentColor(meta.kind, p.muted)
                    Row(
                        Modifier
                            .height(52.dp)
                            .width(174.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(p.surface2)
                            .border(1.dp, p.border, RoundedCornerShape(8.dp))
                            .clickable { onInsertRef(att) }
                            .padding(start = 8.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Box(
                            Modifier
                                .size(width = 32.dp, height = 36.dp)
                                .clip(RoundedCornerShape(5.dp))
                                .background(badgeColor.copy(alpha = 0.12f))
                                .border(1.dp, badgeColor.copy(alpha = 0.28f), RoundedCornerShape(5.dp)),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                meta.badge,
                                color = badgeColor,
                                fontSize = 9.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1
                            )
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    meta.stem,
                                    color = p.text,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                                if (meta.extDisplay.isNotEmpty()) {
                                    Text(meta.extDisplay, color = p.muted, fontSize = 12.sp, maxLines = 1, softWrap = false)
                                }
                            }
                            Text(
                                formatAndroidAttachmentBytes(att.size),
                                color = p.muted,
                                fontSize = 10.5.sp,
                                maxLines = 1
                            )
                        }
                        Box(
                            Modifier
                                .size(22.dp)
                                .clip(CircleShape)
                                .clickable(role = Role.Button) { onRemove(att) },
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Default.Close, contentDescription = "移除 ${att.name}", tint = p.muted, modifier = Modifier.size(13.dp))
                        }
                    }
                }
            }
        }
    }

    val curPreview = previewItem
    if (curPreview != null) {
        val fullBmp by produceState<ImageBitmap?>(initialValue = null, curPreview.localPath) {
            value = withContext(Dispatchers.IO) { decodeStagedThumbnail(curPreview.localPath, 1440) }
        }
        Dialog(onDismissRequest = { previewItem = null }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(Color(0xDD06080E))
                    .clickable { previewItem = null }
                    .padding(20.dp),
                contentAlignment = Alignment.Center
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (fullBmp != null) {
                        Image(
                            bitmap = fullBmp!!,
                            contentDescription = curPreview.name,
                            contentScale = ContentScale.Fit,
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(1f, fill = false)
                                .clip(RoundedCornerShape(10.dp))
                        )
                    }
                    Text(
                        "${curPreview.name} · ${formatAndroidAttachmentBytes(curPreview.size)}",
                        color = Color(0xFFE5E7EB),
                        fontSize = 12.5.sp
                    )
                }
            }
        }
    }
}

/**
 * 纯会话微感知「+」按钮：默认态与周边 28dp ToolChip 同材质单色静默呈现，点击就地浮出紧凑三项菜单。
 */
@Composable
internal fun QuietComposerPlusMenuButton(
    attachmentCount: Int,
    onPickAlbum: () -> Unit,
    onTakePhoto: () -> Unit,
    onPickFiles: () -> Unit
) {
    val t = tk
    val p = t.p
    var menuOpen by remember { mutableStateOf(false) }
    val active = menuOpen || attachmentCount > 0
    val fg = if (active) p.text else p.muted
    val bg = if (active) t.selectedBg else p.surface2.copy(alpha = .65f)
    val bd = if (active) Color.Transparent else p.border
    val rot by animateFloatAsState(if (menuOpen) 45f else 0f, motion(), label = "plusRot")
    val interaction = remember { MutableInteractionSource() }

    Box {
        Row(
            Modifier
                .height(28.dp)
                .defaultMinSize(minWidth = 28.dp)
                .pressScale(interaction, .96f)
                .clip(CircleShape)
                .background(bg)
                .border(1.dp, bd, CircleShape)
                .clickable(interaction, LocalIndication.current, role = Role.Button) { menuOpen = !menuOpen }
                .padding(horizontal = if (attachmentCount > 0) 9.dp else 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Icon(
                UiIcons.Add,
                contentDescription = "添加图片或本地文件",
                tint = fg,
                modifier = Modifier.size(14.dp).rotate(rot)
            )
            if (attachmentCount > 0) {
                Text(
                    attachmentCount.toString(),
                    color = fg,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }

        DropdownMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
            containerColor = p.surface2,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier.width(188.dp).border(1.dp, p.border, RoundedCornerShape(12.dp))
        ) {
            DropdownMenuItem(
                text = { Text("相册选图", color = p.text, fontSize = 13.5.sp) },
                leadingIcon = { InlineIcon(UiIcons.Image, p.muted, 16.dp) },
                onClick = { menuOpen = false; onPickAlbum() }
            )
            DropdownMenuItem(
                text = { Text("拍照", color = p.text, fontSize = 13.5.sp) },
                leadingIcon = { InlineIcon(UiIcons.CameraAlt, p.muted, 16.dp) },
                onClick = { menuOpen = false; onTakePhoto() }
            )
            DropdownMenuItem(
                text = { Text("本地文件", color = p.text, fontSize = 13.5.sp) },
                leadingIcon = { InlineIcon(UiIcons.AttachFile, p.muted, 16.dp) },
                onClick = { menuOpen = false; onPickFiles() }
            )
        }
    }
}
