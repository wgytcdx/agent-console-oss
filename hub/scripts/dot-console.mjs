#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {dotTokenFilePath,ensureDotToken,privateJson,root as defaultHubRoot} from '../src/config.mjs'

export function resolveConsoleCredentials({hubRoot=defaultHubRoot,baseUrl,token,tokenFile}={}) {
  const rootDir=path.resolve(hubRoot)
  let resolvedPort=42861
  let cfgToken=''
  let roToken=''
  const cfgPath=path.join(rootDir,'config.json')
  if(fs.existsSync(cfgPath)) {
    try {
      const cfg=privateJson(cfgPath)
      if(Number.isInteger(cfg.port) && cfg.port>0) resolvedPort=cfg.port
      if(typeof cfg.token==='string') cfgToken=cfg.token
    } catch {}
  }
  const roPath=path.join(rootDir,'data','dashboard-auth.json')
  if(fs.existsSync(roPath)) {
    try {roToken=privateJson(roPath)?.token || ''} catch {}
  }

  const explicitToken=token || process.env.AGENT_CONSOLE_TOKEN || ''
  let resolvedToken=explicitToken.trim()
  const candidateTokenFile=tokenFile || process.env.AGENT_CONSOLE_TOKEN_FILE || dotTokenFilePath(rootDir)
  if(!resolvedToken && candidateTokenFile && fs.existsSync(candidateTokenFile)) {
    try {
      resolvedToken=String(privateJson(candidateTokenFile)?.token || '').trim()
    } catch {}
  }
  if(!resolvedToken && fs.existsSync(cfgPath)) {
    try {
      resolvedToken=ensureDotToken(rootDir,[cfgToken,roToken])
    } catch {}
  }
  if(!resolvedToken && cfgToken) {
    resolvedToken=cfgToken
  }
  if(!resolvedToken) {
    throw new Error(`未找到可用的 Agent Console 鉴权令牌（已检查 ${candidateTokenFile} 与 ${cfgPath}）`)
  }

  const resolvedUrl=(baseUrl || process.env.AGENT_CONSOLE_URL || `http://127.0.0.1:${resolvedPort}`).replace(/\/+$/,'')
  return {
    baseUrl:resolvedUrl,
    token:resolvedToken,
    tokenFile:candidateTokenFile
  }
}

export async function callConsoleApi({
  method='GET',
  path:reqPath='/health',
  query=null,
  body=undefined,
  hubRoot=defaultHubRoot,
  baseUrl,
  token,
  tokenFile,
  actor,
  timeoutMs=30000
}={}) {
  const creds=resolveConsoleCredentials({hubRoot,baseUrl,token,tokenFile})
  const rawReqPath=String(reqPath || '/health').trim()
  if(!rawReqPath || rawReqPath.startsWith('//') || rawReqPath.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawReqPath)) {
    throw new Error(`禁止跨域或协议相对请求路径: ${rawReqPath}`)
  }
  const cleanPath=rawReqPath.startsWith('/') ? rawReqPath : `/${rawReqPath}`
  const baseOrigin=new URL(creds.baseUrl).origin
  const url=new URL(cleanPath,creds.baseUrl)
  if(url.origin!==baseOrigin) {
    throw new Error(`请求路径越出受控 Hub 源地址: ${rawReqPath}`)
  }
  if(query && typeof query==='object') {
    for(const [k,v] of Object.entries(query)) {
      if(v!==undefined && v!==null && v!=='') url.searchParams.set(k,String(v))
    }
  }
  const upperMethod=String(method || 'GET').toUpperCase()
  const resolvedActor=String(actor || process.env.AGENT_CONSOLE_ACTOR || 'dot').trim() || 'dot'
  const headers={
    Authorization:`Bearer ${creds.token}`,
    'X-Console-Actor':resolvedActor,
    Accept:'application/json'
  }
  let payload
  if(body!==undefined && upperMethod!=='GET' && upperMethod!=='HEAD') {
    headers['Content-Type']='application/json'
    payload=typeof body==='string' ? body : JSON.stringify(body)
  }
  const res=await fetch(url,{
    method:upperMethod,
    headers,
    ...(payload!==undefined ? {body:payload} : {}),
    signal:AbortSignal.timeout(timeoutMs)
  })
  const contentType=res.headers.get('content-type') || ''
  const rawText=upperMethod==='HEAD' ? '' : await res.text()
  let data=rawText
  if(contentType.includes('application/json') && rawText) {
    try {data=JSON.parse(rawText)} catch {}
  }
  if(!res.ok) {
    const errMsg=(data && typeof data==='object' && data.error) ? data.error : `HTTP ${res.status}`
    const err=new Error(errMsg)
    err.status=res.status
    err.code=data?.code || null
    err.response=data
    throw err
  }
  return {status:res.status,data}
}

function parseJsonArg(raw,fallback={}) {
  if(raw===undefined || raw===null || raw==='') return fallback
  try {
    return JSON.parse(raw)
  } catch(e) {
    throw new Error(`JSON 参数解析失败: ${e.message}`)
  }
}

function printUsage() {
  console.log(`本机 Codex · Agent Console 全权限命令行工具

用法:
  ./hub/scripts/node22 ./hub/scripts/dot-console.mjs <command> [args...]

常用命令:
  me                                     查看当前鉴权身份与构建状态 (/api/console/me)
  health                                 查看 Hub、组件与各执行者健康状态 (/health)
  wake                                   唤醒并探活全部节点与飞书信箱 (POST /wake)
  quotas                                 查看实时网关额度与策略看板 (/api/quotas/live)
  quotas-ledger                          查看本地账本配额账户 (/quotas)
  quotas-refresh [provider]              强制刷新实时额度 (POST /api/console/quotas/refresh)
  assets                                 查看外部真实资产与补偿单 (/api/assets)
  projects [refresh]                     查看本机可绑定工程列表 (/api/projects)
  models                                 查看全部执行者可选模型目录 (/api/models/catalog)
  nodes [refresh]                        查看 Mac/Win 执行节点状态 (/api/nodes)
  recommend                              查看路由推荐建议 (/api/routing/recommend)
  policy [patchJson]                     读取或热更新调度与额度策略 (/api/policy)
  breakers                               查看执行池断路器状态 (/api/console/breakers)
  quarantine                             查看今日避让隔离线路 (/api/console/quarantine)
  quarantine-clear [provider] [model]    清除今日避让隔离线路 (/api/console/quarantine/clear)
  audit [limit]                          查看全局审计事件 (/api/console/audit)
  dead-letters                           查看死信队列 (/dead-letters)
  tasks                                  查看全部任务列表 (/tasks)
  task <id>                              查看任务详情 (/tasks/<id>)
  events <id>                            查看任务时间线事件 (/tasks/<id>/events)
  output <id>                            查看任务进度与实时日志 (/tasks/<id>/output)
  diff <id>                              查看任务 Git Worktree 变更补丁 (/tasks/<id>/diff)
  manifest <id>                          查看任务产物清单 (/tasks/<id>/manifest)
  artifact <id> <name>                   读取指定产物内容 (/tasks/<id>/artifact?name=...)
  create '<json>'                        新建任务（支持 start_now:true 直接派发）
  assign <id> <agent> [model] [node]     指派/改派任务执行者、模型与节点
  model <id> <provider/model>            设置或清空任务手动指定模型
  node <id> <mac|win>                    切换任务执行节点
  dispatch <id> [resume]                 立即启动或恢复暂停的任务
  pause <id> [note]                      暂停执行中或排队中的任务
  cancel <id> [note]                     终止任务并结案
  requeue <id>                           重投死信任务
  normalize-title <id> [force]           整理单任务标题
  normalize-titles '<json>'              按 ids 批量整理主任务标题，可传 force
  split <id> '<childrenJson>'            拆分子任务
  fanout <id> '<json>'                   发起多通道生图对比扇出
  collab <id> '<json>'                   配置或触发双盲方案/只读审查/第三方裁决
  answer-question <id> '<json>'          审批执行者门禁提问 (approve/deny)
  review <id> <approve|reject> [note]    验收通过或打回任务（通过默认触发自动合入编译）
  land <id> ['<json>']                   手动触发 Worktree 合入与编译发布
  release <id> ['<json>']                重新触发工程编译打包与推送
  sweep                                  读取最新智能巡检结果 (/api/dashboard/sweep)
  sweep-poll                             立即执行一轮智能巡检 (POST /api/console/sweep/poll)
  sweep-exec '<json>'                    执行智能巡检建议项 (POST /api/console/sweep/execute)
  rsi [days]                             读取工程级 RSI 系统自检诊断报告 (/api/console/rsi)
  rsi-task '<json>'                      将 RSI 建议项幂等立项为自迭代任务 (POST /api/console/rsi/create-task)
  brief [notify|'<json>']                读取或推送秘书简报 (/api/console/secretary/brief)
  reload [reason]                        平滑排空并热重载 Hub (POST /api/console/reload)
  request <GET|POST|HEAD> <path> [json]  直接调用控制台任意 HTTP 接口
`)
}

async function runCli(argv) {
  const [cmd,...rest]=argv
  if(!cmd || cmd==='-h' || cmd==='--help' || cmd==='help') {
    printUsage()
    return
  }

  let res
  switch(cmd) {
    case 'me':
      res=await callConsoleApi({method:'GET',path:'/api/console/me'})
      break
    case 'health':
      res=await callConsoleApi({method:'GET',path:'/health'})
      break
    case 'wake':
      res=await callConsoleApi({method:'POST',path:'/wake',body:{}})
      break
    case 'quotas':
      res=await callConsoleApi({method:'GET',path:'/api/quotas/live'})
      break
    case 'quotas-ledger':
      res=await callConsoleApi({method:'GET',path:'/quotas'})
      break
    case 'quotas-refresh':
      res=await callConsoleApi({method:'POST',path:'/api/console/quotas/refresh',body:rest[0]?{provider:rest[0]}:{}})
      break
    case 'assets':
      res=await callConsoleApi({method:'GET',path:'/api/assets'})
      break
    case 'projects':
      res=await callConsoleApi({method:'GET',path:'/api/projects',query:rest[0]==='refresh' || rest[0]==='1'?{refresh:1}:null})
      break
    case 'models':
      res=await callConsoleApi({method:'GET',path:'/api/models/catalog'})
      break
    case 'nodes':
      res=await callConsoleApi({method:'GET',path:'/api/nodes',query:rest[0]==='refresh' || rest[0]==='1'?{refresh:1}:null})
      break
    case 'recommend':
      res=await callConsoleApi({method:'GET',path:'/api/routing/recommend'})
      break
    case 'policy':
      res=rest[0]
        ? await callConsoleApi({method:'POST',path:'/api/policy',body:parseJsonArg(rest[0])})
        : await callConsoleApi({method:'GET',path:'/api/policy'})
      break
    case 'breakers':
      res=await callConsoleApi({method:'GET',path:'/api/console/breakers'})
      break
    case 'quarantine':
      res=await callConsoleApi({method:'GET',path:'/api/console/quarantine'})
      break
    case 'quarantine-clear':
      res=await callConsoleApi({
        method:'POST',
        path:'/api/console/quarantine/clear',
        body:{...(rest[0]?{provider:rest[0]}:{}),...(rest[1]?{model:rest[1]}:{})}
      })
      break
    case 'audit':
      res=await callConsoleApi({method:'GET',path:'/api/console/audit',query:rest[0]?{limit:rest[0]}:null})
      break
    case 'dead-letters':
      res=await callConsoleApi({method:'GET',path:'/dead-letters'})
      break
    case 'tasks':
      res=await callConsoleApi({method:'GET',path:'/tasks'})
      break
    case 'task':
      if(!rest[0]) throw new Error('用法: task <id>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}`})
      break
    case 'events':
      if(!rest[0]) throw new Error('用法: events <id>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}/events`})
      break
    case 'output':
      if(!rest[0]) throw new Error('用法: output <id>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}/output`})
      break
    case 'diff':
      if(!rest[0]) throw new Error('用法: diff <id>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}/diff`})
      break
    case 'manifest':
      if(!rest[0]) throw new Error('用法: manifest <id>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}/manifest`})
      break
    case 'artifact':
      if(!rest[0] || !rest[1]) throw new Error('用法: artifact <id> <name>')
      res=await callConsoleApi({method:'GET',path:`/tasks/${encodeURIComponent(rest[0])}/artifact`,query:{name:rest[1]}})
      break
    case 'create':
      if(!rest[0]) throw new Error("用法: create '<json>'")
      res=await callConsoleApi({method:'POST',path:'/tasks',body:parseJsonArg(rest[0])})
      break
    case 'normalize-title':
      if(!rest[0] || (rest[1] && rest[1]!=='force')) throw new Error('用法: normalize-title <id> [force]')
      res=await callConsoleApi({method:'POST',path:`/tasks/${encodeURIComponent(rest[0])}/normalize-title`,body:{force:rest[1]==='force'}})
      break
    case 'normalize-titles':
      res=await callConsoleApi({method:'POST',path:'/api/console/tasks/normalize-titles',body:parseJsonArg(rest[0])})
      break
    case 'assign':
      if(!rest[0] || !rest[1]) throw new Error('用法: assign <id> <assignee> [manualModel] [node]')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/assign`,
        body:{
          assignee:rest[1],
          ...(rest[2]!==undefined ? {manual_model:rest[2]} : {}),
          ...(rest[3]!==undefined ? {execution_node:rest[3]} : {})
        }
      })
      break
    case 'model':
      if(!rest[0]) throw new Error('用法: model <id> <manualModel>')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/model`,
        body:{manual_model:rest[1] ?? ''}
      })
      break
    case 'node':
      if(!rest[0] || !rest[1]) throw new Error('用法: node <id> <mac|win>')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/node`,
        body:{execution_node:rest[1]}
      })
      break
    case 'dispatch':
      if(!rest[0]) throw new Error('用法: dispatch <id> [resume]')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/dispatch`,
        body:rest[1]===undefined ? {} : {resume:rest[1]==='resume' || rest[1]==='true' || rest[1]==='1'}
      })
      break
    case 'resume':
      if(!rest[0]) throw new Error('用法: resume <id>')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/resume`,
        body:{}
      })
      break
    case 'pause':
      if(!rest[0]) throw new Error('用法: pause <id> [note]')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/pause`,
        body:rest[1]?{note:rest[1]}:{}
      })
      break
    case 'cancel':
      if(!rest[0]) throw new Error('用法: cancel <id> [note]')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/cancel`,
        body:rest[1]?{note:rest[1]}:{}
      })
      break
    case 'requeue':
      if(!rest[0]) throw new Error('用法: requeue <id>')
      res=await callConsoleApi({method:'POST',path:`/tasks/${encodeURIComponent(rest[0])}/requeue`,body:{}})
      break
    case 'split':
      if(!rest[0] || !rest[1]) throw new Error("用法: split <id> '<childrenJson>'")
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/split`,
        body:{children:parseJsonArg(rest[1],[])}
      })
      break
    case 'fanout':
      if(!rest[0] || !rest[1]) throw new Error("用法: fanout <id> '<json>'")
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/fanout`,
        body:parseJsonArg(rest[1])
      })
      break
    case 'collab':
      if(!rest[0] || !rest[1]) throw new Error("用法: collab <id> '<json>'")
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/collaboration`,
        body:parseJsonArg(rest[1])
      })
      break
    case 'answer-question':
      if(!rest[0] || !rest[1]) throw new Error("用法: answer-question <id> '<json>'")
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/answer-question`,
        body:parseJsonArg(rest[1])
      })
      break
    case 'review':
      if(!rest[0] || !rest[1]) throw new Error('用法: review <id> <approve|reject> [note] [autoReleaseBool]')
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/review`,
        body:{
          decision:rest[1],
          note:rest[2] || '',
          ...(rest[3]!==undefined ? {auto_release:rest[3]!=='false' && rest[3]!=='0'} : {})
        }
      })
      break
    case 'land':
    case 'release':
      if(!rest[0]) throw new Error(`用法: ${cmd} <id> ['<json>']`)
      res=await callConsoleApi({
        method:'POST',
        path:`/tasks/${encodeURIComponent(rest[0])}/${cmd}`,
        body:parseJsonArg(rest[1],{}),
        timeoutMs:180000
      })
      break
    case 'sweep':
      res=await callConsoleApi({method:'GET',path:'/api/dashboard/sweep'})
      break
    case 'sweep-poll':
      res=await callConsoleApi({method:'POST',path:'/api/console/sweep/poll',body:{}})
      break
    case 'sweep-exec':
      if(!rest[0]) throw new Error("用法: sweep-exec '<json>'")
      res=await callConsoleApi({method:'POST',path:'/api/console/sweep/execute',body:parseJsonArg(rest[0])})
      break
    case 'rsi':
      res=await callConsoleApi({method:'GET',path:'/api/console/rsi',query:rest[0]!==undefined?{days:rest[0]}:null})
      break
    case 'rsi-task':
      if(!rest[0]) throw new Error("用法: rsi-task '<json>'")
      res=await callConsoleApi({method:'POST',path:'/api/console/rsi/create-task',body:parseJsonArg(rest[0])})
      break
    case 'brief': {
      const arg=rest[0]
      if(!arg) {
        res=await callConsoleApi({method:'GET',path:'/api/console/secretary/brief'})
      } else if(arg==='notify' || arg==='true' || arg==='1') {
        res=await callConsoleApi({method:'POST',path:'/api/console/secretary/brief',body:{notify:true}})
      } else if(arg.trim().startsWith('{')) {
        res=await callConsoleApi({method:'POST',path:'/api/console/secretary/brief',body:parseJsonArg(arg)})
      } else {
        res=await callConsoleApi({method:'GET',path:'/api/console/secretary/brief',query:{days:arg}})
      }
      break
    }
    case 'reload':
      res=await callConsoleApi({
        method:'POST',
        path:'/api/console/reload',
        body:{reason:rest[0] || '本机 Codex 触发平滑热重载',mode:rest[1] || 'drain_restart'}
      })
      break
    case 'request': {
      const [method,reqPath,rawBody]=rest
      if(!method || !reqPath) throw new Error("用法: request <GET|POST|HEAD> <path> ['<json>']")
      const body=rawBody!==undefined ? parseJsonArg(rawBody) : (method.toUpperCase()==='POST' ? {} : undefined)
      res=await callConsoleApi({method,path:reqPath,body,timeoutMs:120000})
      break
    }
    default:
      throw new Error(`未知命令: ${cmd}（运行 --help 查看全部命令）`)
  }

  console.log(typeof res.data==='string' ? res.data : JSON.stringify(res.data,null,2))
}

const isMain=process.argv[1] && path.resolve(process.argv[1])===path.resolve(fileURLToPath(import.meta.url))
if(isMain) {
  runCli(process.argv.slice(2)).catch(err=>{
    const out={
      ok:false,
      error:err.message,
      ...(err.status ? {status:err.status} : {}),
      ...(err.code ? {code:err.code} : {}),
      ...(err.response && typeof err.response==='object' ? {detail:err.response} : {})
    }
    console.error(JSON.stringify(out,null,2))
    process.exit(1)
  })
}
