const get=id=>document.getElementById(id)
const root=document.documentElement
// Quiet UI: decorative emoji become 15px line icons (currentColor); plain-text surfaces (toast, OS notification, markdown) drop them
const ICON_PATHS={plug:'<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  plus:'<path d="M5 12h14M12 5v14"/>',
  bell:'<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  flag:'<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  alert:'<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>',
  zap:'<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  spark:'<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/>',
  bot:'<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M12 8V4H8M2 14h2M20 14h2M9 13v2M15 13v2"/>',
  folder:'<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  branch:'<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  check:'<path d="M20 6 9 17l-5-5"/>',
  x:'<path d="M18 6 6 18M6 6l12 12"/>',
  refresh:'<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  search:'<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  package:'<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
  download:'<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  lock:'<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  send:'<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  image:'<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  film:'<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/>',
  repeat:'<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>',
  file:'<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>',
  filetext:'<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
  puzzle:'<path d="M14 4a2 2 0 1 0-4 0v2H6v4h2a2 2 0 1 1 0 4H6v4h4v-2a2 2 0 1 1 4 0v2h4v-4h-2a2 2 0 1 1 0-4h2V6h-4z"/>',
  globe:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  monitor:'<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  phone:'<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
  terminal:'<path d="m4 17 6-6-6-6M12 19h8"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  mountain:'<path d="m8 3 4 8 5-5 5 15H2z"/>',
  camera:'<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/>',
  bag:'<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><path d="M3 6h18M16 10a4 4 0 0 1-8 0"/>',
  code:'<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
  pen:'<path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
  shuffle:'<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4M2 6h1.9c1.5 0 2.9.9 3.6 2.2M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>',
  scale:'<path d="M12 3v18M5 21h14M3 7h18M6 7l-3 7a3 3 0 0 0 6 0zM18 7l-3 7a3 3 0 0 0 6 0z"/>',
  volume:'<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14"/>',
  mute:'<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>',
  clipboard:'<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
  party:'<path d="M20 6 9 17l-5-5"/>'}
const ICON_TOKEN=/^:([a-z]+):[ \t]*/
const LEADING_EMOJI=ICON_TOKEN
const icon=name=>{
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('class','ic'); svg.setAttribute('aria-hidden','true')
  svg.innerHTML=ICON_PATHS[name] || ''
  return svg
}
const stripLeadingEmoji=text=>typeof text==='string' ? text.replace(ICON_TOKEN,'').replace(/^[\p{Extended_Pictographic}\u2600-\u26FF\u2700-\u27BF]\uFE0F?[ \t]*/u,'') : text
const setIconText=(el,text)=>{
  const m=ICON_TOKEN.exec(text)
  if(!m || !ICON_PATHS[m[1]]) {el.textContent=text; return el}
  if(el.tagName==='OPTION') {el.textContent=text.slice(m[0].length); return el}
  const rest=text.slice(m[0].length)
  el.replaceChildren(icon(m[1]),...(rest ? [document.createTextNode(' '+rest)] : []))
  return el
}
const make=(tagName,value,cls)=>{
  const el=document.createElement(tagName)
  if(value!==null && value!==undefined) setIconText(el,String(value))
  if(cls) el.className=cls
  return el
}
const format=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2})
let identityLabels={
  agents:{
    alice:'远端协同',whale:'DSH',dsh:'DSH',codex:'Codex',dot:'本机 Codex',antigravity:'Antigravity',
    gemini:'Gemini',claude:'Claude(Anti)',grok:'Grok','cloudbase-image':'CloudBase 混元',
    'codex-plan':'Codex 方案','codex-review':'Codex 审查',
    'gemini-plan':'Gemini 方案','claude-plan':'Claude(Anti) 方案',admin:'管理员',hub:'Hub'
  },
  providers:{
    'codex-pool':'Codex 共享池',
    'codex-sub':'Codex 订阅账户',
    'codex-magpie':'Codex 网关',
    'dsh-magpie':'DSH 网关',
    'remote-collab':'远端协同通道',
    direct:'OpenAI 兼容直连'
  }
}
const count=n=>n==null?'未知':format.format(n)
const fullDateTimePartsFmt=new Intl.DateTimeFormat('en-CA',{
  timeZone:'Asia/Shanghai',
  year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',
  hour12:false
})
const formatFullDateTime=ts=>{
  if(!ts) return '未知'
  const d=ts instanceof Date ? ts : new Date(ts)
  if(Number.isNaN(+d)) return String(ts)
  const p={}
  for(const x of fullDateTimePartsFmt.formatToParts(d)) p[x.type]=x.value
  const hh=p.hour==='24'?'00':p.hour
  return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute}:${p.second}`
}
const time=formatFullDateTime
const localTime=formatFullDateTime
const fmtDuration=sec=>{
  if(sec===null || sec===undefined || !Number.isFinite(sec)) return '未启动'
  if(sec<60) return `${Math.round(sec)}s`
  const m=Math.floor(sec/60), s=Math.round(sec%60)
  if(m<60) return s?`${m}m ${s}s`:`${m}m`
  const h=Math.floor(m/60), rm=m%60
  return `${h}h ${rm}m`
}
const agentLabel=id=>identityLabels.agents?.[id] || (id ? String(id) : '待分派')
const providerLabel=id=>identityLabels.providers?.[id] || (id ? String(id) : '未知渠道')
const applyIdentityLabels=labels=>{
  if(!labels || typeof labels!=='object') return
  for(const group of ['agents','providers']) {
    if(labels[group] && typeof labels[group]==='object') identityLabels[group]={...identityLabels[group],...labels[group]}
  }
  const assigneeSuffix={
    whale:'(免费主力)',
    dot:'(全接口权限)',
    codex:'(auto · 6.2 sol)',
    gemini:'(Antigravity · 含 gemini-4)',
    claude:'(经 Antigravity 通道)',
    grok:'(联网文本调研)',
    'cloudbase-image':'(hy-image 10万张池)',
    alice:'(飞书/浏览器/远程GPU)'
  }
  const cAssignee=get('c-assignee')
  if(cAssignee) {
    for(const opt of cAssignee.options) {
      if(opt.value && Object.hasOwn(assigneeSuffix,opt.value)) {
        opt.textContent=`${agentLabel(opt.value)} ${assigneeSuffix[opt.value]}`
      }
    }
  }
  const cLead=get('c-lead')
  if(cLead) {
    for(const opt of cLead.options) {
      if(opt.value && identityLabels.agents?.[opt.value]) {
        opt.textContent=opt.value==='cloudbase-image' ? `${agentLabel(opt.value)}批生图` : agentLabel(opt.value)
      }
    }
  }
}
const channelLabel=ch=>({
  'cloudbase-image':'CloudBase 混元',
  'bailian-expiring':'百炼临期包',
  alice:'远端 GPU',
  'alice-flow':'远端 · Flow 浏览器',
  'alice-gemini-web':'远端 · Gemini 浏览器',
  gemini:'Gemini 创意',
  grok:'Grok 风格探索'
})[ch] || agentLabel(ch)
const nodeLabel=id=>id==='win' ? 'Win (win-worker)' : 'Mac 本机'
const nodeShortLabel=id=>id==='win' ? 'Win' : 'Mac'
const agentIconMeta=id=>{
  const key=String(id || '').toLowerCase()
  if(key==='alice' || key==='remote' || key==='remote-collab') return {src:'/icons/remote.png',alt:agentLabel('alice'),anti:false}
  if(key==='whale' || key==='dsh' || key==='deepseek' || key==='plan-dsh') return {src:'/icons/dsh.png',alt:'DSH',anti:false}
  if(key==='dot') return {src:'/icons/codex.png',alt:agentLabel('dot'),anti:false}
  if(key==='codex' || key==='codex-plan' || key==='codex-review' || key==='plan-codex' || key==='codex-pool') return {src:'/icons/codex.png',alt:'Codex',anti:false}
  if(key==='antigravity') return {src:'/icons/antigravity.png',alt:'Antigravity',anti:false}
  if(key==='gemini' || key==='gemini-plan' || key==='plan-gemini' || key==='google') return {src:'/icons/gemini.png',alt:'Gemini',anti:false}
  if(key==='claude' || key==='claude-plan' || key==='plan-claude') return {src:'/icons/claude.png',alt:'Claude(Anti)',anti:true}
  if(key==='grok') return {src:'/icons/grok.png',alt:'Grok',anti:false}
  if(key==='cloudbase-image' || key==='cloudbase' || key==='hunyuan') return {src:'/icons/hunyuan.png',alt:'CloudBase 混元',anti:false}
  return null
}
const agentIconProtoCache=new Map()
const agentIconEl=(id,{size=18,showAntiBadge=true}={})=>{
  const meta=agentIconMeta(id)
  if(!meta) return null
  const protoKey=`${meta.src}|${meta.alt}|${size}|${meta.anti && showAntiBadge ? 1 : 0}`
  let proto=agentIconProtoCache.get(protoKey)
  if(!proto) {
    const wrap=make('span',null,'agent-icon-wrap')
    wrap.style.width=size+'px'
    wrap.style.height=size+'px'
    const img=document.createElement('img')
    img.src=meta.src
    img.alt=meta.alt
    img.width=size
    img.height=size
    img.className='agent-icon-img'
    img.decoding='async'
    wrap.append(img)
    if(meta.anti && showAntiBadge) wrap.append(make('span','Anti','anti-badge'))
    if(agentIconProtoCache.size>=64) agentIconProtoCache.delete(agentIconProtoCache.keys().next().value)
    agentIconProtoCache.set(protoKey,wrap)
    proto=wrap
  }
  return proto.cloneNode(true)
}
const agentBadgeEl=(id,{size=16,label=null,cls='agent-badge',showAntiBadge=true}={})=>{
  const span=make('span',null,cls)
  const resolvedLabel=label ?? agentLabel(id)
  const hideDupAnti=/\(Anti\)/i.test(String(resolvedLabel || ''))
  const icon=agentIconEl(id,{size,showAntiBadge:showAntiBadge && !hideDupAnti})
  if(icon) span.append(icon)
  span.append(make('span',resolvedLabel))
  return span
}
let nodesData=[]
let modelCatalogData=null

const FALLBACK_EXECUTOR_MODELS={
  whale:{
    default_model:'raccoon/sn-glm-5-3-flash',
    default_label:'默认自动优选（不变）',
    allow_custom:true,
    options:[
      {value:'carbon-bridge/gemini-4-carbon',label:'carbon-bridge/gemini-4-carbon',group:'Magpie 桥接渠道'},
      {value:'workbuddy-ai/gemini-3.1-pro',label:'workbuddy-ai/gemini-3.1-pro',group:'Magpie 网关渠道'},
      {value:'workbuddy/glm-5.3',label:'workbuddy/glm-5.3',group:'策略准入免费池'},
      {value:'workbuddy/deepseek-v4.1-flash',label:'workbuddy/deepseek-v4.1-flash',group:'策略准入免费池'},
      {value:'workbuddy/kimi-k3.1-pro',label:'workbuddy/kimi-k3.1-pro',group:'策略准入免费池'},
      {value:'codearts/kimi-k3.1-pro',label:'codearts/kimi-k3.1-pro',group:'策略准入免费池'},
      {value:'codearts/glm-5.3',label:'codearts/glm-5.3',group:'策略准入免费池'},
      {value:'codearts/deepseek-v4.1-flash-1017',label:'codearts/deepseek-v4.1-flash-1017',group:'策略准入免费池'},
      {value:'raccoon/sn-glm-5-3-flash',label:'raccoon/sn-glm-5-3-flash',group:'策略准入免费池'},
      {value:'raccoon/sn-glm-5-3',label:'raccoon/sn-glm-5-3',group:'策略准入免费池'},
      {value:'raccoon/sn-kimi-k3-1-pro',label:'raccoon/sn-kimi-k3-1-pro',group:'策略准入免费池'},
      {value:'minimax-code/MiniMax-M3.1-Flash',label:'minimax-code/MiniMax-M3.1-Flash',group:'策略准入免费池'}
    ]
  },
  codex:{
    default_model:'auto/gpt-6.2-sol',
    default_label:'默认路由组（auto/gpt-6.2-sol）',
    allow_custom:false,
    options:[
      {value:'auto/gpt-6.2-sol',label:'auto/gpt-6.2-sol (默认 · Magpie 路由组)'},
      {value:'auto/gpt-6.2-astra',label:'auto/gpt-6.2-astra'},
      {value:'auto/gpt-6.1-terra',label:'auto/gpt-6.1-terra'}
    ]
  },
  dot:{
    default_model:'auto/gpt-6.2-sol',
    default_label:'本机配置默认（auto/gpt-6.2-sol）',
    allow_custom:true,
    options:[
      {value:'auto/gpt-6.2-sol',label:'auto/gpt-6.2-sol · GPT-6.2 Sol (本机默认)'},
      {value:'auto/fast',label:'auto/fast · Fast routing group'},
      {value:'auto/gpt-6.2-astra',label:'auto/gpt-6.2-astra'},
      {value:'auto/gpt-6.1-terra',label:'auto/gpt-6.1-terra'},
      {value:'gpt-reserve',label:'gpt-reserve · GPT-Reserve'},
      {value:'codex-auto-review',label:'codex-auto-review · Codex Auto Review'}
    ]
  },
  gemini:{
    default_model:'antigravity/gemini-4-neon-high',
    default_label:'默认策略（antigravity/gemini-4-neon-high）',
    allow_custom:false,
    options:[
      {value:'antigravity/gemini-4-neon-high',label:'gemini-4-neon-high · Gemini 4 Neon (High · 默认)'},
      {value:'antigravity/gemini-4-neon-xhigh',label:'gemini-4-neon-xhigh · Gemini 4 Neon (XHigh)'},
      {value:'antigravity/gemini-4-carbon-high',label:'gemini-4-carbon-high · Gemini 4 Carbon (High)'},
      {value:'antigravity/gemini-4-carbon-medium',label:'gemini-4-carbon-medium · Gemini 4 Carbon (Medium)'},
      {value:'antigravity/gemini-4-hydrogen-high',label:'gemini-4-hydrogen-high · Gemini 4 Hydrogen (High)'},
      {value:'antigravity/gemini-4-hydrogen-xhigh',label:'gemini-4-hydrogen-xhigh · Gemini 4 Hydrogen (XHigh)'},
    ]
  },
  claude:{
    default_model:'antigravity/claude-sonnet-5-5-high',
    default_label:'默认策略（antigravity/claude-sonnet-5-5-high）',
    allow_custom:false,
    options:[
      {value:'antigravity/claude-sonnet-5-5-high',label:'claude-sonnet-5-5-high · Claude Sonnet 5.5 (High · 默认)'},
      {value:'antigravity/claude-opus-5-5-high',label:'claude-opus-5-5-high · Claude Opus 5.5 (High)'},
      {value:'antigravity/claude-sonnet-5-5-medium',label:'claude-sonnet-5-5-medium · Claude Sonnet 5.5 (Medium)'},
      {value:'antigravity/claude-opus-5-5-medium',label:'claude-opus-5-5-medium · Claude Opus 5.5 (Medium)'}
    ]
  },
  grok:{
    default_model:'grok/grok-4.7',
    default_label:'默认模型（grok/grok-4.7）',
    allow_custom:false,
    options:[
      {value:'grok/grok-4.7',label:'grok/grok-4.7 (默认)'},
      {value:'grok/grok-4.7@500k',label:'grok/grok-4.7@500k'}
    ]
  },
  'cloudbase-image':{
    default_model:'cloudbase/hy-image-v3.5-preview',
    default_label:'默认模型（cloudbase/hy-image-v3.5-preview）',
    allow_custom:false,
    options:[
      {value:'cloudbase/hy-image-v3.5-preview',label:'cloudbase/hy-image-v3.5-preview (默认)'}
    ]
  },
  alice:{
    default_model:'alice/feishu-collab',
    default_label:'默认通道（远端飞书协同）',
    allow_custom:false,
    options:[
      {value:'alice/feishu-collab',label:'远端飞书协同回执 (默认)'},
      {value:'remote-collab/flow-browser',label:'Flow 浏览器间接执行'},
      {value:'remote-collab/gemini-browser',label:'Gemini 浏览器间接执行'},
      {value:'alice/remote-gpu',label:'远端 GPU (ComfyUI)'}
    ]
  }
}

function getExecutorModelSpec(assignee) {
  const key=assignee==='dsh' ? 'whale' : String(assignee || '')
  return modelCatalogData?.executors?.[key] || FALLBACK_EXECUTOR_MODELS[key] || null
}

function taskModelDisplay(t) {
  if(!t || typeof t!=='object') return null
  const execMdl=typeof t.execution_model==='string' && t.execution_model.trim() ? t.execution_model.trim() : ''
  const manualMdl=typeof t.manual_model==='string' && t.manual_model.trim() ? t.manual_model.trim()
    : (t.spec?.manual_model ? `${t.spec.manual_provider ? t.spec.manual_provider+'/' : ''}${t.spec.manual_model}` : '')
  const specTarget=t.spec?.target_model
    ? `${t.spec.target_provider ? t.spec.target_provider+'/' : ''}${t.spec.target_model}`
    : ''
  const full=execMdl || manualMdl || specTarget
  if(!full) return null
  const parts=full.split('/')
  const keepProv=parts.length===2 && ['whale','dsh'].includes(t.assignee)
  const short=keepProv ? full : (parts.length>=2 && ['antigravity','codex','grok','cloudbase','alice'].includes(parts[0]) ? parts.slice(1).join('/') : full)
  return {
    full,
    short,
    source:t.model_source || (manualMdl ? 'manual' : 'runtime'),
    isManual:Boolean(manualMdl || t.model_source==='manual'),
    isDefaultPending:t.model_source==='default' && ['待拆解','已分派'].includes(t.status)
  }
}

function renderReleaseErrorBox(rawError) {
  const raw=String(rawError || '').trim()
  const box=make('div',null,'release-err-box')
  if(!raw) return box

  const isTestGate=/单测门禁未通过|not ok\s+\d+|#\s*tests\s+\d+|#\s*fail\s+\d+|ℹ\s*fail\s+\d+/.test(raw)
  const isConflict=/合并.*冲突|Merge conflict in|CONFLICT\s*\(/i.test(raw)
  const totalM=raw.match(/(?:#|ℹ)\s*tests\s+(\d+)|共\s*(\d+)\s*项/)
  const passM=raw.match(/(?:#|ℹ)\s*pass\s+(\d+)|通过\s*(\d+)\s*项/)
  const failM=raw.match(/(?:#|ℹ)\s*fail\s+(\d+)|失败\s*(\d+)\s*项/)
  const totalN=totalM?.[1] || totalM?.[2] || null
  const passN=passM?.[1] || passM?.[2] || null
  const failN=failM?.[1] || failM?.[2] || null

  const head=make('div',null,'release-err-head')
  const titleTxt=isTestGate
    ? ':x: 落仓前单测门禁未通过（已阻断合入主分支）'
    : isConflict
      ? ':x: 合入主分支存在代码冲突（已自动回滚工作区）'
      : ':x: 自动合入或编译打包失败'
  head.append(make('span',titleTxt))
  if(totalN || failN) {
    head.append(tag(`共 ${totalN || '?'} 项 · 通过 ${passN || '0'} · 失败 ${failN || '1'}`,'err'))
  }
  box.append(head)

  const bulletItems=[]
  const lines=raw.replace(/\r\n/g,'\n').split('\n')
  for(let i=0;i<lines.length;i++) {
    const ln=lines[i].trim()
    if(ln.startsWith('• ')) {
      const nextLn=(lines[i+1] || '').trim()
      const hasSub=nextLn && !nextLn.startsWith('• ') && /^(?:位置|原因)/.test(nextLn)
      bulletItems.push({main:ln.slice(2).trim(),sub:hasSub ? nextLn : ''})
      if(hasSub) i++
      continue
    }
    const tapFail=ln.match(/^not ok\s+(\d+)\s*-\s*(.+)$/)
    if(tapFail) {
      let loc='', reason=''
      for(let j=i+1;j<Math.min(lines.length,i+25);j++) {
        const sub=lines[j].trim()
        if(/^(?:ok|not ok)\s+\d+\s*-/.test(sub)) break
        const lm=sub.match(/^location:\s*['"]?([^'"]+)['"]?$/)
        if(lm) loc=lm[1].replace(/^.*\/(?:repository|agent-console)\//,'')
        const em=sub.match(/^error:\s*(?!\|-)(.+)$/)
        if(em && !reason) reason=em[1].replace(/^['"]|['"]$/g,'')
      }
      bulletItems.push({
        main:`失败用例 #${tapFail[1]}：${tapFail[2].trim()}`,
        sub:[loc ? `位置 ${loc}` : '', reason ? `原因：${reason}` : ''].filter(Boolean).join(' ｜ ')
      })
    }
  }

  if(bulletItems.length) {
    const ul=make('ul',null,'release-err-list')
    for(const item of bulletItems.slice(0,6)) {
      const li=make('li',item.main)
      if(item.sub) li.append(make('span',item.sub,'release-err-sub'))
      ul.append(li)
    }
    box.append(ul)
    return box
  }

  if(isTestGate && /ok\s+\d+\s*-/.test(raw)) {
    const ul=make('ul',null,'release-err-list')
    ul.append(
      make('li',`单测套件共运行 ${totalN || '?'} 项，其中 ${failN || '1'} 项未通过（${passN || '?'} 项通过）。`),
      make('li','旧版日志仅截留了末尾通过用例输出；现已修复测试门禁提取器，点击下方「合入主分支并自动编译发布」即可重新校验合入或定位具体失败项。')
    )
    box.append(ul)
    return box
  }

  const cleaned=lines
    .map(l=>l.replace(/^落仓前单测门禁未通过，已阻断合入[：:]?\s*/,'').trim())
    .filter(l=>l && !/^(?:ok\s+\d+|#\s*Subtest:|---|duration_ms:|type:\s*'test'|\.\.\.|1\.\.\d+|#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo)\b)/i.test(l))
    .join('\n')
  box.append(make('pre',cleaned || raw,'release-err-raw'))
  return box
}
const isStrictRasterImageArtifact=name=>/\.(png|jpe?g|webp)$/i.test(String(name || ''))
const isSvgArtifact=name=>/\.svg$/i.test(String(name || ''))
const isPreviewTranscodeImageArtifact=name=>/\.(heic|heif|tiff?)$/i.test(String(name || ''))
const isImageArtifact=name=>/\.(png|jpe?g|webp|gif|svg|bmp|ico|avif|tiff?|heic|heif)$/i.test(String(name || ''))
const isVideoArtifact=name=>/\.(mp4|webm|mov)$/i.test(String(name || ''))
const isMediaArtifact=name=>isImageArtifact(name) || isVideoArtifact(name)
const imageFormatBadge=name=>{
  const m=String(name || '').trim().match(/\.([a-z0-9]+)$/i)
  if(!m) return 'IMG'
  const ext=m[1].toLowerCase()
  if(ext==='jpeg') return 'JPG'
  if(ext==='tiff') return 'TIF'
  return ext.toUpperCase()
}
const previewImageUrlFor=(rawUrl,artifactName)=>isPreviewTranscodeImageArtifact(artifactName)
  ? `${rawUrl}${rawUrl.includes('?')?'&':'?'}thumb=1`
  : rawUrl
const svgSourcePendingKeys=new Set()
const readFileAsDataUrl=file=>new Promise((resolve,reject)=>{
  const reader=new FileReader()
  reader.onload=()=>resolve(String(reader.result || ''))
  reader.onerror=()=>reject(new Error('参考图读取失败'))
  reader.readAsDataURL(file)
})

const tag=(label,tone,{pulse=false,solid=false,lampTone=null,noLamp=false}={})=>{
  const el=make('span',null,`tag s-${tone}${solid?' solid':''}`)
  const iconLed=LEADING_EMOJI.test(String(label))
  if(!noLamp && (!iconLed || pulse)) el.append(make('i',null,`lamp${lampTone?' s-'+lampTone:''}${pulse?' pulse':''}`))
  const text=make('span',String(label))
  el.append(...text.childNodes)
  return el
}
// U5: status is never conveyed by colour alone — status tags carry a glyph (▶ 执行中 / ✓ 通过 / ! 待处理 / ✕ 失败 / ⏸ 暂停)
const toneGlyph=(tone,label='')=>/暂停/.test(label) ? '⏸' : ({run:'▶',ok:'✓',warn:'!',err:'✕',act:'!',wait:'…'})[tone] || ''
const glyphLabel=(label,tone)=>{const g=toneGlyph(tone,label); return g ? `${g} ${label}` : label}
const statusTag=(label,tone,opts={})=>{
  const el=tag(glyphLabel(label,tone),tone,opts)
  el.classList.add('status-tag')
  return el
}
// P4: one task-status → tone mapping shared by the detail header and the gallery groups (已打回 was info in one, err in the other)
const statusTone=s=>({'已通过':'ok','待验收':'warn','执行中':'run','已打回':'err','已终止':'err'})[s] || 'info'
const waitingSpec=w=>({
  '执行中':['执行中','run',true],
  '排队中':['排队中','info',true],
  '待审查':['待审查','warn',false],
  '待对账':['待对账','warn',true],
  '待人工确认':['待人工确认','warn',false],
  '阻塞待裁决':['阻塞待裁决','err',false,true],
  '执行器熔断':['执行器熔断','err',false],
  '死信待重投':['死信待重投','err',false,true],
  '未就绪':['未就绪','warn',false],
  '待父任务':['待父任务','neu',false],
  '待节点就绪':['待节点就绪','warn',true],
  '待门禁确认':['待门禁确认','warn',true],
  '待额度窗口':['待额度窗口','warn',false],
  '执行中断':['执行中断','err',false],
  '已暂停':['已暂停','warn',false],
  '待启动':['待启动','info',false],
  '待分派':['待分派','neu',false],
  '待验收':['待验收','warn',false],
  '已通过':['已通过','ok',false],
  '已打回':['已打回','err',false],
  '已终止':['已终止','err',false]
})[w] || [w || '未知','neu',false]

const waitingActionLabels={
  pause:'暂停排队',cancel:'终止任务',resume:'继续执行',retry:'重试执行',
  switch_assignee:'切换执行者',switch_node:'切换节点',requeue:'死信重投',
  approve_gate:'通过门禁',deny_gate:'拒绝门禁',reconcile:'处理对账',
  resolve:'提交裁决',dispatch:'开始执行',assign:'保存指派',edit:'补齐任务资料',
  approve:'验收通过',reject:'打回重做',review:'完成审查'
}
const waitingHint=t=>{
  const actions=Array.isArray(t.allowed_actions) ? t.allowed_actions.map(a=>waitingActionLabels[a] || a).filter(Boolean) : []
  const next=t.next_check_at ? ` · 下次评估 ${localTime(t.next_check_at)}` : ''
  if(t.recovery_mode==='automatic') return `恢复条件：系统会在条件满足后自动重试${next}`
  if(t.recovery_mode==='automatic_or_manual') return `恢复条件：系统自动重试，也可${actions.join('、') || '手动处理'}${next}`
  return actions.length ? `下一步：${actions.join('、')}${next}` : ''
}

const cardStatusShortLabel=w=>({
  '执行中':'执行',
  '排队中':'排队',
  '待审查':'待审',
  '待对账':'对账',
  '待人工确认':'确认',
  '阻塞待裁决':'裁决',
  '执行器熔断':'熔断',
  '死信待重投':'死信',
  '未就绪':'未就',
  '待父任务':'待父',
  '待节点就绪':'节点',
  '待门禁确认':'门禁',
  '待额度窗口':'额度',
  '执行中断':'中断',
  '已暂停':'暂停',
  '待启动':'待启',
  '待分派':'待拆',
  '待拆解':'待拆',
  '待验收':'待验',
  '已通过':'通过',
  '已打回':'打回',
  '已终止':'终止'
})[w] || String(w || '未知').slice(0,3)

const eventTone=ev=>({
  '已通过':'ok','已落仓':'ok','自动发布完成':'ok','已归档选片':'ok','探活解封':'ok','门禁裁决':'ok','负责人评图':'ac',
  '待验收':'warn','已暂停':'warn','门禁提问':'warn','自动发布部分完成':'warn','落仓待处理':'warn',
  '已打回':'err','已终止':'err','执行中断':'err','拒绝派单':'err','投递失败':'err','自动编译失败':'err',
  '待对账':'warn','等待节点':'warn','会话验证':'info','人工裁决':'info','自动发布更新':'info','远端派单':'info','切换节点':'info','执行中':'run','推荐路线':'info','排队等待':'info','等待依赖':'neu'
})[ev] || 'neu'

const runTag=(state,outcome)=>({reserved:['已预留','info'],launched:['执行中','run',true],reconciling:['待对账','warn',true],
  settled:outcome==='failed'?['失败','err']:['已结算','ok']})[state] || ['未知','neu']
const windowTone=p=>p==null?'neu':p>=50?'ok':p>=20?'warn':'err'
// Quiet UI meters (mirrors Android meterTone): neutral while healthy, act below 30%, err below 10%
const meterTone=p=>p==null?'neu':p>=30?'ok':p>=10?'act':'err'

// Appearance preferences (local per browser)
const prefsKey='dashboard-appearance'
const prefs=(()=>{try {return {style:'codex',mode:'dark',reduce:false,theme:'v1',...JSON.parse(localStorage.getItem(prefsKey)||'{}')}} catch {return {style:'codex',mode:'dark',reduce:false,theme:'v1'}}})()
const systemLight=matchMedia('(prefers-color-scheme: light)')
// Multi-theme runtime: v1 keeps the existing DOM/CSS in place; v2/v3/v4 are lazily loaded modules that mount
// into #theme-mount and take over rendering through the render dispatch guards.
const THEME_REGISTRY={
  v1:{id:'v1',label:'v1 · 现有指挥台',ready:true,css:null,module:null},
  v2:{id:'v2',label:'v2 · 聚焦',ready:true,css:'/themes/v2/theme.css',module:'/themes/v2/theme.js'},
  v3:{id:'v3',label:'v3 · 指挥舱',ready:true,css:'/themes/v3/theme.css',module:'/themes/v3/theme.js'},
  v4:{id:'v4',label:'v4 · 纸感',ready:true,css:'/themes/v4/theme.css',module:'/themes/v4/theme.js'},
  v5:{id:'v5',label:'v5 · 液态玻璃',ready:true,css:'/themes/v5/theme.css',module:'/themes/v5/theme.js'}
}
const themeOverride=(()=>{
  try {
    const v=new URLSearchParams(location.search).get('theme')
    return v && Object.hasOwn(THEME_REGISTRY,v) ? v : null
  } catch {return null}
})()
let activeThemeId=themeOverride || (Object.hasOwn(THEME_REGISTRY,prefs.theme)?prefs.theme:'v1')
let activeTheme=null
let themeSwitchInflight=null
const themeLinkEls=new Map()
function applyAppearance() {
  root.dataset.style=['codex','antigravity','claude','kettu'].includes(prefs.style)?prefs.style:'codex'
  root.dataset.mode=prefs.mode==='system'?(systemLight.matches?'light':'dark'):prefs.mode==='light'?'light':'dark'
  root.dataset.theme=activeThemeId
  root.classList.toggle('reduce',prefs.reduce===true)
  for(const [id,key] of [['seg-style','style'],['seg-mode','mode']]) {
    for(const b of get(id).querySelectorAll('button')) b.setAttribute('aria-pressed',String(b.dataset.v===prefs[key]))
  }
  get('reduce').checked=prefs.reduce===true
  syncThemeControls()
  try {localStorage.setItem(prefsKey,JSON.stringify(prefs))} catch {}
}
for(const [id,key] of [['seg-style','style'],['seg-mode','mode']]) {
  get(id).addEventListener('click',e=>{const b=e.target.closest('button');if(b){prefs[key]=b.dataset.v;applyAppearance()}})
}
get('seg-theme')?.addEventListener('click',e=>{
  const b=e.target.closest('button')
  if(b && !b.disabled) void switchTheme(b.dataset.v)
})
get('reduce').addEventListener('change',e=>{prefs.reduce=e.target.checked;applyAppearance()})
systemLight.addEventListener('change',()=>{if(prefs.mode==='system') applyAppearance()})
applyAppearance()

const reducedMotion=()=>prefs.reduce===true || matchMedia('(prefers-reduced-motion: reduce)').matches
document.addEventListener('pointerdown',e=>{
  const el=e.target.closest('.btn')
  if(!el || el.disabled || el.classList.contains('loading') || reducedMotion()) return
  const r=el.getBoundingClientRect(), d=Math.max(r.width,r.height)*2, s=make('span',null,'ripple')
  s.style.setProperty('width',d+'px');s.style.setProperty('height',d+'px')
  s.style.setProperty('left',(e.clientX-r.left-d/2)+'px');s.style.setProperty('top',(e.clientY-r.top-d/2)+'px')
  el.append(s);setTimeout(()=>s.remove(),500)
})
const busy=(button,on)=>{if(!button)return;button.disabled=on;button.classList.toggle('loading',on)}

// Global toast feedback (success / failure / hint), rendered in a top-right top-layer popover so it is never hidden behind dialogs
const toastStack=get('toast-stack')
function toast(msg,tone='info',{timeout=null,action=null,subtitle=null}={}) {
  if(!toastStack || !msg) return null
  msg=stripLeadingEmoji(String(msg))
  const el=make('div',null,`toast s-${tone}`)
  el.setAttribute('role',tone==='err'?'alert':'status')
  const msgWrap=make('span',null,'toast-msg')
  if(subtitle) {
    msgWrap.append(make('span',msg,'toast-title'),make('span',subtitle,'toast-sub'))
  } else {
    msgWrap.textContent=String(msg)
  }
  el.append(make('span',{ok:'✓',err:'✕',warn:'!',info:'i'}[tone] || 'i','toast-glyph'),msgWrap)
  let timer=null
  const dismiss=()=>{
    if(timer) {clearTimeout(timer); timer=null}
    if(!el.isConnected) return
    el.classList.add('leaving')
    setTimeout(()=>{
      el.remove()
      if(!toastStack.childElementCount) {try {toastStack.hidePopover()} catch {}}
    },180)
  }
  if(action) {
    const b=make('button',action.label,'btn outline sm toast-action'); b.type='button'
    b.addEventListener('click',()=>{dismiss(); action.onClick()})
    el.append(b)
  }
  const x=make('button','×','toast-close'); x.type='button'; x.setAttribute('aria-label','关闭提示')
  x.addEventListener('click',dismiss)
  el.append(x)
  toastStack.append(el)
  while(toastStack.childElementCount>4) toastStack.firstElementChild.remove()
  try {
    if(toastStack.matches(':popover-open')) toastStack.hidePopover()
    toastStack.showPopover()
  } catch {}
  const ms=timeout ?? (tone==='err'?6500:4200)
  const arm=()=>{if(ms>0) timer=setTimeout(dismiss,ms)}
  el.addEventListener('mouseenter',()=>{if(timer) {clearTimeout(timer); timer=null}})
  el.addEventListener('mouseleave',()=>{if(!timer) arm()})
  arm()
  return {el,dismiss}
}

// S5/S6: one wrapper for every write action — busy state, error capture, success/failure toast, and an in-flight
// registry keyed by "<taskId>:<action>" so a live re-render cannot resurrect a clickable duplicate of a pending button.
const inflightActions=new Set()
function syncInflightButtons(root=document) {
  for(const b of root.querySelectorAll('[data-action-key]')) {
    const on=inflightActions.has(b.dataset.actionKey)
    if(on || b.classList.contains('loading')) busy(b,on)
  }
}
async function runAction(btn,fn,{key='',ok='',fail='操作失败',onError=null}={}) {
  if(key && inflightActions.has(key)) return undefined
  if(key) {
    inflightActions.add(key)
    if(btn) btn.dataset.actionKey=key
  }
  busy(btn,true)
  try {
    const res=await fn()
    const okMsg=typeof ok==='function' ? ok(res) : ok
    if(okMsg) toast(okMsg,'ok')
    return res
  } catch(err) {
    if(onError) onError(err)
    else toast(`${fail}：${err?.message || '未知错误'}`,'err')
    return undefined
  } finally {
    if(key) inflightActions.delete(key)
    busy(btn,false)
    if(key) syncInflightButtons()
  }
}
// U2: opts.confirm ({title,desc,kvCards,okLabel} or a function returning it) routes the click through the
// secondary-confirmation dialog first; the in-flight registry still guards against duplicates.
function bindAction(btn,key,fn,opts={}) {
  btn.dataset.actionKey=key
  btn.addEventListener('click',e=>{
    e.stopPropagation()
    if(opts.confirm) {
      if(inflightActions.has(key)) return
      const c=typeof opts.confirm==='function' ? opts.confirm() : opts.confirm
      openConfirm({...c,successMsg:typeof opts.ok==='string' ? opts.ok : '',onConfirm:async()=>{
        if(inflightActions.has(key)) return
        inflightActions.add(key); syncInflightButtons()
        try {await fn()} finally {inflightActions.delete(key); syncInflightButtons()}
      }})
      return
    }
    void runAction(btn,fn,{key,...opts})
  })
  return btn
}
// U7: make interactive non-button elements (cards, pipeline steps, table cells, pills) keyboard focusable & activatable
function makeActivatable(el,onActivate,{current=null,label=''}={}) {
  if(!el) return el
  el.tabIndex=0
  el.setAttribute('role','button')
  if(label) el.setAttribute('aria-label',label)
  if(current!==null) {
    if(current) el.setAttribute('aria-current',typeof current==='string' ? current : 'true')
    else el.removeAttribute('aria-current')
  }
  el.addEventListener('keydown',e=>{
    if(e.key!=='Enter' && e.key!==' ') return
    if(e.target!==el && e.target.closest('button,a,input,select,textarea,[role="button"]')) return
    e.preventDefault()
    onActivate(e)
  })
  return el
}

// Global state
let authMode=null // 'exec' | 'readonly' | null
let activeTab=location.pathname.startsWith('/tasks') ? 'tasks' : 'tasks'
let tasksData=[]
let projectsData=[]
let selectedTaskId=null
let selectedDetailTab='artifacts'
let detailCache={id:null,events:[],output:{progress:'',log:''},collab:null,diff:null,archives:[],artifactName:null,artifactPreview:null}
let taskScope='mine'
let taskQueueMode='active' // 'active' | 'archive' | 'all'
let statusChipsCollapsed=false
let taskLayout='flat' // 'flat' (default, pure latest-time-desc) | 'group' (tier sections, latest-time-desc inside each)
let mobileFiltersOpen=false
let batchTitleIds=[]
let taskFilter='all'
let taskSearch=''
let taskProjFilter=''
const workbenchStateKey='dashboard-workbench-state-v1'
let pendingRestoreTaskId=null
let pendingRestoreScrollTop=0
let restoredDetailTab=null
let sidebarScrollSaveTimer=null
function saveWorkbenchState() {
  try {
    const side=document.querySelector('.wb-sidebar')
    const payload={
      queueMode:taskQueueMode,
      scope:taskScope,
      filter:taskFilter,
      projFilter:taskProjFilter,
      search:taskSearch,
      filtersCollapsed:statusChipsCollapsed,
      layout:taskLayout,
      selectedTaskId:selectedTaskId || pendingRestoreTaskId || null,
      detailTab:selectedDetailTab,
      listScrollTop:side ? Math.max(0,Math.round(side.scrollTop || 0)) : pendingRestoreScrollTop,
      expandedParentIds:[...expandedParentIds].slice(0,100)
    }
    localStorage.setItem(workbenchStateKey,JSON.stringify(payload))
  } catch {}
}
function loadWorkbenchState() {
  try {
    const raw=localStorage.getItem(workbenchStateKey)
    if(!raw) return
    const saved=JSON.parse(raw)
    if(!saved || typeof saved!=='object') return
    if(['active','archive','all'].includes(saved.queueMode)) taskQueueMode=saved.queueMode
    if(['mine','system','all'].includes(saved.scope)) taskScope=saved.scope
    if(['all','action','running','queued','anomaly'].includes(saved.filter)) taskFilter=saved.filter
    else if(saved.filter==='review') taskFilter='action'
    if(['flat','group'].includes(saved.layout)) taskLayout=saved.layout
    if(typeof saved.projFilter==='string') taskProjFilter=saved.projFilter
    if(typeof saved.search==='string') {
      taskSearch=saved.search
      const searchEl=get('t-search')
      if(searchEl) searchEl.value=taskSearch
    }
    if(typeof saved.filtersCollapsed==='boolean') statusChipsCollapsed=saved.filtersCollapsed
    if(typeof saved.selectedTaskId==='string' && saved.selectedTaskId) pendingRestoreTaskId=saved.selectedTaskId
    if(['artifacts','diff','logs','timeline'].includes(saved.detailTab)) {
      selectedDetailTab=saved.detailTab
      restoredDetailTab=saved.detailTab
    }
    if(Number.isFinite(Number(saved.listScrollTop)) && Number(saved.listScrollTop)>0) {
      pendingRestoreScrollTop=Math.round(Number(saved.listScrollTop))
    }
    if(Array.isArray(saved.expandedParentIds)) {
      for(const id of saved.expandedParentIds.slice(0,100)) {
        if(typeof id==='string' && id) expandedParentIds.add(id)
      }
    }
  } catch {}
}
function clearWorkbenchState() {
  pendingRestoreTaskId=null
  pendingRestoreScrollTop=0
  restoredDetailTab=null
  try {localStorage.removeItem(workbenchStateKey)} catch {}
}
let lastQuotaData=null
let lastAssetsData=null
let lastBuildMeta=null
let lastSweepPayload=null
let lastRsiReport=null
let lastSecretaryBrief=null
let rsiWindowDays=7
let rsiRefreshInflight=null
let rsiRefreshSeq=0
let mediaSelectionTaskId=null
let selectedMediaKeys=new Set()
let mediaArchiveCategory='工作'
let mediaArchiveScene=''
let mediaArchiveFeedback=''
let mediaArchiveError=false
let expandedParentIds=new Set()
let lightboxState={items:[],index:0,canExec:false}
let activeExpiringPreset=null
let activePresetTaskType=null
let composerImageExpanded=false
let autoEvaluatedTaskIds=new Set()
let pollTimer=null
let ws=null
let pendingConfirmAction=null

const apiEtagCache=new Map()
const apiInflightGets=new Map()
const detailBundleLru=new Map()
const artifactTextCache=new Map()
const pendingAssigneeDrafts=new Map()
let lastFullRefreshAt=0
let lastAssetsRenderAt=0

function putBoundedMap(map,key,val,maxSize=96) {
  if(map.has(key)) map.delete(key)
  else if(map.size>=maxSize) map.delete(map.keys().next().value)
  map.set(key,val)
}

async function api(path,{method='GET',body=null}={}) {
  const isGet=method==='GET' && !body
  if(isGet && apiInflightGets.has(path)) return apiInflightGets.get(path)
  const execFetch=(async()=>{
    const headers={}
    if(body) headers['Content-Type']='application/json'
    const cached=isGet ? apiEtagCache.get(path) : null
    if(cached?.etag) headers['If-None-Match']=cached.etag
    const res=await fetch(path,{
      method,credentials:'same-origin',cache:'no-store',
      headers,
      signal:AbortSignal.timeout(isGet ? 25000 : 180000),
      ...(body && {body:JSON.stringify(body)})
    })
    if(isGet && res.status===304 && cached) {
      return cached.data
    }
    const data=await res.json().catch(()=>({}))
    if(!res.ok) {
      const err=new Error(data.error || `请求失败 (${res.status})`)
      err.status=res.status; err.code=data.code
      throw err
    }
    if(isGet) {
      const etag=res.headers.get('etag')
      if(etag) putBoundedMap(apiEtagCache,path,{etag,data},120)
    }
    return data
  })()
  if(!isGet) return execFetch
  apiInflightGets.set(path,execFetch)
  try {return await execFetch}
  finally {if(apiInflightGets.get(path)===execFetch) apiInflightGets.delete(path)}
}

// S10: the auth badge also reflects the live-update socket, so a dropped connection is never shown as a breathing "live" lamp
let liveSocketState='connecting' // 'connecting' | 'live' | 'down'
function syncAvatarNotifPermUi() {
  const btn=get('avatar-notif-perm')
  if(!btn) return
  if(typeof Notification==='undefined') {
    btn.textContent='当前环境不支持'
    btn.disabled=true
    return
  }
  const perm=Notification.permission
  if(perm==='granted') {
    btn.textContent='✓ 已开启'
    btn.disabled=true
    btn.className='btn ghost sm'
  } else if(perm==='denied') {
    btn.textContent='浏览器已禁'
    btn.disabled=true
    btn.className='btn ghost neutral sm'
  } else {
    btn.textContent='点击授权'
    btn.disabled=false
    btn.className='btn outline sm'
  }
}

function closeAvatarMenu() {
  const menu=get('avatar-dropdown'), btn=get('avatar-btn')
  if(menu) menu.hidden=true
  if(btn) btn.setAttribute('aria-expanded','false')
}

function updateAuthBadge() {
  const badge=get('auth-badge')
  const quick=get('quick-create'), logoutBtn=get('logout'), notifWrap=get('notif-wrap')
  const avCircle=get('avatar-circle'), avMenuCircle=get('avatar-menu-circle'), avInit=get('avatar-initial'), avDot=get('avatar-dot')
  const avTitle=get('avatar-role-title'), avSub=get('avatar-role-sub')
  const down=liveSocketState==='down'
  const isAuthed = authMode==='exec' || authMode==='readonly'
  document.body.classList.toggle('is-locked', !isAuthed)
  const makeGuestGlyph = () => {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('aria-hidden', 'true')
    const p1 = document.createElementNS(ns, 'path')
    p1.setAttribute('d', 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2')
    const c1 = document.createElementNS(ns, 'circle')
    c1.setAttribute('cx', '12')
    c1.setAttribute('cy', '7')
    c1.setAttribute('r', '4')
    svg.append(p1, c1)
    return svg
  }
  if(isAuthed) {
    const isExec=authMode==='exec'
    const base=isExec ? '全功能工作台' : '只读浏览'
    badge.className=down ? 'tag s-warn' : (isExec ? 'tag s-ok' : 'tag s-info')
    badge.replaceChildren(make('i',null,'lamp'+(liveSocketState==='live'?' pulse':'')),document.createTextNode(down ? `${base} · 实时重连中…` : base))
    badge.title=down ? '实时推送连接已断开，正在自动重连；期间数据每 25 秒轮询刷新' : (liveSocketState==='live' ? '实时推送已连接' : '正在建立实时推送连接…')
    badge.hidden=Boolean(isExec && !down)
    badge.dataset.state=down ? 'reconnecting' : (isExec ? 'full-online' : 'readonly')
    quick.hidden=!isExec; logoutBtn.hidden=false
    const obBtn=get('open-onboarding-btn')
    if(obBtn) obBtn.hidden=false
    if(notifWrap) {notifWrap.hidden=false; renderNotifCenter()}
    const adminName=agentLabel('admin')
    const glyph=isExec ? (Array.from(adminName)[0] || '管') : '览'
    if(avInit) avInit.replaceChildren(document.createTextNode(glyph))
    if(avMenuCircle) {
      avMenuCircle.replaceChildren(document.createTextNode(glyph))
      avMenuCircle.className=`avatar-circle lg${isExec?'':' is-ro'}`
    }
    if(avCircle) avCircle.className=`avatar-circle${isExec?'':' is-ro'}`
    if(avDot) avDot.className=`avatar-dot ${down?'s-warn':(isExec?'s-ok':'s-info')}`
    if(avTitle) avTitle.textContent=isExec ? `${adminName} · 全功能工作台` : '访客 · 只读浏览会话'
    if(avSub) avSub.textContent=down ? '实时通道自动重连中（25s 兜底轮询）' : (liveSocketState==='live' ? '实时推送在线 · 配置已实时生效' : '正在同步实时推送通道…')
  } else {
    badge.className='tag s-neu'
    badge.replaceChildren(make('i',null,'lamp'),document.createTextNode('未连接'))
    badge.title=''
    badge.hidden=false
    badge.dataset.state='offline'
    quick.hidden=true; logoutBtn.hidden=true
    const obBtn=get('open-onboarding-btn')
    if(obBtn) obBtn.hidden=true
    if(notifWrap) {notifWrap.hidden=true; const p=get('notif-panel'); if(p) p.hidden=true}
    if(avInit) avInit.replaceChildren(makeGuestGlyph())
    if(avMenuCircle) {avMenuCircle.replaceChildren(makeGuestGlyph()); avMenuCircle.className='avatar-circle lg is-off'}
    if(avCircle) avCircle.className='avatar-circle is-off'
    if(avDot) avDot.className='avatar-dot'
    if(avTitle) avTitle.textContent='未连接会话'
    if(avSub) avSub.textContent='输入配对口令连接后可管理任务与策略'
  }
  syncAvatarNotifPermUi()
  renderBuildStatusBar()
}
// U3: until /api/console/me answers, show a neutral "connecting" placeholder instead of flashing the login card
function setBootState(on) {
  const boot=get('boot-state')
  if(boot) boot.hidden=!on
}

// P7: arrow-key + Home/End keyboard navigation for ARIA tablists
function bindTablistKeys(container,tabSelector,onActivate) {
  if(!container) return
  container.addEventListener('keydown',e=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return
    const tabs=[...container.querySelectorAll(tabSelector)].filter(t=>!t.disabled && !t.hidden)
    const idx=tabs.indexOf(e.target.closest(tabSelector))
    if(idx<0 || !tabs.length) return
    e.preventDefault()
    const nextIdx=e.key==='Home' ? 0
      : e.key==='End' ? tabs.length-1
      : (idx+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length
    const next=tabs[nextIdx]
    next.focus()
    onActivate(next)
  })
}

function switchTab(tab,{pushUrl=true,skipAutoFetch=false}={}) {
  activeTab=tab
  for(const b of get('main-tabs').querySelectorAll('.nav-tab')) {
    const on=b.dataset.tab===tab
    b.setAttribute('aria-selected',String(on))
    b.tabIndex=on ? 0 : -1
  }
  for(const v of ['tasks','sweep','quotas','farm']) {
    get('view-'+v).hidden=(v!==tab)
  }
  if(pushUrl) {
    const nextPath=tab==='tasks'?'/tasks':'/dashboard'
    if(location.pathname!==nextPath) history.replaceState(null,'',nextPath)
  }
  if(!skipAutoFetch) {
    if(tab==='farm') void refreshFarm()
    if(tab==='quotas' && authMode && typeof scheduleLiveQuotaRefresh==='function') scheduleLiveQuotaRefresh({immediate:true})
    if(tab==='sweep' && !lastRsiReport && authMode) void refreshRsiAndBrief()
  }
  if(typeof syncBackToListFab==='function') syncBackToListFab()
  notifyTheme('tab')
}
get('main-tabs').addEventListener('click',e=>{
  const b=e.target.closest('.nav-tab')
  if(b?.dataset.tab) switchTab(b.dataset.tab)
})
bindTablistKeys(get('main-tabs').querySelector('[role="tablist"]'),'.nav-tab',b=>{
  if(b?.dataset.tab) switchTab(b.dataset.tab)
})

// Safe DOM Markdown Renderer (GFM tables, nested bold+code, blockquotes, lists, hr — zero raw innerHTML!)
function renderInlineMd(text,allowNest=true) {
  const frag=document.createDocumentFragment()
  const src=String(text || '')
  const pattern=allowNest
    ? /(`[^`]+`|\*\*(?:`[^`]+`|[^`])+?\*\*|~~(?:`[^`]+`|[^`~])+?~~|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|(?<![\w*])\*(?!\s)(?:`[^`]+`|[^`\n*])+?(?<!\s)\*(?!\*))/g
    : /(`[^`]+`|~~[^~]+~~|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g
  let last=0
  for(const m of src.matchAll(pattern)) {
    if(m.index>last) frag.append(document.createTextNode(src.slice(last,m.index)))
    const tok=m[0]
    if(tok.startsWith('`') && tok.endsWith('`')) {
      frag.append(make('code',tok.slice(1,-1)))
    } else if(allowNest && tok.startsWith('**') && tok.endsWith('**')) {
      const strong=make('strong')
      strong.append(renderInlineMd(tok.slice(2,-2),false))
      frag.append(strong)
    } else if(tok.startsWith('~~') && tok.endsWith('~~')) {
      const del=make('del')
      del.append(renderInlineMd(tok.slice(2,-2),false))
      frag.append(del)
    } else if(allowNest && tok.startsWith('*') && tok.endsWith('*')) {
      const em=make('em')
      em.append(renderInlineMd(tok.slice(1,-1),false))
      frag.append(em)
    } else if(tok.startsWith('[')) {
      const lm=tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/)
      if(lm) {
        const a=make('a',lm[1]); a.href=lm[2]; a.target='_blank'; a.rel='noopener noreferrer'
        frag.append(a)
      } else frag.append(document.createTextNode(tok))
    }
    last=m.index+tok.length
  }
  if(last<src.length) frag.append(document.createTextNode(src.slice(last)))
  return frag
}

function splitTableCells(line) {
  const s=line.trim().replace(/^\||\|$/g,'')
  const cells=[]; let cur='', inCode=false
  for(let k=0;k<s.length;k++) {
    const ch=s[k]
    if(ch==='`') {inCode=!inCode; cur+=ch}
    else if(ch==='\\' && s[k+1]==='|') {cur+='|'; k++}
    else if(ch==='|' && !inCode) {cells.push(cur.trim()); cur=''}
    else cur+=ch
  }
  cells.push(cur.trim())
  return cells
}
function isTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)+\s*\|?\s*$/.test(line || '')
}
function isTableStart(lines,idx) {
  return idx+1<lines.length && lines[idx].includes('|') && isTableSep(lines[idx+1])
}

function normalizeStructuredMd(raw) {
  const src=String(raw || '')
  const trimmed=src.trim()
  if(!trimmed) return ''
  const unwrapped=trimmed.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/,'$1').trim()
  if((unwrapped.startsWith('{') && unwrapped.endsWith('}')) || (unwrapped.startsWith('[') && unwrapped.endsWith(']'))) {
    try {
      const obj=JSON.parse(unwrapped)
      if(obj && typeof obj==='object' && !Array.isArray(obj)) {
        // 1. Read-Only Review Verdict JSON -> Rich Markdown
        if(Array.isArray(obj.blockers) || Array.isArray(obj.suggestions)) {
          const blockers=Array.isArray(obj.blockers) ? obj.blockers : []
          const suggestions=Array.isArray(obj.suggestions) ? obj.suggestions : []
          const mdLines=[
            `### 只读审查报告（${blockers.length} 项阻断关注 · ${suggestions.length} 项改进建议）`,
            '',
            blockers.length===0
              ? '> **审查通过**：本轮未发现阻断交付的问题。'
              : `> **本轮提出 ${blockers.length} 项阻断关注**：你可使用「第三方 AI 协助判定」评估是否放行，或选择预设裁决通过 / 打回返修。`,
            '',
            '#### 阻断关注项（Blockers）',
            ...(blockers.length ? blockers.map((b,i)=>`${i+1}. ${String(b).trim()}`) : ['- 无阻断项']),
            '',
            '#### 改进建议（Suggestions）',
            ...(suggestions.length ? suggestions.map((s,i)=>`${i+1}. ${String(s).trim()}`) : ['- 无额外建议'])
          ]
          return mdLines.join('\n')
        }
        // 2. Third-Party AI Arbiter Verdict JSON -> Rich Markdown
        if(['approve','reject'].includes(obj.decision) && (obj.headline || obj.reason)) {
          const badge=obj.decision==='approve' ? '建议放行通过' : '建议打回返修'
          const conf=obj.confidence==='medium' ? '中' : '高'
          return [
            `### 第三方 AI 裁判结论：${badge}`,
            '',
            `> **一句话结论**：${obj.headline || badge}（置信度：${conf}）`,
            '',
            obj.reason ? `- **判定依据**：${obj.reason}` : '',
            obj.action_note ? `- **处理说明**：${obj.action_note}` : ''
          ].filter(Boolean).join('\n')
        }
      }
      // 3. Generic JSON -> Fenced code block
      return '```json\n'+JSON.stringify(obj,null,2)+'\n```'
    } catch {}
  }
  return src
}

function renderMarkdown(md) {
  const wrap=make('div',null,'md-view')
  const normalized=normalizeStructuredMd(md)
  const lines=normalized.replace(/\r\n/g,'\n').split('\n')
  let i=0
  while(i<lines.length) {
    const line=lines[i], trimmed=line.trim()
    if(!trimmed) {i++;continue}
    if(trimmed.startsWith('```')) {
      const codeLines=[]; i++
      while(i<lines.length && !lines[i].trim().startsWith('```')) {codeLines.push(lines[i]);i++}
      i++
      const pre=make('pre'), code=make('code',codeLines.join('\n'))
      pre.append(code); wrap.append(pre); continue
    }
    if(/^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      wrap.append(make('hr')); i++; continue
    }
    const hm=trimmed.match(/^(#{1,6})\s+(.+)$/)
    if(hm) {
      const lvl=Math.min(4,hm[1].length)
      const h=make('h'+lvl)
      h.append(renderInlineMd(hm[2])); wrap.append(h); i++; continue
    }
    if(isTableStart(lines,i)) {
      const headers=splitTableCells(lines[i])
      const aligns=splitTableCells(lines[i+1]).map(s=>s.startsWith(':')&&s.endsWith(':')?'center':s.endsWith(':')?'right':'left')
      i+=2
      const tw=make('div',null,'md-table-wrap'), tbl=make('table',null,'md-table')
      const thead=make('thead'), headTr=make('tr')
      headers.forEach((hText,col)=>{
        const th=make('th'); if(aligns[col]) th.classList.add('align-'+aligns[col])
        th.append(renderInlineMd(hText)); headTr.append(th)
      })
      thead.append(headTr); tbl.append(thead)
      const tbody=make('tbody')
      while(i<lines.length && lines[i].trim().startsWith('|')) {
        const rowCells=splitTableCells(lines[i])
        const tr=make('tr')
        for(let col=0;col<headers.length;col++) {
          const td=make('td'); if(aligns[col]) td.classList.add('align-'+aligns[col])
          td.append(renderInlineMd(rowCells[col] ?? ''))
          tr.append(td)
        }
        tbody.append(tr); i++
      }
      tbl.append(tbody); tw.append(tbl); wrap.append(tw); continue
    }
    if(/^>\s?/.test(trimmed)) {
      const bq=make('blockquote')
      let para=[]
      const flushQ=()=>{if(para.length){const p=make('p');p.append(renderInlineMd(para.join(' ')));bq.append(p);para=[]}}
      while(i<lines.length && /^>\s?/.test(lines[i].trim())) {
        const qLine=lines[i].trim().replace(/^>\s?/,'')
        if(!qLine) flushQ()
        else para.push(qLine)
        i++
      }
      flushQ()
      wrap.append(bq); continue
    }
    if(/^\s*[-*+]\s+/.test(line)) {
      const ul=make('ul')
      while(i<lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const indent=lines[i].match(/^(\s*)/)[1].length
        const rawItem=lines[i].replace(/^\s*[-*+]\s+/,'')
        const li=make('li')
        if(indent>=2) li.classList.add('md-indent-'+Math.min(4,Math.floor(indent/2)))
        const cb=rawItem.match(/^\[([ xX])\]\s+(.*)$/)
        if(cb) {
          li.append(document.createTextNode(cb[1].toLowerCase()==='x'?'☑ ':'☐ '),renderInlineMd(cb[2]))
        } else li.append(renderInlineMd(rawItem))
        ul.append(li); i++
      }
      wrap.append(ul); continue
    }
    if(/^\s*\d+[.)]\s+/.test(line)) {
      const ol=make('ol')
      while(i<lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li=make('li'); li.append(renderInlineMd(lines[i].replace(/^\s*\d+[.)]\s+/,''))); ol.append(li); i++
      }
      wrap.append(ol); continue
    }
    const pLines=[]
    while(i<lines.length && lines[i].trim() && !lines[i].trim().startsWith('```') &&
      !isTableStart(lines,i) && !/^([-*_])(\s*\1){2,}$/.test(lines[i].trim()) &&
      !/^(#{1,6}\s+|>\s?|\s*[-*+]\s+|\s*\d+[.)]\s+)/.test(lines[i])) {
      pLines.push(lines[i].trim()); i++
    }
    const p=make('p')
    pLines.forEach((pl,idx)=>{
      if(idx>0) p.append(document.createElement('br'))
      p.append(renderInlineMd(pl))
    })
    wrap.append(p)
  }
  return wrap
}

function wrapCollapsibleMd(label,mdText,{compact=false}={}) {
  const box=make('div',null,'md-section')
  const headRow=make('div',null,'section-bar')
  headRow.append(make('span',label,'meta'))
  const scroll=make('div',null,'md-scroll-box'+(compact?' compact':''))
  scroll.dataset.keep='md:'+label
  scroll.append(renderMarkdown(mdText))
  const isLong=String(mdText||'').length>(compact?260:900) || String(mdText||'').split('\n').length>(compact?6:22)
  if(isLong) {
    const stateKey=detailUiKey('md:'+label)
    let expanded=detailUiState.get(stateKey)===true
    const btn=make('button','展开全部高度','btn ghost sm'); btn.type='button'
    const apply=()=>{
      scroll.classList.toggle('expanded',expanded)
      btn.textContent=expanded?'恢复限高滚动':'展开全部高度'
    }
    apply()
    btn.addEventListener('click',()=>{
      expanded=!expanded
      detailUiState.set(stateKey,expanded)
      apply()
    })
    headRow.append(btn)
  }
  box.append(headRow,scroll)
  return box
}

// ⑤ Strictly scoped to 任务说明 + 验收标准 (never touches REPLY.md or logs!)
function wrapClampedMd(label,mdText,{lines=3}={}) {
  const box=make('div',null,'md-section md-clamp-section')
  const headRow=make('div',null,'section-bar')
  headRow.append(make('span',label,'meta'))
  const maxH=lines<=2 ? 50 : 76
  const clampBox=make('div',null,'md-clamp-box'+(lines<=2?' clamp-2':''))
  clampBox.dataset.keep='md:'+label
  clampBox.dataset.clampLines=String(lines)
  clampBox.dataset.clampMax=String(maxH)
  clampBox.append(renderMarkdown(mdText))
  const textStr=String(mdText || '').trim()
  const heuristicLong=textStr.length>(lines<=2 ? 75 : 120) || textStr.split('\n').length>lines
  clampBox.dataset.clampHeuristic=heuristicLong ? '1' : '0'
  const stateKey=detailUiKey('md-clamp:'+label)
  let expanded=detailUiState.get(stateKey)===true
  const btn=make('button',expanded?'收起 ▴':'展开全文 ▾','btn ghost sm md-clamp-toggle')
  btn.type='button'
  btn.hidden=!heuristicLong && !expanded
  btn.setAttribute('aria-expanded',String(expanded))
  const apply=(overflowing=heuristicLong)=>{
    const needClamp=Boolean(overflowing)
    btn.hidden=!needClamp && !expanded
    btn.setAttribute('aria-expanded',String(expanded))
    btn.textContent=expanded ? '收起 ▴' : '展开全文 ▾'
    clampBox.classList.toggle('is-expanded',expanded)
    clampBox.classList.toggle('is-clamped',needClamp && !expanded)
  }
  apply(heuristicLong)
  clampBox._applyClamp=apply
  btn.addEventListener('click',()=>{
    expanded=!expanded
    detailUiState.set(stateKey,expanded)
    apply(true)
  })
  headRow.append(btn)
  box.append(headRow,clampBox)
  return box
}
function syncClampedMdSections(pane) {
  if(!pane) return
  for(const el of pane.querySelectorAll('.md-clamp-box[data-clamp-max]')) {
    const maxH=Number(el.dataset.clampMax) || 76
    if(!el.clientWidth) continue
    const wasExpanded=el.classList.contains('is-expanded')
    const wasClamped=el.classList.contains('is-clamped')
    el.classList.remove('is-clamped','is-expanded')
    const realHeight=el.scrollHeight
    if(wasExpanded) el.classList.add('is-expanded')
    if(wasClamped) el.classList.add('is-clamped')
    const overflowing=realHeight>maxH+4
    if(typeof el._applyClamp==='function') el._applyClamp(overflowing)
  }
}

// S4: live re-renders rebuild the detail pane — keep in-progress input, expansion and scroll state across them,
// and postpone background re-renders while the user is typing inside the pane.
class BoundedMap extends Map {
  constructor(max=256) {
    super()
    this._max=max
  }
  set(key,value) {
    if(this.has(key)) super.delete(key)
    else while(this.size>=this._max) super.delete(this.keys().next().value)
    return super.set(key,value)
  }
}
const detailUiState=new BoundedMap(256)
const detailUiKey=name=>`${detailCache?.id || ''}|${name}`
const keepEl=(el,name)=>{el.dataset.keep=name; return el}
function snapshotDetailPane(pane) {
  const snap={taskId:pane.dataset.taskId || null,fields:new Map(),scroll:new Map(),focus:null}
  for(const el of pane.querySelectorAll('[data-keep]')) {
    const k=el.dataset.keep
    if(el.matches('input,textarea,select')) snap.fields.set(k,{value:el.value,hidden:el.hidden})
    else if(el.tagName==='DETAILS') snap.fields.set(k,{open:el.open})
    if(el.scrollLeft || el.scrollTop) snap.scroll.set(k,{l:el.scrollLeft,t:el.scrollTop})
  }
  const a=document.activeElement
  if(a && pane.contains(a) && a.dataset?.keep) {
    let start=null, end=null
    try {start=a.selectionStart; end=a.selectionEnd} catch {}
    snap.focus={key:a.dataset.keep,start,end}
  }
  return snap
}
function restoreDetailPane(pane,snap) {
  if(!snap || !snap.taskId || snap.taskId!==pane.dataset.taskId) return
  for(const el of pane.querySelectorAll('[data-keep]')) {
    const k=el.dataset.keep
    const f=snap.fields.get(k)
    if(f && 'value' in f && el.matches('input,textarea,select')) {
      if(el.tagName!=='SELECT' || [...el.options].some(o=>o.value===f.value)) el.value=f.value
      if(el.classList.contains('custom-in')) el.hidden=f.hidden
    } else if(f && 'open' in f && el.tagName==='DETAILS') el.open=f.open
    const s=snap.scroll.get(k)
    if(s) {el.scrollLeft=s.l; el.scrollTop=s.t}
  }
  if(snap.focus) {
    const el=[...pane.querySelectorAll('[data-keep]')].find(x=>x.dataset.keep===snap.focus.key)
    if(el) {
      el.focus({preventScroll:true})
      try {if(snap.focus.start!=null) el.setSelectionRange(snap.focus.start,snap.focus.end)} catch {}
    }
  }
}
let pendingDetailRender=false
function isEditingDetail(pane) {
  const a=document.activeElement
  if(!a || !pane.contains(a)) return false
  if(a.tagName==='SELECT') return true
  if(a.tagName==='TEXTAREA' || (a.tagName==='INPUT' && !['checkbox','radio','button','submit'].includes(a.type))) return Boolean(a.value.trim())
  return false
}

const ruleCn=r=>({
  EARLIEST_ACTIVE_BATCH:'临期批次优先',SUBSCRIPTION_UPGRADE:'充裕窗口升档',ROLE_BASELINE:'常规健康基线',
  WINDOW_PROTECTION:'短窗<20%保护',STALE_QUOTA:'读数陈旧',UNKNOWN_QUOTA:'额度未知',
  BALANCE_CONFIRMATION_REQUIRED:'低于$5需确认',ADMISSION_OR_HEALTH_FAILED:'未准入或限流冷却',
  DAILY_RATE_LIMIT_QUARANTINE:'今日限流/报错已避让',BLOCKED_DAILY_QUARANTINE:'今日可用线路均已避让'
})[r] || r

function renderTimelineDetail(ev) {
  const raw=String(ev.detail || '').trim()
  if(!raw) return null
  if(raw.startsWith('{') && (ev.event==='推荐路线' || ev.event==='拒绝派单')) {
    try {
      const parsed=JSON.parse(raw)
      if(Array.isArray(parsed.rules)) {
        const rules=parsed.rules
        const passed=rules.filter(r=>r.priority>=4)
        const providers=new Set(rules.map(r=>r.provider).filter(Boolean))
        let summary=''
        if(passed.length) {
          const top=rules.find(r=>r.priority===5) || passed[0]
          const reason=ruleCn(top.rule)
          summary=`优选候选：${top.provider}/${top.model}（${reason} · 共核验 ${providers.size} 个渠道 / ${passed.length} 个可用模型）`
        } else {
          const blocked=[]
          const seen=new Set()
          for(const r of rules) {
            if(['VERIFIED_ALLOWLIST_AND_QUOTA','ADMITTED_AND_HEALTHY','WINDOWS_VERIFIED'].includes(r.rule)) continue
            if(!seen.has(r.provider)) {seen.add(r.provider); blocked.push(`${r.provider}:${ruleCn(r.rule)}`)}
          }
          summary=`门禁拦截（${parsed.code || '无可用路线'}）${blocked.length?' · '+blocked.slice(0,4).join('，'):''}`
        }
        const wrap=make('div',null,'tl-detail mono unbounded')
        const line=make('div',null,'section-bar')
        line.append(make('span',summary))
        const toggle=make('button',`查看明细 (${rules.length})`,'btn ghost sm'); toggle.type='button'
        const detailBox=make('pre',null,'tl-raw'); detailBox.hidden=true
        detailBox.textContent=rules.map(r=>`[L${r.priority}] ${r.provider}/${r.model} -> ${r.rule}`).join('\n')
        toggle.addEventListener('click',()=>{
          detailBox.hidden=!detailBox.hidden
          toggle.textContent=detailBox.hidden?`查看明细 (${rules.length})`:'收起明细'
        })
        line.append(toggle)
        wrap.append(line,detailBox)
        return wrap
      }
    } catch {}
  }
  const el=make('div',raw,'tl-detail mono')
  if(raw.length>220 || raw.split('\n').length>4) {
    let exp=false
    const btn=make('button','展开','btn ghost sm'); btn.type='button'
    btn.addEventListener('click',()=>{exp=!exp;el.classList.toggle('expanded',exp);btn.textContent=exp?'收起':'展开'})
    const container=make('div',null,'tl-detail unbounded')
    container.append(el,btn)
    return container
  }
  return el
}

function fmtEast8Ms(iso) {
  const ms=Date.parse(iso)
  if(!Number.isFinite(ms)) return iso || ''
  const d=new Date(ms+8*3600000)
  const p2=n=>String(n).padStart(2,'0')
  const p3=n=>String(n).padStart(3,'0')
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth()+1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${p3(d.getUTCMilliseconds())}`
}

const inlineIsoTsRe=/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g
const replaceInlineEast8=txt=>String(txt || '').replace(inlineIsoTsRe,m=>fmtEast8Ms(m))
// U14: display-only replacement of inline ISO timestamps into unified East-8 YYYY-MM-DD HH:mm:ss format
const replaceInlineDateTime=txt=>String(txt || '').replace(inlineIsoTsRe,m=>formatFullDateTime(m))

function compressLogText(logText) {
  if(!logText) return '暂无执行日志'
  const rawLines=String(logText).replace(/\r\n/g,'\n').split('\n')
  const entries=[]
  const isoRe=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)\s+(.*)$/
  const codexStartRe=/^开始\s+(codex|whale|dsh|gemini|claude)\s+([0-9a-f-]{8,})(?:\s*·\s*模型\s*(\S+))?$/i
  const codexReqRe=/^正在提交\s+Codex\s+模型请求\s+(\d+)\/(\d+)$/i
  const dshReqRe=/^正在提交\s+DSH\s+模型请求\s+第\s*(\d+)\s*轮(?:\s*\(([^)]+)\))?$/i
  for(const line of rawLines) {
    if(!line.trim() && !entries.length) continue
    const m=line.match(isoRe)
    if(m) {
      let core=replaceInlineEast8(m[2]).trim()
      const sm=core.match(codexStartRe)
      if(sm) {
        const agName=agentLabel(sm[1].toLowerCase())
        core=`:send: 启动 ${agName} 受控执行会话（#${sm[2].slice(0,8)}${sm[3] ? ' · 模型 '+sm[3] : ''}）`
      }
      const rm=core.match(codexReqRe)
      const dm=core.match(dshReqRe)
      entries.push({
        ts:m[1],
        core,
        extra:[],
        codexRound:rm ? {agent:'Codex',round:Number(rm[1]),limit:Number(rm[2]),model:''}
          : dm ? {agent:'DSH',round:Number(dm[1]),limit:null,model:dm[2] || ''}
          : null
      })
    } else if(entries.length) {
      if(line.trim()) entries[entries.length-1].extra.push(replaceInlineEast8(line))
    } else if(line.trim()) {
      entries.push({ts:null,core:replaceInlineEast8(line),extra:[],codexRound:null})
    }
  }
  if(!entries.length) return '暂无执行日志'
  const deduped=[]
  for(const ent of entries) {
    const prev=deduped[deduped.length-1]
    if(ent.codexRound && prev?.codexRound && !ent.extra.length && !prev.extra.length &&
       ent.codexRound.agent===prev.codexRound.agent && ent.codexRound.limit===prev.codexRound.limit) {
      prev.codexEndRound=ent.codexRound.round
      prev.codexCount=(prev.codexCount || 1)+1
      prev.latestTs=ent.ts || prev.latestTs
      if(ent.codexRound.model) prev.codexModel=ent.codexRound.model
      continue
    }
    if(ent.codexRound) {
      deduped.push({
        ...ent,
        latestTs:ent.ts,
        repeat:0,
        codexAgent:ent.codexRound.agent,
        codexModel:ent.codexRound.model || '',
        codexStartRound:ent.codexRound.round,
        codexEndRound:ent.codexRound.round,
        codexLimit:ent.codexRound.limit,
        codexCount:1
      })
      continue
    }
    if(prev && ent.core && ent.core===prev.core && !ent.extra.length && !prev.extra.length) {
      prev.repeat=(prev.repeat || 0)+1
      prev.latestTs=ent.ts || prev.latestTs
    } else {
      deduped.push({...ent,latestTs:ent.ts,repeat:0})
    }
  }
  deduped.reverse()
  return deduped.map(ent=>{
    const stamp=ent.latestTs ? (/T/.test(ent.latestTs) ? fmtEast8Ms(ent.latestTs) : ent.latestTs) : ''
    let displayCore=ent.core
    if(ent.codexRound) {
      const ag=ent.codexAgent || 'Codex'
      const roundLabel=ent.codexLimit ? `${ent.codexEndRound}/${ent.codexLimit}` : `第 ${ent.codexEndRound}`
      const mdlSuffix=ent.codexModel ? ` (${ent.codexModel})` : ''
      displayCore=ent.codexCount>1
        ? `:zap: ${ag} 多轮推理与沙箱工具调用中 · ${roundLabel} 轮${mdlSuffix}（前序第 ${ent.codexStartRound}~${ent.codexEndRound-1} 轮连续请求已自动折叠）`
        : `[${ent.codexLimit ? `第 ${ent.codexEndRound}/${ent.codexLimit} 轮` : `第 ${ent.codexEndRound} 轮`}] 提交 ${ag} 模型推理请求${mdlSuffix}`
    }
    const repeatSuffix=ent.repeat>0 ? `  （连续重复 ${ent.repeat+1} 次）` : ''
    const head=(stamp ? `${stamp}  ` : '')+displayCore+repeatSuffix
    return ent.extra.length ? [head,...ent.extra.map(x=>'  '+x)].join('\n') : head
  }).join('\n')
}

function parseCodexLiveStatus(logText,task=null) {
  const src=String(logText || '')
  if(!src) return null
  const startMatch=src.match(/开始\s+(codex|whale|dsh)\s+([0-9a-f-]{8,})(?:\s*·\s*模型\s*(\S+))?/i)
  const codexReqMatches=[...src.matchAll(/正在提交\s+Codex\s+模型请求\s+(\d+)\/(\d+)/gi)]
  const dshReqMatches=[...src.matchAll(/正在提交\s+DSH\s+模型请求\s+第\s*(\d+)\s*轮(?:\s*\(([^)]+)\))?/gi)]
  const dshBootMatch=src.match(/已启动\s+DSH\s+受控沙箱\s*·\s*模型\s*(\S+)/i)
  if(!startMatch && !codexReqMatches.length && !dshReqMatches.length && !dshBootMatch) return null

  const isDsh=Boolean(dshReqMatches.length || dshBootMatch || /^(?:whale|dsh)$/i.test(startMatch?.[1] || task?.assignee || ''))
  if(isDsh) {
    const lastReq=dshReqMatches.at(-1)
    const round=lastReq ? Number(lastReq[1]) : 0
    const modelFromLog=lastReq?.[2] || dshBootMatch?.[1] || startMatch?.[3] || task?.execution_model || ''
    const stepMatches=[...src.matchAll(/(?:\[步骤\s*\d+\]\s*\[(?:进展|修改文件|读取文件|检索代码|执行命令|联网检索|阶段规划|调用工具|思考)\]\s*[^\r\n]+|\[第\s*\d+\s*轮\s*·\s*流式生成中\]\s*[^\r\n]+)/g)]
    const finished=/DSH\s*会话已返回完整结果/.test(src)
    return {
      agentName:'DSH',
      sessionId:startMatch ? startMatch[2].slice(0,8) : null,
      model:modelFromLog,
      round,
      limit:null,
      finished,
      latestAction:finished
        ? '✓ 已生成最终回执 REPLY.md'
        : (stepMatches.at(-1)?.[0] || (round>0
            ? `正在进行第 ${round} 轮模型推理与工具执行（${modelFromLog || 'DSH 受控通道'}）…`
            : `已启动受控沙箱，正在连接模型 ${modelFromLog || ''}…`))
    }
  }

  const lastReq=codexReqMatches.at(-1)
  const round=lastReq ? Number(lastReq[1]) : 0
  const limit=lastReq ? Number(lastReq[2]) : 160
  const modelFromLog=startMatch?.[3] || task?.execution_model || ''
  const stepMatches=[...src.matchAll(/\[第\s*\d+\s*轮\]\s*(\[(?:进展|修改文件|执行命令|调用工具|思考)\]\s*[^\r\n]+)/g)]
  const finished=/Codex\s*已返回最终回执/.test(src)
  return {
    agentName:'Codex',
    sessionId:startMatch ? startMatch[2].slice(0,8) : null,
    model:modelFromLog,
    round,
    limit,
    finished,
    latestAction:finished
      ? '✓ 已生成最终回执 REPLY.md'
      : (stepMatches.at(-1)?.[1] || (round>0 ? `已完成 ${Math.max(0,round-1)} 轮上下文分析与工具交互，正在进行第 ${round} 轮模型推理…` : '正在初始化受控沙箱环境…'))
  }
}

function renderCodexLiveStrip(task,logText) {
  const info=parseCodexLiveStatus(logText,task)
  if(!info) return null
  const running=task.status==='执行中' && !info.finished
  const pct=info.limit ? Math.min(100,Math.max(2,Math.round((info.round/info.limit)*100))) : null
  const box=make('div',null,'codex-live-strip')
  const top=make('div',null,'codex-live-top')
  const left=make('div',null,'tags')
  left.append(
    statusTag(running ? `${info.agentName} 多轮执行中` : `${info.agentName} 会话已结束`,running ? 'run' : (task.status==='已通过'||info.finished ? 'ok' : 'info'),{pulse:running}),
    tag(info.limit ? `第 ${info.round} / ${info.limit} 轮` : (info.round>0 ? `第 ${info.round} 轮推理` : '沙箱初始化'),'ac'),
    ...(info.model ? [make('span',`模型 ${info.model}`,'model-pill')] : []),
    ...(info.sessionId ? [make('span',`会话 #${info.sessionId}`,'meta mono')] : [])
  )
  top.append(left,make('span',pct!==null ? `预算使用 ${pct}%` : (running ? '实时流式监听中' : '会话已完成'),'meta mono'))
  if(pct!==null) {
    const bar=make('div',null,`bar s-${pct>=85?'warn':'ok'}`), fill=make('i')
    fill.style.width=`${pct}%`
    bar.append(fill)
    box.append(top,bar)
  } else {
    box.append(top)
  }
  const stepLine=make('div',info.latestAction,'codex-live-step mono')
  box.append(stepLine)
  return box
}

function reverseProgressMd(mdText) {
  const src=String(mdText || '').trim()
  if(!src) return ''
  const lines=src.replace(/\r\n/g,'\n').split('\n')
  let header=''
  let idx=0
  while(idx<lines.length && !lines[idx].trim()) idx++
  if(idx<lines.length && /^#\s+/.test(lines[idx].trim())) {
    header=lines[idx].trim()
    idx++
  }
  const blocks=[]
  let cur=null
  for(;idx<lines.length;idx++) {
    const ln=lines[idx]
    if(!ln.trim()) continue
    if(/^([-*+]|\d+[.)])\s+/.test(ln) || /^#{2,4}\s+/.test(ln)) {
      if(cur) blocks.push(cur)
      cur=[ln]
    } else if(cur) {
      cur.push(ln)
    } else {
      cur=[ln]
    }
  }
  if(cur) blocks.push(cur)
  if(blocks.length<=1) return src
  blocks.reverse()
  return (header ? header+'\n\n' : '')+blocks.map(b=>b.join('\n')).join('\n')
}

// Secondary Confirmation Modal (Zero Password Boxes!)
const confirmDialog=get('confirm-dialog')
function openConfirm({title='确认操作',desc='',meta='',kvCards=null,okLabel='确认执行',cancelLabel='',hideOk=false,successMsg='',onConfirm=null,onAlternate=null}) {
  get('confirm-title').textContent=title
  const descEl=get('confirm-desc')
  descEl.textContent=desc || ''
  descEl.hidden=!desc
  const metaEl=get('confirm-meta')
  if(Array.isArray(kvCards) && kvCards.length) {
    const wrap=make('div',null,'confirm-kv-list')
    for(const rows of kvCards) {
      const card=make('div',null,'confirm-kv-card')
      for(const [k,v,isErr] of rows) {
        card.append(make('span',k,'confirm-kv-k'),make('span',v || '—','confirm-kv-v'+(isErr?' err':'')))
      }
      wrap.append(card)
    }
    metaEl.replaceChildren(wrap)
    metaEl.hidden=false
  } else {
    metaEl.textContent=meta || ''
    metaEl.hidden=!meta
  }
  get('confirm-error').textContent=''
  const okBtn=get('confirm-ok')
  okBtn.textContent=okLabel
  okBtn.hidden=Boolean(hideOk)
  get('confirm-cancel').textContent=cancelLabel || (hideOk ? '关闭' : '取消')
  get('confirm-alternate').hidden=!onAlternate
  pendingConfirmAlternate=onAlternate
  pendingConfirmAction=hideOk ? null : onConfirm
  pendingConfirmSuccess=successMsg
  confirmDialog.showModal()
}
let pendingConfirmSuccess=''
let pendingConfirmAlternate=null
// S11: while the confirmed action is running the dialog cannot be dismissed (Esc / 取消), so its result is always seen
let confirmRunning=false
get('confirm-cancel').addEventListener('click',()=>{if(!confirmRunning) confirmDialog.close()})
confirmDialog.addEventListener('cancel',e=>{if(confirmRunning) e.preventDefault()})
confirmDialog.addEventListener('close',()=>{
  if(confirmRunning) {confirmDialog.showModal(); return}
  if(!confirmDialog.open) pendingConfirmAction=null
})
get('confirm-form').addEventListener('submit',async e=>{
  e.preventDefault()
  if(!pendingConfirmAction || confirmRunning) return
  const btn=get('confirm-ok'), cancelBtn=get('confirm-cancel')
  const alternate=get('confirm-alternate')
  const approvalOnly=e.submitter===alternate
  const okMsg=approvalOnly ? '已验收通过' : pendingConfirmSuccess
  confirmRunning=true
  busy(btn,true); cancelBtn.disabled=true; alternate.disabled=true
  get('confirm-error').textContent=''
  try {
    await (approvalOnly ? pendingConfirmAlternate : pendingConfirmAction)()
    confirmRunning=false
    confirmDialog.close()
    if(okMsg) toast(okMsg,'ok')
  } catch(err) {
    get('confirm-error').textContent=err.message || '执行失败'
  } finally {
    confirmRunning=false
    busy(btn,false); cancelBtn.disabled=false; alternate.disabled=false
  }
})

// Local Project Picker (User Point 4)
async function loadProjects(force=false) {
  const sel=get('t-proj-filter')
  try {
    const res=await api('/api/projects'+(force?'?refresh=1':''))
    projectsData=res.projects || []
    populateProjectFilter()
    sel.title=''
  } catch(err) {
    // U15: surface the failure on the filter itself instead of silently showing an empty project list
    sel.title=`本地项目列表同步失败：${err.message || '网络异常'}（点右上角「刷新」重试）`
    if(!projectsData.length && sel.options[0]) sel.options[0].textContent='全部项目（项目列表同步失败）'
  }
}
function populateProjectFilter() {
  const sel=get('t-proj-filter')
  const prev=sel.value || taskProjFilter
  sel.replaceChildren(make('option','全部项目'))
  sel.firstChild.value=''
  for(const p of projectsData) {
    const opt=make('option',`${p.name} (${p.group})`)
    opt.value=p.path
    sel.append(opt)
  }
  if(prev && [...sel.options].some(o=>o.value===prev)) {
    sel.value=prev
  } else if(prev && !projectsData.length) {
    sel.value=''
  } else {
    sel.value=''
    if(taskProjFilter && projectsData.length) taskProjFilter=''
  }
}
function setSelectedRepo(proj) {
  const input=get('c-repo'), search=get('c-repo-search'), clear=get('c-repo-clear'), badge=get('c-selected-repo'), menu=get('c-repo-menu')
  if(!proj) {
    input.value=''; search.value=''; clear.hidden=true; badge.hidden=true; menu.hidden=true
    if(typeof syncComposerNodeUi==='function') syncComposerNodeUi()
    return
  }
  input.value=proj.path
  search.value=proj.name
  clear.hidden=false
  badge.hidden=false
  const winTag=proj.win_supported===false ? ' · 仅 Mac 节点' : ''
  badge.textContent=`项目目录：${proj.path}${proj.is_git ? (proj.branch?` · 分支 ${proj.branch}`:'') : ' · 派单时自动初始化 Git 安全分支'}${winTag}`
  menu.hidden=true
  if(typeof syncComposerNodeUi==='function') syncComposerNodeUi()
}
function renderRepoMenu(query='') {
  const menu=get('c-repo-menu')
  const q=query.trim().toLowerCase()
  const filtered=projectsData.filter(p=>!q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
  const items=[]
  const noneBtn=make('button',null,'proj-opt')
  noneBtn.type='button'
  noneBtn.append(make('span','不绑定项目（纯文本 / 调研任务）'),make('span','留空','sub'))
  noneBtn.addEventListener('click',()=>setSelectedRepo(null))
  items.push(noneBtn)
  for(const p of filtered) {
    const btn=make('button',null,'proj-opt'+(get('c-repo').value===p.path?' active':''))
    btn.type='button'
    const left=make('span',`${p.name} `)
    left.append(make('span',`· ${p.group}${p.is_git?'':' · 未建Git'}`,'meta'))
    btn.append(left,make('span',p.path,'sub'))
    btn.addEventListener('click',()=>setSelectedRepo(p))
    items.push(btn)
  }
  if(q.startsWith('/')) {
    const customBtn=make('button',null,'proj-opt')
    customBtn.type='button'
    customBtn.append(make('span',`使用自定义路径`),make('span',query.trim(),'sub'))
    customBtn.addEventListener('click',()=>setSelectedRepo({name:query.trim().split('/').pop()||query.trim(),path:query.trim(),is_git:true}))
    items.push(customBtn)
  }
  menu.replaceChildren(...items)
  menu.hidden=false
}
get('c-repo-search').addEventListener('focus',()=>renderRepoMenu(get('c-repo-search').value===projectsData.find(p=>p.path===get('c-repo').value)?.name ? '' : get('c-repo-search').value))
get('c-repo-search').addEventListener('input',e=>{
  if(!e.target.value.trim()) {get('c-repo').value='';get('c-repo-clear').hidden=true;get('c-selected-repo').hidden=true}
  renderRepoMenu(e.target.value)
})
get('c-repo-clear').addEventListener('click',()=>setSelectedRepo(null))
document.addEventListener('click',e=>{
  if(!e.target.closest('#c-proj-picker')) get('c-repo-menu').hidden=true
})

// Composer Modal & Persistent Draft (Preserves all typed info when collapsed/closed!)
const composerDialog=get('composer-dialog')
const composerDraftKey='dashboard-composer-draft'

function syncPluginAgentSelects(plugins=[]) {
  if(!Array.isArray(plugins)) return
  const disabledSet=new Set()
  const customEnabled=[]
  for(const p of plugins) {
    if(!p || !p.id) continue
    if(p.name) identityLabels.agents[p.id]=p.name
    if(p.category==='builtin' && p.enabled===false) disabledSet.add(p.id)
    if(p.category==='custom' && p.enabled!==false) customEnabled.push(p)
  }
  const assigneeSel=get('c-assignee')
  if(assigneeSel) {
    for(const opt of [...assigneeSel.querySelectorAll('option[data-custom-agent="1"]')]) opt.remove()
    for(const opt of assigneeSel.options) {
      if(opt.value) opt.hidden=disabledSet.has(opt.value)
    }
    const unassignedOpt=[...assigneeSel.options].find(o=>o.value==='') || null
    for(const ca of customEnabled) {
      const opt=document.createElement('option')
      opt.value=ca.id
      opt.dataset.customAgent='1'
      opt.textContent=`${ca.name} (个人智能体 · ${ca.driver})`
      assigneeSel.insertBefore(opt,unassignedOpt)
    }
  }
  const leadSel=get('c-lead')
  if(leadSel) {
    for(const opt of [...leadSel.querySelectorAll('option[data-custom-agent="1"]')]) opt.remove()
    for(const opt of leadSel.options) {
      if(opt.value) opt.hidden=disabledSet.has(opt.value)
    }
    for(const ca of customEnabled.filter(x=>x.supports_lead!==false)) {
      const opt=document.createElement('option')
      opt.value=ca.id
      opt.dataset.customAgent='1'
      opt.textContent=`${ca.name} (${ca.driver})`
      leadSel.append(opt)
    }
  }
}

async function loadModelCatalog() {
  try {
    modelCatalogData=await api('/api/models/catalog')
    if(Array.isArray(modelCatalogData?.plugins)) syncPluginAgentSelects(modelCatalogData.plugins)
    populateComposerModelSelect(get('c-assignee')?.value || 'whale',{preserveValue:true})
  } catch {}
}

function syncComposerCustomModelVisibility() {
  const sel=get('c-model'), customRow=get('c-model-custom-row')
  if(!sel || !customRow) return
  customRow.hidden=sel.value!=='__custom__'
}

function populateComposerModelSelect(assignee,{preserveValue=false,targetValue=null}={}) {
  const sel=get('c-model'), fieldWrap=get('c-model-field'), customRow=get('c-model-custom-row')
  if(!sel) return
  const prevVal=targetValue!==null ? targetValue : (preserveValue ? sel.value : '')
  if(!assignee) {
    const noneOpt=make('option','随分派执行者决定（默认）'); noneOpt.value=''
    sel.replaceChildren(noneOpt)
    sel.disabled=true
    if(customRow) customRow.hidden=true
    return
  }
  sel.disabled=false
  const spec=getExecutorModelSpec(assignee)
  const defLabel=spec?.default_label || (spec?.default_model ? `默认模型（${spec.default_model}）` : '默认自动优选（不变）')
  const defOpt=make('option',defLabel); defOpt.value=''
  const children=[defOpt]
  const opts=Array.isArray(spec?.options) ? spec.options : []
  const hasGroups=opts.some(o=>o.group)
  if(hasGroups) {
    const byGroup=new Map()
    for(const o of opts) {
      const g=o.group || '可选模型'
      if(!byGroup.has(g)) byGroup.set(g,[])
      byGroup.get(g).push(o)
    }
    for(const [gName,gItems] of byGroup) {
      const og=document.createElement('optgroup')
      og.label=gName
      for(const o of gItems) {
        const el=make('option',o.label || o.value); el.value=o.value
        og.append(el)
      }
      children.push(og)
    }
  } else {
    for(const o of opts) {
      const el=make('option',o.label || o.value); el.value=o.value
      children.push(el)
    }
  }
  if(spec?.allow_custom) {
    const customOpt=make('option',':pen: 自定义渠道/模型 (provider/model)…')
    customOpt.value='__custom__'
    children.push(customOpt)
  }
  sel.replaceChildren(...children)
  if(prevVal && [...sel.querySelectorAll('option')].some(o=>o.value===prevVal)) {
    sel.value=prevVal
  } else if(prevVal && prevVal!=='__custom__' && spec?.allow_custom) {
    sel.value='__custom__'
    const customIn=get('c-model-custom')
    if(customIn && !customIn.value) customIn.value=prevVal
  } else {
    sel.value=''
  }
  if(fieldWrap) fieldWrap.hidden=false
  syncComposerCustomModelVisibility()
}

function getComposerManualModel() {
  const sel=get('c-model')
  if(!sel || !sel.value) return ''
  if(sel.value==='__custom__') return (get('c-model-custom')?.value || '').trim()
  return sel.value.trim()
}

function hasComposerDraftContent() {
  const desc=get('c-desc')?.value.trim() || ''
  const title=get('c-title')?.value.trim() || ''
  const criteria=get('c-criteria')?.value.trim() || ''
  const repo=get('c-repo')?.value.trim() || ''
  const manualMdl=getComposerManualModel()
  const imgTarget=get('c-image-target')?.value || ''
  const hasRef=Boolean(get('c-ref-file')?.files?.length)
  const hasAtts=composerAttachments.length>0
  const hasArena=document.querySelectorAll('.arena-channel-cb:checked').length>0
  return Boolean(desc || title || criteria || repo || manualMdl || imgTarget || hasRef || hasAtts || hasArena || activeExpiringPreset)
}

function syncQuickCreateDraftBadge() {
  const quick=get('quick-create')
  if(!quick) return
  if(hasComposerDraftContent()) quick.replaceChildren(document.createTextNode('＋ 新建任务'),make('span',' (草稿)','lbl-m'))
  else quick.textContent='＋ 新建任务'
}

let composerDraftTimer=null
function saveComposerDraft() {
  if(composerDraftTimer) {clearTimeout(composerDraftTimer); composerDraftTimer=null}
  try {
    const draft={
      desc:get('c-desc')?.value || '',
      title:get('c-title')?.value || '',
      criteria:get('c-criteria')?.value || '',
      assignee:get('c-assignee')?.value ?? 'whale',
      manualModel:get('c-model')?.value || '',
      manualModelCustom:get('c-model-custom')?.value || '',
      executionNode:get('c-node')?.value || 'mac',
      lead:get('c-lead')?.value || 'whale',
      repo:get('c-repo')?.value || '',
      repoSearch:get('c-repo-search')?.value || '',
      depends:get('c-depends')?.value || '',
      imageTarget:get('c-image-target')?.value || '',
      imageCount:get('c-image-count')?.value || '4',
      arenaChannels:[...document.querySelectorAll('.arena-channel-cb:checked')].map(el=>el.value),
      autoApprove:Boolean(get('c-auto-approve')?.checked),
      blind:Boolean(get('c-blind')?.checked),
      sides:get('c-sides')?.value || 'plan-dsh,plan-codex',
      review:Boolean(get('c-review')?.checked),
      moreOpen:Boolean(get('c-more') && !get('c-more').hidden),
      imageExpanded:Boolean(composerImageExpanded),
      presetTaskType:activePresetTaskType || null
    }
    localStorage.setItem(composerDraftKey,JSON.stringify(draft))
  } catch {}
  syncQuickCreateDraftBadge()
}
function scheduleSaveComposerDraft() {
  if(composerDraftTimer) clearTimeout(composerDraftTimer)
  composerDraftTimer=setTimeout(()=>{composerDraftTimer=null; saveComposerDraft()},220)
}
window.addEventListener('pagehide',()=>{if(composerDraftTimer) saveComposerDraft()})

function restoreComposerDraft() {
  try {
    const raw=localStorage.getItem(composerDraftKey)
    if(!raw) return
    const d=JSON.parse(raw)
    if(!d || typeof d!=='object') return
    if(typeof d.desc==='string' && get('c-desc')) get('c-desc').value=d.desc
    if(typeof d.title==='string' && get('c-title')) get('c-title').value=d.title
    if(typeof d.criteria==='string' && get('c-criteria')) get('c-criteria').value=d.criteria
    if(typeof d.assignee==='string' && get('c-assignee')) get('c-assignee').value=d.assignee
    if(typeof d.manualModelCustom==='string' && get('c-model-custom')) get('c-model-custom').value=d.manualModelCustom
    populateComposerModelSelect(get('c-assignee')?.value ?? 'whale',{targetValue:typeof d.manualModel==='string'?d.manualModel:''})
    if(typeof d.executionNode==='string' && get('c-node')) get('c-node').value=d.executionNode
    if(typeof d.lead==='string' && get('c-lead')) get('c-lead').value=d.lead
    if(typeof d.imageTarget==='string' && get('c-image-target')) get('c-image-target').value=d.imageTarget
    if(typeof d.imageCount==='string' && get('c-image-count')) get('c-image-count').value=d.imageCount
    if(Array.isArray(d.arenaChannels)) {
      for(const cb of document.querySelectorAll('.arena-channel-cb')) {
        cb.checked=d.arenaChannels.includes(cb.value)
      }
    }
    if(d.repo) {
      setSelectedRepo({name:d.repoSearch || d.repo.split('/').pop() || d.repo,path:d.repo,is_git:true})
    }
    if(get('c-auto-approve')) get('c-auto-approve').checked=Boolean(d.autoApprove)
    if(get('c-blind')) get('c-blind').checked=Boolean(d.blind)
    if(get('c-sides')) {
      if(typeof d.sides==='string') get('c-sides').value=d.sides
      get('c-sides').hidden=!d.blind
    }
    if(get('c-review')) get('c-review').checked=Boolean(d.review)
    if(get('c-more')) {
      get('c-more').hidden=!d.moreOpen
      get('c-more-toggle')?.classList.toggle('active-toggle',Boolean(d.moreOpen))
    }
    composerImageExpanded=Boolean(d.imageExpanded)
    activePresetTaskType=d.presetTaskType || null
  } catch {}
}

function clearExpiringPresetBar() {
  activeExpiringPreset=null
  activePresetTaskType=null
  composerImageExpanded=false
  const expBar=get('c-expiring-preset-bar')
  if(expBar) {expBar.hidden=true; expBar.replaceChildren()}
  const startBtn=get('c-create-start')
  if(startBtn) startBtn.replaceChildren(make('span','创建并立即开始 ↵','wide-label'),make('span','创建并开始','compact-label'))
  syncGrokOptionVisibility()
  saveComposerDraft()
}

function resetComposerDraft({close=false}={}) {
  if(get('c-desc')) get('c-desc').value=''
  if(get('c-title')) get('c-title').value=''
  if(get('c-criteria')) get('c-criteria').value=''
  if(get('c-assignee')) get('c-assignee').value='whale'
  if(get('c-model-custom')) get('c-model-custom').value=''
  populateComposerModelSelect('whale',{targetValue:''})
  if(get('c-node')) get('c-node').value='mac'
  if(get('c-lead')) get('c-lead').value='whale'
  if(get('c-depends')) get('c-depends').value=''
  setSelectedRepo(null)
  if(get('c-image-target')) get('c-image-target').value=''
  if(get('c-ref-file')) get('c-ref-file').value=''
  if(get('c-attach-input')) get('c-attach-input').value=''
  clearComposerAttachmentsState()
  if(get('c-image-count')) get('c-image-count').value='4'
  if(typeof updateRefFileUi==='function') updateRefFileUi()
  for(const cb of document.querySelectorAll('.arena-channel-cb')) cb.checked=false
  if(typeof updateArenaUi==='function') updateArenaUi()
  if(get('c-auto-approve')) get('c-auto-approve').checked=false
  if(get('c-blind')) get('c-blind').checked=false
  if(get('c-review')) get('c-review').checked=false
  if(get('c-sides')) get('c-sides').hidden=true
  if(get('c-hint')) get('c-hint').textContent=''
  composerPartial=null
  clearExpiringPresetBar()
  try {localStorage.removeItem(composerDraftKey)} catch {}
  syncQuickCreateDraftBadge()
  if(close) toggleComposer(false)
}

function toggleComposer(open) {
  if(authMode!=='exec') return
  if(open) {
    populateDependsSelect()
    populateComposerModelSelect(get('c-assignee')?.value ?? 'whale',{preserveValue:true})
    syncGrokOptionVisibility()
    syncComposerNodeUi({fetchWinHealth:true})
    if(composerDialog && !composerDialog.open) composerDialog.showModal()
    const descEl=get('c-desc')
    if(descEl) {
      descEl.focus()
      const len=descEl.value.length
      try {descEl.setSelectionRange(len,len)} catch {}
    }
  } else {
    saveComposerDraft()
    if(composerDialog?.open) composerDialog.close()
  }
  syncQuickCreateDraftBadge()
}

let composerWinHealthSeq=0
function renderComposerNodePreflight(box,{readiness=null,warning=null,loading=false}={}) {
  if(!box) return
  if(warning) {
    box.hidden=false
    box.className='node-preflight-box err'
    box.replaceChildren(make('strong',warning))
    return
  }
  if(loading && !readiness) {
    box.hidden=false
    box.className='node-preflight-box'
    box.replaceChildren(make('span','正在检查 Win 执行节点 (win-worker · 配置的 Tailscale 地址) 三项健康门禁…','meta'))
    return
  }
  if(!readiness) {
    box.hidden=true
    box.replaceChildren()
    return
  }
  box.hidden=false
  box.className=`node-preflight-box ${readiness.ok?'ok':'warn'}`
  const head=make('div',null,'tags')
  head.append(
    tag(readiness.ok ? 'Win 节点三项健康检查通过' : 'Win 节点未就绪（派单将留在 Hub 排队防丢单）',readiness.ok?'ok':'warn'),
    make('span',`${readiness.node_name || 'win-worker'} · ${readiness.checks?.tailscale?.ip || '配置的 Tailscale 地址'}`,'meta mono')
  )
  const list=make('div',null,'node-check-list')
  const checks=[
    ['① Tailscale 在线',readiness.checks?.tailscale],
    ['② Win 服务心跳',readiness.checks?.worker],
    ['③ 目标 Agent / Magpie 3425',readiness.checks?.agent]
  ]
  for(const [label,ch] of checks) {
    const row=make('span',null,'node-check-row')
    row.append(tag(ch?.ok ? `✓ ${label}` : `✕ ${label}`,ch?.ok?'ok':'err'),make('span',ch?.detail || '','meta'))
    list.append(row)
  }
  box.replaceChildren(head,list)
}

function syncComposerNodeUi({fetchWinHealth=false}={}) {
  const assigneeSel=get('c-assignee'), nodeSel=get('c-node'), iconSlot=get('c-agent-icon'), box=get('c-node-health')
  const assignee=assigneeSel?.value || ''
  if(iconSlot) {
    const ic=agentIconEl(assignee,{size:18,showAntiBadge:false})
    iconSlot.replaceChildren(...(ic ? [ic] : []))
  }
  if(!nodeSel) return
  const repoPath=get('c-repo')?.value.trim() || ''
  const proj=projectsData.find(p=>p.path===repoPath) || null
  const winOpt=[...nodeSel.options].find(o=>o.value==='win')
  const macOnlyProj=Boolean(proj && proj.win_supported===false)
  const cloudOnlyAgent=assignee==='alice' || assignee==='dot' || assignee==='grok' || assignee==='cloudbase-image'
  if(winOpt) {
    winOpt.disabled=macOnlyProj || cloudOnlyAgent
  }
  if(macOnlyProj && nodeSel.value==='win') {
    nodeSel.value='mac'
    renderComposerNodePreflight(box,{warning:proj.win_block_reason || 'macOS .app 类工程仅支持在 Mac 节点构建与发布，已自动切换为 Mac 本机'})
    return
  }
  if(cloudOnlyAgent && nodeSel.value==='win') {
    nodeSel.value='mac'
    const reason=assignee==='alice' ? `${agentLabel('alice')} 为远端异步回执通道，由 Hub 统一收发，无需落 Win 节点` : `${agentLabel(assignee)} 仅在 Mac Hub 本机提供`
    renderComposerNodePreflight(box,{warning:reason})
    return
  }
  if(nodeSel.value!=='win') {
    renderComposerNodePreflight(box,{readiness:null})
    return
  }
  if(!fetchWinHealth && !authMode) return
  const seq=++composerWinHealthSeq
  renderComposerNodePreflight(box,{loading:true})
  const q=assignee ? `?agent=${encodeURIComponent(assignee)}` : ''
  api(`/api/nodes/win/health${q}`).then(res=>{
    if(seq!==composerWinHealthSeq || get('c-node')?.value!=='win') return
    renderComposerNodePreflight(box,{readiness:res.readiness})
  }).catch(()=>{
    if(seq!==composerWinHealthSeq) return
    renderComposerNodePreflight(box,{warning:'无法读取 Win 节点健康状态，派单将自动进入 Hub 安全队列'})
  })
}
get('c-assignee')?.addEventListener('change',()=>{
  populateComposerModelSelect(get('c-assignee')?.value || '',{preserveValue:false})
  syncComposerNodeUi({fetchWinHealth:true})
  scheduleSaveComposerDraft()
})
get('c-model')?.addEventListener('change',()=>{
  syncComposerCustomModelVisibility()
  if(get('c-model')?.value==='__custom__') get('c-model-custom')?.focus()
  scheduleSaveComposerDraft()
})
get('c-model-custom')?.addEventListener('input',()=>scheduleSaveComposerDraft())
get('c-node')?.addEventListener('change',()=>{syncComposerNodeUi({fetchWinHealth:true}); scheduleSaveComposerDraft()})
composerDialog?.addEventListener('close',()=>saveComposerDraft())
composerDialog?.addEventListener('click',e=>{
  if(e.target===composerDialog) toggleComposer(false)
})

const EXPIRING_WEEK_MS=7*24*3600000
const fmtExpiringRemain=diffMs=>diffMs<=48*3600000
  ? `剩 ${Math.max(1,Math.ceil(diffMs/3600000))}h`
  : `剩 ${Math.max(1,Math.ceil(diffMs/86400000))}天`

const ALICE_BROWSER_ASSET_IDS=new Set(['alice-flow-browser','alice-gemini-browser'])
const isAliceOnlyTask=t=>Boolean(
  ALICE_BROWSER_ASSET_IDS.has(String(t?.spec?.target_asset_id || '')) ||
  t?.spec?.execution_mode==='alice_browser' ||
  t?.spec?.target_provider==='remote-collab' ||
  ['alice-flow','alice-gemini-web'].includes(t?.spec?.channel)
)
const isGenerativeMediaTask=t=>Boolean(
  t && (
    t.task_type==='image' ||
    t.task_type==='video' ||
    t.assignee==='cloudbase-image' ||
    isAliceOnlyTask(t) ||
    t.spec?.fanout_parent ||
    t.spec?.gpu_target
  )
)

const CLIENT_COMPOUND_PKG_EXTS=[
  ['.app.zip',{kind:'mac',badge:'macOS 应用包 (.app.zip)',icon:':monitor:',install:true}],
  ['.app.tar.gz',{kind:'mac',badge:'macOS 应用包 (.app.tar.gz)',icon:':monitor:',install:true}],
  ['.tar.gz',{kind:'archive',badge:'压缩资源包 (.tar.gz)',icon:':package:',install:false}],
  ['.tar.bz2',{kind:'archive',badge:'压缩资源包 (.tar.bz2)',icon:':package:',install:false}],
  ['.tar.xz',{kind:'archive',badge:'压缩资源包 (.tar.xz)',icon:':package:',install:false}]
]
const CLIENT_SINGLE_PKG_EXTS={
  '.apk':{kind:'apk',badge:'Android 安装包 (.apk)',icon:':bot:',install:true},
  '.aab':{kind:'apk',badge:'Android Bundle (.aab)',icon:':bot:',install:false},
  '.xapk':{kind:'apk',badge:'Android 扩展包 (.xapk)',icon:':bot:',install:true},
  '.dmg':{kind:'mac',badge:'macOS 安装映像 (.dmg)',icon:':monitor:',install:true},
  '.pkg':{kind:'mac',badge:'macOS 安装包 (.pkg)',icon:':monitor:',install:true},
  '.mpkg':{kind:'mac',badge:'macOS 安装包 (.mpkg)',icon:':monitor:',install:true},
  '.ipa':{kind:'mobile',badge:'iOS 安装包 (.ipa)',icon:':phone:',install:true},
  '.exe':{kind:'desktop',badge:'Windows 安装包 (.exe)',icon:':monitor:',install:true},
  '.msi':{kind:'desktop',badge:'Windows 安装器 (.msi)',icon:':monitor:',install:true},
  '.deb':{kind:'desktop',badge:'Linux 安装包 (.deb)',icon:':terminal:',install:true},
  '.rpm':{kind:'desktop',badge:'Linux 安装包 (.rpm)',icon:':terminal:',install:true},
  '.appimage':{kind:'desktop',badge:'Linux 应用包 (.AppImage)',icon:':terminal:',install:true},
  '.zip':{kind:'archive',badge:'压缩资源包 (.zip)',icon:':package:',install:false},
  '.tgz':{kind:'archive',badge:'压缩资源包 (.tgz)',icon:':package:',install:false},
  '.7z':{kind:'archive',badge:'压缩资源包 (.7z)',icon:':package:',install:false},
  '.rar':{kind:'archive',badge:'压缩资源包 (.rar)',icon:':package:',install:false},
  '.jar':{kind:'archive',badge:'Java 构建包 (.jar)',icon:':package:',install:false},
  '.war':{kind:'archive',badge:'Web 归档包 (.war)',icon:':package:',install:false},
  '.whl':{kind:'archive',badge:'Python 构建包 (.whl)',icon:':package:',install:false},
  '.vsix':{kind:'archive',badge:'扩展安装包 (.vsix)',icon:':puzzle:',install:true}
}
function classifyPackageClient(name) {
  const s=String(name || '').trim().toLowerCase()
  if(!s) return null
  for(const [suf,spec] of CLIENT_COMPOUND_PKG_EXTS) {
    if(s.endsWith(suf)) return spec
  }
  const dot=s.lastIndexOf('.')
  if(dot>0) {
    const ext=s.slice(dot)
    if(Object.hasOwn(CLIENT_SINGLE_PKG_EXTS,ext)) return CLIENT_SINGLE_PKG_EXTS[ext]
  }
  return null
}
function formatByteSize(bytes) {
  const n=Number(bytes)
  if(!Number.isFinite(n) || n<0) return ''
  if(n<1024) return `${n} B`
  if(n<1024*1024) return `${(n/1024).toFixed(n<10240?1:0)} KB`
  if(n<1024*1024*1024) return `${(n/(1024*1024)).toFixed(1)} MB`
  return `${(n/(1024*1024*1024)).toFixed(2)} GB`
}

const IMAGE_TARGET_SPECS={
  'cloudbase-hy-image':{assignee:'cloudbase-image',lead:'whale',target_asset_id:'cloudbase-hy-image',target_provider:'cloudbase',target_model:'hy-image-v3.5-preview',target_name:'CloudBase 混元 hy-image-v3.5'},
  'bailian-qwen-mt-image':{assignee:'whale',lead:'whale',target_asset_id:'bailian-qwen-mt-image',target_provider:'bailian',target_model:'qwen-mt-image-2.0',target_name:'百炼 qwen-mt-image-2.0 体验包'},
  'bailian-qwen-image-21':{assignee:'whale',lead:'whale',target_asset_id:'bailian-qwen-image-21',target_provider:'bailian',target_model:'qwen-image-2.1',target_name:'百炼 qwen-image-2.1 体验包'},
  'gemini-image':{assignee:'gemini',lead:'gemini',target_asset_id:'google-pro-nano',target_provider:'antigravity',target_model:null,target_name:'Gemini 创意生图'},
  'alice-gpu':{assignee:'alice',lead:'alice',target_asset_id:'kaggle-gpu-t4x2',target_provider:'alice',target_model:null,target_name:'远端 GPU (ComfyUI)'},
  'alice-flow-browser':{assignee:'alice',lead:'alice',aliceOnly:true,execution_mode:'alice_browser',target_asset_id:'alice-flow-browser',target_provider:'remote-collab',target_model:'flow-browser',target_name:'Flow · 生图/生视频（远端浏览器 · 实例额度）'},
  'alice-gemini-browser':{assignee:'alice',lead:'alice',aliceOnly:true,execution_mode:'alice_browser',target_asset_id:'alice-gemini-browser',target_provider:'remote-collab',target_model:'gemini-browser',target_name:'Gemini · 生图/生视频（远端浏览器 · 官方限流制）'}
}

function isQuarantinedProviderToday(prov) {
  if(!prov) return false
  const list=lastQuotaData?.quarantined_today || []
  return list.some(q=>!q.model && q.provider===prov)
}

function classifyExpiringTarget(info={}) {
  const hay=`${info.id||''} ${info.category||''} ${info.name||''} ${info.provider||''} ${(info.models||[]).join(' ')} ${info.unit||''}`.toLowerCase()
  if(['image','video_image'].includes(info.category) ||
    /image|vision|paint|draw|flux|sdxl|hy-image|qwen-mt-image|qwen-image|starter-media|nano|flow|生图|图像|视觉|画|张\/日/.test(hay)) {
    return 'image'
  }
  return 'text'
}

// Who expires is who gets called; if a single model/pack cannot be invoked as a top-level agent directly, default to DSH (whale) associated call!
function resolveExpiringInvocation(info={}) {
  const id=String(info.id || '').toLowerCase()
  const prov=String(info.provider || '').toLowerCase()
  const name=info.name || info.provider || '临期资源'
  if(id==='alice-flow-browser') {
    return {assignee:'alice',lead:'alice',aliceOnly:true,execution_mode:'alice_browser',imageTarget:'alice-flow-browser',target_asset_id:'alice-flow-browser',target_provider:'remote-collab',target_model:'flow-browser',target_name:name}
  }
  if(id==='alice-gemini-browser' || prov==='remote-collab') {
    return {assignee:'alice',lead:'alice',aliceOnly:true,execution_mode:'alice_browser',imageTarget:'alice-gemini-browser',target_asset_id:info.id||'alice-gemini-browser',target_provider:'remote-collab',target_model:'gemini-browser',target_name:name}
  }
  if(id==='cloudbase-hy-image' || (prov==='cloudbase' && classifyExpiringTarget(info)==='image')) {
    return {assignee:'cloudbase-image',lead:'whale',imageTarget:'cloudbase-hy-image',target_asset_id:info.id||'cloudbase-hy-image',target_provider:'cloudbase',target_model:'hy-image-v3.5-preview',target_name:name}
  }
  if(id==='bailian-qwen-mt-image') {
    return {assignee:'whale',lead:'whale',imageTarget:'bailian-qwen-mt-image',target_asset_id:'bailian-qwen-mt-image',target_provider:'bailian',target_model:'qwen-mt-image-2.0',target_name:name}
  }
  if(id==='bailian-qwen-image-21') {
    return {assignee:'whale',lead:'whale',imageTarget:'bailian-qwen-image-21',target_asset_id:'bailian-qwen-image-21',target_provider:'bailian',target_model:'qwen-image-2.1',target_name:name}
  }
  if(id==='google-pro-nano' || prov==='gemini' || (prov.includes('google') && classifyExpiringTarget(info)==='image')) {
    return {assignee:'gemini',lead:'gemini',imageTarget:'gemini-image',target_asset_id:info.id||'google-pro-nano',target_provider:'antigravity',target_model:null,target_name:name}
  }
  if(id==='kaggle-gpu-t4x2' || id==='colab-pro-plus' || prov==='alice' || prov==='kaggle') {
    return {assignee:'alice',lead:'alice',imageTarget:'alice-gpu',target_asset_id:info.id||null,target_provider:prov||'alice',target_model:null,target_name:name}
  }
  if(prov==='codex') {
    return {assignee:'codex',lead:'codex',imageTarget:'',target_asset_id:info.id||null,target_provider:'codex',target_model:info.models?.[0]||null,target_name:name}
  }
  if(prov==='claude') {
    return {assignee:'claude',lead:'claude',imageTarget:'',target_asset_id:info.id||null,target_provider:'antigravity',target_model:null,target_name:name}
  }
  if(id==='qiniu-conatus' || prov==='qiniu' || prov==='qnaigc') {
    return {assignee:'whale',lead:'whale',imageTarget:'',target_asset_id:info.id||'qiniu-conatus',target_provider:'qnaigc',target_model:'deepseek/deepseek-v4.1-flash-1017',target_name:name}
  }
  if(id==='zhipu-starter-media' || prov==='zhipu' || prov==='zhipu-2') {
    return {assignee:'whale',lead:'whale',imageTarget:'',target_asset_id:info.id||null,target_provider:'zhipu-2',target_model:'glm-4.6v-flash',target_name:name}
  }
  return {
    assignee:'whale',
    lead:'whale',
    imageTarget:'',
    target_asset_id:info.id || null,
    target_provider:info.provider || null,
    target_model:info.models?.[0] || null,
    target_name:name
  }
}

function formatCleanModelLabel(info={},inv={}) {
  const rawName=String(info.name || inv.target_name || '').trim()
  const model=String(inv.target_model || info.models?.[0] || '').trim()
  const provMap={bailian:'百炼',cloudbase:'CloudBase 混元',qiniu:'七牛云',qnaigc:'七牛云',zhipu:'智谱','zhipu-2':'智谱',gemini:'Gemini',antigravity:'Gemini'}
  const provCn=provMap[String(inv.target_provider || info.provider || '').toLowerCase()] || ''
  const stripped=rawName
    .replace(/（[^）]*）/g,'')
    .replace(/\([^)]*\)/g,'')
    .replace(/\s*(体验包|资源包|额度包|生图包|免费池|赠送包|特惠包|体验额度|批生图).*$/g,'')
    .trim()
  if(model) {
    if(stripped && stripped.toLowerCase().includes(model.toLowerCase())) return stripped
    if(provCn) return `${provCn} ${model}`
    return model
  }
  return stripped || rawName || '目标模型'
}

function buildExpiringPresets(info={}) {
  const kind=classifyExpiringTarget(info)
  const inv=resolveExpiringInvocation(info)
  const label=info.name || info.provider || '临期额度'
  const cleanModel=formatCleanModelLabel(info,inv)
  const remTxt=info.remaining!=null ? `${count(info.remaining)}${info.unit?' '+info.unit:''}` : '临期余量'
  const defaultProj=projectsData.find(p=>p.name==='agent-console') || projectsData[0] || null

  if(kind==='image') {
    if(inv.aliceOnly) {
      const isFlow=inv.target_asset_id==='alice-flow-browser'
      const portalName=isFlow ? 'Flow' : 'Gemini'
      return {
        kind:'image',
        invocation:inv,
        typeLabel:'远端专属浏览器生图/生视频',
        presets:[
          {
            id:'alice-browser-video',
            chip:':film: 动态视频（推荐）',
            title:`[远端浏览器生视频] ${portalName} · 电影级自然光影动态短片`,
            desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成一段 5~8 秒高清电影感动态视频：清晨海岸礁石薄雾，镜头缓慢向前推进，金色晨光穿透海雾洒在浪花表面，真实体积光与细腻水花质感，完成后回传视频产物。`,
            variants:[
              {
                title:`[远端浏览器生视频] ${portalName} · 晨雾海岸电影感推进镜头`,
                desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成一段 5~8 秒高清电影感动态视频：清晨海岸礁石薄雾，镜头缓慢向前推进，金色晨光穿透海雾洒在浪花表面，真实体积光与细腻水花质感，完成后回传视频产物。`
              },
              {
                title:`[远端浏览器生视频] ${portalName} · 雨夜霓虹街景慢动作短片`,
                desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成一段 5~8 秒高帧率电影感短片：雨后都市老街石板路倒映暖色橱窗灯光，行人撑伞缓步走过，浅景深焦点平滑转移，完成后回传视频产物。`
              },
              {
                title:`[远端浏览器生视频] ${portalName} · 高山云海航拍延时短片`,
                desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成一段 5~8 秒航拍动态短片：日出时分高山草甸与翻涌云海，阳光掠过山脊形成流动光影，镜头平稳环绕航拍，完成后回传视频产物。`
              }
            ],
            criteria:'严格由远端协同通道在浏览器界面间接操作完成视频生成并回传有效视频文件至 outputs/。',
            assignee:'alice',
            lead:'alice',
            taskType:'video',
            imageTarget:inv.imageTarget,
            imageCount:1,
            arenaChannels:[],
            repo:null,
            review:false
          },
          {
            id:'alice-browser-image',
            chip:':image: 高清组图',
            title:`[远端浏览器生图] ${portalName} · 自然光影人文与风景视觉组图`,
            desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成 4 张构图考究、光影通透的高清视觉摄影组图（涵盖街头人文纪实、山川光影与极简建筑几何），完成后回传至 outputs/ 供选片归档。`,
            variants:[
              {
                title:`[远端浏览器生图] ${portalName} · 自然光影人文与风景视觉组图`,
                desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成 4 张构图考究、光影通透的高清视觉摄影组图（涵盖街头人文纪实、山川光影与极简建筑几何），完成后回传至 outputs/ 供选片归档。`
              },
              {
                title:`[远端浏览器生图] ${portalName} · 胶片质感人物生活肖像组图`,
                desc:`请指派远端协同通道在浏览器中打开 ${portalName}，生成 4 张胶片颗粒质感自然光人物写真（午后书店窗边、户外树影微风、老街咖啡馆等不同场景与穿搭），人物五官手部自然真实，回传至 outputs/。`
              }
            ],
            criteria:'严格由远端协同通道在浏览器界面间接生成高清成图并回传至 outputs/。',
            assignee:'alice',
            lead:'alice',
            taskType:'image',
            imageTarget:inv.imageTarget,
            imageCount:4,
            arenaChannels:[],
            repo:null,
            review:false
          }
        ]
      }
    }
    const isMtImage=inv.target_model==='qwen-mt-image-2.0' || String(info.id || '')==='bailian-qwen-mt-image'
    if(isMtImage) {
      return {
        kind:'image',
        invocation:inv,
        typeLabel:'图片翻译模型临期快消（单模型精准调用）',
        presets:[
          {
            id:'img-mt-zh',
            chip:':globe: 海报英译中（推荐）',
            title:`[图片翻译] ${cleanModel} · 商业视觉海报英译中`,
            desc:`请调用「${cleanModel}」将输入原图中的英文视觉文案精准翻译为简体中文，保持原图版式构图、字体风格与背景光影一致（若未手动上传参考图，系统将自动生成英文商业海报样张完成翻译）。`,
            variants:[
              {
                title:`[图片翻译] ${cleanModel} · 商业视觉海报英译中`,
                desc:`请调用「${cleanModel}」将输入原图中的英文视觉文案精准翻译为简体中文，保持原图版式构图、字体风格与背景光影一致（若未手动上传参考图，系统将自动生成英文商业海报样张完成翻译）。`,
                imageCount:1
              },
              {
                title:`[图片翻译] ${cleanModel} · 科技产品宣传图中文汉化`,
                desc:`请使用「${cleanModel}」识别输入图片中的英文标题与卖点说明并翻译为地道简体中文，保留原有视觉层级与材质底纹。`,
                imageCount:1
              },
              {
                title:`[图片翻译] ${cleanModel} · 海外展会活动主视觉中文化`,
                desc:`请调用「${cleanModel}」将输入活动主视觉海报中的外文信息原位译为简体中文，确保排版对齐与色彩融合自然。`,
                imageCount:1
              }
            ],
            criteria:'使用 qwen-mt-image-2.0 完成图片内文字翻译并输出高清 PNG 至 outputs/。',
            assignee:inv.assignee,
            lead:inv.lead,
            imageTarget:inv.imageTarget,
            imageCount:1,
            arenaChannels:[],
            repo:null,
            review:false
          },
          {
            id:'img-mt-multi',
            chip:':globe: 多语种出海图翻',
            title:`[图片翻译] ${cleanModel} · 电商主图英日双语本地化`,
            desc:`请调用「${cleanModel}」将输入原图中的文案分别翻译为英文 (English) 与日文 (Japanese) 共 2 张本地化视觉成图，保持原版画面排版与光影细节。`,
            variants:[
              {
                title:`[图片翻译] ${cleanModel} · 电商主图英日双语本地化`,
                desc:`请调用「${cleanModel}」将输入原图中的文案分别翻译为英文 (English) 与日文 (Japanese) 共 2 张本地化视觉成图，保持原版画面排版与光影细节。`,
                imageCount:2
              },
              {
                title:`[图片翻译] ${cleanModel} · 出海商品海报英日韩三语版`,
                desc:`请使用「${cleanModel}」将输入海报中的文字依次翻译为英文 (English)、日文 (Japanese) 与韩文 (Korean) 共 3 张多语种版本，供跨区选片归档。`,
                imageCount:3
              },
              {
                title:`[图片翻译] ${cleanModel} · 品牌宣传图英法西欧语本地化`,
                desc:`请调用「${cleanModel}」将输入图片文字分别译为英文 (English)、法文 (French) 与西班牙语 (Spanish) 共 3 张本地化高清成图。`,
                imageCount:3
              }
            ],
            criteria:'输出多语种翻译后的高清 PNG 至 outputs/。',
            assignee:inv.assignee,
            lead:inv.lead,
            imageTarget:inv.imageTarget,
            imageCount:2,
            arenaChannels:[],
            repo:null,
            review:false
          }
        ]
      }
    }
    return {
      kind:'image',
      invocation:inv,
      typeLabel:'图片生成模型临期快消（单模型精准调用）',
      presets:[
        {
          id:'img-portrait',
          chip:':user: 人物写真（推荐）',
          title:`[人物写真] ${cleanModel} · 自然光多场景生活肖像组图`,
          desc:`请使用「${cleanModel}」生成 4 张不同场景与穿搭风格的青年人物生活写真：涵盖清晨阳光咖啡馆木桌阅读、午后梧桐树影胶片街拍、海边日落微风白衬衫半身像与极简暖调室内肖像；要求五官自然端正、手部关节结构准确、光影柔和真实。`,
          variants:[
            {
              title:`[人物写真] ${cleanModel} · 自然光多场景生活肖像组图`,
              desc:`请使用「${cleanModel}」生成 4 张不同场景与穿搭风格的青年人物生活写真：涵盖清晨阳光咖啡馆木桌阅读、午后梧桐树影胶片街拍、海边日落微风白衬衫半身像与极简暖调室内肖像；要求五官自然端正、手部关节结构准确、光影柔和真实。`,
              imageCount:4
            },
            {
              title:`[人物写真] ${cleanModel} · 都市职场与休闲双风格形象照`,
              desc:`请使用「${cleanModel}」生成 4 张高质感个人形象写真：分别呈现现代落地窗办公空间干练西装、美术馆极简白墙针织穿搭、秋日公园银杏林风衣漫步与傍晚城市天台暖光侧逆光肖像，保持人物面部神态自然、光影层次通透。`,
              imageCount:4
            },
            {
              title:`[人物写真] ${cleanModel} · 东方温润光影新中式人像套图`,
              desc:`请使用「${cleanModel}」生成 4 张新中式美学人物写真：竹林晨雾素雅棉麻穿搭、木质茶室窗棂斜阳品茗、古典园林回廊光影半身像与暮色灯笼微光特写，肤质真实细腻，手部与五官比例协调自然。`,
              imageCount:4
            },
            {
              title:`[人物写真] ${cleanModel} · 胶片旅拍风户外阳光人像`,
              desc:`请使用「${cleanModel}」生成 4 张 35mm 胶片质感户外旅拍人物照：山野草甸迎风远眺、海滨公路复古单车推行、老城书店门口回眸与露营篝火傍晚蓝调时刻，色彩温润自然、构图生动。`,
              imageCount:4
            }
          ],
          criteria:`使用 ${cleanModel} 生成人物面部与肢体自然无畸变的高清成图并落盘至 outputs/。`,
          assignee:inv.assignee,
          lead:inv.lead,
          imageTarget:inv.imageTarget,
          imageCount:4,
          arenaChannels:[],
          repo:null,
          review:false
        },
        {
          id:'img-landscape',
          chip:':mountain: 自然景观',
          title:`[自然景观] ${cleanModel} · 日照金山与冰川湖泊风光组图`,
          desc:`请使用「${cleanModel}」生成 4 张壮丽自然风光摄影图：清晨第一缕金光映照雪山主峰（日照金山），山脚清澈冰川湖完整倒映雪峰与冷暖交织的朝霞，前景碎石与薄冰纹理清晰，超广角通透景深。`,
          variants:[
            {
              title:`[自然景观] ${cleanModel} · 日照金山与冰川湖泊风光组图`,
              desc:`请使用「${cleanModel}」生成 4 张壮丽自然风光摄影图：清晨第一缕金光映照雪山主峰（日照金山），山脚清澈冰川湖完整倒映雪峰与冷暖交织的朝霞，前景碎石与薄冰纹理清晰，超广角通透景深。`,
              imageCount:4
            },
            {
              title:`[自然景观] ${cleanModel} · 原始森林晨雾丁达尔光溪流`,
              desc:`请使用「${cleanModel}」生成 4 张静谧森林自然景观图：雨后清晨古树参天，金色阳光穿过林间薄雾形成清晰丁达尔光束，苔藓岩石间清泉潺潺流淌，慢门丝滑水流与晶莹露珠细节丰富。`,
              imageCount:4
            },
            {
              title:`[自然景观] ${cleanModel} · 深秋层林尽染峡谷与碧水倒影`,
              desc:`请使用「${cleanModel}」生成 4 张秋日自然风光大片：金黄桦木与火红枫林交织覆盖高山峡谷，翡翠色静谧河湾蜿蜒穿过山谷，晨间轻纱薄雾缭绕山腰，色彩浓郁且真实自然。`,
              imageCount:4
            },
            {
              title:`[自然景观] ${cleanModel} · 暮色玄武岩海岸悬崖与汹涌浪花`,
              desc:`请使用「${cleanModel}」生成 4 张海岸风光摄影作品：日落蓝调时刻陡峭海岸悬崖与孤立海蚀柱，冷蓝色海浪拍击礁石激起细腻白色水雾，远方天际残留温暖橙紫晚霞。`,
              imageCount:4
            }
          ],
          criteria:`使用 ${cleanModel} 输出光影层次丰富、无涂抹伪影的高清自然风光成图至 outputs/。`,
          assignee:inv.assignee,
          lead:inv.lead,
          imageTarget:inv.imageTarget,
          imageCount:4,
          arenaChannels:[],
          repo:null,
          review:false
        },
        {
          id:'img-humanities',
          chip:':camera: 人文纪实',
          title:`[人文纪实] ${cleanModel} · 江南烟雨青石老街与传统手艺人`,
          desc:`请使用「${cleanModel}」生成 4 张富有故事感的人文纪实摄影：清晨微雨中的江南青石板老巷，暖黄色木门工坊内老手艺人专注制作竹编油纸伞，门外屋檐雨滴滑落，自然环境光与真实生活烟火气息。`,
          variants:[
            {
              title:`[人文纪实] ${cleanModel} · 江南烟雨青石老街与传统手艺人`,
              desc:`请使用「${cleanModel}」生成 4 张富有故事感的人文纪实摄影：清晨微雨中的江南青石板老巷，暖黄色木门工坊内老手艺人专注制作竹编油纸伞，门外屋檐雨滴滑落，自然环境光与真实生活烟火气息。`,
              imageCount:4
            },
            {
              title:`[人文纪实] ${cleanModel} · 清晨老城烟火早市光影纪实`,
              desc:`请使用「${cleanModel}」生成 4 张市井人文纪实画面：冬日清晨老街早市蒸笼升起袅袅白雾，斜射朝阳照亮摊主温和笑脸与新鲜蔬果水珠，纪实抓拍构图、色彩真实质朴。`,
              imageCount:4
            },
            {
              title:`[人文纪实] ${cleanModel} · 非遗陶艺工坊拉坯光影特写`,
              desc:`请使用「${cleanModel}」生成 4 张传统匠人纪实摄影：古朴窑厂高窗侧光洒在旋转陶轮上，匠人双手捧起湿润陶土塑形，背景整齐排列素胚陶罐，泥土肌理与人物神情细腻真实。`,
              imageCount:4
            },
            {
              title:`[人文纪实] ${cleanModel} · 川西老茶馆午后竹椅阳光纪实`,
              desc:`请使用「${cleanModel}」生成 4 张人文纪实组图：百年木结构老茶馆内，几束阳光穿透青瓦天窗照在竹桌盖碗茶蒸汽上，老茶客围坐闲谈，温暖怀旧纪实影调。`,
              imageCount:4
            }
          ],
          criteria:`画面具备真实纪实摄影质感，人物五官与手部动作自然准确，无异常文字乱码。`,
          assignee:inv.assignee,
          lead:inv.lead,
          imageTarget:inv.imageTarget,
          imageCount:4,
          arenaChannels:[],
          repo:null,
          review:false
        },
        {
          id:'img-geography',
          chip:':globe: 地理风貌',
          title:`[地理风貌] ${cleanModel} · 七彩丹霞层理地貌航拍视觉`,
          desc:`请使用「${cleanModel}」生成 4 张国家地理风格地貌航拍图：低角度斜阳勾勒出连绵起伏的彩色丹霞岩层纹理，赤红、橙黄与灰白沉积岩脉络分明，展现宏大地球地质演化肌理。`,
          variants:[
            {
              title:`[地理风貌] ${cleanModel} · 七彩丹霞层理地貌航拍视觉`,
              desc:`请使用「${cleanModel}」生成 4 张国家地理风格地貌航拍图：低角度斜阳勾勒出连绵起伏的彩色丹霞岩层纹理，赤红、橙黄与灰白沉积岩脉络分明，展现宏大地球地质演化肌理。`,
              imageCount:4
            },
            {
              title:`[地理风貌] ${cleanModel} · 西北雅丹风蚀地貌与大漠银河`,
              desc:`请使用「${cleanModel}」生成 4 张干旱荒漠地理奇观图：苍茫戈壁中阵列分布的风蚀水上雅丹土林，冷冽湛蓝水面映照夜空璀璨银河拱桥，荒凉辽阔的地貌尺度感。`,
              imageCount:4
            },
            {
              title:`[地理风貌] ${cleanModel} · 喀斯特锥状峰丛与云雾高山梯田`,
              desc:`请使用「${cleanModel}」生成 4 张中国南方喀斯特地理风光：层叠注水梯田如镜面般环绕山岭，远处青翠锥状喀斯特峰林在晨间云海中若隐若现，线条韵律感极强。`,
              imageCount:4
            },
            {
              title:`[地理风貌] ${cleanModel} · 冰岛风火山黑沙滩与辫状河流航拍`,
              desc:`请使用「${cleanModel}」生成 4 张极地地质航拍作品：冰川融水携带矿物质在黑色火山玄武岩平原上交织成金蓝色大地之树（辫状水系），垂直俯拍视角展现震撼自然几何肌理。`,
              imageCount:4
            }
          ],
          criteria:`地质肌理与空间透视真实震撼，高清输出至 outputs/。`,
          assignee:inv.assignee,
          lead:inv.lead,
          imageTarget:inv.imageTarget,
          imageCount:4,
          arenaChannels:[],
          repo:null,
          review:false
        },
        {
          id:'img-product',
          chip:':bag: 商业静物',
          title:`[商业静物] ${cleanModel} · 极简胡桃木桌面器皿与自然光影`,
          desc:`请使用「${cleanModel}」生成 4 张商业静物摄影组图：温润胡桃木桌面上摆放磨砂玻璃香氛瓶、手工粗陶花器与尤加利叶，百叶窗斜射午后暖阳形成柔和投影，通透玻璃折射与细腻材质表现。`,
          variants:[
            {
              title:`[商业静物] ${cleanModel} · 极简胡桃木桌面器皿与自然光影`,
              desc:`请使用「${cleanModel}」生成 4 张商业静物摄影组图：温润胡桃木桌面上摆放磨砂玻璃香氛瓶、手工粗陶花器与尤加利叶，百叶窗斜射午后暖阳形成柔和投影，通透玻璃折射与细腻材质表现。`,
              imageCount:4
            },
            {
              title:`[商业静物] ${cleanModel} · 科技数码金属材质微距主视觉`,
              desc:`请使用「${cleanModel}」生成 4 张高端工业设计静物海报：深色哑光岩板背景上悬浮阳极氧化铝无线耳机与半透明亚克力光导组件，冷暖轮廓光勾勒精密金属倒角。`,
              imageCount:4
            },
            {
              title:`[商业静物] ${cleanModel} · 精品手冲咖啡萃取付光影特写`,
              desc:`请使用「${cleanModel}」生成 4 张生活方式美食静物图：黄铜手冲壶细水流注入玻璃滤杯，琥珀色咖啡液滴落并升起轻盈热气，背景散落烘焙咖啡豆与亚麻餐巾，浅景深温暖质感。`,
              imageCount:4
            },
            {
              title:`[商业静物] ${cleanModel} · 东方宋韵青瓷茶席极简静物`,
              desc:`请使用「${cleanModel}」生成 4 张东方美学商业静物照：天青色汝窑茶盏盛满清亮茶汤，旁置枯枝红梅与天然太湖石摆件，留白构图与柔和漫反射光影。`,
              imageCount:4
            }
          ],
          criteria:`单模型独立生成高清商业静物成图并落盘至 outputs/。`,
          assignee:inv.assignee,
          lead:inv.lead,
          imageTarget:inv.imageTarget,
          imageCount:4,
          arenaChannels:[],
          repo:null,
          review:false
        }
      ]
    }
  }

  const projName=defaultProj?.name || '当前核心仓库'
  return {
    kind:'text',
    invocation:inv,
    typeLabel:'文字/代码模型临期快消',
    presets:[
      {
        id:'txt-code',
        chip:':code: 代码型 · 边界巡检与单测补强（推荐）',
        title:`[临期快消·代码] ${projName} 异常边界巡检与自动化测试补强`,
        desc:`请使用「${cleanModel}」针对 ${projName} 近期改动的核心模块进行一次系统性代码巡检：\n1. 排查潜在的空值边界、异步错误处理遗漏与状态竞争问题；\n2. 补充覆盖关键边界路径的自动化单元测试并运行通过；\n3. 在 REPLY.md 中简要汇总修复点与测试验证结果。`,
        criteria:'所有新增与既有单元测试全部运行通过，改动干净最小化，附清晰验证报告。',
        assignee:inv.assignee,
        lead:inv.lead,
        imageTarget:'',
        imageCount:4,
        arenaChannels:[],
        repo:defaultProj,
        review:false
      },
      {
        id:'txt-creative',
        chip:':pen: 文字创作型 · 产品演进方案与深度长文',
        title:`[临期快消·创作] 多模态智能体指挥台下阶段产品演进与实战白皮书`,
        desc:`请使用「${cleanModel}」结合「多 Agent 协同派单 + 单模型精准生图 + 临期资产智能快消」场景，撰写一份结构严谨、可直接对外分享或指导研发的深度产品架构与使用指南长文（Markdown 格式，含场景痛点、核心架构说明与最佳实践清单）。`,
        criteria:'结构清晰、论据详实、排版美观，输出完整 Markdown 成稿至 REPLY.md。',
        assignee:inv.assignee,
        lead:inv.lead,
        imageTarget:'',
        imageCount:4,
        arenaChannels:[],
        repo:null,
        review:false
      },
      {
        id:'txt-review',
        chip:':search: 评审型 · 架构安全与性能瓶颈深度评审',
        title:`[临期快消·评审] ${projName} 安全性、并发性能与可维护性专项评审`,
        desc:`请使用「${cleanModel}」对 ${projName} 进行一次只读深度代码与架构评审（无需大幅改写业务功能，聚焦发现高价值隐患）：\n1. 鉴权边界、文件读写路径安全与敏感凭据脱敏完备性；\n2. 高频轮询/WebSocket 推送/数据库查询的性能瓶颈；\n3. 给出按优先级（P0/P1/P2）排序的具体定位（文件名+行号）与改进建议报告。`,
        criteria:'输出包含精确代码位置、风险等级与可执行修复方案的结构化评审报告。',
        assignee:inv.assignee,
        lead:inv.lead,
        imageTarget:'',
        imageCount:4,
        arenaChannels:[],
        repo:defaultProj,
        review:true
      }
    ]
  }
}

function syncComposerImageDrawer(forceOpen=null) {
  if(typeof forceOpen==='boolean') composerImageExpanded=forceOpen
  const assignee=get('c-assignee')?.value || ''
  const imgTarget=get('c-image-target')?.value || ''
  const hasRef=Boolean(get('c-ref-file')?.files?.length)
  const hasArena=selectedArenaChannels().length>0
  const autoNeed=Boolean(assignee==='cloudbase-image' || imgTarget || hasRef || hasArena || activeExpiringPreset?.kind==='image')
  const show=Boolean(composerImageExpanded || autoNeed)
  const imgBar=get('c-image-bar'), arenaBar=get('c-arena-bar'), toggleBtn=get('c-image-toggle')
  if(imgBar) imgBar.hidden=!show
  if(arenaBar) arenaBar.hidden=!show
  if(toggleBtn) {
    toggleBtn.classList.toggle('active-toggle',show)
    setIconText(toggleBtn,show ? ':image: 收起生图/视频选项 ▴' : ':image: 生图/视频与参考图 ▾')
  }
}

function syncGrokOptionVisibility() {
  const assigneeSel=get('c-assignee')
  if(!assigneeSel) return
  const imgTarget=get('c-image-target')?.value || ''
  const targetSpec=IMAGE_TARGET_SPECS[imgTarget] || null
  const isAliceLocked=Boolean(targetSpec?.aliceOnly || activeExpiringPreset?.invocation?.aliceOnly)
  const hasRef=Boolean(get('c-ref-file')?.files?.length)
  const hasArena=selectedArenaChannels().length>0
  const isImgMode=Boolean(isAliceLocked || assigneeSel.value==='cloudbase-image' || imgTarget || hasRef || hasArena || activeExpiringPreset?.kind==='image')
  for(const opt of assigneeSel.options) {
    if(isAliceLocked) {
      const keep=opt.value==='alice'
      opt.hidden=!keep
      opt.disabled=!keep
    } else if(opt.value==='grok' || opt.value==='codex' || opt.value==='dot') {
      const block=isImgMode
      opt.hidden=block
      opt.disabled=block
    } else {
      opt.hidden=false
      opt.disabled=false
    }
  }
  if(isAliceLocked) {
    assigneeSel.value='alice'
  } else if(isImgMode && (assigneeSel.value==='grok' || assigneeSel.value==='codex' || assigneeSel.value==='dot')) {
    assigneeSel.value='whale'
  }
  syncComposerImageDrawer()
}

function applyExpiringPreset(preset) {
  if(!preset) return
  activePresetTaskType=preset.taskType || null
  get('c-title').value=preset.title || ''
  get('c-desc').value=preset.desc || ''
  get('c-criteria').value=preset.criteria || ''
  get('c-assignee').value=preset.assignee || 'whale'
  if(get('c-lead')) get('c-lead').value=preset.lead || 'whale'
  if(get('c-image-target')) get('c-image-target').value=preset.imageTarget || ''
  if(get('c-image-count')) get('c-image-count').value=String(preset.imageCount || 4)
  for(const cb of document.querySelectorAll('.arena-channel-cb')) {
    cb.checked=Array.isArray(preset.arenaChannels) && preset.arenaChannels.includes(cb.value)
  }
  composerImageExpanded=Boolean(activeExpiringPreset?.kind==='image' || preset.imageTarget || (preset.arenaChannels && preset.arenaChannels.length))
  updateArenaUi()
  syncGrokOptionVisibility()
  setSelectedRepo(preset.repo || null)
  get('c-review').checked=Boolean(preset.review)
  get('c-blind').checked=false
  get('c-sides').hidden=true
  get('c-more').hidden=false
  const startBtn=get('c-create-start')
  if(startBtn) startBtn.textContent='▶ 立即执行预建任务 ↵'
  const viaNote=preset.assignee==='whale' && activeExpiringPreset?.invocation?.target_name
    ? `（通过 DSH 定向关联调用「${formatCleanModelLabel({},activeExpiringPreset.invocation)}」，单模型独立生成）`
    : ''
  get('c-hint').textContent=`已按「${stripLeadingEmoji(preset.chip)}」填好参数${viaNote}，点击「立即执行」即可派单！`
}

// S14: a preset from an expiring card must not silently overwrite a draft the user is writing — confirm first,
// keep a backup of the previous draft and offer「恢复之前草稿」.
const composerDraftBackupKey='dashboard-composer-draft-backup'
function restoreBackedUpDraft() {
  let raw=null
  try {raw=localStorage.getItem(composerDraftBackupKey)} catch {}
  if(!raw) {toast('没有可恢复的草稿','warn'); return}
  clearExpiringPresetBar()
  try {localStorage.setItem(composerDraftKey,raw); localStorage.removeItem(composerDraftBackupKey)} catch {}
  restoreComposerDraft()
  updateArenaUi(); syncGrokOptionVisibility(); syncQuickCreateDraftBadge()
  if(get('c-hint')) get('c-hint').textContent='已恢复之前的草稿'
  toggleComposer(true)
}
function openExpiringTaskCreator(info={}) {
  if(authMode!=='exec') {
    toast('当前为只读浏览模式，请使用配对口令连接后一键预建并执行临期额度消耗任务','info')
    return
  }
  if(hasComposerDraftContent() && !activeExpiringPreset) {
    openConfirm({
      title:'覆盖当前草稿？',
      desc:'新建任务弹窗里有尚未提交的草稿。继续将用临期预建模板覆盖它（原草稿会自动备份，可在预建栏点「↩ 恢复之前草稿」找回）。',
      kvCards:[[['当前草稿',(get('c-desc')?.value.trim() || get('c-title')?.value.trim() || '（含参数设置）').slice(0,80),false],['临期资产',info.name || info.provider || '临期资产',false]]],
      okLabel:'备份并覆盖',
      onConfirm:()=>{
        saveComposerDraft()
        try {localStorage.setItem(composerDraftBackupKey,localStorage.getItem(composerDraftKey) || '')} catch {}
        setTimeout(()=>openExpiringTaskCreatorNow(info),0)
      }
    })
    return
  }
  openExpiringTaskCreatorNow(info)
}
function openExpiringTaskCreatorNow(info={}) {
  const spec=buildExpiringPresets(info)
  activeExpiringPreset=spec
  toggleComposer(true)

  const expBar=get('c-expiring-preset-bar')
  let activeId=spec.presets[0]?.id
  const variantCursor=new Map()
  const renderBar=()=>{
    if(!expBar) return
    expBar.hidden=false
    const head=make('div',null,'expiring-preset-head')
    const left=make('div',null,'tags')
    left.append(
      tag(`:zap: ${spec.typeLabel}`,'warn',{pulse:true}),
      make('strong',info.name || info.provider || '临期资产'),
      ...(info.expiresAt ? [make('span',`到期 ${localTime(info.expiresAt)}`,'meta mono')] : [])
    )
    const right=make('div',null,'actions')
    const runNowBtn=make('button','▶ 立即执行此任务 ↵','btn primary sm')
    runNowBtn.type='button'
    runNowBtn.addEventListener('click',()=>void submitComposer(true))
    const clearBtn=make('button','✕ 退出预建','btn ghost sm')
    clearBtn.type='button'
    clearBtn.addEventListener('click',()=>{clearExpiringPresetBar();get('c-hint').textContent=''})
    right.append(runNowBtn,clearBtn)
    let hasBackup=false
    try {hasBackup=Boolean(localStorage.getItem(composerDraftBackupKey))} catch {}
    if(hasBackup) {
      const restoreBtn=make('button','↩ 恢复之前草稿','btn outline sm')
      restoreBtn.type='button'
      restoreBtn.title='放弃本次预建模板，找回被覆盖前的草稿'
      restoreBtn.addEventListener('click',restoreBackedUpDraft)
      right.append(restoreBtn)
    }
    head.append(left,right)

    const chipRow=make('div',null,'chips')
    for(const p of spec.presets) {
      const b=make('button',p.chip,'chip')
      b.type='button'
      b.setAttribute('aria-pressed',String(p.id===activeId))
      b.addEventListener('click',()=>{
        activeId=p.id
        variantCursor.set(p.id,0)
        applyExpiringPreset(p)
        saveComposerDraft()
        renderBar()
      })
      chipRow.append(b)
    }
    const curPreset=spec.presets.find(x=>x.id===activeId) || spec.presets[0]
    if(curPreset && Array.isArray(curPreset.variants) && curPreset.variants.length>1) {
      const refreshBtn=make('button',':refresh: 换个提示词','chip refresh-chip')
      refreshBtn.type='button'
      refreshBtn.id='exp-refresh-prompt'
      refreshBtn.title='在当前所选类别下随机切换一套新的场景与构图提示词'
      refreshBtn.addEventListener('click',()=>{
        const pool=curPreset.variants
        const prevIdx=variantCursor.get(curPreset.id) ?? 0
        const step=1+Math.floor(Math.random()*(pool.length-1))
        const nextIdx=(prevIdx+step)%pool.length
        variantCursor.set(curPreset.id,nextIdx)
        const picked=pool[nextIdx]
        applyExpiringPreset({
          ...curPreset,
          title:picked.title || curPreset.title,
          desc:picked.desc || curPreset.desc,
          imageCount:picked.imageCount ?? curPreset.imageCount
        })
        setIconText(get('c-hint'),`:shuffle: 已随机刷新「${stripLeadingEmoji(curPreset.chip)}」提示词（方案 ${nextIdx+1}/${pool.length}），可直接执行或继续点击换一换`)
        saveComposerDraft()
      })
      chipRow.append(refreshBtn)
    }
    const subHint=make('span','系统已根据临期卡片类型预生成任务模板，可直接点击「立即执行此任务」、切换类别或点击末尾「换个提示词」随机刷新：','meta')
    expBar.replaceChildren(head,subHint,chipRow)
  }

  applyExpiringPreset(spec.presets[0])
  renderBar()
  saveComposerDraft()
}
function approveTask(task,note,submit) {
  const target=task.auto_release_target
  if(!target) return submit({decision:'approve',note})
  openConfirm({
    title:'确认验收并发布',
    desc:'验收通过后将在后台静默合入 '+target.branch+'、编译打包并推送 origin，发布完成后自动通知。',
    meta:target.repository+' · '+target.branch,
    okLabel:'验收并后台静默发布',
    successMsg:'',
    onConfirm:()=>{
      requestDesktopNotifPermission()
      return submit({decision:'approve',note})
    },
    onAlternate:()=>submit({decision:'approve',note,auto_release:false})
  })
}
function populateDependsSelect() {
  const sel=get('c-depends'), cur=sel.value
  const selected=[...sel.options].find(option=>cur && option.value===cur)
  const first=make('option','无前置依赖'); first.value=''
  sel.replaceChildren(first)
  for(const t of tasksData.filter(x=>!x.managed_job).slice(0,40)) {
    const opt=make('option',`#${t.id.slice(0,6)} · ${t.title} (${t.status})`)
    opt.value=t.id
    sel.append(opt)
  }
  if(selected && ![...sel.options].some(option=>option.value===cur)) sel.append(selected)
  sel.value=cur
}
function openDeriveComposer(taskId,{title='',artifact='',conclusion=null}={}) {
  if(authMode!=='exec' || !taskId) return
  toggleComposer(true)
  populateDependsSelect()
  const sel=get('c-depends')
  if(![...sel.options].some(o=>o.value===taskId)) {
    const opt=make('option',`#${taskId.slice(0,6)} · ${title || '衍生前置任务'}`)
    opt.value=taskId
    sel.append(opt)
  }
  sel.value=taskId
  get('c-more').hidden=false
  get('c-more-toggle')?.classList.add('active-toggle')
  const descEl=get('c-desc')
  if(conclusion!==null) {
    get('c-title').value='后续：'+title
    descEl.value='基于前置任务 #'+taskId.slice(0,8)+'「'+title+'」继续。'+(conclusion ? '\n\n前置任务结论\n\n'+conclusion : '')
  } else if(artifact && !descEl.value.trim()) {
    descEl.value=`基于前置任务 #${taskId.slice(0,6)} 产物 ${artifact} 继续衍生优化：`
  }
  get('c-hint').textContent=`已关联前置依赖任务 #${taskId.slice(0,6)}（${title || '衍生任务'}），填写后续要求即可派单`
  saveComposerDraft()
  descEl.focus()
}
get('quick-create').addEventListener('click',()=>toggleComposer(true))
get('composer-close').addEventListener('click',()=>toggleComposer(false))
get('composer-reset')?.addEventListener('click',()=>resetComposerDraft({close:false}))
get('composer-card')?.addEventListener('input',()=>scheduleSaveComposerDraft())
get('composer-card')?.addEventListener('change',()=>saveComposerDraft())
get('c-image-toggle')?.addEventListener('click',()=>{syncComposerImageDrawer(!get('c-image-bar')?.hidden ? false : true)})
get('c-more-toggle').addEventListener('click',()=>{
  const nextHidden=!get('c-more').hidden
  get('c-more').hidden=nextHidden
  get('c-more-toggle').classList.toggle('active-toggle',!nextHidden)
})
get('c-blind').addEventListener('change',e=>{get('c-sides').hidden=!e.target.checked})
get('c-assignee').addEventListener('change',e=>{
  const v=e.target.value
  if(v==='grok' && get('c-repo').value) setSelectedRepo(null)
  if(v==='cloudbase-image') composerImageExpanded=true
  syncGrokOptionVisibility()
  get('c-hint').textContent=v==='grok'?'Grok 仅支持纯文本调研，自动跳过仓库':
    v==='dot'?`${agentLabel('dot')}：继承本机 ~/.codex 配置与记忆，并具备接口控制台全部调用权限`:
    v==='cloudbase-image'?'CloudBase 混元批生图：支持上传参考图与设置 1~9 张，完成后自动在详情页网格预览':
    v==='alice'?`派单后将自动发到飞书群或信箱通知 ${agentLabel('alice')}`:''
})
let composerAttachments=[]
let composerAttSeq=1
const MAX_COMPOSER_SINGLE_BYTES=25*1024*1024
const MAX_COMPOSER_TOTAL_BYTES=50*1024*1024
const MAX_COMPOSER_FILE_COUNT=24
const COMPOSER_ALLOWED_EXT_SET=new Set([
  'png','jpg','jpeg','webp','gif','svg','bmp','ico','avif','tif','tiff','heic','heif',
  'doc','docx','wps','rtf','xls','xlsx','csv','tsv','numbers','ppt','pptx','key',
  'md','markdown','mdx','pdf','txt','log','json','jsonl','yaml','yml','toml','xml','sql','html','css','zip','tgz','tar.gz'
])

function classifyComposerFile(name,mime='') {
  const raw=String(name || '').trim()
  const lower=raw.toLowerCase()
  const isTarGz=lower.endsWith('.tar.gz')
  const dot=isTarGz ? raw.length-7 : raw.lastIndexOf('.')
  const ext=isTarGz ? 'tar.gz' : (dot>0 ? lower.slice(dot+1) : '')
  const stem=dot>0 ? raw.slice(0,dot) : raw
  const extDisplay=dot>0 ? raw.slice(dot) : ''
  const mimeLower=String(mime || '').split(';')[0].trim().toLowerCase()
  if(mimeLower.startsWith('image/') || ['png','jpg','jpeg','webp','gif','svg','bmp','ico','avif','tif','tiff','heic','heif'].includes(ext)) {
    return {isImage:true,kind:'image',label:(ext || mimeLower.split('/')[1] || 'IMG').toUpperCase(),typeCn:'图片',cls:'doc-img',stem,extDisplay,ext:ext||'png',supported:true}
  }
  if(['doc','docx','wps','rtf'].includes(ext)) {
    return {isImage:false,kind:'word',label:ext==='doc'?'DOC':'DOCX',typeCn:'Word 文档',cls:'doc-word',stem,extDisplay,ext,icon:'word',supported:true}
  }
  if(['xls','xlsx','csv','tsv','numbers'].includes(ext)) {
    return {isImage:false,kind:'excel',label:ext==='csv'?'CSV':(ext==='tsv'?'TSV':'XLSX'),typeCn:ext==='csv'?'CSV 数据表':'Excel 表格',cls:'doc-excel',stem,extDisplay,ext,icon:'excel',supported:true}
  }
  if(['ppt','pptx','key'].includes(ext)) {
    return {isImage:false,kind:'ppt',label:ext==='ppt'?'PPT':'PPTX',typeCn:'PPT 演示',cls:'doc-ppt',stem,extDisplay,ext,icon:'ppt',supported:true}
  }
  if(['md','markdown','mdx'].includes(ext)) {
    return {isImage:false,kind:'markdown',label:'MD',typeCn:'Markdown',cls:'doc-md',stem,extDisplay,ext,icon:'md',supported:true}
  }
  if(ext==='pdf') {
    return {isImage:false,kind:'pdf',label:'PDF',typeCn:'PDF 文档',cls:'doc-pdf',stem,extDisplay,ext,icon:'pdf',supported:true}
  }
  const supported=COMPOSER_ALLOWED_EXT_SET.has(ext)
  return {
    isImage:false,
    kind:'code',
    label:(ext ? ext.slice(0,4).toUpperCase() : 'FILE'),
    typeCn:ext ? `${ext.toUpperCase()} 文件` : '本地文件',
    cls:'doc-code',
    stem,
    extDisplay,
    ext,
    icon:'file',
    supported
  }
}

function composerDocSvgIcon(iconKind) {
  if(iconKind==='word') return '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="14" y2="17"/></svg>'
  if(iconKind==='excel') return '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/></svg>'
  if(iconKind==='ppt') return '<svg viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/><path d="M9 10h6M9 7h3"/></svg>'
  if(iconKind==='md') return '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 15V9l3 3 3-3v6"/><path d="M17 9v6m0 0-2-2m2 2 2-2"/></svg>'
  if(iconKind==='pdf') return '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M9 15h6"/></svg>'
  return '<svg viewBox="0 0 24 24"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>'
}

function clearComposerAttachmentsState() {
  for(const a of composerAttachments) {
    if(a.objectUrl) {try {URL.revokeObjectURL(a.objectUrl)} catch {}}
  }
  composerAttachments=[]
  renderComposerAttachments()
}

function insertComposerAttachmentRef(fileName) {
  const descEl=get('c-desc')
  if(!descEl) return
  const safeRef=`\`inputs/${fileName}\``
  const start=descEl.selectionStart ?? descEl.value.length
  const end=descEl.selectionEnd ?? descEl.value.length
  const before=descEl.value.slice(0,start)
  const after=descEl.value.slice(end)
  const padBefore=before && !/\s$/.test(before) ? ' ' : ''
  const padAfter=after && !/^\s/.test(after) ? ' ' : ''
  descEl.value=before+padBefore+safeRef+padAfter+after
  descEl.focus()
  const caret=(before+padBefore+safeRef+padAfter).length
  try {descEl.setSelectionRange(caret,caret)} catch {}
  scheduleSaveComposerDraft()
  toast(`已在光标处插入引用 inputs/${fileName}`,'info',{timeout:2600})
}

function removeComposerAttachmentById(id,cardDom=null) {
  const idx=composerAttachments.findIndex(a=>a.id===id)
  if(idx===-1) return
  const removed=composerAttachments[idx]
  const applyRemove=()=>{
    composerAttachments=composerAttachments.filter(a=>a.id!==id)
    composerPartial=null
    renderComposerAttachments()
    syncQuickCreateDraftBadge()
  }
  if(cardDom && !reducedMotion()) {
    cardDom.classList.add('is-removing')
    setTimeout(applyRemove,150)
  } else {
    applyRemove()
  }
  toast(`已移除「${removed.name}」`,'info',{
    timeout:4500,
    action:{
      label:'↩ 撤销',
      onClick:()=>{
        const pos=Math.min(idx,composerAttachments.length)
        composerAttachments.splice(pos,0,removed)
        renderComposerAttachments()
        syncQuickCreateDraftBadge()
      }
    }
  })
}

function renderComposerAttachments() {
  const shelfEl=get('c-attach-shelf'), listEl=get('c-attach-list')
  if(!shelfEl || !listEl) return
  if(!composerAttachments.length) {
    shelfEl.hidden=true
    listEl.replaceChildren()
    return
  }
  shelfEl.hidden=false
  const valid=composerAttachments.filter(a=>!a.error)
  const imgCount=valid.filter(a=>classifyComposerFile(a.name,a.mime).isImage).length
  const docCount=valid.length-imgCount
  const totalBytes=valid.reduce((s,a)=>s+(a.size || 0),0)
  const overTotal=totalBytes>MAX_COMPOSER_TOTAL_BYTES
  const errCount=(composerAttachments.length-valid.length)+(overTotal?1:0)
  const pct=Math.min(100,Math.round((totalBytes/MAX_COMPOSER_TOTAL_BYTES)*100))

  const countEl=get('c-att-summary-count')
  const breakdownEl=get('c-att-summary-breakdown')
  const sizeEl=get('c-att-summary-size')
  const fillEl=get('c-att-quota-fill')
  const errEl=get('c-att-err-badge')

  if(countEl) countEl.textContent=`已添加 ${composerAttachments.length} 个附件`
  if(breakdownEl) {
    const parts=[]
    if(imgCount) parts.push(`${imgCount} 张图片`)
    if(docCount) parts.push(`${docCount} 份文档`)
    breakdownEl.textContent=parts.length ? `（${parts.join(' · ')}）` : ''
  }
  if(sizeEl) sizeEl.textContent=`${formatByteSize(totalBytes)} / 50 MB`
  if(fillEl) {
    fillEl.style.setProperty('width',`${Math.max(pct,totalBytes>0?4:0)}%`)
    fillEl.className='c-quota-fill'+(overTotal || pct>=95 ? ' err' : pct>=75 ? ' warn' : '')
  }
  if(errEl) {
    if(errCount>0) {
      errEl.hidden=false
      errEl.textContent=overTotal ? '总大小超出 50MB 上限' : `${composerAttachments.length-valid.length} 个文件异常需移除`
    } else {
      errEl.hidden=true
    }
  }

  const imgLightboxItems=composerAttachments
    .filter(a=>!a.error && classifyComposerFile(a.name,a.mime).isImage && (a.previewUrl || a.objectUrl))
    .map(a=>({
      plainAsset:true,
      artifact:a.name,
      rawUrl:a.previewUrl || a.objectUrl,
      label:`待上传图片 · ${a.name} (${formatByteSize(a.size)})`
    }))

  const frag=document.createDocumentFragment()
  for(const att of composerAttachments) {
    const meta=classifyComposerFile(att.name,att.mime)
    const card=make('div',null,`att-card ${meta.isImage?'is-image':'is-doc'}${att.error?' has-error':''}`)
    card.setAttribute('role','listitem')

    const delBtn=make('button',null,'att-del-btn')
    delBtn.type='button'
    delBtn.title=`移除 ${att.name}`
    delBtn.setAttribute('aria-label',`移除附件 ${att.name}`)
    delBtn.innerHTML='<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
    delBtn.addEventListener('mouseenter',()=>card.classList.add('is-remove-hover'))
    delBtn.addEventListener('mouseleave',()=>card.classList.remove('is-remove-hover'))
    delBtn.addEventListener('click',e=>{
      e.stopPropagation()
      removeComposerAttachmentById(att.id,card)
    })

    if(meta.isImage) {
      card.title=`${att.name} (${formatByteSize(att.size)}) · 点击放大预览`
      const img=document.createElement('img')
      if(att.previewUrl || att.objectUrl) img.src=att.previewUrl || att.objectUrl
      img.alt=att.name
      const badge=make('span',att.source==='pasted'?'剪贴板':meta.label,`att-img-badge${att.source==='pasted'?' pasted':''}`)
      card.append(img,badge,delBtn)
      if(!att.error) {
        card.addEventListener('click',()=>{
          const lbIdx=imgLightboxItems.findIndex(x=>x.artifact===att.name)
          if(lbIdx>=0) openLightbox(imgLightboxItems,lbIdx,false,card)
        })
      }
    } else {
      card.title=att.error ? `${att.name} · ${att.error}` : `${att.name} · 点击插入路径引用 inputs/${att.name}`
      const iconBox=make('div',null,`doc-icon-box ${att.error?'doc-err':meta.cls}`)
      iconBox.innerHTML=composerDocSvgIcon(meta.icon)
      iconBox.append(make('span',meta.label,'doc-ext-tag'))

      const infoCol=make('div',null,'doc-meta-col')
      const nameRow=make('div',null,'doc-name-row')
      nameRow.append(make('span',meta.stem,'doc-stem'),make('span',meta.extDisplay,'doc-ext'))

      const subRow=make('div',
        att.error || `${meta.typeCn} · ${formatByteSize(att.size)}${att.source==='pasted'?' · 粘贴引入':''}`,
        `doc-sub-row${att.error?' err-msg':''}`)
      infoCol.append(nameRow,subRow)
      card.append(iconBox,infoCol,delBtn)

      if(!att.error) {
        const refBtn=make('button','@引用','att-ref-btn')
        refBtn.type='button'
        refBtn.title='在任务说明光标处插入路径引用'
        refBtn.addEventListener('click',e=>{
          e.stopPropagation()
          insertComposerAttachmentRef(att.name)
        })
        card.append(refBtn)
        card.addEventListener('click',()=>insertComposerAttachmentRef(att.name))
      }
    }
    frag.append(card)
  }

  if(composerAttachments.length<MAX_COMPOSER_FILE_COUNT) {
    const moreTile=make('button',null,'att-add-more-tile')
    moreTile.type='button'
    moreTile.title='继续选择本地图片或文件添加'
    moreTile.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg><span>继续添加</span>'
    moreTile.addEventListener('click',()=>triggerComposerAttachPicker())
    frag.append(moreTile)
  }
  listEl.replaceChildren(frag)
}

function deduplicateComposerFileName(rawName,mime='') {
  let clean=String(rawName || '').trim()
  if(!clean || /^image\.(png|jpe?g|webp|gif)$/i.test(clean)) {
    const ext=((mime || '').split('/')[1] || 'png').split(';')[0].replace('jpeg','jpg')
    const d=new Date()
    const ts=String(d.getHours()).padStart(2,'0')+String(d.getMinutes()).padStart(2,'0')+String(d.getSeconds()).padStart(2,'0')
    clean=`粘贴图片_${ts}.${ext}`
  }
  clean=clean.replace(/[\\/:\0]+/g,'_').replace(/\s+/g,'_')
  const meta=classifyComposerFile(clean,mime)
  const extSuffix=meta.extDisplay || (meta.isImage ? `.${meta.ext}` : '')
  const baseStem=(meta.stem || 'attachment').slice(0,72)
  const lowerExisting=new Set(composerAttachments.map(a=>a.name.toLowerCase()))
  let candidate=`${baseStem}${extSuffix}`
  let idx=2
  while(lowerExisting.has(candidate.toLowerCase())) {
    candidate=`${baseStem}_${idx++}${extSuffix}`
  }
  return candidate
}

function ingestComposerFiles(fileList,source='local') {
  const incoming=Array.from(fileList || []).filter(Boolean)
  if(!incoming.length) return
  if(composerAttachments.length+incoming.length>MAX_COMPOSER_FILE_COUNT) {
    toast(`单任务最多添加 ${MAX_COMPOSER_FILE_COUNT} 个输入附件`,'warn')
    return
  }
  let added=0
  for(const file of incoming) {
    const finalName=deduplicateComposerFileName(file.name,file.type || '')
    const meta=classifyComposerFile(finalName,file.type || '')
    let error=null
    if(!file.size || file.size<=0) error='文件内容为空'
    else if(file.size>MAX_COMPOSER_SINGLE_BYTES) error=`超过 25MB 单文件上限 (${formatByteSize(file.size)})`
    else if(!meta.supported) error='暂不支持该文件格式'
    else if(/^(?:\.env|config\.json|dot-auth\.json)/i.test(finalName)) error='禁止上传敏感凭据配置'

    let objectUrl=null
    if(meta.isImage && !error) {
      try {objectUrl=URL.createObjectURL(file)} catch {}
    }
    composerAttachments.push({
      id:`catt-${composerAttSeq++}`,
      name:finalName,
      size:file.size || 0,
      mime:file.type || '',
      source,
      file,
      objectUrl,
      error
    })
    added++
  }
  if(added>0) {
    composerPartial=null
    const shell=get('c-editor-shell')
    if(shell && !reducedMotion()) {
      shell.classList.remove('paste-flash')
      void shell.offsetWidth
      shell.classList.add('paste-flash')
    }
    renderComposerAttachments()
    syncQuickCreateDraftBadge()
    if(source==='pasted') {
      toast(`已从剪贴板粘贴引入 ${added} 个文件`,'ok',{timeout:2600})
    }
  }
}

function triggerComposerAttachPicker() {
  const inp=get('c-attach-input')
  if(!inp) return
  inp.value=''
  inp.click()
}

get('c-plus-btn')?.addEventListener('click',()=>triggerComposerAttachPicker())
get('c-attach-input')?.addEventListener('change',e=>{
  if(e.target.files?.length) ingestComposerFiles(e.target.files,'local')
  e.target.value=''
})
get('c-clear-atts')?.addEventListener('click',()=>{
  if(!composerAttachments.length) return
  const backup=[...composerAttachments]
  composerAttachments=[]
  composerPartial=null
  renderComposerAttachments()
  syncQuickCreateDraftBadge()
  toast('已清空全部附件','info',{
    timeout:4500,
    action:{
      label:'↩ 撤销',
      onClick:()=>{
        composerAttachments=backup
        renderComposerAttachments()
        syncQuickCreateDraftBadge()
      }
    }
  })
})
get('c-desc')?.addEventListener('paste',e=>{
  const cd=e.clipboardData
  if(!cd) return
  const files=[]
  if(cd.items && cd.items.length) {
    for(const item of cd.items) {
      if(item.kind==='file') {
        const f=item.getAsFile()
        if(f) files.push(f)
      }
    }
  } else if(cd.files && cd.files.length) {
    files.push(...cd.files)
  }
  if(files.length>0) {
    const plain=cd.getData('text/plain')
    if(!plain || files.some(f=>(f.type || '').startsWith('image/'))) {
      e.preventDefault()
    }
    ingestComposerFiles(files,'pasted')
  }
})
{
  const editorShell=get('c-editor-shell')
  let dragDepth=0
  editorShell?.addEventListener('dragenter',e=>{
    if(e.dataTransfer?.types && [...e.dataTransfer.types].includes('Files')) {
      e.preventDefault()
      dragDepth++
      editorShell.classList.add('is-dragover')
    }
  })
  editorShell?.addEventListener('dragover',e=>{
    if(e.dataTransfer?.types && [...e.dataTransfer.types].includes('Files')) e.preventDefault()
  })
  editorShell?.addEventListener('dragleave',()=>{
    dragDepth=Math.max(0,dragDepth-1)
    if(dragDepth===0) editorShell.classList.remove('is-dragover')
  })
  editorShell?.addEventListener('drop',e=>{
    e.preventDefault()
    dragDepth=0
    editorShell.classList.remove('is-dragover')
    if(e.dataTransfer?.files?.length) ingestComposerFiles(e.dataTransfer.files,'local')
  })
}

const updateRefFileUi=()=>{
  const fileIn=get('c-ref-file'), clearBtn=get('c-ref-clear'), nameEl=get('c-ref-preview-name')
  if(!fileIn) return
  const f=fileIn.files?.[0] || null
  if(!f) {
    if(clearBtn) clearBtn.hidden=true
    if(nameEl) {nameEl.hidden=true; nameEl.textContent=''}
    return
  }
  if(clearBtn) clearBtn.hidden=false
  if(nameEl) {
    nameEl.hidden=false
    nameEl.textContent=`已选参考图：${f.name} (${format.format(f.size/1024)} KB)`
  }
}
get('c-image-target')?.addEventListener('change',e=>{
  const targetKey=e.target.value
  const spec=IMAGE_TARGET_SPECS[targetKey]
  if(spec) {
    get('c-assignee').value=spec.assignee
    if(get('c-lead')) get('c-lead').value=spec.lead
    setSelectedRepo(null)
    for(const cb of document.querySelectorAll('.arena-channel-cb')) cb.checked=false
    updateArenaUi()
    get('c-hint').textContent=spec.aliceOnly
      ? `已选专属浏览器资产「${spec.target_name}」：仅支持指派给 ${agentLabel('alice')} 去浏览器界面间接跑，已自动锁定执行者`
      : spec.assignee==='whale'
        ? `已选单一资源包「${spec.target_name}」：将由 DSH 定向关联调用，单模型独立生成`
        : `已选单一模型通道「${spec.target_name}」：单通道精准生成`
  } else {
    activePresetTaskType=null
  }
  syncGrokOptionVisibility()
})
get('c-ref-file')?.addEventListener('change',()=>{updateRefFileUi(); syncGrokOptionVisibility()})
get('c-ref-clear')?.addEventListener('click',()=>{
  const fileIn=get('c-ref-file')
  if(fileIn) fileIn.value=''
  updateRefFileUi()
  syncGrokOptionVisibility()
})
const selectedArenaChannels=()=>[...document.querySelectorAll('.arena-channel-cb:checked')].map(el=>el.value)
const updateArenaUi=()=>{
  const hint=get('c-arena-hint')
  if(!hint) return
  const chosen=selectedArenaChannels()
  if(!chosen.length) {
    hint.hidden=true; hint.textContent=''
    return
  }
  hint.hidden=false
  hint.textContent=chosen.length<2
    ? '需至少勾选 2 个通道才会启用多通道对比生成（单模型生图请取消勾选）'
    : `已选 ${chosen.length} 个通道对比生成（${chosen.map(channelLabel).join(' vs ')}）：创建后自动拆分子任务并继承参考图`
}
for(const cb of document.querySelectorAll('.arena-channel-cb')) {
  cb.addEventListener('change',()=>{updateArenaUi(); syncGrokOptionVisibility()})
}

async function submitComposer(startNow) {
  const desc=get('c-desc').value.trim()
  if(!desc) {get('c-hint').textContent='请先输入任务描述';get('c-desc').focus();return}
  const arenaChannels=selectedArenaChannels()
  if(arenaChannels.length===1) {
    get('c-hint').textContent='多通道对比生成至少需勾选 2 个通道（单模型调用请取消勾选）'
    return
  }
  const isArena=arenaChannels.length>=2
  const assignee=get('c-assignee').value
  const isCustomModelSelected=get('c-model')?.value==='__custom__'
  const manualModel=isArena ? '' : getComposerManualModel()
  if(!isArena && isCustomModelSelected && !manualModel) {
    get('c-hint').textContent='请输入自定义模型名称（如 carbon-bridge/gemini-4-carbon），或切回默认自动优选'
    get('c-model-custom')?.focus()
    return
  }
  const executionNode=get('c-node')?.value || 'mac'
  const repo=get('c-repo').value.trim()
  const matchedProj=projectsData.find(p=>p.path===repo) || null
  if(executionNode==='win' && matchedProj?.win_supported===false) {
    get('c-hint').textContent=matchedProj.win_block_reason || 'macOS .app 类工程不支持派发到 Win 节点'
    return
  }
  if(executionNode==='win' && (assignee==='alice' || assignee==='dot' || assignee==='grok' || assignee==='cloudbase-image')) {
    get('c-hint').textContent=assignee==='alice'
      ? `${agentLabel('alice')} 为远端异步回执通道，由 Hub 统一收发，无需落 Win 节点`
      : `${agentLabel(assignee)} 仅在 Mac Hub 节点提供，不支持派发至 Win 节点`
    return
  }
  const imageTargetKey=get('c-image-target')?.value || ''
  const targetSpec=IMAGE_TARGET_SPECS[imageTargetKey] || null
  const expInv=activeExpiringPreset?.invocation || null
  if(!isArena && assignee==='grok' && repo) {get('c-hint').textContent='Grok 不绑定项目目录，请先清除本地项目';return}
  const refFile=get('c-ref-file')?.files?.[0] || null
  if(refFile) {
    if(!/^image\/(png|jpeg|webp)$/i.test(refFile.type || '') && !isStrictRasterImageArtifact(refFile.name)) {
      get('c-hint').textContent='参考图仅支持 PNG、JPG 或 WebP 格式'
      return
    }
    if(refFile.size>8*1024*1024) {
      get('c-hint').textContent='参考图不能超过 8MB'
      return
    }
  }
  const invalidAtt=composerAttachments.find(a=>a.error)
  if(invalidAtt) {
    get('c-hint').textContent=`请先移除异常附件「${invalidAtt.name}」（${invalidAtt.error}）`
    return
  }
  const totalAttBytes=composerAttachments.reduce((s,a)=>s+(a.size || 0),0)
  if(totalAttBytes>MAX_COMPOSER_TOTAL_BYTES) {
    get('c-hint').textContent='输入附件总大小超过 50MB 上限，请精简后再提交'
    return
  }
  const isAliceLocked=Boolean(targetSpec?.aliceOnly || expInv?.aliceOnly)
  if(!isArena && isAliceLocked && assignee!=='alice') {
    get('c-hint').textContent=`Flow / Gemini 浏览器生图生视频资产仅支持指派给 ${agentLabel('alice')} 间接执行`
    return
  }
  const isImageTask=isArena || assignee==='cloudbase-image' || Boolean(targetSpec) || Boolean(refFile) || activeExpiringPreset?.kind==='image'
  const resolvedMediaTaskType=activePresetTaskType==='video' ? 'video' : 'image'
  if(!isArena && isImageTask && assignee==='grok') {
    get('c-hint').textContent='Grok 无图片生成能力，请改选生图执行器或 DSH'
    return
  }
  const rawCount=Number.parseInt(get('c-image-count')?.value || '4',10)
  const imageCount=Math.max(1,Math.min(20,Number.isFinite(rawCount)?rawCount:4))
  const extraSpec={
    ...(isImageTask ? {count:imageCount} : {}),
    ...(expInv ? {
      ...(expInv.aliceOnly ? {} : {expiring_consume:true}),
      ...(expInv.execution_mode ? {execution_mode:expInv.execution_mode} : {}),
      ...(expInv.target_asset_id ? {target_asset_id:expInv.target_asset_id} : {}),
      ...(expInv.target_provider ? {target_provider:expInv.target_provider} : {}),
      ...(expInv.target_model ? {target_model:expInv.target_model} : {}),
      ...(expInv.target_name ? {target_name:expInv.target_name} : {})
    } : targetSpec ? {
      ...(targetSpec.execution_mode ? {execution_mode:targetSpec.execution_mode} : {}),
      ...(targetSpec.target_asset_id ? {target_asset_id:targetSpec.target_asset_id} : {}),
      ...(targetSpec.target_provider ? {target_provider:targetSpec.target_provider} : {}),
      ...(targetSpec.target_model ? {target_model:targetSpec.target_model} : {}),
      ...(targetSpec.target_name ? {target_name:targetSpec.target_name} : {})
    } : {})
  }
  const blind=!isArena && get('c-blind').checked
  const review=!isArena && get('c-review').checked
  const hasAnyUpload=Boolean(refFile || composerAttachments.length>0)
  const deferStart=Boolean(!isArena && hasAnyUpload && startNow)
  // S13: one global submit lock (both buttons + ⌘Enter); a task that was created but whose follow-up step failed is
  // remembered, so a retry only re-runs the missing steps instead of creating a duplicate task.
  if(composerSubmitting) return
  composerSubmitting=true
  const btn=startNow?get('c-create-start'):get('c-create-only')
  const otherBtn=startNow?get('c-create-only'):get('c-create-start')
  busy(btn,true); otherBtn.disabled=true
  get('c-hint').textContent=''
  let stage='创建任务'
  try {
    let created
    if(isArena) {
      let refPayload={}
      if(refFile) {
        get('c-hint').textContent='正在读取参考图并发起多通道对比生成…'
        const dataUrl=await readFileAsDataUrl(refFile)
        refPayload={reference_name:refFile.name,reference_data_url:dataUrl}
      }
      let arenaInputFiles=[]
      if(composerAttachments.length>0) {
        get('c-hint').textContent=`正在读取 ${composerAttachments.length} 个附件并发起多通道对比生成…`
        arenaInputFiles=await Promise.all(composerAttachments.map(async a=>({
          name:a.name,
          mime:a.mime || undefined,
          data_url:await readFileAsDataUrl(a.file)
        })))
      }
      const arenaPayload={
        description:desc,
        lead:get('c-lead').value || 'whale',
        ...(get('c-title').value.trim() && {title:get('c-title').value.trim()}),
        ...(get('c-criteria').value.trim() && {acceptance_criteria:get('c-criteria').value.trim()}),
        ...(get('c-depends').value && {depends_on:get('c-depends').value}),
        task_type:'image',
        spec:{count:imageCount,...(expInv ? {expiring_consume:true} : {})},
        fanout_channels:arenaChannels,
        count_per_channel:imageCount,
        auto_approve_children:get('c-auto-approve').checked,
        start_now:Boolean(startNow),
        ...(arenaInputFiles.length>0 && {input_files:arenaInputFiles}),
        ...refPayload
      }
      created=await api('/tasks',{method:'POST',body:arenaPayload})
    } else {
      const payload={
        description:desc,
        lead:get('c-lead').value || 'whale',
        execution_node:executionNode,
        ...(get('c-title').value.trim() && {title:get('c-title').value.trim()}),
        ...(get('c-criteria').value.trim() && {acceptance_criteria:get('c-criteria').value.trim()}),
        ...(assignee && {assignee}),
        ...(manualModel && {manual_model:manualModel}),
        ...(repo && !isImageTask && {repository:repo}),
        ...(get('c-depends').value && {depends_on:get('c-depends').value}),
        ...(isImageTask && {task_type:resolvedMediaTaskType}),
        ...(Object.keys(extraSpec).length>0 && {spec:extraSpec}),
        auto_approve:get('c-auto-approve').checked,
        blind,
        review,
        ...(blind && {sides:get('c-sides').value.split(',')}),
        // If attachments/refFile exist, defer start until POST /tasks/:id/inputs finishes uploading!
        start_now:Boolean(!deferStart && startNow && assignee && (!blind || get('c-depends').value))
      }
      if(composerPartial) {
        created={id:composerPartial.id}
      } else {
        created=await api('/tasks',{method:'POST',body:payload})
        composerPartial={id:created.id,refDone:!refFile,attsDone:composerAttachments.length===0}
      }
      if(refFile && !composerPartial.refDone) {
        stage='参考图上传'
        get('c-hint').textContent='正在上传参考图…'
        const dataUrl=await readFileAsDataUrl(refFile)
        await api(`/tasks/${created.id}/inputs`,{method:'POST',body:{name:refFile.name,data_url:dataUrl}})
        composerPartial.refDone=true
      }
      if(composerAttachments.length>0 && !composerPartial.attsDone) {
        stage='输入附件上传'
        get('c-hint').textContent=`正在上传 ${composerAttachments.length} 个输入附件…`
        const filesPayload=await Promise.all(composerAttachments.map(async a=>({
          name:a.name,
          mime:a.mime || undefined,
          data_url:await readFileAsDataUrl(a.file)
        })))
        await api(`/tasks/${created.id}/inputs`,{method:'POST',body:{files:filesPayload}})
        composerPartial.attsDone=true
      }
      if(deferStart && assignee) {
        if(blind && !payload.depends_on) {
          stage='启动双盲方案'
          await api(`/tasks/${created.id}/collaboration`,{method:'POST',body:{action:'plan'}})
        } else {
          stage='派发执行'
          await api(`/tasks/${created.id}/dispatch`,{method:'POST',body:{}})
        }
      } else if(!deferStart && startNow && blind && !payload.depends_on) {
        stage='启动双盲方案'
        await api(`/tasks/${created.id}/collaboration`,{method:'POST',body:{action:'plan'}})
      }
    }
    composerPartial=null
    resetComposerDraft({close:true})
    switchTab('tasks')
    clearTaskFilters()
    selectedTaskId=created.id
    toast(created.waiting_on==='待节点就绪'
      ? `任务 #${created.id.slice(0,8)} 已留 Hub 排队等待 Win 节点恢复（${created.blocker_detail || '节点健康检查未通过'}）`
      : `任务 #${created.id.slice(0,8)} 已创建${startNow?'并开始执行':'，已加入待启动'}`,
      created.waiting_on==='待节点就绪'?'warn':'ok')
    await refreshTasks()
    await loadTaskDetail(created.id,true)
    revealDetailOnNarrow()
  } catch(err) {
    const msg=err.message || '创建失败'
    if(composerPartial && stage!=='创建任务') {
      get('c-hint').textContent=`任务 #${composerPartial.id.slice(0,8)} 已创建，但${stage}失败：${msg}。再次点击将只补做这一步，不会重复创建任务`
      void refreshTasks()
    } else {
      get('c-hint').textContent=msg
    }
    toast(`${stage}失败：${msg}`,'err')
  } finally {
    composerSubmitting=false
    busy(btn,false); otherBtn.disabled=false
  }
}
let composerSubmitting=false
let composerPartial=null // {id, inputsDone} — created task whose follow-up steps still need to run
restoreComposerDraft()
populateComposerModelSelect(get('c-assignee')?.value ?? 'whale',{preserveValue:true})
updateArenaUi()
syncGrokOptionVisibility()
syncQuickCreateDraftBadge()
get('c-create-only').addEventListener('click',()=>submitComposer(false))
get('c-create-start').addEventListener('click',()=>submitComposer(true))
get('c-desc').addEventListener('keydown',e=>{
  if((e.metaKey || e.ctrlKey) && e.key==='Enter') {e.preventDefault();void submitComposer(true)}
})

// Task List & Tree Rendering (v2.2 §1.1)
const taskFilterDefs=[
  ['all','全部状态','显示当前队列全部任务'],
  ['action','需处理','需要你拍板：待门禁确认、待验收、待人工确认、阻塞待裁决、待对账'],
  ['running','进行中','执行中的主任务、子任务及发布中任务'],
  ['queued','等待中','等待系统：待拆解、排队、待节点、待启动、待父任务、未就绪或已暂停'],
  ['anomaly','异常','执行中断、执行器熔断、死信待重投、发布失败或已打回/已终止']
]
const taskFilterTier={action:'action',running:'run',queued:'wait',anomaly:'err'}
// G2: five semantic tiers answer "who is waiting on whom" — shared by cards, detail header, filters, grouping and the action inbox
// (Android Status.kt mirrors this exact order; keep both in sync)
const TIER_ORDER=['action','err','run','wait','done']
const TIER_META={
  action:{label:'需要你处理',short:'需处理',tone:'act'},
  err:{label:'异常',short:'异常',tone:'err'},
  run:{label:'运行中',short:'运行中',tone:'run'},
  wait:{label:'等待中',short:'等待中',tone:'wait'},
  done:{label:'已完成',short:'已完成',tone:'ok'}
}
function taskTier(t) {
  if(!t) return 'wait'
  const w=t.waiting_on || '', s=t.status || ''
  const rel=t.spec?.release?.state
  if(s==='已通过') {
    if(['failed','partial'].includes(rel) || ['err','warn'].includes(t.ops_badge?.tone)) return 'err'
    if(rel==='running' || /发布中/.test(String(t.ops_badge?.text || ''))) return 'run'
    return 'done'
  }
  if(['待门禁确认','待人工确认','阻塞待裁决','待对账'].includes(w)) return 'action'
  if(s==='待验收') return 'action'
  if(['执行中断','执行器熔断','死信待重投','已打回','已终止'].includes(w) || ['已打回','已终止'].includes(s)) return 'err'
  if(s==='执行中') return 'run'
  return 'wait'
}
const scopeOf=t=>t.task_scope || (t.managed_job ? 'system' : 'mine')
const parentOf=t=>t?.collab_parent_id || t?.parent_id
function isSelfActiveQueue(t) {
  if(!t) return false
  if(['待拆解','已分派','执行中','待验收'].includes(t.status)) return true
  if(t.status==='已通过' && ['failed','partial','running'].includes(t.spec?.release?.state)) return true
  return false
}
function buildActiveQueueSet(tasks,byId) {
  const kidsMap=new Map()
  for(const t of tasks) {
    const p=parentOf(t)
    if(p) {
      if(!kidsMap.has(p)) kidsMap.set(p,[])
      kidsMap.get(p).push(t)
    }
    for(const j of (t.collab_pipeline?.jobs || [])) {
      if(!kidsMap.has(t.id)) kidsMap.set(t.id,[])
      kidsMap.get(t.id).push(j)
    }
  }
  const memo=new Map()
  const visiting=new Set()
  const check=t=>{
    if(!t) return false
    if(t.id && memo.has(t.id)) return memo.get(t.id)
    if(isSelfActiveQueue(t)) {
      if(t.id) memo.set(t.id,true)
      return true
    }
    if(t.id && visiting.has(t.id)) return false
    if(t.id) visiting.add(t.id)
    let active=false
    for(const k of (kidsMap.get(t.id) || [])) {
      const full=k.id && byId.has(k.id) ? byId.get(k.id) : k
      if(check(full)) {active=true; break}
    }
    if(t.id) {visiting.delete(t.id); memo.set(t.id,active)}
    return active
  }
  const set=new Set()
  for(const t of tasks) {
    if(check(t)) set.add(t.id)
  }
  return set
}
function isActiveQueue(t,activeSet) {
  if(!t) return false
  return activeSet ? activeSet.has(t.id) : isSelfActiveQueue(t)
}
function matchesQueueMode(t,activeSet,mode=taskQueueMode) {
  if(mode==='all') return true
  const active=isActiveQueue(t,activeSet)
  return mode==='active' ? active : !active
}
function taskLatestTimestampMs(t) {
  if(!t) return 0
  const upd=Date.parse(t.updated_at || '') || 0
  const cre=Date.parse(t.created_at || '') || 0
  return Math.max(upd,cre)
}
function compareTasksByLatestTimeDesc(a,b,origIdx=null) {
  const ta=taskLatestTimestampMs(a), tb=taskLatestTimestampMs(b)
  if(tb!==ta) return tb-ta
  const ca=Date.parse(a?.created_at || '') || 0, cb=Date.parse(b?.created_at || '') || 0
  if(cb!==ca) return cb-ca
  return (origIdx?.get(a?.id) ?? 0)-(origIdx?.get(b?.id) ?? 0)
}
function activeQueueUrgencyRank(t) {
  if(!t) return 4
  const relState=t.spec?.release?.state
  if(
    ['待门禁确认','执行中断','阻塞待裁决','待对账','执行器熔断','死信待重投'].includes(t.waiting_on) ||
    (t.status==='已通过' && ['failed','partial'].includes(relState)) ||
    t.ops_badge?.tone==='err' ||
    (t.status==='已分派' && t.waiting_on==='待人工确认')
  ) return 0
  if(t.status==='待验收') return 1
  if(t.status==='执行中' || (t.status==='已通过' && relState==='running')) return 2
  return 3
}
function matchesTaskFilter(t,filterOverride,byId) {
  let project=t.repository, parent=parentOf(t)
  while(taskProjFilter && !project && parent) {
    const ancestor=byId.get(parent)
    project=ancestor?.repository
    parent=parentOf(ancestor)
  }
  if(taskProjFilter && project!==taskProjFilter) return false
  if(taskSearch) {
    const subHay=(t.collab_pipeline?.jobs || []).map(j=>`${j.label || j.kind} ${j.id}`).join(' ')
    const hay=[t.title,t.spec?.original_title,t.description,t.id,parentOf(t),project,subHay].join(' ').toLowerCase()
    if(!hay.includes(taskSearch.toLowerCase().replace(/^#/,''))) return false
  }
  if(filterOverride==='all') return true
  const subJobs=t.collab_pipeline?.jobs || []
  const relState=t.spec?.release?.state
  if(filterOverride==='running') {
    return (t.status==='执行中' && !['待对账','阻塞待裁决','执行中断','执行器熔断'].includes(t.waiting_on)) ||
      (t.status==='已通过' && relState==='running') ||
      subJobs.some(j=>j.status==='执行中')
  }
  if(filterOverride==='action') {
    // Tier only: stale collab sub-job states under an already-passed parent are not decisions
    return taskTier(t)==='action'
  }
  if(filterOverride==='queued') {
    return taskTier(t)==='wait'
  }
  if(filterOverride==='anomaly') {
    const tier=taskTier(t)
    return tier==='err' ||
      (tier!=='done' && subJobs.some(j=>j.interrupted || ['已打回','已终止'].includes(j.status)))
  }
  return true
}

function usageSummaryText(t) {
  const tok=t.tokens_known===null || t.tokens_known===undefined ? '用量未知' : `${count(t.tokens_known)} tok`
  const usd=t.actual_cost_usd!=null && t.actual_cost_usd>0 ? ` · $${format.format(t.actual_cost_usd)}` : ''
  return tok+usd
}

function stageToneOfJob(job) {
  if(!job) return 'pending'
  if(job.interrupted || job.status==='已打回') return 'err'
  if(job.status==='已通过') return 'done'
  if(job.status==='执行中') return 'active'
  if(job.status==='待验收') return 'warn'
  return 'pending'
}

function summarizeCardBlocker(rawDetail,waitingOn='') {
  const full=replaceInlineDateTime(String(rawDetail || '').trim())
  if(!full) return ''
  const stopSwitch=/停止切换常规备选线路/.test(full)
  if(/RATE_LIMIT|HTTP\s*429|rate\s*limit|触发限流|429/i.test(full)) {
    const vendorMatch=full.match(/Magpie\s+HTTP\s+429[：:]\s*([^:：（(]+)/i)
    let vendor=vendorMatch ? vendorMatch[1].trim() : ''
    if(!vendor) {
      if(/七牛|qnaigc/i.test(full)) vendor='七牛云'
      else if(/百炼|bailian|qwen-cn/i.test(full)) vendor='百炼'
      else if(/raccoon/i.test(full)) vendor='小浣熊'
      else if(/codearts/i.test(full)) vendor='CodeArts'
      else if(/codex/i.test(full)) vendor='Codex'
      else if(/antigravity|claude|gemini/i.test(full)) vendor='Antigravity'
    }
    const metric=/\bRPM\b/i.test(full) ? ' (RPM)' : /\bTPM\b/i.test(full) ? ' (TPM)' : ''
    const head=vendor ? `${vendor}触发 429 速率限制${metric}` : `上游触发 429 速率限制${metric}`
    return stopSwitch ? `${head} · 临期线路已停切备选` : head
  }
  let clean=full
    .replace(/^(?:DSH|Codex|Antigravity|Grok)\s*未完成[：:]\s*/i,'')
    .replace(/^dsh:\s*/i,'')
    .replace(/\{[^{}]*"message"\s*:\s*"([^"]+)"[^{}]*\}/g,'$1')
    .replace(/\(\s*request_id\s*:\s*[^)]+\)/gi,'')
    .replace(/（临期快消目标线路\s+([^\s）]+)\s+受限或异常，已按策略停止切换常规备选线路）/g,' · 临期线路已停切备选')
    .replace(/\s+/g,' ')
    .trim()
  if(clean.length>58) clean=clean.slice(0,57)+'…'
  return clean
}

// Top-Right Task Milestone Notification Center
const notifStorageKey='dashboard-task-notifs-v1'
let notifItems=(()=>{
  try {
    const arr=JSON.parse(sessionStorage.getItem(notifStorageKey) || '[]')
    return Array.isArray(arr) ? arr.slice(0,30) : []
  } catch {return []}
})()
let knownTaskMilestones=new Map()
let taskMilestonesSeeded=false

function saveNotifItems() {
  try {sessionStorage.setItem(notifStorageKey,JSON.stringify(notifItems.slice(0,30)))} catch {}
}

function jumpToTaskFromNotif(taskId) {
  if(!taskId) return
  clearTaskFilters()
  for(const item of notifItems) {
    if(item.taskId===taskId) item.unread=false
  }
  saveNotifItems()
  renderNotifCenter()
  const panel=get('notif-panel'), btn=get('notif-btn')
  if(panel) panel.hidden=true
  if(btn) btn.setAttribute('aria-expanded','false')
  switchTab('tasks')
  selectLinkedTask(taskId)
  revealDetailOnNarrow()
}

function compactNotifTime(ts) {
  const full=localTime(ts)
  const m=String(full || '').match(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2})/)
  return m ? m[1] : full
}

function renderNotifCenter() {
  const badge=get('notif-badge'), listEl=get('notif-list'), permBtn=get('notif-sys-perm')
  if(!listEl) return
  const unreadCnt=notifItems.filter(x=>x.unread).length
  get('notif-clear').disabled=unreadCnt===0
  if(badge) {
    badge.hidden=unreadCnt===0
    badge.textContent=unreadCnt>99 ? '99+' : String(unreadCnt)
  }
  if(permBtn) {
    permBtn.hidden=!(typeof Notification!=='undefined' && Notification.permission==='default')
  }
  if(!notifItems.length) {
    listEl.replaceChildren(make('div','暂无任务节点消息','empty'))
    return
  }
  listEl.replaceChildren(...notifItems.map(item=>{
    const btn=make('button',null,'notif-item'+(item.unread?' unread':''))
    btn.type='button'
    const top=make('div',null,'notif-item-top')
    const titleWrap=make('span',null,'notif-item-title')
    const tone=['ok','warn','err','run','info'].includes(item.tone) ? item.tone : 'info'
    titleWrap.append(make('i',null,`lamp s-${tone}`),make('span',item.title))
    titleWrap.title=item.title || ''
    const tsEl=make('span',compactNotifTime(item.ts),'meta mono')
    tsEl.title=localTime(item.ts)
    top.append(titleWrap,tsEl)
    btn.append(top,make('div',item.body,'notif-item-body'))
    btn.addEventListener('click',()=>jumpToTaskFromNotif(item.taskId))
    return btn
  }))
}

const recentWsReleaseNotifs=new Map()

function requestDesktopNotifPermission() {
  try {
    if(typeof Notification!=='undefined' && Notification.permission==='default') {
      void Notification.requestPermission().catch(()=>{})
    }
  } catch {}
}

function summarizeReleaseOutcomeBody(shortTitle,rel={},fallbackDetail='') {
  const cleanFallback=String(fallbackDetail || '').replace(/\s+/g,' ').trim()
  if(rel.state==='failed') {
    const firstErr=String(rel.error || cleanFallback || '请打开详情查看日志与门禁结果')
      .split(/\r?\n/)
      .map(s=>s.trim())
      .find(Boolean) || '自动发布需人工处理'
    return `「${shortTitle}」${firstErr.slice(0,110)}`
  }
  const parts=[
    rel.commit ? `@${rel.commit}` : '',
    rel.build_summary || '',
    rel.installed_app ? `本机已更新 ${rel.installed_app}` : '',
    rel.push_detail || ''
  ].filter(Boolean)
  if(parts.length) return `「${shortTitle}」${parts.join(' · ').slice(0,130)}`
  if(cleanFallback) return `「${shortTitle}」${cleanFallback.slice(0,130)}`
  return `「${shortTitle}」已完成打包与远端同步`
}

function handleRealtimeReleaseEvent(data) {
  const evName=data?.event
  const taskId=data?.task_id
  if(!taskId || !['自动发布完成','自动发布部分完成','落仓待处理','自动编译失败','自动发布异常'].includes(evName)) return
  const matched=tasksData.find(x=>x.id===taskId)
  if(matched?.managed_job) return
  const shortTitle=String(matched?.title || `#${String(taskId).slice(0,6)}`).slice(0,38)
  const specMap=evName==='自动发布完成'
    ? {state:'succeeded',title:':check: 自动合入与编译发布完成',tone:'ok'}
    : evName==='自动发布部分完成'
      ? {state:'partial',title:':alert: 本地合入构建完成（远端待同步）',tone:'warn'}
      : evName==='落仓待处理'
        ? {state:'failed',title:':x: 后台落仓门禁未通过',tone:'err'}
        : {state:'failed',title:':x: 后台自动编译发布失败',tone:'err'}
  const prevNotif=recentWsReleaseNotifs.get(taskId)
  if(prevNotif && prevNotif.state===specMap.state && Date.now()-prevNotif.at<4000) return
  recentWsReleaseNotifs.set(taskId,{state:specMap.state,at:Date.now()})
  const cleanDetail=String(data.detail || '').replace(/\s+/g,' ').trim().slice(0,130)
  pushTaskMilestoneNotif({
    taskId,
    title:specMap.title,
    body:cleanDetail ? `「${shortTitle}」${cleanDetail}` : `「${shortTitle}」状态已更新`,
    tone:specMap.tone
  })
}

function pushTaskMilestoneNotif({taskId,title,body,tone='info'}) {
  const ts=new Date().toISOString()
  notifItems.unshift({id:`${taskId}:${Date.now()}:${Math.random().toString(36).slice(2,6)}`,taskId,title,body,tone,ts,unread:true})
  if(notifItems.length>30) notifItems.length=30
  saveNotifItems()
  renderNotifCenter()
  toast(title,tone,{
    subtitle:body,
    timeout:tone==='err'?7500:5500,
    action:taskId ? {label:'查看',onClick:()=>jumpToTaskFromNotif(taskId)} : null
  })
  const windowUnfocused=document.hidden || (typeof document.hasFocus==='function' && !document.hasFocus())
  if(typeof Notification!=='undefined' && Notification.permission==='granted' && windowUnfocused) {
    try {
      const sysN=new Notification(stripLeadingEmoji(title),{body,tag:`agent-console-${taskId}`})
      sysN.onclick=()=>{window.focus(); jumpToTaskFromNotif(taskId); sysN.close()}
    } catch {}
  }
}

function evaluateTaskMilestoneNotifications(tasks=[]) {
  const userTasks=tasks.filter(t=>!t.managed_job)
  if(!taskMilestonesSeeded) {
    knownTaskMilestones.clear()
    for(const t of userTasks) {
      knownTaskMilestones.set(t.id,{
        status:t.status,
        waiting:t.waiting_on || '',
        relState:t.spec?.release?.state || '',
        relUpdatedAt:t.spec?.release?.updated_at || ''
      })
    }
    taskMilestonesSeeded=true
    return
  }
  const triggered=[]
  for(const t of userTasks) {
    const cur={
      status:t.status,
      waiting:t.waiting_on || '',
      relState:t.spec?.release?.state || '',
      relUpdatedAt:t.spec?.release?.updated_at || ''
    }
    const prev=knownTaskMilestones.get(t.id)
    knownTaskMilestones.set(t.id,cur)
    const shortTitle=String(t.title || `#${t.id.slice(0,6)}`).slice(0,38)
    if(!prev) {
      if(cur.waiting==='待门禁确认') {
        triggered.push({taskId:t.id,title:':lock: 待确认放开沙箱门禁',body:`${agentLabel(t.assignee)} 申请放开门禁「${shortTitle}」`,tone:'warn'})
      } else if(cur.status==='执行中') {
        triggered.push({taskId:t.id,title:':send: 新任务开始执行',body:`${agentLabel(t.assignee)} · ${shortTitle}`,tone:'info'})
      } else if(cur.status==='待验收') {
        triggered.push({taskId:t.id,title:':bell: 任务待验收',body:`${agentLabel(t.assignee)} 已完成「${shortTitle}」`,tone:'warn'})
      }
      continue
    }
    if(cur.waiting==='待门禁确认' && prev.waiting!=='待门禁确认') {
      const qText=summarizeCardBlocker(t.spec?.pending_question?.question || t.blocker_detail,'待门禁确认')
      triggered.push({taskId:t.id,title:':lock: 待确认放开沙箱门禁',body:`${agentLabel(t.assignee)} 提问「${shortTitle}」${qText ? '：'+qText : ''}`,tone:'warn'})
    } else if(cur.waiting==='执行中断' && prev.waiting!=='执行中断') {
      const reason=summarizeCardBlocker(t.blocker_detail,'执行中断')
      triggered.push({taskId:t.id,title:':alert: 任务执行中断',body:`「${shortTitle}」${reason ? '：'+reason : ''}`,tone:'err'})
    } else if(cur.waiting==='阻塞待裁决' && prev.waiting!=='阻塞待裁决') {
      triggered.push({taskId:t.id,title:':scale: 审查待人工裁决',body:`「${shortTitle}」存在审查阻断项，请确认`,tone:'err'})
    } else if(cur.waiting==='待对账' && prev.waiting!=='待对账') {
      triggered.push({taskId:t.id,title:':filetext: 任务进入待对账',body:`「${shortTitle}」等待远端用量核对`,tone:'warn'})
    } else if(cur.status!==prev.status) {
      if(cur.status==='待验收') {
        triggered.push({taskId:t.id,title:':bell: 任务已完成 · 待验收',body:`${agentLabel(t.assignee)} 已交付「${shortTitle}」`,tone:'warn'})
      } else if(cur.status==='已通过') {
        if(cur.relState!=='running') {
          triggered.push({taskId:t.id,title:':check: 任务已验收通过',body:`「${shortTitle}」已完成验收闭环`,tone:'ok'})
        }
      } else if(cur.status==='已打回') {
        triggered.push({taskId:t.id,title:'↩ 任务已打回重做',body:`「${shortTitle}」已退回待修改`,tone:'err'})
      } else if(cur.status==='执行中') {
        triggered.push({taskId:t.id,title:':send: 任务开始执行',body:`${agentLabel(t.assignee)} 正在执行「${shortTitle}」`,tone:'info'})
      }
    }
    const relFinished=cur.relState && cur.relState!=='running' && (
      cur.relState!==prev.relState || (cur.relUpdatedAt && cur.relUpdatedAt!==prev.relUpdatedAt)
    )
    if(relFinished) {
      const wsDedup=recentWsReleaseNotifs.get(t.id)
      if(wsDedup && wsDedup.state===cur.relState && Date.now()-wsDedup.at<15000) {
        recentWsReleaseNotifs.delete(t.id)
      } else {
        const relObj=t.spec?.release || {}
        const body=summarizeReleaseOutcomeBody(shortTitle,relObj)
        if(cur.relState==='succeeded') {
          triggered.push({taskId:t.id,title:':check: 自动合入与编译发布完成',body,tone:'ok'})
        } else if(cur.relState==='partial') {
          triggered.push({taskId:t.id,title:':alert: 本地合入构建完成（远端待同步）',body,tone:'warn'})
        } else if(cur.relState==='failed') {
          const failTitle=relObj.stage==='test' || relObj.stage==='merge' ? ':x: 后台落仓门禁未通过' : ':x: 后台自动编译发布失败'
          triggered.push({taskId:t.id,title:failTitle,body,tone:'err'})
        }
      }
    }
  }
  for(const item of triggered.slice(0,4)) pushTaskMilestoneNotif(item)
}

get('notif-btn')?.addEventListener('click',e=>{
  e.stopPropagation()
  closeAvatarMenu()
  const panel=get('notif-panel'), btn=get('notif-btn')
  if(!panel) return
  const nextOpen=panel.hidden
  panel.hidden=!nextOpen
  btn?.setAttribute('aria-expanded',String(nextOpen))
  if(nextOpen) renderNotifCenter()
})
get('notif-clear')?.addEventListener('click',e=>{
  e.stopPropagation()
  for(const x of notifItems) x.unread=false
  saveNotifItems()
  renderNotifCenter()
})
get('notif-sys-perm')?.addEventListener('click',async e=>{
  e.stopPropagation()
  try {
    await Notification.requestPermission()
    renderNotifCenter()
    syncAvatarNotifPermUi()
  } catch {}
})
get('avatar-btn')?.addEventListener('click',e=>{
  e.stopPropagation()
  const nPanel=get('notif-panel'), nBtn=get('notif-btn')
  if(nPanel && !nPanel.hidden) {nPanel.hidden=true; nBtn?.setAttribute('aria-expanded','false')}
  const menu=get('avatar-dropdown'), btn=get('avatar-btn')
  if(!menu) return
  const nextOpen=menu.hidden
  menu.hidden=!nextOpen
  btn?.setAttribute('aria-expanded',String(nextOpen))
  if(nextOpen) syncAvatarNotifPermUi()
})
get('avatar-notif-perm')?.addEventListener('click',async e=>{
  e.stopPropagation()
  try {
    await Notification.requestPermission()
    renderNotifCenter()
    syncAvatarNotifPermUi()
  } catch {}
})
document.addEventListener('click',e=>{
  const wrap=get('notif-wrap'), panel=get('notif-panel'), btn=get('notif-btn')
  if(panel && !panel.hidden && wrap && !wrap.contains(e.target)) {
    panel.hidden=true
    btn?.setAttribute('aria-expanded','false')
  }
  const avWrap=get('avatar-wrap'), avMenu=get('avatar-dropdown')
  if(avMenu && !avMenu.hidden && avWrap && !avWrap.contains(e.target)) {
    closeAvatarMenu()
  }
})
document.addEventListener('keydown',e=>{
  if(e.key==='Escape') {
    const panel=get('notif-panel'), btn=get('notif-btn')
    if(panel && !panel.hidden) {panel.hidden=true; btn?.setAttribute('aria-expanded','false')}
    closeAvatarMenu()
  }
})

function selectLinkedTask(id) {
  const byId=new Map(tasksData.map(t=>[t.id,t]))
  const activeSet=buildActiveQueueSet(tasksData,byId)
  const target=byId.get(id)
  if(target && !matchesQueueMode(target,activeSet)) {
    taskQueueMode='all'
  }
  if(target && taskFilter!=='all' && !matchesTaskFilter(target,taskFilter,byId)) {
    taskFilter='all'
  }
  let task=target, visible=taskScope==='all'
  while(task) {
    if(scopeOf(task)===taskScope) visible=true
    const parent=parentOf(task)
    if(parent) expandedParentIds.add(parent)
    task=byId.get(parent)
  }
  if(!visible && target) taskScope=scopeOf(target)
  selectedTaskId=id
  saveWorkbenchState()
  renderTaskTree()
  void loadTaskDetail(id,true)
}

function syncSelectedTaskNodeInPlace(nextId) {
  const tree=get('task-tree')
  if(!tree) return false
  for(const prev of tree.querySelectorAll('.task-node.active')) {
    if(prev.dataset.taskId!==nextId) {
      prev.classList.remove('active')
      prev.removeAttribute('aria-current')
    }
  }
  if(!nextId) return true
  const target=tree.querySelector(`.task-node[data-task-id="${CSS.escape(nextId)}"]`)
  if(!target) return false
  target.classList.add('active')
  target.setAttribute('aria-current','true')
  return true
}

function renderTaskNode(t,isChild,kids,job,expandBranch) {
  const hasKids=kids.length>0
  const runningKids=kids.some(k=>k.status==='执行中')
  const running=t.status==='执行中' || (t.collab_pipeline?.jobs || []).some(j=>j.status==='执行中')
  const isExpanded=hasKids && expandedParentIds.has(t.id)
  const node=make('div',null,`task-node${isChild?' child':''}${t.id===selectedTaskId?' active':''}`)
  node.dataset.taskId=t.id

  // Row 1: semantic status pill + 14px ellipsis title + compact child-toggle (reflects post-approve land/build anomalies truthfully)
  const row1=make('div',null,'card-row1')
  let [wLabel,,wPulse]=waitingSpec(t.waiting_on || t.status)
  let shortSt=cardStatusShortLabel(wLabel)
  if(!isChild && t.status==='已通过' && t.ops_badge) {
    const opTxt=String(t.ops_badge.text || '')
    if(t.ops_badge.tone==='err' || t.ops_badge.tone==='warn') {
      wLabel=opTxt || wLabel
      wPulse=false
      shortSt=/落仓/.test(opTxt) ? '待落仓' : /编译/.test(opTxt) ? '编译待修' : /部分/.test(opTxt) ? '部分发布' : opTxt.slice(0,4)
    } else if(/发布中/.test(opTxt)) {
      wLabel=opTxt
      wPulse=true
      shortSt='发布中'
    }
  }
  // G2: colour = semantic tier (who is waiting on whom); text = the concrete state word
  const tier=taskTier(t)
  const pillCls={action:'s-act solid',err:'s-err',run:'s-run',wait:'s-wait',done:'s-ok s-ok-calm'}[tier]
  const stPill=make('span',null,`card-status ${pillCls}`)
  stPill.dataset.tier=tier
  stPill.title=`${TIER_META[tier].label} · ${wLabel}`
  stPill.setAttribute('aria-label',`${TIER_META[tier].label}：${wLabel}`)
  node.dataset.tier=tier
  stPill.append(make('i',null,'lamp'+(wPulse?' pulse':'')),document.createTextNode(shortSt))
  row1.append(stPill)

  const titleText=isChild && job ? (job.label || job.kind) : t.title
  const title=make('div',titleText,'title')
  title.title=titleText || ''
  row1.append(title)

  if(hasKids) {
    const toggleBtn=make('button',`${isExpanded?'▾':'▸'}${kids.length}`,'child-toggle-btn')
    toggleBtn.type='button'
    toggleBtn.setAttribute('aria-expanded',String(isExpanded))
    toggleBtn.title=isExpanded ? `点击收起 ${kids.length} 个子任务` : `点击展开查看 ${kids.length} 个子任务`
    if(runningKids) {
      toggleBtn.title+='（有子任务运行中）'
      toggleBtn.prepend(make('span',null,'live-dot pulse'))
    }
    toggleBtn.addEventListener('click',e=>{
      e.stopPropagation()
      if(expandedParentIds.has(t.id)) {
        expandedParentIds.delete(t.id)
      } else {
        expandBranch(t.id)
      }
      saveWorkbenchState()
      renderTaskTree()
    })
    row1.append(toggleBtn)
  }

  // Row 2: executor + duration + repo short name + high-recognition short tags (Win, ✓ 已查/N 阻断, 长耗时)
  const row2=make('div',null,'card-row2')
  const row2Left=make('div',null,'card-row2-left')
  const agentEl=agentBadgeEl(t.assignee,{size:14})
  if(running) {
    const dot=make('span',null,'live-dot pulse')
    dot.setAttribute('role','img')
    dot.setAttribute('aria-label','运行中')
    dot.title='运行中'
    agentEl.prepend(dot)
  }
  row2Left.append(agentEl,make('span',`· ${fmtDuration(t.duration_seconds)}`,'card-dur'))
  if(t.repository) {
    const repoShort=t.repository.split(/[/\\]/).filter(Boolean).pop() || t.repository
    const repoChip=make('span',repoShort,'card-repo-chip')
    repoChip.title=t.repository
    row2Left.append(repoChip)
  }

  const row2Tags=make('div',null,'card-row2-tags')
  if(t.execution_node==='win') row2Tags.append(tag('Win','calm',{noLamp:true}))
  if(job?.kind==='review' && Array.isArray(job.verdict?.blockers)) {
    const n=job.verdict.blockers.length
    row2Tags.append(tag(n ? `${n} 阻断` : '✓ 已查',n ? 'err' : 'ok'))
  }
  if(job?.arbiter_verdict) row2Tags.append(tag(job.arbiter_verdict.decision==='approve'?'放行':'返修','info'))
  if(t.status==='执行中' && t.run_id && t.duration_seconds>3600) row2Tags.append(tag('长耗时','warn'))
  const shortIdEl=make('span','#'+t.id.slice(0,8),'card-short-id')
  shortIdEl.title=`任务 ID：${t.id}`+(t.spec?.jarvis_conversation_id ? ` · Jarvis 会话：${t.spec.jarvis_conversation_id}` : '')
  row2Tags.append(shortIdEl)
  row2.append(row2Left,row2Tags)
  node.append(row1,row2)

  // Conditional Row 3: ONLY for urgent waiting_on or warn/err ops_badge (normal ops_badge/model-pill/tokens/mini-pipe removed from default list)
  const urgentWaiting=['待门禁确认','执行中断','阻塞待裁决','待对账','执行器熔断'].includes(t.waiting_on)
  const alertOps=Boolean(t.ops_badge && ['warn','err'].includes(t.ops_badge.tone))
  if(urgentWaiting || alertOps) {
    const isErr=['执行中断','阻塞待裁决','执行器熔断'].includes(t.waiting_on) || t.ops_badge?.tone==='err'
    const blkTone=isErr ? ' is-err' : ' is-warn'
    let blkText='', blkFull=''
    if(urgentWaiting) {
      const shortB=summarizeCardBlocker(t.blocker_detail,t.waiting_on)
      blkText=shortB ? `${t.waiting_on} · ${shortB}` : t.waiting_on
      blkFull=replaceInlineDateTime(t.blocker_detail || t.waiting_on)
    } else {
      const detailShort=t.ops_badge.detail ? summarizeCardBlocker(t.ops_badge.detail) : ''
      blkText=detailShort ? `${t.ops_badge.text} · ${detailShort}` : t.ops_badge.text
      blkFull=[t.ops_badge.text,t.ops_badge.detail].filter(Boolean).join('\n')
    }
    const blkEl=make('div',blkText,`card-blocker${blkTone}`)
    blkEl.title=blkFull
    if(!node.title) node.title=blkFull
    node.append(blkEl)
  }

  // U8: only the dedicated child-toggle button folds/unfolds subtasks; clicking the task card always selects it
  const selectTask=()=>selectTaskById(t.id)
  node.addEventListener('click',selectTask)
  makeActivatable(node,selectTask,{current:t.id===selectedTaskId})
  return node
}

// S2: on narrow screens the detail pane sits below the whole list — scroll to it after a selection and offer a way back
// Instant jumps (plus one corrective pass) instead of smooth scrolling: the long list uses content-visibility,
// so off-screen card heights are estimates and a smooth animation would land short of the target.
const narrowMq=matchMedia('(max-width:960px)')
function jumpTo(el,block='start') {
  if(!el) return
  el.scrollIntoView({block})
  setTimeout(()=>{if(el.isConnected) el.scrollIntoView({block})},140)
}
function revealDetailOnNarrow() {
  openMobileDetail()
}
// P0 mobile: list and detail are two separate views on narrow screens (no more 4000px stacked page);
// opening a task pushes a history entry so the system back gesture returns to the list at the same scroll position.
let mobileDetailOpen=false
let mobileListScrollY=0
let suppressNextPop=false
function syncMobileDetailUi() {
  document.querySelector('#view-tasks .workbench')?.classList.toggle('is-detail-open',mobileDetailOpen)
}
function openMobileDetail() {
  if(activeThemeId!=='v1') return
  if(!narrowMq.matches || activeTab!=='tasks') return
  if(!mobileDetailOpen) {
    mobileListScrollY=window.scrollY
    mobileDetailOpen=true
    try {history.pushState({wbDetail:true},'',location.href)} catch {}
  }
  syncMobileDetailUi()
  requestAnimationFrame(()=>{
    const wb=document.querySelector('#view-tasks .workbench')
    if(wb) window.scrollTo({top:Math.max(0,wb.getBoundingClientRect().top+window.scrollY-8)})
  })
}
function closeMobileDetail({restoreScroll=true,fromPop=false}={}) {
  if(activeThemeId!=='v1') return
  if(!mobileDetailOpen) return
  mobileDetailOpen=false
  syncMobileDetailUi()
  if(!fromPop && history.state?.wbDetail) {
    suppressNextPop=true
    history.back()
  }
  if(restoreScroll) {
    requestAnimationFrame(()=>{
      window.scrollTo({top:mobileListScrollY})
      document.querySelector('#task-tree .task-node.active')?.focus?.({preventScroll:true})
    })
  }
}
window.addEventListener('popstate',()=>{
  if(suppressNextPop) {suppressNextPop=false; return}
  if(mobileDetailOpen) closeMobileDetail({fromPop:true})
})
get('wb-mobile-back-btn')?.addEventListener('click',()=>closeMobileDetail())
function restorePendingSidebarScroll() {
  if(!pendingRestoreScrollTop) return
  const sidebarEl=document.querySelector('.wb-sidebar')
  if(!sidebarEl || !sidebarEl.clientHeight || sidebarEl.scrollHeight<=sidebarEl.clientHeight) return
  const targetTop=pendingRestoreScrollTop
  pendingRestoreScrollTop=0
  requestAnimationFrame(()=>{sidebarEl.scrollTop=targetTop})
}
function syncWorkbenchPaneHeight() {
  if(activeThemeId!=='v1') return
  const wb=document.querySelector('#view-tasks .workbench')
  if(!wb) return
  if(narrowMq.matches || activeTab!=='tasks' || get('dashboard')?.hidden) {
    wb.style.removeProperty('--wb-sticky-top')
    return
  }
  const topPx=Math.max(12,Math.round(wb.getBoundingClientRect().top))
  const nextVal=`${topPx}px`
  if(wb.style.getPropertyValue('--wb-sticky-top')!==nextVal) {
    wb.style.setProperty('--wb-sticky-top',nextVal)
  }
  restorePendingSidebarScroll()
}
function syncBackToListFab() {
  syncWorkbenchPaneHeight()
  const fab=get('back-to-list')
  if(!fab) return
  const side=document.querySelector('.wb-sidebar')
  fab.hidden=!(narrowMq.matches && activeTab==='tasks' && !get('dashboard').hidden && side && side.getBoundingClientRect().bottom<0)
}
let fabRaf=0
window.addEventListener('scroll',()=>{if(!fabRaf) fabRaf=requestAnimationFrame(()=>{fabRaf=0; syncBackToListFab()})},{passive:true})
window.addEventListener('resize',()=>{if(!fabRaf) fabRaf=requestAnimationFrame(()=>{fabRaf=0; syncBackToListFab()})},{passive:true})
narrowMq.addEventListener('change',syncBackToListFab)
get('back-to-list')?.addEventListener('click',()=>{
  const node=document.querySelector('#task-tree .task-node.active')
  jumpTo(node || get('task-tree'),node?'center':'start')
  node?.focus?.({preventScroll:true})
})

function syncStatusChipsVisibility() {
  const filterBox=get('t-filters')
  const toggleBtn=get('btn-toggle-status-chips')
  if(filterBox) filterBox.hidden=statusChipsCollapsed
  if(toggleBtn) {
    toggleBtn.setAttribute('aria-expanded',String(!statusChipsCollapsed))
    toggleBtn.textContent=statusChipsCollapsed ? '▸' : '▾'
    toggleBtn.title=statusChipsCollapsed ? '展开状态筛选栏' : '收起状态筛选栏'
  }
}

function rootTierOf(t) {
  return taskTier(t)
}
// Narrow screens fold the queue / source / status rows behind one "筛选 (n)" button so the list starts on the first screen
function activeFilterCount() {
  return (taskQueueMode!=='active' ? 1 : 0)+(taskScope!=='mine' ? 1 : 0)+(taskFilter!=='all' ? 1 : 0)
}
function syncWorkbenchLayoutUi() {
  const seg=get('t-layout')
  if(seg) for(const b of seg.children) b.setAttribute('aria-pressed',String(b.dataset.layout===taskLayout))
  const box=document.querySelector('.wb-filter-box')
  box?.classList.toggle('is-open',mobileFiltersOpen)
  const btn=get('btn-mobile-filters')
  if(btn) {
    btn.setAttribute('aria-expanded',String(mobileFiltersOpen))
    const n=activeFilterCount()
    const badge=btn.querySelector('.n')
    if(badge) {badge.hidden=!n; badge.textContent=String(n)}
    btn.title=mobileFiltersOpen ? '收起筛选条件' : (n ? `已启用 ${n} 项筛选，点击展开` : '展开队列、来源与状态筛选')
  }
}
get('t-layout')?.addEventListener('click',e=>{
  const b=e.target.closest('[data-layout]')
  if(!b || b.dataset.layout===taskLayout) return
  taskLayout=b.dataset.layout
  saveWorkbenchState()
  renderTaskTree()
})
get('btn-mobile-filters')?.addEventListener('click',()=>{
  mobileFiltersOpen=!mobileFiltersOpen
  syncWorkbenchLayoutUi()
})

// G1: global "待我处理" inbox — aggregates every pending human decision (tasks, sweep, quota, nodes) into one strip
function computeActionInbox() {
  const byId=new Map(tasksData.map(t=>[t.id,t]))
  const activeSet=buildActiveQueueSet(tasksData,byId)
  // Same counting rule as Android actionCounts(): active work-queue tasks, collaboration-internal managed jobs excluded
  const active=tasksData.filter(t=>activeSet.has(t.id) && !t.managed_job)
  const gate=active.filter(t=>t.waiting_on==='待门禁确认')
  const review=active.filter(t=>t.status==='待验收' && t.waiting_on!=='阻塞待裁决')
  const confirm=active.filter(t=>taskTier(t)==='action' && t.waiting_on!=='待门禁确认' && !(t.status==='待验收' && t.waiting_on!=='阻塞待裁决'))
  const anomaly=active.filter(t=>taskTier(t)==='err')
  const sweep=lastSweepPayload?.sweep
  const sweepPending=(sweep?.items || []).filter(i=>i.state==='pending').length+(sweep?.suggestions || []).filter(s=>s.state==='pending').length
  const expiring=(sweep?.quota_hints || []).filter(h=>h.kind==='expiring_batch' && !isQuarantinedProviderToday(h.provider)).length
  const nodesOffline=(nodesData || []).filter(n=>n && n.online===false).length
  return [
    {key:'gate',label:'门禁待确认',tone:'act',tasks:gate,filter:'action'},
    {key:'review',label:'待验收',tone:'act',tasks:review,filter:'action'},
    {key:'confirm',label:'待确认 / 裁决',tone:'act',tasks:confirm,filter:'action'},
    {key:'anomaly',label:'异常',tone:'err',tasks:anomaly,filter:'anomaly'},
    {key:'sweep',label:'巡检待确认',tone:'info',count:sweepPending},
    {key:'expiring',label:'48h 临期额度',tone:'warn',count:expiring},
    {key:'nodes',label:'节点离线',tone:'err',count:nodesOffline}
  ].map(it=>({...it,count:it.tasks ? it.tasks.length : it.count})).filter(it=>it.count>0)
}
function focusTasksFromInbox(item) {
  clearTimeout(searchDebounceTimer)
  taskQueueMode='active'
  taskScope='mine'
  taskFilter=item.filter
  taskSearch=''
  taskProjFilter=''
  get('t-search').value=''
  get('t-proj-filter').value=''
  const origIdx=new Map(tasksData.map((t,i)=>[t.id,i]))
  const first=[...item.tasks].sort((a,b)=>compareTasksByLatestTimeDesc(a,b,origIdx))[0]
  switchTab('tasks')
  if(first) selectLinkedTask(first.id)
  else {saveWorkbenchState(); renderTaskTree()}
  // A single pending item jumps straight into its detail; several stay on the filtered list (mobile)
  if(item.count===1) revealDetailOnNarrow()
  else if(narrowMq.matches) closeMobileDetail({restoreScroll:false})
}
function openInboxTarget(item) {
  if(item.tasks) return focusTasksFromInbox(item)
  const target={sweep:['sweep','sweep-sections'],expiring:['sweep','sweep-expiring'],nodes:['farm','nodes-status-section']}[item.key]
  if(!target) return
  switchTab(target[0])
  requestAnimationFrame(()=>get(target[1])?.scrollIntoView({block:'start',behavior:reducedMotion() ? 'auto' : 'smooth'}))
}
let lastInboxKey=''
function renderActionInbox() {
  const box=get('action-inbox-items')
  if(!box || !authMode) return
  const items=computeActionInbox()
  const key=JSON.stringify(items.map(it=>[it.key,it.count]))
  if(key===lastInboxKey && box.childElementCount) return
  lastInboxKey=key
  const inbox=get('action-inbox')
  inbox?.classList.toggle('is-clear',!items.length)
  if(!items.length) {
    box.replaceChildren(make('span','✓ 当前没有需要你处理的事项','action-inbox-clear'))
    return
  }
  box.replaceChildren(...items.map(it=>{
    const b=make('button',null,`inbox-item tone-${it.tone}`)
    b.type='button'
    b.setAttribute('role','listitem')
    b.dataset.inboxKey=it.key
    b.title=it.tasks ? `${it.label} ${it.count} 项 · 点击筛选到工作台` : `${it.label} ${it.count} 项 · 点击前往查看`
    b.append(make('i',null,'inbox-dot'),make('span',it.label,'inbox-label'),make('span',String(it.count),'inbox-n'))
    b.addEventListener('click',()=>openInboxTarget(it))
    return b
  }))
}

let lastRenderedTreeSig=''
function computeTaskTreeSignature() {
  let acc=`${authMode}|${taskQueueMode}|${taskScope}|${taskFilter}|${taskLayout}|${taskSearch}|${taskProjFilter}|${[...expandedParentIds].join(',')}|${tasksLoadError ? (tasksLoadError.message || '1') : ''}|${tasksData.length}|`
  for(let i=0;i<tasksData.length;i++) {
    const t=tasksData[i]
    acc+=`${t.id}:${t.status}:${t.status_version}:${t.updated_at}:${t.waiting_on}:${t.duration_seconds}:${t.title}:${t.ops_badge?.text || ''};`
    const jobs=t.collab_pipeline?.jobs
    if(jobs && jobs.length) {
      for(let j=0;j<jobs.length;j++) {
        const jb=jobs[j]
        acc+=`${jb.id}:${jb.status}:${jb.updated_at}:${jb.duration_seconds},`
      }
    }
  }
  return acc
}

function renderTaskTree({skipIfUnchanged=false}={}) {
  const treeEl=get('task-tree')
  const nextSig=computeTaskTreeSignature()
  if(skipIfUnchanged && nextSig===lastRenderedTreeSig && treeEl && treeEl.childElementCount>0 && !treeEl.hasAttribute('aria-busy')) {
    syncSelectedTaskNodeInPlace(selectedTaskId)
    renderActionInbox()
    return
  }
  lastRenderedTreeSig=nextSig
  const sidebarEl=document.querySelector('.wb-sidebar')
  const savedScrollTop=sidebarEl ? sidebarEl.scrollTop : 0
  const byId=new Map(tasksData.map(t=>[t.id,t]))
  const origIdx=new Map(tasksData.map((t,i)=>[t.id,i]))
  const activeSet=buildActiveQueueSet(tasksData,byId)
  const matchesScope=t=>taskScope==='all' || scopeOf(t)===taskScope
  const searchProjBase=[...byId.values()].filter(t=>matchesTaskFilter(t,'all',byId))
  const queueScoped=searchProjBase.filter(matchesScope)
  const queueActiveCnt=queueScoped.filter(t=>activeSet.has(t.id)).length
  const queueArchiveCnt=queueScoped.length-queueActiveCnt
  const queueTotals={active:queueActiveCnt,archive:queueArchiveCnt,all:queueScoped.length}
  const queueSeg=get('t-queue')
  if(queueSeg) {
    for(const b of queueSeg.children) {
      b.setAttribute('aria-pressed',String(b.dataset.queue===taskQueueMode))
      const cntEl=b.querySelector('.n')
      if(cntEl) cntEl.textContent=String(queueTotals[b.dataset.queue] ?? 0)
    }
  }
  const archiveHint=get('t-archive-hint')
  if(archiveHint) {
    if(taskQueueMode==='active' && queueArchiveCnt>0) {
      archiveHint.hidden=false
      const linkBtn=make('button','查看历史归档 ›','wb-archive-link')
      linkBtn.type='button'
      linkBtn.addEventListener('click',()=>{
        taskQueueMode='archive'
        saveWorkbenchState()
        renderTaskTree()
      })
      archiveHint.replaceChildren(make('span',`已隐藏 ${queueArchiveCnt} 条历史归档`),linkBtn)
    } else if(taskQueueMode==='archive') {
      archiveHint.hidden=false
      const backBtn=make('button','返回工作队列','wb-archive-link')
      backBtn.type='button'
      backBtn.addEventListener('click',()=>{
        taskQueueMode='active'
        saveWorkbenchState()
        renderTaskTree()
      })
      archiveHint.replaceChildren(make('span',`正在浏览历史归档（${queueArchiveCnt} 条）`),backBtn)
    } else if(taskQueueMode==='all') {
      archiveHint.hidden=false
      const backBtn=make('button','只看工作队列','wb-archive-link')
      backBtn.type='button'
      backBtn.addEventListener('click',()=>{
        taskQueueMode='active'
        saveWorkbenchState()
        renderTaskTree()
      })
      archiveHint.replaceChildren(make('span',`含历史归档共 ${queueScoped.length} 条`),backBtn)
    } else {
      archiveHint.hidden=true
    }
  }

  const base=searchProjBase.filter(t=>matchesQueueMode(t,activeSet))
  const matched=base.filter(t=>matchesTaskFilter(t,taskFilter,byId))
  const mine=matched.filter(t=>scopeOf(t)==='mine')
  const totals={mine:mine.length,system:matched.length-mine.length,all:matched.length}
  for(const b of get('t-scope').children) {
    b.setAttribute('aria-pressed',String(b.dataset.scope===taskScope))
    b.querySelector('span').textContent=String(totals[b.dataset.scope])
  }
  batchTitleIds=taskScope==='system' ? [] : mine.filter(t=>!parentOf(t)).map(t=>t.id)
  const batchButton=get('btn-normalize-titles')
  batchButton.hidden=authMode!=='exec'
  batchButton.disabled=!batchTitleIds.length || inflightActions.has('normalize-titles')
  get('btn-collapse-all').disabled=expandedParentIds.size===0
  get('nav-tasks-count').textContent=String(tasksData.filter(t=>scopeOf(t)==='mine' && activeSet.has(t.id)).length)
  const scoped=base.filter(matchesScope)
  const counts=Object.fromEntries(taskFilterDefs.map(([id])=>[id,scoped.filter(t=>matchesTaskFilter(t,id,byId)).length]))
  // U16: update filter chips in place so live WS refreshes never steal keyboard focus
  const filterBox=get('t-filters')
  if(filterBox.childElementCount!==taskFilterDefs.length) {
    filterBox.replaceChildren(...taskFilterDefs.map(([id,label,tip])=>{
      const b=make('button',label,'chip'); b.type='button'; b.dataset.filterId=id
      if(tip) b.title=tip
      b.append(make('span',counts[id] ?? 0,'n'))
      b.addEventListener('click',()=>{taskFilter=id;saveWorkbenchState();renderTaskTree()})
      return b
    }))
  }
  for(const b of filterBox.children) {
    const id=b.dataset.filterId
    b.setAttribute('aria-pressed',String(taskFilter===id))
    const cntEl=b.querySelector('.n')
    if(cntEl) cntEl.textContent=String(counts[id] ?? 0)
  }
  syncStatusChipsVisibility()
  syncWorkbenchLayoutUi()

  const filtered=matched.filter(matchesScope)
  const archiveScopedHits=taskQueueMode==='active' && !filtered.length
    ? searchProjBase.filter(t=>!activeSet.has(t.id) && matchesScope(t)).length
    : 0
  const archiveAnyHits=taskQueueMode==='active' && !filtered.length && !archiveScopedHits
    ? searchProjBase.filter(t=>!activeSet.has(t.id)).length
    : 0
  const archivePierceCnt=archiveScopedHits || archiveAnyHits
  const emptyFilter=!filtered.length && Boolean(taskSearch || taskProjFilter || taskFilter!=='all' || taskQueueMode!=='all' || tasksData.length) && (!tasksLoadError || tasksData.length>0)
  get('task-filter-empty').hidden=!emptyFilter
  get('task-detail').hidden=emptyFilter
  if(emptyFilter) {
    const eTitle=get('task-filter-empty-title')
    const eDesc=get('task-filter-empty-desc')
    const archBtn=get('view-archive-matches')
    if(archivePierceCnt>0) {
      if(eTitle) eTitle.textContent='当前工作队列无匹配任务'
      if(eDesc) eDesc.textContent=taskSearch
        ? `当前工作队列命中 0 条，但在历史归档中找到 ${archivePierceCnt} 条匹配「${taskSearch}」的任务。`
        : `当前工作队列暂无任务，历史归档中有 ${archivePierceCnt} 条历史任务。`
      if(archBtn) {
        archBtn.hidden=false
        archBtn.textContent=`查看历史归档 (${archivePierceCnt})`
        archBtn.dataset.needAllScope=archiveScopedHits>0 ? '0' : '1'
      }
    } else {
      if(eTitle) eTitle.textContent='没有匹配的任务'
      if(eDesc) eDesc.textContent='调整搜索词或清除筛选，再选择要查看的任务。'
      if(archBtn) archBtn.hidden=true
    }
  }

  const jobs=new Map(), byParent=new Map()
  for(const parent of tasksData) {
    for(const j of parent.collab_pipeline?.jobs || []) {
      jobs.set(j.id,j)
      if(!byId.has(j.id)) byId.set(j.id,{...j,title:j.label,collab_parent_id:parent.id,managed_job:true})
    }
  }
  const stageOrder=t=>{
    const kind=jobs.get(t.id)?.kind || t.collab_kind
    if(kind?.startsWith('plan-')) return 0
    if(kind==='merge') return 1
    return kind==='review' || kind==='arbiter' ? 3 : 2
  }
  for(const t of [...byId.values()].reverse()) {
    const id=parentOf(t)
    if(!id) continue
    if(!byParent.has(id)) byParent.set(id,[])
    byParent.get(id).push(t)
  }
  for(const kids of byParent.values()) kids.sort((a,b)=>stageOrder(a)-stageOrder(b) ||
    (jobs.get(a.id)?.round || 0)-(jobs.get(b.id)?.round || 0) ||
    ((jobs.get(a.id)?.kind || a.collab_kind)==='arbiter')-((jobs.get(b.id)?.kind || b.collab_kind)==='arbiter'))
  const filteredIds=new Set(filtered.map(t=>t.id))
  const roots=filtered.filter(t=>{
    for(let id=parentOf(t);id;id=parentOf(byId.get(id))) if(filteredIds.has(id)) return false
    return true
  })
  roots.sort((a,b)=>compareTasksByLatestTimeDesc(a,b,origIdx))
  const expandBranch=id=>{
    const kids=byParent.get(id)
    if(!kids) return
    expandedParentIds.add(id)
    for(const child of kids) expandBranch(child.id)
  }
  const tree=get('task-tree'), nodes=[]
  function appendBranch(container,t,isChild) {
    const kids=byParent.get(t.id) || []
    container.append(renderTaskNode(t,isChild,kids,jobs.get(t.id),expandBranch))
    if(kids.length && expandedParentIds.has(t.id)) {
      const group=make('div',null,'lineage-tree')
      for(const k of kids) {
        const order=stageOrder(k)
        const branch=make('div',null,'lineage-branch '+(order<2?'plan':order===2?'execution':'review'))
        appendBranch(branch,k,true)
        group.append(branch)
      }
      container.append(group)
    }
  }
  const pushRoot=r=>{
    const fragment=document.createDocumentFragment()
    appendBranch(fragment,r,false)
    nodes.push(fragment)
  }
  if(taskLayout==='group' && roots.length) {
    // Grouped layout: tier sections in decision priority order; inside each section the latest-time-desc order is untouched
    const buckets=new Map(TIER_ORDER.map(k=>[k,[]]))
    for(const r of roots) buckets.get(rootTierOf(r)).push(r)
    for(const tierKey of TIER_ORDER) {
      const list=buckets.get(tierKey)
      if(!list.length) continue
      const headEl=make('div',null,`task-group-head tier-${tierKey}`)
      headEl.setAttribute('role','heading')
      headEl.setAttribute('aria-level','3')
      headEl.append(make('i',null,'task-group-dot'),make('span',TIER_META[tierKey].label),make('span',String(list.length),'n'))
      nodes.push(headEl)
      for(const r of list) pushRoot(r)
    }
  } else {
    for(const r of roots) pushRoot(r)
  }
  if(!nodes.length) {
    if(tasksLoadError && !tasksData.length) {
      nodes.push(errorState(`任务列表读取失败：${tasksLoadError.message || '网络异常'}`,()=>void refreshTasks()))
    } else if(archivePierceCnt>0) {
      const emptyBox=make('div',null,'empty')
      emptyBox.append(make('div',taskSearch
        ? `工作队列无匹配，历史归档命中 ${archivePierceCnt} 条`
        : `工作队列已清空，历史归档有 ${archivePierceCnt} 条`))
      const jumpBtn=make('button',`切换到历史归档 (${archivePierceCnt})`,'btn outline sm wb-empty-jump')
      jumpBtn.type='button'
      jumpBtn.addEventListener('click',()=>{
        taskQueueMode='archive'
        taskFilter='all'
        if(!archiveScopedHits) taskScope='all'
        saveWorkbenchState()
        renderTaskTree()
      })
      emptyBox.append(jumpBtn)
      nodes.push(emptyBox)
    } else {
      const empty=make('div',tasksData.length?'没有匹配当前筛选条件的任务':'暂无任务，点击右上角「＋ 新建任务」开始派单','empty')
      nodes.push(empty)
    }
  }
  if(tasksLoadError && tasksData.length) {
    const strip=make('div',null,'detail-refresh-error list-sync-error')
    strip.setAttribute('role','status')
    strip.append(make('span',`列表同步失败，显示的是上次数据（${tasksLoadError.message || '网络异常'}）`))
    const b=make('button','重试','btn ghost sm'); b.type='button'
    b.addEventListener('click',()=>void refreshTasks())
    strip.append(b)
    nodes.unshift(strip)
  }
  tree.removeAttribute('aria-busy')
  tree.replaceChildren(...nodes)
  renderActionInbox()
  notifyTheme('tasks')
  if(sidebarEl) {
    if(pendingRestoreScrollTop>0) {
      restorePendingSidebarScroll()
    } else if(savedScrollTop>0) {
      sidebarEl.scrollTop=savedScrollTop
    }
  }
}
get('t-queue')?.addEventListener('click',e=>{
  const button=e.target.closest('[data-queue]')
  if(!button) return
  taskQueueMode=button.dataset.queue
  saveWorkbenchState()
  renderTaskTree()
  const tree=get('task-tree')
  const first=tree.querySelector('.task-node')
  if(first && !tree.querySelector('.task-node.active')) {
    selectedTaskId=first.dataset.taskId
    saveWorkbenchState()
    syncSelectedTaskNodeInPlace(selectedTaskId)
    void loadTaskDetail(selectedTaskId,true)
  }
})
get('btn-toggle-status-chips')?.addEventListener('click',()=>{
  statusChipsCollapsed=!statusChipsCollapsed
  saveWorkbenchState()
  syncStatusChipsVisibility()
})
get('view-archive-matches')?.addEventListener('click',e=>{
  taskQueueMode='archive'
  taskFilter='all'
  if(e.currentTarget.dataset.needAllScope==='1') taskScope='all'
  saveWorkbenchState()
  renderTaskTree()
  const first=get('task-tree')?.querySelector('.task-node')
  if(first) {
    selectedTaskId=first.dataset.taskId
    saveWorkbenchState()
    syncSelectedTaskNodeInPlace(selectedTaskId)
    void loadTaskDetail(selectedTaskId,true)
  }
})
get('t-scope').addEventListener('click',e=>{
  const button=e.target.closest('[data-scope]')
  if(!button) return
  taskScope=button.dataset.scope
  saveWorkbenchState()
  renderTaskTree()
  const tree=get('task-tree')
  const first=tree.querySelector('.task-node')
  if(first && !tree.querySelector('.task-node.active')) {
    selectedTaskId=first.dataset.taskId
    saveWorkbenchState()
    syncSelectedTaskNodeInPlace(selectedTaskId)
    void loadTaskDetail(selectedTaskId,true)
  }
})
get('btn-collapse-all').addEventListener('click',()=>{expandedParentIds.clear();saveWorkbenchState();renderTaskTree()})
bindAction(get('btn-normalize-titles'),'normalize-titles',async()=>{
  const result=await api('/api/console/tasks/normalize-titles',{method:'POST',body:{ids:batchTitleIds}})
  await refreshTasks()
  if(selectedTaskId) await loadTaskDetail(selectedTaskId)
  return result
},{ok:r=>`已整理 ${r.changed} 个标题，跳过 ${r.skipped} 个`})
let searchDebounceTimer=null
function clearTaskFilters() {
  clearTimeout(searchDebounceTimer)
  searchDebounceTimer=null
  taskQueueMode='active'
  taskScope='mine'
  taskSearch=''
  taskProjFilter=''
  taskFilter='all'
  get('t-search').value=''
  get('t-proj-filter').value=''
  saveWorkbenchState()
}
get('clear-task-filters').addEventListener('click',()=>{
  clearTaskFilters()
  renderTaskTree()
  get('t-search').focus()
})
get('t-search').addEventListener('input',e=>{
  const nextVal=e.target.value.trim()
  if(searchDebounceTimer) clearTimeout(searchDebounceTimer)
  searchDebounceTimer=setTimeout(()=>{
    searchDebounceTimer=null
    if(taskSearch!==nextVal) {taskSearch=nextVal; saveWorkbenchState(); renderTaskTree()}
  },100)
})
get('t-proj-filter').addEventListener('change',e=>{taskProjFilter=e.target.value;saveWorkbenchState();renderTaskTree()})
document.querySelector('.wb-sidebar')?.addEventListener('scroll',()=>{
  if(sidebarScrollSaveTimer) clearTimeout(sidebarScrollSaveTimer)
  sidebarScrollSaveTimer=setTimeout(()=>{sidebarScrollSaveTimer=null; saveWorkbenchState()},180)
},{passive:true})

// D: Keyboard inspection navigation (↑/↓ or j/k) across visible task cards
document.addEventListener('keydown',e=>{
  if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return
  if(activeTab!=='tasks' || get('dashboard')?.hidden) return
  if(document.querySelector('dialog[open]')) return
  const ae=document.activeElement
  if(ae && (ae.tagName==='INPUT' || ae.tagName==='TEXTAREA' || ae.tagName==='SELECT' || ae.isContentEditable)) return
  const dir=(e.key==='ArrowDown' || e.key==='j') ? 1 : (e.key==='ArrowUp' || e.key==='k') ? -1 : 0
  if(!dir) return
  const cards=[...document.querySelectorAll('#task-tree .task-node')]
  if(!cards.length) return
  e.preventDefault()
  const curIdx=cards.findIndex(c=>c.dataset.taskId===selectedTaskId)
  const nextIdx=curIdx<0 ? (dir>0 ? 0 : cards.length-1) : Math.max(0,Math.min(cards.length-1,curIdx+dir))
  const targetCard=cards[nextIdx]
  if(!targetCard || targetCard.dataset.taskId===selectedTaskId) return
  const keepFocusInTree=Boolean(ae && get('task-tree')?.contains(ae))
  selectedTaskId=targetCard.dataset.taskId
  saveWorkbenchState()
  if(!syncSelectedTaskNodeInPlace(selectedTaskId)) renderTaskTree()
  const activeEl=document.querySelector(`#task-tree .task-node[data-task-id="${CSS.escape(selectedTaskId)}"]`)
  activeEl?.scrollIntoView({block:'nearest'})
  if(keepFocusInTree) activeEl?.focus({preventScroll:true})
  void loadTaskDetail(selectedTaskId,true)
})
loadWorkbenchState()
syncStatusChipsVisibility()

// Task Detail Workspace
function taskApiPrefix() {
  return authMode==='exec' ? '/tasks' : '/api/dashboard/tasks'
}

// S7: every detail load gets a sequence number; results of a superseded load are dropped after each await,
// and while another task's content is still on screen the pane is dimmed + inert so its buttons cannot be hit.
let detailLoadSeq=0
let detailRetryTimer=null
function setDetailLoading(on) {
  const pane=get('task-detail')
  pane.classList.toggle('is-loading',on)
  pane.toggleAttribute('inert',on)
  pane.setAttribute('aria-busy',String(on))
}
function errorState(msg,onRetry=null) {
  const box=make('div',null,'empty state-error')
  box.setAttribute('role','alert')
  box.append(make('span',msg))
  if(onRetry) {
    const b=make('button','重试','btn outline sm'); b.type='button'
    b.addEventListener('click',onRetry)
    box.append(b)
  }
  return box
}
// S8: a failed background refresh keeps the already-rendered detail and shows a slim retry strip instead
function showDetailRefreshError(id,err) {
  const pane=get('task-detail')
  pane.querySelector('.detail-refresh-error')?.remove()
  const strip=make('div',null,'detail-refresh-error')
  strip.setAttribute('role','status')
  strip.append(make('span',`刷新失败，正在自动重试（${err?.message || '网络异常'}）`))
  const b=make('button','立即重试','btn ghost sm'); b.type='button'
  b.addEventListener('click',()=>void loadTaskDetail(id,false))
  strip.append(b)
  pane.prepend(strip)
  if(detailRetryTimer) clearTimeout(detailRetryTimer)
  detailRetryTimer=setTimeout(()=>{
    detailRetryTimer=null
    if(selectedTaskId===id) void loadTaskDetail(id,false,{background:true})
  },6000)
}
async function loadTaskDetail(id,forceArtifact=false,{background=false}={}) {
  const pane=get('task-detail')
  if(!id) {
    setDetailLoading(false)
    pane.replaceChildren(make('div',authMode==='exec'?'从左侧选择一条任务查看时间线、产物与代码 Diff，或点击右上角「＋ 新建任务」。':'从左侧选择一条任务查看详情。','empty'))
    delete pane.dataset.taskId
    return
  }
  const seq=++detailLoadSeq
  const stale=()=>seq!==detailLoadSeq || Boolean(selectedTaskId && selectedTaskId!==id)
  const cachedSnap=detailBundleLru.get(id)
  if(cachedSnap && detailCache.id!==id) {
    detailCache=cachedSnap
    if(forceArtifact) {
      selectedDetailTab=cachedSnap.artifactName ? 'artifacts' : (cachedSnap.diff?.files?.length ? 'diff' : (cachedSnap.task?.status==='执行中' ? 'logs' : 'timeline'))
    }
    renderDetailPane()
    setDetailLoading(false)
  } else if(pane.dataset.taskId!==id) {
    setDetailLoading(true)
  }
  const hint=tasksData.find(x=>x.id===id) || cachedSnap?.task || null
  const needCollab=!hint || Boolean(hint.collab_pipeline || hint.collab_parent_id || hint.collaboration_state)
  const needDiff=!hint || Boolean(hint.worktree_path || hint.diff_summary)
  const prefix=taskApiPrefix()
  try {
    const [task,events,out,collab,diff,archivesRes,manifestRes]=await Promise.all([
      api(`${prefix}/${id}`),
      api(`${prefix}/${id}/events`),
      api(`${prefix}/${id}/output`),
      needCollab ? api(`${prefix}/${id}/collaboration`).catch(()=>null) : Promise.resolve(null),
      needDiff ? api(`${prefix}/${id}/diff`).catch(()=>({summary:null,files:[],patch:'',truncated:false})) : Promise.resolve({summary:null,files:[],patch:'',truncated:false}),
      api(`${prefix}/${id}/archives`).catch(()=>({items:[]})),
      api(`${prefix}/${id}/manifest`).catch(()=>null)
    ])
    if(stale()) return
    const archives=Array.isArray(archivesRes?.items) ? archivesRes.items : (Array.isArray(archivesRes?.archives) ? archivesRes.archives : [])
    const idx=tasksData.findIndex(x=>x.id===id)
    if(idx>=0) tasksData[idx]=task
    let rootTask=task, rootCollab=collab, parentTask=null
    if(task.collab_parent_id) {
      const [pt,pc]=await Promise.all([
        api(`${prefix}/${task.collab_parent_id}`).catch(()=>null),
        api(`${prefix}/${task.collab_parent_id}/collaboration`).catch(()=>null)
      ])
      if(pt) {
        rootTask=pt
        const pIdx=tasksData.findIndex(x=>x.id===pt.id)
        if(pIdx>=0) tasksData[pIdx]=pt
      }
      if(pc) rootCollab=pc
    } else if(task.parent_id) {
      parentTask=await api(`${prefix}/${task.parent_id}`).catch(()=>tasksData.find(x=>x.id===task.parent_id) || null)
      if(parentTask) {
        const pIdx=tasksData.findIndex(x=>x.id===parentTask.id)
        if(pIdx>=0) tasksData[pIdx]=parentTask
      }
    }
    if(stale()) return
    const artifacts=(task.artifacts || []).filter(n=>n!=='TASK.md' && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))
    let artifactName=detailCache.id===id && !forceArtifact && artifacts.includes(detailCache.artifactName)
      ? detailCache.artifactName
      : (artifacts.includes('REPLY.md') ? 'REPLY.md' : (artifacts.find(a=>!classifyPackageClient(a)) || artifacts[0] || null))
    let artifactPreview=null
    if(artifactName && !isImageArtifact(artifactName) && !isVideoArtifact(artifactName) && !classifyPackageClient(artifactName)) {
      const artKey=`${id}:${task.status_version}:${artifactName}`
      if(artifactTextCache.has(artKey)) {
        artifactPreview=artifactTextCache.get(artKey)
      } else {
        artifactPreview=await api(`${prefix}/${id}/artifact?name=${encodeURIComponent(artifactName)}`).catch(()=>null)
        if(artifactPreview && ['待验收','已通过','已打回'].includes(task.status)) {
          putBoundedMap(artifactTextCache,artKey,artifactPreview,48)
        }
      }
    } else if(artifactName && isImageArtifact(artifactName)) {
      artifactPreview={name:artifactName,binary:true,image:true,svg:isSvgArtifact(artifactName)}
    } else if(artifactName && isVideoArtifact(artifactName)) {
      artifactPreview={name:artifactName,binary:true,video:true}
    } else if(artifactName && classifyPackageClient(artifactName)) {
      artifactPreview={name:artifactName,binary:true,package:true}
    }
    if(stale()) return
    const nextCache={id,task,events,output:out,collab,diff,archives,manifest:manifestRes,artifactName,artifactPreview,rootTask,rootCollab,parentTask}
    detailCache=nextCache
    putBoundedMap(detailBundleLru,id,nextCache,24)
    if(forceArtifact) {
      if(restoredDetailTab && pendingRestoreTaskId===id) {
        selectedDetailTab=restoredDetailTab
        restoredDetailTab=null
        pendingRestoreTaskId=null
      } else {
        selectedDetailTab=artifacts.length || manifestRes?.entries?.length ? 'artifacts' : (diff?.files?.length ? 'diff' : (task.status==='执行中' ? 'logs' : 'timeline'))
      }
    }
    if(detailRetryTimer) {clearTimeout(detailRetryTimer); detailRetryTimer=null}
    renderTaskTree()
    setDetailLoading(false)
    renderDetailPane({background})
    // Auto-trigger lead portrait/image evaluation ONLY for generative media tasks lacking scores (never for general R&D tasks!)
    const hasGenMedia=isGenerativeMediaTask(task) || (task.children || []).some(isGenerativeMediaTask)
    if(hasGenMedia && authMode==='exec' && ['待验收','已通过'].includes(task.status) && !autoEvaluatedTaskIds.has(id)) {
      const selfOutImgs=isGenerativeMediaTask(task) ? (task.artifacts || []).filter(n=>isStrictRasterImageArtifact(n) && !n.startsWith('inputs/')) : []
      const selfUnscored=selfOutImgs.length>0 && (task.media_evaluations || []).length<selfOutImgs.length
      const childUnscored=(task.children || []).filter(isGenerativeMediaTask).some(c=>{
        const cImgs=(c.artifacts || []).filter(n=>isStrictRasterImageArtifact(n) && !n.startsWith('inputs/'))
        return cImgs.length>0 && (c.media_evaluations || []).length<cImgs.length
      })
      if(selfUnscored || childUnscored) {
        autoEvaluatedTaskIds.add(id)
        void api(`/tasks/${id}/evaluate-media`,{method:'POST',body:{force:false}}).then(()=>{
          if(selectedTaskId===id) void loadTaskDetail(id,false,{background:true})
        }).catch(()=>{})
      }
    }
  } catch(err) {
    if(stale()) return
    setDetailLoading(false)
    if(pane.dataset.taskId===id && detailCache.id===id) {
      showDetailRefreshError(id,err)
    } else {
      pane.replaceChildren(errorState(`任务详情读取失败：${err.message || '未知错误'}`,()=>void loadTaskDetail(id,true)))
      delete pane.dataset.taskId
    }
  }
}

async function taskAction(id,action,payload={}) {
  const updated=await api(`/tasks/${id}/${action}`,{method:'POST',body:payload})
  detailBundleLru.delete(id)
  if(updated && typeof updated==='object' && updated.id===id) {
    const idx=tasksData.findIndex(x=>x.id===id)
    if(idx>=0) tasksData[idx]=updated
    if(detailCache.id===id) detailCache={...detailCache,task:updated}
  }
  await refreshTasks()
  await loadTaskDetail(id,false)
  return updated
}

function renderDiffPatch(patchText) {
  const pre=make('pre',null,'code-box')
  for(const line of String(patchText || '').split('\n')) {
    const cls=line.startsWith('+') && !line.startsWith('+++') ? 'diff-line-add' :
      line.startsWith('-') && !line.startsWith('---') ? 'diff-line-del' :
      line.startsWith('@@') ? 'diff-line-hunk' : ''
    if(cls) pre.append(make('span',line+'\n',cls))
    else pre.append(document.createTextNode(line+'\n'))
  }
  return pre
}

const sideDisplayName=kind=>({
  'plan-dsh':'DSH 独立方案',
  'plan-codex':'Codex 独立方案',
  'plan-gemini':'Gemini 独立方案',
  'plan-claude':'Claude(Anti) 独立方案',
  merge:'双盲方案汇总',
  review:'只读代码审查',
  arbiter:'第三方 AI 裁判'
})[kind] || kind

function makePresetSelector(presets,customPlaceholder='补充或自定义填写说明…',{defaultIndex=0,keep=''}={}) {
  const row=make('div',null,'preset-row')
  const sel=make('select',null,'field select sm')
  if(keep) sel.dataset.keep=keep+':sel'
  // Preset direction is derived from its label: "✕ …" presets are reject/打回 reasons, everything else is approve-type
  const dirMap=new Map(presets.map(([val,lbl])=>[val,/^\s*✕/.test(lbl)?'reject':'approve']))
  presets.forEach(([val,lbl])=>{const o=make('option',lbl);o.value=val;sel.append(o)})
  const customOpt=make('option',':pen: 自定义填写…'); customOpt.value='__custom__'
  sel.append(customOpt)
  if(presets[defaultIndex]) sel.value=presets[defaultIndex][0]
  const customIn=make('input',null,'field sm custom-in')
  if(keep) customIn.dataset.keep=keep+':in'
  customIn.placeholder=customPlaceholder
  customIn.hidden=sel.value!=='__custom__'
  sel.addEventListener('change',()=>{
    const isCustom=sel.value==='__custom__'
    customIn.hidden=!isCustom
    if(isCustom) customIn.focus()
  })
  row.append(sel,customIn)
  return {
    el:row,
    select:sel,
    input:customIn,
    value:()=>{
      if(sel.value==='__custom__') return customIn.value.trim()
      const extra=customIn.value.trim()
      return extra ? `${sel.value}（${extra}）` : sel.value
    },
    direction:()=>sel.value==='__custom__' ? 'custom' : (dirMap.get(sel.value) || 'approve'),
    focusCustom:()=>{sel.value='__custom__';customIn.hidden=false;customIn.focus()}
  }
}

// S1: the review note must match the decision direction — never reject with an "approve" note (or approve with a reject reason)
function reviewNoteFor(picker,decision,fallback='') {
  const dir=picker.direction()
  const note=picker.value()
  if(decision==='reject') {
    if(dir==='reject' || (dir==='custom' && note)) return note
    picker.focusCustom()
    toast('打回需选择「✕ 打回」类预设，或在输入框填写打回理由','warn')
    return null
  }
  if(dir==='reject') {
    picker.select.focus()
    toast('当前选择的是「✕ 打回」类说明，请改选「✓」通过类预设或自定义说明后再点通过','warn')
    return null
  }
  return note || fallback
}
function confirmReject(task,note,run) {
  openConfirm({
    title:'确认打回重做',
    desc:`任务「${task.title}」将被打回给执行者重做。`,
    kvCards:[[['决定','✕ 打回重做',true],['说明',note,false],['任务',`#${task.id.slice(0,8)}`,false]]],
    okLabel:'确认打回',
    successMsg:'已打回，执行者将按说明重做',
    onConfirm:run
  })
}

// U2: confirmation specs for irreversible collaboration decisions
const latestArbiterVerdict=collab=>(collab?.jobs || []).filter(j=>j.kind==='arbiter').at(-1)?.arbiter_verdict || null
const arbiterAutoConfirm=task=>({
  title:'确认交由第三方 AI 判定并自动结案',
  desc:'第三方 AI 裁判给出结论后将自动采纳并结案（放行或返修），期间不再需要人工确认。',
  kvCards:[[['任务',task.title,false],['动作','AI 判定 + 自动结案',true]]],
  okLabel:'确认判定并结案'
})
const applyArbiterConfirm=(task,verdict)=>({
  title:'确认采纳第三方裁判结论',
  desc:'将按裁判结论直接处理本任务（放行即通过，返修即打回）。',
  kvCards:[[
    ['任务',task.title,false],
    ['裁判结论',verdict ? (verdict.decision==='approve' ? '✓ 建议放行' : '✕ 建议返修') : '以最新裁判结论为准',Boolean(verdict && verdict.decision!=='approve')],
    ...(verdict?.headline ? [['要点',verdict.headline,false]] : [])
  ]],
  okLabel:'确认采纳'
})

function buildDagNodeCard({title,subId,statusLabel,tone,metaText,focused,onSelect,quickActions=[]}) {
  const card=make('div',null,`dag-node-card ${tone}${focused?' focused':''}`)
  const top=make('div',null,'dag-node-top')
  const badgeTone={done:'ok',active:'run',warn:'warn',err:'err',pending:'neu'}[tone] || 'neu'
  top.append(make('span',title,'dag-node-title'),statusTag(statusLabel,badgeTone,{pulse:tone==='active'}))
  const meta=make('div',null,'dag-node-meta')
  meta.append(make('span',subId ? '#'+subId.slice(0,6) : '未创建'),make('span',metaText || ''))
  card.append(top,meta)
  if(quickActions.length) {
    const actRow=make('div',null,'dag-node-actions')
    for(const btn of quickActions) actRow.append(btn)
    card.append(actRow)
  }
  if(onSelect) {
    card.addEventListener('click',onSelect)
    makeActivatable(card,onSelect,{current:focused ? 'step' : false})
  }
  return card
}

function createForkJoinSvg(toneTop,toneBottom) {
  const ns='http://www.w3.org/2000/svg'
  const svg=document.createElementNS(ns,'svg')
  svg.setAttribute('class','dag-svg-join')
  svg.setAttribute('viewBox','0 0 52 152')
  const pTop=document.createElementNS(ns,'path')
  pTop.setAttribute('d','M 2,36 C 26,36 26,76 50,76')
  pTop.setAttribute('class',`dag-curve ${toneTop}`)
  const pBot=document.createElementNS(ns,'path')
  pBot.setAttribute('d','M 2,116 C 26,116 26,76 50,76')
  pBot.setAttribute('class',`dag-curve ${toneBottom}`)
  svg.append(pTop,pBot)
  return svg
}

function renderMountedCollabDag(rootTask,rootCollab,focusedId,canExec) {
  const panel=make('div',null,'collab-dag-panel')
  const jobs=rootCollab?.jobs || []
  const guide=rootCollab?.next_guide

  // Compute 1-line progress summary & urgent fork/blocker detection
  const planJobs=jobs.filter(j=>j.kind.startsWith('plan-'))
  const mergeJob=jobs.find(j=>j.kind==='merge')
  const revJobs=jobs.filter(j=>j.kind==='review')
  const lastRevJob=revJobs.at(-1)
  const arbJob=jobs.filter(j=>j.kind==='arbiter').at(-1)
  const summaryParts=[]
  if(rootCollab?.blind) {
    const planDone=planJobs.filter(j=>['待验收','已通过'].includes(j.status) && !j.source_unverified).length
    summaryParts.push(`双盲 ${planDone}/2`)
    if(mergeJob) summaryParts.push(`汇总 ${mergeJob.interrupted?'中断':mergeJob.status==='待验收'?'就绪':mergeJob.status}`)
  }
  summaryParts.push(`主方案 ${rootTask.interrupted?'中断':rootTask.status}`)
  if(rootCollab?.review) {
    const blockersN=lastRevJob?.verdict?.blockers?.length
    summaryParts.push(lastRevJob ? (blockersN===0 ? '审查零阻断' : blockersN>0 ? `审查 ${blockersN} 阻断` : `审查 ${lastRevJob.status}`) : '待审查')
    if(arbJob) summaryParts.push(`裁判 ${arbJob.arbiter_verdict ? (arbJob.arbiter_verdict.decision==='approve'?'放行':'返修') : arbJob.status}`)
  }
  const hasUrgentBranch=Boolean(
    rootCollab?.state==='阻塞待裁决' ||
    jobs.some(j=>j.interrupted || j.source_unverified || j.status==='已打回' || (j.status==='已分派' && j.gate_blocked) || (j.kind==='review' && (j.verdict?.blockers?.length || 0)>0 && !rootCollab?.resolution)) ||
    guide?.tone==='err' ||
    (guide?.needs_human && ['rework_plan','retry_plan','retry_merge','retry_review','retry_arbiter','arbiter_or_resolve'].includes(guide.action_key))
  )
  const dagStateKey=detailUiKey('collab-dag-open')
  const savedDagOpen=detailUiState.get(dagStateKey)
  let dagExpanded=savedDagOpen!==undefined ? Boolean(savedDagOpen) : hasUrgentBranch

  const head=make('div',null,'collab-dag-summary-bar')
  const left=make('div',null,'collab-dag-summary-left')
  const dagSummaryTxt=make('span',summaryParts.join(' · '),'collab-dag-summary-txt')
  dagSummaryTxt.title=`${rootTask.title} — ${summaryParts.join(' · ')}`
  left.append(
    tag('协作流水线',hasUrgentBranch?'warn':'ac',{pulse:jobs.some(j=>j.status==='执行中') || rootTask.status==='执行中'}),
    dagSummaryTxt,
    make('span','#'+rootTask.id.slice(0,6),'meta mono')
  )
  if(hasUrgentBranch && !dagExpanded) {
    left.append(tag('有待处理分叉','err'))
  }
  head.append(left)

  const rightBar=make('div',null,'actions')
  const pipelineTasks=tasksData.filter(x=>!x.managed_job && (x.collab_pipeline?.blind || x.collab_pipeline?.review))
  if(pipelineTasks.length>1) {
    const sw=make('select',null,'field select sm')
    for(const pt of pipelineTasks.slice(0,8)) {
      const o=make('option',`切换流水线：#${pt.id.slice(0,6)} ${pt.title.slice(0,16)}`); o.value=pt.id; sw.append(o)
    }
    sw.value=rootTask.id
    sw.addEventListener('change',()=>{selectLinkedTask(sw.value)})
    rightBar.append(sw)
  }
  if(focusedId!==rootTask.id) {
    const backBtn=make('button','← 返回主方案主视图','btn outline sm'); backBtn.type='button'
    backBtn.addEventListener('click',()=>{selectLinkedTask(rootTask.id)})
    rightBar.append(backBtn)
  }
  const dagToggleBtn=make('button',dagExpanded?'收起协作图 ▴':'展开协作图 ▾','btn outline sm collab-dag-toggle')
  dagToggleBtn.type='button'
  dagToggleBtn.setAttribute('aria-expanded',String(dagExpanded))
  rightBar.append(dagToggleBtn)
  head.append(rightBar)
  panel.append(head)

  // Light Reminder Guidance Strip (Always visible with primary action buttons!)
  if(guide) {
    const stripCls=guide.tone==='warn'?' warn':guide.tone==='ok'?' ok':guide.tone==='err'?' err':''
    const strip=make('div',null,'guide-strip'+stripCls)
    const gLeft=make('div',null,'guide-strip-text')
    gLeft.append(
      tag(guide.phase_label,guide.tone || 'info',{pulse:!guide.needs_human && rootTask.status!=='已通过'}),
      make('span',guide.hint)
    )
    strip.append(gLeft)
    if(canExec && guide.needs_human) {
      const gAct=make('div',null,'actions')
      if(guide.action_key==='plan') {
        const b=make('button','▶ 启动双盲方案','btn primary sm'); b.type='button'
        bindAction(b,`${rootTask.id}:collab-plan`,()=>taskAction(rootTask.id,'collaboration',{action:'plan'}),{ok:'双盲方案已启动',fail:'启动双盲失败'})
        gAct.append(b)
      } else if(guide.action_key==='rework_plan' && guide.target_job_id) {
        const b=make('button',`↩ 打回并重跑「${guide.target_label || '未查源码分支'}」`,'btn primary sm'); b.type='button'
        bindAction(b,`${guide.target_job_id}:rework-plan`,async()=>{
          await api(`/tasks/${guide.target_job_id}/review`,{method:'POST',body:{decision:'reject',note:'报告未能读取仓库源码，打回重跑只读走查'}})
          await api(`/tasks/${guide.target_job_id}/dispatch`,{method:'POST',body:{}})
          await refreshTasks()
          await loadTaskDetail(guide.target_job_id,true)
        },{ok:`已打回并重新启动「${guide.target_label || '方案分支'}」`,fail:'打回重跑失败'})
        gAct.append(b)
      } else if(['retry_plan','retry_merge','retry_review','retry_arbiter'].includes(guide.action_key)) {
        const targetId=guide.target_job_id
        const targetJob=(rootCollab?.jobs || []).find(j=>j.id===targetId)
        const isRetry=Boolean(targetJob?.interrupted || targetJob?.status==='已打回')
        const lblName=guide.target_label || targetJob?.label || '未启动分支'
        const b=make('button',`${isRetry?'↻ 重试':'▶ 恢复启动'}「${lblName}」`,'btn primary sm'); b.type='button'
        if(targetId) {
          bindAction(b,`${targetId}:dispatch`,async()=>{
            await api(`/tasks/${targetId}/dispatch`,{method:'POST',body:{}})
            await refreshTasks()
            await loadTaskDetail(targetId,true)
          },{ok:`${isRetry?'已重试':'已启动'}「${lblName}」`,fail:`${isRetry?'重试':'启动'}失败`})
        } else {
          bindAction(b,`${rootTask.id}:collab-plan`,()=>taskAction(rootTask.id,'collaboration',{action:'plan'}),{ok:'已恢复启动未运行分支',fail:'恢复启动失败'})
        }
        gAct.append(b)
      } else if(guide.action_key==='merge') {
        const b=make('button',':zap: 一键汇总两路方案','btn primary sm'); b.type='button'
        bindAction(b,`${rootTask.id}:collab-merge`,()=>taskAction(rootTask.id,'collaboration',{action:'merge'}),{ok:'已开始汇总两路方案',fail:'汇总失败'})
        gAct.append(b)
      } else if(guide.action_key==='dispatch_main') {
        const b=make('button',rootTask.interrupted?'↻ 重试主方案':'▶ 启动主方案','btn primary sm'); b.type='button'
        bindAction(b,`${rootTask.id}:dispatch`,async()=>{await api(`/tasks/${rootTask.id}/dispatch`,{method:'POST',body:{}});await refreshTasks();await loadTaskDetail(rootTask.id,true)},{ok:'主方案已开始执行',fail:'启动主方案失败'})
        gAct.append(b)
      } else if(guide.action_key==='arbiter_or_resolve') {
        const b=make('button',':bot: 第三方 AI 判定并自动结案','btn outline sm'); b.type='button'
        bindAction(b,`${rootTask.id}:collab-arbiter`,()=>taskAction(rootTask.id,'collaboration',{action:'arbiter',auto_apply:true}),{ok:'已交由第三方 AI 判定并自动结案',fail:'发起判定失败',confirm:()=>arbiterAutoConfirm(rootTask)})
        gAct.append(b)
      } else if(guide.action_key==='apply_arbiter') {
        const b=make('button','✓ 一键采纳裁判结论','btn primary sm'); b.type='button'
        bindAction(b,`${rootTask.id}:collab-apply`,()=>taskAction(rootTask.id,'collaboration',{action:'apply_arbiter'}),{ok:'已采纳裁判结论',fail:'采纳失败',confirm:()=>applyArbiterConfirm(rootTask,latestArbiterVerdict(rootCollab))})
        gAct.append(b)
      }
      if(gAct.childElementCount) strip.append(gAct)
    }
    panel.append(strip)
  }

  const scroll=make('div',null,'dag-scroll')
  scroll.dataset.keep='dag-scroll'
  scroll.hidden=!dagExpanded
  dagToggleBtn.addEventListener('click',()=>{
    dagExpanded=!dagExpanded
    detailUiState.set(dagStateKey,dagExpanded)
    scroll.hidden=!dagExpanded
    dagToggleBtn.textContent=dagExpanded ? '收起协作图 ▴' : '展开协作图 ▾'
    dagToggleBtn.setAttribute('aria-expanded',String(dagExpanded))
  })

  const quickJobButtons=job=>{
    const btns=[]
    if(!canExec || !job) return btns
    if(job.source_unverified) {
      const rework=make('button','↩ 打回重跑','btn primary sm'); rework.type='button'
      bindAction(rework,`${job.id}:rework`,async()=>{
        await api(`/tasks/${job.id}/review`,{method:'POST',body:{decision:'reject',note:'报告未能读取仓库源码，打回重跑只读走查'}})
        await api(`/tasks/${job.id}/dispatch`,{method:'POST',body:{}})
        await refreshTasks()
        await loadTaskDetail(job.id,true)
      },{ok:'已打回并重新启动走查',fail:'打回重跑失败'})
      btns.push(rework)
      return btns
    }
    if(job.status==='待验收' && job.kind==='arbiter') {
      const applyBtn=make('button','✓ 采纳结论','btn primary sm'); applyBtn.type='button'
      bindAction(applyBtn,`${rootTask.id}:collab-apply`,()=>taskAction(rootTask.id,'collaboration',{action:'apply_arbiter'}),{ok:'已采纳裁判结论',fail:'采纳失败',confirm:()=>applyArbiterConfirm(rootTask,job.arbiter_verdict || latestArbiterVerdict(rootCollab))})
      btns.push(applyBtn)
    } else if(job.status==='待验收' && job.kind!=='review') {
      const ok=make('button','✓ 标记已阅','btn outline sm'); ok.type='button'
      bindAction(ok,`${job.id}:review`,async()=>{await api(`/tasks/${job.id}/review`,{method:'POST',body:{decision:'approve',note:'已阅'}});await refreshTasks();await loadTaskDetail(focusedId,false)},{ok:'已标记为已阅',fail:'标记失败',confirm:{
        title:'确认标记该节点为已阅',
        desc:'将以「已阅」说明直接验收通过该协作节点，后续流程会据此继续推进。',
        kvCards:[[['节点',job.label || job.kind || '协作节点',false],['子任务',`#${job.id.slice(0,8)}`,false],['决定','✓ 已阅通过',false]]],
        okLabel:'确认已阅'
      }})
      btns.push(ok)
    }
    if(job.status==='已分派' || job.interrupted) {
      const retry=make('button',job.interrupted?'↻ 重试':'▶ 恢复启动','btn primary sm'); retry.type='button'
      bindAction(retry,`${job.id}:dispatch`,async()=>{await api(`/tasks/${job.id}/dispatch`,{method:'POST',body:{}});await refreshTasks();await loadTaskDetail(job.id,true)},{ok:job.interrupted?'已重试该节点':'已恢复启动该节点',fail:'启动失败'})
      btns.push(retry)
    }
    return btns
  }

  if(rootCollab?.blind) {
    const [sA,sB]=rootCollab.sides || ['plan-dsh','plan-codex']
    const jA=jobs.find(j=>j.kind===sA), jB=jobs.find(j=>j.kind===sB)
    const forkCol=make('div',null,'dag-fork-col')
    for(const [sideKind,job] of [[sA,jA],[sB,jB]]) {
      const tone=stageToneOfJob(job)
      const qBtns=quickJobButtons(job)
      if(!job && canExec && ['待拆解','已分派'].includes(rootTask.status)) {
        const startPlan=make('button','启动双盲','btn primary sm'); startPlan.type='button'
        bindAction(startPlan,`${rootTask.id}:collab-plan`,()=>taskAction(rootTask.id,'collaboration',{action:'plan'}),{ok:'双盲方案已启动',fail:'启动双盲失败'})
        qBtns.push(startPlan)
      }
      const nodeStatusLabel=!job ? '待启动'
        : job.source_unverified ? '未查源码'
        : job.interrupted ? '执行中断'
        : job.status==='已分派' ? (job.gate_blocked ? '未启动·受阻' : '未启动')
        : job.status==='待验收' ? '已就绪'
        : job.status
      const nodeTone=!job ? tone
        : job.source_unverified ? 'err'
        : job.interrupted ? 'err'
        : job.status==='已分派' ? 'warn'
        : job.status==='待验收' ? 'done'
        : tone
      const nodeMeta=!job ? '并行独立生成'
        : job.source_unverified ? '未读取源码 · 不可当成完成'
        : (job.status==='已分派' && !job.interrupted) ? (job.gate_blocked ? '门禁拦截 · 点击恢复' : '尚未启动 · 点击恢复')
        : `${fmtDuration(job.duration_seconds)}${job.tokens_known!=null?' · '+count(job.tokens_known)+' tok':''}`
      forkCol.append(buildDagNodeCard({
        title:`① ${sideDisplayName(sideKind)}`,
        subId:job?.id || null,
        statusLabel:nodeStatusLabel,
        tone:nodeTone,
        metaText:nodeMeta,
        focused:job?.id===focusedId,
        onSelect:job ? ()=>{selectLinkedTask(job.id)} : null,
        quickActions:qBtns
      }))
    }
    scroll.append(forkCol)

    const edgeTone=j=>{
      const st=stageToneOfJob(j)
      return st==='done' || st==='warn' ? 'done' : st
    }
    scroll.append(createForkJoinSvg(edgeTone(jA),edgeTone(jB)))

    const mJob=jobs.find(j=>j.kind==='merge')
    const bothReady=Boolean(jA && jB && [jA,jB].every(x=>['待验收','已通过'].includes(x.status) && !x.source_unverified))
    const mBtns=quickJobButtons(mJob)
    if(!mJob && bothReady && canExec) {
      const mergeBtn=make('button',':zap: 汇总两路方案','btn primary sm'); mergeBtn.type='button'
      bindAction(mergeBtn,`${rootTask.id}:collab-merge`,()=>taskAction(rootTask.id,'collaboration',{action:'merge'}),{ok:'已开始汇总两路方案',fail:'汇总失败'})
      mBtns.push(mergeBtn)
    }
    const mTone=mJob?.status==='待验收'?'done':stageToneOfJob(mJob)
    scroll.append(buildDagNodeCard({
      title:'② 双盲方案汇总',
      subId:mJob?.id || null,
      statusLabel:mJob ? (mJob.interrupted?'执行中断':mJob.status==='待验收'?'已就绪':mJob.status) : (bothReady?'待汇总':'等待双盲'),
      tone:mJob ? mTone : (bothReady?'warn':'pending'),
      metaText:mJob ? `${fmtDuration(mJob.duration_seconds)}${mJob.tokens_known!=null?' · '+count(mJob.tokens_known)+' tok':''}` : '融合方案分歧',
      focused:mJob?.id===focusedId,
      onSelect:mJob ? ()=>{selectLinkedTask(mJob.id)} : null,
      quickActions:mBtns
    }))

    const mDone=mJob && ['待验收','已通过'].includes(mJob.status)
    const hCls=rootTask.status==='执行中' ? 'active' : mDone ? 'done' : ''
    scroll.append(make('div',null,'dag-h-edge'+(hCls?' '+hCls:'')))
  }

  // Main Task Execution Node
  const stepMain=rootCollab?.blind ? '③' : '①'
  const mainTone=rootTask.status==='待验收' && rootCollab?.review ? 'done' : stageToneOfJob(rootTask)
  const mainBtns=[]
  if(canExec && rootTask.status==='已分派' && rootTask.assignee) {
    const mergeReady=!rootCollab?.blind || (jobs.find(j=>j.kind==='merge') && ['待验收','已通过'].includes(jobs.find(j=>j.kind==='merge').status))
    if(mergeReady) {
      const runMain=make('button',rootTask.interrupted?'↻ 重试主方案':'▶ 执行主方案','btn primary sm'); runMain.type='button'
      bindAction(runMain,`${rootTask.id}:dispatch`,async()=>{await api(`/tasks/${rootTask.id}/dispatch`,{method:'POST',body:{}});await refreshTasks();await loadTaskDetail(rootTask.id,true)},{ok:'主方案已开始执行',fail:'启动失败'})
      mainBtns.push(runMain)
    }
  }
  scroll.append(buildDagNodeCard({
    title:`${stepMain} 主方案 (${agentLabel(rootTask.assignee)})`,
    subId:rootTask.id,
    statusLabel:rootTask.interrupted ? '执行中断' : rootTask.status,
    tone:mainTone,
    metaText:`${fmtDuration(rootTask.duration_seconds)}${rootTask.tokens_known!=null?' · '+count(rootTask.tokens_known)+' tok':''}`,
    focused:rootTask.id===focusedId,
    onSelect:()=>{selectLinkedTask(rootTask.id)},
    quickActions:mainBtns
  }))

  // Optional Read-Only Review Node + Optional Third-Party Arbiter Node
  if(rootCollab?.review) {
    const stepRev=rootCollab?.blind ? '④' : '②'
    const revs=jobs.filter(j=>j.kind==='review')
    const lastRev=revs.at(-1)
    const zeroBlockers=lastRev && ['待验收','已通过'].includes(lastRev.status) && lastRev.verdict?.blockers?.length===0
    const revTone=zeroBlockers || rootTask.status==='已通过' ? 'done' : rootCollab.state==='阻塞待裁决' ? 'err' : stageToneOfJob(lastRev)
    const rEdge=lastRev?.status==='执行中' ? 'active' : ['待验收','已通过'].includes(rootTask.status) ? 'done' : ''
    scroll.append(make('div',null,'dag-h-edge'+(rEdge?' '+rEdge:'')))
    const verdictInfo=lastRev?.verdict ? `${lastRev.verdict.blockers.length} 阻断 / ${lastRev.verdict.suggestions.length} 建议` : '只读核验'
    scroll.append(buildDagNodeCard({
      title:lastRev ? `${stepRev} 只读审查 R${lastRev.round}` : `${stepRev} 只读审查`,
      subId:lastRev?.id || null,
      statusLabel:zeroBlockers ? '零阻断通过' : rootCollab.state==='阻塞待裁决' ? '有分歧待裁决' : (lastRev ? (lastRev.verdict?.blockers?.length?`${lastRev.verdict.blockers.length} 项关注`:lastRev.status) : '待启动'),
      tone:revTone,
      metaText:verdictInfo,
      focused:lastRev?.id===focusedId,
      onSelect:lastRev ? ()=>{selectLinkedTask(lastRev.id)} : null,
      quickActions:quickJobButtons(lastRev)
    }))

    const arbs=jobs.filter(j=>j.kind==='arbiter')
    const lastArb=arbs.at(-1)
    if(lastArb) {
      const aEdge=lastArb.status==='执行中' ? 'active' : 'done'
      scroll.append(make('div',null,'dag-h-edge '+aEdge))
      const av=lastArb.arbiter_verdict
      scroll.append(buildDagNodeCard({
        title:':scale: 第三方 AI 裁判',
        subId:lastArb.id,
        statusLabel:lastArb.status==='执行中' ? '评估中' : av ? (av.decision==='approve'?'建议放行':'建议返修') : lastArb.status,
        tone:lastArb.status==='执行中' ? 'active' : av?.decision==='approve' ? 'done' : 'warn',
        metaText:av?.headline ? av.headline.slice(0,18) : agentLabel(lastArb.assignee),
        focused:lastArb.id===focusedId,
        onSelect:()=>{selectLinkedTask(lastArb.id)},
        quickActions:quickJobButtons(lastArb)
      }))
    }
  }

  // Final Archive Stage Pill
  const finalStep=rootCollab?.blind ? (rootCollab?.review?'⑤':'④') : '③'
  const finalDone=rootTask.status==='已通过'
  scroll.append(make('div',null,'dag-h-edge'+(finalDone?' done':'')))
  scroll.append(buildDagNodeCard({
    title:`${finalStep} 终审归档`,
    subId:rootTask.id,
    statusLabel:finalDone ? '已通过' : rootTask.status==='待验收' ? '待验收' : '等待前序',
    tone:finalDone ? 'done' : rootTask.status==='待验收' ? 'warn' : 'pending',
    metaText:finalDone ? '流程闭环' : '最终交付',
    focused:false,
    onSelect:()=>{selectLinkedTask(rootTask.id)}
  }))

  panel.append(scroll)
  return panel
}

function mediaSelectionKey(sourceTaskId,artifact) {
  return `${sourceTaskId}::${artifact}`
}
function parseMediaSelectionKey(key) {
  const idx=String(key || '').indexOf('::')
  if(idx<=0) return null
  return {source_task_id:key.slice(0,idx),artifact:key.slice(idx+2)}
}
function ensureMediaSelectionState(task) {
  if(mediaSelectionTaskId===task.id) return
  mediaSelectionTaskId=task.id
  selectedMediaKeys=new Set()
  mediaArchiveCategory='工作'
  mediaArchiveScene=String(task.title || '').replace(/^\[[^\]]+\]\s*/,'').trim().slice(0,24)
  mediaArchiveFeedback=''
  mediaArchiveError=false
}

const thumbImgPool=new Map()
const thumbUsedInRender=new Set()
function acquireThumbImg(rawUrl,altText) {
  // U16: renderDetailPane builds the next card while the previous card is still mounted in #task-detail,
  // so allow reusing an already-decoded pooled <img> owned by #task-detail (once per render pass).
  const pane=get('task-detail')
  let img=thumbImgPool.get(rawUrl)
  if(img && !thumbUsedInRender.has(img) && (!img.isConnected || (pane && pane.contains(img)))) {
    thumbUsedInRender.add(img)
    img.alt=altText
    return img
  }
  img=document.createElement('img')
  img.decoding='async'
  img.loading='lazy'
  img.src=rawUrl
  img.alt=altText
  thumbUsedInRender.add(img)
  if(thumbImgPool.size>=64) {
    const oldest=thumbImgPool.keys().next().value
    const evicted=thumbImgPool.get(oldest)
    thumbImgPool.delete(oldest)
    if(evicted && !evicted.isConnected) {
      evicted.removeAttribute('src')
    }
  }
  thumbImgPool.set(rawUrl,img)
  return img
}

const lightboxDialog=get('lightbox-dialog')
let lbReturnFocusEl=null
let lbLoadSeq=0
let lbDragged=false
let lbBgMode='dark'
let lbBgUserPinned=false
let lbSvgSourceMode=false
let lbSvgLoadSeq=0

function applyLightboxBg(mode) {
  const safe=(mode==='checker' || mode==='light') ? mode : 'dark'
  lbBgMode=safe
  const stage=get('lb-stage')
  if(stage) {
    stage.classList.toggle('bg-dark',safe==='dark')
    stage.classList.toggle('bg-checker',safe==='checker')
    stage.classList.toggle('bg-light',safe==='light')
  }
  const group=get('lb-bg-group')
  if(group) {
    for(const btn of group.querySelectorAll('button[data-lb-bg]')) {
      btn.setAttribute('aria-pressed',String(btn.dataset.lbBg===safe))
    }
  }
}

function setLightboxSvgSourceMode(enabled) {
  const cur=lightboxState.items[lightboxState.index]
  const isSvg=Boolean(cur && isSvgArtifact(cur.artifact))
  const next=Boolean(enabled && isSvg)
  lbSvgSourceMode=next
  const wrap=get('lb-img-wrap'), srcEl=get('lb-svg-source'), toggleBtn=get('lb-svg-toggle'), statusEl=get('lb-status')
  if(toggleBtn) {
    toggleBtn.hidden=!isSvg
    toggleBtn.textContent=next ? '图形' : '源码'
    toggleBtn.setAttribute('aria-pressed',String(next))
    toggleBtn.classList.toggle('primary',next)
  }
  if(wrap) wrap.hidden=next
  if(srcEl) srcEl.hidden=!next
  if(next) {
    resetLightboxZoom()
    if(statusEl) statusEl.hidden=true
    if(srcEl) {
      const seq=++lbSvgLoadSeq
      srcEl.textContent='正在读取 SVG XML 源码…'
      void api(`${taskApiPrefix()}/${encodeURIComponent(cur.sourceTaskId)}/artifact?name=${encodeURIComponent(cur.artifact)}`)
        .then(res=>{
          if(seq!==lbSvgLoadSeq || !lbSvgSourceMode) return
          if(!res || res.binary) {
            srcEl.textContent='无法以 UTF-8 文本形式解析该 SVG 文件，请点击「原图」下载查看。'
            return
          }
          srcEl.textContent=(res.preview || '(空 SVG 文件)')+(res.truncated ? '\n\n/* 仅展示前 64 KiB，完整源码请下载原文件 */' : '')
        })
        .catch(err=>{
          if(seq!==lbSvgLoadSeq || !lbSvgSourceMode) return
          srcEl.textContent=`读取 SVG 源码失败：${err?.message || '未知错误'}`
        })
    }
  }
}

function isLightboxItemSelectable(cur=lightboxState.items[lightboxState.index]) {
  return Boolean(lightboxState.canExec && cur && !cur.plainAsset && !String(cur.artifact || '').startsWith('inputs/'))
}

function syncLightboxSelectBtn() {
  const btn=get('lb-select-btn')
  if(!btn) return
  const cur=lightboxState.items[lightboxState.index]
  const selectable=isLightboxItemSelectable(cur)
  btn.hidden=!selectable
  if(!selectable) return
  const key=mediaSelectionKey(cur.sourceTaskId,cur.artifact)
  const on=selectedMediaKeys.has(key)
  btn.textContent=on ? '☑ 已选定稿' : '☐ 选片定稿'
  btn.classList.toggle('primary',on)
  btn.classList.toggle('outline',!on)
  btn.classList.add('lb-float-btn')
}

function getEvalForMedia(sourceTaskId,artifact) {
  const cur=detailCache.task
  if(!cur || !sourceTaskId || !artifact) return null
  if(cur.id===sourceTaskId && Array.isArray(cur.media_evaluations)) {
    const hit=cur.media_evaluations.find(e=>e.artifact===artifact)
    if(hit) return hit
  }
  for(const c of (cur.children || [])) {
    if(c.id===sourceTaskId && Array.isArray(c.media_evaluations)) {
      const hit=c.media_evaluations.find(e=>e.artifact===artifact)
      if(hit) return hit
    }
  }
  return null
}

function formatImageEvalDisplay(ev) {
  if(!ev) {
    return {
      toneCls:'img-eval-pending',
      scoreText:'待评图',
      reasonText:'负责人待评估打分',
      fullTitle:'负责人尚未对此图片进行人物一致性与异常项打分'
    }
  }
  const leadName=agentLabel(ev.evaluator_lead || 'whale')
  if(ev.score===0 || ev.has_anomaly || ev.face_consistent===false) {
    const anom=(Array.isArray(ev.anomalies) && ev.anomalies.length)
      ? ev.anomalies.join('、')
      : (ev.summary || '检出人物面部/肢体异常')
    return {
      toneCls:'img-eval-zero',
      scoreText:'0分',
      reasonText:anom,
      fullTitle:`负责人 ${leadName} 评 0 分（检出异常一票否决）：${anom} · 构图 ${ev.composition_score ?? '-'} / 光线 ${ev.lighting_score ?? '-'}`
    }
  }
  const s=Number(ev.score) || 0
  const toneCls=s>=85 ? 'img-eval-high' : s>=70 ? 'img-eval-good' : 'img-eval-low'
  const reasonText=ev.summary || (ev.has_person ? '脸一致·五官手脚正常' : '构图光线正常')
  return {
    toneCls,
    scoreText:`${s}分`,
    reasonText,
    fullTitle:`负责人 ${leadName} 评 ${s} 分：${reasonText}（构图 ${ev.composition_score ?? '-'} / 光线 ${ev.lighting_score ?? '-'}）`
  }
}

function renderLightboxFrame({bustCache=false}={}) {
  const {items,index}=lightboxState
  if(!items.length) return
  const cur=items[index]
  const isSvg=isSvgArtifact(cur.artifact)
  const isTranscode=isPreviewTranscodeImageArtifact(cur.artifact)
  const fmtBadge=imageFormatBadge(cur.artifact)
  const counterEl=get('lb-counter'), fmtEl=get('lb-fmt-badge'), titleEl=get('lb-title'), imgEl=get('lb-img'), rawEl=get('lb-raw-link'), evalEl=get('lb-eval-badge')
  const prevBtn=get('lb-prev'), nextBtn=get('lb-next')
  const wrap=get('lb-img-wrap'), statusEl=get('lb-status'), statusText=get('lb-status-text'), retryBtn=get('lb-retry')
  if(!lbBgUserPinned) applyLightboxBg(isSvg ? 'checker' : 'dark')
  setLightboxSvgSourceMode(false)
  if(counterEl) counterEl.textContent=`${index+1} / ${items.length}`
  if(fmtEl) {
    fmtEl.hidden=false
    fmtEl.textContent=fmtBadge
    fmtEl.classList.toggle('is-svg',isSvg)
  }
  if(titleEl) titleEl.textContent=cur.label || cur.artifact
  if(evalEl) {
    const isInputOrPlain=Boolean(cur.plainAsset || String(cur.artifact || '').startsWith('inputs/') || !isStrictRasterImageArtifact(cur.artifact))
    if(isInputOrPlain) {
      evalEl.hidden=true
    } else {
      const ev=getEvalForMedia(cur.sourceTaskId,cur.artifact)
      const info=formatImageEvalDisplay(ev)
      evalEl.hidden=false
      evalEl.className=`lb-eval-overlay img-eval-line ${info.toneCls}`
      evalEl.textContent=ev ? info.fullTitle : `${info.scoreText} · ${info.reasonText}`
    }
  }
  if(imgEl) {
    const seq=++lbLoadSeq
    wrap?.classList.add('is-loading')
    imgEl.classList.remove('is-error')
    imgEl.classList.toggle('is-svg',isSvg)
    if(statusEl) {statusEl.hidden=false; statusEl.classList.remove('is-err')}
    if(statusText) statusText.textContent='正在加载图片…'
    if(retryBtn) retryBtn.hidden=true
    const finishOk=()=>{
      if(seq!==lbLoadSeq) return
      wrap?.classList.remove('is-loading')
      imgEl.classList.remove('is-error')
      if(statusEl) statusEl.hidden=true
    }
    const baseDisplayUrl=previewImageUrlFor(cur.rawUrl,cur.artifact)
    let triedThumbFallback=isTranscode || isSvg || /\.(gif|ico)$/i.test(String(cur.artifact || ''))
    const finishErr=()=>{
      if(seq!==lbLoadSeq) return
      if(!triedThumbFallback) {
        triedThumbFallback=true
        const fb=`${cur.rawUrl}${cur.rawUrl.includes('?')?'&':'?'}thumb=1`
        imgEl.src=bustCache ? `${fb}&_r=${Date.now()}` : fb
        return
      }
      wrap?.classList.remove('is-loading')
      imgEl.classList.add('is-error')
      if(statusEl) {statusEl.hidden=false; statusEl.classList.add('is-err')}
      if(statusText) statusText.textContent=isTranscode ? '当前浏览器不支持直接解码该格式，可点击「原图」下载查看' : '图片加载失败'
      if(retryBtn) retryBtn.hidden=false
    }
    imgEl.onload=finishOk
    imgEl.onerror=finishErr
    const targetSrc=bustCache ? `${baseDisplayUrl}${baseDisplayUrl.includes('?')?'&':'?'}_r=${Date.now()}` : baseDisplayUrl
    imgEl.src=targetSrc
    imgEl.alt=cur.label || cur.artifact
    if(imgEl.complete) {
      if(imgEl.naturalWidth>0) finishOk()
      else if(isSvg) {
        if(typeof imgEl.decode==='function') imgEl.decode().then(finishOk,()=>{})
        else finishOk()
      }
    }
  }
  if(rawEl) rawEl.href=cur.rawUrl
  if(prevBtn) prevBtn.disabled=items.length<=1
  if(nextBtn) nextBtn.disabled=items.length<=1
  syncLightboxSelectBtn()
  if(items.length>1) {
    for(const delta of [-1,1]) {
      const neighbor=items[(index+delta+items.length)%items.length]
      if(neighbor?.rawUrl) {const pre=new Image(); pre.src=previewImageUrlFor(neighbor.rawUrl,neighbor.artifact)}
    }
  }
}

function openLightbox(items,startIndex=0,canExec=false,triggerEl=null) {
  if(!lightboxDialog || !Array.isArray(items) || !items.length) return
  lbReturnFocusEl=triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  const safeIdx=Math.max(0,Math.min(items.length-1,Number(startIndex)||0))
  lightboxState={items,index:safeIdx,canExec}
  lbBgUserPinned=false
  resetLightboxZoom()
  lightboxDialog.querySelector('.lb-shell')?.classList.remove('hud-hidden')
  renderLightboxFrame()
  if(!lightboxDialog.open) lightboxDialog.showModal()
}

let lbZoom=1, lbPanX=0, lbPanY=0
function clampLightboxPan() {
  if(lbZoom<=1.02) {lbPanX=0; lbPanY=0; return}
  const stage=get('lb-stage')
  const maxX=Math.max(120,((stage?.clientWidth || window.innerWidth)*(lbZoom-1))*0.55)
  const maxY=Math.max(120,((stage?.clientHeight || window.innerHeight)*(lbZoom-1))*0.55)
  lbPanX=Math.max(-maxX,Math.min(maxX,lbPanX))
  lbPanY=Math.max(-maxY,Math.min(maxY,lbPanY))
}
function applyLightboxTransform() {
  const wrap=get('lb-img-wrap'), stage=get('lb-stage'), zoomPill=get('lb-zoom-pill')
  const zoomed=lbZoom>1.02
  if(stage) stage.classList.toggle('zoomed',zoomed)
  if(zoomPill) {
    zoomPill.hidden=!zoomed
    if(zoomed) zoomPill.textContent=`${Math.round(lbZoom*100)}% · 还原`
  }
  if(!wrap) return
  if(lbZoom<=1.01 && lbPanX===0 && lbPanY===0) wrap.style.transform=''
  else wrap.style.transform=`translate3d(${lbPanX}px,${lbPanY}px,0) scale(${lbZoom})`
}
function setLightboxZoom(nextZoom) {
  lbZoom=Math.max(1,Math.min(4,nextZoom))
  clampLightboxPan()
  applyLightboxTransform()
}
function resetLightboxZoom() {
  lbZoom=1; lbPanX=0; lbPanY=0
  applyLightboxTransform()
}

function stepLightbox(delta) {
  const len=lightboxState.items.length
  if(len<=1) return
  resetLightboxZoom()
  lightboxState.index=(lightboxState.index+delta+len)%len
  renderLightboxFrame()
}

function toggleLightboxSelection() {
  const cur=lightboxState.items[lightboxState.index]
  if(!isLightboxItemSelectable(cur)) return
  const key=mediaSelectionKey(cur.sourceTaskId,cur.artifact)
  if(selectedMediaKeys.has(key)) selectedMediaKeys.delete(key)
  else selectedMediaKeys.add(key)
  syncMediaSelectionDom()
}

get('lb-prev')?.addEventListener('click',()=>stepLightbox(-1))
get('lb-next')?.addEventListener('click',()=>stepLightbox(1))
get('lb-close')?.addEventListener('click',()=>{resetLightboxZoom(); lightboxDialog?.close()})
get('lb-zoom-pill')?.addEventListener('click',resetLightboxZoom)
get('lb-retry')?.addEventListener('click',()=>renderLightboxFrame({bustCache:true}))
get('lb-select-btn')?.addEventListener('click',toggleLightboxSelection)
get('lb-bg-group')?.addEventListener('click',e=>{
  const btn=e.target?.closest?.('button[data-lb-bg]')
  if(!btn) return
  e.stopPropagation()
  lbBgUserPinned=true
  applyLightboxBg(btn.dataset.lbBg)
})
get('lb-svg-toggle')?.addEventListener('click',e=>{
  e.stopPropagation()
  setLightboxSvgSourceMode(!lbSvgSourceMode)
})
// U10: always clear zoom/pan and restore focus to the thumbnail regardless of how the dialog closed (Esc / button / backdrop)
lightboxDialog?.addEventListener('close',()=>{
  if(lightboxDialog.open) return
  setLightboxSvgSourceMode(false)
  resetLightboxZoom()
  get('lb-stage')?.classList.remove('panning')
  const ret=lbReturnFocusEl
  lbReturnFocusEl=null
  if(ret?.isConnected) ret.focus({preventScroll:true})
})
lightboxDialog?.addEventListener('click',e=>{
  if(lbDragged) {lbDragged=false; return}
  if(e.target?.closest?.('#lb-svg-source,.lb-topbar,.lb-foot')) return
  if(e.target?.id==='lb-img') {
    lightboxDialog.querySelector('.lb-shell')?.classList.toggle('hud-hidden')
    return
  }
  if(e.target===lightboxDialog || (lbZoom<=1.02 && (e.target.id==='lb-stage' || e.target.id==='lb-img-wrap'))) {
    lightboxDialog.close()
  }
})
document.addEventListener('keydown',e=>{
  if(!lightboxDialog?.open) return
  if(e.key==='ArrowLeft') {e.preventDefault(); stepLightbox(-1)}
  else if(e.key==='ArrowRight') {e.preventDefault(); stepLightbox(1)}
  else if(e.key==='+' || e.key==='=') {e.preventDefault(); setLightboxZoom(lbZoom*1.25)}
  else if(e.key==='-' || e.key==='_') {e.preventDefault(); setLightboxZoom(lbZoom/1.25)}
  else if(e.key==='0') {e.preventDefault(); resetLightboxZoom()}
  else if(e.key===' ') {
    if(!isLightboxItemSelectable()) return
    const active=document.activeElement
    if(active?.matches?.('button,a,input,select,textarea') && active.id!=='lb-select-btn') return
    e.preventDefault()
    toggleLightboxSelection()
  }
})
;(function bindLightboxTouchAndPinch() {
  const stage=get('lb-stage'), wrap=get('lb-img-wrap')
  if(!stage || !wrap) return
  let startX=0, startY=0, basePanX=0, basePanY=0, lastDx=0
  let trackingSingle=false, swiping=false, pinching=false, mousePanning=false
  let pinchStartDist=0, pinchStartZoom=1
  let lastTapAt=0

  const touchDist=touches=>Math.hypot(touches[0].clientX-touches[1].clientX,touches[0].clientY-touches[1].clientY)

  stage.addEventListener('dblclick',e=>{
    if(lbSvgSourceMode || e.target.closest('button,a,#lb-svg-source')) return
    e.preventDefault()
    if(lbZoom>1.05) resetLightboxZoom()
    else setLightboxZoom(2.4)
  })

  // U10: desktop wheel zoom + mouse drag-to-pan when zoomed
  stage.addEventListener('wheel',e=>{
    if(!lightboxDialog?.open || lbSvgSourceMode) return
    e.preventDefault()
    const factor=e.deltaY<0 ? 1.18 : 1/1.18
    setLightboxZoom(lbZoom*factor)
  },{passive:false})

  stage.addEventListener('mousedown',e=>{
    if(lbSvgSourceMode || e.button!==0 || lbZoom<=1.02 || e.target.closest('button,a,#lb-svg-source')) return
    e.preventDefault()
    mousePanning=true; lbDragged=false
    startX=e.clientX; startY=e.clientY
    basePanX=lbPanX; basePanY=lbPanY
    wrap.classList.add('dragging')
    stage.classList.add('panning')
  })
  window.addEventListener('mousemove',e=>{
    if(!mousePanning) return
    const dx=e.clientX-startX, dy=e.clientY-startY
    if(Math.abs(dx)>4 || Math.abs(dy)>4) lbDragged=true
    lbPanX=basePanX+dx; lbPanY=basePanY+dy
    clampLightboxPan()
    applyLightboxTransform()
  })
  window.addEventListener('mouseup',()=>{
    if(!mousePanning) return
    mousePanning=false
    wrap.classList.remove('dragging')
    stage.classList.remove('panning')
  })

  stage.addEventListener('touchstart',e=>{
    if(lbSvgSourceMode) return
    if(e.touches.length===2) {
      pinching=true; trackingSingle=false; swiping=false
      pinchStartDist=Math.max(10,touchDist(e.touches))
      pinchStartZoom=lbZoom
      wrap.classList.add('dragging')
      return
    }
    if(e.touches.length===1) {
      const nowTap=Date.now()
      if(nowTap-lastTapAt<280) {
        lastTapAt=0
        if(lbZoom>1.05) resetLightboxZoom()
        else setLightboxZoom(2.4)
        return
      }
      lastTapAt=nowTap
      startX=e.touches[0].clientX
      startY=e.touches[0].clientY
      basePanX=lbPanX; basePanY=lbPanY
      lastDx=0; trackingSingle=true; swiping=false
      wrap.classList.add('dragging')
    }
  },{passive:true})

  stage.addEventListener('touchmove',e=>{
    if(pinching && e.touches.length===2) {
      const ratio=touchDist(e.touches)/pinchStartDist
      setLightboxZoom(pinchStartZoom*ratio)
      return
    }
    if(!trackingSingle || e.touches.length!==1) return
    const dx=e.touches[0].clientX-startX
    const dy=e.touches[0].clientY-startY
    if(lbZoom>1.02) {
      lbPanX=basePanX+dx; lbPanY=basePanY+dy
      clampLightboxPan()
      applyLightboxTransform()
      return
    }
    if(!swiping && Math.abs(dx)>10 && Math.abs(dx)>Math.abs(dy)*1.15) swiping=true
    if(swiping) {
      lastDx=dx
      wrap.style.transform=`translateX(${Math.max(-140,Math.min(140,dx*0.48))}px)`
    }
  },{passive:true})

  const finishTouch=e=>{
    if(e.touches && e.touches.length>0) return
    wrap.classList.remove('dragging')
    if(pinching) {
      pinching=false
      if(lbZoom<=1.03) resetLightboxZoom()
      return
    }
    if(trackingSingle) {
      trackingSingle=false
      if(lbZoom<=1.02) {
        wrap.style.transform=''
        if(swiping && Math.abs(lastDx)>=40) {
          stepLightbox(lastDx<0 ? 1 : -1)
        }
      }
      swiping=false; lastDx=0
    }
  }
  stage.addEventListener('touchend',finishTouch,{passive:true})
  stage.addEventListener('touchcancel',finishTouch,{passive:true})
})()

function summarizeArchiveRecords(records=[]) {
  if(!Array.isArray(records) || !records.length) return ''
  const byCat=new Map()
  const byModel=new Map()
  for(const r of records) {
    const c=r.category || '工作'
    byCat.set(c,(byCat.get(c)||0)+1)
    const m=r.model_tag || '默认模型'
    byModel.set(m,(byModel.get(m)||0)+1)
  }
  const catStr=[...byCat.entries()].map(([c,n])=>`${c} ${n} 张`).join(' / ')
  const modStr=[...byModel.entries()].map(([m,n])=>`${m} × ${n}`).join('、')
  return `${catStr}${modStr ? `（${modStr}）` : ''}`
}

function syncMediaSelectionDom() {
  const pane=get('task-detail')
  if(pane) {
    for(const cb of pane.querySelectorAll('.media-select-cb')) {
      const on=selectedMediaKeys.has(cb.value)
      cb.checked=on
      cb.closest('.img-thumb-card, .lvp-card')?.classList.toggle('selected',on)
    }
    const countSpan=pane.querySelector('[data-media-count]')
    const unit=countSpan?.dataset.mediaUnit || '张'
    if(countSpan) {
      const total=Number(countSpan.dataset.mediaTotal || '0')
      countSpan.textContent=total>0 && selectedMediaKeys.size===0
        ? `已选 0 / ${total} ${unit} · 请先勾选`
        : `已选 ${selectedMediaKeys.size} / ${total} ${unit}`
    }
    const clrBtn=pane.querySelector('[data-media-clear]')
    if(clrBtn) clrBtn.disabled=selectedMediaKeys.size===0
    const archBtn=pane.querySelector('[data-media-archive]')
    if(archBtn && !inflightActions.has(archBtn.dataset.actionKey || '')) {
      const none=selectedMediaKeys.size===0 || Number(archBtn.dataset.mediaTotal || '0')===0
      archBtn.disabled=none
      archBtn.title=none ? `请先勾选至少一${unit}候选媒体` : `将已勾选的候选媒体定稿归档`
    }
    for(const b of pane.querySelectorAll('.media-cat-btn')) {
      b.setAttribute('aria-pressed',String(b.dataset.category===mediaArchiveCategory))
    }
    for(const revBtn of pane.querySelectorAll('[data-review-archive-btn]')) {
      const unit=pane.querySelector('[data-media-count]')?.dataset.mediaUnit || '张'
      revBtn.textContent=selectedMediaKeys.size>0
        ? `:check: 定稿选中 (${selectedMediaKeys.size} ${unit}) 并验收通过`
        : '✓ 验收通过'
    }
  }
  if(lightboxDialog?.open) syncLightboxSelectBtn()
}

let activePlayingVideo=null
const videoViewportObserver=typeof IntersectionObserver!=='undefined'
  ? new IntersectionObserver(entries=>{
      for(const ent of entries) {
        if(!ent.isIntersecting && ent.target instanceof HTMLVideoElement && !ent.target.paused) {
          ent.target.pause()
        }
      }
    },{threshold:0.15})
  : null

document.addEventListener('visibilitychange',()=>{
  if(document.hidden && activePlayingVideo && !activePlayingVideo.paused) {
    activePlayingVideo.pause()
  }
})

function formatVideoClock(sec) {
  if(!Number.isFinite(sec) || sec<0) return '00:00'
  const total=Math.floor(sec)
  const m=Math.floor(total/60), s=total%60
  return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`
}

function makeOrientationSvg(toLandscape) {
  const ns='http://www.w3.org/2000/svg'
  const svg=document.createElementNS(ns,'svg')
  svg.setAttribute('viewBox','0 0 20 20')
  svg.setAttribute('width','16')
  svg.setAttribute('height','16')
  svg.setAttribute('fill','none')
  svg.setAttribute('stroke','currentColor')
  svg.setAttribute('stroke-width','1.7')
  svg.setAttribute('stroke-linecap','round')
  svg.setAttribute('stroke-linejoin','round')
  const rect=document.createElementNS(ns,'rect')
  const path=document.createElementNS(ns,'path')
  if(toLandscape) {
    rect.setAttribute('x','2.5'); rect.setAttribute('y','5.5')
    rect.setAttribute('width','15'); rect.setAttribute('height','9.5'); rect.setAttribute('rx','2')
    path.setAttribute('d','M7 3h6M11 1.4L13.2 3 11 4.6')
  } else {
    rect.setAttribute('x','5.5'); rect.setAttribute('y','2.5')
    rect.setAttribute('width','9.5'); rect.setAttribute('height','15'); rect.setAttribute('rx','2')
    path.setAttribute('d','M3 13V7M1.4 9L3 6.8 4.6 9')
  }
  svg.append(rect,path)
  return svg
}

function createLightweightVideoPlayer({sourceTaskId,artifact,rawUrl,caption,selectable=false}) {
  const key=mediaSelectionKey(sourceTaskId,artifact)
  const isSelected=selectable && selectedMediaKeys.has(key)
  const card=make('div',null,'lvp-card'+(isSelected?' selected':''))
  const stage=make('div',null,'lvp-stage')

  const video=document.createElement('video')
  video.className='lvp-video'
  video.preload='metadata'
  video.playsInline=true
  video.setAttribute('playsinline','')
  video.setAttribute('webkit-playsinline','')
  video.loop=true
  video.src=rawUrl
  if(videoViewportObserver) videoViewportObserver.observe(video)

  const topMeta=make('div',null,'lvp-top-meta')
  const capBadge=make('span',caption || artifact.split('/').pop() || artifact,'lvp-badge mono')
  const topRight=make('div',null,'lvp-top-actions')
  const resBadge=make('span','','lvp-badge mono')
  resBadge.hidden=true
  const exitFsBtn=make('button','✕ 退出全屏','lvp-fs-close')
  exitFsBtn.type='button'
  exitFsBtn.hidden=true
  const topToPortraitBtn=make('button',null,'lvp-orient-btn lvp-top-orient')
  topToPortraitBtn.type='button'
  topToPortraitBtn.title='切换回竖屏'
  topToPortraitBtn.setAttribute('aria-label','切换回竖屏')
  topToPortraitBtn.append(makeOrientationSvg(false))
  topToPortraitBtn.hidden=true
  topRight.append(resBadge,exitFsBtn,topToPortraitBtn)
  topMeta.append(capBadge,topRight)

  const centerBtn=make('button','▶','lvp-center-play')
  centerBtn.type='button'
  centerBtn.setAttribute('aria-label','播放或暂停视频')

  const statusPill=make('div','','lvp-status-pill mono')
  statusPill.hidden=true

  stage.append(video,topMeta,centerBtn,statusPill)

  // Interactive progress / scrub bar
  const scrub=make('div',null,'lvp-scrub')
  scrub.setAttribute('role','slider')
  scrub.setAttribute('aria-label','视频播放进度')
  const scrubTrack=make('div',null,'lvp-scrub-track')
  const scrubBuf=make('div',null,'lvp-scrub-buf')
  const scrubFill=make('div',null,'lvp-scrub-fill')
  scrubTrack.append(scrubBuf,scrubFill)
  scrub.append(scrubTrack)

  // Compact control bar (PC + Mobile friendly)
  const controls=make('div',null,'lvp-controls')
  const playBtn=make('button','▶','lvp-btn lvp-play-btn'); playBtn.type='button'; playBtn.title='播放/暂停'
  const timeEl=make('span','00:00 / 00:00','lvp-time mono')
  const spacer=make('span',null,'lvp-spacer')

  const speeds=[1,1.5,2,0.75]
  let speedIdx=0
  const speedBtn=make('button','1x','lvp-btn mono'); speedBtn.type='button'; speedBtn.title='切换播放倍速'
  speedBtn.addEventListener('click',()=>{
    speedIdx=(speedIdx+1)%speeds.length
    video.playbackRate=speeds[speedIdx]
    speedBtn.textContent=`${speeds[speedIdx]}x`
  })

  const loopBtn=make('button',':repeat:','lvp-btn'); loopBtn.type='button'; loopBtn.title='循环播放开关'
  loopBtn.setAttribute('aria-pressed','true')
  loopBtn.addEventListener('click',()=>{
    video.loop=!video.loop
    loopBtn.setAttribute('aria-pressed',String(video.loop))
  })

  const muteBtn=make('button',':volume:','lvp-btn'); muteBtn.type='button'; muteBtn.title='静音开关'
  muteBtn.addEventListener('click',()=>{
    video.muted=!video.muted
    setIconText(muteBtn,video.muted?':mute:':':volume:')
  })

  let pipBtn=null
  if(document.pictureInPictureEnabled) {
    pipBtn=make('button','⧉','lvp-btn'); pipBtn.type='button'; pipBtn.title='画中画播放'
    pipBtn.addEventListener('click',async()=>{
      try {
        if(document.pictureInPictureElement===video) await document.exitPictureInPicture()
        else await video.requestPictureInPicture()
      } catch {}
    })
  }

  let fsActive=false
  let fsLandscape=false
  const bottomToLandBtn=make('button',null,'lvp-orient-btn lvp-bot-orient')
  bottomToLandBtn.type='button'
  bottomToLandBtn.title='横屏播放'
  bottomToLandBtn.setAttribute('aria-label','切换横屏播放')
  bottomToLandBtn.append(makeOrientationSvg(true))
  bottomToLandBtn.hidden=true

  const syncFullscreenDom=()=>{
    card.classList.toggle('is-fullscreen',fsActive)
    card.classList.toggle('is-landscape',fsActive && fsLandscape)
    fsBtn.hidden=fsActive
    // Portrait initial fullscreen: top-right shows "✕ 退出全屏", bottom-right shows landscape icon;
    // Landscape fullscreen: remove top-right "✕ 退出全屏", replace with portrait icon!
    exitFsBtn.hidden=!fsActive || fsLandscape
    topToPortraitBtn.hidden=!(fsActive && fsLandscape)
    bottomToLandBtn.hidden=!(fsActive && !fsLandscape)
    resBadge.hidden=fsActive || !(video.videoWidth && video.videoHeight)
  }

  const setLandscapeMode=async nextLand=>{
    fsLandscape=Boolean(nextLand)
    try {
      if(fsLandscape) await screen.orientation?.lock?.('landscape')
      else await screen.orientation?.lock?.('portrait')
    } catch {}
    syncFullscreenDom()
  }

  const enterWebFullscreen=async()=>{
    fsActive=true
    fsLandscape=false
    syncFullscreenDom()
    try {
      if(card.requestFullscreen && !document.fullscreenElement) await card.requestFullscreen()
    } catch {}
  }

  const exitWebFullscreen=async()=>{
    fsActive=false
    fsLandscape=false
    try {screen.orientation?.unlock?.()} catch {}
    syncFullscreenDom()
    try {
      if(document.fullscreenElement===card) await document.exitFullscreen()
    } catch {}
  }

  document.addEventListener('fullscreenchange',()=>{
    if(!document.fullscreenElement && fsActive && card.requestFullscreen) {
      fsActive=false
      fsLandscape=false
      syncFullscreenDom()
    }
  })

  const fsBtn=make('button','⛶','lvp-btn'); fsBtn.type='button'; fsBtn.title='全屏播放'
  fsBtn.addEventListener('click',()=>{void enterWebFullscreen()})
  exitFsBtn.addEventListener('click',e=>{e.stopPropagation(); void exitWebFullscreen()})
  bottomToLandBtn.addEventListener('click',e=>{e.stopPropagation(); void setLandscapeMode(true)})
  topToPortraitBtn.addEventListener('click',e=>{e.stopPropagation(); void setLandscapeMode(false)})

  const dlLink=make('a',':download:','lvp-btn')
  dlLink.href=rawUrl
  dlLink.download=artifact.split('/').pop() || 'video.mp4'
  dlLink.title='下载原视频'

  controls.append(playBtn,timeEl,spacer,speedBtn,loopBtn,muteBtn)
  if(pipBtn) controls.append(pipBtn)
  controls.append(fsBtn,dlLink,bottomToLandBtn)

  const togglePlay=()=>{
    if(!video.isConnected) return
    if(video.paused || video.ended) {
      video.play().catch(err=>{
        if(err?.name!=='AbortError') {
          statusPill.hidden=false
          statusPill.textContent='无法直接播放，可点击右下角下载按钮查看'
        }
      })
    } else {
      video.pause()
    }
  }
  centerBtn.addEventListener('click',e=>{e.stopPropagation(); togglePlay()})
  playBtn.addEventListener('click',togglePlay)
  video.addEventListener('click',togglePlay)

  const syncUi=()=>{
    const dur=Number.isFinite(video.duration) && video.duration>0 ? video.duration : 0
    const cur=Number.isFinite(video.currentTime) ? video.currentTime : 0
    const pct=dur>0 ? Math.min(100,Math.max(0,(cur/dur)*100)) : 0
    scrubFill.style.width=`${pct}%`
    timeEl.textContent=`${formatVideoClock(cur)} / ${formatVideoClock(dur)}`
    if(dur>0 && video.buffered.length>0) {
      const bufEnd=video.buffered.end(video.buffered.length-1)
      scrubBuf.style.width=`${Math.min(100,Math.max(0,(bufEnd/dur)*100))}%`
    }
    const playing=!video.paused && !video.ended
    playBtn.textContent=playing ? '⏸' : '▶'
    card.classList.toggle('is-playing',playing)
  }

  video.addEventListener('loadedmetadata',()=>{
    if(video.videoWidth && video.videoHeight) {
      resBadge.textContent=`${video.videoWidth}×${video.videoHeight}`
      resBadge.hidden=false
    }
    syncUi()
  })
  video.addEventListener('play',()=>{
    if(activePlayingVideo && activePlayingVideo!==video && !activePlayingVideo.paused) {
      activePlayingVideo.pause()
    }
    activePlayingVideo=video
    statusPill.hidden=true
    syncUi()
  })
  video.addEventListener('pause',syncUi)
  video.addEventListener('ended',syncUi)
  video.addEventListener('timeupdate',syncUi)
  video.addEventListener('progress',syncUi)
  video.addEventListener('waiting',()=>{statusPill.textContent='缓冲中…'; statusPill.hidden=false})
  video.addEventListener('playing',()=>{statusPill.hidden=true; syncUi()})
  video.addEventListener('error',()=>{statusPill.textContent='视频流加载失败，可点击下载按钮获取'; statusPill.hidden=false})

  let scrubbing=false
  const seekAtClientX=clientX=>{
    const dur=video.duration
    if(!Number.isFinite(dur) || dur<=0) return
    const rect=scrub.getBoundingClientRect()
    if(rect.width<=0) return
    const ratio=Math.max(0,Math.min(1,(clientX-rect.left)/rect.width))
    video.currentTime=ratio*dur
    syncUi()
  }
  scrub.addEventListener('pointerdown',e=>{
    scrubbing=true
    scrub.setPointerCapture?.(e.pointerId)
    seekAtClientX(e.clientX)
  })
  scrub.addEventListener('pointermove',e=>{if(scrubbing) seekAtClientX(e.clientX)})
  const stopScrub=()=>{scrubbing=false}
  scrub.addEventListener('pointerup',stopScrub)
  scrub.addEventListener('pointercancel',stopScrub)

  card.append(stage,scrub,controls)

  if(selectable) {
    const foot=make('div',null,'img-thumb-foot lvp-foot')
    const lbl=make('label',null,'media-select-label')
    const cb=document.createElement('input')
    cb.type='checkbox'
    cb.className='media-select-cb'
    cb.checked=isSelected
    cb.value=key
    cb.addEventListener('change',()=>{
      if(cb.checked) selectedMediaKeys.add(key)
      else selectedMediaKeys.delete(key)
      syncMediaSelectionDom()
    })
    const shortCap=String(caption || artifact).split('·')[0].trim() || ''
    lbl.append(cb,document.createTextNode(`${shortCap.startsWith('#') ? shortCap+' · ' : ''}选入定稿`))
    foot.append(lbl,make('span',artifact.split('/').pop() || artifact,'meta mono'))
    card.append(foot)
  }

  return card
}

function makeSelectableThumbCard({sourceTaskId,artifact,rawUrl,caption,canExec,parentTask,lightboxItems=null,lightboxIndex=0}) {
  const key=mediaSelectionKey(sourceTaskId,artifact)
  const isSelected=selectedMediaKeys.has(key)
  const card=make('div',null,'img-thumb-card'+(isSelected?' selected':''))
  const link=make('a',null,'img-thumb-link')
  link.href=rawUrl
  link.title='点击放大预览（支持滚轮/双指缩放、方向键翻页与触屏滑动）'
  const thumbUrl=rawUrl+(rawUrl.includes('?')?'&':'?')+'thumb=1'
  const img=acquireThumbImg(thumbUrl,caption || artifact)
  img.classList.toggle('is-svg',isSvgArtifact(artifact))
  link.append(img)
  link.addEventListener('click',e=>{
    e.preventDefault()
    const items=Array.isArray(lightboxItems) && lightboxItems.length
      ? lightboxItems
      : [{sourceTaskId,artifact,rawUrl,label:caption || artifact}]
    openLightbox(items,lightboxIndex,canExec,link)
  })

  const foot=make('div',null,'img-thumb-foot')
  const lbl=make('label',null,'media-select-label')
  const cb=document.createElement('input')
  cb.type='checkbox'
  cb.className='media-select-cb'
  cb.checked=isSelected
  cb.value=key
  cb.addEventListener('change',()=>{
    if(cb.checked) selectedMediaKeys.add(key)
    else selectedMediaKeys.delete(key)
    syncMediaSelectionDom()
  })
  lbl.append(cb,document.createTextNode('选片'))
  foot.append(lbl)
  if(canExec) {
    const drvBtn=make('button',':repeat: 衍生','btn ghost sm')
    drvBtn.type='button'
    drvBtn.title='以此图衍生新任务'
    drvBtn.addEventListener('click',()=>openDeriveComposer(sourceTaskId,{title:parentTask?.title || '',artifact}))
    foot.append(drvBtn)
  }

  const ev=getEvalForMedia(sourceTaskId,artifact)
  const evInfo=formatImageEvalDisplay(ev)
  const evLine=make('div',null,`img-eval-line ${evInfo.toneCls}`)
  evLine.title=evInfo.fullTitle
  evLine.append(make('span',evInfo.scoreText,'mono'),make('span',evInfo.reasonText,'eval-reason'))

  const shortCap=String(caption || artifact).split('·')[0].trim() || caption || artifact
  lbl.replaceChildren(cb,document.createTextNode(`${shortCap.startsWith('#') ? shortCap+' · ' : ''}选片`))
  card.append(link,evLine,foot)
  return card
}

function renderMediaArchiveToolbar(task,selectableItems,canExec,archives=[],{mediaUnit='张',hideScoreFilter=false}={}) {
  ensureMediaSelectionState(task)
  const validKeys=new Set(selectableItems.map(it=>mediaSelectionKey(it.source_task_id,it.artifact)))
  for(const mName of (task.artifacts || []).filter(isMediaArtifact)) {
    validKeys.add(mediaSelectionKey(task.id,mName))
  }
  for(const k of [...selectedMediaKeys]) {
    if(!validKeys.has(k)) selectedMediaKeys.delete(k)
  }

  const bar=make('div',null,'media-archive-toolbar')
  bar.setAttribute('aria-label','选片归档与无限画布联动')

  const row1=make('div',null,'media-archive-row')
  row1.append(make('span','① 选片定稿','media-step-badge'))
  const countSpan=make('span',selectableItems.length>0 && selectedMediaKeys.size===0 ? `已选 0 / ${selectableItems.length} ${mediaUnit} · 请先勾选` : `已选 ${selectedMediaKeys.size} / ${selectableItems.length} ${mediaUnit}`,'meta mono')
  countSpan.dataset.mediaCount='1'
  countSpan.dataset.mediaTotal=String(selectableItems.length)
  countSpan.dataset.mediaUnit=mediaUnit
  row1.append(countSpan)
  if(selectableItems.length) {
    if(!hideScoreFilter) {
      const highBtn=make('button',':star: 选≥80分','btn ghost sm'); highBtn.type='button'
      highBtn.title='追加勾选无异常且负责人评分 ≥80 分的优片（保留已勾选，跳过 0 分异常图）'
      highBtn.addEventListener('click',()=>{
        // U17: append ≥80-score images onto existing manual picks instead of wiping them
        let matched=0, added=0
        for(const it of selectableItems) {
          const ev=getEvalForMedia(it.source_task_id,it.artifact)
          if(ev && ev.score>=80 && !ev.has_anomaly) {
            matched++
            const k=mediaSelectionKey(it.source_task_id,it.artifact)
            if(!selectedMediaKeys.has(k)) {selectedMediaKeys.add(k); added++}
          }
        }
        syncMediaSelectionDom()
        if(added>0) toast(`已追加勾选 ${added} 张 ≥80 分优片（当前共选 ${selectedMediaKeys.size} 张）`,'ok')
        else if(matched>0) toast(`全部 ${matched} 张 ≥80 分优片均已在勾选列表内`,'info')
        else toast('当前暂无评分 ≥80 分的无异常图片','warn')
      })
      row1.append(highBtn)
    }
    const allBtn=make('button','全选','btn ghost sm'); allBtn.type='button'
    allBtn.addEventListener('click',()=>{
      for(const it of selectableItems) selectedMediaKeys.add(mediaSelectionKey(it.source_task_id,it.artifact))
      syncMediaSelectionDom()
    })
    const clrBtn=make('button','清空','btn ghost sm'); clrBtn.type='button'
    clrBtn.dataset.mediaClear='1'
    clrBtn.disabled=selectedMediaKeys.size===0
    clrBtn.addEventListener('click',()=>{selectedMediaKeys.clear();syncMediaSelectionDom()})
    row1.append(allBtn,clrBtn)
  }

  const catSeg=make('div',null,'seg')
  catSeg.setAttribute('role','group')
  catSeg.setAttribute('aria-label','归档分类')
  for(const cat of ['工作','生活']) {
    const b=make('button',cat,'media-cat-btn'); b.type='button'
    b.dataset.category=cat
    b.setAttribute('aria-pressed',String(mediaArchiveCategory===cat))
    b.addEventListener('click',()=>{mediaArchiveCategory=cat;syncMediaSelectionDom()})
    catSeg.append(b)
  }
  row1.append(make('span','归档目录','meta'),catSeg)

  const sceneInput=make('input',null,'field sm media-scene-input')
  sceneInput.type='text'
  sceneInput.dataset.keep='media-scene'
  sceneInput.placeholder='场景词（默认取任务标题简写）'
  sceneInput.value=mediaArchiveScene
  sceneInput.addEventListener('input',e=>{mediaArchiveScene=e.target.value})
  row1.append(sceneInput)
  bar.append(row1)

  const runSelectedArchive=async()=>{
    const selections=[...selectedMediaKeys].map(parseMediaSelectionKey).filter(Boolean)
    if(!selections.length) return null
    const res=await api(`/tasks/${task.id}/archive-media`,{
      method:'POST',
      body:{
        selections,
        category:mediaArchiveCategory,
        scene:mediaArchiveScene.trim() || task.title
      }
    })
    const items=res.archived || res.items || []
    const cnt=res.count ?? items.length
    const skipCnt=res.skipped_count || (res.skipped?.length ?? 0)
    const cat=res.category || mediaArchiveCategory
    const summary=summarizeArchiveRecords(items) || `${cat} ${cnt} 项`
    mediaArchiveError=false
    if(cnt===0 && skipCnt>0) {
      mediaArchiveFeedback=`✓ ${res.message || `所选 ${skipCnt} 项内容已归档过（MD5 相同），已跳过`}`
      toast(`已跳过重复归档 ${skipCnt} 项`,'info')
    } else {
      const skipTail=skipCnt>0 ? `（另跳过已归档重复 ${skipCnt} 项）` : ''
      mediaArchiveFeedback=`✓ 本次已定稿归档 ${cnt} 项至${summary}${skipTail}`
      toast(`已定稿归档 ${cnt} 项（${summary}）${skipTail}`,'ok')
    }
    selectedMediaKeys.clear()
    return res
  }

  const row2=make('div',null,'media-archive-row')
  if(canExec) {
    const archiveBtn=make('button',':package: 归档选中定稿','btn primary sm media-archive-btn')
    archiveBtn.type='button'
    // U17: disable archive button until at least one candidate image is picked
    const nonePicked=selectableItems.length===0 || selectedMediaKeys.size===0
    archiveBtn.disabled=nonePicked
    archiveBtn.title=nonePicked ? '请先勾选至少一张候选图片' : '将已勾选的候选图片定稿归档'
    archiveBtn.dataset.mediaArchive='1'
    archiveBtn.dataset.mediaTotal=String(selectableItems.length)
    archiveBtn.dataset.actionKey=`${task.id}:archive`
    archiveBtn.addEventListener('click',()=>{
      if(!selectedMediaKeys.size) {
        mediaArchiveError=true
        mediaArchiveFeedback='请先勾选至少一张候选图片（或在放大预览中按空格选片）后再执行定稿'
        renderDetailPane()
        return
      }
      void runAction(archiveBtn,async()=>{
        await runSelectedArchive()
        await loadTaskDetail(task.id,false)
      },{key:`${task.id}:archive`,onError:err=>{
        mediaArchiveError=true
        mediaArchiveFeedback=err.message || '归档失败'
        renderDetailPane()
      }})
    })
    row2.append(archiveBtn)
  }

  const canvasBtn=make('button',':image: 打开无限画布联动','btn outline sm media-canvas-btn')
  canvasBtn.type='button'
  canvasBtn.addEventListener('click',async()=>{
    busy(canvasBtn,true)
    mediaArchiveError=false
    try {
      const handoff=await api(`${taskApiPrefix()}/${task.id}/canvas-handoff`)
      const summaryJson=JSON.stringify(handoff,null,2)
      let copied=false
      if(navigator.clipboard?.writeText) {
        try {await navigator.clipboard.writeText(summaryJson); copied=true} catch {}
      }
      const launchUrl=handoff.launch_url || `${handoff.canvas_url || 'http://127.0.0.1:3000'}/?source=agent-console&task=${encodeURIComponent(task.id)}`
      let parsedLaunch=null
      try {parsedLaunch=new URL(launchUrl,window.location.origin)} catch {}
      if(!parsedLaunch || (parsedLaunch.protocol!=='http:' && parsedLaunch.protocol!=='https:')) {
        throw new Error('无限画布跳转地址协议无效')
      }
      const win=handoff.canvas_url
        ? window.open(parsedLaunch.toString(),'_blank')
        : window.open(parsedLaunch.toString(),'_blank','noopener,noreferrer')
      if(win && handoff.canvas_url) {
        try {
          const targetOrigin=new URL(handoff.canvas_url).origin
          try {win.opener=null} catch {}
          setTimeout(()=>{try{win.postMessage({type:'agent-console:canvas-handoff',payload:handoff},targetOrigin)}catch{}},600)
        } catch {}
      }
      mediaArchiveFeedback=`${copied?'已复制联动摘要并':'已'}打开无限画布（共 ${handoff.images?.length || 0} 张产出）`
      toast(`已联动无限画布（${handoff.images?.length || 0} 张产出）`,'ok')
      renderDetailPane()
    } catch(err) {
      mediaArchiveError=true
      mediaArchiveFeedback=err.message || '获取无限画布联动包失败'
      renderDetailPane()
    } finally {busy(canvasBtn,false)}
  })
  row2.append(canvasBtn)

  if(canExec) {
    const evalBtn=make('button',':search: 负责人评估打分','btn outline sm media-eval-btn')
    evalBtn.type='button'
    evalBtn.title='由负责人核验人物脸是否一致、关节/手脚/五官是否异常并按构图光线打分（异常项0分）'
    evalBtn.dataset.actionKey=`${task.id}:evaluate`
    evalBtn.addEventListener('click',()=>void runAction(evalBtn,async()=>{
      await api(`/tasks/${task.id}/evaluate-media`,{method:'POST',body:{force:true}})
      mediaArchiveError=false
      mediaArchiveFeedback='✓ 负责人已完成全部图片人物一致性与五官/手脚异常项评估打分'
      await loadTaskDetail(task.id,false)
    },{key:`${task.id}:evaluate`,onError:err=>{
      mediaArchiveError=true
      mediaArchiveFeedback=err.message || '负责人评估打分失败'
      renderDetailPane()
    }}))
    row2.append(evalBtn)

    const deriveBtn=make('button',':repeat: 以此任务继续衍生','btn outline sm media-derive-btn')
    deriveBtn.type='button'
    deriveBtn.addEventListener('click',()=>openDeriveComposer(task.id,{title:task.title}))
    row2.append(deriveBtn)
  }
  bar.append(row2)

  if(mediaArchiveFeedback) {
    bar.append(make('div',mediaArchiveFeedback,'media-archive-feedback'+(mediaArchiveError?' err':'')))
  }

  if(Array.isArray(archives) && archives.length) {
    const summaryWrap=make('div',null,'media-archived-summary')
    const sumLeft=make('div',null,'tags')
    sumLeft.append(
      tag(`累计定稿 ${archives.length} 张`,'ok'),
      make('span',summarizeArchiveRecords(archives),'mono'),
      make('span',`最近 ${localTime(archives[0]?.created_at)}`,'meta mono')
    )
    summaryWrap.append(sumLeft)
    const details=document.createElement('details')
    details.className='media-archived-details'
    details.dataset.keep='archived-details'
    const sumEl=make('summary',`展开查看归档文件名明细 (${archives.length})`)
    details.append(sumEl)
    const archList=make('div',null,'media-archived-list')
    for(const rec of archives.slice(0,24)) {
      const row=make('div',null,'media-archived-item')
      const left=make('div',null,'tags')
      left.append(tag(rec.category || '工作',rec.category==='生活'?'info':'ok'),make('span',rec.file_name,'mono'))
      row.append(left,make('span',`${rec.model_tag || ''} · ${localTime(rec.created_at)}`,'meta mono'))
      archList.append(row)
    }
    details.append(archList)
    summaryWrap.append(details)
    bar.append(summaryWrap)
  }

  // Step 2: Inline Review & Finalize Step right below Finalize (zero scrolling needed when task is 待验收!)
  if(canExec && task.status==='待验收') {
    const revStep=make('div',null,'media-review-step')
    const revHead=make('div',null,'media-review-head')
    const revLeft=make('div',null,'tags')
    revLeft.append(
      make('span','② 下一步 · 任务验收结案','media-step-badge'),
      archives.length
        ? tag(`已定稿 ${archives.length} 张 · 可直接验收结案`,'ok')
        : make('span','定稿后可直接在此一步完成验收，无需翻到页面底部','meta')
    )
    revHead.append(revLeft)
    const reviewPicker=makePresetSelector([
      ['选片定稿符合预期，验收通过','✓ 预设：选片定稿符合预期，验收通过'],
      ['交付符合预期，验收通过','✓ 预设：交付符合预期，验收通过'],
      ['人物面部或风格存在偏差，请按要求重生成','✕ 打回预设：人物面部或风格存在偏差，请重生成'],
      ['未覆盖全部场景要求，请补齐后重新交付','✕ 打回预设：未覆盖全部场景要求，请补齐后重交']
    ],'补充或自定义验收/打回说明…',{keep:'media-review'})
    const revActions=make('div',null,'controls')
    const approveBtn=make('button',
      selectedMediaKeys.size>0 ? `:check: 定稿选中 (${selectedMediaKeys.size} 张) 并验收通过` : '✓ 验收通过',
      'btn primary sm'
    )
    approveBtn.type='button'
    approveBtn.dataset.reviewArchiveBtn='1'
    approveBtn.dataset.actionKey=`${task.id}:review`
    approveBtn.addEventListener('click',()=>{
      const note=reviewNoteFor(reviewPicker,'approve','选片定稿符合预期，验收通过')
      if(note===null) return
      approveTask(task,note,body=>runAction(approveBtn,async()=>{
        if(selectedMediaKeys.size>0) await runSelectedArchive()
        await taskAction(task.id,'review',body)
      },{key:`${task.id}:review`,ok:'已验收通过',fail:'验收失败'}))
    })
    const rejBtn=make('button','✕ 打回重做','btn danger sm')
    rejBtn.type='button'
    rejBtn.addEventListener('click',()=>{
      const note=reviewNoteFor(reviewPicker,'reject')
      if(note===null) return
      confirmReject(task,note,()=>taskAction(task.id,'review',{decision:'reject',note}))
    })
    revActions.append(approveBtn,rejBtn)
    revStep.append(revHead,reviewPicker.el,revActions)
    bar.append(revStep)
  }

  return bar
}

function renderArenaComparisonGallery(parentTask,canExec=false,archives=[]) {
  const directChildren=(Array.isArray(parentTask.children) && parentTask.children.length
    ? parentTask.children
    : tasksData.filter(x=>x.parent_id===parentTask.id)
  ).filter(x=>!x.managed_job)
  if(!directChildren.length) return null
  if(!isGenerativeMediaTask(parentTask) && !directChildren.some(isGenerativeMediaTask)) return null

  const childEntries=directChildren.map(child=>{
    const outputImgs=(child.artifacts || []).filter(n=>isImageArtifact(n) && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))
    const outputVideos=(child.artifacts || []).filter(n=>isVideoArtifact(n) && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))
    const channel=child.spec?.channel || child.assignee || 'unknown'
    const variant=child.spec?.variant || channel
    return {child,channel,variant,images:outputImgs,videos:outputVideos}
  })

  const totalImages=childEntries.reduce((sum,e)=>sum+e.images.length,0)
  const totalVideos=childEntries.reduce((sum,e)=>sum+e.videos.length,0)
  const totalMedia=totalImages+totalVideos
  const isArenaParent=childEntries.some(e=>e.child.spec?.fanout_parent===parentTask.id)
  if(totalMedia===0 && !isArenaParent) return null

  ensureMediaSelectionState(parentTask)
  const selectableItems=[]
  const arenaLightboxItems=[]
  for(const {child,channel,images,videos} of childEntries) {
    videos.forEach(vidName=>{
      selectableItems.push({source_task_id:child.id,artifact:vidName})
    })
    images.forEach((imgName,i)=>{
      selectableItems.push({source_task_id:child.id,artifact:imgName})
      const shortName=imgName.split('/').pop() || imgName
      arenaLightboxItems.push({
        sourceTaskId:child.id,
        artifact:imgName,
        rawUrl:`/api/dashboard/tasks/${encodeURIComponent(child.id)}/raw?name=${encodeURIComponent(imgName)}`,
        label:`${channelLabel(channel)} · #${String(i+1).padStart(2,'0')} · ${shortName}`
      })
    })
  }

  const videoOnly=totalVideos>0 && totalImages===0
  const summaryLabel=videoOnly
    ? `${childEntries.length} 路通道 · 共 ${totalVideos} 段视频产出`
    : totalVideos>0
      ? `${childEntries.length} 路通道 · 共 ${totalImages} 张图片 / ${totalVideos} 段视频`
      : `${childEntries.length} 路通道 · 共 ${totalImages} 张产出`
  const hintLabel=videoOnly
    ? '内置轻量流式播放器（按需分片加载 · 离屏自动暂停），支持直接对比播放、选入定稿与一步验收'
    : '点击图片放大（支持翻页与触屏左右滑动），勾选选片定稿并一步验收'

  const box=make('section',null,'arena-gallery-card')
  box.setAttribute('aria-label','多通道对比画廊')
  const head=make('div',null,'arena-gallery-head')
  const titleLeft=make('div',null,'pipe-head-title')
  titleLeft.append(
    tag('多通道对比画廊','ac'),
    make('strong',summaryLabel)
  )
  head.append(titleLeft,make('span',hintLabel,'meta'))
  box.append(head)
  box.append(renderMediaArchiveToolbar(parentTask,selectableItems,canExec,archives,{
    mediaUnit:videoOnly ? '段' : '张',
    hideScoreFilter:videoOnly
  }))

  let globalImgCursor=0
  const groupsWrap=make('div',null,'arena-groups')
  for(const {child,channel,variant,images,videos} of childEntries) {
    const group=make('div',null,'arena-group')
    const gHead=make('div',null,'arena-group-head')
    const gTags=make('div',null,'tags')
    const childTone=statusTone(child.status)
    gTags.append(
      tag(channelLabel(channel),'ac'),
      make('span',variant,'meta mono'),
      statusTag(child.status,childTone,{pulse:child.status==='执行中'})
    )
    const openBtn=make('button',`#${child.id.slice(0,6)} 查看子任务`,'btn ghost sm')
    openBtn.type='button'
    openBtn.addEventListener('click',()=>{selectLinkedTask(child.id)})
    gHead.append(gTags,openBtn)
    group.append(gHead)

    if(videos.length) {
      const vGrid=make('div',null,'lvp-grid')
      videos.forEach((vidName,vIdx)=>{
        const shortName=vidName.split('/').pop() || vidName
        const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(child.id)}/raw?name=${encodeURIComponent(vidName)}`
        vGrid.append(createLightweightVideoPlayer({
          sourceTaskId:child.id,
          artifact:vidName,
          rawUrl,
          caption:`#${String(vIdx+1).padStart(2,'0')} · ${shortName}`,
          selectable:true
        }))
      })
      group.append(vGrid)
    }

    if(images.length) {
      const grid=make('div',null,'img-gallery arena-grid')
      images.forEach((imgName,i)=>{
        const lbIdx=globalImgCursor++
        const shortName=imgName.split('/').pop() || imgName
        const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(child.id)}/raw?name=${encodeURIComponent(imgName)}`
        grid.append(makeSelectableThumbCard({
          sourceTaskId:child.id,
          artifact:imgName,
          rawUrl,
          caption:`#${String(i+1).padStart(2,'0')} · ${shortName}`,
          canExec,
          parentTask,
          lightboxItems:arenaLightboxItems,
          lightboxIndex:lbIdx
        }))
      })
      group.append(grid)
    }

    if(!videos.length && !images.length) {
      group.append(make('div',`该通道暂无媒体输出（当前状态：${child.waiting_on || child.status}）`,'meta'))
    }
    groupsWrap.append(group)
  }
  box.append(groupsWrap)
  return box
}

function createMultiCurveSvg(tones=[],mode='join') {
  const n=Math.max(1,tones.length)
  const rowH=54
  const totalH=n*rowH
  const midY=Math.round(totalH/2)
  const ns='http://www.w3.org/2000/svg'
  const svg=document.createElementNS(ns,'svg')
  svg.setAttribute('class','pipe-svg-fork')
  svg.setAttribute('viewBox',`0 0 40 ${totalH}`)
  svg.style.height=`${totalH}px`
  tones.forEach((t,idx)=>{
    const y=Math.round(idx*rowH+rowH/2)
    const p=document.createElementNS(ns,'path')
    const d=mode==='fork'
      ? `M 2,${midY} C 20,${midY} 20,${y} 38,${y}`
      : `M 2,${y} C 20,${y} 20,${midY} 38,${midY}`
    p.setAttribute('d',d)
    p.setAttribute('class',`dag-curve ${t || 'pending'}`)
    svg.append(p)
  })
  return svg
}

function buildPipeStepEl({num,name,sub,tone='pending',focused=false,onClick=null,agentId=null}) {
  const step=make('div',null,`pipe-step ${tone}${focused?' focused':''}${onClick?'':' static'}`)
  step.title=sub ? `${name} · ${sub}` : name
  const badgeTxt=({done:'✓',active:'▶',err:'!',warn:'!'})[tone] || String(num)
  const numEl=make('span',badgeTxt,'pipe-step-num')
  numEl.title=`第 ${num} 步 · ${({done:'已完成',active:'进行中',err:'失败/打回',warn:'待处理'})[tone] || '未开始'}`
  const info=make('div',null,'pipe-step-info')
  info.dataset.step=String(num).padStart(2,'0')
  const nameEl=make('div',null,'pipe-step-name agent-badge')
  const icon=agentId ? agentIconEl(agentId,{size:15,showAntiBadge:false}) : null
  if(icon) nameEl.append(icon)
  nameEl.append(make('span',name))
  info.append(nameEl,make('div',sub || '','pipe-step-sub'))
  step.append(numEl,info)
  if(onClick) {
    step.addEventListener('click',onClick)
    makeActivatable(step,onClick,{current:focused ? 'step' : false})
  }
  return step
}

function edgeToneBetween(prevTone,nextTone) {
  if(nextTone==='active') return 'active'
  if(prevTone==='done' && (nextTone==='done' || nextTone==='err')) return 'done'
  if(nextTone==='err') return 'err'
  if(prevTone==='done' && nextTone==='warn') return 'warn'
  if(prevTone==='active') return 'active'
  return ''
}

function renderTaskLifecycleFlow(currentTask,{parentTask=null,events=[],archives=[],focusedId=null}={}) {
  const root=parentTask || currentTask
  const panel=make('div',null,'pipeline-overview-card')
  const head=make('div',null,'pipe-head')
  const left=make('div',null,'pipe-head-title')
  const rawKids=Array.isArray(root.children) && root.children.length
    ? root.children.filter(c=>!c.managed_job)
    : tasksData.filter(x=>x.parent_id===root.id && !x.managed_job)
  const isMediaTask=isGenerativeMediaTask(root) || rawKids.some(isGenerativeMediaTask)
  const isAlice=root.assignee==='alice' || isAliceOnlyTask(root)
  const kindLabel=rawKids.length>1 ? (isMediaTask?'多通道对比链路':'并行拆解链路') : isAlice ? '远端异构门禁链路' : isMediaTask ? '生图品控链路' : (root.execution_node==='win' ? 'Win 节点任务链路' : '实时任务链路')
  left.append(
    tag(kindLabel,'ac',{pulse:currentTask.status==='执行中' && currentTask.waiting_on!=='已暂停'})
  )
  const headRight=make('div',null,'actions')
  const stageMetaEl=make('span','','meta mono')
  headRight.append(stageMetaEl)
  if(parentTask && focusedId && focusedId!==parentTask.id) {
    const back=make('button',`← 主任务 #${parentTask.id.slice(0,6)}`,'btn outline sm'); back.type='button'
    back.addEventListener('click',()=>{selectLinkedTask(parentTask.id)})
    headRight.append(back)
  }
  head.append(left,headRight)
  panel.append(head)

  const track=make('div',null,'pipe-track')
  track.dataset.keep='pipe-track'
  let seq=1
  let lastTone=null
  const appendStage=(spec)=>{
    if(lastTone!==null) {
      const eCls=edgeToneBetween(lastTone,spec.tone)
      track.append(make('div',null,'pipe-edge'+(eCls?' '+eCls:'')))
    }
    track.append(buildPipeStepEl({...spec,num:seq++}))
    lastTone=spec.tone
  }

  // Optional Predecessor Dependency Stage
  if(root.depends_on) {
    const dep=tasksData.find(x=>x.id===root.depends_on)
    const depDone=dep ? dep.status==='已通过' : root.waiting_on!=='待前置依赖'
    const depTone=depDone ? 'done' : dep?.status==='执行中' ? 'active' : (dep?.interrupted || dep?.status==='已打回') ? 'err' : 'warn'
    appendStage({
      name:'前置依赖',
      sub:dep ? `#${dep.id.slice(0,6)} · ${dep.status}` : `#${root.depends_on.slice(0,6)}`,
      tone:depTone,
      focused:focusedId===root.depends_on,
      onClick:()=>{selectLinkedTask(root.depends_on)}
    })
  }

  // Stage 1: Task Setup & Dispatch (once dispatched/interrupted/paused/gated, setup stage is already done — never paint Stage 1 red by association)
  const cancelled=root.status==='已终止' || root.waiting_on==='已终止'
  const hasDispatched=Boolean(root.interrupted || root.run_id || Number(root.duration_seconds)>0 || ['待门禁确认','已暂停','待对账'].includes(root.waiting_on))
  const setupStarted=!['待拆解','已分派'].includes(root.status) || rawKids.length>0 || hasDispatched
  const setupTone=setupStarted ? 'done' : root.waiting_on==='排队中' ? 'active' : 'warn'
  appendStage({
    name:rawKids.length>0 ? '多路派发' : '立项分派',
    sub:rawKids.length>0 ? `拆解 ${rawKids.length} 路并行` : `${agentLabel(root.assignee)} · ${setupStarted?'已派发':(root.waiting_on || root.status)}`,
    tone:setupTone,
    focused:Boolean(parentTask && focusedId===root.id),
    onClick:parentTask ? ()=>{selectLinkedTask(root.id)} : null
  })

  // Stage 2: Execution (Parallel SVG Fork-Join for 2..4 children, or Remote Gate, or Single Agent)
  if(rawKids.length>=2 && rawKids.length<=4) {
    const childSpecs=rawKids.map(ch=>{
      const chTone=ch.interrupted || ch.status==='已打回' || ch.status==='已终止' ? 'err'
        : ['待验收','已通过'].includes(ch.status) ? 'done'
        : ch.status==='执行中' ? (ch.waiting_on==='已暂停'?'warn':'active')
        : 'pending'
      const chName=ch.spec?.channel ? channelLabel(ch.spec.channel) : agentLabel(ch.assignee)
      const outImgs=(ch.artifacts || []).filter(a=>isImageArtifact(a) && !a.startsWith('inputs/')).length
      const subTxt=ch.interrupted ? '执行中断' : outImgs>0 ? `${ch.status} · ${outImgs}张` : `${ch.status} · ${fmtDuration(ch.duration_seconds)}`
      return {child:ch,tone:chTone,name:chName,sub:subTxt}
    })
    const forkTones=childSpecs.map(s=>s.tone==='done'?'done':s.tone==='active'?'active':s.tone==='err'?'err':s.tone==='warn'?'warn':'pending')
    track.append(createMultiCurveSvg(forkTones,'fork'))
    const forkCol=make('div',null,'pipe-fork-col')
    childSpecs.forEach((cs,idx)=>{
      forkCol.append(buildPipeStepEl({
        num:`${seq}.${idx+1}`,
        name:cs.name,
        sub:cs.sub,
        tone:cs.tone,
        focused:focusedId===cs.child.id,
        onClick:()=>{selectLinkedTask(cs.child.id)}
      }))
    })
    seq++
    track.append(forkCol)
    const joinTones=childSpecs.map(s=>s.tone==='done'?'done':s.tone==='active'?'active':s.tone==='err'?'err':'pending')
    track.append(createMultiCurveSvg(joinTones,'join'))
    const allDone=childSpecs.every(s=>s.tone==='done')
    const anyAct=childSpecs.some(s=>s.tone==='active')
    const anyErr=childSpecs.some(s=>s.tone==='err')
    lastTone=anyErr ? 'err' : allDone ? 'done' : anyAct ? 'active' : 'pending'
  } else if(rawKids.length>0) {
    const doneN=rawKids.filter(c=>['待验收','已通过'].includes(c.status)).length
    const runN=rawKids.filter(c=>c.status==='执行中').length
    const errN=rawKids.filter(c=>c.interrupted || c.status==='已打回').length
    appendStage({
      name:'并行子任务',
      sub:runN>0 ? `${runN} 路执行中 (${doneN}/${rawKids.length})` : `${doneN}/${rawKids.length} 已产出`,
      tone:errN>0 ? 'err' : doneN===rawKids.length ? 'done' : runN>0 ? 'active' : 'pending'
    })
  } else if(isAlice) {
    const aliceFailed=root.interrupted || (events || []).some(e=>e.event==='投递失败') && root.status!=='已通过' && root.status!=='待验收'
    const execDone=['待验收','已通过'].includes(root.status)
    const execRunning=root.status==='执行中'
    appendStage({
      name:isAliceOnlyTask(root) ? `${agentLabel('alice')} 浏览器执行` : `${agentLabel('alice')} 远程执行`,
      agentId:'alice',
      sub:aliceFailed ? '投递/执行异常' : execDone ? `已回执 · ${fmtDuration(root.duration_seconds)}` : execRunning ? (root.waiting_on==='已暂停'?'⏸ 已暂停':`运行中 · ${fmtDuration(root.duration_seconds)}`) : '待投递启动',
      tone:cancelled || aliceFailed ? 'err' : execDone ? 'done' : execRunning ? (root.waiting_on==='已暂停'?'warn':'active') : 'pending'
    })
    const mediaArts=(root.artifacts || []).filter(n=>!n.startsWith('inputs/') && /\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(n))
    const replyOk=!isMediaTask && (root.artifacts || []).includes('REPLY.md')
    const verified=mediaArts.length>0 || replyOk || root.status==='已通过'
    appendStage({
      name:'产物落盘核验',
      sub:verified ? (mediaArts.length>0 ? `已核验 ${mediaArts.length} 件成片` : 'REPLY.md 已落盘') : (execRunning ? '等待实质产物回传' : '门禁待核验'),
      tone:verified ? 'done' : execRunning ? 'active' : cancelled ? 'err' : 'pending'
    })
  } else {
    const execDone=['待验收','已通过'].includes(root.status)
    const execRunning=root.status==='执行中' && root.run_state!=='reconciling'
    const execErr=Boolean(root.interrupted || root.status==='已打回' || cancelled)
    const pipeMdl=taskModelDisplay(root)
    const pipeMdlPrefix=pipeMdl ? `${pipeMdl.short} · ` : ''
    appendStage({
      name:`执行 · ${agentLabel(root.assignee)}${root.execution_node==='win'?' [Win]':''}`,
      agentId:root.assignee,
      sub:cancelled ? '已手动终止' : root.interrupted ? `${pipeMdlPrefix}执行中断` : root.status==='已打回' ? `已打回 (${root.reject_count||1}次)` : root.waiting_on==='待门禁确认' ? ':lock: 等待管理员确认门禁' : root.waiting_on==='待节点就绪' ? '等待 Win 节点就绪' : root.waiting_on==='已暂停' ? '⏸ 已暂停挂起' : execRunning ? `${pipeMdlPrefix}运行中 · ${fmtDuration(root.duration_seconds)}` : execDone ? `${pipeMdlPrefix}耗时 ${fmtDuration(root.duration_seconds)}` : `${pipeMdl?.isManual ? '指定 '+pipeMdl.short+' · ' : ''}等待启动`,
      tone:execErr ? 'err' : execDone ? 'done' : ['已暂停','待节点就绪','待门禁确认'].includes(root.waiting_on) ? 'warn' : execRunning ? 'active' : 'pending'
    })
  }

  // Stage 3: Quality / Evaluation / Reconcile Gate
  if(isMediaTask) {
    const allOutImgs=[
      ...(root.artifacts || []).filter(a=>isStrictRasterImageArtifact(a) && !a.startsWith('inputs/')),
      ...rawKids.flatMap(c=>(c.artifacts || []).filter(a=>isStrictRasterImageArtifact(a) && !a.startsWith('inputs/')))
    ]
    const allEvals=[
      ...(root.media_evaluations || []),
      ...rawKids.flatMap(c=>c.media_evaluations || [])
    ]
    const totalN=allOutImgs.length
    const scoredN=Math.min(totalN,allEvals.length)
    const maxScore=allEvals.length ? Math.max(...allEvals.map(e=>Number(e.score)||0)) : null
    const evalDone=totalN>0 && scoredN>=totalN
    const readyForEval=totalN>0 && ['待验收','已通过'].includes(root.status)
    appendStage({
      name:'负责人评图',
      sub:evalDone ? `${scoredN} 张已评 · 最高 ${maxScore}分` : totalN>0 ? `已评 ${scoredN}/${totalN} 张` : '成片后自动打分',
      tone:evalDone ? 'done' : readyForEval ? 'active' : 'pending'
    })
  } else if(root.run_state==='reconciling' || root.diff_summary) {
    const ds=root.diff_summary
    const recPending=root.run_state==='reconciling'
    appendStage({
      name:recPending ? '计量对账核实' : '代码变更核验',
      sub:recPending ? '待人工确认用量' : `${ds.changed_files} 文件 (+${ds.additions}/-${ds.deletions})`,
      tone:recPending ? 'warn' : ['待验收','已通过'].includes(root.status) ? 'done' : 'active'
    })
  }

  // Stage 4: Final Review & Archive Closure
  const archCnt=Array.isArray(archives) ? archives.length : 0
  const finalDone=root.status==='已通过'
  const finalReview=root.status==='待验收'
  const finalErr=cancelled || root.status==='已打回'
  appendStage({
    name:isMediaTask ? '选片验收归档' : '验收结案',
    sub:cancelled ? '任务已终止' : root.status==='已打回' ? '打回待重做' : finalDone ? (archCnt>0 ? `已通过 · 归档 ${archCnt} 张` : '已通过闭环') : finalReview ? (archCnt>0 ? `已归档 ${archCnt} 张 · 待结案` : '待人工验收确认') : '等待前序完成',
    tone:finalErr ? 'err' : finalDone ? 'done' : finalReview ? 'warn' : 'pending',
    onClick:parentTask && focusedId!==root.id ? ()=>{selectLinkedTask(root.id)} : null
  })

  // Stage 5: Post-Approve Auto Merge, Build, Package & Push
  const rel=root.spec?.release || null
  if(!isMediaTask && (root.repository || rel || root.spec?.last_landed)) {
    const relRunning=rel?.state==='running'
    const relOk=rel?.state==='succeeded'
    const relPartial=rel?.state==='partial'
    const relErr=rel?.state==='failed'
    const pendingMerge=root.status==='已通过' && Boolean(root.worktree_path)
    appendStage({
      name:'自动编译发布',
      sub:relRunning
        ? (rel.stage==='push' ? '正在推送远端…' : '正在合入/编译打包…')
        : relOk
          ? (rel.packaged_files?.length ? `已出包 ${rel.packaged_files.length} 项${rel.push_status==='pushed'?' · 已推送':''}` : (rel.commit ? `已发布 ${rel.commit}` : '已合入发布'))
          : relPartial
            ? '本地已出包 · 推送待核'
            : relErr
              ? (rel.stage==='merge' ? '合入门禁拦截' : '编译打包失败')
              : pendingMerge
                ? '待合入编译发布'
                : '验收通过后自动执行',
      tone:relRunning ? 'active' : relOk ? 'done' : relErr ? 'err' : (relPartial || pendingMerge) ? 'warn' : 'pending'
    })
  }

  const stageCount=seq-1
  const hasFork=Boolean(track.querySelector('.pipe-fork-col'))
  track.classList.toggle('linear',!hasFork)
  if(!hasFork && stageCount<=5) {
    track.classList.add('is-fit')
    track.dataset.compactFit='true'
  }
  stageMetaEl.textContent=hasFork ? `多路并行 · 共 ${stageCount} 阶段` : `共 ${stageCount} 个阶段`
  if(!hasFork) {
    panel.classList.add('is-compact-linear')
    head.remove()
    if(parentTask && focusedId && focusedId!==parentTask.id) {
      const compactHead=make('div',null,'pipe-compact-head')
      const back=make('button',`← 主任务 #${parentTask.id.slice(0,6)}`,'btn outline sm'); back.type='button'
      back.addEventListener('click',()=>{selectLinkedTask(parentTask.id)})
      compactHead.append(back)
      panel.append(compactHead)
    }
    panel.append(track)
    return panel
  }
  panel.append(track)
  return panel
}

function renderPackageDeliverablesCard(task,packages=[]) {
  if(!Array.isArray(packages) || !packages.length) return null
  const section=make('section',null,'pkg-deliverables-card')
  section.setAttribute('aria-label','安装包与构建资源包')
  const head=make('div',null,'pkg-deliverables-head')
  const left=make('div',null,'tags')
  left.append(
    tag(':package: 安装包与构建资源包','ac'),
    make('strong',`共 ${packages.length} 项独立交付包`),
    make('span','Mac 端与手机端可直接点击下载或安装','meta')
  )
  head.append(left)
  section.append(head)

  const grid=make('div',null,'pkg-grid')
  for(const pkg of packages) {
    const spec=classifyPackageClient(pkg.name) || {kind:pkg.kind || 'archive',badge:pkg.badge || '构建资源包',icon:':package:',install:false}
    const item=make('div',null,'pkg-card')
    const info=make('div',null,'pkg-info')
    const topRow=make('div',null,'tags')
    const tone=spec.kind==='apk'?'ok':spec.kind==='mac'?'ac':spec.kind==='desktop'?'info':'warn'
    topRow.append(
      make('span',spec.icon,'pkg-icon'),
      make('strong',pkg.file_name || pkg.name.split('/').pop() || pkg.name,'mono pkg-name'),
      tag(pkg.badge || spec.badge,tone)
    )
    const sizeTxt=formatByteSize(pkg.size_bytes)
    if(sizeTxt) topRow.append(make('span',sizeTxt,'meta mono'))
    info.append(topRow,make('div',pkg.name,'meta mono pkg-path'))

    const dlUrl=`/api/dashboard/tasks/${encodeURIComponent(task.id)}/download?name=${encodeURIComponent(pkg.name)}`
    const dlBtn=make('a',(pkg.installable_android || pkg.installable_mac || spec.install) ? ':download: 下载安装' : ':download: 下载资源包','btn outline sm pkg-dl-btn')
    dlBtn.href=dlUrl
    dlBtn.download=pkg.file_name || pkg.name.split('/').pop() || 'package'
    item.append(info,dlBtn)
    grid.append(item)
  }
  section.append(grid)
  return section
}

const GIT_STATUS_META={
  modified:{code:'M',label:'修改',tone:'info',cls:'is-mod'},
  updated:{code:'U',label:'更新',tone:'warn',cls:'is-upd'},
  added:{code:'A',label:'新增',tone:'ok',cls:'is-add'},
  deleted:{code:'D',label:'删除',tone:'err',cls:'is-del'},
  tracked:{code:'·',label:'基线',tone:'neu',cls:'is-trk'}
}

function buildCompactFileTreeNodes(entries) {
  const root={dirs:new Map(),files:[]}
  for(const ent of entries) {
    const parts=String(ent.path || ent.artifact || '').split('/').filter(Boolean)
    if(!parts.length) continue
    let cur=root
    for(let i=0;i<parts.length-1;i++) {
      const seg=parts[i]
      if(!cur.dirs.has(seg)) cur.dirs.set(seg,{name:seg,dirs:new Map(),files:[]})
      cur=cur.dirs.get(seg)
    }
    cur.files.push({...ent,leafName:parts[parts.length-1]})
  }
  const compactDir=(node,prefix='')=>{
    let cur=node
    let relPath=prefix ? `${prefix}/${cur.name}` : cur.name
    let displayName=cur.name
    while(cur.files.length===0 && cur.dirs.size===1) {
      const next=cur.dirs.values().next().value
      displayName=`${displayName}/${next.name}`
      relPath=`${relPath}/${next.name}`
      cur=next
    }
    const childDirs=[...cur.dirs.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(d=>compactDir(d,relPath))
    const childFiles=[...cur.files].sort((a,b)=>a.leafName.localeCompare(b.leafName))
    const counts={total:childFiles.length,added:0,modified:0,updated:0,deleted:0,tracked:0}
    for(const f of childFiles) counts[f.status]=(counts[f.status]||0)+1
    for(const d of childDirs) {
      counts.total+=d.counts.total
      counts.added+=d.counts.added
      counts.modified+=d.counts.modified
      counts.updated+=d.counts.updated
      counts.deleted+=d.counts.deleted
      counts.tracked+=d.counts.tracked
    }
    return {type:'dir',path:relPath,displayName,dirs:childDirs,files:childFiles,counts}
  }
  return {
    dirs:[...root.dirs.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(d=>compactDir(d,'')),
    files:[...root.files].sort((a,b)=>a.leafName.localeCompare(b.leafName))
  }
}

function renderGitArtifactTree(task,manifest,artifacts,selectedName,onSelectFile) {
  const rawEntries=Array.isArray(manifest?.entries) && manifest.entries.length
    ? manifest.entries
    : artifacts.map(a=>({
        path:a,
        artifact:a,
        status:'added',
        additions:0,
        deletions:0,
        size_bytes:null,
        is_image:isImageArtifact(a),
        is_svg:isSvgArtifact(a),
        is_video:isVideoArtifact(a),
        is_package:Boolean(classifyPackageClient(a))
      }))
  const totalCount=rawEntries.length
  const defaultExpanded=totalCount<=20
  const filterKey=`git-filter:${task.id}`
  const searchKey=`git-search:${task.id}`
  let activeFilter=detailUiState.get(filterKey) || 'all'
  let query=detailUiState.get(searchKey) || ''

  const counts={all:totalCount,changed:0,modified:0,updated:0,added:0,deleted:0,tracked:0,images:0}
  for(const e of rawEntries) {
    counts[e.status]=(counts[e.status]||0)+1
    if(e.status!=='tracked') counts.changed++
    if(e.is_image) counts.images++
  }
  if(activeFilter!=='all' && !counts[activeFilter]) activeFilter='all'

  const filtered=rawEntries.filter(e=>{
    if(activeFilter==='changed' && e.status==='tracked') return false
    if(['modified','updated','added','deleted'].includes(activeFilter) && e.status!==activeFilter) return false
    if(activeFilter==='images' && !e.is_image) return false
    if(query && !String(e.path || '').toLowerCase().includes(query.toLowerCase())) return false
    return true
  })

  const treeModel=buildCompactFileTreeNodes(filtered)
  const wrap=make('section',null,'git-tree-panel')
  wrap.setAttribute('aria-label','产物 Git 变更树')

  const head=make('div',null,'git-tree-head')
  const titleLeft=make('div',null,'tags')
  titleLeft.append(
    make('strong',':branch: 产物变更文件树'),
    make('span',`共 ${totalCount} 项`+(treeModel.dirs.length ? (defaultExpanded?'（默认展开目录）':'（默认折叠目录）') : ''),'meta')
  )
  for(const [stKey,lbl,tone] of [
    ['modified','修改','info'],
    ['updated','更新','warn'],
    ['added','新增','ok'],
    ['deleted','删除','err']
  ]) {
    if(counts[stKey]>0) titleLeft.append(tag(`${lbl} ${counts[stKey]}`,tone))
  }

  const bulkRow=make('div',null,'controls')
  const expAllBtn=make('button','展开全部','btn ghost sm'); expAllBtn.type='button'
  const colAllBtn=make('button','折叠全部','btn ghost sm'); colAllBtn.type='button'
  bulkRow.append(expAllBtn,colAllBtn)
  head.append(titleLeft)
  if(treeModel.dirs.length) head.append(bulkRow)
  wrap.append(head)

  const filterBar=make('div',null,'git-tree-toolbar')
  const filterChips=make('div',null,'chips')
  const chipDefs=[
    ['all',`全部 (${counts.all})`],
    ...(counts.tracked>0 && counts.changed>0 ? [['changed',`仅变更 (${counts.changed})`]] : []),
    ...(counts.modified>0 ? [['modified',`M 修改 (${counts.modified})`]] : []),
    ...(counts.updated>0 ? [['updated',`U 更新 (${counts.updated})`]] : []),
    ...(counts.added>0 ? [['added',`A 新增 (${counts.added})`]] : []),
    ...(counts.deleted>0 ? [['deleted',`D 删除 (${counts.deleted})`]] : []),
    ...(counts.images>0 ? [['images',`图片资源 (${counts.images})`]] : [])
  ]
  for(const [fid,flbl] of chipDefs) {
    const b=make('button',flbl,'chip'); b.type='button'
    b.setAttribute('aria-pressed',String(activeFilter===fid))
    b.addEventListener('click',()=>{
      detailUiState.set(filterKey,fid)
      renderDetailPane()
    })
    filterChips.append(b)
  }

  const searchIn=make('input',null,'field sm git-tree-search')
  searchIn.type='search'
  searchIn.dataset.keep='git-tree-search'
  searchIn.placeholder='筛选路径或文件名…'
  searchIn.value=query
  searchIn.addEventListener('input',e=>{
    detailUiState.set(searchKey,e.target.value)
    renderDetailPane()
  })
  filterBar.append(filterChips,searchIn)
  wrap.append(filterBar)

  const treeBox=make('div',null,'git-tree-body')
  const allDetailEls=[]

  const makeFileRow=(f,depth=0)=>{
    const meta=GIT_STATUS_META[f.status] || GIT_STATUS_META.added
    const isSel=f.status!=='deleted' && f.artifact===selectedName
    const row=make('div',null,`git-file-row ${meta.cls}${isSel?' active':''}`)
    row.style.setProperty('--depth',String(depth))
    const stBadge=make('span',`${meta.code} ${meta.label}`,`git-st-badge s-${meta.tone}`)
    const iconTxt=f.is_package?':package:':f.is_image?':image:':f.is_video?':film:':f.path.endsWith('.md')?':filetext:':':file:'
    const nameSpan=make('span',`${iconTxt} ${f.leafName}`,'mono git-file-name')
    if(f.old_path) {
      nameSpan.title=`重命名自 ${f.old_path}`
    }
    const rightMeta=make('div',null,'git-file-meta mono')
    if(f.old_path) rightMeta.append(make('span',`← ${f.old_path.split('/').pop()}`,'meta'))
    if(f.is_image) {
      const fSvg=Boolean(f.is_svg || isSvgArtifact(f.artifact || f.path))
      rightMeta.append(make('span',imageFormatBadge(f.artifact || f.path),'img-format-badge'+(fSvg?' is-svg':'')))
    }
    if((f.additions || 0)>0 || (f.deletions || 0)>0) {
      const diffSpan=make('span',null,'git-line-delta')
      if(f.additions>0) diffSpan.append(make('span',`+${f.additions}`,'git-add-num'))
      if(f.deletions>0) diffSpan.append(make('span',`-${f.deletions}`,'git-del-num'))
      rightMeta.append(diffSpan)
    }
    const sz=formatByteSize(f.size_bytes)
    if(sz) rightMeta.append(make('span',sz,'meta'))
    if(f.status!=='deleted') {
      const dlA=make('a',':download:','git-dl-link')
      dlA.href=`/api/dashboard/tasks/${encodeURIComponent(task.id)}/download?name=${encodeURIComponent(f.artifact)}`
      dlA.download=f.leafName
      dlA.title=`下载 ${f.leafName}`
      dlA.addEventListener('click',ev=>ev.stopPropagation())
      rightMeta.append(dlA)
    }
    row.append(stBadge,nameSpan,rightMeta)
    if(f.status!=='deleted') {
      const activate=()=>onSelectFile(f.artifact)
      row.addEventListener('click',activate)
      makeActivatable(row,activate,{label:`查看产物 ${f.path}`})
    } else {
      row.title='该文件已在 Git 变更中删除'
    }
    return row
  }

  const makeDirNode=(dir,depth=0)=>{
    const det=document.createElement('details')
    det.className='git-tree-dir'
    const stateKey=`git-dir:${task.id}:${dir.path}`
    const savedOpen=detailUiState.get(stateKey)
    det.open=Boolean(query.trim()) || activeFilter!=='all' || (savedOpen!==undefined ? savedOpen : defaultExpanded)
    det.addEventListener('toggle',()=>{
      if(!query.trim() && activeFilter==='all') detailUiState.set(stateKey,det.open)
    })
    allDetailEls.push({el:det,key:stateKey})

    const sum=document.createElement('summary')
    sum.className='git-dir-summary'
    sum.style.setProperty('--depth',String(depth))
    const left=make('div',null,'git-dir-left')
    left.append(make('span','▸','git-caret'),make('span',`:folder: ${dir.displayName}`,'mono git-dir-name'))
    const badges=make('div',null,'git-dir-badges mono')
    if(dir.counts.modified>0) badges.append(make('span',`M ${dir.counts.modified}`,'git-mini-stat s-info'))
    if(dir.counts.updated>0) badges.append(make('span',`U ${dir.counts.updated}`,'git-mini-stat s-warn'))
    if(dir.counts.added>0) badges.append(make('span',`A ${dir.counts.added}`,'git-mini-stat s-ok'))
    if(dir.counts.deleted>0) badges.append(make('span',`D ${dir.counts.deleted}`,'git-mini-stat s-err'))
    badges.append(make('span',`${dir.counts.total} 项`,'meta'))
    sum.append(left,badges)
    det.append(sum)

    const body=make('div',null,'git-dir-children')
    for(const sub of dir.dirs) body.append(makeDirNode(sub,depth+1))
    for(const f of dir.files) body.append(makeFileRow(f,depth+1))
    det.append(body)
    return det
  }

  if(!filtered.length) {
    treeBox.append(make('div','没有符合当前筛选条件的文件','empty'))
  } else {
    for(const d of treeModel.dirs) treeBox.append(makeDirNode(d,0))
    for(const f of treeModel.files) treeBox.append(makeFileRow(f,0))
  }

  expAllBtn.addEventListener('click',()=>{
    for(const {el,key} of allDetailEls) {el.open=true; detailUiState.set(key,true)}
  })
  colAllBtn.addEventListener('click',()=>{
    for(const {el,key} of allDetailEls) {el.open=false; detailUiState.set(key,false)}
  })

  wrap.append(treeBox)
  return wrap
}

function renderGateQuestionCard(t,canExec) {
  const pq=t.spec?.pending_question
  if(!pq || pq.status!=='pending') return null
  const box=make('section',null,'gate-question-card')
  box.setAttribute('aria-label','沙箱门禁确认提问')
  const head=make('div',null,'gate-q-head')
  const headLeft=make('div',null,'tags')
  headLeft.append(
    tag(':lock: 沙箱门禁确认 · 执行者提问','warn',{pulse:true}),
    agentBadgeEl(pq.asked_by || t.assignee,{size:16,cls:'agent-badge'})
  )
  head.append(headLeft,make('span',pq.asked_at ? `提问于 ${localTime(pq.asked_at)}` : '等待裁决','meta mono'))
  box.append(head,make('div',pq.question || '执行者申请放开沙箱外网与检索门禁，是否通过？','gate-q-title'))

  const reasonBox=make('div',null,'gate-q-reason')
  reasonBox.append(make('div',`申请说明：${pq.reason || '当前任务涉及外部网络检索或在线接口访问，默认离线沙箱无法连接外网'}`))
  const scopes=Array.isArray(pq.requested_scope) && pq.requested_scope.length ? pq.requested_scope : ['outbound_network','web_search']
  const scopeTags=make('div',null,'tags')
  scopeTags.append(make('span','申请放开范围：','meta'))
  for(const sc of scopes) {
    const label=sc==='outbound_network'?'外网访问 (DNS/HTTPS)':sc==='web_search'?'在线网页检索':sc==='repository_worktree'?'挂载隔离 Git Worktree':'受控权限 ('+sc+')'
    scopeTags.append(tag(label,'info'))
  }
  if(pq.requested_repository) {
    scopeTags.append(tag(`目标仓库: ${pq.requested_repository.split('/').pop() || pq.requested_repository}`,'info'))
  }
  scopeTags.append(tag(pq.kind==='repository_access'?'主仓保持只读受保护':'文件写入仍锁定工作区','ok'))
  reasonBox.append(scopeTags)
  box.append(reasonBox)

  const opts=Array.isArray(pq.options) && pq.options.length ? pq.options : [
    {id:'approve',label:'通过：放开外网与检索门禁并继续执行（推荐）',recommended:true},
    {id:'deny',label:'不通过：保持离线安全沙箱继续执行',recommended:false}
  ]
  const optStateKey=detailUiKey('gate-opt')
  let selectedOptId=detailUiState.get(optStateKey) || opts[0].id
  const optList=make('div',null,'gate-q-options')
  const renderOptButtons=()=>{
    optList.replaceChildren(...opts.map((opt,idx)=>{
      const isApprove=opt.id.startsWith('approve') || (idx===0 && opt.id!=='deny')
      const btn=make('button',null,'gate-q-opt'+(selectedOptId===opt.id?' selected':''))
      btn.type='button'
      btn.setAttribute('aria-pressed',String(selectedOptId===opt.id))
      btn.append(
        make('span',`${selectedOptId===opt.id?'◉ ':'○ '}${opt.label}`),
        tag(isApprove ? '放开门禁' : '保持沙箱',isApprove ? 'ok' : 'neu')
      )
      btn.addEventListener('click',()=>{
        selectedOptId=opt.id
        detailUiState.set(optStateKey,selectedOptId)
        renderOptButtons()
      })
      return btn
    }))
  }
  renderOptButtons()
  box.append(optList)

  if(!canExec) {
    box.append(make('div','当前为只读浏览模式，请使用全功能配对会话选择「通过」或「不通过」。','meta'))
    return box
  }

  const noteIn=make('input',null,'field full')
  noteIn.dataset.keep='gate-answer-note'
  noteIn.placeholder='补充批注或限定说明（可选，将同步写入 QUESTION_ANSWER.md 供执行者遵守）'

  const actRow=make('div',null,'controls')
  const approveBtn=make('button','✓ 通过：放开门禁并继续执行','btn primary sm'); approveBtn.type='button'
  const denyKeepBtn=make('button','✕ 不通过：保持沙箱继续执行','btn outline sm'); denyKeepBtn.type='button'
  const denyCloseBtn=make('button','✕ 不通过并结案打回','btn danger sm'); denyCloseBtn.type='button'

  bindAction(approveBtn,`${t.id}:answer-question`,()=>taskAction(t.id,'answer-question',{
    decision:'approve',
    option_id:selectedOptId.startsWith('approve') ? selectedOptId : 'approve',
    note:noteIn.value.trim(),
    auto_dispatch:true
  }),{
    ok:pq.kind==='repository_access' ? '已授权绑定目标仓库并自动挂载 Worktree 继续执行' : '已批准放开外网与检索门禁，任务已自动继续执行',
    fail:'门禁放行提交失败'
  })

  bindAction(denyKeepBtn,`${t.id}:answer-question`,()=>taskAction(t.id,'answer-question',{
    decision:'deny',
    option_id:'deny',
    close_task:false,
    note:noteIn.value.trim(),
    auto_dispatch:true
  }),{
    ok:'已记录不通过门禁，任务保持离线安全沙箱继续执行',
    fail:'门禁裁决提交失败'
  })

  denyCloseBtn.addEventListener('click',()=>openConfirm({
    title:'确认不通过门禁申请并结案打回？',
    desc:`任务「${t.title}」将不放开外网门禁，并直接标记为已打回结案，不再自动续跑。`,
    okLabel:'确认打回结案',
    successMsg:'已拒绝门禁申请并打回任务',
    onConfirm:()=>taskAction(t.id,'answer-question',{
      decision:'deny',
      option_id:'deny',
      close_task:true,
      note:noteIn.value.trim() || '管理员未批准放开外网门禁并打回结案',
      auto_dispatch:false
    })
  }))

  actRow.append(approveBtn,denyKeepBtn,denyCloseBtn)
  box.append(noteIn,actRow)
  return box
}

function renderTaskChecksStrip(t) {
  const checks=Array.isArray(t?.checks) ? t.checks : []
  if(!checks.length) return null
  const sum=t.checks_summary || {
    pass:checks.filter(c=>c.status==='pass').length,
    fail:checks.filter(c=>c.status==='fail').length,
    pending:checks.filter(c=>c.status==='pending').length
  }
  const strip=make('div',null,'detail-checks-strip')
  strip.setAttribute('role','region')
  strip.setAttribute('aria-label','交付核验清单')
  const inReview=t.status==='待验收'
  const sumCls=sum.pass===checks.length ? ' is-ok' : (sum.fail>0 && inReview ? ' is-err' : '')
  const sumTxt=sum.fail>0
    ? (inReview ? `核验 ${sum.pass}/${checks.length} · ${sum.fail} 项待处理` : `交付核验 ${sum.pass}/${checks.length}`)
    : `交付核验 ${sum.pass}/${checks.length}`
  strip.append(make('span',sumTxt,`detail-checks-summary${sumCls}`))
  for(const c of checks) {
    const st=c.status==='pass' ? 'pass' : c.status==='fail' ? 'fail' : 'pending'
    const mark=st==='pass' ? '✓' : st==='fail' ? '!' : '○'
    const lamp=make('span',null,`check-lamp is-${st}`)
    lamp.append(make('span',mark,'check-mark'),document.createTextNode(` ${c.name}`))
    lamp.title=c.detail ? `${c.name}：${c.detail}` : c.name
    strip.append(lamp)
  }
  return strip
}

function renderDetailPane({background=false}={}) {
  const pane=get('task-detail')
  const {task:t,events,output:out,collab,diff,archives=[],manifest=null,artifactName,artifactPreview,rootTask,rootCollab,parentTask}=detailCache
  if(!t) {
    pane.replaceChildren(make('div','请选择左侧任务查看详情','empty'))
    delete pane.dataset.taskId
    return
  }
  // S4: a background (live) refresh of the same task waits until the user leaves the field they are typing in
  if(background && pane.dataset.taskId===t.id && isEditingDetail(pane)) {pendingDetailRender=true; return}
  pendingDetailRender=false
  thumbUsedInRender.clear()
  const mobileBackTitle=get('wb-mobile-back-title')
  if(mobileBackTitle) mobileBackTitle.textContent=t.title || '任务详情'
  const canExec=authMode==='exec'
  const card=make('div',null,'detail-card')

  // L1: Compact Header + Single-Row 4-Col KV Meta Band + Path Chips + taskChecks Strip
  const head=make('div',null,'detail-head')
  const titleWrap=make('div',null,'detail-title-wrap')
  const tags=make('div',null,'tags')
  const [wLabel,,wPulse]=waitingSpec(t.waiting_on || t.status)
  const detailTier=taskTier(t)
  const tierTone=TIER_META[detailTier].tone
  const tierSolid=detailTier==='action'
  const calmMetaParts=[]
  if(wLabel===t.status) {
    tags.append(statusTag(t.status,tierTone,{pulse:wPulse,solid:tierSolid}))
  } else if(t.status==='待验收' && wLabel==='待人工确认') {
    tags.append(statusTag('待验收 · 等待人工确认',tierTone,{solid:tierSolid}))
  } else {
    tags.append(statusTag(wLabel,tierTone,{pulse:wPulse,solid:tierSolid}))
    calmMetaParts.push(t.status)
  }
  calmMetaParts.push(nodeShortLabel(t.execution_node))
  if(t.attribution_mode==='approx') calmMetaParts.push('近似归因')
  else if(t.attribution_mode==='exact') calmMetaParts.push('精确归因')
  if(calmMetaParts.length) tags.append(tag(calmMetaParts.join(' · '),'calm',{noLamp:true}))
  if(t.spec?.gate_approval?.approved===true) tags.append(tag(':globe: 外网门禁已开','calm',{lampTone:'ok'}))
  else if(t.spec?.gate_approval?.approved===false) tags.append(tag(':lock: 保持离线沙箱','calm',{noLamp:true}))
  if(t.auto_approve) tags.append(tag('自动接续步骤','calm',{lampTone:'info'}))
  const titleRow=make('div',null,'detail-title-row')
  const heading=make('div',t.title,'detail-title')
  titleRow.append(heading)
  if(canExec) {
    const btn=make('button',':spark: 整理标题','btn ghost sm')
    bindAction(btn,t.id+':normalize-title',async()=>{
      const r=await api(`/tasks/${t.id}/normalize-title`,{method:'POST',body:{}})
      await refreshTasks()
      if(selectedTaskId===t.id) await loadTaskDetail(t.id)
      return r
    },{ok:r=>r.changed?'标题已整理':'标题已规范或含序号，已跳过'})
    titleRow.append(btn)
  }
  titleWrap.append(tags,titleRow)
  if(t.spec?.original_title) {
    heading.title=t.spec.original_title
    titleWrap.append(make('div','原标题：'+t.spec.original_title,'meta original-title'))
  }
  const headMeta=make('div',null,'meta mono')
  const idCopyBtn=make('button',`任务 ID #${t.id.slice(0,8)}`,'btn ghost sm mono')
  idCopyBtn.type='button'
  idCopyBtn.title=`点击复制完整任务 ID：${t.id}`
  idCopyBtn.addEventListener('click',async()=>{
    try {
      await navigator.clipboard.writeText(t.id)
      toast(`已复制任务 ID：${t.id}`,'ok')
    } catch {}
  })
  headMeta.append(idCopyBtn,make('span',` · 更新 ${localTime(t.updated_at)}`,'meta mono'))
  head.append(titleWrap,headMeta)
  card.append(head)
  // P0 decision-first: anything that needs the operator (gate question, acceptance) sits right under the title
  const decisionSlot=make('section',null,'detail-decision')
  decisionSlot.setAttribute('aria-label','需要你处理')
  card.append(decisionSlot)
  const gateQCard=renderGateQuestionCard(t,canExec)

  const mdlInfo=taskModelDisplay(t)
  const kpiGrid=make('div',null,'detail-kpi-grid')
  const addKpiCell=(k,vNode,tip='')=>{
    const cell=make('div',null,'detail-kpi-cell')
    if(tip) cell.title=String(tip)
    const valWrap=make('div',null,'detail-kpi-v')
    if(Array.isArray(vNode)) valWrap.append(...vNode)
    else if(vNode instanceof Node) valWrap.append(vNode)
    else valWrap.textContent=String(vNode)
    cell.append(make('span',k,'detail-kpi-k'),valWrap)
    kpiGrid.append(cell)
  }
  const plannedCount=Number.isFinite(Number(t.spec?.count)) && Number(t.spec?.count)>0 ? Number(t.spec.count) : null
  const isGenMedia=isGenerativeMediaTask(t) || (t.children || []).some(isGenerativeMediaTask)
  const selfOutMedia=isGenMedia ? (t.artifacts || []).filter(n=>isMediaArtifact(n) && !n.startsWith('inputs/') && !n.startsWith('.thumbs/')) : []
  const kidOutMedia=isGenMedia ? (t.children || []).filter(c=>!c.managed_job).flatMap(c=>(c.artifacts || []).filter(n=>isMediaArtifact(n) && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))) : []
  const allOutMedia=[...selfOutMedia,...kidOutMedia]
  const actualMediaCount=allOutMedia.length
  const hasOnlyVideos=allOutMedia.length>0 && allOutMedia.every(isVideoArtifact)
  const mediaUnit=(t.task_type==='video' || hasOnlyVideos) ? '段' : '张'
  const mediaSpecSuffix=(plannedCount!==null || (isGenMedia && actualMediaCount>0))
    ? ' · '+(plannedCount!==null
      ? (actualMediaCount>0 ? `${actualMediaCount}/${plannedCount}${mediaUnit}` : `计划${plannedCount}${mediaUnit}`)
      : `实出${actualMediaCount}${mediaUnit}`)
    : ''
  const taskTypeLabel=t.task_type==='image' ? '图片生成' : t.task_type==='video' ? '视频生成' : '常规研发/文本'
  addKpiCell('类型 · 节点',`${taskTypeLabel} · ${nodeShortLabel(t.execution_node)}${mediaSpecSuffix}`)
  const execVal=[
    agentBadgeEl(t.assignee,{size:14,cls:'agent-badge'}),
    make('span','/','meta'),
    agentBadgeEl(t.lead,{size:13,cls:'agent-badge'})
  ]
  addKpiCell('执行 / 负责',execVal)
  const modelCellNodes=[]
  if(mdlInfo) {
    modelCellNodes.push(make('span',mdlInfo.full,'mono'))
    if(mdlInfo.isManual) modelCellNodes.push(tag('手动','ac'))
    else if(mdlInfo.isDefaultPending) modelCellNodes.push(tag('预选','neu'))
  } else {
    modelCellNodes.push(make('span',t.assignee ? '按默认策略选模' : '待分派','meta'))
  }
  addKpiCell('执行模型',modelCellNodes,mdlInfo ? `当前模型：${mdlInfo.full}${mdlInfo.isManual?'（手动指派）':mdlInfo.isDefaultPending?'（启动时按默认策略路由）':''}` : '')
  const rejectSuffix=t.reject_count>0 ? ` · 打回${t.reject_count}次` : ''
  const tokStr=t.tokens_known===null || t.tokens_known===undefined ? '未知 tok' : `${format.format(t.tokens_known)} tok`
  const usdStr=t.actual_cost_usd!=null && t.actual_cost_usd>0 ? ` · $${format.format(t.actual_cost_usd)}` : (t.tokens_known===0 ? ' · $0' : '')
  const durValNodes=[
    make('span',`${fmtDuration(t.duration_seconds)}${rejectSuffix} · ${tokStr}${usdStr}`,'mono'),
    ...(t.status==='执行中' && t.run_id && t.duration_seconds>3600 ? [tag('长耗时','warn')] : [])
  ]
  addKpiCell(
    '耗时 · 用量',
    durValNodes,
    t.created_at ? `创建时间：${localTime(t.created_at)}` : ''
  )
  card.append(kpiGrid)

  if(t.repository || t.worktree_path) {
    const shortenPath=(p,isWt=false)=>{
      const raw=String(p || '')
      if(isWt) {
        const m=raw.match(/workspaces\/([a-f0-9]{8})[a-f0-9-]*\/(.+)$/i)
        if(m) return `workspaces/${m[1]}…/${m[2]}`
      }
      return raw.replace(/^\/Users\/[^/]+/,'~')
    }
    const makePathChip=(iconLabel,fullPath,isWt=false)=>{
      const btn=make('button',null,'path-chip')
      btn.type='button'
      btn.title=`点击复制完整路径：${fullPath}`
      btn.append(
        make('span',iconLabel,'path-chip-k'),
        make('span',shortenPath(fullPath,isWt),'path-chip-v'),
        make('span','⎘','path-chip-copy')
      )
      btn.addEventListener('click',async()=>{
        try {
          await navigator.clipboard.writeText(fullPath)
          toast('已复制完整路径','ok',{subtitle:fullPath,timeout:2200})
        } catch {
          toast(fullPath,'info',{timeout:3500})
        }
      })
      return btn
    }
    const pathRow=make('div',null,'path-chip-row')
    if(t.repository) pathRow.append(makePathChip(':folder: 仓库',t.repository,false))
    if(t.worktree_path) pathRow.append(makePathChip(':branch: 隔离分支',t.worktree_path,true))
    card.append(pathRow)
  }

  // L2+L3 Unified Diagnostic Card (merges taskChecks + blocker callout + latest event into 1 calm de-duplicated panel)
  const checksStrip=renderTaskChecksStrip(t)
  const alertZone=make('div',null,'detail-alert-zone')
  const bannerTone=['执行中断','阻塞待裁决','执行器熔断','死信待重投','已打回','已终止'].includes(t.waiting_on) || ['已打回','已终止'].includes(t.status)
    ? 'err'
    : ['待对账','待审查','待额度窗口','待节点就绪','待门禁确认','未就绪','已暂停','排队中','待父任务'].includes(t.waiting_on) || (t.status==='已分派' && t.waiting_on==='待人工确认')
      ? 'warn'
      : ''
  // The gate card already states the blocker — do not repeat it in a callout above it
  const hasBlockerCallout=Boolean(t.blocker_detail && (bannerTone || t.interrupted) && !(gateQCard && t.waiting_on==='待门禁确认'))
  const latestEv=Array.isArray(events) && events.length>0 ? events[events.length-1] : null
  const jumpToTimeline=()=>{
    selectedDetailTab='timeline'
    saveWorkbenchState()
    renderDetailPane()
    requestAnimationFrame(()=>{
      get('task-detail')?.querySelector('.sub-tabs')?.scrollIntoView({block:'nearest'})
    })
  }
  if(hasBlockerCallout || latestEv || checksStrip) {
    const diagTone=hasBlockerCallout ? (bannerTone || 'err') : (t.status==='已通过' ? 'ok' : '')
    const diagCard=make('div',null,`detail-unified-diag${diagTone?' is-'+diagTone:''}`)
    const evDetailRaw=latestEv ? String(latestEv.detail || '').replace(/\s+/g,' ').trim() : ''
    if(hasBlockerCallout) {
      const row1=make('div',null,'diag-row1')
      const calloutBar=make('div',null,`detail-callout-bar in-diag${bannerTone==='err'?' is-err':bannerTone==='warn'?' is-warn':''}`)
      calloutBar.append(
        make('span',wLabel,`diag-inline-tag${bannerTone==='warn'?' is-warn':''}`),
        make('span',replaceInlineDateTime(t.blocker_detail))
      )
      if(mdlInfo && t.status==='执行中') {
        calloutBar.append(make('span',`当前模型 ${mdlInfo.full}`,'model-pill'))
      }
      row1.append(calloutBar)
      if(latestEv) {
        const evBtn=make('button',null,'detail-latest-event in-diag')
        evBtn.type='button'
        evBtn.setAttribute('aria-label',`最新事件：${latestEv.event}，点击查看全部 ${events.length} 条时间线`)
        evBtn.title=evDetailRaw ? `${latestEv.event} (${localTime(latestEv.ts)})：${evDetailRaw}` : `${latestEv.event} (${localTime(latestEv.ts)})`
        const evRight=make('span',null,'detail-latest-right mono')
        evRight.append(make('span',compactNotifTime(latestEv.ts)),make('span',`时间线 (${events.length}) ›`,'detail-latest-jump'))
        evBtn.append(evRight)
        evBtn.addEventListener('click',jumpToTimeline)
        row1.append(evBtn)
      }
      diagCard.append(row1)
      const waitHint=waitingHint(t)
      if(waitHint) diagCard.append(make('div',waitHint,'meta detail-waiting-hint'))
      if(latestEv || checksStrip) {
        const row2=make('div',null,'diag-row2')
        if(latestEv) {
          const evLine=make('span',null,'diag-row2-event')
          const dot=make('i',null,`lamp s-${eventTone(latestEv.event)}${latestEv.event==='执行中' && t.status==='执行中'?' pulse':''}`)
          const summaryTxt=`${latestEv.event} · ${agentLabel(latestEv.actor)}${evDetailRaw?'：'+replaceInlineDateTime(evDetailRaw):''}`
          const txtEl=make('span',summaryTxt,'diag-row2-event-txt')
          txtEl.title=summaryTxt
          evLine.append(dot,txtEl)
          row2.append(evLine)
        }
        if(checksStrip) {
          checksStrip.classList.add('in-diag')
          row2.append(checksStrip)
        }
        diagCard.append(row2)
      }
    } else if(latestEv) {
      const evBtn=make('button',null,'detail-latest-event in-diag-full')
      evBtn.type='button'
      evBtn.setAttribute('aria-label',`最新事件：${latestEv.event}，点击查看全部 ${events.length} 条时间线`)
      evBtn.title=evDetailRaw ? `${latestEv.event} (${localTime(latestEv.ts)})：${evDetailRaw}` : `${latestEv.event} (${localTime(latestEv.ts)})`
      const evLeft=make('span',null,'detail-latest-left')
      const dot=make('i',null,`lamp s-${eventTone(latestEv.event)}${latestEv.event==='执行中' && t.status==='执行中'?' pulse':''}`)
      evLeft.append(
        dot,
        make('span',`${latestEv.event} · ${agentLabel(latestEv.actor)}`,'detail-latest-name'),
        ...(evDetailRaw ? [make('span',replaceInlineDateTime(evDetailRaw),'detail-latest-detail')] : [])
      )
      const evRight=make('span',null,'detail-latest-right mono')
      evRight.append(make('span',compactNotifTime(latestEv.ts)),make('span',`时间线 (${events.length}) ›`,'detail-latest-jump'))
      evBtn.append(evLeft,evRight)
      evBtn.addEventListener('click',jumpToTimeline)
      diagCard.append(evBtn)
      if(checksStrip) {
        const row2=make('div',null,'diag-row2')
        checksStrip.classList.add('in-diag')
        checksStrip.style.marginLeft='0'
        row2.append(checksStrip)
        diagCard.append(row2)
      }
    } else if(checksStrip) {
      checksStrip.classList.add('in-diag')
      checksStrip.style.marginLeft='0'
      diagCard.append(checksStrip)
    }
    card.append(diagCard)
  }
  if(t.spec?.node_health_blocker && t.execution_node==='win' && t.waiting_on==='待节点就绪') {
    const nbBox=make('div',null,'node-preflight-box warn')
    renderComposerNodePreflight(nbBox,{readiness:t.spec.node_health_blocker})
    alertZone.append(nbBox)
  }
  if(gateQCard) decisionSlot.append(gateQCard)

  const relInfo=t.spec?.release
  let deferredRelBox=null
  if(relInfo && typeof relInfo==='object') {
    const relTone=relInfo.state==='succeeded'?'ok':relInfo.state==='running'?'info':relInfo.state==='partial'?'warn':'err'
    const relBox=make('div',null,`banner${relTone==='err'?' err':relTone==='warn'?' warn':''}`)
    const relTop=make('div',null,'tags')
    const runningStageText=relInfo.stage==='test'
      ? '后台静默单测门禁校验中…'
      : relInfo.stage==='merge'
        ? '后台静默合入主分支中…'
        : relInfo.stage==='push'
          ? '后台静默同步远端中…'
          : '后台静默编译打包与发布中…'
    const relStateLabel=relInfo.state==='running'?runningStageText:relInfo.state==='succeeded'?'自动合入编译与远端同步已完成':relInfo.state==='partial'?'本地编译打包完成 · 远端待同步':'合入或编译需处理'
    relTop.append(
      tag(`:send: ${relStateLabel}`,relTone,{pulse:relInfo.state==='running'}),
      ...(relInfo.project_kind ? [make('span',`工程类型 ${relInfo.project_kind}`,'meta mono')] : []),
      ...(relInfo.commit ? [make('span',`HEAD ${relInfo.commit}`,'meta mono')] : []),
      ...(relInfo.updated_at ? [make('span',`更新 ${localTime(relInfo.updated_at)}`,'meta mono')] : [])
    )
    relBox.append(relTop)
    const detailParts=[
      relInfo.build_summary,
      relInfo.installed_app ? `本机应用已覆盖更新：${relInfo.installed_app}` : null,
      relInfo.push_detail
    ].filter(Boolean)
    if(detailParts.length) relBox.append(make('div',detailParts.join(' · '),'meta'))
    if(relInfo.error) relBox.append(renderReleaseErrorBox(relInfo.error))
    if(relInfo.state==='failed' || relInfo.state==='partial' || relInfo.state==='running' || relInfo.error) {
      alertZone.append(relBox)
    } else {
      deferredRelBox=relBox
    }
  }

  let deferredReviewNote=null
  if(t.review_note) {
    const isRejectionNote=t.status!=='已通过' || t.reject_count>0
    const rn=make('div',null,'banner'+(isRejectionNote?' warn':''))
    rn.append(make('strong',isRejectionNote?'最近打回/验收意见':'验收意见'),renderMarkdown(t.review_note))
    if(isRejectionNote) alertZone.append(rn)
    else deferredReviewNote=rn
  }
  if(alertZone.childElementCount) card.append(alertZone)

  // L4: Typed Pipeline / Collaboration DAG
  const effRoot=rootTask || t
  const effCollab=rootCollab || collab
  if(effCollab && (effCollab.blind || effCollab.review)) {
    card.append(renderMountedCollabDag(effRoot,effCollab,t.id,canExec))
  } else {
    card.append(renderTaskLifecycleFlow(t,{parentTask,events,archives,focusedId:t.id}))
  }

  // Task Internal Input Attachments (Images + Regular Documents, strictly separated from output deliverables!)
  const specInputMap=new Map(
    (Array.isArray(t.spec?.input_files) ? t.spec.input_files : [])
      .filter(f=>f && typeof f.path==='string')
      .map(f=>[f.path.trim(),f])
  )
  const allInputPaths=[...new Set([
    ...(typeof t.spec?.reference_image==='string' && t.spec.reference_image.trim() ? [t.spec.reference_image.trim()] : []),
    ...(Array.isArray(t.spec?.reference_images) ? t.spec.reference_images.map(s=>String(s||'').trim()).filter(Boolean) : []),
    ...specInputMap.keys(),
    ...(t.artifacts || []).filter(n=>n.startsWith('inputs/') && !n.startsWith('inputs/refs/') && !/^inputs\/[a-f0-9]{8}-\d+-/i.test(n))
  ])]
  if(allInputPaths.length) {
    const refBox=make('div',null,'task-input-refs')
    const inputImgPaths=allInputPaths.filter(p=>isImageArtifact(p))
    const inputDocPaths=allInputPaths.filter(p=>!isImageArtifact(p))
    const refHead=make('div',null,'tags')
    const headLabel=inputDocPaths.length && inputImgPaths.length ? '任务输入附件'
      : inputDocPaths.length ? '任务输入文档'
      : '输入参考图'
    refHead.append(
      tag(headLabel,'info'),
      make('span',`共 ${allInputPaths.length} 项 · 归属任务输入条件（图片点击放大，文档点击下载）`,'meta')
    )
    const refList=make('div',null,'task-input-ref-list')
    const refLightboxItems=inputImgPaths.map((rName,idx)=>({
      sourceTaskId:t.id,
      artifact:rName,
      rawUrl:`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(rName)}`,
      label:`输入图片 #${idx+1} · ${rName.split('/').pop() || rName}`
    }))
    inputImgPaths.forEach((rName,idx)=>{
      const rawUrl=refLightboxItems[idx].rawUrl
      const thumbUrl=`${rawUrl}&thumb=1`
      const item=make('div',null,'task-input-ref-card')
      const img=document.createElement('img')
      img.loading='lazy'
      img.decoding='async'
      img.src=thumbUrl
      img.alt=rName
      img.addEventListener('error',()=>{if(img.src!==location.origin+rawUrl) img.src=rawUrl},{once:true})
      const metaItem=specInputMap.get(rName)
      const infoCol=make('div',null,'doc-meta-col task-input-ref-meta')
      infoCol.append(
        make('div',rName.split('/').pop() || rName,'mono'),
        make('div',metaItem?.size ? `${formatByteSize(metaItem.size)} · 点击预览原图` : '点击预览输入原图','meta')
      )
      item.append(img,infoCol)
      const openRef=()=>openLightbox(refLightboxItems,idx,false,item)
      item.addEventListener('click',openRef)
      makeActivatable(item,openRef,{label:`预览输入图片 ${rName.split('/').pop() || rName}`})
      refList.append(item)
    })
    for(const docPath of inputDocPaths) {
      const leaf=docPath.split('/').pop() || docPath
      const meta=classifyComposerFile(leaf)
      const specMeta=specInputMap.get(docPath)
      const dlUrl=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/download?name=${encodeURIComponent(docPath)}`
      const link=document.createElement('a')
      link.className='task-input-ref-card'
      link.href=dlUrl
      link.download=leaf
      link.title=`点击下载输入附件 ${leaf}`
      const iconBox=make('div',null,`doc-icon-box ${meta.cls}`)
      iconBox.innerHTML=composerDocSvgIcon(meta.icon)
      iconBox.append(make('span',meta.label,'doc-ext-tag'))
      const infoCol=make('div',null,'doc-meta-col task-input-ref-meta')
      const nameRow=make('div',null,'doc-name-row')
      nameRow.append(make('span',meta.stem,'doc-stem'),make('span',meta.extDisplay,'doc-ext'))
      const subTxt=specMeta?.size ? `${meta.typeCn} · ${formatByteSize(specMeta.size)}` : `${meta.typeCn} · 点击下载`
      infoCol.append(nameRow,make('div',subTxt,'doc-sub-row'))
      link.append(iconBox,infoCol)
      refList.append(link)
    }
    refBox.append(refHead,refList)
    card.append(refBox)
  }

  const arenaGallery=renderArenaComparisonGallery(t,canExec,archives)
  if(arenaGallery) card.append(arenaGallery)

  // ⑤ True 3-line fade clamp strictly scoped to 任务说明 & 验收标准
  if(t.description) {
    card.append(wrapClampedMd('任务说明',t.description,{lines:3}))
  }
  if(t.acceptance_criteria) {
    card.append(wrapClampedMd('验收标准',t.acceptance_criteria,{lines:t.status==='待验收'?3:2}))
  }
  if(deferredRelBox) card.append(deferredRelBox)
  if(deferredReviewNote) card.append(deferredReviewNote)

  // Interactive Execution Controls (when authMode === 'exec')
  if(canExec) {
    const actCard=make('div',null,'composer-more')
    if(['已通过','已完成'].includes(t.status)) {
      const derive=make('button','据此新建任务','btn outline sm')
      derive.type='button'
      derive.addEventListener('click',()=>openDeriveComposer(t.id,{title:t.title,conclusion:t.review_note || t.description.slice(0,1200)}))
      actCard.append(derive)
    }
    if(['待拆解','已分派'].includes(t.status)) {
      const row=make('div',null,'detail-action-bar')
      const leftBar=make('div',null,'detail-action-left')
      const rightBar=make('div',null,'detail-action-right')
      let sel=null
      const persistAssignee=(targetAssignee,triggerEl=null)=>runAction(
        triggerEl,
        async()=>{
          pendingAssigneeDrafts.delete(t.id)
          await taskAction(t.id,'assign',{assignee:targetAssignee})
        },
        {key:`${t.id}:assign`,ok:()=>`已将任务 #${t.id.slice(0,8)} 指派给 ${agentLabel(targetAssignee)}`,fail:'保存指派失败'}
      )
      if(!collab?.managed_job) {
        sel=make('select',null,'field select sm')
        sel.dataset.keep='assign'
        const aliceOnly=isAliceOnlyTask(t)
        const isMedia=t.task_type==='image' || t.task_type==='video'
        const hasRepo=Boolean(t.repository)
        const assignOpts=[['whale',agentLabel('whale')],['dot',agentLabel('dot')],['codex',agentLabel('codex')],['gemini',agentLabel('gemini')],['claude',agentLabel('claude')],['grok',agentLabel('grok')],['cloudbase-image',agentLabel('cloudbase-image')],['alice',aliceOnly?`${agentLabel('alice')} (专属浏览器间接执行)`:agentLabel('alice')]]
          .filter(([val])=>
            !(aliceOnly && val!=='alice') &&
            !(isMedia && (val==='grok' || val==='codex' || val==='dot')) &&
            !(!isMedia && val==='cloudbase-image' && hasRepo) &&
            !(hasRepo && val==='grok')
          )
        for(const [val,lbl] of assignOpts) {
          const o=make('option',lbl); o.value=val; sel.append(o)
        }
        const draftVal=pendingAssigneeDrafts.get(t.id)
        const initialVal=draftVal && assignOpts.some(([v])=>v===draftVal)
          ? draftVal
          : (assignOpts.some(([v])=>v===t.assignee) ? t.assignee : (aliceOnly ? 'alice' : 'whale'))
        sel.value=initialVal
        const assignIconSlot=make('span',null,'agent-chip-inline')
        const syncAssignIcon=()=>{
          const ic=agentIconEl(sel.value,{size:17,showAntiBadge:false})
          assignIconSlot.replaceChildren(...(ic ? [ic] : []))
        }
        syncAssignIcon()
        // Auto-save immediately on dropdown change so switching executor takes effect right away without getting wiped by background polls!
        sel.addEventListener('change',()=>{
          syncAssignIcon()
          const chosen=sel.value
          if(chosen===t.assignee) {
            pendingAssigneeDrafts.delete(t.id)
            return
          }
          pendingAssigneeDrafts.set(t.id,chosen)
          void persistAssignee(chosen,sel)
        })
        const nodeSel=make('select',null,'field select sm')
        nodeSel.dataset.keep='node'
        const optMac=make('option','Mac 本机'); optMac.value='mac'
        const optWin=make('option','Win (win-worker)'); optWin.value='win'
        const matchedP=projectsData.find(p=>p.path===t.repository)
        if(matchedP?.win_supported===false || t.assignee==='alice' || t.assignee==='dot' || t.assignee==='grok' || t.assignee==='cloudbase-image') optWin.disabled=true
        nodeSel.append(optMac,optWin)
        nodeSel.value=t.execution_node==='win' ? 'win' : 'mac'
        nodeSel.addEventListener('change',()=>{
          const nextNode=nodeSel.value
          if(nextNode===(t.execution_node || 'mac')) return
          void runAction(nodeSel,()=>taskAction(t.id,'node',{execution_node:nextNode}),{
            key:`${t.id}:node`,
            ok:()=>`已切换任务执行节点为 ${nodeLabel(nextNode)}`,
            fail:'切换执行节点失败'
          })
        })
        const actionField=(label,...els)=>{const f=make('div',null,'detail-action-field'); f.append(make('span',label,'meta'),...els); return f}
        leftBar.append(actionField('执行者',assignIconSlot,sel),actionField('节点',nodeSel))
        if(!isMedia && sel.value!=='grok' && sel.value!=='cloudbase-image') {
          const repoSel=make('select',null,'field select sm')
          repoSel.dataset.keep='detail-repo'
          const emptyOpt=make('option','未绑仓 (仅工作区)'); emptyOpt.value=''
          repoSel.append(emptyOpt)
          const curRepo=t.repository || ''
          const seenRepoPaths=new Set([''])
          for(const proj of projectsData) {
            if(!proj?.path || seenRepoPaths.has(proj.path)) continue
            if((t.execution_node==='win') && proj.win_supported===false) continue
            seenRepoPaths.add(proj.path)
            const po=make('option',proj.name || proj.path.split('/').pop() || proj.path)
            po.value=proj.path
            repoSel.append(po)
          }
          if(curRepo && !seenRepoPaths.has(curRepo)) {
            const customOpt=make('option',`${curRepo.split('/').pop() || curRepo} (自定义)`)
            customOpt.value=curRepo
            repoSel.append(customOpt)
          }
          repoSel.value=curRepo
          repoSel.addEventListener('change',()=>{
            const nextRepo=repoSel.value
            if(nextRepo===curRepo) return
            void runAction(repoSel,()=>taskAction(t.id,'repository',{repository:nextRepo}),{
              key:`${t.id}:repository`,
              ok:()=>nextRepo ? `已绑定仓库：${nextRepo.split('/').pop() || nextRepo}` : '已清除仓库绑定',
              fail:'切换绑定仓库失败'
            })
          })
          leftBar.append(actionField('仓库',repoSel))
        }
        const mdlSpec=getExecutorModelSpec(sel.value)
        if(mdlSpec && !aliceOnly) {
          const mdlSel=make('select',null,'field select sm')
          mdlSel.dataset.keep='detail-model'
          const dOpt=make('option',mdlSpec.default_model ? `默认 (${mdlSpec.default_model})` : '默认自动优选')
          dOpt.value=''
          mdlSel.append(dOpt)
          const curManual=t.manual_model || (t.spec?.manual_model ? `${t.spec.manual_provider ? t.spec.manual_provider+'/' : ''}${t.spec.manual_model}` : '')
          const seenVals=new Set([''])
          for(const o of (mdlSpec.options || [])) {
            seenVals.add(o.value)
            const optEl=make('option',o.value); optEl.value=o.value
            mdlSel.append(optEl)
          }
          if(curManual && !seenVals.has(curManual)) {
            const extra=make('option',`${curManual} (自定义)`); extra.value=curManual
            mdlSel.append(extra)
          }
          mdlSel.value=curManual || ''
          mdlSel.addEventListener('change',()=>{
            const nextMdl=mdlSel.value
            void runAction(mdlSel,()=>taskAction(t.id,'model',{manual_model:nextMdl}),{
              key:`${t.id}:model`,
              ok:()=>nextMdl ? `已指派执行模型：${nextMdl}` : '已恢复默认自动选模策略',
              fail:'切换执行模型失败'
            })
          })
          leftBar.append(actionField('模型',mdlSel))
        }
      }
      const curEffAssignee=sel ? sel.value : t.assignee
      const isMediaTask=t.task_type==='image' || t.task_type==='video'
      if(!isMediaTask && ['codex','whale','dsh','gemini','claude'].includes(curEffAssignee) && t.waiting_on!=='待门禁确认') {
        const netUnlocked=t.spec?.gate_approval?.approved===true && t.spec?.gate_approval?.allow_network!==false
        const preGateBtn=make('button',netUnlocked ? ':lock: 收回外网门禁' : ':globe: 预授权外网检索','btn ghost sm'); preGateBtn.type='button'
        bindAction(preGateBtn,`${t.id}:answer-question`,()=>taskAction(t.id,'answer-question',{
          decision:netUnlocked ? 'deny' : 'approve',
          auto_dispatch:false,
          note:netUnlocked ? '管理员手动恢复默认离线安全沙箱' : '管理员预授权本任务放开外网与检索门禁'
        }),{
          ok:netUnlocked ? '已恢复默认离线安全沙箱' : '已预授权本任务放开外网与检索门禁',
          fail:'更新外网门禁设置失败'
        })
        leftBar.append(preGateBtn)
      }
      if(t.waiting_on==='排队中') {
        const pauseQueueBtn=make('button','⏸ 暂停排队','btn outline sm'); pauseQueueBtn.type='button'
        bindAction(pauseQueueBtn,`${t.id}:pause`,()=>taskAction(t.id,'pause',{}),{ok:'已暂停排队',fail:'暂停失败'})
        rightBar.append(pauseQueueBtn)
      }
      if(['已暂停','排队中'].includes(t.waiting_on)) {
        const cancelQueuedBtn=make('button','⏹ 终止任务','btn danger sm'); cancelQueuedBtn.type='button'
        cancelQueuedBtn.addEventListener('click',()=>openConfirm({
          title:'确认终止任务',
          desc:`确认终止任务「${t.title}」？终止后将移出调度队列并标记为已终止结案，不再自动执行。`,
          okLabel:'确认终止',
          onConfirm:()=>taskAction(t.id,'cancel',{note:'用户手动终止任务'})
        }))
        rightBar.append(cancelQueuedBtn)
      }
      if(t.waiting_on==='死信待重投') {
        const requeueBtn=make('button','↻ 死信重投','btn primary sm'); requeueBtn.type='button'
        bindAction(requeueBtn,`${t.id}:requeue`,()=>taskAction(t.id,'requeue',{}),{ok:'已清除死信标记，可重新派发',fail:'死信重投失败'})
        rightBar.append(requeueBtn)
      }
      if(!collab?.managed_job && !t.parent_id) {
        const fanBtn=make('button',':zap: 拆分多通道对比','btn outline sm'); fanBtn.type='button'
        fanBtn.addEventListener('click',()=>openConfirm({
          title:'拆分为多通道并行对比生成',
          desc:`将主任务「${t.title}」自动拆分为 CloudBase 混元 + 远端 GPU 双通道子任务，自动继承输入参考图并同时生成以便横向挑图。`,
          okLabel:'确认拆分并开始',
          onConfirm:async()=>{
            await api(`/tasks/${t.id}/fanout`,{method:'POST',body:{strategy:'arena',start_now:true}})
            await refreshTasks()
            await loadTaskDetail(t.id,false)
          }
        }))
        rightBar.append(fanBtn)
      }
      if(t.status==='已分派' && (t.assignee || sel) && !['待门禁确认','死信待重投'].includes(t.waiting_on)) {
        const effectiveAssignee=sel ? sel.value : t.assignee
        const startLbl=t.waiting_on==='已暂停'?'▶ 继续执行':t.waiting_on==='待节点就绪'?'重测节点并启动':t.interrupted?'↻ 重试执行':effectiveAssignee==='alice'?`投递给 ${agentLabel('alice')}`:'▶ 开始执行'
        const startBtn=make('button',startLbl,'btn primary sm'); startBtn.type='button'
        bindAction(startBtn,`${t.id}:dispatch`,async()=>{
          // If user changed dropdown and clicked Start/Retry directly, persist the new assignee first!
          if(sel && sel.value && sel.value!==t.assignee) {
            pendingAssigneeDrafts.delete(t.id)
            await api(`/tasks/${t.id}/assign`,{method:'POST',body:{assignee:sel.value}})
            detailBundleLru.delete(t.id)
          }
          return taskAction(t.id,'dispatch',{resume:t.waiting_on==='已暂停'})
        },{
          ok:res=>res?.waiting_on==='待节点就绪'
            ? `Win 节点尚未就绪，任务保留在 Hub 队列（${res.blocker_detail || '健康检查未通过'}）`
            : ((sel ? sel.value : t.assignee)==='alice'?`已投递给 ${agentLabel('alice')}`:'已开始执行'),
          onError:err=>{
            if(/低于 \$5/.test(err.message || '')) {
              openConfirm({
                title:'共享池余额低于 $5 保护线',
                desc:`当前${providerLabel('codex-pool')}余额低于 $5，确认授权本次任务继续执行（单次上限 $2）？`,
                okLabel:'确认授权并执行',
                successMsg:'已授权并开始执行',
                onConfirm:()=>taskAction(t.id,'dispatch',{confirm_balance:true,resume:t.waiting_on==='已暂停'})
              })
            } else toast(`启动失败：${err.message || '未知错误'}`,'err')
          }
        })
        rightBar.append(startBtn)
      }
      if(leftBar.childElementCount) row.append(leftBar)
      if(rightBar.childElementCount) row.append(rightBar)
      actCard.append(row)
    }

    if(t.status==='执行中' && t.run_state!=='reconciling') {
      const stopRow=make('div',null,'controls')
      if(t.waiting_on==='已暂停') {
        const resumeBtn=make('button','▶ 继续执行','btn primary sm'); resumeBtn.type='button'
        bindAction(resumeBtn,`${t.id}:dispatch`,()=>taskAction(t.id,'dispatch',{resume:true}),{ok:'已继续执行',fail:'继续执行失败'})
        stopRow.append(resumeBtn)
      } else {
        const pauseBtn=make('button','⏸ 暂停执行','btn outline sm'); pauseBtn.type='button'
        bindAction(pauseBtn,`${t.id}:pause`,()=>taskAction(t.id,'pause',{}),{ok:'⏸ 任务已暂停，可随时点击「继续执行」恢复运行',fail:'暂停失败'})
        stopRow.append(pauseBtn)
      }
      const cancelBtn=make('button','⏹ 终止任务','btn danger sm'); cancelBtn.type='button'
      cancelBtn.addEventListener('click',()=>openConfirm({
        title:'确认终止正在执行的任务',
        desc:`确认立即终止任务「${t.title}」？系统将立即中断当前进程、吊销短期网关凭证并结案停止。`,
        okLabel:'确认立即终止',
        onConfirm:async()=>{
          await taskAction(t.id,'cancel',{note:'用户手动终止执行中的任务'})
          toast('⏹ 任务已终止','ok')
        }
      }))
      const unstartedKids=(Array.isArray(t.children) && t.children.length ? t.children : tasksData.filter(x=>x.parent_id===t.id))
        .filter(c=>!c.managed_job && c.status==='已分派' && c.assignee && c.waiting_on!=='待门禁确认')
      if(unstartedKids.length>0) {
        const recoverKidsBtn=make('button',`▶ 恢复启动未运行子分支 (${unstartedKids.length})`,'btn primary sm'); recoverKidsBtn.type='button'
        bindAction(recoverKidsBtn,`${t.id}:recover-kids`,async()=>{
          let okCnt=0
          const errs=[]
          for(const ch of unstartedKids) {
            try {
              await api(`/tasks/${ch.id}/dispatch`,{method:'POST',body:{}})
              okCnt++
            } catch(e) {
              errs.push(`#${ch.id.slice(0,6)}: ${e.message || '启动失败'}`)
            }
          }
          await refreshTasks()
          await loadTaskDetail(t.id,false)
          if(okCnt===0 && errs.length) throw new Error(errs.join('；'))
          return {okCnt,errs}
        },{
          ok:res=>res?.errs?.length
            ? `已启动 ${res.okCnt} 个子分支，其余仍受门禁限制：${res.errs.join('；')}`
            : `已恢复启动 ${unstartedKids.length} 个未运行子分支`,
          fail:'恢复启动子分支失败'
        })
        stopRow.append(recoverKidsBtn)
      }
      stopRow.append(cancelBtn)
      actCard.append(stopRow)
    }

    if(t.status==='执行中' && t.run_state==='reconciling') {
      const noteIn=make('input',null,'field full'); noteIn.placeholder='填写 Magpie 用量核对说明（必填）'; noteIn.dataset.keep='reconcile-note'
      const row=make('div',null,'controls')
      const relBtn=make('button','释放重派','btn primary sm'); relBtn.type='button'
      const clsBtn=make('button','结案打回','btn danger sm'); clsBtn.type='button'
      const needNote=()=>{
        const v=noteIn.value.trim()
        if(!v) {noteIn.focus(); toast('请先填写 Magpie 用量核对说明（必填）','warn')}
        return v
      }
      relBtn.dataset.actionKey=`${t.id}:reconcile`
      clsBtn.dataset.actionKey=`${t.id}:reconcile`
      relBtn.addEventListener('click',()=>{const v=needNote(); if(v) void runAction(relBtn,()=>taskAction(t.id,'reconcile',{decision:'release',note:v}),{key:`${t.id}:reconcile`,ok:'已释放并重新派发',fail:'释放重派失败'})})
      clsBtn.addEventListener('click',()=>{
        const v=needNote()
        if(!v) return
        openConfirm({
          title:'确认结案打回',
          desc:`任务「${t.title}」将按核对说明结案并打回，不再重新派发。`,
          kvCards:[[['决定','✕ 结案打回',true],['核对说明',v,false]]],
          okLabel:'确认结案打回',
          successMsg:'已结案打回',
          onConfirm:()=>taskAction(t.id,'reconcile',{decision:'close',note:v})
        })
      })
      row.append(relBtn,clsBtn)
      actCard.append(make('strong','待对账人工处理'),noteIn,row)
    }

    if(t.status==='执行中' && t.assignee==='alice' && t.run_id) {
      const row=make('div',null,'controls')
      const reBtn=make('button','重新投递飞书','btn outline sm'); reBtn.type='button'
      const directKids=(Array.isArray(t.children) && t.children.length ? t.children : tasksData.filter(x=>x.parent_id===t.id)).filter(x=>!x.managed_job)
      const isParent=directKids.length>0
      const unapprovedKids=directKids.filter(x=>x.status!=='已通过')
      const needsMedia=!isParent && (t.task_type==='image' || t.task_type==='video' || isAliceOnlyTask(t) || Boolean(t.spec?.channel || t.spec?.gpu_target || t.spec?.fanout_parent))
      const hasMediaOut=(t.artifacts || []).some(a=>!a.startsWith('inputs/') && /\.(png|jpe?g|webp|gif|mp4|webm|mov)$/i.test(a))
      const subBlocked=isParent ? unapprovedKids.length>0 : (needsMedia && !hasMediaOut)
      const subBtn=make('button',subBlocked ? (isParent ? `等待子任务通过（剩 ${unapprovedKids.length}/${directKids.length}）` : `等待 ${agentLabel('alice')} 回传产物后可提审`) : '手动提交验收','btn primary sm'); subBtn.type='button'
      subBtn.disabled=subBlocked
      if(subBlocked) subBtn.title=isParent ? '父任务需全部直接子任务验收通过后方可提审' : '生图/生视频通道必须核验到有效图片/视频产物文件后方可放行至待验收'
      bindAction(reBtn,`${t.id}:notify-alice`,()=>taskAction(t.id,'notify-alice',{}),{ok:`已重新投递给 ${agentLabel('alice')}`,fail:'重新投递失败'})
      bindAction(subBtn,`${t.id}:submit`,()=>taskAction(t.id,'submit',{}),{ok:'已提交验收',fail:'提交失败'})
      row.append(reBtn,subBtn)
      actCard.append(row)
    }

    if(t.status==='已通过') {
      const relRunning=t.spec?.release?.state==='running'
      const hasLandTarget=Boolean(t.worktree_path || (t.execution_node==='win' && t.spec?.remote_worktree_path && !t.spec?.release?.commit))
      if(hasLandTarget) {
        const landRow=make('div',null,'controls')
        const landBtn=make('button',relRunning?':clock: 后台静默合入发布中…':':send: 合入主分支并自动编译发布','btn primary sm'); landBtn.type='button'
        landBtn.disabled=relRunning
        landBtn.addEventListener('click',()=>openConfirm({
          title:'确认合入主分支并自动编译发布',
          desc:`将在后台静默执行单测门禁、合入 ${t.repository || '主仓库'} 并自动完成编译打包、本机应用覆盖与远端同步；无需在此等待，发布完成后将自动通知。`,
          okLabel:'确认后台静默发布',
          successMsg:'',
          onConfirm:async()=>{
            requestDesktopNotifPermission()
            await api(`/tasks/${t.id}/land`,{method:'POST',body:{}})
            void Promise.all([refreshTasks(),loadTaskDetail(t.id,false,{background:true})])
          }
        }))
        landRow.append(landBtn)
        actCard.append(landRow)
      } else if((t.repository || t.spec?.release || t.spec?.last_landed) && !relRunning) {
        const relRow=make('div',null,'controls')
        const relBtn=make('button',':refresh: 重新编译打包并同步远端','btn outline sm'); relBtn.type='button'
        bindAction(relBtn,`${t.id}:release`,async()=>{
          requestDesktopNotifPermission()
          await api(`/tasks/${t.id}/release`,{method:'POST',body:{force_build:true}})
          void Promise.all([refreshTasks(),loadTaskDetail(t.id,false,{background:true})])
        },{ok:'',fail:'触发编译发布失败'})
        relRow.append(relBtn)
        actCard.append(relRow)
      }
    }
    const hasTopInlineReview=Boolean(arenaGallery || (selectedDetailTab==='artifacts' && isGenerativeMediaTask(t) && (t.artifacts || []).some(n=>isImageArtifact(n) && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))))
    if(t.status==='待验收' && !hasTopInlineReview) {
      const reviewPicker=makePresetSelector([
        ['交付符合预期，验收通过','✓ 预设：交付符合预期，验收通过'],
        ['静态检查与功能核验通过，准予归档','✓ 预设：静态检查与功能核验通过，准予归档'],
        ['方案/报告结论清晰完整，采纳归档','✓ 预设：方案/报告结论清晰完整，采纳归档'],
        ['结论不够完整，请补充具体代码位置与验证结果','✕ 打回预设：结论不够完整，请补充代码位置与验证结果'],
        ['未覆盖全部要求，请按任务说明补齐遗漏项','✕ 打回预设：未覆盖全部要求，请按说明补齐遗漏项'],
        ['存在报错或测试未通过，请修复后重新交付','✕ 打回预设：存在报错或测试未通过，请修复后重交']
      ],'补充或自定义验收/打回说明…',{keep:'review'})
      const row=make('div',null,'controls')
      const okBtn=make('button','✓ 验收通过','btn primary sm'); okBtn.type='button'
      const rejBtn=make('button','✕ 打回重做','btn danger sm'); rejBtn.type='button'
      okBtn.dataset.actionKey=`${t.id}:review`
      okBtn.addEventListener('click',()=>{
        const note=reviewNoteFor(reviewPicker,'approve')
        if(note===null) return
        approveTask(t,note,body=>t.auto_release_target
          ? taskAction(t.id,'review',body)
          : runAction(okBtn,()=>taskAction(t.id,'review',body),{key:t.id+':review',ok:'已验收通过',fail:'验收失败'}))
      })
      rejBtn.addEventListener('click',()=>{
        const note=reviewNoteFor(reviewPicker,'reject')
        if(note===null) return
        confirmReject(t,note,()=>taskAction(t.id,'review',{decision:'reject',note}))
      })
      row.append(okBtn,rejBtn)
      actCard.append(make('strong','验收意见'),reviewPicker.el,row)
    }

    // Collaboration controls (Dual-blind, Read-only Review, & Third-Party AI Arbiter)
    if(collab && !collab.managed_job && ['待拆解','已分派','待验收'].includes(t.status)) {
      if(collab.blind && t.status!=='待验收') {
        const colRow=make('div',null,'controls')
        const plans=(collab.jobs||[]).filter(j=>j.kind.startsWith('plan-'))
        const bothDone=plans.length===2 && plans.every(j=>['待验收','已通过'].includes(j.status))
        if(plans.length<2) {
          const b=make('button','启动双盲并行方案','btn outline sm'); b.type='button'
          bindAction(b,`${t.id}:collab-plan`,()=>taskAction(t.id,'collaboration',{action:'plan'}),{ok:'双盲方案已启动',fail:'启动双盲失败'})
          colRow.append(b)
        } else if(bothDone && !(collab.jobs||[]).some(j=>j.kind==='merge')) {
          const b=make('button',':zap: 汇总两路方案','btn outline sm'); b.type='button'
          bindAction(b,`${t.id}:collab-merge`,()=>taskAction(t.id,'collaboration',{action:'merge'}),{ok:'已开始汇总两路方案',fail:'汇总失败'})
          colRow.append(b)
        }
        if(colRow.childElementCount) actCard.append(colRow)
      }
      if(collab.review && t.status==='待验收') {
        const revs=(collab.jobs||[]).filter(j=>j.kind==='review')
        const lastRev=revs.at(-1)
        const hasBlockers=Boolean(lastRev && ['待验收','已通过'].includes(lastRev.status) && (lastRev.verdict?.blockers?.length ?? 1)>0)
        const arbs=(collab.jobs||[]).filter(j=>j.kind==='arbiter')
        const lastArb=arbs.at(-1)

        const chkPicker=makePresetSelector([
          ['静态代码审阅与产物核对已完成','检查项：静态代码审阅与产物核对已完成'],
          ['本地单元测试与构建校验已通过','检查项：本地单元测试与构建校验已通过'],
          ['纯方案/调研报告任务，核验结论完整性','检查项：纯方案/调研报告任务，核验结论完整性'],
          ['已按上轮审查建议完成修复并复核','检查项：已按上轮审查建议完成修复并复核']
        ],'自定义本轮检查记录…',{keep:'checks'})

        if(revs.length<2 && lastRev?.status!=='执行中') {
          const revRow=make('div',null,'controls')
          const revBtn=make('button',revs.length===0?'发起只读审查':'再跑第 2 轮复审（可选）','btn outline sm'); revBtn.type='button'
          revBtn.dataset.actionKey=`${t.id}:collab-review`
          revBtn.addEventListener('click',()=>{
            const checks=chkPicker.value()
            if(!checks){chkPicker.focusCustom();toast('请先选择或填写本轮检查记录','warn');return}
            void runAction(revBtn,()=>taskAction(t.id,'collaboration',{action:'review',checks}),{key:`${t.id}:collab-review`,ok:'已发起只读审查',fail:'发起审查失败'})
          })
          revRow.append(revBtn)
          actCard.append(make('strong','只读交付审查'),chkPicker.el,revRow)
        }

        // Third-Party AI Arbiter + Preset Resolution (available immediately whenever any review round has blockers!)
        if(hasBlockers && !collab.resolution) {
          const arbBox=make('div',null,'arbiter-box')
          arbBox.append(
            make('strong','分歧裁决'),
            make('p','无需强制人工逐条研判或跑满两轮：可一键交由独立第三方 AI 裁判复核结案，或下拉选择常规裁决理由直接放行通过。','meta')
          )
          if(lastArb?.arbiter_verdict) {
            const av=lastArb.arbiter_verdict
            const vBanner=make('div',null,'banner'+(av.decision==='approve'?'':' warn'))
            vBanner.append(
              make('strong',`:bot: 第三方裁判建议：${av.decision==='approve'?'放行通过':'打回返修'} —— ${av.headline}`),
              make('p',av.reason || av.action_note || '','meta')
            )
            arbBox.append(vBanner)
          }
          const arbRow=make('div',null,'controls')
          if(lastArb?.arbiter_verdict) {
            const applyBtn=make('button','✓ 一键采纳第三方裁判结论','btn outline sm'); applyBtn.type='button'
            bindAction(applyBtn,`${t.id}:collab-apply`,()=>taskAction(t.id,'collaboration',{action:'apply_arbiter'}),{ok:'已采纳裁判结论',fail:'采纳失败',confirm:()=>applyArbiterConfirm(t,lastArb.arbiter_verdict)})
            arbRow.append(applyBtn)
          }
          if(lastArb?.status!=='执行中') {
            const autoArbBtn=make('button',':bot: 第三方 AI 判定并自动结案','btn outline sm'); autoArbBtn.type='button'
            bindAction(autoArbBtn,`${t.id}:collab-arbiter`,()=>taskAction(t.id,'collaboration',{action:'arbiter',auto_apply:true}),{ok:'已交由第三方 AI 判定并自动结案',fail:'发起判定失败',confirm:()=>arbiterAutoConfirm(t)})
            const suggestArbBtn=make('button',':bot: 仅评估给出建议','btn outline sm'); suggestArbBtn.type='button'
            bindAction(suggestArbBtn,`${t.id}:collab-arbiter`,()=>taskAction(t.id,'collaboration',{action:'arbiter',auto_apply:false}),{ok:'已请求第三方 AI 给出建议',fail:'发起评估失败'})
            arbRow.append(autoArbBtn,suggestArbBtn)
          } else {
            arbRow.append(statusTag('第三方 AI 裁判评估中…','run',{pulse:true}))
          }
          arbBox.append(arbRow)

          const resPicker=makePresetSelector([
            ['阻断项属架构取舍或已知边界，风险可控，准予放行','裁决预设：架构取舍或已知边界，风险可控，准予放行'],
            ['本任务为只读调研/报告任务，改动建议转后续迭代跟进','裁决预设：只读报告任务，改动建议转后续迭代跟进'],
            ['沙箱只读环境限制未执行 Git/测试，已在宿主机核实无误','裁决预设：沙箱只读限制未跑命令，宿主机已核实无误'],
            ['所提项属低优先级优化建议，不构成交付阻断，准予通过','裁决预设：属低优优化建议，不构成阻断，准予通过']
          ],'自定义裁决理由…',{keep:'resolve'})
          const resRow=make('div',null,'controls')
          const resApproveBtn=make('button','✓ 裁决放行并直接通过','btn outline sm'); resApproveBtn.type='button'
          resApproveBtn.dataset.actionKey=`${t.id}:collab-resolve`
          resApproveBtn.addEventListener('click',()=>{
            const note=resPicker.value()
            if(!note){resPicker.focusCustom();toast('请先选择或填写裁决理由','warn');return}
            const checks=chkPicker.value() || '已核对当前交付'
            openConfirm({
              title:'确认裁决放行并直接通过',
              desc:`任务「${t.title}」将跳过剩余审查，按以下裁决理由直接验收通过。`,
              kvCards:[[['决定','✓ 裁决放行 + 直接通过',false],['裁决理由',note,false],['检查记录',checks,false]]],
              okLabel:'确认放行并通过',
              successMsg:'已裁决放行并通过',
              onConfirm:()=>taskAction(t.id,'collaboration',{action:'resolve',note,checks,approve_now:true})
            })
          })
          resRow.append(resApproveBtn)
          arbBox.append(resPicker.el,resRow)
          actCard.append(arbBox)
        }
      }
    }
    if(actCard.childElementCount) {
      if(t.status==='待验收') {
        actCard.classList.add('detail-decision-card')
        decisionSlot.append(make('div',':flag: 待你验收：确认交付后验收通过，或填写意见打回（产物与 Diff 见下方）','detail-decision-head'),actCard)
      } else card.append(actCard)
    }
  }
  if(!decisionSlot.childElementCount) decisionSlot.remove()

  // Inspector Sub-tabs (Exclude TASK.md, inputs/ reference images, and .thumbs/ internal cache from output artifacts!)
  const artifacts=(t.artifacts || []).filter(n=>n!=='TASK.md' && !n.startsWith('inputs/') && !n.startsWith('.thumbs/'))
  const diffCount=diff?.summary?.changed_files ?? t.diff_summary?.changed_files ?? 0
  const subTabs=make('div',null,'sub-tabs')
  subTabs.setAttribute('role','tablist')
  subTabs.setAttribute('aria-label','任务详情分区')
  for(const [id,lbl] of [
    ['artifacts',`产物清单 (${artifacts.length})`],
    ['diff',`代码 Diff (${diffCount})`],
    ['logs','实时日志与进度'],
    ['timeline',`事件时间线 (${events.length})`]
  ]) {
    const b=make('button',lbl,'sub-tab'); b.type='button'
    const on=selectedDetailTab===id
    b.setAttribute('role','tab')
    b.dataset.subTab=id
    b.setAttribute('aria-selected',String(on))
    b.tabIndex=on ? 0 : -1
    b.addEventListener('click',()=>{selectedDetailTab=id;saveWorkbenchState();renderDetailPane()})
    subTabs.append(b)
  }
  bindTablistKeys(subTabs,'.sub-tab',b=>{
    const id=b.dataset.subTab
    if(!id) return
    selectedDetailTab=id
    saveWorkbenchState()
    renderDetailPane()
    get('task-detail').querySelector(`.sub-tab[data-sub-tab="${id}"]`)?.focus({preventScroll:true})
  })
  card.append(subTabs)

  // Sub-tab Content
  if(selectedDetailTab==='artifacts') {
    const totalShownCount=manifest?.entries?.length || artifacts.length
    if(!totalShownCount) {
      card.append(make('div','当前暂无输出产物文件','empty'))
    } else {
      const packageItems=Array.isArray(manifest?.packages)
        ? manifest.packages
        : artifacts.filter(a=>Boolean(classifyPackageClient(a))).map(a=>({name:a,file_name:a.split('/').pop() || a}))
      const pkgCard=renderPackageDeliverablesCard(t,packageItems)
      if(pkgCard) card.append(pkgCard)

      const selectArtifactForPreview=async name=>{
        detailCache.artifactName=name
        if(isImageArtifact(name)) detailCache.artifactPreview={name,binary:true,image:true,svg:isSvgArtifact(name)}
        else if(isVideoArtifact(name)) detailCache.artifactPreview={name,binary:true,video:true}
        else if(classifyPackageClient(name)) detailCache.artifactPreview={name,binary:true,package:true}
        else {
          const artKey=`${t.id}:${t.status_version}:${name}`
          if(artifactTextCache.has(artKey)) {
            detailCache.artifactPreview=artifactTextCache.get(artKey)
          } else {
            const loaded=await api(`${taskApiPrefix()}/${t.id}/artifact?name=${encodeURIComponent(name)}`).catch(()=>null)
            if(loaded && ['待验收','已通过','已打回'].includes(t.status)) putBoundedMap(artifactTextCache,artKey,loaded,48)
            detailCache.artifactPreview=loaded
          }
        }
        renderDetailPane()
      }

      const videoArtifacts=artifacts.filter(isVideoArtifact)
      const imageArtifacts=artifacts.filter(isImageArtifact)
      const generativeMode=isGenerativeMediaTask(t)

      if(generativeMode) {
        const singleLightboxItems=imageArtifacts.map((imgName,i)=>{
          const shortName=imgName.split('/').pop() || imgName
          return {
            sourceTaskId:t.id,
            artifact:imgName,
            rawUrl:`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(imgName)}`,
            label:`#${String(i+1).padStart(2,'0')} · ${shortName}`
          }
        })
        if(videoArtifacts.length) {
          ensureMediaSelectionState(t)
          const vidSection=make('div',null,'img-gallery-section')
          vidSection.append(make('div',`视频产物预览（共 ${videoArtifacts.length} 段 · 按需流式加载，离屏自动暂停）`,'meta'))
          if(!arenaGallery && !imageArtifacts.length) {
            const singleVidSelectable=videoArtifacts.map(vidName=>({source_task_id:t.id,artifact:vidName}))
            vidSection.append(renderMediaArchiveToolbar(t,singleVidSelectable,canExec,archives,{mediaUnit:'段',hideScoreFilter:true}))
          }
          const vGrid=make('div',null,'lvp-grid')
          videoArtifacts.forEach((vidName,vIdx)=>{
            const shortName=vidName.split('/').pop() || vidName
            const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(vidName)}`
            vGrid.append(createLightweightVideoPlayer({
              sourceTaskId:t.id,
              artifact:vidName,
              rawUrl,
              caption:`#${String(vIdx+1).padStart(2,'0')} · ${shortName}`,
              selectable:true
            }))
          })
          vidSection.append(vGrid)
          card.append(vidSection)
        }
        if(imageArtifacts.length) {
          ensureMediaSelectionState(t)
          const galleryWrap=make('div',null,'img-gallery-section')
          galleryWrap.append(make('div',`图片产物预览（共 ${imageArtifacts.length} 张 · 点击放大支持翻页与左右滑动，勾选选片定稿后可直接一步验收）`,'meta'))
          if(!arenaGallery) {
            const singleSelectable=[...videoArtifacts,...imageArtifacts].map(mName=>({source_task_id:t.id,artifact:mName}))
            galleryWrap.append(renderMediaArchiveToolbar(t,singleSelectable,canExec,archives))
          }
          const gallery=make('div',null,'img-gallery')
          imageArtifacts.forEach((imgName,i)=>{
            const shortName=imgName.split('/').pop() || imgName
            const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(imgName)}`
            gallery.append(makeSelectableThumbCard({
              sourceTaskId:t.id,
              artifact:imgName,
              rawUrl,
              caption:`#${String(i+1).padStart(2,'0')} · ${shortName}`,
              canExec,
              parentTask:t,
              lightboxItems:singleLightboxItems,
              lightboxIndex:i
            }))
          })
          galleryWrap.append(gallery)
          card.append(galleryWrap)
        }
        const nonMediaArts=artifacts.filter(n=>!isImageArtifact(n) && !isVideoArtifact(n) && !classifyPackageClient(n))
        if(nonMediaArts.length) {
          const picker=make('div',null,'chips')
          for(const name of nonMediaArts) {
            const b=make('button',name,'chip artifact-chip'); b.type='button'
            b.setAttribute('aria-pressed',String(name===artifactName))
            b.addEventListener('click',()=>void selectArtifactForPreview(name))
            picker.append(b)
          }
          card.append(picker)
        }
      } else {
        // Regular R&D / General Task: NO image scoring or selection toolbar — list plain R&D image resources + Git-style colored file tree!
        const plainLightboxItems=imageArtifacts.map(imgName=>({
          sourceTaskId:t.id,
          artifact:imgName,
          rawUrl:`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(imgName)}`,
          label:imgName,
          plainAsset:true
        }))
        if(imageArtifacts.length) {
          const imgDetails=document.createElement('details')
          imgDetails.className='rd-img-list-card'
          const rdImgKey=`rd-imgs:${t.id}`
          const savedOpen=detailUiState.get(rdImgKey)
          imgDetails.open=savedOpen!==undefined ? savedOpen : imageArtifacts.length<=8
          imgDetails.addEventListener('toggle',()=>detailUiState.set(rdImgKey,imgDetails.open))
          const imgSum=document.createElement('summary')
          imgSum.className='rd-img-summary'
          imgSum.append(
            make('span',`:image: 研发图片资源清单（共 ${imageArtifacts.length} 项 · 点击直接查看原图，不做生图打分）`),
            make('span',imgDetails.open?'收起':'展开罗列','meta mono')
          )
          imgDetails.addEventListener('toggle',()=>{
            imgSum.lastChild.textContent=imgDetails.open?'收起':'展开罗列'
          })
          const listWrap=make('div',null,'rd-img-list')
          imageArtifacts.forEach((imgName,idx)=>{
            const row=make('button',null,'rd-img-item'+(artifactName===imgName?' active':''))
            row.type='button'
            const fmt=imageFormatBadge(imgName)
            row.append(
              make('span',':image:','rd-img-ic'),
              make('span',imgName,'mono rd-img-path'),
              make('span',fmt,'img-format-badge'+(isSvgArtifact(imgName)?' is-svg':'')),
              make('span','预览大图','meta')
            )
            row.addEventListener('click',()=>openLightbox(plainLightboxItems,idx,false,row))
            listWrap.append(row)
          })
          imgDetails.append(imgSum,listWrap)
          card.append(imgDetails)
        }

        card.append(renderGitArtifactTree(t,manifest,artifacts,artifactName,name=>{void selectArtifactForPreview(name)}))
      }

      // Active File Preview Area
      if(artifactName && isImageArtifact(artifactName) && !generativeMode) {
        const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(artifactName)}`
        const isSvg=isSvgArtifact(artifactName)
        const isTranscode=isPreviewTranscodeImageArtifact(artifactName)
        const fmt=imageFormatBadge(artifactName)
        const bgStateKey='img-preview-bg'
        const bgMode=detailUiState.get(bgStateKey) || 'checker'
        const svgViewKey=`svg-view:${t.id}:${artifactName}`
        const svgViewMode=isSvg ? (detailUiState.get(svgViewKey) || 'graphic') : 'graphic'
        const plainItems=imageArtifacts.map(imgName=>({
          sourceTaskId:t.id,
          artifact:imgName,
          rawUrl:`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(imgName)}`,
          label:imgName,
          plainAsset:true
        }))
        const openCurrentInLightbox=triggerEl=>{
          const idx=Math.max(0,imageArtifacts.indexOf(artifactName))
          openLightbox(plainItems.length ? plainItems : [{sourceTaskId:t.id,artifact:artifactName,rawUrl,label:artifactName,plainAsset:true}],idx,false,triggerEl)
        }
        const previewHead=make('div',null,'img-preview-bar')
        const titleWrap=make('div',null,'img-preview-title')
        titleWrap.append(
          make('span',fmt,'img-format-badge'+(isSvg?' is-svg':'')),
          make('span',`图片资源预览 · ${artifactName}`,'meta mono')
        )
        const toolsWrap=make('div',null,'img-preview-tools')
        if(svgViewMode==='graphic') {
          const bgSwitch=make('div',null,'img-bg-switch')
          bgSwitch.setAttribute('role','group')
          bgSwitch.setAttribute('aria-label','图片预览底色')
          for(const [bId,bLabel] of [['checker','棋盘格'],['light','浅底'],['dark','深底']]) {
            const b=make('button',bLabel); b.type='button'
            b.setAttribute('aria-pressed',String(bgMode===bId))
            b.addEventListener('click',()=>{
              detailUiState.set(bgStateKey,bId)
              renderDetailPane()
            })
            bgSwitch.append(b)
          }
          toolsWrap.append(bgSwitch)
        }
        if(isSvg) {
          const modeSwitch=make('div',null,'img-bg-switch')
          modeSwitch.setAttribute('role','group')
          modeSwitch.setAttribute('aria-label','SVG 视图切换')
          for(const [mId,mLabel] of [['graphic','图形预览'],['source','XML 源码']]) {
            const b=make('button',mLabel); b.type='button'
            b.setAttribute('aria-pressed',String(svgViewMode===mId))
            b.addEventListener('click',()=>{
              detailUiState.set(svgViewKey,mId)
              renderDetailPane()
            })
            modeSwitch.append(b)
          }
          toolsWrap.append(modeSwitch)
        }
        const fsBtn=make('button','全屏预览','btn outline sm'); fsBtn.type='button'
        fsBtn.addEventListener('click',()=>openCurrentInLightbox(fsBtn))
        const dlBtn=make('a',':download: 下载此图片','btn outline sm')
        dlBtn.href=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/download?name=${encodeURIComponent(artifactName)}`
        dlBtn.download=artifactName.split('/').pop() || 'image'
        toolsWrap.append(fsBtn,dlBtn)
        previewHead.append(titleWrap,toolsWrap)
        if(isSvg && svgViewMode==='source') {
          const artKey=`${t.id}:${t.status_version}:${artifactName}`
          const cached=artifactTextCache.get(artKey)
          if(cached) {
            const txt=cached.binary
              ? '无法以 UTF-8 文本形式解析该 SVG 文件，请点击上方「下载此图片」查看。'
              : (cached.preview || '(空 SVG 文件)')+(cached.truncated ? '\n\n/* 仅展示前 64 KiB，完整源码请下载原文件 */' : '')
            card.append(previewHead,keepEl(make('pre',txt,'code-box'),'artifact-pre'))
          } else {
            card.append(previewHead,keepEl(make('pre','正在读取 SVG XML 源码…','code-box'),'artifact-pre'))
            if(!svgSourcePendingKeys.has(artKey)) {
              svgSourcePendingKeys.add(artKey)
              void api(`${taskApiPrefix()}/${t.id}/artifact?name=${encodeURIComponent(artifactName)}`)
                .then(loaded=>{
                  putBoundedMap(artifactTextCache,artKey,loaded || {name:artifactName,binary:false,preview:'(读取 SVG 源码失败)'},48)
                  if(detailCache.id===t.id && detailCache.artifactName===artifactName) renderDetailPane()
                })
                .catch(err=>{
                  putBoundedMap(artifactTextCache,artKey,{name:artifactName,binary:false,preview:`读取 SVG 源码失败：${err?.message || '未知错误'}`},48)
                  if(detailCache.id===t.id && detailCache.artifactName===artifactName) renderDetailPane()
                })
                .finally(()=>svgSourcePendingKeys.delete(artKey))
            }
          }
        } else {
          const fullLink=make('a',null,`img-full-preview bg-${bgMode}`)
          fullLink.href=rawUrl
          fullLink.title='点击打开全屏预览'
          const img=document.createElement('img')
          if(isSvg) img.classList.add('is-svg')
          const displaySrc=previewImageUrlFor(rawUrl,artifactName)
          let triedFallback=isTranscode || isSvg || /\.(gif|ico)$/i.test(artifactName)
          img.src=displaySrc; img.alt=artifactName
          img.addEventListener('error',()=>{
            if(!triedFallback) {
              triedFallback=true
              img.src=`${rawUrl}${rawUrl.includes('?')?'&':'?'}thumb=1`
              return
            }
            img.hidden=true
            if(!fullLink.querySelector('.img-preview-fallback')) {
              const tip=make('div',isTranscode
                ? '当前浏览器不支持直接解码该原图格式，请点击上方「下载此图片」本地查看。'
                : '图片预览加载失败，请点击上方「下载此图片」本地查看。','img-preview-fallback')
              fullLink.append(tip)
            }
          })
          fullLink.append(img)
          fullLink.addEventListener('click',e=>{
            e.preventDefault()
            openCurrentInLightbox(fullLink)
          })
          card.append(previewHead,fullLink)
        }
      } else if(artifactName && isVideoArtifact(artifactName) && (!generativeMode || !videoArtifacts.includes(artifactName))) {
        const rawUrl=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/raw?name=${encodeURIComponent(artifactName)}`
        card.append(createLightweightVideoPlayer({
          sourceTaskId:t.id,
          artifact:artifactName,
          rawUrl,
          caption:artifactName.split('/').pop() || artifactName,
          selectable:false
        }))
      } else if(artifactName && classifyPackageClient(artifactName)) {
        const dlBox=make('div',null,'empty pkg-inline-box')
        dlBox.append(make('span',`独立交付包：${artifactName}`,'mono'))
        const dlBtn=make('a',':download: 立即下载','btn primary sm')
        dlBtn.href=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/download?name=${encodeURIComponent(artifactName)}`
        dlBtn.download=artifactName.split('/').pop() || 'package'
        dlBox.append(dlBtn)
        card.append(dlBox)
      } else if(artifactPreview && !(artifactName && (isVideoArtifact(artifactName) || isImageArtifact(artifactName)))) {
        if(artifactPreview.binary) {
          const binBox=make('div',null,'empty pkg-inline-box')
          binBox.append(make('span',`二进制产物文件：${artifactName}`,'mono'))
          const dlBtn=make('a',':download: 下载文件','btn outline sm')
          dlBtn.href=`/api/dashboard/tasks/${encodeURIComponent(t.id)}/download?name=${encodeURIComponent(artifactName)}`
          dlBtn.download=artifactName?.split('/').pop() || 'artifact'
          binBox.append(dlBtn)
          card.append(binBox)
        } else if(artifactName?.endsWith('.md')) {
          card.append(wrapCollapsibleMd(`Markdown 预览 · ${artifactName}`,artifactPreview.preview || ''))
        } else {
          const codeHead=make('div',null,'section-bar')
          codeHead.append(make('span',`文件预览 · ${artifactName}`,'meta mono'))
          card.append(codeHead,keepEl(make('pre',artifactPreview.preview || '(空文件)','code-box'),'artifact-pre'))
        }
      }
    }
  } else if(selectedDetailTab==='diff') {
    if(!diff?.summary || !diff.files?.length) {
      card.append(make('div',t.worktree_path?'当前 Worktree 暂无代码变更':'非代码仓库任务，无 Git Diff','empty'))
    } else {
      const sum=diff.summary
      card.append(make('p',`共变更 ${sum.changed_files} 个文件 · +${sum.additions} 行 / -${sum.deletions} 行`,'mono'))
      const fl=make('div',null,'diff-files')
      for(const f of diff.files) fl.append(tag(`${f.path} (+${f.additions}/-${f.deletions})`,f.status==='added'?'ok':'info'))
      card.append(fl)
      if(diff.patch) card.append(keepEl(renderDiffPatch(diff.patch),'diff-pre'))
    }
  } else if(selectedDetailTab==='logs') {
    const codexStrip=renderCodexLiveStrip(t,out?.log)
    if(codexStrip) card.append(codexStrip)
    if(out?.progress) {
      card.append(wrapCollapsibleMd('PROGRESS.md（最新进度置顶）',reverseProgressMd(out.progress),{compact:true}))
    }
    const logHead=make('div',null,'section-bar')
    logHead.append(make('span','实时执行日志（东八区时间 · 最新时间排最上 · 自动折叠重复行）','meta'))
    const logPre=keepEl(make('pre',compressLogText(out?.log),'code-box'),'exec-log')
    logPre.dataset.role='exec-log-box'
    const logKey=detailUiKey('exec-log')
    let logExp=detailUiState.get(logKey)===true
    const logBtn=make('button','展开完整高度','btn ghost sm'); logBtn.type='button'
    const applyLog=()=>{logPre.classList.toggle('expanded',logExp);logBtn.textContent=logExp?'恢复限高':'展开完整高度'}
    applyLog()
    logBtn.addEventListener('click',()=>{logExp=!logExp;detailUiState.set(logKey,logExp);applyLog()})
    logHead.append(logBtn)
    card.append(logHead,logPre)
  } else {
    const tl=keepEl(make('div',null,'timeline'),'timeline')
    const reversed=[...events].reverse()
    reversed.forEach((ev,idx)=>{
      const row=make('div',null,'tl-row')
      const dotWrap=make('div',null,'tl-dot-wrap')
      const isPulse=idx===0 && ev.event==='执行中' && t.status==='执行中'
      const dot=make('i',null,`lamp s-${eventTone(ev.event)}${isPulse?' pulse':''}`)
      dotWrap.append(dot)
      row.append(
        dotWrap,
        make('strong',`${ev.event} · ${agentLabel(ev.actor)}`),
        make('span',localTime(ev.ts),'meta mono')
      )
      const detailNode=renderTimelineDetail(ev)
      if(detailNode) row.append(detailNode)
      tl.append(row)
    })
    card.append(tl)
  }

  const snap=snapshotDetailPane(pane)
  pane.replaceChildren(card)
  pane.dataset.taskId=t.id
  restoreDetailPane(pane,snap)
  syncInflightButtons(pane)
  requestAnimationFrame(()=>syncClampedMdSections(pane))
  notifyTheme('detail')
}
get('task-detail').addEventListener('focusout',e=>{
  const pane=get('task-detail')
  if(!pendingDetailRender || pane.contains(e.relatedTarget)) return
  setTimeout(()=>{if(pendingDetailRender && !isEditingDetail(pane)) renderDetailPane()},0)
})

let lastRenderedTasksRef=null
async function refreshTasks() {
  try {
    let nextTasks=tasksData
    if(authMode==='exec') {
      nextTasks=await api('/tasks')
    } else if(authMode==='readonly') {
      const res=await api('/api/dashboard/tasks')
      nextTasks=res===lastRenderedTasksRef ? tasksData : (res.tasks || [])
      if(res!==lastRenderedTasksRef) lastRenderedTasksRef=res
    }
    const unchanged=authMode==='exec' && nextTasks===tasksData && selectedTaskId
    tasksData=nextTasks
    tasksLoadError=null
    evaluateTaskMilestoneNotifications(tasksData)
    if(!selectedTaskId && tasksData.length) {
      const byId=new Map(tasksData.map(t=>[t.id,t]))
      const activeSet=buildActiveQueueSet(tasksData,byId)
      if(pendingRestoreTaskId && byId.has(pendingRestoreTaskId)) {
        selectedTaskId=pendingRestoreTaskId
      } else {
        pendingRestoreTaskId=null
        restoredDetailTab=null
        const origIdx=new Map(tasksData.map((t,i)=>[t.id,i]))
        const scopedPool=tasksData.filter(x=>matchesQueueMode(x,activeSet) && (taskScope==='all' || scopeOf(x)===taskScope))
        const sortedPool=[...scopedPool].sort((a,b)=>compareTasksByLatestTimeDesc(a,b,origIdx))
        const firstRoot=sortedPool.find(x=>!parentOf(x)) || sortedPool[0] || tasksData.find(x=>scopeOf(x)==='mine' && !parentOf(x)) || tasksData[0]
        selectedTaskId=firstRoot?.id || null
      }
      if(selectedTaskId) void loadTaskDetail(selectedTaskId,true)
    } else if(!selectedTaskId) void loadTaskDetail(null)
    if(!unchanged || get('task-tree').querySelector('.list-sync-error')) {
      renderTaskTree({skipIfUnchanged:!get('task-tree').querySelector('.list-sync-error')})
    }
  } catch(err) {
    // U15: never fail silently — show an error state (first load) or a slim retry strip over stale data
    tasksLoadError=err
    renderTaskTree()
  }
}
let tasksLoadError=null

// TAB 2: Hourly Smart Sweep Rendering (User Point 3 + A2 + A3 + v2.2 §3.1-3.3)
function sweepCard(title,tagEl,lines,actions=[],{onIgnore=null}={}) {
  const card=make('article',null,'card'+(onIgnore?' has-ignore':'')), head=make('div',null,'head')
  if(onIgnore) {
    const igBtn=make('button','不再建议','btn ghost sm card-ignore-btn')
    igBtn.type='button'
    igBtn.title='忽略，后续不再给出此建议'
    // U2: "ignore and never suggest again" is irreversible from the UI — confirm first
    igBtn.addEventListener('click',e=>{
      e.stopPropagation()
      openConfirm({
        title:'忽略且不再建议？',
        desc:'忽略后，后续巡检将不再给出这条建议。',
        kvCards:[[['建议',title,false],['动作','忽略 · 不再建议',true]]],
        okLabel:'确认忽略',
        successMsg:'已忽略，后续不再给出此建议',
        onConfirm:()=>onIgnore(igBtn)
      })
    })
    actions.push(igBtn)
  }
  const h3=make('h3',title); h3.title=title
  head.append(h3,tagEl)
  card.append(head,...lines)
  if(actions.length) {const row=make('div',null,'actions');row.append(...actions);card.append(row)}
  return card
}

function renderSweepPayload(payload) {
  lastSweepPayload=payload
  const sweep=payload?.sweep
  const auto=payload?.auto
  const resets=payload?.reset_events || []

  get('sweep-date').textContent=sweep ? localTime(sweep.created_at || Date.now()) : '等待首次巡检'
  const toggle=get('auto-sweep-toggle')
  toggle.checked=Boolean(auto?.enabled)
  toggle.disabled=authMode!=='exec' || Boolean(auto?.tripped)

  const banner=get('auto-sweep-banner')
  if(auto?.tripped) {
    banner.hidden=false
    banner.className='auto-banner tripped'
    banner.replaceChildren(
      make('span',`:alert: 自动执行熔断保护中：${replaceInlineDateTime(auto.trip_reason || '检测到异常')}（已全局停用自动执行）`),
      ...(authMode==='exec' ? [(()=>{
        const b=make('button','解除熔断','btn danger sm'); b.type='button'
        b.addEventListener('click',()=>openConfirm({
          title:'确认解除自动执行熔断',
          desc:'确认已核查对账与计费状态？解除后默认保持手动二次确认模式，你可再按需打开开关。',
          okLabel:'确认解除熔断',
          onConfirm:async()=>{await api('/api/console/sweep/recover',{method:'POST',body:{enableAuto:false}});await refreshSweep()}
        }))
        return b
      })()] : [])
    )
  } else if(auto?.enabled) {
    banner.hidden=false
    banner.className='auto-banner'
    banner.replaceChildren(make('span',`免费池自动执行已开启 · 今日已用 ${format.format(auto.daily_tokens_used||0)} / ${format.format(auto.daily_token_cap||1200000)} tokens`))
  } else {
    banner.hidden=true
  }

  const pendingItems=(sweep?.items || []).filter(i=>i.state==='pending')
  const pendingSugs=(sweep?.suggestions || []).filter(s=>s.state==='pending')
  get('nav-sweep-count').textContent=String(pendingItems.length+pendingSugs.length)

  const sections=get('sweep-sections')
  const out=[]

  // Section 1: Pending Assigned Tasks + Smart Project Suggestions
  const sec1=make('section')
  sec1.append(make('h2',`待启动任务与项目智能建议 · ${pendingItems.length+pendingSugs.length} 项待确认`))
  const grid1=make('div',null,'grid')
  const stateTag={pending:['待确认','info'],dispatched:['已手动启动','ok'],auto_dispatched:['自动执行','ac'],stale:['状态已变化','neu']}

  for(const item of (sweep?.items || [])) {
    const route=`${item.route.provider}/${item.route.model}`
    const [lbl,tone]=stateTag[item.state] || stateTag.stale
    const lines=[make('p',`执行者 ${agentLabel(item.assignee)} · 推荐线路 ${route}`,'meta mono')]
    if(item.repository) lines.push(make('p',`项目 ${item.repository}`,'meta mono'))
    if(item.auto_eligible) lines.push(tag('零现金免费池','ok'))
    const acts=[]
    if(item.state==='pending' && authMode==='exec') {
      const b=make('button','开始执行','btn outline sm'); b.type='button'
      b.addEventListener('click',()=>openConfirm({
        title:'确认开始执行待办任务',
        desc:item.title,
        kvCards:[[['执行者',agentLabel(item.assignee)],['推荐模型',route],...(item.repository ? [['项目目录',item.repository]] : [])]],
        okLabel:'确认开始执行',
        onConfirm:async()=>{
          const res=await api('/api/console/sweep/execute',{method:'POST',body:{sweep_run_id:sweep.id,task_id:item.task_id}})
          await Promise.all([refreshSweep(),refreshTasks()])
          selectedTaskId=res.task_id
        }
      }))
      acts.push(b)
    }
    const openBtn=make('button','查看任务','btn ghost sm'); openBtn.type='button'
    openBtn.addEventListener('click',()=>{clearTaskFilters();selectedTaskId=item.task_id;switchTab('tasks');renderTaskTree();void loadTaskDetail(item.task_id,true);revealDetailOnNarrow()})
    acts.push(openBtn)
    const onIgnore=authMode==='exec' ? async btn=>{
      const res=await api('/api/console/sweep/ignore',{method:'POST',body:{task_id:item.task_id,title:item.title}})
      renderSweepPayload(res)
    } : null
    grid1.append(sweepCard(item.title,tag(lbl,tone),lines,acts,{onIgnore}))
  }

  for(const sug of (sweep?.suggestions || [])) {
    const route=`${sug.route.provider}/${sug.route.model}`
    const done=sug.state==='dispatched'
    const lines=[
      make('p',replaceInlineDateTime(sug.reason),'meta'),
      make('p',`项目 ${sug.project} · ${agentLabel(sug.assignee)} · ${route}`,'meta mono')
    ]
    const acts=[]
    if(!done && authMode==='exec') {
      const b=make('button','开始执行','btn outline sm'); b.type='button'
      b.addEventListener('click',()=>openConfirm({
        title:'确认创建并开始项目建议任务',
        desc:sug.title,
        kvCards:[[['目标项目',sug.repository],['执行说明',sug.description],['执行者',agentLabel(sug.assignee)],['推荐模型',route]]],
        okLabel:'确认创建并执行',
        onConfirm:async()=>{
          const res=await api('/api/console/sweep/execute',{method:'POST',body:{sweep_run_id:sweep.id,suggestion_id:sug.suggestion_id}})
          await Promise.all([refreshSweep(),refreshTasks()])
          clearTaskFilters()
          selectedTaskId=res.task_id
          renderTaskTree()
          switchTab('tasks')
          await loadTaskDetail(res.task_id,true)
        }
      }))
      acts.push(b)
    } else if(sug.task_id) {
      const openBtn=make('button','查看已建任务','btn ghost sm'); openBtn.type='button'
      openBtn.addEventListener('click',()=>{clearTaskFilters();selectedTaskId=sug.task_id;switchTab('tasks');void loadTaskDetail(sug.task_id,true);revealDetailOnNarrow()})
      acts.push(openBtn)
    }
    const onIgnore=!done && authMode==='exec' ? async btn=>{
      const res=await api('/api/console/sweep/ignore',{method:'POST',body:{
        suggestion_id:sug.suggestion_id,
        repository:sug.repository || null,
        title:sug.title
      }})
      renderSweepPayload(res)
    } : null
    grid1.append(sweepCard(sug.title,done?tag('已启动','ok'):tag('智能建议','ac'),lines,acts,{onIgnore}))
  }

  if(!grid1.childElementCount) {
    sec1.append(make('p','当前小时暂无待启动任务或待处理项目建议','empty'))
  } else sec1.append(grid1)
  out.push(sec1)

  // Section 2: Expiring Batches & Surplus Windows
  const sec2=make('section')
  sec2.id='sweep-expiring'
  sec2.append(make('h2','临期赠送批次与充裕周期池提醒'))
  const hints=sweep?.quota_hints || []
  if(!hints.length) {
    sec2.append(make('p','暂无 48h 内临期赠送积分或 ≥50% 充裕订阅窗口提醒','empty'))
  } else {
    const grid2=make('div',null,'grid')
    for(const h of hints) {
      const isExp=h.kind==='expiring_batch' && !isQuarantinedProviderToday(h.provider)
      const matchedAsset=(lastAssetsData?.assets || []).find(a=>a.name===h.title)
      const hCard=sweepCard(h.title,h.kind==='expiring_batch'?tag('临期','warn'):tag('余量充裕','ok'),[make('p',replaceInlineDateTime(h.detail),'meta')])
      if(isExp) {
        const expInfo={
          id:matchedAsset?.id || h.provider || '',
          category:matchedAsset?.category || '',
          name:h.title,
          provider:h.provider || matchedAsset?.provider || '',
          remaining:matchedAsset?.remaining ?? null,
          unit:matchedAsset?.unit || '',
          expiresAt:h.expires_at_utc || matchedAsset?.expires_at || null
        }
        const isImg=classifyExpiringTarget(expInfo)==='image'
        hCard.classList.add('expiring-clickable')
        const cta=make('div',null,'expiring-cta-bar')
        const sweepCtaTxt=`:zap: 点击自动预建${isImg?'图片生成':'代码/创作/评审'}任务`
        const sweepCtaSpan=make('span',sweepCtaTxt); sweepCtaSpan.title=sweepCtaTxt
        cta.append(sweepCtaSpan,make('span','去执行 →','mono'))
        hCard.append(cta)
        const trigger=()=>openExpiringTaskCreator(expInfo)
        hCard.addEventListener('click',trigger)
        makeActivatable(hCard,trigger,{label:`预建临期任务：${h.title}`})
      }
      grid2.append(hCard)
    }
    sec2.append(grid2)
  }
  out.push(sec2)

  // Section 3: Quota Reset Feed (v2.2 §3.3)
  if(resets.length) {
    const sec3=make('section')
    sec3.append(make('h2','外部额度重置事件记录'))
    const grid3=make('div',null,'grid')
    for(const ev of resets) {
      grid3.append(sweepCard(
        `${ev.provider} · ${ev.status==='confirmed'?'已确认重置':'重置预告'}`,
        ev.status==='confirmed'?tag('已刷新重算','ok'):tag('仅记录','info'),
        [make('p',`记录时间 ${localTime(ev.created_at)}${ev.effective_at ? ' · 生效 '+localTime(ev.effective_at) : ''}`,'meta mono')]
      ))
    }
    sec3.append(grid3)
    out.push(sec3)
  }

  sections.replaceChildren(...out)
  renderActionInbox()
  renderQuotaKpis()
}

const RSI_CATEGORY_TONE={
  routing:['路由调优','info'],
  gate:['门禁增强','warn'],
  governance:['规范沉淀','ac'],
  reliability:['稳定容错','err'],
  process:['流程提效','neu']
}
const RSI_TOP_VISIBLE=3
const rsiOpenGroups=new Set()

function renderRsiSecretaryPanel() {
  const panel=get('rsi-secretary-panel')
  const body=get('rsi-body')
  const healthTag=get('rsi-health-tag')
  const subtitle=get('rsi-subtitle')
  const pushBtn=get('rsi-push-brief-btn')
  if(!panel || !body) return

  if(pushBtn) pushBtn.hidden=authMode!=='exec'

  const rsi=lastRsiReport
  const briefWrap=lastSecretaryBrief
  const brief=briefWrap?.brief || null

  if(!rsi && !brief) {
    body.replaceChildren(make('p','暂无系统自检与秘书简报数据，点击「刷新诊断」重新拉取。','meta'))
    return
  }

  const score=rsi?.health_score ?? brief?.health_score ?? 100
  const scoreTone=score>=85 ? 'ok' : score>=60 ? 'warn' : 'err'
  if(healthTag) {
    healthTag.className=`tag s-${scoreTone}`
    healthTag.textContent=`健康分 ${score}`
  }
  if(subtitle) {
    const genAt=rsi?.generated_at || brief?.generated_at
    const d=rsi?.window?.days || rsiWindowDays
    subtitle.textContent=`统计窗口：近 ${d} 天 · 生成于 ${genAt ? localTime(genAt) : '刚刚'} · 建议仅经人工确认后立项，不自动修改线上策略。`
  }

  const grid=make('div',null,'rsi-grid')

  // Left: RSI Health & 7-Category Failure Distribution
  const leftCard=make('div',null,'rsi-subcard')
  const leftHead=make('div',null,'rsi-subhead')
  const fTotal=rsi?.failures?.total ?? 0
  leftHead.append(
    make('h3','七分类运行健康与吞吐'),
    tag(fTotal===0 ? '零失败' : `失败 ${fTotal} 次`, fTotal===0 ? 'ok' : fTotal>=5 ? 'err' : 'warn')
  )
  leftCard.append(leftHead)

  const tp=rsi?.throughput || {}
  const kpiRow=make('div',null,'rsi-kpi-row')
  const fpyVal=tp.first_pass_pct!==null && tp.first_pass_pct!==undefined ? `${tp.first_pass_pct}%` : '—'
  const kpis=[
    ['主单完单',`${tp.completed_count ?? 0} / ${tp.total_created ?? 0}`],
    ['一次通过率',fpyVal],
    ['平均返修',`${tp.avg_rework_rounds ?? 0} 轮`],
    ['避让热点',`${rsi?.quarantine_and_quota?.hotspots?.length ?? 0} 路`]
  ]
  for(const [k,v] of kpis) {
    const cell=make('div',null,'rsi-kpi')
    cell.append(make('span',k,'k'),make('span',v,'v'))
    kpiRow.append(cell)
  }
  leftCard.append(kpiRow)

  const cats=rsi?.failures?.categories || []
  const bar=make('div',null,fTotal===0 ? 'rsi-health-bar clean' : 'rsi-health-bar')
  bar.id='rsi-failure-bars'
  bar.setAttribute('aria-label','失败七分类比例条')
  if(fTotal===0) {
    const okFill=make('i')
    okFill.title='近窗零失败'
    bar.append(okFill)
  } else {
    for(const c of cats) {
      if(!c.count) continue
      const seg=make('i',null,`rsi-health-seg rsi-cat-${c.category}`)
      seg.style.width=`${Math.max(4,c.pct)}%`
      seg.title=`${c.label}: ${c.count} 次 (${c.pct}%)`
      bar.append(seg)
    }
  }
  leftCard.append(bar)

  const legend=make('div',null,'rsi-legend')
  for(const c of cats) {
    const item=make('span',null,`rsi-legend-item rsi-cat-${c.category}${c.count>0?' nonzero':''}`)
    item.append(make('i',null,'rsi-legend-dot'),document.createTextNode(`${c.label} ${c.count}`))
    if(c.top_route || c.top_executor) item.title=`最高关联：${c.top_route || c.top_executor}`
    legend.append(item)
  }
  leftCard.append(legend)

  const hotspots=rsi?.quarantine_and_quota?.hotspots || []
  const clusters=rsi?.review_and_rejects?.clusters || []
  if(hotspots.length || clusters.length) {
    const chips=make('div',null,'rsi-inline-chips')
    for(const h of hotspots.slice(0,2)) {
      chips.append(tag(`避让 ${h.scope_key} (${h.total_fails}次/${h.banned_days}天)`,'warn'))
    }
    for(const cl of clusters.slice(0,2)) {
      chips.append(tag(`根因 ${cl.label} ×${cl.count}`,'info'))
    }
    leftCard.append(chips)
  }
  grid.append(leftCard)

  // Right: Secretary Brief
  const rightCard=make('div',null,'rsi-subcard')
  const rightHead=make('div',null,'rsi-subhead')
  const feishuOn=Boolean(briefWrap?.feishu_configured)
  rightHead.append(
    make('h3','秘书简报（一屏态势）'),
    tag(feishuOn ? '飞书已接入' : '仅控制台展示', feishuOn ? 'ok' : 'neu')
  )
  rightCard.append(rightHead)

  if(brief) {
    const briefTags=make('div',null,'rsi-inline-chips')
    briefTags.append(
      tag(`在途 ${brief.running?.main ?? 0}`,'run'),
      tag(`待验收 ${brief.backlog?.pending_review ?? 0}`,(brief.backlog?.pending_review || 0)>0 ? 'info' : 'neu'),
      tag(`待门禁 ${brief.backlog?.pending_gate_questions ?? 0}`,(brief.backlog?.pending_gate_questions || 0)>0 ? 'warn' : 'neu'),
      tag(`死信 ${brief.alerts?.dead_letters ?? 0}`,(brief.alerts?.dead_letters || 0)>0 ? 'err' : 'neu'),
      tag(`48h 临期 ${brief.expiring_48h?.length ?? 0}`,(brief.expiring_48h?.length || 0)>0 ? 'warn' : 'neu')
    )
    rightCard.append(briefTags)
    const pre=make('pre',brief.text || '暂无简报正文','rsi-brief-text')
    pre.id='rsi-brief-text'
    rightCard.append(pre)
  } else {
    rightCard.append(make('p','暂无秘书简报正文','meta'))
  }
  grid.append(rightCard)

  // Bottom: Actionable Proposals — P0: top 3 by severity stay visible, the rest collapse into one row per category
  const proposals=rsi?.proposals || []
  const propWrap=make('div',null,'rsi-proposals')
  propWrap.id='rsi-proposals-list'
  if(!proposals.length) {
    propWrap.append(make('p','近期系统指标平稳，暂未触发需要立项的自演进建议。','meta'))
  } else {
    const renderProposalRow=p=>{
      const row=make('article',null,'rsi-proposal-item')
      row.dataset.proposalKey=p.proposal_key
      const main=make('div',null,'rsi-proposal-main')
      const titleRow=make('div',null,'rsi-proposal-title')
      const [catLabel,catTone]=RSI_CATEGORY_TONE[p.category] || ['系统优化','neu']
      titleRow.append(
        tag(p.severity==='high' ? '高优' : p.severity==='medium' ? '建议' : '观察', p.severity==='high' ? 'err' : p.severity==='medium' ? 'warn' : 'info'),
        tag(catLabel,catTone),
        make('span',p.title)
      )
      main.append(titleRow,make('p',p.evidence,'meta mono'),make('p',p.summary,'meta'))

      const acts=make('div',null,'rsi-proposal-acts')
      if(p.existing_task_id) {
        acts.append(tag(`已立项 · ${p.existing_task_status || '待拆解'}`,'ok'))
        const openBtn=make('button','查看已立项','btn outline sm')
        openBtn.type='button'
        openBtn.addEventListener('click',()=>{
          clearTaskFilters()
          selectedTaskId=p.existing_task_id
          switchTab('tasks')
          renderTaskTree()
          void loadTaskDetail(p.existing_task_id,true)
          revealDetailOnNarrow()
        })
        acts.append(openBtn)
      } else if(authMode==='exec') {
        const createBtn=make('button','一键立项自迭代','btn outline sm rsi-propose-btn')
        createBtn.type='button'
        createBtn.addEventListener('click',()=>openConfirm({
          title:'确认一键立项自迭代任务',
          desc:p.title,
          kvCards:[[
            ['目标仓库','agent-console（固定绑定）',true],
            ['初始状态','待拆解（需人工分派，不自动改策略）',false],
            ['提案指纹',p.proposal_key,true],
            ['客观证据',p.evidence,false]
          ]],
          okLabel:'确认立项（待拆解）',
          onConfirm:async()=>{
            const res=await api('/api/console/rsi/create-task',{
              method:'POST',
              body:{proposal_key:p.proposal_key,days:rsiWindowDays}
            })
            toast(res.deduplicated ? '已命中未完结同提案任务（幂等复用）' : '已立项为 agent-console 自迭代任务（待拆解）','ok')
            await Promise.all([refreshRsiAndBrief({force:true}),refreshTasks()])
          }
        }))
        acts.append(createBtn)
      } else {
        acts.append(tag('只读模式','neu'))
      }

      row.append(main,acts)
      return row
    }
    const sevRank={high:0,medium:1,low:2}
    const sorted=proposals.map((p,i)=>[p,i])
      .sort((a,b)=>(sevRank[a[0].severity] ?? 3)-(sevRank[b[0].severity] ?? 3) || a[1]-b[1])
      .map(([p])=>p)
    const top=sorted.slice(0,RSI_TOP_VISIBLE), rest=sorted.slice(RSI_TOP_VISIBLE)
    const headRow=make('div',null,'rsi-proposals-head')
    headRow.append(
      make('h3',`自演进提议 · ${proposals.length} 条`),
      make('span',rest.length ? `按优先级展示前 ${top.length} 条，其余 ${rest.length} 条按类别合并` : '按优先级排序','meta')
    )
    propWrap.append(headRow,...top.map(renderProposalRow))
    const byCat=new Map()
    for(const p of rest) {
      if(!byCat.has(p.category)) byCat.set(p.category,[])
      byCat.get(p.category).push(p)
    }
    for(const [cat,list] of byCat) {
      const [catLabel,catTone]=RSI_CATEGORY_TONE[cat] || ['系统优化','neu']
      const group=make('details',null,'rsi-group')
      group.dataset.category=cat || 'other'
      if(rsiOpenGroups.has(group.dataset.category)) group.open=true
      group.addEventListener('toggle',()=>{
        if(group.open) rsiOpenGroups.add(group.dataset.category)
        else rsiOpenGroups.delete(group.dataset.category)
      })
      const summary=make('summary',null,'rsi-group-summary')
      const highCnt=list.filter(p=>p.severity==='high').length
      const filedCnt=list.filter(p=>p.existing_task_id).length
      summary.append(
        make('span','▸','rsi-group-caret'),
        tag(catLabel,catTone),
        make('span',`${list.length} 条同类提议`,'rsi-group-title'),
        make('span',[highCnt ? `高优 ${highCnt}` : '',filedCnt ? `已立项 ${filedCnt}` : '','点击展开逐条处理'].filter(Boolean).join(' · '),'meta')
      )
      const body=make('div',null,'rsi-group-body')
      body.append(...list.map(renderProposalRow))
      group.append(summary,body)
      propWrap.append(group)
    }
  }

  body.replaceChildren(grid,propWrap)
}

async function refreshRsiAndBrief({manual=false,force=false}={}) {
  if(!authMode) return
  if(rsiRefreshInflight && !manual && !force) return rsiRefreshInflight
  const btn=get('rsi-refresh-btn')
  if(manual && btn) busy(btn,true)
  const seq=++rsiRefreshSeq
  const rsiPath=`/api/console/rsi?days=${encodeURIComponent(String(rsiWindowDays))}`
  const briefPath=`/api/console/secretary/brief?days=${encodeURIComponent(String(rsiWindowDays))}`
  if(force || manual) {
    apiEtagCache.delete(rsiPath)
    apiEtagCache.delete(briefPath)
  }
  const run=(async()=>{
    try {
      const [rsiRes,briefRes]=await Promise.allSettled([
        api(rsiPath),
        api(briefPath)
      ])
      if(seq!==rsiRefreshSeq) return
      if(rsiRes.status==='fulfilled') lastRsiReport=rsiRes.value
      if(briefRes.status==='fulfilled') lastSecretaryBrief=briefRes.value
      renderRsiSecretaryPanel()
      if(manual) {
        if(rsiRes.status==='rejected' || briefRes.status==='rejected') {
          const reason=rsiRes.status==='rejected' ? rsiRes.reason : briefRes.reason
          toast(`自检诊断刷新异常：${reason?.message || '网络异常'}`,'warn')
        } else {
          toast('系统自检与秘书简报已刷新','ok',{timeout:2000})
        }
      }
    } catch(err) {
      if(manual) toast(`自检诊断刷新失败：${err?.message || '未知错误'}`,'err')
    } finally {
      if(manual && btn) busy(btn,false)
    }
  })()
  rsiRefreshInflight=run.finally(()=>{if(rsiRefreshInflight===run) rsiRefreshInflight=null})
  return rsiRefreshInflight
}

get('rsi-days-select')?.addEventListener('change',e=>{
  const next=Number(e.target.value)
  if(Number.isInteger(next) && next>=1 && next<=90) {
    rsiWindowDays=next
    void refreshRsiAndBrief({manual:true})
  }
})
get('rsi-refresh-btn')?.addEventListener('click',()=>void refreshRsiAndBrief({manual:true}))
get('rsi-push-brief-btn')?.addEventListener('click',async()=>{
  const btn=get('rsi-push-brief-btn')
  busy(btn,true)
  try {
    const res=await api('/api/console/secretary/brief',{
      method:'POST',
      body:{notify:true,days:rsiWindowDays}
    })
    lastSecretaryBrief=res
    renderRsiSecretaryPanel()
    if(res.notified) {
      toast('秘书简报已推送至飞书','ok')
    } else if(res.notify_status==='unconfigured') {
      toast('未配置飞书通道，简报已在控制台刷新展示','info')
    } else {
      toast(`飞书推送未送达（${res.error || '请检查飞书配置'}），简报已在控制台刷新`,'warn')
    }
  } catch(err) {
    toast(`推送简报失败：${err?.message || '未知错误'}`,'err')
  } finally {busy(btn,false)}
})

let harvesterPanelCtrl=null
async function ensureHarvesterPanel({silent=true}={}) {
  const root=get('harvester-panel-root')
  if(!root) return
  if(!harvesterPanelCtrl) {
    try {
      const mod=await import('/harvester-panel.js')
      harvesterPanelCtrl=mod.mountHarvesterPanel(root,{
        isReadOnly:()=>authMode!=='exec',
        onOpenTask:(hubTaskId)=>{
          switchTab('tasks')
          void refreshTasks().then(()=>selectTaskById(hubTaskId,{reveal:true}))
        },
        onAfterRun:async()=>{await refreshTasks()}
      })
    } catch {return}
  }
  await harvesterPanelCtrl?.refresh?.({silent})
}

async function refreshSweep() {
  void ensureHarvesterPanel({silent:true})
  try {
    const payload=await api('/api/dashboard/sweep')
    get('sweep-status').textContent=''
    if(payload!==lastSweepPayload) renderSweepPayload(payload)
  } catch(err) {
    get('sweep-status').textContent=`智能巡检读取失败：${err?.message || '网络异常'}`
    if(!lastSweepPayload) {
      get('sweep-sections').replaceChildren(errorState(`智能巡检读取失败：${err?.message || '网络异常'}`,()=>void refreshSweep()))
    }
  }
}

get('sweep-poll-now').addEventListener('click',async()=>{
  const btn=get('sweep-poll-now')
  busy(btn,true)
  try {
    if(authMode==='exec') renderSweepPayload(await api('/api/console/sweep/poll',{method:'POST',body:{}}))
    else await refreshSweep()
  } catch(err) {
    toast(`重新巡检失败：${err.message || '未知错误'}`,'err')
  } finally {busy(btn,false)}
})

get('auto-sweep-toggle').addEventListener('change',async e=>{
  const toggle=e.target
  const desired=toggle.checked
  if(desired) {
    // U2: turning on unattended execution needs an explicit confirmation; the switch only flips after success
    toggle.checked=false
    const auto=lastSweepPayload?.auto || {}
    openConfirm({
      title:'开启免费池自动执行？',
      desc:'开启后，落在零现金免费池且预估 ≤12 万 tokens 的已建任务将无需确认自动执行。',
      kvCards:[[['每日上限',`${format.format(auto.daily_token_cap || 1200000)} tokens`,false],['今日已用',`${format.format(auto.daily_tokens_used || 0)} tokens`,false]]],
      okLabel:'确认开启',
      successMsg:'免费池自动执行已开启',
      onConfirm:async()=>{
        await api('/api/console/sweep/auto',{method:'POST',body:{enabled:true}})
        toggle.checked=true
        await refreshSweep()
      }
    })
    return
  }
  try {
    await api('/api/console/sweep/auto',{method:'POST',body:{enabled:false}})
    toast('免费池自动执行已关闭','ok')
    await refreshSweep()
  } catch(err) {
    toggle.checked=!desired
    toast(`切换失败：${err.message || '未知错误'}`,'err')
  }
})

// TAB 3: Live Quota Board Rendering
function metric(label,value,tagEl) {
  const el=make('div',null,'card'), dt=make('dt',label), dd=make('dd'), valSpan=make('span',value,'kpi-val')
  dt.title=label; valSpan.title=String(value ?? '')
  dd.append(valSpan)
  if(tagEl) dd.append(tagEl)
  el.append(dt,dd)
  return el
}
function quotaTags(row) {
  const tags=[{verified:tag('已核验','ok'),stale:tag('读数陈旧','warn')}[row.availability] || tag('未知','neu')]
  if(row.provider==='codex-pool' && row.balance?.unit==='USD' && row.balance.amount<5) tags.push(tag('低余额','err'))
  if(row.expiry_state==='expired') tags.push(tag('已到期','err'))
  else if(row.expiry_state==='expiring') tags.push(tag('临期','warn'))
  else {
    const now=Date.now()
    if(row.expiring_batches.some(b=>{const t=Date.parse(b.expires_at_utc)-now;return t>0 && t<=EXPIRING_WEEK_MS})) tags.push(tag('临期','warn'))
  }
  if(row.needs_relogin) tags.push(tag('需重登','err'))
  if(row.windows.some(w=>w.remaining_pct!==null && w.remaining_pct<20)) tags.push(tag('窗口<20%','err'))
  return tags
}
const tierGroups=[['paid','付费会员'],['free','免费'],['trial','体验试用'],['cash','现金余额'],['unknown','其他渠道']]
const levels=[['ample','充足','ok'],['tight','紧张','warn'],['critical','告急','err'],['unknown','未知','neu']]
const filters={group:'all',level:'all',model:''}
let initialQuotaProbed=false

async function refreshProviderQuota(provider=null,btn=null) {
  const hintEl=get('quota-refresh-hint')
  if(btn) busy(btn,true)
  if(hintEl) hintEl.textContent=provider ? `正在通过 API 刷新 ${provider}…` : '正在调用 API 同步最新余额与状态…'
  try {
    const fresh=await api('/api/console/quotas/refresh',{method:'POST',body:provider?{provider}:{}})
    renderQuotaBoard(fresh)
    if(hintEl) hintEl.textContent='已更新 '+localTime(new Date())
  } catch(err) {
    if(hintEl) hintEl.textContent=err.message || 'API 刷新失败'
  } finally {
    if(btn) busy(btn,false)
  }
}

const ANTIGRAVITY_DISPLAY_MODELS=['Gemini 4 Carbon','Claude Opus 5.5']
const ANTIGRAVITY_POOL_WINDOWS=['Gemini · 5 hours','Gemini · 7 days','Claude & GPT · 5 hours','Claude & GPT · 7 days']
function canonicalAntigravityPoolClient(raw) {
  if(/^Gemini\s*·\s*5\s*hours?\b/i.test(raw)) return 'Gemini · 5 hours'
  if(/^Gemini\s*·\s*(?:7\s*days?|weekly)\b/i.test(raw)) return 'Gemini · 7 days'
  if(/^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*5\s*hours?\b/i.test(raw)) return 'Claude & GPT · 5 hours'
  if(/^Claude(?:\s*(?:&|and)\s*GPT)?\s*·\s*(?:7\s*days?|weekly)\b/i.test(raw)) return 'Claude & GPT · 7 days'
  return null
}
function mergeAntigravityWindowClient(buckets,name,w) {
  const prev=buckets.get(name)
  if(!prev) {
    buckets.set(name,{...w,name})
    return
  }
  const remA=typeof prev.remaining_pct==='number' ? prev.remaining_pct : null
  const remB=typeof w.remaining_pct==='number' ? w.remaining_pct : null
  buckets.set(name,{
    ...prev,
    name,
    remaining_pct:remA===null ? remB : (remB===null ? remA : Math.min(remA,remB)),
    resets_at_utc:prev.resets_at_utc || w.resets_at_utc || null
  })
}
function normalizeAntigravityRowClient(row) {
  if(!row || row.provider!=='antigravity') return row
  const poolBuckets=new Map()
  for(const w of (row.windows || [])) {
    const poolName=canonicalAntigravityPoolClient(String(w?.name || '').trim())
    if(poolName) mergeAntigravityWindowClient(poolBuckets,poolName,w)
  }
  let windows
  if(poolBuckets.size>0) {
    windows=ANTIGRAVITY_POOL_WINDOWS.map(n=>poolBuckets.get(n)).filter(Boolean)
  } else {
    const buckets=new Map()
    for(const w of (row.windows || [])) {
      const raw=String(w?.name || '').trim()
      let name=null
      if(/^Gemini\s*4\s*Carbon\b/i.test(raw)) name='Gemini 4 Carbon'
      else if(/^Claude\s*Opus\s*5\.5\b/i.test(raw)) name='Claude Opus 5.5'
      if(name) mergeAntigravityWindowClient(buckets,name,w)
    }
    windows=ANTIGRAVITY_DISPLAY_MODELS.map(n=>buckets.get(n)).filter(Boolean)
  }
  const pcts=windows.map(w=>w.remaining_pct).filter(p=>typeof p==='number')
  const level=row.availability==='unknown' || !pcts.length ? row.level
    : Math.min(...pcts)>=50 ? 'ample' : Math.min(...pcts)>=20 ? 'tight' : 'critical'
  return {...row,windows,level}
}

function quotaMeter(pct,unknownLabel) {
  if(!Number.isFinite(pct)) return make('div',unknownLabel,'quota-unknown')
  const bar=make('div',null,`bar s-${meterTone(pct)}`), fill=make('i')
  bar.append(fill)
  requestAnimationFrame(()=>fill.style.setProperty('width',Math.max(0,Math.min(100,pct))+'%'))
  return bar
}
function providerCard(rawRow,models) {
  const row=normalizeAntigravityRowClient(rawRow)
  const quarantined=isQuarantinedProviderToday(row.provider)
  const card=make('article',null,'card aligned-card')
  const head=make('div',null,'head')
  const titleWrap=make('div',null,'provider-head-title')
  const pIcon=agentIconEl(row.provider,{size:20})
  if(pIcon) titleWrap.append(pIcon)
  const h3=make('h3',row.name); h3.title=row.name
  titleWrap.append(h3)
  head.append(titleWrap,make('span',row.account || '未识别账号','account'+(row.account?'':' none')))

  const tags=make('div',null,'card-slot-tags')
  if(row.tier_label) tags.append(tag(row.tier_label,row.tier_group==='paid'?'ac':'info'))
  const lv=levels.find(l=>l[0]===row.level)
  if(lv && lv[0]!=='unknown') tags.append(tag(lv[1],lv[2]))
  for(const tg of quotaTags(row).slice(0,3)) tags.append(tg)
  if(quarantined) tags.append(tag('今日已避让','warn'))
  tags.title=[...tags.children].map(el=>el.textContent).join(' · ')

  const subMeta=make('div',null,'balance')
  if(row.balance) {
    subMeta.append(make('span',`${row.provider} · 余额`,'meta mono'),make('strong',`${count(row.balance.amount)} ${row.balance.unit}`),make('span','读数 '+time(row.provider_read_at),'meta mono'))
  } else {
    subMeta.append(make('span',row.provider,'meta mono'),make('span',`读数 ${time(row.provider_read_at)}`,'meta mono'))
  }

  const maxWins=row.provider==='antigravity' ? 4 : 2
  const shownWins=row.windows.slice(0,maxWins)
  const meterSlot=make('div',null,'card-slot-meter'+(shownWins.length>2 ? ' meter-grid-2' : ''))
  if(shownWins.length) {
    for(const win of shownWins) {
      const w=make('div',null,'win'), line=make('div',null,'line')
      const dispName=shownWins.length>2 ? win.name.replace(/\b5\s*hours\b/i,'5h').replace(/\b7\s*days\b/i,'7d') : win.name
      const nameEl=make('span',dispName); nameEl.title=win.name
      line.append(nameEl)
      if(Number.isFinite(win.remaining_pct)) line.append(make('span',`${count(win.remaining_pct)}%`,'win-pct'))
      w.append(line,quotaMeter(win.remaining_pct,'余量比例未知'))
      if(win.resets_at_utc) {
        const fullReset=time(win.resets_at_utc)
        const shortReset=shownWins.length>2 ? fullReset.replace(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2}):\d{2}$/,'$1') : fullReset
        const resetEl=make('span','重置 '+shortReset,'meta mono'); resetEl.title='重置 '+fullReset
        w.append(resetEl)
      }
      meterSlot.append(w)
    }
  } else {
    const w=make('div',null,'win'), line=make('div',null,'line')
    line.append(make('span',row.balance ? '按量/余额渠道' : '固定窗口未公开'),make('span',row.availability==='verified'?'可用':'待核'))
    w.append(line,quotaMeter(null,'余量比例未知'))
    meterSlot.append(w)
  }

  let soonBatch=null
  const validitySlot=make('div',null,'card-slot-validity')
  if(row.expiring_batches.length) {
    const batch=row.expiring_batches[0]
    const diff=Date.parse(batch.expires_at_utc)-Date.now()
    const soon=diff>0 && diff<=EXPIRING_WEEK_MS
    if(soon && batch.remaining_amount>0) soonBatch=batch
    const b=make('div',null,`batch s-${soon?'warn':'info'}`)
    b.append(make('i',null,'lamp'),document.createTextNode(`赠送余量 ${count(batch.remaining_amount)} ${batch.unit || ''} · 到期 ${time(batch.expires_at_utc)}`))
    validitySlot.append(b)
  } else if(row.expiry_at_utc) {
    const b=make('div',null,`batch s-${row.expiry_state==='expired'?'err':'warn'}`)
    b.append(make('i',null,'lamp'),document.createTextNode(`到期 ${time(row.expiry_at_utc)}`))
    validitySlot.append(b)
  } else {
    const hideModelsLine=row.provider==='antigravity'
    validitySlot.append(make('span',(!hideModelsLine && models?.length) ? `${models.length} 个模型 · ${models.slice(0,3).join('、')}${models.length>3?' …':''}` : '长期有效 / 周期刷新','meta'))
  }

  const footSlot=make('div',null,'card-slot-foot')
  if(row.status_note) {
    const warnTone=Boolean(row.needs_relogin || row.expiry_state==='expired')
    footSlot.append(make('div',replaceInlineDateTime(row.status_note),'quota-note'+(warnTone?' warn':'')))
  }
  const acts=[]
  if(row.needs_relogin && authMode==='exec') {
    const loginBtn=make('button','重新登录','btn danger sm'); loginBtn.type='button'
    loginBtn.addEventListener('click',e=>{
      e.stopPropagation()
      void runAction(loginBtn,async()=>{
        const info=await api('/api/console/quotas/relogin',{method:'POST',body:{provider:row.provider,open_app:true}})
        const cmd=info.command || `打开 Magpie 更新 ${row.provider} 密钥`
        openConfirm({
          title:`重新登录 · ${row.name}`,
          desc:info.opened_app
            ? '已在 Mac 前台唤起 Magpie 客户端，请在 Magpie 对应渠道完成登录或更新密钥；也可使用下方终端命令完成授权。'
            : '请在 Mac 的 Magpie 客户端或终端中完成登录或更新 API 密钥。',
          meta:`终端登录命令：${cmd}`,
          okLabel:'已完成登录，立即重测',
          onConfirm:async()=>{
            if(info.command && navigator.clipboard?.writeText) {
              try {await navigator.clipboard.writeText(info.command)} catch {}
            }
            await refreshProviderQuota(row.provider)
          }
        })
      },{key:`quota:${row.provider}:relogin`,fail:'唤起重新登录失败'})
    })
    acts.push(loginBtn)
  }
  if(row.tier_group==='cash' || row.tier_group==='unknown' || row.availability!=='verified' || row.needs_relogin) {
    const refBtn=make('button','刷新状态','btn ghost sm'); refBtn.type='button'
    refBtn.addEventListener('click',e=>{e.stopPropagation(); void refreshProviderQuota(row.provider,refBtn)})
    acts.push(refBtn)
  }
  if(acts.length) {
    const actRow=make('div',null,'actions')
    actRow.append(...acts)
    footSlot.append(actRow)
  }
  const isExpiringCard=(row.expiry_state==='expiring' || Boolean(soonBatch)) && row.expiry_state!=='expired' && !row.needs_relogin
  if(isExpiringCard) {
    const expInfo={
      id:row.provider,
      category:'llm',
      name:row.name || row.provider,
      provider:row.provider,
      models:models || [],
      remaining:soonBatch?.remaining_amount ?? row.balance?.amount ?? null,
      unit:soonBatch?.unit ?? row.balance?.unit ?? '',
      expiresAt:soonBatch?.expires_at_utc || row.expiry_at_utc || null
    }
    const isImg=classifyExpiringTarget(expInfo)==='image'
    card.classList.add('expiring-clickable')
    const cta=make('div',null,'expiring-cta-bar')
    const ctaText=quarantined
      ? `:zap: 7天内临期（曾限流）· 点击先做解封验证再执行`
      : `:zap: 7天内临期 · 点击预建${isImg?'图片生成':'代码/创作/评审'}任务`
    const ctaSpan=make('span',ctaText); ctaSpan.title=ctaText
    cta.append(ctaSpan,make('span','去执行 →','mono'))
    footSlot.append(cta)
    const openExp=()=>openExpiringTaskCreator(expInfo)
    card.addEventListener('click',openExp)
    makeActivatable(card,openExp,{label:`预建临期任务：${expInfo.name}`})
  }
  card.append(head,tags,subMeta,meterSlot,validitySlot,footSlot)
  return card
}

// U16: update quota filter chips in place whenever the chip key list is unchanged, preserving keyboard focus
function syncChipsInPlace(container,defs) {
  const existing=[...container.children]
  const same=existing.length===defs.length && defs.every((d,i)=>existing[i]?.dataset?.chipKey===d.key)
  if(same) {
    defs.forEach((d,i)=>{
      const b=existing[i]
      b.setAttribute('aria-pressed',String(d.pressed))
      const cntEl=b.querySelector('.n')
      if(cntEl && d.cnt!=null) cntEl.textContent=String(d.cnt)
    })
    return
  }
  container.replaceChildren(...defs.map(d=>{
    const b=make('button',d.label,'chip'); b.type='button'; b.dataset.chipKey=d.key
    b.setAttribute('aria-pressed',String(d.pressed))
    if(d.cnt!=null) b.append(make('span',d.cnt,'n'))
    b.addEventListener('click',d.onClick)
    return b
  }))
}
let lastModelListKey=''
let quotaModelDebounce=null

function isExpiredOrInvalidQuotaRowClient(r,nowMs=Date.now()) {
  if(!r || typeof r!=='object') return true
  const wins=Array.isArray(r.windows) ? r.windows : []
  if(r.provider_off===true && !(r.balance?.amount>0) && !wins.length) return true
  if(r.expiry_state==='expired' || r.expired_plan===true) return true
  if(r.active_until_utc) {
    const until=Date.parse(r.active_until_utc)
    if(Number.isFinite(until) && until<Date.parse('9000-01-01T00:00:00Z') && until<=nowMs) return true
  }
  if(r.provider==='antigravity' && r.healthy===false && r.availability==='unknown' && !wins.length && !r.needs_relogin) return true
  if(r.tier_group==='paid') return false
  if(r.healthy===false) return true
  if(r.needs_relogin===true && r.availability!=='verified') return true
  if(r.balance && Number.isFinite(r.balance.amount) && r.balance.amount<=0 &&
     !wins.some(w=>typeof w?.remaining_pct==='number' && w.remaining_pct>0)) return true
  const pctWins=wins.filter(w=>typeof w?.remaining_pct==='number')
  if(pctWins.length>0 && pctWins.every(w=>w.remaining_pct<=0) &&
     !wins.some(w=>Boolean(w?.resets_at_utc) || (typeof w?.duration_seconds==='number' && w.duration_seconds>0)) &&
     !(r.balance?.amount>0)) return true
  if(r.models_count===0 && !r.balance && !wins.length) return true
  return false
}

function renderQuotas() {
  const data=lastQuotaData; if(!data) return
  const nowMs=Date.now()
  const catalog=new Map(data.providers.map(p=>[p.id,p.id==='antigravity' ? [...ANTIGRAVITY_DISPLAY_MODELS] : (p.models || [])]))
  const allRows=data.rows.map(normalizeAntigravityRowClient)
  const rows=allRows.filter(r=>!isExpiredOrInvalidQuotaRowClient(r,nowMs)).map(r=>({
    ...r,
    expiring_batches:(r.expiring_batches || []).filter(b=>!b?.expires_at_utc || !Number.isFinite(Date.parse(b.expires_at_utc)) || Date.parse(b.expires_at_utc)>nowMs)
  }))
  const filteredExpired=(Number(data.filtered_expired_count) || 0)+(allRows.length-rows.length)
  const urgentCount=rows.filter(r=>r.tier_group!=='paid' && r.expiry_state==='expiring').length
  syncChipsInPlace(get('f-group'),[
    {key:'all',label:'全部',cnt:rows.length,pressed:filters.group==='all',onClick:()=>{filters.group='all';renderQuotas()}},
    ...(urgentCount>0 ? [{key:'urgent',label:'临期优先',cnt:urgentCount,pressed:filters.group==='urgent',onClick:()=>{filters.group='urgent';renderQuotas()}}] : []),
    ...tierGroups.filter(([id])=>rows.some(r=>r.tier_group===id)).map(([id,label])=>({
      key:id,label,cnt:rows.filter(r=>r.tier_group===id).length,pressed:filters.group===id,onClick:()=>{filters.group=id;renderQuotas()}
    }))
  ])
  syncChipsInPlace(get('f-level'),[
    {key:'all',label:'全部余量',cnt:null,pressed:filters.level==='all',onClick:()=>{filters.level='all';renderQuotas()}},
    ...levels.map(([id,label])=>({
      key:id,label,cnt:rows.filter(r=>r.level===id).length,pressed:filters.level===id,onClick:()=>{filters.level=id;renderQuotas()}
    }))
  ])
  // U16: only rebuild <datalist> when the underlying model catalog actually changes
  const models=[...new Set([...catalog.values()].flat())].sort()
  const modelKey=models.join('\n')
  if(modelKey!==lastModelListKey) {
    lastModelListKey=modelKey
    get('model-list').replaceChildren(...models.map(m=>{const o=document.createElement('option');o.value=m;return o}))
  }
  const q=filters.model.trim().toLowerCase()
  get('f-model-clear').hidden=!q
  const shown=rows.filter(r=>{
    const groupOk=filters.group==='all' ? true
      : filters.group==='urgent' ? (r.tier_group!=='paid' && r.expiry_state==='expiring')
      : r.tier_group===filters.group
    return groupOk && (filters.level==='all' || r.level===filters.level) &&
      (!q || (catalog.get(r.provider) || []).some(m=>m.toLowerCase().includes(q)))
  })
  const quotaCountParts=[`${shown.length} / ${rows.length} 个有效账号`, `${rows.filter(r=>r.availability==='verified').length} 已核验`]
  if(filteredExpired>0) quotaCountParts.push(`已清除 ${filteredExpired} 项过期失效`)
  get('quota-count').textContent=quotaCountParts.join(' · ')
  const out=[]
  if(filters.group==='all') {
    const paidRows=shown.filter(r=>r.tier_group==='paid')
    if(paidRows.length) {
      const g=make('div',null,'grid aligned-grid')
      g.append(...paidRows.map(r=>providerCard(r,catalog.get(r.provider))))
      out.push(make('div',`付费会员 · ${paidRows.length}`,'tier-head'),g)
    }
    const urgentRows=shown.filter(r=>r.tier_group!=='paid' && r.expiry_state==='expiring')
    if(urgentRows.length) {
      const g=make('div',null,'grid aligned-grid')
      g.append(...urgentRows.map(r=>providerCard(r,catalog.get(r.provider))))
      out.push(make('div',`临期优先 · ${urgentRows.length}`,'tier-head'),g)
    }
    const criticalRows=shown.filter(r=>r.tier_group!=='paid' && r.expiry_state!=='expiring' && !r.expiry_state && r.level==='critical')
    if(criticalRows.length) {
      const g=make('div',null,'grid aligned-grid')
      g.append(...criticalRows.map(r=>providerCard(r,catalog.get(r.provider))))
      out.push(make('div',`告急 · ${criticalRows.length}`,'tier-head tier-head-critical'),g)
    }
    for(const [id,label] of tierGroups.filter(([gid])=>gid!=='paid')) {
      const section=shown.filter(r=>r.tier_group===id && !r.expiry_state && r.level!=='critical')
      if(!section.length) continue
      // P0 focus: low-priority tiers fold into one summary row; open state survives live refreshes
      const fold=make('details',null,'tier-fold')
      fold.dataset.tier=id
      if(quotaOpenFolds.has(id) || q || filters.level!=='all') fold.open=true
      fold.addEventListener('toggle',()=>{
        if(fold.open) quotaOpenFolds.add(id)
        else quotaOpenFolds.delete(id)
      })
      const levelParts=levels.map(([lid,llabel])=>[llabel,section.filter(r=>r.level===lid).length]).filter(([,c])=>c>0).map(([l,c])=>`${l} ${c}`)
      const sum=make('summary',null,'tier-head tier-fold-summary')
      sum.append(make('span','▸','tier-fold-caret'),make('span',`${label} · ${section.length}`),make('span',levelParts.join(' · '),'meta'))
      const g=make('div',null,'grid aligned-grid')
      g.append(...section.map(r=>providerCard(r,catalog.get(r.provider))))
      fold.append(sum,g)
      out.push(fold)
    }
  } else if(filters.group==='urgent') {
    if(shown.length) {
      const g=make('div',null,'grid aligned-grid')
      g.append(...shown.map(r=>providerCard(r,catalog.get(r.provider))))
      out.push(make('div',`临期优先 · ${shown.length}`,'tier-head'),g)
    }
  } else {
    for(const [id,label] of tierGroups) {
      const section=shown.filter(r=>r.tier_group===id)
      if(!section.length) continue
      const headEl=make('div',`${label} · ${section.length}`,'tier-head'), grid=make('div',null,'grid aligned-grid')
      grid.append(...section.map(r=>providerCard(r,catalog.get(r.provider))))
      out.push(headEl,grid)
    }
  }
  if(!out.length) out.push(make('p','没有符合筛选条件的供应商','empty'))
  get('quotas').replaceChildren(...out)
}
get('f-model').addEventListener('input',e=>{
  const next=e.target.value
  get('f-model-clear').hidden=!next.trim()
  if(quotaModelDebounce) clearTimeout(quotaModelDebounce)
  quotaModelDebounce=setTimeout(()=>{
    quotaModelDebounce=null
    if(filters.model!==next) {filters.model=next; renderQuotas()}
  },150)
})
get('f-model-clear').addEventListener('click',()=>{
  if(quotaModelDebounce) {clearTimeout(quotaModelDebounce); quotaModelDebounce=null}
  filters.model=''; get('f-model').value=''; renderQuotas()
})
get('quota-refresh-all')?.addEventListener('click',e=>void refreshProviderQuota(null,e.currentTarget))

function parseQuarantineDisplayItems(qList=[]) {
  const hasSpecificModelByProv=new Set(qList.filter(q=>q.model).map(q=>q.provider))
  const deduped=qList.filter(q=>Boolean(q.model) || !hasSpecificModelByProv.has(q.provider))
  return deduped.map(q=>{
    const rawReason=String(q.reason || '').trim()
    const isRate=/限流|429/i.test(rawReason)
    const issue=isRate ? '触发限流 (429)' : `多次报错避让（${q.fail_count || 2} 次）`
    const innerMatch=rawReason.match(/^当日(?:触发限流\/429|多次报错自动避让)[（(]([\s\S]*)[）)]$/)
    const errDetail=(innerMatch ? innerMatch[1] : rawReason).trim() || (isRate ? 'HTTP 429' : '调用异常')
    const modelName=q.model ? `${q.provider}/${q.model}` : q.provider
    return {
      time:localTime(q.updated_at),
      issue,
      model:modelName,
      error:errDetail
    }
  })
}

function expandedLedgerKeys(body) {
  return new Set(Array.from(body.querySelectorAll('tr[data-expanded="true"]'),row=>row.dataset.key))
}
function addLedgerDisclosure(row,key,expanded,summary,detailLabels) {
  row.dataset.key=key
  for(const [index,label] of detailLabels) row.cells[index].dataset.label=label
  const td=make('td',null,'ledger-disclosure')
  const button=make('button',summary,'ledger-toggle')
  button.type='button'
  const setOpen=open=>{
    row.dataset.expanded=String(open)
    button.setAttribute('aria-expanded',String(open))
  }
  setOpen(expanded.has(key))
  button.addEventListener('click',()=>setOpen(row.dataset.expanded!=='true'))
  td.append(button)
  row.append(td)
}

// P0 resource-view KPIs: "how much can I still dispatch, and what needs attention" instead of audit counters
const quotaOpenFolds=new Set()
const compactNum=v=>{
  const x=Number(v) || 0
  const trim=n=>n.toFixed(n>=100 ? 0 : 1).replace(/\.0$/,'')
  if(Math.abs(x)>=1e8) return `${trim(x/1e8)}亿`
  if(Math.abs(x)>=1e4) return `${trim(x/1e4)}万`
  return count(x)
}
function renderQuotaKpis() {
  const data=lastQuotaData
  const box=get('metrics')
  if(!data || !box) return
  const nowMs=Date.now()
  const validRows=(data.rows || []).map(normalizeAntigravityRowClient).filter(r=>!isExpiredOrInvalidQuotaRowClient(r,nowMs))
  const critical=validRows.filter(r=>r.level==='critical').length
  const tight=validRows.filter(r=>r.level==='tight').length
  const sweep=lastSweepPayload?.sweep
  const expiring=(sweep?.quota_hints || []).filter(h=>h.kind==='expiring_batch' && !isQuarantinedProviderToday(h.provider)).length
  const auto=lastSweepPayload?.auto
  const runs=Array.isArray(data.runs) ? data.runs : []
  const dayStart=new Date(); dayStart.setHours(0,0,0,0)
  const todayTokens=runs.filter(r=>Date.parse(r.reserved_at || '')>=dayStart.getTime() && r.provider!=='grok')
    .reduce((s,r)=>s+(Number(r.tokens) || 0),0)
  const recent=runs.filter(r=>r.state==='settled' && nowMs-(Date.parse(r.reserved_at || '') || 0)<=86400000)
  const failedRecent=recent.filter(r=>r.outcome==='failed').length
  const failPct=recent.length ? Math.round(failedRecent*100/recent.length) : null
  const n=v=>v ?? 0
  const cards=[]
  if(n(data.unauthorized_charges)>0) cards.push(metric('已观测未授权计费',count(data.unauthorized_charges),tag('需排查','err')))
  cards.push(
    metric('告急供应商',count(critical),critical>0 ? tag('需关注','err') : tight>0 ? tag(`紧张 ${tight}`,'warn') : tag('充足','ok')),
    metric('48h 内临期',count(expiring),expiring>0 ? tag('尽快消耗','warn') : tag('无','ok')),
    metric('免费池余量 (tok)',auto ? compactNum(Math.max(0,n(auto.daily_token_cap)-n(auto.daily_tokens_used))) : '未知',
      auto?.tripped ? tag('熔断','err') : auto?.enabled ? tag('自动执行','ok') : tag('手动确认','neu')),
    metric('今日消耗 (tok)',compactNum(todayTokens)),
    metric('近 24h 失败率',failPct===null ? '暂无' : `${failPct}%`,failPct===null ? null : tag(`${failedRecent}/${recent.length}`,failPct>=30 ? 'err' : failPct>=10 ? 'warn' : 'ok')),
    metric('待对账运行',count(data.reconciling_runs),n(data.reconciling_runs)>0?tag('需核对','warn',{pulse:true}):tag('已结平','ok'))
  )
  box.replaceChildren(...cards)
}

function renderQuotaBoard(data) {
  const {metrics,spending,recommendation}=data
  const colEl=get('collected')
  if(colEl) {
    const fullTimeStr='读数 '+time(data.provider_read_at)+' · 同步 '+time(data.collected_at)
    colEl.textContent='同步 '+compactNotifTime(data.collected_at)
    colEl.title=fullTimeStr
  }
  const routeEl=get('route')
  if(routeEl) {
    if(recommendation) {
      const fullRoute=`${recommendation.provider}/${recommendation.model}`
      const shortRoute=String(recommendation.model || fullRoute)
      setIconText(routeEl,`:zap: ${shortRoute}`)
      routeEl.title=`推荐路线：${fullRoute}`
      routeEl.setAttribute('aria-label',`推荐路线 ${fullRoute}`)
    } else {
      routeEl.textContent='等待线路'
      routeEl.title='等待可用线路'
      routeEl.setAttribute('aria-label','等待可用线路')
    }
  }
  const qPill=get('quarantine-pill')
  if(qPill) {
    const qList=Array.isArray(data.quarantined_today) ? data.quarantined_today : []
    const qProvs=[...new Set(qList.map(q=>q.provider).filter(Boolean))]
    if(qProvs.length) {
      const displayItems=parseQuarantineDisplayItems(qList)
      const qCnt=displayItems.length || qProvs.length
      qPill.hidden=false
      setIconText(qPill,`:alert: 避让 ${qCnt}`)
      qPill.title=displayItems.map(it=>`时间：${it.time} | 问题：${it.issue} | 涉及模型：${it.model} | 报错：${it.error}`).join('\n')
      qPill.setAttribute('aria-label',`今日避让 ${qCnt} 项，点击查看详情`)
      const kvCards=displayItems.map(it=>[
        ['时间',it.time,false],
        ['问题',it.issue,false],
        ['涉及模型',it.model,false],
        ['报错',it.error,true]
      ])
      const openQuarantineModal=()=>openConfirm(authMode==='exec' ? {
        title:'解除今日限流/报错模型自动避让',
        desc:'',
        kvCards,
        okLabel:'确认解除',
        successMsg:'已解除今日模型自动避让',
        onConfirm:async()=>{
          const res=await api('/api/console/quarantine/clear',{method:'POST',body:{}})
          if(res.board) renderQuotaBoard(res.board)
          else await refreshAll({silent401:true})
        }
      } : {
        title:'今日限流/报错模型自动避让明细（只读）',
        desc:'当前为只读浏览会话，仅查看避让明细；如需解除避让，请使用全功能配对会话。',
        kvCards,
        hideOk:true,
        cancelLabel:'关闭'
      })
      qPill.tabIndex=0
      qPill.setAttribute('role','button')
      qPill.onclick=openQuarantineModal
      qPill.onkeydown=e=>{if(e.key==='Enter' || e.key===' ') {e.preventDefault(); openQuarantineModal()}}
    } else {
      qPill.hidden=true
      qPill.textContent=''
      qPill.removeAttribute('aria-label')
      qPill.removeAttribute('tabindex'); qPill.removeAttribute('role')
      qPill.onclick=null; qPill.onkeydown=null
    }
  }
  lastQuotaData=data
  renderQuotaKpis()
  renderQuotas()
  if(!initialQuotaProbed) {
    initialQuotaProbed=true
    if((data.rows || []).some(r=>r.tier_group==='cash' && !r.status_note)) {
      void refreshProviderQuota(null,null)
    }
  }
  ledgerPagerState.runs.items=Array.isArray(data.runs) ? data.runs : []
  renderRunsLedger()
  if(data.node_agent_usage) renderNodeUsageMatrix(data.node_agent_usage)
  if(Array.isArray(data.nodes)) {nodesData=data.nodes; renderNodesGrid(nodesData)}
}

const ledgerPagerState={
  nodeUsage:{page:1,pageSize:8,items:[]},
  runs:{page:1,pageSize:10,items:[]}
}

function buildCompactPageNumbers(current,total) {
  if(total<=7) return Array.from({length:total},(_,i)=>i+1)
  const pages=[1]
  const start=Math.max(2,current-1)
  const end=Math.min(total-1,current+1)
  if(start>2) pages.push('…')
  for(let p=start;p<=end;p++) pages.push(p)
  if(end<total-1) pages.push('…')
  pages.push(total)
  return pages
}

function renderLedgerPager(el,state,{sizeOptions=[10,20,50],onChange}) {
  if(!el) return
  const total=state.items.length
  if(!total) {el.hidden=true; el.replaceChildren(); return}
  const totalPages=Math.max(1,Math.ceil(total/state.pageSize))
  if(state.page>totalPages) state.page=totalPages
  if(state.page<1) state.page=1
  const from=(state.page-1)*state.pageSize+1
  const to=Math.min(total,state.page*state.pageSize)
  el.hidden=false

  const left=make('div',null,'ledger-pager-left')
  left.append(make('span',`共 ${count(total)} 条 · 显示第 ${from}–${to} 条 · 第 ${state.page}/${totalPages} 页`,'mono'))
  const sel=document.createElement('select')
  sel.className='field select ledger-pager-size'
  sel.setAttribute('aria-label','每页显示条数')
  for(const sz of sizeOptions) {
    const opt=document.createElement('option')
    opt.value=String(sz)
    opt.textContent=`${sz} 条/页`
    if(sz===state.pageSize) opt.selected=true
    sel.append(opt)
  }
  sel.addEventListener('change',()=>{
    state.pageSize=Number(sel.value) || sizeOptions[0]
    state.page=1
    onChange()
  })
  left.append(sel)

  const nav=make('div',null,'ledger-pager-nav')
  const makeNavBtn=(label,targetPage,disabled,aria,active=false)=>{
    const btn=make('button',label,`ledger-page-btn${active?' active':''}`)
    btn.type='button'
    btn.disabled=disabled
    btn.setAttribute('aria-label',aria)
    if(active) btn.setAttribute('aria-current','page')
    btn.addEventListener('click',()=>{
      if(state.page===targetPage) return
      state.page=targetPage
      onChange()
    })
    return btn
  }
  nav.append(
    makeNavBtn('«',1,state.page<=1,'首页'),
    makeNavBtn('‹ 上一页',Math.max(1,state.page-1),state.page<=1,'上一页')
  )
  for(const p of buildCompactPageNumbers(state.page,totalPages)) {
    if(p==='…') nav.append(make('span','…','ledger-page-ellipsis'))
    else nav.append(makeNavBtn(String(p),p,false,`第 ${p} 页`,p===state.page))
  }
  nav.append(
    makeNavBtn('下一页 ›',Math.min(totalPages,state.page+1),state.page>=totalPages,'下一页'),
    makeNavBtn('»',totalPages,state.page>=totalPages,'末页')
  )

  el.replaceChildren(left,nav)
}

function renderRunsLedger() {
  const runs=get('runs')
  if(!runs) return
  const st=ledgerPagerState.runs
  const total=st.items.length
  const totalPages=Math.max(1,Math.ceil(total/st.pageSize))
  if(st.page>totalPages) st.page=totalPages
  const pageItems=st.items.slice((st.page-1)*st.pageSize,st.page*st.pageSize)
  const expandedRuns=expandedLedgerKeys(runs)
  runs.replaceChildren(...pageItems.map(run=>{
    const row=make('tr'), unmetered=run.provider==='grok', state=make('td'), [label,tone,pulse]=runTag(run.state,run.outcome)
    state.append(statusTag(label,tone,{pulse}))
    const nodeTd=make('td')
    nodeTd.append(tag(nodeShortLabel(run.execution_node),run.execution_node==='win'?'ac':'neu'))
    const titleCell=make('td')
    const titleInner=make('span',null,'agent-badge')
    const aIcon=agentIconEl(run.agent || run.provider,{size:15,showAntiBadge:false})
    if(aIcon) titleInner.append(aIcon)
    titleInner.append(make('span',run.title))
    titleCell.append(titleInner)
    titleCell.title=run.title || ''
    if(run.task_id) {
      const openRunTask=()=>{clearTaskFilters();switchTab('tasks');selectLinkedTask(run.task_id);revealDetailOnNarrow()}
      titleCell.classList.add('run-task-link')
      titleCell.addEventListener('click',openRunTask)
      makeActivatable(titleCell,openRunTask,{label:`查看任务：${run.title || ''}`})
    }
    const routeText=run.provider?`${run.provider}/${run.model}`:'账本协作'
    const routeTd=make('td',routeText,'mono cell-ellipsis')
    routeTd.title=routeText
    row.append(state,nodeTd,titleCell,routeTd,
      make('td',unmetered?'未知':count(run.tokens),'mono num num-strong'),make('td',unmetered?'未知':'$'+count(run.actual_cost_usd),'mono num'),
      make('td',unmetered?'近似归因':{exact:'精确',approx:'近似归因',unknown:'未知'}[run.attribution_mode] || '未知'),
      make('td',localTime(run.reserved_at),'mono num'))
    const key=String(run.id || JSON.stringify([run.task_id,run.provider,run.model,run.reserved_at]))
    addLedgerDisclosure(row,key,expandedRuns,`${nodeShortLabel(run.execution_node)} · ${routeText} · ${unmetered?'未知':count(run.tokens)} Tokens`,[[5,'实扣 USD'],[6,'归因'],[7,'启动时间']])
    return row
  }))
  if(!runs.childElementCount) {const row=make('tr'), cell=make('td','暂无运行记录');cell.colSpan=8;row.append(cell);runs.append(row)}
  renderLedgerPager(get('runs-pager'),st,{sizeOptions:[10,20,50],onChange:renderRunsLedger})
}

function renderNodeUsagePage() {
  const body=get('node-usage-body')
  if(!body) return
  const st=ledgerPagerState.nodeUsage
  if(!st.items.length) {
    const tr=make('tr'), td=make('td','暂无运行用量记录')
    td.colSpan=7; tr.append(td); body.replaceChildren(tr)
    renderLedgerPager(get('node-usage-pager'),st,{sizeOptions:[8,15,30],onChange:renderNodeUsagePage})
    return
  }
  const totalPages=Math.max(1,Math.ceil(st.items.length/st.pageSize))
  if(st.page>totalPages) st.page=totalPages
  const pageCells=st.items.slice((st.page-1)*st.pageSize,st.page*st.pageSize)
  const expanded=expandedLedgerKeys(body)
  body.replaceChildren(...pageCells.map(c=>{
    const tr=make('tr')
    const nTd=make('td')
    nTd.append(tag(nodeLabel(c.node_id),c.node_id==='win'?'ac':'info'))
    const aTd=make('td')
    aTd.append(agentBadgeEl(c.agent,{size:16}))
    tr.append(
      nTd,
      aTd,
      make('td',count(c.runs),'mono num'),
      make('td',`${count(c.completed_runs)} / ${count(c.failed_runs)}`,'mono num'),
      make('td',count(c.total_tokens),'mono num num-strong'),
      make('td','$'+count(c.total_cost_usd),'mono num'),
      make('td',c.last_run_at ? localTime(c.last_run_at) : '—','mono num')
    )
    addLedgerDisclosure(tr,`${c.node_id}/${c.agent}`,expanded,`${count(c.runs)} 次运行 · 完成 / 失败 ${count(c.completed_runs)} / ${count(c.failed_runs)}`,[[5,'实扣 USD'],[6,'最近执行']])
    return tr
  }))
  renderLedgerPager(get('node-usage-pager'),st,{sizeOptions:[8,15,30],onChange:renderNodeUsagePage})
}

function renderNodeUsageMatrix(matrix) {
  ledgerPagerState.nodeUsage.items=Array.isArray(matrix?.cells) ? matrix.cells : []
  renderNodeUsagePage()
}

function renderNodesGrid(nodes=[]) {
  const grid=get('nodes-grid')
  if(!grid) return
  if(!nodes.length) {
    grid.replaceChildren(make('div','暂无已注册执行节点','empty'))
    return
  }
  const cards=nodes.map(n=>{
    const card=make('article',null,'card')
    const head=make('div',null,'head')
    const h3=make('h3',`${n.id==='win' ? 'Win 执行节点' : 'Mac 主节点'} · ${n.name || n.hostname || n.id}`)
    const statusBadge=n.online ? tag('在线','ok',{pulse:n.id==='win'}) : n.status==='degraded' ? tag('降级','warn') : tag('离线','err')
    head.append(h3,statusBadge)
    const metaLines=make('div',null,'meta mono')
    const hbText=n.is_local
      ? '本机 Hub 常驻'
      : (n.last_heartbeat_at ? `最近心跳 ${localTime(n.last_heartbeat_at)}（${n.heartbeat_age_seconds ?? 0}s 前 · ${n.heartbeat_fresh?'新鲜':'已超时'}）` : '尚未收到心跳')
    metaLines.textContent=`Tailscale ${n.tailscale_ip || '未配置'}:${n.port || ''} · Magpie 3425 ${n.magpie_ok?'正常':'不可达'} · ${hbText}`
    const extraTags=make('div',null,'tags')
    extraTags.append(
      tag(n.tailscale_online ? '① Tailscale 在线' : '① Tailscale 离线',n.tailscale_online?'ok':'err'),
      tag(n.worker_online && n.heartbeat_fresh ? '② 服务心跳新鲜' : '② 服务离线/超时',n.worker_online && n.heartbeat_fresh?'ok':'err'),
      tag(n.magpie_ok ? '③ Magpie 3425 可达' : '③ Magpie 不可达',n.magpie_ok?'ok':'warn')
    )
    if(n.id==='win' && n.git_credentials) {
      extraTags.append(tag(n.git_credentials.ready ? 'Git 非 GUI 推送就绪' : 'Git 凭据待配置',n.git_credentials.ready?'ok':'warn'))
    }
    const agentGrid=make('div',null,'node-agent-grid')
    const agentKeys=n.id==='win' ? ['dsh','codex','antigravity','gemini','claude'] : ['alice','dsh','dot','codex','antigravity','gemini','claude']
    for(const key of agentKeys) {
      const a=n.agents?.[key] || {}
      const pill=make('div',null,'node-agent-pill')
      const left=make('span',null,'node-agent-pill-left')
      const ic=agentIconEl(key,{size:18})
      if(ic) left.append(ic)
      left.append(make('span',agentLabel(key),'node-agent-pill-name'))
      pill.title=a.detail || ''
      pill.append(left,tag(a.ready ? '就绪' : '未就绪',a.ready?'ok':'err'))
      agentGrid.append(pill)
    }
    card.append(head,extraTags,metaLines,agentGrid)
    return card
  })
  grid.replaceChildren(...cards)
  renderActionInbox()
}

async function refreshNodes(force=false,btn=null) {
  if(btn) busy(btn,true)
  try {
    const res=await api('/api/nodes'+(force?'?refresh=1':''))
    nodesData=Array.isArray(res?.nodes) ? res.nodes : []
    renderNodesGrid(nodesData)
  } catch {} finally {if(btn) busy(btn,false)}
}
get('nodes-refresh-btn')?.addEventListener('click',e=>void refreshNodes(true,e.currentTarget))

const assetCategoryLabel=c=>({
  image:'生图池',
  llm:'混元 Token',
  video_image:'生图/生视频',
  gpu:'GPU 算力',
  expiring_pack:'体验包',
  cash:'现金余额',
  infra:'远程沙盒',
  storage:'云存储'
})[c] || c || '资产'

function renderExternalAssets(payload) {
  lastAssetsData=payload
  const grid=get('external-assets-grid')
  const summaryEl=get('assets-summary')
  const badgeEl=get('assets-bridge-badge')
  const compBanner=get('assets-comp-banner')
  if(!grid) return

  const rawAssets=Array.isArray(payload?.assets) ? payload.assets : []
  const bridge=payload?.bridge || {online:false}
  const pendingComps=Array.isArray(payload?.pending_compensations) ? payload.pending_compensations : []

  if(badgeEl) {
    badgeEl.replaceChildren(bridge.online
      ? tag(`CloudBase 8788 在线${bridge.models?.length ? ' · '+bridge.models[0] : ''}`,'ok')
      : tag('CloudBase 8788 离线','warn'))
  }

  const nowMs=Date.now()
  const assets=rawAssets.filter(a=>{
    if(a.status==='expired' || a.status==='exhausted') return false
    const exp=a.expires_at ? Date.parse(a.expires_at) : NaN
    if(Number.isFinite(exp) && exp<=nowMs) return false
    const tot=a.total!=null ? Number(a.total) : null
    const rem=a.remaining!=null ? Number(a.remaining) : null
    if(!a.resets_at && Number.isFinite(tot) && tot>0 && Number.isFinite(rem) && rem<=0) return false
    return true
  })
  const filteredExpiredAssets=(Number(payload?.filtered_expired_count) || 0)+(rawAssets.length-assets.length)
  const expiringCount=assets.filter(a=>{
    const exp=Date.parse(a.expires_at || '')
    return Number.isFinite(exp) && exp>nowMs && exp-nowMs<=EXPIRING_WEEK_MS
  }).length
  if(summaryEl) {
    const parts=[`共 ${assets.length} 项有效资产`]
    if(expiringCount>0) parts.push(`${expiringCount} 项 7天内临期`)
    if(filteredExpiredAssets>0) parts.push(`已清除 ${filteredExpiredAssets} 项过期`)
    if(bridge.online && bridge.total_tokens!=null) parts.push(`混元桥已用 ${count(bridge.total_tokens)} tokens`)
    summaryEl.textContent=parts.join(' · ')
  }

  if(compBanner) {
    if(pendingComps.length) {
      compBanner.hidden=false
      compBanner.replaceChildren(make('span',`:alert: 有 ${pendingComps.length} 笔生图台账扣减待补偿记录，请核对 /api/assets/compensate`))
    } else {
      compBanner.hidden=true
    }
  }

  grid.classList.add('aligned-grid')
  if(!assets.length) {
    grid.replaceChildren(make('p','暂无外部资产台账数据','empty'))
    return
  }

  const cards=assets.map(asset=>{
    const expMs=asset.expires_at ? Date.parse(asset.expires_at) : NaN
    const diffMs=Number.isFinite(expMs) ? expMs-nowMs : Infinity
    const isExpired=Number.isFinite(expMs) && diffMs<=0
    // Strictly 1-week (7 days) expiring window!
    const isExpiringSoon=Number.isFinite(expMs) && diffMs>0 && diffMs<=EXPIRING_WEEK_MS
    const isAliceBrowser=ALICE_BROWSER_ASSET_IDS.has(asset.id) || asset.provider==='remote-collab'
    const isRateLimitedUnit=asset.unit==='限流制'
    const quarantined=isQuarantinedProviderToday(asset.provider)

    const card=make('article',null,'card asset-card aligned-card'+(isExpiringSoon?' asset-card-expiring warn':''))
    const head=make('div',null,'head')
    const h3=make('h3',asset.name); h3.title=asset.name
    head.append(h3,make('span',isAliceBrowser ? agentLabel('alice') : asset.provider,'meta mono'))

    const tags=make('div',null,'card-slot-tags')
    tags.append(tag(assetCategoryLabel(asset.category),asset.category==='gpu'||isAliceBrowser?'ac':asset.category==='expiring_pack'?'warn':'info'))
    if(isAliceBrowser) tags.append(tag('仅限远端浏览器','info'))
    if(isExpired) {
      tags.append(tag('已过期','err'))
    } else if(isExpiringSoon) {
      tags.append(tag(`7天内临期 · ${fmtExpiringRemain(diffMs)}`,diffMs<=24*3600000?'err':'warn',{pulse:true}))
    }
    if(asset.probe_key==='cloudbase') {
      tags.append(bridge.online ? tag('实时桥在线','ok') : tag('实时桥离线','neu'))
    }
    tags.title=[...tags.children].map(el=>el.textContent).join(' · ')

    const rem=asset.remaining!=null ? Number(asset.remaining) : (asset.total!=null ? Math.max(0,Number(asset.total)-Number(asset.used || 0)) : null)
    const tot=asset.total!=null ? Number(asset.total) : null
    const bal=make('div',null,'balance')
    bal.append(
      make('span','可用余量','meta'),
      make('strong',rem!=null ? `${count(rem)} ${asset.unit || ''}` : (isRateLimitedUnit ? '官方限流制' : '未知'))
    )

    const meterSlot=make('div',null,'card-slot-meter')
    const hasTotal=Number.isFinite(tot) && tot>0
    const pct=hasTotal && Number.isFinite(rem) ? Math.max(0,Math.min(100,(rem/tot)*100)) : null
    const w=make('div',null,'win'), line=make('div',null,'line')
    const meterLeftTxt=hasTotal
      ? `已用 ${count(asset.used || 0)} / 总量 ${count(tot)}`
      : asset.id==='alice-flow-browser'
        ? '昨晚实测余额 · 浏览器界面间接跑'
        : isRateLimitedUnit
          ? '官方不公布数字 · 按窗口限流'
          : '常态可用配额'
    const meterRightTxt=pct!=null ? `${count(pct)}%` : isExpired ? '已过期' : '可用'
    line.append(
      make('span',meterLeftTxt),
      make('span',meterRightTxt)
    )
    w.append(line,quotaMeter(pct,hasTotal?'余量比例未知':'总量未知'))
    meterSlot.append(w)

    const validitySlot=make('div',null,'card-slot-validity')
    if(asset.expires_at) {
      const b=make('div',null,`batch s-${isExpiringSoon||isExpired?'warn':'info'}`)
      b.append(make('i',null,'lamp'),document.createTextNode(`有效期至 ${time(asset.expires_at)}`))
      validitySlot.append(b)
    } else if(asset.resets_at) {
      const b=make('div',null,'batch s-info')
      b.append(make('i',null,'lamp'),document.createTextNode(`下次重置 ${time(asset.resets_at)}`))
      validitySlot.append(b)
    } else if(isAliceBrowser) {
      const b=make('div',null,'batch s-ac')
      b.append(make('i',null,'lamp'),document.createTextNode(`仅限指派 ${agentLabel('alice')} 去浏览器间接执行`))
      validitySlot.append(b)
    } else {
      const b=make('div',null,'batch s-neu')
      b.append(make('i',null,'lamp'),document.createTextNode(/日|周/.test(asset.unit || '') ? `按${asset.unit.includes('周')?'周':'日'}自动刷新` : '长期有效'))
      validitySlot.append(b)
    }

    const footSlot=make('div',null,'card-slot-foot')
    if(asset.note) footSlot.append(make('div',replaceInlineDateTime(asset.note),'quota-note'))
    const isActionableExpiring=!isExpired && (rem===null || rem>0) && isExpiringSoon
    if(isActionableExpiring || (isAliceBrowser && !isExpired)) {
      const expInfo={
        id:asset.id,
        category:asset.category,
        name:asset.name,
        provider:asset.provider,
        remaining:rem,
        unit:asset.unit || '',
        expiresAt:asset.expires_at
      }
      const isImg=classifyExpiringTarget(expInfo)==='image'
      card.classList.add(isActionableExpiring ? 'expiring-clickable' : 'alice-clickable')
      const cta=make('div',null,'expiring-cta-bar'+(isActionableExpiring ? '' : ' alice-cta-bar'))
      const ctaText=isActionableExpiring
        ? (quarantined
            ? `:zap: 7天内临期（曾限流）· 点击先做解封验证再执行`
            : `:zap: 7天内临期 · 点击预建${isImg?'图片生成':'代码/创作/评审'}任务`)
        : `:globe: 仅限远端浏览器间接跑 · 点击预建生图/生视频`
      const ctaSpan=make('span',ctaText); ctaSpan.title=ctaText
      cta.append(
        ctaSpan,
        make('span',isActionableExpiring ? '去执行 →' : '去派单 →','mono')
      )
      footSlot.append(cta)
      const openExp=()=>openExpiringTaskCreator(expInfo)
      card.addEventListener('click',openExp)
      makeActivatable(card,openExp,{label:`${isActionableExpiring?'预建临期任务':'派单至远端浏览器'}：${asset.name}`})
    }
    card.append(head,tags,bal,meterSlot,validitySlot,footSlot)
    const totN=asset.total!=null ? Number(asset.total) : null
    const remN=asset.remaining!=null ? Number(asset.remaining) : null
    const lowLeft=Number.isFinite(totN) && totN>0 && Number.isFinite(remN) && remN/totN<0.2
    card.dataset.focus=isExpiringSoon || lowLeft ? '1' : '0'
    return card
  })
  // P0 focus: expiring (7d) or low-balance assets stay on top; the healthy rest folds into one summary row
  const focusCards=cards.filter(c=>c.dataset.focus==='1')
  const restCards=cards.filter(c=>c.dataset.focus!=='1')
  grid.replaceChildren(...(focusCards.length ? focusCards : [make('p','✓ 暂无 7 天内临期或余量不足 20% 的资产','empty assets-focus-empty')]))
  const moreFold=get('external-assets-more')
  if(moreFold) {
    moreFold.hidden=!restCards.length
    const sumEl=moreFold.querySelector('.assets-more-label')
    if(sumEl) sumEl.textContent=`其余 ${restCards.length} 项资产 · 余量充足或长期有效`
    get('external-assets-more-grid')?.replaceChildren(...restCards)
  }
  grid.classList.remove('is-stale')
  grid.removeAttribute('data-stale-note')
}

async function refreshAssets(btn=null) {
  if(btn) busy(btn,true)
  try {
    const data=await api('/api/assets')
    const nowMs=Date.now()
    if(btn || data!==lastAssetsData || nowMs-lastAssetsRenderAt>=60000) {
      lastAssetsRenderAt=nowMs
      renderExternalAssets(data)
    }
  } catch(err) {
    const grid=get('external-assets-grid')
    if(grid) {
      if(lastAssetsData && grid.childElementCount) {
        grid.classList.add('is-stale')
        grid.dataset.staleNote=`外部资产同步失败（${err?.message || '网络异常'}），以下为上次数据`
      } else {
        grid.replaceChildren(errorState(`外部资产台账读取失败：${err?.message || '网络异常'}`,()=>void refreshAssets()))
      }
    }
  } finally {if(btn) busy(btn,false)}
}
get('assets-refresh')?.addEventListener('click',e=>void refreshAssets(e.currentTarget))

function renderBuildStatusBar(build=lastBuildMeta) {
  if(build) lastBuildMeta=build
  const b=build || null
  const pill=get('top-build-pill')
  if(pill) {
    pill.hidden=true
    pill.textContent=''
  }
  const line=get('build-meta-line')
  const badge=get('build-drain-badge')
  const reloadBtn=get('hub-reload-btn')
  if(!line) return
  const meta=b || {}
  const headText=meta.reload_needed && meta.disk_head
    ? `运行 HEAD ${meta.head || '未知'}（磁盘已更新至 ${meta.disk_head} · 待重载生效）`
    : `HEAD ${meta.head || '未知'}`
  line.textContent=`${headText} · PID ${meta.pid ?? '未知'} · 资源哈希 ${meta.asset_hash || '未知'}${meta.started_at ? ' · 启动 '+localTime(meta.started_at) : ''}`
  if(badge) {
    badge.replaceChildren(
      meta.draining ? tag('排空热重载中…','warn',{pulse:true})
      : meta.reload_needed ? tag(`待重载生效 (${meta.disk_head || '新提交'})`,'warn')
      : tag('运行正常','ok')
    )
  }
  if(reloadBtn) {
    reloadBtn.hidden=authMode!=='exec'
    reloadBtn.disabled=Boolean(meta.draining)
  }
}

get('hub-reload-btn')?.addEventListener('click',()=>{
  if(authMode!=='exec') return
  const b=lastBuildMeta || {}
  openConfirm({
    title:'确认平滑热重载 Hub',
    desc:'将等待当前活跃任务排空后平滑重启 Hub，前端 WebSocket 将在约 1 秒后自动重连，不会丢失任务状态。',
    meta:`当前版本：HEAD ${b.head || '未知'} · PID ${b.pid ?? '未知'} · asset_hash ${b.asset_hash || '未知'}`,
    okLabel:'确认平滑热重载',
    onConfirm:async()=>{
      const res=await api('/api/console/reload',{method:'POST',body:{reason:'农场面板手动触发平滑热重载',mode:'drain_restart'}})
      get('status').textContent=res.scheduled
        ? `⟳ Hub 已进入排空热重载（活跃任务 ${res.active_jobs ?? 0} 项），完成后将自动重连…`
        : ':spark: 资源已完成热更新'
      renderBuildStatusBar({...lastBuildMeta,draining:Boolean(res.draining)})
    }
  })
})

// TAB 4: Farm & Policy
async function refreshFarm(wake=false,{throwOnError=false}={}) {
  const grid=get('farm-grid'), pBox=get('policy-box')
  try {
    const [h,pol,nodesRes]=await Promise.all([
      authMode==='exec' ? api(wake?'/wake':'/health',{method:wake?'POST':'GET',body:wake?{}:null}) : Promise.resolve(null),
      api('/api/policy'),
      api('/api/nodes'+(wake?'?refresh=1':'')).catch(()=>null)
    ])
    if(Array.isArray(nodesRes?.nodes)) {nodesData=nodesRes.nodes; renderNodesGrid(nodesData)}
    else if(Array.isArray(h?.nodes)) {nodesData=h.nodes; renderNodesGrid(nodesData)}
    if(h?.build) renderBuildStatusBar(h.build)
    else renderBuildStatusBar()
    const cards=[]
    if(h) {
      const comp=h.components || {}
      const cbBridge=lastAssetsData?.bridge
      const cbDetail=comp.cloudbase
        ? `127.0.0.1:8788 正常${cbBridge?.models?.length ? ' · '+cbBridge.models[0] : ''}`
        : '127.0.0.1:8788 离线'
      const items=[
        ['Hub 中枢',true,`端口 ${h.port || 42861} · 在线`],
        ['Tailscale 尾网',Boolean(comp.tailscale ?? h.tailscale_ip),`${h.tailscale_ip || (comp.tailscale?'已连通':'未连接尾网')} · Mac、安卓、Windows、远端节点`],
        ['Magpie 网关',Boolean(comp.magpie ?? h.magpie),(comp.magpie ?? h.magpie)?'127.0.0.1:3425 正常':'未响应'],
        ['DSH 桥接',Boolean(comp.whale ?? h.dsh_bridge),(comp.whale ?? h.dsh_bridge)?'51585 正常':'离线'],
        ['CloudBase 生图桥 (8788)',Boolean(comp.cloudbase),cbDetail],
        ['Infinite Canvas 无限画布 (3000)',Boolean(comp.infinite_canvas),comp.infinite_canvas?'127.0.0.1:3000 正常':'127.0.0.1:3000 离线',[
          (()=>{
            const openCanvas=make('button','打开无限画布 ↗','btn ghost sm')
            openCanvas.type='button'
            openCanvas.addEventListener('click',()=>window.open('http://127.0.0.1:3000','_blank','noopener,noreferrer'))
            return openCanvas
          })()
        ]],
        [`${agentLabel('dot')} (本机)`,h.dot_dispatch==='ready' || Boolean(comp.dot),`状态：${h.dot_dispatch || (comp.dot?'ready':'cli_missing')} · 控制台全权限`],
        ['Codex 派单',h.codex_dispatch==='ready',`状态：${h.codex_dispatch}`],
        ['Antigravity (Gemini / Claude(Anti))',h.agy_dispatch==='ready',(()=>{
          const aa=h.agy_auth
          const stLabel={
            ready:'可派单',
            blocked:'登录正常 · 等待额度窗口',
            disabled:'派单未开启',
            checking:'正在核验登录态',
            cli_missing:'CLI 缺失',
            unauthenticated:'未登录',
            account_mismatch:'登录账号不匹配',
            incompatible:'认证检查不兼容／无法验证',
            timeout:'认证检查超时',
            unavailable:'CLI 未就绪'
          }[h.agy_dispatch] || h.agy_dispatch
          if(h.agy_dispatch==='ready') {
            return `状态：${stLabel}${aa?.account ? ` (${aa.account})` : ''}`
          }
          const reason=aa?.summary ? ` · ${aa.summary}` : ''
          const next=aa?.next_step ? `\n下一步：${aa.next_step}` : ''
          return `状态：${stLabel}${reason}${next}`
        })()],
        ['Grok CLI',h.grok_dispatch==='direct',`状态：${h.grok_dispatch}`]
      ]
      for(const [name,ok,detail,actions=[]] of items) {
        cards.push(sweepCard(name,ok?tag('正常','ok'):tag('需关注','warn'),[make('p',detail,'meta mono')],actions))
      }
    } else {
      cards.push(sweepCard('只读会话提示',tag('只读','info'),[make('p','使用配对口令连接后可执行「唤醒并重新探活」与「平滑热重载 Hub」。','meta')]))
    }
    grid.replaceChildren(...cards)
    grid.classList.remove('is-stale')
    grid.removeAttribute('data-stale-note')
    const pc=pol.policy?.poolConcurrency || {}
    const autoRel=pol.policy?.autoReleaseOnApprove!==false
    const lines=[
      make('p',`池级并发上限：Antigravity = ${pc.antigravity} · 本机 Codex = ${pc.dot ?? 3} · Codex = ${pc.codex} · DSH = ${pc.dsh} · Grok = ${pc.grok}（强制精确归因红线）`,'mono'),
      make('p',`全项目验收后自动合入编译、打包归集与远端同步：${autoRel?'已开启':'已关闭'}`,'mono')
    ]
    const changes=pol.changes || []
    if(changes.length) {
      lines.push(make('div','最近策略变更记录','meta'))
      for(const c of changes.slice(0,8)) {
        lines.push(make('p',`${localTime(c.ts)} · ${agentLabel(c.actor)} · ${c.summary}`,'meta mono'))
      }
    } else lines.push(make('p','当前使用默认单源策略配置（支持修改 data/quota-policy.json 热生效）','meta'))
    pBox.replaceChildren(...lines)
  } catch(err) {
    pBox.replaceChildren(make('p',err.message || '读取失败','err-text'))
    // U15: previous "正常" cards must not look current after a failed probe
    if(grid.childElementCount) {
      grid.classList.add('is-stale')
      grid.dataset.staleNote=`探活失败（${err.message || '网络异常'}），以下为上次结果，可能已过期`
    } else grid.replaceChildren(errorState(`探活读取失败：${err.message || '网络异常'}`,()=>void refreshFarm()))
    if(throwOnError) throw err
  }
}
get('farm-wake').addEventListener('click',async()=>{
  if(authMode!=='exec') return
  await runAction(get('farm-wake'),()=>refreshFarm(true,{throwOnError:true}),{key:'farm:wake',ok:'已唤醒并完成重新探活',fail:'唤醒探活失败'})
})

// Live WebSocket Updates & Zero-Drop Hot-Reload Reconnection
let wsRetryCount=0
let wsReconnectTimer=null
let knownAssetHash=null
let knownBootPid=null
let hubRestartingGrace=false
let wsSyncTimer=null
let wsPendingDetailRefresh=false
let wsLogTimer=null

function scheduleActiveLogRefresh(id) {
  if(wsLogTimer) return
  wsLogTimer=setTimeout(async()=>{
    wsLogTimer=null
    if(selectedTaskId!==id || selectedDetailTab!=='logs') return
    try {
      const out=await api(`${taskApiPrefix()}/${id}/output`)
      detailCache.output=out
      const cached=detailBundleLru.get(id)
      if(cached) cached.output=out
      const logBox=get('task-detail')?.querySelector('pre[data-role="exec-log-box"]')
      if(logBox) {
        logBox.textContent=compressLogText(out?.log)
      }
    } catch {}
  },1200)
}

function scheduleWsSync(changedTaskId) {
  if(changedTaskId && (changedTaskId===selectedTaskId || tasksData.some(x=>x.id===changedTaskId && (x.parent_id===selectedTaskId || x.collab_parent_id===selectedTaskId)))) {
    wsPendingDetailRefresh=true
  }
  if(wsSyncTimer) return
  wsSyncTimer=setTimeout(async()=>{
    const needDetail=wsPendingDetailRefresh
    wsSyncTimer=null
    wsPendingDetailRefresh=false
    await refreshTasks()
    if(needDetail && selectedTaskId) {
      await loadTaskDetail(selectedTaskId,false,{background:true})
    }
  },500)
}

function hotSwapCss(hash) {
  const link=document.querySelector('link[rel="stylesheet"][href^="/dashboard.css"]')
  if(link) link.href=`/dashboard.css?v=${encodeURIComponent(hash)}`
}

// S12: never auto-reload over unsaved UI state — any open dialog, picked images, or a non-empty field in the
// detail pane / composer. In that case a sticky toast offers the reload instead.
function hasUnsavedUiState() {
  if(document.querySelector('dialog[open]')) return true
  if(selectedMediaKeys.size>0) return true
  if(get('c-ref-file')?.files?.length) return true
  const el=document.activeElement
  if(el && (el.tagName==='TEXTAREA' || (el.tagName==='INPUT' && !['checkbox','radio','button','submit'].includes(el.type))) && el.value.trim()) return true
  for(const f of document.querySelectorAll('#task-detail input:not([type=checkbox]):not([type=radio]), #task-detail textarea')) {
    if(f.value.trim()) return true
  }
  return false
}
let reloadReadyToast=null
function handleAssetHash(hash,{fromEvent=false}={}) {
  if(!hash || hash==='unknown') return
  if(!knownAssetHash) {knownAssetHash=hash; return}
  if(knownAssetHash===hash) return
  knownAssetHash=hash
  hotSwapCss(hash)
  if(!hasUnsavedUiState()) {
    saveWorkbenchState()
    location.reload()
  } else if(!reloadReadyToast?.el?.isConnected) {
    reloadReadyToast=toast(`控制台新版本已就绪${fromEvent?'':'（重连后检测到）'}，为避免丢失正在填写的内容暂未自动刷新`,'info',{
      timeout:0,
      action:{label:'立即刷新',onClick:()=>{saveWorkbenchState();location.reload()}}
    })
  }
}

function scheduleWsReconnect(delayOverride=null) {
  if(wsReconnectTimer || !authMode) return
  const backoff=delayOverride ?? Math.min(4000,600*Math.pow(1.7,Math.min(wsRetryCount,4)))
  wsRetryCount++
  wsReconnectTimer=setTimeout(()=>{
    wsReconnectTimer=null
    connectSocket()
  },backoff)
}

let liveQuotaSyncTimer=null
let liveQuotaSyncInflight=false
function scheduleLiveQuotaRefresh({immediate=false}={}) {
  if(!authMode || document.hidden) return
  if(liveQuotaSyncTimer) {clearTimeout(liveQuotaSyncTimer); liveQuotaSyncTimer=null}
  const run=async()=>{
    if(liveQuotaSyncInflight || !authMode || document.hidden) return
    liveQuotaSyncInflight=true
    try {
      const fresh=await api('/api/quotas/live')
      if(fresh && fresh!==lastQuotaData) renderQuotaBoard(fresh)
    } catch {} finally {liveQuotaSyncInflight=false}
  }
  if(immediate) {void run(); return}
  liveQuotaSyncTimer=setTimeout(()=>{liveQuotaSyncTimer=null; void run()},500)
}

function connectSocket() {
  if(ws) {try{ws.close()}catch{};ws=null}
  if(!authMode) return
  const proto=location.protocol==='https:'?'wss:':'ws:'
  const sock=new WebSocket(`${proto}//${location.host}/events?hello=1`)
  ws=sock
  sock.addEventListener('open',()=>{
    const wasRestarting=hubRestartingGrace || wsRetryCount>0
    wsRetryCount=0
    hubRestartingGrace=false
    liveSocketState='live'; updateAuthBadge()
    if(wasRestarting) {
      get('status').textContent=''
      void refreshAll({silent401:true})
    }
  })
  sock.addEventListener('message',ev=>{
    let data={}
    try {data=JSON.parse(ev.data)} catch {}
    if(data.event==='hub_hello') {
      if(knownBootPid && data.pid && knownBootPid!==data.pid) {
        void refreshAll({silent401:true})
      }
      if(data.pid) knownBootPid=data.pid
      renderBuildStatusBar({...(lastBuildMeta || {}),pid:data.pid,head:data.head,disk_head:data.disk_head,reload_needed:Boolean(data.reload_needed),asset_hash:data.asset_hash,started_at:data.started_at,draining:Boolean(data.draining)})
      handleAssetHash(data.asset_hash,{fromEvent:false})
      return
    }
    if(data.event==='assets_updated') {
      handleAssetHash(data.asset_hash,{fromEvent:true})
      return
    }
    if(data.event==='hub_draining') {
      setIconText(get('status'),`⟳ 控制台准备平滑更新（等待 ${data.active_jobs || 0} 项运行中任务收尾）…`)
      renderBuildStatusBar({...(lastBuildMeta || {}),draining:true})
      return
    }
    if(data.event==='hub_restarting') {
      hubRestartingGrace=true
      setIconText(get('status'),'⟳ 控制台正在平滑热重启，约 1 秒后自动恢复连接…')
      try {sock.close()} catch {}
      scheduleWsReconnect(data.retry_ms || 700)
      return
    }
    if(data.event==='node_status') {
      void refreshNodes(false)
      scheduleWsSync(null)
      return
    }
    if(data.event==='quotas_updated') {
      scheduleLiveQuotaRefresh()
      return
    }
    if(data.event==='进度更新') {
      // High-frequency log heartbeats: NEVER tear down the task tree or image gallery!
      // Only incrementally update log text if the user is actively viewing this exact task's logs tab.
      if(activeTab==='tasks' && selectedDetailTab==='logs' && data.task_id && data.task_id===selectedTaskId) {
        scheduleActiveLogRefresh(selectedTaskId)
      }
      return
    }
    handleRealtimeReleaseEvent(data)
    scheduleWsSync(data.task_id)
  })
  sock.addEventListener('close',ev=>{
    if(ws===sock) ws=null
    if(!authMode) return
    if(ws && ws!==sock) return // superseded by a newer socket (manual reconnect), not a real drop
    liveSocketState='down'; updateAuthBadge()
    if(ev.code===1012 || hubRestartingGrace) {
      hubRestartingGrace=true
      setIconText(get('status'),'⟳ 控制台正在热重启重连…')
      scheduleWsReconnect(700)
    } else {
      scheduleWsReconnect()
    }
  })
}

// S9 + U4: only one refresh runs at a time; a partial failure no longer aborts the rest of the load, and the live
// socket + polling are always (re)armed once authenticated. Only a manual click shows the spinner on「刷新」.
let refreshInflight=null
let refreshRetryTimer=null
function showQuotaLoadError(err) {
  const hint=get('quota-refresh-hint')
  if(lastQuotaData) {
    if(hint) hint.textContent=`额度同步失败，当前显示上次数据（${err?.message || '网络异常'}）`
    return
  }
  get('quotas').replaceChildren(errorState(`额度数据读取失败：${err?.message || '网络异常'}`,()=>void refreshAll({manual:true})))
}
async function refreshAll({silent401=false,manual=false}={}) {
  const btn=get('refresh')
  if(manual) busy(btn,true)
  try {
    if(!refreshInflight) refreshInflight=doRefreshAll({silent401,manual}).finally(()=>{refreshInflight=null})
    return await refreshInflight
  } finally {if(manual) busy(btn,false)}
}
async function doRefreshAll({silent401=false,manual=false}={}) {
  try {
    const me=await api('/api/console/me')
    if(refreshRetryTimer) {clearTimeout(refreshRetryTimer); refreshRetryTimer=null}
    if(!me.authenticated) {
      authMode=null; lastBuildMeta=null; updateAuthBadge()
      clearInterval(pollTimer); pollTimer=null
      get('unlock').hidden=false; get('dashboard').hidden=true
      setBootState(false)
      if(!silent401) get('status').textContent='请输入配对口令连接指挥台'
      return false
    }
    authMode=me.mode
    applyIdentityLabels(me.labels)
    if(me.build) renderBuildStatusBar(me.build)
    updateAuthBadge()
    get('unlock').hidden=true; get('dashboard').hidden=false; get('status').textContent=''
    setBootState(false)
    switchTab(activeTab,{pushUrl:false,skipAutoFetch:true})
    syncWorkbenchPaneHeight()
    const isInitialBoot=!lastFullRefreshAt && !manual
    let results=[]
    let liveRes=null
    if(isInitialBoot && activeTab==='tasks') {
      const tasksOutcome=await Promise.allSettled([refreshTasks()])
      syncWorkbenchPaneHeight()
      const bgResults=await Promise.allSettled([
        api('/api/quotas/live'),
        refreshAssets(),
        loadProjects(false),
        loadModelCatalog(),
        refreshSweep(),
        refreshNodes(false)
      ])
      liveRes=bgResults[0]
      results=[...tasksOutcome,...bgResults]
    } else {
      results=await Promise.allSettled([
        api('/api/quotas/live'),
        refreshAssets(),
        loadProjects(false),
        loadModelCatalog(),
        refreshTasks(),
        refreshSweep(),
        activeTab==='sweep' ? refreshRsiAndBrief() : Promise.resolve(),
        refreshNodes(false)
      ])
      liveRes=results[0]
    }
    lastFullRefreshAt=Date.now()
    if(liveRes && liveRes.status==='fulfilled') {
      if(liveRes.value!==lastQuotaData) renderQuotaBoard(liveRes.value)
    } else if(liveRes) showQuotaLoadError(liveRes.reason)
    if(!isInitialBoot || activeTab!=='tasks') {
      switchTab(activeTab,{pushUrl:false})
    }
    syncWorkbenchPaneHeight()
    const failed=results.filter(r=>r.status==='rejected')
    if(failed.length && manual) toast(`部分数据刷新失败：${failed[0].reason?.message || '网络异常'}`,'warn')
    else if(manual) toast('已刷新全部数据','ok',{timeout:2200})
    return failed.length===0
  } catch(err) {
    // /api/console/me itself failed (hub unreachable): say so, and keep retrying in the background
    setBootState(false)
    get('status').textContent=`${err.message || '读取失败'} · 正在自动重试…`
    if(!refreshRetryTimer && !pollTimer) refreshRetryTimer=setTimeout(()=>{refreshRetryTimer=null; void refreshAll({silent401:true})},5000)
    return false
  } finally {
    if(authMode) {
      if(!ws) connectSocket()
      if(!pollTimer) {
        pollTimer=setInterval(()=>{
          if(document.hidden) return
          // When WebSocket live push is healthy, back off fallback full-refresh polling to 120s
          if(liveSocketState==='live' && Date.now()-lastFullRefreshAt<120000) return
          void refreshAll({silent401:true})
        },25000)
      }
    }
  }
}

get('unlock').addEventListener('submit',async e=>{
  e.preventDefault()
  const input=get('token'), val=input.value.trim(), btn=e.target.querySelector('button')
  if(!val) return
  busy(btn,true)
  get('status').textContent=''
  try {
    await api('/api/console/session',{method:'POST',body:{token:val}})
    // P8: only clear the passphrase once authentication succeeds so a typo doesn't force re-typing everything
    input.value=''
    await refreshAll()
  } catch(err) {
    get('status').textContent=err.message || '口令验证失败，请核对后重试'
    input.focus()
  } finally {busy(btn,false)}
})

get('refresh').addEventListener('click',()=>void refreshAll({manual:true}))

// Onboarding, Copy-Paste Agent Prompts & Pluggable Registry Modal
const onboardingDialog=get('onboarding-dialog')
let activeObTab='prereq'
let onboardingCache=null
let pluginsCache=null

function switchObTab(tab) {
  activeObTab=tab
  for(const btn of document.querySelectorAll('#onboarding-tabs button[data-ob-tab]')) {
    btn.setAttribute('aria-pressed',String(btn.dataset.obTab===tab))
  }
  for(const key of ['prereq','prompts','plugins']) {
    const p=get('ob-pane-'+key)
    if(p) p.hidden=key!==tab
  }
}

async function copyTextWithToast(text,label='内容') {
  try {
    await navigator.clipboard.writeText(text)
    toast(`已复制${label}，可直接粘贴给你的智能体或配置文件`,'ok')
  } catch {
    toast('浏览器剪贴板受限，请手动选中文本框复制','warn')
  }
}

function renderOnboardingPrereqPane(data) {
  const pane=get('ob-pane-prereq')
  if(!pane || !data) return
  pane.replaceChildren()

  const banner=make('div',null,'ob-item')
  const head=make('div',null,'ob-item-head')
  head.append(
    make('span',`必要环境检查：${data.summary.required_passed} / ${data.summary.required_total} 项通过`),
    make('span',data.ok ? '开箱就绪' : '待补齐必要条件',data.ok ? 'tag s-ok' : 'tag s-warn')
  )
  banner.append(head,make('p',data.summary.minimum_execution_rule,'meta'))
  pane.append(banner)

  pane.append(make('h4','控制台必要环境与必须条件（Required）','ob-section-title'))
  const reqGrid=make('div',null,'ob-grid')
  for(const r of (data.required_prerequisites || [])) {
    const card=make('div',null,'ob-item')
    const rHead=make('div',null,'ob-item-head')
    rHead.append(make('span',r.label),make('span',r.ok ? '✓ 已就绪' : '✗ 需处理',r.ok ? 'tag s-ok' : 'tag s-err'))
    card.append(rHead,make('div',r.status,'mono meta'),make('div',r.why,'meta'))
    if(!r.ok && r.fix_hint) card.append(make('div','修复指引：'+r.fix_hint,'err-text'))
    reqGrid.append(card)
  }
  pane.append(reqGrid)

  pane.append(make('h4','可插拔选配模块（按需开启，不装也不阻塞主流程）','ob-section-title'))
  const optGrid=make('div',null,'ob-grid')
  for(const c of (data.optional_components || [])) {
    const card=make('div',null,'ob-item')
    const cHead=make('div',null,'ob-item-head')
    cHead.append(make('span',c.label),make('span',c.enabled ? '已启用' : '选配',c.enabled ? 'tag s-ac' : 'tag s-neu'))
    card.append(cHead,make('div',c.status,'mono meta'),make('div',c.how_to_configure,'meta'))
    optGrid.append(card)
  }
  pane.append(optGrid)
}

function renderOnboardingPromptsPane(data) {
  const pane=get('ob-pane-prompts')
  if(!pane || !data) return
  pane.replaceChildren()

  pane.append(make('h4','通用双传输 MCP 接入配置（任选 stdio 或 HTTP）','ob-section-title'))
  const mcpGrid=make('div',null,'ob-grid')
  for(const [title,code,label] of [
    ['Claude Desktop / Cursor / Windsurf (mcp.json)',data.mcp_client_configs?.stdio_json || '','MCP JSON 配置'],
    ['Claude Code 一行挂载命令',data.mcp_client_configs?.claude_code_cli || '','Claude Code 挂载命令'],
    ['Streamable HTTP MCP (远程/容器智能体)',data.mcp_client_configs?.streamable_http_json || '','HTTP MCP 配置']
  ]) {
    const box=make('div',null,'ob-prompt-card')
    const h=make('div',null,'ob-prompt-head')
    const copyBtn=make('button','复制配置','btn outline sm'); copyBtn.type='button'
    copyBtn.addEventListener('click',()=>void copyTextWithToast(code,label))
    h.append(make('strong',title),copyBtn)
    box.append(h,make('pre',code,'ob-code-box'))
    mcpGrid.append(box)
  }
  pane.append(mcpGrid)

  pane.append(make('h4','一键复制给智能体的接入与协作提示词（Agent-Friendly Prompts）','ob-section-title'))
  for(const p of (data.agent_prompts || [])) {
    const card=make('div',null,'ob-prompt-card')
    const h=make('div',null,'ob-prompt-head')
    const left=make('div')
    left.append(make('strong',p.title),make('div',`适用对象：${p.target_agent} · ${p.summary}`,'meta'))
    const btn=make('button',':clipboard: 一键复制提示词','btn outline sm'); btn.type='button'
    btn.addEventListener('click',()=>void copyTextWithToast(p.prompt,p.title))
    h.append(left,btn)
    card.append(h,make('pre',p.prompt,'ob-code-box'))
    pane.append(card)
  }
}

function renderOnboardingPluginsPane(pData) {
  const pane=get('ob-pane-plugins')
  if(!pane || !pData) return
  pane.replaceChildren()
  const canExec=authMode==='exec'

  if(canExec) {
    const form=make('form',null,'ob-plugin-form')
    form.append(make('strong','注册个人智能体 / 自定义执行器（保存后立即出现在新建任务下拉框）'))
    const row1=make('div',null,'ob-plugin-row')
    const idIn=make('input',null,'field sm mono'); idIn.placeholder='唯一 ID（如 my-agent、openclaw）'; idIn.required=true
    const nameIn=make('input',null,'field sm'); nameIn.placeholder='展示名称（如 我的个人智能体）'; nameIn.required=true
    const driverSel=make('select',null,'field select sm')
    for(const [val,lbl] of [
      ['mcp-worker','mcp-worker · MCP 主动领单回执（零网关推荐）'],
      ['openai-compatible','openai-compatible · OpenAI 兼容 API 直连'],
      ['cli','cli · 本机自定义命令行脚本'],
      ['webhook','webhook · 远端 HTTP Webhook 异步推送']
    ]) {
      const o=document.createElement('option'); o.value=val; o.textContent=lbl; driverSel.append(o)
    }
    row1.append(idIn,nameIn,driverSel)

    const row2=make('div',null,'ob-plugin-row')
    const modelIn=make('input',null,'field sm mono'); modelIn.placeholder='默认模型标识（可选，如 gpt-4o-mini）'
    const extraIn=make('input',null,'field sm mono'); extraIn.placeholder='按驱动选填：baseUrl / command / webhookUrl'
    const envIn=make('input',null,'field sm mono'); envIn.placeholder='API Key 环境变量名（如 MY_AGENT_API_KEY）'
    row2.append(modelIn,extraIn,envIn)

    const submitRow=make('div',null,'actions')
    const saveBtn=make('button','＋ 注册 / 更新个人智能体','btn primary sm'); saveBtn.type='submit'
    submitRow.append(saveBtn)
    form.append(row1,row2,submitRow)

    form.addEventListener('submit',async e=>{
      e.preventDefault()
      busy(saveBtn,true)
      try {
        const drv=driverSel.value
        const extra=extraIn.value.trim()
        const cfgObj={}
        if(drv==='openai-compatible') {
          if(extra) cfgObj.baseUrl=extra
          if(envIn.value.trim()) cfgObj.apiKeyEnv=envIn.value.trim()
        } else if(drv==='cli') {
          cfgObj.command=extra
        } else if(drv==='webhook') {
          cfgObj.webhookUrl=extra
          if(envIn.value.trim()) cfgObj.secretEnv=envIn.value.trim()
        }
        await api('/api/plugins/agents',{
          method:'POST',
          body:{
            id:idIn.value.trim(),
            name:nameIn.value.trim(),
            driver:drv,
            ...(modelIn.value.trim() ? {model:modelIn.value.trim()} : {}),
            config:cfgObj
          }
        })
        toast('个人智能体已注册并同步至任务派单列表','ok')
        await Promise.all([loadOnboardingModalData(true),loadModelCatalog()])
      } catch(err) {
        toast(err.message || '注册智能体失败','err')
      } finally {
        busy(saveBtn,false)
      }
    })
    pane.append(form)
  } else {
    pane.append(make('p','当前为只读浏览会话，输入配对口令连接后可增删个人智能体与启停组件。','meta'))
  }

  pane.append(make('h4','当前已注册智能体与内置通道插拔开关','ob-section-title'))
  const list=make('div',null,'ob-agent-list')
  const disabledSet=new Set(pData.disabled_builtins || [])
  for(const ag of (pData.agents || [])) {
    const row=make('div',null,'ob-agent-row')
    const info=make('div')
    info.append(
      make('strong',`${ag.name} (${ag.id}) `),
      make('span',ag.category==='custom' ? `个人智能体 · ${ag.driver}` : `内置 · ${ag.driver}`,ag.enabled ? 'tag s-ok' : 'tag s-neu'),
      make('div',ag.description || `默认模型：${ag.model || '自动'}`,'meta')
    )
    const acts=make('div',null,'actions')
    if(canExec && ag.category==='builtin') {
      const toggleBtn=make('button',ag.enabled ? '停用隐藏' : '重新启用','btn outline sm'); toggleBtn.type='button'
      toggleBtn.addEventListener('click',async()=>{
        busy(toggleBtn,true)
        try {
          const next=new Set(disabledSet)
          if(ag.enabled) next.add(ag.id); else next.delete(ag.id)
          await api('/api/plugins/components',{method:'POST',body:{disabled_agents:[...next]}})
          toast(`已${ag.enabled ? '停用' : '启用'} ${ag.name}`,'ok')
          await Promise.all([loadOnboardingModalData(true),loadModelCatalog()])
        } catch(err) {
          toast(err.message || '操作失败','err')
        } finally {busy(toggleBtn,false)}
      })
      acts.append(toggleBtn)
    }
    if(canExec && ag.category==='custom') {
      const delBtn=make('button','移除','btn danger sm'); delBtn.type='button'
      delBtn.addEventListener('click',async()=>{
        busy(delBtn,true)
        try {
          await api('/api/plugins/agents/delete',{method:'POST',body:{id:ag.id}})
          toast(`已移除个人智能体 ${ag.name}`,'ok')
          await Promise.all([loadOnboardingModalData(true),loadModelCatalog()])
        } catch(err) {
          toast(err.message || '移除失败','err')
        } finally {busy(delBtn,false)}
      })
      acts.append(delBtn)
    }
    row.append(info,acts)
    list.append(row)
  }
  pane.append(list)
}

async function loadOnboardingModalData(force=false) {
  if(!force && onboardingCache && pluginsCache) {
    renderOnboardingPrereqPane(onboardingCache)
    renderOnboardingPromptsPane(onboardingCache)
    renderOnboardingPluginsPane(pluginsCache)
    return
  }
  const [ob,pl]=await Promise.all([
    api('/api/console/onboarding'),
    api('/api/plugins')
  ])
  onboardingCache=ob
  pluginsCache=pl
  renderOnboardingPrereqPane(ob)
  renderOnboardingPromptsPane(ob)
  renderOnboardingPluginsPane(pl)
}

get('open-onboarding-btn')?.addEventListener('click',async()=>{
  if(!onboardingDialog) return
  switchObTab(activeObTab)
  if(!onboardingDialog.open) onboardingDialog.showModal()
  try {
    await loadOnboardingModalData(true)
  } catch(err) {
    toast(err.message || '加载接入诊断失败','err')
  }
})
get('onboarding-close')?.addEventListener('click',()=>onboardingDialog?.close())
get('onboarding-refresh')?.addEventListener('click',()=>void loadOnboardingModalData(true).then(()=>toast('已完成最新环境自检','ok')))
for(const btn of document.querySelectorAll('#onboarding-tabs button[data-ob-tab]')) {
  btn.addEventListener('click',()=>switchObTab(btn.dataset.obTab))
}
onboardingDialog?.addEventListener('click',e=>{if(e.target===onboardingDialog) onboardingDialog.close()})
// U2: disconnecting drops the paired session on this browser — confirm first
get('logout').addEventListener('click',()=>{
  closeAvatarMenu()
  openConfirm({
    title:'断开当前浏览器连接？',
    desc:'断开后需重新输入配对口令（或只读令牌）才能继续使用指挥台；任务本身不受影响。',
    okLabel:'确认断开',
    onConfirm:disconnectSession
  })
})
async function disconnectSession() {
  // P8: close all open dialogs, stop background timers, and wipe cached view state cleanly
  for(const d of document.querySelectorAll('dialog[open]')) {try {d.close()} catch {}}
  clearInterval(pollTimer); pollTimer=null
  for(const t of [wsReconnectTimer,wsSyncTimer,wsLogTimer,detailRetryTimer,refreshRetryTimer]) {if(t) clearTimeout(t)}
  wsReconnectTimer=null; wsSyncTimer=null; wsLogTimer=null; detailRetryTimer=null; refreshRetryTimer=null
  if(ws) {try{ws.close()}catch{};ws=null}
  try {await api('/api/dashboard/logout',{method:'POST',body:{}})} catch {}
  authMode=null; lastBuildMeta=null; liveSocketState='connecting'
  tasksData=[]; projectsData=[]; selectedTaskId=null; tasksLoadError=null
  detailCache={id:null,events:[],output:{progress:'',log:''},collab:null,diff:null,archives:[],artifactName:null,artifactPreview:null}
  detailBundleLru.clear(); artifactTextCache.clear(); apiEtagCache.clear()
  selectedMediaKeys.clear(); mediaSelectionTaskId=null; mediaArchiveFeedback=''; mediaArchiveError=false
  taskScope='mine'; taskQueueMode='active'; statusChipsCollapsed=false; batchTitleIds=[]
  taskLayout='flat'; mobileFiltersOpen=false; lastInboxKey=''
  if(mobileDetailOpen) closeMobileDetail({restoreScroll:false})
  get('action-inbox-items')?.replaceChildren()
  clearWorkbenchState()
  try {
    localStorage.removeItem(composerDraftKey)
    localStorage.removeItem(composerDraftBackupKey)
    localStorage.removeItem('jarvis.web.selected_model')
  } catch {}
  try {
    sessionStorage.removeItem(notifStorageKey)
  } catch {}
  try {
    window.__jarvisController?.resetForLogout?.()
  } catch {}
  syncStatusChipsVisibility()
  expandedParentIds.clear(); detailUiState.clear(); autoEvaluatedTaskIds.clear()
  lastQuotaData=null; lastAssetsData=null; lastSweepPayload=null; lastRsiReport=null; lastSecretaryBrief=null; rsiWindowDays=7; lastModelListKey=''; pendingDetailRender=false
  knownTaskMilestones.clear(); taskMilestonesSeeded=false
  updateAuthBadge()
  get('task-tree').replaceChildren()
  get('task-detail').replaceChildren()
  delete get('task-detail').dataset.taskId
  get('quotas').replaceChildren()
  get('runs').replaceChildren()
  get('sweep-sections').replaceChildren()
  get('rsi-body')?.replaceChildren()
  get('farm-grid').replaceChildren()
  const fab=get('back-to-list'); if(fab) fab.hidden=true
  get('dashboard').hidden=true; get('unlock').hidden=false
  get('status').textContent='已断开当前浏览器连接'
}

document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && authMode && Date.now()-lastFullRefreshAt>=15000) {
    void refreshAll({silent401:true})
  }
})

void refreshAll({silent401:true})

// ───────────────────────────────────────────────────────────────────────────
// 多主题运行时：v1 = 现有界面（DOM/CSS 原地保留），v2/v3/v4 = 按需加载的独立主题
// ───────────────────────────────────────────────────────────────────────────
function syncThemeControls() {
  const seg=get('seg-theme')
  if(seg) {
    for(const b of seg.querySelectorAll('button')) {
      const id=b.dataset.v
      const entry=THEME_REGISTRY[id]
      const ready=entry?.ready===true
      b.disabled=!ready
      b.setAttribute('aria-pressed',String(id===activeThemeId))
      b.title=ready ? (entry.label||id) : `${entry?.label||id} · 尚未上线`
    }
  }
  for(const el of document.querySelectorAll('[data-theme-only]')) {
    el.hidden=el.dataset.themeOnly!==activeThemeId
  }
}

function setThemeLoading(on,text) {
  const box=get('theme-loading')
  if(!box) return
  if(text) {const label=get('theme-loading-text'); if(label) label.textContent=text}
  box.hidden=!on
}

function ensureThemeStylesheet(href) {
  if(!href) return Promise.resolve()
  const existing=themeLinkEls.get(href)
  if(existing) {
    if(existing.dataset.loaded==='1') return Promise.resolve()
    return new Promise((resolve,reject)=>{
      existing.addEventListener('load',()=>resolve(),{once:true})
      existing.addEventListener('error',()=>reject(new Error('主题样式加载失败：'+href)),{once:true})
    })
  }
  return new Promise((resolve,reject)=>{
    const link=document.createElement('link')
    link.rel='stylesheet'
    link.href=href
    link.addEventListener('load',()=>{link.dataset.loaded='1';resolve()},{once:true})
    link.addEventListener('error',()=>{themeLinkEls.delete(href);link.remove();reject(new Error('主题样式加载失败：'+href))},{once:true})
    document.head.append(link)
    themeLinkEls.set(href,link)
  })
}

// Theme modules never import dashboard.js: everything they need is injected through this facade.
// `legacy.adopt` moves an existing v1 container (never its children) into the theme layout, so every v1
// renderer keeps writing into the same element and all get()/querySelector lookups keep working.
const legacyAdopted=new Map()
function adoptLegacyNode(nodeOrId,target,{prepend=false}={}) {
  const el=typeof nodeOrId==='string' ? get(nodeOrId) : nodeOrId
  if(!el || !target) return null
  if(!legacyAdopted.has(el)) {
    legacyAdopted.set(el,{parent:el.parentNode,next:el.nextSibling})
  }
  if(prepend) target.prepend(el)
  else target.append(el)
  return el
}
function restoreLegacyDom() {
  for(const [el,anchor] of legacyAdopted) {
    try {
      if(anchor.parent && anchor.parent.isConnected) anchor.parent.insertBefore(el,anchor.next && anchor.next.isConnected ? anchor.next : null)
      else document.querySelector('#view-tasks .wb-main')?.append(el)
    } catch {}
  }
  legacyAdopted.clear()
}
function notifyTheme(kind) {
  if(activeThemeId==='v1' || !activeTheme) return
  try {activeTheme.onCoreEvent?.(kind)} catch {}
}

// 主题侧展开/收起子任务：直接复用 v1 卡片上的折叠按钮，避免复制血缘展开逻辑
function toggleTaskBranch(id) {
  const btn=get('task-tree')?.querySelector(`.task-node[data-task-id="${CSS.escape(id)}"] .child-toggle-btn`)
  if(!btn) return false
  btn.click()
  return true
}

function themeCtx() {
  return {
    get,make,icon,setIconText,stripLeadingEmoji,api,toast,openConfirm,openLightbox,
    bindAction,runAction,busy,makeActivatable,bindTablistKeys,errorState,
    tag,statusTag,toneGlyph,waitingSpec,cardStatusShortLabel,runTag,taskTier,TIER_META,stageToneOfJob,
    fmtDuration,formatFullDateTime,localTime,formatByteSize,fmtEast8Ms,count,compactNum,
    agentIconEl,agentBadgeEl,renderMarkdown,wrapCollapsibleMd,wrapClampedMd,
    reduceMotion:reducedMotion,
    legacy:{
      adopt:adoptLegacyNode,
      restoreAll:restoreLegacyDom,
      isAdopted:(id)=>legacyAdopted.has(typeof id==='string'?id:id?.id)
    },
    themes:()=>Object.values(THEME_REGISTRY).filter(e=>e.ready===true).map(e=>({id:e.id,label:e.label})),
    state:()=>({
      activeTab,authMode,tasksData,selectedTaskId,selectedDetailTab,expandedParentIds,
      taskQueueMode,taskScope,taskFilter,taskSearch,taskProjFilter,taskLayout,
      detailCache,lastQuotaData,lastSweepPayload,lastRsiReport,lastSecretaryBrief,
      nodesData,lastAssetsData,lastBuildMeta,projectsData,mobileDetailOpen
    }),
    inbox:()=>computeActionInbox(),
    actions:{
      selectTask:selectTaskById,
      loadTaskDetail:(id,forceArtifact=false,opts={})=>loadTaskDetail(id,forceArtifact,opts),
      expandBranch:(id)=>toggleTaskBranch(id),
      collapseBranch:(id)=>toggleTaskBranch(id),
      toggleBranch:(id)=>toggleTaskBranch(id),
      renderTaskTree:()=>renderTaskTree(),
      switchTab:(tab)=>switchTab(tab),
      openInboxTarget:(item)=>openInboxTarget(item),
      toggleComposer:(open)=>toggleComposer(open),
      switchTheme:(id)=>switchTheme(id),
      setMode:(mode)=>{prefs.mode=mode;applyAppearance()},
      refreshAll:(opts={})=>refreshAll(opts),
      refreshTasks,refreshSweep,refreshRsiAndBrief,refreshNodes,refreshAssets,refreshFarm,loadProjects,
      saveWorkbenchState
    }
  }
}

async function loadThemeInstance(id) {
  const entry=THEME_REGISTRY[id]
  if(!entry) throw new Error('未知主题：'+id)
  if(!entry.module) return null
  await ensureThemeStylesheet(entry.css)
  const mod=await import(entry.module)
  const factory=mod.default || mod.createTheme
  if(typeof factory!=='function') throw new Error('主题模块缺少默认导出：'+entry.module)
  return factory(themeCtx())
}

function rerenderActiveView({initial=false}={}) {
  if(activeThemeId==='v1') {
    if(!initial) void refreshAll({silent401:true})
    return
  }
  activeTheme?.render?.all?.()
}

async function switchTheme(id,{initial=false}={}) {
  const entry=THEME_REGISTRY[id]
  if(!entry) {toast('未知主题：'+id,'warn');return false}
  if(!entry.ready) {toast(`${entry.label} 尚未上线`,'warn');return false}
  if(id===activeThemeId && (id==='v1' || activeTheme)) return true
  if(themeSwitchInflight) {try{await themeSwitchInflight}catch{}}
  const run=async()=>{
    const previousId=activeThemeId
    const previousTheme=activeTheme
    setThemeLoading(true,`正在切换到 ${entry.label}…`)
    try {
      if(id==='v1') {
        if(previousTheme?.unmount) {try{previousTheme.unmount()}catch{}}
        restoreLegacyDom()
        activeTheme=null
        activeThemeId='v1'
        root.dataset.theme='v1'
        if(!initial) prefs.theme='v1'
        syncThemeControls()
        try {localStorage.setItem(prefsKey,JSON.stringify(prefs))} catch {}
        rerenderActiveView({initial})
        return true
      }
      const instance=await loadThemeInstance(id)
      if(previousTheme?.unmount) {try{previousTheme.unmount()}catch{}}
      restoreLegacyDom()
      activeTheme=instance
      activeThemeId=id
      root.dataset.theme=id
      if(!initial) prefs.theme=id
      const mount=get('theme-mount')
      if(mount) {mount.hidden=false;mount.replaceChildren()}
      instance?.mount?.(mount)
      syncThemeControls()
      try {localStorage.setItem(prefsKey,JSON.stringify(prefs))} catch {}
      rerenderActiveView({initial})
      return true
    } catch(err) {
      activeThemeId=previousId
      activeTheme=previousTheme
      root.dataset.theme=previousId
      syncThemeControls()
      toast(`主题切换失败，已回到 ${THEME_REGISTRY[previousId]?.label||previousId}：${err?.message||'未知错误'}`,'err')
      return false
    } finally {
      setThemeLoading(false)
    }
  }
  themeSwitchInflight=run().finally(()=>{themeSwitchInflight=null})
  return themeSwitchInflight
}

// 主题感知的任务选中：v1 走原有 DOM 增量更新，其他主题交给主题自己重绘
function selectTaskById(id,{reveal=true}={}) {
  if(!id) return
  selectedTaskId=id
  saveWorkbenchState()
  if(activeThemeId==='v1') {
    if(!syncSelectedTaskNodeInPlace(id)) renderTaskTree()
    if(reveal) revealDetailOnNarrow()
  } else {
    activeTheme?.render?.tasks?.()
  }
  void loadTaskDetail(id,true)
}

if(activeThemeId!=='v1') void switchTheme(activeThemeId,{initial:true})
