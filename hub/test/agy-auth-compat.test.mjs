import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {
  buildNoBrowserAgyEnv,
  createAgyAuthHealth,
  hasLocalAgyAuthStore,
  isAgyProbeSuppressedEnv,
  wrapAgyCommandNoBrowser
} from '../src/adapters/agy.mjs'

const MODERN_USAGE_SUCCESS_JSON=JSON.stringify({
  status:'SUCCESS',
  response:'Quota status refreshed.',
  usage:{input_tokens:0,output_tokens:0,total_tokens:0},
  num_turns:0,
  command:{
    name:'usage',
    data:{
      groups:[
        {label:'Gemini Pro',remainingFraction:1,resetTime:'2026-12-01T18:00:00Z'},
        {label:'Claude',remainingFraction:0.85,resetTime:'2026-12-01T18:00:00Z'}
      ]
    }
  }
})

function makeLegacyUnsupportedErr() {
  const err=new Error('Command failed: agy auth status\nError: unexpected argument "auth"')
  err.code=2
  return err
}

function getLogFileArg(args) {
  const idx=args.indexOf('--log-file')
  return idx>=0 ? args[idx+1] : null
}

function createHarness(t,{agyHealth,codexExecutor,agyExecutor}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ac-agy-compat-'))
  for(const dir of ['data','workspaces','logs']) fs.mkdirSync(path.join(root,dir),{mode:0o700})
  const cfg={
    token:'t'.repeat(32),
    readOnlyToken:'r'.repeat(32),
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy']},
    phase2:{agyEnabled:true,codexFullRouting:true}
  }
  const ledger=new Ledger(root)
  const fakeSnapshot=()=>({
    collected_at:new Date().toISOString(),
    providers:[
      {id:'antigravity',off:false,models:['gemini-4-neon-high','claude-sonnet-5-5-high']},
      {id:'codex',off:false,models:['gpt-6.2-sol']}
    ],
    groups:[{model:'gpt-6.2-sol',disabled:false,members:['codex/plus']}],
    rows:[
      {
        provider:'antigravity',
        account:'fixture-account@gmail.com',
        account_id:'agy-ultra',
        availability:'verified',
        healthy:true,
        provider_read_at:new Date().toISOString(),
        windows:[{
          name:'Gemini · 5 hours',
          pool:'primary',
          duration_seconds:18000,
          remaining_pct:95,
          resets_at_utc:new Date(Date.now()+14400000).toISOString()
        }]
      },
      {
        provider:'codex',
        account:'codex-main',
        account_id:'codex-1',
        plan:'plus',
        availability:'verified',
        healthy:true,
        provider_read_at:new Date().toISOString(),
        windows:[{
          name:'5 hours',
          pool:'primary',
          duration_seconds:18000,
          remaining_pct:90,
          resets_at_utc:new Date(Date.now()+14400000).toISOString()
        }]
      }
    ]
  })
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    agyHealth,
    codexHealth:()=>true,
    source:{snapshot:fakeSnapshot,usage:()=>[],live:[1],probes:{},refresh:async()=>{}},
    gateway:{
      issue:async runId=>({id:'beef1234cafe',key:`k-${runId}`,expiresAt:new Date(Date.now()+1800000).toISOString()}),
      revoke:async()=>{}
    },
    ...(codexExecutor && {codexExecutor}),
    ...(agyExecutor && {agyExecutor})
  })
  const collaboration=new Collaboration(ledger,dispatcher,cfg)
  dispatcher.collaboration=collaboration
  t.after(async()=>{
    await dispatcher.stop()
    ledger.db.close()
    fs.rmSync(root,{recursive:true,force:true})
  })
  return {root,ledger,dispatcher,collaboration}
}

test('新版 agy 1.5.20：auth 子命令不支持时自动回退只读零消耗 /usage 探针，验证受控账号并清理临时日志且脱敏令牌',async t=>{
  const calls=[]
  let capturedLogPath=null
  const fakeLeakToken=['ya29','a0AfH6SM_FAKE_SECRET_TOKEN_1234567890'].join('.')
  const health=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,opts,cb)=>{
      calls.push({args,timeout:opts.timeout})
      if(args[0]==='auth') {
        cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"\n')
        return
      }
      const logFile=getLogFileArg(args)
      capturedLogPath=logFile
      assert.deepEqual(args.slice(0,4),['-p','/usage','--output-format','json'])
      assert.equal(opts.timeout,20000)
      // 模拟真实 agy 1.5.20 启动时后台早于 silent auth 的未登录告警 + 随后的 OAuth 成功日志
      fs.writeFileSync(logFile,[
        'W1201 13:00:00.100000 100 cache.go:169] error refreshing models: You are not logged into Antigravity.',
        'I1201 13:00:00.150000 100 printmode.go:410] Print mode: not authenticated, trying silent auth',
        `I1201 13:00:00.220000 100 server_oauth.go:221] applyAuthResult: email=fixture-account@gmail.com debug=${fakeLeakToken}`,
        'I1201 13:00:00.220100 100 server_oauth.go:226] OAuth: authenticated successfully as fixture-account@gmail.com',
        'I1201 13:00:00.220200 100 printmode.go:420] Print mode: silent auth succeeded'
      ].join('\n'))
      cb(null,MODERN_USAGE_SUCCESS_JSON,'')
    }
  })

  const status=await health.refresh({force:true})
  assert.equal(calls.length,2)
  assert.equal(status.ready,true)
  assert.equal(status.state,'ready')
  assert.equal(status.code,null)
  assert.equal(status.account,'fixture-account@gmail.com')
  assert.equal(status.method,'print-usage')
  assert.equal(health(),true)
  assert.ok(capturedLogPath)
  assert.equal(fs.existsSync(capturedLogPath),false,'探针临时日志文件必须立即清理')
  assert.equal(fs.existsSync(path.dirname(capturedLogPath)),false,'探针临时目录必须立即清理')
  assert.equal(JSON.stringify(status).includes(fakeLeakToken),false,'严禁在认证状态中保留或泄露任何令牌')

  let executed=false
  const {ledger,dispatcher}=createHarness(t,{
    agyHealth:health,
    agyExecutor:async({workspace})=>{
      executed=true
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Gemini OK\n')
      return {error:false,detail:'ok'}
    }
  })
  assert.equal(dispatcher.agyAdmission(),'ready')
  assert.equal(dispatcher.agyAuthView({trigger:false}).account,'fixture-account@gmail.com')
  const mac=dispatcher.nodes.macNodeView()
  assert.equal(mac.agents.antigravity.auth_valid,true)
  assert.equal(mac.agents.antigravity.process_ok,true)
  assert.equal(mac.agents.antigravity.auth_state,'ready')

  const task=ledger.create({title:'验证新版 Gemini 派发',description:'说明',acceptance_criteria:'产出回复',assignee:'gemini'})
  const started=dispatcher.start(task.id)
  assert.equal(started.status,'执行中')
  await dispatcher.jobs.get(task.id)?.done
  assert.equal(executed,true)
  assert.equal(ledger.task(task.id).status,'待验收')
})

test('新版 agy 1.5.20：未登录与账号不匹配分别精确拦截并给出对应下一步',async t=>{
  // 1) 未登录
  const unauthHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const logFile=getLogFileArg(args)
      fs.writeFileSync(logFile,[
        'I1201 13:01:00.100000 101 printmode.go:410] Print mode: not authenticated, trying silent auth',
        'W1201 13:01:00.200000 101 printmode.go:416] Print mode: silent auth failed: no stored credentials'
      ].join('\n'))
      const err=new Error('exit 1')
      err.code=1
      cb(err,JSON.stringify({status:'ERROR',error:'authentication required'}),'')
    }
  })
  const stUnauth=await unauthHealth.refresh({force:true})
  assert.equal(stUnauth.ready,false)
  assert.equal(stUnauth.state,'unauthenticated')
  assert.equal(stUnauth.code,'AGY_AUTH_UNREADY')

  const h1=createHarness(t,{agyHealth:unauthHealth})
  assert.equal(h1.dispatcher.agyAdmission(),'unauthenticated')
  const t1=h1.ledger.create({title:'未登录测试',description:'说明',acceptance_criteria:'标准',assignee:'gemini'})
  assert.throws(()=>h1.dispatcher.start(t1.id),err=>{
    assert.equal(err.status,409)
    assert.equal(err.code,'AGY_AUTH_UNREADY')
    assert.match(err.message,/未登录/)
    assert.match(err.message,/下一步：/)
    return true
  })

  // 2) 已登录但账号不是受控账号 fixture-account
  const mismatchHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const logFile=getLogFileArg(args)
      fs.writeFileSync(logFile,[
        'I1201 13:02:00.100000 102 printmode.go:410] Print mode: not authenticated, trying silent auth',
        'I1201 13:02:00.200000 102 server_oauth.go:226] OAuth: authenticated successfully as someone.else@gmail.com'
      ].join('\n'))
      cb(null,MODERN_USAGE_SUCCESS_JSON,'')
    }
  })
  const stMismatch=await mismatchHealth.refresh({force:true})
  assert.equal(stMismatch.ready,false)
  assert.equal(stMismatch.state,'account_mismatch')
  assert.equal(stMismatch.code,'AGY_ACCOUNT_MISMATCH')
  assert.equal(stMismatch.observedAccount,'someone.else@gmail.com')

  const h2=createHarness(t,{agyHealth:mismatchHealth})
  assert.equal(h2.dispatcher.agyAdmission(),'account_mismatch')
  const t2=h2.ledger.create({title:'错误账号测试',description:'说明',acceptance_criteria:'标准',assignee:'gemini'})
  assert.throws(()=>h2.dispatcher.start(t2.id),err=>{
    assert.equal(err.status,409)
    assert.equal(err.code,'AGY_ACCOUNT_MISMATCH')
    assert.match(err.message,/someone\.else@gmail\.com/)
    assert.match(err.message,/\/logout/)
    return true
  })
})

test('版本不兼容与无法核验场景：严禁凭文件存在或退出码 0 放行，也严禁误报为未登录',async t=>{
  // 场景 A：仅退出码 0（非 /usage 零消耗 JSON 结构）
  const bareZeroHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      cb(null,'OK\n','')
    }
  })
  const stBare=await bareZeroHealth.refresh({force:true})
  assert.equal(stBare.ready,false)
  assert.equal(stBare.state,'probe_incompatible')
  assert.equal(stBare.code,'AGY_AUTH_INCOMPATIBLE')
  assert.doesNotMatch(stBare.summary,/当前未登录/)

  // 场景 B：返回了有效 /usage JSON 且退出码 0，但日志未包含可核验账号标识（不得绕过受控账号约束，亦不得误报未登录）
  const noAccountProofHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const logFile=getLogFileArg(args)
      fs.writeFileSync(logFile,'I1201 13:03:00.000000 103 main.go:10] startup complete\n')
      cb(null,MODERN_USAGE_SUCCESS_JSON,'')
    }
  })
  const stNoProof=await noAccountProofHealth.refresh({force:true})
  assert.equal(stNoProof.ready,false)
  assert.equal(stNoProof.state,'probe_incompatible')
  assert.equal(stNoProof.code,'AGY_AUTH_INCOMPATIBLE')
  assert.match(stNoProof.summary,/认证检查不兼容／无法验证/)
  assert.doesNotMatch(stNoProof.summary,/当前未登录/)

  // 场景 C：未来 CLI 连 -p /usage --output-format json 也不支持
  const flagUnsupportedHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const err=new Error('unknown flag')
      err.code=2
      cb(err,'','Error: unknown flag: --output-format')
    }
  })
  const stFlag=await flagUnsupportedHealth.refresh({force:true})
  assert.equal(stFlag.ready,false)
  assert.equal(stFlag.state,'probe_incompatible')
  assert.equal(stFlag.code,'AGY_AUTH_INCOMPATIBLE')

  const {ledger,dispatcher}=createHarness(t,{agyHealth:noAccountProofHealth})
  assert.equal(dispatcher.agyAdmission(),'incompatible')
  const task=ledger.create({title:'不兼容拦截验证',description:'说明',acceptance_criteria:'标准',assignee:'gemini'})
  assert.throws(()=>dispatcher.start(task.id),err=>{
    assert.equal(err.status,409)
    assert.equal(err.code,'AGY_AUTH_INCOMPATIBLE')
    assert.match(err.message,/认证检查不兼容／无法验证/)
    return true
  })
})

test('CLI 缺失与探针超时分别报 AGY_CLI_MISSING 与 AGY_AUTH_TIMEOUT',async t=>{
  const missingHealth=createAgyAuthHealth({
    executable:'/nonexistent/agy',
    account:'fixture-account',
    accessCheck:()=>false,
    probe:()=>{throw new Error('不应调用 probe')}
  })
  const stMissing=await missingHealth.refresh({force:true})
  assert.equal(stMissing.ready,false)
  assert.equal(stMissing.state,'cli_missing')
  assert.equal(stMissing.code,'AGY_CLI_MISSING')

  const hMissing=createHarness(t,{agyHealth:missingHealth})
  assert.equal(hMissing.dispatcher.agyAdmission(),'cli_missing')
  assert.equal(hMissing.dispatcher.nodes.macNodeView().agents.antigravity.process_ok,false)
  const tMissing=hMissing.ledger.create({title:'CLI 缺失测试',description:'说明',acceptance_criteria:'标准',assignee:'gemini'})
  assert.throws(()=>hMissing.dispatcher.start(tMissing.id),{status:409,code:'AGY_CLI_MISSING'})

  const timeoutHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const err=new Error('Command timed out')
      err.killed=true
      err.signal='SIGKILL'
      cb(err,'','')
    }
  })
  const stTimeout=await timeoutHealth.refresh({force:true})
  assert.equal(stTimeout.ready,false)
  assert.equal(stTimeout.state,'probe_timeout')
  assert.equal(stTimeout.code,'AGY_AUTH_TIMEOUT')

  const hTimeout=createHarness(t,{agyHealth:timeoutHealth})
  assert.equal(hTimeout.dispatcher.agyAdmission(),'timeout')
  const tTimeout=hTimeout.ledger.create({title:'超时拦截测试',description:'说明',acceptance_criteria:'标准',assignee:'gemini'})
  assert.throws(()=>hTimeout.dispatcher.start(tTimeout.id),{status:409,code:'AGY_AUTH_TIMEOUT'})
})

test('TTL 缓存刷新与双盲子任务单路恢复：Codex 已完成时仅重试 Gemini 子任务，不重建父任务亦不重跑 Codex',async t=>{
  let loggedIn=false
  let probeRuns=0
  const health=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    ttlMs:60000,
    accessCheck:()=>true,
    probe:(_bin,args,_opts,cb)=>{
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      probeRuns++
      const logFile=getLogFileArg(args)
      if(!loggedIn) {
        fs.writeFileSync(logFile,'I1201 13:05:00.000000 105 printmode.go:416] Print mode: silent auth failed\n')
        const err=new Error('auth required')
        err.code=1
        cb(err,JSON.stringify({status:'ERROR',error:'authentication required'}),'')
        return
      }
      fs.writeFileSync(logFile,[
        'I1201 13:06:00.000000 106 printmode.go:410] Print mode: not authenticated, trying silent auth',
        'I1201 13:06:00.100000 106 server_oauth.go:226] OAuth: authenticated successfully as fixture-account@gmail.com'
      ].join('\n'))
      cb(null,MODERN_USAGE_SUCCESS_JSON,'')
    }
  })

  // 首次核验：未登录，TTL 期内重复读取不重跑进程
  await health.refresh({force:true})
  assert.equal(probeRuns,1)
  assert.equal(health(),false)
  await health.refresh()
  assert.equal(probeRuns,1,'TTL 未过期时普通 refresh 应命中缓存')

  let codexRuns=0
  let geminiRuns=0
  const {ledger,dispatcher,collaboration}=createHarness(t,{
    agyHealth:health,
    codexExecutor:async({workspace})=>{
      codexRuns++
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Codex 独立方案\n\n1. 边界梳理\n')
      return {error:false,detail:'codex plan ok'}
    },
    agyExecutor:async({workspace})=>{
      geminiRuns++
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Gemini 独立方案\n\n1. 状态机收敛\n')
      return {error:false,detail:'gemini plan ok'}
    }
  })

  // 复刻 #14bc8e4f：父任务处于待拆解，开启 plan-codex + plan-gemini 双盲方案
  const parent=ledger.create({
    title:'全局边界扫描：任务流转、可观测性与恢复',
    description:'全面扫描边界并产出方案',
    acceptance_criteria:'两路独立方案完成汇总',
    lead:'dot'
  })
  collaboration.configure(parent.id,{blind:true,review:true,sides:['plan-codex','plan-gemini']})
  const launched=collaboration.launch(parent.id,'plan')
  const codexJobMeta=launched.jobs.find(j=>j.kind==='plan-codex')
  const geminiJobMeta=launched.jobs.find(j=>j.kind==='plan-gemini')
  assert.ok(codexJobMeta && geminiJobMeta)

  await dispatcher.jobs.get(codexJobMeta.id)?.done
  assert.equal(codexRuns,1)
  assert.equal(geminiRuns,0)
  assert.equal(ledger.task(codexJobMeta.id).status,'待验收')
  assert.equal(ledger.task(geminiJobMeta.id).status,'已分派')

  // collaboration.view 与任务视图均准确暴露「门禁受阻 · 待单路重试」而非静默停在已分派
  const blockedCollab=collaboration.view(parent.id)
  assert.equal(blockedCollab.next_guide?.phase_label,'双盲方案门禁受阻 · 待单路重试')
  const blockedGeminiNode=blockedCollab.jobs.find(j=>j.kind==='plan-gemini')
  assert.ok(blockedGeminiNode.gate_blocked)
  assert.equal(dispatcher.view(ledger.task(geminiJobMeta.id)).waiting_on,'待人工确认')

  // 模拟修复上线并强制刷新认证缓存
  loggedIn=true
  const refreshed=await health.refresh({force:true})
  assert.equal(probeRuns,2)
  assert.equal(refreshed.ready,true)

  const recoveredView=dispatcher.view(ledger.task(geminiJobMeta.id))
  assert.equal(recoveredView.waiting_on,'待启动')
  assert.match(recoveredView.blocker_detail,/仅重试本任务即可继续/)

  // 仅单路重试原任务的 Gemini 子任务，不重建父任务、不重复启动 Codex
  const retried=dispatcher.start(geminiJobMeta.id)
  assert.equal(retried.status,'执行中')
  await dispatcher.jobs.get(geminiJobMeta.id)?.done

  assert.equal(geminiRuns,1)
  assert.equal(codexRuns,1,'Codex 方案子任务严禁被重复启动')
  assert.equal(ledger.task(parent.id).id,parent.id,'原父任务保持不变，未重建')
  assert.equal(ledger.task(codexJobMeta.id).status,'待验收')
  assert.equal(ledger.task(geminiJobMeta.id).status,'待验收')
  assert.equal(collaboration.view(parent.id).next_guide?.action_key,'merge')
})

test('agy v1.5.25+ 防浏览器弹窗保护：HUB_UI_SMOKE / 空 HOME 短路、禁浏览器环境变量垫片、macOS Seatbelt deny lsopen 与交互式 OAuth 即时中止',async t=>{
  assert.equal(isAgyProbeSuppressedEnv({HUB_UI_SMOKE:'1'}),true)
  assert.equal(isAgyProbeSuppressedEnv({AGENT_CONSOLE_DISABLE_AGY_PROBE:'1'}),true)
  assert.equal(isAgyProbeSuppressedEnv({CI:'true'}),true)
  assert.equal(isAgyProbeSuppressedEnv({}),false)

  const emptyHome=fs.mkdtempSync(path.join(os.tmpdir(),'ac-agy-empty-home-'))
  t.after(()=>fs.rmSync(emptyHome,{recursive:true,force:true}))
  assert.equal(hasLocalAgyAuthStore(emptyHome,'darwin',{}),false)

  // Default real probe short-circuits immediately in HUB_UI_SMOKE=1 or isolated empty HOME without spawning agy
  const smokeHealth=createAgyAuthHealth({
    executable:'/usr/bin/true',
    account:'fixture-account',
    env:{HUB_UI_SMOKE:'1'},
    homeDir:emptyHome
  })
  const smokeStatus=await smokeHealth.refresh({force:true})
  assert.equal(smokeStatus.ready,false)
  assert.equal(smokeStatus.state,'unauthenticated')
  assert.equal(smokeStatus.method,'suppressed-env')

  const emptyHomeHealth=createAgyAuthHealth({
    executable:'/usr/bin/true',
    account:'fixture-account',
    env:{},
    homeDir:emptyHome
  })
  const emptyStatus=await emptyHomeHealth.refresh({force:true})
  assert.equal(emptyStatus.ready,false)
  assert.equal(emptyStatus.state,'unauthenticated')
  assert.equal(emptyStatus.method,'missing-local-auth-dir')

  // No-browser env injects BROWSER=/usr/bin/false, NO_BROWSER=1, OAUTH_NO_BROWSER=1, and exit-1 open/xdg-open shim
  const nbEnv=buildNoBrowserAgyEnv({homeDir:emptyHome})
  assert.equal(nbEnv.NO_BROWSER,'1')
  assert.equal(nbEnv.OAUTH_NO_BROWSER,'1')
  assert.equal(nbEnv.AGY_NO_BROWSER,'1')
  if(process.platform!=='win32') {
    assert.equal(nbEnv.BROWSER,'/usr/bin/false')
    const firstPathDir=nbEnv.PATH.split(':')[0]
    assert.equal(fs.existsSync(path.join(firstPathDir,'open')),true)
    assert.equal(fs.existsSync(path.join(firstPathDir,'xdg-open')),true)
  }

  // macOS Seatbelt wrapper enforces (deny lsopen) when /usr/bin/sandbox-exec is available
  if(process.platform==='darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const wrapped=wrapAgyCommandNoBrowser('/mock/agy',['-p','/usage'])
    assert.equal(wrapped.command,'/usr/bin/sandbox-exec')
    assert.deepEqual(wrapped.args.slice(0,3),['-p','(version 1)(allow default)(deny lsopen)','/mock/agy'])
  }

  // Interactive OAuth log output is immediately killed & classified as unauthenticated (not probe_timeout!)
  let killed=false
  const oauthPopupHealth=createAgyAuthHealth({
    executable:'/mock/agy',
    account:'fixture-account',
    accessCheck:()=>true,
    probe:(_bin,args,opts,cb)=>{
      assert.equal(opts.env.NO_BROWSER,'1')
      if(args[0]==='auth') return cb(makeLegacyUnsupportedErr(),'','Error: unexpected argument "auth"')
      const logFile=getLogFileArg(args)
      fs.writeFileSync(logFile,'I1207 00:48:00.000000 100 oauth.go:88] Opening browser for OAuth authorization URL\n')
      return {
        stdin:{end(){}},
        kill(){
          killed=true
          const err=new Error('SIGKILL')
          err.killed=true
          err.signal='SIGKILL'
          cb(err,'','')
        }
      }
    }
  })
  const oauthStatus=await oauthPopupHealth.refresh({force:true})
  assert.equal(killed,true,'检测到交互式浏览器 OAuth 日志时须立即终止探针子进程')
  assert.equal(oauthStatus.ready,false)
  assert.equal(oauthStatus.state,'unauthenticated')
  assert.equal(oauthStatus.code,'AGY_AUTH_UNREADY')
})
