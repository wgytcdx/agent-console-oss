import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {syncTodayQuarantineFromHistory} from '../src/daily-quarantine.mjs'
import {inspectOnboardingStatus} from '../src/onboarding.mjs'
import {formatOnboardingTextReport} from '../scripts/setup.mjs'
import {resolveAndroidRelease} from '../src/app-update.mjs'
import {executeMcpTool} from '../src/mcp-server.mjs'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {NodeManager} from '../src/nodes.mjs'
import {normalizeTitle} from '../src/title-normalizer.mjs'
import {normalizeWorkerConfig,resolveBundledWinCodexBinary} from '../../win-worker/src/config.mjs'
import {probeWinAgyAuth} from '../../win-worker/src/health.mjs'
import {runAntigravityWin,runDshWin} from '../../win-worker/src/executors.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'

test('v0.13.2 #1: daily-quarantine watermark prevents >500 usage rows ring-eviction re-counting loop',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    const baseMs=Date.parse('2026-12-06T01:00:00.000Z')
    const now=new Date('2026-12-06T08:00:00.000Z')
    const usage=[]
    for(let i=0;i<620;i++) {
      usage.push({
        requestId:`req-${i}`,
        ts:new Date(baseMs+i*1000).toISOString(),
        provider:'codex',
        model:'gpt-6.2-sol',
        status:429,
        err:'HTTP 429 rate limited'
      })
    }

    // Repeated polls over the same >500 usage array MUST NOT re-count older rows
    syncTodayQuarantineFromHistory(db,{usage,now})
    syncTodayQuarantineFromHistory(db,{usage,now})
    syncTodayQuarantineFromHistory(db,{usage,now})

    const row=db.prepare("SELECT fail_count,banned FROM model_daily_quarantine WHERE scope_key='codex/gpt-6.2-sol'").get()
    assert.equal(row.fail_count,620,'each distinct error row must be counted once across repeated polls')
    assert.equal(row.banned,1)

    // Appending 3 newer error rows only increments by 3
    for(let i=620;i<623;i++) {
      usage.push({
        requestId:`req-${i}`,
        ts:new Date(baseMs+i*1000).toISOString(),
        provider:'codex',
        model:'gpt-6.2-sol',
        status:503,
        err:'HTTP 503 upstream'
      })
    }
    syncTodayQuarantineFromHistory(db,{usage,now})
    const rowAfter=db.prepare("SELECT fail_count FROM model_daily_quarantine WHERE scope_key='codex/gpt-6.2-sol'").get()
    assert.equal(rowAfter.fail_count,623)
  } finally {
    db.close()
  }
})

test('v0.13.2 #2: onboarding detects fallback CLI paths under stripped launchd PATH, real Feishu/Win config, and dynamic setup version',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0132-ob-'))
  const origPath=process.env.PATH
  try {
    const fakeBin=path.join(tmp,'custom-cli.sh')
    fs.writeFileSync(fakeBin,'#!/bin/sh\necho "custom-cli 2.0.0"\n',{mode:0o755})
    fs.writeFileSync(path.join(tmp,'config.json'),JSON.stringify({
      token:'t'.repeat(40),
      port:42861,
      tailscaleIp:'100.64.0.1',
      phase1:{codexCommand:fakeBin},
      phase2:{agyCommand:fakeBin,sweepFeishuRecipient:['oc','1234567890abcdef'].join('_')},
      grok:{command:fakeBin},
      nodes:{win:{tailscaleIp:'100.64.0.2',hostname:'win-box'}}
    }),{mode:0o600})

    process.env.PATH='/usr/bin:/bin'
    const cfg=JSON.parse(fs.readFileSync(path.join(tmp,'config.json'),'utf8'))
    const report=inspectOnboardingStatus({
      cfg,
      root:tmp,
      nodes:{get:id=>id==='win' ? {id:'win',name:'win-box',tailscale_ip:'100.64.0.2',online:true} : null},
      repoRootHint:'/Users/example/agent-console'
    })
    const cliComp=report.optional_components.find(c=>c.id==='local_clis')
    assert.equal(cliComp.enabled,true)
    assert.match(cliComp.status,/Codex: 已安装 · AGY: 已安装 · Grok: 已安装/)

    const feishuComp=report.optional_components.find(c=>c.id==='notifications_and_feishu')
    assert.equal(feishuComp.enabled,true)
    assert.match(feishuComp.status,/飞书: 已配置/)

    const nodeComp=report.optional_components.find(c=>c.id==='multi_node')
    assert.equal(nodeComp.enabled,true)
    assert.match(nodeComp.status,/Win 节点: 已在线 \(win-box\)/)

    const expectedPkgVer=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version
    const textReport=formatOnboardingTextReport(report,{cfgPath:'hub/config.json'})
    assert.doesNotMatch(textReport,/v0\.12\.1/)
    assert.ok(textReport.includes(`v${expectedPkgVer}`),'setup banner must match hub/package.json version')
  } finally {
    process.env.PATH=origPath
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.2 #3: app-update never pairs newer git COMMIT_EDITMSG version notes with an older APK binary',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0132-apk-'))
  try {
    const gitDir=path.join(tmp,'.git')
    const hubDir=path.join(tmp,'hub')
    const apkDir=path.join(tmp,'android','app','build','outputs','apk','debug')
    fs.mkdirSync(gitDir,{recursive:true})
    fs.mkdirSync(hubDir,{recursive:true})
    fs.mkdirSync(apkDir,{recursive:true})

    fs.writeFileSync(path.join(gitDir,'COMMIT_EDITMSG'),'feat(v0.13.2): newer commit note that does not match 0.13.0 APK\n')
    fs.writeFileSync(path.join(tmp,'README.md'),'# Demo\n\n## Changelog\n- **v0.13.0 安静版视觉改版（Web & Android Build 54）**（2026-12-05）\n')
    fs.writeFileSync(path.join(apkDir,'app-debug.apk'),'dummy-apk-payload')
    fs.writeFileSync(path.join(apkDir,'output-metadata.json'),JSON.stringify({
      elements:[{versionCode:54,versionName:'0.13.0',outputFile:'app-debug.apk'}]
    }))

    const rel=resolveAndroidRelease({hubRoot:hubDir,apkDir})
    assert.equal(rel.version_code,54)
    assert.equal(rel.version_name,'0.13.0')
    assert.doesNotMatch(rel.notes,/v0\.13\.2/)
    assert.match(rel.notes,/v0\.13\.0/)
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.2 #4: MCP parameter aliases (flat plugin_manage, id, message, reply_markdown, answer-question) & clean localTitle truncation',async()=>{
  const calls=[]
  const mockApi=async req=>{
    calls.push(req)
    return {status:200,data:{ok:true}}
  }

  await executeMcpTool('plugin_manage',{operation:'upsert_agent',id:'my-bot',name:'Bot',driver:'mcp-worker'},{callApi:mockApi})
  assert.equal(calls[0].path,'/api/plugins/agents')
  assert.equal(calls[0].body.id,'my-bot')

  await executeMcpTool('task_report_progress',{id:'t-1',message:'halfway done'},{callApi:mockApi})
  assert.equal(calls[1].path,'/tasks/t-1/agent-progress')
  assert.equal(calls[1].body.summary,'halfway done')

  await executeMcpTool('task_submit_result',{id:'t-1',reply_markdown:'# Done\nOK'},{callApi:mockApi})
  assert.equal(calls[2].path,'/tasks/t-1/agent-submit')
  assert.equal(calls[2].body.reply,'# Done\nOK')

  await executeMcpTool('console_task_action',{
    id:'t-1',
    action:'answer-question',
    payload:{approved:false,answer:'keep offline'}
  },{callApi:mockApi})
  assert.equal(calls[3].path,'/tasks/t-1/answer-question')
  assert.equal(calls[3].body.decision,'deny')
  assert.equal(calls[3].body.note,'keep offline')

  // Verify localTitle strips dangling trailing "不太" / "的" after 26-grapheme slice
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0132-title-'))
  fs.mkdirSync(path.join(tmp,'data'),{recursive:true})
  const ledger=new Ledger(tmp)
  try {
    const dispatcher=new Dispatcher(ledger,{token:'t'.repeat(40),port:0},()=>{},{root:tmp})
    const created=ledger.create({
      title:'请帮我检查并修复一下控制台里面的路由探针日志输出格式不太统一的小问题谢谢',
      description:'验证截断不留半截副词'
    })
    const res=await normalizeTitle(dispatcher,created.id,{force:true,timeoutMs:0})
    assert.equal(res.changed,true)
    assert.doesNotMatch(res.title,/不太$/)
  } finally {
    ledger.db.close()
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.2 #5: NodeManager.probeNode retries once on Tailscale DERP cold-start timeout without retrying ECONNREFUSED',async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0132-derp-'))
  fs.mkdirSync(path.join(tmp,'data'),{recursive:true})
  const ledger=new Ledger(tmp)
  try {
    let tcpCalls=0
    const nodes=new NodeManager(ledger.db,{
      token:'t'.repeat(40),
      nodes:{win:{tailscaleIp:'100.64.0.99',port:42862,hostname:'win-derp'}}
    },{
      tcpProbe:async()=>{
        tcpCalls++
        if(tcpCalls===1) return {ok:false,error:'timeout',latency_ms:null}
        return {ok:true,error:null,latency_ms:42}
      },
      httpRequest:async()=>({
        ok:true,
        status:200,
        data:{hostname:'win-derp',magpie_ok:true,agents:{dsh:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}}
      })
    })
    const probed=await nodes.probeNode('win')
    assert.equal(tcpCalls,2,'timeout on first SYN should trigger exactly one retry')
    assert.equal(probed.online,true)

    let refusedCalls=0
    const fastFailNodes=new NodeManager(ledger.db,{
      token:'t'.repeat(40),
      nodes:{win:{tailscaleIp:'100.64.0.99',port:42862,hostname:'win-derp'}}
    },{
      tcpProbe:async()=>{
        refusedCalls++
        return {ok:false,error:'ECONNREFUSED',latency_ms:null}
      }
    })
    const refused=await fastFailNodes.probeNode('win')
    assert.equal(refusedCalls,1,'ECONNREFUSED must fail immediately without retry')
    assert.equal(refused.online,false)
  } finally {
    ledger.db.close()
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})

test('v0.13.2 #6: Win Worker MSIX Codex auto-discovery, modern agy 1.5.20+ auth/run, DSH --profile headless, and /worker/self-update',async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-v0132-win-'))
  try {
    // 1) MSIX OpenAI.Codex auto-discovery across version updates (both readdir & PowerShell Get-AppxPackage fallback)
    const winApps=path.join(tmp,'WindowsApps')
    const newPkgDir=path.join(winApps,'OpenAI.Codex_26.1206.9999.0_x64__2p2nqsd0c76g0','app','resources')
    fs.mkdirSync(newPkgDir,{recursive:true})
    const newCodexExe=path.join(newPkgDir,'codex.exe')
    fs.writeFileSync(newCodexExe,'stub')
    const staleConfigured=path.join(winApps,'OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0','app','resources','codex.exe')
    assert.equal(resolveBundledWinCodexBinary(staleConfigured),newCodexExe)

    // Simulate Windows 11 EPERM on WindowsApps directory listing -> PowerShell Get-AppxPackage fallback
    const psInstallLoc='C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1206.8888.0_x64__2p2nqsd0c76g0'
    const psExe=`${psInstallLoc}\\app\\resources\\codex.exe`
    const resolvedViaPs=resolveBundledWinCodexBinary(
      'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1123.13983.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
      {
        platform:'win32',
        cacheTtlMs:0,
        existsFn:p=>p===psExe,
        readdirFn:()=>{throw Object.assign(new Error('EPERM'),{code:'EPERM'})},
        execFileSyncFn:()=>`${psInstallLoc}\r\n`
      }
    )
    assert.equal(resolvedViaPs,psExe)
    assert.equal(resolveBundledWinCodexBinary('codex.exe'),'codex.exe','bare command must stay unexpanded and rejected')

    // 2) Modern agy 1.5.20+ login probe (auth status unsupported -> -p /usage --log-file fallback + prefix account match)
    const fakeAgy=path.join(tmp,'agy-bin')
    fs.writeFileSync(fakeAgy,'stub',{mode:0o755})
    const probeRes=await probeWinAgyAuth(fakeAgy,'demo_win_user',{
      useCache:false,
      execProbe:async(_cmd,args)=>{
        if(args[0]==='auth') {
          throw Object.assign(new Error('exit 2'),{stderr:"error: unexpected argument 'auth' found"})
        }
        const logIdx=args.indexOf('--log-file')
        if(logIdx>=0 && args[logIdx+1]) {
          fs.writeFileSync(args[logIdx+1],'2026-12-06 INFO OAuth: authenticated successfully as demo_win_user@example.com\n')
        }
        return {stdout:'{"ok":true}\n',stderr:''}
      }
    })
    assert.equal(probeRes.ok,true)
    assert.equal(probeRes.method,'print-usage')
    assert.equal(probeRes.account,'demo_win_user@example.com')

    // 3) runAntigravityWin executes modern `-p ... --output-format stream-json` and extracts assistant/result reply & tokens
    const wsAgy=path.join(tmp,'ws-agy')
    fs.mkdirSync(wsAgy,{recursive:true})
    fs.writeFileSync(path.join(wsAgy,'TASK.md'),'# Task\nReply PONG_WIN_AGY\n')
    const workerCfg=normalizeWorkerConfig({
      tailscaleIp:'127.0.0.1',
      allowLoopbackTest:true,
      token:'t'.repeat(40),
      agyBinary:fakeAgy,
      agyAccount:'demo_win_user',
      dshBinary:fakeAgy,
      dshInstanceId:'win-test-node',
      dshHome:path.join(tmp,'dsh-home')
    },tmp)

    const agyCalls=[]
    const agyRunRes=await runAntigravityWin({
      cfg:workerCfg,
      task:{task_id:'t-agy',title:'Test Win AGY',assignee:'gemini'},
      workspace:wsAgy,
      cwd:wsAgy,
      route:{provider:'antigravity',model:'gemini-4-neon-high'},
      brief:'Reply PONG_WIN_AGY',
      onLine:()=>{},
      spawnRunner:async(_cmd,args)=>{
        agyCalls.push(args)
        if(args[0]==='auth') return {code:2,stdout:'',stderr:"unexpected argument 'auth'"}
        if(args[0]==='-p' && args[1]==='/usage') {
          const idx=args.indexOf('--log-file')
          fs.writeFileSync(args[idx+1],'OAuth: authenticated successfully as demo_win_user@example.com\n')
          return {code:0,stdout:'{}',stderr:''}
        }
        return {
          code:0,
          stdout:[
            JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'PONG_WIN_AGY'}],usage:{input_tokens:100,output_tokens:25}}}),
            JSON.stringify({type:'result',result:'PONG_WIN_AGY'})
          ].join('\n')+'\n',
          stderr:''
        }
      }
    })
    assert.equal(agyRunRes.error,false)
    assert.equal(agyRunRes.tokens,125)
    assert.match(agyRunRes.reply_md,/PONG_WIN_AGY/)
    assert.equal(agyCalls[2][0],'-p')

    // 4) runDshWin passes `--profile headless --json --session-id <uuid> -` with seeded Cordis overlay & v4 session
    const wsDsh=path.join(tmp,'ws-dsh')
    fs.mkdirSync(wsDsh,{recursive:true})
    let observedDshArgs=null
    let observedPatchExists=false
    let observedStdin=''
    const dshRunRes=await runDshWin({
      cfg:workerCfg,
      task:{task_id:'t-dsh',run_id:'11111111-2222-3333-4444-555555555555',title:'Test Win DSH',assignee:'whale'},
      workspace:wsDsh,
      cwd:wsDsh,
      route:{provider:'workbuddy',model:'deepseek-v4.1-flash'},
      brief:'Please output PONG_WIN_DSH',
      onLine:()=>{},
      spawnRunner:async(_cmd,args,opts)=>{
        observedDshArgs=args
        observedStdin=opts.stdinText
        observedPatchExists=fs.existsSync(path.join(opts.env.DSH_HOME,'profiles','headless','cordis.patch.yml'))
        return {
          code:0,
          stdout:JSON.stringify({type:'final',text:'PONG_WIN_DSH'})+'\n',
          stderr:''
        }
      }
    })
    assert.equal(dshRunRes.error,false)
    assert.deepEqual(observedDshArgs.slice(0,3),['--profile','headless','--json'])
    assert.equal(observedPatchExists,true,'cordis.patch.yml must be seeded before launching dsh')
    assert.equal(observedStdin,'Please output PONG_WIN_DSH')
    assert.equal(fs.readFileSync(path.join(wsDsh,'REPLY.md'),'utf8').trim(),'PONG_WIN_DSH')

    // 5) WinWorkerServer POST /worker/self-update pulls origin/main cleanly and blocks when busy
    const bareOrigin=path.join(tmp,'origin.git')
    const cloneRoot=path.join(tmp,'clone-repo')
    const cloneWorkerRoot=path.join(cloneRoot,'win-worker')
    execFileSync('/usr/bin/git',['init','--bare','-b','main',bareOrigin],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',bareOrigin,'symbolic-ref','HEAD','refs/heads/main'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['init','-b','main',cloneRoot],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',cloneRoot,'config','user.name','Test'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',cloneRoot,'config','user.email','test@example.local'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',cloneRoot,'remote','add','origin',bareOrigin],{stdio:'ignore'})
    fs.mkdirSync(cloneWorkerRoot,{recursive:true})
    fs.writeFileSync(path.join(cloneRoot,'README.md'),'v1\n')
    execFileSync('/usr/bin/git',['-C',cloneRoot,'add','-A'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',cloneRoot,'commit','-m','c1'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',cloneRoot,'push','-u','origin','main'],{stdio:'ignore'})

    // Advance origin/main from a second checkout
    const pusher=path.join(tmp,'pusher')
    execFileSync('/usr/bin/git',['clone','-b','main',bareOrigin,pusher],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',pusher,'config','user.name','Test'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',pusher,'config','user.email','test@example.local'],{stdio:'ignore'})
    fs.writeFileSync(path.join(pusher,'README.md'),'v2\n')
    execFileSync('/usr/bin/git',['-C',pusher,'add','-A'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',pusher,'commit','-m','c2'],{stdio:'ignore'})
    execFileSync('/usr/bin/git',['-C',pusher,'push','origin','main'],{stdio:'ignore'})

    const srvCfg=normalizeWorkerConfig({
      tailscaleIp:'127.0.0.1',
      port:0,
      allowLoopbackTest:true,
      token:'t'.repeat(40),
      gitBinary:'/usr/bin/git'
    },cloneWorkerRoot)
    const srv=new WinWorkerServer(srvCfg)
    const {port}=await srv.start({enableHeartbeat:false})
    try {
      srv.activeJobs.set('busy-task',{runId:'r1',ctl:new AbortController(),done:Promise.resolve()})
      const busyRes=await fetch(`http://127.0.0.1:${port}/worker/self-update`,{
        method:'POST',
        headers:{Authorization:`Bearer ${srvCfg.token}`,'Content-Type':'application/json'},
        body:JSON.stringify({exit_process:false})
      })
      assert.equal(busyRes.status,409)
      srv.activeJobs.clear()

      const okRes=await fetch(`http://127.0.0.1:${port}/worker/self-update`,{
        method:'POST',
        headers:{Authorization:`Bearer ${srvCfg.token}`,'Content-Type':'application/json'},
        body:JSON.stringify({exit_process:false})
      })
      assert.equal(okRes.status,200)
      const body=await okRes.json()
      assert.equal(body.ok,true)
      assert.equal(body.updated,true)
      assert.equal(fs.readFileSync(path.join(cloneRoot,'README.md'),'utf8'),'v2\n')
    } finally {
      await srv.stop()
    }
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})
