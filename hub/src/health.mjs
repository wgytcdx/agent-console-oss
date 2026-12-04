import net from 'node:net'
import fs from 'node:fs/promises'
import {cli, localTail, now} from './config.mjs'
import {agyBinary} from './adapters/agy.mjs'
import {dotAvailable} from './adapters/dot.mjs'

function connect(host, port, timeout = 500) {
  return new Promise(resolve => {
    const s = net.connect({host, port, timeout})
    const done = ok => { s.destroy(); resolve(ok) }
    s.once('connect', () => done(true)).once('timeout', () => done(false)).once('error', () => done(false))
  })
}

export async function health(port, busyAgents, tailIP, {cloudbasePort = 8788, canvasPort = 3000} = {}) {
  const tail = Boolean(localTail(tailIP))
  const dot = dotAvailable()
  const [whale, magpie, codex, agy, tailscale, cloudbase, infinite_canvas] = await Promise.all([
    connect('127.0.0.1', 51585, 450),
    fetch('http://127.0.0.1:3425/v1/models', {signal: AbortSignal.timeout(800), redirect: 'error'})
      .then(async r => { await r.body?.cancel(); return r.ok || r.status === 401 || r.status === 403 })
      .catch(() => false),
    fs.access(cli, fs.constants.X_OK).then(() => true, () => false),
    fs.access(agyBinary, fs.constants.X_OK).then(() => true, () => false),
    tail && connect(tailIP, port, 700),
    connect('127.0.0.1', cloudbasePort, 450),
    connect('127.0.0.1', canvasPort, 350)
  ])
  return {
    ts: now(),
    components: {hub: true, whale, magpie, codex, dot, agy, tailscale, cloudbase, infinite_canvas},
    agents: Object.fromEntries(
      ['alice', 'whale', 'codex', 'dot', 'gemini', 'claude', 'grok', 'cloudbase-image']
        .map(a => [a, busyAgents.includes(a) ? '忙' : '空闲'])
    )
  }
}
