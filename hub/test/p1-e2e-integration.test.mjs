import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {
  CONTRACT_HEADER,
  HUB_CONTRACT_VERSION,
  validateAgainstV2Schema
} from '../src/contract-v2.mjs'
import {Ledger} from '../src/ledger.mjs'
import {
  DEFAULT_SCROLLBACK_BYTES,
  ensurePtyDaemonBinary,
  isAppleSiliconDarwin
} from '../src/pty-client.mjs'
import {QuotaSampleStore} from '../src/quota-samples.mjs'
import {
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_PING,
  WS_OP_PONG,
  WS_OP_TEXT,
  createWsFrameParser
} from '../src/ws-v2.mjs'

const __dirname=path.dirname(fileURLToPath(import.meta.url))
const HUB_ROOT=path.resolve(__dirname,'..')
const SERVER_PATH=path.join(HUB_ROOT,'src','server.mjs')

function isPidAlive(pid) {
  if(!pid || !Number.isInteger(Number(pid)) || Number(pid)<=1) return false
  try {
    process.kill(Number(pid),0)
    return true
  } catch {
    return false
  }
}

async function allocatePort() {
  const srv=net.createServer()
  srv.listen(0,'127.0.0.1')
  await once(srv,'listening')
  const port=srv.address().port
  await new Promise(resolve=>srv.close(resolve))
  return port
}

function encodeClientWsFrame(opcode,payload=Buffer.alloc(0)) {
  const data=Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len=data.length
  const mask=randomBytes(4)
  let hdr
  if(len<126) {
    hdr=Buffer.allocUnsafe(2)
    hdr[0]=0x80 | (opcode & 0x0f)
    hdr[1]=0x80 | len
  } else if(len<=0xffff) {
    hdr=Buffer.allocUnsafe(4)
    hdr[0]=0x80 | (opcode & 0x0f)
    hdr[1]=0x80 | 126
    hdr.writeUInt16BE(len,2)
  } else {
    hdr=Buffer.allocUnsafe(10)
    hdr[0]=0x80 | (opcode & 0x0f)
    hdr[1]=0x80 | 127
    hdr.writeBigUInt64BE(BigInt(len),2)
  }
  const masked=Buffer.allocUnsafe(len)
  for(let i=0;i<len;i++) masked[i]=data[i] ^ mask[i & 3]
  return Buffer.concat([hdr,mask,masked])
}

function connectRawWs({port,path:reqPath,headers={}}) {
  return new Promise((resolve,reject)=>{
    const key=randomBytes(16).toString('base64')
    const sock=net.createConnection({host:'127.0.0.1',port})
    sock.setNoDelay(true)

    let handshakeDone=false
    let headerBuf=Buffer.alloc(0)
    let closed=false
    let closeCode=null
    const textMessages=[]
    const binaryMessages=[]
    const waiters=[]

    const notify=()=>{
      for(let i=waiters.length-1;i>=0;i--) {
        const w=waiters[i]
        if(w.check()) {
          waiters.splice(i,1)
          clearTimeout(w.timer)
          w.resolve()
        }
      }
    }

    const parser=createWsFrameParser({
      requireMasked:false,
      maxPayloadBytes:16*1024*1024,
      onMessage:(op,payload)=>{
        if(op===WS_OP_TEXT) {
          const raw=payload.toString('utf8')
          let json=null
          try {json=JSON.parse(raw)} catch {}
          textMessages.push({raw,json})
        } else if(op===WS_OP_BINARY) {
          binaryMessages.push(payload)
        }
        notify()
      },
      onPing:payload=>{
        if(!sock.destroyed) sock.write(encodeClientWsFrame(WS_OP_PONG,payload))
      },
      onClose:payload=>{
        if(payload.length>=2) closeCode=payload.readUInt16BE(0)
        closed=true
        notify()
        if(!sock.destroyed) sock.end()
      }
    })

    const api={
      socket:sock,
      statusCode:0,
      headers:{},
      textMessages,
      binaryMessages,
      get closed() {return closed},
      get closeCode() {return closeCode},
      totalBinaryBytes() {
        let sum=0
        for(const b of binaryMessages) sum+=b.length
        return sum
      },
      binaryBuffer() {
        return binaryMessages.length ? Buffer.concat(binaryMessages) : Buffer.alloc(0)
      },
      sendJson(obj) {
        if(!sock.destroyed) sock.write(encodeClientWsFrame(WS_OP_TEXT,Buffer.from(JSON.stringify(obj),'utf8')))
      },
      sendBinary(buf) {
        if(!sock.destroyed) sock.write(encodeClientWsFrame(WS_OP_BINARY,buf))
      },
      close() {
        if(!sock.destroyed) {
          try {sock.end(encodeClientWsFrame(WS_OP_CLOSE,Buffer.from([0x03,0xe8])))} catch {sock.destroy()}
        }
      },
      waitFor(checkFn,timeoutMs=8000,label='ws condition') {
        if(checkFn()) return Promise.resolve()
        return new Promise((res,rej)=>{
          const timer=setTimeout(()=>{
            const idx=waiters.indexOf(entry)
            if(idx>=0) waiters.splice(idx,1)
            rej(new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`))
          },timeoutMs)
          timer.unref?.()
          const entry={check:checkFn,resolve:res,timer}
          waiters.push(entry)
        })
      }
    }

    sock.once('connect',()=>{
      const extra=Object.entries(headers).map(([k,v])=>`${k}: ${v}\r\n`).join('')
      sock.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n' +
        extra +
        '\r\n'
      )
    })

    sock.on('data',chunk=>{
      if(!handshakeDone) {
        headerBuf=Buffer.concat([headerBuf,chunk])
        const idx=headerBuf.indexOf('\r\n\r\n')
        if(idx===-1) return
        const headStr=headerBuf.subarray(0,idx).toString('utf8')
        const rest=headerBuf.subarray(idx+4)
        const lines=headStr.split('\r\n')
        const m=lines[0].match(/^HTTP\/\d\.\d\s+(\d+)/)
        api.statusCode=m ? Number(m[1]) : 0
        for(const line of lines.slice(1)) {
          const ci=line.indexOf(':')
          if(ci>0) api.headers[line.slice(0,ci).trim().toLowerCase()]=line.slice(ci+1).trim()
        }
        handshakeDone=true
        if(rest.length>0) parser.push(rest)
        resolve(api)
        return
      }
      parser.push(chunk)
    })

    sock.on('close',()=>{
      closed=true
      notify()
    })
    sock.on('error',err=>{
      if(!handshakeDone) reject(err)
      else {
        closed=true
        notify()
      }
    })
  })
}

async function startTempPtyDaemon(tmpBase) {
  const built=ensurePtyDaemonBinary()
  const sockDir=path.join(tmpBase,'run')
  fs.mkdirSync(sockDir,{recursive:true,mode:0o700})
  fs.chmodSync(sockDir,0o700)
  const socketPath=path.join(sockDir,'pty.sock')
  const pidFile=path.join(sockDir,'pty.pid')
  const daemonArgs=[
    '-socket',socketPath,
    '-pidfile',pidFile,
    '-scrollback',String(DEFAULT_SCROLLBACK_BYTES)
  ]
  const useArchReset=isAppleSiliconDarwin() && process.arch!=='arm64'
  const cmd=useArchReset ? '/usr/bin/arch' : built.binPath
  const args=useArchReset ? ['-arm64',built.binPath,...daemonArgs] : daemonArgs
  const proc=spawn(cmd,args,{stdio:['ignore','pipe','pipe']})
  let stderr=''
  proc.stderr.on('data',d=>{stderr+=d.toString('utf8')})
  const deadline=Date.now()+6000
  while(Date.now()<deadline) {
    if(proc.exitCode!==null) {
      throw new Error(`pty-daemon exited early (${proc.exitCode}): ${stderr}`)
    }
    if(fs.existsSync(socketPath)) {
      const ok=await new Promise(resolve=>{
        const c=net.createConnection({path:socketPath})
        c.once('connect',()=>{c.destroy(); resolve(true)})
        c.once('error',()=>{c.destroy(); resolve(false)})
      })
      if(ok) return {proc,socketPath,pidFile,pid:proc.pid,arch:built.arch}
    }
    await sleep(30)
  }
  try {proc.kill('SIGKILL')} catch {}
  throw new Error(`Timed out waiting for pty-daemon at ${socketPath}: ${stderr}`)
}

async function killProcessTreeHard(proc,extraPids=[]) {
  for(const pid of extraPids) {
    if(isPidAlive(pid)) {
      try {process.kill(pid,'SIGKILL')} catch {}
    }
  }
  if(proc && proc.exitCode===null && !proc.signalCode) {
    const exited=once(proc,'exit').catch(()=>{})
    try {proc.kill('SIGTERM')} catch {}
    await Promise.race([exited,sleep(1500)])
    if(proc.exitCode===null && !proc.signalCode) {
      try {proc.kill('SIGKILL')} catch {}
      await Promise.race([exited,sleep(1000)])
    }
  }
  for(const pid of extraPids) {
    const dl=Date.now()+1000
    while(isPidAlive(pid) && Date.now()<dl) await sleep(25)
  }
}

async function spawnTempHub({hubHome,port,token,ptySock,extraEnv={}}) {
  const cfgPath=path.join(hubHome,'config.json')
  if(!fs.existsSync(cfgPath)) {
    fs.writeFileSync(cfgPath,JSON.stringify({
      token,
      port,
      tailscaleIp:'',
      magpie:{enabled:false},
      phase2:{sweepEnabled:false,agyEnabled:false}
    }),{mode:0o600})
  }
  let stderr=''
  const proc=spawn(process.execPath,[SERVER_PATH],{
    env:{
      ...process.env,
      HUB_HOME:hubHome,
      AGENT_CONSOLE_PTY_SOCK:ptySock,
      AGENT_CONSOLE_MAGPIE_ENABLED:'0',
      ...extraEnv
    },
    stdio:['ignore','pipe','pipe']
  })
  proc.stderr.on('data',d=>{stderr+=d.toString('utf8')})
  const deadline=Date.now()+12000
  while(Date.now()<deadline) {
    if(proc.exitCode!==null) {
      throw new Error(`Hub exited early (code=${proc.exitCode}): ${stderr}`)
    }
    try {
      const r=await fetch(`http://127.0.0.1:${port}/health`,{
        headers:{Authorization:`Bearer ${token}`}
      })
      if(r.ok) return {proc,port,token,getStderr:()=>stderr}
    } catch {}
    await sleep(40)
  }
  await killProcessTreeHard(proc)
  throw new Error(`Timed out waiting for Hub on :${port}: ${stderr}`)
}

function initGitRepoWithOrigin(baseDir,name) {
  const bareOrigin=path.join(baseDir,`${name}-origin.git`)
  const repoDir=path.join(baseDir,name)
  fs.mkdirSync(bareOrigin,{recursive:true})
  fs.mkdirSync(repoDir,{recursive:true})
  execFileSync('/usr/bin/git',['init','--bare','-b','main'],{cwd:bareOrigin,stdio:'ignore'})
  execFileSync('/usr/bin/git',['init','-b','main'],{cwd:repoDir,stdio:'ignore'})
  execFileSync('/usr/bin/git',['config','user.name','E2E Tester'],{cwd:repoDir,stdio:'ignore'})
  execFileSync('/usr/bin/git',['config','user.email','e2e@agent-console.local'],{cwd:repoDir,stdio:'ignore'})
  fs.mkdirSync(path.join(repoDir,'src'),{recursive:true})
  fs.writeFileSync(path.join(repoDir,'package.json'),JSON.stringify({
    name,
    version:'1.0.0',
    type:'module',
    scripts:{test:'node --test test/basic.test.mjs'}
  },null,2)+'\n')
  fs.mkdirSync(path.join(repoDir,'test'),{recursive:true})
  fs.writeFileSync(path.join(repoDir,'src','app.mjs'),'export const value = 1\n')
  fs.writeFileSync(
    path.join(repoDir,'test','basic.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import {value} from '../src/app.mjs'; test('ok', () => assert.ok(value >= 1))\n"
  )
  execFileSync('/usr/bin/git',['add','.'],{cwd:repoDir,stdio:'ignore'})
  execFileSync('/usr/bin/git',['commit','-m','init baseline'],{cwd:repoDir,stdio:'ignore'})
  execFileSync('/usr/bin/git',['remote','add','origin',bareOrigin],{cwd:repoDir,stdio:'ignore'})
  execFileSync('/usr/bin/git',['push','-u','origin','main'],{cwd:repoDir,stdio:'ignore'})
  const initialHead=execFileSync('/usr/bin/git',['rev-parse','HEAD'],{cwd:repoDir,encoding:'utf8'}).trim()
  return {repoDir,bareOrigin,initialHead}
}

async function reqJson(port,reqPath,{method='GET',body=undefined,token=null,origin=undefined,expectedStatus=null}={}) {
  const headers={}
  if(token) headers.Authorization=`Bearer ${token}`
  if(origin!==undefined) headers.Origin=origin
  if(body!==undefined) headers['Content-Type']='application/json'
  const res=await fetch(`http://127.0.0.1:${port}${reqPath}`,{
    method,
    headers,
    body:body!==undefined ? JSON.stringify(body) : undefined
  })
  const rawText=await res.text()
  let json=null
  try {json=JSON.parse(rawText)} catch {}
  if(expectedStatus!==null) {
    assert.equal(res.status,expectedStatus,`${method} ${reqPath} expected ${expectedStatus}, got ${res.status}: ${rawText}`)
  }
  return {
    status:res.status,
    headers:res.headers,
    json,
    rawText,
    contractHeader:res.headers.get(CONTRACT_HEADER)
  }
}

function assertV2Schema(defName,payload,label='') {
  const res=validateAgainstV2Schema(defName,payload)
  assert.equal(
    res.ok,
    true,
    `${label || defName} failed ${defName} validation:\n${JSON.stringify(res.errors,null,2)}\npayload=${JSON.stringify(payload).slice(0,800)}`
  )
}

const SKIP_NON_DARWIN_PTY_E2E = process.platform !== 'darwin' ? 'native pty-daemon E2E is darwin-only' : false

test('P1-10 E2E #1: 全量 v2 HTTP 端点契约、X-Hub-Contract-Version: 2.0、45 文件 >200KB 无截断 Diff、CLI 沙箱与两步 Land/Push', {timeout:90000, skip: SKIP_NON_DARWIN_PTY_E2E}, async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1e2e1-'))
  const hubHome=path.join(tmp,'hub')
  fs.mkdirSync(hubHome,{recursive:true,mode:0o700})
  const port=await allocatePort()
  const token=randomBytes(32).toString('hex')
  const daemon=await startTempPtyDaemon(tmp)
  const spawnedPids=[]
  let hub=null

  t.after(async()=>{
    await killProcessTreeHard(hub?.proc,spawnedPids)
    await killProcessTreeHard(daemon.proc,spawnedPids)
    assert.equal(isPidAlive(daemon.pid),false,'pty-daemon 必须已退出无残留')
    for(const pid of spawnedPids) {
      assert.equal(isPidAlive(pid),false,`PTY 子进程 ${pid} 必须已退出无残留`)
    }
    fs.rmSync(tmp,{recursive:true,force:true})
  })

  // Seed deterministic 7d + 5h + expiring_48h quota_samples BEFORE starting Hub
  {
    fs.mkdirSync(path.join(hubHome,'data'),{recursive:true,mode:0o700})
    const seedLedger=new Ledger(hubHome)
    const store=new QuotaSampleStore(seedLedger,{sampleIntervalMs:0})
    const nowMs=Date.now()
    const basePoints=[
      {offsetHours:48,pct7d:95,pct5h:90},
      {offsetHours:24,pct7d:88,pct5h:80},
      {offsetHours:1,pct7d:82,pct5h:70}
    ]
    for(const pt of basePoints) {
      const ts=nowMs-pt.offsetHours*3600*1000
      store.recordSnapshot({
        rows:[
          {
            provider:'codex',
            account_id:'codex-primary',
            availability:'verified',
            healthy:true,
            windows:[
              {name:'5 hours',duration_seconds:18000,remaining_pct:pt.pct5h,resets_at_utc:new Date(nowMs+3*3600*1000).toISOString()},
              {name:'7 days',duration_seconds:7*86400,remaining_pct:pt.pct7d,resets_at_utc:new Date(nowMs+5*86400*1000).toISOString()}
            ]
          },
          {
            provider:'zhipu-2',
            account_id:'zhipu-trial',
            availability:'verified',
            healthy:true,
            expiring_batches:[
              {name:'48h 体验包',expires_at_utc:new Date(nowMs+18*3600*1000).toISOString(),remaining_amount:50000,unit:'tokens'}
            ],
            windows:[
              {name:'daily',duration_seconds:86400,remaining_pct:64}
            ]
          }
        ]
      },{nowMs:ts,force:true})
    }
    seedLedger.db.close()
  }

  hub=await spawnTempHub({hubHome,port,token,ptySock:daemon.socketPath})
  const {repoDir,bareOrigin,initialHead}=initGitRepoWithOrigin(tmp,'sample-proj')

  // 1. Create a task with a >30 KB description and workspace outputs to verify GET /v2/state strips bloat & /tasks/:id/bundle aggregates fully
  const hugeDesc='大段需求说明-'.repeat(4000) // > 40 KB UTF-8
  const createdTaskRes=await reqJson(port,'/tasks',{
    method:'POST',
    token,
    body:{
      title:'验证 v2 轻量态与单任务 Bundle 聚合',
      description:hugeDesc,
      acceptance_criteria:'schema 100% 绿灯且首屏轻量 <20KB',
      assignee:'dsh'
    },
    expectedStatus:200
  })
  const taskId=createdTaskRes.json.id
  const taskWs=path.join(hubHome,'workspaces',taskId)
  fs.mkdirSync(taskWs,{recursive:true,mode:0o700})
  fs.writeFileSync(path.join(taskWs,'PROGRESS.md'),'[step] ready\n')
  fs.writeFileSync(path.join(taskWs,'REPLY.md'),'# Bundle Reply\n验收完成。\n')
  fs.writeFileSync(path.join(hubHome,'logs',`${taskId}.log`),'log line 1\n')

  // 2. GET /v2/state
  const stateRes=await reqJson(port,'/v2/state',{token,expectedStatus:200})
  assert.equal(stateRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2StateResponse',stateRes.json,'GET /v2/state')
  assert.ok(
    Buffer.byteLength(stateRes.rawText,'utf8')<20*1024,
    `GET /v2/state 应保持首屏轻量 < 20 KB，实际 ${Buffer.byteLength(stateRes.rawText,'utf8')} bytes`
  )
  assert.equal(stateRes.json.pty_daemon.connected,true)
  assert.equal(stateRes.json.pty_daemon.arch,isAppleSiliconDarwin() ? 'arm64' : stateRes.json.pty_daemon.arch)
  assert.equal(stateRes.json.pty_daemon.scrollback_bytes,DEFAULT_SCROLLBACK_BYTES)
  const taskInState=stateRes.json.tasks.find(item=>item.id===taskId)
  assert.ok(taskInState,'GET /v2/state 应包含新建任务摘要')
  assert.equal('description' in taskInState,false,'TaskSummary 严禁携带大 description')
  assert.equal('artifacts' in taskInState,false,'TaskSummary 严禁携带 artifacts 数组')
  assert.ok(stateRes.json.quotas.quota_samples.series.length>=2)
  assert.ok(stateRes.json.quotas.expiring_48h.length>=1)
  assert.ok(stateRes.json.nodes.some(n=>n.id==='mac'))

  // 3. GET /tasks/:id/bundle (+ /api/tasks/:id/bundle + /v2/tasks/:id/bundle)
  for(const bundlePath of [`/tasks/${taskId}/bundle`,`/api/tasks/${taskId}/bundle`,`/v2/tasks/${taskId}/bundle`]) {
    const bundleRes=await reqJson(port,bundlePath,{token,expectedStatus:200})
    assert.equal(bundleRes.contractHeader,HUB_CONTRACT_VERSION,`${bundlePath} 必须附带契约头`)
    assertV2Schema('TaskBundleResponse',bundleRes.json,`GET ${bundlePath}`)
    assert.equal(bundleRes.json.task.id,taskId)
    assert.equal(bundleRes.json.task.description,hugeDesc)
    assert.match(bundleRes.json.outputs.progress,/ready/)
    assert.match(bundleRes.json.outputs.log,/log line 1/)
    assert.match(bundleRes.json.outputs.reply,/Bundle Reply/)
    assert.ok(bundleRes.json.checks.length>0)
    assert.ok(bundleRes.json.events.length>0)
  }

  // 4. GET /v2/quotas/samples?days=7&provider=codex
  const samplesAll=await reqJson(port,'/v2/quotas/samples?days=7',{token,expectedStatus:200})
  assert.equal(samplesAll.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('QuotaSamplesResponse',samplesAll.json,'GET /v2/quotas/samples?days=7')
  assert.ok(samplesAll.json.samples.length>=6)
  assert.ok(samplesAll.json.slopes.length>=2)
  assert.ok(samplesAll.json.expiring_48h.length>=1)

  const samplesCodex=await reqJson(port,'/v2/quotas/samples?days=7&provider=codex',{token,expectedStatus:200})
  assert.equal(samplesCodex.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('QuotaSamplesResponse',samplesCodex.json,'GET /v2/quotas/samples?days=7&provider=codex')
  assert.ok(samplesCodex.json.samples.every(s=>s.provider==='codex'))

  // 5. POST /v2/sessions -> GET /v2/sessions -> GET /v2/sessions/:id -> resize -> signal
  const createSessRes=await reqJson(port,'/v2/sessions',{
    method:'POST',
    token,
    body:{
      title:'e2e-interactive-repo-session',
      repo_path:repoDir,
      cli:'shell',
      command:'/bin/sh',
      args:['-c','trap "" WINCH; while true; do sleep 1; done'],
      sandbox_mode:'off'
    },
    expectedStatus:200
  })
  assert.equal(createSessRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('PtySession',createSessRes.json,'POST /v2/sessions')
  const session=createSessRes.json
  if(session.pid) spawnedPids.push(session.pid)
  assert.ok(session.worktree_path && fs.existsSync(session.worktree_path))
  assert.ok(session.task_id)
  assert.equal(session.scrollback_bytes,DEFAULT_SCROLLBACK_BYTES)

  const listSessRes=await reqJson(port,'/v2/sessions',{token,expectedStatus:200})
  assert.equal(listSessRes.contractHeader,HUB_CONTRACT_VERSION)
  assert.ok(listSessRes.json.sessions.some(s=>s.id===session.id))
  for(const s of listSessRes.json.sessions) assertV2Schema('PtySession',s,'GET /v2/sessions item')

  const getSessRes=await reqJson(port,`/v2/sessions/${session.id}`,{token,expectedStatus:200})
  assert.equal(getSessRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('PtySession',getSessRes.json,'GET /v2/sessions/:id')

  const resizeRes=await reqJson(port,`/v2/sessions/${session.id}/resize`,{
    method:'POST',
    token,
    body:{cols:132,rows:42},
    expectedStatus:200
  })
  assert.equal(resizeRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('PtySession',resizeRes.json,'POST /v2/sessions/:id/resize')
  assert.equal(resizeRes.json.cols,132)
  assert.equal(resizeRes.json.rows,42)

  const sigRes=await reqJson(port,`/v2/sessions/${session.id}/signal`,{
    method:'POST',
    token,
    body:{signal:'SIGWINCH'},
    expectedStatus:200
  })
  assert.equal(sigRes.contractHeader,HUB_CONTRACT_VERSION)
  assert.equal(sigRes.json.ok,true)

  // 6. Write 45 files (>200 KB total) + tracked modification into session Worktree -> test diff/files & diff/file (0 truncation)
  const genDir=path.join(session.worktree_path,'src','gen')
  fs.mkdirSync(genDir,{recursive:true})
  const lineBlock='const chunk = "测试中文与英文混合数据0123456789abcdef";\n'.repeat(100) // ~5 KB per file
  for(let i=1;i<=45;i++) {
    const idx=String(i).padStart(2,'0')
    fs.writeFileSync(path.join(genDir,`mod-${idx}.mjs`),`// generated file ${idx}\n${lineBlock}`)
  }
  fs.writeFileSync(path.join(session.worktree_path,'src','app.mjs'),'export const value = 42\n')

  const sessDiffFiles=await reqJson(port,`/v2/sessions/${session.id}/diff/files`,{token,expectedStatus:200})
  assert.equal(sessDiffFiles.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('DiffFilesResponse',sessDiffFiles.json,'GET /v2/sessions/:id/diff/files')
  assert.equal(sessDiffFiles.json.total_files,46,'应精确列出 45 新增 + 1 修改 = 46 个文件')
  assert.ok(sessDiffFiles.json.total_bytes>200*1024,`总变更字节应 > 200 KB，实际 ${sessDiffFiles.json.total_bytes}`)

  const taskDiffFiles=await reqJson(port,`/v2/tasks/${session.task_id}/diff/files`,{token,expectedStatus:200})
  assert.equal(taskDiffFiles.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('DiffFilesResponse',taskDiffFiles.json,'GET /v2/tasks/:id/diff/files')
  assert.equal(taskDiffFiles.json.total_files,46)

  const sessTaskBundle=await reqJson(port,`/tasks/${session.task_id}/bundle`,{token,expectedStatus:200})
  assert.equal(sessTaskBundle.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('TaskBundleResponse',sessTaskBundle.json,'GET /tasks/:sessionTaskId/bundle')
  assert.equal(sessTaskBundle.json.diff_summary.changed_files,46)
  assert.ok(sessTaskBundle.json.diff_summary.total_bytes>200*1024)
  assert.equal(sessTaskBundle.json.diff_summary.truncated,false)

  const singleFileDiff=await reqJson(
    port,
    `/v2/sessions/${session.id}/diff/file?path=${encodeURIComponent('src/gen/mod-01.mjs')}`,
    {token,expectedStatus:200}
  )
  assert.equal(singleFileDiff.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('DiffFileResponse',singleFileDiff.json,'GET /v2/sessions/:id/diff/file')
  assert.equal(singleFileDiff.json.truncated,false)
  assert.match(singleFileDiff.json.diff,/generated file 01/)

  const clippedFileDiff=await reqJson(
    port,
    `/v2/tasks/${session.task_id}/diff/file?path=${encodeURIComponent('src/gen/mod-01.mjs')}&max_bytes=256`,
    {token,expectedStatus:200}
  )
  assert.equal(clippedFileDiff.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('DiffFileResponse',clippedFileDiff.json,'GET /v2/tasks/:id/diff/file clipped')
  assert.equal(clippedFileDiff.json.truncated,true)
  assert.ok(clippedFileDiff.json.bytes<=256)

  // 7. POST /v2/sessions/:id/sandbox (CLI-aware Seatbelt toggle preserving Worktree & uncommitted files)
  fs.writeFileSync(path.join(session.worktree_path,'src','keep-across-sandbox.mjs'),'export const kept = true\n')
  const sbRes=await reqJson(port,`/v2/sessions/${session.id}/sandbox`,{
    method:'POST',
    token,
    body:{enabled:true,allow_network:false,sandbox_mode:'seatbelt'},
    expectedStatus:200
  })
  assert.equal(sbRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('SessionSandboxResponse',sbRes.json,'POST /v2/sessions/:id/sandbox')
  assert.equal(sbRes.json.restarted,true)
  assert.equal(sbRes.json.worktree_preserved,true)
  assert.equal(sbRes.json.effective_sandbox.mode,'seatbelt')
  assert.equal(sbRes.json.effective_sandbox.allow_network,false)
  assert.equal(sbRes.json.session.worktree_path,session.worktree_path)
  if(sbRes.json.session.pid) spawnedPids.push(sbRes.json.session.pid)
  assert.equal(fs.existsSync(path.join(session.worktree_path,'src','keep-across-sandbox.mjs')),true)

  // 8. Two-step Land & Push (DEC-07=B)
  const landRes=await reqJson(port,`/v2/sessions/${session.id}/land`,{
    method:'POST',
    token,
    body:{skip_tests:false},
    expectedStatus:200
  })
  assert.equal(landRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('SessionLandResponse',landRes.json,'POST /v2/sessions/:id/land')
  assert.equal(landRes.json.state,'landed_local')
  assert.equal(landRes.json.tests_ran,true)
  assert.equal(landRes.json.tests_skipped,false)
  assert.equal(landRes.json.already_landed,false)
  const landedCommit=landRes.json.landed_commit
  assert.notEqual(landedCommit,initialHead)

  // Step 1 hard redline: bare origin MUST NOT have moved!
  const originHeadAfterLand=execFileSync('/usr/bin/git',['rev-parse','refs/heads/main'],{cwd:bareOrigin,encoding:'utf8'}).trim()
  assert.equal(originHeadAfterLand,initialHead,'Step 1 land 严禁执行 git push！')

  // Step 1 idempotent repeat
  const landRepeat=await reqJson(port,`/v2/sessions/${session.id}/land`,{
    method:'POST',
    token,
    body:{skip_tests:false},
    expectedStatus:200
  })
  assert.equal(landRepeat.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('SessionLandResponse',landRepeat.json,'POST /v2/sessions/:id/land idempotent')
  assert.equal(landRepeat.json.already_landed,true)
  assert.equal(landRepeat.json.landed_commit,landedCommit)

  // Step 2 error cases: 400 missing expected_commit & 409 commit_mismatch
  const pushMissing=await reqJson(port,`/v2/sessions/${session.id}/push`,{
    method:'POST',
    token,
    body:{mode:'push_only'},
    expectedStatus:400
  })
  assert.equal(pushMissing.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',pushMissing.json,'POST /v2/sessions/:id/push missing expected_commit')
  assert.equal(pushMissing.json.error.code,'expected_commit_required')

  const pushMismatch=await reqJson(port,`/v2/sessions/${session.id}/push`,{
    method:'POST',
    token,
    body:{expected_commit:'0000000000000000000000000000000000000000',mode:'push_only'},
    expectedStatus:409
  })
  assert.equal(pushMismatch.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',pushMismatch.json,'POST /v2/sessions/:id/push mismatch')
  assert.equal(pushMismatch.json.error.code,'commit_mismatch')

  // Step 2 explicit push_only success
  const pushRes=await reqJson(port,`/v2/sessions/${session.id}/push`,{
    method:'POST',
    token,
    body:{expected_commit:landedCommit,mode:'push_only'},
    expectedStatus:200
  })
  assert.equal(pushRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('SessionPushResponse',pushRes.json,'POST /v2/sessions/:id/push')
  assert.equal(pushRes.json.state,'pushed')
  assert.equal(pushRes.json.commit,landedCommit)
  assert.equal(pushRes.json.mode,'push_only')
  assert.equal(pushRes.json.packaged,false)
  assert.equal(pushRes.json.already_pushed,false)

  const originHeadAfterPush=execFileSync('/usr/bin/git',['rev-parse','refs/heads/main'],{cwd:bareOrigin,encoding:'utf8'}).trim()
  assert.equal(originHeadAfterPush,landedCommit,'Step 2 push 必须成功推送至 origin/main')

  // 9. Error responses (400 path traversal / 401 unauth / 403 bad origin / 404 unknown session & route)
  const traversalErr=await reqJson(
    port,
    `/v2/sessions/${session.id}/diff/file?path=${encodeURIComponent('../../etc/passwd')}`,
    {token,expectedStatus:400}
  )
  assert.equal(traversalErr.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',traversalErr.json,'path traversal 400')
  assert.equal(traversalErr.json.error.code,'invalid_diff_path')

  const notFoundSess=await reqJson(port,'/v2/sessions/does-not-exist-999',{token,expectedStatus:404})
  assert.equal(notFoundSess.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',notFoundSess.json,'missing session 404')
  assert.equal(notFoundSess.json.error.code,'session_not_found')

  const notFoundRoute=await reqJson(port,'/v2/nonexistent-endpoint',{token,expectedStatus:404})
  assert.equal(notFoundRoute.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',notFoundRoute.json,'unknown v2 route 404')

  const unauthRes=await reqJson(port,'/v2/state',{expectedStatus:401})
  assert.equal(unauthRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',unauthRes.json,'unauthorized 401')

  const badOriginRes=await reqJson(port,'/v2/state',{token,origin:'http://evil.example',expectedStatus:403})
  assert.equal(badOriginRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',badOriginRes.json,'forbidden origin 403')

  // Read-only token can read /v2/state & /tasks/:id/bundle, but cannot mutate /v2/sessions or open interactive PTY WS
  const readOnlyToken=JSON.parse(fs.readFileSync(path.join(hubHome,'data','dashboard-auth.json'),'utf8')).token
  const roState=await reqJson(port,'/v2/state',{token:readOnlyToken,expectedStatus:200})
  assert.equal(roState.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2StateResponse',roState.json,'readonly GET /v2/state')

  const roBundle=await reqJson(port,`/tasks/${taskId}/bundle`,{token:readOnlyToken,expectedStatus:200})
  assert.equal(roBundle.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('TaskBundleResponse',roBundle.json,'readonly GET /tasks/:id/bundle')

  const roCreateDenied=await reqJson(port,'/v2/sessions',{
    method:'POST',
    token:readOnlyToken,
    body:{cli:'shell'},
    expectedStatus:401
  })
  assert.equal(roCreateDenied.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2ErrorResponse',roCreateDenied.json,'readonly POST /v2/sessions 401')

  const roInteractiveWs=await connectRawWs({
    port,
    path:`/v2/pty/${session.id}?mode=interactive`,
    headers:{Authorization:`Bearer ${readOnlyToken}`}
  })
  assert.equal(roInteractiveWs.statusCode,401,'只读令牌禁止建立 interactive PTY WS')
  roInteractiveWs.close()

  const roObserverWs=await connectRawWs({
    port,
    path:`/v2/pty/${session.id}?cursor=0&mode=observer`,
    headers:{Authorization:`Bearer ${readOnlyToken}`}
  })
  assert.equal(roObserverWs.statusCode,101,'只读令牌允许建立 observer PTY WS')
  await roObserverWs.waitFor(()=>roObserverWs.textMessages.some(m=>m.json?.type==='replay_end'),5000,'observer replay_end')
  roObserverWs.sendJson({type:'signal',signal:'SIGTERM'})
  await roObserverWs.waitFor(()=>roObserverWs.textMessages.some(m=>m.json?.type==='error' && m.json?.code==='signal_failed'),5000,'observer signal rejected')
  roObserverWs.close()

  // POST /v2/sessions/:id/review (returns schema-valid v2 response or 409 gate V2ErrorResponse with contract header)
  const reviewRes=await reqJson(port,`/v2/sessions/${session.id}/review`,{
    method:'POST',
    token,
    body:{checks:'e2e readonly review probe'}
  })
  assert.equal(reviewRes.contractHeader,HUB_CONTRACT_VERSION)
  if(reviewRes.status===200) {
    assert.equal(reviewRes.json.ok,true)
    assert.equal(reviewRes.json.readonly,true)
  } else {
    assertV2Schema('V2ErrorResponse',reviewRes.json,'POST /v2/sessions/:id/review error')
  }

  // Clean close session via POST /v2/sessions/:id/close and DELETE /v2/sessions/:id
  const closeRes=await reqJson(port,`/v2/sessions/${session.id}/close`,{method:'POST',token,body:{},expectedStatus:200})
  assert.equal(closeRes.contractHeader,HUB_CONTRACT_VERSION)
  assert.equal(closeRes.json.ok,true)
  assertV2Schema('PtySession',closeRes.json.session,'POST /v2/sessions/:id/close session')

  const delRes=await reqJson(port,`/v2/sessions/${session.id}`,{method:'DELETE',token,expectedStatus:200})
  assert.equal(delRes.contractHeader,HUB_CONTRACT_VERSION)
  assert.equal(delRes.json.ok,true)
  assertV2Schema('PtySession',delRes.json.session,'DELETE /v2/sessions/:id session')
})

test('P1-10 E2E #2: 真实 Hub 热重启存活演练 — 4 路 PTY 0 退出同 PID、WS 1012、<1s 接管、resync_required、重启窗口中文+ANSI 无损补全', {timeout:90000, skip: SKIP_NON_DARWIN_PTY_E2E}, async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1e2e2-'))
  const hubHome=path.join(tmp,'hub')
  fs.mkdirSync(hubHome,{recursive:true,mode:0o700})
  const port=await allocatePort()
  const token=randomBytes(32).toString('hex')
  const daemon=await startTempPtyDaemon(tmp)
  const ptyPids=[]
  const openSockets=[]
  let hub1=null
  let hub2=null

  t.after(async()=>{
    for(const ws of openSockets) {
      try {ws.close()} catch {}
    }
    await killProcessTreeHard(hub1?.proc,ptyPids)
    await killProcessTreeHard(hub2?.proc,ptyPids)
    await killProcessTreeHard(daemon.proc,ptyPids)
    assert.equal(isPidAlive(daemon.pid),false,'pty-daemon 必须已退出无残留')
    for(const pid of ptyPids) {
      assert.equal(isPidAlive(pid),false,`PTY 进程 ${pid} 必须已退出无残留`)
    }
    fs.rmSync(tmp,{recursive:true,force:true})
  })

  // Start Hub Process #1
  hub1=await spawnTempHub({hubHome,port,token,ptySock:daemon.socketPath})

  // Connect /v2/events on Hub #1
  const evWs1=await connectRawWs({
    port,
    path:'/v2/events',
    headers:{Authorization:`Bearer ${token}`}
  })
  openSockets.push(evWs1)
  assert.equal(evWs1.statusCode,101)
  assert.equal(evWs1.headers['x-hub-contract-version'],HUB_CONTRACT_VERSION)
  await evWs1.waitFor(()=>evWs1.textMessages.some(m=>m.json?.event==='hello'),5000,'hello on hub1')
  const hello1=evWs1.textMessages.find(m=>m.json?.event==='hello').json
  assertV2Schema('WsV2EventFrame',hello1,'hub1 hello frame')
  const oldEpoch=hello1.payload.boot_epoch

  // Launch 4 real active PTY sessions continuously emitting Chinese + 24-bit ANSI across the restart window
  const TOTAL_LINES=90
  const emitterScript=`
    const idx = process.argv[1];
    const total = Number(process.argv[2]);
    let n = 1;
    const timer = setInterval(() => {
      const seq = String(n).padStart(3, '0');
      process.stdout.write('S' + idx + '-L' + seq + '-\\x1b[38;2;46;204;113m中文重启存活测试✨\\x1b[0m\\n');
      n += 1;
      if (n > total) {
        clearInterval(timer);
        process.stdout.write('S' + idx + '-COMPLETE\\n');
      }
    }, 35);
    setTimeout(() => {}, 120000);
  `

  const sessions=[]
  for(let i=0;i<4;i++) {
    const res=await reqJson(port,'/v2/sessions',{
      method:'POST',
      token,
      body:{
        title:`restart-survivor-${i}`,
        cli:'shell',
        command:process.execPath,
        args:['-e',emitterScript,String(i),String(TOTAL_LINES)],
        sandbox_mode:'off'
      },
      expectedStatus:200
    })
    assert.equal(res.contractHeader,HUB_CONTRACT_VERSION)
    assertV2Schema('PtySession',res.json,`POST /v2/sessions #${i}`)
    assert.ok(Number.isInteger(res.json.pid) && res.json.pid>1)
    assert.equal(isPidAlive(res.json.pid),true)
    sessions.push(res.json)
    ptyPids.push(res.json.pid)
  }

  // Attach 4 /v2/pty/:id WS streams on Hub #1
  const ptyWs1=[]
  for(let i=0;i<4;i++) {
    const ws=await connectRawWs({
      port,
      path:`/v2/pty/${sessions[i].id}?cursor=0&mode=interactive`,
      headers:{Authorization:`Bearer ${token}`}
    })
    openSockets.push(ws)
    assert.equal(ws.statusCode,101)
    assert.equal(ws.headers['x-hub-contract-version'],HUB_CONTRACT_VERSION)
    ptyWs1.push(ws)
  }

  // Wait until all 4 PTYs have delivered initial lines (>= L006) before triggering restart
  for(let i=0;i<4;i++) {
    await ptyWs1[i].waitFor(()=>{
      const hasReplayEnd=ptyWs1[i].textMessages.some(m=>m.json?.type==='replay_end')
      const txt=ptyWs1[i].binaryBuffer().toString('utf8')
      return hasReplayEnd && txt.includes(`S${i}-L006-`)
    },8000,`pty #${i} initial output before restart`)
    const replayEnd=ptyWs1[i].textMessages.find(m=>m.json?.type==='replay_end').json
    assertV2Schema('WsV2PtyControlFrame',replayEnd,`pty #${i} hub1 replay_end`)
  }

  const lastSeqBeforeRestart=evWs1.textMessages.at(-1)?.json?.seq ?? hello1.payload.latest_seq

  // Trigger REAL DrainReloader graceful restart on Hub #1
  const hub1ExitPromise=once(hub1.proc,'exit')
  const reloadRes=await reqJson(port,'/api/console/reload',{
    method:'POST',
    token,
    body:{reason:'e2e_phase1_restart_drill',mode:'drain_restart'},
    expectedStatus:200
  })
  assert.equal(reloadRes.json.scheduled,true)
  assert.equal(reloadRes.json.mode,'drain_restart')

  // Verify hub.draining frame + WS 1012 close across /v2/events AND all 4 /v2/pty/:id sockets
  await evWs1.waitFor(()=>evWs1.textMessages.some(m=>m.json?.event==='hub.draining'),5000,'hub.draining on /v2/events')
  const drainingFrame=evWs1.textMessages.find(m=>m.json?.event==='hub.draining').json
  assertV2Schema('WsV2EventFrame',drainingFrame,'hub.draining frame')
  assert.equal(drainingFrame.payload.active_sessions_preserved,true)

  await evWs1.waitFor(()=>evWs1.closed,5000,'evWs1 close')
  assert.equal(evWs1.closeCode,1012,'/v2/events 必须以 RFC6455 1012 关闭')

  for(let i=0;i<4;i++) {
    await ptyWs1[i].waitFor(()=>ptyWs1[i].closed,5000,`ptyWs1[${i}] close`)
    assert.equal(ptyWs1[i].closeCode,1012,`/v2/pty/${sessions[i].id} 必须以 RFC6455 1012 关闭`)
  }

  // Wait for Hub #1 process to exit cleanly
  const [hub1ExitCode]=await Promise.race([
    hub1ExitPromise,
    sleep(6000).then(()=>{throw new Error('Hub #1 did not exit within 6s after DrainReloader')})
  ])
  assert.equal(hub1ExitCode,0,'Hub #1 应优雅退出 (code=0)')

  // Snapshot exact pre-restart received buffers & cursors AFTER Hub #1 closed all WS sockets
  const preBuffers=ptyWs1.map(ws=>ws.binaryBuffer())
  const preCursors=preBuffers.map(b=>b.length)

  // Keep Hub offline for 400ms while all 4 PTYs keep producing Chinese+ANSI output into pty-daemon!
  await sleep(400)
  for(let i=0;i<4;i++) {
    assert.equal(isPidAlive(ptyPids[i]),true,`Hub 停机期间 PTY #${i} (PID ${ptyPids[i]}) 必须持续存活`)
  }

  // Start brand-new Hub Process #2 pointing at the SAME SQLite & SAME pty.sock
  const tBootStart=performance.now()
  hub2=await spawnTempHub({hubHome,port,token,ptySock:daemon.socketPath})
  const [health2Res,state2Res]=await Promise.all([
    reqJson(port,'/health',{token,expectedStatus:200}),
    reqJson(port,'/v2/state',{token,expectedStatus:200})
  ])
  const bootAndReconcileMs=performance.now()-tBootStart
  const inProcessReconcileMs=Date.parse(state2Res.json.generated_at)-Date.parse(health2Res.json.build.started_at)
  assert.equal(state2Res.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2StateResponse',state2Res.json,'Hub #2 GET /v2/state')
  assert.notEqual(state2Res.json.boot_epoch,oldEpoch,'新 Hub 必须拥有全新 boot_epoch')
  assert.equal(state2Res.json.pty_daemon.connected,true)
  assert.equal(state2Res.json.pty_daemon.active_sessions,4)
  assert.ok(inProcessReconcileMs<1000,`新 Hub reconcileWithDaemon() 接管耗时应 < 1s，实际 ${inProcessReconcileMs}ms`)
  assert.ok(bootAndReconcileMs<5000,`新 Hub 冷启+接管总耗时应快速完成，实际 ${Math.round(bootAndReconcileMs)}ms`)

  // Verify ALL 4 sessions reconciled with IDENTICAL PIDs and 0 exits!
  for(let i=0;i<4;i++) {
    const recovered=state2Res.json.sessions.find(s=>s.id===sessions[i].id)
    assert.ok(recovered,`新 Hub 必须接管会话 #${i}`)
    assert.equal(recovered.pid,ptyPids[i],`会话 #${i} PID 必须完全不变`)
    assert.equal(recovered.state,'running')
    assert.equal(recovered.exit_code,null)
    assert.equal(isPidAlive(ptyPids[i]),true)
  }

  // Reconnect /v2/events?since=<oldSeq>&epoch=<oldEpoch> -> MUST receive hello + resync_required(epoch_mismatch)
  const evWs2=await connectRawWs({
    port,
    path:`/v2/events?since=${lastSeqBeforeRestart}&epoch=${encodeURIComponent(oldEpoch)}`,
    headers:{Authorization:`Bearer ${token}`}
  })
  openSockets.push(evWs2)
  assert.equal(evWs2.statusCode,101)
  assert.equal(evWs2.headers['x-hub-contract-version'],HUB_CONTRACT_VERSION)
  await evWs2.waitFor(()=>evWs2.textMessages.length>=2,5000,'hello + resync_required on hub2')
  const hello2=evWs2.textMessages[0].json
  const resyncFrame=evWs2.textMessages[1].json
  assertV2Schema('WsV2EventFrame',hello2,'hub2 hello frame')
  assertV2Schema('WsV2EventFrame',resyncFrame,'hub2 resync_required frame')
  assert.equal(hello2.event,'hello')
  assert.equal(resyncFrame.event,'resync_required')
  assert.equal(resyncFrame.payload.reason,'epoch_mismatch')
  assert.equal(resyncFrame.payload.requested_epoch,oldEpoch)
  assert.equal(resyncFrame.payload.current_epoch,state2Res.json.boot_epoch)

  // Verify live task.updated event bridging on Hub #2 /v2/events
  const createdAfterRestart=await reqJson(port,'/tasks',{
    method:'POST',
    token,
    body:{title:'重启后事件桥接校验',description:'验证 task.updated',acceptance_criteria:'通过',assignee:'dsh'},
    expectedStatus:200
  })
  await evWs2.waitFor(
    ()=>evWs2.textMessages.some(m=>m.json?.event==='task.updated' && m.json?.payload?.task_id===createdAfterRestart.json.id),
    5000,
    'live task.updated frame on hub2'
  )
  const taskEvFrame=evWs2.textMessages.find(m=>m.json?.event==='task.updated' && m.json?.payload?.task_id===createdAfterRestart.json.id).json
  assertV2Schema('WsV2EventFrame',taskEvFrame,'hub2 task.updated frame')

  // Reconnect all 4 /v2/pty/:id?cursor=<preCursor> -> verify LOSSLESS Chinese+ANSI catch-up (0 drops, 0 dupes, 0 U+FFFD)
  const ptyWs2=[]
  for(let i=0;i<4;i++) {
    const ws=await connectRawWs({
      port,
      path:`/v2/pty/${sessions[i].id}?cursor=${preCursors[i]}&mode=interactive`,
      headers:{Authorization:`Bearer ${token}`}
    })
    openSockets.push(ws)
    assert.equal(ws.statusCode,101)
    assert.equal(ws.headers['x-hub-contract-version'],HUB_CONTRACT_VERSION)
    ptyWs2.push(ws)
  }

  for(let i=0;i<4;i++) {
    await ptyWs2[i].waitFor(()=>{
      const hasReplayEnd=ptyWs2[i].textMessages.some(m=>m.json?.type==='replay_end')
      const combined=Buffer.concat([preBuffers[i],ptyWs2[i].binaryBuffer()]).toString('utf8')
      return hasReplayEnd && combined.includes(`S${i}-COMPLETE`)
    },12000,`pty #${i} lossless catch-up to COMPLETE`)

    const replayEnd2=ptyWs2[i].textMessages.find(m=>m.json?.type==='replay_end').json
    assertV2Schema('WsV2PtyControlFrame',replayEnd2,`pty #${i} hub2 replay_end`)

    const fullText=Buffer.concat([preBuffers[i],ptyWs2[i].binaryBuffer()]).toString('utf8')
    assert.equal(fullText.includes('\uFFFD'),false,`PTY #${i} 拼接流严禁出现 U+FFFD 乱码`)

    for(let lineNo=1;lineNo<=TOTAL_LINES;lineNo++) {
      const tokenStr=`S${i}-L${String(lineNo).padStart(3,'0')}-\x1b[38;2;46;204;113m中文重启存活测试✨\x1b[0m`
      const firstIdx=fullText.indexOf(tokenStr)
      assert.notEqual(firstIdx,-1,`PTY #${i} 丢失重启窗口输出行 ${lineNo}`)
      const secondIdx=fullText.indexOf(tokenStr,firstIdx+1)
      assert.equal(secondIdx,-1,`PTY #${i} 出现重复输出行 ${lineNo}`)
    }
    assert.equal(isPidAlive(ptyPids[i]),true,`PTY #${i} (PID ${ptyPids[i]}) 补全后仍存活`)
  }
})

test('P1-10 E2E #3: v1 路由 (/events /health /tasks) 100% 兼容、无 pty-daemon 优雅降级、quota_samples 不破坏 dbStamp()', {timeout:45000}, async t=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ac-p1e2e3-'))
  const hubHome=path.join(tmp,'hub')
  fs.mkdirSync(hubHome,{recursive:true,mode:0o700})
  const port=await allocatePort()
  const token=randomBytes(32).toString('hex')
  const missingSock=path.join(tmp,'nonexistent-pty.sock')
  const openSockets=[]
  let hub=null

  t.after(async()=>{
    for(const ws of openSockets) {
      try {ws.close()} catch {}
    }
    await killProcessTreeHard(hub?.proc)
    fs.rmSync(tmp,{recursive:true,force:true})
  })

  // 1. Hub starts cleanly WITHOUT pty-daemon running (graceful degradation)
  hub=await spawnTempHub({hubHome,port,token,ptySock:missingSock})

  const stateRes=await reqJson(port,'/v2/state',{token,expectedStatus:200})
  assert.equal(stateRes.contractHeader,HUB_CONTRACT_VERSION)
  assertV2Schema('V2StateResponse',stateRes.json,'GET /v2/state without pty-daemon')
  assert.equal(stateRes.json.pty_daemon.connected,false)

  // 2. V1 /health, /tasks, and WS /events?hello=1 remain 100% compatible
  const healthRes=await reqJson(port,'/health',{token,expectedStatus:200})
  assert.equal(healthRes.contractHeader,null,'v1 /health 不应附加 v2 契约头')
  assert.ok(healthRes.json.build?.pid)
  assert.ok(Array.isArray(healthRes.json.nodes))

  const v1Ws=await connectRawWs({
    port,
    path:'/events?hello=1',
    headers:{Authorization:`Bearer ${token}`}
  })
  openSockets.push(v1Ws)
  assert.equal(v1Ws.statusCode,101)
  await v1Ws.waitFor(()=>v1Ws.textMessages.some(m=>m.json?.event==='hub_hello'),5000,'v1 hub_hello')

  const created=await reqJson(port,'/tasks',{
    method:'POST',
    token,
    body:{title:'v1 兼容回归任务',description:'校验 /tasks 与 /events',acceptance_criteria:'通过',assignee:'dsh'},
    expectedStatus:200
  })
  assert.ok(created.json.id)
  await v1Ws.waitFor(()=>v1Ws.textMessages.some(m=>m.json?.task_id===created.json.id),5000,'v1 task event on /events')

  const listV1=await reqJson(port,'/tasks',{token,expectedStatus:200})
  assert.equal(Array.isArray(listV1.json),true)
  assert.ok(listV1.json.some(item=>item.id===created.json.id))

  // 3. Direct SQLite verification: quota_samples writes NEVER invalidate Ledger.dbStamp()
  const stampHome=path.join(tmp,'stamp-check')
  fs.mkdirSync(path.join(stampHome,'data'),{recursive:true,mode:0o700})
  const ledger=new Ledger(stampHome)
  t.after(()=>{try {ledger.db.close()} catch {}})
  const qStore=new QuotaSampleStore(ledger,{sampleIntervalMs:0})
  const stampBefore=ledger.dbStamp()
  const rec=qStore.recordSnapshot({
    rows:[
      {
        provider:'codex',
        account_id:'codex-check',
        availability:'verified',
        healthy:true,
        windows:[{name:'5 hours',duration_seconds:18000,remaining_pct:88}]
      }
    ]
  },{force:true})
  assert.equal(rec.recorded,true)
  assert.equal(rec.inserted,1)
  const stampAfter=ledger.dbStamp()
  assert.equal(stampAfter,stampBefore,'quota_samples 写入严禁导致 Ledger.dbStamp() 失效！')
})
