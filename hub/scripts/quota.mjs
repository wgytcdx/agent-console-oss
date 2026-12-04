import {configure,root,fail} from '../src/config.mjs'
import {Ledger} from '../src/ledger.mjs'
const ledger=new Ledger(root,()=>{},configure())
try {
  const [id,raw]=process.argv.slice(2)
  if(raw) {
    const input=JSON.parse(raw)
    const keys=Object.keys(input)
    if(!keys.length || !keys.every(k=>['total','stop_line','expires_at','resets_at','note'].includes(k))) fail('可修改 total、stop_line、expires_at、resets_at、note')
    for(const k of keys) {
      const v=input[k]
      if(['total','stop_line'].includes(k) && v!==null && !(Number.isFinite(v) && v>=0)) fail(k+' 需要非负数或 null')
      if(k==='note' && typeof v!=='string') fail('note 需要字符串')
      if(['expires_at','resets_at'].includes(k) && v!==null) {
        if(typeof v!=='string' || !/(Z|[+-]\d\d:\d\d)$/.test(v) || !Number.isFinite(Date.parse(v))) fail(k+' 需要带时区的 ISO 时间或 null')
        input[k]=new Date(v).toISOString()
      }
    }
    ledger.tx(()=>{
      const changed=ledger.db.prepare('UPDATE quota_accounts SET '+keys.map(k=>k+'=?').join(',')+' WHERE id=?').run(...keys.map(k=>input[k]),id).changes
      if(!changed) fail('账户不存在')
    })
  }
  console.log(JSON.stringify(ledger.quotas().filter(a=>!id || a.id===id),null,2))
} catch(e) {console.error(e.message);process.exitCode=1}
finally {ledger.db.close()}
