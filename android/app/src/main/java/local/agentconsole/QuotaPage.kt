package local.agentconsole

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.NumberFormat
import java.time.Duration
import java.time.Instant

private fun amount(value: Number?): String = value?.let {
    NumberFormat.getNumberInstance().apply { maximumFractionDigits = 2 }.format(it)
} ?: "未知"
private fun stamp(value: Instant?) = value?.let { localTime(it.toString()) } ?: "未知"
private fun duration(seconds: Double?) = when {
    seconds == null || seconds < 0 -> "未知"
    seconds < 60 -> "${amount(seconds)} 秒"
    else -> "${amount(seconds / 60)} 分钟"
}

internal val tierGroups = listOf("paid" to "付费会员", "free" to "免费", "trial" to "体验试用", "cash" to "现金余额", "unknown" to "未知失效")
internal val quotaLevels = listOf("ample" to ("充足" to Tone.OK), "tight" to ("紧张" to Tone.WARN),
    "critical" to ("告急" to Tone.ERR), "unknown" to ("未知" to Tone.NEU))

/** Paid first; then non-paid expired & expiring-soon first; remaining sorted by quota value. */
internal fun filterQuota(rows: List<ProviderQuota>, group: String, level: String, model: String?): List<ProviderQuota> {
    val order = tierGroups.map { it.first }
    fun urgency(r: ProviderQuota) = when {
        r.tierGroup == "paid" -> 9
        r.expiryState == "expired" -> 1
        r.expiryState == "expiring" -> 2
        else -> 9
    }
    return rows.filter {
        val groupOk = when (group) {
            "all" -> true
            "urgent" -> it.tierGroup != "paid" && (it.expiryState == "expired" || it.expiryState == "expiring")
            else -> it.tierGroup == group
        }
        groupOk && (level == "all" || it.level == level) && (model == null || model in it.models)
    }.sortedWith(compareBy<ProviderQuota>(
        { if (it.tierGroup == "paid") 0 else 1 },
        { if (it.tierGroup == "paid") it.tierRank else urgency(it) },
        { if (it.tierGroup != "paid" && urgency(it) < 9) (it.expiryAt?.toEpochMilli() ?: Long.MAX_VALUE) else 0L },
        { order.indexOf(it.tierGroup).let { i -> if (i < 0) 99 else i } },
        { it.tierRank }
    ))
}

@Composable
internal fun QuotaPage(
    dashboard: QuotaDashboard?, legacy: List<org.json.JSONObject>, legacyOnly: Boolean, legacyExpanded: Boolean,
    refreshing: Boolean, error: String?, legacyError: String?, modifier: Modifier = Modifier,
    externalAssets: List<ExternalAssetItem> = emptyList(),
    onSelectExpiring: (ExpiringSource) -> Unit = {},
    refresh: () -> Unit, toggleLegacy: () -> Unit, openTask: (String) -> Unit
) {
    var group by rememberSaveable { mutableStateOf("all") }
    var level by rememberSaveable { mutableStateOf("all") }
    var query by rememberSaveable { mutableStateOf("") }
    var model by rememberSaveable { mutableStateOf<String?>(null) }
    var allRuns by rememberSaveable { mutableStateOf(false) }
    var showAllAssets by rememberSaveable { mutableStateOf(false) }
    val now = Instant.now()
    val p = tk.p
    val quarantinedSet = remember(dashboard) { dashboard?.quarantinedToday.orEmpty().toSet() }
    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(if (legacyOnly) "额度账户" else "实时额度", style = MaterialTheme.typography.headlineSmall, color = p.text)
                    if (legacyOnly) Muted("当前 Hub 使用旧账本额度") else Num("采集 ${stamp(dashboard?.collectedAt)} · 下拉刷新")
                }
                AppButton("刷新", refresh, kind = BtnKind.OUTLINE, small = true, loading = refreshing)
            }
            if (error != null) Panel(accent = p.err) { StatusTag("读取失败", Tone.ERR); Text(error, color = p.err, fontSize = 13.sp) }
        }
        if (dashboard != null && !legacyOnly) {
            item { QuotaKpis(dashboard) }
            if (externalAssets.isNotEmpty()) {
                val sortedAssets = externalAssets.sortedByDescending { it.isActionableExpiring(now) }
                val expiringAssets = sortedAssets.filter { it.isActionableExpiring(now) }
                val visibleAssets = if (showAllAssets) sortedAssets else expiringAssets.ifEmpty { sortedAssets.take(4) }
                item(key = "h-ext-assets") {
                    SectionTitle("外部资产与临期体验包 · ${externalAssets.size}") {
                        if (sortedAssets.size > visibleAssets.size || showAllAssets) {
                            AppButton(
                                if (showAllAssets) "仅看临期" else "展开全部 (${sortedAssets.size})",
                                { showAllAssets = !showAllAssets },
                                kind = BtnKind.GHOST,
                                small = true
                            )
                        }
                    }
                }
                items(visibleAssets, key = { "asset-${it.id}" }) { asset ->
                    ExternalAssetCard(asset, now, quarantinedSet, onSelectExpiring)
                }
            }
            item {
                val all = dashboard.providers
                val urgentCount = all.count { it.tierGroup != "paid" && (it.expiryState == "expired" || it.expiryState == "expiring") }
                Panel {
                    Heading("筛选")
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterPill("全部 ${all.size}", group == "all", { group = "all" })
                        if (urgentCount > 0) FilterPill("到期/临期 $urgentCount", group == "urgent", { group = "urgent" })
                        for ((id, label) in tierGroups) { val n = all.count { it.tierGroup == id }; if (n > 0) FilterPill("$label $n", group == id, { group = id }) }
                    }
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterPill("全部余量", level == "all", { level = "all" })
                        for ((id, spec) in quotaLevels) FilterPill(spec.first, level == id, { level = id })
                    }
                    if (model != null) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Muted("模型"); FilterPill("${model}  ✕", true, { model = null; query = "" })
                    } else {
                        Field(query, { query = it }, "按模型筛选", placeholder = "如 gpt-6.2-sol、glm-5.3")
                        val q = query.trim().lowercase()
                        if (q.isNotEmpty()) {
                            val matches = all.flatMap { it.models }.distinct().filter { q in it.lowercase() }.sorted().take(12)
                            if (matches.isEmpty()) Muted("没有匹配的模型")
                            else Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                for (m in matches) FilterPill(m, false, { model = m })
                            }
                        }
                    }
                }
            }
            val rows = filterQuota(dashboard.providers, group, level, model)
            if (rows.isEmpty()) item { Panel { Muted("没有符合筛选条件的供应商") } }
            if (group == "all") {
                val paidSection = rows.filter { it.tierGroup == "paid" }
                if (paidSection.isNotEmpty()) {
                    item(key = "h-paid") { SectionTitle("付费会员 · ${paidSection.size}") }
                    items(paidSection) { ProviderCard(it, now, quarantinedSet, onSelectExpiring) }
                }
                val urgentSection = rows.filter { it.tierGroup != "paid" && (it.expiryState == "expired" || it.expiryState == "expiring") }
                if (urgentSection.isNotEmpty()) {
                    item(key = "h-urgent") { SectionTitle("到期与临期优先 · ${urgentSection.size}") }
                    items(urgentSection) { ProviderCard(it, now, quarantinedSet, onSelectExpiring) }
                }
                for ((id, label) in tierGroups.filter { it.first != "paid" }) {
                    val section = rows.filter { it.tierGroup == id && it.expiryState == null }
                    if (section.isEmpty()) continue
                    item(key = "h-$id") { SectionTitle("$label · ${section.size}") }
                    items(section) { ProviderCard(it, now, quarantinedSet, onSelectExpiring) }
                }
            } else if (group == "urgent") {
                if (rows.isNotEmpty()) {
                    item(key = "h-urgent-only") { SectionTitle("到期与临期优先 · ${rows.size}") }
                    items(rows) { ProviderCard(it, now, quarantinedSet, onSelectExpiring) }
                }
            } else {
                for ((id, label) in tierGroups) {
                    val section = rows.filter { it.tierGroup == id }
                    if (section.isEmpty()) continue
                    item(key = "h-$id") { SectionTitle("$label · ${section.size}") }
                    items(section) { ProviderCard(it, now, quarantinedSet, onSelectExpiring) }
                }
            }
            if (dashboard.nodeAgentUsage.isNotEmpty()) {
                item(key = "h-node-usage") { SectionTitle("节点 × Agent 双维度用量台账 · ${dashboard.nodeAgentUsage.size}") }
                items(dashboard.nodeAgentUsage, key = { "nu-${it.nodeId}-${it.agent}" }) { cell ->
                    NodeUsageCard(cell)
                }
            }
            item { SectionTitle("最近运行与对账") }
            if (dashboard.runs.isEmpty()) item { Panel { Muted("暂无运行记录") } }
            items(if (allRuns) dashboard.runs else dashboard.runs.take(20)) { RunCard(it, openTask) }
            if (dashboard.runs.size > 20) item {
                AppButton(if (allRuns) "收起" else "展开全部 ${dashboard.runs.size} 条", { allRuns = !allRuns }, kind = BtnKind.GHOST, small = true)
            }
        }
        if (!legacyOnly) item {
            AppButton(if (legacyExpanded) "收起旧账本账户" else "展开旧账本账户", toggleLegacy, kind = BtnKind.GHOST, small = true)
        }
        if (legacyOnly || legacyExpanded) {
            if (legacyError != null) item { Text(legacyError, color = p.err) }
            if (legacy.isEmpty() && legacyError == null && !refreshing) item { Panel { Muted("暂无旧账本账户") } }
            items(legacy) { LegacyQuota(it) }
        }
    }
}

@Composable
private fun QuotaKpis(data: QuotaDashboard) {
    val unauthorized = data.unauthorized ?: 0
    val reconciling = data.reconciling ?: 0
    val unverified = data.unverified ?: 0
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Kpi("智能推荐线路", Modifier.weight(1f).fillMaxHeight()) {
                if (data.recommendation != null) Mono(data.recommendation, color = tk.p.text, size = 13.sp, lines = 2)
                else StatusTag(data.routeStatus?.let(::hubCodeMessage)?.take(10) ?: "等待可用线路", Tone.WARN)
                if (data.quarantinedToday.isNotEmpty()) {
                    StatusTag("今日避让 ${data.quarantinedToday.take(2).joinToString("、")}", Tone.WARN)
                }
            }
            Kpi("已观测未授权计费", Modifier.weight(1f).fillMaxHeight()) {
                KpiValue(amount(data.unauthorized)); StatusTag(if (unauthorized > 0) "需排查" else "正常", if (unauthorized > 0) Tone.ERR else Tone.OK)
            }
        }
        Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Kpi("待对账运行", Modifier.weight(1f).fillMaxHeight()) {
                KpiValue(amount(data.reconciling)); StatusTag(if (reconciling > 0) "需核对" else "已结平", if (reconciling > 0) Tone.WARN else Tone.OK, pulse = reconciling > 0)
            }
            Kpi("用量待核实", Modifier.weight(1f).fillMaxHeight()) {
                KpiValue(amount(data.unverified)); StatusTag(if (unverified > 0) "核实中" else "已核实", if (unverified > 0) Tone.WARN else Tone.OK)
            }
        }
        Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Kpi("共享池实扣 USD", Modifier.weight(1f).fillMaxHeight()) { KpiValue(amount(data.sharedPoolUsd)) }
            Kpi("已通过 · 平均交付", Modifier.weight(1f).fillMaxHeight()) { KpiValue("${amount(data.passed)} · ${duration(data.deliverySeconds)}", 15) }
        }
    }
}

@Composable
private fun KpiValue(value: String, size: Int = 18) {
    Text(value, color = tk.p.text, fontSize = size.sp, fontWeight = FontWeight.SemiBold, style = MonoStyle,
        maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun Kpi(label: String, modifier: Modifier, content: @Composable ColumnScope.() -> Unit) {
    Panel(modifier) { Muted(label, maxLines = 1); content() }
}

@Composable
private fun ExternalAssetCard(
    asset: ExternalAssetItem,
    now: Instant,
    quarantinedSet: Set<String> = emptySet(),
    onSelectExpiring: (ExpiringSource) -> Unit
) {
    val p = tk.p
    val isQuarantined = asset.provider in quarantinedSet
    val isSoon = asset.isExpiringSoon(now)
    val isActionable = asset.isActionableExpiring(now)
    val isAliceBrowser = asset.isAliceBrowserOnly
    val isCardClickable = isActionable || (isAliceBrowser && !asset.isExpired(now))
    val remText = asset.remaining?.let { "${amount(it)} ${asset.unit}".trim() }
        ?: if (asset.unit == "限流制") "官方限流制" else "未知"
    val pct = if (asset.total != null && asset.total > 0.0 && asset.remaining != null) {
        (asset.remaining / asset.total * 100.0).coerceIn(0.0, 100.0)
    } else if (asset.isExpired(now)) 0.0 else 100.0
    val src = remember(asset, remText) {
        ExpiringSource(
            id = asset.id,
            category = asset.category,
            name = asset.name,
            provider = asset.provider,
            remainingText = remText,
            expiresAt = asset.expiresAt
        )
    }

    Panel(
        accent = if (isActionable) p.act else if (isAliceBrowser) p.info else null,
        onClick = if (isCardClickable) ({ onSelectExpiring(src) }) else null
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                asset.name,
                style = MaterialTheme.typography.titleMedium,
                color = p.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Mono(if (isAliceBrowser) "远端协同" else asset.provider, lines = 1)
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (asset.isExpired(now)) StatusTag("已过期", Tone.ERR)
            else if (isSoon) {
                val hours = Duration.between(now, asset.expiresAt).toHours().coerceAtLeast(1)
                val remainLabel = if (hours <= 48) "剩 ${hours}h" else "剩 ${(hours + 23) / 24}天"
                StatusTag("7天内临期 · $remainLabel", if (hours <= 24) Tone.ERR else Tone.WARN)
            } else if (isAliceBrowser) {
                StatusTag("生图/生视频", Tone.NEU)
                StatusTag("仅限远端浏览器", Tone.INFO)
            } else if (asset.category == "expiring_pack") {
                StatusTag("体验包", Tone.INFO)
            } else {
                StatusTag("外部资产", Tone.INFO)
            }
            if (isQuarantined) StatusTag("今日限流已避让", Tone.WARN)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Muted("可用余量", Modifier.weight(1f))
            KpiValue(remText, 16)
        }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val ratioText = when {
                    asset.total != null -> "已用 ${amount(asset.used ?: 0.0)} / 总量 ${amount(asset.total)}"
                    asset.id == "alice-flow-browser" -> "昨晚实测余额 · 浏览器界面间接跑"
                    asset.unit == "限流制" -> "官方不公布数字 · 按窗口限流"
                    else -> "按额度周期核定"
                }
                Text(ratioText, Modifier.weight(1f), color = p.muted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Num(if (asset.total != null) "${amount(pct)}%" else "可用", color = p.text, size = 11.5.sp)
            }
            QuotaBar(pct)
        }
        Num(
            asset.expiresAt?.let { "有效期至 ${stamp(it)}" }
                ?: (asset.note?.takeIf { it.isNotBlank() } ?: "长期有效 / 周期刷新"),
            lines = if (isAliceBrowser) 2 else 1
        )
        if (isCardClickable) {
            // 安静版：卡内行动条 = 中性 surface 底 + 左侧语义竖条，文字正文色，不再整块着色描边。
            val barColor = if (isActionable) p.act else p.info
            Row(
                Modifier.fillMaxWidth()
                    .clip(tk.shapeSm)
                    .background(p.surface2)
                    .leftBar(barColor)
                    .padding(start = 12.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                InlineIcon(if (!isActionable && isAliceBrowser) UiIcons.Language else UiIcons.Bolt, barColor, 14.dp)
                Text(
                    when {
                        !isActionable && isAliceBrowser -> "仅限远端浏览器间接跑 · 点击预建生图/视频"
                        isQuarantined -> "临期(曾受限) · 点击先验证解封再执行"
                        else -> "7天内临期 · 点击预建${if (src.isImageModel) "单通道生图" else "代码/创作/评审"}任务"
                    },
                    color = p.text,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Text(if (isActionable) "去执行 →" else "去派单 →", color = barColor, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
            }
        }
    }
}

@Composable
private fun ProviderCard(
    row: ProviderQuota,
    now: Instant,
    quarantinedSet: Set<String> = emptySet(),
    onSelectExpiring: (ExpiringSource) -> Unit = {}
) {
    val p = tk.p
    val isQuarantined = row.provider in quarantinedSet
    val soonBatch = row.batches.firstOrNull {
        it.expiringWithinWeek(now) && (it.remaining ?: 0.0) > 0.0
    }
    val withinWeekExpiry = row.expiryAt?.let {
        val d = Duration.between(now, it)
        !d.isNegative && d <= Duration.ofDays(7)
    } ?: false
    val isExpiringActionable = (row.expiryState == "expiring" || withinWeekExpiry || soonBatch != null) &&
        row.expiryState != "expired" && !row.needsRelogin
    val expSrc = remember(row, soonBatch) {
        val rem = soonBatch?.let { "${amount(it.remaining)} ${it.unit.orEmpty()}".trim() }
            ?: row.balance?.let { "${amount(it.amount)} ${it.unit.orEmpty()}".trim() } ?: "临期余量"
        ExpiringSource(
            id = row.provider,
            category = "llm",
            name = row.name,
            provider = row.provider,
            remainingText = rem,
            expiresAt = soonBatch?.expiresAt ?: row.expiryAt
        )
    }

    Panel(
        accent = if (isExpiringActionable) p.act else null,
        onClick = if (isExpiringActionable) ({ onSelectExpiring(expSrc) }) else null
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (agentDrawableRes(row.provider) != null) AgentAvatar(row.provider, size = 22.dp)
            Text(
                row.name,
                style = MaterialTheme.typography.titleMedium,
                color = p.text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(row.account ?: row.provider, color = p.muted, fontSize = 12.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            row.tierLabel?.let { StatusTag(it, if (row.tierGroup == "paid") Tone.NEU else Tone.INFO) }
            quotaLevels.firstOrNull { it.first == row.level }?.second?.let { (label, tone) -> if (row.level != "unknown") StatusTag(label, tone) }
            for (tag in quotaTags(row, now)) StatusTag(tag)
            if (isQuarantined) StatusTag("今日限流已避让", Tone.WARN)
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Muted(if (row.balance != null) "可用余额" else "渠道标识", Modifier.weight(1f))
            if (row.balance != null) KpiValue("${amount(row.balance.amount)} ${row.balance.unit.orEmpty()}".trimEnd(), 16)
            else Mono(row.provider, color = p.text)
        }
        if (row.lowBalance) Text("低于 \$5 保护线，派单前需人工确认", color = p.err, fontSize = 12.sp)
        if (row.windows.isNotEmpty()) {
            for (window in row.windows) Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row {
                    Text(window.name, Modifier.weight(1f), color = p.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Num(window.remaining?.let { "${amount(it)}%" } ?: "余量未知", color = if (meterTone(window.remaining) == Tone.ACT) p.act else if (meterTone(window.remaining) == Tone.ERR) p.err else p.text)
                }
                QuotaBar(window.remaining)
                window.resetsAt?.let { Num("重置 ${stamp(it)}", lines = 1) }
            }
        } else {
            val fallbackPct = when {
                row.expiryState == "expired" -> 0.0
                row.status == QuotaStatus.VERIFIED -> 100.0
                else -> null
            }
            QuotaBar(fallbackPct)
        }
        for (batch in row.batches) {
            val soon = batch.expiringWithinWeek(now)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Lamp(if (soon) p.warn else p.info)
                Text("批次余量 ${listOfNotNull(amount(batch.remaining), batch.unit).joinToString(" ")} · 到期 ${stamp(batch.expiresAt)}",
                    color = if (soon) p.warn else p.text, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Num(
            row.expiryAt?.let { "有效期至 ${stamp(it)}" } ?: "采集时间 ${stamp(row.readAt)}",
            lines = 1
        )
        row.statusNote?.let { note ->
            Text(note, color = if (row.needsRelogin || row.expiryState == "expired") p.err else p.muted, fontSize = 12.sp, lineHeight = 18.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (row.provider != "antigravity" && row.models.isNotEmpty()) {
            Muted("${row.models.size} 个模型 · " + row.models.take(4).joinToString("、") + if (row.models.size > 4) " …" else "")
        }
        if (isExpiringActionable) {
            Row(
                Modifier.fillMaxWidth()
                    .clip(tk.shapeSm)
                    .background(p.surface2)
                    .leftBar(p.act)
                    .padding(start = 12.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                InlineIcon(UiIcons.Bolt, p.act, 14.dp)
                Text(
                    if (isQuarantined) "临期(曾受限) · 点击先验证解封再执行"
                    else "7天内临期 · 点击预建${if (expSrc.isImageModel) "单通道生图" else "代码/创作/评审"}任务",
                    color = p.text,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Text("去执行 →", color = p.act, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
            }
        }
    }
}

@Composable
private fun NodeUsageCard(cell: NodeAgentUsageCell) {
    Panel {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StatusTag(executionNodeShort(cell.nodeId), if (cell.nodeId == "win") Tone.INFO else Tone.NEU)
            AgentAvatar(cell.agent, size = 22.dp)
            Text(agentLabel(cell.agent), Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, color = tk.p.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Num("${cell.runs} 次 (${cell.completedRuns}✓/${cell.failedRuns}✕)")
        }
        Num("Tokens ${amount(cell.totalTokens)} · 实扣 USD ${amount(cell.totalCostUsd)} · 最近 ${stamp(cell.lastRunAt)}")
    }
}

@Composable
private fun RunCard(run: QuotaRun, openTask: (String) -> Unit) {
    Panel(onClick = run.taskId?.let { id -> { openTask(id) } }) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            StatusTag(executionNodeShort(run.executionNode), if (run.executionNode == "win") Tone.INFO else Tone.NEU)
            AgentAvatar(run.agent ?: run.route.substringBefore('/'), size = 20.dp)
            Text(run.title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall, color = tk.p.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            StatusTag(runSpec(run.state, run.outcome))
        }
        Mono("${run.route} · ${stamp(run.startedAt)}")
        Num(if (run.route.startsWith("grok/")) "免费直连 · 用量不入账"
            else "Tokens ${amount(run.tokens)} · 实扣 USD ${amount(run.usd)} · 归因 ${run.attribution}")
    }
}
