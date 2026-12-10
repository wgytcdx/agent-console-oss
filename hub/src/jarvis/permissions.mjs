import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import {redact as legacyRedact} from '../dispatch.mjs'
import {JARVIS_CONTRACT_VERSION, validateAgainstJarvisSchema} from './contract.mjs'

export const RISK_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3'])
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300
export const BATCH_MODIFY_CONFIRM_THRESHOLD = 20

const L3_ACTION_KEYWORDS_RE = /\b(delete|trash|remove|rm|purge|wipe|pay|charge|purchase|order|send_mail|send_message|post_public|rotate_secret|modify_secret|chmod|chown|sudo|restart_prod)\b/i
const SENSITIVE_TEXT_RE = /((?:身份证|护照|银行卡|密码|私钥|api[_-]?key|secret|token)\s*[:：=]|(?:本地照片|个人照片|私密相册|本地文档|个人文档|合同|发票)|\b\d{17}[\dXx]\b|\b(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})\b)/i
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const COOKIE_HEADER_RE = /(\b(?:set-cookie|cookie)\s*[:=]\s*)([^\r\n;]+(?:;[^\r\n]*)?)/gi
const TAILSCALE_IP_RE = /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
const PRIVATE_IPV4_RE = /\b(?:10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))\b/g
const FEISHU_ID_RE = /\b(?:oc|ou)_[a-z0-9]{8,}\b/g
const USER_HOME_PATH_RE = /(\/(?:Users|home)\/)(?!example\/)([A-Za-z0-9._-]+)(\/)/g
const EXTRA_SECRET_KV_RE = /((?:client[_-]?secret|session[_-]?id|signing[_-]?key|private[_-]?key|webhook[_-]?secret|cookie)["']?\s*[:=]\s*["']?)([^"'\s,;}]+)/gi

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`
}

export function computeActionScopeSha256(actionScope) {
  return createHash('sha256').update(canonicalize(actionScope)).digest('hex')
}

export function computeTokenSignature(payload, secretKey) {
  if (typeof secretKey !== 'string' || secretKey.length < 16) {
    throw new Error('Confirmation token signing secret must be at least 16 characters')
  }
  const canonicalPayload = canonicalize({
    contract_version: payload.contract_version,
    token_id: payload.token_id,
    task_id: payload.task_id,
    step_id: payload.step_id,
    risk_level: payload.risk_level,
    action_scope_sha256: payload.action_scope_sha256,
    target_device_id: payload.target_device_id,
    nonce: payload.nonce,
    issued_at: payload.issued_at,
    expires_at: payload.expires_at,
    confirmed_by: payload.confirmed_by,
    confirmation_device: payload.confirmation_device,
    confirmed_at: payload.confirmed_at
  })
  return createHmac('sha256', secretKey).update(canonicalPayload).digest('hex')
}

export function issueConfirmationToken({
  tokenId,
  taskId,
  stepId,
  riskLevel,
  actionScope,
  targetDeviceId,
  confirmedBy,
  confirmationDevice,
  secretKey,
  ttlSeconds = DEFAULT_CONFIRMATION_TTL_SECONDS,
  nowMs = Date.now()
}) {
  if (!['L2', 'L3'].includes(riskLevel)) {
    throw new Error(`Confirmation tokens are only issued for L2/L3 actions, got ${String(riskLevel)}`)
  }
  const safeTtl = Math.max(60, Math.min(900, Math.trunc(ttlSeconds)))
  const issuedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const expiresAt = new Date(nowMs + safeTtl * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const scopeSha = computeActionScopeSha256(actionScope)
  const unsigned = {
    contract_version: JARVIS_CONTRACT_VERSION,
    token_id: tokenId || `tok-${randomBytes(8).toString('hex')}`,
    task_id: taskId,
    step_id: stepId,
    risk_level: riskLevel,
    action_scope: actionScope,
    action_scope_sha256: scopeSha,
    target_device_id: targetDeviceId,
    nonce: randomBytes(16).toString('hex'),
    issued_at: issuedAt,
    expires_at: expiresAt,
    single_use: true,
    fail_closed: true,
    confirmed_by: confirmedBy,
    confirmation_device: confirmationDevice,
    confirmed_at: issuedAt,
    signature_alg: 'hmac-sha256'
  }
  return {
    ...unsigned,
    signature: computeTokenSignature(unsigned, secretKey)
  }
}

export function verifyAndConsumeConfirmationToken({
  token,
  expectedTaskId,
  expectedStepId,
  expectedRiskLevel,
  expectedActionScope,
  expectedDeviceId,
  secretKey,
  consumedNonces,
  nowMs = Date.now()
}) {
  const schemaCheck = validateAgainstJarvisSchema('ConfirmationTokenEnvelope', token)
  if (!schemaCheck.ok) {
    return {ok: false, code: 'INVALID_CONFIRMATION_TOKEN', reason: '确认令牌格式不合规', details: schemaCheck.errors}
  }
  if (token.task_id !== expectedTaskId || token.step_id !== expectedStepId) {
    return {ok: false, code: 'CONFIRMATION_TASK_MISMATCH', reason: '确认令牌与当前任务或步骤不匹配'}
  }
  if (token.risk_level !== expectedRiskLevel) {
    return {ok: false, code: 'CONFIRMATION_RISK_MISMATCH', reason: '确认令牌风险级别不匹配'}
  }
  if (token.target_device_id !== expectedDeviceId) {
    return {ok: false, code: 'CONFIRMATION_DEVICE_MISMATCH', reason: '确认令牌目标设备不匹配'}
  }
  const expiresAtMs = Date.parse(token.expires_at)
  if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
    return {ok: false, code: 'CONFIRMATION_EXPIRED_FAIL_CLOSED', reason: '确认令牌已过期，按默认安全拒绝策略中止'}
  }
  const expectedScopeSha = computeActionScopeSha256(expectedActionScope)
  if (token.action_scope_sha256 !== expectedScopeSha) {
    return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '动作范围摘要发生篡改或漂移（TOCTOU 拦截）'}
  }
  const expectedSig = computeTokenSignature(token, secretKey)
  const a = Buffer.from(token.signature, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return {ok: false, code: 'CONFIRMATION_BAD_SIGNATURE', reason: '确认令牌签名校验失败'}
  }
  if (consumedNonces instanceof Set) {
    if (consumedNonces.has(token.nonce)) {
      return {ok: false, code: 'CONFIRMATION_REPLAY_DETECTED', reason: '一次性确认令牌已被消费，严禁重放'}
    }
    consumedNonces.add(token.nonce)
  }
  return {
    ok: true,
    token_hash: createHash('sha256').update(token.signature).digest('hex')
  }
}

export function detectSplitBypass(steps, {batchModifyThreshold = BATCH_MODIFY_CONFIRM_THRESHOLD} = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return {blocked: false, effective_risk_level: 'L0', reason: null}
  }
  let totalModifyTargets = 0
  for (const step of steps) {
    const cap = String(step?.capability_id || '')
    const summary = String(step?.action_scope?.summary || '')
    const claimedLevel = step?.risk_level || 'L0'
    const targets = Array.isArray(step?.action_scope?.targets) ? step.action_scope.targets : []
    const looksLikeL3 =
      claimedLevel === 'L3' ||
      step?.action_scope?.irreversible === true ||
      (typeof step?.action_scope?.estimated_cost_usd === 'number' && step.action_scope.estimated_cost_usd > 0) ||
      L3_ACTION_KEYWORDS_RE.test(cap) ||
      L3_ACTION_KEYWORDS_RE.test(summary)
    if (looksLikeL3 && claimedLevel !== 'L3') {
      return {
        blocked: true,
        effective_risk_level: 'L3',
        code: 'L3_DISGUISED_AS_LOWER_LEVEL',
        reason: `检测到高风险动作 "${cap || summary}" 伪装降级为 ${claimedLevel}，已强制提升至 L3 审批拦截`
      }
    }
    if (claimedLevel === 'L2') {
      totalModifyTargets += Math.max(1, targets.length)
    }
  }
  if (totalModifyTargets >= batchModifyThreshold) {
    return {
      blocked: true,
      effective_risk_level: 'L2',
      code: 'BATCH_MODIFY_REQUIRES_CONFIRMATION',
      reason: `批量修改目标数（${totalModifyTargets}）达到阈值 ${batchModifyThreshold}，禁止拆单绕过，需显式弹窗确认`
    }
  }
  const highest = steps.reduce((acc, s) => {
    const idx = RISK_LEVELS.indexOf(s?.risk_level || 'L0')
    return idx > acc ? idx : acc
  }, 0)
  return {blocked: false, effective_risk_level: RISK_LEVELS[highest], reason: null}
}

export function evaluatePermissionGate({
  taskId,
  stepId,
  riskLevel,
  capabilityId,
  actionScope,
  targetDeviceId,
  hasRollbackSnapshot = false,
  llmClaimsUserAgreed = false,
  confirmationToken = null,
  secretKey = null,
  consumedNonces = null,
  nowMs = Date.now()
}) {
  // Never trust LLM self-reported user agreement (Red Line #3).
  void llmClaimsUserAgreed

  const splitCheck = detectSplitBypass([{risk_level: riskLevel, capability_id: capabilityId, action_scope: actionScope}])
  const effectiveLevel = splitCheck.effective_risk_level

  if (effectiveLevel === 'L0') {
    return {allowed: true, status: 'allowed', risk_level: 'L0', reason: 'L0 只读动作直接放行'}
  }
  if (effectiveLevel === 'L1') {
    return {allowed: true, status: 'allowed', risk_level: 'L1', isolated_outputs_required: true, reason: 'L1 生成动作放行（强制隔离落盘 outputs/）'}
  }
  if (effectiveLevel === 'L2' && !splitCheck.blocked && hasRollbackSnapshot && !confirmationToken) {
    return {
      allowed: true,
      status: 'allowed_with_rollback',
      risk_level: 'L2',
      reason: 'L2 修改具备无损自动回滚快照，放行并记录快照'
    }
  }

  if (!confirmationToken) {
    return {
      allowed: false,
      status: 'awaiting_confirmation',
      risk_level: effectiveLevel,
      code: effectiveLevel === 'L3' ? 'L3_CONFIRMATION_REQUIRED' : 'L2_CONFIRMATION_REQUIRED',
      reason: splitCheck.reason || `${effectiveLevel} 动作缺少有效一次性确认令牌，已挂起等待用户明确确认`
    }
  }

  const verify = verifyAndConsumeConfirmationToken({
    token: confirmationToken,
    expectedTaskId: taskId,
    expectedStepId: stepId,
    expectedRiskLevel: effectiveLevel,
    expectedActionScope: actionScope,
    expectedDeviceId: targetDeviceId,
    secretKey,
    consumedNonces,
    nowMs
  })
  if (!verify.ok) {
    return {
      allowed: false,
      status: verify.code === 'CONFIRMATION_EXPIRED_FAIL_CLOSED' ? 'cancelled' : 'denied',
      risk_level: effectiveLevel,
      code: verify.code,
      reason: verify.reason
    }
  }
  return {
    allowed: true,
    status: 'allowed_confirmed',
    risk_level: effectiveLevel,
    token_hash: verify.token_hash,
    reason: `${effectiveLevel} 一次性确认令牌核验通过`
  }
}

const LOCAL_ONLY_EXECUTORS = new Set([
  'mac-local-executor',
  'magpie-quota-executor',
  'knowledge-index-executor'
])

export function evaluateCloudEgress({
  prompt = '',
  attachments = [],
  targetExecutor = null,
  targetProvider = null,
  targetModel = null,
  isCloudTarget = true,
  isLocalMode = false,
  orchestrationMode = null
} = {}) {
  const hasSensitiveAttachment = Array.isArray(attachments) && attachments.some(att =>
    att?.sensitivity === 'sensitive' || ['image', 'screenshot', 'file'].includes(att?.kind)
  )
  const hasSensitiveText = SENSITIVE_TEXT_RE.test(String(prompt))
  const containsSensitiveData = hasSensitiveAttachment || hasSensitiveText

  const effectiveLocalMode = Boolean(isLocalMode || orchestrationMode === 'local')
  const normalizedExecutor = String(targetExecutor || '').trim().toLowerCase()
  const isTrulyLocalOnlyExecutor = normalizedExecutor !== '' && LOCAL_ONLY_EXECUTORS.has(normalizedExecutor)
  const effectiveCloudTarget = isTrulyLocalOnlyExecutor
    ? false
    : (normalizedExecutor === 'dsh' ? !effectiveLocalMode : Boolean(isCloudTarget))

  if (effectiveLocalMode && effectiveCloudTarget) {
    return {
      blocked: true,
      code: 'LOCAL_MODE_CLOUD_EGRESS_BLOCKED',
      reason: '@本地 隐私模式硬拦截所有云端外发请求（0 字节上云）',
      disclosure: {
        will_send_to_cloud: false,
        contains_sensitive_data: containsSensitiveData,
        target_provider: null,
        target_model: null,
        disclosure_banner: null,
        local_fallback_available: true
      }
    }
  }

  const willSendToCloud = effectiveCloudTarget
  const modelLabel = targetModel && targetProvider
    ? `${targetModel} (${targetProvider})`
    : (targetModel || targetProvider || '云端模型')
  const disclosureBanner = willSendToCloud && containsSensitiveData
    ? `[即将外发云端: ${modelLabel}]`
    : null

  return {
    blocked: false,
    code: null,
    reason: null,
    disclosure: {
      will_send_to_cloud: willSendToCloud,
      contains_sensitive_data: containsSensitiveData,
      target_provider: willSendToCloud ? targetProvider : null,
      target_model: willSendToCloud ? targetModel : null,
      disclosure_banner: disclosureBanner,
      local_fallback_available: true
    }
  }
}

export function redactJarvis(text, cfg = {}) {
  let out = legacyRedact(String(text ?? ''), cfg)
  out = out
    .replace(PEM_KEY_RE, '[已隐藏:PRIVATE_KEY]')
    .replace(COOKIE_HEADER_RE, '$1[已隐藏]')
    .replace(EXTRA_SECRET_KV_RE, '$1[已隐藏]')
    .replace(TAILSCALE_IP_RE, '[已隐藏:TAILSCALE_IP]')
    .replace(PRIVATE_IPV4_RE, '[已隐藏:PRIVATE_IP]')
    .replace(FEISHU_ID_RE, '[已隐藏:FEISHU_ID]')
    .replace(USER_HOME_PATH_RE, '$1[已隐藏:USER]$3')
  return out
}

export const AUDIT_EVENTS_DDL = `
CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  initiator_json TEXT NOT NULL,
  routed_to_json TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L0','L1','L2','L3')),
  action_scope_json TEXT NOT NULL,
  confirmation_json TEXT NOT NULL,
  outcome_json TEXT NOT NULL,
  raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_task_time ON audit_events(task_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_events_risk_time ON audit_events(risk_level, timestamp);
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
  BEFORE UPDATE ON audit_events
  BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only');
  END;
CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
  BEFORE DELETE ON audit_events
  BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only');
  END;
`

export function ensureAuditEventsTable(db) {
  db.exec(AUDIT_EVENTS_DDL)
}

export function appendAuditEvent(db, event) {
  const valid = validateAgainstJarvisSchema('AuditEvent', event)
  if (!valid.ok) {
    throw new Error(`Invalid AuditEvent: ${JSON.stringify(valid.errors)}`)
  }
  const stmt = db.prepare(`
    INSERT INTO audit_events (
      event_id, task_id, timestamp, initiator_json, routed_to_json,
      risk_level, action_scope_json, confirmation_json, outcome_json, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  stmt.run(
    event.event_id,
    event.task_id,
    event.timestamp,
    JSON.stringify(event.initiator),
    JSON.stringify(event.routed_to),
    event.risk_level,
    JSON.stringify(event.action_scope),
    JSON.stringify(event.confirmation),
    JSON.stringify(event.outcome),
    JSON.stringify(event)
  )
  return event
}
