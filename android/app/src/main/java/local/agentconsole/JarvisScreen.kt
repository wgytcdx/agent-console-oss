package local.agentconsole

import android.app.Activity
import android.content.Intent
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import java.util.UUID

private val BAYER_4X4 = intArrayOf(
    0, 8, 2, 10,
    12, 4, 14, 6,
    3, 11, 1, 9,
    15, 7, 13, 5
)

private data class QuickChipSpec(
    val insertText: String,
    val label: String,
    val subtitle: String,
    val accentSelector: (PulsePalette) -> Color
)

private val QUICK_CHIPS = listOf(
    QuickChipSpec("@双盲 ", "双盲", "双模型独立盲评") { it.brandOrchid },
    QuickChipSpec("@评审 ", "评审", "交叉对抗校审") { it.brandIris },
    QuickChipSpec("@深度 ", "深度", "复杂任务深度代理") { it.accentPrimary },
    QuickChipSpec("@本地 ", "本地隐私", "零数据上云") { it.statusNominal },
    QuickChipSpec("查 Magpie 额度", "查额度", "实时池余量体检") { it.streamingCyan },
    QuickChipSpec("扫描 ~/Downloads 磁盘空间", "扫磁盘", "定位大文件占用") { it.statusCaution }
)

@Immutable
private data class PulsePalette(
    val isDark: Boolean,
    val canvas: Color,
    val deepWell: Color,
    val codeHeader: Color,
    val surfaceSubtle: Color,
    val card: Color,
    val elevated: Color,
    val userBubble: Color,
    val userBubbleBorder: Color,
    val border: Color,
    val borderStrong: Color,
    val specularTop: Color,
    val controlRest: Color,
    val textBright: Color,
    val textPrimary: Color,
    val textSecondary: Color,
    val textTertiary: Color,
    val placeholder: Color,
    val accentPrimary: Color,
    val onAccentPrimary: Color,
    val brandIris: Color,
    val brandOrchid: Color,
    val streamingCyan: Color,
    val statusNominal: Color,
    val statusCaution: Color,
    val statusApproval: Color,
    val statusDanger: Color
)

private val PulseDarkPalette = PulsePalette(
    isDark = true,
    canvas = Color(0xFF1B1B1A),
    deepWell = Color(0xFF141413),
    codeHeader = Color(0xFF1E1E1D),
    surfaceSubtle = Color(0xFF212120),
    card = Color(0xFF252524),
    elevated = Color(0xFF2C2C2A),
    userBubble = Color(0xFF2B2833),
    userBubbleBorder = Color(0x47997DEB),
    border = Color(0x13FFFFFF),       // white @ 7.5%
    borderStrong = Color(0x24FFFFFF), // white @ 14%
    specularTop = Color(0x22FFFFFF),
    controlRest = Color(0x0FFFFFFF),  // white @ 6%
    textBright = Color(0xFFEBEBEB),
    textPrimary = Color(0xFFE6E6E6),
    textSecondary = Color(0xFF999999),
    textTertiary = Color(0xFF7A7A76),
    placeholder = Color(0x57FFFFFF),
    accentPrimary = Color(0xFF52A6F5),
    onAccentPrimary = Color(0xFF0E131A),
    brandIris = Color(0xFF997DEB),
    brandOrchid = Color(0xFFC257E0),
    streamingCyan = Color(0xFF57CFD9),
    statusNominal = Color(0xFF66D16B),
    statusCaution = Color(0xFFFA9C4A),
    statusApproval = Color(0xFFF57A57),
    statusDanger = Color(0xFFF05778)
)

private val PulseLightPalette = PulsePalette(
    isDark = false,
    canvas = Color(0xFFF5F5F3),
    deepWell = Color(0xFFE7E7E3),
    codeHeader = Color(0xFFDFDFDA),
    surfaceSubtle = Color(0xFFECECE9),
    card = Color(0xFFFFFFFF),
    elevated = Color(0xFFFFFFFF),
    userBubble = Color(0xFFEEEAF9),
    userBubbleBorder = Color(0x4D6A4AD4),
    border = Color(0x17181817),       // #181817 @ 9%
    borderStrong = Color(0x29181817), // #181817 @ 16%
    specularTop = Color(0xD9FFFFFF),
    controlRest = Color(0x0D181817),
    textBright = Color(0xFF121211),
    textPrimary = Color(0xFF1C1C1B),
    textSecondary = Color(0xFF63635E),
    textTertiary = Color(0xFF85857F),
    placeholder = Color(0x5C181817),
    accentPrimary = Color(0xFF1D72D6),
    onAccentPrimary = Color(0xFFFFFFFF),
    brandIris = Color(0xFF6A4AD4),
    brandOrchid = Color(0xFF9930B8),
    streamingCyan = Color(0xFF0F8A96),
    statusNominal = Color(0xFF228A3B),
    statusCaution = Color(0xFFC76812),
    statusApproval = Color(0xFFD14722),
    statusDanger = Color(0xFFC9284C)
)

@Composable
private fun rememberPulsePalette(): PulsePalette {
    val isDark = tk.p.bg.luminance() < 0.5f
    return if (isDark) PulseDarkPalette else PulseLightPalette
}

private data class JarvisConversationSummary(
    val id: String,
    val title: String,
    val turns: List<JarvisTask>,
    val turnCount: Int,
    val latestSeq: Int,
    val latestTaskId: String?,
    val needsConfirmation: Boolean,
    val hasActive: Boolean,
    val hasArtifact: Boolean,
    val fromServer: Boolean
)

private sealed interface JarvisContentBlock {
    data class TextBlock(val text: String) : JarvisContentBlock
    data class CodeBlock(val language: String, val code: String) : JarvisContentBlock
    data class SvgBlock(val index: Int, val svg: String) : JarvisContentBlock
}

private val SVG_BLOCK_REGEX = Regex(
    """```(?:svg|xml)?\s*\r?\n?(<svg\b[^>]*>[\s\S]*?</svg>)\s*\r?\n?```|(<svg\b[^>]*>[\s\S]*?</svg>)""",
    setOf(RegexOption.IGNORE_CASE)
)
private val CODE_BLOCK_REGEX = Regex("""```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```""")

private fun parseAssistantContentBlocks(markdown: String): List<JarvisContentBlock> {
    val out = mutableListOf<JarvisContentBlock>()
    var svgIndex = 0
    var cursor = 0
    for (match in SVG_BLOCK_REGEX.findAll(markdown)) {
        if (match.range.first > cursor) {
            appendTextAndCodeBlocks(markdown.substring(cursor, match.range.first), out)
        }
        val svgRaw = (match.groups[1]?.value ?: match.groups[2]?.value).orEmpty().trim()
        if (svgRaw.isNotEmpty()) {
            svgIndex += 1
            out += JarvisContentBlock.SvgBlock(svgIndex, svgRaw)
        }
        cursor = match.range.last + 1
    }
    if (cursor < markdown.length) {
        appendTextAndCodeBlocks(markdown.substring(cursor), out)
    }
    return out
}

private fun appendTextAndCodeBlocks(segment: String, out: MutableList<JarvisContentBlock>) {
    var cursor = 0
    for (match in CODE_BLOCK_REGEX.findAll(segment)) {
        if (match.range.first > cursor) {
            val plain = segment.substring(cursor, match.range.first).trim()
            if (plain.isNotEmpty()) out += JarvisContentBlock.TextBlock(plain)
        }
        val lang = match.groups[1]?.value?.takeIf { it.isNotBlank() } ?: "text"
        val code = match.groups[2]?.value.orEmpty().trimEnd()
        if (code.isNotEmpty()) out += JarvisContentBlock.CodeBlock(lang, code)
        cursor = match.range.last + 1
    }
    if (cursor < segment.length) {
        val tail = segment.substring(cursor).trim()
        if (tail.isNotEmpty()) out += JarvisContentBlock.TextBlock(tail)
    }
}

private fun buildConversations(
    compactList: List<JarvisConversationListItem>,
    tasks: List<JarvisTask>
): List<JarvisConversationSummary> {
    val groupedTasks = tasks.groupBy { it.conversationKey }
    val compactById = compactList.associateBy { it.conversationId }
    val allIds = LinkedHashSet<String>()
    compactList.forEach { allIds.add(it.conversationId) }
    groupedTasks.keys.forEach { allIds.add(it) }

    return allIds.map { convId ->
        val compact = compactById[convId]
        val asc = groupedTasks[convId].orEmpty().sortedBy { it.seq }
        val titleRaw = (compact?.title ?: asc.firstOrNull()?.originalPrompt).orEmpty()
            .replace('\n', ' ').trim()
        val clipped = if (titleRaw.length > 16) titleRaw.take(16) + "…" else titleRaw.ifBlank { "未命名对话" }
        val latestSeq = maxOf(compact?.latestSeq ?: 0, asc.maxOfOrNull { it.seq } ?: 0)
        val latestTaskId = asc.lastOrNull()?.taskId ?: compact?.latestTaskId
        val needsConf = if (asc.isNotEmpty()) {
            asc.any { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }
        } else {
            compact?.needsConfirmation == true
        }
        val hasAct = if (asc.isNotEmpty()) {
            asc.any { it.status.isActive }
        } else {
            compact?.hasActive == true
        }
        val hasArt = (compact?.hasArtifact == true) || (compact?.hasSvg == true) || asc.any {
            val md = it.summaryMarkdown.orEmpty()
            md.contains("<svg", ignoreCase = true) || md.contains("```html", ignoreCase = true)
        }
        JarvisConversationSummary(
            id = convId,
            title = clipped,
            turns = asc,
            turnCount = maxOf(compact?.turnCount ?: 0, asc.size),
            latestSeq = latestSeq,
            latestTaskId = latestTaskId,
            needsConfirmation = needsConf,
            hasActive = hasAct,
            hasArtifact = hasArt,
            fromServer = compact != null
        )
    }.sortedByDescending { it.latestSeq }
}

@Composable
internal fun JarvisScreen(
    client: JarvisClient?,
    state: JarvisStateSnapshot?,
    focusedTaskId: String?,
    pendingIntake: JarvisShareIntake?,
    onConsumeIntake: () -> Unit,
    onStateRefresh: () -> Unit,
    onConversationLoaded: (conversationId: String, fetchedSeq: Int, turns: List<JarvisTask>) -> Unit = { _, _, _ -> },
    onTaskMutated: (JarvisTask) -> Unit,
    onNotify: (String) -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()
    val pulse = rememberPulsePalette()

    val latestOnTaskMutated by rememberUpdatedState(onTaskMutated)
    val latestOnNotify by rememberUpdatedState(onNotify)
    val latestOnConversationLoaded by rememberUpdatedState(onConversationLoaded)

    var prompt by rememberSaveable { mutableStateOf("") }
    var manualExecutor by rememberSaveable { mutableStateOf("") }
    var activeConversationId by rememberSaveable { mutableStateOf<String?>(null) }
    var isDraftNewConversation by rememberSaveable { mutableStateOf(false) }
    var filterStatus by rememberSaveable { mutableStateOf("all") }
    var pendingAttachments by remember { mutableStateOf<List<JarvisLocalAttachment>>(emptyList()) }
    var submitting by remember { mutableStateOf(false) }
    var showWakeGuide by rememberSaveable { mutableStateOf(false) }
    var overlayActive by remember { mutableStateOf(false) }
    var cameraTempFile by remember { mutableStateOf<File?>(null) }
    var loadingConversationId by remember { mutableStateOf<String?>(null) }
    val expandedOutputs = remember { mutableStateMapOf<String, List<JarvisRawOutputItem>>() }
    val expandedSvgTasks = remember { mutableStateMapOf<String, Boolean>() }

    // ZERO root-level streamingState.collectAsState()!
    // Active streaming content is isolated inside StreamingTurnBody(client, taskId) below.
    val allTasks = state?.tasks.orEmpty()
    val compactConversations = state?.conversations.orEmpty()
    val loadedSeqs = state?.loadedConversationSeqs.orEmpty()
    val conversations = remember(compactConversations, allTasks) {
        buildConversations(compactConversations, allTasks)
    }

    LaunchedEffect(focusedTaskId, conversations, allTasks) {
        if (!focusedTaskId.isNullOrBlank()) {
            val matchedTask = allTasks.firstOrNull { it.taskId == focusedTaskId }
            val matchedConv = conversations.firstOrNull {
                it.id == focusedTaskId || it.latestTaskId == focusedTaskId
            }
            val targetConvId = matchedTask?.conversationKey ?: matchedConv?.id
            if (targetConvId != null) {
                isDraftNewConversation = false
                filterStatus = "all"
                activeConversationId = targetConvId
            }
        } else if (!isDraftNewConversation && (activeConversationId == null || conversations.none { it.id == activeConversationId })) {
            activeConversationId = conversations.firstOrNull()?.id
        }
    }

    // Lazy-load full turns ONLY for the currently active conversation (~3.6 KB vs 148 KB full state).
    val activeConvSummary = remember(conversations, activeConversationId) {
        conversations.firstOrNull { it.id == activeConversationId }
    }
    val activeLoadedSeq = activeConvSummary?.let { loadedSeqs[it.id] ?: -1 } ?: -1
    LaunchedEffect(client, activeConvSummary?.id, activeConvSummary?.latestSeq, activeLoadedSeq, isDraftNewConversation) {
        val c = client ?: return@LaunchedEffect
        val conv = activeConvSummary ?: return@LaunchedEffect
        if (isDraftNewConversation || !conv.fromServer) return@LaunchedEffect
        if (activeLoadedSeq >= conv.latestSeq && conv.turns.isNotEmpty()) return@LaunchedEffect
        loadingConversationId = conv.id
        try {
            runCatching { c.fetchConversation(conv.id) }.onSuccess { turns ->
                latestOnConversationLoaded(conv.id, conv.latestSeq, turns)
            }
        } finally {
            if (loadingConversationId == conv.id) loadingConversationId = null
        }
    }

    // If user switches to awaiting_confirmation filter, lazily hydrate any unloaded pending conversations.
    LaunchedEffect(client, filterStatus, conversations, loadedSeqs) {
        val c = client ?: return@LaunchedEffect
        if (filterStatus != "awaiting_confirmation") return@LaunchedEffect
        val pendingConvs = conversations.filter {
            it.needsConfirmation && it.fromServer && (loadedSeqs[it.id] ?: -1) < it.latestSeq
        }
        for (conv in pendingConvs.take(5)) {
            runCatching { c.fetchConversation(conv.id) }.onSuccess { turns ->
                latestOnConversationLoaded(conv.id, conv.latestSeq, turns)
            }
        }
    }

    LaunchedEffect(pendingIntake) {
        val intake = pendingIntake ?: return@LaunchedEffect
        if (intake.sharedText.isNotBlank()) {
            prompt = if (prompt.isBlank()) intake.sharedText else "$prompt\n${intake.sharedText}"
        }
        if (intake.attachments.isNotEmpty()) {
            pendingAttachments = (pendingAttachments + intake.attachments).take(12)
        }
        onConsumeIntake()
    }

    val galleryLauncher = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            runCatching {
                withContext(Dispatchers.IO) { JarvisMediaPipeline.copyAndSanitizeUri(context, uri, "image") }
            }.onSuccess { att ->
                pendingAttachments = (pendingAttachments + att).take(12)
                latestOnNotify("已剥离 EXIF 并加入发送栏：${att.filename}")
            }.onFailure { err ->
                latestOnNotify(err.message ?: "读取相册图片失败")
            }
        }
    }

    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val file = cameraTempFile
        cameraTempFile = null
        if (!ok || file == null || !file.exists()) return@rememberLauncherForActivityResult
        scope.launch {
            runCatching {
                withContext(Dispatchers.IO) { JarvisMediaPipeline.prepareCapturedPhotoFile(context, file) }
            }.onSuccess { att ->
                pendingAttachments = (pendingAttachments + att).take(12)
                latestOnNotify("拍照完成（已剥离 GPS/EXIF），可直接提问")
            }.onFailure { err ->
                latestOnNotify(err.message ?: "拍照处理失败")
            }
        }
    }

    val voiceLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim()
        if (!spoken.isNullOrBlank()) {
            prompt = if (prompt.isBlank()) spoken else "$prompt $spoken"
            latestOnNotify("语音转写已填入，可秒改或直接发送")
        }
    }

    fun launchCamera() {
        runCatching {
            val dir = File(context.cacheDir, "composer_captures").apply { mkdirs() }
            val photo = File(dir, "jarvis-cam-${System.currentTimeMillis()}.jpg")
            cameraTempFile = photo
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", photo)
            cameraLauncher.launch(uri)
        }.onFailure { latestOnNotify("无法启动系统相机：${it.message}") }
    }

    fun launchVoice() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.CHINA.toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PROMPT, "直接说要让 Jarvis 做什么…")
        }
        runCatching { voiceLauncher.launch(intent) }
            .onFailure { latestOnNotify("当前设备未启用系统语音识别服务") }
    }

    fun applyQuickChip(insertText: String) {
        prompt = if (insertText.endsWith(" ")) {
            insertText + prompt
                .removePrefix("@双盲 ")
                .removePrefix("@评审 ")
                .removePrefix("@深度 ")
                .removePrefix("@本地 ")
        } else insertText
    }

    fun submitCurrent() {
        val c = client ?: run { latestOnNotify("请先在设置中配对 Hub 或中继"); return }
        val text = prompt.trim().ifBlank {
            if (pendingAttachments.isNotEmpty()) "请分析这张图片并给出关键结论" else ""
        }
        if (text.isBlank()) {
            latestOnNotify("请输入任务内容或先拍照/选图")
            return
        }
        val convId = activeConversationId ?: "conv-android-${UUID.randomUUID().toString().take(12)}"
        activeConversationId = convId
        isDraftNewConversation = false
        val atts = pendingAttachments
        val exec = manualExecutor.ifBlank { null }
        submitting = true
        scope.launch {
            runCatching { c.submitPrompt(text, exec, atts, conversationId = convId) }
                .onSuccess { task ->
                    prompt = ""
                    pendingAttachments = emptyList()
                    latestOnTaskMutated(task)
                    latestOnNotify("已派单至 ${task.routingDecision?.targetExecutor ?: "Jarvis"}")
                }
                .onFailure { err -> latestOnNotify(err.message ?: "提交任务失败") }
            submitting = false
        }
    }

    val displayedTurns = remember(conversations, activeConversationId, isDraftNewConversation, filterStatus, allTasks) {
        if (filterStatus != "all") {
            allTasks.filter { it.status.raw == filterStatus }.sortedByDescending { it.seq }
        } else if (isDraftNewConversation) {
            emptyList()
        } else {
            conversations.firstOrNull { it.id == activeConversationId }?.turns.orEmpty()
        }
    }

    val isLoadingActiveConv = !isDraftNewConversation &&
        filterStatus == "all" &&
        activeConversationId != null &&
        loadingConversationId == activeConversationId &&
        displayedTurns.isEmpty()

    val onCopyTextStable = remember(clipboard) {
        { label: String, text: String ->
            clipboard.setText(AnnotatedString(text))
            latestOnNotify("已复制$label")
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(pulse.canvas)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        // 1. Pulse Instrument Header + Bayer Quota Bar + Capsule Conversation Switcher
        PulseCard(palette = pulse, contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                PulseJarvisEmblem(size = 32.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Text(
                            "Jarvis",
                            color = pulse.textBright,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = (-0.2).sp,
                            maxLines = 1
                        )
                        val activeNow = state?.activeCount ?: 0
                        val awaitingNow = state?.awaitingConfirmationCount ?: 0
                        val badgeColor = when {
                            awaitingNow > 0 -> pulse.statusApproval
                            activeNow > 0 -> pulse.streamingCyan
                            state != null -> pulse.statusNominal
                            else -> pulse.textTertiary
                        }
                        val badgeLabel = when {
                            awaitingNow > 0 -> "待确认 $awaitingNow"
                            activeNow > 0 -> "回复中 $activeNow"
                            state != null -> "就绪"
                            else -> "同步中"
                        }
                        PulseSemanticBadge(
                            label = badgeLabel,
                            color = badgeColor,
                            showDot = true,
                            activeGlow = activeNow > 0 || awaitingNow > 0
                        )
                    }
                    val sub = if (state != null) {
                        "${conversations.size} 个会话 · 进行中 ${state.activeCount} · 待确认 ${state.awaitingConfirmationCount}"
                    } else "等待连接 Hub 同步跨端会话"
                    Text(
                        sub,
                        color = pulse.textSecondary,
                        fontSize = 11.5.sp,
                        style = NumStyle,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                PulseActionPill(
                    text = if (showWakeGuide) "收起" else "悬浮",
                    palette = pulse,
                    onClick = { showWakeGuide = !showWakeGuide }
                )
                PulseActionPill(
                    text = "刷新",
                    palette = pulse,
                    accent = pulse.accentPrimary,
                    tinted = false,
                    onClick = onStateRefresh
                )
            }

            // Custom Canvas Pulse Bayer Dither Quota Bar
            state?.tightestQuotaPct?.let { pct ->
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        "额度余量",
                        color = pulse.textTertiary,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.Medium
                    )
                    PulseDitherQuotaBar(
                        remainingPct = pct,
                        palette = pulse,
                        modifier = Modifier.weight(1f).height(8.dp)
                    )
                    val qColor = when {
                        pct < 20.0 -> pulse.statusDanger
                        pct < 50.0 -> pulse.statusCaution
                        else -> pulse.statusNominal
                    }
                    Text(
                        "${pct.toInt().coerceIn(0, 100)}%",
                        color = qColor,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        style = NumStyle
                    )
                }
            }

            if (showWakeGuide) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(pulse.deepWell)
                        .border(1.dp, pulse.border, RoundedCornerShape(12.dp))
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        "入口优先级：① 相册/微信分享直达 ② 下拉快捷磁贴「Jarvis 助理」③ 可选屏边悬浮条。",
                        color = pulse.textSecondary,
                        fontSize = 11.5.sp,
                        lineHeight = 16.sp
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val canOverlay = JarvisOverlayBubbleService.canDrawOverlay(context)
                        PulseActionPill(
                            text = if (!canOverlay) "开启悬浮条权限" else if (overlayActive) "关闭屏边悬浮条" else "启动屏边悬浮条",
                            palette = pulse,
                            accent = if (overlayActive) pulse.statusNominal else pulse.accentPrimary,
                            tinted = true,
                            onClick = {
                                if (!canOverlay) {
                                    JarvisOverlayBubbleService.openOverlayPermissionSettings(context)
                                } else if (overlayActive) {
                                    JarvisOverlayBubbleService.stop(context)
                                    overlayActive = false
                                } else {
                                    JarvisOverlayBubbleService.start(context)
                                    overlayActive = true
                                }
                            }
                        )
                        PulseActionPill(
                            text = "电池白名单",
                            palette = pulse,
                            onClick = { JarvisOverlayBubbleService.openBatteryOptimizationSettings(context) }
                        )
                    }
                }
            }

            // Sleek Capsule Conversation Switcher Pills
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                val isNewSelected = isDraftNewConversation && filterStatus == "all"
                PulseConversationPill(
                    label = "＋ 新对话",
                    selected = isNewSelected,
                    dotColor = if (isNewSelected) pulse.accentPrimary else null,
                    tailCount = null,
                    palette = pulse,
                    onClick = {
                        filterStatus = "all"
                        isDraftNewConversation = true
                        activeConversationId = "conv-android-${UUID.randomUUID().toString().take(12)}"
                    }
                )
                for (conv in conversations.take(15)) {
                    val selected = filterStatus == "all" && !isDraftNewConversation && activeConversationId == conv.id
                    val dot = when {
                        conv.needsConfirmation -> pulse.statusApproval
                        conv.hasActive -> pulse.streamingCyan
                        conv.hasArtifact -> pulse.brandOrchid
                        else -> pulse.textTertiary.copy(alpha = 0.55f)
                    }
                    PulseConversationPill(
                        label = conv.title,
                        selected = selected,
                        dotColor = dot,
                        tailCount = if (conv.turnCount > 1) conv.turnCount else null,
                        palette = pulse,
                        onClick = {
                            filterStatus = "all"
                            isDraftNewConversation = false
                            activeConversationId = conv.id
                        }
                    )
                }
                val urgentCount = maxOf(
                    state?.awaitingConfirmationCount ?: 0,
                    allTasks.count { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }
                )
                if (urgentCount > 0 || filterStatus != "all") {
                    val activeFilter = filterStatus == "awaiting_confirmation"
                    PulseActionPill(
                        text = if (activeFilter) "返回对话" else "待确认 ($urgentCount)",
                        palette = pulse,
                        accent = pulse.statusApproval,
                        tinted = true,
                        onClick = {
                            filterStatus = if (activeFilter) "all" else "awaiting_confirmation"
                        }
                    )
                }
            }
        }

        // 2. Virtualized LazyColumn Conversation Stream (0 recompositions on completed turns during 30Hz streaming)
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            contentPadding = PaddingValues(vertical = 2.dp)
        ) {
            if (isLoadingActiveConv) {
                item(key = "conv-loading") {
                    PulseCard(palette = pulse) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            PulseStatusDot(color = pulse.streamingCyan, active = true)
                            Text(
                                "正在按需同步该会话记录…",
                                color = pulse.textSecondary,
                                fontSize = 13.sp
                            )
                        }
                    }
                }
            } else if (displayedTurns.isEmpty()) {
                item(key = "empty-welcome") {
                    PulseWelcomeHeroCard(
                        palette = pulse,
                        onSelectQuickPrompt = ::applyQuickChip
                    )
                }
            } else {
                items(items = displayedTurns, key = { it.taskId }) { task ->
                    val taskId = task.taskId
                    val isSvgSourceExpanded = expandedSvgTasks[taskId] == true
                    val rawOutputs = expandedOutputs[taskId]
                    val streamClient = if (task.status.isActive) client else null

                    val onToggleSvg = remember(taskId) {
                        { expandedSvgTasks[taskId] = !(expandedSvgTasks[taskId] ?: false) }
                    }
                    val onToggleRaw = remember(taskId, client) {
                        {
                            if (expandedOutputs.containsKey(taskId)) {
                                expandedOutputs.remove(taskId)
                            } else if (client != null) {
                                scope.launch {
                                    runCatching { client.fetchTaskOutputs(taskId) }
                                        .onSuccess { expandedOutputs[taskId] = it }
                                        .onFailure { latestOnNotify(it.message ?: "加载原文失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onCancel = remember(taskId, client) {
                        {
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.cancelTask(taskId) }
                                        .onSuccess { latestOnTaskMutated(it); latestOnNotify("已停止回答") }
                                        .onFailure { latestOnNotify(it.message ?: "停止失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onConfirm = remember(taskId, client) {
                        { decision: String ->
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.confirmTask(taskId, decision) }
                                        .onSuccess {
                                            latestOnTaskMutated(it)
                                            latestOnNotify(if (decision == "approve") "已签名确认并执行" else "已拒绝并安全取消")
                                        }
                                        .onFailure { latestOnNotify(it.message ?: "审批请求失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onRetry = remember(taskId, client) {
                        { actionId: String, targetExec: String? ->
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.retryTask(taskId, actionId, targetExec) }
                                        .onSuccess { latestOnTaskMutated(it) }
                                        .onFailure { latestOnNotify(it.message ?: "重试失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onOrchAction = remember(taskId, client) {
                        { action: String, targetExec: String? ->
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.performOrchestrationAction(taskId, action, targetExec) }
                                        .onSuccess { latestOnTaskMutated(it) }
                                        .onFailure { latestOnNotify(it.message ?: "编排恢复失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onRollback = remember(taskId, client) {
                        {
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.rollbackTask(taskId) }
                                        .onSuccess { latestOnTaskMutated(it); latestOnNotify("已完成无损回滚") }
                                        .onFailure { latestOnNotify(it.message ?: "回滚失败") }
                                }
                            }
                            Unit
                        }
                    }
                    val onReroute = remember(taskId, client) {
                        { target: String ->
                            val c = client
                            if (c != null) {
                                scope.launch {
                                    runCatching { c.rerouteTask(taskId, target) }
                                        .onSuccess { latestOnTaskMutated(it); latestOnNotify("已改派至 $target") }
                                        .onFailure { latestOnNotify(it.message ?: "改派失败") }
                                }
                            }
                            Unit
                        }
                    }

                    JarvisConversationTurnItem(
                        task = task,
                        streamClient = streamClient,
                        palette = pulse,
                        rawOutputs = rawOutputs,
                        isSvgSourceExpanded = isSvgSourceExpanded,
                        onCopyText = onCopyTextStable,
                        onToggleSvgSource = onToggleSvg,
                        onToggleRawOutputs = onToggleRaw,
                        onCancel = onCancel,
                        onConfirm = onConfirm,
                        onRetry = onRetry,
                        onOrchAction = onOrchAction,
                        onRollback = onRollback,
                        onReroute = onReroute
                    )
                }
            }
        }

        // 3. Pinned Pulse Bottom Composer Pill Dock (#212120, 16.dp radius, #52A6F5 capsule Send button)
        PulseComposerDock(
            prompt = prompt,
            onPromptChange = { prompt = it },
            pendingAttachments = pendingAttachments,
            onRemoveAttachment = { id -> pendingAttachments = pendingAttachments.filterNot { it.id == id } },
            onSelectQuickChip = ::applyQuickChip,
            onSwitchLocalPrivacy = { prompt = "@本地 ${prompt.trim()}" },
            onCamera = ::launchCamera,
            onGallery = { galleryLauncher.launch("image/*") },
            onVoice = ::launchVoice,
            onSubmit = ::submitCurrent,
            canSubmit = !submitting && client != null,
            submitting = submitting,
            palette = pulse
        )
    }
}

/**
 * Isolated streaming body composable: collects ONLY `client.streamFlowFor(taskId)`
 * so 30Hz streaming updates recompose strictly this leaf node while the header,
 * conversation pills, composer, and all completed turns incur 0 recompositions.
 */
@Composable
private fun StreamingTurnBody(
    client: JarvisClient?,
    taskId: String,
    palette: PulsePalette
) {
    val streamFlow = remember(client, taskId) { client?.streamFlowFor(taskId) }
    val initialStream = remember(client, taskId) { client?.streamingState?.value?.get(taskId) }
    val liveStream by (streamFlow?.collectAsState(initial = initialStream)
        ?: remember(taskId) { mutableStateOf(null) })

    val participants = liveStream?.participants?.values.orEmpty()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (participants.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (part in participants) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(palette.surfaceSubtle)
                            .border(1.dp, palette.border, RoundedCornerShape(12.dp))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            PulseStatusDot(color = palette.streamingCyan, active = true, size = 5.5.dp)
                            Text(
                                "${part.executor} · ${part.role}",
                                color = palette.brandIris,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                        Text(
                            part.text.ifBlank { part.stepText },
                            color = palette.textPrimary,
                            fontSize = 13.sp,
                            lineHeight = 19.sp
                        )
                    }
                }
            }
        }
        val replyText = liveStream?.partialReply?.takeIf { it.isNotBlank() }
        val stepHint = liveStream?.stepText?.takeIf { it.isNotBlank() } ?: "正在思考并组织回答…"
        if (replyText != null) {
            Text(
                replyText,
                color = palette.textPrimary,
                fontSize = 14.sp,
                lineHeight = 21.sp
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                PulseStatusDot(color = palette.streamingCyan, active = true, size = 5.5.dp)
                Text(stepHint, color = palette.streamingCyan, fontSize = 11.sp, fontWeight = FontWeight.Medium)
            }
        } else if (participants.isEmpty()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                PulseStatusDot(color = palette.streamingCyan, active = true, size = 6.dp)
                Text(stepHint, color = palette.textSecondary, fontSize = 13.sp)
            }
        }
    }
}

@Composable
private fun JarvisConversationTurnItem(
    task: JarvisTask,
    streamClient: JarvisClient?,
    palette: PulsePalette,
    rawOutputs: List<JarvisRawOutputItem>?,
    isSvgSourceExpanded: Boolean,
    onCopyText: (label: String, text: String) -> Unit,
    onToggleSvgSource: () -> Unit,
    onToggleRawOutputs: () -> Unit,
    onCancel: () -> Unit,
    onConfirm: (String) -> Unit,
    onRetry: (String, String?) -> Unit,
    onOrchAction: (String, String?) -> Unit,
    onRollback: () -> Unit,
    onReroute: (String) -> Unit
) {
    val statusColor = when (task.status) {
        JarvisTaskStatus.COMPLETED -> palette.statusNominal
        JarvisTaskStatus.AWAITING_CONFIRMATION -> palette.statusApproval
        JarvisTaskStatus.FAILED -> palette.statusDanger
        JarvisTaskStatus.RUNNING, JarvisTaskStatus.ROUTED, JarvisTaskStatus.CREATED -> palette.streamingCyan
        else -> palette.textTertiary
    }
    val cardBorderColor = when (task.status) {
        JarvisTaskStatus.AWAITING_CONFIRMATION -> palette.statusApproval.copy(alpha = 0.60f)
        JarvisTaskStatus.RUNNING, JarvisTaskStatus.ROUTED -> palette.streamingCyan.copy(alpha = 0.40f)
        else -> palette.border
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // User Prompt Bubble — 14.dp Iris-tinted glass (#2B2833 dark / #EEEAF9 light)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            val bubbleShape = RoundedCornerShape(
                topStart = 14.dp,
                topEnd = 14.dp,
                bottomStart = 14.dp,
                bottomEnd = 4.dp
            )
            Column(
                Modifier
                    .widthIn(max = 316.dp)
                    .clip(bubbleShape)
                    .background(palette.userBubble)
                    .border(1.dp, palette.userBubbleBorder, bubbleShape)
                    .padding(horizontal = 13.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Text(
                    task.originalPrompt,
                    color = palette.textBright,
                    fontSize = 14.sp,
                    lineHeight = 20.sp
                )
                val attTag = if (task.attachments.isNotEmpty()) " · 附带 ${task.attachments.size} 项材料" else ""
                Text(
                    "${task.sourceSurface}$attTag",
                    color = palette.textTertiary,
                    fontSize = 10.5.sp,
                    style = NumStyle
                )
            }
        }

        // Assistant Turn Card — 16.dp PulseCard (#252524 + 1.dp hairline border)
        PulseCard(
            palette = palette,
            borderColor = cardBorderColor,
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp)
        ) {
            // Turn Header Row
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                PulseStatusDot(color = statusColor, active = task.status.isActive, size = 6.5.dp)
                val execTitle = task.routingDecision?.targetExecutor ?: "Jarvis"
                Text(
                    "Jarvis · $execTitle",
                    color = palette.textBright,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                val orchMode = task.routingDecision?.orchestrationMode
                if (!orchMode.isNullOrBlank() && orchMode != "none") {
                    val (modeLabel, modeColor) = when (orchMode) {
                        "local" -> "@本地" to palette.statusNominal
                        "blind_compare" -> "@双盲" to palette.brandOrchid
                        "review" -> "@评审" to palette.brandIris
                        else -> orchMode to palette.accentPrimary
                    }
                    PulseSemanticBadge(label = modeLabel, color = modeColor, showDot = false)
                }
                val durText = if (task.quotaUsage.durationMs > 0) {
                    String.format(Locale.US, " · %.1fs", task.quotaUsage.durationMs / 1000.0)
                } else ""
                PulseSemanticBadge(
                    label = "${task.status.label}$durText",
                    color = statusColor,
                    showDot = false
                )
            }

            // Cloud Egress Disclosure Banner
            task.routingDecision?.cloudEgress?.disclosureBanner?.let { banner ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.statusCaution.copy(alpha = 0.12f))
                        .border(1.dp, palette.statusCaution.copy(alpha = 0.34f), RoundedCornerShape(10.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        banner,
                        color = palette.statusCaution,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        lineHeight = 16.sp
                    )
                }
            }

            // Active Streaming (Isolated Leaf Composable) vs Completed Structured Content
            if (task.status.isActive) {
                StreamingTurnBody(
                    client = streamClient,
                    taskId = task.taskId,
                    palette = palette
                )
            } else {
                task.summaryMarkdown?.takeIf { it.isNotBlank() }?.let { md ->
                    val blocks = remember(task.taskId, md) { parseAssistantContentBlocks(md) }
                    for (block in blocks) {
                        when (block) {
                            is JarvisContentBlock.TextBlock -> {
                                Text(
                                    block.text,
                                    color = palette.textPrimary,
                                    fontSize = 14.sp,
                                    lineHeight = 21.sp
                                )
                            }
                            is JarvisContentBlock.CodeBlock -> {
                                PulseCodeBlockCard(
                                    language = block.language,
                                    code = block.code,
                                    palette = palette,
                                    onCopy = { onCopyText("代码", block.code) }
                                )
                            }
                            is JarvisContentBlock.SvgBlock -> {
                                PulseSvgArtifactCard(
                                    index = block.index,
                                    svg = block.svg,
                                    isSourceExpanded = isSvgSourceExpanded,
                                    palette = palette,
                                    onToggleSource = onToggleSvgSource,
                                    onCopy = { onCopyText("SVG", block.svg) }
                                )
                            }
                        }
                    }
                }
            }

            // Orchestration Transparent Summary
            task.orchestrationView?.let { ov ->
                val ovBorder = if (ov.mode == "local") palette.statusNominal.copy(alpha = 0.36f) else palette.border
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(palette.surfaceSubtle)
                        .border(1.dp, ovBorder, RoundedCornerShape(12.dp))
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    Text(
                        ov.isolationBadgeText,
                        color = if (ov.mode == "local") palette.statusNominal else palette.brandOrchid,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    for (part in ov.participants) {
                        val pColor = when (part.status) {
                            JarvisTaskStatus.FAILED -> palette.statusDanger
                            JarvisTaskStatus.COMPLETED -> palette.statusNominal
                            else -> palette.streamingCyan
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            PulseStatusDot(color = pColor, active = part.status.isActive, size = 5.5.dp)
                            Text(
                                "${part.role} (${part.executorId}) [${part.status.label}] · ${part.durationMs}ms",
                                color = if (part.status == JarvisTaskStatus.FAILED) palette.statusDanger else palette.textSecondary,
                                fontSize = 11.5.sp,
                                style = NumStyle
                            )
                        }
                    }
                    if (ov.consensusPoints.isNotEmpty()) {
                        Text(
                            "共识：${ov.consensusPoints.joinToString("；")}",
                            color = palette.textPrimary,
                            fontSize = 12.sp,
                            lineHeight = 17.sp
                        )
                    }
                    if (ov.fallbackState.degraded) {
                        Text(ov.fallbackState.statusBanner, color = palette.statusCaution, fontSize = 11.5.sp)
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            PulseActionPill("重试失败方", palette, accent = palette.accentPrimary, tinted = true) {
                                onOrchAction("retry_failed", null)
                            }
                            val fb = ov.fallbackState.fallbackExecutor ?: "claude"
                            PulseActionPill("换替补 $fb", palette) {
                                onOrchAction("switch_fallback", fb)
                            }
                            PulseActionPill("继续汇总", palette, accent = palette.statusNominal, tinted = true) {
                                onOrchAction("continue_partial", null)
                            }
                        }
                    }
                    if (!rawOutputs.isNullOrEmpty()) {
                        HorizontalDivider(color = palette.border)
                        for (item in rawOutputs) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(palette.deepWell)
                                    .border(1.dp, palette.border, RoundedCornerShape(10.dp))
                                    .padding(8.dp),
                                verticalArrangement = Arrangement.spacedBy(3.dp)
                            ) {
                                Text(
                                    "${item.role} (${item.executorId})",
                                    color = palette.textBright,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Text(
                                    item.content.take(900),
                                    color = palette.textSecondary,
                                    fontSize = 11.5.sp,
                                    lineHeight = 16.sp
                                )
                            }
                        }
                    }
                }
            }

            // L2 / L3 Approval Confirmation Card (#F57A57 tinted glass card)
            if (task.status == JarvisTaskStatus.AWAITING_CONFIRMATION && task.pendingConfirmation != null) {
                val pc = task.pendingConfirmation
                val cardShape = RoundedCornerShape(12.dp)
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(cardShape)
                        .background(palette.statusApproval.copy(alpha = if (palette.isDark) 0.14f else 0.10f))
                        .border(1.dp, palette.statusApproval.copy(alpha = 0.48f), cardShape)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(7.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        PulseStatusDot(color = palette.statusApproval, active = true, size = 7.dp)
                        Text(
                            "[${pc.riskLevel}] 高风险动作挂起待确认 · 超时默认拒绝",
                            color = palette.statusApproval,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                    Text(
                        pc.actionScope.summary,
                        color = palette.textBright,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp
                    )
                    if (pc.actionScope.targets.isNotEmpty()) {
                        Text(
                            "涉及对象：${pc.actionScope.targets.joinToString("、")}",
                            color = palette.textSecondary,
                            fontSize = 11.5.sp
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        PulseActionPill(
                            text = "允许执行",
                            palette = palette,
                            accent = palette.statusNominal,
                            tinted = true,
                            onClick = { onConfirm("approve") }
                        )
                        PulseActionPill(
                            text = "拒绝并取消",
                            palette = palette,
                            accent = palette.statusDanger,
                            tinted = true,
                            onClick = { onConfirm("reject") }
                        )
                    }
                }
            }

            // Failure Card + Retry Capsules
            if (task.status == JarvisTaskStatus.FAILED && task.failureInfo != null) {
                val fi = task.failureInfo
                val failShape = RoundedCornerShape(12.dp)
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(failShape)
                        .background(palette.statusDanger.copy(alpha = if (palette.isDark) 0.11f else 0.08f))
                        .border(1.dp, palette.statusDanger.copy(alpha = 0.38f), failShape)
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        "未能完成 [${fi.code}]：${fi.reasonText}",
                        color = palette.statusDanger,
                        fontSize = 12.sp,
                        lineHeight = 17.sp
                    )
                    if (fi.retryOptions.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            for (opt in fi.retryOptions.take(3)) {
                                PulseActionPill(
                                    text = opt.label,
                                    palette = palette,
                                    accent = palette.accentPrimary,
                                    tinted = false,
                                    onClick = { onRetry(opt.actionId, opt.targetExecutor) }
                                )
                            }
                        }
                    }
                }
            }

            // Inline Footer Actions
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                if (task.status.isActive) {
                    PulseActionPill("停止", palette, accent = palette.statusDanger, tinted = true, onClick = onCancel)
                }
                if (!task.summaryMarkdown.isNullOrBlank()) {
                    PulseActionPill("复制回复", palette) { onCopyText("回复", task.summaryMarkdown) }
                }
                if (task.orchestrationView?.rawOutputsExpandable == true) {
                    PulseActionPill(if (rawOutputs != null) "折叠原文" else "查看原文", palette, onClick = onToggleRawOutputs)
                }
                if (task.orchestrationView?.mode == "review" && task.status == JarvisTaskStatus.COMPLETED) {
                    PulseActionPill("打回修订", palette, accent = palette.brandIris, tinted = true) {
                        onOrchAction("revise_draft", null)
                    }
                }
                if (!task.reversibleSnapshotId.isNullOrBlank()) {
                    PulseActionPill("撤回移动", palette, accent = palette.statusCaution, tinted = true, onClick = onRollback)
                }
                if (task.status != JarvisTaskStatus.COMPLETED && task.status != JarvisTaskStatus.CANCELLED) {
                    val target = if (task.routingDecision?.targetExecutor == "dsh") "codex" else "dsh"
                    PulseActionPill(if (target == "dsh") "改派本地" else "改派 Codex", palette) {
                        onReroute(target)
                    }
                }
            }
        }
    }
}

@Composable
private fun PulseCodeBlockCard(
    language: String,
    code: String,
    palette: PulsePalette,
    onCopy: () -> Unit
) {
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1600)
            copied = false
        }
    }
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.deepWell)
            .border(1.dp, palette.border, shape)
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(palette.codeHeader)
                .padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                language.uppercase(Locale.US),
                color = palette.textSecondary,
                fontSize = 10.5.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 0.6.sp,
                modifier = Modifier.weight(1f)
            )
            PulseActionPill(
                text = if (copied) "已复制" else "复制代码",
                palette = palette,
                accent = if (copied) palette.statusNominal else null,
                tinted = copied,
                onClick = {
                    copied = true
                    onCopy()
                }
            )
        }
        HorizontalDivider(color = palette.border, thickness = 1.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 10.dp)
        ) {
            Text(
                code.take(2800),
                color = palette.textPrimary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
                fontFamily = FontFamily.Monospace
            )
        }
    }
}

@Composable
private fun PulseSvgArtifactCard(
    index: Int,
    svg: String,
    isSourceExpanded: Boolean,
    palette: PulsePalette,
    onToggleSource: () -> Unit,
    onCopy: () -> Unit
) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.deepWell)
            .border(1.dp, palette.brandOrchid.copy(alpha = 0.34f), shape)
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(palette.codeHeader)
                .padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseSemanticBadge(label = "SVG", color = palette.brandOrchid, showDot = false)
            Text(
                "矢量产物 #$index (${svg.length} 字符)",
                color = palette.textBright,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
                style = NumStyle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            PulseActionPill(
                text = if (isSourceExpanded) "收起" else "源码",
                palette = palette,
                onClick = onToggleSource
            )
            PulseActionPill(
                text = "复制",
                palette = palette,
                accent = palette.brandOrchid,
                tinted = true,
                onClick = onCopy
            )
        }
        if (isSourceExpanded) {
            HorizontalDivider(color = palette.border, thickness = 1.dp)
            Box(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 10.dp)
            ) {
                Text(
                    svg.take(2800),
                    color = palette.textSecondary,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    fontFamily = FontFamily.Monospace
                )
            }
        }
    }
}

@Composable
private fun PulseWelcomeHeroCard(
    palette: PulsePalette,
    onSelectQuickPrompt: (String) -> Unit
) {
    PulseCard(
        palette = palette,
        contentPadding = PaddingValues(18.dp)
    ) {
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                PulseJarvisEmblem(size = 46.dp)
                Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        "有什么可以帮你？",
                        color = palette.textBright,
                        fontSize = 19.sp,
                        fontWeight = FontWeight.SemiBold,
                        letterSpacing = (-0.3).sp
                    )
                    Text(
                        "直接输入、语音口述或拍照提问，支持多代理协作与本地零上云。",
                        color = palette.textSecondary,
                        fontSize = 12.sp,
                        lineHeight = 17.sp
                    )
                }
            }

            // 2×3 Scannable Pulse Quick Starter Grid
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (rowChips in QUICK_CHIPS.chunked(2)) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        for (chip in rowChips) {
                            val accent = chip.accentSelector(palette)
                            val interaction = remember { MutableInteractionSource() }
                            val tileShape = RoundedCornerShape(12.dp)
                            Column(
                                Modifier
                                    .weight(1f)
                                    .pressScale(interaction, 0.97f)
                                    .clip(tileShape)
                                    .background(palette.surfaceSubtle)
                                    .border(1.dp, palette.border, tileShape)
                                    .clickable(
                                        interactionSource = interaction,
                                        indication = LocalIndication.current,
                                        role = Role.Button
                                    ) { onSelectQuickPrompt(chip.insertText) }
                                    .padding(horizontal = 11.dp, vertical = 9.dp),
                                verticalArrangement = Arrangement.spacedBy(3.dp)
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    PulseStatusDot(color = accent, active = false, size = 6.dp)
                                    Text(
                                        chip.label,
                                        color = palette.textBright,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1
                                    )
                                }
                                Text(
                                    chip.subtitle,
                                    color = palette.textSecondary,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PulseComposerDock(
    prompt: String,
    onPromptChange: (String) -> Unit,
    pendingAttachments: List<JarvisLocalAttachment>,
    onRemoveAttachment: (String) -> Unit,
    onSelectQuickChip: (String) -> Unit,
    onSwitchLocalPrivacy: () -> Unit,
    onCamera: () -> Unit,
    onGallery: () -> Unit,
    onVoice: () -> Unit,
    onSubmit: () -> Unit,
    canSubmit: Boolean,
    submitting: Boolean,
    palette: PulsePalette
) {
    var focused by remember { mutableStateOf(false) }
    val dockShape = RoundedCornerShape(16.dp)
    val dockBorder by animateColorAsState(
        targetValue = if (focused) palette.accentPrimary.copy(alpha = 0.58f) else palette.borderStrong,
        animationSpec = motion(150),
        label = "composerBorder"
    )

    Column(
        Modifier
            .fillMaxWidth()
            .clip(dockShape)
            .background(palette.surfaceSubtle)
            .border(1.dp, dockBorder, dockShape)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        // Quick Mode Capsules
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            val trimmedStart = prompt.trimStart()
            for (chip in QUICK_CHIPS) {
                val active = chip.insertText.endsWith(" ") && trimmedStart.startsWith(chip.insertText.trimEnd())
                val accent = chip.accentSelector(palette)
                PulseActionPill(
                    text = chip.label,
                    palette = palette,
                    accent = if (active) accent else null,
                    tinted = active,
                    dotColor = accent,
                    onClick = { onSelectQuickChip(chip.insertText) }
                )
            }
        }

        // Pending Attachments + Zero-Cloud Privacy Banner
        if (pendingAttachments.isNotEmpty()) {
            val isLocal = prompt.trimStart().startsWith("@本地") || prompt.trimStart().startsWith("/local")
            Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    for (att in pendingAttachments) {
                        val kb = (att.sizeBytes / 1024L).coerceAtLeast(1L)
                        PulseActionPill(
                            text = "${att.filename.take(16)} (${kb}KB · 已剥EXIF) ×",
                            palette = palette,
                            accent = palette.brandIris,
                            tinted = true,
                            onClick = { onRemoveAttachment(att.id) }
                        )
                    }
                }
                if (!isLocal) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            "图片已隔离，发往云端前会显式标注",
                            color = palette.statusCaution,
                            fontSize = 11.sp,
                            modifier = Modifier.weight(1f)
                        )
                        PulseActionPill(
                            text = "改用 @本地",
                            palette = palette,
                            accent = palette.statusNominal,
                            tinted = true,
                            onClick = onSwitchLocalPrivacy
                        )
                    }
                } else {
                    Text(
                        "本地隐私模式 · 0 数据上云",
                        color = palette.statusNominal,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }

        // Recessed #141413 Input Well
        val inputShape = RoundedCornerShape(12.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(inputShape)
                .background(palette.deepWell)
                .border(1.dp, palette.border, inputShape)
                .padding(horizontal = 12.dp, vertical = 10.dp)
        ) {
            if (prompt.isEmpty()) {
                Text(
                    "继续追问，或拍张图 / 口述直接问…",
                    color = palette.placeholder,
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            BasicTextField(
                value = prompt,
                onValueChange = onPromptChange,
                textStyle = TextStyle(
                    color = palette.textBright,
                    fontSize = 14.sp,
                    lineHeight = 20.sp
                ),
                cursorBrush = SolidColor(palette.accentPrimary),
                maxLines = 4,
                modifier = Modifier
                    .fillMaxWidth()
                    .onFocusChanged { focused = it.isFocused }
            )
        }

        // Media Tool Pills + Capsule #52A6F5 Send Button
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseActionPill("拍照", palette, icon = UiIcons.CameraAlt, onClick = onCamera)
            PulseActionPill("相册", palette, icon = UiIcons.Image, onClick = onGallery)
            PulseVoicePill(palette = palette, onClick = onVoice)
            Spacer(Modifier.weight(1f))
            PulseSendCapsuleButton(
                enabled = canSubmit,
                loading = submitting,
                palette = palette,
                onClick = onSubmit
            )
        }
    }
}

/**
 * Custom Jetpack Compose Canvas Pulse Jarvis Emblem:
 * Matte anodized obsidian squircle + recessed Iris->Orchid->Rose->Amber diagonal Liquid Glass bezel +
 * ordered 4×4 Bayer halftone dither dot matrix + crisp geometric 4-point Jarvis astroid spark.
 */
@Composable
private fun PulseJarvisEmblem(
    size: Dp,
    modifier: Modifier = Modifier
) {
    Canvas(modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val minDim = minOf(w, h)
        val outerR = minDim * 0.25f

        // 1. Matte anodized obsidian outer squircle housing
        drawRoundRect(
            brush = Brush.verticalGradient(
                colors = listOf(
                    Color(0xFF3A3A38),
                    Color(0xFF181817),
                    Color(0xFF0A0A09)
                )
            ),
            topLeft = Offset.Zero,
            size = Size(w, h),
            cornerRadius = CornerRadius(outerR, outerR)
        )
        // Outer specular rim
        drawRoundRect(
            brush = Brush.verticalGradient(
                colors = listOf(Color(0x3DFFFFFF), Color(0x0AFFFFFF))
            ),
            topLeft = Offset(0.5f, 0.5f),
            size = Size(w - 1f, h - 1f),
            cornerRadius = CornerRadius(outerR, outerR),
            style = Stroke(width = 1.dp.toPx().coerceAtLeast(1f))
        )

        // 2. Recessed Liquid Glass diagonal Iris -> Orchid -> Rose -> Coral -> Warm Amber bezel
        val inset = minDim * 0.14f
        val innerSize = Size(w - inset * 2f, h - inset * 2f)
        val innerR = innerSize.minDimension * 0.24f
        val glassBrush = Brush.linearGradient(
            colors = listOf(
                Color(0xFF9473F0), // Iris Violet
                Color(0xFFAC7AE3), // Lavender Orchid
                Color(0xFFDE95A0), // Rose
                Color(0xFFF0A456), // Coral
                Color(0xFFE39545)  // Warm Amber
            ),
            start = Offset(inset, inset),
            end = Offset(w - inset, h - inset)
        )
        drawRoundRect(
            brush = glassBrush,
            topLeft = Offset(inset, inset),
            size = innerSize,
            cornerRadius = CornerRadius(innerR, innerR)
        )
        // Subtle dark obsidian recessed inner veil so Bayer dither dots & spark gleam cleanly
        val innerPath = Path().apply {
            addRoundRect(
                RoundRect(
                    rect = Rect(Offset(inset, inset), innerSize),
                    cornerRadius = CornerRadius(innerR, innerR)
                )
            )
        }
        clipPath(innerPath) {
            drawRect(
                color = Color(0x6E141413),
                topLeft = Offset(inset, inset),
                size = innerSize
            )

            // 3. Ordered 4×4 Bayer halftone dither dot matrix sweeping diagonally
            val cells = 8
            val stepX = innerSize.width / cells
            val stepY = innerSize.height / cells
            val maxRadius = minOf(stepX, stepY) * 0.42f
            for (gy in 0 until cells) {
                for (gx in 0 until cells) {
                    val diag = ((gx + gy).toFloat() / ((cells - 1) * 2f)).coerceIn(0f, 1f)
                    val threshold = (BAYER_4X4[(gy and 3) * 4 + (gx and 3)] + 0.5f) / 16f
                    // Modulate density smoothly along diagonal with Bayer ordering
                    val ramp = 0.22f + diag * 0.72f
                    if (ramp > threshold) {
                        val dotColor = when {
                            diag < 0.5f -> lerp(Color(0xFF997DEB), Color(0xFFDE95A0), diag * 2f)
                            else -> lerp(Color(0xFFDE95A0), Color(0xFFFA9C4A), (diag - 0.5f) * 2f)
                        }
                        val cx = inset + (gx + 0.5f) * stepX
                        val cy = inset + (gy + 0.5f) * stepY
                        val radius = maxRadius * (0.55f + 0.45f * diag)
                        drawCircle(
                            color = dotColor.copy(alpha = 0.90f),
                            radius = radius,
                            center = Offset(cx, cy)
                        )
                    }
                }
            }
        }
        // Specular bezel stroke around glass core
        drawRoundRect(
            brush = Brush.linearGradient(
                colors = listOf(Color(0x70FFFFFF), Color(0x1CFFFFFF)),
                start = Offset(inset, inset),
                end = Offset(w - inset, h - inset)
            ),
            topLeft = Offset(inset, inset),
            size = innerSize,
            cornerRadius = CornerRadius(innerR, innerR),
            style = Stroke(width = 0.85.dp.toPx().coerceAtLeast(0.8f))
        )

        // 4. Crisp Geometric 4-Point Jarvis Astroid Spark at Optical Center
        val cx = w / 2f
        val cy = h / 2f
        val sr = innerSize.minDimension * 0.36f
        val pinch = sr * 0.17f
        val sparkPath = Path().apply {
            moveTo(cx, cy - sr)
            cubicTo(cx + pinch, cy - pinch, cx + pinch, cy - pinch, cx + sr, cy)
            cubicTo(cx + pinch, cy + pinch, cx + pinch, cy + pinch, cx, cy + sr)
            cubicTo(cx - pinch, cy + pinch, cx - pinch, cy + pinch, cx - sr, cy)
            cubicTo(cx - pinch, cy - pinch, cx - pinch, cy - pinch, cx, cy - sr)
            close()
        }
        // Soft radial bloom behind spark
        drawCircle(
            brush = Brush.radialGradient(
                colors = listOf(Color(0x47FFFFFF), Color.Transparent),
                center = Offset(cx, cy),
                radius = sr * 1.15f
            ),
            radius = sr * 1.15f,
            center = Offset(cx, cy)
        )
        drawPath(path = sparkPath, color = Color(0xFAFFFFFF))
    }
}

/**
 * Custom Jetpack Compose Canvas Pulse Bayer Dither Quota Bar:
 * Renders an ordered 4×4 Bayer halftone fill inside a recessed obsidian capsule track.
 */
@Composable
private fun PulseDitherQuotaBar(
    remainingPct: Double,
    palette: PulsePalette,
    modifier: Modifier = Modifier
) {
    val fraction = (remainingPct / 100.0).toFloat().coerceIn(0f, 1f)
    val fillColor = when {
        remainingPct < 20.0 -> palette.statusDanger
        remainingPct < 50.0 -> palette.statusCaution
        else -> palette.statusNominal
    }
    val trackDotColor = if (palette.isDark) Color(0x14FFFFFF) else Color(0x18181817)

    Canvas(modifier) {
        val w = size.width
        val h = size.height
        if (w <= 0f || h <= 0f) return@Canvas
        val r = h / 2f
        val clipTrack = Path().apply {
            addRoundRect(RoundRect(Rect(Offset.Zero, size), CornerRadius(r, r)))
        }
        drawRoundRect(
            color = palette.deepWell,
            topLeft = Offset.Zero,
            size = size,
            cornerRadius = CornerRadius(r, r)
        )
        clipPath(clipTrack) {
            val pitch = (h / 3.2f).coerceAtLeast(2.dp.toPx())
            val dotRadius = pitch * 0.36f
            val cols = (w / pitch).toInt().coerceAtLeast(1)
            val rows = (h / pitch).toInt().coerceAtLeast(1)
            val solidEnd = (fraction - 0.14f).coerceAtLeast(0f)
            val fadeEnd = (fraction + 0.04f).coerceAtMost(1f)
            for (row in 0 until rows) {
                val cy = (row + 0.5f) * (h / rows)
                for (col in 0 until cols) {
                    val cx = (col + 0.5f) * (w / cols)
                    val xNorm = (col + 0.5f) / cols
                    val threshold = (BAYER_4X4[(row and 3) * 4 + (col and 3)] + 0.5f) / 16f
                    val intensity = when {
                        fraction <= 0.001f -> 0f
                        xNorm <= solidEnd -> 1f
                        xNorm <= fadeEnd -> ((fadeEnd - xNorm) / (fadeEnd - solidEnd).coerceAtLeast(0.01f)).coerceIn(0f, 1f)
                        else -> 0f
                    }
                    if (intensity > threshold) {
                        val alpha = 0.72f + 0.28f * intensity
                        drawCircle(
                            color = fillColor.copy(alpha = alpha),
                            radius = dotRadius,
                            center = Offset(cx, cy)
                        )
                    } else if (((row + col) and 1) == 0) {
                        drawCircle(
                            color = trackDotColor,
                            radius = dotRadius * 0.7f,
                            center = Offset(cx, cy)
                        )
                    }
                }
            }
        }
        drawRoundRect(
            color = palette.border,
            topLeft = Offset.Zero,
            size = size,
            cornerRadius = CornerRadius(r, r),
            style = Stroke(width = 0.75.dp.toPx())
        )
    }
}

@Composable
private fun PulseCard(
    palette: PulsePalette,
    modifier: Modifier = Modifier,
    borderColor: Color = palette.border,
    contentPadding: PaddingValues = PaddingValues(14.dp),
    content: @Composable ColumnScope.() -> Unit
) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.card)
            .drawWithContent {
                drawContent()
                // Subtle Pulse top 0.5dp inner specular highlight
                drawLine(
                    brush = Brush.horizontalGradient(
                        colors = listOf(Color.Transparent, palette.specularTop, Color.Transparent)
                    ),
                    start = Offset(16.dp.toPx(), 0.75.dp.toPx()),
                    end = Offset(size.width - 16.dp.toPx(), 0.75.dp.toPx()),
                    strokeWidth = 0.75.dp.toPx()
                )
            }
            .border(1.dp, borderColor, shape)
            .padding(contentPadding),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        content = content
    )
}

@Composable
private fun PulseStatusDot(
    color: Color,
    active: Boolean,
    size: Dp = 6.5.dp
) {
    Canvas(Modifier.size(if (active) size + 4.dp else size)) {
        val c = Offset(this.size.width / 2f, this.size.height / 2f)
        val r = size.toPx() / 2f
        if (active) {
            drawCircle(color = color.copy(alpha = 0.28f), radius = r * 1.65f, center = c)
        }
        drawCircle(color = color, radius = r, center = c)
    }
}

@Composable
private fun PulseSemanticBadge(
    label: String,
    color: Color,
    showDot: Boolean = false,
    activeGlow: Boolean = false
) {
    val shape = RoundedCornerShape(999.dp)
    Row(
        Modifier
            .clip(shape)
            .background(color.copy(alpha = 0.14f))
            .border(1.dp, color.copy(alpha = 0.34f), shape)
            .padding(horizontal = 7.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        if (showDot) {
            PulseStatusDot(color = color, active = activeGlow, size = 5.5.dp)
        }
        Text(
            label,
            color = color,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.SemiBold,
            style = NumStyle,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
private fun PulseConversationPill(
    label: String,
    selected: Boolean,
    dotColor: Color?,
    tailCount: Int?,
    palette: PulsePalette,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(999.dp)
    val interaction = remember { MutableInteractionSource() }
    val bg by animateColorAsState(
        targetValue = if (selected) palette.elevated else palette.controlRest,
        animationSpec = motion(150),
        label = "convPillBg"
    )
    val border by animateColorAsState(
        targetValue = if (selected) palette.accentPrimary.copy(alpha = 0.50f) else palette.border,
        animationSpec = motion(150),
        label = "convPillBorder"
    )
    val fg by animateColorAsState(
        targetValue = if (selected) palette.textBright else palette.textSecondary,
        animationSpec = motion(150),
        label = "convPillFg"
    )
    Row(
        Modifier
            .pressScale(interaction, 0.96f)
            .clip(shape)
            .background(bg)
            .border(1.dp, border, shape)
            .clickable(interaction, LocalIndication.current, role = Role.Tab, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        if (dotColor != null) {
            PulseStatusDot(color = dotColor, active = false, size = 5.5.dp)
        }
        Text(
            label,
            color = fg,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis
        )
        if (tailCount != null) {
            Text(
                "$tailCount",
                color = palette.textTertiary,
                fontSize = 10.5.sp,
                style = NumStyle,
                maxLines = 1,
                softWrap = false
            )
        }
    }
}

@Composable
private fun PulseActionPill(
    text: String,
    palette: PulsePalette,
    accent: Color? = null,
    tinted: Boolean = false,
    icon: ImageVector? = null,
    dotColor: Color? = null,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(999.dp)
    val interaction = remember { MutableInteractionSource() }
    val bg = when {
        tinted && accent != null -> accent.copy(alpha = 0.14f)
        else -> palette.controlRest
    }
    val border = when {
        tinted && accent != null -> accent.copy(alpha = 0.36f)
        accent != null -> accent.copy(alpha = 0.28f)
        else -> palette.border
    }
    val fg = when {
        accent != null -> accent
        else -> palette.textPrimary
    }
    Row(
        Modifier
            .pressScale(interaction, 0.96f)
            .clip(shape)
            .background(bg)
            .border(1.dp, border, shape)
            .clickable(interaction, LocalIndication.current, role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        if (dotColor != null) {
            PulseStatusDot(color = dotColor, active = false, size = 5.dp)
        }
        if (icon != null) {
            InlineIcon(icon, fg, size = 13.dp)
        }
        Text(
            text,
            color = fg,
            fontSize = 11.5.sp,
            fontWeight = if (tinted) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
private fun PulseVoicePill(
    palette: PulsePalette,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(999.dp)
    val interaction = remember { MutableInteractionSource() }
    Row(
        Modifier
            .pressScale(interaction, 0.96f)
            .clip(shape)
            .background(palette.controlRest)
            .border(1.dp, palette.border, shape)
            .clickable(interaction, LocalIndication.current, role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        Canvas(Modifier.size(13.dp)) {
            val c = palette.textPrimary
            val sw = 1.4.dp.toPx()
            val w = size.width
            val h = size.height
            drawRoundRect(
                color = c,
                topLeft = Offset(w * 0.34f, h * 0.12f),
                size = Size(w * 0.32f, h * 0.46f),
                cornerRadius = CornerRadius(w * 0.16f, w * 0.16f),
                style = Stroke(width = sw)
            )
            drawArc(
                color = c,
                startAngle = 0f,
                sweepAngle = 180f,
                useCenter = false,
                topLeft = Offset(w * 0.20f, h * 0.24f),
                size = Size(w * 0.60f, h * 0.48f),
                style = Stroke(width = sw, cap = StrokeCap.Round)
            )
            drawLine(
                color = c,
                start = Offset(w * 0.50f, h * 0.72f),
                end = Offset(w * 0.50f, h * 0.90f),
                strokeWidth = sw,
                cap = StrokeCap.Round
            )
        }
        Text(
            "语音",
            color = palette.textPrimary,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
private fun PulseSendCapsuleButton(
    enabled: Boolean,
    loading: Boolean,
    palette: PulsePalette,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(999.dp)
    val interaction = remember { MutableInteractionSource() }
    Box(
        Modifier
            .pressScale(interaction, 0.95f)
            .alpha(if (enabled) 1f else 0.40f)
            .clip(shape)
            .background(palette.accentPrimary)
            .clickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                enabled = enabled && !loading,
                role = Role.Button,
                onClick = onClick
            )
            .defaultMinSize(minHeight = 32.dp)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(15.dp),
                color = palette.onAccentPrimary,
                strokeWidth = 2.dp
            )
        } else {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                Text(
                    "发送",
                    color = palette.onAccentPrimary,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false
                )
                Canvas(Modifier.size(11.dp)) {
                    val sw = 1.6.dp.toPx()
                    val cx = size.width * 0.5f
                    drawLine(
                        color = palette.onAccentPrimary,
                        start = Offset(cx, size.height * 0.85f),
                        end = Offset(cx, size.height * 0.18f),
                        strokeWidth = sw,
                        cap = StrokeCap.Round
                    )
                    drawLine(
                        color = palette.onAccentPrimary,
                        start = Offset(size.width * 0.22f, size.height * 0.45f),
                        end = Offset(cx, size.height * 0.16f),
                        strokeWidth = sw,
                        cap = StrokeCap.Round
                    )
                    drawLine(
                        color = palette.onAccentPrimary,
                        start = Offset(size.width * 0.78f, size.height * 0.45f),
                        end = Offset(cx, size.height * 0.16f),
                        strokeWidth = sw,
                        cap = StrokeCap.Round
                    )
                }
            }
        }
    }
}
