import {validateValueAgainstSchema} from '../contract-v2.mjs'
import {validateAgainstJarvisSchema} from './contract.mjs'
import {evaluatePermissionGate} from './permissions.mjs'

export const FORBIDDEN_RAW_CAPABILITY_RE = /(^|\.)(raw_shell|shell|bash|zsh|sh|cmd|powershell|ssh|raw_ssh|exec_raw)(\.|$)/i

export const ONBOARDING_WAVES = Object.freeze({
  wave_1_m1_m2: Object.freeze(['agent_pool', 'magpie_quota', 'mac_host', 'knowledge_index']),
  wave_2_m3: Object.freeze(['android_device']),
  wave_3_m4: Object.freeze(['windows_host', 'cloud_server', 'gpu_compute'])
})

export function validateExecutorManifestSecurity(manifest) {
  const schemaCheck = validateAgainstJarvisSchema('ExecutorCapabilityManifest', manifest)
  const errors = [...schemaCheck.errors]
  if (!manifest || typeof manifest !== 'object') {
    return {ok: false, errors}
  }

  if (manifest.allow_raw_shell !== false) {
    errors.push({
      path: '$.allow_raw_shell',
      keyword: 'security',
      message: 'Raw shell execution is strictly forbidden in Jarvis executor manifests'
    })
  }
  if (manifest.allow_raw_ssh !== false) {
    errors.push({
      path: '$.allow_raw_ssh',
      keyword: 'security',
      message: 'Raw SSH passthrough is strictly forbidden in Jarvis executor manifests'
    })
  }

  const seenCaps = new Set()
  for (let i = 0; i < (manifest.capabilities || []).length; i++) {
    const cap = manifest.capabilities[i]
    const id = String(cap?.capability_id || '')
    if (FORBIDDEN_RAW_CAPABILITY_RE.test(id)) {
      errors.push({
        path: `$.capabilities[${i}].capability_id`,
        keyword: 'security',
        message: `Capability "${id}" violates raw shell/SSH prohibition`
      })
    }
    if (seenCaps.has(id)) {
      errors.push({
        path: `$.capabilities[${i}].capability_id`,
        keyword: 'unique',
        message: `Duplicate capability_id "${id}" in manifest`
      })
    }
    seenCaps.add(id)
    if (cap?.risk_level === 'L3' && cap?.rollback_strategy !== 'irreversible_requires_l3') {
      errors.push({
        path: `$.capabilities[${i}].rollback_strategy`,
        keyword: 'security',
        message: `L3 capability "${id}" must declare rollback_strategy "irreversible_requires_l3"`
      })
    }
  }

  if (manifest.executor_type === 'mcp_bridge') {
    if (!manifest.mcp_bridge) {
      errors.push({
        path: '$.mcp_bridge',
        keyword: 'required',
        message: 'mcp_bridge executor must include mcp_bridge descriptor'
      })
    } else {
      for (let i = 0; i < (manifest.mcp_bridge.exposed_tools || []).length; i++) {
        const binding = manifest.mcp_bridge.exposed_tools[i]
        if (!seenCaps.has(binding.mapped_capability_id)) {
          errors.push({
            path: `$.mcp_bridge.exposed_tools[${i}].mapped_capability_id`,
            keyword: 'consistency',
            message: `MCP tool "${binding.tool_name}" references undeclared capability "${binding.mapped_capability_id}"`
          })
        }
      }
    }
  }

  return {ok: errors.length === 0, errors}
}

export function validateRpcResponseEnvelope(response) {
  const schemaCheck = validateAgainstJarvisSchema('ExecutorRpcResponse', response)
  const errors = [...schemaCheck.errors]
  const hasResult = response?.result !== null && response?.result !== undefined
  const hasError = response?.error !== null && response?.error !== undefined
  if (hasResult === hasError) {
    errors.push({
      path: '$',
      keyword: 'oneOf',
      message: 'JSON-RPC 2.0 response must contain exactly one of non-null result or non-null error'
    })
  }
  return {ok: errors.length === 0, errors}
}

export class ExecutorRegistry {
  constructor() {
    this.manifests = new Map()
  }

  register(manifest) {
    const check = validateExecutorManifestSecurity(manifest)
    if (!check.ok) {
      const err = new Error(`Executor manifest rejected: ${check.errors.map(e => e.message).join('; ')}`)
      err.code = 'INVALID_EXECUTOR_MANIFEST'
      err.errors = check.errors
      throw err
    }
    this.manifests.set(manifest.executor_id, structuredClone(manifest))
    return this.manifests.get(manifest.executor_id)
  }

  get(executorId) {
    return this.manifests.get(executorId) || null
  }

  listByWave(wave) {
    return [...this.manifests.values()].filter(m => !wave || m.onboarding_wave === wave)
  }

  validateInvocation(rpcRequest, {secretKey = null, consumedNonces = null, nowMs = Date.now(), hasRollbackSnapshot = false} = {}) {
    const reqCheck = validateAgainstJarvisSchema('ExecutorRpcRequest', rpcRequest)
    if (!reqCheck.ok) {
      return {ok: false, code: 'INVALID_RPC_REQUEST', errors: reqCheck.errors}
    }
    const params = rpcRequest.params
    const manifest = this.manifests.get(params.executor_id)
    if (!manifest) {
      return {ok: false, code: 'UNKNOWN_EXECUTOR', reason: `未注册的执行器: ${params.executor_id}`}
    }
    if (rpcRequest.method !== 'capability.invoke') {
      return {ok: true, manifest}
    }
    const cap = manifest.capabilities.find(c => c.capability_id === params.capability_id)
    if (!cap) {
      return {
        ok: false,
        code: 'CAPABILITY_NOT_WHITELISTED',
        reason: `执行器 ${params.executor_id} 未声明能力白名单: ${params.capability_id}`
      }
    }
    if (params.risk_level !== cap.risk_level) {
      return {
        ok: false,
        code: 'RISK_LEVEL_MISMATCH',
        reason: `请求风险等级 (${params.risk_level}) 与能力白名单声明 (${cap.risk_level}) 不一致`
      }
    }
    const argsCheck = validateValueAgainstSchema(cap.input_schema, params.arguments, cap.input_schema)
    if (!argsCheck.ok) {
      return {
        ok: false,
        code: 'INVALID_CAPABILITY_ARGUMENTS',
        reason: '能力调用参数未通过 input_schema 校验',
        errors: argsCheck.errors
      }
    }

    const actionScope = params.confirmation_token?.action_scope || {
      capability_id: cap.capability_id,
      targets: Array.isArray(params.arguments?.paths)
        ? params.arguments.paths
        : Array.isArray(params.arguments?.moves)
          ? params.arguments.moves.map(m => String(m?.from || 'unknown'))
          : [params.executor_id],
      summary: cap.description,
      irreversible: cap.risk_level === 'L3',
      estimated_cost_usd: 0
    }

    const gate = evaluatePermissionGate({
      taskId: params.task_id,
      stepId: params.step_id,
      riskLevel: cap.risk_level,
      capabilityId: cap.capability_id,
      actionScope,
      targetDeviceId: manifest.node_id,
      hasRollbackSnapshot: hasRollbackSnapshot || cap.rollback_strategy === 'reversible_snapshot' || cap.rollback_strategy === 'git_worktree',
      confirmationToken: params.confirmation_token,
      secretKey,
      consumedNonces,
      nowMs
    })
    if (!gate.allowed) {
      return {ok: false, code: gate.code, reason: gate.reason, gate}
    }
    return {ok: true, manifest, capability: cap, gate}
  }
}
