import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {gunzipSync,gzipSync} from 'node:zlib'
import {Readable} from 'node:stream'
import {buildRemoteRepository} from '../src/remote-repository.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'
import {prepareTaskWorkspace} from '../../win-worker/src/workspace.mjs'
import {runCodexWin} from '../../win-worker/src/executors.mjs'

function temporary(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'win-repository-sync-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  return fs.realpathSync(root)
}

test('Hub 本地路径同步到 Win 工作区，在接单前拒绝损坏的仓库包',async t=>{
  const root=temporary(t)
  const source=path.join(root,'source')
  const workerRoot=path.join(root,'worker')
  fs.mkdirSync(source)
  const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git(source,'init','-b','main')
  fs.mkdirSync(path.join(source,'src'))
  fs.writeFileSync(path.join(source,'src','main.txt'),'committed')
  fs.writeFileSync(path.join(source,'.gitignore'),'ignored.bin\n')
  git(source,'add','.')
  git(source,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture')
  fs.writeFileSync(path.join(source,'src','main.txt'),'dirty')
  fs.writeFileSync(path.join(source,'untracked.txt'),'new')
  fs.writeFileSync(path.join(source,'ignored.bin'),Buffer.alloc(1024*1024))
  for(const dir of ['build','.gradle']) {
    fs.mkdirSync(path.join(source,dir))
    fs.writeFileSync(path.join(source,dir,'cache.bin'),'excluded')
  }

  const bundle=buildRemoteRepository(source,root)
  const worker=new WinWorkerServer({tailscaleIp:'127.0.0.1',allowLoopbackTest:true,workerRoot,token:'test-token',gitBinary:'/usr/bin/git'})
  const runs=[]
  worker.executeDispatchedTask=async payload=>{
    runs.push(await prepareTaskWorkspace({workerRoot,taskId:payload.task_id,repository:payload.repository,gitBinary:'/usr/bin/git'}))
  }
  function send(taskId,repositoryBundle) {
    const req=Readable.from([Buffer.from(JSON.stringify({
      task_id:taskId,run_id:'test-run',assignee:'codex',repository:source,repository_bundle:repositoryBundle
    }))])
    Object.assign(req,{url:'/worker/tasks/run-with-repository',method:'POST',headers:{authorization:'Bearer test-token'}})
    return worker.handleRequest(req)
  }

  await assert.rejects(send('corrupted',{...bundle,sha256:'0'.repeat(64)}),{code:'repository_sync_failed',message:/SHA-256/})
  const snapshot=JSON.parse(gunzipSync(Buffer.from(bundle.data,'base64')))
  snapshot.files=snapshot.files.filter(([name])=>name!=='src/main.txt')
  const altered=gzipSync(JSON.stringify(snapshot))
  await assert.rejects(send('missing-tree',{version:1,sha256:createHash('sha256').update(altered).digest('hex'),
    data:altered.toString('base64')}),{code:'repository_sync_failed',message:/顶层条目/})
  assert.equal(runs.length,0)
  assert.equal(fs.existsSync(path.join(workerRoot,'workspaces','missing-tree','repository')),false)

  assert.equal((await send('local-repo',bundle)).status,202)
  await worker.activeJobs.get('local-repo')?.done
  const checkout=runs[0].worktreePath
  assert.equal(checkout,path.join(workerRoot,'workspaces','local-repo','repository'))
  assert.deepEqual(fs.readdirSync(checkout),['.git','.gitignore','src','untracked.txt'])
  assert.equal(git(checkout,'rev-parse','HEAD'),git(source,'rev-parse','HEAD'))
  assert.equal(git(checkout,'branch','--show-current'),'agent-task/local-repo')
  assert.equal(fs.readFileSync(path.join(checkout,'src','main.txt'),'utf8'),'dirty')
  fs.writeFileSync(path.join(checkout,'src','main.txt'),'worker edit')
  assert.equal((await send('local-repo',bundle)).status,202)
  await worker.activeJobs.get('local-repo')?.done
  assert.equal(fs.readFileSync(path.join(checkout,'src','main.txt'),'utf8'),'worker edit')
})

test('Win GitHub URL remains on the clone and branch path',async t=>{
  const workerRoot=temporary(t)
  const calls=[]
  const repository='https://github.com/example/project.git'
  const result=await prepareTaskWorkspace({workerRoot,taskId:'github-repo',repository,
    execRunner:async (_cmd,args)=>{calls.push(args)}})
  const safeFlags=['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.symlinks=false','-c','protocol.ext.allow=never']
  assert.deepEqual(calls,[
    [...safeFlags,'clone','--',repository,result.repoDir],
    [...safeFlags,'-C',result.repoDir,'checkout','-B','agent-task/github-repo']
  ])
})

test('Win Codex bounds writable roots, gates shell networking, and keeps plan/review read-only',async t=>{
  const workspace=temporary(t)
  const cwd=path.join(workspace,'repository')
  const codexBinary=path.join(workspace,'Codex','resources','codex.exe')
  fs.mkdirSync(path.dirname(codexBinary),{recursive:true})
  fs.writeFileSync(codexBinary,'')
  fs.mkdirSync(cwd)
  const run=async(assignee,approval)=>{
    let captured
    const result=await runCodexWin({
      cfg:{codexBinary,magpieUrl:'http://127.0.0.1:3425',nodeId:'win'},task:{assignee,spec:{gate_approval:approval}},
      workspace,cwd,brief:'test',onLine:()=>{},
      spawnRunner:async (_binary,args)=>{captured=args; return {code:0,stdout:'ok'}}
    })
    assert.equal(result.error,false,result.detail)
    return captured
  }
  for(const [approval,allow] of [[undefined,false],[{approved:false},false],
    [{approved:true,allow_network:false},false],[{approved:true},true],[{approved:true,allow_network:true},true]]) {
    const args=await run('codex',approval)
    assert.equal(args[args.indexOf('--sandbox')+1],'workspace-write')
    assert.equal(args[args.indexOf('--cd')+1],cwd)
    assert.equal(args.filter(arg=>arg==='--add-dir').length,1)
    assert.equal(args[args.indexOf('--add-dir')+1],workspace)
    assert.ok(args.includes(`sandbox_workspace_write.network_access=${allow}`))
    assert.ok(args.includes('sandbox_workspace_write.writable_roots=[]'))
    assert.ok(args.includes('sandbox_workspace_write.exclude_tmpdir_env_var=true'))
    assert.ok(args.includes('sandbox_workspace_write.exclude_slash_tmp=true'))
    assert.ok(args.includes(`web_search="${allow?'live':'disabled'}"`))
  }
  for(const role of ['codex-plan','codex-review']) {
    const args=await run(role,{approved:true})
    assert.equal(args[args.indexOf('--sandbox')+1],'read-only')
    assert.equal(args.includes('--add-dir'),false)
    assert.equal(args.some(arg=>arg.startsWith('sandbox_workspace_write.')),false)
    assert.ok(args.includes('web_search="live"'))
  }
})

test('Hub 物化参考 Worktree 并选择同步端点，校验失败清理预留运行',async t=>{
  const [{Ledger},{Dispatcher},{NodeManager}]=await Promise.all([
    import('../src/ledger.mjs'),import('../src/dispatch.mjs'),import('../src/nodes.mjs')
  ])
  const root=temporary(t)
  const source=path.join(root,'source')
  for(const dir of ['data','logs','workspaces','source']) fs.mkdirSync(path.join(root,dir))
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',source,...args],{stdio:'ignore'})
  git('init','-b','main')
  fs.writeFileSync(path.join(source,'readme.txt'),'source')
  git('add','.')
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture')

  const ledger=new Ledger(root)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),port:42861,tailscaleIp:'100.64.0.1',nodes:{win:{tailscaleIp:'100.64.0.1',port:42862}}}
  const requests=[]
  const nodes=new NodeManager(ledger.db,cfg,{
    httpRequest:async request=>{
      requests.push(request)
      return {ok:false,status:409,data:{code:'repository_sync_failed',error:'仓库顶层校验失败'}}
    }
  })
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{root,nodes})
  const task=ledger.create({title:'Win 仓库同步',description:'验证本地源仓派单',repository:source,execution_node:'win',assignee:'codex'})
  const runId='remote-reserved'
  const stamp=new Date().toISOString()
  ledger.db.prepare(`INSERT INTO task_runs(id,task_id,idempotency_key,state,reserved_at,updated_at)
    VALUES(?,?,?,'reserved',?,?)`).run(runId,task.id,runId,stamp,stamp)
  const workspace=path.join(root,'workspaces',task.id)
  fs.mkdirSync(path.join(workspace,'repository'),{recursive:true})
  await dispatcher.executeRemote(ledger.begin(task.id,runId),{provider:'auto',model:'gpt-6.2-sol'},new AbortController().signal)
  assert.equal(requests[0].pathname,'/worker/tasks/run-with-repository')
  assert.equal(requests[0].body.repository,source)
  assert.ok(requests[0].body.repository_bundle.sha256)
  assert.equal(fs.readFileSync(path.join(workspace,'repository','readme.txt'),'utf8'),'source')
  assert.equal(ledger.task(task.id).worktree_path,null)
  assert.equal(ledger.task(task.id).status,'已分派')
  assert.equal(ledger.task(task.id).run_id,null)
  assert.equal(ledger.db.prepare('SELECT id FROM task_runs WHERE id=?').get(runId),undefined)
  assert.equal(ledger.db.prepare('SELECT task_id FROM dispatch_queue WHERE task_id=?').get(task.id),undefined)
  assert.match(fs.readFileSync(path.join(root,'logs',task.id+'.log'),'utf8'),/仓库顶层校验失败/)

  await nodes.dispatchTaskToWorker('win',{repository:'https://github.com/example/project.git'})
  assert.equal(requests[1].pathname,'/worker/tasks/run')
})
