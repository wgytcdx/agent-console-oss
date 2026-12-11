package local.agentconsole

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID

internal data class JarvisLocalAttachment(
    val id: String,
    val filename: String,
    val kind: String,
    val mimeType: String,
    val cachedFile: File,
    val sizeBytes: Long,
    val sha256: String,
    val exifStripped: Boolean = true
)

internal data class JarvisShareIntake(
    val sharedText: String = "",
    val attachments: List<JarvisLocalAttachment> = emptyList()
)

internal object JarvisMediaGuard {
    const val MAX_IMAGE_LONG_EDGE = 2048
    const val MAX_SINGLE_FILE_BYTES: Long = 25L * 1024L * 1024L

    fun computeSha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun computeResizeDimensions(width: Int, height: Int, maxEdge: Int = MAX_IMAGE_LONG_EDGE): Pair<Int, Int> {
        if (width <= 0 || height <= 0) return width to height
        val longest = maxOf(width, height)
        if (longest <= maxEdge) return width to height
        val scale = maxEdge.toDouble() / longest.toDouble()
        val nw = (width * scale).toInt().coerceAtLeast(1)
        val nh = (height * scale).toInt().coerceAtLeast(1)
        return nw to nh
    }

    fun validateSize(sizeBytes: Long): Boolean = sizeBytes in 1..MAX_SINGLE_FILE_BYTES

    fun readBoundedBytes(input: InputStream, maxBytes: Long = MAX_SINGLE_FILE_BYTES): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(32 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            total += n
            require(total <= maxBytes) { "文件超过 25 MB 限制" }
            out.write(buf, 0, n)
        }
        require(total > 0L) { "所选文件内容为空" }
        return out.toByteArray()
    }

    fun sanitizeFilename(raw: String?, fallbackExt: String = "jpg"): String {
        val clean = raw.orEmpty().trim().replace(Regex("[^A-Za-z0-9._\\u4e00-\\u9fa5-]"), "_")
        return if (clean.isNotBlank()) clean.take(64) else "jarvis-${System.currentTimeMillis()}.$fallbackExt"
    }
}

internal object JarvisMediaPipeline {
    private fun sharedCacheDir(context: Context): File =
        File(context.cacheDir, "jarvis_shared").apply { mkdirs() }

    /**
     * W-03 guard: Immediately copies content:// URIs from ACTION_SEND / ACTION_SEND_MULTIPLE
     * into app-private cache on intent arrival before temporary URI read permissions expire.
     * W-05 guard: Re-encodes images (<=2048px JPEG) to strip EXIF GPS & camera metadata.
     */
    fun intakeFromShareIntent(context: Context, intent: Intent?): JarvisShareIntake? {
        if (intent == null) return null
        val action = intent.action ?: return null
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

        val text = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty().trim()
        val uris = mutableListOf<Uri>()
        if (action == Intent.ACTION_SEND) {
            @Suppress("DEPRECATION")
            val single = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            if (single != null) uris += single
        } else {
            @Suppress("DEPRECATION")
            val multi = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
            }
            if (!multi.isNullOrEmpty()) uris += multi.take(12)
        }

        val copied = uris.mapNotNull { uri ->
            runCatching { copyAndSanitizeUri(context, uri, kindHint = "screenshot") }.getOrNull()
        }
        if (text.isBlank() && copied.isEmpty()) return null
        return JarvisShareIntake(sharedText = text, attachments = copied)
    }

    fun copyAndSanitizeUri(context: Context, uri: Uri, kindHint: String = "image"): JarvisLocalAttachment {
        val scheme = uri.scheme?.lowercase()
        require(scheme == "content") { "仅允许读取系统授权的 content:// 媒体资源" }
        val pkgLower = context.packageName.lowercase()
        val authority = uri.authority?.lowercase().orEmpty()
        require(authority != "$pkgLower.fileprovider" && !authority.startsWith("$pkgLower.")) {
            "拒绝通过外部 URI 回读应用私有存储"
        }

        val resolver = context.contentResolver
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        val displayName = resolveDisplayName(context, uri)
        val rawBytes = resolver.openInputStream(uri)?.use { JarvisMediaGuard.readBoundedBytes(it) }
            ?: throw IllegalStateException("无法读取所选媒体内容")
        require(JarvisMediaGuard.validateSize(rawBytes.size.toLong())) { "文件超过 25 MB 限制" }

        val dir = sharedCacheDir(context)
        val id = "att-${UUID.randomUUID().toString().take(8)}"

        if (mime.startsWith("image/")) {
            val reencoded = compressAndStripExif(rawBytes)
            val wasStripped = reencoded != null
            val finalBytes = reencoded ?: rawBytes
            val ext = if (wasStripped) "jpg" else (displayName?.substringAfterLast('.', "")?.lowercase()?.take(6)?.ifBlank { "bin" } ?: "bin")
            val outFile = File(dir, "$id.$ext")
            FileOutputStream(outFile).use { it.write(finalBytes) }
            return JarvisLocalAttachment(
                id = id,
                filename = JarvisMediaGuard.sanitizeFilename(
                    if (wasStripped) displayName?.substringBeforeLast('.')?.plus(".jpg") else displayName,
                    ext
                ),
                kind = kindHint,
                mimeType = if (wasStripped) "image/jpeg" else mime,
                cachedFile = outFile,
                sizeBytes = finalBytes.size.toLong(),
                sha256 = JarvisMediaGuard.computeSha256Hex(finalBytes),
                exifStripped = wasStripped
            )
        }

        val safeName = JarvisMediaGuard.sanitizeFilename(displayName, "bin")
        val outFile = File(dir, "$id-$safeName")
        FileOutputStream(outFile).use { it.write(rawBytes) }
        return JarvisLocalAttachment(
            id = id,
            filename = safeName,
            kind = "file",
            mimeType = mime,
            cachedFile = outFile,
            sizeBytes = rawBytes.size.toLong(),
            sha256 = JarvisMediaGuard.computeSha256Hex(rawBytes),
            exifStripped = false
        )
    }

    fun prepareCapturedPhotoFile(context: Context, file: File): JarvisLocalAttachment {
        try {
            require(JarvisMediaGuard.validateSize(file.length())) { "拍照文件超过 25 MB 限制" }
            val rawBytes = FileInputStream(file).use { JarvisMediaGuard.readBoundedBytes(it) }
            val strippedBytes = compressAndStripExif(rawBytes)
                ?: throw IllegalStateException("无法解码或剥离拍照图片 EXIF 元数据")
            val outFile = File(sharedCacheDir(context), "cam-${UUID.randomUUID().toString().take(8)}.jpg")
            FileOutputStream(outFile).use { it.write(strippedBytes) }
            return JarvisLocalAttachment(
                id = "cam-${UUID.randomUUID().toString().take(8)}",
                filename = "camera-${System.currentTimeMillis()}.jpg",
                kind = "image",
                mimeType = "image/jpeg",
                cachedFile = outFile,
                sizeBytes = strippedBytes.size.toLong(),
                sha256 = JarvisMediaGuard.computeSha256Hex(strippedBytes),
                exifStripped = true
            )
        } finally {
            runCatching { file.delete() }
        }
    }

    /** Re-encodes via Bitmap to strip 100% of EXIF GPS/device tags and clamp long edge <= 2048px (W-05). */
    private fun compressAndStripExif(rawBytes: ByteArray): ByteArray? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

        val (targetW, targetH) = JarvisMediaGuard.computeResizeDimensions(bounds.outWidth, bounds.outHeight)
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= targetW && bounds.outHeight / (sample * 2) >= targetH) {
            sample *= 2
        }
        val decoded = BitmapFactory.decodeByteArray(
            rawBytes, 0, rawBytes.size,
            BitmapFactory.Options().apply { inSampleSize = sample }
        ) ?: return null

        val finalBmp = if (decoded.width > targetW || decoded.height > targetH) {
            Bitmap.createScaledBitmap(decoded, targetW, targetH, true).also {
                if (it !== decoded) decoded.recycle()
            }
        } else {
            decoded
        }
        return try {
            val out = java.io.ByteArrayOutputStream()
            finalBmp.compress(Bitmap.CompressFormat.JPEG, 86, out)
            out.toByteArray()
        } finally {
            finalBmp.recycle()
        }
    }

    private fun resolveDisplayName(context: Context, uri: Uri): String? {
        return runCatching {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()
    }
}
