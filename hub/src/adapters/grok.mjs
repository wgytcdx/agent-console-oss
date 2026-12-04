import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {privateJson} from '../config.mjs'

const grokHome=path.join(os.homedir(),'.grok')
const binary=path.join(grokHome,'bin','grok')
export const grokModel='grok-4.7'
export const grokModels=['grok-4.7','grok-4.7@500k']
export const grokAvailable=()=>fs.existsSync(binary)

function diagnostics(text) {
  function strip(node) {
    if(!node || typeof node!=='object') return
    for(const [key,value] of Object.entries(node)) {
      if(typeof value==='string' && value.length>=12 && /token|secret|key/i.test(key)) text=text.replaceAll(value,'[已隐藏]')
      else if(typeof value==='object') strip(value)
    }
  }
  try {strip(privateJson(path.join(grokHome,'auth.json')))} catch {}
  return text.replace(/\b(xai-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|t-[A-Za-z0-9_-]{20,})\b/g,'[已隐藏]')
    .replace(/\x1b\[[0-9;]*[a-z]/gi,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trim()
}

export async function grokRun({task,workspace,brief,route,signal,clean=String},executable=binary) {
  const control=AbortSignal.any([signal,AbortSignal.timeout(120000)])
  const activeModel=route?.model && grokModels.includes(route.model) ? route.model : grokModel
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'hub-grok-'))
  const prompt=path.join(cwd,'prompt.txt')
  try {
    fs.writeFileSync(prompt,brief,{mode:0o600})
    control.throwIfAborted()
    const child=spawn(executable,['--prompt-file',prompt,'-m',activeModel,'--output-format','json',
      '--permission-mode','dontAsk','--sandbox','read-only','--max-turns','1','--no-subagents','--no-plan',
      '--tools','web_search,web_fetch','--verbatim','--session-id',task.run_id],{
      cwd,env:{HOME:os.homedir(),GROK_HOME:grokHome,PATH:'/usr/bin:/bin'},
      detached:true,stdio:['ignore','pipe','pipe']
    })
    const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
    const stop=()=>{try {process.kill(-child.pid,'SIGKILL')} catch {}}
    control.addEventListener('abort',stop,{once:true})
    let overflow=false
    const streams=[child.stdout,child.stderr].map(stream=>{
      const chunks=[]
      let size=0
      stream.on('data',chunk=>{
        size+=chunk.length
        if(size>128*1024) {overflow=true;stop()}
        else chunks.push(chunk)
      })
      return ()=>Buffer.concat(chunks).toString('utf8')
    })
    let code
    try {code=await exited} finally {control.removeEventListener('abort',stop);stop()}
    if(control.aborted) return {error:true,detail:'Grok 执行已超时或停止'}
    if(overflow) return {error:true,detail:'Grok 返回内容超出保留上限'}
    const [stdout,stderr]=streams.map(read=>read())
    let result
    try {result=JSON.parse(stdout)} catch {}
    const reply=result?.result ?? result?.text
    if(code!==0 || result?.is_error || typeof reply!=='string' || !reply.trim()) {
      const info=[result?.error?.message,result?.error,result?.result,stderr,stdout].find(text=>typeof text==='string' && text.trim())
      const reason=info ? clean(diagnostics(info)).slice(0,1600) : ''
      return {error:true,detail:`Grok CLI 退出 ${code}${reason?'。'+reason:''}`}
    }
    fs.writeFileSync(path.join(workspace,'REPLY.md'),clean(diagnostics(reply))+'\n',
      {mode:0o600,flag:fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_TRUNC|fs.constants.O_NOFOLLOW})
    return {detail:'Grok 免费线路已完成'}
  } finally {fs.rmSync(cwd,{recursive:true,force:true})}
}
