import {randomBytes,randomUUID} from 'node:crypto'
import {fail,now as isoNow} from './config.mjs'
import {redact} from './dispatch.mjs'
import {loadQuotaPolicy,updateQuotaPolicy} from './quota-policy.mjs'
import {scanProjects} from './projects.mjs'
import {collectExternalAssetHints,listExternalAssets} from './external-assets.mjs'
import {generateCompactRsiSummary} from './rsi.mjs'
import {identityLabels} from './identity.mjs'

const dayFormat=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'})
const hourParts=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'
})
const nonceTTL=120000
const keyFor=(sweep,item)=>`sweep:${sweep}:${item}`
const autoKeyFor=(sweep,item)=>`sweep-auto:${sweep}:${item}`
const responsibilityLabel=cfg=>identityLabels(cfg).agents.admin

const zeroCashFreeProviders=new Set([
  'codearts','raccoon','workbuddy','minimax-code','aws-quick','atomcode',
  'our-free-model','opencode-zen-free','zhipu','zhipu-2'
])

export function dueSweepDay(date=new Date()) {
  // Shift the local day boundary from midnight to 16:00 for backward-compatible day labeling.
  return dayFormat.format(new Date(+date-16*3600000))
}

export function dueSweepHour(date=new Date()) {
  const parts=Object.fromEntries(hourParts.formatToParts(date).map(p=>[p.type,p.value]))
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:00`
}

export function collectQuotaHints(snapshot,advice={},date=new Date()) {
  if(!snapshot || !Array.isArray(snapshot.rows)) return []
  const now=+date
  const hints=[]
  for(const row of snapshot.rows) {
    if(row.availability!=='verified' || !row.healthy) continue
    for(const batch of row.expiring_batches || []) {
      const expires=Date.parse(batch.expires_at_utc)
      if(Number.isFinite(expires) && expires>now && expires-now<=48*3600000 && batch.remaining_amount>0) {
        hints.push({
          kind:'expiring_batch',
          urgent:expires-now<=24*3600000,
          provider:row.provider,
          title:`${row.name || row.provider} · ${batch.name}`,
          detail:`临期余量 ${batch.remaining_amount}${batch.unit?' '+batch.unit:''}，将于 ${batch.expires_at_utc} 到期`,
          expires_at_utc:batch.expires_at_utc
        })
      }
    }
    if(row.provider==='codex' && ['plus','pro','team','business','enterprise'].includes(row.plan?.toLowerCase())) {
      const wins=(row.windows || []).filter(w=>w.name!=='Image generation')
      if(wins.length && wins.every(w=>w.remaining_pct!==null && w.remaining_pct>=50)) {
        const minPct=Math.round(Math.min(...wins.map(w=>w.remaining_pct)))
        const planTag=['team','business'].includes(row.plan?.toLowerCase()) ? 'ChatGPT Business' : 'Codex Plus'
        hints.push({
          kind:'surplus_window',
          provider:'codex',
          title:`${planTag} 周期余量充裕`,
          detail:`窗口最低剩余 ${minPct}%`+(advice.backend?.route?`，推荐 ${advice.backend.route.provider}/${advice.backend.route.model}`:'')
        })
      }
    }
    if(row.provider==='antigravity') {
      for(const [label,pattern,slot] of [
        ['Antigravity Gemini','^Gemini\\s*·',advice.ui_copy],
        ['Antigravity Claude','^Claude\\b',advice.frontend]
      ]) {
        const re=new RegExp(pattern,'i')
        const wins=(row.windows || []).filter(w=>re.test(w.name))
        if(wins.length && wins.every(w=>w.remaining_pct!==null && w.remaining_pct>=50)) {
          const minPct=Math.round(Math.min(...wins.map(w=>w.remaining_pct)))
          hints.push({
            kind:'surplus_window',
            provider:'antigravity',
            title:`${label} 周期余量充裕`,
            detail:`窗口最低剩余 ${minPct}%`+(slot?.route?`，可执行 ${slot.route.provider}/${slot.route.model}`:'')
          })
        }
      }
    }
  }
  return hints
}

function migrateSweepSchema(db) {
  const existing=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sweep_runs'").get()
  if(!existing) {
    db.exec(`CREATE TABLE IF NOT EXISTS sweep_runs (
      id TEXT PRIMARY KEY, local_day TEXT NOT NULL, created_at TEXT NOT NULL, items TEXT NOT NULL
    )`)
  } else if(/UNIQUE/i.test(existing.sql) || /slot_key/.test(existing.sql)) {
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;')
    try {
      db.exec(`CREATE TABLE sweep_runs_clean (
        id TEXT PRIMARY KEY, local_day TEXT NOT NULL, created_at TEXT NOT NULL, items TEXT NOT NULL
      );
      INSERT INTO sweep_runs_clean(id,local_day,created_at,items)
        SELECT id,local_day,created_at,items FROM sweep_runs;
      DROP TABLE sweep_runs;
      ALTER TABLE sweep_runs_clean RENAME TO sweep_runs;
      COMMIT;`)
    } catch(e) {
      db.exec('ROLLBACK;')
      throw e
    } finally {
      db.exec('PRAGMA foreign_keys=ON;')
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS sweep_runs_created_idx ON sweep_runs(created_at);
    CREATE TABLE IF NOT EXISTS sweep_run_meta (
      sweep_id TEXT PRIMARY KEY REFERENCES sweep_runs(id),
      slot_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'hourly',
      suggestions TEXT NOT NULL DEFAULT '[]',
      auto_summary TEXT,
      rsi_summary TEXT
    );
    CREATE TABLE IF NOT EXISTS auto_sweep_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quota_reset_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('announced','confirmed')),
      effective_at TEXT,
      source_url TEXT,
      created_at TEXT NOT NULL,
      sweep_id TEXT
    );
    CREATE TABLE IF NOT EXISTS sweep_ignored (
      ignore_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('task','suggestion','repo')),
      target_id TEXT NOT NULL,
      title TEXT,
      created_at TEXT NOT NULL
    );
  `)
  const metaCols=db.prepare('PRAGMA table_info(sweep_run_meta)').all().map(c=>c.name)
  if(!metaCols.includes('rsi_summary')) {
    db.exec('ALTER TABLE sweep_run_meta ADD COLUMN rsi_summary TEXT')
  }
}

export class Sweep {
  constructor(ledger,dispatcher,cfg,{clock=()=>new Date(),projectScanner=scanProjects,notifier=null}={}) {
    this.ledger=ledger
    this.dispatcher=dispatcher
    this.cfg=cfg
    this.clock=clock
    this.projectScanner=projectScanner
    this.notifier=notifier
    this.nonces=new Map()
    this._autoRunsCache={stamp:'',rows:[]}
    migrateSweepSchema(ledger.db)
  }

  policy() {
    return this.dispatcher.policy ? this.dispatcher.policy() : loadQuotaPolicy(this.dispatcher.root,this.cfg)
  }

  stateGet(key,fallback=null) {
    const row=this.ledger.db.prepare('SELECT value FROM auto_sweep_state WHERE key=?').get(key)
    if(!row) return fallback
    try {return JSON.parse(row.value)} catch {return row.value}
  }

  stateSet(key,value) {
    this.ledger.db.prepare(`INSERT INTO auto_sweep_state(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key,JSON.stringify(value))
  }

  routeForTask(task,advice) {
    if(task.assignee==='dot') {
      return advice.dot?.route || {provider:'auto',model:'gpt-6.2-sol'}
    }
    if(task.assignee==='codex') {
      const allowed=this.dispatcher.repositoryAllowed ? this.dispatcher.repositoryAllowed(task.repository) :
        (!task.repository || Boolean(this.cfg.phase1?.codexRepositories?.includes(task.repository)))
      return allowed ? advice.backend?.route : null
    }
    if(task.assignee==='gemini') return advice.ui_copy?.route || null
    if(task.assignee==='claude') return advice.frontend?.route || null
    if(task.assignee==='grok') return task.repository ? null : (advice.research?.route || null)
    return advice.dsh?.route || null
  }

  isZeroCashEligible(route,policy=this.policy()) {
    if(!route || !zeroCashFreeProviders.has(route.provider)) return false
    if(route.upgrade) return false
    const limit=policy.autoSweep?.freeRunTokenLimit ?? 120000
    const tokenBudget=this.dispatcher.freeBudget?.token_limit ?? 120000
    return tokenBudget<=limit
  }

  dailyAutoTokens(date=this.clock()) {
    const dayStart=dayFormat.format(date)+'T00:00:00.000Z'
    const row=this.ledger.db.prepare(`SELECT COALESCE(sum(tokens),0) AS total FROM task_runs
      WHERE idempotency_key LIKE 'sweep-auto:%' AND reserved_at >= ?`).get(dayStart)
    return Number(row?.total || 0)
  }

  tripBreaker(reason) {
    const at=this.clock().toISOString()
    this.stateSet('breaker',{tripped:true,reason,tripped_at:at})
    if(this.dispatcher.root) {
      try {
        updateQuotaPolicy(this.dispatcher.root,this.ledger.db,{autoSweep:{enabled:false}},
          {actor:'hub',summary:'自动执行熔断：'+reason})
      } catch {}
    }
    this.notifyRoom([
      '【智能巡检 · 自动执行已熔断】',
      `• 问题简述：${reason}`,
      '• 当前影响：已暂停免费池自动执行（手动派单不受影响）',
      `• 处理责任方：${responsibilityLabel(this.cfg)}（在指挥台「智能巡检」页核查后点击「解除熔断」）`
    ].join('\n'),`breaker-${at.slice(0,16)}`)
  }

  _getAutoRuns() {
    const stamp=typeof this.ledger.dbStamp==='function' ? this.ledger.dbStamp() : ''
    if(stamp && this._autoRunsCache.stamp===stamp) return this._autoRunsCache.rows
    const rows=this.ledger.db.prepare(
      "SELECT task_id,state,outcome,attribution_mode,tokens,updated_at,launched_at,reserved_at FROM task_runs WHERE idempotency_key LIKE 'sweep-auto:%'"
    ).all()
    if(stamp) this._autoRunsCache={stamp,rows}
    return rows
  }

  checkCircuitBreaker() {
    const current=this.stateGet('breaker',{tripped:false})
    if(current?.tripped) return current
    const nowDate=this.clock(), nowMs=+nowDate
    const policy=this.policy()
    const strictReconcile=policy.reconcileRemoteUsage===true
    const autoRuns=this._getAutoRuns()
    if(autoRuns.length) {
      let unauthorized=0
      if(typeof this.dispatcher.unauthorizedChargesCount==='function') {
        unauthorized=this.dispatcher.unauthorizedChargesCount() || 0
      } else if(typeof this.dispatcher.auditManagedRuns==='function') {
        unauthorized=this.dispatcher.auditManagedRuns()?.unauthorized_charges || 0
      }
      if(unauthorized>0) {
        this.tripBreaker('检测到未授权计费记录')
        return this.stateGet('breaker')
      }
    }
    const dayStart=dayFormat.format(nowDate)+'T00:00:00.000Z'
    let usedToday=0
    for(const r of autoRuns) {
      if(r.state==='reconciling') {
        const ref=Date.parse(r.updated_at || r.launched_at || r.reserved_at)
        if(Number.isFinite(ref) && nowMs-ref>=30*60000) {
          this.tripBreaker(`任务 #${String(r.task_id).slice(0,8)} 进入待对账超过 30 分钟未结转`)
          return this.stateGet('breaker')
        }
      }
      if(strictReconcile && r.state==='settled' && r.outcome==='complete' && r.attribution_mode!=='exact') {
        this.tripBreaker(`任务 #${String(r.task_id).slice(0,8)} 用量归因非精确（${r.attribution_mode || 'unknown'}）`)
        return this.stateGet('breaker')
      }
      if(r.reserved_at && r.reserved_at>=dayStart && Number.isFinite(Number(r.tokens))) {
        usedToday+=Number(r.tokens)
      }
    }
    const cap=policy.autoSweep?.dailyTokenCap ?? 1200000
    if(usedToday>=cap) {
      this.tripBreaker(`今日自动执行累计 ${usedToday} tokens 已达单日上限 ${cap}`)
      return this.stateGet('breaker')
    }
    return {tripped:false,reason:null,tripped_at:null,daily_tokens:usedToday,daily_cap:cap}
  }

  recoverBreaker({enableAuto=false}={}) {
    this.stateSet('breaker',{tripped:false,reason:null,tripped_at:null,recovered_at:this.clock().toISOString()})
    if(this.dispatcher.root) {
      updateQuotaPolicy(this.dispatcher.root,this.ledger.db,{autoSweep:{enabled:Boolean(enableAuto)}},
        {actor:'admin',summary:enableAuto?'人工解除熔断并开启免费池自动执行':'人工解除熔断（保持手动二次确认）'})
    }
    return this.autoStatus()
  }

  setAutoEnabled(enabled) {
    const breaker=this.checkCircuitBreaker()
    if(enabled && breaker?.tripped) fail('自动执行处于熔断保护中，请先点击「解除熔断」',409,'auto_sweep_tripped')
    if(!this.dispatcher.root) fail('缺少策略存储根目录',500)
    updateQuotaPolicy(this.dispatcher.root,this.ledger.db,{autoSweep:{enabled:Boolean(enabled)}},
      {actor:'admin',summary:enabled?'开启免费池预授权自动执行':'关闭免费池自动执行（改为二次确认）'})
    return this.autoStatus()
  }

  autoStatus() {
    const policy=this.policy()
    const breaker=this.checkCircuitBreaker()
    return {
      enabled:Boolean(policy.autoSweep?.enabled) && !breaker?.tripped,
      free_run_token_limit:policy.autoSweep?.freeRunTokenLimit ?? 120000,
      daily_token_cap:policy.autoSweep?.dailyTokenCap ?? 1200000,
      daily_tokens_used:this.dailyAutoTokens(),
      tripped:Boolean(breaker?.tripped),
      trip_reason:breaker?.reason || null,
      tripped_at:breaker?.tripped_at || null
    }
  }

  notifyRoom(text,uuid) {
    const sender=this.notifier || this.dispatcher?.anomalyNotify
    if(sender?.sendChatText) void sender.sendChatText(text,uuid).catch(()=>{})
  }

  ignoredKeys() {
    return new Set(this.ledger.db.prepare('SELECT ignore_key FROM sweep_ignored').all().map(r=>r.ignore_key))
  }

  ignore({task_id=null,suggestion_id=null,repository=null,title=null}={}) {
    const db=this.ledger.db, ts=this.clock().toISOString()
    const cleanTitle=typeof title==='string' ? title.slice(0,200) : null
    const ins=db.prepare(`INSERT INTO sweep_ignored(ignore_key,kind,target_id,title,created_at) VALUES(?,?,?,?,?)
      ON CONFLICT(ignore_key) DO UPDATE SET title=COALESCE(excluded.title,sweep_ignored.title),created_at=excluded.created_at`)
    if(typeof task_id==='string' && task_id.trim()) {
      const tid=task_id.trim()
      ins.run('task:'+tid,'task',tid,cleanTitle,ts)
    } else if(typeof suggestion_id==='string' && suggestion_id.trim()) {
      const sid=suggestion_id.trim()
      ins.run('sug:'+sid,'suggestion',sid,cleanTitle,ts)
      if(typeof repository==='string' && repository.trim()) {
        const repo=repository.trim()
        ins.run('repo:'+repo,'repo',repo,cleanTitle,ts)
      }
    } else {
      fail('缺少待忽略的任务或建议编号')
    }
    return this.latest()
  }

  buildProjectSuggestions(advice,hints) {
    if(!this.projectScanner) return []
    let projects=[]
    try {projects=this.projectScanner()} catch {return []}
    if(!projects.length) return []
    const db=this.ledger.db
    const ignored=this.ignoredKeys()
    const activeRepos=new Set(db.prepare("SELECT repository FROM tasks WHERE repository IS NOT NULL AND status IN ('待拆解','已分派','执行中','待验收')").all().map(r=>r.repository))
    const dshRoute=advice.dsh?.route
    const codexRoute=advice.backend?.route
    const expiring=hints.find(h=>h.kind==='expiring_batch')
    const surplus=hints.find(h=>h.kind==='surplus_window' && h.provider==='codex')
    const out=[]
    for(const p of projects) {
      if(out.length>=4) break
      if(activeRepos.has(p.path) || ignored.has('repo:'+p.path)) continue
      if(p.todo_hint && !ignored.has(`sug:todo:${p.name}`)) {
        const useCodex=!expiring && Boolean(surplus && codexRoute)
        const route=useCodex ? codexRoute : (dshRoute || codexRoute)
        if(!route) continue
        const assignee=route===codexRoute ? 'codex' : 'whale'
        const reason=expiring ? `优先消耗临期额度（${expiring.title}）推进 ${p.todo_hint.source} 待办` :
          useCodex ? `Codex 周期余量充裕，适合推进项目待办` : `利用零成本免费池推进 ${p.todo_hint.source} 待办`
        out.push({
          suggestion_id:`todo:${p.name}`,
          project:p.name,
          repository:p.path,
          assignee,
          route,
          title:`[${p.name}] 推进待办：${p.todo_hint.first}`.slice(0,60),
          description:`读取项目 ${p.path} 中的 ${p.todo_hint.source}，完成待办项：「${p.todo_hint.first}」，完成后附上验证结果与摘要。`,
          reason
        })
      } else if(p.dirty_count>0 && (dshRoute || codexRoute) && !ignored.has(`sug:dirty:${p.name}`)) {
        const route=dshRoute || codexRoute
        const assignee=route===dshRoute ? 'whale' : 'codex'
        const reason=expiring ? `结合临期额度（${expiring.title}）巡检未提交改动` : `检测到 ${p.dirty_count} 个未提交变更文件，建议做健康检查与回归验证`
        out.push({
          suggestion_id:`dirty:${p.name}`,
          project:p.name,
          repository:p.path,
          assignee,
          route,
          title:`[${p.name}] 检查 ${p.dirty_count} 处未提交改动并跑测试`,
          description:`检视项目 ${p.path} 当前工作区改动，运行测试或静态检查，输出风险点与整理建议（不覆盖未提交代码）。`,
          reason
        })
      }
    }
    return out
  }

  poll({force=false,slotOverride=null,kind='hourly'}={}) {
    const date=this.clock(), day=dueSweepDay(date), slot=slotOverride || dueSweepHour(date), db=this.ledger.db
    if(!force && !slotOverride) {
      const prior=db.prepare("SELECT m.slot_key FROM sweep_runs r CROSS JOIN sweep_run_meta m ON m.sweep_id=r.id WHERE m.kind='hourly' ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1").get()
      if(prior && prior.slot_key>=slot) {
        this.checkCircuitBreaker()
        return null
      }
    }
    const breaker=this.checkCircuitBreaker()
    const policy=this.policy()
    const advice=this.dispatcher.routingAdvice()
    const snapshot=this.dispatcher.source?.publicSnapshot?.(policy) || this.dispatcher.source?.snapshot?.() || null
    const externalHints=collectExternalAssetHints(listExternalAssets(db),date)
    const hints=[...collectQuotaHints(snapshot,advice,date),...externalHints]
    const rows=db.prepare(`SELECT id,title,assignee,status_version,repository,depends_on FROM tasks
      WHERE status='已分派' AND assignee IN ('whale','dsh','codex','gemini','claude','grok')
        AND NOT EXISTS (SELECT 1 FROM dispatch_queue q WHERE q.task_id=tasks.id AND q.reason='pool_busy')
        AND NOT EXISTS (SELECT 1 FROM tasks child WHERE child.parent_id=tasks.id AND child.status<>'已通过')
      ORDER BY updated_at,id LIMIT 100`).all()
    const ignored=this.ignoredKeys()
    const items=rows.flatMap(task=>{
      if(ignored.has('task:'+task.id) || this.dispatcher.collaboration?.link?.(task.id)) return []
      try {
        if(this.ledger.task(task.id).spec?.pending_question?.status==='pending') return []
      } catch {}
      if(task.depends_on) {
        try {if(this.ledger.task(task.depends_on).status!=='已通过') return []} catch {}
      }
      const route=this.routeForTask(task,advice)
      if(!route) return []
      const manuallyPaused=Boolean(this.dispatcher.isManuallyPaused?.(task.id))
      const autoEligible=!manuallyPaused && this.isZeroCashEligible(route,policy)
      return [{task_id:task.id,title:redact(task.title,this.cfg),assignee:task.assignee,
        repository:task.repository || null,version:task.status_version,route,auto_eligible:autoEligible}]
    })
    const suggestions=this.buildProjectSuggestions(advice,hints)
    const isDaily16=kind==='daily' || String(slot).endsWith(' 16:00')
    let rsiSummaryJson=null
    if(isDaily16) {
      try {
        const compact=generateCompactRsiSummary(this.ledger,{
          dispatcher:this.dispatcher,
          cfg:this.cfg,
          days:7,
          now:date,
          hubRoot:this.dispatcher?.root || null
        })
        rsiSummaryJson=JSON.stringify(compact)
      } catch {}
    }
    const sweepId=randomUUID()
    const finalSlot=force && !slotOverride ? `${slot}#${sweepId.slice(0,6)}` : slot
    if(db.prepare('SELECT 1 FROM sweep_run_meta WHERE slot_key=?').get(finalSlot)) return null
    db.prepare('INSERT INTO sweep_runs VALUES(?,?,?,?)').run(sweepId,day,date.toISOString(),JSON.stringify(items))
    db.prepare('INSERT INTO sweep_run_meta(sweep_id,slot_key,kind,suggestions,rsi_summary) VALUES(?,?,?,?,?)')
      .run(sweepId,finalSlot,kind,JSON.stringify(suggestions),rsiSummaryJson)

    // Non-spammy Feishu notification for <24h urgent expiring batches (at most once per batch)
    for(const h of hints.filter(x=>x.kind==='expiring_batch' && x.urgent)) {
      const dedup=`urgent:${h.provider}:${h.expires_at_utc}`
      if(!this.stateGet(dedup)) {
        this.stateSet(dedup,date.toISOString())
        this.notifyRoom([
          '【智能巡检 · 临期额度提醒】',
          `• 渠道批次：${h.title}`,
          `• 余量详情：${h.detail}`,
          '• 处理建议：可打开指挥台「智能巡检」一键确认派单消耗临期额度'
        ].join('\n'),dedup)
      }
    }

    // Optional pre-authorized zero-cash free-pool auto execution (v2.2 §3.1)
    const autoOn=Boolean(policy.autoSweep?.enabled) && !breaker?.tripped && typeof this.dispatcher.start==='function'
    if(autoOn) {
      let remainingCap=(policy.autoSweep?.dailyTokenCap ?? 1200000)-this.dailyAutoTokens(date)
      const perRun=this.dispatcher.freeBudget?.token_limit ?? 120000
      const executed=[]
      for(const item of items) {
        if(!item.auto_eligible) continue
        if(remainingCap<perRun) {
          this.tripBreaker('自动执行预留额度触及单日上限')
          break
        }
        try {
          this.dispatcher.start(item.task_id,{idempotencyKey:autoKeyFor(sweepId,item.task_id),expectedRoute:item.route})
          remainingCap-=perRun
          executed.push(`${item.title} (${item.route.provider}/${item.route.model})`)
        } catch {}
      }
      if(executed.length) {
        const summary=`自动执行 ${executed.length} 项零成本任务：${executed.join('；')}`
        db.prepare('UPDATE sweep_run_meta SET auto_summary=? WHERE sweep_id=?').run(summary,sweepId)
        this.notifyRoom([
          '【智能巡检 · 免费池自动执行汇总】',
          `• 巡检时段：${slot}`,
          `• 启动数量：共自动启动 ${executed.length} 项零成本任务`,
          ...executed.map(item=>`  - ${item}`)
        ].join('\n'),`auto-sum-${sweepId.slice(0,12)}`)
      }
    }
    return sweepId
  }

  latest() {
    const db=this.ledger.db
    const run=db.prepare('SELECT r.*,m.slot_key,m.kind,m.suggestions,m.auto_summary,m.rsi_summary FROM sweep_runs r LEFT JOIN sweep_run_meta m ON m.sweep_id=r.id ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1').get()
    const now=this.clock()
    const policy=this.policy()
    const snapshot=this.dispatcher.source?.publicSnapshot?.(policy) || this.dispatcher.source?.snapshot?.() || null
    const advice=this.dispatcher.routingAdvice ? this.dispatcher.routingAdvice() : {}
    const externalHints=collectExternalAssetHints(listExternalAssets(db),now)
    const quota_hints=[...collectQuotaHints(snapshot,advice,now),...externalHints]
    const reset_events=db.prepare('SELECT * FROM quota_reset_events ORDER BY created_at DESC LIMIT 6').all()
    const auto=this.autoStatus()
    if(!run) return {sweep:null,auto,reset_events}
    const today=dueSweepDay(now)
    const ignored=this.ignoredKeys()
    const items=JSON.parse(run.items).filter(item=>!ignored.has('task:'+item.task_id)).map(({version,...item})=>{
      let task
      try {task=this.ledger.task(item.task_id)} catch {return {...item,state:'stale'}}
      const sentManual=db.prepare('SELECT 1 FROM task_runs WHERE task_id=? AND idempotency_key=?')
        .get(item.task_id,keyFor(run.id,item.task_id))
      const sentAuto=db.prepare('SELECT 1 FROM task_runs WHERE task_id=? AND idempotency_key=?')
        .get(item.task_id,autoKeyFor(run.id,item.task_id))
      const pending=run.local_day===today && task.status_version===version && task.status==='已分派'
      const state=sentAuto?'auto_dispatched':sentManual?'dispatched':pending?'pending':'stale'
      return {...item,state}
    })
    const dispatchedSuggestions=this.stateGet(`sug:${run.id}`,{})
    const suggestions=JSON.parse(run.suggestions || '[]')
      .filter(s=>!ignored.has('sug:'+s.suggestion_id) && !(s.repository && ignored.has('repo:'+s.repository)))
      .map(s=>({
        ...s,
        state:dispatchedSuggestions[s.suggestion_id] ? 'dispatched' : 'pending',
        task_id:dispatchedSuggestions[s.suggestion_id] || null
      }))
    let rsiSummary=null
    if(run.rsi_summary) {
      try {rsiSummary=JSON.parse(run.rsi_summary)} catch {}
    }
    return {
      sweep:{
        id:run.id,
        local_day:run.local_day,
        slot_key:run.slot_key || `${run.local_day} 16:00`,
        kind:run.kind || 'hourly',
        created_at:run.created_at,
        auto_summary:run.auto_summary || null,
        rsi_summary:rsiSummary,
        items,
        suggestions,
        quota_hints
      },
      auto,
      reset_events
    }
  }

  pending(sweepId,taskId) {
    if(typeof sweepId!=='string' || typeof taskId!=='string') fail('巡检编号或任务编号无效')
    const run=this.ledger.db.prepare('SELECT * FROM sweep_runs ORDER BY created_at DESC,rowid DESC LIMIT 1').get()
    const item=run?.id===sweepId && JSON.parse(run.items).find(row=>row.task_id===taskId)
    if(!item || run.local_day!==dueSweepDay(this.clock())) fail('巡检建议已过期，请刷新看板',409,'sweep_stale')
    const task=this.ledger.task(taskId)
    if(task.status_version!==item.version || task.status!=='已分派') fail('任务状态已变化，请刷新看板',409,'sweep_stale')
    return item
  }

  prepare(sweepId,taskId,origin) {
    this.pending(sweepId,taskId)
    const now=+this.clock()
    for(const [key,approval] of this.nonces) if(approval.expires<=now) this.nonces.delete(key)
    if(this.nonces.size>=256) fail('确认请求过多，请稍后重试',429)
    const nonce=randomBytes(24).toString('base64url')
    this.nonces.set(nonce,{sweepId,taskId,origin,expires:now+nonceTTL})
    return {nonce}
  }

  confirm(sweepId,taskId,origin,nonce) {
    const approval=this.nonces.get(nonce)
    if(!approval || approval.expires<=+this.clock() ||
      approval.sweepId!==sweepId || approval.taskId!==taskId || approval.origin!==origin) {
      fail('一次性确认已失效，请重新确认',409,'sweep_nonce_invalid')
    }
    this.nonces.delete(nonce)
    const item=this.pending(sweepId,taskId)
    const task=this.dispatcher.start(taskId,{idempotencyKey:keyFor(sweepId,taskId),expectedRoute:item.route})
    return {task_id:task.id,status:task.status}
  }

  executeDirect({sweep_run_id,task_id,suggestion_id}) {
    if(suggestion_id) {
      const run=this.ledger.db.prepare('SELECT r.*,m.suggestions FROM sweep_runs r LEFT JOIN sweep_run_meta m ON m.sweep_id=r.id WHERE r.id=?').get(sweep_run_id)
      if(!run) fail('巡检记录不存在，请刷新页面',409,'sweep_stale')
      const list=JSON.parse(run.suggestions || '[]')
      const sug=list.find(s=>s.suggestion_id===suggestion_id)
      if(!sug) fail('巡检建议不存在',404)
      const map=this.stateGet(`sug:${run.id}`,{})
      if(map[suggestion_id]) {
        const existing=this.ledger.task(map[suggestion_id])
        return {task_id:existing.id,status:existing.status,created:false}
      }
      const created=this.ledger.tx(()=>{
        const task=this.ledger.create({title:sug.title,description:sug.description,lead:'whale',
          assignee:sug.assignee,repository:sug.repository || null,spec:{origin:'sweep_auto'}},'hub')
        this.stateSet(`sug:${run.id}`,{...map,[suggestion_id]:task.id})
        return task
      })
      const started=this.dispatcher.start(created.id,{idempotencyKey:keyFor(run.id,suggestion_id)})
      return {task_id:started.id,status:started.status,created:true}
    }
    const item=this.pending(sweep_run_id,task_id)
    const started=this.dispatcher.start(task_id,{idempotencyKey:keyFor(sweep_run_id,task_id),expectedRoute:item.route})
    return {task_id:started.id,status:started.status,created:false}
  }

  async recordResetEvent({provider,status,effective_at=null,source_url=null}) {
    if(typeof provider!=='string' || !/^[\w.-]{1,64}$/.test(provider)) fail('provider 格式无效')
    if(!['announced','confirmed'].includes(status)) fail('status 仅支持 announced 或 confirmed')
    const eff=effective_at==null || effective_at==='' ? null : String(effective_at).slice(0,64)
    const src=source_url==null || source_url==='' ? null : String(source_url).slice(0,400)
    const id=randomUUID(), createdAt=isoNow()
    let sweepId=null
    if(status==='confirmed') {
      if(this.dispatcher.source?.refresh) await this.dispatcher.source.refresh({force:true})
      sweepId=this.poll({force:true,slotOverride:`reset:${provider}:${id.slice(0,8)}`,kind:'reset'})
      this.notifyRoom([
        `【额度重置已确认 · ${provider}】`,
        `• 状态说明：已立即刷新 ${provider} 额度窗口并生成新一轮重置巡检建议`,
        '• 处理建议：可打开指挥台查看最新可用路由与待派任务'
      ].join('\n'),`reset-${id.slice(0,12)}`)
    }
    this.ledger.db.prepare(`INSERT INTO quota_reset_events(id,provider,status,effective_at,source_url,created_at,sweep_id)
      VALUES(?,?,?,?,?,?,?)`).run(id,provider,status,eff,src,createdAt,sweepId)
    return {
      event:{id,provider,status,effective_at:eff,source_url:src,created_at:createdAt,sweep_id:sweepId},
      refreshed:status==='confirmed',
      ...(sweepId && {sweep:this.latest().sweep})
    }
  }
}
