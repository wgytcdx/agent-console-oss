package local.agentconsole

import org.junit.Assert.*
import org.junit.Test

class TaskTierTest {
    private fun f(status: String, waiting: String? = null, tone: String? = null, text: String? = null, release: String? = null, managed: Boolean = false) =
        TaskFacts(status, waiting, tone, text, release, managed)

    @Test fun approvedTasksSplitIntoDoneRunAndErrByReleaseAndOpsBadge() {
        assertEquals(TaskTier.DONE, taskTier(f("已通过")))
        assertEquals(TaskTier.DONE, taskTier(f("已通过", tone = "ok", text = "已发布")))
        assertEquals(TaskTier.ERR, taskTier(f("已通过", release = "failed")))
        assertEquals(TaskTier.ERR, taskTier(f("已通过", release = "partial")))
        assertEquals(TaskTier.ERR, taskTier(f("已通过", tone = "warn")))
        assertEquals(TaskTier.ERR, taskTier(f("已通过", tone = "err", release = "running")))
        assertEquals(TaskTier.RUN, taskTier(f("已通过", release = "running")))
        assertEquals(TaskTier.RUN, taskTier(f("已通过", tone = "info", text = "发布中 2/4")))
        // waiting_on 不影响已通过的判定顺序
        assertEquals(TaskTier.DONE, taskTier(f("已通过", waiting = "待门禁确认")))
    }

    @Test fun actionWaitsWinOverErrAndRunAndReviewIsAction() {
        for (w in listOf("待门禁确认", "待人工确认", "阻塞待裁决", "待对账")) {
            assertEquals(w, TaskTier.ACTION, taskTier(f("执行中", w)))
            assertEquals(w, TaskTier.ACTION, taskTier(f("已打回", w)))
        }
        assertEquals(TaskTier.ACTION, taskTier(f("待验收")))
        assertEquals(TaskTier.ACTION, taskTier(f("待验收", "待审查")))
    }

    @Test fun errRunAndWaitTiers() {
        for (w in listOf("执行中断", "执行器熔断", "已打回", "已终止")) assertEquals(w, TaskTier.ERR, taskTier(f("已分派", w)))
        assertEquals(TaskTier.ERR, taskTier(f("已打回")))
        assertEquals(TaskTier.ERR, taskTier(f("已终止")))
        assertEquals(TaskTier.RUN, taskTier(f("执行中", "执行中")))
        for (w in listOf("排队中", "待父任务", "待节点就绪", "待额度窗口", "待启动", "待分派", "已暂停", "未就绪", "待审查")) {
            assertEquals(w, TaskTier.WAIT, taskTier(f("已分派", w)))
        }
        assertEquals(TaskTier.WAIT, taskTier(f("待拆解")))
        assertEquals(TaskTier.WAIT, taskTier(f("已分派")))
    }

    @Test fun tierNamesAndTonesMatchWeb() {
        assertEquals(listOf("需处理", "异常", "运行中", "等待中", "已完成"), TaskTier.values().map { it.label })
        assertEquals(listOf(Tone.ACT, Tone.ERR, Tone.RUN, Tone.WAIT, Tone.DONE), TaskTier.values().map { it.tone })
    }

    @Test fun tierSpecKeepsConcreteLabelSolidForActionAndRelabelsReleaseFailures() {
        val gate = tierSpec(waitingSpec("待门禁确认"), f("已分派", "待门禁确认"))
        assertEquals("待门禁确认", gate.label)
        assertEquals(Tone.ACT, gate.tone)
        assertTrue(gate.solid)
        val running = tierSpec(StatusSpec("执行中", Tone.ACCENT, pulse = true), f("执行中", "执行中"))
        assertEquals(Tone.RUN, running.tone)
        assertTrue(running.pulse)
        assertFalse(running.solid)
        val queued = tierSpec(waitingSpec("排队中"), f("已分派", "排队中"))
        assertEquals(Tone.WAIT, queued.tone)
        assertFalse(queued.pulse)
        assertEquals("发布失败", tierSpec(StatusSpec("已通过", Tone.OK), f("已通过", release = "failed")).label)
        assertEquals("编译失败", tierSpec(StatusSpec("已通过", Tone.OK), f("已通过", tone = "err", text = "编译失败")).label)
        assertEquals("已通过", tierSpec(StatusSpec("已通过", Tone.OK), f("已通过")).label)
        assertEquals(Tone.DONE, tierSpec(StatusSpec("已通过", Tone.OK), f("已通过")).tone)
    }

    @Test fun workQueueLiveCoversActiveStatusesAndUnfinishedReleases() {
        for (s in listOf("待拆解", "已分派", "执行中", "待验收")) assertTrue(s, isWorkQueueLive(f(s)))
        assertTrue(isWorkQueueLive(f("已通过", release = "failed")))
        assertTrue(isWorkQueueLive(f("已通过", release = "partial")))
        assertTrue(isWorkQueueLive(f("已通过", release = "running")))
        assertFalse(isWorkQueueLive(f("已通过", release = "succeeded")))
        assertFalse(isWorkQueueLive(f("已通过")))
        assertFalse(isWorkQueueLive(f("已打回")))
        assertFalse(isWorkQueueLive(f("已终止")))
    }
}

class ActionCountsTest {
    private fun f(status: String, waiting: String? = null, tone: String? = null, release: String? = null, managed: Boolean = false) =
        TaskFacts(status, waiting, tone, null, release, managed)

    @Test fun countsOnlyLiveQueueTasksPerCategory() {
        val tasks = listOf(
            f("已分派", "待门禁确认"),
            f("执行中", "待门禁确认"),
            f("待验收"),
            f("待验收", "待人工确认"),
            f("待验收", "阻塞待裁决"),          // 不算待验收（阻塞待裁决）
            f("已分派", "执行中断"),            // 异常
            f("已通过", release = "failed"),    // 异常（发布失败活单）
            f("已通过", tone = "warn"),         // 非活单，不计
            f("已打回"),                        // 非活单，不计
            f("已终止", "已终止"),              // 非活单，不计
            f("执行中", "执行中"),
            f("已通过"),
            f("已分派", "待门禁确认", managed = true) // 协作内部单不计
        )
        val c = actionCounts(tasks)
        assertEquals(2, c.gate)
        assertEquals(2, c.review)
        assertEquals(2, c.err)
        assertEquals(0, c.sweepPending)
        assertEquals(6, c.total)
    }

    @Test fun sweepExpiringAndNodeCounts() {
        val c = actionCounts(
            tasks = emptyList(),
            sweepItemStates = listOf("pending", "dispatched", "pending", "stale", "auto_dispatched"),
            suggestionStates = listOf("pending", "dispatched"),
            quotaHintKinds = listOf("expiring_batch", "low_balance", "expiring_batch"),
            nodeOnline = listOf(true, false)
        )
        assertEquals(3, c.sweepPending)
        assertEquals(2, c.expiring)
        assertEquals(1, c.nodesOffline)
        assertEquals(0, c.gate + c.review + c.err)
        assertEquals(6, c.total)
    }

    @Test fun emptyInputsYieldZeroTotal() {
        assertEquals(0, actionCounts(emptyList()).total)
        assertEquals(0, actionCounts(listOf(f("已通过"), f("待拆解"), f("执行中", "排队中")), nodeOnline = listOf(true)).total)
    }

    @Test fun filtersAgreeWithCounts() {
        assertTrue(matchesActionFilter(f("已分派", "待门禁确认"), "门禁"))
        assertFalse(matchesActionFilter(f("已通过", "待门禁确认"), "门禁"))
        assertTrue(matchesActionFilter(f("已通过", release = "partial"), "异常"))
        assertFalse(matchesActionFilter(f("已打回"), "异常"))
        assertTrue(matchesActionFilter(f("待验收"), "需处理"))
        assertFalse(matchesActionFilter(f("待验收", "阻塞待裁决"), "待验收"))
        assertTrue(matchesActionFilter(f("已打回"), "全部"))
    }

    @Test fun healthScoreTonesAndSeverityTopThree() {
        assertEquals(listOf(Tone.OK, Tone.OK, Tone.WARN, Tone.WARN, Tone.ERR, Tone.NEU),
            listOf(100, 85, 84, 60, 59, null).map(::healthScoreTone))
        val proposals = listOf("medium" to "a", "low" to "b", "high" to "c", "medium" to "d", "high" to "e")
        val (top, rest) = topBySeverity(proposals) { it.first }
        assertEquals(listOf("c", "e", "a"), top.map { it.second })
        assertEquals(2, rest)
        assertEquals(0, topBySeverity(proposals.take(2)) { it.first }.second)
    }
}
