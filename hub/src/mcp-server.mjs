import {callConsoleApi} from '../scripts/dot-console.mjs'
import {buildAgentPrompts} from './onboarding.mjs'

export const MCP_SERVER_INFO = {
  name: 'agent-console',
  version: '0.16.0'
}

export const MCP_TOOLS = [
  {
    name: 'console_onboarding_status',
    description: '获取 Agent Console 环境自检报告（必要环境 vs 可选插拔组件）、接入步骤引导、MCP 配置片段与可复制的智能体提示词。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'plugin_manage',
    description: '管理可插拔组件：查询或注册/移除个人智能体（mcp-worker / openai-compatible / cli / webhook）、启停内置角色、管理配额账户与外部云资产。',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'list',
            'upsert_agent',
            'remove_agent',
            'set_disabled_builtins',
            'update_components',
            'upsert_account',
            'delete_account',
            'upsert_asset',
            'delete_asset'
          ],
          description: '组件管理动作'
        },
        payload: {
          type: 'object',
          description: '动作参数，如 upsert_agent 传 {id, name, driver, model, supports_code, config}'
        }
      },
      required: ['operation']
    }
  },
  {
    name: 'collab_configure',
    description: '为任务开启或调整多智能体协作模式：双盲独立方案设计 (blind) 与交付后只读代码二审 (review)。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '目标主任务 UUID'},
        blind: {type: 'boolean', description: '是否启用双盲独立方案设计'},
        review: {type: 'boolean', description: '是否启用交付后只读审查'},
        sides: {
          type: 'array',
          items: {type: 'string', enum: ['plan-dsh', 'plan-codex', 'plan-gemini', 'plan-claude']},
          description: '可选两路双盲方案槽位组合，默认 ["plan-dsh","plan-codex"]'
        }
      },
      required: ['task_id', 'blind', 'review']
    }
  },
  {
    name: 'collab_launch',
    description: '触发多智能体协作阶段：启动双盲方案 (plan)、合并两路方案 (merge)、启动交付只读审查 (review) 或调用第三方裁判 (arbiter)。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '目标主任务 UUID'},
        stage: {
          type: 'string',
          enum: ['plan', 'merge', 'review', 'arbiter'],
          description: '要启动的协作阶段'
        },
        checks: {type: 'string', description: 'stage="review" 时填写的自检记录说明'}
      },
      required: ['task_id', 'stage']
    }
  },
  {
    name: 'collab_get_packet',
    description: '获取任务的完整协作上下文包：包含协作阶段指引、双盲方案 A/B 原文、方案汇总结论及主任务 Git Diff 审查包（供 MCP 智能体直接执行方案汇总或只读二审）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '主任务 UUID'}
      },
      required: ['task_id']
    }
  },
  {
    name: 'collab_submit_job',
    description: '通过 MCP 直接提交多智能体协作节点结论（无需任何本地私有 CLI）：支持提交双盲方案 (plan-*)、方案融合汇总 (merge)、只读代码审查结论 (review: blockers/suggestions) 或第三方裁判结论 (arbiter)。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '主任务 UUID（或直接传协作子任务 ID）'},
        job_id: {type: 'string', description: '可选精确指定协作子任务 UUID'},
        kind: {
          type: 'string',
          enum: ['plan-dsh', 'plan-codex', 'plan-gemini', 'plan-claude', 'merge', 'review', 'arbiter'],
          description: '协作节点类型'
        },
        content: {type: 'string', description: '方案正文或汇总结论（plan-* / merge 使用）'},
        blockers: {type: 'array', items: {type: 'string'}, description: 'kind="review" 时的阻断问题列表（无阻断传 []）'},
        suggestions: {type: 'array', items: {type: 'string'}, description: 'kind="review" 时的非阻断改进建议列表'},
        decision: {type: 'string', enum: ['approve', 'reject'], description: 'kind="arbiter" 时的裁判建议'},
        confidence: {type: 'string', enum: ['high', 'medium']},
        headline: {type: 'string', description: 'kind="arbiter" 时的一句话结论'},
        reason: {type: 'string', description: 'kind="arbiter" 时的判定依据'},
        action_note: {type: 'string', description: 'kind="arbiter" 时的后续备注或返修指令'},
        checks: {type: 'string', description: '自动补建 review 节点时的自检说明'},
        auto_approve_job: {type: 'boolean', description: '是否自动将协作子任务推进为已确认，默认 true'},
        actor: {type: 'string', description: '提交该协作结论的智能体标识'}
      },
      required: ['task_id']
    }
  },
  {
    name: 'collab_resolve',
    description: '对存在阻断项的审查分歧执行裁决放行，或一键采纳第三方 AI 裁判结论。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '主任务 UUID'},
        apply_arbiter: {type: 'boolean', description: '为 true 时直接采纳第三方 AI 裁判结论'},
        note: {type: 'string', description: '人工/总控裁决说明'},
        checks: {type: 'string', description: '核查记录说明'},
        approve_now: {type: 'boolean', description: '裁决后是否立即验收通过主任务'}
      },
      required: ['task_id']
    }
  },
  {
    name: 'task_split',
    description: '将复杂父任务拆分为多个职责独立、可并行派发给不同智能体的子任务。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '父任务 UUID'},
        children: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: {type: 'string'},
              description: {type: 'string'},
              assignee: {type: 'string'},
              acceptance_criteria: {type: 'string'},
              repository: {type: 'string'}
            },
            required: ['description']
          },
          description: '子任务数组'
        }
      },
      required: ['task_id', 'children']
    }
  },
  {
    name: 'task_claim',
    description: '智能体执行器（Worker）领单接口：按 task_id 或按 assignee 认领下一条待执行任务，自动准备隔离 Git Worktree 并返回完整 TASK.md 任务书。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '指定认领的任务 UUID（可选，与 assignee 二选一）'},
        assignee: {type: 'string', description: '按智能体角色名认领队列中最早的待执行任务（如 my-agent）'},
        actor: {type: 'string', description: '领单智能体标识'}
      }
    }
  },
  {
    name: 'task_report_progress',
    description: '智能体执行过程中上报实时进度（写入 PROGRESS.md、任务日志并实时推送到 Web/移动端看板）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '任务 UUID'},
        summary: {type: 'string', description: '阶段性进度摘要'},
        actor: {type: 'string', description: '上报智能体标识'}
      },
      required: ['task_id', 'summary']
    }
  },
  {
    name: 'task_ask_question',
    description: '智能体遇到权限门禁或需求歧义时发起人工确认提问，任务自动挂起并在看板高亮等待批复。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '任务 UUID'},
        question: {type: 'string', description: '需要用户或总控确认的具体问题'},
        reason: {type: 'string', description: '提问背景或需要申请的权限原因'},
        actor: {type: 'string', description: '提问智能体标识'}
      },
      required: ['task_id', 'question']
    }
  },
  {
    name: 'task_submit_result',
    description: '智能体完成任务后提交最终交付（自动固化 Git Worktree 代码变更、写入 REPLY.md 与附加产物并推进至「待验收」）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '任务 UUID'},
        reply: {type: 'string', description: '结构化交付报告正文（Markdown，写入 REPLY.md）'},
        deliverables: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: {type: 'string', description: '保存到 outputs/ 下的文件名'},
              content: {type: 'string', description: '文本内容'}
            },
            required: ['name', 'content']
          },
          description: '可选附加文本交付物列表'
        },
        tokens: {type: 'number', description: '可选上报本次消耗的精确 token 数'},
        detail: {type: 'string', description: '时间线事件摘要'},
        actor: {type: 'string', description: '提交智能体标识'}
      },
      required: ['task_id', 'reply']
    }
  },
  {
    name: 'console_request',
    description: '以全权限身份直接调用 Agent Console 任意 HTTP 接口（支持 GET/POST/HEAD 所有读写、调度、审批、落仓发布、策略配置与热重载接口）。',
    inputSchema: {
      type: 'object',
      properties: {
        method: {type: 'string', enum: ['GET', 'POST', 'HEAD'], description: 'HTTP 方法，默认 GET'},
        path: {type: 'string', description: '接口路径，如 /health、/tasks、/api/policy、/api/quotas/live、/api/console/reload'},
        query: {type: 'object', description: '可选 URL 查询参数对象'},
        body: {type: 'object', description: 'POST 请求 JSON 体'}
      },
      required: ['path']
    }
  },
  {
    name: 'console_quotas_and_health',
    description: '查询 Agent Console 健康状态、唤醒探活、环境接入自检、插件目录、实时额度、外部资产、可绑定工程列表、可选模型目录或 Mac/Win 节点状态。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['me', 'health', 'wake', 'onboarding', 'plugins', 'quotas_live', 'quotas_refresh', 'quotas_ledger', 'assets', 'projects', 'models', 'nodes', 'recommend'],
          description: '要查询或刷新的目标模块'
        },
        provider: {type: 'string', description: 'quotas_refresh 时可选指定刷新的渠道 ID'},
        refresh: {type: 'boolean', description: 'projects 或 nodes 时是否强制重新扫描/探活'}
      },
      required: ['target']
    }
  },
  {
    name: 'console_list_tasks',
    description: '列出 Agent Console 中的任务列表（或死信队列），支持按状态、执行者与条数筛选。',
    inputSchema: {
      type: 'object',
      properties: {
        dead_letters: {type: 'boolean', description: '为 true 时查询死信队列 (/dead-letters)'},
        status: {type: 'string', description: '可选状态过滤：待拆解 / 已分派 / 执行中 / 待验收 / 已通过 / 已打回'},
        assignee: {type: 'string', description: '可选执行者过滤（内置或自定义智能体 ID）'},
        limit: {type: 'number', description: '返回最大条数，默认 30'}
      }
    }
  },
  {
    name: 'console_get_task',
    description: '查询单个任务的详情，并可按需附带时间线事件、执行日志、Git diff、产物清单、协作详情或指定产物内容。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '任务 UUID'},
        include_events: {type: 'boolean'},
        include_output: {type: 'boolean'},
        include_diff: {type: 'boolean'},
        include_manifest: {type: 'boolean'},
        include_collaboration: {type: 'boolean'},
        artifact_name: {type: 'string', description: '可选读取的具体产物文件名，如 REPLY.md 或 PROGRESS.md'}
      },
      required: ['task_id']
    }
  },
  {
    name: 'console_create_task',
    description: '在 Agent Console 中新建任务，支持指定负责人、执行者（含所有内置角色与已注册个人智能体）、模型、节点、本地仓库、双盲/二审及立即启动执行。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {type: 'string', description: '任务标题（可选，留空自动取描述首行）'},
        description: {type: 'string', description: '任务详细描述'},
        acceptance_criteria: {type: 'string', description: '验收标准（可选）'},
        lead: {type: 'string', description: '负责人，默认 whale，可选内置或自定义智能体 ID'},
        assignee: {type: 'string', description: '执行者，可选内置或自定义智能体 ID'},
        manual_model: {type: 'string', description: '可选手动指定模型（如 direct/gpt-4o-mini）'},
        execution_node: {type: 'string', enum: ['mac', 'win'], description: '执行节点，默认 mac'},
        repository: {type: 'string', description: '可选绑定的本地 Git 仓库绝对路径'},
        depends_on: {type: 'string', description: '可选前置依赖任务 ID'},
        auto_approve: {type: 'boolean', description: '完成后是否自动验收'},
        blind: {type: 'boolean', description: '是否开启双盲独立方案设计'},
        review: {type: 'boolean', description: '是否开启完成后只读代码审查'},
        task_type: {type: 'string', enum: ['general', 'image', 'video']},
        spec: {type: 'object', description: '可选附加 spec 对象'},
        fanout_channels: {type: 'array', items: {type: 'string'}, description: '可选多通道对比生图通道列表'},
        start_now: {type: 'boolean', description: '创建后是否立即派发启动，默认 true'}
      },
      required: ['description']
    }
  },
  {
    name: 'console_task_action',
    description: '对已有任务执行全生命周期操作：指派/改派 (assign)、改模型 (model)、切节点 (node)、启动/恢复 (dispatch)、暂停 (pause)、终止 (cancel)、重投死信 (requeue)、拆分子任务 (split)、多通道扇出 (fanout)、双盲/二审/裁决 (collaboration)、门禁问答审批 (answer-question)、验收通过/打回 (review)、合入编译发布 (land / release)、对账结案 (reconcile)、媒体评图/归档 (evaluate-media / archive-media)、远端协同提交/重投 (submit / notify-alice)。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: {type: 'string', description: '目标任务 UUID'},
        action: {
          type: 'string',
          enum: [
            'assign', 'model', 'node', 'dispatch', 'pause', 'cancel', 'requeue',
            'split', 'fanout', 'collaboration', 'answer-question', 'review',
            'land', 'release', 'reconcile', 'submit', 'notify-alice',
            'evaluate-media', 'archive-media', 'normalize-title'
          ]
        },
        payload: {type: 'object', description: '动作对应的请求参数 JSON 对象，例如 review 传 {decision:"approve", note:"核验通过"}'}
      },
      required: ['task_id', 'action']
    }
  },
  {
    name: 'console_policy_and_admin',
    description: '读取或修改控制台全局策略 (/api/policy)、查看断路器/今日隔离并清退、读取全局审计日志、操控智能巡检，或触发 Hub 平滑热重载。',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: [
            'normalize_titles', 'get_policy', 'update_policy', 'breakers', 'quarantine', 'clear_quarantine',
            'audit', 'sweep_latest', 'sweep_poll', 'sweep_execute', 'sweep_auto', 'sweep_recover',
            'rsi_report', 'rsi_create_task', 'secretary_brief', 'reload_hub'
          ]
        },
        payload: {type: 'object', description: '对应操作的参数对象'}
      },
      required: ['operation']
    }
  }
]

export const MCP_RESOURCES = [
  {
    uri: 'console://onboarding/status',
    name: 'Agent Console 环境必要条件与接入向导状态',
    description: '实时返回必须环境检查结果、可选插拔组件状态、MCP 客户端配置片段与提示词模板。',
    mimeType: 'application/json'
  },
  {
    uri: 'console://plugins/catalog',
    name: '可插拔智能体与组件目录',
    description: '返回当前所有内置与个人自定义智能体、禁用列表与组件配置覆盖项。',
    mimeType: 'application/json'
  }
]

export const MCP_PROMPTS = [
  {
    name: 'auto-setup',
    description: '让智能体自动检查 Agent Console 必要环境、初始化配置并挂载 MCP',
    arguments: [{name: 'repo_root', description: '仓库本地路径（可选）', required: false}]
  },
  {
    name: 'personal-worker',
    description: '将外部/个人智能体注册为 Worker 执行器并认领回传任务',
    arguments: [{name: 'agent_id', description: '自定义智能体 ID，默认 my-agent', required: false}]
  },
  {
    name: 'orchestrator-lead',
    description: '让主力智能体担任总控指挥官（拆单、派发、巡检与验收）',
    arguments: []
  },
  {
    name: 'mcp-collab-review',
    description: '纯 MCP 驱动的多智能体双盲方案设计与只读代码二审流水线提示词',
    arguments: []
  }
]

function makeInvoker(apiOptions = {}) {
  if (typeof apiOptions.callApi === 'function') {
    return opts => apiOptions.callApi(opts)
  }
  return opts => callConsoleApi({...apiOptions, ...opts})
}

function resolveTaskIdArg(args = {}) {
  return encodeURIComponent(String(args.task_id || args.id || '').trim())
}

function resolvePluginPayload(args = {}) {
  if (args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)) return args.payload
  for (const key of ['agent', 'account', 'asset']) {
    if (args[key] && typeof args[key] === 'object' && !Array.isArray(args[key])) return args[key]
  }
  const {operation, ...rest} = args
  return Object.keys(rest).length > 0 ? rest : {}
}

export async function executeMcpTool(name, args = {}, apiOptions = {}) {
  const invoke = makeInvoker(apiOptions)

  switch (name) {
    case 'console_onboarding_status': {
      return (await invoke({method: 'GET', path: '/api/console/onboarding'})).data
    }
    case 'plugin_manage': {
      const op = args.operation
      const p = resolvePluginPayload(args)
      if (op === 'list') return (await invoke({method: 'GET', path: '/api/plugins'})).data
      if (op === 'upsert_agent') return (await invoke({method: 'POST', path: '/api/plugins/agents', body: p})).data
      if (op === 'remove_agent') return (await invoke({method: 'POST', path: '/api/plugins/agents/delete', body: p})).data
      if (op === 'set_disabled_builtins') {
        return (await invoke({method: 'POST', path: '/api/plugins/components', body: {disabled_agents: p.disabled_agents || p.ids || []}})).data
      }
      if (op === 'update_components') {
        return (await invoke({method: 'POST', path: '/api/plugins/components', body: {components: p}})).data
      }
      if (op === 'upsert_account') return (await invoke({method: 'POST', path: '/api/quotas/accounts', body: p})).data
      if (op === 'delete_account') return (await invoke({method: 'POST', path: '/api/quotas/accounts/delete', body: p})).data
      if (op === 'upsert_asset') return (await invoke({method: 'POST', path: '/api/assets', body: p})).data
      if (op === 'delete_asset') return (await invoke({method: 'POST', path: '/api/assets/delete', body: p})).data
      throw new Error(`未知 plugin_manage operation: ${op}`)
    }
    case 'collab_configure': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/collaboration`,
        body: {
          action: 'configure',
          blind: Boolean(args.blind),
          review: Boolean(args.review),
          ...(Array.isArray(args.sides) ? {sides: args.sides} : {})
        }
      })).data
    }
    case 'collab_launch': {
      const id = resolveTaskIdArg(args)
      if (!id || !args.stage) throw new Error('task_id 与 stage 不能为空')
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/collaboration`,
        body: {
          action: args.stage,
          ...(args.checks ? {checks: args.checks} : {})
        }
      })).data
    }
    case 'collab_get_packet': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      return (await invoke({method: 'GET', path: `/tasks/${id}/collaboration/packet`})).data
    }
    case 'collab_submit_job': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      const {task_id, id: _idAlias, ...rest} = args
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/collaboration/submit`,
        body: rest
      })).data
    }
    case 'collab_resolve': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      if (args.apply_arbiter) {
        return (await invoke({
          method: 'POST',
          path: `/tasks/${id}/collaboration`,
          body: {action: 'apply-arbiter'}
        })).data
      }
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/collaboration`,
        body: {
          action: 'resolve',
          note: args.note || 'MCP 核查确认放行',
          checks: args.checks || '已通过 MCP 复核审查结论与交付变更',
          approve_now: Boolean(args.approve_now ?? args.approve)
        }
      })).data
    }
    case 'task_split': {
      const id = resolveTaskIdArg(args)
      if (!id || !Array.isArray(args.children)) throw new Error('task_id 与 children 数组不能为空')
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/split`,
        body: {children: args.children}
      })).data
    }
    case 'task_claim': {
      const rawId = String(args.task_id || args.id || '').trim()
      if (rawId) {
        return (await invoke({
          method: 'POST',
          path: `/tasks/${encodeURIComponent(rawId)}/agent-claim`,
          body: {assignee: args.assignee, actor: args.actor}
        })).data
      }
      return (await invoke({
        method: 'POST',
        path: '/api/agent/claim',
        body: {assignee: args.assignee, actor: args.actor}
      })).data
    }
    case 'task_report_progress': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      const summary = args.summary ?? args.message ?? args.detail ?? args.progress
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/agent-progress`,
        body: {summary, actor: args.actor}
      })).data
    }
    case 'task_ask_question': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/agent-question`,
        body: {question: args.question, reason: args.reason, actor: args.actor}
      })).data
    }
    case 'task_submit_result': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      const {task_id, id: _idAlias, reply_markdown, ...rest} = args
      return (await invoke({
        method: 'POST',
        path: `/tasks/${id}/agent-submit`,
        body: {
          ...rest,
          ...(rest.reply === undefined && reply_markdown !== undefined ? {reply: reply_markdown} : {})
        }
      })).data
    }
    case 'console_request': {
      const upperMethod = String(args.method || 'GET').trim().toUpperCase()
      if (!['GET', 'POST', 'HEAD'].includes(upperMethod)) {
        throw new Error(`console_request 仅允许 GET / POST / HEAD 方法，收到：${args.method}`)
      }
      const rawPath = String(args.path || '').trim()
      if (!rawPath || rawPath.startsWith('//') || rawPath.includes('\\') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
        throw new Error('console_request path 必须为单个斜杠开头的相对控制台路径')
      }
      const cleanPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        const BLOCKED_MCP_ADMIN_WRITE_RE = /^\/(?:api\/console\/reload|api\/plugins\/agents|jarvis\/v1\/tasks\/[^/]+\/(?:confirm|approve)|jarvis\/v1\/butler\/watchdog\/services)(?:\/|$)/i
        if (BLOCKED_MCP_ADMIN_WRITE_RE.test(cleanPath)) {
          throw new Error(`console_request 禁止直接代理高危管理/自审批写端点：${cleanPath}`)
        }
      }
      const res = await invoke({
        method: upperMethod,
        path: cleanPath,
        query: args.query || null,
        body: args.body !== undefined ? args.body : (upperMethod === 'POST' ? {} : undefined),
        timeoutMs: 120000
      })
      return res.data
    }
    case 'console_quotas_and_health': {
      const t = args.target
      if (t === 'me') return (await invoke({method: 'GET', path: '/api/console/me'})).data
      if (t === 'health') return (await invoke({method: 'GET', path: '/health'})).data
      if (t === 'wake') return (await invoke({method: 'POST', path: '/wake', body: {}})).data
      if (t === 'onboarding') return (await invoke({method: 'GET', path: '/api/console/onboarding'})).data
      if (t === 'plugins') return (await invoke({method: 'GET', path: '/api/plugins'})).data
      if (t === 'quotas_live') return (await invoke({method: 'GET', path: '/api/quotas/live'})).data
      if (t === 'quotas_refresh') return (await invoke({method: 'POST', path: '/api/console/quotas/refresh', body: args.provider ? {provider: args.provider} : {}})).data
      if (t === 'quotas_ledger') return (await invoke({method: 'GET', path: '/quotas'})).data
      if (t === 'assets') return (await invoke({method: 'GET', path: '/api/assets'})).data
      if (t === 'projects') return (await invoke({method: 'GET', path: '/api/projects', query: args.refresh ? {refresh: 1} : null})).data
      if (t === 'models') return (await invoke({method: 'GET', path: '/api/models/catalog'})).data
      if (t === 'nodes') return (await invoke({method: 'GET', path: '/api/nodes', query: args.refresh ? {refresh: 1} : null})).data
      if (t === 'recommend') return (await invoke({method: 'GET', path: '/api/routing/recommend'})).data
      throw new Error(`未知 target: ${t}`)
    }
    case 'console_list_tasks': {
      if (args.dead_letters) {
        return (await invoke({method: 'GET', path: '/dead-letters'})).data
      }
      let list = (await invoke({method: 'GET', path: '/tasks'})).data
      if (Array.isArray(list)) {
        if (args.status) list = list.filter(x => x.status === args.status)
        if (args.assignee) list = list.filter(x => x.assignee === args.assignee)
        const lim = Number.isFinite(Number(args.limit)) && Number(args.limit) > 0 ? Math.min(200, Math.trunc(Number(args.limit))) : 30
        return {total_matched: list.length, tasks: list.slice(0, lim)}
      }
      return list
    }
    case 'console_get_task': {
      const id = resolveTaskIdArg(args)
      if (!id) throw new Error('task_id 不能为空')
      const out = {
        task: (await invoke({method: 'GET', path: `/tasks/${id}`})).data
      }
      if (args.include_events) out.events = (await invoke({method: 'GET', path: `/tasks/${id}/events`})).data
      if (args.include_output) out.output = (await invoke({method: 'GET', path: `/tasks/${id}/output`})).data
      if (args.include_diff) out.diff = (await invoke({method: 'GET', path: `/tasks/${id}/diff`})).data
      if (args.include_manifest) out.manifest = (await invoke({method: 'GET', path: `/tasks/${id}/manifest`})).data
      if (args.include_collaboration) out.collaboration = (await invoke({method: 'GET', path: `/tasks/${id}/collaboration`})).data
      if (args.artifact_name) {
        out.artifact = (await invoke({method: 'GET', path: `/tasks/${id}/artifact`, query: {name: args.artifact_name}})).data
      }
      return out
    }
    case 'console_create_task': {
      const body = {...args}
      if (body.start_now === undefined && (body.assignee || (Array.isArray(body.fanout_channels) && body.fanout_channels.length >= 2))) {
        body.start_now = true
      }
      return (await invoke({method: 'POST', path: '/tasks', body})).data
    }
    case 'console_task_action': {
      const ALLOWED_TASK_ACTIONS = new Set([
        'assign', 'model', 'node', 'dispatch', 'pause', 'cancel', 'requeue',
        'split', 'fanout', 'collaboration', 'answer-question', 'review',
        'land', 'release', 'reconcile', 'submit', 'notify-alice',
        'evaluate-media', 'archive-media', 'normalize-title'
      ])
      const id = resolveTaskIdArg(args)
      const act = String(args.action || '').trim()
      if (!id || !act) throw new Error('task_id 与 action 不能为空')
      if (!ALLOWED_TASK_ACTIONS.has(act)) {
        throw new Error(`不支持的 console_task_action 动作：${act}`)
      }
      const timeoutMs = (act === 'land' || act === 'release') ? 180000 : 30000
      const rawPayload = (args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)) ? {...args.payload} : {}
      if (act === 'answer-question') {
        if (!rawPayload.decision && typeof rawPayload.approved === 'boolean') {
          rawPayload.decision = rawPayload.approved ? 'approve' : 'deny'
        }
        if (rawPayload.note === undefined && typeof rawPayload.answer === 'string') {
          rawPayload.note = rawPayload.answer
        }
      }
      return (await invoke({
        method: 'POST',
        path: `/tasks/${encodeURIComponent(id)}/${encodeURIComponent(act)}`,
        body: rawPayload,
        timeoutMs
      })).data
    }
    case 'console_policy_and_admin': {
      const op = args.operation
      const p = args.payload || {}
      if (op === 'normalize_titles') return (await invoke({method: 'POST', path: '/api/console/tasks/normalize-titles', body: p})).data
      if (op === 'get_policy') return (await invoke({method: 'GET', path: '/api/policy'})).data
      if (op === 'update_policy') return (await invoke({method: 'POST', path: '/api/policy', body: p})).data
      if (op === 'breakers') return (await invoke({method: 'GET', path: '/api/console/breakers'})).data
      if (op === 'quarantine') return (await invoke({method: 'GET', path: '/api/console/quarantine'})).data
      if (op === 'clear_quarantine') return (await invoke({method: 'POST', path: '/api/console/quarantine/clear', body: p})).data
      if (op === 'audit') return (await invoke({method: 'GET', path: '/api/console/audit', query: p})).data
      if (op === 'sweep_latest') return (await invoke({method: 'GET', path: '/api/dashboard/sweep'})).data
      if (op === 'sweep_poll') return (await invoke({method: 'POST', path: '/api/console/sweep/poll', body: {}})).data
      if (op === 'sweep_execute') return (await invoke({method: 'POST', path: '/api/console/sweep/execute', body: p})).data
      if (op === 'sweep_auto') return (await invoke({method: 'POST', path: '/api/console/sweep/auto', body: p})).data
      if (op === 'sweep_recover') return (await invoke({method: 'POST', path: '/api/console/sweep/recover', body: p})).data
      if (op === 'rsi_report') return (await invoke({method: 'GET', path: '/api/console/rsi', query: p.days !== undefined ? {days: p.days} : null})).data
      if (op === 'rsi_create_task') return (await invoke({method: 'POST', path: '/api/console/rsi/create-task', body: p})).data
      if (op === 'secretary_brief') {
        if (p.notify === true) return (await invoke({method: 'POST', path: '/api/console/secretary/brief', body: p})).data
        return (await invoke({method: 'GET', path: '/api/console/secretary/brief', query: p.days !== undefined ? {days: p.days} : null})).data
      }
      if (op === 'reload_hub') return (await invoke({method: 'POST', path: '/api/console/reload', body: {reason: p.reason || 'MCP 触发平滑热重载', mode: p.mode || 'drain_restart'}})).data
      throw new Error(`未知 operation: ${op}`)
    }
    default:
      throw new Error(`未知 MCP 工具: ${name}`)
  }
}

export async function handleJsonRpcMessage(msg, apiOptions = {}) {
  if (!msg || typeof msg !== 'object') return null
  const {id, method, params} = msg
  if (id === undefined || id === null) {
    return null
  }
  const invoke = makeInvoker(apiOptions)
  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: {
            tools: {},
            prompts: {},
            resources: {}
          },
          serverInfo: MCP_SERVER_INFO
        }
      }
    }
    if (method === 'ping') {
      return {jsonrpc: '2.0', id, result: {}}
    }
    if (method === 'tools/list') {
      return {jsonrpc: '2.0', id, result: {tools: MCP_TOOLS}}
    }
    if (method === 'tools/call') {
      const toolName = params?.name
      const toolArgs = params?.arguments || {}
      try {
        const resultData = await executeMcpTool(toolName, toolArgs, apiOptions)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{type: 'text', text: typeof resultData === 'string' ? resultData : JSON.stringify(resultData, null, 2)}],
            isError: false
          }
        }
      } catch (toolErr) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: toolErr.message,
                ...(toolErr.status ? {status: toolErr.status} : {}),
                ...(toolErr.code ? {code: toolErr.code} : {}),
                ...(toolErr.response ? {detail: toolErr.response} : {})
              }, null, 2)
            }],
            isError: true
          }
        }
      }
    }
    if (method === 'resources/list') {
      return {jsonrpc: '2.0', id, result: {resources: MCP_RESOURCES}}
    }
    if (method === 'resources/read') {
      const uri = String(params?.uri || '')
      if (uri === 'console://onboarding/status') {
        const data = (await invoke({method: 'GET', path: '/api/console/onboarding'})).data
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2)}]
          }
        }
      }
      if (uri === 'console://plugins/catalog') {
        const data = (await invoke({method: 'GET', path: '/api/plugins'})).data
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2)}]
          }
        }
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {code: -32602, message: `Unknown resource URI: ${uri}`}
      }
    }
    if (method === 'prompts/list') {
      return {jsonrpc: '2.0', id, result: {prompts: MCP_PROMPTS}}
    }
    if (method === 'prompts/get') {
      const promptName = String(params?.name || '')
      const repoRoot = params?.arguments?.repo_root || '/path/to/agent-console'
      const cards = buildAgentPrompts({repoRoot})
      const matched = cards.find(c => c.id === promptName)
      if (!matched) {
        return {
          jsonrpc: '2.0',
          id,
          error: {code: -32602, message: `Unknown prompt: ${promptName}`}
        }
      }
      let text = matched.prompt
      if (promptName === 'personal-worker' && params?.arguments?.agent_id) {
        text = text.replaceAll('my-agent', String(params.arguments.agent_id))
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          description: matched.summary,
          messages: [
            {
              role: 'user',
              content: {type: 'text', text}
            }
          ]
        }
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: {code: -32601, message: `Method not found: ${method}`}
    }
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: {code: -32603, message: err.message || 'Internal error'}
    }
  }
}

export function startStdioMcpServer(apiOptions = {}) {
  let rawBuf = Buffer.alloc(0)
  let useContentLength = false

  const sendResponse = obj => {
    if (!obj) return
    const json = JSON.stringify(obj)
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`)
    } else {
      process.stdout.write(json + '\n')
    }
  }

  const processBuffer = () => {
    while (rawBuf.length > 0) {
      const preview = rawBuf.subarray(0, Math.min(64, rawBuf.length)).toString('utf8')
      if (/^Content-Length:/i.test(preview)) {
        useContentLength = true
        const sepIdx = rawBuf.indexOf('\r\n\r\n')
        const lfSepIdx = sepIdx < 0 ? rawBuf.indexOf('\n\n') : -1
        const headerEnd = sepIdx >= 0 ? sepIdx : lfSepIdx
        const sepLen = sepIdx >= 0 ? 4 : 2
        if (headerEnd < 0) return
        const headerText = rawBuf.subarray(0, headerEnd).toString('utf8')
        const m = headerText.match(/Content-Length:\s*(\d+)/i)
        if (!m) {
          rawBuf = rawBuf.subarray(headerEnd + sepLen)
          continue
        }
        const bodyLen = Number(m[1])
        const frameEnd = headerEnd + sepLen + bodyLen
        if (rawBuf.length < frameEnd) return
        const bodyStr = rawBuf.subarray(headerEnd + sepLen, frameEnd).toString('utf8')
        rawBuf = rawBuf.subarray(frameEnd)
        try {
          const parsed = JSON.parse(bodyStr)
          Promise.resolve(handleJsonRpcMessage(parsed, apiOptions)).then(sendResponse)
        } catch {}
      } else {
        const nlIdx = rawBuf.indexOf('\n')
        if (nlIdx < 0) return
        const line = rawBuf.subarray(0, nlIdx).toString('utf8').trim()
        rawBuf = rawBuf.subarray(nlIdx + 1)
        if (!line) continue
        try {
          const parsed = JSON.parse(line)
          Promise.resolve(handleJsonRpcMessage(parsed, apiOptions)).then(sendResponse)
        } catch {}
      }
    }
  }

  process.stdin.on('data', chunk => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    processBuffer()
  })
}
