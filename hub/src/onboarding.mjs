import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {resolveDirectProviderConfig} from './adapters/direct-openai.mjs'
import {resolveWebhookConfig} from './webhook-notify.mjs'

function augmentedSearchPath() {
  const home = os.homedir()
  const extra = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.npm-global', 'bin')
  ]
  return [...new Set([...String(process.env.PATH || '').split(path.delimiter).filter(Boolean), ...extra])].join(path.delimiter)
}

function probeBinary(bin, args = ['--version'], fallbackPaths = []) {
  const candidates = [bin, ...fallbackPaths].filter(Boolean)
  const env = {...process.env, PATH: augmentedSearchPath()}
  for (const cand of candidates) {
    if (path.isAbsolute(cand) && !fs.existsSync(cand)) continue
    try {
      const out = execFileSync(cand, args, {encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500}).trim()
      return {ok: true, detail: out.split(/\r?\n/)[0] || cand}
    } catch {
      if (path.isAbsolute(cand)) {
        try {
          fs.accessSync(cand, fs.constants.X_OK)
          return {ok: true, detail: cand}
        } catch {}
      }
    }
  }
  return {ok: false, detail: null}
}

export function checkNodeRuntime() {
  const ver = process.versions.node || '0.0.0'
  const [maj, min] = ver.split('.').map(Number)
  const ok = maj > 22 || (maj === 22 && min >= 13)
  return {
    id: 'node_runtime',
    label: 'Node.js 运行时与内置 SQLite',
    required: true,
    ok,
    status: ok ? `已就绪 (v${ver})` : `版本过低 (v${ver}，需 >= 22.13.0)`,
    why: '控制台核心服务、内置 node:sqlite 账本与 stdio/HTTP MCP 总线均基于零原生编译依赖的 Node.js 22.13+ 运行。',
    fix_hint: '安装 Node.js 22 LTS（>= 22.13.0），或使用仓库自带 ./hub/scripts/node22 启动脚本。'
  }
}

export function checkConfigPrerequisite(hubRoot) {
  const cfgPath = path.join(hubRoot, 'config.json')
  if (!fs.existsSync(cfgPath)) {
    return {
      id: 'hub_config',
      label: '私密配置文件 hub/config.json (0600)',
      required: true,
      ok: false,
      status: '尚未初始化',
      why: '保存本机监听端口、高权限鉴权令牌与可插拔通道配置，强制 0600 权限防止同机泄露。',
      fix_hint: '执行 npm --prefix hub run setup 自动生成 0600 私密配置与鉴权令牌。'
    }
  }
  try {
    const st = fs.statSync(cfgPath)
    const modeOk = process.platform === 'win32' || (st.mode & 0o077) === 0
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const tokenOk = typeof parsed.token === 'string' && parsed.token.length >= 24
    const ok = modeOk && tokenOk
    return {
      id: 'hub_config',
      label: '私密配置文件 hub/config.json (0600)',
      required: true,
      ok,
      status: ok ? '已就绪 (0600 权限与令牌有效)' : (!modeOk ? '文件权限过宽（需 chmod 600）' : '缺少有效 token（>=24 字符）'),
      why: '保存本机监听端口、高权限鉴权令牌与可插拔通道配置，强制 0600 权限防止同机泄露。',
      fix_hint: !modeOk ? `执行 chmod 600 "${cfgPath}"` : '执行 npm --prefix hub run setup 修复配置'
    }
  } catch (err) {
    return {
      id: 'hub_config',
      label: '私密配置文件 hub/config.json (0600)',
      required: true,
      ok: false,
      status: `解析失败：${err.message}`,
      why: '保存本机监听端口与鉴权令牌。',
      fix_hint: '检查 hub/config.json JSON 语法或重新运行 npm --prefix hub run setup'
    }
  }
}

export function checkGitPrerequisite() {
  const git = probeBinary('git', ['--version'])
  return {
    id: 'git_cli',
    label: 'Git 命令行（代码仓隔离 Worktree 必需）',
    required: true,
    ok: git.ok,
    status: git.ok ? `已就绪 (${git.detail})` : '未检测到 git 命令',
    why: '代码研发任务依赖 Git Worktree 创建独立分支沙箱（agent-task/<id>）与验收后自动落仓；纯文本/调研任务无 Git 也可运行。',
    fix_hint: 'macOS: xcode-select --install；Ubuntu/Debian: sudo apt install git；Windows: winget install Git.Git'
  }
}

export function buildAgentPrompts({repoRoot = '/path/to/agent-console', hubUrl = 'http://127.0.0.1:42861'} = {}) {
  const mcpStdioCmd = `${repoRoot}/hub/scripts/node22 ${repoRoot}/hub/scripts/mcp-server.mjs`
  return [
    {
      id: 'auto-setup',
      title: '1. 一键环境自检与接入向导（粘贴给本地编程智能体）',
      target_agent: 'Claude Code / Codex / Cursor / Antigravity / Windsurf',
      summary: '让你的本地智能体自动检查环境、初始化配置、启动控制台并挂载 MCP 工具。',
      prompt: [
        `请帮我接入并自检本地的 Agent Console（仓库路径：\`${repoRoot}\`）：`,
        `1. 先阅读 \`${repoRoot}/llms.txt\` 与 \`${repoRoot}/docs/agent-onboarding.md\`，了解必要条件与可插拔架构；`,
        `2. 运行 \`${repoRoot}/hub/scripts/node22 ${repoRoot}/hub/scripts/setup.mjs --init\` 自动完成环境自检与 0600 私密配置初始化；`,
        `3. 若 \`${hubUrl}/health\` 未响应，在后台启动 \`npm --prefix "${repoRoot}/hub" start\` 并确认健康状态；`,
        `4. 将标准 MCP 服务挂载到你当前的工具环境（stdio 命令：\`${mcpStdioCmd}\`，或 HTTP MCP 地址：\`${hubUrl}/mcp\`）；`,
        `5. 调用 MCP 工具 \`console_onboarding_status\`，向我汇报当前已就绪能力与可选扩展项（切勿在对话中打印任何明文 Token 或 API Key）。`
      ].join('\n')
    },
    {
      id: 'personal-worker',
      title: '2. 接入个人智能体作为可派单执行器 Worker（零网关开箱即用）',
      target_agent: 'OpenClaw / 自建智能体 / 任意已连接 MCP 的个人 Agent',
      summary: '无需安装专有 CLI 或网关，让你的个人智能体在控制台拥有专属角色、认领任务、汇报进度并回传交付。',
      prompt: [
        `你已通过 MCP 连接到我的 Agent Console（HTTP MCP: \`${hubUrl}/mcp\` 或 stdio: \`${mcpStdioCmd}\`）。请作为我的个人智能体执行器工作：`,
        `1. 调用 \`plugin_manage\`（\`operation="upsert_agent"\`, \`payload={id: "my-agent", name: "我的个人智能体", driver: "mcp-worker", supports_code: true}\`）将你自己注册为个人智能体；`,
        `2. 调用 \`task_claim\`（传入 \`assignee: "my-agent"\`）认领分配给你的待执行任务，读取返回的 \`brief\`（完整需求与验收标准）和 \`worktree_path\`（隔离代码工作区）；`,
        `3. 执行过程中，每完成关键步骤调用 \`task_report_progress\` 同步进度；若遇到需要人工授权或澄清的边界问题，调用 \`task_ask_question\` 挂起等待我批复；`,
        `4. 完成后在 \`worktree_path\`（如有）保留干净代码变更，并调用 \`task_submit_result\` 提交结构化交付报告（自动写入 \`REPLY.md\` 并流转至「待验收」）。`
      ].join('\n')
    },
    {
      id: 'orchestrator-lead',
      title: '3. 担任总控指挥官（任务拆解 + 多智能体派单 + 巡检验收）',
      target_agent: '主力统筹智能体（如 Claude / 本机 Codex / GPT）',
      summary: '让主力智能体作为项目负责人（Lead），自动拆解复杂需求、按专长派发给不同执行器并跟进验收。',
      prompt: [
        `请通过 Agent Console MCP 工具担任我的「研发总控指挥官」：`,
        `1. 先调用 \`console_onboarding_status\` 与 \`console_quotas_and_health(target="models")\`，查看当前可用的内置与个人智能体、额度窗口及可绑定工程（\`target="projects"\`）；`,
        `2. 当我提出复杂研发目标时，先调用 \`console_create_task\` 建立父任务（\`start_now: false\`），再调用 \`task_split\` 拆分为职责清晰、验收标准可验证的子任务，按专长指派给最合适的智能体；`,
        `3. 跟进子任务状态（\`console_list_tasks\` / \`console_get_task\`），对进入「待验收」的任务逐项核查 Git diff 与 \`REPLY.md\`，达标则调用 \`console_task_action(action="review", payload={decision:"approve", note:"..."})\`，不达标则附明确修改意见打回。`
      ].join('\n')
    },
    {
      id: 'mcp-collab-review',
      title: '4. 纯 MCP 双盲独立方案 + 只读代码二审协作流水线',
      target_agent: '任意 1~2 个接入 Agent Console MCP 的智能体',
      summary: '完全基于 MCP 工具驱动「双盲方案 A/B → 方案融合 → 主编码 → 只读二审 → 裁判/验收」全链路，不依赖任何本地私有 CLI。',
      prompt: [
        `请通过 Agent Console 的 MCP 协作工具链（无需依赖任何本地私有 CLI）完成高可靠双盲设计与代码二审：`,
        `1. 新建或选中目标任务后，调用 \`collab_configure(task_id, blind=true, review=true)\` 开启双盲方案与只读审查；`,
        `2. **双盲方案阶段**：调用 \`collab_launch(task_id, stage="plan")\` 生成两路独立方案槽位，独立产出方案后通过 \`collab_submit_job(task_id, kind="plan-dsh" / "plan-codex", content="...")\` 提交，再调用 \`collab_launch(task_id, stage="merge")\` 与 \`collab_submit_job(task_id, kind="merge", content="...")\` 完成共识汇总；`,
        `3. **主任务执行**：调用 \`task_claim(task_id)\` 读取含双盲汇总的 \`brief\`，完成编码后用 \`task_submit_result\` 提交交付；`,
        `4. **只读代码二审**：调用 \`collab_launch(task_id, stage="review", checks="单元测试与边界自检通过")\`，再用 \`collab_get_packet(task_id)\` 获取完整 Git Diff 审查包，核查后调用 \`collab_submit_job(task_id, kind="review", blockers=[], suggestions=[...])\` 提交审查结论（若有分歧可继续调用 \`stage="arbiter"\` 或 \`collab_resolve\`）。`
      ].join('\n')
    }
  ]
}

export function buildMcpClientSnippets({repoRoot = '/path/to/agent-console', hubUrl = 'http://127.0.0.1:42861'} = {}) {
  const nodeBin = `${repoRoot}/hub/scripts/node22`
  const mcpScript = `${repoRoot}/hub/scripts/mcp-server.mjs`
  return {
    stdio_json: JSON.stringify({
      mcpServers: {
        'agent-console': {
          command: nodeBin,
          args: [mcpScript]
        }
      }
    }, null, 2),
    streamable_http_json: JSON.stringify({
      mcpServers: {
        'agent-console-http': {
          url: `${hubUrl}/mcp`,
          headers: {
            Authorization: 'Bearer <CONSOLE_TOKEN>'
          }
        }
      }
    }, null, 2),
    claude_code_cli: `claude mcp add agent-console -- "${nodeBin}" "${mcpScript}"`,
    codex_toml: [
      '[mcp_servers.agent_console]',
      `command = "${nodeBin}"`,
      `args = ["${mcpScript}"]`
    ].join('\n')
  }
}

export function inspectOnboardingStatus({cfg = {}, root, ledger = null, dispatcher = null, source = null, nodes = null, repoRootHint = null} = {}) {
  const hubRoot = root ? path.resolve(root) : process.cwd()
  const repoRoot = repoRootHint || path.resolve(hubRoot, '..')
  const port = Number.isInteger(cfg?.port) && cfg.port > 0 ? cfg.port : 42861
  const hubUrl = `http://127.0.0.1:${port}`

  const nodeCheck = checkNodeRuntime()
  const cfgCheck = checkConfigPrerequisite(hubRoot)
  const gitCheck = checkGitPrerequisite()
  const mcpCheck = {
    id: 'mcp_bus',
    label: '通用双传输 MCP 协作与执行总线',
    required: true,
    ok: true,
    status: `已内置 (${hubUrl}/mcp + stdio)`,
    why: '将任务编排、双盲方案、只读二审、第三方裁判及个人智能体领单回执统一抽象为标准 MCP 协议，彻底解除对私有 CLI 的强绑定。',
    fix_hint: '无需额外安装，任意支持 MCP 的客户端均可直接挂载。'
  }

  const requiredPrerequisites = [nodeCheck, cfgCheck, gitCheck, mcpCheck]
  const requiredPassed = requiredPrerequisites.filter(x => x.ok).length

  const directCfg = resolveDirectProviderConfig(cfg)
  const webhookCfg = resolveWebhookConfig(cfg)
  const feishuConfigured = Boolean(
    (cfg?.feishu?.appId && cfg?.feishu?.appSecret) ||
    cfg?.feishu?.sweepRecipient ||
    cfg?.phase2?.sweepFeishuRecipient ||
    cfg?.phase2?.aliceFeishu ||
    cfg?.alice?.feishuWebhook ||
    cfg?.notifications?.feishuWebhook
  )

  let magpieConnected = Boolean(cfg?.magpie?.liveConnected)
  try {
    const snap = source?.snapshot?.()
    if (snap && Array.isArray(snap.providers) && snap.providers.length > 0) {
      magpieConnected = true
    }
  } catch {}

  const customAgents = ledger?.plugins?.listCustomAgents?.({includeDisabled: true}) || []
  const enabledCustomAgents = customAgents.filter(a => a.enabled)
  const disabledBuiltins = [...(ledger?.plugins?.disabledBuiltinSet?.() || [])]
  const quotaCount = ledger ? ledger.quotas().length : 0
  let assetCount = 0
  try {
    assetCount = ledger?.db ? ledger.db.prepare('SELECT count(*) AS n FROM external_assets').get().n : 0
  } catch {}

  const home = os.homedir()
  const codexBin = probeBinary(cfg?.phase1?.codexCommand || 'codex', ['--version'], [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    path.join(home, '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex'
  ])
  const agyBin = probeBinary(cfg?.phase2?.agyCommand || 'agy', ['--version'], [
    process.env.AGY_BIN || '',
    '/Applications/Gemini.app/Contents/Helpers/agy',
    '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
    path.join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy'
  ])
  const grokBin = probeBinary(cfg?.grok?.command || 'grok', ['--version'], [
    path.join(home, '.grok', 'bin', 'grok'),
    '/opt/homebrew/bin/grok',
    '/usr/local/bin/grok'
  ])

  const activeChannels = ['mcp-worker (内置 MCP 领单回执)']
  if (directCfg.enabled) activeChannels.push(`directProvider (${directCfg.models[0] || 'OpenAI 兼容直连'})`)
  if (magpieConnected) activeChannels.push('Magpie 多渠道网关 (:3425)')
  if (codexBin.ok) activeChannels.push('Codex CLI')
  if (agyBin.ok) activeChannels.push('Antigravity CLI (Gemini/Claude)')
  if (grokBin.ok) activeChannels.push('Grok CLI')
  for (const ca of enabledCustomAgents) activeChannels.push(`${ca.name} (${ca.driver})`)

  const optionalComponents = [
    {
      id: 'personal_agents',
      category: 'Agent 与个人智能体',
      label: '可插拔个人智能体注册中心',
      enabled: true,
      configured_count: customAgents.length,
      status: enabledCustomAgents.length > 0
        ? `已启用 ${enabledCustomAgents.length} 个自定义智能体 (${enabledCustomAgents.map(a => a.id).join(', ')})`
        : '支持随时注册 (mcp-worker / openai-compatible / cli / webhook)',
      how_to_configure: '在控制台顶部「接入与插件」面板添加，或调用 POST /api/plugins/agents、MCP 工具 plugin_manage。'
    },
    {
      id: 'direct_openai',
      category: '免网关 API 直连',
      label: 'OpenAI 兼容 API 直连执行器 (directProvider)',
      enabled: directCfg.enabled,
      status: directCfg.enabled
        ? `已启用 (${directCfg.baseUrl} · 默认 ${directCfg.models[0] || 'gpt-4o-mini'})`
        : '未开启（可选）',
      how_to_configure: '在 hub/config.json 设置 directProvider: { "enabled": true, "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "AGENT_CONSOLE_OPENAI_API_KEY", "model": "gpt-4o-mini" }。'
    },
    {
      id: 'magpie_gateway',
      category: '额度网关与路由',
      label: 'Magpie 本地多供应商网关 (:3425)',
      enabled: magpieConnected,
      status: magpieConnected ? '已连接实时额度与短期 Key 网关' : '未连接（当前以独立账本 / 直连 / MCP 模式运行）',
      how_to_configure: '纯可选组件：无需 Magpie 即可通过 MCP 或 directProvider 完整使用；若本机运行 Magpie (:3425) 则自动激活多渠道额度优选与短期 Key 对账。'
    },
    {
      id: 'local_clis',
      category: '本机 CLI 通道',
      label: '本机 CLI 智能体 (Codex / Antigravity / Grok)',
      enabled: codexBin.ok || agyBin.ok || grokBin.ok,
      status: [
        `Codex: ${codexBin.ok ? '已安装' : '未安装'}`,
        `AGY: ${agyBin.ok ? '已安装' : '未安装'}`,
        `Grok: ${grokBin.ok ? '已安装' : '未安装'}`,
        ...(disabledBuiltins.length ? [`已手动停用内置角色: ${disabledBuiltins.join(', ')}`] : [])
      ].join(' · '),
      how_to_configure: '按需安装对应 CLI 并在 config.json 开启 phase1.codexEnabled / phase2.agyEnabled；不用的内置角色可在插件设置中停用隐藏。'
    },
    {
      id: 'notifications_and_feishu',
      category: '飞书与通用通知',
      label: '飞书协同信箱 & 通用 Webhook 告警组件',
      enabled: feishuConfigured || webhookCfg.enabled,
      status: [
        `飞书: ${feishuConfigured ? '已配置' : '未配置（可选）'}`,
        `通用 Webhook: ${webhookCfg.enabled ? `已启用 (${webhookCfg.format})` : '未配置（支持 Slack/Discord/飞书/企微/钉钉/JSON）'}`
      ].join(' · '),
      how_to_configure: '在 config.json 配置 notifications.webhook: { "url": "https://...", "format": "auto" }，或按需配置飞书机器人凭据。'
    },
    {
      id: 'quotas_accounts_assets',
      category: '额度、账号与外部资产',
      label: '配额账户与外部云资产台账',
      enabled: true,
      status: `配额账户 ${quotaCount} 个 · 外部资产 ${assetCount} 项 · 预置模式 ${cfg?.externalAssets?.seedPreset || 'default'}`,
      how_to_configure: '新装环境可在 config.json 设置 externalAssets: { "seedPreset": "clean" } 启用零预置干净台账，并通过 POST /api/quotas/accounts 与 POST /api/assets 自定义账号和资源包。'
    },
    {
      id: 'multi_node',
      category: '跨设备算力节点',
      label: 'Tailscale 组网与 Windows 远端执行节点',
      enabled: (() => {
        const winRow = nodes?.get?.('win')
        return Boolean(cfg?.tailscaleIp || cfg?.nodes?.win?.enabled || cfg?.nodes?.win?.tailscaleIp || cfg?.nodes?.win?.host || winRow?.tailscale_ip)
      })(),
      status: (() => {
        const winRow = nodes?.get?.('win')
        const winIp = winRow?.tailscale_ip || cfg?.nodes?.win?.tailscaleIp || cfg?.nodes?.win?.host || ''
        const winConfigured = Boolean(cfg?.nodes?.win?.enabled || winIp)
        const winLabel = !winConfigured
          ? '未启用（可选）'
          : (winRow?.online ? `已在线 (${winRow.name || winIp})` : `已配置 (${winRow?.name || winIp}${winRow ? ' · 当前离线' : ''})`)
        return `Tailscale: ${cfg?.tailscaleIp ? `已绑定 (${cfg.tailscaleIp})` : '仅本机回环 (127.0.0.1)'} · Win 节点: ${winLabel}`
      })(),
      how_to_configure: '单机使用保持默认 127.0.0.1 即可；跨设备访问可配置 tailscaleIp，远程 Windows 算力可部署 win-worker。'
    }
  ]

  const onboardingSteps = [
    {
      step: 1,
      title: '环境自检与私密配置初始化',
      command: './hub/scripts/node22 ./hub/scripts/setup.mjs --init',
      done: nodeCheck.ok && cfgCheck.ok,
      detail: '校验 Node.js >= 22.13 与 Git，自动生成 0600 权限的 hub/config.json（默认开启 clean 资产台账）。'
    },
    {
      step: 2,
      title: '启动 Hub 控制台并完成浏览器配对',
      command: 'npm --prefix hub start',
      done: true,
      detail: `打开 ${hubUrl}，输入本机令牌完成一次性 HttpOnly Cookie 安全配对。`
    },
    {
      step: 3,
      title: '任选一种方式接入你的智能体（开箱即用）',
      command: buildMcpClientSnippets({repoRoot, hubUrl}).claude_code_cli,
      done: enabledCustomAgents.length > 0 || directCfg.enabled || magpieConnected || codexBin.ok,
      detail: '最简方式：复制下方 MCP 配置或「智能体接入提示词」粘贴给你的 Claude Code / Codex / Cursor / 个人 Agent，无需额外部署网关即可建单、双盲协作与回传交付。'
    }
  ]

  return {
    ok: nodeCheck.ok && cfgCheck.ok,
    generated_at: new Date().toISOString(),
    summary: {
      ready_for_tasks: nodeCheck.ok && cfgCheck.ok,
      required_passed: requiredPassed,
      required_total: requiredPrerequisites.length,
      mcp_http_endpoint: `${hubUrl}/mcp`,
      mcp_stdio_command: `${repoRoot}/hub/scripts/node22 ${repoRoot}/hub/scripts/mcp-server.mjs`,
      active_execution_channels: activeChannels,
      minimum_execution_rule: '控制台本身仅需 Node.js >= 22.13 + hub/config.json 即可运行；执行任务只需满足以下任一渠道：① 任意 MCP 客户端智能体直接领单回执（零 API Key）；② directProvider OpenAI 兼容 API；③ 本机 CLI；④ Magpie 网关。'
    },
    required_prerequisites: requiredPrerequisites,
    optional_components: optionalComponents,
    onboarding_steps: onboardingSteps,
    mcp_client_configs: buildMcpClientSnippets({repoRoot, hubUrl}),
    agent_prompts: buildAgentPrompts({repoRoot, hubUrl})
  }
}
