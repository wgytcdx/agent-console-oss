import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {cli as defaultCodexCli,dotTokenFilePath,now,root as defaultHubRoot,systemProxyEnv} from '../config.mjs'
import {QUESTION_FILENAMES} from '../gate-question.mjs'

export const dotDefaultModel='auto/gpt-6.2-sol'
const DOT_MAX_ROUNDS=36

export function dotHomeDir() {
  return process.env.DOT_CODEX_HOME || path.join(os.homedir(),'.codex')
}

export function findDotCli() {
  const candidates=[
    process.env.DOT_CODEX_BIN,
    defaultCodexCli,
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    path.join(os.homedir(),'.local','bin','codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex'
  ].filter(Boolean)
  for(const candidate of candidates) {
    try {
      fs.accessSync(candidate,fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

export function dotAvailable() {
  const bin=findDotCli()
  if(!bin) return false
  const home=dotHomeDir()
  try {
    return fs.existsSync(home) && fs.existsSync(path.join(home,'config.toml'))
  } catch {
    return false
  }
}

export function readDotDesktopCatalog() {
  const home=dotHomeDir()
  let configuredModel=dotDefaultModel
  try {
    const rawCfg=fs.readFileSync(path.join(home,'config.toml'),'utf8')
    for(const line of rawCfg.split(/\r?\n/)) {
      const trimmed=line.trim()
      if(trimmed.startsWith('[')) break
      const m=trimmed.match(/^model\s*=\s*"([^"]+)"/)
      if(m?.[1]) {
        configuredModel=m[1].trim()
        break
      }
    }
  } catch {}

  const seen=new Set()
  const options=[]
  const pushOption=(slug,displayName='')=>{
    const val=String(slug || '').trim()
    if(!val || seen.has(val)) return
    seen.add(val)
    const slash=val.indexOf('/')
    const provider=slash>0 ? val.slice(0,slash) : 'auto'
    const model=slash>0 ? val.slice(slash+1) : val
    const isDefault=val===configuredModel
    const label=displayName
      ? `${val} · ${displayName}${isDefault?' (本机默认)':''}`
      : `${val}${isDefault?' (本机默认)':''}`
    options.push({value:val,provider,model,label})
  }

  pushOption(configuredModel,configuredModel==='auto/gpt-6.2-sol' ? 'GPT-6.2 Sol · routing group' : '')
  try {
    const catalogFile=path.join(home,'magpie-desktop-models.json')
    if(fs.existsSync(catalogFile)) {
      const parsed=JSON.parse(fs.readFileSync(catalogFile,'utf8'))
      for(const item of (parsed?.models || [])) {
        if(!item?.slug || /image|hailuo|lyria/i.test(item.slug)) continue
        pushOption(item.slug,item.display_name || '')
        if(options.length>=24) break
      }
    }
  } catch {}

  for(const [slug,desc] of [
    ['auto/gpt-6.2-sol','GPT-6.2 Sol · routing group'],
    ['auto/fast','Fast · routing group'],
    ['auto/gpt-6.2-astra','GPT-6.2 Astra'],
    ['auto/gpt-6.1-terra','GPT-6.1 Terra'],
    ['gpt-reserve','GPT-Reserve'],
    ['codex-auto-review','Codex Auto Review']
  ]) {
    pushOption(slug,desc)
  }

  return {
    default_model:configuredModel || dotDefaultModel,
    options
  }
}

export function dotConsoleBrief({hubRoot=defaultHubRoot,hubPort=42861,taskId='',isolated=false}={}) {
  if(isolated) {
    return [
      '## 本机 Codex 实例受控隔离模式',
      '',
      '- **工作区范围**：仅在本任务工作区或绑定的 Git Worktree 内读写。',
      '- **宿主隔离**：已启用 `dot.isolated` 模式，执行进程使用临时 HOME、空 SSH 代理与禁用全局 Git 配置，不注入 Hub 管理令牌。',
      '- **交付方式**：将结果写入任务工作区中的 `REPLY.md`。'
    ].join('\n')
  }
  const node22Path=path.resolve(fileURLToPath(new URL('../../scripts/node22',import.meta.url)))
  const cliPath=path.resolve(fileURLToPath(new URL('../../scripts/dot-console.mjs',import.meta.url)))
  const tokenFile=dotTokenFilePath(hubRoot)
  const baseUrl=`http://127.0.0.1:${hubPort}`
  return [
    '## 本机 Codex 实例接口控制台全量调用权限',
    '',
    `- **控制台地址**：\`${baseUrl}\`（环境变量 \`AGENT_CONSOLE_URL\`）`,
    `- **专属全权限凭证文件**：\`${tokenFile}\`（\`0600\`，环境变量 \`AGENT_CONSOLE_TOKEN_FILE\`，拥有控制台全部读写、调度、审批、策略、落仓编译与热重载权限）`,
    ...(taskId ? [`- **当前任务 ID**：\`${taskId}\`（环境变量 \`AGENT_CONSOLE_TASK_ID\`）`] : []),
    `- **内置 MCP 工具**：\`agent-console\`（提供 \`console_request\`、\`console_list_tasks\`、\`console_get_task\`、\`console_create_task\`、\`console_task_action\`、\`console_quotas_and_health\`、\`console_policy_and_admin\`）`,
    `- **免确认命令行工具**：\`"${node22Path}" "${cliPath}" <command>\`（自动携带 \`Bearer\` 凭证与 \`X-Console-Actor: dot\`，支持 \`health\` / \`wake\` / \`quotas\` / \`tasks\` / \`task <id>\` / \`create <json>\` / \`assign\` / \`dispatch\` / \`pause\` / \`cancel\` / \`review\` / \`land\` / \`release\` / \`policy\` / \`sweep\` / \`reload\`，以及任意接口透传 \`request <GET|POST> <path> [json]\`）`,
    '- **安全红线**：调用接口时直接使用上述 MCP 工具或 CLI 脚本读取凭证文件，严禁将明文 token 输出到 `REPLY.md`、日志或代码仓库。'
  ].join('\n')
}

function summarizeDotCommand(cmd) {
  const oneLine=String(cmd || '').replace(/\s+/g,' ').trim()
  if(!oneLine) return '执行命令'
  return oneLine.length>120 ? oneLine.slice(0,117)+'…' : oneLine
}

export function resolveDotModelArg(route) {
  if(!route || typeof route!=='object') return ''
  const prov=String(route.provider || '').trim()
  const mod=String(route.model || '').trim()
  if(!mod) return ''
  if(mod.includes('/')) return mod
  if(prov && prov!=='dot-local' && prov!=='codex-local') {
    if((prov==='codex' || prov==='openai') && (mod==='gpt-reserve' || mod==='codex-auto-review')) return mod
    return `${prov}/${mod}`
  }
  return mod
}

export async function dotRun({
  task,
  cwd,
  workspace,
  brief,
  route,
  signal,
  log=()=>{},
  clean=x=>String(x ?? ''),
  proxy,
  timeoutMs=15*60*1000,
  idleTimeoutMs=8*60*1000,
  hubRoot=defaultHubRoot,
  hubPort=42861,
  isolated=false,
  beforeRequest
}={}) {
  const binary=findDotCli()
  if(!binary) return {error:true,detail:'未找到本机 Codex CLI 可执行文件'}
  const useIsolated=Boolean(isolated || process.env.AGENT_CONSOLE_DOT_ISOLATED==='1')
  const homeDir=os.homedir()
  const codexHome=dotHomeDir()
  let runtimeHome=null
  if(useIsolated) {
    try {
      runtimeHome=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agent-console-dot-')))
      fs.chmodSync(runtimeHome,0o700)
      const authSrc=path.join(codexHome,'auth.json')
      if(fs.existsSync(authSrc)) {
        const authDst=path.join(runtimeHome,'auth.json')
        fs.copyFileSync(authSrc,authDst,fs.constants.COPYFILE_EXCL)
        fs.chmodSync(authDst,0o600)
      }
    } catch(err) {
      try {if(runtimeHome) fs.rmSync(runtimeHome,{recursive:true,force:true})} catch {}
      return {error:true,detail:`本机 Codex 隔离目录初始化失败：${clean(err.message)}`}
    }
  }
  const replyFile=path.join(workspace,'REPLY.md')
  const progressFile=path.join(workspace,'PROGRESS.md')
  const node22Path=path.resolve(fileURLToPath(new URL('../../scripts/node22',import.meta.url)))
  const dotCliScript=path.resolve(fileURLToPath(new URL('../../scripts/dot-console.mjs',import.meta.url)))
  const tokenFile=dotTokenFilePath(hubRoot)
  const modelArg=resolveDotModelArg(route)

  const prompt=
`你是本机 Codex 实例，正在执行 Agent Console 指派的任务。
${useIsolated ? '当前运行在受控隔离模式，仅在任务工作区或绑定的 Git Worktree 内完成交付。' : `你已连接本机完整的 ~/.codex 配置、记忆、技能与 MCP 服务，并拥有 Agent Console 接口控制台（http://127.0.0.1:${hubPort}）的全部接口调用权限。`}
${cwd===workspace
  ? '当前无绑定 Git 仓库，工作目录为任务工作区。'
  : `当前工作目录为隔离 Git Worktree（${cwd}），代码改动请直接落在该目录，交付报告与额外产物写到 ${workspace}。`}
任务完成后请直接给出清晰、结构化的最终交付报告（系统会自动写入 ${replyFile}）。

任务书：

${brief}
`

  const args=useIsolated
    ? [
        '-a','never',
        'exec',
        '-C',cwd,
        ...(workspace && workspace!==cwd ? ['--add-dir',workspace] : []),
        '-s','workspace-write',
        '--ephemeral',
        '--skip-git-repo-check',
        '--color','never',
        '--json',
        '-o',replyFile,
        ...(modelArg ? ['-m',modelArg] : []),
        '-'
      ]
    : [
        'exec',
        '-C',cwd,
        ...(workspace && workspace!==cwd ? ['--add-dir',workspace] : []),
        '--dangerously-bypass-approvals-and-sandbox',
        '--dangerously-bypass-hook-trust',
        '--skip-git-repo-check',
        '-c','shell_environment_policy.inherit=all',
        '--color','never',
        '--json',
        '-o',replyFile,
        ...(modelArg ? ['-m',modelArg] : []),
        '-'
      ]

  const pathDirs=[
    path.dirname(binary),
    ...(!useIsolated ? [path.join(homeDir,'.local','bin')] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ].filter(Boolean)
  if(!useIsolated && process.env.PATH) pathDirs.push(process.env.PATH)

  const env=useIsolated
    ? {
        HOME:runtimeHome,
        CODEX_HOME:runtimeHome,
        TMPDIR:runtimeHome,
        PATH:[...new Set(pathDirs.join(':').split(':').filter(Boolean))].join(':'),
        LANG:'en_US.UTF-8',
        SSH_AUTH_SOCK:'',
        GIT_CONFIG_NOSYSTEM:'1',
        GIT_CONFIG_GLOBAL:'/dev/null',
        ...systemProxyEnv(proxy)
      }
    : {
        HOME:homeDir,
        CODEX_HOME:codexHome,
        USER:process.env.USER || os.userInfo().username,
        LOGNAME:process.env.LOGNAME || process.env.USER || os.userInfo().username,
        PATH:[...new Set(pathDirs.join(':').split(':').filter(Boolean))].join(':'),
        LANG:process.env.LANG || 'zh_CN.UTF-8',
        TMPDIR:process.env.TMPDIR || os.tmpdir(),
        SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK || '',
        AGENT_CONSOLE_URL:`http://127.0.0.1:${hubPort}`,
        AGENT_CONSOLE_TOKEN_FILE:tokenFile,
        AGENT_CONSOLE_CLI:`${node22Path} ${dotCliScript}`,
        AGENT_CONSOLE_TASK_ID:task?.id || '',
        AGENT_CONSOLE_ACTOR:'dot',
        ...systemProxyEnv(proxy)
      }

  beforeRequest?.()
  const startedAt=Date.now()
  let sessionId=null
  let round=0
  let totalInputTokens=0
  let totalOutputTokens=0
  let sawUsage=false
  let lastAgentMessage=''
  let lastAction='正在初始化本机 Codex 会话…'
  const recentSteps=[]

  const writeProgressSnapshot=(finished=false)=>{
    try {
      const header=`# 本机 Codex 实时进度\n\n- 会话：${sessionId || '初始化中'}\n- 模型：${modelArg || '本机默认'}\n- 状态：${finished ? '已完成' : `第 ${Math.max(1,round)} 轮执行中`}\n- 最新动作：${clean(lastAction)}\n`
      const body=recentSteps.length
        ? '\n## 最近步骤\n\n'+recentSteps.slice(-16).map(s=>`- ${clean(s)}`).join('\n')+'\n'
        : ''
      fs.writeFileSync(progressFile,header+body,{
        mode:0o600,
        flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
      })
    } catch {}
  }

  writeProgressSnapshot(false)

  return new Promise(resolve=>{
    const useGroup=process.platform!=='win32'
    const child=spawn(binary,args,{cwd,env,detached:useGroup,stdio:['pipe','pipe','pipe']})
    let killedReason=''
    let stdoutBuf=''
    let stderrTail=''
    let killEscalation=null

    const signalChildTree=sig=>{
      if(useGroup && child.pid) {
        try {process.kill(-child.pid,sig)} catch {}
      }
      try {child.kill(sig)} catch {}
    }

    const terminateChild=reason=>{
      if(killedReason) return
      killedReason=reason
      signalChildTree('SIGTERM')
      killEscalation=setTimeout(()=>{
        signalChildTree('SIGKILL')
        try {child.stdout?.destroy()} catch {}
        try {child.stderr?.destroy()} catch {}
      },1500)
      killEscalation.unref?.()
    }

    const maxTimer=setTimeout(()=>terminateChild(`超过任务总时长上限 (${Math.round(timeoutMs/60000)}m)`),timeoutMs)
    maxTimer.unref?.()
    let idleTimer=null
    const armIdle=()=>{
      if(idleTimer) clearTimeout(idleTimer)
      idleTimer=setTimeout(()=>terminateChild(`连续 ${Math.round(idleTimeoutMs/60000)}m 无进展输出`),idleTimeoutMs)
      idleTimer.unref?.()
    }
    armIdle()

    const onAbort=()=>terminateChild('任务已手动中止')
    if(signal?.aborted) onAbort()
    else signal?.addEventListener('abort',onAbort,{once:true})

    const handleJsonEvent=ev=>{
      if(!ev || typeof ev!=='object') return
      if(ev.type==='thread.started' && ev.thread_id) {
        sessionId=String(ev.thread_id)
        lastAction=`已建立本机 Codex 会话 #${sessionId.slice(0,8)}`
        recentSteps.push(`${now()} ${lastAction}`)
        log(`[Codex 进度] 第 1/${DOT_MAX_ROUNDS} 轮 · 会话 #${sessionId.slice(0,8)} · 已连接本机 Codex 环境`)
        writeProgressSnapshot(false)
        return
      }
      if(ev.type==='turn.started') {
        round+=1
        lastAction=`开始第 ${round} 轮推理与工具调度`
        log(`[Codex 进度] 第 ${round}/${DOT_MAX_ROUNDS} 轮${sessionId?` · 会话 #${sessionId.slice(0,8)}`:''} · ${lastAction}`)
        writeProgressSnapshot(false)
        return
      }
      if(ev.type==='item.started' && ev.item) {
        const it=ev.item
        if(it.type==='command_execution') {
          lastAction=`执行命令：${summarizeDotCommand(it.command)}`
          recentSteps.push(`${now()} ${lastAction}`)
          log(`[Codex 进度] 第 ${Math.max(1,round)}/${DOT_MAX_ROUNDS} 轮 · ${lastAction}`)
          writeProgressSnapshot(false)
        } else if(it.type==='mcp_tool_call') {
          lastAction=`调用 MCP：${it.server || 'mcp'}.${it.tool || 'tool'}`
          recentSteps.push(`${now()} ${lastAction}`)
          log(`[Codex 进度] 第 ${Math.max(1,round)}/${DOT_MAX_ROUNDS} 轮 · ${lastAction}`)
          writeProgressSnapshot(false)
        }
        return
      }
      if(ev.type==='item.completed' && ev.item) {
        const it=ev.item
        if(it.type==='agent_message' && typeof it.text==='string' && it.text.trim()) {
          lastAgentMessage=it.text.trim()
          const preview=lastAgentMessage.replace(/\s+/g,' ').slice(0,120)
          lastAction=`输出阶段结论：${preview}`
          recentSteps.push(`${now()} ${lastAction}`)
          writeProgressSnapshot(false)
        } else if(it.type==='file_change' && Array.isArray(it.changes) && it.changes.length) {
          const filesChanged=it.changes.map(c=>c.path || '').filter(Boolean).slice(0,4).join(', ')
          lastAction=`变更文件：${filesChanged}`
          recentSteps.push(`${now()} ${lastAction}`)
          log(`[Codex 进度] 第 ${Math.max(1,round)}/${DOT_MAX_ROUNDS} 轮 · ${lastAction}`)
          writeProgressSnapshot(false)
        }
        return
      }
      if(ev.type==='turn.completed' && ev.usage) {
        const inTok=Number(ev.usage.input_tokens) || 0
        const outTok=Number(ev.usage.output_tokens) || 0
        if(inTok>0 || outTok>0) {
          totalInputTokens+=inTok
          totalOutputTokens+=outTok
          sawUsage=true
        }
      }
    }

    child.stdout.on('data',chunk=>{
      armIdle()
      stdoutBuf+=chunk.toString('utf8')
      let nl=stdoutBuf.indexOf('\n')
      while(nl>=0) {
        const line=stdoutBuf.slice(0,nl).trim()
        stdoutBuf=stdoutBuf.slice(nl+1)
        if(line) {
          try {
            handleJsonEvent(JSON.parse(line))
          } catch {
            log(clean(line.slice(0,500)))
          }
        }
        nl=stdoutBuf.indexOf('\n')
      }
    })

    child.stderr.on('data',chunk=>{
      armIdle()
      const txt=chunk.toString('utf8')
      stderrTail=(stderrTail+txt).slice(-4000)
      for(const line of txt.split(/\r?\n/)) {
        const trimmed=line.trim()
        if(!trimmed) continue
        if(/^WARNING:\s+proceeding,\s+even though we could not update PATH/i.test(trimmed)) continue
        log(`[local-codex stderr] ${clean(trimmed.slice(0,500))}`)
      }
    })

    child.stdin.on('error',()=>{})
    child.stdin.end(prompt)

    child.on('error',err=>{
      if(runtimeHome) {try {fs.rmSync(runtimeHome,{recursive:true,force:true})} catch {}}
      clearTimeout(maxTimer)
      if(idleTimer) clearTimeout(idleTimer)
      if(killEscalation) clearTimeout(killEscalation)
      signal?.removeEventListener('abort',onAbort)
      resolve({error:true,detail:`本机 Codex 启动失败：${clean(err.message)}`})
    })

    child.on('close',(code,sig)=>{
      if(runtimeHome) {try {fs.rmSync(runtimeHome,{recursive:true,force:true})} catch {}}
      clearTimeout(maxTimer)
      if(idleTimer) clearTimeout(idleTimer)
      if(killEscalation) clearTimeout(killEscalation)
      signal?.removeEventListener('abort',onAbort)
      if(stdoutBuf.trim()) {
        try {handleJsonEvent(JSON.parse(stdoutBuf.trim()))} catch {}
      }

      const tokens=sawUsage ? (totalInputTokens+totalOutputTokens) : null
      const hasQuestionFile=[workspace,cwd].filter(Boolean).some(dir=>
        QUESTION_FILENAMES.some(fn=>{
          try {return fs.statSync(path.join(dir,fn)).size>2} catch {return false}
        })
      )

      let hasReply=false
      try {
        hasReply=fs.existsSync(replyFile) && fs.readFileSync(replyFile,'utf8').trim().length>0
      } catch {}
      if(!hasReply && lastAgentMessage) {
        try {
          fs.writeFileSync(replyFile,clean(lastAgentMessage)+'\n',{
            mode:0o600,
            flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
          })
          hasReply=true
        } catch {}
      }
      if(hasReply) {
        try {
          const safeReply=clean(fs.readFileSync(replyFile,'utf8'))
          fs.writeFileSync(replyFile,safeReply,{
            mode:0o600,
            flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW
          })
        } catch {}
      }

      if(killedReason) {
        lastAction=killedReason
        writeProgressSnapshot(true)
        return resolve({
          error:true,
          tokens,
          sessionId,
          detail:`本机 Codex 已中止：${killedReason}`
        })
      }

      if(code===0 && (hasReply || hasQuestionFile)) {
        lastAction='任务执行完毕并生成交付报告'
        writeProgressSnapshot(true)
        const elapsedSec=Math.max(1,Math.round((Date.now()-startedAt)/1000))
        log(`[Codex 进度] 会话已完成 · 共 ${Math.max(1,round)} 轮 · 用时 ${elapsedSec}s${tokens!==null?` · ${tokens} tokens`:''}`)
        return resolve({
          tokens,
          sessionId,
          detail:`本机 Codex${modelArg?' ('+modelArg+')':''} 已完成${tokens!==null?`（${tokens} tokens）`:''}`
        })
      }

      const errSnippet=clean(stderrTail.trim().split(/\r?\n/).slice(-3).join(' | ')).slice(0,260)
      lastAction=`退出异常 (code=${code ?? sig})`
      writeProgressSnapshot(true)
      resolve({
        error:true,
        tokens,
        sessionId,
        detail:`本机 Codex 未完成交付 (exit=${code ?? sig})${errSnippet?`：${errSnippet}`:''}`
      })
    })
  })
}
