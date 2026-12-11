import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {execFile,spawn} from 'node:child_process'
import {taskBudget} from '../task-budget.mjs'
import {findExecutableInPath,systemProxyEnv} from '../config.mjs'
import {
  discoverLocalAndroidSdks,
  discoverLocalJdkHomes,
  linkWorktreeNodeModulesReadOnly,
  resolveRepoNodeModulesPaths
} from '../sandbox-policy.mjs'

function resolveDefaultAgyBinary() {
  const candidates=[
    process.env.AGY_BIN || '',
    '/Applications/Gemini.app/Contents/Helpers/agy',
    '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
    findExecutableInPath(['agy']),
    path.join(os.homedir(),'.local','bin','agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy'
  ].filter(Boolean)
  for(const cand of candidates) {
    try {
      fs.accessSync(cand,fs.constants.X_OK)
      return cand
    } catch {}
  }
  return '/Applications/Gemini.app/Contents/Helpers/agy'
}

export const agyBinary=resolveDefaultAgyBinary()
export const agyModels={
  gemini:[
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
  ],
  claude:[
    'claude-sonnet-5-5-high',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-medium',
    'claude-opus-5-5-medium'
  ]
}
const allowedModels=new Set([...agyModels.gemini,...agyModels.claude])

export function agyAvailable(executable=agyBinary) {
  try {fs.accessSync(executable,fs.constants.X_OK);return true}
  catch {return false}
}

const LEGACY_AUTH_UNSUPPORTED_RE=/unexpected argument ["']?auth["']?|unknown (?:sub)?command ["']?auth["']?|unrecognized (?:sub)?command ["']?auth["']?|invalid subcommand ["']?auth["']?|no such subcommand/i
const MODERN_PROBE_UNSUPPORTED_RE=/unknown flag|unexpected argument|not available in print mode|invalid option|unrecognized option/i
const UNAUTHENTICATED_RE=/authentication required|not logged in(?:to antigravity)?|logged out|signed out|unauthenticated|silent auth failed|session expired|token expired|token has been expired or revoked|\bexpired\b|please (?:log|sign) in|gemini_api_key.*not set|opening browser|open.*browser.*oauth|authorization url|waiting for.*oauth|lsopen/i
const INTERACTIVE_OAUTH_LOG_RE=/open(?:ing)?\s+(?:url|browser)|browser.*oauth|authorization\s+url|visit\s+https?:\/\/|waiting\s+for\s+(?:oauth|auth|browser|callback)|listening\s+on.*callback|_LSOpenURLs/i
const MAC_SANDBOX_EXEC='/usr/bin/sandbox-exec'
const MAC_DENY_LSOPEN_PROFILE='(version 1)(allow default)(deny lsopen)'

let cachedNoBrowserShimDir=null

export function ensureNoBrowserShimDir() {
  if(process.platform==='win32') return null
  if(cachedNoBrowserShimDir && fs.existsSync(cachedNoBrowserShimDir)) return cachedNoBrowserShimDir
  try {
    const dir=path.join(os.tmpdir(),`ac-agy-nobrowser-${process.uid ? process.uid() : 'u'}`)
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const script='#!/bin/sh\nexit 1\n'
    for(const bin of ['open','xdg-open','sensible-browser','x-www-browser','gnome-open','kde-open','wslview']) {
      const target=path.join(dir,bin)
      if(!fs.existsSync(target)) {
        fs.writeFileSync(target,script,{mode:0o700})
        try {fs.chmodSync(target,0o700)} catch {}
      }
    }
    cachedNoBrowserShimDir=dir
    return dir
  } catch {
    return null
  }
}

export function isAgyProbeSuppressedEnv(env=process.env) {
  return Boolean(
    env?.HUB_UI_SMOKE==='1' ||
    env?.AGENT_CONSOLE_DISABLE_AGY_PROBE==='1' ||
    env?.CI==='true' ||
    env?.GITHUB_ACTIONS==='true'
  )
}

export function hasLocalAgyAuthStore(homeDir=os.homedir(),platform=process.platform,env=process.env) {
  if(!homeDir || typeof homeDir!=='string') return false
  const candidates=[
    path.join(homeDir,'.gemini','antigravity-cli'),
    path.join(homeDir,'.config','antigravity'),
    ...(platform==='win32' && env?.APPDATA ? [path.join(env.APPDATA,'Antigravity'),path.join(env.APPDATA,'antigravity-cli')] : [])
  ]
  return candidates.some(dir=>{
    try {return fs.statSync(dir).isDirectory()} catch {return false}
  })
}

export function buildNoBrowserAgyEnv({
  homeDir=os.homedir(),
  tmpDir=os.tmpdir(),
  pathEntries=['/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'],
  proxy,
  extraEnv={}
}={}) {
  const shimDir=ensureNoBrowserShimDir()
  const sep=process.platform==='win32' ? ';' : ':'
  const mergedPath=[...(shimDir ? [shimDir] : []),...pathEntries.filter(Boolean)].join(sep)
  return {
    HOME:homeDir,
    TMPDIR:tmpDir,
    PATH:mergedPath,
    LANG:'en_US.UTF-8',
    TERM:'dumb',
    CI:'1',
    NO_BROWSER:'1',
    OAUTH_NO_BROWSER:'1',
    AGY_NO_BROWSER:'1',
    GEMINI_CLI_NO_BROWSER:'1',
    CLAUDE_CODE_OAUTH_NO_BROWSER:'1',
    BROWSER:process.platform==='win32' ? 'cmd.exe /d /s /c exit 1' : '/usr/bin/false',
    DISPLAY:'',
    WAYLAND_DISPLAY:'',
    ...systemProxyEnv(proxy),
    ...extraEnv
  }
}

export function wrapAgyCommandNoBrowser(executable,args,{
  platform=process.platform,
  sandboxExecPath=MAC_SANDBOX_EXEC
}={}) {
  if(platform==='darwin' && sandboxExecPath) {
    try {
      fs.accessSync(sandboxExecPath,fs.constants.X_OK)
      return {
        command:sandboxExecPath,
        args:['-p',MAC_DENY_LSOPEN_PROFILE,executable,...args]
      }
    } catch {}
  }
  return {command:executable,args}
}

function isProbeTimeout(error,combinedText='') {
  if(!error) return false
  if(error.killed || error.signal==='SIGKILL' || error.signal==='SIGTERM' || error.code==='ETIMEDOUT') return true
  return /timed?\s*out|\btimeout\b/i.test(`${error.message || ''}\n${combinedText}`)
}

function isProbeCliMissing(error) {
  return Boolean(error && (error.code==='ENOENT' || error.code==='EACCES' || error.code==='ENOTDIR'))
}

function normalizeExpectedAccount(account) {
  return String(account || '').trim().toLowerCase()
}

function matchesExpectedAccount(candidate,expectedAccount) {
  const exp=normalizeExpectedAccount(expectedAccount)
  if(!exp) return false
  const cand=String(candidate || '').trim().toLowerCase()
  if(!cand) return false
  if(cand===exp) return true
  const atIdx=cand.indexOf('@')
  if(atIdx>0 && cand.slice(0,atIdx)===exp) return true
  return false
}

function hasLegacyAccountMatch(text,expectedAccount) {
  const exp=normalizeExpectedAccount(expectedAccount)
  if(!exp) return false
  const identities=String(text || '').match(/[a-z0-9._%+@-]+/gi) || []
  return identities.some(identity=>matchesExpectedAccount(identity,exp))
}

function extractEmailCandidates(text) {
  const matches=String(text || '').match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []
  return [...new Set(matches.map(m=>m.trim()))]
}

function extractModernAuthenticatedAccount(logText) {
  const lines=String(logText || '').split(/\r?\n/)
  let lastAttemptIdx=-1
  for(let i=0;i<lines.length;i++) {
    if(/trying silent auth/i.test(lines[i])) lastAttemptIdx=i
  }
  const relevant=lastAttemptIdx>=0 ? lines.slice(lastAttemptIdx) : lines
  let authedEmail=null
  let failedAfterAuth=false
  for(const line of relevant) {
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
  return {
    account:failedAfterAuth ? null : authedEmail,
    sawSilentAuthSuccess:relevant.some(l=>/silent auth succeeded/i.test(l)),
    tailText:relevant.join('\n')
  }
}

export function buildAgyAuthStatus(state,{
  expectedAccount=process.env.AGENT_CONSOLE_AGY_ACCOUNT || '',
  account=null,
  observedAccount=null,
  executable=agyBinary,
  method=null,
  reason=''
}={}) {
  const checkedAt=new Date().toISOString()
  const expLabel=expectedAccount || '指定受控账号'
  switch(state) {
    case 'ready':
      return {
        ready:true,
        state:'ready',
        code:null,
        dispatchState:'ready',
        account:account || expLabel,
        observedAccount:account || expLabel,
        expectedAccount,
        method,
        summary:`Antigravity CLI 已验证登录账号 ${account || expLabel}`,
        nextStep:'登录态正常，可直接派发 Gemini / Claude(Anti) 任务。',
        checkedAt
      }
    case 'cli_missing':
      return {
        ready:false,
        state:'cli_missing',
        code:'AGY_CLI_MISSING',
        dispatchState:'cli_missing',
        account:null,
        observedAccount:null,
        expectedAccount,
        method,
        summary:`未找到可执行的 Antigravity CLI（${executable}）`,
        nextStep:`请安装 Antigravity / Gemini 桌面端或执行 agy install 确认 ${executable} 可执行后，点击「唤醒并重新探活」。`,
        checkedAt
      }
    case 'unauthenticated':
      return {
        ready:false,
        state:'unauthenticated',
        code:'AGY_AUTH_UNREADY',
        dispatchState:'unauthenticated',
        account:null,
        observedAccount:null,
        expectedAccount,
        method,
        summary:`Antigravity CLI 当前未登录（要求受控账号 ${expLabel}）`,
        nextStep:`请在本机终端运行 "${executable}"（或 "${executable}" acp --login）登录 ${expLabel} Google 账号，完成后点击「唤醒并重新探活」并仅重试受阻任务。`,
        checkedAt
      }
    case 'account_mismatch':
      return {
        ready:false,
        state:'account_mismatch',
        code:'AGY_ACCOUNT_MISMATCH',
        dispatchState:'account_mismatch',
        account:null,
        observedAccount:observedAccount || null,
        expectedAccount,
        method,
        summary:`Antigravity CLI 当前登录账号（${observedAccount || '其他账号'}）与受控账号 ${expLabel} 不匹配`,
        nextStep:`请在本机终端运行 "${executable}" 执行 /logout 退出当前账号，重新登录 ${expLabel} 后点击「唤醒并重新探活」。`,
        checkedAt
      }
    case 'probe_timeout':
      return {
        ready:false,
        state:'probe_timeout',
        code:'AGY_AUTH_TIMEOUT',
        dispatchState:'timeout',
        account:null,
        observedAccount:null,
        expectedAccount,
        method,
        summary:`Antigravity CLI 登录状态检查超时${reason ? `（${reason}）` : ''}`,
        nextStep:'请检查本机系统代理、Google OAuth 网络连通性与 macOS 钥匙串解锁状态，随后点击「唤醒并重新探活」重试。',
        checkedAt
      }
    case 'probe_incompatible':
      return {
        ready:false,
        state:'probe_incompatible',
        code:'AGY_AUTH_INCOMPATIBLE',
        dispatchState:'incompatible',
        account:null,
        observedAccount:null,
        expectedAccount,
        method,
        summary:`Antigravity CLI 认证检查不兼容／无法验证${reason ? `（${reason}）` : ''}`,
        nextStep:`当前 CLI 输出无法可靠确认登录状态或受控账号 ${expLabel}；请核对 "${executable}" --version 与只读探针兼容性后再试（门禁保持拦截，不误判为未登录亦不放行）。`,
        checkedAt
      }
    default:
      return {
        ready:false,
        state:'unprobed',
        code:'AGY_AUTH_UNREADY',
        dispatchState:'checking',
        account:null,
        observedAccount:null,
        expectedAccount,
        method:null,
        summary:'Antigravity CLI 登录状态正在后台核验中',
        nextStep:'请稍候数秒等待探针完成，或点击「唤醒并重新探活」立即刷新状态后再重试任务。',
        checkedAt:null
      }
  }
}

function classifyLegacyAuthProbe(error,stdout,stderr,{account,executable}) {
  const combined=diagnostics(`${stdout || ''}\n${stderr || ''}`)
  if(isProbeCliMissing(error)) {
    return buildAgyAuthStatus('cli_missing',{expectedAccount:account,executable,method:'legacy-auth-status'})
  }
  if(isProbeTimeout(error,combined)) {
    return buildAgyAuthStatus('probe_timeout',{expectedAccount:account,executable,method:'legacy-auth-status',reason:'auth status 超时'})
  }
  if(UNAUTHENTICATED_RE.test(combined)) {
    return buildAgyAuthStatus('unauthenticated',{expectedAccount:account,executable,method:'legacy-auth-status'})
  }
  if(!error) {
    if(account) {
      if(hasLegacyAccountMatch(combined,account)) {
        const matchedEmail=extractEmailCandidates(combined).find(e=>matchesExpectedAccount(e,account)) || account
        return buildAgyAuthStatus('ready',{expectedAccount:account,account:matchedEmail,executable,method:'legacy-auth-status'})
      }
      const otherEmail=extractEmailCandidates(combined)[0] || null
      const userField=combined.match(/(?:account|user|signed in as|logged in as)\s*[:=]?\s*([A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+)?)/i)?.[1] || null
      const observed=otherEmail || (userField && !/^(ok|true|active|ready|status)$/i.test(userField) ? userField : null)
      if(observed && !matchesExpectedAccount(observed,account)) {
        return buildAgyAuthStatus('account_mismatch',{expectedAccount:account,observedAccount:observed,executable,method:'legacy-auth-status'})
      }
      return buildAgyAuthStatus('probe_incompatible',{
        expectedAccount:account,
        executable,
        method:'legacy-auth-status',
        reason:'命令退出 0 但未返回可核验的账号标识'
      })
    }
    if(combined.trim().length>0) {
      return buildAgyAuthStatus('ready',{expectedAccount:account,account:'verified',executable,method:'legacy-auth-status'})
    }
    return buildAgyAuthStatus('probe_incompatible',{
      expectedAccount:account,
      executable,
      method:'legacy-auth-status',
      reason:'命令退出 0 但输出为空'
    })
  }
  return buildAgyAuthStatus('probe_incompatible',{
    expectedAccount:account,
    executable,
    method:'legacy-auth-status',
    reason:compactLine(combined || error.message,90) || '未知返回格式'
  })
}

function classifyModernUsageProbe(error,stdout,stderr,logText,{account,executable}) {
  const safeStd=diagnostics(`${stdout || ''}\n${stderr || ''}`)
  const safeLog=diagnostics(logText || '')
  if(isProbeCliMissing(error)) {
    return buildAgyAuthStatus('cli_missing',{expectedAccount:account,executable,method:'print-usage'})
  }
  if(isProbeTimeout(error,safeStd)) {
    return buildAgyAuthStatus('probe_timeout',{expectedAccount:account,executable,method:'print-usage',reason:'-p /usage 探针超时'})
  }
  if(MODERN_PROBE_UNSUPPORTED_RE.test(safeStd)) {
    return buildAgyAuthStatus('probe_incompatible',{
      expectedAccount:account,
      executable,
      method:'print-usage',
      reason:'当前 CLI 不支持 -p /usage --output-format json 只读探针'
    })
  }

  let parsed=null
  const trimmedOut=String(stdout || '').trim()
  if(trimmedOut) {
    try {parsed=JSON.parse(trimmedOut)} catch {}
  }
  const {account:authedEmail,tailText}=extractModernAuthenticatedAccount(`${safeLog}\n${diagnostics(stderr || '')}`)
  const errSummary=diagnostics(`${parsed?.error || ''}\n${safeStd}\n${tailText}`)

  if(error || parsed?.status==='ERROR') {
    if(!authedEmail && UNAUTHENTICATED_RE.test(errSummary)) {
      return buildAgyAuthStatus('unauthenticated',{expectedAccount:account,executable,method:'print-usage'})
    }
    return buildAgyAuthStatus('probe_incompatible',{
      expectedAccount:account,
      executable,
      method:'print-usage',
      reason:compactLine(parsed?.error || safeStd || error?.message || '探针返回非预期错误',90)
    })
  }

  const validUsageEnvelope=Boolean(
    parsed &&
    parsed.status==='SUCCESS' &&
    parsed.command?.name==='usage' &&
    Array.isArray(parsed.command?.data?.groups) &&
    parsed.command.data.groups.length>0 &&
    (parsed.usage?.total_tokens ?? 0)===0
  )
  if(!validUsageEnvelope) {
    return buildAgyAuthStatus('probe_incompatible',{
      expectedAccount:account,
      executable,
      method:'print-usage',
      reason:'未返回有效的零消耗 /usage 配额结构，拒绝仅凭退出码 0 放行'
    })
  }

  if(account) {
    if(!authedEmail) {
      return buildAgyAuthStatus('probe_incompatible',{
        expectedAccount:account,
        executable,
        method:'print-usage',
        reason:`配额探针已响应，但未返回可核验的登录账号标识（需确认 ${account}）`
      })
    }
    if(!matchesExpectedAccount(authedEmail,account)) {
      return buildAgyAuthStatus('account_mismatch',{
        expectedAccount:account,
        observedAccount:authedEmail,
        executable,
        method:'print-usage'
      })
    }
  }

  return buildAgyAuthStatus('ready',{
    expectedAccount:account,
    account:authedEmail || account || 'verified',
    executable,
    method:'print-usage'
  })
}

export function createAgyAuthHealth({
  executable=agyBinary,
  account=process.env.AGENT_CONSOLE_AGY_ACCOUNT || '',
  probe=execFile,
  ttlMs=60000,
  legacyTimeoutMs=4000,
  modernTimeoutMs=20000,
  proxy,
  accessCheck,
  env=process.env,
  homeDir=os.homedir()
}={}) {
  const isDefaultRealProbe=probe===execFile
  const checkBinary=typeof accessCheck==='function' ? accessCheck : (isDefaultRealProbe ? agyAvailable : null)
  let current=buildAgyAuthStatus('unprobed',{expectedAccount:account,executable})
  let expires=0
  let inflight=null

  const startProbe=({force=false}={})=>{
    if(!force && Date.now()<expires) return Promise.resolve(current)
    if(inflight) return inflight

    if(!normalizeExpectedAccount(account)) {
      current=buildAgyAuthStatus('probe_incompatible',{expectedAccount:'',executable,reason:'请配置 phase2.agyAccount 或 AGENT_CONSOLE_AGY_ACCOUNT'})
      expires=Date.now()+ttlMs
      return Promise.resolve(current)
    }

    // Layer 1 & 2: Never spawn real agy binary in UI smoke / CI environments or isolated HOME without local agy-cli auth dir
    // (prevents agy v1.5.25+ from triggering interactive browser OAuth when unauthenticated)
    if(isDefaultRealProbe && isAgyProbeSuppressedEnv(env)) {
      current=buildAgyAuthStatus('unauthenticated',{expectedAccount:account,executable,method:'suppressed-env'})
      expires=Date.now()+ttlMs
      return Promise.resolve(current)
    }

    if(checkBinary && !checkBinary(executable)) {
      current=buildAgyAuthStatus('cli_missing',{expectedAccount:account,executable})
      expires=Date.now()+ttlMs
      return Promise.resolve(current)
    }

    if(isDefaultRealProbe && !hasLocalAgyAuthStore(homeDir,process.platform,env)) {
      current=buildAgyAuthStatus('unauthenticated',{expectedAccount:account,executable,method:'missing-local-auth-dir'})
      expires=Date.now()+ttlMs
      return Promise.resolve(current)
    }

    let resolveInflight
    const promise=new Promise(resolve=>{resolveInflight=resolve})
    inflight=promise
    const settle=nextStatus=>{
      current=nextStatus
      expires=Date.now()+ttlMs
      if(inflight===promise) inflight=null
      resolveInflight(nextStatus)
    }

    const legacyEnv=buildNoBrowserAgyEnv({homeDir,proxy})
    const wrapped1=isDefaultRealProbe
      ? wrapAgyCommandNoBrowser(executable,['auth','status'])
      : {command:executable,args:['auth','status']}

    const child1=probe(
      wrapped1.command,
      wrapped1.args,
      {env:legacyEnv,timeout:legacyTimeoutMs,maxBuffer:64*1024,killSignal:'SIGKILL'},
      (err1,stdout1='',stderr1='')=>{
        const combined1=`${stdout1 || ''}\n${stderr1 || ''}\n${err1?.message || ''}`
        if(!err1 || !LEGACY_AUTH_UNSUPPORTED_RE.test(combined1)) {
          settle(classifyLegacyAuthProbe(err1,stdout1,stderr1,{account,executable}))
          return
        }

        // Fallback to Antigravity CLI v1.5+ non-interactive, zero-token, read-only `/usage` JSON + `--log-file` probe
        // Protected by Layer 3 (no-browser env + open/xdg-open shim) + Layer 4 (macOS Seatbelt deny lsopen + OAuth log abort)
        let tmpDir=null
        let logFile=path.join(os.tmpdir(),`agy-auth-probe-${process.pid}-${Date.now()}.log`)
        try {
          tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-auth-probe-'))
          logFile=path.join(tmpDir,'cli.log')
        } catch {}

        let abortedInteractiveOauth=false
        let oauthWatchTimer=null
        const cleanupTmp=()=>{
          if(oauthWatchTimer) {
            clearInterval(oauthWatchTimer)
            oauthWatchTimer=null
          }
          if(tmpDir) {
            try {fs.rmSync(tmpDir,{recursive:true,force:true})} catch {}
          } else {
            try {fs.rmSync(logFile,{force:true})} catch {}
          }
        }

        const probeEnv=buildNoBrowserAgyEnv({
          homeDir,
          tmpDir:tmpDir || os.tmpdir(),
          proxy
        })
        const rawUsageArgs=['-p','/usage','--output-format','json','--log-file',logFile]
        const wrapped2=isDefaultRealProbe
          ? wrapAgyCommandNoBrowser(executable,rawUsageArgs)
          : {command:executable,args:rawUsageArgs}

        const child2=probe(
          wrapped2.command,
          wrapped2.args,
          {cwd:tmpDir || os.tmpdir(),env:probeEnv,timeout:modernTimeoutMs,maxBuffer:256*1024,killSignal:'SIGKILL'},
          (err2,stdout2='',stderr2='')=>{
            let logText=''
            try {
              if(fs.existsSync(logFile)) {
                const st=fs.lstatSync(logFile)
                if(st.isFile() && !st.isSymbolicLink() && st.size>0) {
                  const fd=fs.openSync(logFile,'r')
                  try {
                    const cap=Math.min(st.size,128*1024)
                    const buf=Buffer.alloc(cap)
                    const readBytes=fs.readSync(fd,buf,0,cap,Math.max(0,st.size-cap))
                    logText=buf.subarray(0,readBytes).toString('utf8')
                  } finally {
                    fs.closeSync(fd)
                  }
                }
              }
            } catch {} finally {
              cleanupTmp()
            }
            if(abortedInteractiveOauth || INTERACTIVE_OAUTH_LOG_RE.test(`${logText}\n${stderr2 || ''}`)) {
              settle(buildAgyAuthStatus('unauthenticated',{expectedAccount:account,executable,method:'print-usage'}))
              return
            }
            settle(classifyModernUsageProbe(err2,stdout2,stderr2,logText,{account,executable}))
          }
        )
        if(child2 && typeof child2.kill==='function') {
          oauthWatchTimer=setInterval(()=>{
            try {
              if(!fs.existsSync(logFile)) return
              const txt=fs.readFileSync(logFile,'utf8')
              if(INTERACTIVE_OAUTH_LOG_RE.test(txt)) {
                abortedInteractiveOauth=true
                clearInterval(oauthWatchTimer)
                oauthWatchTimer=null
                try {child2.kill('SIGKILL')} catch {}
              }
            } catch {}
          },200)
        }
        child2?.stdin?.end()
      }
    )
    child1?.stdin?.end()
    return promise
  }

  const health=()=>{
    if(Date.now()>=expires) void startProbe()
    return current.ready
  }
  health.status=({trigger=true}={})=>{
    if(trigger && Date.now()>=expires) void startProbe()
    return current
  }
  health.refresh=({force=false}={})=>startProbe({force})
  health.invalidate=()=>{expires=0}
  return health
}

export const agyAuthenticated=createAgyAuthHealth({account:process.env.AGENT_CONSOLE_AGY_ACCOUNT || ''})

function diagnostics(text) {
  return String(text || '')
    .replace(/\b(ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]+|AIza[\w-]{20,}|sk-[A-Za-z0-9_-]+|eyJ[A-Za-z0-9._-]+)\b/g,'[已隐藏]')
    .replace(/\x1b\[[0-9;]*[a-z]/gi,'')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'')
    .trim()
}

const shanghaiTimeFmt=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Shanghai',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false
})
function east8Clock(date=new Date()) {
  const p={}
  for(const x of shanghaiTimeFmt.formatToParts(date)) p[x.type]=x.value
  return `${p.hour==='24'?'00':p.hour}:${p.minute}:${p.second}`
}

function compactLine(raw,maxLen=140) {
  const cleaned=diagnostics(String(raw || ''))
    .replace(/```[\s\S]*?```/g,' [代码块] ')
    .replace(/^#+\s*/gm,'')
    .replace(/\s+/g,' ')
    .trim()
  if(!cleaned) return ''
  return cleaned.length>maxLen ? cleaned.slice(0,maxLen-1)+'…' : cleaned
}

export function summarizeStageText(raw,maxLen=165) {
  const text=diagnostics(String(raw || '')).replace(/```[\s\S]*?```/g,'').trim()
  if(!text) return ''
  const lines=text.split('\n').map(l=>l.replace(/^[-*>#\s]+/,'').trim()).filter(Boolean)
  const joined=lines.slice(0,3).join(' ； ')
  return compactLine(joined,maxLen)
}

function summarizeBriefThought(raw,maxLen=145) {
  const text=diagnostics(String(raw || '')).trim()
  if(!text) return ''
  const firstPara=text.split(/\n\s*\n/)[0] || text
  // Take first 1-2 sentences so logs reflect concrete stage transition without verbose inner monologue
  const sentences=firstPara.replace(/\s+/g,' ').split(/(?<=[。！？.!?])\s+/).filter(Boolean)
  const picked=sentences.slice(0,2).join(' ')
  return compactLine(picked,maxLen)
}

function shortenPathForLog(rawPath,roots=[]) {
  const p=String(rawPath || '').trim()
  if(!p) return ''
  for(const r of roots) {
    if(r && p.startsWith(r+'/')) return p.slice(r.length+1)
  }
  const brainMatch=p.match(/\/\.gemini\/antigravity(?:-cli)?\/brain\/[0-9a-f-]{36}\/(.+)$/i)
  if(brainMatch) return `brain/${brainMatch[1]}`
  const segs=p.split('/').filter(Boolean)
  return segs.length>3 ? '…/'+segs.slice(-3).join('/') : p
}

function stripLeadingCd(cmd) {
  return String(cmd || '')
    .trim()
    .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/i,'')
}

export function summarizeAgyToolCall(toolName,params={},roots=[]) {
  const name=String(toolName || 'tool')
  const p=params && typeof params==='object' ? params : {}
  if(name==='update_focus' && p.focus) {
    return `🎯 阶段焦点：${compactLine(p.focus,120)}`
  }
  if(name==='update_steps' && Array.isArray(p.steps) && p.steps.length) {
    const doneCnt=p.steps.filter(s=>s?.status==='done').length
    const active=p.steps.find(s=>s?.status==='in_progress')
    return `📋 阶段进度 (${doneCnt}/${p.steps.length} 完成)${active?.title ? ' · 正在执行：'+compactLine(active.title,85) : ''}`
  }
  if(name==='run_command') {
    const summary=p.toolSummary ? `[${compactLine(p.toolSummary,48)}] ` : ''
    const actualCmd=compactLine(stripLeadingCd(p.CommandLine || ''),95)
    return `调用 run_command · ${summary}${actualCmd}`.trim()
  }
  if(['read_file','edit_file','write_file','view_file'].includes(name)) {
    const rawFile=p.Path || p.TargetFile || ''
    const shortFile=shortenPathForLog(rawFile,roots)
    const range=(Number.isInteger(p.StartLine) || Number.isInteger(p.EndLine))
      ? ` (L${p.StartLine ?? 1}-${p.EndLine ?? 'end'})`
      : ''
    return `调用 ${name}${shortFile ? ' · '+shortFile+range : ''}`
  }
  if(name==='schedule') {
    const wait=p.DurationSeconds ? `${p.DurationSeconds}s` : (p.CronExpression || '')
    const prompt=compactLine(p.Prompt || '',65)
    return `调用 schedule${wait ? ' ('+wait+')' : ''}${prompt ? ' · '+prompt : ''}`
  }
  if(name==='invoke_subagent') {
    const role=p.Role || p.TypeName || 'subagent'
    const prompt=compactLine(p.Prompt || '',75)
    return `调用子智能体 [${compactLine(role,36)}]${prompt ? ' · '+prompt : ''}`
  }
  const fallback=p.toolSummary || p.Query || p.query || p.Pattern || p.Path || p.CommandLine || p.Prompt || ''
  const shortFallback=fallback ? compactLine(stripLeadingCd(fallback),90) : ''
  return `调用 ${name}${shortFallback ? ' · '+shortFallback : ''}`
}

function appendProgressMilestone(workspace,line,clean=String) {
  if(!workspace || !line) return
  try {
    const progFile=path.join(workspace,'PROGRESS.md')
    let prefix=''
    if(!fs.existsSync(progFile)) {
      prefix='# 实时阶段进展\n\n'
    }
    const entry=`- \`${east8Clock()}\` ${clean(diagnostics(line))}\n`
    fs.appendFileSync(progFile,prefix+entry,{mode:0o600})
  } catch {}
}

function latestDirMtimeMs(dir) {
  if(!dir) return 0
  let max=0
  try {
    const st=fs.statSync(dir)
    if(st.mtimeMs>max) max=st.mtimeMs
    for(const name of fs.readdirSync(dir)) {
      if(name==='node_modules' || name==='.git') continue
      try {
        const sub=fs.lstatSync(path.join(dir,name))
        if(sub.mtimeMs>max) max=sub.mtimeMs
      } catch {}
    }
  } catch {}
  return max
}

const AGY_SESSION_FILE='.agy-session.json'

function agyAgentFamily(assignee) {
  const a=String(assignee || '')
  if(a.startsWith('gemini')) return 'gemini'
  if(a.startsWith('claude')) return 'claude'
  return a
}

export function isTransientAgyAuthOrNetError(text) {
  return /UNAUTHENTICATED|\bcode 401\b|invalid authentication credentials|Expected OAuth 2 access token|Eligibility check failed|oauth2\/v2\/userinfo.*EOF|TLS handshake timeout|connection reset by peer|empty conversation id|failed to start conversation/i.test(String(text || ''))
}

function readSavedAgySession(workspace,assignee) {
  try {
    const file=path.join(workspace,AGY_SESSION_FILE)
    if(!fs.existsSync(file)) return null
    const data=JSON.parse(fs.readFileSync(file,'utf8'))
    const cid=typeof data?.conversation_id==='string' ? data.conversation_id.trim() : ''
    if(!cid || !/^[\w-]+$/.test(cid)) return null
    if(agyAgentFamily(data.assignee)!==agyAgentFamily(assignee)) return null
    if(data.force_resume===true) return cid
    const brainDir=path.join(os.homedir(),'.gemini','antigravity-cli','brain',cid)
    if(fs.existsSync(brainDir)) return cid
  } catch {}
  return null
}

function writeSavedAgySession(workspace,convId,model,assignee) {
  if(!workspace || !convId || !/^[\w-]+$/.test(convId)) return
  try {
    const file=path.join(workspace,AGY_SESSION_FILE)
    const payload=JSON.stringify({
      conversation_id:convId,
      model,
      assignee,
      updated_at:new Date().toISOString()
    })+'\n'
    fs.writeFileSync(file,payload,{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
  } catch {}
}

import {isSensitiveReadOnlyPath} from '../sandbox-policy.mjs'

function clearSavedAgySession(workspace) {
  try {fs.rmSync(path.join(workspace,AGY_SESSION_FILE),{force:true})} catch {}
}

function readBrainPlanArtifacts(convId,writtenPaths=[],{allowedRoots=null}={}) {
  const candidates=new Set(writtenPaths.filter(p=>typeof p==='string' && p.endsWith('.md')))
  const convBrainDir=(convId && /^[\w-]+$/.test(convId))
    ? path.join(os.homedir(),'.gemini','antigravity-cli','brain',convId)
    : null
  if(convBrainDir) {
    try {
      if(fs.existsSync(convBrainDir)) {
        for(const entry of fs.readdirSync(convBrainDir)) {
          if(entry.endsWith('.md')) candidates.add(path.join(convBrainDir,entry))
        }
      }
    } catch {}
  }
  const normalizedRoots=Array.isArray(allowedRoots) && allowedRoots.length>0
    ? [...new Set([...allowedRoots,convBrainDir].filter(Boolean).map(r=>{
        try {return fs.realpathSync(r)} catch {return path.resolve(r)}
      }))]
    : null

  const docs=[]
  for(const p of candidates) {
    let fd=null
    try {
      if(!path.isAbsolute(p) || isSensitiveReadOnlyPath(p)) continue
      const lst=fs.lstatSync(p)
      if(!lst.isFile() || lst.isSymbolicLink() || lst.nlink!==1 || lst.size<=0 || lst.size>512*1024) continue
      const realP=fs.realpathSync(p)
      if(isSensitiveReadOnlyPath(realP)) continue
      if(normalizedRoots && !normalizedRoots.some(rootDir=>realP===rootDir || realP.startsWith(rootDir+path.sep))) {
        continue
      }
      const openFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
      fd=fs.openSync(realP,openFlags)
      const fst=fs.fstatSync(fd)
      if(!fst.isFile() || fst.nlink!==1 || fst.size<=0 || fst.size>512*1024) continue
      const buf=Buffer.allocUnsafe(fst.size)
      const n=fs.readSync(fd,buf,0,fst.size,0)
      const content=buf.subarray(0,n).toString('utf8').trim()
      if(content.length>=80) docs.push(content)
    } catch {} finally {
      if(fd!==null) {
        try {fs.closeSync(fd)} catch {}
      }
    }
  }
  return docs
}

export function parseAgyOutput(stdout,{readOnly=false,allowedRoots=null}={}) {
  const trimmed=String(stdout || '').trim()
  if(!trimmed) return null
  // Plain single-JSON output compatibility
  try {
    const single=JSON.parse(trimmed)
    if(single && typeof single==='object' && !single.event) return single
  } catch {}

  let convId=null, resultObj=null
  let summedTokens=0, hasUsage=false, toolSteps=0
  const stepTexts=new Map()
  const writtenFiles=[]

  for(const rawLine of trimmed.split('\n')) {
    const line=rawLine.trim()
    if(!line.startsWith('{') || !line.endsWith('}')) continue
    let obj
    try {obj=JSON.parse(line)} catch {continue}
    if(!obj.event) {
      // Fallback for non-stream JSON object at the end of stdout
      resultObj=obj
      if(obj.conversation_id) convId=obj.conversation_id
      continue
    }
    if(obj.event==='init' && obj.conversation_id) {
      convId=obj.conversation_id
    } else if(obj.event==='step_update' && obj.step_update) {
      const su=obj.step_update
      if(su.conversation_id) convId=su.conversation_id
      if(su.step_type==='agent_response' && typeof su.text_delta==='string') {
        stepTexts.set(su.step_index,(stepTexts.get(su.step_index) || '')+su.text_delta)
      }
      if(su.state==='DONE' && Number.isSafeInteger(su.usage?.total_tokens)) {
        summedTokens+=su.usage.total_tokens
        hasUsage=true
      }
      if(su.step_type==='tool' && su.state==='DONE') {
        toolSteps++
        const toolName=String(su.tool_name || su.tool_info?.name || '')
        if(['write_file','edit_file','create_file'].includes(toolName)) {
          const p=su.tool_info?.parameters?.Path || su.tool_info?.parameters?.TargetFile
          if(typeof p==='string') writtenFiles.push(p)
        }
      }
    } else if(obj.event==='result' && obj.result) {
      resultObj=obj.result
      if(resultObj.conversation_id) convId=resultObj.conversation_id
    }
  }

  if(!resultObj && stepTexts.size) {
    const maxStep=Math.max(...stepTexts.keys())
    resultObj={
      conversation_id:convId,
      status:'SUCCESS',
      response:stepTexts.get(maxStep),
      usage:hasUsage ? {total_tokens:summedTokens} : undefined
    }
  }
  if(!resultObj) return null

  let reply=typeof resultObj.response==='string' ? resultObj.response : resultObj.result
  if(typeof reply==='string') reply=reply.trim()

  // When a plan or accept-edits task writes a user-facing Markdown report/checklist into brain/<convId>/*.md or outputs/*.md
  // and only leaves a short pointer in result.response (< 600 chars), merge the written Markdown artifact so REPLY.md is complete.
  // Never prepend when result.response already contains a full report (>= 600 chars) to avoid duplicating drafts.
  if(!reply || reply.length<600) {
    const planDocs=readBrainPlanArtifacts(convId,writtenFiles,{allowedRoots})
    if(planDocs.length) {
      const mergedPlan=planDocs.join('\n\n---\n\n')
      if(!reply || !reply.includes(mergedPlan.slice(0,Math.min(80,mergedPlan.length)))) {
        reply=reply && reply.length>60 ? `${mergedPlan}\n\n---\n\n### 补充说明\n\n${reply}` : mergedPlan
      }
    }
  }

  return {...resultObj,response:reply,_toolSteps:toolSteps}
}

function harvestBrainImages(workspace,sessionBrainDir,runStartedMs,maxCount=20) {
  try {
    const outDir=path.join(workspace,'outputs')
    fs.mkdirSync(outDir,{recursive:true,mode:0o700})
    const existing=fs.readdirSync(outDir).filter(f=>/\.(png|jpe?g|webp)$/i.test(f))
    if(existing.length>0) return existing.length
    const candidates=[]
    const roots=[]
    if(sessionBrainDir && fs.existsSync(sessionBrainDir)) roots.push(sessionBrainDir)
    else {
      const brainBase=path.join(os.homedir(),'.gemini','antigravity-cli','brain')
      if(fs.existsSync(brainBase)) {
        for(const d of fs.readdirSync(brainBase)) {
          const full=path.join(brainBase,d)
          try {
            const st=fs.lstatSync(full)
            if(st.isDirectory() && st.mtimeMs>=runStartedMs-5000) roots.push(full)
          } catch {}
        }
      }
    }
    for(const dir of roots) {
      for(const name of fs.readdirSync(dir)) {
        if(!/\.(png|jpe?g|webp)$/i.test(name)) continue
        const full=path.join(dir,name)
        try {
          const st=fs.lstatSync(full)
          if(!st.isFile() || st.isSymbolicLink() || st.mtimeMs<runStartedMs-2000 || st.size<=0 || st.size>25*1024*1024) continue
          const prefixMatch=name.match(/^(\d{1,2})[_-]/)
          candidates.push({name,full,mtimeMs:st.mtimeMs,slot:prefixMatch?prefixMatch[1].padStart(2,'0'):null})
        } catch {}
      }
    }
    if(!candidates.length) return 0
    const bySlot=new Map()
    const unslotted=[]
    for(const c of candidates) {
      if(c.slot) {
        const prev=bySlot.get(c.slot)
        if(!prev || c.mtimeMs>=prev.mtimeMs) bySlot.set(c.slot,c)
      } else unslotted.push(c)
    }
    const chosen=[...[...bySlot.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([,v])=>v),
      ...unslotted.sort((a,b)=>a.mtimeMs-b.mtimeMs)].slice(0,Math.max(1,maxCount))
    chosen.forEach((c,idx)=>{
      const ext=path.extname(c.name).toLowerCase()
      const dst=path.join(outDir,`gen-${String(idx+1).padStart(2,'0')}${ext}`)
      fs.copyFileSync(c.full,dst)
      fs.chmodSync(dst,0o600)
    })
    return chosen.length
  } catch {
    return 0
  }
}

export function agyWorkspaceActivity({readOnly,realWorkspace,realTarget,sessionBrainDir}) {
  return Math.max(latestDirMtimeMs(realWorkspace),
    !readOnly && realTarget!==realWorkspace ? latestDirMtimeMs(realTarget) : 0,
    !readOnly && sessionBrainDir ? latestDirMtimeMs(sessionBrainDir) : 0,
    !readOnly && sessionBrainDir ? latestDirMtimeMs(path.join(sessionBrainDir,'scratch')) : 0)
}

export async function agyRun({task,cwd,workspace,brief,route,signal,log=()=>{},clean=String,proxy,timeoutMs=taskBudget(task).maxCeilingMs,idleTimeoutMs=taskBudget(task).idleTimeoutMs},executable=agyBinary) {
  if(!agyAvailable(executable) || route?.provider!=='antigravity' || !allowedModels.has(route?.model)) {
    throw new Error('Antigravity CLI 受控执行环境不可用')
  }
  const {readOnly}=taskBudget(task)
  const watchdog=new AbortController()
  let abortReason=''
  const maxTimer=setTimeout(()=>{
    const mins=Math.round(timeoutMs/60000)
    const label=mins>=120 ? `${(mins/60).toFixed(mins%60===0?0:1)} 小时` : `${mins} 分钟`
    abortReason=`Antigravity CLI 执行超过 ${label}安全总时长上限`
    watchdog.abort()
  },timeoutMs)
  maxTimer.unref?.()
  let idleTimer=null
  const resetIdle=()=>{
    if(idleTimer) clearTimeout(idleTimer)
    idleTimer=setTimeout(()=>{
      abortReason=`Antigravity CLI 连续 ${Math.round(idleTimeoutMs/60000)} 分钟无任何执行进展或文件活动，已超时中止`
      watchdog.abort()
    },idleTimeoutMs)
    idleTimer.unref?.()
  }
  resetIdle()
  const control=signal ? AbortSignal.any([signal,watchdog.signal]) : watchdog.signal
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-agy-'))
  try {
    const runStartedMs=Date.now()
    const isImageTask=!readOnly && task.task_type==='image'
    const realWorkspace=fs.realpathSync(workspace)
    if(isImageTask) fs.mkdirSync(path.join(realWorkspace,'outputs'),{recursive:true,mode:0o700})
    const realTarget=fs.realpathSync(cwd)
    const hasRepoDir=readOnly && realTarget!==realWorkspace && fs.existsSync(realTarget)
    const runCwd=readOnly ? tmpDir : (isImageTask ? realWorkspace : realTarget)
    const parentRepoGit=!readOnly && !isImageTask && task.repository && fs.existsSync(path.join(task.repository,'.git'))
      ? fs.realpathSync(path.join(task.repository,'.git'))
      : null
    if(!readOnly && !isImageTask && task.repository && realTarget!==realWorkspace) {
      linkWorktreeNodeModulesReadOnly(realTarget,task.repository)
    }
    const repoNmDirs=!readOnly && !isImageTask && task.repository
      ? resolveRepoNodeModulesPaths(task.repository)
      : []
    const hasGradleProject=!readOnly && !isImageTask && (
      fs.existsSync(path.join(realTarget,'gradlew')) ||
      fs.existsSync(path.join(realTarget,'android','gradlew'))
    )
    const jdkHome=hasGradleProject ? (discoverLocalJdkHomes()[0] || null) : null
    const androidSdk=hasGradleProject ? (discoverLocalAndroidSdks(task.repository)[0] || null) : null
    const gradleUserHome=hasGradleProject ? path.join(os.homedir(),'.gradle') : null
    if(gradleUserHome) {
      try {fs.mkdirSync(gradleUserHome,{recursive:true})} catch {}
    }
    const extraSandboxDirs=[...new Set([
      ...(!readOnly && realWorkspace!==runCwd ? [realWorkspace] : []),
      ...(parentRepoGit ? [parentRepoGit] : []),
      ...repoNmDirs,
      ...(jdkHome ? [jdkHome] : []),
      ...(androidSdk ? [androidSdk] : []),
      ...(gradleUserHome && fs.existsSync(gradleUserHome) ? [gradleUserHome] : [])
    ])]
    const imageSuffix=isImageTask
      ? `\n\n## 多模态生图交付要求\n- 目标输出目录：\`${path.join(realWorkspace,'outputs')}\`（输入参考图位于 \`${path.join(realWorkspace,'inputs')}\`）。\n- 请按要求生成 ${Math.max(1,Math.min(20,Number(task.spec?.count)||4))} 张图，并将最终图片文件直接保存或拷贝为 \`${path.join(realWorkspace,'outputs')}/gen-01.png\`（或 \`.jpg\`/\`.webp\`）等序号文件。\n- 严禁使用 \`read_file\` 反复回读已生成的大体积图片文件，生成并拷入 \`outputs/\` 后直接输出简短文字清单即可。`
      : ''
    const fullBrief=readOnly
      ? [
          hasRepoDir
            ? `目标代码仓库目录：${realTarget}（只读分析模式：可只读查看文件、Git 分支与历史提交，严禁修改或写入目标仓库任何文件）。`
            : '当前为独立方案只读分析模式。',
          '重要要求：请完成全部代码核查与深入分析后，在最终回复中直接输出完整、详尽的 Markdown 方案正文（包含具体代码位置、问题分析、取舍与验证方式），切勿仅输出首轮“正在检查…”前置提示。',
          brief
        ].join('\n\n')
      : brief+imageSuffix

    const node22Dir=path.dirname(process.execPath)
    const pathRoots=[realTarget,realWorkspace].filter(Boolean)
    let resumeConvId=readSavedAgySession(realWorkspace,task.assignee)
    let activeConvId=resumeConvId || null
    let sessionBrainDir=activeConvId ? path.join(os.homedir(),'.gemini','antigravity-cli','brain',activeConvId) : null
    let accumulatedTokens=0
    let hasAccumulatedTokens=false

    const maxAttempts=3
    let finalParsed=null, finalReply=''

    for(let attempt=0;attempt<maxAttempts;attempt++) {
      control.throwIfAborted()
      const usingResume=Boolean(resumeConvId)
      const promptText=usingResume
        ? [
            '刚才的运行因临时鉴权令牌轮换或中断而暂停，现已恢复同一会话上下文。',
            '请基于本会话已完成的前序步骤与当前工作区最新文件状态，直接继续完成剩余收尾工作（切勿从头重做已完成的修改），并在最终回复中输出完整、详尽的 Markdown 交付总结报告。',
            ...(task.review_note ? [`补充验收说明：${task.review_note}`] : [])
          ].join('\n\n')
        : fullBrief

      const args=readOnly
        ? [...(usingResume?['--resume',resumeConvId]:[]),'-p',promptText,'--model',route.model,'--mode','plan','--dangerously-skip-permissions','--sandbox',
           ...(hasRepoDir?['--add-dir',realTarget]:[]),
           '--output-format','stream-json','--print-timeout','0s']
        : [...(usingResume?['--resume',resumeConvId]:[]),'-p',promptText,'--model',route.model,'--mode','accept-edits','--dangerously-skip-permissions','--sandbox',
           '--disable-slash-commands','--add-dir',runCwd,...extraSandboxDirs.flatMap(d=>['--add-dir',d]),
           '--output-format','stream-json','--print-timeout','0s']

      log(usingResume
        ? `🔄 正在断点续跑 agy 会话 #${resumeConvId.slice(0,8)} (${route.model}，第 ${attempt+1} 轮尝试)`
        : `正在调用 agy (${route.model}，${readOnly?'只读方案':'工作区受控执行'}${hasRepoDir?' · 挂载仓库 '+path.basename(realTarget):''})`)

      const pathParts=[
        node22Dir,
        ...(jdkHome && fs.existsSync(path.join(jdkHome,'bin')) ? [path.join(jdkHome,'bin')] : []),
        '/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'
      ]
      const runCmd=wrapAgyCommandNoBrowser(executable,args)
      const child=spawn(runCmd.command,runCmd.args,{
        cwd:runCwd,
        env:buildNoBrowserAgyEnv({
          homeDir:os.homedir(),
          tmpDir,
          pathEntries:pathParts,
          proxy,
          extraEnv:{
            ...(jdkHome ? {JAVA_HOME:jdkHome} : {}),
            ...(androidSdk ? {ANDROID_HOME:androidSdk,ANDROID_SDK_ROOT:androidSdk} : {})
          }
        }),
        detached:true,
        stdio:['ignore','pipe','pipe']
      })
      const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,sig)=>resolve(code ?? sig))})
      const stop=()=>{try {process.kill(-child.pid,'SIGKILL')} catch {}}
      control.addEventListener('abort',stop,{once:true})
      let overflow=false
      const outChunks=[], errChunks=[]
      let outSize=0, errSize=0
      child.stdout.on('data',chunk=>{
        resetIdle()
        outSize+=chunk.length
        if(outSize>8*1024*1024) {overflow=true;stop()}
        else outChunks.push(chunk)
      })
      child.stderr.on('data',chunk=>{
        resetIdle()
        errSize+=chunk.length
        if(errSize>1024*1024) {overflow=true;stop()}
        else errChunks.push(chunk)
      })

      const loggedRespStart=new Set()
      const loggedRespDone=new Set()
      const liveRespText=new Map()
      const loggedToolSteps=new Set()
      const loggedTranscriptSteps=new Set()
      const rl=createInterface({input:child.stdout,crlfDelay:Infinity})
      rl.on('line',line=>{
        if(!line.startsWith('{')) return
        try {
          const ev=JSON.parse(line)
          const cid=ev?.conversation_id || ev?.step_update?.conversation_id || ev?.result?.conversation_id
          if(cid && /^[\w-]+$/.test(cid)) {
            if(cid!==activeConvId) {
              activeConvId=cid
              writeSavedAgySession(realWorkspace,cid,route.model,task.assignee)
            }
            if(!sessionBrainDir) {
              sessionBrainDir=path.join(os.homedir(),'.gemini','antigravity-cli','brain',cid)
            }
          }
          const su=ev?.step_update
          if(ev.event==='step_update' && su?.step_type==='tool' && su.state==='ACTIVE' && !loggedToolSteps.has(su.step_index)) {
            loggedToolSteps.add(su.step_index)
            loggedTranscriptSteps.add(su.step_index)
            const tName=su.tool_name || su.tool_info?.name || 'tool'
            const params=su.tool_info?.parameters || {}
            const rawProbe=params.Path || params.CommandLine || params.Query || ''
            const brainMatch=String(rawProbe).match(/(\/[^\s"']*\/\.gemini\/antigravity-cli\/brain\/([0-9a-f-]{36}))/)
            if(brainMatch) {
              sessionBrainDir=brainMatch[1]
              if(!activeConvId) {
                activeConvId=brainMatch[2]
                writeSavedAgySession(realWorkspace,activeConvId,route.model,task.assignee)
              }
            }
            const desc=summarizeAgyToolCall(tName,params,pathRoots)
            log(`agy 步骤 #${su.step_index} ${desc}`)
            if(tName==='update_focus' || tName==='update_steps') {
              appendProgressMilestone(realWorkspace,desc,clean)
            }
          } else if(ev.event==='step_update' && su?.step_type==='agent_response') {
            loggedTranscriptSteps.add(su.step_index)
            if(typeof su.text_delta==='string' && su.text_delta) {
              liveRespText.set(su.step_index,(liveRespText.get(su.step_index) || '')+su.text_delta)
            }
            if(!loggedRespStart.has(su.step_index) && su.state!=='DONE') {
              loggedRespStart.add(su.step_index)
              log(`agy 步骤 #${su.step_index} 正在生成阶段回复…`)
            }
            if(su.state==='DONE' && !loggedRespDone.has(su.step_index)) {
              loggedRespDone.add(su.step_index)
              const fullTxt=liveRespText.get(su.step_index) || ''
              liveRespText.delete(su.step_index)
              const digest=summarizeStageText(fullTxt)
              if(digest) {
                log(`💬 agy 阶段回复 #${su.step_index}：${clean(digest)}`)
                appendProgressMilestone(realWorkspace,`阶段回复 #${su.step_index}：${digest}`,clean)
              }
            }
          }
        } catch {}
      })

      // Initialize lastTxOffset to existing transcript size when resuming so we only tail newly appended steps!
      let lastTxOffset=0, lastTxMtime=0
      if(usingResume && sessionBrainDir) {
        try {
          const existingTx=path.join(sessionBrainDir,'.system_generated','logs','transcript.jsonl')
          if(fs.existsSync(existingTx)) {
            const st=fs.statSync(existingTx)
            lastTxOffset=st.size
            lastTxMtime=st.mtimeMs
          }
        } catch {}
      }
      let lastDirActivityMs=Date.now()
      const loggedThoughtSteps=new Set()
      const txWatcher=setInterval(()=>{
        const wsMtime=agyWorkspaceActivity({readOnly,realWorkspace,realTarget,sessionBrainDir})
        if(wsMtime>lastDirActivityMs) {
          lastDirActivityMs=wsMtime
          resetIdle()
        }

        if(!sessionBrainDir) return
        const txPath=path.join(sessionBrainDir,'.system_generated','logs','transcript.jsonl')
        try {
          if(!fs.existsSync(txPath)) return
          const st=fs.statSync(txPath)
          if(st.size<=lastTxOffset && st.mtimeMs<=lastTxMtime) return
          if(!readOnly) resetIdle()
          lastTxMtime=st.mtimeMs
          if(st.size>lastTxOffset && st.size<=16*1024*1024) {
            const fd=fs.openSync(txPath,'r')
            try {
              const len=Math.min(st.size-lastTxOffset,512*1024)
              const buf=Buffer.alloc(len)
              const n=fs.readSync(fd,buf,0,len,lastTxOffset)
              lastTxOffset+=n
              const chunkText=buf.subarray(0,n).toString('utf8')
              for(const rawLn of chunkText.split('\n')) {
                const ln=rawLn.trim()
                if(!ln.startsWith('{') || !ln.endsWith('}')) continue
                try {
                  const row=JSON.parse(ln)
                  const sIdx=row?.step_index
                  if(!Number.isInteger(sIdx) || row.type!=='PLANNER_RESPONSE') continue
                  const calls=Array.isArray(row.tool_calls) ? row.tool_calls : []
                  const contentDigest=row.content ? summarizeStageText(row.content) : ''
                  const thoughtDigest=!contentDigest && row.thinking ? summarizeBriefThought(row.thinking) : ''

                  if(contentDigest && !loggedRespDone.has(sIdx)) {
                    loggedRespDone.add(sIdx)
                    log(`💬 agy 阶段回复 #${sIdx}：${clean(contentDigest)}`)
                    appendProgressMilestone(realWorkspace,`阶段回复 #${sIdx}：${contentDigest}`,clean)
                  } else if(thoughtDigest && !loggedRespDone.has(sIdx) && !loggedThoughtSteps.has(sIdx)) {
                    loggedThoughtSteps.add(sIdx)
                    log(`💭 agy 阶段小结 #${sIdx}：${clean(thoughtDigest)}`)
                    appendProgressMilestone(realWorkspace,`阶段小结 #${sIdx}：${thoughtDigest}`,clean)
                  }

                  if(!loggedTranscriptSteps.has(sIdx)) {
                    loggedTranscriptSteps.add(sIdx)
                    for(const fc of calls) {
                      if(fc?.name==='update_focus' || fc?.name==='update_steps') {
                        const focusDesc=summarizeAgyToolCall(fc.name,fc.args || {},pathRoots)
                        log(`agy 步骤 #${sIdx} ${focusDesc}`)
                        appendProgressMilestone(realWorkspace,focusDesc,clean)
                      }
                    }
                    const workCalls=calls.filter(fc=>fc?.name!=='update_focus' && fc?.name!=='update_steps')
                    if(workCalls.length>0) {
                      const c0=workCalls[0]
                      const desc=summarizeAgyToolCall(c0.name,c0.args || {},pathRoots)
                      log(`agy 步骤 #${sIdx} ${desc}${workCalls.length>1?` (+${workCalls.length-1} 项并行调用)`:''}`)
                    }
                  }
                } catch {}
              }
            } finally {
              fs.closeSync(fd)
            }
          } else {
            lastTxOffset=st.size
          }
        } catch {}
      },4000)
      txWatcher.unref?.()

      let code
      try {code=await exited} finally {
        clearInterval(txWatcher)
        rl.close()
        control.removeEventListener('abort',stop)
        stop()
      }
      if(control.aborted) {
        clearTimeout(maxTimer)
        if(idleTimer) clearTimeout(idleTimer)
        return {error:true,tokens:null,detail:abortReason || 'Antigravity CLI 执行已超时或停止'}
      }
      if(overflow) {
        clearTimeout(maxTimer)
        if(idleTimer) clearTimeout(idleTimer)
        return {error:true,tokens:null,detail:'Antigravity CLI 返回内容超出保留上限'}
      }

      const stdout=Buffer.concat(outChunks).toString('utf8')
      const stderr=Buffer.concat(errChunks).toString('utf8')
      const parsed=parseAgyOutput(stdout,{
        readOnly,
        allowedRoots:[realWorkspace,realTarget,sessionBrainDir].filter(Boolean)
      })
      if(Number.isSafeInteger(parsed?.usage?.total_tokens) && parsed.usage.total_tokens>=0) {
        accumulatedTokens+=parsed.usage.total_tokens
        hasAccumulatedTokens=true
      }
      const reply=typeof parsed?.response==='string' ? parsed.response : parsed?.result

      if(code!==0 || (parsed?.status && parsed.status!=='SUCCESS') || parsed?.is_error || typeof reply!=='string' || !reply.trim()) {
        const info=[parsed?.error?.message,parsed?.error,stderr,reply,stdout].find(text=>typeof text==='string' && text.trim())
        const combinedErr=diagnostics([parsed?.error?.message,parsed?.error,stderr,stdout].filter(text=>typeof text==='string' && text.trim()).join('\n'))
        const rawDiag=diagnostics(info || '')
        const reason=rawDiag ? clean(rawDiag).slice(0,1600) : ''

        // Auto-refresh OAuth2 token & resume seamlessly on transient 401 UNAUTHENTICATED / userinfo EOF!
        const authError=/UNAUTHENTICATED|\b401\b|Eligibility|Expected OAuth 2 access token/i.test(combinedErr || rawDiag)
        if(attempt+1<maxAttempts && (!authError || (activeConvId && attempt===0)) && isTransientAgyAuthOrNetError(combinedErr || rawDiag)) {
          if(activeConvId) resumeConvId=activeConvId
          const authDiag=diagnostics(stderr || parsed?.error?.message || rawDiag)
          log(`⚠️ agy 遇到临时 OAuth 令牌轮换或网络抖动（${clean(authDiag).slice(0,110)}），正在自动刷新凭证并续跑${resumeConvId?'会话 #'+resumeConvId.slice(0,8):''}（第 ${attempt+1}/${maxAttempts-1} 次恢复）…`)
          await new Promise(r=>setTimeout(r,1500))
          resetIdle()
          continue
        }
        // If resuming a stale session failed with conversation-not-found, clear checkpoint and retry fresh once
        if(usingResume && attempt+1<maxAttempts && /conversation.*not found|session.*not found|no such conversation/i.test(combinedErr || rawDiag)) {
          clearSavedAgySession(realWorkspace)
          resumeConvId=null
          activeConvId=null
          sessionBrainDir=null
          log('原断点会话不存在，自动回退为基于当前工作区代码重新启动会话…')
          resetIdle()
          continue
        }

        clearTimeout(maxTimer)
        if(idleTimer) clearTimeout(idleTimer)
        return {error:true,tokens:hasAccumulatedTokens?accumulatedTokens:null,detail:`Antigravity CLI 退出 ${code}${reason?'。'+reason:''}`}
      }

      finalParsed=parsed
      finalReply=reply.trim()
      break
    }

    clearTimeout(maxTimer)
    if(idleTimer) clearTimeout(idleTimer)

    const trimmedReply=finalReply
    // Guard against Turn-1 incomplete preamble ("正在检查当前工作区...") being mistaken for final answer
    if(trimmedReply.length<120 && /^正在(检查|读取|查看|定位|分析|检索|扫描)/.test(trimmedReply) && !(finalParsed?._toolSteps>0)) {
      return {error:true,tokens:hasAccumulatedTokens?accumulatedTokens:null,detail:`Antigravity CLI 仅输出首轮前置说明即提前结束（${clean(diagnostics(trimmedReply))}），请重试`}
    }
    if(isImageTask) {
      const harvested=harvestBrainImages(realWorkspace,sessionBrainDir,runStartedMs,Number(task.spec?.count)||20)
      if(harvested>0) log(`已自动归集 agy 会话生成的 ${harvested} 张图片至 outputs/`)
    } else if(readOnly) {
      try {
        const tmpOut=path.join(tmpDir,'outputs')
        if(fs.existsSync(tmpOut)) {
          const dstOut=path.join(realWorkspace,'outputs')
          for(const name of fs.readdirSync(tmpOut)) {
            if(!/\.(md|txt|json|html|csv)$/i.test(name)) continue
            const srcFile=path.join(tmpOut,name)
            const st=fs.lstatSync(srcFile)
            if(!st.isFile() || st.isSymbolicLink() || st.size<=0 || st.size>2*1024*1024) continue
            fs.mkdirSync(dstOut,{recursive:true,mode:0o700})
            const dstFile=path.join(dstOut,name)
            fs.copyFileSync(srcFile,dstFile)
            fs.chmodSync(dstFile,0o600)
          }
        }
      } catch {}
    }
    const tokens=hasAccumulatedTokens ? accumulatedTokens : null
    clearSavedAgySession(realWorkspace)
    fs.writeFileSync(path.join(workspace,'REPLY.md'),clean(diagnostics(trimmedReply))+'\n',
      {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    return {tokens,detail:`agy (${route.model}) 已完成`+(tokens===null?'，用量未返回':`，tokens=${tokens}`)}
  } finally {
    fs.rmSync(tmpDir,{recursive:true,force:true})
  }
}
