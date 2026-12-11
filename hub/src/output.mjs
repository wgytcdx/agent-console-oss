import fs from 'node:fs'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {root,fail} from './config.mjs'
import {redact} from './dispatch.mjs'
import {isIgnoredArtifactPath} from './ledger.mjs'
import {inspectNestedRepoChanges,inspectNestedRepoChangesAsync} from './worktree.mjs'
import {INPUT_EXT_SPECS,extractInputExt} from './input-attachments.mjs'

const execFileAsync=promisify(execFile)
const thumbInflight=new Map()
const rootRealCache=new Map()
function resolveHubRoot(base=root) {
  const hit=rootRealCache.get(base)
  if(hit) return hit
  const resolved=fs.realpathSync(base)
  if(rootRealCache.size>=32) rootRealCache.clear()
  rootRealCache.set(base,resolved)
  return resolved
}
async function resolveHubRootAsync(base=root) {
  const hit=rootRealCache.get(base)
  if(hit) return hit
  const resolved=await fs.promises.realpath(base)
  if(rootRealCache.size>=32) rootRealCache.clear()
  rootRealCache.set(base,resolved)
  return resolved
}

const limit=65536
function read(file,tail,optional=false,maxBytes=limit) {
  let fd
  try {
    if(fs.realpathSync(file)!==file) fail('文件路径已经改变',409)
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const stat=fs.fstatSync(fd)
    if(!stat.isFile() || stat.nlink!==1) fail('仅支持任务目录中的独立普通文件',409)
    const length=Math.min(stat.size,maxBytes), data=Buffer.alloc(length)
    const n=fs.readSync(fd,data,0,length,tail ? stat.size-length : 0)
    return {bytes:data.subarray(0,n),truncated:stat.size>maxBytes}
  } catch(e) {
    if(optional && e.code==='ENOENT') return {bytes:Buffer.alloc(0),truncated:false}
    if(e.code==='ENOENT') fail('产物已不存在',404)
    throw e
  } finally {if(fd!==undefined) fs.closeSync(fd)}
}
export function output(task,cfg) {
  // Resolve the Hub root once for macOS /var -> /private/var temporary roots.
  const base=resolveHubRoot(root)
  const tail=file=>redact(read(file,true,true).bytes.toString('utf8'),cfg)
  return {progress:tail(path.join(base,'workspaces',task.id,'PROGRESS.md')),log:tail(path.join(base,'logs',task.id+'.log'))}
}
export const RAW_IMAGE_MIME={
  '.png':'image/png',
  '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg',
  '.webp':'image/webp',
  '.gif':'image/gif',
  '.svg':'image/svg+xml',
  '.bmp':'image/bmp',
  '.ico':'image/x-icon',
  '.avif':'image/avif',
  '.tif':'image/tiff',
  '.tiff':'image/tiff',
  '.heic':'image/heic',
  '.heif':'image/heif'
}
export const PASSTHROUGH_THUMB_EXTS=new Set(['.svg','.gif','.ico'])
export const ALWAYS_TRANSCODE_PREVIEW_EXTS=new Set(['.heic','.heif','.tif','.tiff'])
export const SVG_SANDBOX_CSP="default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
export const isRawImageExt=ext=>Object.hasOwn(RAW_IMAGE_MIME,String(ext || '').toLowerCase())
export const isSvgExt=ext=>String(ext || '').toLowerCase()==='.svg'
export function mediaSecurityHeaders(contentType) {
  const headers={'X-Content-Type-Options':'nosniff','X-Agent-Console':'1'}
  if(contentType==='image/svg+xml') headers['Content-Security-Policy']=SVG_SANDBOX_CSP
  return headers
}
function etagHeaderMatches(ifNoneMatch,etag) {
  if(!ifNoneMatch || !etag) return false
  const raw=String(ifNoneMatch).trim()
  if(raw==='*') return true
  const norm=s=>String(s || '').trim().replace(/^W\//,'')
  const target=norm(etag)
  return raw.split(',').some(part=>norm(part)===target)
}
const RAW_VIDEO_MIME={
  '.mp4':'video/mp4',
  '.webm':'video/webm',
  '.mov':'video/quicktime'
}
const RAW_IMAGE_MAX_BYTES=25*1024*1024
const RAW_VIDEO_MAX_BYTES=256*1024*1024
const PACKAGE_MAX_BYTES=1024*1024*1024

const COMPOUND_PACKAGE_EXTS=[
  ['.app.zip',{kind:'mac',badge:'macOS 应用包 (.app.zip)',platform:'macOS',mime:'application/zip',installable_android:false,installable_mac:true}],
  ['.app.tar.gz',{kind:'mac',badge:'macOS 应用包 (.app.tar.gz)',platform:'macOS',mime:'application/gzip',installable_android:false,installable_mac:true}],
  ['.tar.gz',{kind:'archive',badge:'压缩资源包 (.tar.gz)',platform:'资源包',mime:'application/gzip',installable_android:false,installable_mac:false}],
  ['.tar.bz2',{kind:'archive',badge:'压缩资源包 (.tar.bz2)',platform:'资源包',mime:'application/x-bzip2',installable_android:false,installable_mac:false}],
  ['.tar.xz',{kind:'archive',badge:'压缩资源包 (.tar.xz)',platform:'资源包',mime:'application/x-xz',installable_android:false,installable_mac:false}]
]

const SINGLE_PACKAGE_EXTS={
  '.apk':{kind:'apk',badge:'Android 安装包 (.apk)',platform:'Android',mime:'application/vnd.android.package-archive',installable_android:true,installable_mac:false},
  '.aab':{kind:'apk',badge:'Android App Bundle (.aab)',platform:'Android',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.xapk':{kind:'apk',badge:'Android 扩展安装包 (.xapk)',platform:'Android',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.dmg':{kind:'mac',badge:'macOS 安装映像 (.dmg)',platform:'macOS',mime:'application/x-apple-diskimage',installable_android:false,installable_mac:true},
  '.pkg':{kind:'mac',badge:'macOS 安装包 (.pkg)',platform:'macOS',mime:'application/octet-stream',installable_android:false,installable_mac:true},
  '.mpkg':{kind:'mac',badge:'macOS 安装包 (.mpkg)',platform:'macOS',mime:'application/octet-stream',installable_android:false,installable_mac:true},
  '.ipa':{kind:'mobile',badge:'iOS 安装包 (.ipa)',platform:'iOS',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.exe':{kind:'desktop',badge:'Windows 安装包 (.exe)',platform:'Windows',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.msi':{kind:'desktop',badge:'Windows 安装器 (.msi)',platform:'Windows',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.deb':{kind:'desktop',badge:'Linux 安装包 (.deb)',platform:'Linux',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.rpm':{kind:'desktop',badge:'Linux 安装包 (.rpm)',platform:'Linux',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.appimage':{kind:'desktop',badge:'Linux 应用包 (.AppImage)',platform:'Linux',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.zip':{kind:'archive',badge:'压缩资源包 (.zip)',platform:'资源包',mime:'application/zip',installable_android:false,installable_mac:false},
  '.tgz':{kind:'archive',badge:'压缩资源包 (.tgz)',platform:'资源包',mime:'application/gzip',installable_android:false,installable_mac:false},
  '.7z':{kind:'archive',badge:'压缩资源包 (.7z)',platform:'资源包',mime:'application/x-7z-compressed',installable_android:false,installable_mac:false},
  '.rar':{kind:'archive',badge:'压缩资源包 (.rar)',platform:'资源包',mime:'application/vnd.rar',installable_android:false,installable_mac:false},
  '.jar':{kind:'archive',badge:'Java 构建包 (.jar)',platform:'资源包',mime:'application/java-archive',installable_android:false,installable_mac:false},
  '.war':{kind:'archive',badge:'Web 归档包 (.war)',platform:'资源包',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.whl':{kind:'archive',badge:'Python 构建包 (.whl)',platform:'资源包',mime:'application/octet-stream',installable_android:false,installable_mac:false},
  '.vsix':{kind:'archive',badge:'扩展安装包 (.vsix)',platform:'扩展包',mime:'application/octet-stream',installable_android:false,installable_mac:false}
}

export function classifyPackageArtifact(name) {
  if(typeof name!=='string' || !name.trim()) return null
  const lower=name.trim().toLowerCase()
  for(const [suffix,spec] of COMPOUND_PACKAGE_EXTS) {
    if(lower.endsWith(suffix)) return {...spec,ext:suffix}
  }
  const ext=path.extname(lower)
  if(ext && Object.hasOwn(SINGLE_PACKAGE_EXTS,ext)) return {...SINGLE_PACKAGE_EXTS[ext],ext}
  return null
}

export function resolveTaskFileCandidate(task,normalized,hubRoot=resolveHubRoot(root)) {
  const child=normalized.match(/^child-artifacts\/([a-f0-9-]{36})\/(outputs\/.+)$/i)
  if(child && !task.artifacts?.includes(normalized)) fail('子任务产物未登记',404)
  const ws=path.join(hubRoot,'workspaces',child?.[1] || task.id)
  if(child) normalized=child[2]
  const wsResolved=path.resolve(ws,normalized)
  if(!wsResolved.startsWith(ws+path.sep)) fail('文件路径越界',403)
  if(fs.existsSync(wsResolved)) return {baseDir:ws,resolved:wsResolved}
  if(normalized.startsWith('repository/') && task.worktree_path && fs.existsSync(task.worktree_path)) {
    const wtReal=fs.realpathSync(task.worktree_path)
    const rel=normalized.slice('repository/'.length)
    const wtResolved=path.resolve(wtReal,rel)
    if(!wtResolved.startsWith(wtReal+path.sep)) fail('文件路径越界',403)
    return {baseDir:wtReal,resolved:wtResolved}
  }
  return {baseDir:ws,resolved:wsResolved}
}

export function artifact(task,name,cfg) {
  if(typeof name!=='string' || !name || name.includes('\0') || name.includes('\\')) fail('产物路径无效',403)
  if(path.isAbsolute(name) || name.split('/').some(seg=>seg==='..' || seg==='.')) fail('产物路径无效',403)
  if(!task.artifacts.includes(name)) fail('产物未登记',404)
  const {baseDir,resolved:file}=resolveTaskFileCandidate(task,name)
  if(!file.startsWith(baseDir+path.sep)) fail('产物路径无效',403)
  const {bytes,truncated}=read(file,false)
  let preview=''
  if(!bytes.includes(0)) {
    try {preview=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:truncated})}
    catch {return {name,binary:true,truncated}}
  } else return {name,binary:true,truncated}
  return {name,binary:false,truncated,preview:redact(preview,cfg)}
}

export function rawImage(task,name,{metaOnly=false}={}) {
  if(typeof name!=='string' || !name.trim() || name.includes('\0') || name.includes('\\')) fail('非法文件路径',403)
  const normalized=name.trim()
  if(path.isAbsolute(normalized) || normalized.split('/').some(seg=>seg==='..' || seg==='.')) fail('非法文件路径',403)
  const ext=path.extname(normalized).toLowerCase()
  const contentType=Object.hasOwn(RAW_IMAGE_MIME,ext) ? RAW_IMAGE_MIME[ext] : null
  if(!contentType) fail('仅支持常见图片格式（PNG/JPG/WebP/GIF/SVG/BMP/ICO/AVIF/TIFF/HEIC）原图读取',415)
  const allowed=(Array.isArray(task.artifacts) && task.artifacts.includes(normalized)) ||
    task.spec?.reference_image===normalized ||
    (Array.isArray(task.spec?.reference_images) && task.spec.reference_images.includes(normalized))
  if(!allowed) fail('图片产物未登记',404)
  const {baseDir,resolved}=resolveTaskFileCandidate(task,normalized)
  let real
  try {real=fs.realpathSync(resolved)}
  catch(e) {
    if(e.code==='ENOENT') fail('图片文件不存在',404)
    throw e
  }
  if(real!==resolved || !real.startsWith(baseDir+path.sep)) fail('禁止访问符号链接或越界路径',403)
  let fd
  try {
    fd=fs.openSync(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const stat=fs.fstatSync(fd)
    if(!stat.isFile() || stat.nlink!==1) fail('仅支持独立普通图片文件',403)
    if(stat.size>RAW_IMAGE_MAX_BYTES) fail('图片文件过大',413)
    const etag=`"img-${createHash('sha1').update(`${task.id}:${normalized}:${stat.size}:${stat.mtimeMs}:raw`).digest('base64url').slice(0,20)}"`
    if(metaOnly) return {bytes:null,contentType,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag}
    const bytes=fs.readFileSync(fd)
    return {bytes,contentType,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag}
  } catch(e) {
    if(e.code==='ENOENT') fail('图片文件不存在',404)
    if(e.code==='ELOOP') fail('禁止访问符号链接',403)
    throw e
  } finally {if(fd!==undefined) fs.closeSync(fd)}
}

export function openRawMedia(task,name,{keepFd=false}={}) {
  if(typeof name!=='string' || !name.trim() || name.includes('\0') || name.includes('\\')) fail('非法文件路径',403)
  const normalized=name.trim()
  if(path.isAbsolute(normalized) || normalized.split('/').some(seg=>seg==='..' || seg==='.')) fail('非法文件路径',403)
  const ext=path.extname(normalized).toLowerCase()
  const isVideo=Object.hasOwn(RAW_VIDEO_MIME,ext)
  const contentType=(Object.hasOwn(RAW_IMAGE_MIME,ext) ? RAW_IMAGE_MIME[ext] : null) || (isVideo ? RAW_VIDEO_MIME[ext] : null)
  if(!contentType) fail('仅支持常见图片（PNG/JPG/WebP/GIF/SVG/BMP/ICO/AVIF/TIFF/HEIC）或 MP4/WebM/MOV 视频读取',415)
  const allowed=(Array.isArray(task.artifacts) && task.artifacts.includes(normalized)) ||
    (!isVideo && (
      task.spec?.reference_image===normalized ||
      (Array.isArray(task.spec?.reference_images) && task.spec.reference_images.includes(normalized))
    ))
  if(!allowed) fail(isVideo ? '视频产物未登记' : '图片产物未登记',404)
  const {baseDir,resolved}=resolveTaskFileCandidate(task,normalized)
  let real
  try {real=fs.realpathSync(resolved)}
  catch(e) {
    if(e.code==='ENOENT') fail(isVideo ? '视频文件不存在' : '图片文件不存在',404)
    throw e
  }
  if(real!==resolved || !real.startsWith(baseDir+path.sep)) fail('禁止访问符号链接或越界路径',403)
  let fd, transferred=false
  try {
    fd=fs.openSync(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    const stat=fs.fstatSync(fd)
    if(!stat.isFile() || stat.nlink!==1) fail('仅支持独立普通媒体文件',403)
    const maxBytes=isVideo ? RAW_VIDEO_MAX_BYTES : RAW_IMAGE_MAX_BYTES
    if(stat.size>maxBytes) fail(isVideo ? '视频文件过大' : '图片文件过大',413)
    const etag=`"${isVideo?'vid':'img'}-${createHash('sha1').update(`${task.id}:${normalized}:${stat.size}:${stat.mtimeMs}:raw`).digest('base64url').slice(0,20)}"`
    if(keepFd) {
      transferred=true
      return {fd,isVideo,contentType,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag}
    }
    return {fd:null,isVideo,contentType,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag}
  } catch(e) {
    if(e.code==='ENOENT') fail(isVideo ? '视频文件不存在' : '图片文件不存在',404)
    if(e.code==='ELOOP') fail('禁止访问符号链接',403)
    throw e
  } finally {
    if(!transferred && fd!==undefined) fs.closeSync(fd)
  }
}

export function openTaskDownload(task,name,{keepFd=false}={}) {
  if(typeof name!=='string' || !name.trim() || name.includes('\0') || name.includes('\\')) fail('非法文件路径',403)
  const normalized=name.trim()
  if(path.isAbsolute(normalized) || normalized.split('/').some(seg=>seg==='..' || seg==='.')) fail('非法文件路径',403)
  if(!Array.isArray(task.artifacts) || !task.artifacts.includes(normalized)) fail('下载产物未登记',404)
  const {baseDir,resolved}=resolveTaskFileCandidate(task,normalized)
  let real
  try {real=fs.realpathSync(resolved)}
  catch(e) {
    if(e.code==='ENOENT') fail('产物文件不存在',404)
    throw e
  }
  if(real!==resolved || !real.startsWith(baseDir+path.sep)) fail('禁止访问符号链接或越界路径',403)
  const pkg=classifyPackageArtifact(normalized)
  const ext=extractInputExt(normalized)
  const inputMime=ext && Object.hasOwn(INPUT_EXT_SPECS,ext) ? INPUT_EXT_SPECS[ext].mime : null
  const contentType=pkg?.mime || (Object.hasOwn(RAW_IMAGE_MIME,ext) ? RAW_IMAGE_MIME[ext] : null) || (Object.hasOwn(RAW_VIDEO_MIME,ext) ? RAW_VIDEO_MIME[ext] : null) || inputMime || 'application/octet-stream'
  const fileName=path.basename(normalized)
  const asciiFallback=fileName.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_') || 'download.bin'
  const disposition=`attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
  let fd, transferred=false
  try {
    fd=fs.openSync(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    const stat=fs.fstatSync(fd)
    if(!stat.isFile() || stat.nlink!==1) fail('仅支持独立普通产物文件',403)
    if(stat.size>PACKAGE_MAX_BYTES) fail('产物文件超过下载上限',413)
    const etag=`"pkg-${createHash('sha1').update(`${task.id}:${normalized}:${stat.size}:${stat.mtimeMs}:dl`).digest('base64url').slice(0,20)}"`
    if(keepFd) {
      transferred=true
      return {fd,contentType,disposition,fileName,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag,packageInfo:pkg}
    }
    return {fd:null,contentType,disposition,fileName,resolvedPath:resolved,mtimeMs:stat.mtimeMs,size:stat.size,etag,packageInfo:pkg}
  } catch(e) {
    if(e.code==='ENOENT') fail('产物文件不存在',404)
    if(e.code==='ELOOP') fail('禁止访问符号链接',403)
    throw e
  } finally {
    if(!transferred && fd!==undefined) fs.closeSync(fd)
  }
}

const TERMINAL_MANIFEST_STATUSES=new Set(['已通过','已打回'])
const TERMINAL_MANIFEST_CACHE_MAX=256
const MANIFEST_LSTAT_BATCH_SIZE=64
const terminalManifestCache=new Map()
const terminalManifestInflight=new Map()

export function clearTaskArtifactManifestCache() {
  terminalManifestCache.clear()
}

function getTerminalManifestCache(key) {
  if(!key) return null
  const hit=terminalManifestCache.get(key)
  if(!hit) return null
  terminalManifestCache.delete(key)
  terminalManifestCache.set(key,hit)
  return hit
}

function putTerminalManifestCache(key,value) {
  if(!key) return
  if(terminalManifestCache.has(key)) terminalManifestCache.delete(key)
  terminalManifestCache.set(key,value)
  while(terminalManifestCache.size>TERMINAL_MANIFEST_CACHE_MAX) {
    const oldest=terminalManifestCache.keys().next().value
    if(oldest===undefined) break
    terminalManifestCache.delete(oldest)
  }
}

function buildTerminalManifestCacheKey(task,cleanArts,diffData,baseRoot,opts={}) {
  if(opts?.bypassCache===true) return null
  if(!task || !TERMINAL_MANIFEST_STATUSES.has(task.status) || task.run_id) return null
  const artsHash=createHash('sha1').update(cleanArts.join('\0')).digest('hex').slice(0,16)
  let diffSig='0'
  if(Array.isArray(diffData?.files) && diffData.files.length) {
    const h=createHash('sha1')
    for(const f of diffData.files) {
      if(!f?.path) continue
      h.update(`${f.path}\0${f.status || 'modified'}\0${f.old_path || ''}\0${f.additions || 0}\0${f.deletions || 0}\n`)
    }
    diffSig=`${diffData.files.length}:${h.digest('hex').slice(0,16)}`
  }
  return `${baseRoot}\0${task.id}\0${task.status}\0${task.status_version ?? ''}\0${task.updated_at ?? ''}\0${task.worktree_path ?? ''}\0${cleanArts.length}:${artsHash}\0${diffSig}`
}

function assembleTaskArtifactManifest({task,cleanArts,diffData,nested,statByArt}) {
  const gitMap=new Map()
  const deletedList=[]

  if(Array.isArray(diffData?.files) && diffData.files.length) {
    for(const f of diffData.files) {
      if(!f?.path) continue
      const art=f.path.startsWith('repository/') ? f.path : 'repository/'+f.path
      if(isIgnoredArtifactPath(art)) continue
      const info={
        status:f.status || 'modified',
        old_path:f.old_path ? (f.old_path.startsWith('repository/') ? f.old_path : 'repository/'+f.old_path) : null,
        additions:f.additions || 0,
        deletions:f.deletions || 0
      }
      gitMap.set(art,info)
      if(info.status==='deleted') {
        deletedList.push({path:art,artifact:art,...info})
      }
    }
  }

  for(const [art,info] of nested.changesByArtifact.entries()) {
    if(!gitMap.has(art)) gitMap.set(art,info)
  }
  for(const del of nested.deletedEntries) {
    if(!deletedList.some(x=>x.artifact===del.artifact)) deletedList.push(del)
  }

  const packages=[]
  const entries=[]
  const seen=new Set()

  for(const art of cleanArts) {
    seen.add(art)
    const stInfo=statByArt.get(art)
    const sizeBytes=stInfo?.sizeBytes ?? null
    const mtimeMs=stInfo?.mtimeMs ?? null

    const ext=path.extname(art).toLowerCase()
    const imageMime=Object.hasOwn(RAW_IMAGE_MIME,ext) ? RAW_IMAGE_MIME[ext] : null
    const isImage=Boolean(imageMime)
    const isSvg=ext==='.svg'
    const isVideo=Object.hasOwn(RAW_VIDEO_MIME,ext)
    const pkg=classifyPackageArtifact(art)
    if(pkg) {
      packages.push({
        name:art,
        file_name:path.basename(art),
        kind:pkg.kind,
        badge:pkg.badge,
        platform:pkg.platform,
        mime:pkg.mime,
        installable_android:pkg.installable_android,
        installable_mac:pkg.installable_mac,
        size_bytes:sizeBytes,
        mtime_ms:mtimeMs
      })
    }

    const g=gitMap.get(art)
    let status='added'
    if(g) {
      status=g.status
    } else if(nested.trackedSet.has(art) && nested.hasFollowupCommits) {
      status='tracked'
    }

    entries.push({
      path:art,
      artifact:art,
      status,
      ...(g?.old_path ? {old_path:g.old_path} : {}),
      additions:g?.additions || 0,
      deletions:g?.deletions || 0,
      size_bytes:sizeBytes,
      is_image:isImage,
      is_svg:isSvg,
      image_mime:imageMime,
      ...(imageMime ? {mime:imageMime} : {}),
      is_video:isVideo,
      is_package:Boolean(pkg),
      ...(pkg ? {package_badge:pkg.badge} : {})
    })
  }

  for(const del of deletedList) {
    if(seen.has(del.artifact) || isIgnoredArtifactPath(del.artifact)) continue
    seen.add(del.artifact)
    entries.push({
      path:del.artifact,
      artifact:del.artifact,
      status:'deleted',
      ...(del.old_path ? {old_path:del.old_path} : {}),
      additions:del.additions || 0,
      deletions:del.deletions || 0,
      size_bytes:null,
      is_image:false,
      is_svg:false,
      image_mime:null,
      is_video:false,
      is_package:false
    })
  }

  entries.sort((a,b)=>a.path.localeCompare(b.path))
  packages.sort((a,b)=>a.name.localeCompare(b.name))

  let addedCount=0, modifiedCount=0, updatedCount=0, deletedCount=0, trackedCount=0, imageCount=0, videoCount=0
  for(const e of entries) {
    if(e.status==='added') addedCount++
    else if(e.status==='modified') modifiedCount++
    else if(e.status==='updated') updatedCount++
    else if(e.status==='deleted') deletedCount++
    else trackedCount++
    if(e.is_image) imageCount++
    if(e.is_video) videoCount++
  }

  return {
    task_id:task.id,
    summary:{
      total_files:entries.length,
      changed_files:addedCount+modifiedCount+updatedCount+deletedCount,
      added_count:addedCount,
      modified_count:modifiedCount,
      updated_count:updatedCount,
      deleted_count:deletedCount,
      tracked_count:trackedCount,
      image_count:imageCount,
      video_count:videoCount,
      package_count:packages.length,
      default_expanded:entries.length<=20
    },
    packages,
    entries
  }
}

async function statTaskArtifactAsync(task,art,baseRoot,wtReal) {
  let normalized=art
  const child=normalized.match(/^child-artifacts\/([a-f0-9-]{36})\/(outputs\/.+)$/i)
  if(child && !task.artifacts?.includes(normalized)) return {sizeBytes:null,mtimeMs:null}
  const ws=path.join(baseRoot,'workspaces',child?.[1] || task.id)
  if(child) normalized=child[2]
  const wsResolved=path.resolve(ws,normalized)
  if(!wsResolved.startsWith(ws+path.sep)) return {sizeBytes:null,mtimeMs:null}
  try {
    const st=await fs.promises.lstat(wsResolved)
    if(st.isFile() && !st.isSymbolicLink() && st.nlink===1) {
      return {sizeBytes:st.size,mtimeMs:st.mtimeMs}
    }
    return {sizeBytes:null,mtimeMs:null}
  } catch {}
  if(normalized.startsWith('repository/') && wtReal) {
    const rel=normalized.slice('repository/'.length)
    const wtResolved=path.resolve(wtReal,rel)
    if(wtResolved.startsWith(wtReal+path.sep)) {
      try {
        const st=await fs.promises.lstat(wtResolved)
        if(st.isFile() && !st.isSymbolicLink() && st.nlink===1) {
          return {sizeBytes:st.size,mtimeMs:st.mtimeMs}
        }
      } catch {}
    }
  }
  return {sizeBytes:null,mtimeMs:null}
}

async function statArtifactsBatchedAsync(task,cleanArts,baseRoot) {
  const statByArt=new Map()
  if(!cleanArts.length) return statByArt
  let wtReal=null
  if(task.worktree_path) {
    try {wtReal=await fs.promises.realpath(task.worktree_path)} catch {}
  }
  for(let i=0;i<cleanArts.length;i+=MANIFEST_LSTAT_BATCH_SIZE) {
    const chunk=cleanArts.slice(i,i+MANIFEST_LSTAT_BATCH_SIZE)
    const results=await Promise.all(chunk.map(art=>statTaskArtifactAsync(task,art,baseRoot,wtReal)))
    for(let j=0;j<chunk.length;j++) {
      statByArt.set(chunk[j],results[j])
    }
  }
  return statByArt
}

const NON_TERMINAL_NESTED_CACHE_MAX_AGE_MS=5000

function buildNestedInspectOpts(task,opts={}) {
  if(opts?.nestedInspectOpts && typeof opts.nestedInspectOpts==='object') {
    return opts.nestedInspectOpts
  }
  const scopeToken=`${task?.status || ''}:${task?.status_version ?? ''}:${task?.updated_at ?? ''}`
  const isTerminal=Boolean(task && TERMINAL_MANIFEST_STATUSES.has(task.status) && !task.run_id)
  if(isTerminal) {
    return {maxAgeMs:Infinity,scopeToken}
  }
  const maxAgeMs=typeof opts?.nonTerminalNestedMaxAgeMs==='number' && Number.isFinite(opts.nonTerminalNestedMaxAgeMs) && opts.nonTerminalNestedMaxAgeMs>=0
    ? opts.nonTerminalNestedMaxAgeMs
    : NON_TERMINAL_NESTED_CACHE_MAX_AGE_MS
  return {maxAgeMs,scopeToken}
}

export function buildTaskArtifactManifest(task,diffData=null,opts={}) {
  const baseRoot=opts?.hubRoot ? resolveHubRoot(opts.hubRoot) : resolveHubRoot(root)
  const cleanArts=(task.artifacts || []).filter(n=>n!=='TASK.md' && !n.startsWith('inputs/') && !isIgnoredArtifactPath(n))
  const cacheKey=buildTerminalManifestCacheKey(task,cleanArts,diffData,baseRoot,opts)
  const cached=getTerminalManifestCache(cacheKey)
  if(cached) return cached

  const ws=path.join(baseRoot,'workspaces',task.id)
  const nested=inspectNestedRepoChanges(ws,buildNestedInspectOpts(task,opts))
  const statByArt=new Map()

  for(const art of cleanArts) {
    let sizeBytes=null, mtimeMs=null
    try {
      const {baseDir,resolved}=resolveTaskFileCandidate(task,art,baseRoot)
      if(resolved.startsWith(baseDir+path.sep)) {
        const st=fs.lstatSync(resolved)
        if(st.isFile() && !st.isSymbolicLink() && st.nlink===1) {
          sizeBytes=st.size
          mtimeMs=st.mtimeMs
        }
      }
    } catch {}
    statByArt.set(art,{sizeBytes,mtimeMs})
  }

  const manifest=assembleTaskArtifactManifest({task,cleanArts,diffData,nested,statByArt})
  putTerminalManifestCache(cacheKey,manifest)
  return manifest
}

export async function buildTaskArtifactManifestAsync(task,diffData=null,opts={}) {
  const baseRoot=opts?.hubRoot ? await resolveHubRootAsync(opts.hubRoot) : await resolveHubRootAsync(root)
  const cleanArts=(task.artifacts || []).filter(n=>n!=='TASK.md' && !n.startsWith('inputs/') && !isIgnoredArtifactPath(n))
  const cacheKey=buildTerminalManifestCacheKey(task,cleanArts,diffData,baseRoot,opts)
  const cached=getTerminalManifestCache(cacheKey)
  if(cached) return cached
  if(cacheKey && terminalManifestInflight.has(cacheKey)) {
    return terminalManifestInflight.get(cacheKey)
  }

  const job=(async()=>{
    const ws=path.join(baseRoot,'workspaces',task.id)
    const nestedOpts=buildNestedInspectOpts(task,opts)
    const [nested,statByArt]=await Promise.all([
      inspectNestedRepoChangesAsync(ws,nestedOpts),
      statArtifactsBatchedAsync(task,cleanArts,baseRoot)
    ])
    const manifest=assembleTaskArtifactManifest({task,cleanArts,diffData,nested,statByArt})
    putTerminalManifestCache(cacheKey,manifest)
    return manifest
  })()

  if(cacheKey) terminalManifestInflight.set(cacheKey,job)
  try {
    return await job
  } finally {
    if(cacheKey) terminalManifestInflight.delete(cacheKey)
  }
}

export async function rawImageThumb(task,name,{maxPx=512,ifNoneMatch=''}={}) {
  const meta=rawImage(task,name,{metaOnly:true})
  const trimmedName=name.trim()
  const ext=path.extname(trimmedName).toLowerCase()
  const isPassthrough=PASSTHROUGH_THUMB_EXTS.has(ext)
  const forceTranscode=ALWAYS_TRANSCODE_PREVIEW_EXTS.has(ext)
  const canSips=process.platform==='darwin' && fs.existsSync('/usr/bin/sips')
  const willTranscode=!isPassthrough && canSips && (forceTranscode || meta.size>=90*1024)
  const hashBase=createHash('sha1').update(`${task.id}:${trimmedName}:${meta.size}:${meta.mtimeMs}:${maxPx}`).digest('base64url').slice(0,20)
  const rawThumbEtag=`"th-raw-${hashBase}"`
  const jpgThumbEtag=`"th-jpg-${hashBase}"`
  if(etagHeaderMatches(ifNoneMatch,rawThumbEtag)) {
    return {notModified:true,etag:rawThumbEtag,contentType:meta.contentType,isThumb:false}
  }
  if(willTranscode && etagHeaderMatches(ifNoneMatch,jpgThumbEtag)) {
    return {notModified:true,etag:jpgThumbEtag,contentType:'image/jpeg',isThumb:true}
  }
  // SVG/GIF/ICO always bypass sips (preserve vector, animation & icon); small non-transcode raster images (< 90 KB) also passthrough
  if(!willTranscode) {
    const raw=rawImage(task,name)
    return {bytes:raw.bytes,contentType:raw.contentType,isThumb:false,etag:rawThumbEtag}
  }
  const safeTaskDir=String(task.id || 'unknown').replace(/[^A-Za-z0-9._-]/g,'_').replace(/^\.+/,'') || 'unknown'
  const thumbDir=path.join(resolveHubRoot(root),'data','thumbs',safeTaskDir)
  const keyHash=createHash('sha256').update(`${trimmedName}:${meta.size}:${meta.mtimeMs}:${maxPx}`).digest('hex').slice(0,24)
  const thumbFile=path.join(thumbDir,`${keyHash}.jpg`)
  try {
    const st=await fs.promises.lstat(thumbFile)
    if(st.isFile() && !st.isSymbolicLink() && st.nlink===1 && st.size>0) {
      return {bytes:await fs.promises.readFile(thumbFile),contentType:'image/jpeg',isThumb:true,etag:jpgThumbEtag}
    }
  } catch {}

  if(thumbInflight.has(thumbFile)) return thumbInflight.get(thumbFile)
  const job=(async()=>{
    const tmpOut=path.join(thumbDir,`.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2,8)}.jpg`)
    try {
      await fs.promises.mkdir(thumbDir,{recursive:true,mode:0o700})
      const dirSt=await fs.promises.lstat(thumbDir)
      if(!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
        throw new Error('thumbnail cache dir invalid')
      }
      await execFileAsync('/usr/bin/sips',[
        '-Z',String(maxPx),
        '-s','format','jpeg',
        '-s','formatOptions','82',
        meta.resolvedPath,
        '--out',tmpOut
      ],{timeout:8000})
      const tmpSt=await fs.promises.lstat(tmpOut)
      if(!tmpSt.isFile() || tmpSt.isSymbolicLink() || tmpSt.nlink!==1) {
        throw new Error('thumbnail output invalid')
      }
      const bytes=await fs.promises.readFile(tmpOut)
      await fs.promises.rename(tmpOut,thumbFile)
      return {bytes,contentType:'image/jpeg',isThumb:true,etag:jpgThumbEtag}
    } catch {
      try {await fs.promises.unlink(tmpOut)} catch {}
      const raw=rawImage(task,name)
      return {bytes:raw.bytes,contentType:raw.contentType,isThumb:false,etag:rawThumbEtag}
    } finally {
      thumbInflight.delete(thumbFile)
    }
  })()
  thumbInflight.set(thumbFile,job)
  return job
}

export function collaborationEvidence(base,id,name,cfg,{maxBytes=512*1024,allowTruncate=false}={}) {
  const dir=path.join(fs.realpathSync(base),'workspaces',id)
  const file=path.resolve(dir,name)
  if(!file.startsWith(dir+path.sep)) fail('协作产物路径无效',409)
  const {bytes,truncated}=read(file,false,false,maxBytes)
  if(bytes.includes(0)) fail('协作产物不能为二进制文件',409)
  if(truncated && !allowTruncate) fail(`协作产物需要是 ${Math.round(maxBytes/1024)} KiB 以内的文本`,409)
  let text
  if(truncated && allowTruncate) {
    text=new TextDecoder('utf-8',{fatal:false}).decode(bytes).replace(/\uFFFD+$/,'')
  } else {
    try {text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)} catch {fail('协作产物必须使用 UTF-8',409)}
  }
  return {hash:createHash('sha256').update(bytes).digest('hex'),text:redact(text,cfg),truncated}
}
