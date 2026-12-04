package local.agentconsole

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.time.Instant
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class QuotaDashboardTest {
    private val now = Instant.parse("2026-11-23T08:00:00Z")
    private fun parse(fixture: String) = parseQuotaDashboard(
        Gson().fromJson(fixture, object : TypeToken<DashboardJson>() {}.type)
    )

    @Test fun parsesSixWindowShapesAndNormalizesTimestamps() {
        val dashboard = parse("""
            {"collected_at":"2026-11-23T16:00:00+08:00","rows":[
              {"provider":"codex","windows":[{"name":"5h","remaining_pct":90,"resets_at_utc":"2026-11-23T16:00:00+08:00"},{"name":"7d","remaining_pct":51}]},
              {"provider":"codearts","windows":[{"name":"total","remaining_pct":92},{"name":"base","remaining_pct":56},{"name":"gift","remaining_pct":100}],"expiring_batches":[{"remaining_amount":12,"unit":"credits","expires_at_utc":"2026-11-24T07:00:00Z"}]},
              {"provider":"raccoon","windows":[{"name":"daily","remaining_pct":43}]},
              {"provider":"atomcode","windows":[{"name":"5h rolling","remaining_pct":0,"resets_at_utc":"2026-11-23T10:00:00Z"}]},
              {"provider":"codex-pool","balance":{"amount":4.99,"unit":"USD"},"windows":[]},
              {"provider":"grok","windows":[{"name":"7d","remaining_pct":null,"resets_at_utc":"2026-11-24T08:00:00Z"}]}
            ]}
        """.trimIndent())
        val rows = dashboard.providers.associateBy { it.provider }
        assertEquals(6, rows.size)
        assertEquals(now, dashboard.collectedAt)
        assertEquals(now, rows.getValue("codex").windows.first().resetsAt)
        assertEquals(listOf(90.0, 51.0), rows.getValue("codex").windows.map { it.remaining })
        assertEquals(listOf("total", "base", "gift"), rows.getValue("codearts").windows.map { it.name })
        assertEquals("credits", rows.getValue("codearts").batches.single().unit)
        assertEquals("daily", rows.getValue("raccoon").windows.single().name)
        assertEquals(0.0, rows.getValue("atomcode").windows.single().remaining!!, 0.0)
        assertTrue(rows.getValue("codex-pool").windows.isEmpty())
        assertTrue(rows.getValue("codex-pool").lowBalance)
        assertNull(rows.getValue("grok").windows.single().remaining)
        assertNotNull(rows.getValue("grok").windows.single().resetsAt)
    }

    @Test fun preservesMissingAndInvalidValuesApartFromZero() {
        val dashboard = parse("""
            {"collected_at":"broken","recommendation":null,"route_status":"BLOCKED_UNVERIFIED_QUOTA",
             "unauthorized_charges":0,"reconciling_runs":1,"unverified_runs":null,
             "spending":{"actual_cost_usd":null},"metrics":{"passed":0,"mean_delivery_seconds":null},
             "rows":[{"provider":"grok","provider_read_at":"broken","windows":[{"remaining_pct":-1,"resets_at_utc":"broken"}]}],
             "runs":[{"task_id":"fixture","title":"Review","state":"reconciling","tokens":null,"actual_cost_usd":null},
              {"provider":"codearts","model":"fixture","tokens":0,"actual_cost_usd":0,"attribution_mode":"exact","reserved_at":"2026-11-23T08:00:00Z"}]}
        """.trimIndent())
        assertNull(dashboard.collectedAt)
        assertNull(dashboard.recommendation)
        assertEquals("BLOCKED_UNVERIFIED_QUOTA", dashboard.routeStatus)
        assertEquals(0L, dashboard.unauthorized)
        assertEquals(1L, dashboard.reconciling)
        assertNull(dashboard.unverified)
        assertNull(dashboard.sharedPoolUsd)
        assertEquals(0L, dashboard.passed)
        assertNull(dashboard.deliverySeconds)
        val row = dashboard.providers.single()
        assertNull(row.readAt)
        assertNull(row.windows.single().remaining)
        assertNull(row.windows.single().resetsAt)
        val (pending, settled) = dashboard.runs
        assertEquals("fixture", pending.taskId)
        assertEquals("Review", pending.title)
        assertEquals("待对账", runStateLabel(pending.state))
        assertNull(pending.tokens)
        assertNull(pending.usd)
        assertEquals("未知", pending.attribution)
        assertEquals("codearts/fixture", settled.title)
        assertEquals(0L, settled.tokens)
        assertEquals(0.0, settled.usd!!, 0.0)
        assertEquals("精确", settled.attribution)
        assertEquals(now, settled.startedAt)
    }

    @Test fun filtersAndSortsProvidersByBalanceFreshnessAndExpiry() {
        val rows = parse("""
            {"rows":[{"provider":"unknown"},{"provider":"regular","availability":"verified"},
            {"provider":"stale","availability":"stale"},
            {"provider":"gift","availability":"verified","expiring_batches":[{"expires_at_utc":"2026-11-24T08:00:00Z"}]},
            {"provider":"codex-pool","availability":"verified","balance":{"amount":4.99,"unit":"usd"}},
            {"provider":"future","availability":"verified","expiring_batches":[{"expires_at_utc":"2026-11-24T08:00:01Z"}]},
            {"provider":"expired","availability":"verified","expiring_batches":[{"expires_at_utc":"2026-11-23T07:59:59Z"}]}]}
        """.trimIndent()).providers
        fun filter(option: QuotaFilter) = quotaProviders(rows, option, now).map { it.provider }
        assertEquals(listOf("gift", "codex-pool", "future", "regular", "expired", "stale", "unknown"), filter(QuotaFilter.ALL))
        assertEquals(listOf("gift", "codex-pool", "future", "regular", "expired"), filter(QuotaFilter.VERIFIED))
        assertEquals(listOf("gift", "codex-pool", "stale", "unknown"), filter(QuotaFilter.ATTENTION))
        val balance = rows.first { it.lowBalance }
        assertFalse(balance.copy(balance = QuotaBalance(5.0, "USD")).lowBalance)
        assertFalse(balance.copy(balance = QuotaBalance(4.0, "CNY")).lowBalance)
    }

    @Test fun mapsRunStatesTaskStatesAndAgentNames() {
        assertEquals(listOf("已结算", "执行中", "待对账", "已预留", "未知"),
            listOf("settled", "launched", "reconciling", "reserved", null).map(::runStateLabel))
        assertEquals("执行中 · 待对账", taskStateLabel("执行中", "reconciling"))
        assertEquals("执行中", taskStateLabel("执行中", null))
        assertEquals("待验收", taskStateLabel("待验收", "reconciling"))
        assertEquals("等待远端协同回执", taskStateLabel("执行中", "launched", "alice"))
        assertEquals("等待子任务验收", taskStateLabel("执行中", null, "alice", hasRun = false))
        assertEquals("正在准备执行", taskStateLabel("执行中", "reserved", "codex"))
        assertEquals(listOf("远端协同", "DSH", "Antigravity", "Claude(Anti)", "Codex 只读方案", "Codex 只读审查", "Gemini 只读方案", "Claude(Anti) 只读方案", "待分派"),
            listOf("alice", "dsh", "antigravity", "claude", "codex-plan", "codex-review", "gemini-plan", "claude-plan", "null").map(::agentLabel))
    }

    @Test fun parsesNodeAgentUsageMatrixAndWinNodeCodes() {
        val dash = parse("""
            {
              "rows": [],
              "runs": [{"task_id": "t1", "title": "Win Task", "provider": "antigravity", "model": "claude-sonnet-5-5-high", "state": "settled", "outcome": "complete", "execution_node": "win", "agent": "claude", "tokens": 1200, "actual_cost_usd": 0}],
              "node_agent_usage": {
                "cells": [
                  {"node_id": "mac", "agent": "whale", "runs": 5, "completed_runs": 4, "failed_runs": 1, "total_tokens": 25000, "total_cost_usd": 0},
                  {"node_id": "win", "agent": "claude", "runs": 2, "completed_runs": 2, "failed_runs": 0, "total_tokens": 3400, "total_cost_usd": 0}
                ]
              }
            }
        """.trimIndent())
        assertEquals("win", dash.runs.single().executionNode)
        assertEquals("claude", dash.runs.single().agent)
        assertEquals(2, dash.nodeAgentUsage.size)
        assertEquals("win", dash.nodeAgentUsage[1].nodeId)
        assertEquals(3400L, dash.nodeAgentUsage[1].totalTokens)
        assertEquals(Tone.WARN, waitingSpec("待节点就绪").tone)
        assertTrue(waitingSpec("待节点就绪").pulse)
        assertEquals(Tone.WARN, eventTone("等待节点"))
        assertTrue(httpFailure(400, "node_project_incompatible").message!!.contains("macOS"))
        assertTrue(httpFailure(409, "node_tailscale_offline").message!!.contains("Tailscale"))
    }

    @Test fun downgradesOnlyWhenLiveEndpointReturns404() = runBlocking {
        assertNull(dashboardOrLegacy<QuotaDashboard> { throw httpFailure(404, null) })
        val live = parse("{}")
        assertSame(live, dashboardOrLegacy { live })
        val blocked = httpFailure(401, null)
        try {
            dashboardOrLegacy<QuotaDashboard> { throw blocked }
            fail("鉴权错误应保留")
        } catch (error: HttpFailure) {
            assertSame(blocked, error)
        }
    }

    @Test fun mapsStructuredFailuresAndUsesSafeFallbacks() {
        val codes = listOf("unsupported_agent", "codex_guard_pending", "agy_guard_pending", "agy_busy", "reconciling",
            "BLOCKED_NO_ALLOWED_ROUTE", "BLOCKED_UNVERIFIED_QUOTA")
        assertEquals(7, codes.map { httpFailure(409, it).message }.distinct().size)
        for (code in codes) assertEquals(code, httpFailure(409, code).code)
        assertEquals(httpFailure(409, null).message, httpFailure(409, "fixture_unknown").message)
    }

    @Test fun compactsAntigravityPoolWindowsAndLegacyModelWindows() {
        val poolDash = parse("""
            {"rows":[{"provider":"antigravity","account":"ultra-fixture@example.com","availability":"verified",
              "tier_group":"paid","tier_label":"Google AI Ultra(20x)",
              "windows":[
                {"name":"Claude & GPT · 7 days","remaining_pct":50,"resets_at_utc":"2026-12-11T07:31:15Z"},
                {"name":"Gemini · 5 hours","remaining_pct":76,"resets_at_utc":"2026-12-04T12:46:27Z"},
                {"name":"Claude & GPT · 5 hours","remaining_pct":0,"resets_at_utc":"2026-12-04T12:31:15Z"},
                {"name":"Gemini · 7 days","remaining_pct":94,"resets_at_utc":"2026-12-11T07:46:27Z"}
              ]}]}
        """.trimIndent())
        val ultra = poolDash.providers.single()
        assertEquals(
            listOf("Gemini · 5 hours", "Gemini · 7 days", "Claude & GPT · 5 hours", "Claude & GPT · 7 days"),
            ultra.windows.map { it.name }
        )
        assertEquals(listOf(76.0, 94.0, 0.0, 50.0), ultra.windows.map { it.remaining })
        assertEquals("critical", ultra.level)

        val legacyDash = parse("""
            {"rows":[{"provider":"antigravity","account":"pro@example.com","availability":"verified",
              "windows":[
                {"name":"Gemini 4 Carbon (High)","remaining_pct":80},
                {"name":"Gemini 4 Carbon (Low)","remaining_pct":85},
                {"name":"Claude Opus 5.5 (High)","remaining_pct":60}
              ]}]}
        """.trimIndent())
        val legacy = legacyDash.providers.single()
        assertEquals(listOf("Gemini 4 Carbon", "Claude Opus 5.5"), legacy.windows.map { it.name })
        assertEquals(listOf(80.0, 60.0), legacy.windows.map { it.remaining })
        assertEquals("ample", legacy.level)
    }
}
