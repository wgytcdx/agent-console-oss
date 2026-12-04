import fs from 'node:fs'
import https from 'node:https'
import http from 'node:http'
import path from 'node:path'

const readJson=(file,fallback=null)=>{
  try {return JSON.parse(fs.readFileSync(file,'utf8'))} catch {return fallback}
}

function requestJson(urlStr,{headers={},insecureTLS=false,timeoutMs=6500}={}) {
  return new Promise(resolve=>{
    let u
    try {u=new URL(urlStr)} catch {return resolve({status:0,error:'invalid_url'})}
    const lib=u.protocol==='https:' ? https : http
    const req=lib.request(u,{
      method:'GET',
      headers:{Accept:'application/json',...headers},
      timeout:timeoutMs,
      ...(u.protocol==='https:' && insecureTLS ? {rejectUnauthorized:false} : {})
    },res=>{
      let raw=''
      res.setEncoding('utf8')
      res.on('data',chunk=>{if(raw.length<262144) raw+=chunk})
      res.on('end',()=>{
        let body=null
        try {body=JSON.parse(raw)} catch {}
        resolve({status:res.statusCode || 0,body})
      })
    })
    req.on('timeout',()=>{req.destroy(); resolve({status:0,error:'timeout'})})
    req.on('error',err=>resolve({status:0,error:err.code || 'network_error'}))
    req.end()
  })
}

const pluginLoginProviders=new Set([
  'workbuddy','workbuddy-ai','raccoon','agnes','agnes-code','atomcode','joycode',
  'doubao-work','opencode-zen-free','zcode','qoder','zed','grok','mimo-app',
  'minimax-code','codearts','intern-inkstone','cloudflare-workers-ai','our-free-model','aws-quick'
])

export function reloginCommandFor(provider) {
  if(provider==='antigravity' || provider==='codex') return `magpie accounts add ${provider}`
  if(pluginLoginProviders.has(provider)) return `magpie plugin login ${provider}`
  return null
}

async function probeApiKeyProvider(p,nowIso) {
  const id=p.id, key=typeof p.key==='string' ? p.key.trim() : ''
  if(!key) return null
  const auth={Authorization:`Bearer ${key}`}
  const offSuffix=p.off===true ? '（Magpie 中当前已设为停用）' : ''

  if(id==='deepseek' || p.preset==='deepseek') {
    const res=await requestJson('https://api.deepseek.com/user/balance',{headers:auth})
    if(res.status===200 && Array.isArray(res.body?.balance_infos)) {
      const info=res.body.balance_infos.find(b=>b.currency==='CNY') || res.body.balance_infos[0]
      const amt=Number(info?.total_balance)
      return {
        provider:id,
        probe_at:nowIso,
        api_ok:res.body.is_available!==false,
        balance:Number.isFinite(amt) ? {amount:amt,unit:info?.currency || 'CNY'} : null,
        needs_relogin:false,
        status_note:`API 实时核验通过${offSuffix}`
      }
    }
    if(res.status===401 || res.status===403) {
      return {provider:id,probe_at:nowIso,api_ok:false,needs_relogin:true,status_note:'DeepSeek API Key 已失效，请更换密钥'}
    }
  }

  if(id==='cloudflare-workers-ai-2') {
    const res=await requestJson('https://api.cloudflare.com/client/v4/user/tokens/verify',{headers:auth})
    if(res.status===200 && res.body?.result?.status==='active') {
      return {
        provider:id,
        probe_at:nowIso,
        api_ok:true,
        needs_relogin:false,
        status_note:`Cloudflare API Token 有效 (active)${offSuffix}`
      }
    }
    if(res.status===401 || res.status===403 || res.body?.result?.status==='expired') {
      return {provider:id,probe_at:nowIso,api_ok:false,needs_relogin:true,status_note:'Cloudflare Token 已失效或过期，请更新'}
    }
  }

  const base=typeof p.chat==='string' ? p.chat.replace(/\/+$/,'') : ''
  if(!base) return null
  const modelsUrl=base.endsWith('/models') ? base : `${base}/models`
  const res=await requestJson(modelsUrl,{headers:auth,insecureTLS:p.insecureTLS===true})
  if(res.status>=200 && res.status<300) {
    const cnt=Array.isArray(res.body?.data) ? res.body.data.length : null
    const extra=id==='siliconflow' ? '官方已下线余额接口，请在硅基流动控制台查看代金券/余额'
      : id==='qwen-cn' ? '百炼按量计费无单 Key 余额接口'
      : id==='cloudbase' ? '本地网关在线'
      : '官方未开放单 Key 余额查询接口'
    return {
      provider:id,
      probe_at:nowIso,
      api_ok:true,
      models_count:cnt,
      needs_relogin:false,
      status_note:`API 密钥有效${cnt!==null ? `（${cnt} 模型可用）` : ''} · ${extra}${offSuffix}`
    }
  }
  if(res.status===401 || res.status===403) {
    return {
      provider:id,
      probe_at:nowIso,
      api_ok:false,
      needs_relogin:true,
      status_note:`API 密钥被拒绝 (HTTP ${res.status})，请更新密钥或重新授权`
    }
  }
  return {
    provider:id,
    probe_at:nowIso,
    api_ok:false,
    needs_relogin:false,
    status_note:res.error==='timeout' ? '接口探测超时，网络或远端网关较慢' : `接口暂不可达 (${res.error || 'HTTP '+res.status})`
  }
}

export function readLocalAuthHints(magpieDir) {
  const hints=new Map()
  const alerts=readJson(path.join(magpieDir,'signin-alerts.json'),{}) || {}
  for(const key of Object.keys(alerts)) {
    const [provider,,state]=key.split('|')
    if(provider && state==='gone') {
      hints.set(provider,{
        needs_relogin:true,
        relogin_cmd:reloginCommandFor(provider),
        status_note:'登录凭证已过期或失效，请重新登录'
      })
    }
  }
  const pluginAuth=readJson(path.join(magpieDir,'plugin-auth.json'),{}) || {}
  for(const [rawKey,val] of Object.entries(pluginAuth)) {
    const provider=rawKey.split('#')[0]
    if(!provider || !val || typeof val!=='object') continue
    if(!hints.has(provider)) {
      hints.set(provider,{
        plugin_authenticated:true,
        relogin_cmd:reloginCommandFor(provider)
      })
    }
  }
  return hints
}

export function translateVendorError(provider,rawError) {
  if(!rawError || typeof rawError!=='string') return null
  const e=rawError.trim()
  if(/token was refused|sign in again|unauthorized|invalid.*key|401/i.test(e)) {
    return {needs_relogin:true,expired_plan:false,note:'登录令牌已被拒绝，请重新登录并更新凭证'}
  }
  if(/重新打开控制台并启用/.test(e)) {
    return {needs_relogin:true,expired_plan:false,note:e}
  }
  if(/has ended|expired|no GLM Coding Plan/i.test(e)) {
    return {needs_relogin:false,expired_plan:true,note:'体验计划已到期结束或当前账号无有效套餐'}
  }
  if(/retired its balance query/i.test(e)) {
    return {needs_relogin:false,expired_plan:false,note:'官方已下线余额查询接口，请在网页控制台查看余额'}
  }
  if(/no models for this account|No plan/i.test(e)) {
    return {needs_relogin:false,expired_plan:false,note:'当前账号正常，但未开通托管模型套餐'}
  }
  return {needs_relogin:false,expired_plan:false,note:e.slice(0,120)}
}

export async function probeProviders(magpieDir,{onlyProvider=null}={}) {
  const provFile=readJson(path.join(magpieDir,'providers.json'),{})
  const list=Array.isArray(provFile?.providers) ? provFile.providers : []
  const nowIso=new Date().toISOString()
  const skipByDefault=new Set(['codex-pool','zhipu','zhipu-2'])
  const targets=list.filter(p=>{
    if(!p?.id || !p.key) return false
    if(onlyProvider) return p.id===onlyProvider
    return !skipByDefault.has(p.id)
  })
  const results=await Promise.all(targets.map(p=>probeApiKeyProvider(p,nowIso)))
  const out={}
  for(const r of results) if(r?.provider) out[r.provider]=r
  return out
}
