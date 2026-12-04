import test from 'node:test'
import assert from 'node:assert/strict'
import {verify,randomBytes,createPublicKey} from 'node:crypto'
import {captureReply,challenge} from '../src/adapters/whale.mjs'
test('P-256 桥挑战签名',()=>{
  const nonce=randomBytes(32), result=challenge(nonce.toString('base64url'))
  const key=createPublicKey({key:Buffer.from(result.devicePubKey,'base64url'),type:'spki',format:'der'})
  assert.ok(verify('sha256',nonce,{key,dsaEncoding:'ieee-p1363'},Buffer.from(result.signature,'base64url')))
})
test('只接收目标会话中本轮的文本和完成事件',()=>{
  let got=''
  const capture=captureReply('session-test','唯一指令',r=>got=r,e=>{throw e})
  function send(id,kind,text){capture({m:'session.delta',p:{sessionId:id,kind,text,reason:'completed'}})}
  send('session-test','text','上一次');send('other','user-message','唯一指令')
  send('session-test','user-message','唯一指令');send('other','text','另一会话')
  capture({m:'session.delta',p:{sessionId:'session-test',kind:'user-message',actor:{kind:'system',sourceKind:'time-context'}}})
  send('session-test','reasoning','草稿');send('session-test','text','收');send('session-test','text','到');send('session-test','turn-end')
  assert.equal(got,'收到')
})
