// v2「聚焦」：三栏（任务栏 / 详情 / 上下文），颜色只留给「需要你」的东西。
// 任务树、筛选区、待我处理条、详情与另外三个 Tab 的内容都沿用 v1 已经在渲染的容器，
// 通过 ctx.legacy.adopt 整体搬运（搬运容器而非子节点，v1 的 get()/querySelector 全部继续有效）。
// 本主题只负责外壳、布局与视觉收敛，不复制任何 v1 渲染逻辑。
export default function createTheme(ctx) {
  const {make,legacy,state,inbox,actions}=ctx
  let root=null
  let refs={}

  function build(container) {
    root=make('div',null,'v2-root')
    const nav=make('div',null,'v2-nav')
    const nextbar=make('div',null,'v2-nextbar')
    const grid=make('div',null,'v2-grid')
    const rail=make('aside',null,'v2-rail')
    rail.setAttribute('aria-label','任务列表')
    const railFilter=make('div',null,'v2-rail-filter')
    const railList=make('div',null,'v2-rail-list')
    rail.append(railFilter,railList)
    const main=make('section',null,'v2-main')
    main.setAttribute('aria-label','主内容')
    const mainDetail=make('div',null,'v2-main-detail')
    const mainAlt=make('div',null,'v2-main-alt')
    main.append(mainDetail,mainAlt)
    const side=make('aside',null,'v2-ctx')
    side.setAttribute('aria-label','上下文')
    grid.append(rail,main,side)
    root.append(nav,nextbar,grid)
    container.append(root)
    refs={nav,nextbar,rail,railFilter,railList,main,mainDetail,mainAlt,side}
  }

  function adoptLegacy() {
    legacy.adopt('main-tabs',refs.nav)
    legacy.adopt('action-inbox',refs.nextbar)
    legacy.adopt(document.querySelector('.wb-filter-box'),refs.railFilter)
    legacy.adopt('task-tree',refs.railList)
    legacy.adopt('task-detail',refs.mainDetail)
    legacy.adopt('view-sweep',refs.mainAlt)
    legacy.adopt('view-quotas',refs.mainAlt)
    legacy.adopt('view-farm',refs.mainAlt)
  }

  function syncTab() {
    if(root) root.dataset.tab=state().activeTab || 'tasks'
  }

  function contextSection(title) {
    const h=make('h3',title,'v2-ctx-h')
    return h
  }

  function renderContext() {
    if(!refs.side) return
    const items=inbox() || []
    const nodes=Array.isArray(state().nodesData) ? state().nodesData : []
    const online=nodes.filter(n=>n && n.online!==false).length
    const body=make('div',null,'v2-ctx-body')
    body.append(contextSection('需要你'))
    if(!items.length) {
      body.append(make('p','当前没有需要你处理的事项','v2-ctx-empty'))
    } else {
      const list=make('div',null,'v2-ctx-list')
      for(const it of items) {
        const b=make('button',null,`v2-ctx-item tone-${it.tone}`)
        b.type='button'
        b.title=it.tasks ? `${it.label} ${it.count} 项 · 点击筛选到工作台` : `${it.label} ${it.count} 项 · 点击前往查看`
        b.append(make('span',it.label,'v2-ctx-label'),make('span',String(it.count),'v2-ctx-n'))
        b.addEventListener('click',()=>actions.openInboxTarget(it))
        list.append(b)
      }
      body.append(list)
    }
    body.append(contextSection('执行节点'))
    body.append(make('p',nodes.length ? `${online} / ${nodes.length} 在线` : '暂无节点数据','v2-ctx-line'))
    body.append(contextSection('本主题'))
    body.append(make('p','三栏聚焦：任务栏只保留状态与标题，其余信息降噪。','v2-ctx-line'))
    refs.side.replaceChildren(make('h2','上下文','v2-ctx-title'),body)
  }

  return {
    id:'v2',
    mount(container) {
      build(container)
      adoptLegacy()
      syncTab()
      renderContext()
    },
    unmount() {
      root?.remove()
      root=null
      refs={}
    },
    onCoreEvent(kind) {
      if(kind==='tab') syncTab()
      if(kind==='tasks' || kind==='detail' || kind==='data') renderContext()
    },
    render:{
      all() {syncTab();renderContext()},
      tasks() {renderContext()},
      view() {syncTab()}
    }
  }
}
