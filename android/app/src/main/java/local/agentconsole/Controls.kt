package local.agentconsole

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.cos
import kotlin.math.sin

enum class BtnKind { PRIMARY, OUTLINE, GHOST, DANGER }

@Composable
fun AppButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, kind: BtnKind = BtnKind.PRIMARY,
              enabled: Boolean = true, loading: Boolean = false, small: Boolean = false) {
    val t = tk
    val p = t.p
    val interaction = remember { MutableInteractionSource() }
    val fg = when (kind) {
        BtnKind.PRIMARY -> p.onPrimary
        BtnKind.OUTLINE -> p.text
        BtnKind.GHOST -> p.accent
        BtnKind.DANGER -> p.err
    }
    val alpha by animateFloatAsState(if (enabled) 1f else .38f, motion(), label = "btnAlpha")
    val shape = t.shapeSm
    CompositionLocalProvider(LocalContentColor provides fg) {
        Box(modifier
            .then(if (kind == BtnKind.PRIMARY && t.gradient && enabled) Modifier.shadow(10.dp, shape, ambientColor = p.accent, spotColor = p.accent) else Modifier)
            .pressScale(interaction)
            .alpha(alpha)
            .clip(shape)
            .then(when (kind) {
                BtnKind.PRIMARY -> Modifier.background(t.primaryBrush)
                BtnKind.OUTLINE -> Modifier.border(1.dp, p.border, shape)
                BtnKind.DANGER -> Modifier.border(1.dp, p.err.copy(alpha = .4f), shape)
                BtnKind.GHOST -> Modifier
            })
            .clickable(interaction, LocalIndication.current, enabled = enabled && !loading, role = Role.Button, onClick = onClick)
            .pressOverlay(interaction, fg)
            .defaultMinSize(minHeight = if (small) 32.dp else 40.dp)
            .padding(horizontal = if (small) 10.dp else 14.dp),
            contentAlignment = Alignment.Center) {
            Text(text, color = fg, fontWeight = FontWeight.SemiBold, fontSize = if (small) 12.5.sp else 13.5.sp,
                maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.alpha(if (loading) 0f else 1f))
            if (loading) CircularProgressIndicator(Modifier.size(16.dp), color = fg, strokeWidth = 2.dp)
        }
    }
}

@Composable
fun FilterPill(label: String, selected: Boolean, onClick: () -> Unit, enabled: Boolean = true) {
    val t = tk
    val p = t.p
    val fg by animateColorAsState(if (selected) p.accent else p.muted, motion(), label = "pillFg")
    val bd by animateColorAsState(if (selected) p.accent.copy(alpha = .55f) else p.border, motion(), label = "pillBd")
    val bg by animateColorAsState(if (selected) p.accent.copy(alpha = .12f) else Color.Transparent, motion(), label = "pillBg")
    val shape = if (t.style == AppStyle.CODEX) RoundedCornerShape(6.dp) else t.tagShape
    val interaction = remember { MutableInteractionSource() }
    CompositionLocalProvider(LocalContentColor provides fg) {
        Row(Modifier.pressScale(interaction, .96f).alpha(if (enabled) 1f else .38f).clip(shape).background(bg).border(1.dp, bd, shape)
            .clickable(interaction, LocalIndication.current, enabled = enabled, role = Role.Checkbox, onClick = onClick)
            .pressOverlay(interaction).height(32.dp).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically) {
            AnimatedVisibility(selected, enter = if (t.reduceMotion) fadeIn(motion<Float>()) else expandHorizontally() + fadeIn(),
                exit = if (t.reduceMotion) fadeOut(motion<Float>()) else shrinkHorizontally() + fadeOut()) {
                Text("✓ ", color = fg, fontSize = 12.sp)
            }
            Text(label, color = fg, fontSize = 13.sp, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
fun AppSwitch(checked: Boolean, onChange: (Boolean) -> Unit, enabled: Boolean = true) {
    val p = tk.p
    Switch(checked, onChange, enabled = enabled, colors = SwitchDefaults.colors(
        checkedThumbColor = if (tk.style == AppStyle.CODEX) p.bg else p.onPrimary, checkedTrackColor = p.accent,
        checkedBorderColor = p.accent, uncheckedThumbColor = p.muted, uncheckedTrackColor = p.surface3, uncheckedBorderColor = p.border,
        disabledCheckedTrackColor = p.accent.copy(alpha = .38f), disabledUncheckedTrackColor = p.surface3.copy(alpha = .38f)))
}

@Composable
fun SwitchRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit, enabled: Boolean = true) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f), color = tk.p.text, fontSize = 14.sp)
        AppSwitch(checked, onChange, enabled)
    }
}

internal fun segmentedInnerRadius(outerRadius: Dp): Dp = (outerRadius - 2.dp).coerceAtLeast(4.dp)

@Composable
fun <T> Segmented(
    options: List<Pair<T, String>>,
    selected: T,
    fullWidth: Boolean = false,
    onSelect: (T) -> Unit
) {
    val t = tk
    val p = t.p
    val outer = t.shapeSm
    val inner = RoundedCornerShape(segmentedInnerRadius(t.radiusSm))
    Row(
        (if (fullWidth) Modifier.fillMaxWidth() else Modifier)
            .height(34.dp)
            .clip(outer)
            .background(p.surface2)
            .border(1.dp, p.border, outer)
            .padding(2.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        for ((value, label) in options) {
            val on = value == selected
            val bg by animateColorAsState(if (on) p.surface else Color.Transparent, motion(), label = "segBg")
            val fg by animateColorAsState(if (on) p.text else p.muted, motion(), label = "segFg")
            val interaction = remember { MutableInteractionSource() }
            val segMod = (if (fullWidth) Modifier.weight(1f) else Modifier)
                .fillMaxHeight()
                .pressScale(interaction, .96f)
                .clip(inner)
                .then(
                    if (on && t.gradient) {
                        Modifier
                            .background(Brush.linearGradient(listOf(p.accent.copy(alpha = .24f), p.accent2.copy(alpha = .18f))))
                            .border(1.dp, p.accent.copy(alpha = .48f), inner)
                    } else {
                        Modifier.background(bg)
                    }
                )
                .clickable(interaction, LocalIndication.current, role = Role.RadioButton) { onSelect(value) }
                .pressOverlay(interaction)
                .padding(horizontal = 10.dp)
            Box(segMod, contentAlignment = Alignment.Center) {
                Text(
                    label,
                    color = fg,
                    fontSize = 12.5.sp,
                    fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
internal fun SettingsGearButton(onClick: () -> Unit) {
    val t = tk
    val p = t.p
    val interaction = remember { MutableInteractionSource() }
    Box(
        Modifier
            .size(32.dp)
            .pressScale(interaction, .94f)
            .clip(t.shapeSm)
            .background(p.surface2)
            .border(1.dp, p.border, t.shapeSm)
            .clickable(interaction, LocalIndication.current, role = Role.Button, onClick = onClick)
            .pressOverlay(interaction),
        contentAlignment = Alignment.Center
    ) {
        val iconColor = p.text.copy(alpha = .86f)
        Canvas(Modifier.size(16.dp)) {
            val c = Offset(size.width / 2f, size.height / 2f)
            val rOuter = size.minDimension * 0.34f
            val rInner = size.minDimension * 0.14f
            val toothIn = size.minDimension * 0.35f
            val toothOut = size.minDimension * 0.47f
            val sw = 1.6.dp.toPx()
            drawCircle(color = iconColor, radius = rOuter, center = c, style = Stroke(width = sw))
            drawCircle(color = iconColor, radius = rInner, center = c)
            for (k in 0 until 8) {
                val rad = Math.toRadians((k * 45.0))
                val sx = c.x + (cos(rad) * toothIn).toFloat()
                val sy = c.y + (sin(rad) * toothIn).toFloat()
                val ex = c.x + (cos(rad) * toothOut).toFloat()
                val ey = c.y + (sin(rad) * toothOut).toFloat()
                drawLine(color = iconColor, start = Offset(sx, sy), end = Offset(ex, ey), strokeWidth = sw, cap = StrokeCap.Round)
            }
        }
    }
}

@Composable
internal fun NavTabVectorIcon(kind: String, color: Color) {
    Canvas(Modifier.size(18.dp)) {
        val sw = 1.65.dp.toPx()
        val w = size.width
        val h = size.height
        when (kind) {
            "tasks", "▤" -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.13f, h * 0.12f),
                    size = Size(w * 0.74f, h * 0.76f),
                    cornerRadius = CornerRadius(3.dp.toPx(), 3.dp.toPx()),
                    style = Stroke(width = sw)
                )
                for (ry in listOf(0.35f, 0.52f, 0.69f)) {
                    drawLine(
                        color = color,
                        start = Offset(w * 0.29f, h * ry),
                        end = Offset(w * (if (ry > 0.6f) 0.58f else 0.71f), h * ry),
                        strokeWidth = sw,
                        cap = StrokeCap.Round
                    )
                }
            }
            "farm", "◉" -> {
                val cr = CornerRadius(2.5.dp.toPx(), 2.5.dp.toPx())
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.12f, h * 0.15f),
                    size = Size(w * 0.76f, h * 0.30f),
                    cornerRadius = cr,
                    style = Stroke(width = sw)
                )
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.12f, h * 0.55f),
                    size = Size(w * 0.76f, h * 0.30f),
                    cornerRadius = cr,
                    style = Stroke(width = sw)
                )
                drawCircle(color = color, radius = 1.4.dp.toPx(), center = Offset(w * 0.28f, h * 0.30f))
                drawCircle(color = color, radius = 1.4.dp.toPx(), center = Offset(w * 0.28f, h * 0.70f))
            }
            "sweep" -> {
                drawCircle(color = color, radius = w * 0.29f, center = Offset(w * 0.44f, h * 0.44f), style = Stroke(width = sw))
                drawLine(
                    color = color,
                    start = Offset(w * 0.65f, h * 0.65f),
                    end = Offset(w * 0.86f, h * 0.86f),
                    strokeWidth = sw * 1.15f,
                    cap = StrokeCap.Round
                )
                drawLine(color = color, start = Offset(w * 0.33f, h * 0.45f), end = Offset(w * 0.41f, h * 0.53f), strokeWidth = sw, cap = StrokeCap.Round)
                drawLine(color = color, start = Offset(w * 0.41f, h * 0.53f), end = Offset(w * 0.56f, h * 0.36f), strokeWidth = sw, cap = StrokeCap.Round)
            }
            else -> {
                drawArc(
                    color = color,
                    startAngle = 140f,
                    sweepAngle = 260f,
                    useCenter = false,
                    topLeft = Offset(w * 0.12f, h * 0.14f),
                    size = Size(w * 0.76f, h * 0.76f),
                    style = Stroke(width = sw, cap = StrokeCap.Round)
                )
                drawLine(
                    color = color,
                    start = Offset(w * 0.50f, h * 0.54f),
                    end = Offset(w * 0.70f, h * 0.34f),
                    strokeWidth = sw,
                    cap = StrokeCap.Round
                )
                drawCircle(color = color, radius = 1.6.dp.toPx(), center = Offset(w * 0.50f, h * 0.54f))
            }
        }
    }
}

@Composable
fun BottomNav(
    tabs: List<Pair<String, String>>,
    current: String,
    badges: Map<String, Int> = emptyMap(),
    onSelect: (String) -> Unit
) {
    val t = tk
    val p = t.p
    val index = tabs.indexOfFirst { it.first == current }.coerceAtLeast(0)
    val pillShape = if (t.style == AppStyle.CODEX) RoundedCornerShape(8.dp) else CircleShape
    Column(Modifier.fillMaxWidth().background(p.surface)) {
        HorizontalDivider(color = p.border, thickness = 1.dp)
        BoxWithConstraints(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 10.dp, vertical = 7.dp)) {
            val width = maxWidth / tabs.size
            val offset by animateDpAsState(width * index, motion(280), label = "navIndicator")
            Box(Modifier.offset(x = offset).width(width).height(32.dp), contentAlignment = Alignment.Center) {
                val indMod = Modifier.size(68.dp, 32.dp).clip(pillShape).then(
                    if (t.gradient) {
                        Modifier
                            .background(Brush.linearGradient(listOf(p.accent.copy(alpha = .26f), p.accent2.copy(alpha = .20f))))
                            .border(1.dp, p.accent.copy(alpha = .46f), pillShape)
                    } else {
                        Modifier.background(p.accent.copy(alpha = .18f))
                    }
                )
                Box(indMod)
            }
            Row(Modifier.fillMaxWidth()) {
                tabs.forEachIndexed { i, (name, icon) ->
                    val on = i == index
                    val fg by animateColorAsState(if (on) p.text else p.muted, motion(), label = "navFg")
                    val interaction = remember { MutableInteractionSource() }
                    val badgeCount = badges[name] ?: 0
                    Column(
                        Modifier
                            .weight(1f)
                            .pressScale(interaction, .94f)
                            .clickable(interaction, null, role = Role.Tab) { onSelect(name) },
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Box(Modifier.width(68.dp).height(32.dp), contentAlignment = Alignment.Center) {
                            NavTabVectorIcon(icon, fg)
                            if (badgeCount > 0) {
                                Box(
                                    Modifier
                                        .align(Alignment.TopEnd)
                                        .offset(x = (-6).dp, y = 2.dp)
                                        .defaultMinSize(minWidth = 16.dp, minHeight = 15.dp)
                                        .clip(CircleShape)
                                        .background(p.accent)
                                        .padding(horizontal = 4.dp, vertical = 1.dp),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Text(
                                        if (badgeCount > 99) "99+" else badgeCount.toString(),
                                        color = p.onPrimary,
                                        fontSize = 9.5.sp,
                                        lineHeight = 11.sp,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            }
                        }
                        Text(name, fontSize = 12.sp, color = fg, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
                    }
                }
            }
        }
    }
}

@Composable
fun AppSnackbar(data: SnackbarData) {
    val t = tk
    Snackbar(data, shape = t.shapeSm, containerColor = t.p.text, contentColor = t.p.bg, actionColor = t.p.accent)
}

@Composable
fun SectionTitle(text: String, trailing: (@Composable () -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().padding(top = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Heading(text, Modifier.weight(1f))
        trailing?.invoke()
    }
}

/** Dropdown of common scenario presets plus a custom input mode so small-screen mobile actions need no manual typing. */
@Composable
internal fun PresetSelectField(
    label: String,
    presets: List<Pair<String, String>>,
    value: String,
    onValueChange: (String) -> Unit,
    customPlaceholder: String = "补充自定义说明…",
    enabled: Boolean = true,
    compact: Boolean = false
) {
    val t = tk
    val p = t.p
    var menuOpen by remember { mutableStateOf(false) }
    val matchedPreset = presets.firstOrNull { it.second == value }
    var customMode by rememberSaveable(label) { mutableStateOf(value.isNotEmpty() && matchedPreset == null) }
    val displayTitle = when {
        customMode -> "✏️ 自定义填写"
        matchedPreset != null -> matchedPreset.first
        value.isBlank() -> presets.firstOrNull()?.first ?: "点击选择预设或自定义"
        else -> value
    }

    LaunchedEffect(Unit) {
        if (value.isEmpty() && !customMode && presets.isNotEmpty()) {
            onValueChange(presets.first().second)
        }
    }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth()
                    .clip(t.shapeSm)
                    .background(p.surface2)
                    .border(1.dp, if (menuOpen) p.accent else p.border, t.shapeSm)
                    .alpha(if (enabled) 1f else .5f)
                    .clickable(enabled = enabled) { menuOpen = true }
                    .padding(horizontal = 11.dp, vertical = if (compact) 8.dp else 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (!compact) Text(label, color = p.muted, fontSize = 11.sp)
                    Text(displayTitle, color = p.text, fontSize = 12.5.sp, maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis)
                }
                Text("▾", color = p.accent, fontSize = 13.sp, fontWeight = FontWeight.Bold)
            }
            DropdownMenu(
                expanded = menuOpen,
                onDismissRequest = { menuOpen = false },
                containerColor = p.surface2,
                shape = t.shapeSm
            ) {
                for ((itemLabel, fillVal) in presets) {
                    val selected = !customMode && value == fillVal
                    DropdownMenuItem(
                        text = {
                            Text(
                                itemLabel,
                                color = if (selected) p.accent else p.text,
                                fontSize = 13.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                            )
                        },
                        onClick = {
                            customMode = false
                            onValueChange(fillVal)
                            menuOpen = false
                        }
                    )
                }
                HorizontalDivider(color = p.border)
                DropdownMenuItem(
                    text = {
                        Text(
                            "✏️ 自定义填写说明…",
                            color = if (customMode) p.accent else p.text,
                            fontSize = 13.sp,
                            fontWeight = if (customMode) FontWeight.SemiBold else FontWeight.Normal
                        )
                    },
                    onClick = {
                        customMode = true
                        if (matchedPreset != null) onValueChange("")
                        menuOpen = false
                    }
                )
            }
        }
        if (customMode) {
            Field(value, onValueChange, customPlaceholder, lines = 2)
        }
    }
}
