import {createHmac} from 'node:crypto'
import {now} from './config.mjs'

export function resolveWebhookNotifyConfig(cfg = {}) {
  const raw = cfg?.notifications?.webhook || cfg?.plugins?.notifications?.webhook || cfg?.webhookNotify || {}
  const url = String(raw.url || process.env.AGENT_CONSOLE_WEBHOOK_URL || '').trim()
  const format = String(raw.format || process.env.AGENT_CONSOLE_WEBHOOK_FORMAT || 'auto').trim().toLowerCase()
  const secretEnv = typeof raw.secretEnv === 'string' && raw.secretEnv.trim() ? raw.secretEnv.trim() : ''
  const secret = String(raw.secret || (secretEnv ? process.env[secretEnv] : '') || process.env.AGENT_CONSOLE_WEBHOOK_SECRET || '').trim()
  const enabled = raw.enabled !== false && Boolean(url && /^https?:\/\//i.test(url))
  return {enabled, url, format, secret}
}

export const resolveWebhookConfig = resolveWebhookNotifyConfig

export function formatWebhookPayload(format, {title = '', text = '', event = 'notification', url = '', meta = {}} = {}) {
  let fmt = String(format || 'auto').toLowerCase()
  if (fmt === 'auto') {
    if (/hooks\.slack\.com/i.test(url)) fmt = 'slack'
    else if (/discord(?:app)?\.com\/api\/webhooks/i.test(url)) fmt = 'discord'
    else if (/open\.feishu\.cn|open\.larksuite\.com/i.test(url)) fmt = 'feishu'
    else if (/qyapi\.weixin\.qq\.com/i.test(url)) fmt = 'wecom'
    else if (/oapi\.dingtalk\.com/i.test(url)) fmt = 'dingtalk'
    else fmt = 'json'
  }
  const combined = title ? `${title}\n${text}` : text
  if (fmt === 'slack') return {text: title ? `*${title}*\n${text}` : text}
  if (fmt === 'discord') return {content: title ? `**${title}**\n${text}` : text}
  if (fmt === 'feishu') return {msg_type: 'text', content: {text: combined}}
  if (fmt === 'wecom' || fmt === 'dingtalk') return {msgtype: 'text', text: {content: combined}}
  return {
    source: 'agent-console',
    event,
    ...(title ? {title} : {}),
    text,
    ts: now(),
    ...meta
  }
}

export function buildWebhookBody(text, {url = '', format = 'auto', meta = {}} = {}) {
  return formatWebhookPayload(format, {
    text,
    event: meta?.event || 'notification',
    url,
    meta
  })
}

export async function sendPluggableWebhook(firstArg, secondArg = {}, {meta = {}, fetchImpl = fetch} = {}) {
  const stringFirst = typeof firstArg === 'string'
  const cfg = stringFirst ? secondArg : firstArg
  const payloadInput = stringFirst ? {text: firstArg, meta} : secondArg
  const resolved = resolveWebhookNotifyConfig(cfg)
  if (!resolved.enabled) return {sent: false, reason: 'disabled'}

  const bodyObj = formatWebhookPayload(resolved.format, {
    title: payloadInput?.title || '',
    text: payloadInput?.text || '',
    event: payloadInput?.event || payloadInput?.meta?.event || meta?.event || 'notification',
    url: resolved.url,
    meta: {...meta, ...(payloadInput?.meta || {})}
  })
  const rawJson = JSON.stringify(bodyObj)
  const headers = {'Content-Type': 'application/json'}
  if (resolved.secret) {
    const sig = createHmac('sha256', resolved.secret).update(rawJson).digest('hex')
    headers['X-Agent-Console-Signature'] = `sha256=${sig}`
  }

  const res = await fetchImpl(resolved.url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers,
    body: rawJson
  })
  if (!res.ok) throw new Error(`Webhook 通知发送失败 (HTTP ${res.status})`)
  return {sent: true}
}
