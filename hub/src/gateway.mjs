import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {promisify} from 'node:util'
import {magpieBinary} from './magpie-sync.mjs'

const exec=promisify(execFile)
const same=(actual,wanted)=>Array.isArray(actual) && actual.length===1 && actual[0]===wanted
export class Gateway {
  constructor(binary=magpieBinary,env=process.env) {this.binary=binary;this.env=env}
  async command(...args) {
    try {
      return (await exec(this.binary,['gateway-key',...args],{env:this.env,timeout:8000,maxBuffer:256*1024})).stdout
    } catch {throw new Error('Magpie 短期 Key 操作失败：'+args[0])}
  }
  async issue(run,route,{timeoutMs=0}={}) {
    const ttlMinutes=Math.max(20,Math.ceil(timeoutMs/60000)+5)
    const model=`${route.provider}/${route.model}`
    const singleKeyProvider=!route.account
    const account=singleKeyProvider ? null : `${route.provider}/${route.account}`
    // A plugin login is saved under its stable Magpie account ID in an issued key.
    const loginId=singleKeyProvider ? null :
      createHash('sha256').update(`magpie login\n${route.provider}\n${route.account.trim().toLowerCase()}`).digest('hex').slice(0,16)
    const canonicalAccount=singleKeyProvider ? null : `${route.provider}/${loginId}`
    const accountArgs=singleKeyProvider ? [] : ['--accounts',account]
    const costLimit=Number.isFinite(route.cost_limit_usd) ? route.cost_limit_usd : 1
    const tokenLimit=Number.isSafeInteger(route.token_limit) && route.token_limit>0 ? route.token_limit : 120000
    const budget=(route.kind==='codex-free' || route.kind==='subscription') && route.provider==='codex' && costLimit===0 ?
      [] : ['--cost',String(costLimit)]
    let record
    try {
      record=JSON.parse(await this.command('issue','--ttl',String(ttlMinutes)+'m','--name','run:'+run,'--models',model,
        ...accountArgs,'--tokens',String(tokenLimit),...budget,'--json'))
      const accountValid=singleKeyProvider
        ? (!record.accounts || record.accounts.length===0)
        : (same(record.accounts,account) || same(record.accounts,canonicalAccount))
      if(!/^[\da-f]{12,64}$/.test(record?.id || '') || typeof record.key!=='string' || !record.key ||
        record.name!=='run:'+run || !same(record.models,model) || !accountValid ||
        record.limit?.tokens!==tokenLimit || (record.limit?.cost ?? 0)!==costLimit ||
        !(Date.parse(record.expires)>Date.now() && Date.parse(record.expires)<=Date.now()+(ttlMinutes+1)*60000 &&
          (!timeoutMs || Date.parse(record.expires)>=Date.now()+timeoutMs))) {
        throw new Error('Key 的账号、模型、期限或预算与签发要求不符')
      }
      await this.command('mcp',record.id,'none')
      await this.command('concurrency',record.id,'1')
      return {id:record.id,key:record.key,expiresAt:record.expires}
    } catch(e) {
      if (/^[\da-f]{12,64}$/.test(record?.id || '')) await this.revoke(record.id).catch(()=>{})
      if(e instanceof SyntaxError) throw new Error('Magpie Key 签发回执无法解析')
      throw e
    }
  }
  async revoke(id) {
    if (!/^[\da-f]{12,64}$/.test(id)) throw new Error('Key 标识无效')
    try {await this.command('remove',id)}
    catch(e) {
      const listed=await this.command('list')
      if(!/^ID\s/m.test(listed) || listed.split('\n').some(line=>line.trim().split(/\s+/)[0]===id)) throw e
    }
  }
}
