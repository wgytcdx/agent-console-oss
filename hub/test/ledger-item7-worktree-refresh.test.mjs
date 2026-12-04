import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {buildRemoteRepository} from '../src/remote-repository.mjs'
import {installRemoteRepository} from '../../win-worker/src/repository-sync.mjs'

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8'}).trim()
}

function makeFakeSource() {
  const nowIso=()=>new Date().toISOString()
  const futureIso=new Date(Date.now()+6*3600*1000).toISOString()
  return {
    directory:'',live:[],probes:{},usage:()=>[],refresh:async()=>{},
    publicSnapshot:()=>({collected_at:nowIso(),providers:[],rows:[]}),
    snapshot:()=>({
      collected_at:nowIso(),
      providers:[{id:'workbuddy',off:false,models:['deepseek-v4.1-flash']}],
      rows:[{
        provider:'workbuddy',account_id:'wb-1',account:'wb-user',plan:'free',
        availability:'verified',healthy:true,provider_read_at:nowIso(),expiring_batches:[],
        windows:[{name:'daily',pool:'primary',duration_seconds:86400,remaining_pct:90,provider_read_at:nowIso(),resets_at_utc:futureIso}]
      }]
    })
  }
}

test('#7: 重派复用旧工作区时自动刷新检出至最新 HEAD（快进 / 无冲突合并 / 冲突无损回滚）',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item7-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const repo=path.join(tmp,'repo')
  fs.mkdirSync(repo,{recursive:true})
  git(repo,'init','-b','main')
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')
  fs.writeFileSync(path.join(repo,'base.txt'),'v1\n')
  fs.writeFileSync(path.join(repo,'feature.txt'),'init\n')
  git(repo,'add','-A')
  git(repo,'commit','-m','c1')
  const c1=git(repo,'rev-parse','HEAD')

  const hubRoot=path.join(tmp,'hub')
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(hubRoot,sub),{recursive:true,mode:0o700})
  const ledger=new Ledger(hubRoot)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),readOnlyToken:'r'.repeat(40),phase1:{admittedDshProviders:['workbuddy']}}

  let runIndex=0
  const observations=[]
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root:hubRoot,
    source:makeFakeSource(),
    gateway:{issue:async id=>({id:'gk-'+id,key:'sk-'+id}),revoke:async()=>true},
    dshHealth:()=>true,
    executor:async({task,cwd,workspace})=>{
      runIndex++
      observations.push({
        runIndex,
        taskId:task.id,
        head:git(cwd,'rev-parse','HEAD'),
        baseTxt:fs.readFileSync(path.join(cwd,'base.txt'),'utf8'),
        featureTxt:fs.readFileSync(path.join(cwd,'feature.txt'),'utf8')
      })
      if(runIndex===1) {
        // First run fails without commits -> leaves worktree directory at c1
        return {error:true,detail:'首轮中断'}
      }
      if(runIndex===2) {
        // Second run edits feature.txt & commits on task branch
        fs.writeFileSync(path.join(cwd,'feature.txt'),'task-edit-1\n')
        git(cwd,'add','feature.txt')
        git(cwd,'commit','-m','task edit')
        return {error:true,detail:'二轮中断'}
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# done\n')
      return {detail:'done'}
    }
  })

  const task=ledger.tx(()=>ledger.create({title:'重派刷新检出测试',description:'验证旧工作区刷新 HEAD',assignee:'dsh',repository:repo}))
  // Run 1 at c1 (interrupted, worktree stays on disk at c1)
  dispatcher.start(task.id)
  await dispatcher.jobs.get(task.id)?.done
  assert.equal(observations[0].head,c1)
  assert.equal(observations[0].baseTxt,'v1\n')

  // Advance main to c2!
  fs.writeFileSync(path.join(repo,'base.txt'),'v2\n')
  git(repo,'add','base.txt')
  git(repo,'commit','-m','c2')
  const c2=git(repo,'rev-parse','HEAD')

  // Run 2 reuses existing worktree -> MUST fast-forward checkout from c1 to c2!
  dispatcher.start(task.id)
  await dispatcher.jobs.get(task.id)?.done
  assert.equal(observations[1].head,c2,'重派复用无提交旧工作区时必须快进刷新检出至最新 HEAD c2')
  assert.equal(observations[1].baseTxt,'v2\n')
  assert.equal(ledger.task(task.id).spec.workspace_baseline.refresh_action,'fast_forwarded')

  // Advance main to c3 (touches base.txt, disjoint from task's feature.txt commit)
  fs.writeFileSync(path.join(repo,'base.txt'),'v3\n')
  git(repo,'add','base.txt')
  git(repo,'commit','-m','c3')

  // Run 3 reuses worktree with task commit -> MUST cleanly merge c3 AND preserve task-edit-1!
  dispatcher.start(task.id)
  await dispatcher.jobs.get(task.id)?.done
  assert.equal(observations[2].baseTxt,'v3\n','重派应合并主仓新提交 c3')
  assert.equal(observations[2].featureTxt,'task-edit-1\n','合并新基线不得丢失任务分支既有改动')
  assert.equal(ledger.task(task.id).spec.workspace_baseline.refresh_action,'merged')
  // diffWorktree should show ONLY feature.txt (NOT base.txt from main!)
  const diff=dispatcher.diffDetail(task.id)
  assert.deepEqual(diff.files.map(f=>f.path),['feature.txt'])
})

test('#7: Win 远端仓库同步重派复用旧 repository/ 时刷新检出到新 HEAD',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item7-win-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const repo=path.join(tmp,'repo')
  const hubWs=path.join(tmp,'hub-ws')
  const winRoot=path.join(tmp,'win-worker')
  fs.mkdirSync(repo,{recursive:true})
  fs.mkdirSync(hubWs,{recursive:true})
  fs.mkdirSync(winRoot,{recursive:true})

  git(repo,'init','-b','main')
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')
  fs.writeFileSync(path.join(repo,'ver.txt'),'1\n')
  git(repo,'add','-A')
  git(repo,'commit','-m','v1')
  const v1=git(repo,'rev-parse','HEAD')

  const taskId='win-refresh-task'
  const b1=buildRemoteRepository(repo,hubWs)
  await installRemoteRepository({workerRoot:winRoot,taskId,gitBinary:'/usr/bin/git',repository:repo,bundle:b1})
  const winRepo=path.join(winRoot,'workspaces',taskId,'repository')
  assert.equal(git(winRepo,'rev-parse','HEAD'),v1)
  assert.equal(fs.readFileSync(path.join(winRepo,'ver.txt'),'utf8'),'1\n')

  // Main advances to v2 -> second installRemoteRepository refreshes existing checkout to v2!
  fs.writeFileSync(path.join(repo,'ver.txt'),'2\n')
  git(repo,'add','ver.txt')
  git(repo,'commit','-m','v2')
  const v2=git(repo,'rev-parse','HEAD')

  const b2=buildRemoteRepository(repo,hubWs)
  await installRemoteRepository({workerRoot:winRoot,taskId,gitBinary:'/usr/bin/git',repository:repo,bundle:b2})
  assert.equal(git(winRepo,'rev-parse','HEAD'),v2)
  assert.equal(fs.readFileSync(path.join(winRepo,'ver.txt'),'utf8'),'2\n')
})
