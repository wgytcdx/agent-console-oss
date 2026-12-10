import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {fail} from './config.mjs'
import {detectUninspectedSourceReport,hasLifecycleDoc,LIFECYCLE_DOC_FILENAME,redact} from './dispatch.mjs'
import {field} from './ledger.mjs'
import {collaborationEvidence} from './output.mjs'
import {reviewWorktree,worktreeArtifacts} from './worktree.mjs'

const ready=t=>['待验收','已通过'].includes(t.status)
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const defaultSides=['plan-dsh','plan-codex']
const jobs={
  'plan-dsh':['DSH 独立方案','dsh'],
  'plan-codex':['Codex 独立方案','codex-plan'],
  'plan-gemini':['Gemini 独立方案','gemini-plan'],
  'plan-claude':['Claude 独立方案','claude-plan'],
  merge:['双盲方案汇总','dsh'],
  review:['Codex 只读审查','codex-review'],
  arbiter:['第三方 AI 裁判','dsh']
}
const allowedPlanSides=new Set(['plan-dsh','plan-codex','plan-gemini','plan-claude'])
const arbiterAssignees=new Set(['dsh','claude-plan','gemini-plan','codex-plan'])

function parseSides(raw) {
  if(typeof raw!=='string' || !raw) return [...defaultSides]
  const parts=raw.split(',').filter(s=>allowedPlanSides.has(s))
  return parts.length===2 && parts[0]!==parts[1] ? parts : [...defaultSides]
}

function validateSides(input,fallback) {
  if(input===undefined) return fallback
  if(!Array.isArray(input) || input.length!==2 || input[0]===input[1] || input.some(s=>!allowedPlanSides.has(s))) {
    fail('双盲角色组合需选择两个不同的方案执行者')
  }
  return [...input]
}

export class Collaboration {
  constructor(ledger,dispatcher,cfg) {
    this.ledger=ledger
    this.dispatcher=dispatcher
    this.cfg=cfg
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS task_collaboration (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id), blind INTEGER NOT NULL, review INTEGER NOT NULL,
      resolution_digest TEXT, resolution_note TEXT, blind_sides TEXT NOT NULL DEFAULT 'plan-dsh,plan-codex'
    );
    CREATE TABLE IF NOT EXISTS collaboration_jobs (
      task_id TEXT NOT NULL REFERENCES task_collaboration(task_id), kind TEXT NOT NULL, round INTEGER NOT NULL,
      job_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), packet_digest TEXT, inspect_repo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(task_id,kind,round)
    )`)
    const collabCols=ledger.db.prepare('PRAGMA table_info(task_collaboration)').all().map(c=>c.name)
    if(!collabCols.includes('blind_sides')) {
      ledger.db.exec("ALTER TABLE task_collaboration ADD COLUMN blind_sides TEXT NOT NULL DEFAULT 'plan-dsh,plan-codex'")
    }
    const jobCols=ledger.db.prepare('PRAGMA table_info(collaboration_jobs)').all().map(c=>c.name)
    if(!jobCols.includes('inspect_repo')) {
      ledger.db.exec('ALTER TABLE collaboration_jobs ADD COLUMN inspect_repo INTEGER NOT NULL DEFAULT 0')
    }
    if(!jobCols.includes('arbiter_auto')) {
      ledger.db.exec('ALTER TABLE collaboration_jobs ADD COLUMN arbiter_auto INTEGER NOT NULL DEFAULT 0')
    }
    this.jobReplyCache=new Map()
  }
  option(id,batchCtx=null) {
    if(batchCtx?.collabOptionsByTask) return batchCtx.collabOptionsByTask.get(id)
    return this.ledger.db.prepare('SELECT * FROM task_collaboration WHERE task_id=?').get(id)
  }
  sides(option) {return parseSides(option?.blind_sides)}
  records(id,batchCtx=null) {
    if(batchCtx?.collabRecordsByTask) return batchCtx.collabRecordsByTask.get(id) || []
    return this.ledger.db.prepare('SELECT * FROM collaboration_jobs WHERE task_id=? ORDER BY round,rowid').all(id)
  }
  link(id,batchCtx=null) {
    if(batchCtx?.collabLinksByJob) return batchCtx.collabLinksByJob.get(id)
    return this.ledger.db.prepare('SELECT * FROM collaboration_jobs WHERE job_id=?').get(id)
  }
  allowsJob(task) {
    const link=this.link(task.id)
    if(!link) return false
    if(link.kind==='arbiter') return arbiterAssignees.has(task.assignee)
    return jobs[link.kind]?.[1]===task.assignee
  }
  pickArbiterAssignee(parentTask) {
    const d=this.dispatcher
    if((parentTask.lead==='whale' || parentTask.lead==='dsh') && d?.recommend?.('dsh')?.candidates?.[0]) return 'dsh'
    const agyOk=Boolean(d?.agyHealth?.() && (this.cfg?.phase2?.agyEnabled===true || d?.hasCustomAgy))
    if(agyOk && parentTask.assignee!=='claude' && d?.agyRoute?.('claude')) return 'claude-plan'
    if(agyOk && parentTask.assignee!=='gemini' && d?.agyRoute?.('gemini')) return 'gemini-plan'
    if(d?.recommend?.('dsh')?.candidates?.[0]) return 'dsh'
    if(d?.codexRoute?.()) return 'codex-plan'
    return 'dsh'
  }
  reviewWorktreeTarget(jobId) {
    const link=this.link(jobId)
    if(!link || link.kind!=='review' || !link.inspect_repo) return null
    const parent=this.ledger.task(link.task_id)
    return parent.worktree_path && fs.existsSync(parent.worktree_path) ? parent.worktree_path : null
  }
  evidence(task,name,opts={}) {return collaborationEvidence(this.dispatcher.root,task.id,name,this.cfg,opts)}
  packet(task) {
    const binExt=/\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|tiff?|heic|heif|mp4|webm|mov|pdf|docx?|xlsx?|pptx?|apk|zip|tgz|tar\.gz|7z|rar)$/i
    const rawNames=new Set(task.artifacts.filter(name=>name!=='TASK.md' && !name.startsWith('repository/') && !name.startsWith('inputs/') && !name.startsWith('.thumbs/')))
    const binaryNames=[...rawNames].filter(n=>binExt.test(n)).sort()
    const names=new Set([...rawNames].filter(n=>!binExt.test(n)))
    let head='', patch='', changedFiles=[]
    if(task.worktree_path) {
      const git=reviewWorktree(task,path.join(this.dispatcher.root,'workspaces',task.id))
      head=git.head
      patch=git.patch
      changedFiles=worktreeArtifacts(task.worktree_path)
      for(const name of git.untracked) {
        if(binExt.test(name)) binaryNames.push('repository/'+name)
        else names.add('repository/'+name)
      }
    }
    const reviewed=[]
    for(const name of [...names].sort()) {
      try {reviewed.push({name,...this.evidence(task,name)})}
      catch {binaryNames.push(name)}
    }
    if(!patch && !reviewed.length && !binaryNames.length) fail('当前任务没有可审查的交付内容',409,'collaboration_evidence')
    const original=task.spec?.original_title || task.title
    const hash=digest([original,task.description,task.acceptance_criteria,head,patch,reviewed.map(({name,hash})=>[name,hash]),binaryNames])
    const title=redact(original,this.cfg), description=redact(task.description,this.cfg), criteria=redact(task.acceptance_criteria,this.cfg)
    const binNote=binaryNames.length ? `生成媒体/二进制产物（共 ${binaryNames.length} 项）：\n`+binaryNames.map(b=>'- '+redact(b,this.cfg)).join('\n') : ''
    const fullText=[`任务：${title}`,description && `任务说明：${description}`,criteria && `验收标准：${criteria}`,binNote,patch && `Git 变更\n${redact(patch,this.cfg)}`,
      ...reviewed.map(entry=>`${redact(entry.name,this.cfg)}\n${entry.text}`)].filter(Boolean).join('\n\n')
    if(fullText.length<=21000) return {text:fullText,hash,inspectRepo:false}
    if(!task.worktree_path) fail('审查输入超出 21000 字，请拆分任务后审查',409,'collaboration_evidence')
    const manifest=changedFiles.length ? `变更文件清单（共 ${changedFiles.length} 项）：\n`+changedFiles.map(f=>'- '+redact(f,this.cfg)).join('\n') : ''
    const patchPreview=patch ? `Git 变更摘要预览（已截断，完整内容请在当前只读 Git 工作区检视）：\n${redact(patch,this.cfg).slice(0,11000)}` : ''
    const extraPreview=reviewed.filter(entry=>!entry.name.startsWith('repository/'))
      .map(entry=>`${redact(entry.name,this.cfg)}\n${entry.text.slice(0,2000)}`).join('\n\n').slice(0,4000)
    const compactText=[`任务：${title}`,description && `任务说明：${description.slice(0,2000)}`,`验收标准：${criteria}`,
      manifest,patchPreview,extraPreview].filter(Boolean).join('\n\n')
    return {text:compactText,hash,inspectRepo:true}
  }
  replyDetail(row,batchCtx=null) {
    if(!row) return {text:null,ready:false,reason:'尚未生成独立方案任务'}
    const label=jobs[row.kind]?.[0] || row.kind
    let job=batchCtx?.tasksById?.get(row.job_id) || null
    if(!job) {
      try {job=this.ledger.task(row.job_id)} catch {
        return {text:null,ready:false,reason:`${label} 子任务记录不存在`}
      }
    }
    if(!ready(job)) {
      return {text:null,ready:false,reason:`${label} 当前状态为「${job.status}」`}
    }
    if(!job.artifacts.includes('REPLY.md')) {
      return {text:null,ready:true,reason:`${label} (#${job.id.slice(0,8)}) 未登记 REPLY.md 产物`}
    }
    let cacheKey=null
    if(!job.run_id && this.dispatcher?.root) {
      try {
        const st=fs.statSync(path.join(this.dispatcher.root,'workspaces',job.id,'REPLY.md'))
        cacheKey=`${job.id}:${job.status_version}:${st.mtimeMs}:${st.size}:${row.kind || ''}:${job.repository || ''}`
        const hit=this.jobReplyCache.get(cacheKey)
        if(hit) return hit
      } catch {}
    }
    const store=val=>{
      if(cacheKey) {
        if(this.jobReplyCache.size>=512 && !this.jobReplyCache.has(cacheKey)) {
          this.jobReplyCache.delete(this.jobReplyCache.keys().next().value)
        }
        this.jobReplyCache.set(cacheKey,val)
      }
      return val
    }
    try {
      const ev=this.evidence(job,'REPLY.md',{maxBytes:512*1024,allowTruncate:true})
      const trimmed=ev.text.trim()
      if(!trimmed) return store({text:null,ready:true,reason:`${label} (#${job.id.slice(0,8)}) 的 REPLY.md 内容为空`})
      if(row.kind?.startsWith('plan-') && job.repository) {
        const unverified=detectUninspectedSourceReport(trimmed)
        if(unverified) {
          return store({
            text:null,
            ready:true,
            sourceUnverified:true,
            reason:`${label} (#${job.id.slice(0,8)}) 未能读取仓库源码（${unverified}），不能当成走查完成，请打回重跑后再汇总`
          })
        }
      }
      return store({text:trimmed,ready:true,reason:null})
    } catch(e) {
      return {text:null,ready:true,reason:`${label} (#${job.id.slice(0,8)}) 读取 REPLY.md 失败：${e?.message || '未知错误'}`}
    }
  }
  reply(row,batchCtx=null) {
    return this.replyDetail(row,batchCtx).text
  }
  verdict(row,batchCtx=null) {
    const text=this.reply(row,batchCtx)
    if(!text) return null
    try {
      const parsed=JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g,''))
      if(!Array.isArray(parsed.blockers) || !Array.isArray(parsed.suggestions) ||
        [...parsed.blockers,...parsed.suggestions].some(item=>typeof item!=='string' || !item.trim())) return null
      return {blockers:parsed.blockers,suggestions:parsed.suggestions}
    } catch {return null}
  }
  arbiterVerdict(row,batchCtx=null) {
    const text=this.reply(row,batchCtx)
    if(!text) return null
    const cleaned=text.replace(/^```(?:json)?\s*|\s*```$/g,'').trim()
    let parsed=null
    try {parsed=JSON.parse(cleaned)} catch {
      const m=cleaned.match(/\{[\s\S]*\}/)
      if(m) {try {parsed=JSON.parse(m[0])} catch {}}
    }
    if(!parsed || !['approve','reject'].includes(parsed.decision)) return null
    return {
      decision:parsed.decision,
      confidence:parsed.confidence==='medium'?'medium':'high',
      headline:typeof parsed.headline==='string' && parsed.headline.trim() ? parsed.headline.trim().slice(0,100)
        : (parsed.decision==='approve'?'风险可控，建议放行通过':'存在实质缺陷，建议打回返修'),
      reason:typeof parsed.reason==='string' ? parsed.reason.trim().slice(0,500) : '',
      action_note:typeof parsed.action_note==='string' ? parsed.action_note.trim().slice(0,500) : ''
    }
  }
  computeGuide(task,option,jobsList,state) {
    if(!task || (!option?.blind && !option?.review)) return null
    if(task.status==='已通过') {
      return {phase_label:'已完成归档',needs_human:false,tone:'ok',action_key:null,hint:'全部协作与验收流程已完成。'}
    }
    const running=jobsList.find(j=>j.status==='执行中')
    if(running || task.status==='执行中') {
      const who=running ? running.label : `主方案 (${task.assignee})`
      return {phase_label:`${who} 运行中`,needs_human:false,tone:'ac',action_key:null,hint:`⏳ 正在自动运行「${who}」，无需人工操作，完成后会自动推进提示。`}
    }
    if(option?.blind && ['待拆解','已分派'].includes(task.status)) {
      const [sA,sB]=this.sides(option)
      const plans=[jobsList.find(j=>j.kind===sA),jobsList.find(j=>j.kind===sB)].filter(Boolean)
      if(plans.length<2) {
        return {phase_label:'待启动双盲方案',needs_human:true,tone:'info',action_key:'plan',hint:'👉 点击「启动双盲方案」，系统将并行生成两份独立技术方案。'}
      }
      const unverifiedPlan=plans.find(p=>p.source_unverified)
      if(unverifiedPlan) {
        const siblingUnstarted=plans.find(p=>p.id!==unverifiedPlan.id && p.status==='已分派')
        const extra=siblingUnstarted ? `；另一路「${siblingUnstarted.label}」亦尚未启动，可在对应节点直接点「▶ 恢复启动」` : ''
        return {
          phase_label:'方案未查源码 · 待打回重跑',
          needs_human:true,
          tone:'err',
          action_key:'rework_plan',
          target_job_id:unverifiedPlan.id,
          target_label:unverifiedPlan.label,
          hint:`⚠ 「${unverifiedPlan.label}」虽已提交但未查到仓库源码（${unverifiedPlan.source_unverified}），不能视作走查完成；请打回并重跑该分支${extra}。`
        }
      }
      const interruptedPlan=plans.find(p=>p.interrupted || p.status==='已打回')
      if(interruptedPlan) {
        return {
          phase_label:'双盲方案异常待重试',
          needs_human:true,
          tone:'err',
          action_key:'retry_plan',
          target_job_id:interruptedPlan.id,
          target_label:interruptedPlan.label,
          hint:`⚠ 「${interruptedPlan.label}」执行中断，点击恢复按钮或节点上的「↻ 重试」即可单路恢复。`
        }
      }
      const unstartedPlan=plans.find(p=>p.status==='已分派')
      if(unstartedPlan) {
        return {
          phase_label:unstartedPlan.gate_blocked ? '双盲方案门禁受阻 · 待单路重试' : '双盲分支未启动 · 待单路恢复',
          needs_human:true,
          tone:'warn',
          action_key:'retry_plan',
          target_job_id:unstartedPlan.id,
          target_label:unstartedPlan.label,
          hint:unstartedPlan.gate_blocked
            ? `⚠ 「${unstartedPlan.label}」未启动（${unstartedPlan.gate_blocked}）。排除原因后仅重试该方案子任务即可，无需重建父任务或重跑另一路方案。`
            : `👉 「${unstartedPlan.label}」尚未启动（处于已分派状态），点击「▶ 恢复启动」即可仅启动该分支，不重跑另一路方案。`
        }
      }
      const mergeJob=jobsList.find(j=>j.kind==='merge')
      if(mergeJob && (mergeJob.interrupted || mergeJob.status==='已打回' || mergeJob.status==='已分派')) {
        const isUnstarted=mergeJob.status==='已分派' && !mergeJob.interrupted
        return {
          phase_label:isUnstarted ? '方案汇总未启动 · 待恢复' : '方案汇总异常待重试',
          needs_human:true,
          tone:isUnstarted ? 'warn' : 'err',
          action_key:'retry_merge',
          target_job_id:mergeJob.id,
          target_label:mergeJob.label,
          hint:isUnstarted
            ? `👉 双盲方案汇总尚未启动${mergeJob.gate_blocked ? '（'+mergeJob.gate_blocked+'）' : ''}，点击「▶ 恢复启动」即可继续汇总。`
            : '⚠ 双盲方案汇总执行中断，点击汇总节点上的「↻ 重试」即可恢复。'
        }
      }
      const bothReady=plans.every(p=>['待验收','已通过'].includes(p.status))
      if(bothReady && !mergeJob) {
        return {phase_label:'两路方案已就绪 · 待汇总',needs_human:true,tone:'warn',action_key:'merge',hint:'👉 两份独立方案均已产出（无需逐个点通过），直接点击「⚡ 汇总两路方案」即可融合分歧。'}
      }
      if(mergeJob && ['待验收','已通过'].includes(mergeJob.status)) {
        return {phase_label:task.interrupted?'主方案中断待重试':'汇总已就绪 · 待执行主方案',needs_human:true,tone:task.interrupted?'err':'info',
          action_key:'dispatch_main',hint:'👉 双盲汇总已完成，点击主方案节点上的「▶ 执行主方案」开始正式交付。'}
      }
    }
    if(task.status==='待验收') {
      if(option?.review) {
        let resolvedCurrent=false
        if(option.resolution_digest) {
          try {resolvedCurrent=option.resolution_digest===this.packet(task).hash} catch {}
        }
        if(resolvedCurrent) {
          return {phase_label:'分歧已裁决 · 待最终通过',needs_human:true,tone:'ok',action_key:'approve',hint:'✓ 审查分歧已完成裁决，点击下方「验收通过」即可归档。'}
        }
        const revs=jobsList.filter(j=>j.kind==='review')
        const lastRev=revs.at(-1)
        if(!lastRev) {
          return {phase_label:'主方案已产出 · 待发起审查',needs_human:true,tone:'warn',action_key:'review',hint:'👉 主方案已交付，可在下方选择预设检查项一键发起「只读审查」。'}
        }
        if(lastRev.interrupted || lastRev.status==='已打回' || lastRev.status==='已分派') {
          const revUnstarted=lastRev.status==='已分派' && !lastRev.interrupted
          return {
            phase_label:revUnstarted ? '只读审查未启动 · 待恢复' : '只读审查中断 · 待重试',
            needs_human:true,
            tone:revUnstarted ? 'warn' : 'err',
            action_key:'retry_review',
            target_job_id:lastRev.id,
            target_label:lastRev.label,
            hint:revUnstarted
              ? `👉 「${lastRev.label}」尚未启动${lastRev.gate_blocked ? '（'+lastRev.gate_blocked+'）' : ''}，点击「▶ 恢复启动」继续审查。`
              : `⚠ 「${lastRev.label}」执行中断，点击「↻ 重试」恢复审查。`
          }
        }
        const blockerCnt=lastRev.verdict?.blockers?.length ?? 0
        if(blockerCnt===0 && ['待验收','已通过'].includes(lastRev.status)) {
          return {phase_label:'只读审查零阻断 · 可直接通过',needs_human:true,tone:'ok',action_key:'approve',hint:'✓ 只读审查未发现阻断项，可直接点击「验收通过」完成交付。'}
        }
        const arb=jobsList.filter(j=>j.kind==='arbiter').at(-1)
        if(arb && (arb.interrupted || arb.status==='已打回' || arb.status==='已分派')) {
          const arbUnstarted=arb.status==='已分派' && !arb.interrupted
          return {
            phase_label:arbUnstarted ? '第三方裁判未启动 · 待恢复' : '第三方裁判中断 · 待重试',
            needs_human:true,
            tone:arbUnstarted ? 'warn' : 'err',
            action_key:'retry_arbiter',
            target_job_id:arb.id,
            target_label:arb.label,
            hint:arbUnstarted
              ? `👉 「${arb.label}」尚未启动${arb.gate_blocked ? '（'+arb.gate_blocked+'）' : ''}，点击「▶ 恢复启动」继续判定。`
              : `⚠ 「${arb.label}」执行中断，点击「↻ 重试」恢复判定。`
          }
        }
        if(arb?.arbiter_verdict) {
          const av=arb.arbiter_verdict
          return {
            phase_label:`第三方裁判建议：${av.decision==='approve'?'放行通过':'打回返修'}`,
            needs_human:true,
            tone:av.decision==='approve'?'ok':'warn',
            action_key:'apply_arbiter',
            hint:`🤖 第三方评估结论：${av.headline} —— 点击「一键采纳裁判结论」即可完成处理。`
          }
        }
        return {
          phase_label:state==='阻塞待裁决'?'两轮审查有分歧 · 待裁决':`第 ${lastRev.round} 轮审查提出 ${blockerCnt} 项关注`,
          needs_human:true,
          tone:'warn',
          action_key:'arbiter_or_resolve',
          hint:`⚖ 审查提出 ${blockerCnt} 项阻断关注：推荐点击「🤖 第三方 AI 协助判定」自动评估结案，或下拉选择预设裁决一键放行 / 打回返修（无需强跑第 2 轮）。`
        }
      }
      return {phase_label:'产物已就绪 · 待验收',needs_human:true,tone:'warn',action_key:'approve',hint:'👉 交付物已生成，核对无误后点击「验收通过」即可。'}
    }
    return {phase_label:task.status,needs_human:false,tone:'info',action_key:null,hint:'按需选择下一步操作。'}
  }
  status(id,batchCtx=null) {
    const option=this.option(id,batchCtx)
    if(!option?.blind && !option?.review) return null
    const records=this.records(id,batchCtx), latest=records.filter(r=>r.kind==='review').at(-1)
    const latestJob=latest ? (batchCtx?.tasksById?.get(latest.job_id) || this.ledger.task(latest.job_id)) : null
    if(latest?.round===2 && latestJob && ready(latestJob) && !option.resolution_digest &&
      (this.verdict(latest,batchCtx)?.blockers.length ?? 1)>0) return '阻塞待裁决'
    return '已开启选配'
  }
  view(id,batchCtx=null) {
    const option=this.option(id,batchCtx)
    const records=this.records(id,batchCtx)
    const state=this.status(id,batchCtx)
    const jobsList=records.map(row=>{
      const job=batchCtx?.tasksById?.get(row.job_id) || this.ledger.task(row.job_id)
      const jobRun=job.run_id && batchCtx?.runsById ? batchCtx.runsById.get(job.run_id) : undefined
      const preRuns=batchCtx?.runsByTask ? (batchCtx.runsByTask.get(job.id) || []) : null
      const metrics=this.dispatcher.computeMetrics ? this.dispatcher.computeMetrics(job,jobRun,preRuns) : null
      const interrupted=this.dispatcher.interruption ? this.dispatcher.interruption(job,batchCtx) : null
      let gateBlocked=null
      if(job.status==='已分派' && !interrupted) {
        const lastRej=this.ledger.db.prepare(
          "SELECT event,detail FROM task_events WHERE task_id=? AND event IN ('拒绝派单','自动流水线异常') ORDER BY id DESC LIMIT 2"
        ).all(job.id)
        const picked=lastRej.find(e=>e.event==='拒绝派单') || lastRej[0] || null
        if(picked?.detail) gateBlocked=picked.detail
      }
      let sourceUnverified=null
      if(row.kind?.startsWith('plan-') && ready(job) && job.repository) {
        const det=this.replyDetail(row,batchCtx)
        if(det.sourceUnverified) sourceUnverified=det.reason
      }
      return {
        id:job.id,
        kind:row.kind,
        label:jobs[row.kind]?.[0] || row.kind,
        assignee:job.assignee,
        round:row.round,
        status:job.status,
        updated_at:job.updated_at,
        ...(job.status==='已分派' && !interrupted && {unstarted:true}),
        ...(interrupted && {interrupted}),
        ...(gateBlocked && {gate_blocked:gateBlocked}),
        ...(sourceUnverified && {source_unverified:sourceUnverified}),
        duration_seconds:metrics?.duration_seconds ?? null,
        tokens_known:metrics?.tokens_known ?? null,
        ...(row.kind==='review' && ready(job) && {verdict:this.verdict(row,batchCtx)}),
        ...(row.kind==='arbiter' && ready(job) && {arbiter_verdict:this.arbiterVerdict(row,batchCtx)})
      }
    })
    let rootTask=batchCtx?.tasksById?.get(id) || null
    if(!rootTask) {
      try {rootTask=this.ledger.task(id)} catch {}
    }
    const isManaged=Boolean(this.link(id,batchCtx))
    const next_guide=!isManaged ? this.computeGuide(rootTask,option,jobsList,state) : null
    return {
      blind:!!option?.blind,
      review:!!option?.review,
      sides:this.sides(option),
      managed_job:isManaged,
      state,
      resolution:option?.resolution_note ?? null,
      ...(next_guide && {next_guide}),
      jobs:jobsList
    }
  }
  beforeDispatch(id) {
    if(!this.option(id)?.blind) return
    if(!this.planSummary(id)) fail('请先完成双盲方案和汇总',409,'collaboration_plan_pending')
  }
  planSummary(id) {
    const merged=this.records(id).find(r=>r.kind==='merge')
    return merged ? this.reply(merged) : null
  }
  beforeApprove(id) {
    const option=this.option(id)
    if(!option?.review) return
    const packet=this.packet(this.ledger.task(id))
    if(option.resolution_digest===packet.hash) return
    const last=this.records(id).filter(r=>r.kind==='review').at(-1)
    const verdict=last && this.verdict(last)
    if(last?.packet_digest!==packet.hash || !verdict || verdict.blockers.length) {
      fail(last?.round===2 && ready(this.ledger.task(last.job_id))?'审查阻塞待裁决或交付已变化':'请先完成当前交付的审查',
        409,last?.round===2 && ready(this.ledger.task(last.job_id))?'collaboration_decision_required':'collaboration_review_pending')
    }
  }
  configure(id,data) {
    const l=this.ledger
    l.tx(()=>{
      const task=l.expect(id,'待拆解','已分派','待验收'), old=this.option(id), records=this.records(id)
      if(typeof data.blind!=='boolean' || typeof data.review!=='boolean' || this.link(id)) fail('协作选项无效')
      const oldSides=this.sides(old)
      const nextSides=validateSides(data.sides,oldSides)
      const sidesChanged=nextSides.join(',')!==oldSides.join(',')
      if(((!!old?.blind!==data.blind || sidesChanged) && (task.status==='待验收' || records.some(r=>r.kind!=='review'))) ||
        (!!old?.review!==data.review && records.some(r=>r.kind==='review'))) {
        fail('已启动的协作选项不可更改',409)
      }
      if(!!old?.blind===data.blind && !!old?.review===data.review && !sidesChanged) return
      const encodedSides=nextSides.join(',')
      l.db.prepare(`INSERT INTO task_collaboration(task_id,blind,review,blind_sides) VALUES(?,?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET blind=excluded.blind,review=excluded.review,blind_sides=excluded.blind_sides`)
        .run(id,+data.blind,+data.review,encodedSides)
      l.event(id,'admin','协作选项',`双盲 ${data.blind?'开启（'+encodedSides+'）':'关闭'}，审查 ${data.review?'开启':'关闭'}`)
    })
    return this.view(id)
  }
  createJob(task,kind,round,description,hash=null,inspectRepo=false,{assigneeOverride=null,arbiterAuto=false}={}) {
    const l=this.ledger, [label,defaultAssignee]=jobs[kind]
    const assignee=assigneeOverride || defaultAssignee
    if(description.length>28000) fail('协作输入过大，请拆分任务',409,'collaboration_evidence')
    const title=`${label} · ${redact(task.title,this.cfg).slice(0,120)}`
    const repo=kind.startsWith('plan-') && task.repository ? task.repository : null
    const child=l.create({title,description,lead:'whale',assignee,repository:repo,acceptance_criteria:'提供独立、可复核的最终回复'},'hub')
    l.db.prepare('INSERT INTO collaboration_jobs(task_id,kind,round,job_id,packet_digest,inspect_repo,arbiter_auto) VALUES(?,?,?,?,?,?,?)')
      .run(task.id,kind,round,child.id,hash,inspectRepo?1:0,arbiterAuto?1:0)
    l.event(task.id,'hub',label,round>0?`第 ${round} 轮`:'已建立独立任务')
    return child.id
  }
  launch(id,kind,checks,{autoApply=false}={}) {
    const l=this.ledger, ids=l.tx(()=>{
      const task=l.expect(id,...(['review','arbiter'].includes(kind)?['待验收']:['待拆解','已分派']))
      const option=this.option(id), records=this.records(id)
      if(!(['review','arbiter'].includes(kind)?option?.review:option?.blind)) fail('请先为此任务开启协作选项',409,'collaboration_disabled')
      if(kind==='plan') {
        const sides=this.sides(option)
        const depBrief=this.dispatcher?.dependencyBrief ? this.dispatcher.dependencyBrief(task,10000) : ''
        const brief=redact([task.title,task.description,task.acceptance_criteria].filter(Boolean).join('\n\n'),this.cfg)
        const lifecycleHint=hasLifecycleDoc(task.repository,{executionNode:task.execution_node || 'mac'})
          ? `开发前请先查看仓库根目录 \`${LIFECYCLE_DOC_FILENAME}\`；若方案涉及调整其中包含的流程链路、状态、参与方/默认模型、策略开关、门禁或编译逻辑，请在方案步骤中明确同步更新 \`${LIFECYCLE_DOC_FILENAME}\`。`
          : ''
        const planDesc=['独立提交方案、取舍与验证方式。',lifecycleHint,brief,depBrief].filter(Boolean).join('\n\n')
        return sides.map(side=>{
          const existing=records.find(r=>r.kind===side)
          if(existing) {
            const curJob=l.task(existing.job_id)
            if(curJob.status==='已分派' && curJob.artifacts.length===0 && curJob.description!==planDesc && planDesc.length<=28000) {
              l.db.prepare('UPDATE tasks SET description=?,updated_at=? WHERE id=?').run(planDesc,curJob.updated_at,curJob.id)
            }
            return existing.job_id
          }
          return this.createJob(task,side,0,planDesc)
        })
      }
      if(kind==='merge') {
        const previous=records.find(r=>r.kind==='merge')
        if(previous) return [previous.job_id]
        const [sideA,sideB]=this.sides(option)
        const a=records.find(r=>r.kind===sideA),b=records.find(r=>r.kind===sideB)
        const detA=this.replyDetail(a), detB=this.replyDetail(b)
        if(!detA.text || !detB.text) {
          if(!detA.ready || !detB.ready) {
            fail('两个独立方案均交付后才能汇总',409,'collaboration_plan_pending')
          }
          const reasons=[detA.reason,detB.reason].filter(Boolean).join('；')
          const errCode=(detA.sourceUnverified || detB.sourceUnverified) ? 'collaboration_source_unverified' : 'collaboration_evidence'
          fail(`无法汇总双盲方案：${reasons}`,409,errCode)
        }
        const cap=s=>s.length>12500
          ? s.slice(0,9500)+'\n\n…（中间细节已省略，完整正文保存在对应独立方案产物中）…\n\n'+s.slice(-2800)
          : s
        return [this.createJob(task,'merge',0,
          `比较下列独立方案，给出精炼的共识结论、分歧取舍与可执行步骤清单（直接输出结论，避免冗长推理）。\n\n方案 A（${jobs[sideA][0]}）\n${cap(detA.text)}\n\n方案 B（${jobs[sideB][0]}）\n${cap(detB.text)}`)]
      }
      if(kind==='arbiter') {
        const activeArb=records.filter(r=>r.kind==='arbiter').at(-1)
        if(activeArb && !ready(l.task(activeArb.job_id))) return [activeArb.job_id]
        const lastRev=records.filter(r=>r.kind==='review').at(-1)
        if(!lastRev || !ready(l.task(lastRev.job_id))) fail('请先完成至少一轮只读审查后再调用第三方裁判',409)
        const revVerdict=this.verdict(lastRev) || {blockers:[],suggestions:[]}
        const packet=this.packet(task)
        const arbRound=(records.filter(r=>r.kind==='arbiter').at(-1)?.round || 0)+1
        const arbAssignee=this.pickArbiterAssignee(task)
        const arbPrompt=[
          '你现在担任独立的「第三方 AI 交付裁判」，协助用户在小屏/快节奏场景下对审查分歧做出客观裁定。',
          '请严格只输出一个合法 JSON 对象（不要加多余解释），字段如下：',
          '{"decision":"approve 或 reject","confidence":"high 或 medium","headline":"30字内一句话结论","reason":"120字内核心判定依据：区分真缺陷与过度吹毛求疵/环境限制/只读报告任务边界","action_note":"若 approve 写风险豁免或后续跟进备注；若 reject 写给执行者的明确返修指令"}',
          `主任务执行者：${task.assignee}`,
          `审查提出阻断项（共 ${revVerdict.blockers.length} 条）：\n`+(revVerdict.blockers.map((b,i)=>`${i+1}. ${b}`).join('\n') || '无'),
          `审查改进建议：\n`+(revVerdict.suggestions.map((s,i)=>`${i+1}. ${s}`).join('\n') || '无'),
          `主任务交付摘要：\n`+packet.text.slice(0,14000)
        ].join('\n\n')
        return [this.createJob(task,'arbiter',arbRound,arbPrompt,packet.hash,false,{assigneeOverride:arbAssignee,arbiterAuto:autoApply})]
      }
      const last=records.filter(r=>r.kind==='review').at(-1)
      if(last && !ready(l.task(last.job_id))) return [last.job_id]
      if(last?.round===2) fail('两轮审查已结束，请核对结果或人工裁决',409,'collaboration_decision_required')
      const packet=this.packet(task)
      const previous=last && this.verdict(last)
      if(last?.packet_digest===packet.hash && previous && !previous.blockers.length) {
        fail('当前交付已通过审查',409)
      }
      const verified=redact(field(checks,'checks'),this.cfg)
      const lifecycleReviewNote=hasLifecycleDoc(task.repository,{executionNode:task.execution_node || 'mac'})
        ? `（若本轮改动调整了仓库根目录 ${LIFECYCLE_DOC_FILENAME} 所涵盖的流程链路、参与方/默认模型、门禁或编译逻辑而未同步更新 ${LIFECYCLE_DOC_FILENAME}，请在 suggestions 中提醒同步更新。）`
        : ''
      const instructions='只读审查交付。仅输出 JSON，格式为 {"blockers":["阻断项"],"suggestions":["建议项"]}，无条目时使用空数组。'+lifecycleReviewNote
      const prior=previous?.blockers.length?'\n\n上一轮阻断项\n'+previous.blockers.join('\n'):''
      return [this.createJob(task,'review',(last?.round || 0)+1,
        instructions+'\n\n本轮检查记录\n'+verified+prior+'\n\n'+packet.text,packet.hash,packet.inspectRepo)]
    })
    const outcomes=ids.map(jobId=>{
      const job=l.task(jobId)
      if(job.status!=='已分派') return {id:jobId,status:job.status}
      try {return {id:jobId,status:this.dispatcher.start(jobId).status}}
      catch(e) {if(e.status!==409) throw e;this.dispatcher.pipelineFailure(jobId,'派发协作任务',e);return {id:jobId,status:job.status,code:e.code,message:e.message}}
    })
    return {...this.view(id),outcomes}
  }
  applyArbiter(id) {
    const l=this.ledger
    const task=l.expect(id,'待验收')
    const arbRow=this.records(id).filter(r=>r.kind==='arbiter').at(-1)
    if(!arbRow || !ready(l.task(arbRow.job_id))) fail('第三方裁判尚未生成结论',409)
    const av=this.arbiterVerdict(arbRow)
    if(!av) fail('第三方裁判输出格式无法解析，请改用快捷裁决',409,'invalid_arbiter_verdict')
    if(av.decision==='approve') {
      const packet=this.packet(task)
      const fullNote=redact(`【第三方裁判放行】${av.headline}${av.reason?' —— '+av.reason:''}${av.action_note?'（'+av.action_note+'）':''}`,this.cfg)
      l.tx(()=>{
        l.db.prepare('UPDATE task_collaboration SET resolution_digest=?,resolution_note=? WHERE task_id=?').run(packet.hash,fullNote,id)
        l.event(id,'hub','第三方裁决',fullNote)
      })
      this.dispatcher.review(id,'approve',fullNote,'hub')
    } else {
      const rejNote=redact(`【负责人/裁判要求返修】${av.headline}：${av.action_note || av.reason}`,this.cfg)
      l.tx(()=>l.event(id,'hub','第三方裁决',rejNote))
      this.dispatcher.review(id,'reject',rejNote,'hub',{keepWorktree:true})
      const updated=l.task(id)
      if(updated.auto_approve && updated.status==='已分派' && updated.reject_count<=2) {
        this.dispatcher.runPipelineStep(id,'裁决返修重派',()=>this.dispatcher.start(id))
      }
    }
    return this.view(id)
  }
  resolve(id,{note,checks,approve_now=false}) {
    const l=this.ledger
    const cleanNote=field(note,'note')
    const cleanChecks=typeof checks==='string' && checks.trim() ? checks.trim() : '已核对当前交付与审查记录'
    l.tx(()=>{
      const task=l.expect(id,'待验收')
      const last=this.records(id).filter(r=>r.kind==='review').at(-1)
      if(!last || !ready(l.task(last.job_id))) fail('需先完成至少一轮审查后再裁决',409)
      const packet=this.packet(task)
      if(last.packet_digest===packet.hash && this.verdict(last)?.blockers.length===0) fail('当前交付已通过审查',409)
      const reason=redact(cleanNote+'\n检查记录：'+cleanChecks,this.cfg)
      l.db.prepare('UPDATE task_collaboration SET resolution_digest=?,resolution_note=? WHERE task_id=?').run(packet.hash,reason,id)
      l.event(id,'admin','人工裁决',reason)
    })
    if(approve_now) {
      this.dispatcher.review(id,'approve',cleanNote,'admin')
    }
    return this.view(id)
  }
  getCollaborationPacket(id) {
    const task=this.ledger.task(id)
    const view=this.view(id)
    const records=this.records(id)
    const plans=records.filter(r=>r.kind?.startsWith('plan-')).map(r=>{
      const det=this.replyDetail(r)
      return {
        kind:r.kind,
        job_id:r.job_id,
        label:jobs[r.kind]?.[0] || r.kind,
        ready:det.ready,
        reply:det.text,
        reason:det.reason
      }
    })
    let reviewPacket=null
    try {
      reviewPacket=this.packet(task)
    } catch {}
    return {
      task_id:id,
      task_title:task.title,
      task_status:task.status,
      collaboration:view,
      plans,
      merge_summary:this.planSummary(id),
      review_packet:reviewPacket
    }
  }
  submitCollaborationJob(id,data={}) {
    const l=this.ledger
    const actor=typeof data.actor==='string' && data.actor.trim() ? data.actor.trim() : 'mcp'
    const directLink=this.link(id)
    let parentId=id
    let jobId=null
    let kind=null

    if(directLink) {
      parentId=directLink.task_id
      jobId=id
      kind=directLink.kind
    } else if(typeof data.job_id==='string' && data.job_id.trim()) {
      const targetLink=this.link(data.job_id.trim())
      if(!targetLink || targetLink.task_id!==parentId) {
        fail('指定的 job_id 不属于该协作主任务',400,'collab_job_mismatch')
      }
      jobId=data.job_id.trim()
      kind=targetLink.kind
    } else if(typeof data.kind==='string' && data.kind.trim()) {
      const targetKind=data.kind.trim()
      if(!jobs[targetKind]) fail(`不支持的协作节点类型：${targetKind}`,400,'invalid_collab_kind')
      let matched=this.records(parentId).filter(r=>r.kind===targetKind).at(-1)
      if(!matched && data.auto_launch!==false) {
        if(targetKind.startsWith('plan-')) this.launch(parentId,'plan')
        else if(targetKind==='merge') this.launch(parentId,'merge')
        else if(targetKind==='review') this.launch(parentId,'review',data.checks || 'MCP 智能体只读审查')
        else if(targetKind==='arbiter') this.launch(parentId,'arbiter')
        matched=this.records(parentId).filter(r=>r.kind===targetKind).at(-1)
      }
      if(matched) {
        jobId=matched.job_id
        kind=matched.kind
      }
    }

    if(!jobId || !kind) {
      fail('未找到可提交的协作子任务，请先调用 collab_launch 启动对应阶段，或传入有效的 kind / job_id',404,'collab_job_not_found')
    }

    let reply=''
    if(kind==='review') {
      if(Array.isArray(data.blockers) || Array.isArray(data.suggestions)) {
        const blockers=(Array.isArray(data.blockers) ? data.blockers : []).map(x=>String(x || '').trim()).filter(Boolean)
        const suggestions=(Array.isArray(data.suggestions) ? data.suggestions : []).map(x=>String(x || '').trim()).filter(Boolean)
        reply=JSON.stringify({blockers,suggestions},null,2)
      } else {
        reply=String(data.content ?? data.reply ?? '').trim()
        let parsed=null
        try {parsed=JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g,''))} catch {}
        if(!parsed || !Array.isArray(parsed.blockers) || !Array.isArray(parsed.suggestions)) {
          fail('只读审查结论需提供 blockers/suggestions 数组，或合法 JSON {"blockers":[],"suggestions":[]}',400,'invalid_review_verdict')
        }
      }
    } else if(kind==='arbiter') {
      if(data.decision) {
        if(!['approve','reject'].includes(data.decision)) fail('裁判 decision 必须为 approve 或 reject',400,'invalid_arbiter_verdict')
        reply=JSON.stringify({
          decision:data.decision,
          confidence:data.confidence==='medium' ? 'medium' : 'high',
          headline:String(data.headline || (data.decision==='approve' ? '风险可控，建议放行通过' : '存在实质缺陷，建议打回返修')).trim().slice(0,100),
          reason:String(data.reason || '').trim().slice(0,500),
          action_note:String(data.action_note || '').trim().slice(0,500)
        },null,2)
      } else {
        reply=String(data.content ?? data.reply ?? '').trim()
      }
    } else {
      reply=String(data.content ?? data.reply ?? '').trim()
    }

    if(!reply) fail('协作结论内容不能为空',400,'empty_collab_reply')

    const jobTask=l.task(jobId)
    if(['待验收','已通过'].includes(jobTask.status) && data.overwrite===true) {
      l.tx(()=>l.db.prepare("UPDATE tasks SET status='已分派',run_id=NULL WHERE id=?").run(jobId))
    }
    const submitted=this.dispatcher.submitAgentResult(jobId,{
      reply,
      actor,
      detail:`通过 MCP 提交「${jobs[kind]?.[0] || kind}」结论`
    })
    if(data.auto_approve_job!==false && l.task(jobId).status==='待验收') {
      this.dispatcher.review(jobId,'approve','MCP 协作结论自动确认',actor,{autoRelease:false})
    }
    return {
      ok:true,
      task_id:parentId,
      job_id:jobId,
      kind,
      job:l.task(jobId),
      submitted_view:submitted,
      collaboration:this.view(parentId)
    }
  }
}
