import {spawn} from 'node:child_process'
import os from 'node:os'
import {cli} from '../config.mjs'

export function readOnlyArgs(cwd,model) {
  return ['exec','-C',cwd,'-s','read-only','--ephemeral','--ignore-user-config','--ignore-rules',
    '--skip-git-repo-check','-m',model,
    '-c','model_provider="hub_magpie"',
    '-c','model_providers.hub_magpie={name="Magpie",base_url="http://127.0.0.1:3425/v1",env_key="HUB_CODEX_RUN_KEY",wire_api="responses"}','-']
}
export function codexReadonly({cwd,model,prompt,key,signal}) {
  if(typeof key!=='string' || !key) throw new Error('Codex 只读运行需要短期 Magpie Key')
  const env={HOME:os.homedir(),PATH:'/usr/bin:/bin',HUB_CODEX_RUN_KEY:key}
  const child=spawn(cli,['-a','never',...readOnlyArgs(cwd,model)],{cwd,env,signal,stdio:['pipe','pipe','pipe']})
  child.stdin.on('error',()=>{})
  child.stdin.end(prompt)
  return child
}
