import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {gzipSync} from 'node:zlib'

const excluded=new Set(['.git','build','dist','target','node_modules','.gradle','.kotlin','.build','.cache','DerivedData'])
const maxBytes=64*1024*1024

export function buildRemoteRepository(source,workspace) {
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',source,...args],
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
      size+=stat.size
      if(size>maxBytes) throw new Error('仓库内容超过 64 MiB 同步上限')
      entries.push({name,full,stat})
    }
    const topLevel=[...new Set(entries.map(({name})=>name.split('/')[0]))].sort()
    if(!topLevel.length) throw new Error('源仓没有可同步的工作树文件')
    const files=entries.map(({name,full,stat})=>{
      // Git for Windows defaults to representing symlinks as files containing the link target.
      const content=stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(full)) : fs.readFileSync(full)
      if(content.length!==stat.size) throw new Error(`仓库文件在打包期间发生变化：${name}`)
      return [name,content.toString('base64')]
    })
    const data=gzipSync(JSON.stringify({head,topLevel,files,bundle:fs.readFileSync(bundle).toString('base64')}))
    if(data.length>32*1024*1024) throw new Error('压缩仓库超过 32 MiB 同步上限')
    return {version:1,sha256:createHash('sha256').update(data).digest('hex'),data:data.toString('base64')}
  } finally {
    fs.rmSync(staging,{recursive:true,force:true})
  }
}
