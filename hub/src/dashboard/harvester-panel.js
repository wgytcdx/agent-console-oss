const RESIDENT_TASKS = Object.freeze([
  {
    id: 'code_audit',
    order: 1,
    badge: '双盲体检',
    title: '全仓滚动双盲体检',
    desc: '按模块分片深审核心源码 + 近 24h Diff，双模型共识去噪，自动提 4 段式 Draft PR 并落控制台修复工单。',
    toggleable: true
  },
  {
    id: 'memory_distill',
    order: 2,
    badge: '习惯与反馈',
    title: '主人习惯、问题与反馈蒸馏',
    desc: '多批深度精读近 7–14 天对话、打回批注与本地文档，沉淀「操作习惯 / 高频问题 / 明确反馈」画像与候选记忆。',
    toggleable: true
  },
  {
    id: 'debate_research',
    order: 3,
    badge: '红蓝研报',
    title: '多轮红蓝对抗深度研报',
    desc: '围绕关注方向（自带默认探索主题）运行多轮 Bull vs Bear 交叉质询与裁判压缩，无实质变化不灌水。',
    toggleable: true
  },
  {
    id: 'ux_evolution',
    order: 4,
    badge: '体验自进化',
    title: '真实会话复盘与体验自进化',
    desc: '复盘近 7–14 天真实会话与打回卡点，结合源码定位根因，按「为什么改/怎么改/有什么效果/是否有风险」自动提 PR。',
    toggleable: true
  },
  {
    id: 'morning_digest',
    order: 5,
    badge: '算力晨报',
    title: '每日一页算力晨报',
    desc: '聚合当日全部夜间收割结果、Token 消耗、PR 与工单链接，生成一页高密度晨报并在后管留痕。',
    toggleable: false
  }
])

function el(tag, text = null, cls = '') {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== null && text !== undefined) node.textContent = String(text)
  return node
}

function fmtDuration(ms) {
  const n = Number(ms || 0)
  if (!Number.isFinite(n) || n <= 0) return '--'
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`
}

function fmtTime(iso) {
  if (!iso) return '尚未运行'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

async function harvesterApi(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase()
  const timeoutMs = Number(options.timeoutMs || (method === 'GET' ? 20000 : 180000))
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined
  const res = await fetch(url, {
    credentials: 'same-origin',
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Jarvis-Contract-Version': '1.0',
      ...(options.headers || {})
    },
    ...(options.body !== undefined ? {body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body)} : {}),
    signal
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(json?.error?.message || json?.error || `HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return json
}

function statusBadgeInfo(latest, isEnabled) {
  if (!isEnabled) return {text: '已停用', cls: 'tag s-neu'}
  if (!latest) return {text: '待命常驻', cls: 'tag s-neu'}
  if (latest.status === 'succeeded') return {text: '最近成功', cls: 'tag s-ok'}
  if (latest.status === 'dry_run') return {text: '已演练', cls: 'tag s-neu'}
  if (latest.status === 'skipped') return {text: '已跳过', cls: 'tag s-warn'}
  if (latest.status === 'failed') return {text: '最近异常', cls: 'tag s-err'}
  return {text: String(latest.status || '待命'), cls: 'tag s-neu'}
}

export function mountHarvesterPanel(container, {
  onOpenTask = null,
  onAfterRun = null,
  isReadOnly = () => false,
  compact = false
} = {}) {
  if (!container) return null

  const state = {
    data: null,
    loading: false,
    busyPluginId: null, // plugin id | '__random__' | '__all__' | null
    bannerText: '',
    bannerTone: 'info'
  }

  function setBanner(text, tone = 'info') {
    state.bannerText = text || ''
    state.bannerTone = tone
  }

  async function refresh({silent = false} = {}) {
    if (!silent) {
      state.loading = true
      render()
    }
    try {
      state.data = await harvesterApi('/jarvis/v1/harvester/status')
    } catch (err) {
      if (err?.status !== 401 && !silent) {
        setBanner(`读取常驻任务状态失败：${err?.message || '网络异常'}`, 'err')
      }
    } finally {
      state.loading = false
      render()
    }
  }

  async function updateHarvesterPolicy(patch) {
    if (isReadOnly()) return
    try {
      await harvesterApi('/jarvis/v1/policy', {
        method: 'POST',
        body: {harvester: patch}
      })
      setBanner('已热更新 ~/.jarvis/policy.json 策略配置', 'ok')
      await refresh({silent: true})
    } catch (err) {
      setBanner(`更新策略失败：${err?.message || '未知错误'}`, 'err')
      render()
    }
  }

  async function triggerOne(pluginId) {
    if (isReadOnly() || state.busyPluginId) return
    state.busyPluginId = pluginId
    const meta = RESIDENT_TASKS.find(x => x.id === pluginId)
    setBanner(`正在唤起「${meta?.title || pluginId}」，完成后将自动留痕到工作台…`, 'info')
    render()
    try {
      const res = await harvesterApi('/jarvis/v1/harvester/run', {
        method: 'POST',
        body: {force: true, plugin_ids: [pluginId]}
      })
      const run = res?.runs?.[0]
      const msg = pluginId === 'morning_digest'
        ? `已刷新今日一页晨报（共汇总 ${res?.digest?.total_runs ?? 0} 项任务，${res?.digest?.total_tokens ?? 0} tokens）`
        : `「${meta?.title || pluginId}」执行完成：${run?.headline || res?.reason || '已记录'}`
      setBanner(msg, run?.status === 'failed' ? 'err' : 'ok')
      await refresh({silent: true})
      if (typeof onAfterRun === 'function') await onAfterRun(res)
    } catch (err) {
      setBanner(`唤起「${meta?.title || pluginId}」失败：${err?.message || '执行超时或异常'}`, 'err')
    } finally {
      state.busyPluginId = null
      render()
    }
  }

  async function triggerRandom() {
    if (isReadOnly() || state.busyPluginId) return
    state.busyPluginId = '__random__'
    setBanner('🎲 正在随机抽取 1 项常驻任务并立即执行…', 'info')
    render()
    try {
      const res = await harvesterApi('/jarvis/v1/harvester/run-random', {
        method: 'POST',
        body: {include_disabled: false, prefer_unrun_today: true}
      })
      const run = res?.runs?.[0]
      const pickedName = res?.picked_plugin_name || res?.picked_plugin_id || '常驻任务'
      setBanner(
        `🎲 随机抽中「${pickedName}」并完成：${run?.headline || res?.reason || '已留痕到工作台'}`,
        run?.status === 'failed' ? 'err' : 'ok'
      )
      await refresh({silent: true})
      if (typeof onAfterRun === 'function') await onAfterRun(res)
    } catch (err) {
      setBanner(`🎲 随机唤起失败：${err?.message || '执行异常'}`, 'err')
    } finally {
      state.busyPluginId = null
      render()
    }
  }

  async function triggerAllEnabled() {
    if (isReadOnly() || state.busyPluginId) return
    state.busyPluginId = '__all__'
    setBanner('正在依次执行全部已启用的常驻任务…', 'info')
    render()
    try {
      const res = await harvesterApi('/jarvis/v1/harvester/run', {
        method: 'POST',
        body: {force: true}
      })
      const okCount = (res?.runs || []).filter(r => r.status === 'succeeded').length
      setBanner(`全部已启用常驻任务执行完成（成功 ${okCount} / ${(res?.runs || []).length} 项），已汇总至晨报与工作台。`, 'ok')
      await refresh({silent: true})
      if (typeof onAfterRun === 'function') await onAfterRun(res)
    } catch (err) {
      setBanner(`批量执行失败：${err?.message || '执行异常'}`, 'err')
    } finally {
      state.busyPluginId = null
      render()
    }
  }

  function render() {
    const readOnly = Boolean(isReadOnly())
    const d = state.data
    const policy = d?.policy || {}
    const enabledSet = new Set(Array.isArray(policy.enabled_plugins) ? policy.enabled_plugins : ['code_audit'])
    const latestMap = d?.latest_runs_by_plugin || {}
    const eligiblePools = Array.isArray(d?.eligible_pools) ? d.eligible_pools : []

    const frag = document.createDocumentFragment()

    // Header
    const head = el('div', null, 'sweep-head-row hv-head-row')
    const titleBox = el('div')
    const h2 = el('h2', '常驻算力收割任务（5 项）')
    const winTag = el(
      'span',
      d ? `窗口 ${policy.window_start_hour ?? 21}:00–${policy.window_end_hour ?? 23}:00 · 保底 ≥${policy.reserve_floor_pct ?? 15}%` : '加载中…',
      `tag ${d?.enabled ? 's-ok' : 's-neu'} mono`
    )
    h2.append(' ', winTag)
    const sub = el(
      'p',
      eligiblePools.length > 0
        ? `当前检测到 ${eligiblePools.length} 个临期充裕池（首推 ${eligiblePools[0].pool_label} · 余量 ${eligiblePools[0].remaining_pct}% · 距重置 ${eligiblePools[0].hours_until_reset}h）；支持夜间自动运行或随时单项 / 随机唤起，产出自动留痕至工作台。`
        : '利用每日过期临期额度执行只读复利任务；支持夜间窗口自动收割或随时单项 / 随机唤起，结果自动留痕至工作台。',
      'meta'
    )
    titleBox.append(h2, sub)

    const actions = el('div', null, 'actions hv-actions')
    if (!readOnly && d) {
      const masterLbl = el('label', null, 'check')
      masterLbl.title = '开启后将在夜间窗口自动收割临期额度；关闭后仍可随时手动/随机唤起'
      const masterCb = document.createElement('input')
      masterCb.type = 'checkbox'
      masterCb.className = 'sw'
      masterCb.checked = Boolean(d.enabled)
      masterCb.disabled = Boolean(state.busyPluginId)
      masterCb.addEventListener('change', () => void updateHarvesterPolicy({enabled: masterCb.checked}))
      masterLbl.append(masterCb, '夜间自动收割')
      actions.append(masterLbl)

      const intensitySel = document.createElement('select')
      intensitySel.className = 'field select sm'
      intensitySel.title = '选择临期算力消耗深度档位'
      intensitySel.disabled = Boolean(state.busyPluginId)
      for (const opt of [
        {v: 'standard', lbl: '档位：标准'},
        {v: 'deep', lbl: '档位：深度'},
        {v: 'burn_expiring', lbl: '档位：🔥 临期全烧'}
      ]) {
        const o = document.createElement('option')
        o.value = opt.v
        o.textContent = opt.lbl
        o.selected = (policy.intensity || 'deep') === opt.v
        intensitySel.append(o)
      }
      intensitySel.addEventListener('change', () => void updateHarvesterPolicy({intensity: intensitySel.value}))
      actions.append(intensitySel)

      const randBtn = el(
        'button',
        state.busyPluginId === '__random__' ? '🎲 抽签执行中…' : '🎲 随机唤起',
        'btn primary sm'
      )
      randBtn.type = 'button'
      randBtn.disabled = Boolean(state.busyPluginId)
      randBtn.title = '优先从今日未运行的已启用常驻任务中随机抽 1 项立即执行'
      randBtn.addEventListener('click', () => void triggerRandom())
      actions.append(randBtn)

      if (!compact) {
        const allBtn = el(
          'button',
          state.busyPluginId === '__all__' ? '批量执行中…' : '执行已启用项',
          'btn outline sm'
        )
        allBtn.type = 'button'
        allBtn.disabled = Boolean(state.busyPluginId)
        allBtn.addEventListener('click', () => void triggerAllEnabled())
        actions.append(allBtn)
      }
    }

    const refBtn = el('button', state.loading ? '刷新中…' : '刷新', 'btn outline sm')
    refBtn.type = 'button'
    refBtn.disabled = state.loading || Boolean(state.busyPluginId)
    refBtn.addEventListener('click', () => void refresh())
    actions.append(refBtn)

    head.append(titleBox, actions)
    frag.append(head)

    if (state.bannerText) {
      const toneCls = state.bannerTone === 'err' ? 'hv-banner is-err' : (state.bannerTone === 'ok' ? 'hv-banner is-ok' : 'hv-banner')
      frag.append(el('div', state.bannerText, toneCls))
    }

    // 5 Resident Task Cards Grid
    const grid = el('div', null, compact ? 'hv-grid hv-grid-compact' : 'hv-grid')
    for (const item of RESIDENT_TASKS) {
      const isEnabled = !item.toggleable || enabledSet.has(item.id)
      const latest = latestMap[item.id] || null
      const badgeInfo = statusBadgeInfo(latest, isEnabled)
      const isBusy = state.busyPluginId === item.id

      const card = el('article', null, `hv-card${isEnabled ? '' : ' is-disabled'}${isBusy ? ' is-running' : ''}`)

      const cardTop = el('div', null, 'hv-card-top')
      const titleWrap = el('div', null, 'hv-card-title-wrap')
      titleWrap.append(
        el('span', `#${item.order}`, 'hv-order mono'),
        el('strong', item.title, 'hv-card-title')
      )
      const topRight = el('div', null, 'hv-card-top-right')
      topRight.append(el('span', isBusy ? '执行中…' : badgeInfo.text, isBusy ? 'tag s-warn' : badgeInfo.cls))
      if (item.toggleable && !readOnly && d) {
        const sw = document.createElement('input')
        sw.type = 'checkbox'
        sw.className = 'sw hv-mini-sw'
        sw.checked = isEnabled
        sw.disabled = Boolean(state.busyPluginId)
        sw.title = `启用或停用「${item.title}」`
        sw.addEventListener('change', () => {
          const next = new Set(enabledSet)
          if (sw.checked) next.add(item.id)
          else next.delete(item.id)
          void updateHarvesterPolicy({enabled_plugins: [...next]})
        })
        topRight.append(sw)
      }
      cardTop.append(titleWrap, topRight)
      card.append(cardTop)

      card.append(el('p', item.desc, 'hv-card-desc meta'))

      // Config / model hint row
      let metaHint = ''
      if (item.id === 'code_audit' && Array.isArray(policy.audit_models)) {
        metaHint = `双盲模型：${policy.audit_models.slice(0, 2).join(' × ')}${policy.auto_open_pr ? ' · 自动 Draft PR + 控制台工单' : ' · 自动控制台工单'}`
      } else if (item.id === 'ux_evolution') {
        metaHint = '产出格式：为什么改 / 怎么改 / 有什么效果 / 是否有风险（自动 Draft PR）'
      } else if (item.id === 'debate_research') {
        const n = Array.isArray(policy.research_topics) ? policy.research_topics.length : 0
        metaHint = n > 0 ? `追踪主题：${n} 个 · 多轮红蓝交叉质询` : '使用 3 个内置默认探索主题 · 多轮红蓝质询'
      } else if (item.id === 'memory_distill') {
        metaHint = '沉淀：操作习惯 / 高频问题 / 明确反馈 → ~/.jarvis/memory/OWNER_PROFILE.md'
      } else if (item.id === 'morning_digest') {
        metaHint = d?.latest_digest_date ? `最新晨报日期：${d.latest_digest_date}（汇总 ${d.latest_digest_runs || 0} 项）` : '每日自动汇总当日全部收割产出'
      }
      card.append(el('div', metaHint, 'hv-card-hint mono'))

      // Latest execution snapshot
      const snap = el('div', null, 'hv-card-snap')
      if (latest) {
        snap.append(
          el('div', latest.headline || '已完成', 'hv-snap-headline'),
          el(
            'div',
            `${fmtTime(latest.created_at)} · ${Number(latest.tokens || 0).toLocaleString('en-US')} tok · ${fmtDuration(latest.duration_ms)}`,
            'hv-snap-meta mono meta'
          )
        )
      } else {
        snap.append(el('div', '尚未产生运行记录，点击下方「立即唤起」即可试跑并留痕。', 'hv-snap-empty meta'))
      }
      card.append(snap)

      // Card footer buttons
      const foot = el('div', null, 'hv-card-foot')
      if (!readOnly) {
        const runBtn = el('button', isBusy ? '执行中…' : '▶ 立即唤起', 'btn outline sm')
        runBtn.type = 'button'
        runBtn.disabled = Boolean(state.busyPluginId)
        runBtn.addEventListener('click', () => void triggerOne(item.id))
        foot.append(runBtn)
      }

      const hubTaskId = latest?.hub_task_id || (item.id === 'morning_digest' ? d?.latest_digest_hub_task_id : null)
      if (hubTaskId) {
        const detailBtn = el('button', '查看详情 ↗', 'btn ghost sm')
        detailBtn.type = 'button'
        detailBtn.addEventListener('click', () => {
          if (typeof onOpenTask === 'function') {
            onOpenTask(hubTaskId)
          } else {
            window.open(`/?task=${encodeURIComponent(hubTaskId)}`, '_blank', 'noopener,noreferrer')
          }
        })
        foot.append(detailBtn)
      }

      card.append(foot)
      grid.append(card)
    }

    frag.append(grid)
    container.replaceChildren(frag)
  }

  render()
  return {
    refresh,
    render,
    triggerRandom,
    triggerOne
  }
}
