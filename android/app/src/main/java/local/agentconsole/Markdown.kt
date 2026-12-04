package local.agentconsole

import androidx.compose.foundation.background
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

sealed interface MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
    data class ListItem(val depth: Int, val marker: String, val text: String) : MdBlock
    data class Quote(val text: String) : MdBlock
    data class Code(val text: String) : MdBlock
    data class Table(val rows: List<List<String>>) : MdBlock
    data object Rule : MdBlock
}

private val bullet = Regex("""^(\s*)([-*+]|\d+[.)])\s+(.*)$""")
private val heading = Regex("""^(#{1,6})\s+(.*)$""")
private fun cells(line: String): List<String> {
    val s = line.trim().trim('|')
    val out = mutableListOf<String>()
    val cur = StringBuilder()
    var inCode = false
    var k = 0
    while (k < s.length) {
        val ch = s[k]
        when {
            ch == '`' -> { inCode = !inCode; cur.append(ch) }
            ch == '\\' && k + 1 < s.length && s[k + 1] == '|' -> { cur.append('|'); k++ }
            ch == '|' && !inCode -> { out += cur.toString().trim(); cur.clear() }
            else -> cur.append(ch)
        }
        k++
    }
    out += cur.toString().trim()
    return out
}

private fun unescapeJsonStr(raw: String): String {
    val sb = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        val c = raw[i]
        if (c == '\\' && i + 1 < raw.length) {
            when (val n = raw[i + 1]) {
                '"', '\\', '/' -> { sb.append(n); i += 2 }
                'n' -> { sb.append('\n'); i += 2 }
                'r' -> { i += 2 }
                't' -> { sb.append("  "); i += 2 }
                'u' -> if (i + 5 < raw.length) {
                    val code = raw.substring(i + 2, i + 6).toIntOrNull(16)
                    if (code != null) { sb.append(code.toChar()); i += 6 } else { sb.append(c); i++ }
                } else { sb.append(c); i++ }
                else -> { sb.append(n); i += 2 }
            }
        } else {
            sb.append(c)
            i++
        }
    }
    return sb.toString()
}

private val jsonQuotedToken = Regex(""""((?:\\.|[^"\\])*)"""")

private fun extractJsonStringField(json: String, key: String): String? {
    val m = Regex(""""${Regex.escape(key)}"\s*:\s*"((?:\\.|[^"\\])*)"""").find(json) ?: return null
    return unescapeJsonStr(m.groupValues[1]).trim()
}

private fun extractJsonStringArray(json: String, key: String): List<String>? {
    val startMatch = Regex(""""${Regex.escape(key)}"\s*:\s*\[""").find(json) ?: return null
    var idx = startMatch.range.last + 1
    var inStr = false
    var esc = false
    var depth = 1
    while (idx < json.length && depth > 0) {
        val ch = json[idx]
        if (esc) esc = false
        else if (ch == '\\' && inStr) esc = true
        else if (ch == '"') inStr = !inStr
        else if (!inStr) {
            if (ch == '[') depth++
            else if (ch == ']') depth--
        }
        idx++
    }
    if (depth != 0) return null
    val slice = json.substring(startMatch.range.last + 1, idx - 1)
    return jsonQuotedToken.findAll(slice).map { unescapeJsonStr(it.groupValues[1]).trim() }.filter { it.isNotEmpty() }.toList()
}

/** Converts structured review/arbiter JSON verdicts into clean Markdown reports, or wraps raw JSON in fenced code. */
fun normalizeStructuredMarkdown(source: String): String {
    val trimmed = source.trim()
    if (trimmed.isEmpty()) return source
    val fenceMatch = Regex("""^```(?:json)?\s*([\s\S]*?)\s*```$""", RegexOption.IGNORE_CASE).find(trimmed)
    val candidate = (fenceMatch?.groupValues?.get(1) ?: trimmed).trim()
    if (!((candidate.startsWith("{") && candidate.endsWith("}")) || (candidate.startsWith("[") && candidate.endsWith("]")))) {
        return source
    }
    if (candidate.startsWith("{")) {
        val blockers = extractJsonStringArray(candidate, "blockers")
        val suggestions = extractJsonStringArray(candidate, "suggestions")
        if (blockers != null || suggestions != null) {
            val bl = blockers.orEmpty()
            val sg = suggestions.orEmpty()
            return buildString {
                appendLine("## 只读审查结论报告")
                appendLine()
                val summary = if (bl.isNotEmpty()) "**存在 ${bl.size} 项阻断问题**" else "**无阻断问题（可直接放行）**"
                appendLine("- **审查结论**：$summary · ${sg.size} 项优化建议")
                if (bl.isNotEmpty()) {
                    appendLine()
                    appendLine("### 阻断项（Blockers）")
                    appendLine()
                    bl.forEachIndexed { idx, item -> appendLine("${idx + 1}. ${item.replace("\n", " ")}") }
                }
                if (sg.isNotEmpty()) {
                    appendLine()
                    appendLine("### 改进建议（Suggestions）")
                    appendLine()
                    sg.forEachIndexed { idx, item -> appendLine("${idx + 1}. ${item.replace("\n", " ")}") }
                }
            }.trimEnd()
        }
        val decision = extractJsonStringField(candidate, "decision")
        val reason = extractJsonStringField(candidate, "reason")
        if (decision != null && reason != null) {
            val label = if (decision == "reject") "**建议打回返修**" else "**建议直接放行通过**"
            val conf = extractJsonStringField(candidate, "confidence") ?: "medium"
            val headline = extractJsonStringField(candidate, "headline").orEmpty()
            val actionNote = extractJsonStringField(candidate, "action_note").orEmpty()
            return buildString {
                appendLine("## 第三方辅助判定报告")
                appendLine()
                appendLine("- **建议结论**：$label（置信度 `$conf`）")
                if (headline.isNotEmpty()) appendLine("- **核心判断**：$headline")
                appendLine()
                appendLine("### 判定依据")
                appendLine()
                appendLine(reason)
                if (actionNote.isNotEmpty()) {
                    appendLine()
                    appendLine("### 建议采纳意见")
                    appendLine()
                    appendLine("> ${actionNote.replace("\n", " ")}")
                }
            }.trimEnd()
        }
    }
    return if (fenceMatch != null) source else "```json\n$candidate\n```"
}

/** Block-level Markdown subset used by agent replies: headings, lists, quotes, fenced code, tables, rules. */
fun parseMarkdown(source: String): List<MdBlock> {
    val normalized = normalizeStructuredMarkdown(source)
    val out = mutableListOf<MdBlock>()
    val lines = normalized.replace("\r\n", "\n").split('\n')
    var i = 0
    val para = StringBuilder()
    fun flush() { if (para.isNotBlank()) out += MdBlock.Paragraph(para.toString().trim()); para.clear() }
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()
        when {
            trimmed.startsWith("```") -> {
                flush()
                val code = StringBuilder(); i++
                while (i < lines.size && !lines[i].trim().startsWith("```")) { code.appendLine(lines[i]); i++ }
                out += MdBlock.Code(code.toString().trimEnd('\n'))
            }
            trimmed.isEmpty() -> flush()
            heading.matches(trimmed) -> { flush(); val m = heading.find(trimmed)!!; out += MdBlock.Heading(m.groupValues[1].length, m.groupValues[2]) }
            Regex("""^([-*_])(\s*\1){2,}$""").matches(trimmed) -> { flush(); out += MdBlock.Rule }
            trimmed.startsWith(">") -> { flush(); out += MdBlock.Quote(trimmed.removePrefix(">").trim()) }
            trimmed.startsWith("|") && i + 1 < lines.size && Regex("""^\|?\s*:?-{2,}""").containsMatchIn(lines[i + 1].trim()) -> {
                flush()
                val rows = mutableListOf(cells(trimmed)); i += 2
                while (i < lines.size && lines[i].trim().startsWith("|")) { rows += cells(lines[i]); i++ }
                out += MdBlock.Table(rows); continue
            }
            bullet.matches(line) -> {
                flush(); val m = bullet.find(line)!!
                val marker = m.groupValues[2].let { if (it.first().isDigit()) it.trimEnd(')').trimEnd('.') + "." else "•" }
                out += MdBlock.ListItem(m.groupValues[1].length / 2, marker, m.groupValues[3])
            }
            else -> { if (para.isNotEmpty()) para.append(' '); para.append(trimmed) }
        }
        i++
    }
    flush()
    return out
}

private val inline = Regex("""`([^`]+)`|\*\*((?:`[^`]+`|[^`])+?)\*\*|__((?:`[^`]+`|[^`])+?)__|~~((?:`[^`]+`|[^`~])+?)~~|\[([^\]]+)]\(([^)\s]+)\)|(?<![\w*])\*(?!\s)((?:`[^`]+`|[^`\n*])+?)(?<!\s)\*(?!\*)|(?<![\w_])_(?!\s)((?:`[^`]+`|[^`\n_])+?)(?<!\s)_(?!\w)""")
private val inlineInner = Regex("""`([^`]+)`|~~([^`~]+?)~~|\[([^\]]+)]\(([^)\s]+)\)""")

fun inlineMarkdown(text: String, code: SpanStyle, link: SpanStyle, allowNest: Boolean = true): AnnotatedString = buildAnnotatedString {
    val pat = if (allowNest) inline else inlineInner
    var at = 0
    for (m in pat.findAll(text)) {
        append(text.substring(at, m.range.first))
        val g = m.groupValues
        if (allowNest) when {
            g[1].isNotEmpty() -> withStyle(code) { append(" ${g[1]} ") }
            g[2].isNotEmpty() || g[3].isNotEmpty() -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                append(inlineMarkdown(g[2].ifEmpty { g[3] }, code, link, allowNest = false))
            }
            g[4].isNotEmpty() -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                append(inlineMarkdown(g[4], code, link, allowNest = false))
            }
            g[5].isNotEmpty() -> withStyle(link) { append(inlineMarkdown(g[5], code, link, allowNest = false)) }
            else -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                append(inlineMarkdown(g[7].ifEmpty { g[8] }, code, link, allowNest = false))
            }
        } else when {
            g[1].isNotEmpty() -> withStyle(code) { append(" ${g[1]} ") }
            g[2].isNotEmpty() -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { append(g[2]) }
            g[3].isNotEmpty() -> withStyle(link) { append(g[3]) }
        }
        at = m.range.last + 1
    }
    append(text.substring(at))
}

@Composable
fun MarkdownView(blocks: List<MdBlock>, modifier: Modifier = Modifier) {
    val t = tk
    val p = t.p
    val code = SpanStyle(fontFamily = FontFamily.Monospace, background = p.surface3, fontSize = 13.sp)
    val link = SpanStyle(color = p.accent, textDecoration = TextDecoration.Underline)
    val inl = { s: String -> inlineMarkdown(s, code, link) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (b in blocks) when (b) {
            is MdBlock.Heading -> Text(inl(b.text), color = p.text, fontFamily = t.heading, fontWeight = FontWeight.SemiBold,
                fontSize = when (b.level) { 1 -> 20.sp; 2 -> 17.sp; 3 -> 15.sp; else -> 14.sp }, modifier = Modifier.padding(top = 4.dp))
            is MdBlock.Paragraph -> Text(inl(b.text), color = p.text, fontSize = 14.sp, lineHeight = 22.sp)
            is MdBlock.ListItem -> Row(Modifier.padding(start = (b.depth * 14).dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(b.marker, color = p.accent, fontSize = 14.sp, lineHeight = 22.sp, fontFamily = if (b.marker == "•") null else FontFamily.Monospace)
                Text(inl(b.text), color = p.text, fontSize = 14.sp, lineHeight = 22.sp, modifier = Modifier.weight(1f))
            }
            is MdBlock.Quote -> Row(Modifier.height(IntrinsicSize.Min)) {
                Box(Modifier.width(3.dp).fillMaxHeight().background(p.accent.copy(alpha = .6f)))
                Text(inl(b.text), color = p.muted, fontSize = 14.sp, lineHeight = 22.sp, modifier = Modifier.padding(start = 10.dp))
            }
            is MdBlock.Code -> Box(Modifier.fillMaxWidth().background(p.surface2, t.shapeSm).border(1.dp, p.border, t.shapeSm)
                .horizontalScroll(rememberScrollState()).padding(12.dp)) {
                Text(b.text, color = p.text, fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 18.sp, softWrap = false)
            }
            is MdBlock.Table -> MarkdownTableBlock(b, inl)
            MdBlock.Rule -> HorizontalDivider(color = p.border, modifier = Modifier.padding(vertical = 4.dp))
        }
    }
}

private fun visualCellWeight(raw: String): Int {
    val plain = raw.replace("`", "").replace("**", "").replace("~~", "")
        .replace(Regex("""\[([^\]]+)]\([^)]+\)"""), "$1").trim()
    var w = 0
    for (ch in plain) w += if (ch.code > 127) 2 else 1
    return w
}

private fun columnFixedWidth(maxWeight: Int, colIndex: Int): Dp = when {
    maxWeight <= 8 -> 84.dp
    maxWeight <= 14 -> 114.dp
    maxWeight <= 24 -> 148.dp
    maxWeight <= 40 -> 192.dp
    colIndex == 0 -> 164.dp
    else -> 236.dp
}

@Composable
private fun MarkdownTableBlock(table: MdBlock.Table, inl: (String) -> AnnotatedString) {
    val t = tk
    val p = t.p
    val colCount = remember(table.rows) { table.rows.maxOfOrNull { it.size } ?: 0 }
    if (colCount == 0) return
    val colWidths = remember(table.rows, colCount) {
        (0 until colCount).map { col ->
            val maxW = table.rows.maxOfOrNull { row -> visualCellWeight(row.getOrElse(col) { "" }) } ?: 8
            columnFixedWidth(maxW, col)
        }
    }
    val totalWidth = remember(colWidths) {
        colWidths.fold(0.dp) { acc, w -> acc + w } + (colCount - 1).coerceAtLeast(0).dp
    }
    val canStackCards = colCount >= 3 && table.rows.size >= 2
    var cardMode by rememberSaveable(table.rows.size, colCount) { mutableStateOf(false) }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (canStackCards) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.End) {
                FilterPill(if (cardMode) "⊞ 切换对齐表格" else "▤ 切换适屏卡片", cardMode, { cardMode = !cardMode })
            }
        }
        if (cardMode && canStackCards) {
            val headers = table.rows.first()
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (r in 1..table.rows.lastIndex) {
                    val row = table.rows[r]
                    Column(Modifier.fillMaxWidth().background(p.surface2, t.shapeSm).border(1.dp, p.border, t.shapeSm).padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (c in 0 until colCount) {
                            val cellText = row.getOrElse(c) { "" }
                            if (cellText.isEmpty()) continue
                            val hdr = headers.getOrElse(c) { "列 ${c + 1}" }
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(inl(hdr), color = p.muted, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                                Text(inl(cellText), color = p.text, fontSize = 13.sp, lineHeight = 19.sp)
                            }
                            if (c < colCount - 1) HorizontalDivider(color = p.border.copy(alpha = .5f))
                        }
                    }
                }
            }
        } else {
            Box(Modifier.fillMaxWidth().border(1.dp, p.border, t.shapeSm).horizontalScroll(rememberScrollState())) {
                Column(Modifier.width(totalWidth)) {
                    table.rows.forEachIndexed { r, row ->
                        val rowBg = when {
                            r == 0 -> p.surface2
                            r % 2 == 0 -> p.surface2.copy(alpha = .35f)
                            else -> Color.Transparent
                        }
                        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).background(rowBg)) {
                            for (c in 0 until colCount) {
                                val cell = row.getOrElse(c) { "" }
                                Box(Modifier.width(colWidths[c]).padding(horizontal = 10.dp, vertical = 8.dp)) {
                                    Text(
                                        inl(cell),
                                        color = p.text,
                                        fontSize = 13.sp,
                                        lineHeight = 19.sp,
                                        fontWeight = if (r == 0) FontWeight.SemiBold else null
                                    )
                                }
                                if (c < colCount - 1) {
                                    Box(Modifier.width(1.dp).fillMaxHeight().background(p.border))
                                }
                            }
                        }
                        if (r < table.rows.lastIndex) HorizontalDivider(color = p.border)
                    }
                }
            }
        }
    }
}

@Composable
fun CollapsibleMarkdown(key: String, text: String, collapsedLines: Int = 12) {
    val lines = remember(text) { text.lines() }
    val long = lines.size > collapsedLines || text.length > collapsedLines * 55
    var expanded by rememberSaveable(key) { mutableStateOf(false) }
    val shown = remember(text, expanded, long) {
        if (long && !expanded) lines.take(collapsedLines).joinToString("\n").take(collapsedLines * 60) else text
    }
    val blocks = remember(shown) { parseMarkdown(shown) }
    MarkdownView(blocks, Modifier.fillMaxWidth())
    if (long) AppButton(if (expanded) "收起内容" else "展开全文（共 ${lines.size} 行）",
        { expanded = !expanded }, kind = BtnKind.GHOST, small = true)
}
