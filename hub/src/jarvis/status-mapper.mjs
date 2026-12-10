import {validateAgainstJarvisSchema} from './contract.mjs'

export const JARVIS_STATUSES = Object.freeze([
  'created',
  'routed',
  'running',
  'awaiting_confirmation',
  'completed',
  'failed',
  'cancelled'
])

export const HUB_LEGACY_STATUSES = Object.freeze([
  '待拆解',
  '已分派',
  '执行中',
  '待验收',
  '已通过',
  '已打回',
  '已取消'
])

export const JARVIS_TERMINAL_STATUSES = Object.freeze(new Set(['completed', 'cancelled']))

export const JARVIS_ALLOWED_TRANSITIONS = Object.freeze({
  created: Object.freeze(['routed', 'cancelled']),
  routed: Object.freeze(['awaiting_confirmation', 'running', 'failed', 'cancelled']),
  running: Object.freeze(['awaiting_confirmation', 'completed', 'failed', 'cancelled']),
  awaiting_confirmation: Object.freeze(['running', 'cancelled']),
  failed: Object.freeze(['routed', 'cancelled']),
  completed: Object.freeze([]),
  cancelled: Object.freeze([])
})

const MAX_ATTACHMENT_COUNT = 24
const MAX_SINGLE_ATTACHMENT_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

export function isValidJarvisTransition(fromStatus, toStatus) {
  const allowed = JARVIS_ALLOWED_TRANSITIONS[fromStatus]
  return Array.isArray(allowed) ? allowed.includes(toStatus) : false
}

export function mapHubToJarvisStatus({
  hubStatus,
  hasPendingConfirmation = false,
  hasPendingQuestion = false,
  isCancelled = false,
  hasTerminalFailure = false
} = {}) {
  if (isCancelled || hubStatus === '已取消') return 'cancelled'
  if (hubStatus === '待拆解') return 'created'
  if (hubStatus === '已通过') return 'completed'
  if (hubStatus === '已打回') return 'failed'
  if (hubStatus === '待验收') return 'awaiting_confirmation'
  if (hubStatus === '已分派') {
    if (hasPendingConfirmation || hasPendingQuestion) return 'awaiting_confirmation'
    if (hasTerminalFailure) return 'failed'
    return 'routed'
  }
  if (hubStatus === '执行中') {
    if (hasPendingConfirmation || hasPendingQuestion) return 'awaiting_confirmation'
    return 'running'
  }
  throw new Error(`Unsupported Hub status for Jarvis mapping: ${String(hubStatus)}`)
}

export function mapJarvisToHubStatus(jarvisStatus, {confirmationSource = 'l2_l3'} = {}) {
  switch (jarvisStatus) {
    case 'created':
      return {
        hub_status: '待拆解',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: false
        }
      }
    case 'routed':
      return {
        hub_status: '已分派',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: false
        }
      }
    case 'running':
      return {
        hub_status: '执行中',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: false
        }
      }
    case 'awaiting_confirmation':
      if (confirmationSource === 'review') {
        return {
          hub_status: '待验收',
          hub_flags: {
            has_pending_confirmation: false,
            has_pending_question: false,
            is_cancelled: false,
            has_terminal_failure: false
          }
        }
      }
      if (confirmationSource === 'gate_question') {
        return {
          hub_status: '已分派',
          hub_flags: {
            has_pending_confirmation: false,
            has_pending_question: true,
            is_cancelled: false,
            has_terminal_failure: false
          }
        }
      }
      return {
        hub_status: '已分派',
        hub_flags: {
          has_pending_confirmation: true,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: false
        }
      }
    case 'completed':
      return {
        hub_status: '已通过',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: false
        }
      }
    case 'failed':
      return {
        hub_status: '已打回',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: false,
          has_terminal_failure: true
        }
      }
    case 'cancelled':
      return {
        hub_status: '已取消',
        hub_flags: {
          has_pending_confirmation: false,
          has_pending_question: false,
          is_cancelled: true,
          has_terminal_failure: false
        }
      }
    default:
      throw new Error(`Unsupported Jarvis status: ${String(jarvisStatus)}`)
  }
}

export function validateJarvisTaskInvariants(task) {
  const schemaRes = validateAgainstJarvisSchema('JarvisTask', task)
  const errors = [...schemaRes.errors]
  if (!task || typeof task !== 'object') {
    return {ok: false, errors}
  }

  if (['routed', 'running', 'awaiting_confirmation', 'completed', 'failed'].includes(task.status)) {
    const reason = task.routing_decision?.reason_text
    if (typeof reason !== 'string' || !reason.trim()) {
      errors.push({
        path: '$.routing_decision.reason_text',
        keyword: 'invariant',
        message: 'routing_decision.reason_text must be non-empty once task is routed'
      })
    }
  }

  if (Array.isArray(task.attachments)) {
    if (task.attachments.length > MAX_ATTACHMENT_COUNT) {
      errors.push({
        path: '$.attachments',
        keyword: 'invariant',
        message: `Attachment count ${task.attachments.length} exceeds limit ${MAX_ATTACHMENT_COUNT}`
      })
    }
    let totalBytes = 0
    for (let i = 0; i < task.attachments.length; i++) {
      const att = task.attachments[i]
      if (typeof att?.storage_ref !== 'string' || !att.storage_ref.startsWith('inputs/') || att.storage_ref.includes('..')) {
        errors.push({
          path: `$.attachments[${i}].storage_ref`,
          keyword: 'invariant',
          message: 'Input attachment must be physically isolated under inputs/ without path traversal'
        })
      }
      if (typeof att?.size_bytes === 'number') {
        if (att.size_bytes > MAX_SINGLE_ATTACHMENT_BYTES) {
          errors.push({
            path: `$.attachments[${i}].size_bytes`,
            keyword: 'invariant',
            message: `Single attachment exceeds 25 MB limit`
          })
        }
        totalBytes += att.size_bytes
      }
    }
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      errors.push({
        path: '$.attachments',
        keyword: 'invariant',
        message: `Total attachments size ${totalBytes} exceeds 50 MB limit`
      })
    }
  }

  if (Array.isArray(task.final_result?.artifacts)) {
    for (let i = 0; i < task.final_result.artifacts.length; i++) {
      const art = task.final_result.artifacts[i]
      if (typeof art?.storage_ref !== 'string' || !art.storage_ref.startsWith('outputs/') || art.storage_ref.includes('..')) {
        errors.push({
          path: `$.final_result.artifacts[${i}].storage_ref`,
          keyword: 'invariant',
          message: 'Output artifact must be physically isolated under outputs/ without path traversal'
        })
      }
    }
  }

  for (const field of ['created_at', 'updated_at', 'routed_at', 'started_at', 'completed_at']) {
    const val = task[field]
    if (val !== null && val !== undefined && (typeof val !== 'string' || !UTC_ISO_RE.test(val))) {
      errors.push({
        path: `$.${field}`,
        keyword: 'invariant',
        message: `${field} must be strict ISO-8601 UTC timestamp ending in Z`
      })
    }
  }

  if (typeof task.created_at === 'string' && typeof task.updated_at === 'string') {
    if (Date.parse(task.updated_at) < Date.parse(task.created_at)) {
      errors.push({
        path: '$.updated_at',
        keyword: 'invariant',
        message: 'updated_at cannot precede created_at'
      })
    }
  }

  if (!Number.isInteger(task.seq) || task.seq < 1) {
    errors.push({
      path: '$.seq',
      keyword: 'invariant',
      message: 'seq must be a monotonic positive integer'
    })
  }

  return {ok: errors.length === 0, errors}
}
