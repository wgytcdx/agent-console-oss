package local.agentconsole

import android.content.Context
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Settings
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

internal data class ComposerDraft(
    val description: String = "",
    val assignee: String = "whale",
    val manualModel: String = "",
    val executionNode: String = "mac",
    val repository: String = "",
    val title: String = "",
    val lead: String = "whale",
    val criteria: String = "",
    val dependsOn: String = "",
    val autoApprove: Boolean = false,
    val startNow: Boolean = true,
    val imageCount: Int = 4,
    val imageTargetKey: String = "",
    val presetTaskType: String = "image",
    val fanoutChannels: List<String> = emptyList(),
    val selectedPresetId: String? = null,
    val attachments: List<StagedAttachment> = emptyList()
) {
    val hasContent: Boolean
        get() = description.isNotBlank() || title.isNotBlank() || criteria.isNotBlank() ||
            repository.isNotBlank() || dependsOn.isNotBlank() || manualModel.isNotBlank() ||
            imageTargetKey.isNotEmpty() || fanoutChannels.isNotEmpty() || attachments.isNotEmpty()
}

internal fun resolveDerivedImageTargetKeyFromFields(
    taskType: String = "",
    assignee: String = "",
    targetAssetId: String = "",
    executionMode: String = ""
): String {
    val isMedia = taskType == "image" || taskType == "video" || assignee == "cloudbase-image" ||
        targetAssetId.isNotBlank() || executionMode == "alice_browser"
    if (!isMedia) return ""
    return when {
        targetAssetId == "alice-flow-browser" -> "alice-flow-browser"
        targetAssetId == "alice-gemini-browser" -> "alice-gemini-browser"
        targetAssetId == "bailian-qwen-mt-image" -> "bailian-qwen-mt-image"
        targetAssetId == "bailian-qwen-image-21" -> "bailian-qwen-image-21"
        assignee == "gemini" || targetAssetId == "google-pro-nano" -> "gemini-image"
        assignee == "alice" -> "alice-gpu"
        else -> "cloudbase-hy-image"
    }
}

internal fun buildDerivedComposerDraftFromFields(
    taskIdRaw: String,
    rawTitle: String = "",
    taskType: String = "",
    rawAssigneeInput: String = "",
    rawLeadInput: String = "",
    rawRepository: String = "",
    rawExecutionNode: String = "",
    reviewNote: String = "",
    rawDescription: String = "",
    targetAssetId: String = "",
    executionMode: String = "",
    specImageCount: Int? = null,
    artifact: String? = null,
    includeConclusion: Boolean = artifact.isNullOrBlank(),
    baseDraft: ComposerDraft = ComposerDraft()
): ComposerDraft {
    val taskId = taskIdRaw.trim()
    if (taskId.isEmpty()) return baseDraft
    val titleTrimmed = rawTitle.trim()
    val cleanBaseTitle = titleTrimmed.removePrefix("后续：").removePrefix("衍生：").trim()
    val baseImageKey = resolveDerivedImageTargetKeyFromFields(
        taskType = taskType,
        assignee = rawAssigneeInput,
        targetAssetId = targetAssetId,
        executionMode = executionMode
    )
    val imageKey = if (!artifact.isNullOrBlank() && (isImageArtifactName(artifact) || isVideoArtifactName(artifact))) {
        baseImageKey.ifEmpty { "cloudbase-hy-image" }
    } else {
        baseImageKey
    }
    val isMediaDerive = imageKey.isNotEmpty()
    val matchedTarget = androidImageTargets.firstOrNull { it.key == imageKey }
    val rawAssignee = rawAssigneeInput.let { if (it == "dsh") "whale" else it }
    val safeAssignee = when {
        matchedTarget != null -> matchedTarget.assignee
        rawAssignee in composerAgents.keys -> rawAssignee
        else -> "whale"
    }
    val rawLead = rawLeadInput.let { if (it == "dsh") "whale" else it }
    val safeLead = when {
        matchedTarget != null -> matchedTarget.lead
        rawLead in composerAgents.keys -> rawLead
        else -> "whale"
    }
    val repo = if (isMediaDerive) "" else rawRepository.takeIf { it != "null" }.orEmpty().trim()
    val execNode = if (isMediaDerive) "mac" else rawExecutionNode.takeIf { it == "win" || it == "mac" } ?: "mac"
    val nextTitle = when {
        !artifact.isNullOrBlank() -> if (cleanBaseTitle.isNotEmpty()) "衍生：$cleanBaseTitle" else ""
        includeConclusion -> if (cleanBaseTitle.isNotEmpty()) "后续：$cleanBaseTitle" else ""
        cleanBaseTitle.isNotEmpty() -> "衍生：$cleanBaseTitle"
        else -> ""
    }
    val conclusion = if (includeConclusion) {
        val rev = reviewNote.takeIf { it != "null" }.orEmpty().trim()
        val desc = rawDescription.takeIf { it != "null" }.orEmpty().trim().take(1200)
        rev.ifEmpty { desc }
    } else ""
    val nextDesc = when {
        !artifact.isNullOrBlank() -> "基于前置任务 #${taskId.take(6)} 产物 $artifact 继续衍生优化："
        includeConclusion -> buildString {
            append("基于前置任务 #${taskId.take(8)}「${titleTrimmed.ifEmpty { "前置任务" }}」继续。")
            if (conclusion.isNotEmpty()) {
                append("\n\n前置任务结论\n\n")
                append(conclusion)
            }
        }
        else -> "基于前置任务 #${taskId.take(8)}「${titleTrimmed.ifEmpty { "衍生任务" }}」继续衍生优化："
    }
    return ComposerDraft(
        title = nextTitle,
        description = nextDesc,
        assignee = safeAssignee,
        lead = safeLead,
        executionNode = execNode,
        repository = repo,
        dependsOn = taskId,
        imageTargetKey = imageKey,
        presetTaskType = if (taskType == "video" || (!artifact.isNullOrBlank() && isVideoArtifactName(artifact))) "video" else "image",
        imageCount = specImageCount?.takeIf { it in 1..20 } ?: 4,
        startNow = true
    )
}

internal fun buildDerivedComposerDraft(
    sourceTask: JSONObject,
    artifact: String? = null,
    includeConclusion: Boolean = artifact.isNullOrBlank(),
    baseDraft: ComposerDraft = ComposerDraft()
): ComposerDraft {
    val spec = sourceTask.optJSONObject("spec")
    val specCount = if (spec != null && spec.has("count") && !spec.isNull("count")) spec.optInt("count", 4) else null
    return buildDerivedComposerDraftFromFields(
        taskIdRaw = sourceTask.nullableString("id").orEmpty(),
        rawTitle = sourceTask.nullableString("title").orEmpty(),
        taskType = sourceTask.nullableString("task_type").orEmpty(),
        rawAssigneeInput = sourceTask.nullableString("assignee").orEmpty(),
        rawLeadInput = sourceTask.nullableString("lead").orEmpty(),
        rawRepository = sourceTask.nullableString("repository").orEmpty(),
        rawExecutionNode = sourceTask.nullableString("execution_node").orEmpty(),
        reviewNote = sourceTask.nullableString("review_note").orEmpty(),
        rawDescription = sourceTask.nullableString("description").orEmpty(),
        targetAssetId = spec?.nullableString("target_asset_id").orEmpty(),
        executionMode = spec?.nullableString("execution_mode").orEmpty(),
        specImageCount = specCount,
        artifact = artifact,
        includeConclusion = includeConclusion,
        baseDraft = baseDraft
    )
}

internal class ComposerDraftStore(context: Context) {
    private val appCtx = context.applicationContext
    private val prefs = appCtx.getSharedPreferences("composer_draft", Context.MODE_PRIVATE)

    fun load(): ComposerDraft = ComposerDraft(
        description = prefs.getString("description", "").orEmpty(),
        assignee = prefs.getString("assignee", "whale") ?: "whale",
        manualModel = prefs.getString("manualModel", "").orEmpty(),
        executionNode = prefs.getString("executionNode", "mac") ?: "mac",
        repository = prefs.getString("repository", "").orEmpty(),
        title = prefs.getString("title", "").orEmpty(),
        lead = prefs.getString("lead", "whale") ?: "whale",
        criteria = prefs.getString("criteria", "").orEmpty(),
        dependsOn = prefs.getString("dependsOn", "").orEmpty(),
        autoApprove = prefs.getBoolean("autoApprove", false),
        startNow = prefs.getBoolean("startNow", true),
        imageCount = prefs.getInt("imageCount", 4).coerceIn(1, 20),
        imageTargetKey = prefs.getString("imageTargetKey", "").orEmpty(),
        presetTaskType = prefs.getString("presetTaskType", "image") ?: "image",
        fanoutChannels = prefs.getString("fanoutChannels", "").orEmpty().split(',').filter { it.isNotBlank() },
        selectedPresetId = prefs.getString("selectedPresetId", null),
        attachments = deserializeStagedAttachments(prefs.getString("attachmentsJson", "").orEmpty())
    )

    fun save(d: ComposerDraft) {
        prefs.edit()
            .putString("description", d.description)
            .putString("assignee", d.assignee)
            .putString("manualModel", d.manualModel)
            .putString("executionNode", d.executionNode)
            .putString("repository", d.repository)
            .putString("title", d.title)
            .putString("lead", d.lead)
            .putString("criteria", d.criteria)
            .putString("dependsOn", d.dependsOn)
            .putBoolean("autoApprove", d.autoApprove)
            .putBoolean("startNow", d.startNow)
            .putInt("imageCount", d.imageCount)
            .putString("imageTargetKey", d.imageTargetKey)
            .putString("presetTaskType", d.presetTaskType)
            .putString("fanoutChannels", d.fanoutChannels.joinToString(","))
            .putString("selectedPresetId", d.selectedPresetId)
            .putString("attachmentsJson", serializeStagedAttachments(d.attachments))
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
        clearComposerStagedDir(appCtx)
    }
}

private data class AndroidImageTarget(
    val key: String,
    val label: String,
    val assignee: String,
    val lead: String = "whale",
    val targetAssetId: String? = null,
    val targetProvider: String? = null,
    val targetModel: String? = null,
    val aliceOnly: Boolean = false,
    val executionMode: String? = null
)

private val androidImageTargets = listOf(
    AndroidImageTarget("cloudbase-hy-image", "CloudBase 混元批生图", "cloudbase-image", "whale", "cloudbase-hy-image", "cloudbase", "hy-image-v3.5-preview"),
    AndroidImageTarget("bailian-qwen-mt-image", "百炼 qwen-mt-image-2.0 (DSH关联)", "whale", "whale", "bailian-qwen-mt-image", "bailian", "qwen-mt-image-2.0"),
    AndroidImageTarget("bailian-qwen-image-21", "百炼 qwen-image-2.1 (DSH关联)", "whale", "whale", "bailian-qwen-image-21", "bailian", "qwen-image-2.1"),
    AndroidImageTarget("gemini-image", "Gemini 创意生图", "gemini", "gemini", "google-pro-nano", "antigravity", null),
    AndroidImageTarget("alice-gpu", "远端 GPU", "alice", "alice", "kaggle-gpu-t4x2", "alice", null),
    AndroidImageTarget("alice-flow-browser", "Flow 图/视频 (实例额度·仅远端)", "alice", "alice", "alice-flow-browser", "remote-collab", "flow-browser", aliceOnly = true, executionMode = "alice_browser"),
    AndroidImageTarget("alice-gemini-browser", "Gemini 图/视频 (限流制·仅远端)", "alice", "alice", "alice-gemini-browser", "remote-collab", "gemini-browser", aliceOnly = true, executionMode = "alice_browser")
)

private val composerAgents = linkedMapOf(
    "whale" to "DSH",
    "dot" to "本机 Codex",
    "codex" to "Codex",
    "gemini" to "Gemini",
    "claude" to "Claude(Anti)",
    "grok" to "Grok",
    "cloudbase-image" to "CloudBase 混元",
    "alice" to "远端协同"
)

private val fallbackExecutorModels: Map<String, Pair<String, List<Pair<String, String>>>> = mapOf(
    "whale" to ("默认自动优选（不变）" to listOf(
        "carbon-bridge/gemini-4-carbon" to "carbon-bridge/gemini-4-carbon",
        "workbuddy-ai/gemini-3.1-pro" to "workbuddy-ai/gemini-3.1-pro",
        "workbuddy/glm-5.3" to "workbuddy/glm-5.3",
        "workbuddy/deepseek-v4.1-flash" to "workbuddy/deepseek-v4.1-flash",
        "codearts/kimi-k3.1-pro" to "codearts/kimi-k3.1-pro",
        "raccoon/sn-glm-5-3-flash" to "raccoon/sn-glm-5-3-flash",
        "raccoon/sn-glm-5-3" to "raccoon/sn-glm-5-3",
        "minimax-code/MiniMax-M3.1-Flash" to "minimax-code/MiniMax-M3.1-Flash"
    )),
    "codex" to ("默认路由组 (auto/gpt-6.2-sol)" to listOf(
        "auto/gpt-6.2-sol" to "auto/gpt-6.2-sol (默认)",
        "auto/gpt-6.2-astra" to "auto/gpt-6.2-astra",
        "auto/gpt-6.1-terra" to "auto/gpt-6.1-terra"
    )),
    "dot" to ("本机配置默认 (auto/gpt-6.2-sol)" to listOf(
        "auto/gpt-6.2-sol" to "auto/gpt-6.2-sol (本机默认)",
        "auto/fast" to "auto/fast · Fast routing group",
        "auto/gpt-6.2-astra" to "auto/gpt-6.2-astra",
        "auto/gpt-6.1-terra" to "auto/gpt-6.1-terra",
        "gpt-reserve" to "gpt-reserve",
        "codex-auto-review" to "codex-auto-review"
    )),
    "gemini" to ("默认策略 (gemini-4-neon-high)" to listOf(
        "antigravity/gemini-4-neon-high" to "gemini-4-neon-high (默认)",
        "antigravity/gemini-4-neon-xhigh" to "gemini-4-neon-xhigh",
        "antigravity/gemini-4-carbon-high" to "gemini-4-carbon-high",
        "antigravity/gemini-4-carbon-medium" to "gemini-4-carbon-medium",
        "antigravity/gemini-4-argon-high" to "gemini-4-argon-high",
        "antigravity/gemini-4-hydrogen-high" to "gemini-4-hydrogen-high",
        "antigravity/gemini-3.8-flash-high" to "gemini-3.8-flash-high"
    )),
    "claude" to ("默认策略 (claude-sonnet-5-5-high)" to listOf(
        "antigravity/claude-sonnet-5-5-high" to "claude-sonnet-5-5-high (默认)",
        "antigravity/claude-opus-5-5-high" to "claude-opus-5-5-high",
        "antigravity/claude-sonnet-5-5-medium" to "claude-sonnet-5-5-medium",
        "antigravity/claude-opus-5-5-medium" to "claude-opus-5-5-medium"
    )),
    "grok" to ("默认模型 (grok-4.7)" to listOf(
        "grok/grok-4.7" to "grok/grok-4.7 (默认)",
        "grok/grok-4.7@500k" to "grok/grok-4.7@500k"
    )),
    "cloudbase-image" to ("默认模型 (hy-image-v3.5-preview)" to listOf(
        "cloudbase/hy-image-v3.5-preview" to "hy-image-v3.5-preview (默认)"
    )),
    "alice" to ("默认通道 (远端飞书协同)" to listOf(
        "alice/feishu-collab" to "远端飞书协同 (默认)",
        "remote-collab/flow-browser" to "Flow 浏览器间接执行",
        "remote-collab/gemini-browser" to "Gemini 浏览器间接执行"
    ))
)

internal fun resolveAndroidExecutorModels(
    assignee: String,
    modelCatalog: JSONObject?
): Pair<String, List<Pair<String, String>>> {
    val key = if (assignee == "dsh") "whale" else assignee
    val spec = modelCatalog?.optJSONObject("executors")?.optJSONObject(key)
    if (spec != null) {
        val defLabel = spec.optString("default_label").ifBlank { "默认模型（不变）" }
        val arr = spec.optJSONArray("options")
        val items = mutableListOf<Pair<String, String>>()
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val v = o.optString("value")
                if (v.isNotBlank()) items += v to o.optString("label", v)
            }
        }
        if (items.isNotEmpty()) return defLabel to items
    }
    return fallbackExecutorModels[key] ?: ("默认模型（不变）" to emptyList())
}

@Composable
private fun AgentMenu(
    value: String,
    optional: Boolean,
    hasGrok: Boolean,
    change: (String) -> Unit,
    aliceOnly: Boolean = false,
    hideCodex: Boolean = false,
    trigger: @Composable (() -> Unit) -> Unit
) {
    var open by remember { mutableStateOf(false) }
    val p = tk.p
    Box {
        trigger { open = true }
        DropdownMenu(open, { open = false }, containerColor = p.surface2, shape = tk.shapeSm) {
            if (optional && !aliceOnly) DropdownMenuItem(text = { Text("暂不分派", color = p.muted) }, onClick = { change(""); open = false })
            for ((id, label) in composerAgents) {
                if (aliceOnly && id != "alice") continue
                if (id == "grok" && !hasGrok) continue
                if (hideCodex && (id == "codex" || id == "dot")) continue
                val display = if (aliceOnly && id == "alice") "远端协同 (仅限浏览器间接跑)" else label
                DropdownMenuItem(
                    text = { Text(display, color = p.text, fontWeight = if (id == value) FontWeight.SemiBold else FontWeight.Normal) },
                    leadingIcon = { AgentAvatar(id) },
                    onClick = { change(id); open = false }
                )
            }
        }
    }
}

@Composable
private fun ToolChip(
    label: String,
    active: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
    leading: (@Composable () -> Unit)? = null,
    icon: ImageVector? = null
) {
    val t = tk
    val p = t.p
    // 安静版：激活态 = 中性 surface3 底 + 正文色，无强调色描边。
    val fg by animateColorAsState(if (active) p.text else p.muted, motion(), label = "toolFg")
    val bg by animateColorAsState(if (active) t.selectedBg else p.surface2.copy(alpha = .65f), motion(), label = "toolBg")
    val bd by animateColorAsState(if (active) Color.Transparent else p.border, motion(), label = "toolBd")
    val interaction = remember { MutableInteractionSource() }
    val hPad = if (compact) 9.dp else 11.dp
    Row(
        modifier
            .pressScale(interaction, .95f)
            .clip(t.tagShape)
            .background(bg)
            .border(1.dp, bd, t.tagShape)
            .clickable(interaction, LocalIndication.current, role = Role.Button, onClick = onClick)
            .pressOverlay(interaction)
            .height(if (compact) 31.dp else 33.dp)
            .padding(start = if (leading != null) 5.dp else hPad, end = hPad),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        leading?.invoke()
        if (icon != null) InlineIcon(icon, fg, 14.dp)
        Text(
            label,
            color = fg,
            fontSize = if (compact) 12.sp else 12.5.sp,
            fontWeight = if (active) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis
        )
    }
}

/** 把「默认自动优选（当前首推 x/y）」拆成主标题与副标题，避免长文案在列表里折两行。 */
internal fun splitModelDefaultLabel(label: String): Pair<String, String?> {
    val m = Regex("^(.*?)\\s*[（(](.+)[）)]\\s*$").find(label.trim()) ?: return label.trim() to null
    val head = m.groupValues[1].trim()
    return if (head.isEmpty()) label.trim() to null else head to m.groupValues[2].trim()
}

/** 按 `provider/model` 前缀分组，组内保持目录原顺序；无前缀的归入空组。 */
internal fun groupModelOptions(options: List<Pair<String, String>>): List<Pair<String, List<Pair<String, String>>>> {
    val groups = linkedMapOf<String, MutableList<Pair<String, String>>>()
    for (opt in options) {
        val provider = opt.first.substringBefore('/', "")
        groups.getOrPut(provider) { mutableListOf() } += opt
    }
    return groups.map { (k, v) -> k to v.toList() }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ModelPickerDialog(
    executorLabel: String,
    defaultLabel: String,
    options: List<Pair<String, String>>,
    selected: String,
    onPick: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val t = tk
    val p = t.p
    var query by remember { mutableStateOf("") }
    val q = query.trim().lowercase()
    val filtered = remember(options, q) {
        if (q.isEmpty()) options else options.filter { (v, l) -> v.lowercase().contains(q) || l.lowercase().contains(q) }
    }
    val groups = remember(filtered) { groupModelOptions(filtered) }
    val (defHead, defSub) = remember(defaultLabel) { splitModelDefaultLabel(defaultLabel) }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(
            modifier = Modifier.fillMaxWidth(0.92f).heightIn(max = 560.dp)
                .border(1.dp, p.border, t.shape),
            color = p.surface2,
            contentColor = p.text,
            shape = t.shape
        ) {
            Column(Modifier.padding(vertical = 14.dp)) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("选择模型", color = p.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                        Text("$executorLabel · 共 ${options.size} 个可选", color = p.muted, fontSize = 12.sp)
                    }
                    AppButton("关闭", onDismiss, kind = BtnKind.GHOST, small = true)
                }
                if (options.size > 6) {
                    Box(Modifier.padding(horizontal = 16.dp).padding(top = 10.dp)) {
                        Field(query, { query = it }, "筛选模型", placeholder = "输入 glm / kimi / deepseek …")
                    }
                }
                Spacer(Modifier.height(8.dp))
                Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())) {
                    if (q.isEmpty()) {
                        ModelPickerRow(defHead, defSub, selected.isBlank()) { onPick("") }
                        HorizontalDivider(color = p.border, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                    }
                    for ((provider, items) in groups) {
                        if (provider.isNotEmpty() && groups.size > 1) {
                            Text(
                                provider,
                                color = p.muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 2.dp)
                            )
                        }
                        for ((v, l) in items) {
                            val prefix = "$provider/"
                            val head = if (provider.isNotEmpty() && l.startsWith(prefix)) l.removePrefix(prefix) else l
                            ModelPickerRow(head, null, selected == v) { onPick(v) }
                        }
                    }
                    if (filtered.isEmpty()) {
                        Text("没有匹配「${query.trim()}」的模型", color = p.muted, fontSize = 13.sp,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 18.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun ModelPickerRow(title: String, subtitle: String?, active: Boolean, onClick: () -> Unit) {
    val p = tk.p
    Row(
        Modifier.fillMaxWidth()
            .clickable(role = Role.RadioButton, onClick = onClick)
            .background(if (active) tk.selectedBg else Color.Transparent)
            .heightIn(min = 44.dp)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = p.text, fontSize = 14.sp,
                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (subtitle != null) Text(subtitle, color = p.muted, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (active) Text("✓", color = p.text, fontSize = 15.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun SubmitTaskPill(label: String, enabled: Boolean, loading: Boolean, onClick: () -> Unit) {
    val t = tk
    val interaction = remember { MutableInteractionSource() }
    Row(
        Modifier
            .height(33.dp)
            .pressScale(interaction, .94f)
            .alpha(if (enabled) 1f else .38f)
            .clip(CircleShape)
            .background(t.primaryBrush)
            .clickable(interaction, LocalIndication.current, enabled = enabled && !loading, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        if (loading) CircularProgressIndicator(Modifier.size(15.dp), color = t.p.onPrimary, strokeWidth = 2.dp)
        else Text(label, color = t.p.onPrimary, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
    }
}

@Composable
internal fun NewTaskDialog(
    enabled: Boolean,
    hasGrok: Boolean,
    projects: List<JSONObject> = emptyList(),
    tasks: List<JSONObject> = emptyList(),
    nodes: List<JSONObject> = emptyList(),
    modelCatalog: JSONObject? = null,
    draft: ComposerDraft,
    onDraftChange: (ComposerDraft) -> Unit,
    onResetDraft: () -> Unit,
    initialDraft: ExpiringSource? = null,
    onClearDraft: () -> Unit = {},
    onDismiss: () -> Unit,
    create: (JSONObject) -> Unit
) {
    val t = tk
    val p = t.p
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth(0.95f)
                .heightIn(max = 680.dp)
                .clip(t.shape)
                .border(1.dp, p.border, t.shape),
            color = p.bg,
            contentColor = p.text,
            shape = t.shape
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                NewTask(
                    enabled = enabled,
                    hasGrok = hasGrok,
                    projects = projects,
                    tasks = tasks,
                    nodes = nodes,
                    modelCatalog = modelCatalog,
                    draft = draft,
                    onDraftChange = onDraftChange,
                    onResetDraft = onResetDraft,
                    initialDraft = initialDraft,
                    onClearDraft = onClearDraft,
                    onDismiss = onDismiss,
                    create = create
                )
            }
        }
    }
}

/** Agent-style modal composer with persistent draft state across collapse/reopen. */
@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
internal fun NewTask(
    enabled: Boolean,
    hasGrok: Boolean,
    projects: List<JSONObject> = emptyList(),
    tasks: List<JSONObject> = emptyList(),
    nodes: List<JSONObject> = emptyList(),
    modelCatalog: JSONObject? = null,
    draft: ComposerDraft = ComposerDraft(),
    onDraftChange: (ComposerDraft) -> Unit = {},
    onResetDraft: () -> Unit = {},
    initialDraft: ExpiringSource? = null,
    onClearDraft: () -> Unit = {},
    onDismiss: (() -> Unit)? = null,
    create: (JSONObject) -> Unit
) {
    val t = tk
    val p = t.p
    val description = draft.description
    val assignee = draft.assignee
    val manualModel = draft.manualModel
    val executionNode = draft.executionNode.ifBlank { "mac" }
    val repository = draft.repository
    val title = draft.title
    val lead = draft.lead
    val criteria = draft.criteria
    val dependsOn = draft.dependsOn
    val autoApprove = draft.autoApprove
    val startNow = draft.startNow
    val imageCount = draft.imageCount
    val imageTargetKey = draft.imageTargetKey
    val presetTaskType = draft.presetTaskType
    val fanoutChannels = draft.fanoutChannels
    val selectedPresetId = draft.selectedPresetId
    val attachments = draft.attachments
    val ctx = LocalContext.current
    val ioScope = rememberCoroutineScope()
    val latestDraft by rememberUpdatedState(draft)
    val latestOnDraftChange by rememberUpdatedState(onDraftChange)
    var pendingCameraUri by remember { mutableStateOf<Uri?>(null) }
    var undoRemoved by remember { mutableStateOf<Pair<Int, StagedAttachment>?>(null) }
    LaunchedEffect(undoRemoved) {
        if (undoRemoved != null) {
            delay(4200)
            undoRemoved = null
        }
    }

    fun ingestUrisAsync(uris: List<Uri>, defaultName: String? = null) {
        if (uris.isEmpty()) return
        ioScope.launch {
            val (nextAtts, warn) = withContext(Dispatchers.IO) {
                stageComposerUris(ctx, uris, latestDraft.attachments, defaultName)
            }
            latestOnDraftChange(latestDraft.copy(attachments = nextAtts))
            if (warn != null) {
                Toast.makeText(ctx, warn, Toast.LENGTH_SHORT).show()
            }
        }
    }

    val albumLauncher = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(20)) { uris ->
        ingestUrisAsync(uris)
    }
    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val captured = pendingCameraUri
        pendingCameraUri = null
        if (ok && captured != null) {
            ingestUrisAsync(listOf(captured), "拍照_${System.currentTimeMillis() % 100000}.jpg")
        }
    }
    val docsLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        ingestUrisAsync(uris)
    }
    var repoQuery by rememberSaveable { mutableStateOf("") }
    var repoOpen by rememberSaveable { mutableStateOf(false) }
    var more by rememberSaveable { mutableStateOf(dependsOn.isNotBlank()) }
    var sending by remember { mutableStateOf(false) }
    LaunchedEffect(enabled) { if (enabled) sending = false }
    LaunchedEffect(dependsOn) { if (dependsOn.isNotBlank()) more = true }

    val defaultProj = remember(projects) {
        projects.firstOrNull { it.optString("name") == "agent-console" } ?: projects.firstOrNull()
    }
    val draftInv = remember(initialDraft) { initialDraft?.let(::resolveAndroidExpiringInvocation) }
    val draftPresets = remember(initialDraft, defaultProj) {
        initialDraft?.let { buildAndroidExpiringPresets(it, defaultProj?.optString("name") ?: "agent-console") }.orEmpty()
    }

    fun applyPreset(tpl: ExpiringPresetTemplate) {
        onDraftChange(
            draft.copy(
                selectedPresetId = tpl.id,
                title = tpl.title,
                description = tpl.description,
                criteria = tpl.criteria,
                assignee = tpl.assignee,
                lead = tpl.lead,
                imageTargetKey = tpl.imageTargetKey,
                presetTaskType = tpl.taskType,
                imageCount = tpl.imageCount,
                fanoutChannels = tpl.fanoutChannels,
                repository = if (tpl.bindProject) defaultProj?.optString("path").orEmpty() else "",
                startNow = true
            )
        )
    }

    LaunchedEffect(initialDraft?.id, draftPresets.size) {
        if (initialDraft != null && draftPresets.isNotEmpty() && draftPresets.none { it.id == selectedPresetId }) {
            applyPreset(draftPresets.first())
        }
    }

    val activeImageTarget = remember(imageTargetKey) { androidImageTargets.firstOrNull { it.key == imageTargetKey } }
    val isAliceOnly = activeImageTarget?.aliceOnly == true || draftInv?.aliceOnly == true
    val isArena = fanoutChannels.size >= 2
    val isImageTask = isArena || isAliceOnly || assignee == "cloudbase-image" || activeImageTarget != null || initialDraft?.isImageModel == true
    LaunchedEffect(isImageTask, isAliceOnly) {
        if (isAliceOnly && assignee != "alice") onDraftChange(draft.copy(assignee = "alice"))
        else if (isImageTask && (assignee == "grok" || assignee == "codex" || assignee == "dot")) onDraftChange(draft.copy(assignee = "whale"))
    }
    val selectedProj = remember(projects, repository) { projects.firstOrNull { it.optString("path") == repository } }
    val macOnlyProject = selectedProj != null && selectedProj.has("win_supported") && !selectedProj.optBoolean("win_supported", true)
    val cloudOnlyAgent = assignee in listOf("alice", "dot", "grok", "cloudbase-image")
    val winAllowed = !macOnlyProject && !cloudOnlyAgent && !isImageTask
    LaunchedEffect(winAllowed, executionNode) {
        if (!winAllowed && executionNode == "win") onDraftChange(draft.copy(executionNode = "mac"))
    }
    val winNodeObj = remember(nodes) { nodes.firstOrNull { it.optString("id") == "win" } }
    val trimmedRepo = repository.trim()
    val validRepoPath = trimmedRepo.startsWith("/") || (executionNode == "win" && (
        Regex("^[A-Za-z]:[\\\\/]").containsMatchIn(trimmedRepo) ||
            trimmedRepo.startsWith("\\\\") ||
            Regex("^(?:https?://|ssh://|git@)", RegexOption.IGNORE_CASE).containsMatchIn(trimmedRepo)
        ))
    val repoInvalid = !isImageTask && trimmedRepo.isNotEmpty() && (assignee == "grok" || !validRepoPath)
    val canSend = enabled && description.isNotBlank() && !repoInvalid && !(isImageTask && assignee == "grok") && !(isAliceOnly && assignee != "alice")
    val focus = remember { MutableInteractionSource() }
    val focused by focus.collectIsFocusedAsState()
    val border by animateColorAsState(if (focused) p.text.copy(alpha = .4f) else p.border, motion(), label = "composerBorder")

    fun submitTaskNow(forceStart: Boolean? = null) {
        if (!canSend || sending) return
        sending = true
        val effStart = forceStart ?: (startNow && (isArena || assignee.isNotEmpty()))
        val data = json(
            "description" to description.trim(),
            "lead" to lead,
            "execution_node" to if (winAllowed) executionNode else "mac",
            "auto_approve" to autoApprove,
            "start_now" to effStart
        )
        if (title.isNotBlank()) data.put("title", title.trim())
        if (criteria.isNotBlank()) data.put("acceptance_criteria", criteria.trim())
        if (dependsOn.isNotBlank()) data.put("depends_on", dependsOn)
        if (isArena) {
            data.put("task_type", "image")
            val arenaSpec = json("count" to imageCount)
            if (draftInv != null) arenaSpec.put("expiring_consume", true)
            data.put("spec", arenaSpec)
            data.put("fanout_channels", JSONArray(fanoutChannels))
            data.put("count_per_channel", imageCount)
            data.put("auto_approve_children", autoApprove)
        } else {
            if (assignee.isNotEmpty()) data.put("assignee", assignee)
            if (manualModel.isNotBlank()) data.put("manual_model", manualModel.trim())
            if (!isImageTask && repository.isNotBlank()) data.put("repository", repository.trim())
            if (isImageTask) data.put("task_type", if (presetTaskType == "video") "video" else "image")
            val specObj = JSONObject()
            if (isImageTask) specObj.put("count", imageCount)
            if (draftInv != null) {
                if (!draftInv.aliceOnly) specObj.put("expiring_consume", true)
                draftInv.executionMode?.let { specObj.put("execution_mode", it) }
                draftInv.targetAssetId?.let { specObj.put("target_asset_id", it) }
                draftInv.targetProvider?.let { specObj.put("target_provider", it) }
                draftInv.targetModel?.let { specObj.put("target_model", it) }
                specObj.put("target_name", draftInv.targetName)
            } else if (activeImageTarget != null) {
                activeImageTarget.executionMode?.let { specObj.put("execution_mode", it) }
                activeImageTarget.targetAssetId?.let { specObj.put("target_asset_id", it) }
                activeImageTarget.targetProvider?.let { specObj.put("target_provider", it) }
                activeImageTarget.targetModel?.let { specObj.put("target_model", it) }
                specObj.put("target_name", activeImageTarget.label)
            }
            if (specObj.length() > 0) data.put("spec", specObj)
        }
        create(data)
    }

    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("新建任务", style = MaterialTheme.typography.titleLarge, color = p.text, modifier = Modifier.weight(1f))
        if (draft.hasContent || initialDraft != null) {
            AppButton("清空草稿", onResetDraft, kind = BtnKind.GHOST, small = true)
        }
        if (onDismiss != null) {
            AppButton("收起 ✕", onDismiss, kind = BtnKind.OUTLINE, small = true)
        }
    }
    if (initialDraft != null && draftPresets.isNotEmpty()) {
        val bannerColor = if (initialDraft.isAliceBrowserOnly) p.info else p.act
        Panel(accent = bannerColor) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                InlineIcon(if (initialDraft.isAliceBrowserOnly) UiIcons.Language else UiIcons.Bolt, bannerColor, 15.dp)
                StatusTag(
                    when {
                        initialDraft.isAliceBrowserOnly -> "远端专属浏览器生图/视频"
                        initialDraft.isImageModel -> "生图临期快消"
                        else -> "文本模型临期快消"
                    },
                    if (initialDraft.isAliceBrowserOnly) Tone.INFO else Tone.WARN
                )
                Text(initialDraft.name, color = p.text, fontWeight = FontWeight.SemiBold, fontSize = 13.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                AppButton("退出预建", { onDraftChange(draft.copy(presetTaskType = "image", selectedPresetId = null)); onClearDraft() }, kind = BtnKind.GHOST, small = true)
            }
            var variantIdx by rememberSaveable(initialDraft.id, selectedPresetId) { mutableStateOf(0) }
            val activeTpl = draftPresets.firstOrNull { it.id == selectedPresetId } ?: draftPresets.first()
            Muted("已按卡片类型预建任务模板，可直接执行、切换类别或点击末尾「换个提示词」随机刷新：")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (tpl in draftPresets) {
                    FilterPill(tpl.chipLabel, selectedPresetId == tpl.id, { variantIdx = 0; applyPreset(tpl) })
                }
                if (activeTpl.variants.size > 1) {
                    FilterPill("换个提示词", false, icon = Icons.Default.Refresh, onClick = {
                        val pool = activeTpl.variants
                        val step = 1 + kotlin.random.Random.nextInt(pool.size - 1)
                        val nextIdx = (variantIdx + step) % pool.size
                        variantIdx = nextIdx
                        val picked = pool[nextIdx]
                        applyPreset(
                            activeTpl.copy(
                                title = picked.title,
                                description = picked.description,
                                imageCount = picked.imageCount ?: activeTpl.imageCount
                            )
                        )
                    })
                }
            }
            AppButton(
                text = "立即创建并执行此任务",
                icon = Icons.Default.PlayArrow,
                onClick = { submitTaskNow(forceStart = true) },
                modifier = Modifier.fillMaxWidth(),
                enabled = canSend,
                loading = sending && !enabled
            )
        }
    } else {
        Muted("收起后原填写内容自动保留；标题默认取第一行，本地项目可下拉点选。")
    }
    Column(Modifier.fillMaxWidth().clip(t.shape).background(p.surface).border(if (focused) 1.5.dp else 1.dp, border, t.shape)) {
        Box(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 12.dp)) {
            if (description.isEmpty()) Text("描述你要完成的任务…\n例如：选中 agent-console 项目，检查并优化巡检面板展示", color = p.muted, fontSize = 15.sp, lineHeight = 22.sp)
            BasicTextField(
                value = description,
                onValueChange = { onDraftChange(draft.copy(description = it)) },
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 120.dp, max = 320.dp)
                    .contentReceiver { transferable ->
                        val uris = extractUrisFromClipData(transferable.clipEntry.clipData)
                        if (uris.isNotEmpty()) {
                            ingestUrisAsync(uris)
                            transferable.consume { item -> item.uri != null }
                        } else {
                            transferable
                        }
                    },
                textStyle = TextStyle(color = p.text, fontSize = 15.sp, lineHeight = 22.sp),
                cursorBrush = SolidColor(p.text),
                minLines = 5,
                maxLines = 16,
                interactionSource = focus
            )
        }
        AnimatedVisibility(attachments.isNotEmpty()) {
            QuietComposerAttachmentStrip(
                attachments = attachments,
                onRemove = { target ->
                    val idx = attachments.indexOfFirst { it.id == target.id }
                    if (idx >= 0) {
                        undoRemoved = idx to target
                        onDraftChange(draft.copy(attachments = attachments.filterNot { it.id == target.id }))
                    }
                },
                onInsertRef = { target ->
                    val refToken = "`inputs/${target.name}`"
                    val sep = if (description.isEmpty() || description.endsWith(' ') || description.endsWith('\n')) "" else " "
                    onDraftChange(draft.copy(description = "$description$sep$refToken "))
                    Toast.makeText(ctx, "已插入引用 inputs/${target.name}", Toast.LENGTH_SHORT).show()
                }
            )
        }
        val curUndo = undoRemoved
        AnimatedVisibility(curUndo != null) {
            if (curUndo != null) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(start = 14.dp, end = 14.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        "已移除 ${curUndo.second.name}",
                        color = p.muted,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Text(
                        "撤销",
                        color = p.info,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .clip(t.shapeSm)
                            .clickable {
                                val next = attachments.toMutableList()
                                next.add(curUndo.first.coerceIn(0, next.size), curUndo.second)
                                onDraftChange(draft.copy(attachments = next))
                                undoRemoved = null
                            }
                            .padding(horizontal = 6.dp, vertical = 2.dp)
                    )
                }
            }
        }
        if (isImageTask) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp).padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Muted("目标模型")
                    for (tgt in androidImageTargets) {
                        FilterPill(tgt.label, imageTargetKey == tgt.key, {
                            onDraftChange(
                                draft.copy(
                                    imageTargetKey = tgt.key,
                                    assignee = tgt.assignee,
                                    lead = tgt.lead,
                                    fanoutChannels = emptyList(),
                                    repository = ""
                                )
                            )
                        })
                    }
                }
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Muted("出图张数 (${imageCount}张)")
                    FilterPill("−", false, { onDraftChange(draft.copy(imageCount = (imageCount - 1).coerceIn(1, 20))) }, enabled = imageCount > 1)
                    for (cnt in listOf(1, 2, 4, 8, 12, 20)) {
                        FilterPill("${cnt}张", imageCount == cnt, { onDraftChange(draft.copy(imageCount = cnt)) })
                    }
                    FilterPill("＋", false, { onDraftChange(draft.copy(imageCount = (imageCount + 1).coerceIn(1, 20))) }, enabled = imageCount < 20)
                    if (isArena) StatusTag("对比 ${fanoutChannels.size} 通道", Tone.INFO)
                    else if (isAliceOnly) StatusTag("仅限远端浏览器间接跑", Tone.INFO)
                    else StatusTag("单模型调用", Tone.INFO)
                }
            }
        }
        AnimatedVisibility(repoOpen) {
            Column(Modifier.padding(horizontal = 14.dp).padding(bottom = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Field(repoQuery, { repoQuery = it }, "选择本地项目（或输入自定义绝对路径）", placeholder = "输入项目名筛选，如 agent-console")
                val q = repoQuery.trim().lowercase()
                val filtered = projects.filter { proj ->
                    q.isEmpty() || proj.optString("name").lowercase().contains(q) || proj.optString("path").lowercase().contains(q)
                }.take(16)
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    FilterPill("不绑定项目", repository.isBlank(), { onDraftChange(draft.copy(repository = "")); repoOpen = false })
                    for (proj in filtered) {
                        val path = proj.optString("path")
                        val name = proj.optString("name")
                        FilterPill(name, repository == path, { onDraftChange(draft.copy(repository = path)); repoQuery = ""; repoOpen = false })
                    }
                }
                if (repoQuery.trim().startsWith("/")) {
                    AppButton("使用路径 ${repoQuery.trim()}", { onDraftChange(draft.copy(repository = repoQuery.trim())); repoOpen = false }, kind = BtnKind.OUTLINE, small = true)
                }
                if (repository.isNotBlank()) Mono("已选目录：$repository", color = p.text, lines = 2)
                if (repoInvalid) Text(if (assignee == "grok") "Grok 仅接受文本调研，请选「不绑定项目」" else "需要 Mac 绝对路径", color = p.err, fontSize = 12.sp)
            }
        }
        HorizontalDivider(color = p.border)
        val willStartNow = startNow && (isArena || assignee.isNotEmpty())
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp)
        ) {
            FlowRow(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                AgentMenu(assignee, true, hasGrok && !isImageTask, { next ->
                    onDraftChange(
                        draft.copy(
                            assignee = next,
                            manualModel = "",
                            fanoutChannels = emptyList(),
                            imageTargetKey = if (next != "cloudbase-image" && next != "whale" && next != "alice") "" else imageTargetKey,
                            repository = if (next == "grok" || next == "cloudbase-image") "" else repository
                        )
                    )
                }, aliceOnly = isAliceOnly, hideCodex = isImageTask) { open ->
                    ToolChip(
                        if (isAliceOnly) "远端(浏览器) ▾" else if (assignee.isEmpty()) "暂不分派 ▾" else "${agentLabel(assignee)} ▾",
                        assignee.isNotEmpty(),
                        open,
                        leading = assignee.takeIf { it.isNotEmpty() }?.let { { AgentAvatar(it, size = 20.dp) } }
                    )
                }
                if (assignee.isNotEmpty() && !isAliceOnly && !isArena) {
                    var modelMenuOpen by remember { mutableStateOf(false) }
                    val (defaultModelLabel, modelOpts) = remember(assignee, modelCatalog) {
                        resolveAndroidExecutorModels(assignee, modelCatalog)
                    }
                    val shortManual = remember(manualModel) {
                        manualModel.trim().let { m ->
                            if (m.isEmpty()) "默认模型"
                            else if (assignee in setOf("whale", "dsh")) m
                            else m.substringAfter('/')
                        }
                    }
                    ToolChip(
                        "$shortManual ▾",
                        manualModel.isNotBlank(),
                        { modelMenuOpen = true },
                        modifier = Modifier.widthIn(max = 168.dp),
                        compact = true
                    )
                    if (modelMenuOpen) {
                        ModelPickerDialog(
                            executorLabel = agentLabel(assignee),
                            defaultLabel = defaultModelLabel,
                            options = modelOpts,
                            selected = manualModel,
                            onPick = { onDraftChange(draft.copy(manualModel = it)); modelMenuOpen = false },
                            onDismiss = { modelMenuOpen = false }
                        )
                    }
                }
                if (winAllowed) {
                    ToolChip(
                        if (executionNode == "win") "Win" else "Mac",
                        executionNode == "win",
                        { onDraftChange(draft.copy(executionNode = if (executionNode == "win") "mac" else "win")) },
                        icon = UiIcons.Computer
                    )
                }
                if (!isImageTask) {
                    ToolChip(
                        if (repository.isBlank()) "选择项目 ▾" else repository.trim().substringAfterLast('/') + " ▾",
                        repository.isNotBlank(),
                        { repoOpen = !repoOpen },
                        modifier = Modifier.widthIn(max = 180.dp),
                        icon = UiIcons.Folder
                    )
                }
                ToolChip(
                    if (willStartNow) "✓ 即跑" else "仅建",
                    willStartNow,
                    { onDraftChange(draft.copy(startNow = !startNow)) },
                    compact = true
                )
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                QuietComposerPlusMenuButton(
                    attachmentCount = attachments.size,
                    onPickAlbum = {
                        albumLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    },
                    onTakePhoto = {
                        runCatching {
                            val dir = File(ctx.cacheDir, "composer_captures").apply { mkdirs() }
                            val photoFile = File(dir, "capture_${System.currentTimeMillis()}.jpg")
                            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", photoFile)
                            pendingCameraUri = uri
                            cameraLauncher.launch(uri)
                        }.onFailure {
                            Toast.makeText(ctx, "无法拉起相机", Toast.LENGTH_SHORT).show()
                        }
                    },
                    onPickFiles = {
                        docsLauncher.launch(arrayOf("*/*"))
                    }
                )
                Row(
                    Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    ToolChip("生图", isImageTask, icon = UiIcons.Palette, compact = true, onClick = {
                        if (isImageTask && initialDraft == null) {
                            onDraftChange(
                                draft.copy(
                                    imageTargetKey = "",
                                    presetTaskType = "image",
                                    fanoutChannels = emptyList(),
                                    assignee = if (assignee == "cloudbase-image" || isAliceOnly) "whale" else assignee
                                )
                            )
                        } else if (!isImageTask) {
                            onDraftChange(
                                draft.copy(
                                    imageTargetKey = "cloudbase-hy-image",
                                    assignee = "cloudbase-image",
                                    repository = ""
                                )
                            )
                        }
                    })
                    ToolChip("更多", more, { more = !more }, compact = true, icon = Icons.Default.Settings)
                }
                SubmitTaskPill(
                    if (willStartNow) "创建并开始" else "创建任务",
                    canSend,
                    sending && !enabled
                ) { submitTaskNow() }
            }
        }
    }
    if (dependsOn.isNotBlank()) {
        val linkedTitle = tasks.firstOrNull { it.optString("id") == dependsOn }?.optString("title").orEmpty()
        Row(
            Modifier.fillMaxWidth()
                .clip(tk.shapeSm)
                .background(p.surface2)
                .border(1.dp, p.border, tk.shapeSm)
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            InlineIcon(UiIcons.Repeat, p.accent, 14.dp)
            Text(
                buildString {
                    append("已关联前置 #${dependsOn.take(6)}")
                    if (linkedTitle.isNotBlank()) append(" · $linkedTitle")
                },
                color = p.text,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(
                "取消关联",
                color = p.muted,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                softWrap = false,
                modifier = Modifier
                    .clip(tk.shapeSm)
                    .clickable { onDraftChange(draft.copy(dependsOn = "")) }
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
        }
    }
    AnimatedVisibility(more) {
        Panel {
            Heading("更多与流水线选项")
            Field(title, { onDraftChange(draft.copy(title = it)) }, "标题（可选，默认取第一行）")
            AgentMenu(lead, false, hasGrok, { onDraftChange(draft.copy(lead = it)) }) { open ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Muted("负责人"); ToolChip("${agentLabel(lead)} ▾", true, open, leading = { AgentAvatar(lead) })
                }
            }
            if (tasks.isNotEmpty() || dependsOn.isNotBlank()) {
                var depMenu by remember { mutableStateOf(false) }
                val depTitle = tasks.firstOrNull { it.optString("id") == dependsOn }?.optString("title")
                val depOptions = remember(tasks, dependsOn) {
                    val base = tasks.filter { !it.optBoolean("managed_job") }.take(25).toMutableList()
                    if (dependsOn.isNotBlank() && base.none { it.optString("id") == dependsOn }) {
                        val extra = tasks.firstOrNull { it.optString("id") == dependsOn }
                            ?: JSONObject().put("id", dependsOn).put("title", "衍生前置任务")
                        base.add(0, extra)
                    }
                    base
                }
                Box {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Muted("前置任务")
                        ToolChip(depTitle?.let { "#${dependsOn.take(6)} · ${it.take(12)} ▾" }
                            ?: (if (dependsOn.isNotBlank()) "#${dependsOn.take(6)} · 衍生前置任务 ▾" else "无前置依赖 ▾"),
                            dependsOn.isNotBlank(), { depMenu = true })
                    }
                    DropdownMenu(depMenu, { depMenu = false }, containerColor = p.surface2, shape = tk.shapeSm) {
                        DropdownMenuItem(text = { Text("无前置依赖", color = p.muted) }, onClick = { onDraftChange(draft.copy(dependsOn = "")); depMenu = false })
                        for (item in depOptions) {
                            val tid = item.optString("id")
                            DropdownMenuItem(
                                text = { Text("#${tid.take(6)} · ${item.optString("title")}", color = p.text, fontWeight = if (tid == dependsOn) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                onClick = { onDraftChange(draft.copy(dependsOn = tid)); depMenu = false }
                            )
                        }
                    }
                }
            }
            SwitchRow("完成后自动验收（用于流水线中间步骤）", autoApprove, { onDraftChange(draft.copy(autoApprove = it)) })
            Field(criteria, { onDraftChange(draft.copy(criteria = it)) }, "验收标准（可选）", 2)
        }
    }
    if (executionNode == "win" && winAllowed) {
        val tailOk = winNodeObj?.optBoolean("tailscale_online") == true
        val workerOk = winNodeObj?.optBoolean("worker_online") == true && winNodeObj.optBoolean("heartbeat_fresh")
        val agentKey = when (assignee) {
            "whale", "dsh" -> "dsh"
            "codex", "codex-plan", "codex-review" -> "codex"
            "gemini", "gemini-plan" -> "gemini"
            "claude", "claude-plan" -> "claude"
            else -> assignee
        }
        val agentObj = winNodeObj?.optJSONObject("agents")?.optJSONObject(agentKey)
        val agentReady = agentObj?.optBoolean("ready") == true
        val allOk = tailOk && workerOk && agentReady
        Panel(accent = if (allOk) null else p.warn) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusTag(if (allOk) "Win 节点三项门禁通过" else "Win 节点未就绪 · 将留 Hub 排队", if (allOk) Tone.OK else Tone.WARN)
                Mono(winNodeObj?.nullableString("tailscale_ip") ?: "配置的 Tailscale 地址")
            }
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusTag(if (tailOk) "① Tailscale 在线" else "① Tailscale 离线", if (tailOk) Tone.OK else Tone.ERR)
                StatusTag(if (workerOk) "② 心跳新鲜" else "② 服务离线/超时", if (workerOk) Tone.OK else Tone.ERR)
                StatusTag(if (agentReady) "③ ${agentLabel(assignee)} 就绪" else "③ ${agentLabel(assignee)} 未就绪", if (agentReady) Tone.OK else Tone.ERR)
            }
            if (!allOk) Muted("任一健康检查不通过均禁止静默派发，任务保留在 Hub 队列并标明卡点，Win 恢复后自动续派。")
        }
    } else if (macOnlyProject) {
        Muted("当前为 macOS .app 类工程，仅允许在 Mac 节点构建发布。")
    }
    when (assignee) {
        "dot" -> Muted("本机 Codex：继承 ~/.codex 配置与记忆，并具备接口控制台全部调用权限。")
        "grok" -> Muted("Grok 直接调用免费账号，用量不入账。")
        "gemini", "claude" -> Muted("经 Antigravity 通道受控执行，额度策略与新鲜度门禁以 Hub 为准。")
        "alice" -> Muted(
            if (isAliceOnly) "已锁定远端协同：该特殊资产仅支持由远端协同在浏览器操作界面间接跑生图/生视频并回执结果。"
            else "任务会发到飞书聊天室或本地信箱等待「回执 #短号」后自动转为待验收。"
        )
    }
}
