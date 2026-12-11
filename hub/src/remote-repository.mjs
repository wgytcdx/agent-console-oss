import fs from 'node:fs'
import path from 'node:path'
import {execFile, execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {promisify} from 'node:util'
import {gzip as gzipCb, gzipSync} from 'node:zlib'

const execFileAsync=promisify(execFile)
const gzipAsync=promisify(gzipCb)

const excluded=new Set(['.git','build','dist','target','node_modules','.gradle','.kotlin','.build','.cache','DerivedData'])
const maxBytes=64*1024*1024
const SAFE_GIT_FLAGS=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.ext.allow=never']

function readRegularFileSafeSync(full,expectedSize,name) {
  const openFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  const fd=fs.openSync(full,openFlags)
  try {
    const fst=fs.fstatSync(fd)
    if(!fst.isFile() || fst.nlink!==1) {
      throw new Error(`无法同步非普通单链接文件：${name}`)
    }
    const content=fs.readFileSync(fd)
    if(content.length!==expectedSize) throw new Error(`仓库文件在打包期间发生变化：${name}`)
    return content
  } finally {
    try {fs.closeSync(fd)} catch {}
  }
}

async function readRegularFileSafeAsync(full,expectedSize,name) {
  const openFlags=fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  const fh=await fs.promises.open(full,openFlags)
  try {
    const fst=await fh.stat()
    if(!fst.isFile() || fst.nlink!==1) {
      throw new Error(`无法同步非普通单链接文件：${name}`)
    }
    const content=await fh.readFile()
    if(content.length!==expectedSize) throw new Error(`仓库文件在打包期间发生变化：${name}`)
    return content
  } finally {
    try {await fh.close()} catch {}
  }
}

export function buildRemoteRepository(source,workspace) {
  const git=(...args)=>execFileSync('/usr/bin/git',[...SAFE_GIT_FLAGS,'-C',source,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']})
  const head=git('rev-parse','HEAD').trim()
  const names=[...new Set(git('ls-files','--cached','--others','--exclude-standard','-z').split('\0'))]
    .filter(name=>name && !name.split('/').some(part=>excluded.has(part)))
  const staging=fs.mkdtempSync(path.join(workspace,'.remote-repository-'))
  try {
    const bundle=path.join(staging,'source.bundle')
    git('bundle','create',bundle,'HEAD')
    if(!git('bundle','list-heads',bundle).split('\n').includes(head+' HEAD')) throw new Error('打包期间源仓 HEAD 发生变化')
    let size=fs.statSync(bundle).size
    const entries=[]
    for(const name of names) {
      const full=path.join(source,name)
      const stat=fs.lstatSync(full,{throwIfNoEntry:false})
      if(!stat) continue // A tracked file may be deleted in the source working tree.
      if((!stat.isFile() && !stat.isSymbolicLink()) || fs.realpathSync(path.dirname(full))!==path.dirname(full)) {
        throw new Error(`无法同步仓库条目（子模块、特殊文件或父级符号链接）：${name}`)
      }
      if(stat.isFile() && stat.nlink!==1) {
        throw new Error(`无法同步多硬链接仓库文件：${name}`)
      }
      size+=stat.size
      if(size>maxBytes) throw new Error('仓库内容超过 64 MiB 同步上限')
      entries.push({name,full,stat})
    }
    const topLevel=[...new Set(entries.map(({name})=>name.split('/')[0]))].sort()
    if(!topLevel.length) throw new Error('源仓没有可同步的工作树文件')
    const files=entries.map(({name,full,stat})=>{
      // Git for Windows defaults to representing symlinks as files containing the link target.
      const content=stat.isSymbolicLink()
        ? Buffer.from(fs.readlinkSync(full))
        : readRegularFileSafeSync(full,stat.size,name)
      if(stat.isSymbolicLink() && content.length!==stat.size) throw new Error(`仓库文件在打包期间发生变化：${name}`)
      return [name,content.toString('base64')]
    })
    const data=gzipSync(JSON.stringify({head,topLevel,files,bundle:fs.readFileSync(bundle).toString('base64')}))
    if(data.length>32*1024*1024) throw new Error('压缩仓库超过 32 MiB 同步上限')
    return {version:1,sha256:createHash('sha256').update(data).digest('hex'),data:data.toString('base64')}
  } finally {
    fs.rmSync(staging,{recursive:true,force:true})
  }
}

export async function buildRemoteRepositoryAsync(source,workspace) {
  const git=async(...args)=>{
    const {stdout}=await execFileAsync('/usr/bin/git',[...SAFE_GIT_FLAGS,'-C',source,...args],
      {encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024})
    return stdout
  }
  const head=(await git('rev-parse','HEAD')).trim()
  const names=[...new Set((await git('ls-files','--cached','--others','--exclude-standard','-z')).split('\0'))]
    .filter(name=>name && !name.split('/').some(part=>excluded.has(part)))
  const staging=await fs.promises.mkdtemp(path.join(workspace,'.remote-repository-'))
  try {
    const bundle=path.join(staging,'source.bundle')
    await git('bundle','create',bundle,'HEAD')
    if(!(await git('bundle','list-heads',bundle)).split('\n').includes(head+' HEAD')) throw new Error('打包期间源仓 HEAD 发生变化')
    let size=(await fs.promises.stat(bundle)).size
    const entries=[]
    for(const name of names) {
      const full=path.join(source,name)
      let stat=null
      try {stat=await fs.promises.lstat(full)} catch(e) {if(e.code==='ENOENT') continue; throw e}
      const parentReal=await fs.promises.realpath(path.dirname(full))
      if((!stat.isFile() && !stat.isSymbolicLink()) || parentReal!==path.dirname(full)) {
        throw new Error(`无法同步仓库条目（子模块、特殊文件或父级符号链接）：${name}`)
      }
      if(stat.isFile() && stat.nlink!==1) {
        throw new Error(`无法同步多硬链接仓库文件：${name}`)
      }
      size+=stat.size
      if(size>maxBytes) throw new Error('仓库内容超过 64 MiB 同步上限')
      entries.push({name,full,stat})
    }
    const topLevel=[...new Set(entries.map(({name})=>name.split('/')[0]))].sort()
    if(!topLevel.length) throw new Error('源仓没有可同步的工作树文件')
    const files=[]
    for(const {name,full,stat} of entries) {
      const content=stat.isSymbolicLink()
        ? Buffer.from(await fs.promises.readlink(full))
        : await readRegularFileSafeAsync(full,stat.size,name)
      if(stat.isSymbolicLink() && content.length!==stat.size) throw new Error(`仓库文件在打包期间发生变化：${name}`)
      files.push([name,content.toString('base64')])
    }
    const bundleBuf=await fs.promises.readFile(bundle)
    const data=await gzipAsync(JSON.stringify({head,topLevel,files,bundle:bundleBuf.toString('base64')}))
    if(data.length>32*1024*1024) throw new Error('压缩仓库超过 32 MiB 同步上限')
    return {version:1,sha256:createHash('sha256').update(data).digest('hex'),data:data.toString('base64')}
  } finally {
    await fs.promises.rm(staging,{recursive:true,force:true}).catch(()=>{})
  }
}
