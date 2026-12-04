import assert from 'node:assert/strict'
import test from 'node:test'
import {computeOpsBadge,settledViewSpecStamp} from '../src/ops-badge.mjs'

const review={jobs:[{kind:'review',status:'待验收',verdict:{blockers:[]}}]}
const worktree={status:'待验收',repository:'/repo',worktree_path:'/worktree'}
const landed=(mode,release,gate={passed:true,tests:12})=>({
  status:'已通过',repository:'/repo',spec:{last_landed:{mode,commit:'abcdef',test_gate:gate},release}
})

test('隔离副本、零阻断二审与裁决',()=>{
  assert.equal(computeOpsBadge(worktree,[],{changed_files:1}).text,'副本里改的，不用重启')
  const reviewed=computeOpsBadge(worktree,[],{changed_files:1},review)
  assert.equal(reviewed.text,'副本里改的，不用重启 · 已查')
  assert.equal(reviewed.tone,'ok')
  assert.equal(computeOpsBadge(worktree,[],{changed_files:0},review).text,'已查')
  assert.equal(computeOpsBadge({status:'待验收'},[],null,{resolution:'放行'}).text,'已查')
  assert.equal(computeOpsBadge({...worktree,status:'已通过'}).text,'副本里改的，不用重启')
  assert.equal(computeOpsBadge({status:'已打回'},[],null,review),null)
  assert.equal(computeOpsBadge({managed_job:true,...worktree},[],null,review),null)
})

test('免重启、前端热刷与验收绿灯',()=>{
  assert.equal(computeOpsBadge(landed('hot_config')).text,'已合入 · 免重启 · 验收绿灯')
  assert.equal(computeOpsBadge(landed('hot_assets')).text,'已合入 · 前端已热刷 · 验收绿灯')
  assert.equal(computeOpsBadge(landed('none')).text,'已合入 · 免重启 · 验收绿灯')
  assert.equal(computeOpsBadge(landed('none',{state:'succeeded'},null)).text,'已合入 · 免重启')
  assert.equal(computeOpsBadge(landed('none',undefined,{passed:false})).text,'已合入 · 免重启')
})

test('排空重启与 UI 冒烟',()=>{
  const silentPending=computeOpsBadge({status:'已通过',repository:'/repo',worktree_path:'/wt',spec:{release:{state:'running',stage:'test'}}})
  assert.equal(silentPending.text,'后台静默发布中')
  assert.equal(silentPending.code,'release_running')
  const running=computeOpsBadge(landed('drain_restart',{state:'running'}))
  assert.equal(running.text,'已合入 · 排空重启中')
  assert.equal(running.tone,'info')
  const done=computeOpsBadge(landed('drain_restart',{state:'succeeded',ui_smoke:{passed:true},summary:'发布完成'}))
  assert.equal(done.text,'已重启 · 已点过 · 验收绿灯')
  assert.match(done.detail,/commit abcdef.*"tests":12.*发布完成/)
})

test('安装包、Win 发布与失败优先级',()=>{
  const app=landed('none',{state:'succeeded',installed_app:'/Applications/App.app',packaged:['outputs/app.apk']})
  assert.equal(computeOpsBadge(app).text,'已合入 · 免重启 · 本机App已更新 · OTA包就绪 · 验收绿灯')
  app.spec={release:{state:'succeeded',commit:'win',packaged_files:['outputs/app.apk']}}
  app.artifacts=['outputs/App.app.zip']
  assert.equal(computeOpsBadge(app).text,'已合入 · 免重启 · 本机App已更新 · OTA包就绪')
  for(const [release,text,tone] of [
    [{state:'failed',stage:'merge'},'落仓待处理','warn'],
    [{state:'failed',stage:'build'},'自动编译失败','err'],
    [{state:'partial'},'自动发布部分完成','warn']
  ]) {
    const badge=computeOpsBadge(landed('hot_config',release))
    assert.equal(badge.text,text)
    assert.equal(badge.tone,tone)
  }
})

test('发布指纹包含落仓、发布和 UI 冒烟变化',()=>{
  const task=landed('drain_restart',{state:'running'})
  const first=settledViewSpecStamp(task.spec)
  task.spec.last_landed.mode='hot_config'
  const second=settledViewSpecStamp(task.spec)
  assert.notEqual(first,second)
  task.spec.release.ui_smoke={passed:true}
  assert.notEqual(second,settledViewSpecStamp(task.spec))
})
