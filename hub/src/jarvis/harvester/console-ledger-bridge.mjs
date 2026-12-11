import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {expandUserPath, toTildeDisplay} from '../safe-path.mjs'

const HARVESTER_CONSOLE_BRIDGE_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_harvester_hub_tasks (
  ref_key TEXT PRIMARY KEY,
  hub_task_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_hv_hub_tasks_id ON jarvis_harvester_hub_tasks(hub_task_id);
`

const PLUGIN_BADGE_MAP = Object.freeze({
  code_audit: '双盲体检',
  memory_distill: '习惯与反馈',
  debate_research: '红蓝研报',
  ux_evolution: '体验自进化',
  model_benchmark: '模型天梯',
  morning_digest: '算力晨报'
})

function writeIndependentFile(fullPath, content) {
  fs.mkdirSync(path.dirname(fullPath), {recursive: true})
  try {
    const lst = fs.lstatSync(fullPath)
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) {
      fs.unlinkSync(fullPath)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  fs.writeFileSync(fullPath, Buffer.from(String(content ?? ''), 'utf8'), {mode: 0o600})
}

function decideHubStatusForRun(run) {
  if (run.status === 'failed') return '已分派'
  if (run.status === 'skipped' || run.status === 'dry_run') return '已通过'
  const res = run.result || {}
  const needsOwnerReview =
    (run.plugin_id === 'code_audit' && Array.isArray(res.consensus) && res.consensus.length > 0) ||
    (run.plugin_id === 'memory_distill' && ((Array.isArray(res.proposed) && res.proposed.length > 0) || (Array.isArray(res.habits) && res.habits.length > 0))) ||
    (run.plugin_id === 'debate_research' && Number(res.material_changes || 0) > 0) ||
    (run.plugin_id === 'ux_evolution' && Array.isArray(res.proposals) && res.proposals.length > 0)
  return needsOwnerReview ? '待验收' : '已通过'
}

function buildRunReplyMarkdown(run) {
  const totalTokens = Number(run.input_tokens || 0) + Number(run.output_tokens || 0)
  const lines = [
    `# ${run.plugin_name || run.plugin_id} — ${run.headline || '已完成'}`,
    '',
    `- **执行批次**：\`${run.run_id}\`（日期 \`${run.date_key}\`）`,
    `- **状态**：\`${run.status}\``,
    `- **临期池**：\`${run.pool_label || 'magpie/manual'}\``,
    `- **Token 消耗**：${totalTokens.toLocaleString('en-US')}（输入 ${Number(run.input_tokens || 0).toLocaleString('en-US')} / 输出 ${Number(run.output_tokens || 0).toLocaleString('en-US')}）`,
    `- **耗时**：${((Number(run.duration_ms || 0)) / 1000).toFixed(2)}s`,
    '',
    '## 执行结果与摘要',
    '',
    run.summary_markdown || '_（无摘要正文）_'
  ]

  const repos = Array.isArray(run.result?.repos) ? run.result.repos : []
  if (repos.length > 0) {
    lines.push('', '## 分仓库双盲审计明细', '')
    for (const r of repos) {
      lines.push(`### 仓库 \`${r.repo}\``)
      if (Array.isArray(r.model_status) && r.model_status.length > 0) {
        lines.push('| 模型 | 状态 | 命中数 | Tokens | 耗时 | 说明 |')
        lines.push('|---|---|---|---|---|---|')
        for (const m of r.model_status) {
          lines.push(`| \`${m.model}\` | ${m.ok ? '✅ 正常' : '⚠️ 降级'} | ${m.findings_count ?? 0} | ${m.tokens ?? 0} | ${m.latency_ms ?? 0}ms | ${m.error || 'ok'} |`)
        }
      }
      if (Array.isArray(r.consensus) && r.consensus.length > 0) {
        lines.push('')
        r.consensus.forEach((f, idx) => {
          lines.push(`**${idx + 1}. [${String(f.severity || 'medium').toUpperCase()}] \`${f.file}:${f.line || 0}\`**`)
          lines.push(`- 模型 A：${f.summary}`)
          if (f.corroboration) lines.push(`- 模型 B 互证：${f.corroboration}`)
          if (f.suggestion) lines.push(`- 修复建议：${f.suggestion}`)
        })
      }
      lines.push('')
    }
  }

  const prs = Array.isArray(run.result?.published_prs) ? run.result.published_prs : []
  if (prs.length > 0) {
    lines.push('', '## 关联 GitHub PR 状态', '')
    for (const p of prs) {
      if (p.pr_url) {
        lines.push(`- \`${p.repo}\`：${p.pr_url}（${p.created ? '新创建' : p.reason || '已存在'}）`)
      } else {
        lines.push(`- \`${p.repo}\`：跳过（${p.reason || p.error || 'n/a'}）`)
      }
    }
  }

  return lines.join('\n').trim() + '\n'
}

/**
 * Decoupled bridge that mirrors all Idle Quota Harvester tasks (4 nightly plugins + daily Morning Digest)
 * into Agent Console's main Hub Ledger (`tasks`, `task_events`, and `workspaces/<id>/REPLY.md`)
 * so every automated harvest run is transparently visible and reviewable in the admin console.
 */
export class HarvesterConsoleLedgerBridge {
  constructor({hubLedger, rootDir = null} = {}) {
    this.hubLedger = hubLedger || null
    this.db = hubLedger?.db || null
    this.rootDir = rootDir ? path.resolve(rootDir) : (hubLedger?.root ? path.resolve(hubLedger.root) : null)
    if (this.db) {
      this.db.exec(HARVESTER_CONSOLE_BRIDGE_DDL)
    }
  }

  _resolveOrCreateTaskId(refKey, kind, nowIso) {
    const existing = this.db.prepare('SELECT hub_task_id FROM jarvis_harvester_hub_tasks WHERE ref_key = ?').get(refKey)
    if (existing?.hub_task_id) {
      const taskRow = this.db.prepare('SELECT id FROM tasks WHERE id = ?').get(existing.hub_task_id)
      if (taskRow?.id) return {hubTaskId: taskRow.id, existed: true}
    }
    const hubTaskId = randomUUID()
    this.db.prepare(`
      INSERT INTO jarvis_harvester_hub_tasks (ref_key, hub_task_id, kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ref_key) DO UPDATE SET hub_task_id = excluded.hub_task_id, updated_at = excluded.updated_at
    `).run(refKey, hubTaskId, kind, nowIso, nowIso)
    return {hubTaskId, existed: false}
  }

  _writeWorkspaceArtifacts(hubTaskId, {replyMarkdown, progressMarkdown}) {
    if (!this.rootDir) return []
    const wsDir = path.join(this.rootDir, 'workspaces', hubTaskId)
    writeIndependentFile(path.join(wsDir, 'REPLY.md'), replyMarkdown)
    writeIndependentFile(path.join(wsDir, 'PROGRESS.md'), progressMarkdown)
    return ['REPLY.md', 'PROGRESS.md']
  }

  syncRunRecord(run) {
    if (!this.hubLedger || !this.db || !run?.run_id) return null
    const nowIso = run.created_at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const badge = PLUGIN_BADGE_MAP[run.plugin_id] || run.plugin_id
    const title = `[Jarvis·${badge}] ${String(run.headline || run.plugin_name || run.plugin_id).slice(0, 72)}`
    const totalTokens = Math.max(0, Math.trunc(Number(run.input_tokens || 0) + Number(run.output_tokens || 0)))
    const hubStatus = decideHubStatusForRun(run)
    const refKey = `run:${run.run_id}`

    const replyMd = buildRunReplyMarkdown(run)
    const progressMd = [
      `# 执行留痕`,
      `- run_id: ${run.run_id}`,
      `- plugin: ${run.plugin_id} (${run.plugin_name})`,
      `- status: ${run.status}`,
      `- pool: ${run.pool_label || 'magpie/manual'}`,
      `- tokens: ${totalTokens}`,
      `- duration_ms: ${run.duration_ms || 0}`,
      `- timestamp: ${nowIso}`
    ].join('\n') + '\n'

    const descLines = [
      `来源：Jarvis 夜间临期算力收割（${run.plugin_name} / ${run.plugin_id}）`,
      `日期：${run.date_key} · 临期池：${run.pool_label || 'magpie/manual'} · 消耗：${totalTokens} tokens`,
      run.headline || ''
    ].filter(Boolean)

    const specObj = {
      origin: 'jarvis_harvester',
      source_tag: `Jarvis·${badge}`,
      harvester_run_id: run.run_id,
      harvester_plugin_id: run.plugin_id,
      harvester_date_key: run.date_key,
      harvester_status: run.status,
      pool_label: run.pool_label || null,
      published_prs: Array.isArray(run.result?.published_prs) ? run.result.published_prs : []
    }

    const reviewNote = run.status === 'failed'
      ? `算力收割异常：${String(run.result?.error || run.headline || '').slice(0, 200)}`
      : (hubStatus === '待验收' ? '包含高置信度夜间产出，请在后管审阅 REPLY.md 后点击通过' : '夜间只读任务已完成并归档留痕')

    let syncedId = null
    this.hubLedger.tx(() => {
      const {hubTaskId, existed} = this._resolveOrCreateTaskId(refKey, run.plugin_id, nowIso)
      syncedId = hubTaskId
      const artifacts = this._writeWorkspaceArtifacts(hubTaskId, {replyMarkdown: replyMd, progressMarkdown: progressMd})

      if (!existed) {
        this.db.prepare(`
          INSERT INTO tasks (
            id, parent_id, title, description, created_by, lead, assignee, status,
            acceptance_criteria, artifacts, log_ref, tokens_used, quota_account_id,
            created_at, updated_at, review_note, reject_count, run_id,
            task_type, spec_json, execution_node
          ) VALUES (?, NULL, ?, ?, 'jarvis', 'dsh', 'dsh', ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 0, NULL, 'general', ?, 'mac')
        `).run(
          hubTaskId,
          title,
          descLines.join('\n'),
          hubStatus,
          '夜间临期算力收割自动留痕（只读/隔离执行）',
          JSON.stringify(artifacts),
          totalTokens,
          nowIso,
          nowIso,
          reviewNote,
          JSON.stringify(specObj)
        )
        this.hubLedger.event(hubTaskId, 'jarvis-harvester', '算力收割留痕', `${run.plugin_name}：${run.headline}（${totalTokens} tokens）`)
      } else {
        this.db.prepare(`
          UPDATE tasks
          SET title = ?, description = ?, status = ?, artifacts = ?, tokens_used = ?,
              updated_at = ?, review_note = ?, spec_json = ?, status_version = status_version + 1
          WHERE id = ?
        `).run(
          title,
          descLines.join('\n'),
          hubStatus,
          JSON.stringify(artifacts),
          totalTokens,
          nowIso,
          reviewNote,
          JSON.stringify(specObj),
          hubTaskId
        )
        this.db.prepare('UPDATE jarvis_harvester_hub_tasks SET updated_at = ? WHERE ref_key = ?').run(nowIso, refKey)
      }
    })
    return syncedId
  }

  syncDigestRecord(digest) {
    if (!this.hubLedger || !this.db || !digest?.date_key) return null
    const nowIso = digest.updated_at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const title = `[Jarvis·算力晨报] ${digest.title || `夜间临期算力晨报（${digest.date_key}）`}`
    const totalTokens = Math.max(0, Math.trunc(Number(digest.total_tokens || 0)))
    const refKey = `digest:${digest.date_key}`

    const replyMd = `${digest.markdown || ''}\n`
    const progressMd = [
      `# 每日算力收割晨报汇总`,
      `- date_key: ${digest.date_key}`,
      `- total_runs: ${digest.total_runs || 0}`,
      `- total_tokens: ${totalTokens}`,
      `- updated_at: ${nowIso}`
    ].join('\n') + '\n'

    const description = `来源：Jarvis 临期算力收割总调度器（方向 5 每日一页晨报）\n日期：${digest.date_key} · 汇总 ${digest.total_runs || 0} 项任务 · 共消耗 ${totalTokens} tokens`
    const specObj = {
      origin: 'jarvis_harvester',
      source_tag: 'Jarvis·算力晨报',
      harvester_plugin_id: 'morning_digest',
      harvester_date_key: digest.date_key,
      total_runs: digest.total_runs || 0
    }

    let syncedId = null
    this.hubLedger.tx(() => {
      const {hubTaskId, existed} = this._resolveOrCreateTaskId(refKey, 'morning_digest', nowIso)
      syncedId = hubTaskId
      const artifacts = this._writeWorkspaceArtifacts(hubTaskId, {replyMarkdown: replyMd, progressMarkdown: progressMd})

      if (!existed) {
        this.db.prepare(`
          INSERT INTO tasks (
            id, parent_id, title, description, created_by, lead, assignee, status,
            acceptance_criteria, artifacts, log_ref, tokens_used, quota_account_id,
            created_at, updated_at, review_note, reject_count, run_id,
            task_type, spec_json, execution_node
          ) VALUES (?, NULL, ?, ?, 'jarvis', 'dsh', 'dsh', '已通过', ?, ?, NULL, ?, NULL, ?, ?, ?, 0, NULL, 'general', ?, 'mac')
        `).run(
          hubTaskId,
          title,
          description,
          '每日临期算力收割汇总晨报自动留痕',
          JSON.stringify(artifacts),
          totalTokens,
          nowIso,
          nowIso,
          '已汇总当日全部夜间算力收割产出',
          JSON.stringify(specObj)
        )
        this.hubLedger.event(hubTaskId, 'jarvis-harvester', '晨报汇总留痕', `汇总 ${digest.total_runs || 0} 项夜间任务（${totalTokens} tokens）`)
      } else {
        this.db.prepare(`
          UPDATE tasks
          SET title = ?, description = ?, artifacts = ?, tokens_used = ?,
              updated_at = ?, spec_json = ?, status_version = status_version + 1
          WHERE id = ?
        `).run(
          title,
          description,
          JSON.stringify(artifacts),
          totalTokens,
          nowIso,
          JSON.stringify(specObj),
          hubTaskId
        )
        this.db.prepare('UPDATE jarvis_harvester_hub_tasks SET updated_at = ? WHERE ref_key = ?').run(nowIso, refKey)
      }
    })
    return syncedId
  }

  backfillFromHarvester(harvester, {limit = 50} = {}) {
    if (!this.hubLedger || !this.db || !harvester) return {runs_synced: 0, digests_synced: 0}
    const runs = harvester.listRuns({limit})
    let runsSynced = 0
    for (const r of [...runs].reverse()) {
      const refKey = `run:${r.run_id}`
      const existing = this.db.prepare('SELECT hub_task_id FROM jarvis_harvester_hub_tasks WHERE ref_key = ?').get(refKey)
      if (!existing) {
        this.syncRunRecord(r)
        runsSynced += 1
      }
    }
    const digest = harvester.getMorningDigest()
    let digestsSynced = 0
    if (digest) {
      const refKey = `digest:${digest.date_key}`
      const existing = this.db.prepare('SELECT hub_task_id FROM jarvis_harvester_hub_tasks WHERE ref_key = ?').get(refKey)
      if (!existing) {
        this.syncDigestRecord(digest)
        digestsSynced += 1
      }
    }
    return {runs_synced: runsSynced, digests_synced: digestsSynced}
  }

  getLatestHubTaskIdsByPlugin() {
    if (!this.db) return {}
    const out = {}
    try {
      const rows = this.db.prepare(`
        SELECT kind, hub_task_id
        FROM jarvis_harvester_hub_tasks
        ORDER BY updated_at DESC, rowid DESC
      `).all()
      for (const r of rows) {
        if (r.kind && r.hub_task_id && !out[r.kind]) {
          out[r.kind] = r.hub_task_id
        }
      }
    } catch {}
    return out
  }

  /**
   * Create actionable, deduplicated issue work orders directly in Agent Console (`tasks`)
   * for dual-blind code audit findings (and UX evolution proposals when desired).
   * Uses a stable fingerprint so repeated audits never spam duplicate work orders.
   */
  createIssueWorkOrders({
    repoPath,
    dateKey,
    sourceKind = 'code_audit',
    items = [],
    prUrl = null,
    homeDir = os.homedir()
  } = {}) {
    if (!this.hubLedger || !this.db || !Array.isArray(items) || items.length === 0) {
      return []
    }
    const repoAbs = repoPath ? expandUserPath(repoPath, homeDir) : null
    const validRepo = repoAbs && fs.existsSync(repoAbs) ? repoAbs : null
    const repoDisplay = repoAbs ? toTildeDisplay(repoAbs, homeDir) : ''
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    const createdOrders = []

    for (const item of items.slice(0, 6)) {
      const file = String(item?.file || '').trim()
      const line = Number(item?.line || 0)
      const sev = String(item?.severity || 'medium').toUpperCase()
      const fp = createHash('sha256')
        .update(`${sourceKind}|${repoDisplay}|${file.toLowerCase()}|${Math.floor(line / 10)}|${String(item?.title || item?.summary || '').slice(0, 40)}`)
        .digest('hex')
        .slice(0, 12)
      const refKey = `issue:${fp}`

      const existing = this.db.prepare('SELECT hub_task_id FROM jarvis_harvester_hub_tasks WHERE ref_key = ?').get(refKey)
      if (existing?.hub_task_id) {
        const taskRow = this.db.prepare('SELECT id, status FROM tasks WHERE id = ?').get(existing.hub_task_id)
        if (taskRow && taskRow.status !== '已通过' && taskRow.status !== '已打回') {
          createdOrders.push({created: false, reason: 'work_order_already_open', hub_task_id: taskRow.id, file, line})
          continue
        }
      }

      const shortTarget = file ? `${path.basename(file)}${line ? `:${line}` : ''}` : String(item?.title || '体验优化').slice(0, 36)
      const badge = sourceKind === 'ux_evolution' ? '自进化提案' : '双盲问题单'
      const title = `[${badge}·${sev}] ${shortTarget} — ${String(item?.title || item?.summary || '').slice(0, 48)}`
      const desc = [
        `## 1. 为什么改`,
        `${item?.why || item?.summary || '双盲共识检出缺陷'}`,
        item?.corroboration ? `- 互证/证据：${item.corroboration}` : '',
        file ? `- 定位：\`${repoDisplay ? `${repoDisplay}/` : ''}${file}${line ? `:${line}` : ''}\`` : '',
        '',
        `## 2. 怎么改`,
        `${item?.how || item?.suggestion || '按定位文件实施最小范围定点修复并补齐回归单测'}`,
        '',
        `## 3. 有什么效果`,
        `${item?.impact || '消除双盲共识确认的缺陷/体验问题，提升系统稳定性与体验'}`,
        '',
        `## 4. 是否有风险`,
        `${item?.risk || '局部聚焦修改，低回归风险；合入前须通过对应单测验证'}`,
        prUrl ? `\n关联 Draft PR：${prUrl}` : ''
      ].filter(Boolean).join('\n')

      const created = this.hubLedger.create({
        title,
        description: desc,
        repository: validRepo,
        lead: 'dsh',
        assignee: null,
        acceptance_criteria: `1) 修复 ${shortTarget} 对应问题；2) 补齐回归单测并通过仓库全量测试`,
        spec: {
          origin: 'jarvis_harvester_issue',
          source_tag: badge,
          harvester_source_kind: sourceKind,
          harvester_date_key: dateKey,
          harvester_issue_fp: fp,
          target_file: file || null,
          target_line: line || null,
          severity: sev.toLowerCase(),
          ...(prUrl ? {pr_url: prUrl} : {})
        }
      }, 'jarvis')

      this.db.prepare(`
        INSERT INTO jarvis_harvester_hub_tasks (ref_key, hub_task_id, kind, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(ref_key) DO UPDATE SET hub_task_id = excluded.hub_task_id, updated_at = excluded.updated_at
      `).run(refKey, created.id, `${sourceKind}_issue`, nowIso, nowIso)
      this.hubLedger.event(created.id, 'jarvis-harvester', '双盲自动建单', `来源 ${sourceKind} · 仓库 ${repoDisplay || 'default'}${prUrl ? ` · PR ${prUrl}` : ''}`)
      createdOrders.push({created: true, hub_task_id: created.id, title: created.title, file, line})
    }
    return createdOrders
  }
}
