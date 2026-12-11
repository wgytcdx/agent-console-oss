import {execFile} from 'node:child_process'
import {createHash, randomBytes} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {classifySpecialHighRiskMatter, normalizeMatterScope} from './permissions.mjs'
import {
  assertSafePublicUrl,
  isBlockedPublicHost,
  readResponseBoundedBytes,
  safeFetchPublicUrl
} from './safe-net.mjs'
import {
  expandUserPath,
  resolveExistingAncestorRealpath,
  toTildeDisplay
} from './safe-path.mjs'
import {
  OutputScrubber,
  assertPathNotForbiddenSensitive,
  buildCleanSubprocessEnv,
  frameUntrustedData
} from './security-firewall.mjs'
import {detectClashMutationAttempt} from './soul-compiler.mjs'

export {isBlockedPublicHost as isBlockedBrowserHost}

export const BROWSER_ACTIONS = Object.freeze([
  'open_url',
  'read_page',
  'click',
  'fill',
  'submit',
  'screenshot',
  'download'
])

const BROWSER_ACTION_SET = new Set(BROWSER_ACTIONS)

const FORBIDDEN_DOWNLOAD_EXTENSIONS = new Set([
  '.app', '.dmg', '.pkg', '.mpkg', '.sh', '.bash', '.zsh', '.command',
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.dylib', '.so', '.dll',
  '.jar', '.scpt', '.applescript', '.plist', '.mobileconfig'
])

const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.avif', '.heic'
])

const CREDENTIAL_OR_LOGIN_RE = /(?:password|passwd|pwd|passcode|otp|totp|2fa|mfa|token|api[_-]?key|secret|cookie|session|signin|sign-in|sign_in|login|log-in|logout|oauth|authorize|credential|密码|口令|登录|登出|验证码|密钥|令牌)/i
const HIGH_RISK_WEB_MUTATION_RE = /(?:checkout|payment|billing|pay|transfer|wire|purchase|order|delete|destroy|revoke|drop|publish|post|tweet|reply|send|merge|deploy|付款|支付|转账|购买|下单|删除|注销|撤销|发布|发帖|发送|部署)/i

const CHROME_MAC_CANDIDATES = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
])

const MINIMAL_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9l9i8AAAAASUVORK5CYII='

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number.parseInt(code, 10)
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : ''
    })
    .replace(/&amp;/gi, '&')
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function parseAttrMap(tagSource) {
  const attrs = {}
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = attrRe.exec(tagSource)) !== null) {
    const key = String(m[1] || '').toLowerCase()
    if (!key) continue
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''))
    attrs[key] = decodeHtmlEntities(val)
  }
  return attrs
}

export function extractStructuredDomSnapshot(html, baseUrl) {
  const rawHtml = String(html ?? '')
  const titleMatch = rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 200) : ''

  const headings = []
  const headingRe = /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi
  let hm
  while ((hm = headingRe.exec(rawHtml)) !== null && headings.length < 16) {
    const text = stripTags(hm[2]).slice(0, 140)
    if (text) headings.push({level: Number(hm[1]), text})
  }

  const links = []
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  let lm
  while ((lm = linkRe.exec(rawHtml)) !== null && links.length < 40) {
    const attrs = parseAttrMap(lm[1])
    const rawHref = String(attrs.href || '').trim()
    if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('#')) continue
    let resolvedHref = rawHref
    try {
      resolvedHref = new URL(rawHref, baseUrl).toString()
    } catch {}
    const text = stripTags(lm[2]).slice(0, 120) || attrs['aria-label'] || attrs.title || resolvedHref
    links.push({
      index: links.length + 1,
      text: String(text).slice(0, 120),
      href: resolvedHref,
      id: attrs.id || null
    })
  }

  const forms = []
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi
  let fm
  while ((fm = formRe.exec(rawHtml)) !== null && forms.length < 12) {
    const formAttrs = parseAttrMap(fm[1])
    const formBody = fm[2] || ''
    let actionUrl = baseUrl
    if (formAttrs.action) {
      try {
        actionUrl = new URL(formAttrs.action, baseUrl).toString()
      } catch {}
    }
    const method = String(formAttrs.method || 'GET').trim().toUpperCase()
    const fields = []
    const inputRe = /<(input|textarea|select)\b([^>]*)>/gi
    let im
    while ((im = inputRe.exec(formBody)) !== null && fields.length < 25) {
      const tag = String(im[1]).toLowerCase()
      const iAttrs = parseAttrMap(im[2])
      const type = tag === 'input' ? String(iAttrs.type || 'text').toLowerCase() : tag
      if (type === 'hidden' && fields.length >= 15) continue
      const name = iAttrs.name || iAttrs.id || ''
      if (!name && type !== 'submit') continue
      fields.push({
        name: name || 'submit',
        id: iAttrs.id || null,
        type,
        placeholder: iAttrs.placeholder || null,
        required: Object.prototype.hasOwnProperty.call(iAttrs, 'required'),
        default_value: type === 'password' ? '' : (iAttrs.value || '')
      })
    }
    forms.push({
      index: forms.length + 1,
      id: formAttrs.id || null,
      name: formAttrs.name || null,
      method,
      action: actionUrl,
      has_password_field: fields.some(f => f.type === 'password' || CREDENTIAL_OR_LOGIN_RE.test(f.name)),
      fields
    })
  }

  const buttons = []
  const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi
  let bm
  while ((bm = buttonRe.exec(rawHtml)) !== null && buttons.length < 30) {
    const attrs = parseAttrMap(bm[1])
    const text = stripTags(bm[2]).slice(0, 100) || attrs['aria-label'] || attrs.title || ''
    if (!text) continue
    buttons.push({
      index: buttons.length + 1,
      text,
      id: attrs.id || null,
      type: attrs.type || 'button'
    })
  }

  const visibleText = stripTags(rawHtml).slice(0, 4000)
  return {
    url: baseUrl,
    title,
    headings,
    links,
    buttons,
    forms,
    text_excerpt: visibleText
  }
}

function sanitizeDownloadFilename(rawName, fallbackBase = 'download') {
  const cleaned = String(rawName || fallbackBase)
    .replace(/[/\\:*?"<>|\x00-\x1F]+/g, '_')
    .replace(/^\.+/, '')
    .trim()
  return (cleaned || fallbackBase).slice(0, 120)
}

export function resolveChromeBinaryMac(explicitPath = null) {
  const candidates = explicitPath ? [explicitPath, ...CHROME_MAC_CANDIDATES] : CHROME_MAC_CANDIDATES
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      if (fs.statSync(p).isFile()) return p
    } catch {}
  }
  return null
}

function execFileWithTimeout(bin, args, {timeoutMs = 10_000, env = buildCleanSubprocessEnv()} = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        env,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(new Error(stderr || err.message || 'subprocess failed'), {cause: err, stdout, stderr}))
          return
        }
        resolve({stdout: String(stdout || ''), stderr: String(stderr || '')})
      }
    )
    child.on('error', reject)
  })
}

export class JarvisBrowserController {
  constructor({
    homeDir = os.homedir(),
    memoryStore = null,
    scrubber = null,
    fetchImpl = fetch,
    driver = null,
    chromeBinaryPath = null,
    allowLoopbackForTest = false,
    allowLiveBrowserScripting = false,
    maxDownloadBytes = 64 * 1024 * 1024,
    nowFn = () => Date.now()
  } = {}) {
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.memoryStore = memoryStore || null
    this.scrubber = scrubber instanceof OutputScrubber ? scrubber : new OutputScrubber({})
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : fetch
    this.driver = driver || null
    this.chromeBinaryPath = chromeBinaryPath || null
    this.allowLoopbackForTest = Boolean(allowLoopbackForTest)
    this.allowLiveBrowserScripting = Boolean(allowLiveBrowserScripting)
    this.maxDownloadBytes = Math.max(1024 * 1024, Number(maxDownloadBytes) || 64 * 1024 * 1024)
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now()
    // Per-conversation lightweight session state (current URL, form buffer, last DOM snapshot)
    this._sessions = new Map()
  }

  getDriverStatus() {
    if (this.driver && typeof this.driver.getStatus === 'function') {
      return this.driver.getStatus()
    }
    return {
      available: Boolean(this.driver),
      running: Boolean(this.driver),
      mode: this.driver ? 'custom_driver' : 'fetch_only'
    }
  }

  async close() {
    this._sessions.clear()
    if (this.driver && typeof this.driver.close === 'function') {
      try { await this.driver.close() } catch {}
    }
  }

  _getSession(sessionId = 'default') {
    const key = String(sessionId || 'default').slice(0, 96)
    if (!this._sessions.has(key)) {
      if (this._sessions.size >= 64) {
        const oldestKey = this._sessions.keys().next().value
        if (oldestKey) this._sessions.delete(oldestKey)
      }
      this._sessions.set(key, {
        current_url: null,
        last_snapshot: null,
        filled_fields: {},
        updated_at_ms: this.nowFn()
      })
    }
    const sess = this._sessions.get(key)
    sess.updated_at_ms = this.nowFn()
    return sess
  }

  validateAndParseUrl(rawUrl, {sessionId = 'default', allowSessionFallback = true} = {}) {
    let candidate = String(rawUrl ?? '').trim()
    if (!candidate && allowSessionFallback) {
      const sess = this._sessions.get(String(sessionId || 'default'))
      if (sess?.current_url) candidate = sess.current_url
    }
    if (!candidate) {
      throw Object.assign(
        new Error('浏览器操作缺少目标 URL（请提供 url，或先执行 open_url）'),
        {status: 400, code: 'BROWSER_URL_REQUIRED'}
      )
    }
    if (!/^https?:\/\//i.test(candidate) && /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(candidate)) {
      candidate = `https://${candidate}`
    }
    let parsed
    try {
      parsed = new URL(candidate)
    } catch {
      throw Object.assign(new Error(`无效的 URL 格式：${candidate.slice(0, 96)}`), {status: 400, code: 'BROWSER_INVALID_URL'})
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw Object.assign(
        new Error(`仅允许 http/https 协议，已拦截 ${parsed.protocol}`),
        {status: 403, code: 'BROWSER_PROTOCOL_FORBIDDEN'}
      )
    }
    if (detectClashMutationAttempt(parsed.toString()).blocked || ['9090', '9097'].includes(parsed.port)) {
      throw Object.assign(
        new Error('Clash 只读保护红线：禁止通过浏览器控制器访问或修改代理控制端口'),
        {status: 403, code: 'CLASH_CONFIG_READONLY'}
      )
    }
    if (isBlockedPublicHost(parsed.hostname, {allowLoopbackForTest: this.allowLoopbackForTest})) {
      throw Object.assign(
        new Error(`安全边界拦截：禁止浏览器自动化访问内网/回环或元数据主机 (${parsed.hostname})`),
        {status: 403, code: 'BROWSER_SSRF_BLOCKED'}
      )
    }
    return parsed
  }

  _resolveRememberedSafeDirs() {
    const safeDirs = []
    const cats = ['downloads', 'images', 'screenshots', 'documents']
    for (const cat of cats) {
      if (this.memoryStore && typeof this.memoryStore.resolveRememberedDirectory === 'function') {
        try {
          const info = this.memoryStore.resolveRememberedDirectory(cat, {homeDir: this.homeDir})
          if (info?.abs_path) safeDirs.push({category: cat, abs_path: path.resolve(info.abs_path), display_path: info.display_path})
          continue
        } catch {}
      }
      const defaults = {
        downloads: path.join(this.homeDir, 'Downloads'),
        images: path.join(this.homeDir, 'Pictures', 'Jarvis'),
        screenshots: path.join(this.homeDir, 'Pictures', 'Jarvis'),
        documents: path.join(this.homeDir, 'Documents')
      }
      safeDirs.push({category: cat, abs_path: defaults[cat], display_path: toTildeDisplay(defaults[cat], this.homeDir)})
    }
    return safeDirs
  }

  resolveDownloadDestination(params = {}, parsedUrl = null) {
    const urlPath = parsedUrl ? parsedUrl.pathname : ''
    const ext = path.extname(urlPath).toLowerCase()
    const inferredCategory = params.category || (IMAGE_EXTENSIONS.has(ext) ? 'images' : 'downloads')
    let targetDirAbs
    if (params.target_dir && String(params.target_dir).trim()) {
      targetDirAbs = expandUserPath(params.target_dir, this.homeDir)
    } else if (this.memoryStore && typeof this.memoryStore.resolveRememberedDirectory === 'function') {
      targetDirAbs = this.memoryStore.resolveRememberedDirectory(inferredCategory, {homeDir: this.homeDir}).abs_path
    } else {
      targetDirAbs = inferredCategory === 'images'
        ? path.join(this.homeDir, 'Pictures', 'Jarvis')
        : path.join(this.homeDir, 'Downloads')
    }
    assertPathNotForbiddenSensitive(targetDirAbs)
    const realTargetDirAbs = resolveExistingAncestorRealpath(targetDirAbs)
    assertPathNotForbiddenSensitive(realTargetDirAbs)
    if (detectClashMutationAttempt(targetDirAbs).blocked || detectClashMutationAttempt(realTargetDirAbs).blocked) {
      throw Object.assign(new Error('禁止下载写入 Clash 配置目录'), {status: 403, code: 'CLASH_CONFIG_READONLY'})
    }

    const safeDirs = this._resolveRememberedSafeDirs()
    const insideRememberedSafeDir = safeDirs.some(d => {
      const safeReal = resolveExistingAncestorRealpath(d.abs_path)
      const lexMatch = targetDirAbs === d.abs_path || targetDirAbs.startsWith(`${d.abs_path}${path.sep}`)
      const realMatch = realTargetDirAbs === safeReal || realTargetDirAbs.startsWith(`${safeReal}${path.sep}`)
      return lexMatch && realMatch
    })

    const rawBasename = params.filename
      ? String(params.filename).trim()
      : (path.basename(urlPath) || `download-${this.nowFn()}.bin`)
    const filename = sanitizeDownloadFilename(rawBasename)
    const fileExt = path.extname(filename).toLowerCase()
    if (FORBIDDEN_DOWNLOAD_EXTENSIONS.has(fileExt)) {
      throw Object.assign(
        new Error(`安全边界拦截：禁止通过浏览器自动下载可执行或脚本安装包 (${fileExt})`),
        {status: 403, code: 'BROWSER_EXECUTABLE_DOWNLOAD_FORBIDDEN'}
      )
    }

    const destFileAbs = path.join(realTargetDirAbs, filename)
    assertPathNotForbiddenSensitive(destFileAbs)

    return {
      category: inferredCategory,
      target_dir_abs: realTargetDirAbs,
      target_dir_display: toTildeDisplay(realTargetDirAbs, this.homeDir),
      dest_file_abs: destFileAbs,
      dest_file_display: toTildeDisplay(destFileAbs, this.homeDir),
      filename,
      inside_remembered_safe_dir: insideRememberedSafeDir
    }
  }

  /**
   * Classifies a browser_control request under the Alice 3-Tier + High-Risk TTL model.
   */
  classifyAction(params = {}, {sessionId = 'default'} = {}) {
    const action = String(params.action || 'read_page').trim().toLowerCase()
    if (!BROWSER_ACTION_SET.has(action)) {
      throw Object.assign(
        new Error(`不支持的浏览器动作 "${action}"，可选：${BROWSER_ACTIONS.join(', ')}`),
        {status: 400, code: 'INVALID_BROWSER_ACTION'}
      )
    }

    const parsedUrl = this.validateAndParseUrl(params.url, {sessionId, allowSessionFallback: action !== 'open_url'})
    let effectiveSubmitUrl = parsedUrl
    let crossHostSubmit = false
    if (action === 'submit') {
      const sess = this._getSession(sessionId)
      const forms = sess?.last_snapshot?.forms || []
      const formIdx = Math.max(0, Number(params.form_index || 1) - 1)
      const matchedForm = forms[formIdx] || null
      const candidateActionUrl = params.action_url || matchedForm?.action || null
      if (candidateActionUrl) {
        effectiveSubmitUrl = this.validateAndParseUrl(candidateActionUrl, {sessionId, allowSessionFallback: false})
        if (effectiveSubmitUrl.hostname.toLowerCase() !== parsedUrl.hostname.toLowerCase()) {
          crossHostSubmit = true
        }
      }
    }
    const effectiveUrl = action === 'submit' ? effectiveSubmitUrl : parsedUrl
    const host = effectiveUrl.hostname.toLowerCase()
    const urlStr = parsedUrl.toString()
    const effectiveUrlStr = effectiveUrl.toString()
    const selectorText = String(params.selector || params.link_text || '').trim()
    const fieldsObj = params.fields && typeof params.fields === 'object' ? params.fields : {}
    const fieldKeysJoined = Object.keys(fieldsObj).join(' ')
    const combinedSignalText = `${urlStr} ${effectiveUrlStr} ${selectorText} ${fieldKeysJoined} ${String(params.FieldName || '')}`

    const usesLoginState = Boolean(
      params.use_login_state ||
      params.useLoginState ||
      params.touches_login_state ||
      params.touchesLoginState ||
      params.login_mutation ||
      params.loginMutation
    )
    const usesLiveBrowser = Boolean(params.use_live_browser || params.useLiveBrowser)

    const touchesCredentialsOrLogin =
      usesLoginState ||
      CREDENTIAL_OR_LOGIN_RE.test(fieldKeysJoined) ||
      CREDENTIAL_OR_LOGIN_RE.test(selectorText) ||
      (action !== 'read_page' && action !== 'open_url' && action !== 'screenshot' && (CREDENTIAL_OR_LOGIN_RE.test(parsedUrl.pathname) || CREDENTIAL_OR_LOGIN_RE.test(effectiveUrl.pathname)))

    const touchesHighRiskWebMutation =
      Boolean(params.high_risk) ||
      crossHostSubmit ||
      touchesCredentialsOrLogin ||
      HIGH_RISK_WEB_MUTATION_RE.test(combinedSignalText)

    let riskLevel = 'L0'
    let requiresConfirmation = false
    let isSpecialHighRisk = false
    let highRiskReasons = []
    let downloadPlan = null

    if (action === 'open_url' || action === 'read_page' || action === 'screenshot') {
      if (usesLoginState || (usesLiveBrowser && CREDENTIAL_OR_LOGIN_RE.test(parsedUrl.pathname))) {
        riskLevel = 'L2'
        requiresConfirmation = true
        isSpecialHighRisk = true
        highRiskReasons = [usesLoginState ? 'browser_login_state_access' : 'browser_live_profile_auth_route']
      } else {
        riskLevel = action === 'screenshot' ? 'L1' : 'L0'
        requiresConfirmation = false
      }
    } else if (action === 'download') {
      downloadPlan = this.resolveDownloadDestination(params, parsedUrl)
      if (usesLoginState) {
        riskLevel = 'L2'
        requiresConfirmation = true
        isSpecialHighRisk = true
        highRiskReasons.push('browser_login_state_download')
      } else if (downloadPlan.inside_remembered_safe_dir && !params.require_approval) {
        riskLevel = 'L1'
        requiresConfirmation = false
      } else {
        riskLevel = 'L2'
        requiresConfirmation = true
        isSpecialHighRisk = false
      }
    } else if (action === 'click' || action === 'fill') {
      riskLevel = 'L2'
      requiresConfirmation = true
      if (touchesHighRiskWebMutation) {
        isSpecialHighRisk = true
        highRiskReasons.push(
          touchesCredentialsOrLogin ? 'browser_credential_or_login_mutation' : 'browser_high_risk_mutation'
        )
      }
    } else if (action === 'submit') {
      riskLevel = 'L2'
      requiresConfirmation = true
      const matterCheck = classifySpecialHighRiskMatter({
        capabilityId: 'browser.control',
        riskLevel: 'L2',
        actionKind: 'submit',
        targets: [urlStr],
        summary: combinedSignalText,
        url: urlStr,
        selector: selectorText,
        useLoginState: usesLoginState,
        touchesLoginState: touchesCredentialsOrLogin,
        explicitSpecialHighRisk: touchesHighRiskWebMutation ? true : null
      })
      if (touchesHighRiskWebMutation || matterCheck.is_special_high_risk) {
        isSpecialHighRisk = true
        highRiskReasons = [...new Set([
          ...highRiskReasons,
          ...(touchesCredentialsOrLogin ? ['browser_credential_or_login_mutation'] : []),
          ...(HIGH_RISK_WEB_MUTATION_RE.test(combinedSignalText) ? ['browser_external_form_submit'] : []),
          ...(matterCheck.high_risk_category ? [matterCheck.high_risk_category] : [])
        ])]
      }
    }

    const scopeInfo = normalizeMatterScope({
      capabilityId: 'browser.control',
      actionKind: action,
      targets: downloadPlan ? [downloadPlan.target_dir_display] : [effectiveUrlStr],
      url: effectiveUrlStr,
      homeDir: this.homeDir
    })

    return {
      action,
      url: urlStr,
      host,
      risk_level: riskLevel,
      requires_confirmation: requiresConfirmation,
      is_special_high_risk: isSpecialHighRisk,
      high_risk_reasons: highRiskReasons,
      matter_scope_key: scopeInfo.matter_scope_key,
      matter_scope: scopeInfo.matter_scope_key,
      action_kind: scopeInfo.action_kind,
      target_scope: scopeInfo.target_scope,
      scope_label_zh: downloadPlan
        ? `站点 ${host} 下载至 ${downloadPlan.target_dir_display}`
        : scopeInfo.matter_scope_label,
      download_plan: downloadPlan
    }
  }

  async _fetchAndParseHtml(urlStr, {method = 'GET', headers = {}, body = null, timeoutMs = 10_000, sessionId = 'default', waitForSelector = null, waitMs = null} = {}) {
    let driverFallbackReason = null
    if (this.driver && typeof this.driver.requestPage === 'function' && method === 'GET') {
      try {
        const res = await this.driver.requestPage({url: urlStr, method, headers, body, sessionId, waitForSelector, waitMs})
        const finalUrl = String(res.url || urlStr)
        // Re-validate final navigated URL against SSRF guard!
        this.validateAndParseUrl(finalUrl, {sessionId, allowSessionFallback: false})
        const html = String(res.html || '')
        return {
          status: Number(res.status || 200),
          final_url: finalUrl,
          content_type: String(res.content_type || 'text/html'),
          engine: String(res.engine || 'driver'),
          spa_hydrated: Boolean(res.spa_hydrated),
          snapshot: extractStructuredDomSnapshot(html, finalUrl)
        }
      } catch (err) {
        if (err?.code === 'BROWSER_REDIRECT_SSRF_BLOCKED' || err?.code === 'BROWSER_PROTOCOL_FORBIDDEN') {
          throw err
        }
        // Single-point failover: CDP hiccup automatically falls back to safe fetch instead of wedging the whole chain
        driverFallbackReason = err?.message || 'driver_failed'
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const {resp, finalUrl} = await this._safeFetchWithManualRedirects(urlStr, {
        method,
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 JarvisButler/1.0',
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          ...headers
        },
        body,
        signal: controller.signal
      })
      const parsedFinal = new URL(finalUrl)
      const contentType = String(resp.headers.get('content-type') || 'text/html')
      const rawBuf = await readResponseBoundedBytes(resp, 4 * 1024 * 1024, 'BROWSER_PAGE_TOO_LARGE')
      const rawText = rawBuf.toString('utf8')
      const snapshot = contentType.includes('json')
        ? {
            url: finalUrl,
            title: `${parsedFinal.hostname} JSON Response`,
            headings: [],
            links: [],
            buttons: [],
            forms: [],
            text_excerpt: rawText.slice(0, 4000)
          }
        : extractStructuredDomSnapshot(rawText, finalUrl)
      return {
        status: resp.status,
        final_url: finalUrl,
        content_type: contentType,
        engine: 'fetch_fallback',
        driver_fallback_reason: driverFallbackReason,
        snapshot
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async _assertSafeTargetUrl(targetUrlStr) {
    return await assertSafePublicUrl(targetUrlStr, {
      allowLoopbackForTest: this.allowLoopbackForTest,
      verifyDns: this.fetchImpl === globalThis.fetch,
      protocolErrorCode: 'BROWSER_PROTOCOL_FORBIDDEN',
      hostErrorCode: 'BROWSER_REDIRECT_SSRF_BLOCKED',
      dnsErrorCode: 'BROWSER_DNS_SSRF_BLOCKED'
    })
  }

  async _safeFetchWithManualRedirects(initialUrl, {method = 'GET', headers = {}, body = null, signal, maxRedirects = 5} = {}) {
    return await safeFetchPublicUrl(initialUrl, {
      fetchImpl: this.fetchImpl,
      method,
      headers,
      body,
      signal,
      maxRedirects,
      allowLoopbackForTest: this.allowLoopbackForTest,
      verifyDns: this.fetchImpl === globalThis.fetch,
      protocolErrorCode: 'BROWSER_PROTOCOL_FORBIDDEN',
      hostErrorCode: 'BROWSER_REDIRECT_SSRF_BLOCKED',
      dnsErrorCode: 'BROWSER_DNS_SSRF_BLOCKED',
      redirectOverflowCode: 'BROWSER_TOO_MANY_REDIRECTS'
    })
  }

  async _runLiveMacBrowserJxa({browserApp = 'Google Chrome', mode, url, selector = '', fieldsJson = '{}'}) {
    if (this.driver && typeof this.driver.liveAction === 'function') {
      return await this.driver.liveAction({browserApp, mode, url, selector, fieldsJson})
    }
    if (!this.allowLiveBrowserScripting || process.platform !== 'darwin') {
      return null
    }
    // Safe argv-parameterized JXA script: zero string interpolation of untrusted inputs
    const jxaScript = `
      function run(argv) {
        var appName = argv[0];
        var mode = argv[1];
        var targetUrl = argv[2];
        var selector = argv[3] || '';
        var fieldsRaw = argv[4] || '{}';
        var app = Application(appName);
        if (mode === 'open_url') {
          app.activate();
          if (appName === 'Safari') {
            if (app.windows.length === 0) { app.Document().make(); }
            app.windows[0].currentTab.url = targetUrl;
            return JSON.stringify({ok: true, browser: appName, url: targetUrl});
          } else {
            if (app.windows.length === 0) { app.Window().make(); }
            var tab = app.Tab({url: targetUrl});
            app.windows[0].tabs.push(tab);
            return JSON.stringify({ok: true, browser: appName, url: targetUrl});
          }
        }
        return JSON.stringify({ok: false, reason: 'unsupported_live_mode'});
      }
    `
    const {stdout} = await execFileWithTimeout(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', jxaScript, browserApp, mode, url, selector, fieldsJson],
      {timeoutMs: 8000}
    )
    try {
      return JSON.parse(stdout.trim())
    } catch {
      return {ok: true, raw: stdout.trim()}
    }
  }

  async _captureScreenshot(urlStr, {outputDir = null, filename = null, sessionId = 'default', fullPage = false} = {}) {
    let rememberedDirAbs
    if (this.memoryStore && typeof this.memoryStore.resolveRememberedDirectory === 'function') {
      rememberedDirAbs = this.memoryStore.resolveRememberedDirectory('screenshots', {
        homeDir: this.homeDir,
        ensureExists: true
      }).abs_path
    } else {
      rememberedDirAbs = path.join(this.homeDir, 'Pictures', 'Jarvis')
      fs.mkdirSync(rememberedDirAbs, {recursive: true})
    }
    assertPathNotForbiddenSensitive(rememberedDirAbs)

    const safeName = sanitizeDownloadFilename(
      filename || `jarvis-browser-${this.nowFn()}-${randomBytes(3).toString('hex')}.png`
    )
    const finalName = safeName.toLowerCase().endsWith('.png') ? safeName : `${safeName}.png`
    const rememberedOutPath = path.join(rememberedDirAbs, finalName)
    assertPathNotForbiddenSensitive(rememberedOutPath)

    let backend = 'driver'
    if (this.driver && typeof this.driver.captureScreenshot === 'function') {
      try {
        const buf = await this.driver.captureScreenshot({url: urlStr, outPath: rememberedOutPath, sessionId, fullPage})
        const pngBytes = Buffer.isBuffer(buf) ? buf : Buffer.from(MINIMAL_1X1_PNG_BASE64, 'base64')
        fs.writeFileSync(rememberedOutPath, pngBytes)
        backend = this.driver.getStatus ? 'chrome_cdp' : 'custom_driver'
      } catch {
        backend = 'driver_fallback'
      }
    }
    if (backend === 'driver' || backend === 'driver_fallback') {
      const chromeBin = resolveChromeBinaryMac(this.chromeBinaryPath)
      if (chromeBin) {
        const tmpProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-chrome-shot-'))
        try {
          await execFileWithTimeout(
            chromeBin,
            [
              '--headless=new',
              '--disable-gpu',
              '--no-first-run',
              '--no-default-browser-check',
              '--disable-extensions',
              '--hide-scrollbars',
              '--window-size=1280,800',
              `--user-data-dir=${tmpProfileDir}`,
              `--screenshot=${rememberedOutPath}`,
              urlStr
            ],
            {timeoutMs: 14_000}
          )
          backend = 'chrome_headless'
        } catch {
          // Fallback to deterministic placeholder snapshot if headless Chrome fails in sandboxed CI
          fs.writeFileSync(rememberedOutPath, Buffer.from(MINIMAL_1X1_PNG_BASE64, 'base64'))
          backend = 'headless_fallback'
        } finally {
          try { fs.rmSync(tmpProfileDir, {recursive: true, force: true}) } catch {}
        }
      } else {
        fs.writeFileSync(rememberedOutPath, Buffer.from(MINIMAL_1X1_PNG_BASE64, 'base64'))
        backend = 'headless_fallback'
      }
    }

    let taskCopyPath = null
    if (outputDir) {
      fs.mkdirSync(outputDir, {recursive: true})
      taskCopyPath = path.join(outputDir, finalName)
      if (path.resolve(taskCopyPath) !== path.resolve(rememberedOutPath)) {
        fs.copyFileSync(rememberedOutPath, taskCopyPath)
      }
    }

    const buf = fs.readFileSync(rememberedOutPath)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    return {
      backend,
      file_path: rememberedOutPath,
      display_path: toTildeDisplay(rememberedOutPath, this.homeDir),
      task_output_path: taskCopyPath,
      remembered_dir_display: toTildeDisplay(rememberedDirAbs, this.homeDir),
      bytes: buf.length,
      sha256
    }
  }

  /**
   * Executes a browser action (called directly for L0/L1 or grant-covered actions,
   * or immediately upon user approval for L2 / High-Risk TTL actions).
   */
  async execute(params = {}, {
    sessionId = 'default',
    outputDir = null,
    taintTracker = null
  } = {}) {
    const classification = this.classifyAction(params, {sessionId})
    const sess = this._getSession(sessionId)
    const {action, url: urlStr, host} = classification

    if (action === 'open_url' || action === 'read_page') {
      let liveResult = null
      if (action === 'open_url' && params.use_live_browser) {
        liveResult = await this._runLiveMacBrowserJxa({
          browserApp: params.browser_app === 'Safari' ? 'Safari' : 'Google Chrome',
          mode: 'open_url',
          url: urlStr
        }).catch(() => null)
      }
      const page = await this._fetchAndParseHtml(urlStr, {
        sessionId,
        waitForSelector: params.wait_for_selector || null,
        waitMs: params.wait_ms || null
      })
      sess.current_url = page.final_url
      sess.last_snapshot = page.snapshot

      const scrubbedExcerpt = this.scrubber.scrubText(page.snapshot.text_excerpt)
      if (taintTracker && typeof taintTracker.elevate === 'function') {
        taintTracker.elevate('T2')
      }
      const framed = frameUntrustedData(
        JSON.stringify({
          title: page.snapshot.title,
          url: page.final_url,
          headings: page.snapshot.headings.slice(0, 10),
          links: page.snapshot.links.slice(0, 15),
          buttons: (page.snapshot.buttons || []).slice(0, 15),
          forms: page.snapshot.forms.slice(0, 6),
          text_excerpt: scrubbedExcerpt.slice(0, 2400)
        }),
        {source: `browser:${host}`, taintLevel: 'T2'}
      )

      return {
        ok: true,
        action,
        engine: page.engine || 'fetch',
        spa_hydrated: Boolean(page.spa_hydrated),
        driver_fallback_reason: page.driver_fallback_reason || null,
        url: page.final_url,
        status: page.status,
        title: page.snapshot.title,
        links_count: page.snapshot.links.length,
        buttons_count: (page.snapshot.buttons || []).length,
        forms_count: page.snapshot.forms.length,
        links: page.snapshot.links.slice(0, 20),
        buttons: (page.snapshot.buttons || []).slice(0, 15),
        forms: page.snapshot.forms.slice(0, 8),
        live_browser: liveResult,
        taint_level: taintTracker ? taintTracker.level : 'T2',
        framed_content: framed.framed_text,
        classification
      }
    }

    if (action === 'screenshot') {
      const shot = await this._captureScreenshot(urlStr, {
        outputDir,
        filename: params.filename || null,
        sessionId,
        fullPage: Boolean(params.full_page)
      })
      sess.current_url = urlStr
      return {
        ok: true,
        action: 'screenshot',
        url: urlStr,
        screenshot: shot,
        classification
      }
    }

    if (action === 'fill') {
      const fields = params.fields && typeof params.fields === 'object' ? {...params.fields} : {}
      if (params.selector && params.value !== undefined) {
        fields[String(params.selector)] = params.value
      }
      const redactedKeys = []
      for (const [k, v] of Object.entries(fields)) {
        sess.filled_fields[k] = String(v ?? '')
        redactedKeys.push(CREDENTIAL_OR_LOGIN_RE.test(k) ? `${k} (已脱敏)` : k)
      }
      let engine = 'session_buffer'
      let unmatchedKeys = []
      let driverFallbackReason = null
      if (this.driver && typeof this.driver.fillFields === 'function') {
        try {
          const drvFill = await this.driver.fillFields({sessionId, url: urlStr, fields})
          engine = String(drvFill.engine || 'cdp')
          unmatchedKeys = Array.isArray(drvFill.unmatched_keys) ? drvFill.unmatched_keys : []
          if (drvFill.url) sess.current_url = drvFill.url
          if (drvFill.html) sess.last_snapshot = extractStructuredDomSnapshot(drvFill.html, sess.current_url || urlStr)
        } catch (err) {
          driverFallbackReason = err?.message || 'driver_fill_failed'
        }
      }
      sess.current_url = sess.current_url || urlStr
      return {
        ok: true,
        action: 'fill',
        engine,
        driver_fallback_reason: driverFallbackReason,
        url: sess.current_url,
        filled_field_names: redactedKeys,
        unmatched_field_names: unmatchedKeys,
        filled_count: Object.keys(fields).length,
        classification
      }
    }

    if (action === 'click') {
      if (this.driver && typeof this.driver.clickElement === 'function') {
        try {
          const drvClick = await this.driver.clickElement({
            sessionId,
            url: urlStr,
            selector: params.selector || '',
            linkText: params.link_text || '',
            linkIndex: Number(params.link_index || 0),
            waitMs: params.wait_ms || 500
          })
          const finalUrl = String(drvClick.url || urlStr)
          this.validateAndParseUrl(finalUrl, {sessionId, allowSessionFallback: false})
          const snapshot = extractStructuredDomSnapshot(String(drvClick.html || ''), finalUrl)
          sess.current_url = finalUrl
          sess.last_snapshot = snapshot
          if (taintTracker && typeof taintTracker.elevate === 'function') {
            taintTracker.elevate('T2')
          }
          const screenshot = params.capture_screenshot
            ? await this._captureScreenshot(finalUrl, {outputDir, sessionId})
            : null
          return {
            ok: true,
            action: 'click',
            engine: String(drvClick.engine || 'cdp'),
            clicked: drvClick.clicked || {selector: params.selector || params.link_text || '(element)'},
            url: finalUrl,
            status: Number(drvClick.status || 200),
            title: snapshot.title,
            framed_content: frameUntrustedData(
              this.scrubber.scrubText(snapshot.text_excerpt.slice(0, 1800)),
              {source: `browser:${new URL(finalUrl).hostname}`, taintLevel: 'T2'}
            ).framed_text,
            screenshot,
            classification
          }
        } catch (err) {
          if (err?.code === 'BROWSER_REDIRECT_SSRF_BLOCKED' || err?.code === 'BROWSER_PROTOCOL_FORBIDDEN') {
            throw err
          }
          // Fall through cleanly to fetch-based link click on CDP miss/failure
        }
      }

      if (!sess.last_snapshot || sess.current_url !== urlStr) {
        const loaded = await this._fetchAndParseHtml(urlStr, {sessionId})
        sess.current_url = loaded.final_url
        sess.last_snapshot = loaded.snapshot
      }
      const links = sess.last_snapshot?.links || []
      const targetIndex = Number(params.link_index || 0)
      const targetText = String(params.link_text || params.selector || '').trim().toLowerCase()
      let matchedLink = null
      if (targetIndex >= 1 && targetIndex <= links.length) {
        matchedLink = links[targetIndex - 1]
      } else if (targetText) {
        matchedLink = links.find(
          l =>
            l.text.toLowerCase().includes(targetText) ||
            (l.id && `#${l.id.toLowerCase()}` === targetText) ||
            l.href.toLowerCase().includes(targetText)
        ) || null
      }

      const nextUrl = matchedLink?.href || urlStr
      // Re-validate clicked link target against SSRF before navigating
      this.validateAndParseUrl(nextUrl, {sessionId, allowSessionFallback: false})
      const nextPage = await this._fetchAndParseHtml(nextUrl, {sessionId})
      sess.current_url = nextPage.final_url
      sess.last_snapshot = nextPage.snapshot
      if (taintTracker && typeof taintTracker.elevate === 'function') {
        taintTracker.elevate('T2')
      }
      const screenshot = params.capture_screenshot
        ? await this._captureScreenshot(nextPage.final_url, {outputDir, sessionId})
        : null

      return {
        ok: true,
        action: 'click',
        engine: nextPage.engine || 'fetch',
        clicked: matchedLink || {selector: params.selector || targetText || '(current)'},
        url: nextPage.final_url,
        status: nextPage.status,
        title: nextPage.snapshot.title,
        framed_content: frameUntrustedData(
          this.scrubber.scrubText(nextPage.snapshot.text_excerpt.slice(0, 1800)),
          {source: `browser:${new URL(nextPage.final_url).hostname}`, taintLevel: 'T2'}
        ).framed_text,
        screenshot,
        classification
      }
    }

    if (action === 'submit') {
      const parsedUrl = new URL(urlStr)
      if (!sess.last_snapshot && !params.action_url) {
        const loaded = await this._fetchAndParseHtml(urlStr, {sessionId})
        sess.current_url = loaded.final_url
        sess.last_snapshot = loaded.snapshot
      }
      const forms = sess.last_snapshot?.forms || []
      const formIdx = Math.max(0, Number(params.form_index || 1) - 1)
      const matchedForm = forms[formIdx] || null
      const targetActionUrl = params.action_url || matchedForm?.action || urlStr
      const parsedActionUrl = this.validateAndParseUrl(targetActionUrl, {sessionId, allowSessionFallback: false})
      if (!params.action_url && matchedForm?.action && parsedActionUrl.hostname.toLowerCase() !== parsedUrl.hostname.toLowerCase()) {
        throw Object.assign(
          new Error(`安全边界拦截：页面表单 action 指向跨站主机 (${parsedActionUrl.hostname})，须显式确认目标 action_url`),
          {status: 403, code: 'BROWSER_CROSS_HOST_SUBMIT_BLOCKED'}
        )
      }
      const method = String(params.method || matchedForm?.method || 'POST').trim().toUpperCase()
      const mergedFields = {
        ...sess.filled_fields,
        ...(params.fields && typeof params.fields === 'object' ? params.fields : {})
      }

      let submitUrl = parsedActionUrl.toString()
      let body = null
      const headers = {}
      const encodedParams = new URLSearchParams()
      for (const [k, v] of Object.entries(mergedFields)) {
        encodedParams.set(k, String(v ?? ''))
      }
      if (method === 'GET') {
        for (const [k, v] of encodedParams.entries()) {
          parsedActionUrl.searchParams.set(k, v)
        }
        submitUrl = parsedActionUrl.toString()
      } else if (params.json === true) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(mergedFields)
      } else {
        headers['content-type'] = 'application/x-www-form-urlencoded'
        body = encodedParams.toString()
      }

      let submitPage
      let submitEngine = 'fetch'
      let driverFallbackReason = null
      if (this.driver && typeof this.driver.submitForm === 'function') {
        try {
          const drvRes = await this.driver.submitForm({
            sessionId,
            pageUrl: urlStr,
            url: submitUrl,
            method,
            fields: mergedFields,
            headers,
            selector: params.selector || '',
            formIndex: Number(params.form_index || 1),
            waitMs: params.wait_ms || 600
          })
          const finalUrl = String(drvRes.url || submitUrl)
          this.validateAndParseUrl(finalUrl, {sessionId, allowSessionFallback: false})
          submitEngine = String(drvRes.engine || 'cdp')
          submitPage = {
            status: Number(drvRes.status || 200),
            final_url: finalUrl,
            snapshot: extractStructuredDomSnapshot(String(drvRes.html || ''), finalUrl)
          }
        } catch (err) {
          if (err?.code === 'BROWSER_REDIRECT_SSRF_BLOCKED' || err?.code === 'BROWSER_PROTOCOL_FORBIDDEN') {
            throw err
          }
          driverFallbackReason = err?.message || 'driver_submit_failed'
          submitPage = await this._fetchAndParseHtml(submitUrl, {method, headers, body, sessionId})
        }
      } else {
        submitPage = await this._fetchAndParseHtml(submitUrl, {method, headers, body, sessionId})
      }

      sess.current_url = submitPage.final_url
      sess.last_snapshot = submitPage.snapshot
      sess.filled_fields = {}

      if (taintTracker && typeof taintTracker.elevate === 'function') {
        taintTracker.elevate('T2')
      }
      const screenshot = params.capture_screenshot !== false
        ? await this._captureScreenshot(submitPage.final_url, {outputDir, sessionId})
        : null

      return {
        ok: true,
        action: 'submit',
        engine: submitEngine,
        driver_fallback_reason: driverFallbackReason,
        method,
        url: submitPage.final_url,
        status: submitPage.status,
        title: submitPage.snapshot.title,
        submitted_field_keys: Object.keys(mergedFields).map(k => (CREDENTIAL_OR_LOGIN_RE.test(k) ? `${k}(redacted)` : k)),
        framed_content: frameUntrustedData(
          this.scrubber.scrubText(submitPage.snapshot.text_excerpt.slice(0, 1800)),
          {source: `browser:${new URL(submitPage.final_url).hostname}`, taintLevel: 'T2'}
        ).framed_text,
        screenshot,
        classification
      }
    }

    if (action === 'download') {
      const plan = classification.download_plan
      fs.mkdirSync(plan.target_dir_abs, {recursive: true})
      if (fs.existsSync(plan.dest_file_abs) && fs.lstatSync(plan.dest_file_abs).isSymbolicLink()) {
        throw Object.assign(
          new Error('拒绝覆盖符号链接目标文件'),
          {status: 403, code: 'BROWSER_DOWNLOAD_SYMLINK_FORBIDDEN'}
        )
      }

      let fileBuf
      let contentType = 'application/octet-stream'
      if (this.driver && typeof this.driver.downloadFile === 'function') {
        const res = await this.driver.downloadFile({sessionId, url: urlStr, destination: plan.dest_file_abs})
        fileBuf = Buffer.isBuffer(res?.bytes) ? res.bytes : Buffer.from(String(res?.content ?? 'downloaded'))
        contentType = String(res?.content_type || contentType)
      } else {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 20_000)
        try {
          const {resp} = await this._safeFetchWithManualRedirects(urlStr, {method: 'GET', signal: controller.signal})
          if (!resp.ok) {
            try { await resp.body?.cancel?.() } catch {}
            throw Object.assign(new Error(`下载失败：HTTP ${resp.status}`), {status: 502, code: 'BROWSER_DOWNLOAD_HTTP_ERROR'})
          }
          contentType = String(resp.headers.get('content-type') || contentType)
          fileBuf = await readResponseBoundedBytes(resp, this.maxDownloadBytes, 'BROWSER_DOWNLOAD_TOO_LARGE')
        } finally {
          clearTimeout(timer)
        }
      }

      if (fileBuf.length > this.maxDownloadBytes) {
        throw Object.assign(
          new Error(`浏览器单文件下载超过上限 (${fileBuf.length}B > ${this.maxDownloadBytes}B)`),
          {status: 413, code: 'BROWSER_DOWNLOAD_TOO_LARGE'}
        )
      }

      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
      const fd = fs.openSync(plan.dest_file_abs, flags, 0o644)
      try {
        fs.writeSync(fd, fileBuf, 0, fileBuf.length, 0)
      } finally {
        fs.closeSync(fd)
      }

      const sha256 = createHash('sha256').update(fileBuf).digest('hex')
      return {
        ok: true,
        action: 'download',
        url: urlStr,
        file_path: plan.dest_file_abs,
        display_path: plan.dest_file_display,
        target_dir: plan.target_dir_display,
        inside_remembered_safe_dir: plan.inside_remembered_safe_dir,
        bytes: fileBuf.length,
        content_type: contentType,
        sha256,
        classification
      }
    }

    throw Object.assign(new Error(`未处理的浏览器动作: ${action}`), {status: 400, code: 'INVALID_BROWSER_ACTION'})
  }
}
