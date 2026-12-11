import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {fail,redactWorkerText} from './config.mjs'
import {buildWinGitArgs,buildWinGitPushEnv,pushOriginNonGui} from './git-credentials.mjs'
import {execFileWinSafe} from './proc.mjs'
import {workspacePaths} from './workspace.mjs'

async function defaultExecRunner(cmd,args,opts={}) {
  return await execFileWinSafe(cmd,args,{
    encoding:'utf8',
    timeout:opts.timeout ?? 240000,
    maxBuffer:16*1024*1024,
    cwd:opts.cwd,
    env:opts.env,
    input:opts.input
  })
}

export function detectWinProjectKind(targetDir) {
  if(!targetDir || !fs.existsSync(targetDir)) return 'none'
  if(fs.existsSync(path.join(targetDir,'hub','src','server.mjs')) &&
    (fs.existsSync(path.join(targetDir,'android','gradlew')) || fs.existsSync(path.join(targetDir,'android','gradlew.bat')))) {
    return 'agent_console'
  }
  if(fs.existsSync(path.join(targetDir,'Tools','build.sh')) && fs.existsSync(path.join(targetDir,'Package.swift'))) {
    return 'macos_app_script'
  }
  if(fs.existsSync(path.join(targetDir,'gradlew.bat')) || fs.existsSync(path.join(targetDir,'gradlew')) ||
    fs.existsSync(path.join(targetDir,'android','gradlew.bat')) || fs.existsSync(path.join(targetDir,'android','gradlew'))) {
    return 'android_gradle'
  }
  let top=[]
  try {top=fs.readdirSync(targetDir,{withFileTypes:true})} catch {}
  if(top.some(e=>e.isFile() && /\.(?:sln|csproj|iss|nsi)$/i.test(e.name)) ||
     fs.existsSync(path.join(targetDir,'src-tauri','tauri.conf.json')) ||
     fs.existsSync(path.join(targetDir,'electron-builder.json')) ||
     fs.existsSync(path.join(targetDir,'electron-builder.yml'))) {
    return 'windows_desktop'
  }
  if(fs.existsSync(path.join(targetDir,'package.json'))) {
    try {
      const pkg=JSON.parse(fs.readFileSync(path.join(targetDir,'package.json'),'utf8'))
      const deps={...(pkg.dependencies || {}),...(pkg.devDependencies || {})}
      if(deps['electron-builder'] || deps['@tauri-apps/cli'] || deps['@electron-forge/cli']) return 'windows_desktop'
    } catch {}
    return 'node_package'
  }
  if(top.some(e=>e.isDirectory() && /\.(?:xcodeproj|xcworkspace)$/i.test(e.name))) {
    return 'macos_app'
  }
  if(fs.existsSync(path.join(targetDir,'.git'))) return 'git_static'
  return 'plain'
}

export function buildWinToolchainEnv(cfg,extra={}) {
  const env=buildWinGitPushEnv(process.env,{store:cfg?.gitCredentials?.store || 'wincredman',extra})
  if(cfg?.javaHome) env.JAVA_HOME=cfg.javaHome
  if(cfg?.androidSdk) {
    env.ANDROID_HOME=cfg.androidSdk
    env.ANDROID_SDK_ROOT=cfg.androidSdk
  }
  const sep=process.platform==='win32' ? ';' : ':'
  const prepend=[
    path.dirname(process.execPath),
    cfg?.javaHome ? path.join(cfg.javaHome,'bin') : null,
    cfg?.androidSdk ? path.join(cfg.androidSdk,'platform-tools') : null
  ].filter(Boolean)
  if(prepend.length) {
    env.PATH=[...prepend,env.PATH || ''].filter(Boolean).join(sep)
  }
  return env
}

async function createZipArchive(sourceDir,destZip,{platform=process.platform,env,execRunner=defaultExecRunner}) {
  fs.rmSync(destZip,{force:true})
  if(platform==='win32') {
    const psExe=process.platform==='win32' && process.env.SystemRoot
      ? path.win32.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
      : 'powershell.exe'
    await execRunner(psExe,[
      '-NoProfile','-NonInteractive','-Command',
      '$items = Get-ChildItem -LiteralPath $env:AC_ZIP_SRC -Force; if ($items) { Compress-Archive -LiteralPath ($items | Select-Object -ExpandProperty FullName) -DestinationPath $env:AC_ZIP_DST -Force }'
    ],{
      env:{...(env || process.env),AC_ZIP_SRC:sourceDir,AC_ZIP_DST:destZip},
      timeout:120000
    })
    return
  }
  await execRunner('/usr/bin/zip',['-rq',destZip,'.'],{cwd:sourceDir,env,timeout:120000})
}

function findMatchingFiles(rootDir,matcher,maxDepth=5) {
  const out=[]
  const walk=(dir,depth)=>{
    if(depth>maxDepth || !fs.existsSync(dir)) return
    let entries=[]
    try {entries=fs.readdirSync(dir,{withFileTypes:true})} catch {return}
    for(const e of entries) {
      if(e.name==='.git' || e.name==='node_modules') continue
      const full=path.join(dir,e.name)
      if(e.isDirectory()) walk(full,depth+1)
      else if(e.isFile() && matcher(e.name,full)) {
        try {
          const st=fs.statSync(full)
          if(st.size>0) out.push({path:full,name:e.name,mtimeMs:st.mtimeMs,size:st.size})
        } catch {}
      }
    }
  }
  walk(rootDir,0)
  return out.sort((a,b)=>b.mtimeMs-a.mtimeMs)
}

function summarizeWinTestFailure(rawText) {
  const raw=String(rawText || '').replace(/\x1b\[[0-9;]*[a-z]/gi,'').replace(/\r\n/g,'\n')
  const lines=raw.split('\n')
  const totalM=raw.match(/(?:#|ℹ)\s*tests\s+(\d+)/)
  const passM=raw.match(/(?:#|ℹ)\s*pass\s+(\d+)/)
  const failM=raw.match(/(?:#|ℹ)\s*fail\s+(\d+)/)
  const fails=[]
  for(let i=0;i<lines.length;i++) {
    const m=lines[i].trim().match(/^not ok\s+(\d+)\s*-\s*(.+)$/)
    if(m) fails.push(`• 失败用例 #${m[1]}：${m[2].trim()}`)
    else {
      const sm=lines[i].trim().match(/^✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/)
      if(sm) fails.push(`• 失败用例：${sm[1].trim()}`)
    }
  }
  const out=[]
  if(totalM || failM) out.push(`统计：共 ${totalM?.[1] || '?'} 项 · 通过 ${passM?.[1] || '0'} 项 · 失败 ${failM?.[1] || fails.length || 1} 项`)
  if(fails.length) out.push(...fails.slice(0,5))
  else {
    const clean=lines.map(l=>l.trim()).filter(l=>l && !/^(?:ok\s+\d+|#\s*Subtest:|---|duration_ms:|type:\s*'test'|\.\.\.|1\.\.\d+)/i.test(l))
    out.push(...clean.slice(-6).map(l=>l.slice(0,200)))
  }
  return out.join('\n') || raw.trim().slice(-400)
}

function sameWinDependencyManifests(dirA,dirB) {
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

function detectWinNodePackageManager(dir,platform=process.platform) {
  const isWin=platform==='win32'
  if(fs.existsSync(path.join(dir,'pnpm-lock.yaml'))) return {name:'pnpm',bin:isWin?'pnpm.cmd':'pnpm'}
  if(fs.existsSync(path.join(dir,'yarn.lock'))) return {name:'yarn',bin:isWin?'yarn.cmd':'yarn'}
  return {name:'npm',bin:isWin?'npm.cmd':'npm'}
}

function removeWinDirectoryLink(linkPath) {
  try {
    const st=fs.lstatSync(linkPath,{throwIfNoEntry:false})
    if(!st?.isSymbolicLink()) return
    try {fs.unlinkSync(linkPath)} catch {fs.rmdirSync(linkPath)}
  } catch {}
}

export async function runWinTestGate(worktreeDir,cfg,{repoDir=null,env,platform=process.platform,execRunner=defaultExecRunner}) {
  const hubDir=path.join(worktreeDir,'hub')
  const hubTestDir=path.join(hubDir,'test')
  if(fs.existsSync(path.join(hubDir,'package.json')) && fs.existsSync(hubTestDir)) {
    const testFiles=fs.readdirSync(hubTestDir).filter(f=>f.endsWith('.test.mjs')).sort().map(f=>path.join('hub','test',f))
    if(testFiles.length) {
      try {
        const {stdout}=await execRunner(process.execPath,['--test',...testFiles],{cwd:worktreeDir,env,timeout:120000})
        const passMatch=String(stdout || '').match(/pass (\d+)/)
        return {ran:true,passed:true,summary:`Win 单测门禁通过（${passMatch ? passMatch[1]+' 项' : '全部'}）`}
      } catch(e) {
        const msg=summarizeWinTestFailure(redactWorkerText(`${e.stdout || ''}\n${e.stderr || e.message || ''}`,cfg))
        fail(`Win 落仓前单测门禁未通过：\n${msg}`,409,'land_tests_failed')
      }
    }
  }
  const pkgFile=path.join(worktreeDir,'package.json')
  if(fs.existsSync(pkgFile)) {
    let pkg={}
    try {pkg=JSON.parse(fs.readFileSync(pkgFile,'utf8'))} catch {}
    const scripts=pkg?.scripts && typeof pkg.scripts==='object' ? pkg.scripts : {}
    const testScript=String(scripts.test || '').trim()
    if(/^node\s+--test\b/.test(testScript)) {
      const pm=detectWinNodePackageManager(worktreeDir,platform)
      const wtNodeModules=path.join(worktreeDir,'node_modules')
      const hadDistBefore=fs.existsSync(path.join(worktreeDir,'dist'))
      let linkedNodeModules=false
      let ranPreBuild=false
      try {
        if(!fs.lstatSync(wtNodeModules,{throwIfNoEntry:false})) {
          if(repoDir && repoDir!==worktreeDir && fs.existsSync(path.join(repoDir,'node_modules')) && sameWinDependencyManifests(worktreeDir,repoDir)) {
            fs.symlinkSync(path.join(repoDir,'node_modules'),wtNodeModules,platform==='win32'?'junction':'dir')
            linkedNodeModules=true
          } else {
            const hasDeclaredDeps=Object.keys({...(pkg.dependencies || {}),...(pkg.devDependencies || {}),...(pkg.optionalDependencies || {})}).length>0
            if(hasDeclaredDeps && pm.name==='npm' && fs.existsSync(path.join(worktreeDir,'package-lock.json'))) {
              try {await execRunner(pm.bin,['ci','--prefer-offline','--no-audit','--no-fund'],{cwd:worktreeDir,env,timeout:150000})} catch {}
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
          const {stdout}=await execRunner(pm.bin,['run','test:integration'],{cwd:worktreeDir,env,timeout:240000})
          const passMatch=String(stdout || '').match(/(?:#|ℹ)\s*pass\s+(\d+)/)
          return {ran:true,passed:true,summary:`Win Node 集成构建与单测门禁通过${passMatch ? `（${passMatch[1]} 项）` : ''}`}
        }

        try {
          await execRunner(pm.bin,['test'],{cwd:worktreeDir,env,timeout:90000})
          return {ran:true,passed:true,summary:'Win Node 单测门禁通过'}
        } catch(firstErr) {
          const combinedErr=`${firstErr.stdout || ''}\n${firstErr.stderr || ''}\n${firstErr.message || ''}`
          if(!hadDistBefore && canRunBuild && /ENOENT[\s\S]*?[\\/]dist[\\/]/i.test(combinedErr)) {
            ranPreBuild=true
            await execRunner(pm.bin,['run','build'],{cwd:worktreeDir,env,timeout:180000})
            if(typeof scripts['build:mock']==='string' && scripts['build:mock'].trim()) {
              await execRunner(pm.bin,['run','build:mock'],{cwd:worktreeDir,env,timeout:180000})
            }
            await execRunner(pm.bin,['test'],{cwd:worktreeDir,env,timeout:90000})
            return {ran:true,passed:true,summary:'Win Node 前置构建与单测门禁通过'}
          }
          throw firstErr
        }
      } catch(e) {
        if(e.code==='land_tests_failed') throw e
        const msg=summarizeWinTestFailure(redactWorkerText(`${e.stdout || ''}\n${e.stderr || e.message || ''}`,cfg))
        fail(`Win 落仓前 Node 单测未通过：\n${msg}`,409,'land_tests_failed')
      } finally {
        if(linkedNodeModules) removeWinDirectoryLink(wtNodeModules)
        if(!hadDistBefore && ranPreBuild) {
          try {fs.rmSync(path.join(worktreeDir,'dist'),{recursive:true,force:true})} catch {}
        }
      }
    }
  }
  return {ran:false,passed:true,summary:'无内置单测门禁，直接进入合入构建'}
}

export async function runWinBuildAndPackage({
  targetDir,
  outputsDir,
  cfg,
  env,
  platform=process.platform,
  execRunner=defaultExecRunner
}) {
  fs.mkdirSync(outputsDir,{recursive:true})
  const kind=detectWinProjectKind(targetDir)
  if(kind==='macos_app_script' || kind==='macos_app') {
    fail('macOS .app 类工程不支持在 Win 节点构建发布',409,'win_macos_project_unsupported')
  }
  const repoName=path.basename(targetDir).replace(/[^A-Za-z0-9._-]+/g,'-') || 'app'
  const packaged=[]

  if(kind==='agent_console' || kind==='android_gradle') {
    const gradleDir=fs.existsSync(path.join(targetDir,'android','gradlew.bat')) || fs.existsSync(path.join(targetDir,'android','gradlew'))
      ? path.join(targetDir,'android')
      : targetDir
    if(!env.JAVA_HOME) fail('Win 节点缺少 JDK 21 (JAVA_HOME)，无法执行 Android Gradle 构建',409,'win_missing_jdk21')
    if(!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) fail('Win 节点缺少 Android SDK (ANDROID_HOME)，无法执行 Android Gradle 构建',409,'win_missing_android_sdk')
    const gradlew=platform==='win32'
      ? path.join(gradleDir,'gradlew.bat')
      : path.join(gradleDir,'gradlew')
    await execRunner(gradlew,[':app:assembleDebug','--no-daemon'],{cwd:gradleDir,env,timeout:360000})
    const apks=findMatchingFiles(gradleDir,name=>name.endsWith('.apk') && !name.endsWith('-androidTest.apk'))
    if(apks.length) {
      const destName=`${repoName}-${apks[0].name}`
      fs.copyFileSync(apks[0].path,path.join(outputsDir,destName))
      packaged.push(`outputs/${destName}`)
    }
    return {ok:true,kind,summary:packaged.length ? `Win Android Gradle 构建完成（JDK 21 · 已产出 ${packaged[0]}）` : 'Win Android Gradle 构建完成',packaged}
  }

  if(kind==='node_package') {
    const pkg=JSON.parse(fs.readFileSync(path.join(targetDir,'package.json'),'utf8'))
    const npmBin=platform==='win32' ? 'npm.cmd' : 'npm'
    if(pkg?.scripts?.build) {
      await execRunner(npmBin,['run','build'],{cwd:targetDir,env,timeout:240000})
    }
    const distDir=['dist','build','out'].map(d=>path.join(targetDir,d)).find(d=>fs.existsSync(d))
    if(distDir) {
      const zipName=`${repoName}-dist.zip`
      await createZipArchive(distDir,path.join(outputsDir,zipName),{platform,env,execRunner})
      packaged.push(`outputs/${zipName}`)
    }
    return {ok:true,kind,summary:packaged.length ? `Win Node.js dist 打包完成（${packaged[0]}）` : 'Win Node.js 工程构建校验完成',packaged}
  }

  if(kind==='windows_desktop') {
    const top=fs.readdirSync(targetDir)
    const npmBin=platform==='win32' ? 'npm.cmd' : 'npm'
    const csproj=top.find(f=>/\.(?:sln|csproj)$/i.test(f))
    if(csproj) {
      const publishDir=path.join(targetDir,'bin','Release','win-x64','publish')
      await execRunner(platform==='win32' ? 'dotnet.exe' : 'dotnet',['publish',csproj,'-c','Release','-r','win-x64','-o',publishDir],{cwd:targetDir,env,timeout:300000})
      const installers=findMatchingFiles(publishDir,name=>/\.(?:exe|msi|msix)$/i.test(name),3)
      if(installers.length && installers.length<=3) {
        for(const inst of installers) {
          fs.copyFileSync(inst.path,path.join(outputsDir,inst.name))
          packaged.push(`outputs/${inst.name}`)
        }
      } else if(fs.existsSync(publishDir)) {
        const zipName=`${repoName}-win-x64.zip`
        await createZipArchive(publishDir,path.join(outputsDir,zipName),{platform,env,execRunner})
        packaged.push(`outputs/${zipName}`)
      }
      return {ok:true,kind,summary:`Win .NET 桌面工程编译打包完成（${packaged.join(', ') || 'publish'}）`,packaged}
    }
    if(fs.existsSync(path.join(targetDir,'package.json'))) {
      const pkg=JSON.parse(fs.readFileSync(path.join(targetDir,'package.json'),'utf8'))
      const buildScript=pkg?.scripts?.['build:win'] ? 'build:win' : (pkg?.scripts?.dist ? 'dist' : (pkg?.scripts?.build ? 'build' : null))
      if(buildScript) {
        await execRunner(npmBin,['run',buildScript],{cwd:targetDir,env,timeout:300000})
      }
      const installers=findMatchingFiles(targetDir,name=>/\.(?:exe|msi|msix)$/i.test(name),4)
      if(installers.length) {
        fs.copyFileSync(installers[0].path,path.join(outputsDir,installers[0].name))
        packaged.push(`outputs/${installers[0].name}`)
      } else {
        const distDir=['dist','release','out'].map(d=>path.join(targetDir,d)).find(d=>fs.existsSync(d))
        if(distDir) {
          const zipName=`${repoName}-win-desktop.zip`
          await createZipArchive(distDir,path.join(outputsDir,zipName),{platform,env,execRunner})
          packaged.push(`outputs/${zipName}`)
        }
      }
      return {ok:true,kind,summary:`Win 桌面工程打包完成（${packaged.join(', ') || '无产物'}）`,packaged}
    }
    const iss=top.find(f=>/\.iss$/i.test(f))
    if(iss) {
      await execRunner('iscc.exe',[iss],{cwd:targetDir,env,timeout:240000})
      const installers=findMatchingFiles(targetDir,name=>/\.exe$/i.test(name),3)
      if(installers.length) {
        fs.copyFileSync(installers[0].path,path.join(outputsDir,installers[0].name))
        packaged.push(`outputs/${installers[0].name}`)
      }
      return {ok:true,kind,summary:`Win InnoSetup 安装包构建完成（${packaged.join(', ') || 'OK'}）`,packaged}
    }
  }

  return {ok:true,kind,summary:'静态或纯文本仓库，无需额外编译步骤',packaged}
}

const activeWinReleases=new Set()

export function getActiveWinReleases() {
  return [...activeWinReleases]
}

export async function runWinReleasePipeline(cfg,payload,{
  platform=process.platform,
  execRunner=defaultExecRunner
}={}) {
  const taskId=String(payload.task_id || '').trim()
  if(!taskId) fail('缺少 task_id',400,'missing_task_id')
  if(activeWinReleases.has(taskId)) {
    fail('该任务正在 Win 节点发布中（活跃发布锁生效）',409,'release_already_running')
  }
  activeWinReleases.add(taskId)
  try {
    const paths=workspacePaths(cfg.workerRoot,taskId)
    fs.mkdirSync(paths.outputsDir,{recursive:true})
    const repoDir=payload.repository && fs.existsSync(payload.repository) ? fs.realpathSync(payload.repository) : null
    const wtDir=fs.existsSync(paths.repoDir) ? paths.repoDir : null
    const targetDir=repoDir || wtDir
    if(!targetDir) {
      return {ok:true,skipped:true,state:'succeeded',build_summary:'无关联代码仓库，跳过 Win 发布',packaged_files:[],push_status:'skipped'}
    }
    const kind=detectWinProjectKind(targetDir)
    if(kind==='macos_app_script' || kind==='macos_app') {
      fail('macOS .app 类工程不支持在 Win 节点构建发布',409,'win_macos_project_unsupported')
    }
    const env=buildWinToolchainEnv(cfg)
    const gitBin=cfg.gitBinary
    const branchName=`agent-task/${taskId}`
    let landed=false
    let testGateSummary='已跳过测试门禁'
    let mergedBranch=null
    let commit=null
    let uiSmoke=null
    let changedFiles=[]

    // Step 1: Test gate + commit + merge isolated worktree into target repo main branch
    if(payload.auto_land!==false && wtDir && repoDir && wtDir!==repoDir) {
      const wtOutputs=path.join(wtDir,'outputs')
      const outStat=fs.lstatSync(wtOutputs,{throwIfNoEntry:false})
      if(outStat && !outStat.isSymbolicLink() && outStat.isDirectory()) {
        let trackedOut=''
        try {trackedOut=String((await execRunner(gitBin,buildWinGitArgs(wtDir,['ls-files','--','outputs'],{platform,useWinCredMan:false}),{cwd:wtDir,env})).stdout || '').trim()} catch {}
        if(!trackedOut) {
          const copyWalk=(srcCur,relPrefix)=>{
            for(const entry of fs.readdirSync(srcCur,{withFileTypes:true})) {
              const srcFull=path.join(srcCur,entry.name)
              const relSub=relPrefix ? `${relPrefix}/${entry.name}` : entry.name
              const lst=fs.lstatSync(srcFull,{throwIfNoEntry:false})
              if(!lst || lst.isSymbolicLink()) continue
              const destFull=path.join(paths.outputsDir,relSub)
              if(lst.isDirectory()) {
                fs.mkdirSync(destFull,{recursive:true})
                copyWalk(srcFull,relSub)
              } else if(lst.isFile()) {
                fs.mkdirSync(path.dirname(destFull),{recursive:true})
                if(!fs.existsSync(destFull)) fs.copyFileSync(srcFull,destFull)
              }
            }
          }
          copyWalk(wtOutputs,'')
          fs.rmSync(wtOutputs,{recursive:true,force:true})
        }
      }
      if(payload.run_tests!==false) {
        const gate=await runWinTestGate(wtDir,cfg,{repoDir,env,platform,execRunner})
        testGateSummary=gate.summary
      }
      const wtStatus=String((await execRunner(gitBin,buildWinGitArgs(wtDir,['status','--porcelain'],{platform,useWinCredMan:false}),{cwd:wtDir,env})).stdout || '').trim()
      if(wtStatus) {
        await execRunner(gitBin,buildWinGitArgs(wtDir,['add','-A'],{platform,useWinCredMan:false}),{cwd:wtDir,env})
        const cleanTitle=String(payload.title || 'Win 节点交付').replace(/\s+/g,' ').trim().slice(0,72)
        await execRunner(gitBin,buildWinGitArgs(wtDir,['-c','user.name=Agent Console Win','-c','user.email=win-worker@agent-console.local','commit','-m',`feat(win): ${cleanTitle} (#${taskId.slice(0,8)})`],{platform,useWinCredMan:false}),{cwd:wtDir,env})
      }
      if(kind==='agent_console') {
        const runGit=(cwd,args)=>execRunner(gitBin,buildWinGitArgs(cwd,args,{platform,useWinCredMan:false}),{cwd,env})
        const main=String((await runGit(repoDir,['rev-parse','HEAD'])).stdout).trim()
        let base
        try {base=String((await runGit(wtDir,['merge-base','HEAD',main])).stdout).trim()}
        catch {
          await runGit(wtDir,['fetch','--no-write-fetch-head',repoDir,'HEAD'])
          base=String((await runGit(wtDir,['merge-base','HEAD',main])).stdout).trim()
        }
        changedFiles=String((await runGit(wtDir,['diff','--name-only','-z',base,'HEAD'])).stdout || '').split('\0').filter(Boolean)
        if(changedFiles.some(file=>file.startsWith('hub/src/dashboard/'))) {
          const installed=fileURLToPath(new URL('../../hub/scripts/ui-smoke.mjs',import.meta.url))
          const candidateScript=path.join(wtDir,'hub','scripts','ui-smoke.mjs')
          const script=fs.existsSync(installed) ? installed : candidateScript
          const dashboard=path.join(wtDir,'hub','src','dashboard')
          let stdout
          try {
            ;({stdout}=await execRunner(process.execPath,[script,'--dashboard-dir',dashboard],{cwd:wtDir,env,timeout:23000}))
          } catch(error) {stdout=error.stdout}
          try {uiSmoke=JSON.parse(stdout)} catch {}
          const candidate=String((await runGit(wtDir,['rev-parse','HEAD'])).stdout).trim()
          uiSmoke={ran:false,passed:false,skipped:false,...uiSmoke,candidate}
          if(!uiSmoke.passed && !uiSmoke.skipped) {
            const summary=redactWorkerText((uiSmoke.errors || []).join('\n'),cfg).slice(0,2000) || '页面实测进程异常退出'
            return {ok:false,stage:'test',code:'land_ui_smoke_failed',error:summary,ui_smoke:{
              ...uiSmoke,errors:[summary]
            }}
          }
        }
      }
      // Check if worktree branch belongs to repoDir (worktree) or is a separate clone (fetch branch)
      try {
        await execRunner(gitBin,buildWinGitArgs(repoDir,['merge','--ff-only',branchName],{platform,useWinCredMan:false}),{cwd:repoDir,env})
        landed=true
      } catch {
        try {
          await execRunner(gitBin,buildWinGitArgs(repoDir,['fetch',wtDir,branchName],{platform,useWinCredMan:false}),{cwd:repoDir,env})
          await execRunner(gitBin,buildWinGitArgs(repoDir,['-c','user.name=Agent Console Win','-c','user.email=win-worker@agent-console.local','merge','--no-edit','FETCH_HEAD'],{platform,useWinCredMan:false}),{cwd:repoDir,env})
          landed=true
        } catch(e) {
          try {await execRunner(gitBin,buildWinGitArgs(repoDir,['merge','--abort'],{platform,useWinCredMan:false}),{cwd:repoDir,env})} catch {}
          fail('Win 节点合入主分支冲突，已自动回滚：'+redactWorkerText(e.stderr || e.message,cfg).slice(0,260),409,'land_merge_conflict')
        }
      }
      try {await execRunner(gitBin,buildWinGitArgs(repoDir,['worktree','remove','--force',wtDir],{platform,useWinCredMan:false}),{cwd:repoDir,env})} catch {}
      try {await execRunner(gitBin,buildWinGitArgs(repoDir,['branch','-d',branchName],{platform,useWinCredMan:false}),{cwd:repoDir,env})} catch {}
    }

    if(repoDir && fs.existsSync(path.join(repoDir,'.git'))) {
      try {commit=String((await execRunner(gitBin,buildWinGitArgs(repoDir,['rev-parse','--short','HEAD'],{platform,useWinCredMan:false}),{cwd:repoDir,env})).stdout || '').trim()} catch {}
      try {mergedBranch=String((await execRunner(gitBin,buildWinGitArgs(repoDir,['rev-parse','--abbrev-ref','HEAD'],{platform,useWinCredMan:false}),{cwd:repoDir,env})).stdout || '').trim()} catch {}
    }

    // Step 2: Win build & package into workspace outputs/
    const buildRes=await runWinBuildAndPackage({
      targetDir:repoDir || targetDir,
      outputsDir:paths.outputsDir,
      cfg,
      env,
      platform,
      execRunner
    })

    // Encode packaged files so Hub registers them into install package panel
    const artifactUploads=[]
    for(const rel of buildRes.packaged) {
      const full=path.resolve(paths.workspace,rel)
      if(!fs.existsSync(full)) continue
      const st=fs.statSync(full)
      if(st.isFile() && st.size<=20*1024*1024) {
        artifactUploads.push({path:rel,content_base64:fs.readFileSync(full).toString('base64'),size:st.size})
      }
    }

    // Step 3: Non-GUI push to origin via Windows Credential Manager
    let pushRes={status:'skipped',mode:'wincredman',detail:'已按参数跳过远端推送'}
    if(repoDir && payload.auto_push!==false) {
      pushRes=await pushOriginNonGui(repoDir,{
        branch:mergedBranch,
        gitBinary:gitBin,
        platform,
        cfg,
        env,
        execRunner
      })
    }

    return {
      ok:true,
      state:pushRes.status==='failed' ? 'partial' : 'succeeded',
      stage:'done',
      node:cfg.nodeId,
      landed,
      project_kind:buildRes.kind,
      commit,
      branch:pushRes.branch || mergedBranch,
      test_gate:testGateSummary,
      changed_files:changedFiles,
      ...(uiSmoke ? {ui_smoke:uiSmoke} : {}),
      build_summary:buildRes.summary,
      packaged_files:buildRes.packaged,
      artifact_uploads:artifactUploads,
      push_status:pushRes.status,
      push_detail:pushRes.detail,
      git_credential_mode:pushRes.mode || 'wincredman'
    }
  } finally {
    activeWinReleases.delete(taskId)
  }
}
