import dns from 'node:dns'
import net from 'node:net'

export function isPrivateOrReservedIpv4(a, b, c = 0, d = 0) {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

export function expandIpv6HexGroups(addr) {
  const raw = String(addr || '').toLowerCase().trim()
  let working = raw
  const v4Tail = working.match(/:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4Tail) {
    const nums = [Number(v4Tail[1]), Number(v4Tail[2]), Number(v4Tail[3]), Number(v4Tail[4])]
    if (nums.some(n => n > 255)) return null
    const hi = ((nums[0] << 8) | nums[1]).toString(16)
    const lo = ((nums[2] << 8) | nums[3]).toString(16)
    working = `${working.slice(0, v4Tail.index)}:${hi}:${lo}`
  }
  const halves = working.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null
  const groups = [...left, ...Array(missing).fill('0'), ...right]
  if (groups.length !== 8) return null
  const parsed = groups.map(g => Number.parseInt(g, 16))
  if (parsed.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null
  return parsed
}

export function isBlockedIpv6(addr, {allowLoopbackForTest = false} = {}) {
  const g = expandIpv6HexGroups(addr)
  if (!g) return true
  const allZeroExceptLast = g.slice(0, 7).every(x => x === 0)
  if (allZeroExceptLast && g[7] === 0) return true
  if (allZeroExceptLast && g[7] === 1) return !allowLoopbackForTest
  const isV4Mapped = g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff
  const isV4Compat = g.slice(0, 6).every(x => x === 0) && (g[6] !== 0 || g[7] > 1)
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  if (isV4Mapped || isV4Compat || isNat64) {
    const a = (g[6] >> 8) & 0xff
    const b = g[6] & 0xff
    const c = (g[7] >> 8) & 0xff
    const d = g[7] & 0xff
    if (a === 127 && allowLoopbackForTest && isV4Mapped) return false
    return isPrivateOrReservedIpv4(a, b, c, d)
  }
  if (g[0] === 0x2002) {
    const a = (g[1] >> 8) & 0xff
    const b = g[1] & 0xff
    const c = (g[2] >> 8) & 0xff
    const d = g[2] & 0xff
    return isPrivateOrReservedIpv4(a, b, c, d)
  }
  if ((g[0] & 0xffc0) === 0xfe80) return true
  if ((g[0] & 0xfe00) === 0xfc00) return true
  if ((g[0] & 0xff00) === 0xff00) return true
  if (g[0] === 0x2001 && g[1] === 0x0000) return true
  return false
}

export function isBlockedPublicHost(hostname, {allowLoopbackForTest = false} = {}) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h.includes('%')) return true
  if (
    h === '169.254.169.254' ||
    h === '169.254.170.2' ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h.endsWith('.internal')
  ) {
    return true
  }
  const isLoopback = h === 'localhost' || h === '127.0.0.1' || h === '::1'
  if (isLoopback) {
    return !allowLoopbackForTest
  }
  if (h === '0.0.0.0' || h === '::' || h.endsWith('.localhost') || h.endsWith('.local')) {
    return true
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    return isPrivateOrReservedIpv4(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4]))
  }
  if (h.includes(':')) {
    return isBlockedIpv6(h, {allowLoopbackForTest})
  }
  return false
}

export async function assertSafePublicUrl(targetUrlStr, {
  allowLoopbackForTest = false,
  verifyDns = true,
  dnsLookup = dns.promises.lookup,
  protocolErrorCode = 'SAFE_NET_PROTOCOL_FORBIDDEN',
  hostErrorCode = 'SAFE_NET_SSRF_BLOCKED',
  dnsErrorCode = 'SAFE_NET_DNS_SSRF_BLOCKED'
} = {}) {
  const parsed = new URL(targetUrlStr)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error(`仅允许 http/https 协议，拒绝: ${parsed.protocol}`), {
      status: 403,
      code: protocolErrorCode
    })
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isBlockedPublicHost(host, {allowLoopbackForTest})) {
    throw Object.assign(
      new Error(`安全边界拦截：重定向或目标指向内网/受限主机 (${host})`),
      {status: 403, code: hostErrorCode}
    )
  }
  if (verifyDns && net.isIP(host) === 0) {
    let records = []
    try {
      records = await dnsLookup(host, {all: true})
    } catch {
      records = []
    }
    for (const rec of records) {
      if (isBlockedPublicHost(rec.address, {allowLoopbackForTest})) {
        throw Object.assign(
          new Error(`安全边界拦截：域名 ${host} 解析到受限内网 IP (${rec.address})`),
          {status: 403, code: dnsErrorCode}
        )
      }
    }
  }
  return parsed
}

export async function safeFetchPublicUrl(initialUrl, {
  fetchImpl = globalThis.fetch,
  method = 'GET',
  headers = {},
  body = null,
  signal,
  maxRedirects = 5,
  allowLoopbackForTest = false,
  verifyDns = fetchImpl === globalThis.fetch,
  dnsLookup = dns.promises.lookup,
  protocolErrorCode = 'SAFE_NET_PROTOCOL_FORBIDDEN',
  hostErrorCode = 'SAFE_NET_SSRF_BLOCKED',
  dnsErrorCode = 'SAFE_NET_DNS_SSRF_BLOCKED',
  redirectOverflowCode = 'SAFE_NET_TOO_MANY_REDIRECTS'
} = {}) {
  let currentUrl = initialUrl
  let currentMethod = method
  let currentBody = body
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafePublicUrl(currentUrl, {
      allowLoopbackForTest,
      verifyDns,
      dnsLookup,
      protocolErrorCode,
      hostErrorCode,
      dnsErrorCode
    })
    const resp = await fetchImpl(currentUrl, {
      method: currentMethod,
      headers,
      body: currentBody,
      redirect: 'manual',
      signal
    })
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers?.get?.('location')
      try { await resp.body?.cancel?.() } catch {}
      if (!location) {
        return {resp, finalUrl: resp.url || currentUrl}
      }
      if (hop === maxRedirects) {
        throw Object.assign(new Error('重定向次数过多，已中止请求'), {status: 502, code: redirectOverflowCode})
      }
      const nextUrl = new URL(location, currentUrl).toString()
      await assertSafePublicUrl(nextUrl, {
        allowLoopbackForTest,
        verifyDns,
        dnsLookup,
        protocolErrorCode,
        hostErrorCode,
        dnsErrorCode
      })
      currentUrl = nextUrl
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET'
        currentBody = null
      }
      continue
    }
    const finalUrl = resp.url || currentUrl
    await assertSafePublicUrl(finalUrl, {
      allowLoopbackForTest,
      verifyDns,
      dnsLookup,
      protocolErrorCode,
      hostErrorCode,
      dnsErrorCode
    })
    return {resp, finalUrl}
  }
  throw Object.assign(new Error('重定向次数过多，已中止请求'), {status: 502, code: redirectOverflowCode})
}

export async function readResponseBoundedBytes(resp, maxBytes, overflowCode = 'SAFE_NET_RESPONSE_TOO_LARGE') {
  const contentLen = Number(resp.headers?.get?.('content-length') || 0)
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    try { await resp.body?.cancel?.() } catch {}
    throw Object.assign(new Error(`响应体超过上限 (${contentLen}B > ${maxBytes}B)`), {status: 413, code: overflowCode})
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const {done, value} = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        total += buf.length
        if (total > maxBytes) {
          try { await reader.cancel() } catch {}
          throw Object.assign(new Error(`响应体超过上限 (${total}B > ${maxBytes}B)`), {status: 413, code: overflowCode})
        }
        chunks.push(buf)
      }
    } finally {
      try { reader.releaseLock?.() } catch {}
    }
    return Buffer.concat(chunks, total)
  }
  const ab = await resp.arrayBuffer()
  const buf = Buffer.from(ab)
  if (buf.length > maxBytes) {
    throw Object.assign(new Error(`响应体超过上限 (${buf.length}B > ${maxBytes}B)`), {status: 413, code: overflowCode})
  }
  return buf
}
