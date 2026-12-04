import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {EventEmitter} from 'node:events'
import {fileURLToPath} from 'node:url'
import {
  buildSpawnSpec,
  execFileWinSafe,
  isWindowsBatchFile,
  killProcessTree,
  needsCmdWrapper,
  quoteCmdExeArg,
  spawnWinSafe
} from '../src/proc.mjs'
import {diagnoseWinGitCredential} from '../src/git-credentials.mjs'
import {runWinTestGate} from '../src/release.mjs'
import {runStreamingProcess} from '../src/executors.mjs'

const workerRoot=path.resolve(fileURLToPath(new URL('../',import.meta.url)))

test('B1: batch detection and cmd.exe /d /s /c escaping handle .cmd/.bat vs .exe safely',()=>{
  assert.equal(isWindowsBatchFile('C:\\Users\\u\\bin\\agy.cmd'),true)
  assert.equal(isWindowsBatchFile('npm.CMD'),true)
  assert.equal(isWindowsBatchFile('C:\\repo\\android\\gradlew.bat'),true)
  assert.equal(isWindowsBatchFile('GRADLEW.BAT'),true)
  assert.equal(isWindowsBatchFile('C:\\Program Files\\Git\\cmd\\git.exe'),false)
  assert.equal(isWindowsBatchFile('/usr/bin/git'),false)

  assert.equal(needsCmdWrapper('agy.cmd','win32'),true)
  assert.equal(needsCmdWrapper('gradlew.bat','win32'),true)
  assert.equal(needsCmdWrapper('agy.cmd','darwin'),false)
  assert.equal(needsCmdWrapper('codex.exe','win32'),false)

  // Argument escaping rules
  assert.equal(quoteCmdExeArg('auth'),'auth')
  assert.equal(quoteCmdExeArg(':app:assembleDebug'),':app:assembleDebug')
  assert.equal(quoteCmdExeArg(''),'""')
  assert.equal(quoteCmdExeArg('C:\\Program Files\\My App\\TASK.md'),'"C:\\Program Files\\My App\\TASK.md"')
  assert.equal(quoteCmdExeArg('a & whoami'),'"a & whoami"')
  assert.equal(quoteCmdExeArg('a" & calc'),'"a"" & calc"')
  assert.equal(quoteCmdExeArg('C:\\My Dir\\'),'"C:\\My Dir\\\\"')
  assert.equal(quoteCmdExeArg('foo%PATH%bar'),'"foo"^%"PATH"^%"bar"')
  assert.throws(()=>quoteCmdExeArg('bad\nwhoami'),err=>err.code==='ERR_INVALID_ARG_VALUE')
  assert.throws(()=>quoteCmdExeArg('bad\rwhoami'),err=>err.code==='ERR_INVALID_ARG_VALUE')
  assert.throws(()=>quoteCmdExeArg('bad\0arg'),err=>err.code==='ERR_INVALID_ARG_VALUE')

  // buildSpawnSpec wraps .cmd/.bat on win32 via cmd.exe /d /s /c with windowsVerbatimArguments
  const agySpec=buildSpawnSpec(
    'C:\\Users\\Dev User\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd',
    ['chat','--prompt-file','C:\\Work Dir\\TASK.md'],
    {platform:'win32',env:{ComSpec:'C:\\Windows\\System32\\cmd.exe'}}
  )
  assert.equal(agySpec.wrapped,true)
  assert.equal(agySpec.command,'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(agySpec.args.slice(0,3),['/d','/s','/c'])
  assert.equal(agySpec.args[3],'""C:\\Users\\Dev User\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd" chat --prompt-file "C:\\Work Dir\\TASK.md""')
  assert.equal(agySpec.options.windowsVerbatimArguments,true)
  assert.equal(agySpec.options.windowsHide,true)

  const gradleSpec=buildSpawnSpec('C:\\repo\\android\\gradlew.bat',[':app:assembleDebug','--no-daemon'],{platform:'win32',env:{}})
  assert.equal(gradleSpec.wrapped,true)
  assert.equal(gradleSpec.command,'cmd.exe')
  assert.deepEqual(gradleSpec.args,['/d','/s','/c','"C:\\repo\\android\\gradlew.bat :app:assembleDebug --no-daemon"'])

  // Regular .exe invokes directly without cmd.exe wrapper
  const codexSpec=buildSpawnSpec('C:\\Users\\u\\codex.exe',['exec','--model','gpt-6.2-sol'],{platform:'win32'})
  assert.equal(codexSpec.wrapped,false)
  assert.equal(codexSpec.command,'C:\\Users\\u\\codex.exe')
  assert.deepEqual(codexSpec.args,['exec','--model','gpt-6.2-sol'])
  assert.equal(codexSpec.options.windowsVerbatimArguments,undefined)
})

test('B1: execFileWinSafe and spawnWinSafe wrap .cmd/.bat and invoke .exe directly (mocked)',async()=>{
  const calls=[]
  const mockExecFile=(cmd,args,opts,cb)=>{
    const stdinChunks=[]
    const child={
      stdin:{
        on(){},
        end(data){ if(data!==undefined) stdinChunks.push(String(data)) }
      }
    }
    calls.push({cmd,args,opts,stdinChunks})
    queueMicrotask(()=>cb(null,'ok\n',''))
    return child
  }

  await execFileWinSafe('npm.cmd',['run','build'],{platform:'win32',execFileFn:mockExecFile,env:{}})
  await execFileWinSafe('C:\\Program Files\\Git\\cmd\\git.exe',['credential','fill'],{
    platform:'win32',
    execFileFn:mockExecFile,
    input:'protocol=https\nhost=github.com\n\n'
  })

  assert.equal(calls.length,2)
  assert.equal(calls[0].cmd,'cmd.exe')
  assert.deepEqual(calls[0].args,['/d','/s','/c','"npm.cmd run build"'])
  assert.equal(calls[0].opts.windowsVerbatimArguments,true)

  assert.equal(calls[1].cmd,'C:\\Program Files\\Git\\cmd\\git.exe')
  assert.deepEqual(calls[1].args,['credential','fill'])
  assert.equal(calls[1].opts.windowsVerbatimArguments,undefined)
  assert.deepEqual(calls[1].stdinChunks,['protocol=https\nhost=github.com\n\n'])

  // spawnWinSafe mock verification
  const spawnCalls=[]
  const mockSpawn=(cmd,args,opts)=>{
    spawnCalls.push({cmd,args,opts})
    return {pid:4321}
  }
  spawnWinSafe('C:\\bin\\agy.cmd',['auth','status'],{platform:'win32',spawnFn:mockSpawn,env:{}})
  spawnWinSafe('C:\\bin\\codex.exe',['--version'],{platform:'win32',spawnFn:mockSpawn,env:{}})
  assert.equal(spawnCalls[0].cmd,'cmd.exe')
  assert.equal(spawnCalls[0].opts.windowsVerbatimArguments,true)
  assert.equal(spawnCalls[1].cmd,'C:\\bin\\codex.exe')
  assert.equal(spawnCalls[1].opts.windowsVerbatimArguments,undefined)
})

test('S3: killProcessTree invokes taskkill /PID <pid> /T /F on win32 and SIGTERM on POSIX',async()=>{
  const taskkillCalls=[]
  let directKillCalls=0
  const fakeWinChild={pid:9876,kill(){directKillCalls++}}
  killProcessTree(fakeWinChild,{
    platform:'win32',
    execFileFn:(cmd,args,opts,cb)=>{
      taskkillCalls.push({cmd,args,opts})
      cb?.(null,'','')
    }
  })
  assert.equal(taskkillCalls.length,1)
  assert.equal(taskkillCalls[0].cmd,'taskkill.exe')
  assert.deepEqual(taskkillCalls[0].args,['/PID','9876','/T','/F'])
  assert.equal(taskkillCalls[0].opts.windowsHide,true)
  assert.equal(directKillCalls,1)

  const signals=[]
  const fakePosixChild={pid:5555,kill(sig){signals.push(sig)}}
  killProcessTree(fakePosixChild,{platform:'darwin'})
  assert.deepEqual(signals,['SIGTERM'])

  // Verify runStreamingProcess delegates abort cleanup to killTreeFn on win32
  let killedWithPlatform=null
  const ctl=new AbortController()
  const mockChild=Object.assign(new EventEmitter(),{
    pid:7777,
    stdout:new EventEmitter(),
    stderr:new EventEmitter(),
    stdin:{write(){},end(){}},
    kill(){}
  })
  const p=runStreamingProcess('C:\\bin\\agy.cmd',['chat'],{
    platform:'win32',
    signal:ctl.signal,
    spawnFn:()=>mockChild,
    killTreeFn:(ch,{platform})=>{killedWithPlatform={pid:ch.pid,platform}}
  })
  ctl.abort()
  const res=await p
  assert.equal(res.aborted,true)
  assert.deepEqual(killedWithPlatform,{pid:7777,platform:'win32'})
})

test('B2: install-win-service.ps1 uses LogonType=Password (no S4U) and diagnoseWinGitCredential rejects S4U',async()=>{
  const ps1=fs.readFileSync(path.join(workerRoot,'scripts','install-win-service.ps1'),'utf8')
  assert.doesNotMatch(ps1,/-LogonType\s+S4U/i,'install-win-service.ps1 must NOT register with -LogonType S4U')
  assert.match(ps1,/Register-ScheduledTask[\s\S]*-User\s+\$targetUser[\s\S]*-Password\s+\$plainPassword/)
  assert.match(ps1,/Principal\.LogonType\s+-ne\s+"Password"/)

  const s4uDiag=await diagnoseWinGitCredential({
    platform:'win32',
    env:{USERNAME:'worker',USERDOMAIN:'WIN-NODE-01',WIN_WORKER_LOGON_TYPE:'S4U'},
    execRunner:async()=>({stdout:'',stderr:''})
  })
  assert.equal(s4uDiag.ready,false)
  assert.equal(s4uDiag.code,'git_cred_s4u_dpapi_locked')
  assert.equal(s4uDiag.checks.expected_logon_type,'Password')
  assert.equal(s4uDiag.checks.is_s4u,true)
})

test('B3: runWinTestGate runs Hub test suite from worktreeDir (not hubDir)',async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'win-gate-'))
  try {
    fs.mkdirSync(path.join(tmp,'hub','test'),{recursive:true})
    fs.writeFileSync(path.join(tmp,'hub','package.json'),JSON.stringify({name:'hub'}),'utf8')
    fs.writeFileSync(path.join(tmp,'hub','test','sample.test.mjs'),'// dummy\n','utf8')
    let captured=null
    const res=await runWinTestGate(tmp,{},{
      env:process.env,
      platform:'win32',
      execRunner:async(cmd,args,opts)=>{
        captured={cmd,args,cwd:opts.cwd}
        return {stdout:'ℹ pass 1\n',stderr:''}
      }
    })
    assert.equal(res.ran,true)
    assert.equal(res.passed,true)
    assert.equal(captured.cwd,tmp)
    assert.deepEqual(captured.args,['--test',path.join('hub','test','sample.test.mjs')])
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true})
  }
})
