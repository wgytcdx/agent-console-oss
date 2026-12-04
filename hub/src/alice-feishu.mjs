import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {privateJson} from './config.mjs'
import {isAliceBrowserOnlySpec} from './external-assets.mjs'

// Remote collaborative agent runs asynchronously. Feishu identifiers and local transcript paths come
// from private configuration or environment variables.
const feishu='https://open.feishu.cn/open-apis'
export const defaults={
  chat:process.env.AGENT_CONSOLE_FEISHU_CHAT_ID || '',
  aliceOpenId:process.env.AGENT_CONSOLE_FEISHU_ALICE_OPEN_ID || '',
  credentials:process.env.AGENT_CONSOLE_FEISHU_CREDENTIALS ||
    path.join(os.homedir(),'.config','agent-console','feishu-app.json'),
  transcript:process.env.AGENT_CONSOLE_FEISHU_TRANSCRIPT ||
    path.join(os.homedir(),'feishu-room','transcript.jsonl')
}
export const shortId=id=>id.slice(0,8)
const marker=/^\s*(?:【[^】]{1,24}】\s*)?回执\s*[#＃]\s*([0-9a-f]{8})\b[ \t:：]*/i

export function postText(content) {
  if(typeof content!=='string') return null
  try {
    const data=JSON.parse(content)
    if(typeof data.text==='string') return data.text
    const body=data.content ? data : Object.values(data).find(v=>v?.content)
    if(!body) return null
    const lines=(body.content || []).map(line=>line.map(n=>n.text ?? (n.tag==='a'?n.href:'')).join(''))
    return [body.title,...lines].filter(Boolean).join('\n')
  } catch {return null}
}

/** Parses a remote Feishu transcript record into {short, body} when it carries a receipt marker. */
export function parseReceipt(record) {
  if(record?.from!=='alice') return null
  const text=record.text ?? postText(record.content)
  const m=typeof text==='string' && text.match(marker)
  if(!m) return null
  const body=text.slice(m[0].length).replace(/^\s*\n/,'').trim()
  return body ? {short:m[1].toLowerCase(),body,message_id:record.message_id} : null
}

export function briefFor(task,cfg={}) {
  const open=cfg.aliceOpenId || defaults.aliceOpenId
  const mentionName=cfg.mentionName || '远端协同'
  const heading=`【Hub 任务 #${shortId(task.id)}】${task.title}`
  const parts=[open ? `<at user_id="${open}">${mentionName}</at> ${heading}` : heading]
  if(task.description) parts.push(task.description)
  if(isAliceBrowserOnlySpec(task.spec)) {
    const assetLabel=task.spec?.target_asset_id==='alice-flow-browser'
      ? 'Flow（实例额度）'
      : task.spec?.target_asset_id==='alice-gemini-browser'
        ? 'Gemini 网页端（官方限流制，不公布数字）'
        : (task.spec?.target_name || 'Flow / Gemini 浏览器资产')
    const modeLabel=task.task_type==='video' ? '生视频' : '生图/生视频'
    parts.push(`执行方式（专属约束）：请在浏览器中打开「${assetLabel}」操作界面间接完成本次${modeLabel}任务，生成完成后回传产物或回执链接。`)
  }
  if(task.acceptance_criteria) parts.push('验收标准：'+task.acceptance_criteria)
  parts.push(`完成后请在群里回复：第一行写「回执 #${shortId(task.id)}」，下面写结果（可用 Markdown）。`)
  return parts.join('\n\n')
}

export class AliceFeishu {
  constructor(ledger,cfg={},{request=fetch,credentials}={}) {
    this.ledger=ledger
    this.cfg={...defaults,...cfg}
    this.request=request
    this.credentials=credentials || (()=>privateJson(this.cfg.credentials))
    this.offset=0
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS alice_feishu (
      message_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL
    )`)
  }
  async call(endpoint,body,token) {
    const res=await this.request(feishu+endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json; charset=utf-8',...(token && {Authorization:'Bearer '+token})},body:JSON.stringify(body)})
    if(!res.ok) throw new Error('飞书 HTTP '+res.status)
    const data=await res.json()
    if(data?.code!==0) throw new Error('飞书接口拒绝请求 '+data?.code)
    return data
  }
  async deliver(task) {
    if(!this.cfg.chat) throw new Error('飞书群 ID 未配置')
    const {app_id,app_secret}=this.credentials()
    if(typeof app_id!=='string' || typeof app_secret!=='string') throw new Error('飞书应用配置无效')
    const auth=await this.call('/auth/v3/tenant_access_token/internal',{app_id,app_secret})
    const sent=await this.call('/im/v1/messages?receive_id_type=chat_id',{receive_id:this.cfg.chat,msg_type:'text',
      uuid:'hub-'+task.run_id,content:JSON.stringify({text:briefFor(task,this.cfg)})},auth.tenant_access_token)
    const id=sent?.data?.message_id || 'hub-'+task.run_id
    this.ledger.db.prepare('INSERT OR IGNORE INTO alice_feishu VALUES(?,?,?,?)').run(id,task.id,'delivery',new Date().toISOString())
    return id
  }
  /** Reads new transcript lines and returns receipts that match a remote task waiting for a reply. */
  scan() {
    let fd
    try {fd=fs.openSync(this.cfg.transcript,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)} catch {return []}
    try {
      const size=fs.fstatSync(fd).size
      if(size<this.offset) this.offset=0
      if(size===this.offset) return []
      const buf=Buffer.alloc(size-this.offset)
      fs.readSync(fd,buf,0,buf.length,this.offset)
      const text=buf.toString('utf8'), end=text.lastIndexOf('\n')
      if(end<0) return []
      this.offset+=Buffer.byteLength(text.slice(0,end+1))
      const found=[]
      for(const line of text.slice(0,end).split('\n')) {
        let record
        try {record=JSON.parse(line)} catch {continue}
        const receipt=parseReceipt(record)
        if(!receipt || !receipt.message_id) continue
        if(this.ledger.db.prepare('SELECT 1 FROM alice_feishu WHERE message_id=?').get(receipt.message_id)) continue
        const task=this.ledger.db.prepare(`SELECT id FROM tasks WHERE substr(id,1,8)=? AND assignee='alice' AND status='执行中' AND run_id IS NOT NULL`).get(receipt.short)
        if(task) found.push({...receipt,task_id:task.id})
      }
      return found
    } finally {fs.closeSync(fd)}
  }
  markReceipt(receipt) {
    this.ledger.db.prepare('INSERT OR IGNORE INTO alice_feishu VALUES(?,?,?,?)').run(receipt.message_id,receipt.task_id,'receipt',new Date().toISOString())
  }
}
