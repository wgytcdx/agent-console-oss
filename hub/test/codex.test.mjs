import test from 'node:test'
import assert from 'node:assert/strict'
import {tokenCounter} from '../src/adapters/codex.mjs'
import {redact} from '../src/dispatch.mjs'
test('CLI 单行及换行计量，缺失计量不伪填',()=>{
  for(const [lines,want] of [[['tokens used','2,105'],2105],[['tokens used: 37'],37],[['提示词 tokens used: 101'],null]]) {
    const c=tokenCounter(); lines.forEach(l=>c.line(l)); assert.equal(c.value(),want)
  }
})
test('已知令牌及凭据格式在日志中脱敏',()=>{
  assert.equal(redact('x xyxy Authorization: Bearer abc123',{token:'xyxy'}).includes('abc123'),false)
})

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {codex} from '../src/adapters/codex.mjs'
import {codexFreeRoute} from '../src/adapters/codex-run.mjs'
import {parseUsage} from '../src/magpie-sync.mjs'
test('子进程收到空 stdin，分别记录双流并从 CLI 结算行取值',async t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'codex-child-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  const bin=path.join(cwd,'fixture')
  fs.writeFileSync(bin,`#!/bin/sh
test "$1" = exec && test "$2" = --skip-git-repo-check && test "$3" = -s && test "$4" = danger-full-access || exit 3
if read -r line; then exit 4; fi
echo 'tokens used: 999'
echo 'tokens used' >&2
echo '1,234' >&2
`,{mode:0o700})
  const lines=[]
  const result=await codex({cwd,log:l=>lines.push(l),signal:new AbortController().signal},bin)
  assert.equal(result.tokens,1234);assert.equal(result.error,false)
  assert.ok(lines.some(l=>l.startsWith('[stdout]')) && lines.some(l=>l.startsWith('[stderr]')))
})

test('受控 Codex 只选余量充足且未开启自动重置的 Free 账号',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-free-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const free={agent:'codex',user:'free-fixture',id:'free-id',plan:'free',on:true}
  fs.writeFileSync(path.join(dir,'logins.json'),JSON.stringify([free]))
  const settings=ids=>fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({codexAutoReset:ids}))
  const now=new Date().toISOString(), reset=new Date(Date.now()+3600000).toISOString()
  const window={name:'30 days',pool:'primary',remaining_pct:54,provider_read_at:now,resets_at_utc:reset}
  const row={provider:'codex',plan:'free',healthy:true,availability:'verified',account:free.user,
    account_id:'fixture',provider_read_at:now,windows:[window,{name:'Image generation',remaining_pct:100}]}
  const route=(patch={})=>codexFreeRoute({providers:[{id:'codex',models:['gpt-6-luna']}],rows:[{...row,...patch}]},dir)
  settings([])
  assert.equal(route().kind,'codex-free')
  assert.equal(route({plan:'plus'}),null)
  assert.equal(route({windows:[{...window,remaining_pct:19}]}),null)
  assert.equal(route({windows:[{...window,resets_at_utc:now}]}),null)
  settings([free.id])
  assert.equal(route(),null)
})

test('Codex Responses 账单缺少 rid 时按响应标识去重',()=>{
  const entries=['resp_a','resp_b','resp_a'].map(response_id=>JSON.stringify({
    provider:'codex',model:'gpt-6-luna',callerKeyId:'fixture',response_id
  }))
  const rows=parseUsage(entries.join('\n'))
  assert.deepEqual(rows.map(r=>r.requestId),['response:resp_a','response:resp_b','response:resp_a'])
})
