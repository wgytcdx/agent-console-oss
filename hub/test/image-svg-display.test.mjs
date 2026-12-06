import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import vm from 'node:vm'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {Ledger} from '../src/ledger.mjs'
import {
  RAW_IMAGE_MIME,
  PASSTHROUGH_THUMB_EXTS,
  ALWAYS_TRANSCODE_PREVIEW_EXTS,
  SVG_SANDBOX_CSP,
  isRawImageExt,
  isSvgExt,
  mediaSecurityHeaders
} from '../src/output.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const dashDir = path.join(repoRoot, 'hub', 'src', 'dashboard')

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const {port} = s.address()
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })
}

test('output.mjs MIME 表、缩略图分流集合与 SVG 安全响应头契约', () => {
  const expectedMimes = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.avif': 'image/avif',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.heic': 'image/heic',
    '.heif': 'image/heif'
  }
  for (const [ext, mime] of Object.entries(expectedMimes)) {
    assert.equal(RAW_IMAGE_MIME[ext], mime, `RAW_IMAGE_MIME 应包含 ${ext}`)
    assert.equal(isRawImageExt(ext), true)
    assert.equal(isRawImageExt(ext.toUpperCase()), true)
  }
  assert.equal(isRawImageExt('.txt'), false)
  assert.equal(isRawImageExt('toString'), false)
  assert.equal(isSvgExt('.svg'), true)
  assert.equal(isSvgExt('.SVG'), true)
  assert.equal(isSvgExt('.png'), false)

  assert.deepEqual([...PASSTHROUGH_THUMB_EXTS].sort(), ['.gif', '.ico', '.svg'])
  assert.deepEqual([...ALWAYS_TRANSCODE_PREVIEW_EXTS].sort(), ['.heic', '.heif', '.tif', '.tiff'])

  const svgHdrs = mediaSecurityHeaders('image/svg+xml')
  assert.equal(svgHdrs['X-Content-Type-Options'], 'nosniff')
  assert.equal(svgHdrs['Content-Security-Policy'], SVG_SANDBOX_CSP)
  assert.match(svgHdrs['Content-Security-Policy'], /default-src 'none'/)
  assert.match(svgHdrs['Content-Security-Policy'], /\bsandbox\b/)

  const pngHdrs = mediaSecurityHeaders('image/png')
  assert.equal(pngHdrs['X-Content-Type-Options'], 'nosniff')
  assert.equal(pngHdrs['Content-Security-Policy'], undefined)
})

test('Hub 实时 HTTP：常见图片与 SVG 的 /manifest、/raw、/raw?thumb=1、304 与 CSP 沙箱隔离全链路验证', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-img-svg-'))
  const port = await freePort()
  const execToken = 'exec-svg-test-token-0123456789-abcdef'
  const roToken = 'ro-svg-test-token-9876543210-fedcba'

  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  fs.mkdirSync(path.join(root, 'workspaces'), {recursive: true})
  fs.mkdirSync(path.join(root, 'logs'), {recursive: true})
  fs.mkdirSync(path.join(root, 'alice-inbox'), {recursive: true})
  fs.mkdirSync(path.join(root, 'alice-outbox', 'receipts'), {recursive: true})
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    port,
    token: execToken,
    tailscaleIp: '',
    phase1: {codexEnabled: true},
    phase2: {agyEnabled: false, sweepEnabled: false}
  }), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({
    token: roToken
  }), {mode: 0o600})

  const ledger = new Ledger(root)
  const task = ledger.create({
    title: '常见图片与 SVG 产物展示集成测试',
    description: '验证所有常见图片与 SVG 产物的 manifest、原图、缩略图、304 与安全头',
    assignee: 'whale',
    task_type: 'general'
  })

  const wsOut = path.join(root, 'workspaces', task.id, 'outputs')
  fs.mkdirSync(wsOut, {recursive: true})

  // Large (>95KB) SVG with embedded <script> to verify:
  // 1) rawImageThumb skips sips even when size > 90KB
  // 2) CSP sandbox header is enforced on 200 raw, 200 thumb, 206 range, and 304
  const padComment = '<!-- ' + 'x'.repeat(98 * 1024) + ' -->'
  const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><script>alert(1)</script><rect width="120" height="80" fill="#0ea5e9"/>${padComment}</svg>`
  const svgBytes = Buffer.from(svgContent, 'utf8')

  // Large (>95KB) GIF89a payload to prove passthrough skips sips (preserves animated GIF bytes & MIME)
  const gifBytes = Buffer.concat([
    Buffer.from('47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b', 'hex'),
    Buffer.alloc(96 * 1024, 0x20)
  ])
  const icoBytes = Buffer.from('00000100010001010000010018003000000016000000', 'hex')
  const bmpBytes = Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00', 'hex')
  const avifBytes = Buffer.from('0000001c667479706176696600000000617669666d6966316d696166', 'hex')
  const heicBytes = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex')
  const tiffBytes = Buffer.from('49492a00080000000000', 'hex')
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )

  const files = {
    'outputs/diagram.svg': svgBytes,
    'outputs/anim.gif': gifBytes,
    'outputs/favicon.ico': icoBytes,
    'outputs/sample.bmp': bmpBytes,
    'outputs/nextgen.avif': avifBytes,
    'outputs/iphone.heic': heicBytes,
    'outputs/scan.tiff': tiffBytes,
    'outputs/icon.png': pngBytes,
    'outputs/unsupported.xyz': Buffer.from('not-an-image', 'utf8'),
    'REPLY.md': Buffer.from('# Done\n', 'utf8')
  }
  for (const [rel, buf] of Object.entries(files)) {
    const abs = path.join(root, 'workspaces', task.id, rel)
    fs.mkdirSync(path.dirname(abs), {recursive: true})
    fs.writeFileSync(abs, buf)
  }
  ledger.db.prepare("UPDATE tasks SET status='待验收', artifacts=? WHERE id=?")
    .run(JSON.stringify(Object.keys(files)), task.id)
  ledger.db.close()

  const child = spawn(process.execPath, ['hub/src/server.mjs'], {
    cwd: repoRoot,
    env: {...process.env, HUB_HOME: root},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => {
    try { child.kill('SIGTERM') } catch {}
    fs.rmSync(root, {recursive: true, force: true})
  })

  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`, {headers: {Authorization: `Bearer ${execToken}`}})
      if (r.ok) break
    } catch {}
    await new Promise(r => setTimeout(r, 100))
  }

  // 1) Manifest includes is_image, is_svg, and image_mime / mime for every image artifact
  const manRes = await fetch(`${base}/api/dashboard/tasks/${task.id}/manifest`, {
    headers: {Authorization: `Bearer ${roToken}`}
  })
  assert.equal(manRes.status, 200)
  const manifest = await manRes.json()
  const byPath = new Map(manifest.entries.map(e => [e.path, e]))
  assert.equal(manifest.summary.image_count, 8)
  assert.equal(byPath.get('outputs/diagram.svg')?.is_image, true)
  assert.equal(byPath.get('outputs/diagram.svg')?.is_svg, true)
  assert.equal(byPath.get('outputs/diagram.svg')?.mime, 'image/svg+xml')
  assert.equal(byPath.get('outputs/diagram.svg')?.image_mime, 'image/svg+xml')
  assert.equal(byPath.get('outputs/anim.gif')?.is_image, true)
  assert.equal(byPath.get('outputs/anim.gif')?.is_svg, false)
  assert.equal(byPath.get('outputs/anim.gif')?.mime, 'image/gif')
  assert.equal(byPath.get('outputs/favicon.ico')?.mime, 'image/x-icon')
  assert.equal(byPath.get('outputs/sample.bmp')?.mime, 'image/bmp')
  assert.equal(byPath.get('outputs/nextgen.avif')?.mime, 'image/avif')
  assert.equal(byPath.get('outputs/iphone.heic')?.mime, 'image/heic')
  assert.equal(byPath.get('outputs/scan.tiff')?.mime, 'image/tiff')
  assert.equal(byPath.get('outputs/icon.png')?.mime, 'image/png')
  assert.equal(byPath.get('outputs/unsupported.xyz')?.is_image, false)
  assert.equal(byPath.get('REPLY.md')?.is_image, false)

  // 2) SVG raw (200), range (206), raw 304, thumb (200), thumb 304 all enforce CSP sandbox + image/svg+xml
  const svgRaw = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/diagram.svg')}`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(svgRaw.status, 200)
  assert.equal(svgRaw.headers.get('content-type'), 'image/svg+xml')
  assert.equal(svgRaw.headers.get('x-content-type-options'), 'nosniff')
  assert.match(svgRaw.headers.get('content-security-policy') || '', /default-src 'none'/)
  assert.match(svgRaw.headers.get('content-security-policy') || '', /\bsandbox\b/)
  assert.deepEqual(Buffer.from(await svgRaw.arrayBuffer()), svgBytes)
  const svgRawEtag = svgRaw.headers.get('etag')
  assert.ok(svgRawEtag)

  const svgRaw304 = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/diagram.svg')}`, {
    headers: {Authorization: `Bearer ${execToken}`, 'If-None-Match': svgRawEtag}
  })
  assert.equal(svgRaw304.status, 304)
  assert.equal(svgRaw304.headers.get('content-type'), 'image/svg+xml')
  assert.match(svgRaw304.headers.get('content-security-policy') || '', /\bsandbox\b/)

  const svgRange = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/diagram.svg')}`, {
    headers: {Authorization: `Bearer ${execToken}`, Range: 'bytes=0-31'}
  })
  assert.equal(svgRange.status, 206)
  assert.equal(svgRange.headers.get('content-type'), 'image/svg+xml')
  assert.match(svgRange.headers.get('content-security-policy') || '', /\bsandbox\b/)

  const svgThumb = await fetch(`${base}/api/dashboard/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/diagram.svg')}&thumb=1`, {
    headers: {Authorization: `Bearer ${roToken}`}
  })
  assert.equal(svgThumb.status, 200)
  assert.equal(svgThumb.headers.get('content-type'), 'image/svg+xml')
  assert.equal(svgThumb.headers.get('x-content-type-options'), 'nosniff')
  assert.match(svgThumb.headers.get('content-security-policy') || '', /\bsandbox\b/)
  assert.deepEqual(Buffer.from(await svgThumb.arrayBuffer()), svgBytes, '大于 90KB 的 SVG 缩略图也必须跳过 sips 直出原字节')
  const svgThumbEtag = svgThumb.headers.get('etag')

  const svgThumb304 = await fetch(`${base}/api/dashboard/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/diagram.svg')}&thumb=1`, {
    headers: {Authorization: `Bearer ${roToken}`, 'If-None-Match': svgThumbEtag}
  })
  assert.equal(svgThumb304.status, 304)
  assert.equal(svgThumb304.headers.get('content-type'), 'image/svg+xml', 'SVG thumb 304 不得硬编码返回 image/jpeg')
  assert.match(svgThumb304.headers.get('content-security-policy') || '', /\bsandbox\b/)

  // 3) GIF (>95KB) & ICO bypass sips on ?thumb=1 and preserve real MIME on 200 & 304
  const gifThumb = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/anim.gif')}&thumb=1`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(gifThumb.status, 200)
  assert.equal(gifThumb.headers.get('content-type'), 'image/gif')
  assert.deepEqual(Buffer.from(await gifThumb.arrayBuffer()), gifBytes, '大于 90KB 的 GIF 缩略图必须跳过 sips 保留动图原字节')
  const gifThumb304 = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/anim.gif')}&thumb=1`, {
    headers: {Authorization: `Bearer ${execToken}`, 'If-None-Match': gifThumb.headers.get('etag')}
  })
  assert.equal(gifThumb304.status, 304)
  assert.equal(gifThumb304.headers.get('content-type'), 'image/gif')

  const icoThumb = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/favicon.ico')}&thumb=1`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(icoThumb.status, 200)
  assert.equal(icoThumb.headers.get('content-type'), 'image/x-icon')
  assert.deepEqual(Buffer.from(await icoThumb.arrayBuffer()), icoBytes)

  // 4) Other common image formats return exact MIME on /raw, and unsupported extension returns 415
  for (const [rel, expectedMime] of [
    ['outputs/sample.bmp', 'image/bmp'],
    ['outputs/nextgen.avif', 'image/avif'],
    ['outputs/iphone.heic', 'image/heic'],
    ['outputs/scan.tiff', 'image/tiff']
  ]) {
    const res = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent(rel)}`, {
      headers: {Authorization: `Bearer ${execToken}`}
    })
    assert.equal(res.status, 200, `${rel} 应支持 /raw 读取`)
    assert.equal(res.headers.get('content-type'), expectedMime)
    assert.equal(res.headers.get('content-security-policy'), null)
  }

  const badFmt = await fetch(`${base}/tasks/${task.id}/raw?name=${encodeURIComponent('outputs/unsupported.xyz')}`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(badFmt.status, 415)

  // 5) /artifact returns UTF-8 XML source for .svg so Web/Android source toggle works
  const svgArt = await fetch(`${base}/api/dashboard/tasks/${task.id}/artifact?name=${encodeURIComponent('outputs/diagram.svg')}`, {
    headers: {Authorization: `Bearer ${roToken}`}
  })
  assert.equal(svgArt.status, 200)
  const svgArtJson = await svgArt.json()
  assert.equal(svgArtJson.binary, false)
  assert.equal(svgArtJson.truncated, true)
  assert.match(svgArtJson.preview, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
})

test('Web 工作台辅助函数隔离边界与预览/灯箱 DOM/CSS 契约校验', () => {
  const html = fs.readFileSync(path.join(dashDir, 'dashboard.html'), 'utf8')
  const css = fs.readFileSync(path.join(dashDir, 'dashboard.css'), 'utf8')
  const js = fs.readFileSync(path.join(dashDir, 'dashboard.js'), 'utf8')

  const start = js.indexOf('const isStrictRasterImageArtifact=')
  const end = js.indexOf('const readFileAsDataUrl=')
  assert.ok(start > 0 && end > start, 'dashboard.js 应定义图片格式拆分辅助函数块')
  const ctx = vm.createContext({})
  vm.runInContext(js.slice(start, end) + '\nthis.helpers = {isStrictRasterImageArtifact,isSvgArtifact,isPreviewTranscodeImageArtifact,isImageArtifact,isVideoArtifact,isMediaArtifact,imageFormatBadge,previewImageUrlFor}', ctx)
  const h = ctx.helpers

  for (const name of ['a.png', 'a.jpg', 'a.JPEG', 'a.webp']) {
    assert.equal(h.isStrictRasterImageArtifact(name), true)
    assert.equal(h.isImageArtifact(name), true)
  }
  for (const name of ['a.svg', 'a.SVG', 'a.gif', 'a.bmp', 'a.ico', 'a.avif', 'a.tif', 'a.tiff', 'a.heic', 'a.heif']) {
    assert.equal(h.isImageArtifact(name), true, `展示辅助函数应识别 ${name}`)
    assert.equal(h.isStrictRasterImageArtifact(name), false, `严格生图/评图辅助函数必须排除 ${name}`)
  }
  assert.equal(h.isSvgArtifact('assets/logo.SVG'), true)
  assert.equal(h.isSvgArtifact('assets/logo.png'), false)
  assert.equal(h.isPreviewTranscodeImageArtifact('outputs/shot.HEIC'), true)
  assert.equal(h.isPreviewTranscodeImageArtifact('outputs/scan.tiff'), true)
  assert.equal(h.isPreviewTranscodeImageArtifact('outputs/logo.svg'), false)
  assert.equal(h.imageFormatBadge('outputs/pic.jpeg'), 'JPG')
  assert.equal(h.imageFormatBadge('outputs/scan.tiff'), 'TIF')
  assert.equal(h.imageFormatBadge('outputs/icon.svg'), 'SVG')
  assert.equal(h.previewImageUrlFor('/api/dashboard/tasks/1/raw?name=a.heic', 'a.heic'), '/api/dashboard/tasks/1/raw?name=a.heic&thumb=1')
  assert.equal(h.previewImageUrlFor('/api/dashboard/tasks/1/raw?name=a.svg', 'a.svg'), '/api/dashboard/tasks/1/raw?name=a.svg')

  // Guard strict callers so reference upload & visual evaluation never accept SVG/GIF
  assert.match(js, /!isStrictRasterImageArtifact\(refFile\.name\)/, '参考图上传校验必须保持严格光栅限制')
  assert.match(js, /filter\(n=>isStrictRasterImageArtifact\(n\) && !n\.startsWith\('inputs\/'\)\)/, '自动评图门控必须保持严格光栅限制')

  // Verify HTML & CSS preview/lightbox enhancements & emoji-free rule
  assert.match(html, /id="lb-bg-group"/)
  assert.match(html, /id="lb-svg-toggle"/)
  assert.match(html, /id="lb-svg-source"/)
  assert.match(html, /id="lb-fmt-badge"/)
  assert.match(css, /\.img-full-preview\.bg-checker,\.lb-stage\.bg-checker\{/)
  assert.match(css, /\.img-full-preview img\.is-svg\{/)
  assert.match(css, /\.lb-img-wrap img\.is-svg\{/)
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(js), false, 'dashboard.js 不得引入装饰性彩色 emoji')
})
