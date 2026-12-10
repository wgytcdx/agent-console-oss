package local.agentconsole

import org.junit.Assert.*
import org.junit.Test

class FeatureTest {
    @Test fun interruptedTasksShowAsRedInterruptionNotDispatched() {
        val spec = taskSpec("已分派", null, "gemini", false, null, interrupted = true)
        assertEquals("执行中断", spec.label)
        assertEquals(Tone.ERR, spec.tone)
        assertEquals("已分派", taskSpec("已分派", null, "gemini", false, null).label)
        assertEquals(Tone.INFO, eventTone("已投递"))
        assertEquals(Tone.ERR, eventTone("投递失败"))
        assertEquals("管理员", agentLabel("admin"))
        assertEquals("排队中", waitingSpec("排队中").label)
        assertTrue(waitingSpec("排队中").pulse)
        assertEquals("阻塞待裁决", waitingSpec("阻塞待裁决").label)
        assertTrue(waitingSpec("阻塞待裁决").solid)
        assertEquals("未启动", formatDurationSeconds(null))
        assertEquals("45s", formatDurationSeconds(45))
        assertEquals("2m 5s", formatDurationSeconds(125))
    }

    @Test fun parsesMarkdownBlocksUsedByAgentReplies() {
        val blocks = parseMarkdown("""
            # 结论
            第一段 **加粗** 与 `code`
            继续同一段

            - 一级
              - 二级
            1. 有序
            > 引用
            ```kotlin
            val x = 1
            ```
            | 列A | 列B |
            | --- | --- |
            | 1 | 2 |
            ---
        """.trimIndent())
        assertEquals(MdBlock.Heading(1, "结论"), blocks[0])
        assertEquals(MdBlock.Paragraph("第一段 **加粗** 与 `code` 继续同一段"), blocks[1])
        assertEquals(MdBlock.ListItem(0, "•", "一级"), blocks[2])
        assertEquals(MdBlock.ListItem(1, "•", "二级"), blocks[3])
        assertEquals(MdBlock.ListItem(0, "1.", "有序"), blocks[4])
        assertEquals(MdBlock.Quote("引用"), blocks[5])
        assertEquals(MdBlock.Code("val x = 1"), blocks[6])
        assertEquals(MdBlock.Table(listOf(listOf("列A", "列B"), listOf("1", "2"))), blocks[7])
        assertEquals(MdBlock.Rule, blocks[8])

        val pipeTable = parseMarkdown("""
            | 检查项 | 依据 |
            |---|---|
            | 正则管道 | `foo | bar` 与 \| 转义 |
        """.trimIndent())
        assertEquals(MdBlock.Table(listOf(listOf("检查项", "依据"), listOf("正则管道", "`foo | bar` 与 | 转义"))), pipeTable[0])

        val nested = inlineMarkdown("因此**无法实际运行 `src/**/*.test.ts` 检查**",
            androidx.compose.ui.text.SpanStyle(), androidx.compose.ui.text.SpanStyle())
        assertFalse("粗体内嵌反引号不应原样残留", nested.text.contains("`"))
        assertTrue(nested.text.contains("src/**/*.test.ts"))
    }

    @Test fun summarizesBloatedRouteEventsAndCompressesRepeatedLogs() {
        val bloated = """{"code":null,"rules":[{"priority":1,"provider":"codearts","model":"deepseek-v4.1-flash-1017","account_id":"85e6","rule":"VERIFIED_ALLOWLIST_AND_QUOTA"},{"priority":5,"provider":"codearts","model":"deepseek-v4.1-flash-1017","account_id":"85e6","rule":"EARLIEST_ACTIVE_BATCH"},{"priority":4,"provider":"codearts","model":"glm-5.3","account_id":"85e6","rule":"ROLE_BASELINE"}]}"""
        val summary = summarizeTimelineDetail("推荐路线", bloated)
        assertTrue(summary.contains("codearts/deepseek-v4.1-flash-1017"))
        assertTrue(summary.contains("临期批次优先"))
        assertFalse(summary.startsWith("{"))

        val log = "10:00:01 正在轮询状态\n10:00:02 正在轮询状态\n10:00:03 正在轮询状态\n10:00:04 完成"
        val compressed = compressExecutionLog(log)
        assertTrue(compressed.contains("连续相同输出折叠 2 行"))
        assertTrue("最新日志应排在第一行", compressed.lines().first().startsWith("10:00:04 完成"))

        val prog = "# 任务进度\n\n- 第一步已完成\n- 第二步已完成"
        val revProg = reverseProgressMarkdown(prog)
        assertTrue(revProg.indexOf("第二步已完成") < revProg.indexOf("第一步已完成"))

        assertEquals("2026-11-24 22:57:25.894", formatEast8Millis("2026-11-24T14:57:25.894Z"))
        val isoLog = "2026-11-24T14:57:24.100Z 转发第 1 次\n2026-11-24T14:57:25.894Z Codex 未完成（Relay HTTP 413）"
        val east8Compressed = compressExecutionLog(isoLog)
        assertTrue("UTC ISO 日志时间必须转为东八区毫秒格式", east8Compressed.lines().first().startsWith("2026-11-24 22:57:25.894 Codex 未完成"))
    }

    @Test fun normalizesReviewAndArbiterJsonIntoStructuredMarkdown() {
        val reviewJson = """
            {
              "blockers": [
                "P1 权限边界：`GET /api/projects` 允许只读访问。"
              ],
              "suggestions": [
                "补充匿名与只读权限回归测试。"
              ]
            }
        """.trimIndent()
        val reviewBlocks = parseMarkdown(reviewJson)
        assertEquals(MdBlock.Heading(2, "只读审查结论报告"), reviewBlocks[0])
        assertTrue(reviewBlocks.any { it is MdBlock.ListItem && it.text.contains("GET /api/projects") })
        assertFalse("不应将原始 JSON 大括号直接当普通段落渲染", reviewBlocks.any { it is MdBlock.Paragraph && it.text.startsWith("{") })

        val arbiterJson = """{"decision":"approve","confidence":"high","headline":"阻断项属沙箱限制可放行","reason":"主方案核心改动与测试均通过","action_note":"同意第三方结论放行"}"""
        val arbBlocks = parseMarkdown(arbiterJson)
        assertEquals(MdBlock.Heading(2, "第三方辅助判定报告"), arbBlocks[0])
        assertTrue(arbBlocks.any { it is MdBlock.Paragraph && it.text.contains("主方案核心改动与测试均通过") })
    }

    @Test fun quotaFiltersByCategoryLevelAndModelInValueOrder() {
        fun row(p: String, group: String, rank: Int, level: String, models: List<String>) =
            ProviderQuota(p, p, null, null, QuotaStatus.VERIFIED, null, emptyList(), emptyList(), null, group, rank, null, level, models)
        val rows = listOf(row("raccoon", "free", 2, "ample", listOf("glm-5.3")), row("codex", "paid", 2, "tight", listOf("gpt-6.2-sol")),
            row("workbuddy", "free", 0, "ample", listOf("glm-5.3")), row("codex-pool", "paid", 1, "ample", listOf("gpt-6.2-sol")),
            row("deepseek", "cash", 0, "unknown", emptyList()))
        assertEquals(listOf("codex-pool", "codex", "workbuddy", "raccoon", "deepseek"), filterQuota(rows, "all", "all", null).map { it.provider })
        assertEquals(listOf("workbuddy", "raccoon"), filterQuota(rows, "free", "all", null).map { it.provider })
        assertEquals(listOf("codex"), filterQuota(rows, "all", "tight", null).map { it.provider })
        assertEquals(listOf("codex-pool", "codex"), filterQuota(rows, "all", "all", "gpt-6.2-sol").map { it.provider })

        val urgentRows = listOf(
            row("workbuddy", "free", 0, "ample", emptyList()),
            ProviderQuota("codearts", "codearts", null, null, QuotaStatus.VERIFIED, null, emptyList(), emptyList(),
                null, "trial", 0, null, "ample", emptyList(), expiryState = "expiring", expiryAt = java.time.Instant.parse("2026-11-24T16:00:00Z")),
            ProviderQuota("zcode", "zcode", null, null, QuotaStatus.UNKNOWN, null, emptyList(), emptyList(),
                null, "unknown", 9, null, "unknown", emptyList(), expiryState = "expired", expiryAt = java.time.Instant.parse("2026-11-24T01:00:00Z")),
            row("codex", "paid", 2, "ample", emptyList())
        )
        assertEquals(listOf("codex", "zcode", "codearts", "workbuddy"), filterQuota(urgentRows, "all", "all", null).map { it.provider })
    }

    @Test fun parsesOtaUpdateMetadataAndControlsSessionPopup() {
        val raw = mapOf(
            "version_code" to 12,
            "version_name" to "0.6.1",
            "size_bytes" to 12582912L,
            "sha256" to "a".repeat(64),
            "published_at" to "2026-11-24T15:30:00.000Z",
            "notes" to "新增尾网在线更新能力"
        )
        val info = parseAppUpdate(raw)!!
        assertEquals(12L, info.versionCode)
        assertEquals("0.6.1", info.versionName)
        assertEquals("12.0 MB", formatFileSizeMb(info.sizeBytes))
        // Remote > local -> pops up
        assertTrue(shouldPromptUpdate(localVersionCode = 11L, remote = info, dismissed = null, sessionSeq = 1))
        // Dismissed in session 1 -> suppressed for rest of session 1
        assertFalse(shouldPromptUpdate(localVersionCode = 11L, remote = info, dismissed = 1 to 12L, sessionSeq = 1))
        // Re-opened app in session 2 -> pops up again until upgraded
        assertTrue(shouldPromptUpdate(localVersionCode = 11L, remote = info, dismissed = 1 to 12L, sessionSeq = 2))
        // Already upgraded to 12 -> does not pop up
        assertFalse(shouldPromptUpdate(localVersionCode = 12L, remote = info, dismissed = null, sessionSeq = 2))
    }

    @Test fun buildsExpiringPresetsByModelKindAndParsesQuarantine() {
        assertTrue(isImageArtifactName("outputs/gen-01.png"))
        assertTrue(isImageArtifactName("outputs/photo.JPG"))
        assertFalse(isImageArtifactName("REPLY.md"))

        // Bailian qwen-mt-image-2.0 -> image translation presets via whale (DSH) single-channel invocation with clean model name
        val imgSrc = ExpiringSource("bailian-qwen-mt-image", "expiring_pack", "百炼 qwen-mt-image-2.0 体验包", "bailian", "100 次")
        assertTrue(imgSrc.isImageModel)
        val imgPresets = buildAndroidExpiringPresets(imgSrc)
        assertEquals("whale", imgPresets.first().assignee)
        assertTrue("默认推荐模板应为单模型独立生成", imgPresets.first().fanoutChannels.isEmpty())
        assertTrue("默认生成的提示词只保留干净模型名，不含体验包或余量赘述", imgPresets.first().description.contains("百炼 qwen-mt-image-2.0") && !imgPresets.first().description.contains("体验包"))
        assertEquals(2, imgPresets.size)

        // Bailian qwen-image-2.1 -> 5 visual generation categories (人物/景观/人文/地理/静物) with multi-variant prompt pools
        val img21Src = ExpiringSource("bailian-qwen-image-21", "expiring_pack", "百炼 qwen-image-2.1 体验包", "bailian", "12 次")
        val img21Presets = buildAndroidExpiringPresets(img21Src)
        assertEquals(5, img21Presets.size)
        assertTrue(img21Presets.all { it.variants.size >= 3 })
        assertTrue(img21Presets.first().description.contains("百炼 qwen-image-2.1") && !img21Presets.first().description.contains("体验包"))

        // CloudBase direct image pool -> selects cloudbase-image directly
        val cbSrc = ExpiringSource("cloudbase-hy-image", "image", "CloudBase 混元生图包", "cloudbase", "99000 张")
        assertEquals("cloudbase-image", buildAndroidExpiringPresets(cbSrc).first().assignee)

        // 7-day (1 week) strict expiring window on ExternalAssetItem
        val now = java.time.Instant.parse("2026-11-25T16:00:00Z")
        val within5d = ExternalAssetItem("qiniu-conatus", "expiring_pack", "七牛云", "qiniu", "tokens", 100.0, 100.0, 0.0,
            java.time.Instant.parse("2026-11-30T00:00:00Z"), null)
        val beyond7d = ExternalAssetItem("bailian-qwen-image-21", "expiring_pack", "百炼 2.1", "bailian", "次", 12.0, 12.0, 0.0,
            java.time.Instant.parse("2027-01-01T00:00:00Z"), null)
        assertTrue(within5d.isActionableExpiring(now))
        assertFalse("超过 7 天的体验包不得判定为临期", beyond7d.isActionableExpiring(now))

        val txtSrc = ExpiringSource("qiniu-conatus", "expiring_pack", "七牛云 Conatus 体验额度", "qiniu", "1亿 tokens/日")
        assertFalse(txtSrc.isImageModel)
        val txtPresets = buildAndroidExpiringPresets(txtSrc, "agent-console")
        assertEquals("whale", txtPresets.first().assignee)
        assertTrue(txtPresets.any { it.chipLabel.contains("代码型") && it.bindProject })
        assertTrue(txtPresets.any { it.chipLabel.contains("文字创作型") && !it.bindProject })
        assertTrue(txtPresets.any { it.chipLabel.contains("评审型") && it.bindProject })

        // Pause / Cancel status & error code mappings
        assertEquals("已暂停", waitingSpec("已暂停").label)
        assertEquals(Tone.WARN, waitingSpec("已暂停").tone)
        assertEquals(Tone.WARN, eventTone("已暂停"))
        assertEquals(Tone.ERR, eventTone("已终止"))
        assertEquals(Tone.INFO, eventTone("会话验证"))
        assertEquals(Tone.OK, eventTone("探活解封"))
        assertTrue(httpFailure(409, "grok_no_image").message!!.contains("Grok"))
        assertTrue(httpFailure(409, "DAILY_RATE_LIMIT_QUARANTINE").message!!.contains("临期"))

        val dash = parseQuotaDashboard(mapOf(
            "rows" to emptyList<Any>(),
            "runs" to emptyList<Any>(),
            "quarantined_today" to listOf(
                mapOf("provider" to "raccoon", "scope_key" to "raccoon/*"),
                mapOf("provider" to "raccoon", "scope_key" to "raccoon/glm-5"),
                mapOf("provider" to "our-free-model", "scope_key" to "our-free-model/*")
            )
        ))
        assertEquals(listOf("raccoon", "our-free-model"), dash.quarantinedToday)
    }

    @Test fun buildsTaskPipelineNodesAcrossAllTaskArchetypes() {
        // 1) Multi-channel Image Arena task with evaluations
        val child1 = mapOf(
            "id" to "c1111111", "status" to "待验收", "assignee" to "cloudbase-image",
            "artifacts" to listOf("out/1.png", "out/2.png"),
            "media_evaluations" to listOf(mapOf("artifact" to "out/1.png", "score" to 92), mapOf("artifact" to "out/2.png", "score" to 88))
        )
        val child2 = mapOf("id" to "c2222222", "status" to "执行中", "assignee" to "alice", "artifacts" to emptyList<String>())
        val arenaTask = mapOf("id" to "p0000000", "status" to "执行中", "task_type" to "image", "assignee" to "whale")
        val arenaNodes = buildTaskPipelineNodesFromMaps(arenaTask, listOf(arenaTask, child1, child2), listOf(child1, child2), archivesCount = 0)
        assertEquals(listOf("多路派发", "多路生图", "视觉评图", "验收归档"), arenaNodes.map { it.title })
        assertEquals(PipeNodeState.DONE, arenaNodes[0].state)
        assertEquals(PipeNodeState.ACTIVE, arenaNodes[1].state)
        assertEquals("1/2 执行中", arenaNodes[1].subtitle)

        // 2) Remote Browser / GPU media task enforces deliverable verification stage
        val aliceTask = mapOf(
            "id" to "a9999999", "status" to "执行中", "task_type" to "image", "assignee" to "alice",
            "spec" to mapOf("target_asset_id" to "alice-flow-browser", "execution_mode" to "alice_browser"),
            "artifacts" to emptyList<String>()
        )
        val aliceNodes = buildTaskPipelineNodesFromMaps(aliceTask, listOf(aliceTask), emptyList())
        assertEquals(listOf("立项分派", "远端浏览器", "产物核验", "视觉评图", "验收归档"), aliceNodes.map { it.title })
        assertEquals(PipeNodeState.ACTIVE, aliceNodes[1].state)
        assertEquals(PipeNodeState.ACTIVE, aliceNodes[2].state)
        assertEquals("等待产物回传", aliceNodes[2].subtitle)

        // 3) Collaboration Dual-Blind + Review task
        val collabTask = mapOf("id" to "m7777777", "status" to "待验收", "assignee" to "whale")
        val collabData = mapOf(
            "blind" to true, "review" to true, "state" to "阻塞待裁决",
            "jobs" to listOf(
                mapOf("id" to "j1", "kind" to "plan-dsh", "status" to "已通过"),
                mapOf("id" to "j2", "kind" to "plan-codex", "status" to "已通过"),
                mapOf("id" to "jm", "kind" to "merge", "status" to "已通过"),
                mapOf("id" to "jr", "kind" to "review", "round" to 1, "status" to "待验收", "verdict" to mapOf("blockers" to listOf("B1"), "suggestions" to emptyList<String>()))
            )
        )
        val collabNodes = buildTaskPipelineNodesFromMaps(collabTask, listOf(collabTask), emptyList(), collaboration = collabData)
        assertEquals(listOf("双盲方案", "方案汇总", "主方案 · DSH", "只读审查 R1", "终审结案"), collabNodes.map { it.title })
        assertEquals(PipeNodeState.DONE, collabNodes[0].state)
        assertEquals(PipeNodeState.ERR, collabNodes[3].state)
    }

    @Test fun recognizesVideoArtifactsAndFormatsVideoTimecodes() {
        assertTrue(isVideoArtifactName("outputs/flow-cloudsea-sunrise.mp4"))
        assertTrue(isVideoArtifactName("outputs/clip.WEBM"))
        assertTrue(isVideoArtifactName("outputs/demo.mov"))
        assertFalse(isVideoArtifactName("outputs/gen-01.png"))
        assertEquals("00:00", formatVideoMillis(0))
        assertEquals("00:08", formatVideoMillis(8450))
        assertEquals("02:05", formatVideoMillis(125_000))
    }

    @Test fun generalRdTaskSuppressesImageScoringAndBuildsGitTreeAndPackages() {
        // 1) General R&D task with QA screenshots must NOT include 视觉评图 stage in pipeline
        val generalTask = mapOf(
            "id" to "5248a6dd",
            "status" to "已通过",
            "task_type" to "general",
            "assignee" to "codex",
            "artifacts" to listOf("REPLY.md", "repo/index.html", "repo/qa-01.png", "outputs/app.apk")
        )
        val generalNodes = buildTaskPipelineNodesFromMaps(generalTask, listOf(generalTask), emptyList())
        assertEquals(listOf("立项分派", "执行 · Codex", "验收结案"), generalNodes.map { it.title })

        // 2) Package artifact classifier distinguishes APK / macOS DMG & PKG / archives vs source files
        val apkSpec = classifyPackageArtifactName("outputs/photo-helper-v0.8.8.apk")
        assertEquals(true, apkSpec?.installableAndroid)
        assertEquals("apk", apkSpec?.kind)
        assertEquals("mac", classifyPackageArtifactName("dist/AgentConsole.dmg")?.kind)
        assertEquals("mac", classifyPackageArtifactName("dist/Installer.pkg")?.kind)
        assertEquals("archive", classifyPackageArtifactName("dist/bundle.tar.gz")?.kind)
        assertEquals(null, classifyPackageArtifactName("repo/package.json"))

        // 3) Compact Git tree folds single-child folder chains and applies <=20 vs >20 defaultExpanded threshold
        val smallEntries = listOf(
            ArtifactTreeEntry("repo/src/main/app.js", "repo/src/main/app.js", "modified", additions = 12, deletions = 3),
            ArtifactTreeEntry("repo/src/main/old.js", "repo/src/main/old.js", "deleted"),
            ArtifactTreeEntry("REPLY.md", "REPLY.md", "added")
        )
        val tree = buildCompactArtifactTree(smallEntries)
        assertEquals(1, tree.dirs.size)
        assertEquals("repo/src/main", tree.dirs[0].displayName)
        assertEquals(1, tree.dirs[0].counts.modified)
        assertEquals(1, tree.dirs[0].counts.deleted)
        assertEquals(true, parseArtifactManifest(null, smallEntries.map { it.path }).defaultExpanded)

        val largePaths = (1..25).map { "repo/src/file_$it.js" }
        assertEquals(false, parseArtifactManifest(null, largePaths).defaultExpanded)

        // 4) Post-approve auto-merge / build / push stage in TaskPipelineStrip & event tones
        assertEquals(Tone.OK, eventTone("已落仓"))
        assertEquals(Tone.OK, eventTone("自动发布完成"))
        assertEquals(Tone.ERR, eventTone("自动编译失败"))
        val releasingTask = generalTask + mapOf(
            "spec" to mapOf("release" to mapOf("state" to "running", "stage" to "build"))
        )
        val relRunningNodes = buildTaskPipelineNodesFromMaps(releasingTask, listOf(releasingTask), emptyList())
        assertEquals(listOf("立项分派", "执行 · Codex", "验收结案", "合入发布"), relRunningNodes.map { it.title })
        assertEquals(PipeNodeState.ACTIVE, relRunningNodes.last().state)
        assertEquals("编译打包中", relRunningNodes.last().subtitle)

        val releasedTask = generalTask + mapOf(
            "spec" to mapOf("release" to mapOf(
                "state" to "succeeded",
                "commit" to "a1b2c3d",
                "packaged_files" to listOf("outputs/app-debug.apk")
            ))
        )
        val relDoneNodes = buildTaskPipelineNodesFromMaps(releasedTask, listOf(releasedTask), emptyList())
        assertEquals(PipeNodeState.DONE, relDoneNodes.last().state)
        assertEquals("已出包 1 项", relDoneNodes.last().subtitle)
    }

    @Test fun v091AntigravityQuotaCompactCardBlockerCodexLogsAndAppPushMilestones() {
        // 1) Antigravity quota board strictly keeps ONLY Gemini 4 Carbon & Claude Opus 5.5 without thinking levels
        val dash = parseQuotaDashboard(mapOf(
            "providers" to listOf(
                mapOf("id" to "antigravity", "models" to listOf("gemini-4-neon-high", "gemini-3-flash", "claude-sonnet-5-5-high"))
            ),
            "rows" to listOf(
                mapOf(
                    "provider" to "antigravity",
                    "name" to "Antigravity",
                    "account" to "fixture-account@gmail.com",
                    "availability" to "verified",
                    "tier_group" to "paid",
                    "tier_rank" to 0,
                    "level" to "ample",
                    "windows" to listOf(
                        mapOf("name" to "Gemini 4 Neon (High)", "remaining_pct" to 100.0),
                        mapOf("name" to "Gemini 4 Carbon (High)", "remaining_pct" to 92.0),
                        mapOf("name" to "Gemini 4 Carbon (Low)", "remaining_pct" to 95.0),
                        mapOf("name" to "Claude Opus 5.5 (Medium)", "remaining_pct" to 45.5),
                        mapOf("name" to "Claude Sonnet 5.5 (High)", "remaining_pct" to 45.5),
                        mapOf("name" to "gemini-2.5-flash", "remaining_pct" to 100.0),
                        mapOf("name" to "7 days", "remaining_pct" to 74.0)
                    )
                )
            ),
            "runs" to emptyList<Any>()
        ))
        val agy = dash.providers.single()
        assertEquals(listOf("Gemini 4 Carbon", "Claude Opus 5.5"), agy.windows.map { it.name })
        assertEquals(92.0, agy.windows[0].remaining!!, 0.01)
        assertEquals(45.5, agy.windows[1].remaining!!, 0.01)
        assertEquals("tight", agy.level)
        assertEquals(listOf("Gemini 4 Carbon", "Claude Opus 5.5"), agy.models)

        // 2) Card interruption blocker summarizes noisy JSON + request_id wall into concise single-line friendly text
        val rawBlocker = """DSH 未完成：dsh: RATE_LIMIT: 429: {"message":"受控运行请求已拒绝","type":"gateway_error"}（Magpie HTTP 429：七牛: rate limit reached for RPM (request_id: chatcmpl-9cdef54e0f084449ad8d81ad8e0213db)）（临期快消目标线路 qnaigc/deepseek/deepseek-v4.1-flash-1017 受限或异常，已按策略停止切换常规备选线路）"""
        assertEquals("七牛触发 429 速率限制 (RPM) · 临期线路已停切备选", summarizeCardBlocker(rawBlocker, "执行中断"))

        // 3) Codex repetitive request log folds consecutive rounds and extracts live status
        val codexLog = listOf(
            "2026-11-30T00:34:52.359Z 开始 codex 9df2e57f-cade-4617-8db0-bfc6cb88fad5",
            "2026-11-30T00:34:52.528Z 正在提交 Codex 模型请求 1/160",
            "2026-11-30T00:34:58.508Z 正在提交 Codex 模型请求 2/160",
            "2026-11-30T00:35:01.968Z 正在提交 Codex 模型请求 3/160"
        ).joinToString("\n")
        val folded = compressExecutionLog(codexLog)
        assertEquals("连续多轮请求应折叠为 2 行（折叠行 + 会话启动行）", 2, folded.lines().size)
        assertTrue(folded.lines().first().contains("第 3/160 轮（前序第 1~2 轮连续请求已自动折叠）"))
        assertTrue(folded.lines().last().contains("🚀 启动 Codex 受控执行会话（#9df2e57f）"))
        val liveStatus = parseCodexLiveStatus(codexLog)!!
        assertEquals("9df2e57f", liveStatus.sessionId)
        assertEquals(3, liveStatus.round)
        assertEquals(160, liveStatus.limit)

        // 4) Android App_Push milestone detector: silent on initial seed, fires on key state transitions
        val t1Init = mapOf("id" to "t1111111", "title" to "开源就绪扫描", "status" to "执行中", "waiting_on" to "执行中", "assignee" to "codex")
        val (seedSnap, seedAlerts) = detectTaskMilestoneTransitionsFromMaps(null, listOf(t1Init))
        assertTrue("首次加载只建基线不弹历史推送", seedAlerts.isEmpty())

        val t1Review = mapOf("id" to "t1111111", "title" to "开源就绪扫描", "status" to "待验收", "waiting_on" to "待验收", "assignee" to "codex")
        val (snap2, reviewAlerts) = detectTaskMilestoneTransitionsFromMaps(seedSnap, listOf(t1Review))
        assertEquals(1, reviewAlerts.size)
        assertTrue(reviewAlerts[0].title.contains("待验收"))

        val t1Interrupted = mapOf(
            "id" to "t1111111",
            "title" to "开源就绪扫描",
            "status" to "已分派",
            "waiting_on" to "执行中断",
            "blocker_detail" to rawBlocker,
            "assignee" to "whale"
        )
        val (_, intAlerts) = detectTaskMilestoneTransitionsFromMaps(snap2, listOf(t1Interrupted))
        assertEquals(1, intAlerts.size)
        assertTrue(intAlerts[0].title.contains("执行中断"))
        assertTrue(intAlerts[0].body.contains("七牛触发 429 速率限制"))
    }

    @Test fun v0102SandboxGateQuestionStatusPipelineAndAppPush() {
        assertEquals(StatusSpec("待门禁确认", Tone.WARN, pulse = true), waitingSpec("待门禁确认"))
        assertEquals(Tone.WARN, eventTone("门禁提问"))
        assertEquals(Tone.OK, eventTone("门禁裁决"))

        val initTask = mapOf("id" to "gq111111", "title" to "检索外部框架最新版本", "status" to "执行中", "waiting_on" to "执行中", "assignee" to "codex")
        val (seed, _) = detectTaskMilestoneTransitionsFromMaps(null, listOf(initTask))
        val gateTask = mapOf(
            "id" to "gq111111",
            "title" to "检索外部框架最新版本",
            "status" to "已分派",
            "waiting_on" to "待门禁确认",
            "blocker_detail" to "是否允许放开外网检索门禁？ — 需要查询 registry.npmjs.org",
            "assignee" to "codex"
        )
        val (_, alerts) = detectTaskMilestoneTransitionsFromMaps(seed, listOf(gateTask))
        assertEquals(1, alerts.size)
        assertTrue(alerts[0].title.contains("待确认放开沙箱门禁"))
        assertTrue(alerts[0].urgent)

        val pipeNodes = buildTaskPipelineNodesFromMaps(gateTask, listOf(gateTask), emptyList())
        assertEquals(PipeNodeState.WARN, pipeNodes[1].state)
        assertEquals("待门禁确认", pipeNodes[1].subtitle)
    }

    @Test fun v0103VisualAuditAndroidPortraitOptimizations() {
        // A-01: Antigravity style tagRadius = 999.dp capsule vs Codex = 4.dp / Claude = 6.dp
        val antiTokens = tokens(AppStyle.ANTIGRAVITY, dark = true, reduce = false)
        val codexTokens = tokens(AppStyle.CODEX, dark = true, reduce = false)
        val claudeTokens = tokens(AppStyle.CLAUDE, dark = true, reduce = false)
        assertEquals(androidx.compose.ui.unit.Dp(999f), antiTokens.tagRadius)
        assertEquals(androidx.compose.ui.unit.Dp(4f), codexTokens.tagRadius)
        assertEquals(androidx.compose.ui.unit.Dp(6f), claudeTokens.tagRadius)

        // A-03: Single-line path abbreviation helper
        assertEquals("~/agent-console", abbreviateDisplayPath("/Users/example/agent-console", isWorktree = false))
        assertEquals(
            "workspaces/aba5c0b5…/repository",
            abbreviateDisplayPath("/Users/example/agent-console/hub/workspaces/aba5c0b5-9e8b-4b60-8411-b7ce3fcd82e7/repository", isWorktree = true)
        )

        // A-04: Standard 3-step pipeline for non-repo / media task stays <= 3 stages for full portrait width fit
        val simpleTask = mapOf("id" to "t3step01", "title" to "常规无仓库文本调研", "status" to "待验收", "waiting_on" to "待人工确认", "assignee" to "whale")
        val nodes3 = buildTaskPipelineNodesFromMaps(simpleTask, listOf(simpleTask), emptyList())
        assertEquals(3, nodes3.size)
    }

    @Test fun v0104VisualAuditPortraitAndThemeRefinements() {
        // A-01: Active root task badge count excludes managed_job & settled statuses
        val activeCnt = countActiveRootTasks(
            listOf(
                false to "执行中",
                false to "待验收",
                false to "已通过",
                true to "执行中",
                false to "已分派",
                false to "已终止"
            )
        )
        assertEquals(3, activeCnt)

        // A-02: Parent card child toggle capsule text shows completion ratio when subtasks have outputs
        assertEquals("▸ 子任务 (3)", childToggleBadgeText(total = 3, doneCount = 0, expanded = false))
        assertEquals("▾ 子任务 2/3", childToggleBadgeText(total = 3, doneCount = 2, expanded = true))

        // A-04: Compact East-8 HH:mm:ss heartbeat formatter & concentric Segmented inner radius
        assertEquals("尚无心跳", compactHeartbeatTime(null))
        assertEquals("心跳 15:23:12", compactHeartbeatTime("2026-11-30T07:23:12.400Z"))
        val antiSm = tokens(AppStyle.ANTIGRAVITY, dark = true, reduce = false).radiusSm
        val codexSm = tokens(AppStyle.CODEX, dark = true, reduce = false).radiusSm
        assertEquals(androidx.compose.ui.unit.Dp(10f), segmentedInnerRadius(antiSm))
        assertEquals(androidx.compose.ui.unit.Dp(4f), segmentedInnerRadius(codexSm))
    }

    @Test fun silentAsyncReleaseStaysQuietWhileRunningAndNotifiesOnCompletionOrRetry() {
        val initial = mapOf("id" to "rel11111", "title" to "监控平台样式回退", "status" to "待验收", "waiting_on" to "待验收", "assignee" to "codex")
        val (s0, _) = detectTaskMilestoneTransitionsFromMaps(null, listOf(initial))

        // Transition to 已通过 while background silent release is running -> silent during execution!
        val runningRel = mapOf(
            "id" to "rel11111",
            "title" to "监控平台样式回退",
            "status" to "已通过",
            "waiting_on" to "已通过",
            "assignee" to "codex",
            "spec" to mapOf("release" to mapOf("state" to "running", "stage" to "test", "updated_at" to "2026-12-02T13:20:00Z"))
        )
        val (s1, runningAlerts) = detectTaskMilestoneTransitionsFromMaps(s0, listOf(runningRel))
        assertTrue("后台静默合入发布执行期间不提前弹打扰通知", runningAlerts.isEmpty())

        // Release completes (succeeded) -> fires completion notification with summary!
        val doneRel = mapOf(
            "id" to "rel11111",
            "title" to "监控平台样式回退",
            "status" to "已通过",
            "waiting_on" to "已通过",
            "assignee" to "codex",
            "spec" to mapOf(
                "release" to mapOf(
                    "state" to "succeeded",
                    "commit" to "5904ee8",
                    "build_summary" to "已打包 dist.zip",
                    "updated_at" to "2026-12-02T13:20:15Z"
                )
            )
        )
        val (s2, doneAlerts) = detectTaskMilestoneTransitionsFromMaps(s1, listOf(doneRel))
        assertEquals(1, doneAlerts.size)
        assertTrue(doneAlerts[0].title.contains("发布完成"))
        assertTrue(doneAlerts[0].body.contains("@5904ee8"))

        // Re-running release directly to succeeded with newer updated_at -> still notifies!
        val rerunRel = mapOf(
            "id" to "rel11111",
            "title" to "监控平台样式回退",
            "status" to "已通过",
            "waiting_on" to "已通过",
            "assignee" to "codex",
            "spec" to mapOf(
                "release" to mapOf(
                    "state" to "partial",
                    "commit" to "5904ee8",
                    "build_summary" to "已打包 dist.zip",
                    "push_detail" to "远端未同步",
                    "updated_at" to "2026-12-02T13:21:00Z"
                )
            )
        )
        val (_, partialAlerts) = detectTaskMilestoneTransitionsFromMaps(s2, listOf(rerunRel))
        assertEquals(1, partialAlerts.size)
        assertTrue(partialAlerts[0].title.contains("本地合入构建完成"))
    }

    @Test fun deadLetterTierAndWaitingHintAlignWithFiveLevelSemantics() {
        assertEquals(TaskTier.ERR, taskTier(TaskFacts(status = "已分派", waitingOn = "死信待重投")))
        assertEquals(TaskTier.ERR, taskTier(TaskFacts(status = "已分派", waitingOn = "执行器熔断")))
        assertEquals(Tone.ERR, waitingSpec("死信待重投").tone)
        assertEquals("下一步：死信重投", formatWaitingHint("manual", null, listOf("requeue")))
        assertEquals("管理员", agentLabel("admin"))
    }

    @Test fun deriveComposerPrefillsDependsOnTitleRepoConclusionAndMediaTarget() {
        // 1) Code / general task "据此新建任务": carries depends_on, repository, execution_node, assignee, and conclusion
        val codeDraft = buildDerivedComposerDraftFromFields(
            taskIdRaw = "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
            rawTitle = "后续：实现日志面板筛选",
            taskType = "general",
            rawAssigneeInput = "codex",
            rawLeadInput = "whale",
            rawRepository = "/Users/example/demo-project",
            rawExecutionNode = "win",
            reviewNote = "第一阶段筛选已合入，下一步补齐导出。",
            rawDescription = "初始需求说明",
            includeConclusion = true
        )
        assertEquals("a1b2c3d4-e5f6-7890-abcd-ef1234567890", codeDraft.dependsOn)
        assertEquals("后续：实现日志面板筛选", codeDraft.title)
        assertEquals("/Users/example/demo-project", codeDraft.repository)
        assertEquals("win", codeDraft.executionNode)
        assertEquals("codex", codeDraft.assignee)
        assertEquals("", codeDraft.imageTargetKey)
        assertTrue(codeDraft.description.contains("基于前置任务 #a1b2c3d4「后续：实现日志面板筛选」继续。"))
        assertTrue(codeDraft.description.contains("第一阶段筛选已合入，下一步补齐导出。"))
        assertTrue(codeDraft.hasContent)

        // 2) Single image card "衍生": binds depends_on to sourceTaskId, references artifact, and keeps image target
        val mediaDraft = buildDerivedComposerDraftFromFields(
            taskIdRaw = "99887766-5544-3322-1100-aabbccddeeff",
            rawTitle = "生成极简几何图标",
            taskType = "image",
            rawAssigneeInput = "gemini",
            rawLeadInput = "gemini",
            targetAssetId = "google-pro-nano",
            specImageCount = 2,
            artifact = "outputs/gen-02.png",
            includeConclusion = false
        )
        assertEquals("99887766-5544-3322-1100-aabbccddeeff", mediaDraft.dependsOn)
        assertEquals("衍生：生成极简几何图标", mediaDraft.title)
        assertEquals("gemini-image", mediaDraft.imageTargetKey)
        assertEquals("gemini", mediaDraft.assignee)
        assertEquals("", mediaDraft.repository)
        assertEquals(2, mediaDraft.imageCount)
        assertEquals("基于前置任务 #998877 产物 outputs/gen-02.png 继续衍生优化：", mediaDraft.description)
    }

    @Test fun createdTaskTargetIgnoresJsonNullParentIdAndResolvesRealTaskId() {
        val realId = "e8d4f0a1-1234-5678-9abc-def012345678"
        // Android org.json.JSONObject.optString("parent_id") returns literal "null" when JSON value is null
        assertEquals(null, normalizeJsonId(null))
        assertEquals(null, normalizeJsonId(""))
        assertEquals(null, normalizeJsonId("   "))
        assertEquals(null, normalizeJsonId("null"))
        assertEquals(null, normalizeJsonId(" NULL "))
        assertEquals(realId, normalizeJsonId(" $realId "))

        assertEquals(
            realId,
            resolveCreatedTaskIdFromFields(parentId = "null", taskPayloadId = realId, rootId = realId)
        )
        assertEquals(
            realId,
            resolveCreatedTaskIdFromFields(parentId = null, taskPayloadId = realId, rootId = realId)
        )
        assertEquals(
            "arena-parent-001",
            resolveCreatedTaskIdFromFields(
                parentId = "arena-parent-001",
                taskPayloadId = "arena-parent-001",
                rootId = "arena-parent-001"
            )
        )
        assertEquals(
            "wrapped-task-002",
            resolveCreatedTaskIdFromFields(parentId = "null", taskPayloadId = "wrapped-task-002", rootId = null)
        )
    }

    @Test fun supportsCommonImagesAndSvgDisplayWithoutBreakingStrictEvalGate() {
        // 1) Display image formats cover common raster + SVG while strict raster remains png/jpg/jpeg/webp only
        val strictFormats = listOf("outputs/a.png", "outputs/b.jpg", "outputs/c.JPEG", "outputs/d.webp")
        val extendedFormats = listOf(
            "outputs/anim.gif", "outputs/diagram.svg", "outputs/ICON.SVG", "outputs/raw.bmp",
            "outputs/favicon.ico", "outputs/modern.avif", "outputs/scan.tif", "outputs/scan.TIFF",
            "outputs/photo.heic", "outputs/photo.HEIF"
        )
        for (f in strictFormats) {
            assertTrue("$f should be displayable image", isImageArtifactName(f))
            assertTrue("$f should be strict raster", isStrictRasterImageArtifactName(f))
        }
        for (f in extendedFormats) {
            assertTrue("$f should be displayable image", isImageArtifactName(f))
            assertFalse("$f must NOT be treated as strict eval raster", isStrictRasterImageArtifactName(f))
        }
        assertFalse(isImageArtifactName("REPLY.md"))
        assertFalse(isImageArtifactName("outputs/clip.mp4"))
        assertFalse(isImageArtifactName("outputs/bundle.zip"))

        assertTrue(isSvgArtifactName("outputs/arch.svg"))
        assertTrue(isSvgArtifactName("outputs/ARCH.SVG"))
        assertFalse(isSvgArtifactName("outputs/photo.png"))

        assertTrue(isWebViewImageArtifactName("outputs/arch.svg"))
        assertTrue(isWebViewImageArtifactName("outputs/anim.gif"))
        assertTrue(isWebViewImageArtifactName("outputs/favicon.ico"))
        assertFalse(isWebViewImageArtifactName("outputs/photo.png"))
        assertFalse(isWebViewImageArtifactName("outputs/photo.heic"))

        assertTrue(isServerTranscodePreviewImageName("outputs/photo.heic"))
        assertTrue(isServerTranscodePreviewImageName("outputs/photo.HEIF"))
        assertTrue(isServerTranscodePreviewImageName("outputs/scan.tif"))
        assertTrue(isServerTranscodePreviewImageName("outputs/scan.tiff"))
        assertFalse(isServerTranscodePreviewImageName("outputs/arch.svg"))

        assertTrue(hasAlphaChannelImageName("outputs/logo.png"))
        assertTrue(hasAlphaChannelImageName("outputs/logo.webp"))
        assertTrue(hasAlphaChannelImageName("outputs/anim.gif"))
        assertTrue(hasAlphaChannelImageName("outputs/next.avif"))
        assertFalse(hasAlphaChannelImageName("outputs/photo.jpg"))

        assertEquals("SVG", imageFormatBadgeLabel("outputs/logo.svg"))
        assertEquals("JPG", imageFormatBadgeLabel("outputs/photo.jpeg"))
        assertEquals("TIF", imageFormatBadgeLabel("outputs/scan.tiff"))
        assertEquals("AVIF", imageFormatBadgeLabel("outputs/next.avif"))
        assertEquals("image/svg+xml", imageMimeTypeForName("outputs/logo.svg"))
        assertEquals("image/gif", imageMimeTypeForName("outputs/anim.gif"))
        assertEquals("image/x-icon", imageMimeTypeForName("outputs/favicon.ico"))
        assertEquals("image/avif", imageMimeTypeForName("outputs/next.avif"))
        assertEquals("image/heic", imageMimeTypeForName("outputs/shot.heic"))

        // 2) Sandboxed WebView HTML wrapper enforces CSP, uses <img data:...>, and strips unsafe characters
        val svgHtml = buildSandboxedMediaHtml(
            mimeType = "image/svg+xml",
            base64Data = "PHN2Zz48L3N2Zz4=\" onload=\"alert(1)",
            backdrop = ImagePreviewBackdrop.CHECKER,
            isSvg = true
        )
        assertTrue(svgHtml.contains("default-src 'none'"))
        assertTrue(svgHtml.contains("img-src data:"))
        assertTrue(svgHtml.contains("conic-gradient"))
        assertTrue(svgHtml.contains("src=\"data:image/svg+xml;base64,"))
        assertFalse("Must not allow attribute breakout", svgHtml.contains("onload=\"alert"))
        assertFalse("Must not inline raw <script> tag", svgHtml.contains("<script"))

        val badMimeHtml = buildSandboxedMediaHtml(
            mimeType = "text/html",
            base64Data = "AAAA",
            backdrop = ImagePreviewBackdrop.DARK,
            isSvg = true
        )
        assertTrue("Disallowed MIME falls back safely to image/svg+xml", badMimeHtml.contains("data:image/svg+xml;base64,AAAA"))
        assertTrue(badMimeHtml.contains("background:#0f172a;"))

        // 3) SVG UTF-8 source preview helper
        val sampleSvg = "<svg viewBox=\"0 0 10 10\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></svg>"
        assertEquals(sampleSvg, decodeSvgSourcePreview(sampleSvg.toByteArray(Charsets.UTF_8)))
        assertEquals("(空 SVG 文件)", decodeSvgSourcePreview(ByteArray(0)))
        assertTrue(decodeSvgSourcePreview(byteArrayOf(0, 1, 2)).contains("无法以 UTF-8"))
        val oversized = ("a".repeat(70000)).toByteArray(Charsets.UTF_8)
        assertTrue(decodeSvgSourcePreview(oversized).contains("仅展示前 64 KiB"))

        // 4) Artifact manifest fallback populates isImage / isSvg / imageMime accurately
        val manifest = parseArtifactManifest(
            manifestJson = null,
            fallbackArtifacts = listOf("outputs/arch.svg", "outputs/anim.gif", "outputs/photo.heic", "REPLY.md")
        )
        val byPath = manifest.entries.associateBy { it.path }
        assertTrue(byPath.getValue("outputs/arch.svg").isImage)
        assertTrue(byPath.getValue("outputs/arch.svg").isSvg)
        assertEquals("image/svg+xml", byPath.getValue("outputs/arch.svg").imageMime)
        assertTrue(byPath.getValue("outputs/anim.gif").isImage)
        assertFalse(byPath.getValue("outputs/anim.gif").isSvg)
        assertEquals("image/gif", byPath.getValue("outputs/anim.gif").imageMime)
        assertTrue(byPath.getValue("outputs/photo.heic").isImage)
        assertEquals("image/heic", byPath.getValue("outputs/photo.heic").imageMime)
        assertFalse(byPath.getValue("REPLY.md").isImage)
        assertFalse(byPath.getValue("REPLY.md").isSvg)

        // 5) Pipeline visual evaluation node counts strict raster images only (ignores SVG/GIF)
        val genTask = mapOf(
            "id" to "g1111111",
            "status" to "待验收",
            "task_type" to "image",
            "assignee" to "cloudbase-image",
            "artifacts" to listOf("outputs/gen-01.png", "outputs/diagram.svg", "outputs/preview.gif"),
            "media_evaluations" to listOf(mapOf("artifact" to "outputs/gen-01.png", "score" to 94))
        )
        val pipeNodes = buildTaskPipelineNodesFromMaps(genTask, listOf(genTask), emptyList())
        val evalNode = pipeNodes.first { it.title == "视觉评图" }
        assertEquals(PipeNodeState.DONE, evalNode.state)
        assertEquals("1 张已评", evalNode.subtitle)
    }

    @Test
    fun composerAttachmentsClassifyDeduplicateAndSerializeCleanly() {
        val word = classifyAndroidAttachment("需求说明_v2.docx")
        assertFalse(word.isImage)
        assertEquals("word", word.kind)
        assertEquals("DOCX", word.badge)
        assertEquals("需求说明_v2", word.stem)
        assertEquals(".docx", word.extDisplay)
        assertTrue(word.supported)

        val excel = classifyAndroidAttachment("Q4排期.xlsx")
        assertEquals("excel", excel.kind)
        assertEquals("XLSX", excel.badge)
        assertTrue(excel.supported)

        val ppt = classifyAndroidAttachment("架构汇报.pptx")
        assertEquals("ppt", ppt.kind)
        assertEquals("PPTX", ppt.badge)
        assertTrue(ppt.supported)

        val md = classifyAndroidAttachment("README_NOTES.md")
        assertEquals("markdown", md.kind)
        assertEquals("MD", md.badge)
        assertTrue(md.supported)

        val img = classifyAndroidAttachment("screenshot.webp", "image/webp")
        assertTrue(img.isImage)
        assertEquals("WEBP", img.badge)
        assertTrue(img.supported)

        val exe = classifyAndroidAttachment("danger.exe")
        assertFalse(exe.supported)

        val n1 = deduplicateAndroidAttachmentName("排期表.xlsx", "", emptySet())
        val n2 = deduplicateAndroidAttachmentName("排期表.xlsx", "", setOf(n1))
        assertEquals("排期表.xlsx", n1)
        assertEquals("排期表_2.xlsx", n2)
        val pasted = deduplicateAndroidAttachmentName("image.png", "image/png", emptySet(), 3)
        assertTrue(pasted.startsWith("图片_") && pasted.endsWith("_3.png"))
        assertEquals("512 KB", formatAndroidAttachmentBytes(512 * 1024L))
        assertEquals("2.5 MB", formatAndroidAttachmentBytes((2.5 * 1024 * 1024).toLong()))

        val tmpFile = java.io.File.createTempFile("ac_staged_test_", ".md")
        try {
            tmpFile.writeText("# Attachment Payload\n", Charsets.UTF_8)
            val staged = listOf(
                StagedAttachment(
                    id = "s-1",
                    name = "设计纪要.md",
                    localPath = tmpFile.absolutePath,
                    size = tmpFile.length(),
                    mime = "text/markdown"
                )
            )
            val draftWithAtt = ComposerDraft(attachments = staged)
            assertTrue("Attachment alone marks draft hasContent=true", draftWithAtt.hasContent)

            val rawJson = serializeStagedAttachments(staged)
            val restored = deserializeStagedAttachments(rawJson, verifyExists = true)
            assertEquals(1, restored.size)
            assertEquals("设计纪要.md", restored[0].name)

            val uploadEntries = encodeStagedAttachmentsEntries(restored)
            assertEquals(1, uploadEntries.size)
            assertEquals("设计纪要.md", uploadEntries[0]["name"])
            assertEquals("text/markdown", uploadEntries[0]["mime"])
            assertTrue(uploadEntries[0]["data_base64"].orEmpty().isNotBlank())
        } finally {
            tmpFile.delete()
        }
    }
}
