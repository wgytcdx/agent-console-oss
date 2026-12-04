import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto'
import {privateJson,now} from '../config.mjs'

const base='127.0.0.1:51585'
const directory=path.join(os.homedir(),'.dsh-bridge-client')
const credFile=path.join(directory,'agent-console-device.json')

export function challenge(nonce) {
  const keys=generateKeyPairSync('ec',{namedCurve:'P-256'})
  return {
    privateJwk:keys.privateKey.export({format:'jwk'}),
    devicePubKey:keys.publicKey.export({format:'der',type:'spki'}).toString('base64url'),
    signature:sign('sha256',Buffer.from(nonce,'base64url'),{key:keys.privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url')
  }
}
class Bridge {
  constructor(token,signal) {
    this.ws=new WebSocket('ws://'+base+'/ios/v1'+(token?'?token='+encodeURIComponent(token):''))
    this.pending=new Map(); this.seq=0; this.events=()=>{}
    this.life=new AbortController()
    this.close=()=>{this.life.abort();this.ws.close()}
    this.signal=signal; signal?.addEventListener('abort',this.close,{once:true})
    this.ws.addEventListener('close',()=>this.life.abort())
    this.ws.addEventListener('error',()=>this.life.abort())
    this.ws.addEventListener('message',e=>{
      let f
      try{f=JSON.parse(e.data)}catch{return}
      if(f.t==='ping') this.send({t:'pong',ts:f.ts})
      if(f.t==='res') this.pending.get(f.id)?.(f)
      if(f.t==='ev') this.events(f)
    })
  }
  wait(ms,desc,register) {
    return new Promise((resolve,reject)=>{
      const abort=()=>end(reject,new Error('DSH 连接已断开'))
      const timer=setTimeout(()=>end(reject,new Error('DSH 等待超时 '+desc)),ms)
      const end=(fn,value)=>{clearTimeout(timer);this.life.signal.removeEventListener('abort',abort);fn(value)}
      if(this.life.signal.aborted || this.signal?.aborted) return abort()
      this.life.signal.addEventListener('abort',abort,{once:true})
      register(value=>end(resolve,value),reason=>end(reject,reason))
    })
  }
  ready(){return this.wait(8000,'握手',ok=>this.ws.addEventListener('open',ok,{once:true}))}
  send(frame){this.ws.send(JSON.stringify(frame))}
  async call(m,p={}) {
    const id=++this.seq
    try {
      const res=await this.wait(20000,m,ok=>{this.pending.set(id,ok);this.send({t:'req',id,m,p})})
      if(!res.ok) throw new Error('DSH 拒绝 '+m+'（'+String(res.e?.code || '请检查桥配对授权')+'）')
      return res.r
    } finally {this.pending.delete(id)}
  }
  dispose(){this.signal?.removeEventListener('abort',this.close);this.close()}
}
async function connect(signal) {
  let creds
  try {creds=privateJson(credFile)} catch(e) {if(e.code!=='ENOENT') throw e}
  const b=new Bridge(creds?.deviceToken,signal)
  try {
    await b.ready()
    const hello=await b.call('hello',{proto:1,cap:[]})
    if(hello.auth!=='paired') {
      const res=await fetch('http://'+base+'/remote-bridge/pair/token',{redirect:'error',signal:AbortSignal.timeout(5000)})
      if(!res.ok) throw new Error('请在 DSH 远程桥开放配对，配对入口 HTTP '+res.status)
      const {token}=await res.json()
      const {nonce}=await b.call('pair.begin',{token})
      const {privateJwk,devicePubKey,signature}=challenge(nonce)
      const fin=await b.call('pair.finish',{devicePubKey,signature})
      if(!fin.deviceToken) throw new Error('DSH 尚未发放设备令牌，请确认配对')
      fs.mkdirSync(directory,{recursive:true,mode:0o700})
      const tmp=credFile+'.'+randomUUID()
      fs.writeFileSync(tmp,JSON.stringify({privateJwk,deviceToken:fin.deviceToken,deviceId:fin.deviceId,publicSpki:devicePubKey,pairedAt:now()}),{flag:'wx',mode:0o600})
      fs.renameSync(tmp,credFile)
    }
    return b
  } catch(e) {b.dispose();throw e}
}
export function captureReply(session,text,ok,fail) {
  let echoed=false,reply=''
  return ({m,p})=>{
    if(m!=='session.delta' || p?.sessionId!==session) return
    if(p.kind==='user-message') {
      if(p.text===text) echoed=true
      else if(echoed && p.actor?.kind!=='system') fail(new Error('同会话收到另一条指令，需核对本次回执'))
      return
    }
    if(!echoed) return
    if(p.kind==='text') reply+=p.text ?? ''
    if(p.kind==='turn-end') {
      if(reply.trim() && p.reason==='completed') ok(reply)
      else fail(new Error('DSH 回合结束，未得到完整回复'))
    }
  }
}
export async function verifyWhale(cfg,signal) {
  if(!/^session-[\w-]+$/.test(cfg.whaleSession || '')) throw new Error('请先在 config.json 配置 whaleSession')
  const b=await connect(signal)
  try {
    const {sessions}=await b.call('session.list')
    if(!sessions.some(s=>s.id===cfg.whaleSession)) throw new Error('已配对，目标会话不在桥会话清单')
    return b
  } catch(e) {b.dispose();throw e}
}
export async function whale({task,cwd,log,cfg,signal}) {
  const bridge=await verifyWhale(cfg,signal)
  const text='【指挥台 '+task.run_id+'】\n'+task.title+'\n'+task.description+'\n验收标准：'+task.acceptance_criteria+(task.review_note?'\n上次验收意见：'+task.review_note:'')
  try {
    log('桥 v1 已配对，目标会话已核对')
    const observed=bridge.wait(240000,'本任务回复',(ok,fail)=>{
      bridge.events=captureReply(cfg.whaleSession,text,ok,fail)
    }).then(reply=>({reply}),error=>({error}))
    await bridge.call('session.prompt',{sessionId:cfg.whaleSession,text,requestId:task.run_id})
    const {reply,error}=await observed
    if(error) return {error:true,amount:1,detail:'DSH 已接受派单，回执中断：'+error.message}
    fs.writeFileSync(path.join(cwd,'REPLY.md'),reply+'\n',{mode:0o600})
    log(reply)
    return {amount:1,detail:'收到目标会话完整回复，已保存 REPLY.md'}
  } finally {bridge.dispose()}
}
