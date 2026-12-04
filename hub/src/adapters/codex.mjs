import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {cli} from '../config.mjs'

export function tokenCounter() {
  let pending=false, tokens=null
  return {
    line(line) {
      const clean=line.replace(/\x1b\[[0-9;]*m/g,'').trim()
      const match=clean.match(/^tokens used\s*[:=]?\s*([\d,]+)?$/i)
      const value=match?.[1] || (pending && /^\d[\d,]*$/.test(clean) && clean)
      if(value) {const n=Number(value.replaceAll(',','')); if(Number.isSafeInteger(n)) tokens=n}
      pending=Boolean(match && !match[1])
    },
    value:()=>tokens
  }
}
export async function codex({cwd,log,signal},executable=cli) {
  const prompt='请阅读当前工作目录中的 TASK.md 并按其中的验收标准执行。在该工作目录执行任务，持续更新当前目录 PROGRESS.md；完成后列出产物。'
  signal.throwIfAborted()
  const child=spawn(executable,['exec','--skip-git-repo-check','-s','danger-full-access',prompt],{cwd,stdio:['ignore','pipe','pipe']})
  let killTimer, loggingFailure
  const stop=()=>{
    child.kill('SIGTERM')
    killTimer ??= setTimeout(()=>child.kill('SIGKILL'),3000)
  }
  signal.addEventListener('abort',stop,{once:true})
  const streams=[child.stdout,child.stderr].map((s,i)=>{
    const counter=tokenCounter()
    const lines=createInterface({input:s,crlfDelay:Infinity})
    lines.on('line',line=>{counter.line(line)
      if(!loggingFailure) {
        try {log((i?'[stderr] ':'[stdout] ')+line)} catch {loggingFailure='日志写入失败';stop()}
      }})
    return counter
  })
  let code
  try {code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve(code ?? signal))})}
  finally {clearTimeout(killTimer);signal.removeEventListener('abort',stop)}
  const tokens=streams[1].value() ?? streams[0].value()
  return {tokens,amount:tokens ?? 0,error:code!==0 || Boolean(loggingFailure),detail:(loggingFailure ? loggingFailure+'，' : '')+'CLI exit='+code+'，'+(tokens===null?'未报告 tokens used':'tokens used='+tokens)}
}
