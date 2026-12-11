package local.agentconsole

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal data class PackageArtifactSpec(
    val kind: String,
    val badge: String,
    val mime: String,
    val installableAndroid: Boolean
)

private val COMPOUND_PKG_SPECS = listOf(
    ".app.zip" to PackageArtifactSpec("mac", "macOS 应用包 (.app.zip)", "application/zip", false),
    ".app.tar.gz" to PackageArtifactSpec("mac", "macOS 应用包 (.app.tar.gz)", "application/gzip", false),
    ".tar.gz" to PackageArtifactSpec("archive", "压缩资源包 (.tar.gz)", "application/gzip", false),
    ".tar.bz2" to PackageArtifactSpec("archive", "压缩资源包 (.tar.bz2)", "application/x-bzip2", false),
    ".tar.xz" to PackageArtifactSpec("archive", "压缩资源包 (.tar.xz)", "application/x-xz", false)
)

private val SINGLE_PKG_SPECS = mapOf(
    ".apk" to PackageArtifactSpec("apk", "Android 安装包 (.apk)", "application/vnd.android.package-archive", true),
    ".aab" to PackageArtifactSpec("apk", "Android Bundle (.aab)", "application/octet-stream", false),
    ".xapk" to PackageArtifactSpec("apk", "Android 扩展包 (.xapk)", "application/octet-stream", false),
    ".dmg" to PackageArtifactSpec("mac", "macOS 安装映像 (.dmg)", "application/x-apple-diskimage", false),
    ".pkg" to PackageArtifactSpec("mac", "macOS 安装包 (.pkg)", "application/octet-stream", false),
    ".mpkg" to PackageArtifactSpec("mac", "macOS 安装包 (.mpkg)", "application/octet-stream", false),
    ".ipa" to PackageArtifactSpec("mobile", "iOS 安装包 (.ipa)", "application/octet-stream", false),
    ".exe" to PackageArtifactSpec("desktop", "Windows 安装包 (.exe)", "application/octet-stream", false),
    ".msi" to PackageArtifactSpec("desktop", "Windows 安装器 (.msi)", "application/octet-stream", false),
    ".deb" to PackageArtifactSpec("desktop", "Linux 安装包 (.deb)", "application/octet-stream", false),
    ".rpm" to PackageArtifactSpec("desktop", "Linux 安装包 (.rpm)", "application/octet-stream", false),
    ".appimage" to PackageArtifactSpec("desktop", "Linux 应用包 (.AppImage)", "application/octet-stream", false),
    ".zip" to PackageArtifactSpec("archive", "压缩资源包 (.zip)", "application/zip", false),
    ".tgz" to PackageArtifactSpec("archive", "压缩资源包 (.tgz)", "application/gzip", false),
    ".7z" to PackageArtifactSpec("archive", "压缩资源包 (.7z)", "application/x-7z-compressed", false),
    ".rar" to PackageArtifactSpec("archive", "压缩资源包 (.rar)", "application/vnd.rar", false),
    ".jar" to PackageArtifactSpec("archive", "Java 构建包 (.jar)", "application/java-archive", false),
    ".war" to PackageArtifactSpec("archive", "Web 归档包 (.war)", "application/octet-stream", false),
    ".whl" to PackageArtifactSpec("archive", "Python 构建包 (.whl)", "application/octet-stream", false),
    ".vsix" to PackageArtifactSpec("archive", "扩展安装包 (.vsix)", "application/octet-stream", false)
)

internal fun classifyPackageArtifactName(name: String): PackageArtifactSpec? {
    val lower = name.trim().lowercase(Locale.US)
    if (lower.isEmpty()) return null
    for ((suf, spec) in COMPOUND_PKG_SPECS) {
        if (lower.endsWith(suf)) return spec
    }
    val dot = lower.lastIndexOf('.')
    if (dot > 0) {
        SINGLE_PKG_SPECS[lower.substring(dot)]?.let { return it }
    }
    return null
}

internal fun formatArtifactBytes(bytes: Long?): String {
    if (bytes == null || bytes < 0L) return ""
    if (bytes < 1024L) return "$bytes B"
    if (bytes < 1024L * 1024L) {
        val kb = bytes.toDouble() / 1024.0
        return if (bytes < 10240L) String.format(Locale.US, "%.1f KB", kb) else "${kb.toLong()} KB"
    }
    if (bytes < 1024L * 1024L * 1024L) {
        return String.format(Locale.US, "%.1f MB", bytes.toDouble() / (1024.0 * 1024.0))
    }
    return String.format(Locale.US, "%.2f GB", bytes.toDouble() / (1024.0 * 1024.0 * 1024.0))
}

internal data class PackageArtifactItem(
    val name: String,
    val fileName: String,
    val kind: String,
    val badge: String,
    val mime: String,
    val sizeBytes: Long?,
    val installableAndroid: Boolean
)

internal data class ArtifactTreeEntry(
    val path: String,
    val artifact: String,
    val status: String, // "modified" | "updated" | "added" | "deleted" | "tracked"
    val oldPath: String? = null,
    val additions: Int = 0,
    val deletions: Int = 0,
    val sizeBytes: Long? = null,
    val isImage: Boolean = false,
    val isSvg: Boolean = false,
    val imageMime: String? = null,
    val isVideo: Boolean = false,
    val isPackage: Boolean = false
)

internal data class ArtifactManifestUi(
    val packages: List<PackageArtifactItem>,
    val entries: List<ArtifactTreeEntry>,
    val defaultExpanded: Boolean
)

internal data class FolderCounts(
    val total: Int,
    val modified: Int,
    val updated: Int,
    val added: Int,
    val deleted: Int,
    val tracked: Int
)

internal data class CompactDirNode(
    val path: String,
    val displayName: String,
    val dirs: List<CompactDirNode>,
    val files: List<Pair<String, ArtifactTreeEntry>>,
    val counts: FolderCounts
)

internal data class CompactTreeRoot(
    val dirs: List<CompactDirNode>,
    val files: List<Pair<String, ArtifactTreeEntry>>
)

internal fun parseArtifactManifest(manifestJson: JSONObject?, fallbackArtifacts: List<String>): ArtifactManifestUi {
    if (manifestJson != null) {
        val pkgArr = manifestJson.optJSONArray("packages")
        val packages = if (pkgArr != null) {
            (0 until pkgArr.length()).mapNotNull { idx ->
                val obj = pkgArr.optJSONObject(idx) ?: return@mapNotNull null
                val nm = obj.optString("name").trim()
                if (nm.isEmpty()) return@mapNotNull null
                val fallbackSpec = classifyPackageArtifactName(nm)
                PackageArtifactItem(
                    name = nm,
                    fileName = obj.optString("file_name").ifBlank { nm.substringAfterLast('/') },
                    kind = obj.optString("kind").ifBlank { fallbackSpec?.kind ?: "archive" },
                    badge = obj.optString("badge").ifBlank { fallbackSpec?.badge ?: "构建资源包" },
                    mime = obj.optString("mime").ifBlank { fallbackSpec?.mime ?: "application/octet-stream" },
                    sizeBytes = if (obj.has("size_bytes") && !obj.isNull("size_bytes")) obj.optLong("size_bytes") else null,
                    installableAndroid = obj.optBoolean("installable_android", fallbackSpec?.installableAndroid == true)
                )
            }
        } else emptyList()

        val entArr = manifestJson.optJSONArray("entries")
        if (entArr != null) {
            val entries = (0 until entArr.length()).mapNotNull { idx ->
                val obj = entArr.optJSONObject(idx) ?: return@mapNotNull null
                val p = obj.optString("path").trim().ifEmpty { obj.optString("artifact").trim() }
                if (p.isEmpty()) return@mapNotNull null
                val isImg = obj.optBoolean("is_image", isImageArtifactName(p))
                val isSvg = obj.optBoolean("is_svg", isSvgArtifactName(p))
                val imgMime = obj.nullableString("image_mime")
                    ?: obj.nullableString("mime")
                    ?: if (isImg) imageMimeTypeForName(p) else null
                ArtifactTreeEntry(
                    path = p,
                    artifact = obj.optString("artifact").trim().ifEmpty { p },
                    status = obj.optString("status", "added"),
                    oldPath = obj.nullableString("old_path"),
                    additions = obj.optInt("additions", 0),
                    deletions = obj.optInt("deletions", 0),
                    sizeBytes = if (obj.has("size_bytes") && !obj.isNull("size_bytes")) obj.optLong("size_bytes") else null,
                    isImage = isImg,
                    isSvg = isSvg,
                    imageMime = imgMime,
                    isVideo = obj.optBoolean("is_video", isVideoArtifactName(p)),
                    isPackage = obj.optBoolean("is_package", classifyPackageArtifactName(p) != null)
                )
            }
            return ArtifactManifestUi(
                packages = packages,
                entries = entries,
                defaultExpanded = entries.size <= 20
            )
        }
    }

    val packages = fallbackArtifacts.mapNotNull { nm ->
        val spec = classifyPackageArtifactName(nm) ?: return@mapNotNull null
        PackageArtifactItem(
            name = nm,
            fileName = nm.substringAfterLast('/'),
            kind = spec.kind,
            badge = spec.badge,
            mime = spec.mime,
            sizeBytes = null,
            installableAndroid = spec.installableAndroid
        )
    }
    val entries = fallbackArtifacts.map { nm ->
        val isImg = isImageArtifactName(nm)
        ArtifactTreeEntry(
            path = nm,
            artifact = nm,
            status = "added",
            isImage = isImg,
            isSvg = isSvgArtifactName(nm),
            imageMime = if (isImg) imageMimeTypeForName(nm) else null,
            isVideo = isVideoArtifactName(nm),
            isPackage = classifyPackageArtifactName(nm) != null
        )
    }
    return ArtifactManifestUi(
        packages = packages,
        entries = entries,
        defaultExpanded = entries.size <= 20
    )
}

internal fun buildCompactArtifactTree(entries: List<ArtifactTreeEntry>): CompactTreeRoot {
    class MutableDir(val name: String) {
        val dirs = LinkedHashMap<String, MutableDir>()
        val files = mutableListOf<Pair<String, ArtifactTreeEntry>>()
    }

    val root = MutableDir("")
    for (ent in entries) {
        val parts = ent.path.split('/').filter { it.isNotEmpty() }
        if (parts.isEmpty()) continue
        var cur = root
        for (i in 0 until parts.size - 1) {
            val seg = parts[i]
            cur = cur.dirs.getOrPut(seg) { MutableDir(seg) }
        }
        cur.files += parts.last() to ent
    }

    fun compact(node: MutableDir, prefix: String): CompactDirNode {
        var cur = node
        var relPath = if (prefix.isEmpty()) cur.name else "$prefix/${cur.name}"
        var disp = cur.name
        while (cur.files.isEmpty() && cur.dirs.size == 1) {
            val next = cur.dirs.values.first()
            disp = "$disp/${next.name}"
            relPath = "$relPath/${next.name}"
            cur = next
        }
        val subDirs = cur.dirs.values.sortedBy { it.name }.map { compact(it, relPath) }
        val subFiles = cur.files.sortedBy { it.first }
        var total = subFiles.size
        var mod = 0; var upd = 0; var add = 0; var del = 0; var trk = 0
        for ((_, f) in subFiles) {
            when (f.status) {
                "modified" -> mod++
                "updated" -> upd++
                "added" -> add++
                "deleted" -> del++
                else -> trk++
            }
        }
        for (d in subDirs) {
            total += d.counts.total
            mod += d.counts.modified
            upd += d.counts.updated
            add += d.counts.added
            del += d.counts.deleted
            trk += d.counts.tracked
        }
        return CompactDirNode(
            path = relPath,
            displayName = disp,
            dirs = subDirs,
            files = subFiles,
            counts = FolderCounts(total, mod, upd, add, del, trk)
        )
    }

    return CompactTreeRoot(
        dirs = root.dirs.values.sortedBy { it.name }.map { compact(it, "") },
        files = root.files.sortedBy { it.first }
    )
}

private fun collectAllDirPaths(dirs: List<CompactDirNode>, out: MutableList<String>) {
    for (d in dirs) {
        out += d.path
        collectAllDirPaths(d.dirs, out)
    }
}

private data class PendingArtifactApkConfirm(
    val file: File,
    val packageName: String,
    val sha256: String,
    val sizeBytes: Long
)

private fun computeArtifactFileSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(32 * 1024)
    FileInputStream(file).use { input ->
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            digest.update(buf, 0, n)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

private fun inspectArchivePackageName(context: Context, file: File): String {
    return runCatching {
        @Suppress("DEPRECATION")
        context.packageManager.getPackageArchiveInfo(file.absolutePath, 0)?.packageName
    }.getOrNull()?.takeIf { it.isNotBlank() } ?: "未知包名"
}

internal fun shareDownloadedPackage(context: Context, file: File, mime: String) {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val send = Intent(Intent.ACTION_SEND).apply {
        type = mime.ifBlank { "application/octet-stream" }
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val chooser = Intent.createChooser(send, "保存或发送 ${file.name}").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(chooser)
}

@Composable
internal fun TaskPackagesPanel(
    taskId: String,
    packages: List<PackageArtifactItem>,
    hub: Hub
) {
    if (packages.isEmpty()) return
    val p = tk.p
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var activePkg by remember(taskId) { mutableStateOf<String?>(null) }
    var progressPair by remember(taskId) { mutableStateOf(0L to 0L) }
    var feedback by remember(taskId) { mutableStateOf<String?>(null) }
    var feedbackErr by remember(taskId) { mutableStateOf(false) }
    var pendingInstallFile by remember(taskId) { mutableStateOf<File?>(null) }
    var confirmApkTarget by remember(taskId) { mutableStateOf<PendingArtifactApkConfirm?>(null) }

    Panel {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            InlineIcon(UiIcons.Archive, p.muted, 16.dp)
            Text("安装包与资源包 · 共 ${packages.size} 项", color = p.text, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, modifier = Modifier.weight(1f))
        }
        Muted("支持手机端直接下载安装 APK，或下载资源包后保存/分享到其他设备")

        for (pkg in packages) {
            val isBusy = activePkg == pkg.name
            val tone = when (pkg.kind) {
                "apk" -> Tone.OK
                "mac" -> Tone.INFO
                "desktop" -> Tone.INFO
                else -> Tone.NEU
            }
            val sizeStr = formatArtifactBytes(pkg.sizeBytes)
            Column(
                Modifier.fillMaxWidth()
                    .clip(tk.shapeSm)
                    .background(p.surface2)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag(pkg.badge, tone)
                    if (sizeStr.isNotEmpty()) Num(sizeStr, size = 11.5.sp)
                }
                Mono(pkg.fileName, color = p.text, lines = 2)
                if (pkg.name != pkg.fileName) Muted(pkg.name, maxLines = 1)

                if (isBusy) {
                    val (dl, tot) = progressPair
                    val effTot = if (tot > 0L) tot else (pkg.sizeBytes ?: 0L)
                    val pct = if (effTot > 0L) ((dl.toDouble() / effTot.toDouble()) * 100.0).coerceIn(0.0, 100.0) else null
                    QuotaBar(pct, progress = true)
                    Num("正在下载：${formatArtifactBytes(dl)}${if (effTot > 0L) " / ${formatArtifactBytes(effTot)}" else ""}", size = 11.5.sp)
                }

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    AppButton(
                        text = when {
                            isBusy -> "下载中…"
                            pkg.installableAndroid -> "下载并安装 APK"
                            else -> "下载并保存/分享"
                        },
                        icon = if (isBusy) null else UiIcons.Download,
                        onClick = {
                            activePkg = pkg.name
                            progressPair = 0L to (pkg.sizeBytes ?: 0L)
                            feedback = null
                            scope.launch {
                                try {
                                    val dir = File(context.cacheDir, "task_downloads")
                                    val downloaded = hub.downloadTaskArtifact(taskId, pkg.name, dir) { d, tot ->
                                        progressPair = d to tot
                                    }
                                    if (pkg.installableAndroid) {
                                        val (sha, parsedPkg) = withContext(Dispatchers.IO) {
                                            computeArtifactFileSha256(downloaded) to inspectArchivePackageName(context, downloaded)
                                        }
                                        confirmApkTarget = PendingArtifactApkConfirm(
                                            file = downloaded,
                                            packageName = parsedPkg,
                                            sha256 = sha,
                                            sizeBytes = downloaded.length()
                                        )
                                        feedbackErr = false
                                        feedback = "已下载 ${downloaded.name}，请核对包名与 SHA-256 后确认安装"
                                    } else {
                                        shareDownloadedPackage(context, downloaded, pkg.mime)
                                        feedbackErr = false
                                        feedback = "✓ 已下载 ${downloaded.name}（${formatArtifactBytes(downloaded.length())}）"
                                    }
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    feedbackErr = true
                                    feedback = e.message ?: "下载交付包失败"
                                } finally {
                                    activePkg = null
                                }
                            }
                        },
                        modifier = Modifier.weight(1f),
                        enabled = activePkg == null,
                        loading = isBusy,
                        small = true
                    )
                    if (pkg.installableAndroid && pendingInstallFile != null && pendingInstallFile?.exists() == true) {
                        AppButton(
                            text = "立即安装",
                            onClick = { installDownloadedApk(context, pendingInstallFile!!, requireSameAppSignature = false) },
                            kind = BtnKind.OUTLINE,
                            small = true
                        )
                    }
                }
            }
        }

        if (!feedback.isNullOrBlank()) {
            Text(feedback!!, color = if (feedbackErr) p.err else p.ok, fontSize = 12.sp, lineHeight = 18.sp)
        }
    }

    val confirmTarget = confirmApkTarget
    if (confirmTarget != null) {
        Dialog(onDismissRequest = { confirmApkTarget = null }) {
            Surface(
                shape = tk.shape,
                color = p.surface,
                contentColor = p.text,
                modifier = Modifier.fillMaxWidth().border(1.dp, p.border, tk.shape)
            ) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("确认安装任务产物 APK", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = p.text)
                    Muted("该 APK 来自任务构建产物（未经过平台自身升级签名锁定），请核对以下信息后继续：")
                    Column(
                        Modifier.fillMaxWidth().background(p.surface2, tk.shapeSm).padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Mono("文件：${confirmTarget.file.name} (${formatArtifactBytes(confirmTarget.sizeBytes)})", color = p.text, size = 12.sp)
                        Mono("包名：${confirmTarget.packageName}", color = p.text, size = 12.sp)
                        Mono("SHA-256：${confirmTarget.sha256}", color = p.muted, size = 11.sp, lines = 3)
                    }
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        AppButton("取消", { confirmApkTarget = null }, Modifier.weight(1f), BtnKind.OUTLINE)
                        AppButton("确认安装", {
                            val targetFile = confirmTarget.file
                            confirmApkTarget = null
                            val launched = installDownloadedApk(context, targetFile, requireSameAppSignature = false)
                            if (!launched) {
                                pendingInstallFile = targetFile
                                feedbackErr = false
                                feedback = "开启未知来源安装权限后点右侧「立即安装」即可"
                            } else {
                                pendingInstallFile = null
                                feedbackErr = false
                                feedback = "✓ 已拉起系统安装器：${targetFile.name}"
                            }
                        }, Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

@Composable
internal fun GitArtifactTreeSection(
    taskId: String,
    manifest: ArtifactManifestUi,
    selectedArtifact: String?,
    onSelectArtifact: (String) -> Unit
) {
    val p = tk.p
    val entries = manifest.entries
    if (entries.isEmpty()) return

    var statusFilter by rememberSaveable(taskId) { mutableStateOf("all") }
    val imageEntries = remember(entries) { entries.filter { it.isImage } }
    var showImageList by rememberSaveable(taskId) { mutableStateOf(imageEntries.size in 1..6) }

    val counts = remember(entries) {
        var mod = 0; var upd = 0; var add = 0; var del = 0; var trk = 0
        for (e in entries) {
            when (e.status) {
                "modified" -> mod++
                "updated" -> upd++
                "added" -> add++
                "deleted" -> del++
                else -> trk++
            }
        }
        FolderCounts(entries.size, mod, upd, add, del, trk)
    }
    val changedTotal = counts.modified + counts.updated + counts.added + counts.deleted

    val filteredEntries = remember(entries, statusFilter) {
        entries.filter { e ->
            when (statusFilter) {
                "changed" -> e.status != "tracked"
                "modified", "updated", "added", "deleted" -> e.status == statusFilter
                "images" -> e.isImage
                else -> true
            }
        }
    }

    val treeRoot = remember(filteredEntries) { buildCompactArtifactTree(filteredEntries) }
    val allDirPaths = remember(treeRoot) {
        mutableListOf<String>().also { collectAllDirPaths(treeRoot.dirs, it) }
    }
    var expandedDirs by rememberSaveable(taskId, manifest.defaultExpanded) {
        mutableStateOf(if (manifest.defaultExpanded) allDirPaths else emptyList())
    }

    // Plain R&D image resource list (no scores, no selection checkboxes)
    if (imageEntries.isNotEmpty()) {
        Column(
            Modifier.fillMaxWidth()
                .clip(tk.shapeSm)
                .background(p.surface2)
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Row(
                Modifier.fillMaxWidth().clickable { showImageList = !showImageList },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                StatusTag("图片资源 (${imageEntries.size})", Tone.INFO)
                Muted("研发产物直接罗列预览，不进行生图打分", Modifier.weight(1f), maxLines = 1)
                Text(if (showImageList) "▾ 收起" else "▸ 展开", color = p.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            }
            if (showImageList) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (img in imageEntries) {
                        val active = selectedArtifact == img.artifact
                        Row(
                            Modifier.fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(if (active) tk.selectedBg else p.surface)
                                .clickable { onSelectArtifact(img.artifact) }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            InlineIcon(UiIcons.Image, p.muted, 14.dp)
                            Mono(img.path, color = p.text, size = 12.sp, modifier = Modifier.weight(1f))
                            StatusTag(imageFormatBadgeLabel(img.artifact), if (img.isSvg) Tone.INFO else Tone.NEU)
                            Muted(if (active) "收起" else "预览", maxLines = 1)
                        }
                    }
                }
            }
        }
    }

    // Git-Style Colored Collapsible Tree
    Column(
        Modifier.fillMaxWidth()
            .clip(tk.shapeSm)
            .background(p.surface2)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            InlineIcon(UiIcons.AccountTree, p.muted, 15.dp)
            Text(
                "产物变更树 (${entries.size})",
                color = p.text,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
            if (allDirPaths.isNotEmpty()) {
                Text(
                    "展开全部",
                    color = p.text,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.clip(RoundedCornerShape(5.dp))
                        .clickable { expandedDirs = allDirPaths }
                        .padding(horizontal = 6.dp, vertical = 3.dp)
                )
                Text(
                    "折叠全部",
                    color = p.muted,
                    fontSize = 12.sp,
                    modifier = Modifier.clip(RoundedCornerShape(5.dp))
                        .clickable { expandedDirs = emptyList() }
                        .padding(horizontal = 6.dp, vertical = 3.dp)
                )
            }
        }

        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            FilterPill("全部 (${entries.size})", statusFilter == "all", { statusFilter = "all" })
            if (counts.tracked > 0 && changedTotal > 0) {
                FilterPill("仅变更 ($changedTotal)", statusFilter == "changed", { statusFilter = "changed" })
            }
            if (counts.modified > 0) FilterPill("M 修改 (${counts.modified})", statusFilter == "modified", { statusFilter = "modified" })
            if (counts.updated > 0) FilterPill("U 更新 (${counts.updated})", statusFilter == "updated", { statusFilter = "updated" })
            if (counts.added > 0) FilterPill("A 新增 (${counts.added})", statusFilter == "added", { statusFilter = "added" })
            if (counts.deleted > 0) FilterPill("D 删除 (${counts.deleted})", statusFilter == "deleted", { statusFilter = "deleted" })
            if (imageEntries.isNotEmpty()) FilterPill("图片 (${imageEntries.size})", statusFilter == "images", { statusFilter = "images" })
        }

        @Composable
        fun RenderFileRow(leafName: String, entry: ArtifactTreeEntry, depth: Int) {
            val isDel = entry.status == "deleted"
            val active = !isDel && selectedArtifact == entry.artifact
            val (badgeText, badgeTone, nameColor) = when (entry.status) {
                // 安静版：状态语义只由标签小圆点表达，文件名统一正文色（删除项弱化 + 删除线）。
                "modified" -> Triple("M 修改", Tone.INFO, p.text)
                "updated" -> Triple("U 更新", Tone.WARN, p.text)
                "added" -> Triple("A 新增", Tone.OK, p.text)
                "deleted" -> Triple("D 删除", Tone.ERR, p.muted)
                else -> Triple("· 基线", Tone.NEU, p.muted)
            }
            val icon = when {
                entry.isPackage -> UiIcons.Archive
                entry.isImage -> UiIcons.Image
                entry.isVideo -> UiIcons.Movie
                else -> UiIcons.Description
            }
            Row(
                Modifier.fillMaxWidth()
                    .padding(start = (depth * 12).dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(if (active) tk.selectedBg else p.surface)
                    .then(if (!isDel) Modifier.clickable { onSelectArtifact(entry.artifact) } else Modifier)
                    .padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                StatusTag(badgeText, badgeTone)
                InlineIcon(icon, p.muted, 13.dp)
                Text(
                    leafName,
                    color = nameColor,
                    fontSize = 12.sp,
                    style = MonoStyle.copy(textDecoration = if (isDel) TextDecoration.LineThrough else TextDecoration.None),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                if (entry.isImage) {
                    StatusTag(imageFormatBadgeLabel(entry.artifact), if (entry.isSvg) Tone.INFO else Tone.NEU)
                }
                if (entry.additions > 0 || entry.deletions > 0) {
                    Num("+${entry.additions}/-${entry.deletions}", size = 10.5.sp, color = p.muted)
                } else {
                    val sz = formatArtifactBytes(entry.sizeBytes)
                    if (sz.isNotEmpty()) Num(sz, size = 10.5.sp, color = p.muted)
                }
            }
        }

        @Composable
        fun RenderDirNode(dir: CompactDirNode, depth: Int) {
            val isOpen = statusFilter != "all" || dir.path in expandedDirs
            Row(
                Modifier.fillMaxWidth()
                    .padding(start = (depth * 12).dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(p.surface)
                    .clickable {
                        expandedDirs = if (dir.path in expandedDirs) expandedDirs - dir.path else expandedDirs + dir.path
                    }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(if (isOpen) "▾" else "▸", color = p.muted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                InlineIcon(UiIcons.Folder, p.muted, 13.dp)
                Mono(dir.displayName, color = p.text, size = 12.sp, modifier = Modifier.weight(1f))
                if (dir.counts.modified > 0) StatusTag("M ${dir.counts.modified}", Tone.INFO)
                if (dir.counts.updated > 0) StatusTag("U ${dir.counts.updated}", Tone.WARN)
                if (dir.counts.added > 0) StatusTag("A ${dir.counts.added}", Tone.OK)
                if (dir.counts.deleted > 0) StatusTag("D ${dir.counts.deleted}", Tone.ERR)
                Num("${dir.counts.total}项", size = 11.sp, color = p.muted)
            }
            if (isOpen) {
                for (sub in dir.dirs) RenderDirNode(sub, depth + 1)
                for ((leaf, f) in dir.files) RenderFileRow(leaf, f, depth + 1)
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for (d in treeRoot.dirs) RenderDirNode(d, 0)
            for ((leaf, f) in treeRoot.files) RenderFileRow(leaf, f, 0)
        }
    }
}
