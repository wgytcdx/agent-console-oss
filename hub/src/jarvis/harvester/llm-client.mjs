import {getGatewayLoopbackInfo} from '../fast-lane-pool.mjs'
import {OutputScrubber} from '../security-firewall.mjs'

export function parseJsonFromLlmText(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = []
  if (fenced?.[1]) candidates.push(fenced[1].trim())
  candidates.push(text)
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1))
  }
  const firstBracket = text.indexOf('[')
  const lastBracket = text.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(text.slice(firstBracket, lastBracket + 1))
  }
  for (const cand of candidates) {
    try {
      return JSON.parse(cand)
    } catch {}
  }
  return null
}

/**
 * Decoupled LLM client for Idle Quota Harvester plugins.
 * Routes to local Magpie loopback gateway by default, scrubs prompts via D1-D4 OutputScrubber,
 * enforces per-request timeouts, and supports clean mock injection (`completeFn`).
 */
export class HarvesterLlmClient {
  constructor({
    completeFn = null,
    fetchImpl = globalThis.fetch,
    scrubber = null,
    magpieBaseUrl = null,
    apiKey = null,
    defaultTimeoutMs = 90_000
  } = {}) {
    this._completeFn = typeof completeFn === 'function' ? completeFn : null
    this.fetchImpl = fetchImpl
    this.scrubber = scrubber || new OutputScrubber()
    this.magpieBaseUrl = magpieBaseUrl ? String(magpieBaseUrl).replace(/\/+$/, '') : null
    this.apiKey = apiKey || null
    this.defaultTimeoutMs = Math.max(3000, Number(defaultTimeoutMs) || 90_000)
  }

  _resolveBaseUrl() {
    if (this.magpieBaseUrl) return this.magpieBaseUrl
    const info = getGatewayLoopbackInfo()
    return info?.baseUrl || 'http://127.0.0.1:3425'
  }

  async complete({
    model = 'auto/deepseek-v4.1-flash',
    system = '',
    prompt = '',
    temperature = 0.2,
    maxTokens = 4096,
    enableThinking = false,
    timeoutMs = this.defaultTimeoutMs
  } = {}) {
    const cleanSystem = this.scrubber.scrubText(String(system || ''))
    const cleanPrompt = this.scrubber.scrubText(String(prompt || ''))
    const started = Date.now()

    if (this._completeFn) {
      try {
        const res = await this._completeFn({
          model,
          system: cleanSystem,
          prompt: cleanPrompt,
          temperature,
          maxTokens,
          timeoutMs
        })
        const latencyMs = Number.isFinite(Number(res?.latency_ms)) ? Number(res.latency_ms) : Math.max(1, Date.now() - started)
        return {
          ok: res?.ok !== false,
          model: String(res?.model || model),
          text: String(res?.text ?? res?.content ?? ''),
          input_tokens: Number(res?.input_tokens || 0),
          output_tokens: Number(res?.output_tokens || 0),
          latency_ms: latencyMs,
          error: res?.error || null
        }
      } catch (err) {
        return {
          ok: false,
          model: String(model),
          text: '',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: Math.max(1, Date.now() - started),
          error: err?.message || String(err)
        }
      }
    }

    const baseUrl = this._resolveBaseUrl()
    const headers = {'content-type': 'application/json'}
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`

    const messages = []
    if (cleanSystem) messages.push({role: 'system', content: cleanSystem})
    messages.push({role: 'user', content: cleanPrompt})

    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(Math.max(3000, Number(timeoutMs) || this.defaultTimeoutMs))
      : undefined

    try {
      const resp = await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages,
          temperature,
          max_tokens: maxTokens,
          enable_thinking: Boolean(enableThinking),
          stream: false
        }),
        redirect: 'error',
        signal
      })
      const rawText = await resp.text().catch(() => '')
      const latencyMs = Math.max(1, Date.now() - started)
      if (!resp.ok) {
        return {
          ok: false,
          model: String(model),
          text: '',
          input_tokens: 0,
          output_tokens: 0,
          latency_ms: latencyMs,
          error: `HTTP ${resp.status}: ${rawText.slice(0, 180)}`
        }
      }
      const parsed = parseJsonFromLlmText(rawText) || {}
      const msg = parsed?.choices?.[0]?.message || {}
      const content = String(msg.content || '')
      const reasoning = String(msg.reasoning_content || '')
      const usage = parsed?.usage || {}
      const effectiveText = content.trim()
        ? content
        : (parseJsonFromLlmText(reasoning) ? reasoning : '')
      return {
        ok: Boolean(effectiveText),
        model: String(parsed?.model || model),
        text: effectiveText,
        reasoning_tokens: Number(usage?.completion_tokens_details?.reasoning_tokens || 0),
        input_tokens: Number(usage.prompt_tokens || 0),
        output_tokens: Number(usage.completion_tokens || 0),
        latency_ms: latencyMs,
        error: effectiveText ? null : 'EMPTY_CONTENT_BUDGET_EXHAUSTED_IN_REASONING'
      }
    } catch (err) {
      return {
        ok: false,
        model: String(model),
        text: '',
        input_tokens: 0,
        output_tokens: 0,
        latency_ms: Math.max(1, Date.now() - started),
        error: err?.message || String(err)
      }
    }
  }
}
