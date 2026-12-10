import os from 'node:os'
import path from 'node:path'
import {now,privateJson} from './config.mjs'
import {identityLabels} from './identity.mjs'
import {resolveWebhookNotifyConfig,sendPluggableWebhook} from './webhook-notify.mjs'

const feishuBase='https://open.feishu.cn/open-apis'
const defaultChatId=process.env.AGENT_CONSOLE_FEISHU_CHAT_ID || ''

const responsibilityFor=(state,owner='管理员')=>({
  '执行中断':`${owner}（排查原因后在指挥台点击「重试执行」，或改派其他执行者）`,
  '待对账':`${owner}（在指挥台选择「释放重派」或「结案打回」）`,
  '阻塞待裁决':`${owner}（在指挥台点击「第三方 AI 判定并自动结案」，或选择预设裁决放行 / 打回）`
})[state] || `${owner}（打开智能体指挥台查看详情）`

const agentName=(id,cfg={})=>identityLabels(cfg).agents?.[id] || ({
  alice:'远端协同',whale:'DSH',dsh:'DSH',codex:'Codex',dot:'本机 Codex',
  gemini:'Gemini',claude:'Claude',grok:'Grok',
  'codex-plan':'Codex 方案','codex-review':'Codex 审查',
  'gemini-plan':'Gemini 方案','claude-plan':'Claude 方案'
})[id] || (id ? String(id) : '未指派')

const collabKindName=kind=>({
  'plan-dsh':'DSH 双盲方案','plan-codex':'Codex 双盲方案',
  'plan-gemini':'Gemini 双盲方案','plan-claude':'Claude 双盲方案',
  merge:'双盲方案汇总',review:'只读代码审查',arbiter:'第三方 AI 裁判'
})[kind] || kind

export function summarizeAnomalyProblem(state,rawDetail) {
  const clean=String(rawDetail || '').replace(/\s+/g,' ').trim()
  if(state==='阻塞待裁决') {
    return clean && clean!=='两轮审查仍有阻断项，等待人工裁决'
      ? `只读审查存在阻断分歧：${clean.slice(0,180)}`
      : '已完成两轮只读审查仍存阻断分歧，需第三方 AI 裁判或人工裁决放行'
  }
  if(state==='待对账') {
    return clean && !/远端用量待核对/.test(clean)
      ? `运行状态待确认：${clean.slice(0,180)}`
      : '前序运行结果待确认，已暂停自动重派'
  }
  const printTimeout=clean.match(/print timeout after (\S+) with the turn still in progress/i)
  if(printTimeout) {
    return `Antigravity CLI 执行触及 ${printTimeout[1]} 超时上限，模型仍在生成回复时被中断（退出码 3）`
  }
  if(/Service temporarily unavailable|HTTP 503|\b503\b/i.test(clean)) {
    const vendor=clean.match(/([\u4e00-\u9fa5A-Za-z0-9_-]+:\s*Service temporarily unavailable)/i)?.[1]
    return `上游模型渠道服务暂不可用（${vendor || 'HTTP 503'}），本次请求未完成`
  }
  if(/HTTP 429|\b429\b|rate.?limit|触及保护线/i.test(clean)) {
    return `上游渠道触发限流或运行预算保护线（${clean.slice(0,140)}）`
  }
  if(/HTTP 50[24]|网关请求中断|upstream|connection/i.test(clean)) {
    return `上游网关连接超时或中断（${clean.slice(0,140)}）`
  }
  if(/地区受限|location is not supported/i.test(clean)) {
    return `当前网络出口地区受上游限制，请检查代理配置（${clean.slice(0,120)}）`
  }
  if(/spent on reasoning|empty reply/i.test(clean)) {
    return '上游推理模型思考链耗尽单次输出 Token 上限，未产出正文回执（可重试或切换备选渠道）'
  }
  if(/仅输出首轮前置说明/.test(clean)) {
    return 'CLI 仅输出首轮探索提示即提前结束，未产出完整方案正文'
  }
  if(/^按短期 Key 核对 \d+ tokens$/.test(clean)) {
    return '执行器未能产出有效回执即退出（详见任务执行日志）'
  }
  return clean ? clean.slice(0,200) : '执行器运行异常中断，未生成有效交付物'
}

export class AnomalyNotify {
  constructor(ledger,cfg={},{request=fetch,sweepNotify=null,credentials,chatId,enabled}={}) {
    this.ledger=ledger
    this.cfg=cfg
    this.request=request
    this.sweepNotify=sweepNotify
    this.ownerLabel=identityLabels(cfg).agents.admin
    this.chatId=chatId || cfg.phase2?.feishuRoomId || defaultChatId
    this.enabled=enabled ?? Boolean(cfg.phase2?.aliceFeishu || cfg.phase2?.anomalyFeishu)
    this.credentials=credentials || (()=>privateJson(
      cfg.feishu?.credentialsFile ||
      process.env.AGENT_CONSOLE_FEISHU_CREDENTIALS ||
      path.join(os.homedir(),'.config','agent-console','feishu-app.json')
    ))
    this.tokenCache={token:'',expires:0}
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS alert_notifications (
      task_id TEXT NOT NULL,
      status_version INTEGER NOT NULL,
      state TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      sent_at TEXT NOT NULL,
      PRIMARY KEY(task_id,status_version)
    )`)
  }

  async tenantToken() {
    if(this.tokenCache.token && Date.now()<this.tokenCache.expires) return this.tokenCache.token
    const {app_id,app_secret}=this.credentials()
    if(!app_id || !app_secret) throw new Error('飞书应用凭据缺失')
    const res=await this.request(`${feishuBase}/auth/v3/tenant_access_token/internal`,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({app_id,app_secret})
    })
    const data=await res.json()
    if(!res.ok || data?.code!==0 || !data.tenant_access_token) throw new Error('飞书鉴权失败')
    this.tokenCache={token:data.tenant_access_token,expires:Date.now()+Math.max(60,(data.expire||3600)-120)*1000}
    return this.tokenCache.token
  }

  async sendChatText(text,uuid) {
    if(!this.enabled) return false
    if(!this.chatId) throw new Error('飞书群 ID 未配置')
    const token=await this.tenantToken()
    const res=await this.request(`${feishuBase}/im/v1/messages?receive_id_type=chat_id`,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({
        receive_id:this.chatId,
        msg_type:'text',
        ...(uuid && {uuid}),
        content:JSON.stringify({text})
      })
    })
    const data=await res.json()
    if(!res.ok || data?.code!==0) throw new Error('飞书群发送失败')
    return true
  }

  detectState(view) {
    if(!view) return null
    if(view.collaboration_state==='阻塞待裁决') {
      return {state:'阻塞待裁决',detail:view.blocker_detail || '两轮审查后仍有阻断项，等待人工裁决'}
    }
    if(view.status==='执行中' && view.run_state==='reconciling') {
      return {state:'待对账',detail:view.blocker_detail || '远端请求结果与用量待核对，已暂停重派'}
    }
    if(view.interrupted) {
      return {state:'执行中断',detail:view.interrupted.detail || '执行器运行异常中断'}
    }
    return null
  }

  buildContext(view) {
    const db=this.ledger.db
    let routeText=''
    try {
      const lastRun=db.prepare('SELECT provider,model FROM task_runs WHERE task_id=? ORDER BY reserved_at DESC LIMIT 1').get(view.id)
      if(lastRun?.provider && lastRun?.model) routeText=`${lastRun.provider}/${lastRun.model}`
    } catch {}
    const channel=`${agentName(view.assignee,this.cfg)}${routeText ? `（${routeText}）` : ''}`

    const scopeParts=[]
    const parentId=view.collab_parent_id || view.parent_id || null
    if(parentId) {
      let parentTitle=''
      try {
        const p=db.prepare('SELECT title FROM tasks WHERE id=?').get(parentId)
        if(p?.title) parentTitle=`「${String(p.title).slice(0,22)}${p.title.length>22?'…':''}」`
      } catch {}
      const kindLabel=view.collab_kind ? ` · ${collabKindName(view.collab_kind)}` : ' · 子任务'
      scopeParts.push(`主任务 #${String(parentId).slice(0,8)}${parentTitle}${kindLabel}`)
    } else if(view.depends_on) {
      scopeParts.push(`前置依赖 #${String(view.depends_on).slice(0,8)}`)
    }
    if(view.repository) {
      scopeParts.push(`项目 ${path.basename(view.repository)}`)
    }
    return {channel,scope:scopeParts.length ? scopeParts.join(' ｜ ') : '独立任务'}
  }

  formatAlertText(view,detected) {
    const owner=responsibilityFor(detected.state,this.ownerLabel)
    const short=String(view.id).slice(0,8)
    const {channel,scope}=this.buildContext(view)
    const summary=summarizeAnomalyProblem(detected.state,detected.detail)
    const cleanTitle=String(view.title || '').replace(/\s+/g,' ').trim().slice(0,48)
    return [
      `【指挥台异常告警 · ${detected.state}】`,
      `• 任务：#${short} ${cleanTitle}`,
      `• 归属：${scope}`,
      `• 通道：${channel}`,
      `• 问题简述：${summary}`,
      `• 处理责任方：${owner}`
    ].join('\n')
  }

  hasDigestChannel() {
    if(this.enabled && this.chatId) return true
    if(this.sweepNotify && typeof this.sweepNotify.notifyText==='function') return true
    return resolveWebhookNotifyConfig(this.cfg).enabled
  }

  async sendDigest(text,{uuid=null,meta={}}={}) {
    const cleanText=String(text || '').trim()
    if(!cleanText) throw new Error('异常摘要消息内容为空')

    if(this.enabled && this.chatId) {
      const sent=await this.sendChatText(cleanText,uuid || undefined)
      if(!sent) throw new Error('飞书群异常摘要发送未完成')
      return {sent:true,configured:true,channel:'feishu_room'}
    }
    if(this.sweepNotify && typeof this.sweepNotify.notifyText==='function') {
      const sent=await this.sweepNotify.notifyText(cleanText,uuid || undefined)
      if(!sent) throw new Error('飞书巡检通道异常摘要发送未完成')
      return {sent:true,configured:true,channel:'sweep_feishu'}
    }
    const webhookCfg=resolveWebhookNotifyConfig(this.cfg)
    if(webhookCfg.enabled) {
      const res=await sendPluggableWebhook(cleanText,this.cfg,{
        meta:{event:'anomaly.digest',...meta},
        fetchImpl:this.request
      })
      if(!res?.sent) throw new Error('Webhook 异常摘要发送未完成')
      return {sent:true,configured:true,channel:'webhook'}
    }
    if(this.enabled && !this.chatId) {
      throw new Error('飞书群 ID 未配置')
    }
    return {
      sent:false,
      configured:false,
      channel:null,
      error:'未配置 AnomalyNotify / 飞书或 Webhook 通知通道'
    }
  }

  async check(view) {
    const detected=this.detectState(view)
    if(!detected) return false
    const version=Number(view.status_version ?? 0)
    const db=this.ledger.db
    const exists=db.prepare('SELECT 1 FROM alert_notifications WHERE task_id=? AND status_version=?').get(view.id,version)
    if(exists) return false
    const short=String(view.id).slice(0,8)
    const summary=summarizeAnomalyProblem(detected.state,detected.detail)
    const text=this.formatAlertText(view,detected)
    db.prepare('INSERT OR IGNORE INTO alert_notifications(task_id,status_version,state,detail,sent_at) VALUES(?,?,?,?,?)')
      .run(view.id,version,detected.state,summary.slice(0,500),now())
    let sent=false
    if(this.enabled) {
      try {sent=await this.sendChatText(text,`alert-${short}-v${version}`)} catch {}
    }
    if(this.sweepNotify?.notifyText) {
      try {await this.sweepNotify.notifyText(text,`sweep-alert-${short}-v${version}`)} catch {}
    }
    let webhookSent=false
    try {
      const wr=await sendPluggableWebhook(text,this.cfg,{meta:{event:'task.anomaly',task_id:view.id,state:detected.state}})
      webhookSent=Boolean(wr?.sent)
    } catch {}
    return sent || webhookSent || Boolean(this.sweepNotify)
  }
}
