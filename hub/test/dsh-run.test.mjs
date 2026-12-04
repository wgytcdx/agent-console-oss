import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {dshAvailable,dshRun,estimateTurn} from '../src/adapters/dsh-run.mjs'
import {dshBudget} from '../src/config.mjs'

test('DSH 免费池预算支持中文和多轮任务，并校验配置范围',()=>{
  const budget=dshBudget()
  assert.deepEqual(budget,{token_limit:120000,max_request_bytes:256*1024})
  const body={model:'fixture',messages:[{role:'user',content:'中文示例'.repeat(2500)}],max_tokens:2048}
  assert.ok(estimateTurn(body)<Buffer.byteLength(JSON.stringify(body)))
  assert.ok(4*estimateTurn(body)<budget.token_limit)
  assert.equal(dshBudget({dshTokenLimit:65536,dshMaxRequestBytes:512*1024}).token_limit,65536)
  assert.throws(()=>dshBudget({dshTokenLimit:0}),/预算配置无效/)
})

test('实际 DSH Node 22 按会话 ID 使用受控模型并解析流式回复',{skip:!dshAvailable(),timeout:35000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-dsh-fixture-'))
  const privateDir=path.join(root,'data'), workspace=path.join(root,'workspaces','sample')
  for(const dir of [privateDir,workspace]) fs.mkdirSync(dir,{recursive:true})
  const task={run_id:randomUUID()}, seen=[], logs=[]
  const stub=createServer(async(req,res)=>{
    const chunks=[]
    for await(const part of req) chunks.push(part)
    seen.push({path:req.url,key:req.headers.authorization,session:req.headers['x-session-id'],body:JSON.parse(Buffer.concat(chunks))})
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    const frame=options=>'data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:123,model:'fixture',...options})+'\n\n'
    res.end(frame({choices:[{index:0,delta:{content:'PHASE1_OK'},finish_reason:null}]})+
      frame({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:42,completion_tokens:4,total_tokens:46}})+'data: [DONE]\n\n')
  })
  stub.listen(0,'127.0.0.1')
  await once(stub,'listening')
  t.after(()=>{stub.close();stub.closeAllConnections();fs.rmSync(root,{recursive:true,force:true})})
  let forwarded=0
  const input={task,cwd:workspace,workspace,privateDir,brief:'仅回复 PHASE1_OK\n'+'中文夹具。'.repeat(4800),
    route:{kind:'free',provider:'codearts',model:'deepseek-v4.1-flash-1017',...dshBudget()},
    key:'fixture-key',signal:AbortSignal.timeout(25000),log:line=>logs.push(line),beforeRequest:()=>forwarded++,
    gatewayURL:'http://127.0.0.1:'+stub.address().port}
  const result=await dshRun(input)
  assert.equal(result.error,undefined,result.detail)
  assert.equal(result.requests,1)
  assert.equal(forwarded,1)
  assert.ok(logs.some(l=>l.includes('已启动 DSH 受控沙箱') && l.includes('codearts/deepseek-v4.1-flash-1017')))
  assert.ok(logs.some(l=>l.includes('正在提交 DSH 模型请求 第 1 轮')))
  assert.deepEqual(seen.map(r=>[r.path,r.key,r.session,r.body.model,r.body.max_tokens]),[
    ['/v1/chat/completions','Bearer fixture-key',task.run_id,'codearts/deepseek-v4.1-flash-1017',16384]
  ])
  assert.equal(fs.readFileSync(path.join(workspace,'REPLY.md'),'utf8').trim(),'PHASE1_OK')
  assert.ok(fs.existsSync(path.join(workspace,'PROGRESS.md')))
  assert.ok(Buffer.byteLength(JSON.stringify(seen[0].body))>65536)
  assert.deepEqual(fs.readdirSync(privateDir),[])
})
