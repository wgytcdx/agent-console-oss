import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {seatbelt} from '../src/adapters/codex-run.mjs'
import {resolveSandboxPolicy} from '../src/sandbox-policy.mjs'
import {extractCrossWorkspaceRefs} from '../src/workspace-refs.mjs'
import {normalizeWorkerConfig} from '../../win-worker/src/config.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'

function makeVerifiedSource() {
  const futureReset=new Date(Date.now()+3600_000).toISOString()
  const snap={
    collected_at:new Date().toISOString(),
    providers:[
      {id:'codex',off:false,models:['gpt-6.2-sol']},
      {id:'antigravity',off:false,models:['gemini-4-neon-high','claude-sonnet-5-5-high']}
    ],
    rows:[
      {
        provider:'codex',account_id:'codex-plus',account:'plus-user',plan:'plus',
        availability:'verified',healthy:true,
        windows:[{name:'5h',pool:'primary',duration_seconds:18000,remaining_pct:90,resets_at_utc:futureReset}],
        expiring_batches:[]
      }
    ]
  }
  return {
    directory:'',
    live:[],
    probes:{},
    snapshot:()=>snap,
    usage:()=>[],
    publicSnapshot:()=>({collected_at:snap.collected_at,providers:snap.providers,rows:[]}),
    refresh:async()=>{}
  }
}

function makeHub(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'item10-hub-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(root,sub),{recursive:true,mode:0o700})
  const ledger=new Ledger(root)
  t.after(()=>ledger.db?.close?.())
  const cfg={
    token:'test-secret-token-xyz-9999-abcdef12345678',
    readOnlyToken:'r'.repeat(40),
    port:0,
    tailscaleIp:'127.0.0.1',
    phase1:{codexEnabled:true,admittedDshProviders:[]},
    phase2:{agyEnabled:true,codexFullRouting:true}
  }
  return {root,ledger,cfg,source:makeVerifiedSource()}
}

test('Item #10: extracts short/full workspace refs and ignores documentation placeholders',()=>{
  const refs=extractCrossWorkspaceRefs({
    title:'基于上游稿件落地',
    description:[
      '请参考 hub/workspaces/9fd5e7c3/outputs/拆分稿.md 和 /Users/demo/agent-console/hub/workspaces/11223344-5566-7788-99aa-bbccddeeff00/REPLY.md。',
      '说明文档示例 hub/workspaces/<id>/... 或 workspaces/9fd5e7c3/... 不应误报。'
    ].join('\n'),
    acceptance_criteria:'核对 workspaces/9fd5e7c3/outputs/拆分稿.md 与计划一致'
  })
  assert.equal(refs.length,2)
  assert.equal(refs[0].task_ref,'9fd5e7c3')
  assert.equal(refs[0].rel_path,'outputs/拆分稿.md')
  assert.equal(refs[1].task_ref,'11223344-5566-7788-99aa-bbccddeeff00')
  assert.equal(refs[1].rel_path,'REPLY.md')
})

test('Item #10: auto-materializes cross-workspace docs into inputs/refs/, redacts secrets, and makes them readable inside strict Seatbelt',async t=>{
  const {root,ledger,cfg,source}=makeHub(t)

  const srcId='9fd5e7c3-1111-4222-8333-abcdef123456'
  const srcWs=path.join(root,'workspaces',srcId)
  fs.mkdirSync(path.join(srcWs,'outputs'),{recursive:true})
  const srcDoc=path.join(srcWs,'outputs','拆分稿.md')
  fs.writeFileSync(srcDoc,'# 看板密度拆分稿\n第一批：卡片布局压缩\n密钥占位：test-secret-token-xyz-9999-abcdef12345678\n','utf8')

  let capturedBrief=''
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source,
    codexHealth:()=>true,
    gateway:{
      issue:async()=>({id:'k-item10-1',key:'k-item10-1',expiresAt:new Date(Date.now()+60000).toISOString()}),
      revoke:async()=>{}
    },
    codexExecutor:async({brief,workspace})=>{
      capturedBrief=brief
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'done\n','utf8')
      return {detail:'ok'}
    }
  })

  const task=ledger.create({
    title:'实施密度改进',
    description:'严格按照 hub/workspaces/9fd5e7c3/outputs/拆分稿.md 执行。',
    assignee:'codex'
  })

  const started=await dispatcher.start(task.id)
  assert.equal(started.warnings,undefined)
  const job=dispatcher.jobs.get(task.id)
  if(job?.done) await job.done

  const ws=path.join(root,'workspaces',task.id)
  const materializedFile=path.join(ws,'inputs','refs','9fd5e7c3','outputs','拆分稿.md')
  assert.ok(fs.existsSync(materializedFile),'referenced file must be materialized into inputs/refs/')
  const content=fs.readFileSync(materializedFile,'utf8')
  assert.match(content,/看板密度拆分稿/)
  assert.doesNotMatch(content,/test-secret-token-xyz-9999-abcdef12345678/,'secrets must be redacted during materialization')

  assert.match(capturedBrief,/跨工作区引用文档映射/)
  assert.match(capturedBrief,/hub\/workspaces\/9fd5e7c3\/outputs\/拆分稿\.md/)
  assert.match(capturedBrief,/inputs\/refs\/9fd5e7c3\/outputs\/拆分稿\.md/)

  const events=ledger.events(task.id)
  assert.ok(events.some(e=>e.event==='跨工作区物化'),'must log 跨工作区物化 event')
  const updated=ledger.task(task.id)
  assert.equal(updated.spec.cross_workspace_refs.materialized.length,1)
  assert.equal(updated.spec.cross_workspace_refs.warnings.length,0)

  if(process.platform==='darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'item10-sbhome-')))
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
    const realWs=fs.realpathSync(ws)
    const realSrcDoc=fs.realpathSync(srcDoc)
    const policy=resolveSandboxPolicy(updated,{cwd:realWs,workspace:realWs,allowNetwork:false})
    const profile=seatbelt(home,realWs,65530,{writeWorkspace:true,workspace:realWs,allowNetwork:false,task:updated,sandboxPolicy:policy})

    const directRead=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/cat',realSrcDoc],{cwd:realWs,encoding:'utf8'})
    assert.notEqual(directRead.status,0,'direct read of sibling task workspace must remain blocked by Seatbelt')

    const localRead=spawnSync('/usr/bin/sandbox-exec',['-p',profile,'/bin/cat',path.join(realWs,'inputs/refs/9fd5e7c3/outputs/拆分稿.md')],{cwd:realWs,encoding:'utf8'})
    assert.equal(localRead.status,0,`reading materialized inputs/refs file inside Seatbelt failed: ${localRead.stderr}`)
    assert.match(localRead.stdout,/看板密度拆分稿/)
  }
})

test('Item #10: emits visible dispatch warnings for unmaterializable refs and blocks when strict_cross_workspace_refs is true',async t=>{
  const {root,ledger,cfg,source}=makeHub(t)

  const ambigA='deadbeef-0001-4000-8000-000000000001'
  const ambigB='deadbeef-0002-4000-8000-000000000002'
  fs.mkdirSync(path.join(root,'workspaces',ambigA),{recursive:true})
  fs.mkdirSync(path.join(root,'workspaces',ambigB),{recursive:true})

  const srcId='a1b2c3d4-1111-4222-8333-000000000001'
  const srcWs=path.join(root,'workspaces',srcId)
  fs.mkdirSync(srcWs,{recursive:true})
  const outsideFile=path.join(root,'outside-secret.txt')
  fs.writeFileSync(outsideFile,'secret','utf8')
  fs.symlinkSync(outsideFile,path.join(srcWs,'evil-link.md'))

  let capturedBrief=''
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root,
    source,
    codexHealth:()=>true,
    gateway:{
      issue:async()=>({id:'k-item10-2',key:'k-item10-2',expiresAt:new Date(Date.now()+60000).toISOString()}),
      revoke:async()=>{}
    },
    codexExecutor:async({brief,workspace})=>{
      capturedBrief=brief
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'ok\n','utf8')
      return {detail:'ok'}
    }
  })

  const desc=[
    '1) 缺失工作区：hub/workspaces/0000ffff/outputs/nope.md',
    '2) 缺失文件：hub/workspaces/a1b2c3d4/outputs/missing.md',
    '3) 歧义短 ID：hub/workspaces/deadbeef/REPLY.md',
    '4) 符号链接：hub/workspaces/a1b2c3d4/evil-link.md',
    '5) 路径穿越：hub/workspaces/a1b2c3d4/../../etc/passwd'
  ].join('\n')

  const task=ledger.create({
    title:'测试告警任务',
    description:desc,
    assignee:'codex'
  })

  const started=await dispatcher.start(task.id)
  const job=dispatcher.jobs.get(task.id)
  if(job?.done) await job.done

  assert.ok(Array.isArray(started.warnings) && started.warnings.length===5,`expected 5 warnings, got ${started.warnings?.length}`)
  const reasons=started.warnings.map(w=>w.reason)
  assert.deepEqual(reasons,[
    'source_workspace_not_found',
    'file_not_found',
    'ambiguous_task_id',
    'symlink_blocked',
    'unsafe_path'
  ])

  const events=ledger.events(task.id)
  const warnEvent=events.find(e=>e.event==='引用物化告警')
  assert.ok(warnEvent,'must write visible 引用物化告警 event to ledger')
  assert.match(warnEvent.detail,/5 项跨工作区引用无法物化/)
  assert.match(capturedBrief,/跨工作区引用物化告警（共 5 项未能物化）/)

  const strictTask=ledger.create({
    title:'严格模式阻断测试',
    description:'必须依赖 hub/workspaces/0000ffff/outputs/plan.md',
    assignee:'codex',
    spec:{strict_cross_workspace_refs:true}
  })
  assert.throws(
    ()=>dispatcher.start(strictTask.id),
    err=>err.status===409 && err.code==='cross_workspace_ref_missing'
  )
  assert.equal(ledger.task(strictTask.id).status,'已分派','strict block must keep task in 已分派')
  assert.ok(ledger.events(strictTask.id).some(e=>e.event==='引用物化告警'),'strict block must still record warning event')
})

test('Item #10: WinWorkerServer materializes referenced_documents into inputs/refs/ and rejects traversal',async t=>{
  const workerDir=fs.mkdtempSync(path.join(os.tmpdir(),'item10-win-'))
  t.after(()=>fs.rmSync(workerDir,{recursive:true,force:true}))

  let seenRefs=null
  const workerCfg=normalizeWorkerConfig({
    nodeId:'win',
    hostname:'win-worker',
    tailscaleIp:'127.0.0.1',
    port:0,
    allowLoopbackTest:true,
    hubUrl:'http://127.0.0.1:1',
    token:'t'.repeat(40),
    gitBinary:'/usr/bin/git'
  },workerDir)

  const worker=new WinWorkerServer(workerCfg,{
    completeRetryDelaysMs:[0],
    httpProbe:async()=>({ok:true,status:200}),
    agentOverrides:{
      codex:{process_ok:true,auth_valid:true,magpie_ok:true,detail:'ready'}
    },
    customExecutors:{
      codex:async({workspace})=>{
        const validFile=path.join(workspace,'inputs','refs','9fd5e7c3','outputs','拆分稿.md')
        const badFile=path.join(workspace,'escape.txt')
        seenRefs={
          validExists:fs.existsSync(validFile),
          validText:fs.existsSync(validFile) ? fs.readFileSync(validFile,'utf8') : '',
          badExists:fs.existsSync(badFile)
        }
        fs.writeFileSync(path.join(workspace,'REPLY.md'),'win ok\n','utf8')
        return {error:false,detail:'ok',tokens:123,reply_md:'win ok'}
      }
    }
  })
  await worker.start()
  t.after(()=>worker.stop())

  const port=worker.server.address().port
  const res=await fetch(`http://127.0.0.1:${port}/worker/tasks/run`,{
    method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+'t'.repeat(40)},
    body:JSON.stringify({
      task_id:'win-ref-task-001',
      run_id:'run-1',
      title:'Win 跨工作区引用',
      assignee:'codex',
      brief:'# Win Task\n',
      route:{provider:'codex',model:'gpt-5.3-codex'},
      referenced_documents:[
        {local_path:'inputs/refs/9fd5e7c3/outputs/拆分稿.md',content:'# Win 侧收到拆分稿\n'},
        {local_path:'inputs/refs/9fd5e7c3/../../escape.txt',content:'bad'}
      ]
    })
  })
  assert.equal(res.status,202)
  for(let i=0;i<40 && !seenRefs;i++) await sleep(50)
  assert.ok(seenRefs,'runner should execute')
  assert.equal(seenRefs.validExists,true)
  assert.match(seenRefs.validText,/Win 侧收到拆分稿/)
  assert.equal(seenRefs.badExists,false)
})
