import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {isExplicitBundledCliPath,redactWorkerText,resolveBundledWinCodexBinary} from './config.mjs'
import {probeWinAgyAuth} from './health.mjs'
import {killProcessTree,spawnWinSafe} from './proc.mjs'

export function runStreamingProcess(cmd,args,{cwd,env,stdinText=null,signal=null,timeoutMs=15*60*1000,idleTimeoutMs=0,onLine=()=>{},platform=process.platform,spawnFn,killTreeFn=killProcessTree}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawnWinSafe(cmd,args,{cwd,env,stdio:['pipe','pipe','pipe'],windowsHide:true,platform,...(spawnFn ? {spawnFn} : {})})
    let stdout='', stderr='', finished=false
    let timer, idleTimer
    const cleanup=()=>{
      clearTimeout(timer)
      clearTimeout(idleTimer)
      signal?.removeEventListener('abort',onAbort)
    }
    const stop=(code,message,flags)=>{
      if(finished) return
      finished=true
      cleanup()
      killTreeFn(child,{platform})
      resolve({code,stdout,stderr:stderr+'\n'+message,...flags})
    }
    const onAbort=()=>stop(130,'任务已取消',{aborted:true})
    timer=setTimeout(()=>stop(124,'执行超时',{timedOut:true}),timeoutMs)
    const refreshIdle=()=>{
      if(!idleTimeoutMs || finished) return
      if(idleTimer) idleTimer.refresh()
      else idleTimer=setTimeout(()=>stop(124,'执行无输出超时',{timedOut:true}),idleTimeoutMs)
    }
    refreshIdle()
    if(signal) {
      if(signal.aborted) return onAbort()
      signal.addEventListener('abort',onAbort,{once:true})
    }
    const feed=chunk=>{
      refreshIdle()
      const text=chunk.toString('utf8')
      for(const line of text.split(/\r?\n/)) {
        if(line.trim()) onLine(line)
      }
      return text
    }
    child.stdout.on('data',d=>{stdout+=feed(d)})
    child.stderr.on('data',d=>{stderr+=feed(d)})
    child.on('error',err=>{
      if(finished) return
      finished=true
      cleanup()
      reject(err)
    })
    child.on('close',code=>{
      if(finished) return
      finished=true
      cleanup()
      resolve({code:code ?? 1,stdout,stderr,timedOut:false,aborted:false})
    })
    if(stdinText!==null) child.stdin.write(stdinText)
    child.stdin.end()
  })
}

function processBudget(executionBudget) {
  const valid=ms=>Number.isSafeInteger(ms) && ms>0 && ms<=2147483647
  const {maxCeilingMs,idleTimeoutMs}=executionBudget || {}
  return {
    ...(valid(maxCeilingMs) && {timeoutMs:maxCeilingMs}),
    ...(valid(idleTimeoutMs) && {idleTimeoutMs})
  }
}

export function parseTokensHint(text) {
  const clean=String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g,'')
  if(!clean.trim()) return null
  const toInt=raw=>{
    const n=Number(String(raw || '').replaceAll(',','').trim())
    return Number.isSafeInteger(n) && n>=0 ? n : null
  }
  // 1) Codex CLI footer: "tokens used\n12,345" or "tokens used: 12,345" (prefer last occurrence)
  let lastCodex=null
  const codexRe=/tokens used\s*[:=]?\s*(?:\r?\n\s*)?(\d[\d,]*)/gi
  let m
  while((m=codexRe.exec(clean))!==null) {
    const n=toInt(m[1])
    if(n!==null) lastCodex=n
  }
  if(lastCodex!==null) return lastCodex

  // 2) JSON / key-value total_tokens (prefer last occurrence)
  let lastTotal=null
  const totalRe=/["']?total[_\s-]?tokens["']?\s*[:=]\s*["']?(\d[\d,]*)["']?/gi
  while((m=totalRe.exec(clean))!==null) {
    const n=toInt(m[1])
    if(n!==null) lastTotal=n
  }
  if(lastTotal!==null) return lastTotal

  // 3) Sum JSON/JSONL usage input_tokens + output_tokens pairs (e.g. turn.completed)
  let sumPairs=0, pairCount=0
  const pairRe=/"input_tokens"\s*:\s*(\d+)[^}\n]{0,200}?"output_tokens"\s*:\s*(\d+)|"output_tokens"\s*:\s*(\d+)[^}\n]{0,200}?"input_tokens"\s*:\s*(\d+)/gi
  while((m=pairRe.exec(clean))!==null) {
    const a=toInt(m[1] ?? m[3]), b=toInt(m[2] ?? m[4])
    if(a!==null && b!==null) {
      sumPairs+=a+b
      pairCount++
    }
  }
  if(pairCount>0) return sumPairs
  return null
}

function extractAgyStreamReply(stdoutText) {
  const lines=String(stdoutText || '').split(/\r?\n/)
  let lastResultText=''
  const assistantChunks=[]
  let streamTokens=0
  let hasStreamTokens=false
  let sawJsonEvent=false
  for(const raw of lines) {
    const trimmed=raw.trim()
    if(!trimmed.startsWith('{')) continue
    let ev
    try {ev=JSON.parse(trimmed)} catch {continue}
    if(!ev || typeof ev!=='object') continue
    sawJsonEvent=true
    if(ev.type==='result' && typeof ev.result==='string' && ev.result.trim()) {
      lastResultText=ev.result.trim()
    } else if(ev.type==='assistant' && Array.isArray(ev.message?.content)) {
      for(const part of ev.message.content) {
        if(part?.type==='text' && typeof part.text==='string' && part.text.trim()) {
          assistantChunks.push(part.text.trim())
        }
      }
    }
    const usage=ev.usage || ev.message?.usage
    if(usage && (Number.isFinite(usage.input_tokens) || Number.isFinite(usage.output_tokens))) {
      streamTokens+=(Number(usage.input_tokens) || 0)+(Number(usage.output_tokens) || 0)
      hasStreamTokens=true
    }
  }
  const reply=lastResultText || assistantChunks.join('\n\n').trim()
  return {sawJsonEvent,reply,tokens:hasStreamTokens ? streamTokens : null}
}

/**
 * Antigravity executor on Windows (Gemini + Claude(Anti)):
 * Verifies the configured account login state (supporting both legacy `auth status` and modern `-p /usage`)
 * before launching `agy` CLI (`-p` headless print mode, with fallback to legacy `chat --non-interactive`).
 */
export async function runAntigravityWin({cfg,task,workspace,cwd,route,brief,signal,onLine,executionBudget,spawnRunner=runStreamingProcess}) {
  if(!cfg.agyBinary || !fs.existsSync(cfg.agyBinary)) {
    return {error:true,detail:`Win 节点未找到 Antigravity CLI: ${cfg.agyBinary || '未配置'}`}
  }
  const model=route?.model || (task.assignee?.startsWith('claude') ? 'claude-sonnet-5-5-high' : 'gemini-4-neon-high')
  const env={
    ...process.env,
    AGENT_CONSOLE_NODE:cfg.nodeId,
    AGENT_CONSOLE_WORKSPACE:workspace,
    MAGPIE_GATEWAY_URL:cfg.magpieUrl
  }
  const execProbeFromRunner=async(cmd,args,opts={})=>{
    const r=await spawnRunner(cmd,args,{cwd,env,signal,timeoutMs:opts.timeout ?? 8000,onLine:()=>{}})
    if(r.code!==0) {
      const err=new Error(`exit ${r.code}`)
      err.code=r.code
      err.stdout=r.stdout
      err.stderr=r.stderr
      throw err
    }
    return {stdout:r.stdout,stderr:r.stderr}
  }
  const authProbe=await probeWinAgyAuth(cfg.agyBinary,cfg.agyAccount,{
    execProbe:execProbeFromRunner,
    useCache:spawnRunner===runStreamingProcess
  })
  if(!authProbe.ok) {
    return {
      error:true,
      detail:authProbe.detail || `Antigravity 登录态校验未通过（要求 ${cfg.agyAccount} 登录态）`
    }
  }

  const readOnly=task.assignee==='gemini-plan' || task.assignee==='claude-plan'
  const taskFile=path.join(workspace,'TASK.md')
  const replyFile=path.join(workspace,'REPLY.md')
  const promptInstruction=`请阅读任务书文件 "${taskFile}" 并严格按验收标准完成交付；完成后请将完整交付报告写入 "${replyFile}"，或在最终回复中直接输出完整 Markdown。`
  const modernArgs=[
    '-p',promptInstruction,
    '--model',model,
    '--mode',readOnly ? 'plan' : 'accept-edits',
    '--dangerously-skip-permissions',
    '--sandbox',
    '--add-dir',cwd,
    ...(workspace!==cwd ? ['--add-dir',workspace] : []),
    '--output-format','stream-json',
    '--print-timeout','0s'
  ]
  onLine(`[agy-win] 启动 ${task.assignee} · model=${model} · account=${authProbe.account || cfg.agyAccount}`)
  let res=await spawnRunner(cfg.agyBinary,modernArgs,{cwd,env,signal,onLine,...processBudget(executionBudget)})
  let combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
  if(res.code!==0 && /unknown flag|unexpected argument ["']?-p["']?|unrecognized option/i.test(combined)) {
    const legacyArgs=['chat','--non-interactive','--model',model,'--cwd',cwd,'--prompt-file',taskFile]
    res=await spawnRunner(cfg.agyBinary,legacyArgs,{cwd,env,signal,onLine,...processBudget(executionBudget)})
    combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
  }
  const parsedStream=extractAgyStreamReply(res.stdout)
  const tokens=parsedStream.tokens ?? parseTokensHint(combined)
  if(res.code!==0) {
    return {
      error:true,
      tokens,
      attribution_mode:tokens!==null ? 'exact' : 'unknown',
      detail:`Antigravity (${model}) 执行失败 (exit ${res.code}): ${combined.trim().slice(-300)}`
    }
  }
  const extractedReply=parsedStream.sawJsonEvent ? parsedStream.reply : (res.stdout?.trim() || '')
  const replyMd=fs.existsSync(replyFile)
    ? fs.readFileSync(replyFile,'utf8')
    : (extractedReply || `# ${task.title}\n\nAntigravity (${model}) 已在 Win 节点执行完成。\n`)
  if(!fs.existsSync(replyFile)) fs.writeFileSync(replyFile,replyMd,'utf8')
  return {
    error:false,
    detail:`Antigravity (${model}) 执行完成`,
    tokens,
    actual_cost_usd:0,
    attribution_mode:tokens!==null ? 'exact' : 'unknown',
    reply_md:replyMd
  }
}

/**
 * Codex executor on Windows:
 * Strictly invokes the bundled application CLI absolute path (NEVER bare PATH),
 * dynamically adapting when Microsoft Store updates OpenAI.Codex MSIX version directories.
 */
export async function runCodexWin({cfg,task,workspace,cwd,route,brief,signal,onLine,executionBudget,spawnRunner=runStreamingProcess}) {
  const codexBinary=resolveBundledWinCodexBinary(cfg.codexBinary)
  if(!isExplicitBundledCliPath(codexBinary)) {
    return {error:true,detail:'Codex 拒绝启动：必须使用应用内置 CLI 绝对路径，禁止依赖 PATH'}
  }
  if(!fs.existsSync(codexBinary)) {
    return {error:true,detail:`Win 节点未找到内置 Codex CLI: ${codexBinary}`}
  }
  const model=route?.provider==='auto' && route?.model
    ? (route.model.startsWith('auto/') ? route.model : `auto/${route.model}`)
    : (route?.model || cfg.codexModel || 'auto/gpt-6.2-sol')
  const outFile=path.join(workspace,'REPLY.md')
  const env={
    ...process.env,
    OPENAI_BASE_URL:`${cfg.magpieUrl}/v1`,
    AGENT_CONSOLE_NODE:cfg.nodeId,
    AGENT_CONSOLE_WORKSPACE:workspace
  }
  const allowNetwork=Boolean(task?.spec?.gate_approval?.approved===true && task?.spec?.gate_approval?.allow_network!==false)
  const args=['exec','--cd',cwd,'--model',model,'-c',allowNetwork?'web_search="live"':'web_search="disabled"','--output-last-message',outFile]
  if(task.assignee==='codex-plan' || task.assignee==='codex-review') {
    args.push('--sandbox','read-only')
  } else {
    args.push('--sandbox','workspace-write','--add-dir',path.resolve(workspace),'-c',
      `sandbox_workspace_write.network_access=${allowNetwork}`,'-c','sandbox_workspace_write.writable_roots=[]',
      '-c','sandbox_workspace_write.exclude_tmpdir_env_var=true','-c','sandbox_workspace_write.exclude_slash_tmp=true')
  }
  args.push('-')
  onLine(`[codex-win] 启动内置 Codex CLI · plan=${cfg.codexPlan} · model=${model} · relay=${cfg.magpieUrl}`)
  const res=await spawnRunner(codexBinary,args,{cwd,env,stdinText:brief,signal,onLine,...processBudget(executionBudget)})
  const combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
  const tokens=parseTokensHint(combined)
  if(res.code!==0) {
    return {error:true,tokens,attribution_mode:tokens!==null ? 'exact' : 'unknown',detail:`Codex (${model}) 执行失败 (exit ${res.code}): ${combined.trim().slice(-300)}`}
  }
  const replyMd=fs.existsSync(outFile)
    ? fs.readFileSync(outFile,'utf8')
    : (res.stdout?.trim() || `# ${task.title}\n\nCodex (${model}) 已在 Win 节点执行完成。\n`)
  if(!fs.existsSync(outFile)) fs.writeFileSync(outFile,replyMd,'utf8')
  return {
    error:false,
    detail:`Codex (${model}) 执行完成`,
    tokens,
    actual_cost_usd:0,
    attribution_mode:tokens!==null ? 'exact' : 'unknown',
    reply_md:replyMd
  }
}

const WIN_DSH_DISABLED_PLUGINS=[
  'tracking-assistant','session-title-llm','otel','session-telemetry-otel','llm-deepseek','llm-deepseek-account',
  'llm-retry','tool-bash','tool-pwsh','tool-jobs','tool-web','web','web-search-deepseek','web-deepseek-api','web-fetch-http',
  'tool-subagent','tool-subagent-fork','tool-subagent-control','tool-subagent-list-agents','tool-workflow','mcp-resources',
  'tool-skill','dsh-purge-redteam','dsh-purge-redteam-store','dsh-purge-redteam-ui'
]
const WIN_DSH_NET_UNLOCKED=new Set(['tool-bash','tool-pwsh','tool-web','web','web-fetch-http'])

function resolveWinDshNodeModules(dshBinary) {
  if(!dshBinary || !fs.existsSync(dshBinary)) return null
  const binDir=path.dirname(path.resolve(dshBinary))
  const candidates=[
    path.join(binDir,'node_modules'),
    path.resolve(binDir,'..','node_modules'),
    path.resolve(binDir,'..','lib','node_modules')
  ]
  if(/\.(?:cmd|bat)$/i.test(dshBinary)) {
    try {
      const shim=fs.readFileSync(dshBinary,'utf8')
      const m=shim.match(/%dp0%[\\/](node_modules)(?:[\\/]|")/i) || shim.match(/%~dp0[\\/](node_modules)(?:[\\/]|")/i)
      if(m) candidates.unshift(path.join(binDir,m[1]))
    } catch {}
  } else {
    try {
      const realEntry=fs.realpathSync(dshBinary)
      candidates.unshift(path.resolve(path.dirname(realEntry),'..','node_modules'))
      const idx=realEntry.lastIndexOf(`${path.sep}node_modules${path.sep}`)
      if(idx>0) candidates.unshift(realEntry.slice(0,idx+`${path.sep}node_modules`.length))
    } catch {}
  }
  for(const cand of candidates) {
    try {
      if(cand && fs.existsSync(cand) && fs.statSync(cand).isDirectory()) return cand
    } catch {}
  }
  return null
}

function seedWinDshHeadlessHome(runHome,cwd,sessionId,magpieUrl,modelSpec,{allowNetwork=false,dshBinary=''}={}) {
  const project=String(cwd || '').replace(/[/\\:]+/g,'-').replace(/[^A-Za-z0-9._-]/g,c=>'~'+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,'0'))
    .replace(/^-+/,'').slice(0,251) || 'root'
  const sessionDir=path.join(runHome,'sessions',`--${project}--`,sessionId)
  fs.mkdirSync(sessionDir,{recursive:true})
  const header={type:'session',version:4,id:sessionId,createdAt:Date.now(),cwd,isSeeded:false,delegationDepth:0}
  fs.writeFileSync(path.join(sessionDir,'session.v4.jsonl'),JSON.stringify(header)+'\n',{mode:0o600})

  const profileDir=path.join(runHome,'profiles','headless')
  fs.mkdirSync(profileDir,{recursive:true})
  const nmDir=resolveWinDshNodeModules(dshBinary)
  const linkTarget=path.join(profileDir,'node_modules')
  if(nmDir && !fs.existsSync(linkTarget)) {
    try {
      fs.symlinkSync(nmDir,linkTarget,process.platform==='win32' ? 'junction' : 'dir')
    } catch {}
  }
  const effDisabled=allowNetwork ? WIN_DSH_DISABLED_PLUGINS.filter(id=>!WIN_DSH_NET_UNLOCKED.has(id)) : WIN_DSH_DISABLED_PLUGINS
  const asCfg=JSON.stringify
  const overlay=`- id: llm-pi-ai
  config:
    providers:
      hub:
        displayName: Hub
        apiKeyEnv: HUB_DSH_RELAY_KEY
        api: openai-completions
        baseURL: ${asCfg(`${magpieUrl.replace(/\/+$/,'')}/v1`)}
        models:
          - id: ${asCfg(modelSpec)}
            name: ${asCfg(modelSpec)}
            input: [text]
            contextWindow: 131072
            maxTokens: 16384
- id: agent-default-model
  config:
    provider: hub
    model: ${asCfg(modelSpec)}
- id: session-persistence-jsonl
  config:
    root: ${asCfg(path.join(runHome,'sessions'))}
    compression: none
`+effDisabled.map(id=>`- id: ${id}\n  disabled: true\n`).join('')
  fs.writeFileSync(path.join(profileDir,'cordis.patch.yml'),overlay,{mode:0o600})
}

function extractDshJsonReply(stdoutText,stderrText='') {
  let finalReply=''
  let dshError=''
  let sawJson=false
  for(const raw of String(stdoutText || '').split(/\r?\n/)) {
    const trimmed=raw.trim()
    if(!trimmed.startsWith('{')) continue
    let ev
    try {ev=JSON.parse(trimmed)} catch {continue}
    if(!ev || typeof ev!=='object') continue
    sawJson=true
    if(ev.type==='final' && typeof ev.text==='string') finalReply=ev.text
    if(ev.type==='error' && ev.message) dshError=String(ev.message).slice(0,400)
  }
  if(!dshError) {
    const errLine=String(stderrText || '').split(/\r?\n/).find(l=>/^dsh:\s+/i.test(l.trim()))
    if(errLine) dshError=errLine.trim().slice(0,400)
  }
  return {sawJson,finalReply,dshError}
}

/**
 * Isolated Windows DSH executor:
 * Uses dedicated DSH_HOME & DSH_INSTANCE_ID (the configured Win instance) with a seeded DSH 0.2
 * `--profile headless --json --session-id <uuid> -` Cordis overlay routing via local Magpie 127.0.0.1:3425.
 */
export async function runDshWin({cfg,task,workspace,cwd,route,brief,signal,onLine,executionBudget,spawnRunner=runStreamingProcess}) {
  if(!cfg.dshInstanceId || cfg.dshInstanceId==='mac-primary') {
    return {error:true,detail:'Win 侧 DSH 实例隔离 ID 非法，禁止与 Mac 主实例混用身份会话'}
  }
  if(!cfg.dshBinary || !fs.existsSync(cfg.dshBinary)) {
    return {error:true,detail:`Win 节点未找到独立 DSH 执行器: ${cfg.dshBinary || '未配置'}`}
  }
  fs.mkdirSync(cfg.dshHome,{recursive:true})
  const runHome=fs.mkdtempSync(path.join(cfg.dshHome,'run-'))
  const sessionId=uuidLike(task?.run_id) ? task.run_id : randomUUID()
  const modelSpec=route?.provider && route?.model ? `${route.provider}/${route.model}` : 'auto/deepseek-v4.1-flash'
  const allowNetwork=Boolean(task?.spec?.gate_approval?.approved===true && task?.spec?.gate_approval?.allow_network!==false)
  const relayKey=route?.key || cfg.magpieKey || process.env.OPENAI_API_KEY || 'magpie-local'
  try {
    seedWinDshHeadlessHome(runHome,cwd,sessionId,cfg.magpieUrl,modelSpec,{allowNetwork,dshBinary:cfg.dshBinary})
    const env={
      ...process.env,
      HOME:runHome,
      USERPROFILE:runHome,
      DSH_HOME:runHome,
      DSH_INSTANCE_ID:cfg.dshInstanceId,
      DSH_PERMISSION_MODE:'workspace-write',
      HUB_DSH_RELAY_KEY:relayKey,
      OPENAI_API_KEY:relayKey,
      OPENAI_BASE_URL:`${cfg.magpieUrl}/v1`,
      AGENT_CONSOLE_NODE:cfg.nodeId,
      AGENT_CONSOLE_WORKSPACE:workspace
    }
    const args=['--profile','headless','--json','--session-id',sessionId,'-']
    onLine(`[dsh-win] 启动独立 DSH 实例 (${cfg.dshInstanceId}) · profile=headless · model=${modelSpec} · relay=${cfg.magpieUrl}`)
    const res=await spawnRunner(cfg.dshBinary,args,{cwd,env,stdinText:brief,signal,onLine,...processBudget(executionBudget)})
    const combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
    const tokens=parseTokensHint(combined)
    const parsed=extractDshJsonReply(res.stdout,res.stderr)
    if(res.code!==0 || (parsed.sawJson && !parsed.finalReply.trim() && parsed.dshError)) {
      const reason=parsed.dshError || combined.trim().slice(-300)
      return {error:true,tokens,attribution_mode:tokens!==null ? 'exact' : 'unknown',detail:`DSH-Win (${cfg.dshInstanceId}) 执行失败 (exit ${res.code}): ${reason}`}
    }
    const replyFile=path.join(workspace,'REPLY.md')
    const extracted=parsed.sawJson ? parsed.finalReply.trim() : (res.stdout?.trim() || '')
    const replyMd=fs.existsSync(replyFile)
      ? fs.readFileSync(replyFile,'utf8')
      : (extracted ? `${extracted}\n` : `# ${task.title}\n\nDSH Win 独立实例 (${cfg.dshInstanceId}) 已执行完成。\n`)
    if(!fs.existsSync(replyFile)) fs.writeFileSync(replyFile,replyMd,'utf8')
    return {
      error:false,
      detail:`DSH Win 独立实例 (${cfg.dshInstanceId}) 执行完成`,
      tokens,
      actual_cost_usd:0,
      attribution_mode:tokens!==null ? 'exact' : 'unknown',
      reply_md:replyMd
    }
  } finally {
    try {fs.rmSync(runHome,{recursive:true,force:true})} catch {}
  }
}

function uuidLike(val) {
  return typeof val==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(val.trim())
}

export async function runWinAgentTask(ctx) {
  const assignee=ctx.task?.assignee
  if(ctx.customExecutors && typeof ctx.customExecutors[assignee]==='function') {
    return await ctx.customExecutors[assignee](ctx)
  }
  if(['gemini','claude','gemini-plan','claude-plan'].includes(assignee)) {
    return await runAntigravityWin(ctx)
  }
  if(['codex','codex-plan','codex-review'].includes(assignee)) {
    return await runCodexWin(ctx)
  }
  if(['dsh','whale'].includes(assignee)) {
    return await runDshWin(ctx)
  }
  return {error:true,detail:`Win 执行端不支持的 Agent: ${assignee || '未知'}`}
}
