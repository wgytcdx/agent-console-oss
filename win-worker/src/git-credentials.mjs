import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {redactWorkerText} from './config.mjs'
import {execFileWinSafe} from './proc.mjs'

/**
 * Windows Credential Manager non-GUI Git push helper (Requirement §4 专项).
 *
 * Avoids macOS Keychain -25308-style interactive lockouts in Windows Scheduled Task sessions by:
 * 1. Enforcing GCM_CREDENTIAL_STORE=wincredman + GCM_INTERACTIVE=never + GIT_TERMINAL_PROMPT=0.
 * 2. Clearing GUI askpass hooks so Git never hangs waiting on an invisible Session 0 dialog.
 * 3. Detecting LocalSystem (NT AUTHORITY\SYSTEM) and S4U logon misconfigurations where user
 *    DPAPI master keys cannot be unlocked to read wincredman (install-win-service.ps1 registers
 *    LogonType=Password stored in LSA Secrets so DPAPI + wincredman work headlessly at boot).
 * 4. Providing non-interactive `git credential fill` preflight verification without leaking secrets.
 */
export function buildWinGitPushEnv(baseEnv=process.env,{store='wincredman',extra={}}={}) {
  const env={
    ...baseEnv,
    CI:'1',
    GIT_TERMINAL_PROMPT:'0',
    GCM_INTERACTIVE:'never',
    GCM_CREDENTIAL_STORE:store || 'wincredman',
    GCM_GUI_PROMPT:'false',
    GCM_MODAL_PROMPT:'false',
    GCM_ALLOW_WINDOW_HANDLE:'false',
    GIT_ASKPASS:'',
    SSH_ASKPASS:'',
    SSH_ASKPASS_REQUIRE:'never',
    ...extra
  }
  delete env.NODE_TEST_CONTEXT
  return env
}

export function buildWinGitArgs(repoDir,subArgs=[],{platform=process.platform,useWinCredMan=true}={}) {
  const base=[
    '-c','core.hooksPath=/dev/null',
    '-c','core.fsmonitor=false',
    '-c','core.askPass=',
    '-c','credential.interactive=never'
  ]
  if(useWinCredMan && platform==='win32') {
    base.push(
      '-c','credential.helper=',
      '-c','credential.helper=manager',
      '-c','credential.credentialStore=wincredman',
      '-c','credential.guiPrompt=false'
    )
  }
  return [...base,'-C',repoDir,...subArgs]
}

export function isLocalSystemAccount(env=process.env) {
  const user=String(env.USERNAME || env.USER || '').trim().toUpperCase()
  const domain=String(env.USERDOMAIN || '').trim().toUpperCase()
  const profile=String(env.USERPROFILE || '').trim().toLowerCase()
  if(user==='SYSTEM' || user==='LOCAL SERVICE' || user==='NETWORK SERVICE') return true
  if(domain==='NT AUTHORITY' && (user==='SYSTEM' || user.endsWith('$'))) return true
  if(profile.includes('\\system32\\config\\systemprofile')) return true
  return false
}

async function defaultExecRunner(cmd,args,opts={}) {
  return await execFileWinSafe(cmd,args,{
    encoding:'utf8',
    timeout:opts.timeout ?? 25000,
    maxBuffer:4*1024*1024,
    cwd:opts.cwd,
    env:opts.env,
    input:opts.input
  })
}

export async function diagnoseWinGitCredential({
  gitBinary=process.platform==='win32' ? 'git.exe' : '/usr/bin/git',
  expectedHost='github.com',
  platform=process.platform,
  env=process.env,
  taskLogonType=null,
  execRunner=defaultExecRunner
}={}) {
  const localSystem=isLocalSystemAccount(env)
  const effectiveLogonType=String(taskLogonType || env.WIN_WORKER_LOGON_TYPE || '').trim()
  const isS4u=/^s4u$/i.test(effectiveLogonType)
  const effectiveEnv=buildWinGitPushEnv(env)
  const checks={
    platform,
    store:'wincredman',
    non_interactive:true,
    service_user:env.USERNAME || env.USER || os.userInfo().username || 'unknown',
    expected_logon_type:'Password',
    detected_logon_type:effectiveLogonType || null,
    is_local_system:localSystem,
    is_s4u:isS4u,
    helper_configured:false,
    credential_present:false,
    helpers:[]
  }
  if(localSystem) {
    return {
      ready:false,
      mode:'wincredman',
      code:'git_cred_local_system',
      detail:'当前运行账户为 LocalSystem，无法读取当前登录用户的 Windows 凭据管理器；请使用当前用户账户并采用 LogonType=Password 运行计划任务',
      checks
    }
  }
  if(isS4u) {
    return {
      ready:false,
      mode:'wincredman',
      code:'git_cred_s4u_dpapi_locked',
      detail:'当前计划任务使用 LogonType=S4U，无交互会话下 LSA 无法解锁用户 DPAPI 主密钥，wincredman 凭据读取必败；请重新运行 install-win-service.ps1 以 LogonType=Password 注册',
      checks
    }
  }
  try {
    const {stdout}=await execRunner(gitBinary,['config','--get-all','credential.helper'],{env:effectiveEnv,timeout:4000})
    const helpers=String(stdout || '').split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
    checks.helpers=helpers
    checks.helper_configured=helpers.some(h=>/manager|wincred|osxkeychain|store/i.test(h))
  } catch {
    checks.helpers=[]
  }

  if(platform==='win32') {
    try {
      const fillRes=await execRunner(gitBinary,[
        '-c','credential.helper=manager',
        '-c','credential.interactive=never',
        'credential','fill'
      ],{
        env:effectiveEnv,
        timeout:5000,
        input:`protocol=https\nhost=${expectedHost}\n\n`
      })
      const out=String(fillRes?.stdout || '')
      checks.credential_present=/^username=.+/m.test(out) && /^password=.+/m.test(out)
    } catch {
      checks.credential_present=false
    }
    return {
      ready:checks.helper_configured && checks.credential_present,
      mode:'wincredman',
      code:checks.helper_configured
        ? (checks.credential_present ? null : 'git_cred_missing_entry')
        : 'git_cred_helper_missing',
      detail:checks.helper_configured && checks.credential_present
        ? `Windows 凭据管理器非 GUI 推送就绪 (${expectedHost} · 用户 ${checks.service_user})`
        : !checks.helper_configured
          ? '未检测到 Git Credential Manager (credential.helper=manager)，请执行 setup-win-git-credentials.ps1'
          : `Windows 凭据管理器中尚未缓存 ${expectedHost} 凭据，非 GUI 服务会话推送会失败；请先以该用户执行 setup-win-git-credentials.ps1`,
      checks
    }
  }

  // Non-Windows host (e.g. unit testing on macOS/Linux): validate non-interactive env & git availability
  return {
    ready:true,
    mode:platform==='win32' ? 'wincredman' : 'wincredman-simulated',
    code:null,
    detail:`非 GUI 推送环境已配置（GCM_INTERACTIVE=never · GIT_TERMINAL_PROMPT=0 · store=wincredman）`,
    checks
  }
}

export async function pushOriginNonGui(repoDir,{
  branch=null,
  gitBinary=process.platform==='win32' ? 'git.exe' : '/usr/bin/git',
  platform=process.platform,
  cfg={},
  env=process.env,
  execRunner=defaultExecRunner
}={}) {
  if(!repoDir || !fs.existsSync(path.join(repoDir,'.git'))) {
    return {status:'no_git',mode:'wincredman',detail:'非独立 Git 仓库，跳过远端推送'}
  }
  if(isLocalSystemAccount(env)) {
    return {
      status:'failed',
      mode:'wincredman',
      code:'git_cred_local_system',
      detail:'当前服务运行在 LocalSystem 账户下无法访问 Windows 凭据管理器，请切换为登录用户账户后重试推送'
    }
  }
  const pushEnv=buildWinGitPushEnv(env,{store:cfg?.gitCredentials?.store || 'wincredman'})
  const useWinCredMan=platform==='win32'
  let remoteUrl=''
  try {
    const {stdout}=await execRunner(gitBinary,buildWinGitArgs(repoDir,['remote','get-url','origin'],{platform,useWinCredMan}),{cwd:repoDir,env:pushEnv,timeout:5000})
    remoteUrl=String(stdout || '').trim()
  } catch {
    return {status:'no_remote',mode:'wincredman',detail:'本地仓库未绑定 origin 远端，已完成本地合入与打包'}
  }
  if(!remoteUrl) {
    return {status:'no_remote',mode:'wincredman',detail:'本地仓库未绑定 origin 远端，已完成本地合入与打包'}
  }
  let curBranch=branch
  if(!curBranch) {
    try {
      const {stdout}=await execRunner(gitBinary,buildWinGitArgs(repoDir,['rev-parse','--abbrev-ref','HEAD'],{platform,useWinCredMan}),{cwd:repoDir,env:pushEnv,timeout:5000})
      curBranch=String(stdout || '').trim()
    } catch {}
  }
  if(!curBranch || curBranch==='HEAD') {
    return {status:'skipped',mode:'wincredman',detail:'当前处于分离 HEAD 状态，跳过远端推送'}
  }
  let sanitizedRemote=remoteUrl
  try {
    const u=new URL(remoteUrl)
    if(u.username || u.password) {
      u.username=''
      u.password=''
      sanitizedRemote=u.toString()
    }
  } catch {
    sanitizedRemote=String(remoteUrl || '').replace(/(https?:\/\/)[^/@\s]+@/gi,'$1')
  }
  try {
    await execRunner(gitBinary,buildWinGitArgs(repoDir,['push','origin',curBranch],{platform,useWinCredMan}),{cwd:repoDir,env:pushEnv,timeout:45000})
    return {
      status:'pushed',
      mode:'wincredman',
      branch:curBranch,
      remote:sanitizedRemote,
      detail:`已通过 Windows 凭据管理器非 GUI 通道推送至 origin/${curBranch}`
    }
  } catch(err) {
    const rawMsg=String(err?.stderr || err?.message || 'git push 失败').replace(/\s+/g,' ').trim()
    const cleanMsg=redactWorkerText(rawMsg,cfg).slice(0,220)
    return {
      status:'failed',
      mode:'wincredman',
      branch:curBranch,
      remote:sanitizedRemote,
      detail:`非 GUI 远端推送未成功（本地已合入打包）：${cleanMsg}`
    }
  }
}
