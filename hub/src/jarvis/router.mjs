import {parseOrchestrationDirective} from './orchestration.mjs'
import {evaluateCloudEgress} from './permissions.mjs'

const EXECUTOR_CATALOG = Object.freeze({
  codex: {executor_id: 'codex', executor_type: 'agent', model_id: 'auto/gpt-6.2-sol', node_id: 'mac-primary', channel: 'magpie', isCloud: true, provider: 'magpie/codex'},
  gemini: {executor_id: 'gemini', executor_type: 'agent', model_id: 'antigravity/gemini-4-neon-high', node_id: 'mac-primary', channel: 'agy', isCloud: true, provider: 'antigravity/gemini'},
  dsh: {executor_id: 'dsh', executor_type: 'agent', model_id: 'local/dsh', node_id: 'mac-primary', channel: 'local-loopback', isCloud: true, provider: 'magpie/fast-lane'},
  claude: {executor_id: 'claude', executor_type: 'agent', model_id: 'antigravity/claude-sonnet-5-5-high', node_id: 'mac-primary', channel: 'agy', isCloud: true, provider: 'antigravity/claude'},
  image: {executor_id: 'image', executor_type: 'agent', model_id: 'cloudbase/hy-image-v3.5-preview', node_id: 'mac-primary', channel: 'image-router', isCloud: true, provider: 'cloudbase/image'},
  'mac-local-executor': {executor_id: 'mac-local-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'magpie-quota-executor': {executor_id: 'magpie-quota-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'knowledge-index-executor': {executor_id: 'knowledge-index-executor', executor_type: 'device', model_id: null, node_id: 'mac-primary', channel: 'loopback_http_ws', isCloud: false, provider: null},
  'android-device-executor': {executor_id: 'android-device-executor', executor_type: 'device', model_id: null, node_id: 'android-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'win-worker-executor': {executor_id: 'win-worker-executor', executor_type: 'device', model_id: null, node_id: 'win-worker-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'cloud-server-executor': {executor_id: 'cloud-server-executor', executor_type: 'cloud', model_id: null, node_id: 'cloud-vps-primary', channel: 'relay_wss', isCloud: false, provider: null},
  'gpu-job-executor': {executor_id: 'gpu-job-executor', executor_type: 'cloud', model_id: null, node_id: 'gpu-node-primary', channel: 'relay_wss', isCloud: false, provider: null}
})

const VALID_TASK_TYPES = new Set([
  'simple_qa',
  'content_generation',
  'coding',
  'complex_evaluation',
  'device_action',
  'long_running'
])

function normalizeExecutorAlias(raw) {
  const key = String(raw || '').trim().toLowerCase()
  if (key === 'mac' || key === 'mac-local') return 'mac-local-executor'
  if (key === 'magpie' || key === 'quota') return 'magpie-quota-executor'
  if (key === 'knowledge' || key === 'history') return 'knowledge-index-executor'
  if (key === 'android' || key === 'android-device') return 'android-device-executor'
  if (key === 'win' || key === 'windows' || key === 'win-worker') return 'win-worker-executor'
  if (key === 'cloud' || key === 'vps' || key === 'cloud-server') return 'cloud-server-executor'
  if (key === 'gpu' || key === 'gpu-job') return 'gpu-job-executor'
  return key
}

const DEEP_LANE_PREFIX_RE = /^(?:@深度|\/deep|@agent)\s+/i

function stripDeepLanePrefix(raw) {
  const s = String(raw || '').trim()
  if (!DEEP_LANE_PREFIX_RE.test(s)) {
    return {forceDeep: false, prompt: s}
  }
  const stripped = s.replace(DEEP_LANE_PREFIX_RE, '').trim()
  return {forceDeep: true, prompt: stripped || s}
}

export function resolveExecutionLane({taskType, subIntent, orchestrationMode, forceDeep = false}) {
  if (forceDeep) return 'deep'
  if (['blind', 'review', 'parallel'].includes(orchestrationMode)) return 'fast'
  if (taskType === 'coding' || taskType === 'complex_evaluation' || taskType === 'device_action' || taskType === 'long_running') {
    return 'deep'
  }
  if (subIntent === 'debug_with_screenshot' || subIntent === 'code_edit') {
    return 'deep'
  }
  return 'fast'
}

function formatLaneTag(executionLane, {isLocalMode = false, executorType = 'agent', forceDeep = false} = {}) {
  if (isLocalMode) return ''
  if (executorType !== 'agent' && executorType !== 'orchestration') return ''
  if (executionLane === 'deep') {
    return forceDeep ? '（@深度 · 深度 Agent 通道）' : '（深度 Agent 通道）'
  }
  return '（极速直连通道）'
}

function resolveCloudTargetMeta(profile, {orchestrationMode = 'none', executionLane = 'fast'} = {}) {
  if (orchestrationMode === 'local') {
    return {isCloudTarget: false, targetProvider: null, targetModel: null}
  }
  if (profile.executor_id === 'dsh') {
    if (executionLane === 'deep') {
      return {
        isCloudTarget: true,
        targetProvider: 'dsh-bridge/cloud',
        targetModel: 'deepseek-harness'
      }
    }
    return {
      isCloudTarget: true,
      targetProvider: 'magpie/fast-lane',
      targetModel: 'workbuddy/deepseek-v4.1-flash'
    }
  }
  return {
    isCloudTarget: Boolean(profile.isCloud),
    targetProvider: profile.provider || null,
    targetModel: profile.model_id || null
  }
}

export function deterministicClassifyIntent(prompt, {attachments = []} = {}) {
  const text = String(prompt || '').trim()
  const hasImageAttachment = Array.isArray(attachments) && attachments.some(a => a?.kind === 'image' || a?.kind === 'screenshot')

  // Wave 3: Windows / Cloud VPS / GPU explicit asset intents
  if (/(windows|win-worker|win\s*电脑|win\s*节点)/i.test(text)) {
    const sub = /(删除|清理|trash)/i.test(text)
      ? 'win.files.trash'
      : (/(整理|移动|归档)/i.test(text)
        ? 'win.files.organize'
        : (/(运行脚本|执行脚本|巡检脚本|构建脚本|workspace\.script|跑.*测试)/i.test(text) ? 'win.workspace.script' : 'win.health.read'))
    return {taskType: 'device_action', subIntent: sub, targetAsset: 'win-worker-executor'}
  }
  if (/(云服务器|vps|cloud-server|云端日志|重启云端|扩容云)/i.test(text)) {
    const sub = /(重启|扩容|scale|restart)/i.test(text)
      ? 'cloud.instance.restart_or_scale'
      : (/(运维脚本|巡检脚本|ops)/i.test(text) ? 'cloud.ops.script' : (/(日志|tail|log)/i.test(text) ? 'cloud.logs.tail' : 'cloud.health.read'))
    return {taskType: 'device_action', subIntent: sub, targetAsset: 'cloud-server-executor'}
  }
  if (/(gpu|显卡|显存|算力|训练作业|断点续传|计费实例|开机.*gpu|停机.*gpu)/i.test(text)) {
    const sub = /(开机|停机|启动付费|停止付费|升配|计费|billing)/i.test(text)
      ? 'gpu.instance.billing_control'
      : (/(提交|跑|运行|训练|推理|批处理|队列|job)/i.test(text) ? 'gpu.job.submit' : 'gpu.status.read')
    return {taskType: sub === 'gpu.job.submit' ? 'long_running' : 'device_action', subIntent: sub, targetAsset: 'gpu-job-executor'}
  }
  if (/(搜索|查找|找一下|找|检索|索引|归档|整理).*(本地照片|本地文档|照片|相册|文档|合同|发票)/i.test(text) && !/(报错|堆栈|bug|代码|分析这张)/i.test(text)) {
    const sub = /(归档|整理移动)/i.test(text) ? 'knowledge.archive.organize' : 'knowledge.docs_photos.search'
    return {taskType: 'device_action', subIntent: sub, targetAsset: 'knowledge-index-executor'}
  }

  // Device operations (disk scan / find files / move / organize / trash / delete / cleanup)
  // Guard: never hijack explicit coding/refactoring prompts that mention a ~/repo/file.ext path!
  if (/(清理|删除|废纸篓|移入废纸篓|磁盘|空间占用|找.*文件|找.*照片|搜索.*文件|搜索.*照片|整理|移动|归档|~\/)/i.test(text) &&
      /(磁盘|目录|文件|照片|Downloads|Desktop|Documents|废纸篓|\.[a-z0-9]{1,5}\b)/i.test(text) &&
      !/(写脚本|改代码|修\s*bug|报错|堆栈|编译失败|重构|单测|diff|worktree|补丁|排查.*错误)/i.test(text)) {
    return {taskType: 'device_action', subIntent: inferDeviceSubIntent(text)}
  }

  // Magpie quota / status fast local read
  if (/(magpie|额度|配额|余额|水位|临期|消耗统计|任务历史|历史任务|查.*状态)/i.test(text) && !/(改代码|写脚本|画图|生图)/i.test(text)) {
    const isHistory = /(历史任务|任务历史|查找.*记录|搜索.*记录)/i.test(text)
    return {taskType: 'simple_qa', subIntent: isHistory ? 'history_search' : 'quota_query'}
  }

  // Long running tasks
  if (/(批量处理|持续监控|长任务|gpu\s*训练|大模型训练|后台批处理|队列渲染)/i.test(text)) {
    return {taskType: 'long_running', subIntent: 'batch_async'}
  }

  // Complex evaluation
  if (/(架构选型|方案对比|双盲|多方评估|优缺点对比|技术选型|深度评审|利弊对比)/i.test(text)) {
    return {taskType: 'complex_evaluation', subIntent: 'architecture_eval'}
  }

  // Visual / Interactive code artifacts (SVG, Mermaid, HTML/Canvas/Charts):
  // MUST match BEFORE bitmap `image_gen` so "画一张鹈鹕骑单车的纯svg" NEVER misroutes to bitmap image channel!
  if (/\b(?:svg|mermaid|html|canvas|echarts|d3|chart\.js)\b|矢量图?|流程图|架构图|时序图|状态图|思维导图|甘特图|网页组件|交互原型|单页应用/i.test(text)) {
    return {taskType: 'content_generation', subIntent: 'visual_artifact'}
  }

  // Coding tasks (H-25 guard: screenshot + error/bug/code is coding, NEVER forced to image generation!)
  // Deep engineering edits/debugging route to coding; pure lightweight Q&A stays fast-lane.
  if (/(写脚本|改代码|修\s*bug|报错|堆栈|编译失败|重构|单测|diff|worktree|补丁|排查.*错误)/i.test(text) ||
      (hasImageAttachment && /(代码|swift|kotlin|node\.js|python|sql|接口|函数|错误|异常)/i.test(text)) ||
      (/(修改|修复|实现|编写|重构|排查)/.test(text) && /(swift|kotlin|node\.js|python|sql|接口|函数|组件|仓库|\.[a-z]{1,4}\b|~\/)/i.test(text))) {
    return {taskType: 'coding', subIntent: hasImageAttachment ? 'debug_with_screenshot' : 'code_edit'}
  }

  // Content generation (explicitly distinguish bitmap image generation vs writing)
  if (/(画一张|画图|生图|生成.*图片|做一张.*图|海报|插画|渲染图|壁纸|头像)/i.test(text)) {
    return {taskType: 'content_generation', subIntent: 'image_gen'}
  }
  if (/(写文章|写一篇|润色|改写|周报|文案|邮件草稿|总结文章|起草|翻译)/i.test(text)) {
    return {taskType: 'content_generation', subIntent: 'writing'}
  }

  return {taskType: 'simple_qa', subIntent: hasImageAttachment ? 'vision_qa' : 'general_qa'}
}

function inferDeviceSubIntent(text) {
  if (/(删除|清理|移入废纸篓|清空废纸篓|remove|delete|trash)/i.test(text)) return 'mac.files.trash'
  if (/(整理|移动|归档|重命名|move|organize)/i.test(text)) return 'mac.files.move'
  if (/(磁盘|空间|占用|多大|扫描|disk|scan)/i.test(text)) return 'mac.disk.scan'
  return 'mac.files.search'
}

export function buildRetryOptions({failedExecutor, taskType, isLocalMode = false}) {
  const options = []
  if (failedExecutor) {
    options.push({
      action_id: 'retry_same',
      label: `原路重试 ${failedExecutor}`,
      target_executor: failedExecutor,
      mode: isLocalMode ? 'local' : 'target_agent'
    })
  }
  const fallbackTarget = failedExecutor === 'codex'
    ? 'gemini'
    : (failedExecutor === 'gemini' ? 'claude' : 'codex')
  if (!isLocalMode && taskType !== 'device_action') {
    options.push({
      action_id: 'switch_executor',
      label: `改派备选执行者 ${fallbackTarget}`,
      target_executor: fallbackTarget,
      mode: 'target_agent'
    })
    options.push({
      action_id: 'switch_local',
      label: '改用 @本地 (dsh) 继续（0 数据上云）',
      target_executor: 'dsh',
      mode: 'local'
    })
  } else {
    options.push({
      action_id: 'cancel',
      label: '取消当前任务',
      target_executor: null,
      mode: 'none'
    })
  }
  return options
}

export class JarvisRouter {
  constructor({quotaGuard = null, intentClassifier = null} = {}) {
    this.quotaGuard = quotaGuard
    this.intentClassifier = typeof intentClassifier === 'function' ? intentClassifier : null
  }

  async route({prompt, attachments = [], manualExecutor = null}) {
    const deepStripped = stripDeepLanePrefix(prompt)
    const forceDeep = deepStripped.forceDeep
    const rawPrompt = deepStripped.prompt
    let parsedDirective = {mode: 'none', clean_prompt: rawPrompt}
    try {
      parsedDirective = parseOrchestrationDirective(rawPrompt)
    } catch {
      parsedDirective = {mode: 'none', clean_prompt: rawPrompt}
    }

    const cleanPrompt = parsedDirective.clean_prompt || rawPrompt
    const explicitTarget = manualExecutor
      ? normalizeExecutorAlias(manualExecutor)
      : (parsedDirective.mode === 'target_agent' ? normalizeExecutorAlias(parsedDirective.target_agent) : null)

    // Layer 2: lightweight intent classifier with deterministic fallback (never blocks/crashes)
    let classified = deterministicClassifyIntent(cleanPrompt, {attachments})
    let classifierFallbackUsed = false
    if (this.intentClassifier) {
      try {
        const aiResult = await this.intentClassifier({prompt: cleanPrompt, attachments})
        if (aiResult && VALID_TASK_TYPES.has(aiResult.taskType)) {
          classified = {
            taskType: aiResult.taskType,
            subIntent: aiResult.subIntent || classified.subIntent
          }
        }
      } catch {
        classifierFallbackUsed = true
      }
    }

    // Layer 1: Direct @local hard privacy lock
    if (parsedDirective.mode === 'local') {
      const profile = EXECUTOR_CATALOG.dsh
      const egress = evaluateCloudEgress({
        prompt: cleanPrompt,
        attachments,
        targetExecutor: 'dsh',
        isCloudTarget: false,
        isLocalMode: true,
        orchestrationMode: 'local'
      })
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive: parsedDirective,
        sub_intent: classified.subIntent,
        execution_lane: resolveExecutionLane({
          taskType: classified.taskType,
          subIntent: classified.subIntent,
          orchestrationMode: 'local',
          forceDeep
        }),
        routing_decision: {
          task_type: classified.taskType,
          target_executor: 'dsh',
          reason_text: '用户指定 @本地 隐私模式，网络出口硬锁定本机回环（0 字节外发云端），由本地 dsh 执行',
          candidates: [
            {executor_id: 'dsh', model_id: profile.model_id, channel: profile.channel, score: 100, eligible: true, note: '@本地 硬锁定 0 上云'}
          ],
          manual_override: true,
          orchestration_mode: 'local',
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {
          executor_id: profile.executor_id,
          executor_type: profile.executor_type,
          model_id: profile.model_id,
          node_id: profile.node_id,
          channel: profile.channel
        }
      }
    }

    // Fetch lightweight pool health AT MOST ONCE per route() invocation (ZERO computeTaskSpendSummary / listTasks!)
    let poolHealthLoaded = false
    let cachedPoolHealth = null
    const readPoolHealthOnce = () => {
      if (!poolHealthLoaded) {
        poolHealthLoaded = true
        cachedPoolHealth = this.quotaGuard
          ? (typeof this.quotaGuard.getPoolHealth === 'function'
            ? this.quotaGuard.getPoolHealth()
            : this.quotaGuard.getSnapshot())
          : null
      }
      return cachedPoolHealth
    }

    // Layer 1: Explicit manual override (@codex / UI dropdown override)
    if (explicitTarget) {
      const profile = EXECUTOR_CATALOG[explicitTarget] || {
        executor_id: explicitTarget,
        executor_type: 'agent',
        model_id: null,
        node_id: 'mac-primary',
        channel: 'custom',
        isCloud: true,
        provider: explicitTarget
      }
      const poolHealth = readPoolHealthOnce()
      const evalQuota = this.quotaGuard
        ? this.quotaGuard.evaluateExecutor(profile.executor_id, {poolHealth})
        : {eligible: true, note: '手动指定直通'}
      if (!evalQuota.eligible) {
        return {
          ok: false,
          clean_prompt: cleanPrompt,
          directive: parsedDirective,
          sub_intent: classified.subIntent,
          failure_info: {
            category: 'quota',
            code: evalQuota.blocked_code || 'BLOCKED_WINDOW_PROTECTION',
            reason_text: `手动指定的 ${profile.executor_id} 触发额度护栏（${evalQuota.blocked_reason}），未擅自偷换执行者，请选择其他执行者或切 @本地`,
            retry_options: buildRetryOptions({failedExecutor: profile.executor_id, taskType: classified.taskType})
          },
          routing_decision: {
            task_type: classified.taskType,
            target_executor: profile.executor_id,
            reason_text: `用户手动指定 ${profile.executor_id}，但因短窗额度保护熔断暂停直派`,
            candidates: [
              {executor_id: profile.executor_id, model_id: profile.model_id, channel: profile.channel, score: 100, eligible: false, note: evalQuota.note}
            ],
            manual_override: true,
            orchestration_mode: 'target_agent',
            cloud_egress_disclosure: null
          }
        }
      }
      const executionLane = resolveExecutionLane({
        taskType: classified.taskType,
        subIntent: classified.subIntent,
        orchestrationMode: 'target_agent',
        forceDeep
      })
      const cloudMeta = resolveCloudTargetMeta(profile, {orchestrationMode: 'target_agent', executionLane})
      const egress = evaluateCloudEgress({
        prompt: cleanPrompt,
        attachments,
        targetExecutor: profile.executor_id,
        targetProvider: cloudMeta.targetProvider,
        targetModel: cloudMeta.targetModel,
        isCloudTarget: cloudMeta.isCloudTarget,
        isLocalMode: false,
        orchestrationMode: 'target_agent'
      })
      const laneTag = formatLaneTag(executionLane, {executorType: profile.executor_type, forceDeep})
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive: parsedDirective,
        sub_intent: classified.subIntent,
        execution_lane: executionLane,
        routing_decision: {
          task_type: classified.taskType,
          target_executor: profile.executor_id,
          reason_text: `用户手动指定 ${profile.executor_id}（已覆盖自动路由）· ${evalQuota.note}${laneTag}`,
          candidates: [
            {executor_id: profile.executor_id, model_id: profile.model_id, channel: profile.channel, score: 100, eligible: true, note: evalQuota.note}
          ],
          manual_override: true,
          orchestration_mode: 'target_agent',
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {
          executor_id: profile.executor_id,
          executor_type: profile.executor_type,
          model_id: profile.model_id,
          node_id: profile.node_id,
          channel: profile.channel
        }
      }
    }

    // Layer 1: Orchestration directives (@双盲 / @评审 / @并行)
    if (['blind', 'review', 'parallel'].includes(parsedDirective.mode)) {
      const participants = parsedDirective.participants || []
      const poolHealth = readPoolHealthOnce()
      const candidates = participants.map((p, idx) => {
        const q = this.quotaGuard ? this.quotaGuard.evaluateExecutor(p.executor_id, {poolHealth}) : {eligible: true, note: '就绪'}
        return {
          executor_id: p.executor_id,
          model_id: p.model_id,
          channel: p.channel,
          score: 95 - idx * 3,
          eligible: q.eligible,
          note: `${p.role} · ${q.note}`
        }
      })
      const executionLane = resolveExecutionLane({
        taskType: 'complex_evaluation',
        subIntent: parsedDirective.mode,
        orchestrationMode: parsedDirective.mode,
        forceDeep
      })
      const laneTag = formatLaneTag(executionLane, {executorType: 'orchestration', forceDeep})
      const egress = evaluateCloudEgress({
        prompt: cleanPrompt,
        attachments,
        targetProvider: participants.map(p => p.executor_id).join('+'),
        targetModel: participants.map(p => p.model_id || p.executor_id).join(' + '),
        isCloudTarget: true,
        isLocalMode: false,
        orchestrationMode: parsedDirective.mode
      })
      return {
        ok: true,
        clean_prompt: cleanPrompt,
        directive: parsedDirective,
        sub_intent: parsedDirective.mode,
        execution_lane: executionLane,
        routing_decision: {
          task_type: 'complex_evaluation',
          target_executor: `orchestrator:${parsedDirective.mode}`,
          reason_text: `命中 ${parsedDirective.primary_prefix} 指令，按编排协议调度 ${participants.map(p => p.executor_id).join(' + ')}${parsedDirective.summarizer ? ` 并由本地 ${parsedDirective.summarizer.executor_id} 汇总` : ''}${laneTag}`,
          candidates,
          manual_override: true,
          orchestration_mode: parsedDirective.mode,
          cloud_egress_disclosure: egress.disclosure
        },
        executor_ref: {
          executor_id: `orchestrator:${parsedDirective.mode}`,
          executor_type: 'orchestration',
          model_id: null,
          node_id: 'mac-primary',
          channel: 'local-orchestrator'
        }
      }
    }

    // Layer 3: Automatic 6-type selection with Magpie <20% protection & 48h expiring-first scoring
    const candidateIds = this._candidateOrderFor(classified)
    const poolHealth = readPoolHealthOnce()
    const scored = candidateIds.map((id, idx) => {
      const profile = EXECUTOR_CATALOG[id]
      const q = this.quotaGuard
        ? this.quotaGuard.evaluateExecutor(id, {poolHealth})
        : {eligible: true, prefer_expiring: false, note: '默认可用'}
      let score = 92 - idx * 6
      if (q.prefer_expiring) score = Math.min(100, score + 10)
      if (!q.eligible) score = 0
      return {profile, q, score}
    }).sort((a, b) => b.score - a.score)

    const winner = scored.find(item => item.q.eligible)
    if (!winner) {
      const topBlocked = scored[0]
      return {
        ok: false,
        clean_prompt: cleanPrompt,
        directive: parsedDirective,
        sub_intent: classified.subIntent,
        failure_info: {
          category: 'quota',
          code: 'ALL_CANDIDATES_PROTECTED',
          reason_text: `所有候选执行者均触发 <20% 短窗熔断保护或不可用（${topBlocked?.q?.blocked_reason || '额度不足'}），请切换 @本地 (dsh) 或稍后重试`,
          retry_options: buildRetryOptions({failedExecutor: topBlocked?.profile?.executor_id || 'codex', taskType: classified.taskType})
        },
        routing_decision: {
          task_type: classified.taskType,
          target_executor: topBlocked?.profile?.executor_id || 'codex',
          reason_text: '全部候选池均命中短窗熔断保护，等待用户改派或切 @本地',
          candidates: scored.map(s => ({
            executor_id: s.profile.executor_id,
            model_id: s.profile.model_id,
            channel: s.profile.channel,
            score: s.score,
            eligible: false,
            note: s.q.note
          })),
          manual_override: false,
          orchestration_mode: 'none',
          cloud_egress_disclosure: null
        }
      }
    }

    const chosen = winner.profile
    const executionLane = resolveExecutionLane({
      taskType: classified.taskType,
      subIntent: classified.subIntent,
      orchestrationMode: 'none',
      forceDeep
    })
    const fallbackNote = classifierFallbackUsed ? '（意图分类模型不可用，已自动降级为确定性规则路由）' : ''
    const skippedNotes = scored.filter(s => !s.q.eligible).map(s => `${s.profile.executor_id}:${s.q.note}`)
    const skippedText = skippedNotes.length > 0 ? `；已避让受保护池（${skippedNotes.join('，')}）` : ''
    const laneTag = formatLaneTag(executionLane, {executorType: chosen.executor_type, forceDeep})

    const reasonText = `识别为「${this._taskTypeLabel(classified.taskType)}」，派给 ${chosen.executor_id}：${winner.q.note}${skippedText}${fallbackNote}${laneTag}`
    const cloudMeta = resolveCloudTargetMeta(chosen, {orchestrationMode: 'none', executionLane})
    const egress = evaluateCloudEgress({
      prompt: cleanPrompt,
      attachments,
      targetExecutor: chosen.executor_id,
      targetProvider: cloudMeta.targetProvider,
      targetModel: cloudMeta.targetModel,
      isCloudTarget: cloudMeta.isCloudTarget,
      isLocalMode: false,
      orchestrationMode: 'none'
    })

    return {
      ok: true,
      clean_prompt: cleanPrompt,
      directive: parsedDirective,
      sub_intent: classified.subIntent,
      execution_lane: executionLane,
      routing_decision: {
        task_type: classified.taskType,
        target_executor: chosen.executor_id,
        reason_text: reasonText,
        candidates: scored.map(s => ({
          executor_id: s.profile.executor_id,
          model_id: s.profile.model_id,
          channel: s.profile.channel,
          score: s.score,
          eligible: s.q.eligible,
          note: s.q.note
        })),
        manual_override: false,
        orchestration_mode: 'none',
        cloud_egress_disclosure: egress.disclosure
      },
      executor_ref: {
        executor_id: chosen.executor_id,
        executor_type: chosen.executor_type,
        model_id: chosen.model_id,
        node_id: chosen.node_id,
        channel: chosen.channel
      }
    }
  }

  _candidateOrderFor({taskType, subIntent, targetAsset}) {
    if (targetAsset && EXECUTOR_CATALOG[targetAsset]) return [targetAsset]
    if (taskType === 'device_action') return ['mac-local-executor']
    if (taskType === 'simple_qa') {
      if (subIntent === 'quota_query') return ['magpie-quota-executor']
      if (subIntent === 'history_search') return ['knowledge-index-executor']
      return ['dsh', 'gemini', 'codex']
    }
    if (taskType === 'content_generation') {
      if (subIntent === 'image_gen') return ['image', 'gemini']
      if (subIntent === 'visual_artifact') return ['gemini', 'claude', 'codex', 'dsh']
      return ['gemini', 'claude', 'dsh']
    }
    if (taskType === 'coding') return ['codex', 'gemini', 'claude', 'dsh']
    if (taskType === 'complex_evaluation') return ['codex', 'gemini', 'claude', 'dsh']
    if (taskType === 'long_running') return ['codex', 'dsh', 'gemini']
    return ['dsh', 'gemini', 'codex']
  }

  _taskTypeLabel(taskType) {
    switch (taskType) {
      case 'simple_qa': return '简单问答'
      case 'content_generation': return '内容生成'
      case 'coding': return '编程任务'
      case 'complex_evaluation': return '复杂评估'
      case 'device_action': return '设备操作'
      case 'long_running': return '长任务'
      default: return taskType
    }
  }
}
