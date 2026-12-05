package local.agentconsole

import android.content.Context
import android.provider.Settings
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material.ripple.RippleAlpha
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.shape.RoundedCornerShape

enum class AppStyle(val label: String) { CODEX("Codex"), ANTIGRAVITY("Antigravity"), CLAUDE("Claude Code") }
enum class ThemeMode(val label: String) { DARK("深色"), LIGHT("浅色"), SYSTEM("跟随系统") }

data class Appearance(val style: AppStyle = AppStyle.CODEX, val mode: ThemeMode = ThemeMode.DARK, val reduceMotion: Boolean = false)

class AppearanceStore(private val context: Context) {
    private val prefs = context.getSharedPreferences("appearance", Context.MODE_PRIVATE)
    private fun systemReduced() = runCatching {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }.getOrDefault(false)
    fun load() = Appearance(
        runCatching { AppStyle.valueOf(prefs.getString("style", null)!!) }.getOrDefault(AppStyle.CODEX),
        runCatching { ThemeMode.valueOf(prefs.getString("mode", null)!!) }.getOrDefault(ThemeMode.DARK),
        if (prefs.contains("reduce")) prefs.getBoolean("reduce", false) else systemReduced()
    )
    fun save(a: Appearance) = prefs.edit().putString("style", a.style.name).putString("mode", a.mode.name)
        .putBoolean("reduce", a.reduceMotion).apply()
}

data class Palette(
    val bg: Color, val surface: Color, val surface2: Color, val surface3: Color, val border: Color,
    val text: Color, val muted: Color, val accent: Color, val accent2: Color,
    val primaryBg: Color, val onPrimary: Color,
    val ok: Color, val warn: Color, val err: Color, val info: Color, val neu: Color,
    /** 「需处理」处理橙与运行态色，与 Web 端 --act / --run 对齐。 */
    val act: Color, val run: Color
)

data class Tokens(
    val p: Palette, val style: AppStyle, val dark: Boolean, val reduceMotion: Boolean,
    val radius: Dp, val radiusSm: Dp, val tagRadius: Dp, val heading: FontFamily, val tagMono: Boolean
) {
    val gradient get() = style == AppStyle.ANTIGRAVITY
    val primaryBrush: Brush get() = if (gradient) Brush.linearGradient(listOf(p.accent, p.accent2)) else Brush.linearGradient(listOf(p.primaryBg, p.primaryBg))
    fun tone(t: Tone) = when (t) {
        Tone.OK -> p.ok; Tone.WARN -> p.warn; Tone.ERR -> p.err; Tone.INFO -> p.info; Tone.NEU -> p.neu; Tone.ACCENT -> p.accent
        Tone.ACT -> p.act; Tone.RUN -> p.run
        Tone.WAIT -> lerp(p.info, p.neu, .45f)
        Tone.DONE -> lerp(p.ok, p.neu, .38f)
    }
    /** 选中态（Tab / 筛选 / 胶囊）统一用中性 surface3 底 + 正文色，不再用强调色描边或着色。 */
    val selectedBg: Color get() = p.surface3
    /** 健康进度/额度条用中性灰，仅低位才转 act / err。 */
    val meter: Color get() = p.neu
    val shape get() = RoundedCornerShape(radius)
    val shapeSm get() = RoundedCornerShape(radiusSm)
    val tagShape get() = RoundedCornerShape(tagRadius)
}

private fun c(hex: Long) = Color(hex or 0xFF000000)

fun palette(style: AppStyle, dark: Boolean): Palette = when (style) {
    // 安静版：Codex 品牌强调色改为中性（不再是绿色），绿色只表示「成功」。与 Web 端 Codex 令牌逐值对齐。
    AppStyle.CODEX -> if (dark) Palette(c(0x0a0a0b), c(0x131315), c(0x1b1b1e), c(0x25252a), c(0x2a2a2f), c(0xededef), c(0x94949c),
        c(0xe6e6e9), c(0xe6e6e9), c(0xededef), c(0x0a0a0b), c(0x5bb48b), c(0xd6a24a), c(0xef6464), c(0x7f9cc7), c(0x7d7d86),
        c(0xf0a050), c(0x6fb3c4))
    else Palette(c(0xf7f7f8), c(0xffffff), c(0xf0f0f2), c(0xe6e6ea), c(0xdcdce2), c(0x0d0d0f), c(0x5e5e66),
        c(0x18181b), c(0x18181b), c(0x0d0d0f), c(0xffffff), c(0x2f8a5f), c(0x9a6a12), c(0xc43030), c(0x3f63a0), c(0x696970),
        c(0xb8560b), c(0x2a7f91))
    AppStyle.ANTIGRAVITY -> if (dark) Palette(c(0x090e1c), c(0x10172e), c(0x162042), c(0x1e2b57), c(0x25335f), c(0xe7ebf8), c(0x95a0c4),
        c(0x5b8cff), c(0xa06bff), c(0x5b8cff), c(0xffffff), c(0x34d399), c(0xfbbf24), c(0xf87171), c(0x60a5fa), c(0x7883a8),
        c(0xffa94d), c(0xb48cff))
    else Palette(c(0xf3f5fc), c(0xffffff), c(0xeef1fb), c(0xe1e7f8), c(0xd4dcf2), c(0x11173a), c(0x50597e),
        c(0x3a6df0), c(0x7d4ee6), c(0x3a6df0), c(0xffffff), c(0x059669), c(0xb45309), c(0xdc2626), c(0x2563eb), c(0x6f799c),
        c(0xc2410c), c(0x6d3fd8))
    AppStyle.CLAUDE -> if (dark) Palette(c(0x191613), c(0x221e1a), c(0x2a2520), c(0x352f28), c(0x3b342d), c(0xece4d9), c(0xab9f92),
        c(0xd97757), c(0xd97757), c(0xc96a4b), c(0xfffaf3), c(0x93c47d), c(0xe2b25c), c(0xef6b82), c(0x8fb0cf), c(0x94897e),
        c(0xf0a35e), c(0xd97757))
    else Palette(c(0xf4efe6), c(0xfffcf6), c(0xf7f1e7), c(0xece3d5), c(0xdfd4c3), c(0x2a231d), c(0x6b5e50),
        c(0xc2603d), c(0xc2603d), c(0xc2603d), c(0xfffaf3), c(0x4f8a3c), c(0xa86f12), c(0xb8324f), c(0x3f6f9a), c(0x8b7f71),
        c(0xb45309), c(0xa15033))
}

fun tokens(style: AppStyle, dark: Boolean, reduce: Boolean) = when (style) {
    AppStyle.CODEX -> Tokens(palette(style, dark), style, dark, reduce, 10.dp, 6.dp, 4.dp, FontFamily.Default, true)
    AppStyle.ANTIGRAVITY -> Tokens(palette(style, dark), style, dark, reduce, 18.dp, 12.dp, 999.dp, FontFamily.Default, false)
    AppStyle.CLAUDE -> Tokens(palette(style, dark), style, dark, reduce, 12.dp, 8.dp, 6.dp, FontFamily.Serif, false)
}

val LocalTokens = staticCompositionLocalOf { tokens(AppStyle.CODEX, true, false) }
val tk: Tokens @Composable @ReadOnlyComposable get() = LocalTokens.current

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentTheme(appearance: Appearance, content: @Composable () -> Unit) {
    val dark = when (appearance.mode) { ThemeMode.DARK -> true; ThemeMode.LIGHT -> false; ThemeMode.SYSTEM -> isSystemInDarkTheme() }
    val t = tokens(appearance.style, dark, appearance.reduceMotion)
    val p = t.p
    val tint = lerp(p.surface, p.accent, .18f)
    val scheme = (if (dark) darkColorScheme() else lightColorScheme()).copy(
        primary = p.accent, onPrimary = p.onPrimary, primaryContainer = tint, onPrimaryContainer = p.text,
        secondary = p.accent2, secondaryContainer = tint, onSecondaryContainer = p.text,
        background = p.bg, onBackground = p.text, surface = p.surface, onSurface = p.text,
        surfaceVariant = p.surface2, onSurfaceVariant = p.muted, surfaceContainer = p.surface2,
        surfaceContainerHigh = p.surface2, surfaceContainerHighest = p.surface3, surfaceContainerLow = p.surface,
        outline = p.border, outlineVariant = p.border, error = p.err, onError = p.bg, inverseSurface = p.text, inverseOnSurface = p.bg
    )
    val base = Typography()
    val h = t.heading
    val typography = base.copy(
        headlineSmall = base.headlineSmall.copy(fontFamily = h, fontWeight = FontWeight.SemiBold, fontSize = 20.sp, lineHeight = 28.sp),
        titleLarge = base.titleLarge.copy(fontFamily = h, fontWeight = FontWeight.SemiBold, fontSize = 17.5.sp, lineHeight = 24.sp),
        titleMedium = base.titleMedium.copy(fontFamily = h, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 22.sp),
        titleSmall = base.titleSmall.copy(fontFamily = h, fontWeight = FontWeight.SemiBold, fontSize = 13.5.sp, lineHeight = 19.sp),
        bodyLarge = base.bodyLarge.copy(fontSize = 15.sp, lineHeight = 23.sp),
        bodyMedium = base.bodyMedium.copy(fontSize = 14.sp, lineHeight = 21.sp),
        bodySmall = base.bodySmall.copy(fontSize = 12.5.sp, lineHeight = 18.sp),
        labelMedium = base.labelMedium.copy(fontSize = 12.sp, lineHeight = 16.sp)
    )
    val shapes = Shapes(extraSmall = t.shapeSm, small = t.shapeSm, medium = t.shape, large = t.shape, extraLarge = t.shape)
    val strength = if (appearance.style == AppStyle.CODEX) .55f else 1f
    val ripple = RippleConfiguration(rippleAlpha = RippleAlpha(.16f * strength, .14f * strength, .10f * strength, .20f * strength))
    CompositionLocalProvider(LocalTokens provides t, LocalRippleConfiguration provides if (appearance.reduceMotion) null else ripple) {
        MaterialTheme(colorScheme = scheme, typography = typography, shapes = shapes, content = content)
    }
}

val MonoStyle = TextStyle(fontFamily = FontFamily.Monospace, fontFeatureSettings = "tnum")
/** 时间戳 / token 数等数值用常规字体 + 等宽数字，等宽字体只留给哈希、路径、模型 id 与代码。 */
val NumStyle = TextStyle(fontFeatureSettings = "tnum")
