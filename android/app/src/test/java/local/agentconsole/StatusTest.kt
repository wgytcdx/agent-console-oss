package local.agentconsole

import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class StatusTest {
    private val now = Instant.parse("2026-11-23T08:00:00Z")

    @Test fun taskLampsCoverEveryStateWithPulseOnlyForRunningAndReconciling() {
        val specs = listOf(
            taskSpec("待拆解", null, null, false, null), taskSpec("已分派", null, "codex", false, null),
            taskSpec("执行中", "launched", "codex", true, null), taskSpec("待验收", null, "gemini", false, null),
            taskSpec("已通过", null, "grok", false, null), taskSpec("已打回", null, "whale", false, null),
            taskSpec("待验收", null, "codex", false, "阻塞待裁决"), taskSpec("执行中", "reconciling", "whale", true, null))
        assertEquals(listOf("待拆解", "已分派", "执行中", "待验收", "已通过", "已打回", "阻塞待裁决", "待对账"), specs.map { it.label })
        assertEquals(listOf(Tone.NEU, Tone.INFO, Tone.ACCENT, Tone.WARN, Tone.OK, Tone.ERR, Tone.ERR, Tone.WARN), specs.map { it.tone })
        assertEquals(listOf("执行中", "待对账"), specs.filter { it.pulse }.map { it.label })
        assertTrue(specs[6].solid)
        assertEquals("等待子任务验收", taskSpec("执行中", null, "alice", false, null).label)
    }

    @Test fun runAgentAndComponentLamps() {
        assertEquals(listOf("已预留", "执行中", "待对账", "已结算", "失败", "未知"),
            listOf("reserved" to null, "launched" to null, "reconciling" to null, "settled" to "complete", "settled" to "failed", null to null)
                .map { (s, o) -> runSpec(s, o).label })
        assertEquals(Tone.NEU, agentSpec("codex", false, false, "ready", null, null).tone)
        assertTrue(agentSpec("claude", true, true, null, "ready", null).pulse)
        assertEquals("可派单", agentSpec("gemini", true, false, null, "ready", null).label)
        assertEquals(Tone.WARN, agentSpec("claude", true, false, null, "blocked", null).tone)
        assertEquals("未就绪", componentSpec(true, false).label)
        assertEquals("离线", componentSpec(false, true).label)
    }

    @Test fun providerTagsFlagBalanceExpiryAndShortWindows() {
        val row = ProviderQuota("codex-pool", "共享池", "a", now, QuotaStatus.VERIFIED, QuotaBalance(3.8, "USD"),
            listOf(QuotaWindow("5h", 15.0, null)), listOf(QuotaBatch(10.0, "credits", now.plusSeconds(3600))))
        assertEquals(listOf("已核验", "低余额", "临期", "窗口<20%"), quotaTags(row, now).map { it.label })
        assertEquals(listOf("读数陈旧"), quotaTags(row.copy(status = QuotaStatus.STALE, balance = null, windows = emptyList(), batches = emptyList()), now).map { it.label })
        assertEquals(listOf(Tone.OK, Tone.WARN, Tone.ERR, Tone.NEU), listOf(80.0, 30.0, 5.0, null).map(::windowTone))
    }
}
