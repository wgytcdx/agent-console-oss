package local.agentconsole

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class JarvisAndroidTest {
    private val gson = Gson()

    private fun readContractFixture(name: String): String {
        val candidates = listOf(
            File("src/main/assets/contracts/jarvis-v1/fixtures/$name"),
            File("app/src/main/assets/contracts/jarvis-v1/fixtures/$name")
        )
        val file = candidates.firstOrNull { it.exists() }
            ?: error("Fixture not found: $name (cwd=${File(".").absolutePath})")
        return file.readText(Charsets.UTF_8)
    }

    @Test fun decodesFrozenJarvisLifecycleAndOrchestrationFixtures() {
        val listType = object : TypeToken<List<Map<String, Any?>>>() {}.type
        val rawTasks: List<Map<String, Any?>> = gson.fromJson(readContractFixture("task-lifecycle.json"), listType)
        val tasks = rawTasks.map(JarvisParser::parseTaskFromMap)
        assertEquals(7, tasks.size)
        assertEquals(
            setOf(
                JarvisTaskStatus.CREATED,
                JarvisTaskStatus.ROUTED,
                JarvisTaskStatus.RUNNING,
                JarvisTaskStatus.AWAITING_CONFIRMATION,
                JarvisTaskStatus.COMPLETED,
                JarvisTaskStatus.FAILED,
                JarvisTaskStatus.CANCELLED
            ),
            tasks.map { it.status }.toSet()
        )
        val awaiting = tasks.first { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }
        assertEquals("L3", awaiting.pendingConfirmation?.riskLevel)
        assertTrue(awaiting.pendingConfirmation?.failClosed == true)

        val rawViews: List<Map<String, Any?>> = gson.fromJson(readContractFixture("orchestration-views.json"), listType)
        val views = rawViews.map(JarvisParser::parseOrchestrationViewFromMap)
        assertEquals(2, views.size)
        assertFalse(views[0].fallbackState.degraded)
        assertTrue(views[1].fallbackState.degraded)
        assertEquals(listOf("retry_failed", "switch_fallback", "continue_partial"), views[1].fallbackState.availableActions)

        val rawFrames: List<Map<String, Any?>> = gson.fromJson(readContractFixture("ws-events.json"), listType)
        val frames = rawFrames.map(JarvisParser::parseEventFrameFromMap)
        assertEquals(5, frames.size)
        assertTrue(frames.any { it.eventType == "resync_required" })
    }

    @Test fun mediaGuardClampsDimensionsValidatesSizeAndHashesDeterministically() {
        assertEquals(2048 to 1536, JarvisMediaGuard.computeResizeDimensions(4096, 3072))
        assertEquals(1080 to 1920, JarvisMediaGuard.computeResizeDimensions(1080, 1920))
        assertTrue(JarvisMediaGuard.validateSize(1024L))
        assertFalse(JarvisMediaGuard.validateSize(0L))
        assertFalse(JarvisMediaGuard.validateSize(JarvisMediaGuard.MAX_SINGLE_FILE_BYTES + 1L))
        assertEquals(
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
            JarvisMediaGuard.computeSha256Hex("hello".toByteArray())
        )
    }

    @Test fun clientRequestOmitsOriginAndIncludesJarvisContractHeader() {
        val client = JarvisClient(Connection("http://127.0.0.1:42861", "a".repeat(40), "https://relay.example.org"))
        assertEquals(listOf("http://127.0.0.1:42861", "https://relay.example.org"), client.resolveEndpoints())
        val req = client.buildRequest("GET", "/jarvis/v1/state")
        assertNull(req.header("Origin"))
        assertNull(req.header("origin"))
        assertEquals(JARVIS_CONTRACT_VERSION, req.header(JARVIS_CONTRACT_HEADER))
        assertEquals("Bearer ${"a".repeat(40)}", req.header("Authorization"))
        val relayReq = client.buildRequest("GET", "/jarvis/v1/state", overrideBaseUrl = "https://relay.example.org")
        assertNull(relayReq.header("Origin"))
        assertEquals("https://relay.example.org/jarvis/v1/state", relayReq.url.toString())
    }

    @Test fun alertDetectorEmitsUrgentConfirmationAndCompletionWithoutInitialSpam() {
        val listType = object : TypeToken<List<Map<String, Any?>>>() {}.type
        val rawTasks: List<Map<String, Any?>> = gson.fromJson(readContractFixture("task-lifecycle.json"), listType)
        val tasks = rawTasks.map(JarvisParser::parseTaskFromMap)
        val running = tasks.first { it.status == JarvisTaskStatus.RUNNING }

        // Initial baseline emits 0 alerts
        val (baseline, firstAlerts) = JarvisAlertDetector.detectTransitions(null, listOf(running))
        assertTrue(firstAlerts.isEmpty())

        // Transition to awaiting_confirmation triggers urgent alert
        val awaiting = running.copy(
            status = JarvisTaskStatus.AWAITING_CONFIRMATION,
            pendingConfirmation = tasks.first { it.status == JarvisTaskStatus.AWAITING_CONFIRMATION }.pendingConfirmation
        )
        val (afterWait, waitAlerts) = JarvisAlertDetector.detectTransitions(baseline, listOf(awaiting))
        assertEquals(1, waitAlerts.size)
        assertTrue(waitAlerts[0].urgent)
        assertTrue(waitAlerts[0].title.contains("L3"))

        // Transition to completed triggers completion alert
        val done = awaiting.copy(status = JarvisTaskStatus.COMPLETED, summaryMarkdown = "任务已安全完成")
        val (_, doneAlerts) = JarvisAlertDetector.detectTransitions(afterWait, listOf(done))
        assertEquals(1, doneAlerts.size)
        assertFalse(doneAlerts[0].urgent)
    }

    @Test fun streamReducerReconstructsO1DeltasResetsAndParticipants() {
        val f1 = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 1,
                "epoch" to "ep-1",
                "event_type" to "task.progress",
                "task_id" to "jt-stream-1",
                "payload" to mapOf(
                    "streaming" to true,
                    "delta" to "你好，",
                    "offset" to 0,
                    "is_reset" to false,
                    "step_text" to "极速通道回复中…"
                )
            )
        )
        val f2 = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 1,
                "epoch" to "ep-1",
                "event_type" to "task.progress",
                "task_id" to "jt-stream-1",
                "payload" to mapOf(
                    "streaming" to true,
                    "delta" to "Jarvis！",
                    "offset" to 3,
                    "is_reset" to false,
                    "step_text" to "极速通道回复中…"
                )
            )
        )
        val f3 = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 1,
                "epoch" to "ep-1",
                "event_type" to "task.progress",
                "task_id" to "jt-stream-1",
                "payload" to mapOf(
                    "streaming" to true,
                    "delta" to "方案 A 结论",
                    "offset" to 0,
                    "is_reset" to false,
                    "participant_id" to "p-a",
                    "participant_role" to "盲评 A",
                    "participant_executor" to "codex"
                )
            )
        )

        var map = emptyMap<String, JarvisStreamState>()
        map = JarvisStreamReducer.applyFrame(map, f1)
        map = JarvisStreamReducer.applyFrame(map, f2)
        map = JarvisStreamReducer.applyFrame(map, f3)

        val state = map["jt-stream-1"]
        assertNotNull(state)
        assertEquals("你好，Jarvis！", state?.partialReply)
        assertEquals("方案 A 结论", state?.participants?.get("p-a")?.text)
        assertEquals("codex", state?.participants?.get("p-a")?.executor)
    }

    @Test fun terminalGuardDropsLateStreamingFramesAfterCancelOrComplete() {
        val client = JarvisClient(Connection("http://127.0.0.1:42861", "b".repeat(40)))
        val received = mutableListOf<JarvisEventFrame>()

        val streamFrame1 = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 10,
                "epoch" to "ep-cancel",
                "event_type" to "task.progress",
                "task_id" to "jt-cancel-race",
                "payload" to mapOf(
                    "streaming" to true,
                    "delta" to "前半段内容",
                    "offset" to 0,
                    "is_reset" to true,
                    "step_text" to "正在回复…"
                )
            )
        )
        client.handleIncomingFrame(streamFrame1) { received += it }
        assertEquals("前半段内容", client.streamingState.value["jt-cancel-race"]?.partialReply)
        assertTrue(received.isEmpty())

        val cancelledFrame = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 11,
                "epoch" to "ep-cancel",
                "event_type" to "task.cancelled",
                "task_id" to "jt-cancel-race",
                "payload" to mapOf("status" to "cancelled")
            )
        )
        client.handleIncomingFrame(cancelledFrame) { received += it }
        assertNull(client.streamingState.value["jt-cancel-race"])
        assertTrue(client.isTaskTerminal("jt-cancel-race"))
        assertEquals(1, received.size)

        // Late 32ms throttled trailing frame arriving after task.cancelled MUST be ignored!
        val lateTrailingFrame = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 11,
                "epoch" to "ep-cancel",
                "event_type" to "task.progress",
                "task_id" to "jt-cancel-race",
                "payload" to mapOf(
                    "streaming" to true,
                    "delta" to "迟到的节流尾帧",
                    "offset" to 5,
                    "is_reset" to false,
                    "step_text" to "正在回复…"
                )
            )
        )
        client.handleIncomingFrame(lateTrailingFrame) { received += it }
        assertNull(
            "Late streaming:true frame after cancel must never resurrect streamingState",
            client.streamingState.value["jt-cancel-race"]
        )

        // Pure reducer also enforces terminalTaskIds guard directly
        val directReduced = JarvisStreamReducer.applyFrame(
            current = emptyMap(),
            frame = lateTrailingFrame,
            terminalTaskIds = setOf("jt-cancel-race")
        )
        assertTrue(directReduced.isEmpty())

        // Retried failed task becoming active again resumes streaming cleanly
        val failedFrame = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 12,
                "epoch" to "ep-cancel",
                "event_type" to "task.failed",
                "task_id" to "jt-retry-1",
                "payload" to mapOf("status" to "failed")
            )
        )
        client.handleIncomingFrame(failedFrame) { received += it }
        assertTrue(client.isTaskTerminal("jt-retry-1"))

        val retryRunning = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 13,
                "epoch" to "ep-cancel",
                "event_type" to "task.running",
                "task_id" to "jt-retry-1",
                "payload" to mapOf("status" to "running")
            )
        )
        client.handleIncomingFrame(retryRunning) { received += it }
        assertFalse(client.isTaskTerminal("jt-retry-1"))

        val retryStream = JarvisParser.parseEventFrameFromMap(
            mapOf(
                "seq" to 13,
                "epoch" to "ep-cancel",
                "event_type" to "task.progress",
                "task_id" to "jt-retry-1",
                "payload" to mapOf("streaming" to true, "delta" to "重试回复", "offset" to 0, "is_reset" to true)
            )
        )
        client.handleIncomingFrame(retryStream) { received += it }
        assertEquals("重试回复", client.streamingState.value["jt-retry-1"]?.partialReply)
    }

    @Test fun parsesCompactConversationsAndLazyConversationTurns() {
        val compactPayload = mapOf(
            "contract_version" to "1.0",
            "epoch" to "ep-pulse-1",
            "seq" to 128,
            "total_conversations" to 3,
            "counts" to mapOf(
                "total" to 14,
                "active" to 1,
                "awaiting_confirmation" to 1
            ),
            "quotas" to mapOf(
                "tightest_remaining_pct" to 64.5
            ),
            "hub_conversation_links" to mapOf(
                "conv-a" to "hub-task-101"
            ),
            "conversations" to listOf(
                mapOf(
                    "conversation_id" to "conv-older",
                    "title" to "整理下载目录",
                    "turn_count" to 2,
                    "latest_seq" to 90,
                    "latest_task_id" to "jt-90",
                    "status" to "awaiting_confirmation",
                    "source_surface" to "mac",
                    "executor_id" to "dsh",
                    "has_svg" to false,
                    "has_artifact" to false,
                    "updated_at" to "2026-12-09T10:00:00Z"
                ),
                mapOf(
                    "conversation_id" to "conv-a",
                    "title" to "画一张 Pulse 架构 SVG 示意图",
                    "turn_count" to 4,
                    "latest_seq" to 128,
                    "latest_task_id" to "jt-128",
                    "status" to "running",
                    "source_surface" to "android",
                    "executor_id" to "gemini",
                    "has_svg" to true,
                    "has_artifact" to true,
                    "updated_at" to "2026-12-09T14:20:00Z"
                )
            )
        )

        val parsed = JarvisParser.parseConversationsFromMap(compactPayload)
        assertEquals("ep-pulse-1", parsed.epoch)
        assertEquals(128, parsed.seq)
        assertEquals(3, parsed.totalConversations)
        assertEquals(1, parsed.activeCount)
        assertEquals(1, parsed.awaitingConfirmationCount)
        assertEquals(64.5, parsed.tightestQuotaPct ?: -1.0, 0.001)
        assertEquals(2, parsed.conversations.size)
        // Sorted descending by latest_seq
        assertEquals("conv-a", parsed.conversations[0].conversationId)
        assertEquals("hub-task-101", parsed.conversations[0].hubTaskId)
        assertTrue(parsed.conversations[0].hasActive)
        assertTrue(parsed.conversations[0].hasSvg)
        assertTrue(parsed.conversations[0].hasArtifact)
        assertEquals("conv-older", parsed.conversations[1].conversationId)
        assertTrue(parsed.conversations[1].needsConfirmation)

        // Fallback parsing when server omits counts/quotas
        val minimalPayload = mapOf(
            "epoch" to "ep-legacy",
            "seq" to 42,
            "conversations" to listOf(
                mapOf(
                    "conversation_id" to "conv-legacy",
                    "title" to "简单问答",
                    "turn_count" to 1,
                    "latest_seq" to 42,
                    "status" to "awaiting_confirmation"
                )
            )
        )
        val minimal = JarvisParser.parseConversationsFromMap(minimalPayload)
        assertEquals(0, minimal.activeCount)
        assertEquals(1, minimal.awaitingConfirmationCount)
        assertNull(minimal.tightestQuotaPct)

        // Lazy single-conversation turns parsing + state merge
        val turnsPayload = mapOf(
            "conversation_id" to "conv-a",
            "turns" to listOf(
                mapOf(
                    "task_id" to "jt-128",
                    "seq" to 128,
                    "status" to "completed",
                    "original_prompt" to "第二轮补充 SVG",
                    "external_conversation_id" to "conv-a",
                    "final_result" to mapOf("summary_markdown" to "<svg></svg>")
                ),
                mapOf(
                    "task_id" to "jt-120",
                    "seq" to 120,
                    "status" to "completed",
                    "original_prompt" to "画一张 Pulse 架构 SVG 示意图",
                    "external_conversation_id" to "conv-a",
                    "final_result" to mapOf("summary_markdown" to "好的")
                )
            )
        )
        val turns = JarvisParser.parseConversationTurnsFromMap(turnsPayload)
        assertEquals(listOf("jt-120", "jt-128"), turns.map { it.taskId })

        val bootState = JarvisStateSnapshot.fromCompact(parsed)
        assertTrue(bootState.tasks.isEmpty())
        assertEquals(1, bootState.activeCount)
        assertEquals(1, bootState.awaitingConfirmationCount)

        val hydrated = bootState.mergeConversationTurns("conv-a", turns, fetchedSeq = 128)
        assertEquals(2, hydrated.tasks.size)
        assertEquals(128, hydrated.loadedConversationSeqs["conv-a"])
        // conv-a completed -> activeCount drops to 0, while unloaded conv-older still keeps awaitingConfirmationCount == 1!
        assertEquals(0, hydrated.activeCount)
        assertEquals(1, hydrated.awaitingConfirmationCount)

        // Endpoint request builder checks for compact endpoints
        val client = JarvisClient(Connection("http://127.0.0.1:42861", "c".repeat(40)))
        val listReq = client.buildRequest("GET", "/jarvis/v1/conversations?limit=30")
        assertNull(listReq.header("Origin"))
        assertEquals(JARVIS_CONTRACT_VERSION, listReq.header(JARVIS_CONTRACT_HEADER))
        assertEquals("http://127.0.0.1:42861/jarvis/v1/conversations?limit=30", listReq.url.toString())
    }

    @Test fun streamFlowForIsolatesPerTaskEmissionsForZeroRecomposition() = runBlocking {
        val client = JarvisClient(Connection("http://127.0.0.1:42861", "d".repeat(40)))
        val alphaEvents = mutableListOf<JarvisStreamState?>()
        val betaEvents = mutableListOf<JarvisStreamState?>()

        val jobAlpha = launch(Dispatchers.Unconfined) {
            client.streamFlowFor("jt-alpha").collect { alphaEvents += it }
        }
        val jobBeta = launch(Dispatchers.Unconfined) {
            client.streamFlowFor("jt-beta").collect { betaEvents += it }
        }

        // Initial null emission once each
        assertEquals(1, alphaEvents.size)
        assertNull(alphaEvents.last())
        assertEquals(1, betaEvents.size)
        assertNull(betaEvents.last())

        // Stream 3 high-frequency frames ONLY for jt-alpha
        for (idx in 0 until 3) {
            val delta = "chunk$idx "
            client.handleIncomingFrame(
                JarvisParser.parseEventFrameFromMap(
                    mapOf(
                        "seq" to 1,
                        "epoch" to "ep-iso",
                        "event_type" to "task.progress",
                        "task_id" to "jt-alpha",
                        "payload" to mapOf(
                            "streaming" to true,
                            "delta" to delta,
                            "offset" to idx * delta.length,
                            "is_reset" to false,
                            "step_text" to "实时生成中…"
                        )
                    )
                )
            ) {}
        }

        // jt-alpha received all 3 updates; jt-beta received ZERO extra emissions!
        assertEquals(4, alphaEvents.size)
        assertEquals("chunk0 chunk1 chunk2 ", alphaEvents.last()?.partialReply)
        assertEquals(
            "Streaming on jt-alpha must emit 0 updates to jt-beta's isolated flow",
            1,
            betaEvents.size
        )

        // Now stream 1 frame for jt-beta -> jt-alpha must NOT emit!
        val alphaCountBeforeBeta = alphaEvents.size
        client.handleIncomingFrame(
            JarvisParser.parseEventFrameFromMap(
                mapOf(
                    "seq" to 2,
                    "epoch" to "ep-iso",
                    "event_type" to "task.progress",
                    "task_id" to "jt-beta",
                    "payload" to mapOf(
                        "streaming" to true,
                        "delta" to "beta-only",
                        "offset" to 0,
                        "is_reset" to true,
                        "step_text" to "Beta 推理中…"
                    )
                )
            )
        ) {}
        assertEquals(alphaCountBeforeBeta, alphaEvents.size)
        assertEquals(2, betaEvents.size)
        assertEquals("beta-only", betaEvents.last()?.partialReply)

        // Duplicate identical state for jt-beta suppressed by distinctUntilChanged()
        client.handleIncomingFrame(
            JarvisParser.parseEventFrameFromMap(
                mapOf(
                    "seq" to 2,
                    "epoch" to "ep-iso",
                    "event_type" to "task.progress",
                    "task_id" to "jt-beta",
                    "payload" to mapOf(
                        "streaming" to true,
                        "delta" to "",
                        "step_text" to "Beta 推理中…"
                    )
                )
            )
        ) {}
        assertEquals(2, betaEvents.size)

        // Terminal completion on jt-alpha clears ONLY jt-alpha to null; jt-beta stays untouched
        client.handleIncomingFrame(
            JarvisParser.parseEventFrameFromMap(
                mapOf(
                    "seq" to 3,
                    "epoch" to "ep-iso",
                    "event_type" to "task.completed",
                    "task_id" to "jt-alpha",
                    "payload" to mapOf("status" to "completed")
                )
            )
        ) {}
        assertNull(alphaEvents.last())
        assertEquals(2, betaEvents.size)
        assertEquals("beta-only", betaEvents.last()?.partialReply)

        jobAlpha.cancel()
        jobBeta.cancel()
    }
}
