import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {mkdtempSync,existsSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {Gateway} from '../src/gateway.mjs'
import {magpieBinary,parseUsage} from '../src/magpie-sync.mjs'

const execute=promisify(execFile)
async function listen(server) {server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port}
function close(server) {server.close();server.closeAllConnections()}

test('实际 Magpie 隔离网关的白名单、故障行为和预算边界',{
  skip:process.platform!=='darwin' || !existsSync(magpieBinary),timeout:60000
},async t=>{
  const home=mkdtempSync(join(tmpdir(),'hub-magpie-test-')), requests=[]
  const config=join(home,'.config')
  const stub=createServer(async (req,res)=>{
    res.setHeader('Content-Type','application/json')
    if(req.method==='GET') return res.end(JSON.stringify({data:[{id:'gpt-4o'},{id:'gpt-4o-mini'}]}))
    const parts=[]
    for await(const chunk of req) parts.push(chunk)
    const input=JSON.parse(Buffer.concat(parts)),mode=input.messages.at(-1).content
    requests.push(mode)
    if(mode==='timeout') return
    if(['429','exhausted'].includes(mode)) {
      res.statusCode=429
      return res.end(JSON.stringify({error:{message:mode==='429'?'fixture rate limited':'fixture quota exhausted',
        type:mode==='429'?'rate_limit_error':'insufficient_quota'}}))
    }
    const tokens=mode==='expensive'?1000000:10
    res.end(JSON.stringify({id:randomUUID(),object:'chat.completion',model:input.model,
      choices:[{index:0,message:{role:'assistant',content:'fixture'},finish_reason:'stop'}],
      usage:{prompt_tokens:tokens,completion_tokens:tokens,total_tokens:2*tokens}}))
  })
  const stubPort=await listen(stub)
  const reserve=createServer(), port=await listen(reserve)
  await new Promise(resolve=>reserve.close(resolve))
  const base='http://127.0.0.1:'+port
  const env={HOME:home,XDG_CONFIG_HOME:config,PATH:'/usr/bin:/bin',MAGPIE_ADDR:'127.0.0.1:'+port,
    MAGPIE_NO_STATS:'1',MAGPIE_NO_ACCOUNTS:'1',MAGPIE_DRAIN:'1s'}
  let proc
  t.after(async()=>{
    close(stub)
    if(proc?.exitCode===null && !proc.signalCode) {const end=once(proc,'exit');proc.kill();await end}
    rmSync(home,{recursive:true,force:true})
  })
  const mag=async(...args)=>(await execute(magpieBinary,args,{env,timeout:15000})).stdout
  assert.ok((await mag('data')).startsWith('files: '+join(config,'magpie')))
  await mag('provider','add','Fixture','id=openai',`url=http://127.0.0.1:${stubPort}/v1`,'key=fixture-secret','models=gpt-4o,gpt-4o-mini')
  await mag('provider','set','openai','errors=pass','patience=off')
  proc=spawn(magpieBinary,['serve'],{env,stdio:'ignore'})
  let available=false
  for(let i=0;i<50;i++) {
    if(await fetch(base+'/v1/models',{signal:AbortSignal.timeout(400)}).then(async r=>{await r.body?.cancel();return r.ok},()=>false)) {available=true;break}
    await sleep(100)
  }
  assert.ok(available)
  const usageFile=join(config,'magpie/usage.jsonl')
  const gateway=new Gateway(magpieBinary,env)
  const ask=async(key,mode,model='openai/gpt-4o',timeout=5000)=>{
    const res=await fetch(base+'/v1/chat/completions',{method:'POST',signal:AbortSignal.timeout(timeout),
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify({model,messages:[{role:'user',content:mode}],max_tokens:mode==='expensive'?1000000:64})})
    return {status:res.status,text:await res.text()}
  }
  // This fingerprint belongs to the synthetic fixture-secret, not a real API key.
  const route={provider:'openai',model:'gpt-4o',account:'b3c53c0882',token_limit:10000000,cost_limit_usd:2}
  await assert.rejects(gateway.issue(randomUUID(),{...route,account:'0000000000'}),/issue/)
  assert.equal(requests.length,0)
  const k=await gateway.issue(randomUUID(),route)
  assert.equal((await ask(k.key,'bad-model','openai/gpt-4o-mini')).status,403)
  assert.deepEqual(requests,[])
  assert.equal((await ask(k.key,'expensive')).status,200)
  const after=await ask(k.key,'budget-exhausted')
  assert.equal(after.status,429)
  assert.match(after.text,/\$12\.50.*\$2\.00/)
  assert.deepEqual(requests,['expensive'])
  await gateway.revoke(k.id)
  const rows=parseUsage(readFileSync(usageFile,'utf8'))
  assert.equal(rows.filter(r=>r.callerKeyId===k.id && r.status===200).length,1)
  assert.equal(rows.filter(r=>r.callerKeyId===k.id && r.model==='gpt-4o-mini').length,0)

  for(const mode of ['429','exhausted','timeout']) {
    const fault=await gateway.issue(randomUUID(),route)
    try {
      if(mode==='timeout') await assert.rejects(ask(fault.key,mode,'openai/gpt-4o',800),{name:'TimeoutError'})
      else assert.equal((await ask(fault.key,mode)).status,429)
    } finally {await gateway.revoke(fault.id)}
  }
  assert.deepEqual(requests,['expensive','429','exhausted','timeout'])
})
