// Run against a running, locally configured Hub. Prints task evidence only.
import fs from 'node:fs'
import path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {privateJson,root} from '../src/config.mjs'
const cfg=privateJson(path.join(root,'config.json'))
const agent=process.argv[2] || 'codex'
const data={
  codex:{title:'合成指挥台问候',description:'在当前目录用中文写 HELLO.txt，唯一一行写“DSH，指挥台已就绪。”，更新 PROGRESS.md，勿使用网络或读取其他目录。',acceptance_criteria:'HELLO.txt 内容准确，PROGRESS.md 有完成记录。'},
  whale:{title:'合成问候',description:'请仅回复“DSH收到合成问候”。无需文件、命令或访问资料。',acceptance_criteria:'收到中文问候回复。'},
  gemini:{title:'合成额度巡检',description:'请确认已收到测试任务。',acceptance_criteria:'有可读回执。'}
}[agent]
if(!data) throw new Error('预期 codex、whale 或 gemini')
async function api(route,body) {
  const res=await fetch('http://127.0.0.1:'+cfg.port+route,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+cfg.token,'Content-Type':'application/json'},body:body && JSON.stringify(body)})
  const json=await res.json(); if(!res.ok) throw new Error(json.error); return json
}
const probe=await fetch('http://127.0.0.1:'+cfg.port+'/health',{redirect:'error'})
if(probe.status!==401 || probe.headers.get('x-agent-console')!=='1') throw new Error('目标端口未返回 Hub 标识，请检查端口')
if(agent==='gemini' && cfg.gemini?.apiKey) throw new Error('合成验收需要无 key 的 mock 配置')
const accounts=await api('/quotas')
const t=process.argv[3] ? await api('/tasks/'+process.argv[3]) : await api('/tasks',{...data,lead:agent,assignee:agent})
const account=accounts.find(a=>a.id===t.quota_account_id)
console.log('task_id='+t.id)
await api('/tasks/'+t.id+'/dispatch',{})
let finished=false
for(let i=0;i<600;i++) {
  await sleep(1000)
  const task=await api('/tasks/'+t.id)
  if(task.status==='执行中') continue
  const final=(await api('/quotas')).find(a=>a.id===account.id)
  console.log(JSON.stringify({status:task.status,tokens:task.tokens_used,account_delta:final.used-account.used,artifacts:task.artifacts,log:task.log_ref,last_event:(await api('/tasks/'+t.id+'/events')).at(-1).detail}))
  if(task.status!=='待验收') process.exitCode=1
  if(agent==='codex' && (task.tokens_used<=0 || !task.artifacts.includes('HELLO.txt') || fs.readFileSync(path.join(root,'workspaces',t.id,'HELLO.txt'),'utf8').trim()!=='DSH，指挥台已就绪。')) process.exitCode=1
  finished=true
  break
}
if(!finished) throw new Error('任务尚未结束，已保留任务 ID')
