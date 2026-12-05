package local.agentconsole

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONArray
import org.json.JSONObject

private val blindPairs = listOf(
    "plan-dsh,plan-codex" to "DSH + Codex",
    "plan-codex,plan-claude" to "Codex + Claude",
    "plan-codex,plan-gemini" to "Codex + Gemini",
    "plan-gemini,plan-claude" to "Gemini + Claude"
)

private val checkPresets = listOf(
    "✓ 静态代码审阅与产物核对已完成" to "静态代码审阅与产物核对已完成",
    "✓ 核心单测、接口回归与构建校验已通过" to "核心单测、接口回归与构建校验已通过",
    "✓ 仅涉及文案或样式调整，界面展示已复核" to "仅涉及文案或样式调整，界面展示已复核",
    "✓ 已在隔离工作区核验边界条件与异常处理" to "已在隔离工作区核验边界条件与异常处理"
)

private val resolvePresets = listOf(
    "✓ 阻断项属只读沙箱/环境限制，非代码缺陷，准予放行" to "阻断项属环境或只读沙箱限制（非代码缺陷），准予放行",
    "✓ 所提问题风险可控，转入后续迭代优化，本轮直接通过" to "所提问题风险可控，转入后续迭代优化，本轮直接通过",
    "✓ 主方案核心功能与测试已达标，采纳现有实现结案" to "主方案核心功能与测试已达标，采纳现有实现结案",
    "✓ 同意第三方独立评估结论，按建议直接放行" to "同意第三方独立评估结论，按建议直接放行"
)

private fun jobName(job: JSONObject) = when (job.optString("kind")) {
    "plan-dsh" -> "DSH 独立方案"
    "plan-codex" -> "Codex 独立方案"
    "plan-gemini" -> "Gemini 独立方案"
    "plan-claude" -> "Claude 独立方案"
    "merge" -> "方案汇总"
    "arbiter" -> "第三方辅助判定"
    else -> "审查第 ${job.optInt("round")} 轮"
}

private fun guideTone(tone: String): Tone = when (tone) {
    "ok" -> Tone.OK
    "warn" -> Tone.WARN
    "err" -> Tone.ERR
    "ac", "accent" -> Tone.ACCENT
    else -> Tone.INFO
}

@Composable
internal fun CollaborationPanel(id: String, status: String, data: JSONObject, enabled: Boolean,
                                openTask: (String) -> Unit, act: (JSONObject) -> Unit) {
    val t = tk
    val p = t.p
    val jobs = data.optJSONArray("jobs")
    val records = (0 until (jobs?.length() ?: 0)).mapNotNull { jobs?.optJSONObject(it) }
    val planStarted = records.any { it.optString("kind") !in listOf("review", "arbiter") }
    val reviews = records.filter { it.optString("kind") == "review" }
    val arbiters = records.filter { it.optString("kind") == "arbiter" }
    val lastRev = reviews.lastOrNull()
    val lastArb = arbiters.lastOrNull()
    val lastArbVerdict = lastArb?.optJSONObject("arbiter_verdict")
    val arbRunning = lastArb?.optString("status") == "执行中"
    val blockerCount = lastRev?.optJSONObject("verdict")?.optJSONArray("blockers")?.length() ?: 0
    val hasResolution = !data.isNull("resolution") && data.optString("resolution").isNotBlank()
    val needsAdjudication = status == "待验收" && data.optBoolean("review") &&
        lastRev != null && lastRev.optString("status") in listOf("待验收", "已通过") && blockerCount > 0 && !hasResolution

    val savedBlind = data.optBoolean("blind")
    val savedReview = data.optBoolean("review")
    val sides = data.optJSONArray("sides")
    val savedPair = if (sides != null && sides.length() == 2) "${sides.optString(0)},${sides.optString(1)}" else "plan-dsh,plan-codex"
    var expanded by rememberSaveable(id) { mutableStateOf(savedBlind || savedReview) }
    var blind by rememberSaveable(id, savedBlind) { mutableStateOf(savedBlind) }
    var review by rememberSaveable(id, savedReview) { mutableStateOf(savedReview) }
    var pair by rememberSaveable(id, savedPair) { mutableStateOf(savedPair) }
    var checks by rememberSaveable(id) { mutableStateOf(checkPresets.first().second) }
    var reason by rememberSaveable(id) { mutableStateOf(resolvePresets.first().second) }
    val guide = data.optJSONObject("next_guide")

    Panel {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Heading("协作流水线与轻提醒", Modifier.weight(1f))
            if (data.optString("state") == "阻塞待裁决") StatusTag("阻塞待裁决", Tone.ERR, solid = true)
            else if (savedBlind || savedReview) StatusTag("挂载流水线", Tone.NEU)
            Spacer(Modifier.width(6.dp))
            AppButton(if (expanded) "收起" else "展开", { expanded = !expanded }, kind = BtnKind.GHOST, small = true)
        }
        if (guide != null && (savedBlind || savedReview)) {
            val gTone = guideTone(guide.optString("tone", "info"))
            val gColor = t.tone(gTone)
            val actionKey = guide.nullableString("action_key")
            Column(
                Modifier.fillMaxWidth()
                    .clip(t.shapeSm)
                    .background(p.surface2)
                    .leftBar(if (guide.optBoolean("needs_human")) p.act else gColor)
                    .padding(start = 13.dp, top = 10.dp, end = 10.dp, bottom = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StatusTag(guide.optString("phase_label", "当前进度"), gTone, pulse = !guide.optBoolean("needs_human") && status == "执行中")
                    if (guide.optBoolean("needs_human")) StatusTag("建议处理", Tone.WARN) else StatusTag("轻提醒", Tone.NEU)
                }
                Text(guide.optString("hint"), color = p.text, fontSize = 13.sp, lineHeight = 19.sp)
                when (actionKey) {
                    "plan", "retry_plan" -> AppButton(
                        if (actionKey == "retry_plan") "恢复启动未运行方案分支" else "一键启动双盲方案",
                        { act(json("action" to "plan")) }, Modifier.fillMaxWidth(), small = true, enabled = enabled,
                        icon = if (actionKey == "retry_plan") Icons.Default.PlayArrow else null
                    )
                    "rework_plan" -> {
                        val targetId = guide.nullableString("target_job_id")
                        if (targetId != null) {
                            AppButton("查看未查源码分支并打回重跑", { openTask(targetId) }, Modifier.fillMaxWidth(), small = true, enabled = enabled)
                        }
                    }
                    "merge", "retry_merge" -> AppButton(
                        if (actionKey == "retry_merge") "恢复启动方案汇总" else "一键汇总两份方案",
                        { act(json("action" to "merge")) }, Modifier.fillMaxWidth(), small = true, enabled = enabled,
                        icon = if (actionKey == "retry_merge") Icons.Default.Refresh else null
                    )
                    "review", "retry_review" -> AppButton(
                        if (actionKey == "retry_review") "恢复启动只读审查" else "一键发起只读审查", {
                        act(json("action" to "review", "checks" to checks.ifBlank { checkPresets.first().second }))
                    }, Modifier.fillMaxWidth(), small = true, enabled = enabled,
                        icon = if (actionKey == "retry_review") Icons.Default.Refresh else null)
                    "arbiter", "retry_arbiter", "arbiter_or_resolve" -> if (!arbRunning) {
                        AppButton("第三方 AI 判定并自动结案（免人工研判）", {
                            act(json("action" to "arbiter", "auto_apply" to true))
                        }, Modifier.fillMaxWidth(), small = true, enabled = enabled, icon = UiIcons.AutoAwesome)
                    }
                    "apply_arbiter" -> {
                        val dec = if (lastArbVerdict?.optString("decision") == "reject") "打回返修" else "放行通过"
                        AppButton("一键采纳第三方结论（$dec）", {
                            act(json("action" to "apply_arbiter"))
                        }, Modifier.fillMaxWidth(), small = true, enabled = enabled, icon = Icons.Default.Check)
                    }
                }
            }
        }
        AnimatedVisibility(expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SwitchRow("双盲方案", blind, { blind = it }, enabled && status != "待验收" && !planStarted)
                if (blind) Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for ((key, label) in blindPairs) FilterPill(label, pair == key, { pair = key }, enabled && status != "待验收" && !planStarted)
                }
                SwitchRow("只读审查（最多两轮）", review, { review = it }, enabled && reviews.isEmpty())
                if (blind != savedBlind || review != savedReview || (blind && pair != savedPair)) {
                    AppButton("保存协作选项", {
                        act(json("action" to "configure", "blind" to blind, "review" to review, "sides" to JSONArray(pair.split(","))))
                    }, Modifier.fillMaxWidth(), BtnKind.OUTLINE, enabled = enabled)
                }
                if (savedBlind && status != "待验收") {
                    val plans = records.filter { it.optString("kind").startsWith("plan-") }
                    val merge = records.firstOrNull { it.optString("kind") == "merge" }
                    if (plans.size < 2 || plans.any { it.optString("status") == "已分派" }) {
                        AppButton("启动双盲方案", { act(json("action" to "plan")) }, Modifier.fillMaxWidth(), enabled = enabled)
                    }
                    val bothReady = plans.size == 2 && plans.all { it.optString("status") in listOf("待验收", "已通过") }
                    if (bothReady && (merge == null || merge.optString("status") == "已分派")) {
                        AppButton("汇总两个方案", { act(json("action" to "merge")) }, Modifier.fillMaxWidth(), enabled = enabled)
                    }
                }
                if (savedReview && status == "待验收") {
                    val lastStatus = lastRev?.optString("status")
                    PresetSelectField("审查前检查记录", checkPresets, checks, { checks = it }, "自定义检查说明…", enabled = enabled)
                    if (lastStatus == "已分派" || (reviews.size < 2 && lastStatus != "执行中" && !hasResolution)) {
                        AppButton(if (reviews.isEmpty()) "发起只读审查" else "发起第 2 轮复审（可选）",
                            { act(json("action" to "review", "checks" to checks.trim())) },
                            Modifier.fillMaxWidth(), BtnKind.OUTLINE,
                            enabled = enabled && (lastStatus == "已分派" || checks.isNotBlank()))
                    }
                    if (needsAdjudication || (lastArbVerdict != null && !hasResolution)) {
                        Column(
                            Modifier.fillMaxWidth()
                                .clip(t.shapeSm)
                                .background(p.surface2)
                                .leftBar(p.act)
                                .padding(start = 15.dp, top = 12.dp, end = 12.dp, bottom = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                InlineIcon(UiIcons.Gavel, p.muted, 16.dp)
                                Text("第三方独立 AI 辅助判定", color = p.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                                StatusTag("免人工研判", Tone.NEU)
                            }
                            Muted("小屏无需逐条核对审查细节：可交由独立第三方模型综合研判主方案与审查阻断项，直接自动放行或打回。")
                            if (arbRunning) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Lamp(p.run, pulse = true, size = 8.dp)
                                    Text("第三方裁判正在独立评估中，完成后将自动同步结论…", color = p.text, fontSize = 13.sp)
                                }
                            }
                            if (lastArbVerdict != null) {
                                val dec = lastArbVerdict.optString("decision")
                                val isReject = dec == "reject"
                                Column(
                                    Modifier.fillMaxWidth().background(p.surface, t.shapeSm).padding(10.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        StatusTag(if (isReject) "建议打回返修" else "建议直接放行", if (isReject) Tone.ERR else Tone.OK)
                                        Num("置信度 ${lastArbVerdict.optString("confidence", "medium")}")
                                    }
                                    val hl = lastArbVerdict.optString("headline")
                                    if (hl.isNotEmpty()) Text(hl, color = p.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                    Text(lastArbVerdict.optString("reason"), color = p.muted, fontSize = 12.sp, lineHeight = 18.sp)
                                    AppButton("一键采纳结论（${if (isReject) "打回返修" else "放行通过"}）",
                                        { act(json("action" to "apply_arbiter")) }, Modifier.fillMaxWidth(), small = true, enabled = enabled,
                                        icon = Icons.Default.Check)
                                }
                            }
                            if (!arbRunning) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    // 同一区域只保留一个主按钮：已有裁判结论时「采纳结论」为主，重新判定降为描边。
                                    AppButton("AI 判定并自动结案", { act(json("action" to "arbiter", "auto_apply" to true)) },
                                        Modifier.weight(1f), if (lastArbVerdict != null) BtnKind.OUTLINE else BtnKind.PRIMARY,
                                        enabled = enabled, small = true, icon = UiIcons.AutoAwesome)
                                    AppButton("仅生成建议", { act(json("action" to "arbiter", "auto_apply" to false)) },
                                        Modifier.weight(1f), BtnKind.OUTLINE, enabled = enabled, small = true)
                                }
                            }
                            HorizontalDivider(color = p.border)
                            Text("或人工快捷裁决（一步放行）", color = p.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                            PresetSelectField("人工裁决依据", resolvePresets, reason, { reason = it }, "填写自定义裁决依据…", enabled = enabled)
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                AppButton("裁决并直接通过", {
                                    act(json("action" to "resolve", "note" to reason.trim(), "checks" to checks.trim(), "approve_now" to true))
                                }, Modifier.weight(1f), BtnKind.OUTLINE, enabled = enabled && reason.isNotBlank() && checks.isNotBlank(), small = true,
                                    icon = Icons.Default.Check)
                                AppButton("仅记录裁决", {
                                    act(json("action" to "resolve", "note" to reason.trim(), "checks" to checks.trim(), "approve_now" to false))
                                }, Modifier.weight(1f), BtnKind.GHOST, enabled = enabled && reason.isNotBlank() && checks.isNotBlank(), small = true)
                            }
                        }
                    }
                    data.nullableString("resolution")?.let {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            StatusTag("已裁决", Tone.OK)
                            Muted(it, Modifier.weight(1f))
                        }
                    }
                }
                for (job in records) Panel(onClick = { openTask(job.getString("id")) }) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(jobName(job), Modifier.weight(1f), color = p.text, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        val jobStatus = job.optString("status")
                        StatusTag(taskSpec(jobStatus, null, null, true, null, job.has("interrupted")).copy(pulse = jobStatus == "执行中"))
                    }
                    job.optJSONObject("arbiter_verdict")?.let { av ->
                        val isRej = av.optString("decision") == "reject"
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            StatusTag(if (isRej) "建议打回" else "建议放行", if (isRej) Tone.ERR else Tone.OK)
                            Text(av.optString("headline").ifEmpty { av.optString("reason") }, color = p.text, fontSize = 13.sp, maxLines = 2, modifier = Modifier.weight(1f))
                        }
                    }
                    job.optJSONObject("verdict")?.let { verdict ->
                        for ((key, tone, label) in listOf(Triple("blockers", Tone.ERR, "阻断"), Triple("suggestions", Tone.INFO, "建议"))) {
                            val items = verdict.optJSONArray(key)
                            for (i in 0 until (items?.length() ?: 0)) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                StatusTag(label, tone)
                                Text(items!!.optString(i), color = p.text, fontSize = 13.sp, maxLines = 4, modifier = Modifier.weight(1f))
                            }
                        }
                    }
                }
            }
        }
    }
}
