import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {projectNodeCompatibility} from './nodes.mjs'

const skipNames=new Set([
  'Library','Movies','Music','Pictures','Public','Downloads','Applications','tools','node_modules',
  'Desktop','Documents','code','DevEcoStudioProjects','Projects','projects','workspace','repos','Developer','GitHub'
])
const markers=[
  '.git','package.json','pyproject.toml','Cargo.toml','go.mod','pom.xml',
  'build.gradle','build.gradle.kts','settings.gradle.kts','CMakeLists.txt','Makefile'
]

let scanCache={at:0,key:'',items:[]}
const gitStateCache=new Map()

function defaultRoots(home=os.homedir()) {
  return [
    {dir:home,group:'主目录'},
    {dir:path.join(home,'code'),group:'code'},
    {dir:path.join(home,'Projects'),group:'Projects'},
    {dir:path.join(home,'projects'),group:'projects'},
    {dir:path.join(home,'workspace'),group:'workspace'},
    {dir:path.join(home,'repos'),group:'repos'},
    {dir:path.join(home,'Developer'),group:'Developer'},
    {dir:path.join(home,'GitHub'),group:'GitHub'},
    {dir:path.join(home,'Documents'),group:'Documents'},
    {dir:path.join(home,'Desktop'),group:'Desktop'},
    {dir:path.join(home,'DevEcoStudioProjects'),group:'DevEcoStudio'}
  ]
}

function hasProjectShape(dir) {
  try {
    if(markers.some(m=>fs.existsSync(path.join(dir,m)))) return true
    const entries=fs.readdirSync(dir,{withFileTypes:true})
    return entries.some(e=>e.isDirectory() && !e.name.startsWith('.') && e.name!=='node_modules' &&
      markers.some(m=>fs.existsSync(path.join(dir,e.name,m))))
  } catch {return false}
}

function readTodoHint(dir) {
  for(const file of ['PROGRESS.md','TODO.md','PLAN.md']) {
    const target=path.join(dir,file)
    if(!fs.existsSync(target)) continue
    try {
      const content=fs.readFileSync(target,'utf8').slice(0,16384)
      const unchecked=content.split('\n').map(l=>l.match(/^\s*[-*]\s*\[\s\]\s+(.+)/)?.[1]?.trim()).filter(Boolean)
      if(unchecked.length) return {source:file,count:unchecked.length,first:unchecked[0].slice(0,80)}
    } catch {}
  }
  return null
}

function inspectGit(dir,force=false) {
  const gitEntry=path.join(dir,'.git')
  if(!fs.existsSync(gitEntry)) return {is_git:false,branch:null,dirty_count:0}
  let stamp=''
  try {
    const headSt=fs.statSync(path.join(gitEntry,'HEAD'))
    let idxMtime=0
    try {idxMtime=fs.statSync(path.join(gitEntry,'index')).mtimeMs} catch {}
    stamp=`${headSt.mtimeMs}:${idxMtime}`
  } catch {}
  const nowMs=Date.now()
  const hit=gitStateCache.get(dir)
  if(!force && stamp && hit && hit.stamp===stamp && nowMs-hit.at<90000) return hit.value
  try {
    const branch=execFileSync('git',['-C',dir,'rev-parse','--abbrev-ref','HEAD'],
      {encoding:'utf8',timeout:1500,stdio:['ignore','pipe','ignore']}).trim() || 'main'
    const status=execFileSync('git',['-C',dir,'status','--porcelain'],
      {encoding:'utf8',timeout:2000,stdio:['ignore','pipe','ignore']})
    const dirty=status.split('\n').filter(Boolean).length
    const value={is_git:true,branch,dirty_count:dirty}
    if(stamp) {
      if(gitStateCache.has(dir)) gitStateCache.delete(dir)
      else if(gitStateCache.size>=256) gitStateCache.delete(gitStateCache.keys().next().value)
      gitStateCache.set(dir,{stamp,at:nowMs,value})
    }
    return value
  } catch {
    return {is_git:true,branch:null,dirty_count:0}
  }
}

export function scanProjects({roots,force=false}={}) {
  const configured=Array.isArray(roots) && roots.length
    ? roots.map(r=>typeof r==='string'?{dir:r,group:path.basename(r)||'项目'}:r)
    : defaultRoots()
  const key=JSON.stringify(configured)
  if(!force && scanCache.key===key && Date.now()-scanCache.at<60000) return scanCache.items
  const seen=new Set(), items=[]
  for(const {dir,group} of configured) {
    if(!dir || !fs.existsSync(dir)) continue
    let entries=[]
    try {entries=fs.readdirSync(dir,{withFileTypes:true})} catch {continue}
    for(const entry of entries) {
      if(!entry.isDirectory() || entry.name.startsWith('.') || skipNames.has(entry.name)) continue
      let full
      try {full=(fs.realpathSync.native || fs.realpathSync)(path.join(dir,entry.name))} catch {continue}
      if(seen.has(full) || !hasProjectShape(full)) continue
      seen.add(full)
      let mtimeMs=0
      try {mtimeMs=fs.statSync(full).mtimeMs} catch {}
      const git=inspectGit(full,force)
      const todo=readTodoHint(full)
      const compat=projectNodeCompatibility(full)
      items.push({
        name:entry.name,
        path:full,
        group,
        ...git,
        ...compat,
        todo_hint:todo,
        updated_ms:Math.round(mtimeMs)
      })
    }
  }
  items.sort((a,b)=>
    (b.name==='agent-console')-(a.name==='agent-console') ||
    (b.is_git?1:0)-(a.is_git?1:0) ||
    b.updated_ms-a.updated_ms ||
    a.name.localeCompare(b.name,'zh-CN'))
  scanCache={at:Date.now(),key,items}
  return items
}

export function isScannedProject(targetPath,options) {
  if(!targetPath || typeof targetPath!=='string') return false
  let resolved
  try {resolved=fs.realpathSync(targetPath)} catch {return false}
  return scanProjects(options).some(p=>p.path===resolved)
}
