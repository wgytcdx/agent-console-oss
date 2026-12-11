import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {promisify} from 'node:util'
import {cli as defaultCodexCli,fail,findExecutableInPath,now,root as defaultHubRoot} from './config.mjs'
import {Collaboration} from './collaboration.mjs'
import {
  buildSeatbeltSandboxExtensions,
  isSensitiveReadOnlyPath,
  linkWorktreeNodeModulesReadOnly,
  resolveNodeBinDirs,
  resolveSandboxPolicy,
  writeSandboxAudit
} from './sandbox-policy.mjs'
import {
  detectProjectReleaseKind,
  evacuateWorktreeDeliverables,
  registerPackagedDeliverables,
  runProjectBuildAndPackage,
  runWorktreeTestGateAsync
} from './self-iterate.mjs'
import {consolidateWorktree,prepareTaskWorktree,repository,reviewWorktree} from './worktree.mjs'
import {globalRepoLocks,withRepoLock} from './repo-lock.mjs'

export {withRepoLock}

const execFileAsync=promisify(execFile)

export const HUB_CONTRACT_VERSION='2.0'
export const DEFAULT_SCROLLBACK_BYTES=4*1024*1024
export const DEFAULT_COLS=120
export const DEFAULT_ROWS=36
const MAC_SANDBOX_EXEC='/usr/bin/sandbox-exec'

const VALID_SANDBOX_MODES=new Set(['off','seatbelt','codex_native'])
const VALID_PUSH_MODES=new Set(['push_only','push_and_package'])
const CODEX_LIKE_CLIS=new Set(['codex','dot'])
const VALID_PTY_CLIS=new Set(['codex','dot','claude','gemini','agy','dsh','shell','custom'])
const VALID_SEMANTIC_STATES=new Set(['running','waiting_input','idle','error','pending_review','exited'])

const CLI_ASSIGNEE_MAP={
  codex:'codex',
  dot:'dot',
  claude:'claude',
  gemini:'gemini',
  agy:'gemini',
  dsh:'dsh',
  whale:'whale',
  shell:'whale'
}

const DEFAULT_SELF_ITERATE={
  runWorktreeTestGateAsync,
  runProjectBuildAndPackage,
  detectProjectReleaseKind,
  registerPackagedDeliverables
}

function realIfExists(p) {
  if(!p || typeof p!=='string') return null
  try {
    if(!fs.existsSync(p)) return null
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

function clampInt(val,min,max,fallback) {
  const n=Number(val)
  if(!Number.isFinite(n)) return fallback
  return Math.max(min,Math.min(max,Math.trunc(n)))
}

async function gitAsync(cwd,...args) {
  const {stdout}=await execFileAsync(
    '/usr/bin/git',
    ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,...args],
    {encoding:'utf8',timeout:45000,maxBuffer:8*1024*1024}
  )
  return stdout
}

const SESSION_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DANGEROUS_CALLER_ENV_RE=/^(?:DYLD_|LD_|NODE_OPTIONS$|BASH_ENV$|ENV$|SHELLOPTS$|PS4$|GIT_SSH_COMMAND$|GIT_ASKPASS$|SSH_ASKPASS$|GIT_EXTERNAL_DIFF$|PROMPT_COMMAND$)/i

function sanitizeCallerEnv(rawEnv) {
  if(!rawEnv || typeof rawEnv!=='object' || Array.isArray(rawEnv)) return {}
  const out={}
  for(const [k,v] of Object.entries(rawEnv)) {
    const key=String(k || '').trim()
    if(!key || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) continue
    if(DANGEROUS_CALLER_ENV_RE.test(key)) continue
    if(v===undefined || v===null) continue
    out[key]=String(v)
  }
  return out
}

export function ensurePtySessionsSchema(db) {
  if(!db || typeof db.exec!=='function') {
    fail('需要有效的 SQLite 数据库连接',500,'invalid_db')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS pty_sessions (
      id TEXT PRIMARY KEY,
      task_id TEXT,
      title TEXT NOT NULL,
      repo_path TEXT,
      worktree_path TEXT,
      branch TEXT,
      cli TEXT NOT NULL,
      command_json TEXT,
      sandbox_mode TEXT NOT NULL DEFAULT 'off',
      allow_network INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'running',
      semantic_state TEXT NOT NULL DEFAULT 'running',
      pid INTEGER,
      cols INTEGER NOT NULL DEFAULT 120,
      rows INTEGER NOT NULL DEFAULT 36,
      cursor INTEGER NOT NULL DEFAULT 0,
      scrollback_bytes INTEGER NOT NULL DEFAULT 4194304,
      exit_code INTEGER,
      landed_commit TEXT,
      pushed_at TEXT,
      key_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pty_sessions_state_idx ON pty_sessions(state, updated_at DESC);
  `)
  const cols=db.prepare('PRAGMA table_info(pty_sessions)').all().map(c=>c.name)
  if(!cols.includes('scrollback_bytes')) {
    db.exec(`ALTER TABLE pty_sessions ADD COLUMN scrollback_bytes INTEGER NOT NULL DEFAULT ${DEFAULT_SCROLLBACK_BYTES}`)
  }
  if(!cols.includes('key_id')) {
    db.exec('ALTER TABLE pty_sessions ADD COLUMN key_id TEXT')
  }
  if(!cols.includes('command_json')) {
    db.exec('ALTER TABLE pty_sessions ADD COLUMN command_json TEXT')
  }
  return db
}

function normalizeCliKind(raw) {
  const val=String(raw || 'shell').trim().toLowerCase()
  if(!val || val==='sh' || val==='zsh' || val==='bash') return 'shell'
  if(val==='whale') return 'dsh'
  return VALID_PTY_CLIS.has(val) ? val : 'custom'
}

function normalizeSemanticState(raw,fallback='running') {
  if(!raw) return fallback
  const val=String(raw).trim().toLowerCase()
  if(val==='idle_waiting' || val==='waiting') return 'waiting_input'
  return VALID_SEMANTIC_STATES.has(val) ? val : fallback
}

function normalizePackageResult(raw) {
  if(!raw || typeof raw!=='object') return null
  const artifacts=Array.isArray(raw.artifacts)
    ? raw.artifacts.map(String).filter(Boolean)
    : (Array.isArray(raw.packaged) ? raw.packaged.map(String).filter(Boolean) : [])
  const out={
    kind:String(raw.kind || 'plain'),
    ok:raw.ok!==false,
    installed_app:raw.installed_app ?? raw.installedApp ?? null,
    artifacts,
    summary:String(raw.summary || '')
  }
  if(raw.binary_sha256!==undefined) {
    out.binary_sha256=raw.binary_sha256==null ? null : String(raw.binary_sha256)
  }
  return out
}

function hydrateSessionRow(row) {
  if(!row) return null
  const sandboxMode=row.sandbox_mode==='cli-native' ? 'codex_native' : (row.sandbox_mode || 'off')
  return {
    id:row.id,
    task_id:row.task_id ?? null,
    title:row.title,
    repo_path:row.repo_path ?? null,
    worktree_path:row.worktree_path ?? null,
    branch:row.branch ?? null,
    cli:normalizeCliKind(row.cli),
    sandbox_mode:VALID_SANDBOX_MODES.has(sandboxMode) ? sandboxMode : 'off',
    allow_network:Boolean(row.allow_network),
    state:row.state || 'running',
    semantic_state:normalizeSemanticState(row.semantic_state,'running'),
    pid:row.pid==null ? null : Number(row.pid),
    cols:clampInt(row.cols,20,500,DEFAULT_COLS),
    rows:clampInt(row.rows,5,200,DEFAULT_ROWS),
    cursor:Number.isFinite(Number(row.cursor)) ? Number(row.cursor) : 0,
    scrollback_bytes:clampInt(row.scrollback_bytes,64*1024,64*1024*1024,DEFAULT_SCROLLBACK_BYTES),
    exit_code:row.exit_code==null ? null : Number(row.exit_code),
    landed_commit:row.landed_commit ?? null,
    pushed_at:row.pushed_at ?? null,
    created_at:row.created_at,
    updated_at:row.updated_at
  }
}

function normalizeSandboxMode(raw) {
  if(raw===false || raw===null || raw===undefined || raw==='') return 'off'
  if(raw===true) return 'seatbelt'
  const val=String(raw).trim().toLowerCase()
  if(val==='cli-native' || val==='cli_native' || val==='codex-native') return 'codex_native'
  if(!VALID_SANDBOX_MODES.has(val)) {
    fail(`不支持的沙箱模式：${raw}（仅支持 off / seatbelt / codex_native）`,400,'invalid_sandbox_mode')
  }
  return val
}

function resolveDefaultCliCommand(cliName) {
  const name=String(cliName || 'shell').trim().toLowerCase()
  if(name==='shell' || name==='sh' || name==='zsh' || name==='bash') {
    if(name==='sh' && fs.existsSync('/bin/sh')) return '/bin/sh'
    if(name==='bash' && fs.existsSync('/bin/bash')) return '/bin/bash'
    if(name==='zsh' && fs.existsSync('/bin/zsh')) return '/bin/zsh'
    const envShell=process.env.SHELL
    if(envShell && fs.existsSync(envShell)) return envShell
    return fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
  }
  if(name==='codex' || name==='dot') {
    const candidates=[
      process.env.DOT_CODEX_BIN,
      defaultCodexCli,
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      findExecutableInPath(['codex']),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex'
    ].filter(Boolean)
    for(const cand of candidates) {
      if(fs.existsSync(cand)) return cand
    }
    return 'codex'
  }
  if(name==='claude') {
    return findExecutableInPath(['claude']) || 'claude'
  }
  if(name==='gemini' || name==='agy') {
    const candidates=[
      findExecutableInPath(['agy','gemini']),
      '/Applications/Gemini.app/Contents/Helpers/agy',
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy'
    ].filter(Boolean)
    for(const cand of candidates) {
      if(fs.existsSync(cand)) return cand
    }
    return name==='gemini' ? 'gemini' : 'agy'
  }
  if(name==='dsh' || name==='whale') {
    return findExecutableInPath(['dsh']) || 'dsh'
  }
  return findExecutableInPath([name]) || name
}

function stripCodexSandboxFlags(args=[]) {
  const out=[]
  for(let i=0;i<args.length;i++) {
    const token=String(args[i])
    if(token==='-s' || token==='--sandbox') {
      i++ // skip value argument
      continue
    }
    if(token.startsWith('--sandbox=') || token.startsWith('-s=')) {
      continue
    }
    if(token==='--dangerously-bypass-approvals-and-sandbox') {
      continue
    }
    out.push(token)
  }
  return out
}

function hasCodexSandboxFlag(args=[]) {
  return args.some(a=>{
    const s=String(a)
    return s==='-s' || s==='--sandbox' || s.startsWith('--sandbox=')
  })
}

function resolveWorktreeGitPaths(cwd,repoPath=null) {
  const readPaths=[]
  const writePaths=[]
  const cwdReal=realIfExists(cwd)
  if(cwdReal) {
    try {
      const dotGit=path.join(cwdReal,'.git')
      if(fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
        const raw=fs.readFileSync(dotGit,'utf8').trim()
        const m=raw.match(/^gitdir:\s*(.+)$/i)
        if(m) {
          const wtGit=realIfExists(path.resolve(cwdReal,m[1].trim()))
          if(wtGit) {
            readPaths.push(wtGit)
            writePaths.push(wtGit)
            const maybeCommon=path.resolve(wtGit,'../..')
            if(path.basename(path.dirname(wtGit))==='worktrees') {
              const commonReal=realIfExists(maybeCommon)
              if(commonReal) readPaths.push(commonReal)
            }
          }
        }
      } else if(fs.existsSync(dotGit) && fs.lstatSync(dotGit).isDirectory()) {
        readPaths.push(dotGit)
        writePaths.push(dotGit)
      }
    } catch {}
  }
  const repoReal=realIfExists(repoPath)
  if(repoReal) {
    const repoGit=realIfExists(path.join(repoReal,'.git'))
    if(repoGit) readPaths.push(repoGit)
    const repoNm=realIfExists(path.join(repoReal,'node_modules'))
    if(repoNm) readPaths.push(repoNm)
  }
  return {
    readPaths:[...new Set(readPaths)],
    writePaths:[...new Set(writePaths)]
  }
}

function resolveBinaryReadRoots(targetCommand) {
  const roots=[]
  if(!targetCommand || typeof targetCommand!=='string') return roots
  const resolved=path.isAbsolute(targetCommand)
    ? realIfExists(targetCommand)
    : realIfExists(findExecutableInPath([targetCommand]))
  if(!resolved) return roots
  const dir=path.dirname(resolved)
  if(!isSensitiveReadOnlyPath(dir)) roots.push(dir)
  // If binary lives inside a macOS .app bundle, allow read access to the app bundle for frameworks/helpers.
  const appIdx=resolved.indexOf('.app/')
  if(appIdx>0) {
    const bundleRoot=realIfExists(resolved.slice(0,appIdx+4))
    if(bundleRoot && !isSensitiveReadOnlyPath(bundleRoot)) roots.push(bundleRoot)
  }
  return [...new Set(roots)]
}

function buildInteractiveSeatbeltProfile({
  targetCommand,
  workspace=null,
  worktreePath=null,
  repoPath=null,
  allowNetwork=false,
  readOnlyPaths=[],
  sandboxTmpDir=null,
  allowLocalServer=false,
  allowHeadlessBrowser=false
}={}) {
  const cwdReal=realIfExists(worktreePath) || (worktreePath ? path.resolve(worktreePath) : null)
  const wsReal=realIfExists(workspace) || (workspace ? path.resolve(workspace) : null)
  const repoReal=realIfExists(repoPath) || (repoPath ? path.resolve(repoPath) : null)
  const tmpReal=realIfExists(sandboxTmpDir) || (sandboxTmpDir ? path.resolve(sandboxTmpDir) : null)

  const syntheticTask={
    repository:repoReal,
    spec:{
      sandbox:{
        read_only_paths:Array.isArray(readOnlyPaths) ? readOnlyPaths : [],
        allow_local_server:Boolean(allowLocalServer),
        allow_headless_browser:Boolean(allowHeadlessBrowser)
      }
    }
  }
  const policy=resolveSandboxPolicy(syntheticTask,{
    cwd:cwdReal,
    workspace:wsReal,
    repoPath:repoReal,
    allowNetwork:Boolean(allowNetwork)
  })
  const ext=buildSeatbeltSandboxExtensions(policy,{
    preservePaths:[cwdReal,wsReal,tmpReal].filter(Boolean)
  })
  const gitPaths=resolveWorktreeGitPaths(cwdReal,repoReal)
  const binRoots=resolveBinaryReadRoots(targetCommand)

  const readPaths=[...new Set([
    cwdReal,
    wsReal,
    tmpReal,
    ...gitPaths.readPaths,
    ...binRoots,
    ...ext.extraReadPaths,
    '/System',
    '/usr/lib',
    '/usr/share',
    '/Library/Apple',
    '/private/etc',
    '/private/var/db/timezone',
    '/dev',
    '/bin',
    '/usr/bin',
    '/sbin',
    '/usr/sbin'
  ].filter(Boolean))]

  const writeRoots=[...new Set([
    cwdReal,
    ...(wsReal && wsReal!==cwdReal ? [wsReal] : []),
    ...gitPaths.writePaths,
    tmpReal
  ].filter(Boolean))]

  const readSubpaths=readPaths.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ')
  const writeSubpaths=writeRoots.map(p=>`(subpath ${JSON.stringify(p)})`).join(' ')

  const netRules=allowNetwork
    ? `(allow network-outbound)
(allow system-socket)
(allow file-read* (literal "/private/var/run/mDNSResponder"))
(allow mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))`
    : `(deny network-outbound)`

  const extraRulesBlock=ext.extraRules.length ? '\n'+ext.extraRules.join('\n') : ''

  const profile=`(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow process-info* signal (target self))
(allow process-info* signal (target same-sandbox))
(allow file-ioctl (regex #"^/dev/tty") (literal "/dev/null") (literal "/dev/ptmx"))
(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.logger"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable ${readSubpaths})
(allow file-write* ${writeSubpaths} (literal "/dev/null") (regex #"^/dev/tty"))
${netRules}${extraRulesBlock}
`
  return {profile,policy,writeRoots}
}

/**
 * Pure CLI-aware launch spec builder for interactive PTY sessions (P1-09 / BUG-04).
 *
 * Anti-nesting invariant for `codex` / `dot`:
 * - macOS prohibits nested `sandbox_apply` (`Operation not permitted`).
 * - When `sandboxMode === 'cli-native'`, invokes Codex directly with `--sandbox workspace-write` (NO outer `sandbox-exec`).
 * - When `sandboxMode === 'seatbelt'`, wraps with outer `/usr/bin/sandbox-exec -f <profile>` AND strips `-s`/`--sandbox`
 *   while injecting `--dangerously-bypass-approvals-and-sandbox` so inner Seatbelt is explicitly disabled.
 * - For `claude` / `gemini` / `agy` / `shell` / others, generates a `sandbox-policy.mjs` profile and wraps with
 *   `/usr/bin/sandbox-exec -f <profile>`.
 */
export function buildInteractiveLaunchSpec({
  cli='shell',
  command=null,
  args=[],
  workspace=null,
  worktreePath=null,
  repoPath=null,
  sandboxMode='off',
  allowNetwork=true,
  readOnlyPaths=[],
  allowLocalServer=false,
  allowHeadlessBrowser=false,
  profilePath=null,
  writeProfile=true
}={}) {
  const rawCli=String(cli || 'shell').trim().toLowerCase() || 'shell'
  const normalizedCli=normalizeCliKind(rawCli)
  const normalizedMode=normalizeSandboxMode(sandboxMode)
  const targetCommand=command && String(command).trim() ? String(command).trim() : resolveDefaultCliCommand(rawCli)
  const userArgs=Array.isArray(args) ? args.map(a=>String(a)) : []
  const isCodexLike=CODEX_LIKE_CLIS.has(normalizedCli)

  const baseEnv={}
  const binDirs=resolveNodeBinDirs()
  if(binDirs.length) {
    baseEnv.PATH=[...new Set([...binDirs,...String(process.env.PATH || '').split(path.delimiter).filter(Boolean)])].join(path.delimiter)
  }

  if(normalizedMode==='off') {
    const effectiveSandbox={
      mode:'off',
      allow_network:Boolean(allowNetwork),
      cli:normalizedCli,
      wrapper:null,
      nested_sandbox_disabled:false
    }
    return {
      cli:normalizedCli,
      command:targetCommand,
      args:userArgs,
      env:baseEnv,
      sandbox_mode:'off',
      effective_sandbox:effectiveSandbox,
      allow_network:Boolean(allowNetwork),
      wrapped_with_sandbox_exec:false,
      inner_sandbox_disabled:false,
      nested_sandbox_prevented:false,
      profile:null,
      profile_path:null,
      policy:null
    }
  }

  // Codex / dot native sandbox path: NEVER wrap with outer sandbox-exec
  if(isCodexLike && normalizedMode==='codex_native') {
    const withoutBypass=userArgs.filter(a=>String(a)!=='--dangerously-bypass-approvals-and-sandbox')
    const codexArgs=hasCodexSandboxFlag(withoutBypass)
      ? [...withoutBypass]
      : ['--sandbox','workspace-write',...withoutBypass]
    if(!allowNetwork && !codexArgs.some(a=>String(a).includes('sandbox_workspace_write.network_access'))) {
      codexArgs.unshift('-c','sandbox_workspace_write.network_access=false')
    }
    const effectiveSandbox={
      mode:'codex_native',
      allow_network:Boolean(allowNetwork),
      cli:normalizedCli,
      wrapper:null,
      nested_sandbox_disabled:false
    }
    return {
      cli:normalizedCli,
      command:targetCommand,
      args:codexArgs,
      env:baseEnv,
      sandbox_mode:'codex_native',
      effective_sandbox:effectiveSandbox,
      allow_network:Boolean(allowNetwork),
      wrapped_with_sandbox_exec:false,
      inner_sandbox_disabled:false,
      nested_sandbox_prevented:true,
      profile:null,
      profile_path:null,
      policy:null
    }
  }

  // Outer Seatbelt mode:
  // - For codex/dot: force outer Seatbelt AND explicitly disable inner Codex sandbox to prevent nested sandbox_apply!
  // - For claude/gemini/agy/shell/dsh: outer Seatbelt via sandbox-policy.mjs.
  const effectiveArgs=isCodexLike
    ? ['--dangerously-bypass-approvals-and-sandbox',...stripCodexSandboxFlags(userArgs)]
    : [...userArgs]

  const wsReal=realIfExists(workspace)
  const wtReal=realIfExists(worktreePath)
  const useWorkspaceCache=Boolean(wsReal && wsReal!==wtReal)
  const cacheDir=useWorkspaceCache
    ? path.join(wsReal,'.cache')
    : path.join(realIfExists(os.tmpdir()) || os.tmpdir(),'ac-pty-seatbelt')
  const sandboxTmpDir=path.join(cacheDir,'tmp')

  if(writeProfile) {
    try {
      fs.mkdirSync(sandboxTmpDir,{recursive:true,mode:0o700})
    } catch {}
  }

  const {profile,policy,writeRoots}=buildInteractiveSeatbeltProfile({
    targetCommand,
    workspace:wsReal || workspace,
    worktreePath:wtReal || worktreePath,
    repoPath,
    allowNetwork:Boolean(allowNetwork),
    readOnlyPaths,
    sandboxTmpDir,
    allowLocalServer,
    allowHeadlessBrowser
  })

  const digest=createHash('sha256').update(profile).digest('hex').slice(0,12)
  const privateProfileDir=path.join(defaultHubRoot,'data','run','seatbelt')
  const resolvedProfilePath=profilePath || path.join(privateProfileDir,`pty-seatbelt-${digest}.sb`)

  if(writeProfile) {
    try {
      fs.mkdirSync(path.dirname(resolvedProfilePath),{recursive:true,mode:0o700})
      const lst=fs.lstatSync(resolvedProfilePath,{throwIfNoEntry:false})
      if(lst && lst.isSymbolicLink()) {
        fs.unlinkSync(resolvedProfilePath)
      }
      const existing=(!lst || !lst.isSymbolicLink()) && fs.existsSync(resolvedProfilePath)
        ? fs.readFileSync(resolvedProfilePath,'utf8')
        : null
      if(existing!==profile) {
        fs.writeFileSync(resolvedProfilePath,profile,{
          mode:0o600,
          flag:fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
        })
      }
      if(useWorkspaceCache) {
        writeSandboxAudit(wsReal,policy,{
          writeRoots,
          adapter:isCodexLike ? 'interactive-codex-outer-seatbelt' : `interactive-${normalizedCli}-seatbelt`
        })
      }
    } catch {}
  }

  const sandboxEnv={
    ...baseEnv,
    TMPDIR:sandboxTmpDir
  }

  const effectiveSandbox={
    mode:'seatbelt',
    allow_network:Boolean(allowNetwork),
    cli:normalizedCli,
    wrapper:MAC_SANDBOX_EXEC,
    nested_sandbox_disabled:isCodexLike
  }

  return {
    cli:normalizedCli,
    command:MAC_SANDBOX_EXEC,
    args:['-f',resolvedProfilePath,targetCommand,...effectiveArgs],
    env:sandboxEnv,
    sandbox_mode:'seatbelt',
    effective_sandbox:effectiveSandbox,
    allow_network:Boolean(allowNetwork),
    wrapped_with_sandbox_exec:true,
    inner_sandbox_disabled:isCodexLike,
    nested_sandbox_prevented:isCodexLike,
    profile,
    profile_path:resolvedProfilePath,
    policy
  }
}

function sanitizeStoredCommandMeta({command,args,cwd,env,readOnlyPaths,allowLocalServer,allowHeadlessBrowser}) {
  const safeEnv={}
  if(env && typeof env==='object' && !Array.isArray(env)) {
    for(const [k,v] of Object.entries(env)) {
      if(typeof k!=='string' || v===undefined || v===null) continue
      if(/(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)/i.test(k)) continue
      safeEnv[k]=String(v)
    }
  }
  return {
    command:command || null,
    args:Array.isArray(args) ? args.map(a=>String(a)) : [],
    cwd:cwd || null,
    env:safeEnv,
    read_only_paths:Array.isArray(readOnlyPaths) ? readOnlyPaths.map(p=>String(p)) : [],
    allow_local_server:Boolean(allowLocalServer),
    allow_headless_browser:Boolean(allowHeadlessBrowser)
  }
}

function parseStoredCommandMeta(raw) {
  if(!raw) return {command:null,args:[],cwd:null,env:{},read_only_paths:[],allow_local_server:false,allow_headless_browser:false}
  try {
    const parsed=JSON.parse(raw)
    if(parsed && typeof parsed==='object') {
      return {
        command:parsed.command || null,
        args:Array.isArray(parsed.args) ? parsed.args : [],
        cwd:parsed.cwd || null,
        env:parsed.env && typeof parsed.env==='object' ? parsed.env : {},
        read_only_paths:Array.isArray(parsed.read_only_paths) ? parsed.read_only_paths : [],
        allow_local_server:Boolean(parsed.allow_local_server),
        allow_headless_browser:Boolean(parsed.allow_headless_browser)
      }
    }
  } catch {}
  return {command:null,args:[],cwd:null,env:{},read_only_paths:[],allow_local_server:false,allow_headless_browser:false}
}

export class PtySessionManager {
  constructor({
    ledger,
    dispatcher=null,
    ptyClient=null,
    wsV2=null,
    cfg={},
    selfIterate=null,
    root=null,
    gateway=null,
    testRunner=null,
    packageRunner=null,
    reviewRunner=null,
    execRunner=null
  }={}) {
    if(!ledger?.db) fail('PtySessionManager 需要提供包含 db 的 ledger 实例',500,'missing_ledger')
    this.ledger=ledger
    this.dispatcher=dispatcher
    this.ptyClient=ptyClient
    this.wsV2=wsV2
    this.cfg=cfg || {}
    this.selfIterate={...DEFAULT_SELF_ITERATE,...(selfIterate || {})}
    this.root=root || dispatcher?.root || ledger?.root || defaultHubRoot
    this.gateway=gateway || dispatcher?.gateway || null
    this.testRunner=typeof testRunner==='function' ? testRunner : null
    this.packageRunner=typeof packageRunner==='function' ? packageRunner : null
    this.reviewRunner=typeof reviewRunner==='function' ? reviewRunner : null
    this.execRunner=typeof execRunner==='function' ? execRunner : null
    this._repoLocks=globalRepoLocks
    this._runtimeKeyEnv=new Map()
    ensurePtySessionsSchema(this.ledger.db)
  }

  setPtyClient(client) {
    this.ptyClient=client
  }

  setWsV2(wsV2) {
    this.wsV2=wsV2
  }

  withRepoLock(repoPath,fn) {
    return withRepoLock(repoPath,fn,this._repoLocks)
  }

  _publish(event,payload) {
    try {
      this.wsV2?.publish?.(event,payload)
    } catch {}
  }

  _publishSessionUpdated(session,reason=null) {
    if(!session) return
    this._publish('session.updated',{
      session_id:session.id,
      reason,
      session
    })
  }

  _getRow(id) {
    return this.ledger.db.prepare('SELECT * FROM pty_sessions WHERE id=?').get(String(id || '')) || null
  }

  findSession(id) {
    return hydrateSessionRow(this._getRow(id))
  }

  getSession(id) {
    const s=this.findSession(id)
    if(!s) fail('找不到指定的 PTY 会话',404,'session_not_found')
    return s
  }

  listSessions({state=null,includeClosed=true}={}) {
    let rows
    if(Array.isArray(state) && state.length) {
      const placeholders=state.map(()=>'?').join(',')
      rows=this.ledger.db.prepare(`SELECT * FROM pty_sessions WHERE state IN (${placeholders}) ORDER BY updated_at DESC, created_at DESC`).all(...state)
    } else if(typeof state==='string' && state.trim()) {
      rows=this.ledger.db.prepare('SELECT * FROM pty_sessions WHERE state=? ORDER BY updated_at DESC, created_at DESC').all(state.trim())
    } else if(!includeClosed) {
      rows=this.ledger.db.prepare("SELECT * FROM pty_sessions WHERE state<>'closed' ORDER BY updated_at DESC, created_at DESC").all()
    } else {
      rows=this.ledger.db.prepare('SELECT * FROM pty_sessions ORDER BY updated_at DESC, created_at DESC').all()
    }
    return rows.map(hydrateSessionRow)
  }

  _workspaceForSession(row) {
    if(row?.worktree_path && path.basename(row.worktree_path)==='repository') {
      return path.dirname(row.worktree_path)
    }
    if(row?.task_id) {
      return path.join(this.root,'workspaces',String(row.task_id).replace(/[^A-Za-z0-9._-]/g,'_'))
    }
    const safeId=SESSION_ID_RE.test(String(row?.id || '')) ? String(row.id) : String(row?.id || 'unknown').replace(/[^A-Za-z0-9._-]/g,'_').replace(/^\.+/,'')
    return path.join(this.root,'workspaces','pty-'+(safeId || 'session'))
  }

  async _issueOptionalMagpieKey(sessionId,cliName,opts={}) {
    if(cliName==='shell' || !this.gateway || typeof this.gateway.issue!=='function') {
      return {keyId:null,env:{}}
    }
    if(this.cfg?.magpie?.enabled===false) {
      return {keyId:null,env:{}}
    }
    let route=opts.route || null
    if(!route) {
      const mappedAgent=CLI_ASSIGNEE_MAP[cliName] || 'codex'
      try {
        const rec=this.dispatcher?.recommend?.(mappedAgent)
        route=rec?.candidates?.[0] || null
      } catch {}
    }
    if(!route) return {keyId:null,env:{}}
    try {
      const issued=await this.gateway.issue(`pty-${sessionId.slice(0,12)}`,route,{timeoutMs:3600_000})
      if(issued?.id && issued?.key) {
        const gatewayUrl=this.cfg?.magpie?.url || 'http://127.0.0.1:3425'
        return {
          keyId:issued.id,
          env:{
            MAGPIE_API_KEY:issued.key,
            MAGPIE_KEY_ID:issued.id,
            MAGPIE_GATEWAY_URL:gatewayUrl
          }
        }
      }
    } catch {}
    return {keyId:null,env:{}}
  }

  async _revokeMagpieKey(keyId) {
    if(!keyId || !this.gateway || typeof this.gateway.revoke!=='function') return
    try {
      await this.gateway.revoke(keyId)
    } catch {}
  }

  async _consolidateSessionWorktree(row,{reason='checkpoint',actor='admin'}={}) {
    if(!row?.worktree_path || !fs.existsSync(row.worktree_path)) {
      return {consolidated:false,commit:null,files:[],count:0}
    }
    const wtReal=realIfExists(row.worktree_path)
    if(!wtReal || !fs.existsSync(path.join(wtReal,'.git'))) {
      return {consolidated:false,commit:null,files:[],count:0}
    }

    let result={consolidated:false,commit:null,files:[],count:0}
    const wsDir=this._workspaceForSession(row)
    if(row.task_id && path.basename(wtReal)==='repository') {
      try {
        result=consolidateWorktree({id:row.task_id},wsDir,{reason})
      } catch {}
    }

    // Fallback safety check: if worktree still has uncommitted changes (e.g., custom branch layout), commit them safely
    try {
      const remaining=(await gitAsync(wtReal,'status','--porcelain')).trim()
      if(remaining) {
        await gitAsync(wtReal,'add','-A')
        for(const transient of ['ASK_QUESTION.json','GATE_REQUEST.json']) {
          try {await gitAsync(wtReal,'reset','-q','HEAD','--',transient)} catch {}
        }
        for(const deliverable of ['outputs','TASK.md','PROGRESS.md','REPLY.md','QUESTION_ANSWER.md']) {
          let tracked=''
          try {tracked=(await gitAsync(wtReal,'ls-tree','--name-only','HEAD','--',deliverable)).trim()} catch {}
          if(!tracked) {
            try {await gitAsync(wtReal,'reset','-q','HEAD','--',deliverable)} catch {}
          }
        }
        const staged=(await gitAsync(wtReal,'diff','--cached','--name-only','-z')).split('\0').filter(Boolean)
        if(staged.length) {
          const safeReason=String(reason || 'checkpoint').replace(/[^A-Za-z0-9_.:/-]/g,'-').slice(0,48)
          await gitAsync(wtReal,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
            'commit','-m',`chore(agent-console): checkpoint ${safeReason} (#${String(row.task_id || row.id).slice(0,8)})`)
          const commit=(await gitAsync(wtReal,'rev-parse','HEAD')).trim()
          const mergedFiles=[...new Set([...(result.files || []),...staged])].sort()
          result={consolidated:true,commit,files:mergedFiles,count:mergedFiles.length}
        }
      }
    } catch {}

    if(result.consolidated && row.task_id) {
      try {
        this.ledger.tx(()=>{
          this.ledger.event(
            row.task_id,
            actor,
            '工作区固化',
            `${reason} 自动固化 ${result.count} 个未提交改动至 ${row.branch || 'agent-task/'+row.task_id} (${(result.commit || '').slice(0,8)})`
          )
        })
      } catch {}
    }
    return result
  }

  async createSession({
    id=null,
    title=null,
    repoPath=null,
    repo_path=null,
    cli='shell',
    command=null,
    args=[],
    cwd=null,
    env={},
    cols=DEFAULT_COLS,
    rows=DEFAULT_ROWS,
    scrollbackBytes=DEFAULT_SCROLLBACK_BYTES,
    scrollback_bytes=null,
    sandboxMode='off',
    sandbox_mode=null,
    allowNetwork=true,
    allow_network=null,
    readOnlyPaths=[],
    read_only_paths=null,
    allowLocalServer=false,
    allowHeadlessBrowser=false,
    includeUncommitted=false,
    include_uncommitted=null,
    baseHead=null,
    base_head=null,
    route=null,
    actor='admin'
  }={}) {
    if(!this.ptyClient || typeof this.ptyClient.createSession!=='function') {
      fail('pty-daemon 客户端未就绪，无法创建交互式 PTY 会话',503,'pty_client_unavailable')
    }

    const sessionId=typeof id==='string' && id.trim() ? id.trim() : randomUUID()
    if(!SESSION_ID_RE.test(sessionId) || sessionId==='.' || sessionId==='..') {
      fail(`无效的会话 ID 格式：${sessionId}`,400,'invalid_session_id')
    }
    const rawCli=String(cli || 'shell').trim().toLowerCase() || 'shell'
    const normalizedCli=normalizeCliKind(rawCli)
    const effRepoInput=repoPath || repo_path || null
    const effCols=clampInt(cols,20,500,DEFAULT_COLS)
    const effRows=clampInt(rows,5,200,DEFAULT_ROWS)
    const effScrollback=clampInt(scrollback_bytes ?? scrollbackBytes,64*1024,64*1024*1024,DEFAULT_SCROLLBACK_BYTES)
    const effSandboxMode=normalizeSandboxMode(sandbox_mode ?? sandboxMode ?? 'off')
    const effAllowNetwork=(allow_network ?? allowNetwork)!==false
    const effReadOnlyPaths=Array.isArray(read_only_paths) && read_only_paths.length
      ? read_only_paths
      : (Array.isArray(readOnlyPaths) ? readOnlyPaths : [])
    const effIncludeUncommitted=Boolean(include_uncommitted ?? includeUncommitted)
    const effBaseHead=base_head || baseHead || null

    let resolvedRepo=null
    let taskId=null
    let worktreePath=null
    let branch=null
    let workspaceDir=null
    let effectiveCwd=null

    if(effRepoInput) {
      resolvedRepo=repository(effRepoInput)
      const effTitle=String(title || '').trim() || `${normalizedCli} · ${path.basename(resolvedRepo)}`
      const mappedAssignee=CLI_ASSIGNEE_MAP[normalizedCli] || 'whale'
      const task=this.ledger.create({
        title:effTitle,
        description:`交互式 PTY 会话 (${normalizedCli})`,
        lead:'whale',
        assignee:mappedAssignee,
        repository:resolvedRepo,
        acceptance_criteria:'交互式会话经本地单测合入并由管理员显式确认推送',
        include_uncommitted:effIncludeUncommitted,
        ...(effBaseHead ? {base_head:effBaseHead} : {}),
        ...(effReadOnlyPaths.length ? {read_only_paths:effReadOnlyPaths} : {}),
        spec:{
          interactive_pty:true,
          pty_session_id:sessionId,
          cli:normalizedCli
        }
      },actor)
      taskId=task.id
      workspaceDir=path.join(this.root,'workspaces',task.id)
      fs.mkdirSync(workspaceDir,{recursive:true,mode:0o700})
      const wt=prepareTaskWorktree(task,workspaceDir)
      worktreePath=wt.target
      branch='agent-task/'+task.id
      effectiveCwd=worktreePath

      // Link gitignored node_modules read-only into worktree when available
      try {linkWorktreeNodeModulesReadOnly(worktreePath,resolvedRepo)} catch {}

      this.ledger.tx(()=>{
        const cur=this.ledger.task(task.id)
        const nextSpec={...(cur.spec || {}),workspace_baseline:wt.meta}
        this.ledger.db.prepare('UPDATE tasks SET worktree_path=?,spec_json=?,updated_at=? WHERE id=?')
          .run(worktreePath,JSON.stringify(nextSpec),now(),task.id)
        this.ledger.event(task.id,actor,'交互会话创建',`PTY ${sessionId.slice(0,8)} (${normalizedCli} · ${branch})`)
      })
    } else {
      workspaceDir=path.join(this.root,'workspaces','pty-'+sessionId)
      fs.mkdirSync(workspaceDir,{recursive:true,mode:0o700})
      if(cwd) {
        const candCwd=realIfExists(cwd) || path.resolve(cwd)
        if(isSensitiveReadOnlyPath(candCwd,{hubRoot:this.root})) {
          fail('禁止在敏感系统或配置目录中创建交互式会话',400,'forbidden_session_cwd')
        }
        effectiveCwd=candCwd
      } else {
        effectiveCwd=workspaceDir
      }
    }

    const effTitle=String(title || '').trim() || (resolvedRepo ? `${normalizedCli} · ${path.basename(resolvedRepo)}` : `${normalizedCli} 交互会话`)
    const {keyId,env:keyEnv}=await this._issueOptionalMagpieKey(sessionId,normalizedCli,{route})

    const launchSpec=buildInteractiveLaunchSpec({
      cli:rawCli,
      command,
      args,
      workspace:workspaceDir,
      worktreePath:worktreePath || effectiveCwd,
      repoPath:resolvedRepo,
      sandboxMode:effSandboxMode,
      allowNetwork:effAllowNetwork,
      readOnlyPaths:effReadOnlyPaths,
      allowLocalServer,
      allowHeadlessBrowser
    })

    const cleanedCallerEnv=sanitizeCallerEnv(env)
    const mergedEnv={
      ...cleanedCallerEnv,
      ...launchSpec.env,
      ...keyEnv,
      ...(taskId ? {AGENT_CONSOLE_TASK_ID:taskId} : {}),
      AGENT_CONSOLE_SESSION_ID:sessionId
    }

    let daemonRes
    try {
      daemonRes=await this.ptyClient.createSession({
        id:sessionId,
        command:launchSpec.command,
        args:launchSpec.args,
        cwd:effectiveCwd,
        env:mergedEnv,
        cols:effCols,
        rows:effRows,
        scrollbackBytes:effScrollback
      })
    } catch(err) {
      await this._revokeMagpieKey(keyId)
      throw err
    }

    if(keyId && Object.keys(keyEnv).length) {
      if(this._runtimeKeyEnv.size>=256 && !this._runtimeKeyEnv.has(sessionId)) {
        const oldestKey=this._runtimeKeyEnv.keys().next().value
        if(oldestKey!==undefined) this._runtimeKeyEnv.delete(oldestKey)
      }
      this._runtimeKeyEnv.set(sessionId,keyEnv)
    }

    const storedCommandMeta=sanitizeStoredCommandMeta({
      command:command || null,
      args,
      cwd:effectiveCwd,
      env:cleanedCallerEnv,
      readOnlyPaths:effReadOnlyPaths,
      allowLocalServer,
      allowHeadlessBrowser
    })

    const ts=now()
    const pid=daemonRes?.pid==null ? null : Number(daemonRes.pid)
    const cursor=Number.isFinite(Number(daemonRes?.cursor)) ? Number(daemonRes.cursor) : 0
    const actualCols=clampInt(daemonRes?.cols,20,500,effCols)
    const actualRows=clampInt(daemonRes?.rows,5,200,effRows)
    const actualScrollback=clampInt(daemonRes?.scrollback_bytes ?? daemonRes?.scrollbackBytes,64*1024,64*1024*1024,effScrollback)

    this.ledger.tx(()=>{
      this.ledger.db.prepare(`
        INSERT INTO pty_sessions(
          id, task_id, title, repo_path, worktree_path, branch, cli, command_json,
          sandbox_mode, allow_network, state, semantic_state, pid, cols, rows, cursor,
          scrollback_bytes, exit_code, landed_commit, pushed_at, key_id, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        sessionId,
        taskId,
        effTitle,
        resolvedRepo,
        worktreePath,
        branch,
        normalizedCli,
        JSON.stringify(storedCommandMeta),
        launchSpec.sandbox_mode,
        effAllowNetwork ? 1 : 0,
        'running',
        normalizeSemanticState(daemonRes?.semantic_state,'running'),
        pid,
        actualCols,
        actualRows,
        cursor,
        actualScrollback,
        null,
        null,
        null,
        keyId,
        ts,
        ts
      )
    })

    const session=this.getSession(sessionId)
    this._publishSessionUpdated(session,'created')
    return session
  }

  async reconcileWithDaemon() {
    const t0=Date.now()
    if(!this.ptyClient || typeof this.ptyClient.listSessions!=='function') {
      return {ok:false,skipped:true,alive:0,exited:0,adopted:0,total:0,elapsed_ms:0}
    }
    const raw=await this.ptyClient.listSessions()
    const daemonList=Array.isArray(raw) ? raw : (Array.isArray(raw?.sessions) ? raw.sessions : [])
    const daemonById=new Map()
    for(const item of daemonList) {
      const sid=String(item?.id || item?.session_id || '').trim()
      if(sid) daemonById.set(sid,item)
    }

    const ts=now()
    const changedIds=[]
    let alive=0
    let exited=0
    let adopted=0

    this.ledger.tx(()=>{
      const dbRows=this.ledger.db.prepare('SELECT * FROM pty_sessions').all()
      const seenIds=new Set()

      for(const row of dbRows) {
        seenIds.add(row.id)
        const d=daemonById.get(row.id)
        if(d) {
          const dExited=Boolean(d.exited)
          const dExitCode=d.exit_code ?? d.exitCode ?? row.exit_code ?? null
          const dPid=d.pid==null ? row.pid : Number(d.pid)
          const dCols=clampInt(d.cols,20,500,row.cols)
          const dRows=clampInt(d.rows,5,200,row.rows)
          const dCursor=Number.isFinite(Number(d.cursor)) ? Number(d.cursor) : Number(row.cursor || 0)
          const dScrollback=clampInt(d.scrollback_bytes ?? d.scrollbackBytes,64*1024,64*1024*1024,row.scrollback_bytes || DEFAULT_SCROLLBACK_BYTES)
          const preserveTerminalWorkflowState=row.state==='landed_local' || row.state==='pushed'
          const nextState=preserveTerminalWorkflowState
            ? row.state
            : (dExited ? 'exited' : 'running')
          const nextSemantic=dExited ? 'exited' : normalizeSemanticState(d.semantic_state || d.semanticState,'running')

          if(dExited) exited++
          else alive++

          const dirty=
            row.state!==nextState ||
            row.semantic_state!==nextSemantic ||
            row.pid!==dPid ||
            row.cols!==dCols ||
            row.rows!==dRows ||
            Number(row.cursor)!==dCursor ||
            Number(row.scrollback_bytes)!==dScrollback ||
            row.exit_code!==dExitCode

          if(dirty) {
            this.ledger.db.prepare(`
              UPDATE pty_sessions
              SET state=?, semantic_state=?, pid=?, cols=?, rows=?, cursor=?, scrollback_bytes=?, exit_code=?, updated_at=?
              WHERE id=?
            `).run(nextState,nextSemantic,dPid,dCols,dRows,dCursor,dScrollback,dExitCode,ts,row.id)
            changedIds.push(row.id)
          }
        } else if(row.state==='running') {
          this.ledger.db.prepare(`
            UPDATE pty_sessions
            SET state='exited', semantic_state='exited', pid=NULL, updated_at=?
            WHERE id=?
          `).run(ts,row.id)
          exited++
          changedIds.push(row.id)
        }
      }

      // Adopt live sessions that exist in pty-daemon but are missing from SQLite
      for(const [sid,d] of daemonById.entries()) {
        if(seenIds.has(sid)) continue
        const dExited=Boolean(d.exited)
        const dCols=clampInt(d.cols,20,500,DEFAULT_COLS)
        const dRows=clampInt(d.rows,5,200,DEFAULT_ROWS)
        const dCursor=Number.isFinite(Number(d.cursor)) ? Number(d.cursor) : 0
        const dScrollback=clampInt(d.scrollback_bytes ?? d.scrollbackBytes,64*1024,64*1024*1024,DEFAULT_SCROLLBACK_BYTES)
        const dPid=d.pid==null ? null : Number(d.pid)
        const dExitCode=d.exit_code ?? d.exitCode ?? null
        const nextState=dExited ? 'exited' : 'running'
        const nextSemantic=dExited ? 'exited' : normalizeSemanticState(d.semantic_state || d.semanticState,'running')
        this.ledger.db.prepare(`
          INSERT INTO pty_sessions(
            id, task_id, title, repo_path, worktree_path, branch, cli, command_json,
            sandbox_mode, allow_network, state, semantic_state, pid, cols, rows, cursor,
            scrollback_bytes, exit_code, landed_commit, pushed_at, key_id, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          sid,
          null,
          String(d.title || `Recovered PTY ${sid.slice(0,8)}`),
          null,
          null,
          null,
          normalizeCliKind(d.cli || 'shell'),
          null,
          'off',
          1,
          nextState,
          nextSemantic,
          dPid,
          dCols,
          dRows,
          dCursor,
          dScrollback,
          dExitCode,
          null,
          null,
          null,
          ts,
          ts
        )
        adopted++
        if(dExited) exited++
        else alive++
        changedIds.push(sid)
      }
    })

    for(const sid of changedIds) {
      const updated=this.findSession(sid)
      if(updated) this._publishSessionUpdated(updated,'reconciled')
    }

    return {
      ok:true,
      alive,
      exited,
      adopted,
      total:daemonById.size,
      elapsed_ms:Date.now()-t0
    }
  }

  async resizeSession(id,cols,rows) {
    const row=this._getRow(id)
    if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')
    const nextCols=clampInt(cols,20,500,row.cols)
    const nextRows=clampInt(rows,5,200,row.rows)
    if(this.ptyClient?.resizeSession) {
      await this.ptyClient.resizeSession(id,nextCols,nextRows)
    }
    const ts=now()
    this.ledger.tx(()=>{
      this.ledger.db.prepare('UPDATE pty_sessions SET cols=?, rows=?, updated_at=? WHERE id=?')
        .run(nextCols,nextRows,ts,id)
    })
    const session=this.getSession(id)
    this._publishSessionUpdated(session,'resized')
    return session
  }

  markSessionExited(id,{exitCode=null,cursor=null}={}) {
    const row=this._getRow(id)
    if(!row) return null
    const ts=now()
    const preserveState=row.state==='landed_local' || row.state==='pushed' || row.state==='closed'
    const nextState=preserveState ? row.state : 'exited'
    const nextCursor=Number.isFinite(Number(cursor)) ? Number(cursor) : Number(row.cursor || 0)
    const keyToRevoke=row.key_id || null
    this._runtimeKeyEnv.delete(id)
    if(keyToRevoke) {
      void this._revokeMagpieKey(keyToRevoke).catch(()=>{})
    }
    this.ledger.tx(()=>{
      this.ledger.db.prepare(`
        UPDATE pty_sessions
        SET state=?, semantic_state='exited', pid=NULL, key_id=NULL, cursor=?, exit_code=?, updated_at=?
        WHERE id=?
      `).run(nextState,nextCursor,exitCode==null ? row.exit_code : Number(exitCode),ts,id)
    })
    const session=this.getSession(id)
    this._publishSessionUpdated(session,'exited')
    return session
  }

  async _terminateSessionPty(id,row,{graceful=true}={}) {
    if(!this.ptyClient) return
    if(graceful && typeof this.ptyClient.signalSession==='function') {
      try {await this.ptyClient.signalSession(id,'SIGTERM')} catch {}
    }
    if(typeof this.ptyClient.killSession==='function') {
      try {await this.ptyClient.killSession(id)} catch {}
    } else if(!graceful && typeof this.ptyClient.signalSession==='function') {
      try {await this.ptyClient.signalSession(id,'SIGKILL')} catch {}
    }
  }

  async closeSession(id,{actor='admin'}={}) {
    const row=this._getRow(id)
    if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')

    // Zero silent code loss: ALWAYS consolidate uncommitted edits before stopping PTY
    const pre=await this._consolidateSessionWorktree(row,{reason:'session-close',actor})
    await this._terminateSessionPty(id,row,{graceful:true})
    const post=await this._consolidateSessionWorktree(row,{reason:'session-close-post',actor})
    await this._revokeMagpieKey(row.key_id)
    this._runtimeKeyEnv.delete(id)

    const ts=now()
    const nextState=(row.state==='landed_local' || row.state==='pushed') ? row.state : 'closed'
    this.ledger.tx(()=>{
      this.ledger.db.prepare(`
        UPDATE pty_sessions
        SET state=?, semantic_state='exited', pid=NULL, key_id=NULL, updated_at=?
        WHERE id=?
      `).run(nextState,ts,id)
    })

    const session=this.getSession(id)
    this._publishSessionUpdated(session,'closed')
    return {
      ok:true,
      session,
      consolidated:post.consolidated ? post : pre
    }
  }

  async killSession(id,{actor='admin'}={}) {
    const row=this._getRow(id)
    if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')

    // Zero silent code loss: ALWAYS consolidate uncommitted edits before killing PTY
    const pre=await this._consolidateSessionWorktree(row,{reason:'session-kill',actor})
    await this._terminateSessionPty(id,row,{graceful:false})
    const post=await this._consolidateSessionWorktree(row,{reason:'session-kill-post',actor})
    await this._revokeMagpieKey(row.key_id)
    this._runtimeKeyEnv.delete(id)

    const ts=now()
    const nextState=(row.state==='landed_local' || row.state==='pushed') ? row.state : 'exited'
    this.ledger.tx(()=>{
      this.ledger.db.prepare(`
        UPDATE pty_sessions
        SET state=?, semantic_state='exited', pid=NULL, key_id=NULL, updated_at=?
        WHERE id=?
      `).run(nextState,ts,id)
    })

    const session=this.getSession(id)
    this._publishSessionUpdated(session,'killed')
    return {
      ok:true,
      session,
      consolidated:post.consolidated ? post : pre
    }
  }

  /**
   * Step 1 of two-step release (DEC-07 = B):
   * - Holds per-repo async mutex (`withRepoLock`)
   * - Auto-consolidates uncommitted Worktree changes onto `agent-task/<taskId>`
   * - Verifies non-empty changes (`409 no_changes_to_land`)
   * - Runs repository unit test gate by default (`skipTests: true` skips explicitly)
   * - Verifies main repo clean (`409 repo_dirty`)
   * - Merges `--ff-only` / `--no-edit` (`409 merge_conflict` with automatic `git merge --abort`)
   * - Persists `state='landed_local'` + `landed_commit` and broadcasts `session.landed_local`
   * - HARD REDLINE: NEVER executes `git push`!
   */
  async landSession(id,{skipTests=false,skip_tests=null,actor='admin',testRunner=null}={}) {
    const shouldSkipTests=skipTests===true || skip_tests===true
    const initialRow=this._getRow(id)
    if(!initialRow) fail('找不到指定的 PTY 会话',404,'session_not_found')

    if(initialRow.state==='pushed') {
      fail('该会话已完成远端推送，不可重复合入',409,'already_pushed')
    }
    if(initialRow.state==='landed_local' && initialRow.landed_commit) {
      let branchName=initialRow.branch || 'main'
      if(initialRow.repo_path && fs.existsSync(initialRow.repo_path)) {
        try {branchName=(await gitAsync(initialRow.repo_path,'rev-parse','--abbrev-ref','HEAD')).trim() || branchName} catch {}
      }
      return {
        contract_version:HUB_CONTRACT_VERSION,
        ok:true,
        session_id:initialRow.id,
        state:'landed_local',
        landed_commit:initialRow.landed_commit,
        branch:branchName,
        tests_ran:false,
        tests_skipped:false,
        already_landed:true,
        summary:`已合入本地分支 ${branchName} (${initialRow.landed_commit.slice(0,8)})`
      }
    }
    if(!initialRow.repo_path || !initialRow.worktree_path) {
      fail('当前会话未绑定可合入的 Git Worktree',409,'no_worktree_to_land')
    }

    return await this.withRepoLock(initialRow.repo_path,async()=>{
      // Re-read inside lock for concurrency-safe idempotency
      const row=this._getRow(id)
      if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')
      if(row.state==='pushed') {
        fail('该会话已完成远端推送，不可重复合入',409,'already_pushed')
      }
      if(row.state==='landed_local' && row.landed_commit) {
        let branchName=row.branch || 'main'
        if(row.repo_path && fs.existsSync(row.repo_path)) {
          try {branchName=(await gitAsync(row.repo_path,'rev-parse','--abbrev-ref','HEAD')).trim() || branchName} catch {}
        }
        return {
          contract_version:HUB_CONTRACT_VERSION,
          ok:true,
          session_id:row.id,
          state:'landed_local',
          landed_commit:row.landed_commit,
          branch:branchName,
          tests_ran:false,
          tests_skipped:false,
          already_landed:true,
          summary:`已合入本地分支 ${branchName} (${row.landed_commit.slice(0,8)})`
        }
      }
      if(!row.worktree_path || !fs.existsSync(row.worktree_path)) {
        fail('当前会话的 Git Worktree 目录不存在',409,'worktree_missing')
      }

      const repo=fs.realpathSync(row.repo_path)
      const wt=fs.realpathSync(row.worktree_path)
      const branch=row.branch || (row.task_id ? `agent-task/${row.task_id}` : (await gitAsync(wt,'symbolic-ref','--short','HEAD')).trim())

      if(row.task_id) {
        try {
          const task=this.ledger.task(row.task_id)
          evacuateWorktreeDeliverables(this.ledger,this.dispatcher,task,wt)
        } catch {}
      }

      // 1. Auto-consolidate uncommitted edits in Worktree onto task branch
      await this._consolidateSessionWorktree(row,{reason:'pre-land',actor})

      // 2. Verify non-empty diff relative to main repo merge-base
      const repoHead=(await gitAsync(repo,'rev-parse','HEAD')).trim()
      const wtHead=(await gitAsync(wt,'rev-parse','HEAD')).trim()
      const base=(await gitAsync(wt,'merge-base','HEAD',repoHead)).trim()
      const diffRaw=await gitAsync(wt,'diff','--name-only','-z',base,wtHead)
      const untrackedRaw=await gitAsync(wt,'ls-files','--others','--exclude-standard','-z')
      const changedFiles=[...new Set([
        ...diffRaw.split('\0'),
        ...untrackedRaw.split('\0')
      ].filter(Boolean))].sort()

      if(changedFiles.length===0) {
        fail('当前 Worktree 相对主分支没有任何可合入改动',409,'no_changes_to_land')
      }

      // 3. Run unit test gate (unless explicitly skipped via skipTests: true)
      let testsRan=false
      const testsSkipped=shouldSkipTests
      let testSummary=''
      if(shouldSkipTests) {
        testSummary='已按请求跳过单测门禁'
      } else {
        const activeTestRunner=typeof testRunner==='function'
          ? testRunner
          : (this.testRunner || this.selfIterate.runWorktreeTestGateAsync)
        const gate=await activeTestRunner(wt,{repoDir:repo,changedFiles,session:hydrateSessionRow(row)})
        if(gate && gate.passed===false) {
          fail(gate.summary || '合入前单测门禁未通过，已阻断合入',409,'land_tests_failed')
        }
        testsRan=Boolean(gate?.ran)
        testSummary=gate?.summary || (testsRan ? '单测门禁通过' : '无内置单测门禁')
      }

      // 4. Verify main repository is completely clean before merging
      const mainDirty=(await gitAsync(repo,'status','--porcelain')).trim()
      if(mainDirty) {
        fail('主仓库当前存在未提交改动，请先提交或清理后再执行本地合入',409,'repo_dirty')
      }

      // Ensure any late edits in worktree during tests are also consolidated
      const wtStillDirty=(await gitAsync(wt,'status','--porcelain')).trim()
      if(wtStillDirty) {
        await this._consolidateSessionWorktree(row,{reason:'pre-merge',actor})
      }

      // 5. Merge branch into main repo (--ff-only first, fallback --no-edit; abort on conflict)
      let mainBranch='main'
      try {mainBranch=(await gitAsync(repo,'rev-parse','--abbrev-ref','HEAD')).trim() || 'main'} catch {}

      try {
        await gitAsync(repo,'merge','--ff-only',branch)
      } catch {
        try {
          await gitAsync(repo,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
            'merge','--no-edit',branch)
        } catch(e) {
          try {await gitAsync(repo,'merge','--abort')} catch {}
          const rawConflict=String((e.stdout || '')+'\n'+(e.stderr || e.message || ''))
          const conflictFiles=[...rawConflict.matchAll(/CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+([^\r\n]+)/gi)].map(m=>m[1].trim())
          const detail=conflictFiles.length
            ? `冲突文件：${conflictFiles.slice(0,8).join('、')}`
            : rawConflict.replace(/\s+/g,' ').trim().slice(0,220)
          fail(`合入本地主分支存在冲突，已自动执行 git merge --abort 回滚（${detail}）`,409,'merge_conflict')
        }
      }

      // 6. Persist landed_local + landed_commit (NEVER git push in Step 1!)
      const landedCommit=(await gitAsync(repo,'rev-parse','HEAD')).trim()
      const ts=now()
      const summary=`${path.basename(repo)} (${mainBranch} @ ${landedCommit.slice(0,8)} · ${changedFiles.length} 个文件 · ${testSummary})`

      this.ledger.tx(()=>{
        this.ledger.db.prepare(`
          UPDATE pty_sessions
          SET state='landed_local', landed_commit=?, updated_at=?
          WHERE id=?
        `).run(landedCommit,ts,id)
        if(row.task_id) {
          try {
            const curTask=this.ledger.task(row.task_id)
            const nextSpec={
              ...(curTask.spec || {}),
              last_landed:{
                repo,
                branch:mainBranch,
                commit:landedCommit,
                changed_files:changedFiles,
                tests_ran:testsRan,
                tests_skipped:testsSkipped,
                test_gate:testSummary,
                landed_at:ts
              }
            }
            this.ledger.db.prepare('UPDATE tasks SET spec_json=?, updated_at=? WHERE id=?')
              .run(JSON.stringify(nextSpec),ts,row.task_id)
            this.ledger.event(row.task_id,actor,'本地合入',summary)
          } catch {}
        }
      })

      this._runtimeKeyEnv.delete(id)
      if(row.key_id) {
        try {await this._revokeMagpieKey(row.key_id)} catch {}
      }

      const response={
        contract_version:HUB_CONTRACT_VERSION,
        ok:true,
        session_id:id,
        state:'landed_local',
        landed_commit:landedCommit,
        branch:mainBranch,
        tests_ran:testsRan,
        tests_skipped:testsSkipped,
        already_landed:false,
        summary
      }
      this._publish('session.landed_local',{
        session_id:id,
        task_id:row.task_id ?? null,
        landed_commit:landedCommit,
        branch:mainBranch,
        tests_ran:testsRan,
        tests_skipped:testsSkipped,
        summary
      })
      return response
    })
  }

  /**
   * Step 2 of two-step release (DEC-07 = B):
   * - Requires explicit `expectedCommit` (`400 expected_commit_required`)
   * - Validates `mode` is `'push_only'` or `'push_and_package'`
   * - Holds per-repo async mutex (`withRepoLock`)
   * - Idempotent if already `pushed` with same `expectedCommit` (`already_pushed: true`)
   * - Rejects with `409 commit_mismatch` if `expectedCommit !== landed_commit` or main `HEAD !== expectedCommit`
   * - Executes `git push origin <branch>`
   * - When `mode === 'push_and_package'`, invokes `packageRunner` / `selfIterate.runProjectBuildAndPackage`
   * - Persists `state='pushed', pushed_at` and broadcasts `session.pushed`
   */
  async pushSession(id,{
    expectedCommit=null,
    expected_commit=null,
    mode='push_only',
    actor='admin',
    packageRunner=null,
    execRunner=null
  }={}) {
    const expCommit=String(expectedCommit ?? expected_commit ?? '').trim()
    if(!expCommit) {
      fail('推送必须提供 expected_commit 以保证幂等与防覆盖',400,'expected_commit_required')
    }
    const pushMode=String(mode || 'push_only').trim()
    if(!VALID_PUSH_MODES.has(pushMode)) {
      fail(`不支持的推送模式：${mode}（仅支持 push_only / push_and_package）`,400,'invalid_push_mode')
    }

    const initialRow=this._getRow(id)
    if(!initialRow) fail('找不到指定的 PTY 会话',404,'session_not_found')
    if(!initialRow.repo_path) fail('当前会话未绑定 Git 仓库，无法推送',409,'no_repo_to_push')

    return await this.withRepoLock(initialRow.repo_path,async()=>{
      const row=this._getRow(id)
      if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')

      // Idempotent fast-return if already pushed with the exact same commit
      if(row.state==='pushed') {
        if(row.landed_commit && expCommit===row.landed_commit) {
          return {
            contract_version:HUB_CONTRACT_VERSION,
            ok:true,
            session_id:row.id,
            state:'pushed',
            commit:row.landed_commit,
            mode:pushMode,
            pushed_at:row.pushed_at,
            packaged:false,
            package_result:null,
            already_pushed:true
          }
        }
        fail(`expected_commit (${expCommit}) 与已推送提交 (${row.landed_commit || 'none'}) 不一致`,409,'commit_mismatch')
      }

      if(row.state!=='landed_local' || !row.landed_commit) {
        fail('请先执行 Step 1 本地合入（landSession）后再执行推送',409,'not_landed_local')
      }

      if(expCommit!==row.landed_commit) {
        fail(`expected_commit (${expCommit}) 与本地已合入提交 (${row.landed_commit}) 不一致`,409,'commit_mismatch')
      }

      const repo=fs.realpathSync(row.repo_path)
      const currentHead=(await gitAsync(repo,'rev-parse','HEAD')).trim()
      if(currentHead!==expCommit) {
        fail(`主分支当前 HEAD (${currentHead}) 与 expected_commit (${expCommit}) 不一致，已拒绝推送`,409,'commit_mismatch')
      }

      let mainBranch='main'
      try {mainBranch=(await gitAsync(repo,'rev-parse','--abbrev-ref','HEAD')).trim() || 'main'} catch {}
      if(!mainBranch || mainBranch==='HEAD') {
        fail('主仓库处于分离 HEAD 状态，无法推送',409,'detached_head')
      }

      let remoteUrl=''
      try {remoteUrl=(await gitAsync(repo,'remote','get-url','origin')).trim()} catch {}
      if(!remoteUrl) {
        fail('主仓库未配置 origin 远端，无法推送',409,'no_remote_origin')
      }

      // 1. Execute explicit git push origin <mainBranch>
      const activeExec=typeof execRunner==='function' ? execRunner : this.execRunner
      try {
        if(activeExec) {
          await activeExec('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',repo,'push','origin',mainBranch],{cwd:repo,timeout:45000})
        } else {
          await gitAsync(repo,'push','origin',mainBranch)
        }
      } catch(err) {
        const msg=String(err?.stderr || err?.message || 'git push 失败').replace(/\s+/g,' ').trim().slice(0,240)
        fail(`推送 origin/${mainBranch} 失败：${msg}`,502,'git_push_failed')
      }

      // 2. When mode === 'push_and_package', run build/package & local app replacement
      let packaged=false
      let packageResult=null
      if(pushMode==='push_and_package') {
        const wsDir=this._workspaceForSession(row)
        fs.mkdirSync(wsDir,{recursive:true,mode:0o700})
        const activePkgRunner=typeof packageRunner==='function' ? packageRunner : this.packageRunner
        let rawPkgResult=null
        if(activePkgRunner) {
          rawPkgResult=await activePkgRunner({
            session:hydrateSessionRow(row),
            repoPath:repo,
            workspaceDir:wsDir,
            commit:expCommit,
            branch:mainBranch,
            actor
          })
        } else {
          rawPkgResult=await this.selfIterate.runProjectBuildAndPackage({
            targetDir:repo,
            workspaceDir:wsDir,
            forceBuild:true,
            allowSystemAppReplace:true,
            ...(activeExec ? {execRunner:activeExec} : {})
          })
          if(row.task_id && Array.isArray(rawPkgResult?.packaged) && rawPkgResult.packaged.length) {
            try {
              this.selfIterate.registerPackagedDeliverables?.(this.ledger,this.dispatcher,this.root,row.task_id,rawPkgResult.packaged)
            } catch {}
          }
        }
        packageResult=normalizePackageResult(rawPkgResult)
        packaged=Boolean(packageResult?.ok)
      }

      // 3. Persist state='pushed', pushed_at
      const ts=now()
      this.ledger.tx(()=>{
        this.ledger.db.prepare(`
          UPDATE pty_sessions
          SET state='pushed', pushed_at=?, updated_at=?
          WHERE id=?
        `).run(ts,ts,id)
        if(row.task_id) {
          try {
            const detail=`origin/${mainBranch} @ ${expCommit.slice(0,8)} · mode=${pushMode}${packaged ? ' · 已完成打包替换' : ''}`
            this.ledger.event(row.task_id,actor,'已推送',detail)
          } catch {}
        }
      })

      this._runtimeKeyEnv.delete(id)
      if(row.key_id) {
        try {await this._revokeMagpieKey(row.key_id)} catch {}
      }

      const response={
        contract_version:HUB_CONTRACT_VERSION,
        ok:true,
        session_id:id,
        state:'pushed',
        commit:expCommit,
        mode:pushMode,
        pushed_at:ts,
        packaged,
        package_result:packageResult,
        already_pushed:false
      }
      this._publish('session.pushed',{
        session_id:id,
        task_id:row.task_id ?? null,
        commit:expCommit,
        mode:pushMode,
        pushed_at:ts,
        packaged
      })
      return response
    })
  }

  /**
   * CLI-aware on-demand Seatbelt toggle (P1-09):
   * 1. Consolidates uncommitted changes in Worktree (zero silent code loss!)
   * 2. Gracefully stops the old PTY process
   * 3. Preserves the exact same Worktree & respawns PTY with the new sandbox configuration
   * 4. Broadcasts `session.updated`
   */
  async toggleSandbox(id,{
    enabled,
    allowNetwork=undefined,
    allow_network=undefined,
    sandboxMode=null,
    sandbox_mode=null,
    actor='admin'
  }={}) {
    if(!this.ptyClient || typeof this.ptyClient.createSession!=='function') {
      fail('pty-daemon 客户端未就绪，无法切换沙箱并重拉会话',503,'pty_client_unavailable')
    }
    const row=this._getRow(id)
    if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')
    if(row.state==='pushed') {
      fail('已完成推送的会话不可切换沙箱重拉',409,'session_already_pushed')
    }

    const wantEnabled=Boolean(enabled)
    const explicitMode=sandbox_mode ?? sandboxMode
    const explicitAllowNet=allow_network !== undefined ? allow_network : allowNetwork
    const isCodexLike=CODEX_LIKE_CLIS.has(String(row.cli || '').toLowerCase())

    let nextSandboxMode='off'
    let nextAllowNetwork=true
    if(wantEnabled) {
      nextAllowNetwork=explicitAllowNet===true ? true : false
      if(explicitMode) {
        nextSandboxMode=normalizeSandboxMode(explicitMode)
      } else {
        // Default for codex/dot: Codex native workspace-write (zero nested sandbox_apply);
        // callers can explicitly pass sandboxMode: 'seatbelt' for outer offline Seatbelt + inner bypass.
        nextSandboxMode=isCodexLike ? 'codex_native' : 'seatbelt'
      }
    } else {
      nextSandboxMode='off'
      nextAllowNetwork=explicitAllowNet!==undefined ? Boolean(explicitAllowNet) : true
    }

    // 1. Consolidate uncommitted worktree edits BEFORE stopping old PTY (zero silent code loss)
    const preConsolidated=await this._consolidateSessionWorktree(row,{reason:'toggle-sandbox',actor})

    // 2. Gracefully stop old PTY process
    await this._terminateSessionPty(id,row,{graceful:true})

    // Catch any final flushed writes from dying process before respawning
    await this._consolidateSessionWorktree(row,{reason:'toggle-sandbox-post',actor})

    // 3. Rebuild CLI-aware launch spec preserving the exact same Worktree & workspace
    const stored=parseStoredCommandMeta(row.command_json)
    const workspaceDir=this._workspaceForSession(row)
    fs.mkdirSync(workspaceDir,{recursive:true,mode:0o700})
    const effectiveCwd=row.worktree_path && fs.existsSync(row.worktree_path)
      ? row.worktree_path
      : (stored.cwd && fs.existsSync(stored.cwd) ? stored.cwd : workspaceDir)

    const launchSpec=buildInteractiveLaunchSpec({
      cli:row.cli,
      command:stored.command,
      args:stored.args,
      workspace:workspaceDir,
      worktreePath:row.worktree_path || effectiveCwd,
      repoPath:row.repo_path,
      sandboxMode:nextSandboxMode,
      allowNetwork:nextAllowNetwork,
      readOnlyPaths:stored.read_only_paths,
      allowLocalServer:stored.allow_local_server,
      allowHeadlessBrowser:stored.allow_headless_browser
    })

    const keyEnv=this._runtimeKeyEnv.get(id) || {}
    const mergedEnv={
      ...sanitizeCallerEnv(stored.env),
      ...launchSpec.env,
      ...keyEnv,
      ...(row.task_id ? {AGENT_CONSOLE_TASK_ID:row.task_id} : {}),
      AGENT_CONSOLE_SESSION_ID:id
    }

    const daemonRes=await this.ptyClient.createSession({
      id,
      command:launchSpec.command,
      args:launchSpec.args,
      cwd:effectiveCwd,
      env:mergedEnv,
      cols:row.cols,
      rows:row.rows,
      scrollbackBytes:row.scrollback_bytes || DEFAULT_SCROLLBACK_BYTES
    })

    const ts=now()
    const newPid=daemonRes?.pid==null ? null : Number(daemonRes.pid)
    const newCursor=Number.isFinite(Number(daemonRes?.cursor)) ? Number(daemonRes.cursor) : Number(row.cursor || 0)

    this.ledger.tx(()=>{
      this.ledger.db.prepare(`
        UPDATE pty_sessions
        SET sandbox_mode=?, allow_network=?, state='running', semantic_state='running',
            pid=?, cursor=?, exit_code=NULL, updated_at=?
        WHERE id=?
      `).run(
        launchSpec.sandbox_mode,
        nextAllowNetwork ? 1 : 0,
        newPid,
        newCursor,
        ts,
        id
      )
      if(row.task_id) {
        try {
          this.ledger.event(
            row.task_id,
            actor,
            '切换沙箱',
            `sandbox=${launchSpec.sandbox_mode} allow_network=${nextAllowNetwork} (保留 Worktree 重拉 PTY${preConsolidated.consolidated ? ` · 已固化 ${preConsolidated.count} 项改动` : ''})`
          )
        } catch {}
      }
    })

    const session=this.getSession(id)
    this._publishSessionUpdated(session,'sandbox_toggled')

    return {
      contract_version:HUB_CONTRACT_VERSION,
      ok:true,
      session,
      effective_sandbox:launchSpec.effective_sandbox,
      restarted:true,
      worktree_preserved:Boolean(row.worktree_path && fs.existsSync(row.worktree_path))
    }
  }

  /**
   * On-demand read-only `codex-review` trigger (P1-09).
   * Never modifies any file inside the session Worktree.
   */
  async triggerReview(id,{checks='交互式 PTY 会话按需只读二审',actor='admin',reviewRunner=null}={}) {
    const row=this._getRow(id)
    if(!row) fail('找不到指定的 PTY 会话',404,'session_not_found')
    if(!row.worktree_path || !fs.existsSync(row.worktree_path)) {
      fail('当前会话没有可审查的 Git Worktree',409,'review_no_worktree')
    }

    const activeReviewRunner=typeof reviewRunner==='function' ? reviewRunner : this.reviewRunner
    const wsDir=this._workspaceForSession(row)

    if(activeReviewRunner) {
      const reviewInfo=row.task_id
        ? reviewWorktree({id:row.task_id,repository:row.repo_path,worktree_path:row.worktree_path},wsDir,{includePatch:true})
        : null
      const result=await activeReviewRunner({
        session:hydrateSessionRow(row),
        worktreePath:row.worktree_path,
        repoPath:row.repo_path,
        reviewInfo,
        checks,
        actor,
        readonly:true
      })
      if(row.task_id) {
        try {
          this.ledger.tx(()=>this.ledger.event(row.task_id,actor,'只读二审',`按需触发 codex-review (${result?.status || 'triggered'})`))
        } catch {}
      }
      const session=this.getSession(id)
      this._publishSessionUpdated(session,'review_triggered')
      return {
        contract_version:HUB_CONTRACT_VERSION,
        ok:true,
        session_id:id,
        task_id:row.task_id,
        readonly:true,
        review_job_id:result?.review_job_id || result?.job_id || null,
        status:result?.status || 'launched',
        result
      }
    }

    let collaboration=this.dispatcher?.collaboration || null
    if(!collaboration && this.dispatcher) {
      collaboration=new Collaboration(this.ledger,this.dispatcher,this.cfg)
    }
    if(!collaboration || !row.task_id) {
      fail('只读审查协作服务未配置，无法发起 codex-review',503,'review_service_unavailable')
    }

    const task=this.ledger.task(row.task_id)
    const existingOpt=collaboration.option(row.task_id)
    if(!existingOpt?.review) {
      collaboration.configure(row.task_id,{
        blind:Boolean(existingOpt?.blind),
        review:true
      })
    }
    if(['待拆解','已分派'].includes(task.status)) {
      this.ledger.tx(()=>{
        this.ledger.db.prepare("UPDATE tasks SET status='待验收', updated_at=? WHERE id=?").run(now(),row.task_id)
        this.ledger.event(row.task_id,actor,'待验收','按需发起只读 codex-review 二审')
      })
    }

    const launched=collaboration.launch(row.task_id,'review',checks)
    const reviewJob=launched.jobs?.filter(j=>j.kind==='review').at(-1) || null
    const outcome=launched.outcomes?.[0] || null

    const session=this.getSession(id)
    this._publishSessionUpdated(session,'review_triggered')

    return {
      contract_version:HUB_CONTRACT_VERSION,
      ok:true,
      session_id:id,
      task_id:row.task_id,
      readonly:true,
      review_job_id:reviewJob?.id || outcome?.id || null,
      status:outcome?.status || reviewJob?.status || 'launched',
      collaboration:launched
    }
  }
}
