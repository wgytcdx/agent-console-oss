import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {NodeManager} from '../src/nodes.mjs'
import {runWorktreeTestGate} from '../src/self-iterate.mjs'
import {defaultPolicy} from '../src/quota-policy.mjs'
import {buildSpawnSpec,execFileWinSafe,killProcessTree} from '../../win-worker/src/proc.mjs'
import {diagnoseWinGitCredential} from '../../win-worker/src/git-credentials.mjs'

const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function makeTempHub(extraCfg={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hub-v0101-'))
  fs.mkdirSync(path.join(dir,'data'),{recursive:true})
  fs.mkdirSync(path.join(dir,'logs'),{recursive:true})
  const token='t'.repeat(40)
  const cfg={
    host:'127.0.0.1',
    port:0,
    token,
    readOnlyToken:'r'.repeat(40),
    tailscaleIp:'100.64.0.1',
    phase1:{codexEnabled:true,codexRepositories:['/Users/mac-only/allowed-repo'],admittedDshProviders:['codearts']},
    phase2:{agyEnabled:true},
    nodes:{win:{hostname:'win-worker',tailscaleIp:'100.64.0.10',port:42862,token}},
    ...extraCfg
  }
  const ledger=new Ledger(dir)
  return {dir,cfg,ledger}
}

test('B1 & S3: win-worker proc wrapper wraps .cmd/.bat via cmd.exe /d /s /c and kills process tree with taskkill on win32',async()=>{
  const batSpec=buildSpawnSpec('C:\\Tools\\gradlew.bat',[':app:assembleDebug','--no-daemon'],{platform:'win32',env:{}})
  assert.equal(batSpec.wrapped,true)
  assert.equal(batSpec.command,'cmd.exe')
  assert.deepEqual(batSpec.args,['/d','/s','/c','"C:\\Tools\\gradlew.bat :app:assembleDebug --no-daemon"'])
  assert.equal(batSpec.options.windowsVerbatimArguments,true)

  const exeSpec=buildSpawnSpec('C:\\Tools\\codex.exe',['--version'],{platform:'win32'})
  assert.equal(exeSpec.wrapped,false)
  assert.equal(exeSpec.command,'C:\\Tools\\codex.exe')

  const calls=[]
  await execFileWinSafe('C:\\Tools\\agy.cmd',['auth','status'],{
    platform:'win32',
    env:{},
    execFileFn:(cmd,args,opts,cb)=>{
      calls.push({cmd,args,opts})
      queueMicrotask(()=>cb(null,'fixture-account\n',''))
      return {}
    }
  })
  assert.equal(calls[0].cmd,'cmd.exe')
  assert.equal(calls[0].opts.windowsVerbatimArguments,true)

  const tk=[]
  killProcessTree({pid:2468,kill(){}},{platform:'win32',execFileFn:(cmd,args)=>{tk.push([cmd,...args])}})
  assert.deepEqual(tk,[['taskkill.exe','/PID','2468','/T','/F']])
})

test('B2: install-win-service.ps1 uses LogonType=Password instead of S4U and git-credentials flags S4U',async()=>{
  const ps1=fs.readFileSync(path.join(repoRoot,'win-worker','scripts','install-win-service.ps1'),'utf8')
  assert.doesNotMatch(ps1,/-LogonType\s+S4U/i)
  assert.match(ps1,/Register-ScheduledTask[\s\S]*-Password\s+\$plainPassword/)

  const res=await diagnoseWinGitCredential({
    platform:'win32',
    env:{USERNAME:'worker',USERDOMAIN:'WIN-NODE-01'},
    taskLogonType:'S4U',
    execRunner:async()=>({stdout:'',stderr:''})
  })
  assert.equal(res.ready,false)
  assert.equal(res.code,'git_cred_s4u_dpapi_locked')
})

test('B3 & cf6186c merge: runWorktreeTestGate runs with cwd=worktreePath and agyGate local mode works for both Mac and Win',()=>{
  // 1) Verify runWorktreeTestGate executes tests with cwd = worktreePath (not hub/)
  const wt=fs.mkdtempSync(path.join(os.tmpdir(),'wt-gate-cwd-'))
  try {
    fs.mkdirSync(path.join(wt,'hub','test'),{recursive:true})
    fs.writeFileSync(path.join(wt,'hub','package.json'),JSON.stringify({name:'hub'}),'utf8')
    fs.writeFileSync(path.join(wt,'hub','test','cwd-check.test.mjs'),`
      import test from 'node:test'
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      import path from 'node:path'
      test('cwd is worktree root',()=>{
        assert.equal(fs.realpathSync(path.resolve('.')),fs.realpathSync(${JSON.stringify(wt)}))
      })
    `,'utf8')
    const gate=runWorktreeTestGate(wt)
    assert.equal(gate.ran,true)
    assert.equal(gate.passed,true)
  } finally {
    fs.rmSync(wt,{recursive:true,force:true})
  }

  // 2) Verify cf6186c agyGate.mode === 'local' behavior on both Mac and Win
  assert.equal(defaultPolicy.agyGate?.mode,'magpie')
  const {dir,cfg,ledger}=makeTempHub()
  try {
    const nodes=new NodeManager(ledger.db,cfg)
    const emptySnapshot={collected_at:new Date().toISOString(),rows:[]}
    const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
      root:dir,
      nodes,
      source:{snapshot:()=>emptySnapshot,usage:()=>[]},
      agyHealth:()=>true
    })
    dispatcher.policy=()=>({...defaultPolicy,agyGate:{mode:'local'}})

    // Mac: agyHealth()=true -> admitted under local gate even with empty Magpie snapshot
    const macRec=dispatcher.recommend('gemini',emptySnapshot,{},{nodeId:'mac'})
    assert.ok(macRec.candidates.length>0,'Mac local agyGate should admit gemini when agyHealth()=true')

    // Win offline: must NOT fall back to Mac agyHealth()
    const winOfflineRec=dispatcher.recommend('gemini',emptySnapshot,{},{nodeId:'win'})
    assert.equal(winOfflineRec.candidates.length,0,'Win local agyGate must check Win node agent readiness, not Mac agyHealth()')

    // Win online with healthy Antigravity -> admitted!
    nodes.recordHeartbeat('win',{
      hostname:'win-worker',
      tailscale_ip:'100.64.0.10',
      tailscale_online:true,
      magpie_ok:true,
      agents:{antigravity:{ready:true,process_ok:true,auth_valid:true,magpie_ok:true}}
    })
    const winOnlineRec=dispatcher.recommend('claude',emptySnapshot,{},{nodeId:'win'})
    assert.ok(winOnlineRec.candidates.length>0,'Win local agyGate should admit claude when Win antigravity is ready')
  } finally {
    ledger.db.close()
    fs.rmSync(dir,{recursive:true,force:true})
  }
})

test('S1, S2, S4, S5: display leftovers cleaned, Mac-only agents blocked at ledger level, Win repo paths bypass Mac Codex allowlist, and node_usage_entries has read path',()=>{
  // S1: Check neutral remote display labels in both Web and Android
  const mediaKt=fs.readFileSync(path.join(repoRoot,'android','app','src','main','java','local','agentconsole','MediaGallery.kt'),'utf8')
  assert.match(mediaKt,/远端 GPU/)
  const dashJs=fs.readFileSync(path.join(repoRoot,'hub','src','dashboard','dashboard.js'),'utf8')
  assert.match(dashJs,/远端 GPU/)

  const {dir,cfg,ledger}=makeTempHub()
  try {
    // S2: ledger.create, setExecutionNode, assign reject alice, grok, cloudbase-image on win
    for(const macOnly of ['alice','grok','cloudbase-image']) {
      assert.throws(
        ()=>ledger.tx(()=>ledger.create({
          title:`Win ${macOnly}`,
          description:'测试 S2 校验一致性',
          assignee:macOnly,
          execution_node:'win'
        })),
        err=>err.code==='node_agent_unsupported'
      )
      const tMac=ledger.tx(()=>ledger.create({
        title:`Mac ${macOnly}`,
        description:'先创建在 Mac 再切 Win',
        assignee:macOnly,
        execution_node:'mac'
      }))
      assert.throws(
        ()=>ledger.tx(()=>ledger.setExecutionNode(tMac.id,'win')),
        err=>err.code==='node_agent_unsupported'
      )
      const tWin=ledger.tx(()=>ledger.create({
        title:`Win unassigned for ${macOnly}`,
        description:'先创建 Win 再分派 Mac-only Agent',
        execution_node:'win'
      }))
      assert.throws(
        ()=>ledger.tx(()=>ledger.assign(tWin.id,macOnly)),
        err=>err.code==='node_agent_unsupported'
      )
    }

    // S4: Win repository paths (C:\... and https://...) accepted by ledger and NOT falsely rejected by Mac codexRepositories
    const tWinPath=ledger.tx(()=>ledger.create({
      title:'Win 本地路径 Codex 任务',
      description:'验证 Windows 路径',
      repository:'C:\\Users\\worker\\projects\\agent-console',
      assignee:'codex',
      execution_node:'win'
    }))
    assert.equal(tWinPath.repository,'C:\\Users\\worker\\projects\\agent-console')

    const tWinUrl=ledger.tx(()=>ledger.create({
      title:'Win Git URL Codex 任务',
      description:'验证远端 Git URL',
      repository:'https://github.com/wgytcdx/agent-console.git',
      assignee:'codex',
      execution_node:'win'
    }))
    assert.equal(tWinUrl.repository,'https://github.com/wgytcdx/agent-console.git')

    const nodes=new NodeManager(ledger.db,cfg)
    const dispatcher=new Dispatcher(ledger,cfg,()=>{},{root:dir,nodes})
    assert.equal(dispatcher.repositoryAllowed('C:\\Users\\worker\\projects\\agent-console',{nodeId:'win'}),true)
    assert.equal(dispatcher.repositoryAllowed('https://github.com/wgytcdx/agent-console.git',{nodeId:'win'}),true)
    // Mac allowlist still enforced for Mac tasks!
    assert.equal(dispatcher.repositoryAllowed('/Users/other/forbidden',{nodeId:'mac'}),false)
    assert.equal(dispatcher.repositoryAllowed('/Users/mac-only/allowed-repo',{nodeId:'mac'}),true)

    // S5: node_usage_entries has explicit read path via recentUsageEntries() and usageMatrix({includeEntries:true})
    nodes.recordUsage({
      runId:'run-win-1',
      taskId:tWinPath.id,
      nodeId:'win',
      agent:'codex',
      provider:'codex',
      model:'gpt-6.2-sol',
      tokens:1234,
      costUsd:0,
      outcome:'complete',
      attributionMode:'exact'
    })
    const entries=nodes.recentUsageEntries({nodeId:'win'})
    assert.equal(entries.length,1)
    assert.equal(entries[0].run_id,'run-win-1')
    assert.equal(entries[0].tokens,1234)
    const matWithEntries=nodes.usageMatrix({includeEntries:true})
    assert.equal(matWithEntries.remote_entries.length,1)
    assert.equal(matWithEntries.remote_entries[0].run_id,'run-win-1')
  } finally {
    ledger.db.close()
    fs.rmSync(dir,{recursive:true,force:true})
  }
})
