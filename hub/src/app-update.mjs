import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {root as defaultRoot} from './config.mjs'

const cache=new Map()

export function defaultApkDir(hubRoot=defaultRoot) {
  return path.resolve(hubRoot,'..','android','app','build','outputs','apk','debug')
}

function readGitLatestNote(repoRoot,expectedVersion='') {
  try {
    const msgFile=path.join(repoRoot,'.git','COMMIT_EDITMSG')
    if(fs.existsSync(msgFile)) {
      const out=fs.readFileSync(msgFile,'utf8')
        .split('\n').filter(line=>!line.startsWith('#')).join('\n').trim()
      if(out) {
        const verTag=out.match(/\bv(\d+\.\d+\.\d+)\b/)?.[1] || ''
        if(!verTag || !expectedVersion || verTag===expectedVersion) {
          return out.slice(0,600)
        }
      }
    }
    if(expectedVersion) {
      const readmeFile=path.join(repoRoot,'README.md')
      if(fs.existsSync(readmeFile)) {
        const readme=fs.readFileSync(readmeFile,'utf8')
        const line=readme.split('\n').find(l=>l.trim().startsWith(`- **v${expectedVersion}`))
        if(line) return line.trim().replace(/^-\s*\*\*/,'').replace(/\*\*/g,'').slice(0,600)
      }
    }
    return null
  } catch {
    return null
  }
}

export function resolveAndroidRelease({hubRoot=defaultRoot,apkDir=null}={}) {
  const dir=apkDir || defaultApkDir(hubRoot)
  const metaFile=path.join(dir,'output-metadata.json')
  if(!fs.existsSync(metaFile)) return null
  let meta
  try {meta=JSON.parse(fs.readFileSync(metaFile,'utf8'))} catch {return null}
  const el=Array.isArray(meta?.elements) ? meta.elements[0] : null
  const versionCode=Number(el?.versionCode)
  const versionName=typeof el?.versionName==='string' ? el.versionName.trim() : ''
  const outputFile=typeof el?.outputFile==='string' && /^[\w.-]+\.apk$/.test(el.outputFile) ? el.outputFile : 'app-debug.apk'
  if(!Number.isInteger(versionCode) || versionCode<1 || !versionName) return null

  const apkPath=path.join(dir,outputFile)
  let stat
  try {stat=fs.statSync(apkPath)} catch {return null}
  if(!stat.isFile() || stat.size<=0) return null

  const cacheKey=`${apkPath}:${stat.mtimeMs}:${stat.size}:${versionCode}:${versionName}`
  const hit=cache.get(apkPath)
  if(hit && hit.key===cacheKey) return hit.value

  const hash=createHash('sha256')
  const fd=fs.openSync(apkPath,'r')
  try {
    const buf=Buffer.allocUnsafe(64*1024)
    let bytesRead=0
    while((bytesRead=fs.readSync(fd,buf,0,buf.length,null))>0) {
      hash.update(buf.subarray(0,bytesRead))
    }
  } finally {
    fs.closeSync(fd)
  }
  const sha256=hash.digest('hex')

  let notes=null
  const notesFile=path.join(dir,'release-notes.txt')
  if(fs.existsSync(notesFile)) {
    try {notes=fs.readFileSync(notesFile,'utf8').trim().slice(0,600)} catch {}
  }
  if(!notes) notes=readGitLatestNote(path.resolve(hubRoot,'..'),versionName)

  const value={
    version_code:versionCode,
    version_name:versionName,
    file_name:`agent-console-v${versionName}.apk`,
    size_bytes:stat.size,
    sha256,
    published_at:new Date(stat.mtimeMs).toISOString(),
    notes:notes || `智能体指挥台 v${versionName} 在线更新包`,
    apk_path:apkPath
  }
  cache.set(apkPath,{key:cacheKey,value})
  return value
}

export function publicAndroidUpdate(opts={}) {
  const rel=resolveAndroidRelease(opts)
  if(!rel) return null
  const {apk_path,...pub}=rel
  return pub
}
