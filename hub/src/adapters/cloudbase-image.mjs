import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import dns from 'node:dns/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID} from 'node:crypto'
import {
  recordAssetCompensation,
  resolveCloudbaseConfig,
  updateExternalAsset
} from '../external-assets.mjs'

export {resolveCloudbaseConfig}

const execFileAsync = promisify(execFile)

export const defaultImageModel = 'hy-image-v3.5-preview'
export const MAX_OUTPUT_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_DOWNLOAD_REDIRECTS = 3
const MAX_REF_BYTES = 10 * 1024 * 1024

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}
const FORMAT_MIME = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp'
}
const FORMAT_EXT = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp'
}

// Official Tencent CloudBase / COS / Hunyuan image storage domains allowed over HTTPS.
export const TRUSTED_IMAGE_HOST_SUFFIXES = [
  'tcb.qcloud.la',
  'myqcloud.com',
  'qcloudimg.com',
  'tencentcos.cn',
  'tencentcloudapi.com',
  'hunyuan.tencent.com'
]

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function cloudbaseImageAvailable(opts = {}) {
  const {localKey} = resolveCloudbaseConfig(opts)
  return Boolean(localKey)
}

function sanitizeSecret(text, secret, clean = String) {
  let out = String(text ?? '')
  if (secret) out = out.replaceAll(secret, '[已隐藏]')
  out = out.replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [已隐藏]')
  return clean(out)
}

export function detectImageFormat(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length < 12) return null

  // PNG: 8-byte signature + IHDR chunk header
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buf.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    return 'png'
  }

  // JPEG: SOI (FF D8) + valid marker prefix (FF xx, not FF 00 / FF FF)
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[3] !== 0x00 && buf[3] !== 0xff) {
    return 'jpeg'
  }

  // WebP: RIFF....WEBP + VP8 /VP8L/VP8X chunk
  if (
    buf.length >= 16 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunkType = buf.subarray(12, 16).toString('ascii')
    if (chunkType === 'VP8 ' || chunkType === 'VP8L' || chunkType === 'VP8X') {
      return 'webp'
    }
  }

  return null
}

const PNG_COLOR_CHANNELS = {
  0: {channels: 1, depths: [1, 2, 4, 8, 16]}, // Grayscale
  2: {channels: 3, depths: [8, 16]},           // Truecolor RGB
  3: {channels: 1, depths: [1, 2, 4, 8]},      // Indexed-color (requires PLTE)
  4: {channels: 2, depths: [8, 16]},           // Grayscale + Alpha
  6: {channels: 4, depths: [8, 16]}            // Truecolor RGBA
}

const ADAM7_PASSES = [
  [0, 8, 0, 8],
  [4, 8, 0, 8],
  [0, 4, 4, 8],
  [2, 4, 0, 4],
  [0, 2, 2, 4],
  [1, 2, 0, 2],
  [0, 1, 1, 2]
]

const MAX_PNG_DECODED_BYTES = 256 * 1024 * 1024

function computePngDecodedLayout(width, height, bitDepth, channels, interlace) {
  const bppBits = channels * bitDepth
  if (interlace === 0) {
    const rowBytes = Math.ceil((width * bppBits) / 8)
    const stride = 1 + rowBytes
    const total = height * stride
    return {total, passes: [{rows: height, stride}]}
  }
  if (interlace === 1) {
    let total = 0
    const passes = []
    for (const [xs, xStep, ys, yStep] of ADAM7_PASSES) {
      const pw = width > xs ? Math.ceil((width - xs) / xStep) : 0
      const ph = height > ys ? Math.ceil((height - ys) / yStep) : 0
      if (pw > 0 && ph > 0) {
        const stride = 1 + Math.ceil((pw * bppBits) / 8)
        total += ph * stride
        passes.push({rows: ph, stride})
      }
    }
    return {total, passes}
  }
  return null
}

export function isValidPngBuffer(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return false
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false

  let offset = 8
  let ihdr = null
  let sawPlte = false
  let sawIdat = false
  let idatEnded = false
  let sawIend = false
  let chunkIndex = 0
  const idatChunks = []

  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset)
    const typeBuf = buf.subarray(offset + 4, offset + 8)
    for (let i = 0; i < 4; i++) {
      const c = typeBuf[i]
      const isAsciiLetter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
      if (!isAsciiLetter) return false
    }
    const type = typeBuf.toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + chunkLen
    const nextOffset = dataEnd + 4
    if (chunkLen > 0x7fffffff || nextOffset > buf.length) return false

    // Verify IEEE 802.3 CRC32 over chunk type + chunk data
    const expectedCrc = buf.readUInt32BE(dataEnd)
    const actualCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0
    if (actualCrc !== expectedCrc) return false

    if (chunkIndex === 0) {
      if (type !== 'IHDR' || chunkLen !== 13) return false
      const width = buf.readUInt32BE(dataStart)
      const height = buf.readUInt32BE(dataStart + 4)
      const bitDepth = buf[dataStart + 8]
      const colorType = buf[dataStart + 9]
      const compression = buf[dataStart + 10]
      const filterMethod = buf[dataStart + 11]
      const interlace = buf[dataStart + 12]
      const spec = PNG_COLOR_CHANNELS[colorType]
      if (
        width === 0 || height === 0 ||
        width > 0x7fffffff || height > 0x7fffffff ||
        !spec || !spec.depths.includes(bitDepth) ||
        compression !== 0 || filterMethod !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return false
      }
      ihdr = {width, height, bitDepth, colorType, channels: spec.channels, interlace}
    } else if (type === 'IHDR') {
      return false
    } else if (type === 'PLTE') {
      if (sawIdat || sawPlte || ihdr.colorType === 0 || ihdr.colorType === 4) return false
      if (chunkLen === 0 || chunkLen % 3 !== 0 || chunkLen > 768) return false
      if (ihdr.colorType === 3 && (chunkLen / 3) > (1 << ihdr.bitDepth)) return false
      sawPlte = true
    } else if (type === 'IDAT') {
      if (idatEnded) return false
      sawIdat = true
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      if (chunkLen !== 0) return false
      sawIend = true
      offset = nextOffset
      break
    } else if (sawIdat) {
      idatEnded = true
    }

    offset = nextOffset
    chunkIndex++
  }

  if (!ihdr || !sawIdat || !sawIend || offset !== buf.length) return false
  if (ihdr.colorType === 3 && !sawPlte) return false

  const layout = computePngDecodedLayout(ihdr.width, ihdr.height, ihdr.bitDepth, ihdr.channels, ihdr.interlace)
  if (!layout || !Number.isSafeInteger(layout.total) || layout.total <= 0 || layout.total > MAX_PNG_DECODED_BYTES) {
    return false
  }

  let inflated
  try {
    const idatData = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks)
    if (!idatData.length) return false
    inflated = zlib.inflateSync(idatData, {maxOutputLength: layout.total})
  } catch {
    return false
  }

  if (!inflated || inflated.length !== layout.total) return false

  let pos = 0
  for (const pass of layout.passes) {
    for (let y = 0; y < pass.rows; y++) {
      const filterByte = inflated[pos]
      if (filterByte > 4) return false
      pos += pass.stride
    }
  }
  return pos === inflated.length
}

function parseIpv4Parts(ip) {
  if (net.isIP(ip) !== 4) return null
  const parts = ip.split('.').map(n => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return parts
}

function parseIpv6Groups(ip) {
  if (typeof ip !== 'string' || !ip) return null
  if (ip.includes('%')) return null // Scoped/link-local zone IDs are never public
  if (net.isIP(ip) !== 6) return null
  const lower = ip.toLowerCase()
  const halves = lower.split('::')
  if (halves.length > 2) return null

  const parseSide = side => {
    if (!side) return []
    const tokens = side.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4Parts(tok)
        if (!v4) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }

  const left = parseSide(halves[0])
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseSide(halves[1])
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

function isPrivateOrReservedIpv4Parts(parts) {
  if (!parts || parts.length !== 4) return true
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true // RFC 6598 CGNAT / Tailscale
  if (a === 169 && b === 254) return true           // Link-local / Cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true  // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true  // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true  // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay anycast
  if (a === 192 && b === 168) return true           // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true  // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true   // TEST-NET-3
  if (a >= 224) return true                         // Multicast / reserved / broadcast
  return false
}

export function isPrivateOrReservedIp(ip) {
  const family = net.isIP(ip)
  if (family === 4) {
    return isPrivateOrReservedIpv4Parts(parseIpv4Parts(ip))
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip)
    if (!g) return true
    const allZero = g.every(v => v === 0)
    if (allZero) return true // ::
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      // ::1 loopback, ::/96 deprecated IPv4-compatible
      return true
    }
    // IPv4-mapped ::ffff:0:0/96 (handles both ::ffff:127.0.0.1 and ::ffff:7f00:1)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateOrReservedIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
    }
    // IPv4-translated ::ffff:0:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateOrReservedIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
    }
    // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateOrReservedIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])
      }
      if (g[2] === 1) return true
    }
    // Discard-only 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true
    // Teredo 2001:0000::/32 & Documentation 2001:db8::/32
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true
    // 6to4 2002::/16 (check embedded IPv4)
    if (g[0] === 0x2002) {
      return isPrivateOrReservedIpv4Parts([g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff])
    }
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true
    // Link-local fe80::/10 & deprecated site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true
    return false
  }
  return true
}

function canonicalizeIp(ip) {
  const family = net.isIP(ip)
  if (family === 4) return ip
  if (family === 6) {
    const g = parseIpv6Groups(ip)
    if (!g) return null
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`
    }
    return g.map(v => v.toString(16).padStart(4, '0')).join(':')
  }
  return null
}

function sameIpAddress(a, b) {
  const ca = canonicalizeIp(String(a || ''))
  const cb = canonicalizeIp(String(b || ''))
  return Boolean(ca && cb && ca === cb)
}

function hostMatchesSuffix(hostname, suffix) {
  const h = hostname.toLowerCase().replace(/\.$/, '')
  const s = suffix.toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!h || !s) return false
  return h === s || h.endsWith('.' + s)
}

function normalizeLookupRecords(rawRecords) {
  const list = Array.isArray(rawRecords) ? rawRecords : (rawRecords ? [rawRecords] : [])
  const out = []
  for (const item of list) {
    const address = typeof item === 'string' ? item.trim() : String(item?.address || '').trim()
    const family = net.isIP(address)
    if (family === 4 || family === 6) {
      out.push({address, family})
    }
  }
  return out
}

export async function resolveTrustedImageTarget(rawUrl, {
  port = 8788,
  allowedHosts = [],
  lookupImpl = null,
  checkDns = true
} = {}) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || ''))
  } catch {
    throw Object.assign(new Error('图片下载链接格式无效'), {code: 'E_UNTRUSTED_URL'})
  }

  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('禁止包含认证凭据的下载链接'), {code: 'E_UNTRUSTED_URL'})
  }

  const protocol = parsed.protocol.toLowerCase()
  const hostname = parsed.hostname.toLowerCase()
  const effectivePort = parsed.port || (protocol === 'https:' ? '443' : protocol === 'http:' ? '80' : '')

  // 1) Configured local CloudBase bridge origin only (exact configured port, pinned to 127.0.0.1)
  if (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    if (effectivePort === String(port)) {
      const pinnedAddress = {address: '127.0.0.1', family: 4}
      return {
        url: parsed.toString(),
        parsed,
        protocol: 'http:',
        hostname,
        port: Number(effectivePort),
        isLocalBridge: true,
        pinnedAddress,
        addresses: [pinnedAddress]
      }
    }
    throw Object.assign(
      new Error(`禁止访问非 CloudBase 桥接端口的本机地址 (${hostname}:${effectivePort})`),
      {code: 'E_UNTRUSTED_URL'}
    )
  }

  // 2) External downloads MUST use HTTPS on default port 443 and match trusted suffixes
  if (protocol !== 'https:') {
    throw Object.assign(new Error(`图片下载仅允许 HTTPS 可信来源或本机 CloudBase 桥 (${protocol})`), {code: 'E_UNTRUSTED_URL'})
  }
  if (effectivePort !== '443') {
    throw Object.assign(new Error(`图片下载禁止非标准端口 (${effectivePort})`), {code: 'E_UNTRUSTED_URL'})
  }
  const bareHost = hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(bareHost) !== 0) {
    throw Object.assign(new Error('图片下载禁止直连 IP 地址'), {code: 'E_UNTRUSTED_URL'})
  }
  if (hostname.endsWith('.')) {
    throw Object.assign(new Error(`图片下载禁止带尾随点的域名 (${hostname})`), {code: 'E_UNTRUSTED_URL'})
  }

  const envExtra = String(process.env.CB_IMAGE_ALLOWED_HOSTS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
  const suffixes = [...TRUSTED_IMAGE_HOST_SUFFIXES, ...envExtra, ...(Array.isArray(allowedHosts) ? allowedHosts : [])]
  const trusted = suffixes.some(suffix => hostMatchesSuffix(hostname, suffix))
  if (!trusted) {
    throw Object.assign(new Error(`图片下载来源不在可信白名单内 (${hostname})`), {code: 'E_UNTRUSTED_URL'})
  }

  let addresses = []
  let pinnedAddress = null
  if (checkDns || lookupImpl) {
    const resolver = lookupImpl || ((host, opts) => dns.lookup(host, opts))
    let rawRecords
    try {
      rawRecords = await resolver(hostname, {all: true, verbatim: true})
    } catch (err) {
      throw Object.assign(
        new Error(`图片下载域名解析失败 (${hostname}: ${err?.code || err?.message || err})`),
        {code: 'E_UNTRUSTED_URL'}
      )
    }
    addresses = normalizeLookupRecords(rawRecords)
    if (!addresses.length || addresses.some(r => isPrivateOrReservedIp(r.address))) {
      throw Object.assign(new Error(`图片下载域名解析到受限内网或保留地址 (${hostname})`), {code: 'E_UNTRUSTED_URL'})
    }
    pinnedAddress = addresses.find(r => r.family === 4) || addresses[0]
  }

  return {
    url: parsed.toString(),
    parsed,
    protocol: 'https:',
    hostname,
    port: 443,
    isLocalBridge: false,
    pinnedAddress,
    addresses
  }
}

export async function validateTrustedImageUrl(rawUrl, {
  port = 8788,
  allowedHosts = [],
  lookupImpl = null,
  checkDns = true
} = {}) {
  const target = await resolveTrustedImageTarget(rawUrl, {port, allowedHosts, lookupImpl, checkDns})
  return target.url
}

export function createPinnedLookup(target) {
  const pinned = target?.pinnedAddress
  if (!pinned || !pinned.address || (pinned.family !== 4 && pinned.family !== 6)) {
    throw Object.assign(new Error('缺少已校验的目标连接 IP 地址'), {code: 'E_UNTRUSTED_URL'})
  }
  const expectedHost = String(target.hostname || '').toLowerCase()
  const isLocalBridge = Boolean(target.isLocalBridge)
  const {address, family} = pinned

  return function pinnedLookup(hostname, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb
    const lookupOpts = typeof opts === 'function' ? {} : (opts || {})
    const requested = String(hostname || '').toLowerCase()
    if (requested !== expectedHost && requested !== address.toLowerCase()) {
      const err = Object.assign(
        new Error(`连接主机与已校验目标不一致 (${hostname} != ${expectedHost})`),
        {code: 'E_UNTRUSTED_URL'}
      )
      queueMicrotask(() => callback(err))
      return
    }
    if (!isLocalBridge && isPrivateOrReservedIp(address)) {
      const err = Object.assign(
        new Error(`拒绝连接受限内网地址 (${address})`),
        {code: 'E_UNTRUSTED_URL'}
      )
      queueMicrotask(() => callback(err))
      return
    }
    if (lookupOpts.all) {
      queueMicrotask(() => callback(null, [{address, family}]))
    } else {
      queueMicrotask(() => callback(null, address, family))
    }
  }
}

function createPinnedAgent(target, pinnedLookup, {tlsOptions = null, connectImpl = null} = {}) {
  const {address, family} = target.pinnedAddress
  const isHttps = target.protocol === 'https:'
  const AgentCtor = isHttps ? https.Agent : http.Agent
  const agent = new AgentCtor({
    keepAlive: false,
    maxSockets: 1,
    ...(isHttps ? {maxCachedSessions: 0} : {})
  })
  agent.createConnection = (opts, oncreate) => {
    if (!target.isLocalBridge && isPrivateOrReservedIp(address)) {
      throw Object.assign(new Error(`拒绝连接受限内网地址 (${address})`), {code: 'E_UNTRUSTED_URL'})
    }
    if (typeof connectImpl === 'function') {
      return connectImpl({target, opts, address, family, pinnedLookup}, oncreate)
    }
    if (isHttps) {
      // Connect directly to validated IP literal while preserving original hostname for TLS SNI & cert verification.
      const safeTlsExtras = tlsOptions && typeof tlsOptions === 'object' ? tlsOptions : {}
      return tls.connect({
        ...safeTlsExtras,
        host: address,
        port: target.port,
        family,
        autoSelectFamily: false,
        lookup: pinnedLookup,
        servername: target.hostname,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(target.hostname, cert)
      })
    }
    return net.connect({
      host: address,
      port: target.port,
      family,
      autoSelectFamily: false,
      lookup: pinnedLookup
    })
  }
  return agent
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined
  const lower = name.toLowerCase()
  if (Object.hasOwn(headers, lower)) return headers[lower]
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

function requestPinnedTarget(target, {
  signal = null,
  timeoutMs = 30000,
  maxBytes = MAX_OUTPUT_IMAGE_BYTES,
  requestImpl = null,
  connectImpl = null,
  tlsOptions = null
} = {}) {
  if (!target?.pinnedAddress?.address) {
    return Promise.reject(Object.assign(new Error('目标未绑定已校验 IP 地址'), {code: 'E_UNTRUSTED_URL'}))
  }

  const isHttps = target.protocol === 'https:'
  const pinnedLookup = createPinnedLookup(target)
  const agent = createPinnedAgent(target, pinnedLookup, {tlsOptions, connectImpl})
  const hopSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeoutMs))])
    : AbortSignal.timeout(Math.max(1, timeoutMs))

  const reqOptions = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port,
    path: `${target.parsed.pathname}${target.parsed.search}`,
    method: 'GET',
    agent,
    lookup: pinnedLookup,
    autoSelectFamily: false,
    family: target.pinnedAddress.family,
    headers: {
      Host: target.parsed.host,
      'User-Agent': 'agent-console-hub/cloudbase-image',
      Accept: 'image/png,image/jpeg,image/webp,*/*;q=0.8'
    },
    signal: hopSignal,
    ...(isHttps
      ? {
          servername: target.hostname,
          rejectUnauthorized: true,
          checkServerIdentity: (_host, cert) => tls.checkServerIdentity(target.hostname, cert)
        }
      : {})
  }

  const transport = typeof requestImpl === 'function'
    ? requestImpl
    : (isHttps ? https.request : http.request)

  return new Promise((resolve, reject) => {
    let settled = false
    let req = null

    const cleanup = () => {
      try {
        agent.destroy()
      } catch {}
    }

    const fail = err => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const finish = result => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    try {
      req = transport(reqOptions, undefined)
    } catch (err) {
      fail(err)
      return
    }

    if (!req || typeof req.on !== 'function' || typeof req.end !== 'function') {
      fail(Object.assign(new Error('图片下载请求传输器无效'), {code: 'E_DOWNLOAD_TRANSPORT'}))
      return
    }

    // Defense-in-depth: verify actual peer IP on real sockets matches the validated pinned address
    if (!requestImpl && !connectImpl) {
      req.on('socket', socket => {
        const verifyPeer = () => {
          const peerIp = socket?.remoteAddress
          if (peerIp && !sameIpAddress(peerIp, target.pinnedAddress.address)) {
            const err = Object.assign(
              new Error(`实际连接地址 (${peerIp}) 与已校验地址 (${target.pinnedAddress.address}) 不一致`),
              {code: 'E_UNTRUSTED_URL'}
            )
            fail(err)
            try { socket.destroy(err) } catch {}
            try { req.destroy(err) } catch {}
          }
        }
        if (socket.remoteAddress) verifyPeer()
        socket.once('connect', verifyPeer)
        if (isHttps) socket.once('secureConnect', verifyPeer)
      })
    }

    req.on('error', err => {
      if (signal?.aborted) {
        fail(Object.assign(new Error('图片下载已中止'), {code: 'E_DOWNLOAD_ABORTED'}))
        return
      }
      if (hopSignal.aborted) {
        fail(Object.assign(new Error('图片下载超时'), {code: 'E_DOWNLOAD_TIMEOUT'}))
        return
      }
      fail(err)
    })

    req.on('response', res => {
      const status = Number(res.statusCode || 0)
      const headers = res.headers || {}

      res.on('error', err => fail(err))

      if (status >= 300 && status < 400) {
        finish({status, headers, contentType: '', bytes: Buffer.alloc(0)})
        try { res.destroy() } catch {}
        try { req.destroy() } catch {}
        return
      }

      if (status < 200 || status >= 300) {
        fail(Object.assign(new Error(`图片下载失败 (HTTP ${status})`), {code: 'E_DOWNLOAD_HTTP'}))
        try { res.destroy() } catch {}
        try { req.destroy() } catch {}
        return
      }

      const rawCt = getHeader(headers, 'content-type')
      const contentType = String(Array.isArray(rawCt) ? rawCt[0] : (rawCt || '')).split(';')[0].trim().toLowerCase()
      if (contentType && !['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/octet-stream'].includes(contentType)) {
        fail(Object.assign(new Error(`图片下载响应类型非图片 (${contentType})`), {code: 'E_INVALID_IMAGE'}))
        try { res.destroy() } catch {}
        try { req.destroy() } catch {}
        return
      }

      const rawLen = getHeader(headers, 'content-length')
      if (rawLen !== null && rawLen !== undefined && rawLen !== '') {
        const parsedLen = Number(Array.isArray(rawLen) ? rawLen[0] : rawLen)
        if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
          fail(Object.assign(
            new Error(`图片响应大小 (${parsedLen} bytes) 超过上限 (${maxBytes} bytes)`),
            {code: 'E_IMAGE_TOO_LARGE'}
          ))
          try { res.destroy() } catch {}
          try { req.destroy() } catch {}
          return
        }
      }

      const chunks = []
      let total = 0

      res.on('data', chunk => {
        if (settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxBytes) {
          const err = Object.assign(
            new Error(`图片下载流大小超过上限 (${maxBytes} bytes)`),
            {code: 'E_IMAGE_TOO_LARGE'}
          )
          fail(err)
          try { res.destroy() } catch {}
          try { req.destroy() } catch {}
          return
        }
        chunks.push(buf)
      })

      res.on('aborted', () => {
        fail(Object.assign(new Error('图片下载连接意外中断'), {code: 'E_DOWNLOAD_ABORTED'}))
      })

      res.on('close', () => {
        if (!settled && res.complete === false) {
          fail(Object.assign(new Error('图片下载连接提前关闭'), {code: 'E_DOWNLOAD_ABORTED'}))
        }
      })

      res.on('end', () => {
        if (settled) return
        if (res.complete === false) {
          fail(Object.assign(new Error('图片下载响应不完整'), {code: 'E_DOWNLOAD_ABORTED'}))
          return
        }
        finish({
          status,
          headers,
          contentType,
          bytes: Buffer.concat(chunks, total)
        })
      })
    })

    req.end()
  })
}

export async function downloadTrustedImage(sourceUrl, {
  port = 8788,
  signal = null,
  timeoutMs = 30000,
  maxBytes = MAX_OUTPUT_IMAGE_BYTES,
  maxRedirects = MAX_DOWNLOAD_REDIRECTS,
  allowedHosts = [],
  lookupImpl = null,
  requestImpl = null,
  connectImpl = null,
  tlsOptions = null
} = {}) {
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || 30000)
  let target = await resolveTrustedImageTarget(sourceUrl, {port, allowedHosts, lookupImpl, checkDns: true})
  const hopLimit = Math.max(0, Number.isInteger(maxRedirects) ? maxRedirects : MAX_DOWNLOAD_REDIRECTS)

  for (let hop = 0; hop <= hopLimit; hop++) {
    if (signal?.aborted) {
      throw Object.assign(new Error('图片下载已中止'), {code: 'E_DOWNLOAD_ABORTED'})
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw Object.assign(new Error('图片下载超时'), {code: 'E_DOWNLOAD_TIMEOUT'})
    }

    const res = await requestPinnedTarget(target, {
      signal,
      timeoutMs: remainingMs,
      maxBytes,
      requestImpl,
      connectImpl,
      tlsOptions
    })

    if (res.status >= 300 && res.status < 400) {
      if (hopLimit === 0) {
        throw Object.assign(new Error(`图片下载禁止重定向 (HTTP ${res.status})`), {code: 'E_REDIRECT_BLOCKED'})
      }
      if (hop >= hopLimit) {
        throw Object.assign(new Error(`图片下载重定向次数超过上限 (${hopLimit})`), {code: 'E_REDIRECT_LIMIT'})
      }
      const rawLoc = getHeader(res.headers, 'location')
      const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc
      if (!location) {
        throw Object.assign(new Error(`图片下载重定向缺少 Location 头 (HTTP ${res.status})`), {code: 'E_REDIRECT_INVALID'})
      }
      let nextUrl
      try {
        nextUrl = new URL(location, target.url).toString()
      } catch {
        throw Object.assign(new Error('图片下载重定向目标链接无效'), {code: 'E_REDIRECT_INVALID'})
      }
      // Re-validate and freshly resolve DNS on every redirect hop; bind next connection strictly to the new validated IP
      target = await resolveTrustedImageTarget(nextUrl, {port, allowedHosts, lookupImpl, checkDns: true})
      continue
    }

    return {
      bytes: res.bytes,
      contentType: res.contentType,
      finalUrl: target.url,
      pinnedAddress: target.pinnedAddress.address
    }
  }

  throw Object.assign(new Error('图片下载重定向终止异常'), {code: 'E_REDIRECT_LIMIT'})
}

function decodeBase64Image(rawB64Input, maxBytes = MAX_OUTPUT_IMAGE_BYTES) {
  const trimmed = String(rawB64Input || '').trim()
  if (!trimmed) throw Object.assign(new Error('空的 base64 图片数据'), {code: 'E_INVALID_IMAGE'})

  let payload = trimmed
  if (trimmed.toLowerCase().startsWith('data:')) {
    const m = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/is)
    if (!m) {
      throw Object.assign(new Error('base64 data URL 非支持的 PNG/JPG/WebP 图片类型'), {code: 'E_INVALID_IMAGE'})
    }
    payload = m[2]
  }

  const compact = payload.replace(/\s+/g, '')
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw Object.assign(new Error('base64 图片编码格式无效'), {code: 'E_INVALID_IMAGE'})
  }

  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const estimatedBytes = Math.floor((compact.length * 3) / 4) - padding
  if (estimatedBytes <= 0) {
    throw Object.assign(new Error('base64 图片解码结果为空'), {code: 'E_INVALID_IMAGE'})
  }
  if (estimatedBytes > maxBytes) {
    throw Object.assign(
      new Error(`base64 图片解码大小 (${estimatedBytes} bytes) 超过上限 (${maxBytes} bytes)`),
      {code: 'E_IMAGE_TOO_LARGE'}
    )
  }

  const bytes = Buffer.from(compact, 'base64')
  if (!bytes.length || bytes.length > maxBytes) {
    throw Object.assign(new Error('base64 图片大小无效'), {code: 'E_IMAGE_TOO_LARGE'})
  }
  return bytes
}

export async function transcodeToPng(rawBytes, format, {
  signal = null,
  timeoutMs = 30000,
  maxBytes = MAX_OUTPUT_IMAGE_BYTES
} = {}) {
  const detected = format || detectImageFormat(rawBytes)
  if (!detected || !Object.hasOwn(FORMAT_EXT, detected)) {
    throw Object.assign(new Error('输入文件签名不是有效的 PNG/JPEG/WebP 图片'), {code: 'E_INVALID_IMAGE'})
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-img-png-'))
  try {
    fs.chmodSync(tmpDir, 0o700)
    const inFile = path.join(tmpDir, `in${FORMAT_EXT[detected]}`)
    const outFile = path.join(tmpDir, 'out.png')
    fs.writeFileSync(inFile, rawBytes, {mode: 0o600})

    let pngBytes = null
    const errs = []

    // Primary on macOS: built-in /usr/bin/sips (supports PNG, JPEG, WebP -> PNG)
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
      try {
        await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', inFile, '--out', outFile], {
          timeout: timeoutMs,
          signal: signal || undefined,
          maxBuffer: 2 * 1024 * 1024
        })
        if (fs.existsSync(outFile)) {
          const stat = fs.statSync(outFile)
          if (stat.size > maxBytes) {
            throw Object.assign(new Error(`转码后 PNG 超过字节上限 (${maxBytes} bytes)`), {code: 'E_IMAGE_TOO_LARGE'})
          }
          pngBytes = fs.readFileSync(outFile)
        }
      } catch (e) {
        if (e?.code === 'E_IMAGE_TOO_LARGE') throw e
        errs.push(`sips: ${e?.message || e}`)
      }
    }

    // Fallback: ffmpeg (cross-platform PNG/JPEG/WebP decoder -> PNG)
    if (!pngBytes) {
      try {
        const {stdout} = await execFileAsync(
          'ffmpeg',
          ['-v', 'error', '-i', inFile, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'],
          {
            timeout: timeoutMs,
            signal: signal || undefined,
            encoding: 'buffer',
            maxBuffer: maxBytes + 64 * 1024
          }
        )
        pngBytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
      } catch (e) {
        errs.push(`ffmpeg: ${e?.message || e}`)
      }
    }

    if (!pngBytes || !pngBytes.length) {
      throw Object.assign(new Error(`图片转码 PNG 失败（${errs.join('; ') || '解码器不可用'}）`), {code: 'E_TRANSCODE_FAILED'})
    }
    if (pngBytes.length > maxBytes) {
      throw Object.assign(
        new Error(`转码后 PNG 大小 (${pngBytes.length} bytes) 超过上限 (${maxBytes} bytes)`),
        {code: 'E_IMAGE_TOO_LARGE'}
      )
    }
    if (!isValidPngBuffer(pngBytes)) {
      throw Object.assign(new Error('转码产物未通过 PNG 文件签名与结构校验'), {code: 'E_INVALID_PNG'})
    }
    return pngBytes
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true})
  }
}

function readReferenceImage(workspace, spec, log = () => {}) {
  const inputsDir = path.join(workspace, 'inputs')
  if (!fs.existsSync(inputsDir)) return null
  let realInputs
  try {
    realInputs = fs.realpathSync(inputsDir)
  } catch {
    return null
  }

  const candidates = []
  if (typeof spec?.reference_image === 'string' && spec.reference_image.trim()) {
    const raw = spec.reference_image.trim().replace(/^inputs\//, '')
    candidates.push(raw)
  }
  if (Array.isArray(spec?.reference_images)) {
    for (const item of spec.reference_images) {
      if (typeof item === 'string' && item.trim()) {
        const raw = item.trim().replace(/^inputs\//, '')
        if (!candidates.includes(raw)) candidates.push(raw)
      }
    }
  }
  if (!candidates.length) {
    try {
      for (const entry of fs.readdirSync(realInputs, {withFileTypes: true})) {
        if (!entry.isFile()) continue
        const ext = path.extname(entry.name).toLowerCase()
        if (Object.hasOwn(IMAGE_EXT_MIME, ext)) candidates.push(entry.name)
      }
      candidates.sort()
    } catch {}
  }

  for (const name of candidates.slice(0, 9)) {
    if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) continue
    const ext = path.extname(name).toLowerCase()
    if (!Object.hasOwn(IMAGE_EXT_MIME, ext)) continue
    const resolved = path.resolve(realInputs, name)
    if (!resolved.startsWith(realInputs + path.sep)) continue
    let fd
    try {
      if (fs.realpathSync(resolved) !== resolved) continue
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1) continue
      if (stat.size <= 0) continue
      if (stat.size > MAX_REF_BYTES) {
        log(`参考图 ${name} 超过 10MB 上限，已跳过`)
        continue
      }
      const buf = fs.readFileSync(fd)
      const detected = detectImageFormat(buf)
      if (!detected) {
        log(`参考图 ${name} 文件签名无效，已跳过`)
        continue
      }
      const mime = FORMAT_MIME[detected]
      return {
        relPath: `inputs/${name}`,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`
      }
    } catch {
      continue
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
  return null
}

function clampCount(raw) {
  if (raw === undefined || raw === null || raw === '') return 4
  const n = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(n)) return 4
  return Math.max(1, Math.min(20, n))
}

export async function cloudbaseImageRun({
  task,
  workspace,
  signal,
  log = () => {},
  clean = String,
  db = null,
  fetchImpl = fetch,
  config = null,
  timeoutMs = 60000,
  maxImageBytes = MAX_OUTPUT_IMAGE_BYTES,
  maxRedirects = MAX_DOWNLOAD_REDIRECTS,
  allowedDownloadHosts = [],
  lookupImpl = null,
  downloadRequestImpl = null,
  downloadConnectImpl = null,
  downloadTlsOptions = null,
  transcodeImpl = null,
  updateAssetImpl = null
}) {
  const cfg = config || resolveCloudbaseConfig()
  const port = cfg.port || 8788
  const localKey = cfg.localKey || ''
  if (!localKey) {
    return {
      ok: false,
      error: true,
      code: 'E_NO_KEY',
      files: [],
      used: 0,
      detail: '未配置 CloudBase 本机桥密钥 (CB_LOCAL_KEY)'
    }
  }

  const spec = task?.spec && typeof task.spec === 'object' && !Array.isArray(task.spec) ? task.spec : {}
  const count = clampCount(spec.count)
  const model = typeof spec.model === 'string' && spec.model.trim() ? spec.model.trim() : defaultImageModel
  const size = typeof spec.size === 'string' && spec.size.trim() ? spec.size.trim() : null
  const prompt = (typeof task?.description === 'string' && task.description.trim()) ||
    (typeof task?.title === 'string' && task.title.trim()) || ''

  if (!prompt) {
    return {ok: false, error: true, files: [], used: 0, detail: '生图提示词不能为空'}
  }

  const ref = readReferenceImage(workspace, spec, log)
  const outputsDir = path.join(workspace, 'outputs')
  fs.mkdirSync(outputsDir, {recursive: true, mode: 0o700})

  const endpoint = `http://127.0.0.1:${port}/v1/images/generations`
  const savedFiles = []
  const errors = []

  const makeSignal = ms => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))
  const runTranscode = transcodeImpl || transcodeToPng

  for (let attempt = 0; attempt < count && savedFiles.length < count; attempt++) {
    if (signal?.aborted) {
      errors.push('任务已中止')
      break
    }
    const payload = {
      model,
      prompt,
      ...(size ? {size} : {}),
      ...(ref ? {image: ref.dataUrl} : {})
    }
    try {
      log(`CloudBase 批生图：请求第 ${savedFiles.length + 1}/${count} 张（模型 ${model}）`)
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${localKey}`
        },
        body: JSON.stringify(payload),
        signal: makeSignal(timeoutMs),
        redirect: 'error'
      })
      if (!res.ok) {
        const errText = await res.text().catch(() => '')
        const safeErr = sanitizeSecret(errText, localKey, clean).slice(0, 400)
        errors.push(`第 ${attempt + 1} 次请求失败 (HTTP ${res.status}${safeErr ? ': ' + safeErr : ''})`)
        continue
      }
      const data = await res.json().catch(() => null)
      const items = Array.isArray(data?.data) ? data.data : []
      if (!items.length) {
        errors.push(`第 ${attempt + 1} 次响应未包含图片数据`)
        continue
      }
      for (const item of items) {
        if (savedFiles.length >= count) break
        let rawBytes = null
        try {
          if (typeof item?.b64_json === 'string' && item.b64_json.trim()) {
            rawBytes = decodeBase64Image(item.b64_json, maxImageBytes)
          } else if (typeof item?.url === 'string' && item.url.trim()) {
            const dl = await downloadTrustedImage(item.url.trim(), {
              port,
              signal,
              timeoutMs: 30000,
              maxBytes: maxImageBytes,
              maxRedirects,
              allowedHosts: allowedDownloadHosts,
              lookupImpl,
              requestImpl: downloadRequestImpl,
              connectImpl: downloadConnectImpl,
              tlsOptions: downloadTlsOptions
            })
            rawBytes = dl.bytes
          } else {
            errors.push(`第 ${attempt + 1} 次响应项缺少 b64_json 或 url`)
            continue
          }

          const format = detectImageFormat(rawBytes)
          if (!format) {
            errors.push(`第 ${attempt + 1} 次返回非有效图片内容（文件签名校验未通过）`)
            continue
          }

          const pngBytes = await runTranscode(rawBytes, format, {
            signal,
            timeoutMs: 30000,
            maxBytes: maxImageBytes
          })
          if (!pngBytes || !isValidPngBuffer(pngBytes)) {
            errors.push(`第 ${attempt + 1} 次图片转码 PNG 校验未通过`)
            continue
          }

          const idx = String(savedFiles.length + 1).padStart(2, '0')
          const fileName = `gen-${idx}.png`
          const relPath = `outputs/${fileName}`
          const dest = path.join(outputsDir, fileName)
          fs.writeFileSync(dest, pngBytes, {
            mode: 0o600,
            flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
          })
          savedFiles.push(relPath)
        } catch (itemErr) {
          errors.push(`第 ${attempt + 1} 次图片校验/下载失败: ${sanitizeSecret(itemErr?.message || itemErr, localKey, clean).slice(0, 300)}`)
        }
      }
    } catch (err) {
      errors.push(`第 ${attempt + 1} 次请求异常: ${sanitizeSecret(err?.message || err, localKey, clean).slice(0, 300)}`)
    }
  }

  let ledgerError = null
  let compensation = null
  if (savedFiles.length > 0) {
    try {
      if (!db && !updateAssetImpl) {
        throw new Error('缺少外部资产台账数据库连接，无法扣减 cloudbase-hy-image')
      }
      const deduct = updateAssetImpl || updateExternalAsset
      deduct(db, 'cloudbase-hy-image', {delta_used: savedFiles.length})
    } catch (err) {
      ledgerError = sanitizeSecret(err?.message || err, localKey, clean).slice(0, 400)
      const compDraft = {
        id: randomUUID(),
        asset_id: 'cloudbase-hy-image',
        task_id: task?.id || null,
        run_id: task?.run_id || null,
        delta_used: savedFiles.length,
        status: 'pending',
        error_message: ledgerError,
        note: `任务 #${String(task?.id || 'unknown').slice(0, 8)} 生成 ${savedFiles.length} 张 PNG 但台账扣减失败`,
        created_at: new Date().toISOString()
      }
      if (db) {
        try {
          compensation = recordAssetCompensation(db, compDraft)
        } catch {
          compensation = compDraft
        }
      } else {
        compensation = compDraft
      }
      try {
        fs.writeFileSync(
          path.join(workspace, 'LEDGER_COMPENSATION.json'),
          JSON.stringify({...compensation, files: savedFiles}, null, 2) + '\n',
          {
            mode: 0o600,
            flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
          }
        )
      } catch {}
      log(`【台账告警】已落盘 ${savedFiles.length} 张 PNG，但 cloudbase-hy-image 扣减失败：${ledgerError}（待补偿单号 ${compensation.id}）`)
    }
  }

  const replyLines = [
    '# CloudBase 混元批生图交付结果',
    '',
    `- **模型**：\`${model}\``,
    `- **目标张数**：${count} 张`,
    `- **实际生成**：${savedFiles.length} 张（统一转码为 PNG 并通过签名校验）`,
    `- **台账扣减**：${savedFiles.length === 0 ? '未扣减（无有效图片落盘）' : ledgerError ? `失败（待补偿 ${savedFiles.length} 张，补偿单号 \`${compensation.id}\`）` : `已扣减 ${savedFiles.length} 张`}`,
    ...(size ? [`- **尺寸**：\`${size}\``] : []),
    ...(ref ? [`- **参考图**：\`${ref.relPath}\``] : []),
    '',
    '## 生成提示词',
    '',
    sanitizeSecret(prompt, localKey, clean),
    '',
    '## 输出图片文件',
    '',
    ...(savedFiles.length
      ? savedFiles.map((f, idx) => `${idx + 1}. \`${f}\``)
      : ['- 本次未成功生成有效 PNG 图片']),
    ...(ledgerError
      ? [
          '',
          '## 台账扣减告警与待补偿信息',
          '',
          `- **告警原因**：${ledgerError}`,
          `- **待补偿资产**：\`cloudbase-hy-image\``,
          `- **待补偿用量**：+${savedFiles.length} 张`,
          `- **补偿单号**：\`${compensation.id}\``,
          `- **补偿记录文件**：\`LEDGER_COMPENSATION.json\``,
          '- **补偿接口**：`POST /api/assets/compensate`（传入 `{"id": "' + compensation.id + '"}` 或 `{"task_id": "' + String(task?.id || '') + '"}`）'
        ]
      : []),
    ...(errors.length
      ? ['', '## 过程诊断', '', ...errors.map(e => `- ${sanitizeSecret(e, localKey, clean)}`)]
      : [])
  ]

  fs.writeFileSync(path.join(workspace, 'REPLY.md'), replyLines.join('\n') + '\n', {
    mode: 0o600,
    flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
  })

  if (!savedFiles.length) {
    const reason = errors[0] || '未能生成有效图片'
    return {
      ok: false,
      error: true,
      files: [],
      used: 0,
      billed: false,
      detail: sanitizeSecret(`CloudBase 批生图失败：${reason}`, localKey, clean)
    }
  }

  if (ledgerError) {
    return {
      ok: false,
      error: true,
      code: 'E_LEDGER_DEDUCT_FAILED',
      files: savedFiles,
      used: 0,
      unbilled_count: savedFiles.length,
      billed: false,
      ledger_error: ledgerError,
      compensation,
      detail: sanitizeSecret(
        `CloudBase 批生图已落盘 ${savedFiles.length}/${count} 张，但台账扣减失败（${ledgerError}），已登记待补偿单 ${compensation.id}`,
        localKey,
        clean
      )
    }
  }

  return {
    ok: true,
    files: savedFiles,
    used: savedFiles.length,
    billed: true,
    detail: `CloudBase 批生图已完成（生成 ${savedFiles.length}/${count} 张，模型 ${model}）`
  }
}

export const dispatch = cloudbaseImageRun
