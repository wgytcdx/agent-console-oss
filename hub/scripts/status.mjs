import {setTimeout as sleep} from 'node:timers/promises'
import {configure} from '../src/config.mjs'

const cfg=configure(), wait=process.argv.includes('--wait'), base='http://127.0.0.1:'+cfg.port
let failure
for(let i=0;i<(wait ? 25 : 1);i++) {
  try {
    const options={redirect:'error',signal:AbortSignal.timeout(3000)}
    const probe=await fetch(base+'/health',options)
    await probe.body?.cancel()
    if(probe.status!==401 || probe.headers.get('x-agent-console')!=='1') throw new Error('端口上的服务未返回 Hub 标识')
    const res=await fetch(base+'/health',{...options,headers:{Authorization:'Bearer '+cfg.token}})
    if(!res.ok) throw new Error('健康接口 HTTP '+res.status)
    const result=await res.json()
    if(!result.components?.hub) throw new Error('Hub 探活失败')
    console.log(JSON.stringify(result)); failure=null;break
  } catch(e) {
    failure=e
    if(wait) await sleep(400)
  }
}
if(failure){console.error('Hub 无法就绪：'+failure.message);process.exitCode=1}
