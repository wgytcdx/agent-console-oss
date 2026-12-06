import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {now} from './config.mjs'

export const SANDBOX_GATE_AGENTS=new Set([
  'codex','codex-plan','codex-review',
  'whale','dsh',
  'gemini','claude','gemini-plan','claude-plan'
])

export const QUESTION_FILENAMES=['ASK_QUESTION.json','GATE_REQUEST.json']

const ALLOWED_KINDS=new Set(['network_access','repository_access','sandbox_gate','gate_approval','external_query'])

function cleanText(val,maxLen=500) {
  if(typeof val!=='string') return ''
  return val.replace(/\0/g,'').trim().slice(0,maxLen)
}

function normalizeScopes(raw,kind='network_access') {
  if(Array.isArray(raw)) {
    const list=raw.map(x=>cleanText(String(x || ''),60)).filter(Boolean).slice(0,6)
    if(list.length) return list
  }
  if(kind==='repository_access') return ['repository_worktree']
  return ['outbound_network','web_search']
}

function normalizeOptions(raw,{kind='network_access',requestedRepository=''}={}) {
  if(Array.isArray(raw) && raw.length>=2) {
    const mapped=raw.map((item,idx)=>{
      if(typeof item==='string') {
        const lbl=cleanText(item,120)
        return lbl ? {id:idx===0?'approve':'deny',label:lbl,recommended:idx===0} : null
      }
      if(item && typeof item==='object') {
        const lbl=cleanText(item.label || item.title || item.text || '',120)
        const id=cleanText(item.id || item.value || (idx===0?'approve':'deny'),40)
        return lbl ? {id:id || (idx===0?'approve':'deny'),label:lbl,recommended:Boolean(item.recommended ?? idx===0)} : null
      }
      return null
    }).filter(Boolean).slice(0,4)
    if(mapped.length>=2) return mapped
  }
  if(kind==='repository_access') {
    const repoLeaf=requestedRepository ? ` (${path.basename(requestedRepository)})` : ''
    return [
      {id:'approve',label:`通过：绑定目标仓库${repoLeaf}并挂载隔离 Worktree 继续执行（推荐）`,recommended:true},
      {id:'deny',label:'不通过：保持无仓库只读模式继续执行',recommended:false}
    ]
  }
  return [
    {id:'approve',label:'通过：放开外网与检索门禁并继续执行（推荐）',recommended:true},
    {id:'deny',label:'不通过：保持离线安全沙箱继续执行',recommended:false}
  ]
}

export function isNetworkGateApproved(task) {
  const ga=task?.spec?.gate_approval
  return Boolean(ga && typeof ga==='object' && ga.approved===true && ga.allow_network!==false)
}

export function hasPendingGateQuestion(task) {
  const pq=task?.spec?.pending_question
  return Boolean(pq && typeof pq==='object' && pq.status==='pending')
}

export function buildGateQuestionBrief(task) {
  if(!task || task.task_type==='image' || task.task_type==='video') return ''
  const ga=task.spec?.gate_approval
  if(ga && typeof ga==='object') {
    if(ga.approved===true) {
      const lines=['## 管理员门禁裁决（ask_question 已通过）','']
      if(ga.allow_repository) {
        lines.push(`- **仓库挂载授权**：已批准绑定仓库 \`${cleanText(String(ga.allow_repository),300)}\` 并挂载当前隔离 Git Worktree`)
      }
      if(ga.allow_network!==false) {
        lines.push('- **外网与检索门禁**：已批准放开（允许访问外网、DNS/HTTPS 与在线检索工具；文件系统写入仍严格限制在当前任务工作区与仓库内）')
      }
      lines.push(`- **管理员批注**：${cleanText(ga.note,400) || (ga.allow_repository && ga.allow_network===false ? '已授权挂载隔离 Git Worktree，请直接在当前隔离工作区完成代码实施与校验' : '允许按已批准门禁范围完成本任务')}`)
      lines.push('- **执行要求**：请直接利用已放行的权限完成实施、测试与最终交付，切勿再次重复写入同类 `ASK_QUESTION.json`。')
      return lines.join('\n')
    }
    if(ga.approved===false) {
      return [
        '## 管理员门禁裁决（ask_question 未通过）',
        '',
        '- **沙箱门禁状态**：管理员选择不通过（继续保持当前默认安全沙箱边界）',
        `- **管理员批注**：${cleanText(ga.note,400) || '请保持当前安全沙箱边界，仅基于本地已有代码、文档或离线上下文完成交付，并明确标注边界'}`,
        '- **执行要求**：严禁再次写入 `ASK_QUESTION.json` 重复申请门禁，请直接在当前沙箱边界内完成最终交付并输出 `REPLY.md`。'
      ].join('\n')
    }
  }
  if(!SANDBOX_GATE_AGENTS.has(task.assignee || '')) return ''
  const lines=[
    '## 沙箱外网/仓库门禁与 `ask_question` 申请机制',
    '',
    '- 当前默认运行在安全离线沙箱中（禁止访问外网与在线网页检索）。',
    '- 若本任务可基于当前工作区、已挂载仓库或离线知识完成，请直接正常执行交付，**不要发起任何多余提问**。',
    '- 若你确认本任务**必须联网检索实时资讯、访问外部网页/API 或查询外部在线文档**才能真实完成（严禁编造外部检索结果）：',
    '  请在当前目录或任务工作区写入 `ASK_QUESTION.json` 文件后立即正常结束本轮运行，由管理员确认是否放开门禁：',
    '```json',
    '{',
    '  "kind": "network_access",',
    '  "question": "本任务需要联网检索外部资料，是否允许放开沙箱外网与检索门禁？",',
    '  "reason": "简要说明需要检索的具体主题、接口或目标域名",',
    '  "requested_scope": ["outbound_network", "web_search"],',
    '  "options": [',
    '    {"id": "approve", "label": "通过：放开外网与检索门禁并继续执行（推荐）"},',
    '    {"id": "deny", "label": "不通过：保持离线沙箱继续执行"}',
    '  ]',
    '}',
    '```'
  ]
  if(!task.repository && task.task_type==='general') {
    lines.push(
      '- 若本任务当前**未绑定 Git 仓库**（工作区无隔离 `repository/` Worktree），而你核实需求必须修改本机某个 Git 仓库源码（**严禁越界直接修改运行中的主仓库**）：',
      '  请在工作区写入 `ASK_QUESTION.json`（将 `"kind"` 设为 `"repository_access"`，并填写 `"requested_repository": "<目标仓库绝对路径>"`、`"question"` 与 `"reason"`）后立即结束本轮运行；管理员点击「通过」后 Hub 将自动绑定该仓库、挂载隔离 Git Worktree 并续跑。'
    )
  }
  return lines.join('\n')
}

function parseCandidateJson(rawText) {
  const txt=String(rawText || '').trim()
  if(!txt) return null
  try {
    const obj=JSON.parse(txt)
    if(obj && typeof obj==='object' && !Array.isArray(obj)) return obj
  } catch {}
  return null
}

function parseInlineMarkerFromReply(replyText) {
  const src=String(replyText || '')
  if(!src) return null
  // Support explicit [ASK_QUESTION] {...} or ```ask_question {...}``` blocks
  const blockMatch=src.match(/```(?:ask_question|gate_request)\s*\n([\s\S]*?)\n```/i)
    || src.match(/\[ASK_QUESTION\]\s*(\{[\s\S]*?\})/i)
  if(blockMatch?.[1]) {
    const parsed=parseCandidateJson(blockMatch[1])
    if(parsed) return parsed
  }
  const unwrapped=src.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/,'$1').trim()
  if(unwrapped.startsWith('{') && unwrapped.endsWith('}')) {
    const parsed=parseCandidateJson(unwrapped)
    if(parsed && ALLOWED_KINDS.has(String(parsed.kind || '')) && typeof parsed.question==='string') {
      return parsed
    }
  }
  return null
}

export function extractPendingGateQuestion({task,workspace,worktreePath=null,replyText='',clean=x=>x}={}) {
  const dirs=[workspace,worktreePath].filter((d,idx,arr)=>Boolean(d) && arr.indexOf(d)===idx)
  let rawObj=null
  for(const dir of dirs) {
    for(const fname of QUESTION_FILENAMES) {
      const full=path.join(dir,fname)
      try {
        const st=fs.lstatSync(full)
        if(!st.isFile() || st.isSymbolicLink() || st.size>128*1024) continue
        const content=fs.readFileSync(full,'utf8')
        const parsed=parseCandidateJson(content)
        // Always remove raw trigger file so worktree stays clean & subsequent runs never re-trigger stale requests
        try {fs.unlinkSync(full)} catch {}
        if(!rawObj && parsed) rawObj=parsed
      } catch {}
    }
  }
  if(!rawObj) {
    let replySrc=replyText
    if(!replySrc && workspace) {
      try {
        const rp=path.join(workspace,'REPLY.md')
        if(fs.existsSync(rp)) replySrc=fs.readFileSync(rp,'utf8')
      } catch {}
    }
    rawObj=parseInlineMarkerFromReply(replySrc)
  }
  if(!rawObj || typeof rawObj!=='object') return null

  // Prevent infinite loop if administrator has already explicitly denied gate relaxation on this task
  if(task?.spec?.gate_approval?.approved===false) {
    return null
  }

  const kind=ALLOWED_KINDS.has(String(rawObj.kind || '')) ? String(rawObj.kind) : (rawObj.requested_repository ? 'repository_access' : 'network_access')
  const requestedRepository=cleanText(String(rawObj.requested_repository || rawObj.repository || ''),400)
  const question=cleanText(clean(String(rawObj.question || rawObj.title || '')),240)
    || (kind==='repository_access'
      ? `执行者申请绑定仓库${requestedRepository ? ' '+path.basename(requestedRepository) : ''}并挂载隔离 Worktree，是否通过？`
      : '执行者申请放开沙箱外网与检索门禁，是否通过？')
  const reason=cleanText(clean(String(rawObj.reason || rawObj.detail || rawObj.why || '')),600)
    || (kind==='repository_access'
      ? '当前任务需要修改目标 Git 仓库代码，需绑定仓库以挂载隔离 Git Worktree'
      : '当前任务涉及外部信息检索或在线接口访问，默认安全沙箱无法连接外网')
  const normalized={
    id:randomUUID(),
    status:'pending',
    kind,
    question,
    reason,
    ...(requestedRepository ? {requested_repository:requestedRepository} : {}),
    requested_scope:normalizeScopes(rawObj.requested_scope || rawObj.scope,kind),
    options:normalizeOptions(rawObj.options,{kind,requestedRepository}),
    asked_by:task?.assignee || 'executor',
    asked_at:now()
  }

  if(workspace) {
    try {
      fs.mkdirSync(workspace,{recursive:true,mode:0o700})
      fs.writeFileSync(
        path.join(workspace,'.gate-question.json'),
        JSON.stringify(normalized,null,2)+'\n',
        {mode:0o600}
      )
    } catch {}
  }
  return normalized
}

export function formatQuestionAnswerMarkdown(question,approval) {
  const approved=approval?.approved===true
  const isRepo=question?.kind==='repository_access' || Boolean(approval?.allow_repository)
  const lines=[
    '# 沙箱门禁问答裁决记录（QUESTION_ANSWER）',
    '',
    `- **裁决结果**：${approved ? (isRepo ? `✓ 通过（已授权绑定仓库 ${approval?.allow_repository || question?.requested_repository || ''} 并挂载隔离 Worktree）` : '✓ 通过（允许放开外网与检索门禁）') : '✕ 不通过（保持当前默认安全沙箱）'}`,
    `- **裁决人**：${approval?.decided_by || 'admin'}`,
    `- **裁决时间**：${approval?.decided_at || now()}`,
    ...(question?.question ? [`- **原提问**：${question.question}`] : []),
    ...(question?.reason ? [`- **申请原因**：${question.reason}`] : []),
    `- **管理员说明**：${approval?.note || (approved ? (isRepo ? '同意绑定目标仓库并在隔离 Worktree 内继续执行' : '同意放开外网与检索能力继续执行任务') : '不同意放开门禁，请在当前沙箱范围内完成任务')}`,
    ''
  ]
  return lines.join('\n')
}
