import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {fileURLToPath} from 'node:url'

const ICON_SPECS = {
  remote: {bg1: [99, 102, 241], bg2: [168, 85, 247], fg: [255, 255, 255], shape: 'spark'},
  dsh: {bg1: [14, 165, 233], bg2: [37, 99, 235], fg: [255, 255, 255], shape: 'wave'},
  codex: {bg1: [16, 185, 129], bg2: [5, 150, 105], fg: [255, 255, 255], shape: 'brackets'},
  antigravity: {bg1: [79, 70, 229], bg2: [124, 58, 237], fg: [255, 255, 255], shape: 'orbit'},
  gemini: {bg1: [59, 130, 246], bg2: [139, 92, 246], fg: [255, 255, 255], shape: 'star4'},
  claude: {bg1: [217, 119, 87], bg2: [194, 65, 12], fg: [255, 255, 255], shape: 'rays'},
  grok: {bg1: [24, 24, 27], bg2: [63, 63, 70], fg: [250, 250, 250], shape: 'slash'},
  hunyuan: {bg1: [6, 182, 212], bg2: [59, 130, 246], fg: [255, 255, 255], shape: 'rings'}
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax, pay = py - ay
  const bax = bx - ax, bay = by - ay
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay || 1))
  return Math.hypot(pax - bax * h, pay - bay * h)
}

function emblemDistance(shape, u, v) {
  // Normalized coordinates u, v in [-1, 1]
  if (shape === 'star4') {
    const ax = Math.abs(u), ay = Math.abs(v)
    return Math.pow(ax, 0.65) + Math.pow(ay, 0.65) - 0.56
  }
  if (shape === 'spark') {
    const d1 = Math.pow(Math.abs(u), 0.7) + Math.pow(Math.abs(v), 0.7) - 0.48
    const d2 = Math.hypot(u - 0.36, v + 0.36) - 0.11
    return Math.min(d1, d2)
  }
  if (shape === 'brackets') {
    const left = Math.min(sdSegment(u, v, -0.22, -0.34, -0.52, 0), sdSegment(u, v, -0.52, 0, -0.22, 0.34)) - 0.085
    const right = Math.min(sdSegment(u, v, 0.22, -0.34, 0.52, 0), sdSegment(u, v, 0.52, 0, 0.22, 0.34)) - 0.085
    const mid = sdSegment(u, v, 0.08, -0.4, -0.08, 0.4) - 0.07
    return Math.min(left, right, mid)
  }
  if (shape === 'orbit') {
    const ring = Math.abs(Math.hypot(u, v * 1.25) - 0.48) - 0.075
    const core = Math.hypot(u, v) - 0.18
    const sat = Math.hypot(u - 0.38, v + 0.24) - 0.095
    return Math.min(ring, core, sat)
  }
  if (shape === 'rays') {
    let minD = Math.hypot(u, v) - 0.16
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4
      const d = sdSegment(u, v, Math.cos(a) * 0.22, Math.sin(a) * 0.22, Math.cos(a) * 0.52, Math.sin(a) * 0.52) - 0.065
      if (d < minD) minD = d
    }
    return minD
  }
  if (shape === 'slash') {
    const ring = Math.abs(Math.hypot(u, v) - 0.42) - 0.08
    const slash = sdSegment(u, v, -0.46, 0.42, 0.46, -0.42) - 0.085
    return Math.min(ring, slash)
  }
  if (shape === 'wave') {
    const waveY = Math.sin(u * 4.2) * 0.16
    const w1 = Math.abs(v - waveY + 0.14) - 0.085
    const w2 = Math.abs(v - waveY - 0.18) - 0.075
    const mask = Math.max(Math.abs(u) - 0.54, -1)
    return Math.max(Math.min(w1, w2), mask)
  }
  // rings (hunyuan)
  const r1 = Math.abs(Math.hypot(u + 0.16, v) - 0.32) - 0.075
  const r2 = Math.abs(Math.hypot(u - 0.16, v) - 0.32) - 0.075
  return Math.min(r1, r2)
}

export function renderOssIconPng(spec, size = 128) {
  const stride = size * 4 + 1
  const raw = Buffer.alloc(stride * size)
  const half = (size - 1) / 2
  const radius = size * 0.24
  const boxHalf = size * 0.46 - radius

  for (let y = 0; y < size; y++) {
    const rowOff = y * stride
    raw[rowOff] = 0 // filter type None
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x - half) - boxHalf
      const dy = Math.abs(y - half) - boxHalf
      const sdBox = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius
      const bgAlpha = clamp01(0.5 - sdBox)
      if (bgAlpha <= 0) continue

      const t = clamp01((x * 0.6 + y * 0.8) / (size * 1.4))
      let r = spec.bg1[0] * (1 - t) + spec.bg2[0] * t
      let g = spec.bg1[1] * (1 - t) + spec.bg2[1] * t
      let b = spec.bg1[2] * (1 - t) + spec.bg2[2] * t

      const u = (x - half) / (size * 0.42)
      const v = (y - half) / (size * 0.42)
      const sdEmblem = emblemDistance(spec.shape, u, v) * (size * 0.42)
      const fgAlpha = clamp01(0.5 - sdEmblem)

      r = r * (1 - fgAlpha) + spec.fg[0] * fgAlpha
      g = g * (1 - fgAlpha) + spec.fg[1] * fgAlpha
      b = b * (1 - fgAlpha) + spec.fg[2] * fgAlpha

      const px = rowOff + 1 + x * 4
      raw[px] = Math.round(r)
      raw[px + 1] = Math.round(g)
      raw[px + 2] = Math.round(b)
      raw[px + 3] = Math.round(bgAlpha * 255)
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = zlib.deflateSync(raw, {level: 9})
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

export function writeOssIconsToRepo(targetRepoRoot) {
  const webDir = path.join(targetRepoRoot, 'hub', 'src', 'dashboard', 'icons')
  const androidDir = path.join(targetRepoRoot, 'android', 'app', 'src', 'main', 'res', 'drawable-nodpi')
  fs.mkdirSync(webDir, {recursive: true})
  fs.mkdirSync(androidDir, {recursive: true})
  const generated = []
  for (const [name, spec] of Object.entries(ICON_SPECS)) {
    const png = renderOssIconPng(spec, 128)
    const webFile = path.join(webDir, `${name}.png`)
    const androidFile = path.join(androidDir, `ic_agent_${name}.png`)
    fs.writeFileSync(webFile, png)
    fs.writeFileSync(androidFile, png)
    generated.push({name, bytes: png.length})
  }
  return generated
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd()
  const out = writeOssIconsToRepo(target)
  console.log(JSON.stringify({ok: true, target, icons: out}, null, 2))
}
