import {taskBudget} from '../task-budget.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {createInterface} from 'node:readline'
import {Readable,Transform} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {dshBudget,findExecutableInPath} from '../config.mjs'
import {isNetworkGateApproved} from '../gate-question.mjs'
import {
  buildSeatbeltSandboxExtensions,
  linkWorktreeNodeModulesReadOnly,
  resolveNodeBinDirs,
  resolveSandboxPolicy,
  writeSandboxAudit
} from '../sandbox-policy.mjs'

const sandbox='/usr/bin/sandbox-exec'
const SHELL_SHEBANG_RE=/^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/bin\/|\/usr\/bin\/)?(?:ba|z|da|k|a)?sh\b/

function readShebangHead(filePath,maxBytes=4096) {
  let fd
  try {
    fd=fs.openSync(filePath,'r')
    const buf=Buffer.allocUnsafe(maxBytes)
    const n=fs.readSync(fd,buf,0,maxBytes,0)
    return n>0 ? buf.subarray(0,n).toString('utf8') : ''
  } catch {
    return ''
  } finally {
    if(fd!==undefined) try {fs.closeSync(fd)} catch {}
  }
}

function inspectDshCandidate(candidatePath) {
  const realCandidate=fs.realpathSync(candidatePath)
  const head=readShebangHead(realCandidate)
  const firstLine=head.split(/\r?\n/,1)[0] || ''
  if(!SHELL_SHEBANG_RE.test(firstLine)) {
    return {dshEntry:candidatePath,realDsh:realCandidate,isShellWrapper:false}
  }
  const tokenRe=/(?:^|[\s"'=])(\/[^\s"';&|<>]+(?:\/dsh|\/bin\.js|\.(?:m|c)?js))(?=$|[\s"'])/gm
  let match
  while((match=tokenRe.exec(head))!==null) {
    const target=match[1]
    if(!target || target===candidatePath || target===realCandidate) continue
    try {
      if(!fs.existsSync(target)) continue
      const realTarget=fs.realpathSync(target)
      const targetFirstLine=readShebangHead(realTarget,256).split(/\r?\n/,1)[0] || ''
      if(!SHELL_SHEBANG_RE.test(targetFirstLine)) {
        return {dshEntry:target,realDsh:realTarget,isShellWrapper:false}
      }
    } catch {}
  }
  return {dshEntry:candidatePath,realDsh:realCandidate,isShellWrapper:true}
}

function sanitizeDshStderrLine(rawLine) {
  let txt=String(rawLine || '')
    .replace(/\x1b\[[0-9;]*[a-z]/gi,'')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'')
    .replace(/\s+/g,' ')
    .trim()
  if(!txt) return ''
  const homeDir=os.homedir()
  if(homeDir && homeDir.length>1) txt=txt.split(homeDir).join('~')
  txt=txt
    .replace(/\bBearer\s+[^\s"'`,;]+/gi,'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g,'sk-[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g,'[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)[^\s"'`,;]+/gi,'$1[REDACTED]')
  return txt.slice(0,400)
}

function isIgnorableDshStderrLine(cleanLine) {
  return /^(?:\(node:\d+\)\s+)?ExperimentalWarning:/i.test(cleanLine) ||
    /^\(Use `node --trace-warnings/i.test(cleanLine) ||
    /^Debugger attached\./i.test(cleanLine)
}

export function resolveDshToolchain() {
  const nvmRoot=path.join(os.homedir(),'.nvm','versions','node')
  let nvmDirs=[]
  try {
    if(fs.existsSync(nvmRoot)) {
      nvmDirs=fs.readdirSync(nvmRoot)
        .filter(n=>/^v2[2-9]\./.test(n))
        .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
        .map(n=>path.join(nvmRoot,n,'bin'))
    }
  } catch {}
  const candidates=[
    process.env.DSH_BIN || '',
    findExecutableInPath(['dsh']),
    path.join(path.dirname(process.execPath),'dsh'),
    ...nvmDirs.map(d=>path.join(d,'dsh')),
    path.join(os.homedir(),'.local','bin','dsh'),
    path.join(os.homedir(),'.volta','bin','dsh'),
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh'
  ].filter(Boolean)
  for(const rawCandidate of candidates) {
    try {
      if(!fs.existsSync(rawCandidate)) continue
      const {dshEntry,realDsh,isShellWrapper}=inspectDshCandidate(rawCandidate)
      const binDir=path.dirname(dshEntry)
      const siblingNode=path.join(binDir,'node')
      const nodeBin=fs.existsSync(siblingNode) ? siblingNode : process.execPath
      const installRoot=path.resolve(binDir,'..')
      return {dshEntry,realDsh,binDir,nodeBin,installRoot,isShellWrapper}
    } catch {}
  }
  return null
}
export function dshAvailable() {
  if(process.platform!=='darwin' || !fs.existsSync(sandbox)) return false
  const tc=resolveDshToolchain()
  return Boolean(tc && fs.existsSync(tc.nodeBin) && fs.existsSync(tc.dshEntry))
}
const asConfig=JSON.stringify

const shanghaiClockFmt=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Shanghai',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false
})
function east8Clock(date=new Date()) {
  const p={}
  for(const x of shanghaiClockFmt.formatToParts(date)) p[x.type]=x.value
  return `${p.hour==='24'?'00':p.hour}:${p.minute}:${p.second}`
}

function compactDshText(raw,maxLen=145) {
  const txt=String(raw || '')
    .replace(/\x1b\[[0-9;]*[a-z]/gi,'')
    .replace(/```[\s\S]*?```/g,' [代码块] ')
    .replace(/^#+\s*/gm,'')
    .replace(/\s+/g,' ')
    .trim()
  if(!txt) return ''
  return txt.length>maxLen ? txt.slice(0,maxLen-1)+'…' : txt
}

function shortenDshPath(rawPath,roots=[]) {
  let p=String(rawPath || '').trim()
  if(!p) return ''
  for(const r of roots) {
    if(r && p.startsWith(r+'/')) return p.slice(r.length+1)
    if(r && p===r) return '.'
  }
  const segs=p.split('/').filter(Boolean)
  return segs.length>3 ? '…/'+segs.slice(-3).join('/') : p
}

export function extractSseDeltaPreview(rawBuffer) {
  const src=String(rawBuffer || '')
  if(!src) return ''
  let textAcc='', reasonAcc=''
  for(const line of src.split('\n')) {
    const trimmed=line.trim()
    if(!trimmed.startsWith('data:')) continue
    const body=trimmed.slice(5).trim()
    if(!body || body==='[DONE]') continue
    try {
      const obj=JSON.parse(body)
      const delta=obj?.choices?.[0]?.delta
      if(typeof delta?.content==='string') textAcc+=delta.content
      else if(typeof delta?.reasoning_content==='string') reasonAcc+=delta.reasoning_content
    } catch {}
  }
  return compactDshText(textAcc || reasonAcc,110)
}

export function summarizeDshSessionEntry(entry,{roots=[]}={}) {
  if(!entry || typeof entry!=='object') return []
  const out=[]
  const step=Number.isInteger(entry.data?.step) ? entry.data.step : null
  const prefix=step ? `[步骤 ${step}] ` : ''

  if(entry.type==='assistant/message') {
    const content=Array.isArray(entry.data?.message?.content) ? entry.data.message.content : []
    for(const item of content) {
      if(!item || typeof item!=='object') continue
      if(item.type==='reasoning' && typeof item.text==='string') {
        const firstPara=item.text.trim().split(/\n\s*\n/)[0] || item.text
        const sentences=firstPara.replace(/\s+/g,' ').split(/(?<=[。！？.!?])\s+/).filter(Boolean)
        const brief=compactDshText(sentences.slice(0,2).join(' '),135)
        if(brief) out.push({log:`${prefix}[思考] ${brief}`,progress:false})
      } else if(item.type==='text' && typeof item.text==='string') {
        const brief=compactDshText(item.text,155)
        if(brief) out.push({log:`${prefix}[进展] ${brief}`,progress:true})
      }
    }
    return out
  }

  if(entry.type==='tool/call') {
    const name=String(entry.data?.name || 'tool')
    let args={}
    if(typeof entry.data?.arguments==='string') {
      try {args=JSON.parse(entry.data.arguments)} catch {}
    } else if(entry.data?.arguments && typeof entry.data.arguments==='object') {
      args=entry.data.arguments
    }
    const rawFile=args.path || args.file_path || args.filePath || args.file || ''
    const shortFile=shortenDshPath(rawFile,roots)
    if(/^(?:read|read_file|view|view_file)$/i.test(name)) {
      const range=Number.isInteger(args.offset) || Number.isInteger(args.limit)
        ? ` (offset=${args.offset ?? 0}${args.limit ? `, limit=${args.limit}` : ''})`
        : ''
      out.push({log:`${prefix}[读取文件] ${shortFile || name}${range}`,progress:false})
    } else if(/^(?:write|write_file|edit|edit_file|multi_edit|apply_patch)$/i.test(name)) {
      out.push({log:`${prefix}[修改文件] ${shortFile || name}`,progress:true})
    } else if(/^(?:glob|grep|search|find|ls|list_dir)$/i.test(name)) {
      const hint=compactDshText(args.pattern || args.query || shortFile || '',90)
      out.push({log:`${prefix}[检索代码] ${name}${hint ? ' · '+hint : ''}`,progress:false})
    } else if(/^(?:bash|sh|zsh|pwsh|shell|run_command|exec_command)$/i.test(name)) {
      const rawCmd=String(args.command || args.cmd || '').replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*)+/i,'')
      const shortCmd=compactDshText(shortenDshPath(rawCmd,roots),110)
      out.push({log:`${prefix}[执行命令] ${shortCmd || name}`,progress:true})
    } else if(/^(?:web_search|web_fetch|fetch|http_get)$/i.test(name)) {
      const q=compactDshText(args.query || args.url || '',110)
      out.push({log:`${prefix}[联网检索] ${q || name}`,progress:true})
    } else if(/^(?:create_goal|update_goal|todo_write|update_steps)$/i.test(name)) {
      const g=compactDshText(args.goal || args.title || args.summary || '',110)
      out.push({log:`${prefix}[阶段规划] ${g || name}`,progress:true})
    } else {
      const fallback=compactDshText(shortFile || args.pattern || args.query || args.command || '',85)
      out.push({log:`${prefix}[调用工具] ${name}${fallback ? ' · '+fallback : ''}`,progress:false})
    }
    return out
  }

  if(entry.type==='tool/result') {
    const isErr=entry.data?.isError===true || entry.data?.message?.isError===true
    if(isErr) {
      const content=entry.data?.message?.content
      const txt=Array.isArray(content) ? content.map(c=>c?.text || '').join(' ') : String(content || '')
      const brief=compactDshText(txt,120)
      if(brief) out.push({log:`${prefix}[工具异常] ${brief}`,progress:false})
    }
    return out
  }

  if(entry.type==='compaction/start') {
    out.push({log:'[上下文整理] 正在压缩长会话历史以继续多轮推理…',progress:false})
    return out
  }

  return out
}

export function estimateTurn(body) {
  const {max_tokens,tools,...input}=body
  const text=JSON.stringify(input)
  let ascii=0, unicode=0
  for(const char of text) {
    if(char.codePointAt(0)<128) ascii++
    else unicode+=char.codePointAt(0)>0xffff?2:1
  }
  const toolOverhead=Array.isArray(tools) && tools.length ? 600 : 0
  return Math.ceil(ascii/3.5)+unicode+toolOverhead+64*(body.messages?.length || 1)+max_tokens
}
async function relay({route,sessionId,key,signal,gatewayURL,beforeRequest,onTurnStart=()=>{},onStreamProgress=()=>{},onUpstreamError=()=>{}}) {
  const model=`${route.provider}/${route.model}`
  const localKey=randomBytes(24).toString('hex')
  let reserved=0, prevInputCost=0, observed=0, chain=Promise.resolve()
  const server=http.createServer((req,res)=>{
    const reject=code=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:'受控运行请求已拒绝',type:'gateway_error'}}))}
    if(req.method!=='POST' || req.url!=='/v1/chat/completions' || req.headers.authorization!=='Bearer '+localKey) return reject(403)
    const chunks=[]
    let size=0, aborted=false
    req.on('data',part=>{
      if(aborted) return
      size+=part.length
      if(size>(route.max_request_bytes ?? dshBudget().max_request_bytes)) {aborted=true; reject(413)}
      else chunks.push(part)
    })
    req.on('end',()=>{
      if(aborted) return
      chain=chain.then(async()=>{
        let delta=0, counted=false
        try {
          const data=JSON.parse(Buffer.concat(chunks))
          if(data.model!==model || !Array.isArray(data.messages)) return reject(403)
          data.max_tokens=Math.min(Number.isSafeInteger(data.max_tokens) && data.max_tokens>0 ? data.max_tokens : 16384,16384)
          // Single-turn preflight + incremental multi-turn budget (prior history hits prompt cache; Magpie key enforces hard token cap).
          const cost=estimateTurn(data)
          if(cost>route.token_limit) return reject(429)
          const inputEst=Math.max(0,cost-data.max_tokens)
          delta=prevInputCost>0 ? Math.max(600,inputEst-Math.floor(prevInputCost*0.85))+1024 : Math.min(cost,Math.max(1024,inputEst+1024))
          if(reserved+delta>route.token_limit) return reject(429)
          reserved+=delta
          prevInputCost=inputEst
          counted=true
          // Use a chunk-sliding idle watchdog (90s for first byte or between SSE chunks, 15m per-turn ceiling)
          // instead of a fixed 45s wall-clock timeout, so actively streaming long articles never get cut mid-reply (ECONNRESET)!
          const chunkIdleMs=route.provider==='auto' ? 120000 : 90000
          const turnWatchdog=new AbortController()
          const turnMaxTimer=setTimeout(()=>turnWatchdog.abort(),15*60*1000)
          turnMaxTimer.unref?.()
          let turnIdleTimer=null
          const touchTurn=()=>{
            if(turnIdleTimer) clearTimeout(turnIdleTimer)
            turnIdleTimer=setTimeout(()=>turnWatchdog.abort(),chunkIdleMs)
            turnIdleTimer.unref?.()
          }
          touchTurn()
          const requestSignal=signal ? AbortSignal.any([signal,turnWatchdog.signal]) : turnWatchdog.signal
          const curRound=observed+1
          beforeRequest()
          observed++
          try {onTurnStart(curRound,model)} catch {}
          try {
            const result=await fetch(gatewayURL+'/v1/chat/completions',{
              method:'POST',redirect:'error',signal:requestSignal,
              headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','User-Agent':'dsh/agent-console',
                'X-Session-Id':sessionId},body:JSON.stringify(data)
            })
            touchTurn()
            if(!result.ok) {
              try {onUpstreamError(curRound,result.status)} catch {}
            }
            res.writeHead(result.status,{'Content-Type':result.headers.get('content-type') || 'application/json'})
            if(result.body) {
              let tail='', recentSse='', actualBilled=null, streamBytes=0, lastHeartbeatAt=Date.now()
              const tap=new Transform({
                transform(chunk,enc,cb) {
                  touchTurn()
                  streamBytes+=chunk.length
                  const str=chunk.toString('utf8')
                  tail=(tail+str).slice(-4096)
                  recentSse=(recentSse+str).slice(-3072)
                  const m=tail.match(/"total_tokens"\s*:\s*(\d+)/g)
                  if(m) {
                    const last=m.at(-1).match(/(\d+)/)
                    if(last) actualBilled=Number(last[1])
                  }
                  const nowMs=Date.now()
                  if(result.ok && nowMs-lastHeartbeatAt>=8000) {
                    lastHeartbeatAt=nowMs
                    try {onStreamProgress(curRound,extractSseDeltaPreview(recentSse),streamBytes)} catch {}
                  }
                  cb(null,chunk)
                }
              })
              await pipeline(Readable.fromWeb(result.body),tap,res)
              if(Number.isSafeInteger(actualBilled) && actualBilled>=0 && actualBilled<delta) {
                reserved=Math.max(0,reserved-delta+actualBilled)
              }
            } else res.end()
          } finally {
            clearTimeout(turnMaxTimer)
            if(turnIdleTimer) clearTimeout(turnIdleTimer)
          }
        } catch {
          if(counted && observed===0) reserved=Math.max(0,reserved-delta)
          if(!res.headersSent) reject(502)
          else res.destroy()
        }
      })
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {server,port:server.address().port,localKey,observed:()=>observed}
}
function seedSession(home,cwd,id) {
  // DSH 0.2 headless only adopts an already persisted session. Seed an empty v4 log.
  const project=cwd.replace(/[/\\:]+/g,'-').replace(/[^A-Za-z0-9._-]/g,c=>'~'+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0'))
    .replace(/^-+/,'').slice(0,251) || 'root'
  const dir=path.join(home,'sessions',`--${project}--`,id)
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const version=4, header={type:'session',version,id,createdAt:Date.now(),cwd,isSeeded:false,delegationDepth:0}
  const sessionFile=path.join(dir,`session.v${version}.jsonl`)
  fs.writeFileSync(sessionFile,JSON.stringify(header)+'\n',{flag:'wx',mode:0o600})
  return sessionFile
}
const disabled=['tracking-assistant','session-title-llm','otel','session-telemetry-otel','llm-deepseek','llm-deepseek-account',
  'llm-retry','tool-bash','tool-pwsh','tool-jobs','tool-web','web','web-search-deepseek','web-deepseek-api','web-fetch-http',
  'tool-subagent','tool-subagent-fork','tool-subagent-control','tool-subagent-list-agents','tool-workflow','mcp-resources',
  'tool-skill','dsh-purge-redteam','dsh-purge-redteam-store','dsh-purge-redteam-ui']
const networkUnlockedEnabled=new Set(['tool-bash','tool-web','web','web-fetch-http'])
export function profile(home,port,model,{allowNetwork=false,allowLocalBash=false}={}) {
  const dir=path.join(home,'profiles','headless')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const tc=resolveDshToolchain()
  if(!tc) throw new Error('未找到 DSH 可执行文件')
  const installed=path.resolve(path.dirname(tc.realDsh),'../node_modules')
  fs.symlinkSync(installed,path.join(dir,'node_modules'),'dir')
  const patch=path.join(dir,'cordis.patch.yml')
  const unlocked=new Set([
    ...(allowNetwork ? networkUnlockedEnabled : []),
    ...(allowLocalBash ? ['tool-bash'] : [])
  ])
  const effDisabled=unlocked.size ? disabled.filter(id=>!unlocked.has(id)) : disabled
  const overlay=`- id: llm-pi-ai
  config:
    providers:
      hub:
        displayName: Hub
        apiKeyEnv: HUB_DSH_RELAY_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: ${asConfig(model)}
            name: ${asConfig(model)}
            input: [text]
            contextWindow: 131072
            maxTokens: 16384
- id: agent-default-model
  config:
    provider: hub
    model: ${asConfig(model)}
- id: session-persistence-jsonl
  config:
    root: ${asConfig(path.join(home,'sessions'))}
    compression: none
`+effDisabled.map(id=>`- id: ${id}\n  disabled: true\n`).join('')
  fs.writeFileSync(patch,overlay,{flag:'wx',mode:0o600})
}
function resolveWorktreeGitPaths(cwd,repoPath=null) {
  const readPaths=[], writePaths=[]
  try {
    const dotGit=path.join(cwd,'.git')
    if(fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
      const raw=fs.readFileSync(dotGit,'utf8').trim()
      const m=raw.match(/^gitdir:\s*(.+)$/i)
      if(m) {
        const wtGit=fs.realpathSync(path.resolve(cwd,m[1].trim()))
        readPaths.push(wtGit)
        writePaths.push(wtGit)
        const maybeCommon=path.resolve(wtGit,'../..')
        if(path.basename(path.dirname(wtGit))==='worktrees' && fs.existsSync(maybeCommon)) {
          readPaths.push(fs.realpathSync(maybeCommon))
        }
      }
    }
  } catch {}
  try {
    if(repoPath && fs.existsSync(path.join(repoPath,'.git'))) {
      readPaths.push(fs.realpathSync(path.join(repoPath,'.git')))
    }
    if(repoPath && fs.existsSync(path.join(repoPath,'node_modules'))) {
      readPaths.push(fs.realpathSync(path.join(repoPath,'node_modules')))
    }
  } catch {}
  return {readPaths:[...new Set(readPaths)],writePaths:[...new Set(writePaths)]}
}
export function seatbelt(home,cwd,workspace,port,repoPath=null,{allowNetwork=false,task=null,sandboxPolicy=null}={}) {
  const tc=resolveDshToolchain()
  const dshInstall=tc?.installRoot || path.resolve(process.execPath,'../..')
  const gitPaths=resolveWorktreeGitPaths(cwd,repoPath)
  const policy=sandboxPolicy || resolveSandboxPolicy(task,{cwd,workspace,repoPath,allowNetwork})
  const ext=buildSeatbeltSandboxExtensions(policy,{preservePaths:[home,cwd,workspace].filter(Boolean)})
  const paths=[...new Set([home,cwd,workspace,...gitPaths.readPaths,dshInstall,...ext.extraReadPaths,'/System','/usr/lib','/usr/share','/Library/Apple','/private/etc','/private/var/db/timezone','/dev','/bin','/usr/bin'].filter(Boolean))]
  const writeSubs=[...new Set([home,cwd,...(workspace && workspace!==cwd ? [workspace] : []),...gitPaths.writePaths].filter(Boolean))].map(p=>`(subpath ${asConfig(p)})`).join(' ')
  const netRules=allowNetwork
    ? `(allow network-outbound)
(allow system-socket)
(allow file-read* (literal "/private/var/run/mDNSResponder"))`
    : `(allow network-outbound (remote ip "localhost:${port}"))`
  const extraRulesBlock=ext.extraRules.length ? '\n'+ext.extraRules.join('\n') : ''
  return `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read mach-lookup)
(allow process-info* signal (target self))
(allow process-info* signal (target same-sandbox))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable ${paths.map(p=>`(subpath ${asConfig(p)})`).join(' ')})
(allow file-write* ${writeSubs} (literal "/dev/null"))
${netRules}${extraRulesBlock}`
}
export async function dshRun({task,cwd,workspace,privateDir,brief,route,key,signal,log,beforeRequest=()=>{},gatewayURL='http://127.0.0.1:3425',idleTimeoutMs=taskBudget(task).idleTimeoutMs,maxCeilingMs=taskBudget(task).maxCeilingMs}) {
  if(!dshAvailable() || route.kind!=='free') throw new Error('DSH 受控执行环境不可用')
  const watchdog=new AbortController()
  const maxTimer=setTimeout(()=>watchdog.abort(),maxCeilingMs)
  maxTimer.unref?.()
  let idleTimer=null
  const resetIdle=()=>{
    if(idleTimer) clearTimeout(idleTimer)
    idleTimer=setTimeout(()=>watchdog.abort(),idleTimeoutMs)
    idleTimer.unref?.()
  }
  resetIdle()
  const control=signal ? AbortSignal.any([signal,watchdog.signal]) : watchdog.signal
  const sessionId=task.run_id
  const home=fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(privateDir),'dsh-')))
  const allowNetwork=isNetworkGateApproved(task)
  const modelLabel=`${route.provider}/${route.model}`
  const progressEntries=[]
  const syncAutoProgress=line=>{
    if(!workspace) return
    progressEntries.push(`- \`${east8Clock()}\` ${line}`)
    const progFile=path.join(workspace,'PROGRESS.md')
    try {
      if(fs.existsSync(progFile)) {
        const existing=fs.readFileSync(progFile,'utf8')
        if(!existing.startsWith('# DSH 实时执行进度')) return
      }
      const body=['# DSH 实时执行进度','', ...progressEntries.slice(-40),''].join('\n')
      fs.writeFileSync(progFile,body,{mode:0o600})
    } catch {}
  }
  let gateway, sessionPollTimer=null
  try {
    cwd=fs.realpathSync(cwd)
    const wsReal=workspace ? fs.realpathSync(workspace) : cwd
    const pathRoots=[cwd,wsReal,task?.repository].filter(Boolean)
    gateway=await relay({
      route,sessionId,key,signal:control,gatewayURL,
      beforeRequest:()=>{resetIdle();beforeRequest()},
      onTurnStart:(round,mdl)=>{
        resetIdle()
        log(`正在提交 DSH 模型请求 第 ${round} 轮 (${mdl})`)
      },
      onStreamProgress:(round,preview,bytes)=>{
        resetIdle()
        const kb=(bytes/1024).toFixed(1)
        log(preview
          ? `[第 ${round} 轮 · 流式生成中] ${preview}（已收 ${kb} KB）`
          : `[第 ${round} 轮 · 流式生成中] 正在接收模型长输出（已收 ${kb} KB）…`)
      },
      onUpstreamError:(round,status)=>{
        log(`[第 ${round} 轮] 上游模型网关返回 HTTP ${status}`)
      }
    })
    const sbPolicy=resolveSandboxPolicy(task,{cwd,workspace:wsReal,repoPath:task?.repository,allowNetwork})
    const linkedNm=task?.repository ? linkWorktreeNodeModulesReadOnly(cwd,task.repository) : []
    const sessionFile=seedSession(home,cwd,sessionId)
    profile(home,gateway.port,modelLabel,{allowNetwork,allowLocalBash:sbPolicy.allowLocalServer || sbPolicy.allowHeadlessBrowser})
    const writeRoots=[...new Set([home,cwd,...(wsReal && wsReal!==cwd ? [wsReal] : [])])]
    const audit=writeSandboxAudit(wsReal,sbPolicy,{writeRoots,linkedNodeModules:linkedNm,adapter:'dsh-seatbelt'})
    log(`已启动 DSH 受控沙箱 · 模型 ${modelLabel}`)
    if(audit.mode==='declared_grants' || linkedNm.length) {
      log(`[沙箱放行审计] mode=${audit.mode} local_server=${audit.local_server_allowed} headless_browser=${audit.headless_browser_allowed} ro_paths=${audit.declared_readonly_paths.length} linked_nm=${linkedNm.length}`)
    }
    syncAutoProgress(`启动 DSH 会话 · 模型 \`${modelLabel}\``)
    if(allowNetwork) log('🌐 已按管理员门禁裁决放开 DSH 外网与在线检索插件（文件系统写入仍限定在工作区）')
    control.throwIfAborted()

    let sessionOffset=0, sessionRem=''
    const seenSeq=new Set()
    const flushSessionLines=()=>{
      try {
        if(!fs.existsSync(sessionFile)) return
        const st=fs.statSync(sessionFile)
        if(st.size<=sessionOffset) return
        resetIdle()
        const fd=fs.openSync(sessionFile,'r')
        let chunk=''
        try {
          const len=st.size-sessionOffset
          const buf=Buffer.allocUnsafe(len)
          const bytesRead=fs.readSync(fd,buf,0,len,sessionOffset)
          if(bytesRead>0) {
            sessionOffset+=bytesRead
            chunk=buf.subarray(0,bytesRead).toString('utf8')
          }
        } finally {
          fs.closeSync(fd)
        }
        if(!chunk) return
        const combined=sessionRem+chunk
        const parts=combined.split('\n')
        sessionRem=parts.pop() ?? ''
        for(const rawLine of parts) {
          const trimmed=rawLine.trim()
          if(!trimmed) continue
          let entry
          try {entry=JSON.parse(trimmed)} catch {continue}
          if(Number.isInteger(entry.seq)) {
            if(seenSeq.has(entry.seq)) continue
            seenSeq.add(entry.seq)
          }
          for(const item of summarizeDshSessionEntry(entry,{roots:pathRoots})) {
            log(item.log)
            if(item.progress) syncAutoProgress(item.log)
          }
        }
      } catch {}
    }
    sessionPollTimer=setInterval(flushSessionLines,450)
    sessionPollTimer.unref?.()

    const tc=resolveDshToolchain()
    if(!tc) throw new Error('DSH 受控执行环境不可用')
    const nmBinDirs=sbPolicy.repoNodeModulesPaths.map(nm=>path.join(nm,'.bin')).filter(p=>fs.existsSync(p))
    const dshPath=[...new Set([tc.binDir,path.dirname(tc.nodeBin),...resolveNodeBinDirs(),...nmBinDirs])].join(':')
    const env={HOME:home,DSH_HOME:home,TMPDIR:home,PATH:dshPath,LANG:'en_US.UTF-8',
      DSH_PERMISSION_MODE:'workspace-write',HUB_DSH_RELAY_KEY:gateway.localKey,
      ...(sbPolicy.repoNodeModulesPaths.length ? {NODE_PATH:sbPolicy.repoNodeModulesPaths.join(':')} : {})}
    const execArgs=tc.isShellWrapper
      ? [tc.dshEntry,'--profile','headless','--json','--session-id',sessionId,'-']
      : [tc.nodeBin,tc.dshEntry,'--profile','headless','--json','--session-id',sessionId,'-']
    const child=spawn(sandbox,['-p',seatbelt(home,cwd,wsReal,gateway.port,task?.repository,{allowNetwork,task,sandboxPolicy:sbPolicy}),...execArgs],
      {cwd,env,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']})
    const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve(code ?? signal))})
    const stop=()=>{
      if(process.platform!=='win32' && child.pid) {
        try {process.kill(-child.pid,'SIGKILL')} catch {}
      }
      try {child.kill('SIGKILL')} catch {}
    }
    control.addEventListener('abort',stop,{once:true})
    let reply='', matched=false, error='', firstFatalStderr=''
    const lines=createInterface({input:child.stdout})
    lines.on('line',line=>{
      resetIdle()
      let event
      try {event=JSON.parse(line)} catch {return}
      if(event.type==='session') matched=event.sessionId===sessionId
      if(event.type==='final' && typeof event.text==='string') reply=event.text
      if(event.type==='error') {
        error=String(event.message || '').slice(0,400)
        if(error) log(`[DSH 异常] ${compactDshText(error,180)}`)
      }
    })
    const diagnostics=createInterface({input:child.stderr})
    diagnostics.on('line',line=>{
      resetIdle()
      const clean=sanitizeDshStderrLine(line)
      if(!clean) return
      if(/^dsh:\s*/i.test(clean)) error=clean
      else if(!firstFatalStderr && !isIgnorableDshStderrLine(clean)) firstFatalStderr=clean
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(brief)
    let code
    try {code=await exited} finally {
      if(sessionPollTimer) clearInterval(sessionPollTimer)
      flushSessionLines()
      clearTimeout(maxTimer)
      if(idleTimer) clearTimeout(idleTimer)
      control.removeEventListener('abort',stop)
      lines.close()
      diagnostics.close()
      stop()
    }
    if(code!==0 || !matched || !reply.trim()) return {error:true,requests:gateway.observed(),detail:'DSH 未完成：'+(error || firstFatalStderr || String(code))}
    fs.writeFileSync(path.join(workspace,'REPLY.md'),reply+'\n',{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    syncAutoProgress(`✓ 已生成最终回执 REPLY.md（共 ${gateway.observed()} 轮模型请求）`)
    log('DSH 会话已返回完整结果')
    return {requests:gateway.observed(),detail:'DSH 返回结果，等待 Magpie 用量核对'}
  } finally {
    if(sessionPollTimer) clearInterval(sessionPollTimer)
    gateway?.server.close()
    gateway?.server.closeAllConnections()
    try {fs.rmSync(home,{recursive:true,force:true})} catch(e) {log('DSH 临时目录清理失败 '+e.code)}
  }
}
