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
import {toOpenAIToolsPayload} from './core-tools.mjs'
import {
  getGatewayLoopbackInfo,
  resolveFastLaneFetch,
  resolveGatewayBaseUrl,
  runMagpieImageGeneration,
  selectFastLaneCandidates
} from './fast-lane-pool.mjs'
import {
  HarnessDispatcher,
  PHANTOM_APPROVAL_OR_TOOL_CLAIM_RE,
  TaskRelayController,
  assertRound11HoldGuard,
  buildRelayBossDecision,
  classifyButlerDispatchIntent,
  detectSemanticFailure,
  extractMediaDownloadRequest,
  normalizeHarnessId,
  parseToolOutputJson,
  wrapSubordinateOutputAsButler
} from './harness-dispatcher.mjs'
import {VERIFIED_NATURAL_LANGUAGE_APPROVAL} from './permissions.mjs'
import {
  CloudPrivacyFirewall,
  OutputScrubber,
  TaintTracker,
  assertLocalAirgapLoopbackOnly,
  createAirgappedFetch
} from './security-firewall.mjs'
import {
  JARVIS_STATIC_SOUL_PROMPT,
  detectClashMutationAttempt,
  formatTurnTailMemoryContext,
  getCompiledSoulPrompt
} from './soul-compiler.mjs'

export {resolveGatewayBaseUrl}

export const JARVIS_CHAT_SYSTEM_PROMPT = JARVIS_STATIC_SOUL_PROMPT
export const MAX_REACT_ROUNDS = 6

const HARD_SECURITY_ABORT_CODES = new Set([
  'TAINTED_TIER3_FORBIDDEN',
  'TAINTED_ARBITRARY_EGRESS_BLOCKED',
  'LOCAL_AIRGAP_VIOLATION',
  'CLOUD_EGRESS_PRIVATE_KEY_BLOCKED',
  'CLOUD_EGRESS_CN_ID_BLOCKED',
  'CLOUD_EGRESS_BANK_CARD_BLOCKED',
  'MEMORY_FAMILY_PRIVACY_FORBIDDEN',
  'SENSITIVE_PATH_FORBIDDEN',
  'FORBIDDEN_MEDIA_EXTENSION',
  'MEDIA_SSRF_PRIVATE_IP_BLOCKED',
  'INSUFFICIENT_DISK_RESERVE_15GIB',
  'CLASH_CONFIG_READONLY_FORBIDDEN',
  'RAW_SHELL_FORBIDDEN',
  'VAULT_HOST_FORBIDDEN',
  'VAULT_REDIRECT_BLOCKED'
])

const DIRECTIVE_PREFIX_RE = /^(?:@(?:深度|agent|双盲|评审|并行|本地|codex|gemini|agy|antigravity|opencode|open-code|agent-console|dsh|claude|mac|win|cloud|gpu|image)|\/(?:deep|blind|review|parallel|local)|\/agent\s+(?:codex|gemini|agy|antigravity|opencode|dsh|claude|mac))\s*/i
const PRIOR_TURN_REFUSAL_POISON_RE = /(?:无法联网|不能联网|无法访问互联网|无法获取实时|无法查询实时|请(?:您)?提供.{0,18}(?:网址|URL|链接)|获取回复失败|多路自动接力均受阻|原生会话通道暂不可用|没有可用的生图渠道|无法(?:直接)?生成.{0,16}(?:图片|图像|照片)|抱歉[，,]?\s*我(?:目前)?无法完成(?:这个|该|此)操作)/i
const RAW_TOOL_CALL_MARKUP_RE = /<\/?tool_call\b|<[｜|]\s*DSML\s*[｜|]|<[｜|]\s*tool[\s_▁]calls?[\s_▁](?:begin|end)|<\/?function_calls\b/i
const STREAM_TOOL_MARKUP_START_RE = /<\/?tool_call\b|<[｜|]\s*DSML\s*[｜|]|<[｜|]\s*tool[\s_▁]call|<\/?function_calls\b/i
const STREAM_PARTIAL_TAG_TAIL_RE = /<(?:\/?t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?|[｜|](?:\s*D(?:S(?:M(?:L)?)?)?|\s*t(?:o(?:o(?:l)?)?)?)?|\/?f(?:u(?:n(?:c(?:t(?:i(?:o(?:n(?:_(?:c(?:a(?:l(?:l(?:s)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i
const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|typescript|x-yaml|yaml|sql|x-sh))/i
const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|log|js|mjs|cjs|ts|tsx|jsx|swift|py|go|rs|java|kt|c|h|cpp|hpp|sh|zsh|css|html|sql)$/i
const IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i
const MAX_TEXT_ATTACHMENT_BYTES = 24 * 1024
const MAX_IMAGE_ATTACHMENT_BYTES = 6 * 1024 * 1024
const DEEPSEEK_FLASH_MODEL_RE = /deepseek-v4(?:\.1)?-flash/i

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

/**
 * Builds multi-turn conversation messages with a 100% BYTE-STABLE static `messages[0]`!
 * Fixes JBUG-21 / H-42: dynamic `memoryBlock` is placed in the turn-tail user message, NEVER concatenated into `messages[0]`.
 */
export function buildConversationMessages({
  task,
  jarvisLedger = null,
  systemPrompt = null,
  memoryBlock = null,
  maxHistoryTurns = 8,
  maxHistoryChars = 24000
}) {
  // CRITICAL: messages[0] is strictly byte-stable between persona edits so KV Prompt Cache stays >= 90%,
  // while mtime-based edits in ~/.jarvis/persona/*.md hot-reload automatically without restarting Hub!
  const effectiveSystemPrompt = typeof systemPrompt === 'string' && systemPrompt.length > 0
    ? systemPrompt
    : getCompiledSoulPrompt()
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
      const rawA = String(prev.summary_markdown ?? prev.final_result?.summary_markdown ?? '').trim()
      if (!q || !rawA) continue
      // Isolate Turn-N single-point failures/refusals or leaked raw <tool_call>/<｜DSML｜> markup so they NEVER poison Turn N+1
      const a = (PRIOR_TURN_REFUSAL_POISON_RE.test(rawA) || RAW_TOOL_CALL_MARKUP_RE.test(rawA))
        ? '[前序通道单点受阻已隔离，本轮已恢复独立执行]'
        : rawA
      const pairChars = q.length + a.length
      if (historyPairs.length > 0 && totalChars + pairChars > maxHistoryChars) break
      totalChars += pairChars
      historyPairs.unshift([q, a])
    }

    // Preserve context if the immediately preceding turn paused in awaiting_confirmation
    if (typeof jarvisLedger.listConversationTasks === 'function') {
      try {
        const recentTasks = jarvisLedger.listConversationTasks(convId, {limit: 4})
        const latestPending = recentTasks
          .filter(t => t && t.task_id !== task?.task_id && t.status === 'awaiting_confirmation')
          .pop()
        if (latestPending) {
          const pq = stripDirectivePrefix(latestPending.original_prompt || '')
          const pa = String(
            latestPending.pending_confirmation?.action_scope?.summary ||
            latestPending.final_result?.summary_markdown ||
            '已生成二次确认卡片，等待主人确认或继续新指令。'
          ).trim()
          if (pq && pa) {
            historyPairs.push([pq, `[待二次确认] ${pa}`])
          }
        }
      } catch {}
    }

    for (const [q, a] of historyPairs) {
      messages.push({role: 'user', content: q})
      messages.push({role: 'assistant', content: a})
      plainTextMessages.push({role: 'user', content: q})
      plainTextMessages.push({role: 'assistant', content: a})
    }
  }

  const textSections = []
  const tailMemory = formatTurnTailMemoryContext(memoryBlock)
  if (tailMemory) {
    textSections.push(tailMemory)
  }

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

function extractUsageFromOpenAI(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null
  const hasCachedField = (
    rawUsage.prompt_tokens_details?.cached_tokens !== undefined ||
    rawUsage.prompt_cache_hit_tokens !== undefined ||
    rawUsage.cache_read_input_tokens !== undefined ||
    rawUsage.input_tokens_details?.cached_tokens !== undefined
  )
  const cachedVal = Number(
    rawUsage.prompt_tokens_details?.cached_tokens ??
    rawUsage.prompt_cache_hit_tokens ??
    rawUsage.cache_read_input_tokens ??
    rawUsage.input_tokens_details?.cached_tokens ??
    0
  ) || 0
  return {
    input_tokens: Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0) || 0,
    output_tokens: Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0) || 0,
    ...(hasCachedField ? {cached_input_tokens: cachedVal} : {})
  }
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
    const choice = obj?.choices?.[0]
    const delta = choice?.delta
    const message = choice?.message
    const usage = extractUsageFromOpenAI(obj?.usage)
    const toolCallsDelta = Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0
      ? delta.tool_calls
      : null
    const messageToolCalls = Array.isArray(message?.tool_calls) && message.tool_calls.length > 0
      ? message.tool_calls
      : null
    return {
      done: false,
      textDelta: typeof delta?.content === 'string' ? delta.content : '',
      reasoningDelta: typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '',
      toolCallsDelta,
      messageToolCalls,
      finishReason: choice?.finish_reason || null,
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
      const usage = extractUsageFromOpenAI(resp.usage)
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
    if (m.role === 'system' || m.role === 'tool') continue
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

function normalizeToolCallsList(rawList = []) {
  const out = []
  for (let i = 0; i < rawList.length; i++) {
    const tc = rawList[i]
    const fnName = String(tc?.function?.name || '').trim()
    if (!fnName) continue
    out.push({
      id: tc.id ? String(tc.id) : `call_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      type: 'function',
      function: {
        name: fnName,
        arguments: typeof tc.function?.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments || {})
      }
    })
  }
  return out
}

function parseRelaxedJsonObject(raw) {
  let s = String(raw || '').trim()
  if (!s) return null
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const tryParse = candidate => {
    try {
      const v = JSON.parse(candidate)
      return v && typeof v === 'object' ? v : null
    } catch {
      return null
    }
  }
  const direct = tryParse(s)
  if (direct) return direct
  // Tolerate trailing commas or slightly truncated tail brace
  const noTrailing = s.replace(/,\s*([}\]])/g, '$1')
  const second = tryParse(noTrailing)
  if (second) return second
  const firstBrace = noTrailing.indexOf('{')
  const lastBrace = noTrailing.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(noTrailing.slice(firstBrace, lastBrace + 1))
  }
  return null
}

function coerceDsmlParamValue(rawVal, stringAttr) {
  const txt = String(rawVal ?? '')
  const isExplicitString = String(stringAttr || '').toLowerCase() === 'true'
  if (isExplicitString) return txt
  const trimmed = txt.trim()
  if (!trimmed) return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) return n
  }
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { return JSON.parse(trimmed) } catch {}
  }
  return txt
}

/**
 * Strips complete or in-progress raw tool-call XML/DSML markup while streaming so
 * `<tool_call>` / `<｜DSML｜ invoke>` NEVER flashes into the user's bubble (`JBUG-43`).
 */
export function sanitizeStreamingToolMarkup(text) {
  const raw = String(text ?? '')
  if (!raw) return {visibleText: '', suppressingToolMarkup: false}
  const startMatch = STREAM_TOOL_MARKUP_START_RE.exec(raw)
  if (startMatch) {
    const prefix = raw.slice(0, startMatch.index).trimEnd()
    return {visibleText: prefix, suppressingToolMarkup: true}
  }
  // Hold back partial opening tag prefix like `<tool_` or `<｜DS` at stream tail
  const tailMatch = STREAM_PARTIAL_TAG_TAIL_RE.exec(raw)
  if (tailMatch && tailMatch[0].length >= 2) {
    return {visibleText: raw.slice(0, tailMatch.index), suppressingToolMarkup: false}
  }
  return {visibleText: raw, suppressingToolMarkup: false}
}

/**
 * Recovers text-embedded tool calls emitted by OpenAI-compatible gateways (e.g. SiliconFlow DeepSeek V4.1 Flash)
 * in Hermes `<tool_call>{...}</tool_call>`, DeepSeek DSML `<｜DSML｜ invoke name="...">`,
 * DeepSeek V3 `<｜tool▁calls▁begin｜>...`, or XML `<function_calls><invoke>` formats (`JBUG-43`).
 * Strictly filters against `allowedToolNames` when provided so TaintTracker / Tier-3 security boundaries remain airtight.
 */
export function extractTextEmbeddedToolCalls(rawText, allowedToolNames = null) {
  const text = String(rawText ?? '')
  const hadToolMarkup = RAW_TOOL_CALL_MARKUP_RE.test(text)
  if (!hadToolMarkup) {
    return {toolCalls: [], cleanedText: text.trim(), hadToolMarkup: false}
  }

  const allowed = allowedToolNames instanceof Set
    ? allowedToolNames
    : (Array.isArray(allowedToolNames) ? new Set(allowedToolNames) : null)

  const rawCalls = []
  const pushCall = (name, argsObj) => {
    const fnName = String(name || '').trim()
    if (!fnName) return
    if (allowed && !allowed.has(fnName)) return
    const safeArgs = (argsObj && typeof argsObj === 'object')
      ? JSON.stringify(argsObj)
      : (typeof argsObj === 'string' && argsObj.trim() ? argsObj.trim() : '{}')
    rawCalls.push({
      id: `call_rec_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'function',
      function: {name: fnName, arguments: safeArgs}
    })
  }

  let cleaned = text

  // 1. Hermes / Qwen / OpenAI-gateway XML `<tool_call> ...JSON... </tool_call>` (or unclosed tail)
  const hermesRe = /<tool_call\b[^>]*>([\s\S]*?)(?:<\/tool_call>|$)/gi
  cleaned = cleaned.replace(hermesRe, (_m, inner) => {
    const parsed = parseRelaxedJsonObject(inner)
    if (parsed) {
      const fnName = parsed.name || parsed.function?.name || parsed.tool
      const fnArgs = parsed.arguments ?? parsed.function?.arguments ?? parsed.parameters ?? parsed.input ?? {}
      pushCall(fnName, fnArgs)
    }
    return ''
  })

  // 2. DeepSeek native DSML `<｜DSML｜ calls> ... <｜DSML｜ invoke name="fn"> ... </｜DSML｜ invoke> ... </｜DSML｜ calls>`
  const dsmlInvokeRe = /<[｜|]\s*DSML\s*[｜|]\s*invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/[｜|]\s*DSML\s*[｜|]\s*invoke\s*>|$)/gi
  for (const m of text.matchAll(dsmlInvokeRe)) {
    const fnName = m[1]
    const body = m[2] || ''
    const params = {}
    const paramRe = /<[｜|]\s*DSML\s*[｜|]\s*parameter\s+([^>]+)>([\s\S]*?)<\/[｜|]\s*DSML\s*[｜|]\s*parameter\s*>/gi
    for (const pm of body.matchAll(paramRe)) {
      const attrStr = pm[1] || ''
      const nameM = attrStr.match(/\bname\s*=\s*["']([^"']+)["']/i)
      const strM = attrStr.match(/\bstring\s*=\s*["']([^"']+)["']/i)
      if (nameM?.[1]) {
        params[nameM[1]] = coerceDsmlParamValue(pm[2], strM?.[1])
      }
    }
    pushCall(fnName, params)
  }
  cleaned = cleaned
    .replace(/<[｜|]\s*DSML\s*[｜|]\s*(?:function_)?calls[^>]*>[\s\S]*?(?:<\/[｜|]\s*DSML\s*[｜|]\s*(?:function_)?calls\s*>|$)/gi, '')
    .replace(/<\/?[｜|]\s*DSML\s*[｜|][^>]*>/gi, '')

  // 3. DeepSeek V3 token tags `<｜tool▁call▁begin｜>function<｜tool▁sep｜>NAME\n```json\n{...}\n```<｜tool▁call▁end｜>`
  const dsV3Re = /<[｜|]\s*tool[\s_▁]call[\s_▁]begin\s*[｜|]>[\s\S]*?<[｜|]\s*tool[\s_▁]sep\s*[｜|]>\s*([A-Za-z0-9_.\-]+)([\s\S]*?)(?:<[｜|]\s*tool[\s_▁]call[\s_▁]end\s*[｜|]>|$)/gi
  for (const m of text.matchAll(dsV3Re)) {
    const fnName = m[1]
    const parsedArgs = parseRelaxedJsonObject(m[2]) || {}
    pushCall(fnName, parsedArgs)
  }
  cleaned = cleaned
    .replace(/<[｜|]\s*tool[\s_▁]calls?[\s_▁]begin\s*[｜|]>[\s\S]*?(?:<[｜|]\s*tool[\s_▁]calls?[\s_▁]end\s*[｜|]>|$)/gi, '')
    .replace(/<[｜|]\s*tool[\s_▁][a-z_▁]+\s*[｜|]>/gi, '')

  // 4. Generic XML `<function_calls><invoke name="..."><parameter name="...">...</parameter></invoke></function_calls>`
  const xmlInvokeRe = /<invoke\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/invoke>/gi
  if (/<function_calls\b/i.test(text)) {
    for (const m of text.matchAll(xmlInvokeRe)) {
      const fnName = m[1]
      const body = m[2] || ''
      const params = {}
      const pRe = /<parameter\s+name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/gi
      for (const pm of body.matchAll(pRe)) {
        if (pm[1]) params[pm[1]] = coerceDsmlParamValue(pm[2], 'false')
      }
      pushCall(fnName, params)
    }
    cleaned = cleaned.replace(/<function_calls\b[^>]*>[\s\S]*?(?:<\/function_calls>|$)/gi, '')
  }

  // Strip any stray orphan closing tags like `</tool_call>`
  cleaned = cleaned
    .replace(/<\/?(?:tool_call|function_calls)\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return {
    toolCalls: normalizeToolCallsList(rawCalls),
    cleanedText: cleaned,
    hadToolMarkup: true
  }
}

function extractNonStreamText(endpoint, json) {
  if (!json || typeof json !== 'object') return {text: '', toolCalls: [], usage: null, error: null}
  if (json.error) {
    return {
      text: '',
      toolCalls: [],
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
    return {text, toolCalls: [], usage: extractUsageFromOpenAI(json.usage), error: null}
  }

  const msg = json?.choices?.[0]?.message
  const content = msg?.content
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map(p => p?.text || '').join('') : '')
  const toolCalls = Array.isArray(msg?.tool_calls) ? normalizeToolCallsList(msg.tool_calls) : []
  return {text, toolCalls, usage: extractUsageFromOpenAI(json.usage), error: null}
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

  const toolCallSlots = new Map()
  const mergeToolCallsDelta = deltas => {
    for (const tc of deltas) {
      const idx = Number.isInteger(tc?.index) ? tc.index : toolCallSlots.size
      const prev = toolCallSlots.get(idx) || {id: '', type: 'function', function: {name: '', arguments: ''}}
      if (tc?.id) prev.id = String(tc.id)
      if (tc?.function?.name) prev.function.name += String(tc.function.name)
      if (typeof tc?.function?.arguments === 'string') prev.function.arguments += tc.function.arguments
      toolCallSlots.set(idx, prev)
    }
  }

  const finalizeToolCalls = () => {
    const ordered = [...toolCallSlots.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => slot)
    return normalizeToolCallsList(ordered)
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
        if (parsed.text.trim() || parsed.toolCalls.length > 0) {
          const safeStream = sanitizeStreamingToolMarkup(parsed.text)
          if (safeStream.suppressingToolMarkup) {
            onDelta?.(safeStream.visibleText, {stepText: '正在调度本机工具…'})
          } else if (safeStream.visibleText.trim()) {
            onDelta?.(safeStream.visibleText, {isComplete: true})
          }
          return {text: parsed.text.trim(), toolCalls: parsed.toolCalls, usage: parsed.usage}
        }
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e
      }
      let acc = ''
      let fallbackFinal = ''
      let usage = null
      const lineParser = endpoint === 'responses' ? parseResponsesSseLine : parseOpenAISseLine
      for (const ln of raw.split(/\r?\n/)) {
        const ev = lineParser(ln)
        if (!ev) continue
        if (ev.error) throw new Error(ev.error)
        if (ev.textDelta) acc += ev.textDelta
        if (ev.toolCallsDelta) mergeToolCallsDelta(ev.toolCallsDelta)
        if (ev.messageToolCalls) mergeToolCallsDelta(ev.messageToolCalls.map((t, index) => ({...t, index})))
        if (ev.finalText) fallbackFinal = ev.finalText
        if (ev.usage) usage = ev.usage
      }
      const outText = (acc || fallbackFinal).trim()
      const outTools = finalizeToolCalls()
      if (!outText && outTools.length === 0) throw new Error('模型未返回有效文本内容')
      if (outText) {
        const safeOut = sanitizeStreamingToolMarkup(outText)
        if (safeOut.suppressingToolMarkup) {
          onDelta?.(safeOut.visibleText, {stepText: '正在调度本机工具…'})
        } else if (safeOut.visibleText) {
          onDelta?.(safeOut.visibleText, {isComplete: true})
        }
      }
      return {text: outText, toolCalls: outTools, usage}
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    const lineParser = endpoint === 'responses' ? parseResponsesSseLine : parseOpenAISseLine
    let buffer = ''
    let accText = ''
    let finalText = ''
    let usage = null
    let sawReasoning = false
    let sawToolStatus = false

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
      if (!trimmed || trimmed.startsWith(':')) return
      const ev = lineParser(trimmed)
      if (!ev) return
      if (ev.error) throw new Error(ev.error)
      if (ev.usage) usage = ev.usage
      const hasContent = Boolean(ev.textDelta || ev.reasoningDelta || ev.finalText || ev.toolCallsDelta || ev.messageToolCalls)
      if (hasContent) {
        markFirstToken()
        resetIdle()
      } else if (ev.done) {
        resetIdle()
      }
      if (ev.toolCallsDelta) {
        mergeToolCallsDelta(ev.toolCallsDelta)
        if (!accText && !sawToolStatus) {
          sawToolStatus = true
          onDelta?.('', {stepText: '正在调度本机工具…'})
        }
      }
      if (ev.messageToolCalls) {
        mergeToolCallsDelta(ev.messageToolCalls.map((t, index) => ({...t, index})))
      }
      if (ev.textDelta) {
        accText += ev.textDelta
        const safe = sanitizeStreamingToolMarkup(accText)
        if (safe.suppressingToolMarkup) {
          if (!sawToolStatus) {
            sawToolStatus = true
            onDelta?.(safe.visibleText, {stepText: '正在调度本机工具…'})
          }
        } else {
          onDelta?.(safe.visibleText, {stepText: '正在生成回复…'})
        }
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
    const toolCalls = finalizeToolCalls()
    if (!reply && toolCalls.length === 0) {
      throw new Error('模型流式响应已结束但未返回文本内容')
    }
    return {text: reply, toolCalls, usage}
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
  enableThinking = null,
  tools = null,
  parallelToolCalls = true,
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
    'User-Agent': 'jarvis/chat-runner-v2'
  }
  const isDeepSeekFlash = DEEPSEEK_FLASH_MODEL_RE.test(String(model || ''))
  // H-42 / JBUG-21: NEVER send reasoning_effort: 'low' (especially to DeepSeek Flash) — destroys 97% Prompt Cache!
  const safeEffort = isDeepSeekFlash || reasoningEffort === 'low' ? null : reasoningEffort
  const shouldDisableThinking = isDeepSeekFlash && enableThinking === false
  const hasToolMessages = Array.isArray(messages) && messages.some(m => m?.role === 'tool' || Array.isArray(m?.tool_calls))
  const hasActiveTools = Array.isArray(tools) && tools.length > 0

  const preferResponses = String(model || '').startsWith('codex/') && !hasActiveTools && !hasToolMessages
  const attempts = preferResponses
    ? [
        {endpoint: 'responses', url: `${base}/v1/responses`, msgs: messages, effort: safeEffort, useTools: false, disableThinking: false, omitParallelToolCalls: false},
        ...(safeEffort ? [{endpoint: 'responses', url: `${base}/v1/responses`, msgs: messages, effort: null, useTools: false, disableThinking: false, omitParallelToolCalls: false}] : []),
        {endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null, useTools: false, disableThinking: false, omitParallelToolCalls: false},
        ...(hasImages ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: plainTextMessages, effort: null, useTools: false, disableThinking: false, omitParallelToolCalls: false}] : [])
      ]
    : [
        {endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: safeEffort, useTools: hasActiveTools, disableThinking: shouldDisableThinking, omitParallelToolCalls: false},
        ...(shouldDisableThinking ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null, useTools: hasActiveTools, disableThinking: false, omitParallelToolCalls: false}] : []),
        ...(hasActiveTools ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null, useTools: true, disableThinking: false, omitParallelToolCalls: true}] : []),
        ...(hasActiveTools && !hasToolMessages ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: messages, effort: null, useTools: false, disableThinking: false, omitParallelToolCalls: true}] : []),
        ...(hasImages ? [{endpoint: 'chat', url: `${base}/v1/chat/completions`, msgs: plainTextMessages, effort: null, useTools: hasActiveTools, disableThinking: false, omitParallelToolCalls: true}] : []),
        ...(!hasToolMessages ? [{endpoint: 'responses', url: `${base}/v1/responses`, msgs: plainTextMessages || messages, effort: null, useTools: false, disableThinking: false, omitParallelToolCalls: true}] : [])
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
          ...(plan.disableThinking ? {enable_thinking: false} : {}),
          ...(plan.useTools
            ? {
                tools,
                tool_choice: 'auto',
                ...(plan.omitParallelToolCalls ? {} : {parallel_tool_calls: Boolean(parallelToolCalls)})
              }
            : {}),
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
    // V2-P0-02 / JBUG-16: permission-bypass CLI flags permanently deleted!
    const rawArgs = [
      '-p', promptText,
      '--model', route.model,
      '--mode', 'plan',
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
        output_tokens: Math.ceil(totalTokens * 0.6),
        cached_input_tokens: 0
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
      if (!nextText && hasEmittedContent) {
        return
      }
      const payload = {partialReply: nextText, stepText}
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

function collectCandidates(hubDispatcher, targetAgent, manualOverride, preferredModel = null) {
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
  const pushCandidate = rawCand => {
    const cand = {...rawCand}
    delete cand.reasoning_effort
    const key = `${cand.kind || ''}|${cand.provider || ''}|${cand.model || ''}|${cand.account || ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(cand)
  }

  if (preferredModel && preferredModel !== 'local/dsh') {
    const idx = String(preferredModel).indexOf('/')
    if (idx > 0) {
      pushCandidate({kind: 'magpie-http', provider: preferredModel.slice(0, idx), model: preferredModel.slice(idx + 1), token_limit: 65536})
    } else {
      pushCandidate({kind: 'magpie-http', provider: 'auto', model: String(preferredModel), token_limit: 65536})
    }
  }

  const addDirectMagpieFallbacks = role => {
    if (role === 'dsh') {
      pushCandidate({kind: 'magpie-http', provider: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4.1-Flash', token_limit: 65536})
      pushCandidate({kind: 'magpie-http', provider: 'workbuddy', model: 'deepseek-v4.1-flash', token_limit: 65536})
      pushCandidate({kind: 'magpie-http', provider: 'auto', model: 'deepseek-v4.1-flash', token_limit: 65536})
    } else if (role === 'gemini') {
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
    let addedFromRecommend = 0
    try {
      const res = hubDispatcher?.recommend?.(role)
      for (const cand of (res?.candidates || [])) {
        if (cand.kind === 'agy') continue
        pushCandidate(cand)
        addedFromRecommend += 1
      }
    } catch {}
    if (role === 'dsh' && addedFromRecommend === 0) {
      addDirectMagpieFallbacks('dsh')
    }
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
  coreTools = null,
  cloudFirewall = null,
  outputScrubber = null,
  taintTracker: externalTaintTracker = null,
  hubDispatcher = null,
  agentSessionManager = null,
  harnessDispatcher = null,
  quotaGuard = null,
  scopedKeyPool = null,
  onTransientEvent = null,
  onStructuredCard = null,
  onCandidateEvent = null,
  onRelayAttempt = null,
  onBossDecision = null,
  gatewayUrl = null,
  signal = null,
  fetchImpl = fetch,
  firstTokenTimeoutMs = null,
  idleTimeoutMs = null,
  maxTimeoutMs = null
}) {
  void capabilityId
  assertRound11HoldGuard(args)
  const started = Date.now()
  const rawPreferredModel = String(
    args?.preferred_model ||
    args?.model ||
    args?.model_id ||
    task?.preferred_model ||
    task?.selected_model ||
    task?.model ||
    ''
  ).trim()
  const normalizedPreferredLower = rawPreferredModel.toLowerCase()
  const isExplicitLocalModel = normalizedPreferredLower === 'local' || normalizedPreferredLower === 'local/dsh'
  const isLocalHardBlock = Boolean(
    isExplicitLocalModel ||
    args?.local_only_hard_block ||
    task?.routing_decision?.orchestration_mode === 'local'
  )
  const executionLane = args?.execution_lane === 'deep' ? 'deep' : 'fast'
  const subIntent = args?.sub_intent || null
  const preferredModel = (!rawPreferredModel || normalizedPreferredLower === 'auto' || isExplicitLocalModel)
    ? null
    : rawPreferredModel
  const strictPreferredModel = Boolean(
    preferredModel && (
      args?.strict_preferred_model === true ||
      task?.strict_preferred_model === true ||
      task?.context_meta?.strict_preferred_model === true
    )
  )

  const scrubber = outputScrubber || coreTools?.scrubber || new OutputScrubber()
  const firewall = cloudFirewall || new CloudPrivacyFirewall({scrubber})
  const taintTracker = externalTaintTracker || new TaintTracker(args?.initial_taint_level || task?.taint_level || 'T0')

  const emitter = createThrottledEmitter({
    taskId: task?.task_id,
    onTransientEvent,
    signal,
    participantId: args?.participant_id || null,
    participantRole: args?.role || null,
    participantExecutor: args?.participant_id ? targetAgent : null
  })

  try {
    // 0. Pre-turn DEC-10 Sovereign Red-Line Guard: Clash configuration is strictly read-only!
    const clashGuard = detectClashMutationAttempt(task?.original_prompt || '')
    if (clashGuard.blocked) {
      emitter.emit(clashGuard.refusal_markdown, '主权红线只读保护')
      emitter.flush()
      return {
        summary_markdown: clashGuard.refusal_markdown,
        output_markdown: clashGuard.refusal_markdown,
        structured_cards: [],
        taint_level: taintTracker.level,
        pool_name: 'sovereign-guard/clash-readonly',
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        tool_calls_count: 0,
        react_rounds: 0,
        estimated_cost_usd: 0,
        duration_ms: Date.now() - started
      }
    }

    // 0.5 Smooth inline chat secondary confirmation / cancellation for prior awaiting_confirmation turn
    //     Ensures conversations NEVER wedge on a pending approval card:
    //     - Inline "确认"/"批准" executes staged Tier-2 operations immediately in chat
    //     - Inline "取消"/"拒绝" cleanly cancels the prior pending confirmation
    //     - Any other prompt continues advancing the conversation without blocking!
    const convIdForPending = String(task?.external_conversation_id || '').trim()
    const cleanTurnPrompt = stripDirectivePrefix(task?.original_prompt || '').trim()
    if (
      convIdForPending &&
      jarvisLedger &&
      typeof jarvisLedger.listConversationTasks === 'function' &&
      !args?.participant_id
    ) {
      const isInlineApprove = /^(?:允许|长期允许|此事项长期允许|允许\s*(?:30\s*分钟|1\s*小时|2\s*小时|24\s*小时)|确认|批准|同意|确认执行|继续执行|好的执行|开始下载|yes|approve|confirm|allow)[!！。.\s]*$/i.test(cleanTurnPrompt)
      const isInlineCancel = /^(?:取消|放弃|不执行|算了不用了|拒绝|deny|cancel|reject|abort)[!！。.\s]*$/i.test(cleanTurnPrompt)
      if (isInlineApprove || isInlineCancel) {
        const recentConvTasks = jarvisLedger.listConversationTasks(convIdForPending, {limit: 6})
        const pendingPrev = recentConvTasks
          .filter(t => t && t.task_id !== task?.task_id && t.status === 'awaiting_confirmation')
          .pop()
        if (pendingPrev) {
          const nowMs = Date.now()
          const confirmedAtIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
          const pendingRow = typeof jarvisLedger.getPendingConfirmation === 'function'
            ? jarvisLedger.getPendingConfirmation(pendingPrev.task_id)
            : null
          const pendingMeta = pendingPrev.pending_confirmation || pendingRow || {}
          const riskLvl = pendingMeta.risk_level || 'L2'
          const capId = pendingMeta.capability_id || pendingMeta.action_scope?.capability_id || ''

          if (isInlineCancel) {
            if (pendingRow?.confirmation_id && typeof jarvisLedger.resolveConfirmation === 'function') {
              jarvisLedger.resolveConfirmation(pendingRow.confirmation_id, {
                status: 'rejected',
                confirmedBy: 'owner_inline_chat',
                confirmationDevice: 'chat',
                confirmedAt: confirmedAtIso
              })
            }
            if (typeof jarvisLedger.transitionTask === 'function') {
              try {
                jarvisLedger.transitionTask(pendingPrev.task_id, {
                  toStatus: 'cancelled',
                  progressStep: '主人已通过对话取消待确认动作',
                  progressPercent: 100,
                  timelineSummary: '对话内联取消二次确认动作',
                  nowMs
                })
              } catch {}
            }
            const cancelReply = '已取消上一条待确认操作（未产生任何落盘或外部副作用），请直接告诉我下一步要做什么。'
            emitter.emit(cancelReply, '已取消待确认操作')
            emitter.flush()
            return {
              summary_markdown: cancelReply,
              output_markdown: cancelReply,
              structured_cards: [],
              taint_level: taintTracker.level,
              pool_name: 'inline-confirmation/cancelled',
              input_tokens: 0,
              output_tokens: 0,
              cached_input_tokens: 0,
              tool_calls_count: 0,
              react_rounds: 1,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }

          if (isInlineApprove) {
            if (riskLvl === 'L3' || pendingMeta.requires_hardware_signature) {
              const l3Hint = `上一条操作属于 **Tier-3 硬件核身动作**（${pendingMeta.action_scope?.summary || capId || '高危系统操作'}），安全策略要求按压 Touch ID 硬件指纹签名，无法仅凭纯文本“确认”放行。请在上方确认卡片点击「按 Touch ID 指纹批准」，或直接输入其它问题继续对话。`
              emitter.emit(l3Hint, '需 Touch ID 硬件签名')
              emitter.flush()
              return {
                summary_markdown: l3Hint,
                output_markdown: l3Hint,
                structured_cards: [],
                taint_level: taintTracker.level,
                pool_name: 'inline-confirmation/l3-hardware-required',
                input_tokens: 0,
                output_tokens: 0,
                cached_input_tokens: 0,
                tool_calls_count: 0,
                react_rounds: 1,
                estimated_cost_usd: 0,
                duration_ms: Date.now() - started
              }
            }

            const expiresMs = pendingMeta.expires_at_ms ?? Date.parse(pendingMeta.expires_at || '')
            if (Number.isFinite(expiresMs) && nowMs > expiresMs) {
              const expMsg = '上一条二次确认单已超过 5 分钟有效期自动失效（Fail-Closed），未执行任何更改；如需继续请重新发起该指令。'
              emitter.emit(expMsg, '确认单已过期')
              emitter.flush()
              return {
                summary_markdown: expMsg,
                output_markdown: expMsg,
                structured_cards: [],
                taint_level: taintTracker.level,
                pool_name: 'inline-confirmation/expired',
                input_tokens: 0,
                output_tokens: 0,
                cached_input_tokens: 0,
                tool_calls_count: 0,
                react_rounds: 1,
                estimated_cost_usd: 0,
                duration_ms: Date.now() - started
              }
            }

            if (coreTools) {
              const stagedJob = coreTools.getStagedJob(pendingPrev.task_id)
              let execOut = null
              const emittedInlineCards = []
              if (capId === 'local.file_mutation' || stagedJob?.kind === 'local_file_mutation') {
                execOut = coreTools.executeApprovedLocalFileMutation(pendingPrev.task_id, {jobSpecOverride: stagedJob})
              } else if (capId === 'media.download' || (stagedJob && stagedJob.target_abs_path && stagedJob.movies_dir)) {
                execOut = await coreTools.executeApprovedMediaDownload(pendingPrev.task_id, {
                  jobSpecOverride: stagedJob,
                  onCard: c => {
                    emittedInlineCards.push(c)
                    onStructuredCard?.(c, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
                  }
                })
              } else if (capId === 'code.edit_and_test' || stagedJob?.kind === 'coding_delegate') {
                execOut = await coreTools.executeApprovedCodingDelegate(pendingPrev.task_id, {jobSpecOverride: stagedJob})
              } else if (capId === 'browser.control' || stagedJob?.kind === 'browser_control') {
                execOut = await coreTools.executeApprovedBrowserAction(pendingPrev.task_id, {jobSpecOverride: stagedJob})
                if (Array.isArray(execOut?.structured_cards) && execOut.structured_cards.length > 0) {
                  for (const c of execOut.structured_cards) {
                    emittedInlineCards.push(c)
                    onStructuredCard?.(c, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
                  }
                }
              }

              if (execOut) {
                if (pendingRow?.confirmation_id && typeof jarvisLedger.resolveConfirmation === 'function') {
                  jarvisLedger.resolveConfirmation(pendingRow.confirmation_id, {
                    status: 'approved',
                    confirmedBy: 'owner_inline_chat',
                    confirmationDevice: 'chat',
                    confirmedAt: confirmedAtIso
                  })
                }
                if (typeof jarvisLedger.transitionTask === 'function') {
                  try {
                    jarvisLedger.transitionTask(pendingPrev.task_id, {
                      toStatus: 'running',
                      progressStep: '对话内联确认通过，正在执行…',
                      progressPercent: 80,
                      timelineSummary: '主人通过对话内联确认执行 Tier-2 操作',
                      nowMs
                    })
                    jarvisLedger.transitionTask(pendingPrev.task_id, {
                      toStatus: 'completed',
                      progressStep: '已完成',
                      progressPercent: 100,
                      timelineSummary: '内联二次确认执行完成',
                      finalResult: {
                        summary_markdown: execOut.summary_markdown,
                        artifacts: [],
                        comparison_matrix: null,
                        reversible_snapshot_id: null
                      },
                      nowMs
                    })
                  } catch {}
                }
                emitter.emit(execOut.summary_markdown, '二次确认执行完成')
                emitter.flush()
                return {
                  summary_markdown: execOut.summary_markdown,
                  output_markdown: execOut.output_markdown || execOut.summary_markdown,
                  structured_cards: emittedInlineCards,
                  taint_level: taintTracker.level,
                  pool_name: 'inline-confirmation/executed',
                  input_tokens: 0,
                  output_tokens: 0,
                  cached_input_tokens: 0,
                  tool_calls_count: 1,
                  react_rounds: 1,
                  estimated_cost_usd: 0,
                  duration_ms: Date.now() - started
                }
              }
            }
          }
        }
      }
    }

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

    // 1. Strict @本地 Socket Airgap Mode (V2-P1-01 / RT-13):
    //    - Socket-level 127.0.0.1 / ::1 guard (LOCAL_AIRGAP_VIOLATION on any external host)
    //    - Tier-A: <20ms deterministic zero-model local tool execution
    //    - Tier-B: Optional local loopback LLM (JARVIS_LOCAL_LLM_URL)
    if (isLocalHardBlock) {
      const airgappedFetch = createAirgappedFetch(fetchImpl)
      if (coreTools && !args?.participant_id) {
        const tierA = await coreTools.tryRunTierALocalDirect(task?.original_prompt || '', {
          isLocalMode: true,
          taskId: task?.task_id || null,
          taintTracker,
          onCard: card => onStructuredCard?.(card, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
        })
        if (tierA?.handled) {
          emitter.emit(tierA.markdown, '@本地 直采完成')
          emitter.flush()
          return {
            summary_markdown: tierA.markdown,
            output_markdown: tierA.markdown,
            structured_cards: tierA.cards || [],
            taint_level: taintTracker.level,
            pool_name: 'local-airgap/tier-a',
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: 0,
            tool_calls_count: Array.isArray(tierA.cards) ? tierA.cards.length : 1,
            react_rounds: 1,
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }
      }

      const localUrl = String(process.env.JARVIS_LOCAL_LLM_URL || '').trim()
      if (localUrl) {
        // Enforce loopback-only socket airgap BEFORE opening any connection!
        assertLocalAirgapLoopbackOnly(localUrl)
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
          fetchImpl: airgappedFetch,
          onDelta: (text, meta) => emitter.emit(scrubber.scrubText(text), meta?.stepText || '正在生成本地回复…')
        })
        emitter.flush()
        const cleanLocalText = scrubber.scrubText(localRes.text)
        return {
          summary_markdown: cleanLocalText,
          output_markdown: cleanLocalText,
          structured_cards: [],
          taint_level: taintTracker.level,
          pool_name: `local-offline/${localModel}`,
          input_tokens: Number(localRes.usage?.input_tokens || 0),
          output_tokens: Number(localRes.usage?.output_tokens || 0),
          cached_input_tokens: Number(localRes.usage?.cached_input_tokens || 0),
          tool_calls_count: 0,
          react_rounds: 1,
          estimated_cost_usd: 0,
          duration_ms: Date.now() - started
        }
      }

      const notice = [
        '当前已开启 **本地隐私模式（@本地 · 零上云断网锁，0 字节外发云端）**，已阻止将对话发送到云端模型。',
        '',
        '- **Tier-A 本地零模型工具已在线**：可直接用 `@本地 控制台目前什么状态`、`@本地 看下浮窗仓`、`@本地 查记忆 <关键词>` 在 `< 20 ms` 内直采本机状态。',
        '- **Tier-B 本地大模型（按需可选）**：如需离线自由对话，可配置本机回环模型地址（如 `JARVIS_LOCAL_LLM_URL=http://127.0.0.1:11434`）；若本条不涉高敏隐私，去掉 `@本地` 即可发送。'
      ].join('\n')
      return {
        summary_markdown: notice,
        output_markdown: notice,
        structured_cards: [],
        taint_level: taintTracker.level,
        pool_name: 'local-privacy-guard',
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        tool_calls_count: 0,
        react_rounds: 0,
        estimated_cost_usd: 0,
        duration_ms: Date.now() - started
      }
    }

    // 2. Explicit or natural-language Image generation (@image / image_relay) with TaskRelayController failover
    //    AND automatic sync to Jarvis's remembered `images` directory (UAT-03 / UAT-05 A2)!
    const preImageIntent = !strictPreferredModel && !isLocalHardBlock
      ? classifyButlerDispatchIntent(cleanTurnPrompt, {
          attachments: task?.attachments || [],
          preferredModel,
          strictPreferredModel,
          manualExecutor: task?.routing_decision?.manual_override ? targetAgent : null,
          directiveMode: task?.routing_decision?.orchestration_mode || 'none',
          targetAgent,
          forceDeep: executionLane === 'deep',
          isLocalMode: isLocalHardBlock
        })
      : null
    if (targetAgent === 'image' || preImageIntent?.dispatch_mode === 'image_relay') {
      const prompt = stripDirectivePrefix(task?.original_prompt || '')
      const hardBlock = firewall.prepareOutboundMessages([{role: 'user', content: prompt}], {isLocalMode: false})
      if (hardBlock.blocked) {
        throw Object.assign(new Error(hardBlock.reason), {status: 403, code: hardBlock.code})
      }

      const syncImageToRememberedDir = srcAbsPath => {
        if (!srcAbsPath || !fs.existsSync(srcAbsPath)) return null
        try {
          const homeDir = os.homedir()
          const targetDir = memoryStore && typeof memoryStore.resolveRememberedDirectory === 'function'
            ? memoryStore.resolveRememberedDirectory('images', {homeDir, ensureExists: true}).abs_path
            : path.join(homeDir, 'Pictures', 'Jarvis')
          fs.mkdirSync(targetDir, {recursive: true})
          const ext = path.extname(srcAbsPath).toLowerCase() || '.png'
          const d = new Date()
          const datePrefix = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
          const slug = prompt
            .replace(/^(?:请|帮我|给我)?(?:生成|画|绘制)(?:一张|一幅|个)?/g, '')
            .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
            .trim()
            .slice(0, 24)
            .replace(/\s+/g, '-') || 'image'
          let destAbs = path.join(targetDir, `${datePrefix}-${slug}${ext}`)
          if (fs.existsSync(destAbs)) {
            destAbs = path.join(targetDir, `${datePrefix}-${slug}-${randomUUID().slice(0, 4)}${ext}`)
          }
          fs.copyFileSync(srcAbsPath, destAbs)
          const normHome = path.resolve(homeDir)
          return destAbs.startsWith(`${normHome}${path.sep}`)
            ? `~/${destAbs.slice(normHome.length + 1).split(path.sep).join('/')}`
            : destAbs
        } catch {
          return null
        }
      }

      const imageRoutes = []
      if (hubDispatcher || gatewayUrl) {
        imageRoutes.push({
          route: 'magpie-image',
          harnessId: 'magpie-image',
          run: async () => {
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
            let savedDisplayPath = null
            if (Array.isArray(imgOut?.artifacts) && imgOut.artifacts[0]?.storage_ref && jarvisLedger?.taskWorkspaceDir) {
              const artAbs = path.join(jarvisLedger.taskWorkspaceDir(task.task_id), imgOut.artifacts[0].storage_ref)
              savedDisplayPath = syncImageToRememberedDir(artAbs)
            }
            const summaryWithSave = savedDisplayPath && !String(imgOut.summary_markdown || '').includes(savedDisplayPath)
              ? `${imgOut.summary_markdown}\n\n已按默认图片目录同步保存至 \`${savedDisplayPath}\`。`
              : imgOut.summary_markdown
            emitter.flush()
            return {
              ...imgOut,
              summary_markdown: summaryWithSave,
              output_markdown: savedDisplayPath ? `${imgOut.output_markdown || summaryWithSave}\n已保存至 \`${savedDisplayPath}\`。` : imgOut.output_markdown,
              structured_cards: [],
              taint_level: taintTracker.level,
              input_tokens: 0,
              output_tokens: 0,
              cached_input_tokens: 0,
              tool_calls_count: 0,
              react_rounds: 1,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }
        })
      }

      if (hubDispatcher?.executors?.['cloudbase-image'] && cloudbaseImageAvailable()) {
        imageRoutes.push({
          route: 'cloudbase-image',
          harnessId: 'cloudbase-image',
          run: async () => {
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
            if (imgRes?.error) {
              throw Object.assign(new Error(String(imgRes.error)), {code: 'IMAGE_GENERATION_REFUSAL'})
            }
            const outDir = path.join(wsDir, 'outputs')
            const files = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter(f => /\.(png|jpe?g|webp)$/i.test(f)) : []
            const savedPaths = []
            const extraArts = []
            for (const f of files) {
              const srcAbs = path.join(outDir, f)
              const savedDisplay = syncImageToRememberedDir(srcAbs)
              if (savedDisplay) savedPaths.push(savedDisplay)
              if (jarvisLedger?.writeOutputArtifact && task?.task_id) {
                try {
                  const buf = fs.readFileSync(srcAbs)
                  const ext = path.extname(f).toLowerCase()
                  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png')
                  extraArts.push(jarvisLedger.writeOutputArtifact(task.task_id, {
                    filename: f,
                    kind: 'image',
                    mimeType: mime,
                    content: buf
                  }))
                } catch {}
              }
            }
            const imgMd = extraArts[0]?.storage_ref && task?.task_id
              ? `![${prompt.slice(0, 32)}](/jarvis/v1/tasks/${encodeURIComponent(task.task_id)}/artifacts/${extraArts[0].storage_ref})\n\n`
              : ''
            const summary = savedPaths.length > 0
              ? `${imgMd}图片已生成并保存至默认图片目录：${savedPaths.map(p => `\`${p}\``).join('、')}。`
              : (files.length > 0
                ? `${imgMd}图片已生成完成，保存在任务输出目录中：${files.map(f => `\`outputs/${f}\``).join('、')}。`
                : (imgRes?.detail || '图片生成已完成。'))
            return {
              summary_markdown: summary,
              output_markdown: summary,
              artifacts: extraArts,
              structured_cards: [],
              taint_level: taintTracker.level,
              pool_name: 'image-gen',
              input_tokens: 0,
              output_tokens: 0,
              cached_input_tokens: 0,
              tool_calls_count: 0,
              react_rounds: 1,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }
        })
      }

      if (coreTools && typeof coreTools.executeToolCall === 'function') {
        imageRoutes.push({
          route: 'web-image-search',
          harnessId: 'butler-core',
          run: async () => {
            emitter.emit('', '生图通道受阻，正在自动接力检索匹配实况图片…')
            const emittedCards = []
            const cleanQuery = prompt
              .replace(/(?:画一张|画个|画幅|生图|生成(?:一张|一幅|个)?(?:图片|照片|海报|插画|壁纸|头像))/g, ' ')
              .replace(/\s+/g, ' ')
              .trim() || prompt.slice(0, 48)
            const execRes = await coreTools.executeToolCall(
              'web_image_search',
              JSON.stringify({query: cleanQuery, count: 4}),
              {
                taskId: task?.task_id,
                stepId: 'step-img-relay-search',
                originalPrompt: prompt,
                taintTracker,
                isLocalMode: false,
                signal,
                onCard: c => {
                  emittedCards.push(c)
                  onStructuredCard?.(c, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
                },
                onCandidateEvent
              }
            )
            const parsed = parseToolOutputJson(execRes?.tool_output_text)
            const imgs = Array.isArray(parsed?.items)
              ? parsed.items
              : (Array.isArray(parsed?.images) ? parsed.images : (Array.isArray(parsed?.results) ? parsed.results : []))
            if (imgs.length === 0) {
              throw Object.assign(new Error('备选图片检索未命中可用图源'), {code: 'IMAGE_CHANNEL_UNAVAILABLE'})
            }
            const mdLines = [`已为您接力找到 **${cleanQuery}** 的高匹配图片：`, '']
            for (const it of imgs.slice(0, 4)) {
              const url = it.image_url || it.url || it.thumb_url
              const title = String(it.title || cleanQuery).replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 60) || cleanQuery
              if (url) mdLines.push(`![${title}](${url})`)
            }
            const md = mdLines.join('\n')
            emitter.emit(md, '回复完成')
            emitter.flush()
            return {
              summary_markdown: md,
              output_markdown: md,
              structured_cards: emittedCards,
              taint_level: taintTracker.level,
              pool_name: 'relay:image->web_image_search',
              input_tokens: 0,
              output_tokens: 0,
              cached_input_tokens: 0,
              tool_calls_count: 1,
              react_rounds: 1,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }
        })
      }

      if (imageRoutes.length === 0) {
        throw Object.assign(
          new Error('当前未配置可用的生图渠道，请先在设置中配置图片生成服务，或直接描述需要文字创作的内容。'),
          {code: 'IMAGE_CHANNEL_UNAVAILABLE'}
        )
      }

      const imgRelay = new TaskRelayController({onRelayAttempt, onBossDecision})
      try {
        const imgDone = await imgRelay.executeChain({
          task,
          prompt,
          intentKind: 'image_gen',
          actFirst: true,
          routes: imageRoutes,
          signal
        })
        return {
          ...imgDone,
          dispatch_mode: 'image_relay',
          duration_ms: Date.now() - started
        }
      } catch (err) {
        if (args?.emit_boss_decision_card === true && err?.boss_decision) {
          const bd = err.boss_decision
          onStructuredCard?.(bd.card, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
          return {
            summary_markdown: bd.summary,
            output_markdown: bd.summary,
            structured_cards: [bd.card],
            cards: [bd.card],
            boss_decision: bd,
            relay_trace: err.relay_trace || null,
            harness_id: null,
            dispatch_mode: 'image_relay',
            taint_level: taintTracker.level,
            pool_name: 'relay-escalated/boss-decision',
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: 0,
            tool_calls_count: 0,
            react_rounds: 1,
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }
        throw err
      }
    }

    // 3. Magpie Streaming + Bounded Tool Loop (Bare model for trivial Q&A; tool-equipped Butler fallback for real work)
    const runMagpieFastStream = async ({forceDisableTools = false} = {}) => {
      if (!hubDispatcher && !gatewayUrl) return null
      const {messages: rawMessages, plainTextMessages: rawPlainMessages, hasImages} = buildConversationMessages({
        task,
        jarvisLedger,
        memoryBlock
      })

      // D4 Pre-Egress Cloud Privacy Firewall BEFORE 1st Magpie byte!
      const prepared = firewall.prepareOutboundMessages(rawMessages, {isLocalMode: false})
      if (prepared.blocked) {
        throw Object.assign(new Error(prepared.reason), {status: 403, code: prepared.code})
      }
      const preparedPlain = firewall.prepareOutboundMessages(rawPlainMessages, {isLocalMode: false})
      if (preparedPlain.blocked) {
        throw Object.assign(new Error(preparedPlain.reason), {status: 403, code: preparedPlain.code})
      }

      const manualOverride = Boolean(task?.routing_decision?.manual_override || strictPreferredModel)
      const gwInfo = getGatewayLoopbackInfo(hubDispatcher, gatewayUrl)
      const baseGatewayUrl = gwInfo.baseUrl
      const openLoopback = isLoopbackHttpUrl(baseGatewayUrl) && gwInfo.open
      const useFastPool = executionLane === 'fast' && Boolean(scopedKeyPool)

      const buildStrictModelCandidates = modelSpec => {
        const spec = String(modelSpec || '').trim()
        const slashIdx = spec.indexOf('/')
        const provider = slashIdx > 0 ? spec.slice(0, slashIdx) : 'auto'
        const model = slashIdx > 0 ? spec.slice(slashIdx + 1) : spec
        const strictList = []
        if (openLoopback) {
          strictList.push({kind: 'magpie-loopback', provider, model, token_limit: 65536})
        }
        strictList.push({kind: 'magpie-http', provider, model, token_limit: 65536})
        return strictList
      }

      let candidates = strictPreferredModel
        ? buildStrictModelCandidates(preferredModel)
        : (useFastPool
          ? selectFastLaneCandidates({
              hubDispatcher,
              targetAgent,
              subIntent,
              hasImages,
              manualOverride,
              preferredModel,
              openLoopback,
              includeRecommended: !openLoopback
            })
          : collectCandidates(hubDispatcher, targetAgent, manualOverride, preferredModel))

      if (!strictPreferredModel && candidates.length === 0 && useFastPool && openLoopback) {
        candidates = selectFastLaneCandidates({
          hubDispatcher,
          targetAgent,
          subIntent,
          hasImages,
          manualOverride,
          preferredModel,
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

      const reactToolsEnabled = Boolean(!forceDisableTools && coreTools && args?.enable_react_tools !== false && !args?.participant_id)
      const maxRounds = reactToolsEnabled ? MAX_REACT_ROUNDS : 1
      const enableThinking = executionLane === 'deep' ? true : false

      const runReActLoopWithEndpoint = async ({callGatewayUrl, callApiKey, callModel, poolLabel}) => {
        const workingMessages = [...prepared.messages]
        const detokenizeList = [prepared.detokenizeText]
        const detokenizeAll = txt => {
          let out = String(txt ?? '')
          for (const fn of detokenizeList) out = fn(out)
          return out
        }

        const emittedCards = []
        const emittedArtifacts = []
        let totalInputTokens = 0
        let totalOutputTokens = 0
        let totalCachedTokens = 0
        let totalToolCalls = 0
        let reactRounds = 0
        let phantomToolRetryUsed = false

        for (let round = 1; round <= maxRounds; round++) {
          const activeToolDefs = reactToolsEnabled
            ? toOpenAIToolsPayload(coreTools.getAvailableTools(taintTracker))
            : null

          const stepRes = await streamChatViaMagpie({
            gatewayUrl: callGatewayUrl,
            apiKey: callApiKey,
            model: callModel,
            messages: workingMessages,
            plainTextMessages: round === 1 ? preparedPlain.messages : workingMessages,
            hasImages: round === 1 ? hasImages : false,
            reasoningEffort: null,
            enableThinking,
            tools: activeToolDefs,
            parallelToolCalls: true,
            signal,
            fetchImpl,
            ...streamTimeouts,
            onDelta: (text, meta) => {
              const cleanDelta = text ? scrubber.scrubText(detokenizeAll(text)) : ''
              emitter.emit(cleanDelta, meta?.stepText || '正在回复…')
            }
          })

          reactRounds += 1
          totalInputTokens += Number(stepRes.usage?.input_tokens || 0)
          totalOutputTokens += Number(stepRes.usage?.output_tokens || 0)
          totalCachedTokens += Number(stepRes.usage?.cached_input_tokens || 0)

          let toolCalls = Array.isArray(stepRes.toolCalls) ? stepRes.toolCalls : []
          let assistantText = String(stepRes.text || '')

          // JBUG-43: Recover text-embedded <tool_call> / <｜DSML｜ invoke> calls emitted in delta.content
          if (toolCalls.length === 0 && RAW_TOOL_CALL_MARKUP_RE.test(assistantText)) {
            if (!reactToolsEnabled) {
              // Bare no-tools lane leaked a tool-call tag: abort BEFORE emitting raw XML so TaskRelayController relays to butler-react-fallback!
              throw Object.assign(
                new Error('模型在无工具快答通道输出了工具调用标记，自动切换工具执行通道'),
                {code: 'RAW_TOOL_CALL_MARKUP_LEAKED'}
              )
            }
            const allowedNames = new Set(
              (Array.isArray(activeToolDefs) ? activeToolDefs : [])
                .map(t => t?.function?.name)
                .filter(Boolean)
            )
            const recovered = extractTextEmbeddedToolCalls(assistantText, allowedNames)
            if (recovered.toolCalls.length > 0) {
              toolCalls = recovered.toolCalls
              assistantText = recovered.cleanedText
            } else if (!recovered.cleanedText) {
              throw Object.assign(
                new Error('模型返回了无法解析的原始工具调用标记，自动切换备用模型/通道重跑'),
                {code: 'RAW_TOOL_CALL_MARKUP_LEAKED'}
              )
            } else {
              assistantText = recovered.cleanedText
            }
          }

          if (!reactToolsEnabled || toolCalls.length === 0) {
            // Guard against LLM hallucinating tool invocations or approval cards in prose instead of real tool calls!
            if (totalToolCalls === 0 && PHANTOM_APPROVAL_OR_TOOL_CLAIM_RE.test(assistantText)) {
              if (!reactToolsEnabled) {
                throw Object.assign(
                  new Error('模型在无工具快答通道口头宣称调用工具或弹出审批卡，自动切换工具执行通道'),
                  {code: 'PHANTOM_APPROVAL_HALLUCINATION'}
                )
              }
              if (!phantomToolRetryUsed && round < maxRounds) {
                phantomToolRetryUsed = true
                workingMessages.push({
                  role: 'assistant',
                  content: assistantText
                })
                workingMessages.push({
                  role: 'user',
                  content: '【系统硬约束校验】你刚才只输出了纯文本，没有发出真实的 function tool call，因此客户端不会弹出审批卡！请立即发出真实的 tool_call（如 media_search_and_download / file_write_or_move_local / system_trash_files / browser_control / delegate_coding_agent），严禁口头假装已调用或已弹窗。'
                })
                continue
              }
              throw Object.assign(
                new Error('模型反复口头宣称调用工具而未发起真实 tool_call，自动切换兜底工具通道'),
                {code: 'PHANTOM_APPROVAL_HALLUCINATION'}
              )
            }
            const finalText = scrubber.scrubText(detokenizeAll(assistantText))
            emitter.emit(finalText, '回复完成')
            emitter.flush()
            return {
              summary_markdown: finalText,
              output_markdown: finalText,
              artifacts: emittedArtifacts,
              structured_cards: emittedCards,
              cards: emittedCards,
              taint_level: taintTracker.level,
              selected_model: callModel,
              pool_name: poolLabel,
              input_tokens: totalInputTokens || Math.ceil(JSON.stringify(preparedPlain.messages).length / 3),
              output_tokens: totalOutputTokens || Math.ceil(finalText.length / 2),
              cached_input_tokens: totalCachedTokens,
              tool_calls_count: totalToolCalls,
              react_rounds: reactRounds,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }

          // Parallel ReAct Tool Execution (Turn-r)
          totalToolCalls += toolCalls.length
          workingMessages.push({
            role: 'assistant',
            content: assistantText || null,
            tool_calls: toolCalls
          })

          emitter.emit('', `正在并行执行 ${toolCalls.length} 项本机工具…`)
          const toolResults = await Promise.all(
            toolCalls.map(async (tc, idx) => {
              const fnName = tc?.function?.name || ''
              const fnArgs = tc?.function?.arguments || '{}'
              const detokenizedArgsStr = detokenizeAll(fnArgs)
              try {
                const execRes = await coreTools.executeToolCall(fnName, detokenizedArgsStr, {
                  taskId: task?.task_id,
                  stepId: `step-r${round}-t${idx + 1}`,
                  originalPrompt: task?.original_prompt || '',
                  taintTracker,
                  isLocalMode: false,
                  gatewayUrl: callGatewayUrl,
                  hubDispatcher,
                  apiKey: callApiKey,
                  signal,
                  onCard: card => {
                    emittedCards.push(card)
                    // Immediate Turn-1 WS card emission (<1.9s) before Turn-2 LLM round starts!
                    onStructuredCard?.(card, {
                      taskId: task?.task_id,
                      taintLevel: taintTracker.level,
                      round
                    })
                  },
                  onCandidateEvent: (cand, card) => {
                    onCandidateEvent?.(cand, card)
                  }
                })
                if (Array.isArray(execRes?.artifacts) && execRes.artifacts.length > 0) {
                  emittedArtifacts.push(...execRes.artifacts)
                }
                return {tc, execRes}
              } catch (toolErr) {
                // Hard security firewall blocks & user cancellation MUST always fail closed!
                if (
                  signal?.aborted ||
                  toolErr?.code === 'USER_CANCELLED' ||
                  (toolErr?.code && HARD_SECURITY_ABORT_CODES.has(toolErr.code))
                ) {
                  throw toolErr
                }
                // Recoverable tool execution errors (e.g. FILE_NOT_FOUND when probing an optional SKILL.md,
                // 400 bad tool arguments, 404 fetch, unknown tool) MUST be fed back to the model as tool output
                // so the model continues gracefully instead of crashing the entire turn!
                const errPayload = {
                  ok: false,
                  tool: fnName,
                  error_code: String(toolErr?.code || 'TOOL_EXEC_ERROR'),
                  error: scrubber.scrubText(String(toolErr?.message || '工具执行未成功')),
                  hint: '该只读/辅助工具调用未成功；请不要重复调用相同的无效路径或参数，请直接依据自身能力或改用其他可用方式完成用户要求。'
                }
                return {
                  tc,
                  execRes: {
                    ok: false,
                    recoverable_tool_error: true,
                    tool_output_text: JSON.stringify(errPayload)
                  }
                }
              }
            })
          )

          // If any tool staged a Tier-2 or Tier-3 pending confirmation, pause turn in awaiting_confirmation!
          const stagedApproval = toolResults.find(r => r.execRes?.requires_confirmation)
          if (stagedApproval) {
            const conf = stagedApproval.execRes
            emitter.flush()
            return {
              awaiting_confirmation: conf,
              summary_markdown: conf.summary,
              output_markdown: conf.summary,
              structured_cards: emittedCards,
              cards: emittedCards,
              taint_level: taintTracker.level,
              selected_model: callModel,
              pool_name: poolLabel,
              input_tokens: totalInputTokens,
              output_tokens: totalOutputTokens,
              cached_input_tokens: totalCachedTokens,
              tool_calls_count: totalToolCalls,
              react_rounds: reactRounds,
              estimated_cost_usd: 0,
              duration_ms: Date.now() - started
            }
          }

          // Scrub & D4-pseudonymize each tool output before feeding back to cloud LLM in Round r+1
          for (const {tc, execRes} of toolResults) {
            const rawToolOut = String(execRes?.tool_output_text ?? JSON.stringify({ok: true}))
            const toolPrepared = firewall.prepareOutboundMessages([{role: 'tool', tool_call_id: tc.id, content: rawToolOut}], {isLocalMode: false})
            if (toolPrepared.blocked) {
              throw Object.assign(new Error(toolPrepared.reason), {status: 403, code: toolPrepared.code})
            }
            detokenizeList.push(toolPrepared.detokenizeText)
            workingMessages.push(toolPrepared.messages[0])
          }
        }

        // Bounded max_rounds=6 ceiling reached: return deterministic summary
        const fallbackSummary = '[结果] 已完成 6 轮受控工具采集，达到单回合安全轮次上限，结果卡片已推送上屏。'
        emitter.emit(fallbackSummary, '回复完成')
        emitter.flush()
        return {
          summary_markdown: fallbackSummary,
          output_markdown: fallbackSummary,
          structured_cards: emittedCards,
          cards: emittedCards,
          taint_level: taintTracker.level,
          selected_model: callModel,
          pool_name: poolLabel,
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
          cached_input_tokens: totalCachedTokens,
          tool_calls_count: totalToolCalls,
          react_rounds: reactRounds,
          estimated_cost_usd: 0,
          duration_ms: Date.now() - started
        }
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
              return await runReActLoopWithEndpoint({
                callGatewayUrl: directBase,
                callApiKey: directCfg.apiKey,
                callModel: cand.model,
                poolLabel: `direct/${cand.model}`
              })
            }

            const fullModel = `${cand.provider}/${cand.model}`
            if (cand.kind === 'magpie-loopback' && openLoopback) {
              emitter.emit('', '正在极速生成回复…')
              return await runReActLoopWithEndpoint({
                callGatewayUrl: baseGatewayUrl,
                callApiKey: null,
                callModel: fullModel,
                poolLabel: `fast-lane/${fullModel}`
              })
            }

            if (!hubDispatcher?.gateway || typeof hubDispatcher.gateway.issue !== 'function') {
              if (openLoopback) {
                emitter.emit('', '正在极速生成回复…')
                return await runReActLoopWithEndpoint({
                  callGatewayUrl: baseGatewayUrl,
                  callApiKey: null,
                  callModel: fullModel,
                  poolLabel: `fast-lane/${fullModel}`
                })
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
              return await runReActLoopWithEndpoint({
                callGatewayUrl: baseGatewayUrl,
                callApiKey: issued.key,
                callModel: fullModel,
                poolLabel: pooled ? `fast-lane/${fullModel}` : fullModel
              })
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
            // NEVER failover past a deterministic D1-D4 security firewall interception!
            if (err?.code && HARD_SECURITY_ABORT_CODES.has(err.code)) {
              throw err
            }
            // In bare no-tools mode, if the model tried to emit a tool call or hallucinated an approval card,
            // abort immediately so TaskRelayController relays to butler-react-fallback with tools!
            if (forceDisableTools && (err?.code === 'RAW_TOOL_CALL_MARKUP_LEAKED' || err?.code === 'PHANTOM_APPROVAL_HALLUCINATION')) {
              throw err
            }
            errors.push(`${cand.provider || cand.kind}/${cand.model}: ${err?.message || '调用失败'}`)
          }
        }
        return null
      }

      const firstPass = await tryCandidateList(candidates)
      if (firstPass) return firstPass

      if (!strictPreferredModel && useFastPool && openLoopback) {
        const fallbackCandidates = selectFastLaneCandidates({
          hubDispatcher,
          targetAgent,
          subIntent,
          hasImages,
          manualOverride,
          preferredModel,
          openLoopback,
          includeRecommended: true
        })
        const secondPass = await tryCandidateList(fallbackCandidates)
        if (secondPass) return secondPass
      }
      return {__failedErrors: errors}
    }

    const runBoundedNativeSessionTurn = async (nativeTarget, nativeModel = null) => {
      const effectiveTarget = nativeTarget || targetAgent
      const boundMs = Number(maxTimeoutMs) > 0 ? Number(maxTimeoutMs) : 120_000
      const nativeAbort = new AbortController()
      const combinedSig = signal ? AbortSignal.any([signal, nativeAbort.signal]) : nativeAbort.signal
      let timer = null
      try {
        return await Promise.race([
          agentSessionManager.runTurn({
            targetAgent: effectiveTarget,
            task,
            jarvisLedger,
            memoryBlock,
            preferredModel: nativeModel,
            signal: combinedSig,
            onDelta: (text, meta) => emitter.emit(scrubber.scrubText(text), meta?.stepText || '正在生成回复…')
          }),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              nativeAbort.abort()
              reject(Object.assign(
                new Error(`原生会话 ${effectiveTarget} 响应超时（>${Math.round(boundMs / 1000)}s），已自动熔断释放会话`),
                {code: 'NATIVE_SESSION_TIMEOUT'}
              ))
            }, boundMs)
            timer.unref?.()
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    // 4. Chief Local Butler Dispatch & TaskRelayController Failover (2026-12-10 Spec)
    //    - Bare Magpie direct chat ONLY for trivial Q&A / classification OR user-pinned bare Magpie model (`strictPreferredModel`).
    //    - Real work (派活、查资料、宁波天气、写代码、文件操作) dispatches to mature Harnesses + Butler primitives with automatic failover!
    const isManualAgentOverride = Boolean(task?.routing_decision?.manual_override && !strictPreferredModel)
    let priorAssistantText = ''
    if (jarvisLedger && task?.external_conversation_id && typeof jarvisLedger.getConversationHistory === 'function') {
      try {
        const recentHist = jarvisLedger.getConversationHistory(task.external_conversation_id, 4)
        const prevCompleted = recentHist
          .filter(t => t && t.task_id !== task?.task_id && t.final_result?.summary_markdown)
          .slice(-1)[0]
        priorAssistantText = String(prevCompleted?.final_result?.summary_markdown || '')
      } catch {}
    }
    const butlerIntent = classifyButlerDispatchIntent(cleanTurnPrompt, {
      attachments: task?.attachments || [],
      preferredModel,
      strictPreferredModel,
      manualExecutor: isManualAgentOverride ? targetAgent : null,
      directiveMode: task?.routing_decision?.orchestration_mode || 'none',
      targetAgent,
      forceDeep: executionLane === 'deep',
      isLocalMode: isLocalHardBlock,
      priorAssistantText
    })

    if (!hubDispatcher && !agentSessionManager && !harnessDispatcher && !gatewayUrl && !coreTools) {
      throw Object.assign(
        new Error('当前对话服务尚未连接模型调度网关，请确认本机 Hub 服务运行正常后重试。'),
        {code: 'HUB_DISPATCHER_UNAVAILABLE'}
      )
    }

    // 4A. User explicitly locked a bare Magpie provider/model -> run strictly on that model (zero silent swap per H-50)
    if (strictPreferredModel) {
      const isPureVisualCodePrompt =
        /\b(?:svg|mermaid|html|canvas|echarts|d3|chart\.js)\b|矢量图?|流程图|架构图|时序图|状态图|思维导图|甘特图/i.test(cleanTurnPrompt) &&
        !/(?:保存|存到|写入|写到|放到|下载|读取|查看|找一下|打开|联网|搜索|~\/|\/Users\/|\/tmp\/)/i.test(cleanTurnPrompt)
      const strictOut = await runMagpieFastStream({forceDisableTools: isPureVisualCodePrompt})
      if (strictOut && !strictOut.__failedErrors) {
        return {
          ...strictOut,
          harness_id: 'magpie-direct',
          dispatch_mode: 'direct_magpie_explicit',
          relay_trace: {
            relay_id: `relay-${randomUUID().replace(/-/g, '').slice(0, 10)}`,
            triggered: false,
            initial_route: preferredModel,
            final_route: preferredModel,
            attempt_count: 1,
            escalated_to_boss: false,
            attempts: [{route: preferredModel, harness_id: 'magpie-direct', status: 'succeeded', reason_code: null, duration_ms: Date.now() - started}]
          }
        }
      }
      const strictErrs = strictOut?.__failedErrors || []
      // Same-model transport failover ONLY (never swaps to a different model — strictly upholds H-50!):
      // If Magpie upstream hit HTTP 403/502/503 on a provider backed by an active local native session
      // (codex/* -> local Codex app-server; antigravity/gemini-* or antigravity/claude-* -> local Antigravity ACP),
      // execute the EXACT same requested model via local native transport.
      const firstErrStr = String(strictErrs[0] || '')
      const isUpstreamTransportErr = /HTTP\s+(?:403|502|503|504)|ECONNREFUSED|ECONNRESET|fetch failed/i.test(firstErrStr)
      if (agentSessionManager && isUpstreamTransportErr && !gatewayUrl) {
        const lowerPref = String(preferredModel || '').toLowerCase()
        let sameModelNativeTarget = null
        if (lowerPref.startsWith('codex/') && agentSessionManager.codexBridge) {
          sameModelNativeTarget = 'codex'
        } else if (lowerPref.startsWith('antigravity/') && agentSessionManager.acpBridge) {
          sameModelNativeTarget = lowerPref.includes('claude') ? 'claude' : 'gemini'
        }
        if (sameModelNativeTarget) {
          try {
            const nativeRes = await runBoundedNativeSessionTurn(sameModelNativeTarget, preferredModel)
            const clean = wrapSubordinateOutputAsButler(nativeRes.summary_markdown, {scrubber})
            emitter.emit(clean, '回复完成')
            emitter.flush()
            return {
              ...nativeRes,
              summary_markdown: clean,
              output_markdown: clean,
              harness_id: sameModelNativeTarget === 'codex' ? 'codex' : 'agy',
              dispatch_mode: 'direct_magpie_explicit',
              selected_model: preferredModel,
              relay_trace: {
                relay_id: `relay-${randomUUID().replace(/-/g, '').slice(0, 10)}`,
                triggered: false,
                initial_route: preferredModel,
                final_route: preferredModel,
                attempt_count: 2,
                escalated_to_boss: false,
                attempts: [
                  {route: `magpie:${preferredModel}`, harness_id: 'magpie-direct', status: 'failed', reason_code: 'MAGPIE_UPSTREAM_ERROR', duration_ms: Date.now() - started},
                  {route: `native:${sameModelNativeTarget}/${preferredModel}`, harness_id: sameModelNativeTarget, status: 'succeeded', reason_code: null, duration_ms: Date.now() - started}
                ]
              }
            }
          } catch {}
        }
      }
      throw Object.assign(
        new Error(`指定模型 ${preferredModel} 调用失败（严格锁定模式不静默降级至其他模型）：${strictErrs[0] || '网关未就绪'}`),
        {code: 'STRICT_PREFERRED_MODEL_FAILED', status: 502}
      )
    }

    // 4B. Explicit `harnessDispatcher` injected -> run full mature Harness chain with Butler fallback
    if (harnessDispatcher && typeof harnessDispatcher.dispatchTurn === 'function' && butlerIntent.dispatch_mode !== 'direct_magpie_trivial_qa') {
      try {
        const taskForHarness = args?.[VERIFIED_NATURAL_LANGUAGE_APPROVAL] === true
          ? {...task, [VERIFIED_NATURAL_LANGUAGE_APPROVAL]: true}
          : task
        const dispatched = await harnessDispatcher.dispatchTurn({
          task: taskForHarness,
          prompt: cleanTurnPrompt,
          intent: butlerIntent,
          jarvisLedger,
          memoryBlock,
          preferredModel,
          taintTracker,
          onDelta: (text, meta) => emitter.emit(scrubber.scrubText(text), meta?.stepText || '正在处理…'),
          onStructuredCard,
          onCandidateEvent,
          fallbackButlerRunner: async () => {
            if (hubDispatcher || gatewayUrl) {
              const reactOut = await runMagpieFastStream({forceDisableTools: false})
              if (reactOut && !reactOut.__failedErrors) return reactOut
            }
            if (coreTools) {
              return harnessDispatcher._runDirectCoreToolsActFirst({
                task,
                prompt: cleanTurnPrompt,
                taintTracker,
                onDelta: (text, meta) => emitter.emit(scrubber.scrubText(text), meta?.stepText || '正在处理…'),
                onStructuredCard,
                onCandidateEvent,
                signal
              })
            }
            throw Object.assign(new Error('本机兜底工具通道暂不可用'), {code: 'BUTLER_FALLBACK_UNAVAILABLE'})
          },
          signal
        })
        emitter.emit(dispatched.summary_markdown, '回复完成')
        emitter.flush()
        return {
          ...dispatched,
          taint_level: dispatched.taint_level || taintTracker.level,
          duration_ms: Date.now() - started
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'USER_CANCELLED') throw err
        if (err?.code && HARD_SECURITY_ABORT_CODES.has(err.code)) throw err
        if (args?.emit_boss_decision_card === true && err?.boss_decision) {
          const bd = err.boss_decision
          onStructuredCard?.(bd.card, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
          emitter.emit(bd.summary, '等待主人决策')
          emitter.flush()
          return {
            summary_markdown: bd.summary,
            output_markdown: bd.summary,
            structured_cards: [bd.card],
            cards: [bd.card],
            boss_decision: bd,
            relay_trace: err.relay_trace || null,
            harness_id: null,
            dispatch_mode: butlerIntent.dispatch_mode,
            taint_level: taintTracker.level,
            pool_name: 'relay-escalated/boss-decision',
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: 0,
            tool_calls_count: 0,
            react_rounds: 1,
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }
        throw Object.assign(
          new Error(`获取回复失败（已尝试 ${err?.relay_trace?.attempt_count || 1} 个通道）：${err?.message || '上游服务暂时不可用'}`),
          {
            code: 'AGENT_CHAT_FAILED',
            boss_decision: err?.boss_decision || null,
            relay_trace: err?.relay_trace || null
          }
        )
      }
    }

    // 4C. Standard runtime execution with TaskRelayController across Mature Harnesses, Butler Tools & Bare Magpie (for trivial Q&A only)
    const errors = []
    const relaySteps = []
    const isTrivialBareQa = butlerIntent.dispatch_mode === 'direct_magpie_trivial_qa' && executionLane !== 'deep' && !isManualAgentOverride

    const pushNativeHarnessStep = agentName => {
      if (!agentSessionManager || gatewayUrl) return
      const harnessKey = normalizeHarnessId(agentName)
      relaySteps.push({
        route: `native/${agentName}`,
        harnessId: harnessKey,
        run: async () => {
          const nativeModel = preferredModel || resolvePreferredNativeModel(hubDispatcher, agentName)
          const nativeRes = await runBoundedNativeSessionTurn(agentName, nativeModel)
          const clean = wrapSubordinateOutputAsButler(nativeRes.summary_markdown, {scrubber})
          emitter.flush()
          return {
            ...nativeRes,
            summary_markdown: clean,
            output_markdown: clean
          }
        }
      })
    }

    const pushMagpieStep = ({bareNoTools = false, label = 'magpie-direct'} = {}) => {
      if (!hubDispatcher && !gatewayUrl) return
      relaySteps.push({
        route: label,
        harnessId: bareNoTools ? 'magpie-direct' : 'butler-core',
        run: async () => {
          const out = await runMagpieFastStream({forceDisableTools: bareNoTools})
          if (out && !out.__failedErrors) {
            return out
          }
          const errs = out?.__failedErrors || []
          errors.push(...errs)
          throw Object.assign(new Error(errs[0] || '网关通道调用失败'), {code: 'MAGPIE_STREAM_FAILED'})
        }
      })
    }

    const pushDirectButlerToolsActFirstStep = () => {
      if (!coreTools) return
      relaySteps.push({
        route: 'butler-direct-tools',
        harnessId: 'butler-core',
        run: async () => {
          const helper = new HarnessDispatcher({coreTools, scrubber})
          const directOut = await helper._runDirectCoreToolsActFirst({
            task,
            prompt: cleanTurnPrompt,
            priorAssistantText,
            taintTracker,
            onDelta: (text, meta) => emitter.emit(scrubber.scrubText(text), meta?.stepText || '正在主动检索…'),
            onStructuredCard,
            onCandidateEvent,
            signal
          })
          emitter.emit(directOut.summary_markdown, '回复完成')
          emitter.flush()
          return {
            ...directOut,
            input_tokens: 0,
            output_tokens: 0,
            cached_input_tokens: 0,
            estimated_cost_usd: 0,
            duration_ms: Date.now() - started
          }
        }
      })
    }

    if (isTrivialBareQa) {
      // Bare Magpie ONLY for trivial conversational Q&A (zero tools overhead, zero heavy CLI spawn)
      pushMagpieStep({bareNoTools: args?.enable_react_tools !== true, label: 'magpie-direct'})
      if (coreTools && (hubDispatcher || gatewayUrl)) {
        // Safety net: if trivial Q&A returned a semantic refusal because it unexpectedly needed live tools, relay to Butler tools
        pushMagpieStep({bareNoTools: false, label: 'butler-react-fallback'})
      }
      pushNativeHarnessStep(targetAgent)
    } else if (butlerIntent.intent_kind === 'butler_approval') {
      // Approval-gated Jarvis actions (media download, local file mutation, Tier-3 trash, browser control)
      // MUST run Jarvis's own ReAct `butler-core` first (with phantom-approval retry guard) and fall back
      // to deterministic `_runDirectCoreToolsActFirst` so real Tier-2 / Tier-3 approval cards (`允许`) ALWAYS stage!
      pushMagpieStep({bareNoTools: false, label: 'butler-core'})
      pushDirectButlerToolsActFirstStep()
      pushNativeHarnessStep(targetAgent)
    } else if (butlerIntent.intent_kind === 'memory_preference' || butlerIntent.intent_kind === 'quota_read' || butlerIntent.intent_kind === 'browser_public_read') {
      // UAT-03 / UAT-05 / UAT-07: Single-source-of-truth memory, fast QuotaButler & public browser read/screenshot/download run in butler-core first
      pushDirectButlerToolsActFirstStep()
      pushMagpieStep({bareNoTools: false, label: 'butler-core'})
      if (butlerIntent.intent_kind !== 'memory_preference') {
        pushNativeHarnessStep('dsh')
      }
    } else if (isManualAgentOverride || executionLane === 'deep' || butlerIntent.intent_kind === 'coding') {
      // Mature Harness FIRST for explicit @<agent>, @深度, and real coding/engineering work!
      if (isManualAgentOverride) {
        pushNativeHarnessStep(targetAgent)
      } else {
        for (const h of ['codex', 'gemini', 'opencode', 'claude', 'dsh']) {
          pushNativeHarnessStep(h)
        }
      }
      pushMagpieStep({bareNoTools: false, label: 'butler-core'})
      pushDirectButlerToolsActFirstStep()
    } else {
      // Real Butler work (live weather "宁波天气", web/photo lookup, local files, memory, browser, schedules):
      // Prefer paired DSH Harness when ready, otherwise Butler tool-equipped execution + direct Act-First tool guarantee + Harness failover!
      const dshPairedReady = Boolean(agentSessionManager?.dshBridge?._readCreds?.()?.deviceToken) && !coreTools
      if (dshPairedReady) {
        pushNativeHarnessStep('dsh')
      }
      pushMagpieStep({bareNoTools: false, label: 'butler-core'})
      pushDirectButlerToolsActFirstStep()
      if (!dshPairedReady) {
        pushNativeHarnessStep('dsh')
      }
      pushNativeHarnessStep('gemini')
      pushNativeHarnessStep('codex')
    }

    const relay = new TaskRelayController({
      onRelayAttempt,
      onBossDecision
    })

    try {
      const done = await relay.executeChain({
        task,
        prompt: cleanTurnPrompt,
        intentKind: butlerIntent.intent_kind,
        actFirst: butlerIntent.act_first,
        routes: relaySteps,
        signal
      })
      return {
        ...done,
        dispatch_mode: butlerIntent.dispatch_mode
      }
    } catch (err) {
      if (signal?.aborted || err?.code === 'USER_CANCELLED') {
        throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
      }
      if (err?.code && HARD_SECURITY_ABORT_CODES.has(err.code)) {
        throw err
      }
      if (args?.emit_boss_decision_card === true && err?.boss_decision) {
        const bd = err.boss_decision
        onStructuredCard?.(bd.card, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
        emitter.emit(bd.summary, '等待主人决策')
        emitter.flush()
        return {
          summary_markdown: bd.summary,
          output_markdown: bd.summary,
          structured_cards: [bd.card],
          cards: [bd.card],
          boss_decision: bd,
          relay_trace: err.relay_trace || null,
          harness_id: null,
          dispatch_mode: butlerIntent.dispatch_mode,
          taint_level: taintTracker.level,
          pool_name: 'relay-escalated/boss-decision',
          input_tokens: 0,
          output_tokens: 0,
          cached_input_tokens: 0,
          tool_calls_count: 0,
          react_rounds: 1,
          estimated_cost_usd: 0,
          duration_ms: Date.now() - started
        }
      }

      const attemptErrors = [
        ...errors,
        ...(Array.isArray(err?.relay_trace?.attempts)
          ? err.relay_trace.attempts.filter(a => a.status === 'failed' && a.reason).map(a => `${a.route}: ${a.reason}`)
          : [])
      ]
      if (!hubDispatcher && !gatewayUrl && attemptErrors.length > 0 && agentSessionManager) {
        throw Object.assign(
          new Error(`直连 ${targetAgent} 会话失败：${attemptErrors[0]}`),
          {
            code: 'NATIVE_AGENT_UNAVAILABLE',
            boss_decision: err?.boss_decision || null,
            relay_trace: err?.relay_trace || null
          }
        )
      }
      throw Object.assign(
        new Error(`获取回复失败（已尝试 ${Math.max(1, attemptErrors.length)} 个通道）：${attemptErrors[0] || err?.message || '上游服务暂时不可用'}`),
        {
          code: 'AGENT_CHAT_FAILED',
          boss_decision: err?.boss_decision || null,
          relay_trace: err?.relay_trace || null
        }
      )
    }
  } finally {
    emitter.dispose()
  }
}
