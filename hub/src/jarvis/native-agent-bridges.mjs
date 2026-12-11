import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {agyAvailable, agyBinary, buildNoBrowserAgyEnv} from '../adapters/agy.mjs'
import {challenge as createDshPairChallenge} from '../adapters/whale.mjs'
import {JARVIS_CHAT_SYSTEM_PROMPT, resolveGatewayBaseUrl, stripDirectivePrefix} from './agent-chat-runner.mjs'
import {buildCleanSubprocessEnv} from './security-firewall.mjs'

const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|typescript|x-yaml|yaml|sql|x-sh))/i
const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|log|js|mjs|cjs|ts|tsx|jsx|swift|py|go|rs|java|kt|c|h|cpp|hpp|sh|zsh|css|html|sql)$/i
const IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
const MAX_TEXT_ATTACHMENT_BYTES = 24 * 1024
const MAX_IMAGE_ATTACHMENT_BYTES = 6 * 1024 * 1024

const DEFAULT_DSH_BRIDGE_ADDR = '127.0.0.1:51585'
const DEFAULT_DSH_CAPABILITIES = [
  'agents.v1',
  'delta.v1',
  'approvals.v1',
  'session.snapshot.trim.v1',
  'session.snapshot.page.v1'
]

const SHELL_SHEBANG_HEAD_RE = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/bin\/|\/usr\/bin\/)?(?:ba|z|da|k|a)?sh\b/
const NODE_SHEBANG_HEAD_RE = /^#!\s*\/usr\/bin\/env\s+(?:-S\s+)?node\b|^#!\s*\/[^\s]+\/node\b/
const JS_SCRIPT_EXT_RE = /\.(?:m|c)?js$/i

const PRIOR_TURN_POISON_RE = /(?:无法联网|不能联网|无法访问互联网|无法获取实时|无法查询实时|请提供.{0,16}(?:网址|URL|链接)|获取回复失败|原生会话通道暂不可用|没有可用的生图渠道|无法生成.{0,16}(?:图片|图像|照片)|抱歉[，,]?\s*我(?:目前)?无法完成(?:这个|该|此)操作)/i

export function sanitizePriorTurnReplyForContext(rawReply) {
  const txt = String(rawReply ?? '').trim()
  if (!txt) return ''
  if (PRIOR_TURN_POISON_RE.test(txt)) {
    return '[前序通道单点受阻已隔离，本轮请独立按主人最新指令直接执行]'
  }
  return txt
}

function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    const st = fs.statSync(filePath)
    return st.isFile()
  } catch {
    return false
  }
}

function isReadableRegularFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  try {
    const st = fs.statSync(filePath)
    return st.isFile()
  } catch {
    return false
  }
}

function readFileHeadUtf8(filePath, maxBytes = 2048) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const n = fs.readSync(fd, buf, 0, maxBytes, 0)
    return n > 0 ? buf.subarray(0, n).toString('utf8') : ''
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function buildSafeCliPathString(homeDir = os.homedir(), extraDirs = []) {
  const dirs = [
    ...extraDirs,
    path.dirname(process.execPath),
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ].filter(Boolean)
  return [...new Set(dirs)].join(path.delimiter)
}

/**
 * Resolves a CLI binary or JS script entry into a safe `{command, preArgs, binaryPath}` spec.
 * Prevents H-46 (`node` fed a `#!/bin/sh` wrapper) and H-02 (minimal Finder/LaunchAgent PATH).
 */
export function resolveCliLaunchSpec(candidatePath) {
  if (!candidatePath || !isReadableRegularFile(candidatePath)) return null
  if (JS_SCRIPT_EXT_RE.test(candidatePath)) {
    return {
      command: process.execPath,
      preArgs: [candidatePath],
      binaryPath: candidatePath,
      isJsScript: true
    }
  }
  if (!isExecutableFile(candidatePath)) return null

  let realCandidate = candidatePath
  try { realCandidate = fs.realpathSync(candidatePath) } catch {}
  const head = readFileHeadUtf8(realCandidate, 2048)
  const firstLine = head.split(/\r?\n/, 1)[0] || ''

  if (NODE_SHEBANG_HEAD_RE.test(firstLine)) {
    const siblingNode = path.join(path.dirname(realCandidate), 'node')
    const nodeBin = isExecutableFile(siblingNode) ? siblingNode : process.execPath
    return {
      command: nodeBin,
      preArgs: [realCandidate],
      binaryPath: candidatePath,
      isJsScript: true
    }
  }

  if (SHELL_SHEBANG_HEAD_RE.test(firstLine)) {
    // Unwrap explicit `exec /.../node /.../dsh "$@"` wrapper when present (H-46)
    const execNodeMatch = head.match(/\bexec\s+["']?(\/[^\s"']+\/node)["']?\s+["']?(\/[^\s"']+?)["']?\s+["']?\$@["']?/m)
    if (execNodeMatch && isExecutableFile(execNodeMatch[1]) && isReadableRegularFile(execNodeMatch[2])) {
      let realJs = execNodeMatch[2]
      try { realJs = fs.realpathSync(realJs) } catch {}
      const jsHead = readFileHeadUtf8(realJs, 256).split(/\r?\n/, 1)[0] || ''
      if (!SHELL_SHEBANG_HEAD_RE.test(jsHead)) {
        return {
          command: execNodeMatch[1],
          preArgs: [realJs],
          binaryPath: candidatePath,
          isShellWrapper: true,
          unwrappedJs: realJs
        }
      }
    }
  }

  return {
    command: candidatePath,
    preArgs: [],
    binaryPath: candidatePath,
    isJsScript: false
  }
}

export function resolveDshExecutable(explicitPath = null, {homeDir = os.homedir()} = {}) {
  const nvmRoot = path.join(homeDir, '.nvm', 'versions', 'node')
  let nvmDshCandidates = []
  try {
    if (fs.existsSync(nvmRoot)) {
      nvmDshCandidates = fs.readdirSync(nvmRoot)
        .filter(n => /^v2[2-9]\./.test(n))
        .sort((a, b) => b.localeCompare(a, undefined, {numeric: true}))
        .map(n => path.join(nvmRoot, n, 'bin', 'dsh'))
    }
  } catch {}

  const candidates = [
    explicitPath,
    process.env.JARVIS_DSH_BIN,
    process.env.DSH_BIN,
    path.join(homeDir, '.local', 'bin', 'dsh'),
    ...nvmDshCandidates,
    path.join(path.dirname(process.execPath), 'dsh'),
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh'
  ].filter(Boolean)

  for (const cand of candidates) {
    const spec = resolveCliLaunchSpec(cand)
    if (spec) return spec
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const spec = resolveCliLaunchSpec(path.join(dir, 'dsh'))
    if (spec) return spec
  }
  return null
}

export function resolveCodexBinary(explicitPath = null) {
  if (explicitPath && JS_SCRIPT_EXT_RE.test(explicitPath) && isReadableRegularFile(explicitPath)) {
    return explicitPath
  }
  const homeDir = os.homedir()
  const candidates = [
    explicitPath,
    process.env.JARVIS_CODEX_BIN,
    path.join(homeDir, '.local', 'bin', 'codex'),
    path.join(homeDir, '.codex', 'packages', 'app-server-daemon', 'current', 'bin', 'codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/usr/bin/codex'
  ].filter(Boolean)

  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const full = path.join(dir, 'codex')
    if (isExecutableFile(full)) return full
  }
  return null
}

export function resolveAgyExecutable(explicitPath = null) {
  if (explicitPath && JS_SCRIPT_EXT_RE.test(explicitPath) && isReadableRegularFile(explicitPath)) {
    return explicitPath
  }
  const homeDir = os.homedir()
  const candidates = [
    explicitPath,
    process.env.JARVIS_AGY_BIN,
    path.join(homeDir, '.local', 'bin', 'agy'),
    agyBinary,
    '/Applications/Gemini.app/Contents/Helpers/agy',
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy'
  ].filter(Boolean)

  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand
  }
  return agyAvailable(agyBinary) ? agyBinary : null
}

export function resolveOpenCodeBinary(explicitPath = null, {homeDir = os.homedir()} = {}) {
  if (explicitPath && JS_SCRIPT_EXT_RE.test(explicitPath) && isReadableRegularFile(explicitPath)) {
    return explicitPath
  }
  const candidates = [
    explicitPath,
    process.env.JARVIS_OPENCODE_BIN,
    process.env.OPENCODE_BIN_PATH,
    path.join(homeDir, 'Library', 'pnpm', 'opencode'),
    path.join(homeDir, '.local', 'bin', 'opencode'),
    '/opt/homebrew/bin/opencode',
    '/usr/local/bin/opencode'
  ].filter(Boolean)

  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const full = path.join(dir, 'opencode')
    if (isExecutableFile(full)) return full
  }
  return null
}

export function resolveClaudeBinary(explicitPath = null, {homeDir = os.homedir()} = {}) {
  if (explicitPath && JS_SCRIPT_EXT_RE.test(explicitPath) && isReadableRegularFile(explicitPath)) {
    return explicitPath
  }
  const candidates = [
    explicitPath,
    process.env.JARVIS_CLAUDE_BIN,
    path.join(homeDir, '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude'
  ].filter(Boolean)

  for (const cand of candidates) {
    if (isExecutableFile(cand)) return cand
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const full = path.join(dir, 'claude')
    if (isExecutableFile(full)) return full
  }
  return null
}

function buildAugmentedEnv(extraEnv = {}, {homeDir = os.homedir()} = {}) {
  return buildCleanSubprocessEnv({
    PATH: buildSafeCliPathString(homeDir),
    NO_BROWSER: '1',
    BROWSER: '/usr/bin/false',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...extraEnv
  })
}

function safeReadTaskAttachment(jarvisLedger, taskId, att) {
  if (!jarvisLedger || !taskId || !att?.storage_ref) return null
  try {
    const baseDir = path.resolve(jarvisLedger.taskWorkspaceDir(taskId))
    const targetPath = path.resolve(baseDir, String(att.storage_ref))
    if (targetPath !== baseDir && !targetPath.startsWith(baseDir + path.sep)) return null
    if (!fs.existsSync(targetPath)) return null
    const st = fs.lstatSync(targetPath)
    if (!st.isFile() || st.isSymbolicLink()) return null
    return {fullPath: targetPath, size: st.size}
  } catch {
    return null
  }
}

function normalizeAgentKey(targetAgent) {
  const raw = String(targetAgent || 'dsh').trim().toLowerCase()
  if (raw === 'codex-readonly' || raw === 'codex-exec' || raw === 'dsh-headless' || raw === 'claude-cli' || raw === 'opencode' || raw === 'agy') {
    return raw
  }
  if (raw === 'antigravity') return 'agy'
  if (raw === 'codex' || raw === 'gemini' || raw === 'claude' || raw === 'dsh') return raw
  return 'dsh'
}

export function buildNativeTurnPayload({
  task,
  targetAgent,
  hasExistingNativeSession = false,
  sessionUpdatedAtIso = null,
  jarvisLedger = null,
  includeSystemPrompt = false,
  memoryBlock = null,
  maxHistoryTurns = 8,
  maxHistoryChars = 16000
}) {
  const sections = []
  if (includeSystemPrompt) {
    sections.push(JARVIS_CHAT_SYSTEM_PROMPT)
  }
  const safeMemoryBlock = typeof memoryBlock === 'string' ? memoryBlock.trim() : ''
  if (safeMemoryBlock) {
    sections.push(safeMemoryBlock)
  }

  const convId = String(task?.external_conversation_id || '').trim()
  const normAgent = normalizeAgentKey(targetAgent)
  if (convId && jarvisLedger && typeof jarvisLedger.listConversationTasks === 'function') {
    const priorCompleted = jarvisLedger
      .listConversationTasks(convId, {limit: maxHistoryTurns * 2 + 6})
      .filter(t => t.task_id !== task.task_id && t.status === 'completed' && t.final_result?.summary_markdown)

    let missedTurns = []
    if (!hasExistingNativeSession) {
      missedTurns = priorCompleted.slice(-maxHistoryTurns)
    } else if (sessionUpdatedAtIso) {
      const cutoffMs = Date.parse(sessionUpdatedAtIso)
      missedTurns = priorCompleted.filter(t => {
        const doneAt = Date.parse(t.completed_at || t.updated_at || '')
        const prevExec = normalizeAgentKey(t.routing_decision?.target_executor || '')
        return prevExec !== normAgent && Number.isFinite(cutoffMs) && Number.isFinite(doneAt) && doneAt >= cutoffMs
      }).slice(-maxHistoryTurns)
    }

    if (missedTurns.length > 0) {
      const lines = []
      let chars = 0
      for (let i = missedTurns.length - 1; i >= 0; i--) {
        const prev = missedTurns[i]
        const q = stripDirectivePrefix(prev.original_prompt)
        const a = sanitizePriorTurnReplyForContext(prev.final_result?.summary_markdown || '')
        if (!q || !a) continue
        const block = `用户：${q}\n助手(${prev.routing_decision?.target_executor || 'Jarvis'})：${a}`
        if (lines.length > 0 && chars + block.length > maxHistoryChars) break
        chars += block.length
        lines.unshift(block)
      }
      if (lines.length > 0) {
        const heading = hasExistingNativeSession
          ? '【期间其他助手补充的对话上下文】'
          : '【前文对话上下文】'
        sections.push(`${heading}\n${lines.join('\n\n')}`)
      }
    }
  }

  const ctx = task?.context_meta
  if (ctx?.user_confirmed_context) {
    const ctxLines = []
    if (ctx.app_name) ctxLines.push(`- 当前应用：${ctx.app_name}`)
    if (ctx.window_title) ctxLines.push(`- 窗口标题：${ctx.window_title}`)
    if (ctx.page_url) ctxLines.push(`- 页面地址：${ctx.page_url}`)
    if (ctx.selected_text) ctxLines.push(`- 选中内容：\n${String(ctx.selected_text).slice(0, 6000)}`)
    if (ctxLines.length > 0) {
      sections.push(`【用户主动附带的当前窗口信息】\n${ctxLines.join('\n')}`)
    }
  }

  const imageAttachments = []
  const localImagePaths = []
  const attachments = Array.isArray(task?.attachments) ? task.attachments : []
  for (const att of attachments.slice(0, 8)) {
    const fileName = path.basename(String(att.storage_ref || att.id || 'attachment'))
    const mime = String(att.mime_type || 'application/octet-stream').toLowerCase()
    const info = safeReadTaskAttachment(jarvisLedger, task.task_id, att)
    if (!info) continue

    if (IMAGE_MIME_RE.test(mime) && info.size > 0 && info.size <= MAX_IMAGE_ATTACHMENT_BYTES) {
      try {
        const normMime = mime === 'image/jpg' ? 'image/jpeg' : mime
        const b64 = fs.readFileSync(info.fullPath).toString('base64')
        imageAttachments.push({name: fileName, mediaType: normMime, data: b64})
        localImagePaths.push(info.fullPath)
      } catch {}
    } else if ((TEXT_MIME_RE.test(mime) || TEXT_EXT_RE.test(fileName)) && info.size > 0) {
      try {
        const buf = fs.readFileSync(info.fullPath)
        const snippet = buf.subarray(0, MAX_TEXT_ATTACHMENT_BYTES).toString('utf8')
        sections.push(`【附带文件内容：${fileName}】\n\`\`\`\n${snippet}\n\`\`\``)
      } catch {}
    } else {
      sections.push(`【附带材料：${fileName}（${mime}，${info.size} 字节）】`)
    }
  }

  const cleanQuestion = stripDirectivePrefix(task?.original_prompt || '')
  sections.push(cleanQuestion)

  return {
    promptText: sections.filter(Boolean).join('\n\n'),
    cleanQuestion,
    imageAttachments,
    localImagePaths
  }
}

export class JsonRpcStdioDaemon {
  constructor({
    name,
    resolveCommand,
    buildEnv = () => buildAugmentedEnv(),
    initMethod = 'initialize',
    initParams = {},
    initTimeoutMs = 20_000,
    idleTimeoutMs = 10 * 60 * 1000,
    onInitialized = null,
    onServerRequest = null,
    onExit = null,
    cwd = os.tmpdir()
  }) {
    this.name = name
    this.resolveCommand = resolveCommand
    this.buildEnv = buildEnv
    this.initMethod = initMethod
    this.initParams = initParams
    this.initTimeoutMs = initTimeoutMs
    this.idleTimeoutMs = Math.max(0, Number(idleTimeoutMs) || 0)
    this.onInitialized = onInitialized
    this.onServerRequest = onServerRequest
    this.onExit = onExit
    this.cwd = cwd

    this.child = null
    this.rl = null
    this.readyPromise = null
    this.initResult = null
    this.nextId = 0
    this.pending = new Map()
    this.notificationListeners = new Set()
    this.closed = false
    this.lastStderr = ''
    this._idleTimer = null
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
  }

  _touchIdleTimer() {
    this._clearIdleTimer()
    if (this.closed || this.idleTimeoutMs <= 0 || !this.isRunning()) return
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null
      if (this.closed || !this.isRunning()) return
      if (this.pending.size > 0 || this.notificationListeners.size > 0) {
        this._touchIdleTimer()
        return
      }
      this.reapIdle()
    }, this.idleTimeoutMs)
    this._idleTimer.unref?.()
  }

  reapIdle() {
    this._clearIdleTimer()
    const child = this.child
    if (!child) return false
    this.child = null
    this.readyPromise = null
    this.initResult = null
    try { this.rl?.close() } catch {}
    this.rl = null
    if (child.exitCode === null) {
      try { child.stdin?.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
      const killer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL')
        } catch {}
      }, 500)
      killer.unref?.()
    }
    try { this.onExit?.() } catch {}
    return true
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed)
  }

  addNotificationListener(fn) {
    this.notificationListeners.add(fn)
    this._touchIdleTimer()
    return () => {
      this.notificationListeners.delete(fn)
      this._touchIdleTimer()
    }
  }

  _writeFrame(obj) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`${this.name} 进程未就绪`)
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`)
    this._touchIdleTimer()
  }

  notify(method, params = {}) {
    this._writeFrame({jsonrpc: '2.0', method, params})
  }

  async ensureReady() {
    if (this.closed) {
      throw new Error(`${this.name} 已关闭`)
    }
    if (this.readyPromise && this.isRunning()) {
      return this.readyPromise
    }
    this.readyPromise = this._startAndInitialize().catch(err => {
      this.readyPromise = null
      throw err
    })
    return this.readyPromise
  }

  async _startAndInitialize() {
    const spec = this.resolveCommand()
    if (!spec?.command) {
      throw Object.assign(new Error(`未找到 ${this.name} 可执行文件`), {code: 'NATIVE_AGENT_BIN_MISSING'})
    }

    const child = spawn(spec.command, spec.args || [], {
      cwd: spec.cwd || this.cwd,
      env: this.buildEnv(),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    this.lastStderr = ''

    const rl = createInterface({input: child.stdout, crlfDelay: Infinity})
    this.rl = rl

    child.stderr?.on('data', chunk => {
      const s = chunk.toString('utf8')
      this.lastStderr = (this.lastStderr + s).slice(-1200)
    })

    const failAllPending = reason => {
      const err = new Error(reason)
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(err)
      }
      this.pending.clear()
    }

    child.on('error', err => {
      if (this.child === child) {
        this.child = null
        this.readyPromise = null
        this.initResult = null
      }
      failAllPending(`${this.name} 启动异常：${err.message}`)
      try { this.onExit?.() } catch {}
    })

    child.on('exit', (code, sig) => {
      try { rl.close() } catch {}
      if (this.child === child) {
        this.child = null
        this.rl = null
        this.readyPromise = null
        this.initResult = null
      }
      failAllPending(`${this.name} 意外退出（code=${code ?? 'null'}, sig=${sig ?? 'none'}）`)
      try { this.onExit?.() } catch {}
    })

    rl.on('line', rawLine => {
      const line = String(rawLine || '').trim()
      if (!line || !line.startsWith('{')) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }

      // Response to our outgoing JSON-RPC request
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) {
          const e = new Error(msg.error?.message || JSON.stringify(msg.error))
          e.rpcCode = msg.error?.code
          e.rpcData = msg.error?.data
          entry.reject(e)
        } else {
          entry.resolve(msg.result)
        }
        return
      }

      // Server-to-client JSON-RPC request
      if (msg.id !== undefined && typeof msg.method === 'string') {
        const reply = (result, error = null) => {
          try {
            if (error) {
              this._writeFrame({jsonrpc: '2.0', id: msg.id, error})
            } else {
              this._writeFrame({jsonrpc: '2.0', id: msg.id, result: result ?? {}})
            }
          } catch {}
        }
        if (typeof this.onServerRequest === 'function') {
          try {
            this.onServerRequest(msg, reply)
          } catch (err) {
            reply(null, {code: -32603, message: err?.message || 'handler error'})
          }
        } else {
          reply(null, {code: -32601, message: 'Method not supported by headless bridge'})
        }
        return
      }

      // Server notification
      if (typeof msg.method === 'string') {
        for (const listener of [...this.notificationListeners]) {
          try {
            listener(msg)
          } catch {}
        }
      }
    })

    try {
      const initResult = await this._rawCall(this.initMethod, this.initParams, {timeoutMs: this.initTimeoutMs})
      this.initResult = initResult
      if (typeof this.onInitialized === 'function') {
        await this.onInitialized(this, initResult)
      }
      this._touchIdleTimer()
      return initResult
    } catch (err) {
      this.reapIdle()
      throw err
    }
  }

  async call(method, params = {}, opts = {}) {
    await this.ensureReady()
    return this._rawCall(method, params, opts)
  }

  _rawCall(method, params = {}, {timeoutMs = 120_000, signal = null} = {}) {
    return new Promise((resolve, reject) => {
      if (!this.isRunning()) {
        return reject(new Error(`${this.name} 服务未运行`))
      }
      if (signal?.aborted) {
        return reject(Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
      }
      const id = ++this.nextId
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        clearTimeout(timer)
        reject(Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`${this.name} 调用 ${method} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }, timeoutMs)
      timer.unref?.()

      signal?.addEventListener('abort', onAbort, {once: true})
      this.pending.set(id, {
        timer,
        resolve: val => {
          signal?.removeEventListener('abort', onAbort)
          this._touchIdleTimer()
          resolve(val)
        },
        reject: err => {
          signal?.removeEventListener('abort', onAbort)
          this._touchIdleTimer()
          reject(err)
        }
      })

      try {
        this._writeFrame({jsonrpc: '2.0', id, method, params})
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      }
    })
  }

  close() {
    this.closed = true
    this._clearIdleTimer()
    const child = this.child
    this.child = null
    this.readyPromise = null
    this.initResult = null
    try { this.rl?.close() } catch {}
    this.rl = null
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`${this.name} 已关闭`))
    }
    this.pending.clear()
    this.notificationListeners.clear()
    if (child && child.exitCode === null) {
      try { child.stdin?.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
      const killer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL')
        } catch {}
      }, 500)
      killer.unref?.()
    }
  }
}

export class DshNativeBridge {
  constructor({
    bridgeAddr = process.env.JARVIS_DSH_BRIDGE_ADDR || DEFAULT_DSH_BRIDGE_ADDR,
    credFile = null,
    fetchImpl = fetch,
    webSocketImpl = null,
    turnTimeoutMs = 95_000,
    stallTimeoutMs = 65_000
  } = {}) {
    this.bridgeAddr = String(bridgeAddr || DEFAULT_DSH_BRIDGE_ADDR).replace(/^ws:\/\/|^http:\/\//i, '').replace(/\/+$/, '')
    this.credDir = credFile ? path.dirname(credFile) : path.join(os.homedir(), '.dsh-bridge-client')
    this.credFile = credFile || path.join(this.credDir, 'agent-console-device.json')
    this.fetchImpl = fetchImpl
    this.WebSocketImpl = webSocketImpl || globalThis.WebSocket
    this.turnTimeoutMs = turnTimeoutMs
    this.stallTimeoutMs = Math.max(15_000, Math.min(turnTimeoutMs, Number(stallTimeoutMs) || 65_000))
    this.activeSockets = new Set()
    this._busySessionIds = new Set()
  }

  _readCreds() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.credFile, 'utf8'))
      return raw && typeof raw === 'object' ? raw : null
    } catch {
      return null
    }
  }

  _openSocket(token = null) {
    const wsUrl = `ws://${this.bridgeAddr}/ios/v1${token ? `?token=${encodeURIComponent(token)}` : ''}`
    const WS = this.WebSocketImpl
    if (typeof WS !== 'function') {
      throw new Error('当前 Node 运行时缺少 WebSocket 支持')
    }
    const ws = new WS(wsUrl)
    const pending = new Map()
    const eventListeners = new Set()
    let seq = 0
    let disposed = false

    const rejectAll = reason => {
      const err = new Error(reason)
      for (const item of pending.values()) {
        clearTimeout(item.timer)
        item.reject(err)
      }
      pending.clear()
    }

    const sendRaw = frame => {
      if (disposed || ws.readyState !== 1) return
      ws.send(JSON.stringify(frame))
    }

    const onMessage = ev => {
      let f
      try {
        f = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'))
      } catch {
        return
      }
      if (f.t === 'ping') {
        sendRaw({t: 'pong', ts: f.ts})
        return
      }
      if (f.t === 'res') {
        const entry = pending.get(f.id)
        if (!entry) return
        pending.delete(f.id)
        clearTimeout(entry.timer)
        entry.resolve(f)
        return
      }
      if (f.t === 'ev') {
        for (const fn of [...eventListeners]) {
          try { fn(f) } catch {}
        }
      }
    }

    ws.addEventListener('message', onMessage)
    ws.addEventListener('close', () => rejectAll('DSH WebSocket 连接已断开'))
    ws.addEventListener('error', () => rejectAll('无法连接本机 DSH 会话桥'))

    const ready = (timeoutMs = 5000) => new Promise((resolve, reject) => {
      if (ws.readyState === 1) return resolve()
      const timer = setTimeout(() => reject(new Error('连接本机 DSH 会话桥超时')), timeoutMs)
      timer.unref?.()
      const ok = () => {
        clearTimeout(timer)
        resolve()
      }
      const fail = () => {
        clearTimeout(timer)
        reject(new Error('本机 DSH 会话桥未开启或不可达'))
      }
      ws.addEventListener('open', ok, {once: true})
      ws.addEventListener('error', fail, {once: true})
      ws.addEventListener('close', fail, {once: true})
    })

    const call = (method, params = {}, timeoutMs = 20_000) => new Promise((resolve, reject) => {
      if (disposed || ws.readyState !== 1) {
        return reject(new Error('DSH 会话桥连接未就绪'))
      }
      const id = ++seq
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`DSH 调用 ${method} 超时`))
      }, timeoutMs)
      timer.unref?.()
      pending.set(id, {
        timer,
        resolve: res => {
          if (!res.ok) {
            const code = String(res.e?.code || 'DSH_REJECTED')
            const msg = String(res.e?.msg || code)
            const err = new Error(`DSH 拒绝 ${method}（${code}）：${msg}`)
            err.dshCode = code
            return reject(err)
          }
          resolve(res.r)
        },
        reject
      })
      sendRaw({t: 'req', id, m: method, p: params})
    })

    const addEventListener = fn => {
      eventListeners.add(fn)
      return () => eventListeners.delete(fn)
    }

    const dispose = () => {
      if (disposed) return
      disposed = true
      this.activeSockets.delete(conn)
      eventListeners.clear()
      rejectAll('DSH 连接已关闭')
      try { ws.close() } catch {}
    }

    const conn = {ws, ready, call, addEventListener, dispose}
    this.activeSockets.add(conn)
    return conn
  }

  /**
   * Unpaired health probe: connects WITHOUT ?token= so pairedClients stays 0
   * and DeepSeek Harness desktop approval dialogs are NEVER claimed!
   */
  async probeStatus() {
    const creds = this._readCreds()
    const hasToken = Boolean(creds?.deviceToken && String(creds.deviceToken).trim())
    const conn = this._openSocket(null)
    try {
      await conn.ready(1500)
      const hello = await conn.call('hello', {proto: 1, cap: []}, 1500)
      const caps = Array.isArray(hello?.capabilities) ? hello.capabilities : []
      return {
        ready: hasToken,
        reachable: true,
        paired: hasToken,
        protocol: 'dsh-ws-v1',
        endpoint: `ws://${this.bridgeAddr}/ios/v1`,
        supports_session_create: caps.includes('agents.v1'),
        summary_zh: hasToken ? '已直连本机会话桥' : '会话桥在线（待配对）'
      }
    } catch {
      return {
        ready: false,
        reachable: false,
        paired: hasToken,
        protocol: 'dsh-ws-v1',
        endpoint: `ws://${this.bridgeAddr}/ios/v1`,
        supports_session_create: false,
        summary_zh: '未检测到运行中的 DSH 应用'
      }
    } finally {
      conn.dispose()
    }
  }

  async _connectPaired() {
    const creds = this._readCreds()
    const conn = this._openSocket(creds?.deviceToken || null)
    try {
      await conn.ready(6000)
      const hello = await conn.call('hello', {
        proto: 1,
        minor: 11,
        client: 'jarvis-hub/1.0',
        cap: DEFAULT_DSH_CAPABILITIES
      }, 6000)
      if (hello?.auth !== 'paired') {
        const res = await this.fetchImpl(`http://${this.bridgeAddr}/remote-bridge/pair/token`, {
          redirect: 'error',
          signal: AbortSignal.timeout(5000)
        })
        if (!res.ok) {
          throw new Error(`请在 DeepSeek Harness 远程桥开放配对（HTTP ${res.status}）`)
        }
        const {token} = await res.json()
        const {nonce} = await conn.call('pair.begin', {token}, 6000)
        const {privateJwk, devicePubKey, signature} = createDshPairChallenge(nonce)
        const fin = await conn.call('pair.finish', {devicePubKey, signature}, 6000)
        if (!fin?.deviceToken) {
          throw new Error('DSH 尚未发放设备令牌，请确认配对')
        }
        fs.mkdirSync(this.credDir, {recursive: true, mode: 0o700})
        const tmp = `${this.credFile}.${randomUUID()}`
        fs.writeFileSync(tmp, JSON.stringify({
          privateJwk,
          deviceToken: fin.deviceToken,
          deviceId: fin.deviceId,
          publicSpki: devicePubKey,
          pairedAt: new Date().toISOString()
        }), {flag: 'wx', mode: 0o600})
        fs.renameSync(tmp, this.credFile)
      }
      return conn
    } catch (err) {
      conn.dispose()
      throw err
    }
  }

  async runTurn({
    conversationId,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    if (signal?.aborted) {
      throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
    }
    const conn = await this._connectPaired()
    try {
      const existing = jarvisLedger?.getAgentSession(conversationId, 'dsh') || null
      let sessionId = existing?.native_session_id || null
      let hasExistingSession = Boolean(sessionId)
      let ephemeralParallelSession = false
      // UAT-05: avoid serial head-of-line blocking when another turn is already active on the same DSH session
      if (sessionId && this._busySessionIds.has(sessionId)) {
        sessionId = null
        hasExistingSession = false
        ephemeralParallelSession = true
      }

      const createFreshSession = async shortTitle => {
        // Strict Zod codec on session.create accepts ONLY { workspaceId?, cwd?, sessionId?, agentPreset? }
        const created = await conn.call('session.create', {cwd}, 15_000)
        const newId = String(created?.sessionId || '').trim()
        if (!newId) throw new Error('DSH 创建会话未返回 sessionId')
        if (!ephemeralParallelSession) {
          jarvisLedger?.upsertAgentSession({
            conversationId,
            targetAgent: 'dsh',
            protocol: 'dsh-ws-v1',
            nativeSessionId: newId,
            modelId: 'deepseek-harness',
            cwd
          })
        }
        const cleanTitle = `Jarvis · ${String(shortTitle || '对话').slice(0, 24)}`
        conn.call('session.rename', {sessionId: newId, title: cleanTitle}, 4000).catch(() => {})
        return newId
      }

      const executeOnSession = async (targetSessionId, payload) => {
        let replyText = ''
        let inputTokens = 0
        let outputTokens = 0
        let settled = false
        const requestId = `jarvis-${task?.task_id || randomUUID().slice(0, 10)}-${randomUUID().slice(0, 6)}`
        this._busySessionIds.add(targetSessionId)

        return await new Promise((resolve, reject) => {
          let stallTimer = null
          const finish = (fn, val) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (stallTimer) clearTimeout(stallTimer)
            this._busySessionIds.delete(targetSessionId)
            removeEvents()
            signal?.removeEventListener('abort', onAbort)
            fn(val)
          }

          const resetStallTimer = () => {
            if (stallTimer) clearTimeout(stallTimer)
            stallTimer = setTimeout(() => {
              conn.call('session.interrupt', {sessionId: targetSessionId}, 2000).catch(() => {})
              finish(reject, Object.assign(new Error(`DSH 响应停滞超时（>${Math.round(this.stallTimeoutMs / 1000)}s 无进展），已触发换路`), {code: 'CHAT_TIMEOUT'}))
            }, this.stallTimeoutMs)
            stallTimer.unref?.()
          }

          const timer = setTimeout(() => {
            conn.call('session.interrupt', {sessionId: targetSessionId}, 2000).catch(() => {})
            finish(reject, Object.assign(new Error('DSH 回复等待超时'), {code: 'CHAT_TIMEOUT'}))
          }, this.turnTimeoutMs)
          timer.unref?.()
          resetStallTimer()

          const onAbort = () => {
            conn.call('session.interrupt', {sessionId: targetSessionId}, 2000).catch(() => {})
            finish(reject, Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
          }
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, {once: true})

          const removeEvents = conn.addEventListener(frame => {
            if (frame.m === 'approval.request' && frame.p?.sessionId === targetSessionId) {
              // V2-P0-02 / JBUG-16: NEVER auto-approve unconfirmed tool actions via blind 'allowed-once'!
              conn.call('approval.resolve', {id: frame.p.id, decision: 'rejected'}, 5000).catch(() => {})
              return
            }
            if (frame.m !== 'session.delta' || frame.p?.sessionId !== targetSessionId) return
            resetStallTimer()
            const p = frame.p
            if (p.kind === 'user-message') {
              return
            }
            if (p.kind === 'reasoning') {
              onDelta?.(replyText, {stepText: 'DSH 正在深度思考…'})
            } else if (p.kind === 'tool-call') {
              const toolLabel = String(p.name || '执行操作').slice(0, 32)
              onDelta?.(replyText, {stepText: `DSH 正在调用工具：${toolLabel}…`})
            } else if (p.kind === 'tool-result') {
              onDelta?.(replyText, {stepText: 'DSH 已完成工具执行，正在整理回复…'})
            } else if (p.kind === 'text') {
              replyText += p.text ?? ''
              onDelta?.(replyText, {stepText: 'DSH 正在回复…'})
            } else if (p.kind === 'usage' && p.usage) {
              inputTokens = Number(p.usage.inputTokens || inputTokens)
              outputTokens = Number(p.usage.outputTokens || outputTokens)
            } else if (p.kind === 'turn-end') {
              if (p.reason === 'completed' || replyText.trim()) {
                if (!replyText.trim()) {
                  finish(reject, new Error('DSH 回合已结束但未返回正文内容'))
                } else {
                  finish(resolve, {
                    text: replyText.trim(),
                    usage: {input_tokens: inputTokens, output_tokens: outputTokens},
                    sessionId: targetSessionId,
                    model: 'deepseek-harness'
                  })
                }
              } else {
                finish(reject, new Error(`DSH 回合未正常完成（${p.reason || 'unknown'}）`))
              }
            }
          })

          const promptParams = {
            sessionId: targetSessionId,
            text: payload.promptText,
            requestId,
            ...(payload.imageAttachments.length > 0 ? {attachments: payload.imageAttachments} : {})
          }
          onDelta?.('', {stepText: '已连接 DSH 会话，正在思考…'})
          conn.call('session.prompt', promptParams, 20_000).catch(err => {
            finish(reject, err)
          })
        })
      }

      if (!sessionId) {
        const cleanQ = stripDirectivePrefix(task?.original_prompt || '')
        sessionId = await createFreshSession(cleanQ)
        hasExistingSession = false
      }

      let payload = buildNativeTurnPayload({
        task,
        targetAgent: 'dsh',
        hasExistingNativeSession: hasExistingSession,
        sessionUpdatedAtIso: existing?.updated_at || null,
        jarvisLedger,
        memoryBlock,
        includeSystemPrompt: false
      })

      try {
        const res = await executeOnSession(sessionId, payload)
        jarvisLedger?.upsertAgentSession({
          conversationId,
          targetAgent: 'dsh',
          protocol: 'dsh-ws-v1',
          nativeSessionId: sessionId,
          modelId: 'deepseek-harness',
          cwd
        })
        return res
      } catch (err) {
        const code = String(err?.dshCode || '')
        const msg = String(err?.message || '')
        const isStaleSession = hasExistingSession && (/unknown-session|not-found/i.test(code) || /unknown-session|not-found/i.test(msg))
        if (!isStaleSession || signal?.aborted || err?.code === 'USER_CANCELLED') throw err

        jarvisLedger?.deleteAgentSession(conversationId, 'dsh')
        sessionId = await createFreshSession(payload.cleanQuestion)
        payload = buildNativeTurnPayload({
          task,
          targetAgent: 'dsh',
          hasExistingNativeSession: false,
          sessionUpdatedAtIso: null,
          jarvisLedger,
          memoryBlock,
          includeSystemPrompt: false
        })
        const res = await executeOnSession(sessionId, payload)
        jarvisLedger?.upsertAgentSession({
          conversationId,
          targetAgent: 'dsh',
          protocol: 'dsh-ws-v1',
          nativeSessionId: sessionId,
          modelId: 'deepseek-harness',
          cwd
        })
        return res
      }
    } finally {
      // ALWAYS close paired socket after turn so DeepSeek Harness desktop UI approvals are never hijacked!
      conn.dispose()
    }
  }

  close() {
    for (const sock of [...this.activeSockets]) {
      sock.dispose()
    }
    this.activeSockets.clear()
  }
}

export class CodexAppServerBridge {
  constructor({
    executable = null,
    spawnArgs = null,
    turnTimeoutMs = 240_000
  } = {}) {
    this.explicitExecutable = executable
    this.spawnArgs = spawnArgs
    this.turnTimeoutMs = turnTimeoutMs
    this.loadedThreads = new Set()
    this.threadModels = new Map()
    this.daemon = new JsonRpcStdioDaemon({
      name: 'Codex app-server',
      resolveCommand: () => {
        const bin = resolveCodexBinary(this.explicitExecutable)
        if (!bin) return null
        return {command: bin, args: this.spawnArgs || ['app-server']}
      },
      initMethod: 'initialize',
      initParams: {
        clientInfo: {name: 'jarvis-hub', title: 'Jarvis Hub', version: '1.0.0'},
        capabilities: {}
      },
      initTimeoutMs: 15_000,
      onInitialized: async daemon => {
        daemon.notify('initialized', {})
      },
      onServerRequest: (msg, reply) => {
        if (/approval/i.test(msg.method)) {
          reply({decision: 'decline'})
        } else {
          reply(null, {code: -32601, message: 'Unsupported request in headless Jarvis bridge'})
        }
      },
      onExit: () => {
        this.loadedThreads.clear()
        this.threadModels.clear()
      }
    })
  }

  async warmup() {
    const bin = resolveCodexBinary(this.explicitExecutable)
    if (!bin) return false
    try {
      await this.daemon.ensureReady()
      return true
    } catch {
      return false
    }
  }

  async probeStatus() {
    const bin = resolveCodexBinary(this.explicitExecutable)
    if (!bin) {
      return {
        ready: false,
        warm: false,
        protocol: 'codex-app-server-v2',
        summary_zh: '未检测到本机 Codex 服务'
      }
    }
    // Lazy Deep-Lane: do NOT spawn a 16MB codex app-server child just for status checks!
    const running = this.daemon.isRunning()
    return {
      ready: true,
      warm: running,
      protocol: 'codex-app-server-v2',
      summary_zh: running ? '常驻会话服务已就绪' : '常驻会话服务已就绪（按需启动）'
    }
  }

  async runTurn({
    conversationId,
    targetAgent = 'codex',
    preferredModel = null,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    if (signal?.aborted) {
      throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
    }
    await this.daemon.ensureReady()

    const rawPref = typeof preferredModel === 'string' ? preferredModel.trim() : ''
    const barePrefModel = rawPref && rawPref.toLowerCase() !== 'auto'
      ? rawPref.replace(/^(?:codex|auto)\//i, '')
      : null

    const sessionKey = targetAgent === 'codex-readonly' ? 'codex-readonly' : 'codex'
    const sandbox = targetAgent === 'codex-readonly' ? 'read-only' : 'workspace-write'
    const existing = jarvisLedger?.getAgentSession(conversationId, sessionKey) || null
    let threadId = existing?.native_session_id || null
    let modelId = barePrefModel || existing?.model_id || this.threadModels.get(threadId) || 'gpt-6.2-sol'
    let hasExistingSession = Boolean(threadId)

    const startFreshThread = async () => {
      const res = await this.daemon.call('thread/start', {
        cwd,
        approvalPolicy: 'on-request',
        sandbox,
        ...(barePrefModel ? {model: barePrefModel} : {}),
        developerInstructions: JARVIS_CHAT_SYSTEM_PROMPT
      }, {timeoutMs: 20_000, signal})
      const newId = String(res?.thread?.id || res?.threadId || '').trim()
      if (!newId) throw new Error('Codex 创建线程未返回 thread.id')
      const resolvedModel = String(barePrefModel || res?.model || 'gpt-6.2-sol')
      this.loadedThreads.add(newId)
      this.threadModels.set(newId, resolvedModel)
      jarvisLedger?.upsertAgentSession({
        conversationId,
        targetAgent: sessionKey,
        protocol: 'codex-app-server-v2',
        nativeSessionId: newId,
        modelId: resolvedModel,
        cwd
      })
      return {id: newId, model: resolvedModel}
    }

    if (threadId && !this.loadedThreads.has(threadId)) {
      try {
        const resumed = await this.daemon.call('thread/resume', {
          threadId,
          excludeTurns: true,
          approvalPolicy: 'on-request',
          ...(barePrefModel ? {model: barePrefModel} : {})
        }, {timeoutMs: 15_000, signal})
        this.loadedThreads.add(threadId)
        if (barePrefModel) {
          modelId = barePrefModel
          this.threadModels.set(threadId, modelId)
        } else if (resumed?.model) {
          modelId = String(resumed.model)
          this.threadModels.set(threadId, modelId)
        }
      } catch {
        jarvisLedger?.deleteAgentSession(conversationId, sessionKey)
        threadId = null
        hasExistingSession = false
      }
    } else if (threadId && barePrefModel) {
      modelId = barePrefModel
      this.threadModels.set(threadId, barePrefModel)
    }

    if (!threadId) {
      const fresh = await startFreshThread()
      threadId = fresh.id
      modelId = fresh.model
      hasExistingSession = false
    }

    const payload = buildNativeTurnPayload({
      task,
      targetAgent: sessionKey,
      hasExistingNativeSession: hasExistingSession,
      sessionUpdatedAtIso: existing?.updated_at || null,
      jarvisLedger,
      memoryBlock,
      includeSystemPrompt: false
    })

    const input = [
      {type: 'text', text: payload.promptText, text_elements: []},
      ...payload.localImagePaths.map(imgPath => ({type: 'localImage', path: imgPath}))
    ]

    let activeTurnId = null
    const itemOrder = []
    const itemTexts = new Map()
    let inputTokens = 0
    let outputTokens = 0
    let settled = false

    const renderAccumulatedText = () => {
      const parts = []
      for (const id of itemOrder) {
        const t = itemTexts.get(id)
        if (t) parts.push(t)
      }
      return parts.join('\n\n')
    }

    const stepLabelForItemType = type => {
      switch (type) {
        case 'reasoning': return 'Codex 正在推理分析…'
        case 'commandExecution': return 'Codex 正在执行命令…'
        case 'fileChange': return 'Codex 正在编辑文件…'
        case 'webSearch': return 'Codex 正在检索信息…'
        case 'mcpToolCall':
        case 'dynamicToolCall': return 'Codex 正在调用工具…'
        case 'plan': return 'Codex 正在规划步骤…'
        default: return 'Codex 正在处理…'
      }
    }

    const result = await new Promise((resolve, reject) => {
      const finish = (fn, val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        removeListener()
        signal?.removeEventListener('abort', onAbort)
        fn(val)
      }

      const timer = setTimeout(() => {
        if (activeTurnId) {
          this.daemon.call('turn/interrupt', {threadId, turnId: activeTurnId}, {timeoutMs: 3000}).catch(() => {})
        }
        finish(reject, Object.assign(new Error('Codex 回复等待超时'), {code: 'CHAT_TIMEOUT'}))
      }, this.turnTimeoutMs)
      timer.unref?.()

      const onAbort = () => {
        if (activeTurnId) {
          this.daemon.call('turn/interrupt', {threadId, turnId: activeTurnId}, {timeoutMs: 3000}).catch(() => {})
        }
        finish(reject, Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, {once: true})

      const removeListener = this.daemon.addNotificationListener(msg => {
        const p = msg.params || {}
        const notifThread = p.threadId || p.thread?.id
        if (notifThread && notifThread !== threadId) return
        const notifTurn = p.turnId || p.turn?.id
        if (activeTurnId && notifTurn && notifTurn !== activeTurnId) return

        if (msg.method === 'item/agentMessage/delta') {
          const itemId = String(p.itemId || 'default')
          if (!itemTexts.has(itemId)) {
            itemOrder.push(itemId)
            itemTexts.set(itemId, '')
          }
          itemTexts.set(itemId, itemTexts.get(itemId) + String(p.delta || ''))
          onDelta?.(renderAccumulatedText(), {stepText: 'Codex 正在回复…'})
          return
        }

        if (msg.method === 'item/started' && p.item?.type) {
          if (p.item.type !== 'userMessage' && p.item.type !== 'agentMessage') {
            onDelta?.(renderAccumulatedText(), {stepText: stepLabelForItemType(p.item.type)})
          }
          return
        }

        if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
          const itemId = String(p.item.id || 'default')
          const text = typeof p.item.text === 'string'
            ? p.item.text
            : (Array.isArray(p.item.content) ? p.item.content.map(c => c?.text || '').join('') : '')
          if (text) {
            if (!itemTexts.has(itemId)) itemOrder.push(itemId)
            itemTexts.set(itemId, text)
            onDelta?.(renderAccumulatedText(), {stepText: 'Codex 正在回复…'})
          }
          return
        }

        if (msg.method === 'thread/tokenUsage/updated') {
          const usageObj = p.tokenUsage?.last || p.tokenUsage?.total || p.usage || null
          if (usageObj) {
            inputTokens = Number(usageObj.inputTokens ?? usageObj.input_tokens ?? inputTokens) || inputTokens
            outputTokens = Number(usageObj.outputTokens ?? usageObj.output_tokens ?? outputTokens) || outputTokens
          }
          return
        }

        if (msg.method === 'turn/completed') {
          const status = p.turn?.status || 'completed'
          if (status === 'interrupted') {
            finish(reject, Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
            return
          }
          if (status === 'failed') {
            finish(reject, new Error(p.turn?.error?.message || 'Codex 会话执行失败'))
            return
          }
          // Capture final assistant text from turn.items if no delta was emitted
          if (Array.isArray(p.turn?.items)) {
            for (const item of p.turn.items) {
              if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text) {
                const itemId = String(item.id || `item-${itemOrder.length}`)
                if (!itemTexts.has(itemId)) itemOrder.push(itemId)
                itemTexts.set(itemId, item.text)
              }
            }
          }
          const finalText = renderAccumulatedText().trim()
          if (!finalText) {
            finish(reject, new Error('Codex 回合已完成但未返回正文内容'))
          } else {
            finish(resolve, {
              text: finalText,
              usage: {input_tokens: inputTokens, output_tokens: outputTokens},
              sessionId: threadId,
              model: modelId
            })
          }
        }
      })

      onDelta?.('', {stepText: '已连接 Codex 会话，正在思考…'})
      const turnStartParams = {
        threadId,
        input,
        ...(barePrefModel ? {model: barePrefModel} : {})
      }
      this.daemon.call('turn/start', turnStartParams, {timeoutMs: 30_000, signal}).then(res => {
        activeTurnId = res?.turn?.id || null
        if (settled && activeTurnId) {
          this.daemon.call('turn/interrupt', {threadId, turnId: activeTurnId}, {timeoutMs: 3000}).catch(() => {})
          return
        }
        if (res?.turn?.status === 'completed') {
          const finalText = renderAccumulatedText().trim()
          if (finalText) {
            finish(resolve, {
              text: finalText,
              usage: {input_tokens: inputTokens, output_tokens: outputTokens},
              sessionId: threadId,
              model: modelId
            })
          }
        }
      }, err => {
        finish(reject, err)
      })
    })

    jarvisLedger?.upsertAgentSession({
      conversationId,
      targetAgent: sessionKey,
      protocol: 'codex-app-server-v2',
      nativeSessionId: threadId,
      modelId: result.model || modelId,
      cwd
    })
    return result
  }

  close() {
    this.loadedThreads.clear()
    this.threadModels.clear()
    this.daemon.close()
  }
}

export class AntigravityAcpBridge {
  constructor({
    executable = null,
    spawnArgs = null,
    proxy = undefined,
    turnTimeoutMs = 240_000
  } = {}) {
    this.explicitExecutable = executable
    this.spawnArgs = spawnArgs
    this.proxy = proxy
    this.turnTimeoutMs = turnTimeoutMs
    this.tmpDir = null
    this.warmed = false
    this.warmupPromise = null
    this.availableModels = []
    this.activeSessions = new Set()
    this.sessionModels = new Map()
    this.sessionLocks = new Map()

    this.daemon = new JsonRpcStdioDaemon({
      name: 'Antigravity ACP',
      resolveCommand: () => {
        const bin = resolveAgyExecutable(this.explicitExecutable)
        if (!bin) return null
        return {command: bin, args: this.spawnArgs || ['acp']}
      },
      buildEnv: () => {
        if (!this.tmpDir) {
          this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-acp-'))
        }
        const nodeBinDir = path.dirname(process.execPath)
        return buildNoBrowserAgyEnv({
          homeDir: os.homedir(),
          tmpDir: this.tmpDir,
          pathEntries: [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
          proxy: this.proxy
        })
      },
      initMethod: 'initialize',
      initParams: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {name: 'jarvis-hub', version: '1.0.0'}
      },
      initTimeoutMs: 20_000,
      onInitialized: async daemon => {
        daemon.notify('notifications/initialized', {})
      },
      onServerRequest: (msg, reply) => {
        reply(null, {code: -32601, message: 'Unsupported client request in headless ACP bridge'})
      },
      onExit: () => {
        this.warmed = false
        this.warmupPromise = null
        this.activeSessions.clear()
        this.sessionModels.clear()
      }
    })
  }

  async warmup() {
    if (this.warmed && this.daemon.isRunning()) return true
    if (this.warmupPromise) return this.warmupPromise
    const bin = resolveAgyExecutable(this.explicitExecutable)
    if (!bin) return false
    this.warmupPromise = (async () => {
      try {
        await this.daemon.ensureReady()
        const realTmp = fs.realpathSync(os.tmpdir())
        const res = await this.daemon.call('session/new', {cwd: realTmp, mcpServers: []}, {timeoutMs: 25_000})
        if (Array.isArray(res?.models?.availableModels)) {
          this.availableModels = res.models.availableModels
        }
        if (res?.sessionId) {
          this.daemon.call('session/close', {sessionId: res.sessionId}, {timeoutMs: 5000}).catch(() => {})
        }
        this.warmed = true
        return true
      } catch {
        this.warmed = false
        return false
      } finally {
        this.warmupPromise = null
      }
    })()
    return this.warmupPromise
  }

  _selectModelId(targetAgent, preferredModel = null) {
    const available = this.availableModels.map(m => m?.modelId).filter(Boolean)
    const rawPref = String(preferredModel || '').trim()
    const pref = rawPref && rawPref.toLowerCase() !== 'auto'
      ? rawPref.replace(/^(?:antigravity|auto)\//i, '')
      : ''
    if (pref) {
      if (available.length === 0 || available.includes(pref)) return pref
      const variant = available.find(m => m === `${pref}-high` || m === `${pref}-medium` || m.startsWith(`${pref}-`))
      if (variant) return variant
    }

    if (targetAgent === 'claude') {
      const defaults = ['claude-sonnet-5-5-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-medium']
      for (const m of defaults) {
        if (available.length === 0 || available.includes(m)) return m
      }
      const anyClaude = available.find(m => /claude/i.test(m))
      return anyClaude || 'claude-sonnet-5-5-high'
    }

    const defaults = ['gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-hydrogen-high']
    for (const m of defaults) {
      if (available.length === 0 || available.includes(m)) return m
    }
    const anyGemini = available.find(m => /gemini/i.test(m))
    return anyGemini || 'gemini-4-neon-high'
  }

  async probeStatus() {
    const bin = resolveAgyExecutable(this.explicitExecutable)
    if (!bin) {
      return {
        ready: false,
        warm: false,
        protocol: 'antigravity-acp-v1',
        available_models: [],
        summary_zh: '未检测到本机 Antigravity 服务'
      }
    }
    // Lazy Deep-Lane: do NOT spawn a 65MB agy acp child just for status checks!
    const running = this.daemon.isRunning()
    return {
      ready: true,
      warm: running && this.warmed,
      protocol: 'antigravity-acp-v1',
      available_models: this.availableModels.map(m => m?.modelId).filter(Boolean).slice(0, 12),
      summary_zh: running && this.warmed ? '常驻会话已预热就绪' : '常驻会话已就绪（按需启动）'
    }
  }

  async runTurn({
    conversationId,
    targetAgent = 'gemini',
    preferredModel = null,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    if (signal?.aborted) {
      throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
    }
    const agentKey = targetAgent === 'claude' ? 'claude' : 'gemini'
    const label = agentKey === 'claude' ? 'Claude' : 'Gemini'

    const lockKey = `${conversationId}::${agentKey}`
    const prev = this.sessionLocks.get(lockKey) || Promise.resolve()
    let releaseLock
    const nextLock = new Promise(r => { releaseLock = r })
    const chained = prev.catch(() => {}).then(() => nextLock)
    this.sessionLocks.set(lockKey, chained)

    try {
      await new Promise((resolveWait, rejectWait) => {
        if (signal?.aborted) {
          rejectWait(Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
          return
        }
        let settledWait = false
        const lockTimer = setTimeout(() => {
          if (settledWait) return
          settledWait = true
          signal?.removeEventListener('abort', onWaitAbort)
          resolveWait()
        }, 30_000)
        lockTimer.unref?.()
        const onWaitAbort = () => {
          if (settledWait) return
          settledWait = true
          clearTimeout(lockTimer)
          rejectWait(Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'}))
        }
        signal?.addEventListener('abort', onWaitAbort, {once: true})
        prev.catch(() => {}).finally(() => {
          if (settledWait) return
          settledWait = true
          clearTimeout(lockTimer)
          signal?.removeEventListener('abort', onWaitAbort)
          resolveWait()
        })
      })

      await this.daemon.ensureReady()
      const realCwd = fs.existsSync(cwd) ? fs.realpathSync(cwd) : fs.realpathSync(os.tmpdir())
      const existing = jarvisLedger?.getAgentSession(conversationId, agentKey) || null
      let sessionId = existing?.native_session_id || null
      let hasExistingSession = Boolean(sessionId)

      const openNewSession = async () => {
        const res = await this.daemon.call('session/new', {cwd: realCwd, mcpServers: []}, {timeoutMs: 30_000, signal})
        const newId = String(res?.sessionId || '').trim()
        if (!newId) throw new Error('Antigravity ACP 创建会话未返回 sessionId')
        if (Array.isArray(res?.models?.availableModels)) {
          this.availableModels = res.models.availableModels
        }
        this.warmed = true
        this.activeSessions.add(newId)
        if (res?.models?.currentModelId) {
          this.sessionModels.set(newId, String(res.models.currentModelId))
        }
        return newId
      }

      if (sessionId && !this.activeSessions.has(sessionId)) {
        try {
          const loaded = await this.daemon.call('session/load', {
            sessionId,
            cwd: realCwd,
            mcpServers: []
          }, {timeoutMs: 20_000, signal})
          if (Array.isArray(loaded?.models?.availableModels)) {
            this.availableModels = loaded.models.availableModels
          }
          this.warmed = true
          this.activeSessions.add(sessionId)
          if (loaded?.models?.currentModelId) {
            this.sessionModels.set(sessionId, String(loaded.models.currentModelId))
          }
        } catch {
          jarvisLedger?.deleteAgentSession(conversationId, agentKey)
          sessionId = null
          hasExistingSession = false
        }
      }

      if (!sessionId) {
        sessionId = await openNewSession()
        hasExistingSession = false
      }

      const desiredModel = this._selectModelId(agentKey, preferredModel)
      if (desiredModel && this.sessionModels.get(sessionId) !== desiredModel) {
        try {
          await this.daemon.call('session/set_model', {sessionId, modelId: desiredModel}, {timeoutMs: 10_000, signal})
          this.sessionModels.set(sessionId, desiredModel)
        } catch {
          // Keep current session model if explicit model id is unavailable
        }
      }
      const effectiveModel = this.sessionModels.get(sessionId) || desiredModel

      jarvisLedger?.upsertAgentSession({
        conversationId,
        targetAgent: agentKey,
        protocol: 'antigravity-acp-v1',
        nativeSessionId: sessionId,
        modelId: effectiveModel,
        cwd: realCwd
      })

      const payload = buildNativeTurnPayload({
        task,
        targetAgent: agentKey,
        hasExistingNativeSession: hasExistingSession,
        sessionUpdatedAtIso: existing?.updated_at || null,
        jarvisLedger,
        memoryBlock,
        includeSystemPrompt: !hasExistingSession
      })

      const promptBlocks = [
        {type: 'text', text: payload.promptText},
        ...payload.imageAttachments.map(img => ({
          type: 'image',
          mimeType: img.mediaType,
          data: img.data
        }))
      ]

      let replyText = ''
      const onAbort = () => {
        try {
          this.daemon.notify('session/cancel', {sessionId})
        } catch {}
      }
      signal?.addEventListener('abort', onAbort, {once: true})

      const removeListener = this.daemon.addNotificationListener(msg => {
        if (msg.method !== 'session/update') return
        if (msg.params?.sessionId !== sessionId) return
        const u = msg.params?.update
        if (!u || typeof u !== 'object') return

        if (u.sessionUpdate === 'agent_message_chunk') {
          if (u.content?.type === 'text' && typeof u.content.text === 'string' && u.content.text) {
            replyText += u.content.text
            onDelta?.(replyText, {stepText: `${label} 正在回复…`})
          }
        } else if (u.sessionUpdate === 'agent_thought_chunk') {
          onDelta?.(replyText, {stepText: `${label} 正在思考…`})
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          const title = String(u.title || u.kind || '执行操作').slice(0, 36)
          onDelta?.(replyText, {stepText: `${label} 正在执行工具：${title}…`})
        }
      })

      try {
        onDelta?.('', {stepText: `已连接 ${label} 会话，正在思考…`})
        const res = await this.daemon.call('session/prompt', {
          sessionId,
          prompt: promptBlocks
        }, {timeoutMs: this.turnTimeoutMs, signal})

        const finalText = replyText.trim()
        if (!finalText) {
          throw new Error(`${label} 会话未返回正文内容`)
        }
        const usage = {
          input_tokens: Number(res?.usage?.inputTokens ?? res?.usage?.input_tokens ?? 0) || 0,
          output_tokens: Number(res?.usage?.outputTokens ?? res?.usage?.output_tokens ?? 0) || 0
        }
        jarvisLedger?.upsertAgentSession({
          conversationId,
          targetAgent: agentKey,
          protocol: 'antigravity-acp-v1',
          nativeSessionId: sessionId,
          modelId: effectiveModel,
          cwd: realCwd
        })
        return {
          text: finalText,
          usage,
          sessionId,
          model: effectiveModel
        }
      } finally {
        removeListener()
        signal?.removeEventListener('abort', onAbort)
      }
    } finally {
      releaseLock()
      if (this.sessionLocks.get(lockKey) === chained) {
        this.sessionLocks.delete(lockKey)
      }
    }
  }

  close() {
    this.activeSessions.clear()
    this.sessionModels.clear()
    this.warmed = false
    this.warmupPromise = null
    this.daemon.close()
    if (this.tmpDir) {
      try { fs.rmSync(this.tmpDir, {recursive: true, force: true}) } catch {}
      this.tmpDir = null
    }
  }
}

function killProcessGroupCleanly(child, graceMs = 300) {
  if (!child || child.exitCode !== null) return
  const pid = child.pid
  try { child.stdin?.end() } catch {}
  if (pid) {
    try { process.kill(-pid, 'SIGTERM') } catch {
      try { child.kill('SIGTERM') } catch {}
    }
  } else {
    try { child.kill('SIGTERM') } catch {}
  }
  const killer = setTimeout(() => {
    if (child.exitCode === null) {
      if (pid) {
        try { process.kill(-pid, 'SIGKILL') } catch {
          try { child.kill('SIGKILL') } catch {}
        }
      } else {
        try { child.kill('SIGKILL') } catch {}
      }
    }
  }, Math.max(20, graceMs))
  killer.unref?.()
}

function sanitizeHarnessStderr(rawStderr) {
  const lines = String(rawStderr || '')
    .replace(/\x1b\[[0-9;]*[a-z]/gi, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l =>
      l &&
      !/^(?:\(node:\d+\)\s+)?ExperimentalWarning:/i.test(l) &&
      !/^\(Use `node --trace-warnings/i.test(l) &&
      !/^Debugger attached\./i.test(l) &&
      !/^dsh:\s*reasoning:/i.test(l)
    )
  return lines.slice(-6).join(' | ').slice(0, 320)
}

/**
 * Runs a non-interactive CLI Harness in an isolated process group (`detached: true`, `shell: false`)
 * with strict timeout guards and guaranteed process-group cleanup (`0` zombie child processes).
 */
export async function runManagedCliHarnessProcess({
  name,
  launchSpec,
  args = [],
  cwd = os.tmpdir(),
  env = null,
  stdinText = null,
  signal = null,
  timeoutMs = 150_000,
  idleTimeoutMs = 90_000,
  activeChildrenSet = null,
  onStdoutLine = null
}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
  }
  if (!launchSpec?.command) {
    throw Object.assign(new Error(`未找到 ${name} 可执行程序`), {code: 'NATIVE_AGENT_BIN_MISSING'})
  }

  const safeCwd = cwd && fs.existsSync(cwd) ? cwd : os.tmpdir()
  const finalArgs = [...(launchSpec.preArgs || []), ...args]
  const child = spawn(launchSpec.command, finalArgs, {
    cwd: safeCwd,
    env: env || buildAugmentedEnv(),
    detached: true,
    shell: false,
    stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
  })
  activeChildrenSet?.add(child)

  let timedOutReason = null
  const safeMaxMs = Math.max(100, Number(timeoutMs) || 150_000)
  const safeIdleMs = Math.max(80, Number(idleTimeoutMs) || 90_000)

  const maxTimer = setTimeout(() => {
    timedOutReason = 'max_timeout'
    killProcessGroupCleanly(child, 50)
  }, safeMaxMs)
  maxTimer.unref?.()

  let idleTimer = null
  const touchIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timedOutReason = 'idle_timeout'
      killProcessGroupCleanly(child, 50)
    }, safeIdleMs)
    idleTimer.unref?.()
  }
  touchIdle()

  const onAbort = () => {
    killProcessGroupCleanly(child, 50)
  }
  signal?.addEventListener('abort', onAbort, {once: true})

  const stdoutChunks = []
  const stderrChunks = []
  let stdoutBytes = 0
  let stderrBytes = 0

  child.stdout?.on('data', chunk => {
    touchIdle()
    stdoutBytes += chunk.length
    if (stdoutBytes <= 8 * 1024 * 1024) stdoutChunks.push(chunk)
  })
  child.stderr?.on('data', chunk => {
    touchIdle()
    stderrBytes += chunk.length
    if (stderrBytes <= 512 * 1024) stderrChunks.push(chunk)
  })

  const rl = child.stdout ? createInterface({input: child.stdout, crlfDelay: Infinity}) : null
  if (rl && typeof onStdoutLine === 'function') {
    rl.on('line', line => {
      try { onStdoutLine(line) } catch {}
    })
  }

  if (stdinText !== null && child.stdin) {
    try {
      child.stdin.on('error', () => {})
      child.stdin.write(String(stdinText), 'utf8')
      child.stdin.end()
    } catch {}
  }

  let exitCode = null
  let exitSignal = null
  try {
    const outcome = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, sig) => resolve({code, sig}))
    })
    exitCode = outcome.code
    exitSignal = outcome.sig
  } finally {
    clearTimeout(maxTimer)
    if (idleTimer) clearTimeout(idleTimer)
    try { rl?.close() } catch {}
    signal?.removeEventListener('abort', onAbort)
    activeChildrenSet?.delete(child)
    killProcessGroupCleanly(child, 50)
  }

  if (signal?.aborted) {
    throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
  }
  if (timedOutReason) {
    throw Object.assign(
      new Error(`${name} 执行超时（${timedOutReason === 'idle_timeout' ? '空闲无响应' : '超过总时限'}）`),
      {code: 'HARNESS_EXEC_TIMEOUT', reason: timedOutReason}
    )
  }

  const stdout = Buffer.concat(stdoutChunks).toString('utf8')
  const stderr = Buffer.concat(stderrChunks).toString('utf8')
  const stderrSnippet = sanitizeHarnessStderr(stderr)

  if (exitSignal === 'SIGKILL' || exitSignal === 'SIGTERM') {
    throw Object.assign(
      new Error(`${name} 进程被系统终止（${exitSignal}）${stderrSnippet ? `：${stderrSnippet}` : ''}`),
      {code: 'HARNESS_PROCESS_KILLED', signal: exitSignal, exitCode, stderrSnippet}
    )
  }

  return {
    exitCode: exitCode ?? 0,
    exitSignal,
    stdout,
    stderr,
    stderrSnippet
  }
}

export class DshHeadlessCliBridge {
  constructor({
    executable = null,
    homeDir = os.homedir(),
    turnTimeoutMs = 180_000,
    idleTimeoutMs = 90_000
  } = {}) {
    this.explicitExecutable = executable
    this.homeDir = homeDir
    this.turnTimeoutMs = turnTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs
    this.activeChildren = new Set()
  }

  async probeStatus() {
    const spec = resolveDshExecutable(this.explicitExecutable, {homeDir: this.homeDir})
    if (!spec) {
      return {
        ready: false,
        protocol: 'dsh-headless-json-v1',
        summary_zh: '未检测到本机 DSH CLI'
      }
    }
    return {
      ready: true,
      protocol: 'dsh-headless-json-v1',
      executable: spec.binaryPath,
      summary_zh: 'DSH Headless CLI 就绪'
    }
  }

  async runTurn({
    conversationId,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    const spec = resolveDshExecutable(this.explicitExecutable, {homeDir: this.homeDir})
    if (!spec) {
      throw Object.assign(new Error('未检测到本机 DSH CLI（~/.local/bin/dsh）'), {code: 'NATIVE_AGENT_BIN_MISSING'})
    }
    const existing = jarvisLedger?.getAgentSession(conversationId, 'dsh-headless') || null
    const existingSessionId = existing?.native_session_id || null

    const executeOnce = async sessionIdToResume => {
      const payload = buildNativeTurnPayload({
        task,
        targetAgent: 'dsh-headless',
        hasExistingNativeSession: Boolean(sessionIdToResume),
        sessionUpdatedAtIso: existing?.updated_at || null,
        jarvisLedger,
        memoryBlock,
        includeSystemPrompt: !sessionIdToResume
      })

      let detectedSessionId = sessionIdToResume || null
      let accText = ''
      let finalText = ''
      let streamErr = null
      let inputTokens = 0
      let outputTokens = 0
      let cachedTokens = 0

      const args = [
        '--profile', 'headless',
        '--json',
        ...(sessionIdToResume ? ['--session-id', sessionIdToResume] : []),
        '-'
      ]

      onDelta?.('', {stepText: '正在调度 DSH Headless 执行任务…'})
      const proc = await runManagedCliHarnessProcess({
        name: 'DSH Headless',
        launchSpec: spec,
        args,
        cwd,
        env: buildAugmentedEnv({}, {homeDir: this.homeDir}),
        stdinText: payload.promptText,
        signal,
        timeoutMs: this.turnTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        activeChildrenSet: this.activeChildren,
        onStdoutLine: rawLine => {
          const line = String(rawLine || '').trim()
          if (!line.startsWith('{')) return
          let ev
          try { ev = JSON.parse(line) } catch { return }
          if (ev.type === 'session' && ev.sessionId) {
            detectedSessionId = String(ev.sessionId)
          } else if (ev.type === 'thinking') {
            onDelta?.(accText, {stepText: 'DSH 正在深度思考…'})
          } else if (ev.type === 'tool_call') {
            const toolLabel = String(ev.tool || ev.name || '执行工具').slice(0, 32)
            onDelta?.(accText, {stepText: `DSH 正在调用工具：${toolLabel}…`})
          } else if (ev.type === 'tool_result') {
            onDelta?.(accText, {stepText: 'DSH 工具执行完成，正在整理结果…'})
          } else if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
            accText = ev.text
            onDelta?.(accText, {stepText: 'DSH 正在生成汇报…'})
          } else if (ev.type === 'status' && ev.phase === 'step_end' && ev.usage) {
            inputTokens += Number(ev.usage.inputTokens || 0)
            outputTokens += Number(ev.usage.outputTokens || 0)
            cachedTokens += Number(ev.usage.cacheReadTokens || 0)
          } else if (ev.type === 'final' && typeof ev.text === 'string') {
            finalText = ev.text
          } else if (ev.type === 'error' && ev.message) {
            streamErr = String(ev.message)
          }
        }
      })

      const resolvedText = (finalText || accText).trim()
      if (streamErr && !resolvedText) {
        throw Object.assign(new Error(`DSH Headless 执行失败：${streamErr}`), {
          code: /does not exist|cannot be adopted|recorded in/i.test(streamErr) ? 'DSH_STALE_SESSION' : 'HARNESS_EXEC_FAILED'
        })
      }
      if (proc.exitCode !== 0 && !resolvedText) {
        throw Object.assign(
          new Error(`DSH Headless 非零退出（code=${proc.exitCode}）${proc.stderrSnippet ? `：${proc.stderrSnippet}` : ''}`),
          {code: 'HARNESS_EXEC_FAILED', exitCode: proc.exitCode}
        )
      }
      if (!resolvedText) {
        throw Object.assign(new Error('DSH Headless 未返回有效内容'), {code: 'HARNESS_EMPTY_OUTPUT'})
      }

      if (detectedSessionId) {
        jarvisLedger?.upsertAgentSession({
          conversationId,
          targetAgent: 'dsh-headless',
          protocol: 'dsh-headless-json-v1',
          nativeSessionId: detectedSessionId,
          modelId: 'deepseek-harness-headless',
          cwd
        })
      }

      return {
        text: resolvedText,
        sessionId: detectedSessionId,
        model: 'deepseek-harness',
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cached_input_tokens: cachedTokens
        }
      }
    }

    if (existingSessionId) {
      try {
        return await executeOnce(existingSessionId)
      } catch (err) {
        if (err?.code === 'DSH_STALE_SESSION' && !signal?.aborted) {
          jarvisLedger?.deleteAgentSession(conversationId, 'dsh-headless')
          return executeOnce(null)
        }
        throw err
      }
    }
    return executeOnce(null)
  }

  close() {
    for (const child of [...this.activeChildren]) {
      killProcessGroupCleanly(child, 50)
    }
    this.activeChildren.clear()
  }
}

export class CodexExecCliBridge {
  constructor({
    executable = null,
    homeDir = os.homedir(),
    turnTimeoutMs = 210_000,
    idleTimeoutMs = 100_000
  } = {}) {
    this.explicitExecutable = executable
    this.homeDir = homeDir
    this.turnTimeoutMs = turnTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs
    this.activeChildren = new Set()
  }

  async probeStatus() {
    const bin = resolveCodexBinary(this.explicitExecutable)
    return {
      ready: Boolean(bin),
      protocol: 'codex-exec-jsonl-v1',
      summary_zh: bin ? 'Codex 非交互 CLI 就绪' : '未检测到本机 Codex CLI'
    }
  }

  async runTurn({
    conversationId,
    preferredModel = null,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    const bin = resolveCodexBinary(this.explicitExecutable)
    const spec = resolveCliLaunchSpec(bin)
    if (!spec) {
      throw Object.assign(new Error('未检测到本机 Codex CLI'), {code: 'NATIVE_AGENT_BIN_MISSING'})
    }
    const rawPref = typeof preferredModel === 'string' ? preferredModel.trim() : ''
    const bareModel = rawPref && rawPref.toLowerCase() !== 'auto'
      ? rawPref.replace(/^(?:codex|auto)\//i, '')
      : null

    const payload = buildNativeTurnPayload({
      task,
      targetAgent: 'codex-exec',
      hasExistingNativeSession: false,
      jarvisLedger,
      memoryBlock,
      includeSystemPrompt: true
    })

    // H-23: NEVER wrap codex inside outer sandbox-exec; explicitly enforce workspace-write sandbox
    const args = [
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox', 'workspace-write',
      '--color', 'never',
      '-C', cwd && fs.existsSync(cwd) ? cwd : os.tmpdir(),
      ...(bareModel ? ['-m', bareModel] : []),
      ...payload.localImagePaths.flatMap(imgPath => ['-i', imgPath]),
      '-'
    ]

    let threadId = null
    let accText = ''
    let inputTokens = 0
    let outputTokens = 0
    let streamErr = null

    onDelta?.('', {stepText: '正在调度 Codex CLI 分析与执行…'})
    const proc = await runManagedCliHarnessProcess({
      name: 'Codex Exec CLI',
      launchSpec: spec,
      args,
      cwd,
      env: buildAugmentedEnv({}, {homeDir: this.homeDir}),
      stdinText: payload.promptText,
      signal,
      timeoutMs: this.turnTimeoutMs,
      idleTimeoutMs: this.idleTimeoutMs,
      activeChildrenSet: this.activeChildren,
      onStdoutLine: rawLine => {
        const line = String(rawLine || '').trim()
        if (!line.startsWith('{')) return
        let ev
        try { ev = JSON.parse(line) } catch { return }
        if (ev.type === 'thread.started' && ev.thread_id) {
          threadId = String(ev.thread_id)
        } else if (ev.type === 'item.started' && ev.item?.type) {
          onDelta?.(accText, {stepText: `Codex 正在执行：${ev.item.type}…`})
        } else if (ev.type === 'item.completed' && ev.item) {
          const it = ev.item
          if ((it.type === 'agent_message' || it.type === 'agentMessage') && typeof it.text === 'string' && it.text) {
            accText = accText ? `${accText}\n\n${it.text}` : it.text
            onDelta?.(accText, {stepText: 'Codex 正在生成结果…'})
          }
        } else if (ev.type === 'turn.completed' && ev.usage) {
          inputTokens += Number(ev.usage.input_tokens ?? ev.usage.inputTokens ?? 0)
          outputTokens += Number(ev.usage.output_tokens ?? ev.usage.outputTokens ?? 0)
        } else if (ev.type === 'turn.failed' || ev.type === 'error') {
          streamErr = String(ev.error?.message || ev.message || 'Codex 执行异常')
        }
      }
    })

    const finalText = accText.trim()
    if (streamErr && !finalText) {
      throw Object.assign(new Error(`Codex CLI 执行失败：${streamErr}`), {code: 'HARNESS_EXEC_FAILED'})
    }
    if (proc.exitCode !== 0 && !finalText) {
      throw Object.assign(
        new Error(`Codex CLI 非零退出（code=${proc.exitCode}）${proc.stderrSnippet ? `：${proc.stderrSnippet}` : ''}`),
        {code: 'HARNESS_EXEC_FAILED', exitCode: proc.exitCode}
      )
    }
    if (!finalText) {
      throw Object.assign(new Error('Codex CLI 未返回有效正文'), {code: 'HARNESS_EMPTY_OUTPUT'})
    }
    void conversationId
    return {
      text: finalText,
      sessionId: threadId,
      model: bareModel || 'codex-exec',
      usage: {input_tokens: inputTokens, output_tokens: outputTokens}
    }
  }

  close() {
    for (const child of [...this.activeChildren]) {
      killProcessGroupCleanly(child, 50)
    }
    this.activeChildren.clear()
  }
}

export class OpenCodeCliBridge {
  constructor({
    executable = null,
    homeDir = os.homedir(),
    turnTimeoutMs = 180_000,
    idleTimeoutMs = 90_000
  } = {}) {
    this.explicitExecutable = executable
    this.homeDir = homeDir
    this.turnTimeoutMs = turnTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs
    this.activeChildren = new Set()
    this._lastCrashReason = null
  }

  async probeStatus() {
    const bin = resolveOpenCodeBinary(this.explicitExecutable, {homeDir: this.homeDir})
    if (!bin) {
      return {
        ready: false,
        protocol: 'opencode-run-json-v1',
        summary_zh: '未检测到本机 OpenCode CLI'
      }
    }
    if (this._lastCrashReason) {
      const cooldownMs = 5 * 60_000
      if (this._lastCrashAtMs && Date.now() - this._lastCrashAtMs >= cooldownMs) {
        this._lastCrashReason = null
        this._lastCrashAtMs = 0
      } else {
        return {
          ready: false,
          degraded: true,
          protocol: 'opencode-run-json-v1',
          summary_zh: `OpenCode 不可用（${this._lastCrashReason}，自动换路）`
        }
      }
    }
    return {
      ready: true,
      protocol: 'opencode-run-json-v1',
      summary_zh: 'OpenCode CLI 已就绪（按需启动）'
    }
  }

  async runTurn({
    conversationId,
    preferredModel = null,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    const bin = resolveOpenCodeBinary(this.explicitExecutable, {homeDir: this.homeDir})
    const spec = resolveCliLaunchSpec(bin)
    if (!spec) {
      throw Object.assign(new Error('未检测到本机 OpenCode CLI'), {code: 'NATIVE_AGENT_BIN_MISSING'})
    }

    const existing = jarvisLedger?.getAgentSession(conversationId, 'opencode') || null
    const sessionId = existing?.native_session_id || null
    const payload = buildNativeTurnPayload({
      task,
      targetAgent: 'opencode',
      hasExistingNativeSession: Boolean(sessionId),
      sessionUpdatedAtIso: existing?.updated_at || null,
      jarvisLedger,
      memoryBlock,
      includeSystemPrompt: !sessionId
    })

    const rawPref = typeof preferredModel === 'string' && preferredModel.trim() && preferredModel.trim().toLowerCase() !== 'auto'
      ? preferredModel.trim()
      : null

    const args = [
      'run',
      '--format', 'json',
      ...(rawPref ? ['--model', rawPref] : []),
      ...(sessionId ? ['--session', sessionId] : []),
      '--',
      payload.promptText
    ]

    let detectedSessionId = sessionId
    let accText = ''
    let plainLines = []
    let inputTokens = 0
    let outputTokens = 0
    let streamErr = null

    onDelta?.('', {stepText: '正在调度 OpenCode 执行任务…'})
    let proc
    try {
      proc = await runManagedCliHarnessProcess({
        name: 'OpenCode CLI',
        launchSpec: spec,
        args,
        cwd,
        env: buildAugmentedEnv({}, {homeDir: this.homeDir}),
        stdinText: null,
        signal,
        timeoutMs: this.turnTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        activeChildrenSet: this.activeChildren,
        onStdoutLine: rawLine => {
          const line = String(rawLine || '').trim()
          if (!line) return
          if (!line.startsWith('{')) {
            plainLines.push(line)
            return
          }
          let ev
          try { ev = JSON.parse(line) } catch {
            plainLines.push(line)
            return
          }
          if (ev.sessionID || ev.sessionId) {
            detectedSessionId = String(ev.sessionID || ev.sessionId)
          }
          if (ev.type === 'text') {
            const chunk = typeof ev.part?.text === 'string' ? ev.part.text : (typeof ev.text === 'string' ? ev.text : '')
            if (chunk) {
              accText += chunk
              onDelta?.(accText, {stepText: 'OpenCode 正在生成结果…'})
            }
          } else if (ev.type === 'tool_use' || ev.type === 'tool') {
            const toolName = String(ev.part?.tool || ev.tool || '工具').slice(0, 32)
            onDelta?.(accText, {stepText: `OpenCode 正在调用工具：${toolName}…`})
          } else if (ev.type === 'step_finish' && ev.part?.tokens) {
            inputTokens += Number(ev.part.tokens.input || 0)
            outputTokens += Number(ev.part.tokens.output || 0)
          } else if (ev.type === 'error') {
            streamErr = String(ev.error?.message || ev.message || 'OpenCode 执行报错')
          }
        }
      })
      this._lastCrashReason = null
      this._lastCrashAtMs = 0
    } catch (err) {
      if (err?.code === 'HARNESS_PROCESS_KILLED') {
        this._lastCrashReason = err.signal || 'SIGKILL'
        this._lastCrashAtMs = Date.now()
      }
      throw err
    }

    const finalText = (accText || plainLines.join('\n')).trim()
    if (streamErr && !finalText) {
      throw Object.assign(new Error(`OpenCode 执行失败：${streamErr}`), {code: 'HARNESS_EXEC_FAILED'})
    }
    if (proc.exitCode !== 0 && !finalText) {
      this._lastCrashReason = `exit ${proc.exitCode}`
      this._lastCrashAtMs = Date.now()
      throw Object.assign(
        new Error(`OpenCode 非零退出（code=${proc.exitCode}）${proc.stderrSnippet ? `：${proc.stderrSnippet}` : ''}`),
        {code: 'HARNESS_EXEC_FAILED', exitCode: proc.exitCode}
      )
    }
    if (!finalText) {
      this._lastCrashReason = 'empty_or_sigkill'
      this._lastCrashAtMs = Date.now()
      throw Object.assign(new Error('OpenCode 未返回有效输出'), {code: 'HARNESS_EMPTY_OUTPUT'})
    }

    if (detectedSessionId) {
      jarvisLedger?.upsertAgentSession({
        conversationId,
        targetAgent: 'opencode',
        protocol: 'opencode-run-json-v1',
        nativeSessionId: detectedSessionId,
        modelId: rawPref || 'opencode-default',
        cwd
      })
    }

    return {
      text: finalText,
      sessionId: detectedSessionId,
      model: rawPref || 'opencode',
      usage: {input_tokens: inputTokens, output_tokens: outputTokens}
    }
  }

  close() {
    for (const child of [...this.activeChildren]) {
      killProcessGroupCleanly(child, 50)
    }
    this.activeChildren.clear()
  }
}

export class ClaudeCodeCliBridge {
  constructor({
    executable = null,
    homeDir = os.homedir(),
    turnTimeoutMs = 210_000,
    idleTimeoutMs = 90_000
  } = {}) {
    this.explicitExecutable = executable
    this.homeDir = homeDir
    this.turnTimeoutMs = turnTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs
    this.activeChildren = new Set()
    this._authErrorReason = null
    this._authErrorAtMs = 0
  }

  async probeStatus() {
    const bin = resolveClaudeBinary(this.explicitExecutable, {homeDir: this.homeDir})
    if (!bin) {
      return {
        ready: false,
        protocol: 'claude-print-stream-json-v1',
        summary_zh: '未检测到本机 Claude CLI'
      }
    }
    if (this._authErrorReason && Date.now() - this._authErrorAtMs < 10 * 60_000) {
      return {
        ready: false,
        degraded: true,
        protocol: 'claude-print-stream-json-v1',
        summary_zh: `Claude CLI 未登录（${this._authErrorReason}，已自动切至 ACP）`
      }
    }
    return {
      ready: true,
      protocol: 'claude-print-stream-json-v1',
      summary_zh: 'Claude Code CLI 已就绪（按需启动）'
    }
  }

  async runTurn({
    conversationId,
    preferredModel = null,
    task,
    cwd,
    jarvisLedger = null,
    memoryBlock = null,
    onDelta = null,
    signal = null
  }) {
    const bin = resolveClaudeBinary(this.explicitExecutable, {homeDir: this.homeDir})
    const spec = resolveCliLaunchSpec(bin)
    if (!spec) {
      throw Object.assign(new Error('未检测到本机 Claude Code CLI'), {code: 'NATIVE_AGENT_BIN_MISSING'})
    }

    const existing = jarvisLedger?.getAgentSession(conversationId, 'claude-cli') || null
    const existingSessionId = existing?.native_session_id || null
    const rawPref = typeof preferredModel === 'string' && preferredModel.trim() && preferredModel.trim().toLowerCase() !== 'auto'
      ? preferredModel.trim().replace(/^(?:antigravity|claude|auto)\//i, '')
      : null

    const executeOnce = async resumeId => {
      const payload = buildNativeTurnPayload({
        task,
        targetAgent: 'claude-cli',
        hasExistingNativeSession: Boolean(resumeId),
        sessionUpdatedAtIso: existing?.updated_at || null,
        jarvisLedger,
        memoryBlock,
        includeSystemPrompt: !resumeId
      })

      // Red Line #23: permission-bypass CLI flags permanently forbidden!
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--disable-slash-commands',
        ...(rawPref ? ['--model', rawPref] : []),
        ...(resumeId ? ['--resume', resumeId] : [])
      ]

      let detectedSessionId = resumeId || null
      let detectedModel = rawPref || 'claude-code'
      let accText = ''
      let resultText = ''
      let isResultError = false
      let inputTokens = 0
      let outputTokens = 0
      let cachedTokens = 0

      onDelta?.('', {stepText: '正在调度 Claude Code 执行任务…'})
      const proc = await runManagedCliHarnessProcess({
        name: 'Claude Code CLI',
        launchSpec: spec,
        args,
        cwd,
        env: buildAugmentedEnv({}, {homeDir: this.homeDir}),
        stdinText: payload.promptText,
        signal,
        timeoutMs: this.turnTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        activeChildrenSet: this.activeChildren,
        onStdoutLine: rawLine => {
          const line = String(rawLine || '').trim()
          if (!line.startsWith('{')) return
          let ev
          try { ev = JSON.parse(line) } catch { return }
          if (ev.session_id) detectedSessionId = String(ev.session_id)
          if (ev.type === 'system' && ev.model) {
            detectedModel = String(ev.model)
          } else if (ev.type === 'stream_event' && ev.event?.delta?.type === 'text_delta' && typeof ev.event.delta.text === 'string') {
            accText += ev.event.delta.text
            onDelta?.(accText, {stepText: 'Claude 正在回复…'})
          } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
            const textParts = []
            for (const block of ev.message.content) {
              if (block?.type === 'text' && typeof block.text === 'string') {
                textParts.push(block.text)
              } else if (block?.type === 'tool_use') {
                const toolLabel = String(block.name || '执行工具').slice(0, 32)
                onDelta?.(accText, {stepText: `Claude 正在调用工具：${toolLabel}…`})
              }
            }
            if (textParts.length > 0) {
              accText = textParts.join('\n')
              onDelta?.(accText, {stepText: 'Claude 正在回复…'})
            }
          } else if (ev.type === 'result') {
            if (typeof ev.result === 'string' && ev.result.trim()) {
              resultText = ev.result.trim()
            }
            if (ev.is_error === true) {
              isResultError = true
            }
            if (ev.usage) {
              inputTokens = Number(ev.usage.input_tokens || inputTokens)
              outputTokens = Number(ev.usage.output_tokens || outputTokens)
              cachedTokens = Number(ev.usage.cache_read_input_tokens || cachedTokens)
            }
          }
        }
      })

      const finalText = (resultText || accText).trim()
      if (isResultError) {
        if (/not logged in|please run \/login|unauthorized|authentication/i.test(finalText)) {
          this._authErrorReason = 'Not logged in'
          this._authErrorAtMs = Date.now()
        }
        throw Object.assign(
          new Error(`Claude Code 返回错误：${finalText || proc.stderrSnippet || '执行失败'}`),
          {code: /session|not found/i.test(finalText) ? 'CLAUDE_STALE_SESSION' : 'HARNESS_EXEC_FAILED'}
        )
      }
      if (proc.exitCode !== 0 && !finalText) {
        throw Object.assign(
          new Error(`Claude Code 非零退出（code=${proc.exitCode}）${proc.stderrSnippet ? `：${proc.stderrSnippet}` : ''}`),
          {code: 'HARNESS_EXEC_FAILED', exitCode: proc.exitCode}
        )
      }
      if (!finalText) {
        throw Object.assign(new Error('Claude Code 未返回有效正文'), {code: 'HARNESS_EMPTY_OUTPUT'})
      }

      if (detectedSessionId) {
        jarvisLedger?.upsertAgentSession({
          conversationId,
          targetAgent: 'claude-cli',
          protocol: 'claude-print-stream-json-v1',
          nativeSessionId: detectedSessionId,
          modelId: detectedModel,
          cwd
        })
      }

      return {
        text: finalText,
        sessionId: detectedSessionId,
        model: detectedModel,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cached_input_tokens: cachedTokens
        }
      }
    }

    if (existingSessionId) {
      try {
        return await executeOnce(existingSessionId)
      } catch (err) {
        if (err?.code === 'CLAUDE_STALE_SESSION' && !signal?.aborted) {
          jarvisLedger?.deleteAgentSession(conversationId, 'claude-cli')
          return executeOnce(null)
        }
        throw err
      }
    }
    return executeOnce(null)
  }

  close() {
    for (const child of [...this.activeChildren]) {
      killProcessGroupCleanly(child, 50)
    }
    this.activeChildren.clear()
  }
}

export class JarvisNativeAgentSessionManager {
  constructor({
    rootDir = null,
    cfg = {},
    hubDispatcher = null,
    dshBridge = null,
    dshHeadlessBridge = null,
    codexBridge = null,
    codexExecBridge = null,
    acpBridge = null,
    opencodeBridge = null,
    claudeCliBridge = null,
    dshBridgeAddr = null,
    dshCredFile = null,
    dshExecutable = null,
    codexExecutable = null,
    agyExecutable = null,
    opencodeExecutable = null,
    claudeExecutable = null,
    enableDsh = true,
    enableDshHeadless = false,
    enableCodex = true,
    enableCodexExec = false,
    enableAcp = true,
    enableOpenCode = true,
    enableClaudeCli = true,
    fetchImpl = fetch
  } = {}) {
    this.rootDir = rootDir
    this.cfg = cfg || {}
    this.hubDispatcher = hubDispatcher
    this.fetchImpl = fetchImpl

    this.dshBridge = dshBridge || (enableDsh
      ? new DshNativeBridge({
          bridgeAddr: dshBridgeAddr || cfg?.dshBridgeAddr || process.env.JARVIS_DSH_BRIDGE_ADDR || DEFAULT_DSH_BRIDGE_ADDR,
          credFile: dshCredFile || null,
          fetchImpl
        })
      : null)

    this.dshHeadlessBridge = dshHeadlessBridge || ((enableDshHeadless || Boolean(dshExecutable))
      ? new DshHeadlessCliBridge({
          executable: dshExecutable || null
        })
      : null)

    this.codexBridge = codexBridge || (enableCodex
      ? new CodexAppServerBridge({
          executable: codexExecutable || null
        })
      : null)

    this.codexExecBridge = codexExecBridge || ((enableCodexExec || Boolean(codexExecutable))
      ? new CodexExecCliBridge({
          executable: codexExecutable || null
        })
      : null)

    this.acpBridge = acpBridge || (enableAcp
      ? new AntigravityAcpBridge({
          executable: agyExecutable || null,
          proxy: cfg?.proxy
        })
      : null)

    this.opencodeBridge = opencodeBridge || (enableOpenCode
      ? new OpenCodeCliBridge({
          executable: opencodeExecutable || null
        })
      : null)

    this.claudeCliBridge = claudeCliBridge || (enableClaudeCli
      ? new ClaudeCodeCliBridge({
          executable: claudeExecutable || null
        })
      : null)

    this._statusCache = null
    this._statusCachedAt = 0
  }

  warmup() {
    const tasks = []
    if (this.acpBridge) tasks.push(this.acpBridge.warmup().catch(() => false))
    if (this.codexBridge) tasks.push(this.codexBridge.warmup().catch(() => false))
    return Promise.all(tasks)
  }

  async _probeMagpie() {
    const gatewayBase = resolveGatewayBaseUrl(this.hubDispatcher)

    try {
      const res = await this.fetchImpl(`${gatewayBase}/v1/models`, {
        redirect: 'error',
        signal: AbortSignal.timeout(1500)
      })
      if (res.ok) {
        return {
          ready: true,
          protocol: 'magpie-http-sse',
          endpoint: gatewayBase,
          summary_zh: '流式网关在线'
        }
      }
    } catch {}
    return {
      ready: false,
      protocol: 'magpie-http-sse',
      endpoint: gatewayBase,
      summary_zh: '流式网关未连接'
    }
  }

  async getStatusSnapshot({refresh = false} = {}) {
    const now = Date.now()
    if (!refresh && this._statusCache && now - this._statusCachedAt < 5000) {
      return this._statusCache
    }

    const [dshWs, dshHeadless, codex, acp, opencode, claudeCli, magpie] = await Promise.all([
      this.dshBridge
        ? this.dshBridge.probeStatus()
        : Promise.resolve({ready: false, protocol: 'dsh-ws-v1', summary_zh: '未启用'}),
      this.dshHeadlessBridge
        ? this.dshHeadlessBridge.probeStatus()
        : Promise.resolve({ready: Boolean(resolveDshExecutable()), protocol: 'dsh-headless-json-v1', summary_zh: resolveDshExecutable() ? 'DSH Headless CLI 就绪' : '未启用'}),
      this.codexBridge
        ? this.codexBridge.probeStatus()
        : Promise.resolve({ready: false, protocol: 'codex-app-server-v2', summary_zh: '未启用'}),
      this.acpBridge
        ? this.acpBridge.probeStatus()
        : Promise.resolve({ready: false, protocol: 'antigravity-acp-v1', summary_zh: '未启用'}),
      this.opencodeBridge
        ? this.opencodeBridge.probeStatus()
        : Promise.resolve({ready: false, protocol: 'opencode-run-json-v1', summary_zh: '未启用'}),
      this.claudeCliBridge
        ? this.claudeCliBridge.probeStatus()
        : Promise.resolve({ready: false, protocol: 'claude-print-stream-json-v1', summary_zh: '未启用'}),
      this._probeMagpie()
    ])

    const dsh = dshWs.ready
      ? dshWs
      : (dshHeadless.ready && this.dshHeadlessBridge
        ? {...dshWs, ready: true, headless_ready: true, protocol: 'dsh-headless-json-v1', summary_zh: dshHeadless.summary_zh}
        : {...dshWs, headless_ready: Boolean(dshHeadless.ready)})

    const gemini = {
      ready: Boolean(acp.ready || magpie.ready),
      warm: Boolean(acp.warm),
      protocol: acp.ready ? 'antigravity-acp-v1' : 'magpie-http-sse',
      summary_zh: acp.ready ? acp.summary_zh : (magpie.ready ? 'HTTP 流式直连就绪' : '暂不可用')
    }
    const claude = {
      ready: Boolean(acp.ready || claudeCli.ready || magpie.ready),
      warm: Boolean(acp.warm),
      cli_ready: Boolean(claudeCli.ready),
      protocol: acp.ready ? 'antigravity-acp-v1' : (claudeCli.ready ? 'claude-print-stream-json-v1' : 'magpie-http-sse'),
      summary_zh: acp.ready ? acp.summary_zh : (claudeCli.ready ? claudeCli.summary_zh : (magpie.ready ? 'HTTP 流式直连就绪' : '暂不可用'))
    }

    const parts = [
      `DSH：${dsh.summary_zh}`,
      `Codex：${codex.summary_zh}`,
      `Gemini/Claude：${gemini.summary_zh}`,
      `OpenCode：${opencode.summary_zh}`
    ]

    const snapshot = {
      checked_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      summary_zh: parts.join(' ｜ '),
      channels: {
        dsh,
        codex,
        gemini,
        agy: {...acp, ready: Boolean(acp.ready)},
        claude,
        opencode,
        magpie
      }
    }
    this._statusCache = snapshot
    this._statusCachedAt = now
    return snapshot
  }

  async runTurn({
    targetAgent,
    task,
    jarvisLedger = null,
    memoryBlock = null,
    preferredModel = null,
    onDelta = null,
    signal = null
  }) {
    const started = Date.now()
    const normAgent = normalizeAgentKey(targetAgent)
    const conversationId = String(task?.external_conversation_id || `conv-${task?.task_id || 'default'}`).trim()
    const cwd = jarvisLedger && typeof jarvisLedger.conversationSessionWorkspaceDir === 'function'
      ? jarvisLedger.conversationSessionWorkspaceDir(conversationId)
      : fs.realpathSync(os.tmpdir())

    let res = null
    let protocol = null
    let poolPrefix = null
    const explicitPref = typeof preferredModel === 'string' && preferredModel.trim() && preferredModel.trim().toLowerCase() !== 'auto'
      ? preferredModel.trim()
      : null
    const prefSlash = explicitPref ? explicitPref.indexOf('/') : -1
    const prefProvider = prefSlash > 0 ? explicitPref.slice(0, prefSlash).toLowerCase() : null

    if (normAgent === 'dsh' || normAgent === 'dsh-headless') {
      if (explicitPref && !/^(?:dsh|deepseek-harness|local\/dsh)$/i.test(explicitPref)) {
        throw Object.assign(
          new Error(`用户指定了 Magpie 模型 ${explicitPref}，切回 Magpie 网关直连以确保不被本机 DSH 会话覆盖`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      if (normAgent === 'dsh-headless') {
        const headless = this.dshHeadlessBridge || new DshHeadlessCliBridge()
        res = await headless.runTurn({conversationId, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
        protocol = 'dsh-headless-json-v1'
        poolPrefix = 'dsh-headless'
      } else {
        if (!this.dshBridge && !this.dshHeadlessBridge) {
          throw Object.assign(new Error('DSH 原生直连桥未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
        }
        try {
          if (!this.dshBridge) throw Object.assign(new Error('DSH WS 未启用'), {code: 'DSH_WS_DISABLED'})
          res = await this.dshBridge.runTurn({conversationId, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
          protocol = 'dsh-ws-v1'
          poolPrefix = 'dsh-bridge'
        } catch (wsErr) {
          if (signal?.aborted || wsErr?.code === 'USER_CANCELLED' || !this.dshHeadlessBridge) throw wsErr
          res = await this.dshHeadlessBridge.runTurn({conversationId, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
          protocol = 'dsh-headless-json-v1'
          poolPrefix = 'dsh-headless'
        }
      }
    } else if (normAgent === 'codex' || normAgent === 'codex-readonly' || normAgent === 'codex-exec') {
      if (prefProvider && prefProvider !== 'codex' && prefProvider !== 'auto') {
        throw Object.assign(
          new Error(`用户指定了跨渠道 Magpie 模型 ${explicitPref}，切回 Magpie 网关直连`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      if (explicitPref && !/(?:gpt-|o[134]-|codex)/i.test(explicitPref)) {
        throw Object.assign(
          new Error(`用户指定了非 Codex 模型 ${explicitPref}，切回 Magpie 网关直连`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      if (normAgent === 'codex-exec') {
        const execBridge = this.codexExecBridge || new CodexExecCliBridge()
        res = await execBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
        protocol = 'codex-exec-jsonl-v1'
        poolPrefix = 'codex-exec'
      } else {
        if (!this.codexBridge && !this.codexExecBridge) {
          throw Object.assign(new Error('Codex 常驻服务未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
        }
        try {
          if (!this.codexBridge) throw Object.assign(new Error('Codex daemon disabled'), {code: 'CODEX_DAEMON_DISABLED'})
          res = await this.codexBridge.runTurn({conversationId, targetAgent: normAgent, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
          protocol = 'codex-app-server-v2'
          poolPrefix = 'codex-app-server'
        } catch (daemonErr) {
          if (signal?.aborted || daemonErr?.code === 'USER_CANCELLED' || !this.codexExecBridge) throw daemonErr
          res = await this.codexExecBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
          protocol = 'codex-exec-jsonl-v1'
          poolPrefix = 'codex-exec'
        }
      }
    } else if (normAgent === 'gemini' || normAgent === 'agy' || normAgent === 'claude') {
      if (prefProvider && prefProvider !== 'antigravity' && prefProvider !== 'auto') {
        throw Object.assign(
          new Error(`用户指定了跨渠道 Magpie 模型 ${explicitPref}，切回 Magpie 网关直连`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      if (explicitPref && (normAgent === 'gemini' || normAgent === 'agy') && !/gemini/i.test(explicitPref)) {
        throw Object.assign(
          new Error(`用户指定了非 Gemini 模型 ${explicitPref}，切回 Magpie 网关直连`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      if (explicitPref && normAgent === 'claude' && !/claude/i.test(explicitPref)) {
        throw Object.assign(
          new Error(`用户指定了非 Claude 模型 ${explicitPref}，切回 Magpie 网关直连`),
          {code: 'MAGPIE_MODEL_REQUIRES_GATEWAY'}
        )
      }
      const acpTarget = normAgent === 'claude' ? 'claude' : 'gemini'
      if (this.acpBridge) {
        try {
          res = await this.acpBridge.runTurn({conversationId, targetAgent: acpTarget, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
          protocol = 'antigravity-acp-v1'
          poolPrefix = 'antigravity-acp'
        } catch (acpErr) {
          if (signal?.aborted || acpErr?.code === 'USER_CANCELLED') throw acpErr
          if (normAgent === 'claude' && this.claudeCliBridge && this.cfg?.enableClaudeCliFallback === true) {
            res = await this.claudeCliBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
            protocol = 'claude-print-stream-json-v1'
            poolPrefix = 'claude-code-cli'
          } else {
            throw acpErr
          }
        }
      } else if (normAgent === 'claude' && this.claudeCliBridge && this.cfg?.enableClaudeCliFallback === true) {
        res = await this.claudeCliBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
        protocol = 'claude-print-stream-json-v1'
        poolPrefix = 'claude-code-cli'
      } else {
        throw Object.assign(new Error('Antigravity ACP 常驻服务未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
    } else if (normAgent === 'claude-cli') {
      if (!this.claudeCliBridge) {
        throw Object.assign(new Error('Claude Code CLI 桥未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
      res = await this.claudeCliBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
      protocol = 'claude-print-stream-json-v1'
      poolPrefix = 'claude-code-cli'
    } else if (normAgent === 'opencode') {
      if (!this.opencodeBridge) {
        throw Object.assign(new Error('OpenCode CLI 桥未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
      res = await this.opencodeBridge.runTurn({conversationId, preferredModel: explicitPref, task, cwd, jarvisLedger, memoryBlock, onDelta, signal})
      protocol = 'opencode-run-json-v1'
      poolPrefix = 'opencode-cli'
    } else {
      throw Object.assign(new Error(`不支持的原生会话目标：${targetAgent}`), {code: 'UNSUPPORTED_NATIVE_AGENT'})
    }

    if (res?.sessionId && task?.task_id && jarvisLedger && typeof jarvisLedger.setTaskAgentSessionId === 'function') {
      jarvisLedger.setTaskAgentSessionId(task.task_id, res.sessionId)
    }

    return {
      summary_markdown: res.text,
      output_markdown: res.text,
      pool_name: `${poolPrefix}/${res.model || normAgent}`,
      native_session_id: res.sessionId || null,
      protocol,
      input_tokens: Number(res.usage?.input_tokens || 0),
      output_tokens: Number(res.usage?.output_tokens || 0),
      cached_input_tokens: Number(res.usage?.cached_input_tokens || 0),
      estimated_cost_usd: 0,
      duration_ms: Date.now() - started
    }
  }

  close() {
    this.dshBridge?.close()
    this.dshHeadlessBridge?.close()
    this.codexBridge?.close()
    this.codexExecBridge?.close()
    this.acpBridge?.close()
    this.opencodeBridge?.close()
    this.claudeCliBridge?.close()
  }
}
