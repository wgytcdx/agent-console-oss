package local.agentconsole

import android.app.Activity
import android.content.Intent
import android.net.Uri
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
import java.net.URI
import java.util.Locale
import java.util.UUID

internal fun isSafeExternalHttpUrl(rawUrl: String): Boolean {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return false
    val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return false
    val scheme = parsed.scheme?.lowercase(Locale.US) ?: return false
    return (scheme == "http" || scheme == "https") && !parsed.host.isNullOrBlank()
}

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
    QuickChipSpec("控制台目前什么状态", "工作区状态", "毫秒级 Git / 守护进程体检") { it.streamingCyan },
    QuickChipSpec("帮我看下知乎的热搜榜", "知乎热榜", "实时热榜卡片与追问解读") { it.statusCaution },
    QuickChipSpec("帮我下载一部电影《沙丘2》", "媒体下载", "落盘 ~/Movies 实时进度") { it.accentPrimary },
    QuickChipSpec("@双盲 ", "双盲", "双模型独立盲评") { it.brandOrchid },
    QuickChipSpec("@深度 ", "深度", "复杂任务深度代理") { it.brandIris },
    QuickChipSpec("@本地 ", JARVIS_LOCAL_HONEST_LABEL, "零数据上云 · 断网可用") { it.statusNominal }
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
    memoryCandidatesTick: Int = 0,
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
    var selectedModel by rememberSaveable { mutableStateOf(JARVIS_DEFAULT_MODEL) }
    var manualExecutor by rememberSaveable { mutableStateOf("") }
    var activeConversationId by rememberSaveable { mutableStateOf<String?>(null) }
    var isDraftNewConversation by rememberSaveable { mutableStateOf(false) }
    var filterStatus by rememberSaveable { mutableStateOf("all") }
    var pendingAttachments by remember { mutableStateOf<List<JarvisLocalAttachment>>(emptyList()) }
    var submitting by remember { mutableStateOf(false) }
    var showWakeGuide by rememberSaveable { mutableStateOf(false) }
    var showMemoryCandidates by rememberSaveable { mutableStateOf(false) }
    var memoryCandidates by remember { mutableStateOf<List<JarvisMemoryCandidateItem>>(emptyList()) }
    var localCandidateRefreshSeq by remember { mutableIntStateOf(0) }
    var busyCandidateId by remember { mutableStateOf<String?>(null) }
    var overlayActive by remember { mutableStateOf(false) }
    var cameraTempFile by remember { mutableStateOf<File?>(null) }
    var loadingConversationId by remember { mutableStateOf<String?>(null) }
    val expandedOutputs = remember { mutableStateMapOf<String, List<JarvisRawOutputItem>>() }
    val expandedSvgTasks = remember { mutableStateMapOf<String, Boolean>() }
    val resolvedCandidateStatuses = remember { mutableStateMapOf<String, String>() }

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

    LaunchedEffect(client, memoryCandidatesTick, localCandidateRefreshSeq) {
        val c = client ?: return@LaunchedEffect
        runCatching { c.fetchMemoryCandidates(limit = 50) }
            .onSuccess { items -> memoryCandidates = items }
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
        if (!ok || file == null || !file.exists()) {
            runCatching { file?.delete() }
            return@rememberLauncherForActivityResult
        }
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

    fun selectModelOption(modelId: String) {
        selectedModel = modelId
        if (modelId == JARVIS_LOCAL_MODEL_ID) {
            if (!prompt.trimStart().startsWith("@本地")) {
                prompt = if (prompt.isBlank()) "@本地 " else "@本地 ${prompt.trimStart()}"
            }
        } else if (prompt.trimStart().startsWith("@本地 ")) {
            prompt = prompt.trimStart().removePrefix("@本地 ")
        } else if (prompt.trim() == "@本地") {
            prompt = ""
        }
    }

    fun applyQuickChip(insertText: String) {
        if (insertText.trim() == "@本地") {
            selectedModel = JARVIS_LOCAL_MODEL_ID
        }
        prompt = if (insertText.endsWith(" ")) {
            insertText + prompt
                .removePrefix("@双盲 ")
                .removePrefix("@评审 ")
                .removePrefix("@深度 ")
                .removePrefix("@本地 ")
        } else insertText
    }

    fun submitPromptText(rawText: String, clearDraft: Boolean) {
        val c = client ?: run { latestOnNotify("请先在设置中配对 Hub 或中继"); return }
        val text = rawText.trim().ifBlank {
            if (clearDraft && pendingAttachments.isNotEmpty()) "请分析这张图片并给出关键结论" else ""
        }
        if (text.isBlank()) {
            latestOnNotify("请输入任务内容或先拍照/选图")
            return
        }
        val convId = activeConversationId ?: "conv-android-${UUID.randomUUID().toString().take(12)}"
        activeConversationId = convId
        isDraftNewConversation = false
        val atts = if (clearDraft) pendingAttachments else emptyList()
        val exec = manualExecutor.ifBlank { null }
        val chosenModel = selectedModel
        submitting = true
        scope.launch {
            runCatching {
                c.submitPrompt(
                    prompt = text,
                    manualExecutor = exec,
                    attachments = atts,
                    conversationId = convId,
                    preferredModel = chosenModel
                )
            }
                .onSuccess { task ->
                    if (clearDraft) {
                        prompt = ""
                        pendingAttachments = emptyList()
                    }
                    latestOnTaskMutated(task)
                    latestOnNotify("已派单至 ${task.selectedModel ?: task.routingDecision?.targetExecutor ?: "Jarvis"}")
                }
                .onFailure { err -> latestOnNotify(err.message ?: "提交任务失败") }
            submitting = false
        }
    }

    fun submitCurrent() {
        submitPromptText(prompt, clearDraft = true)
    }

    fun triggerCardFollowUp(followUpPrompt: String) {
        val clean = followUpPrompt.trim()
        if (clean.isEmpty()) return
        if (client != null && !submitting && !followUpPrompt.endsWith(" ")) {
            submitPromptText(clean, clearDraft = false)
        } else {
            prompt = followUpPrompt
        }
    }

    fun openExternalUrl(url: String) {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return
        if (!isSafeExternalHttpUrl(trimmed)) {
            latestOnNotify("已拦截非 HTTP/HTTPS 外部链接")
            return
        }
        runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(trimmed)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        }.onFailure {
            latestOnNotify("无法打开外部链接")
        }
    }

    fun handleConfirmMemoryCandidate(candidateId: String) {
        val c = client ?: run { latestOnNotify("尚未连接 Hub"); return }
        if (candidateId.isBlank() || busyCandidateId == candidateId) return
        busyCandidateId = candidateId
        scope.launch {
            runCatching { c.confirmMemoryCandidate(candidateId) }
                .onSuccess {
                    resolvedCandidateStatuses[candidateId] = "confirmed"
                    memoryCandidates = memoryCandidates.filterNot { it.id == candidateId }
                    latestOnNotify("候选记忆已确认入库")
                }
                .onFailure { err ->
                    latestOnNotify(err.message ?: "确认记忆失败")
                }
            if (busyCandidateId == candidateId) busyCandidateId = null
        }
    }

    fun handleRejectMemoryCandidate(candidateId: String) {
        val c = client ?: run { latestOnNotify("尚未连接 Hub"); return }
        if (candidateId.isBlank() || busyCandidateId == candidateId) return
        busyCandidateId = candidateId
        scope.launch {
            runCatching { c.rejectMemoryCandidate(candidateId) }
                .onSuccess {
                    resolvedCandidateStatuses[candidateId] = "rejected"
                    memoryCandidates = memoryCandidates.filterNot { it.id == candidateId }
                    latestOnNotify("已拒绝该候选记忆")
                }
                .onFailure { err ->
                    latestOnNotify(err.message ?: "拒绝候选记忆失败")
                }
            if (busyCandidateId == candidateId) busyCandidateId = null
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
                val candCount = memoryCandidates.size
                PulseActionPill(
                    text = if (candCount > 0) "记忆审批 ($candCount)" else "记忆审批",
                    palette = pulse,
                    accent = if (showMemoryCandidates || candCount > 0) pulse.brandIris else null,
                    tinted = showMemoryCandidates || candCount > 0,
                    onClick = {
                        showMemoryCandidates = !showMemoryCandidates
                        if (showMemoryCandidates) localCandidateRefreshSeq += 1
                    }
                )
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
                    onClick = {
                        localCandidateRefreshSeq += 1
                        onStateRefresh()
                    }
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

            if (showMemoryCandidates) {
                PulseMemoryCandidatesPanel(
                    candidates = memoryCandidates,
                    busyCandidateId = busyCandidateId,
                    palette = pulse,
                    onConfirm = ::handleConfirmMemoryCandidate,
                    onReject = ::handleRejectMemoryCandidate,
                    onRefresh = { localCandidateRefreshSeq += 1 }
                )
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
                        resolvedCandidateStatuses = resolvedCandidateStatuses,
                        onCopyText = onCopyTextStable,
                        onToggleSvgSource = onToggleSvg,
                        onToggleRawOutputs = onToggleRaw,
                        onCancel = onCancel,
                        onConfirm = onConfirm,
                        onRetry = onRetry,
                        onOrchAction = onOrchAction,
                        onRollback = onRollback,
                        onReroute = onReroute,
                        onFollowUpPrompt = ::triggerCardFollowUp,
                        onOpenExternalUrl = ::openExternalUrl,
                        onConfirmMemoryCandidate = ::handleConfirmMemoryCandidate,
                        onRejectMemoryCandidate = ::handleRejectMemoryCandidate
                    )
                }
            }
        }

        // 3. Pinned Pulse Bottom Composer Pill Dock (#212120, 16.dp radius, #52A6F5 capsule Send button)
        PulseComposerDock(
            prompt = prompt,
            onPromptChange = { prompt = it },
            selectedModel = selectedModel,
            onSelectModel = ::selectModelOption,
            pendingAttachments = pendingAttachments,
            onRemoveAttachment = { id ->
                pendingAttachments.find { it.id == id }?.let { att ->
                    if (att.cachedFile.parentFile?.name == "jarvis_shared") {
                        runCatching { att.cachedFile.delete() }
                    }
                }
                pendingAttachments = pendingAttachments.filterNot { it.id == id }
            },
            onSelectQuickChip = ::applyQuickChip,
            onSwitchLocalPrivacy = { selectModelOption(JARVIS_LOCAL_MODEL_ID) },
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
    fallbackCards: List<JarvisStructuredCard>,
    resolvedCandidateStatuses: Map<String, String>,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onConfirmTask: (String) -> Unit,
    onConfirmMemoryCandidate: (String) -> Unit,
    onRejectMemoryCandidate: (String) -> Unit
) {
    val streamFlow = remember(client, taskId) { client?.streamFlowFor(taskId) }
    val initialStream = remember(client, taskId) { client?.streamingState?.value?.get(taskId) }
    val liveStream by (streamFlow?.collectAsState(initial = initialStream)
        ?: remember(taskId) { mutableStateOf(null) })

    val activeCards = remember(fallbackCards, liveStream?.cards) {
        JarvisParser.mergeStructuredCards(fallbackCards, liveStream?.cards.orEmpty())
    }
    val participants = liveStream?.participants?.values.orEmpty()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (activeCards.isNotEmpty()) {
            PulseStructuredCardList(
                cards = activeCards,
                taskStatus = JarvisTaskStatus.RUNNING,
                resolvedCandidateStatuses = resolvedCandidateStatuses,
                palette = palette,
                onFollowUpPrompt = onFollowUpPrompt,
                onOpenExternalUrl = onOpenExternalUrl,
                onConfirmTask = onConfirmTask,
                onConfirmMemoryCandidate = onConfirmMemoryCandidate,
                onRejectMemoryCandidate = onRejectMemoryCandidate
            )
        }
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

private fun buildEffectiveTurnCards(task: JarvisTask): List<JarvisStructuredCard> {
    val base = task.structuredCards
    val pc = task.pendingConfirmation
    if (pc != null && base.none { it is JarvisStructuredCard.TieredApproval }) {
        val risk = pc.riskLevel.uppercase(Locale.US)
        val tier = if (risk == "L3" || pc.requiresHardwareSignature) 3 else 2
        val synthesizedStatus = when (task.status) {
            JarvisTaskStatus.AWAITING_CONFIRMATION -> "pending"
            JarvisTaskStatus.COMPLETED, JarvisTaskStatus.RUNNING, JarvisTaskStatus.ROUTED -> "approved"
            JarvisTaskStatus.CANCELLED, JarvisTaskStatus.FAILED -> "rejected"
            else -> "pending"
        }
        val synthesized = JarvisStructuredCard.TieredApproval(
            cardId = "pc-${pc.confirmationId.ifBlank { task.taskId }}",
            confirmationId = pc.confirmationId,
            taskId = task.taskId,
            stepId = pc.stepId,
            riskLevel = risk,
            tier = tier,
            title = if (tier >= 3) "L3 硬件指纹核身" else "L2 动作确认",
            summary = pc.actionScope.summary,
            capabilityId = pc.actionScope.capabilityId.takeIf { it.isNotBlank() },
            targets = pc.actionScope.targets,
            argv = pc.actionScope.argv,
            cwd = pc.actionScope.cwd,
            envHash = pc.actionScope.envHash,
            estimatedCostUsd = pc.actionScope.estimatedCostUsd,
            taintLevel = pc.taintLevel ?: task.taintLevel ?: "T0",
            requiresHardwareSignature = pc.requiresHardwareSignature || tier >= 3,
            challengeNonce = pc.challengeNonce,
            actionScopeSha256 = pc.actionScopeSha256.takeIf { it.isNotBlank() },
            expiresAt = pc.expiresAt.takeIf { it.isNotBlank() },
            expiresAtMs = pc.expiresAtMs,
            status = synthesizedStatus
        )
        return base + synthesized
    }
    return base
}

@Composable
private fun JarvisConversationTurnItem(
    task: JarvisTask,
    streamClient: JarvisClient?,
    palette: PulsePalette,
    rawOutputs: List<JarvisRawOutputItem>?,
    isSvgSourceExpanded: Boolean,
    resolvedCandidateStatuses: Map<String, String>,
    onCopyText: (label: String, text: String) -> Unit,
    onToggleSvgSource: () -> Unit,
    onToggleRawOutputs: () -> Unit,
    onCancel: () -> Unit,
    onConfirm: (String) -> Unit,
    onRetry: (String, String?) -> Unit,
    onOrchAction: (String, String?) -> Unit,
    onRollback: () -> Unit,
    onReroute: (String) -> Unit,
    onFollowUpPrompt: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onConfirmMemoryCandidate: (String) -> Unit,
    onRejectMemoryCandidate: (String) -> Unit
) {
    val effectiveCards = remember(task) { buildEffectiveTurnCards(task) }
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
                val execTitle = task.selectedModel?.substringAfterLast('/')
                    ?: task.routingDecision?.targetExecutor
                    ?: "Jarvis"
                Text(
                    "Jarvis · $execTitle",
                    color = palette.textBright,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                val taint = task.taintLevel?.uppercase(Locale.US)
                if (!taint.isNullOrBlank() && taint != "T0") {
                    PulseTaintBadge(taintLevel = taint, palette = palette)
                }
                val orchMode = task.routingDecision?.orchestrationMode
                if (!orchMode.isNullOrBlank() && orchMode != "none") {
                    val (modeLabel, modeColor) = when (orchMode) {
                        "local" -> "@本地 · 零上云" to palette.statusNominal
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
                    fallbackCards = effectiveCards,
                    resolvedCandidateStatuses = resolvedCandidateStatuses,
                    palette = palette,
                    onFollowUpPrompt = onFollowUpPrompt,
                    onOpenExternalUrl = onOpenExternalUrl,
                    onConfirmTask = onConfirm,
                    onConfirmMemoryCandidate = onConfirmMemoryCandidate,
                    onRejectMemoryCandidate = onRejectMemoryCandidate
                )
            } else {
                if (effectiveCards.isNotEmpty()) {
                    PulseStructuredCardList(
                        cards = effectiveCards,
                        taskStatus = task.status,
                        resolvedCandidateStatuses = resolvedCandidateStatuses,
                        palette = palette,
                        onFollowUpPrompt = onFollowUpPrompt,
                        onOpenExternalUrl = onOpenExternalUrl,
                        onConfirmTask = onConfirm,
                        onConfirmMemoryCandidate = onConfirmMemoryCandidate,
                        onRejectMemoryCandidate = onRejectMemoryCandidate
                    )
                }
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
                    PulseActionPill(if (target == "dsh") "改派 DSH" else "改派 Codex", palette) {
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
    selectedModel: String,
    onSelectModel: (String) -> Unit,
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
        // Model Selector Capsules (DEC-09 / JBUG-26)
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            val isPromptLocal = prompt.trimStart().startsWith("@本地") || prompt.trimStart().startsWith("/local")
            val effectiveModel = if (isPromptLocal) JARVIS_LOCAL_MODEL_ID else selectedModel
            for (opt in JARVIS_MODEL_CATALOG) {
                val active = effectiveModel == opt.id
                val optAccent = if (opt.id == JARVIS_LOCAL_MODEL_ID) palette.statusNominal else palette.accentPrimary
                PulseActionPill(
                    text = opt.shortLabel,
                    palette = palette,
                    accent = if (active) optAccent else null,
                    tinted = active,
                    dotColor = if (active) optAccent else null,
                    onClick = { onSelectModel(opt.id) }
                )
            }
        }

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
            val isLocal = selectedModel == JARVIS_LOCAL_MODEL_ID ||
                prompt.trimStart().startsWith("@本地") ||
                prompt.trimStart().startsWith("/local")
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
                            text = JARVIS_LOCAL_HONEST_LABEL,
                            palette = palette,
                            accent = palette.statusNominal,
                            tinted = true,
                            onClick = onSwitchLocalPrivacy
                        )
                    }
                } else {
                    Text(
                        JARVIS_LOCAL_HONEST_LABEL,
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

private fun formatJarvisBytes(bytes: Long?): String? {
    val b = bytes ?: return null
    if (b < 0L) return null
    return when {
        b >= 1024L * 1024L * 1024L -> String.format(Locale.US, "%.2f GB", b / (1024.0 * 1024.0 * 1024.0))
        b >= 1024L * 1024L -> String.format(Locale.US, "%.1f MB", b / (1024.0 * 1024.0))
        b >= 1024L -> String.format(Locale.US, "%.0f KB", b / 1024.0)
        else -> "$b B"
    }
}

private fun formatJarvisSpeed(speedBps: Long?): String? {
    val bps = speedBps ?: return null
    if (bps <= 0L) return null
    return when {
        bps >= 1024L * 1024L -> String.format(Locale.US, "%.1f MB/s", bps / (1024.0 * 1024.0))
        bps >= 1024L -> String.format(Locale.US, "%.0f KB/s", bps / 1024.0)
        else -> "$bps B/s"
    }
}

private fun formatJarvisEta(etaSeconds: Int?): String? {
    val sec = etaSeconds ?: return null
    if (sec < 0) return null
    return when {
        sec >= 3600 -> "${sec / 3600}h ${(sec % 3600) / 60}m"
        sec >= 60 -> "${sec / 60}m ${sec % 60}s"
        else -> "${sec}s"
    }
}

@Composable
private fun PulseTaintBadge(
    taintLevel: String,
    palette: PulsePalette,
    customLabel: String? = null
) {
    val norm = taintLevel.uppercase(Locale.US)
    val color = when (norm) {
        "T3" -> palette.statusDanger
        "T2" -> palette.statusCaution
        "T1" -> palette.brandIris
        else -> palette.statusNominal
    }
    val label = customLabel ?: when (norm) {
        "T3" -> "T3 高污点"
        "T2" -> "外部网页源 (T2 隔离)"
        "T1" -> "T1 协作源"
        else -> "T0 主权源"
    }
    PulseSemanticBadge(label = label, color = color, showDot = false)
}

@Composable
private fun PulseMemoryCandidatesPanel(
    candidates: List<JarvisMemoryCandidateItem>,
    busyCandidateId: String?,
    palette: PulsePalette,
    onConfirm: (String) -> Unit,
    onReject: (String) -> Unit,
    onRefresh: () -> Unit
) {
    val panelShape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(panelShape)
            .background(palette.deepWell)
            .border(1.dp, palette.brandIris.copy(alpha = 0.34f), panelShape)
            .padding(11.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(color = palette.brandIris, active = candidates.isNotEmpty(), size = 6.dp)
            Text(
                "候选记忆审批 (${candidates.size})",
                color = palette.textBright,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
            PulseActionPill(
                text = "同步",
                palette = palette,
                accent = palette.brandIris,
                tinted = false,
                onClick = onRefresh
            )
        }
        if (candidates.isEmpty()) {
            Text(
                "当前无待确认候选记忆 · 未确认项绝不注入 Prompt",
                color = palette.textSecondary,
                fontSize = 11.5.sp
            )
        } else {
            for (item in candidates.take(8)) {
                val itemShape = RoundedCornerShape(10.dp)
                val isBusy = busyCandidateId == item.id
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(itemShape)
                        .background(palette.surfaceSubtle)
                        .border(1.dp, palette.border, itemShape)
                        .padding(9.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        PulseSemanticBadge(
                            label = "${item.kind} · ${item.scope}",
                            color = palette.brandIris,
                            showDot = false
                        )
                        if (item.taintLevel.uppercase(Locale.US) != "T0") {
                            PulseTaintBadge(taintLevel = item.taintLevel, palette = palette)
                        }
                    }
                    Text(
                        item.content,
                        color = palette.textPrimary,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp
                    )
                    if (!item.similarityHint.isNullOrBlank()) {
                        Text(
                            item.similarityHint,
                            color = if (item.hasConflict) palette.statusApproval else palette.statusCaution,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        PulseActionPill(
                            text = if (isBusy) "处理中…" else "确认入库",
                            palette = palette,
                            accent = palette.statusNominal,
                            tinted = true,
                            onClick = { if (!isBusy) onConfirm(item.id) }
                        )
                        PulseActionPill(
                            text = "拒绝",
                            palette = palette,
                            accent = palette.statusDanger,
                            tinted = true,
                            onClick = { if (!isBusy) onReject(item.id) }
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PulseStructuredCardList(
    cards: List<JarvisStructuredCard>,
    taskStatus: JarvisTaskStatus,
    resolvedCandidateStatuses: Map<String, String>,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onConfirmTask: (String) -> Unit,
    onConfirmMemoryCandidate: (String) -> Unit,
    onRejectMemoryCandidate: (String) -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (card in cards) {
            when (card) {
                is JarvisStructuredCard.Hotlist -> PulseHotlistCard(
                    card = card,
                    palette = palette,
                    onFollowUpPrompt = onFollowUpPrompt,
                    onOpenExternalUrl = onOpenExternalUrl
                )
                is JarvisStructuredCard.WorkspaceHealth -> PulseWorkspaceHealthCard(
                    card = card,
                    palette = palette,
                    onFollowUpPrompt = onFollowUpPrompt
                )
                is JarvisStructuredCard.DownloadJob -> PulseDownloadJobCard(
                    card = card,
                    palette = palette,
                    onFollowUpPrompt = onFollowUpPrompt,
                    onOpenExternalUrl = onOpenExternalUrl
                )
                is JarvisStructuredCard.TieredApproval -> PulseTieredApprovalCard(
                    card = card,
                    taskStatus = taskStatus,
                    palette = palette,
                    onConfirmTask = onConfirmTask
                )
                is JarvisStructuredCard.MemoryCandidate -> PulseMemoryCandidateCard(
                    card = card,
                    overrideStatus = resolvedCandidateStatuses[card.candidateId],
                    palette = palette,
                    onConfirm = { onConfirmMemoryCandidate(card.candidateId) },
                    onReject = { onRejectMemoryCandidate(card.candidateId) }
                )
                is JarvisStructuredCard.Comparison -> PulseComparisonCard(
                    card = card,
                    palette = palette,
                    onFollowUpPrompt = onFollowUpPrompt
                )
            }
        }
    }
}

@Composable
private fun PulseHotlistCard(
    card: JarvisStructuredCard.Hotlist,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit
) {
    val expandedRanks = remember(card.dedupeKey) { mutableStateMapOf<Int, Boolean>() }
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surfaceSubtle)
            .border(1.dp, palette.borderStrong, shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    card.title,
                    color = palette.textBright,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                val metaParts = buildList {
                    card.subtitle?.takeIf { it.isNotBlank() }?.let(::add)
                    card.latencyMs?.let { add("${it}ms") }
                }
                if (metaParts.isNotEmpty()) {
                    Text(
                        metaParts.joinToString(" · "),
                        color = palette.textTertiary,
                        fontSize = 11.sp,
                        style = NumStyle
                    )
                }
            }
            PulseTaintBadge(
                taintLevel = card.taintLevel,
                palette = palette,
                customLabel = card.provenanceBadge
            )
            if (!card.sourceUrl.isNullOrBlank()) {
                PulseActionPill(
                    text = "源站",
                    palette = palette,
                    onClick = { onOpenExternalUrl(card.sourceUrl) }
                )
            }
        }

        for (item in card.items.take(12)) {
            val itemExpanded = expandedRanks[item.rank] == true
            val rankColor = when (item.rank) {
                1 -> palette.statusApproval
                2 -> palette.statusCaution
                3 -> palette.brandIris
                else -> palette.textTertiary
            }
            val rowShape = RoundedCornerShape(10.dp)
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(rowShape)
                    .background(palette.deepWell)
                    .border(
                        width = 1.dp,
                        color = if (item.rank <= 3) rankColor.copy(alpha = 0.30f) else palette.border,
                        shape = rowShape
                    )
                    .clickable(enabled = !item.excerpt.isNullOrBlank()) {
                        expandedRanks[item.rank] = !itemExpanded
                    }
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    val badgeShape = RoundedCornerShape(6.dp)
                    Box(
                        Modifier
                            .clip(badgeShape)
                            .background(
                                if (item.rank <= 3) rankColor.copy(alpha = 0.20f) else palette.controlRest
                            )
                            .border(
                                width = 1.dp,
                                color = if (item.rank <= 3) rankColor.copy(alpha = 0.45f) else palette.border,
                                shape = badgeShape
                            )
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            "#${item.rank}",
                            color = if (item.rank <= 3) rankColor else palette.textSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            style = NumStyle
                        )
                    }
                    Text(
                        item.title,
                        color = palette.textBright,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        lineHeight = 18.sp,
                        modifier = Modifier.weight(1f)
                    )
                    val heatLabel = item.heatText
                        ?: item.heatScore?.let { String.format(Locale.US, "%.0f 热度", it) }
                    if (!heatLabel.isNullOrBlank()) {
                        PulseSemanticBadge(
                            label = heatLabel,
                            color = if (item.rank <= 3) rankColor else palette.textSecondary,
                            showDot = false
                        )
                    }
                }
                if (!item.excerpt.isNullOrBlank() && itemExpanded) {
                    Text(
                        item.excerpt,
                        color = palette.textSecondary,
                        fontSize = 12.sp,
                        lineHeight = 17.sp
                    )
                }
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    val followPrompt = item.followUpPrompt
                        ?: "请深入解读热榜话题「${item.title}」的来龙去脉与关键信息"
                    PulseActionPill(
                        text = "追问解读",
                        palette = palette,
                        accent = palette.accentPrimary,
                        tinted = true,
                        onClick = { onFollowUpPrompt(followPrompt) }
                    )
                    if (!item.excerpt.isNullOrBlank()) {
                        PulseActionPill(
                            text = if (itemExpanded) "收起摘要" else "展开摘要",
                            palette = palette,
                            onClick = { expandedRanks[item.rank] = !itemExpanded }
                        )
                    }
                    if (!item.url.isNullOrBlank()) {
                        PulseActionPill(
                            text = "原文链接",
                            palette = palette,
                            onClick = { onOpenExternalUrl(item.url) }
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PulseWorkspaceHealthCard(
    card: JarvisStructuredCard.WorkspaceHealth,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit
) {
    val statusColor = when (card.overallStatus.lowercase(Locale.US)) {
        "critical", "error" -> palette.statusDanger
        "warning", "degraded" -> palette.statusCaution
        else -> palette.statusNominal
    }
    val statusLabel = when (card.overallStatus.lowercase(Locale.US)) {
        "critical", "error" -> "异常"
        "warning", "degraded" -> "需关注"
        else -> "运行健康"
    }
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surfaceSubtle)
            .border(1.dp, statusColor.copy(alpha = 0.34f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(color = statusColor, active = false, size = 6.5.dp)
            Text(
                card.title,
                color = palette.textBright,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            card.latencyMs?.let { ms ->
                Text("${ms}ms", color = palette.textTertiary, fontSize = 11.sp, style = NumStyle)
            }
            PulseSemanticBadge(label = statusLabel, color = statusColor, showDot = false)
        }

        // Git Branch & Dirty Draft Badges
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (!card.gitBranch.isNullOrBlank()) {
                val headSuffix = card.gitHead?.take(7)?.let { "@$it" }.orEmpty()
                PulseSemanticBadge(
                    label = "分支 ${card.gitBranch}$headSuffix",
                    color = palette.accentPrimary,
                    showDot = false
                )
            }
            val dirtyColor = if (card.dirtyCount > 0) palette.statusCaution else palette.statusNominal
            val dirtyText = if (card.dirtyCount > 0) "未提交改动 ${card.dirtyCount}" else "工作区干净"
            PulseSemanticBadge(label = dirtyText, color = dirtyColor, showDot = false)
            if (card.stashCount > 0) {
                PulseSemanticBadge(label = "暂存 ${card.stashCount}", color = palette.brandIris, showDot = false)
            }
        }

        // Hub & Daemon Status Dots
        if (card.daemons.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                for (daemon in card.daemons) {
                    val dColor = when (daemon.status.lowercase(Locale.US)) {
                        "healthy", "running", "online", "ok" -> palette.statusNominal
                        "degraded", "warning" -> palette.statusCaution
                        else -> palette.statusDanger
                    }
                    val portTag = daemon.port?.let { ":$it" }.orEmpty()
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(palette.deepWell)
                            .border(1.dp, palette.border, RoundedCornerShape(8.dp))
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        PulseStatusDot(color = dColor, active = false, size = 5.5.dp)
                        Text(
                            "${daemon.name}$portTag",
                            color = palette.textPrimary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                }
            }
        }

        // Task Distribution Pills (通过 / 待验收 / 执行中 / 卡死)
        card.taskCounts?.let { tc ->
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                PulseSemanticBadge("通过 ${tc.completed}", palette.statusNominal)
                PulseSemanticBadge("待验收 ${tc.pendingReview}", palette.statusCaution)
                PulseSemanticBadge("执行中 ${tc.running}", palette.streamingCyan)
                PulseSemanticBadge(
                    "卡死 ${tc.stalled}",
                    if (tc.stalled > 0) palette.statusDanger else palette.textTertiary
                )
            }
        }

        if (!card.quotaSummary.isNullOrBlank()) {
            Text(card.quotaSummary, color = palette.textSecondary, fontSize = 11.5.sp, style = NumStyle)
        }

        // Watchdog / Anomaly Alerts
        if (card.alerts.isNotEmpty()) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(palette.statusCaution.copy(alpha = 0.12f))
                    .border(1.dp, palette.statusCaution.copy(alpha = 0.34f), RoundedCornerShape(10.dp))
                    .padding(9.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                for (alert in card.alerts) {
                    Text("• $alert", color = palette.statusCaution, fontSize = 11.5.sp, lineHeight = 16.sp)
                }
            }
        }

        // 1-Click Suggested Action Pills
        val actionPrompts = buildList {
            for (s in card.suggestedActions) add(s to s)
            for (a in card.actions) {
                val p = a.prompt ?: a.label
                if (none { it.first == a.label }) add(a.label to p)
            }
        }
        if (actionPrompts.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                for ((label, promptText) in actionPrompts) {
                    PulseActionPill(
                        text = label,
                        palette = palette,
                        accent = palette.accentPrimary,
                        tinted = true,
                        onClick = { onFollowUpPrompt(promptText) }
                    )
                }
            }
        }
    }
}

@Composable
private fun PulseDownloadJobCard(
    card: JarvisStructuredCard.DownloadJob,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit
) {
    val normStatus = card.status.lowercase(Locale.US)
    val (statusLabel, statusColor) = when (normStatus) {
        "completed" -> "已落盘" to palette.statusNominal
        "downloading" -> "下载中" to palette.streamingCyan
        "verifying" -> "校验中" to palette.brandIris
        "awaiting_approval" -> "待批准" to palette.statusApproval
        "failed" -> "失败" to palette.statusDanger
        "cancelled" -> "已取消" to palette.textTertiary
        else -> "排队中" to palette.statusCaution
    }
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surfaceSubtle)
            .border(1.dp, statusColor.copy(alpha = 0.36f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(
                color = statusColor,
                active = normStatus == "downloading" || normStatus == "verifying",
                size = 6.5.dp
            )
            Text(
                card.title,
                color = palette.textBright,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            PulseSemanticBadge(label = statusLabel, color = statusColor, showDot = false)
        }

        // Target ~/Movies/... Path & Free Disk Indicator
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(palette.deepWell)
                .border(1.dp, palette.border, RoundedCornerShape(8.dp))
                .padding(horizontal = 9.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                card.targetPath,
                color = palette.textPrimary,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            formatJarvisBytes(card.freeDiskBytes)?.let { freeText ->
                Text(
                    "余量 $freeText",
                    color = palette.textTertiary,
                    fontSize = 10.5.sp,
                    style = NumStyle
                )
            }
        }

        // Bayer Dither Progress Bar + Live Speed + ETA
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            PulseDitherQuotaBar(
                remainingPct = card.progressPct.coerceIn(0.0, 100.0),
                palette = palette,
                modifier = Modifier.weight(1f).height(8.dp)
            )
            Text(
                String.format(Locale.US, "%.0f%%", card.progressPct.coerceIn(0.0, 100.0)),
                color = statusColor,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                style = NumStyle
            )
        }

        val metrics = buildList {
            val dlText = formatJarvisBytes(card.downloadedBytes)
            val totalText = formatJarvisBytes(card.totalBytes)
            if (dlText != null && totalText != null) add("$dlText / $totalText")
            else if (totalText != null) add("大小 $totalText")
            (card.speedText ?: formatJarvisSpeed(card.speedBps))?.let(::add)
            formatJarvisEta(card.etaSeconds)?.let { add("剩余 $it") }
            card.engine?.takeIf { it.isNotBlank() }?.let { add("引擎 $it") }
        }
        if (metrics.isNotEmpty() || card.ffprobeVerified == true) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                if (metrics.isNotEmpty()) {
                    Text(
                        metrics.joinToString(" · "),
                        color = palette.textSecondary,
                        fontSize = 11.sp,
                        style = NumStyle
                    )
                }
                if (card.ffprobeVerified == true) {
                    PulseSemanticBadge("ffprobe 校验通过", palette.statusNominal)
                }
            }
        }

        if (!card.mediaSummary.isNullOrBlank()) {
            Text(card.mediaSummary, color = palette.textSecondary, fontSize = 11.5.sp)
        }

        if (card.actions.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                for (act in card.actions) {
                    PulseActionPill(
                        text = act.label,
                        palette = palette,
                        accent = palette.accentPrimary,
                        tinted = false,
                        onClick = {
                            when {
                                !act.url.isNullOrBlank() -> onOpenExternalUrl(act.url)
                                !act.prompt.isNullOrBlank() -> onFollowUpPrompt(act.prompt)
                                else -> onFollowUpPrompt(act.label)
                            }
                        }
                    )
                }
            }
        }
    }
}

@Composable
private fun PulseTieredApprovalCard(
    card: JarvisStructuredCard.TieredApproval,
    taskStatus: JarvisTaskStatus,
    palette: PulsePalette,
    onConfirmTask: (String) -> Unit
) {
    val isTier3 = card.riskLevel.equals("L3", ignoreCase = true) ||
        card.tier >= 3 ||
        card.requiresHardwareSignature
    val effectiveStatus = when {
        card.status != "pending" -> card.status
        taskStatus == JarvisTaskStatus.COMPLETED ||
            taskStatus == JarvisTaskStatus.RUNNING ||
            taskStatus == JarvisTaskStatus.ROUTED -> "approved"
        taskStatus == JarvisTaskStatus.CANCELLED -> "rejected"
        else -> card.status
    }
    val isPending = effectiveStatus == "pending" &&
        (taskStatus == JarvisTaskStatus.AWAITING_CONFIRMATION || taskStatus.isActive)
    val accent = when (effectiveStatus) {
        "approved" -> palette.statusNominal
        "rejected", "expired" -> palette.statusDanger
        else -> if (isTier3) palette.statusDanger else palette.statusApproval
    }
    val statusBadgeText = when (effectiveStatus) {
        "approved" -> if (isTier3) "Touch ID 已核身放行" else "已批准执行"
        "rejected" -> "已取消"
        "expired" -> "超时自动拒绝"
        else -> if (isTier3) "等待 Mac Touch ID" else "待确认"
    }
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(accent.copy(alpha = if (palette.isDark) 0.13f else 0.09f))
            .border(1.dp, accent.copy(alpha = 0.48f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(color = accent, active = isPending, size = 7.dp)
            Text(
                "[${card.riskLevel}] ${card.title}",
                color = accent,
                fontSize = 13.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f)
            )
            PulseSemanticBadge(label = statusBadgeText, color = accent, showDot = false)
        }

        if (card.summary.isNotBlank()) {
            Text(
                card.summary,
                color = palette.textBright,
                fontSize = 12.5.sp,
                lineHeight = 18.sp
            )
        }

        // Amber Taint Warning when taint_level != T0
        val normTaint = card.taintLevel.uppercase(Locale.US)
        if (normTaint != "T0" || !card.taintWarning.isNullOrBlank()) {
            val warningText = card.taintWarning
                ?: "污点链路警示 ($normTaint)：当前任务含外部不可信输入，请严格核对目标与参数"
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(palette.statusCaution.copy(alpha = 0.15f))
                    .border(1.dp, palette.statusCaution.copy(alpha = 0.42f), RoundedCornerShape(9.dp))
                    .padding(horizontal = 9.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    warningText,
                    color = palette.statusCaution,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineHeight = 16.sp
                )
            }
        }

        // Targets, Size, Free Disk, Cost
        val scopeFacts = buildList {
            if (card.targets.isNotEmpty()) add("目标：${card.targets.joinToString("、")}")
            formatJarvisBytes(card.estimatedSizeBytes)?.let { add("体积：$it") }
            formatJarvisBytes(card.freeDiskBytes)?.let { add("磁盘余量：$it") }
            if (card.estimatedCostUsd > 0.0) {
                add(String.format(Locale.US, "预估费用：$%.4f", card.estimatedCostUsd))
            }
        }
        if (scopeFacts.isNotEmpty()) {
            Text(
                scopeFacts.joinToString(" · "),
                color = palette.textSecondary,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                style = NumStyle
            )
        }

        // Tier-3 Exact argv[] + cwd Monospace Audit Box & Mac Touch ID Prompt
        if (isTier3 || card.argv.isNotEmpty() || !card.cwd.isNullOrBlank()) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(palette.deepWell)
                    .border(1.dp, palette.borderStrong, RoundedCornerShape(9.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                if (card.argv.isNotEmpty()) {
                    val formattedArgv = card.argv.joinToString(", ") { "\"$it\"" }
                    Text(
                        "argv[]: [$formattedArgv]",
                        color = palette.textBright,
                        fontSize = 11.5.sp,
                        lineHeight = 16.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
                if (!card.cwd.isNullOrBlank()) {
                    Text(
                        "cwd: ${card.cwd}",
                        color = palette.textSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }

        if (isTier3) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(palette.deepWell)
                    .border(1.dp, accent.copy(alpha = 0.40f), RoundedCornerShape(9.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                PulseStatusDot(color = accent, active = isPending, size = 6.dp)
                Text(
                    if (effectiveStatus == "approved") {
                        "Mac 端 Touch ID 硬件指纹核身已完成，正在继续执行"
                    } else {
                        "请在 Mac 端 Jarvis 浮窗按 Touch ID 指纹完成硬件核身"
                    },
                    color = palette.textBright,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineHeight = 17.sp,
                    modifier = Modifier.weight(1f)
                )
            }
            if (isPending) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PulseActionPill(
                        text = "取消执行",
                        palette = palette,
                        accent = palette.statusDanger,
                        tinted = true,
                        onClick = { onConfirmTask("reject") }
                    )
                }
            }
        } else if (isPending) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PulseActionPill(
                    text = "批准执行",
                    palette = palette,
                    accent = palette.statusNominal,
                    tinted = true,
                    onClick = { onConfirmTask("approve") }
                )
                PulseActionPill(
                    text = "取消",
                    palette = palette,
                    accent = palette.statusDanger,
                    tinted = true,
                    onClick = { onConfirmTask("reject") }
                )
            }
        }
    }
}

@Composable
private fun PulseMemoryCandidateCard(
    card: JarvisStructuredCard.MemoryCandidate,
    overrideStatus: String?,
    palette: PulsePalette,
    onConfirm: () -> Unit,
    onReject: () -> Unit
) {
    val effectiveStatus = overrideStatus ?: card.status
    val (statusLabel, statusColor) = when (effectiveStatus) {
        "confirmed" -> "已入库" to palette.statusNominal
        "rejected" -> "已拒绝" to palette.statusDanger
        "expired" -> "已过期" to palette.textTertiary
        else -> "待确认" to palette.brandIris
    }
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surfaceSubtle)
            .border(1.dp, statusColor.copy(alpha = 0.36f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(color = statusColor, active = effectiveStatus == "pending", size = 6.dp)
            Text(
                card.title,
                color = palette.textBright,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
            PulseSemanticBadge("${card.kind} · ${card.scope}", palette.brandIris)
            if (card.taintLevel.uppercase(Locale.US) != "T0") {
                PulseTaintBadge(taintLevel = card.taintLevel, palette = palette)
            }
            PulseSemanticBadge(statusLabel, statusColor)
        }
        Text(
            card.content,
            color = palette.textPrimary,
            fontSize = 12.5.sp,
            lineHeight = 18.sp
        )
        if (!card.conflictHint.isNullOrBlank()) {
            Text(
                card.conflictHint,
                color = palette.statusCaution,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium
            )
        }
        if (effectiveStatus == "pending") {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PulseActionPill(
                    text = "确认入库",
                    palette = palette,
                    accent = palette.statusNominal,
                    tinted = true,
                    onClick = onConfirm
                )
                PulseActionPill(
                    text = "拒绝",
                    palette = palette,
                    accent = palette.statusDanger,
                    tinted = true,
                    onClick = onReject
                )
            }
        }
    }
}

@Composable
private fun PulseComparisonCard(
    card: JarvisStructuredCard.Comparison,
    palette: PulsePalette,
    onFollowUpPrompt: (String) -> Unit
) {
    val shape = RoundedCornerShape(13.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(palette.surfaceSubtle)
            .border(1.dp, palette.brandOrchid.copy(alpha = 0.38f), shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            PulseStatusDot(color = palette.brandOrchid, active = false, size = 6.dp)
            Text(
                card.title,
                color = palette.textBright,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
            if (card.participants.isNotEmpty()) {
                PulseSemanticBadge("${card.participants.size} 方盲评", palette.brandOrchid)
            }
        }
        if (card.consensusPoints.isNotEmpty()) {
            Text(
                "共识：${card.consensusPoints.joinToString("；")}",
                color = palette.textPrimary,
                fontSize = 12.sp,
                lineHeight = 17.sp
            )
        }
        for (row in card.rows.take(5)) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(9.dp))
                    .background(palette.deepWell)
                    .border(1.dp, palette.border, RoundedCornerShape(9.dp))
                    .padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp)
            ) {
                Text(
                    row.dimension,
                    color = palette.textBright,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold
                )
                for ((pName, posText) in row.positions) {
                    Text(
                        "$pName：$posText",
                        color = palette.textSecondary,
                        fontSize = 11.5.sp,
                        lineHeight = 16.sp
                    )
                }
            }
        }
        if (!card.recommendation.isNullOrBlank()) {
            Text(
                "综合建议：${card.recommendation}",
                color = palette.statusNominal,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium
            )
        }
        if (card.actions.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                for (act in card.actions) {
                    PulseActionPill(
                        text = act.label,
                        palette = palette,
                        accent = palette.brandOrchid,
                        tinted = true,
                        onClick = { onFollowUpPrompt(act.prompt ?: act.label) }
                    )
                }
            }
        }
    }
}
