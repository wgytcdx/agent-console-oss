import path from 'node:path'
import os from 'node:os'
import {privateJson} from './config.mjs'

const feishu='https://open.feishu.cn/open-apis'
const retryWindow=45*60000
const throttled=60000

export function feishuRecipient(value) {
  return typeof value==='string' && /^(ou|oc)_[A-Za-z0-9_-]{8,96}$/.test(value)
}

export class FeishuNotify {
  constructor(db,recipient,{
    request=fetch,
    clock=Date.now,
    credentialsFile=process.env.AGENT_CONSOLE_FEISHU_SWEEP_CREDENTIALS || path.join(os.homedir(),'.config','agent-console','feishu-sweep.json'),
    credentials=()=>privateJson(credentialsFile)
  }={}) {
    if(!feishuRecipient(recipient)) throw new Error('飞书巡检接收者配置无效')
    this.db=db
    this.recipient=recipient
    this.request=request
    this.clock=clock
    this.credentials=credentials
    db.exec(`CREATE TABLE IF NOT EXISTS sweep_notifications (
      sweep_id TEXT PRIMARY KEY REFERENCES sweep_runs(id), first_attempt INTEGER NOT NULL,
      next_attempt INTEGER NOT NULL, pending_count INTEGER NOT NULL, sent_at INTEGER
    )`)
  }
  async post(endpoint,body,token) {
    const result=await this.request(feishu+endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},body:JSON.stringify(body)})
    if(!result.ok) throw new Error('飞书 HTTP '+result.status)
    const data=await result.json()
    if(data?.code!==0) throw new Error('飞书接口拒绝请求')
    return data
  }
  async notify(run) {
    if(!run?.items.length) return false
    const db=this.db, start=this.clock()
    const claim=db.prepare(`INSERT INTO sweep_notifications(sweep_id,first_attempt,next_attempt,pending_count) VALUES(?,?,?,?)
      ON CONFLICT(sweep_id) DO UPDATE SET next_attempt=excluded.next_attempt
      WHERE sent_at IS NULL AND next_attempt<=? AND first_attempt>? RETURNING pending_count`)
      .get(run.id,start,start+throttled,run.items.length,start,start-retryWindow)
    if(!claim) return false
    const {app_id,app_secret}=this.credentials()
    if(typeof app_id!=='string' || typeof app_secret!=='string' || !app_id || !app_secret) throw new Error('飞书巡检应用配置无效')
    const auth=await this.post('/auth/v3/tenant_access_token/internal',{app_id,app_secret})
    if(typeof auth.tenant_access_token!=='string' || !auth.tenant_access_token) throw new Error('飞书授权失败')
    const type=this.recipient.startsWith('ou_')?'open_id':'chat_id'
    const rsiLine=typeof run?.rsi_summary?.text==='string' && run.rsi_summary.text.trim()
      ? `\n${run.rsi_summary.text.trim()}`
      : ''
    const content=JSON.stringify({text:`${run.local_day} 16:00 巡检有 ${claim.pending_count} 项派单建议。请打开智能体指挥台看板逐项确认。${rsiLine}`})
    await this.post('/im/v1/messages?receive_id_type='+type,{receive_id:this.recipient,msg_type:'text',uuid:run.id,content},
      auth.tenant_access_token)
    db.prepare('UPDATE sweep_notifications SET sent_at=? WHERE sweep_id=?').run(this.clock(),run.id)
    return true
  }
  async notifyBrief(brief,uuid) {
    const text=typeof brief==='string' ? brief : String(brief?.text || '')
    if(!text.trim()) throw new Error('秘书简报内容为空')
    return this.notifyText(text,uuid)
  }
  async notifyText(text,uuid) {
    const {app_id,app_secret}=this.credentials()
    if(typeof app_id!=='string' || typeof app_secret!=='string' || !app_id || !app_secret) throw new Error('飞书巡检应用配置无效')
    const auth=await this.post('/auth/v3/tenant_access_token/internal',{app_id,app_secret})
    if(typeof auth.tenant_access_token!=='string' || !auth.tenant_access_token) throw new Error('飞书授权失败')
    const type=this.recipient.startsWith('ou_')?'open_id':'chat_id'
    await this.post('/im/v1/messages?receive_id_type='+type,
      {receive_id:this.recipient,msg_type:'text',...(uuid && {uuid}),content:JSON.stringify({text})},auth.tenant_access_token)
    return true
  }
}
