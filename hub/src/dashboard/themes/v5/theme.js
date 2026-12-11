// v5「液态玻璃」：基于 0kzh/glisse 光学材质规范（极光背景 + Canvas Rim Light 边缘高光贴图 +
// Chromium SVG feDisplacementMap 实时斜面折射 + 按压弹性形变）。
// 严格遵循多主题运行时架构：通过 legacy.adopt 搬运现有 v1 容器，保留全部业务渲染、Jarvis 与
// 5 项常驻临期算力收割功能，退出 v5 时彻底清理所有 DOM 与监听器。

const isChromium = typeof navigator !== 'undefined' &&
  /Chrome|Chromium|Edg\//.test(navigator.userAgent) &&
  !/Firefox/.test(navigator.userAgent)

export default function createTheme(ctx) {
  const {make, legacy, state, actions} = ctx
  let root = null
  let backdrop = null
  let svgDefsHost = null
  let refs = {}
  let resizeObserver = null
  let modeObserver = null
  let pointerDownHandler = null
  let rafId = 0
  let filterUid = 0
  const rimCache = new Map()

  function renderGlisseRimDataUrl(w, h, r, shine, isDark) {
    const density = Math.min(2, window.devicePixelRatio || 1)
    const key = `${Math.round(w)}x${Math.round(h)}:${Math.round(r)}:${shine.toFixed(2)}:${isDark ? 1 : 0}:${density}`
    if (rimCache.has(key)) return rimCache.get(key)

    const cw = Math.max(2, Math.round(w * density))
    const ch = Math.max(2, Math.round(h * density))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const c2d = canvas.getContext('2d')
    if (!c2d) return 'none'
    const img = c2d.createImageData(cw, ch)
    const data = img.data

    const hw = w / 2
    const hh = h / 2
    const corner = Math.min(r, hw, hh)
    const rimWidth = 1.4
    const edgeWidth = 0.65
    const edgeAlpha = isDark ? 0.14 : 0.09
    const edgeRgb = isDark ? 255 : 0
    const band = 2 * rimWidth + 2 / density

    for (let row = 0; row < ch; row++) {
      const y = ((row + 0.5) / ch) * h - hh
      const down = hh - Math.abs(y)
      const inner = down > band ? hw - Math.max(band, down < corner ? corner : 0) : 0
      const from = inner > 0 ? Math.ceil(((hw - inner) / w) * cw) : cw
      const to = cw - from
      for (let col = 0; col < cw; col++) {
        if (col === from && to > from) col = to
        const x = ((col + 0.5) / cw) * w - hw
        const qx = Math.abs(x) - hw + corner
        const qy = Math.abs(y) - hh + corner
        const ox = Math.max(qx, 0)
        const oy = Math.max(qy, 0)
        const dist = Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - corner
        const depth = -dist
        if (depth < -0.5 || depth > 2 * rimWidth) continue

        let nx = 0
        let ny = 0
        if (ox > 0 || oy > 0) {
          const len = Math.hypot(ox, oy) || 1
          nx = Math.sign(x) * (ox / len)
          ny = Math.sign(y) * (oy / len)
        } else if (qx > qy) {
          nx = Math.sign(x)
        } else {
          ny = Math.sign(y)
        }

        const facing = Math.abs(nx + ny)
        const along = Math.max(0, depth) / (rimWidth * Math.sqrt(Math.max(1, facing)))
        const cover = Math.min(1, Math.max(0, (depth + 0.5 / density) * density))
        const light = along < 1 ? shine * Math.pow(Math.min(1, facing), 1.45) * (1 - Math.pow(along, 1.5)) * cover : 0
        const lined = Math.min(1, Math.max(0, (Math.min(edgeWidth, depth + 0.5 / density) - Math.max(0, depth - 0.5 / density)) * density))
        const line = edgeAlpha * lined * (1 - light)
        const alpha = light + line
        if (alpha <= 0) continue

        const i = (row * cw + col) * 4
        const rgb = Math.round((255 * light + edgeRgb * line) / alpha)
        data[i] = data[i + 1] = data[i + 2] = rgb
        data[i + 3] = Math.round(255 * Math.min(1, alpha))
      }
    }
    c2d.putImageData(img, 0, 0)
    const url = `url("${canvas.toDataURL()}")`
    if (rimCache.size > 48) rimCache.clear()
    rimCache.set(key, url)
    return url
  }

  function createBezelDisplacementUrl(w, h, r, bend) {
    const scale = 0.22
    const cw = Math.max(16, Math.round(w * scale))
    const ch = Math.max(16, Math.round(h * scale))
    const canvas = document.createElement('canvas')
    canvas.width = cw
    canvas.height = ch
    const c2d = canvas.getContext('2d')
    if (!c2d) return null
    const img = c2d.createImageData(cw, ch)
    const data = img.data
    const hw = w / 2
    const hh = h / 2
    const corner = Math.min(r, hw, hh)
    const depthLimit = Math.min(0.28 * Math.min(w, h), 32)
    const maxDisp = Math.max(1, depthLimit * bend)

    for (let row = 0; row < ch; row++) {
      const y = ((row + 0.5) / ch) * h - hh
      for (let col = 0; col < cw; col++) {
        const x = ((col + 0.5) / cw) * w - hw
        const qx = Math.abs(x) - hw + corner
        const qy = Math.abs(y) - hh + corner
        const ox = Math.max(qx, 0)
        const oy = Math.max(qy, 0)
        const dist = Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - corner
        const inside = Math.max(0, -dist)
        const frac = Math.min(1, inside / Math.max(1, depthLimit))
        const pull = maxDisp * (1 - Math.sqrt(Math.max(0, (2 - frac) * frac)))
        let nx = 0
        let ny = 0
        if (ox > 0 || oy > 0) {
          const len = Math.hypot(ox, oy) || 1
          nx = Math.sign(x) * (ox / len)
          ny = Math.sign(y) * (oy / len)
        } else if (qx > qy) {
          nx = Math.sign(x)
        } else {
          ny = Math.sign(y)
        }
        const dx = (-nx * pull) / maxDisp
        const dy = (-ny * pull) / maxDisp
        const i = (row * cw + col) * 4
        data[i] = Math.round(128 + dx * 127)
        data[i + 1] = Math.round(128 + dy * 127)
        data[i + 2] = 128
        data[i + 3] = 255
      }
    }
    c2d.putImageData(img, 0, 0)
    return {href: canvas.toDataURL(), scalePx: Math.round(maxDisp * 0.4)}
  }

  function applyOpticsNow() {
    if (!root || !svgDefsHost) return
    const docEl = document.documentElement
    const isDark = docEl.dataset.mode !== 'light'
    const cs = getComputedStyle(docEl)
    const shine = parseFloat(cs.getPropertyValue('--lg-rim-shine')) || (isDark ? 0.22 : 0.36)
    const bend = parseFloat(cs.getPropertyValue('--lg-glass-bend')) || 1.45
    const defs = svgDefsHost.querySelector('defs')
    if (defs) defs.replaceChildren()

    const surfaces = [
      document.querySelector('.topbar'),
      refs.navBar,
      refs.sidebar,
      refs.stage
    ].filter(Boolean)

    for (const node of surfaces) {
      const rect = node.getBoundingClientRect()
      if (rect.width < 24 || rect.height < 24) continue
      const radius = parseFloat(getComputedStyle(node).borderTopLeftRadius) || 18
      const rimUrl = renderGlisseRimDataUrl(rect.width, rect.height, radius, shine, isDark)
      node.style.setProperty('--lg-rim', rimUrl)
      node.setAttribute('data-rim', '1')

      // Only attach Chromium SVG bezel refraction to compact chrome bars & sidebar;
      // keep data-refract explicit so non-refracted panels never fall back to invalid `none blur(...)`.
      const enableRefract = isChromium && bend > 0.05 && defs && (node === refs.navBar || node === refs.sidebar || node.classList.contains('topbar'))
      if (enableRefract) {
        const disp = createBezelDisplacementUrl(rect.width, rect.height, radius, bend)
        if (disp) {
          const id = `v5-lg-f-${++filterUid}`
          const f = document.createElementNS('http://www.w3.org/2000/svg', 'filter')
          f.setAttribute('id', id)
          f.setAttribute('x', '0%')
          f.setAttribute('y', '0%')
          f.setAttribute('width', '100%')
          f.setAttribute('height', '100%')
          f.setAttribute('color-interpolation-filters', 'sRGB')
          const feImg = document.createElementNS('http://www.w3.org/2000/svg', 'feImage')
          feImg.setAttribute('href', disp.href)
          feImg.setAttribute('preserveAspectRatio', 'none')
          feImg.setAttribute('result', 'dispMap')
          const feDisp = document.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap')
          feDisp.setAttribute('in', 'SourceGraphic')
          feDisp.setAttribute('in2', 'dispMap')
          feDisp.setAttribute('scale', String(disp.scalePx))
          feDisp.setAttribute('xChannelSelector', 'R')
          feDisp.setAttribute('yChannelSelector', 'G')
          f.append(feImg, feDisp)
          defs.append(f)
          node.style.setProperty('--lg-refract-filter', `url(#${id})`)
          node.setAttribute('data-refract', '1')
          continue
        }
      }
      node.style.removeProperty('--lg-refract-filter')
      node.removeAttribute('data-refract')
    }
  }

  function scheduleOptics() {
    if (rafId) cancelAnimationFrame(rafId)
    rafId = requestAnimationFrame(() => {
      rafId = 0
      applyOpticsNow()
    })
  }

  function build(container) {
    // 1. Aurora live ambient backdrop (behind main shell)
    backdrop = make('div', null, 'v5-backdrop')
    backdrop.setAttribute('data-glisse-backdrop', '')
    backdrop.setAttribute('aria-hidden', 'true')
    backdrop.append(
      make('div', null, 'v5-orb v5-orb-1'),
      make('div', null, 'v5-orb v5-orb-2'),
      make('div', null, 'v5-orb v5-orb-3'),
      make('div', null, 'v5-grid')
    )
    document.body.prepend(backdrop)

    // 2. Hidden SVG filter container
    svgDefsHost = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svgDefsHost.setAttribute('id', 'v5-glisse-svg-defs')
    svgDefsHost.setAttribute('width', '0')
    svgDefsHost.setAttribute('height', '0')
    svgDefsHost.setAttribute('aria-hidden', 'true')
    svgDefsHost.style.position = 'fixed'
    svgDefsHost.style.pointerEvents = 'none'
    svgDefsHost.append(document.createElementNS('http://www.w3.org/2000/svg', 'defs'))
    document.body.prepend(svgDefsHost)

    // 3. Liquid Glass shell inside #theme-mount
    root = make('div', null, 'v5-root')

    const navBar = make('div', null, 'v5-glass v5-nav-bar')
    const navSlot = make('div', null, 'v5-nav-slot')
    const navActions = make('div', null, 'v5-nav-actions')
    const modeBtn = make('button', document.documentElement.dataset.mode === 'light' ? '☀ 浅色' : '◐ 深色', 'btn outline sm')
    modeBtn.type = 'button'
    modeBtn.title = '切换深色 / 浅色模式'
    modeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light'
      actions.setMode(next)
      modeBtn.textContent = next === 'light' ? '☀ 浅色' : '◐ 深色'
      scheduleOptics()
    })
    navActions.append(modeBtn)
    navBar.append(navSlot, navActions)

    const tasksView = make('section', null, 'v5-view-tasks')
    tasksView.setAttribute('aria-label', '液态玻璃工作台')
    const sidebar = make('aside', null, 'v5-glass v5-sidebar')
    sidebar.setAttribute('aria-label', '任务队列')
    const stage = make('div', null, 'v5-glass v5-stage')
    const inboxHost = make('div', null, 'v5-inbox-host')
    const emptyHost = make('div', null, 'v5-empty-host')
    const detailHost = make('div', null, 'v5-detail-host')
    stage.append(inboxHost, emptyHost, detailHost)
    tasksView.append(sidebar, stage)

    // Frameless layout canvas for Sweep / Quotas / Farm so top-level glass cards float directly over Aurora
    const otherView = make('section', null, 'v5-view-other')
    otherView.setAttribute('aria-label', '巡检、额度与节点')
    otherView.hidden = true

    root.append(navBar, tasksView, otherView)
    container.append(root)
    refs = {navBar, navSlot, modeBtn, tasksView, sidebar, stage, inboxHost, emptyHost, detailHost, otherView}
  }

  function adoptLegacy() {
    legacy.adopt('main-tabs', refs.navSlot)
    legacy.adopt(document.querySelector('.wb-filter-box'), refs.sidebar)
    legacy.adopt('task-tree', refs.sidebar)
    legacy.adopt('action-inbox', refs.inboxHost)
    legacy.adopt('task-filter-empty', refs.emptyHost)
    legacy.adopt('task-detail', refs.detailHost)
    legacy.adopt('view-sweep', refs.otherView)
    legacy.adopt('view-quotas', refs.otherView)
    legacy.adopt('view-farm', refs.otherView)
  }

  function bindInteractivePhysics() {
    pointerDownHandler = e => {
      if (document.documentElement.classList.contains('reduce')) return
      const target = e.target.closest?.('.btn, .nav-tab')
      if (!target || target.disabled) return
      const sx = e.clientX
      const sy = e.clientY
      target.style.transform = 'scale(0.975)'
      const onMove = mv => {
        const dx = Math.max(-12, Math.min(12, mv.clientX - sx))
        const dy = Math.max(-12, Math.min(12, mv.clientY - sy))
        const stretchX = 1 + Math.abs(dx) * 0.0018 - Math.abs(dy) * 0.0011
        const stretchY = 1 + Math.abs(dy) * 0.0018 - Math.abs(dx) * 0.0011
        target.style.transform = `translate3d(${dx * 0.1}px, ${dy * 0.1}px, 0) scale(${(0.98 * stretchX).toFixed(4)}, ${(0.98 * stretchY).toFixed(4)})`
      }
      const onUp = () => {
        target.style.transform = ''
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    }
    document.addEventListener('pointerdown', pointerDownHandler)
  }

  function syncView() {
    if (!root) return
    const tab = state().activeTab || 'tasks'
    root.dataset.tab = tab
    refs.tasksView.hidden = tab !== 'tasks'
    refs.otherView.hidden = tab === 'tasks'
    if (refs.modeBtn) {
      refs.modeBtn.textContent = document.documentElement.dataset.mode === 'light' ? '☀ 浅色' : '◐ 深色'
    }
    scheduleOptics()
  }

  return {
    id: 'v5',
    mount(container) {
      build(container)
      adoptLegacy()
      bindInteractivePhysics()
      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => scheduleOptics())
        for (const el of [refs.navBar, refs.sidebar, refs.stage, document.querySelector('.topbar')]) {
          if (el) resizeObserver.observe(el)
        }
      }
      if (typeof MutationObserver !== 'undefined') {
        modeObserver = new MutationObserver(() => syncView())
        modeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-mode']})
      }
      syncView()
    },
    unmount() {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      resizeObserver?.disconnect()
      resizeObserver = null
      modeObserver?.disconnect()
      modeObserver = null
      if (pointerDownHandler) {
        document.removeEventListener('pointerdown', pointerDownHandler)
        pointerDownHandler = null
      }
      const topbar = document.querySelector('.topbar')
      if (topbar) {
        topbar.style.removeProperty('--lg-rim')
        topbar.style.removeProperty('--lg-refract-filter')
        topbar.removeAttribute('data-rim')
        topbar.removeAttribute('data-refract')
      }
      backdrop?.remove()
      backdrop = null
      svgDefsHost?.remove()
      svgDefsHost = null
      root?.remove()
      root = null
      refs = {}
      rimCache.clear()
    },
    onCoreEvent(kind) {
      if (kind === 'tab' || kind === 'detail' || kind === 'data') {
        syncView()
      }
    },
    render: {
      all() { syncView() },
      tasks() { scheduleOptics() },
      view() { syncView() }
    }
  }
}
