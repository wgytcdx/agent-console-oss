import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {isExpiredOrInvalidQuotaRow,pruneExpiredBatches,rankRows} from './quota-tiers.mjs'
import {loadQuotaPolicy} from './quota-policy.mjs'
import {systemProxyEnv} from './config.mjs'
import {
  agyModels,
  agyBinary as defaultAgyBinary,
  buildNoBrowserAgyEnv,
  hasLocalAgyAuthStore,
  isAgyProbeSuppressedEnv,
  wrapAgyCommandNoBrowser
} from './adapters/agy.mjs'
import {probeProviders,readLocalAuthHints,reloginCommandFor,translateVendorError} from './provider-probe.mjs'
import {SHANGHAI_OFFSET_MS,USAGE_INDEX_SYMBOL,isQuarantineErrorRow,shanghaiDayFromMs} from './daily-quarantine.mjs'

export {USAGE_INDEX_SYMBOL}

export const ANTIGRAVITY_BOARD_MODELS=['Gemini 4 Carbon','Claude Opus 5.5']
export const ANTIGRAVITY_POOL_WINDOWS=['Gemini · 5 hours','Gemini · 7 days','Claude & GPT · 5 hours','Claude & GPT · 7 days']
const AGY_BUCKET_WINDOWS={
  'gemini-5h':'Gemini · 5 hours',
  'gemini-weekly':'Gemini · 7 days',
  '3p-5h':'Claude & GPT · 5 hours',
  '3p-weekly':'Claude & GPT · 7 days'
}
export const magpieBinary = '/Applications/magpie.app/Contents/MacOS/magpie'
const defaultAgyPowertoolsDir = path.join(os.homedir(),'.gemini','antigravity','plugin_data','agy-powertools')

function canonicalAntigravityPoolName(rawName) {
  if(/^Gemini\s*·\s*5\s*hours?\b/i.test(rawName)) return 'Gemini · 5 hours'
  if(/^Gemini\s*·\s*(?:7\s*days?|weekly)\b/i.test(rawName)) return 'Gemini · 7 days'
  if(/^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*5\s*hours?\b/i.test(rawName)) return 'Claude & GPT · 5 hours'
  if(/^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*(?:7\s*days?|weekly)\b/i.test(rawName)) return 'Claude & GPT · 7 days'
  return null
}

function mergeCompactWindow(buckets,canonical,w) {
  const prev=buckets.get(canonical)
  if(!prev) {
    buckets.set(canonical,{...w,name:canonical,pool:'primary'})
    return
  }
  const remA=typeof prev.remaining_pct==='number' ? prev.remaining_pct : null
  const remB=typeof w.remaining_pct==='number' ? w.remaining_pct : null
  const mergedRem=remA===null ? remB : (remB===null ? remA : Math.min(remA,remB))
  const readAt=epoch(w.provider_read_at)>epoch(prev.provider_read_at) ? w.provider_read_at : prev.provider_read_at
  const resetA=epoch(prev.resets_at_utc), resetB=epoch(w.resets_at_utc)
  const resetsAt=resetA && resetB
    ? (resetB<resetA ? w.resets_at_utc : prev.resets_at_utc)
    : (prev.resets_at_utc || w.resets_at_utc || null)
  buckets.set(canonical,{
    ...prev,
    name:canonical,
    pool:'primary',
    remaining_pct:mergedRem,
    provider_read_at:readAt,
    resets_at_utc:resetsAt
  })
}

export function compactAntigravityWindows(windows=[]) {
  if(!Array.isArray(windows) || !windows.length) return []
  const poolBuckets=new Map()
  for(const w of windows) {
    const canonical=canonicalAntigravityPoolName(String(w?.name || '').trim())
    if(canonical) mergeCompactWindow(poolBuckets,canonical,w)
  }
  if(poolBuckets.size>0) {
    return ANTIGRAVITY_POOL_WINDOWS.map(name=>poolBuckets.get(name)).filter(Boolean)
  }
  const buckets=new Map()
  for(const w of windows) {
    const rawName=String(w?.name || '').trim()
    let canonical=null
    if(/^Gemini\s*4\s*Carbon\b/i.test(rawName)) canonical='Gemini 4 Carbon'
    else if(/^Claude\s*Opus\s*5\.5\b/i.test(rawName)) canonical='Claude Opus 5.5'
    if(!canonical) continue
    mergeCompactWindow(buckets,canonical,w)
  }
  return ANTIGRAVITY_BOARD_MODELS.map(name=>buckets.get(name)).filter(Boolean)
}
const exec = promisify(execFile)
const maxAge = 2 * 60 * 60 * 1000
const week = 7 * 24 * 60 * 60 * 1000
export const secretPattern = /\bsk-[A-Za-z0-9_-]{3,}|\beyJ[A-Za-z0-9._-]{3,}|\bBearer\s|\bAIza[\w-]{20,}/i
const text = value => typeof value === 'string' && value.length <= 160 && !secretPattern.test(value) ? value : null
const errorText = value => typeof value === 'string' && value.trim() && !secretPattern.test(value) ? value.trim().slice(0,320) : null
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
const pct = value => number(value) !== null && value <= 100 ? value : null
const UTC_ISO_RE = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/
function utcMs(value) {
  if (typeof value !== 'string' || !UTC_ISO_RE.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}
function utc(value) {
  const ms = utcMs(value)
  return ms !== null ? new Date(ms).toISOString() : null
}
const epoch = value => Date.parse(value) || 0
const asArray = value => Array.isArray(value) ? value : []
const modelId = value => text(value) && /^[\w.@:+/-]+$/.test(value) ? value : null
export const accountId = (provider, account) => createHash('sha256')
  .update(JSON.stringify([provider,typeof account==='string'?account.toLowerCase():account])).digest('hex').slice(0,16)
const json = (dir, file, fallback={}) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir,file),'utf8')) } catch { return fallback }
}

export function publicProviders(data) {
  return (Array.isArray(data?.providers) ? data.providers : []).flatMap(row => {
    const id = modelId(row?.id)
    if (!id) return []
    const models = Array.isArray(row.models) ? row.models.map(modelId).filter(Boolean) : []
    return [{id,name:text(row.name) || id,models,off:row.off === true,sink:row.sink === true}]
  })
}

export function publicAutoGroups(data) {
  return (Array.isArray(data?.groups) ? data.groups : []).flatMap(row => {
    const id = modelId(row?.id)
    if (!id) return []
    const members = asArray(row.members).map(modelId).filter(Boolean)
    let model = null
    if (id.startsWith('auto-')) {
      const firstCodexOrMember = members.find(m => m.startsWith('codex/')) || members.find(m => m.includes('/') && !m.startsWith('group/'))
      if (firstCodexOrMember) model = firstCodexOrMember.slice(firstCodexOrMember.indexOf('/') + 1)
      else model = id.slice(5)
    }
    return [{
      id,
      model: modelId(model),
      name: text(row.name) || id,
      members,
      disabled: row.disabled === true,
      routing: text(row.routing) || 'smart'
    }]
  })
}
function durationSeconds(name, span) {
  if (number(span?.span)) return span.span / 1e9
  const m = name.match(/(?:^|·\s*)(\d+)\s*(hours?|h|days?|d|weeks?|w)\b/i)
  return m ? Number(m[1]) * ({h:3600,d:86400,w:604800})[m[2][0].toLowerCase()] : null
}
function poolKind(provider,name,span) {
  if (/日池|^daily pool$/i.test(name)) return 'daily'
  if (/赠送|extra credits/i.test(name)) return 'extra'
  if (/基础/i.test(name) || (name === 'Credits' && /^workbuddy/.test(provider))) return 'base'
  if (span?.aside) return 'reference'
  return 'primary'
}
function windowQuota(provider,w,span,readAt) {
  const name = text(w?.name)
  if (!name) return null
  const limit = number(w.limit)
  const amount = number(w.amount)
  const used = pct(w.used)
  const duration = durationSeconds(name,span)
  // Codex, Antigravity and Qoder explicitly report percentages without a numeric denominator.
  const percentWindow = ['codex','antigravity','antigravity-plugin','qoder'].includes(provider)
  const remaining = limit === 0 ? 0 : limit || percentWindow ?
    used !== null ? 100 - used : limit && amount !== null ? Math.max(0,100 - 100 * amount / limit) : null : null
  const resetEpoch=epoch(readAt) + w.resetSecs * 1000
  const resets = utc(w.resetsAt) || (readAt && number(w.resetSecs) !== null && resetEpoch<8.64e15 ?
    new Date(resetEpoch).toISOString() : null)
  return {name,pool:poolKind(provider,name,span),limit,used_amount:amount,unit:text(w.unit),
    remaining_pct:remaining,duration_seconds:duration,resets_at_utc:resets,provider_read_at:readAt}
}
function latestProviderReadAt(rows) {
  return rows.flatMap(row=>[row.provider_read_at,...(row.windows || []).map(window=>window.provider_read_at)])
    .filter(Boolean).sort().at(-1) || null
}

export const DEFAULT_QUOTA_REFRESH_INTERVAL_MS = 15 * 1000
export const DEFAULT_LIVE_THROTTLE_MS = 3 * 1000
export const DEFAULT_PROBE_INTERVAL_MS = 120 * 1000
export const DEFAULT_AGY_CLI_BACKOFF_STEPS_MS = [60 * 1000, 120 * 1000, 300 * 1000]
export const WATCHED_MAGPIE_FILES = new Set([
  'quotas.json', 'providers.json', 'logins.json', 'plugin-auth.json',
  'credits-daily.json', 'signin-alerts.json'
])
const WATCHED_AGY_FILES = new Set(['quota-samples.json', 'account-timeline.json'])

export function parseAgyCliUsageOutput(rawOutput,{account='',plan='Google AI Ultra(20x)',readAt=new Date().toISOString()}={}) {
  let parsed=rawOutput
  if(typeof rawOutput==='string') {
    const trimmed=rawOutput.trim()
    if(!trimmed) return null
    try {parsed=JSON.parse(trimmed)} catch {return null}
  }
  if(!parsed || parsed?.command?.name!=='usage' || !Array.isArray(parsed?.command?.data?.groups)) return null
  const byName=new Map()
  for(const g of parsed.command.data.groups) {
    for(const b of asArray(g?.buckets)) {
      const winName=AGY_BUCKET_WINDOWS[b?.id]
      const frac=typeof b?.remaining_fraction==='number' && Number.isFinite(b.remaining_fraction)
        ? Math.max(0,Math.min(1,b.remaining_fraction))
        : null
      if(!winName || frac===null) continue
      const used=Math.round((1-frac)*1000)/10
      byName.set(winName,{name:winName,used,resetsAt:utc(b?.reset_time)})
    }
  }
  const windows=ANTIGRAVITY_POOL_WINDOWS.map(n=>byName.get(n)).filter(Boolean)
  if(!windows.length) return null
  const resolvedUser=String(account || '').trim() || 'Antigravity'
  return {
    provider:'antigravity',
    user:resolvedUser,
    plan:String(plan || '').trim() || 'Google AI Ultra(20x)',
    readAt:utc(readAt) || new Date().toISOString(),
    windows
  }
}

export function readAgyPowertoolsQuota(powertoolsDir,{account='',plan='Google AI Ultra(20x)',nowMs=Date.now()}={}) {
  if(!powertoolsDir) return null
  let timeline=[], samples=[]
  try {
    timeline=json(powertoolsDir,'account-timeline.json',[])
    samples=json(powertoolsDir,'quota-samples.json',[])
  } catch {return null}
  if(!Array.isArray(samples) || !samples.length) return null
  const configured=String(account || '').trim()
  const latestTimelineEmail=Array.isArray(timeline)
    ? [...timeline].reverse().map(x=>typeof x?.email==='string' ? x.email.trim() : '').find(Boolean) || ''
    : ''
  const targetUser=configured || latestTimelineEmail
  if(!targetUser) return null
  const targetLower=targetUser.toLowerCase()
  const byName=new Map()
  let maxAtMs=0
  for(const item of samples) {
    if(typeof item?.id!=='string') continue
    const sep=item.id.indexOf('::')
    if(sep<=0) continue
    const email=item.id.slice(0,sep).trim().toLowerCase()
    const bucketId=item.id.slice(sep+2).trim()
    const winName=AGY_BUCKET_WINDOWS[bucketId]
    if(email!==targetLower || !winName) continue
    const lastCp=Array.isArray(item.checkpoints) && item.checkpoints.length ? item.checkpoints.at(-1) : null
    const pendCp=item.pendingCheckpoint && typeof item.pendingCheckpoint==='object' ? item.pendingCheckpoint : null
    const cp=(pendCp && Number(pendCp.atMs)>=Number(lastCp?.atMs || 0)) ? pendCp : (lastCp || pendCp)
    if(!cp || typeof cp.fraction!=='number' || !Number.isFinite(cp.fraction)) continue
    const sampleAt=Math.max(Number(cp.atMs) || 0,Number(item.lastAt) || 0)
    if(sampleAt<=0) continue
    const resetMs=Number(item.resetTimeMs) || 0
    if(resetMs>0 && resetMs<=nowMs) {
      byName.set(winName,{name:winName,used:0,resetsAt:null})
      maxAtMs=Math.max(maxAtMs,Math.min(nowMs,Math.max(sampleAt,resetMs)))
    } else {
      const clamped=Math.max(0,Math.min(1,cp.fraction))
      const used=Math.round((1-clamped)*1000)/10
      byName.set(winName,{name:winName,used,resetsAt:resetMs>0 ? new Date(resetMs).toISOString() : null})
      maxAtMs=Math.max(maxAtMs,sampleAt)
    }
  }
  const windows=ANTIGRAVITY_POOL_WINDOWS.map(n=>byName.get(n)).filter(Boolean)
  if(!windows.length || maxAtMs<=0) return null
  return {
    provider:'antigravity',
    user:targetUser,
    plan:String(plan || '').trim() || 'Google AI Ultra(20x)',
    readAt:new Date(Math.min(nowMs,maxAtMs)).toISOString(),
    windows
  }
}

export function scheduleQuotaRefresh(source,{intervalMs=DEFAULT_QUOTA_REFRESH_INTERVAL_MS,onChange=null}={}) {
  if(typeof onChange==='function' && typeof source?.onChange==='function') {
    source.onChange(onChange)
  }
  const timer=setInterval(()=>{void source.refresh()},intervalMs)
  timer.unref()
  return timer
}

export function watchMagpieQuotas(source,{debounceMs=400,onChange=null}={}) {
  if(typeof onChange==='function' && typeof source?.onChange==='function') {
    source.onChange(onChange)
  }
  const dir=source?.directory
  const agyDir=source?.agyPowertoolsDir
  const hasMagpieDir=Boolean(dir && fs.existsSync(dir))
  const hasAgyDir=Boolean(agyDir && fs.existsSync(agyDir))
  if(!hasMagpieDir && !hasAgyDir) return {close(){}}
  let timer=null
  const watchers=[]
  const trigger=(agyOnly=false)=>{
    if(timer) clearTimeout(timer)
    timer=setTimeout(()=>{
      timer=null
      if(source?.snapCache) source.snapCache={stamp:'',liveRef:null,liveAuth:false,at:0,value:null}
      if(agyOnly) {
        source?.notifyIfChanged?.()
      } else {
        void source.refresh({force:true,liveOnly:true}).catch(()=>{})
      }
    },debounceMs)
    timer.unref?.()
  }
  if(hasMagpieDir) {
    try {
      const w=fs.watch(dir,{persistent:false},(_eventType,filename)=>{
        const name=typeof filename==='string' ? path.basename(filename) : ''
        if(!name || WATCHED_MAGPIE_FILES.has(name)) trigger(false)
      })
      w.on?.('error',()=>{})
      watchers.push(w)
    } catch {}
  }
  if(hasAgyDir) {
    try {
      const w=fs.watch(agyDir,{persistent:false},(_eventType,filename)=>{
        const name=typeof filename==='string' ? path.basename(filename) : ''
        if(!name || WATCHED_AGY_FILES.has(name)) trigger(true)
      })
      w.on?.('error',()=>{})
      watchers.push(w)
    } catch {}
  }
  if(!watchers.length) return {close(){}}
  return {
    close() {
      if(timer) {clearTimeout(timer); timer=null}
      for(const w of watchers) {
        try {w?.close()} catch {}
      }
      watchers.length=0
    }
  }
}

function readBalance(value) {
  const m = typeof value === 'string' && value.match(/^\s*(?:(\$|¥|￥)\s*)?([\d,]+(?:\.\d+)?)\s*(USD|CNY|RMB|credits?|tokens?|neurons?|墨点|元|积分|点)?\s*$/i)
  if (!m || (!m[1] && !m[3])) return null
  const amount = number(Number(m[2].replaceAll(',','')))
  const rawUnit = (m[3] || '').toLowerCase()
  const unit = m[1] === '$' ? 'USD' : m[1] ? 'CNY' : rawUnit==='rmb' || rawUnit==='元' ? 'CNY' :
    rawUnit.startsWith('credit') ? 'credits' : /^[a-z]+$/.test(rawUnit) ? m[3] : m[3]
  return amount === null ? null : {amount,unit}
}

export function normalizeQuotas(sources, date = new Date()) {
  const providers = publicProviders(sources.providers)
  const groups = publicAutoGroups(sources.providers)
  const byProvider = new Map(providers.map(row => [row.id,row]))
  const accounts = new Map()
  function slot(provider,account) {
    const id = accountId(provider,account)
    if (!accounts.has(id)) accounts.set(id,{id,provider,account,windows:new Map(),readAt:null})
    return accounts.get(id)
  }
  function offer(target, window) {
    if (!window) return
    const previous = target.windows.get(window.name)
    if (!previous || epoch(window.provider_read_at) >= epoch(previous.provider_read_at)) target.windows.set(window.name,window)
  }
  function quota(row, account, spans, fallbackAt) {
    const provider = modelId(row?.provider)
    if (!provider) return
    if (provider === 'codex-pool' || (row.balance && !row.user && account?.startsWith('balance '))) account = ''
    const target = slot(provider,typeof account === 'string' ? account : '')
    const at = utc(row.readAt) || utc(fallbackAt)
    if (!target.hasQuota || epoch(at) >= epoch(target.readAt)) {
      target.hasQuota = true
      target.readAt = at
      target.plan = text(row.plan)
      target.until = utc(row.until)
      target.balance = readBalance(row.balance)
      target.health = !row.error && !row.lapsed
      target.rawError = errorText(row.error)
      target.lapsed = row.lapsed === true
      target.names = new Set(asArray(row.windows).map(w => w?.name))
      const batches = asArray(row.windows).flatMap((w,i) => {
        const expires_at_utc = utc(w?.runsOutAt)
        const remaining_amount = number(w?.runsOut)
        const name=text(w?.name)
        return expires_at_utc && remaining_amount > 0 && name ? [{expires_at_utc,remaining_amount,unit:text(w.unit),
          name,pool:poolKind(provider,name,spans?.[i] || {aside:target.windows.get(name)?.pool==='reference'})}] : []
      })
      const signature=b=>JSON.stringify([b.expires_at_utc,b.remaining_amount,b.unit])
      // Magpie mirrors a gift in some total or reference windows.
      const detailed=new Set(batches.filter(b=>b.pool==='extra' || b.pool==='daily').map(signature))
      target.batches=[...new Map(batches.filter(b=>!['primary','reference'].includes(b.pool) || !detailed.has(signature(b)))
        .map(b=>[JSON.stringify([b.name,signature(b)]),b])).values()].sort((a,b)=>a.expires_at_utc.localeCompare(b.expires_at_utc))
    } else if (row.error || row.lapsed) {
      if (row.error) target.rawError = errorText(row.error)
      if (row.lapsed) target.lapsed = true
      target.health = false
    }
    asArray(row.windows).forEach((w,i) => offer(target,windowQuota(provider,w,spans?.[i] || {
      aside:target.windows.get(w?.name)?.pool==='reference'
    },at)))
  }
  const authoritativeLive = sources.liveAuthoritative === true && Array.isArray(sources.live) && sources.live.length > 0
  const aliases = new Map()
  const spansByAccount = new Map()
  for (const [key,entry] of Object.entries(sources.quotas || {})) {
    const slash = key.indexOf('/')
    if (!entry?.quota) continue
    const account = slash >= 0 ? key.slice(slash+1) : entry.quota.user
    const prov = modelId(entry.quota.provider)
    if(prov && typeof account==='string' && entry.spans) {
      spansByAccount.set(JSON.stringify([prov,account.toLowerCase()]),entry.spans)
    }
    if(typeof entry.quota.user==='string' && account) {
      const alias=JSON.stringify([entry.quota.provider,entry.quota.user])
      aliases.set(alias,aliases.has(alias)?null:account)
    }
    if(!authoritativeLive) quota(entry.quota,account,entry.spans,entry.at)
  }
  for (const row of asArray(sources.live)) {
    const prov=modelId(row?.provider)
    const acc=aliases.get(JSON.stringify([row?.provider,row?.alias])) || row?.user
    const accKey=typeof acc==='string' ? acc.toLowerCase() : ''
    const userKey=typeof row?.user==='string' ? row.user.toLowerCase() : ''
    const spans=(prov && (spansByAccount.get(JSON.stringify([prov,accKey])) || spansByAccount.get(JSON.stringify([prov,userKey])))) || null
    quota(row,acc,spans)
  }
  for (const [key, windows] of Object.entries(sources.history || {})) {
    const [provider,account] = key.split('|')
    if (!modelId(provider)) continue
    if (authoritativeLive && !accounts.has(accountId(provider,account || ''))) continue
    const target = slot(provider,account || '')
    for (const [name, readings] of Object.entries(windows || {})) {
      if (!text(name) || !Array.isArray(readings) || (target.hasQuota && !target.names.has(name))) continue
      const existing = target.windows.get(name)
      for (const sample of readings.slice(-4)) {
        const at = utc(sample?.at)
        if (!at || at > date.toISOString()) continue
        const window = existing || windowQuota(provider,{name},null,at)
        const hasScale = window.limit !== null || ['codex','antigravity','antigravity-plugin'].includes(provider)
        offer(target,{...window,used_amount:null,remaining_pct:hasScale ? pct(sample.left) : null,
          provider_read_at:at,resets_at_utc:utc(sample.resetsAt)})
      }
    }
  }
  for (const [key, record] of Object.entries(sources.daily || {})) {
    const [provider,account,name] = key.split('|')
    const at = utc(record?.last?.at), total = number(record?.last?.total), used = number(record?.last?.used)
    if (!modelId(provider) || !text(name) || !at || total === null || used === null) continue
    if (authoritativeLive && !accounts.has(accountId(provider,account || ''))) continue
    const target = slot(provider,account || '')
    if (target.hasQuota && !target.names.has(name)) continue
    const win=windowQuota(provider,{name,limit:total,amount:used,unit:'credits'},record.part ? {aside:true} : null,at)
    const existing=target.windows.get(name)
    offer(target,existing ? {...win,pool:existing.pool,duration_seconds:existing.duration_seconds,
      resets_at_utc:existing.resets_at_utc} : win)
  }
  const collected = +date
  const rows = [...accounts.values()].map(target => {
    const windows = [...target.windows.values()].filter(w => !target.hasQuota || target.names.has(w.name))
    const primary = windows.filter(w => ['primary','daily'].includes(w.pool))
    const balance = target.balance ?? null
    const provider_read_at = target.readAt || (primary.length && primary.every(w=>w.provider_read_at) ?
      primary.map(w=>w.provider_read_at).sort()[0] : null)
    const stale = ts => ts && collected - epoch(ts) > maxAge
    const state = stale(provider_read_at) || primary.some(w=>stale(w.provider_read_at)) ? 'stale' :
      !provider_read_at || epoch(provider_read_at) > collected || primary.some(w=>!w.provider_read_at ||
        epoch(w.provider_read_at) > collected || w.remaining_pct === null || (w.resets_at_utc && epoch(w.resets_at_utc) <= collected)) ||
        (!primary.length && !balance) || target.health === false ? 'unknown' : 'verified'
    return {provider:target.provider,account:target.account,account_id:target.id,name:byProvider.get(target.provider)?.name || target.provider,
      provider_read_at,windows,balance,availability:state,plan:target.plan || null,active_until_utc:target.until || null,
      healthy:target.health === true,expiring_batches:target.batches || [],
      ...(target.rawError && {vendor_error:target.rawError}),
      ...(target.lapsed && {lapsed:true})}
  })
  const present = new Set(rows.map(r=>r.provider))
  for (const p of providers) if (!present.has(p.id)) rows.push({provider:p.id,account:'',account_id:accountId(p.id,''),name:p.name,
    provider_read_at:null,windows:[],balance:null,availability:'unknown',plan:null,active_until_utc:null,healthy:false,expiring_batches:[]})
  return {collected_at:date.toISOString(),provider_read_at:latestProviderReadAt(rows),providers,groups,rows}
}

const HOUR_MS = 3600 * 1000
const DAY_MS = 24 * 3600 * 1000
const STABILITY_WINDOW_HOURS = 168
const TAIL_CHUNK_BYTES = 256 * 1024
const USAGE_NOISE_RE = /alice-acceptance|(?:^|\/)missing-/i

function isUsageNoiseRow(row) {
  return row.agent === 'alice-acceptance' ||
    (typeof row.req === 'string' && USAGE_NOISE_RE.test(row.req)) ||
    (typeof row.model === 'string' && USAGE_NOISE_RE.test(row.model)) ||
    (typeof row.served === 'string' && USAGE_NOISE_RE.test(row.served))
}

function usageRequestId(row) {
  return row.rid || (Number.isInteger(row.route_id) ? 'route:' + row.route_id : null) ||
    (typeof row.response_id === 'string' && row.response_id ? 'response:' + row.response_id : null)
}

function parseUsageLine(line, includeUnattributed = false) {
  if (!line || line.length < 2) return null
  let row
  try { row = JSON.parse(line) } catch { return null }
  if (!row || typeof row !== 'object') return null
  const provider = modelId(row.provider), model = modelId(row.served || row.model)
  if ((!provider || !model) && !(includeUnattributed && row.callerKeyId)) return null
  if (isUsageNoiseRow(row)) return null
  const err = text(row.err)
  return {
    provider,
    model,
    ts: utc(row.t),
    status: row.status,
    rejected: row.rejected === true,
    requestId: usageRequestId(row),
    callerKeyId: row.callerKeyId,
    session: row.session,
    nativeSession: row.native_session,
    account: row.providerAccount,
    input: number(row.in),
    output: number(row.out),
    cacheRead: number(row.cache_read),
    cacheWrite: number(row.cache_write),
    credits: number(row.credits),
    usd: number(row.actualCostUsd ?? row.usd),
    ...(err ? { err } : {})
  }
}

export function parseUsage(content, { includeUnattributed = false } = {}) {
  if (typeof content !== 'string' || !content) return []
  let raw = content
  if (!raw.includes('\n') && !raw.trimStart().startsWith('{') && fs.existsSync(raw)) {
    try { raw = fs.readFileSync(raw, 'utf8') } catch { return [] }
  }
  const out = []
  let start = 0
  while (start <= raw.length) {
    const nl = raw.indexOf('\n', start)
    const line = nl === -1 ? raw.slice(start) : raw.slice(start, nl)
    const parsed = parseUsageLine(line, includeUnattributed)
    if (parsed) out.push(parsed)
    if (nl === -1) break
    start = nl + 1
  }
  return out
}

class CompactCallerRow {
  constructor(callerKeyId, provider, model, tsMs, status, rejected, requestId, nativeSession, account, input, output, cacheRead, cacheWrite, credits, usd, err) {
    this.callerKeyId = callerKeyId
    this.provider = provider
    this.model = model
    this._tsMs = tsMs
    this.status = status
    this.rejected = rejected
    this.requestId = requestId
    this.nativeSession = nativeSession
    this.account = account
    this.input = input
    this.output = output
    this.cacheRead = cacheRead
    this.cacheWrite = cacheWrite
    this.credits = credits
    this.usd = usd
    this.err = err
  }
  get ts() {
    return this._tsMs !== null ? new Date(this._tsMs).toISOString() : null
  }
}

export class UsageTailIndex {
  constructor(filePath) {
    this.filePath = filePath
    this.resetCount = 0
    this.reset()
  }
  reset() {
    this.lastIno = null
    this.lastDev = null
    this.lastOffset = 0
    this.lastSeenSize = 0
    this.lastSeenMtimeMs = 0
    this.linesIngested = 0
    this.todayErrorsByDay = new Map()
    this._errorDayNums = new Map()
    this._maxDayNum = -Infinity
    this._lastDayNum = null
    this._lastDayStr = ''
    this.stabilityBuckets = new Map()
    this._maxStabilityHour = -Infinity
    this._keyList = []
    this._keyToId = new Map()
    this.callerKeyAudit = new Map()
    this.callerRows = []
    Object.defineProperty(this.callerRows, USAGE_INDEX_SYMBOL, {
      value: this,
      enumerable: false,
      configurable: true
    })
    this._internMap = new Map()
    this._modelIdCache = new Map()
  }
  _intern(value) {
    if (typeof value !== 'string' || !value) return value
    let hit = this._internMap.get(value)
    if (hit === undefined) {
      if (this._internMap.size < 4096) {
        this._internMap.set(value, value)
      }
      hit = value
    }
    return hit
  }
  _cachedModelId(value) {
    if (typeof value !== 'string' || !value) return null
    const hit = this._modelIdCache.get(value)
    if (hit !== undefined) return hit
    const valid = modelId(value)
    if (valid && this._modelIdCache.size < 2048) {
      this._modelIdCache.set(valid, valid)
    }
    return valid
  }
  _keyId(key) {
    let id = this._keyToId.get(key)
    if (id === undefined) {
      id = this._keyList.length
      this._keyList.push(key)
      this._keyToId.set(key, id)
    }
    return id
  }
  _dayStr(dayNum, tsMs) {
    if (dayNum === this._lastDayNum) return this._lastDayStr
    const str = shanghaiDayFromMs(tsMs)
    this._lastDayNum = dayNum
    this._lastDayStr = str
    return str
  }
  _ingestLine(line) {
    if (!line || line.length < 2) return
    let row
    try { row = JSON.parse(line) } catch { return }
    if (!row || typeof row !== 'object') return
    const provider = this._cachedModelId(row.provider)
    const model = this._cachedModelId(row.served || row.model)
    const hasCallerKey = Boolean(row.callerKeyId)
    if ((!provider || !model) && !hasCallerKey) return
    if (isUsageNoiseRow(row)) return

    const tsMs = utcMs(row.t)
    const status = row.status
    const rejected = row.rejected === true
    const requestId = usageRequestId(row)
    const rawErr = text(row.err)
    const err = rawErr ? this._intern(rawErr) : undefined
    this.linesIngested++

    if (tsMs !== null) {
      // Index 1: todayErrorsByDay (retain current + previous Asia/Shanghai day only)
      const dayNum = Math.floor((tsMs + SHANGHAI_OFFSET_MS) / DAY_MS)
      if (dayNum > this._maxDayNum) {
        this._maxDayNum = dayNum
        for (const [dStr, dNum] of this._errorDayNums) {
          if (dNum < this._maxDayNum - 1) {
            this._errorDayNums.delete(dStr)
            this.todayErrorsByDay.delete(dStr)
          }
        }
      }
      if (dayNum >= this._maxDayNum - 1 && provider && (status === 429 || (Number.isInteger(status) && status >= 500) || Boolean(err))) {
        const tsIso = new Date(tsMs).toISOString()
        const errRow = {
          provider,
          model,
          ts: tsIso,
          tsMs,
          status,
          requestId,
          ...(err ? { err } : {})
        }
        if (isQuarantineErrorRow(errRow)) {
          const dayStr = this._dayStr(dayNum, tsMs)
          let list = this.todayErrorsByDay.get(dayStr)
          if (!list) {
            list = []
            this.todayErrorsByDay.set(dayStr, list)
            this._errorDayNums.set(dayStr, dayNum)
          }
          list.push(errRow)
        }
      }

      // Index 2: stabilityBuckets (168-hour sliding window + per-route lastAt/lastStatus)
      if (provider && model && !(rejected && status !== 429) && Number.isInteger(status)) {
        const hour = Math.floor(tsMs / HOUR_MS)
        if (hour > this._maxStabilityHour) {
          this._maxStabilityHour = hour
          const minHour = this._maxStabilityHour - STABILITY_WINDOW_HOURS
          for (const h of this.stabilityBuckets.keys()) {
            if (h < minHour) this.stabilityBuckets.delete(h)
          }
        }
        if (hour >= this._maxStabilityHour - STABILITY_WINDOW_HOURS) {
          let bucket = this.stabilityBuckets.get(hour)
          if (!bucket) {
            bucket = { agg: new Map(), minAt: tsMs, maxAt: tsMs, pIds: [], mIds: [], ts: [], st: [] }
            this.stabilityBuckets.set(hour, bucket)
          }
          if (tsMs < bucket.minAt) bucket.minAt = tsMs
          if (tsMs > bucket.maxAt) bucket.maxAt = tsMs
          const pmKey = this._intern(`${provider}/${model}`)
          bucket.pIds.push(this._keyId(provider))
          bucket.mIds.push(this._keyId(pmKey))
          bucket.ts.push(tsMs)
          bucket.st.push(status)
          const ok = status >= 200 && status < 300 ? 1 : 0
          for (const key of [provider, pmKey]) {
            let v = bucket.agg.get(key)
            if (!v) {
              v = { total: 0, success: 0, lastAt: -1, lastStatus: 0 }
              bucket.agg.set(key, v)
            }
            v.total++
            v.success += ok
            if (tsMs >= v.lastAt) {
              v.lastAt = tsMs
              v.lastStatus = status
            }
          }
        }
      }
    }

    // Index 3: callerKeyAudit (full history of all callerKeyId records, including >7d / >14d)
    if (hasCallerKey) {
      const callerKeyId = typeof row.callerKeyId === 'string' ? this._intern(row.callerKeyId) : row.callerKeyId
      const account = typeof row.providerAccount === 'string' && row.providerAccount
        ? this._intern(row.providerAccount)
        : row.providerAccount
      const cr = new CompactCallerRow(
        callerKeyId,
        provider,
        model,
        tsMs,
        status,
        rejected,
        requestId,
        row.native_session,
        account,
        number(row.in),
        number(row.out),
        number(row.cache_read),
        number(row.cache_write),
        number(row.credits),
        number(row.actualCostUsd ?? row.usd),
        err
      )
      this.callerRows.push(cr)
      if (this.callerRows.length > 100000) {
        const dropped = this.callerRows.splice(0, 10000)
        const droppedByKey = new Map()
        for (const oldCr of dropped) {
          droppedByKey.set(oldCr.callerKeyId, (droppedByKey.get(oldCr.callerKeyId) || 0) + 1)
        }
        for (const [kId, cnt] of droppedByKey) {
          const kEntry = this.callerKeyAudit.get(kId)
          if (!kEntry) continue
          kEntry.rows.splice(0, cnt)
          if (kEntry.rows.length === 0) this.callerKeyAudit.delete(kId)
        }
      }
      let entry = this.callerKeyAudit.get(callerKeyId)
      if (!entry) {
        entry = { count: 0, totalTokens: 0, totalUsd: 0, errorCount: 0, rows: [] }
        this.callerKeyAudit.set(callerKeyId, entry)
      }
      entry.rows.push(cr)
      entry.count++
      if (cr.input !== null) entry.totalTokens += cr.input
      if (cr.output !== null) entry.totalTokens += cr.output
      if (cr.usd !== null) entry.totalUsd += cr.usd
      if (cr.err || (Number.isInteger(cr.status) && cr.status >= 400)) entry.errorCount++
    }
  }
  sync() {
    if (!this.filePath) return this.callerRows
    let st
    try {
      st = fs.statSync(this.filePath)
    } catch {
      if (this.lastIno !== null || this.lastOffset > 0 || this.linesIngested > 0) {
        this.reset()
        this.resetCount++
      }
      return this.callerRows
    }
    const rotatedOrTruncated = this.lastIno !== null && (
      st.ino !== this.lastIno ||
      st.dev !== this.lastDev ||
      st.size < this.lastOffset ||
      st.size < this.lastSeenSize
    )
    if (rotatedOrTruncated) {
      this.reset()
      this.resetCount++
    } else if (
      this.lastIno !== null &&
      st.ino === this.lastIno &&
      st.dev === this.lastDev &&
      st.size === this.lastSeenSize &&
      st.mtimeMs === this.lastSeenMtimeMs
    ) {
      return this.callerRows
    }

    this.lastIno = st.ino
    this.lastDev = st.dev
    this.lastSeenMtimeMs = st.mtimeMs
    if (st.size <= this.lastOffset) {
      this.lastSeenSize = st.size
      return this.callerRows
    }

    const fd = fs.openSync(this.filePath, 'r')
    try {
      let readPos = this.lastOffset
      let committedOffset = this.lastOffset
      let carry = Buffer.alloc(0)
      const targetSize = st.size
      const chunkSize = Math.min(TAIL_CHUNK_BYTES, Math.max(4096, targetSize - readPos))
      const chunkBuf = Buffer.allocUnsafe(chunkSize)

      while (readPos < targetSize) {
        const toRead = Math.min(chunkBuf.length, targetSize - readPos)
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, readPos)
        if (bytesRead <= 0) break
        readPos += bytesRead
        const slice = chunkBuf.subarray(0, bytesRead)
        const data = carry.length > 0 ? Buffer.concat([carry, slice]) : slice
        const lastNl = data.lastIndexOf(0x0a)
        if (lastNl === -1) {
          carry = Buffer.from(data)
          continue
        }
        // Only decode bytes strictly up to the last complete '\n' (0x0A) so partial
        // JSON lines or split multi-byte UTF-8 characters are never parsed prematurely.
        const textBlock = data.subarray(0, lastNl).toString('utf8')
        let lineStart = 0
        while (lineStart <= textBlock.length) {
          const nlIdx = textBlock.indexOf('\n', lineStart)
          if (nlIdx === -1) {
            if (lineStart < textBlock.length) this._ingestLine(textBlock.slice(lineStart))
            break
          }
          if (nlIdx > lineStart) this._ingestLine(textBlock.slice(lineStart, nlIdx))
          lineStart = nlIdx + 1
        }
        committedOffset += lastNl + 1
        carry = lastNl + 1 < data.length ? Buffer.from(data.subarray(lastNl + 1)) : Buffer.alloc(0)
      }
      this.lastOffset = committedOffset
      this.lastSeenSize = readPos
    } finally {
      fs.closeSync(fd)
    }
    return this.callerRows
  }
  getErrorsForDay(day) {
    return this.todayErrorsByDay.get(day) || []
  }
  getCallerRows(keyId) {
    return this.callerKeyAudit.get(keyId)?.rows || []
  }
  getStability(now) {
    const stats = new Map()
    const nowMs = Number(now)
    const bounded = Number.isFinite(nowMs)
    const minAt = bounded ? nowMs - week : -Infinity
    const maxAt = bounded ? nowMs : Infinity
    const startHour = bounded ? Math.floor(minAt / HOUR_MS) : -Infinity
    const endHour = bounded ? Math.floor(maxAt / HOUR_MS) : Infinity
    for (const [hour, bucket] of this.stabilityBuckets) {
      if (hour < startHour || hour > endHour) continue
      if (bucket.maxAt < minAt || bucket.minAt > maxAt) continue
      if (bucket.minAt >= minAt && bucket.maxAt <= maxAt) {
        for (const [key, bVal] of bucket.agg) {
          let acc = stats.get(key)
          if (!acc) {
            acc = { total: 0, success: 0, lastStatus: 0, lastAt: 0 }
            stats.set(key, acc)
          }
          acc.total += bVal.total
          acc.success += bVal.success
          if (bVal.lastAt >= acc.lastAt) {
            acc.lastAt = bVal.lastAt
            acc.lastStatus = bVal.lastStatus
          }
        }
      } else {
        const { pIds, mIds, ts, st } = bucket
        for (let i = 0; i < ts.length; i++) {
          const at = ts[i]
          if (at < minAt || at > maxAt) continue
          const status = st[i]
          const ok = status >= 200 && status < 300 ? 1 : 0
          const pKey = this._keyList[pIds[i]]
          const pmKey = this._keyList[mIds[i]]
          for (const key of [pKey, pmKey]) {
            let acc = stats.get(key)
            if (!acc) {
              acc = { total: 0, success: 0, lastStatus: 0, lastAt: 0 }
              stats.set(key, acc)
            }
            acc.total++
            acc.success += ok
            if (at >= acc.lastAt) {
              acc.lastAt = at
              acc.lastStatus = status
            }
          }
        }
      }
    }
    return stats
  }
}

export function stability(usage, now) {
  if (!usage) return new Map()
  if (usage[USAGE_INDEX_SYMBOL]) return usage[USAGE_INDEX_SYMBOL].getStability(now)
  if (usage instanceof UsageTailIndex) return usage.getStability(now)
  const rows = typeof usage === 'string' ? parseUsage(usage) : usage
  if (!Array.isArray(rows) || !rows.length) return new Map()
  const stats = new Map()
  for (const row of rows) {
    if (!row.provider || !row.model || !row.ts) continue
    const at = typeof row._tsMs === 'number' ? row._tsMs : epoch(row.ts)
    if (now - at > week || at > now || (row.rejected && row.status !== 429) || !Number.isInteger(row.status)) continue
    for (const key of [row.provider, `${row.provider}/${row.model}`]) {
      const value = stats.get(key) || { total: 0, success: 0, lastStatus: 0, lastAt: 0 }
      value.total++
      if (row.status >= 200 && row.status < 300) value.success++
      if (at >= value.lastAt) { value.lastAt = at; value.lastStatus = row.status }
      stats.set(key, value)
    }
  }
  return stats
}

const defaultMagpieDir=path.join(os.homedir(),'.config','magpie')

export function gatewayOrigin(magpieDir, customUrl = '') {
  const override = String(customUrl || process.env.MAGPIE_URL || '').trim().replace(/\/+$/, '')
  if (/^https?:\/\//i.test(override)) return override
  let addr='127.0.0.1:3425'
  const gw=json(magpieDir,'gateway.json',null)
  if(typeof gw?.addr==='string' && /^127\.0\.0\.1:\d+$/.test(gw.addr)) addr=gw.addr
  return `http://${addr}`
}

async function fetchGatewayQuotas(magpieDir, customUrl = '') {
  const res=await fetch(`${gatewayOrigin(magpieDir, customUrl)}/v1/magpie/quotas`,{signal:AbortSignal.timeout(4000)})
  if(!res.ok) throw new Error('gateway_http_'+res.status)
  const body=await res.json()
  const arr=Array.isArray(body) ? body : body?.data
  if(!Array.isArray(arr)) throw new Error('invalid_gateway_quotas')
  return arr
}

export class MagpieSource {
  constructor(directory=defaultMagpieDir, binary=magpieBinary, options={}) {
    this.directory=directory
    this.binary=binary
    this.magpieEnabled=options.magpieEnabled!==false && process.env.AGENT_CONSOLE_MAGPIE_ENABLED!=='0'
    this.gatewayUrl=typeof options.gatewayUrl==='string' ? options.gatewayUrl.trim() : ''
    const defaultRuntime=directory===defaultMagpieDir && binary===magpieBinary && !isAgyProbeSuppressedEnv(process.env)
    this.useGatewayHttp=this.magpieEnabled && (options.useGatewayHttp ?? defaultRuntime)
    this.agyPowertoolsDir=options.agyPowertoolsDir!==undefined ? options.agyPowertoolsDir : (defaultRuntime ? defaultAgyPowertoolsDir : null)
    this.agyBinary=options.agyBinary!==undefined ? options.agyBinary : (defaultRuntime ? defaultAgyBinary : null)
    this.agyAccount=typeof options.agyAccount==='string' && options.agyAccount.trim()
      ? options.agyAccount.trim()
      : (defaultRuntime ? (process.env.AGENT_CONSOLE_AGY_ACCOUNT || '') : '')
    this.agyPlan=typeof options.agyPlan==='string' && options.agyPlan.trim() ? options.agyPlan.trim() : 'Google AI Ultra(20x)'
    this.agyProxy=options.agyProxy || null
    this.agyHomeDir=typeof options.agyHomeDir==='string' && options.agyHomeDir.trim() ? options.agyHomeDir.trim() : null
    this.allowProbeInCi=options.allowProbeInCi===true
    this.directProvider=options.directProvider || null
    this.agyCliQuota=null
    this.agyCliBackoffStepsMs=Array.isArray(options.agyCliBackoffStepsMs) && options.agyCliBackoffStepsMs.length
      ? options.agyCliBackoffStepsMs.map(v=>Math.max(0,Number(v) || 0))
      : DEFAULT_AGY_CLI_BACKOFF_STEPS_MS
    this.agyCliFailCount=0
    this.agyCliRetryAfter=0
    this.agyCliPending=null
    this.nowFn=typeof options.nowFn==='function' ? options.nowFn : ()=>Date.now()
    this.liveThrottleMs=Number.isFinite(options.liveThrottleMs) ? Math.max(0,options.liveThrottleMs) : DEFAULT_LIVE_THROTTLE_MS
    this.probeIntervalMs=Number.isFinite(options.probeIntervalMs) ? Math.max(0,options.probeIntervalMs) : DEFAULT_PROBE_INTERVAL_MS
    this.live=[]
    this.liveAuthoritative=false
    this.liveUpdatedAt=0
    this.probes={}
    this.refreshAfter=0
    this.probeAfter=0
    this.lastFingerprint=''
    this.listeners=new Set()
    this.jsonCache=new Map()
    this.agyJsonCache=new Map()
    this.snapCache={stamp:'',liveRef:null,liveAuth:false,at:0,value:null}
    this.authHintsCache={at:0,value:null}
    this.usageTail=null
  }
  resolveAgyAccount() {
    if(this.agyAccount) return this.agyAccount
    if(!this.agyPowertoolsDir) return ''
    const timeline=this.readCachedExternalJson(this.agyPowertoolsDir,'account-timeline.json',[])
    if(Array.isArray(timeline)) {
      const latest=[...timeline].reverse().map(x=>typeof x?.email==='string' ? x.email.trim() : '').find(Boolean)
      if(latest) return latest
    }
    return ''
  }
  readCachedExternalJson(dir, file, fallback={}) {
    if(!dir) return fallback
    const key=`${dir}/${file}`
    const full=path.join(dir,file)
    try {
      const s=fs.statSync(full)
      const hit=this.agyJsonCache.get(key)
      if(hit && hit.mtimeMs===s.mtimeMs && hit.size===s.size) return hit.data
      const data=JSON.parse(fs.readFileSync(full,'utf8'))
      this.agyJsonCache.set(key,{mtimeMs:s.mtimeMs,size:s.size,data})
      return data
    } catch {
      this.agyJsonCache.delete(key)
      return fallback
    }
  }
  async fetchAgyCliQuota({force=false,nowMs=this.nowFn()}={}) {
    if(!force && nowMs<this.agyCliRetryAfter) return null
    if(this.agyCliPending) return this.agyCliPending
    const recordFailure=()=>{
      const stepIdx=Math.min(this.agyCliFailCount,this.agyCliBackoffStepsMs.length-1)
      const delayMs=this.agyCliBackoffStepsMs[stepIdx] ?? 60_000
      this.agyCliFailCount++
      const baseMs=Number.isFinite(nowMs) ? nowMs : this.nowFn()
      this.agyCliRetryAfter=baseMs+delayMs
      return null
    }
    if(!this.allowProbeInCi && isAgyProbeSuppressedEnv(process.env)) return null
    if(!this.agyBinary || !fs.existsSync(this.agyBinary)) return recordFailure()
    const homeDir=this.agyHomeDir || os.homedir()
    if(!hasLocalAgyAuthStore(homeDir,process.platform,process.env)) return recordFailure()
    const acct=this.resolveAgyAccount()
    if(!acct) return recordFailure()
    const run=(async()=>{
      try {
        const wrapped=wrapAgyCommandNoBrowser(this.agyBinary,['-p','/usage','--output-format','json'])
        const {stdout}=await exec(wrapped.command,wrapped.args,{
          timeout:8000,maxBuffer:2*1024*1024,
          env:{
            ...process.env,
            ...buildNoBrowserAgyEnv({homeDir,proxy:this.agyProxy})
          }
        })
        const parsed=parseAgyCliUsageOutput(stdout,{account:acct,plan:this.agyPlan,readAt:new Date(this.nowFn()).toISOString()})
        if(parsed) {
          this.agyCliQuota=parsed
          this.agyCliFailCount=0
          this.agyCliRetryAfter=0
          return parsed
        }
        return recordFailure()
      } catch {
        return recordFailure()
      } finally {
        this.agyCliPending=null
      }
    })()
    this.agyCliPending=run
    return run
  }
  currentLocalAntigravityQuota(nowMs=Date.now()) {
    const acct=this.resolveAgyAccount()
    const ideRow=this.agyPowertoolsDir
      ? readAgyPowertoolsQuota(this.agyPowertoolsDir,{account:acct,plan:this.agyPlan,nowMs})
      : null
    const cliRow=this.agyCliQuota
    if(ideRow && cliRow) {
      return epoch(cliRow.readAt)>=epoch(ideRow.readAt) ? cliRow : ideRow
    }
    return cliRow || ideRow || null
  }
  onChange(fn) {
    if(typeof fn!=='function') return ()=>{}
    this.listeners.add(fn)
    return ()=>{this.listeners.delete(fn)}
  }
  computeFingerprint() {
    try {
      const snap=this.publicSnapshot()
      // Deliberately exclude volatile timestamps (provider_read_at / readAt / probe_at / collected_at)
      // so unchanged quota values never trigger spurious quotas_updated broadcasts or cache invalidations.
      const core={
        providers:(snap.providers || []).map(p=>[p.id,p.off===true,p.models?.length || 0]),
        rows:(snap.rows || []).map(r=>[
          r.provider,r.account_id,r.plan,r.availability,r.healthy===true,r.needs_relogin===true,
          r.balance?.amount ?? null,r.balance?.unit ?? null,
          (r.windows || []).map(w=>[
            w.name,
            w.remaining_pct,
            w.resets_at_utc ? Math.round(epoch(w.resets_at_utc)/60000) : null
          ])
        ])
      }
      return {
        fingerprint:createHash('sha1').update(JSON.stringify(core)).digest('hex').slice(0,16),
        provider_read_at:snap.provider_read_at
      }
    } catch {
      return {fingerprint:'',provider_read_at:null}
    }
  }
  notifyIfChanged() {
    const {fingerprint,provider_read_at}=this.computeFingerprint()
    if(!fingerprint || fingerprint===this.lastFingerprint) return false
    const hadPrevious=Boolean(this.lastFingerprint)
    this.lastFingerprint=fingerprint
    if(!hadPrevious && this.listeners.size===0) return false
    const payload={fingerprint,provider_read_at,ts:new Date().toISOString()}
    for(const fn of this.listeners) {
      try {fn(payload)} catch {}
    }
    return true
  }
  readCachedJson(file, fallback={}) {
    const full=path.join(this.directory,file)
    try {
      const s=fs.statSync(full)
      const hit=this.jsonCache.get(file)
      if(hit && hit.mtimeMs===s.mtimeMs && hit.size===s.size) return hit.data
      const data=JSON.parse(fs.readFileSync(full,'utf8'))
      this.jsonCache.set(file,{mtimeMs:s.mtimeMs,size:s.size,data})
      return data
    } catch {
      this.jsonCache.delete(file)
      return fallback
    }
  }
  async fetchLiveQuotas(provider=null) {
    if(!this.magpieEnabled) return []
    if(this.useGatewayHttp) {
      if(provider) {
        await exec(this.binary,['quota','refresh',provider,'--json'],{
          timeout:25000,maxBuffer:4*1024*1024,
          env:{...process.env,PATH:`/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`}
        }).catch(()=>{})
      }
      try {
        return await fetchGatewayQuotas(this.directory, this.gatewayUrl)
      } catch {}
    }
    const args=provider ? ['quota','refresh',provider,'--json'] : ['quota','--json']
    const {stdout}=await exec(this.binary,args,{
      timeout:35000,maxBuffer:8*1024*1024,
      env:{...process.env,PATH:`/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`}
    })
    const data=JSON.parse(stdout)
    return Array.isArray(data) ? data : null
  }
  async refresh({force=false,provider=null,liveOnly=false}={}) {
    if (provider && typeof provider==='string' && /^[\w-]+$/.test(provider)) {
      const [magpieRes,probeRes]=await Promise.allSettled([
        this.fetchLiveQuotas(provider),
        probeProviders(this.directory,{onlyProvider:provider}),
        ...(provider==='antigravity' ? [this.fetchAgyCliQuota({force:true,nowMs:this.nowFn()})] : [])
      ])
      if(magpieRes.status==='fulfilled' && Array.isArray(magpieRes.value)) {
        if(this.useGatewayHttp) {
          this.live=magpieRes.value
          this.liveAuthoritative=magpieRes.value.length>0
          this.liveUpdatedAt=Date.now()
        } else {
          this.live=[...this.live.filter(r=>r?.provider!==provider),...magpieRes.value]
        }
      }
      if(probeRes.status==='fulfilled' && probeRes.value) {
        this.probes={...this.probes,...probeRes.value}
      }
      this.snapCache={stamp:'',liveRef:null,liveAuth:false,at:0,value:null}
      this.notifyIfChanged()
      return
    }
    if (this.pending) return this.pending
    const nowMs=this.nowFn()
    if (!force && nowMs < this.refreshAfter) return
    this.refreshAfter=nowMs+this.liveThrottleMs
    const runProbes=!liveOnly && (force || nowMs>=this.probeAfter)
    if(runProbes) this.probeAfter=nowMs+this.probeIntervalMs
    const tasks=[
      this.fetchLiveQuotas().then(data=>{
        if(Array.isArray(data)) {
          this.live=data
          this.liveAuthoritative=data.length>0
          this.liveUpdatedAt=this.nowFn()
        }
      })
    ]
    if(runProbes) {
      tasks.push(probeProviders(this.directory).then(res=>{if(res) this.probes={...this.probes,...res}}))
    }
    const agyDue=Boolean(this.agyBinary) && (
      force || (nowMs>=this.agyCliRetryAfter && (runProbes || !this.agyCliQuota))
    )
    if(!liveOnly && agyDue) {
      tasks.push(this.fetchAgyCliQuota({force,nowMs}))
    }
    this.pending=Promise.allSettled(tasks).finally(()=>{
      this.pending=null
      this.snapCache={stamp:'',liveRef:null,liveAuth:false,at:0,value:null}
      this.notifyIfChanged()
    })
    return this.pending
  }
  snapshot() {
    const files=['providers.json','quotas.json','quota-history.json','credits-daily.json']
    const loaded=files.map(f=>this.readCachedJson(f))
    if(this.agyPowertoolsDir) {
      this.readCachedExternalJson(this.agyPowertoolsDir,'account-timeline.json',[])
      this.readCachedExternalJson(this.agyPowertoolsDir,'quota-samples.json',[])
    }
    const agyStamp=this.agyPowertoolsDir
      ? ['account-timeline.json','quota-samples.json'].map(f=>{
          const c=this.agyJsonCache.get(`${this.agyPowertoolsDir}/${f}`)
          return c ? `${c.mtimeMs}:${c.size}` : '0:0'
        }).join('|')
      : ''
    const stamp=[
      ...files.map(f=>{
        const c=this.jsonCache.get(f)
        return c ? `${c.mtimeMs}:${c.size}` : '0:0'
      }),
      agyStamp,
      this.agyCliQuota?.readAt || ''
    ].join('|')
    const nowMs=Date.now()
    if(this.snapCache.value && this.snapCache.stamp===stamp && this.snapCache.liveRef===this.live &&
       this.snapCache.liveAuth===this.liveAuthoritative && nowMs-this.snapCache.at<1500) {
      return this.snapCache.value
    }
    const agyLocal=this.currentLocalAntigravityQuota(nowMs)
    let provInput=loaded[0]
    let liveInput=this.live
    if(agyLocal) {
      const provArr=Array.isArray(provInput?.providers) ? provInput.providers : []
      if(!provArr.some(p=>p?.id==='antigravity')) {
        provInput={...provInput,providers:[...provArr,{id:'antigravity',name:'Antigravity',models:[]}]}
      }
      const agyUserLower=String(agyLocal.user || '').toLowerCase()
      liveInput=[
        ...asArray(this.live).filter(r=>{
          if(r?.provider!=='antigravity') return true
          if(String(r?.user || r?.alias || '').toLowerCase()===agyUserLower) return false
          if(r?.error && (!Array.isArray(r?.windows) || !r.windows.length)) return false
          return true
        }),
        agyLocal
      ]
    }
    const directCfg=typeof this.directProvider==='function' ? this.directProvider() : this.directProvider
    if(directCfg?.enabled) {
      const provArr=Array.isArray(provInput?.providers) ? provInput.providers : []
      if(!provArr.some(p=>p?.id==='direct')) {
        provInput={...provInput,providers:[...provArr,{id:'direct',name:'OpenAI 兼容直连',models:directCfg.models || [directCfg.model]}]}
      }
      const directLiveRow={
        provider:'direct',
        user:'api-key',
        plan:'Direct API',
        readAt:new Date(nowMs).toISOString(),
        windows:[{name:'24 hours',used:0,limit:100}]
      }
      liveInput=[...asArray(liveInput).filter(r=>r?.provider!=='direct'),directLiveRow]
    }
    const val=normalizeQuotas({
      providers:provInput,
      quotas:loaded[1],
      history:loaded[2],
      daily:loaded[3],
      live:liveInput,
      liveAuthoritative:this.liveAuthoritative
    })
    this.snapCache={stamp,liveRef:this.live,liveAuth:this.liveAuthoritative,at:nowMs,value:val}
    return val
  }
  _ensureUsageTail() {
    const file=path.join(this.directory,'usage.jsonl')
    if(!this.usageTail || this.usageTail.filePath!==file) {
      this.usageTail=new UsageTailIndex(file)
    }
    return this.usageTail
  }
  usage() {
    return this._ensureUsageTail().sync()
  }
  usageIndex() {
    const tail=this._ensureUsageTail()
    tail.sync()
    return tail
  }
  usageErrorsForDay(day=shanghaiDayFromMs(this.nowFn())) {
    return this.usageIndex().getErrorsForDay(day)
  }
  usageStability(now=this.nowFn()) {
    return this.usageIndex().getStability(now)
  }
  usageForCallerKey(keyId) {
    return this.usageIndex().getCallerRows(keyId)
  }
  publicSnapshot(policy=loadQuotaPolicy()) {
    const {rows,providers,...snapshot}=this.snapshot()
    const hidden=new Set(policy.hiddenProviders || ['antigravity-plugin'])
    const enrichedProviders=providers.filter(p=>!hidden.has(p.id)).map(p=>
      p.id==='antigravity' ? {...p,models:[...ANTIGRAVITY_BOARD_MODELS]} : p)
    const nowMs=Date.now()
    if(!this.authHintsCache.value || nowMs-this.authHintsCache.at>=5000) {
      this.authHintsCache={at:nowMs,value:readLocalAuthHints(this.directory)}
    }
    const authHints=this.authHintsCache.value
    const byProvMeta=new Map(providers.map(p=>[p.id,p]))
    const boardRows=rows.map(orig=>{
      const r=orig.provider==='antigravity'
        ? {...orig,windows:compactAntigravityWindows(orig.windows)}
        : {...orig}
      const provMeta=byProvMeta.get(r.provider)
      if(provMeta?.off===true) r.provider_off=true
      const probe=this.probes[r.provider]
      const hint=authHints.get(r.provider)
      const vendorDiag=translateVendorError(r.provider,r.vendor_error)
      const reloginCmd=reloginCommandFor(r.provider)

      // 1. Live API probe enrichment (DeepSeek real-time balance, API-key models liveness, Cloudflare verify)
      if(probe) {
        if(typeof probe.models_count==='number') r.models_count=probe.models_count
        if(probe.balance) {
          r.balance=probe.balance
          r.provider_read_at=probe.probe_at
          r.availability='verified'
          r.healthy=probe.api_ok
        } else if(probe.api_ok && r.availability!=='verified') {
          r.provider_read_at=r.provider_read_at || probe.probe_at
          r.availability='verified'
          r.api_verified=true
          r.healthy=true
        }
        if(probe.status_note) r.status_note=probe.status_note
        if(probe.needs_relogin) r.needs_relogin=true
      }

      // 2. Grok & plugin-authenticated providers without numeric window denominator on board
      if(r.provider==='grok' && r.provider_read_at && r.windows.length && r.availability==='unknown') {
        const rawGrok=(this.live || []).find(x=>x?.provider==='grok')
        const usedPct=pct(rawGrok?.windows?.[0]?.used)
        if(usedPct!==null) {
          r.windows=r.windows.map((w,idx)=>idx===0?{...w,remaining_pct:100-usedPct}:w)
        }
        r.availability='verified'
        r.healthy=true
      } else if(hint?.plugin_authenticated && r.availability==='unknown' && !r.vendor_error && !r.needs_relogin) {
        r.api_verified=true
        r.status_note=r.status_note || '登录凭证有效（厂商未公开数字余量接口）'
      }

      // 3. Vendor error & expired auth / plan diagnostics
      if(vendorDiag) {
        r.status_note=vendorDiag.note
        if(vendorDiag.needs_relogin) r.needs_relogin=true
        if(vendorDiag.expired_plan) r.expired_plan=true
      }
      if(r.lapsed) {
        r.needs_relogin=true
        r.status_note=r.status_note || '登录态已失效，请重新登录'
      }
      if(hint?.needs_relogin && (r.availability!=='verified' || !r.healthy)) {
        r.needs_relogin=true
        r.status_note=r.status_note || hint.status_note
      }
      if(r.needs_relogin && reloginCmd) r.relogin_cmd=reloginCmd
      return r
    })
    // Account names (emails) are shown on the board for the read-only owner; credentials never leave Magpie.
    // Filter expired/invalid non-paid rows & expired gift batches from live quota board views.
    const ranked=rankRows(boardRows,policy,nowMs).map(({account,vendor_error,...row})=>({
      ...row,
      expiring_batches:pruneExpiredBatches(row.expiring_batches,nowMs),
      account:text(account) || null
    }))
    const activeRows=ranked.filter(row=>!isExpiredOrInvalidQuotaRow(row,policy,nowMs))
    return {
      ...snapshot,
      providers:enrichedProviders,
      provider_read_at:latestProviderReadAt(boardRows.filter(row=>!hidden.has(row.provider))),
      rows:activeRows,
      filtered_expired_count:ranked.length-activeRows.length
    }
  }
}
