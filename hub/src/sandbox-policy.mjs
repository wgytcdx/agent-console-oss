import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const DEFAULT_HUB_ROOT=path.resolve(fileURLToPath(new URL('../',import.meta.url)))

function discoverNvmNodePrefixes() {
  const nvmDir=path.join(os.homedir(),'.nvm','versions','node')
  try {
    if(!fs.existsSync(nvmDir)) return []
    return fs.readdirSync(nvmDir)
      .filter(name=>/^v2[2-9]\./.test(name))
      .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
      .map(name=>path.join(nvmDir,name))
  } catch {
    return []
  }
}

export function discoverLocalJdkHomes() {
  const found=[]
  if(process.env.JAVA_HOME) {
    const envHome=realIfExists(process.env.JAVA_HOME)
    if(envHome && fs.existsSync(path.join(envHome,'bin','java'))) found.push(envHome)
  }
  const toolsDir=path.join(os.homedir(),'tools')
  try {
    if(fs.existsSync(toolsDir)) {
      const jdks=fs.readdirSync(toolsDir)
        .filter(n=>/^jdk-/i.test(n))
        .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
      for(const j of jdks.slice(0,3)) {
        for(const cand of [path.join(toolsDir,j,'Contents','Home'),path.join(toolsDir,j)]) {
          const resolved=realIfExists(cand)
          if(resolved && fs.existsSync(path.join(resolved,'bin','java'))) {
            found.push(resolved)
            break
          }
        }
      }
    }
  } catch {}
  return [...new Set(found)]
}

export function discoverLocalAndroidSdks(repoPath=null) {
  const candidates=[
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(),'Library','Android','sdk'),
    repoPath ? path.join(repoPath,'android','.toolchain','sdk') : null
  ]
  return [...new Set(candidates.map(realIfExists).filter(Boolean))]
}

const BROWSER_APP_CANDIDATES=[
  '/Applications/Google Chrome.app',
  '/Applications/Chromium.app',
  '/Applications/Microsoft Edge.app'
]

const SENSITIVE_BASENAME_RE=/^(?:\.env(?:\..+)?|dot-auth\.json|logins\.json|secrets?\..*|credentials?\..*|.*\.(?:pem|key|p12|pfx))$/i

function realIfExists(p) {
  if(!p || typeof p!=='string') return null
  try {
    if(!fs.existsSync(p)) return null
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

export function resolveNodeToolchainPaths(repoPath=null) {
  const execPrefix=path.resolve(process.execPath,'../..')
  const nvmPrefixes=discoverNvmNodePrefixes()
  const jdkHomes=discoverLocalJdkHomes()
  const androidSdks=discoverLocalAndroidSdks(repoPath)
  const candidates=[
    execPrefix,
    ...nvmPrefixes.slice(0,2),
    ...jdkHomes,
    ...androidSdks,
    '/opt/homebrew',
    '/usr/local/bin',
    '/usr/local/lib/node_modules',
    '/usr/local/Cellar',
    '/usr/local/opt',
    '/Library/Developer'
  ]
  return [...new Set(candidates.map(realIfExists).filter(Boolean))]
}

export function resolveNodeBinDirs() {
  const execBin=path.dirname(process.execPath)
  const nvmBins=discoverNvmNodePrefixes().slice(0,2).map(p=>path.join(p,'bin')).filter(p=>fs.existsSync(p))
  const jdkBins=discoverLocalJdkHomes().slice(0,1).map(p=>path.join(p,'bin')).filter(p=>fs.existsSync(p))
  const cltBin='/Library/Developer/CommandLineTools/usr/bin'
  return [...new Set([
    fs.existsSync(cltBin) ? cltBin : null,
    fs.existsSync(execBin) ? execBin : null,
    ...nvmBins,
    ...jdkBins,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ].filter(Boolean))]
}

export function resolveRepoNodeModulesPaths(repoPath) {
  const repoReal=realIfExists(repoPath)
  if(!repoReal) return []
  const found=[]
  const topNm=realIfExists(path.join(repoReal,'node_modules'))
  if(topNm) found.push(topNm)
  try {
    for(const ent of fs.readdirSync(repoReal,{withFileTypes:true})) {
      if(!ent.isDirectory() || ent.name.startsWith('.') || ent.name==='node_modules') continue
      const subNm=realIfExists(path.join(repoReal,ent.name,'node_modules'))
      if(subNm) {
        found.push(subNm)
        if(found.length>=8) break
      }
    }
  } catch {}
  return [...new Set(found)]
}

function isGitIgnored(cwd,relPath) {
  for(const candidate of [relPath.endsWith('/') ? relPath : relPath+'/',relPath]) {
    try {
      execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,'check-ignore','-q','--',candidate],{stdio:'ignore',timeout:3000})
      return true
    } catch {}
  }
  return false
}

function ensureGitInfoExclude(cwd,relPath) {
  try {
    const excludeFile=execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,'rev-parse','--git-path','info/exclude'],{encoding:'utf8',timeout:3000}).trim()
    const resolved=path.isAbsolute(excludeFile) ? excludeFile : path.resolve(cwd,excludeFile)
    const pattern='/'+relPath.replace(/\\/g,'/').replace(/^\/+|\/+$/g,'')
    fs.mkdirSync(path.dirname(resolved),{recursive:true})
    const existing=fs.existsSync(resolved) ? fs.readFileSync(resolved,'utf8') : ''
    const lines=existing.split(/\r?\n/).map(l=>l.trim())
    if(!lines.includes(pattern)) {
      const prefix=existing && !existing.endsWith('\n') ? '\n' : ''
      fs.appendFileSync(resolved,`${prefix}${pattern}\n`,'utf8')
    }
  } catch {}
}

/**
 * Safely exposes source repository's `node_modules` into an isolated worktree via read-only symlink
 * ONLY when `.gitignore` ignores that `node_modules` path (and records an entry in git `info/exclude`
 * without trailing slash so Git also ignores the symlink itself and `git status` stays 100% clean).
 */
export function linkWorktreeNodeModulesReadOnly(cwd,repoPath) {
  const cwdReal=realIfExists(cwd)
  const repoReal=realIfExists(repoPath)
  if(!cwdReal || !repoReal || cwdReal===repoReal) return []
  const linked=[]
  const tryLink=(relNm)=>{
    const src=realIfExists(path.join(repoReal,relNm))
    if(!src) return
    const dst=path.join(cwdReal,relNm)
    if(fs.lstatSync(dst,{throwIfNoEntry:false})) return
    if(!fs.existsSync(path.dirname(dst))) return
    if(!isGitIgnored(cwdReal,relNm)) return
    try {
      ensureGitInfoExclude(cwdReal,relNm)
      fs.symlinkSync(src,dst,'dir')
      linked.push({link:relNm,target:src})
    } catch {}
  }
  tryLink('node_modules')
  try {
    for(const ent of fs.readdirSync(repoReal,{withFileTypes:true})) {
      if(!ent.isDirectory() || ent.name.startsWith('.') || ent.name==='node_modules') continue
      if(fs.existsSync(path.join(repoReal,ent.name,'node_modules'))) {
        tryLink(path.join(ent.name,'node_modules'))
        if(linked.length>=8) break
      }
    }
  } catch {}
  return linked
}

export function isSensitiveReadOnlyPath(rawPath,{hubRoot=DEFAULT_HUB_ROOT}={}) {
  if(!rawPath || typeof rawPath!=='string') return true
  const norm=path.resolve(rawPath)
  const realNorm=realIfExists(norm) || norm
  const home=os.homedir()
  const realHome=realIfExists(home) || home
  const hubAbs=path.resolve(hubRoot || DEFAULT_HUB_ROOT)
  const hubReal=realIfExists(hubAbs) || hubAbs

  for(const candidate of [norm,realNorm]) {
    if(
      candidate==='/' ||
      candidate===home ||
      candidate===realHome ||
      candidate==='/Users' ||
      candidate==='/home' ||
      candidate==='/private' ||
      candidate==='/etc' ||
      candidate==='/private/etc'
    ) {
      return true
    }
  }

  const rawDenied=[
    path.join(home,'.ssh'),
    path.join(home,'.gnupg'),
    path.join(home,'.aws'),
    path.join(home,'.kube'),
    path.join(home,'.docker'),
    path.join(home,'.codex'),
    path.join(home,'.config'),
    path.join(home,'.gemini'),
    path.join(home,'.claude'),
    path.join(home,'.dsh-bridge-client'),
    path.join(home,'cloudbase-dsh'),
    path.join(home,'.jarvis'),
    path.join(home,'.netrc'),
    path.join(home,'.git-credentials'),
    path.join(home,'.npmrc'),
    path.join(home,'.zsh_history'),
    path.join(home,'.bash_history'),
    path.join(home,'Library','Keychains'),
    path.join(home,'Library','Cookies'),
    path.join(home,'Library','Application Support'),
    path.join(home,'Library','LaunchAgents'),
    path.join(home,'Library','LaunchDaemons'),
    path.join(hubAbs,'config.json'),
    path.join(hubAbs,'data'),
    path.join(hubReal,'config.json'),
    path.join(hubReal,'data'),
    '/private/etc/master.passwd',
    '/etc/shadow'
  ]
  const deniedPrefixes=[...new Set(rawDenied.flatMap(p=>[path.resolve(p),realIfExists(p)].filter(Boolean)))]

  for(const candidate of [norm,realNorm]) {
    for(const prefix of deniedPrefixes) {
      // Block both descendants of sensitive paths AND ancestors that enclose a sensitive path (e.g. ~/Library, <repoRoot>, <hubRoot>)
      if(candidate===prefix || candidate.startsWith(prefix+path.sep) || prefix.startsWith(candidate+path.sep)) {
        return true
      }
    }
    const base=path.basename(candidate)
    if(SENSITIVE_BASENAME_RE.test(base)) return true
    if(/(?:^|\/)hub\/(?:config\.json|data(?:\/|$))$/i.test(candidate)) return true
  }
  return false
}

export function buildSeatbeltSensitiveDenyRules({hubRoot=DEFAULT_HUB_ROOT,preservePaths=[],allowedRoots=null}={}) {
  const home=os.homedir()
  const hubAbs=path.resolve(hubRoot || DEFAULT_HUB_ROOT)
  const hubReal=realIfExists(hubAbs) || hubAbs
  const preserved=new Set(preservePaths.flatMap(p=>[p ? path.resolve(p) : null,realIfExists(p)].filter(Boolean)))
  const isPreserved=target=>{
    for(const keep of preserved) {
      if(keep===target || keep.startsWith(target+path.sep)) return true
    }
    return false
  }
  const enclosingRoots=Array.isArray(allowedRoots)
    ? [...new Set(allowedRoots.flatMap(p=>[p ? path.resolve(p) : null,realIfExists(p)]).filter(Boolean))]
    : null
  const needsCarveOut=target=>!enclosingRoots || enclosingRoots.some(root=>target===root || target.startsWith(root+path.sep))

  const denySubpaths=[...new Set([
    path.join(home,'.ssh'),
    path.join(home,'.gnupg'),
    path.join(home,'.aws'),
    path.join(home,'.kube'),
    path.join(home,'.docker'),
    path.join(home,'.codex'),
    path.join(home,'.dsh-bridge-client'),
    path.join(home,'cloudbase-dsh'),
    path.join(home,'.config'),
    path.join(home,'.gemini'),
    path.join(home,'.claude'),
    path.join(home,'.jarvis'),
    path.join(home,'Library','Keychains'),
    path.join(home,'Library','Cookies'),
    path.join(home,'Library','Application Support'),
    path.join(hubAbs,'data','run'),
    path.join(hubReal,'data','run'),
    path.join(hubAbs,'data','jarvis-workspaces'),
    path.join(hubReal,'data','jarvis-workspaces'),
    path.join(hubAbs,'data','media-archive'),
    path.join(hubReal,'data','media-archive'),
    process.env.PTY_DAEMON_SOCKET ? path.dirname(path.resolve(process.env.PTY_DAEMON_SOCKET)) : null
  ].flatMap(p=>p ? [path.resolve(p),realIfExists(p)] : []).filter(Boolean))].filter(p=>!isPreserved(p) && needsCarveOut(p))

  const denyLiterals=[...new Set([
    path.join(home,'.netrc'),
    path.join(home,'.git-credentials'),
    path.join(hubAbs,'config.json'),
    path.join(hubReal,'config.json'),
    ...['dot-auth.json','dashboard-auth.json','jarvis-signing-secret','quota-policy.json',
      'ledger.sqlite','ledger.sqlite-wal','ledger.sqlite-shm','console.db','console.db-wal','console.db-shm']
      .flatMap(name=>[path.join(hubAbs,'data',name),path.join(hubReal,'data',name)])
  ].flatMap(p=>[path.resolve(p),realIfExists(p)].filter(Boolean)))].filter(p=>!isPreserved(p) && needsCarveOut(p))

  const rules=[]
  if(denySubpaths.length) {
    rules.push(`(deny file-read* file-write* ${denySubpaths.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ')})`)
  }
  if(denyLiterals.length) {
    rules.push(`(deny file-read* file-write* ${denyLiterals.map(p=>`(literal ${JSON.stringify(p)})`).join(' ')})`)
  }
  return rules
}

function parseDeclaredReadOnlyPathsFromText(text) {
  const out=[]
  if(typeof text!=='string' || !text.trim()) return out
  const lineRe=/^(?:[-*]\s*)?(?:readonly_paths|read_only_paths|只读参考路径|参考路径)\s*[:：]\s*(.+)$/gim
  let m
  while((m=lineRe.exec(text))!==null) {
    const raw=m[1].trim()
    for(const token of raw.split(/[,，;\s]+/)) {
      const cleaned=token.replace(/^["'`(<[]+|["'`>)\]]+$/g,'').trim()
      if(cleaned.startsWith('/')) out.push(cleaned)
    }
  }
  return out
}

export function resolveSandboxPolicy(task,{cwd=null,workspace=null,repoPath=null,allowNetwork=false}={}) {
  const sp=task?.spec && typeof task.spec==='object' ? task.spec : {}
  const sb=sp.sandbox && typeof sp.sandbox==='object' ? sp.sandbox : {}

  const allowHeadlessBrowser=Boolean(
    sb.allow_headless_browser===true ||
    sb.allow_visual_check===true ||
    sp.allow_headless_browser===true ||
    sp.allow_visual_check===true
  )
  const allowLocalServer=Boolean(
    allowHeadlessBrowser ||
    sb.allow_local_server===true ||
    sp.allow_local_server===true
  )

  const rawDeclared=[]
  for(const arr of [sb.read_only_paths,sb.readonly_paths,sp.read_only_paths,sp.readonly_paths,sp.reference_paths]) {
    if(Array.isArray(arr)) {
      for(const p of arr) if(typeof p==='string' && p.trim()) rawDeclared.push(p.trim())
    }
  }
  for(const p of parseDeclaredReadOnlyPathsFromText(task?.description || '')) {
    rawDeclared.push(p)
  }

  const readOnlyPaths=[]
  const rejectedReadOnlyPaths=[]
  const seenDeclared=new Set()
  for(const raw of rawDeclared) {
    if(seenDeclared.has(raw)) continue
    seenDeclared.add(raw)
    if(!path.isAbsolute(raw)) {
      rejectedReadOnlyPaths.push({path:raw,reason:'must_be_absolute'})
      continue
    }
    const resolved=realIfExists(raw)
    if(!resolved) {
      rejectedReadOnlyPaths.push({path:raw,reason:'not_found'})
      continue
    }
    if(isSensitiveReadOnlyPath(raw) || isSensitiveReadOnlyPath(resolved)) {
      rejectedReadOnlyPaths.push({path:raw,reason:'sensitive_path_denied'})
      continue
    }
    if(!readOnlyPaths.includes(resolved)) readOnlyPaths.push(resolved)
    if(readOnlyPaths.length>=24) break
  }

  const nodeToolchainPaths=resolveNodeToolchainPaths(repoPath || task?.repository)
  const repoNodeModulesPaths=resolveRepoNodeModulesPaths(repoPath || task?.repository)
  const browserAppPaths=allowHeadlessBrowser
    ? [...new Set([
        ...BROWSER_APP_CANDIDATES,
        '/Library/Frameworks',
        '/Library/Fonts',
        '/Library/Preferences',
        '/System/Library/Fonts'
      ].map(realIfExists).filter(Boolean))]
    : []

  const hasDeclaredGrants=Boolean(allowLocalServer || allowHeadlessBrowser || readOnlyPaths.length>0 || allowNetwork)

  return {
    mode:hasDeclaredGrants ? 'declared_grants' : 'strict_default',
    allowNetwork:Boolean(allowNetwork),
    allowLocalServer,
    allowHeadlessBrowser,
    nodeToolchainPaths,
    repoNodeModulesPaths,
    browserAppPaths,
    readOnlyPaths,
    rejectedReadOnlyPaths,
    cwd:cwd ? realIfExists(cwd) || cwd : null,
    workspace:workspace ? realIfExists(workspace) || workspace : null
  }
}

export function buildSeatbeltSandboxExtensions(policy,{hubRoot=DEFAULT_HUB_ROOT,hubPort=42861,preservePaths=[]}={}) {
  const extraReadPaths=[
    ...(policy.nodeToolchainPaths || []),
    ...(policy.repoNodeModulesPaths || []),
    ...(policy.browserAppPaths || []),
    ...(policy.readOnlyPaths || [])
  ]
  const hubAbs=path.resolve(hubRoot || DEFAULT_HUB_ROOT)
  const hubReal=realIfExists(hubAbs) || hubAbs
  const runDirs=[...new Set([
    path.join(hubAbs,'data','run'),
    path.join(hubReal,'data','run'),
    process.env.PTY_DAEMON_SOCKET ? path.dirname(path.resolve(process.env.PTY_DAEMON_SOCKET)) : null,
    process.env.PTY_DAEMON_SOCKET ? realIfExists(path.dirname(path.resolve(process.env.PTY_DAEMON_SOCKET))) : null
  ].filter(Boolean))]

  const extraRules=[]
  if(policy.allowLocalServer && !policy.allowNetwork) {
    const protectedPorts=[...new Set([Number(hubPort) || 42861,42861,3425,51585,8788].filter(n=>Number.isInteger(n) && n>0))]
    extraRules.push(
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      '(allow network-outbound (remote ip "localhost:*"))',
      `(deny network-outbound ${protectedPorts.map(pt=>`(remote ip "localhost:${pt}")`).join(' ')})`
    )
  } else if(policy.allowLocalServer && policy.allowNetwork) {
    const protectedPorts=[...new Set([Number(hubPort) || 42861,42861,3425,51585,8788].filter(n=>Number.isInteger(n) && n>0))]
    extraRules.push(
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      `(deny network-outbound ${protectedPorts.map(pt=>`(remote ip "localhost:${pt}")`).join(' ')})`
    )
  }
  if(policy.allowHeadlessBrowser) {
    extraRules.push(
      '(allow system-socket)',
      '(allow mach-lookup)',
      '(allow mach-register)',
      '(allow ipc-posix-shm*)',
      '(allow sysctl*)',
      '(allow process-info*)',
      '(allow iokit-open)',
      '(allow user-preference-read)',
      '(allow file-read-xattr)',
      '(allow file-write* (regex #"^/private/tmp/(\\.org\\.chromium\\.Chromium\\.|com\\.google\\.Chrome\\.|scoped_dir)"))',
      '(allow file-read* (regex #"^/private/tmp/(\\.org\\.chromium\\.Chromium\\.|com\\.google\\.Chrome\\.|scoped_dir)"))',
      '(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/T/(\\.org\\.chromium\\.Chromium\\.|com\\.google\\.Chrome\\.|scoped_dir)"))',
      '(allow file-read* (regex #"^/private/var/folders/[^/]+/[^/]+/T/(\\.org\\.chromium\\.Chromium\\.|com\\.google\\.Chrome\\.|scoped_dir)"))',
      '(allow network-bind (local unix-socket))',
      '(allow network-outbound (remote unix-socket))',
      ...runDirs.map(d=>`(deny network-outbound (remote unix-socket (subpath ${JSON.stringify(d)})))`)
    )
  }
  const allowedRoots=[policy.cwd,policy.workspace,...extraReadPaths].filter(Boolean)
  extraRules.push(...buildSeatbeltSensitiveDenyRules({hubRoot:hubAbs,preservePaths,allowedRoots}))
  return {
    extraReadPaths:[...new Set(extraReadPaths.filter(Boolean))],
    extraRules
  }
}

export function writeSandboxAudit(workspace,policy,{writeRoots=[],linkedNodeModules=[],adapter='seatbelt'}={}) {
  const record={
    adapter,
    mode:policy.mode,
    outbound_network_allowed:policy.allowNetwork,
    local_server_allowed:policy.allowLocalServer,
    headless_browser_allowed:policy.allowHeadlessBrowser,
    node_toolchain_ro:policy.nodeToolchainPaths,
    repo_node_modules_ro:policy.repoNodeModulesPaths,
    linked_node_modules:linkedNodeModules,
    browser_app_ro:policy.browserAppPaths,
    declared_readonly_paths:policy.readOnlyPaths,
    rejected_readonly_paths:policy.rejectedReadOnlyPaths,
    write_roots:writeRoots,
    generated_at:new Date().toISOString()
  }
  if(workspace && fs.existsSync(workspace)) {
    try {
      fs.writeFileSync(
        path.join(workspace,'.sandbox-audit.json'),
        JSON.stringify(record,null,2)+'\n',
        {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW}
      )
    } catch {}
  }
  return record
}
