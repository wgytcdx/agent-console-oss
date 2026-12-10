package local.agentconsole

import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun SettingsPage(
    current: Connection?,
    busy: Boolean,
    appearance: Appearance,
    localVersionName: String = "",
    localVersionCode: Long = 0L,
    remoteUpdate: AppUpdateInfo? = null,
    onCheckUpdate: () -> Unit = {},
    changeAppearance: (Appearance) -> Unit,
    save: (Connection) -> Unit
) {
    val p = tk.p
    Panel {
        Heading("界面风格")
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (style in AppStyle.entries) StyleCard(style, appearance.style == style, Modifier.weight(1f)) {
                changeAppearance(appearance.copy(style = style))
            }
        }
        Heading("显示模式")
        Segmented(ThemeMode.entries.map { it to it.label }, appearance.mode, fullWidth = true) { changeAppearance(appearance.copy(mode = it)) }
        SwitchRow("减少动态效果", appearance.reduceMotion, { changeAppearance(appearance.copy(reduceMotion = it)) })
        Muted("开启后移除涟漪、呼吸灯和页面转场，保留按压高亮。")
    }
    ConnectionForm(current, busy, save)
    if (localVersionName.isNotEmpty()) {
        val hasNew = remoteUpdate != null && remoteUpdate.versionCode > localVersionCode
        Panel {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Heading("应用版本与在线更新", Modifier.weight(1f))
                StatusTag(if (hasNew) "新版本 v${remoteUpdate!!.versionName}" else "已是最新", if (hasNew) Tone.ACT else Tone.OK)
            }
            Num("当前已安装：v$localVersionName (Build $localVersionCode)")
            Muted("开启 Tailscale 打开应用时会自动检测 Mac 端最新构建包并弹窗提醒升级。")
            AppButton(if (hasNew) "立即升级至 v${remoteUpdate!!.versionName}" else "检查在线更新", onCheckUpdate,
                Modifier.fillMaxWidth(), if (hasNew) BtnKind.PRIMARY else BtnKind.OUTLINE, enabled = !busy && current != null)
        }
    }
}

@Composable
private fun StyleCard(style: AppStyle, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val t = tk
    val preview = palette(style, t.dark)
    // 安静版：选中风格卡 = 中性 surface3 底 + 中性加深描边，不用强调色。
    val border by animateColorAsState(if (selected) t.p.text.copy(alpha = .45f) else t.p.border, motion(), label = "styleBorder")
    val interaction = remember { MutableInteractionSource() }
    Column(modifier.pressScale(interaction, .96f).clip(t.shapeSm).background(if (selected) t.selectedBg else t.p.surface2)
        .border(1.dp, border, t.shapeSm)
        .clickable(interaction, LocalIndication.current, role = Role.RadioButton, onClick = onClick)
        .pressOverlay(interaction).padding(horizontal = 8.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth().height(26.dp).clip(RoundedCornerShape(6.dp))) {
            for (c in listOf(preview.bg, preview.text, preview.accent2.takeIf { style == AppStyle.ANTIGRAVITY } ?: preview.surface3, preview.accent))
                Box(Modifier.weight(1f).fillMaxHeight().background(c))
        }
        Text(style.label, color = t.p.text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
    }
}

@Composable
private fun ConnectionForm(current: Connection?, busy: Boolean, save: (Connection) -> Unit) {
    var address by rememberSaveable { mutableStateOf(current?.address.orEmpty()) }
    var relayAddress by rememberSaveable { mutableStateOf(current?.relayAddress.orEmpty()) }
    var token by remember { mutableStateOf(current?.token.orEmpty()) }
    var error by remember { mutableStateOf("") }
    Panel {
        Heading("Hub 与中继连接")
        Muted("局域网/Tailscale 优先直连 Mac Hub；可选填写 HTTPS 443 加密中继地址，切蜂窝网或 Clash 开启时无缝切换。")
        Field(address, { address = it }, "Hub 地址", placeholder = "https://hub.example.org",
            keyboard = KeyboardOptions(keyboardType = KeyboardType.Uri), isError = error.isNotEmpty())
        Field(relayAddress, { relayAddress = it }, "可选 HTTPS 443 中继地址", placeholder = "https://relay.example.org（留空仅直连）",
            keyboard = KeyboardOptions(keyboardType = KeyboardType.Uri), isError = error.isNotEmpty())
        Field(token, { token = it }, "配对令牌", password = true,
            keyboard = KeyboardOptions(keyboardType = KeyboardType.Password), isError = error.isNotEmpty())
        if (error.isNotEmpty()) Text(error, color = tk.p.err, fontSize = 12.sp)
        if (current != null) {
            val relayTag = if (!current.relayAddress.isNullOrBlank()) " · 已配中继" else ""
            StatusTag("已保存 ${current.address.removePrefix("http://").removePrefix("https://")}$relayTag", Tone.OK)
        }
        AppButton("连接并保存", {
            try {
                val base = hubAddress(address)
                val relay = relayAddress.trim().takeIf { it.isNotEmpty() }?.let { hubAddress(it, allowCleartextTraffic = false) }
                require(token.trim().length >= 32) { "请输入完整配对令牌" }
                error = ""; save(Connection(base, token.trim(), relay))
            } catch (_: Exception) { error = "请检查 Hub 地址、HTTPS 中继地址与配对令牌格式。" }
        }, Modifier.fillMaxWidth(), enabled = !busy, loading = busy)
    }
}
