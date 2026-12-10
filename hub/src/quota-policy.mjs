import fs from 'node:fs'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {root as defaultRoot,fail,now,privateJson} from './config.mjs'
import {agyModels} from './adapters/agy.mjs'
import {DEFAULT_WATCHDOG_THRESHOLDS} from './task-watchdog.mjs'
import {DEFAULT_ANOMALY_DIGEST_POLICY} from './anomaly-digest.mjs'
import {DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY} from './anomaly-digest-consumer.mjs'
import {DEFAULT_JARVIS_MEMORY_POLICY} from './jarvis/memory.mjs'
import {DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY} from './jarvis/memory-candidates.mjs'
import {DEFAULT_JARVIS_TELEMETRY_POLICY} from './jarvis/telemetry.mjs'

export const defaultPolicy={
  tierGroups:[
    {id:'paid',label:'付费会员'},{id:'free',label:'免费'},{id:'trial',label:'体验试用'},
    {id:'cash',label:'现金余额'},{id:'unknown',label:'未知失效'}
  ],
  hiddenProviders:['antigravity-plugin'],
  retiredProviders:['agnes','agnes-code','doubao-work','zcode','zed','joycode'],
  disabledRoutingProviders:['agnes-code','doubao-work','intern-inkstone','qoder','zcode','zed',
    'cloudflare-workers-ai','cloudflare-workers-ai-2'],
  cashProviders:['deepseek','qwen-cn','siliconflow','maas-api-cn-huabei-1-xf-yun','qnaigc','google','amd-token-lab','cloudbase','cloudflare-workers-ai-2'],
  paidOrder:{
    antigravityUltra:{
      rank:0,
      label:'Google AI Ultra(20x)',
      accounts:[...new Set([
        ...(process.env.AGENT_CONSOLE_AGY_ULTRA_ACCOUNT ? process.env.AGENT_CONSOLE_AGY_ULTRA_ACCOUNT.split(',').map(s=>s.trim()) : []),
        ...(/ultra/i.test(process.env.AGENT_CONSOLE_AGY_PLAN || '') && process.env.AGENT_CONSOLE_AGY_ACCOUNT ? [process.env.AGENT_CONSOLE_AGY_ACCOUNT.trim()] : [])
      ].filter(Boolean))]
    },
    antigravityPro:{rank:1,label:'Google AI Pro'},
    codexPlus:{rank:2,label:'ChatGPT Plus',proLabel:'ChatGPT Pro',businessLabel:'ChatGPT Business'},
    codexPool:{rank:3,label:'ChatGPT Plus · 共享池'}
  },
  freeRank:{
    workbuddy:0,'workbuddy-ai':0,'minimax-code':1,raccoon:2,codex:3,grok:4,'cloudflare-workers-ai':5,
    zhipu:6,'zhipu-2':6,'mimo-app':7,'opencode-zen-free':7,'our-free-model':7,qoder:8
  },
  trialRank:{codearts:0,atomcode:1,'aws-quick':2,'intern-inkstone':3},
  freeModels:{
    codearts:['deepseek-v4.1-flash-1017','glm-5.3','glm-5.3-flash','kimi-k3','kimi-k3.1-pro'],
    raccoon:['sn-deepseek-v4-1-flash-1017','sn-glm-5-3','sn-glm-5-3-flash','sn-kimi-k3-1-pro'],
    workbuddy:['deepseek-v4.1-flash','deepseek-v4-pro','glm-5.3','glm-5.3-flash','kimi-k3.1-pro'],
    'minimax-code':['MiniMax-M3.1-Flash','MiniMax-M3'],
    'aws-quick':['fast','smart','advanced'],
    atomcode:['glm5.3-flash','qwen3.8-27b'],
    'our-free-model':['deepseek-v4.1-flash-free','mimo-v2.6-flash-free'],
    'opencode-zen-free':['mimo-v2.6-flash-free','step-5-preview-free'],
    zhipu:['glm-4.7-flash'],
    'zhipu-2':['glm-5.3-flash','glm-4.7-flash']
  },
  roleModels:{
    codex:[
      {provider:'auto',model:'gpt-6.2-sol',kind:'auto-group',token_limit:600000,cost_limit_usd:2}
    ],
    dot:[
      {provider:'auto',model:'gpt-6.2-sol',kind:'dot-local'}
    ],
    gemini:[
      {provider:'antigravity',model:'gemini-4-neon-high',kind:'agy',tier:1},
      {provider:'antigravity',model:'gemini-4-hydrogen-high',kind:'agy',tier:2},
      {provider:'antigravity',model:'gemini-4-neon-xhigh',kind:'agy',upgrade:true,tier:0},
    ],
    claude:[
      {provider:'antigravity',model:'claude-sonnet-5-5-high',kind:'agy',tier:1},
      {provider:'antigravity',model:'claude-opus-5-5-high',kind:'agy',upgrade:true,tier:0}
    ]
  },
  thresholds:{
    shortWindowStopPct:20,
    upgradeMinPct:50,
    balanceSingleRunMaxUsd:2,
    balanceConfirmBelowUsd:5
  },
  poolConcurrency:{
    antigravity:3,
    codex:3,
    dsh:3,
    grok:3
  },
  autoSweep:{
    enabled:false,
    freeRunTokenLimit:600000,
    dailyTokenCap:3000000
  },
  dshRunBudget:{
    token_limit:600000,
    max_request_bytes:768*1024
  },
  dshAutoFallback:{
    provider:'auto',
    model:'deepseek-v4.1-flash',
    cost_limit_usd:2
  },
  // Membership / periodic quota mode by default: settle runs directly without blocking in 待对账
  reconcileRemoteUsage:false,
  // Automatically merge approved task worktrees, build/package deliverables (.apk/.app.zip/dist.zip), replace local .app, and git push
  autoReleaseOnApprove:true,
  // Antigravity (agy) dispatch gate. 'magpie' (default): require Magpie-synced
  // verified quota windows before dispatch. 'local': trust the local agy CLI
  // health check instead (for when the Magpie quota feed carries no
  // Antigravity account data). 'magpie-fallback-local': prefer verified Magpie
  // windows and fall back to a healthy local CLI when the snapshot is missing
  // or unverified; WINDOW_PROTECTION remains a hard stop.
  agyGate:{mode:'magpie'},
  // Codex dispatch gate. 'magpie' (default): require a verified synchronized
  // Magpie quota row. 'local': use the Mac local Codex CLI check for the
  // auto-group quota gate. 'magpie-fallback-local': prefer verified Magpie
  // windows and fall back to a healthy Mac local Codex CLI when the snapshot
  // is missing or unverified; WINDOW_PROTECTION remains a hard stop.
  codexGate:{mode:'magpie'},
  // Definition of Ready （就绪线）: enforce=true 时，派发前校验任务书必填项
  // （目标说明 description / 验收标准 acceptance_criteria / 执行人 assignee），
  // 缺项拦截派发并落「就绪线拦截」事件。单任务可用 spec.require_ready=true
  // 单独开启，不受全局开关影响。默认关，保持既有派发行为不变。
  readiness:{enforce:false},
  // 执行器断路器：失败分类（task_failures 表）始终只记录不拦截；
  // 断路器本体默认关，enabled=true 后才计数与拦截——同一执行池连续
  // infra/auth 类失败达 threshold 次即熔断，cooldownSeconds 后半开试探。
  breaker:{enabled:false,threshold:3,cooldownSeconds:300},
  // 自动化总闸：三路独立开关，默认全开（=既有行为）。任一关闭只停对应
  // 的自动化动作，人工操作（手动派发/验收/发布）不受影响；自动验收与
  // 自动发布被拦时落「自动化总闸拦截」事件说明，不静默。
  // dispatch=false 停 drainQueue 自动派发；autoApprove=false 停流水线
  // 自动验收；autoPublish=false 停验收通过后的自动发布（合入+推送）。
  automation:{dispatch:true,autoApprove:true,autoPublish:true},
  // 死信队列：默认关。enabled=true 后，任务连续失败达 threshold 次移入
  // 死信（dead_lettered_at 标记 + 退出派发队列），经人工重投才恢复派发。
  deadLetter:{enabled:false,threshold:5},
  // 公平排队：默认关。enabled=true 后 drainQueue 按来源（父任务）轮转取单，
  // 避免单个扇出批次占满并发池饿死其他任务；关闭时保持既有 FIFO 顺序。
  fairQueue:{enabled:false},
  // 本机 Codex (dot) 隔离执行开关：isolated=true 时剥离宿主 ~/.codex 全局配置与 Hub 管理令牌注入（开源公开实例推荐开启）。
  dot:{isolated:false},
  // 卡死任务看门狗阈值（只读检测与标记，绝不自动删除或重跑有副作用任务）
  watchdog:{...DEFAULT_WATCHDOG_THRESHOLDS},
  // 异常主动闭环（只报变化）去重、积压老化分桶与定时主动推送策略（默认关闭，不自动删单/改态/重跑）
  anomalyDigest:{
    stallTierMultipliers:[...DEFAULT_ANOMALY_DIGEST_POLICY.stallTierMultipliers],
    backlogAging:{...DEFAULT_ANOMALY_DIGEST_POLICY.backlogAging},
    maxRunHistory:DEFAULT_ANOMALY_DIGEST_POLICY.maxRunHistory,
    notify:{...DEFAULT_ANOMALY_DIGEST_NOTIFY_POLICY}
  },
  // Jarvis 统一记忆/上下文层（本地优先 SQLite、仅显式写入、默认保守预算化注入、可开关关闭）
  jarvisMemory:{
    injectionEnabled:DEFAULT_JARVIS_MEMORY_POLICY.injectionEnabled,
    maxInjectBytes:DEFAULT_JARVIS_MEMORY_POLICY.maxInjectBytes,
    maxInjectItems:DEFAULT_JARVIS_MEMORY_POLICY.maxInjectItems,
    maxSingleMemoryBytes:DEFAULT_JARVIS_MEMORY_POLICY.maxSingleMemoryBytes,
    defaultScopes:[...DEFAULT_JARVIS_MEMORY_POLICY.defaultScopes],
    includeStandingPreferences:DEFAULT_JARVIS_MEMORY_POLICY.includeStandingPreferences
  },
  // Jarvis 候选记忆确认队列（仅显式提议、未确认零召回/零注入、默认 ≤7 天保留期与数量上限、可关断且关断零副作用）
  jarvisMemoryCandidates:{
    enabled:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.enabled,
    retentionDays:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.retentionDays,
    maxPending:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.maxPending,
    maxPendingPerScope:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.maxPendingPerScope,
    duplicateThreshold:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.duplicateThreshold,
    conflictThreshold:DEFAULT_JARVIS_MEMORY_CANDIDATES_POLICY.conflictThreshold
  },
  // Jarvis 回合遥测（本地 SQLite、严禁明文/密钥落库、默认开启且可关闭、保留期与行数上限防膨胀）
  jarvisTelemetry:{
    enabled:DEFAULT_JARVIS_TELEMETRY_POLICY.enabled,
    retentionDays:DEFAULT_JARVIS_TELEMETRY_POLICY.retentionDays,
    maxRows:DEFAULT_JARVIS_TELEMETRY_POLICY.maxRows,
    secretPolicy:DEFAULT_JARVIS_TELEMETRY_POLICY.secretPolicy,
    pruneIntervalWrites:DEFAULT_JARVIS_TELEMETRY_POLICY.pruneIntervalWrites
  }
}

function isPlain(v) {
  return Boolean(v && typeof v==='object' && !Array.isArray(v))
}

export function mergePolicy(base,override) {
  if(!isPlain(override)) return structuredClone(base)
  const out=structuredClone(base)
  for(const [k,v] of Object.entries(override)) {
    if(v===undefined) continue
    if(isPlain(v) && isPlain(out[k])) out[k]=mergePolicy(out[k],v)
    else out[k]=structuredClone(v)
  }
  return out
}

const cache=new Map()

export function policyFile(hubRoot=defaultRoot) {
  return path.join(hubRoot,'data','quota-policy.json')
}

export function loadQuotaPolicy(hubRoot=defaultRoot,cfg={}) {
  const key=hubRoot, hit=cache.get(key)
  const nowMs=Date.now()
  if(hit && hit.inlineRef===cfg?.quotaPolicy && hit.anomalyRef===cfg?.anomalyDigest && hit.jarvisMemoryRef===cfg?.jarvisMemory && hit.jarvisMemoryCandidatesRef===cfg?.jarvisMemoryCandidates && hit.jarvisTelemetryRef===cfg?.jarvisTelemetry && nowMs-hit.checkedAt<250) return hit.policy
  const file=policyFile(hubRoot), cfgFile=path.join(hubRoot,'config.json')
  let mtime=0, cfgMtime=0
  try {mtime=fs.statSync(file).mtimeMs} catch {}
  try {cfgMtime=fs.statSync(cfgFile).mtimeMs} catch {}
  const inlineKey=(cfg?.quotaPolicy || cfg?.anomalyDigest || cfg?.jarvisMemory || cfg?.jarvisMemoryCandidates || cfg?.jarvisTelemetry || cfg?.phase2?.anomalyDigestNotify)
    ? JSON.stringify({q:cfg?.quotaPolicy || null,a:cfg?.anomalyDigest || null,m:cfg?.jarvisMemory || null,mc:cfg?.jarvisMemoryCandidates || null,t:cfg?.jarvisTelemetry || null,n:cfg?.phase2?.anomalyDigestNotify || null})
    : ''
  if(hit && hit.mtime===mtime && hit.cfgMtime===cfgMtime && hit.inlineKey===inlineKey) {
    hit.checkedAt=nowMs
    hit.inlineRef=cfg?.quotaPolicy
    hit.anomalyRef=cfg?.anomalyDigest
    hit.jarvisMemoryRef=cfg?.jarvisMemory
    hit.jarvisMemoryCandidatesRef=cfg?.jarvisMemoryCandidates
    hit.jarvisTelemetryRef=cfg?.jarvisTelemetry
    return hit.policy
  }
  let diskConfigPolicy=null, diskConfigAnomalyDigest=null, diskConfigJarvisMemory=null, diskConfigJarvisMemoryCandidates=null, diskConfigJarvisTelemetry=null, diskPhase2=null, override=null
  if(cfgMtime) {
    try {
      const diskCfg=privateJson(cfgFile)
      diskConfigPolicy=diskCfg?.quotaPolicy || null
      diskConfigAnomalyDigest=diskCfg?.anomalyDigest || null
      diskConfigJarvisMemory=diskCfg?.jarvisMemory || null
      diskConfigJarvisMemoryCandidates=diskCfg?.jarvisMemoryCandidates || null
      diskConfigJarvisTelemetry=diskCfg?.jarvisTelemetry || null
      diskPhase2=diskCfg?.phase2 || null
    } catch {}
  }
  if(mtime) {
    try {override=privateJson(file)} catch {}
  }
  let merged=structuredClone(defaultPolicy)
  const topAnomalyDigest=diskConfigAnomalyDigest || cfg?.anomalyDigest
  if(isPlain(topAnomalyDigest)) merged=mergePolicy(merged,{anomalyDigest:topAnomalyDigest})
  const topJarvisMemory=diskConfigJarvisMemory || cfg?.jarvisMemory
  if(isPlain(topJarvisMemory)) merged=mergePolicy(merged,{jarvisMemory:topJarvisMemory})
  const topJarvisMemoryCandidates=diskConfigJarvisMemoryCandidates || cfg?.jarvisMemoryCandidates
  if(isPlain(topJarvisMemoryCandidates)) merged=mergePolicy(merged,{jarvisMemoryCandidates:topJarvisMemoryCandidates})
  const topJarvisTelemetry=diskConfigJarvisTelemetry || cfg?.jarvisTelemetry
  if(isPlain(topJarvisTelemetry)) merged=mergePolicy(merged,{jarvisTelemetry:topJarvisTelemetry})
  const phase2DigestNotify=diskPhase2?.anomalyDigestNotify || cfg?.phase2?.anomalyDigestNotify
  if(isPlain(phase2DigestNotify)) merged=mergePolicy(merged,{anomalyDigest:{notify:phase2DigestNotify}})
  merged=mergePolicy(merged,diskConfigPolicy || cfg?.quotaPolicy)
  if(cfg?.quotaPolicy && !diskConfigPolicy) merged=mergePolicy(merged,cfg.quotaPolicy)
  if(override) merged=mergePolicy(merged,override)
  const agyAcct=String(cfg?.phase2?.agyAccount || diskPhase2?.agyAccount || '').trim()
  const agyPlan=String(cfg?.phase2?.agyPlan || diskPhase2?.agyPlan || '').trim()
  const extraUltra=[
    ...(Array.isArray(cfg?.phase2?.agyUltraAccounts) ? cfg.phase2.agyUltraAccounts : []),
    ...(Array.isArray(diskPhase2?.agyUltraAccounts) ? diskPhase2.agyUltraAccounts : []),
    ...(agyAcct && /ultra/i.test(agyPlan) ? [agyAcct] : [])
  ].map(s=>String(s || '').trim()).filter(Boolean)
  if(extraUltra.length && merged.paidOrder?.antigravityUltra) {
    merged.paidOrder.antigravityUltra.accounts=[...new Set([...(merged.paidOrder.antigravityUltra.accounts || []),...extraUltra])]
  }
  const hasCustomDotPool=merged.poolConcurrency?.dot!==undefined
  merged.poolConcurrency={
    antigravity:Math.max(1,Math.min(8,Number(merged.poolConcurrency?.antigravity) || 3)),
    codex:Math.max(1,Math.min(8,Number(merged.poolConcurrency?.codex) || 3)),
    ...(hasCustomDotPool ? {dot:Math.max(1,Math.min(8,Number(merged.poolConcurrency.dot) || 3))} : {}),
    dsh:Math.max(1,Math.min(12,Number(merged.poolConcurrency?.dsh) || 3)),
    grok:Math.max(1,Math.min(8,Number(merged.poolConcurrency?.grok) || 3))
  }
  merged.dshRoleModels=Object.entries(merged.freeModels || {}).flatMap(([provider,models])=>
    (Array.isArray(models)?models:[]).map(model=>({provider,model,kind:'free'})))
  merged.agyCatalog=[...agyModels.gemini,...agyModels.claude]
  if(cache.size>=64 && !cache.has(key)) cache.delete(cache.keys().next().value)
  const stamp=`${mtime}:${cfgMtime}:${inlineKey.length}`
  Object.defineProperty(merged,'_stamp',{value:stamp,enumerable:false})
  cache.set(key,{mtime,cfgMtime,inlineKey,inlineRef:cfg?.quotaPolicy,anomalyRef:cfg?.anomalyDigest,jarvisMemoryRef:cfg?.jarvisMemory,jarvisMemoryCandidatesRef:cfg?.jarvisMemoryCandidates,jarvisTelemetryRef:cfg?.jarvisTelemetry,checkedAt:nowMs,policy:merged})
  return merged
}

export function ensurePolicyTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS policy_changes (
    id INTEGER PRIMARY KEY, ts TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL, detail TEXT NOT NULL
  )`)
}

export function updateQuotaPolicy(hubRoot,db,patch,{actor='admin',summary='更新调度与额度策略'}={}) {
  if(!isPlain(patch)) fail('策略更新需要 JSON 对象')
  ensurePolicyTable(db)
  const file=policyFile(hubRoot)
  let current={}
  if(fs.existsSync(file)) {
    try {current=privateJson(file)} catch {}
  }
  const next=mergePolicy(current,patch)
  const tmp=file+'.'+randomBytes(6).toString('hex')
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  fs.writeFileSync(tmp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'})
  fs.renameSync(tmp,file)
  cache.delete(hubRoot)
  const ts=now()
  db.prepare('INSERT INTO policy_changes(ts,actor,summary,detail) VALUES(?,?,?,?)')
    .run(ts,actor,String(summary).slice(0,200),JSON.stringify(patch).slice(0,8000))
  return loadQuotaPolicy(hubRoot)
}

export function listPolicyChanges(db,limit=20) {
  ensurePolicyTable(db)
  return db.prepare('SELECT id,ts,actor,summary,detail FROM policy_changes ORDER BY id DESC LIMIT ?').all(limit)
}
