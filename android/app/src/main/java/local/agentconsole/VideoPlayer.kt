package local.agentconsole

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import android.graphics.SurfaceTexture
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.view.Surface
import android.view.TextureView
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.Icon
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import java.io.File
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val VIDEO_EXT_REGEX = Regex("""\.(mp4|webm|mov)$""", RegexOption.IGNORE_CASE)

internal fun isVideoArtifactName(name: String): Boolean =
    VIDEO_EXT_REGEX.containsMatchIn(name.trim())

internal fun formatVideoMillis(ms: Int): String {
    val totalSec = (ms.coerceAtLeast(0)) / 1000
    val m = totalSec / 60
    val s = totalSec % 60
    return "%02d:%02d".format(m, s)
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private object ActiveAndroidVideoGuard {
    private val activePause = AtomicReference<(() -> Unit)?>(null)
    fun claim(pauseCallback: () -> Unit) {
        val prev = activePause.getAndSet(pauseCallback)
        if (prev != null && prev !== pauseCallback) {
            runCatching { prev.invoke() }
        }
    }
    fun release(pauseCallback: () -> Unit) {
        activePause.compareAndSet(pauseCallback, null)
    }
}

@Composable
internal fun LightweightVideoCard(
    hub: Hub,
    sourceTaskId: String,
    artifact: String,
    caption: String,
    modifier: Modifier = Modifier,
    selected: Boolean? = null,
    onToggleSelect: (() -> Unit)? = null
) {
    val t = tk
    val p = t.p
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var localFile by remember(sourceTaskId, artifact) { mutableStateOf<File?>(null) }
    var loading by remember(sourceTaskId, artifact) { mutableStateOf(false) }
    var loadProgress by remember(sourceTaskId, artifact) { mutableIntStateOf(0) }
    var errorMsg by remember(sourceTaskId, artifact) { mutableStateOf<String?>(null) }
    var autoPlayOnReady by rememberSaveable(sourceTaskId, artifact) { mutableStateOf(false) }
    var fullscreenOpen by rememberSaveable(sourceTaskId, artifact) { mutableStateOf(false) }

    LaunchedEffect(sourceTaskId, artifact) {
        val ext = artifact.substringAfterLast('.', "mp4").lowercase().take(6).filter { it.isLetterOrDigit() }.ifEmpty { "mp4" }
        val dir = File(context.cacheDir, "media_videos")
        val keySha = java.security.MessageDigest.getInstance("SHA-256")
            .digest("${hub.connectionKey()}|$sourceTaskId|$artifact".toByteArray(Charsets.UTF_8))
            .take(14)
            .joinToString("") { "%02x".format(it) }
        val cached = File(dir, "$keySha.$ext")
        if (cached.exists() && cached.length() > 0L) {
            localFile = cached
        }
    }

    fun triggerLoadAndPlay() {
        if (loading) return
        loading = true
        errorMsg = null
        loadProgress = 1
        autoPlayOnReady = true
        scope.launch {
            try {
                localFile = hub.cachedVideoFile(sourceTaskId, artifact, context.cacheDir) { pct ->
                    loadProgress = pct
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: HttpFailure) {
                errorMsg = e.message ?: "视频流读取失败"
            } catch (_: Exception) {
                errorMsg = "视频流读取失败，请检查网络连接"
            } finally {
                loading = false
            }
        }
    }

    val borderCol = if (selected == true) p.text.copy(alpha = .7f) else p.border
    val borderWidth = if (selected == true) 1.5.dp else 1.dp

    Column(
        modifier
            .fillMaxWidth()
            .clip(t.shapeSm)
            .background(p.surface2)
            .border(borderWidth, borderCol, t.shapeSm)
    ) {
        if (localFile != null && !fullscreenOpen) {
            HardwareTextureVideoStage(
                file = localFile!!,
                caption = caption,
                startPlaying = autoPlayOnReady,
                isFullscreen = false,
                isLandscape = false,
                onOpenFullscreen = {
                    autoPlayOnReady = true
                    fullscreenOpen = true
                },
                onCloseFullscreen = null,
                onToggleLandscape = null
            )
        } else {
            Box(
                Modifier
                    .fillMaxWidth()
                    .aspectRatio(16f / 9f)
                    .background(Color(0xFF070A0F))
                    .clickable(enabled = !loading) { triggerLoadAndPlay() },
                contentAlignment = Alignment.Center
            ) {
                Box(
                    Modifier
                        .align(Alignment.TopStart)
                        .padding(8.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0xB80A0E16))
                        .padding(horizontal = 8.dp, vertical = 3.dp)
                ) {
                    Text(
                        caption,
                        color = Color(0xFFEEF2FF),
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                if (loading) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        CircularProgressIndicator(color = p.accent, strokeWidth = 2.5.dp, modifier = Modifier.size(34.dp))
                        Text(
                            "加载视频流 $loadProgress%…",
                            color = Color(0xFFE2E8F0),
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                } else {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Box(
                            Modifier
                                .size(52.dp)
                                .clip(CircleShape)
                                .background(Color(0xCC101826))
                                .border(1.5.dp, Color.White.copy(alpha = 0.35f), CircleShape),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(Icons.Default.PlayArrow, contentDescription = "播放", tint = Color.White, modifier = Modifier.size(26.dp))
                        }
                        Text(
                            errorMsg ?: "点击加载并播放视频（按需流式缓存）",
                            color = if (errorMsg != null) p.err else Color(0xFFCBD5E1),
                            fontSize = 11.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }

        if (selected != null && onToggleSelect != null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable { onToggleSelect() }
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(
                        Modifier
                            .size(16.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(if (selected) p.text else Color.Transparent)
                            .border(1.2.dp, if (selected) p.text else p.muted, RoundedCornerShape(4.dp)),
                        contentAlignment = Alignment.Center
                    ) {
                        if (selected) Text("✓", color = p.bg, fontSize = 10.5.sp, fontWeight = FontWeight.Bold)
                    }
                    Text(
                        if (selected) "已选入定稿" else "选入定稿",
                        color = p.text,
                        fontSize = 12.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                    )
                }
                Text(
                    artifact.substringAfterLast('/'),
                    color = p.muted,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 180.dp)
                )
            }
        }
    }

    if (fullscreenOpen && localFile != null) {
        FullscreenVideoDialog(
            file = localFile!!,
            caption = caption,
            onDismiss = { fullscreenOpen = false }
        )
    }
}

@Composable
private fun FullscreenVideoDialog(
    file: File,
    caption: String,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val activity = remember(context) { context.findActivity() }
    var isLandscape by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(isLandscape, activity) {
        activity?.requestedOrientation = if (isLandscape) {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
    }

    DisposableEffect(activity) {
        onDispose {
            activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    Dialog(
        onDismissRequest = {
            if (isLandscape) {
                isLandscape = false
            } else {
                onDismiss()
            }
        },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
            dismissOnBackPress = false
        )
    ) {
        val view = LocalView.current
        val dialogWindow = (view.parent as? DialogWindowProvider)?.window

        LaunchedEffect(dialogWindow, isLandscape) {
            dialogWindow?.let { win ->
                WindowCompat.setDecorFitsSystemWindows(win, false)
                val ctrl = WindowInsetsControllerCompat(win, view)
                ctrl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                if (isLandscape) {
                    ctrl.hide(WindowInsetsCompat.Type.systemBars())
                } else {
                    ctrl.show(WindowInsetsCompat.Type.systemBars())
                }
            }
        }

        BackHandler(enabled = true) {
            if (isLandscape) {
                isLandscape = false
            } else {
                onDismiss()
            }
        }

        Surface(Modifier.fillMaxSize(), color = Color.Black) {
            HardwareTextureVideoStage(
                file = file,
                caption = caption,
                startPlaying = true,
                isFullscreen = true,
                isLandscape = isLandscape,
                onOpenFullscreen = null,
                onCloseFullscreen = onDismiss,
                onToggleLandscape = { isLandscape = !isLandscape }
            )
        }
    }
}

@Composable
private fun HardwareTextureVideoStage(
    file: File,
    caption: String,
    startPlaying: Boolean,
    isFullscreen: Boolean,
    isLandscape: Boolean,
    onOpenFullscreen: (() -> Unit)?,
    onCloseFullscreen: (() -> Unit)?,
    onToggleLandscape: (() -> Unit)?
) {
    val p = tk.p
    val lifecycleOwner = LocalLifecycleOwner.current

    var playerRef by remember(file.absolutePath) { mutableStateOf<MediaPlayer?>(null) }
    var prepared by remember(file.absolutePath) { mutableStateOf(false) }
    var isPlaying by remember(file.absolutePath) { mutableStateOf(false) }
    var durationMs by remember(file.absolutePath) { mutableIntStateOf(0) }
    var positionMs by remember(file.absolutePath) { mutableIntStateOf(0) }
    var videoRatio by remember(file.absolutePath) { mutableFloatStateOf(16f / 9f) }
    var isLooping by remember(file.absolutePath) { mutableStateOf(true) }
    var isMuted by remember(file.absolutePath) { mutableStateOf(false) }
    var speed by remember(file.absolutePath) { mutableFloatStateOf(1.0f) }
    var scrubbingPos by remember(file.absolutePath) { mutableStateOf<Float?>(null) }
    var overlayVisible by remember { mutableStateOf(true) }

    val pauseSelf = remember(file.absolutePath) {
        {
            playerRef?.let { mp ->
                runCatching {
                    if (mp.isPlaying) mp.pause()
                    isPlaying = false
                }
            }
            Unit
        }
    }

    DisposableEffect(lifecycleOwner, file.absolutePath) {
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) {
                pauseSelf()
            }
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(obs)
            ActiveAndroidVideoGuard.release(pauseSelf)
            playerRef?.let { mp ->
                runCatching { mp.stop() }
                runCatching { mp.reset() }
                runCatching { mp.release() }
            }
            playerRef = null
        }
    }

    LaunchedEffect(isPlaying, prepared) {
        while (isPlaying && prepared) {
            if (scrubbingPos == null) {
                playerRef?.let { mp ->
                    positionMs = runCatching { mp.currentPosition }.getOrDefault(positionMs)
                }
            }
            delay(200)
        }
    }

    fun togglePlay() {
        val mp = playerRef ?: return
        if (!prepared) return
        runCatching {
            if (mp.isPlaying) {
                mp.pause()
                isPlaying = false
                overlayVisible = true
            } else {
                ActiveAndroidVideoGuard.claim(pauseSelf)
                mp.start()
                if (speed != 1.0f) {
                    runCatching { mp.playbackParams = (mp.playbackParams ?: PlaybackParams()).setSpeed(speed) }
                }
                isPlaying = true
            }
        }
    }

    @Composable
    fun VideoTextureSurface(modifier: Modifier) {
        AndroidView(
            modifier = modifier,
            factory = { ctx ->
                TextureView(ctx).apply {
                    isOpaque = false
                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                        override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                            val surface = Surface(st)
                            val mp = MediaPlayer()
                            playerRef = mp
                            runCatching {
                                mp.setSurface(surface)
                                mp.setDataSource(file.absolutePath)
                                mp.isLooping = isLooping
                                val vol = if (isMuted) 0f else 1f
                                mp.setVolume(vol, vol)
                                mp.setOnPreparedListener { readyMp ->
                                    prepared = true
                                    durationMs = readyMp.duration.coerceAtLeast(0)
                                    if (readyMp.videoWidth > 0 && readyMp.videoHeight > 0) {
                                        videoRatio = readyMp.videoWidth.toFloat() / readyMp.videoHeight.toFloat()
                                    }
                                    if (startPlaying) {
                                        ActiveAndroidVideoGuard.claim(pauseSelf)
                                        readyMp.start()
                                        isPlaying = true
                                    } else {
                                        runCatching { readyMp.seekTo(1) }
                                    }
                                }
                                mp.setOnCompletionListener {
                                    if (!isLooping) {
                                        isPlaying = false
                                        positionMs = durationMs
                                        overlayVisible = true
                                    }
                                }
                                mp.prepareAsync()
                            }
                        }

                        override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

                        override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                            ActiveAndroidVideoGuard.release(pauseSelf)
                            playerRef?.let { mp ->
                                runCatching { mp.setSurface(null) }
                                runCatching { mp.release() }
                            }
                            playerRef = null
                            prepared = false
                            isPlaying = false
                            return true
                        }

                        override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
                    }
                }
            }
        )
    }

    fun cycleSpeed() {
        val next = when (speed) {
            1.0f -> 1.5f
            1.5f -> 2.0f
            2.0f -> 0.75f
            else -> 1.0f
        }
        speed = next
        playerRef?.let { mp ->
            if (mp.isPlaying) {
                runCatching { mp.playbackParams = (mp.playbackParams ?: PlaybackParams()).setSpeed(next) }
            }
        }
    }

    // =========================================================================
    // FULLSCREEN STAGE: True Full-Bleed Fitted Video + Safe-Inset Scrim Overlays
    // =========================================================================
    if (isFullscreen) {
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null
                ) {
                    overlayVisible = !overlayVisible
                },
            contentAlignment = Alignment.Center
        ) {
            val safeRatio = videoRatio.coerceIn(0.4f, 2.6f)
            val containerRatio = if (maxHeight > 0.dp) maxWidth / maxHeight else 16f / 9f
            val fittedModifier = if (containerRatio > safeRatio) {
                Modifier.fillMaxHeight().aspectRatio(safeRatio)
            } else {
                Modifier.fillMaxWidth().aspectRatio(safeRatio)
            }

            VideoTextureSurface(fittedModifier)

            // Center Play button when paused
            if (!isPlaying) {
                Box(
                    Modifier
                        .size(56.dp)
                        .clip(CircleShape)
                        .background(Color(0xCC101826))
                        .border(1.5.dp, Color.White.copy(alpha = 0.4f), CircleShape)
                        .clickable { togglePlay() },
                    contentAlignment = Alignment.Center
                ) {
                    Icon(Icons.Default.PlayArrow, contentDescription = "播放", tint = Color.White, modifier = Modifier.size(27.dp))
                }
            }

            AnimatedVisibility(
                visible = overlayVisible || !isPlaying,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier.fillMaxSize()
            ) {
                Box(Modifier.fillMaxSize()) {
                    // Top Gradient Scrim + Safe Cutout/SystemBar Padding
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .background(
                                Brush.verticalGradient(
                                    colors = listOf(Color(0xCC05080F), Color.Transparent)
                                )
                            )
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                            .padding(horizontal = 14.dp, vertical = 10.dp)
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Box(
                                Modifier
                                    .weight(1f, fill = false)
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(Color(0xB80A0E16))
                                    .border(1.dp, Color.White.copy(alpha = 0.14f), RoundedCornerShape(999.dp))
                                    .padding(horizontal = 10.dp, vertical = 4.dp)
                            ) {
                                Text(
                                    caption,
                                    color = Color(0xFFEEF2FF),
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }

                            Spacer(Modifier.width(10.dp))

                            if (isLandscape) {
                                // Landscape mode: remove "✕ 退出全屏", replace with matching portrait-switch icon!
                                if (onToggleLandscape != null) {
                                    OrientationSwitchButton(
                                        toLandscape = false,
                                        onClick = onToggleLandscape
                                    )
                                }
                            } else if (onCloseFullscreen != null) {
                                // Portrait fullscreen mode: keep top-right close button
                                Box(
                                    Modifier
                                        .height(32.dp)
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Color(0xCC162032))
                                        .border(1.dp, Color.White.copy(alpha = 0.2f), RoundedCornerShape(999.dp))
                                        .clickable { onCloseFullscreen() }
                                        .padding(horizontal = 12.dp),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Text("✕ 退出全屏", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                }
                            }
                        }
                    }

                    // Bottom Gradient Scrim + Slim Scrub Bar + Controls
                    Column(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .background(
                                Brush.verticalGradient(
                                    colors = listOf(Color.Transparent, Color(0xDD05080F))
                                )
                            )
                            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        if (durationMs > 0) {
                            val progress = scrubbingPos ?: (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
                            SlimVideoScrubBar(
                                progress = progress,
                                accentColor = p.accent,
                                trackColor = Color.White.copy(alpha = 0.26f),
                                onScrub = { ratio ->
                                    scrubbingPos = ratio
                                    positionMs = (ratio * durationMs).toInt()
                                },
                                onScrubFinished = { ratio ->
                                    val target = (ratio * durationMs).toInt().coerceIn(0, durationMs)
                                    scrubbingPos = null
                                    positionMs = target
                                    playerRef?.let { mp -> runCatching { mp.seekTo(target) } }
                                }
                            )
                        }

                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            VideoCtrlChip("", active = isPlaying, darkOverlay = true, icon = if (isPlaying) UiIcons.Pause else Icons.Default.PlayArrow, onClick = ::togglePlay)
                            Text(
                                "${formatVideoMillis(positionMs)} / ${formatVideoMillis(durationMs)}",
                                color = Color(0xFFE2E8F0),
                                fontSize = 11.5.sp,
                                style = NumStyle
                            )
                            Spacer(Modifier.weight(1f))
                            VideoCtrlChip(
                                "${if (speed == 1.0f) "1" else if (speed == 2.0f) "2" else speed}x",
                                active = speed != 1.0f,
                                darkOverlay = true,
                                onClick = ::cycleSpeed
                            )
                            VideoCtrlChip("", active = isLooping, darkOverlay = true, icon = UiIcons.Repeat) {
                                isLooping = !isLooping
                                playerRef?.let { mp -> runCatching { mp.isLooping = isLooping } }
                            }
                            VideoCtrlChip("", active = isMuted, darkOverlay = true, icon = if (isMuted) UiIcons.VolumeOff else UiIcons.VolumeUp) {
                                isMuted = !isMuted
                                val vol = if (isMuted) 0f else 1f
                                playerRef?.let { mp -> runCatching { mp.setVolume(vol, vol) } }
                            }
                            // Portrait initial fullscreen: bottom-right has the rotate-to-landscape icon!
                            if (!isLandscape && onToggleLandscape != null) {
                                OrientationSwitchButton(
                                    toLandscape = true,
                                    onClick = onToggleLandscape
                                )
                            }
                        }
                    }
                }
            }
        }
        return
    }

    // =========================================================================
    // INLINE CARD STAGE (Inside Task Detail / Comparison Gallery)
    // =========================================================================
    Column(Modifier.fillMaxWidth().background(p.surface2)) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(videoRatio.coerceIn(0.65f, 2.35f))
                .background(Color(0xFF070A0F))
                .clickable { togglePlay() },
            contentAlignment = Alignment.Center
        ) {
            VideoTextureSurface(Modifier.fillMaxSize())

            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .padding(8.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(Color(0xB80A0E16))
                    .padding(horizontal = 8.dp, vertical = 3.dp)
            ) {
                Text(
                    caption,
                    color = Color(0xFFEEF2FF),
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            if (!isPlaying) {
                Box(
                    Modifier
                        .size(50.dp)
                        .clip(CircleShape)
                        .background(Color(0xCC101826))
                        .border(1.5.dp, Color.White.copy(alpha = 0.35f), CircleShape)
                        .clickable { togglePlay() },
                    contentAlignment = Alignment.Center
                ) {
                    Icon(Icons.Default.PlayArrow, contentDescription = "播放", tint = Color.White, modifier = Modifier.size(25.dp))
                }
            }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .background(p.surface2)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            if (durationMs > 0) {
                val progress = scrubbingPos ?: (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
                SlimVideoScrubBar(
                    progress = progress,
                    accentColor = p.accent,
                    trackColor = p.border,
                    onScrub = { ratio ->
                        scrubbingPos = ratio
                        positionMs = (ratio * durationMs).toInt()
                    },
                    onScrubFinished = { ratio ->
                        val target = (ratio * durationMs).toInt().coerceIn(0, durationMs)
                        scrubbingPos = null
                        positionMs = target
                        playerRef?.let { mp -> runCatching { mp.seekTo(target) } }
                    }
                )
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                VideoCtrlChip("", active = isPlaying, darkOverlay = false, icon = if (isPlaying) UiIcons.Pause else Icons.Default.PlayArrow, onClick = ::togglePlay)
                Text(
                    "${formatVideoMillis(positionMs)} / ${formatVideoMillis(durationMs)}",
                    color = p.muted,
                    fontSize = 11.sp,
                    style = NumStyle
                )
                Spacer(Modifier.weight(1f))
                VideoCtrlChip(
                    "${if (speed == 1.0f) "1" else if (speed == 2.0f) "2" else speed}x",
                    active = speed != 1.0f,
                    darkOverlay = false,
                    onClick = ::cycleSpeed
                )
                VideoCtrlChip("", active = isLooping, darkOverlay = false, icon = UiIcons.Repeat) {
                    isLooping = !isLooping
                    playerRef?.let { mp -> runCatching { mp.isLooping = isLooping } }
                }
                VideoCtrlChip("", active = isMuted, darkOverlay = false, icon = if (isMuted) UiIcons.VolumeOff else UiIcons.VolumeUp) {
                    isMuted = !isMuted
                    val vol = if (isMuted) 0f else 1f
                    playerRef?.let { mp -> runCatching { mp.setVolume(vol, vol) } }
                }
                if (onOpenFullscreen != null) {
                    VideoCtrlChip("", active = false, darkOverlay = false, icon = UiIcons.Fullscreen, onClick = onOpenFullscreen)
                }
            }
        }
    }
}

@Composable
private fun SlimVideoScrubBar(
    progress: Float,
    accentColor: Color,
    trackColor: Color,
    onScrub: (Float) -> Unit,
    onScrubFinished: (Float) -> Unit
) {
    var widthPx by remember { mutableIntStateOf(1) }
    var latestRatio by remember { mutableFloatStateOf(progress) }
    LaunchedEffect(progress) { latestRatio = progress }

    Canvas(
        modifier = Modifier
            .fillMaxWidth()
            .height(22.dp)
            .onSizeChanged { widthPx = it.width.coerceAtLeast(1) }
            .pointerInput(Unit) {
                detectTapGestures { offset ->
                    val r = (offset.x / widthPx.toFloat()).coerceIn(0f, 1f)
                    latestRatio = r
                    onScrubFinished(r)
                }
            }
            .pointerInput(Unit) {
                detectHorizontalDragGestures(
                    onDragStart = { offset ->
                        val r = (offset.x / widthPx.toFloat()).coerceIn(0f, 1f)
                        latestRatio = r
                        onScrub(r)
                    },
                    onHorizontalDrag = { change, _ ->
                        change.consume()
                        val r = (change.position.x / widthPx.toFloat()).coerceIn(0f, 1f)
                        latestRatio = r
                        onScrub(r)
                    },
                    onDragEnd = { onScrubFinished(latestRatio) },
                    onDragCancel = { onScrubFinished(latestRatio) }
                )
            }
    ) {
        val cy = size.height / 2f
        val trackH = 3.8.dp.toPx()
        val radius = CornerRadius(trackH / 2f, trackH / 2f)
        drawRoundRect(
            color = trackColor,
            topLeft = Offset(0f, cy - trackH / 2f),
            size = Size(size.width, trackH),
            cornerRadius = radius
        )
        val fillW = (size.width * progress.coerceIn(0f, 1f)).coerceAtLeast(0f)
        if (fillW > 0f) {
            drawRoundRect(
                color = accentColor,
                topLeft = Offset(0f, cy - trackH / 2f),
                size = Size(fillW, trackH),
                cornerRadius = radius
            )
        }
        drawCircle(
            color = Color.White,
            radius = 5.5.dp.toPx(),
            center = Offset(fillW.coerceIn(5.5.dp.toPx(), (size.width - 5.5.dp.toPx()).coerceAtLeast(5.5.dp.toPx())), cy)
        )
    }
}

/**
 * Matching orientation-switch icon pair:
 * - toLandscape = true  (bottom-right in portrait fullscreen): horizontal screen frame + rotate chevrons
 * - toLandscape = false (top-right in landscape fullscreen): vertical screen frame + rotate chevrons
 */
@Composable
private fun OrientationSwitchButton(
    toLandscape: Boolean,
    onClick: () -> Unit
) {
    Box(
        Modifier
            .size(32.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(Color(0xCC162032))
            .border(1.dp, Color.White.copy(alpha = 0.24f), RoundedCornerShape(8.dp))
            .clickable { onClick() },
        contentAlignment = Alignment.Center
    ) {
        Canvas(Modifier.size(18.dp)) {
            val stroke = Stroke(width = 1.65.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
            val col = Color(0xFFF8FAFC)
            val w = size.width
            val h = size.height
            if (toLandscape) {
                // Horizontal widescreen frame + corner rotation arrows
                val rw = w * 0.84f
                val rh = h * 0.54f
                val rx = (w - rw) / 2f
                val ry = (h - rh) / 2f
                drawRoundRect(
                    color = col,
                    topLeft = Offset(rx, ry),
                    size = Size(rw, rh),
                    cornerRadius = CornerRadius(2.2.dp.toPx(), 2.2.dp.toPx()),
                    style = stroke
                )
                // Curved top-right rotation hint arrow
                val arrow = Path().apply {
                    moveTo(w * 0.34f, ry - 2.3.dp.toPx())
                    lineTo(w * 0.66f, ry - 2.3.dp.toPx())
                    moveTo(w * 0.56f, ry - 4.1.dp.toPx())
                    lineTo(w * 0.68f, ry - 2.3.dp.toPx())
                    lineTo(w * 0.56f, ry - 0.5.dp.toPx())
                }
                drawPath(arrow, color = col, style = stroke)
            } else {
                // Matching vertical portrait frame + corner rotation arrow (switch back to portrait)
                val rw = w * 0.54f
                val rh = h * 0.84f
                val rx = (w - rw) / 2f
                val ry = (h - rh) / 2f
                drawRoundRect(
                    color = col,
                    topLeft = Offset(rx, ry),
                    size = Size(rw, rh),
                    cornerRadius = CornerRadius(2.2.dp.toPx(), 2.2.dp.toPx()),
                    style = stroke
                )
                val arrow = Path().apply {
                    moveTo(rx - 2.3.dp.toPx(), h * 0.66f)
                    lineTo(rx - 2.3.dp.toPx(), h * 0.34f)
                    moveTo(rx - 4.1.dp.toPx(), h * 0.44f)
                    lineTo(rx - 2.3.dp.toPx(), h * 0.32f)
                    lineTo(rx - 0.5.dp.toPx(), h * 0.44f)
                }
                drawPath(arrow, color = col, style = stroke)
            }
        }
    }
}

@Composable
private fun VideoCtrlChip(
    label: String,
    active: Boolean,
    darkOverlay: Boolean,
    icon: ImageVector? = null,
    onClick: () -> Unit
) {
    val p = tk.p
    // 安静版：激活态用中性底（浮层上为半透明白，页面内为 surface3），图标替代 emoji 符号。
    val bg = when {
        active -> if (darkOverlay) Color.White.copy(alpha = 0.22f) else tk.selectedBg
        darkOverlay -> Color(0x88101826)
        else -> Color.Transparent
    }
    val fg = when {
        active -> if (darkOverlay) Color.White else p.text
        darkOverlay -> Color(0xFFF1F5F9)
        else -> p.text
    }
    Box(
        Modifier
            .height(28.dp)
            .widthIn(min = 28.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(bg)
            .clickable { onClick() }
            .padding(horizontal = 6.dp),
        contentAlignment = Alignment.Center
    ) {
        if (icon != null) InlineIcon(icon, fg, 16.dp)
        else Text(label, color = fg, fontSize = 12.sp, style = NumStyle, fontWeight = FontWeight.Medium)
    }
}
