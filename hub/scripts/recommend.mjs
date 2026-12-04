import path from 'node:path'
import {privateJson,root} from '../src/config.mjs'

try {
  const {port}=privateJson(path.join(root,'config.json'))
  const {token}=privateJson(path.join(root,'data','dashboard-auth.json'))
  if(!Number.isInteger(port) || port<1 || port>65535 || !/^[\w-]{32,}$/.test(token)) {
    throw new Error('INVALID_READONLY_CONFIG')
  }
  const res=await fetch(`http://127.0.0.1:${port}/api/routing/recommend`,{
    method:'GET',headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000)
  })
  if(!res.ok || res.headers.get('x-agent-console')!=='1') throw new Error('ROUTING_UNAVAILABLE')
  console.log(JSON.stringify(await res.json()))
} catch {
  console.log(JSON.stringify({code:'ROUTING_UNAVAILABLE'}))
  process.exitCode=1
}
