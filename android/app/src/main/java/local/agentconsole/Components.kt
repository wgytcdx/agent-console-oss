package local.agentconsole

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.PI
import kotlin.math.sin

@Composable
fun <T> motion(ms: Int = 200): FiniteAnimationSpec<T> =
    if (tk.reduceMotion) snap() else tween(ms, easing = FastOutSlowInEasing)

/** Press feedback shared by every tappable component: scale down, or a flat highlight when motion is reduced. */
@Composable
fun Modifier.pressScale(interaction: MutableInteractionSource, scale: Float = .97f): Modifier {
    val pressed by interaction.collectIsPressedAsState()
    val reduce = tk.reduceMotion
    val s by animateFloatAsState(if (pressed && !reduce) scale else 1f, tween(120, easing = FastOutSlowInEasing), label = "press")
    return graphicsLayer { scaleX = s; scaleY = s }
}

@Composable
fun Modifier.pressOverlay(interaction: MutableInteractionSource, color: Color = tk.p.text): Modifier {
    if (!tk.reduceMotion) return this
    val pressed by interaction.collectIsPressedAsState()
    return drawWithContent { drawContent(); if (pressed) drawRect(color.copy(alpha = .12f)) }
}

@Composable
fun Lamp(color: Color, pulse: Boolean = false, size: Dp = 7.dp) {
    // 安静版：状态点不再带光晕 / 扩散环，运行态仅保留透明度呼吸。
    val animate = pulse && !tk.reduceMotion
    val progress = if (animate) {
        rememberInfiniteTransition(label = "lamp").animateFloat(0f, 1f,
            infiniteRepeatable(tween(1600, easing = LinearEasing)), label = "lampProgress").value
    } else 0f
    Canvas(Modifier.size(size)) {
        val r = this.size.minDimension / 2
        drawCircle(color.copy(alpha = if (animate) 1f - .45f * sin(progress * PI).toFloat() else 1f), r)
    }
}

@Composable
fun StatusTag(spec: StatusSpec, modifier: Modifier = Modifier) = StatusTag(spec.label, spec.tone, spec.pulse, spec.solid, modifier)

/** 只有「需你处理」(ACT) 与「异常」(ERR) 保留柔和底色胶囊；其余状态静默。 */
internal fun isLoudTone(tone: Tone) = tone == Tone.ACT || tone == Tone.ERR

@Composable
fun StatusTag(label: String, tone: Tone, pulse: Boolean = false, solid: Boolean = false, modifier: Modifier = Modifier) {
    val t = tk
    val c by animateColorAsState(t.tone(tone), motion(), label = "tagColor")
    val shape = t.tagShape
    if (isLoudTone(tone)) {
        // ACT / ERR：约 13% 淡底、无描边、无状态点；solid 仅略加深底色，不再实心填充。
        Row(modifier.background(c.copy(alpha = if (solid) .16f else .13f), shape)
            .padding(horizontal = 7.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(label, color = c, fontSize = 11.5.sp, lineHeight = 15.sp, maxLines = 1, softWrap = false,
                overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
        }
    } else {
        // 常规状态：小彩点 + 弱化文字，无底色无描边；WARN 仅文字着色。
        Row(modifier.padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Lamp(c, pulse, size = 6.dp)
            Text(label, color = if (tone == Tone.WARN) c else t.p.muted, fontSize = 11.5.sp, lineHeight = 15.sp, maxLines = 1,
                softWrap = false, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Normal)
        }
    }
}

/** 安静版内嵌决策 / 提示块：左侧 3dp 语义竖条，替代整圈彩色描边（需在 clip 之后使用）。 */
internal fun Modifier.leftBar(color: Color): Modifier = drawBehind { drawRect(color, size = Size(3.dp.toPx(), size.height)) }

@Composable
internal fun Panel(modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, accent: Color? = null,
                   content: @Composable ColumnScope.() -> Unit) {
    val t = tk
    val p = t.p
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    // 安静版：卡片始终中性描边，强调色改用左侧 3dp 竖条表达，不再整圈着色。
    val border by animateColorAsState(if (pressed) lerp(p.border, p.text, .28f) else p.border, motion(150), label = "panelBorder")
    CompositionLocalProvider(LocalContentColor provides p.text) {
        Column(modifier.fillMaxWidth()
            .then(if (onClick != null) Modifier.pressScale(interaction, .985f) else Modifier)
            .clip(t.shape).background(p.surface)
            .then(if (accent != null) Modifier.drawBehind { drawRect(accent, size = Size(3.dp.toPx(), size.height)) } else Modifier)
            .border(1.dp, border, t.shape)
            .then(if (onClick != null) Modifier.clickable(interaction, LocalIndication.current, onClick = onClick).pressOverlay(interaction) else Modifier)
            .padding(start = if (accent != null) 15.dp else 12.dp, top = 12.dp, end = 12.dp, bottom = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
    }
}

@Composable
internal fun Heading(text: String, modifier: Modifier = Modifier, maxLines: Int = 2) =
    Text(text, modifier, style = MaterialTheme.typography.titleMedium, color = tk.p.text, maxLines = maxLines, overflow = TextOverflow.Ellipsis)

@Composable
internal fun Muted(text: String, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) =
    Text(text, modifier, style = MaterialTheme.typography.bodySmall, color = tk.p.muted, maxLines = maxLines, overflow = TextOverflow.Ellipsis)

@Composable
internal fun Mono(text: String, modifier: Modifier = Modifier, color: Color = tk.p.muted, size: TextUnit = 12.sp, lines: Int = 1) {
    Text(text, modifier, color = color, fontSize = size, lineHeight = (size.value * 1.42f).sp, style = MonoStyle,
        maxLines = lines, softWrap = lines > 1, overflow = TextOverflow.Ellipsis)
}

/** 时间戳 / 计数 / token 等数值：常规字体 + 等宽数字（tnum），不用等宽字体。 */
@Composable
internal fun Num(text: String, modifier: Modifier = Modifier, color: Color = tk.p.muted, size: TextUnit = 12.sp, lines: Int = 1) {
    Text(text, modifier, color = color, fontSize = size, lineHeight = (size.value * 1.42f).sp, style = NumStyle,
        maxLines = lines, softWrap = lines > 1, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun Field(value: String, update: (String) -> Unit, name: String, lines: Int = 1, isError: Boolean = false,
                   password: Boolean = false, keyboard: KeyboardOptions = KeyboardOptions.Default, placeholder: String? = null) {
    val t = tk
    val p = t.p
    OutlinedTextField(value, update, label = { Text(name) }, minLines = lines, singleLine = lines == 1, isError = isError,
        placeholder = placeholder?.let { { Text(it) } }, keyboardOptions = keyboard,
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        shape = t.shapeSm, modifier = Modifier.fillMaxWidth(),
        colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = p.text.copy(alpha = .55f), unfocusedBorderColor = p.border,
            focusedContainerColor = p.surface2, unfocusedContainerColor = p.surface2, disabledContainerColor = p.surface2,
            cursorColor = p.text, focusedLabelColor = p.text, unfocusedLabelColor = p.muted,
            errorBorderColor = p.err, errorLabelColor = p.err, focusedTextColor = p.text, unfocusedTextColor = p.text,
            focusedPlaceholderColor = p.muted, unfocusedPlaceholderColor = p.muted))
}

internal fun agentDrawableRes(id: String): Int? = when (id.lowercase()) {
    "alice", "remote", "remote-collab" -> R.drawable.ic_agent_remote
    "whale", "dsh", "deepseek", "plan-dsh" -> R.drawable.ic_agent_dsh
    "dot" -> R.drawable.ic_agent_codex
    "codex", "codex-plan", "codex-review", "plan-codex", "codex-pool" -> R.drawable.ic_agent_codex
    "antigravity" -> R.drawable.ic_agent_antigravity
    "gemini", "gemini-plan", "plan-gemini", "google" -> R.drawable.ic_agent_gemini
    "claude", "claude-plan", "plan-claude" -> R.drawable.ic_agent_claude
    "grok" -> R.drawable.ic_agent_grok
    "cloudbase-image", "cloudbase", "hunyuan" -> R.drawable.ic_agent_hunyuan
    else -> null
}

internal fun isClaudeAntiAgent(id: String): Boolean = id.lowercase() in setOf("claude", "claude-plan", "plan-claude")

@Composable
internal fun AgentAvatar(id: String, size: Dp = 24.dp, showAntiBadge: Boolean = false) {
    val t = tk
    val resId = agentDrawableRes(id)
    val showAnti = showAntiBadge && isClaudeAntiAgent(id)
    Box(Modifier.size(size), contentAlignment = Alignment.Center) {
        if (resId != null) {
            Image(
                painter = painterResource(resId),
                contentDescription = agentLabel(id),
                contentScale = ContentScale.Fit,
                modifier = Modifier.fillMaxSize().clip(RoundedCornerShape(6.dp))
            )
        } else {
            Box(Modifier.fillMaxSize().clip(RoundedCornerShape(6.dp)).background(t.p.surface3), contentAlignment = Alignment.Center) {
                Text(agentInitials(id), color = t.p.text, fontSize = 11.sp, fontWeight = FontWeight.Bold)
            }
        }
        if (showAnti) {
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = 3.dp, y = 2.dp)
                    .clip(RoundedCornerShape(3.dp))
                    .background(t.p.surface3)
                    .padding(horizontal = 2.5.dp, vertical = 0.5.dp)
            ) {
                Text("Anti", color = t.p.text, fontSize = 7.sp, lineHeight = 8.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
            }
        }
    }
}

/**
 * 额度 / 进度条：健康时中性灰，<30% 转 act 橙，<10% 转 err 红。
 * [progress] = true 时表示下载 / 完成进度（数值越小不代表告警），始终中性灰。
 */
@Composable
internal fun QuotaBar(remaining: Double?, progress: Boolean = false) {
    val t = tk
    val target = ((remaining ?: 0.0) / 100).toFloat().coerceIn(0f, 1f)
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { shown = true }
    val width by animateFloatAsState(if (shown) target else 0f, motion(600), label = "bar")
    val fill = if (progress) t.meter else when (meterTone(remaining)) { Tone.ERR -> t.p.err; Tone.ACT -> t.p.act; else -> t.meter }
    Box(Modifier.fillMaxWidth().height(4.dp).clip(CircleShape).background(t.p.surface3)) {
        if (width > 0f) Box(Modifier.fillMaxHeight().fillMaxWidth(width).clip(CircleShape).background(fill))
    }
}
