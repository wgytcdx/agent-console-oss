package local.agentconsole

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import org.json.JSONObject

private const val COLLAPSED_LINES = 40

/** The executor's REPLY.md, rendered as Markdown; long replies collapse to 40 lines with a full-screen reader. */
@Composable
internal fun ReplyPanel(taskId: String, version: Any?, emphasize: Boolean, load: suspend (String) -> JSONObject) {
    val p = tk.p
    var text by remember(taskId) { mutableStateOf<String?>(null) }
    var truncated by remember(taskId) { mutableStateOf(false) }
    var error by remember(taskId) { mutableStateOf<String?>(null) }
    var expanded by rememberSaveable(taskId) { mutableStateOf(false) }
    var reader by remember { mutableStateOf(false) }
    LaunchedEffect(taskId, version) {
        try {
            val item = load("REPLY.md")
            if (item.optBoolean("binary")) error = "回执不是文本文件" else { text = item.optString("preview"); truncated = item.optBoolean("truncated"); error = null }
        } catch (e: CancellationException) { throw e }
          catch (e: HttpFailure) { error = e.message }
          catch (_: Exception) { error = "读取回执失败" }
    }
    Panel(accent = if (emphasize) p.accent else null) {
        val lines = text?.lines().orEmpty()
        val long = lines.size > COLLAPSED_LINES
        Row(verticalAlignment = Alignment.CenterVertically) {
            Heading("执行回执", Modifier.weight(1f))
            if (text != null) Mono("REPLY.md · ${lines.size} 行")
            if (text != null) AppButton("全屏", { reader = true }, kind = BtnKind.GHOST, small = true)
        }
        when {
            error != null -> Text(error!!, color = p.err, fontSize = 13.sp)
            text == null -> Muted("正在读取回执…")
            text!!.isBlank() -> Muted("回执为空")
            else -> {
                val shown = if (long && !expanded) lines.take(COLLAPSED_LINES).joinToString("\n") else text!!
                val blocks = remember(shown) { parseMarkdown(shown) }
                Box(Modifier.fillMaxWidth().animateContentSize()) {
                    MarkdownView(blocks, Modifier.fillMaxWidth())
                    if (long && !expanded) Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(56.dp)
                        .background(Brush.verticalGradient(listOf(Color.Transparent, p.surface))))
                }
                if (long) AppButton(if (expanded) "收起" else "展开全文（共 ${lines.size} 行）", { expanded = !expanded }, kind = BtnKind.GHOST, small = true)
                if (truncated) Muted("只显示前 64 KiB，完整内容在 Mac 工作目录")
            }
        }
    }
    if (reader && text != null) Dialog({ reader = false }, DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize(), color = p.bg, contentColor = p.text) {
            Column(Modifier.fillMaxSize().systemBarsPadding()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("执行回执", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, color = p.text)
                    AppButton("关闭", { reader = false }, kind = BtnKind.OUTLINE, small = true)
                }
                HorizontalDivider(color = p.border)
                val blocks = remember(text) { parseMarkdown(text!!) }
                MarkdownView(blocks, Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp))
            }
        }
    }
}
