import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {defaultPolicy,loadQuotaPolicy} from '../src/quota-policy.mjs'
import {ANTIGRAVITY_BOARD_MODELS,compactAntigravityWindows,MagpieSource} from '../src/magpie-sync.mjs'
import {extractCodexResponseSummaries} from '../src/adapters/codex-run.mjs'

test('v0.9.1：Antigravity 付费会员仅展示 Gemini 4 Carbon 与 Claude Opus 5.5（去除思考等级与其他模型），且全池并发上限统一为 3',t=>{
  const tmpHub=fs.mkdtempSync(path.join(os.tmpdir(),'pol-v091-'))
  t.after(()=>fs.rmSync(tmpHub,{recursive:true,force:true}))
  // 1) Pool concurrency unified to 3 across all 4 pools (both defaultPolicy and loadQuotaPolicy)
  assert.deepEqual(defaultPolicy.poolConcurrency,{
    antigravity:3,
    codex:3,
    dsh:3,
    grok:3
  })
  assert.deepEqual(loadQuotaPolicy(tmpHub).poolConcurrency,{
    antigravity:3,
    codex:3,
    dsh:3,
    grok:3
  })

  // 2) MagpieSource.publicSnapshot collapses 40+ antigravity windows while preserving raw snapshot() for routing
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-board-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const readAt=new Date().toISOString()
  const resetsAt=new Date(Date.now()+4*3600*1000).toISOString()
  fs.writeFileSync(path.join(dir,'providers.json'),JSON.stringify({
    providers:[
      {id:'antigravity',name:'Antigravity',models:['gemini-4-neon-high','gemini-3-flash','claude-sonnet-5-5-high']}
    ]
  }))
  fs.writeFileSync(path.join(dir,'quotas.json'),JSON.stringify({
    'antigravity/fixture-account@gmail.com':{
      at:readAt,
      quota:{
        provider:'antigravity',
        user:'fixture-account@gmail.com',
        plan:'Google AI Pro',
        readAt,
        windows:[
          {name:'Gemini 4 Neon (High)',used:0,resetsAt},
          {name:'Gemini 4 Neon (XHigh)',used:0,resetsAt},
          {name:'Gemini 4 Carbon (High)',used:12.5,resetsAt},
          {name:'Gemini 4 Carbon (Medium)',used:10,resetsAt},
          {name:'Gemini 4 Carbon (Low)',used:10,resetsAt},
          {name:'Orchestrator (Carbon)',used:0,resetsAt},
          {name:'Gemini 3.8 Flash (High)',used:0,resetsAt},
          {name:'Claude Opus 5.5 (Low)',used:54.5,resetsAt},
          {name:'Claude Opus 5.5 (High)',used:55,resetsAt},
          {name:'Claude Sonnet 5.5 (High)',used:55,resetsAt},
          {name:'gemini-2.5-flash',used:0,resetsAt},
          {name:'7 days',used:25,resetsAt},
          {name:'5 hours',used:0,resetsAt}
        ]
      }
    }
  }))
  fs.writeFileSync(path.join(dir,'quota-history.json'),'{}')
  fs.writeFileSync(path.join(dir,'credits-daily.json'),'{}')

  const src=new MagpieSource(dir,'/usr/bin/false')
  const rawSnap=src.snapshot()
  assert.ok(rawSnap.rows[0].windows.length>=12,'内部路由快照保留原始窗口供 rankRoutes 决策')

  const pub=src.publicSnapshot()
  const agyProv=pub.providers.find(p=>p.id==='antigravity')
  assert.deepEqual(agyProv.models,ANTIGRAVITY_BOARD_MODELS)
  assert.deepEqual(agyProv.models,['Gemini 4 Carbon','Claude Opus 5.5'])

  const agyRow=pub.rows.find(r=>r.provider==='antigravity')
  assert.equal(agyRow.tier_group,'paid')
  assert.deepEqual(agyRow.windows.map(w=>w.name),['Gemini 4 Carbon','Claude Opus 5.5'])
  assert.equal(agyRow.windows[0].remaining_pct,87.5,'同模型多思考等级合并取最严格余量且不带思考等级后缀')
  assert.equal(agyRow.windows[1].remaining_pct,45)
  assert.equal(agyRow.level,'tight','付费卡片余量等级严格按这两个展示模型重算')
  assert.equal(compactAntigravityWindows([]).length,0)
})

test('v0.9.1：Codex Responses 流式/JSON 响应摘要提取、Tailscale 描述与网页右上角通知契约',()=>{
  const ssePayload=[
    'event: response.output_item.done',
    'data: '+JSON.stringify({
      type:'response.output_item.done',
      item:{type:'reasoning',summary:[{type:'summary_text',text:'先扫描仓库中所有硬编码密钥与绝对路径配置。'}]}
    }),
    '',
    'event: response.output_item.done',
    'data: '+JSON.stringify({
      type:'response.output_item.done',
      item:{type:'function_call',name:'exec_command',arguments:JSON.stringify({cmd:['/bin/zsh','-lc','cd /repo && rg -n "sk-" hub/src']})}
    }),
    '',
    'event: response.output_item.done',
    'data: '+JSON.stringify({
      type:'response.output_item.done',
      item:{type:'custom_tool_call',name:'apply_patch',input:'*** Begin Patch\n*** Update File: /repo/hub/src/config.mjs\n*** Add File: /repo/docs/audit.md\n*** End Patch'}
    }),
    '',
    'event: response.output_item.done',
    'data: '+JSON.stringify({
      type:'response.output_item.done',
      item:{type:'message',content:[{type:'output_text',text:'已完成全仓扫描并输出修复报告。'}]}
    }),
    '',
    'event: response.completed',
    'data: '+JSON.stringify({
      type:'response.completed',
      response:{usage:{input_tokens:1200,output_tokens:340,total_tokens:1540}}
    })
  ].join('\n')

  const parsed=extractCodexResponseSummaries(ssePayload,{roots:['/repo']})
  assert.deepEqual(parsed.lines,[
    '[思考] 先扫描仓库中所有硬编码密钥与绝对路径配置。',
    '[执行命令] rg -n "sk-" hub/src',
    '[修改文件] 更新 hub/src/config.mjs、新增 docs/audit.md',
    '[进展] 已完成全仓扫描并输出修复报告。'
  ])
  assert.equal(parsed.usage.total_tokens,1540)

  const dashHtml=fs.readFileSync(new URL('../src/dashboard/dashboard.html',import.meta.url),'utf8')
  const dashCss=fs.readFileSync(new URL('../src/dashboard/dashboard.css',import.meta.url),'utf8')
  const dashJs=fs.readFileSync(new URL('../src/dashboard/dashboard.js',import.meta.url),'utf8')
  assert.ok(dashHtml.includes('id="notif-btn"') && dashHtml.includes('id="notif-panel"'),'网页右上角包含消息提醒按钮与通知面板')
  assert.ok(dashCss.includes('.toast-stack{position:fixed;inset:var(--sp-4) var(--sp-4) auto auto'),'Toast 容器固定在右上角')
  assert.ok(dashJs.includes('Mac、安卓、Windows、远端节点'),'Tailscale 尾网卡片包含四端描述')
  assert.ok(dashJs.includes('evaluateTaskMilestoneNotifications') && dashJs.includes('summarizeCardBlocker'),'关键节点通知与中断文案精简已接入')
})
