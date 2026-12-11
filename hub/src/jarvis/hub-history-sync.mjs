import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'

const VALID_HUB_AGENTS = new Set([
  'alice',
  'whale',
  'codex',
  'dot',
  'gemini',
  'claude',
  'dsh',
  'codex-plan',
  'codex-review',
  'gemini-plan',
  'claude-plan',
  'grok',
  'cloudbase-image'
])

const VISUAL_ARTIFACT_RE = /\.(?:svg|png|jpe?g|webp|gif)$/i
const MAX_COPY_ARTIFACT_BYTES = 25 * 1024 * 1024

export const JARVIS_HUB_SYNC_DDL = `
CREATE TABLE IF NOT EXISTS jarvis_hub_conversations (
  conversation_id TEXT PRIMARY KEY,
  hub_task_id TEXT NOT NULL UNIQUE,
  turn_count INTEGER NOT NULL DEFAULT 0,
  last_synced_sig TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_hub_conversations_task ON jarvis_hub_conversations(hub_task_id);
`

function sanitizeRelativeFilename(rawName) {
  const base = path.basename(String(rawName || 'output.bin')).replace(/[^A-Za-z0-9._-]/g, '_')
  const cleaned = base.replace(/^\.+/, '') || 'output.bin'
  return cleaned.slice(0, 96)
}

function writeIndependentRegularFile(fullPath, content) {
  fs.mkdirSync(path.dirname(fullPath), {recursive: true})
  try {
    const lst = fs.lstatSync(fullPath)
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) {
      fs.unlinkSync(fullPath)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
  fs.writeFileSync(fullPath, buf, {mode: 0o600})
}

export function normalizeSvgMarkup(rawSvg) {
  let svg = String(rawSvg || '').trim()
  if (!svg) return ''
  // Defense-in-depth: strip embedded <script> blocks and inline on* event handlers.
  svg = svg.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // Ensure xmlns="http://www.w3.org/2000/svg" is present so <img> and AppKit NSImage parse cleanly.
  svg = svg.replace(/<svg\b([^>]*)>/i, (match, attrs) => {
    if (/\bxmlns\s*=/i.test(attrs)) return match
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`
  })
  return svg
}

export function extractSvgBlocks(markdown) {
  const text = String(markdown || '')
  if (!text || !/<svg\b/i.test(text)) return []
  const matches = []
  const re = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi
  let m
  let idx = 0
  while ((m = re.exec(text)) !== null) {
    const normalized = normalizeSvgMarkup(m[0])
    if (!normalized) continue
    idx += 1
    matches.push({index: idx, svgContent: normalized})
  }
  return matches
}

export function conversationKeyForTask(task) {
  const ext = String(task?.external_conversation_id || '').trim()
  return ext || String(task?.task_id || '').trim()
}

function mapJarvisAgentToHubAgent(turn) {
  const raw = String(
    turn?.routing_decision?.target_executor
    || turn?.executor_ref?.executor_id
    || 'dsh'
  ).trim().toLowerCase()
  if (raw === 'image') return 'cloudbase-image'
  if (VALID_HUB_AGENTS.has(raw)) return raw
  return 'dsh'
}

function friendlySurfaceLabel(surface) {
  if (surface === 'mac') return 'Mac 桌面端'
  if (surface === 'android') return 'Android 移动端'
  if (surface === 'web') return '网页端'
  return String(surface || 'Jarvis')
}

function friendlyTurnStatus(status) {
  switch (status) {
    case 'created': return '已创建'
    case 'routed': return '已路由'
    case 'running': return '生成中'
    case 'awaiting_confirmation': return '待确认'
    case 'completed': return '已完成'
    case 'failed': return '执行失败'
    case 'cancelled': return '已取消'
    default: return String(status || '')
  }
}

function mapConversationToHubStatus(turns) {
  const pendingTurn = [...turns].reverse().find(t => t.status === 'awaiting_confirmation')
  if (pendingTurn) {
    return {
      status: '已分派',
      pendingQuestion: {
        status: 'pending',
        question: pendingTurn.pending_confirmation?.action_scope?.summary || 'Jarvis 高风险操作待确认',
        asked_at: pendingTurn.updated_at || pendingTurn.created_at,
        source: 'jarvis_confirmation'
      },
      reviewNote: ''
    }
  }
  const latest = turns[turns.length - 1]
  if (!latest) return {status: '已通过', pendingQuestion: null, reviewNote: ''}
  if (['created', 'routed', 'running'].includes(latest.status)) {
    return {status: '执行中', pendingQuestion: null, reviewNote: ''}
  }
  if (latest.status === 'failed') {
    return {
      status: '已打回',
      pendingQuestion: null,
      reviewNote: String(latest.failure_info?.reason_text || 'Jarvis 执行失败').slice(0, 500)
    }
  }
  // Completed or cancelled conversations go directly into Hub's History / Archive ('已通过')
  // so they never clog the manual R&D '待验收' inbox.
  return {status: '已通过', pendingQuestion: null, reviewNote: ''}
}

const GREETING_ONLY_RE = /^(?:你好|您好|嗨|哈喽|在吗|在不在|hi|hello|hey|test|测试)$/i

function pickRepresentativePrompt(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return ''
  const cleanForCheck = s => String(s || '').replace(/[\s，,。\.？?！!~～\-_、:：;；]+/g, '').trim()
  for (const turn of turns) {
    const raw = String(turn?.original_prompt || '').replace(/\s+/g, ' ').trim()
    if (!raw) continue
    if (!GREETING_ONLY_RE.test(cleanForCheck(raw))) {
      return raw
    }
  }
  return String(turns[0]?.original_prompt || '').replace(/\s+/g, ' ').trim()
}

function stripSvgBlocksForTranscript(markdown, turnNo) {
  const text = String(markdown || '')
  if (!text || !/<svg\b/i.test(text)) return text.trim()
  let idx = 0
  const tokenRe = /```(?:svg|xml)?\s*\r?\n?<svg\b[^>]*>[\s\S]*?<\/svg>\s*\r?\n?```|<svg\b[^>]*>[\s\S]*?<\/svg>/gi
  const cleaned = text.replace(tokenRe, () => {
    idx += 1
    return `\n> *[SVG 矢量图 #${idx} 已提取为独立产物 \`outputs/turn-${turnNo}-svg-${idx}.svg\`，可在上方预览画廊点击放大、切换底色或查看/下载源码]*\n`
  })
  return cleaned.replace(/\n{3,}/g, '\n\n').trim()
}

function buildConversationReplyMarkdown({convId, turns, svgsByTurnIndex}) {
  const latest = turns[turns.length - 1]
  const latestAgent = mapJarvisAgentToHubAgent(latest)
  const lines = [
    '# Jarvis 对话记录',
    '',
    `- **来源标记**：\`Jarvis\`（${friendlySurfaceLabel(latest?.source_surface)}）`,
    `- **会话标识**：\`${convId}\``,
    ...(latest?.task_id ? [`- **最新任务 ID**：\`${latest.task_id}\``] : []),
    `- **总轮数**：${turns.length} 轮`,
    `- **最近助手**：\`${latestAgent}\``,
    `- **更新时间**：${latest?.updated_at || latest?.created_at || ''}`,
    ''
  ]

  turns.forEach((turn, idx) => {
    const turnNo = idx + 1
    const agent = mapJarvisAgentToHubAgent(turn)
    const durMs = Number(turn.quota_usage?.duration_ms || 0)
    const durText = durMs > 0 ? ` · ${(durMs / 1000).toFixed(1)}s` : ''
    const taskIdTag = turn.task_id ? ` · \`${turn.task_id}\`` : ''
    lines.push('---', '')
    lines.push(`## 第 ${turnNo} 轮 · 提问${taskIdTag}`)
    lines.push('')
    lines.push(String(turn.original_prompt || '').trim())
    lines.push('')

    const ctxNotes = []
    if (turn.context_meta?.user_confirmed_context && turn.context_meta?.app_name) {
      ctxNotes.push(`附带窗口：${turn.context_meta.app_name}`)
    }
    if (Array.isArray(turn.attachments) && turn.attachments.length > 0) {
      ctxNotes.push(`附带材料：${turn.attachments.length} 项`)
    }
    if (ctxNotes.length > 0) {
      lines.push(`> ${ctxNotes.join(' · ')}`)
      lines.push('')
    }

    lines.push(`### 助手回复（${agent} · ${friendlyTurnStatus(turn.status)}${durText}）`)
    lines.push('')

    const turnSvgs = svgsByTurnIndex.get(turnNo) || []
    if (turnSvgs.length > 0) {
      const svgLinks = turnSvgs.map(rel => `\`${rel}\``).join('、')
      lines.push(`> 已自动提取 ${turnSvgs.length} 张可预览 SVG 矢量图：${svgLinks}（可在上方画廊或产物栏直接点击放大预览与下载）`)
      lines.push('')
    }

    if (turn.final_result?.summary_markdown) {
      const cleanedBody = stripSvgBlocksForTranscript(turn.final_result.summary_markdown, turnNo)
      if (cleanedBody) {
        lines.push(cleanedBody)
        lines.push('')
      }
    } else if (turn.status === 'failed' && turn.failure_info?.reason_text) {
      lines.push(`> 执行失败 [${turn.failure_info.code || 'ERROR'}]：${turn.failure_info.reason_text}`)
      lines.push('')
    } else if (turn.status === 'awaiting_confirmation' && turn.pending_confirmation?.action_scope?.summary) {
      lines.push(`> 等待确认 [${turn.pending_confirmation.risk_level}]：${turn.pending_confirmation.action_scope.summary}`)
      lines.push('')
    } else if (turn.status === 'cancelled') {
      lines.push('> 本轮回答已取消。')
      lines.push('')
    } else {
      lines.push(`> ${turn.progress_summary?.current_step || '正在思考并生成回复…'}`)
      lines.push('')
    }
  })

  return lines.join('\n')
}

function buildConversationProgressMarkdown(turns) {
  const lines = ['# Jarvis 会话执行进展', '']
  turns.forEach((turn, idx) => {
    const turnNo = idx + 1
    const agent = mapJarvisAgentToHubAgent(turn)
    lines.push(`## 第 ${turnNo} 轮 (${turn.task_id} · ${agent} · ${friendlyTurnStatus(turn.status)})`)
    const events = Array.isArray(turn.progress_summary?.timeline_events)
      ? turn.progress_summary.timeline_events
      : []
    for (const ev of events) {
      lines.push(`- [${ev.at || ''}] (${ev.stage || ''}) ${ev.summary || ''}`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

export class JarvisHubHistorySync {
  constructor({db, hubLedger = null, jarvisLedger = null, rootDir = null, nowFn = () => Date.now()} = {}) {
    this.db = db
    this.hubLedger = hubLedger
    this.jarvisLedger = jarvisLedger
    this.rootDir = rootDir || hubLedger?.root || jarvisLedger?.rootDir || process.cwd()
    this.nowFn = nowFn
    this._canonicalRoot = null
    this._linksCache = null
    if (this.db) {
      this.db.exec(JARVIS_HUB_SYNC_DDL)
    }
  }

  _resolveCanonicalRoot() {
    if (this._canonicalRoot) return this._canonicalRoot
    try {
      this._canonicalRoot = fs.realpathSync(this.rootDir)
    } catch {
      this._canonicalRoot = path.resolve(this.rootDir)
    }
    return this._canonicalRoot
  }

  _resolveQuotaAccountId(assignee) {
    const candidate = this.hubLedger?.accounts?.[assignee] || null
    if (!candidate) return null
    try {
      const exists = this.db.prepare('SELECT 1 FROM quota_accounts WHERE id = ?').get(candidate)
      return exists ? candidate : null
    } catch {
      return null
    }
  }

  getConversationLinksMap() {
    if (!this.db) return {}
    if (this._linksCache) return {...this._linksCache}
    try {
      const rows = this.db.prepare('SELECT conversation_id, hub_task_id FROM jarvis_hub_conversations').all()
      const map = {}
      for (const r of rows) {
        if (r.conversation_id && r.hub_task_id) map[r.conversation_id] = r.hub_task_id
      }
      this._linksCache = map
      return {...map}
    } catch {
      return {}
    }
  }

  getHubTaskIdForConversation(conversationId) {
    const convId = String(conversationId || '').trim()
    if (!convId || !this.db) return null
    if (this._linksCache && Object.prototype.hasOwnProperty.call(this._linksCache, convId)) {
      return this._linksCache[convId] || null
    }
    const row = this.db.prepare('SELECT hub_task_id FROM jarvis_hub_conversations WHERE conversation_id = ?').get(convId)
    return row?.hub_task_id || null
  }

  listTurnsForConversation(conversationId) {
    const convId = String(conversationId || '').trim()
    if (!convId || !this.db) return []
    const rows = this.db.prepare(`
      SELECT task_json FROM jarvis_tasks
      WHERE external_conversation_id = ?
      ORDER BY seq ASC
    `).all(convId)
    if (rows.length > 0) {
      return rows.map(r => JSON.parse(r.task_json))
    }
    const single = this.db.prepare(`
      SELECT task_json FROM jarvis_tasks
      WHERE task_id = ? AND (external_conversation_id IS NULL OR TRIM(external_conversation_id) = '')
    `).get(convId)
    return single ? [JSON.parse(single.task_json)] : []
  }

  syncByJarvisTaskId(taskId, {isBackfill = false} = {}) {
    if (!this.hubLedger || !this.db || !taskId) return null
    const row = this.db.prepare('SELECT task_json FROM jarvis_tasks WHERE task_id = ?').get(taskId)
    if (!row) return null
    const task = JSON.parse(row.task_json)
    return this.syncConversation(conversationKeyForTask(task), {isBackfill})
  }

  syncConversation(conversationId, {isBackfill = false} = {}) {
    if (!this.hubLedger || !this.db) return null
    const convId = String(conversationId || '').trim()
    if (!convId) return null

    const turns = this.listTurnsForConversation(convId)
    if (turns.length === 0) return null

    const first = turns[0]
    const latest = turns[turns.length - 1]
    const existingMap = this.db.prepare(
      'SELECT hub_task_id, turn_count, last_synced_sig FROM jarvis_hub_conversations WHERE conversation_id = ?'
    ).get(convId)
    const hubTaskId = existingMap?.hub_task_id || randomUUID()

    const {status: hubStatus, pendingQuestion, reviewNote} = mapConversationToHubStatus(turns)
    const assignee = mapJarvisAgentToHubAgent(latest)
    const lead = mapJarvisAgentToHubAgent(first)
    const quotaAccountId = this._resolveQuotaAccountId(assignee)

    const canonicalRoot = this._resolveCanonicalRoot()
    const workspaceDir = path.join(canonicalRoot, 'workspaces', hubTaskId)
    const outputsDir = path.join(workspaceDir, 'outputs')

    const svgsByTurnIndex = new Map()
    const outputArtifactPaths = []
    const seenOutputSet = new Set()
    const registerOutput = rel => {
      if (!seenOutputSet.has(rel)) {
        seenOutputSet.add(rel)
        outputArtifactPaths.push(rel)
      }
    }

    // Collect SVG and other file outputs for every turn in the conversation.
    const extractedSvgPayloads = []
    const extraCopies = []
    turns.forEach((turn, idx) => {
      const turnNo = idx + 1
      const summary = turn.final_result?.summary_markdown || ''
      const svgs = extractSvgBlocks(summary)
      if (svgs.length > 0) {
        const turnSvgRels = []
        for (const svgItem of svgs) {
          const filename = `turn-${turnNo}-svg-${svgItem.index}.svg`
          const rel = `outputs/${filename}`
          turnSvgRels.push(rel)
          registerOutput(rel)
          extractedSvgPayloads.push({
            rel,
            content: svgItem.svgContent,
            jarvisTaskId: turn.task_id
          })
        }
        svgsByTurnIndex.set(turnNo, turnSvgRels)
      }

      if (this.jarvisLedger) {
        const jOutDir = path.join(this.jarvisLedger.taskWorkspaceDir(turn.task_id), 'outputs')
        try {
          if (fs.existsSync(jOutDir)) {
            const entries = fs.readdirSync(jOutDir, {withFileTypes: true})
            for (const entry of entries) {
              if (!entry.isFile()) continue
              const name = sanitizeRelativeFilename(entry.name)
              if (/^turn-\d+-svg-\d+\.svg$/i.test(name)) continue
              const srcFull = path.join(jOutDir, entry.name)
              const st = fs.statSync(srcFull)
              if (!st.isFile() || st.size <= 0 || st.size > MAX_COPY_ARTIFACT_BYTES) continue
              const rel = `outputs/turn-${turnNo}-${name}`
              registerOutput(rel)
              extraCopies.push({srcFull, rel})
            }
          }
        } catch {}
      }
    })

    const artifacts = ['REPLY.md', ...outputArtifactPaths]
    const hasVisualOutput = outputArtifactPaths.some(p => VISUAL_ARTIFACT_RE.test(p))
    const hasSvg = outputArtifactPaths.some(p => p.toLowerCase().endsWith('.svg'))
    const taskType = hasVisualOutput ? 'image' : 'general'

    const syncSig = JSON.stringify({
      v: 2,
      hubStatus,
      turnCount: turns.length,
      latestTaskId: latest.task_id,
      latestStatus: latest.status,
      latestUpdatedAt: latest.updated_at,
      assignee,
      taskType,
      artifacts
    })

    const replyPath = path.join(workspaceDir, 'REPLY.md')
    const hubTaskExists = Boolean(this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(hubTaskId))
    if (existingMap?.last_synced_sig === syncSig && hubTaskExists && fs.existsSync(replyPath)) {
      return {hubTaskId, conversationId: convId, skipped: true, artifacts}
    }

    // Write independent regular files (nlink === 1) into Hub workspace directory.
    fs.mkdirSync(workspaceDir, {recursive: true})
    if (extractedSvgPayloads.length > 0 || extraCopies.length > 0) {
      fs.mkdirSync(outputsDir, {recursive: true})
    }
    for (const item of extractedSvgPayloads) {
      writeIndependentRegularFile(path.join(workspaceDir, item.rel), item.content)
      if (this.jarvisLedger) {
        const jTarget = path.join(this.jarvisLedger.taskWorkspaceDir(item.jarvisTaskId), item.rel)
        try {
          if (!fs.existsSync(jTarget)) {
            writeIndependentRegularFile(jTarget, item.content)
          }
        } catch {}
      }
    }
    for (const copyItem of extraCopies) {
      try {
        const buf = fs.readFileSync(copyItem.srcFull)
        writeIndependentRegularFile(path.join(workspaceDir, copyItem.rel), buf)
      } catch {}
    }

    const replyMarkdown = buildConversationReplyMarkdown({convId, turns, svgsByTurnIndex})
    writeIndependentRegularFile(replyPath, replyMarkdown)
    writeIndependentRegularFile(path.join(workspaceDir, 'PROGRESS.md'), buildConversationProgressMarkdown(turns))

    const representativePrompt = pickRepresentativePrompt(turns)
    const clippedPrompt = representativePrompt.length > 42
      ? `${representativePrompt.slice(0, 42)}…`
      : (representativePrompt || '未命名对话')
    const title = `[Jarvis] ${clippedPrompt}${turns.length > 1 ? `（${turns.length} 轮）` : ''}`
    const descParts = [
      `来源：Jarvis（${friendlySurfaceLabel(latest.source_surface)}） · 会话 ${convId}`,
      `首轮提问：${String(first.original_prompt || '').trim()}`
    ]
    if (turns.length > 1) {
      descParts.push(`最新追问（第 ${turns.length} 轮）：${String(latest.original_prompt || '').trim()}`)
    }
    const description = descParts.join('\n').slice(0, 20000)

    const totalTokens = turns.reduce((sum, t) => {
      return sum + Number(t.quota_usage?.input_tokens || 0) + Number(t.quota_usage?.output_tokens || 0)
    }, 0)

    const specObj = {
      origin: 'jarvis',
      source_tag: 'Jarvis',
      jarvis_conversation_id: convId,
      jarvis_turn_count: turns.length,
      jarvis_surface: latest.source_surface || 'mac',
      latest_jarvis_task_id: latest.task_id,
      has_svg: hasSvg,
      ...(pendingQuestion ? {pending_question: pendingQuestion} : {})
    }

    const createdAt = first.created_at || new Date(this.nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const updatedAt = latest.updated_at || latest.created_at || createdAt

    this.hubLedger.tx(() => {
      if (!hubTaskExists) {
        this.db.prepare(`
          INSERT INTO tasks (
            id, parent_id, title, description, created_by, lead, assignee, status,
            acceptance_criteria, artifacts, log_ref, tokens_used, quota_account_id,
            created_at, updated_at, review_note, reject_count, run_id,
            task_type, spec_json, execution_node
          ) VALUES (?, NULL, ?, ?, 'jarvis', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, NULL, ?, ?, 'mac')
        `).run(
          hubTaskId,
          title,
          description,
          lead,
          assignee,
          hubStatus,
          'Jarvis 对话自动归档（按会话聚合）',
          JSON.stringify(artifacts),
          Math.max(0, Math.trunc(totalTokens)),
          quotaAccountId,
          createdAt,
          updatedAt,
          reviewNote,
          taskType,
          JSON.stringify(specObj)
        )
      } else {
        this.db.prepare(`
          UPDATE tasks
          SET title = ?, description = ?, lead = ?, assignee = ?, status = ?,
              artifacts = ?, tokens_used = ?, quota_account_id = ?,
              updated_at = ?, review_note = ?, task_type = ?, spec_json = ?,
              status_version = status_version + 1
          WHERE id = ?
        `).run(
          title,
          description,
          lead,
          assignee,
          hubStatus,
          JSON.stringify(artifacts),
          Math.max(0, Math.trunc(totalTokens)),
          quotaAccountId,
          updatedAt,
          reviewNote,
          taskType,
          JSON.stringify(specObj),
          hubTaskId
        )
      }

      this.db.prepare(`
        INSERT INTO jarvis_hub_conversations (
          conversation_id, hub_task_id, turn_count, last_synced_sig, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          turn_count = excluded.turn_count,
          last_synced_sig = excluded.last_synced_sig,
          updated_at = excluded.updated_at
      `).run(convId, hubTaskId, turns.length, syncSig, createdAt, updatedAt)

      const updateHubTaskIdStmt = this.db.prepare('UPDATE jarvis_tasks SET hub_task_id = ? WHERE task_id = ?')
      for (const turn of turns) {
        if (turn?.task_id) updateHubTaskIdStmt.run(hubTaskId, turn.task_id)
      }
      if (this._linksCache) {
        this._linksCache[convId] = hubTaskId
      }

      const eventDetail = `第 ${turns.length} 轮（${assignee} · ${friendlyTurnStatus(latest.status)}）：${String(latest.original_prompt || '').replace(/\s+/g, ' ').slice(0, 80)}`
      if (isBackfill) {
        if (!hubTaskExists) {
          this.db.prepare(
            'INSERT INTO task_events(task_id, ts, actor, event, detail) VALUES(?, ?, ?, ?, ?)'
          ).run(hubTaskId, updatedAt, assignee, 'Jarvis 历史回填', eventDetail)
        }
      } else {
        const eventName = !hubTaskExists ? 'Jarvis 创建会话' : `Jarvis ${friendlyTurnStatus(latest.status)}`
        this.hubLedger.event(hubTaskId, assignee, eventName, eventDetail)
      }
    })

    return {
      hubTaskId,
      conversationId: convId,
      skipped: false,
      turnCount: turns.length,
      hubStatus,
      taskType,
      artifacts
    }
  }

  backfillAll() {
    if (!this.hubLedger || !this.db) return {synced: 0, skipped: 0, total: 0}
    const rows = this.db.prepare(`
      SELECT COALESCE(NULLIF(TRIM(external_conversation_id), ''), task_id) AS conv_id
      FROM jarvis_tasks
      GROUP BY conv_id
      ORDER BY MIN(seq) ASC
    `).all()
    let synced = 0
    let skipped = 0
    for (const r of rows) {
      if (!r?.conv_id) continue
      try {
        const res = this.syncConversation(r.conv_id, {isBackfill: true})
        if (res?.skipped) skipped += 1
        else if (res) synced += 1
      } catch {}
    }
    return {synced, skipped, total: rows.length}
  }
}
