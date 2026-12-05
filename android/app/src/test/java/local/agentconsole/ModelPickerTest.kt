package local.agentconsole

import org.junit.Assert.*
import org.junit.Test

class ModelPickerTest {
    @Test fun splitsDefaultLabelIntoHeadAndHint() {
        assertEquals(
            "默认自动优选" to "当前首推 raccoon/sn-glm-5-3-flash",
            splitModelDefaultLabel("默认自动优选（当前首推 raccoon/sn-glm-5-3-flash）")
        )
        assertEquals("默认路由组" to "auto/gpt-6.2-sol", splitModelDefaultLabel("默认路由组 (auto/gpt-6.2-sol)"))
        assertEquals("默认模型" to null, splitModelDefaultLabel("默认模型"))
    }

    @Test fun groupsOptionsByProviderPreservingOrder() {
        val groups = groupModelOptions(
            listOf(
                "raccoon/a" to "raccoon/a",
                "codearts/b" to "codearts/b",
                "raccoon/c" to "raccoon/c",
                "gpt-reserve" to "gpt-reserve"
            )
        )
        assertEquals(listOf("raccoon", "codearts", ""), groups.map { it.first })
        assertEquals(listOf("raccoon/a", "raccoon/c"), groups[0].second.map { it.first })
    }
}
