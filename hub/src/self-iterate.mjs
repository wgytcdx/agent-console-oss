import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {deflateRawSync,crc32 as zlibCrc32} from 'node:zlib'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {fail,now,root as defaultHubRoot} from './config.mjs'
import {redact} from './dispatch.mjs'
import {isIgnoredArtifactPath} from './ledger.mjs'
import {withRepoLock} from './repo-lock.mjs'

const execFileAsync=promisify(execFile)
const dashboardDir=fileURLToPath(new URL('./dashboard/',import.meta.url))
function resolveNode22Executable() {
  const curMajor=Number(String(process.versions?.node || '').split('.')[0]) || 0
  if(curMajor>=22 && fs.existsSync(process.execPath)) return process.execPath
  const nvmDir=path.join(os.homedir(),'.nvm','versions','node')
  try {
    if(fs.existsSync(nvmDir)) {
      const vers=fs.readdirSync(nvmDir)
        .filter(n=>/^v2[2-9]\./.test(n))
        .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
      for(const v of vers) {
        const cand=path.join(nvmDir,v,'bin','node')
        if(fs.existsSync(cand)) return cand
      }
    }
  } catch {}
  for(const cand of ['/opt/homebrew/opt/node@22/bin/node','/opt/homebrew/bin/node','/usr/local/bin/node']) {
    if(fs.existsSync(cand)) return cand
  }
  return process.execPath
}
const node22Bin=resolveNode22Executable()

let assetCache={sig:'',hash:'',checkedAt:0,dir:''}

export function computeAssetHash(dir=dashboardDir) {
  try {
    const nowMs=Date.now()
    if(assetCache.hash && assetCache.dir===dir && nowMs-assetCache.checkedAt<500) {
      return assetCache.hash
    }
    const names=['dashboard.html','dashboard.css','dashboard.js','favicon.svg','theme-runtime.css']
    const iconsDir=path.join(dir,'icons')
    if(fs.existsSync(iconsDir)) {
      for(const f of fs.readdirSync(iconsDir).filter(n=>n.endsWith('.png')).sort()) {
        names.push(path.join('icons',f))
      }
    }
    const themesDir=path.join(dir,'themes')
    if(fs.existsSync(themesDir)) {
      for(const v of fs.readdirSync(themesDir).sort()) {
        const vDir=path.join(themesDir,v)
        if(!fs.statSync(vDir).isDirectory()) continue
        for(const f of fs.readdirSync(vDir).sort()) names.push(path.join('themes',v,f))
      }
    }
    const stats=names.map(n=>{
      const p=path.join(dir,n)
      const st=fs.statSync(p)
      return {p,mtime:st.mtimeMs,size:st.size}
    })
    const sig=stats.map(s=>`${s.mtime}:${s.size}`).join('|')
    if(assetCache.sig===sig && assetCache.hash) {
      assetCache.checkedAt=nowMs
      assetCache.dir=dir
      return assetCache.hash
    }
    const h=createHash('sha256')
    for(const s of stats) h.update(fs.readFileSync(s.p))
    const hash=h.digest('hex').slice(0,12)
    assetCache={sig,hash,checkedAt:nowMs,dir}
    return hash
  } catch {
    return 'unknown'
  }
}

const headCache=new Map()

export function currentRepoHead(repoDir) {
  try {
    const nowMs=Date.now()
    const dotGit=path.join(repoDir,'.git')
    if(!fs.existsSync(dotGit)) {
      const neg=headCache.get(repoDir)
      if(neg && neg.sig==='no-git' && nowMs-neg.at<15000) return null
      if(headCache.size>=64) headCache.delete(headCache.keys().next().value)
      headCache.set(repoDir,{sig:'no-git',at:nowMs,head:null})
      return null
    }
    const gitHeadFile=path.join(dotGit,'HEAD')
    let sig=''
    if(fs.existsSync(gitHeadFile)) {
      const hStat=fs.statSync(gitHeadFile)
      const headTxt=fs.readFileSync(gitHeadFile,'utf8').trim()
      let refMtime=0
      if(headTxt.startsWith('ref: ')) {
        const refPath=path.join(dotGit,headTxt.slice(5))
        if(fs.existsSync(refPath)) refMtime=fs.statSync(refPath).mtimeMs
      }
      const packedPath=path.join(dotGit,'packed-refs')
      const packedMtime=fs.existsSync(packedPath) ? fs.statSync(packedPath).mtimeMs : 0
      sig=`${hStat.mtimeMs}:${refMtime}:${packedMtime}`
      const hit=headCache.get(repoDir)
      if(hit && hit.sig===sig) return hit.head
    }
    const head=execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',repoDir,'rev-parse','--short','HEAD'],
      {encoding:'utf8',timeout:3000,stdio:['ignore','pipe','ignore']}).trim()
    if(sig) {
      if(headCache.size>=64 && !headCache.has(repoDir)) headCache.delete(headCache.keys().next().value)
      headCache.set(repoDir,{sig,at:nowMs,head})
    }
    return head
  } catch {
    return null
  }
}

export function classifyLandedFiles(files=[]) {
  if(!files.length) return 'none'
  const norm=files.map(f=>String(f).replace(/^repository\//,''))
  const backendTouched=norm.some(f=>
    (f.startsWith('hub/src/') && !f.startsWith('hub/src/dashboard/')) ||
    f.startsWith('hub/migrations/') || f==='hub/package.json'
  )
  if(backendTouched) return 'drain_restart'
  const frontendTouched=norm.some(f=>f.startsWith('hub/src/dashboard/'))
  if(frontendTouched) return 'hot_assets'
  return 'hot_config'
}

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',cwd,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']})
}

export function resolveJavaHome() {
  const envJava=process.env.JAVA_HOME
  if(envJava && fs.existsSync(path.join(envJava,'bin','java'))) return envJava
  const toolsDir=path.join(os.homedir(),'tools')
  if(fs.existsSync(toolsDir)) {
    try {
      const jdks=fs.readdirSync(toolsDir)
        .filter(n=>/^jdk-/i.test(n))
        .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
      for(const j of jdks) {
        for(const cand of [path.join(toolsDir,j,'Contents','Home'),path.join(toolsDir,j)]) {
          if(fs.existsSync(path.join(cand,'bin','java'))) return cand
        }
      }
    } catch {}
  }
  if(fs.existsSync('/usr/libexec/java_home')) {
    try {
      const out=execFileSync('/usr/libexec/java_home',{encoding:'utf8',timeout:2500,stdio:['ignore','pipe','ignore']}).trim()
      if(out && fs.existsSync(path.join(out,'bin','java'))) return out
    } catch {}
  }
  return null
}

export function resolveAndroidSdk() {
  for(const cand of [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(),'Library','Android','sdk'),
    path.resolve(dashboardDir,'../../../android/.toolchain/sdk')
  ]) {
    if(cand && fs.existsSync(cand)) return cand
  }
  return null
}

export function buildReleaseEnv(extra={}) {
  const env={...process.env,CI:'1',GIT_TERMINAL_PROMPT:'0',...extra}
  delete env.NODE_TEST_CONTEXT
  const javaHome=resolveJavaHome()
  if(javaHome) env.JAVA_HOME=javaHome
  const androidSdk=resolveAndroidSdk()
  if(androidSdk) {
    env.ANDROID_HOME=androidSdk
    env.ANDROID_SDK_ROOT=androidSdk
  }
  const bins=[
    path.dirname(fs.existsSync(node22Bin)?node22Bin:process.execPath),
    javaHome ? path.join(javaHome,'bin') : null,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(),'Library','pnpm'),
    path.join(os.homedir(),'.cargo','bin'),
    env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin'
  ].filter(Boolean)
  env.PATH=[...new Set(bins.join(':').split(':').filter(Boolean))].join(':')
  return env
}

export function detectProjectReleaseKind(targetDir) {
  if(!targetDir || !fs.existsSync(targetDir)) return 'none'
  if(fs.existsSync(path.join(targetDir,'hub','src','server.mjs')) && fs.existsSync(path.join(targetDir,'android','gradlew'))) {
    return 'agent_console'
  }
  if(fs.existsSync(path.join(targetDir,'Tools','build.sh')) && fs.existsSync(path.join(targetDir,'Package.swift'))) {
    return 'macos_app_script'
  }
  if(fs.existsSync(path.join(targetDir,'gradlew')) || fs.existsSync(path.join(targetDir,'android','gradlew'))) {
    return 'android_gradle'
  }
  let topEntries=[]
  try {topEntries=fs.readdirSync(targetDir,{withFileTypes:true})} catch {}
  if(topEntries.some(e=>e.isFile() && /\.(?:sln|csproj|iss|nsi)$/i.test(e.name)) ||
     fs.existsSync(path.join(targetDir,'src-tauri','tauri.conf.json')) ||
     fs.existsSync(path.join(targetDir,'electron-builder.json')) ||
     fs.existsSync(path.join(targetDir,'electron-builder.yml'))) {
    return 'windows_desktop'
  }
  if(fs.existsSync(path.join(targetDir,'package.json'))) {
    try {
      const pkg=JSON.parse(fs.readFileSync(path.join(targetDir,'package.json'),'utf8'))
      const deps={...(pkg.dependencies || {}),...(pkg.devDependencies || {})}
      if(deps['electron-builder'] || deps['@tauri-apps/cli'] || deps['@electron-forge/cli']) {
        return 'windows_desktop'
      }
    } catch {}
    return 'node_package'
  }
  if(topEntries.some(e=>e.isDirectory() && /\.(?:xcodeproj|xcworkspace)$/i.test(e.name))) {
    return 'macos_app'
  }
  if(fs.existsSync(path.join(targetDir,'Package.swift'))) {
    return 'swift_package'
  }
  if(fs.existsSync(path.join(targetDir,'Cargo.toml'))) {
    return 'cargo_rust'
  }
  if(fs.existsSync(path.join(targetDir,'go.mod'))) {
    return 'go_module'
  }
  if(fs.existsSync(path.join(targetDir,'.git'))) {
    return 'git_static'
  }
  return 'plain'
}

export function summarizeTestGateFailure(stdout='',stderr='',fallback='') {
  const raw=String([stdout,stderr,fallback].filter(Boolean).join('\n'))
    .replace(/\x1b\[[0-9;]*[a-z]/gi,'')
    .replace(/\r\n/g,'\n')
    .replace(/\r/g,'\n')
  const lines=raw.split('\n')

  const totalM=raw.match(/(?:#|ℹ)\s*tests\s+(\d+)/)
  const passM=raw.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
  const failM=raw.match(/(?:#|ℹ)\s*fail\s+(\d+)/)

  const failures=[]
  for(let i=0;i<lines.length;i++) {
    const ln=lines[i].trim()
    const tapFail=ln.match(/^not ok\s+(\d+)\s*-\s*(.+)$/)
    if(tapFail) {
      const num=tapFail[1], name=tapFail[2].trim()
      let loc='', errLine=''
      for(let j=i+1;j<Math.min(lines.length,i+32);j++) {
        const sub=lines[j]
        const sTrim=sub.trim()
        if(/^(?:ok|not ok)\s+\d+\s*-/.test(sTrim) || sTrim==='...') break
        const locM=sTrim.match(/^location:\s*['"]?([^'"]+)['"]?$/)
        if(locM) {
          const p=locM[1].replace(/^.*\/(?:repository|agent-console)\//,'')
          loc=p
        }
        const inlineErr=sTrim.match(/^error:\s*(?!\|-)(.+)$/)
        if(inlineErr && !errLine) errLine=inlineErr[1].replace(/^['"]|['"]$/g,'').trim()
        if(sTrim==='error: |-') {
          for(let k=j+1;k<Math.min(lines.length,j+10);k++) {
            const eCand=lines[k].trim()
            if(!eCand || eCand.startsWith('+') || eCand.startsWith('-') || eCand.startsWith('at ')) continue
            errLine=eCand
            break
          }
        }
      }
      failures.push({num,name,loc,reason:errLine})
      continue
    }
    const specFail=ln.match(/^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/)
    if(specFail) {
      const name=specFail[1].trim()
      if(!failures.some(f=>f.name===name)) {
        let reason=''
        for(let j=i+1;j<Math.min(lines.length,i+12);j++) {
          const eCand=lines[j].trim()
          if(!eCand || eCand.startsWith('✖') || eCand.startsWith('✔') || eCand.startsWith('ℹ')) break
          if(/Error|Assertion|expected|actual|未完成|失败|超时|SIG/i.test(eCand)) {reason=eCand; break}
        }
        failures.push({num:null,name,loc:'',reason})
      }
    }
  }

  const outLines=[]
  if(totalM || failM) {
    outLines.push(`统计：共 ${totalM?.[1] || '?'} 项 · 通过 ${passM?.[1] || '0'} 项 · 失败 ${failM?.[1] || failures.length || 1} 项`)
  }
  if(failures.length) {
    for(const f of failures.slice(0,5)) {
      const head=`• 失败用例${f.num ? ' #'+f.num : ''}：${f.name}`
      const meta=[f.loc ? `位置 ${f.loc}` : '', f.reason ? `原因：${f.reason.slice(0,200)}` : ''].filter(Boolean).join(' ｜ ')
      outLines.push(meta ? `${head}\n  ${meta}` : head)
    }
    if(failures.length>5) outLines.push(`• 另有 ${failures.length-5} 项失败用例已折叠`)
    return outLines.join('\n')
  }

  const meaningful=lines
    .map(l=>l.trim())
    .filter(l=>l && !/^(?:ok\s+\d+|#\s*Subtest:|---|duration_ms:|type:\s*'test'|\.\.\.|1\.\.\d+|#\s*(?:tests|suites|pass|cancelled|skipped|todo)\b)/i.test(l))
  if(meaningful.length) {
    outLines.push(...meaningful.slice(-8).map(l=>l.slice(0,220)))
    return outLines.join('\n')
  }
  return outLines.join('\n') || raw.trim().slice(-400) || '单测执行返回非零退出码'
}

function resolveParentRepoFromWorktree(worktreePath,explicitRepoDir=null) {
  if(explicitRepoDir && fs.existsSync(explicitRepoDir)) {
    try {return fs.realpathSync(explicitRepoDir)} catch {}
  }
  try {
    const dotGit=path.join(worktreePath,'.git')
    if(fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
      const m=fs.readFileSync(dotGit,'utf8').trim().match(/^gitdir:\s*(.+)$/i)
      if(m) {
        const wtGit=fs.realpathSync(path.resolve(worktreePath,m[1].trim()))
        if(path.basename(path.dirname(wtGit))==='worktrees') {
          const commonGit=path.resolve(wtGit,'../..')
          const candidateRepo=path.dirname(commonGit)
          if(path.basename(commonGit)==='.git' && fs.existsSync(candidateRepo)) {
            return fs.realpathSync(candidateRepo)
          }
        }
      }
    }
  } catch {}
  return null
}

function sameDependencyManifests(dirA,dirB) {
  try {
    const readJson=p=>JSON.parse(fs.readFileSync(p,'utf8'))
    const pkgA=readJson(path.join(dirA,'package.json'))
    const pkgB=readJson(path.join(dirB,'package.json'))
    for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies']) {
      if(JSON.stringify(pkgA?.[field] || {})!==JSON.stringify(pkgB?.[field] || {})) return false
    }
    for(const lock of ['package-lock.json','pnpm-lock.yaml','yarn.lock']) {
      const a=path.join(dirA,lock), b=path.join(dirB,lock)
      const exA=fs.existsSync(a), exB=fs.existsSync(b)
      if(exA!==exB) return false
      if(exA && !fs.readFileSync(a).equals(fs.readFileSync(b))) return false
    }
    return true
  } catch {
    return false
  }
}

function detectNodePackageManager(dir,platform=process.platform) {
  const isWin=platform==='win32'
  if(fs.existsSync(path.join(dir,'pnpm-lock.yaml'))) return {name:'pnpm',bin:isWin?'pnpm.cmd':'pnpm'}
  if(fs.existsSync(path.join(dir,'yarn.lock'))) return {name:'yarn',bin:isWin?'yarn.cmd':'yarn'}
  return {name:'npm',bin:isWin?'npm.cmd':'npm'}
}

function removeDirectoryLink(linkPath) {
  try {
    const st=fs.lstatSync(linkPath,{throwIfNoEntry:false})
    if(!st?.isSymbolicLink()) return
    try {fs.unlinkSync(linkPath)} catch {fs.rmdirSync(linkPath)}
  } catch {}
}

export function evacuateWorktreeDeliverables(ledger,dispatcher,task,wt) {
  if(!wt || path.basename(wt)!=='repository') return []
  const wsDir=path.dirname(wt)
  if(!fs.existsSync(wsDir)) return []
  const moved=[]

  // Move untracked task-workspace outputs/ placed inside <workspace>/repository/outputs/ back to <workspace>/outputs/
  const wtOutputs=path.join(wt,'outputs')
  const outStat=fs.lstatSync(wtOutputs,{throwIfNoEntry:false})
  if(outStat && !outStat.isSymbolicLink() && outStat.isDirectory()) {
    let trackedInOutputs=''
    try {trackedInOutputs=git(wt,'ls-files','--','outputs').trim()} catch {}
    if(!trackedInOutputs) {
      const wsOutputs=path.join(wsDir,'outputs')
      fs.mkdirSync(wsOutputs,{recursive:true,mode:0o700})
      const copyWalk=(srcCur,relPrefix)=>{
        for(const entry of fs.readdirSync(srcCur,{withFileTypes:true})) {
          const srcFull=path.join(srcCur,entry.name)
          const relSub=relPrefix ? `${relPrefix}/${entry.name}` : entry.name
          const lst=fs.lstatSync(srcFull,{throwIfNoEntry:false})
          if(!lst || lst.isSymbolicLink()) continue
          const destFull=path.join(wsOutputs,relSub)
          if(lst.isDirectory()) {
            fs.mkdirSync(destFull,{recursive:true,mode:0o700})
            copyWalk(srcFull,relSub)
          } else if(lst.isFile() && lst.nlink===1) {
            fs.mkdirSync(path.dirname(destFull),{recursive:true,mode:0o700})
            if(!fs.existsSync(destFull)) {
              fs.copyFileSync(srcFull,destFull)
              try {fs.chmodSync(destFull,0o600)} catch {}
            }
            moved.push(`outputs/${relSub}`)
          }
        }
      }
      copyWalk(wtOutputs,'')
      fs.rmSync(wtOutputs,{recursive:true,force:true})
    }
  }

  // Clean untracked Hub control files accidentally written into repository root
  for(const ctl of ['TASK.md','PROGRESS.md','REPLY.md','ASK_QUESTION.json','QUESTION_ANSWER.md']) {
    const ctlPath=path.join(wt,ctl)
    const st=fs.lstatSync(ctlPath,{throwIfNoEntry:false})
    if(!st || st.isSymbolicLink() || !st.isFile()) continue
    let tracked=''
    try {tracked=git(wt,'ls-files','--','ctl'===ctl?ctl:ctl).trim()} catch {}
    if(!tracked) {
      const wsCtl=path.join(wsDir,ctl)
      if(!fs.existsSync(wsCtl) && st.nlink===1) {
        try {
          fs.copyFileSync(ctlPath,wsCtl)
          fs.chmodSync(wsCtl,0o600)
        } catch {}
      }
      try {fs.rmSync(ctlPath,{force:true})} catch {}
    }
  }

  if(moved.length && ledger && task?.id) {
    const ts=now()
    ledger.tx(()=>{
      const cur=ledger.task(task.id)
      const rewritten=(cur.artifacts || []).map(a=>
        a.startsWith('repository/outputs/') ? a.slice('repository/'.length) : a
      )
      const merged=[...new Set([...rewritten,...moved])]
        .filter(a=>!isIgnoredArtifactPath(a) && (!a.startsWith('outputs/') || fs.existsSync(path.join(wsDir,a))))
        .sort()
      ledger.db.prepare('UPDATE tasks SET artifacts=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(merged),ts,task.id)
    })
    dispatcher?.manifestCache?.clear?.()
    dispatcher?.settledViewCache?.delete?.(task.id)
  }
  return moved
}

export function runWorktreeTestGate(worktreePath,{repoDir=null}={}) {
  const hubDir=path.join(worktreePath,'hub')
  const testDir=path.join(hubDir,'test')
  if(fs.existsSync(path.join(hubDir,'package.json')) && fs.existsSync(testDir)) {
    const testFiles=fs.readdirSync(testDir).filter(f=>f.endsWith('.test.mjs')).sort().map(f=>path.join('hub','test',f))
    if(!testFiles.length) return {ran:false,passed:true,summary:'未发现测试文件'}
    const nodeExec=fs.existsSync(node22Bin) ? node22Bin : process.execPath
    const cleanEnv=buildReleaseEnv()
    let hubPassSummary='全部'
    try {
      const out=execFileSync(nodeExec,['--test',...testFiles],{
        cwd:worktreePath,
        env:cleanEnv,
        encoding:'utf8',
        timeout:120000,
        maxBuffer:8*1024*1024,
        stdio:['ignore','pipe','pipe']
      })
      const passMatch=out.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
      if(passMatch) hubPassSummary=`${passMatch[1]} 项`
    } catch(e) {
      const summary=summarizeTestGateFailure(e.stdout,e.stderr,e.message)
      fail(`落仓前单测门禁未通过，已阻断合入：\n${summary}`,409,'land_tests_failed')
    }
    return {ran:true,passed:true,summary:`单测门禁通过（${hubPassSummary}通过）`}
  }
  // Support root node --test projects (including Vite/Web projects whose test or test:integration checks dist/)
  const rootPkgFile=path.join(worktreePath,'package.json')
  if(fs.existsSync(rootPkgFile)) {
    let pkg={}
    try {pkg=JSON.parse(fs.readFileSync(rootPkgFile,'utf8'))} catch {}
    const scripts=pkg?.scripts && typeof pkg.scripts==='object' ? pkg.scripts : {}
    const testScript=String(scripts.test || '').trim()
    if(/^node\s+--test\b/.test(testScript)) {
      const cleanEnv=buildReleaseEnv()
      const pm=detectNodePackageManager(worktreePath)
      const wtNodeModules=path.join(worktreePath,'node_modules')
      const hadDistBefore=fs.existsSync(path.join(worktreePath,'dist'))
      let linkedNodeModules=false
      let ranPreBuild=false

      try {
        if(!fs.lstatSync(wtNodeModules,{throwIfNoEntry:false})) {
          const parentRepo=resolveParentRepoFromWorktree(worktreePath,repoDir)
          let wtReal=worktreePath
          try {wtReal=fs.realpathSync(worktreePath)} catch {}
          if(parentRepo && parentRepo!==wtReal && fs.existsSync(path.join(parentRepo,'node_modules')) && sameDependencyManifests(worktreePath,parentRepo)) {
            fs.symlinkSync(path.join(parentRepo,'node_modules'),wtNodeModules,process.platform==='win32'?'junction':'dir')
            linkedNodeModules=true
          } else {
            const hasDeclaredDeps=Object.keys({...(pkg.dependencies || {}),...(pkg.devDependencies || {}),...(pkg.optionalDependencies || {})}).length>0
            if(hasDeclaredDeps && pm.name==='npm' && fs.existsSync(path.join(worktreePath,'package-lock.json'))) {
              try {
                execFileSync(pm.bin,['ci','--prefer-offline','--no-audit','--no-fund'],{
                  cwd:worktreePath,
                  env:cleanEnv,
                  encoding:'utf8',
                  timeout:150000,
                  maxBuffer:8*1024*1024,
                  stdio:['ignore','pipe','pipe']
                })
              } catch {}
            }
          }
        }

        const integrationScript=String(scripts['test:integration'] || '').trim()
        const rawBuild=String(scripts.build || '').trim()
        const canRunBuild=Boolean(rawBuild) && (/^node\s+/.test(rawBuild) || fs.existsSync(wtNodeModules))
        const useIntegration=Boolean(integrationScript) &&
          canRunBuild &&
          !/\bLIVE_TEST\s*=/.test(integrationScript) &&
          /\b(?:build|build:[\w-]+)\b/.test(integrationScript) &&
          /(?:(?:npm|pnpm|yarn)\s+test\b|node\s+--test\b)/.test(integrationScript)

        if(useIntegration) {
          ranPreBuild=true
          const out=execFileSync(pm.bin,['run','test:integration'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:240000,
            maxBuffer:16*1024*1024,
            stdio:['ignore','pipe','pipe']
          })
          const passMatch=out.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 集成构建与单测门禁通过（${passMatch ? passMatch[1]+' 项' : '全部'}通过）`}
        }

        try {
          const out=execFileSync(pm.bin,['test'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:90000,
            maxBuffer:8*1024*1024,
            stdio:['ignore','pipe','pipe']
          })
          const passMatch=out.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 单测门禁通过${passMatch ? `（${passMatch[1]} 项通过）` : ''}`}
        } catch(firstErr) {
          const combinedErr=`${firstErr.stdout || ''}\n${firstErr.stderr || ''}\n${firstErr.message || ''}`
          const missingDist=!hadDistBefore && canRunBuild && /ENOENT[\s\S]*?[\\/]dist[\\/]/i.test(combinedErr)
          if(!missingDist) throw firstErr
          ranPreBuild=true
          execFileSync(pm.bin,['run','build'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:180000,
            maxBuffer:16*1024*1024,
            stdio:['ignore','pipe','pipe']
          })
          if(typeof scripts['build:mock']==='string' && scripts['build:mock'].trim()) {
            execFileSync(pm.bin,['run','build:mock'],{
              cwd:worktreePath,
              env:cleanEnv,
              encoding:'utf8',
              timeout:180000,
              maxBuffer:16*1024*1024,
              stdio:['ignore','pipe','pipe']
            })
          }
          const out=execFileSync(pm.bin,['test'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:90000,
            maxBuffer:8*1024*1024,
            stdio:['ignore','pipe','pipe']
          })
          const passMatch=out.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 前置构建与单测门禁通过${passMatch ? `（${passMatch[1]} 项通过）` : ''}`}
        }
      } catch(e) {
        if(e.status && e.code==='land_tests_failed') throw e
        const summary=summarizeTestGateFailure(e.stdout,e.stderr,e.message)
        fail(`落仓前单测门禁未通过，已阻断合入：\n${summary}`,409,'land_tests_failed')
      } finally {
        if(linkedNodeModules) removeDirectoryLink(wtNodeModules)
        if(!hadDistBefore && ranPreBuild) {
          try {
            const distPath=path.join(worktreePath,'dist')
            if(fs.existsSync(distPath) && !git(worktreePath,'ls-files','--','dist').trim()) {
              fs.rmSync(distPath,{recursive:true,force:true})
            }
          } catch {}
        }
      }
    }
  }
  return {ran:false,passed:true,summary:'无内置单测门禁，直接进入合入构建'}
}

const uiSmokeScript=fileURLToPath(new URL('../scripts/ui-smoke.mjs',import.meta.url))

function runWorktreeUiSmoke(dashboardDir) {
  const candidateScript=path.resolve(dashboardDir,'../../scripts/ui-smoke.mjs')
  const script=fs.existsSync(candidateScript) ? candidateScript : uiSmokeScript
  try {
    return JSON.parse(execFileSync(process.execPath,[script,'--dashboard-dir',dashboardDir],
      {encoding:'utf8',timeout:23000,stdio:['ignore','pipe','pipe']}).trim())
  } catch(error) {
    try {
      const result=JSON.parse(error.stdout)
      if(result.passed===false && !result.skipped) return result
    } catch {}
    return {ran:false,skipped:false,passed:false,errors:['页面实测进程异常退出']}
  }
}

export function landTaskWorktree(ledger,dispatcher,taskId,{actor='hub',runTests=true,uiSmokeRunner=runWorktreeUiSmoke}={}) {
  const task=ledger.task(taskId)
  if(task.status!=='已通过') fail('仅允许将「已通过」任务的隔离分支合入主仓库',409,'land_not_approved')
  if(!task.worktree_path || !task.repository || !fs.existsSync(task.worktree_path)) {
    fail('当前任务不存在可合入的 Git Worktree',409,'land_no_worktree')
  }
  const repo=fs.realpathSync(task.repository)
  const wt=fs.realpathSync(task.worktree_path)
  const branch='agent-task/'+task.id

  // Evacuate untracked task-workspace outputs/ or Hub control files placed inside <workspace>/repository/ before staging
  evacuateWorktreeDeliverables(ledger,dispatcher,task,wt)

  const repoHead=git(repo,'rev-parse','HEAD').trim()
  const base=git(wt,'merge-base','HEAD',repoHead).trim()
  const changedFiles=[...new Set([
    ...git(wt,'diff','--name-only','-z',base).split('\0'),
    ...git(wt,'ls-files','--others','--exclude-standard','-z').split('\0')
  ].filter(Boolean))].sort()
  if(!changedFiles.length) {
    try {git(repo,'worktree','remove','--force',wt)} catch {}
    try {git(repo,'branch','-d',branch)} catch {}
    ledger.tx(()=>{
      ledger.db.prepare('UPDATE tasks SET worktree_path=NULL,updated_at=? WHERE id=?').run(now(),task.id)
    })
    return {landed:false,mode:'none',changed_files:[],commit:currentRepoHead(repo)}
  }

  // 1. Run pre-land automated test suite inside the isolated worktree
  const gate=runTests ? runWorktreeTestGate(wt,{repoDir:repo,changedFiles}) : {ran:false,passed:true,summary:'已跳过测试门禁'}

  // 2. Ensure main repo has no conflicting uncommitted modifications on tracked files
  const mainDirty=git(repo,'status','--porcelain','--untracked-files=no').trim()
  if(mainDirty) {
    fail('主仓库当前存在未提交的受控文件改动，请先提交或清理后再执行合入',409,'land_repo_dirty')
  }

  // 3. Commit any uncommitted edits inside the task worktree onto agent-task/<id>
  const wtStatus=git(wt,'status','--porcelain').trim()
  if(wtStatus) {
    git(wt,'add','-A')
    const cleanTitle=String(task.title || '完成任务交付').replace(/\s+/g,' ').trim().slice(0,72)
    git(wt,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
      'commit','-m',`feat(console): ${cleanTitle} (#${task.id.slice(0,8)})`)
  }

  let uiSmoke=null
  if(detectProjectReleaseKind(repo)==='agent_console' && changedFiles.some(file=>file.startsWith('hub/src/dashboard/'))) {
    const candidate=git(wt,'rev-parse','HEAD').trim()
    uiSmoke={...uiSmokeRunner(path.join(wt,'hub','src','dashboard')),candidate}
    if(!uiSmoke.passed && !uiSmoke.skipped) {
      const summary=redact((uiSmoke.errors || []).join('\n'),dispatcher?.cfg).slice(0,2400) || '页面实测未完成'
      uiSmoke.errors=[summary]
      patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'test',ui_smoke:uiSmoke,error:summary})
      ledger.tx(()=>ledger.event(taskId,actor,'落仓待处理',summary))
      fail('落仓前页面实测未通过，已阻断合入：\n'+summary,409,'land_ui_smoke_failed')
    }
    if(git(wt,'rev-parse','HEAD').trim()!==candidate || git(wt,'status','--porcelain').trim() ||
      git(repo,'rev-parse','HEAD').trim()!==repoHead || git(repo,'status','--porcelain','--untracked-files=no').trim()) {
      fail('页面实测期间候选或主仓发生变化，请重新执行合入',409,'land_candidate_changed')
    }
  }

  // 4. Fast-forward or clean merge into target repo current branch
  try {
    git(repo,'merge','--ff-only',branch)
  } catch {
    try {
      git(repo,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
        'merge','--no-edit',branch)
    } catch(e) {
      try {git(repo,'merge','--abort')} catch {}
      const rawConflict=String((e.stdout || '')+'\n'+(e.stderr || e.message || ''))
      const conflictFiles=[...rawConflict.matchAll(/CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+([^\r\n]+)/gi)].map(m=>m[1].trim())
      const conflictDetail=conflictFiles.length
        ? `\n• 冲突文件（共 ${conflictFiles.length} 个）：${conflictFiles.slice(0,8).join('、')}${conflictFiles.length>8?` 等 ${conflictFiles.length} 项`:''}`
        : '：'+rawConflict.replace(/\s+/g,' ').trim().slice(0,260)
      fail(`合入主分支存在冲突，已自动回滚合并${conflictDetail}`,409,'land_merge_conflict')
    }
  }

  const head=currentRepoHead(repo)
  let targetBranch='main'
  try {targetBranch=git(repo,'rev-parse','--abbrev-ref','HEAD').trim() || 'main'} catch {}
  const mode=classifyLandedFiles(changedFiles)
  const modeLabel=mode==='drain_restart'?'后端排空平滑重启':mode==='hot_assets'?'前端资源免重启热更新':'代码已合入主分支'
  try {git(repo,'worktree','remove','--force',wt)} catch {}
  try {git(repo,'branch','-d',branch)} catch {}
  const ts=now()
  ledger.tx(()=>{
    const cur=ledger.task(task.id)
    const nextSpec={
      ...(cur.spec || {}),
      ...(uiSmoke ? {release:{...cur.spec?.release,ui_smoke:uiSmoke,
        ...(cur.spec?.release?.state==='failed' && cur.spec.release.stage==='test'
          ? {state:'running',stage:'build',error:null} : {})}} : {}),
      last_landed:{
        repo,
        branch:targetBranch,
        commit:head,
        changed_files:changedFiles,
        mode,
        test_gate:gate.summary,
        landed_at:ts,
        ...(uiSmoke ? {ui_smoke:uiSmoke} : {})
      }
    }
    ledger.db.prepare('UPDATE tasks SET worktree_path=NULL,spec_json=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(nextSpec),ts,task.id)
    ledger.event(task.id,actor,'已落仓',`合入 ${path.basename(repo)} (${targetBranch} @ ${head} · ${changedFiles.length} 个文件 · ${gate.summary} · ${modeLabel})`)
  })
  dispatcher?.diffCache?.delete?.(`${task.id}:${task.status_version}`)
  dispatcher?.settledViewCache?.delete?.(task.id)
  return {
    landed:true,
    repo,
    branch:targetBranch,
    commit:head,
    changed_files:changedFiles,
    test_gate:gate.summary,
    mode,
    ...(uiSmoke ? {ui_smoke:uiSmoke} : {})
  }
}

async function defaultExecRunner(cmd,args,opts={}) {
  return execFileAsync(cmd,args,{
    encoding:'utf8',
    maxBuffer:16*1024*1024,
    timeout:opts.timeout ?? 240000,
    cwd:opts.cwd,
    env:opts.env || buildReleaseEnv()
  })
}

async function gitAsync(cwd,...args) {
  const {stdout}=await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-C',cwd,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024})
  return stdout
}

export async function runWorktreeTestGateAsync(worktreePath,{repoDir=null}={}) {
  const hubDir=path.join(worktreePath,'hub')
  const testDir=path.join(hubDir,'test')
  if(fs.existsSync(path.join(hubDir,'package.json')) && fs.existsSync(testDir)) {
    const testFiles=fs.readdirSync(testDir).filter(f=>f.endsWith('.test.mjs')).sort().map(f=>path.join('hub','test',f))
    if(!testFiles.length) return {ran:false,passed:true,summary:'未发现测试文件'}
    const nodeExec=fs.existsSync(node22Bin) ? node22Bin : process.execPath
    const cleanEnv=buildReleaseEnv()
    let hubPassSummary='全部'
    try {
      const {stdout:out}=await execFileAsync(nodeExec,['--test',...testFiles],{
        cwd:worktreePath,
        env:cleanEnv,
        encoding:'utf8',
        timeout:120000,
        maxBuffer:8*1024*1024
      })
      const passMatch=String(out || '').match(/(?:#|ℹ)\s*pass\s+(\d+)/)
      if(passMatch) hubPassSummary=`${passMatch[1]} 项`
    } catch(e) {
      const summary=summarizeTestGateFailure(e.stdout,e.stderr,e.message)
      fail(`落仓前单测门禁未通过，已阻断合入：\n${summary}`,409,'land_tests_failed')
    }
    return {ran:true,passed:true,summary:`单测门禁通过（${hubPassSummary}通过）`}
  }

  const rootPkgFile=path.join(worktreePath,'package.json')
  if(fs.existsSync(rootPkgFile)) {
    let pkg={}
    try {pkg=JSON.parse(fs.readFileSync(rootPkgFile,'utf8'))} catch {}
    const scripts=pkg?.scripts && typeof pkg.scripts==='object' ? pkg.scripts : {}
    const testScript=String(scripts.test || '').trim()
    if(/^node\s+--test\b/.test(testScript)) {
      const cleanEnv=buildReleaseEnv()
      const pm=detectNodePackageManager(worktreePath)
      const wtNodeModules=path.join(worktreePath,'node_modules')
      const hadDistBefore=fs.existsSync(path.join(worktreePath,'dist'))
      let linkedNodeModules=false
      let ranPreBuild=false

      try {
        if(!fs.lstatSync(wtNodeModules,{throwIfNoEntry:false})) {
          const parentRepo=resolveParentRepoFromWorktree(worktreePath,repoDir)
          let wtReal=worktreePath
          try {wtReal=fs.realpathSync(worktreePath)} catch {}
          if(parentRepo && parentRepo!==wtReal && fs.existsSync(path.join(parentRepo,'node_modules')) && sameDependencyManifests(worktreePath,parentRepo)) {
            fs.symlinkSync(path.join(parentRepo,'node_modules'),wtNodeModules,process.platform==='win32'?'junction':'dir')
            linkedNodeModules=true
          } else {
            const hasDeclaredDeps=Object.keys({...(pkg.dependencies || {}),...(pkg.devDependencies || {}),...(pkg.optionalDependencies || {})}).length>0
            if(hasDeclaredDeps && pm.name==='npm' && fs.existsSync(path.join(worktreePath,'package-lock.json'))) {
              try {
                await execFileAsync(pm.bin,['ci','--prefer-offline','--no-audit','--no-fund'],{
                  cwd:worktreePath,
                  env:cleanEnv,
                  encoding:'utf8',
                  timeout:150000,
                  maxBuffer:8*1024*1024
                })
              } catch {}
            }
          }
        }

        const integrationScript=String(scripts['test:integration'] || '').trim()
        const rawBuild=String(scripts.build || '').trim()
        const canRunBuild=Boolean(rawBuild) && (/^node\s+/.test(rawBuild) || fs.existsSync(wtNodeModules))
        const useIntegration=Boolean(integrationScript) &&
          canRunBuild &&
          !/\bLIVE_TEST\s*=/.test(integrationScript) &&
          /\b(?:build|build:[\w-]+)\b/.test(integrationScript) &&
          /(?:(?:npm|pnpm|yarn)\s+test\b|node\s+--test\b)/.test(integrationScript)

        if(useIntegration) {
          ranPreBuild=true
          const {stdout:out}=await execFileAsync(pm.bin,['run','test:integration'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:240000,
            maxBuffer:16*1024*1024
          })
          const passMatch=String(out || '').match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 集成构建与单测门禁通过（${passMatch ? passMatch[1]+' 项' : '全部'}通过）`}
        }

        try {
          const {stdout:out}=await execFileAsync(pm.bin,['test'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:90000,
            maxBuffer:8*1024*1024
          })
          const passMatch=String(out || '').match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 单测门禁通过${passMatch ? `（${passMatch[1]} 项通过）` : ''}`}
        } catch(firstErr) {
          const combinedErr=`${firstErr.stdout || ''}\n${firstErr.stderr || ''}\n${firstErr.message || ''}`
          const missingDist=!hadDistBefore && canRunBuild && /ENOENT[\s\S]*?[\\/]dist[\\/]/i.test(combinedErr)
          if(!missingDist) throw firstErr
          ranPreBuild=true
          await execFileAsync(pm.bin,['run','build'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:180000,
            maxBuffer:16*1024*1024
          })
          if(typeof scripts['build:mock']==='string' && scripts['build:mock'].trim()) {
            await execFileAsync(pm.bin,['run','build:mock'],{
              cwd:worktreePath,
              env:cleanEnv,
              encoding:'utf8',
              timeout:180000,
              maxBuffer:16*1024*1024
            })
          }
          const {stdout:out}=await execFileAsync(pm.bin,['test'],{
            cwd:worktreePath,
            env:cleanEnv,
            encoding:'utf8',
            timeout:90000,
            maxBuffer:8*1024*1024
          })
          const passMatch=String(out || '').match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Node 前置构建与单测门禁通过${passMatch ? `（${passMatch[1]} 项通过）` : ''}`}
        }
      } catch(e) {
        if(e.status && e.code==='land_tests_failed') throw e
        const summary=summarizeTestGateFailure(e.stdout,e.stderr,e.message)
        fail(`落仓前单测门禁未通过，已阻断合入：\n${summary}`,409,'land_tests_failed')
      } finally {
        if(linkedNodeModules) removeDirectoryLink(wtNodeModules)
        if(!hadDistBefore && ranPreBuild) {
          try {
            const distPath=path.join(worktreePath,'dist')
            if(fs.existsSync(distPath) && !(await gitAsync(worktreePath,'ls-files','--','dist')).trim()) {
              fs.rmSync(distPath,{recursive:true,force:true})
            }
          } catch {}
        }
      }
    }
  }
  return {ran:false,passed:true,summary:'无内置单测门禁，直接进入合入构建'}
}

async function runWorktreeUiSmokeAsync(dashboardDir) {
  const candidateScript=path.resolve(dashboardDir,'../../scripts/ui-smoke.mjs')
  const script=fs.existsSync(candidateScript) ? candidateScript : uiSmokeScript
  try {
    const {stdout}=await execFileAsync(process.execPath,[script,'--dashboard-dir',dashboardDir],
      {encoding:'utf8',timeout:23000,maxBuffer:4*1024*1024})
    return JSON.parse(String(stdout || '').trim())
  } catch(error) {
    try {
      const result=JSON.parse(error.stdout)
      if(result.passed===false && !result.skipped) return result
    } catch {}
    return {ran:false,skipped:false,passed:false,errors:['页面实测进程异常退出']}
  }
}

export async function landTaskWorktreeAsync(ledger,dispatcher,taskId,{actor='hub',runTests=true,uiSmokeRunner=runWorktreeUiSmokeAsync}={}) {
  const preTask=ledger.task(taskId)
  if(preTask.status!=='已通过') fail('仅允许将「已通过」任务的隔离分支合入主仓库',409,'land_not_approved')
  if(!preTask.worktree_path || !preTask.repository || !fs.existsSync(preTask.worktree_path)) {
    fail('当前任务不存在可合入的 Git Worktree',409,'land_no_worktree')
  }
  const repoForLock=fs.realpathSync(preTask.repository)
  return withRepoLock(repoForLock,async()=>{
  const task=ledger.task(taskId)
  if(task.status!=='已通过') fail('仅允许将「已通过」任务的隔离分支合入主仓库',409,'land_not_approved')
  if(!task.worktree_path || !task.repository || !fs.existsSync(task.worktree_path)) {
    fail('当前任务不存在可合入的 Git Worktree',409,'land_no_worktree')
  }
  const repo=fs.realpathSync(task.repository)
  const wt=fs.realpathSync(task.worktree_path)
  const branch='agent-task/'+task.id

  evacuateWorktreeDeliverables(ledger,dispatcher,task,wt)

  const repoHead=(await gitAsync(repo,'rev-parse','HEAD')).trim()
  const base=(await gitAsync(wt,'merge-base','HEAD',repoHead)).trim()
  const diffRaw=await gitAsync(wt,'diff','--name-only','-z',base)
  const untrackedRaw=await gitAsync(wt,'ls-files','--others','--exclude-standard','-z')
  const changedFiles=[...new Set([
    ...diffRaw.split('\0'),
    ...untrackedRaw.split('\0')
  ].filter(Boolean))].sort()
  if(!changedFiles.length) {
    try {await gitAsync(repo,'worktree','remove','--force',wt)} catch {}
    try {await gitAsync(repo,'branch','-d',branch)} catch {}
    ledger.tx(()=>{
      ledger.db.prepare('UPDATE tasks SET worktree_path=NULL,updated_at=? WHERE id=?').run(now(),task.id)
    })
    return {landed:false,mode:'none',changed_files:[],commit:currentRepoHead(repo)}
  }

  // 1. Run pre-land automated test suite asynchronously without blocking Hub event loop
  const gate=runTests ? await runWorktreeTestGateAsync(wt,{repoDir:repo,changedFiles}) : {ran:false,passed:true,summary:'已跳过测试门禁'}

  // 2. Ensure main repo has no conflicting uncommitted modifications on tracked files
  const mainDirty=(await gitAsync(repo,'status','--porcelain','--untracked-files=no')).trim()
  if(mainDirty) {
    fail('主仓库当前存在未提交的受控文件改动，请先提交或清理后再执行合入',409,'land_repo_dirty')
  }

  // 3. Commit any uncommitted edits inside the task worktree onto agent-task/<id>
  const wtStatus=(await gitAsync(wt,'status','--porcelain')).trim()
  if(wtStatus) {
    await gitAsync(wt,'add','-A')
    const cleanTitle=String(task.title || '完成任务交付').replace(/\s+/g,' ').trim().slice(0,72)
    await gitAsync(wt,'-c','user.name=Agent Console','-c','user.email=hub@agent-console.local',
      'commit','-m',`feat(console): ${cleanTitle} (#${task.id.slice(0,8)})`)
  }

  let uiSmoke=null
  if(detectProjectReleaseKind(repo)==='agent_console' && changedFiles.some(file=>file.startsWith('hub/src/dashboard/'))) {
    const candidate=(await gitAsync(wt,'rev-parse','HEAD')).trim()
    uiSmoke={...(await uiSmokeRunner(path.join(wt,'hub','src','dashboard'))),candidate}
    if(!uiSmoke.passed && !uiSmoke.skipped) {
      const summary=redact((uiSmoke.errors || []).join('\n'),dispatcher?.cfg).slice(0,2400) || '页面实测未完成'
      uiSmoke.errors=[summary]
      patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'test',ui_smoke:uiSmoke,error:summary})
      ledger.tx(()=>ledger.event(taskId,actor,'落仓待处理',summary))
      fail('落仓前页面实测未通过，已阻断合入：\n'+summary,409,'land_ui_smoke_failed')
    }
    if((await gitAsync(wt,'rev-parse','HEAD')).trim()!==candidate || (await gitAsync(wt,'status','--porcelain')).trim() ||
      (await gitAsync(repo,'rev-parse','HEAD')).trim()!==repoHead || (await gitAsync(repo,'status','--porcelain','--untracked-files=no')).trim()) {
      fail('页面实测期间候选或主仓发生变化，请重新执行合入',409,'land_candidate_changed')
    }
  }

  patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'running',stage:'merge',test_gate:gate.summary,error:null})

  // 4. Fast-forward or clean merge into target repo current branch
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
      const conflictDetail=conflictFiles.length
        ? `\n• 冲突文件（共 ${conflictFiles.length} 个）：${conflictFiles.slice(0,8).join('、')}${conflictFiles.length>8?` 等 ${conflictFiles.length} 项`:''}`
        : '：'+rawConflict.replace(/\s+/g,' ').trim().slice(0,260)
      fail(`合入主分支存在冲突，已自动回滚合并${conflictDetail}`,409,'land_merge_conflict')
    }
  }

  const head=currentRepoHead(repo)
  let targetBranch='main'
  try {targetBranch=(await gitAsync(repo,'rev-parse','--abbrev-ref','HEAD')).trim() || 'main'} catch {}
  const mode=classifyLandedFiles(changedFiles)
  const modeLabel=mode==='drain_restart'?'后端排空平滑重启':mode==='hot_assets'?'前端资源免重启热更新':'代码已合入主分支'
  try {await gitAsync(repo,'worktree','remove','--force',wt)} catch {}
  try {await gitAsync(repo,'branch','-d',branch)} catch {}
  const ts=now()
  ledger.tx(()=>{
    const cur=ledger.task(task.id)
    const nextSpec={
      ...(cur.spec || {}),
      release:{
        ...(cur.spec?.release || {}),
        state:'running',
        stage:'build',
        commit:head,
        branch:targetBranch,
        test_gate:gate.summary,
        error:null,
        updated_at:ts,
        ...(uiSmoke ? {ui_smoke:uiSmoke} : {})
      },
      last_landed:{
        repo,
        branch:targetBranch,
        commit:head,
        changed_files:changedFiles,
        mode,
        test_gate:gate.summary,
        landed_at:ts,
        ...(uiSmoke ? {ui_smoke:uiSmoke} : {})
      }
    }
    ledger.db.prepare('UPDATE tasks SET worktree_path=NULL,spec_json=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(nextSpec),ts,task.id)
    ledger.event(task.id,actor,'已落仓',`合入 ${path.basename(repo)} (${targetBranch} @ ${head} · ${changedFiles.length} 个文件 · ${gate.summary} · ${modeLabel})`)
  })
  dispatcher?.diffCache?.delete?.(`${task.id}:${task.status_version}`)
  dispatcher?.settledViewCache?.delete?.(task.id)
  return {
    landed:true,
    repo,
    branch:targetBranch,
    commit:head,
    changed_files:changedFiles,
    test_gate:gate.summary,
    mode,
    ...(uiSmoke ? {ui_smoke:uiSmoke} : {})
  }
  })
}

function findApkFiles(rootDir,maxDepth=6) {
  const found=[]
  const walk=(dir,depth)=>{
    if(depth>maxDepth || !fs.existsSync(dir)) return
    let entries=[]
    try {entries=fs.readdirSync(dir,{withFileTypes:true})} catch {return}
    for(const e of entries) {
      if(e.name.startsWith('.') || e.name==='node_modules') continue
      const full=path.join(dir,e.name)
      if(e.isDirectory()) {
        walk(full,depth+1)
      } else if(e.isFile() && e.name.endsWith('.apk') && !e.name.endsWith('-androidTest.apk')) {
        if(full.includes(`${path.sep}outputs${path.sep}apk${path.sep}`) || full.includes(`${path.sep}build${path.sep}`)) {
          try {
            const st=fs.statSync(full)
            if(st.size>0) found.push({path:full,name:e.name,mtimeMs:st.mtimeMs,size:st.size})
          } catch {}
        }
      }
    }
  }
  walk(rootDir,0)
  return found.sort((a,b)=>b.mtimeMs-a.mtimeMs)
}

function directorySizeBytes(dir,limitBytes=140*1024*1024) {
  let total=0
  const walk=cur=>{
    if(total>limitBytes || !fs.existsSync(cur)) return
    for(const e of fs.readdirSync(cur,{withFileTypes:true})) {
      if(e.name==='node_modules' || e.name==='.git') continue
      const full=path.join(cur,e.name)
      let st
      try {st=fs.lstatSync(full)} catch {continue}
      if(st.isSymbolicLink()) continue
      if(st.isDirectory()) walk(full)
      else if(st.isFile()) {
        total+=st.size
        if(total>limitBytes) return
      }
    }
  }
  try {walk(dir)} catch {}
  return total
}

function detectMacAppName(repoDir) {
  try {
    const buildSh=fs.readFileSync(path.join(repoDir,'Tools','build.sh'),'utf8')
    const m=buildSh.match(/\/([A-Za-z0-9_-]+)\.app\b/)
    if(m?.[1]) return m[1]
  } catch {}
  try {
    const pkgSwift=fs.readFileSync(path.join(repoDir,'Package.swift'),'utf8')
    const m=pkgSwift.match(/name:\s*"([A-Za-z0-9_-]+)"/)
    if(m?.[1]) return m[1]
  } catch {}
  return path.basename(repoDir).replace(/[^A-Za-z0-9_-]+/g,'') || 'App'
}

export function registerPackagedDeliverables(ledger,dispatcher,hubRoot,taskId,copiedRelPaths) {
  if(!copiedRelPaths.length) return
  const ts=now()
  ledger.tx(()=>{
    const cur=ledger.task(taskId)
    const merged=[...new Set([...(cur.artifacts || []),...copiedRelPaths.filter(p=>!isIgnoredArtifactPath(p))])].sort()
    ledger.db.prepare('UPDATE tasks SET artifacts=?,updated_at=?,status_version=status_version+1 WHERE id=?')
      .run(JSON.stringify(merged),ts,taskId)
  })
  dispatcher?.manifestCache?.clear?.()
  dispatcher?.settledViewCache?.delete?.(taskId)
}

export function patchTaskReleaseSpec(ledger,dispatcher,taskId,releasePatch) {
  const ts=now()
  let nextRelease=null
  ledger.tx(()=>{
    const cur=ledger.task(taskId)
    const prevRel=(cur.spec && typeof cur.spec.release==='object') ? cur.spec.release : {}
    nextRelease={...prevRel,...releasePatch,updated_at:ts}
    const nextSpec={...(cur.spec || {}),release:nextRelease}
    ledger.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
      .run(JSON.stringify(nextSpec),ts,taskId)
  })
  dispatcher?.settledViewCache?.delete?.(taskId)
  dispatcher?.progress?.({task_id:taskId,event:'自动发布更新',ts})
  return nextRelease
}

export function writeZipWithParentSync(sourceDir,destZip) {
  const parentName=path.basename(sourceDir)
  const files=[]
  const walk=(dir,relParts)=>{
    const entries=fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))
    for(const entry of entries) {
      if(entry.name==='.git' || entry.name==='node_modules') continue
      const full=path.join(dir,entry.name)
      const nextRel=[...relParts,entry.name]
      if(entry.isDirectory()) walk(full,nextRel)
      else if(entry.isFile()) {
        const st=fs.statSync(full)
        files.push({full,relName:[parentName,...nextRel].join('/'),mode:st.mode || 0o100644})
      }
    }
  }
  walk(sourceDir,[])
  const localChunks=[]
  const centralChunks=[]
  let offset=0
  for(const item of files) {
    const raw=fs.readFileSync(item.full)
    const crc=(zlibCrc32(raw)>>>0)
    const comp=deflateRawSync(raw)
    const nameBuf=Buffer.from(item.relName,'utf8')
    const lfh=Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50,0)
    lfh.writeUInt16LE(20,4)
    lfh.writeUInt16LE(0x0800,6)
    lfh.writeUInt16LE(8,8)
    lfh.writeUInt16LE(0,10)
    lfh.writeUInt16LE(0x0021,12)
    lfh.writeUInt32LE(crc,14)
    lfh.writeUInt32LE(comp.length,18)
    lfh.writeUInt32LE(raw.length,22)
    lfh.writeUInt16LE(nameBuf.length,26)
    lfh.writeUInt16LE(0,28)
    localChunks.push(lfh,nameBuf,comp)

    const cdh=Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50,0)
    cdh.writeUInt16LE((3<<8)|20,4)
    cdh.writeUInt16LE(20,6)
    cdh.writeUInt16LE(0x0800,8)
    cdh.writeUInt16LE(8,10)
    cdh.writeUInt16LE(0,12)
    cdh.writeUInt16LE(0x0021,14)
    cdh.writeUInt32LE(crc,16)
    cdh.writeUInt32LE(comp.length,20)
    cdh.writeUInt32LE(raw.length,24)
    cdh.writeUInt16LE(nameBuf.length,28)
    cdh.writeUInt32LE(((item.mode & 0xffff)<<16)>>>0,38)
    cdh.writeUInt32LE(offset,42)
    centralChunks.push(cdh,nameBuf)
    offset+=lfh.length+nameBuf.length+comp.length
  }
  const cdBuf=Buffer.concat(centralChunks)
  const eocd=Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50,0)
  eocd.writeUInt16LE(files.length,8)
  eocd.writeUInt16LE(files.length,10)
  eocd.writeUInt32LE(cdBuf.length,12)
  eocd.writeUInt32LE(offset,16)
  fs.writeFileSync(destZip,Buffer.concat([...localChunks,cdBuf,eocd]))
}

async function packageDirectoryZip(sourceDir,zipDest,{sequesterRsrc=false,cwd,env,execRunner=defaultExecRunner}={}) {
  try {fs.rmSync(zipDest,{force:true})} catch {}
  if(process.platform==='darwin' && fs.existsSync('/usr/bin/ditto')) {
    const args=sequesterRsrc
      ? ['-c','-k','--sequesterRsrc','--keepParent',sourceDir,zipDest]
      : ['-c','-k','--keepParent',sourceDir,zipDest]
    await execRunner('/usr/bin/ditto',args,{cwd:cwd || path.dirname(sourceDir),env,timeout:60000})
    return
  }
  writeZipWithParentSync(sourceDir,zipDest)
}

export async function runProjectBuildAndPackage({
  targetDir,
  workspaceDir,
  changedFiles=[],
  forceBuild=false,
  allowSystemAppReplace=true,
  execRunner=defaultExecRunner
}) {
  const kind=detectProjectReleaseKind(targetDir)
  const env=buildReleaseEnv()
  const outputsDir=path.join(workspaceDir,'outputs')
  fs.mkdirSync(outputsDir,{recursive:true,mode:0o700})
  const packaged=[]
  let installedApp=null
  let summary=''

  if(kind==='agent_console') {
    const norm=changedFiles.map(f=>String(f).replace(/^repository\//,''))
    const androidTouched=forceBuild || norm.length===0 || norm.some(f=>f.startsWith('android/'))
    const summaryParts=[]

    if(androidTouched) {
      const androidDir=path.join(targetDir,'android')
      const gradlew=path.join(androidDir,'gradlew')
      await execRunner(gradlew,[':app:testDebugUnitTest',':app:assembleDebug','--no-daemon'],{cwd:androidDir,env,timeout:300000})
      const metaPath=path.join(androidDir,'app','build','outputs','apk','debug','output-metadata.json')
      let ver='latest'
      try {
        const meta=JSON.parse(fs.readFileSync(metaPath,'utf8'))
        ver=meta?.elements?.[0]?.versionName || ver
      } catch {}
      const builtApk=path.join(androidDir,'app','build','outputs','apk','debug','app-debug.apk')
      if(fs.existsSync(builtApk)) {
        const destName=`agent-console-v${ver}.apk`
        fs.copyFileSync(builtApk,path.join(outputsDir,destName))
        packaged.push(`outputs/${destName}`)
      }
      summaryParts.push(`Android 单测与 APK 重编完成 (v${ver})`)
    }

    summary=summaryParts.length
      ? summaryParts.join('；')
      : 'Hub/Web 免构建模块更新，无需重编 Android APK'
    return {ok:true,kind,summary,packaged,installedApp}
  }

  if(kind==='android_gradle') {
    const gradleDir=fs.existsSync(path.join(targetDir,'android','gradlew'))
      ? path.join(targetDir,'android')
      : targetDir
    const gradlew=path.join(gradleDir,'gradlew')
    const hasUnitTests=fs.existsSync(path.join(gradleDir,'app','src','test')) || fs.existsSync(path.join(gradleDir,'src','test'))
    const tasks=hasUnitTests ? ['testDebugUnitTest','assembleDebug','--no-daemon'] : ['assembleDebug','--no-daemon']
    await execRunner(gradlew,tasks,{cwd:gradleDir,env,timeout:300000})
    const apks=findApkFiles(gradleDir)
    const projSlug=path.basename(targetDir).replace(/[^A-Za-z0-9._-]+/g,'-')
    for(const apk of apks.slice(0,2)) {
      const destName=apk.name==='app-debug.apk' ? `${projSlug}-debug.apk` : apk.name
      fs.copyFileSync(apk.path,path.join(outputsDir,destName))
      packaged.push(`outputs/${destName}`)
    }
    summary=packaged.length
      ? `Gradle 编译打包成功，已产出 ${packaged.map(p=>path.basename(p)).join('、')}`
      : 'Gradle 编译通过'
    return {ok:true,kind,summary,packaged,installedApp}
  }

  if(kind==='macos_app_script') {
    const appName=detectMacAppName(targetDir)
    const scratchDir=path.join(targetDir,'.build')
    const builtApp=path.join(scratchDir,`${appName}.app`)
    await execRunner('/bin/bash',[path.join(targetDir,'Tools','build.sh'),builtApp,scratchDir],{cwd:targetDir,env,timeout:360000})
    if(process.platform==='darwin' && fs.existsSync('/usr/bin/codesign') && fs.existsSync(builtApp)) {
      await execRunner('/usr/bin/codesign',['--verify','--strict',builtApp],{cwd:targetDir,env,timeout:20000})
    }
    if(fs.existsSync(builtApp)) {
      const zipName=`${appName}.app.zip`
      const zipDest=path.join(outputsDir,zipName)
      await packageDirectoryZip(builtApp,zipDest,{sequesterRsrc:true,cwd:targetDir,env,execRunner})
      if(fs.existsSync(zipDest)) packaged.push(`outputs/${zipName}`)

      const sysApp=`/Applications/${appName}.app`
      if(allowSystemAppReplace && fs.existsSync('/usr/bin/ditto') && fs.existsSync(sysApp)) {
        try {
          await execRunner('/usr/bin/osascript',['-e',`tell application "${appName}" to quit`],{cwd:targetDir,env,timeout:5000})
          await new Promise(r=>setTimeout(r,800))
        } catch {}
        await execRunner('/usr/bin/ditto',[builtApp,sysApp],{cwd:targetDir,env,timeout:60000})
        if(fs.existsSync('/usr/bin/codesign')) {
          await execRunner('/usr/bin/codesign',['--verify','--strict',sysApp],{cwd:targetDir,env,timeout:20000})
        }
        installedApp=sysApp
      }
    }
    summary=`${appName}.app Release 打包签名完成${installedApp ? `，并已自动覆盖更新 ${installedApp}` : ''}`
    return {ok:true,kind,summary,packaged,installedApp}
  }

  if(kind==='node_package') {
    let pkg={}
    try {pkg=JSON.parse(fs.readFileSync(path.join(targetDir,'package.json'),'utf8'))} catch {}
    const scripts=pkg?.scripts && typeof pkg.scripts==='object' ? pkg.scripts : {}
    const buildScript=['build','build:web','build:cli'].find(k=>typeof scripts[k]==='string' && scripts[k].trim())
    if(!buildScript) {
      return {ok:true,kind,summary:'Node 项目未定义 build 脚本，跳过构建',packaged,installedApp}
    }
    const rawCmd=String(scripts[buildScript]).trim()
    const pureNode=/^node\s+/.test(rawCmd)
    const pm=fs.existsSync(path.join(targetDir,'pnpm-lock.yaml')) ? 'pnpm'
      : fs.existsSync(path.join(targetDir,'yarn.lock')) ? 'yarn'
      : 'npm'
    if(!pureNode && !fs.existsSync(path.join(targetDir,'node_modules'))) {
      if(pm==='npm' && fs.existsSync(path.join(targetDir,'package-lock.json'))) {
        try {
          await execRunner('npm',['ci','--prefer-offline','--no-audit','--no-fund'],{cwd:targetDir,env,timeout:150000})
        } catch {}
      }
      if(!fs.existsSync(path.join(targetDir,'node_modules'))) {
        return {ok:true,kind,summary:`本地尚未安装 node_modules，跳过 ${pm} run ${buildScript}`,packaged,installedApp}
      }
    }
    await execRunner(pm,['run',buildScript],{cwd:targetDir,env,timeout:240000})
    const distDir=fs.existsSync(path.join(targetDir,'dist')) ? path.join(targetDir,'dist') : null
    if(distDir) {
      const distSize=directorySizeBytes(distDir)
      if(distSize>0 && distSize<=120*1024*1024) {
        const slug=path.basename(targetDir).replace(/[^A-Za-z0-9._-]+/g,'-')
        const zipName=`${slug}-dist.zip`
        const zipDest=path.join(outputsDir,zipName)
        await packageDirectoryZip(distDir,zipDest,{sequesterRsrc:false,cwd:targetDir,env,execRunner})
        if(fs.existsSync(zipDest)) packaged.push(`outputs/${zipName}`)
      }
    }
    summary=`${pm} run ${buildScript} 构建完成${packaged.length ? `（已打包 ${packaged.map(p=>path.basename(p)).join('、')}）` : ''}`
    return {ok:true,kind,summary,packaged,installedApp}
  }

  if(kind==='swift_package') {
    await execRunner('swift',['build','-c','release'],{cwd:targetDir,env,timeout:300000})
    return {ok:true,kind,summary:'Swift Release 编译完成',packaged,installedApp}
  }

  if(kind==='cargo_rust') {
    await execRunner('cargo',['build','--release'],{cwd:targetDir,env,timeout:300000})
    return {ok:true,kind,summary:'Cargo Release 编译完成',packaged,installedApp}
  }

  if(kind==='go_module') {
    await execRunner('go',['build','./...'],{cwd:targetDir,env,timeout:180000})
    return {ok:true,kind,summary:'Go 编译校验完成',packaged,installedApp}
  }

  return {ok:true,kind,summary:'静态或纯文本仓库，无需额外编译步骤',packaged,installedApp}
}

export async function pushRepoOrigin(repoDir,{branch=null,execRunner=defaultExecRunner}={}) {
  if(!repoDir || !fs.existsSync(path.join(repoDir,'.git'))) {
    return {status:'no_git',detail:'非独立主 Git 仓库，跳过远端推送'}
  }
  return withRepoLock(repoDir,async()=>{
  const gitSafeFlags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never','-C',repoDir]
  const env=buildReleaseEnv()
  let remoteUrl=''
  try {
    const {stdout}=await execRunner('/usr/bin/git',[...gitSafeFlags,'remote','get-url','origin'],{cwd:repoDir,env,timeout:5000})
    remoteUrl=String(stdout || '').trim()
  } catch {
    return {status:'no_remote',detail:'本地仓库未绑定 origin 远端，已完成本地合入与打包'}
  }
  if(!remoteUrl) return {status:'no_remote',detail:'本地仓库未绑定 origin 远端，已完成本地合入与打包'}

  let curBranch=branch
  if(!curBranch) {
    try {
      const {stdout}=await execRunner('/usr/bin/git',[...gitSafeFlags,'rev-parse','--abbrev-ref','HEAD'],{cwd:repoDir,env,timeout:5000})
      curBranch=String(stdout || '').trim()
    } catch {}
  }
  if(!curBranch || curBranch==='HEAD') {
    return {status:'skipped',detail:'当前处于分离 HEAD 状态，跳过远端推送'}
  }

  try {
    await execRunner('/usr/bin/git',[...gitSafeFlags,'push','origin',curBranch],{cwd:repoDir,env,timeout:45000})
    return {status:'pushed',branch:curBranch,remote:remoteUrl,detail:`已同步推送至 origin/${curBranch}`}
  } catch(e) {
    const msg=String(e.stderr || e.message || 'push 失败').replace(/\s+/g,' ').trim().slice(0,220)
    return {status:'failed',branch:curBranch,remote:remoteUrl,detail:`远端推送未成功（本地已合入打包）：${msg}`}
  }
  })
}

const inflightReleases=new Map()

export function isTaskReleaseRunning(taskId) {
  return inflightReleases.has(taskId)
}

export function releaseTarget(task,hubRoot) {
  const nested=path.join(hubRoot,'workspaces',task.id,'repo')
  const repository=((task.worktree_path || task.execution_node==='win') && task.repository) || (fs.existsSync(nested) ? nested : null)
  if(!repository) return null
  let branch=task.spec?.last_landed?.branch || 'main'
  if(task.execution_node!=='win') {
    try {
      const headFile=path.join(repository,'.git','HEAD')
      const headTxt=fs.existsSync(headFile) && fs.statSync(headFile).isFile()
        ? fs.readFileSync(headFile,'utf8').trim()
        : ''
      if(headTxt.startsWith('ref: refs/heads/')) {
        branch=headTxt.slice(16).trim() || branch
      } else {
        branch=git(repository,'symbolic-ref','--short','HEAD').trim() || branch
      }
    } catch {}
  }
  return {repository,branch}
}

export function recordReleaseFailure(ledger,dispatcher,taskId,error) {
  const code=String(error?.code || error?.name || 'ERROR').replace(/[^A-Za-z0-9_-]/g,'').slice(0,80)
  const message=redact(String(error?.message || '未知错误'),dispatcher?.cfg).replace(/\s+/g,' ').slice(0,300)
  const release=patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'unexpected',error:message})
  ledger.tx(()=>ledger.event(taskId,'hub','自动发布异常','['+code+'] '+message))
  return {ok:false,stage:'unexpected',code,error:message,release}
}

export function runTaskReleasePipeline(ledger,dispatcher,taskId,{
  hubRoot=defaultHubRoot,
  actor='hub',
  reloader=null,
  autoLand=true,
  runTests=true,
  forceBuild=false,
  autoPush=true,
  allowSystemAppReplace=true,
  throwOnLandError=false,
  execRunner=defaultExecRunner
}={}) {
  if(inflightReleases.has(taskId)) return inflightReleases.get(taskId)

  const job=Promise.resolve().then(async()=>{
    let landedInfo=null
    try {
      reloader?.activeReleases?.add?.(taskId)
      let task=ledger.task(taskId)
      if(task.status!=='已通过') {
        fail('仅支持对「已通过」任务执行合入编译与发布流水线',409,'release_not_approved')
      }

      // Remote Win node release pipeline (Requirement §4):
      // Holds the same reloader.activeReleases lock while delegating test gate -> merge -> build -> package -> non-GUI git push to Win worker.
      if(task.execution_node==='win') {
        if(!task.repository) {
          return {ok:true,skipped:true,reason:'无关联代码仓库，跳过 Win 节点编译发布'}
        }
        const localKind=fs.existsSync(task.repository) ? detectProjectReleaseKind(task.repository) : 'remote'
        if(localKind==='macos_app_script' || localKind==='macos_app') {
          const msg='macOS .app 类工程不支持在 Win 节点构建发布，请改派至 Mac 节点'
          patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'validate',node:'win',project_kind:localKind,error:msg})
          ledger.tx(()=>ledger.event(taskId,'hub','自动编译失败',msg))
          if(throwOnLandError) fail(msg,409,'win_macos_project_unsupported')
          return {ok:false,stage:'validate',code:'win_macos_project_unsupported',error:msg}
        }
        const readiness=dispatcher?.nodes?.checkDispatchReadiness?.('win',null)
        if(!readiness?.checks?.tailscale?.ok || !readiness?.checks?.worker?.ok) {
          const msg=`Win 节点当前离线或心跳超时，无法执行自动发布（${readiness?.blocker_detail || '节点未就绪'}）`
          patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'remote_connect',node:'win',error:msg})
          ledger.tx(()=>ledger.event(taskId,'hub','自动编译失败',msg))
          return {ok:false,stage:'remote_connect',code:readiness?.code || 'node_worker_offline',error:msg}
        }
        patchTaskReleaseSpec(ledger,dispatcher,taskId,{
          state:'running',
          stage:'remote_release',
          node:'win',
          project_kind:localKind,
          error:null
        })
        let resp
        try {
          resp=await dispatcher.nodes.triggerRemoteRelease('win',taskId,{
            task_id:taskId,
            title:task.title,
            repository:task.repository,
            worktree_path:task.worktree_path || null,
            actor,
            auto_land:autoLand,
            run_tests:runTests,
            force_build:forceBuild,
            auto_push:autoPush,
            spec:task.spec || {}
          })
        } catch(err) {
          const msg=String(err?.message || 'Win 节点发布调用失败').slice(0,300)
          patchTaskReleaseSpec(ledger,dispatcher,taskId,{state:'failed',stage:'remote_release',node:'win',error:msg})
          ledger.tx(()=>ledger.event(taskId,'hub','自动编译失败',`Win 节点发布请求失败：${msg}`))
          return {ok:false,stage:'remote_release',error:msg}
        }
        const data=resp?.data && typeof resp.data==='object' ? resp.data : {}
        if(!resp?.ok || data.ok===false) {
          const msg=String(data.error || `Win 节点返回 HTTP ${resp?.status || 0}`).slice(0,400)
          const stage=data.stage || 'build'
          patchTaskReleaseSpec(ledger,dispatcher,taskId,{
            state:'failed',
            stage,
            node:'win',
            project_kind:data.project_kind || localKind,
            commit:data.commit || null,
            branch:data.branch || null,
            build_summary:data.build_summary || 'Win 节点编译发布失败',
            git_credential_mode:data.git_credential_mode || 'wincredman',
            error:msg,
            ...(data.ui_smoke ? {ui_smoke:data.ui_smoke} : {})
          })
          ledger.tx(()=>ledger.event(taskId,'hub','自动编译失败',`Win 节点自动发布未通过（${stage}）：${msg.slice(0,220)}`))
          return {ok:false,stage,code:data.code,error:msg,release:ledger.task(taskId).spec?.release || null}
        }
        // Save any inline packaged artifacts returned by Win worker into Hub task workspace outputs/
        const ws=path.join(fs.realpathSync(hubRoot),'workspaces',taskId)
        fs.mkdirSync(path.join(ws,'outputs'),{recursive:true,mode:0o700})
        const uploadedPaths=[]
        if(Array.isArray(data.artifact_uploads)) {
          for(const item of data.artifact_uploads) {
            if(!item || typeof item.path!=='string' || typeof item.content_base64!=='string') continue
            const cleanRel=item.path.replace(/\\/g,'/').replace(/^\/+/,'')
            if(!cleanRel.startsWith('outputs/') || cleanRel.includes('..')) continue
            const dest=path.resolve(ws,cleanRel)
            if(!dest.startsWith(ws+path.sep)) continue
            fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700})
            fs.writeFileSync(dest,Buffer.from(item.content_base64,'base64'),{mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
            uploadedPaths.push(cleanRel)
          }
        }
        const packaged=[...new Set([...(Array.isArray(data.packaged_files)?data.packaged_files:[]),...uploadedPaths])]
        if(packaged.length) registerPackagedDeliverables(ledger,dispatcher,hubRoot,taskId,packaged)
        const finalState=data.push_status==='failed' ? 'partial' : (data.state || 'succeeded')
        const mode=classifyLandedFiles(data.changed_files || [])
        if(data.landed && data.ui_smoke) {
          ledger.tx(()=>{
            const cur=ledger.task(taskId)
            const last_landed={repo:task.repository,branch:data.branch,commit:data.commit,
              mode,changed_files:data.changed_files,test_gate:data.test_gate,ui_smoke:data.ui_smoke,landed_at:now()}
            ledger.db.prepare('UPDATE tasks SET spec_json=?,updated_at=? WHERE id=?')
              .run(JSON.stringify({...cur.spec,last_landed}),now(),taskId)
          })
        }
        const releaseRecord=patchTaskReleaseSpec(ledger,dispatcher,taskId,{
          state:finalState,
          stage:'done',
          node:'win',
          project_kind:data.project_kind || localKind,
          commit:data.commit || null,
          branch:data.branch || null,
          test_gate:data.test_gate || null,
          ...(data.ui_smoke ? {ui_smoke:data.ui_smoke,mode} : {}),
          build_summary:data.build_summary || 'Win 节点构建打包完成',
          packaged_files:packaged,
          push_status:data.push_status || 'skipped',
          push_detail:data.push_detail || '',
          git_credential_mode:data.git_credential_mode || 'wincredman',
          error:null
        })
        const parts=[releaseRecord.build_summary,releaseRecord.push_detail].filter(Boolean)
        ledger.tx(()=>ledger.event(
          taskId,
          'hub',
          finalState==='succeeded' ? '自动发布完成' : '自动发布部分完成',
          `[Win] ${path.basename(task.repository)}：${parts.join(' · ')}`
        ))
        return {
          ok:true,
          landed:Boolean(data.landed),
          commit:releaseRecord.commit,
          release:releaseRecord,
          reload:{scheduled:false,mode:'none'}
        }
      }

      // Step 1: Land worktree into target repository asynchronously without blocking Hub event loop
      if(autoLand && task.worktree_path && task.repository && fs.existsSync(task.worktree_path)) {
        patchTaskReleaseSpec(ledger,dispatcher,taskId,{
          state:'running',
          stage:runTests ? 'test' : 'merge',
          node:'mac',
          target_dir:task.repository,
          error:null
        })
        try {
          landedInfo=await landTaskWorktreeAsync(ledger,dispatcher,taskId,{actor,runTests})
        } catch(err) {
          if(err.code==='land_ui_smoke_failed') {
            if(throwOnLandError) throw err
            return {ok:false,stage:'test',code:err.code,error:err.message}
          }
          const failStage=err.code==='land_tests_failed' ? 'test' : 'merge'
          patchTaskReleaseSpec(ledger,dispatcher,taskId,{
            state:'failed',
            stage:failStage,
            error:err.message || '落仓合入未通过'
          })
          ledger.tx(()=>ledger.event(taskId,'hub','落仓待处理',err.message || '自动落仓受阻，处理后可手动点击重试'))
          if(throwOnLandError) throw err
          return {ok:false,stage:failStage,code:err.code,error:err.message}
        }
      }

      task=ledger.task(taskId)
      const ws=path.join(fs.realpathSync(hubRoot),'workspaces',taskId)
      fs.mkdirSync(ws,{recursive:true,mode:0o700})
      const lastLanded=landedInfo || task.spec?.last_landed || null
      const repoDir=task.repository && fs.existsSync(task.repository)
        ? fs.realpathSync(task.repository)
        : (lastLanded?.repo && fs.existsSync(lastLanded.repo) ? fs.realpathSync(lastLanded.repo) : null)
      const nestedRepoDir=!repoDir && fs.existsSync(path.join(ws,'repo')) ? path.join(ws,'repo') : null
      const targetDir=repoDir || nestedRepoDir

      if(!targetDir) {
        return {ok:true,skipped:true,reason:'无关联代码仓库，跳过编译发布'}
      }

      const kind=detectProjectReleaseKind(targetDir)
      const commit=repoDir ? currentRepoHead(repoDir) : (lastLanded?.commit || null)
      const branch=lastLanded?.branch || null
      const changedFiles=lastLanded?.changed_files || []

      patchTaskReleaseSpec(ledger,dispatcher,taskId,{
        state:'running',
        stage:'build',
        project_kind:kind,
        target_dir:targetDir,
        commit,
        branch,
        error:null
      })

      // Step 2: Build, package deliverables into workspaces/<id>/outputs/, & replace local macOS .app if applicable
      let buildRes
      try {
        buildRes=await runProjectBuildAndPackage({
          targetDir,
          workspaceDir:ws,
          changedFiles,
          forceBuild,
          allowSystemAppReplace,
          execRunner
        })
      } catch(err) {
        const rawBuild=String((err.stderr || '')+'\n'+(err.stdout || err.message || '编译打包失败')).replace(/\x1b\[[0-9;]*[a-z]/gi,'').trim()
        const keyErrLines=rawBuild.split(/\r?\n/)
          .map(l=>l.trim())
          .filter(l=>/^(?:e:\s+|error[:\[]|FAILURE:|\*\s*What went wrong:|>\s+Task\s+\S+\s+FAILED|❌|✖)/i.test(l))
        const errMsg=keyErrLines.length ? keyErrLines.slice(0,8).join('\n') : rawBuild.slice(-500)
        patchTaskReleaseSpec(ledger,dispatcher,taskId,{
          state:'failed',
          stage:'build',
          project_kind:kind,
          commit,
          branch,
          build_summary:'编译打包失败',
          error:errMsg
        })
        ledger.tx(()=>ledger.event(taskId,'hub','自动编译失败',`${path.basename(targetDir)} 编译打包未通过：${errMsg.slice(0,240)}`))
        return {ok:false,stage:'build',error:errMsg}
      }

      if(buildRes.packaged.length) {
        registerPackagedDeliverables(ledger,dispatcher,hubRoot,taskId,buildRes.packaged)
      }

      // Step 3: Push to private dev GitHub remote ONLY (production OSS mirror is promoted strictly via release:promote-oss!)
      let pushRes={status:'skipped',detail:'工作区内嵌副本，不直接推送主远端'}
      let ossSyncSummary=null
      if(repoDir && autoPush) {
        patchTaskReleaseSpec(ledger,dispatcher,taskId,{stage:'push',build_summary:buildRes.summary,packaged_files:buildRes.packaged,installed_app:buildRes.installedApp})
        pushRes=await pushRepoOrigin(repoDir,{branch,execRunner})
        if(kind==='agent_console' && pushRes.status!=='failed') {
          ossSyncSummary='仅推送私有开发仓（开源生产仓满稳定步长并经全门禁校验后由 release:promote-oss 晋级同步）'
        }
      } else if(!autoPush) {
        pushRes={status:'skipped',detail:'已按参数跳过远端推送'}
      }

      const finalState=pushRes.status==='failed' ? 'partial' : 'succeeded'
      const releaseRecord=patchTaskReleaseSpec(ledger,dispatcher,taskId,{
        state:finalState,
        stage:'done',
        project_kind:kind,
        commit:repoDir ? currentRepoHead(repoDir) : commit,
        branch:pushRes.branch || branch,
        build_summary:buildRes.summary,
        packaged_files:buildRes.packaged,
        installed_app:buildRes.installedApp,
        push_status:pushRes.status,
        push_detail:[pushRes.detail,ossSyncSummary].filter(Boolean).join(' · '),
        error:null
      })

      const summaryParts=[
        buildRes.summary,
        pushRes.detail,
        ossSyncSummary
      ].filter(Boolean)
      ledger.tx(()=>ledger.event(
        taskId,
        'hub',
        finalState==='succeeded' ? '自动发布完成' : '自动发布部分完成',
        `${path.basename(targetDir)}：${summaryParts.join(' · ')}`
      ))

      // Step 4: Release reload lock first, then trigger self-reload if agent-console itself was updated
      reloader?.activeReleases?.delete?.(taskId)
      let reload={scheduled:false,mode:'none'}
      if(kind==='agent_console' && reloader) {
        const effMode=lastLanded?.mode || (changedFiles.length ? classifyLandedFiles(changedFiles) : 'none')
        if(effMode && effMode!=='none') {
          reload=reloader.trigger({
            reason:`任务 #${taskId.slice(0,8)} 合入编译发布完成 (${releaseRecord.commit || ''})`,
            mode:effMode
          })
        }
      }

      return {
        ok:true,
        landed:Boolean(landedInfo?.landed),
        mode:landedInfo?.mode || 'none',
        changed_files:landedInfo?.changed_files || [],
        commit:releaseRecord.commit,
        release:releaseRecord,
        reload
      }
    } catch(error) {
      const failure=recordReleaseFailure(ledger,dispatcher,taskId,error)
      if(throwOnLandError || error?.code==='release_not_approved') throw error
      return failure
    } finally {
      reloader?.activeReleases?.delete?.(taskId)
      inflightReleases.delete(taskId)
    }
  })

  inflightReleases.set(taskId,job)
  return job
}

export class DrainReloader {
  constructor({dispatcher,stream,onShutdown}) {
    this.dispatcher=dispatcher
    this.stream=stream
    this.onShutdown=onShutdown
    this.draining=false
    this.reason=null
    this.activeReleases=new Set()
  }

  busyCount() {
    return (this.dispatcher?.jobs?.size ?? 0) + this.activeReleases.size
  }

  status() {
    return {
      draining:this.draining,
      reason:this.reason,
      active_jobs:this.busyCount(),
      asset_hash:computeAssetHash()
    }
  }

  trigger({reason='代码更新平滑热重载',mode='drain_restart'}={}) {
    if(mode==='none' || mode==='hot_config') {
      return {scheduled:false,mode,asset_hash:computeAssetHash()}
    }
    if(mode==='hot_assets') {
      const asset_hash=computeAssetHash()
      this.stream.broadcast({event:'assets_updated',asset_hash,reason,ts:now()})
      return {scheduled:false,mode:'hot_assets',asset_hash}
    }
    if(this.draining) {
      return {scheduled:true,mode:'drain_restart',draining:true,active_jobs:this.busyCount()}
    }
    this.draining=true
    this.reason=reason
    const active=this.busyCount()
    this.stream.broadcast({event:'hub_draining',reason,active_jobs:active,ts:now()})
    const check=()=>{
      if(this.busyCount()>0) {
        setTimeout(check,300).unref?.()
        return
      }
      this.stream.broadcast({event:'hub_restarting',reason,retry_ms:700,asset_hash:computeAssetHash(),ts:now()})
      setTimeout(()=>{
        void this.onShutdown()
      },180).unref?.()
    }
    setTimeout(check,80).unref?.()
    return {scheduled:true,mode:'drain_restart',draining:true,active_jobs:active}
  }
}
