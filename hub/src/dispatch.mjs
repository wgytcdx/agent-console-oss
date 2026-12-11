import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {randomUUID} from 'node:crypto'
import {now,root,fail,dshBudget} from './config.mjs'
import {explainReviewStatusBlock,field,IGNORED_ARTIFACT_DIRS,isGenerativeMediaTask,isIgnoredArtifactPath,taskScope} from './ledger.mjs'
import {quotaStatus} from './quota.mjs'
import {MagpieSource,accountId} from './magpie-sync.mjs'
import {rankRoutes} from './routing-policy.mjs'
import {applyDailyQuarantine,clearDailyQuarantine,ensureQuarantineTable,listTodayQuarantined,recordRouteFailure} from './daily-quarantine.mjs'
import {loadQuotaPolicy} from './quota-policy.mjs'
import {isScannedProject} from './projects.mjs'
import {Gateway} from './gateway.mjs'
import {taskBudget} from './task-budget.mjs'
import {dshAvailable,dshRun} from './adapters/dsh-run.mjs'
import {codexAvailable,codexFreeRoute,codexRun} from './adapters/codex-run.mjs'
import {directOpenaiRun,resolveDirectProviderConfig} from './adapters/direct-openai.mjs'
import {runCustomCliAgent,runCustomOpenaiAgent,triggerCustomWebhookAgent} from './plugin-registry.mjs'
import {dotAvailable,dotConsoleBrief,dotDefaultModel,dotRun,readDotDesktopCatalog} from './adapters/dot.mjs'
import {agyAvailable,agyModels,agyRun,buildAgyAuthStatus,createAgyAuthHealth} from './adapters/agy.mjs'
import {grokAvailable,grokModel,grokModels,grokRun} from './adapters/grok.mjs'
import {cloudbaseImageAvailable,cloudbaseImageRun,defaultImageModel} from './adapters/cloudbase-image.mjs'
import {bailianImageAvailable,bailianImageRun,normalizeBailianImageModel,probeBailianSession} from './adapters/bailian-image.mjs'
import {isAliceBrowserOnlySpec} from './external-assets.mjs'
import {hasVerifiedAliceMediaFiles,MEDIA_DELIVERABLE_RE,requiresAliceMediaDeliverable} from './alice.mjs'
import {evaluateTaskImages,listTaskEvaluations} from './image-eval.mjs'
import * as outputMod from './output.mjs'
const {buildTaskArtifactManifest,resolveTaskFileCandidate}=outputMod
import {buildRemoteRepository, buildRemoteRepositoryAsync} from './remote-repository.mjs'
import {buildWorkspaceBaselineBrief,consolidateWorktree,diffWorktree,prepareTaskWorktree,rejectWorktree,repository,snapshotSourceUncommitted,snapshotWorktreeProgress,worktree,worktreeArtifacts} from './worktree.mjs'
import {isRemoteGitUrl,isWindowsAbsPath,NodeManager,projectNodeCompatibility,winAgentBlockReason} from './nodes.mjs'
import {patchTaskReleaseSpec,registerPackagedDeliverables,releaseTarget} from './self-iterate.mjs'
import {buildGateQuestionBrief,extractPendingGateQuestion,formatQuestionAnswerMarkdown,hasPendingGateQuestion} from './gate-question.mjs'
import {buildCrossWorkspaceRefsBrief,extractCrossWorkspaceRefs,materializeCrossWorkspaceRefs} from './workspace-refs.mjs'
import {buildTaskInputFilesBrief,collectRemoteInputAttachments} from './input-attachments.mjs'
import {BREAKER_CATEGORIES} from './failure-taxonomy.mjs'
import {computeOpsBadge,settledViewSpecStamp,taskUiSmoke} from './ops-badge.mjs'
export {computeOpsBadge,settledViewSpecStamp} from './ops-badge.mjs'
import {buildWatchdogReport,evaluateTaskWatchdog,resolveWatchdogThresholds} from './task-watchdog.mjs'
export {buildWatchdogReport,evaluateTaskWatchdog,resolveWatchdogThresholds} from './task-watchdog.mjs'

export function parseRemoteTokensHint(text) {
  const clean=String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g,'')
  if(!clean.trim()) return null
  const toInt=raw=>{
    const n=Number(String(raw || '').replaceAll(',','').trim())
    return Number.isSafeInteger(n) && n>=0 ? n : null
  }
  let lastCodex=null
  const codexRe=/tokens used\s*[:=]?\s*(?:\r?\n\s*)?(\d[\d,]*)/gi
  let m
  while((m=codexRe.exec(clean))!==null) {
    const n=toInt(m[1])
    if(n!==null) lastCodex=n
  }
  if(lastCodex!==null) return lastCodex

  let lastTotal=null
  const totalRe=/["']?total[_\s-]?tokens["']?\s*[:=]\s*["']?(\d[\d,]*)["']?/gi
  while((m=totalRe.exec(clean))!==null) {
    const n=toInt(m[1])
    if(n!==null) lastTotal=n
  }
  if(lastTotal!==null) return lastTotal

  let sumPairs=0, pairCount=0
  const pairRe=/"input_tokens"\s*:\s*(\d+)[^}\n]{0,200}?"output_tokens"\s*:\s*(\d+)|"output_tokens"\s*:\s*(\d+)[^}\n]{0,200}?"input_tokens"\s*:\s*(\d+)/gi
  while((m=pairRe.exec(clean))!==null) {
    const a=toInt(m[1] ?? m[3]), b=toInt(m[2] ?? m[4])
    if(a!==null && b!==null) {
      sumPairs+=a+b
      pairCount++
    }
  }
  return pairCount>0 ? sumPairs : null
}

function backfillRemoteTokensFromLog(hubRoot,taskId) {
  try {
    const logfile=path.join(hubRoot,'logs',`${taskId}.log`)
    if(!fs.existsSync(logfile)) return null
    const st=fs.statSync(logfile)
    const maxRead=256*1024
    const fd=fs.openSync(logfile,'r')
    try {
      const len=Math.min(st.size,maxRead)
      const buf=Buffer.allocUnsafe(len)
      fs.readSync(fd,buf,0,len,Math.max(0,st.size-len))
      return parseRemoteTokensHint(buf.toString('utf8'))
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

export const REMOTE_CONVERGENCE_DEFAULTS={
  missingGraceMs:15_000,
  lostTimeoutMs:120_000,
  ceilingGraceMs:60_000,
  silenceProbeMs:300_000,
  reservedTimeoutMs:180_000
}

function putBounded(map,key,value,max=512) {
  if(map.has(key)) map.delete(key)
  else while(map.size>=max) map.delete(map.keys().next().value)
  map.set(key,value)
  return value
}

function queryInChunks(db,buildSql,ids,chunkSize=400) {
  if(!ids || !ids.length) return []
  if(ids.length<=chunkSize) {
    const ph=ids.map(()=>'?').join(',')
    return db.prepare(buildSql(ph)).all(...ids)
  }
  const out=[]
  for(let i=0;i<ids.length;i+=chunkSize) {
    const slice=ids.slice(i,i+chunkSize)
    const ph=slice.map(()=>'?').join(',')
    out.push(...db.prepare(buildSql(ph)).all(...slice))
  }
  return out
}

function settledViewKey(task,link=null,opt=null,collabRecords=null,tasksById=null) {
  if(task.run_id || !['已通过','已打回'].includes(task.status)) return null
  if(!link && (opt?.blind || opt?.review)) {
    const recs=collabRecords || []
    const jobStamp=[]
    for(const r of recs) {
      const j=tasksById?.get(r.job_id) || null
      if(!j || j.run_id || !['已通过','已打回'].includes(j.status)) return null
      jobStamp.push([r.kind,r.round,j.id,j.status,j.status_version,j.updated_at,j.artifacts])
    }
    return JSON.stringify([
      task.status_version,task.updated_at,task.worktree_path,task.artifacts,
      settledViewSpecStamp(task.spec),
      opt.blind,opt.review,opt.blind_sides,opt.resolution_digest,opt.resolution_note,
      jobStamp
    ])
  }
  return JSON.stringify([task.status_version,task.updated_at,task.worktree_path,task.artifacts,
    settledViewSpecStamp(task.spec)])
}

export function redact(text,cfg) {
  let result=String(text)
  for(const value of [
    cfg?.token,cfg?.readOnlyToken,cfg?.dotToken,cfg?.gemini?.apiKey,cfg?.directProvider?.apiKey,
    process.env.AGENT_CONSOLE_OPENAI_API_KEY,process.env.OPENAI_API_KEY
  ].filter(Boolean)) result=result.replaceAll(value,'[已隐藏]')
  return result.replace(/\bBearer\s+\S+/gi,'[已隐藏]')
    .replace(/\bsk-[A-Za-z0-9_-]+/gi,'[已隐藏]')
    .replace(/\b(eyJ[A-Za-z0-9._-]+|AIza[\w-]{20,}|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+)\b/g,'[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,'$1[已隐藏]')
}
function files(base,sub='') {
  const dir=path.join(base,sub)
  if(!fs.existsSync(dir)) return []
  const out=[]
  for(const e of fs.readdirSync(dir,{withFileTypes:true})) {
    const rel=sub ? `${sub}/${e.name}` : e.name
    if(e.isDirectory() && !IGNORED_ARTIFACT_DIRS.has(e.name)) out.push(...files(base,rel))
    if(e.isFile() && !isIgnoredArtifactPath(rel)) out.push(rel)
  }
  return out.sort()
}
const roleOf=agent=>['dsh','whale'].includes(agent)?'dsh':
  agent==='dot'?'dot':
  ['gemini','gemini-plan'].includes(agent)?'gemini':
  ['claude','claude-plan'].includes(agent)?'claude':'codex'
const quotaQueueCodes=new Set(['BLOCKED_WINDOW_PROTECTION','STALE_QUOTA','UNKNOWN_QUOTA','BLOCKED_UNVERIFIED_QUOTA'])
const approvedFree=new Set(['codearts','raccoon','workbuddy','minimax-code','aws-quick','atomcode',
  'our-free-model','opencode-zen-free','zhipu','zhipu-2'])
const codexAgents=new Set(['codex','codex-plan','codex-review'])
const agyAgents=new Set(['gemini','claude','gemini-plan','claude-plan'])
const planAgents=new Set(['codex-plan','codex-review','gemini-plan','claude-plan'])
export const LIFECYCLE_DOC_FILENAME='TASK_LIFECYCLE.md'

export function hasLifecycleDoc(repoOrDir,{executionNode='mac'}={}) {
  const raw=typeof repoOrDir==='string' ? repoOrDir.trim() : ''
  if(!raw) return false
  try {
    if(fs.existsSync(path.join(raw,LIFECYCLE_DOC_FILENAME))) return true
  } catch {}
  if(executionNode==='win' && /(?:^|[\\/])agent-console(?:\.git)?$/i.test(raw.replace(/[\\/]+$/,''))) {
    return true
  }
  return false
}

export function buildLifecycleDocBrief(task,{targetDir=null}={}) {
  if(!task || task.task_type==='image' || task.task_type==='video') return ''
  const nodeId=task.execution_node || 'mac'
  const matched=(targetDir && hasLifecycleDoc(targetDir,{executionNode:nodeId})) ||
    hasLifecycleDoc(task.repository,{executionNode:nodeId})
  if(!matched) return ''
  if(planAgents.has(task.assignee || '')) {
    return [
      `## 全流程全景文档必读与同步更新要求（\`${LIFECYCLE_DOC_FILENAME}\`）`,
      '',
      `- **方案设计 / 审查前（先查看）**：请先阅读仓库根目录下的 \`${LIFECYCLE_DOC_FILENAME}\`，掌握从新建任务、派单门禁、沙箱执行、协作二审、验收到编译发布的全部参与方（含默认模型）与分支规则。`,
      `- **变更同步核对**：若本任务涉及调整 \`${LIFECYCLE_DOC_FILENAME}\` 包含的任何流程链路、状态机、参与方/默认模型、策略开关、门禁分支或编译发布逻辑，必须在方案或审查结论中明确要求同步更新 \`${LIFECYCLE_DOC_FILENAME}\`。`
    ].join('\n')
  }
  return [
    `## 全流程全景文档必读与同步更新要求（\`${LIFECYCLE_DOC_FILENAME}\`）`,
    '',
    `- **开发前（先查看）**：动手编码前请先查看仓库根目录下的 \`${LIFECYCLE_DOC_FILENAME}\`，对齐现有任务全流程链路、参与方（含默认模型）与各分支门禁。`,
    `- **开发后（再确认并更新）**：完成开发后、提交交付前，请再次确认本轮改动是否调整到 \`${LIFECYCLE_DOC_FILENAME}\` 中包含的流程链路、状态流转、参与方/默认模型、阈值开关、门禁分支或编译发布规则；若包含，必须同步更新 \`${LIFECYCLE_DOC_FILENAME}\`（含表格与思维导图），确保该文档始终为最新。`
  ].join('\n')
}

const UNINSPECTED_SOURCE_PATTERNS=[
  [/交付状态\s*[：:]\s*(?:仓库|源码|代码仓|工作区|目录)?读取受阻/i,'报告声明仓库读取受阻'],
  [/当前源码发现、版本和行号均未核实/i,'源码发现、版本与行号均未核实'],
  [/\|\s*版本、分支、提交及工作区差异\s*\|\s*未读取\s*\|/i,'Git 基线与源码均未读取'],
  [/(?:当前实际行为|源码文件及行号)[^。\n]{0,40}均未读取/i,'实际行为与源码行号均未读取'],
  [/(?:由于|因)[^。\n]{0,45}(?:沙箱|权限|只读访问)[^。\n]{0,35}(?:受阻|失败|拒绝|not permitted)[^。\n]{0,45}(?:无法|未能)(?:完成[^。\n]{0,16}核对|读取|打开|查看)/i,'沙箱或权限受阻导致未能读取源码'],
  [/(?:两次|多次|所有)?(?:只读)?命令均在沙箱初始化阶段失败/i,'只读命令在沙箱阶段失败，未读源码'],
  [/(?:无法|未能)(?:打开|读取|访问)(?:当前)?(?:仓库|源码|代码仓)[^。\n]{0,45}(?:仅提供|只提供|先给出)(?:独立覆盖矩阵|走查清单|覆盖矩阵|检查清单|通用故障假设)/i,'未能读取源码，仅产出未核实清单'],
  [/当前(?:矩阵|清单)[^。\n]{0,30}不能作为项目缺陷或验收结论/i,'报告自述仅为未核实清单、不可作为验收结论']
]

export function detectUninspectedSourceReport(rawText) {
  const cleaned=String(rawText || '')
    .replace(/```[\s\S]*?```/g,' ')
    .replace(/`[^`\n]+`/g,' ')
  if(!cleaned.trim()) return null
  for(const [re,label] of UNINSPECTED_SOURCE_PATTERNS) {
    if(re.test(cleaned)) return label
  }
  return null
}

function requiresSourceInspectionFor(ctx,task,batchCtx=null) {
  if(!task?.repository || task.task_type==='image' || task.task_type==='video') return false
  if(task.spec?.delivery_requires_diff===true) return false
  const kids=batchCtx?.childrenByParent
    ? (batchCtx.childrenByParent.get(task.id) || [])
    : (ctx?.ledger ? ctx.ledger.children(task.id) : [])
  if(kids.length>0) return false
  if(task.spec?.require_source_inspection===true) return true
  if(planAgents.has(task.assignee || '')) return true
  const link=ctx?.collaboration?.link?.(task.id,batchCtx)
  if(link?.kind?.startsWith('plan-')) return true
  if(!task.worktree_path && /走查|边界扫描|源码核对|审计|TASK_LIFECYCLE/i.test(`${task.title || ''}\n${task.description || ''}`)) {
    return true
  }
  return false
}

function sourceInspectionBlockFor(ctx,task,_artifacts=null,batchCtx=null) {
  if(!requiresSourceInspectionFor(ctx,task,batchCtx) || !ctx?.root) return null
  const workspace=path.join(ctx.root,'workspaces',task.id)
  const replyPath=path.join(workspace,'REPLY.md')
  try {
    let st
    try {st=fs.lstatSync(replyPath)} catch {return null}
    if(!st.isFile() || st.isSymbolicLink()) return '源码走查门禁拦截：REPLY.md 文件形态异常，禁止进入待验收'
    const canCache=Boolean(ctx.sourceCheckCache && !task.run_id && ['待验收','已通过','已打回'].includes(task.status))
    const cacheKey=canCache ? `${task.id}:${st.mtimeMs}:${st.size}:${st.ino}` : null
    if(cacheKey && ctx.sourceCheckCache.has(cacheKey)) return ctx.sourceCheckCache.get(cacheKey)
    const store=val=>cacheKey ? putBounded(ctx.sourceCheckCache,cacheKey,val,512) : val
    const fd=fs.openSync(replyPath,'r')
    let text=''
    try {
      const cap=Math.min(st.size,256*1024)
      const buf=Buffer.allocUnsafe(cap)
      const n=fs.readSync(fd,buf,0,cap,0)
      text=buf.subarray(0,n).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
    if(!text.trim()) {
      return store('源码走查门禁拦截：REPLY.md 内容为空，未包含任何源码核实结论，禁止作为已完成走查进入待验收')
    }
    const unverifiedReason=detectUninspectedSourceReport(text)
    if(unverifiedReason) {
      return store(`源码走查门禁拦截：${unverifiedReason}，报告未查到仓库源码，不能把它当成走查完成（已退回待重跑）`)
    }
    return store(null)
  } catch {
    return null
  }
}

const AGENT_DISPLAY_NAMES={
  alice:'远端协同',
  whale:'DSH',
  dsh:'DSH',
  codex:'Codex',
  dot:'本机 Codex',
  'codex-plan':'Codex(方案)',
  'codex-review':'Codex(审查)',
  gemini:'Gemini',
  'gemini-plan':'Gemini(方案)',
  claude:'Claude(Anti)',
  'claude-plan':'Claude(方案)',
  grok:'Grok',
  'cloudbase-image':'CloudBase 混元'
}
function agentDisplayName(id) {
  return AGENT_DISPLAY_NAMES[id] || id || '执行器'
}
function formatRouteModel(provider,model) {
  const m=String(model || '').trim()
  const p=String(provider || '').trim()
  if(!m) return ''
  if(!p || m.startsWith(p+'/')) return m
  return `${p}/${m}`
}

function specMatchesAssignee(spec,assignee) {
  if(!spec || typeof spec!=='object') return false
  const rawProv=String(spec.target_provider || (spec.channel==='bailian-expiring' ? 'bailian' : '')).trim()
  const assetId=String(spec.target_asset_id || '').trim()
  if(!rawProv && !assetId && !spec.target_model && !spec.target_name) return false
  if(assignee==='alice') return !rawProv || rawProv==='remote-collab' || rawProv==='alice' || assetId.startsWith('alice-') || assetId.startsWith('kaggle-')
  if(assignee==='cloudbase-image') return (!rawProv || rawProv==='cloudbase') && (!assetId || assetId.startsWith('cloudbase-'))
  if(agyAgents.has(assignee)) return (!rawProv || rawProv==='antigravity') && (!assetId || assetId.startsWith('google-'))
  if(assignee==='whale' || assignee==='dsh') {
    if(['remote-collab','alice','antigravity','cloudbase'].includes(rawProv)) return false
    if(assetId.startsWith('alice-') || assetId.startsWith('cloudbase-') || assetId.startsWith('google-')) return false
    return true
  }
  return false
}
const codexGuard='codex_guard_pending'
const agyGuard='agy_guard_pending'
const success=row=>Number.isInteger(row.status) && row.status>=200 && row.status<300
const metered=row=>[row.input,row.output,row.cacheRead,row.cacheWrite,row.usd,row.credits].some(value=>value>0)
const legacyCaseAccountId=(provider,account)=>createHash('sha256').update(JSON.stringify([provider,account])).digest('hex').slice(0,16)
const sameAccount=(provider,observed,expectedId)=>{
  if(!observed || !expectedId) return true
  return accountId(provider,observed)===expectedId || legacyCaseAccountId(provider,observed)===expectedId
}
const outsideScope=(row,run)=>
  run.provider!=='auto' && ((row.provider && row.provider!==run.provider) || (row.model && row.model!==run.model) ||
  !sameAccount(row.provider,row.account,run.account))
const noChargeFailure=row=>!success(row) && !metered(row) &&
  (row.rejected===true || (row.input===0 && row.output===0 && (row.status===429 ||
    (row.usd===0 && row.status>=400 && row.status<600 && row.status!==499))))

function poolOf(assignee) {
  if(!assignee || assignee==='alice') return null
  if(agyAgents.has(assignee)) return 'antigravity'
  if(codexAgents.has(assignee)) return 'codex'
  if(assignee==='dot') return 'dot'
  if(assignee==='grok') return 'grok'
  if(assignee==='cloudbase-image') return 'cloudbase-image'
  if(assignee==='dsh' || assignee==='whale') return 'dsh'
  return 'other'
}

function auditRun(run,rows) {
  const requests=new Set(rows.map(row=>row.requestId).filter(Boolean))
  const distinct=requests.size===rows.length || (rows.length===1 && noChargeFailure(rows[0]))
  const scoped=rows.filter(row=>!row.rejected && !outsideScope(row,run) && row.provider && row.model &&
    (!run.account || row.account) && (!row.nativeSession || row.nativeSession===run.session_id))
  const observed=scoped.filter(row=>Number.isSafeInteger(row.input) && Number.isSafeInteger(row.output) &&
    (success(row) || metered(row) || noChargeFailure(row)))
  const complete=rows.length>0 && distinct && rows.length===run.request_count &&
    rows.every(row=>(row.rejected && noChargeFailure(row)) || (scoped.includes(row) &&
      (noChargeFailure(row) || (success(row) && observed.includes(row)))))
  const tokens=observed.length && Number.isSafeInteger(tokensSum(observed)) ? tokensSum(observed) : null
  return {complete,allFailed:rows.every(noChargeFailure),hasSuccess:scoped.some(success),
    tokens,
    usd:complete && rows.every(row=>row.usd!=null || noChargeFailure(row)) ? rows.reduce((sum,row)=>sum+(row.usd ?? 0),0) : null}
}
function tokensSum(rows) {return rows.reduce((sum,row)=>sum+row.input+row.output,0)}

const ruleLabel=rule=>({
  EARLIEST_ACTIVE_BATCH:'临期批次优先',
  SUBSCRIPTION_UPGRADE:'充裕窗口升档',
  ROLE_BASELINE:'常规健康基线',
  MAGPIE_AUTO_GROUP_DELEGATED:'Magpie 路由组自动调度',
  BALANCE_GUARD_NO_UPGRADE:'余额上限保护',
  WINDOW_PROTECTION:'短窗<20%保护',
  STALE_QUOTA:'额度读数陈旧',
  UNKNOWN_QUOTA:'额度未知',
  BALANCE_CONFIRMATION_REQUIRED:'低于$5需人工确认',
  ADMISSION_OR_HEALTH_FAILED:'未准入或限流冷却中',
  DAILY_RATE_LIMIT_QUARANTINE:'今日限流/报错已自动避让',
  BLOCKED_DAILY_QUARANTINE:'今日可用线路均已避让',
  AGY_CLI_MISSING:'Antigravity CLI 缺失',
  AGY_AUTH_UNREADY:'Antigravity 未登录',
  AGY_ACCOUNT_MISMATCH:'Antigravity 登录账号不匹配',
  AGY_AUTH_INCOMPATIBLE:'Antigravity 认证检查不兼容／无法验证',
  AGY_AUTH_TIMEOUT:'Antigravity 认证检查超时',
  LOCAL_CLI_GATE:'本机 CLI 核验门禁',
  LOCAL_GATE_NO_WINDOWS:'本机核验放行（无额度窗口）',
  MAGPIE_SNAPSHOT_UNVERIFIED:'Magpie 快照未核实',
  MAGPIE_FALLBACK_LOCAL:'Magpie 未核实，降级本机 CLI 核验放行',
  CODEX_CLI_UNAVAILABLE:'本机 Codex CLI 未就绪'
})[rule] || rule

function summarizeRouteDecision(route,ranked) {
  if(route) {
    const traces=(ranked?.traces || []).filter(t=>t.provider===route.provider && t.model===route.model)
    const hit=traces.find(t=>t.priority===5) || traces.find(t=>t.priority===4)
    const reason=hit ? ruleLabel(hit.rule) : '门禁核验通过'
    const count=ranked?.candidates?.length || 1
    return `${route.provider}/${route.model}（${reason}${count>1?` · 备选 ${count} 条`:''}）`
  }
  const byProvider=new Map()
  for(const t of (ranked?.traces || [])) {
    if(['VERIFIED_ALLOWLIST_AND_QUOTA','ADMITTED_AND_HEALTHY','WINDOWS_VERIFIED','ROLE_BASELINE','UPGRADE_CANDIDATE'].includes(t.rule)) continue
    if(!byProvider.has(t.provider)) byProvider.set(t.provider,t.rule)
  }
  const reasons=[...byProvider.entries()].slice(0,5).map(([p,r])=>`${p}:${r}(${ruleLabel(r)})`).join('，')
  return `${ranked?.code || 'BLOCKED'}${reasons ? ' · '+reasons : ''}`
}

export class Dispatcher {
  constructor(ledger,cfg,progress=()=>{},services={}) {
    this.ledger=ledger
    ensureQuarantineTable(ledger.db)
    this.cfg=cfg
    this.progress=progress
    this.jobs=new Map()
    this.remoteJobs=new Map()
    this.taskHeartbeats=new Map()
    this._watchdogClock=typeof services.clock==='function' ? ()=>services.clock() : ()=>Date.now()
    this.stopIntents=new Map()
    this.remoteConvergence={
      ...REMOTE_CONVERGENCE_DEFAULTS,
      ...(cfg?.nodes?.remoteConvergence && typeof cfg.nodes.remoteConvergence==='object' ? cfg.nodes.remoteConvergence : {}),
      ...(services.remoteConvergence && typeof services.remoteConvergence==='object' ? services.remoteConvergence : {})
    }
    this.reconcilingRemote=null
    this.root=services.root || ledger?.root || root
    this.directConfig=()=>resolveDirectProviderConfig(this.cfg)
    this.source=services.source || new MagpieSource(undefined,undefined,{
      magpieEnabled:cfg?.magpie?.enabled!==false,
      gatewayUrl:cfg?.magpie?.url || '',
      agyAccount:cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || '',
      agyPlan:cfg?.phase2?.agyPlan || 'Google AI Ultra(20x)',
      agyProxy:cfg?.phase2?.agyProxy || null,
      directProvider:()=>this.directConfig()
    })
    this.gateway=services.gateway || new Gateway()
    this.anomalyNotify=services.anomalyNotify || null
    this.onRunFinished=services.onRunFinished || null
    this.onTaskApprovedHook=services.onTaskApprovedHook || null
    // 空交付与未读源码门禁：在 ledger.finish 结算 funnel 注入核验，覆盖全部执行器完成路径
    ledger.deliveryGate=(task,artifacts)=>this.emptyDeliveryBlock(task,artifacts)
    // 结算钩子：失败分类已由 ledger.finish 记录入 task_failures；此处只驱动断路器状态机
    // （断路器默认关，关闭时 noteSettled 直接返回，零行为足迹）
    this.breakers=new Map()
    ledger.settleHook=(task,outcome)=>this.noteSettled(task,outcome)
    const codexExecutor=services.codexExecutor || codexRun
    const agyExecutor=services.agyExecutor || agyRun
    this.hasCustomAgy=Boolean(services.agyExecutor || services.agyRoute)
    this.hasCustomDshExecutor=Boolean(services.executor)
    this.approxExecutors=new Set(['grok','cloudbase-image',...(services.approxExecutors || [])])
    this.executors={
      dsh:services.executor || dshRun,
      whale:services.executor || dshRun,
      codex:codexExecutor,
      dot:services.dotExecutor || dotRun,
      'codex-plan':codexExecutor,
      'codex-review':codexExecutor,
      gemini:agyExecutor,
      claude:agyExecutor,
      'gemini-plan':agyExecutor,
      'claude-plan':agyExecutor,
      grok:services.grokExecutor || grokRun,
      'cloudbase-image':services.imageExecutor || cloudbaseImageRun
    }
    this.localCodexHealth=services.codexHealth || codexAvailable
    this.codexHealth=services.codexHealth || (()=>this.localCodexHealth() || this.directConfig().enabled)
    this.dotHealth=services.dotHealth || dotAvailable
    this.agyHealth=services.agyHealth || createAgyAuthHealth({proxy:cfg?.phase2?.agyProxy,account:cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || ''})
    this.grokHealth=services.grokHealth || grokAvailable
    this.dshHealth=services.dshHealth || (()=>dshAvailable() || this.directConfig().enabled)
    this.imageHealth=services.imageHealth || cloudbaseImageAvailable
    this.bailianImageExecutor=services.bailianImageExecutor || bailianImageRun
    this.bailianImageHealth=services.bailianImageHealth || bailianImageAvailable
    this.directOpenaiExecutor=services.directOpenaiExecutor || directOpenaiRun
    this.sessionVerifier=services.sessionVerifier || null
    this.visionCaller=services.visionCaller || null
    const initPolicy=loadQuotaPolicy(this.root,cfg)
    this.freeBudget=cfg.phase1?.dshTokenLimit!==undefined || cfg.phase1?.dshMaxRequestBytes!==undefined || initPolicy.reconcileRemoteUsage===true
      ? dshBudget(cfg.phase1)
      : dshBudget({
          dshTokenLimit:initPolicy.dshRunBudget?.token_limit ?? 600000,
          dshMaxRequestBytes:initPolicy.dshRunBudget?.max_request_bytes ?? 768*1024
        })
    this.diffCache=new Map()
    this.diffDetailCache=new Map()
    this.manifestCache=new Map()
    this.settledViewCache=new Map()
    this.sourceCheckCache=new Map()
    this.viewsMemo={stamp:'',items:[]}
    this.dashboardCache={stamp:'',at:0,value:null}
    this._managedAuditCache=null
    this._buildTaskArtifactManifestAsync=typeof services.buildTaskArtifactManifestAsync==='function'
      ? services.buildTaskArtifactManifestAsync
      : null
    this.codexRoute=services.codexRoute || ((authorization={})=>{
      if(!this.codexHealth()) return null
      if(this.cfg.phase2?.codexFullRouting!==false || this.directConfig().enabled) {
        const ranked=this.recommend('codex',this.source.snapshot(),authorization)
        return ranked.candidates[0] || null
      }
      const free=codexFreeRoute(this.source.snapshot(),this.source.directory)
      if(free && this.ledger?.db) {
        const banned=listTodayQuarantined(this.ledger.db)
        if(banned.some(q=>(!q.model && q.provider===free.provider) || (q.provider===free.provider && q.model===free.model))) return null
      }
      return free
    })
    this.agyRoute=services.agyRoute || ((role,snapshot=this.source.snapshot())=>{
      if(!this.agyHealth()) return null
      return this.recommend(role,snapshot).candidates[0] || null
    })
    this.nodes=services.nodes || new NodeManager(ledger.db,cfg,{
      recordHeartbeatOnlyWrite:typeof ledger?.recordHeartbeatOnlyWrite==='function'
        ? fn=>ledger.recordHeartbeatOnlyWrite(fn)
        : null,
      localHealthProvider:()=>{
        const agyAuth=this.agyAuthInfo({trigger:true})
        return {
          agyOk:agyAuth.ready,
          agyProcessOk:services.agyHealth && typeof this.agyHealth?.status!=='function' ? agyAuth.ready : agyAuth.state!=='cli_missing',
          agyAuth,
          codexOk:this.codexHealth(),
          dotOk:this.dotHealth(),
          dshOk:this.dshHealth(),
          grokOk:this.grokHealth(),
          imageOk:this.imageHealth(),
          magpieOk:true
        }
      }
    })
  }
  policy() {return loadQuotaPolicy(this.root,this.cfg)}
  strictReconcile() {return this.policy().reconcileRemoteUsage===true}
  run(id) {return this.ledger.db.prepare('SELECT * FROM task_runs WHERE id=?').get(id)}
  isManuallyPaused(id) {
    return Boolean(this.ledger.task(id).paused_at)
  }
  // 就绪线（Definition of Ready）：任务书必填项 = 执行人 + 目标说明 + 验收标准。
  // 缺材料就派发是「受阻交卷」的源头（任务书不全、执行者读不到材料），在派发口先拦。
  readinessIssues(t) {
    const missing=[]
    if(!t?.assignee) missing.push('执行人')
    if(!String(t?.description || '').trim()) missing.push('目标说明')
    if(!String(t?.acceptance_criteria || '').trim()) missing.push('验收标准')
    return missing
  }
  readinessEnforced(t,preloadedPolicy=null) {
    return t?.spec?.require_ready===true || (preloadedPolicy || this.policy()).readiness?.enforce===true
  }
  // ---- 执行器断路器（默认关；policy.breaker.enabled=true 才计数与拦截）----
  breakerConfig() {
    const b=this.policy().breaker || {}
    return {
      enabled:b.enabled===true,
      threshold:Number.isInteger(b.threshold) && b.threshold>=1 ? b.threshold : 3,
      cooldownMs:(Number.isFinite(b.cooldownSeconds) && b.cooldownSeconds>0 ? b.cooldownSeconds : 300)*1000
    }
  }
  noteSettled(task,{error,category}={}) {
    if(task?.id) this.taskHeartbeats.delete(task.id)
    this.noteBreaker(task,{error,category})
    if(error) this.noteDeadLetter(task)
  }
  touchTaskHeartbeat(taskId,{ts=null,source='heartbeat',detail=''}={}) {
    if(!taskId) return null
    const parsed=ts ? Date.parse(ts) : NaN
    const ms=Number.isFinite(parsed) && parsed>0 ? parsed : this._watchdogClock()
    const iso=new Date(ms).toISOString()
    const prev=this.taskHeartbeats.get(taskId)
    if(prev && prev.ms>ms) return prev
    const entry={ms,ts:iso,source:String(source || 'heartbeat').slice(0,40),detail:String(detail || '').slice(0,200)}
    putBounded(this.taskHeartbeats,taskId,entry,1024)
    return entry
  }
  recordTaskHeartbeat(taskId,{ts=null,source='heartbeat',detail='',persist=true,actor='agent'}={}) {
    const l=this.ledger
    const t=l.task(taskId)
    if(!['执行中','已分派'].includes(t.status)) {
      fail(`任务当前处于「${t.status}」，仅「执行中 / 已分派」任务接受心跳续命`,409,'heartbeat_invalid_status')
    }
    const parsed=ts ? Date.parse(ts) : NaN
    if(ts && (!Number.isFinite(parsed) || parsed<=0)) {
      fail('心跳时间戳 ts 格式无效，需要 ISO 8601 字符串',400,'invalid_heartbeat_ts')
    }
    const ms=Number.isFinite(parsed) && parsed>0 ? parsed : this._watchdogClock()
    const iso=new Date(ms).toISOString()
    const cleanSource=String(source || 'heartbeat').trim().slice(0,40) || 'heartbeat'
    const cleanDetail=redact(String(detail || '').trim(),this.cfg).slice(0,200)
    this.touchTaskHeartbeat(taskId,{ts:iso,source:cleanSource,detail:cleanDetail})
    if(persist) {
      const writeFn=()=>{
        l.tx(()=>{
          const cur=l.task(taskId)
          const nextSpec={
            ...(cur.spec || {}),
            last_heartbeat_at:iso,
            last_heartbeat_source:cleanSource,
            ...(cleanDetail ? {last_heartbeat_detail:cleanDetail} : {})
          }
          l.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?').run(JSON.stringify(nextSpec),taskId)
          if(cur.run_id) {
            l.db.prepare("UPDATE task_runs SET updated_at=? WHERE id=? AND state<>'settled'").run(iso,cur.run_id)
          }
        })
      }
      if(typeof l.recordHeartbeatOnlyWrite==='function') {
        l.recordHeartbeatOnlyWrite(writeFn)
      } else {
        writeFn()
      }
    }
    const updated=l.task(taskId)
    const view=this.view(updated)
    return {
      ok:true,
      task_id:taskId,
      actor,
      heartbeat_at:iso,
      source:cleanSource,
      watchdog:view.watchdog
    }
  }
  _evaluateWatchdogForTask(task,{run=null,waiting=null,interrupted=null,hasPriorRuns=false,batchCtx=null}={}) {
    const nowMs=batchCtx?.nowMs ?? this._watchdogClock()
    const policy=batchCtx?.policy || this.policy()
    const queue=batchCtx?.queueByTask
      ? (batchCtx.queueByTask.get(task.id) || null)
      : (['执行中','已分派'].includes(task.status)
          ? (this.ledger.db.prepare('SELECT task_id,queued_at,pool,reason,detail FROM dispatch_queue WHERE task_id=?').get(task.id) || null)
          : null)

    const isMonitored=task.status==='执行中' || task.status==='已分派'
    let children=[]
    let latestChildActivityAt=null
    if(task.status==='执行中' && !task.run_id) {
      children=batchCtx?.childrenByParent
        ? (batchCtx.childrenByParent.get(task.id) || [])
        : this.ledger.children(task.id)
      let maxChildMs=0
      for(const c of children) {
        if(!c || c.status==='已通过' || c.status==='已打回') continue
        const cMem=this.taskHeartbeats.get(c.id)?.ms || 0
        const cSpecHb=c.spec?.last_heartbeat_at ? (Date.parse(c.spec.last_heartbeat_at) || 0) : 0
        const cUpd=Date.parse(c.updated_at || c.created_at || '') || 0
        const m=Math.max(cMem,cSpecHb,cUpd)
        if(m>maxChildMs) maxChildMs=m
      }
      if(maxChildMs>0) latestChildActivityAt=new Date(maxChildMs).toISOString()
    }

    let winNodeActiveForTask=false
    let winNodeLastHeartbeatAt=null
    if(task.status==='执行中' && (task.execution_node || 'mac')==='win' && this.nodes) {
      const winNode=batchCtx && 'winNode' in batchCtx ? batchCtx.winNode : this.nodes.get('win')
      if(winNode && winNode.online && this.nodes.isHeartbeatFresh(winNode.last_heartbeat_at,nowMs)) {
        const activeTasks=Array.isArray(winNode.meta?.active_tasks) ? winNode.meta.active_tasks : []
        if(activeTasks.includes(task.id)) {
          winNodeActiveForTask=true
          winNodeLastHeartbeatAt=winNode.last_heartbeat_at || null
        }
      }
    }

    let isCustomAsync=false
    if(isMonitored && task.assignee) {
      if(batchCtx?.asyncCustomAgents) {
        isCustomAsync=batchCtx.asyncCustomAgents.has(task.assignee)
      } else {
        try {
          const customDef=this.ledger?.plugins?.getCustomAgent?.(task.assignee)
          if(customDef && ['mcp-worker','webhook'].includes(customDef.driver)) isCustomAsync=true
        } catch {}
      }
    }

    let dependencyActive=false
    if(task.status==='已分派' && task.depends_on) {
      let dep=batchCtx?.tasksById ? (batchCtx.tasksById.get(task.depends_on) || null) : null
      if(!dep && !batchCtx?.tasksById) {try {dep=this.ledger.task(task.depends_on)} catch {}}
      if(dep && dep.status==='执行中') {
        const depThr=resolveWatchdogThresholds(policy?.watchdog)
        const depMem=this.taskHeartbeats.get(dep.id)?.ms || 0
        const depSpecHb=dep.spec?.last_heartbeat_at ? (Date.parse(dep.spec.last_heartbeat_at) || 0) : 0
        const depUpd=Date.parse(dep.updated_at || dep.created_at || '') || 0
        const depLastMs=Math.max(depMem,depSpecHb,depUpd)
        if(depLastMs>0 && (nowMs-depLastMs)<depThr.runningStaleSeconds*1000) {
          dependencyActive=true
        }
      }
    }

    let latestEventAt=null
    if(isMonitored) {
      if(batchCtx?.latestEventAtByTask) {
        latestEventAt=batchCtx.latestEventAtByTask.get(task.id) || null
      } else {
        try {
          latestEventAt=this.ledger.db.prepare('SELECT MAX(ts) AS ts FROM task_events WHERE task_id=?').get(task.id)?.ts || null
        } catch {}
      }
    }

    let logMtimeMs=0
    if(task.status==='执行中' && this.jobs.has(task.id)) {
      try {
        const st=fs.statSync(path.join(this.root,'logs',`${task.id}.log`))
        if(st.mtimeMs>0) logMtimeMs=st.mtimeMs
      } catch {}
    }

    const wd=evaluateTaskWatchdog(task,{
      nowMs,
      policy,
      run,
      children,
      latestChildActivityAt,
      memoryHeartbeat:this.taskHeartbeats.get(task.id) || null,
      remoteLastProgressAt:this.remoteJobs.get(task.id)?.last_progress_at || null,
      hasLocalJob:this.jobs.has(task.id),
      isCustomAsync,
      winNodeActiveForTask,
      winNodeLastHeartbeatAt,
      waitingOn:waiting?.waiting_on || null,
      blockerDetail:waiting?.blocker_detail || '',
      queueReason:queue?.reason || null,
      interrupted,
      hasPriorRuns,
      dependencyActive,
      latestEventAt,
      logMtimeMs
    })
    if(wd.reason) wd.reason=redact(wd.reason,this.cfg)
    if(wd.stuck_at) wd.stuck_at=redact(wd.stuck_at,this.cfg)
    return wd
  }
  _computeWatchdogStamp(tasks,policy,nowMs) {
    const thr=resolveWatchdogThresholds(policy?.watchdog)
    const minRunningMs=Math.min(thr.runningStaleSeconds,thr.reservedStaleSeconds,thr.orphanRunningStaleSeconds,thr.asyncRunningStaleSeconds)*1000
    const assignedMs=thr.assignedStaleSeconds*1000
    const parts=[]
    let hasStalled=false
    for(const t of tasks) {
      if(t.status!=='执行中' && t.status!=='已分派') continue
      if(t.paused_at) continue
      const memHb=this.taskHeartbeats.get(t.id)
      if(memHb) parts.push(`h:${t.id}:${memHb.ms}`)
      const overrideSec=Number(t.spec?.watchdog_threshold_seconds)
      const thresholdMs=Number.isFinite(overrideSec) && overrideSec>0
        ? Math.max(1000,Math.round(overrideSec*1000))
        : (t.status==='执行中' ? minRunningMs : assignedMs)
      const specHbMs=t.spec?.last_heartbeat_at ? (Date.parse(t.spec.last_heartbeat_at) || 0) : 0
      const updMs=Date.parse(t.updated_at || t.created_at || '') || 0
      const latestKnownMs=Math.max(memHb?.ms || 0,specHbMs,updMs)
      if(latestKnownMs>0 && (nowMs-latestKnownMs)>=thresholdMs) {
        hasStalled=true
        parts.push(`s:${t.id}`)
      }
    }
    if(hasStalled) parts.push(`m:${Math.floor(nowMs/60000)}`)
    return parts.join(',')
  }
  watchdogReport({nowMs=null,maxItems=50}={}) {
    const effectiveNow=typeof nowMs==='number' && Number.isFinite(nowMs) ? nowMs : this._watchdogClock()
    const list=this.ledger.list()
    const taskViews=nowMs!==null
      ? this.views(list,{nowMs:effectiveNow})
      : this.views(list)
    return buildWatchdogReport(taskViews,{
      nowMs:effectiveNow,
      thresholds:this.policy().watchdog,
      maxItems
    })
  }
  noteBreaker(task,{error,category}={}) {
    const cfg=this.breakerConfig()
    if(!cfg.enabled) return
    const pool=poolOf(task?.assignee)
    if(!pool) return
    let st=this.breakers.get(pool)
    if(!st) { st={state:'closed',failures:0,openedAt:0,trialAt:0}; this.breakers.set(pool,st) }
    // 冷却已过的 open 等同半开（breakerState 的展示口径一致）：结算钩子可能先于
    // 下一次派发到达，先归一再走跃迁，否则半开试探的成功结算永远等不到闭合
    if(st.state==='open' && Date.now()-st.openedAt>=cfg.cooldownMs) st.state='half-open'
    if(error && BREAKER_CATEGORIES.has(category)) {
      st.failures++
      st.trialAt=0
      if(st.state==='half-open' || (st.state==='closed' && st.failures>=cfg.threshold)) {
        st.state='open'
        st.openedAt=Date.now()
        this.ledger.tx(()=>this.ledger.event(task.id,'hub','执行器熔断',
          `${pool} 池连续 ${st.failures} 次${category==='auth' ? '认证' : '基础设施'}类失败，已熔断，${Math.round(cfg.cooldownMs/1000)} 秒内暂停向该池派发`))
      }
    } else if(!error) {
      if(st.state==='half-open') {
        st.state='closed'
        st.failures=0
        st.trialAt=0
        this.ledger.tx(()=>this.ledger.event(task.id,'hub','执行器熔断恢复',`${pool} 池半开试探成功，断路器已闭合，恢复派发`))
      } else if(st.state==='closed') {
        st.failures=0
      }
    }
  }
  breakerState(pool) {
    const cfg=this.breakerConfig()
    const st=this.breakers.get(pool)
    if(!st) return {pool,state:'closed',failures:0,opened_at:null,retry_at:null,enabled:cfg.enabled}
    let state=st.state
    if(state==='open' && Date.now()-st.openedAt>=cfg.cooldownMs) state='half-open'
    return {
      pool, state, failures:st.failures, enabled:cfg.enabled,
      opened_at:st.openedAt ? new Date(st.openedAt).toISOString() : null,
      retry_at:st.state==='open' ? new Date(st.openedAt+cfg.cooldownMs).toISOString() : null
    }
  }
  breakerStatus() {
    const pools=new Set(['antigravity','codex','dot','dsh','grok','cloudbase-image',...this.breakers.keys()])
    return [...pools].map(p=>this.breakerState(p))
  }
  // ---- 死信队列（默认关；policy.deadLetter.enabled=true 才标记与拦截）----
  noteDeadLetter(task) {
    const cfg=this.policy().deadLetter || {}
    if(cfg.enabled!==true) return
    const threshold=Number.isInteger(cfg.threshold) && cfg.threshold>=1 ? cfg.threshold : 5
    let current
    try { current=this.ledger.task(task.id) } catch { return }
    if(current.dead_lettered_at) return
    const n=this.ledger.consecutiveFailures(task.id)
    if(n<threshold) return
    this.ledger.tx(()=>{
      this.ledger.db.prepare('UPDATE tasks SET dead_lettered_at=?,updated_at=? WHERE id=?').run(now(),now(),task.id)
      this.ledger.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(task.id)
      this.ledger.event(task.id,'hub','进入死信',`连续失败 ${n} 次达死信阈值 ${threshold}，已移入死信并退出派发队列，等待人工重投`)
    })
  }
  requeueDeadLetter(id, actor='admin') {
    const t=this.ledger.task(id)
    if(!t.dead_lettered_at) fail('任务不在死信中',409,'not_dead_lettered')
    const updated=this.ledger.tx(()=>{
      this.ledger.db.prepare('UPDATE tasks SET dead_lettered_at=NULL,updated_at=? WHERE id=?').run(now(),id)
      this.ledger.event(id,actor,'死信重投','人工重投：清除死信标记，失败计数自此重新累计，重新进入派发队列')
      return this.ledger.task(id)
    })
    if(updated.assignee && updated.status==='已分派') {
      this.enqueue(id,{pool:poolOf(updated.assignee),reason:'pool_busy'})
      queueMicrotask(()=>{void this.drainQueue()})
    }
    return this.view(updated)
  }
  // 返回 {blocked,retryInSec} 或 {trial:true} 或 null（不拦截）
  breakerGate(pool) {
    const cfg=this.breakerConfig()
    if(!cfg.enabled || !pool) return null
    const st=this.breakers.get(pool)
    if(!st || st.state==='closed') return null
    if(st.state==='open') {
      const elapsed=Date.now()-st.openedAt
      if(elapsed<cfg.cooldownMs) return {blocked:true,retryInSec:Math.ceil((cfg.cooldownMs-elapsed)/1000)}
      st.state='half-open'
      st.trialAt=Date.now()
      return {trial:true}
    }
    // half-open：同一时间只放行一个试探任务（试探未定且未超时前其余继续等）
    if(st.trialAt && Date.now()-st.trialAt<cfg.cooldownMs) return {blocked:true,retryInSec:Math.ceil(cfg.cooldownMs/1000)}
    st.trialAt=Date.now()
    return {trial:true}
  }
  async verifyRouteUnblocked(route,signal=null) {
    if(typeof this.sessionVerifier==='function') {
      return await this.sessionVerifier(route,{signal})
    }
    if(route?.kind==='bailian-direct' || route?.provider==='bailian') {
      return await probeBailianSession({model:route.model,magpieDir:this.source?.directory,signal})
    }
    let probeKey=null
    try {
      probeKey=await this.gateway.issue('probe-'+randomUUID().slice(0,8),{
        ...route,
        token_limit:4096,
        cost_limit_usd:Math.min(Number.isFinite(route.cost_limit_usd)?route.cost_limit_usd:0.2,0.2)
      })
      let addr='127.0.0.1:3425'
      try {
        const gwCfg=JSON.parse(fs.readFileSync(path.join(this.source?.directory || '','gateway.json'),'utf8'))
        if(typeof gwCfg?.addr==='string' && /^127\.0\.0\.1:\d+$/.test(gwCfg.addr)) addr=gwCfg.addr
      } catch {}
      const reqSig=signal ? AbortSignal.any([signal,AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000)
      const res=await fetch(`http://${addr}/v1/chat/completions`,{
        method:'POST',
        redirect:'error',
        signal:reqSig,
        headers:{
          Authorization:`Bearer ${probeKey.key}`,
          'Content-Type':'application/json',
          'User-Agent':'agent-console/session-probe'
        },
        body:JSON.stringify({
          model:`${route.provider}/${route.model}`,
          messages:[{role:'user',content:'ping'}],
          max_tokens:4
        })
      })
      const text=await res.text().catch(()=>'')
      if(!res.ok) {
        return {ok:false,status:res.status,detail:redact(`HTTP ${res.status} ${text.slice(0,180)}`,this.cfg)}
      }
      if(/RATE_LIMIT|rate_limit_error|"code"\s*:\s*429|暂时受限/i.test(text) && !/"choices"\s*:\s*\[/.test(text)) {
        return {ok:false,status:429,detail:redact(text.slice(0,180),this.cfg)}
      }
      return {ok:true,status:res.status,detail:'会话探活收到正常响应，上游限流已解除'}
    } catch(err) {
      return {ok:false,status:0,detail:redact(err?.message || '会话验证请求异常',this.cfg)}
    } finally {
      if(probeKey?.id) await this.gateway.revoke(probeKey.id).catch(()=>{})
    }
  }

  dependencyBrief(task,maxChars=this.cfg.phase2?.dependencyBriefMaxChars ?? 48000,{workspace=null,inputDocuments=null}={}) {
    if(!task?.depends_on) return ''
    const dep=this.ledger.task(task.depends_on)
    const parts=[], paths=[]
    const hubRoot=fs.realpathSync(this.root)
    for(const [index,art] of ['REPLY.md',...new Set(dep.artifacts || [])].entries()) {
      if((index>0 && art==='REPLY.md') || art==='TASK.md' || !/\.md$/i.test(art) || art.startsWith('inputs/')) continue
      let bytes, file
      try {
        const {baseDir,resolved}=resolveTaskFileCandidate(dep,art,hubRoot)
        if(fs.realpathSync(resolved)!==resolved || !resolved.startsWith(baseDir+path.sep)) continue
        file=fs.openSync(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
        const stat=fs.fstatSync(file)
        if(!stat.isFile() || stat.nlink!==1 || stat.size>256*1024) continue
        bytes=fs.readFileSync(file)
      } catch(error) {
        if(error.code!=='ENOENT') throw error
        continue
      } finally {
        if(file!==undefined) fs.closeSync(file)
      }
      let content
      try {content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)} catch {continue}
      if(workspace && index>0) {
        const sourceId=art.startsWith('child-artifacts/') ? art.split('/')[1] : dep.id
        const name=sourceId.slice(0,8)+'-'+index+'-'+path.basename(art).replace(/[^\p{L}\p{N}._-]/gu,'_')
        const inputs=path.join(workspace,'inputs')
        fs.mkdirSync(inputs,{recursive:true,mode:0o700})
        if(fs.realpathSync(inputs)!==path.join(fs.realpathSync(workspace),'inputs')) fail('输入目录禁止符号链接',403)
        const target=path.join(inputs,name)
        const safe=redact(content,this.cfg)
        const temporary=path.join(inputs,'.'+randomUUID())
        try {
          fs.writeFileSync(temporary,safe,{mode:0o600,flag:'wx'})
          fs.renameSync(temporary,target)
        } finally {fs.rmSync(temporary,{force:true})}
        paths.push('inputs/'+name)
        inputDocuments?.push({name,content:safe})
      }
      const extra=content.trim()
      if(extra && !parts.some(x=>x.includes(extra.slice(0,Math.min(120,extra.length))))) {
        parts.push(index===0 ? extra : '### 附属文档：'+art+'\n\n'+extra)
      }
    }
    if(!parts.length && !paths.length) return ''
    const combined=redact(parts.join('\n\n---\n\n'),this.cfg)
    const clipped=combined.length>maxChars ? combined.slice(0,maxChars)+'\n\n…（前序报告超长部分已截断）' : combined
    return '## 前置依赖任务交付报告（#'+dep.id.slice(0,8)+' '+redact(dep.title,this.cfg)+'）\n\n'+
      (paths.length ? '前置文档路径\n\n'+paths.map(name=>'- '+name).join('\n')+'\n\n' : '')+clipped
  }

  backupRouteFor(assignee,excludedKeys) {
    const excluded=excludedKeys instanceof Set ? excludedKeys : new Set([`${ excludedKeys?.provider || '' }:${ excludedKeys?.account_id || '' }`])
    const isExcluded=c=>excluded.has(`${c.provider}:${c.account_id || ''}`) || excluded.has(c.provider)
    if(codexAgents.has(assignee)) {
      if(this.cfg.phase2?.codexFullRouting!==false) {
        const cands=this.recommend('codex',this.source.snapshot()).candidates.filter(c=>!isExcluded(c))
        return cands[0] || null
      }
      const free=codexFreeRoute(this.source.snapshot(),this.source.directory)
      return free && !isExcluded(free) ? free : null
    }
    if(assignee==='dsh' || assignee==='whale') {
      const autoCfg=this.policy().dshAutoFallback
      if(autoCfg?.provider==='auto' && autoCfg?.model && !excluded.has('auto') && !excluded.has('auto:auto')) {
        return {
          kind:'free',
          provider:'auto',
          model:autoCfg.model,
          account:'',
          account_id:'auto',
          ...this.freeBudget,
          cost_limit_usd:autoCfg.cost_limit_usd ?? 2
        }
      }
      const cands=this.recommend('dsh',this.source.snapshot()).candidates.filter(c=>!isExcluded(c))
      return cands[0] || null
    }
    return null
  }
  poolLimit(pool,assignee) {
    if(!pool) return Infinity
    const custom=this.cfg.poolConcurrency?.[pool]
    if(Number.isInteger(custom) && custom>=1) return custom
    const p=this.policy().poolConcurrency?.[pool]
    if(Number.isInteger(p) && p>=1) return p
    if(assignee && this.approxExecutors.has(assignee)) return 1
    return 3
  }
  activePoolCount(pool) {
    const db=this.ledger.db
    if(pool==='antigravity') {
      return db.prepare("SELECT count(*) AS n FROM task_runs WHERE provider='antigravity' AND state<>'settled'").get().n
    }
    if(pool==='codex') {
      return db.prepare("SELECT count(*) AS n FROM task_runs r LEFT JOIN tasks t ON t.id=r.task_id WHERE r.state<>'settled' AND (r.provider IN ('codex','codex-pool') OR r.agent IN ('codex','codex-plan','codex-review') OR t.assignee IN ('codex','codex-plan','codex-review'))").get().n
    }
    if(pool==='dsh') {
      return db.prepare("SELECT count(*) AS n FROM tasks t JOIN task_runs r ON r.id=t.run_id WHERE t.assignee IN ('dsh','whale') AND r.state<>'settled'").get().n
    }
    if(pool==='dot') {
      return db.prepare("SELECT count(*) AS n FROM tasks t JOIN task_runs r ON r.id=t.run_id WHERE t.assignee='dot' AND r.state<>'settled'").get().n
    }
    if(pool==='grok') {
      return db.prepare("SELECT count(*) AS n FROM tasks t JOIN task_runs r ON r.id=t.run_id WHERE t.assignee='grok' AND r.state<>'settled'").get().n
    }
    if(pool==='cloudbase-image') {
      return db.prepare("SELECT count(*) AS n FROM tasks t JOIN task_runs r ON r.id=t.run_id WHERE t.assignee='cloudbase-image' AND r.state<>'settled'").get().n
    }
    return 0
  }
  enqueue(id,{pool=null,reason='pool_busy',idempotencyKey=null,detail=null}={}) {
    const db=this.ledger.db
    const existing=db.prepare('SELECT * FROM dispatch_queue WHERE task_id=?').get(id)
    const ts=existing?.queued_at || now()
    db.prepare(`INSERT INTO dispatch_queue(task_id,queued_at,pool,reason,idempotency_key,detail) VALUES(?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET pool=excluded.pool,reason=excluded.reason,
      idempotency_key=COALESCE(excluded.idempotency_key,dispatch_queue.idempotency_key),
      detail=CASE WHEN excluded.reason<>dispatch_queue.reason THEN excluded.detail
        ELSE COALESCE(excluded.detail,dispatch_queue.detail) END`).run(id,ts,pool,reason,idempotencyKey,detail)
    if(!existing || existing.reason!==reason || (detail && existing.detail!==detail)) {
      const evName=reason==='waiting_dependency' ? '等待依赖' : reason==='waiting_node_health' ? '等待节点' : '排队等待'
      const label=detail || (reason==='waiting_dependency' ? '等待前置任务完成' :
        reason==='waiting_quota' ? '等待额度窗口恢复' :
        reason==='waiting_breaker' ? '执行器熔断中，等待冷却后自动重试' :
        reason==='waiting_manual' ? '派单门禁需要人工处理后再重试' :
        reason==='waiting_node_health' ? 'Win 节点未就绪，已留在 Hub 排队等待节点恢复' : '池并发已满，进入排队')
      this.ledger.event(id,'hub',evName,label)
    }
  }
  repositoryAllowed(repo,{nodeId='mac'}={}) {
    if(!repo) return true
    if(nodeId==='win') {
      const winList=this.cfg.nodes?.win?.codexRepositories
      if(Array.isArray(winList)) {
        const normRepo=repo.replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()
        return winList.some(allowed=>{
          const normAllowed=String(allowed || '').replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase()
          return normAllowed && (normRepo===normAllowed || normRepo.startsWith(normAllowed+'/'))
        })
      }
      // Windows absolute paths (C:\..., \\server\share) and remote Git URLs are executed on
      // the Win worker rather than Mac; never reject them against Mac-only phase1.codexRepositories.
      if(isWindowsAbsPath(repo) || isRemoteGitUrl(repo)) return true
    }
    if(isScannedProject(repo)) return true
    const list=this.cfg.phase1?.codexRepositories
    if(Array.isArray(list)) {
      return list.some(allowed=>repo===allowed || repo.startsWith(allowed.replace(/\/+$/,'')+'/'))
    }
    return this.cfg.phase2?.codexFullRouting===true || this.directConfig().enabled
  }
  codexAdmission() {
    if(this.cfg.phase1?.codexEnabled!==true && !this.directConfig().enabled) return 'disabled'
    return this.codexRoute()?'ready':'blocked'
  }
  agyAuthInfo({trigger=true}={}) {
    if(typeof this.agyHealth?.status==='function') {
      return this.agyHealth.status({trigger})
    }
    const ok=Boolean(this.agyHealth?.())
    if(ok) return buildAgyAuthStatus('ready',{account:this.cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || '已配置账号'})
    return {
      ...buildAgyAuthStatus('unauthenticated',{expectedAccount:this.cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || ''}),
      dispatchState:'unavailable'
    }
  }
  agyAuthView({trigger=true}={}) {
    const info=this.agyAuthInfo({trigger})
    return {
      ready:Boolean(info.ready),
      state:info.state,
      code:info.code,
      dispatch_state:info.dispatchState,
      account:info.account,
      observed_account:info.observedAccount,
      expected_account:info.expectedAccount,
      method:info.method,
      summary:info.summary,
      next_step:info.nextStep,
      checked_at:info.checkedAt
    }
  }
  async refreshAgyHealth({force=false}={}) {
    if(typeof this.agyHealth?.refresh==='function') {
      return await this.agyHealth.refresh({force})
    }
    return this.agyAuthInfo({trigger:true})
  }
  agyAdmission() {
    if(this.cfg.phase2?.agyEnabled!==true && !this.hasCustomAgy) return 'disabled'
    const auth=this.agyAuthInfo({trigger:true})
    if(!auth.ready) return auth.dispatchState || 'unavailable'
    const snap=this.source.snapshot()
    return (this.agyRoute('gemini',snap) || this.agyRoute('claude',snap))?'ready':'blocked'
  }
  recommend(role,snapshot=this.source.snapshot(),authorization={},options={}) {
    const policy=this.policy()
    const usage=this.source.usage()
    const logsDir=path.join(this.root,'logs')
    const nodeId=options?.nodeId || 'mac'
    const isRemoteWin=nodeId==='win'
    const remoteAgentOk=agentKey=>Boolean(this.nodes?.checkDispatchReadiness?.('win',agentKey)?.checks?.agent?.ok)
    let ranked
    if(role==='dot') {
      const ok=isRemoteWin ? false : Boolean(this.dotHealth())
      const cat=readDotDesktopCatalog()
      const defVal=cat.default_model || dotDefaultModel
      const slash=defVal.indexOf('/')
      const prov=slash>0 ? defVal.slice(0,slash) : 'auto'
      const mod=slash>0 ? defVal.slice(slash+1) : defVal
      return {
        candidates:ok ? [{provider:prov,model:mod,kind:'dot-local'}] : [],
        traces:[],
        confirmations:[],
        code:ok ? null : (isRemoteWin ? 'NODE_AGENT_UNSUPPORTED' : 'DOT_CLI_UNAVAILABLE')
      }
    }
    if(role==='codex') {
      const codexProviders=[...new Set((policy.roleModels?.codex || []).map(r=>r.provider).filter(Boolean))]
      const codexGateMode=policy.codexGate?.mode || 'magpie'
      const localCodexGate=!isRemoteWin && codexGateMode==='local'
      const fallbackCodexGate=!isRemoteWin && codexGateMode==='magpie-fallback-local'
      const localOk=isRemoteWin ? false : Boolean(this.localCodexHealth())
      const ok=isRemoteWin ? remoteAgentOk('codex') : localCodexGate ? localOk : this.codexHealth()
      if(localCodexGate && !ok) {
        return {candidates:[],traces:[],confirmations:[],code:'CODEX_CLI_UNAVAILABLE'}
      }
      const admitted=ok?codexProviders.map(p=>`codex:${p}`):[]
      let snap=snapshot
      if(ok && localCodexGate && !snapshot.rows.some(r=>r.provider==='codex')) {
        snap={...snapshot,rows:[...snapshot.rows,
          {provider:'codex',account_id:'codex-local',account:null,availability:'local',healthy:true,windows:[]}]}
      }
      const guards={hardCost:true,noOverage:true,noReset:true,directory:this.source.directory,
        codexCli:(localCodexGate || fallbackCodexGate) && localOk}
      ranked=rankRoutes(snap,usage,{role:'codex',admissions:admitted,guards,
        authorization:{...this.cfg.phase2?.codexAuthorization,...authorization},freeBudget:this.freeBudget,policy})
    } else if(role==='gemini' || role==='claude') {
      let ok
      if(isRemoteWin) {
        ok=remoteAgentOk(role)
      } else {
        const auth=this.agyAuthInfo({trigger:true})
        ok=Boolean(auth.ready)
        if(!ok) {
          const errCode=auth.code || 'AGY_AUTH_UNREADY'
          return {
            candidates:[],
            traces:[{provider:'antigravity',model:'*',ok:false,priority:0,rule:errCode}],
            confirmations:[],
            code:errCode,
            auth
          }
        }
      }
      let snap=snapshot
      if(ok && (policy.agyGate?.mode==='local' || policy.agyGate?.mode==='magpie-fallback-local') && !snapshot.rows.some(r=>r.provider==='antigravity')) {
        snap={...snapshot,rows:[...snapshot.rows,{provider:'antigravity',account_id:'agy-local',account:this.cfg?.phase2?.agyAccount || process.env.AGENT_CONSOLE_AGY_ACCOUNT || null,availability:'local',healthy:true,windows:[]}]}
      }
      ranked=rankRoutes(snap,usage,{role,admissions:ok?[role+':antigravity']:[],
        guards:{agyCli:ok},freeBudget:this.freeBudget,policy})
    } else {
      const admissions=this.cfg.phase1?.admittedDshProviders
      const freeSet=new Set([...approvedFree,...Object.keys(policy.freeModels || {})])
      const ok=isRemoteWin ? remoteAgentOk('dsh') : this.dshHealth()
      const admitted=ok && Array.isArray(admissions) ? admissions.filter(x=>freeSet.has(x)).map(x=>'dsh:'+x) : []
      ranked=rankRoutes(snapshot,usage,{role,admissions:admitted,freeBudget:this.freeBudget,policy})
    }
    const filtered=applyDailyQuarantine(this.ledger?.db,ranked,{usage,logsDir,readOnly:options.readOnly===true})
    const directCfg=this.directConfig()
    if(!isRemoteWin && directCfg.enabled && (role==='dsh' || role==='codex') && !(filtered.candidates && filtered.candidates.length)) {
      const chosenModel=role==='codex' ? directCfg.reviewModel : directCfg.model
      return {
        ...filtered,
        candidates:[{
          kind:'direct-openai',
          provider:'direct',
          model:chosenModel,
          account:'api-key',
          account_id:'direct-openai'
        }],
        code:null
      }
    }
    return filtered
  }
  routingAdvice() {
    const snapshot=this.source.snapshot()
    const summarize=role=>{
      const {candidates,code}=this.recommend(role,snapshot)
      const route=candidates[0]
      return {route:route?{provider:route.provider,model:route.model}:null,code}
    }
    const dsh=summarize('dsh')
    const codexOn=this.cfg.phase1?.codexEnabled===true || this.directConfig().enabled
    const codex=codexOn && this.codexRoute()
    const agyOn=this.cfg.phase2?.agyEnabled===true || this.hasCustomAgy
    const gemini=agyOn && this.agyRoute('gemini',snapshot)
    const claude=agyOn && this.agyRoute('claude',snapshot)
    const grok=this.grokHealth()
    const dotOk=Boolean(this.dotHealth())
    const dotDef=readDotDesktopCatalog().default_model || dotDefaultModel
    const dotSlash=dotDef.indexOf('/')
    const dotProv=dotSlash>0 ? dotDef.slice(0,dotSlash) : 'auto'
    const dotMod=dotSlash>0 ? dotDef.slice(dotSlash+1) : dotDef
    return {
      collected_at:snapshot.collected_at,
      pool_concurrency:this.policy().poolConcurrency,
      dsh:{executor:'dsh',...dsh},
      dot:{executor:'dot',mode:'direct',route:dotOk?{provider:dotProv,model:dotMod}:null,
        code:dotOk?null:'dot_cli_unavailable'},
      backend:{executor:'codex',mode:codex?'hub':'manual',
        route:codex?{provider:codex.provider,model:codex.model}:null,
        code:codex?null:codexOn?(this.recommend('codex',snapshot).code || 'BLOCKED_UNVERIFIED_QUOTA'):codexGuard},
      ui_copy:{executor:'agy-gemini',mode:gemini?'hub':'manual',
        route:gemini?{provider:gemini.provider,model:gemini.model}:null,
        code:gemini?null:agyOn?(this.recommend('gemini',snapshot).code || 'BLOCKED_UNVERIFIED_QUOTA'):agyGuard},
      frontend:{executor:'agy-claude',mode:claude?'hub':'manual',
        route:claude?{provider:claude.provider,model:claude.model}:null,
        code:claude?null:agyOn?(this.recommend('claude',snapshot).code || 'BLOCKED_UNVERIFIED_QUOTA'):agyGuard},
      research:{executor:'grok',mode:'direct',route:grok?{provider:'grok',model:grokModel}:null,
        code:grok?null:'grok_cli_unavailable'},
      review:{executor:'codex-readonly',mode:'optional',route:codex?{provider:codex.provider,model:codex.model}:null,
        code:codex?null:codexGuard,default_enabled:false}
    }
  }
  defaultModelsSnapshot() {
    const nowMs=Date.now()
    let base
    if(this._defaultModelsCache && nowMs-this._defaultModelsCache.at<4000) {
      base=this._defaultModelsCache.value
    } else {
      let snap={providers:[],rows:[]}
      try {snap=this.source?.snapshot?.() || snap} catch {}
      const dshTop=this.recommend('dsh',snap).candidates?.[0] || null
      const codexTop=this.cfg.phase1?.codexEnabled===true ? this.codexRoute() : (this.policy().roleModels?.codex?.[0] || {provider:'auto',model:'gpt-6.2-sol'})
      const geminiTop=(this.cfg.phase2?.agyEnabled===true || this.hasCustomAgy) ? (this.agyRoute('gemini',snap) || {provider:'antigravity',model:'gemini-4-neon-high'}) : {provider:'antigravity',model:'gemini-4-neon-high'}
      const claudeTop=(this.cfg.phase2?.agyEnabled===true || this.hasCustomAgy) ? (this.agyRoute('claude',snap) || {provider:'antigravity',model:'claude-sonnet-5-5-high'}) : {provider:'antigravity',model:'claude-sonnet-5-5-high'}
      const dotCat=readDotDesktopCatalog()
      base={
        whale:dshTop ? `${dshTop.provider}/${dshTop.model}` : 'auto/deepseek-v4.1-flash',
        dsh:dshTop ? `${dshTop.provider}/${dshTop.model}` : 'auto/deepseek-v4.1-flash',
        codex:codexTop ? `${codexTop.provider}/${codexTop.model}` : 'auto/gpt-6.2-sol',
        dot:dotCat.default_model || dotDefaultModel,
        'codex-plan':codexTop ? `${codexTop.provider}/${codexTop.model}` : 'auto/gpt-6.2-sol',
        'codex-review':codexTop ? `${codexTop.provider}/${codexTop.model}` : 'auto/gpt-6.2-sol',
        gemini:geminiTop ? `${geminiTop.provider}/${geminiTop.model}` : 'antigravity/gemini-4-neon-high',
        'gemini-plan':geminiTop ? `${geminiTop.provider}/${geminiTop.model}` : 'antigravity/gemini-4-neon-high',
        claude:claudeTop ? `${claudeTop.provider}/${claudeTop.model}` : 'antigravity/claude-sonnet-5-5-high',
        'claude-plan':claudeTop ? `${claudeTop.provider}/${claudeTop.model}` : 'antigravity/claude-sonnet-5-5-high',
        grok:`grok/${grokModel}`,
        'cloudbase-image':`cloudbase/${defaultImageModel}`,
        alice:'alice/feishu-collab'
      }
      this._defaultModelsCache={at:nowMs,value:base}
    }
    const customList=this.ledger?.plugins?.listCustomAgents?.() || []
    if(!customList.length) return base
    const merged={...base}
    for(const c of customList) {
      merged[c.id]=c.model?.includes('/') ? c.model : `${c.driver}/${c.model || 'default'}`
    }
    return merged
  }
  modelCatalog() {
    let snap={providers:[],rows:[]}
    try {snap=this.source?.snapshot?.() || snap} catch {}
    const policy=this.policy()
    const defaults=this.defaultModelsSnapshot()
    const seenDsh=new Set()
    const dshOptions=[]
    const pushDsh=(provider,model,group='免费/桥接池')=>{
      if(!provider || !model) return
      const val=`${provider}/${model}`
      if(seenDsh.has(val)) return
      seenDsh.add(val)
      dshOptions.push({value:val,provider,model,label:val,group})
    }
    for(const c of (this.recommend('dsh',snap).candidates || [])) {
      pushDsh(c.provider,c.model,'当前健康优选')
    }
    const directCfg=this.directConfig()
    if(directCfg.enabled) {
      for(const m of directCfg.models) pushDsh('direct',m,'OpenAI 兼容直连')
    }
    // Include custom bridge / Vertex / Magpie OpenAI-compatible channels (such as carbon-bridge/gemini-4-carbon)
    const activeProvIds=new Set((snap.providers || []).filter(p=>!p.off).map(p=>p.id))
    if(activeProvIds.has('carbon-bridge')) {
      pushDsh('carbon-bridge','gemini-4-carbon','Magpie 桥接渠道')
    }
    for(const [prov,models] of Object.entries(policy.freeModels || {})) {
      for(const m of (Array.isArray(models)?models:[])) pushDsh(prov,m,'策略准入免费池')
    }
    const skipForDsh=new Set(['codex','codex-pool','grok','antigravity','antigravity-plugin',
      ...(policy.disabledRoutingProviders || [])])
    for(const p of (snap.providers || [])) {
      if(p.off || skipForDsh.has(p.id)) continue
      for(const m of (p.models || [])) {
        if(/image|hailuo|lyria/i.test(m)) continue
        pushDsh(p.id,m,'Magpie 网关渠道')
      }
    }

    const codexProv=(snap.providers || []).find(p=>p.id==='codex' && !p.off)
    const groupCodexModels=(snap.groups || [])
      .filter(g=>!g.disabled && g.model && (g.members || []).some(m=>m.startsWith('codex/')))
      .map(g=>g.model)
    const codexModelsList=[...new Set(['gpt-6.2-sol',...groupCodexModels,...(codexProv?.models || []).filter(m=>!/image/i.test(m))])]
    const codexOptions=[
      ...codexModelsList.map(m=>({
        value:`auto/${m}`,
        provider:'auto',
        model:m,
        label:`auto/${m}${m==='gpt-6.2-sol'?' (默认 · Magpie 路由组)':''}`
      })),
      ...(directCfg.enabled ? directCfg.models.map(m=>({
        value:`direct/${m}`,
        provider:'direct',
        model:m,
        label:`direct/${m} (OpenAI 兼容直连)`
      })) : [])
    ]

    const agyFriendly={
      'gemini-4-neon-high':'Gemini 4 Neon (High · 默认)',
      'gemini-4-neon-xhigh':'Gemini 4 Neon (XHigh)',
      'gemini-4-neon-medium':'Gemini 4 Neon (Medium)',
      'gemini-4-carbon-high':'Gemini 4 Carbon (High)',
      'gemini-4-carbon-medium':'Gemini 4 Carbon (Medium)',
      'gemini-4-carbon-low':'Gemini 4 Carbon (Low)',
      'gemini-4-hydrogen-high':'Gemini 4 Hydrogen (High)',
      'gemini-4-hydrogen-xhigh':'Gemini 4 Hydrogen (XHigh)',
      'claude-sonnet-5-5-high':'Claude Sonnet 5.5 (High · 默认)',
      'claude-opus-5-5-high':'Claude Opus 5.5 (High)',
      'claude-sonnet-5-5-medium':'Claude Sonnet 5.5 (Medium)',
      'claude-opus-5-5-medium':'Claude Opus 5.5 (Medium)'
    }
    const geminiOptions=agyModels.gemini.map(m=>({
      value:`antigravity/${m}`,
      provider:'antigravity',
      model:m,
      label:`${m}${agyFriendly[m] ? ' · '+agyFriendly[m] : ''}`
    }))
    const claudeOptions=agyModels.claude.map(m=>({
      value:`antigravity/${m}`,
      provider:'antigravity',
      model:m,
      label:`${m}${agyFriendly[m] ? ' · '+agyFriendly[m] : ''}`
    }))
    const grokOptions=grokModels.map(m=>({
      value:`grok/${m}`,
      provider:'grok',
      model:m,
      label:`grok/${m}${m===grokModel?' (默认)':''}`
    }))
    const cbOptions=[{
      value:`cloudbase/${defaultImageModel}`,
      provider:'cloudbase',
      model:defaultImageModel,
      label:`cloudbase/${defaultImageModel} (默认)`
    }]
    const aliceOptions=[
      {value:'alice/feishu-collab',provider:'alice',model:'feishu-collab',label:'远端飞书协同回执 (默认)'},
      {value:'remote-collab/flow-browser',provider:'remote-collab',model:'flow-browser',label:'Flow 浏览器间接执行'},
      {value:'remote-collab/gemini-browser',provider:'remote-collab',model:'gemini-browser',label:'Gemini 浏览器间接执行'},
      {value:'alice/remote-gpu',provider:'alice',model:'remote-gpu',label:'远端 GPU (ComfyUI)'}
    ]
    const dotCat=readDotDesktopCatalog()
    const customExecutors={}
    for(const c of (this.ledger?.plugins?.listCustomAgents?.() || [])) {
      const defVal=defaults[c.id] || `${c.driver}/${c.model || 'default'}`
      const [prov,mdl]=defVal.includes('/') ? [defVal.split('/')[0],defVal.slice(defVal.indexOf('/')+1)] : [c.driver,defVal]
      customExecutors[c.id]={
        default_model:defVal,
        default_label:`个人智能体（${c.name} · ${c.driver}）`,
        allow_custom:c.driver==='openai-compatible' || c.driver==='mcp-worker',
        category:'custom',
        name:c.name,
        driver:c.driver,
        supports_lead:c.supports_lead,
        supports_code:c.supports_code,
        supports_media:c.supports_media,
        options:[{value:defVal,provider:prov,model:mdl,label:`${defVal} (${c.name} 默认)`}]
      }
    }

    return {
      defaults,
      plugins:this.ledger?.plugins?.allVisibleAgents?.() || [],
      executors:{
        whale:{
          default_model:defaults.whale,
          default_label:`默认自动优选（当前首推 ${defaults.whale}）`,
          allow_custom:true,
          options:dshOptions
        },
        codex:{
          default_model:defaults.codex,
          default_label:`默认路由组（${defaults.codex}）`,
          allow_custom:false,
          options:codexOptions
        },
        dot:{
          default_model:defaults.dot,
          default_label:`本机配置默认（${defaults.dot}）`,
          allow_custom:true,
          options:dotCat.options
        },
        gemini:{
          default_model:defaults.gemini,
          default_label:`默认策略（${defaults.gemini}）`,
          allow_custom:false,
          options:geminiOptions
        },
        claude:{
          default_model:defaults.claude,
          default_label:`默认策略（${defaults.claude}）`,
          allow_custom:false,
          options:claudeOptions
        },
        grok:{
          default_model:defaults.grok,
          default_label:`默认模型（${defaults.grok}）`,
          allow_custom:false,
          options:grokOptions
        },
        'cloudbase-image':{
          default_model:defaults['cloudbase-image'],
          default_label:`默认模型（${defaults['cloudbase-image']}）`,
          allow_custom:false,
          options:cbOptions
        },
        alice:{
          default_model:defaults.alice,
          default_label:'默认通道（远端飞书协同）',
          allow_custom:false,
          options:aliceOptions
        },
        ...customExecutors
      }
    }
  }
  interruption(task,batchCtx=null) {
    if(task.status!=='已分派') return null
    if(batchCtx?.interruptionByTask && batchCtx.interruptionByTask.has(task.id)) {
      return batchCtx.interruptionByTask.get(task.id)
    }
    const recent=this.ledger.db.prepare("SELECT event,actor,detail,ts FROM task_events WHERE task_id=? AND event IN ('执行中','执行中断','已分派') ORDER BY id DESC LIMIT 4").all(task.id)
    const i=recent.findIndex(e=>e.event==='执行中断')
    if(!(i>=0 && recent.slice(0,i).every(e=>e.event==='已分派' && e.actor==='hub'))) {
      if(batchCtx?.interruptionByTask) batchCtx.interruptionByTask.set(task.id,null)
      return null
    }
    let category='unknown'
    try {
      category=this.ledger.db.prepare('SELECT category FROM task_failures WHERE task_id=? ORDER BY id DESC LIMIT 1').get(task.id)?.category || 'unknown'
    } catch {}
    const out={detail:recent[i].detail,ts:recent[i].ts,category}
    if(batchCtx?.interruptionByTask) batchCtx.interruptionByTask.set(task.id,out)
    return out
  }
  computeMetrics(task,activeRun,preloadedRuns=null) {
    const runs=preloadedRuns ?? this.ledger.db.prepare('SELECT id,state,provider,model,tokens,actual_cost_usd,attribution_mode,launched_at,updated_at FROM task_runs WHERE task_id=? ORDER BY reserved_at').all(task.id)
    let duration=0, hasDuration=false, tokensSumVal=0, hasKnownTokens=false, usdSum=0, hasKnownUsd=false
    let mode=task.assignee && this.approxExecutors.has(task.assignee) ? 'approx' : null
    const nowMs=Date.now()
    for(const r of runs) {
      if(r.launched_at) {
        const startMs=Date.parse(r.launched_at)
        const endMs=r.state==='launched' ? nowMs : Date.parse(r.updated_at)
        if(Number.isFinite(startMs) && Number.isFinite(endMs) && endMs>=startMs) {
          duration+=(endMs-startMs)/1000
          hasDuration=true
        }
      }
      if(r.tokens!==null && r.tokens!==undefined) {tokensSumVal+=r.tokens; hasKnownTokens=true}
      if(r.actual_cost_usd!==null && r.actual_cost_usd!==undefined) {usdSum+=r.actual_cost_usd; hasKnownUsd=true}
      if(r.attribution_mode==='approx') mode='approx'
      else if(r.attribution_mode==='exact' && mode!=='approx') mode='exact'
      else if(r.attribution_mode==='unknown' && !mode) mode='unknown'
    }
    if(task.assignee==='grok' || task.assignee==='cloudbase-image') {hasKnownTokens=false; hasKnownUsd=false; mode='approx'}
    const latestRun=activeRun || (runs.length ? runs[runs.length-1] : null)
    return {
      duration_seconds:hasDuration ? Math.max(0,Math.round(duration)) : null,
      tokens_known:hasKnownTokens ? tokensSumVal : (runs.length===0 && task.tokens_used>0 ? task.tokens_used : null),
      actual_cost_usd:hasKnownUsd ? Number(usdSum.toFixed(4)) : null,
      attribution_mode:mode || (runs.length ? 'unknown' : null),
      active_run:activeRun || null,
      latest_run:latestRun || null
    }
  }
  resolveTaskModelInfo(task,activeRun,latestRun,defaultModels=null) {
    const manualModel=task.spec?.manual_model
      ? formatRouteModel(task.spec.manual_provider,task.spec.manual_model)
      : null
    const targetSpecModel=task.spec?.target_model
      ? formatRouteModel(task.spec.target_provider,task.spec.target_model)
      : (typeof task.spec?.model==='string' && task.spec.model.trim() ? task.spec.model.trim() : null)
    if(task.status==='执行中' && activeRun?.model) {
      return {
        active_provider:activeRun.provider || null,
        active_model:activeRun.model,
        execution_model:formatRouteModel(activeRun.provider,activeRun.model),
        manual_model:manualModel,
        model_source:manualModel ? 'manual' : 'runtime'
      }
    }
    if(['待拆解','已分派'].includes(task.status)) {
      if(manualModel) {
        return {
          active_provider:task.spec?.manual_provider || null,
          active_model:task.spec.manual_model,
          execution_model:manualModel,
          manual_model:manualModel,
          model_source:'manual'
        }
      }
      if(targetSpecModel) {
        return {
          active_provider:task.spec?.target_provider || null,
          active_model:task.spec?.target_model || task.spec?.model || null,
          execution_model:targetSpecModel,
          manual_model:null,
          model_source:'preset'
        }
      }
      if(latestRun?.model) {
        return {
          active_provider:latestRun.provider || null,
          active_model:latestRun.model,
          execution_model:formatRouteModel(latestRun.provider,latestRun.model),
          manual_model:null,
          model_source:'last_run'
        }
      }
      const defs=defaultModels || this.defaultModelsSnapshot()
      const defMdl=task.assignee ? (defs[task.assignee] || null) : null
      return {
        active_provider:defMdl?.includes('/') ? defMdl.split('/')[0] : null,
        active_model:defMdl?.includes('/') ? defMdl.slice(defMdl.indexOf('/')+1) : defMdl,
        execution_model:defMdl,
        manual_model:null,
        model_source:'default'
      }
    }
    if(latestRun?.model) {
      return {
        active_provider:latestRun.provider || null,
        active_model:latestRun.model,
        execution_model:formatRouteModel(latestRun.provider,latestRun.model),
        manual_model:manualModel,
        model_source:manualModel ? 'manual' : 'settled'
      }
    }
    const fallback=manualModel || targetSpecModel || null
    return {
      active_provider:task.spec?.manual_provider || task.spec?.target_provider || null,
      active_model:task.spec?.manual_model || task.spec?.target_model || null,
      execution_model:fallback,
      manual_model:manualModel,
      model_source:manualModel ? 'manual' : (fallback ? 'preset' : null)
    }
  }
  quotaWaitingResetAt(task) {
    const role=roleOf(task.assignee)
    const providers=new Set((this.policy().roleModels?.[role] || []).map(route=>route.provider))
    if(role==='gemini' || role==='claude') providers.add('antigravity')
    const rows=(this.source.snapshot().rows || []).filter(row=>providers.has(row.provider))
    return rows.flatMap(row=>row.windows || []).filter(window=>window.remaining_pct<20 && Date.parse(window.resets_at_utc)>Date.now())
      .map(window=>window.resets_at_utc).sort()[0]
      || null
  }
  quotaWaitingDetail(task) {
    const role=roleOf(task.assignee)
    const providers=new Set((this.policy().roleModels?.[role] || []).map(route=>route.provider))
    if(role==='gemini' || role==='claude') providers.add('antigravity')
    const rows=(this.source.snapshot().rows || []).filter(row=>providers.has(row.provider))
    const reset=this.quotaWaitingResetAt(task)
    const read=rows.flatMap(row=>[row.provider_read_at,...(row.windows || []).map(window=>window.provider_read_at)]).filter(Boolean).sort().at(-1)
    const format=timestamp=>new Date(timestamp).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+' (UTC+8)'
    return '当前额度窗口受保护，等待恢复'+(read ? ' · 读数 '+format(read) : '')+(reset ? ' · 重置 '+format(reset) : '')
  }
  waitingMetadata(task,waiting,batchCtx=null) {
    const db=this.ledger.db
    const queue=batchCtx?.queueByTask
      ? (batchCtx.queueByTask.get(task.id) || null)
      : ((batchCtx?.queueRows ?? db.prepare("SELECT task_id,queued_at,pool,reason,detail FROM dispatch_queue ORDER BY COALESCE(queued_at,''),rowid").all())
          .find(row=>row.task_id===task.id) || null)
    const queueDefaults={
      waiting_dependency:{reason:'waiting_dependency',recovery:'automatic',actions:['cancel']},
      waiting_node_health:{reason:'waiting_node_health',recovery:'automatic_or_manual',actions:['switch_node','cancel']},
      waiting_breaker:{reason:'waiting_breaker',recovery:'automatic',actions:['cancel']},
      waiting_quota:{reason:'waiting_quota',recovery:'automatic',actions:['cancel']},
      pool_busy:{reason:'pool_busy',recovery:'automatic_or_manual',actions:['pause','cancel']},
      waiting_manual:{reason:'waiting_manual',recovery:'manual',actions:['retry','switch_assignee','switch_node']},
      alice_split:{reason:'alice_split',recovery:'automatic',actions:[]}
    }
    let meta=queue ? (queueDefaults[queue.reason] || queueDefaults.waiting_manual) : null
    if(!meta) {
      const waitingDefaults={
        '已暂停':{reason:'paused',recovery:'manual',actions:['resume','cancel']},
        '阻塞待裁决':{reason:'review_blocked',recovery:'manual',actions:['resolve']},
        '待对账':{reason:'reconciling',recovery:'manual',actions:['reconcile']},
        '待门禁确认':{reason:'gate_question',recovery:'manual',actions:['approve_gate','deny_gate']},
        '死信待重投':{reason:'dead_letter',recovery:'manual',actions:['requeue']},
        '执行中断':{reason:'execution_failed',recovery:'manual',actions:['retry','switch_assignee']},
        '待父任务':{reason:'dependency',recovery:'automatic_or_manual',actions:['cancel']},
        '待节点就绪':{reason:'waiting_node_health',recovery:'automatic_or_manual',actions:['switch_node','cancel']},
        '执行器熔断':{reason:'waiting_breaker',recovery:'automatic',actions:['cancel']},
        '待额度窗口':{reason:'waiting_quota',recovery:'automatic',actions:['cancel']},
        '未就绪':{reason:'not_ready',recovery:'manual',actions:['edit']},
        '待人工确认':task.status==='已分派'
          ? {reason:'waiting_manual',recovery:'manual',actions:['retry','switch_assignee','switch_node']}
          : {reason:'manual_confirmation',recovery:'manual',actions:['approve','reject']},
        '待启动':{reason:'ready_to_start',recovery:'manual',actions:['dispatch']},
        '待分派':{reason:'unassigned',recovery:'manual',actions:['assign']},
        '待审查':{reason:'review',recovery:'automatic_or_manual',actions:['review']},
        '执行中':{reason:'running',recovery:'manual',actions:['pause','cancel']}
      }
      meta=waitingDefaults[waiting.waiting_on] || {
        reason:waiting.waiting_on || 'unknown',
        recovery:'manual',
        actions:[]
      }
    }
    let nextCheckAt=null
    if(meta.reason==='waiting_breaker' && queue?.pool) {
      nextCheckAt=this.breakerState(queue.pool)?.retry_at || null
    } else if(meta.reason==='waiting_quota') {
      nextCheckAt=this.quotaWaitingResetAt(task)
    }
    return {
      waiting_reason:meta.reason,
      recovery_mode:meta.recovery,
      next_check_at:nextCheckAt,
      allowed_actions:meta.actions,
      ...(queue?.detail ? {queue_detail:queue.detail} : {})
    }
  }
  computeWaiting(task,run,collaborationState,interrupted,batchCtx=null) {
    const db=this.ledger.db
    if(task.paused_at) return {waiting_on:'已暂停',blocker_detail:'已手动暂停',queue_position:null,queued_seconds:null}
    if(task.dead_lettered_at) {
      return {waiting_on:'死信待重投',blocker_detail:'连续失败已达到死信阈值，人工重投后才能继续执行',queue_position:null,queued_seconds:null}
    }
    if(collaborationState==='阻塞待裁决') {
      return {waiting_on:'阻塞待裁决',blocker_detail:'两轮审查仍有阻断项，等待人工裁决',queue_position:null,queued_seconds:null}
    }
    if(task.status==='执行中' && run?.state==='reconciling') {
      return {waiting_on:'待对账',blocker_detail:'远端用量待核对，已暂停重派',queue_position:null,queued_seconds:null}
    }
    if(task.status==='已分派' && hasPendingGateQuestion(task)) {
      const pq=task.spec.pending_question
      return {
        waiting_on:'待门禁确认',
        blocker_detail:`${pq.question || '执行者申请放开外网检索门禁'}${pq.reason ? ' — '+pq.reason : ''}`,
        queue_position:null,
        queued_seconds:null
      }
    }
    const queueRows=batchCtx?.queueRows ?? db.prepare('SELECT task_id,queued_at,pool,reason,detail FROM dispatch_queue ORDER BY COALESCE(queued_at,\'\'),rowid').all()
    const qIdx=batchCtx?.queueIndexByTask ? (batchCtx.queueIndexByTask.get(task.id) ?? -1) : queueRows.findIndex(q=>q.task_id===task.id)
    if(qIdx>=0 && task.status==='已分派') {
      const q=queueRows[qIdx]
      const qSec=q.queued_at ? Math.max(0,Math.round((Date.now()-Date.parse(q.queued_at))/1000)) : 0
      if(q.reason==='waiting_dependency') {
        return {waiting_on:'待父任务',blocker_detail:q.detail || '等待依赖任务验收通过',queue_position:null,queued_seconds:qSec}
      }
      if(q.reason==='waiting_node_health') {
        const blocker=task.spec?.node_health_blocker?.blocker_detail || q.detail || 'Win 节点健康检查未通过，已留在 Hub 排队等待恢复'
        return {waiting_on:'待节点就绪',blocker_detail:blocker,queue_position:qIdx+1,queued_seconds:qSec}
      }
      if(q.reason==='waiting_breaker') {
        const st=q.pool ? this.breakerState(q.pool) : null
        const retrySec=st?.retry_at ? Math.max(0,Math.round((Date.parse(st.retry_at)-Date.now())/1000)) : null
        return {waiting_on:'执行器熔断',blocker_detail:q.detail || (retrySec ? `执行器熔断中，预计 ${retrySec} 秒后重试` : '执行器熔断中，等待冷却后重试'),queue_position:qIdx+1,queued_seconds:qSec}
      }
      if(q.reason==='waiting_quota') {
        return {waiting_on:'待额度窗口',blocker_detail:q.detail || this.quotaWaitingDetail(task),queue_position:qIdx+1,queued_seconds:qSec}
      }
      if(q.reason==='waiting_manual') {
        return {waiting_on:'待人工确认',blocker_detail:q.detail || '当前派单门禁需要人工处理后再重试',queue_position:qIdx+1,queued_seconds:qSec}
      }
      const samePool=queueRows.filter(r=>r.pool===q.pool && r.reason==='pool_busy')
      const pos=Math.max(1,samePool.findIndex(r=>r.task_id===task.id)+1)
      return {waiting_on:'排队中',blocker_detail:`${q.pool || '执行'}池排队第 ${pos} 位 · 已等 ${qSec}s`,queue_position:pos,queued_seconds:qSec}
    }
    if(interrupted) {
      return {waiting_on:'执行中断',blocker_detail:interrupted.detail || '上次执行异常中断',queue_position:null,queued_seconds:null}
    }
    if(task.depends_on && ['待拆解','已分派'].includes(task.status)) {
      let dep=batchCtx?.tasksById?.get(task.depends_on) || null
      if(!dep) {try {dep=this.ledger.task(task.depends_on)} catch {}}
      if(dep && dep.status!=='已通过') {
        const depCollab=this.collaboration?.status(dep.id,batchCtx)
        const extra=depCollab==='阻塞待裁决'?'（前置任务阻塞待裁决）':dep.reject_count>0 && dep.status==='已分派'?'（前置任务已打回）':''
        return {waiting_on:'待父任务',blocker_detail:`等待前置任务「${dep.title}」通过${extra}`,queue_position:null,queued_seconds:null}
      }
    }
    const childrenOf=tid=>batchCtx?.childrenByParent ? (batchCtx.childrenByParent.get(tid) || []) : this.ledger.children(tid)
    const pausedTask=t=>Boolean(t?.paused_at)
    if(task.status==='已分派') {
      if(this.readinessEnforced(task,batchCtx?.policy)) {
        const missing=this.readinessIssues(task)
        if(missing.length) {
          return {waiting_on:'未就绪',blocker_detail:`任务书未达就绪线，缺少：${missing.join('、')}`,queue_position:null,queued_seconds:null}
        }
      }
      const recentEvs=batchCtx?.recentNonTitleEventsByTask
        ? (batchCtx.recentNonTitleEventsByTask.get(task.id) || [])
        : db.prepare("SELECT event,detail FROM task_events WHERE task_id=? AND event<>'标题整理' ORDER BY id DESC LIMIT 2").all(task.id)
      const lastReject=recentEvs[0]?.event==='拒绝派单'
        ? recentEvs[0]
        : (recentEvs[0]?.event==='自动流水线异常' && recentEvs[1]?.event==='拒绝派单' ? recentEvs[1] : null)
      if(lastReject?.event==='拒绝派单') {
        if(/BALANCE_CONFIRMATION_REQUIRED/.test(lastReject.detail)) {
          return {waiting_on:'待人工确认',blocker_detail:'共享池余额低于 $5 保护线，需人工确认',queue_position:null,queued_seconds:null}
        }
        if(/WINDOW_PROTECTION|STALE_QUOTA|UNKNOWN_QUOTA/.test(lastReject.detail)) {
          return {waiting_on:'待额度窗口',blocker_detail:this.quotaWaitingDetail(task),queue_position:null,queued_seconds:null}
        }
        if(/AGY_CLI_MISSING|AGY_AUTH_UNREADY|AGY_ACCOUNT_MISMATCH|AGY_AUTH_INCOMPATIBLE|AGY_AUTH_TIMEOUT/.test(lastReject.detail)) {
          const curAuth=agyAgents.has(task.assignee) && (task.execution_node || 'mac')!=='win'
            ? this.agyAuthInfo({trigger:false})
            : null
          if(curAuth?.ready) {
            return {
              waiting_on:'待启动',
              blocker_detail:'Antigravity 登录态已核验恢复就绪，仅重试本任务即可继续（无需重建父任务）',
              queue_position:null,
              queued_seconds:null
            }
          }
          const detail=curAuth && curAuth.state!=='unprobed'
            ? `${curAuth.summary} · 下一步：${curAuth.nextStep}`
            : lastReject.detail
          return {waiting_on:'待人工确认',blocker_detail:detail,queue_position:null,queued_seconds:null}
        }
      }
      const children=childrenOf(task.id)
      if(children.some(c=>c.status!=='已通过')) {
        return {waiting_on:'待父任务',blocker_detail:'等待全部子任务验收通过',queue_position:null,queued_seconds:null}
      }
      if(pausedTask(task)) {
        const pEv=batchCtx?.pausedEventByTask
          ? (batchCtx.pausedEventByTask.get(task.id) || null)
          : db.prepare("SELECT detail FROM task_events WHERE task_id=? AND event='已暂停' ORDER BY id DESC LIMIT 1").get(task.id)
        return {waiting_on:'已暂停',blocker_detail:pEv?.detail || '任务已手动暂停，点击「继续执行」恢复运行',queue_position:null,queued_seconds:null}
      }
      return {waiting_on:'待启动',blocker_detail:'已分派，点击「开始执行」或等智能巡检',queue_position:null,queued_seconds:null}
    }
    if(task.status==='执行中') {
      const kids=childrenOf(task.id)
      if(kids.length>0 && kids.every(c=>c.status==='已通过')) {
        return {waiting_on:'待人工确认',blocker_detail:`全部 ${kids.length} 个子任务已通过，等待刷新状态后验收`,queue_position:null,queued_seconds:null}
      }
      if(!task.run_id) {
        const pendingKids=kids.filter(c=>c.status!=='已通过')
        if(pausedTask(task) || (pendingKids.length>0 && pendingKids.every(c=>c.status==='已分派' && pausedTask(c)))) {
          return {waiting_on:'已暂停',blocker_detail:'子任务已手动暂停，点击「继续执行」恢复运行',queue_position:null,queued_seconds:null}
        }
        return {waiting_on:'待父任务',blocker_detail:'等待子任务全部完成',queue_position:null,queued_seconds:null}
      }
      if(task.assignee==='alice') return {waiting_on:'待人工确认',blocker_detail:'等待远端协同回执',queue_position:null,queued_seconds:null}
      const runModel=run?.model
        ? formatRouteModel(run.provider,run.model)
        : (task.spec?.manual_model ? formatRouteModel(task.spec.manual_provider,task.spec.manual_model) : '')
      const dispName=agentDisplayName(task.assignee)
      return {
        waiting_on:'执行中',
        blocker_detail:runModel ? `${dispName} 正在运行 · 当前模型 ${runModel}` : `${dispName} 正在运行`,
        queue_position:null,
        queued_seconds:null
      }
    }
    if(task.status==='待验收') {
      const kids=childrenOf(task.id)
      if(kids.length>0) {
        const pending=kids.filter(c=>c.status!=='已通过').length
        if(pending>0) {
          return {waiting_on:'待父任务',blocker_detail:`尚有 ${pending}/${kids.length} 个子任务未通过，暂不可批准`,queue_position:null,queued_seconds:null}
        }
      }
      const opt=this.collaboration?.option(task.id,batchCtx)
      if(opt?.review) {
        const reviews=this.collaboration.records(task.id,batchCtx).filter(r=>r.kind==='review')
        const last=reviews.at(-1)
        const verdict=last && this.collaboration.verdict(last,batchCtx)
        if(!last || !verdict || verdict.blockers.length>0) {
          return {waiting_on:'待审查',blocker_detail:'已开启只读审查，需完成审查无阻断后再通过',queue_position:null,queued_seconds:null}
        }
      }
      return {waiting_on:'待人工确认',blocker_detail:kids.length>0?`全部 ${kids.length} 个子任务已通过，等待人工验收通过或打回`:'产物已就绪，等待人工验收通过或打回',queue_position:null,queued_seconds:null}
    }
    if(task.status==='待拆解') return {waiting_on:'待分派',blocker_detail:'尚未指定执行者',queue_position:null,queued_seconds:null}
    return {waiting_on:task.status,blocker_detail:'',queue_position:null,queued_seconds:null}
  }
  diffSummaryFor(task) {
    if(!task.worktree_path || !['待验收','已通过'].includes(task.status)) return null
    const key=`${task.id}:${task.status_version}`
    if(this.diffCache.has(key)) return this.diffCache.get(key)
    let summary=null
    try {
      summary=diffWorktree(task,path.join(this.root,'workspaces',task.id),{includePatch:false})?.summary || null
    } catch {}
    putBounded(this.diffCache,key,summary,512)
    return summary
  }
  diffDetail(id) {
    const task=this.ledger.task(id)
    if(!task.worktree_path) return {summary:null,files:[],patch:'',truncated:false}
    const isSettled=!task.run_id && ['待验收','已通过','已打回'].includes(task.status)
    let cacheKey=null
    if(isSettled) {
      let repoHeadMtime=0
      try {
        if(task.repository) {
          const rh=path.join(task.repository,'.git','HEAD')
          repoHeadMtime=fs.statSync(rh).mtimeMs
        }
      } catch {}
      cacheKey=`${task.id}:${task.status_version}:${task.updated_at}:${repoHeadMtime}`
      const hit=this.diffDetailCache.get(cacheKey)
      const ttlMs=task.status==='待验收' ? 2500 : 60000
      if(hit && Date.now()-hit.at<ttlMs) return hit.value
    }
    const res=diffWorktree(task,path.join(this.root,'workspaces',task.id),{includePatch:true})
    if(!res) return {summary:null,files:[],patch:'',truncated:false}
    const out={...res,patch:redact(res.patch || '',this.cfg)}
    if(cacheKey) putBounded(this.diffDetailCache,cacheKey,{at:Date.now(),value:out},96)
    return out
  }
  _manifestCacheKey(task) {
    const isTerminal=(task.status==='已通过' || task.status==='已打回') && !task.run_id
    return isTerminal ? `${task.id}:${task.status_version}:${(task.artifacts || []).length}` : null
  }
  manifestDetail(id) {
    const task=this.ledger.task(id)
    const cacheKey=this._manifestCacheKey(task)
    if(cacheKey && this.manifestCache.has(cacheKey)) return this.manifestCache.get(cacheKey)
    const diff=task.worktree_path ? diffWorktree(task,path.join(this.root,'workspaces',task.id),{includePatch:false}) : null
    const manifest=buildTaskArtifactManifest(task,diff)
    if(cacheKey) putBounded(this.manifestCache,cacheKey,manifest,256)
    return manifest
  }
  async manifestDetailAsync(id) {
    const task=this.ledger.task(id)
    const cacheKey=this._manifestCacheKey(task)
    if(cacheKey && this.manifestCache.has(cacheKey)) return this.manifestCache.get(cacheKey)
    const diff=task.worktree_path ? diffWorktree(task,path.join(this.root,'workspaces',task.id),{includePatch:false}) : null
    const asyncBuilder=this._buildTaskArtifactManifestAsync ||
      (typeof outputMod.buildTaskArtifactManifestAsync==='function' ? outputMod.buildTaskArtifactManifestAsync : null)
    const manifest=asyncBuilder
      ? await asyncBuilder(task,diff)
      : buildTaskArtifactManifest(task,diff)
    if(cacheKey) putBounded(this.manifestCache,cacheKey,manifest,256)
    return manifest
  }
  view(task,batchCtx=null) {
    const hasOutputImages=isGenerativeMediaTask(task) && (task.artifacts || []).some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/'))
    let media_evaluations=null
    if(hasOutputImages) {
      if(batchCtx?.evalsByTask) {
        media_evaluations=batchCtx.evalsByTask.get(task.id) || []
      } else {
        try {media_evaluations=listTaskEvaluations(this.ledger.db,task.id)} catch {media_evaluations=[]}
      }
    }
    const link=this.collaboration?.link?.(task.id,batchCtx)
    const opt=this.collaboration?.option?.(task.id,batchCtx)
    const hasCollabPipeline=Boolean(!link && (opt?.blind || opt?.review))
    let collabRecords=null
    let collabTasksMap=batchCtx?.tasksById || null
    if(hasCollabPipeline && !task.run_id && ['已通过','已打回'].includes(task.status)) {
      collabRecords=this.collaboration.records(task.id,batchCtx)
      if(!collabTasksMap && collabRecords.length) {
        collabTasksMap=new Map()
        for(const r of collabRecords) {
          try {collabTasksMap.set(r.job_id,this.ledger.task(r.job_id))} catch {}
        }
      }
    }
    const settledKey=settledViewKey(task,link,opt,collabRecords,collabTasksMap)
    if(settledKey) {
      const hit=this.settledViewCache.get(task.id)
      if(hit && hit.key===settledKey) {
        return {
          ...task,
          ...hit.core,
          ...(media_evaluations!==null && {media_evaluations})
        }
      }
    }
    const checksList=this.taskChecks(task,batchCtx)
    const collabPipeline=hasCollabPipeline ? this.collaboration.view(task.id,batchCtx) : null
    const run=task.run_id && (batchCtx?.runsById ? batchCtx.runsById.get(task.run_id) : this.run(task.run_id))
    const collaboration=this.collaboration?.status(task.id,batchCtx)
    const interrupted=this.interruption(task,batchCtx)
    const waiting=this.computeWaiting(task,run,collaboration,interrupted,batchCtx)
    const metrics=this.computeMetrics(task,run,batchCtx?.runsByTask ? (batchCtx.runsByTask.get(task.id) || []) : null)
    const modelInfo=this.resolveTaskModelInfo(task,run,metrics.latest_run,batchCtx?.defaultModels)
    const diff_summary=this.diffSummaryFor(task)
    const opsBadge=link ? null : computeOpsBadge(task,checksList,diff_summary,collabPipeline)
    if(opsBadge) opsBadge.detail=redact(opsBadge.detail,this.cfg)
    const pol=batchCtx?.policy || this.policy()
    const missingIssues=this.readinessIssues(task)
    const hasPriorRuns=batchCtx?.runsByTask
      ? (batchCtx.runsByTask.get(task.id) || []).length>0
      : Boolean(metrics.latest_run)
    const watchdog=this._evaluateWatchdogForTask(task,{run,waiting,interrupted,hasPriorRuns,batchCtx})
    const core={
      task_scope:taskScope(task,link),
      ...(task.status==='待验收' && {auto_release_target:pol.autoReleaseOnApprove!==false ? releaseTarget(task,this.root) : null}),
      ...(run && {run_state:run.state}),
      ...(collaboration && {collaboration_state:collaboration}),
      ...(link && {managed_job:true,collab_parent_id:link.task_id,collab_kind:link.kind,collab_round:link.round}),
      ...(collabPipeline && {collab_pipeline:collabPipeline}),
      ...(interrupted && {interrupted}),
      waiting_on:waiting.waiting_on,
      blocker_detail:waiting.blocker_detail,
      queue_position:waiting.queue_position,
      queued_seconds:waiting.queued_seconds,
      ...this.waitingMetadata(task,waiting,batchCtx),
      readiness:{ready:missingIssues.length===0,missing:missingIssues,enforced:this.readinessEnforced(task,pol)},
      checks:checksList,
      checks_summary:this.checksSummary(checksList),
      duration_seconds:metrics.duration_seconds,
      tokens_known:metrics.tokens_known,
      actual_cost_usd:metrics.actual_cost_usd,
      attribution_mode:metrics.attribution_mode,
      active_provider:modelInfo.active_provider,
      active_model:modelInfo.active_model,
      execution_model:modelInfo.execution_model,
      manual_model:modelInfo.manual_model,
      model_source:modelInfo.model_source,
      heartbeat_at:watchdog.heartbeat_at,
      watchdog,
      ...(diff_summary && {diff_summary}),
      ops_badge:opsBadge
    }
    if(settledKey) {
      putBounded(this.settledViewCache,task.id,{key:settledKey,core},1024)
    }
    return {
      ...task,
      ...core,
      ...(media_evaluations!==null && {media_evaluations})
    }
  }
  views(tasks=this.ledger.list(),opts={}) {
    if(!tasks.length) return []
    const db=this.ledger.db
    const policy=this.policy()
    const explicitNowMs=typeof opts?.nowMs==='number' && Number.isFinite(opts.nowMs) ? opts.nowMs : null
    const nowMs=explicitNowMs ?? this._watchdogClock()
    const fullListStamp=explicitNowMs===null ? (tasks._fullListStamp || null) : null
    const readQueueRows=()=>{
      this._stmtListQueue ||= db.prepare("SELECT task_id,queued_at,pool,reason,detail FROM dispatch_queue ORDER BY COALESCE(queued_at,''),rowid")
      return this._stmtListQueue.all()
    }
    let queueRows
    if(fullListStamp) {
      if(this._queueMemo?.stamp===fullListStamp) {
        queueRows=this._queueMemo.rows
      } else {
        queueRows=readQueueRows()
        this._queueMemo={stamp:fullListStamp,rows:queueRows}
      }
      const hasLiveClock=queueRows.length>0 || tasks.some(t=>t.status==='执行中' && Boolean(t.run_id))
      const timeBucket=hasLiveClock ? String(Math.floor(nowMs/1000)) : 'static'
      const agyStamp=this.agyAuthInfo({trigger:false})?.checkedAt || ''
      const breakerStamp=this.breakers.size
        ? [...this.breakers.entries()].map(([k,v])=>{
            const eff=this.breakerState(k)
            return `${k}:${eff.state}:${v.failures}:${v.openedAt}`
          }).join(',')
        : ''
      const watchdogStamp=this._computeWatchdogStamp(tasks,policy,nowMs)
      const memoStamp=`${fullListStamp}|${this.source?.lastFingerprint || ''}|${policy._stamp || ''}|${agyStamp}|${breakerStamp}|${watchdogStamp}|${timeBucket}`
      if(this.viewsMemo.stamp===memoStamp) {
        const copy=this.viewsMemo.items.map(v=>({...v}))
        Object.defineProperty(copy,'_memoStamp',{value:memoStamp,enumerable:false})
        return copy
      }
      const computed=this._computeViewsBatch(tasks,db,policy,queueRows,true,nowMs)
      this.viewsMemo={stamp:memoStamp,items:computed}
      const copy=computed.map(v=>({...v}))
      Object.defineProperty(copy,'_memoStamp',{value:memoStamp,enumerable:false})
      return copy
    }
    return this._computeViewsBatch(tasks,db,policy,queueRows || readQueueRows(),false,nowMs)
  }
  _computeViewsBatch(tasks,db,policy,queueRows,isFullList,nowMs=this._watchdogClock()) {
    const tasksById=new Map(tasks.map(t=>[t.id,t]))
    const queueByTask=new Map()
    const queueIndexByTask=new Map()
    for(let i=0;i<queueRows.length;i++) {
      const q=queueRows[i]
      queueByTask.set(q.task_id,q)
      queueIndexByTask.set(q.task_id,i)
    }
    let childrenByParent=null
    if(isFullList) {
      childrenByParent=new Map()
      for(let i=tasks.length-1;i>=0;i--) {
        const t=tasks[i]
        if(!t.parent_id) continue
        let arr=childrenByParent.get(t.parent_id)
        if(!arr) {arr=[]; childrenByParent.set(t.parent_id,arr)}
        arr.push(t)
      }
    }
    const collabOptionsByTask=new Map()
    const collabRecordsByTask=new Map()
    const collabLinksByJob=new Map()
    if(this.collaboration) {
      try {
        for(const row of db.prepare('SELECT * FROM task_collaboration').all()) {
          collabOptionsByTask.set(row.task_id,row)
        }
        for(const row of db.prepare('SELECT * FROM collaboration_jobs ORDER BY round,rowid').all()) {
          collabLinksByJob.set(row.job_id,row)
          let list=collabRecordsByTask.get(row.task_id)
          if(!list) {list=[]; collabRecordsByTask.set(row.task_id,list)}
          list.push(row)
        }
      } catch {}
    }
    const evalsByTask=new Map()
    const imgTaskIds=tasks
      .filter(t=>isGenerativeMediaTask(t) && (t.artifacts || []).some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/')))
      .map(t=>t.id)
    if(imgTaskIds.length>0) {
      try {
        const allEvals=queryInChunks(db,ph=>`SELECT * FROM media_evaluations WHERE task_id IN (${ph}) ORDER BY artifact ASC`,imgTaskIds)
        for(const row of allEvals) {
          let anomalies=[]
          try {const p=JSON.parse(row.anomalies_json || '[]'); if(Array.isArray(p)) anomalies=p} catch {}
          const hydrated={
            task_id:row.task_id,
            artifact:row.artifact,
            evaluator_lead:row.evaluator_lead,
            evaluator_model:row.evaluator_model,
            has_person:Boolean(row.has_person),
            face_consistent:Boolean(row.face_consistent),
            has_anomaly:Boolean(row.has_anomaly),
            anomalies,
            composition_score:row.composition_score,
            lighting_score:row.lighting_score,
            score:row.score,
            summary:row.summary,
            evaluated_at:row.evaluated_at
          }
          if(!evalsByTask.has(row.task_id)) evalsByTask.set(row.task_id,[])
          evalsByTask.get(row.task_id).push(hydrated)
        }
      } catch {}
    }
    const activeTasks=tasks.filter(t=>{
      const link=collabLinksByJob.get(t.id) || null
      const opt=collabOptionsByTask.get(t.id) || null
      const recs=(!link && (opt?.blind || opt?.review)) ? (collabRecordsByTask.get(t.id) || []) : null
      const key=settledViewKey(t,link,opt,recs,tasksById)
      if(!key) return true
      const hit=this.settledViewCache.get(t.id)
      return !hit || hit.key!==key
    })
    const activeIds=activeTasks.map(t=>t.id)
    if(!isFullList && activeIds.length>0) {
      childrenByParent=new Map()
      const childRows=queryInChunks(db,ph=>`SELECT id,parent_id,status,paused_at,updated_at,created_at,spec_json FROM tasks WHERE parent_id IN (${ph})`,activeIds)
      for(const c of childRows) {
        let spec={}
        try {const p=JSON.parse(c.spec_json || '{}'); if(p && typeof p==='object' && !Array.isArray(p)) spec=p} catch {}
        const hydratedChild={...c,spec}
        let arr=childrenByParent.get(c.parent_id)
        if(!arr) {arr=[]; childrenByParent.set(c.parent_id,arr)}
        arr.push(hydratedChild)
      }
      const missingDepIds=[...new Set(activeTasks.map(t=>t.depends_on).filter(depId=>depId && !tasksById.has(depId)))]
      if(missingDepIds.length>0) {
        for(const depRow of queryInChunks(db,ph=>`SELECT id,title,status,reject_count,updated_at,created_at,spec_json FROM tasks WHERE id IN (${ph})`,missingDepIds)) {
          let spec={}
          try {const p=JSON.parse(depRow.spec_json || '{}'); if(p && typeof p==='object' && !Array.isArray(p)) spec=p} catch {}
          tasksById.set(depRow.id,{...depRow,spec})
        }
      }
    }
    const runsByTask=new Map()
    const runsById=new Map()
    const latestOutcomeEventByTask=new Map()
    const latestEventAtByTask=new Map()
    const interruptionByTask=new Map()
    const recentNonTitleEventsByTask=new Map()
    const pausedEventByTask=new Map()
    if(activeIds.length>0) {
      const batchRuns=queryInChunks(db,ph=>`SELECT * FROM task_runs WHERE task_id IN (${ph}) ORDER BY reserved_at`,activeIds)
      for(const r of batchRuns) {
        runsById.set(r.id,r)
        if(!runsByTask.has(r.task_id)) runsByTask.set(r.task_id,[])
        runsByTask.get(r.task_id).push(r)
      }
      const needOutcomeEventIds=activeIds.filter(tid=>!(runsByTask.get(tid) || []).some(r=>r.state==='settled'))
      if(needOutcomeEventIds.length>0) {
        try {
          const outcomeRows=queryInChunks(
            db,
            ph=>`SELECT e.task_id, e.event FROM task_events e JOIN (
              SELECT task_id, MAX(id) AS max_id FROM task_events
              WHERE task_id IN (${ph}) AND event IN ('待验收','执行中断')
              GROUP BY task_id
            ) latest ON latest.max_id = e.id`,
            needOutcomeEventIds
          )
          for(const r of outcomeRows) latestOutcomeEventByTask.set(r.task_id,r.event)
        } catch {}
      }
      const assignedIds=activeTasks.filter(t=>t.status==='已分派').map(t=>t.id)
      if(assignedIds.length>0) {
        try {
          const intRows=queryInChunks(
            db,
            ph=>`SELECT task_id, event, actor, detail, ts FROM (
              SELECT task_id, event, actor, detail, ts,
                ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY id DESC) AS rn
              FROM task_events
              WHERE task_id IN (${ph}) AND event IN ('执行中','执行中断','已分派')
            ) WHERE rn <= 4 ORDER BY task_id, rn`,
            assignedIds
          )
          const recentByTask=new Map()
          for(const r of intRows) {
            let list=recentByTask.get(r.task_id)
            if(!list) {list=[]; recentByTask.set(r.task_id,list)}
            list.push(r)
          }
          const interruptedPending=new Map()
          for(const tid of assignedIds) {
            const recent=recentByTask.get(tid) || []
            const idx=recent.findIndex(e=>e.event==='执行中断')
            if(idx>=0 && recent.slice(0,idx).every(e=>e.event==='已分派' && e.actor==='hub')) {
              interruptedPending.set(tid,{detail:recent[idx].detail,ts:recent[idx].ts})
            } else {
              interruptionByTask.set(tid,null)
            }
          }
          if(interruptedPending.size>0) {
            const failCatByTask=new Map()
            try {
              const failRows=queryInChunks(
                db,
                ph=>`SELECT f.task_id, f.category FROM task_failures f JOIN (
                  SELECT task_id, MAX(id) AS max_id FROM task_failures
                  WHERE task_id IN (${ph}) GROUP BY task_id
                ) latest ON latest.max_id = f.id`,
                [...interruptedPending.keys()]
              )
              for(const f of failRows) failCatByTask.set(f.task_id,f.category)
            } catch {}
            for(const [tid,info] of interruptedPending.entries()) {
              interruptionByTask.set(tid,{detail:info.detail,ts:info.ts,category:failCatByTask.get(tid) || 'unknown'})
            }
          }
        } catch {}
        try {
          const nonTitleRows=queryInChunks(
            db,
            ph=>`SELECT task_id, event, detail FROM (
              SELECT task_id, event, detail,
                ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY id DESC) AS rn
              FROM task_events
              WHERE task_id IN (${ph}) AND event <> '标题整理'
            ) WHERE rn <= 2 ORDER BY task_id, rn`,
            assignedIds
          )
          for(const r of nonTitleRows) {
            let list=recentNonTitleEventsByTask.get(r.task_id)
            if(!list) {list=[]; recentNonTitleEventsByTask.set(r.task_id,list)}
            list.push(r)
          }
        } catch {}
      }
      const monitoredIds=activeTasks.filter(t=>t.status==='执行中' || t.status==='已分派').map(t=>t.id)
      if(monitoredIds.length>0) {
        try {
          const evRows=queryInChunks(
            db,
            ph=>`SELECT task_id, MAX(ts) AS last_ts FROM task_events WHERE task_id IN (${ph}) GROUP BY task_id`,
            monitoredIds
          )
          for(const r of evRows) {
            if(r.last_ts) latestEventAtByTask.set(r.task_id,r.last_ts)
          }
        } catch {}
      }
    }
    const hasWinRunning=activeTasks.some(t=>t.status==='执行中' && (t.execution_node || 'mac')==='win')
    const winNode=hasWinRunning && this.nodes ? this.nodes.get('win') : null
    const asyncCustomAgents=new Set()
    if(activeIds.length>0) {
      try {
        for(const a of (this.ledger?.plugins?.listCustomAgents?.() || [])) {
          if(a && ['mcp-worker','webhook'].includes(a.driver) && a.id) asyncCustomAgents.add(a.id)
        }
      } catch {}
    }
    const defaultModels=activeIds.length>0 ? this.defaultModelsSnapshot() : null
    const batchCtx={
      nowMs,
      winNode,
      asyncCustomAgents,
      queueRows,
      queueByTask,
      queueIndexByTask,
      evalsByTask,
      runsByTask,
      runsById,
      latestOutcomeEventByTask,
      latestEventAtByTask,
      recentNonTitleEventsByTask,
      pausedEventByTask,
      tasksById,
      childrenByParent,
      collabOptionsByTask,
      collabRecordsByTask,
      collabLinksByJob,
      interruptionByTask,
      policy,
      defaultModels
    }
    return tasks.map(t=>this.view(t,batchCtx))
  }
  async evaluateTaskMedia(taskId,{force=false}={}) {
    try {
      return await evaluateTaskImages({
        ledger:this.ledger,
        hubRoot:this.root,
        taskId,
        force,
        gateway:this.gateway,
        magpieDir:this.source?.directory,
        visionCaller:this.visionCaller,
        onUpdated:tid=>this.progress({task_id:tid,event:'负责人评图',ts:now()})
      })
    } catch {
      return []
    }
  }
  notifyAnomaly(id) {
    if(!this.anomalyNotify) return
    try {
      const v=this.view(this.ledger.task(id))
      void this.anomalyNotify.check(v)
    } catch {}
  }
  isAsyncPluginAgent(agentId) {
    const custom=this.ledger.plugins?.getCustomAgent?.(agentId)
    return Boolean(custom && (custom.driver==='mcp-worker' || custom.driver==='webhook'))
  }
  recover() {
    const l=this.ledger
    const strict=this.strictReconcile()
    const reconcilingIds=[]
    const toRevoke=[]
    l.tx(()=>{
      for(const t of l.list().filter(t=>t.run_id && t.assignee!=='alice' && !this.isAsyncPluginAgent(t.assignee))) {
        const r=this.run(t.run_id)
        if(r?.state==='reserved' && !r.gateway_key_id) {
          l.db.prepare('DELETE FROM task_runs WHERE id=?').run(r.id)
          l.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL WHERE id=?").run(t.id)
          l.event(t.id,'hub','已分派','已恢复未启动的预留运行')
          continue
        }
        if((t.assignee==='grok' || t.assignee==='dot' || t.assignee==='cloudbase-image' || agyAgents.has(t.assignee)) && r?.state==='launched' && !r.gateway_key_id) {
          l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',attribution_mode='unknown',updated_at=? WHERE id=?").run(now(),r.id)
          const label=t.assignee==='grok'?'Grok':t.assignee==='dot'?'本机 Codex':t.assignee==='cloudbase-image'?'CloudBase 批生图':'Antigravity CLI'
          l.finish(t.id,r.id,{amount:null,error:true,detail:`Hub 重启，${label} 回执未确认，可手动重试`})
          l.event(t.id,'hub','已分派','可手动重试 '+label)
          reconcilingIds.push(t.id)
          continue
        }
        if(!strict) {
          if(r?.gateway_key_id && !r.revoked_at) toRevoke.push(r)
          if(r) {
            l.db.prepare("UPDATE task_runs SET state='settled',outcome=?,updated_at=? WHERE id=?")
              .run(r.outcome==='complete'?'failed':(r.outcome || 'failed'),now(),r.id)
          }
          if(r?.state==='reconciling') {
            l.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL WHERE id=?").run(t.id)
            l.event(t.id,'hub','已分派','会员额度制已自动释放待对账状态，可直接重派')
          } else {
            l.finish(t.id,t.run_id,{amount:null,error:true,detail:'Hub 重启，未完成运行已自动释放（会员额度制免待对账）'})
            l.event(t.id,'hub','已分派','已释放未完成运行，可重新派单')
            reconcilingIds.push(t.id)
          }
          continue
        }
        if(!r) l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,outcome,reserved_at,updated_at)
          VALUES(?,?,?,'reconciling','unknown',?,?)`).run(t.run_id,t.id,'legacy:'+t.run_id,t.updated_at,now())
        else if(r.state!=='reconciling') this.setReconciling(r.id,r.outcome || 'unknown')
        l.event(t.id,'hub','待对账','重启前运行可能已触发远端请求，暂停重派')
        reconcilingIds.push(t.id)
      }

      // Self-heal any LEAF remote media/browser/GPU task that prematurely entered 待验收 without verified media files on disk
      for(const t of l.list().filter(x=>x.assignee==='alice' && x.status==='待验收' && l.children(x.id).length===0 && requiresAliceMediaDeliverable(x))) {
        if(hasVerifiedAliceMediaFiles(this.root,t.id,t.artifacts)) continue
        const ts=now()
        const newRunId=randomUUID()
        const charged=l.db.prepare('SELECT COALESCE(SUM(amount),0) AS amt FROM usage_entries WHERE task_id=?').get(t.id)?.amt || 0
        if(charged>0 && t.quota_account_id) {
          l.db.prepare('DELETE FROM usage_entries WHERE task_id=?').run(t.id)
          l.db.prepare('UPDATE quota_accounts SET used=MAX(0,used-?) WHERE id=?').run(charged,t.quota_account_id)
        }
        const provider=String(t.spec?.target_provider || t.spec?.gpu_target || 'remote-collab')
        const model=String(t.spec?.target_model || t.spec?.channel || 'alice_browser')
        l.db.prepare(`INSERT INTO task_runs(
          id,task_id,idempotency_key,state,provider,model,account,token_limit,cost_limit_usd,session_id,launched_at,reserved_at,updated_at
        ) VALUES(?,?,?,'launched',?,?,NULL,NULL,NULL,NULL,?,?,?)`).run(newRunId,t.id,`alice-recover:${newRunId}`,provider,model,ts,ts,ts)
        l.db.prepare("UPDATE tasks SET status='执行中',run_id=?,log_ref=? WHERE id=?").run(newRunId,'logs/'+t.id+'.log',t.id)
        l.event(t.id,'hub','执行中','状态纠偏：未检测到远端回传的有效图片/视频产物，已退回执行中继续等待产物返回')
      }
      // Recalculate all parent task approvable states on Hub startup (bottom-up / fixed-point):
      // - Parents whose direct children are all 已通过 converge from 执行中/已分派 (incl. stale alice-recover runs) to 待验收
      // - Parents in 待验收 that still have any unapproved direct child revert to 执行中
      let changed=true
      for(let pass=0;changed && pass<8;pass++) {
        changed=false
        for(const pt of l.list()) {
          if(!l.children(pt.id).length) continue
          const updated=l.syncParentStatus(pt.id,{
            reason:pt.status==='待验收'
              ? '状态纠偏：仍有直接子任务未通过，父任务恢复跟进子任务'
              : '状态纠偏：全部直接子任务已通过，父任务恢复待验收'
          })
          if(updated) changed=true
        }
      }
    })
    for(const r of toRevoke) void this.revoke(r)
    for(const id of reconcilingIds) this.notifyAnomaly(id)
    return strict ? this.reconcile() : Promise.resolve()
  }
  start(id,{idempotencyKey,expectedRoute,authorization,resume=false}={}) {
    const l=this.ledger
    const preTask=l.task(id)
    if(this.jobs.get(id)?.ctl?.signal?.aborted && preTask.status!=='执行中') {
      fail('该任务上一轮运行进程正在收尾退出，请稍候片刻再重新派发',409,'task_stopping_in_progress')
    }
    if(preTask.paused_at && resume!==true) fail('任务已手动暂停（后台自动派发已保持暂停）；如需恢复请传 resume:true、调用 POST /tasks/:id/resume 或手动调用 POST /tasks/:id/dispatch',409,'paused')
    const clearPause=()=>l.db.prepare('UPDATE tasks SET paused_at=NULL WHERE id=?').run(id)
    const directKids=l.children(id)
    if(preTask.paused_at && resume===true && preTask.status==='已分派' && this.collaboration?.option?.(id)?.blind && !this.collaboration.planSummary(id)) {
      const jobs=this.collaboration.records(id).map(record=>l.task(record.job_id)).filter(job=>job.status==='已分派' && job.paused_at)
      if(jobs.length) {
        l.tx(clearPause)
        for(const job of jobs) this.runPipelineStep(job.id,'继续双盲协作',()=>this.start(job.id,{resume:true}))
        return this.view(l.task(id))
      }
    }
    if(preTask.status==='执行中' && !preTask.run_id && directKids.some(c=>c.status==='已分派')) {
      l.tx(()=>{clearPause();l.event(id,'admin','执行中','恢复子任务执行')})
      for(const child of directKids.filter(c=>c.status==='已分派')) {
        const ct=l.task(child.id)
        if(!ct.assignee) continue
        try {this.start(ct.id,{resume})}
        catch {l.tx(()=>this.enqueue(ct.id,{pool:poolOf(ct.assignee),reason:'pool_busy'}))}
      }
      return this.view(l.task(id))
    }
    const result=l.tx(()=>{
      const t=l.task(id)
      if(agyAgents.has(t.assignee) && ((this.cfg.phase2?.agyEnabled!==true && !this.hasCustomAgy) ||
        (planAgents.has(t.assignee) && !this.collaboration?.allowsJob(t)))) {
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        return {code:agyGuard,message:'Antigravity CLI 派单等待启用或仅允许受管协作方案任务'}
      }
      if(codexAgents.has(t.assignee) && ((this.cfg.phase1?.codexEnabled!==true && !this.directConfig().enabled) ||
        (t.assignee!=='codex' && !this.collaboration?.allowsJob(t)))) {
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        return {code:codexGuard,message:'Codex 派单等待请求前计费硬上限通过验收'}
      }
      if(t.run_id && this.run(t.run_id)?.state==='reconciling') return {code:'reconciling',message:'运行待对账，已暂停重派'}
      if(hasPendingGateQuestion(t)) {
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        return {code:'pending_gate_question',message:'任务正在等待管理员确认门禁申请，请先选择「通过」或「不通过」'}
      }
      const dispatchVersion=l.db.prepare("SELECT max(id) AS v FROM task_events WHERE task_id=? AND event='已分派'").get(id).v
      const idem=idempotencyKey || 'legacy:'+(dispatchVersion ?? t.updated_at)
      const prior=l.db.prepare('SELECT id FROM task_runs WHERE task_id=? AND idempotency_key=?').get(id,idem)
      if(prior) return {task:this.view(t)}
      l.expect(id,'已分派')
      if(this.readinessEnforced(t)) {
        const missing=this.readinessIssues(t)
        if(missing.length) {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
          l.event(id,'hub','就绪线拦截',`任务书未达就绪线，缺少：${missing.join('、')}`)
          return {code:'not_ready',message:`任务书未达就绪线，缺少：${missing.join('、')}，请补齐后再派发`}
        }
      }
      if(t.dead_lettered_at && this.policy().deadLetter?.enabled===true) {
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        return {code:'dead_lettered',message:'任务已进入死信（连续失败达阈值），请先人工重投后再派发'}
      }
      if(preTask.paused_at) clearPause()
      if(t.depends_on) {
        const dep=l.task(t.depends_on)
        if(dep.status!=='已通过') {
          this.enqueue(id,{pool:poolOf(t.assignee),reason:'waiting_dependency',idempotencyKey:idem})
          return {task:this.view(l.task(id)),queued:true}
        }
      }
      this.collaboration?.beforeDispatch(id)
      const pool=poolOf(t.assignee)
      const gate=this.breakerGate(pool)
      if(gate?.blocked) {
        this.enqueue(id,{pool,reason:'waiting_breaker',idempotencyKey:idem})
        return {task:this.view(l.task(id)),queued:true}
      }
      const limit=this.poolLimit(pool,t.assignee)
      if(pool && this.activePoolCount(pool)>=limit) {
        this.enqueue(id,{pool,reason:'pool_busy',idempotencyKey:idem})
        return {task:this.view(l.task(id)),queued:true}
      }
      const nodeId=t.execution_node || 'mac'
      const isWinNode=nodeId==='win'
      if(isWinNode) {
        if(t.repository) {
          const compat=projectNodeCompatibility(t.repository)
          if(!compat.win_supported) {
            l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
            l.event(id,'hub','拒绝派单',compat.win_block_reason || '该工程仅支持 Mac 节点')
            return {code:'node_project_incompatible',message:compat.win_block_reason || 'macOS .app 类工程不支持指派到 Win 节点'}
          }
        }
        const winAgentBlock=winAgentBlockReason(t.assignee)
        if(winAgentBlock) {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
          l.event(id,'hub','拒绝派单',winAgentBlock)
          return {code:'node_agent_unsupported',message:winAgentBlock}
        }
        const readiness=this.nodes.checkDispatchReadiness('win',t.assignee)
        if(!readiness.ok) {
          const nextSpec={...(t.spec || {}),node_health_blocker:readiness}
          l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
            .run(JSON.stringify(nextSpec),now(),id)
          this.enqueue(id,{pool,reason:'waiting_node_health',idempotencyKey:idem,detail:readiness.blocker_detail})
          return {task:this.view(l.task(id)),queued:true,node_blocked:readiness}
        }
        if(t.spec?.node_health_blocker) {
          const nextSpec={...(t.spec || {})}
          delete nextSpec.node_health_blocker
          l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
            .run(JSON.stringify(nextSpec),now(),id)
        }
      }
      if(isAliceBrowserOnlySpec(t.spec) && t.assignee!=='alice') {
        l.event(id,'hub','拒绝派单','Flow / Gemini 浏览器生图生视频资产仅支持指派给远端协同通道间接执行')
        return {code:'alice_only_asset',message:'该特殊生图/生视频资产仅支持指派给远端协同通道在浏览器操作界面间接执行'}
      }
      const manualMod=typeof t.spec?.manual_model==='string' ? t.spec.manual_model.trim() : ''
      const manualProv=typeof t.spec?.manual_provider==='string' ? t.spec.manual_provider.trim() : ''
      const disabledSet=this.ledger.plugins?.disabledBuiltinSet?.()
      if(disabledSet?.has(t.assignee)) {
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        l.event(id,'hub','拒绝派单',`执行器 ${t.assignee} 已在可插拔组件配置中停用`)
        return {code:'agent_disabled',message:`执行器 ${t.assignee} 当前已停用，请在插件设置中启用或改派其他执行者`}
      }
      const customAgent=this.ledger.plugins?.getCustomAgent?.(t.assignee,{includeSecrets:true}) || null
      let route
      if(customAgent) {
        if(!customAgent.enabled) {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
          return {code:'agent_disabled',message:`自定义智能体 ${customAgent.name} (${customAgent.id}) 当前处于停用状态`}
        }
        if(isWinNode) {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
          return {code:'node_agent_unsupported',message:`自定义智能体 ${customAgent.name} 当前在 Hub 节点驱动，请切换至 Mac/Hub 节点`}
        }
        const chosenMod=manualMod || customAgent.model || `${customAgent.driver}/default`
        if(customAgent.driver==='mcp-worker') {
          l.event(id,'hub','推荐路线',`个人智能体 (${customAgent.name}) · MCP 领单回传模式 (${chosenMod})`)
        } else {
          route={
            kind:`custom-${customAgent.driver}`,
            provider:customAgent.id,
            model:chosenMod,
            account:'custom',
            account_id:null,
            customAgent
          }
          l.event(id,'hub','推荐路线',`个人智能体 (${customAgent.name}) · ${customAgent.driver} (${chosenMod})`)
        }
      } else if(t.assignee==='alice') {
        const account=quotaStatus(l.db.prepare('SELECT * FROM quota_accounts WHERE id=?').get(l.accounts.alice))
        if(account.blocked) return {code:'BLOCKED_NO_ALLOWED_ROUTE',message:account.blocked}
        if(isAliceBrowserOnlySpec(t.spec)) {
          l.event(id,'hub','推荐路线',`远端协同浏览器操作界面间接执行 · ${t.spec?.target_name || t.spec?.target_asset_id || 'Flow / Gemini'}`)
        } else if(manualMod) {
          l.event(id,'hub','推荐路线',`远端协同通道 · ${formatRouteModel(manualProv || 'alice',manualMod)}（手动指定）`)
        }
      } else if(agyAgents.has(t.assignee)) {
        const role=roleOf(t.assignee)
        if(manualMod && !agyModels[role]?.includes(manualMod)) {
          l.event(id,'hub','拒绝派单',`手动指定模型 ${manualMod} 不在 ${agentDisplayName(t.assignee)} 支持列表中`)
          return {code:'invalid_manual_model',message:`手动指定的模型 ${manualMod} 不属于 ${agentDisplayName(t.assignee)} 可用模型列表`}
        }
        const ranked=isWinNode ? this.recommend(role,this.source.snapshot(),authorization,{nodeId:'win'}) : null
        route=isWinNode ? (ranked.candidates[0] || null) : this.agyRoute(role)
        if(!route) {
          const finalRanked=ranked || this.recommend(role)
          if(finalRanked.auth && !finalRanked.auth.ready) {
            const a=finalRanked.auth
            const msg=`${a.summary}。下一步：${a.nextStep}`
            l.event(id,'hub','拒绝派单',`${a.code || 'AGY_AUTH_UNREADY'} · ${msg}`)
            return {code:a.code || 'AGY_AUTH_UNREADY',message:msg}
          }
          l.event(id,'hub','拒绝派单',summarizeRouteDecision(null,finalRanked))
          return {code:finalRanked.code || 'BLOCKED_UNVERIFIED_QUOTA',message:'当前没有通过门禁的 Antigravity 可用窗口或 CLI 未就绪'}
        }
        if(manualMod) {
          route={...route,provider:'antigravity',model:manualMod,manual:true}
        }
        l.event(id,'hub','推荐路线',`${isWinNode?'[Win] ':''}${route.provider}/${route.model}${manualMod?'（手动指定模型）':''}`)
      } else if(codexAgents.has(t.assignee)) {
        if(t.task_type==='image' || t.task_type==='video') {
          return {code:'codex_no_media',message:'Codex 仅用于代码与文本任务，生图/生视频请改选 CloudBase 混元、DSH、Gemini 或远端协同'}
        }
        if(t.assignee==='codex' && !this.repositoryAllowed(t.repository,{nodeId})) {
          return {code:'codex_repository_not_allowed',message:'此 Git 仓库尚未加入 Codex 执行白名单'}
        }
        const winCodexRanked=isWinNode ? this.recommend('codex',this.source.snapshot(),authorization,{nodeId:'win'}) : null
        route=isWinNode ? (winCodexRanked.candidates[0] || null) : this.codexRoute(authorization)
        if(!route) {
          const ranked=winCodexRanked || this.recommend('codex',this.source.snapshot(),authorization)
          l.event(id,'hub','拒绝派单',summarizeRouteDecision(null,ranked))
          if(ranked.code==='CODEX_CLI_UNAVAILABLE') {
            return {code:ranked.code,message:'本机 Codex CLI 未就绪，无法通过本地核验门禁'}
          }
          const lowBalance=ranked.confirmations?.some(c=>c.reason==='BALANCE_BELOW_5_USD')
          return {code:ranked.code || 'codex_free_quota_unavailable',
            message:lowBalance?'余额低于 $5 保护线，需人工确认后放行':'当前没有通过门禁的 Codex (auto/gpt-6.2-sol) 可用额度窗口'}
        }
        if(manualMod) {
          if(manualProv==='direct' && this.directConfig().enabled) {
            route={kind:'direct-openai',provider:'direct',model:manualMod,account:'api-key',account_id:'direct-openai',manual:true}
          } else {
            const snap=this.source?.snapshot?.()
            const codexProv=(snap?.providers || []).find(p=>p.id==='codex' && !p.off)
            const groupModels=(snap?.groups || []).filter(g=>!g.disabled && g.model).map(g=>g.model)
            const knownModels=new Set([...(codexProv?.models || []),...groupModels])
            if(knownModels.size && !knownModels.has(manualMod)) {
              l.event(id,'hub','拒绝派单',`手动指定模型 ${manualMod} 未在 Magpie 路由组或 Codex 渠道启用`)
              return {code:'invalid_manual_model',message:`手动指定的 Codex 模型 ${manualMod} 未在当前 Magpie 路由组/渠道列表中`}
            }
            const useAuto=!manualProv || manualProv==='auto' || manualProv==='codex'
            route={
              ...route,
              provider:useAuto ? 'auto' : manualProv,
              model:manualMod,
              ...(useAuto ? {kind:'auto-group',account:'',account_id:'auto',cost_limit_usd:route.cost_limit_usd || 2} : {}),
              manual:true
            }
          }
        }
        l.event(id,'hub','推荐路线',`${isWinNode?'[Win] ':''}${route.provider}/${route.model}${route.effort?' ('+route.effort+')':''}${manualMod?'（手动指定模型）':''}`)
      } else if(t.assignee==='dot') {
        if(t.task_type==='image' || t.task_type==='video') {
          return {code:'dot_no_media',message:'本机 Codex 用于代码开发、文本分析与控制台全量编排，生图/生视频请改选生图执行器，或由本机 Codex 在通用任务中通过控制台接口派发'}
        }
        if(!this.dotHealth()) {
          l.event(id,'hub','拒绝派单','本机 Codex 未就绪（需安装 Codex CLI 且存在 ~/.codex/config.toml）')
          return {code:'dot_unavailable',message:'本机 Codex 环境未就绪，请检查 Codex CLI 与 ~/.codex 配置'}
        }
        const dotDef=readDotDesktopCatalog().default_model || dotDefaultModel
        const defSlash=dotDef.indexOf('/')
        const defProv=defSlash>0 ? dotDef.slice(0,defSlash) : 'auto'
        const defMod=defSlash>0 ? dotDef.slice(defSlash+1) : dotDef
        route=manualMod
          ? {kind:'dot-local',provider:manualProv || 'auto',model:manualMod,manual:true}
          : {kind:'dot-local',provider:defProv,model:defMod}
        l.event(id,'hub','推荐路线',`${formatRouteModel(route.provider,route.model)}${manualMod?'（手动指定模型 · 本机 Codex 全权限）':'（本机 Codex 原生环境 · 控制台全权限）'}`)
      } else if(t.assignee==='grok') {
        if(t.task_type==='image' || t.task_type==='video') return {code:'grok_no_image',message:'Grok 无生图/生视频能力，请改选生图执行器或 DSH 关联调用'}
        if(t.repository) return {code:'grok_text_only',message:'Grok 仅接受文本调研任务，请留空 Git 仓库'}
        if(manualMod && !grokModels.includes(manualMod)) {
          return {code:'invalid_manual_model',message:`Grok 仅支持模型：${grokModels.join('、')}`}
        }
        route={provider:'grok',model:manualMod || grokModel,...(manualMod?{manual:true}:{})}
        l.event(id,'hub','推荐路线',`${route.provider}/${route.model}${manualMod?'（手动指定模型）':''}`)
      } else if(t.assignee==='cloudbase-image') {
        const rawCbModel=manualMod || (t.spec && typeof t.spec.model==='string' && t.spec.model.trim()) || ''
        const model=(rawCbModel && !/^(qwen-|sn-|remote-gpu|flow-|gemini-browser)/i.test(rawCbModel)) ? rawCbModel : defaultImageModel
        route={provider:'cloudbase',model,...(manualMod?{manual:true}:{})}
      } else {
        if(!Object.hasOwn(this.executors,t.assignee)) return {code:'unsupported_agent',message:'执行器尚未准入'}
        const packMatches=specMatchesAssignee(t.spec,t.assignee)
        const isExpiringConsume=Boolean(t.spec?.expiring_consume===true && packMatches)
        const rawTargetProv=manualMod
          ? (manualProv === 'qiniu' ? 'qnaigc' : manualProv)
          : (packMatches && typeof t.spec?.target_provider==='string'
            ? t.spec.target_provider.trim()
            : (t.spec?.channel==='bailian-expiring' ? 'bailian' : ''))
        const targetProv=rawTargetProv==='qiniu' ? 'qnaigc' : rawTargetProv
        const targetModelHint=manualMod || (packMatches && typeof t.spec?.target_model==='string' ? t.spec.target_model.trim() : '')
        const snap=this.source?.snapshot?.()
        const ranked=this.recommend(roleOf(t.assignee),snap,authorization,{nodeId})

        const isBailianImageTarget=(t.assignee==='whale' || t.assignee==='dsh') &&
          (t.task_type==='image' || /^qwen-(?:mt-)?image/i.test(targetModelHint)) &&
          (targetProv==='bailian' || targetProv==='qwen-cn' || String(t.spec?.target_asset_id || '').startsWith('bailian-'))
        const isWhaleDefaultImage=(t.assignee==='whale' || t.assignee==='dsh') &&
          t.task_type==='image' && !isBailianImageTarget && !targetProv && !manualMod && !this.hasCustomDshExecutor

        if(manualMod && (t.assignee==='whale' || t.assignee==='dsh') && !isBailianImageTarget) {
          const allCandidates=[...(ranked.candidates || []),...(ranked.quarantinedFallback || [])]
          let effProv=targetProv
          if(!effProv) {
            const byCand=allCandidates.find(c=>c.model===manualMod)
            const bySnap=(snap?.providers || []).find(p=>!p.off && Array.isArray(p.models) && p.models.includes(manualMod))
            effProv=byCand?.provider || bySnap?.id || ''
          }
          if(!effProv) {
            l.event(id,'hub','拒绝派单',`手动指定模型 ${manualMod} 缺少渠道前缀且未在网关匹配到启用渠道`)
            return {code:'manual_model_unavailable',message:`未找到模型 ${manualMod} 对应的网关渠道，请使用 provider/model 格式（如 carbon-bridge/gemini-4-carbon）`}
          }
          const bannedManual=listTodayQuarantined(l.db).some(q=>
            (!q.model && q.provider===effProv) || (q.provider===effProv && q.model===manualMod)
          )
          const exactCand=allCandidates.find(c=>c.provider===effProv && c.model===manualMod)
          if(exactCand) {
            route={...exactCand,manual:true,...(bannedManual ? {needsUnblockProbe:true} : {})}
          } else if(effProv==='direct' && this.directConfig().enabled) {
            route={kind:'direct-openai',provider:'direct',model:manualMod,account:'api-key',account_id:'direct-openai',manual:true}
          } else {
            const magpieProv=(snap?.providers || []).find(p=>p.id===effProv && !p.off)
            if(!magpieProv) {
              l.event(id,'hub','拒绝派单',`手动指定渠道 ${effProv} 未在 Magpie 网关启用`)
              return {code:'manual_model_unavailable',message:`手动指定的渠道 ${effProv} 未在 Magpie 网关启用或不存在`}
            }
            if(Array.isArray(magpieProv.models) && magpieProv.models.length>0 && !magpieProv.models.includes(manualMod)) {
              l.event(id,'hub','拒绝派单',`渠道 ${effProv} 未启用模型 ${manualMod}`)
              return {code:'manual_model_unavailable',message:`渠道 ${effProv} 当前未启用模型 ${manualMod}`}
            }
            const provRow=(snap?.rows || []).find(r=>r.provider===effProv && r.account) || null
            route={
              kind:'free',
              provider:effProv,
              model:manualMod,
              account:provRow?.account || '',
              account_id:provRow?.account ? provRow.account_id : '',
              ...this.freeBudget,
              cost_limit_usd:2,
              manual:true,
              ...(bannedManual ? {needsUnblockProbe:true} : {})
            }
          }
        } else if(isBailianImageTarget) {
          if(!this.bailianImageHealth({magpieDir:this.source?.directory})) {
            l.event(id,'hub','拒绝派单','未检测到百炼 (Magpie qwen-cn / DashScope) API 密钥')
            return {code:'bailian_unavailable',message:'未配置百炼 (Magpie qwen-cn / DashScope) API 密钥，无法执行百炼视觉资源包'}
          }
          const bModel=normalizeBailianImageModel(targetModelHint || t.spec?.model,t.spec?.target_asset_id)
          const bannedBailian=listTodayQuarantined(l.db).some(q=>
            (!q.model && (q.provider==='bailian' || q.provider==='qwen-cn')) ||
            ((q.provider==='bailian' || q.provider==='qwen-cn') && q.model===bModel)
          )
          route={
            kind:'bailian-direct',
            provider:'bailian',
            model:bModel,
            account:'',
            account_id:'qwen-cn',
            ...(bannedBailian ? {needsUnblockProbe:true} : {})
          }
        } else if(isWhaleDefaultImage && this.imageHealth()) {
          route={
            kind:'cloudbase-direct',
            provider:'cloudbase',
            model:defaultImageModel,
            account:'',
            account_id:'cloudbase'
          }
        } else if(isWhaleDefaultImage && this.bailianImageHealth({magpieDir:this.source?.directory})) {
          route={
            kind:'bailian-direct',
            provider:'bailian',
            model:'qwen-image-2.1-pro',
            account:'',
            account_id:'qwen-cn'
          }
        } else if(targetProv && (t.assignee==='whale' || t.assignee==='dsh')) {
          const bannedToday=listTodayQuarantined(l.db).some(q=>
            (!q.model && q.provider===targetProv) || (targetModelHint && q.provider===targetProv && q.model===targetModelHint)
          )
          // Search both active candidates AND quarantinedFallback so quarantined expiring models can still run pre-call session verification!
          const allCandidates=[...(ranked.candidates || []),...(ranked.quarantinedFallback || [])]
          const matchedCand=allCandidates.find(c=>c.provider===targetProv && (!targetModelHint || c.model===targetModelHint))
            || allCandidates.find(c=>c.provider===targetProv)
          if(matchedCand) {
            route={...matchedCand,...(bannedToday ? {needsUnblockProbe:true} : {})}
          } else {
            const magpieProv=(snap?.providers || []).find(p=>p.id===targetProv && !p.off && Array.isArray(p.models) && p.models.length>0)
            if(magpieProv) {
              const chosenModel=(targetModelHint && magpieProv.models.includes(targetModelHint)) ? targetModelHint : magpieProv.models[0]
              route={
                kind:'free',
                provider:targetProv,
                model:chosenModel,
                account:'',
                account_id:'',
                ...this.freeBudget,
                cost_limit_usd:1,
                ...(bannedToday ? {needsUnblockProbe:true} : {})
              }
            }
          }
          if(!route && isExpiringConsume) {
            l.event(id,'hub','拒绝派单',`目标临期渠道 ${targetProv} 未在 Magpie 网关启用或无匹配模型`)
            return {code:'BLOCKED_NO_ALLOWED_ROUTE',message:`目标临期渠道 ${targetProv} 未在网关启用或无匹配可用模型，按策略不切换常规额度`}
          }
        }

        if(!route) route=ranked.candidates[0]
        if(!route && ranked.quarantinedFallback?.length) {
          if(this.strictReconcile()) {
            route=ranked.quarantinedFallback[0]
          } else if(!isExpiringConsume && (t.assignee==='dsh' || t.assignee==='whale') && this.policy().dshAutoFallback?.provider==='auto') {
            const autoCfg=this.policy().dshAutoFallback
            route={kind:'free',provider:'auto',model:autoCfg.model,account:'',account_id:'auto',...this.freeBudget,cost_limit_usd:autoCfg.cost_limit_usd ?? 2}
          }
        }
        const routeNote=route?.manual
          ? `${route.provider}/${route.model}（手动指定模型${route.needsUnblockProbe?' · 启动后先执行解封探活':''}）`
          : route?.needsUnblockProbe
            ? `${route.provider}/${route.model}（今日曾受限 · 启动后先执行解封会话验证）`
            : route?.kind==='bailian-direct'
              ? `${route.provider}/${route.model}（百炼 DashScope 关联直调）`
              : route?.kind==='cloudbase-direct'
                ? `${route.provider}/${route.model}（DSH 关联混元批生图直调）`
                : summarizeRouteDecision(route,ranked)
        l.event(id,'hub',route?'推荐路线':'拒绝派单',routeNote)
        if(!route) {
          return {
            code:ranked.code || 'BLOCKED_NO_ALLOWED_ROUTE',
            message:isExpiringConsume ? '目标临期模型当前不可用，按策略不调用常规备选额度' : '当前没有通过门禁的额度与执行线路'
          }
        }
      }
      if(expectedRoute && (!route || route.provider!==expectedRoute.provider || route.model!==expectedRoute.model)) {
        fail('执行线路已变化，请核对后从任务详情发起',409,'sweep_route_changed')
      }
      let crossRefsResult=null
      const detectedRefs=extractCrossWorkspaceRefs(t)
      if(detectedRefs.length) {
        const wsRealRoot=fs.realpathSync(this.root)
        const workspace=path.join(wsRealRoot,'workspaces',id)
        fs.mkdirSync(workspace,{recursive:true,mode:0o700})
        if(fs.realpathSync(workspace)!==workspace) fail('任务工作区禁止符号链接',403)
        crossRefsResult=materializeCrossWorkspaceRefs({
          task:t,
          hubRoot:wsRealRoot,
          targetWorkspace:workspace,
          ledger:l,
          redactFn:text=>redact(text,this.cfg)
        })
        const refSummary={
          materialized:crossRefsResult.materialized,
          warnings:crossRefsResult.warnings,
          checked_at:crossRefsResult.checked_at
        }
        const curSpec={...(l.task(id).spec || {}),cross_workspace_refs:refSummary}
        l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
          .run(JSON.stringify(curSpec),now(),id)
        if(crossRefsResult.materialized.length) {
          l.event(id,'hub','跨工作区物化',`已自动将 ${crossRefsResult.materialized.length} 项跨工作区引用物化至 inputs/refs/：${crossRefsResult.materialized.slice(0,4).map(m=>m.local_path).join('、')}`)
        }
        if(crossRefsResult.warnings.length) {
          const warnSummary=crossRefsResult.warnings.map(w=>`${w.raw}（${w.detail}）`).join('；')
          l.event(id,'hub','引用物化告警',`共 ${crossRefsResult.warnings.length} 项跨工作区引用无法物化：${warnSummary.slice(0,420)}`)
          if(t.spec?.strict_cross_workspace_refs===true) {
            return {code:'cross_workspace_ref_missing',message:`跨工作区引用无法物化，已阻断派发：${warnSummary.slice(0,300)}`}
          }
        }
      }
      const hasUserInputs=Boolean(Array.isArray(t.spec?.input_files) && t.spec.input_files.length) ||
        (t.artifacts || []).some(a=>typeof a==='string' && a.startsWith('inputs/'))
      if(t.assignee==='alice' && (t.depends_on || crossRefsResult || hasUserInputs)) {
        const workspace=path.join(fs.realpathSync(this.root),'workspaces',id)
        fs.mkdirSync(workspace,{recursive:true,mode:0o700})
        if(fs.realpathSync(workspace)!==workspace) fail('任务工作区禁止符号链接',403)
        const depDocs=[]
        const depBrief=t.depends_on ? this.dependencyBrief(t,undefined,{workspace,inputDocuments:depDocs}) : ''
        const inputBrief=buildTaskInputFilesBrief(t,workspace,{excludeNames:new Set(depDocs.map(d=>d.name))})
        const refsBrief=crossRefsResult ? buildCrossWorkspaceRefsBrief(crossRefsResult) : ''
        fs.writeFileSync(path.join(workspace,'TASK.md'),redact(['# '+t.title,t.description,inputBrief,refsBrief,depBrief].filter(Boolean).join('\n\n'),this.cfg),
          {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
      }
      l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
      const run=randomUUID()
      const state=route?'reserved':'launched'
      const account=customAgent ? null :
        t.assignee==='alice'?l.accounts.alice:
        t.assignee==='dot'?l.accounts.dot:
        t.assignee==='grok'?l.accounts.grok:
        t.assignee==='cloudbase-image'?l.accounts['cloudbase-image']:
        roleOf(t.assignee)==='gemini'?l.accounts.gemini:
        roleOf(t.assignee)==='claude'?l.accounts.claude:
        roleOf(t.assignee)==='dsh'?l.accounts.dsh:l.accounts['codex-plan']
      const runAccount=route?.account==='' ? null : (route?.account_id ?? null)
      l.db.prepare('UPDATE tasks SET quota_account_id=? WHERE id=?').run(account,id)
      l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,account,token_limit,cost_limit_usd,session_id,execution_node,agent,reserved_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(run,id,idem,state,route?.provider ?? null,route?.model ?? null,runAccount,
        route?.token_limit ?? null,route?.cost_limit_usd ?? null,route?run:null,nodeId,t.assignee,now(),now())
      const begunView=this.view({...l.begin(id,run),run_state:state})
      const dispatchWarnings=crossRefsResult?.warnings?.length ? crossRefsResult.warnings : null
      return {task:dispatchWarnings ? {...begunView,warnings:dispatchWarnings} : begunView,route,fresh:true,nodeId,idem}
    })
    if(result.code) {
      if(quotaQueueCodes.has(result.code) && !/需人工确认/.test(result.message)) {
        l.tx(()=>this.enqueue(id,{pool:poolOf(preTask.assignee),reason:'waiting_quota',idempotencyKey}))
      }
      fail(result.message,409,result.code)
    }
    if(result.queued) return result.task
    if(result.fresh && !result.route && this.ledger.plugins?.getCustomAgent?.(result.task.assignee)?.driver==='mcp-worker') {
      const workspace=path.join(this.root,'workspaces',id)
      fs.mkdirSync(workspace,{recursive:true,mode:0o700})
      const brief=this.composeSelfContainedBrief(this.ledger.task(id),workspace)
      fs.writeFileSync(path.join(workspace,'TASK.md'),redact(brief,this.cfg),{mode:0o600})
      if(result.task.run_id) {
        this.ledger.db.prepare("UPDATE task_runs SET state='launched',provider=?,model=?,launched_at=?,updated_at=? WHERE id=?")
          .run(result.task.assignee,'mcp-worker',now(),now(),result.task.run_id)
      }
      this.ledger.tx(()=>this.ledger.event(id,'hub','等待领单',`已生成自包含 TASK.md，等待个人智能体 ${result.task.assignee} 通过 MCP (task_claim / task_submit_result) 领单并回传交付`))
      return this.view(this.ledger.task(id))
    }
    if(result.fresh && result.task.assignee==='alice' && this.aliceFeishu) void Promise.resolve(this.notifyAlice(id)).catch(()=>{})
    if(result.route && result.nodeId==='win') {
      const ctl=new AbortController()
      const done=this.executeRemote(result.task,result.route,ctl.signal,{idempotencyKey:result.idem}).catch(e=>{
        console.error('远端节点派单异常',e.code || e.name || e.message)
      }).finally(()=>{
        if(this.jobs.get(id)?.ctl===ctl) this.jobs.delete(id)
      })
      this.jobs.set(id,{ctl,done})
      return result.task
    }
    if(result.route) {
      const ctl=new AbortController()
      const done=this.execute(result.task,result.route,ctl.signal).catch(e=>{
        console.error('运行状态待恢复',e.code || e.name)
      }).finally(()=>{
        const owned=this.jobs.get(id)?.ctl===ctl
        if(owned) this.jobs.delete(id)
        if(this.source?.useGatewayHttp && typeof this.source?.refresh==='function') {
          void this.source.refresh({force:true,liveOnly:true}).catch(()=>{})
        }
        if(owned) void Promise.resolve(this.afterSettled(id)).catch(()=>{})
      })
      this.jobs.set(id,{ctl,done})
    }
    return result.task
  }
  // 交付 checks 清单（只读计算、只展示不拦截）：把散在各门禁的核验收成一张清单，
  // 随任务视图给出，review 时逐项可见。状态 pass/fail/pending（未检）。
  // 与空交付门禁共用同一判定（emptyDeliveryBlock），不另造一套标准。
  taskChecks(task,batchCtx=null) {
    const checks=[]
    const uiSmoke=taskUiSmoke(task.spec)
    if(uiSmoke) checks.push({name:'页面实测已点过',
      status:uiSmoke.passed ? 'pass' : uiSmoke.skipped ? 'pending' : 'fail',
      detail:uiSmoke.passed ? (uiSmoke.checks || []).join('、') || '页面实测通过'
        : uiSmoke.reason || (uiSmoke.errors || []).join('；') || '页面实测未通过'})
    const settled=['待验收','已通过','已打回'].includes(task.status)
    const outputs=(task.artifacts || []).filter(a=>typeof a==='string' && !a.startsWith('inputs/'))
    checks.push({name:'产物已提交',status:!settled ? 'pending' : (outputs.length ? 'pass' : 'fail'),
      detail:outputs.length ? `${outputs.length} 项产物` : '无产物（inputs/ 为输入材料不计）'})
    const required=Array.isArray(task.spec?.required_artifacts) ? task.spec.required_artifacts.filter(x=>typeof x==='string' && x) : []
    if(required.length) {
      const missing=required.filter(r=>!(task.artifacts || []).includes(r))
      checks.push({name:'指定产物存在',status:!settled ? 'pending' : (missing.length ? 'fail' : 'pass'),
        detail:missing.length ? `缺：${missing.join('、')}` : `${required.length} 项指定产物齐全`})
    }
    if(task.spec?.delivery_requires_diff===true) {
      if(!settled) checks.push({name:'改动非空',status:'pending',detail:'结算后核验'})
      else if(!task.worktree_path || !task.repository) checks.push({name:'改动非空',status:'pending',detail:'无 worktree，无法核验'})
      else {
        let block=this.sourceInspectionBlock(task,task.artifacts,batchCtx)
        if(!block) {
          const kids=batchCtx?.childrenByParent ? (batchCtx.childrenByParent.get(task.id) || []) : this.ledger.children(task.id)
          if(kids.length===0) {
            const summary=['待验收','已通过'].includes(task.status)
              ? this.diffSummaryFor(task)
              : diffWorktree(task,path.join(this.root,'workspaces',task.id),{includePatch:false})?.summary || null
            if(summary && summary.changed_files===0) {
              block='空交付门禁拦截：任务标记为实施类（delivery_requires_diff），但工作区相对基线零改动，禁止进入待验收，已退回续作'
            }
          }
        }
        checks.push({name:'改动非空',status:block ? 'fail' : 'pass',detail:block || '未检出空交付'})
      }
    }
    if(this.requiresSourceInspection(task,batchCtx)) {
      if(!settled) {
        checks.push({name:'源码已核验',status:'pending',detail:'结算后核验报告是否实际读取仓库源码'})
      } else {
        const srcBlock=this.sourceInspectionBlock(task,task.artifacts,batchCtx)
        checks.push({name:'源码已核验',status:srcBlock ? 'fail' : 'pass',detail:srcBlock || '未发现源码读取受阻或空清单声明'})
      }
    }
    let latest=null
    if(batchCtx?.runsByTask) {
      const runs=batchCtx.runsByTask.get(task.id) || []
      for(let i=runs.length-1;i>=0;i--) {
        if(runs[i].state==='settled') {latest={outcome:runs[i].outcome}; break}
      }
    } else {
      try { latest=this.ledger.db.prepare("SELECT outcome FROM task_runs WHERE task_id=? AND state='settled' ORDER BY reserved_at DESC LIMIT 1").get(task.id) } catch {}
    }
    if(!latest) {
      if(batchCtx?.latestOutcomeEventByTask) {
        const evName=batchCtx.latestOutcomeEventByTask.get(task.id)
        if(evName) latest={outcome:evName==='待验收' ? 'complete' : 'failed'}
      } else {
        try {
          const ev=this.ledger.db.prepare("SELECT event FROM task_events WHERE task_id=? AND event IN ('待验收','执行中断') ORDER BY id DESC LIMIT 1").get(task.id)
          if(ev) latest={outcome:ev.event==='待验收' ? 'complete' : 'failed'}
        } catch {}
      }
    }
    checks.push({name:'最近运行成功',status:!latest ? 'pending' : (latest.outcome==='complete' ? 'pass' : 'fail'),
      detail:latest ? `最近已结算运行结果：${latest.outcome}` : '尚无已结算运行'})
    return checks
  }
  checksSummary(checks) {
    return {
      pass:checks.filter(c=>c.status==='pass').length,
      fail:checks.filter(c=>c.status==='fail').length,
      pending:checks.filter(c=>c.status==='pending').length
    }
  }
  requiresSourceInspection(task,batchCtx=null) {
    return requiresSourceInspectionFor(this,task,batchCtx)
  }
  sourceInspectionBlock(task,artifacts=task?.artifacts,batchCtx=null) {
    return sourceInspectionBlockFor(this,task,artifacts,batchCtx)
  }
  // 空交付与源码走查门禁：
  // 1) spec.delivery_requires_diff=true 的叶子实施类任务，零改动禁止进待验收；
  // 2) 绑定了 repository 的方案/只读走查任务，若报告声明未能读取仓库源码（仅产出未核实清单），禁止当成走查完成进入待验收。
  emptyDeliveryBlock(task,artifacts=task?.artifacts) {
    const srcBlock=sourceInspectionBlockFor(this,task,artifacts)
    if(srcBlock) return srcBlock
    if(task?.spec?.delivery_requires_diff!==true) return null
    if(!task.worktree_path || !task.repository) return null
    if(this.ledger.children(task.id).length>0) return null
    const workspace=path.join(this.root,'workspaces',task.id)
    const diff=diffWorktree(task,workspace,{includePatch:false})
    if(!diff || !diff.summary) return null
    if(diff.summary.changed_files===0) return '空交付门禁拦截：任务标记为实施类（delivery_requires_diff），但工作区相对基线零改动，禁止进入待验收，已退回续作'
    return null
  }

  collectChildArtifacts(id) {
    const jobs=this.collaboration?.records?.(id) || []
    this.ledger.collectChildArtifacts(id,jobs.map(job=>job.job_id))
  }
  pipelineFailure(id,step,error) {
    const code=String(error?.code || error?.name || 'ERROR').replace(/[^A-Za-z0-9_-]/g,'').slice(0,80)
    const detail=redact(String(error?.message || '未知错误'),this.cfg).replace(/\s+/g,' ').slice(0,320)
    this.ledger.tx(()=>this.ledger.event(id,'hub','自动流水线异常',step+' ['+code+'] '+detail))
  }
  runPipelineStep(id,step,fn) {
    try {return fn()} catch(error) {this.pipelineFailure(id,step,error)}
  }
  async afterSettled(id) {
    try {
      const t=this.ledger.task(id)
      if(t.paused_at) return
      if(t.status==='待验收') this.ledger.tx(()=>this.collectChildArtifacts(id))
      this.notifyAnomaly(id)
      const link=this.collaboration?.link(id)
      if(!this.automationOn('autoApprove') && t.status==='待验收' && (t.auto_approve || link)) {
        // 自动化总闸：自动验收已关闭，只落事件说明并停在待验收等手动处理
        try { this.ledger.tx(()=>this.ledger.event(id,'hub','自动化总闸拦截','自动化总闸：自动验收已关闭，本任务等待手动验收')) } catch {}
      } else if(link && link.kind.startsWith('plan-')) {
        const parent=this.ledger.task(link.task_id)
        if(!parent.paused_at && parent.auto_approve && t.status==='待验收') {
          this.runPipelineStep(id,'验收双盲方案',()=>this.review(t.id,'approve','双盲独立方案已生成，流水线自动确认','hub'))
          const opt=this.collaboration.option(parent.id)
          const recs=this.collaboration.records(parent.id)
          const [sA,sB]=this.collaboration.sides(opt)
          const rA=recs.find(r=>r.kind===sA), rB=recs.find(r=>r.kind===sB)
          const bothReady=rA && rB && [rA,rB].every(r=>['待验收','已通过'].includes(this.ledger.task(r.job_id).status))
          if(bothReady && !recs.some(r=>r.kind==='merge')) {
            this.runPipelineStep(parent.id,'发起双盲汇总',()=>this.collaboration.launch(parent.id,'merge'))
          }
        }
      } else if(link && link.kind==='merge') {
        const parent=this.ledger.task(link.task_id)
        if(!parent.paused_at && parent.auto_approve && t.status==='待验收') {
          this.runPipelineStep(id,'验收双盲汇总',()=>this.review(t.id,'approve','双盲方案汇总已完成，流水线自动确认','hub'))
          const latestParent=this.ledger.task(parent.id)
          if(latestParent.status==='已分派' && latestParent.assignee) {
            this.runPipelineStep(parent.id,'启动双盲父任务',()=>this.start(latestParent.id))
          }
        }
      } else if(link && link.kind==='arbiter') {
        if(!this.isManuallyPaused(link.task_id) && link.arbiter_auto && t.status==='待验收') {
          this.runPipelineStep(link.task_id,'应用第三方裁决',()=>this.collaboration.applyArbiter(link.task_id))
        }
        this.notifyAnomaly(link.task_id)
      } else if(link && link.kind==='review') {
        this.notifyAnomaly(link.task_id)
        const parent=this.ledger.task(link.task_id)
        if(!parent.paused_at && parent.auto_approve && parent.status==='待验收') {
          const verdict=this.collaboration.verdict(link)
          if(verdict===null) this.ledger.tx(()=>this.ledger.event(parent.id,'hub','审查格式异常','只读审查输出无法解析为 verdict JSON'))
          if(verdict && verdict.blockers.length===0) {
            this.runPipelineStep(parent.id,'应用只读审查结论',()=>this.review(parent.id,'approve','只读审查零阻断，自动验收通过','hub'))
          } else if(verdict && verdict.blockers.length>0 && (parent.reject_count || 0)<2) {
            this.runPipelineStep(parent.id,'发起第三方裁决',()=>this.collaboration.launch(parent.id,'arbiter',null,{autoApply:true}))
          }
        }
      } else if(t.auto_approve && t.status==='待验收' && !this.collaboration?.link(id)) {
        const opt=this.collaboration?.option(id)
        if(opt?.review) {
          this.runPipelineStep(id,'发起只读审查',()=>this.collaboration.launch(id,'review','流水线自动发起只读审查'))
        } else {
          this.runPipelineStep(id,'自动验收',()=>this.review(id,'approve','流水线步骤自动验收通过','hub'))
        }
      }
      if(this.onRunFinished) this.onRunFinished(id)
    } catch(error) {
      console.error('自动流水线异常',id,error?.code || error?.name)
      this.pipelineFailure(id,'执行收尾',error)
    } finally {
      await this.drainQueue()
    }
  }
  onTaskApproved(id,{autoRelease=true}={}) {
    const l=this.ledger
    if(this.isManuallyPaused(id)) return
    const dependents=l.db.prepare("SELECT id,assignee FROM tasks WHERE (depends_on=? OR parent_id=?) AND status='已分派' ORDER BY created_at,rowid").all(id,id)
    for(const child of dependents) {
      if(!child.assignee || this.isManuallyPaused(child.id)) continue
      if(l.children(child.id).some(c=>c.status!=='已通过')) continue
      this.enqueue(child.id,{pool:poolOf(child.assignee),reason:'pool_busy'})
    }
    if(autoRelease && this.onTaskApprovedHook) {
      queueMicrotask(()=>this.runPipelineStep(id,'验收回调',()=>this.onTaskApprovedHook(id)))
    }
    queueMicrotask(()=>{void this.drainQueue()})
  }
  automationOn(kind) {
    return this.policy().automation?.[kind]!==false
  }
  // 公平排队（默认关）：按来源（父任务）轮转取单，单个扇出批次不会占满
  // 全部并发位；根任务各自成组。关闭时原样返回（既有 FIFO 顺序不变）。
  orderQueueRows(rows) {
    if(this.policy().fairQueue?.enabled!==true) return rows
    const groups=new Map()
    for(const row of rows) {
      const key=row.parent_id || row.task_id
      if(!groups.has(key)) groups.set(key,[])
      groups.get(key).push(row)
    }
    const out=[]
    let more=true
    while(more) {
      more=false
      for(const g of groups.values()) {
        if(g.length) { out.push(g.shift()); more=true }
      }
    }
    return out
  }
  async drainQueue() {
    if(this.draining) return this.draining
    // 自动化总闸：自动派发关闭时队列原样保留，手动 start 不受影响
    if(!this.automationOn('dispatch')) return
    this.draining=(async()=>{
      const l=this.ledger
      const rawRows=l.db.prepare("SELECT q.*,t.parent_id AS parent_id FROM dispatch_queue q LEFT JOIN tasks t ON t.id=q.task_id ORDER BY COALESCE(q.queued_at,''),q.rowid").all()
      const rows=this.orderQueueRows(rawRows)
      for(const row of rows) {
        let t
        try {t=l.task(row.task_id)} catch {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(row.task_id)
          continue
        }
        if(t.paused_at) continue
        if(t.status!=='已分派' || !t.assignee) {
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(row.task_id)
          continue
        }
        if(t.depends_on && l.task(t.depends_on).status!=='已通过') continue
        if(l.children(t.id).some(c=>c.status!=='已通过')) continue
        const opt=this.collaboration?.option?.(row.task_id)
        if(opt?.blind && !this.collaboration.planSummary(row.task_id)) {
          this.runPipelineStep(t.id,'从队列发起双盲方案',()=>{
            this.collaboration.launch(t.id,'plan')
            l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(t.id)
          })
          continue
        }
        const pool=poolOf(t.assignee)
        if(pool && this.activePoolCount(pool)>=this.poolLimit(pool,t.assignee)) continue
        if((t.execution_node || 'mac')==='win') {
          const check=this.nodes.checkDispatchReadiness('win',t.assignee)
          if(!check.ok) {
            const prevBlocker=t.spec?.node_health_blocker?.blocker_detail
            if(prevBlocker!==check.blocker_detail) {
              const nextSpec={...(t.spec || {}),node_health_blocker:check}
              l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
                .run(JSON.stringify(nextSpec),now(),t.id)
            }
            continue
          }
        }
        if(row.reason==='waiting_manual') continue
        const hasExactRouteConstraint=Boolean(
          t.spec?.manual_model ||
          t.spec?.target_provider ||
          t.spec?.target_model ||
          t.spec?.target_asset_id
        )
        if(row.reason==='waiting_quota' && !hasExactRouteConstraint &&
          !this.recommend(roleOf(t.assignee),undefined,undefined,{nodeId:t.execution_node,readOnly:true}).candidates.length) continue
        try {
          this.start(row.task_id,{idempotencyKey:row.idempotency_key || undefined})
        } catch(e) {
          if(e.status===409) {
            const selfRemovedCodes=new Set([
              'not_ready','dead_lettered','paused','pending_gate_question','reconciling',
              'node_project_incompatible','node_agent_unsupported','alice_only_asset','cross_workspace_ref_missing'
            ])
            if(selfRemovedCodes.has(e.code)) continue
            const detail=redact(String(e.message || '派单门禁仍未通过'),this.cfg).slice(0,320)
            const quotaBlocked=(quotaQueueCodes.has(e.code) && !/需人工确认/.test(e.message)) ||
              (row.reason==='waiting_quota' && e.code==='BLOCKED_NO_ALLOWED_ROUTE')
            l.tx(()=>this.enqueue(row.task_id,{
              pool,
              reason:quotaBlocked ? 'waiting_quota' : 'waiting_manual',
              idempotencyKey:row.idempotency_key,
              detail
            }))
          }
        }
      }
    })().finally(()=>{this.draining=null})
    return this.draining
  }
  composeSelfContainedBrief(task,workspace,{targetDir=null}={}) {
    const synthesis=this.collaboration?.planSummary?.(task.id)
    const depDocs=[]
    const depBrief=task.depends_on ? this.dependencyBrief(task,undefined,{workspace,inputDocuments:depDocs}) : ''
    const inputFilesBrief=buildTaskInputFilesBrief(task,workspace,{targetDir,excludeNames:new Set(depDocs.map(d=>d.name))})
    const latestSpecRefs=task.spec?.cross_workspace_refs || null
    const crossRefsBrief=latestSpecRefs ? buildCrossWorkspaceRefsBrief(latestSpecRefs) : ''
    const gateBrief=buildGateQuestionBrief(task)
    const lifecycleBrief=buildLifecycleDocBrief(task,{targetDir})
    return '# '+task.title+'\n\n'+task.description+(task.acceptance_criteria?'\n\n## 验收标准\n\n'+task.acceptance_criteria:'')+
      '\n\n## 上次验收意见\n\n'+(task.review_note || '首次执行')+'\n'+
      (inputFilesBrief?'\n'+inputFilesBrief+'\n':'')+
      (lifecycleBrief?'\n'+lifecycleBrief+'\n':'')+
      (gateBrief?'\n'+gateBrief+'\n':'')+
      (crossRefsBrief?'\n'+crossRefsBrief+'\n':'')+
      (depBrief?'\n'+depBrief+'\n':'')+
      (synthesis?'\n## 双盲方案汇总\n\n'+synthesis+'\n':'')
  }
  claimAgentTask(id,{assignee=null,actor='mcp'}={}) {
    const l=this.ledger
    let targetId=typeof id==='string' ? id.trim() : ''
    if(!targetId && assignee) {
      const cleanAssignee=String(assignee).trim()
      const nextRow=l.db.prepare("SELECT id FROM tasks WHERE assignee=? AND status IN ('已分派','执行中') AND paused_at IS NULL ORDER BY CASE WHEN status='执行中' THEN 0 ELSE 1 END, created_at ASC LIMIT 1")
        .get(cleanAssignee)
      if(!nextRow) {
        return {claimed:false,task:null,brief:null,workspace:null,worktree_path:null,message:`当前没有待认领的 ${cleanAssignee} 任务`}
      }
      targetId=nextRow.id
    }
    if(!targetId) fail('请提供 task_id 或 assignee 以认领任务',400,'missing_claim_target')
    let t=l.task(targetId)
    if(t.status==='已分派') {
      const runId=randomUUID()
      l.tx(()=>{
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(targetId)
        l.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,provider,model,execution_node,agent,reserved_at,launched_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(runId,targetId,'mcp-claim:'+runId,'launched',actor,'mcp',t.execution_node || 'mac',t.assignee || actor,now(),now(),now())
        l.begin(targetId,runId)
        l.event(targetId,actor,'智能体领单',`已通过 MCP 认领任务 (#${targetId.slice(0,8)})`)
      })
      t=l.task(targetId)
    } else if(t.status!=='执行中') {
      fail(`任务当前状态为「${t.status}」，仅「已分派」或「执行中」任务可领单读取`,409,'claim_invalid_status')
    }
    const workspace=path.join(fs.realpathSync(this.root),'workspaces',targetId)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    let targetDir=null
    if(t.repository && !isGenerativeMediaTask(t) && !planAgents.has(t.assignee)) {
      try {
        const prepared=prepareTaskWorktree(t,workspace)
        targetDir=prepared.target
        l.tx(()=>l.db.prepare('UPDATE tasks SET worktree_path=? WHERE id=?').run(targetDir,targetId))
        t=l.task(targetId)
      } catch {}
    }
    const taskMdPath=path.join(workspace,'TASK.md')
    const brief=fs.existsSync(taskMdPath)
      ? fs.readFileSync(taskMdPath,'utf8')
      : redact(this.composeSelfContainedBrief(t,workspace,{targetDir}),this.cfg)
    if(!fs.existsSync(taskMdPath)) {
      fs.writeFileSync(taskMdPath,brief,{mode:0o600})
    }
    return {
      claimed:true,
      task:this.view(t),
      brief,
      workspace,
      worktree_path:t.worktree_path || targetDir || null
    }
  }
  reportAgentProgress(id,{summary='',detail='',actor='mcp'}={}) {
    const l=this.ledger
    const t=l.expect(id,'执行中')
    const text=redact(String(summary || detail || '').trim(),this.cfg).slice(0,1000)
    if(!text) fail('请提供非空的进度内容 summary',400)
    const workspace=path.join(this.root,'workspaces',id)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    const progFile=path.join(workspace,'PROGRESS.md')
    const header=fs.existsSync(progFile) ? '' : '# 智能体执行进度\n\n'
    fs.appendFileSync(progFile,`${header}- ${now()} [${actor}] ${text.replace(/\s+/g,' ')}\n`,{mode:0o600})
    const logfile=path.join(this.root,'logs',`${id}.log`)
    fs.appendFileSync(logfile,`${now()} [${actor}] ${text}\n`,{mode:0o600})
    const progTs=now()
    if(t.run_id) {
      l.db.prepare('UPDATE task_runs SET updated_at=? WHERE id=?').run(progTs,t.run_id)
    }
    l.tx(()=>{
      const cur=l.task(id)
      const nextSpec={...(cur.spec || {}),last_heartbeat_at:progTs,last_heartbeat_source:'progress'}
      l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=? WHERE id=?').run(JSON.stringify(nextSpec),progTs,id)
      l.event(id,actor,'远端进度',text.slice(0,240))
    })
    this.touchTaskHeartbeat(id,{ts:progTs,source:'progress',detail:text.slice(0,200)})
    this.progress({task_id:id,event:'进度更新',ts:progTs})
    return {ok:true,task:this.view(l.task(id))}
  }
  askAgentGateQuestion(id,{question='',reason='',actor='mcp'}={}) {
    const l=this.ledger
    const t=l.expect(id,'执行中','已分派')
    const q=redact(String(question || '').trim(),this.cfg).slice(0,500)
    const r=redact(String(reason || '').trim(),this.cfg).slice(0,500)
    if(!q) fail('请填写门禁或人工确认问题 question',400)
    const workspace=path.join(this.root,'workspaces',id)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    const askPayload={question:q,reason:r,asked_by:actor,asked_at:now()}
    fs.writeFileSync(path.join(workspace,'ASK_QUESTION.json'),JSON.stringify(askPayload,null,2)+'\n',{mode:0o600})
    const updated=l.tx(()=>{
      const cur=l.task(id)
      if(cur.run_id) {
        l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',updated_at=? WHERE id=?").run(now(),cur.run_id)
      }
      const nextSpec={
        ...(cur.spec || {}),
        pending_question:{...askPayload,status:'pending'}
      }
      l.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?")
        .run(JSON.stringify(nextSpec),now(),id)
      l.event(id,actor,'门禁提问',`${q}${r ? ' — '+r : ''}`)
      return l.task(id)
    })
    this.settledViewCache.delete(id)
    return {ok:true,task:this.view(updated)}
  }
  submitAgentResult(id,{reply='',deliverables=[],tokens=null,detail='MCP 智能体提交交付',actor='mcp'}={}) {
    const l=this.ledger
    let cur=l.task(id)
    if(cur.status==='已分派') {
      this.claimAgentTask(id,{actor})
      cur=l.task(id)
    }
    l.expect(id,'执行中')
    const cleanReply=redact(String(reply || '').trim(),this.cfg)
    if(!cleanReply) fail('提交交付需要非空的 reply 内容（将写入 REPLY.md）',400,'empty_reply')
    const workspace=path.join(fs.realpathSync(this.root),'workspaces',id)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    fs.writeFileSync(path.join(workspace,'REPLY.md'),cleanReply+'\n',{
      mode:0o600,
      flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
    })
    if(Array.isArray(deliverables)) {
      const outDir=path.join(workspace,'outputs')
      fs.mkdirSync(outDir,{recursive:true,mode:0o700})
      for(const item of deliverables.slice(0,20)) {
        const safeName=path.basename(String(item?.name || '')).replace(/[^A-Za-z0-9._-]/g,'_')
        if(!safeName || typeof item?.content!=='string') continue
        fs.writeFileSync(path.join(outDir,safeName),redact(item.content,this.cfg),{mode:0o600})
      }
    }
    if(cur.worktree_path && cur.repository) {
      this.consolidateTaskWorktreeSafe(cur,'mcp-submit')
    }
    const artifacts=[...files(workspace),...(cur.worktree_path ? worktreeArtifacts(cur.worktree_path) : [])]
    const cleanTokens=Number.isSafeInteger(tokens) && tokens>=0 ? tokens : null
    const finished=l.tx(()=>{
      const t=l.expect(id,'执行中')
      if(t.run_id) {
        l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',tokens=?,actual_cost_usd=0,attribution_mode=?,updated_at=? WHERE id=?")
          .run(cleanTokens,cleanTokens!==null?'exact':'unknown',now(),t.run_id)
        return l.finish(id,t.run_id,{tokens:cleanTokens,amount:cleanTokens ?? 0,artifacts,detail:redact(detail,this.cfg)})
      }
      l.db.prepare("UPDATE tasks SET status='待验收',artifacts=?,run_id=NULL,updated_at=?,status_version=status_version+1 WHERE id=?")
        .run(JSON.stringify(artifacts),now(),id)
      l.event(id,actor,'待验收',redact(detail,this.cfg))
      return l.task(id)
    })
    this.settledViewCache.delete(id)
    void this.afterSettled(id)
    return this.view(finished)
  }
  submitAlice(id,{detail='账本协作提交'}={}) {
    const l=this.ledger
    const pre=l.expect(id,'执行中')
    if(pre.assignee!=='alice') fail('仅远端协同通道可提交该回执',409)
    let artifacts=[]
    try {artifacts=files(path.join(this.root,'workspaces',id))} catch {}
    const kids=l.children(id)
    if(kids.length>0) {
      const unapproved=kids.filter(k=>k.status!=='已通过')
      if(unapproved.length>0) {
        fail(`尚有 ${unapproved.length}/${kids.length} 个直接子任务未通过（${unapproved.map(k=>'#'+k.id.slice(0,8)+':'+k.status).slice(0,5).join('、')}），父任务不可提交验收`,409,'children_not_approved')
      }
    } else if(requiresAliceMediaDeliverable(pre) && !hasVerifiedAliceMediaFiles(this.root,id,artifacts)) {
      const lastEv=l.db.prepare("SELECT event,ts FROM task_events WHERE task_id=? AND event<>'标题整理' ORDER BY id DESC LIMIT 1").get(id)
      const recentlyLogged=lastEv?.event==='产物缺失' && lastEv.ts && (Date.now()-Date.parse(lastEv.ts))<60000
      if(!recentlyLogged) {
        l.tx(()=>l.event(id,'hub','产物缺失','拦截无产物放行：未检测到远端回传的有效图片/视频文件，保持执行中'))
      }
      fail('远端协同通道任务尚未回传有效图片/视频产物文件，禁止未核产物直接放行至待验收',409,'alice_missing_artifacts')
    }
    const finished=l.tx(()=>{
      const t=l.expect(id,'执行中')
      if(t.assignee!=='alice') fail('仅远端协同通道可提交该回执',409)
      if(t.run_id) {
        l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',attribution_mode='unknown',updated_at=? WHERE id=?").run(now(),t.run_id)
        return l.finish(id,t.run_id,{amount:1,artifacts,detail})
      }
      l.db.prepare("UPDATE tasks SET status='待验收',run_id=NULL WHERE id=?").run(id)
      l.event(id,'alice','待验收',detail)
      return l.task(id)
    })
    void this.afterSettled(id)
    return this.view(finished)
  }
  async notifyAlice(id) {
    const l=this.ledger, task=l.task(id)
    try {
      await this.aliceFeishu.deliver(task)
      l.tx(()=>l.event(id,'hub','已投递','已发到飞书聊天室，等待「回执 #'+id.slice(0,8)+'」'))
      return true
    } catch(e) {
      l.tx(()=>l.event(id,'hub','投递失败',redact(e.message,this.cfg)))
      return false
    }
  }
  acceptAliceReceipt(receipt) {
    const workspace=path.join(this.root,'workspaces',receipt.task_id)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    const cleanBody=redact(receipt.body,this.cfg)
    fs.writeFileSync(path.join(workspace,'REPLY.md'),cleanBody+'\n',
      {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    const task=this.ledger.task(receipt.task_id)
    const isLeaf=this.ledger.children(task.id).length===0
    const media=isLeaf && requiresAliceMediaDeliverable(task)
    if(media && !hasVerifiedAliceMediaFiles(this.root,task.id)) {
      if(files(workspace).some(name=>!name.startsWith('inputs/') && MEDIA_DELIVERABLE_RE.test(name))) {
        fail('远端协同通道回传媒体文件内容无效，等待有效产物',409,'alice_missing_artifacts')
      }
      const progFile=path.join(workspace,'PROGRESS.md')
      const header=fs.existsSync(progFile) ? '' : '# 远端协同执行进度\n\n'
      fs.appendFileSync(progFile,`${header}- ${now()} 飞书文字回执：${cleanBody.replace(/\s+/g,' ').slice(0,240)}\n`,
        {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW})
      this.ledger.tx(()=>this.ledger.event(task.id,'alice','远端进度','已收到飞书文字回执，尚未检测到图片/视频产物文件，保持执行中等待产物落盘'))
      return this.view(this.ledger.task(task.id))
    }
    return this.submitAlice(receipt.task_id,{detail:'远端飞书回执'})
  }
  setReconciling(run,outcome) {
    this.ledger.db.prepare(`UPDATE task_runs SET state='reconciling',outcome=?,tokens=NULL,actual_cost_usd=NULL,
      attribution_mode='unknown',updated_at=? WHERE id=? AND state<>'settled'`).run(outcome,now(),run)
  }
  async executeRemote(task,route,signal,{idempotencyKey=null}={}) {
    const l=this.ledger, {id,run_id}=task
    const nodeId=task.execution_node || 'win'
    const workspace=path.join(this.root,'workspaces',id), logfile=path.join(this.root,'logs',id+'.log')
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})
    fs.mkdirSync(path.join(workspace,'outputs'),{recursive:true,mode:0o700})
    const log=line=>{
      const safe=redact(line,this.cfg)
      fs.appendFileSync(logfile,now()+' '+safe+'\n',{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW})
      this.progress({task_id:id,event:'进度更新',ts:now()})
    }
    const synthesis=this.collaboration?.planSummary(id)
    const inputDocuments=[]
    const referencedDocuments=[]
    const depBrief=this.dependencyBrief(task,undefined,{workspace,inputDocuments})
    const depNames=new Set(inputDocuments.map(d=>d.name))
    const inputFilesBrief=buildTaskInputFilesBrief(task,workspace,{excludeNames:depNames})
    const remoteInputAttachments=collectRemoteInputAttachments(workspace,{excludeNames:depNames})
    const crossRefs=extractCrossWorkspaceRefs(task).length
      ? materializeCrossWorkspaceRefs({
          task,
          hubRoot:this.root,
          targetWorkspace:workspace,
          ledger:l,
          redactFn:text=>redact(text,this.cfg),
          remoteDocs:referencedDocuments
        })
      : (task.spec?.cross_workspace_refs || null)
    const crossRefsBrief=crossRefs ? buildCrossWorkspaceRefsBrief(crossRefs) : ''
    const gateBrief=buildGateQuestionBrief(task)
    const lifecycleBrief=buildLifecycleDocBrief(task)
    const brief='# '+task.title+'\n\n'+task.description+(task.acceptance_criteria?'\n\n## 验收标准\n\n'+task.acceptance_criteria:'')+
      '\n\n## 上次验收意见\n\n'+(task.review_note || '首次执行')+'\n'+
      (inputFilesBrief?'\n'+inputFilesBrief+'\n':'')+
      (lifecycleBrief?'\n'+lifecycleBrief+'\n':'')+
      (gateBrief?'\n'+gateBrief+'\n':'')+
      (crossRefsBrief?'\n'+crossRefsBrief+'\n':'')+
      (depBrief?'\n'+depBrief+'\n':'')+
      (synthesis?'\n## 双盲方案汇总\n\n'+synthesis+'\n':'')
    const safeBrief=redact(brief,this.cfg)
    fs.writeFileSync(path.join(workspace,'TASK.md'),safeBrief,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})

    const hubHost=this.cfg.tailscaleIp || '127.0.0.1'
    const hubCallbackUrl=`http://${hubHost}:${this.cfg.port}`
    const payload={
      task_id:id,
      run_id,
      node_id:nodeId,
      title:task.title,
      description:task.description,
      acceptance_criteria:task.acceptance_criteria,
      assignee:task.assignee,
      task_type:task.task_type || 'general',
      repository:task.repository || null,
      spec:task.spec || {},
      brief:safeBrief,
      dependency_documents:inputDocuments,
      input_attachments:remoteInputAttachments,
      referenced_documents:referencedDocuments,
      execution_budget:taskBudget(task),
      route:{
        provider:route.provider,
        model:route.model,
        kind:route.kind || null,
        account:route.account || null,
        account_id:route.account_id || null,
        effort:route.effort || null,
        token_limit:route.token_limit ?? null,
        cost_limit_usd:route.cost_limit_usd ?? null
      },
      policy:this.policy(),
      hub_callback_url:hubCallbackUrl
    }
    try {
      signal?.throwIfAborted?.()
      if(task.repository && path.isAbsolute(task.repository) && !isWindowsAbsPath(task.repository)) {
        try {
          const source=repository(task.repository)
          const workspaceRoot=path.join(fs.realpathSync(this.root),'workspaces',id)
          if(fs.realpathSync(workspace)!==workspaceRoot) throw new Error('任务工作区禁止符号链接')
          const repoDir=path.join(workspaceRoot,'repository')
          const existing=fs.lstatSync(repoDir,{throwIfNoEntry:false})
          if(existing?.isDirectory() && !fs.readdirSync(repoDir).length) fs.rmdirSync(repoDir)
          // The local worktree is a reference checkout. Win still owns the execution diff.
          prepareTaskWorktree(task,workspace)
          payload.repository_bundle=await buildRemoteRepositoryAsync(source,workspace)
        } catch(err) {
          throw Object.assign(new Error(`本地仓库物化或打包失败：${err.stderr?.trim() || err.message}`),{code:'repository_sync_failed'})
        }
      }
      log(`[Win] 正在派发任务至 ${nodeId} (${task.assignee} · ${route.provider}/${route.model}) run=${run_id}`)
      const resp=await this.nodes.dispatchTaskToWorker(nodeId,payload)
      if(!resp?.ok || resp.data?.accepted===false) {
        const reason=String(resp?.data?.error || `Win 节点返回 HTTP ${resp?.status || 0}`).slice(0,240)
        const unsupported=payload.repository_bundle && resp?.status===404
        const syncFailed=unsupported || (payload.repository_bundle && resp?.status===413)
        throw Object.assign(new Error(unsupported ? 'Win Worker 尚未支持本地仓库同步，请更新 Worker 后重试' : reason),
          {code:syncFailed ? 'repository_sync_failed' : (resp?.data?.code || 'node_dispatch_rejected')})
      }
      l.db.prepare("UPDATE task_runs SET state='launched',launched_at=?,updated_at=? WHERE id=? AND state='reserved'")
        .run(now(),now(),run_id)
      this.remoteJobs.set(id,{run_id,node_id:nodeId,started_at:now()})
      l.tx(()=>l.event(id,'hub','远端派单',`已投递至 Win 节点 (${nodeId}) · ${route.provider}/${route.model}`))
      log(`[Win] 远端节点已接收并开始执行 run=${run_id}`)
    } catch(err) {
      const errMsg=redact(err?.message || 'Win 节点派发失败',this.cfg)
      const syncFailed=err?.code==='repository_sync_failed'
      log(syncFailed ? `[Win] 仓库同步失败：${errMsg}` : `[Win] 派发失败，任务回退至 Hub 队列等待节点恢复：${errMsg}`)
      const blocker={
        ok:false,
        node_id:nodeId,
        failed_stage:'worker',
        code:err?.code || 'node_dispatch_failed',
        blocker_detail:`派发至 Win 节点失败（已留队防丢单）：${errMsg}`,
        checked_at:now()
      }
      l.tx(()=>{
        const cur=l.task(id)
        if(cur.run_id!==run_id) return
        l.db.prepare('DELETE FROM task_runs WHERE id=?').run(run_id)
        const nextSpec={...(cur.spec || {})}
        if(syncFailed) delete nextSpec.node_health_blocker
        else nextSpec.node_health_blocker=blocker
        l.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?")
          .run(JSON.stringify(nextSpec),now(),id)
        if(syncFailed) l.event(id,'hub','远端派单失败',errMsg)
        else this.enqueue(id,{pool:poolOf(cur.assignee),reason:'waiting_node_health',idempotencyKey,detail:blocker.blocker_detail})
      })
    }
  }
  acceptNodeProgress(nodeId,taskId,payload={}) {
    const l=this.ledger
    const t=l.task(taskId)
    if((t.execution_node || 'mac')!==nodeId) fail('任务不属于该执行节点',409,'node_task_mismatch')
    if(payload.run_id && t.run_id && payload.run_id!==t.run_id) fail('运行标识不匹配',409,'run_id_mismatch')
    const ts=now()
    const logfile=path.join(this.root,'logs',taskId+'.log')
    const lines=Array.isArray(payload.lines) ? payload.lines : (typeof payload.line==='string' ? [payload.line] : [])
    for(const line of lines) {
      if(typeof line!=='string' || !line.trim()) continue
      const safe=redact(line,this.cfg).slice(0,4000)
      fs.appendFileSync(logfile,ts+' '+safe+'\n',{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW})
    }
    if(typeof payload.progress_md==='string' && payload.progress_md.trim()) {
      const ws=path.join(this.root,'workspaces',taskId)
      fs.mkdirSync(ws,{recursive:true,mode:0o700})
      fs.writeFileSync(path.join(ws,'PROGRESS.md'),redact(payload.progress_md,this.cfg),
        {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    }
    const rId=payload.run_id || t.run_id
    l.tx(()=>{
      if(rId) l.db.prepare("UPDATE task_runs SET updated_at=? WHERE id=? AND state<>'settled'").run(ts,rId)
      l.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(ts,taskId)
      if(typeof payload.event_detail==='string' && payload.event_detail.trim()) {
        l.event(taskId,t.assignee || nodeId,'远端进度',redact(payload.event_detail.trim().slice(0,400),this.cfg))
      }
    })
    const jobEntry=this.remoteJobs.get(taskId)
    if(jobEntry) jobEntry.last_progress_at=ts
    else if(rId) this.remoteJobs.set(taskId,{run_id:rId,node_id:nodeId,started_at:t.updated_at || ts,last_progress_at:ts})
    this.touchTaskHeartbeat(taskId,{ts,source:'progress'})
    this.progress({task_id:taskId,event:'进度更新',node_id:nodeId,ts})
    return {ok:true,task_id:taskId}
  }
  writeRemoteFilesToWorkspace(taskId,fileItems=[]) {
    if(!Array.isArray(fileItems) || !fileItems.length) return []
    const baseRoot=fs.realpathSync(this.root)
    const ws=path.join(baseRoot,'workspaces',taskId)
    fs.mkdirSync(ws,{recursive:true,mode:0o700})
    const written=[]
    for(const item of fileItems) {
      if(!item || typeof item.path!=='string') continue
      const cleanRel=item.path.replace(/\\/g,'/').replace(/^\/+/,'').trim()
      if(!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('.git/')) continue
      const allowed=cleanRel==='REPLY.md' || cleanRel==='PROGRESS.md' || cleanRel==='ASK_QUESTION.json' || cleanRel==='GATE_REQUEST.json' || cleanRel.startsWith('outputs/')
      if(!allowed || isIgnoredArtifactPath(cleanRel)) continue
      const dest=path.resolve(ws,cleanRel)
      if(!dest.startsWith(ws+path.sep)) continue
      fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700})
      let buf
      if(typeof item.content_base64==='string') {
        buf=Buffer.from(item.content_base64,'base64')
      } else if(typeof item.content==='string') {
        const text=cleanRel.endsWith('.md') || cleanRel.endsWith('.txt') || cleanRel.endsWith('.json')
          ? redact(item.content,this.cfg)
          : item.content
        buf=Buffer.from(text,'utf8')
      } else {
        continue
      }
      if(buf.length>30*1024*1024) continue
      fs.writeFileSync(dest,buf,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
      written.push(cleanRel)
    }
    return written
  }
  acceptNodeArtifacts(nodeId,taskId,payload={}) {
    const l=this.ledger
    const t=l.task(taskId)
    if((t.execution_node || 'mac')!==nodeId) fail('任务不属于该执行节点',409,'node_task_mismatch')
    const written=this.writeRemoteFilesToWorkspace(taskId,payload.files || [])
    if(written.length) {
      registerPackagedDeliverables(l,this,this.root,taskId,written)
    }
    return {ok:true,task_id:taskId,written}
  }
  acceptNodeCompletion(nodeId,taskId,payload={}) {
    const l=this.ledger
    const t=l.task(taskId)
    if((t.execution_node || 'mac')!==nodeId) fail('任务不属于该执行节点',409,'node_task_mismatch')
    const runId=payload.run_id || t.run_id
    if(!runId || t.run_id!==runId) fail('运行标识不匹配或任务已结算',409,'run_id_mismatch')
    const workspace=path.join(this.root,'workspaces',taskId)
    fs.mkdirSync(workspace,{recursive:true,mode:0o700})

    // Write REPLY.md & outputs/* files pushed by Win worker
    const inlineFiles=[]
    if(typeof payload.reply_md==='string' && payload.reply_md.trim()) {
      inlineFiles.push({path:'REPLY.md',content:payload.reply_md})
    }
    if(Array.isArray(payload.files)) inlineFiles.push(...payload.files)
    this.writeRemoteFilesToWorkspace(taskId,inlineFiles)

    const payloadTokens=Number.isSafeInteger(payload.tokens) && payload.tokens>=0 ? payload.tokens : null
    const logTokens=payloadTokens===null ? backfillRemoteTokensFromLog(this.root,taskId) : null
    const tokens=payloadTokens!==null ? payloadTokens : logTokens
    const costUsd=Number.isFinite(payload.actual_cost_usd) && payload.actual_cost_usd>=0 ? Number(payload.actual_cost_usd) : (payload.error ? null : 0)
    const attrMode=payloadTokens!==null && ['exact','approx','unknown'].includes(payload.attribution_mode)
      ? payload.attribution_mode
      : (payloadTokens!==null ? 'exact' : (logTokens!==null ? 'approx' : 'unknown'))

    const pendingQuestion=extractPendingGateQuestion({
      task:t,
      workspace,
      replyText:typeof payload.reply_md==='string' ? payload.reply_md : '',
      clean:text=>redact(text,this.cfg)
    })
    if(pendingQuestion) {
      const wsInputFiles=files(workspace).filter(f=>f.startsWith('inputs/'))
      const paused=this.pauseForGateQuestion(taskId,runId,pendingQuestion,{
        tokens,
        usd:costUsd ?? 0,
        mode:attrMode,
        artifacts:wsInputFiles,
        nodeId
      })
      this.remoteJobs.delete(taskId)
      return {ok:true,task:this.view(paused)}
    }

    // Merge Hub workspace files + reported repository changed files (same contract as Mac)
    const wsFiles=files(workspace)
    const reportedRepoFiles=Array.isArray(payload.repo_artifacts)
      ? payload.repo_artifacts.map(f=>String(f).replace(/\\/g,'/')).filter(f=>f.startsWith('repository/') && !isIgnoredArtifactPath(f))
      : []
    const artifacts=[...new Set([...wsFiles,...reportedRepoFiles])].sort()

    // Deliverable gate parity with Mac (Requirement §3):
    // 1) Parent task with unapproved children cannot advance to 待验收
    // 2) Deliverable tasks requiring outputs/ MUST have at least one non-ignored file under outputs/
    let isError=Boolean(payload.error)
    let detail=redact(String(payload.detail || (isError ? 'Win 节点执行失败' : 'Win 节点执行完成')),this.cfg)
    const kids=l.children(taskId)
    const hasOutputsFile=artifacts.some(a=>a.startsWith('outputs/'))
    const requireOutputs=payload.require_outputs===true || isGenerativeMediaTask(t) || Boolean(t.spec?.require_outputs)
    if(!isError && kids.length>0 && kids.some(k=>k.status!=='已通过')) {
      isError=true
      detail='父任务仍有未通过的子任务，按扇出门禁拦截放行'
    } else if(!isError && requireOutputs && !hasOutputsFile) {
      isError=true
      detail='产物门禁拦截：未在任务工作区 outputs/ 检测到有效交付产物'
    }

    const finalCostUsd=Number.isFinite(payload.actual_cost_usd) && payload.actual_cost_usd>=0 ? Number(payload.actual_cost_usd) : (isError ? null : 0)
    const ts=now()
    const runRow=this.run(runId)

    const updated=l.tx(()=>{
      l.db.prepare("UPDATE task_runs SET state='settled',outcome=?,tokens=?,actual_cost_usd=?,attribution_mode=?,execution_node=?,agent=?,updated_at=? WHERE id=?")
        .run(isError?'failed':'complete',tokens,finalCostUsd,attrMode,nodeId,t.assignee || '',ts,runId)
      if(typeof payload.remote_worktree_path==='string' && payload.remote_worktree_path.trim()) {
        const cur=l.task(taskId)
        const nextSpec={...(cur.spec || {}),remote_worktree_path:payload.remote_worktree_path.trim()}
        l.db.prepare('UPDATE tasks SET spec_json=? WHERE id=?').run(JSON.stringify(nextSpec),taskId)
      }
      this.nodes.recordUsage({
        runId,
        taskId,
        nodeId,
        agent:t.assignee || '',
        provider:runRow?.provider || payload.provider || null,
        model:runRow?.model || payload.model || null,
        tokens,
        costUsd:finalCostUsd,
        outcome:isError?'failed':'complete',
        attributionMode:attrMode,
        ts
      })
      const finished=l.finish(taskId,runId,{
        tokens,
        amount:isError ? null : (tokens ?? 0),
        artifacts:isError ? wsFiles.filter(f=>f.startsWith('inputs/')) : artifacts,
        error:isError,
        detail:`[Win] ${detail}`
      })
      if(isError) l.event(taskId,'hub','已分派','Win 节点执行未通过，可手动重试 '+t.assignee)
      if(!isError && finished.parent_id) l.syncParentStatus(finished.parent_id,{reason:'Win 子任务已完成'})
      return finished
    })
    this.remoteJobs.delete(taskId)
    this.settledViewCache.delete(taskId)
    void this.afterSettled(taskId)
    return {ok:true,task:this.view(updated)}
  }
  acceptNodeReleaseStatus(nodeId,taskId,payload={}) {
    const l=this.ledger
    const t=l.task(taskId)
    if((t.execution_node || 'mac')!==nodeId) fail('任务不属于该执行节点',409,'node_task_mismatch')
    const written=this.writeRemoteFilesToWorkspace(taskId,payload.files || [])
    const packaged=[...new Set([...(Array.isArray(payload.packaged_files)?payload.packaged_files:[]),...written])]
    if(packaged.length) registerPackagedDeliverables(l,this,this.root,taskId,packaged)
    const patch={
      node:nodeId,
      ...(payload.state ? {state:payload.state} : {}),
      ...(payload.stage ? {stage:payload.stage} : {}),
      ...(payload.project_kind ? {project_kind:payload.project_kind} : {}),
      ...(payload.commit ? {commit:payload.commit} : {}),
      ...(payload.branch ? {branch:payload.branch} : {}),
      ...(payload.test_gate ? {test_gate:payload.test_gate} : {}),
      ...(payload.build_summary ? {build_summary:payload.build_summary} : {}),
      ...(packaged.length ? {packaged_files:packaged} : {}),
      ...(payload.push_status ? {push_status:payload.push_status} : {}),
      ...(payload.push_detail ? {push_detail:payload.push_detail} : {}),
      ...(payload.git_credential_mode ? {git_credential_mode:payload.git_credential_mode} : {}),
      error:payload.error ?? null
    }
    const release=patchTaskReleaseSpec(l,this,taskId,patch)
    return {ok:true,release}
  }
  async execute(task,route,signal) {
    const l=this.ledger, {id,run_id}=task
    const workspace=path.join(this.root,'workspaces',id), logfile=path.join(this.root,'logs',id+'.log')
    const isBailianDirect=route?.kind==='bailian-direct'
    const isCloudbaseDirect=route?.kind==='cloudbase-direct'
    const isDirectOpenai=route?.kind==='direct-openai'
    const isCustomPlugin=typeof route?.kind==='string' && route.kind.startsWith('custom-')
    const {maxCeilingMs,idleTimeoutMs}=taskBudget(task)
    const deadline=Date.now()+maxCeilingMs
    const directCli=task.assignee==='grok' || task.assignee==='dot' || task.assignee==='cloudbase-image' || isBailianDirect || isCloudbaseDirect || isDirectOpenai || isCustomPlugin || agyAgents.has(task.assignee)
    let key, lastUpdate=0, flushTimer=null, result={}
    const emitProgress=()=>{
      if(flushTimer) {clearTimeout(flushTimer); flushTimer=null}
      lastUpdate=Date.now()
      const ts=now()
      this.touchTaskHeartbeat(id,{ts,source:'progress'})
      this.progress({task_id:id,event:'进度更新',ts})
    }
    const log=line=>{
      const safe=redact(line,this.cfg).replaceAll(key?.key || '\0','[已隐藏]')
      fs.appendFileSync(logfile,now()+' '+safe+'\n',{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW})
      const elapsed=Date.now()-lastUpdate
      if(elapsed>=600) {
        emitProgress()
      } else if(!flushTimer) {
        flushTimer=setTimeout(emitProgress,Math.max(80,600-elapsed))
        flushTimer.unref?.()
      }
    }
    try {
      signal.throwIfAborted()
      fs.mkdirSync(workspace,{recursive:true,mode:0o700})
      if(fs.realpathSync(workspace)!==path.join(fs.realpathSync(this.root),'workspaces',id)) throw new Error('任务工作目录路径不符')
      let target=workspace
      const isImageTask=task.task_type==='image'
      if(isImageTask) {
        fs.mkdirSync(path.join(workspace,'outputs'),{recursive:true,mode:0o700})
      }
      let baselineMeta=null
      if(task.repository && !isImageTask && !planAgents.has(task.assignee)) {
        const prepared=prepareTaskWorktree(task,workspace)
        target=prepared.target
        baselineMeta=prepared.meta
        l.tx(()=>{
          const cur=l.task(id)
          const nextSpec={...(cur.spec || {}),workspace_baseline:baselineMeta}
          l.db.prepare('UPDATE tasks SET worktree_path=?,spec_json=? WHERE id=?').run(target,JSON.stringify(nextSpec),id)
          if(baselineMeta.include_uncommitted && baselineMeta.inherited_count>0) {
            l.event(id,'hub','工作区基线',`基线 ${baselineMeta.base_head.slice(0,8)} · 已按声明带入主工作区 ${baselineMeta.inherited_count} 个未提交改动并固化基线提交 ${(baselineMeta.inherited_commit || '').slice(0,8)}`)
          } else if(!baselineMeta.include_uncommitted && baselineMeta.source_dirty_count>0) {
            l.event(id,'hub','工作区基线',`基线 ${baselineMeta.base_head.slice(0,8)} · 主工作区存在 ${baselineMeta.source_dirty_count} 项未提交改动，因未声明 include_uncommitted=true 已按干净基线检出（未带入）`)
          } else if(baselineMeta.base_ref && baselineMeta.base_ref!=='HEAD') {
            l.event(id,'hub','工作区基线',`已按声明检出指定基线 ${baselineMeta.base_ref} (${baselineMeta.base_head.slice(0,8)})`)
          }
          if(baselineMeta.refresh_detail && ['fast_forwarded','merged','merge_conflict_preserved','dirty_preserved'].includes(baselineMeta.refresh_action)) {
            l.event(id,'hub','工作区基线',baselineMeta.refresh_detail)
          }
        })
      } else if(planAgents.has(task.assignee) && !isImageTask && task.repository && fs.existsSync(task.repository)) {
        target=fs.realpathSync(task.repository)
      } else if(task.assignee==='codex-review') {
        const inspectTarget=this.collaboration?.reviewWorktreeTarget?.(id)
        if(inspectTarget) target=inspectTarget
      }
      const synthesis=this.collaboration?.planSummary(id)
      const depDocs=[]
      const depBrief=this.dependencyBrief(task,undefined,{workspace:fs.realpathSync(workspace),inputDocuments:depDocs})
      const inputFilesBrief=buildTaskInputFilesBrief(task,workspace,{targetDir:target!==workspace ? target : null,excludeNames:new Set(depDocs.map(d=>d.name))})
      const latestSpecRefs=l.task(id).spec?.cross_workspace_refs || null
      const crossRefsBrief=latestSpecRefs ? buildCrossWorkspaceRefsBrief(latestSpecRefs) : ''
      if(latestSpecRefs?.warnings?.length) {
        log(`[引用物化告警] ${latestSpecRefs.warnings.map(w=>`${w.raw}: ${w.detail}`).join('；')}`)
      }
      const baselineBrief=baselineMeta ? buildWorkspaceBaselineBrief(baselineMeta) : ''
      const worktreeProgress=target!==workspace && !planAgents.has(task.assignee) ? snapshotWorktreeProgress(target,task.repository) : ''
      const uncommittedSnap=task.repository && !isImageTask && !baselineMeta?.inherited_count ? snapshotSourceUncommitted(task.repository) : ''
      const packMatches=specMatchesAssignee(task.spec,task.assignee)
      const effectiveExpiring=Boolean(task.spec?.expiring_consume===true && packMatches && (task.assignee==='whale' || task.assignee==='dsh'))
      const targetPackBrief=packMatches && (task.spec?.target_asset_id || task.spec?.target_model || task.spec?.target_name)
        ? `\n## 指定调用资源包 / 模型约束\n\n- **目标资源包**：${task.spec.target_name || task.spec.target_asset_id || task.spec.target_provider || '指定模型'}\n`+
          (task.spec.target_model ? `- **目标模型**：\`${task.spec.target_model}\`\n` : '')+
          (task.assignee==='cloudbase-image'
            ? `- **执行约束**：请使用上述指定混元生图模型执行交付。\n`
            : `- **执行约束**：请严格使用上述指定资源包或关联模型执行，禁止替换为无关常规额度池。\n`)
        : ''
      const gateBrief=buildGateQuestionBrief(task)
      const lifecycleBrief=buildLifecycleDocBrief(task,{targetDir:target!==workspace ? target : null})
      const dotIsolated=Boolean(this.cfg?.phase2?.dotIsolated || this.policy().dot?.isolated || process.env.AGENT_CONSOLE_DOT_ISOLATED==='1')
      const dotBrief=task.assignee==='dot' ? dotConsoleBrief({hubRoot:this.root,hubPort:this.cfg?.port || 42861,taskId:id,isolated:dotIsolated}) : ''
      const brief='# '+task.title+'\n\n'+task.description+(task.acceptance_criteria?'\n\n## 验收标准\n\n'+task.acceptance_criteria:'')+
        targetPackBrief+
        '\n\n## 上次验收意见\n\n'+(task.review_note || '首次执行')+'\n'+
        (inputFilesBrief?'\n'+inputFilesBrief+'\n':'')+
        (dotBrief?'\n'+dotBrief+'\n':'')+
        (lifecycleBrief?'\n'+lifecycleBrief+'\n':'')+
        (gateBrief?'\n'+gateBrief+'\n':'')+
        (baselineBrief?'\n'+baselineBrief+'\n':'')+
        (crossRefsBrief?'\n'+crossRefsBrief+'\n':'')+
        (depBrief?'\n'+depBrief+'\n':'')+
        (synthesis?'\n## 双盲方案汇总\n\n'+synthesis+'\n':'')+
        (worktreeProgress?'\n'+worktreeProgress+'\n':'')+
        (uncommittedSnap?'\n'+uncommittedSnap+'\n':'')
      const safeBrief=codexAgents.has(task.assignee) || directCli ? redact(brief,this.cfg) : brief
      fs.writeFileSync(path.join(workspace,'TASK.md'),safeBrief,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})

      // Issue #1: Pre-call session verification for restricted/quarantined expiring models — if unblocked, clear quarantine & proceed!
      const currentlyQuarantined=Boolean(route?.provider && listTodayQuarantined(l.db).some(q=>
        (!q.model && q.provider===route.provider) || (route.model && q.provider===route.provider && q.model===route.model)
      ))
      if(route?.needsUnblockProbe || (effectiveExpiring && currentlyQuarantined)) {
        const probeNotice=`正在对今日曾受限线路 ${route.provider}/${route.model} 执行调用前会话解封验证…`
        log(probeNotice)
        l.tx(()=>l.event(id,'hub','会话验证',probeNotice))
        const probe=await this.verifyRouteUnblocked(route,signal)
        if(!probe.ok) {
          const stillRestricted=`调用前会话验证未通过，上游仍处于受限状态（${probe.detail}）；按临期快消策略停止调用，不消耗常规额度`
          log(stillRestricted)
          try {
            recordRouteFailure(l.db,{provider:route.provider,model:route.model,status:probe.status || 429,detail:probe.detail})
          } catch {}
          l.tx(()=>{
            l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',tokens=0,actual_cost_usd=0,attribution_mode='exact',updated_at=? WHERE id=?").run(now(),run_id)
            l.finish(id,run_id,{amount:null,error:true,detail:redact(stillRestricted,this.cfg)})
            l.event(id,'hub','已分派',`${route.provider} 暂未解封，可稍后再次点击重试验证`)
          })
          return
        }
        clearDailyQuarantine(l.db,{provider:route.provider})
        const unblockedMsg=`${route.provider}/${route.model} 会话验证通过（已解封恢复），自动解除今日避让并进入正常执行流程`
        log(unblockedMsg)
        l.tx(()=>l.event(id,'hub','探活解封',unblockedMsg))
      }

      if(!directCli) key=await this.gateway.issue(run_id,route,{timeoutMs:maxCeilingMs})
      // Persist the launch intent before any child or remote request can start.
      l.db.prepare("UPDATE task_runs SET state='launched',gateway_key_id=?,gateway_key_expires_at=?,launched_at=?,updated_at=? WHERE id=? AND state='reserved'").run(key?.id ?? null,key?.expiresAt ?? null,now(),now(),run_id)
      signal.throwIfAborted()
      const routeFull=route?.model ? formatRouteModel(route.provider,route.model) : ''
      log(`开始 ${task.assignee}${isBailianDirect || isCloudbaseDirect ? ` (${routeFull})` : ''} ${run_id}${routeFull && !(isBailianDirect || isCloudbaseDirect) ? ` · 模型 ${routeFull}` : ''}`)
      const makeCodexCheck=activeRoute=>()=>{
        if(activeRoute?.provider==='auto' || activeRoute?.kind==='auto-group') {
          return Boolean(activeRoute.manual || this.codexRoute())
        }
        const cur=this.codexRoute()
        if(cur && cur.provider===activeRoute.provider && cur.account_id===activeRoute.account_id) return true
        if(this.cfg.phase2?.codexFullRouting!==false) {
          return this.recommend('codex').candidates.some(c=>c.provider===activeRoute.provider && c.account_id===activeRoute.account_id)
        }
        return false
      }
      const runExecutor=isBailianDirect
        ? this.bailianImageExecutor
        : isCloudbaseDirect
          ? this.executors['cloudbase-image']
          : isDirectOpenai
            ? this.directOpenaiExecutor
            : isCustomPlugin
              ? (async ctx=>{
                  const agentDef=route.customAgent
                  if(agentDef.driver==='openai-compatible') return runCustomOpenaiAgent({...ctx,agentDef})
                  if(agentDef.driver==='cli') return runCustomCliAgent({...ctx,agentDef})
                  if(agentDef.driver==='webhook') {
                    const wh=await triggerCustomWebhookAgent({agentDef,task:ctx.task,brief:ctx.brief,hubPort:this.cfg?.port || 42861})
                    if(typeof wh?.reply==='string' && wh.reply.trim()) {
                      fs.writeFileSync(path.join(ctx.workspace,'REPLY.md'),redact(wh.reply.trim(),this.cfg)+'\n',{mode:0o600})
                      return {error:false,tokens:Number.isSafeInteger(wh.tokens)?wh.tokens:null,detail:`Webhook 智能体 ${agentDef.name} 同步交付完成`}
                    }
                    return {asyncPending:true,detail:`已推送 Webhook 至 ${agentDef.name}，等待智能体异步回传结果`}
                  }
                  return {error:true,detail:`未知的自定义驱动 ${agentDef.driver}`}
                })
              : this.executors[task.assignee]
      result=await runExecutor({task,cwd:target,workspace,privateDir:path.join(this.root,'data'),brief:safeBrief,route,key:key?.key,signal,log,timeoutMs:maxCeilingMs,maxCeilingMs,idleTimeoutMs,
        db:l.db,magpieDir:this.source?.directory,hubRoot:this.root,hubPort:this.cfg?.port || 42861,isolated:dotIsolated,directConfig:this.directConfig(),
        clean:text=>redact(text,this.cfg),proxy:this.cfg.phase2?.agyProxy,
        checkRoute:makeCodexCheck(route),
        beforeRequest:()=>{
          this.touchTaskHeartbeat(id,{source:'llm_request'})
          l.db.prepare('UPDATE task_runs SET request_count=request_count+1 WHERE id=?').run(run_id)
        }})

      // Check whether executor initiated a sandbox gate ask_question pause before treating non-zero/no-reply as failure
      const pendingQuestion=extractPendingGateQuestion({
        task:l.task(id),
        workspace,
        worktreePath:target,
        clean:text=>redact(text,this.cfg)
      })
      if(pendingQuestion && !this.stopIntents.has(run_id)) {
        const curBeforeGate=l.task(id)
        if(curBeforeGate.worktree_path && curBeforeGate.repository) {
          this.consolidateTaskWorktreeSafe(curBeforeGate,'gate-pause')
        }
        const runNow=this.run(run_id)
        if(key?.id && runNow) await this.revoke({...runNow,gateway_key_id:key.id})
        const rows=key?.id ? this.source.usage().filter(row=>row.callerKeyId===key.id) : []
        const audit=runNow ? auditRun(runNow,rows) : {complete:false,allFailed:false,tokens:null,usd:null}
        const tokens=directCli
          ? (Number.isSafeInteger(result?.tokens) ? result.tokens : null)
          : (audit.allFailed && audit.complete ? 0 : audit.tokens)
        const usd=directCli ? 0 : (audit.allFailed && audit.complete ? 0 : audit.usd)
        const mode=directCli
          ? (tokens!==null ? 'exact' : 'unknown')
          : (audit.complete ? 'exact' : (tokens!==null ? 'approx' : 'unknown'))
        let curArtifacts=[]
        try {
          const curTask=l.task(id)
          curArtifacts=[...files(workspace),...(curTask.worktree_path?worktreeArtifacts(curTask.worktree_path):[])]
        } catch {}
        const latestTask=l.task(id)
        const preApproved=latestTask.spec?.gate_approval?.approved===true
          && latestTask.spec?.gate_approval?.applied_while_running===true
          && !latestTask.spec?.gate_approval?.consumed_at
        if(preApproved) {
          const ts=now()
          const cleanTok=tokens!==null && Number.isSafeInteger(tokens) && tokens>=0 ? tokens : null
          const cleanUsd=usd!==null && Number.isFinite(usd) && usd>=0 ? Number(usd) : 0
          log(`🌐 已命中运行中预审批门禁，将自动放开外网并续跑：${pendingQuestion.question}`)
          l.tx(()=>{
            const cur=l.task(id)
            l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=? WHERE id=?")
              .run(cleanTok,cleanUsd,mode || 'unknown',ts,run_id)
            if(cleanTok!==null && cleanTok>0 && cur.quota_account_id) {
              l.db.prepare('INSERT OR IGNORE INTO usage_entries VALUES(?,?,?,?,?,?)').run(run_id,id,cur.quota_account_id,cleanTok,cleanTok,ts)
              l.db.prepare('UPDATE quota_accounts SET used=used+? WHERE id=?').run(cleanTok,cur.quota_account_id)
            }
            const nextSpec={
              ...(cur.spec || {}),
              gate_approval:{...(cur.spec.gate_approval || {}),consumed_at:ts},
              pending_question:{...pendingQuestion,status:'approved',decision:'approve',answered_by:cur.spec.gate_approval?.decided_by || 'admin',answered_at:ts}
            }
            l.db.prepare("UPDATE tasks SET status='已分派',artifacts=?,tokens_used=tokens_used+?,run_id=NULL,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?")
              .run(JSON.stringify(curArtifacts),cleanTok ?? 0,JSON.stringify(nextSpec),ts,id)
            l.event(id,'hub','门禁自动续跑','命中运行中已写入的预审批门禁，自动放开外网重新派发')
          })
          this.settledViewCache.delete(id)
          if(!l.task(id).paused_at) {
            queueMicrotask(()=>{
              try {this.start(id,{idempotencyKey:`gate-preapproved:${run_id}`})} catch {}
            })
          }
          return
        }
        log(`❓ 执行者发起沙箱门禁确认提问：${pendingQuestion.question}`)
        this.pauseForGateQuestion(id,run_id,pendingQuestion,{tokens,usd,mode,artifacts:curArtifacts})
        return
      }

      // Enrich upstream gateway diagnostic & auto-failover up to 2 backup providers on 429/5xx in membership mode
      const triedProviders=new Set([route.provider,`${route.provider}:${route.account_id || ''}`])
      let recordedCurrentRouteFailure=false
      for(let hop=0;hop<2 && !directCli && result?.error && key?.id;hop++) {
        const keyRows=this.source.usage().filter(row=>row.callerKeyId===key.id)
        const errRow=keyRows.find(r=>r.err || (Number.isInteger(r.status) && r.status>=400))
        if(errRow) {
          const hint=`Magpie HTTP ${errRow.status}${errRow.err?'：'+errRow.err:''}`
          if(!String(result.detail || '').includes(String(errRow.err || `HTTP ${errRow.status}`))) {
            result={...result,detail:`${result.detail}（${hint}）`}
          }
        }
        try {
          recordRouteFailure(l.db,{
            provider:route.provider,
            model:route.model,
            status:errRow?.status ?? result.upstreamStatus ?? null,
            detail:result.detail || errRow?.err || ''
          })
          recordedCurrentRouteFailure=true
        } catch {}
        const isDshTimeoutOrReject=(task.assignee==='dsh' || task.assignee==='whale') &&
          /SIGKILL|timeout|超时|429|受限|拒绝|50[0234]|empty reply|spent on reasoning|PI_AI_ERROR|gateway_error|未完成/i.test(result.detail || '')
        const upstreamTransient=isDshTimeoutOrReject ||
          (errRow && (errRow.status===429 || errRow.status>=500)) ||
          (result.upstreamStatus && (result.upstreamStatus===429 || result.upstreamStatus>=500)) ||
          /Service temporarily unavailable|HTTP 50[234]|HTTP 429|RATE_LIMIT:\s*429|rate_limit_error|暂时受限|empty reply|spent on reasoning|PI_AI_ERROR/i.test(result.detail || '')
        if(route?.manual) {
          result={...result,detail:`${result.detail}（手动指定模型 ${route.provider}/${route.model} 响应异常，已按指定约束停止自动切换其他模型）`}
          log(`手动指定模型 ${route.provider}/${route.model} 上游受限或异常，保持指定模型约束不自动切换备选线路`)
          break
        }
        if(effectiveExpiring) {
          result={...result,detail:`${result.detail}（临期快消目标线路 ${route.provider}/${route.model} 受限或异常，已按策略停止切换常规备选线路）`}
          log(`临期快消目标线路 ${route.provider}/${route.model} 上游受限或异常，按策略不切换备选线路以免浪费正常额度`)
          break
        }
        if(this.strictReconcile() || signal.aborted || Date.now()>=deadline || !upstreamTransient) break
        const alt=this.backupRouteFor(task.assignee,triedProviders)
        if(!alt) break
        triedProviders.add(alt.provider)
        triedProviders.add(`${alt.provider}:${alt.account_id || ''}`)
        await this.revoke({...this.run(run_id),gateway_key_id:key.id})
        log(`主选线路 ${route.provider}/${route.model} 上游受限或异常，自动切换备选线路 ${alt.provider}/${alt.model}`)
        l.tx(()=>l.event(id,'hub','推荐路线',`自动故障切换 → ${alt.provider}/${alt.model}`))
        route=alt
        recordedCurrentRouteFailure=false
        const remainingMs=Math.max(1,deadline-Date.now())
        key=await this.gateway.issue(run_id,alt,{timeoutMs:remainingMs})
        const altAccount=alt.account==='' ? null : (alt.account_id ?? null)
        l.db.prepare(`UPDATE task_runs SET provider=?,model=?,account=?,token_limit=?,cost_limit_usd=?,
          gateway_key_id=?,gateway_key_expires_at=?,revoked_at=NULL,request_count=0,updated_at=? WHERE id=?`)
          .run(alt.provider,alt.model,altAccount,alt.token_limit ?? null,alt.cost_limit_usd ?? null,key.id,key.expiresAt ?? null,now(),run_id)
        result=await this.executors[task.assignee]({task,cwd:target,workspace,privateDir:path.join(this.root,'data'),brief:safeBrief,route:alt,key:key?.key,signal,log,timeoutMs:remainingMs,maxCeilingMs:remainingMs,idleTimeoutMs,
          clean:text=>redact(text,this.cfg),proxy:this.cfg.phase2?.agyProxy,
          checkRoute:makeCodexCheck(alt),
          beforeRequest:()=>{
          this.touchTaskHeartbeat(id,{source:'llm_request'})
          l.db.prepare('UPDATE task_runs SET request_count=request_count+1 WHERE id=?').run(run_id)
        }})
      }
      if(!recordedCurrentRouteFailure && result?.error && route?.provider) {
        try {
          recordRouteFailure(l.db,{
            provider:route.provider,
            model:route.model,
            status:result.upstreamStatus ?? null,
            detail:result.detail || ''
          })
        } catch {}
      }
      log(result.detail)
    } catch(e) {
      result={...result,error:true,detail:redact(e.message,this.cfg)}
      try {log('执行中断 '+result.detail)} catch {}
    } finally {
      if(flushTimer) emitProgress()
    }
    const stopIntent=this.stopIntents.get(run_id)
    if(stopIntent) {
      this.stopIntents.delete(run_id)
      try {
        const curStop=l.task(id)
        if(curStop.worktree_path && curStop.repository) {
          this.consolidateTaskWorktreeSafe(curStop,stopIntent.mode==='cancel' ? 'run-cancel' : 'run-pause')
        }
      } catch {}
      const runNow=this.run(run_id)
      if(key?.id && runNow) await this.revoke({...runNow,gateway_key_id:key.id})
      const rows=key?.id ? this.source.usage().filter(row=>row.callerKeyId===key.id) : []
      const audit=runNow ? auditRun(runNow,rows) : {complete:false,allFailed:true,tokens:null,usd:null}
      const tokens=audit.allFailed && audit.complete ? 0 : audit.tokens
      const usd=audit.allFailed && audit.complete ? 0 : audit.usd
      const modeAttr=directCli ? ((agyAgents.has(task.assignee) || task.assignee==='dot')?'unknown':'approx') : (audit.complete?'exact':(tokens!==null?'approx':'unknown'))
      const targetStatus=stopIntent.mode==='cancel' ? '已打回' : '已分派'
      const evName=stopIntent.mode==='cancel' ? '已终止' : '已暂停'
      const evDetail=stopIntent.detail || (stopIntent.mode==='cancel' ? '用户手动终止任务' : '用户手动暂停任务，可随时继续执行')
      l.tx(()=>{
        l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
        l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=? WHERE id=?")
          .run(tokens,usd,modeAttr,now(),run_id)
        const cur=l.task(id)
        if(cur.run_id===run_id) {
          if(tokens!==null && Number.isSafeInteger(tokens) && tokens>0 && cur.quota_account_id) {
            l.db.prepare('INSERT OR IGNORE INTO usage_entries VALUES(?,?,?,?,?,?)').run(run_id,id,cur.quota_account_id,tokens,tokens,now())
            l.db.prepare('UPDATE quota_accounts SET used=used+? WHERE id=?').run(tokens,cur.quota_account_id)
          }
          l.db.prepare("UPDATE tasks SET status=?,tokens_used=tokens_used+?,run_id=NULL,review_note=CASE WHEN ?<>'' THEN ? ELSE review_note END WHERE id=?")
            .run(targetStatus,tokens ?? 0,stopIntent.mode==='cancel'?evDetail:'',evDetail,id)
          l.event(id,stopIntent.actor || 'admin',evName,evDetail)
          if(stopIntent.mode==='pause') l.event(id,'hub','已分派','已暂停执行，可随时恢复派单')
        }
      })
      return
    }
    if(task.assignee==='grok' || task.assignee==='cloudbase-image' || isBailianDirect || isCloudbaseDirect) {
      const label=task.assignee==='grok'?'Grok':isBailianDirect?`百炼 (${route.model})`:'CloudBase 批生图'
      const isImgDirect=task.assignee==='cloudbase-image' || isBailianDirect || isCloudbaseDirect
      const ledgerFailed=isImgDirect && result.code==='E_LEDGER_DEDUCT_FAILED'
      const outArtifacts=result.error
        ? (ledgerFailed ? files(workspace) : (isImgDirect ? files(workspace).filter(f=>f.startsWith('inputs/')) : []))
        : files(workspace)
      l.tx(()=>{
        l.db.prepare("UPDATE task_runs SET state='settled',outcome=?,attribution_mode='approx',updated_at=? WHERE id=?")
          .run(result.error?'failed':'complete',now(),run_id)
        if(ledgerFailed) {
          const compId=result.compensation?.id || 'unknown'
          const count=result.unbilled_count ?? result.files?.length ?? 0
          l.event(id,'hub','台账告警',`cloudbase-hy-image 扣减失败（待补偿 ${count} 张，补偿单 ${compId}）：${redact(result.ledger_error || result.detail,this.cfg)}`)
        }
        l.finish(id,run_id,{amount:null,artifacts:outArtifacts,error:result.error,detail:redact(result.detail,this.cfg)})
        if(result.error) l.event(id,'hub','已分派',ledgerFailed ? '台账扣减失败，请先执行补偿后再决定是否重试' : '可手动重试 '+label)
      })
      if(!result.error && isGenerativeMediaTask(task) && outArtifacts.some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/'))) {
        void this.evaluateTaskMedia(id)
      }
      return
    }
    if(result?.asyncPending) {
      this.ledger.tx(()=>this.ledger.event(id,'hub','远端派单',redact(result.detail || '已推送至远端个人智能体，等待回执',this.cfg)))
      return
    }
    if(agyAgents.has(task.assignee) || task.assignee==='dot' || isDirectOpenai || isCustomPlugin) {
      const current=l.task(id)
      if(current.worktree_path && current.repository) {
        this.consolidateTaskWorktreeSafe(current,result.error ? 'run-interrupted' : 'run-submit')
      }
      let artifacts=[]
      if(!result.error) {
        try {artifacts=[...files(workspace),...(current.worktree_path?worktreeArtifacts(current.worktree_path):[])]} catch {}
      }
      const tokens=!result.error && Number.isSafeInteger(result.tokens) && result.tokens>=0 ? result.tokens : null
      const mode=tokens!==null ? 'exact' : 'unknown'
      l.tx(()=>{
        l.db.prepare("UPDATE task_runs SET state='settled',outcome=?,tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=? WHERE id=?")
          .run(result.error?'failed':'complete',tokens,result.error?null:0,mode,now(),run_id)
        l.finish(id,run_id,{tokens,amount:result.error?null:(tokens ?? 0),artifacts,error:result.error,detail:redact(result.detail,this.cfg)})
        if(result.error) l.event(id,'hub','已分派','可手动重试 '+task.assignee)
      })
      if(!result.error && isGenerativeMediaTask(current) && artifacts.some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/'))) {
        void this.evaluateTaskMedia(id)
      }
      return
    }
    if(!this.strictReconcile()) {
      const runNow=this.run(run_id)
      if(key?.id) await this.revoke({...runNow,gateway_key_id:key.id})
      const rows=key?.id ? this.source.usage().filter(row=>row.callerKeyId===key.id) : []
      const audit=auditRun(this.run(run_id),rows)
      const tokens=audit.allFailed && audit.complete ? 0 : audit.tokens
      const usd=audit.allFailed && audit.complete ? 0 : audit.usd
      const mode=audit.complete ? 'exact' : (tokens!==null ? 'approx' : 'unknown')
      const current=l.task(id)
      if(current.worktree_path && current.repository) {
        this.consolidateTaskWorktreeSafe(current,result.error ? 'run-interrupted' : 'run-submit')
      }
      let artifacts=[]
      if(!result.error) {
        try {artifacts=[...files(workspace),...(current.worktree_path?worktreeArtifacts(current.worktree_path):[])]} catch {}
      }
      const finDetail=result.error
        ? redact(result.detail || '执行未完成',this.cfg)
        : (tokens!==null ? `已完成（核对 ${tokens} tokens）` : redact(result.detail || '已完成',this.cfg))
      l.tx(()=>{
        l.db.prepare("UPDATE task_runs SET state='settled',outcome=?,tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=? WHERE id=?")
          .run(result.error?'failed':'complete',tokens,usd,mode,now(),run_id)
        l.finish(id,run_id,{tokens,amount:result.error?null:(tokens ?? 0),artifacts,error:result.error,detail:finDetail})
        if(result.error) l.event(id,'hub','已分派','可手动重试 '+task.assignee)
      })
      if(!result.error && isGenerativeMediaTask(current) && artifacts.some(a=>/\.(png|jpe?g|webp)$/i.test(a) && !a.startsWith('inputs/'))) {
        void this.evaluateTaskMedia(id)
      }
      return
    }
    const run=this.run(run_id)
    if(run.state==='reserved' || !run.request_count) {
      if(!key || await this.revoke({...run,gateway_key_id:key.id})) {
        l.tx(()=>{
          l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',tokens=0,actual_cost_usd=0,attribution_mode='exact',updated_at=? WHERE id=?").run(now(),run_id)
          l.finish(id,run_id,{amount:null,error:true,detail:'运行未提交远端请求。'+redact(result.detail,this.cfg)})
          l.event(id,'hub','已分派','未提交远端请求，可发起新派单')
        })
        return
      }
    }
    l.tx(()=>{
      this.setReconciling(run_id,result.error?'failed':'complete')
      l.event(id,'hub','待对账',result.error ? redact(result.detail,this.cfg) : '等待短期 Key 吊销与 Magpie 用量核对')
    })
    await this.reconcileOne(this.run(run_id))
  }
  async revoke(run) {
    if(run.revoked_at) return true
    if(!run.gateway_key_id) return false
    try {
      await this.gateway.revoke(run.gateway_key_id)
      this.ledger.db.prepare('UPDATE task_runs SET revoked_at=? WHERE id=?').run(now(),run.id)
      return true
    } catch {return false}
  }
  async reconcileOne(run) {
    if(!run.gateway_key_id || !await this.revoke(run)) return
    const l=this.ledger
    const rows=this.source.usage().filter(row=>row.callerKeyId===run.gateway_key_id)
    const audit=auditRun(run,rows)
    const {complete,hasSuccess,allFailed,usd}=audit
    const tokens=allFailed && complete?0:audit.tokens
    const canSettle=complete && ((run.outcome==='complete' && hasSuccess) ||
      (run.outcome==='failed' && (hasSuccess || allFailed)))
    if(!canSettle) {
      if(tokens!==null) l.db.prepare(`UPDATE task_runs SET tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=?
        WHERE id=? AND state='reconciling' AND (tokens IS NOT ? OR actual_cost_usd IS NOT ? OR attribution_mode IS NOT ?)`)
        .run(tokens,usd,complete?'exact':'approx',now(),run.id,tokens,usd,complete?'exact':'approx')
      return
    }
    if(tokens===null) return
    const t=l.task(run.task_id), workspace=path.join(this.root,'workspaces',t.id)
    if(t.worktree_path && t.repository) {
      this.consolidateTaskWorktreeSafe(t,run.outcome==='failed' ? 'reconcile-failed' : 'reconcile-submit')
    }
    let artifacts=[]
    try {artifacts=[...files(workspace),...(t.worktree_path?worktreeArtifacts(t.worktree_path):[])]} catch {}
    l.tx(()=>{
      if(this.run(run.id).state!=='reconciling') return
      l.db.prepare("UPDATE task_runs SET state='settled',tokens=?,actual_cost_usd=?,attribution_mode='exact',updated_at=? WHERE id=?")
        .run(tokens,usd,now(),run.id)
      const priorPending=run.outcome==='failed'
        ? l.db.prepare("SELECT detail FROM task_events WHERE task_id=? AND event='待对账' ORDER BY id DESC LIMIT 1").get(t.id)?.detail
        : null
      const settleDetail=run.outcome==='failed' && priorPending && !/^等待短期 Key/.test(priorPending)
        ? `${priorPending}（核对 ${tokens} tokens）`
        : '按短期 Key 核对 '+tokens+' tokens'
      l.finish(t.id,run.id,{tokens,amount:tokens,artifacts,error:run.outcome==='failed',detail:settleDetail})
      if(run.outcome==='failed') l.event(t.id,'hub','已分派','失败运行已对账，可发起新派单')
    })
  }
  settleLostRemoteRun(task,run,{nodeId='win',detail='Win 远端运行失联，已自动收敛'}={}) {
    const l=this.ledger
    const taskId=task.id
    const runId=run.id
    const ts=now()
    const tokens=backfillRemoteTokensFromLog(this.root,taskId)
    const attrMode=tokens!==null ? 'approx' : 'unknown'
    const workspace=path.join(this.root,'workspaces',taskId)
    const wsInputFiles=files(workspace).filter(f=>f.startsWith('inputs/'))
    let settled=false
    l.tx(()=>{
      const cur=l.task(taskId)
      if(cur.status!=='执行中' || cur.run_id!==runId) return
      l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',tokens=?,actual_cost_usd=NULL,attribution_mode=?,execution_node=?,agent=?,updated_at=? WHERE id=?")
        .run(tokens,attrMode,nodeId,cur.assignee || '',ts,runId)
      this.nodes.recordUsage({
        runId,
        taskId,
        nodeId,
        agent:cur.assignee || '',
        provider:run.provider || null,
        model:run.model || null,
        tokens,
        costUsd:null,
        outcome:'failed',
        attributionMode:attrMode,
        ts
      })
      l.finish(taskId,runId,{
        tokens,
        amount:null,
        artifacts:wsInputFiles,
        error:true,
        detail:`[Win] ${detail}${tokens!==null ? `（已回填日志用量 ${tokens} tokens）` : ''}`
      })
      l.event(taskId,'hub','已分派','Win 远端运行已自动收敛释放，节点就绪后可重派 '+(cur.assignee || ''))
      settled=true
    })
    if(settled) {
      this.remoteJobs.delete(taskId)
      this.settledViewCache.delete(taskId)
      void this.afterSettled(taskId)
    }
    return settled
  }
  reconcileRemoteRuns({nowMs=Date.now()}={}) {
    if(this.reconcilingRemote) return this.reconcilingRemote
    const l=this.ledger
    const cfg=this.remoteConvergence || REMOTE_CONVERGENCE_DEFAULTS
    const missingGraceMs=Number.isFinite(cfg.missingGraceMs) ? cfg.missingGraceMs : REMOTE_CONVERGENCE_DEFAULTS.missingGraceMs
    const lostTimeoutMs=Number.isFinite(cfg.lostTimeoutMs) ? cfg.lostTimeoutMs : REMOTE_CONVERGENCE_DEFAULTS.lostTimeoutMs
    const ceilingGraceMs=Number.isFinite(cfg.ceilingGraceMs) ? cfg.ceilingGraceMs : REMOTE_CONVERGENCE_DEFAULTS.ceilingGraceMs
    const silenceProbeMs=Number.isFinite(cfg.silenceProbeMs) ? cfg.silenceProbeMs : REMOTE_CONVERGENCE_DEFAULTS.silenceProbeMs
    const reservedTimeoutMs=Number.isFinite(cfg.reservedTimeoutMs) ? cfg.reservedTimeoutMs : REMOTE_CONVERGENCE_DEFAULTS.reservedTimeoutMs

    const activeRemoteTasks=l.db.prepare("SELECT id FROM tasks WHERE status='执行中' AND execution_node='win' AND run_id IS NOT NULL").all()
    if(!activeRemoteTasks.length) return Promise.resolve()

    this.reconcilingRemote=(async()=>{
      let probedNode=false
      for(const row of activeRemoteTasks) {
        let task
        try {task=l.task(row.id)} catch {continue}
        if(task.status!=='执行中' || !task.run_id || (task.execution_node || 'mac')!=='win') continue
        if(this.jobs.has(task.id)) continue // dispatch HTTP request still in flight
        const run=this.run(task.run_id)
        if(!run || run.state==='settled') {
          l.tx(()=>{
            const cur=l.task(task.id)
            if(cur.status!=='执行中' || cur.run_id!==task.run_id) return
            l.finish(task.id,task.run_id,{amount:null,error:true,detail:'[Win] 远端运行记录已结束但任务状态未同步，已自动收敛'})
          })
          this.remoteJobs.delete(task.id)
          continue
        }
        const reservedMs=Date.parse(run.reserved_at || task.updated_at) || nowMs
        if(run.state==='reserved') {
          if(nowMs-reservedMs>=reservedTimeoutMs) {
            this.settleLostRemoteRun(task,run,{nodeId:'win',detail:'远端派单预留超时未确认启动，已自动释放'})
          }
          continue
        }
        if(run.state!=='launched') continue

        const launchedMs=Date.parse(run.launched_at || run.reserved_at || task.updated_at) || nowMs
        const runUpdatedMs=Date.parse(run.updated_at || '') || 0
        const memJob=this.remoteJobs.get(task.id)
        const memProgressMs=memJob?.last_progress_at ? (Date.parse(memJob.last_progress_at) || 0) : 0
        const lastActivityMs=Math.max(launchedMs,runUpdatedMs,memProgressMs)
        const budget=taskBudget(task)
        const exceededCeiling=(nowMs-launchedMs)>=(budget.maxCeilingMs+ceilingGraceMs)

        let node=this.nodes.get('win')
        const workerOnline=Boolean(node?.online && this.nodes.isHeartbeatFresh(node.last_heartbeat_at,nowMs))

        const inspectWorkerStatus=async()=>{
          let statusResp=null
          try {
            statusResp=await this.nodes.queryWorkerTaskStatus('win',task.id,{runId:task.run_id})
          } catch {
            return 'unreachable'
          }
          if(!statusResp?.ok || !statusResp.data || typeof statusResp.data!=='object') return 'unreachable'
          const st=statusResp.data
          if(st.status==='completed') {
            if(!st.run_id || st.run_id===task.run_id) {
              try {
                this.acceptNodeCompletion('win',task.id,st)
                return 'settled'
              } catch {
                return 'error'
              }
            }
            this.settleLostRemoteRun(task,run,{nodeId:'win',detail:'远端 Worker 已无匹配运行记录（仅存历史运行结果），已自动收敛'})
            return 'settled'
          }
          if(st.status==='running' && (!st.run_id || st.run_id===task.run_id)) {
            if(exceededCeiling) {
              await this.nodes.stopTaskOnWorker('win',task.id,{run_id:task.run_id,reason:'ceiling_timeout'}).catch(()=>{})
              this.settleLostRemoteRun(task,run,{nodeId:'win',detail:`远端运行超过最大时长上限（${Math.round(budget.maxCeilingMs/60000)}m），已强制终止并收敛`})
              return 'settled'
            }
            const ts=now()
            l.tx(()=>{
              l.db.prepare("UPDATE task_runs SET updated_at=? WHERE id=? AND state='launched'").run(ts,run.id)
              l.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(ts,task.id)
            })
            if(memJob) memJob.last_progress_at=ts
            return 'running'
          }
          if(st.status==='unknown' || (st.run_id && st.run_id!==task.run_id)) {
            this.settleLostRemoteRun(task,run,{nodeId:'win',detail:'远端运行进程已退出且未回传完成态（Worker 查询无此运行），已自动收敛'})
            return 'settled'
          }
          return 'unknown'
        }

        if(workerOnline) {
          const activeTasks=Array.isArray(node.meta?.active_tasks) ? node.meta.active_tasks : null
          const pendingForTask=Array.isArray(node.meta?.pending_completions)
            && node.meta.pending_completions.some(p=>p?.task_id===task.id && (!p.run_id || p.run_id===task.run_id))
          const missingFromWorker=activeTasks!==null && !activeTasks.includes(task.id) && (nowMs-launchedMs)>=missingGraceMs
          const silentTooLong=(nowMs-lastActivityMs)>=silenceProbeMs
          if(pendingForTask || missingFromWorker || silentTooLong || exceededCeiling) {
            await inspectWorkerStatus()
          }
          continue
        }

        // Win node heartbeat stale or offline: actively probe once, then enforce bounded lost timeout
        if(!probedNode) {
          probedNode=true
          try {
            node=await this.nodes.probeNode('win')
          } catch {}
        }
        if(node?.online && this.nodes.isHeartbeatFresh(node.last_heartbeat_at,nowMs)) {
          await inspectWorkerStatus()
          continue
        }
        const hbMs=node?.last_heartbeat_at ? (Date.parse(node.last_heartbeat_at) || 0) : 0
        const offlineAnchorMs=Math.max(lastActivityMs,hbMs)
        if((nowMs-offlineAnchorMs)>=lostTimeoutMs || exceededCeiling) {
          const elapsedSec=Math.max(1,Math.round((nowMs-offlineAnchorMs)/1000))
          this.settleLostRemoteRun(task,run,{
            nodeId:'win',
            detail:exceededCeiling
              ? `远端节点离线且已超过最大运行时长上限，已自动收敛`
              : `远端节点失联超时（心跳与进度中断已持续 ${elapsedSec}s，超过 ${Math.round(lostTimeoutMs/1000)}s 兜底阈值），已自动收敛`
          })
        }
      }
    })().finally(()=>{
      this.reconcilingRemote=null
    })
    return this.reconcilingRemote
  }
  reconcile() {
    if(this.reconciling) return this.reconciling
    const rows=this.ledger.db.prepare("SELECT * FROM task_runs WHERE state='reconciling'").all()
      .filter(run=>!this.jobs.has(run.task_id))
    this.reconciling=Promise.allSettled([
      ...rows.map(run=>this.reconcileOne(run)),
      this.reconcileRemoteRuns()
    ]).finally(()=>{
      this.reconciling=null
      void this.drainQueue()
    })
    return this.reconciling
  }
  pauseForGateQuestion(id,runId,pendingQuestion,{tokens=null,usd=null,mode='unknown',artifacts=[],nodeId=null}={}) {
    const l=this.ledger, ts=now()
    const cleanTok=tokens!==null && Number.isSafeInteger(tokens) && tokens>=0 ? tokens : null
    const cleanUsd=usd!==null && Number.isFinite(usd) && usd>=0 ? Number(usd) : 0
    const updated=l.tx(()=>{
      const cur=l.task(id)
      if(runId) {
        l.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',tokens=?,actual_cost_usd=?,attribution_mode=?,updated_at=? WHERE id=?")
          .run(cleanTok,cleanUsd,mode || 'unknown',ts,runId)
        if(nodeId && this.nodes?.recordUsage) {
          const runRow=this.run(runId)
          this.nodes.recordUsage({
            runId,taskId:id,nodeId,agent:cur.assignee || '',
            provider:runRow?.provider || null,model:runRow?.model || null,
            tokens:cleanTok,costUsd:cleanUsd,outcome:'complete',attributionMode:mode || 'unknown',ts
          })
        }
        if(cleanTok!==null && cleanTok>0 && cur.quota_account_id) {
          l.db.prepare('INSERT OR IGNORE INTO usage_entries VALUES(?,?,?,?,?,?)').run(runId,id,cur.quota_account_id,cleanTok,cleanTok,ts)
          l.db.prepare('UPDATE quota_accounts SET used=used+? WHERE id=?').run(cleanTok,cur.quota_account_id)
        }
      }
      l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(id)
      const nextSpec={...(cur.spec || {}),pending_question:pendingQuestion}
      l.db.prepare("UPDATE tasks SET status='已分派',artifacts=?,tokens_used=tokens_used+?,run_id=NULL,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?")
        .run(JSON.stringify(artifacts),cleanTok ?? 0,JSON.stringify(nextSpec),ts,id)
      const qDetail=`${pendingQuestion.question}${pendingQuestion.reason ? '（原因：'+pendingQuestion.reason+'）' : ''}`
      l.event(id,cur.assignee || 'hub','门禁提问',qDetail)
      l.event(id,'hub','已分派','等待管理员确认沙箱门禁申请（通过 / 不通过）')
      return l.task(id)
    })
    this.settledViewCache.delete(id)
    return updated
  }
  answerGateQuestion(id,data={},actor='admin') {
    const decision=String(data?.decision || '').trim().toLowerCase()
    if(!['approve','deny'].includes(decision)) fail('门禁确认操作无效，请选择 approve（通过）或 deny（不通过）',400,'invalid_gate_decision')
    const cleanNote=field(data?.note,'note',false).slice(0,800)
    const closeTask=decision==='deny' && data?.close_task===true
    const autoDispatch=data?.auto_dispatch!==false && !closeTask
    const wantsResume=data?.resume===true
    const l=this.ledger, ts=now()
    const answerId=randomUUID()
    let appliedWhileRunning=false
    const updated=l.tx(()=>{
      const cur=l.expect(id,'待拆解','已分派','执行中','待验收')
      if(cur.status==='执行中' && closeTask) {
        fail('任务正在执行中，无法在门禁裁决时直接结案打回；请先调用 /cancel 终止任务，或去掉 close_task 仅写入离线门禁裁决',409,'task_running_cancel_first')
      }
      appliedWhileRunning=cur.status==='执行中'
      const prevQ=cur.spec?.pending_question || null
      const resolvedQ=prevQ && typeof prevQ==='object'
        ? {
            ...prevQ,
            status:decision==='approve'?'approved':'denied',
            decision,
            option_id:typeof data?.option_id==='string' && data.option_id.trim() ? data.option_id.trim().slice(0,40) : decision,
            answer_note:cleanNote,
            answered_by:actor,
            answered_at:ts
          }
        : null
      const reqRepoRaw=typeof data?.repository==='string' && data.repository.trim()
        ? data.repository.trim()
        : (typeof prevQ?.requested_repository==='string' && prevQ.requested_repository.trim() ? prevQ.requested_repository.trim() : '')
      const isRepoGate=prevQ?.kind==='repository_access' || Boolean(data?.repository)
      const wantsNetworkInGate=!isRepoGate || (Array.isArray(prevQ?.requested_scope) && prevQ.requested_scope.includes('outbound_network'))
      let boundRepoPath=null
      if(decision==='approve' && reqRepoRaw) {
        if(appliedWhileRunning) fail('任务正在执行中，无法在运行期动态改绑仓库；请等待当前轮结束后再批准绑定仓库',409,'task_running_cancel_first')
        boundRepoPath=(cur.execution_node || 'mac')==='mac' ? repository(reqRepoRaw) : reqRepoRaw
        l.setRepository(id,boundRepoPath,actor)
      }
      const prevNetApproved=cur.spec?.gate_approval?.approved===true && cur.spec?.gate_approval?.allow_network!==false
      const gateApproval=decision==='approve'
        ? {
            approved:true,
            allow_network:wantsNetworkInGate ? true : prevNetApproved,
            allow_web_search:wantsNetworkInGate ? true : prevNetApproved,
            ...(boundRepoPath ? {allow_repository:boundRepoPath} : {}),
            scope:Array.isArray(prevQ?.requested_scope) && prevQ.requested_scope.length
              ? prevQ.requested_scope
              : (isRepoGate ? ['repository_worktree'] : ['outbound_network','web_search']),
            note:cleanNote,
            decided_by:actor,
            decided_at:ts,
            ...(appliedWhileRunning ? {applied_while_running:true} : {})
          }
        : {
            approved:false,
            allow_network:false,
            allow_web_search:false,
            note:cleanNote,
            decided_by:actor,
            decided_at:ts,
            ...(appliedWhileRunning ? {applied_while_running:true} : {})
          }
      const history=Array.isArray(cur.spec?.question_history) ? cur.spec.question_history.slice(-9) : []
      if(resolvedQ) history.push(resolvedQ)
      const nextSpec={
        ...(cur.spec || {}),
        ...(resolvedQ ? {pending_question:resolvedQ} : {}),
        gate_approval:gateApproval,
        question_history:history
      }
      if(!resolvedQ) delete nextSpec.pending_question
      const ws=path.join(this.root,'workspaces',id)
      try {
        fs.mkdirSync(ws,{recursive:true,mode:0o700})
        fs.writeFileSync(path.join(ws,'QUESTION_ANSWER.md'),formatQuestionAnswerMarkdown(prevQ,gateApproval),{mode:0o600})
      } catch {}
      if(closeTask) {
        const rejectNote=cleanNote || '管理员未通过沙箱外网门禁申请并结案打回'
        l.db.prepare("UPDATE tasks SET status='已打回',paused_at=NULL,review_note=?,reject_count=reject_count+1,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?")
          .run(rejectNote,JSON.stringify(nextSpec),ts,id)
        l.event(id,actor,'门禁裁决',`不通过并结案打回${cleanNote ? '：'+cleanNote : ''}`)
        l.event(id,actor,'已打回',rejectNote)
        const after=l.task(id)
        if(after.parent_id) l.syncParentStatus(after.parent_id,{reason:'子任务门禁申请已打回'})
        return after
      }
      if(appliedWhileRunning) {
        l.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
          .run(JSON.stringify(nextSpec),ts,id)
        const runningSummary=decision==='approve'
          ? `[执行中预裁决] 已直接落审批：放开外网与检索门禁${cleanNote ? '（批注：'+cleanNote+'）' : ''}，当前运行继续，本轮触发门禁或下次续跑将自动生效`
          : `[执行中预裁决] 已直接落审批：保持离线安全沙箱${cleanNote ? '（说明：'+cleanNote+'）' : ''}，当前运行继续，后续不再重复弹窗`
        l.event(id,actor,'门禁裁决',runningSummary)
        return l.task(id)
      }
      const nextStatus=cur.status==='待验收' ? '已分派' : cur.status
      l.db.prepare('UPDATE tasks SET status=?,spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
        .run(nextStatus,JSON.stringify(nextSpec),ts,id)
      const verdictSummary=decision==='approve'
        ? `通过：允许放开外网与检索门禁${cleanNote ? '（批注：'+cleanNote+'）' : ''}`
        : `不通过：保持默认离线安全沙箱继续执行${cleanNote ? '（说明：'+cleanNote+'）' : ''}`
      l.event(id,actor,'门禁裁决',verdictSummary)
      if(nextStatus==='已分派' && cur.assignee && (!cur.paused_at || wantsResume)) {
        l.event(id,'hub','已分派',decision==='approve' ? '门禁已放开，准备续跑 '+cur.assignee : '保持离线沙箱，准备续跑 '+cur.assignee)
      }
      return l.task(id)
    })
    this.settledViewCache.delete(id)
    if(appliedWhileRunning) {
      return {...this.view(updated),gate_applied:true,gate_applied_while_running:true,auto_dispatched:false}
    }
    if(updated.paused_at) {
      if(wantsResume && autoDispatch && updated.status==='已分派' && updated.assignee) {
        const started=this.start(id,{idempotencyKey:`gate-answer:${answerId}`,resume:true})
        return {...started,gate_applied:true,auto_dispatched:true,resumed:true}
      }
      return {...this.view(updated),gate_applied:true,auto_dispatched:false,paused:true}
    }
    if(autoDispatch && updated.status==='已分派' && updated.assignee) {
      return this.start(id,{idempotencyKey:`gate-answer:${answerId}`})
    }
    return this.view(updated)
  }
  closeReconciliation(id,decision,note) {
    const l=this.ledger
    const run=this.run(l.expect(id,'执行中').run_id)
    if(run?.state!=='reconciling') fail('任务当前不在待对账状态',409)
    if(!['close','release'].includes(decision)) fail('待对账操作无效')
    const expiresAt=Date.parse(run.gateway_key_expires_at) || (Date.parse(run.launched_at)+20*60000)
    if(run.gateway_key_id && !run.revoked_at && !(expiresAt<=Date.now())) fail('短期 Key 尚未确认吊销或过期',409)
    const detail=field(note,'note')
    const updated=l.tx(()=>{
      if(this.run(run.id).state!=='reconciling') fail('运行已经结算',409)
      const exact=this.run(run.id)
      if(exact.attribution_mode==='exact' && exact.tokens!==null) {
        l.finish(id,run.id,{tokens:exact.tokens,amount:exact.tokens,artifacts:l.task(id).artifacts,error:true,detail:'人工确认后结转已核对用量'})
      }
      l.db.prepare("UPDATE task_runs SET state='settled',updated_at=? WHERE id=?").run(now(),run.id)
      const status=decision==='close'?'已打回':'已分派'
      l.db.prepare('UPDATE tasks SET run_id=NULL,status=? WHERE id=?').run(status,id)
      l.event(id,'admin',status,detail)
      const updatedTask=l.task(id)
      if(updatedTask.parent_id) l.syncParentStatus(updatedTask.parent_id,{reason:'子任务待对账已处理，父任务状态已刷新'})
      return updatedTask
    })
    void this.drainQueue()
    return this.view(updated)
  }
  consolidateTaskWorktreeSafe(task,reason='checkpoint',{recordEvent=true}={}) {
    if(!task?.id || !task.worktree_path || !task.repository) return {consolidated:false,commit:null,files:[],count:0}
    try {
      const ws=path.join(this.root,'workspaces',task.id)
      const saved=consolidateWorktree(task,ws,{reason})
      if(saved.consolidated && recordEvent) {
        const detail=`${reason}：已将 ${saved.count} 个未提交改动自动固化提交至任务分支 agent-task/${task.id} (${(saved.commit || '').slice(0,8)})，防止改动丢失`
        this.ledger.tx(()=>this.ledger.event(task.id,'hub','工作区固化',detail))
      }
      return saved
    } catch {
      return {consolidated:false,commit:null,files:[],count:0}
    }
  }
  review(id,decision,note,actor,opts={}) {
    const updated=this.ledger.tx(()=>this.reviewInTransaction(id,decision,note,actor,opts))
    if(decision==='approve') this.onTaskApproved(id,opts)
    return this.view(updated)
  }
  reviewInTransaction(id,decision,note,actor,{keepWorktree=false}={}) {
    const cur=this.ledger.task(id)
    if(!['approve','reject'].includes(decision)) fail('验收动作无效')
    const priorUnverified=Boolean(this.sourceInspectionBlock(cur,cur.artifacts))
    if(decision==='approve') {
      const kids=this.ledger.children(id)
      if(kids.length>0) {
        const unapproved=kids.filter(k=>k.status!=='已通过')
        if(unapproved.length>0) {
          fail(`尚有 ${unapproved.length}/${kids.length} 个直接子任务未通过（${unapproved.map(k=>'#'+k.id.slice(0,8)+':'+k.status).slice(0,5).join('、')}），父任务禁止验收通过`,409,'children_not_approved')
        }
      }
      if(cur.status!=='待验收') {
        fail(explainReviewStatusBlock(cur,decision),409,'review_invalid_status')
      }
      if(kids.length===0 && cur.assignee==='alice' && requiresAliceMediaDeliverable(cur) && !hasVerifiedAliceMediaFiles(this.root,id,cur.artifacts)) {
        fail('远端协同通道任务未检测到有效图片/视频产物文件，禁止无产物验收通过',409,'alice_missing_artifacts')
      } else if(kids.length===0 && priorUnverified) {
        fail(this.sourceInspectionBlock(cur,cur.artifacts),409,'source_unverified')
      }
      this.collaboration?.beforeApprove(id)
      this.collectChildArtifacts(id)
    } else if(cur.status!=='待验收') {
      fail(explainReviewStatusBlock(cur,decision),409,'review_invalid_status')
    }
    const l=this.ledger, t=l.review(id,decision,note,actor)
    if(decision==='reject' && t.worktree_path) {
      const ws=path.join(this.root,'workspaces',id)
      if(!keepWorktree) {
        const saved=rejectWorktree(t,ws)
        if(saved?.consolidated) {
          l.event(id,'hub','工作区固化',`打回前已将 ${saved.count} 个未提交改动固化至分支 agent-task/${id} (${(saved.commit || '').slice(0,8)})，重派后自动恢复续改`)
        }
        l.db.prepare('UPDATE tasks SET worktree_path=NULL,artifacts=? WHERE id=?').run('[]',id)
      } else {
        const saved=consolidateWorktree(t,ws,{reason:'reject-keep-worktree'})
        if(saved?.consolidated) {
          l.event(id,'hub','工作区固化',`打回返修前已将 ${saved.count} 个未提交改动固化至分支 agent-task/${id} (${(saved.commit || '').slice(0,8)})`)
        }
      }
    } else if(decision==='reject' && priorUnverified) {
      try {fs.rmSync(path.join(this.root,'workspaces',id,'REPLY.md'),{force:true})} catch {}
      const kept=(t.artifacts || []).filter(a=>a!=='REPLY.md')
      l.db.prepare('UPDATE tasks SET artifacts=? WHERE id=?').run(JSON.stringify(kept),id)
    }
    if(decision==='approve' && t.parent_id && l.task(t.parent_id).status==='已通过') {
      queueMicrotask(()=>this.onTaskApproved(t.parent_id))
    }
    return l.task(id)
  }
  _computeManagedAudit(managed,usageRows) {
    const usageByKey=new Map()
    for(const row of usageRows) {
      if(!row?.callerKeyId) continue
      if(!usageByKey.has(row.callerKeyId)) usageByKey.set(row.callerKeyId,[])
      usageByKey.get(row.callerKeyId).push(row)
    }
    let unauthorized_charges=0,unverified_runs=0
    for(const run of managed) {
      const rows=usageByKey.get(run.gateway_key_id) || []
      const audit=auditRun(run,rows)
      unauthorized_charges+=new Set(rows.filter(row=>!row.rejected && (success(row) || metered(row)) &&
        outsideScope(row,run)).map(row=>row.requestId || row)).size
      if((!audit.complete && (run.request_count>0 || rows.length>0)) || run.state==='reconciling') unverified_runs++
    }
    return {unauthorized_charges,unverified_runs}
  }
  auditManagedRuns() {
    const l=this.ledger
    const dbStamp=typeof l.dbStamp==='function' ? l.dbStamp() : ''
    const cached=this._managedAuditCache
    if(dbStamp && cached && cached.dbStamp===dbStamp) {
      if(!cached.hasManaged) return cached.value
      const usageRows=typeof this.source?.usage==='function' ? (this.source.usage() || []) : []
      const usageStamp=`${usageRows.length}:${this.source?.usageSize ?? ''}:${this.source?.usageMtime ?? ''}:${this.source?.usageOffset ?? ''}`
      if(cached.usageRef===usageRows && cached.usageStamp===usageStamp) return cached.value
      const val=this._computeManagedAudit(cached.managed,usageRows)
      this._managedAuditCache={dbStamp,hasManaged:true,managed:cached.managed,usageRef:usageRows,usageStamp,value:val}
      return val
    }
    const managed=l.db.prepare("SELECT id,gateway_key_id,provider,model,account,session_id,request_count,state FROM task_runs WHERE gateway_key_id IS NOT NULL OR state='reconciling'").all()
    if(!managed.length) {
      const zero={unauthorized_charges:0,unverified_runs:0}
      if(dbStamp) this._managedAuditCache={dbStamp,hasManaged:false,managed:[],usageRef:null,usageStamp:'',value:zero}
      return zero
    }
    const usageRows=typeof this.source?.usage==='function' ? (this.source.usage() || []) : []
    const usageStamp=`${usageRows.length}:${this.source?.usageSize ?? ''}:${this.source?.usageMtime ?? ''}:${this.source?.usageOffset ?? ''}`
    const val=this._computeManagedAudit(managed,usageRows)
    if(dbStamp) this._managedAuditCache={dbStamp,hasManaged:true,managed,usageRef:usageRows,usageStamp,value:val}
    return val
  }
  unauthorizedChargesCount() {
    return this.auditManagedRuns().unauthorized_charges
  }
  dashboard() {
    const l=this.ledger
    const policy=this.policy()
    let dbStamp=''
    try {
      const baseStamp=typeof l.dbStamp==='function'
        ? l.dbStamp()
        : `${l.db.prepare('SELECT total_changes() AS c').get()?.c ?? 0}:${l.db.prepare('PRAGMA data_version').get()?.data_version ?? 0}`
      dbStamp=`${baseStamp}:${JSON.stringify(policy.poolConcurrency || {})}:${Object.keys(this.source?.probes || {}).length}`
    } catch {}
    const nowMs=Date.now()
    if(dbStamp && this.dashboardCache.value && this.dashboardCache.stamp===dbStamp &&
      this.dashboardCache.liveRef===this.source?.live && nowMs-this.dashboardCache.at<2000) {
      return this.dashboardCache.value
    }
    const board=this.source.publicSnapshot(policy)
    const runs=l.db.prepare(`SELECT r.id,r.task_id,t.title,r.provider,r.model,r.state,r.tokens,r.actual_cost_usd,r.attribution_mode,r.outcome,
      COALESCE(NULLIF(r.execution_node,''), COALESCE(NULLIF(t.execution_node,''), 'mac')) AS execution_node,
      COALESCE(NULLIF(r.agent,''), t.assignee) AS agent,
      r.reserved_at,r.launched_at,r.updated_at,t.created_at,t.status FROM task_runs r JOIN tasks t ON t.id=r.task_id
      ORDER BY r.reserved_at DESC LIMIT 80`).all().map(run=>({...run,title:redact(run.title,this.cfg)}))
    const metrics=l.db.prepare(`SELECT count(*) FILTER (WHERE status='已通过') AS passed,
      avg((julianday(updated_at)-julianday(created_at))*86400) FILTER (WHERE status='已通过') AS mean_delivery_seconds FROM tasks`).get()
    const spending=l.db.prepare(`SELECT sum(actual_cost_usd) AS actual_cost_usd,
      count(*) FILTER (WHERE actual_cost_usd IS NULL) AS unknown_runs FROM task_runs WHERE provider='codex-pool'`).get()
    const recommendation=this.recommend('dsh')
    const route=recommendation.candidates[0]
    const {unauthorized_charges,unverified_runs}=this.auditManagedRuns()
    const reconciling_runs=l.db.prepare("SELECT count(*) AS n FROM task_runs WHERE state='reconciling'").get().n
    const quarantined_today=listTodayQuarantined(l.db)
    const node_agent_usage=this.nodes.usageMatrix()
    const nodes=this.nodes.list()
    const val={...board,runs,metrics,spending,recommendation:route?{provider:route.provider,model:route.model}:null,
      route_status:recommendation.code,unauthorized_charges,unverified_runs,reconciling_runs,route_decisions:recommendation.traces,
      quarantined_today,pool_concurrency:policy.poolConcurrency,node_agent_usage,nodes}
    if(dbStamp) {
      let finalBase=null
      try {
        finalBase=typeof l.dbStamp==='function'
          ? l.dbStamp()
          : `${l.db.prepare('SELECT total_changes() AS c').get()?.c ?? 0}:${l.db.prepare('PRAGMA data_version').get()?.data_version ?? 0}`
      } catch {}
      const finalStamp=finalBase!==null
        ? `${finalBase}:${JSON.stringify(policy.poolConcurrency || {})}:${Object.keys(this.source?.probes || {}).length}`
        : dbStamp
      this.dashboardCache={stamp:finalStamp,liveRef:this.source?.live,at:Date.now(),value:val}
    }
    return val
  }
  async stopTask(id,{mode='pause',note='',actor='admin'}={}) {
    if(!['pause','cancel'].includes(mode)) fail('控制动作无效')
    const l=this.ledger
    const rootTask=l.task(id)
    if(mode==='pause' && !['执行中','已分派'].includes(rootTask.status)) {
      fail('当前状态为'+rootTask.status+'，仅执行中或排队中的任务可暂停',409)
    }
    if(mode==='cancel' && ['已通过','已打回'].includes(rootTask.status)) {
      fail('当前状态为'+rootTask.status+'，无需终止',409)
    }
    const cleanNote=typeof note==='string' && note.trim() ? redact(note.trim().slice(0,500),this.cfg) : ''
    const detail=cleanNote || (mode==='cancel' ? '用户手动终止任务' : '用户手动暂停执行，可随时点击继续执行恢复')
    const subSet=new Set(
      l.db.prepare("SELECT id FROM tasks WHERE parent_id=? AND status IN ('执行中','已分派','待拆解')").all(id).map(r=>r.id)
    )
    for(const rec of (this.collaboration?.records?.(id) || [])) {
      try {
        if(['执行中','已分派'].includes(l.task(rec.job_id).status)) subSet.add(rec.job_id)
      } catch {}
    }

    const settleForced=(tid,expectedRunId=null)=>{
      const tCur=l.task(tid)
      if(tCur.worktree_path && tCur.repository) {
        this.consolidateTaskWorktreeSafe(tCur,mode==='cancel' ? 'forced-cancel' : 'forced-pause')
      }
      const rId=expectedRunId || tCur.run_id
      const r=rId ? this.run(rId) : null
      return (async()=>{
        if(r?.gateway_key_id && !r.revoked_at) await this.revoke(r)
        l.tx(()=>{
          l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(tid)
          if(r) l.db.prepare("UPDATE task_runs SET state='settled',outcome='failed',updated_at=? WHERE id=?").run(now(),r.id)
          const latest=l.task(tid)
          if(expectedRunId && latest.run_id!==expectedRunId) return
          const nextStatus=mode==='cancel' ? '已打回' : '已分派'
          l.db.prepare("UPDATE tasks SET status=?,run_id=NULL,review_note=CASE WHEN ?<>'' THEN ? ELSE review_note END WHERE id=?")
            .run(nextStatus,mode==='cancel'?detail:'',detail,tid)
          l.event(tid,actor,mode==='cancel'?'已终止':'已暂停',detail)
          if(mode==='pause') l.event(tid,'hub','已分派','已暂停执行，可随时恢复派单')
        })
      })()
    }

    const stopSingle=async tid=>{
      const t=l.task(tid)
      const wasPaused=previouslyPaused.has(tid)
      if(t.status==='执行中' && t.run_id && this.jobs.has(tid)) {
        const job=this.jobs.get(tid)
        this.stopIntents.set(t.run_id,{mode,detail,actor})
        job.ctl.abort(new Error(detail))
        await Promise.race([job.done,new Promise(r=>setTimeout(r,3500))])
        const after=l.task(tid)
        if(after.run_id===t.run_id) {
          this.stopIntents.delete(t.run_id)
          await settleForced(tid,t.run_id)
        }
        return
      }
      if(t.status==='执行中' && t.run_id) {
        if((t.execution_node || 'mac')==='win') {
          this.remoteJobs.delete(tid)
          await this.nodes.stopTaskOnWorker('win',tid,{mode,detail,run_id:t.run_id}).catch(()=>{})
        }
        await settleForced(tid,t.run_id)
        return
      }
      if(t.status==='执行中' && !t.run_id) {
        l.tx(()=>{
          if(mode==='cancel') {
            l.db.prepare("UPDATE tasks SET status='已打回',run_id=NULL,review_note=? WHERE id=?").run(detail,tid)
            l.event(tid,actor,'已终止',detail)
          } else if(!wasPaused) {
            l.event(tid,actor,'已暂停',detail)
          }
        })
        return
      }
      if(['已分派','待拆解'].includes(t.status)) {
        l.tx(()=>{
          if(mode==='cancel') {
            l.db.prepare("UPDATE tasks SET status='已打回',run_id=NULL,review_note=? WHERE id=?").run(detail,tid)
            l.event(tid,actor,'已终止',detail)
          } else if(!wasPaused) {
            l.event(tid,actor,'已暂停',detail)
            if(t.assignee) l.event(tid,'hub','已分派','已暂停排队，可随时继续执行')
          }
        })
      }
    }

    const ids=[id,...subSet]
    const previouslyPaused=new Set(ids.filter(tid=>this.isManuallyPaused(tid)))
    l.tx(()=>{
      const update=l.db.prepare('UPDATE tasks SET paused_at=?,updated_at=?,status_version=status_version+1 WHERE id=?')
      const remove=l.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?')
      const timestamp=now()
      for(const tid of ids) {
        update.run(mode==='pause'?timestamp:null,timestamp,tid)
        if(mode==='cancel') remove.run(tid)
      }
    })
    await Promise.all(ids.map(stopSingle))
    if(rootTask.parent_id) {
      l.tx(()=>l.syncParentStatus(rootTask.parent_id,{reason:mode==='cancel'?'子任务已终止，父任务恢复跟进子任务':'子任务已暂停，父任务恢复跟进子任务'}))
    }
    void Promise.resolve(this.drainQueue()).catch(()=>{})
    return this.view(l.task(id))
  }
  async stop({timeoutMs=5000}={}) {
    const jobs=[...this.jobs.values()]
    for(const job of jobs) job.ctl.abort()
    const settleAll=async()=>{
      await Promise.allSettled(jobs.map(j=>j.done))
      try {await this.reconciling} catch {}
    }
    if(Number.isFinite(timeoutMs) && timeoutMs>0) {
      let timerId=null
      await Promise.race([
        settleAll(),
        new Promise(r=>{timerId=setTimeout(r,timeoutMs); timerId.unref?.()})
      ])
      if(timerId) clearTimeout(timerId)
    } else {
      await settleAll()
    }
    try {this.nodes?.flushHeartbeats?.()} catch {}
  }
}
