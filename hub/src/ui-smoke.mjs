import {spawn, spawnSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

const windows=process.platform==='win32'
const serverEntry=fileURLToPath(new URL('./server.mjs',import.meta.url))
const restricted=/\b(?:EPERM|EACCES)\b|operation not permitted|permission denied|no usable sandbox|file system sandbox blocked/i

function findChrome(env) {
  const candidates=env.CHROME_BIN!==undefined ? [env.CHROME_BIN] : [
    ...['Google Chrome','Chromium','Microsoft Edge'].map(name=>'/Applications/'+name+'.app/Contents/MacOS/'+name),
    ...[env.PROGRAMFILES,env['PROGRAMFILES(X86)'],env.LOCALAPPDATA].filter(Boolean).flatMap(dir=>
      ['Google/Chrome/Application/chrome.exe','Chromium/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe']
        .map(file=>path.join(dir,file))),
    ...(env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(dir=>
      ['google-chrome','google-chrome-stable','chromium','chromium-browser','microsoft-edge','chrome.exe','msedge.exe']
        .map(file=>path.join(dir,file)))
  ]
  return candidates.find(file=>{
    try {
      fs.accessSync(file,fs.constants.X_OK)
      return fs.statSync(file).isFile()
    } catch {return false}
  })
}

function until(promise,signal) {
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason)
    if(signal.aborted) abort()
    else signal.addEventListener('abort',abort,{once:true})
    promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort))
  })
}

function track(child,children) {
  let stderr=''
  child.stderr?.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-8192)})
  const closed=new Promise(resolve=>child.once('close',resolve))
  children.push({child,closed})
  const ended=new Promise((_,reject)=>{
    child.once('error',reject)
    child.once('close',(code,signal)=>reject(new Error('子进程退出 ('+(code ?? signal)+'): '+stderr.trim().slice(-1500))))
  })
  ended.catch(()=>{})
  return ended
}

async function stop({child,closed}) {
  if(child.pid) {
    try {
      if(!windows) {
        try {process.kill(-child.pid,'SIGKILL')}
        catch(error) {
          if(error.code!=='EPERM') throw error
          if(child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
        }
      }
      else if(child.exitCode===null && child.signalCode===null) {
        spawnSync('taskkill',['/pid',String(child.pid),'/T','/F'],{timeout:800,stdio:'ignore'})
        child.kill('SIGKILL')
      }
    } catch(error) {
      if(error.code!=='ESRCH') throw error
    }
  }
  await until(closed,AbortSignal.timeout(1200))
}

async function startHub(home,dashboardDir,children,signal) {
  const token=randomBytes(32).toString('hex')
  fs.mkdirSync(path.join(home,'data'),{recursive:true,mode:0o700})
  fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({
    token,port:42861,tailscaleIp:'disabled',projectRoots:[home],phase2:{agyEnabled:false,sweepEnabled:true}
  }),{mode:0o600})
  const {Ledger}=await import('./ledger.mjs')
  signal.throwIfAborted()
  const ledger=new Ledger(home)
  try {
    ledger.create({title:'帮我修复导出报错'})
    const parent=ledger.create({title:'请帮我优化任务列表'})
    const {Collaboration}=await import('./collaboration.mjs')
    const collab=new Collaboration(ledger,{root:home},{})
    collab.configure(parent.id,{blind:true,review:false})
    const child=ledger.create({title:'验证筛选计数'},'admin',parent.id)
    collab.configure(child.id,{blind:false,review:true})
    ledger.tx(()=>{
      for(const kind of ['plan-dsh','merge']) collab.createJob(parent,kind,0,'检查列表')
      const review=collab.createJob(child,'review',1,'只读审查')
      collab.createJob(child,'arbiter',1,'第三方裁决')
      ledger.db.prepare(`UPDATE tasks SET status='待验收',artifacts='["REPLY.md"]' WHERE id=?`).run(review)
      const dir=path.join(home,'workspaces',review)
      fs.mkdirSync(dir,{recursive:true})
      fs.writeFileSync(path.join(dir,'REPLY.md'),JSON.stringify({blockers:[],suggestions:['CDP 审查样例']}))
      const failTs=new Date().toISOString()
      for(let i=0;i<3;i++) {
        ledger.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)')
          .run(parent.id,null,'timeout','CDP 模拟执行超时样本 #'+(i+1),failTs)
      }
    })
  }
  finally {ledger.db.close()}
  const child=spawn(process.execPath,[serverEntry],{
    detached:!windows,stdio:['ignore','ignore','pipe','ipc'],
    env:{...process.env,HUB_HOME:home,HUB_UI_SMOKE:'1',HUB_UI_SMOKE_ASSETS:dashboardDir || ''}
  })
  const ended=track(child,children)
  const ready=new Promise(resolve=>child.on('message',message=>{
    if(Number.isInteger(message?.uiSmokePort) && message.uiSmokePort>0) resolve(message.uiSmokePort)
  }))
  const port=await until(Promise.race([ready,ended]),signal)
  return {targetUrl:'http://127.0.0.1:'+port+'/',token}
}

function launchChrome(binary,profile) {
  return spawn(binary,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--remote-debugging-port=0','--window-size=1440,1000',
    '--user-data-dir='+profile,'about:blank'],{detached:!windows,stdio:['ignore','ignore','pipe']})
}

async function startChrome(binary,profile,launcher,children,signal) {
  const child=launcher(binary,profile)
  const ended=track(child,children)
  const ready=new Promise(resolve=>{
    let buffer=''
    child.stderr.on('data',chunk=>{
      buffer=(buffer+chunk).slice(-8192)
      const match=buffer.match(/DevTools listening on (ws:\/\/[^\s]+)\s/)
      if(match) resolve(match[1])
    })
  })
  const endpoint=await until(Promise.race([ready,ended]),signal)
  const response=await fetch(new URL('/json/list',endpoint.replace(/^ws:/,'http:')),{signal})
  if(!response.ok) throw new Error('CDP /json/list HTTP '+response.status)
  const page=(await response.json()).find(target=>target.type==='page' && target.webSocketDebuggerUrl)
  if(!page) throw new Error('CDP 未提供页面 Target')
  return page.webSocketDebuggerUrl
}

function connect(socket,signal,onEvent) {
  const pending=new Map()
  let id=0
  const ready=new Promise((resolve,reject)=>{
    socket.addEventListener('open',resolve,{once:true})
    for(const event of ['error','close']) socket.addEventListener(event,()=>{
      const error=new Error('CDP WebSocket 已断开')
      reject(error)
      for(const request of pending.values()) request.reject(error)
      pending.clear()
    })
  })
  socket.addEventListener('message',({data})=>{
    const {id,method,params,result,error}=JSON.parse(data)
    if(method) onEvent(method,params)
    const request=pending.get(id)
    if(error) request?.reject(new Error(request.method+': '+error.message))
    else request?.resolve(result)
  })
  return {
    ready:until(ready,signal),
    async send(method,params={}) {
      signal.throwIfAborted()
      if(socket.readyState!==1) throw new Error('CDP WebSocket 未连接')
      const requestId=++id
      const reply=new Promise((resolve,reject)=>{
        pending.set(requestId,{resolve,reject,method})
        socket.send(JSON.stringify({id:requestId,method,params}))
      })
      try {return await until(reply,signal)}
      finally {pending.delete(requestId)}
    },
    close:()=>socket.close()
  }
}

export async function runDashboardUiSmoke({
  targetUrl,token,dashboardDir,env=process.env,timeoutMs=17500,tempRoot=os.tmpdir(),
  browserLauncher=launchChrome,cdpEndpoint,openSocket=url=>new WebSocket(url)
}={}) {
  const isolated=!targetUrl
  const started=Date.now()
  const checks=[], errors=[], children=[]
  const result={ran:false,skipped:false,passed:false,checks,errors}
  const controller=new AbortController()
  const timer=setTimeout(()=>controller.abort(new Error('页面实测总超时')),Math.min(timeoutMs,17500))
  const {signal}=controller
  let dir,cdp,phase='启动浏览器'
  try {
    if(!cdpEndpoint) {
      const binary=findChrome(env)
      if(!binary) {
        result.skipped=true
        result.reason=env.CHROME_BIN===undefined ? '未发现 Chrome / Chromium / Edge' : 'CHROME_BIN 不可用'
        return result
      }
      dir=fs.mkdtempSync(path.join(tempRoot,'dashboard-ui-smoke-'))
      cdpEndpoint=await startChrome(binary,path.join(dir,'chrome'),browserLauncher,children,signal)
    }
    if(!targetUrl) {
      phase='启动隔离 Hub'
      dir ||= fs.mkdtempSync(path.join(tempRoot,'dashboard-ui-smoke-'))
      const fixture=await startHub(path.join(dir,'hub'),dashboardDir,children,signal)
      targetUrl=fixture.targetUrl
      token=fixture.token
    }
    phase='连接 CDP'
    cdp=connect(openSocket(cdpEndpoint),signal,(method,params)=>{
      let error
      if(method==='Runtime.exceptionThrown') {
        const details=params.exceptionDetails
        error=details.exception?.description || details.text || '未捕获异常'
        if(details.url) error+=' ('+details.url+':'+(details.lineNumber+1)+')'
      }
      if(method==='Log.entryAdded' && params.entry?.level==='error') error=params.entry.text
      if(method==='Runtime.consoleAPICalled' && params.type==='error') {
        error=params.args.map(arg=>arg.value ?? arg.description).join(' ') || 'console.error'
      }
      if(method==='Inspector.targetCrashed') error='页面渲染进程崩溃'
      if(error) {
        errors.push((method+': '+error).slice(0,1000))
        controller.abort(new Error('浏览器报告页面错误'))
      }
    })
    await cdp.ready
    result.ran=true
    await Promise.all(['Runtime','Log','Page','Inspector'].map(domain=>cdp.send(domain+'.enable')))
    phase='页面导航'
    const destination=new URL(targetUrl)
    const navigation=await cdp.send('Page.navigate',{url:destination.href})
    if(navigation.errorText) throw new Error(navigation.errorText)

    async function evaluate(expression) {
      const reply=await cdp.send('Runtime.evaluate',{expression,returnByValue:true})
      if(reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
      return reply.result?.value
    }
    async function waitFor(label,expression) {
      phase=label
      const deadline=Date.now()+4500
      do {
        signal.throwIfAborted()
        try {
          const value=await evaluate(expression)
          if(value) return value
        } catch(error) {
          if(!/Cannot find (?:context|default execution context)|Execution context was destroyed/i.test(error.message)) throw error
        }
        await delay(75,undefined,{signal})
      } while(Date.now()<deadline)
      throw new Error('等待 DOM 状态超时')
    }
    async function click(selector) {
      const point=await waitFor('点击 '+selector,'(() => {'+
        'const el=document.querySelector('+JSON.stringify(selector)+');'+
        'if(!el || el.matches(":disabled") || !el.getClientRects().length) return false;'+
        'const top0=el.getBoundingClientRect().top;'+
        'el.scrollIntoView({block:"center",inline:"nearest"});'+
        'const r=el.getBoundingClientRect();'+
        'if(Math.abs(r.top-top0)>1) return false;'+
        'const x=(Math.max(r.left,0)+Math.min(r.right,innerWidth))/2;'+
        'const y=(Math.max(r.top,0)+Math.min(r.bottom,innerHeight))/2;'+
        'return el.contains(document.elementFromPoint(x,y)) && {x,y};})()')
      for(const type of ['mousePressed','mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1})
      }
    }
    const mounted="(() => {const el=document.querySelector('#dashboard');"+
      'return !!el && !el.hidden && el.getBoundingClientRect().height>0})()'
    if(token) {
      const state=await waitFor('等待配对表单','('+mounted+") ? 'mounted' : "+
        "document.querySelector('form#unlock #token')?.getClientRects().length && 'unlock'")
      if(state==='unlock') await evaluate("(() => {document.querySelector('#token').value="+JSON.stringify(token)+
        ";document.querySelector('form#unlock').requestSubmit()})()")
    }
    await waitFor('首页挂载',mounted)
    checks.push('首页挂载')

    await click('#quick-create')
    await waitFor('新建任务弹窗打开',"Boolean(document.querySelector('#composer-dialog')?.open)")
    await waitFor('新建任务附件入口挂载',"Boolean(document.querySelector('#c-editor-shell') && document.querySelector('#c-plus-btn') && document.querySelector('#c-attach-input'))")
    await click('#composer-close')
    await waitFor('新建任务弹窗关闭',"document.querySelector('#composer-dialog')?.open === false")
    checks.push('新建任务弹窗开关')

    await click('#tab-quotas')
    await waitFor('额度视图显示',"document.querySelector('#view-quotas')?.hidden === false")
    await click('#tab-tasks')
    await waitFor('任务视图显示',"document.querySelector('#view-tasks')?.hidden === false")
    checks.push('主导航切换')

    for(const filter of ['running','all']) {
      const selector='#t-filters .chip[data-filter-id="'+filter+'"]'
      await click(selector)
      await waitFor('筛选状态切换','document.querySelector('+JSON.stringify(selector)+")?.getAttribute('aria-pressed') === 'true'")
    }
    const taskCard=await waitFor('选择任务卡片',"document.querySelector('#task-tree .task-node:not(.active)') ? "+
      "'#task-tree .task-node:not(.active)' : document.querySelector('#task-tree .task-node') && '#task-tree .task-node'")
    const title=await waitFor('读取任务卡片标题','document.querySelector('+JSON.stringify(taskCard+' .title')+")?.textContent?.trim()")
    await click(taskCard)
    await waitFor('任务详情渲染',"document.querySelector('#task-tree .task-node.active') !== null && "+
      "Boolean(document.querySelector('#task-detail')?.textContent?.trim()) && "+
      "document.querySelector('#task-detail .detail-title')?.textContent?.trim() === "+JSON.stringify(title))
    checks.push('任务筛选与详情')
    if(isolated) {
      await waitFor('范围计数',`(() => {const n=[...document.querySelectorAll('#t-scope span')].map(e=>Number(e.textContent)); return n[0]+n[1]===n[2] && n[0]>0 && n[1]>0})()`)
      for(const [scope] of [['system'],['all'],['mine']]) {
        await click(`#t-scope [data-scope="${scope}"]`)
        await waitFor('范围切换',`document.querySelector('#t-scope [data-scope=\"${scope}\"]')?.getAttribute('aria-pressed')==='true' && document.querySelector('#task-detail')?.getAttribute('aria-busy')!=='true'`)
      }
      checks.push('我的 / 系统 / 全部计数')
      await click('#task-tree .child-toggle-btn')
      await waitFor('递归血缘树',`document.querySelectorAll('.lineage-tree').length>0 &&
        document.querySelectorAll('.lineage-branch.plan').length===2 && document.querySelector('.lineage-branch.execution') &&
        document.querySelector('.lineage-branch.review .task-node')?.textContent.includes('✓ 已查')`)
      await click('.lineage-branch.review .task-node .title')
      await waitFor('打开审查回执',`document.querySelector('#task-detail')?.getAttribute('aria-busy')!=='true' && document.querySelector('#task-detail .md-scroll-box[data-keep*="REPLY.md"]')?.textContent.includes('CDP 审查样例')`)
      await click('#btn-collapse-all')
      await waitFor('收起全部血缘',`!document.querySelector('.lineage-tree') && document.querySelector('#task-detail .detail-title')?.textContent.includes('审查')`)
      checks.push('分色血缘、审查回执与全部折叠')
      await click('#task-tree .task-node .title')
      await waitFor('选中主任务',`document.querySelector('#task-detail')?.getAttribute('aria-busy')!=='true' && document.querySelector('#task-detail .detail-title')?.textContent==='请帮我优化任务列表'`)
      await click('.detail-title-row button')
      await waitFor('单任务原标题',`document.querySelector('#task-detail .original-title')?.textContent.includes('请帮我优化任务列表')`)
      await click('#btn-normalize-titles')
      await waitFor('批量整理结果',`document.querySelector('#task-tree')?.textContent.includes('修复·修复导出报错') && document.body.textContent.includes('已整理 1 个标题')`)
      checks.push('单条和批量整理标题')
      await click('#tab-sweep')
      await waitFor('巡检与RSI面板显示',`document.querySelector('#view-sweep')?.hidden === false &&
        document.querySelector('#rsi-secretary-panel #rsi-failure-bars') !== null &&
        Boolean(document.querySelector('#rsi-brief-text')?.textContent?.includes('秘书简报'))`)
      await click('#rsi-refresh-btn')
      await click('#rsi-push-brief-btn')
      await waitFor('未配置飞书降级提示',`document.body.textContent.includes('未配置飞书通道')`)
      await click('#rsi-proposals-list .rsi-propose-btn')
      await waitFor('RSI立项确认弹窗',`Boolean(document.querySelector('#confirm-dialog')?.open) && document.querySelector('#confirm-title')?.textContent?.includes('立项')`)
      await click('#confirm-ok')
      await waitFor('RSI一键立项完成',`!document.querySelector('#confirm-dialog')?.open && document.querySelector('#rsi-proposals-list')?.textContent?.includes('查看已立项')`)
      checks.push('RSI自检、秘书简报降级与一键立项')
    }
    await delay(200,undefined,{signal})
    result.passed=true
  } catch(error) {
    const message=[error.message,error.cause?.code,error.cause?.message].filter(Boolean).join(' ')
    if(!result.ran && (phase==='启动浏览器' || phase==='启动隔离 Hub') && restricted.test(message)) {
      result.skipped=true
      result.reason=(phase+': '+message).slice(0,1000)
    } else if(!errors.length) {
      errors.push((phase+': '+(signal.aborted ? signal.reason.message : error.message)).slice(0,1000))
    }
  } finally {
    clearTimeout(timer)
    try {cdp?.close()} catch(error) {errors.push(error.message)}
    for(const outcome of await Promise.allSettled(children.map(stop))) {
      if(outcome.status==='rejected') errors.push('清理子进程失败: '+outcome.reason.message)
    }
    try {if(dir) fs.rmSync(dir,{recursive:true,force:true,maxRetries:2,retryDelay:50})}
    catch(error) {errors.push('清理临时目录失败: '+error.message)}
    if(errors.length) {
      result.passed=false
      result.skipped=false
    }
    result.duration_ms=Date.now()-started
    result.checked_at=new Date().toISOString()
  }
  return result
}
