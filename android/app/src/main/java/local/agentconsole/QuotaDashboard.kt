package local.agentconsole

import java.time.Duration
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

internal typealias DashboardJson = Map<String, Any?>

internal fun JSONObject.dashboardJson(): DashboardJson = keys().asSequence().associateWith { jsonValue(opt(it)) }
private fun jsonValue(value: Any?): Any? = when {
    value == null || value === JSONObject.NULL -> null
    value is JSONObject -> value.dashboardJson()
    value is JSONArray -> (0 until value.length()).map { jsonValue(value.opt(it)) }
    else -> value
}

@Suppress("UNCHECKED_CAST")
private fun Any?.jsonObject(): DashboardJson? = this as? DashboardJson
private fun DashboardJson.obj(key: String) = this[key].jsonObject().orEmpty()
private fun DashboardJson.list(key: String) = (this[key] as? List<*>)?.mapNotNull { it.jsonObject() }.orEmpty()
private fun DashboardJson.text(key: String) = (this[key] as? String)?.takeIf { it.isNotBlank() }
private fun DashboardJson.number(key: String) = (this[key] as? Number)?.toDouble()?.takeIf { it.isFinite() }
private fun DashboardJson.count(key: String) = number(key)?.takeIf { it >= 0 && it <= Long.MAX_VALUE.toDouble() && it % 1.0 == 0.0 }?.toLong()
private fun DashboardJson.time(key: String) = text(key)?.let { runCatching { Instant.parse(it) }.getOrNull() }

internal enum class QuotaStatus(val label: String) {
    VERIFIED("已核验"), STALE("读数陈旧"), UNKNOWN("未知");
    companion object {
        fun from(value: String?) = when (value) {
            "verified" -> VERIFIED
            "stale" -> STALE
            else -> UNKNOWN
        }
    }
}

internal enum class QuotaFilter(val label: String) { ALL("全部"), VERIFIED("已核验"), ATTENTION("需关注") }
internal data class QuotaBalance(val amount: Double?, val unit: String?)
internal data class QuotaWindow(val name: String, val remaining: Double?, val resetsAt: Instant?)
internal data class QuotaBatch(val remaining: Double?, val unit: String?, val expiresAt: Instant?) {
    fun expiringSoon(now: Instant) = expiresAt?.let {
        val until = Duration.between(now, it)
        !until.isNegative && until <= Duration.ofHours(24)
    } ?: false

    fun expiringWithinWeek(now: Instant) = expiresAt?.let {
        val until = Duration.between(now, it)
        !until.isNegative && until <= Duration.ofDays(7)
    } ?: false
}
internal data class ProviderQuota(
    val provider: String, val name: String, val accountId: String?, val readAt: Instant?, val status: QuotaStatus,
    val balance: QuotaBalance?, val windows: List<QuotaWindow>, val batches: List<QuotaBatch>,
    val account: String? = null, val tierGroup: String = "unknown", val tierRank: Int = 9, val tierLabel: String? = null,
    val level: String = "unknown", val models: List<String> = emptyList(),
    val expiryState: String? = null, val expiryAt: Instant? = null,
    val statusNote: String? = null, val needsRelogin: Boolean = false
) {
    val lowBalance: Boolean
        get() = provider == "codex-pool" && balance?.unit.equals("USD", ignoreCase = true) &&
            (balance?.amount?.let { it < 5 } == true)
}

internal data class QuotaRun(
    val taskId: String?, val title: String, val route: String, val state: String?,
    val startedAt: Instant?, val tokens: Long?, val usd: Double?, val attribution: String, val outcome: String? = null,
    val executionNode: String = "mac", val agent: String? = null
)
internal data class NodeAgentUsageCell(
    val nodeId: String,
    val agent: String,
    val runs: Long,
    val completedRuns: Long,
    val failedRuns: Long,
    val totalTokens: Long,
    val totalCostUsd: Double,
    val lastRunAt: Instant?
)
internal data class QuotaDashboard(
    val collectedAt: Instant?, val recommendation: String?, val routeStatus: String?,
    val unauthorized: Long?, val reconciling: Long?, val unverified: Long?, val sharedPoolUsd: Double?,
    val passed: Long?, val deliverySeconds: Double?, val providers: List<ProviderQuota>, val runs: List<QuotaRun>,
    val quarantinedToday: List<String> = emptyList(),
    val nodeAgentUsage: List<NodeAgentUsageCell> = emptyList()
)

internal data class ExternalAssetItem(
    val id: String,
    val category: String,
    val name: String,
    val provider: String,
    val unit: String,
    val remaining: Double?,
    val total: Double?,
    val used: Double?,
    val expiresAt: Instant?,
    val note: String?
) {
    fun isExpired(now: Instant): Boolean = expiresAt != null && !expiresAt.isAfter(now)
    fun isExpiringSoon(now: Instant): Boolean = expiresAt?.let {
        val d = Duration.between(now, it)
        !d.isNegative && d <= Duration.ofDays(7)
    } ?: false
    fun isActionableExpiring(now: Instant): Boolean =
        !isExpired(now) && (remaining == null || remaining > 0.0) && isExpiringSoon(now)
    val isAliceBrowserOnly: Boolean
        get() = id in setOf("alice-flow-browser", "alice-gemini-browser") || provider == "remote-collab"
}

internal data class ExpiringSource(
    val id: String,
    val category: String,
    val name: String,
    val provider: String,
    val remainingText: String,
    val expiresAt: Instant? = null
) {
    val isAliceBrowserOnly: Boolean
        get() = id in setOf("alice-flow-browser", "alice-gemini-browser") || provider == "remote-collab"
    val isImageModel: Boolean
        get() {
            val hay = "$id $category $name $provider $remainingText".lowercase()
            return isAliceBrowserOnly || category in listOf("image", "video_image") ||
                Regex("""image|vision|paint|draw|flux|sdxl|hy-image|qwen-mt-image|qwen-image|starter-media|nano|flow|生图|生视频|图像|视觉|张""").containsMatchIn(hay)
        }
}

internal data class ExpiringInvocationSpec(
    val assignee: String,
    val lead: String,
    val imageTargetKey: String = "",
    val targetAssetId: String? = null,
    val targetProvider: String? = null,
    val targetModel: String? = null,
    val targetName: String,
    val aliceOnly: Boolean = false,
    val executionMode: String? = null
)

/** Who expires is who gets called; if a single model/pack cannot be invoked as a top-level agent directly, default to DSH (whale) associated call. */
internal fun resolveAndroidExpiringInvocation(src: ExpiringSource): ExpiringInvocationSpec {
    val id = src.id.lowercase()
    val prov = src.provider.lowercase()
    val label = src.name.ifBlank { src.provider.ifBlank { "临期资源" } }
    return when {
        id == "alice-flow-browser" ->
            ExpiringInvocationSpec("alice", "alice", "alice-flow-browser", "alice-flow-browser", "remote-collab", "flow-browser", label, aliceOnly = true, executionMode = "alice_browser")
        id == "alice-gemini-browser" || prov == "remote-collab" ->
            ExpiringInvocationSpec("alice", "alice", "alice-gemini-browser", src.id.ifBlank { "alice-gemini-browser" }, "remote-collab", "gemini-browser", label, aliceOnly = true, executionMode = "alice_browser")
        id == "cloudbase-hy-image" || (prov == "cloudbase" && src.isImageModel) ->
            ExpiringInvocationSpec("cloudbase-image", "whale", "cloudbase-hy-image", src.id.ifBlank { "cloudbase-hy-image" }, "cloudbase", "hy-image-v3.5-preview", label)
        id == "bailian-qwen-mt-image" ->
            ExpiringInvocationSpec("whale", "whale", "bailian-qwen-mt-image", "bailian-qwen-mt-image", "bailian", "qwen-mt-image-2.0", label)
        id == "bailian-qwen-image-21" ->
            ExpiringInvocationSpec("whale", "whale", "bailian-qwen-image-21", "bailian-qwen-image-21", "bailian", "qwen-image-2.1", label)
        id == "google-pro-nano" || prov == "gemini" || (prov.contains("google") && src.isImageModel) ->
            ExpiringInvocationSpec("gemini", "gemini", "gemini-image", src.id.ifBlank { "google-pro-nano" }, "antigravity", null, label)
        id == "kaggle-gpu-t4x2" || id == "colab-pro-plus" || prov in listOf("alice", "kaggle") ->
            ExpiringInvocationSpec("alice", "alice", "alice-gpu", src.id.ifBlank { null }, prov.ifBlank { "alice" }, null, label)
        prov == "codex" ->
            ExpiringInvocationSpec("codex", "codex", "", src.id.ifBlank { null }, "codex", null, label)
        prov == "claude" ->
            ExpiringInvocationSpec("claude", "claude", "", src.id.ifBlank { null }, "antigravity", null, label)
        id == "qiniu-conatus" || prov in listOf("qiniu", "qnaigc") ->
            ExpiringInvocationSpec("whale", "whale", "", src.id.ifBlank { "qiniu-conatus" }, "qnaigc", "deepseek/deepseek-v4.1-flash-1017", label)
        id == "zhipu-starter-media" || prov in listOf("zhipu", "zhipu-2") ->
            ExpiringInvocationSpec("whale", "whale", "", src.id.ifBlank { null }, "zhipu-2", "glm-4.6v-flash", label)
        else ->
            ExpiringInvocationSpec("whale", "whale", "", src.id.ifBlank { null }, src.provider.ifBlank { null }, null, label)
    }
}

internal data class ExpiringPromptVariant(
    val title: String,
    val description: String,
    val imageCount: Int? = null
)

internal data class ExpiringPresetTemplate(
    val id: String,
    val chipLabel: String,
    val title: String,
    val description: String,
    val criteria: String,
    val assignee: String,
    val lead: String = "whale",
    val imageTargetKey: String = "",
    val imageCount: Int = 4,
    val fanoutChannels: List<String> = emptyList(),
    val bindProject: Boolean = false,
    val taskType: String = "image",
    val variants: List<ExpiringPromptVariant> = emptyList()
)

internal fun formatCleanAndroidModelLabel(src: ExpiringSource, inv: ExpiringInvocationSpec): String {
    val rawName = src.name.trim()
    val model = inv.targetModel?.trim().orEmpty()
    val provCn = when (inv.targetProvider?.lowercase() ?: src.provider.lowercase()) {
        "bailian" -> "百炼"
        "cloudbase" -> "CloudBase 混元"
        "qiniu", "qnaigc" -> "七牛云"
        "zhipu", "zhipu-2" -> "智谱"
        "gemini", "antigravity" -> "Gemini"
        else -> ""
    }
    val stripped = rawName
        .replace(Regex("""（[^）]*）"""), "")
        .replace(Regex("""\([^)]*\)"""), "")
        .replace(Regex("""\s*(体验包|资源包|额度包|生图包|免费池|赠送包|特惠包|体验额度|批生图).*$"""), "")
        .trim()
    if (model.isNotEmpty()) {
        if (stripped.isNotEmpty() && stripped.lowercase().contains(model.lowercase())) return stripped
        if (provCn.isNotEmpty()) return "$provCn $model"
        return model
    }
    return stripped.ifEmpty { rawName.ifEmpty { "目标模型" } }
}

internal fun buildAndroidExpiringPresets(src: ExpiringSource, defaultProjectName: String = "agent-console"): List<ExpiringPresetTemplate> {
    val inv = resolveAndroidExpiringInvocation(src)
    val cleanModel = formatCleanAndroidModelLabel(src, inv)
    if (inv.aliceOnly) {
        val isFlow = src.id.equals("alice-flow-browser", ignoreCase = true)
        val shortPortal = if (isFlow) "Flow" else "Gemini"
        return listOf(
            ExpiringPresetTemplate(
                id = "alice-browser-vid",
                chipLabel = "🎬 动态视频（推荐）",
                title = "[远端浏览器生视频] $shortPortal · 晨雾海岸电影感推进短片",
                description = "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成一段 5~8 秒高清电影感动态视频：清晨海岸礁石薄雾，镜头缓慢推进，金色晨光穿透海雾洒在浪花表面，完成后将视频回执至本任务。",
                criteria = "仅限远端协同通道在浏览器操作界面间接执行完成并回传视频产物。",
                assignee = "alice",
                lead = "alice",
                imageTargetKey = inv.imageTargetKey,
                imageCount = 1,
                fanoutChannels = emptyList(),
                taskType = "video",
                variants = listOf(
                    ExpiringPromptVariant("[远端浏览器生视频] $shortPortal · 晨雾海岸电影感推进短片", "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成一段 5~8 秒高清电影感动态视频：清晨海岸礁石薄雾，镜头缓慢推进，金色晨光穿透海雾洒在浪花表面，完成后将视频回执至本任务。", 1),
                    ExpiringPromptVariant("[远端浏览器生视频] $shortPortal · 雨夜老街暖光倒影短片", "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成一段 5~8 秒电影感动态视频：雨后青石街巷倒映暖黄橱窗灯光，浅景深焦点平滑过渡，完成后回传视频产物。", 1),
                    ExpiringPromptVariant("[远端浏览器生视频] $shortPortal · 高山草甸云海航拍延时", "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成一段 5~8 秒航拍动态短片：日出时分高山草甸与翻涌云海，光影掠过山脊，完成后回传视频产物。", 1)
                )
            ),
            ExpiringPresetTemplate(
                id = "alice-browser-img",
                chipLabel = "🎨 高清组图",
                title = "[远端浏览器生图] $shortPortal · 自然光影人文与风景组图",
                description = "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成 4 张构图考究、光影通透的高清人文与自然风光组图并回传至任务画廊。",
                criteria = "仅限远端协同通道在浏览器操作界面间接生成高清成图并回传。",
                assignee = "alice",
                lead = "alice",
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                taskType = "image",
                variants = listOf(
                    ExpiringPromptVariant("[远端浏览器生图] $shortPortal · 自然光影人文与风景组图", "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成 4 张构图考究、光影通透的高清人文与自然风光组图并回传至任务画廊。", 4),
                    ExpiringPromptVariant("[远端浏览器生图] $shortPortal · 胶片质感户外生活写真", "请指派远端协同通道在浏览器中打开 $shortPortal，间接生成 4 张 35mm 胶片质感户外生活人物写真（五官与手部自然真实），完成后回传至任务画廊。", 4)
                )
            )
        )
    }
    if (src.isImageModel) {
        if (src.id.equals("bailian-qwen-mt-image", ignoreCase = true) || inv.targetModel == "qwen-mt-image-2.0") {
            return listOf(
                ExpiringPresetTemplate(
                    id = "img-mt-zh",
                    chipLabel = "🌐 海报英译中（推荐）",
                    title = "[图片翻译] $cleanModel · 商业视觉海报英译中",
                    description = "请调用「$cleanModel」将输入原图中的英文视觉文案精准翻译为简体中文，保持原图版式构图与背景光影一致（若未上传原图，将自动生成高清英文商业海报样张完成翻译）。",
                    criteria = "使用 qwen-mt-image-2.0 完成图片内文字翻译并输出高清 PNG 至画廊。",
                    assignee = inv.assignee,
                    lead = inv.lead,
                    imageTargetKey = inv.imageTargetKey,
                    imageCount = 1,
                    fanoutChannels = emptyList(),
                    variants = listOf(
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 商业视觉海报英译中", "请调用「$cleanModel」将输入原图中的英文视觉文案精准翻译为简体中文，保持原图版式构图与背景光影一致（若未上传原图，将自动生成高清英文商业海报样张完成翻译）。", 1),
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 数码产品宣传图中文汉化", "请使用「$cleanModel」识别输入图片中的英文标题与卖点说明并原位翻译为简体中文，保留原有材质底纹与排版对齐。", 1),
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 海外活动主视觉中文化", "请调用「$cleanModel」将输入活动主视觉海报中的英文文案译为自然地道的简体中文，确保字体色彩融合自然。", 1)
                    )
                ),
                ExpiringPresetTemplate(
                    id = "img-mt-multi",
                    chipLabel = "🌏 多语种出海图翻",
                    title = "[图片翻译] $cleanModel · 电商主图英日双语本地化",
                    description = "请调用「$cleanModel」将输入原图中的文案分别翻译为英文 (English) 与日文 (Japanese) 共 2 张本地化视觉成图，用于画廊选片定稿。",
                    criteria = "输出多语种翻译后的高清 PNG。",
                    assignee = inv.assignee,
                    lead = inv.lead,
                    imageTargetKey = inv.imageTargetKey,
                    imageCount = 2,
                    fanoutChannels = emptyList(),
                    variants = listOf(
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 电商主图英日双语本地化", "请调用「$cleanModel」将输入原图中的文案分别翻译为英文 (English) 与日文 (Japanese) 共 2 张本地化视觉成图，用于画廊选片定稿。", 2),
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 出海海报英日韩三语版", "请使用「$cleanModel」将输入海报中的文字依次翻译为英文 (English)、日文 (Japanese) 与韩文 (Korean) 共 3 张本地化版本。", 3),
                        ExpiringPromptVariant("[图片翻译] $cleanModel · 品牌宣传图英法西欧语版", "请调用「$cleanModel」将输入图片文字分别译为英文 (English)、法文 (French) 与西班牙语 (Spanish) 共 3 张高清成图。", 3)
                    )
                )
            )
        }
        return listOf(
            ExpiringPresetTemplate(
                id = "img-portrait",
                chipLabel = "👤 人物写真（推荐）",
                title = "[人物写真] $cleanModel · 自然光多场景生活肖像组图",
                description = "请使用「$cleanModel」生成 4 张不同场景与穿搭风格的青年人物生活写真：涵盖清晨阳光咖啡馆木桌阅读、午后梧桐树影街拍、海边日落微风白衬衫半身像与极简暖调室内肖像；五官与手部关节自然真实。",
                criteria = "人物面部与肢体自然无畸变，可在 APP 画廊直接左右滑动选片归档。",
                assignee = inv.assignee,
                lead = inv.lead,
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                variants = listOf(
                    ExpiringPromptVariant("[人物写真] $cleanModel · 自然光多场景生活肖像组图", "请使用「$cleanModel」生成 4 张不同场景与穿搭风格的青年人物生活写真：涵盖清晨阳光咖啡馆木桌阅读、午后梧桐树影街拍、海边日落微风白衬衫半身像与极简暖调室内肖像；五官与手部关节自然真实。", 4),
                    ExpiringPromptVariant("[人物写真] $cleanModel · 都市职场与休闲双风格形象照", "请使用「$cleanModel」生成 4 张高质感个人形象写真：分别呈现现代落地窗办公空间干练西装、美术馆白墙针织穿搭、秋日银杏林风衣漫步与傍晚天台暖光侧逆光肖像。", 4),
                    ExpiringPromptVariant("[人物写真] $cleanModel · 东方温润光影新中式人像", "请使用「$cleanModel」生成 4 张新中式美学人物写真：竹林晨雾素雅棉麻穿搭、木质茶室窗棂斜阳品茗、古典园林回廊光影半身像与暮色微光特写。", 4),
                    ExpiringPromptVariant("[人物写真] $cleanModel · 胶片旅拍风户外阳光人像", "请使用「$cleanModel」生成 4 张 35mm 胶片质感户外旅拍人物照：山野草甸迎风远眺、海滨公路复古单车推行、老城书店门口回眸与露营傍晚蓝调时刻。", 4)
                )
            ),
            ExpiringPresetTemplate(
                id = "img-landscape",
                chipLabel = "🏔️ 自然景观",
                title = "[自然景观] $cleanModel · 日照金山与冰川湖泊风光组图",
                description = "请使用「$cleanModel」生成 4 张壮丽自然风光摄影图：清晨第一缕金光映照雪山主峰（日照金山），山脚清澈冰川湖完整倒映雪峰与朝霞，前景岩石纹理清晰，超广角通透景深。",
                criteria = "光影层次丰富、无涂抹伪影，支持一键归档。",
                assignee = inv.assignee,
                lead = inv.lead,
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                variants = listOf(
                    ExpiringPromptVariant("[自然景观] $cleanModel · 日照金山与冰川湖泊风光组图", "请使用「$cleanModel」生成 4 张壮丽自然风光摄影图：清晨第一缕金光映照雪山主峰（日照金山），山脚清澈冰川湖完整倒映雪峰与朝霞，前景岩石纹理清晰，超广角通透景深。", 4),
                    ExpiringPromptVariant("[自然景观] $cleanModel · 森林晨雾丁达尔光溪流", "请使用「$cleanModel」生成 4 张静谧森林自然景观图：雨后清晨古树参天，阳光穿过林间薄雾形成丁达尔光束，苔藓岩石间清泉流淌。", 4),
                    ExpiringPromptVariant("[自然景观] $cleanModel · 深秋层林尽染峡谷倒影", "请使用「$cleanModel」生成 4 张秋日风光大片：金黄桦木与红叶交织覆盖高山峡谷，翡翠色河湾蜿蜒穿过山谷，晨间薄雾缭绕山腰。", 4),
                    ExpiringPromptVariant("[自然景观] $cleanModel · 暮色海岸悬崖与汹涌浪花", "请使用「$cleanModel」生成 4 张海岸风光作品：日落蓝调时刻陡峭海岸悬崖与海蚀柱，海浪拍击礁石激起细腻白色水雾。", 4)
                )
            ),
            ExpiringPresetTemplate(
                id = "img-humanities",
                chipLabel = "🏮 人文纪实",
                title = "[人文纪实] $cleanModel · 江南烟雨老街与传统手艺人",
                description = "请使用「$cleanModel」生成 4 张人文纪实摄影：清晨微雨中的江南青石板老巷，暖黄木门工坊内老手艺人专注制作竹编油纸伞，门外屋檐雨滴滑落，充满真实生活烟火气。",
                criteria = "纪实摄影质感真实，人物五官与手部动作自然准确。",
                assignee = inv.assignee,
                lead = inv.lead,
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                variants = listOf(
                    ExpiringPromptVariant("[人文纪实] $cleanModel · 江南烟雨老街与传统手艺人", "请使用「$cleanModel」生成 4 张人文纪实摄影：清晨微雨中的江南青石板老巷，暖黄木门工坊内老手艺人专注制作竹编油纸伞，门外屋檐雨滴滑落，充满真实生活烟火气。", 4),
                    ExpiringPromptVariant("[人文纪实] $cleanModel · 清晨老城烟火早市纪实", "请使用「$cleanModel」生成 4 张市井人文纪实画面：冬日清晨老街早市蒸笼升起白雾，斜射朝阳照亮摊主温和笑脸与新鲜蔬果水珠。", 4),
                    ExpiringPromptVariant("[人文纪实] $cleanModel · 非遗陶艺工坊拉坯光影特写", "请使用「$cleanModel」生成 4 张传统匠人纪实摄影：古朴窑厂高窗侧光洒在旋转陶轮上，匠人双手捧起湿润陶土塑形，泥土肌理细腻真实。", 4),
                    ExpiringPromptVariant("[人文纪实] $cleanModel · 古镇老茶馆午后竹椅阳光", "请使用「$cleanModel」生成 4 张人文纪实组图：百年木结构老茶馆内，阳光穿透天窗照在竹桌盖碗茶蒸汽上，温暖怀旧纪实影调。", 4)
                )
            ),
            ExpiringPresetTemplate(
                id = "img-geography",
                chipLabel = "🌍 地理风貌",
                title = "[地理风貌] $cleanModel · 七彩丹霞层理地貌航拍视觉",
                description = "请使用「$cleanModel」生成 4 张国家地理风格地貌航拍图：低角度斜阳勾勒出连绵起伏的彩色丹霞岩层纹理，赤红、橙黄与灰白沉积岩脉络分明。",
                criteria = "地质肌理与空间透视真实震撼，高清输出。",
                assignee = inv.assignee,
                lead = inv.lead,
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                variants = listOf(
                    ExpiringPromptVariant("[地理风貌] $cleanModel · 七彩丹霞层理地貌航拍视觉", "请使用「$cleanModel」生成 4 张国家地理风格地貌航拍图：低角度斜阳勾勒出连绵起伏的彩色丹霞岩层纹理，赤红、橙黄与灰白沉积岩脉络分明。", 4),
                    ExpiringPromptVariant("[地理风貌] $cleanModel · 西北雅丹风蚀地貌与银河", "请使用「$cleanModel」生成 4 张荒漠地理奇观图：苍茫戈壁中阵列分布的水上雅丹土林，湛蓝水面映照夜空璀璨银河拱桥。", 4),
                    ExpiringPromptVariant("[地理风貌] $cleanModel · 喀斯特峰丛与云雾高山梯田", "请使用「$cleanModel」生成 4 张南方喀斯特地理风光：层叠注水梯田如镜面环绕山岭，远处青翠喀斯特峰林在云海中若隐若现。", 4),
                    ExpiringPromptVariant("[地理风貌] $cleanModel · 火山黑沙滩与辫状河流航拍", "请使用「$cleanModel」生成 4 张极地地质航拍作品：冰川融水在黑色玄武岩平原上交织成金蓝色辫状水系，垂直俯拍展现震撼自然几何肌理。", 4)
                )
            ),
            ExpiringPresetTemplate(
                id = "img-product",
                chipLabel = "🛍️ 商业静物",
                title = "[商业静物] $cleanModel · 极简胡桃木桌面器皿与自然光影",
                description = "请使用「$cleanModel」生成 4 张商业静物摄影组图：温润胡桃木桌面上摆放磨砂玻璃香氛瓶、手工粗陶花器与绿植，百叶窗斜射午后暖阳形成柔和投影。",
                criteria = "单模型独立生成高清商业静物成图。",
                assignee = inv.assignee,
                lead = inv.lead,
                imageTargetKey = inv.imageTargetKey,
                imageCount = 4,
                fanoutChannels = emptyList(),
                variants = listOf(
                    ExpiringPromptVariant("[商业静物] $cleanModel · 极简胡桃木桌面器皿与自然光影", "请使用「$cleanModel」生成 4 张商业静物摄影组图：温润胡桃木桌面上摆放磨砂玻璃香氛瓶、手工粗陶花器与绿植，百叶窗斜射午后暖阳形成柔和投影。", 4),
                    ExpiringPromptVariant("[商业静物] $cleanModel · 科技金属材质微距主视觉", "请使用「$cleanModel」生成 4 张高端工业设计静物海报：深色岩板背景上悬浮阳极氧化铝耳机与半透明光导组件，冷暖轮廓光勾勒精密金属倒角。", 4),
                    ExpiringPromptVariant("[商业静物] $cleanModel · 精品手冲咖啡蒸汽微距特写", "请使用「$cleanModel」生成 4 张生活方式美食静物图：黄铜手冲壶细水流注入玻璃滤杯，琥珀色咖啡液升起轻盈热气，温暖浅景深质感。", 4)
                )
            )
        )
    }
    return listOf(
        ExpiringPresetTemplate(
            id = "txt-code",
            chipLabel = "💻 代码型 · 边界巡检（推荐）",
            title = "[临期快消·代码] $defaultProjectName 核心模块边界巡检与单测补强",
            description = "请使用「$cleanModel」针对 $defaultProjectName 近期改动模块进行系统性代码巡检：\n1. 排查空值边界、异步异常处理遗漏与潜在状态竞争；\n2. 补充覆盖关键边界路径的自动化单元测试并运行通过；\n3. 在 REPLY.md 汇总修复点与测试结果。",
            criteria = "新增与既有测试全部通过，改动干净最小化，附清晰验证摘要。",
            assignee = inv.assignee,
            lead = inv.lead,
            bindProject = true
        ),
        ExpiringPresetTemplate(
            id = "txt-creative",
            chipLabel = "✍️ 文字创作型 · 深度方案长文",
            title = "[临期快消·创作] 多模态智能体指挥台演进方案与实战指南",
            description = "请使用「$cleanModel」结合「多 Agent 协同派单 + 单模型精准生图 + 临期资产智能快消」场景，撰写一份结构严谨的产品演进方案与最佳实践长文（含痛点剖析、架构流程说明与落地清单）。",
            criteria = "结构清晰、论据详实，输出完整 Markdown 成稿至 REPLY.md。",
            assignee = inv.assignee,
            lead = inv.lead,
            bindProject = false
        ),
        ExpiringPresetTemplate(
            id = "txt-review",
            chipLabel = "🔍 评审型 · 安全与性能审查",
            title = "[临期快消·评审] $defaultProjectName 鉴权安全与并发性能深度评审",
            description = "请使用「$cleanModel」对 $defaultProjectName 执行深度代码与架构评审：\n1. 核查接口鉴权边界、文件路径安全与敏感凭据脱敏完备性；\n2. 排查高频轮询、WebSocket 与 SQLite 查询性能瓶颈；\n3. 按 P0/P1/P2 输出具体代码位置与改进建议。",
            criteria = "给出精确文件名、行号、风险等级与可执行改进建议。",
            assignee = inv.assignee,
            lead = inv.lead,
            bindProject = true
        )
    )
}

internal fun parseExternalAssets(obj: JSONObject?): List<ExternalAssetItem> {
    val arr = obj?.optJSONArray("assets") ?: return emptyList()
    return (0 until arr.length()).mapNotNull { i ->
        val item = arr.optJSONObject(i)?.dashboardJson() ?: return@mapNotNull null
        val id = item.text("id") ?: return@mapNotNull null
        val total = item.number("total")
        val used = item.number("used")
        val rem = item.number("remaining") ?: if (total != null) (total - (used ?: 0.0)).coerceAtLeast(0.0) else null
        ExternalAssetItem(
            id = id,
            category = item.text("category") ?: "other",
            name = item.text("name") ?: id,
            provider = item.text("provider") ?: "",
            unit = item.text("unit") ?: "",
            remaining = rem,
            total = total,
            used = used,
            expiresAt = item.time("expires_at"),
            note = item.text("note")
        )
    }
}

internal fun quotaProviders(rows: List<ProviderQuota>, filter: QuotaFilter, now: Instant): List<ProviderQuota> = rows
    .filter { row ->
        when (filter) {
            QuotaFilter.ALL -> true
            QuotaFilter.VERIFIED -> row.status == QuotaStatus.VERIFIED
            QuotaFilter.ATTENTION -> row.status != QuotaStatus.VERIFIED || row.lowBalance || row.batches.any { it.expiringSoon(now) }
        }
    }.sortedBy { row ->
        when (row.status) {
            QuotaStatus.VERIFIED -> if (row.balance != null || row.batches.any { it.expiresAt?.isAfter(now) == true }) 0 else 1
            QuotaStatus.STALE -> 2
            QuotaStatus.UNKNOWN -> 3
        }
    }

private fun DashboardJson.route(): String? {
    val provider = text("provider") ?: return null
    val model = text("model") ?: return null
    return "$provider/$model"
}

internal val ANTIGRAVITY_DISPLAY_MODELS = listOf("Gemini 4 Carbon", "Claude Opus 5.5")
internal val ANTIGRAVITY_POOL_WINDOWS = listOf(
    "Gemini · 5 hours",
    "Gemini · 7 days",
    "Claude & GPT · 5 hours",
    "Claude & GPT · 7 days"
)

private fun mergeAntigravityBucket(
    buckets: LinkedHashMap<String, QuotaWindow>,
    canonical: String,
    w: QuotaWindow
) {
    val prev = buckets[canonical]
    if (prev == null) {
        buckets[canonical] = QuotaWindow(canonical, w.remaining, w.resetsAt)
    } else {
        val mergedRem = when {
            prev.remaining == null -> w.remaining
            w.remaining == null -> prev.remaining
            else -> minOf(prev.remaining, w.remaining)
        }
        val mergedReset = when {
            prev.resetsAt != null && w.resetsAt != null -> if (w.resetsAt.isBefore(prev.resetsAt)) w.resetsAt else prev.resetsAt
            else -> prev.resetsAt ?: w.resetsAt
        }
        buckets[canonical] = QuotaWindow(canonical, mergedRem, mergedReset)
    }
}

internal fun compactAntigravityWindowsForBoard(windows: List<QuotaWindow>): List<QuotaWindow> {
    if (windows.isEmpty()) return emptyList()
    val poolBuckets = LinkedHashMap<String, QuotaWindow>()
    for (w in windows) {
        val raw = w.name.trim()
        val canonical = when {
            Regex("""^Gemini\s*·\s*5\s*hours?\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Gemini · 5 hours"
            Regex("""^Gemini\s*·\s*(?:7\s*days?|weekly)\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Gemini · 7 days"
            Regex("""^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*5\s*hours?\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Claude & GPT · 5 hours"
            Regex("""^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*(?:7\s*days?|weekly)\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Claude & GPT · 7 days"
            else -> null
        } ?: continue
        mergeAntigravityBucket(poolBuckets, canonical, w)
    }
    if (poolBuckets.isNotEmpty()) {
        return ANTIGRAVITY_POOL_WINDOWS.mapNotNull { poolBuckets[it] }
    }
    val buckets = LinkedHashMap<String, QuotaWindow>()
    for (w in windows) {
        val raw = w.name.trim()
        val canonical = when {
            Regex("""^Gemini\s*4\s*Carbon\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Gemini 4 Carbon"
            Regex("""^Claude\s*Opus\s*5\.5\b""", RegexOption.IGNORE_CASE).containsMatchIn(raw) -> "Claude Opus 5.5"
            else -> null
        } ?: continue
        mergeAntigravityBucket(buckets, canonical, w)
    }
    return ANTIGRAVITY_DISPLAY_MODELS.mapNotNull { buckets[it] }
}

internal fun parseQuotaDashboard(data: DashboardJson): QuotaDashboard {
    val metrics = data.obj("metrics")
    val catalog = data.list("providers").associate {
        val id = it.text("id") ?: ""
        val models = if (id == "antigravity") ANTIGRAVITY_DISPLAY_MODELS
        else (it["models"] as? List<*>)?.filterIsInstance<String>().orEmpty()
        id to models
    }
    val providers = data.list("rows").map { row ->
        val provider = row.text("provider") ?: "未知"
        val rawWindows = row.list("windows").map {
            QuotaWindow(it.text("name") ?: "未知窗口", it.number("remaining_pct")?.takeIf { pct -> pct in 0.0..100.0 }, it.time("resets_at_utc"))
        }
        val windows = if (provider == "antigravity") compactAntigravityWindowsForBoard(rawWindows) else rawWindows
        val status = QuotaStatus.from(row.text("availability"))
        val rawLevel = row.text("level") ?: "unknown"
        val effLevel = if (provider == "antigravity" && status != QuotaStatus.UNKNOWN && windows.any { it.remaining != null }) {
            val minPct = windows.mapNotNull { it.remaining }.minOrNull() ?: 0.0
            when {
                minPct >= 50.0 -> "ample"
                minPct >= 20.0 -> "tight"
                else -> "critical"
            }
        } else rawLevel
        ProviderQuota(provider, row.text("name") ?: provider, row.text("account_id"), row.time("provider_read_at"),
            status, row["balance"].jsonObject()?.let {
                QuotaBalance(it.number("amount"), it.text("unit"))
            }, windows, row.list("expiring_batches").map {
                QuotaBatch(it.number("remaining_amount"), it.text("unit"), it.time("expires_at_utc"))
            }, row.text("account"), row.text("tier_group") ?: "unknown", row.number("tier_rank")?.toInt() ?: 9,
            row.text("tier_label"), effLevel, if (provider == "antigravity") ANTIGRAVITY_DISPLAY_MODELS else catalog[provider].orEmpty(),
            row.text("expiry_state"), row.time("expiry_at_utc"), row.text("status_note"), row["needs_relogin"] == true)
    }
    val runs = data.list("runs").map { row ->
        val route = row.route() ?: "账本协作"
        val attribution = when (row.text("attribution_mode")) {
            "exact" -> "精确"
            "approx" -> "近似"
            else -> "未知"
        }
        QuotaRun(row.text("task_id"), row.text("title") ?: route, route, row.text("state"),
            row.time("launched_at") ?: row.time("reserved_at"), row.count("tokens"), row.number("actual_cost_usd"), attribution, row.text("outcome"),
            row.text("execution_node") ?: "mac", row.text("agent"))
    }
    val quarantined = data.list("quarantined_today").mapNotNull { it.text("provider") }.distinct()
    val nodeUsage = data.obj("node_agent_usage").list("cells").map { cell ->
        NodeAgentUsageCell(
            nodeId = cell.text("node_id") ?: "mac",
            agent = cell.text("agent") ?: "unknown",
            runs = cell.count("runs") ?: 0L,
            completedRuns = cell.count("completed_runs") ?: 0L,
            failedRuns = cell.count("failed_runs") ?: 0L,
            totalTokens = cell.count("total_tokens") ?: 0L,
            totalCostUsd = cell.number("total_cost_usd") ?: 0.0,
            lastRunAt = cell.time("last_run_at")
        )
    }
    return QuotaDashboard(data.time("collected_at"), data.obj("recommendation").route(), data.text("route_status"),
        data.count("unauthorized_charges"), data.count("reconciling_runs"), data.count("unverified_runs"),
        data.obj("spending").number("actual_cost_usd"), metrics.count("passed"), metrics.number("mean_delivery_seconds"),
        providers, runs, quarantined, nodeUsage)
}

internal suspend fun <T> dashboardOrLegacy(fetch: suspend () -> T): T? = try {
    fetch()
} catch (e: HttpFailure) {
    if (e.status == 404) null else throw e
}

internal fun runStateLabel(state: String?) = when (state) {
    "settled" -> "已结算"
    "launched" -> "执行中"
    "reconciling" -> "待对账"
    "reserved" -> "已预留"
    else -> "未知"
}

internal fun taskStateLabel(status: String, runState: String?, assignee: String? = null, hasRun: Boolean = true) = when {
    status != "执行中" -> status
    runState == "reconciling" -> "$status · ${runStateLabel(runState)}"
    !hasRun -> "等待子任务验收"
    assignee == "alice" -> "等待远端协同回执"
    runState == "reserved" -> "正在准备执行"
    else -> status
}

internal fun executionNodeLabel(nodeId: String?) = if (nodeId == "win") "Win (win-worker)" else "Mac 本机"
internal fun executionNodeShort(nodeId: String?) = if (nodeId == "win") "Win" else "Mac"

internal fun agentLabel(id: String) = when (id) {
    "alice" -> "远端协同"
    "whale", "dsh" -> "DSH"
    "antigravity" -> "Antigravity"
    "dot" -> "本机 Codex"
    "codex" -> "Codex"
    "gemini" -> "Gemini"
    "claude" -> "Claude(Anti)"
    "grok" -> "Grok"
    "cloudbase-image" -> "CloudBase 混元"
    "codex-plan" -> "Codex 只读方案"
    "codex-review" -> "Codex 只读审查"
    "gemini-plan" -> "Gemini 只读方案"
    "claude-plan" -> "Claude(Anti) 只读方案"
    "admin" -> "管理员"
    "hub" -> "Hub"
    "", "null" -> "待分派"
    else -> id
}
