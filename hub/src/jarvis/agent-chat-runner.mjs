import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {
  agyAvailable,
  agyBinary,
  buildNoBrowserAgyEnv,
  parseAgyOutput,
  wrapAgyCommandNoBrowser
} from '../adapters/agy.mjs'
import {cloudbaseImageAvailable} from '../adapters/cloudbase-image.mjs'
import {
  getGatewayLoopbackInfo,
  isLoopbackGatewayOpen,
  resolveFastLaneFetch,
  resolveGatewayBaseUrl,
  runMagpieImageGeneration,
  selectFastLaneCandidates
} from './fast-lane-pool.mjs'

export {resolveGatewayBaseUrl}

export const JARVIS_CHAT_SYSTEM_PROMPT = [
  '你是 Jarvis，运行在用户电脑上的简体中文个人智能助手。',
  '回答要求：',
  '1. 默认使用清晰、自然、简洁的简体中文直接回答用户问题，必要时用 Markdown 标题、列表或代码块排版。',
  '2. 这是直接对话窗口：请直接给出完整、有用的回答，不要让用户跳转终端或网页看板，也不要输出内部调度、渠道或沙箱实现细节。',
  '3. 若对话包含前文记录，请结合上下文直接接续回答；若用户附带了当前窗口信息或文件/截图材料，请围绕这些材料作答。'
].join('\n')

const DIRECTIVE_PREFIX_RE = /^(?:@(?:深度|agent|双盲|评审|并行|本地|codex|gemini|dsh|claude|mac)|\/(?:deep|blind|review|parallel|local)|\/agent\s+(?:codex|gemini|dsh|claude|mac))\s*/i
const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|typescript|x-yaml|yaml|sql|x-sh))/i
const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|log|js|mjs|cjs|ts|tsx|jsx|swift|py|go|rs|java|kt|c|h|cpp|hpp|sh|zsh|css|html|sql)$/i
const IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
const MAX_TEXT_ATTACHMENT_BYTES = 24 * 1024
const MAX_IMAGE_ATTACHMENT_BYTES = 6 * 1024 * 1024

export function stripDirectivePrefix(prompt) {
  const raw = String(prompt ?? '').trim()
  const stripped = raw.replace(DIRECTIVE_PREFIX_RE, '').trim()
  return stripped || raw
}

export function isLoopbackHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function safeReadAttachment(jarvisLedger, taskId, att) {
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

export function buildConversationMessages({
  task,
  jarvisLedger = null,
  systemPrompt = JARVIS_CHAT_SYSTEM_PROMPT,
  memoryBlock = null,
  maxHistoryTurns = 8,
  maxHistoryChars = 24000
}) {
  const safeMemoryBlock = typeof memoryBlock === 'string' ? memoryBlock.trim() : ''
  const effectiveSystemPrompt = safeMemoryBlock ? `${systemPrompt}\n\n${safeMemoryBlock}` : systemPrompt
  const messages = [{role: 'system', content: effectiveSystemPrompt}]
  const plainTextMessages = [{role: 'system', content: effectiveSystemPrompt}]

  const convId = String(task?.external_conversation_id || '').trim()
  if (convId && jarvisLedger) {
    let prior = []
    if (typeof jarvisLedger.listCompletedConversationHistory === 'function') {
      prior = jarvisLedger
        .listCompletedConversationHistory(convId, {limit: maxHistoryTurns + 2, excludeTaskId: task.task_id})
        .slice(-maxHistoryTurns)
    } else if (typeof jarvisLedger.listConversationTasks === 'function') {
      prior = jarvisLedger
        .listConversationTasks(convId, {limit: maxHistoryTurns * 2 + 4})
        .filter(t => t.task_id !== task.task_id && t.status === 'completed' && t.final_result?.summary_markdown)
        .slice(-maxHistoryTurns)
    }

    const historyPairs = []
    let totalChars = 0
    for (let i = prior.length - 1; i >= 0; i--) {
      const prev = prior[i]
      const q = stripDirectivePrefix(prev.original_prompt)
      const a = String(prev.summary_markdown ?? prev.final_result?.summary_markdown ?? '').trim()
      if (!q || !a) continue
      const pairChars = q.length + a.length
      if (historyPairs.length > 0 && totalChars + pairChars > maxHistoryChars) break
      totalChars += pairChars
      historyPairs.unshift([q, a])
    }
    for (const [q, a] of historyPairs) {
      messages.push({role: 'user', content: q})
      messages.push({role: 'assistant', content: a})
      plainTextMessages.push({role: 'user', content: q})
      plainTextMessages.push({role: 'assistant', content: a})
    }
  }

  const textSections = []
  const ctx = task?.context_meta
  if (ctx?.user_confirmed_context) {
    const ctxLines = []
    if (ctx.app_name) ctxLines.push(`- 当前应用：${ctx.app_name}`)
    if (ctx.window_title) ctxLines.push(`- 窗口标题：${ctx.window_title}`)
    if (ctx.page_url) ctxLines.push(`- 页面地址：${ctx.page_url}`)
    if (ctx.selected_text) ctxLines.push(`- 选中内容：\n${String(ctx.selected_text).slice(0, 6000)}`)
    if (ctxLines.length > 0) {
      textSections.push(`【用户主动附带的当前窗口信息】\n${ctxLines.join('\n')}`)
    }
  }

  const imageParts = []
  const imageDescriptions = []
  const attachments = Array.isArray(task?.attachments) ? task.attachments : []
  for (const att of attachments.slice(0, 8)) {
    const fileName = path.basename(String(att.storage_ref || att.id || 'attachment'))
    const mime = String(att.mime_type || 'application/octet-stream').toLowerCase()
    const info = safeReadAttachment(jarvisLedger, task.task_id, att)
    if (!info) continue

    if (IMAGE_MIME_RE.test(mime) && info.size > 0 && info.size <= MAX_IMAGE_ATTACHMENT_BYTES) {
      try {
        const b64 = fs.readFileSync(info.fullPath).toString('base64')
        const normMime = mime === 'image/jpg' ? 'image/jpeg' : mime
        imageParts.push({
          type: 'image_url',
          image_url: {url: `data:${normMime};base64,${b64}`}
        })
        imageDescriptions.push(`[附带图片：${fileName}]`)
      } catch {}
    } else if ((TEXT_MIME_RE.test(mime) || TEXT_EXT_RE.test(fileName)) && info.size > 0) {
      try {
        const buf = fs.readFileSync(info.fullPath)
        const snippet = buf.subarray(0, MAX_TEXT_ATTACHMENT_BYTES).toString('utf8')
        textSections.push(`【附带文件内容：${fileName}】\n\`\`\`\n${snippet}\n\`\`\``)
      } catch {}
    } else {
      textSections.push(`【附带材料：${fileName}（${mime}，${info.size} 字节）】`)
    }
  }

  const cleanQuestion = stripDirectivePrefix(task?.original_prompt || '')
  textSections.push(cleanQuestion)
  const combinedText = textSections.filter(Boolean).join('\n\n')

  if (imageParts.length > 0) {
    messages.push({
      role: 'user',
      content: [{type: 'text', text: combinedText}, ...imageParts]
    })
    plainTextMessages.push({
      role: 'user',
      content: `${imageDescriptions.join(' ')}\n\n${combinedText}`
    })
  } else {
    messages.push({role: 'user', content: combinedText})
    plainTextMessages.push({role: 'user', content: combinedText})
  }

  return {messages, plainTextMessages, hasImages: imageParts.length > 0}
}

export function buildAgyPromptFromMessages(plainTextMessages) {
  const sysMsg = plainTextMessages.find(m => m.role === 'system')?.content || JARVIS_CHAT_SYSTEM_PROMPT
  const turns = plainTextMessages.filter(m => m.role !== 'system')
  if (turns.length <= 1) {
    return `${sysMsg}\n\n---\n\n${turns[0]?.content || ''}`
  }
  const history = turns.slice(0, -1).map(m => `${m.role === 'user' ? '用户' : 'Jarvis'}：\n${m.content}`).join('\n\n')
  const latest = turns[turns.length - 1]?.content || ''
  return [
    sysMsg,
    '以下是本次对话的前序内容，请结合上下文直接回复用户的最新消息：',
    history,
    `用户最新消息：\n${latest}`
  ].join('\n\n---\n\n')
}

export function parseOpenAISseLine(rawLine) {
  const line = String(rawLine || '').trim()
  if (!line || !line.startsWith('data:')) return null
  const body = line.slice(5).trim()
  if (!body) return null
  if (body === '[DONE]') return {done: true}
  try {
    const obj = JSON.parse(body)
    if (obj?.error) {
      return {error: obj.error?.message || (typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error))}
    }
    const delta = obj?.choices?.[0]?.delta
    const message = obj?.choices?.[0]?.message
    const usage = obj?.usage
      ? {
          input_tokens: Number(obj.usage.prompt_tokens ?? obj.usage.input_tokens ?? 0) || 0,
          output_tokens: Number(obj.usage.completion_tokens ?? obj.usage.output_tokens ?? 0) || 0
        }
      : null
    return {
      done: false,
      textDelta: typeof delta?.content === 'string' ? delta.content : '',
      reasoningDelta: typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '',
      finalText: typeof message?.content === 'string' ? message.content : '',
      usage
    }
  } catch {
    return null
  }
}

export function parseResponsesSseLine(rawLine) {
  const line = String(rawLine || '').trim()
  if (!line || !line.startsWith('data:')) return null
  const body = line.slice(5).trim()
  if (!body) return null
  if (body === '[DONE]') return {done: true}
  try {
    const obj = JSON.parse(body)
    if (obj?.type === 'error' || obj?.error) {
      const msg = obj.error?.message || obj.message || '响应流异常'
      return {error: String(msg)}
    }
    if (obj?.type === 'response.failed') {
      const msg = obj.response?.error?.message || '模型返回失败'
      return {error: String(msg)}
    }
    if (obj?.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
      return {done: false, textDelta: obj.delta}
    }
    if (obj?.type === 'response.output_text.done' && typeof obj.text === 'string') {
      return {done: false, finalText: obj.text}
    }
    if (obj?.type === 'response.completed' && obj.response) {
      const resp = obj.response
      let finalText = typeof resp.output_text === 'string' ? resp.output_text : ''
      if (!finalText && Array.isArray(resp.output)) {
        const chunks = []
        for (const item of resp.output) {
          if (item?.type === 'message' && Array.isArray(item.content)) {
            for (const part of item.content) {
              if (typeof part?.text === 'string') chunks.push(part.text)
              else if (typeof part?.output_text === 'string') chunks.push(part.output_text)
            }
          }
        }
        finalText = chunks.join('')
      }
      const usage = resp.usage
        ? {
            input_tokens: Number(resp.usage.input_tokens ?? resp.usage.prompt_tokens ?? 0) || 0,
            output_tokens: Number(resp.usage.output_tokens ?? resp.usage.completion_tokens ?? 0) || 0
          }
        : null
      return {done: true, finalText, usage}
    }
    return null
  } catch {
    return null
  }
}

function toResponsesPayload(model, messages, reasoningEffort = null) {
  const sys = messages.filter(m => m.role === 'system').map(m => String(m.content || '')).join('\n\n')
  const input = []
  for (const m of messages) {
    if (m.role === 'system') continue
    if (Array.isArray(m.content)) {
      const parts = []
      for (const part of m.content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          parts.push({type: m.role === 'assistant' ? 'output_text' : 'input_text', text: part.text})
        } else if (part?.type === 'image_url' && part.image_url?.url) {
          parts.push({type: 'input_image', image_url: part.image_url.url})
        }
      }
      input.push({role: m.role, content: parts})
    } else {
      input.push({role: m.role, content: String(m.content || '')})
    }
  }
  return {
    model,
    ...(sys ? {instructions: sys} : {}),
    ...(reasoningEffort ? {reasoning: {effort: reasoningEffort}} : {}),
    input,
    stream: true
  }
}

function extractNonStreamText(endpoint, json) {
  if (!json || typeof json !== 'object') return {text: '', usage: null, error: null}
  if (json.error) {
    return {
      text: '',
      usage: null,
      error: json.error?.message || (typeof json.error === 'string' ? json.error : JSON.stringify(json.error))
    }
  }
  if (endpoint === 'responses') {
    let text = typeof json.output_text === 'string' ? json.output_text : ''
    if (!text && Array.isArray(json.output)) {
      const parts = []
      for (const item of json.output) {
        if (item?.type === 'message' && Array.isArray(item.content)) {
          for (const c of item.content) {
            if (typeof c?.text === 'string') parts.push(c.text)
            else if (typeof c?.output_text === 'string') parts.push(c.output_text)
          }
        }
      }
      text = parts.join('')
    }
    const usage = json.usage
      ? {
          input_tokens: Number(json.usage.input_tokens ?? json.usage.prompt_tokens ?? 0) || 0,
          output_tokens: Number(json.usage.output_tokens ?? json.usage.completion_tokens ?? 0) || 0
        }
      : null
    return {text, usage, error: null}
  }

  const content = json?.choices?.[0]?.message?.content
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map(p => p?.text || '').join('') : '')
  const usage = json.usage
    ? {
        input_tokens: Number(json.usage.prompt_tokens ?? json.usage.input_tokens ?? 0) || 0,
        output_tokens: Number(json.usage.completion_tokens ?? json.usage.output_tokens ?? 0) || 0
      }
    : null
  return {text, usage, error: null}
}

async function callStreamingEndpoint({
  url,
  endpoint,
  headers,
  bodyObj,
  signal,
  onDelta,
  fetchImpl = fetch,
  firstTokenTimeoutMs = 45_000,
  idleTimeoutMs = 65_000,
  maxTimeoutMs = 150_000
}) {
  const safeMaxMs = Math.max(50, Number(maxTimeoutMs) || 150_000)
  const safeIdleMs = Math.max(30, Number(idleTimeoutMs) || 65_000)
  const safeFirstTokenMs = Math.max(30, Number(firstTokenTimeoutMs) || 45_000)

  const timeoutCtrl = new AbortController()
  let abortReason = null
  const abortWith = reason => {
    if (!abortReason) abortReason = reason
    if (!timeoutCtrl.signal.aborted) timeoutCtrl.abort()
  }

  const maxTimer = setTimeout(() => abortWith('max_timeout'), safeMaxMs)
  maxTimer.unref?.()

  let receivedFirstToken = false
  let firstTokenTimer = setTimeout(() => {
    if (!receivedFirstToken) abortWith('first_token_timeout')
  }, safeFirstTokenMs)
  firstTokenTimer.unref?.()
  const markFirstToken = () => {
    if (receivedFirstToken) return
    receivedFirstToken = true
    if (firstTokenTimer) {
      clearTimeout(firstTokenTimer)
      firstTokenTimer = null
    }
  }

  let idleTimer = null
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => abortWith('idle_timeout'), safeIdleMs)
    idleTimer.unref?.()
  }
  resetIdle()

  const reqSignal = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal
  const buildTimeoutError = () => {
    if (abortReason === 'first_token_timeout') {
      return Object.assign(
        new Error(`上游首字响应超时（${Math.round(safeFirstTokenMs / 1000 * 10) / 10}s 内未收到有效内容）`),
        {code: 'FIRST_TOKEN_TIMEOUT'}
      )
    }
    if (abortReason === 'idle_timeout') {
      return Object.assign(
        new Error(`上游流式响应空闲超时（${Math.round(safeIdleMs / 1000 * 10) / 10}s 无有效内容）`),
        {code: 'STREAM_IDLE_TIMEOUT'}
      )
    }
    return Object.assign(
      new Error(`上游流式响应总耗时超时（>${Math.round(safeMaxMs / 1000)}s）`),
      {code: 'STREAM_MAX_TIMEOUT'}
    )
  }

  try {
    const effectiveFetch = resolveFastLaneFetch(fetchImpl, url)
    const reqHeaders = {
      Connection: 'keep-alive',
      ...headers
    }
    const res = await effectiveFetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: reqSignal,
      headers: reqHeaders,
      body: JSON.stringify(bodyObj)
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      const err = new Error(`模型网关返回 HTTP ${res.status}${errText ? `：${errText.slice(0, 180)}` : ''}`)
      err.httpStatus = res.status
      err.bodySnippet = errText.slice(0, 300)
      throw err
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/event-stream') || !res.body) {
      const raw = await res.text()
      markFirstToken()
      resetIdle()
      if (/RATE_LIMIT|rate_limit_error|"code"\s*:\s*429/i.test(raw) && !/"choices"\s*:\s*\[|"output"\s*:\s*\[/.test(raw)) {
        const err = new Error(`上游触发限流：${raw.slice(0, 160)}`)
        err.httpStatus = 429
        throw err
      }
      try {
        const json = JSON.parse(raw)
        const parsed = extractNonStreamText(endpoint, json)
        if (parsed.error) throw new Error(parsed.error)
        if (parsed.text.trim()) {
          onDelta?.(parsed.text, {isComplete: true})
          return {text: parsed.text.trim(), usage: parsed.usage}
        }
      } catch (e) {
        if (e instanceof SyntaxError) {
          // Fall through to SSE parser in case upstream omitted content-type header
        } else {
          throw e
        }
      }
      // Fallback: parse raw text as SSE lines
      let acc = ''
      let fallbackFinal = ''
      let usage = null
      const lineParser = endpoint === 'responses' ? parseResponsesSseLine : parseOpenAISseLine
      for (const ln of raw.split(/\r?\n/)) {
        const ev = lineParser(ln)
        if (!ev) continue
        if (ev.error) throw new Error(ev.error)
        if (ev.textDelta) acc += ev.textDelta
        if (ev.finalText) fallbackFinal = ev.finalText
        if (ev.usage) usage = ev.usage
      }
      const outText = (acc || fallbackFinal).trim()
      if (!outText) throw new Error('模型未返回有效文本内容')
      onDelta?.(outText, {isComplete: true})
      return {text: outText, usage}
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    const lineParser = endpoint === 'responses' ? parseResponsesSseLine : parseOpenAISseLine
    let buffer = ''
    let accText = ''
    let finalText = ''
    let usage = null
    let sawReasoning = false

    const cancelReaderOnAbort = () => {
      try { reader.cancel().catch(() => {}) } catch {}
    }
    if (reqSignal.aborted) {
      cancelReaderOnAbort()
    } else {
      reqSignal.addEventListener('abort', cancelReaderOnAbort, {once: true})
    }

    const handleLine = rawLine => {
      const trimmed = String(rawLine || '').trim()
      // Ignore empty lines and SSE comment keepalives (`: keepalive`) — NEVER reset idle/first-token timers on comments!
      if (!trimmed || trimmed.startsWith(':')) return
      const ev = lineParser(trimmed)
      if (!ev) return
      if (ev.error) throw new Error(ev.error)
      if (ev.usage) usage = ev.usage
      const hasContent = Boolean(ev.textDelta || ev.reasoningDelta || ev.finalText)
      if (hasContent) {
        markFirstToken()
        resetIdle()
      } else if (ev.done) {
        resetIdle()
      }
      if (ev.textDelta) {
        accText += ev.textDelta
        onDelta?.(accText, {stepText: '正在生成回复…'})
      } else if (ev.reasoningDelta && !accText && !sawReasoning) {
        sawReasoning = true
        onDelta?.('', {stepText: '正在思考…'})
      }
      if (ev.finalText) finalText = ev.finalText
    }

    try {
      while (true) {
        const {done, value} = await reader.read()
        if (timeoutCtrl.signal.aborted && !signal?.aborted) {
          throw buildTimeoutError()
        }
        if (done) break
        buffer += decoder.decode(value, {stream: true})
        let nlIdx
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nlIdx)
          buffer = buffer.slice(nlIdx + 1)
          handleLine(line)
        }
      }
      if (timeoutCtrl.signal.aborted && !signal?.aborted) {
        throw buildTimeoutError()
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        for (const rem of buffer.split(/\r?\n/)) {
          handleLine(rem)
        }
      }
    } catch (err) {
      if (timeoutCtrl.signal.aborted && !signal?.aborted) {
        throw buildTimeoutError()
      }
      throw err
    } finally {
      reqSignal.removeEventListener('abort', cancelReaderOnAbort)
      try { reader.releaseLock() } catch {}
    }

    const reply = (accText || finalText).trim()
    if (!reply) {
      throw new Error('模型流式响应已结束但未返回文本内容')
    }
    return {text: reply, usage}
  } catch (err) {
    if (timeoutCtrl.signal.aborted && !signal?.aborted) {
      throw buildTimeoutError()
    }
    throw err
  } finally {
    clearTimeout(maxTimer)
    if (firstTokenTimer) clearTimeout(firstTokenTimer)
    if (idleTimer) clearTimeout(idleTimer)
  }
}

export async function streamChatViaMagpie({
  gatewayUrl,
  apiKey,
  model,
  messages,
  plainTextMessages,
  hasImages = false,
  reasoningEffort = null,
  signal = null,
  onDelta = null,
  fetchImpl = fetch,
  firstTokenTimeoutMs = 45_000,
  idleTimeoutMs = 65_000,
  maxTimeoutMs = 150_000
}) {
  const base = String(gatewayUrl || 'http://127.0.0.1:3425').replace(/\/+$/, '')
  const headers = {
    ...(apiKey ? {Authorization: `Bearer ${apiKey}`} : {}),
    'Content-Type': 'application/json',
    'User-Agent': 'jarvis/chat-runner'
  }
  const preferResponses = String(model || '').startsWith('codex/')
  const attempts = preferResponses
    ? [
        {endpoint: 'responses', url: `${base}/v1/responses`, msgs: messages, effort: reasoningEffort},
        ...(reasoningEffort ? [{endpoint: 'responses', url: `${base}/v1/responses`, msgs: messages, effort: null}] : []),
        {endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null},
        ...(hasImages ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: plainTextMessages, effort: null}] : [])
      ]
    : [
        {endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: reasoningEffort},
        ...(reasoningEffort ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null}] : []),
        ...(hasImages ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: plainTextMessages, effort: null}] : []),
        {endpoint: 'responses', url: `${base}/v1/responses`, msgs: plainTextMessages, effort: null}
      ]

  let lastErr = null
  for (let i = 0; i < attempts.length; i++) {
    const plan = attempts[i]
    const bodyObj = plan.endpoint === 'responses'
      ? toResponsesPayload(model, plan.msgs, plan.effort)
      : {
          model,
          messages: plan.msgs,
          ...(plan.effort ? {reasoning_effort: plan.effort} : {}),
          stream: true,
          stream_options: {include_usage: true}
        }
    try {
      return await callStreamingEndpoint({
        url: plan.url,
        endpoint: plan.endpoint,
        headers,
        bodyObj,
        signal,
        onDelta,
        fetchImpl,
        firstTokenTimeoutMs,
        idleTimeoutMs,
        maxTimeoutMs
      })
    } catch (err) {
      lastErr = err
      if (signal?.aborted) throw err
      const st = Number(err?.httpStatus || 0)
      const canFallback = st === 400 || st === 404 || st === 405 || st === 422
      if (!canFallback || i === attempts.length - 1) throw err
    }
  }
  throw lastErr || new Error('调用模型网关失败')
}

export async function streamChatViaAgy({
  route,
  promptText,
  signal = null,
  onDelta = null,
  proxy = undefined,
  executable = agyBinary,
  timeoutMs = 150_000
}) {
  if (!agyAvailable(executable)) {
    throw Object.assign(new Error('本机 Antigravity (agy) 不可用'), {code: 'AGY_CLI_MISSING'})
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agy-chat-'))
  const watchdog = new AbortController()
  const maxTimer = setTimeout(() => watchdog.abort(), timeoutMs)
  maxTimer.unref?.()
  const control = signal ? AbortSignal.any([signal, watchdog.signal]) : watchdog.signal

  try {
    const rawArgs = [
      '-p', promptText,
      '--model', route.model,
      '--mode', 'plan',
      '--dangerously-skip-permissions',
      '--sandbox',
      '--disable-slash-commands',
      '--output-format', 'stream-json',
      '--print-timeout', '0s'
    ]
    const wrapped = wrapAgyCommandNoBrowser(executable, rawArgs)
    const nodeBinDir = path.dirname(process.execPath)
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: tmpDir,
      env: buildNoBrowserAgyEnv({
        homeDir: os.homedir(),
        tmpDir,
        pathEntries: [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
        proxy
      }),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const stopChild = () => {
      try { process.kill(-child.pid, 'SIGKILL') } catch {
        try { child.kill('SIGKILL') } catch {}
      }
    }
    control.addEventListener('abort', stopChild, {once: true})

    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    child.stdout.on('data', chunk => {
      outBytes += chunk.length
      if (outBytes <= 6 * 1024 * 1024) outChunks.push(chunk)
    })
    child.stderr.on('data', chunk => {
      errBytes += chunk.length
      if (errBytes <= 512 * 1024) errChunks.push(chunk)
    })

    const stepTexts = new Map()
    let activeStep = -1
    const rl = createInterface({input: child.stdout, crlfDelay: Infinity})
    rl.on('line', line => {
      if (!line.startsWith('{')) return
      try {
        const ev = JSON.parse(line)
        if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response') {
          const idx = Number(ev.step_update.step_index ?? 0)
          if (typeof ev.step_update.text_delta === 'string' && ev.step_update.text_delta) {
            const next = (stepTexts.get(idx) || '') + ev.step_update.text_delta
            stepTexts.set(idx, next)
            if (idx >= activeStep) {
              activeStep = idx
              onDelta?.(next, {stepText: '正在生成回复…'})
            }
          }
        }
      } catch {}
    })

    const exited = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, sig) => resolve(code ?? sig))
    })

    let code
    try {
      code = await exited
    } finally {
      rl.close()
      control.removeEventListener('abort', stopChild)
      stopChild()
    }

    if (control.aborted) {
      throw Object.assign(new Error(signal?.aborted ? '用户已停止生成' : '回答生成超时，请稍后重试'), {
        code: signal?.aborted ? 'USER_CANCELLED' : 'CHAT_TIMEOUT'
      })
    }

    const stdout = Buffer.concat(outChunks).toString('utf8')
    const stderr = Buffer.concat(errChunks).toString('utf8')
    const parsed = parseAgyOutput(stdout, {readOnly: true})
    const streamedBest = activeStep >= 0 ? (stepTexts.get(activeStep) || '').trim() : ''
    const reply = (typeof parsed?.response === 'string' && parsed.response.trim())
      ? parsed.response.trim()
      : streamedBest

    if (code !== 0 && !reply) {
      const errDetail = parsed?.error?.message || parsed?.error || stderr.trim().slice(0, 240) || `退出码 ${code}`
      throw new Error(`本机 agy 执行失败：${errDetail}`)
    }
    if (!reply) {
      throw new Error('本机 agy 未返回回答内容')
    }
    const totalTokens = Number(parsed?.usage?.total_tokens || 0)
    return {
      text: reply,
      usage: {
        input_tokens: Math.floor(totalTokens * 0.4),
        output_tokens: Math.ceil(totalTokens * 0.6)
      }
    }
  } finally {
    clearTimeout(maxTimer)
    try { fs.rmSync(tmpDir, {recursive: true, force: true}) } catch {}
  }
}

export function createThrottledEmitter({
  taskId,
  onTransientEvent,
  intervalMs = 32,
  signal = null,
  participantId = null,
  participantRole = null,
  participantExecutor = null
}) {
  if (typeof onTransientEvent !== 'function') {
    return {emit() {}, flush() {}, stop() {}, dispose() {}}
  }
  let lastSentAt = 0
  let lastSentText = ''
  let hasEmittedContent = false
  let pending = null
  let timer = null
  let stopped = Boolean(signal?.aborted)

  const stop = () => {
    stopped = true
    pending = null
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) {
      stop()
    } else {
      signal.addEventListener('abort', stop, {once: true})
    }
  }

  const sendNow = payload => {
    if (stopped || signal?.aborted) {
      stop()
      return
    }
    const nextText = String(payload.partialReply ?? '')
    // Never emit an empty status frame once real content has started
    if (!nextText && hasEmittedContent) {
      return
    }
    lastSentAt = Date.now()
    pending = null
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    let delta = ''
    let offset = 0
    let isReset = false
    if (!nextText) {
      delta = ''
      offset = lastSentText.length
      isReset = false
    } else if (lastSentText.length > 0 && nextText.startsWith(lastSentText)) {
      delta = nextText.slice(lastSentText.length)
      offset = lastSentText.length
      isReset = false
    } else if (lastSentText.length === 0) {
      delta = nextText
      offset = 0
      isReset = true
    } else {
      delta = nextText
      offset = 0
      isReset = true
    }
    if (nextText) {
      lastSentText = nextText
      hasEmittedContent = true
    }
    try {
      onTransientEvent({
        taskId,
        delta,
        offset,
        isReset,
        // Keep partialReply only on initial/reset frames or short frames to avoid O(N^2) JSON broadcasts
        partialReply: (isReset || nextText.length <= 256) ? nextText : '',
        stepText: payload.stepText,
        participantId,
        participantRole,
        participantExecutor
      })
    } catch {}
  }

  return {
    emit(partialReply, stepText = '正在回复…') {
      if (stopped || signal?.aborted) {
        stop()
        return
      }
      const nextText = String(partialReply ?? '')
      // Never emit an empty status frame once real content has started!
      if (!nextText && hasEmittedContent) {
        return
      }
      const payload = {partialReply: nextText, stepText}
      // First-Token Throttle Bypass: emit the FIRST non-empty content delta IMMEDIATELY
      // (eliminating the +32ms stall caused by an earlier empty "正在思考…" status frame!)
      if (nextText && !hasEmittedContent) {
        sendNow(payload)
        return
      }
      const elapsed = Date.now() - lastSentAt
      if (elapsed >= intervalMs) {
        sendNow(payload)
      } else {
        pending = payload
        if (!timer) {
          timer = setTimeout(() => {
            timer = null
            if (stopped || signal?.aborted) {
              stop()
              return
            }
            if (pending) sendNow(pending)
          }, intervalMs - elapsed)
          timer.unref?.()
        }
      }
    },
    flush() {
      if (stopped || signal?.aborted) {
        stop()
        return
      }
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (pending) sendNow(pending)
    },
    stop,
    dispose() {
      stop()
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', stop)
      }
    }
  }
}

function collectCandidates(hubDispatcher, targetAgent, manualOverride) {
  const roleMap = {
    codex: 'codex',
    'codex-readonly': 'codex',
    dsh: 'dsh',
    gemini: 'gemini',
    claude: 'claude'
  }
  const primaryRole = roleMap[targetAgent] || 'dsh'
  const out = []
  const seen = new Set()
  const pushCandidate = cand => {
    const key = `${cand.kind || ''}|${cand.provider || ''}|${cand.model || ''}|${cand.account || ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(cand)
  }

  const addDirectMagpieFallbacks = role => {
    if (role === 'gemini') {
      pushCandidate({kind: 'magpie-http', provider: 'antigravity', model: 'gemini-4-neon', token_limit: 65536})
      pushCandidate({kind: 'magpie-http', provider: 'google-vertex', model: 'gemini-4-neon', token_limit: 65536})
      pushCandidate({kind: 'magpie-http', provider: 'antigravity', model: 'gemini-4-carbon', token_limit: 65536})
    } else if (role === 'claude') {
      pushCandidate({kind: 'magpie-http', provider: 'antigravity', model: 'claude-sonnet-5-5', token_limit: 65536})
      pushCandidate({kind: 'magpie-http', provider: 'antigravity', model: 'claude-opus-5-5', token_limit: 65536})
    }
  }

  const addFromRole = role => {
    if (role === 'gemini' || role === 'claude') {
      addDirectMagpieFallbacks(role)
    }
    try {
      const res = hubDispatcher?.recommend?.(role)
      for (const cand of (res?.candidates || [])) {
        // Never fall back to one-shot `agy -p` CLI spawning for conversational chat turns!
        if (cand.kind === 'agy') continue
        pushCandidate(cand)
      }
    } catch {}
  }

  addFromRole(primaryRole)
  if (!manualOverride) {
    if (primaryRole !== 'dsh') addFromRole('dsh')
    if (primaryRole !== 'codex') addFromRole('codex')
  }
  return out
}

function resolvePreferredNativeModel(hubDispatcher, targetAgent) {
  if (!hubDispatcher || typeof hubDispatcher.recommend !== 'function') return null
  if (targetAgent !== 'gemini' && targetAgent !== 'claude') return null
  try {
    const res = hubDispatcher.recommend(targetAgent)
    const first = res?.candidates?.[0]
    if (first?.model) return String(first.model)
  } catch {}
  return null
}

export async function runJarvisAgentChatTurn({
  task,
  targetAgent,
  capabilityId,
  args = {},
  jarvisLedger = null,
  memoryStore = null,
  memoryInjection = null,
  hubDispatcher = null,
  agentSessionManager = null,
  scopedKeyPool = null,
  onTransientEvent = null,
  gatewayUrl = null,
  signal = null,
  fetchImpl = fetch,
  firstTokenTimeoutMs = null,
  idleTimeoutMs = null,
  maxTimeoutMs = null
}) {
  const started = Date.now()
  const isLocalHardBlock = Boolean(args?.local_only_hard_block || task?.routing_decision?.orchestration_mode === 'local')
  const executionLane = args?.execution_lane === 'deep' ? 'deep' : 'fast'
  const subIntent = args?.sub_intent || null
  const resolvedMemoryInjection = memoryInjection || (memoryStore && typeof memoryStore.buildContextInjection === 'function'
    ? memoryStore.buildContextInjection({
        prompt: stripDirectivePrefix(task?.original_prompt || ''),
        taskId: task?.task_id || null,
        conversationId: task?.external_conversation_id || null,
        scope: args?.memory_scope ?? null,
        scopes: args?.memory_scopes ?? null,
        tags: args?.memory_tags ?? [],
        budgetBytes: args?.memory_budget_bytes ?? null,
        enabledOverride: args?.memory_injection_enabled ?? null
      })
    : null)
  const memoryBlock = resolvedMemoryInjection?.injected ? resolvedMemoryInjection.text : null
  const emitter = createThrottledEmitter({
    taskId: task?.task_id,
    onTransientEvent,
    signal,
    participantId: args?.participant_id || null,
    participantRole: args?.role || null,
    participantExecutor: args?.participant_id ? targetAgent : null
  })

  try {
  // 1. Strict @本地 privacy mode: 0 bytes to any cloud endpoint!
  if (isLocalHardBlock) {
    const localUrl = process.env.JARVIS_LOCAL_LLM_URL || ''
    if (localUrl && isLoopbackHttpUrl(localUrl)) {
      const {messages, plainTextMessages, hasImages} = buildConversationMessages({task, jarvisLedger, memoryBlock})
      emitter.emit('', '正在通过本机离线模型生成回复…')
      const localModel = process.env.JARVIS_LOCAL_LLM_MODEL || 'local-model'
      const localRes = await streamChatViaMagpie({
        gatewayUrl: localUrl,
        apiKey: process.env.JARVIS_LOCAL_LLM_KEY || 'local-only',
        model: localModel,
        messages,
        plainTextMessages,
        hasImages,
        signal,
        fetchImpl,
        onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在生成本地回复…')
      })
      emitter.flush()
      return {
        summary_markdown: localRes.text,
        output_markdown: localRes.text,
        pool_name: `local-offline/${localModel}`,
        input_tokens: Number(localRes.usage?.input_tokens || 0),
        output_tokens: Number(localRes.usage?.output_tokens || 0),
        estimated_cost_usd: 0,
        duration_ms: Date.now() - started
      }
    }
    const notice = [
      '当前已开启 **本地隐私模式（0 字节外发云端）**，已阻止将对话发送到云端模型。',
      '',
      '如需在本机离线直接对话，可配置本机回环模型地址（例如 Ollama：`JARVIS_LOCAL_LLM_URL=http://127.0.0.1:11434`）；如果这条消息不涉及隐私，也可以去掉 `@本地` 直接发送。'
    ].join('\n')
    return {
      summary_markdown: notice,
      output_markdown: notice,
      pool_name: 'local-privacy-guard',
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_usd: 0,
      duration_ms: Date.now() - started
    }
  }

  // 2. Image generation shortcut (CloudBase if configured -> local Magpie native gpt-image-2 / gemini-3.1-flash-image)
  if (targetAgent === 'image') {
    const prompt = stripDirectivePrefix(task?.original_prompt || '')
    if (hubDispatcher?.executors?.['cloudbase-image'] && cloudbaseImageAvailable()) {
      emitter.emit('', '正在生成图片…')
      const wsDir = jarvisLedger ? jarvisLedger.taskWorkspaceDir(task.task_id) : os.tmpdir()
      fs.mkdirSync(path.join(wsDir, 'outputs'), {recursive: true})
      const imgRes = await hubDispatcher.executors['cloudbase-image']({
        task: {id: task.task_id, title: prompt.slice(0, 48), objective: prompt, task_type: 'image', spec: {count: 1}},
        workspace: wsDir,
        brief: prompt,
        signal,
        log: () => {}
      })
      if (!imgRes?.error) {
        const outDir = path.join(wsDir, 'outputs')
        const files = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter(f => /\.(png|jpe?g|webp)$/i.test(f)) : []
        const summary = files.length > 0
          ? `图片已生成完成，保存在任务输出目录中：${files.map(f => `\`outputs/${f}\``).join('、')}。`
          : (imgRes?.detail || '图片生成已完成。')
        return {
          summary_markdown: summary,
          output_markdown: summary,
          pool_name: 'image-gen',
          input_tokens: 0,
          output_tokens: 0,
          estimated_cost_usd: 0,
          duration_ms: Date.now() - started
        }
      }
    }
    if (hubDispatcher || gatewayUrl) {
      const baseGw = resolveGatewayBaseUrl(hubDispatcher, gatewayUrl)
      const imgOut = await runMagpieImageGeneration({
        prompt,
        task,
        jarvisLedger,
        gatewayUrl: baseGw,
        signal,
        fetchImpl,
        onStatus: step => emitter.emit('', step)
      })
      emitter.flush()
      return {
        ...imgOut,
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: 0,
        duration_ms: Date.now() - started
      }
    }
    throw Object.assign(
      new Error('当前未配置可用的生图渠道，请先在设置中配置图片生成服务，或直接描述需要文字创作的内容。'),
      {code: 'IMAGE_CHANNEL_UNAVAILABLE'}
    )
  }

  const runMagpieFastStream = async () => {
    if (!hubDispatcher && !gatewayUrl) return null
    const {messages, plainTextMessages, hasImages} = buildConversationMessages({task, jarvisLedger, memoryBlock})
    const manualOverride = Boolean(task?.routing_decision?.manual_override)
    const gwInfo = getGatewayLoopbackInfo(hubDispatcher, gatewayUrl)
    const baseGatewayUrl = gwInfo.baseUrl
    const openLoopback = isLoopbackHttpUrl(baseGatewayUrl) && gwInfo.open
    const useFastPool = executionLane === 'fast' && Boolean(scopedKeyPool)
    // On open loopback Fast-Lane, skip wasted hubDispatcher.recommend() on the hot path (0ms overhead);
    // only pull recommended routes lazily if direct loopback flash presets all fail.
    let candidates = useFastPool
      ? selectFastLaneCandidates({
          hubDispatcher,
          targetAgent,
          subIntent,
          hasImages,
          manualOverride,
          openLoopback,
          includeRecommended: !openLoopback
        })
      : collectCandidates(hubDispatcher, targetAgent, manualOverride)

    if (candidates.length === 0 && useFastPool && openLoopback) {
      candidates = selectFastLaneCandidates({
        hubDispatcher,
        targetAgent,
        subIntent,
        hasImages,
        manualOverride,
        openLoopback,
        includeRecommended: true
      })
    }

    if (candidates.length === 0) return null

    const streamTimeouts = {
      firstTokenTimeoutMs: Number(firstTokenTimeoutMs) > 0
        ? Number(firstTokenTimeoutMs)
        : (executionLane === 'fast' ? 22_000 : 45_000),
      ...(Number(idleTimeoutMs) > 0 ? {idleTimeoutMs: Number(idleTimeoutMs)} : {}),
      ...(Number(maxTimeoutMs) > 0 ? {maxTimeoutMs: Number(maxTimeoutMs)} : {})
    }
    const errors = []
    const triedKeys = new Set()
    const candKey = c => `${c.kind || ''}|${c.provider || ''}|${c.model || ''}|${c.account || ''}`

    const tryCandidateList = async list => {
    for (const cand of list.slice(0, 6)) {
      const ck = candKey(cand)
      if (triedKeys.has(ck)) continue
      triedKeys.add(ck)
      if (signal?.aborted) {
        throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
      }
      try {
        if (cand.kind === 'direct-openai') {
          const directCfg = typeof hubDispatcher?.directConfig === 'function' ? hubDispatcher.directConfig() : null
          if (!directCfg?.baseURL || !directCfg?.apiKey) {
            throw new Error('直连模型配置不完整')
          }
          emitter.emit('', '正在极速生成回复…')
          const directBase = directCfg.baseURL.replace(/\/v1\/?$/, '')
          const res = await streamChatViaMagpie({
            gatewayUrl: directBase,
            apiKey: directCfg.apiKey,
            model: cand.model,
            messages,
            plainTextMessages,
            hasImages,
            reasoningEffort: cand.reasoning_effort || null,
            signal,
            fetchImpl,
            ...streamTimeouts,
            onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在生成回复…')
          })
          emitter.flush()
          return {
            summary_markdown: res.text,
            output_markdown: res.text,
            pool_name: `direct/${cand.model}`,
            input_tokens: Number(res.usage?.input_tokens || 0),
            output_tokens: Number(res.usage?.output_tokens || 0),
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }

        const fullModel = `${cand.provider}/${cand.model}`
        // Fast loopback route on open local Magpie gateway (0 child-process spawns, <1s TTFT)
        if (cand.kind === 'magpie-loopback' && openLoopback) {
          emitter.emit('', '正在极速生成回复…')
          const res = await streamChatViaMagpie({
            gatewayUrl: baseGatewayUrl,
            apiKey: null,
            model: fullModel,
            messages,
            plainTextMessages,
            hasImages,
            reasoningEffort: cand.reasoning_effort || null,
            signal,
            fetchImpl,
            ...streamTimeouts,
            onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在回复…')
          })
          emitter.flush()
          return {
            summary_markdown: res.text,
            output_markdown: res.text,
            pool_name: `fast-lane/${fullModel}`,
            input_tokens: Number(res.usage?.input_tokens || Math.ceil(JSON.stringify(plainTextMessages).length / 3)),
            output_tokens: Number(res.usage?.output_tokens || Math.ceil(res.text.length / 2)),
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }

        if (!hubDispatcher?.gateway || typeof hubDispatcher.gateway.issue !== 'function') {
          if (openLoopback) {
            emitter.emit('', '正在极速生成回复…')
            const res = await streamChatViaMagpie({
              gatewayUrl: baseGatewayUrl,
              apiKey: null,
              model: fullModel,
              messages,
              plainTextMessages,
              hasImages,
              reasoningEffort: cand.reasoning_effort || null,
              signal,
              fetchImpl,
              ...streamTimeouts,
              onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在回复…')
            })
            emitter.flush()
            return {
              summary_markdown: res.text,
              output_markdown: res.text,
              pool_name: `fast-lane/${fullModel}`,
              input_tokens: Number(res.usage?.input_tokens || Math.ceil(JSON.stringify(plainTextMessages).length / 3)),
              output_tokens: Number(res.usage?.output_tokens || Math.ceil(res.text.length / 2)),
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }
          throw new Error('Magpie 网关密钥签发器不可用')
        }

        const routeSpec = {
          ...cand,
          token_limit: Number.isSafeInteger(cand.token_limit) && cand.token_limit > 0 ? cand.token_limit : 32768
        }
        emitter.emit('', '正在思考…')
        let issued = null
        let pooled = false
        try {
          if (scopedKeyPool) {
            issued = await scopedKeyPool.acquire(routeSpec)
            pooled = true
          } else {
            const runId = `jarvis-${randomUUID().slice(0, 10)}`
            issued = await hubDispatcher.gateway.issue(runId, routeSpec, {timeoutMs: 180_000})
          }
          const res = await streamChatViaMagpie({
            gatewayUrl: baseGatewayUrl,
            apiKey: issued.key,
            model: fullModel,
            messages,
            plainTextMessages,
            hasImages,
            reasoningEffort: cand.reasoning_effort || null,
            signal,
            fetchImpl,
            ...streamTimeouts,
            onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在回复…')
          })
          emitter.flush()
          return {
            summary_markdown: res.text,
            output_markdown: res.text,
            pool_name: pooled ? `fast-lane/${fullModel}` : fullModel,
            input_tokens: Number(res.usage?.input_tokens || Math.ceil(JSON.stringify(plainTextMessages).length / 3)),
            output_tokens: Number(res.usage?.output_tokens || Math.ceil(res.text.length / 2)),
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        } catch (err) {
          if (pooled && (err?.httpStatus === 401 || err?.httpStatus === 403 || err?.httpStatus === 429)) {
            scopedKeyPool?.invalidate(routeSpec)
          }
          throw err
        } finally {
          if (!pooled && issued?.id) {
            await hubDispatcher.gateway.revoke(issued.id).catch(() => {})
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'USER_CANCELLED') {
          throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
        }
        errors.push(`${cand.provider || cand.kind}/${cand.model}: ${err?.message || '调用失败'}`)
      }
    }
    return null
    }

    const firstPass = await tryCandidateList(candidates)
    if (firstPass) return firstPass

    if (useFastPool && openLoopback) {
      const fallbackCandidates = selectFastLaneCandidates({
        hubDispatcher,
        targetAgent,
        subIntent,
        hasImages,
        manualOverride,
        openLoopback,
        includeRecommended: true
      })
      const secondPass = await tryCandidateList(fallbackCandidates)
      if (secondPass) return secondPass
    }
    return {__failedErrors: errors}
  }

  // 3. Adaptive Dual-Lane Dispatch:
  // - Fast-Lane (default for daily Q&A / writing / translation / SVG / diagrams / vision):
  //   Direct Magpie HTTP SSE first (<1s TTFT, <250 sys tokens) -> automatic fallback to native agent session!
  // - Deep-Lane (coding / repo worktree / explicit @深度):
  //   Persistent Native Agent Session first (DSH WS / Codex app-server / Antigravity ACP) -> Magpie HTTP SSE failover!
  const errors = []
  const preferFastLaneFirst = executionLane !== 'deep' && Boolean(hubDispatcher || gatewayUrl)

  if (preferFastLaneFirst) {
    const fastOut = await runMagpieFastStream()
    if (fastOut && !fastOut.__failedErrors) {
      return fastOut
    }
    if (fastOut?.__failedErrors) {
      errors.push(...fastOut.__failedErrors)
    }
    // Seamless failover to native persistent agent session if Fast-Lane failed
    if (agentSessionManager && !gatewayUrl) {
      try {
        const preferredModel = resolvePreferredNativeModel(hubDispatcher, targetAgent)
        const nativeRes = await agentSessionManager.runTurn({
          targetAgent,
          task,
          jarvisLedger,
          memoryBlock,
          preferredModel,
          signal,
          onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在生成回复…')
        })
        emitter.flush()
        return nativeRes
      } catch (err) {
        if (signal?.aborted || err?.code === 'USER_CANCELLED') {
          throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
        }
        errors.push(`native/${targetAgent}: ${err?.message || '原生会话通道暂不可用'}`)
      }
    }
  } else {
    // Deep-Lane (or tests with agentSessionManager only): Native Persistent Agent Session first
    let nativeFailureMessage = null
    if (agentSessionManager && !gatewayUrl) {
      try {
        const preferredModel = resolvePreferredNativeModel(hubDispatcher, targetAgent)
        const nativeRes = await agentSessionManager.runTurn({
          targetAgent,
          task,
          jarvisLedger,
          memoryBlock,
          preferredModel,
          signal,
          onDelta: (text, meta) => emitter.emit(text, meta?.stepText || '正在生成回复…')
        })
        emitter.flush()
        return nativeRes
      } catch (err) {
        if (signal?.aborted || err?.code === 'USER_CANCELLED') {
          throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
        }
        nativeFailureMessage = err?.message || '原生会话通道暂不可用'
        errors.push(`native/${targetAgent}: ${nativeFailureMessage}`)
      }
    }
    if (hubDispatcher || gatewayUrl) {
      const sseOut = await runMagpieFastStream()
      if (sseOut && !sseOut.__failedErrors) {
        return sseOut
      }
      if (sseOut?.__failedErrors) {
        errors.push(...sseOut.__failedErrors)
      }
    } else if (nativeFailureMessage) {
      throw Object.assign(
        new Error(`直连 ${targetAgent} 会话失败：${nativeFailureMessage}`),
        {code: 'NATIVE_AGENT_UNAVAILABLE'}
      )
    }
  }

  if (!hubDispatcher && !agentSessionManager && !gatewayUrl) {
    throw Object.assign(
      new Error('当前对话服务尚未连接模型调度网关，请确认本机 Hub 服务运行正常后重试。'),
      {code: 'HUB_DISPATCHER_UNAVAILABLE'}
    )
  }

  throw Object.assign(
    new Error(`获取回复失败（已尝试 ${errors.length} 个通道）：${errors[0] || '上游服务暂时不可用'}`),
    {code: 'AGENT_CHAT_FAILED'}
  )
  } finally {
    emitter.dispose()
  }
}
