import {defaultPolicy,loadQuotaPolicy} from './quota-policy.mjs'

export const tierGroups=defaultPolicy.tierGroups
export const hiddenProviders=new Set(defaultPolicy.hiddenProviders)

export function classify(row,policy=loadQuotaPolicy()) {
  const plan=(row.plan || '').toLowerCase(), p=row.provider
  const paid=policy.paidOrder || defaultPolicy.paidOrder
  const retired=new Set(policy.retiredProviders || defaultPolicy.retiredProviders)
  const cash=new Set(policy.cashProviders || defaultPolicy.cashProviders)
  const freeRank=policy.freeRank || defaultPolicy.freeRank
  const trialRank=policy.trialRank || defaultPolicy.trialRank

  if(p==='antigravity') {
    const isEmptyPlaceholder=!row.account && !row.plan && !(row.windows && row.windows.length) && row.healthy===false && row.availability==='unknown'
    if(isEmptyPlaceholder) {
      return {group:'unknown',rank:9,label:'未接入额度'}
    }
    const ultraAccounts=(paid.antigravityUltra?.accounts || []).map(x=>String(x).toLowerCase())
    const accLower=String(row.account || '').toLowerCase()
    const isUltra=Boolean(paid.antigravityUltra) && (
      /ultra/i.test(plan) || ultraAccounts.some(u=>accLower===u || accLower.startsWith(u+'@'))
    )
    if(isUltra) {
      return {
        group:'paid',
        rank:paid.antigravityUltra.rank ?? 0,
        label:paid.antigravityUltra.label || 'Google AI Ultra(20x)'
      }
    }
    return {group:'paid',rank:paid.antigravityPro?.rank ?? 1,label:paid.antigravityPro?.label || 'Google AI Pro'}
  }
  if(p==='codex' && ['plus','pro','team','business','enterprise'].includes(plan)) {
    const label=plan==='pro'
      ? (paid.codexPlus?.proLabel || 'ChatGPT Pro')
      : (plan==='team' || plan==='business')
        ? (paid.codexPlus?.businessLabel || 'ChatGPT Business')
        : plan==='enterprise'
          ? 'ChatGPT Enterprise'
          : (paid.codexPlus?.label || 'ChatGPT Plus')
    return {
      group:'paid',
      rank:paid.codexPlus?.rank ?? 1,
      label
    }
  }
  if(p==='codex-pool') {
    return {group:'paid',rank:paid.codexPool?.rank ?? 2,label:paid.codexPool?.label || 'ChatGPT Plus · 共享池'}
  }
  if(retired.has(p)) return {group:'unknown',rank:9,label:row.plan || '已停用'}
  if(trialRank[p]!==undefined || /体验|trial|lite/.test(plan)) {
    return {group:'trial',rank:trialRank[p] ?? 5,label:row.plan || '体验版'}
  }
  if(freeRank[p]!==undefined || plan==='free' || /free/.test(plan)) {
    const label=p==='qoder' ? '个人免费版' : (row.plan || 'Free')
    return {group:'free',rank:freeRank[p] ?? 8,label}
  }
  if(p==='direct') {
    return {group:'cash',rank:0,label:'API 直连'}
  }
  if(cash.has(p) || row.balance) return {group:'cash',rank:p==='deepseek'?0:5,label:'按量计费'}
  return {group:'unknown',rank:9,label:row.plan || '未接入额度'}
}

export function level(row) {
  if(row.availability==='unknown') return 'unknown'
  const pools=row.windows.filter(w=>['primary','daily'].includes(w.pool) && w.remaining_pct!==null)
  if(pools.length) {
    const min=Math.min(...pools.map(w=>w.remaining_pct))
    return min>=50?'ample':min>=20?'tight':'critical'
  }
  if(row.balance && Number.isFinite(row.balance.amount)) {
    if(row.balance.amount<=0) return 'critical'
    if(row.balance.unit==='USD') return row.balance.amount<5?'critical':row.balance.amount<10?'tight':'ample'
    return 'ample'
  }
  return 'unknown'
}

const remaining=row=>{
  const pools=row.windows.filter(w=>w.remaining_pct!==null)
  return pools.length ? Math.min(...pools.map(w=>w.remaining_pct)) : row.balance?.amount ?? (row.api_verified ? 0.5 : -1)
}

const EXPIRING_WINDOW_MS=7*24*3600000
const FAR_FUTURE_MS=Date.parse('9000-01-01T00:00:00Z')

export function expiryInfo(row,nowMs=Date.now()) {
  if(row.tier_group==='paid') return {state:null,urgency:9,at:Infinity}
  let earliestExpired=Infinity, earliestSoon=Infinity
  if(row.expired_plan===true) earliestExpired=Math.min(earliestExpired,nowMs)
  if(row.active_until_utc) {
    const u=Date.parse(row.active_until_utc)
    if(Number.isFinite(u) && u<FAR_FUTURE_MS) {
      if(u<=nowMs) earliestExpired=Math.min(earliestExpired,u)
      else if(u-nowMs<=EXPIRING_WINDOW_MS) earliestSoon=Math.min(earliestSoon,u)
    }
  }
  for(const b of (row.expiring_batches || [])) {
    const t=Date.parse(b.expires_at_utc)
    if(!Number.isFinite(t)) continue
    if(t<=nowMs) earliestExpired=Math.min(earliestExpired,t)
    else if((b.remaining_amount ?? 0)>0 && t-nowMs<=EXPIRING_WINDOW_MS) earliestSoon=Math.min(earliestSoon,t)
  }
  if(Number.isFinite(earliestExpired)) return {state:'expired',urgency:1,at:earliestExpired}
  if(Number.isFinite(earliestSoon)) return {state:'expiring',urgency:2,at:earliestSoon}
  return {state:null,urgency:9,at:Infinity}
}

export function isExpiredOrInvalidQuotaRow(row,policy=loadQuotaPolicy(),nowMs=Date.now()) {
  if(!row || typeof row!=='object') return true
  const wins=Array.isArray(row.windows) ? row.windows : []
  if(row.provider_off===true && !(row.balance?.amount>0) && !wins.length) return true
  if(row.expiry_state==='expired' || row.expired_plan===true) return true
  if(row.active_until_utc) {
    const until=Date.parse(row.active_until_utc)
    if(Number.isFinite(until) && until<FAR_FUTURE_MS && until<=nowMs) return true
  }
  if(row.provider==='antigravity' && row.healthy===false && row.availability==='unknown' && !wins.length && !row.needs_relogin) {
    return true
  }
  if(row.provider==='direct' && row.healthy!==false && row.availability==='verified') return false
  if(row.tier_group==='paid') return false
  if(row.healthy===false) return true
  if(row.needs_relogin===true && row.availability!=='verified') return true
  const retired=new Set(policy?.retiredProviders || defaultPolicy.retiredProviders)
  if(retired.has(row.provider)) return true
  if(row.balance && Number.isFinite(row.balance.amount) && row.balance.amount<=0 &&
     !wins.some(w=>typeof w?.remaining_pct==='number' && w.remaining_pct>0)) {
    return true
  }
  const pctWins=wins.filter(w=>typeof w?.remaining_pct==='number')
  if(pctWins.length>0 && pctWins.every(w=>w.remaining_pct<=0) &&
     !wins.some(w=>Boolean(w?.resets_at_utc) || (typeof w?.duration_seconds==='number' && w.duration_seconds>0)) &&
     !(row.balance?.amount>0)) {
    return true
  }
  if(row.models_count===0 && !row.balance && !wins.length) return true
  return false
}

export function pruneExpiredBatches(batches,nowMs=Date.now()) {
  if(!Array.isArray(batches) || !batches.length) return []
  return batches.filter(b=>{
    if(!b?.expires_at_utc) return true
    const t=Date.parse(b.expires_at_utc)
    return !Number.isFinite(t) || t>nowMs
  })
}

export function rankRows(rows,policy=loadQuotaPolicy(),nowMs=Date.now()) {
  const groups=policy.tierGroups || tierGroups
  const groupIndex=Object.fromEntries(groups.map((g,i)=>[g.id,i]))
  const hidden=new Set(policy.hiddenProviders || defaultPolicy.hiddenProviders)
  return rows.filter(row=>!hidden.has(row.provider))
    .map(row=>{
      const t=classify(row,policy)
      const enriched={...row,tier_group:t.group,tier_rank:t.rank,tier_label:t.label,level:level(row)}
      const exp=expiryInfo(enriched,nowMs)
      return {
        ...enriched,
        expiry_state:exp.state,
        expiry_at_utc:Number.isFinite(exp.at) ? new Date(exp.at).toISOString() : null,
        _expUrgency:exp.urgency,
        _expAt:exp.at
      }
    })
    .sort((a,b)=>{
      const aPaid=a.tier_group==='paid'?0:1, bPaid=b.tier_group==='paid'?0:1
      if(aPaid!==bPaid) return aPaid-bPaid
      if(aPaid===0) return a.tier_rank-b.tier_rank || remaining(b)-remaining(a)
      if(a._expUrgency!==b._expUrgency) return a._expUrgency-b._expUrgency
      if(a._expUrgency<9 && a._expAt!==b._expAt) return a._expAt-b._expAt
      return (groupIndex[a.tier_group]??99)-(groupIndex[b.tier_group]??99) ||
        a.tier_rank-b.tier_rank ||
        ({verified:0,stale:1,unknown:2}[a.availability]??3)-({verified:0,stale:1,unknown:2}[b.availability]??3) ||
        remaining(b)-remaining(a)
    })
    .map(({_expUrgency,_expAt,...row})=>row)
}
