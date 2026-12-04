import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {consolidateWorktree,rejectWorktree,worktree,worktreeArtifacts} from '../src/worktree.mjs'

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

test('#6/#7/#9 全程实测：主工作区未提交改动带入 -> 18 个未提交文件提交固化 -> 打回不丢失 -> 主仓前进 -> 重派续改完整保留',async t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item9-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))

  const repo=path.join(tmp,'repo')
  fs.mkdirSync(repo,{recursive:true})
  git(repo,'init','-b','main')
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')
  fs.writeFileSync(path.join(repo,'seed.txt'),'seed-v1\n')
  fs.writeFileSync(path.join(repo,'main-only.txt'),'main-v1\n')
  git(repo,'add','-A')
  git(repo,'commit','-m','init')

  // Main workspace has uncommitted changes BEFORE dispatch (Item #6)
  fs.writeFileSync(path.join(repo,'seed.txt'),'seed-from-main-uncommitted\n')
  fs.writeFileSync(path.join(repo,'draft-from-main.txt'),'carry me into worktree\n')

  const hubRoot=path.join(tmp,'hub')
  for(const sub of ['data','logs','workspaces']) fs.mkdirSync(path.join(hubRoot,sub),{recursive:true,mode:0o700})
  const ledger=new Ledger(hubRoot)
  t.after(()=>ledger.db.close())
  const cfg={token:'t'.repeat(40),readOnlyToken:'r'.repeat(40),phase1:{admittedDshProviders:['workbuddy']}}

  let round=0
  const roundObservations=[]
  const dispatcher=new Dispatcher(ledger,cfg,()=>{},{
    root:hubRoot,
    source:makeFakeSource(),
    gateway:{issue:async id=>({id:'gk-'+id,key:'sk-'+id}),revoke:async()=>true},
    dshHealth:()=>true,
    executor:async({cwd,workspace,brief})=>{
      round++
      if(round===1) {
        // Round 1: Verify main workspace uncommitted files were carried over (#6)
        assert.equal(fs.readFileSync(path.join(cwd,'seed.txt'),'utf8'),'seed-from-main-uncommitted\n')
        assert.equal(fs.readFileSync(path.join(cwd,'draft-from-main.txt'),'utf8'),'carry me into worktree\n')
        // Agent creates/modifies 18 files WITHOUT manually running git commit!
        fs.mkdirSync(path.join(cwd,'src'),{recursive:true})
        for(let i=1;i<=18;i++) {
          fs.writeFileSync(path.join(cwd,'src',`mod-${String(i).padStart(2,'0')}.mjs`),`export const n = ${i};\n`)
        }
        roundObservations.push({round:1,brief,createdCount:18})
        fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Round 1 完成 18 个模块\n')
        return {detail:'round 1 finished'}
      }
      // Round 2 (after reject + main advancing + re-dispatch):
      // ALL 18 files from Round 1 + inherited files + new main commit MUST be present!
      const surviving18=[]
      for(let i=1;i<=18;i++) {
        const p=path.join(cwd,'src',`mod-${String(i).padStart(2,'0')}.mjs`)
        if(fs.existsSync(p) && fs.readFileSync(p,'utf8')===`export const n = ${i};\n`) surviving18.push(i)
      }
      const mainOnlyContent=fs.readFileSync(path.join(cwd,'main-only.txt'),'utf8')
      const seedContent=fs.readFileSync(path.join(cwd,'seed.txt'),'utf8')
      roundObservations.push({
        round:2,
        brief,
        surviving18Count:surviving18.length,
        mainOnlyContent,
        seedContent
      })
      // Continue editing on top of round 1's preserved work!
      fs.writeFileSync(path.join(cwd,'src','mod-18.mjs'),'export const n = 180;\n')
      fs.writeFileSync(path.join(cwd,'src','mod-19.mjs'),'export const n = 19;\n')
      fs.writeFileSync(path.join(workspace,'REPLY.md'),'# Round 2 续改完成\n')
      return {detail:'round 2 finished'}
    }
  })

  const task=ledger.tx(()=>ledger.create({
    title:'18 文件未提交固化与打回重派续改实测',
    description:'验证带入、提交固化、打回留痕、基线刷新与重派续改',
    acceptance_criteria:'全部 18 文件打回重派后仍存在并可续改',
    assignee:'dsh',
    repository:repo,
    include_uncommitted:true,
    delivery_requires_diff:true
  }))

  // 1) Round 1: dispatch -> enters 待验收; Hub auto-consolidates all 18 uncommitted files onto agent-task/<id>!
  dispatcher.start(task.id)
  await dispatcher.jobs.get(task.id)?.done
  const afterR1=ledger.task(task.id)
  assert.equal(afterR1.status,'待验收')
  assert.ok(afterR1.artifacts.includes('repository/src/mod-18.mjs'),'固化提交后的文件仍应完整列在 artifacts 中')
  assert.ok(ledger.events(task.id).some(e=>e.event==='工作区固化' && /18 个未提交改动/.test(e.detail)))
  const r1Wt=afterR1.worktree_path
  // Simulate an EXTRA uncommitted edit made in worktree right before reject (must ALSO be preserved by rejectWorktree!)
  fs.writeFileSync(path.join(r1Wt,'extra-before-reject.txt'),'never lose me\n')

  // 2) Reject (default keepWorktree=false -> removes worktree directory AFTER committing extra uncommitted edits to branch!)
  dispatcher.review(task.id,'reject','请把 mod-18 改为 180 并补充 mod-19','admin')
  const afterReject=ledger.task(task.id)
  assert.equal(afterReject.status,'已分派')
  assert.equal(fs.existsSync(r1Wt),false,'旧 worktree 目录已按常规清理，但分支已固化保留全部成果')
  assert.ok(ledger.events(task.id).some(e=>e.event==='工作区固化' && /打回前/.test(e.detail)))

  // Clean main repo dirty state and advance main branch with a new commit (#7)!
  git(repo,'checkout','--','seed.txt')
  fs.rmSync(path.join(repo,'draft-from-main.txt'),{force:true})
  fs.writeFileSync(path.join(repo,'main-only.txt'),'main-v2-advanced\n')
  git(repo,'add','main-only.txt')
  git(repo,'commit','-m','main advanced to v2')

  // 3) Re-dispatch Round 2: worktree is recreated from agent-task/<id>, merges main-v2 cleanly, AND has ALL 18+1 files!
  dispatcher.start(task.id)
  await dispatcher.jobs.get(task.id)?.done
  const afterR2=ledger.task(task.id)
  assert.equal(afterR2.status,'待验收')
  assert.equal(roundObservations[1].surviving18Count,18,'打回重派后必须完整保留上一轮全部 18 个文件！')
  assert.equal(roundObservations[1].seedContent,'seed-from-main-uncommitted\n','初始带入的主工作区未提交改动也完整保留')
  assert.equal(roundObservations[1].mainOnlyContent,'main-v2-advanced\n','重派同步合并了主仓新提交')
  assert.match(roundObservations[1].brief,/任务分支已固化提交/,'重派 TASK.md 应展示前序固化提交进度')
  assert.equal(fs.readFileSync(path.join(afterR2.worktree_path,'extra-before-reject.txt'),'utf8'),'never lose me\n','打回前一刻的未提交文件也必须零丢失')
  assert.equal(fs.readFileSync(path.join(afterR2.worktree_path,'src','mod-18.mjs'),'utf8'),'export const n = 180;\n')
  assert.equal(fs.readFileSync(path.join(afterR2.worktree_path,'src','mod-19.mjs'),'utf8'),'export const n = 19;\n')

  // 4) Final approve succeeds cleanly (autoRelease: false to avoid side effects)
  const approved=dispatcher.review(task.id,'approve','全部保留并续改完成','admin',{autoRelease:false})
  assert.equal(approved.status,'已通过')
})

test('#9: rejectWorktree 单独调用也绝不静默清零未提交改动（分支留痕可重检出）',t=>{
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ac-item9-rej-')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const repo=path.join(tmp,'repo')
  const ws=path.join(tmp,'ws')
  fs.mkdirSync(repo,{recursive:true})
  fs.mkdirSync(ws,{recursive:true})
  git(repo,'init','-b','main')
  git(repo,'config','user.name','Test')
  git(repo,'config','user.email','test@local')
  fs.writeFileSync(path.join(repo,'a.txt'),'base\n')
  git(repo,'add','-A')
  git(repo,'commit','-m','init')

  const task={id:'reject-keep-branch-test',repository:repo}
  const cwd=worktree(task,ws)
  task.worktree_path=cwd
  fs.writeFileSync(path.join(cwd,'uncommitted-precious.txt'),'do not wipe\n')

  const saved=rejectWorktree(task,ws)
  assert.equal(saved.consolidated,true)
  assert.equal(saved.count,1)
  assert.equal(fs.existsSync(cwd),false)

  // Re-attach worktree from preserved branch -> file is right back!
  const restored=worktree(task,ws)
  assert.equal(fs.readFileSync(path.join(restored,'uncommitted-precious.txt'),'utf8'),'do not wipe\n')
  assert.ok(worktreeArtifacts(restored).includes('repository/uncommitted-precious.txt'))
  // Second consolidate on clean worktree is a clean no-op
  const noop=consolidateWorktree(task,ws)
  assert.equal(noop.consolidated,false)
})
