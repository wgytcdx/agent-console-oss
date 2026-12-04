import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {
  detectImageFormat,
  downloadTrustedImage,
  isValidPngBuffer,
  MAX_DOWNLOAD_REDIRECTS,
  MAX_OUTPUT_IMAGE_BYTES,
  transcodeToPng
} from './cloudbase-image.mjs'
import {recordAssetCompensation, updateExternalAsset} from '../external-assets.mjs'

const DEFAULT_MAGPIE_DIR = path.join(os.homedir(), '.config', 'magpie')
const DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com'
const ALIYUN_IMAGE_HOSTS = ['aliyuncs.com', 'alicdn.com']
const IMAGE_EXT_SET = new Set(['.png', '.jpg', '.jpeg', '.webp'])

function sanitizeSecret(text, secret, clean = String) {
  let out = String(text ?? '')
  if (secret) out = out.replaceAll(secret, '[已隐藏]')
  out = out.replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [已隐藏]')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[已隐藏]')
  return clean(out)
}

export function normalizeBailianImageModel(rawModel, assetId = '') {
  const m = String(rawModel || '').trim()
  if (m === 'qwen-image-2.1') return 'qwen-image-2.1-pro'
  if (m) return m
  if (assetId === 'bailian-qwen-image-21') return 'qwen-image-2.1-pro'
  return 'qwen-mt-image-2.0'
}

export function resolveBailianConfig({magpieDir = DEFAULT_MAGPIE_DIR, env = process.env} = {}) {
  const envKey = String(env?.DASHSCOPE_API_KEY || env?.BAILIAN_API_KEY || '').trim()
  if (envKey) return {apiKey: envKey, baseUrl: DASHSCOPE_BASE, providerId: 'qwen-cn'}
  try {
    const file = path.join(magpieDir, 'providers.json')
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : (parsed?.providers || [])
      const qwen = list.find(p => (p?.id === 'qwen-cn' || p?.id === 'bailian' || p?.preset === 'qwen-cn') && typeof p?.key === 'string' && p.key.trim())
      if (qwen) {
        return {apiKey: qwen.key.trim(), baseUrl: DASHSCOPE_BASE, providerId: qwen.id || 'qwen-cn'}
      }
    }
  } catch {}
  return {apiKey: '', baseUrl: DASHSCOPE_BASE, providerId: 'qwen-cn'}
}

export function bailianImageAvailable(opts = {}) {
  return Boolean(resolveBailianConfig(opts).apiKey)
}

export async function probeBailianSession({
  model = 'qwen-mt-image-2.0',
  config = null,
  magpieDir = DEFAULT_MAGPIE_DIR,
  fetchImpl = fetch,
  signal = null
} = {}) {
  const cfg = config || resolveBailianConfig({magpieDir})
  if (!cfg.apiKey) return {ok: false, status: 401, detail: '未找到百炼 (qwen-cn / DashScope) API 密钥'}
  const normModel = normalizeBailianImageModel(model)
  const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000)
  try {
    const url = `${cfg.baseUrl}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(normModel)}`
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {Authorization: `Bearer ${cfg.apiKey}`, Accept: 'application/json'},
      signal: reqSignal
    })
    if (res.ok) return {ok: true, status: res.status, detail: `百炼 (${normModel}) 会话与上传凭证验证通过`}
    const body = await res.text().catch(() => '')
    return {
      ok: false,
      status: res.status,
      detail: sanitizeSecret(`HTTP ${res.status} ${body.slice(0, 180)}`, cfg.apiKey)
    }
  } catch (err) {
    return {ok: false, status: 0, detail: sanitizeSecret(err?.message || '百炼探活连接异常', cfg.apiKey)}
  }
}

// Crisp 5x7 pixel font for auto-generated English source poster when user triggers qwen-mt-image-2.0 without uploading a file
const FONT_5X7 = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000']
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcIn = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(zlib.crc32(crcIn) >>> 0, 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

export function buildSampleTranslationPosterPng() {
  const width = 640
  const height = 400
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x++) {
      const idx = y * stride + 1 + x * 3
      const inCard = x >= 32 && x < width - 32 && y >= 32 && y < height - 32
      if (inCard) {
        raw[idx] = 248
        raw[idx + 1] = 250
        raw[idx + 2] = 252
      } else {
        raw[idx] = 22
        raw[idx + 1] = 30
        raw[idx + 2] = 46
      }
    }
  }
  const drawText = (text, startX, startY, scale, r, g, b) => {
    let cursorX = startX
    for (const ch of text.toUpperCase()) {
      const glyph = FONT_5X7[ch] || FONT_5X7[' ']
      for (let gy = 0; gy < 7; gy++) {
        for (let gx = 0; gx < 5; gx++) {
          if (glyph[gy][gx] !== '1') continue
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              const px = cursorX + gx * scale + sx
              const py = startY + gy * scale + sy
              if (px >= 0 && px < width && py >= 0 && py < height) {
                const pIdx = py * stride + 1 + px * 3
                raw[pIdx] = r
                raw[pIdx + 1] = g
                raw[pIdx + 2] = b
              }
            }
          }
        }
      }
      cursorX += 6 * scale
    }
  }
  drawText('SMART STUDIO 2026', 68, 86, 5, 15, 23, 42)
  drawText('MODERN LIFESTYLE COLLECTION', 68, 178, 3, 51, 65, 85)
  drawText('LIMITED EDITION DESIGN', 68, 248, 3, 79, 70, 229)

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const compressed = zlib.deflateSync(raw)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function readWorkspaceReferenceImages(workspace, spec) {
  const inputsDir = path.join(workspace, 'inputs')
  if (!fs.existsSync(inputsDir)) return []
  let realInputs
  try { realInputs = fs.realpathSync(inputsDir) } catch { return [] }
  const names = []
  if (typeof spec?.reference_image === 'string' && spec.reference_image.trim()) {
    names.push(spec.reference_image.trim().replace(/^inputs\//, ''))
  }
  if (Array.isArray(spec?.reference_images)) {
    for (const r of spec.reference_images) {
      const cleanName = String(r || '').trim().replace(/^inputs\//, '')
      if (cleanName && !names.includes(cleanName)) names.push(cleanName)
    }
  }
  if (!names.length) {
    try {
      for (const e of fs.readdirSync(realInputs, {withFileTypes: true})) {
        if (e.isFile() && IMAGE_EXT_SET.has(path.extname(e.name).toLowerCase())) names.push(e.name)
      }
      names.sort()
    } catch {}
  }
  const out = []
  for (const name of names.slice(0, 20)) {
    if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) continue
    const ext = path.extname(name).toLowerCase()
    if (!IMAGE_EXT_SET.has(ext)) continue
    const full = path.resolve(realInputs, name)
    if (!full.startsWith(realInputs + path.sep)) continue
    try {
      if (fs.realpathSync(full) !== full) continue
      const buf = fs.readFileSync(full)
      const fmt = detectImageFormat(buf)
      if (!fmt) continue
      out.push({name, relPath: `inputs/${name}`, bytes: buf, format: fmt})
    } catch {}
  }
  return out
}

async function uploadToDashScopeOss({apiKey, baseUrl = DASHSCOPE_BASE, model, fileName, bytes, mimeType, fetchImpl = fetch, signal = null}) {
  const makeSig = ms => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))
  const polRes = await fetchImpl(`${baseUrl}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(model)}`, {
    method: 'GET',
    headers: {Authorization: `Bearer ${apiKey}`, Accept: 'application/json'},
    signal: makeSig(15000)
  })
  if (!polRes.ok) {
    const t = await polRes.text().catch(() => '')
    const err = new Error(`获取百炼临时上传凭证失败 (HTTP ${polRes.status}: ${t.slice(0, 200)})`)
    err.upstreamStatus = polRes.status
    throw err
  }
  const polJson = await polRes.json()
  const d = polJson?.data || polJson
  if (!d?.upload_host || !d?.upload_dir || !d?.policy || !d?.signature || !d?.oss_access_key_id) {
    throw new Error('百炼临时上传凭证字段不完整')
  }
  const safeLeaf = `${Date.now()}-${String(fileName || 'ref.png').replace(/[^A-Za-z0-9._-]/g, '_')}`
  const objectKey = `${String(d.upload_dir).replace(/\/+$/, '')}/${safeLeaf}`

  const form = new FormData()
  form.append('OSSAccessKeyId', d.oss_access_key_id)
  form.append('Signature', d.signature)
  form.append('policy', d.policy)
  if (d.x_oss_object_acl) form.append('x-oss-object-acl', d.x_oss_object_acl)
  if (d.x_oss_forbid_overwrite !== undefined) form.append('x-oss-forbid-overwrite', String(d.x_oss_forbid_overwrite))
  form.append('key', objectKey)
  form.append('success_action_status', '200')
  form.append('file', new Blob([bytes], {type: mimeType || 'image/png'}), safeLeaf)

  const upRes = await fetchImpl(d.upload_host, {
    method: 'POST',
    body: form,
    signal: makeSig(30000)
  })
  if (!upRes.ok && upRes.status !== 204) {
    const t = await upRes.text().catch(() => '')
    throw new Error(`上传参考图至百炼临时 OSS 失败 (HTTP ${upRes.status}: ${t.slice(0, 200)})`)
  }
  return `oss://${objectKey}`
}

function inferTranslationTargetLangs(prompt, count) {
  const p = String(prompt || '')
  const explicit = []
  if (/英文|英语|\bEnglish\b|\bto en\b/i.test(p)) explicit.push('en')
  if (/中文|汉化|简体|\bChinese\b|\bto zh\b/i.test(p)) explicit.push('zh')
  if (/日文|日语|\bJapanese\b|\bto ja\b/i.test(p)) explicit.push('ja')
  if (/韩文|韩语|\bKorean\b|\bto ko\b/i.test(p)) explicit.push('ko')
  if (/法文|法语|\bFrench\b/i.test(p)) explicit.push('fr')
  if (/西班牙语|\bSpanish\b/i.test(p)) explicit.push('es')
  if (/德文|德语|\bGerman\b/i.test(p)) explicit.push('de')
  if (/俄文|俄语|\bRussian\b/i.test(p)) explicit.push('ru')
  const targetN = Math.max(1, Math.min(20, count))
  const pool = ['zh', 'en', 'ja', 'ko', 'fr', 'es', 'de', 'ru', 'pt', 'it', 'vi', 'th', 'id', 'ar', 'tr', 'nl', 'pl', 'ms', 'hi', 'uk']
  const merged = [...explicit]
  for (const lang of pool) {
    if (merged.length >= targetN) break
    if (!merged.includes(lang)) merged.push(lang)
  }
  return merged.slice(0, targetN)
}

export function isNonTranslationRestylePrompt(prompt) {
  const p = String(prompt || '').trim()
  if (!p) return false
  const hasTranslateIntent = /翻译|译为|译成|多语种|双语|中文化|本地化|文字替换|英译|中译|日译|\btranslate\b|\btranslation\b/i.test(p)
  if (hasTranslateIntent) return false
  return /写真|换装|不同场景|不同服装|切换场景|更换背景|换背景|旅拍|重绘|穿搭|肖像照|个人照|生活照|全身照|半身照/.test(p)
}

function upgradeAliyunHttps(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.protocol === 'http:' && ALIYUN_IMAGE_HOSTS.some(s => u.hostname === s || u.hostname.endsWith('.' + s))) {
      u.protocol = 'https:'
      return u.toString()
    }
    return u.toString()
  } catch {
    return String(rawUrl || '').trim()
  }
}

function extractDashScopeImageUrls(data) {
  const urls = []
  const pushUrl = u => {
    if (typeof u === 'string' && /^https?:\/\//i.test(u.trim())) {
      const httpsUrl = upgradeAliyunHttps(u.trim())
      if (!urls.includes(httpsUrl)) urls.push(httpsUrl)
    }
  }
  pushUrl(data?.output?.image_url)
  if (Array.isArray(data?.output?.results)) {
    for (const r of data.output.results) pushUrl(r?.url || r?.image_url)
  }
  if (Array.isArray(data?.output?.choices)) {
    for (const ch of data.output.choices) {
      const content = ch?.message?.content
      if (Array.isArray(content)) {
        for (const item of content) pushUrl(item?.image || item?.image_url || item?.url)
      }
    }
  }
  return urls
}

async function pollDashScopeTask({apiKey, baseUrl = DASHSCOPE_BASE, taskId, fetchImpl = fetch, signal = null, log = () => {}}) {
  const makeSig = ms => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))
  for (let i = 0; i < 45; i++) {
    if (signal?.aborted) throw new Error('任务已中止')
    await sleep(2000)
    const res = await fetchImpl(`${baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: {Authorization: `Bearer ${apiKey}`, Accept: 'application/json'},
      signal: makeSig(15000)
    })
    const data = await res.json().catch(() => ({}))
    const status = data?.output?.task_status
    if (status === 'SUCCEEDED') return data
    if (status === 'FAILED' || status === 'CANCELED') {
      const err = new Error(`百炼异步任务失败 (${data?.output?.code || status}: ${data?.output?.message || '未知错误'})`)
      if (res.status >= 400) err.upstreamStatus = res.status
      throw err
    }
    if (i % 4 === 3) log(`百炼任务处理中 (${status || 'RUNNING'})…`)
  }
  throw new Error('百炼异步图像任务等待超时')
}

export async function bailianImageRun({
  task,
  workspace,
  signal,
  log = () => {},
  clean = String,
  db = null,
  fetchImpl = fetch,
  config = null,
  magpieDir = DEFAULT_MAGPIE_DIR,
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
  const cfg = config || resolveBailianConfig({magpieDir})
  const apiKey = cfg.apiKey
  if (!apiKey) {
    return {
      ok: false,
      error: true,
      code: 'E_NO_BAILIAN_KEY',
      upstreamStatus: 401,
      files: [],
      used: 0,
      detail: '未检测到百炼 (Magpie qwen-cn / DashScope) API 密钥'
    }
  }

  const spec = task?.spec && typeof task.spec === 'object' && !Array.isArray(task.spec) ? task.spec : {}
  const assetId = spec.target_asset_id || (String(spec.target_model || '').includes('2.1') ? 'bailian-qwen-image-21' : 'bailian-qwen-mt-image')
  const model = normalizeBailianImageModel(spec.target_model || spec.model, assetId)
  const isMtTranslation = /^qwen-mt-image/i.test(model)
  const rawCount = Number.parseInt(String(spec.count ?? (isMtTranslation ? 1 : 4)), 10)
  const count = Math.max(1, Math.min(20, Number.isFinite(rawCount) ? rawCount : (isMtTranslation ? 1 : 4)))
  const prompt = (typeof task?.description === 'string' && task.description.trim()) ||
    (typeof task?.title === 'string' && task.title.trim()) || '高质量商业视觉成图'

  if (isMtTranslation && isNonTranslationRestylePrompt(prompt)) {
    return {
      ok: false,
      error: true,
      code: 'E_MT_MODEL_NOT_GENERATIVE',
      files: [],
      used: 0,
      detail: `百炼 ${model} 为「图片文字翻译专用模型」（官方接口仅翻译图中文字，不支持按文本提示词换场景/换服装/生成写真，传入无文字人像会原样返回）。请改选「百炼 qwen-image-2.1」「CloudBase 混元」或「Gemini 创意生图」执行写真/场景重绘。`
    }
  }

  const outputsDir = path.join(workspace, 'outputs')
  fs.mkdirSync(outputsDir, {recursive: true, mode: 0o700})

  let refs = readWorkspaceReferenceImages(workspace, spec)
  let autoSampleCreated = false
  if (isMtTranslation && refs.length === 0) {
    const inputsDir = path.join(workspace, 'inputs')
    fs.mkdirSync(inputsDir, {recursive: true, mode: 0o700})
    const sampleBytes = buildSampleTranslationPosterPng()
    const samplePath = path.join(inputsDir, 'sample-poster.png')
    fs.writeFileSync(samplePath, sampleBytes, {
      mode: 0o600,
      flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
    })
    refs = [{name: 'sample-poster.png', relPath: 'inputs/sample-poster.png', bytes: sampleBytes, format: 'png'}]
    autoSampleCreated = true
    log('未上传原图，已自动生成高清英文视觉样张 inputs/sample-poster.png 供 qwen-mt-image-2.0 进行图片翻译快消')
  }

  const savedFiles = []
  const errors = []
  let lastUpstreamStatus = null
  const runTranscode = transcodeImpl || transcodeToPng
  const makeSig = ms => (signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms))
  const hostAllowlist = [...ALIYUN_IMAGE_HOSTS, ...(Array.isArray(allowedDownloadHosts) ? allowedDownloadHosts : [])]

  const saveResultUrl = async sourceUrl => {
    const dl = await downloadTrustedImage(sourceUrl, {
      signal,
      timeoutMs: 35000,
      maxBytes: maxImageBytes,
      maxRedirects,
      allowedHosts: hostAllowlist,
      lookupImpl,
      requestImpl: downloadRequestImpl,
      connectImpl: downloadConnectImpl,
      tlsOptions: downloadTlsOptions
    })
    const fmt = detectImageFormat(dl.bytes)
    if (!fmt) throw new Error('下载内容非有效 PNG/JPG/WebP 图片')
    const pngBytes = await runTranscode(dl.bytes, fmt, {signal, timeoutMs: 30000, maxBytes: maxImageBytes})
    if (!pngBytes || !isValidPngBuffer(pngBytes)) throw new Error('转码后 PNG 文件签名校验未通过')
    const idx = String(savedFiles.length + 1).padStart(2, '0')
    const fileName = `bailian-${idx}.png`
    const relPath = `outputs/${fileName}`
    fs.writeFileSync(path.join(outputsDir, fileName), pngBytes, {
      mode: 0o600,
      flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
    })
    savedFiles.push(relPath)
  }

  try {
    if (isMtTranslation) {
      const targetLangs = inferTranslationTargetLangs(prompt, count)
      const jobs = []
      for (const ref of refs) {
        for (const lang of targetLangs) {
          if (jobs.length < count) jobs.push({ref, targetLang: lang})
        }
      }
      const ossCache = new Map()
      for (let i = 0; i < jobs.length; i++) {
        if (signal?.aborted) break
        const {ref, targetLang} = jobs[i]
        let ossUri = ossCache.get(ref.relPath)
        if (!ossUri) {
          const mime = ref.format === 'jpeg' ? 'image/jpeg' : ref.format === 'webp' ? 'image/webp' : 'image/png'
          ossUri = await uploadToDashScopeOss({
            apiKey,
            baseUrl: cfg.baseUrl,
            model,
            fileName: ref.name,
            bytes: ref.bytes,
            mimeType: mime,
            fetchImpl,
            signal
          })
          ossCache.set(ref.relPath, ossUri)
        }
        log(`百炼图片翻译 (${model})：执行第 ${i + 1}/${jobs.length} 项 (${ref.relPath} → ${targetLang})`)
        const endpoint = `${cfg.baseUrl}/api/v1/services/aigc/image2image/image-synthesis`
        const payload = {
          model,
          input: {
            image_url: ossUri,
            source_lang: 'auto',
            target_lang: targetLang
          }
        }
        let res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'X-DashScope-OssResourceResolve': 'enable',
            'X-DashScope-Async': 'enable'
          },
          body: JSON.stringify(payload),
          signal: makeSig(60000)
        })
        let data = await res.json().catch(() => ({}))
        if (!res.ok && /async|synchronous/i.test(JSON.stringify(data))) {
          res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'X-DashScope-OssResourceResolve': 'enable'
            },
            body: JSON.stringify(payload),
            signal: makeSig(90000)
          })
          data = await res.json().catch(() => ({}))
        }
        if (!res.ok) {
          lastUpstreamStatus = res.status
          errors.push(`HTTP ${res.status}: ${data?.code || ''} ${data?.message || ''}`.trim())
          if (res.status === 429 || res.status === 401 || res.status === 403) break
          continue
        }
        if (data?.output?.task_id && !extractDashScopeImageUrls(data).length) {
          data = await pollDashScopeTask({
            apiKey,
            baseUrl: cfg.baseUrl,
            taskId: data.output.task_id,
            fetchImpl,
            signal,
            log
          })
        }
        const urls = extractDashScopeImageUrls(data)
        if (!urls.length) {
          errors.push(`百炼响应未包含图片链接 (${JSON.stringify(data?.output || {}).slice(0, 160)})`)
          continue
        }
        for (const u of urls) {
          if (savedFiles.length < count) await saveResultUrl(u)
        }
      }
    } else {
      // Multimodal text-to-image / image-editing (qwen-image-2.0 / qwen-image-2.1-pro)
      let refOssUri = null
      if (refs.length > 0) {
        const ref = refs[0]
        const mime = ref.format === 'jpeg' ? 'image/jpeg' : ref.format === 'webp' ? 'image/webp' : 'image/png'
        refOssUri = await uploadToDashScopeOss({
          apiKey,
          baseUrl: cfg.baseUrl,
          model,
          fileName: ref.name,
          bytes: ref.bytes,
          mimeType: mime,
          fetchImpl,
          signal
        })
      }
      const endpoint = `${cfg.baseUrl}/api/v1/services/aigc/multimodal-generation/generation`
      for (let i = 0; i < count && savedFiles.length < count; i++) {
        if (signal?.aborted) break
        log(`百炼多模态生图 (${model})：请求第 ${savedFiles.length + 1}/${count} 张`)
        const contentItems = [
          ...(refOssUri ? [{image: refOssUri}] : []),
          {text: prompt}
        ]
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            ...(refOssUri ? {'X-DashScope-OssResourceResolve': 'enable'} : {})
          },
          body: JSON.stringify({
            model,
            input: {messages: [{role: 'user', content: contentItems}]},
            parameters: {n: 1}
          }),
          signal: makeSig(90000)
        })
        let data = await res.json().catch(() => ({}))
        if (!res.ok) {
          lastUpstreamStatus = res.status
          errors.push(`HTTP ${res.status}: ${data?.code || ''} ${data?.message || ''}`.trim())
          if (res.status === 429 || res.status === 401 || res.status === 403) break
          continue
        }
        if (data?.output?.task_id && !extractDashScopeImageUrls(data).length) {
          data = await pollDashScopeTask({
            apiKey,
            baseUrl: cfg.baseUrl,
            taskId: data.output.task_id,
            fetchImpl,
            signal,
            log
          })
        }
        const urls = extractDashScopeImageUrls(data)
        if (!urls.length) {
          errors.push(`第 ${i + 1} 次响应未返回图片 URL`)
          continue
        }
        for (const u of urls) {
          if (savedFiles.length < count) await saveResultUrl(u)
        }
      }
    }
  } catch (err) {
    if (err?.upstreamStatus) lastUpstreamStatus = err.upstreamStatus
    errors.push(sanitizeSecret(err?.message || String(err), apiKey, clean))
  }

  let ledgerError = null
  let compensation = null
  if (savedFiles.length > 0 && (db || updateAssetImpl)) {
    try {
      const deduct = updateAssetImpl || updateExternalAsset
      deduct(db, assetId, {delta_used: savedFiles.length})
    } catch (err) {
      ledgerError = sanitizeSecret(err?.message || err, apiKey, clean).slice(0, 300)
      if (db) {
        try {
          compensation = recordAssetCompensation(db, {
            id: randomUUID(),
            asset_id: assetId,
            task_id: task?.id || null,
            run_id: task?.run_id || null,
            delta_used: savedFiles.length,
            status: 'pending',
            error_message: ledgerError,
            note: `百炼模型 ${model} 已产出 ${savedFiles.length} 张图片，待补偿扣减`,
            created_at: new Date().toISOString()
          })
        } catch {}
      }
    }
  }

  const replyLines = [
    `# 百炼视觉任务交付报告 (${model})`,
    '',
    `- **调用资源包**：\`${assetId}\``,
    `- **实际模型**：\`${model}\``,
    `- **产出张数**：${savedFiles.length} 张`,
    ...(autoSampleCreated ? ['- **输入原图**：未手动上传，系统已自动生成英文海报样张 `inputs/sample-poster.png` 完成视觉翻译'] : []),
    `- **台账扣减**：${savedFiles.length === 0 ? '未扣减' : ledgerError ? `待补偿 (${ledgerError})` : `已扣减 ${savedFiles.length} 次`}`,
    '',
    '## 输出文件',
    '',
    ...(savedFiles.length ? savedFiles.map((f, i) => `${i + 1}. \`${f}\``) : ['- 未成功生成有效图片']),
    ...(errors.length ? ['', '## 诊断记录', '', ...errors.map(e => `- ${sanitizeSecret(e, apiKey, clean)}`)] : [])
  ]
  fs.writeFileSync(path.join(workspace, 'REPLY.md'), replyLines.join('\n') + '\n', {
    mode: 0o600,
    flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW
  })

  if (!savedFiles.length) {
    return {
      ok: false,
      error: true,
      upstreamStatus: lastUpstreamStatus,
      files: [],
      used: 0,
      detail: sanitizeSecret(`百炼 (${model}) 未完成：${errors[0] || '未能生成有效图片'}`, apiKey, clean)
    }
  }

  return {
    ok: true,
    error: false,
    files: savedFiles,
    used: savedFiles.length,
    detail: `百炼 (${model}) 已完成（产出 ${savedFiles.length} 张图片并扣减 ${assetId}）`
  }
}
