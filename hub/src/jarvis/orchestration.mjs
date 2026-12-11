import {JARVIS_CONTRACT_VERSION} from './contract.mjs'

export const DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS = 180
export const DEFAULT_PARALLEL_MAX_CONCURRENCY = 4

// Locked by Gate 0 DEC-03 (Plan A1, 2026-12-08):
// Codex + Gemini (via local agy / hub gemini.mjs -> agy.mjs) -> local dsh summary, fallback Claude.
export const BLIND_DEFAULT_CONFIG = Object.freeze({
  sideA: Object.freeze({
    participant_id: 'side_a',
    role: 'blind_side_a',
    executor_id: 'codex',
    channel: 'magpie',
    model_id: 'auto/gpt-6.2-sol',
    context_isolation: 'physical_isolated'
  }),
  sideB: Object.freeze({
    participant_id: 'side_b',
    role: 'blind_side_b',
    executor_id: 'gemini',
    channel: 'agy',
    model_id: 'antigravity/gemini-4-neon-high',
    context_isolation: 'physical_isolated'
  }),
  summarizer: Object.freeze({
    executor_id: 'dsh',
    channel: 'local-loopback',
    local_only: true,
    anonymized_labels: Object.freeze(['观点 1', '观点 2'])
  }),
  fallback_chain: Object.freeze(['claude', 'dsh']),
  timeout_seconds: DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS
})

const AGENT_PROFILES = Object.freeze({
  codex: {executor_id: 'codex', channel: 'magpie', model_id: 'auto/gpt-6.2-sol'},
  gemini: {executor_id: 'gemini', channel: 'agy', model_id: 'antigravity/gemini-4-neon-high'},
  dsh: {executor_id: 'dsh', channel: 'local-loopback', model_id: 'local/dsh'},
  claude: {executor_id: 'claude', channel: 'agy', model_id: 'antigravity/claude-sonnet-5-5-high'},
  image: {executor_id: 'image', channel: 'image-router', model_id: 'codex-aeon/gpt-image-2'},
  mac: {executor_id: 'mac-local-executor', channel: 'loopback_http_ws', model_id: null},
  win: {executor_id: 'win-worker-executor', channel: 'relay_wss', model_id: null},
  cloud: {executor_id: 'cloud-server-executor', channel: 'relay_wss', model_id: null},
  gpu: {executor_id: 'gpu-job-executor', channel: 'relay_wss', model_id: null}
})

const DIRECTIVE_RULES = [
  {mode: 'blind', primary_prefix: '@双盲', aliases: ['/blind'], re: /^(?:@双盲|\/blind)(?:\s+([\s\S]+))?$/i},
  {mode: 'review', primary_prefix: '@评审', aliases: ['/review'], re: /^(?:@评审|\/review)(?:\s+([\s\S]+))?$/i},
  {mode: 'parallel', primary_prefix: '@并行', aliases: ['/parallel'], re: /^(?:@并行|\/parallel)(?:\s+([\s\S]+))?$/i},
  {mode: 'local', primary_prefix: '@本地', aliases: ['/local'], re: /^(?:@本地|\/local)(?:\s+([\s\S]+))?$/i}
]

const TARGET_AGENT_RE = /^(?:@指定\s+([a-zA-Z0-9_-]+)|@(codex|gemini|dsh|claude|image|mac|win|cloud|gpu)|\/agent\s+([a-zA-Z0-9_-]+))(?:\s+([\s\S]+))?$/i

export function parseOrchestrationDirective(rawInput, {
  timeoutSeconds = DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS,
  maxConcurrency = DEFAULT_PARALLEL_MAX_CONCURRENCY
} = {}) {
  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) {
    throw new Error('Orchestration input must not be empty')
  }

  for (const rule of DIRECTIVE_RULES) {
    const match = rule.re.exec(trimmed)
    if (!match) continue
    const cleanPrompt = String(match[1] ?? '').trim()
    if (!cleanPrompt) {
      throw new Error(`Directive ${rule.primary_prefix} requires a non-empty task prompt`)
    }
    return buildDirectiveSpec({
      mode: rule.mode,
      primaryPrefix: rule.primary_prefix,
      aliases: rule.aliases,
      rawInput: trimmed,
      cleanPrompt,
      targetAgent: rule.mode === 'local' ? 'dsh' : null,
      timeoutSeconds,
      maxConcurrency
    })
  }

  const targetMatch = TARGET_AGENT_RE.exec(trimmed)
  if (targetMatch) {
    const targetName = String(targetMatch[1] || targetMatch[2] || targetMatch[3] || '').toLowerCase()
    const cleanPrompt = String(targetMatch[4] ?? '').trim()
    if (!cleanPrompt) {
      throw new Error(`Directive @${targetName} requires a non-empty task prompt`)
    }
    return buildDirectiveSpec({
      mode: 'target_agent',
      primaryPrefix: '@指定',
      aliases: ['@codex', '@gemini', '@dsh', '@claude', '@mac'],
      rawInput: trimmed,
      cleanPrompt,
      targetAgent: targetName,
      timeoutSeconds,
      maxConcurrency: 1
    })
  }

  return {
    mode: 'none',
    raw_input: trimmed,
    clean_prompt: trimmed
  }
}

function buildDirectiveSpec({
  mode,
  primaryPrefix,
  aliases,
  rawInput,
  cleanPrompt,
  targetAgent,
  timeoutSeconds,
  maxConcurrency
}) {
  const safeTimeout = Math.max(10, Math.trunc(timeoutSeconds))
  const safeConcurrency = Math.max(1, Math.min(4, Math.trunc(maxConcurrency)))

  if (mode === 'blind') {
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      mode: 'blind',
      primary_prefix: primaryPrefix,
      aliases: [...aliases],
      raw_input: rawInput,
      clean_prompt: cleanPrompt,
      target_agent: null,
      participants: [{...BLIND_DEFAULT_CONFIG.sideA}, {...BLIND_DEFAULT_CONFIG.sideB}],
      summarizer: {
        ...BLIND_DEFAULT_CONFIG.summarizer,
        anonymized_labels: [...BLIND_DEFAULT_CONFIG.summarizer.anonymized_labels]
      },
      fallback_chain: [...BLIND_DEFAULT_CONFIG.fallback_chain],
      max_concurrency: 2,
      timeout_seconds: safeTimeout,
      egress_policy: 'allow_cloud_with_disclosure',
      budget_guard: {
        enforce_window_protection: true,
        enforce_429_quarantine: true,
        max_estimated_cost_usd: 2.0
      }
    }
  }

  if (mode === 'review') {
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      mode: 'review',
      primary_prefix: primaryPrefix,
      aliases: [...aliases],
      raw_input: rawInput,
      clean_prompt: cleanPrompt,
      target_agent: null,
      participants: [
        {
          participant_id: 'author_1',
          role: 'author',
          executor_id: 'codex',
          channel: 'magpie',
          model_id: 'auto/gpt-6.2-sol',
          context_isolation: 'standard'
        },
        {
          participant_id: 'reviewer_1',
          role: 'reviewer',
          executor_id: 'codex-readonly',
          channel: 'magpie',
          model_id: 'auto/gpt-6.2-sol',
          context_isolation: 'readonly_review'
        }
      ],
      summarizer: null,
      fallback_chain: ['gemini', 'claude'],
      max_concurrency: 1,
      timeout_seconds: safeTimeout,
      egress_policy: 'allow_cloud_with_disclosure',
      budget_guard: {
        enforce_window_protection: true,
        enforce_429_quarantine: true,
        max_estimated_cost_usd: 2.0
      }
    }
  }

  if (mode === 'parallel') {
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      mode: 'parallel',
      primary_prefix: primaryPrefix,
      aliases: [...aliases],
      raw_input: rawInput,
      clean_prompt: cleanPrompt,
      target_agent: null,
      participants: [
        {
          participant_id: 'worker_1',
          role: 'worker',
          executor_id: 'codex',
          channel: 'magpie',
          model_id: 'auto/gpt-6.2-sol',
          context_isolation: 'isolated_subtask'
        },
        {
          participant_id: 'worker_2',
          role: 'worker',
          executor_id: 'gemini',
          channel: 'agy',
          model_id: 'antigravity/gemini-4-neon-high',
          context_isolation: 'isolated_subtask'
        },
        {
          participant_id: 'worker_3',
          role: 'worker',
          executor_id: 'dsh',
          channel: 'local-loopback',
          model_id: 'auto/deepseek-v4.1-flash',
          context_isolation: 'isolated_subtask'
        }
      ],
      summarizer: {
        executor_id: 'dsh',
        channel: 'local-loopback',
        local_only: true,
        anonymized_labels: []
      },
      fallback_chain: ['claude'],
      max_concurrency: safeConcurrency,
      timeout_seconds: safeTimeout,
      egress_policy: 'allow_cloud_with_disclosure',
      budget_guard: {
        enforce_window_protection: true,
        enforce_429_quarantine: true,
        max_estimated_cost_usd: 3.0
      }
    }
  }

  if (mode === 'local') {
    return {
      contract_version: JARVIS_CONTRACT_VERSION,
      mode: 'local',
      primary_prefix: primaryPrefix,
      aliases: [...aliases],
      raw_input: rawInput,
      clean_prompt: cleanPrompt,
      target_agent: 'dsh',
      participants: [
        {
          participant_id: 'local_1',
          role: 'local_worker',
          executor_id: 'dsh',
          channel: 'local-loopback',
          model_id: 'local/dsh',
          context_isolation: 'local_loopback_only'
        }
      ],
      summarizer: null,
      fallback_chain: [],
      max_concurrency: 1,
      timeout_seconds: safeTimeout,
      egress_policy: 'local_only_hard_block',
      budget_guard: {
        enforce_window_protection: true,
        enforce_429_quarantine: true,
        max_estimated_cost_usd: 0
      }
    }
  }

  const profile = AGENT_PROFILES[targetAgent] || {
    executor_id: targetAgent,
    channel: 'custom',
    model_id: null
  }
  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    mode: 'target_agent',
    primary_prefix: primaryPrefix,
    aliases: [...aliases],
    raw_input: rawInput,
    clean_prompt: cleanPrompt,
    target_agent: targetAgent,
    participants: [
      {
        participant_id: 'target_1',
        role: 'target_agent',
        executor_id: profile.executor_id,
        channel: profile.channel,
        model_id: profile.model_id,
        context_isolation: 'standard'
      }
    ],
    summarizer: null,
    fallback_chain: [],
    max_concurrency: 1,
    timeout_seconds: safeTimeout,
    egress_policy: 'allow_cloud_with_disclosure',
    budget_guard: {
      enforce_window_protection: true,
      enforce_429_quarantine: true,
      max_estimated_cost_usd: 2.0
    }
  }
}

export function createBlindIsolationPackets({taskId, cleanPrompt, attachments = [], directive}) {
  const participants = directive?.participants || [BLIND_DEFAULT_CONFIG.sideA, BLIND_DEFAULT_CONFIG.sideB]
  return participants.map((p, idx) => ({
    packet_id: `${taskId}-blind-${p.participant_id}`,
    participant_id: p.participant_id,
    executor_id: p.executor_id,
    channel: p.channel,
    model_id: p.model_id,
    isolated_workspace_dir: `workspaces/${taskId}/blind-${idx + 1}`,
    shared_peer_context: null,
    visible_peers: [],
    prompt: cleanPrompt,
    attachments: attachments.map(a => ({...a}))
  }))
}

export function anonymizeBlindOutputs(sideOutputs) {
  const labels = BLIND_DEFAULT_CONFIG.summarizer.anonymized_labels
  return sideOutputs.map((item, idx) => ({
    label: labels[idx] || `观点 ${idx + 1}`,
    content: String(item?.content ?? '').trim()
  }))
}

export function evaluateOrchestrationFallback({
  participants,
  timeoutSeconds = DEFAULT_ORCHESTRATION_TIMEOUT_SECONDS,
  fallbackExecutor = 'claude'
}) {
  const list = Array.isArray(participants) ? participants : []
  const totalCount = Math.max(1, list.length)
  const completedCount = list.filter(p => p?.status === 'completed').length
  const failedParticipants = list.filter(p => p?.status === 'failed')

  if (failedParticipants.length === 0 && completedCount === totalCount) {
    return {
      degraded: false,
      timeout_seconds: timeoutSeconds,
      completed_count: completedCount,
      total_count: totalCount,
      status_banner: `已完成 ${completedCount}/${totalCount} 独立评估并可进入本地 dsh 汇总`,
      fallback_executor: fallbackExecutor,
      available_actions: []
    }
  }

  const failedNames = failedParticipants.map(p => p.executor_id).join(', ') || '未知参与方'
  return {
    degraded: true,
    timeout_seconds: timeoutSeconds,
    completed_count: completedCount,
    total_count: totalCount,
    status_banner: `仅完成 ${completedCount}/${totalCount}：${failedNames} 超时（${timeoutSeconds}s）或失败，请选择重试、切换替补 ${fallbackExecutor} 或基于已完成部分继续`,
    fallback_executor: fallbackExecutor,
    available_actions: ['retry_failed', 'switch_fallback', 'continue_partial']
  }
}
