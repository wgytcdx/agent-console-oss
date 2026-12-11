import fs from 'node:fs'
import path from 'node:path'
import {execFileSync, spawn} from 'node:child_process'
import {now} from '../config.mjs'
import {isNetworkGateApproved} from '../gate-question.mjs'
import {buildSeatbeltSandboxExtensions, isSensitiveReadOnlyPath, resolveSandboxPolicy} from '../sandbox-policy.mjs'

let _seatbeltCapable = null
function canApplySeatbelt() {
  if (_seatbeltCapable !== null) return _seatbeltCapable
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
    _seatbeltCapable = false
    return false
  }
  try {
    execFileSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
      stdio: 'ignore',
      timeout: 2000
    })
    _seatbeltCapable = true
  } catch {
    _seatbeltCapable = false
  }
  return _seatbeltCapable
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_MODEL = 'gpt-4o-mini'
const MAX_TOOL_ROUNDS = 24
const MAX_READ_BYTES = 128 * 1024
const CMD_TIMEOUT_MS = 60 * 1000

export function resolveDirectProviderConfig(cfg = {}, env = process.env) {
  const inline = cfg?.directProvider && typeof cfg.directProvider === 'object' && !Array.isArray(cfg.directProvider)
    ? cfg.directProvider
    : {}
  const explicitOptIn = inline.enabled === true ||
    Boolean(inline.apiKey) ||
    env.AGENT_CONSOLE_DIRECT_OPENAI === '1' ||
    Boolean(env.AGENT_CONSOLE_OPENAI_API_KEY)
  const apiKey = String(
    inline.apiKey ||
    env.AGENT_CONSOLE_OPENAI_API_KEY ||
    (explicitOptIn ? env.OPENAI_API_KEY : '') ||
    ''
  ).trim()
  const baseUrl = String(
    inline.baseUrl ||
    env.AGENT_CONSOLE_OPENAI_BASE_URL ||
    env.OPENAI_BASE_URL ||
    DEFAULT_BASE_URL
  ).trim().replace(/\/+$/, '')
  const model = String(
    inline.model ||
    env.AGENT_CONSOLE_OPENAI_MODEL ||
    env.OPENAI_MODEL ||
    DEFAULT_MODEL
  ).trim()
  const reviewModel = String(
    inline.reviewModel ||
    env.AGENT_CONSOLE_OPENAI_REVIEW_MODEL ||
    model
  ).trim()
  const enabled = explicitOptIn && inline.enabled !== false && Boolean(apiKey && /^https?:\/\//i.test(baseUrl) && model)
  return {
    enabled,
    apiKey,
    baseUrl,
    model,
    reviewModel,
    models: [...new Set([
      model,
      reviewModel,
      ...(Array.isArray(inline.models) ? inline.models.map(m => String(m || '').trim()).filter(Boolean) : [])
    ])]
  }
}

function resolveSafePath(rawPath, {primaryRoot, allowedRoots, mustExist = false}) {
  const rel = String(rawPath || '.').trim() || '.'
  const candidate = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(primaryRoot, rel)
  if (isSensitiveReadOnlyPath(candidate)) {
    throw new Error(`禁止访问敏感配置或密钥路径：${rel}`)
  }
  const realAllowed = allowedRoots.map(r => {
    try { return fs.realpathSync(r) } catch { return path.resolve(r) }
  })
  const checkTarget = mustExist
    ? (() => {
        const lst = fs.lstatSync(candidate)
        if (lst.isSymbolicLink()) {
          const realSym = fs.realpathSync(candidate)
          if (isSensitiveReadOnlyPath(realSym)) {
            throw new Error(`禁止通过符号链接访问敏感路径：${rel}`)
          }
          return realSym
        }
        return fs.realpathSync(candidate)
      })()
    : (() => {
        // Walk upward to the deepest existing ancestor, rejecting any existing/dangling symlink along the path
        let cur = candidate
        const missingParts = []
        while (true) {
          const lst = fs.lstatSync(cur, {throwIfNoEntry: false})
          if (lst) {
            if (lst.isSymbolicLink()) {
              throw new Error(`禁止向符号链接路径写入文件：${rel}`)
            }
            break
          }
          const parent = path.dirname(cur)
          if (parent === cur) break
          missingParts.unshift(path.basename(cur))
          cur = parent
        }
        const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur
        return missingParts.length ? path.join(realBase, ...missingParts) : realBase
      })()
  if (isSensitiveReadOnlyPath(checkTarget)) {
    throw new Error(`禁止访问敏感配置或密钥路径：${rel}`)
  }
  const inside = realAllowed.some(rootDir => checkTarget === rootDir || checkTarget.startsWith(rootDir + path.sep))
  if (!inside) {
    throw new Error(`路径越出当前任务受控工作区边界：${rel}`)
  }
  return checkTarget
}

function listFilesInDir(dirPath, {maxEntries = 120} = {}) {
  const out = []
  const skip = new Set(['.git', 'node_modules', '.gradle', 'build', 'dist'])
  const walk = (cur, depth) => {
    if (out.length >= maxEntries || depth > 4) return
    let entries = []
    try { entries = fs.readdirSync(cur, {withFileTypes: true}) } catch { return }
    for (const ent of entries) {
      if (out.length >= maxEntries) break
      if (skip.has(ent.name)) continue
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        out.push(full + '/')
        walk(full, depth + 1)
      } else if (ent.isFile()) {
        out.push(full)
      }
    }
  }
  walk(dirPath, 0)
  return out
}

function buildDirectShellSeatbeltProfile({task, cwd, workspace}) {
  const allowNetwork = isNetworkGateApproved(task)
  const policy = resolveSandboxPolicy(task, {cwd, workspace, repoPath: task?.repository, allowNetwork})
  const ext = buildSeatbeltSandboxExtensions(policy, {preservePaths: [cwd, workspace].filter(Boolean)})
  const readPaths = [...new Set([
    cwd,
    workspace,
    ...(task?.repository ? [task.repository] : []),
    ...ext.extraReadPaths,
    '/System', '/usr/lib', '/usr/share', '/Library/Apple',
    '/private/etc', '/private/var/db/timezone', '/dev', '/bin', '/usr/bin'
  ].filter(Boolean).map(p => {
    try { return fs.realpathSync(p) } catch { return path.resolve(p) }
  }))]
  const writePaths = [...new Set([cwd, workspace].filter(Boolean).map(p => {
    try { return fs.realpathSync(p) } catch { return path.resolve(p) }
  }))]
  const netRules = allowNetwork
    ? `(allow network-outbound)\n(allow system-socket)\n(allow file-read* (literal "/private/var/run/mDNSResponder"))`
    : '(deny network-outbound)'
  const extraRulesBlock = ext.extraRules.length ? '\n' + ext.extraRules.join('\n') : ''
  return `(version 1)
(deny default)
(allow process-exec process-fork sysctl-read)
(allow process-info* signal (target self))
(allow process-info* signal (target same-sandbox))
(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable ${readPaths.map(p => `(subpath ${JSON.stringify(p)})`).join(' ')})
(allow file-write* ${writePaths.map(p => `(subpath ${JSON.stringify(p)})`).join(' ')} (literal "/dev/null"))
${netRules}${extraRulesBlock}`
}

function runConfinedShell(command, {task = null, cwd, workspace, signal, timeoutMs = CMD_TIMEOUT_MS}) {
  return new Promise(resolve => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
    const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    const safePath = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH || '']
      .filter(Boolean).join(path.delimiter)
    const useSeatbelt = canApplySeatbelt()
    const spawnBin = useSeatbelt ? '/usr/bin/sandbox-exec' : shell
    const spawnArgs = useSeatbelt
      ? ['-p', buildDirectShellSeatbeltProfile({task, cwd, workspace}), shell, ...shellArgs]
      : shellArgs
    const useGroup = process.platform !== 'win32'
    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      detached: useGroup,
      env: {
        PATH: safePath,
        HOME: workspace,
        TMPDIR: workspace,
        LANG: process.env.LANG || 'en_US.UTF-8',
        CI: '1',
        GIT_TERMINAL_PROMPT: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const killChildGroup = () => {
      if (useGroup && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch {}
      }
      try { child.kill('SIGKILL') } catch {}
    }
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killChildGroup()
    }, timeoutMs)
    const onAbort = () => {
      killChildGroup()
    }
    signal?.addEventListener('abort', onAbort, {once: true})
    child.stdout.on('data', chunk => { if (stdout.length < 32768) stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { if (stderr.length < 32768) stderr += chunk.toString('utf8') })
    child.on('error', err => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({exit_code: 1, error: err.message, stdout: '', stderr: ''})
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        exit_code: timedOut ? 124 : (code ?? 1),
        timed_out: timedOut,
        stdout: stdout.slice(0, 16384),
        stderr: stderr.slice(0, 16384)
      })
    })
  })
}

function buildToolDefinitions({readOnly = false}) {
  const base = [
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: '列出工作区或目标仓库目录中的文件清单。',
        parameters: {
          type: 'object',
          properties: {
            path: {type: 'string', description: '相对当前工作目录的路径，留空表示 "."'}
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取工作区或目标仓库内指定文本文件内容。',
        parameters: {
          type: 'object',
          properties: {
            path: {type: 'string', description: '文件路径'},
            start_line: {type: 'integer', description: '起始行号（从 1 开始，可选）'},
            end_line: {type: 'integer', description: '结束行号（包含，可选）'}
          },
          required: ['path']
        }
      }
    }
  ]
  if (readOnly) return base
  return [
    ...base,
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: '在工作目录或任务工作区创建或覆盖写入文本文件。',
        parameters: {
          type: 'object',
          properties: {
            path: {type: 'string', description: '文件路径'},
            content: {type: 'string', description: '完整文件内容'}
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: '精确替换已有文件中的指定片段。',
        parameters: {
          type: 'object',
          properties: {
            path: {type: 'string', description: '文件路径'},
            old_text: {type: 'string', description: '待替换的原始文本'},
            new_text: {type: 'string', description: '替换后的新文本'}
          },
          required: ['path', 'old_text', 'new_text']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: '在隔离工作目录内执行受控测试或构建命令（默认超时 60s）。',
        parameters: {
          type: 'object',
          properties: {
            command: {type: 'string', description: '要执行的命令字符串'}
          },
          required: ['command']
        }
      }
    }
  ]
}

export async function directOpenaiRun({
  task,
  cwd,
  workspace,
  brief,
  route,
  signal,
  log = () => {},
  clean = x => String(x ?? ''),
  directConfig = {},
  fetchImpl = fetch,
  beforeRequest
} = {}) {
  const cfg = directConfig?.apiKey ? directConfig : resolveDirectProviderConfig({directProvider: directConfig})
  if (!cfg.enabled || !cfg.apiKey) {
    return {error: true, detail: '未配置 OpenAI 兼容直连 API Key（请设置 OPENAI_API_KEY 或 hub/config.json directProvider）'}
  }
  const assignee = String(task?.assignee || 'dsh')
  const isReview = assignee === 'codex-review'
  const isReadOnly = isReview || assignee.endsWith('-plan')
  const model = String(route?.model || (isReview ? cfg.reviewModel : cfg.model) || DEFAULT_MODEL).trim()
  const replyFile = path.join(workspace, 'REPLY.md')
  const progressFile = path.join(workspace, 'PROGRESS.md')
  const readRoots = [...new Set([cwd, workspace, ...(isReadOnly && task?.repository ? [task.repository] : [])].filter(Boolean))]
  const writeRoots = [...new Set([cwd, workspace].filter(Boolean))]

  const systemPrompt = isReview
    ? '你是 Agent Console 的只读代码审查执行器（codex-review）。你可以使用只读工具检视工作区与代码变更，最终必须且仅输出合法的 JSON 对象：{"blockers":[],"suggestions":[]}（无阻断缺陷时 blockers 为空数组）。'
    : isReadOnly
      ? '你是 Agent Console 的只读方案规划执行器。请先使用 read_file / list_files 核实真实源码，再输出结构化、可落地的技术方案与验证步骤。严禁编造未读取的文件内容。'
      : `你是 Agent Console 的受控研发执行器。当前代码工作目录为 ${cwd}，任务交付目录为 ${workspace}。请按任务书要求通过工具读取、修改代码并运行必要的验证，最后输出清晰的交付总结报告。`

  const messages = [
    {role: 'system', content: systemPrompt},
    {role: 'user', content: brief}
  ]
  const tools = buildToolDefinitions({readOnly: isReadOnly})
  let totalTokens = 0
  let sawTokens = false
  let finalContent = ''
  const steps = []

  const writeProgress = summary => {
    try {
      const body = [
        '# Direct API 执行进度',
        '',
        `- 模型：\`direct/${model}\``,
        `- 累计轮次：${steps.length}`,
        ...(sawTokens ? [`- 累计 Tokens：${totalTokens}`] : []),
        `- 当前状态：${summary}`,
        '',
        '## 最近轨迹',
        ...steps.slice(-12).map(s => `- ${s}`)
      ].join('\n') + '\n'
      fs.writeFileSync(progressFile, body, {mode: 0o600})
    } catch {}
  }

  writeProgress('正在发起首轮模型推理…')

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    signal?.throwIfAborted?.()
    beforeRequest?.()
    let res
    try {
      res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify({
          model,
          messages,
          ...(tools.length ? {tools, tool_choice: 'auto'} : {}),
          temperature: isReview ? 0.1 : 0.2
        })
      })
    } catch (err) {
      return {
        error: true,
        tokens: sawTokens ? totalTokens : null,
        detail: `直连模型请求失败：${clean(err.message).slice(0, 240)}`
      }
    }

    const rawText = await res.text()
    if (!res.ok) {
      return {
        error: true,
        status: res.status,
        tokens: sawTokens ? totalTokens : null,
        detail: `直连网关返回 HTTP ${res.status}：${clean(rawText).slice(0, 240)}`
      }
    }
    let payload
    try {
      payload = JSON.parse(rawText)
    } catch {
      return {error: true, detail: '直连网关返回非 JSON 响应'}
    }

    if (payload?.usage) {
      const promptTok = Number(payload.usage.prompt_tokens) || 0
      const compTok = Number(payload.usage.completion_tokens) || 0
      const tot = Number(payload.usage.total_tokens) || (promptTok + compTok)
      if (tot > 0) {
        totalTokens += tot
        sawTokens = true
      }
    }

    const choice = payload?.choices?.[0]?.message
    if (!choice) {
      return {error: true, tokens: sawTokens ? totalTokens : null, detail: '直连模型未返回有效 choices 消息'}
    }

    const toolCalls = Array.isArray(choice.tool_calls) ? choice.tool_calls : []
    messages.push({
      role: 'assistant',
      content: choice.content ?? null,
      ...(toolCalls.length ? {tool_calls: toolCalls} : {})
    })

    if (typeof choice.content === 'string' && choice.content.trim()) {
      finalContent = choice.content.trim()
      const preview = clean(finalContent.replace(/\s+/g, ' ')).slice(0, 140)
      log(`[步骤 ${round}] [进展] ${preview}`)
    }

    if (!toolCalls.length) break

    for (const tc of toolCalls) {
      const fnName = String(tc?.function?.name || '')
      let args = {}
      try { args = JSON.parse(tc?.function?.arguments || '{}') } catch {}
      let toolResult
      try {
        if (fnName === 'list_files') {
          const targetDir = resolveSafePath(args.path || '.', {primaryRoot: cwd, allowedRoots: readRoots, mustExist: true})
          const files = listFilesInDir(targetDir).map(f => path.relative(cwd, f) || '.')
          steps.push(`${now()} [检索代码] list_files ${args.path || '.'}`)
          log(`[步骤 ${round}] [检索代码] list_files · ${args.path || '.'}`)
          toolResult = {files}
        } else if (fnName === 'read_file') {
          const targetFile = resolveSafePath(args.path, {primaryRoot: cwd, allowedRoots: readRoots, mustExist: true})
          const raw = fs.readFileSync(targetFile, 'utf8').slice(0, MAX_READ_BYTES)
          const lines = raw.split('\n')
          const s = Number.isInteger(args.start_line) && args.start_line >= 1 ? args.start_line : 1
          const e = Number.isInteger(args.end_line) && args.end_line >= s ? Math.min(lines.length, args.end_line) : Math.min(lines.length, s + 299)
          const content = lines.slice(s - 1, e).join('\n')
          const short = path.relative(cwd, targetFile) || path.basename(targetFile)
          steps.push(`${now()} [读取文件] ${short}`)
          log(`[步骤 ${round}] [读取文件] ${short} (${s}-${e})`)
          toolResult = {path: short, total_lines: lines.length, content}
        } else if (!isReadOnly && fnName === 'write_file') {
          const targetFile = resolveSafePath(args.path, {primaryRoot: cwd, allowedRoots: writeRoots, mustExist: false})
          fs.mkdirSync(path.dirname(targetFile), {recursive: true})
          fs.writeFileSync(targetFile, String(args.content ?? ''), {
            encoding: 'utf8',
            flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
          })
          const short = path.relative(cwd, targetFile) || path.basename(targetFile)
          steps.push(`${now()} [修改文件] 写入 ${short}`)
          log(`[步骤 ${round}] [修改文件] ${short}`)
          toolResult = {ok: true, path: short, bytes: Buffer.byteLength(String(args.content ?? ''))}
        } else if (!isReadOnly && fnName === 'edit_file') {
          const targetFile = resolveSafePath(args.path, {primaryRoot: cwd, allowedRoots: writeRoots, mustExist: true})
          const existing = fs.readFileSync(targetFile, 'utf8')
          const oldText = String(args.old_text ?? '')
          if (!oldText || !existing.includes(oldText)) {
            throw new Error('未在目标文件中匹配到 old_text')
          }
          const updated = existing.replace(oldText, () => String(args.new_text ?? ''))
          fs.writeFileSync(targetFile, updated, {
            encoding: 'utf8',
            flag: fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
          })
          const short = path.relative(cwd, targetFile) || path.basename(targetFile)
          steps.push(`${now()} [修改文件] 编辑 ${short}`)
          log(`[步骤 ${round}] [修改文件] ${short}`)
          toolResult = {ok: true, path: short}
        } else if (!isReadOnly && fnName === 'run_command') {
          const cmd = String(args.command || '').trim()
          if (!cmd) throw new Error('command 不能为空')
          const shortCmd = clean(cmd.replace(/\s+/g, ' ')).slice(0, 110)
          steps.push(`${now()} [执行命令] ${shortCmd}`)
          log(`[步骤 ${round}] [执行命令] ${shortCmd}`)
          toolResult = await runConfinedShell(cmd, {task, cwd, workspace, signal})
        } else {
          throw new Error(`不支持或当前只读角色禁用的工具：${fnName}`)
        }
      } catch (err) {
        const msg = clean(err.message).slice(0, 240)
        log(`[步骤 ${round}] [工具异常] ${fnName}: ${msg}`)
        toolResult = {error: msg}
      }
      writeProgress(`已完成工具调用 ${fnName}`)
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolResult)
      })
    }
  }

  let hasReply = false
  try {
    hasReply = fs.existsSync(replyFile) && fs.readFileSync(replyFile, 'utf8').trim().length > 0
  } catch {}

  if (!hasReply && finalContent) {
    let outputBody = finalContent
    if (isReview) {
      const jsonMatch = finalContent.match(/\{[\s\S]*\}/)
      if (jsonMatch) outputBody = jsonMatch[0]
    }
    fs.writeFileSync(replyFile, clean(outputBody) + '\n', {
      mode: 0o600,
      flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
    })
    hasReply = true
  }

  if (!hasReply) {
    return {
      error: true,
      tokens: sawTokens ? totalTokens : null,
      detail: '直连执行器未产出有效交付内容（REPLY.md 为空）'
    }
  }

  writeProgress('交付完成')
  return {
    error: false,
    tokens: sawTokens ? totalTokens : null,
    detail: `Direct API (${model}) 执行完成${sawTokens ? `（${totalTokens} tokens）` : ''}`
  }
}
