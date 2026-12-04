import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'

function git(cwd,...args) {
  return execFileSync('/usr/bin/git',['-C',cwd,...args],{encoding:'utf8'}).trim()
}

function makeRepo(dir) {
  fs.mkdirSync(dir,{recursive:true})
  git(dir,'init','-b','main')
  git(dir,'config','user.name','Test')
  git(dir,'config','user.email','test@local')
  fs.writeFileSync(path.join(dir,'app.js'),'export const v = 1;\n')
  fs.writeFileSync(path.join(dir,'remove-me.txt'),'to be deleted\n')
  git(dir,'add','-A')
  git(dir,'commit','-m','c1')
  const c1=git(dir,'rev-parse','HEAD')
  fs.writeFileSync(path.join(dir,'app.js'),'export const v = 2;\n')
  git(dir,'add','-A')
  git(dir,'commit','-m','c2')
  const c2=git(dir,'rev-parse','HEAD')
  return {c1,c2}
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

test('#6: 派发时支持指定 base_head、按声明带入主工作区未提交改动，未声明时干净检出并明确提示',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item6-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const repo=path.join(tmp,'repo')
  const {c1,c2}=makeRepo(repo)

  // Dirty main workspace: modify tracked file, delete tracked file, add untracked file
  fs.writeFileSync(path.join(repo,'app.js'),'export const v = 2;\nexport const dirty = true;\n')
  fs.unlinkSync(path.join(repo,'remove-me.txt'))
  fs.writeFileSync(path.join(repo,'untracked.txt'),'draft note\n')

  const hubRoot=path.join(tmp,'hub')
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(hubRoot,sub),{recursive:true,mode:0o700})
  const ledger=new Ledger(hubRoot)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),readOnlyToken:'r'.repeat(40),phase1:{admittedDshProviders:['workbuddy']}}

  const captured={}
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root:hubRoot,
    source:makeFakeSource(),
    gateway:{issue:async id=>({id:'gk-'+id,key:'sk-'+id}),revoke:async()=>true},
    dshHealth:()=>true,
    executor:async({task,cwd,workspace,brief})=>{
      captured[task.id]={
        cwd,
        brief,
        appJs:fs.readFileSync(path.join(cwd,'app.js'),'utf8'),
        hasRemoved:fs.existsSync(path.join(cwd,'remove-me.txt')),
        untracked:fs.existsSync(path.join(cwd,'untracked.txt')) ? fs.readFileSync(path.join(cwd,'untracked.txt'),'utf8') : null,
        head:git(cwd,'rev-parse','HEAD')
      }
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# ok\n')
      return {detail:'done'}
    }
  })

  // 1) include_uncommitted: true -> materializes modified + deleted + untracked files into worktree without touching main repo
  const tInclude=ledger.tx(()=>ledger.create({
    title:'带入主工作区未提交改动',
    description:'基于主仓未提交草稿继续开发',
    assignee:'dsh',
    repository:repo,
    include_uncommitted:true
  }))
  dispatcher.start(tInclude.id)
  await dispatcher.jobs.get(tInclude.id)?.done

  assert.match(captured[tInclude.id].appJs,/dirty = true/)
  assert.equal(captured[tInclude.id].hasRemoved,false,'已删除的受控文件应在任务工作区同步删除')
  assert.equal(captured[tInclude.id].untracked,'draft note\n','未跟踪新文件应带入任务工作区')
  assert.match(captured[tInclude.id].brief,/已按任务声明（`include_uncommitted: true`）带入/)
  const baseline1=ledger.task(tInclude.id).spec.workspace_baseline
  assert.equal(baseline1.base_head,c2)
  assert.equal(baseline1.inherited_count,3)
  assert.ok(baseline1.inherited_commit)
  // Main repo remains intact!
  assert.match(fs.readFileSync(path.join(repo,'app.js'),'utf8'),/dirty = true/)

  // 2) Default (not declared) -> clean HEAD checkout + explicit visible warning in TASK.md & task events
  const tClean=ledger.tx(()=>ledger.create({
    title:'未声明带入未提交改动',
    description:'验证明确提示不带入',
    assignee:'dsh',
    repository:repo
  }))
  dispatcher.start(tClean.id)
  await dispatcher.jobs.get(tClean.id)?.done

  assert.equal(captured[tClean.id].appJs,'export const v = 2;\n','未声明时应保持干净 HEAD 检出')
  assert.equal(captured[tClean.id].hasRemoved,true)
  assert.equal(captured[tClean.id].untracked,null)
  assert.match(captured[tClean.id].brief,/重要提示（未带入主工作区未提交改动）/)
  assert.ok(ledger.events(tClean.id).some(e=>e.event==='工作区基线' && /未带入/.test(e.detail)))

  // 3) Explicit base_head: c1 -> checks out c1 instead of latest c2
  const tPinned=ledger.tx(()=>ledger.create({
    title:'指定历史基线 HEAD',
    description:'验证 base_head 对齐',
    assignee:'dsh',
    repository:repo,
    base_head:c1
  }))
  dispatcher.start(tPinned.id)
  await dispatcher.jobs.get(tPinned.id)?.done

  assert.equal(captured[tPinned.id].head,c1)
  assert.equal(captured[tPinned.id].appJs,'export const v = 1;\n')
  assert.equal(ledger.task(tPinned.id).spec.workspace_baseline.base_head,c1)
})
