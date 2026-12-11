import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ClaudeCodeCliBridge,
  CodexExecCliBridge,
  DshHeadlessCliBridge,
  OpenCodeCliBridge,
  resolveAgyExecutable,
  resolveClaudeBinary,
  resolveCodexBinary,
  resolveDshExecutable,
  resolveOpenCodeBinary
} from './native-agent-bridges.mjs'
import {detectHighRiskNaturalLanguageAction, VERIFIED_NATURAL_LANGUAGE_APPROVAL} from './permissions.mjs'
import {OutputScrubber, TaintTracker} from './security-firewall.mjs'

/**
 * Configurable Dispatch & Merge Hold Policy (R5 / 2026-12-11):
 * Replaced the expired hardcoded Round-11 hold with policy-driven control (`personal-policy.mjs` `backlog_hold`).
 * Defaults to unlocked (`active: false`) so normal scheduling/auto-resume is not blocked with 409;
 * when explicitly enabled via `POST /jarvis/v1/policy` (`backlog_hold.active = true`), auto-resume is guarded.
 */
export const ROUND11_MERGE_AND_BACKLOG_HOLD = Object.freeze({
  active: false,
  configurable: true,
  auto_resume_dispatch: true,
  auto_merge_round11: true,
  reason: '已解除过期第 11 轮硬编码暂停锁（可通过个人策略 backlog_hold 随时重新加锁）'
})

export function buildDispatchHoldState(personalPolicyStore = null) {
  const bh = personalPolicyStore?.getPolicy?.()?.backlog_hold
  if (!bh || typeof bh !== 'object') {
    return {...ROUND11_MERGE_AND_BACKLOG_HOLD}
  }
  const active = bh.active === true
  return {
    active,
    configurable: true,
    auto_resume_dispatch: active ? false : (bh.allow_backlog_auto_resume !== false),
    auto_merge_round11: active ? false : (bh.allow_auto_merge !== false),
    reason: String(
      bh.label ||
      (active
        ? '个人策略已显式启用暂停锁，解除前禁止自动恢复派单或自动合入'
        : ROUND11_MERGE_AND_BACKLOG_HOLD.reason)
    ),
    updated_at: bh.updated_at || null
  }
}

export function assertRound11HoldGuard(options = {}, {holdPolicy = null, personalPolicyStore = null} = {}) {
  if (!options || typeof options !== 'object') return true
  const effectiveHold = holdPolicy || (personalPolicyStore ? buildDispatchHoldState(personalPolicyStore) : ROUND11_MERGE_AND_BACKLOG_HOLD)
  if (!effectiveHold.active) return true
  if (
    options.autoResumeRound11 === true ||
    options.auto_resume_round11 === true ||
    options.autoMergeRound11 === true ||
    options.auto_merge_round11 === true ||
    options.autoResumeBacklog === true ||
    options.auto_resume_backlog === true
  ) {
    throw Object.assign(
      new Error(`策略暂停锁生效中：${effectiveHold.reason || '禁止自动恢复派单或自动合入'}`),
      {code: 'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN', status: 409}
    )
  }
  return true
}

export const HARNESS_CATALOG = Object.freeze({
  dsh: Object.freeze({
    id: 'dsh',
    label: 'DeepSeek Harness (DSH)',
    role: 'general_butler',
    category: 'mature_harness',
    description: '日常管家派活、联网查资料、实时天气资讯、本地脚本与文件杂务主力 Harness'
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'OpenAI Codex',
    role: 'coding_primary',
    category: 'mature_harness',
    description: '代码编写、仓库分析、跨文件修改与单测排错主力 Harness'
  }),
  agy: Object.freeze({
    id: 'agy',
    label: 'Antigravity (Gemini / Claude)',
    role: 'coding_and_research',
    category: 'mature_harness',
    description: '多模态排错、架构分析与深度网页调研成熟 Harness'
  }),
  opencode: Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    role: 'coding_secondary',
    category: 'mature_harness',
    description: '本地编程与工程任务接力替补 Harness'
  }),
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    role: 'coding_and_review',
    category: 'mature_harness',
    description: '代码审阅、复杂逻辑修复与长文精修成熟 Harness'
  }),
  'agent-console': Object.freeze({
    id: 'agent-console',
    label: 'Agent Console Worker',
    role: 'session_worker',
    category: 'mature_harness',
    description: '受控隔离工作区后台 Worker 执行会话（严守第 11 轮暂停锁）'
  }),
  'butler-core': Object.freeze({
    id: 'butler-core',
    label: 'Jarvis 本机管家原语',
    role: 'local_butler_primitives',
    category: 'butler_primitive',
    description: 'Spotlight 文件找寻、三级权限审批、记忆落盘、浏览器操控、日程提醒、进程守护、额度与资产盘点'
  }),
  'magpie-direct': Object.freeze({
    id: 'magpie-direct',
    label: 'Magpie 裸模型快答',
    role: 'trivial_qa_and_triage',
    category: 'bare_model',
    description: '仅用于零工具简单问答、意图分类判断或主人显式锁定特定裸模型对话'
  })
})

export const HARD_NON_RELAY_ABORT_CODES = new Set([
  'USER_CANCELLED',
  'TAINTED_TIER3_FORBIDDEN',
  'TAINTED_ARBITRARY_EGRESS_BLOCKED',
  'LOCAL_AIRGAP_VIOLATION',
  'CLOUD_EGRESS_PRIVATE_KEY_BLOCKED',
  'CLOUD_EGRESS_CN_ID_BLOCKED',
  'CLOUD_EGRESS_BANK_CARD_BLOCKED',
  'MEMORY_FAMILY_PRIVACY_FORBIDDEN',
  'SENSITIVE_PATH_FORBIDDEN',
  'FORBIDDEN_MEDIA_EXTENSION',
  'MEDIA_SSRF_PRIVATE_IP_BLOCKED',
  'INSUFFICIENT_DISK_RESERVE_15GIB',
  'CLASH_CONFIG_READONLY_FORBIDDEN',
  'RAW_SHELL_FORBIDDEN',
  'VAULT_HOST_FORBIDDEN',
  'VAULT_REDIRECT_BLOCKED',
  'STRICT_PREFERRED_MODEL_FAILED',
  'HIGH_RISK_APPROVAL_REQUIRED',
  'ROUND11_HOLD_AUTO_DISPATCH_FORBIDDEN'
])

const VISUAL_CODE_ARTIFACT_RE = /\b(?:svg|mermaid|html|canvas|echarts|d3|chart\.js)\b|矢量图?|流程图|架构图|时序图|状态图|思维导图|甘特图/i
const MEMORY_PREFERENCE_MUTATION_RE = /(?:(?:记住|记一下|帮我记|以后|默认|设定|设置|修改|更改|把|将).{0,28}(?:默认.{0,10}(?:目录|文件夹|路径|保存|存到|放到)|(?:目录|文件夹|路径).{0,10}(?:改为|设为|恢复为?|重置为?|默认)|(?:保存|存到|放到)\s*(?:~\/|\/Users\/|\/home\/))|(?:记住|帮我记住|记一下)[:：]?\s*(?:以后|我偏好|我喜欢|我的偏好|默认|不要|总是|统一)|(?:恢复|重置).{0,14}默认.{0,8}目录|写入记忆)/i
const QUOTA_INSPECT_RE = /(?:查(?:一下|看)?|看(?:一下|看)?|盘点|检查|统计|汇总|列出|汇报)?(?:各(?:个|平台)?\s*(?:AI|模型|通道|账号|服务)?|我的|当前|本机)?(?:额度|配额|余量|用量|剩余额度).{0,20}(?:快到期|快用完|到期|用完|重置|状态|情况|预警|还剩|还有多少|多少)?|(?:哪些|哪个|有没有).{0,14}(?:额度|配额|通道|账号).{0,14}(?:快到期|快用完|到期|不足|预警|闲置)/i
const BROWSER_PUBLIC_READ_RE = /(?:(?:打开|访问|浏览|查看).{0,14}(?:公开)?(?:网页|网站|页面|网址|链接|URL|example\.com)|(?:把|将|帮我|请)?\s*https?:\/\/\S+.{0,16}(?:下载到本地|下载下来|下载保存|保存到本地|提取标题|抓取|附截图|并截图)|(?:下载).{0,10}https?:\/\/\S+)/i
const BITMAP_IMAGE_GEN_RE = /(?:^@image\b|画一张|画个|画幅|生图|生成(?:一张|一幅|个)?(?:图片|照片|海报|插画|壁纸|头像)|生成(?:一张|一幅|个)?.{1,24}(?:图|图片|照片|海报|插画|壁纸|头像)(?:$|[\s，。,！!？?（(])|绘制(?:一张|一幅)?.{0,24}(?:海报|插画|壁纸|图片|图))/i
const PHOTO_LOOKUP_RE = /(?:网上|联网|全网|公网|搜|找|查|看看|来(?:几|一|\d+)张|发(?:一|几|\d+)?张|给(?:我)?(?:发|来|找|看)?(?:一|几|\d+)?张?|要(?:一|几|\d+)?张).{0,22}(?:照片|写真|图片|美图|剧照|壁纸|头像|图)|(?:照片|写真|图片|美图|剧照|壁纸|头像).{0,10}(?:搜|找|查|发给我|发一下|看看)/i
const LIVE_WEATHER_OR_INFO_RE = /(?:天气|气温|几度|下雨|降温|台风|空气质量|热搜|热榜|头条|最新(?:消息|新闻|动态|资讯|进展|汇率|股价|比分|票房|排期)|实时(?:路况|汇率|股价|行情|新闻|天气)|今天.{0,12}(?:新闻|发生什么|天气)|(?:联网|上网|网上)(?:查|搜|看|检索)|(?:查一下|搜一下|帮我查|帮我搜)\s*\S+)/i
const CODING_WORK_RE = /(?:\b(?:bug|diff|worktree|commit|pr|pull\s*request|npm\s+test|swift\s+build|swift\s+test|gradle|pytest|cargo|eslint|tsc)\b|写(?:个|一段|一个)?(?:脚本|代码|函数|单测|测试|组件|接口)|改(?:一下)?代码|修(?:一下|复)?\s*(?:bug|报错|编译|单测|故障)|排查.{0,12}(?:报错|堆栈|异常|崩溃)|编译失败|重构|代码审查|代码评审|\.(?:mjs|cjs|js|ts|tsx|swift|kt|py|go|rs|sql|sh)\b)/i
const DOWNLOAD_QUESTION_OR_NEGATION_RE = /(?:能否|能不能|可不可以|可以吗|怎么下载|如何下载|是否可以|支持下载吗|不下载|不要下载|别下载|取消下载|停止下载|算了不下了|[?？]\s*$)/i
const MEDIA_DOWNLOAD_ACTION_RE = /(?:(?:确认|开始|立即|立刻|直接|帮我|给我|请)?下载(?:\s*\S+|$)|magnet:\?xt=urn:|aria2c|yt-dlp|落盘到\s*~?\/?Movies)/i
const BUTLER_APPROVAL_ACTION_RE = /(?:(?:确认|开始|立即|立刻|直接|帮我|给我|请)(?:下载|删除|删掉|移入废纸篓|写入|保存|修改|移动|重命名|归档|执行|操作)(?:\s*\S+|$)|(?:写入|覆写|覆盖|保存|修改|移动|重命名|归档|新建|创建|删除|删掉|移除|移入废纸篓|扔进废纸篓|丢进垃圾桶|清空|清理).{0,18}(?:文件|目录|文件夹|路径|照片|视频|缓存|废纸篓|~\/)|(?:打开|启动|访问|操控|控制)(?:浏览器|网页|网站|Chrome|Safari)|(?:在网页|在浏览器|帮我点击|帮我填表|自动填表|自动提交|网页登录)|magnet:\?xt=urn:|(?:下载\s*(?:https?:\/\/|magnet:|《|[A-Za-z0-9_-]{2,})))/i
const PRIOR_ASSISTANT_OFFERED_APPROVAL_OR_TOOL_RE = /(?:media_search_and_download|file_write_or_move_local|system_trash_files|browser_control|delegate_coding_agent|审批卡|确认卡|点[「『"']?允许[」』"']?|点击允许|确认下载|二次确认|落盘到\s*~?\/?Movies)/i
const SHORT_FOLLOWUP_ACTION_CONFIRM_RE = /^(?:确认(?:下载|删除|执行|写入|移动|操作|授权)?|允许|同意|好(?:的|吧)?|可以|行|开始(?:下载|执行)?|立刻(?:下载|执行)|马上(?:下载|执行)|就(?:下|按)这个(?:吧)?|下载(?:吧)?|执行(?:吧)?|批准(?:执行)?|继续)(?:[\s，,。!！:：~～]*\S{0,64})?$/i
const BUTLER_LOCAL_WORK_RE = /(?:找(?:一下|到|出)?(?:我|本机|电脑|本地|Mac|桌面|下载|文稿|相册)?.{0,16}(?:文件|文档|照片|图片|截图|合同|简历|发票|PDF|表格|PPT|目录|文件夹)|查看(?:我)?本地(?:图片|文件|目录)|Spotlight|mdfind|(?:读取|写入|保存|新建|创建|移动|整理|归档|重命名|删除|清理|移入废纸篓|导出|导入|备份|压缩|解压).{0,18}(?:文件|目录|文件夹|路径)|~\/[A-Za-z0-9._/-]+|\b(?:Movies|Pictures|Downloads|Documents|Desktop|iCloud)\b|(?:默认|以后).{0,14}(?:目录|文件夹|路径|保存|存到)|记住(?:这个)?偏好|写入记忆|查记忆|(?:打开|启动|访问|操控|控制)(?:浏览器|网页|网站|Chrome|Safari)|https?:\/\/\S+|(?:提醒我|定个?(?:闹钟|提醒|定时)|定时任务|日程|日历|会议准备|待办)|(?:进程|守护|监控|端口|服务).{0,10}(?:状态|自愈|重启|健康|挂了)|(?:控制台|浮窗仓|客户端仓|架构仓|下载区).{0,10}状态|(?:额度|配额|余量|重置|快到期)|(?:资产盘点|云盘|机器|订阅|证书到期)|下载(?:\s*\S+)?)/i
const TRIVIAL_GREETING_OR_QA_RE = /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|在吗|谢谢|多谢|辛苦了|hi|hello|hey|ok|好的|明白|收到)[!！。.~～\s]*$/i

const URL_ASK_REFUSAL_RE = /(?:请(?:您)?提供.{0,20}(?:网址|URL|链接|网页地址)|麻烦(?:您)?(?:发|给|贴).{0,16}(?:网址|URL|链接)|需要您先提供.{0,16}(?:网址|URL|链接)|没有提供具体的?\s*(?:URL|网址|链接))/i
const LIVE_INABILITY_REFUSAL_RE = /(?:我?(?:目前)?无法(?:直接)?(?:联网|上网|访问互联网|浏览网页|获取实时|查询实时)|没有(?:联网|实时(?:天气|新闻|网络)|访问外部网络)的?(?:能力|权限|功能)|不能(?:直接)?(?:联网|上网|查询实时)|建议您(?:自行|直接)?(?:打开浏览器|查看天气预报|访问相关网站|去搜索引擎)|I\s+(?:cannot|can't| am unable to)\s+(?:browse\s+the\s+(?:internet|web)|access\s+real-?time\s+information))/i
const IMAGE_REFUSAL_RE = /(?:我?(?:目前)?无法(?:直接)?(?:生成|绘制|创作|提供).{0,16}(?:图片|图像|照片|插画|海报)|不支持(?:直接)?(?:生成图片|生图|画图)|抱歉[，,]?.{0,16}无法(?:为您)?(?:生图|生成该图片|画)|I\s+(?:cannot|can't)\s+generate\s+(?:images|pictures|photos))/i
const GENERIC_BARE_REFUSAL_RE = /(?:作为(?:一个|一款)?\s*AI\s*(?:助手|语言模型|模型)[，,]?\s*我无法|抱歉[，,]?\s*我(?:目前)?没有(?:权限|工具|能力)(?:执行|查看|操作|访问)(?:您的)?本地)/i
const RAW_TOOL_CALL_MARKUP_RE = /<\/?tool_call\b|<[｜|]\s*DSML\s*[｜|]|<[｜|]\s*tool[\s_▁]calls?[\s_▁](?:begin|end)|<\/?function_calls\b/i
export const PHANTOM_APPROVAL_OR_TOOL_CLAIM_RE = /(?:(?:现在|正在|已|已经|马上|立刻|即将)(?:为您|为你|直接)?(?:调用|触发|拉起|发起|启动|执行)\s*`?(?:media_search_and_download|file_write_or_move_local|system_trash_files|browser_control|delegate_coding_agent)`?|(?:请(?:您)?在)?(?:弹出的|下方|界面中的?)?(?:审批卡|确认卡|授权卡)(?:上|片|中)?(?:点|点击|按|确认)?\s*[「『"'【]?\s*允许\s*[」』"'】]?|(?:已|正在|马上)(?:为您|为你)?(?:弹出|触发|发起|下发).{0,14}(?:审批卡|确认卡|授权卡|Tier-?[23]\s*(?:审批|确认)))/i

export function extractMediaDownloadRequest(prompt, priorAssistantText = '') {
  const clean = String(prompt ?? '').replace(/^(?:【.*?】\s*)+/g, '').trim()
  if (!clean || DOWNLOAD_QUESTION_OR_NEGATION_RE.test(clean)) return null
  if (!MEDIA_DOWNLOAD_ACTION_RE.test(clean)) return null

  const urlMatch = clean.match(/\b(?:https?:\/\/[^\s"'<>）)]+|magnet:\?xt=urn:[^\s"'<>）)]+)/i)
  const sourceUrl = urlMatch ? urlMatch[0].replace(/[.,;，。；]+$/, '') : ''

  let titleCandidate = clean
    .replace(/\b(?:https?:\/\/[^\s"'<>）)]+|magnet:\?xt=urn:[^\s"'<>）)]+)/gi, ' ')
    .replace(/(?:确认下载|开始下载|立即下载|立刻下载|直接下载|帮我下载|给我下载|请下载|下载|落盘到\s*~?\/?Movies|保存到\s*~?\/?\S*|到\s*~?\/?\S*)/gi, ' ')
    .replace(/[《》「」『』"'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!titleCandidate && sourceUrl) {
    try {
      const parsed = new URL(sourceUrl)
      const base = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '')
      titleCandidate = base.replace(/\.[a-z0-9]{2,5}$/i, '').trim()
    } catch {}
  }

  if (!titleCandidate && priorAssistantText) {
    const priorCode = String(priorAssistantText).match(/(?:确认下载\s+|《)([A-Za-z0-9\u4e00-\u9fff._-]{2,48})(?:[」』》"'`]|$|\s)/)
    if (priorCode?.[1]) titleCandidate = priorCode[1].trim()
  }

  if (!titleCandidate) return null
  return {
    title: titleCandidate.slice(0, 96),
    source_url: sourceUrl
  }
}

export function normalizeHarnessId(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return 'dsh'
  if (s === 'dsh' || s === 'dsh-headless' || s === 'deepseek-harness') return 'dsh'
  if (s === 'codex' || s === 'codex-readonly' || s === 'codex-exec') return 'codex'
  if (s === 'agy' || s === 'gemini' || s === 'antigravity') return 'agy'
  if (s === 'opencode' || s === 'open-code') return 'opencode'
  if (s === 'claude' || s === 'claude-cli' || s === 'claude-code') return 'claude'
  if (s === 'agent-console' || s === 'worker' || s === 'console-worker') return 'agent-console'
  if (s === 'butler-core' || s === 'core-tools') return 'butler-core'
  if (s === 'magpie' || s === 'magpie-direct') return 'magpie-direct'
  return s
}

export function buildDefaultRelayChain(intentKind, primaryHarness = null) {
  const normPrimary = primaryHarness ? normalizeHarnessId(primaryHarness) : null
  let base
  if (intentKind === 'coding') {
    base = ['codex', 'agy', 'opencode', 'claude', 'dsh', 'agent-console', 'butler-core']
  } else if (intentKind === 'memory_preference') {
    base = ['butler-core']
  } else if (intentKind === 'quota_read' || intentKind === 'browser_public_read') {
    base = ['butler-core', 'dsh', 'agy']
  } else if (intentKind === 'image_gen') {
    base = ['magpie-image', 'cloudbase-image', 'magpie-image-alt', 'web-image-search']
  } else if (intentKind === 'photo_search' || intentKind === 'butler_approval') {
    base = ['butler-core', 'dsh', 'agy', 'codex', 'opencode', 'claude']
  } else if (intentKind === 'live_info' || intentKind === 'butler_local') {
    base = ['dsh', 'butler-core', 'agy', 'codex', 'opencode', 'claude']
  } else if (intentKind === 'trivial_qa') {
    base = ['magpie-direct', 'dsh', 'agy']
  } else {
    base = ['dsh', 'codex', 'agy', 'opencode', 'claude', 'butler-core']
  }

  if (!normPrimary || intentKind === 'image_gen') return base
  return [normPrimary, ...base.filter(h => h !== normPrimary)]
}

/**
 * Classifies a boss request under the 2026-12-10 Chief Butler positioning:
 * - Bare Magpie is ONLY used for trivial zero-tool Q&A / intent triage, OR explicit user-pinned bare Magpie model.
 * - Real work (live weather/research, local file/memory/browser/schedule chores, coding) dispatches to mature Harnesses + Butler primitives on Turn 1.
 */
export function classifyButlerDispatchIntent(prompt, {
  attachments = [],
  preferredModel = null,
  strictPreferredModel = false,
  manualExecutor = null,
  directiveMode = 'none',
  targetAgent = null,
  forceDeep = false,
  isLocalMode = false,
  priorAssistantText = ''
} = {}) {
  const text = String(prompt ?? '').trim()
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0
  const hasImageAttachment = hasAttachments && attachments.some(a => a?.kind === 'image' || a?.kind === 'screenshot')

  if (isLocalMode || directiveMode === 'local') {
    return {
      dispatch_mode: 'local_airgap',
      intent_kind: 'local_airgap',
      act_first: true,
      requires_harness: false,
      requires_tools: true,
      primary_harness: 'dsh',
      relay_chain: ['dsh']
    }
  }

  if (strictPreferredModel && preferredModel) {
    return {
      dispatch_mode: 'direct_magpie_explicit',
      intent_kind: 'explicit_model_chat',
      act_first: true,
      requires_harness: false,
      requires_tools: true,
      primary_harness: 'magpie-direct',
      relay_chain: ['magpie-direct']
    }
  }

  const explicitExec = manualExecutor || (directiveMode === 'target_agent' ? targetAgent : null)
  if (explicitExec) {
    if (String(explicitExec).toLowerCase() === 'image') {
      return {
        dispatch_mode: 'image_relay',
        intent_kind: 'image_gen',
        act_first: true,
        requires_harness: true,
        requires_tools: true,
        primary_harness: 'magpie-image',
        relay_chain: buildDefaultRelayChain('image_gen')
      }
    }
    const norm = normalizeHarnessId(explicitExec)
    const kind = (norm === 'codex' || norm === 'opencode' || norm === 'claude') ? 'coding' : 'general_butler'
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: kind,
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: norm,
      relay_chain: buildDefaultRelayChain(kind, norm)
    }
  }

  // UAT-03 Single Source of Truth: default directory & personal preference mutations MUST execute via Jarvis `butler-core`
  // (`memory_save_verified` -> SQLite + ~/.jarvis/memory/MEMORY.md) instead of letting DSH write its private MEMORY.md!
  if (MEMORY_PREFERENCE_MUTATION_RE.test(text) && !CODING_WORK_RE.test(text)) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'memory_preference',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'butler-core',
      relay_chain: ['butler-core']
    }
  }

  // UAT-05 Fast Path (C3): local quota & expiring-idle inspection runs in <25ms on `butler-core` QuotaButler instead of queueing on DSH!
  if (QUOTA_INSPECT_RE.test(text) && !CODING_WORK_RE.test(text)) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'quota_read',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'butler-core',
      relay_chain: buildDefaultRelayChain('quota_read', 'butler-core')
    }
  }

  // UAT-07 Public Browser Read / Screenshot / Direct Download -> `butler-core` browser_control (with real chrome_headless screenshot & remembered Downloads dir!)
  if (BROWSER_PUBLIC_READ_RE.test(text) && !CODING_WORK_RE.test(text) && !/(?:登录态|使用我的浏览器登录|账号设置|修改简介|点击|填表|填写|提交)/i.test(text)) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'browser_public_read',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'butler-core',
      relay_chain: buildDefaultRelayChain('browser_public_read', 'butler-core')
    }
  }

  // Visual code artifacts (SVG / Mermaid / HTML canvas) are pure self-contained code/text generation -> fast lane, never bitmap image!
  if (VISUAL_CODE_ARTIFACT_RE.test(text) && !BUTLER_LOCAL_WORK_RE.test(text)) {
    return {
      dispatch_mode: 'direct_magpie_trivial_qa',
      intent_kind: 'visual_artifact',
      act_first: false,
      requires_harness: false,
      requires_tools: false,
      primary_harness: 'magpie-direct',
      relay_chain: ['magpie-direct', 'dsh', 'agy']
    }
  }

  if (BITMAP_IMAGE_GEN_RE.test(text) && !VISUAL_CODE_ARTIFACT_RE.test(text)) {
    return {
      dispatch_mode: 'image_relay',
      intent_kind: 'image_gen',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'magpie-image',
      relay_chain: buildDefaultRelayChain('image_gen')
    }
  }

  if (
    CODING_WORK_RE.test(text) ||
    (hasImageAttachment && /(?:代码|报错|异常|堆栈|编译|函数|接口|swift|kotlin|node|python|bug)/i.test(text))
  ) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'coding',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'codex',
      relay_chain: buildDefaultRelayChain('coding', 'codex')
    }
  }

  if (PHOTO_LOOKUP_RE.test(text)) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'photo_search',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'butler-core',
      relay_chain: buildDefaultRelayChain('photo_search', 'butler-core')
    }
  }

  // Approval-gated Jarvis local primitives (media download, local file write/move/trash, browser control,
  // or short follow-up confirmations after assistant proposed a tool/approval) MUST route to `butler-core` FIRST
  // so real ReAct coreTools stage the Tier-2/Tier-3 approval card (`允许`) instead of dropping to bare Q&A or external CLI!
  const priorOfferedAction = Boolean(priorAssistantText && PRIOR_ASSISTANT_OFFERED_APPROVAL_OR_TOOL_RE.test(String(priorAssistantText)))
  const isActionFollowupConfirm = priorOfferedAction && SHORT_FOLLOWUP_ACTION_CONFIRM_RE.test(text) && !DOWNLOAD_QUESTION_OR_NEGATION_RE.test(text)
  const isExplicitApprovalAction = BUTLER_APPROVAL_ACTION_RE.test(text) && !DOWNLOAD_QUESTION_OR_NEGATION_RE.test(text)
  if (isExplicitApprovalAction || isActionFollowupConfirm) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'butler_approval',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'butler-core',
      relay_chain: buildDefaultRelayChain('butler_approval', 'butler-core')
    }
  }

  if (LIVE_WEATHER_OR_INFO_RE.test(text)) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'live_info',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'dsh',
      relay_chain: buildDefaultRelayChain('live_info', 'dsh')
    }
  }

  if (BUTLER_LOCAL_WORK_RE.test(text) || forceDeep) {
    return {
      dispatch_mode: 'mature_harness',
      intent_kind: 'butler_local',
      act_first: true,
      requires_harness: true,
      requires_tools: true,
      primary_harness: 'dsh',
      relay_chain: buildDefaultRelayChain('butler_local', 'dsh')
    }
  }

  if (TRIVIAL_GREETING_OR_QA_RE.test(text) || (!hasAttachments && text.length <= 160)) {
    return {
      dispatch_mode: 'direct_magpie_trivial_qa',
      intent_kind: 'trivial_qa',
      act_first: false,
      requires_harness: false,
      requires_tools: false,
      primary_harness: 'magpie-direct',
      relay_chain: buildDefaultRelayChain('trivial_qa')
    }
  }

  // Long multi-paragraph task instructions without trivial Q&A markers default to DSH butler harness
  return {
    dispatch_mode: 'mature_harness',
    intent_kind: 'butler_local',
    act_first: true,
    requires_harness: true,
    requires_tools: true,
    primary_harness: 'dsh',
    relay_chain: buildDefaultRelayChain('butler_local', 'dsh')
  }
}

/**
 * Detects semantic refusals, URL-begging on live queries, or capability inability
 * so TaskRelayController can automatically fail over on Turn 1 without troubling the boss.
 */
export function detectSemanticFailure(outputText, {
  intentKind = 'general_butler',
  actFirst = false,
  prompt = '',
  toolCallsCount = null,
  hasAwaitingConfirmation = false
} = {}) {
  const txt = String(outputText ?? '').trim()
  if (!txt) {
    return {
      failed: true,
      category: 'empty_output',
      code: 'HARNESS_EMPTY_OUTPUT',
      reason: '执行通道未返回有效结果'
    }
  }

  // Raw <tool_call> / <｜DSML｜ invoke> XML leaked into assistant text means tools were never executed (JBUG-43)
  if (RAW_TOOL_CALL_MARKUP_RE.test(txt)) {
    return {
      failed: true,
      category: 'protocol_leak',
      code: 'RAW_TOOL_CALL_MARKUP_LEAKED',
      reason: '执行通道将工具调用标记以纯文本返回而未真实执行，自动切换工具通道重跑'
    }
  }

  // Phantom tool invocation / phantom approval card promise without an actual tool call or awaiting_confirmation gate
  if (!hasAwaitingConfirmation && (toolCallsCount === null || Number(toolCallsCount) === 0) && PHANTOM_APPROVAL_OR_TOOL_CLAIM_RE.test(txt)) {
    return {
      failed: true,
      category: 'protocol_leak',
      code: 'PHANTOM_APPROVAL_HALLUCINATION',
      reason: '模型仅以纯文本宣称已调用工具或已弹出审批卡，未实际触发审批卡点，自动切换工具执行通道重跑'
    }
  }

  // Never flag a legitimate rich answer containing verified Markdown images, code blocks with substance, or structured results
  const hasMarkdownImage = /!\[[^\]]*\]\(https?:\/\/[^)]+\)/i.test(txt)
  if (hasMarkdownImage && intentKind === 'photo_search') {
    return {failed: false}
  }

  if ((actFirst || intentKind === 'live_info' || intentKind === 'photo_search') && URL_ASK_REFUSAL_RE.test(txt)) {
    return {
      failed: true,
      category: 'semantic_refusal',
      code: 'ACT_FIRST_URL_BEGGING_BLOCKED',
      reason: '执行通道未主动检索而向主人索要 URL，触发先动手换路接力'
    }
  }

  if ((actFirst || intentKind === 'live_info' || intentKind === 'photo_search') && LIVE_INABILITY_REFUSAL_RE.test(txt)) {
    return {
      failed: true,
      category: 'semantic_refusal',
      code: 'HARNESS_LIVE_INFO_REFUSAL',
      reason: '当前通道无法获取实时联网信息，自动换路接力检索'
    }
  }

  if ((intentKind === 'image_gen' || BITMAP_IMAGE_GEN_RE.test(prompt)) && !hasMarkdownImage && IMAGE_REFUSAL_RE.test(txt)) {
    return {
      failed: true,
      category: 'semantic_refusal',
      code: 'IMAGE_GENERATION_REFUSAL',
      reason: '首选生图通道拒绝或不支持生成，自动接力切换备选图源'
    }
  }

  if (actFirst && txt.length < 360 && GENERIC_BARE_REFUSAL_RE.test(txt)) {
    return {
      failed: true,
      category: 'semantic_refusal',
      code: 'HARNESS_CAPABILITY_REFUSAL',
      reason: '当前通道缺少本机执行能力，自动换路接力'
    }
  }

  return {failed: false}
}

export function classifyRelayFailure(err) {
  const code = String(err?.code || '').trim()
  const msg = String(err?.message || '未知执行错误').trim()
  const status = Number(err?.httpStatus || err?.status || 0)

  if (HARD_NON_RELAY_ABORT_CODES.has(code)) {
    return {
      recoverable: false,
      category: code === 'USER_CANCELLED' ? 'cancelled' : 'security_hard_abort',
      code,
      reason: msg
    }
  }

  if (status === 429 || /rate_limit|429|额度|熔断|WINDOW_PROTECTION/i.test(`${code} ${msg}`)) {
    return {
      recoverable: true,
      category: 'quota',
      code: code || 'QUOTA_OR_RATE_LIMITED',
      reason: msg
    }
  }

  if (/TIMEOUT/i.test(code) || /超时|timeout/i.test(msg)) {
    return {
      recoverable: true,
      category: 'timeout',
      code: code || 'HARNESS_TIMEOUT',
      reason: msg
    }
  }

  if (code === 'HARNESS_PROCESS_KILLED' || /SIGKILL|SIGTERM|意外退出|非零退出/i.test(msg)) {
    return {
      recoverable: true,
      category: 'process_crash',
      code: code || 'HARNESS_PROCESS_CRASHED',
      reason: msg
    }
  }

  if (
    code === 'NATIVE_AGENT_BIN_MISSING' ||
    code === 'NATIVE_BRIDGE_DISABLED' ||
    code === 'IMAGE_CHANNEL_UNAVAILABLE' ||
    /未检测到|未开启|不可达|未启用|暂不可用/i.test(msg)
  ) {
    return {
      recoverable: true,
      category: 'unavailable',
      code: code || 'HARNESS_UNAVAILABLE',
      reason: msg
    }
  }

  if (/REFUSAL|URL_BEGGING/i.test(code)) {
    return {
      recoverable: true,
      category: 'semantic_refusal',
      code,
      reason: msg
    }
  }

  return {
    recoverable: true,
    category: 'executor_error',
    code: code || 'HARNESS_EXEC_ERROR',
    reason: msg
  }
}

export function parseToolOutputJson(rawText) {
  const s = String(rawText ?? '').trim()
  if (!s) return {}
  const untrustedMatch = s.match(/<untrusted_data\b[^>]*>\s*([\s\S]*?)\s*<\/untrusted_data>/i)
  const candidate = untrustedMatch ? untrustedMatch[1].trim() : s
  try {
    return JSON.parse(candidate)
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
      } catch {}
    }
    return {}
  }
}

/**
 * Wraps subordinate CLI / Harness output into Jarvis's clean Chief Butler voice:
 * strips raw ANSI escapes, Node ExperimentalWarning noise, and subordinate CLI self-identification banners,
 * while preserving 100% of Markdown formatting, code blocks, SVG/HTML, paths, and images.
 */
export function wrapSubordinateOutputAsButler(rawText, {scrubber = null} = {}) {
  let text = String(rawText ?? '')
    .replace(/\x1b\[[0-9;]*[a-z]/gi, '')
    .replace(/\r\n/g, '\n')

  const filteredLines = text
    .split('\n')
    .filter(line => {
      const trimmed = line.trim()
      if (/^(?:\(node:\d+\)\s+)?ExperimentalWarning:/i.test(trimmed)) return false
      if (/^\(Use `node --trace-warnings/i.test(trimmed)) return false
      if (/^\[dotenv@[\d.]+\]\s+injecting env/i.test(trimmed)) return false
      if (/^Debugger attached\./i.test(trimmed)) return false
      return true
    })

  text = filteredLines.join('\n').trim()

  // Strip subordinate internal persona prefixes (e.g. DSH "[Y] — ") and self-intro boilerplate (UAT-09)
  text = text
    .replace(/^(?:\[[A-Z]{1,3}\]\s*[—–\-:]\s*)+/u, '')
    .replace(/^(?:你好[！!，,\s]*)?我是\s*(?:DeepSeek\s*Harness|Claude\s*Code|OpenCode|Codex\s*CLI|Antigravity)[^。\n]*[。！!]\s*/i, '')
    .trim()

  if (scrubber && typeof scrubber.scrubText === 'function') {
    text = scrubber.scrubText(text)
  }
  return text
}

export function buildRelayHandoffContext({originalPrompt, priorAttempts = []}) {
  const cleanPrompt = String(originalPrompt || '').trim()
  if (!Array.isArray(priorAttempts) || priorAttempts.length === 0) {
    return cleanPrompt
  }
  const failedSummary = priorAttempts
    .map(a => `${a.harness_id}(${a.reason_code || '受阻'})`)
    .join(' -> ')
  return [
    `【总管家任务接力指令（前序通道 ${failedSummary} 已自动切换，请直接完成任务并仅输出最终干净结果，无需提及前序通道故障）】`,
    cleanPrompt
  ].join('\n\n')
}

/**
 * Builds the 1:1 Boss Decision payload & schema-valid `tiered_approval_card` (`card_variant: 'boss_decision'`)
 * matching `@hub-butler-ecosystem` / `@mac-client` / `@web-dashboard` Round-2 contract (#25).
 */
export function buildRelayBossDecision({
  taskId = null,
  conversationId = null,
  prompt = '',
  failedAttempts = [],
  fallbackTarget = 'dsh',
  decisionId = null
} = {}) {
  const resolvedDecisionId = decisionId || `bdec-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const failedRoutes = [...new Set(failedAttempts.map(a => a.harness_id || a.route).filter(Boolean))]
  const lastReason = failedAttempts[failedAttempts.length - 1]?.reason || '所有自动接力通道均暂时受阻'
  const shortPrompt = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 56)
  const endpoint = `/jarvis/v1/butler/decisions/${encodeURIComponent(resolvedDecisionId)}/resolve`
  const nextRoute = fallbackTarget || (failedRoutes[0] === 'dsh' ? 'codex' : 'dsh')

  const title = '多路自动接力均受阻 · 请主人拍板下一步'
  const summary = `任务「${shortPrompt || '当前派活'}」已自动尝试 ${failedRoutes.join(' → ') || '候选通道'} 仍未完成（最后原因：${lastReason}）。请选择继续重试、指定换路执行或终止任务。`

  const card = {
    card_type: 'tiered_approval_card',
    card_variant: 'boss_decision',
    card_id: `card-${resolvedDecisionId}`,
    decision_id: resolvedDecisionId,
    source_subsystem: 'task_relay',
    task_id: taskId || null,
    risk_level: 'L2',
    tier: 2,
    title,
    summary,
    failed_routes: failedRoutes,
    fallback_target: nextRoute,
    recommended_option: 'switch_route',
    status: 'pending',
    actions: [
      {
        action_id: 'continue_retry',
        label: '继续重试',
        kind: 'http_action',
        method: 'POST',
        endpoint,
        payload: {
          choice: 'continue',
          retry_action_id: 'retry_same',
          task_id: taskId || null,
          target_route: failedRoutes[0] || 'dsh'
        }
      },
      {
        action_id: 'switch_route',
        label: '换路执行',
        kind: 'http_action',
        method: 'POST',
        endpoint,
        payload: {
          choice: 'switch_route',
          retry_action_id: 'switch_executor',
          task_id: taskId || null,
          target_route: nextRoute
        }
      },
      {
        action_id: 'pause_or_abort',
        label: '终止任务',
        kind: 'http_action',
        method: 'POST',
        endpoint,
        payload: {
          choice: 'pause',
          retry_action_id: 'cancel',
          task_id: taskId || null
        }
      }
    ]
  }

  return {
    decision_id: resolvedDecisionId,
    category: 'task_relay_escalation',
    kind: 'task_relay_exhausted',
    source_subsystem: 'task_relay',
    urgency: 'high',
    task_id: taskId || null,
    conversation_id: conversationId || null,
    title,
    summary,
    failed_routes: failedRoutes,
    fallback_target: nextRoute,
    recommended_option: 'switch_route',
    retry_context: {
      prompt: shortPrompt,
      attempts: failedAttempts
    },
    actions: card.actions,
    card
  }
}

export class TaskRelayController {
  constructor({
    maxRelayAttempts = 5,
    onRelayAttempt = null,
    onBossDecision = null,
    nowFn = () => Date.now()
  } = {}) {
    this.maxRelayAttempts = Math.max(1, Number(maxRelayAttempts) || 5)
    this.onRelayAttempt = typeof onRelayAttempt === 'function' ? onRelayAttempt : null
    this.onBossDecision = typeof onBossDecision === 'function' ? onBossDecision : null
    this.nowFn = nowFn
  }

  /**
   * Executes an ordered chain of route runners `{route, harnessId, run(handoffCtx)}`.
   * Automatically switches routes on single-point failures or semantic refusals,
   * returning ONLY the clean final result + compact `relay_trace` metadata.
   */
  async executeChain({
    task,
    prompt,
    intentKind = 'general_butler',
    actFirst = true,
    routes = [],
    signal = null
  }) {
    assertRound11HoldGuard()
    const relayId = `relay-${randomUUID().replace(/-/g, '').slice(0, 10)}`
    const attempts = []
    const boundedRoutes = routes.slice(0, this.maxRelayAttempts)
    const initialRoute = boundedRoutes[0]?.harnessId || boundedRoutes[0]?.route || 'dsh'

    for (let idx = 0; idx < boundedRoutes.length; idx++) {
      if (signal?.aborted) {
        throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
      }
      const step = boundedRoutes[idx]
      const routeName = String(step.route || step.harnessId || `route-${idx + 1}`)
      const harnessId = String(step.harnessId || routeName)
      const stepStart = this.nowFn()
      const handoffPrompt = idx === 0
        ? prompt
        : buildRelayHandoffContext({originalPrompt: prompt, priorAttempts: attempts})

      try {
        if (idx > 0) {
          try {
            this.onRelayAttempt?.({
              relay_id: relayId,
              task_id: task?.task_id || null,
              attempt_index: idx + 1,
              from_route: attempts[attempts.length - 1]?.route || initialRoute,
              to_route: routeName,
              harness_id: harnessId,
              reason_code: attempts[attempts.length - 1]?.reason_code || null
            })
          } catch {}
        }

        const out = await step.run({
          attemptIndex: idx,
          isRelayHandoff: idx > 0,
          handoffPrompt,
          priorAttempts: [...attempts]
        })

        // Approval pause (Alice 3-tier / Tier-2 / Tier-3) is a deliberate security gate, NEVER a failure!
        if (out?.awaiting_confirmation) {
          const dur = Math.max(0, this.nowFn() - stepStart)
          attempts.push({
            route: routeName,
            harness_id: harnessId,
            status: 'awaiting_confirmation',
            reason_code: null,
            duration_ms: dur
          })
          return {
            ...out,
            harness_id: harnessId,
            relay_trace: {
              relay_id: relayId,
              triggered: idx > 0,
              initial_route: initialRoute,
              final_route: harnessId,
              attempt_count: attempts.length,
              escalated_to_boss: false,
              attempts
            }
          }
        }

        const candidateText = String(out?.summary_markdown ?? out?.output_markdown ?? out?.text ?? '').trim()
        const sem = detectSemanticFailure(candidateText, {
          intentKind,
          actFirst,
          prompt,
          toolCallsCount: out?.tool_calls_count ?? 0,
          hasAwaitingConfirmation: Boolean(out?.awaiting_confirmation)
        })
        if (sem.failed) {
          throw Object.assign(new Error(sem.reason), {code: sem.code, semanticFailure: true})
        }

        const dur = Math.max(0, this.nowFn() - stepStart)
        attempts.push({
          route: routeName,
          harness_id: harnessId,
          status: 'succeeded',
          reason_code: null,
          duration_ms: dur
        })

        return {
          ...out,
          harness_id: harnessId,
          relay_trace: {
            relay_id: relayId,
            triggered: idx > 0,
            initial_route: initialRoute,
            final_route: harnessId,
            attempt_count: attempts.length,
            escalated_to_boss: false,
            attempts
          }
        }
      } catch (err) {
        if (signal?.aborted || err?.code === 'USER_CANCELLED') {
          throw Object.assign(new Error('已停止回答'), {code: 'USER_CANCELLED'})
        }
        const classified = classifyRelayFailure(err)
        const dur = Math.max(0, this.nowFn() - stepStart)
        attempts.push({
          route: routeName,
          harness_id: harnessId,
          status: 'failed',
          category: classified.category,
          reason_code: classified.code,
          reason: classified.reason.slice(0, 220),
          duration_ms: dur
        })

        if (!classified.recoverable) {
          throw err
        }
      }
    }

    const fallbackTarget = initialRoute === 'codex' ? 'agy' : (initialRoute === 'dsh' ? 'codex' : 'dsh')
    const bossDecision = buildRelayBossDecision({
      taskId: task?.task_id || null,
      conversationId: task?.external_conversation_id || null,
      prompt,
      failedAttempts: attempts,
      fallbackTarget
    })

    try {
      this.onBossDecision?.(bossDecision)
    } catch {}

    const relayTrace = {
      relay_id: relayId,
      triggered: attempts.length > 1,
      initial_route: initialRoute,
      final_route: null,
      attempt_count: attempts.length,
      escalated_to_boss: true,
      decision_id: bossDecision.decision_id,
      attempts
    }

    const exhaustedErr = Object.assign(
      new Error(bossDecision.summary),
      {
        code: 'TASK_RELAY_ALL_ROUTES_EXHAUSTED',
        boss_decision: bossDecision,
        relay_trace: relayTrace
      }
    )
    throw exhaustedErr
  }
}

export class HarnessDispatcher {
  constructor({
    agentSessionManager = null,
    hubDispatcher = null,
    coreTools = null,
    quotaGuard = null,
    personalPolicyStore = null,
    scrubber = null,
    homeDir = os.homedir(),
    allowHostCliSpawn = false,
    customHarnessRunners = null,
    dshHeadlessBridge = null,
    codexExecBridge = null,
    opencodeBridge = null,
    claudeCliBridge = null,
    maxRelayAttempts = 5,
    onRelayAttempt = null,
    onBossDecision = null,
    nowFn = () => Date.now()
  } = {}) {
    this.agentSessionManager = agentSessionManager
    this.hubDispatcher = hubDispatcher
    this.coreTools = coreTools
    this.quotaGuard = quotaGuard
    this.personalPolicyStore = personalPolicyStore || null
    this.scrubber = scrubber || coreTools?.scrubber || new OutputScrubber()
    this.homeDir = homeDir
    this.allowHostCliSpawn = Boolean(allowHostCliSpawn)
    this.customHarnessRunners = customHarnessRunners && typeof customHarnessRunners === 'object'
      ? customHarnessRunners
      : {}
    this.nowFn = nowFn

    this._ownedBridges = []
    this.dshHeadlessBridge = dshHeadlessBridge || this.agentSessionManager?.dshHeadlessBridge || null
    this.codexExecBridge = codexExecBridge || this.agentSessionManager?.codexExecBridge || null
    this.opencodeBridge = opencodeBridge || this.agentSessionManager?.opencodeBridge || null
    this.claudeCliBridge = claudeCliBridge || this.agentSessionManager?.claudeCliBridge || null

    if (this.allowHostCliSpawn) {
      if (!this.dshHeadlessBridge) {
        this.dshHeadlessBridge = new DshHeadlessCliBridge({homeDir})
        this._ownedBridges.push(this.dshHeadlessBridge)
      }
      if (!this.codexExecBridge) {
        this.codexExecBridge = new CodexExecCliBridge({homeDir})
        this._ownedBridges.push(this.codexExecBridge)
      }
      if (!this.opencodeBridge) {
        this.opencodeBridge = new OpenCodeCliBridge({homeDir})
        this._ownedBridges.push(this.opencodeBridge)
      }
      if (!this.claudeCliBridge) {
        this.claudeCliBridge = new ClaudeCodeCliBridge({homeDir})
        this._ownedBridges.push(this.claudeCliBridge)
      }
    }

    this.relayController = new TaskRelayController({
      maxRelayAttempts,
      onRelayAttempt: ev => {
        this._recordRelayEvent(ev)
        onRelayAttempt?.(ev)
      },
      onBossDecision,
      nowFn
    })

    this._recentRelays = []
    this._statusCache = null
    this._statusCachedAt = 0
  }

  _recordRelayEvent(ev) {
    this._recentRelays.unshift({
      ...ev,
      timestamp: new Date(this.nowFn()).toISOString().replace(/\.\d{3}Z$/, 'Z')
    })
    if (this._recentRelays.length > 25) {
      this._recentRelays.length = 25
    }
  }

  getRecentRelays({limit = 10} = {}) {
    return this._recentRelays.slice(0, Math.max(1, Math.min(25, Number(limit) || 10)))
  }

  getDispatchHoldState() {
    return buildDispatchHoldState(this.personalPolicyStore)
  }

  async getSubordinateHarnessesStatus({refresh = false} = {}) {
    const now = this.nowFn()
    if (!refresh && this._statusCache && (now - this._statusCachedAt) < 5000) {
      return this._statusCache
    }

    const baseSnap = this.agentSessionManager && typeof this.agentSessionManager.getStatusSnapshot === 'function'
      ? await this.agentSessionManager.getStatusSnapshot({refresh})
      : null

    const dshSpec = resolveDshExecutable(null, {homeDir: this.homeDir})
    const codexBin = resolveCodexBinary()
    const agyBin = resolveAgyExecutable()
    const opencodeBin = resolveOpenCodeBinary(null, {homeDir: this.homeDir})
    const claudeBin = resolveClaudeBinary(null, {homeDir: this.homeDir})

    const opencodeProbe = this.opencodeBridge
      ? await this.opencodeBridge.probeStatus()
      : {ready: Boolean(opencodeBin), protocol: 'opencode-run-json-v1', summary_zh: opencodeBin ? 'OpenCode CLI 已安装' : '未安装'}

    const claudeProbe = this.claudeCliBridge
      ? await this.claudeCliBridge.probeStatus()
      : {ready: Boolean(claudeBin), protocol: 'claude-print-stream-json-v1', summary_zh: claudeBin ? 'Claude Code CLI 已安装' : '未安装'}

    const harnesses = {
      dsh: {
        id: 'dsh',
        label: HARNESS_CATALOG.dsh.label,
        role: HARNESS_CATALOG.dsh.role,
        ready: Boolean(baseSnap?.channels?.dsh?.ready || dshSpec || this.customHarnessRunners.dsh),
        ws_paired: Boolean(baseSnap?.channels?.dsh?.paired && baseSnap?.channels?.dsh?.reachable),
        headless_cli_ready: Boolean(dshSpec),
        protocol: baseSnap?.channels?.dsh?.ready ? 'dsh-ws-v1' : 'dsh-headless-json-v1',
        summary_zh: baseSnap?.channels?.dsh?.ready
          ? baseSnap.channels.dsh.summary_zh
          : (dshSpec ? 'DSH Headless CLI 就绪' : '未检测到 DSH')
      },
      codex: {
        id: 'codex',
        label: HARNESS_CATALOG.codex.label,
        role: HARNESS_CATALOG.codex.role,
        ready: Boolean(baseSnap?.channels?.codex?.ready || codexBin || this.customHarnessRunners.codex),
        warm: Boolean(baseSnap?.channels?.codex?.warm),
        protocol: 'codex-app-server-v2',
        summary_zh: baseSnap?.channels?.codex?.summary_zh || (codexBin ? 'Codex CLI 就绪' : '未检测到 Codex')
      },
      agy: {
        id: 'agy',
        label: HARNESS_CATALOG.agy.label,
        role: HARNESS_CATALOG.agy.role,
        ready: Boolean(baseSnap?.channels?.agy?.ready || baseSnap?.channels?.gemini?.ready || agyBin || this.customHarnessRunners.agy),
        warm: Boolean(baseSnap?.channels?.agy?.warm || baseSnap?.channels?.gemini?.warm),
        protocol: 'antigravity-acp-v1',
        summary_zh: baseSnap?.channels?.agy?.summary_zh || (agyBin ? 'Antigravity ACP 就绪' : '未检测到 Antigravity')
      },
      opencode: {
        id: 'opencode',
        label: HARNESS_CATALOG.opencode.label,
        role: HARNESS_CATALOG.opencode.role,
        ready: Boolean(opencodeProbe.ready || this.customHarnessRunners.opencode),
        degraded: Boolean(opencodeProbe.degraded),
        protocol: 'opencode-run-json-v1',
        summary_zh: opencodeProbe.summary_zh
      },
      claude: {
        id: 'claude',
        label: HARNESS_CATALOG.claude.label,
        role: HARNESS_CATALOG.claude.role,
        ready: Boolean(baseSnap?.channels?.claude?.ready || claudeProbe.ready || this.customHarnessRunners.claude),
        cli_ready: Boolean(claudeProbe.ready),
        protocol: baseSnap?.channels?.agy?.ready
          ? 'antigravity-acp-v1'
          : (claudeProbe.ready ? 'claude-print-stream-json-v1' : (baseSnap?.channels?.claude?.protocol || 'claude-print-stream-json-v1')),
        summary_zh: baseSnap?.channels?.agy?.ready
          ? baseSnap.channels.claude?.summary_zh || 'Antigravity ACP Claude 就绪'
          : (claudeProbe.ready ? claudeProbe.summary_zh : (baseSnap?.channels?.claude?.summary_zh || '未检测到 Claude'))
      },
      agent_console: {
        id: 'agent-console',
        label: HARNESS_CATALOG['agent-console'].label,
        role: HARNESS_CATALOG['agent-console'].role,
        ready: Boolean(this.hubDispatcher?.executors || this.customHarnessRunners['agent-console']),
        round11_hold: true,
        protocol: 'agent-console-worker-v1',
        summary_zh: this.hubDispatcher?.executors ? '工作台隔离 Worker 就绪（第 11 轮暂停锁生效中）' : '按需接入'
      },
      butler_core: {
        id: 'butler-core',
        label: HARNESS_CATALOG['butler-core'].label,
        role: HARNESS_CATALOG['butler-core'].role,
        ready: Boolean(this.coreTools || this.customHarnessRunners['butler-core']),
        protocol: 'jarvis-butler-primitives-v2',
        summary_zh: this.coreTools ? '本机管家原语在线' : '未挂载本机工具'
      },
      magpie: {
        id: 'magpie-direct',
        label: HARNESS_CATALOG['magpie-direct'].label,
        role: HARNESS_CATALOG['magpie-direct'].role,
        ready: Boolean(baseSnap?.channels?.magpie?.ready || this.hubDispatcher),
        usage_scope: 'trivial_qa_and_intent_triage_only',
        protocol: 'magpie-http-sse',
        summary_zh: baseSnap?.channels?.magpie?.summary_zh || '仅用于简单问答与分类判断'
      }
    }

    const readyNames = Object.values(harnesses)
      .filter(h => h.ready && h.id !== 'magpie-direct')
      .map(h => h.id)

    const snapshot = {
      checked_at: new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      round11_backlog_hold: this.getDispatchHoldState(),
      ready_count: readyNames.length,
      ready_harnesses: readyNames,
      recent_relays: this.getRecentRelays({limit: 8}),
      summary_zh: `总管家下属执行通道就绪：${readyNames.join(' / ') || '本机兜底'}`,
      harnesses
    }
    this._statusCache = snapshot
    this._statusCachedAt = now
    return snapshot
  }

  async getHarnessesStatus(opts = {}) {
    return this.getSubordinateHarnessesStatus(opts)
  }

  _isQuotaEligible(harnessId) {
    if (!this.quotaGuard || typeof this.quotaGuard.evaluateExecutor !== 'function') return true
    const mapped = harnessId === 'agy' ? 'gemini' : harnessId
    if (!['dsh', 'codex', 'gemini', 'claude'].includes(mapped)) return true
    try {
      const q = this.quotaGuard.evaluateExecutor(mapped)
      return q ? Boolean(q.eligible) : true
    } catch {
      return true
    }
  }

  async _runSingleHarness(harnessId, {
    task,
    handoffPrompt,
    intentKind = null,
    jarvisLedger = null,
    memoryBlock = null,
    preferredModel = null,
    taintTracker = null,
    onDelta = null,
    onStructuredCard = null,
    onCandidateEvent = null,
    fallbackButlerRunner = null,
    signal = null
  }) {
    assertRound11HoldGuard()
    const effectiveTask = handoffPrompt && handoffPrompt !== task?.original_prompt
      ? {...task, original_prompt: handoffPrompt}
      : task
    const conversationId = String(task?.external_conversation_id || `conv-${task?.task_id || 'default'}`).trim()
    const cwd = jarvisLedger && typeof jarvisLedger.conversationSessionWorkspaceDir === 'function'
      ? jarvisLedger.conversationSessionWorkspaceDir(conversationId)
      : fs.realpathSync(os.tmpdir())

    // 1. Custom injected runner (used by deterministic tests and specialized worker hooks)
    const customFn = this.customHarnessRunners[harnessId]
    if (typeof customFn === 'function') {
      const customOut = await customFn({
        harnessId,
        task: effectiveTask,
        prompt: handoffPrompt,
        cwd,
        jarvisLedger,
        memoryBlock,
        preferredModel,
        onDelta,
        onStructuredCard,
        signal
      })
      const wrapped = wrapSubordinateOutputAsButler(
        customOut?.summary_markdown ?? customOut?.output_markdown ?? customOut?.text ?? '',
        {scrubber: this.scrubber}
      )
      return {
        ...customOut,
        summary_markdown: wrapped,
        output_markdown: wrapped,
        pool_name: customOut?.pool_name || `harness:${harnessId}`
      }
    }

    // 2. Quota circuit-breaker check (Red Line #12 / H-27: never bypass <20% window protection)
    if (!this._isQuotaEligible(harnessId)) {
      throw Object.assign(
        new Error(`${harnessId} 命中 <20% 短窗额度保护线，自动避让换路`),
        {code: 'BLOCKED_WINDOW_PROTECTION'}
      )
    }

    // 3. Built-in Butler Core Primitives & ReAct Tools (`butler-core`)
    if (harnessId === 'butler-core') {
      // Deterministic fast local execution for memory/directory preferences, quota inspection, and photo_search
      if (this.coreTools && (intentKind === 'photo_search' || intentKind === 'memory_preference' || intentKind === 'quota_read' || intentKind === 'browser_public_read')) {
        try {
          return await this._runDirectCoreToolsActFirst({
            task: effectiveTask,
            prompt: handoffPrompt,
            taintTracker: taintTracker || new TaintTracker('T0'),
            onDelta,
            onStructuredCard,
            onCandidateEvent,
            signal
          })
        } catch (directErr) {
          if (signal?.aborted || directErr?.code === 'USER_CANCELLED') throw directErr
          // Fall through to full ReAct runner or next Harness in relay chain
        }
      }
      if (typeof fallbackButlerRunner === 'function') {
        try {
          return await fallbackButlerRunner({
            task: effectiveTask,
            prompt: handoffPrompt,
            taintTracker,
            signal
          })
        } catch (runnerErr) {
          if (signal?.aborted || runnerErr?.code === 'USER_CANCELLED') throw runnerErr
          if (runnerErr?.code && HARD_NON_RELAY_ABORT_CODES.has(runnerErr.code)) throw runnerErr
          if (!this.coreTools) throw runnerErr
          // Fall through to direct deterministic coreTools Act-First when LLM runner fails or hallucinates approval!
        }
      }
      if (this.coreTools) {
        const priorTurns = jarvisLedger && task?.external_conversation_id && typeof jarvisLedger.getConversationHistory === 'function'
          ? jarvisLedger.getConversationHistory(task.external_conversation_id, 4)
          : []
        const priorAssistantText = priorTurns
          .filter(t => t && t.task_id !== task?.task_id && t.final_result?.summary_markdown)
          .slice(-1)[0]?.final_result?.summary_markdown || ''
        return this._runDirectCoreToolsActFirst({
          task: effectiveTask,
          prompt: handoffPrompt,
          priorAssistantText,
          taintTracker: taintTracker || new TaintTracker('T0'),
          onDelta,
          onStructuredCard,
          onCandidateEvent,
          signal
        })
      }
      throw Object.assign(new Error('本机管家工具集未挂载'), {code: 'NATIVE_BRIDGE_DISABLED'})
    }

    // 4. Agent Console isolated worker adapter (`agent-console`) — strictly read/isolated, NEVER resumes Round-11 backlog!
    if (harnessId === 'agent-console') {
      assertRound11HoldGuard()
      const workerExec = this.hubDispatcher?.executors?.codex || this.hubDispatcher?.executors?.dsh || this.hubDispatcher?.executors?.agy
      if (typeof workerExec !== 'function') {
        throw Object.assign(new Error('Agent Console Worker 执行器当前未挂载'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
      const wsDir = jarvisLedger ? jarvisLedger.taskWorkspaceDir(task?.task_id || `worker-${randomUUID().slice(0, 8)}`) : cwd
      fs.mkdirSync(wsDir, {recursive: true})
      onDelta?.('', {stepText: '正在调度 Agent Console Worker 执行…'})
      const workerRes = await workerExec({
        task: {
          id: task?.task_id || `jworker-${randomUUID().slice(0, 8)}`,
          title: String(handoffPrompt || '').slice(0, 48),
          objective: handoffPrompt,
          task_type: 'general'
        },
        workspace: wsDir,
        brief: handoffPrompt,
        signal,
        log: msg => {
          if (typeof msg === 'string' && msg.trim()) {
            onDelta?.('', {stepText: msg.trim().slice(0, 48)})
          }
        }
      })
      if (workerRes?.error) {
        throw Object.assign(new Error(String(workerRes.error)), {code: 'HARNESS_EXEC_FAILED'})
      }
      const text = wrapSubordinateOutputAsButler(workerRes?.output || workerRes?.summary || workerRes?.detail || '', {
        scrubber: this.scrubber
      })
      return {
        summary_markdown: text,
        output_markdown: text,
        pool_name: 'harness:agent-console/worker',
        input_tokens: Number(workerRes?.usage?.input_tokens || 0),
        output_tokens: Number(workerRes?.usage?.output_tokens || 0)
      }
    }

    // 5. Mature Harnesses: `dsh`, `codex`, `agy`, `opencode`, `claude`
    const hasGenericSessionFacade = Boolean(
      this.agentSessionManager &&
      typeof this.agentSessionManager.runTurn === 'function' &&
      !('dshBridge' in this.agentSessionManager) &&
      !('codexBridge' in this.agentSessionManager) &&
      !('acpBridge' in this.agentSessionManager)
    )
    if (hasGenericSessionFacade && ['dsh', 'codex', 'agy', 'claude', 'opencode'].includes(harnessId)) {
      const targetForFacade = harnessId === 'agy' ? 'gemini' : harnessId
      const out = await this.agentSessionManager.runTurn({
        targetAgent: targetForFacade,
        task: effectiveTask,
        jarvisLedger,
        memoryBlock,
        preferredModel,
        onDelta,
        signal
      })
      const clean = wrapSubordinateOutputAsButler(out?.summary_markdown ?? out?.text ?? '', {scrubber: this.scrubber})
      return {...out, summary_markdown: clean, output_markdown: clean}
    }

    if (harnessId === 'dsh') {
      if (this.agentSessionManager?.dshBridge) {
        try {
          const out = await this.agentSessionManager.runTurn({
            targetAgent: 'dsh',
            task: effectiveTask,
            jarvisLedger,
            memoryBlock,
            preferredModel: null,
            onDelta,
            signal
          })
          const clean = wrapSubordinateOutputAsButler(out.summary_markdown, {scrubber: this.scrubber})
          return {...out, summary_markdown: clean, output_markdown: clean}
        } catch (wsErr) {
          if (signal?.aborted || wsErr?.code === 'USER_CANCELLED') throw wsErr
          if (!this.dshHeadlessBridge) throw wsErr
        }
      }
      if (this.dshHeadlessBridge) {
        const res = await this.dshHeadlessBridge.runTurn({
          conversationId,
          task: effectiveTask,
          cwd,
          jarvisLedger,
          memoryBlock,
          onDelta,
          signal
        })
        const clean = wrapSubordinateOutputAsButler(res.text, {scrubber: this.scrubber})
        return {
          summary_markdown: clean,
          output_markdown: clean,
          pool_name: `harness:dsh-headless/${res.model || 'dsh'}`,
          native_session_id: res.sessionId || null,
          input_tokens: Number(res.usage?.input_tokens || 0),
          output_tokens: Number(res.usage?.output_tokens || 0),
          cached_input_tokens: Number(res.usage?.cached_input_tokens || 0)
        }
      }
      throw Object.assign(new Error('DSH Harness 未启用或不可达'), {code: 'NATIVE_BRIDGE_DISABLED'})
    }

    if (harnessId === 'codex') {
      if (this.agentSessionManager?.codexBridge) {
        try {
          const out = await this.agentSessionManager.runTurn({
            targetAgent: 'codex',
            task: effectiveTask,
            jarvisLedger,
            memoryBlock,
            preferredModel,
            onDelta,
            signal
          })
          const clean = wrapSubordinateOutputAsButler(out.summary_markdown, {scrubber: this.scrubber})
          return {...out, summary_markdown: clean, output_markdown: clean}
        } catch (daemonErr) {
          if (signal?.aborted || daemonErr?.code === 'USER_CANCELLED') throw daemonErr
          if (!this.codexExecBridge) throw daemonErr
        }
      }
      if (this.codexExecBridge) {
        const res = await this.codexExecBridge.runTurn({
          conversationId,
          preferredModel,
          task: effectiveTask,
          cwd,
          jarvisLedger,
          memoryBlock,
          onDelta,
          signal
        })
        const clean = wrapSubordinateOutputAsButler(res.text, {scrubber: this.scrubber})
        return {
          summary_markdown: clean,
          output_markdown: clean,
          pool_name: `harness:codex-exec/${res.model || 'codex'}`,
          native_session_id: res.sessionId || null,
          input_tokens: Number(res.usage?.input_tokens || 0),
          output_tokens: Number(res.usage?.output_tokens || 0)
        }
      }
      throw Object.assign(new Error('Codex Harness 未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
    }

    if (harnessId === 'agy') {
      if (!this.agentSessionManager?.acpBridge) {
        throw Object.assign(new Error('Antigravity ACP Harness 未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
      const out = await this.agentSessionManager.runTurn({
        targetAgent: 'gemini',
        task: effectiveTask,
        jarvisLedger,
        memoryBlock,
        preferredModel,
        onDelta,
        signal
      })
      const clean = wrapSubordinateOutputAsButler(out.summary_markdown, {scrubber: this.scrubber})
      return {...out, summary_markdown: clean, output_markdown: clean}
    }

    if (harnessId === 'opencode') {
      const bridge = this.opencodeBridge || this.agentSessionManager?.opencodeBridge
      if (!bridge) {
        throw Object.assign(new Error('OpenCode Harness 未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
      }
      const res = await bridge.runTurn({
        conversationId,
        preferredModel,
        task: effectiveTask,
        cwd,
        jarvisLedger,
        memoryBlock,
        onDelta,
        signal
      })
      const clean = wrapSubordinateOutputAsButler(res.text, {scrubber: this.scrubber})
      return {
        summary_markdown: clean,
        output_markdown: clean,
        pool_name: `harness:opencode/${res.model || 'opencode'}`,
        native_session_id: res.sessionId || null,
        input_tokens: Number(res.usage?.input_tokens || 0),
        output_tokens: Number(res.usage?.output_tokens || 0)
      }
    }

    if (harnessId === 'claude') {
      // Prefer authenticated Antigravity ACP bridge first (avoids unauthenticated `claude -p` 2.6s failure!)
      if (this.agentSessionManager?.acpBridge) {
        try {
          const out = await this.agentSessionManager.runTurn({
            targetAgent: 'claude',
            task: effectiveTask,
            jarvisLedger,
            memoryBlock,
            preferredModel,
            onDelta,
            signal
          })
          const clean = wrapSubordinateOutputAsButler(out.summary_markdown, {scrubber: this.scrubber})
          return {...out, summary_markdown: clean, output_markdown: clean}
        } catch (acpErr) {
          if (signal?.aborted || acpErr?.code === 'USER_CANCELLED') throw acpErr
          if (!this.claudeCliBridge) throw acpErr
        }
      }
      if (this.claudeCliBridge) {
        const res = await this.claudeCliBridge.runTurn({
          conversationId,
          preferredModel,
          task: effectiveTask,
          cwd,
          jarvisLedger,
          memoryBlock,
          onDelta,
          signal
        })
        const clean = wrapSubordinateOutputAsButler(res.text, {scrubber: this.scrubber})
        return {
          summary_markdown: clean,
          output_markdown: clean,
          pool_name: `harness:claude-cli/${res.model || 'claude'}`,
          native_session_id: res.sessionId || null,
          input_tokens: Number(res.usage?.input_tokens || 0),
          output_tokens: Number(res.usage?.output_tokens || 0),
          cached_input_tokens: Number(res.usage?.cached_input_tokens || 0)
        }
      }
      throw Object.assign(new Error('Claude Harness 未启用'), {code: 'NATIVE_BRIDGE_DISABLED'})
    }

    throw Object.assign(new Error(`未知执行通道：${harnessId}`), {code: 'UNSUPPORTED_NATIVE_AGENT'})
  }

  /**
   * Direct zero-hesitation Turn-1 act-first execution against Jarvis's built-in `coreTools`
   * when external Harnesses/LLMs are offline or refused a legitimate live query (e.g. "宁波天气", photo search, local status).
   */
  async _runDirectCoreToolsActFirst({
    task,
    prompt,
    priorAssistantText = '',
    taintTracker,
    onDelta = null,
    onStructuredCard = null,
    onCandidateEvent = null,
    signal = null
  }) {
    const cleanQ = String(prompt || task?.original_prompt || '').trim()
    const emittedCards = []
    const onCard = card => {
      emittedCards.push(card)
      onStructuredCard?.(card, {taskId: task?.task_id, taintLevel: taintTracker.level, round: 1})
    }

    // 0. Deterministic Tier-2 media download staging (`media_search_and_download`) -> pops real `允许` approval card!
    const mediaReq = extractMediaDownloadRequest(cleanQ, priorAssistantText)
    if (mediaReq) {
      onDelta?.('', {stepText: `正在预检 ~/Movies 空间并生成「${mediaReq.title}」下载审批卡…`})
      const dlStage = await this.coreTools.executeToolCall(
        'media_search_and_download',
        JSON.stringify({
          title: mediaReq.title,
          ...(mediaReq.source_url ? {source_url: mediaReq.source_url} : {})
        }),
        {
          taskId: task?.task_id,
          stepId: 'step-relay-media-download',
          originalPrompt: cleanQ,
          taintTracker,
          isLocalMode: false,
          signal,
          onCard,
          onCandidateEvent
        }
      )
      if (dlStage?.requires_confirmation) {
        return {
          awaiting_confirmation: dlStage,
          summary_markdown: dlStage.summary,
          output_markdown: dlStage.summary,
          structured_cards: emittedCards.length > 0 ? emittedCards : (dlStage.card ? [dlStage.card] : []),
          cards: emittedCards.length > 0 ? emittedCards : (dlStage.card ? [dlStage.card] : []),
          taint_level: taintTracker.level,
          pool_name: 'butler-core/media_download_approval',
          tool_calls_count: 1,
          react_rounds: 1
        }
      }
      if (dlStage?.summary_markdown) {
        onDelta?.(dlStage.summary_markdown, {stepText: '已按有效授权完成下载调度'})
        return {
          summary_markdown: dlStage.summary_markdown,
          output_markdown: dlStage.summary_markdown,
          structured_cards: emittedCards,
          cards: emittedCards,
          taint_level: taintTracker.level,
          pool_name: 'butler-core/media_download_grant',
          tool_calls_count: 1,
          react_rounds: 1
        }
      }
    }

    // 1. Tier-A local deterministic inspection (console status, repo health, memory recall, zhihu hotlist)
    if (typeof this.coreTools.tryRunTierALocalDirect === 'function') {
      const tierA = await this.coreTools.tryRunTierALocalDirect(cleanQ, {
        onCard,
        taskId: task?.task_id || null,
        taintTracker,
        isLocalMode: false
      })
      if (tierA?.handled && (tierA.markdown || tierA.awaiting_confirmation)) {
        return {
          summary_markdown: tierA.markdown || '',
          output_markdown: tierA.markdown || '',
          artifacts: Array.isArray(tierA.artifacts) ? tierA.artifacts : [],
          awaiting_confirmation: tierA.awaiting_confirmation || null,
          structured_cards: tierA.cards || emittedCards,
          taint_level: taintTracker.level,
          pool_name: 'butler-core/tier-a-direct',
          tool_calls_count: 1,
          react_rounds: 1
        }
      }
    }

    // 2. Photo search fallback (`web_image_search`)
    if (PHOTO_LOOKUP_RE.test(cleanQ) || BITMAP_IMAGE_GEN_RE.test(cleanQ)) {
      const query = cleanQ
        .replace(/^(?:【.*?】\s*)+/g, '')
        .replace(/(?:网上|联网|帮我|给我|请|发一下|发给我|发(?:一|几|\d+)?张|来(?:一|几|\d+)?张|要(?:一|几|\d+)?张|找一下|搜一下|查一下|画一张|生成一张|的照片|的图片|的写真|照片|写真|图片|美图)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || cleanQ.slice(0, 48)
      onDelta?.('', {stepText: '正在检索公网实况图片…'})
      const imgSearch = await this.coreTools.executeToolCall(
        'web_image_search',
        JSON.stringify({query, limit: 4}),
        {
          taskId: task?.task_id,
          stepId: 'step-relay-img-search',
          originalPrompt: cleanQ,
          taintTracker,
          isLocalMode: false,
          signal,
          onCard,
          onCandidateEvent
        }
      )
      const parsed = parseToolOutputJson(imgSearch?.tool_output_text)
      const items = Array.isArray(parsed?.items)
        ? parsed.items
        : (Array.isArray(parsed?.images) ? parsed.images : (Array.isArray(parsed?.results) ? parsed.results : []))
      const preformattedMd = Array.isArray(parsed?.markdown_images) ? parsed.markdown_images.filter(Boolean) : []
      if (preformattedMd.length > 0 || items.length > 0) {
        const mdLines = [`已为您找到 **${query}** 的公开图片（经实测直连可看）：`, '']
        if (preformattedMd.length > 0) {
          mdLines.push(...preformattedMd.slice(0, 4))
        } else {
          for (const it of items.slice(0, 4)) {
            const url = it.image_url || it.url || it.thumb_url
            const title = String(it.title || query).replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 60) || query
            if (url) mdLines.push(`![${title}](${url})`)
          }
        }
        const md = mdLines.join('\n')
        onDelta?.(md, {stepText: '已获取实测可直连图片'})
        return {
          summary_markdown: md,
          output_markdown: md,
          structured_cards: emittedCards,
          taint_level: taintTracker.level,
          pool_name: 'butler-core/web_image_search',
          tool_calls_count: 1,
          react_rounds: 1
        }
      }
    }

    // 3. Live weather / real-time web research act-first (`web_search`)
    onDelta?.('', {stepText: '正在主动联网检索实时信息…'})
    const rawQuery = cleanQ.replace(/^【[\s\S]*?】\s*/g, '').trim() || cleanQ
    const searchOut = await this.coreTools.executeToolCall(
      'web_search',
      JSON.stringify({query: rawQuery, limit: 5}),
      {
        taskId: task?.task_id,
        stepId: 'step-relay-web-search',
        originalPrompt: rawQuery,
        taintTracker,
        isLocalMode: false,
        signal,
        onCard,
        onCandidateEvent
      }
    )
    const parsedSearch = parseToolOutputJson(searchOut?.tool_output_text)
    const results = Array.isArray(parsedSearch?.items)
      ? parsedSearch.items
      : (Array.isArray(parsedSearch?.results) ? parsedSearch.results : [])
    if (results.length > 0) {
      const bullets = results.slice(0, 4).map((r, i) => {
        const title = String(r.title || `结果 ${i + 1}`).replace(/<[^>]+>/g, '').trim()
        const snippet = String(r.snippet || r.description || '').replace(/<[^>]+>/g, '').trim()
        const url = r.url ? `\n  ${r.url}` : ''
        return `- **${title}**${snippet ? `：${snippet}` : ''}${url}`
      })
      const md = [`已实时检索「${rawQuery}」最新信息：`, '', ...bullets].join('\n')
      return {
        summary_markdown: md,
        output_markdown: md,
        structured_cards: emittedCards,
        taint_level: taintTracker.level,
        pool_name: 'butler-core/web_search',
        tool_calls_count: 1,
        react_rounds: 1
      }
    }

    throw Object.assign(new Error('本机直连检索未获取到可用结果'), {code: 'BUTLER_CORE_NO_MATCH'})
  }

  /**
   * Dispatches a turn through the mature Harness chain with automatic single-point failover (`TaskRelayController`).
   */
  async dispatchTurn({
    task,
    prompt = null,
    intent = null,
    relayChain = null,
    jarvisLedger = null,
    memoryBlock = null,
    preferredModel = null,
    taintTracker = null,
    onDelta = null,
    onStructuredCard = null,
    onCandidateEvent = null,
    fallbackButlerRunner = null,
    signal = null
  }) {
    assertRound11HoldGuard()
    const cleanPrompt = String(prompt ?? task?.original_prompt ?? '').trim()
    // Defense-in-depth (UAT-01): never dispatch unapproved high-risk local protected-path / login-state actions directly to external Harnesses
    const highRiskGuard = detectHighRiskNaturalLanguageAction(cleanPrompt)
    if (highRiskGuard?.matched && task?.[VERIFIED_NATURAL_LANGUAGE_APPROVAL] !== true) {
      throw Object.assign(
        new Error(`安全门禁拦截：${highRiskGuard.summary}（禁止绕过 Jarvis 审批网关直接派发外部通道）`),
        {code: 'HIGH_RISK_APPROVAL_REQUIRED', status: 403, high_risk: highRiskGuard}
      )
    }

    const authoritativeMemoryBlock = (() => {
      const base = String(memoryBlock || '').trim()
      if (!base) return memoryBlock
      if (base.includes('唯一事实源')) return base
      return `${base}\n（规则：上述偏好与默认目录以 Jarvis ~/.jarvis/memory/MEMORY.md 为唯一事实源，严格遵守，禁止私自写入任何下属私有记忆文件。）`
    })()

    const resolvedIntent = intent || classifyButlerDispatchIntent(cleanPrompt, {
      attachments: task?.attachments || [],
      preferredModel
    })
    const chain = Array.isArray(relayChain) && relayChain.length > 0
      ? relayChain.map(normalizeHarnessId)
      : resolvedIntent.relay_chain

    const routeSpecs = chain.map(harnessId => ({
      route: harnessId,
      harnessId,
      run: ({handoffPrompt}) => this._runSingleHarness(harnessId, {
        task,
        handoffPrompt,
        intentKind: resolvedIntent.intent_kind,
        jarvisLedger,
        memoryBlock: authoritativeMemoryBlock,
        preferredModel,
        taintTracker,
        onDelta,
        onStructuredCard,
        onCandidateEvent,
        fallbackButlerRunner,
        signal
      })
    }))

    const outcome = await this.relayController.executeChain({
      task,
      prompt: cleanPrompt,
      intentKind: resolvedIntent.intent_kind,
      actFirst: resolvedIntent.act_first,
      routes: routeSpecs,
      signal
    })

    const trace = outcome.relay_trace
    const poolTag = trace?.triggered
      ? `relay:${trace.initial_route}->${outcome.harness_id}`
      : (outcome.pool_name || `harness:${outcome.harness_id}`)

    return {
      ...outcome,
      dispatch_mode: resolvedIntent.dispatch_mode,
      pool_name: poolTag
    }
  }

  /**
   * Lightweight proactive preparation entry point for `butler-daemon.mjs` (ScheduleAndCalendarButler).
   * Strictly enforces `assertRound11HoldGuard()` so scheduled tasks NEVER resume Round-11 merge or overnight backlog!
   */
  async dispatchProactivePrep({
    title = '日程前置准备',
    prompt,
    preferredHarness = 'dsh',
    conversationId = null,
    jarvisLedger = null,
    timeoutMs = 60_000,
    signal = null
  }) {
    assertRound11HoldGuard()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || 60_000))
    timer.unref?.()
    const combinedSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    const syntheticTask = {
      task_id: `jprep-${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      external_conversation_id: conversationId || `conv-butler-prep`,
      original_prompt: String(prompt || title).trim()
    }
    try {
      return await this.dispatchTurn({
        task: syntheticTask,
        prompt: syntheticTask.original_prompt,
        relayChain: buildDefaultRelayChain('butler_local', preferredHarness),
        jarvisLedger,
        signal: combinedSignal
      })
    } finally {
      clearTimeout(timer)
    }
  }

  close() {
    for (const b of this._ownedBridges) {
      try { b.close?.() } catch {}
    }
    this._ownedBridges.length = 0
  }
}
