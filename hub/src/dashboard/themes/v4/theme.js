// v4「纸感」：把控制台当成一份可操作的文档 —— 左侧 56px 图标导航、280px 目录、≤760px 阅读流正文、
// 右侧浮动小节目录；去掉卡片与圆角，用留白、字重和 1px 细线建立层级，底部固定操作条。
// 目录、正文与其余三个 Tab 仍然沿用 v1 已经在渲染的容器（搬运容器而非子节点），
// 本主题只负责外壳、阅读流排版与目录生成，不复制任何 v1 渲染逻辑。
export default function createTheme(ctx) {
  const {make,get,legacy,state,actions,icon}=ctx
  let root=null
  let refs={}
  let tocObserver=null
  let currentTocHost=null

  const TAB_TITLES={tasks:'工作台',sweep:'巡检',quotas:'额度',farm:'节点'}
  const TAB_LEDES={
    tasks:'目录在左、正文在右；未选中任务时正文区显示「待我处理」分桶。',
    sweep:'每小时智能巡检的结论与待立项建议，按小节阅读。',
    quotas:'供应商额度、免费池与运行台账；关键指标在页首。',
    farm:'执行节点、构建状态与策略开关。'
  }

  function build(container) {
    root=make('div',null,'v4-root')

    const rail=make('nav',null,'v4-rail')
    rail.setAttribute('aria-label','主导航')
    const mark=make('div','台','v4-rail-mark')
    mark.setAttribute('aria-hidden','true')
    const tabSlot=make('div',null,'v4-tab-slot')
    const modeBtn=make('button',null,'v4-rail-theme')
    modeBtn.type='button'
    modeBtn.title='切换明暗模式'
    modeBtn.setAttribute('aria-label','切换明暗模式')
    modeBtn.append(icon('star'),make('span','明暗'))
    modeBtn.addEventListener('click',()=>{
      const cur=document.documentElement.dataset.mode==='light' ? 'dark' : 'light'
      actions.setMode(cur)
    })
    rail.append(mark,tabSlot,modeBtn)

    const page=make('div',null,'v4-page')
    const wrap=make('div',null,'v4-wrap')
    const head=make('header',null,'v4-pagehead')
    const headMain=make('div',null,'v4-ph-main')
    const title=make('h1','工作台','v4-ph-title')
    const lede=make('p','','v4-ph-lede')
    const meta=make('p','','v4-ph-meta')
    headMain.append(title,lede,meta)
    head.append(headMain)

    const tasksView=make('section',null,'v4-view v4-view-tasks')
    tasksView.setAttribute('aria-label','工作台')
    const dir=make('aside',null,'v4-dir')
    dir.setAttribute('aria-label','任务目录')
    const main=make('div',null,'v4-main')
    const inboxHost=make('div',null,'v4-inbox')
    const emptyHost=make('div',null,'v4-empty-host')
    const docHost=make('div',null,'v4-doc')
    main.append(inboxHost,emptyHost,docHost)
    const tocTasks=make('nav',null,'v4-toc')
    tocTasks.setAttribute('aria-label','正文目录')
    tasksView.append(dir,main,tocTasks)

    const otherView=make('section',null,'v4-view v4-view-other')
    otherView.setAttribute('aria-label','其余视图')
    const vmain=make('div',null,'v4-v-main')
    const tocOther=make('nav',null,'v4-toc')
    tocOther.setAttribute('aria-label','本页目录')
    otherView.append(vmain,tocOther)

    const actionbar=make('div',null,'v4-actionbar')
    actionbar.setAttribute('role','region')
    actionbar.setAttribute('aria-label','操作条')
    const abCtx=make('p','','v4-ab-ctx')
    const abSec=make('button','刷新','v4-btn')
    abSec.type='button'
    abSec.addEventListener('click',()=>{void actions.refreshAll({silent401:true})})
    const abPri=make('button','＋ 新建任务','v4-btn primary')
    abPri.type='button'
    abPri.addEventListener('click',()=>actions.toggleComposer(true))
    actionbar.append(abCtx,abSec,abPri)

    wrap.append(head,tasksView,otherView)
    page.append(wrap,actionbar)
    root.append(rail,page)
    container.append(root)
    refs={rail,tabSlot,modeBtn,page,wrap,head,title,lede,meta,tasksView,dir,main,inboxHost,emptyHost,docHost,tocTasks,otherView,vmain,tocOther,actionbar,abCtx,abSec,abPri}
  }

  function adoptLegacy() {
    legacy.adopt('main-tabs',refs.tabSlot)
    legacy.adopt(document.querySelector('.wb-filter-box'),refs.dir)
    legacy.adopt('task-tree',refs.dir)
    legacy.adopt('action-inbox',refs.inboxHost)
    legacy.adopt('task-filter-empty',refs.emptyHost)
    legacy.adopt('task-detail',refs.docHost)
    legacy.adopt('view-sweep',refs.vmain)
    legacy.adopt('view-quotas',refs.vmain)
    legacy.adopt('view-farm',refs.vmain)
  }

  // ── 小节目录 ──────────────────────────────────────────────────────────────
  function collectToc(source) {
    const out=[]
    if(!source) return out
    const seen=new Set()
    for(const el of source.querySelectorAll('h2, h3, .sub-tab')) {
      if(!el.textContent) continue
      if(el.getClientRects().length===0) continue
      const label=el.textContent.replace(/\s+/g,' ').trim()
      if(!label || seen.has(label)) continue
      seen.add(label)
      out.push({label,el,kind:el.classList.contains('sub-tab') ? 'tab' : (el.tagName==='H3' ? 'sub' : 'sec')})
    }
    return out
  }
  function setActiveToc(host,index) {
    host.querySelectorAll('.v4-toc-a').forEach((b,i)=>b.classList.toggle('is-on',i===index))
  }
  function renderToc(host,source,emptyText) {
    if(!host) return
    const items=collectToc(source)
    const frag=[make('span','本页目录','v4-toc-t')]
    if(!items.length) {
      frag.push(make('span',emptyText,'v4-toc-empty'))
      host.replaceChildren(...frag)
      host._items=[]
      return
    }
    items.forEach((it,i)=>{
      const b=make('button',it.label,`v4-toc-a${i===0 ? ' is-on' : ''}${it.kind==='sub' ? ' is-sub' : ''}`)
      b.type='button'
      b.addEventListener('click',()=>{
        if(it.kind==='tab') it.el.click()
        else it.el.scrollIntoView({behavior:'smooth',block:'start'})
        setActiveToc(host,i)
      })
      frag.push(b)
    })
    host.replaceChildren(...frag)
    host._items=items
  }
  function observeToc(host) {
    tocObserver?.disconnect()
    tocObserver=null
    currentTocHost=host
    const items=host?._items || []
    if(!items.length || typeof IntersectionObserver==='undefined') return
    tocObserver=new IntersectionObserver(entries=>{
      for(const e of entries) {
        if(!e.isIntersecting) continue
        const i=items.findIndex(x=>x.el===e.target)
        if(i>=0) setActiveToc(host,i)
      }
    },{rootMargin:'-8% 0px -72% 0px',threshold:0})
    for(const it of items) if(it.kind!=='tab') tocObserver.observe(it.el)
  }

  function syncView() {
    if(!root) return
    const tab=state().activeTab || 'tasks'
    root.dataset.tab=tab
    refs.title.textContent=TAB_TITLES[tab] || tab
    refs.lede.textContent=TAB_LEDES[tab] || ''
    refs.tasksView.hidden=tab!=='tasks'
    refs.otherView.hidden=tab==='tasks'
    const collected=document.getElementById('collected')
    refs.meta.textContent=collected?.textContent?.trim() || ''
    refreshToc()
    renderActionBar()
  }

  function refreshToc() {
    if(!root) return
    const tab=state().activeTab || 'tasks'
    if(tab==='tasks') {
      renderToc(refs.tocTasks,get('task-detail'),'选中一条任务后显示正文小节。')
      observeToc(refs.tocTasks)
    } else {
      renderToc(refs.tocOther,get('view-'+tab),'本页暂无小节。')
      observeToc(refs.tocOther)
    }
  }

  function renderActionBar() {
    if(!refs.abCtx) return
    const tab=state().activeTab || 'tasks'
    if(tab!=='tasks') {
      refs.abCtx.textContent=`${TAB_TITLES[tab]||tab} · ${TAB_LEDES[tab]||''}`
      return
    }
    const sel=state().selectedTaskId
    const t=(state().tasksData || []).find(x=>x.id===sel)
    if(t) {
      refs.abCtx.replaceChildren(make('b',t.title || t.id),document.createTextNode(` · ${t.status || '未知状态'}`))
    } else {
      refs.abCtx.textContent='未选中任务：从左侧目录选择一条，或直接新建。'
    }
  }

  return {
    id:'v4',
    mount(container) {
      build(container)
      adoptLegacy()
      syncView()
    },
    unmount() {
      tocObserver?.disconnect()
      tocObserver=null
      currentTocHost=null
      root?.remove()
      root=null
      refs={}
    },
    onCoreEvent(kind) {
      if(kind==='tab') syncView()
      else if(kind==='detail' || kind==='data') {refreshToc();renderActionBar()}
      else if(kind==='tasks') {renderActionBar()}
    },
    render:{
      all() {syncView()},
      tasks() {renderActionBar();refreshToc()},
      view() {syncView()}
    }
  }
}
