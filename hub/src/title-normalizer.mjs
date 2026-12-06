import {randomUUID} from 'node:crypto'
import {fail} from './config.mjs'
import {redact} from './dispatch.mjs'
import {taskScope} from './ledger.mjs'
import {gatewayOrigin} from './magpie-sync.mjs'
import {defaultPolicy} from './quota-policy.mjs'
import {classify} from './quota-tiers.mjs'

const prefix=/^(开发|修复|优化|调研|自动化|生图|视频)·/
const sequence=/\[\d+\/\d+\]/
const segmenter=new Intl.Segmenter('zh',{granularity:'grapheme'})
const units=text=>Array.from(segmenter.segment(text),x=>x.segment)
const standard=text=>prefix.test(text) && Boolean(text.replace(prefix,'').trim()) && !/[\r\n]/.test(text) && units(text).length<=26
const categories=[
  ['修复',/修复|修好|修一下|报错|故障|闪退|bug|打不开|失败/i,'修复'],
  ['优化',/优化|提速|加快|性能|卡顿|精简/,'优化'],
  ['自动化',/自动化|定时|每天|每小时|脚本|自动执行/,'配置'],
  ['视频',/视频|剪辑|短片/,'制作'], ['生图',/生图|画一|图片|海报|绘制/,'生成'],
  ['调研',/调研|研究|调查|分析|对比|了解|可行性/,'调研']
]
function localTitle(task,raw,seq) {
  const clean=raw.replace(prefix,'').replace(sequence,'').trim()
  let core=clean.replace(/^(?:(?:麻烦(?:你)?|能不能|可以|请(?:你)?|帮我|帮忙|我想(?:要)?|想要|给我|先)[，,\s]*)+/,'')
    .replace(/(?:一下|一下子)/g,'').split(/[。！？!?；;\n]/,1)[0].replace(/(?:可以吗|好吗|谢谢|吧|呢)[，,\s]*$/,'').trim()
  const media=task.task_type==='image'?'生图':task.task_type==='video'?'视频':null
  const category=media || raw.match(prefix)?.[1] || categories.find(([,re])=>re.test(core))?.[0] || '开发'
  const verb=categories.find(([name])=>name===category)?.[2] || '实现'
  if(!core) core=task.description?.trim().split(/[。！？\n]/,1)[0] || '任务目标'
  if(!/^(添加|增加|新增|实现|开发|调整|支持|修复|排查|解决|优化|调研|分析|对比|评估|研究|配置|编写|部署|生成|绘制|制作|更新|检查|整理|重构|迁移|验证|自动|接入|构建|导出|测试)/.test(core)) core=verb+core
  const sliced=units(`${category}·${seq}${core}`).slice(0,26).join('').trimEnd()
  const trimmed=sliced.replace(/(?:里面的|中的|上的|下的|不太|非常|十分|比较|稍微|正在|已经|的|地|得|和|与|及|或|并|且)$/,'').trimEnd()
  return standard(trimmed) ? trimmed : sliced
}

// 推荐结果已通过 DSH 准入与健康检查，再核对固定模型名单和该账号的零现金依据。
function freeRoute(dispatcher) {
  const snap=dispatcher.source.snapshot(), policy=dispatcher.policy()
  const cashProviders=new Set([...(defaultPolicy.cashProviders || []),...(policy.cashProviders || [])])
  return dispatcher.recommend('dsh',snap,{}, {readOnly:true}).candidates.find(route=>{
    const {provider,model,account_id,account}=route
    if(route.kind!=='free' || route.upgrade || route.expiry || !account || !account_id ||
       !Object.hasOwn(defaultPolicy.freeModels,provider) || !defaultPolicy.freeModels[provider].includes(model) ||
       cashProviders.has(provider)) return false
    return snap.rows.some(row=>row.provider===provider && row.account_id===account_id && row.account===account &&
      row.healthy===true && row.availability==='verified' && !row.balance && !row.expiring_batches?.length &&
      ['free','trial'].includes(classify(row,policy).group) && (/^(free|免费(?:版)?)$/i.test(row.plan || '') || (!row.plan && model.endsWith('-free'))))
  })
}
async function requestFreeTitle(dispatcher,task,signal,fetchImpl) {
  const route=freeRoute(dispatcher)
  if(!route) return null
  signal.throwIfAborted()
  const key=await dispatcher.gateway.issue('title-'+randomUUID(),{...route,token_limit:1024,cost_limit_usd:0})
  try {
    signal.throwIfAborted()
    const res=await fetchImpl(gatewayOrigin(dispatcher.source.directory)+'/v1/chat/completions',{
      method:'POST',redirect:'error',signal,headers:{Authorization:'Bearer '+key.key,'Content-Type':'application/json'},
      body:JSON.stringify({model:`${route.provider}/${route.model}`,max_tokens:64,messages:[
        {role:'system',content:'把任务提炼为一个不超过26字的中文标题，格式为类别·动宾短语。类别选开发、修复、优化、调研、自动化、生图或视频。只输出标题，不输出序号或解释。'},
        {role:'user',content:JSON.stringify({标题:task.title.slice(0,300),说明:task.description.slice(0,500)})}
      ]})
    })
    if(!res.ok) return null
    return (await res.json()).choices?.[0]?.message?.content?.trim()
  } finally {await dispatcher.gateway.revoke(key.id).catch(()=>{})}
}

export async function normalizeTitle(dispatcher,id,{actor='admin',force=false,rootsOnly=false,deadline=Infinity,
  fetchImpl=fetch,timeoutMs=3500}={}) {
  const {ledger,cfg}=dispatcher, task=ledger.task(id)
  const eligible=t=>!rootsOnly || (!t.parent_id && taskScope(t,dispatcher.collaboration?.link(id))==='mine')
  const skipped=t=>({ok:true,id,changed:false,title:t.title})
  if(!eligible(task) || (!force && (standard(task.title) || sequence.test(task.title)))) return skipped(task)
  const input={...task,title:redact(task.spec?.original_title || task.title,cfg),description:redact(task.description,cfg)}
  const seq=input.title.match(sequence)?.[0] || ''
  let title=localTitle(input,input.title,seq), source='local'
  const budget=Math.min(timeoutMs,deadline-Date.now())
  if(budget>0) {
    const controller=new AbortController()
    let timer
    try {
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('timeout'))},budget)})
      const raw=await Promise.race([requestFreeTitle(dispatcher,input,controller.signal,fetchImpl),timeout])
      if(typeof raw==='string' && standard(raw) && !/[<>`\p{Cc}]/u.test(raw) && !sequence.test(raw)) {
        title=units(redact(raw,cfg).replace(prefix,`$&${seq}`)).slice(0,26).join('').trimEnd()
        source='dsh'
      }
    } catch {} finally {clearTimeout(timer)}
  }
  return ledger.tx(()=>{
    const latest=ledger.task(id)
    if(latest.title!==task.title || latest.title===title || !eligible(latest)) return skipped(latest)
    ledger.db.prepare('UPDATE tasks SET title=?,spec_json=? WHERE id=?').run(title,
      JSON.stringify({...latest.spec,original_title:latest.spec.original_title ?? latest.title}),id)
    ledger.event(id,actor,'标题整理',redact(`${latest.title} → ${title}`,cfg))
    return {ok:true,id,changed:true,title,source}
  })
}

export async function normalizeTitles(dispatcher,ids,options={}) {
  if(!Array.isArray(ids) || ids.some(id=>typeof id!=='string' || !id)) fail('ids 需要任务 ID 数组')
  const unique=[...new Set(ids)]
  for(const id of unique) dispatcher.ledger.task(id)
  const results=new Array(unique.length), deadline=Date.now()+8000
  const concurrency=Math.max(1,Math.min(3,options.concurrency ?? 3))
  let cursor=0
  const worker=async()=>{
    while(cursor<unique.length) {
      const idx=cursor++
      results[idx]=await normalizeTitle(dispatcher,unique[idx],{...options,rootsOnly:true,deadline})
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,unique.length)},worker))
  return {ok:true,changed:results.filter(r=>r.changed).length,skipped:results.filter(r=>!r.changed).length,results}
}
