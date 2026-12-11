// v3「指挥舱」：一屏全景。左侧 58% 行式任务表（44px 行 + 行内展开详情），右侧 42% 上下文面板，
// 顶部 KPI 带；⌘K 命令面板 + Shift/⌘ 多选批量条。
// 表格行从 v1 已经渲染好的 #task-tree 卡片里克隆字段，因此筛选、分组、血缘展开与排序完全复用 v1 语义，
// 本主题不复制任何 v1 业务判断，只负责外壳、表格化与键盘效率。
export default function createTheme(ctx) {
  const {make,get,legacy,state,inbox,actions,api,toast,count,icon,fmtDuration}=ctx
  let root=null
  let refs={}
  const picked=new Set()
  let rightOpen=true
  let cmdkOpen=false
  let cmdkIndex=0
  let cmdkItems=[]
  let keyHandler=null
  let detailObserver=null

  const COLS=[['选择','v3-c-sel'],['状态','v3-c-status'],['标题','v3-c-title'],['执行者','v3-c-agent'],['当前卡点','v3-c-blocker'],['时长','v3-c-dur'],['用量','v3-c-tok'],['操作','v3-c-act']]

  function build(container) {
    root=make('div',null,'v3-root')

    const kpi=make('section',null,'v3-kpi')
    kpi.setAttribute('aria-label','关键指标')

    const main=make('div',null,'v3-main')

    const left=make('section',null,'v3-col v3-left')
    left.setAttribute('aria-label','任务')
    const leftHead=make('div',null,'v3-col-head')
    const leftTitle=make('span','工作台 · 任务','v3-col-title')
    const leftCount=make('span','','v3-count mono')
    const grow1=make('span',null,'v3-grow')
    const hint=make('span','Shift / ⌘ 点击行可多选','v3-hint')
    const cmdBtn=make('button',null,'v3-btn')
    cmdBtn.type='button'
    cmdBtn.setAttribute('aria-haspopup','dialog')
    cmdBtn.append(icon('search'),make('span','搜索任务'),make('kbd','⌘K'))
    cmdBtn.addEventListener('click',()=>openCmdk())
    leftHead.append(leftTitle,leftCount,grow1,hint,cmdBtn)
    const bar1=make('div',null,'v3-toolbar')
    const bar2=make('div',null,'v3-toolbar')
    const scroll=make('div',null,'v3-task-scroll')
    const emptyHost=make('div',null,'v3-empty-host')
    const host=make('div',null,'v3-hidden-host')
    host.hidden=true
    const table=make('table',null,'v3-table')
    table.setAttribute('aria-label','任务列表')
    const thead=make('thead')
    const headRow=make('tr')
    for(const [label,cls] of COLS) {
      const th=make('th',label,cls)
      th.scope='col'
      headRow.append(th)
    }
    thead.append(headRow)
    const tbody=make('tbody')
    table.append(thead,tbody)
    scroll.append(emptyHost,host,table)
    left.append(leftHead,bar1,bar2,scroll)

    const right=make('aside',null,'v3-col v3-right')
    right.setAttribute('aria-label','上下文')
    const rightHead=make('div',null,'v3-col-head')
    const rightTitle=make('span','上下文','v3-col-title')
    const tabSlot=make('div',null,'v3-tab-slot')
    const grow2=make('span',null,'v3-grow')
    const toggleBtn=make('button','收起','v3-btn ghost')
    toggleBtn.type='button'
    toggleBtn.addEventListener('click',()=>{rightOpen=!rightOpen;syncRight()})
    rightHead.append(rightTitle,tabSlot,grow2,toggleBtn)
    const panel=make('div',null,'v3-panel-scroll')
    const overview=make('div',null,'v3-overview')
    panel.append(overview)
    right.append(rightHead,panel)

    main.append(left,right)

    const batch=make('div',null,'v3-batch-bar')
    batch.hidden=true
    batch.setAttribute('role','region')
    batch.setAttribute('aria-label','批量操作')
    const batchCnt=make('span',null,'v3-batch-cnt')
    const batchN=make('b','0')
    batchCnt.append(document.createTextNode('已选 '),batchN,document.createTextNode(' 项'))
    const batchNormalize=make('button','批量整理标题','v3-btn primary')
    batchNormalize.type='button'
    batchNormalize.addEventListener('click',()=>void runNormalize())
    const batchExpand=make('button','展开子任务','v3-btn')
    batchExpand.type='button'
    batchExpand.addEventListener('click',()=>setBranchAll(true))
    const batchCollapse=make('button','折叠子任务','v3-btn')
    batchCollapse.type='button'
    batchCollapse.addEventListener('click',()=>setBranchAll(false))
    const batchClear=make('button','取消选择','v3-btn ghost')
    batchClear.type='button'
    batchClear.addEventListener('click',()=>clearPicks())
    batch.append(batchCnt,batchNormalize,batchExpand,batchCollapse,batchClear)

    const cmdk=make('div',null,'v3-cmdk')
    cmdk.hidden=true
    cmdk.setAttribute('role','dialog')
    cmdk.setAttribute('aria-modal','true')
    cmdk.setAttribute('aria-label','命令面板')
    const cmdkIn=make('div',null,'v3-cmdk-in')
    const cmdkInput=make('input',null,'v3-cmdk-input')
    cmdkInput.type='text'
    cmdkInput.placeholder='搜索任务标题 / 编号 / 执行者，或输入命令…'
    cmdkInput.autocomplete='off'
    cmdkInput.spellcheck=false
    cmdkInput.setAttribute('aria-label','搜索任务或命令')
    cmdkIn.append(icon('search'),cmdkInput)
    const cmdkList=make('div',null,'v3-cmdk-list')
    cmdkList.setAttribute('role','listbox')
    const cmdkFoot=make('div',null,'v3-cmdk-foot')
    cmdkFoot.append(make('span','↑ ↓ 选择'),make('span','↵ 执行'),make('span','Esc 关闭'))
    cmdk.append(cmdkIn,cmdkList,cmdkFoot)
    cmdkInput.addEventListener('input',()=>{cmdkIndex=0;renderCmdkList()})
    cmdk.addEventListener('click',e=>{if(e.target===cmdk) closeCmdk()})

    root.append(kpi,main,batch,cmdk)
    container.append(root)
    refs={kpi,main,left,leftHead,leftCount,bar1,bar2,scroll,emptyHost,host,table,tbody,right,rightHead,tabSlot,toggleBtn,panel,overview,batch,batchN,batchNormalize,batchExpand,batchCollapse,cmdk,cmdkInput,cmdkList}
  }

  function adoptLegacy() {
    legacy.adopt('metrics',refs.kpi)
    legacy.adopt('action-inbox',refs.bar1)
    legacy.adopt(document.querySelector('.wb-filter-box'),refs.bar2)
    legacy.adopt('task-filter-empty',refs.emptyHost)
    legacy.adopt('task-detail',refs.host)
    legacy.adopt('view-sweep',refs.panel)
    legacy.adopt('view-quotas',refs.panel)
    legacy.adopt('view-farm',refs.panel)
    legacy.adopt('main-tabs',refs.tabSlot)
  }

  // ── 任务表 ────────────────────────────────────────────────────────────────
  function taskIndex() {
    const m=new Map()
    for(const t of state().tasksData || []) {
      m.set(t.id,t)
      for(const j of t.collab_pipeline?.jobs || []) if(!m.has(j.id)) m.set(j.id,j)
    }
    return m
  }

  function collectRows() {
    const tree=get('task-tree')
    const rows=[]
    if(!tree) return rows
    const walk=(el,depth)=>{
      for(const child of el.children) {
        if(child.classList.contains('task-node')) rows.push({kind:'task',el:child,depth})
        else if(child.classList.contains('task-group-head')) rows.push({kind:'group',el:child})
        else if(child.classList.contains('lineage-tree')) walk(child,depth+1)
        else if(child.classList.contains('lineage-branch')) walk(child,depth)
        else rows.push({kind:'notice',el:child})
      }
    }
    walk(tree,0)
    return rows
  }

  function cell(cls,text) {
    const td=make('td',null,cls)
    if(text!==undefined && text!==null) td.textContent=String(text)
    return td
  }

  function spanRow(cls,source) {
    const tr=make('tr',null,cls)
    const td=make('td')
    td.colSpan=COLS.length
    td.append(source.cloneNode(true))
    tr.append(td)
    return tr
  }

  function buildTaskRow(node,depth,idx) {
    const id=node.dataset.taskId
    const t=idx.get(id)
    const tr=make('tr',null,'v3-row')
    tr.dataset.taskId=id
    tr.tabIndex=0
    const isSel=id===state().selectedTaskId
    tr.classList.toggle('is-sel',isSel)
    tr.setAttribute('aria-selected',String(isSel))
    tr.classList.toggle('is-picked',picked.has(id))

    const tdSel=cell('v3-c-sel')
    const cb=make('button',null,'v3-cb')
    cb.type='button'
    cb.setAttribute('role','checkbox')
    cb.setAttribute('aria-checked',String(picked.has(id)))
    cb.setAttribute('aria-label','选择任务')
    cb.append(make('i'))
    cb.addEventListener('click',e=>{e.stopPropagation();togglePick(id)})
    tdSel.append(cb)

    const tdSt=cell('v3-c-status')
    const st=node.querySelector('.card-status')
    if(st) tdSt.append(st.cloneNode(true))

    const tdTitle=cell('v3-c-title')
    tdTitle.style.setProperty('--v3-depth',String(depth))
    const titleEl=node.querySelector('.card-row1 .title')
    const title=make('div',titleEl ? titleEl.textContent : '','v3-title')
    if(titleEl?.title) title.title=titleEl.title
    tdTitle.append(title)
    const tags=node.querySelector('.card-row2-tags')
    if(tags?.childElementCount) tdTitle.append(tags.cloneNode(true))

    const tdAgent=cell('v3-c-agent')
    const left=node.querySelector('.card-row2-left')
    if(left) {
      const clone=left.cloneNode(true)
      clone.querySelector('.card-dur')?.remove()
      tdAgent.append(clone)
    }

    const blocker=node.querySelector('.card-blocker')
    const blockerText=blocker ? blocker.textContent : (t?.waiting_on || '')
    const tdBlk=cell('v3-c-blocker'+(blockerText ? '' : ' none'),blockerText || '—')
    if(blocker?.title) tdBlk.title=blocker.title

    const durEl=node.querySelector('.card-dur')
    const tdDur=cell('v3-c-dur mono',durEl ? durEl.textContent.replace(/^·\s*/,'') : fmtDuration(t?.duration_seconds))
    const tdTok=cell('v3-c-tok mono',t?.tokens_known==null ? '未知' : count(t.tokens_known))

    const tdAct=cell('v3-c-act')
    const toggle=node.querySelector('.child-toggle-btn')
    if(toggle) {
      const expanded=toggle.getAttribute('aria-expanded')==='true'
      const b=make('button',`${expanded?'▾':'▸'}${toggle.textContent.replace(/[▸▾]/g,'').trim()}`,'v3-btn ghost v3-row-act')
      b.type='button'
      b.title=toggle.title
      b.setAttribute('aria-expanded',String(expanded))
      b.addEventListener('click',e=>{e.stopPropagation();actions.toggleBranch(id)})
      tdAct.append(b)
    }
    const openBtn=make('button','详情','v3-btn ghost v3-row-act')
    openBtn.type='button'
    openBtn.title='展开 / 收起任务详情'
    openBtn.addEventListener('click',e=>{e.stopPropagation();actions.selectTask(id)})
    tdAct.append(openBtn)

    tr.append(tdSel,tdSt,tdTitle,tdAgent,tdBlk,tdDur,tdTok,tdAct)
    tr.addEventListener('click',e=>{
      if(e.shiftKey || e.metaKey || e.ctrlKey) {togglePick(id);return}
      actions.selectTask(id)
    })
    tr.addEventListener('keydown',e=>{
      if(e.key==='Enter' || e.key===' ') {e.preventDefault();actions.selectTask(id)}
    })
    return tr
  }

  function buildDetailRow() {
    const tr=make('tr',null,'v3-detail-row')
    const td=make('td')
    td.colSpan=COLS.length
    tr.append(td)
    return {tr,td}
  }

  function renderTable() {
    if(!refs.tbody) return
    const detail=get('task-detail')
    const idx=taskIndex()
    const rows=collectRows()
    const visible=new Set(rows.filter(r=>r.kind==='task').map(r=>r.el.dataset.taskId))
    for(const id of [...picked]) if(!visible.has(id)) picked.delete(id)
    const selId=state().selectedTaskId
    const frag=[]
    let detailHost=null
    let n=0
    for(const r of rows) {
      if(r.kind==='task') {
        frag.push(buildTaskRow(r.el,r.depth,idx))
        n++
        if(r.el.dataset.taskId===selId) {
          const d=buildDetailRow()
          frag.push(d.tr)
          detailHost=d.td
        }
      } else if(r.kind==='group') {
        frag.push(spanRow('v3-group-row',r.el))
      } else {
        frag.push(spanRow('v3-notice-row',r.el))
      }
    }
    const jarvisActive=Boolean(detail && detail.classList.contains('jarvis-inline-host'))
    if(!detailHost && jarvisActive) {
      const d=buildDetailRow()
      frag.push(d.tr)
      detailHost=d.td
    }
    refs.tbody.replaceChildren(...frag)
    if(detail) (detailHost && (!detail.hidden || jarvisActive) ? detailHost : refs.host).append(detail)
    refs.leftCount.textContent=n ? `${n} 项` : ''
    syncBatch()
  }

  function syncSelection() {
    if(!refs.tbody) return
    const detail=get('task-detail')
    const selId=state().selectedTaskId
    for(const tr of refs.tbody.querySelectorAll('.v3-row')) {
      const on=tr.dataset.taskId===selId
      tr.classList.toggle('is-sel',on)
      tr.setAttribute('aria-selected',String(on))
    }
    const row=selId ? refs.tbody.querySelector(`.v3-row[data-task-id="${CSS.escape(selId)}"]`) : null
    const jarvisActive=Boolean(detail && detail.classList.contains('jarvis-inline-host'))
    const showDetail=Boolean(detail && (!detail.hidden || jarvisActive) && (row || jarvisActive))
    const existing=refs.tbody.querySelector('.v3-detail-row')
    if(showDetail) {
      if(existing && existing.contains(detail) && (row ? row.nextElementSibling===existing : existing.parentNode===refs.tbody)) {
        return
      }
      existing?.remove()
      const {tr,td}=buildDetailRow()
      if(row) row.after(tr)
      else refs.tbody.append(tr)
      td.append(detail)
    } else {
      existing?.remove()
      if(detail && detail.parentNode!==refs.host) refs.host.append(detail)
    }
  }

  // ── 多选与批量条 ──────────────────────────────────────────────────────────
  function togglePick(id) {
    if(picked.has(id)) picked.delete(id)
    else picked.add(id)
    for(const tr of refs.tbody?.querySelectorAll('.v3-row') || []) {
      const on=picked.has(tr.dataset.taskId)
      tr.classList.toggle('is-picked',on)
      tr.querySelector('.v3-cb')?.setAttribute('aria-checked',String(on))
    }
    syncBatch()
  }
  function clearPicks() {
    picked.clear()
    for(const tr of refs.tbody?.querySelectorAll('.v3-row') || []) {
      tr.classList.remove('is-picked')
      tr.querySelector('.v3-cb')?.setAttribute('aria-checked','false')
    }
    syncBatch()
  }
  function syncBatch() {
    if(!refs.batch) return
    const n=picked.size
    refs.batch.hidden=n===0
    refs.batchN.textContent=String(n)
    refs.batchNormalize.hidden=state().authMode!=='exec'
  }
  async function runNormalize() {
    const ids=[...picked]
    if(!ids.length) return
    refs.batchNormalize.disabled=true
    try {
      const r=await api('/api/console/tasks/normalize-titles',{method:'POST',body:{ids}})
      toast(`已整理 ${r?.changed ?? 0} 个标题，跳过 ${r?.skipped ?? 0} 个`,'ok')
      await actions.refreshTasks()
    } catch(err) {
      toast(`批量整理失败：${err?.message || '未知错误'}`,'err')
    } finally {
      refs.batchNormalize.disabled=false
    }
  }
  function setBranchAll(open) {
    const tree=get('task-tree')
    if(!tree) return
    for(const id of picked) {
      const btn=tree.querySelector(`.task-node[data-task-id="${CSS.escape(id)}"] .child-toggle-btn`)
      if(!btn) continue
      if((btn.getAttribute('aria-expanded')==='true')!==open) btn.click()
    }
  }

  // ── 右栏 ──────────────────────────────────────────────────────────────────
  function syncRight() {
    if(!root) return
    const tab=state().activeTab || 'tasks'
    root.dataset.tab=tab
    root.dataset.right=rightOpen ? 'open' : 'closed'
    refs.toggleBtn.textContent=rightOpen ? '收起' : '展开'
    refs.toggleBtn.title=rightOpen ? '收起上下文面板，把任务表铺满' : '展开上下文面板'
    refs.right.classList.toggle('is-collapsed',!rightOpen)
    refs.overview.hidden=tab!=='tasks'
  }

  function ovSection(title) {
    return make('h3',title,'v3-ov-h')
  }

  function renderOverview() {
    if(!refs.overview) return
    const items=inbox() || []
    const nodes=Array.isArray(state().nodesData) ? state().nodesData : []
    const online=nodes.filter(n=>n && n.online!==false).length
    const body=make('div',null,'v3-ov-body')
    body.append(ovSection('需要你'))
    if(!items.length) {
      body.append(make('p','当前没有需要你处理的事项','v3-ov-line'))
    } else {
      const list=make('div',null,'v3-ov-list')
      for(const it of items) {
        const b=make('button',null,`v3-ov-item tone-${it.tone}`)
        b.type='button'
        b.title=it.tasks ? `${it.label} ${it.count} 项 · 点击筛选到工作台` : `${it.label} ${it.count} 项 · 点击前往查看`
        b.append(make('span',it.label,'v3-ov-label'),make('span',String(it.count),'v3-ov-n'))
        b.addEventListener('click',()=>actions.openInboxTarget(it))
        list.append(b)
      }
      body.append(list)
    }
    body.append(ovSection('执行节点'))
    body.append(make('p',nodes.length ? `${online} / ${nodes.length} 在线` : '暂无节点数据','v3-ov-line'))
    body.append(ovSection('本主题'))
    body.append(make('p','指挥舱：一屏看全任务表与上下文。⌘K 搜索任务或执行命令，Shift / ⌘ 点击行可多选后批量处理。','v3-ov-line'))
    refs.overview.replaceChildren(make('h2','全景','v3-ov-title'),body)
  }

  // ── ⌘K 命令面板 ───────────────────────────────────────────────────────────
  function commandList() {
    return [
      {label:'新建任务',hint:'N',run:()=>actions.toggleComposer(true)},
      {label:'刷新全部数据',hint:'R',run:()=>{void actions.refreshAll({silent401:true})}},
      {label:'切换到 工作台 · 任务',hint:'1',run:()=>actions.switchTab('tasks')},
      {label:'切换到 巡检',hint:'2',run:()=>actions.switchTab('sweep')},
      {label:'切换到 额度',hint:'3',run:()=>actions.switchTab('quotas')},
      {label:'切换到 节点',hint:'4',run:()=>actions.switchTab('farm')},
      {label:'切换为深色',hint:'◐',run:()=>actions.setMode('dark')},
      {label:'切换为浅色',hint:'◑',run:()=>actions.setMode('light')},
      {label:'跟随系统明暗',hint:'◒',run:()=>actions.setMode('system')},
      ...ctx.themes().map(th=>({label:`切换主题 ${th.label}`,hint:th.id,run:()=>{void actions.switchTheme(th.id)}}))
    ]
  }
  function buildCmdkItems(q) {
    const norm=q.trim().toLowerCase()
    const items=[]
    for(const c of commandList()) {
      if(!norm || c.label.toLowerCase().includes(norm)) items.push({kind:'cmd',label:c.label,hint:c.hint,run:c.run})
    }
    let n=0
    for(const t of state().tasksData || []) {
      if(n>=12) break
      const hay=`${t.title || ''} ${t.id || ''} ${t.assignee || ''}`.toLowerCase()
      if(norm && !hay.includes(norm)) continue
      items.push({kind:'task',label:t.title || t.id,hint:`#${String(t.id).slice(0,6)}`,run:()=>actions.selectTask(t.id)})
      n++
    }
    return items
  }
  function renderCmdkList() {
    if(!refs.cmdkList) return
    cmdkItems=buildCmdkItems(refs.cmdkInput.value)
    if(cmdkIndex>=cmdkItems.length) cmdkIndex=Math.max(0,cmdkItems.length-1)
    const frag=[]
    cmdkItems.forEach((it,i)=>{
      const b=make('button',null,`v3-cmdk-item${i===cmdkIndex?' is-active':''}`)
      b.type='button'
      b.setAttribute('role','option')
      b.setAttribute('aria-selected',String(i===cmdkIndex))
      b.append(make('span',it.label,'v3-cmdk-label'),make('span',it.hint || '','v3-cmdk-hint'))
      b.addEventListener('click',()=>runCmdkItem(it))
      frag.push(b)
    })
    if(!frag.length) frag.push(make('div','没有匹配的任务或命令','v3-cmdk-empty'))
    refs.cmdkList.replaceChildren(...frag)
    refs.cmdkList.querySelector('.is-active')?.scrollIntoView({block:'nearest'})
  }
  function runCmdkItem(it) {
    if(!it) return
    closeCmdk()
    it.run()
  }
  function openCmdk() {
    if(!refs.cmdk) return
    cmdkOpen=true
    cmdkIndex=0
    refs.cmdk.hidden=false
    refs.cmdkInput.value=''
    renderCmdkList()
    refs.cmdkInput.focus()
  }
  function closeCmdk() {
    if(!refs.cmdk) return
    cmdkOpen=false
    refs.cmdk.hidden=true
  }
  function onKey(e) {
    if((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==='k') {
      e.preventDefault()
      if(cmdkOpen) closeCmdk()
      else openCmdk()
      return
    }
    if(!cmdkOpen) return
    if(e.key==='Escape') {e.preventDefault();closeCmdk();return}
    if(e.key==='ArrowDown') {e.preventDefault();cmdkIndex=Math.min(cmdkIndex+1,cmdkItems.length-1);renderCmdkList()}
    else if(e.key==='ArrowUp') {e.preventDefault();cmdkIndex=Math.max(cmdkIndex-1,0);renderCmdkList()}
    else if(e.key==='Enter') {e.preventDefault();runCmdkItem(cmdkItems[cmdkIndex])}
  }

  return {
    id:'v3',
    mount(container) {
      build(container)
      adoptLegacy()
      syncRight()
      renderOverview()
      renderTable()
      keyHandler=e=>onKey(e)
      window.addEventListener('keydown',keyHandler)
      const detail=get('task-detail')
      if(detail && typeof MutationObserver==='function') {
        detailObserver=new MutationObserver(()=>syncSelection())
        detailObserver.observe(detail,{attributes:true,attributeFilter:['hidden','class']})
      }
    },
    unmount() {
      if(keyHandler) window.removeEventListener('keydown',keyHandler)
      keyHandler=null
      detailObserver?.disconnect()
      detailObserver=null
      cmdkOpen=false
      picked.clear()
      root?.remove()
      root=null
      refs={}
    },
    onCoreEvent(kind) {
      if(kind==='tab') syncRight()
      else if(kind==='tasks') {renderTable();renderOverview()}
      else if(kind==='detail') syncSelection()
      else if(kind==='data') {renderOverview();syncRight()}
    },
    render:{
      all() {syncRight();renderOverview();renderTable()},
      tasks() {syncSelection()},
      view() {syncRight();renderOverview()}
    }
  }
}
