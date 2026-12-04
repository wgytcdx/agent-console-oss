import {configure} from '../src/config.mjs'
import {verifyWhale} from '../src/adapters/whale.mjs'
try {
  const b=await verifyWhale(configure())
  b.dispose()
  console.log('DSH 桥 v1 配对有效，目标会话在清单中')
} catch(e) {console.error(e.message); process.exitCode=1}
