import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {timingSafeEqual} from 'node:crypto'
import {fileURLToPath} from 'node:url'

export const WORKER_VERSION='0.16.0'
export const DEFAULT_WORKER_ROOT=path.resolve(process.env.WIN_WORKER_HOME || fileURLToPath(new URL('../',import.meta.url)))
const TAILSCALE_IPV4_RE=/^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}$/
const SAFE_WORKER_TASK_ID_RE=/^[A-Za-z0-9_-]{2,96}$/

export function fail(message,status=400,code=null) {
  throw Object.assign(new Error(message),{status,code})
}

export function assertSafeWorkerTaskId(taskId) {
  const clean=typeof taskId==='string' ? taskId.trim() : String(taskId ?? '').trim()
  if(!SAFE_WORKER_TASK_ID_RE.test(clean)) {
    fail('无效的任务标识 task_id',400,'invalid_task_id')
  }
  return clean
}

export function now() {
  return new Date().toISOString()
}

export function isTailscaleIp(ip) {
  return typeof ip==='string' && TAILSCALE_IPV4_RE.test(ip.trim())
}

/**
 * Enforces Requirement §3:
 * Codex MUST be invoked via the bundled application CLI absolute path, NEVER relying on bare PATH lookup.
 */
export function isExplicitBundledCliPath(binPath) {
  if(typeof binPath!=='string') return false
  const trimmed=binPath.trim()
  if(!trimmed) return false
  // Accept both Windows absolute paths (C:\... or \\server\...) and POSIX absolute paths (/...) for cross-platform testing
  const isWinAbs=/^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)
  const isPosixAbs=trimmed.startsWith('/')
  return isWinAbs || isPosixAbs
}

let appxCodexCache={at:0,resolved:''}

/**
 * Resolves the active bundled Codex CLI executable when Microsoft Store auto-updates
 * `C:\Program Files\WindowsApps\OpenAI.Codex_<version>_x64__<pub>\app\resources\codex.exe`.
 * Preserves the strict absolute bundled path requirement (never falls back to bare PATH).
 */
export function resolveBundledWinCodexBinary(configuredPath,{
  platform=process.platform,
  existsFn=p=>Boolean(p && fs.existsSync(p)),
  readdirFn=dir=>fs.readdirSync(dir),
  execFileSyncFn=execFileSync,
  cacheTtlMs=30000
}={}) {
  const raw=typeof configuredPath==='string' ? configuredPath.trim() : ''
  if(!raw || !isExplicitBundledCliPath(raw)) return raw
  if(existsFn(raw)) return raw

  const winAppsMatch=raw.match(/^([A-Za-z]:[\\/].*?[\\/]WindowsApps)[\\/]OpenAI\.Codex_[^\\/]+[\\/](.+)$/i) ||
    raw.match(/^(\/.*\/WindowsApps)\/OpenAI\.Codex_[^/]+\/(.+)$/i)
  if(!winAppsMatch) return raw

  const [,windowsAppsDir,relInsidePkg]=winAppsMatch
  const sep=raw.includes('\\') ? '\\' : '/'
  const joinPkg=(pkgDir,rel)=>pkgDir.replace(/[\\/]+$/,'')+sep+rel.replace(/[\\/]+/g,sep)

  // 1) Try scanning WindowsApps directory entries sorted descending by version
  try {
    const entries=readdirFn(windowsAppsDir)
      .filter(name=>/^OpenAI\.Codex_/i.test(String(name)))
      .sort((a,b)=>String(b).localeCompare(String(a),undefined,{numeric:true,sensitivity:'base'}))
    for(const dirName of entries) {
      const candidate=joinPkg(windowsAppsDir+sep+dirName,relInsidePkg)
      if(isExplicitBundledCliPath(candidate) && existsFn(candidate)) return candidate
    }
  } catch {}

  // 2) On Windows 10/11, standard users lack ListDirectory ACL on C:\Program Files\WindowsApps,
  //    so query Get-AppxPackage InstallLocation via PowerShell and verify explicit bundled binary existence.
  if(platform==='win32') {
    const nowMs=Date.now()
    if(cacheTtlMs>0 && appxCodexCache.resolved && nowMs-appxCodexCache.at<cacheTtlMs && existsFn(appxCodexCache.resolved)) {
      return appxCodexCache.resolved
    }
    try {
      const installLoc=String(execFileSyncFn('powershell.exe',[
        '-NoProfile','-NonInteractive','-Command',
        "Get-AppxPackage -Name 'OpenAI.Codex*' | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation"
      ],{encoding:'utf8',timeout:4000,stdio:['ignore','pipe','ignore'],windowsHide:true}) || '').trim().split(/\r?\n/)[0]?.trim()
      if(installLoc) {
        const candidate=joinPkg(installLoc,relInsidePkg)
        if(isExplicitBundledCliPath(candidate) && existsFn(candidate)) {
          appxCodexCache={at:nowMs,resolved:candidate}
          return candidate
        }
      }
    } catch {}
  }

  return raw
}

export function safeEqual(expectedText,suppliedText) {
  const expected=Buffer.from(String(expectedText || ''))
  const supplied=Buffer.from(String(suppliedText || ''))
  return expected.length===supplied.length && timingSafeEqual(expected,supplied)
}

export function bearerAuthorized(req,token) {
  return Boolean(token) && safeEqual('Bearer '+token,req.headers?.authorization || '')
}

export function redactWorkerText(text,cfg={}) {
  let out=String(text || '')
  for(const secret of [cfg?.token,cfg?.magpieKey,cfg?.jarvisSigningSecret].filter(Boolean)) {
    out=out.replaceAll(secret,'[已隐藏]')
  }
  return out
    .replace(/\bBearer\s+[\w.+/=-]+/gi,'[已隐藏]')
    .replace(/\b(sk-[A-Za-z0-9_-]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9._-]+|ya29\.[A-Za-z0-9._-]+)\b/g,'[已隐藏]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi,'$1[已隐藏]')
}

export function validateBindHost(host,{allowLoopbackTest=false}={}) {
  const clean=String(host || '').trim()
  if(!clean || clean==='0.0.0.0' || clean==='::' || clean==='*') {
    fail(`安全拒绝：Win 执行端禁止监听公网或通配地址 (${clean || '空'})，仅允许监听 Tailscale 网段 (100.64.0.0/10)`,400,'invalid_bind_host')
  }
  if(isTailscaleIp(clean)) return clean
  if(allowLoopbackTest && clean==='127.0.0.1') return clean
  fail(`安全拒绝：监听地址 ${clean} 不属于 Tailscale CGNAT 网段 (100.64.0.0/10)`,400,'non_tailscale_bind_host')
}

export function normalizeWorkerConfig(raw={},workerRoot=DEFAULT_WORKER_ROOT) {
  const allowLoopbackTest=raw.allowLoopbackTest===true
  const tailscaleIp=validateBindHost(raw.tailscaleIp || '',{allowLoopbackTest})
  const port=Number.isInteger(raw.port) ? raw.port : 42862
  const minPort=allowLoopbackTest ? 0 : 1
  if(port<minPort || port>65535) fail('Win 执行端端口配置无效',400,'invalid_port')
  const token=typeof raw.token==='string' ? raw.token.trim() : ''
  if(token.length<32) fail('Win 执行端 token 需与 Hub 一致且长度 >= 32',400,'invalid_token')

  const hubUrl=typeof raw.hubUrl==='string' && /^https?:\/\//i.test(raw.hubUrl.trim())
    ? raw.hubUrl.trim().replace(/\/+$/,'')
    : ''
  const magpieUrl=typeof raw.magpieUrl==='string' && /^http:\/\/127\.0\.0\.1:\d+$/i.test(raw.magpieUrl.trim())
    ? raw.magpieUrl.trim()
    : 'http://127.0.0.1:3425'
  const hostname=typeof raw.hostname==='string' && raw.hostname.trim()
    ? raw.hostname.trim()
    : (os.hostname() || 'win-worker')
  const nodeId=typeof raw.nodeId==='string' && raw.nodeId.trim() ? raw.nodeId.trim() : 'win'
  const dshInstanceId=typeof raw.dshInstanceId==='string' && raw.dshInstanceId.trim() && raw.dshInstanceId.trim()!=='mac-primary'
    ? raw.dshInstanceId.trim()
    : `win-${hostname}`
  const dshHome=typeof raw.dshHome==='string' && raw.dshHome.trim()
    ? raw.dshHome.trim()
    : path.join(workerRoot,'dsh-home')

  return {
    nodeId,
    hostname,
    tailscaleIp,
    port,
    hubUrl,
    token,
    magpieKey:typeof raw.magpieKey==='string' ? raw.magpieKey.trim() : '',
    jarvisSigningSecret:typeof raw.jarvisSigningSecret==='string' ? raw.jarvisSigningSecret.trim() : '',
    allowLoopbackTest,
    heartbeatIntervalMs:Number.isInteger(raw.heartbeatIntervalMs) && raw.heartbeatIntervalMs>=2000 ? raw.heartbeatIntervalMs : 15000,
    workerRoot,
    magpieUrl,
    agyBinary:typeof raw.agyBinary==='string' ? raw.agyBinary.trim() : '',
    agyAccount:typeof raw.agyAccount==='string' && raw.agyAccount.trim() ? raw.agyAccount.trim() : '',
    agyPlan:typeof raw.agyPlan==='string' && raw.agyPlan.trim() ? raw.agyPlan.trim() : 'pro',
    codexBinary:resolveBundledWinCodexBinary(typeof raw.codexBinary==='string' ? raw.codexBinary.trim() : ''),
    codexPlan:typeof raw.codexPlan==='string' && raw.codexPlan.trim() ? raw.codexPlan.trim() : 'auto',
    codexModel:typeof raw.codexModel==='string' && raw.codexModel.trim() ? raw.codexModel.trim() : 'auto/gpt-6.2-sol',
    dshBinary:typeof raw.dshBinary==='string' ? raw.dshBinary.trim() : '',
    dshInstanceId,
    dshHome,
    javaHome:typeof raw.javaHome==='string' ? raw.javaHome.trim() : (process.env.JAVA_HOME || ''),
    androidSdk:typeof raw.androidSdk==='string' ? raw.androidSdk.trim() : (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || ''),
    gitBinary:typeof raw.gitBinary==='string' && raw.gitBinary.trim() ? raw.gitBinary.trim() : (process.platform==='win32' ? 'git.exe' : '/usr/bin/git'),
    gitCredentials:{
      store:'wincredman',
      nonInteractive:true,
      expectedHost:'github.com',
      ...(raw.gitCredentials && typeof raw.gitCredentials==='object' ? raw.gitCredentials : {})
    }
  }
}

export function loadWorkerConfig(configFile=process.env.WIN_WORKER_CONFIG || path.join(DEFAULT_WORKER_ROOT,'config.json')) {
  if(!fs.existsSync(configFile)) {
    fail(`未找到 Win 执行端配置文件: ${configFile}（请参考 config.example.json 创建）`,500,'missing_config')
  }
  const parsed=JSON.parse(fs.readFileSync(configFile,'utf8'))
  const workerRoot=path.dirname(path.resolve(configFile))
  for(const sub of ['data','logs','workspaces','dsh-home']) {
    fs.mkdirSync(path.join(workerRoot,sub),{recursive:true,mode:0o700})
  }
  return normalizeWorkerConfig(parsed,workerRoot)
}
