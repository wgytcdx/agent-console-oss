import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import {execFileSync,spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {dotTokenFilePath,ensureDotToken} from '../src/config.mjs'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher,redact} from '../src/dispatch.mjs'
import {dotRun,readDotDesktopCatalog} from '../src/adapters/dot.mjs'
import {callConsoleApi,resolveConsoleCredentials} from '../scripts/dot-console.mjs'
import {handleJsonRpcMessage,MCP_TOOLS} from '../scripts/dot-mcp-server.mjs'

const repoRoot=path.resolve(fileURLToPath(new URL('../../',import.meta.url)))

function getFreePort() {
  return new Promise((resolve,reject)=>{
    const srv=net.createServer()
    srv.once('error',reject)
    srv.listen(0,'127.0.0.1',()=>{
      const port=srv.address().port
      srv.close(()=>resolve(port))
    })
  })
}

async function waitUntil(pred,timeoutMs=6000) {
  const deadline=Date.now()+timeoutMs
  while(Date.now()<deadline) {
    const val=await pred()
    if(val) return val
    await new Promise(r=>setTimeout(r,30))
  }
  throw new Error('waitUntil timed out')
}

function initGitRepo(dir) {
  fs.mkdirSync(dir,{recursive:true})
  execFileSync('/usr/bin/git',['-C',dir,'init','-b','main'],{stdio:'ignore'})
  fs.writeFileSync(path.join(dir,'index.js'),'export const ok = 1\n')
  execFileSync('/usr/bin/git',['-C',dir,'add','.'],{stdio:'ignore'})
  execFileSync('/usr/bin/git',['-C',dir,'-c','user.name=Test','-c','user.email=test@local','commit','-m','init'],{stdio:'ignore'})
  return fs.realpathSync(dir)
}

test('dotToken provisioning, 0600 permissions, and log/artifact redaction',()=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-token-test-')))
  const tokA=ensureDotToken(tmp,['tok-primary-123456789012345678901234','tok-ro-1234567890123456789012345678'])
  assert.ok(typeof tokA==='string' && tokA.length>=32)
  const tokFile=dotTokenFilePath(tmp)
  const st=fs.statSync(tokFile)
  assert.equal(st.mode & 0o777,0o600,'dot-auth.json must enforce 0600 mode')
  const tokB=ensureDotToken(tmp,['tok-primary-123456789012345678901234'])
  assert.equal(tokB,tokA,'ensureDotToken must be idempotent when valid 0600 file exists')

  const scrubbed=redact(`Authorization: Bearer ${tokA} raw=${tokA}`,{
    token:'tok-primary-123456789012345678901234',
    readOnlyToken:'tok-ro-1234567890123456789012345678',
    dotToken:tokA
  })
  assert.ok(!scrubbed.includes(tokA),'redact() must strip dotToken completely')
})

test('Dispatcher supports dot as assignee & lead (worktree + repo-less + full console brief + Win/media guards)',async()=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-dispatch-test-')))
  const hubRoot=path.join(tmp,'hub')
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(hubRoot,sub),{recursive:true,mode:0o700})
  // Unlisted repo: codex would reject if restricted, but dot must allow any Mac repo!
  const unlistedRepo=initGitRepo(path.join(tmp,'custom-repo'))
  const dotToken=ensureDotToken(hubRoot)
  const cfg={
    token:'p'.repeat(40),
    readOnlyToken:'r'.repeat(40),
    dotToken,
    port:42861,
    phase1:{codexEnabled:true,codexRepositories:[path.join(tmp,'other-repo')]},
    phase2:{agyEnabled:false}
  }
  const ledger=new Ledger(hubRoot)
  const capturedCalls=[]
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root:hubRoot,
    dotHealth:()=>true,
    dotExecutor:async({task,cwd,workspace,brief,route,beforeRequest})=>{
      beforeRequest?.()
      capturedCalls.push({id:task.id,cwd,workspace,brief,route})
      if(cwd!==workspace) {
        fs.writeFileSync(path.join(cwd,'dot-feature.mjs'),'export const dot = true\n')
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),`# 本机 Codex 交付完成 (${route.provider}/${route.model})\n`)
      return {tokens:1280,sessionId:'sess-dot-01',detail:'本机 Codex 已完成（1280 tokens）'}
    }
  })

  try {
    // 1. Model catalog & node readiness include dot
    const cat=dispatcher.modelCatalog()
    assert.ok(cat.executors.dot,'modelCatalog must expose dot executor')
    assert.equal(cat.executors.dot.allow_custom,true)
    const macNode=dispatcher.nodes.get('mac')
    assert.equal(macNode.agents.dot.ready,true)

    // 2. Win node must reject dot
    assert.throws(
      ()=>ledger.create({description:'Win dot test',assignee:'dot',execution_node:'win'}),
      /仅在 Mac 节点运行|不支持派发至 Win 节点/
    )

    // 3. Media task must reject dot cleanly on dispatch
    const imgTask=ledger.create({description:'生图测试',assignee:'dot',lead:'dot',task_type:'image'})
    assert.throws(()=>dispatcher.start(imgTask.id),/生图\/生视频请改选生图执行器/)

    // 4. Repo-bound task with lead='dot' & assignee='dot' creates Git Worktree & injects full console permission brief
    const repoTask=ledger.create({
      title:'本机 Codex Worktree 研发任务',
      description:'为仓库新增模块并校验控制台调用说明',
      acceptance_criteria:'生成 dot-feature.mjs 与 REPLY.md',
      lead:'dot',
      assignee:'dot',
      repository:unlistedRepo
    },'dot')
    dispatcher.start(repoTask.id)
    const settledRepo=await waitUntil(()=>{
      const v=dispatcher.view(ledger.task(repoTask.id))
      return v.status==='待验收' ? v : null
    })
    assert.equal(settledRepo.tokens_known,1280)
    assert.equal(settledRepo.attribution_mode,'exact')
    assert.ok(settledRepo.worktree_path && settledRepo.worktree_path.includes('repository'))
    assert.equal(capturedCalls.length,1)
    assert.match(capturedCalls[0].brief,/本机 Codex 实例接口控制台全量调用权限/)
    assert.match(capturedCalls[0].brief,/agent-console/)
    assert.match(capturedCalls[0].brief,/dot-console\.mjs/)

    // 5. Repo-less orchestration task runs directly in workspace
    const orchTask=ledger.create({
      title:'本机 Codex 控制台编排任务',
      description:'通过控制台接口巡检任务并输出汇总报告',
      lead:'dot',
      assignee:'dot',
      manual_model:'auto/fast'
    },'dot')
    dispatcher.start(orchTask.id)
    const settledOrch=await waitUntil(()=>{
      const v=dispatcher.view(ledger.task(orchTask.id))
      return v.status==='待验收' ? v : null
    })
    assert.equal(settledOrch.execution_model,'auto/fast')
    assert.equal(capturedCalls[1].cwd,capturedCalls[1].workspace)
  } finally {
    await dispatcher.stop()
    ledger.db.close()
  }
})

test('dotRun adapter streams JSONL events, passes full local env & token file path, and aggregates tokens',async()=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-adapter-run-')))
  const fakeCodexHome=path.join(tmp,'dot-home')
  const ws=path.join(tmp,'workspace')
  const hubRoot=path.join(tmp,'hub')
  fs.mkdirSync(fakeCodexHome,{recursive:true,mode:0o700})
  fs.mkdirSync(ws,{recursive:true,mode:0o700})
  const tok=ensureDotToken(hubRoot)
  fs.writeFileSync(path.join(fakeCodexHome,'config.toml'),'model = "auto/gpt-6.2-sol"\n',{mode:0o600})
  fs.writeFileSync(path.join(fakeCodexHome,'magpie-desktop-models.json'),JSON.stringify({
    models:[{slug:'auto/gpt-6.2-sol',display_name:'GPT-6.2 Sol · routing group'}]
  }))

  const mockBin=path.join(tmp,'mock-codex.mjs')
  fs.writeFileSync(mockBin,`#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
let outFile = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-o') outFile = args[i + 1]
}
let stdinData = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) stdinData += chunk
const hasBypass = args.includes('--dangerously-bypass-approvals-and-sandbox')
const hasEnvInherit = args.includes('shell_environment_policy.inherit=all')
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-dot-mock-9988' }))
console.log(JSON.stringify({ type: 'turn.started' }))
console.log(JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', server: 'agent-console', tool: 'console_quotas_and_health' } }))
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '已完成编排校验' } }))
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 410, output_tokens: 90 } }))
if (outFile) {
  fs.writeFileSync(outFile, [
    '# Mock 本机 Codex Output',
    'bypass=' + hasBypass,
    'inherit=' + hasEnvInherit,
    'codex_home=' + process.env.CODEX_HOME,
    'console_url=' + process.env.AGENT_CONSOLE_URL,
    'token_file_exists=' + fs.existsSync(process.env.AGENT_CONSOLE_TOKEN_FILE || ''),
    'task_id=' + process.env.AGENT_CONSOLE_TASK_ID,
    'prompt_len=' + stdinData.length
  ].join('\\n') + '\\n')
}
`,{mode:0o755})

  const prevBin=process.env.DOT_CODEX_BIN
  const prevHome=process.env.DOT_CODEX_HOME
  process.env.DOT_CODEX_BIN=mockBin
  process.env.DOT_CODEX_HOME=fakeCodexHome
  try {
    const cat=readDotDesktopCatalog()
    assert.equal(cat.default_model,'auto/gpt-6.2-sol')
    const logs=[]
    const res=await dotRun({
      task:{id:'task-dot-e2e-1'},
      cwd:ws,
      workspace:ws,
      brief:'测试任务书内容',
      route:{provider:'auto',model:'gpt-6.2-sol'},
      hubRoot,
      hubPort:42861,
      log:l=>logs.push(l),
      clean:s=>redact(s,{dotToken:tok})
    })
    assert.ok(!res.error,res.detail)
    assert.equal(res.tokens,500)
    assert.equal(res.sessionId,'thread-dot-mock-9988')
    const reply=fs.readFileSync(path.join(ws,'REPLY.md'),'utf8')
    assert.match(reply,/bypass=true/)
    assert.match(reply,/inherit=true/)
    assert.match(reply,/token_file_exists=true/)
    assert.match(reply,/task_id=task-dot-e2e-1/)
    assert.ok(fs.existsSync(path.join(ws,'PROGRESS.md')))
    assert.ok(logs.some(l=>l.includes('agent-console.console_quotas_and_health')))
  } finally {
    if(prevBin===undefined) delete process.env.DOT_CODEX_BIN; else process.env.DOT_CODEX_BIN=prevBin
    if(prevHome===undefined) delete process.env.DOT_CODEX_HOME; else process.env.DOT_CODEX_HOME=prevHome
  }
})

test('Live Hub E2E: 本机 Codex holds 100% full Console API + MCP + WebSocket permissions with actor="dot" audit trail',async()=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dot-live-hub-')))
  for(const sub of ['data','logs','workspaces','alice-inbox','alice-outbox']) {
    fs.mkdirSync(path.join(tmp,sub),{recursive:true,mode:0o700})
  }
  const port=await getFreePort()
  const primaryTok='primary-admin-secret-token-12345678901234'
  fs.writeFileSync(path.join(tmp,'config.json'),JSON.stringify({
    token:primaryTok,
    port,
    tailscaleIp:'',
    phase1:{codexEnabled:true,admittedDshProviders:['workbuddy']},
    phase2:{agyEnabled:false,sweepEnabled:true}
  },null,2)+'\n',{mode:0o600})

  const serverProc=spawn(process.execPath,[path.join(repoRoot,'hub','src','server.mjs')],{
    env:{...process.env,HUB_HOME:tmp},
    stdio:['ignore','pipe','pipe']
  })

  try {
    const baseUrl=`http://127.0.0.1:${port}`
    await waitUntil(async()=>{
      try {
        const creds=resolveConsoleCredentials({hubRoot:tmp,baseUrl})
        if(creds.token===primaryTok) return false
        const r=await callConsoleApi({method:'GET',path:'/api/console/me',hubRoot:tmp,baseUrl})
        return r.status===200 && r.data?.authenticated===true
      } catch {return false}
    },8000)

    const creds=resolveConsoleCredentials({hubRoot:tmp,baseUrl})
    assert.notEqual(creds.token,primaryTok,'本机 Codex must authenticate using its dedicated dot-auth.json token')
    const apiOpts={hubRoot:tmp,baseUrl,tokenFile:creds.tokenFile}

    // 1. Identity & scopes
    const me=(await callConsoleApi({...apiOpts,method:'GET',path:'/api/console/me'})).data
    assert.equal(me.authenticated,true)
    assert.equal(me.mode,'exec')
    assert.equal(me.actor,'dot')
    assert.deepEqual(me.scopes,['*'])

    // 2. Read-only & browser-guarded endpoints also grant unconditional access to 本机 Codex token (even with Origin header!)
    const liveWithOrigin=await fetch(`${baseUrl}/api/quotas/live`,{
      headers:{Authorization:`Bearer ${creds.token}`,Origin:'http://example.local'}
    })
    assert.equal(liveWithOrigin.status,200)
    const liveData=await liveWithOrigin.json()
    assert.ok(!JSON.stringify(liveData).includes(creds.token),'Live quota payload must never leak dotToken')

    // 3. Exercise MCP server JSON-RPC protocol across all 7 tools!
    const initRes=await handleJsonRpcMessage({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}},apiOpts)
    assert.equal(initRes.result.serverInfo.name,'agent-console')
    const listRes=await handleJsonRpcMessage({jsonrpc:'2.0',id:2,method:'tools/list'},apiOpts)
    assert.equal(listRes.result.tools.length,MCP_TOOLS.length)

    const callTool=async(name,args)=>{
      const rpc=await handleJsonRpcMessage({jsonrpc:'2.0',id:Math.random(),method:'tools/call',params:{name,arguments:args}},apiOpts)
      assert.equal(rpc.result.isError,false,rpc.result.content?.[0]?.text)
      return JSON.parse(rpc.result.content[0].text)
    }

    // Health, wake, models, nodes, assets, projects, recommend
    const healthData=await callTool('console_quotas_and_health',{target:'health'})
    assert.ok('dot_dispatch' in healthData)
    assert.ok('dot' in healthData.agents)
    const wakeData=await callTool('console_quotas_and_health',{target:'wake'})
    assert.ok(wakeData.components.hub)
    const modelsData=await callTool('console_quotas_and_health',{target:'models'})
    assert.ok(modelsData.executors.dot)
    const nodesData=await callTool('console_quotas_and_health',{target:'nodes'})
    assert.ok(Array.isArray(nodesData.nodes))
    const assetsData=await callTool('console_quotas_and_health',{target:'assets'})
    assert.ok(Array.isArray(assetsData.assets))
    const recData=await callTool('console_quotas_and_health',{target:'recommend'})
    assert.ok('dot' in recData)

    // Create task, assign, change model, pause, cancel — verify actor === 'dot' in timeline!
    const created=await callTool('console_create_task',{
      title:'本机 Codex MCP 创建全权测试任务',
      description:'验证 本机 Codex 通过 MCP 创建并操控任务生命周期',
      lead:'dot',
      assignee:'whale',
      start_now:false
    })
    assert.equal(created.lead,'dot')
    assert.equal(created.status,'已分派')

    const reassigned=await callTool('console_task_action',{
      task_id:created.id,
      action:'assign',
      payload:{assignee:'dot',manual_model:'auto/gpt-6.2-sol'}
    })
    assert.equal(reassigned.assignee,'dot')
    assert.equal(reassigned.manual_model,'auto/gpt-6.2-sol')

    const paused=await callTool('console_task_action',{
      task_id:created.id,
      action:'pause',
      payload:{note:'本机 Codex 编排暂停队列'}
    })
    assert.equal(paused.waiting_on,'已暂停')

    const cancelled=await callTool('console_task_action',{
      task_id:created.id,
      action:'cancel',
      payload:{note:'本机 Codex 编排结案'}
    })
    assert.equal(cancelled.status,'已打回')

    const detailBundle=await callTool('console_get_task',{task_id:created.id,include_events:true})
    assert.ok(detailBundle.events.every(ev=>ev.actor==='dot' || ev.actor==='hub'),'Task lifecycle mutations by 本机 Codex must record actor="dot"')
    assert.ok(detailBundle.events.some(ev=>ev.actor==='dot' && ev.event==='创建'))
    assert.ok(detailBundle.events.some(ev=>ev.actor==='dot' && ev.event==='已终止'))

    const listed=await callTool('console_list_tasks',{assignee:'dot',limit:10})
    assert.equal(listed.total_matched,1)

    // Policy update, breakers, quarantine, audit, sweep via 本机 Codex admin tool
    const polUpdated=await callTool('console_policy_and_admin',{
      operation:'update_policy',
      payload:{patch:{poolConcurrency:{dot:4}},summary:'本机 Codex 调整并发池上限为 4'}
    })
    assert.equal(polUpdated.policy.poolConcurrency.dot,4)
    assert.equal(polUpdated.changes[0].actor,'dot')

    const breakers=await callTool('console_policy_and_admin',{operation:'breakers'})
    assert.ok(breakers.breakers.some(b=>b.pool==='dot'))
    const quar=await callTool('console_policy_and_admin',{operation:'clear_quarantine',payload:{}})
    assert.equal(quar.ok,true)
    const sweepRes=await callTool('console_policy_and_admin',{operation:'sweep_poll'})
    assert.ok('sweep' in sweepRes)
    const auditRes=await callTool('console_policy_and_admin',{operation:'audit',payload:{limit:20}})
    assert.ok(Array.isArray(auditRes.entries))

    // Generic console_request passthrough on dashboard read endpoints
    const dashTasks=await callTool('console_request',{method:'GET',path:'/api/dashboard/tasks'})
    assert.equal(dashTasks.tasks.length,1)

    // 4. WebSocket /events upgrade with Bearer <dotToken>
    const wsHello=await new Promise((resolve,reject)=>{
      const sock=new WebSocket(`ws://127.0.0.1:${port}/events?hello=1`,{
        headers:{Authorization:`Bearer ${creds.token}`}
      })
      const t=setTimeout(()=>{try{sock.close()}catch{}; reject(new Error('WS hello timeout'))},4000)
      sock.addEventListener('message',ev=>{
        clearTimeout(t)
        const parsed=JSON.parse(String(ev.data))
        sock.close()
        resolve(parsed)
      })
      sock.addEventListener('error',err=>{
        clearTimeout(t)
        reject(err)
      })
    })
    assert.equal(wsHello.event,'hub_hello')
  } finally {
    serverProc.kill('SIGTERM')
    await new Promise(resolve=>serverProc.once('exit',resolve))
  }
})
