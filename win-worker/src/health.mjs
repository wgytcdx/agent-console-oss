import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {isExplicitBundledCliPath,isTailscaleIp,now,WORKER_VERSION} from './config.mjs'
import {diagnoseWinGitCredential} from './git-credentials.mjs'
import {execFileWinSafe} from './proc.mjs'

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
    try {
      const {stdout}=await execProbe(cfg.agyBinary,['auth','status'],{timeout:4000})
      const out=String(stdout || '')
      agyAuthOk=out.toLowerCase().includes(cfg.agyAccount.toLowerCase()) && !/expired|logged out|unauthenticated/i.test(out)
      agyDetail=agyAuthOk
        ? `agy 已就绪 (${cfg.agyAccount})`
        : `agy 登录态未匹配 ${cfg.agyAccount} 或已过期`
    } catch {
      agyAuthOk=false
      agyDetail=`agy 登录态检查失败（需 ${cfg.agyAccount} 登录态）`
    }
  } else {
    agyDetail='未找到 Antigravity CLI (agy) 路径'
  }
  const agyProcessOk=agentOverrides?.antigravity ? Boolean(agentOverrides.antigravity.process_ok) : agyBinOk
  const agyMagpieOk=agentOverrides?.antigravity?.magpie_ok!==undefined ? Boolean(agentOverrides.antigravity.magpie_ok) : magpieOk
  const agyReady=agyProcessOk && agyAuthOk && agyMagpieOk

  // 2) Codex: strictly bundled app CLI path (NO bare PATH lookup!), Plus + gpt-6.2-sol
  const codexExplicit=isExplicitBundledCliPath(cfg.codexBinary)
  const codexBinOk=codexExplicit && binaryExists(cfg.codexBinary)
  let codexAuthOk=false
  let codexDetail=''
  if(agentOverrides?.codex) {
    codexAuthOk=Boolean(agentOverrides.codex.auth_valid)
    codexDetail=agentOverrides.codex.detail || ''
  } else if(!codexExplicit) {
    codexDetail='Codex 必须配置应用内置 CLI 绝对路径，禁止依赖 PATH'
  } else if(codexBinOk) {
    try {
      const {stdout}=await execProbe(cfg.codexBinary,['--version'],{timeout:3500})
      codexAuthOk=Boolean(String(stdout || '').trim())
      codexDetail=codexAuthOk ? `内置 Codex CLI 就绪 (${cfg.codexPlan} · ${cfg.codexModel})` : 'Codex CLI 无响应'
    } catch {
      codexAuthOk=false
      codexDetail='Codex 内置 CLI 执行校验失败'
    }
  } else {
    codexDetail=`未找到 Codex 内置 CLI: ${cfg.codexBinary}`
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
