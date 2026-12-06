import fs from 'node:fs'
import path from 'node:path'
import {stability} from './magpie-sync.mjs'
import {dshBudget} from './config.mjs'
import {agyModels} from './adapters/agy.mjs'
import {classify} from './quota-tiers.mjs'
import {defaultPolicy,loadQuotaPolicy} from './quota-policy.mjs'

const ratio = s => s?.total ? s.success/s.total : 0

function eligibleCodexFreeAccount(directory,account) {
  if (!directory) return false
  try {
    const settings=JSON.parse(fs.readFileSync(path.join(directory,'settings.json'),'utf8'))
    const logins=JSON.parse(fs.readFileSync(path.join(directory,'logins.json'),'utf8'))
    const matches=logins.filter(row=>row.agent==='codex' && row.user?.toLowerCase()===account.toLowerCase())
    if (matches.length!==1) return false
    const login=matches[0]
    return login.on===true && login.plan==='free' && typeof login.id==='string' &&
      (settings.codexAutoReset===undefined || Array.isArray(settings.codexAutoReset)) &&
      ![login.id,login.user].some(id=>settings.codexAutoReset?.includes(id) || settings.codexAutoResetOnly?.[id])
  } catch {return false}
}

function scopedWindows(role,route,row) {
  if (route.provider==='codex') return row.windows.filter(w=>w.name!=='Image generation')
  if (route.provider==='antigravity') {
    const pattern=role==='claude' ? /^Claude\b/i :
      /^Gemini\s*(?:·|4\b|3\b)/i
    const matched=row.windows.filter(w=>pattern.test(w.name))
    return matched.length ? matched : row.windows
  }
  return row.windows
}

function validAccountScope(route) {
  if (route.provider==='codex-pool' && route.account==='') return true
  return Boolean(route.account && /^[^,\s!][^,\r\n]*$/.test(route.account) && !/(?:^|\/)\*/.test(route.account))
}

function providerRankFor(provider,row,policy) {
  const t=classify(row,policy)
  if(t.group==='free') return policy.freeRank?.[provider] ?? t.rank ?? 50
  if(t.group==='trial') return (policy.trialRank?.[provider] ?? t.rank ?? 50) + 20
  return t.rank ?? 50
}

export function rankRoutes(snapshot,usage,{role='dsh',admissions=[],guards={},authorization={},date=new Date(),freeBudget=dshBudget(),policy=loadQuotaPolicy()}={}) {
  const traces=[], candidates=[], confirmations=[]
  const disabled=new Set(policy.disabledRoutingProviders || defaultPolicy.disabledRoutingProviders)
  const stopPct=policy.thresholds?.shortWindowStopPct ?? 20
  const upgradeMinPct=policy.thresholds?.upgradeMinPct ?? 50
  const defaultCapUsd=policy.thresholds?.balanceSingleRunMaxUsd ?? 2
  const confirmBelowUsd=policy.thresholds?.balanceConfirmBelowUsd ?? 5
  const roleSelections=role==='dsh'
    ? (policy.dshRoleModels || Object.entries(policy.freeModels || defaultPolicy.freeModels)
        .flatMap(([provider,models])=>models.map(model=>({provider,model,kind:'free'}))))
    : (policy.roleModels?.[role] || defaultPolicy.roleModels[role] || [])

  const health=stability(usage,+date)
  const stats=(provider,model)=>health.get(`${provider}/${model}`) || health.get(provider)
  const coolingDown=s=>Boolean(s && (s.lastStatus===429 || (s.lastStatus>=502 && s.lastStatus<=504)) && +date-s.lastAt<=10*60000)
  const unhealthy=s=>(s?.total>=5 && ratio(s)<0.30) || coolingDown(s)
  const trace=(priority,route,rule)=>traces.push({priority,provider:route.provider,model:route.model,account_id:route.account_id,rule})
  const reject=(route,priority,rule)=>{trace(priority,route,rule);return false}
  const verified=(route,row,windows)=>{
    if (route.kind==='agy') {
      if (!agyModels[role]?.includes(route.model) || guards.agyCli!==true) return reject(route,1,'NOT_ALLOWED')
      const localMode=policy.agyGate?.mode==='local'
      const fallbackMode=policy.agyGate?.mode==='magpie-fallback-local'
      const windowExhausted=windows.some(w=>
        ['primary','daily'].includes(w.pool) &&
        (w.remaining_pct===null || w.remaining_pct<=0 || (w.resets_at_utc && Date.parse(w.resets_at_utc)<=+date))
      ) || windows.some(w=>
        (w.pool==='daily' || (w.duration_seconds!==null && w.duration_seconds<=24*3600)) &&
        (w.remaining_pct===null || w.remaining_pct<stopPct)
      )
      // Even an unverified snapshot entry must preserve a known exhausted
      // window as a hard protection stop. Fallback may only cover missing
      // or unverified quota data when no exhaustion is reported.
      if (fallbackMode && windowExhausted) return reject(route,3,'WINDOW_PROTECTION')
      const magpieUnverified=row.availability!=='verified' || !validAccountScope(route) || windows.length===0
      // Prefer verified Magpie windows when available. Fall back to local CLI
      // checks only in explicit local mode, or in magpie-fallback-local when
      // Magpie cannot verify usable windows and no exhaustion is reported.
      if (localMode || (fallbackMode && magpieUnverified)) {
        trace(1,route,localMode?'LOCAL_CLI_GATE':'MAGPIE_SNAPSHOT_UNVERIFIED')
        const magpieSideUnverified=fallbackMode && (row.availability==='unknown' || row.availability==='stale')
        if ((!row.healthy && !magpieSideUnverified) || unhealthy(stats(route.provider,route.model)) || unhealthy(health.get(route.provider)) ||
            !admissions.includes(`${role}:${route.provider}`)) return reject(route,2,'ADMISSION_OR_HEALTH_FAILED')
        trace(2,route,'ADMITTED_AND_HEALTHY')
        trace(3,route,localMode?'LOCAL_GATE_NO_WINDOWS':'MAGPIE_FALLBACK_LOCAL')
        return true
      }
      if (row.availability!=='verified') return reject(route,1,row.availability==='stale'?'STALE_QUOTA':'UNKNOWN_QUOTA')
      if (!validAccountScope(route)) return reject(route,1,'UNVERIFIED_ACCOUNT_SCOPE')
    } else {
      const p=snapshot.providers.find(v=>v.id===route.provider)
      if (!p || p.off || !p.models.includes(route.model) || disabled.has(route.provider)) return reject(route,1,'NOT_ALLOWED')
      if (row.availability!=='verified') return reject(route,1,row.availability==='stale'?'STALE_QUOTA':'UNKNOWN_QUOTA')
      if (route.kind==='balance') {
        if (row.balance?.unit!=='USD' || !Number.isFinite(row.balance.amount) || row.balance.amount<=0) return reject(route,1,'UNKNOWN_QUOTA')
        if (row.balance.amount<confirmBelowUsd && authorization.confirmBalance!==true) {
          confirmations.push({provider:route.provider,model:route.model,reason:'BALANCE_BELOW_5_USD'})
          return reject(route,1,'BALANCE_CONFIRMATION_REQUIRED')
        }
        route.cost_limit_usd=authorization.confirmedCostUsd ?? defaultCapUsd
        if (!Number.isFinite(route.cost_limit_usd) || route.cost_limit_usd<=0 || row.balance.amount<route.cost_limit_usd) return reject(route,1,'INSUFFICIENT_BALANCE')
      }
      if (!['free','codex-free'].includes(route.kind) && guards.hardCost!==true) return reject(route,1,'UNVERIFIED_GATEWAY_COST')
      if (route.kind==='subscription' && (!['plus','pro','team','business','enterprise'].includes(row.plan?.toLowerCase()) || guards.noOverage!==true || guards.noReset!==true)) {
        return reject(route,1,'UNVERIFIED_CODEX_OVERAGE_OR_RESET_GUARD')
      }
      if (route.kind==='codex-free' && (row.plan?.toLowerCase()!=='free' || !eligibleCodexFreeAccount(guards.directory,route.account))) {
        return reject(route,1,'UNVERIFIED_CODEX_OVERAGE_OR_RESET_GUARD')
      }
      if (!validAccountScope(route)) return reject(route,1,'UNVERIFIED_ACCOUNT_SCOPE')
    }
    trace(1,route,'VERIFIED_ALLOWLIST_AND_QUOTA')
    if (!row.healthy || !admissions.includes(`${role}:${route.provider}`) || unhealthy(stats(route.provider,route.model)) ||
        unhealthy(health.get(route.provider)) || (row.active_until_utc && Date.parse(row.active_until_utc)<=+date)) {
      return reject(route,2,'ADMISSION_OR_HEALTH_FAILED')
    }
    trace(2,route,'ADMITTED_AND_HEALTHY')
    const active=windows.filter(w=>['primary','daily'].includes(w.pool))
    const short=windows.filter(w=>w.pool==='daily' || (w.duration_seconds!==null && w.duration_seconds<=24*3600))
    if (active.some(w=>w.remaining_pct===null || w.remaining_pct<=0 || (w.resets_at_utc && Date.parse(w.resets_at_utc)<=+date)) ||
        short.some(w=>w.remaining_pct===null || w.remaining_pct<stopPct)) {
      return reject(route,3,'WINDOW_PROTECTION')
    }
    if (!windows.length && route.kind!=='balance') return reject(route,3,'NO_VERIFIABLE_WINDOW')
    trace(3,route,windows.length?'WINDOWS_VERIFIED':'BALANCE_GUARD_NO_UPGRADE')
    return true
  }
  const verifiedAutoGroup=(route)=>{
    const groups=Array.isArray(snapshot.groups) ? snapshot.groups : []
    const slug='auto-'+String(route.model || '').toLowerCase().replace(/[^a-z0-9]+/g,'-')
    const explicitGroup=groups.find(g=>g.model===route.model || g.id===slug)
    if (explicitGroup?.disabled) return reject(route,1,'NOT_ALLOWED')
    const memberProviders=new Set()
    if (explicitGroup?.members?.length) {
      for (const mem of explicitGroup.members) {
        const slash=mem.indexOf('/')
        if (slash<=0) continue
        const mp=mem.slice(0,slash), mm=mem.slice(slash+1)
        if (mp==='group') continue
        const p=snapshot.providers.find(v=>v.id===mp)
        if (p && !p.off && !disabled.has(p.id) && p.models.includes(mm)) memberProviders.add(mp)
      }
    }
    for (const p of (snapshot.providers || [])) {
      if (!p.off && !disabled.has(p.id) && p.models.includes(route.model)) memberProviders.add(p.id)
    }
    const codexGateMode=policy.codexGate?.mode || 'magpie'
    const localCodexGate=role==='codex' && codexGateMode==='local' && guards.codexCli===true
    const fallbackCodexGate=role==='codex' && codexGateMode==='magpie-fallback-local' && guards.codexCli===true
    const codexExplicitlyOff=disabled.has('codex') || (snapshot.providers || []).some(p=>p.id==='codex' && p.off)
    const fallbackWithoutCatalog=fallbackCodexGate && !codexExplicitlyOff && (snapshot.providers || []).length===0
    if (!memberProviders.size && !fallbackWithoutCatalog) return reject(route,1,'NOT_ALLOWED')
    if (guards.hardCost!==true) return reject(route,1,'UNVERIFIED_GATEWAY_COST')
    const isAdmitted=admissions.includes(`${role}:auto`) || [...memberProviders].some(mp=>admissions.includes(`${role}:${mp}`))
    const paidPlans=new Set(['plus','pro','team','business','enterprise'])
    if (localCodexGate && memberProviders.has('codex') && isAdmitted &&
        !unhealthy(stats('codex',route.model)) && !unhealthy(health.get('codex')) &&
        snapshot.rows.some(r=>r.provider==='codex')) {
      trace(1,route,'LOCAL_CLI_GATE')
      trace(3,route,'LOCAL_GATE_NO_WINDOWS')
      return true
    }
    const backingRows=(snapshot.rows || []).filter(r=>{
      if (!memberProviders.has(r.provider)) return false
      if (r.provider==='codex') {
        const pl=String(r.plan || '').toLowerCase()
        return paidPlans.has(pl) || (pl==='free' && eligibleCodexFreeAccount(guards.directory,r.account))
      }
      return true
    })
    const readyRows=backingRows.filter(r=>{
      if (r.availability!=='verified' || !r.healthy) return false
      if (r.active_until_utc && Date.parse(r.active_until_utc)<=+date) return false
      if (unhealthy(stats(r.provider,route.model)) || unhealthy(health.get(r.provider))) return false
      const wins=scopedWindows(role,{...route,provider:r.provider},r)
      const active=wins.filter(w=>['primary','daily'].includes(w.pool))
      if (active.length) {
        return active.every(w=>w.remaining_pct!==null && w.remaining_pct>0 && (!w.resets_at_utc || Date.parse(w.resets_at_utc)>+date))
      }
      if (r.balance?.unit==='USD' && Number.isFinite(r.balance.amount) && r.balance.amount>0) {
        const cap=Number.isFinite(route.cost_limit_usd) && route.cost_limit_usd>0 ? route.cost_limit_usd : defaultCapUsd
        return r.balance.amount>=cap && (r.balance.amount>=confirmBelowUsd || authorization.confirmBalance===true)
      }
      return false
    })
    if (!readyRows.length) {
      const memberRows=(snapshot.rows || []).filter(r=>memberProviders.has(r.provider) || (fallbackWithoutCatalog && r.provider==='codex'))
      const rowHasExhaustedWindow=r=>{
        const wins=scopedWindows(role,{...route,provider:r.provider},r)
        const active=wins.filter(w=>['primary','daily'].includes(w.pool))
        const short=wins.filter(w=>w.pool==='daily' || (w.duration_seconds!==null && w.duration_seconds<=24*3600))
        return active.some(w=>w.remaining_pct===null || w.remaining_pct<=0 || (w.resets_at_utc && Date.parse(w.resets_at_utc)<=+date)) ||
          short.some(w=>w.remaining_pct===null || w.remaining_pct<stopPct)
      }
      if (fallbackCodexGate && (backingRows.some(rowHasExhaustedWindow) || memberRows.some(rowHasExhaustedWindow))) {
        return reject(route,3,'WINDOW_PROTECTION')
      }
      const verifiedRows=backingRows.filter(r=>r.availability==='verified')
      const verifiedHealthBlocked=verifiedRows.length>0 && verifiedRows.every(r=>!r.healthy || unhealthy(stats(r.provider,route.model)) || unhealthy(health.get(r.provider)))
      if (fallbackCodexGate && !verifiedHealthBlocked && !verifiedRows.length) {
        if (!isAdmitted || unhealthy(stats('codex',route.model)) || unhealthy(health.get('codex'))) {
          return reject(route,2,'ADMISSION_OR_HEALTH_FAILED')
        }
        trace(1,route,'MAGPIE_SNAPSHOT_UNVERIFIED')
        trace(2,route,'ADMITTED_AND_HEALTHY')
        trace(3,route,'MAGPIE_FALLBACK_LOCAL')
        return true
      }
      if (backingRows.some(r=>r.availability==='stale')) return reject(route,1,'STALE_QUOTA')
      if (!backingRows.some(r=>r.availability==='verified')) return reject(route,1,'UNKNOWN_QUOTA')
      if (!isAdmitted || verifiedHealthBlocked) {
        return reject(route,2,'ADMISSION_OR_HEALTH_FAILED')
      }
      return reject(route,3,'WINDOW_PROTECTION')
    }
    trace(1,route,'VERIFIED_ALLOWLIST_AND_QUOTA')
    if (!isAdmitted) return reject(route,2,'ADMISSION_OR_HEALTH_FAILED')
    trace(2,route,'ADMITTED_AND_HEALTHY')
    trace(3,route,'MAGPIE_AUTO_GROUP_DELEGATED')
    return true
  }
  for (const selection of roleSelections) {
    const {provider,model}=selection
    if (selection.kind==='auto-group') {
      const route={token_limit:600000,cost_limit_usd:defaultCapUsd,...selection,account_id:'auto',account:'',
        quality:0,stability:1,expiry:null,policyRank:0}
      if (!verifiedAutoGroup(route)) continue
      trace(4,route,'ROLE_BASELINE')
      candidates.push(route)
      continue
    }
    for (const row of snapshot.rows.filter(r=>r.provider===provider)) {
      const windows=scopedWindows(role,selection,row)
      const route={token_limit:20000,cost_limit_usd:defaultCapUsd,...selection,account_id:row.account_id,account:row.account,
        quality:0,stability:ratio(stats(provider,model)),expiry:null,policyRank:providerRankFor(provider,row,policy)}
      if (route.kind==='free') Object.assign(route,freeBudget)
      if (!verified(route,row,windows)) continue
      route.quality=role==='dsh' ? (!/deepseek|glm/i.test(model) ? 1 : 0) :
        role==='codex' ? (route.kind==='balance' ? 0 : route.kind==='subscription' ? 1 : 2) :
        (route.tier ?? 1)
      trace(4,route,route.upgrade?'UPGRADE_CANDIDATE':'ROLE_BASELINE')
      if (role==='dsh' && windows.length) {
        route.expiry=(row.expiring_batches || []).filter(b=>Date.parse(b.expires_at_utc)>+date).map(b=>b.expires_at_utc).sort()[0] || null
        if (route.expiry) trace(5,route,'EARLIEST_ACTIVE_BATCH')
      }
      if (route.upgrade) {
        const localHour=Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',hour:'2-digit',hourCycle:'h23'}).format(date))
        const weekly=windows.find(w=>w.duration_seconds===7*86400)
        const resetIn=Date.parse(weekly?.resets_at_utc)-+date
        if (row.availability!=='verified' || !windows.length || !windows.every(w=>w.remaining_pct!==null && w.remaining_pct>=upgradeMinPct) ||
            !(localHour>=16 || (resetIn>0 && resetIn<=72*3600000))) {
          reject(route,5,'UPGRADE_NOT_ELIGIBLE');continue
        }
        if (role==='codex') route.effort='xhigh'
        trace(5,route,'SUBSCRIPTION_UPGRADE')
      }
      candidates.push(route)
    }
  }
  candidates.sort((a,b)=>a.quality-b.quality || (role==='codex' ?
    Number(Boolean(b.upgrade))-Number(Boolean(a.upgrade)) :
    (a.expiry || '9999').localeCompare(b.expiry || '9999') || b.stability-a.stability || a.policyRank-b.policyRank) ||
    `${a.provider}/${a.model}/${a.account_id}`.localeCompare(`${b.provider}/${b.model}/${b.account_id}`))
  const blocked=traces.some(t=>['STALE_QUOTA','UNKNOWN_QUOTA','BALANCE_CONFIRMATION_REQUIRED','UNVERIFIED_GATEWAY_COST',
    'UNVERIFIED_ACCOUNT_SCOPE','UNVERIFIED_CODEX_OVERAGE_OR_RESET_GUARD'].includes(t.rule))
  return {candidates,traces,confirmations,code:candidates.length?null:!confirmations.length && traces.some(t=>t.rule==='WINDOW_PROTECTION')?'BLOCKED_WINDOW_PROTECTION':blocked?'BLOCKED_UNVERIFIED_QUOTA':'BLOCKED_NO_ALLOWED_ROUTE'}
}
