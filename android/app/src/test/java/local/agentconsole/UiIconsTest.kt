package local.agentconsole

import androidx.compose.ui.graphics.vector.PathParser
import org.junit.Assert.assertTrue
import org.junit.Test

class UiIconsTest {
    /** 安静版用 Material 路径数据替代 emoji 图标：每条路径都必须能被解析为非空节点，避免运行时崩溃。 */
    @Test fun everyIconPathParses() {
        assertTrue(UiIcons.pathData.isNotEmpty())
        for ((name, d) in UiIcons.pathData) {
            val nodes = PathParser().parsePathString(d).toNodes()
            assertTrue("$name should produce path nodes", nodes.size > 2)
        }
    }
}
