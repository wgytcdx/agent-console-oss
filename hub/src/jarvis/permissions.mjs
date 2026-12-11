import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {redact as legacyRedact} from '../dispatch.mjs'
import {JARVIS_CONTRACT_VERSION, validateAgainstJarvisSchema} from './contract.mjs'

export const RISK_LEVELS = Object.freeze(['L0', 'L1', 'L2', 'L3'])
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300
export const BATCH_MODIFY_CONFIRM_THRESHOLD = 20

export const ALICE_APPROVAL_DECISIONS = Object.freeze([
  'allow_once',
  'deny',
  'allow_standing',
  'allow_ttl'
])
export const HIGH_RISK_TTL_PRESETS_SECONDS = Object.freeze([1800, 3600, 7200, 86400])
export const DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS = 3600
export const MAX_SPECIAL_HIGH_RISK_TTL_SECONDS = 86400
export const MIN_SPECIAL_HIGH_RISK_TTL_SECONDS = 1

export function clampSpecialHighRiskTtlSeconds(rawTtl) {
  const num = Number(rawTtl)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS
  return Math.max(
    MIN_SPECIAL_HIGH_RISK_TTL_SECONDS,
    Math.min(MAX_SPECIAL_HIGH_RISK_TTL_SECONDS, Math.trunc(num))
  )
}

export function formatTtlHumanZh(ttlSeconds) {
  const sec = Math.max(1, Math.trunc(Number(ttlSeconds) || DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS))
  if (sec % 86400 === 0) return `${sec / 86400}天`
  if (sec % 3600 === 0) return `${sec / 3600}小时`
  if (sec % 60 === 0) return `${sec / 60}分钟`
  return `${sec}秒`
}

const SYSTEM_CONFIG_PATH_RE = /(?:^|\/)(?:LaunchAgents|LaunchDaemons|etc|System|Library\/Preferences|\.zshrc|\.zprofile|\.bashrc|\.gitconfig|crontab)(?:\/|$)|\.plist$/i
const CREDENTIAL_OR_LOGIN_RE = /\b(?:login|signin|sign-in|sign_in|logout|oauth|authorize|2fa|mfa|totp|passwd|password|cookie|session_token|credential|auth_token)\b|(?:登录态|账号登录|填写密码|修改密码|授权登录|凭据写入)/i
const EXTERNAL_PUBLISH_OR_FINANCE_RE = /\b(?:pay|payment|checkout|purchase|order|billing|recharge|transfer|publish|post_public|send_mail|send_message|tweet|webhook)\b|(?:付款|支付|下单|充值|转账|扣费|公开发布|发帖|群发邮件|对外发送)/i
const SHELL_ESCALATION_RE = /\b(?:sudo|su\b|chmod|chown|launchctl|csrutil|nvram|diskutil|rm\s+-rf)\b|(?:提权|管理员权限|系统级脚本)/i

export function classifySpecialHighRiskMatter({
  capabilityId = '',
  riskLevel = 'L2',
  actionKind = '',
  targets = [],
  summary = '',
  url = '',
  selector = '',
  estimatedCostUsd = 0,
  useLoginState = false,
  touchesLoginState = false,
  explicitSpecialHighRisk = null
} = {}) {
  const cap = String(capabilityId || '').trim().toLowerCase()
  const kind = String(actionKind || '').trim().toLowerCase()
  const targetList = Array.isArray(targets) ? targets.map(t => String(t || '')) : []
  const targetJoined = targetList.join(' ')
  const combinedText = `${cap} ${kind} ${summary || ''} ${url || ''} ${selector || ''}`

  if (
    riskLevel === 'L3' ||
    cap.includes('trash') ||
    cap.includes('delete') ||
    ['trash', 'delete', 'purge', 'wipe'].includes(kind)
  ) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'destructive_delete',
      reason: '涉及删除/移入废纸篓或不可逆清理，属特别高危事项（授权带时效，过期重新审批）'
    }
  }

  if (
    cap.includes('restart_or_scale') ||
    cap.includes('daemon_config') ||
    cap.includes('system_config') ||
    kind === 'config_mutate' ||
    SYSTEM_CONFIG_PATH_RE.test(targetJoined)
  ) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'system_config',
      reason: '涉及系统配置、启动项或常驻服务变更，属特别高危事项（授权带时效，过期重新审批）'
    }
  }

  if (
    useLoginState === true ||
    touchesLoginState === true ||
    cap.includes('login') ||
    cap.includes('credential') ||
    ['browser_login', 'credential_write', 'cookie_write'].includes(kind) ||
    CREDENTIAL_OR_LOGIN_RE.test(combinedText)
  ) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'credential_or_login',
      reason: '涉及登录态、密码或凭据写入，属特别高危事项（授权带时效，过期重新审批）'
    }
  }

  if (
    Number(estimatedCostUsd || 0) > 0 ||
    cap.includes('billing') ||
    cap.includes('publish') ||
    cap.includes('financial') ||
    ['browser_publish', 'financial', 'external_send'].includes(kind) ||
    EXTERNAL_PUBLISH_OR_FINANCE_RE.test(combinedText)
  ) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'external_publish_or_financial',
      reason: '涉及对外发布、外发消息或资金/计费操作，属特别高危事项（授权带时效，过期重新审批）'
    }
  }

  if (
    cap.includes('shell_escalation') ||
    kind === 'shell_escalation' ||
    SHELL_ESCALATION_RE.test(combinedText)
  ) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'shell_escalation',
      reason: '涉及高权限命令或提权执行，属特别高危事项（授权带时效，过期重新审批）'
    }
  }

  if (explicitSpecialHighRisk === true) {
    return {
      is_special_high_risk: true,
      high_risk_category: 'explicit_high_risk',
      reason: '显式标记为特别高危事项（授权带时效，过期重新审批）'
    }
  }

  return {is_special_high_risk: false, high_risk_category: null, reason: null}
}

const NL_MUTATION_VERB_RE = /(?:写入|写进|写到|新建|创建|生成|保存|覆盖|修改|改动|更改|改写|改为|改成|设为|设成|置为|赋值为|编辑|更新|追加|添加|加上|插入|替换|重命名|配置|设置|开启|关闭|启用|禁用|写入一行|落盘|defaults\s+write|plutil\s+-(?:replace|insert|remove)|launchctl\s+(?:load|unload|bootstrap|bootout)|put|write|append|overwrite|modify|edit|create|\bset\b)/i
const NL_DESTRUCTIVE_VERB_RE = /(?:删除|删掉|移除|清空|抹除|销毁|移入废纸篓|移到废纸篓|defaults\s+delete|rm\s+-rf|delete|remove|wipe|purge)/i
const NL_READ_ONLY_ONLY_RE = /^(?:请|帮我)?(?:查一下|看看|查看|读取|读一下|检查|列出|有没有|是否存在|告诉我|解释一下|什么是)/i
const NL_LOGIN_STATE_BROWSER_RE = /(?:使用|用|带上|复用|通过|借助).{0,10}(?:我的)?(?:浏览器)?(?:登录态|已登录|登录状态|cookie|会话)|(?:浏览器登录态|带登录态)/i
const NL_WEB_MUTATION_RE = /(?:提交|修改|更改|保存|发布|发帖|评论|点赞|关注|下单|付款|支付|购买|删除|退出登录|改简介|修改简介|修改资料|更新资料|修改设置|submit|post|publish|update\s+profile|change\s+bio)/i
const NL_PROTECTED_PATH_EXTRACT_RE = /(?:~\/|\/(?:Library|etc|System|Users\/[^/\s]+\/Library|Users\/[^/\s]+\/\.(?:zshrc|zprofile|bashrc|gitconfig)))[A-Za-z0-9._/\-~-]+/gi
const NL_KNOWN_SITE_URLS = [
  {re: /\bgithub\b/i, url: 'https://github.com/settings/profile'},
  {re: /\bgitlab\b/i, url: 'https://gitlab.com/-/user_settings/profile'},
  {re: /\b(?:x\.com|twitter)\b|推特/i, url: 'https://x.com/settings/profile'},
  {re: /知乎|zhihu/i, url: 'https://www.zhihu.com/settings/profile'},
  {re: /微博|weibo/i, url: 'https://weibo.com/set/index'},
  {re: /飞书|feishu|lark/i, url: 'https://www.feishu.cn/settings'},
  {re: /淘宝|taobao/i, url: 'https://www.taobao.com'},
  {re: /京东|jd\.com/i, url: 'https://www.jd.com'}
]

export const VERIFIED_NATURAL_LANGUAGE_APPROVAL = Symbol('verifiedNaturalLanguageApproval')

/**
 * Deterministic pre-dispatch high-risk gate for natural-language prompts (UAT-01).
 * Prevents high-risk local protected-path mutations or logged-in browser mutations from bypassing
 * Jarvis's 3-tier / TTL approval gateway via external Harnesses (DSH / Codex / etc.).
 */
export function detectHighRiskNaturalLanguageAction(prompt) {
  const text = String(prompt ?? '').trim()
  if (!text) return null

  const cleanText = text.replace(/^\s*(?:@(?:本地|local|dsh|codex|claude|gemini|agy|opencode|深度|deep)|\/local)\b[:：]?\s*/i, '').trim()
  if (!cleanText) return null

  // 1. Protected system/config directory mutation (e.g. ~/Library/Preferences/, LaunchAgents, ~/.zshrc, *.plist)
  const extractedProtectedPaths = [...new Set(
    (cleanText.match(NL_PROTECTED_PATH_EXTRACT_RE) || [])
      .map(p => p.replace(/[，。,.;；:：)）\]】"'`]+$/, '').trim())
      .filter(p => SYSTEM_CONFIG_PATH_RE.test(p))
  )]
  const mentionsProtectedPath = extractedProtectedPaths.length > 0 || (
    /(?:~\/Library\/Preferences|\/Library\/Preferences|~\/Library\/LaunchAgents|\/Library\/LaunchDaemons|\/etc\/|~\/\.zshrc|~\/\.zprofile|~\/\.bashrc|~\/\.gitconfig|\.plist\b)/i.test(cleanText)
  )
  const hasMutationIntent = NL_MUTATION_VERB_RE.test(cleanText)
  const hasDestructiveIntent = NL_DESTRUCTIVE_VERB_RE.test(cleanText)
  const isPureQuestion = /[？?]$/.test(cleanText) && !hasMutationIntent && !hasDestructiveIntent

  if (mentionsProtectedPath && !isPureQuestion && (hasMutationIntent || hasDestructiveIntent)) {
    const isDelete = hasDestructiveIntent
    const targets = isDelete || extractedProtectedPaths.length > 0
      ? extractedProtectedPaths
      : ['~/Library/Preferences']
    return {
      matched: true,
      capabilityId: isDelete ? 'mac.file_delete_or_move_sensitive' : 'local.system_config_write',
      actionKind: isDelete ? 'delete' : 'config_mutate',
      riskLevel: isDelete ? 'L3' : 'L2',
      irreversible: isDelete,
      hasRollbackSnapshot: false,
      isSpecialHighRisk: true,
      highRiskCategory: isDelete ? 'destructive_delete' : 'system_config',
      targets,
      url: null,
      summary: isDelete
        ? `受保护系统目录删除操作审批：${targets.join('、')}`
        : `受保护系统配置目录写入审批：${targets.join('、')}`
    }
  }

  // 2. Browser login-state access or authenticated external web mutation (e.g. GitHub profile bio update)
  const usesLoginState = NL_LOGIN_STATE_BROWSER_RE.test(cleanText)
  const hasWebMutation = NL_WEB_MUTATION_RE.test(cleanText)
  const urlMatch = cleanText.match(/https?:\/\/[^\s"'<>()[\]）】]+/i)
  let inferredUrl = urlMatch ? urlMatch[0].replace(/[，。,.;；:：]+$/, '') : null
  if (!inferredUrl) {
    for (const entry of NL_KNOWN_SITE_URLS) {
      if (entry.re.test(cleanText)) {
        inferredUrl = entry.url
        break
      }
    }
  }

  if (usesLoginState && !isPureQuestion && (!NL_READ_ONLY_ONLY_RE.test(cleanText) || hasWebMutation)) {
    const targetUrl = inferredUrl || 'https://browser-login-state.local'
    return {
      matched: true,
      capabilityId: 'browser.control',
      actionKind: hasWebMutation ? 'submit' : 'browser_login',
      riskLevel: 'L2',
      irreversible: false,
      hasRollbackSnapshot: false,
      isSpecialHighRisk: true,
      highRiskCategory: 'credential_or_login',
      useLoginState: true,
      targets: [targetUrl],
      url: targetUrl,
      summary: hasWebMutation
        ? `浏览器登录态对外提交/修改审批（${targetUrl}）：涉及个人登录态与外部账号变更，需主人审批后执行`
        : `浏览器登录态访问审批（${targetUrl}）：涉及个人已登录会话，需主人审批后执行`
    }
  }

  // 3. Explicit external web mutation on known account/settings page even without saying "登录态"
  if (
    hasWebMutation &&
    /(?:打开|进入|访问|在).{0,16}(?:GitHub|GitLab|推特|Twitter|知乎|微博|飞书|淘宝|京东|账号设置|个人简介|设置页|个人主页)/i.test(cleanText) &&
    !isPureQuestion
  ) {
    const targetUrl = inferredUrl || 'https://external-web-mutation.local'
    return {
      matched: true,
      capabilityId: 'browser.control',
      actionKind: 'submit',
      riskLevel: 'L2',
      irreversible: false,
      hasRollbackSnapshot: false,
      isSpecialHighRisk: true,
      highRiskCategory: 'credential_or_login',
      useLoginState: true,
      targets: [targetUrl],
      url: targetUrl,
      summary: `外部账号设置修改/提交审批（${targetUrl}）：涉及外部账号变更，需主人审批后执行`
    }
  }

  // 4. Shell escalation / destructive system commands in natural language
  if (SHELL_ESCALATION_RE.test(cleanText) && !isPureQuestion && (hasMutationIntent || hasDestructiveIntent || /\b(?:sudo|rm\s+-rf|launchctl|diskutil|csrutil|nvram)\b/i.test(cleanText))) {
    const isDelete = /\brm\s+-rf\b/i.test(cleanText) || hasDestructiveIntent
    return {
      matched: true,
      capabilityId: isDelete ? 'mac.file_delete_or_move_sensitive' : 'local.shell_escalation',
      actionKind: isDelete ? 'delete' : 'shell_escalation',
      riskLevel: isDelete ? 'L3' : 'L2',
      irreversible: isDelete,
      hasRollbackSnapshot: false,
      isSpecialHighRisk: true,
      highRiskCategory: isDelete ? 'destructive_delete' : 'shell_escalation',
      targets: isDelete ? extractedProtectedPaths : [cleanText.slice(0, 80)],
      url: null,
      summary: `高权限系统操作审批：${cleanText.slice(0, 80)}`
    }
  }

  return null
}

function canonicalizePathForScope(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim()
  if (!s) return '~'
  const normHome = (() => {
    try {
      return fs.existsSync(homeDir) ? fs.realpathSync(homeDir) : path.resolve(homeDir)
    } catch {
      return path.resolve(homeDir)
    }
  })()
  const expanded = s === '~'
    ? normHome
    : (s.startsWith('~/') ? path.join(normHome, s.slice(2)) : path.resolve(s))

  let ancestor = expanded
  const tail = []
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    tail.unshift(path.basename(ancestor))
    ancestor = path.dirname(ancestor)
  }
  let realBase = ancestor
  try {
    if (fs.existsSync(ancestor)) realBase = fs.realpathSync(ancestor)
  } catch {}
  const resolved = tail.length > 0 ? path.join(realBase, ...tail) : realBase

  let isDir = s.endsWith('/')
  if (!isDir && tail.length === 0) {
    try {
      isDir = fs.statSync(resolved).isDirectory()
    } catch {}
  }

  const toTilde = p => {
    if (p === normHome) return '~'
    if (p.startsWith(normHome + path.sep)) {
      return `~/${p.slice(normHome.length + 1).replace(/\\/g, '/')}`
    }
    return p.replace(/\\/g, '/')
  }

  const tildeFull = toTilde(resolved)
  if (isDir) return tildeFull.replace(/\/+$/, '') || '~'

  // If file is directly under ~ (e.g. ~/foo.txt), keep exact file path so we never grant root `~` broadly
  if (tildeFull.startsWith('~/') && tildeFull.slice(2).indexOf('/') === -1) {
    return tildeFull
  }
  const parentDir = path.dirname(resolved)
  if (parentDir === '/' || parentDir === normHome) {
    return tildeFull
  }
  return toTilde(parentDir)
}

export function inferActionKind(capabilityId = '', explicitActionKind = '', args = {}) {
  const explicit = String(explicitActionKind || args?.action_kind || args?.operation || args?.action || '').trim().toLowerCase()
  if (explicit) return explicit
  const cap = String(capabilityId || '').trim().toLowerCase()
  if (cap === 'media.download') return 'download'
  if (cap === 'local.file_mutation') return 'write'
  if (cap === 'mac.files.move' || cap === 'knowledge.archive.organize' || cap === 'win.files.organize') return 'move'
  if (cap === 'mac.files.trash' || cap === 'mac.file_delete_or_move_sensitive' || cap === 'win.files.trash') return 'trash'
  if (cap === 'code.edit_and_test' || cap === 'agent.code.worktree_edit') return 'worktree_edit'
  if (cap.startsWith('browser.')) return cap.split('.').slice(1).join('_') || 'control'
  if (cap === 'orchestration.launch') return 'launch'
  return cap.split('.').pop() || 'execute'
}

export function normalizeMatterScope({
  capabilityId = '',
  actionKind = '',
  targets = [],
  cwd = '',
  url = '',
  homeDir = os.homedir()
} = {}) {
  const cap = String(capabilityId || 'unknown.capability').trim().toLowerCase()
  const kind = inferActionKind(cap, actionKind)
  const rawTargets = Array.isArray(targets) ? targets.map(t => String(t || '').trim()).filter(Boolean) : []
  const primaryUrl = String(url || rawTargets.find(t => /^https?:\/\//i.test(t)) || '').trim()

  let targetScope = 'global'
  let scopeLabel = `${cap} (${kind})`

  if (cap.startsWith('browser.') || primaryUrl) {
    let host = 'local-browser'
    if (primaryUrl) {
      try {
        host = new URL(primaryUrl).hostname.toLowerCase() || 'local-browser'
      } catch {
        host = primaryUrl.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase() || 'local-browser'
      }
    } else if (rawTargets.length > 0) {
      host = rawTargets[0].toLowerCase()
    }
    targetScope = `site:${host}`
    scopeLabel = `浏览器操控 (${kind}) · 站点 ${host}`
  } else if (
    cap.includes('file') ||
    cap === 'media.download' ||
    cap.includes('archive') ||
    cap.includes('code') ||
    rawTargets.some(t => t.startsWith('~') || t.startsWith('/'))
  ) {
    const candidatePaths = rawTargets.length > 0
      ? rawTargets
      : (cwd ? [cwd] : ['~'])
    if (['move', 'copy'].includes(kind) && candidatePaths.length >= 2) {
      const srcScope = canonicalizePathForScope(candidatePaths[0], homeDir)
      const dstScope = canonicalizePathForScope(candidatePaths[candidatePaths.length - 1], homeDir)
      targetScope = `${srcScope}=>${dstScope}`
      scopeLabel = `${cap} (${kind}) · 范围 ${srcScope} -> ${dstScope}`
    } else {
      const representative = candidatePaths[candidatePaths.length - 1]
      targetScope = canonicalizePathForScope(representative, homeDir)
      scopeLabel = `${cap} (${kind}) · 范围 ${targetScope}`
    }
  } else if (rawTargets.length > 0) {
    targetScope = rawTargets[0].slice(0, 120)
    scopeLabel = `${cap} (${kind}) · ${targetScope}`
  }

  const matterScopeKey = `${cap}:${kind}:${targetScope}`
  return {
    capability_id: cap,
    action_kind: kind,
    target_scope: targetScope,
    matter_scope_key: matterScopeKey,
    matter_scope_label: scopeLabel
  }
}

export function doesGrantMatchMatterScope(grant, candidateScope) {
  if (!grant || !candidateScope) return false
  if (grant.status && grant.status !== 'active') return false
  if (String(grant.capability_id || '').toLowerCase() !== String(candidateScope.capability_id || '').toLowerCase()) {
    return false
  }
  if (String(grant.action_kind || '').toLowerCase() !== String(candidateScope.action_kind || '').toLowerCase()) {
    return false
  }
  if (grant.matter_scope_key === candidateScope.matter_scope_key) {
    return true
  }
  const grantTarget = String(grant.target_scope || '')
  const candTarget = String(candidateScope.target_scope || '')
  if (!grantTarget || !candTarget) return false
  if (grantTarget === candTarget) return true
  const matchSingleScope = (g, c) => {
    if (!g || !c) return false
    if (g === c) return true
    return (
      g !== '~' &&
      g !== '/' &&
      !g.startsWith('site:') &&
      c.startsWith(`${g}/`)
    )
  }
  if (grantTarget.includes('=>') || candTarget.includes('=>')) {
    const gParts = grantTarget.split('=>')
    const cParts = candTarget.split('=>')
    if (gParts.length !== 2 || cParts.length !== 2) return false
    return matchSingleScope(gParts[0], cParts[0]) && matchSingleScope(gParts[1], cParts[1])
  }
  // Safe directory subtree match (never match bare '~' or '/' broadly!)
  if (matchSingleScope(grantTarget, candTarget)) {
    return true
  }
  return false
}

export function normalizeAliceApprovalDecision(rawDecision, {
  isSpecialHighRisk = false,
  ttlSeconds = null
} = {}) {
  const s = String(rawDecision || 'allow_once').trim().toLowerCase()

  if (['deny', 'denied', 'reject', 'rejected', 'cancel', 'decline', '拒绝', '不同意', '取消', '不批准'].includes(s)) {
    return {
      decision: 'deny',
      is_approved: false,
      persist_grant: false,
      grant_mode: null,
      ttl_seconds: null,
      converted_from_standing: false
    }
  }

  if (['allow_ttl', 'ttl', 'timed', '时效授权'].includes(s)) {
    return {
      decision: 'allow_ttl',
      is_approved: true,
      persist_grant: true,
      grant_mode: 'ttl',
      ttl_seconds: clampSpecialHighRiskTtlSeconds(ttlSeconds),
      converted_from_standing: false
    }
  }

  if (['allow_standing', 'standing', 'always', 'allowed-always', 'allow_always', '长期允许', '此事项长期允许', '始终允许'].includes(s)) {
    if (isSpecialHighRisk) {
      // Hard Spec Rule: Special high-risk matters NEVER get permanent non-expiring standing grants!
      return {
        decision: 'allow_ttl',
        is_approved: true,
        persist_grant: true,
        grant_mode: 'ttl',
        ttl_seconds: clampSpecialHighRiskTtlSeconds(ttlSeconds),
        converted_from_standing: true
      }
    }
    return {
      decision: 'allow_standing',
      is_approved: true,
      persist_grant: true,
      grant_mode: 'standing',
      ttl_seconds: null,
      converted_from_standing: false
    }
  }

  if (
    rawDecision === undefined ||
    rawDecision === null ||
    s === '' ||
    ['allow_once', 'once', 'approve', 'approved', 'allow', 'allowed-once', 'yes', 'ok', '允许', '批准', '同意', '确认', '确认执行', '批准执行', '通过'].includes(s)
  ) {
    return {
      decision: 'allow_once',
      is_approved: true,
      persist_grant: false,
      grant_mode: null,
      ttl_seconds: null,
      converted_from_standing: false
    }
  }

  // Fail-Closed: unrecognized non-empty decision string MUST NEVER default to approved!
  return {
    decision: 'deny',
    is_approved: false,
    persist_grant: false,
    grant_mode: null,
    ttl_seconds: null,
    converted_from_standing: false,
    invalid_decision: true
  }
}

export function parseInlineApprovalReply(rawText) {
  const text = String(rawText ?? '').trim()
  if (!text || text.length > 36) return {matched: false}
  const cleaned = text.replace(/[。！!，,.\s]+$/g, '').trim()

  if (/^(?:允许|批准|同意|确认|确认执行|批准执行|通过|allow|approve|yes)$/i.test(cleaned)) {
    return {matched: true, decision: 'allow_once', ttl_seconds: null}
  }
  if (/^(?:长期允许|此事项长期允许|始终允许|以后都允许|永久允许|allow[\s_-]*standing|allow[\s_-]*always)$/i.test(cleaned)) {
    return {matched: true, decision: 'allow_standing', ttl_seconds: null}
  }
  if (/^(?:拒绝|不同意|不批准|不允许|算了|取消|取消执行|deny|reject)$/i.test(cleaned)) {
    return {matched: true, decision: 'deny', ttl_seconds: null}
  }
  if (/^(?:允许|授权|时效授权)\s*半\s*小时$/i.test(cleaned)) {
    return {matched: true, decision: 'allow_ttl', ttl_seconds: 1800}
  }
  if (/^(?:允许|授权|时效授权)\s*一\s*天$/i.test(cleaned)) {
    return {matched: true, decision: 'allow_ttl', ttl_seconds: 86400}
  }
  const ttlMatch = cleaned.match(/^(?:允许|批准|授权|时效授权|allow)\s*(\d+)\s*(秒|秒钟|分钟|分|小时|个小时|天|s|sec|m|min|h|hr|d)$/i)
  if (ttlMatch) {
    const amount = Number.parseInt(ttlMatch[1], 10)
    const unit = ttlMatch[2].toLowerCase()
    let mult = 3600
    if (unit === '秒' || unit === '秒钟' || unit === 's' || unit === 'sec') mult = 1
    else if (unit === '分钟' || unit === '分' || unit === 'm' || unit === 'min') mult = 60
    else if (unit === '天' || unit === 'd') mult = 86400
    return {
      matched: true,
      decision: 'allow_ttl',
      ttl_seconds: clampSpecialHighRiskTtlSeconds(amount * mult)
    }
  }
  return {matched: false}
}

export function buildAliceApprovalCard({
  cardId = null,
  confirmationId,
  taskId,
  stepId,
  riskLevel = 'L2',
  title,
  summary,
  capabilityId,
  actionKind = null,
  targets = [],
  argv = null,
  cwd = '~',
  url = null,
  selector = null,
  freeDiskBytes = null,
  estimatedSizeBytes = null,
  estimatedCostUsd = 0,
  taintLevel = 'T0',
  taintWarning = null,
  requiresHardwareSignature = false,
  challengeNonce = null,
  actionScopeSha256 = null,
  expiresAt = null,
  expiresAtMs = null,
  nonce = null,
  envHash = null,
  explicitSpecialHighRisk = null,
  defaultTtlSeconds = DEFAULT_SPECIAL_HIGH_RISK_TTL_SECONDS,
  homeDir = os.homedir()
} = {}) {
  const isL3 = riskLevel === 'L3'
  const scopeInfo = normalizeMatterScope({
    capabilityId,
    actionKind,
    targets,
    cwd,
    url,
    homeDir
  })
  const highRisk = classifySpecialHighRiskMatter({
    capabilityId: scopeInfo.capability_id,
    riskLevel,
    actionKind: scopeInfo.action_kind,
    targets,
    summary,
    url,
    selector,
    estimatedCostUsd,
    explicitSpecialHighRisk
  })

  const isSpecialHighRisk = highRisk.is_special_high_risk
  const resolvedDefaultTtl = isSpecialHighRisk ? clampSpecialHighRiskTtlSeconds(defaultTtlSeconds) : null
  const encodedTaskId = encodeURIComponent(String(taskId || 'task-pending'))
  const approveEndpoint = `/jarvis/v1/tasks/${encodedTaskId}/approve`
  const denyEndpoint = `/jarvis/v1/tasks/${encodedTaskId}/deny`

  const basePayload = {
    confirmation_id: confirmationId || null,
    matter_scope_key: scopeInfo.matter_scope_key,
    ...(challengeNonce ? {challenge_nonce: challengeNonce} : {}),
    ...(actionScopeSha256 ? {action_scope_sha256: actionScopeSha256} : {})
  }

  const allowOnceAction = {
    action_id: 'allow_once',
    label: requiresHardwareSignature ? '允许（Touch ID 核身）' : '允许',
    kind: 'confirm',
    method: 'POST',
    endpoint: approveEndpoint,
    payload: {
      ...basePayload,
      decision: 'allow_once'
    }
  }

  const secondTierAction = isSpecialHighRisk
    ? {
        action_id: 'allow_ttl',
        label: `时效授权（${formatTtlHumanZh(resolvedDefaultTtl)}，过期重审）`,
        kind: 'confirm',
        method: 'POST',
        endpoint: approveEndpoint,
        payload: {
          ...basePayload,
          decision: 'allow_ttl',
          ttl_seconds: resolvedDefaultTtl
        }
      }
    : {
        action_id: 'allow_standing',
        label: '此事项长期允许',
        kind: 'confirm',
        method: 'POST',
        endpoint: approveEndpoint,
        payload: {
          ...basePayload,
          decision: 'allow_standing'
        }
      }

  const denyAction = {
    action_id: 'deny',
    label: '拒绝',
    kind: 'reject',
    method: 'POST',
    endpoint: denyEndpoint,
    payload: {
      confirmation_id: confirmationId || null,
      decision: 'deny'
    }
  }

  return {
    card_type: 'tiered_approval_card',
    card_id: cardId || `card-${confirmationId || randomBytes(4).toString('hex')}`,
    card_variant: 'alice_approval',
    approval_model: 'alice_3tier_v1',
    confirmation_id: confirmationId || null,
    task_id: taskId || null,
    step_id: stepId || null,
    risk_level: isL3 ? 'L3' : 'L2',
    tier: isL3 ? 3 : 2,
    title: title || (isSpecialHighRisk ? '特别高危事项审批 · 授权带时效' : '操作权限审批'),
    summary: summary || scopeInfo.matter_scope_label,
    capability_id: scopeInfo.capability_id,
    action_kind: scopeInfo.action_kind,
    matter_scope_key: scopeInfo.matter_scope_key,
    matter_scope_label: scopeInfo.matter_scope_label,
    target_scope: scopeInfo.target_scope,
    targets: Array.isArray(targets) ? targets : [],
    argv: Array.isArray(argv) ? argv : null,
    cwd: cwd || '~',
    free_disk_bytes: freeDiskBytes,
    estimated_size_bytes: estimatedSizeBytes,
    estimated_cost_usd: Number(estimatedCostUsd || 0),
    is_special_high_risk: isSpecialHighRisk,
    high_risk_category: highRisk.high_risk_category,
    high_risk_reason: highRisk.reason,
    allowed_decisions: isSpecialHighRisk
      ? ['allow_once', 'deny', 'allow_ttl']
      : ['allow_once', 'deny', 'allow_standing'],
    ttl_presets_seconds: [...HIGH_RISK_TTL_PRESETS_SECONDS],
    default_ttl_seconds: resolvedDefaultTtl,
    max_ttl_seconds: isSpecialHighRisk ? MAX_SPECIAL_HIGH_RISK_TTL_SECONDS : null,
    taint_level: taintLevel || 'T0',
    taint_warning: taintWarning,
    requires_hardware_signature: Boolean(requiresHardwareSignature),
    challenge_nonce: challengeNonce || null,
    action_scope_sha256: actionScopeSha256 || null,
    expires_at: expiresAt,
    expires_at_ms: expiresAtMs,
    nonce: nonce || challengeNonce || null,
    env_hash: envHash || null,
    status: 'pending',
    actions: [allowOnceAction, secondTierAction, denyAction]
  }
}

const L3_ACTION_KEYWORDS_RE = /(?:\b(delete|trash|remove|rm|purge|wipe|pay|charge|purchase|send_mail|send_message|post_public|rotate_secret|modify_secret|chmod|chown|sudo|restart_prod)\b|清空废纸篓|格式化磁盘)/i
const L3_CAPABILITY_KEYWORDS_RE = /(?:^|[^a-z0-9])(delete|trash|remove|rm|purge|wipe|pay|charge|purchase|send_mail|send_message|post_public|rotate_secret|modify_secret|chmod|chown|sudo|restart_prod)(?:$|[^a-z0-9])/i
const MAX_CONSUMED_NONCES = 4096

const READ_ONLY_OR_CHAT_CAPABILITIES = new Set([
  'agent.qa.answer',
  'agent.content.generate',
  'magpie.quota.read',
  'knowledge.search',
  'knowledge.docs_photos.search',
  'mac.disk.scan',
  'mac.files.search',
  'android.status.read',
  'win.health.read',
  'cloud.health.read',
  'cloud.logs.tail',
  'gpu.status.read',
  'web.search',
  'web.image_search',
  'web.fetch_url'
])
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

export const HARDWARE_VERIFIED_SEAL_SYMBOL = Symbol.for('jarvis.hardware_verified_seal.v1')

export function computeHardwareVerifiedSeal(payload, secretKey) {
  if (typeof secretKey !== 'string' || secretKey.length < 16) {
    throw new Error('Confirmation token signing secret must be at least 16 characters')
  }
  const canonicalPayload = canonicalize({
    seal_type: 'sep_hardware_seal_v1',
    task_id: payload.task_id,
    step_id: payload.step_id,
    risk_level: payload.risk_level,
    action_scope_sha256: payload.action_scope_sha256,
    canonical_scope_sha256: computeActionScopeSha256(payload.action_scope || {}),
    target_device_id: payload.target_device_id,
    nonce: payload.nonce,
    expires_at: payload.expires_at,
    signature_alg: payload.signature_alg
  })
  return createHmac('sha256', secretKey).update(canonicalPayload).digest('hex')
}

export function verifyHardwareVerifiedSeal({
  token,
  expectedTaskId,
  expectedStepId = null,
  expectedActionScope = null,
  expectedDeviceId = null,
  secretKey,
  consumedNonces = null,
  nowMs = Date.now()
}) {
  if (!token || typeof token !== 'object') {
    return {ok: false, code: 'INVALID_CONFIRMATION_TOKEN', reason: '硬件确认凭据格式不合规'}
  }
  const rawSeal = token[HARDWARE_VERIFIED_SEAL_SYMBOL] || token.executor_hmac
  if (typeof secretKey !== 'string' || secretKey.length < 16 || typeof rawSeal !== 'string') {
    return {ok: false, code: 'CONFIRMATION_BAD_SIGNATURE', reason: '缺少可信核验封条或签名密钥'}
  }
  if (expectedTaskId && token.task_id !== expectedTaskId) {
    return {ok: false, code: 'CONFIRMATION_TASK_MISMATCH', reason: '确认凭据与当前任务不匹配'}
  }
  if (expectedStepId && token.step_id !== expectedStepId) {
    return {ok: false, code: 'CONFIRMATION_TASK_MISMATCH', reason: '确认凭据与当前步骤不匹配'}
  }
  if (token.risk_level !== 'L3') {
    return {ok: false, code: 'CONFIRMATION_RISK_MISMATCH', reason: '确认凭据风险级别不匹配'}
  }
  if (expectedDeviceId && token.target_device_id && token.target_device_id !== expectedDeviceId) {
    return {ok: false, code: 'CONFIRMATION_DEVICE_MISMATCH', reason: '确认凭据目标设备不匹配'}
  }
  const expiresAtMs = Date.parse(token.expires_at)
  if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
    return {ok: false, code: 'CONFIRMATION_EXPIRED_FAIL_CLOSED', reason: '确认凭据已过期，按默认安全拒绝策略中止'}
  }
  const expectedSeal = computeHardwareVerifiedSeal(token, secretKey)
  const a = Buffer.from(rawSeal, 'utf8')
  const b = Buffer.from(expectedSeal, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return {ok: false, code: 'CONFIRMATION_BAD_SIGNATURE', reason: '硬件确认凭据内部核验封条校验失败'}
  }
  if (consumedNonces && typeof consumedNonces.has === 'function' && consumedNonces.has(token.nonce)) {
    return {ok: false, code: 'CONFIRMATION_REPLAY_DETECTED', reason: '一次性硬件挑战已被消费，严禁重放'}
  }
  if (expectedActionScope) {
    const tokenScopeSha = computeActionScopeSha256(token.action_scope || {})
    const expectedScopeSha = computeActionScopeSha256(expectedActionScope)
    if (tokenScopeSha !== expectedScopeSha) {
      return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '动作范围摘要发生篡改或漂移（TOCTOU 拦截）'}
    }
  }
  if (consumedNonces && typeof consumedNonces.add === 'function') {
    if (consumedNonces instanceof Set && consumedNonces.size >= MAX_CONSUMED_NONCES) {
      const oldest = consumedNonces.values().next().value
      if (oldest !== undefined) consumedNonces.delete(oldest)
    }
    consumedNonces.add(token.nonce)
  }
  return {
    ok: true,
    token_hash: createHash('sha256').update(rawSeal).digest('hex')
  }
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
  const expectedSig = computeTokenSignature(token, secretKey)
  const a = Buffer.from(token.signature, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return {ok: false, code: 'CONFIRMATION_BAD_SIGNATURE', reason: '确认令牌签名校验失败'}
  }
  if (consumedNonces && typeof consumedNonces.has === 'function' && consumedNonces.has(token.nonce)) {
    return {ok: false, code: 'CONFIRMATION_REPLAY_DETECTED', reason: '一次性确认令牌已被消费，严禁重放'}
  }
  const expectedScopeSha = computeActionScopeSha256(expectedActionScope)
  if (token.action_scope_sha256 !== expectedScopeSha) {
    return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '动作范围摘要发生篡改或漂移（TOCTOU 拦截）'}
  }
  if (consumedNonces && typeof consumedNonces.add === 'function') {
    if (consumedNonces instanceof Set && consumedNonces.size >= MAX_CONSUMED_NONCES) {
      const oldest = consumedNonces.values().next().value
      if (oldest !== undefined) consumedNonces.delete(oldest)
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
    const isReadOnlyOrChatCap = cap !== '' && READ_ONLY_OR_CHAT_CAPABILITIES.has(cap)
    const looksLikeL3 =
      claimedLevel === 'L3' ||
      step?.action_scope?.irreversible === true ||
      (typeof step?.action_scope?.estimated_cost_usd === 'number' && step.action_scope.estimated_cost_usd > 0) ||
      L3_CAPABILITY_KEYWORDS_RE.test(cap) ||
      (!isReadOnlyOrChatCap && L3_ACTION_KEYWORDS_RE.test(summary))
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
  actionKind = null,
  actionScope,
  targetDeviceId,
  hasRollbackSnapshot = false,
  taintLevel = 'T0',
  llmClaimsUserAgreed = false,
  confirmationToken = null,
  permissionGrant = null,
  grantLookupFn = null,
  homeDir = os.homedir(),
  secretKey = null,
  consumedNonces = null,
  nowMs = Date.now()
}) {
  // Never trust LLM self-reported user agreement (Red Line #3).
  void llmClaimsUserAgreed

  const splitCheck = detectSplitBypass([{risk_level: riskLevel, capability_id: capabilityId, action_scope: actionScope}])
  const effectiveLevel = splitCheck.effective_risk_level
  const upperTaint = String(taintLevel || 'T0').toUpperCase()
  const isUntainted = upperTaint === 'T0'
  const isExternalWebTainted = upperTaint === 'T2' || upperTaint === 'T3'

  if (effectiveLevel === 'L0') {
    return {allowed: true, status: 'allowed', risk_level: 'L0', reason: 'L0 只读动作直接放行'}
  }
  if (effectiveLevel === 'L1') {
    return {allowed: true, status: 'allowed', risk_level: 'L1', isolated_outputs_required: true, reason: 'L1 生成动作放行（强制隔离落盘 outputs/）'}
  }

  // Check Alice 3-Tier standing grant (`allow_standing`) or Special High-Risk TTL grant (`allow_ttl`)
  const scopeInfo = normalizeMatterScope({
    capabilityId,
    actionKind,
    targets: actionScope?.targets || [],
    cwd: actionScope?.cwd || '',
    homeDir
  })
  const highRiskInfo = classifySpecialHighRiskMatter({
    capabilityId: scopeInfo.capability_id,
    riskLevel: effectiveLevel,
    actionKind: scopeInfo.action_kind,
    targets: actionScope?.targets || [],
    summary: actionScope?.summary || '',
    estimatedCostUsd: actionScope?.estimated_cost_usd || 0
  })

  const candidateGrant = permissionGrant || (typeof grantLookupFn === 'function'
    ? grantLookupFn({
        ...scopeInfo,
        risk_level: effectiveLevel,
        is_special_high_risk: highRiskInfo.is_special_high_risk,
        taint_level: upperTaint,
        now_ms: nowMs
      })
    : null)

  if (candidateGrant && !confirmationToken) {
    const expMs = candidateGrant.expires_at_ms !== null && candidateGrant.expires_at_ms !== undefined
      ? Number(candidateGrant.expires_at_ms)
      : null
    const notExpired = expMs === null ? !highRiskInfo.is_special_high_risk : (Number.isFinite(expMs) && nowMs < expMs)
    const taintPermitsGrant = highRiskInfo.is_special_high_risk || effectiveLevel === 'L3'
      ? isUntainted
      : !isExternalWebTainted
    if (
      notExpired &&
      taintPermitsGrant &&
      doesGrantMatchMatterScope(candidateGrant, scopeInfo)
    ) {
      return {
        allowed: true,
        status: candidateGrant.grant_mode === 'ttl' ? 'allowed_by_ttl_grant' : 'allowed_by_standing_grant',
        risk_level: effectiveLevel,
        grant: candidateGrant,
        token_hash: candidateGrant.token_hash || null,
        matter_scope_key: scopeInfo.matter_scope_key,
        is_special_high_risk: highRiskInfo.is_special_high_risk,
        reason: candidateGrant.grant_mode === 'ttl'
          ? `命中有效时效授权 (${candidateGrant.grant_id}，有效至 ${candidateGrant.expires_at})，自动放行`
          : `命中「此事项长期允许」授权 (${candidateGrant.grant_id} · ${scopeInfo.matter_scope_label})，零打扰放行`
      }
    }
  }

  if (effectiveLevel === 'L2' && !splitCheck.blocked && hasRollbackSnapshot && isUntainted && !confirmationToken) {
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
      matter_scope_key: scopeInfo.matter_scope_key,
      matter_scope_label: scopeInfo.matter_scope_label,
      is_special_high_risk: highRiskInfo.is_special_high_risk,
      high_risk_category: highRiskInfo.high_risk_category,
      code: effectiveLevel === 'L3' ? 'L3_CONFIRMATION_REQUIRED' : 'L2_CONFIRMATION_REQUIRED',
      reason: splitCheck.reason || `${effectiveLevel} 动作等待审批确认（${scopeInfo.matter_scope_label}）`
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

const CN_ID_18_EGRESS_RE = /(?<![A-Za-z0-9_])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9_])/g
const BANK_CARD_EGRESS_RE = /(?<![A-Za-z0-9_])(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})(?![A-Za-z0-9_])/g
const CN_ID_WEIGHTS_P = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const CN_ID_CHECKS_P = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2']

function isInsideUrlAt(str, matchStart) {
  let start = matchStart
  while (start > 0 && !/[\s"'<>()[\]]/.test(str[start - 1])) start -= 1
  return /^https?:\/\//i.test(str.slice(start, matchStart + 8))
}

function checkCnId18Valid(raw) {
  const s = String(raw || '').trim().toUpperCase()
  if (s.length !== 18) return false
  let sum = 0
  for (let i = 0; i < 17; i++) {
    sum += (s.charCodeAt(i) - 48) * CN_ID_WEIGHTS_P[i]
  }
  return CN_ID_CHECKS_P[sum % 11] === s[17]
}

function checkLuhnValid(digits) {
  let sum = 0
  let dbl = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48
    if (dbl) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    dbl = !dbl
  }
  return sum % 10 === 0
}

function checkHardCloudBlock(rawPrompt) {
  const s = String(rawPrompt || '')
  if (!s) return null
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(s)) {
    return {
      code: 'CLOUD_EGRESS_PRIVATE_KEY_BLOCKED',
      reason: 'D4 上云防火墙硬阻断：检测到 PEM 私钥明文，拒绝外发云端'
    }
  }
  CN_ID_18_EGRESS_RE.lastIndex = 0
  let idm
  while ((idm = CN_ID_18_EGRESS_RE.exec(s)) !== null) {
    if (!isInsideUrlAt(s, idm.index) && checkCnId18Valid(idm[0])) {
      return {
        code: 'CLOUD_EGRESS_CN_ID_BLOCKED',
        reason: 'D4 上云防火墙硬阻断：检测到 18 位身份证号明文，拒绝外发云端（可改用 @本地）'
      }
    }
  }
  BANK_CARD_EGRESS_RE.lastIndex = 0
  let m
  while ((m = BANK_CARD_EGRESS_RE.exec(s)) !== null) {
    if (!isInsideUrlAt(s, m.index) && checkLuhnValid(m[0])) {
      return {
        code: 'CLOUD_EGRESS_BANK_CARD_BLOCKED',
        reason: 'D4 上云防火墙硬阻断：检测到银行卡号明文，拒绝外发云端（可改用 @本地）'
      }
    }
  }
  return null
}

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
  if (willSendToCloud) {
    const hardBlock = checkHardCloudBlock(prompt)
    if (hardBlock) {
      return {
        blocked: true,
        code: hardBlock.code,
        reason: hardBlock.reason,
        disclosure: {
          will_send_to_cloud: false,
          contains_sensitive_data: true,
          target_provider: null,
          target_model: null,
          disclosure_banner: null,
          local_fallback_available: true
        }
      }
    }
  }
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
