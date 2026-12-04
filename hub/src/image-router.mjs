import {fail} from './config.mjs'

export const VALID_IMAGE_STRATEGIES = ['quota_first', 'expiring_first', 'remote_gpu', 'arena']
const VALID_STRATEGY_SET = new Set(VALID_IMAGE_STRATEGIES)

export const IMAGE_CHANNELS = {
  'cloudbase-image': {
    id: 'cloudbase-image',
    label: 'CloudBase 混元批生图',
    assignee: 'cloudbase-image',
    capacity: 100000,
    kind: 'hunyuan_pool',
    asset_ids: ['cloudbase-hy-image'],
    provider_hint: 'cloudbase',
    description: '10 万张混元免费生图大池主力'
  },
  'bailian-expiring': {
    id: 'bailian-expiring',
    label: '百炼临期体验包',
    assignee: 'whale',
    allowed_assignees: ['whale', 'dsh', 'alice', 'cloudbase-image'],
    capacity: 112,
    kind: 'expiring_pack',
    asset_ids: ['bailian-qwen-mt-image', 'bailian-qwen-image-21'],
    provider_hint: 'bailian-qwen-mt-image',
    description: '绑定百炼临期生图体验包，默认由 DSH 关联调用目标模型避免误耗混元池'
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini 创意图文',
    assignee: 'gemini',
    capacity: null,
    kind: 'multimodal_creative',
    asset_ids: ['google-pro-nano'],
    provider_hint: 'gemini',
    description: '创意图文方案与多模态生图构思'
  },
  alice: {
    id: 'alice',
    label: '远端 GPU (ComfyUI)',
    assignee: 'alice',
    capacity: null,
    kind: 'remote_gpu',
    asset_ids: ['kaggle-gpu-t4x2', 'colab-pro-plus'],
    gpu_target: 'kaggle-t4x2',
    provider_hint: 'kaggle-comfyui',
    description: 'Kaggle T4×2 / Colab Pro+ 远程 GPU 重型批生图与 ComfyUI 异步回执'
  },
  'alice-flow': {
    id: 'alice-flow',
    label: '远端 · Flow 浏览器 (图/视频)',
    assignee: 'alice',
    allowed_assignees: ['alice'],
    capacity: 23870,
    kind: 'alice_browser',
    asset_ids: ['alice-flow-browser'],
    provider_hint: 'alice-flow-browser',
    description: '实测余额 实例额度，仅支持指派远端协同通道在浏览器操作 Flow 界面间接生图/生视频'
  },
  'alice-gemini-web': {
    id: 'alice-gemini-web',
    label: '远端 · Gemini 浏览器 (限流制)',
    assignee: 'alice',
    allowed_assignees: ['alice'],
    capacity: null,
    kind: 'alice_browser',
    asset_ids: ['alice-gemini-browser'],
    provider_hint: 'alice-gemini-browser',
    description: '官方不公布数字（限流制），仅支持指派远端协同通道在浏览器操作 Gemini 界面间接生图/生视频'
  }
}

const DEFAULT_PRIORITY_ORDER = ['cloudbase-image', 'alice', 'gemini', 'bailian-expiring']
const DEFAULT_ARENA_ORDER = ['cloudbase-image', 'alice', 'gemini', 'bailian-expiring']
const EXPIRING_WINDOW_MS = 7 * 24 * 3600000

function normalizeDate(now) {
  if (now instanceof Date && !Number.isNaN(+now)) return now
  const parsed = new Date(now ?? Date.now())
  return Number.isNaN(+parsed) ? new Date() : parsed
}

function assetRemaining(asset) {
  if (!asset || typeof asset !== 'object') return undefined
  if (asset.remaining !== null && asset.remaining !== undefined && Number.isFinite(Number(asset.remaining))) {
    return Number(asset.remaining)
  }
  if (asset.total !== null && asset.total !== undefined && Number.isFinite(Number(asset.total))) {
    const used = Number.isFinite(Number(asset.used)) ? Number(asset.used) : 0
    return Math.max(0, Number(asset.total) - used)
  }
  return undefined
}

function isAssetExpired(asset, nowMs) {
  if (!asset || typeof asset !== 'object') return false
  if (asset.status === 'expired') return true
  if (!asset.expires_at) return false
  const expMs = Date.parse(asset.expires_at)
  return Number.isFinite(expMs) && expMs <= nowMs
}

function clampCount(rawCount, max = 4) {
  const n = Number(rawCount)
  if (!Number.isFinite(n)) fail('count 参数无效', 400, 'invalid_count')
  return Math.max(1, Math.min(max, Math.trunc(n)))
}

function evaluateChannels(assets, nowMs) {
  const assetList = Array.isArray(assets) ? assets.filter(a => a && typeof a === 'object' && typeof a.id === 'string') : []
  const byId = new Map(assetList.map(a => [a.id, a]))
  const evaluated = new Map()
  const excluded = []

  for (const [channelId, meta] of Object.entries(IMAGE_CHANNELS)) {
    const boundAssets = meta.asset_ids.map(id => byId.get(id)).filter(Boolean)
    const expiredAssets = []
    const activeAssets = []

    for (const asset of boundAssets) {
      if (isAssetExpired(asset, nowMs)) {
        expiredAssets.push(asset)
        excluded.push({
          channel: channelId,
          asset_id: asset.id,
          name: asset.name || asset.id,
          expires_at: asset.expires_at || null,
          excluded_reason: 'expired'
        })
        continue
      }
      if (asset.status === 'paused' || asset.status === 'exhausted') continue
      const rem = assetRemaining(asset)
      if (rem !== undefined && rem <= 0) continue
      activeAssets.push({...asset, _remaining: rem, _expMs: asset.expires_at ? Date.parse(asset.expires_at) : Infinity})
    }

    const allExpired = boundAssets.length > 0 && activeAssets.length === 0 && expiredAssets.length === boundAssets.length
    const allUnavailable = boundAssets.length > 0 && activeAssets.length === 0 && !allExpired

    let primaryAsset = null
    if (channelId === 'bailian-expiring') {
      activeAssets.sort((a, b) => a._expMs - b._expMs || (b._remaining ?? 0) - (a._remaining ?? 0))
      primaryAsset = activeAssets[0] || null
    } else if (channelId === 'alice') {
      primaryAsset = activeAssets.find(a => a.id === 'kaggle-gpu-t4x2') || activeAssets[0] || null
    } else if (channelId === 'gemini') {
      primaryAsset = activeAssets.find(a => a.id === 'google-pro-nano') || activeAssets[0] || null
    } else {
      primaryAsset = activeAssets[0] || null
    }

    const remaining = primaryAsset ? primaryAsset._remaining : undefined
    const expires_at = primaryAsset?.expires_at || null
    const expMs = expires_at ? Date.parse(expires_at) : NaN
    const expiring_soon = Number.isFinite(expMs) && expMs > nowMs && expMs - nowMs <= EXPIRING_WINDOW_MS

    let gpu_target
    if (channelId === 'alice') {
      gpu_target = primaryAsset?.id === 'colab-pro-plus' ? 'colab-pro-plus' : 'kaggle-t4x2'
    }

    let provider_hint = meta.provider_hint
    if (channelId === 'bailian-expiring' && primaryAsset?.id) {
      provider_hint = primaryAsset.id
    }

    evaluated.set(channelId, {
      channel: channelId,
      assignee: meta.assignee,
      label: meta.label,
      kind: meta.kind,
      capacity: meta.capacity,
      remaining,
      expires_at,
      expiring_soon,
      asset_id: primaryAsset?.id || null,
      asset_name: primaryAsset?.name || null,
      unit: primaryAsset?.unit || null,
      provider_hint,
      ...(gpu_target ? {gpu_target} : {}),
      ...(allExpired ? {excluded_reason: 'expired'} : {}),
      ...(allUnavailable ? {excluded_reason: 'exhausted'} : {}),
      available: !allExpired && !allUnavailable
    })
  }

  return {evaluated, excluded}
}

function formatItem(entry, {score, reason, fallback = false, variant = null}) {
  return {
    channel: entry.channel,
    assignee: entry.assignee,
    label: entry.label,
    kind: entry.kind,
    score,
    reason,
    remaining: entry.remaining,
    expires_at: entry.expires_at,
    expiring_soon: entry.expiring_soon,
    provider_hint: entry.provider_hint,
    ...(entry.asset_id ? {asset_id: entry.asset_id} : {}),
    ...(entry.gpu_target ? {gpu_target: entry.gpu_target} : {}),
    ...(fallback ? {fallback: true} : {}),
    ...(variant ? {variant} : {}),
    ...(entry.excluded_reason ? {excluded_reason: entry.excluded_reason} : {})
  }
}

export function resolveFanoutChannel(entry, assets = [], now = new Date()) {
  const nowDate = normalizeDate(now)
  const {evaluated} = evaluateChannels(assets, +nowDate)

  let channelId = ''
  let customAssignee = null
  let customProviderHint = null
  let customGpuTarget = null
  let customLabel = null

  if (typeof entry === 'string') {
    channelId = entry.trim()
  } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    channelId = typeof entry.channel === 'string' ? entry.channel.trim() : ''
    if (typeof entry.assignee === 'string' && entry.assignee.trim()) customAssignee = entry.assignee.trim()
    if (typeof entry.provider_hint === 'string' && entry.provider_hint.trim()) customProviderHint = entry.provider_hint.trim()
    if (typeof entry.gpu_target === 'string' && entry.gpu_target.trim()) customGpuTarget = entry.gpu_target.trim()
    if (typeof entry.label === 'string' && entry.label.trim()) customLabel = entry.label.trim()
  }

  const meta = Object.hasOwn(IMAGE_CHANNELS, channelId) ? IMAGE_CHANNELS[channelId] : null
  if (!meta) fail(`未知生图通道: ${channelId || '(空)'}`, 400, 'invalid_channel')

  const evalEntry = evaluated.get(channelId)
  let assignee = meta.assignee
  if (customAssignee) {
    const allowed = Array.isArray(meta.allowed_assignees) ? meta.allowed_assignees : [meta.assignee]
    if (!allowed.includes(customAssignee)) {
      fail(`通道 ${channelId} 不支持执行者 ${customAssignee}`, 400, 'invalid_channel_assignee')
    }
    assignee = customAssignee
  }

  return {
    channel: channelId,
    assignee,
    label: customLabel || meta.label,
    kind: meta.kind,
    provider_hint: customProviderHint || evalEntry?.provider_hint || meta.provider_hint || null,
    gpu_target: customGpuTarget || evalEntry?.gpu_target || meta.gpu_target || null,
    remaining: evalEntry?.remaining,
    expires_at: evalEntry?.expires_at || null
  }
}

export function recommendImageChannels(assets, {
  strategy = 'quota_first',
  requestedChannels = [],
  count = null,
  now = new Date()
} = {}) {
  const normStrategy = typeof strategy === 'string' && strategy.trim() ? strategy.trim() : 'quota_first'
  if (!VALID_STRATEGY_SET.has(normStrategy)) {
    fail('invalid_strategy', 400, 'invalid_strategy')
  }

  const nowDate = normalizeDate(now)
  const nowMs = +nowDate
  const {evaluated, excluded} = evaluateChannels(assets, nowMs)
  const activeEntries = DEFAULT_PRIORITY_ORDER
    .map(id => evaluated.get(id))
    .filter(e => e && e.available)

  const hasExplicitCount = count !== null && count !== undefined && count !== ''
  const reqList = Array.isArray(requestedChannels)
    ? [...new Set(requestedChannels.map(ch => (typeof ch === 'string' ? ch.trim() : String(ch?.channel || '').trim())).filter(Boolean))]
    : []

  let ranked = []
  let recommended = []

  if (normStrategy === 'quota_first') {
    const sorted = [...activeEntries].sort((a, b) => {
      const aHas = a.remaining !== undefined
      const bHas = b.remaining !== undefined
      if (aHas && bHas && b.remaining !== a.remaining) return b.remaining - a.remaining
      if (aHas !== bHas) return aHas ? -1 : 1
      return DEFAULT_PRIORITY_ORDER.indexOf(a.channel) - DEFAULT_PRIORITY_ORDER.indexOf(b.channel)
    })
    ranked = sorted.map((entry, idx) => {
      const score = Math.max(10, 100 - idx * 15)
      const reason = entry.channel === 'cloudbase-image'
        ? (entry.remaining !== undefined ? `余量最大主力生图池（剩余 ${entry.remaining}${entry.unit ? ' ' + entry.unit : ''}）` : '默认高配额主力生图池')
        : (entry.remaining !== undefined ? `可用余量 ${entry.remaining}${entry.unit ? ' ' + entry.unit : ''}` : `${entry.label}（无固定池配额限制）`)
      return formatItem(entry, {score, reason})
    })
    const topN = hasExplicitCount ? clampCount(count, 4) : 1
    recommended = ranked.slice(0, topN)
  } else if (normStrategy === 'expiring_first') {
    const expiringActive = activeEntries
      .filter(e => e.expires_at && Date.parse(e.expires_at) > nowMs)
      .sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at) || (b.remaining ?? 0) - (a.remaining ?? 0))
    const within72h = expiringActive.filter(e => e.expiring_soon)
    const restExpiring = expiringActive.filter(e => !e.expiring_soon)
    const nonExpiring = activeEntries
      .filter(e => !e.expires_at)
      .sort((a, b) => (b.remaining ?? -1) - (a.remaining ?? -1) || DEFAULT_PRIORITY_ORDER.indexOf(a.channel) - DEFAULT_PRIORITY_ORDER.indexOf(b.channel))

    const ordered = [...within72h, ...restExpiring, ...nonExpiring]
    // Ensure high-remaining free pool (cloudbase-image) is placed immediately after 72h expiring packs
    const cbIdx = ordered.findIndex(e => e.channel === 'cloudbase-image')
    if (cbIdx > within72h.length) {
      const [cb] = ordered.splice(cbIdx, 1)
      ordered.splice(within72h.length, 0, cb)
    }

    ranked = ordered.map((entry, idx) => {
      const score = entry.expiring_soon ? (100 - idx * 5) : (entry.channel === 'cloudbase-image' ? 85 : Math.max(20, 75 - idx * 10))
      const reason = entry.expiring_soon
        ? `72h 内临期优先消耗（${entry.asset_name || entry.label} 剩余 ${entry.remaining ?? '未知'}，到期 ${entry.expires_at}）`
        : entry.channel === 'cloudbase-image'
          ? `高余量免费生图大池兜底（剩余 ${entry.remaining ?? '未知'}${entry.unit ? ' ' + entry.unit : ''}）`
          : entry.expires_at
            ? `含有效期余量（到期 ${entry.expires_at}）`
            : `${entry.label}（备选通道）`
      return formatItem(entry, {score, reason})
    })

    if (hasExplicitCount) {
      recommended = ranked.slice(0, clampCount(count, 4))
    } else {
      const recIds = new Set(within72h.map(e => e.channel))
      if (evaluated.get('cloudbase-image')?.available) recIds.add('cloudbase-image')
      recommended = ranked.filter(r => recIds.has(r.channel))
      if (!recommended.length && ranked.length) recommended = [ranked[0]]
    }
  } else if (normStrategy === 'remote_gpu') {
    const alice = evaluated.get('alice')
    const cb = evaluated.get('cloudbase-image')
    const list = []
    if (alice?.available) {
      list.push(formatItem(alice, {
        score: 100,
        reason: `远程 GPU 重型批生图 / ComfyUI 异步回执（目标 ${alice.gpu_target || 'kaggle-t4x2'}${alice.remaining !== undefined ? ` · 余量 ${alice.remaining}${alice.unit ? ' ' + alice.unit : ''}` : ''}）`
      }))
    }
    if (cb?.available) {
      list.push(formatItem(cb, {
        score: 70,
        fallback: true,
        reason: `大池快速生图兜底（剩余 ${cb.remaining ?? '未知'}${cb.unit ? ' ' + cb.unit : ''}）`
      }))
    }
    ranked = list
    const topN = hasExplicitCount ? clampCount(count, 4) : 1
    recommended = ranked.slice(0, topN)
  } else if (normStrategy === 'arena') {
    let selectedIds
    if (reqList.length > 0) {
      for (const ch of reqList) {
        if (!Object.hasOwn(IMAGE_CHANNELS, ch)) fail(`未知生图通道: ${ch}`, 400, 'invalid_channel')
      }
      selectedIds = hasExplicitCount ? reqList.slice(0, clampCount(count, 6)) : reqList
    } else if (hasExplicitCount) {
      const c = clampCount(count, 4)
      selectedIds = DEFAULT_ARENA_ORDER.filter(id => evaluated.get(id)?.available).slice(0, c)
    } else {
      selectedIds = ['cloudbase-image', 'alice'].filter(id => evaluated.get(id)?.available)
      if (!selectedIds.length) selectedIds = DEFAULT_ARENA_ORDER.filter(id => evaluated.get(id)?.available).slice(0, 2)
    }

    const selectedItems = selectedIds.map((id, idx) => {
      const entry = evaluated.get(id)
      return formatItem(entry, {
        score: Math.max(50, 100 - idx * 10),
        variant: `${id}-v${idx + 1}`,
        reason: `并行对比通道 #${idx + 1}：${entry.label}`
      })
    })
    recommended = selectedItems

    const selectedSet = new Set(selectedIds)
    const remainder = activeEntries
      .filter(e => !selectedSet.has(e.channel))
      .map((entry, idx) => formatItem(entry, {
        score: Math.max(10, 45 - idx * 10),
        reason: `可选扩展对比通道：${entry.label}`
      }))
    ranked = [...selectedItems, ...remainder]
  }

  const finalChannels = hasExplicitCount ? ranked.slice(0, clampCount(count, reqList.length > 4 ? 6 : 4)) : ranked

  return {
    ok: true,
    strategy: normStrategy,
    count: recommended.length,
    recommended,
    channels: finalChannels,
    excluded,
    generated_at: nowDate.toISOString()
  }
}
