// The event stream is server-to-client. Client data frames have no application command.
import { createHash } from 'node:crypto'
function frame(op, payload) {
  const bytes = Buffer.from(payload)
  let header
  if (bytes.length < 126) header = Buffer.from([0x80|op,bytes.length])
  else if (bytes.length <= 65535) { header=Buffer.alloc(4); header[0]=0x80|op; header[1]=126; header.writeUInt16BE(bytes.length,2) }
  else { header=Buffer.alloc(10); header[0]=0x80|op; header[1]=127; header.writeBigUInt64BE(BigInt(bytes.length),2) }
  return Buffer.concat([header,bytes])
}
export function eventStream() {
  const clients = new Set()
  function broadcast(event) {
    const packet = frame(1,JSON.stringify(event))
    for (const s of clients) {
      if (s.writableLength > 256*1024) s.destroy()
      else s.write(packet)
    }
  }
  function upgrade(req,s,head,authorized,helloPayload=null) {
    const key=req.headers['sec-websocket-key']
    if (!authorized || req.url!=='/events' || req.method!=='GET' || req.headers.upgrade?.toLowerCase()!=='websocket' ||
        req.headers['sec-websocket-version']!=='13' || !/^[A-Za-z0-9+/]{22}==$/.test(key || '')) {
      s.end('HTTP/1.1 '+(authorized?'400 Bad Request':'401 Unauthorized')+'\r\nConnection: close\r\n\r\n')
      return
    }
    const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
    clients.add(s)
    if(helloPayload) {
      try {s.write(frame(1,JSON.stringify(helloPayload)))} catch {}
    }
    s.on('close',()=>clients.delete(s)).on('error',()=>s.destroy())
    let buf=Buffer.alloc(0)
    function read(chunk) {
      buf=Buffer.concat([buf,chunk])
      while(buf.length>=2) {
        const op=buf[0]&15, len=buf[1]&127
        if ((buf[0]&0xf0)!==0x80 || !(buf[1]&128) || ![8,9,10].includes(op) || len>125 || (op===8 && len===1)) {
          s.end(frame(8,Buffer.from([3,234]))); return
        }
        if (buf.length<6+len) return
        const payload=Buffer.from(buf.subarray(6,6+len))
        for(let i=0;i<len;i++) payload[i]^=buf[2+i%4]
        buf=buf.subarray(6+len)
        if(op===8) {s.end(frame(8,payload)); return}
        if(op===9) s.write(frame(10,payload))
      }
    }
    s.on('data',read)
    if(head.length) read(head)
  }
  function close() {
    // 1012 = Service Restart so clients know to reconnect smoothly without error alarm
    const restartClose=frame(8,Buffer.from([0x03,0xf4]))
    for (const s of clients) {
      try {s.end(restartClose)} catch {s.destroy()}
    }
    clients.clear()
  }
  return {broadcast,upgrade,close}
}
