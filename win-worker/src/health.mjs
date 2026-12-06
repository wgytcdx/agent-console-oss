import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {isExplicitBundledCliPath,isTailscaleIp,now,resolveBundledWinCodexBinary,WORKER_VERSION} from './config.mjs'
import {diagnoseWinGitCredential} from './git-credentials.mjs'
import {execFileWinSafe} from './proc.mjs'

const LEGACY_AGY_AUTH_UNSUPPORTED_RE=/unexpected argument ["']?auth["']?|unknown (?:sub)?command ["']?auth["']?|unrecognized (?:sub)?command ["']?auth["']?|invalid subcommand ["']?auth["']?|no such subcommand/i
const AGY_UNAUTHENTICATED_RE=/authentication required|not logged in(?:to antigravity)?|logged out|signed out|unauthenticated|silent auth failed|session expired|token expired|token has been expired or revoked|please (?:log|sign) in|gemini_api_key.*not set/i
const agyAuthCache=new Map()

export function matchesWinExpectedAccount(candidate,expectedAccount) {
  const exp=String(expectedAccount || '').trim().toLowerCase()
  if(!exp) return Boolean(String(candidate || '').trim())
  const cand=String(candidate || '').trim().toLowerCase()
  if(!cand) return false
  if(cand===exp) return true
  const atIdx=cand.indexOf('@')
  if(atIdx>0 && cand.slice(0,atIdx)===exp) return true
  const expAt=exp.indexOf('@')
  if(expAt>0 && cand===exp.slice(0,expAt)) return true
  return false
}

function extractModernAgyAccount(logText,stdoutText='') {
  const combined=`${logText || ''}\n${stdoutText || ''}`
  const lines=combined.split(/\r?\n/)
  let authedEmail=null
  let failedAfterAuth=false
  for(const line of lines) {
    const mOauth=line.match(/OAuth:\s*authenticated successfully as\s+([^\s,;]+)/i)
    const mApply=line.match(/applyAuthResult:\s*email=([^\s,;]+)/i)
    const picked=(mOauth?.[1] || mApply?.[1] || '').trim()
    if(picked) {
      authedEmail=picked
      failedAfterAuth=false
      continue
    }
    if(authedEmail && /silent auth failed|logged out|signed out|authentication required|token.*revoked/i.test(line)) {
      failedAfterAuth=true
    }
  }
  if(!failedAfterAuth && authedEmail) return authedEmail
  const emails=String(stdoutText || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []
  return emails[0] || null
}

/**
 * Dual-generation Antigravity CLI login probe on Windows:
 * 1) Tries legacy `agy auth status`;
 * 2) When modern `agy` (1.5.20+) rejects `auth`, falls back to zero-token `agy -p /usage --output-format json --log-file <tmp>`.
 */
export async function probeWinAgyAuth(agyBinary,expectedAccount,{
  execProbe=defaultExecProbe,
  useCache=execProbe===defaultExecProbe,
  cacheTtlMs=60000
}={}) {
  const cacheKey=`${agyBinary}|${String(expectedAccount || '').toLowerCase()}`
  const nowMs=Date.now()
  if(useCache && cacheTtlMs>0) {
    const hit=agyAuthCache.get(cacheKey)
    if(hit && nowMs-hit.at<cacheTtlMs) return hit.result
  }

  const remember=result=>{
    if(useCache && cacheTtlMs>0) agyAuthCache.set(cacheKey,{at:Date.now(),result})
    return result
  }

  let legacyOut=''
  try {
    const {stdout,stderr}=await execProbe(agyBinary,['auth','status'],{timeout:4000})
    legacyOut=`${stdout || ''}\n${stderr || ''}`
    const tokens=legacyOut.match(/[a-z0-9._%+@-]+/gi) || []
    const matched=tokens.find(tok=>matchesWinExpectedAccount(tok,expectedAccount))
    if(matched && !AGY_UNAUTHENTICATED_RE.test(legacyOut)) {
      return remember({ok:true,method:'legacy-auth-status',account:matched,detail:`agy 已就绪 (${matched})`})
    }
    if(!LEGACY_AGY_AUTH_UNSUPPORTED_RE.test(legacyOut)) {
      return remember({ok:false,method:'legacy-auth-status',account:null,detail:`agy 登录态未匹配 ${expectedAccount} 或已过期`})
    }
  } catch(err) {
    legacyOut=`${err?.stdout || ''}\n${err?.stderr || ''}\n${err?.message || ''}`
    if(!LEGACY_AGY_AUTH_UNSUPPORTED_RE.test(legacyOut)) {
      return remember({ok:false,method:'legacy-auth-status',account:null,detail:`agy 登录态检查失败（需 ${expectedAccount} 登录态）`})
    }
  }

  // Modern agy 1.5.20+ fallback: zero-token /usage probe with temporary log file and strict no-browser env
  if(execProbe===defaultExecProbe && (process.env.HUB_UI_SMOKE==='1' || process.env.AGENT_CONSOLE_DISABLE_AGY_PROBE==='1')) {
    return remember({ok:false,method:'suppressed-env',account:null,detail:`测试/冒烟环境已禁用真实 agy 认证探针`})
  }
  const noBrowserEnv={
    ...process.env,
    CI:'1',
    NO_BROWSER:'1',
    OAUTH_NO_BROWSER:'1',
    AGY_NO_BROWSER:'1',
    GEMINI_CLI_NO_BROWSER:'1',
    BROWSER:process.platform==='win32' ? 'cmd.exe /d /s /c exit 1' : '/usr/bin/false',
    DISPLAY:''
  }
  const tmpLog=path.join(os.tmpdir(),`win-agy-probe-${randomUUID()}.log`)
  try {
    let modernStdout='', modernStderr=''
    try {
      const res=await execProbe(agyBinary,['-p','/usage','--output-format','json','--log-file',tmpLog],{timeout:12000,env:noBrowserEnv})
      modernStdout=String(res?.stdout || '')
      modernStderr=String(res?.stderr || '')
    } catch(err) {
      modernStdout=String(err?.stdout || '')
      modernStderr=`${err?.stderr || ''}\n${err?.message || ''}`
    }
    const logText=fs.existsSync(tmpLog) ? fs.readFileSync(tmpLog,'utf8') : ''
    const combined=`${logText}\n${modernStdout}\n${modernStderr}`
    const observed=extractModernAgyAccount(logText,modernStdout)
    if(observed && matchesWinExpectedAccount(observed,expectedAccount) && !AGY_UNAUTHENTICATED_RE.test(modernStderr)) {
      return remember({ok:true,method:'print-usage',account:observed,detail:`agy 已就绪 (${observed})`})
    }
    if(observed && !matchesWinExpectedAccount(observed,expectedAccount)) {
      return remember({ok:false,method:'print-usage',account:observed,detail:`agy 当前登录 (${observed}) 与要求账号 ${expectedAccount} 不匹配`})
    }
    if(AGY_UNAUTHENTICATED_RE.test(combined)) {
      return remember({ok:false,method:'print-usage',account:null,detail:`agy 当前未登录（需 ${expectedAccount} 登录态）`})
    }
    return remember({ok:false,method:'print-usage',account:null,detail:`agy 登录态检查失败（需 ${expectedAccount} 登录态）`})
  } finally {
    try {fs.rmSync(tmpLog,{force:true})} catch {}
  }
}

async function defaultHttpProbe(urlStr,timeoutMs=2500) {
  return new Promise(resolve=>{
    let u
    try {u=new URL(urlStr)} catch {return resolve({ok:false,status:0,error:'invalid_url'})}
    const req=http.request({host:u.hostname,port:Number(u.port)||80,path:u.pathname+u.search,method:'GET',timeout:timeoutMs},res=>{
      res.resume()
      resolve({ok:(res.statusCode || 0)>=200 && (res.statusCode || 0)<500,status:res.statusCode || 0})
    })
    req.on('timeout',()=>{req.destroy(); resolve({ok:false,status:0,error:'timeout'})})
    req.on('error',err=>resolve({ok:false,status:0,error:err?.code || 'connect_error'}))
    req.end()
  })
}

async function defaultExecProbe(cmd,args,opts={}) {
  return await execFileWinSafe(cmd,args,{encoding:'utf8',timeout:opts.timeout ?? 4000,env:opts.env,input:opts.input})
}

function binaryExists(binPath) {
  return Boolean(binPath && fs.existsSync(binPath))
}

export async function collectWorkerHealth(cfg,{
  httpProbe=defaultHttpProbe,
  execProbe=defaultExecProbe,
  agentOverrides=null
}={}) {
  const ts=now()
  const tailscaleValid=isTailscaleIp(cfg.tailscaleIp) || (cfg.allowLoopbackTest && cfg.tailscaleIp==='127.0.0.1')
  const magpieProbe=await httpProbe(`${cfg.magpieUrl}/v1/models`,2500)
  const magpieOk=Boolean(magpieProbe.ok)

  // 1) Antigravity (agy) + configured account login verification -> powers Gemini & Claude(Anti)
  const agyBinOk=binaryExists(cfg.agyBinary)
  let agyAuthOk=false
  let agyDetail=''
  if(agentOverrides?.antigravity) {
    agyAuthOk=Boolean(agentOverrides.antigravity.auth_valid)
    agyDetail=agentOverrides.antigravity.detail || ''
  } else if(agyBinOk) {
    const probe=await probeWinAgyAuth(cfg.agyBinary,cfg.agyAccount,{execProbe})
    agyAuthOk=probe.ok
    agyDetail=probe.detail
  } else {
    agyDetail='未找到 Antigravity CLI (agy) 路径'
  }
  const agyProcessOk=agentOverrides?.antigravity ? Boolean(agentOverrides.antigravity.process_ok) : agyBinOk
  const agyMagpieOk=agentOverrides?.antigravity?.magpie_ok!==undefined ? Boolean(agentOverrides.antigravity.magpie_ok) : magpieOk
  const agyReady=agyProcessOk && agyAuthOk && agyMagpieOk

  // 2) Codex: strictly bundled app CLI path (NO bare PATH lookup!), auto-resolves latest Store MSIX version
  const resolvedCodexBin=resolveBundledWinCodexBinary(cfg.codexBinary)
  const codexExplicit=isExplicitBundledCliPath(resolvedCodexBin)
  const codexBinOk=codexExplicit && binaryExists(resolvedCodexBin)
  let codexAuthOk=false
  let codexDetail=''
  if(agentOverrides?.codex) {
    codexAuthOk=Boolean(agentOverrides.codex.auth_valid)
    codexDetail=agentOverrides.codex.detail || ''
  } else if(!codexExplicit) {
    codexDetail='Codex 必须配置应用内置 CLI 绝对路径，禁止依赖 PATH'
  } else if(codexBinOk) {
    try {
      const {stdout}=await execProbe(resolvedCodexBin,['--version'],{timeout:3500})
      codexAuthOk=Boolean(String(stdout || '').trim())
      codexDetail=codexAuthOk ? `内置 Codex CLI 就绪 (${cfg.codexPlan} · ${cfg.codexModel})` : 'Codex CLI 无响应'
    } catch {
      codexAuthOk=false
      codexDetail='Codex 内置 CLI 执行校验失败'
    }
  } else {
    codexDetail=`未找到 Codex 内置 CLI: ${resolvedCodexBin}`
  }
  const codexProcessOk=agentOverrides?.codex ? Boolean(agentOverrides.codex.process_ok) : codexBinOk
  const codexMagpieOk=agentOverrides?.codex?.magpie_ok!==undefined ? Boolean(agentOverrides.codex.magpie_ok) : magpieOk
  const codexReady=codexProcessOk && codexAuthOk && codexMagpieOk

  // 3) DSH: isolated Win instance (separate DSH_HOME & instanceId from Mac primary)
  const dshIsolated=Boolean(cfg.dshInstanceId && cfg.dshInstanceId!=='mac-primary' && cfg.dshHome)
  const dshBinOk=binaryExists(cfg.dshBinary)
  const dshProcessOk=agentOverrides?.dsh ? Boolean(agentOverrides.dsh.process_ok) : dshBinOk
  const dshAuthOk=agentOverrides?.dsh ? Boolean(agentOverrides.dsh.auth_valid) : (dshBinOk && dshIsolated)
  const dshMagpieOk=agentOverrides?.dsh?.magpie_ok!==undefined ? Boolean(agentOverrides.dsh.magpie_ok) : magpieOk
  const dshReady=dshProcessOk && dshAuthOk && dshMagpieOk && dshIsolated
  const dshDetail=agentOverrides?.dsh?.detail || (!dshIsolated
    ? 'DSH 实例隔离配置缺失'
    : !dshProcessOk
      ? '未找到 Win 独立 DSH CLI'
      : !dshMagpieOk
        ? 'Win 本地 Magpie 3425 不可达'
        : `Win 独立实例就绪 (${cfg.dshInstanceId})`)

  const javaOk=Boolean(cfg.javaHome && (fs.existsSync(path.join(cfg.javaHome,'bin','java.exe')) || fs.existsSync(path.join(cfg.javaHome,'bin','java'))))
  const androidSdkOk=Boolean(cfg.androidSdk && fs.existsSync(cfg.androidSdk))
  const gitCred=await diagnoseWinGitCredential({
    gitBinary:cfg.gitBinary,
    expectedHost:cfg.gitCredentials?.expectedHost || 'github.com',
    execRunner:execProbe
  })

  const agents={
    antigravity:{
      ready:agyReady,
      process_ok:agyProcessOk,
      auth_valid:agyAuthOk,
      magpie_ok:agyMagpieOk,
      account:cfg.agyAccount,
      plan:cfg.agyPlan,
      detail:agyDetail || (agyReady ? `agy 就绪 (${cfg.agyAccount})` : 'Antigravity 未就绪')
    },
    gemini:{
      ready:agyReady,
      process_ok:agyProcessOk,
      auth_valid:agyAuthOk,
      magpie_ok:agyMagpieOk,
      channel:'antigravity',
      account:cfg.agyAccount,
      detail:agyReady ? 'Gemini (经 Antigravity 通道 · 含 gemini-4)' : (agyDetail || 'Antigravity 通道未就绪')
    },
    claude:{
      ready:agyReady,
      process_ok:agyProcessOk,
      auth_valid:agyAuthOk,
      magpie_ok:agyMagpieOk,
      channel:'antigravity',
      account:cfg.agyAccount,
      detail:agyReady ? 'Claude(Anti) (经 Antigravity 通道)' : (agyDetail || 'Antigravity 通道未就绪')
    },
    codex:{
      ready:codexReady,
      process_ok:codexProcessOk,
      auth_valid:codexAuthOk,
      magpie_ok:codexMagpieOk,
      bundled_path_only:codexExplicit,
      plan:cfg.codexPlan,
      model:cfg.codexModel,
      detail:codexDetail || (codexReady ? `Codex (${cfg.codexPlan} · ${cfg.codexModel})` : 'Codex 未就绪')
    },
    dsh:{
      ready:dshReady,
      process_ok:dshProcessOk,
      auth_valid:dshAuthOk,
      magpie_ok:dshMagpieOk,
      instance:cfg.dshInstanceId,
      isolated_from_mac:dshIsolated,
      detail:dshDetail
    }
  }

  return {
    ok:tailscaleValid,
    node_id:cfg.nodeId,
    name:cfg.hostname,
    hostname:cfg.hostname,
    platform:'win32',
    version:WORKER_VERSION,
    tailscale_ip:cfg.tailscaleIp,
    port:cfg.port,
    tailscale_online:tailscaleValid,
    worker_online:true,
    magpie_ok:magpieOk,
    magpie_url:cfg.magpieUrl,
    agents,
    capabilities:{
      auto_release:true,
      macos_app:false,
      android_gradle:javaOk && androidSdkOk,
      jdk21_ready:javaOk,
      android_sdk_ready:androidSdkOk,
      node_package:true,
      windows_desktop:true
    },
    git_credentials:gitCred,
    checked_at:ts
  }
}
