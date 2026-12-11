import fs from 'node:fs'
import os from 'node:os'
import {execFile, execFileSync} from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const root = path.resolve(process.env.HUB_HOME || fileURLToPath(new URL('../', import.meta.url)))
export function findExecutableInPath(names = []) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext)
        try {
          if (fs.statSync(candidate).isFile()) return candidate
        } catch {}
      }
    }
  }
  return ''
}
export function discoverTail() {
  const candidates = [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    findExecutableInPath(['tailscale'])
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const ip = execFileSync(bin, ['ip', '-4'], {encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore']}).trim().split(/\s+/)[0]
      if (ip) return ip
    } catch {}
  }
  return ''
}
export async function discoverTailAsync() {
  const candidates = [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    findExecutableInPath(['tailscale'])
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const {stdout} = await execFileAsync(bin, ['ip', '-4'], {encoding: 'utf8', timeout: 2500})
      const ip = String(stdout || '').trim().split(/\s+/)[0]
      if (ip) return ip
    } catch {}
  }
  return ''
}
export function localTail(ip) {
  if(!ip || !/^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ip)) return null
  return Object.entries(os.networkInterfaces()).some(([name,addrs])=>/^(?:utun\d+|tailscale\d*)$/i.test(name) && addrs.some(x=>x.address===ip)) ? ip : null
}
const defaultMacCodexCli = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
export const cli = fs.existsSync(defaultMacCodexCli)
  ? defaultMacCodexCli
  : (findExecutableInPath(['codex']) || defaultMacCodexCli)
let proxyCache={at:0,env:{}}
/** Reads the macOS system HTTP(S) proxy so CLIs launched by the LaunchAgent use the same egress as the desktop. */
export function systemProxyEnv(override) {
  if(typeof override==='string' && /^https?:\/\/[\w.-]+:\d+$/.test(override)) {
    return {HTTPS_PROXY:override,HTTP_PROXY:override,ALL_PROXY:override,NO_PROXY:'localhost,127.0.0.1,::1'}
  }
  if(Date.now()-proxyCache.at<60000) return proxyCache.env
  let env={}
  try {
    const out=execFileSync('/usr/sbin/scutil',['--proxy'],{encoding:'utf8',timeout:2000,stdio:['ignore','pipe','ignore']})
    const val=key=>out.match(new RegExp('\\b'+key+'\\s*:\\s*(\\S+)'))?.[1]
    if(val('HTTPSEnable')==='1' && val('HTTPSProxy') && /^\d+$/.test(val('HTTPSPort') || '')) {
      const url=`http://${val('HTTPSProxy')}:${val('HTTPSPort')}`
      env={HTTPS_PROXY:url,HTTP_PROXY:url,ALL_PROXY:url,NO_PROXY:'localhost,127.0.0.1,::1'}
    }
  } catch {}
  proxyCache={at:Date.now(),env}
  return env
}
export const now = () => new Date().toISOString()
export function fail(message, status = 400, code) {
  throw Object.assign(new Error(message), {status,code})
}
export function dshBudget(phase1) {
  const token_limit=phase1?.dshTokenLimit ?? 120000
  const max_request_bytes=phase1?.dshMaxRequestBytes ?? 256*1024
  if(!Number.isSafeInteger(token_limit) || token_limit<4096 || token_limit>1000000 ||
     !Number.isSafeInteger(max_request_bytes) || max_request_bytes<16*1024 || max_request_bytes>1024*1024) {
    fail('DSH 免费池预算配置无效')
  }
  return {token_limit,max_request_bytes}
}
export function privateJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) fail('配置文件需要本人所有、权限 0600')
    return JSON.parse(fs.readFileSync(fd, 'utf8'))
  } finally { fs.closeSync(fd) }
}
export function dotTokenFilePath(hubRoot = root) {
  return path.join(hubRoot, 'data', 'dot-auth.json')
}
export function ensureDotToken(hubRoot = root, disallow = []) {
  const dataDir = path.join(hubRoot, 'data')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const dotFile = dotTokenFilePath(hubRoot)
  const forbidden = new Set(disallow.filter(Boolean))
  if (fs.existsSync(dotFile)) {
    try {
      const existing = privateJson(dotFile)?.token
      if (typeof existing === 'string' && existing.length >= 32 && !forbidden.has(existing)) {
        return existing
      }
    } catch {}
  }
  let generated = randomBytes(32).toString('base64url')
  while (forbidden.has(generated)) generated = randomBytes(32).toString('base64url')
  const tmp = dotFile + '.' + randomBytes(8).toString('hex')
  fs.writeFileSync(
    tmp,
    JSON.stringify({ token: generated, agent: 'dot', scope: 'console:*', updated_at: now() }, null, 2) + '\n',
    { mode: 0o600, flag: 'wx' }
  )
  try { fs.renameSync(tmp, dotFile) } finally { try { fs.unlinkSync(tmp) } catch {} }
  return generated
}
export function configure() {
  process.umask(0o077)
  for (const dir of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 })
  const file = path.join(root, 'config.json')
  if (!fs.existsSync(file)) {
    const tmp = path.join(root, '.config-' + randomBytes(8).toString('hex'))
    fs.writeFileSync(tmp, JSON.stringify({token:randomBytes(32).toString('base64url'),port:42861,tailscaleIp:discoverTail()}, null, 2) + '\n', {mode: 0o600, flag: 'wx'})
    try { fs.linkSync(tmp, file) } catch (e) { if (e.code !== 'EEXIST') throw e }
    finally { fs.unlinkSync(tmp) }
  }
  const c = privateJson(file)
  if (typeof c.token !== 'string' || c.token.length < 32 || !Number.isInteger(c.port) || c.port < 1 || c.port > 65535) fail('请检查配置中的 token 和 port')
  dshBudget(c.phase1)
  if(c.identityLabels!==undefined && (!c.identityLabels || typeof c.identityLabels!=='object' || Array.isArray(c.identityLabels))) {
    fail('identityLabels 配置需要 JSON 对象')
  }
  if(c.directProvider!==undefined && (!c.directProvider || typeof c.directProvider!=='object' || Array.isArray(c.directProvider))) {
    fail('directProvider 配置需要 JSON 对象')
  }
  if(c.phase1?.codexRepositories!==undefined && (!Array.isArray(c.phase1.codexRepositories) ||
    c.phase1.codexRepositories.some(p=>typeof p!=='string' || !path.isAbsolute(p)))) fail('Codex 仓库白名单需要本机绝对路径数组')
  const readTokenFile=path.join(root,'data','dashboard-auth.json')
  if(!fs.existsSync(readTokenFile)) {
    const tmp=readTokenFile+'.'+randomBytes(8).toString('hex')
    fs.writeFileSync(tmp,JSON.stringify({token:randomBytes(32).toString('base64url')})+'\n',{mode:0o600,flag:'wx'})
    try {fs.linkSync(tmp,readTokenFile)} catch(e) {if(e.code!=='EEXIST') throw e}
    finally {fs.unlinkSync(tmp)}
  }
  c.readOnlyToken=privateJson(readTokenFile).token
  if(typeof c.readOnlyToken!=='string' || c.readOnlyToken.length<32 || c.readOnlyToken===c.token) fail('看板只读令牌配置无效')
  c.dotToken=ensureDotToken(root,[c.token,c.readOnlyToken])
  if(c.tailscaleIp===undefined) c.tailscaleIp=discoverTail()
  return c
}
