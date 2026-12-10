import fs from 'node:fs'
import path from 'node:path'

export const SHANGHAI_OFFSET_MS=8*3600*1000
export const USAGE_INDEX_SYMBOL=Symbol.for('agent-console.usage-tail-index')

export function shanghaiDayFromMs(ms) {
  const safeMs=Number.isFinite(ms) ? ms : Date.now()
  const d=new Date(safeMs+SHANGHAI_OFFSET_MS)
  const y=d.getUTCFullYear()
  const m=d.getUTCMonth()+1
  const day=d.getUTCDate()
  const ys=y>=1000 ? `${y}` : String(y).padStart(4,'0')
  return `${ys}-${m<10 ? '0'+m : m}-${day<10 ? '0'+day : day}`
}

export function shanghaiDay(date=new Date()) {
  const ms=date instanceof Date
    ? date.getTime()
    : (typeof date==='number'
        ? date
        : (typeof date==='string' ? Date.parse(date) : +new Date(date)))
  if(!Number.isFinite(ms)) return shanghaiDayFromMs(Date.now())
  return shanghaiDayFromMs(ms)
}

const ensuredDbs=new WeakSet()

export function ensureQuarantineTable(db) {
  if(!db || ensuredDbs.has(db)) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_daily_quarantine (
      day TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      fail_count INTEGER NOT NULL DEFAULT 0,
      banned INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY(day, scope_key)
    );
    CREATE TABLE IF NOT EXISTS model_daily_quarantine_cursor (
      day TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      last_usage_ms INTEGER NOT NULL DEFAULT 0,
      seen_usage_keys TEXT NOT NULL DEFAULT '[]'
    );
  `)
  try {
    const cols=db.prepare("PRAGMA table_info('model_daily_quarantine_cursor')").all()
    if(!cols.some(c=>c.name==='last_usage_ms')) {
      db.exec('ALTER TABLE model_daily_quarantine_cursor ADD COLUMN last_usage_ms INTEGER NOT NULL DEFAULT 0')
    }
  } catch {}
  ensuredDbs.add(db)
}

const SKIP_PROVIDERS=new Set(['auto','grok','cloudbase',''])
// Providers whose sub-models belong to independent upstream quota pools (e.g. Antigravity separates Gemini vs Claude & GPT):
// quarantining Claude MUST NOT quarantine Gemini under antigravity/*.
const MODEL_ISOLATED_PROVIDERS=new Set(['antigravity'])

export function isRateLimitSignal(status,detail='') {
  if(Number(status)===429) return true
  return /429|RATE_LIMIT|rate_limit|Too Many Requests|限流|暂时受限|上游受限|quota exceeded|insufficient_quota/i.test(String(detail || ''))
}

export function isQuarantineErrorRow(row) {
  if(!row?.provider || SKIP_PROVIDERS.has(row.provider) || !row.ts) return false
  return row.status===429 ||
    (Number.isInteger(row.status) && row.status>=500) ||
    Boolean(row.err && isRateLimitSignal(row.status,row.err))
}

export function recordRouteFailure(db,{provider,model=null,status=null,detail='',now=new Date()}={}) {
  const prov=String(provider || '').trim()
  if(!prov || SKIP_PROVIDERS.has(prov)) return null
  const detailStr=String(detail || '')
  const authFailure=Number(status)===401 || /UNAUTHENTICATED|\b401\b|Eligibility|Expected OAuth 2 access token/i.test(detailStr)
  if(!authFailure && /empty conversation id|failed to start conversation/i.test(detailStr)) return null
  if(/Relay HTTP 429/i.test(detailStr) && Number(status)!==429) return null
  ensureQuarantineTable(db)
  const day=shanghaiDay(now)
  const ts=(now instanceof Date ? now : new Date(now)).toISOString()
  const mod=model ? String(model).trim() : null
  const rateLimited=isRateLimitSignal(status,detail)
  const cleanReason=rateLimited
    ? `当日触发限流/429（${String(detail || status || '429').slice(0,120)}）`
    : `当日多次报错自动避让（${String(detail || status || 'error').slice(0,120)}）`

  const upsertScope=(scopeKey,scopeModel)=>{
    const cur=db.prepare('SELECT fail_count,banned,reason FROM model_daily_quarantine WHERE day=? AND scope_key=?').get(day,scopeKey)
    const nextCount=(cur?.fail_count || 0)+1
    const nextBanned=(cur?.banned===1 || rateLimited || nextCount>=2) ? 1 : 0
    const finalReason=rateLimited || !cur?.reason ? cleanReason : cur.reason
    db.prepare(`
      INSERT INTO model_daily_quarantine(day,scope_key,provider,model,fail_count,banned,reason,updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(day,scope_key) DO UPDATE SET
        fail_count=excluded.fail_count,
        banned=excluded.banned,
        reason=excluded.reason,
        updated_at=excluded.updated_at
    `).run(day,scopeKey,prov,scopeModel,nextCount,nextBanned,finalReason,ts)
    return {day,scope_key:scopeKey,provider:prov,model:scopeModel,fail_count:nextCount,banned:Boolean(nextBanned),reason:finalReason}
  }

  const modRes=mod ? upsertScope(`${prov}/${mod}`,mod) : null
  // Track provider-wide failures only when the provider shares one unified quota pool (or when model is unknown)
  const provRes=(!mod || !MODEL_ISOLATED_PROVIDERS.has(prov)) ? upsertScope(`${prov}/*`,null) : null
  return modRes || provRes
}

export const USAGE_WATERMARK_OVERLAP_MS=15*60*1000

export function syncTodayQuarantineFromHistory(db,{usage=[],logsDir=null,now=new Date()}={}) {
  ensureQuarantineTable(db)
  const day=shanghaiDay(now)
  const cursor=db.prepare('SELECT last_event_id,last_usage_ms,seen_usage_keys FROM model_daily_quarantine_cursor WHERE day=?').get(day)
  let lastEventId=cursor?.last_event_id || 0
  let lastUsageMs=Number(cursor?.last_usage_ms || 0)
  let rawSeen=[]
  try {rawSeen=JSON.parse(cursor?.seen_usage_keys || '[]')} catch {rawSeen=[]}
  // Support both legacy string keys and {k, ms} entries so upgrades never re-count existing rows
  const seenMap=new Map()
  for(const item of Array.isArray(rawSeen) ? rawSeen : []) {
    if(typeof item==='string' && item) seenMap.set(item,lastUsageMs)
    else if(item && typeof item==='object' && typeof item.k==='string') seenMap.set(item.k,Number(item.ms || 0))
  }
  let dirty=false

  // 1) Scan today's Magpie error rows in chronological order with monotonic watermark + 15m out-of-order overlap.
  // Prefer compact pre-indexed todayErrorsByDay from magpie-sync UsageTailIndex when available.
  const usageIndex=usage?.[USAGE_INDEX_SYMBOL] || (typeof usage?.getErrorsForDay==='function' ? usage : null)
  const minAcceptMs=lastUsageMs>0 ? (lastUsageMs-USAGE_WATERMARK_OVERLAP_MS) : 0
  const candidates=[]
  if(usageIndex) {
    const dayErrors=usageIndex.getErrorsForDay(day)
    for(const row of dayErrors) {
      const rowMs=typeof row.tsMs==='number' ? row.tsMs : Date.parse(row.ts)
      if(!Number.isFinite(rowMs)) continue
      if(lastUsageMs>0 && rowMs<minAcceptMs) continue
      const uKey=`${row.requestId || ''}:${row.ts}:${row.provider}/${row.model || ''}:${row.status}`
      if(seenMap.has(uKey)) continue
      candidates.push({row,rowMs,uKey})
    }
  } else if(Array.isArray(usage) && usage.length) {
    for(const row of usage) {
      if(!isQuarantineErrorRow(row)) continue
      const rowMs=typeof row.tsMs==='number' ? row.tsMs : Date.parse(row.ts)
      if(!Number.isFinite(rowMs)) continue
      if(lastUsageMs>0 && rowMs<minAcceptMs) continue
      if(shanghaiDayFromMs(rowMs)!==day) continue
      const uKey=`${row.requestId || ''}:${row.ts}:${row.provider}/${row.model || ''}:${row.status}`
      if(seenMap.has(uKey)) continue
      candidates.push({row,rowMs,uKey})
    }
  }
  if(candidates.length) {
    candidates.sort((a,b)=>a.rowMs-b.rowMs)
    for(const {row,rowMs,uKey} of candidates) {
      if(seenMap.has(uKey)) continue
      seenMap.set(uKey,rowMs)
      if(rowMs>lastUsageMs) lastUsageMs=rowMs
      dirty=true
      recordRouteFailure(db,{
        provider:row.provider,
        model:row.model || null,
        status:row.status,
        detail:row.err || `HTTP ${row.status}`,
        now:new Date(rowMs)
      })
    }
  }

  // 2) Scan today's task_events failover records (catches mid-stream SSE 429 / DSH timeout failovers)
  try {
    const events=db.prepare("SELECT id,task_id,ts,event,detail FROM task_events WHERE id>? AND event IN ('推荐路线','执行中断') ORDER BY id ASC").all(lastEventId)
    for(const ev of events) {
      if(ev.id>lastEventId) {lastEventId=ev.id; dirty=true}
      const evMs=Date.parse(ev.ts)
      if(!Number.isFinite(evMs) || shanghaiDayFromMs(evMs)!==day) continue
      if(ev.event==='推荐路线' && ev.detail?.startsWith('自动故障切换') && logsDir) {
        try {
          const logFile=path.join(logsDir,`${ev.task_id}.log`)
          if(fs.existsSync(logFile)) {
            const evDate=new Date(evMs)
            const txt=fs.readFileSync(logFile,'utf8')
            for(const m of txt.matchAll(/主选线路\s+([\w-]+)\/([\w.-]+)\s+上游受限或异常/g)) {
              const failKey=`log:${ev.task_id}:${m[1]}/${m[2]}`
              if(!seenMap.has(failKey)) {
                seenMap.set(failKey,Number.MAX_SAFE_INTEGER)
                recordRouteFailure(db,{provider:m[1],model:m[2],status:429,detail:'上游受限或异常触发自动故障切换',now:evDate})
              }
            }
          }
        } catch {}
      }
    }
  } catch {}

  if(dirty) {
    const keepFloorMs=lastUsageMs>0 ? (lastUsageMs-USAGE_WATERMARK_OVERLAP_MS) : 0
    const retained=[]
    for(const [k,ms] of seenMap.entries()) {
      if(k.startsWith('log:') || ms>=keepFloorMs) retained.push({k,ms})
    }
    const trimmed=retained.slice(-4000)
    db.prepare(`
      INSERT INTO model_daily_quarantine_cursor(day,last_event_id,last_usage_ms,seen_usage_keys)
      VALUES(?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET
        last_event_id=excluded.last_event_id,
        last_usage_ms=excluded.last_usage_ms,
        seen_usage_keys=excluded.seen_usage_keys
    `).run(day,lastEventId,lastUsageMs,JSON.stringify(trimmed))
  }
}

export function listTodayQuarantined(db,now=new Date(),{readOnly=false}={}) {
  if(!readOnly) ensureQuarantineTable(db)
  const day=shanghaiDay(now)
  return db.prepare('SELECT day,scope_key,provider,model,fail_count,reason,updated_at FROM model_daily_quarantine WHERE day=? AND banned=1 ORDER BY updated_at DESC').all(day)
}

export function clearDailyQuarantine(db,{provider=null,model=null,now=new Date()}={}) {
  ensureQuarantineTable(db)
  const day=shanghaiDay(now)
  if(provider && model) {
    db.prepare('DELETE FROM model_daily_quarantine WHERE day=? AND scope_key=?').run(day,`${provider}/${model}`)
  } else if(provider) {
    db.prepare('DELETE FROM model_daily_quarantine WHERE day=? AND provider=?').run(day,provider)
  } else {
    db.prepare('DELETE FROM model_daily_quarantine WHERE day=?').run(day)
  }
  return listTodayQuarantined(db,now)
}

export function applyDailyQuarantine(db,ranked,{usage=[],logsDir=null,now=new Date(),readOnly=false}={}) {
  if(!db || !ranked || !Array.isArray(ranked.candidates)) return ranked
  if(!readOnly) syncTodayQuarantineFromHistory(db,{usage,logsDir,now})
  const quarantined=listTodayQuarantined(db,now,{readOnly})
  if(!quarantined.length) return {...ranked,quarantined_today:[]}

  const bannedProviders=new Set(quarantined.filter(q=>!q.model).map(q=>q.provider))
  const bannedModels=new Set(quarantined.filter(q=>q.model).map(q=>`${q.provider}/${q.model}`))

  const allowed=[]
  const quarantinedFallback=[]
  const extraTraces=[]
  for(const cand of ranked.candidates) {
    if(bannedProviders.has(cand.provider) || bannedModels.has(`${cand.provider}/${cand.model}`)) {
      quarantinedFallback.push(cand)
      extraTraces.push({
        priority:2,
        provider:cand.provider,
        model:cand.model,
        account_id:cand.account_id,
        rule:'DAILY_RATE_LIMIT_QUARANTINE'
      })
    } else {
      allowed.push(cand)
    }
  }
  return {
    ...ranked,
    candidates:allowed,
    quarantinedFallback,
    quarantined_today:quarantined,
    traces:[...(ranked.traces || []),...extraTraces],
    code:allowed.length ? null : (ranked.code || 'BLOCKED_DAILY_QUARANTINE')
  }
}
