import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import {execFileSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {eventStream} from '../src/ws.mjs'
import {
  classifyLandedFiles,
  detectProjectReleaseKind,
  DrainReloader,
  landTaskWorktree,
  runTaskReleasePipeline,
  runWorktreeTestGate,
  writeZipWithParentSync
} from '../src/self-iterate.mjs'

function makeRoot(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-self-iter-'))
  for(const dir of ['data','logs','workspaces','alice-inbox','alice-outbox']) fs.mkdirSync(path.join(root,dir))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return root
}

test('自迭代底座：落仓前单测门禁拦截坏改动、通过后快进合入主分支并回收 Worktree',async t=>{
  assert.equal(classifyLandedFiles([]),'none')
  assert.equal(classifyLandedFiles(['hub/src/dashboard/dashboard.js','hub/src/dashboard/dashboard.css']),'hot_assets')
  assert.equal(classifyLandedFiles(['hub/src/dashboard/dashboard.js','hub/src/server.mjs']),'drain_restart')
  assert.equal(classifyLandedFiles(['README.md']),'hot_config')

  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())

  const repo=path.join(root,'self-repo')
  fs.mkdirSync(path.join(repo,'hub/test'),{recursive:true})
  fs.mkdirSync(path.join(repo,'hub/src/dashboard'),{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',repo])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',repo,'config','user.email','test@local'])
  fs.writeFileSync(path.join(repo,'hub/package.json'),JSON.stringify({name:'demo-hub',type:'module'}))
  fs.writeFileSync(path.join(repo,'hub/src/feature.mjs'),'export const val = 1\n')
  fs.writeFileSync(path.join(repo,'hub/test/feature.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import {val} from '../src/feature.mjs'; test('ok',()=>{assert.equal(val,1)})\n")
  execFileSync('/usr/bin/git',['-C',repo,'add','.'])
  execFileSync('/usr/bin/git',['-C',repo,'commit','-m','init'])

  let mode='broken'
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890'},()=>{},{
    root,
    source:{usage:()=>[],snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{issue:async id=>({id:'k_'+id.slice(0,6),key:'sk-1'}),revoke:async()=>{}},
    executor:async({cwd,workspace,beforeRequest})=>{
      beforeRequest()
      if(mode==='broken') {
        fs.writeFileSync(path.join(cwd,'hub/src/feature.mjs'),'export const val = 999\n')
      } else {
        fs.writeFileSync(path.join(cwd,'hub/src/feature.mjs'),'export const val = 2\n')
        fs.writeFileSync(path.join(cwd,'hub/test/feature.test.mjs'),
          "import test from 'node:test'; import assert from 'node:assert/strict'; import {val} from '../src/feature.mjs'; test('ok2',()=>{assert.equal(val,2)})\n")
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Done\n')
      return {detail:'ok'}
    }
  })
  d.recommend=()=>({candidates:[{provider:'codearts',model:'deepseek-v4.1-flash',account:'u1',account_id:'a1',kind:'free',token_limit:120000,cost_limit_usd:0}],traces:[]})

  // 1) Failing test inside worktree blocks landing without polluting main
  const badTask=l.tx(()=>l.create({title:'坏改动验证',description:'测试拦截',assignee:'whale',repository:repo}))
  d.start(badTask.id)
  await d.jobs.get(badTask.id).done
  assert.throws(()=>landTaskWorktree(l,d,badTask.id),/land_not_approved|仅允许将「已通过」/)
  d.review(badTask.id,'approve','先通过人工看门禁')
  assert.throws(()=>landTaskWorktree(l,d,badTask.id),err=>err.code==='land_tests_failed')
  assert.equal(fs.readFileSync(path.join(repo,'hub/src/feature.mjs'),'utf8'),'export const val = 1\n')
  // Clean up bad worktree before testing good task
  execFileSync('/usr/bin/git',['-C',repo,'worktree','remove','--force',l.task(badTask.id).worktree_path])

  // 2) Passing test gate commits uncommitted worktree changes, fast-forwards main, cleans worktree & logs 已落仓
  mode='valid'
  const goodTask=l.tx(()=>l.create({title:'好改动落仓',description:'更新 val=2 并同步单测',assignee:'whale',repository:repo}))
  d.start(goodTask.id)
  await d.jobs.get(goodTask.id).done
  d.review(goodTask.id,'approve','验收通过')
  const gate=runWorktreeTestGate(l.task(goodTask.id).worktree_path)
  assert.equal(gate.passed,true)

  const landed=landTaskWorktree(l,d,goodTask.id,{actor:'admin'})
  assert.equal(landed.landed,true)
  assert.equal(landed.mode,'drain_restart')
  assert.equal(fs.readFileSync(path.join(repo,'hub/src/feature.mjs'),'utf8'),'export const val = 2\n')
  assert.equal(l.task(goodTask.id).worktree_path,null,'落仓后自动回收 worktree_path')
  const evs=l.events(goodTask.id)
  assert.ok(evs.some(e=>e.event==='已落仓'))
})

test('平滑热更新与断线重连：静态资源热推送、活跃任务排空重启及 WebSocket 1012/hello 协议',async t=>{
  const broadcasted=[]
  const fakeDispatcher={jobs:new Map([['t1',{done:Promise.resolve()}]])}
  let shutdownCount=0
  const reloader=new DrainReloader({
    dispatcher:fakeDispatcher,
    stream:{broadcast:ev=>broadcasted.push(ev)},
    onShutdown:()=>{shutdownCount++}
  })

  // 1) Frontend hot_assets broadcasts assets_updated without shutting down
  const hot=reloader.trigger({reason:'UI 更新',mode:'hot_assets'})
  assert.equal(hot.scheduled,false)
  assert.equal(hot.mode,'hot_assets')
  assert.equal(broadcasted.at(-1).event,'assets_updated')
  assert.equal(shutdownCount,0)

  // 2) Backend drain_restart waits while jobs.size > 0, then broadcasts hub_restarting and shuts down once drained
  const drain=reloader.trigger({reason:'后端更新',mode:'drain_restart'})
  assert.equal(drain.scheduled,true)
  assert.equal(broadcasted.at(-1).event,'hub_draining')
  await sleep(220)
  assert.equal(shutdownCount,0,'活跃任务执行中严禁强杀重启')

  fakeDispatcher.jobs.clear()
  await sleep(600)
  assert.ok(broadcasted.some(e=>e.event==='hub_restarting' && e.retry_ms===700))
  assert.equal(shutdownCount,1)

  // 3) WebSocket helloPayload & 1012 Service Restart close code
  const ws=eventStream()
  const srv=http.createServer()
  srv.on('upgrade',(req,s,head)=>{
    ws.upgrade(req,s,head,true,{event:'hub_hello',pid:12345,asset_hash:'abc123'})
  })
  await new Promise(r=>srv.listen(0,'127.0.0.1',r))
  t.after(()=>srv.close())
  const port=srv.address().port

  const frames=[]
  await new Promise((resolve,reject)=>{
    const sock=net.connect(port,'127.0.0.1',()=>{
      sock.write([
        'GET /events HTTP/1.1',
        'Host: 127.0.0.1:'+port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        '\r\n'
      ].join('\r\n'))
    })
    let buf=Buffer.alloc(0), upgraded=false
    sock.on('data',chunk=>{
      buf=Buffer.concat([buf,chunk])
      if(!upgraded) {
        const idx=buf.indexOf('\r\n\r\n')
        if(idx===-1) return
        upgraded=true
        buf=buf.subarray(idx+4)
      }
      while(buf.length>=2) {
        const op=buf[0]&0x0f, len=buf[1]&0x7f
        if(buf.length<2+len) break
        const payload=buf.subarray(2,2+len)
        buf=buf.subarray(2+len)
        frames.push({op,payload})
        if(frames.length===1) ws.close()
      }
    })
    sock.on('end',resolve)
    sock.on('error',reject)
  })
  assert.equal(frames[0].op,1)
  assert.equal(JSON.parse(frames[0].payload.toString('utf8')).event,'hub_hello')
  const closeFrame=frames.find(f=>f.op===8)
  assert.ok(closeFrame)
  assert.equal(closeFrame.payload.readUInt16BE(0),1012,'关闭帧状态码为 1012 Service Restart')
})

test('全项目验收自动合入编译打包与推送：覆盖 Node dist.zip + git push、Android APK 归集、macOS .app.zip 签名打包与排空锁',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())

  // 1) Setup bare origin remote + Node project with pure-node test & build scripts
  const bareOrigin=path.join(root,'origin-node.git')
  execFileSync('/usr/bin/git',['init','--bare','-b','main',bareOrigin])
  const nodeRepo=path.join(root,'node-web-app')
  fs.mkdirSync(nodeRepo,{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',nodeRepo])
  execFileSync('/usr/bin/git',['-C',nodeRepo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',nodeRepo,'config','user.email','test@local'])
  execFileSync('/usr/bin/git',['-C',nodeRepo,'remote','add','origin',bareOrigin])
  fs.writeFileSync(path.join(nodeRepo,'package.json'),JSON.stringify({
    name:'node-web-app',
    type:'module',
    scripts:{
      test:'node --test app.test.mjs',
      build:'node build.mjs'
    }
  },null,2))
  fs.writeFileSync(path.join(nodeRepo,'index.mjs'),'export const greeting = "v1"\n')
  fs.writeFileSync(path.join(nodeRepo,'app.test.mjs'),
    'import test from "node:test"; import assert from "node:assert/strict"; import {greeting} from "./index.mjs"; test("g",()=>assert.ok(greeting.startsWith("v")))\n')
  fs.writeFileSync(path.join(nodeRepo,'build.mjs'),
    'import fs from "node:fs"; import {greeting} from "./index.mjs"; fs.mkdirSync("dist",{recursive:true}); fs.writeFileSync("dist/bundle.js",`console.log(${JSON.stringify(greeting)})\\n`)\n')
  execFileSync('/usr/bin/git',['-C',nodeRepo,'add','.'])
  execFileSync('/usr/bin/git',['-C',nodeRepo,'commit','-m','init node repo'])
  execFileSync('/usr/bin/git',['-C',nodeRepo,'push','-u','origin','main'])
  assert.equal(detectProjectReleaseKind(nodeRepo),'node_package')

  let releasePromise=null
  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890'},()=>{},{
    root,
    source:{usage:()=>[],snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{issue:async id=>({id:'k_'+id.slice(0,6),key:'sk-1'}),revoke:async()=>{}},
    executor:async({cwd,workspace,beforeRequest})=>{
      beforeRequest()
      if(fs.existsSync(path.join(cwd,'index.mjs'))) {
        fs.writeFileSync(path.join(cwd,'index.mjs'),'export const greeting = "v2-released"\n')
      } else if(fs.existsSync(path.join(cwd,'gradlew'))) {
        fs.writeFileSync(path.join(cwd,'src.txt'),'updated android\n')
      } else if(fs.existsSync(path.join(cwd,'Tools/build.sh'))) {
        fs.writeFileSync(path.join(cwd,'Sources/main.swift'),'print("v2")\n')
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# 交付完成\n')
      return {detail:'ok'}
    }
  })
  d.recommend=()=>({candidates:[{provider:'codearts',model:'deepseek-v4.1-flash',account:'u1',account_id:'a1',kind:'free',token_limit:120000,cost_limit_usd:0}],traces:[]})
  assert.equal(d.policy().autoReleaseOnApprove,true)

  d.onTaskApprovedHook=taskId=>{
    releasePromise=runTaskReleasePipeline(l,d,taskId,{
      hubRoot:root,
      actor:'hub',
      autoLand:true,
      runTests:true,
      autoPush:true,
      allowSystemAppReplace:false
    })
  }

  const nodeTask=l.tx(()=>l.create({title:'升级 Node 应用并自动出包推送',description:'升级 greeting=v2',assignee:'whale',repository:nodeRepo}))
  d.start(nodeTask.id)
  await d.jobs.get(nodeTask.id).done
  d.review(nodeTask.id,'approve','验收通过自动发布')
  await Promise.resolve()
  assert.ok(releasePromise,'验收通过自动触发后台合入编译与推送流水线')
  const nodeRelRes=await releasePromise
  assert.equal(nodeRelRes.ok,true)
  assert.equal(nodeRelRes.release.state,'succeeded')
  assert.equal(nodeRelRes.release.push_status,'pushed')
  assert.ok(nodeRelRes.release.packaged_files.includes('outputs/node-web-app-dist.zip'))

  const updatedNodeTask=l.task(nodeTask.id)
  assert.equal(updatedNodeTask.worktree_path,null)
  assert.ok(updatedNodeTask.artifacts.includes('outputs/node-web-app-dist.zip'),'构建 zip 自动注册到任务产物清单')
  const manifest=d.manifestDetail(nodeTask.id)
  assert.ok(manifest.packages.some(p=>p.name==='outputs/node-web-app-dist.zip'),'自动出现在独立安装包与资源包面板')
  const remoteHead=execFileSync('/usr/bin/git',['-C',bareOrigin,'rev-parse','--short','main'],{encoding:'utf8'}).trim()
  const localHead=execFileSync('/usr/bin/git',['-C',nodeRepo,'rev-parse','--short','main'],{encoding:'utf8'}).trim()
  assert.equal(remoteHead,localHead,'合入后的最新提交已自动 git push 到远端 origin/main')

  // 2) Android Gradle project: auto-runs ./gradlew assembleDebug and collects built APK into outputs/
  const androidRepo=path.join(root,'photo-filter-demo')
  fs.mkdirSync(androidRepo,{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',androidRepo])
  execFileSync('/usr/bin/git',['-C',androidRepo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',androidRepo,'config','user.email','test@local'])
  const gradlewPath=path.join(androidRepo,'gradlew')
  fs.writeFileSync(gradlewPath,[
    '#!/bin/sh',
    'set -e',
    'mkdir -p app/build/outputs/apk/debug',
    'printf "PK\\003\\004demo-apk-payload" > app/build/outputs/apk/debug/app-debug.apk',
    'exit 0'
  ].join('\n'),{mode:0o755})
  fs.writeFileSync(path.join(androidRepo,'src.txt'),'init\n')
  execFileSync('/usr/bin/git',['-C',androidRepo,'add','.'])
  execFileSync('/usr/bin/git',['-C',androidRepo,'commit','-m','init android'])
  assert.equal(detectProjectReleaseKind(androidRepo),'android_gradle')

  releasePromise=null
  const apkTask=l.tx(()=>l.create({title:'Android 滤镜应用自动出包',description:'修改后自动编译 APK',assignee:'whale',repository:androidRepo}))
  d.start(apkTask.id)
  await d.jobs.get(apkTask.id).done
  d.review(apkTask.id,'approve','通过并自动打 APK')
  await Promise.resolve()
  const apkRelRes=await releasePromise
  assert.equal(apkRelRes.ok,true)
  assert.equal(apkRelRes.release.state,'succeeded')
  assert.ok(l.task(apkTask.id).artifacts.includes('outputs/photo-filter-demo-debug.apk'))
  assert.ok(d.manifestDetail(apkTask.id).packages.some(p=>p.name==='outputs/photo-filter-demo-debug.apk' && p.installable_android===true))

  // 3) macOS .app script project (macos_app_script): runs Tools/build.sh, verifies codesign, and packages .app.zip
  const macRepo=path.join(root,'DemoMacApp')
  fs.mkdirSync(path.join(macRepo,'Tools'),{recursive:true})
  fs.mkdirSync(path.join(macRepo,'Sources'),{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',macRepo])
  execFileSync('/usr/bin/git',['-C',macRepo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',macRepo,'config','user.email','test@local'])
  fs.writeFileSync(path.join(macRepo,'Package.swift'),'// swift-tools-version: 5.9\nlet name = "DemoMac"\nname: "DemoMac"\n')
  fs.writeFileSync(path.join(macRepo,'Sources/main.swift'),'print("v1")\n')
  fs.writeFileSync(path.join(macRepo,'Tools/build.sh'),[
    '#!/bin/bash',
    'set -e',
    'OUT_APP="$1"',
    'mkdir -p "$OUT_APP/Contents/MacOS"',
    'cat > "$OUT_APP/Contents/Info.plist" <<EOF',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '<key>CFBundleExecutable</key><string>DemoMac</string>',
    '<key>CFBundleIdentifier</key><string>local.demo.mac</string>',
    '<key>CFBundleName</key><string>DemoMac</string>',
    '<key>CFBundlePackageType</key><string>APPL</string>',
    '<key>CFBundleShortVersionString</key><string>1.0</string>',
    '<key>CFBundleVersion</key><string>1</string>',
    '</dict></plist>',
    'EOF',
    'if [ -x /usr/bin/true ]; then cp /usr/bin/true "$OUT_APP/Contents/MacOS/DemoMac"; else cp /bin/true "$OUT_APP/Contents/MacOS/DemoMac"; fi',
    'if [ -x /usr/bin/codesign ]; then /usr/bin/codesign --force --sign - "$OUT_APP"; fi'
  ].join('\n'),{mode:0o755})
  execFileSync('/usr/bin/git',['-C',macRepo,'add','.'])
  execFileSync('/usr/bin/git',['-C',macRepo,'commit','-m','init mac app'])
  assert.equal(detectProjectReleaseKind(macRepo),'macos_app_script')

  releasePromise=null
  const macTask=l.tx(()=>l.create({title:'macOS 桌面应用自动签名打包',description:'更新并构建 .app',assignee:'whale',repository:macRepo}))
  d.start(macTask.id)
  await d.jobs.get(macTask.id).done
  d.review(macTask.id,'approve','通过并自动打 Mac 包')
  await Promise.resolve()
  const macRelRes=await releasePromise
  assert.equal(macRelRes.ok,true)
  assert.equal(macRelRes.release.state,'succeeded')
  assert.ok(l.task(macTask.id).artifacts.includes('outputs/DemoMac.app.zip'))

  // 4) DrainReloader waits while activeReleases is non-empty
  let drainShut=0
  const drainReloader=new DrainReloader({
    dispatcher:{jobs:new Map()},
    stream:{broadcast:()=>{}},
    onShutdown:()=>{drainShut++}
  })
  drainReloader.activeReleases.add('rel-1')
  drainReloader.trigger({reason:'自迭代发布',mode:'drain_restart'})
  await sleep(220)
  assert.equal(drainShut,0,'正在执行自动编译推送期间严禁提前关停 Hub')
  drainReloader.activeReleases.delete('rel-1')
  await sleep(600)
  assert.equal(drainShut,1,'编译推送释放锁后立即平滑重启')

  const pureZip=path.join(root,'pure-node-test.zip')
  writeZipWithParentSync(path.join(nodeRepo,'dist'),pureZip)
  assert.ok(fs.statSync(pureZip).size>40,'纯 Node 跨平台 ZIP 兜底生成标准非空 PKZIP 归档')
  assert.equal(fs.readFileSync(pureZip).subarray(0,4).toString('binary'),'PK\x03\x04')
})

test('Node Worktree 门禁增强：复用主仓 node_modules 执行构建集成单测、缺失 dist 自动前置构建并归位 repository/outputs 产物',async t=>{
  const root=makeRoot(t), l=new Ledger(root)
  t.after(()=>l.db.close())

  // 1) Repo with gitignored node_modules + build / build:mock / test:integration + untracked repository/outputs/
  const webRepo=path.join(root,'tracking-web-demo')
  fs.mkdirSync(path.join(webRepo,'tests'),{recursive:true})
  fs.mkdirSync(path.join(webRepo,'node_modules','demo-bundler','bin'),{recursive:true})
  execFileSync('/usr/bin/git',['init','-b','main',webRepo])
  execFileSync('/usr/bin/git',['-C',webRepo,'config','user.name','Test'])
  execFileSync('/usr/bin/git',['-C',webRepo,'config','user.email','test@local'])

  fs.writeFileSync(path.join(webRepo,'.gitignore'),'node_modules/\ndist/\n')
  const bundlerCli=path.join(webRepo,'node_modules','.bin')
  fs.mkdirSync(bundlerCli,{recursive:true})
  const bundlerScript=path.join(webRepo,'node_modules','demo-bundler','bin','bundle.js')
  fs.writeFileSync(bundlerScript,[
    '#!/usr/bin/env node',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const mode = process.argv.includes("--mock") ? "mock" : "prod";',
    'const src = fs.readFileSync("src.js", "utf8");',
    'const outDir = mode === "mock" ? "dist/mock/assets" : "dist/assets";',
    'fs.mkdirSync(outDir, {recursive: true});',
    'fs.writeFileSync(mode === "mock" ? "dist/mock/index.html" : "dist/index.html", `<script src="/assets/app.js"></script>${src}`);',
    'fs.writeFileSync(path.join(outDir, "app.js"), src);'
  ].join('\n'),{mode:0o755})
  fs.symlinkSync('../demo-bundler/bin/bundle.js',path.join(bundlerCli,'demo-bundle'))

  fs.writeFileSync(path.join(webRepo,'package.json'),JSON.stringify({
    name:'tracking-web-demo',
    type:'module',
    scripts:{
      build:'demo-bundle',
      'build:mock':'demo-bundle --mock',
      test:'node --test tests/*.test.mjs',
      'test:integration':'npm run build && npm run build:mock && npm test'
    },
    devDependencies:{
      'demo-bundler':'1.0.0'
    }
  },null,2))
  fs.writeFileSync(path.join(webRepo,'package-lock.json'),JSON.stringify({name:'tracking-web-demo',lockfileVersion:3},null,2))
  fs.writeFileSync(path.join(webRepo,'src.js'),'export const theme = "v1"\n')
  fs.writeFileSync(path.join(webRepo,'tests','build-output.test.mjs'),[
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'test("prod and mock dist exist", () => {',
    '  assert.match(fs.readFileSync(new URL("../dist/index.html", import.meta.url), "utf8"), /assets\\/app\\.js/);',
    '  assert.ok(fs.readdirSync(new URL("../dist/assets/", import.meta.url)).includes("app.js"));',
    '  assert.ok(fs.readdirSync(new URL("../dist/mock/assets/", import.meta.url)).includes("app.js"));',
    '});'
  ].join('\n'))
  execFileSync('/usr/bin/git',['-C',webRepo,'add','.'])
  execFileSync('/usr/bin/git',['-C',webRepo,'commit','-m','init tracking web demo'])

  const d=new Dispatcher(l,{token:'fixture-secret-token-value-1234567890'},()=>{},{
    root,
    source:{usage:()=>[],snapshot:()=>({providers:[],rows:[]}),publicSnapshot:()=>({providers:[],rows:[]})},
    gateway:{issue:async id=>({id:'k_'+id.slice(0,6),key:'sk-1'}),revoke:async()=>{}},
    executor:async({task,cwd,workspace,beforeRequest})=>{
      beforeRequest()
      fs.writeFileSync(path.join(cwd,'src.js'),`export const theme = "rollback-${task.id.slice(0,6)}"\n`)
      // Simulate executor writing deliverable report into <worktree>/outputs/ instead of <workspace>/outputs/
      fs.mkdirSync(path.join(cwd,'outputs','shots'),{recursive:true})
      fs.writeFileSync(path.join(cwd,'outputs','EXEC-REPORT.md'),'# 执行报告\n验证通过\n')
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'见 outputs/EXEC-REPORT.md\n')
      return {detail:'ok'}
    }
  })
  d.recommend=()=>({candidates:[{provider:'codearts',model:'deepseek-v4.1-flash',account:'u1',account_id:'a1',kind:'free',token_limit:120000,cost_limit_usd:0}],traces:[]})

  const webTask=l.tx(()=>l.create({title:'回退页面视觉并验证构建预算',description:'更新 src.js',assignee:'whale',repository:webRepo}))
  d.start(webTask.id)
  await d.jobs.get(webTask.id).done
  assert.ok(l.task(webTask.id).artifacts.includes('repository/outputs/EXEC-REPORT.md'))
  d.review(webTask.id,'approve','验收通过')

  const relRes=await runTaskReleasePipeline(l,d,webTask.id,{
    hubRoot:root,
    actor:'hub',
    autoLand:true,
    runTests:true,
    autoPush:false,
    allowSystemAppReplace:false
  })
  assert.equal(relRes.ok,true)
  assert.equal(relRes.release.state,'succeeded')
  assert.equal(fs.existsSync(path.join(webRepo,'outputs')),false,'误写到 worktree 内的 outputs/ 严禁合入污染主仓库')
  const trackedFiles=execFileSync('/usr/bin/git',['-C',webRepo,'ls-files'],{encoding:'utf8'}).split('\n').filter(Boolean)
  assert.equal(trackedFiles.some(f=>f.startsWith('outputs/') || f.startsWith('node_modules') || f.startsWith('dist/')),false)

  const settledWebTask=l.task(webTask.id)
  assert.ok(settledWebTask.artifacts.includes('outputs/EXEC-REPORT.md'),'repository/outputs/* 已自动归位并重写为工作区 outputs/*')
  assert.equal(settledWebTask.artifacts.some(a=>a.startsWith('repository/outputs/')),false)
  assert.ok(settledWebTask.artifacts.includes('outputs/tracking-web-demo-dist.zip'))
  assert.equal(fs.existsSync(path.join(root,'workspaces',webTask.id,'outputs','EXEC-REPORT.md')),true)

  // 2) Fallback when package.json has no test:integration script but npm test hits ENOENT on dist/ and dist/mock/
  const fallbackRepo=path.join(root,'fallback-dist-demo')
  fs.cpSync(webRepo,fallbackRepo,{recursive:true})
  fs.rmSync(path.join(fallbackRepo,'dist'),{recursive:true,force:true})
  const fbPkg=JSON.parse(fs.readFileSync(path.join(fallbackRepo,'package.json'),'utf8'))
  delete fbPkg.scripts['test:integration']
  fs.writeFileSync(path.join(fallbackRepo,'package.json'),JSON.stringify(fbPkg,null,2))
  execFileSync('/usr/bin/git',['-C',fallbackRepo,'add','package.json'])
  execFileSync('/usr/bin/git',['-C',fallbackRepo,'commit','-m','drop test:integration'])
  const fbWt=path.join(root,'fb-wt')
  execFileSync('/usr/bin/git',['-C',fallbackRepo,'worktree','add','-b','agent-task/fb',fbWt,'HEAD'])
  const fbGate=runWorktreeTestGate(fbWt)
  assert.equal(fbGate.passed,true)
  assert.match(fbGate.summary,/前置构建与单测门禁通过/)
  assert.equal(fs.lstatSync(path.join(fbWt,'node_modules'),{throwIfNoEntry:false}),undefined,'门禁结束后自动移除临时 node_modules 软链')
  assert.equal(fs.existsSync(path.join(fbWt,'dist')),false,'门禁结束后自动清理临时 dist/')

  // 3) Async silent release pipeline does not block the Node event loop while test gate runs, and emits completion event
  const asyncTask=l.tx(()=>l.create({title:'异步静默合入与发布通知校验',description:'验证不阻塞事件循环',assignee:'whale',repository:webRepo}))
  d.start(asyncTask.id)
  await d.jobs.get(asyncTask.id).done
  d.review(asyncTask.id,'approve','验收通过')
  const observedEvents=[]
  const origEvent=l.event.bind(l)
  l.event=(tid,actor,ev,detail)=>{
    if(tid===asyncTask.id) observedEvents.push({event:ev,detail})
    return origEvent(tid,actor,ev,detail)
  }
  let timerTicksDuringRelease=0
  const tickTimer=setInterval(()=>{timerTicksDuringRelease++},15)
  const asyncRelPromise=runTaskReleasePipeline(l,d,asyncTask.id,{
    hubRoot:root,
    actor:'admin',
    autoLand:true,
    runTests:true,
    autoPush:false,
    allowSystemAppReplace:false
  })
  await sleep(30)
  assert.equal(l.task(asyncTask.id).spec?.release?.state,'running','启动后立即标记后台静默 running 态')
  const asyncRel=await asyncRelPromise
  clearInterval(tickTimer)
  assert.equal(asyncRel.ok,true)
  assert.equal(asyncRel.landed,true)
  assert.ok(timerTicksDuringRelease>=2,'异步静默合入单测与打包期间严禁同步阻塞 Hub 事件循环')
  assert.ok(observedEvents.some(e=>e.event==='自动发布完成'),'静默发布成功后触发自动发布完成事件供前端/客户端通知')
})
