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
import {cli} from '../config.mjs'
import {isNetworkGateApproved} from '../gate-question.mjs'
import {
  buildSeatbeltSandboxExtensions,
  linkWorktreeNodeModulesReadOnly,
  resolveNodeBinDirs,
  resolveSandboxPolicy,
  writeSandboxAudit
} from '../sandbox-policy.mjs'

const shanghaiClockFmt=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Shanghai',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false
})
function east8Clock(date=new Date()) {
  const p={}
  for(const x of shanghaiClockFmt.formatToParts(date)) p[x.type]=x.value
  return `${p.hour==='24'?'00':p.hour}:${p.minute}:${p.second}`
}

function cleanSnippet(raw,maxLen=140) {
  const txt=String(raw || '')
    .replace(/```[\s\S]*?```/g,' [代码块] ')
    .replace(/^#+\s*/gm,'')
    .replace(/\s+/g,' ')
    .trim()
  if(!txt) return ''
  return txt.length>maxLen ? txt.slice(0,maxLen-1)+'…' : txt
}

function shortenPathInCmd(text,roots=[]) {
  let out=String(text || '').trim()
  for(const r of roots) {
    if(r) out=out.split(r+'/').join('').split(r).join('.')
  }
  return out
}

function formatShellCommand(rawCmd,roots=[]) {
  let cmd=''
  if(Array.isArray(rawCmd)) {
    if(rawCmd.length>=3 && /^(?:\/bin\/|\/usr\/bin\/)?(?:zsh|bash|sh)$/i.test(rawCmd[0]) && /^-[a-z]*c$/i.test(rawCmd[1])) {
      cmd=String(rawCmd.slice(2).join(' '))
    } else {
      cmd=rawCmd.map(x=>String(x)).join(' ')
    }
  } else {
    cmd=String(rawCmd || '')
  }
  cmd=shortenPathInCmd(cmd,roots)
    .replace(/^(?:cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*)+/i,'')
    .replace(/\s+/g,' ')
    .trim()
  return cleanSnippet(cmd,120)
}

function parsePatchFiles(patchText,roots=[]) {
  const actions=[]
  const re=/^\*\*\*\s+(Update|Add|Delete|Move to)\s+File:\s*(.+)$/gm
  let m
  while((m=re.exec(String(patchText || '')))!==null) {
    const verb=m[1]==='Add'?'新增':m[1]==='Delete'?'删除':'更新'
    const file=shortenPathInCmd(m[2].trim(),roots)
    if(file) actions.push(`${verb} ${file}`)
  }
  return [...new Set(actions)]
}

export function extractCodexResponseSummaries(rawPayload,{roots=[]}={}) {
  const src=String(rawPayload || '').trim()
  if(!src) return {lines:[],usage:null}
  const items=[]
  let usage=null

  if(src.startsWith('{')) {
    try {
      const obj=JSON.parse(src)
      if(Array.isArray(obj.output)) items.push(...obj.output)
      if(obj.usage && typeof obj.usage==='object') usage=obj.usage
    } catch {}
  } else {
    for(const rawLine of src.split('\n')) {
      const trimmed=rawLine.trim()
      if(!trimmed.startsWith('data:')) continue
      const jsonPart=trimmed.slice(5).trim()
      if(!jsonPart || jsonPart==='[DONE]') continue
      try {
        const ev=JSON.parse(jsonPart)
        if(ev.type==='response.output_item.done' && ev.item) items.push(ev.item)
        else if(ev.type==='response.completed' && ev.response) {
          if(!items.length && Array.isArray(ev.response.output)) items.push(...ev.response.output)
          if(ev.response.usage) usage=ev.response.usage
        }
      } catch {}
    }
  }

  const lines=[]
  for(const item of items) {
    if(!item || typeof item!=='object') continue
    if(item.type==='reasoning') {
      const texts=(Array.isArray(item.summary)?item.summary:[])
        .map(s=>s?.text || s?.summary_text || '')
        .filter(Boolean)
      const brief=cleanSnippet(texts.join(' ； '),130)
      if(brief) lines.push(`[思考] ${brief}`)
    } else if(item.type==='message') {
      const texts=(Array.isArray(item.content)?item.content:[])
        .map(c=>c?.text || c?.output_text || '')
        .filter(Boolean)
      const brief=cleanSnippet(texts.join(' '),150)
      if(brief) lines.push(`[进展] ${brief}`)
    } else if(item.type==='custom_tool_call') {
      if(item.name==='apply_patch') {
        const files=parsePatchFiles(item.input,roots)
        lines.push(files.length
          ? `[修改文件] ${files.slice(0,4).join('、')}${files.length>4?` 等 ${files.length} 项`:''}`
          : '[修改文件] 应用代码补丁 (apply_patch)')
      } else if(item.name) {
        lines.push(`[调用工具] ${item.name}`)
      }
    } else if(item.type==='local_shell_call') {
      const cmd=formatShellCommand(item.action?.command,roots)
      if(cmd) lines.push(`[执行命令] ${cmd}`)
    } else if(item.type==='function_call') {
      const name=String(item.name || '')
      let args={}
      try {args=JSON.parse(item.arguments || '{}')} catch {}
      if(name==='apply_patch' || typeof args.patch==='string') {
        const files=parsePatchFiles(args.patch || item.arguments,roots)
        lines.push(files.length
          ? `[修改文件] ${files.slice(0,4).join('、')}${files.length>4?` 等 ${files.length} 项`:''}`
          : '[修改文件] 应用代码补丁')
      } else if(/^(?:shell|exec_command|container\.exec|local_shell|run_command|bash)$/i.test(name) || args.cmd || args.command) {
        const cmd=formatShellCommand(args.cmd || args.command,roots)
        lines.push(cmd ? `[执行命令] ${cmd}` : `[执行命令] ${name}`)
      } else if(name==='write_stdin') {
        const chars=cleanSnippet(args.chars || '',60)
        if(chars) lines.push(`[终端输入] ${chars}`)
      } else if(name) {
        lines.push(`[调用工具] ${name}`)
      }
    }
  }
  return {lines:[...new Set(lines)],usage}
}

const sandbox='/usr/bin/sandbox-exec'
const executable=path.resolve(path.dirname(cli),'../CodexCLI.app/Contents/MacOS/codex')
const model='gpt-6-luna'
const requestLimit=160
const singleRequestLimit=6*1024*1024
const inputLimit=96*1024*1024
const allowedKinds=new Set(['auto-group','balance','subscription','codex-free'])

export function codexAvailable() {
  return process.platform==='darwin' && [sandbox,executable].every(file=>fs.existsSync(file))
}

function eligibleAccount(directory,account) {
  try {
    const settings=JSON.parse(fs.readFileSync(path.join(directory,'settings.json'),'utf8'))
    const logins=JSON.parse(fs.readFileSync(path.join(directory,'logins.json'),'utf8'))
    const matches=logins.filter(row=>row.agent==='codex' && row.user?.toLowerCase()===account.toLowerCase())
    if(matches.length!==1) return false
    const login=matches[0]
    return login.on===true && login.plan==='free' && typeof login.id==='string' &&
      (settings.codexAutoReset===undefined || Array.isArray(settings.codexAutoReset)) &&
      ![login.id,login.user].some(id=>settings.codexAutoReset?.includes(id) || settings.codexAutoResetOnly?.[id])
  } catch {return false}
}

export function codexFreeRoute(snapshot,directory) {
  const provider=snapshot.providers.find(p=>p.id==='codex')
  if(!provider || provider.off || !provider.models.includes(model)) return null
  const row=snapshot.rows.find(r=>{
    if(r.provider!=='codex' || r.plan!=='free' || !r.healthy || r.availability!=='verified' ||
      typeof r.account!=='string' || !/^[^,\s!][^,\r\n*]*$/.test(r.account) ||
      !(Date.now()-Date.parse(r.provider_read_at)<15*60000) ||
      (r.active_until_utc && !(Date.parse(r.active_until_utc)>Date.now()))) return false
    const windows=r.windows.filter(w=>w.name!=='Image generation')
    return windows.some(w=>w.pool==='primary') && windows.every(w=>w.remaining_pct>=20 &&
      Date.now()-Date.parse(w.provider_read_at)<15*60000 && Date.parse(w.resets_at_utc)>Date.now()) &&
      eligibleAccount(directory,r.account)
  })
  return row ? {kind:'codex-free',provider:'codex',model,account:row.account,account_id:row.account_id,
    token_limit:120000,cost_limit_usd:0} : null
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

export function seatbelt(home,cwd,port,{binary=executable,writeWorkspace=true,workspace=null,repoPath=null,allowNetwork=false,task=null,sandboxPolicy=null}={}) {
  const gitPaths=resolveWorktreeGitPaths(cwd,repoPath)
  const policy=sandboxPolicy || resolveSandboxPolicy(task,{cwd,workspace,repoPath,allowNetwork})
  const ext=buildSeatbeltSandboxExtensions(policy,{preservePaths:[home,cwd,workspace].filter(Boolean)})
  const paths=[...new Set([home,cwd,workspace,...gitPaths.readPaths,path.dirname(binary),...ext.extraReadPaths,'/System','/usr/lib','/usr/share','/Library/Apple',
    '/private/etc','/private/var/db/timezone','/dev','/bin','/usr/bin'].filter(Boolean))]
  const writeDirs=[...new Set([cwd,...(workspace && workspace!==cwd ? [workspace] : []),...gitPaths.writePaths].filter(Boolean))]
  const extraWrite=writeWorkspace ? writeDirs.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ') : ''
  const netRules=allowNetwork
    ? `(allow network-outbound)
(allow system-socket)
(allow file-read* (literal "/private/var/run/mDNSResponder"))
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))`
    : `(allow network-outbound (remote ip "localhost:${port}"))`
  const extraRulesBlock=ext.extraRules.length ? '\n'+ext.extraRules.join('\n') : ''
  return `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow process-info* signal (target self))
(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable ${paths.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ')})
(allow file-write* (subpath ${JSON.stringify(home)}) ${extraWrite} (literal "/dev/null"))
${netRules}${extraRulesBlock}`
}

export async function codexRun({task,cwd,workspace,privateDir,brief,route,key,signal,log,beforeRequest,
  checkRoute,gatewayURL='http://127.0.0.1:3425',idleTimeoutMs=taskBudget(task).idleTimeoutMs,maxCeilingMs=taskBudget(task).maxCeilingMs}) {
  if(!codexAvailable() || !allowedKinds.has(route?.kind)) throw new Error('Codex 受控执行环境不可用')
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
  const home=fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(privateDir),'codex-')))
  const relayKey=randomBytes(24).toString('hex')
  const scopedModel=`${route.provider}/${route.model}`
  let requests=0, bytes=0, inFlight=false
  let rejectedStatus, upstreamStatus
  const seenToolCallIds=new Set()
  let succeededToolOutputs=0, sandboxDeniedOutputs=0
  const progressEntries=[]
  const syncAutoProgress=line=>{
    if(!workspace) return
    progressEntries.push(`- \`${east8Clock()}\` ${line}`)
    const progFile=path.join(workspace,'PROGRESS.md')
    try {
      if(fs.existsSync(progFile)) {
        const existing=fs.readFileSync(progFile,'utf8')
        if(!existing.startsWith('# Codex 实时执行进度')) return
      }
      const body=['# Codex 实时执行进度','', ...progressEntries.slice(-40),''].join('\n')
      fs.writeFileSync(progFile,body,{mode:0o600})
    } catch {}
  }
  const relay=http.createServer(async(req,res)=>{
    const reject=(status,message)=>{
      rejectedStatus=status
      res.writeHead(status,{'Content-Type':'application/json'})
      res.end(JSON.stringify({error:{message}}))
    }
    if(req.method!=='POST' || req.url!=='/v1/responses' || req.headers.authorization!=='Bearer '+relayKey) {
      return reject(403,'Hub 仅允许受控 Responses 请求')
    }
    if(inFlight || requests>=requestLimit || bytes>=inputLimit || !checkRoute()) {
      return reject(429,'Codex 线路余量或本次运行预算已触及保护线')
    }
    inFlight=true
    try {
      const chunks=[]
      let size=0
      for await(const part of req) {
        size+=part.length
        if(size>singleRequestLimit || bytes+size>inputLimit) return reject(413,'Codex 本次运行请求体超出预算')
        chunks.push(part)
      }
      const data=JSON.parse(Buffer.concat(chunks))
      if(Array.isArray(data.input)) {
        for(const item of data.input) {
          if(!item || !['function_call_output','local_shell_call_output','custom_tool_call_output'].includes(item.type)) continue
          const callKey=item.call_id || item.id || `${item.type}:${seenToolCallIds.size}`
          if(seenToolCallIds.has(callKey)) continue
          seenToolCallIds.add(callKey)
          const outText=typeof item.output==='string' ? item.output : JSON.stringify(item.output ?? '')
          if(/sandbox-exec:\s*sandbox_apply:\s*Operation not permitted|file system sandbox blocked open\(\)/i.test(outText)) {
            sandboxDeniedOutputs++
          } else {
            succeededToolOutputs++
          }
        }
      }
      const allowNetGate=isNetworkGateApproved(task)
      const allowedTools=allowNetGate
        ? ['function','custom','web_search','web_search_preview']
        : ['function','custom']
      if(data.model!==scopedModel || data.previous_response_id || data.conversation || data.background ||
        (data.service_tier && data.service_tier!=='default') ||
        data.tools?.some(tool=>!allowedTools.includes(tool.type))) return reject(403,'Codex 模型或请求超出准入范围')
      if(route.effort) data.reasoning={...(data.reasoning && typeof data.reasoning==='object'?data.reasoning:{}),effort:route.effort}
      data.store=false
      const requestSignal=AbortSignal.any([control,AbortSignal.timeout(180000)])
      requestSignal.throwIfAborted()
      const curRound=requests+1
      log(`正在提交 Codex 模型请求 ${curRound}/${requestLimit}`)
      resetIdle()
      beforeRequest()
      requests++
      bytes+=size
      const result=await fetch(gatewayURL+'/v1/responses',{
        method:'POST',redirect:'error',signal:requestSignal,
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json','User-Agent':'codex/agent-console',
          'X-Session-Id':task.run_id},body:JSON.stringify(data)
      })
      if(!result.ok) upstreamStatus=result.status
      res.writeHead(result.status,{'Content-Type':result.headers.get('content-type') || 'application/json'})
      if(result.body) {
        const respCap=[]
        let respCapBytes=0
        const maxCap=512*1024
        const tap=new Transform({
          transform(chunk,enc,cb) {
            resetIdle()
            if(result.ok && respCapBytes<maxCap) {
              const slice=chunk.length+respCapBytes<=maxCap ? chunk : chunk.subarray(0,maxCap-respCapBytes)
              respCap.push(slice)
              respCapBytes+=slice.length
            }
            cb(null,chunk)
          }
        })
        await pipeline(Readable.fromWeb(result.body),tap,res)
        if(result.ok && respCapBytes>0) {
          try {
            const roots=[cwd,workspace,task?.repository].filter(Boolean)
            const {lines:stepLines,usage}=extractCodexResponseSummaries(Buffer.concat(respCap).toString('utf8'),{roots})
            for(const sl of stepLines) {
              log(`[第 ${curRound} 轮] ${sl}`)
              if(!sl.startsWith('[思考]')) syncAutoProgress(`[第 ${curRound} 轮] ${sl}`)
            }
            const totTok=Number(usage?.total_tokens)
            if(Number.isFinite(totTok) && totTok>0 && stepLines.length===0) {
              log(`[第 ${curRound} 轮] Codex 完成单轮推理（本轮 ${totTok.toLocaleString('en-US')} tok）`)
            }
          } catch {}
        }
      } else res.end()
    } catch {
      if(!res.headersSent) reject(502,'Codex 网关请求中断')
      else res.destroy()
    } finally {inFlight=false}
  })
  try {
    cwd=fs.realpathSync(cwd)
    relay.listen(0,'127.0.0.1')
    await once(relay,'listening')
    const port=relay.address().port
    const tmp=path.join(home,'tmp')
    fs.mkdirSync(tmp,{mode:0o700})
    const wsReal=workspace && fs.existsSync(workspace) ? fs.realpathSync(workspace) : null
    const readOnly=task.assignee==='codex-plan' || task.assignee==='codex-review'
    const allowNetwork=isNetworkGateApproved(task)
    const allowWebSearch=Boolean(allowNetwork && task?.spec?.gate_approval?.allow_web_search!==false)
    const sbPolicy=resolveSandboxPolicy(task,{cwd,workspace:wsReal,repoPath:task?.repository,allowNetwork})
    const linkedNm=!readOnly && task?.repository ? linkWorktreeNodeModulesReadOnly(cwd,task.repository) : []
    const nmBinDirs=sbPolicy.repoNodeModulesPaths.map(nm=>path.join(nm,'.bin')).filter(p=>fs.existsSync(p))
    const pathParts=[...resolveNodeBinDirs(),...nmBinDirs]
    const env={HOME:home,CODEX_HOME:home,TMPDIR:tmp,PATH:[...new Set(pathParts)].join(':'),SHELL:'/bin/sh',
      LANG:'en_US.UTF-8',HUB_CODEX_RELAY_KEY:relayKey,
      ...(sbPolicy.repoNodeModulesPaths.length ? {NODE_PATH:sbPolicy.repoNodeModulesPaths.join(':')} : {})}
    const reply=path.join(home,'REPLY.md')
    // Outer Seatbelt already enforces strict read-only confinement (writeWorkspace=false) for codex-plan/codex-review;
    // passing `-s read-only` inside an outer sandbox-exec triggers nested `sandbox_apply: Operation not permitted` on macOS.
    if(allowNetwork) log('🌐 已按管理员门禁裁决放开 Codex 外网与在线检索能力（文件系统写入仍限定在工作区）')
    const writeRoots=readOnly ? [home] : [...new Set([home,cwd,...(wsReal && wsReal!==cwd ? [wsReal] : [])])]
    const audit=writeSandboxAudit(wsReal,sbPolicy,{writeRoots,linkedNodeModules:linkedNm,adapter:'codex-seatbelt'})
    if(audit.mode==='declared_grants' || linkedNm.length) {
      log(`[沙箱放行审计] mode=${audit.mode} local_server=${audit.local_server_allowed} headless_browser=${audit.headless_browser_allowed} ro_paths=${audit.declared_readonly_paths.length} linked_nm=${linkedNm.length}`)
    }
    const args=['-a','never','exec','-C',cwd,'-s','danger-full-access','--ephemeral','--ignore-user-config',
      '--ignore-rules','--skip-git-repo-check','--color','never','-m',scopedModel,
      '-c',allowWebSearch?'web_search="live"':'web_search="disabled"','-c','features.hooks=false','-c','features.multi_agent=false',
      '-c','model_provider="hub_relay"',
      '-c',`model_providers.hub_relay={name="Hub",base_url="http://127.0.0.1:${port}/v1",env_key="HUB_CODEX_RELAY_KEY",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
      '-o',reply,'-']
    control.throwIfAborted()
    const child=spawn(sandbox,['-p',seatbelt(home,cwd,port,{writeWorkspace:!readOnly,workspace:wsReal,repoPath:task?.repository,allowNetwork,task,sandboxPolicy:sbPolicy}),executable,...args],
      {cwd,env,detached:true,stdio:['pipe','ignore','pipe']})
    let blockedBySandbox=false, invalidConfig=false, stderrHint=''
    const diagnostics=createInterface({input:child.stderr})
    diagnostics.on('line',line=>{
      resetIdle()
      blockedBySandbox ||= /permission denied|operation not permitted|sandbox_apply/i.test(line)
      invalidConfig ||= /unexpected argument|failed to load configuration|error loading config|invalid type/i.test(line)
      const trimmed=String(line || '').replace(/\x1b\[[0-9;]*[a-z]/gi,'').trim()
      if(trimmed && /error|unavailable|429|50[0234]|timeout|failed|拒绝|不可用|失败/i.test(trimmed)) {
        stderrHint=trimmed.slice(0,220)
      }
    })
    const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,reason)=>resolve(code ?? reason))})
    const stop=()=>{try {process.kill(-child.pid,'SIGKILL')} catch {}}
    control.addEventListener('abort',stop,{once:true})
    const inspectRepo=readOnly && cwd!==fs.realpathSync(workspace)
    child.stdin.on('error',()=>{})
    child.stdin.end((inspectRepo ? '当前目录为只读 Git 工作区，可只读查看文件与变更，严禁写入或修改任何文件。请将交付放在最终回复中。' :
      readOnly ? '仅分析下列输入，不调用工具。请将交付放在最终回复中。' :
      '仅在本任务目录执行。按下列验收标准交付，完成后说明结果。')+'\n\n'+brief)
    let code
    try {code=await exited} finally {
      clearTimeout(maxTimer)
      if(idleTimer) clearTimeout(idleTimer)
      control.removeEventListener('abort',stop)
      diagnostics.close()
      stop()
    }
    if(code!==0 || !requests || !fs.existsSync(reply)) {
      const reason=upstreamStatus ? `，Magpie HTTP ${upstreamStatus}` : rejectedStatus ? `，Relay HTTP ${rejectedStatus}` :
        blockedBySandbox ? '，权限受沙箱限制' : invalidConfig ? '，CLI 参数或配置无效' :
        stderrHint ? `，${stderrHint}` : ''
      return {error:true,upstreamStatus:upstreamStatus || null,detail:control.aborted?'Codex 运行已超时或停止':`Codex 未完成（退出 ${code}，转发 ${requests} 次${reason}）`}
    }
    if(inspectRepo && sandboxDeniedOutputs>0 && succeededToolOutputs===0) {
      return {
        error:true,
        detail:'源码走查受阻：沙箱拦截仓库只读命令（sandbox_apply / sandbox blocked），未能读取任何源码文件'
      }
    }
    const fd=fs.openSync(reply,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    let result
    try {
      const stat=fs.fstatSync(fd)
      if(!stat.isFile() || stat.nlink!==1 || stat.size>512*1024) throw new Error('Codex 回执文件无效')
      result=fs.readFileSync(fd,'utf8').trim()
    } finally {fs.closeSync(fd)}
    if(!result) return {error:true,detail:'Codex 未返回最终回执'}
    fs.writeFileSync(path.join(workspace,'REPLY.md'),result+'\n',
      {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    log('Codex 已返回最终回执')
    return {detail:'Codex 已完成，等待 Magpie 用量核对'}
  } finally {
    relay.close()
    relay.closeAllConnections()
    fs.rmSync(home,{recursive:true,force:true})
  }
}
