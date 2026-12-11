package local.agentconsole

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale

internal data class AppUpdateInfo(
    val versionCode: Long,
    val versionName: String,
    val sizeBytes: Long,
    val sha256: String,
    val publishedAt: String?,
    val notes: String
)

internal fun parseAppUpdate(data: DashboardJson?): AppUpdateInfo? {
    if (data == null) return null
    val code = (data["version_code"] as? Number)?.toLong() ?: return null
    val name = (data["version_name"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    if (code < 1L) return null
    val size = (data["size_bytes"] as? Number)?.toLong()?.coerceAtLeast(0L) ?: 0L
    val sha = (data["sha256"] as? String)?.trim().orEmpty()
    val pub = (data["published_at"] as? String)?.takeIf { it.isNotBlank() }
    val notes = (data["notes"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: "智能体指挥台 v$name 在线更新"
    return AppUpdateInfo(code, name, size, sha, pub, notes)
}

internal fun shouldPromptUpdate(
    localVersionCode: Long,
    remote: AppUpdateInfo?,
    dismissed: Pair<Int, Long>?,
    sessionSeq: Int
): Boolean {
    if (remote == null || remote.versionCode <= localVersionCode) return false
    return dismissed != (sessionSeq to remote.versionCode)
}

internal fun formatFileSizeMb(bytes: Long): String {
    if (bytes <= 0L) return "未知大小"
    val mb = bytes.toDouble() / (1024.0 * 1024.0)
    return String.format(Locale.US, "%.1f MB", mb)
}

internal fun installedAppVersion(context: Context): Pair<Long, String> {
    return runCatching {
        val pkg = context.packageManager.getPackageInfo(context.packageName, 0)
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) pkg.longVersionCode else {
            @Suppress("DEPRECATION")
            pkg.versionCode.toLong()
        }
        code to (pkg.versionName ?: "0.0.0")
    }.getOrDefault(0L to "0.0.0")
}

internal fun canInstallPackages(context: Context): Boolean =
    context.packageManager.canRequestPackageInstalls()

internal fun openInstallPermissionSettings(context: Context) {
    val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(intent)
}

private fun extractSignerDigests(pkgInfo: PackageInfo): Set<String> {
    val sigs: Array<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        val info = pkgInfo.signingInfo
        when {
            info == null -> emptyArray()
            info.hasMultipleSigners() -> info.apkContentsSigners ?: emptyArray()
            else -> info.signingCertificateHistory ?: info.apkContentsSigners ?: emptyArray()
        }
    } else {
        @Suppress("DEPRECATION")
        pkgInfo.signatures ?: emptyArray()
    }
    return sigs.mapNotNull { sig ->
        runCatching {
            MessageDigest.getInstance("SHA-256")
                .digest(sig.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }.getOrNull()
    }.toSet()
}

internal fun verifySelfUpdateApkPackage(context: Context, apkFile: File) {
    val pm = context.packageManager
    val archiveInfo: PackageInfo? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        @Suppress("DEPRECATION")
        pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
    } else {
        @Suppress("DEPRECATION")
        pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNATURES)
    }
    val archive = archiveInfo ?: throw IOException("无法解析 APK 安装包元数据")
    if (archive.packageName != context.packageName) {
        throw SecurityException("升级包应用标识 (${archive.packageName}) 与当前应用不一致，已拦截安装")
    }
    val installed: PackageInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNING_CERTIFICATES)
    } else {
        @Suppress("DEPRECATION")
        pm.getPackageInfo(context.packageName, PackageManager.GET_SIGNATURES)
    }
    val archiveCerts = extractSignerDigests(archive)
    val installedCerts = extractSignerDigests(installed)
    if (installedCerts.isNotEmpty() && (archiveCerts.isEmpty() || archiveCerts.intersect(installedCerts).isEmpty())) {
        throw SecurityException("升级包签名证书与当前已安装版本不一致，已拦截安装")
    }
}

internal fun installDownloadedApk(context: Context, apkFile: File, requireSameAppSignature: Boolean = true): Boolean {
    if (requireSameAppSignature) {
        verifySelfUpdateApkPackage(context, apkFile)
    }
    if (!canInstallPackages(context)) {
        openInstallPermissionSettings(context)
        return false
    }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
    val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
    context.startActivity(intent)
    return true
}

@Composable
internal fun UpdateDialog(
    localVersionName: String,
    remote: AppUpdateInfo,
    downloading: Boolean,
    downloadedBytes: Long,
    totalBytes: Long,
    awaitingPermission: Boolean,
    error: String?,
    onConfirmUpgrade: () -> Unit,
    onCancel: () -> Unit
) {
    val t = tk
    val p = t.p
    val effTotal = if (totalBytes > 0L) totalBytes else remote.sizeBytes
    val pct = if (effTotal > 0L) ((downloadedBytes.toDouble() / effTotal.toDouble()) * 100.0).coerceIn(0.0, 100.0) else null

    Dialog(onDismissRequest = { if (!downloading) onCancel() }) {
        Surface(shape = t.shape, color = p.surface, contentColor = p.text,
            modifier = Modifier.fillMaxWidth().border(1.dp, p.border, t.shape)) {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("发现新版本", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                        color = p.text, modifier = Modifier.weight(1f))
                    StatusTag("v${remote.versionName}", Tone.ACT)
                }
                Num("当前版本 v$localVersionName → 最新 v${remote.versionName} · ${formatFileSizeMb(remote.sizeBytes)}")

                Box(Modifier.fillMaxWidth().heightIn(max = 180.dp).background(p.surface2, t.shapeSm)
                    .verticalScroll(rememberScrollState()).padding(12.dp)) {
                    Text(remote.notes, color = p.text, fontSize = 13.sp, lineHeight = 20.sp)
                }

                if (downloading) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Muted("正在通过尾网下载更新包…", Modifier.weight(1f))
                            Num(pct?.let { "${it.toInt()}%" } ?: "")
                        }
                        QuotaBar(pct, progress = true)
                        Num("${formatFileSizeMb(downloadedBytes)} / ${formatFileSizeMb(effTotal)}")
                    }
                }

                if (awaitingPermission) {
                    Text("首次应用内升级需开启「允许来自此来源的应用」授权，开启后返回本页面将自动弹出系统安装器。",
                        color = p.warn, fontSize = 12.5.sp, lineHeight = 18.sp)
                }

                if (!error.isNullOrBlank()) {
                    Text(error, color = p.err, fontSize = 12.5.sp, lineHeight = 18.sp)
                }

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    AppButton("取消", onCancel, Modifier.weight(1f), BtnKind.OUTLINE)
                    AppButton(
                        when {
                            downloading -> "下载中…"
                            awaitingPermission -> "去开启授权"
                            !error.isNullOrBlank() -> "重试升级"
                            else -> "立即升级"
                        },
                        onConfirmUpgrade,
                        Modifier.weight(1f),
                        enabled = !downloading,
                        loading = downloading
                    )
                }
            }
        }
    }
}
