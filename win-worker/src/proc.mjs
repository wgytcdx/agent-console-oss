import {ChildProcess,execFile,spawn} from 'node:child_process'
import path from 'node:path'

const WINDOWS_BATCH_RE=/\.(?:cmd|bat)$/i
const SAFE_UNQUOTED_ARG_RE=/^[A-Za-z0-9_./:\\@+-]+$/

export function isWindowsBatchFile(cmd) {
  return typeof cmd==='string' && WINDOWS_BATCH_RE.test(cmd.trim())
}

export function needsCmdWrapper(cmd,platform=process.platform) {
  return platform==='win32' && isWindowsBatchFile(cmd)
}

/**
 * Escapes a single argument for `cmd.exe /d /s /c "<cmdLine>"` with
 * `windowsVerbatimArguments: true`.
 *
 * - Rejects NUL / CR / LF (cannot be safely passed to cmd.exe).
 * - Keeps simple safe tokens unquoted.
 * - Quotes tokens containing spaces or cmd metacharacters (`&|<>()^;,=`),
 *   escaping embedded quotes cleanly while keeping quote parity balanced.
 * - Emits `%` outside quotes as `^%` so cmd.exe never expands `%ENV%`.
 */
export function quoteCmdExeArg(rawArg) {
  const str=String(rawArg ?? '')
  if(/[\0\r\n]/.test(str)) {
    const err=new TypeError('Windows batch argument must not contain NUL or newline characters')
    err.code='ERR_INVALID_ARG_VALUE'
    throw err
  }
  if(str==='') return '""'
  if(SAFE_UNQUOTED_ARG_RE.test(str)) return str
  const quoteSegment=seg=>{
    if(seg==='') return ''
    const escaped=seg
      .replace(/(\\*)"/g,'$1$1""')
      .replace(/(\\*)$/,'$1$1')
    return `"${escaped}"`
  }
  if(!str.includes('%')) return quoteSegment(str)
  const parts=str.split('%')
  const out=[]
  for(let i=0;i<parts.length;i++) {
    if(parts[i]) out.push(quoteSegment(parts[i]))
    if(i<parts.length-1) out.push('^%')
  }
  return out.join('') || '""'
}

/**
 * Builds the effective command/args/options tuple for spawning a subprocess.
 * On win32 + Node 22+, `.cmd`/`.bat` files cannot be invoked directly without
 * a shell (CVE-2024-27980 -> EINVAL), so they are wrapped via
 * `cmd.exe /d /s /c "<escaped command line>"` with `windowsVerbatimArguments: true`.
 * Regular executables (`.exe`, POSIX binaries, etc.) are invoked directly.
 */
export function buildSpawnSpec(cmd,args=[],{platform=process.platform,env=process.env}={}) {
  const argList=Array.isArray(args) ? args.map(a=>String(a ?? '')) : []
  if(needsCmdWrapper(cmd,platform)) {
    const comspec=env?.ComSpec || env?.COMSPEC || process.env.ComSpec || 'cmd.exe'
    const cmdLine=[quoteCmdExeArg(String(cmd).trim()),...argList.map(quoteCmdExeArg)].join(' ')
    return {
      command:comspec,
      args:['/d','/s','/c',`"${cmdLine}"`],
      options:{windowsVerbatimArguments:true,windowsHide:true},
      wrapped:true
    }
  }
  return {
    command:cmd,
    args:argList,
    options:{windowsHide:true},
    wrapped:false
  }
}

export function spawnWinSafe(cmd,args=[],opts={}) {
  const {platform=process.platform,spawnFn=spawn,...spawnOpts}=opts
  const spec=buildSpawnSpec(cmd,args,{platform,env:spawnOpts.env})
  return spawnFn(spec.command,spec.args,{...spawnOpts,...spec.options})
}

export function execFileWinSafe(cmd,args=[],opts={}) {
  const {
    platform=process.platform,
    input,
    execFileFn=execFile,
    ...execOpts
  }=opts
  const spec=buildSpawnSpec(cmd,args,{platform,env:execOpts.env})
  return new Promise((resolve,reject)=>{
    const child=execFileFn(spec.command,spec.args,{encoding:'utf8',...execOpts,...spec.options},(err,stdout,stderr)=>{
      if(err) {
        if(stdout!==undefined && err.stdout===undefined) err.stdout=stdout
        if(stderr!==undefined && err.stderr===undefined) err.stderr=stderr
        return reject(err)
      }
      resolve({stdout:stdout ?? '',stderr:stderr ?? ''})
    })
    if(input!==undefined && input!==null && child?.stdin) {
      child.stdin.on('error',()=>{})
      child.stdin.end(input)
    }
  })
}

/**
 * Terminates a spawned child process AND its entire descendant tree.
 * On Windows, `child.kill()` only terminates the top-level process (e.g. `cmd.exe`),
 * leaving grandchild processes (`agy` / `node.exe` / `gradlew`) alive; `taskkill /PID <pid> /T /F`
 * reliably reaps the whole process tree.
 */
export function killProcessTree(child,{platform=process.platform,execFileFn=execFile}={}) {
  if(!child) return
  if(platform==='win32') {
    const pid=child.pid
    if(Number.isInteger(pid) && pid>0) {
      const taskkillBin=process.platform==='win32' && execFileFn===execFile && process.env.SystemRoot
        ? path.win32.join(process.env.SystemRoot,'System32','taskkill.exe')
        : 'taskkill.exe'
      try {
        execFileFn(taskkillBin,['/PID',String(pid),'/T','/F'],{windowsHide:true},()=>{})
      } catch {}
    }
    try {child.kill()} catch {}
    return
  }
  if(child instanceof ChildProcess && Number.isInteger(child.pid) && child.pid>0) {
    try {process.kill(-child.pid,'SIGTERM')} catch {}
  }
  try {child.kill('SIGTERM')} catch {}
  setTimeout(()=>{
    if(child instanceof ChildProcess && Number.isInteger(child.pid) && child.pid>0) {
      try {process.kill(-child.pid,'SIGKILL')} catch {}
    }
    try {child.kill('SIGKILL')} catch {}
  },2500).unref?.()
}
