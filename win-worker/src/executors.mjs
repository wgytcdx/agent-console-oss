import fs from 'node:fs'
import path from 'node:path'
import {isExplicitBundledCliPath,redactWorkerText} from './config.mjs'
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

/**
 * Antigravity executor on Windows (Gemini + Claude(Anti)):
 * Verifies the configured account login state before launching `agy` CLI.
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
  // Pre-run account check: ensure the configured session is active
  const authCheck=await spawnRunner(cfg.agyBinary,['auth','status'],{cwd,env,signal,timeoutMs:8000,onLine:()=>{}})
  const authOut=`${authCheck.stdout || ''}\n${authCheck.stderr || ''}`
  if(authCheck.code!==0 || !authOut.toLowerCase().includes(cfg.agyAccount.toLowerCase())) {
    return {
      error:true,
      detail:`Antigravity 登录态校验未通过（要求 ${cfg.agyAccount} 登录态）`
    }
  }
  const args=['chat','--non-interactive','--model',model,'--cwd',cwd,'--prompt-file',path.join(workspace,'TASK.md')]
  onLine(`[agy-win] 启动 ${task.assignee} · model=${model} · account=${cfg.agyAccount}`)
  const res=await spawnRunner(cfg.agyBinary,args,{cwd,env,signal,onLine,...processBudget(executionBudget)})
  const combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
  const tokens=parseTokensHint(combined)
  if(res.code!==0) {
    return {
      error:true,
      tokens,
      attribution_mode:tokens!==null ? 'exact' : 'unknown',
      detail:`Antigravity (${model}) 执行失败 (exit ${res.code}): ${combined.trim().slice(-300)}`
    }
  }
  const replyFile=path.join(workspace,'REPLY.md')
  const replyMd=fs.existsSync(replyFile)
    ? fs.readFileSync(replyFile,'utf8')
    : (res.stdout?.trim() || `# ${task.title}\n\nAntigravity (${model}) 已在 Win 节点执行完成。\n`)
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
 * routing through Win local Magpie 127.0.0.1:3425 with Plus + gpt-6.2-sol.
 */
export async function runCodexWin({cfg,task,workspace,cwd,route,brief,signal,onLine,executionBudget,spawnRunner=runStreamingProcess}) {
  if(!isExplicitBundledCliPath(cfg.codexBinary)) {
    return {error:true,detail:'Codex 拒绝启动：必须使用应用内置 CLI 绝对路径，禁止依赖 PATH'}
  }
  if(!fs.existsSync(cfg.codexBinary)) {
    return {error:true,detail:`Win 节点未找到内置 Codex CLI: ${cfg.codexBinary}`}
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
  const res=await spawnRunner(cfg.codexBinary,args,{cwd,env,stdinText:brief,signal,onLine,...processBudget(executionBudget)})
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

/**
 * Isolated Windows DSH executor:
 * Uses dedicated DSH_HOME & DSH_INSTANCE_ID (the configured Win instance) so identity & sessions
 * NEVER mix with the Mac primary DSH instance. Routes model traffic via local Magpie 127.0.0.1:3425.
 */
export async function runDshWin({cfg,task,workspace,cwd,route,brief,signal,onLine,executionBudget,spawnRunner=runStreamingProcess}) {
  if(!cfg.dshInstanceId || cfg.dshInstanceId==='mac-primary') {
    return {error:true,detail:'Win 侧 DSH 实例隔离 ID 非法，禁止与 Mac 主实例混用身份会话'}
  }
  if(!cfg.dshBinary || !fs.existsSync(cfg.dshBinary)) {
    return {error:true,detail:`Win 节点未找到独立 DSH 执行器: ${cfg.dshBinary || '未配置'}`}
  }
  fs.mkdirSync(cfg.dshHome,{recursive:true})
  const sessionDir=path.join(cfg.dshHome,'sessions',task.task_id)
  fs.mkdirSync(sessionDir,{recursive:true})
  const modelSpec=route?.provider && route?.model ? `${route.provider}/${route.model}` : 'auto/deepseek-v4.1-flash'
  const env={
    ...process.env,
    DSH_HOME:cfg.dshHome,
    DSH_INSTANCE_ID:cfg.dshInstanceId,
    DSH_SESSION_DIR:sessionDir,
    OPENAI_BASE_URL:`${cfg.magpieUrl}/v1`,
    AGENT_CONSOLE_NODE:cfg.nodeId,
    AGENT_CONSOLE_WORKSPACE:workspace
  }
  const args=['--non-interactive','--model',modelSpec,'--cwd',cwd,'--prompt-file',path.join(workspace,'TASK.md')]
  onLine(`[dsh-win] 启动独立 DSH 实例 (${cfg.dshInstanceId}) · model=${modelSpec} · relay=${cfg.magpieUrl}`)
  const res=await spawnRunner(cfg.dshBinary,args,{cwd,env,signal,onLine,...processBudget(executionBudget)})
  const combined=redactWorkerText(`${res.stdout || ''}\n${res.stderr || ''}`,cfg)
  const tokens=parseTokensHint(combined)
  if(res.code!==0) {
    return {error:true,tokens,attribution_mode:tokens!==null ? 'exact' : 'unknown',detail:`DSH-Win (${cfg.dshInstanceId}) 执行失败 (exit ${res.code}): ${combined.trim().slice(-300)}`}
  }
  const replyFile=path.join(workspace,'REPLY.md')
  const replyMd=fs.existsSync(replyFile)
    ? fs.readFileSync(replyFile,'utf8')
    : (res.stdout?.trim() || `# ${task.title}\n\nDSH Win 独立实例 (${cfg.dshInstanceId}) 已执行完成。\n`)
  if(!fs.existsSync(replyFile)) fs.writeFileSync(replyFile,replyMd,'utf8')
  return {
    error:false,
    detail:`DSH Win 独立实例 (${cfg.dshInstanceId}) 执行完成`,
    tokens,
    actual_cost_usd:0,
    attribution_mode:tokens!==null ? 'exact' : 'unknown',
    reply_md:replyMd
  }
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
