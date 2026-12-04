import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync,spawn} from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {runDashboardUiSmoke} from '../src/ui-smoke.mjs'
import {computeOpsBadge} from '../src/ops-badge.mjs'

function mockCdp(exception) {
  const commands=[]
  let mounted=false
  const reply=({id,method,params},send)=>{
    commands.push({method,params})
    if(method==='Page.navigate' && exception) {
      send({method:exception,params:exception==='Runtime.exceptionThrown'
        ? {exceptionDetails:{exception:{description:'TypeError: fixture is null'},url:'http://fixture/dashboard.js',lineNumber:4}}
        : {entry:{level:'error',text:'fixture resource failed'}}})
    }
    let result={}
    if(method==='Runtime.evaluate') {
      const {expression}=params
      let value=true
      if(expression.includes('form#unlock #token')) value='unlock'
      else if(expression.includes('requestSubmit()')) mounted=true
      else if(expression.includes("querySelector('#dashboard')")) value=mounted
      else if(expression.includes('elementFromPoint')) value={x:12,y:34}
      else if(expression.includes('.task-node:not(.active)')) value='#task-tree .task-node'
      else if(expression.includes('.task-node .title')) value='Fixture title'
      result={result:{value}}
    }
    send({id,result})
  }
  return {commands,reply}
}

async function mockTransport(t,reply) {
  // Use a real upgrade when loopback is available. The same protocol fixture
  // also runs in sandboxes that prohibit bind().
  if(typeof WebSocket==='function') {
    const server=http.createServer()
    const sockets=new Set()
    server.on('upgrade',(req,socket)=>{
      sockets.add(socket)
      socket.on('close',()=>sockets.delete(socket))
      socket.on('error',()=>socket.destroy())
      const accept=createHash('sha1').update(req.headers['sec-websocket-key']+
        '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
      let buffer=Buffer.alloc(0)
      socket.on('data',chunk=>{
        buffer=Buffer.concat([buffer,chunk])
        while(buffer.length>=2) {
          const opcode=buffer[0]&15
          if(opcode===8) return socket.end(Buffer.from([0x88,0]))
          let size=buffer[1]&127, offset=2
          if(size===126) {
            if(buffer.length<4) return
            size=buffer.readUInt16BE(2)
            offset=4
          }
          if(buffer.length<offset+4+size) return
          const mask=buffer.subarray(offset,offset+4)
          const payload=buffer.subarray(offset+4,offset+4+size)
          for(let i=0;i<size;i++) payload[i]^=mask[i%4]
          buffer=buffer.subarray(offset+4+size)
          reply(JSON.parse(payload),message=>{
            const bytes=Buffer.from(JSON.stringify(message))
            const header=bytes.length<126 ? Buffer.from([0x81,bytes.length]) : Buffer.from([0x81,126,0,0])
            if(header.length===4) header.writeUInt16BE(bytes.length,2)
            socket.write(Buffer.concat([header,bytes]))
          })
        }
      })
    })
    try {
      await new Promise((resolve,reject)=>{
        server.once('error',reject)
        server.listen(0,'127.0.0.1',resolve)
      })
      t.after(()=>{for(const socket of sockets) socket.destroy(); server.close()})
      return {cdpEndpoint:'ws://127.0.0.1:'+server.address().port+'/devtools/page/test'}
    } catch(error) {
      if(!['EPERM','EACCES'].includes(error.code)) throw error
    }
  }
  return {
    cdpEndpoint:'ws://fixture.invalid/devtools/page/test',
    openSocket() {
      const socket=new EventTarget()
      socket.readyState=0
      queueMicrotask(()=>{
        socket.readyState=1
        socket.dispatchEvent(new Event('open'))
      })
      socket.send=data=>queueMicrotask(()=>reply(JSON.parse(data),message=>
        socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}))))
      socket.close=()=>{socket.readyState=3; socket.dispatchEvent(new Event('close'))}
      return socket
    }
  }
}

test('CDP 启用异常监听、配对解锁并完成全部真实鼠标指令',async t=>{
  const mock=mockCdp()
  const result=await runDashboardUiSmoke({
    ...await mockTransport(t,mock.reply),targetUrl:'http://fixture/dashboard',token:'fixture-token'
  })
  assert.equal(result.passed,true,JSON.stringify(result))
  assert.equal(result.ran,true)
  assert.equal(result.skipped,false)
  assert.equal(result.checks.length,4)
  assert.ok(mock.commands.find(({params})=>params.expression?.includes("querySelector('form#unlock').requestSubmit()")))
  const nav=mock.commands.findIndex(({method})=>method==='Page.navigate')
  for(const method of ['Runtime.enable','Log.enable','Page.enable']) {
    assert.ok(mock.commands.slice(0,nav).some(command=>command.method===method))
  }
  const mouse=mock.commands.filter(({method})=>method==='Input.dispatchMouseEvent').map(({params})=>params.type)
  assert.deepEqual(mouse,Array.from({length:7},()=>['mousePressed','mouseReleased']).flat())
})

for(const event of ['Runtime.exceptionThrown','Log.entryAdded']) {
  test('CDP 页面报错阻断 '+event,async t=>{
    const mock=mockCdp(event)
    const result=await runDashboardUiSmoke({...await mockTransport(t,mock.reply),targetUrl:'http://fixture/dashboard'})
    assert.equal(result.ran,true)
    assert.equal(result.passed,false)
    assert.equal(result.skipped,false)
    assert.match(result.errors[0],event==='Runtime.exceptionThrown'
      ? /Runtime\.exceptionThrown.*TypeError: fixture is null.*dashboard\.js:5/
      : /Log\.entryAdded.*fixture resource failed/)
    assert.equal(mock.commands.some(({method})=>method==='Input.dispatchMouseEvent'),false)
  })
}

test('不存在的 CHROME_BIN 明确跳过',async ()=>{
  const result=await runDashboardUiSmoke({env:{CHROME_BIN:path.join(os.tmpdir(),'missing-ui-smoke-browser')}})
  assert.equal(result.ran,false)
  assert.equal(result.skipped,true)
  assert.equal(result.passed,false)
  assert.match(result.reason,/CHROME_BIN/)
})

for(const restricted of [true,false]) {
  test(restricted ? '沙箱 EPERM 跳过并回收进程和目录' : '超时强制回收进程和目录',async t=>{
    const tempRoot=fs.mkdtempSync(path.join(os.tmpdir(),'ui-smoke-test-'))
    t.after(()=>fs.rmSync(tempRoot,{recursive:true,force:true}))
    let browser
    const result=await runDashboardUiSmoke({
      tempRoot,timeoutMs:restricted ? 2500 : 500,env:{CHROME_BIN:process.execPath},
      browserLauncher(binary,profile) {
        fs.mkdirSync(profile)
        browser=spawn(binary,['-e',restricted
          ? 'console.error("listen EPERM: sandbox denied");process.exit(1)'
          : 'process.stdin.on("end",()=>process.exit(7)).resume();setTimeout(()=>process.exit(9),3000)'],
        {detached:process.platform!=='win32',stdio:[restricted ? 'ignore' : 'pipe','ignore','pipe']})
        if(!restricted) {
          // Seatbelt can deny both group and per-PID signals. Closing the
          // fixture's stdin still lets us verify teardown waits for close.
          const kill=browser.kill.bind(browser)
          browser.kill=signal=>{
            if(kill(signal)) return true
            browser.stdin.end()
            return true
          }
        }
        return browser
      }
    })
    assert.equal(result.ran,false)
    assert.equal(result.passed,false)
    assert.equal(result.skipped,restricted,JSON.stringify(result))
    assert.match(restricted ? result.reason : result.errors[0],restricted ? /EPERM/ : /超时/)
    assert.deepEqual(fs.readdirSync(tempRoot),[])
    assert.ok(browser.pid)
    if(restricted) assert.equal(browser.exitCode,1)
    else assert.ok(browser.signalCode==='SIGKILL' || browser.exitCode===7,JSON.stringify(result))
  })
}

test('落仓门禁记录失败并保留副本，重试通过后点亮徽章和核验项',
  {skip:Number(process.versions.node.split('.')[0])<22},async t=>{
    const {Ledger}=await import('../src/ledger.mjs')
    const {Dispatcher}=await import('../src/dispatch.mjs')
    const {landTaskWorktree}=await import('../src/self-iterate.mjs')
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'ui-smoke-land-test-'))
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
    fs.mkdirSync(path.join(root,'data'))
    const ledger=new Ledger(root)
    t.after(()=>ledger.db.close())
    const repo=path.join(root,'repo'), wt=path.join(root,'candidate')
    const git=(dir,...args)=>execFileSync('/usr/bin/git',['-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
    fs.mkdirSync(path.join(repo,'hub/src/dashboard'),{recursive:true})
    fs.mkdirSync(path.join(repo,'android'))
    for(const name of ['hub/src/server.mjs','android/gradlew','hub/src/dashboard/dashboard.js']) {
      fs.writeFileSync(path.join(repo,name),'// fixture baseline\n')
    }
    git(repo,'init','-b','main')
    git(repo,'add','.')
    git(repo,'-c','user.email=test@example.invalid','-c','user.name=Test','commit','-m','Fixture')
    const base=git(repo,'rev-parse','HEAD')
    const task=ledger.create({title:'UI smoke landing',description:'Fixture',repository:repo})
    git(repo,'worktree','add','-b','agent-task/'+task.id,wt)
    ledger.db.prepare("UPDATE tasks SET status='已通过',worktree_path=? WHERE id=?").run(wt,task.id)
    const dashboard=path.join(wt,'hub','src','dashboard')
    fs.writeFileSync(path.join(dashboard,'dashboard.js'),'// candidate\n')
    const fail={ran:true,skipped:false,passed:false,errors:['TypeError: fixture']}
    assert.throws(()=>landTaskWorktree(ledger,null,task.id,{runTests:false,uiSmokeRunner:()=>fail}),
      {code:'land_ui_smoke_failed'})
    assert.equal(git(repo,'rev-parse','HEAD'),base)
    assert.equal(ledger.task(task.id).worktree_path,wt)
    assert.equal(computeOpsBadge(ledger.task(task.id)).text,'落仓待处理')
    const pass={ran:true,skipped:false,passed:true,checks:['首页挂载'],duration_ms:42,checked_at:new Date().toISOString()}
    const landed=landTaskWorktree(ledger,null,task.id,{runTests:false,uiSmokeRunner:dir=>{
      assert.equal(fs.realpathSync(dir),fs.realpathSync(dashboard))
      return pass
    }})
    const updated=ledger.task(task.id)
    assert.equal(landed.landed,true)
    assert.equal(updated.spec.last_landed.ui_smoke.passed,true)
    assert.deepEqual(updated.spec.release.ui_smoke,updated.spec.last_landed.ui_smoke)
    assert.match(computeOpsBadge(updated).text,/已点过/)
    const checks=Dispatcher.prototype.taskChecks.call({
      ledger,requiresSourceInspection:()=>false
    },updated)
    assert.equal(checks.find(check=>check.name==='页面实测已点过').status,'pass')
  })
