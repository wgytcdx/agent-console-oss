import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import createThemeV5 from '../src/dashboard/themes/v5/theme.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')

test('v5 液态玻璃主题注册完整且完全保留 v1–v4', () => {
  const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')
  const server = fs.readFileSync(path.join(repoRoot, 'hub', 'src', 'server.mjs'), 'utf8')
  const css = fs.readFileSync(path.join(dashDir, 'themes', 'v5', 'theme.css'), 'utf8')

  for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) {
    assert.ok(html.includes(`data-v="${id}"`), `dashboard.html #seg-theme 应包含 ${id} 按钮`)
    assert.match(js, new RegExp(`${id}:\\{id:'${id}'`), `THEME_REGISTRY 应保留并注册 ${id}`)
  }
  assert.ok(js.includes("v5:{id:'v5',label:'v5 · 液态玻璃',ready:true,css:'/themes/v5/theme.css',module:'/themes/v5/theme.js'}"))
  assert.ok(server.includes("'/themes/v5/theme.css':['themes/v5/theme.css','text/css; charset=utf-8']"))
  assert.ok(server.includes("'/themes/v5/theme.js':['themes/v5/theme.js','text/javascript; charset=utf-8']"))

  // CSS strictly scoped & includes aurora orbs + dark/light + reduced transparency fallback
  assert.ok(css.includes('html[data-theme="v5"]'))
  assert.ok(css.includes('html[data-theme="v5"][data-style][data-mode="dark"]'), 'dark tokens must outrank [data-style=*][data-mode=dark]')
  assert.ok(css.includes('html[data-theme="v5"][data-style][data-mode="light"]'), 'light tokens must outrank [data-style=*][data-mode=light]')
  assert.ok(css.includes('.v5-orb-1') && css.includes('.v5-orb-2') && css.includes('.v5-orb-3'))
  assert.ok(css.includes('prefers-reduced-transparency: reduce'))
  // Regression guards from Pass 1 & Pass 2 visual walkthroughs
  assert.ok(!css.includes('var(--lg-refract-filter, none)'), 'must not emit invalid `none blur(...)` backdrop-filter fallback')
  assert.ok(css.includes('[data-refract="1"]'), 'refraction filter must be opt-in via [data-refract="1"]')
  assert.ok(css.includes('html[data-theme="v5"] .v5-stage .detail-card'), 'workbench detail-card must be frameless inside .v5-stage')
  assert.ok(css.includes('html[data-theme="v5"] .hv-card') && css.includes('backdrop-filter: none;'), 'inner .hv-card must not nest backdrop-filter blur')
  assert.ok(css.includes('white-space: nowrap;') && css.includes('.hv-order'), '.hv-order badges must stay single-line')
  assert.ok(css.includes('--lg-popover:') && css.includes('@media (max-width: 640px)'), 'popovers and <=640px mobile layout must be hardened')
})

test('v5 液态玻璃主题模块挂载、容器接管与卸载清理无残留', () => {
  const created = []
  const adopted = []
  const listeners = []

  function makeEl(tag, text = null, cls = null) {
    const attrs = new Map()
    const classes = new Set((cls || '').split(/\s+/).filter(Boolean))
    const styles = new Map()
    const children = []
    let removed = false
    const el = {
      tagName: tag.toUpperCase(),
      textContent: text || '',
      dataset: {},
      hidden: false,
      style: {
        setProperty: (k, v) => styles.set(k, v),
        removeProperty: k => styles.delete(k),
        getPropertyValue: k => styles.get(k) || ''
      },
      classList: {
        contains: c => classes.has(c),
        add: c => classes.add(c),
        remove: c => classes.delete(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      removeAttribute: k => attrs.delete(k),
      append: (...nodes) => children.push(...nodes),
      prepend: (...nodes) => children.unshift(...nodes),
      querySelector: () => null,
      replaceChildren: () => { children.length = 0 },
      addEventListener: () => {},
      getBoundingClientRect: () => ({width: 0, height: 0}),
      remove: () => { removed = true },
      get _removed() { return removed },
      get _children() { return children },
      get _styles() { return styles }
    }
    created.push(el)
    return el
  }

  const topbar = makeEl('header', null, 'topbar')
  const body = makeEl('body')
  const mountHost = makeEl('div')
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  const prevRO = globalThis.ResizeObserver
  const prevMO = globalThis.MutationObserver

  try {
    globalThis.document = {
      body,
      documentElement: {dataset: {mode: 'dark', theme: 'v5'}, classList: {contains: () => false}},
      createElement: tag => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      querySelector: sel => (sel === '.topbar' ? topbar : sel === '.wb-filter-box' ? {id: 'wb-filter-box'} : null),
      addEventListener: (ev, fn) => listeners.push([ev, fn]),
      removeEventListener: (ev, fn) => {
        const idx = listeners.findIndex(([e, f]) => e === ev && f === fn)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    }
    globalThis.window = {devicePixelRatio: 2, addEventListener: () => {}, removeEventListener: () => {}}
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}
    globalThis.ResizeObserver = undefined
    globalThis.MutationObserver = undefined

    let activeTab = 'tasks'
    const theme = createThemeV5({
      make: makeEl,
      get: () => null,
      legacy: {adopt: (target, dest) => adopted.push({target, dest})},
      state: () => ({activeTab}),
      actions: {setMode: () => {}, refreshAll: () => {}}
    })

    assert.equal(theme.id, 'v5')
    theme.mount(mountHost)

    // Adopted all 9 legacy v1 containers
    assert.equal(adopted.length, 9)
    assert.deepEqual(
      adopted.map(a => (typeof a.target === 'string' ? a.target : a.target?.id)),
      ['main-tabs', 'wb-filter-box', 'task-tree', 'action-inbox', 'task-filter-empty', 'task-detail', 'view-sweep', 'view-quotas', 'view-farm']
    )

    // Switching tab toggles tasksView / otherView visibility
    activeTab = 'sweep'
    theme.onCoreEvent('tab')
    const rootEl = mountHost._children[0]
    assert.equal(rootEl.dataset.tab, 'sweep')
    assert.equal(rootEl._children[1].hidden, true)
    assert.equal(rootEl._children[2].hidden, false)

    // Unmount cleans up backdrop, svg defs, root, listeners, and topbar overrides
    theme.unmount()
    assert.equal(listeners.length, 0, 'unmount 必须注销所有 document 监听器')
    assert.equal(rootEl._removed, true, 'unmount 必须移除 v5-root')
    assert.equal(body._children.every(c => c._removed), true, 'unmount 必须移除极光背景与 SVG filter defs')
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    globalThis.ResizeObserver = prevRO
    globalThis.MutationObserver = prevMO
  }
})
