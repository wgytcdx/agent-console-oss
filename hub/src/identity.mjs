const DEFAULT_IDENTITY_LABELS = {
  agents: {
    alice: '远端协同',
    whale: 'DSH',
    dsh: 'DSH',
    codex: 'Codex',
    dot: '本机 Codex',
    antigravity: 'Antigravity',
    gemini: 'Gemini',
    claude: 'Claude(Anti)',
    grok: 'Grok',
    'cloudbase-image': 'CloudBase 混元',
    'codex-plan': 'Codex 方案',
    'codex-review': 'Codex 审查',
    'gemini-plan': 'Gemini 方案',
    'claude-plan': 'Claude(Anti) 方案',
    admin: '管理员',
    hub: 'Hub'
  },
  providers: {
    'codex-pool': 'Codex 共享池',
    'codex-sub': 'Codex 订阅账户',
    'codex-magpie': 'Codex 网关',
    'dsh-magpie': 'DSH 网关',
    'remote-collab': '远端协同通道',
    direct: 'OpenAI 兼容直连'
  },
  accounts: {
    admin: '管理员',
    'codex-sub': 'Codex 订阅账户',
    'codex-pool': 'Codex 共享池',
    'remote-collab': '远端协同通道'
  }
}

function labelMap(defaults, custom) {
  const result = {...defaults}
  if (!custom || typeof custom !== 'object' || Array.isArray(custom)) return result
  for (const [key, value] of Object.entries(custom)) {
    if (typeof value !== 'string') continue
    const label = value.trim()
    if (label && label.length <= 80) result[key] = label
  }
  return result
}

export function identityLabels(cfg = {}) {
  const override = cfg?.identityLabels
  return {
    agents: labelMap(DEFAULT_IDENTITY_LABELS.agents, override?.agents),
    providers: labelMap(DEFAULT_IDENTITY_LABELS.providers, override?.providers),
    accounts: labelMap(DEFAULT_IDENTITY_LABELS.accounts, override?.accounts)
  }
}

export function publicIdentityLabels(cfg = {}) {
  const labels = identityLabels(cfg)
  return {
    agents: {...labels.agents},
    providers: {...labels.providers},
    accounts: {...labels.accounts}
  }
}
