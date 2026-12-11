import {spawn} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {buildCleanSubprocessEnv} from './security-firewall.mjs'
import {readResponseBoundedBytes, safeFetchPublicUrl} from './safe-net.mjs'

const CHROME_MAC_CANDIDATES = Object.freeze([
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
])

export function resolveCdpChromeBinary(explicitPath = null) {
  const candidates = explicitPath ? [explicitPath, ...CHROME_MAC_CANDIDATES] : CHROME_MAC_CANDIDATES
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      if (fs.statSync(p).isFile()) return p
    } catch {}
  }
  return null
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function killProcessGroupSafe(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }, 500).unref?.()
}

/**
 * Minimal, zero-dependency Chrome DevTools Protocol (CDP) client built on Node 22 native WebSocket.
 */
class CdpConnection {
  constructor(wsUrl, {connectTimeoutMs = 8000} = {}) {
    this.wsUrl = wsUrl
    this.connectTimeoutMs = connectTimeoutMs
    this._ws = null
    this._nextId = 1
    this._pending = new Map()
    this._eventListeners = new Set()
    this._closed = false
  }

  async connect() {
    if (typeof globalThis.WebSocket !== 'function') {
      throw new Error('Node 22 native WebSocket unavailable for CDP')
    }
    await new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(this.wsUrl)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { ws.close() } catch {}
        reject(new Error(`CDP WebSocket connect timeout (${this.wsUrl})`))
      }, this.connectTimeoutMs)

      ws.addEventListener('open', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this._ws = ws
        resolve()
      })
      ws.addEventListener('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`))
      })
      ws.addEventListener('message', ev => {
        let msg
        try {
          msg = JSON.parse(String(ev.data || ''))
        } catch {
          return
        }
        if (typeof msg.id === 'number') {
          const entry = this._pending.get(msg.id)
          if (entry) {
            this._pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.error) {
              entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
            } else {
              entry.resolve(msg.result || {})
            }
          }
        } else if (msg.method) {
          for (const listener of this._eventListeners) {
            try { listener(msg) } catch {}
          }
        }
      })
      ws.addEventListener('close', () => {
        this._closed = true
        for (const [, entry] of this._pending) {
          clearTimeout(entry.timer)
          entry.reject(new Error('CDP WebSocket closed'))
        }
        this._pending.clear()
      })
    })
  }

  get isOpen() {
    return Boolean(this._ws && !this._closed && this._ws.readyState === 1)
  }

  onEvent(fn) {
    this._eventListeners.add(fn)
    return () => this._eventListeners.delete(fn)
  }

  send(method, params = {}, {sessionId = null, timeoutMs = 15_000} = {}) {
    if (!this.isOpen) {
      return Promise.reject(new Error('CDP connection is not open'))
    }
    const id = this._nextId++
    const payload = {id, method, params}
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      this._pending.set(id, {resolve, reject, timer, method})
      try {
        this._ws.send(JSON.stringify(payload))
      } catch (err) {
        clearTimeout(timer)
        this._pending.delete(id)
        reject(err)
      }
    })
  }

  close() {
    this._closed = true
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP connection closed'))
    }
    this._pending.clear()
    this._eventListeners.clear()
    try { this._ws?.close() } catch {}
    this._ws = null
  }
}

/**
 * Zero-dependency real Chrome CDP Browser Driver for JarvisBrowserController.
 *
 * Design invariants:
 * - Lazy boot + 120s idle auto-shutdown => 0 MB idle RAM & 0% idle CPU.
 * - Reuses a dedicated persistent browser profile (`~/.jarvis/browser-profile`, 0700) so logged-in
 *   sessions survive across tasks without ever touching or extracting OS keychain passwords.
 * - Optionally attaches to an explicit user Chrome CDP URL (`JARVIS_CHROME_CDP_URL`) when enabled.
 * - Real JavaScript execution, SPA DOM hydration, React/Vue-safe input filling, native click/submit,
 *   real PNG screenshots, and cookie-authenticated SSRF-safe downloads.
 */
export class CdpBrowserDriver {
  constructor({
    homeDir = os.homedir(),
    chromeBinaryPath = null,
    cdpEndpoint = process.env.JARVIS_CHROME_CDP_URL || null,
    profileDir = null,
    headless = true,
    idleShutdownMs = 120_000,
    allowLoopbackForTest = false,
    fetchImpl = fetch,
    maxDownloadBytes = 64 * 1024 * 1024
  } = {}) {
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.chromeBinaryPath = chromeBinaryPath || null
    this.cdpEndpoint = cdpEndpoint ? String(cdpEndpoint).trim() : null
    this.profileDir = profileDir
      ? path.resolve(String(profileDir))
      : path.join(this.homeDir, '.jarvis', 'browser-profile')
    this.headless = headless !== false
    this.idleShutdownMs = Math.max(5_000, Number(idleShutdownMs) || 120_000)
    this.allowLoopbackForTest = Boolean(allowLoopbackForTest)
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : fetch
    this.maxDownloadBytes = Math.max(1024 * 1024, Number(maxDownloadBytes) || 64 * 1024 * 1024)

    this._proc = null
    this._conn = null
    this._connectingPromise = null
    this._mode = null // 'attached_live' | 'managed_chrome'
    this._browserVersion = null
    this._tabs = new Map() // sessionId -> { targetId, cdpSessionId, currentUrl }
    this._idleTimer = null
    this._closed = false
    this._usesTempProfile = false
    this._activeProfileDir = null
  }

  isAvailable() {
    if (this.cdpEndpoint) return true
    return Boolean(resolveCdpChromeBinary(this.chromeBinaryPath))
  }

  getStatus() {
    const bin = resolveCdpChromeBinary(this.chromeBinaryPath)
    return {
      available: Boolean(this.cdpEndpoint || bin),
      running: Boolean(this._conn?.isOpen),
      mode: this._mode,
      chrome_binary: bin ? path.basename(bin) : null,
      browser_version: this._browserVersion,
      profile_dir: this.profileDir,
      active_tabs: this._tabs.size,
      idle_shutdown_seconds: Math.round(this.idleShutdownMs / 1000)
    }
  }

  _touchIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    if (this._closed) return
    this._idleTimer = setTimeout(() => {
      this._shutdownBrowser().catch(() => {})
    }, this.idleShutdownMs)
    if (typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref()
    }
  }

  async _resolveExternalCdpWsUrl(endpoint) {
    if (!endpoint) return null
    if (/^wss?:\/\//i.test(endpoint)) return endpoint
    const base = endpoint.replace(/\/+$/, '')
    const resp = await this.fetchImpl(`${base}/json/version`, {signal: AbortSignal.timeout(2000)})
    if (!resp.ok) return null
    const info = await resp.json()
    return info?.webSocketDebuggerUrl || null
  }

  async _ensureConnected() {
    if (this._closed) throw new Error('CdpBrowserDriver is closed')
    if (this._conn?.isOpen) {
      this._touchIdleTimer()
      return this._conn
    }
    if (this._connectingPromise) return await this._connectingPromise

    this._connectingPromise = (async () => {
      // 1. Try explicit external Chrome CDP endpoint if configured (reuses user's running Chrome session)
      if (this.cdpEndpoint) {
        try {
          const wsUrl = await this._resolveExternalCdpWsUrl(this.cdpEndpoint)
          if (wsUrl) {
            const conn = new CdpConnection(wsUrl)
            await conn.connect()
            const ver = await conn.send('Browser.getVersion').catch(() => ({}))
            this._conn = conn
            this._mode = 'attached_live'
            this._browserVersion = ver?.product || null
            this._touchIdleTimer()
            return conn
          }
        } catch {}
      }

      // 2. Lazily launch real Chrome with persistent profile (~/.jarvis/browser-profile) & CDP port 0
      const chromeBin = resolveCdpChromeBinary(this.chromeBinaryPath)
      if (!chromeBin) {
        throw Object.assign(new Error('本机未检测到 Chrome / Chromium 浏览器'), {code: 'CDP_CHROME_NOT_FOUND'})
      }

      let profileToUse = this.profileDir
      try {
        fs.mkdirSync(profileToUse, {recursive: true, mode: 0o700})
        fs.chmodSync(profileToUse, 0o700)
        this._usesTempProfile = false
      } catch {
        profileToUse = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-cdp-profile-'))
        this._usesTempProfile = true
      }
      this._activeProfileDir = profileToUse

      const args = [
        ...(this.headless ? ['--headless=new'] : []),
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-popup-blocking',
        '--disable-gpu',
        '--window-size=1280,860',
        `--user-data-dir=${profileToUse}`,
        'about:blank'
      ]

      const proc = spawn(chromeBin, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildCleanSubprocessEnv(),
        windowsHide: true
      })

      let stderrBuf = ''
      const wsUrl = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          killProcessGroupSafe(proc.pid)
          reject(new Error(`启动 Chrome CDP 超时: ${stderrBuf.slice(-300)}`))
        }, 12_000)

        proc.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
        proc.once('exit', (code, signal) => {
          clearTimeout(timer)
          reject(new Error(`Chrome CDP 提前退出 (code=${code}, signal=${signal}): ${stderrBuf.slice(-300)}`))
        })
        proc.stderr?.on('data', chunk => {
          stderrBuf += chunk.toString('utf8')
          if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-4096)
          const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/)
          if (match) {
            clearTimeout(timer)
            resolve(match[1])
          }
        })
      })

      proc.unref?.()
      proc.once('exit', () => {
        if (this._proc === proc) {
          this._proc = null
          this._conn?.close()
          this._conn = null
          this._tabs.clear()
        }
      })

      const conn = new CdpConnection(wsUrl)
      await conn.connect()
      const ver = await conn.send('Browser.getVersion').catch(() => ({}))
      this._proc = proc
      this._conn = conn
      this._mode = 'managed_chrome'
      this._browserVersion = ver?.product || null
      this._touchIdleTimer()
      return conn
    })()

    try {
      return await this._connectingPromise
    } finally {
      this._connectingPromise = null
    }
  }

  async _ensureTab(sessionId = 'default') {
    const key = String(sessionId || 'default').slice(0, 96)
    const conn = await this._ensureConnected()
    const existing = this._tabs.get(key)
    if (existing) {
      try {
        // Quick liveness probe
        await conn.send('Runtime.evaluate', {expression: '1', returnByValue: true}, {sessionId: existing.cdpSessionId, timeoutMs: 2500})
        return {conn, tab: existing}
      } catch {
        this._tabs.delete(key)
      }
    }

    const {targetId} = await conn.send('Target.createTarget', {url: 'about:blank'})
    const {sessionId: cdpSessionId} = await conn.send('Target.attachToTarget', {targetId, flatten: true})
    await conn.send('Page.enable', {}, {sessionId: cdpSessionId})
    await conn.send('Runtime.enable', {}, {sessionId: cdpSessionId})
    await conn.send('Network.enable', {}, {sessionId: cdpSessionId})
    await conn.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false
    }, {sessionId: cdpSessionId}).catch(() => {})

    const tab = {targetId, cdpSessionId, currentUrl: 'about:blank'}
    this._tabs.set(key, tab)
    if (this._tabs.size > 12) {
      const oldestKey = this._tabs.keys().next().value
      if (oldestKey && oldestKey !== key) {
        const oldTab = this._tabs.get(oldestKey)
        this._tabs.delete(oldestKey)
        if (oldTab) {
          conn.send('Target.closeTarget', {targetId: oldTab.targetId}).catch(() => {})
        }
      }
    }
    return {conn, tab}
  }

  async _eval(conn, cdpSessionId, expression, {timeoutMs = 10_000, awaitPromise = true} = {}) {
    const res = await conn.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise
    }, {sessionId: cdpSessionId, timeoutMs})
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS evaluation failed'
      throw new Error(msg)
    }
    return res?.result?.value
  }

  async _navigateAndWait(conn, tab, url, {timeoutMs = 15_000, waitForSelector = null, waitMs = 450} = {}) {
    let httpStatus = 200
    let mainFrameId = null
    let loadFired = false
    let resolveLoad = null
    const loadPromise = new Promise(resolve => { resolveLoad = resolve })

    const off = conn.onEvent(msg => {
      if (msg.sessionId !== tab.cdpSessionId) return
      if (msg.method === 'Network.responseReceived' && msg.params?.type === 'Document') {
        const st = Number(msg.params?.response?.status)
        if (Number.isFinite(st) && st > 0) httpStatus = st
      }
      if (msg.method === 'Page.loadEventFired') {
        loadFired = true
        resolveLoad?.()
      }
      if (msg.method === 'Page.frameNavigated' && !msg.params?.frame?.parentId) {
        mainFrameId = msg.params?.frame?.id || mainFrameId
      }
    })

    try {
      const navRes = await conn.send('Page.navigate', {url}, {sessionId: tab.cdpSessionId, timeoutMs})
      if (navRes?.errorText) {
        throw new Error(`导航失败: ${navRes.errorText}`)
      }
      mainFrameId = navRes?.frameId || mainFrameId

      if (!loadFired) {
        await Promise.race([
          loadPromise,
          sleep(Math.min(timeoutMs, 10_000))
        ])
      }

      // Allow SPA JS hydration / dynamic fetch rendering to settle
      const settleMs = Math.max(150, Math.min(4000, Number(waitMs) || 450))
      if (waitForSelector) {
        const deadline = Date.now() + Math.min(timeoutMs, 8000)
        while (Date.now() < deadline) {
          const found = await this._eval(
            conn,
            tab.cdpSessionId,
            `Boolean(document.querySelector(${JSON.stringify(String(waitForSelector))}))`
          ).catch(() => false)
          if (found) break
          await sleep(150)
        }
      } else {
        await sleep(settleMs)
      }
    } finally {
      off()
    }

    const dom = await this._readRenderedDom(conn, tab)
    tab.currentUrl = dom.url || url
    return {
      url: dom.url || url,
      status: httpStatus,
      html: dom.html,
      title: dom.title,
      content_type: 'text/html; charset=utf-8',
      engine: 'cdp',
      cdp_mode: this._mode,
      spa_hydrated: true
    }
  }

  async _readRenderedDom(conn, tab) {
    const val = await this._eval(conn, tab.cdpSessionId, `(() => {
      const html = document.documentElement ? document.documentElement.outerHTML : '';
      return {
        url: String(window.location.href || ''),
        title: String(document.title || ''),
        readyState: String(document.readyState || ''),
        html: html.slice(0, 1500000)
      };
    })()`)
    return {
      url: String(val?.url || tab.currentUrl || ''),
      title: String(val?.title || ''),
      html: String(val?.html || '')
    }
  }

  async requestPage({url, sessionId = 'default', waitForSelector = null, waitMs = 450} = {}) {
    this._touchIdleTimer()
    const {conn, tab} = await this._ensureTab(sessionId)
    return await this._navigateAndWait(conn, tab, url, {waitForSelector, waitMs})
  }

  async fillFields({sessionId = 'default', url = null, fields = {}} = {}) {
    this._touchIdleTimer()
    const {conn, tab} = await this._ensureTab(sessionId)
    if (url && tab.currentUrl !== url) {
      await this._navigateAndWait(conn, tab, url)
    }

    const res = await this._eval(conn, tab.cdpSessionId, `((fieldMap) => {
      const setNativeValue = (el, value) => {
        const proto = el.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && typeof desc.set === 'function') {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      };

      const findField = (key) => {
        const k = String(key || '').trim();
        if (!k) return null;
        try {
          if (/^[#.\[]/.test(k) || k.includes(' ') || k.includes('>')) {
            const direct = document.querySelector(k);
            if (direct) return direct;
          }
        } catch {}
        const cssEsc = (s) => s.replace(/["\\\\]/g, '\\\\$&');
        return (
          document.querySelector('[name="' + cssEsc(k) + '"]') ||
          document.getElementById(k) ||
          document.querySelector('[placeholder*="' + cssEsc(k) + '"]') ||
          document.querySelector('[aria-label*="' + cssEsc(k) + '"]') ||
          null
        );
      };

      const filled = [];
      const unmatched = [];
      for (const [k, rawVal] of Object.entries(fieldMap || {})) {
        const el = findField(k);
        if (!el) {
          unmatched.push(k);
          continue;
        }
        const val = String(rawVal ?? '');
        if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
          const wantChecked = val === 'true' || val === '1' || val === 'on' || val === 'yes';
          if (el.checked !== wantChecked) el.click();
        } else {
          el.focus?.();
          setNativeValue(el, val);
        }
        filled.push(k);
      }
      return {
        url: String(window.location.href || ''),
        filled,
        unmatched,
        html: document.documentElement ? document.documentElement.outerHTML.slice(0, 1500000) : ''
      };
    })(${JSON.stringify(fields || {})})`)

    tab.currentUrl = String(res?.url || tab.currentUrl || url || '')
    return {
      url: tab.currentUrl,
      filled_keys: Array.isArray(res?.filled) ? res.filled : [],
      unmatched_keys: Array.isArray(res?.unmatched) ? res.unmatched : [],
      html: String(res?.html || ''),
      engine: 'cdp',
      cdp_mode: this._mode
    }
  }

  async clickElement({sessionId = 'default', url = null, selector = '', linkText = '', linkIndex = 0, waitMs = 500} = {}) {
    this._touchIdleTimer()
    const {conn, tab} = await this._ensureTab(sessionId)
    if (url && (tab.currentUrl === 'about:blank' || tab.currentUrl !== url)) {
      await this._navigateAndWait(conn, tab, url)
    }

    let loadFired = false
    const off = conn.onEvent(msg => {
      if (msg.sessionId === tab.cdpSessionId && msg.method === 'Page.loadEventFired') {
        loadFired = true
      }
    })

    let clickRes
    try {
      clickRes = await this._eval(conn, tab.cdpSessionId, `((opts) => {
        const sel = String(opts.selector || '').trim();
        const txt = String(opts.linkText || '').trim().toLowerCase();
        const idx = Number(opts.linkIndex || 0);
        let el = null;

        if (sel) {
          try { el = document.querySelector(sel); } catch {}
        }
        if (!el && idx >= 1) {
          const links = Array.from(document.querySelectorAll('a[href]')).filter(a => {
            const href = (a.getAttribute('href') || '').trim();
            return href && !href.startsWith('#') && !href.startsWith('javascript:');
          });
          el = links[idx - 1] || null;
        }
        if (!el && (txt || sel)) {
          const needle = txt || sel.toLowerCase();
          const clickables = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="submit"], input[type="button"]'));
          el = clickables.find(node => {
            const text = (node.innerText || node.textContent || node.getAttribute('aria-label') || node.value || '').trim().toLowerCase();
            const href = (node.getAttribute('href') || '').toLowerCase();
            const id = (node.id || '').toLowerCase();
            return text.includes(needle) || ('#' + id) === needle || (href && href.includes(needle));
          }) || null;
        }
        if (!el) {
          return { found: false };
        }
        el.scrollIntoView?.({ block: 'center', inline: 'center' });
        const label = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || el.tagName).trim().slice(0, 120);
        const href = el.getAttribute('href') || null;
        el.click();
        return { found: true, tag: el.tagName.toLowerCase(), label, href };
      })(${JSON.stringify({selector, linkText, linkIndex})})`)

      if (!clickRes?.found) {
        throw Object.assign(
          new Error(`未在页面找到可点击目标 (${selector || linkText || `#${linkIndex}`})`),
          {code: 'CDP_ELEMENT_NOT_FOUND'}
        )
      }

      await sleep(Math.max(250, Math.min(3000, Number(waitMs) || 500)))
      if (loadFired) {
        await sleep(250)
      }
    } finally {
      off()
    }

    const dom = await this._readRenderedDom(conn, tab)
    tab.currentUrl = dom.url || tab.currentUrl
    return {
      url: tab.currentUrl,
      status: 200,
      title: dom.title,
      html: dom.html,
      clicked: {
        tag: clickRes.tag,
        text: clickRes.label,
        href: clickRes.href
      },
      engine: 'cdp',
      cdp_mode: this._mode
    }
  }

  async submitForm({sessionId = 'default', pageUrl = null, url = null, fields = {}, selector = '', formIndex = 1, waitMs = 600} = {}) {
    this._touchIdleTimer()
    const {conn, tab} = await this._ensureTab(sessionId)
    const formHostUrl = pageUrl || url
    if (formHostUrl && (tab.currentUrl === 'about:blank' || (pageUrl && tab.currentUrl !== pageUrl))) {
      await this._navigateAndWait(conn, tab, formHostUrl)
    }

    if (fields && typeof fields === 'object' && Object.keys(fields).length > 0) {
      await this.fillFields({sessionId, url: null, fields})
    }

    let loadFired = false
    const off = conn.onEvent(msg => {
      if (msg.sessionId === tab.cdpSessionId && msg.method === 'Page.loadEventFired') {
        loadFired = true
      }
    })

    let submitInfo
    try {
      submitInfo = await this._eval(conn, tab.cdpSessionId, `((opts) => {
        const sel = String(opts.selector || '').trim();
        const idx = Math.max(0, Number(opts.formIndex || 1) - 1);
        let form = null;
        if (sel) {
          try {
            const candidate = document.querySelector(sel);
            if (candidate) {
              if (candidate.tagName === 'FORM') {
                form = candidate;
              } else {
                candidate.click();
                return { ok: true, via: 'selector_click' };
              }
            }
          } catch {}
        }
        if (!form) {
          const forms = Array.from(document.querySelectorAll('form'));
          form = forms[idx] || forms[0] || null;
        }
        if (form) {
          const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
          if (typeof form.requestSubmit === 'function') {
            form.requestSubmit(submitBtn || undefined);
            return { ok: true, via: 'form_requestSubmit' };
          }
          if (submitBtn) {
            submitBtn.click();
            return { ok: true, via: 'submit_button_click' };
          }
          form.submit();
          return { ok: true, via: 'form_submit' };
        }
        // Fallback for SPA forms without <form> tag: click visible submit/save/confirm button
        const btn = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]')).find(b =>
          /(submit|save|send|confirm|create|提交|保存|发送|确认|创建|登录)/i.test(
            (b.innerText || b.textContent || b.value || b.getAttribute('aria-label') || '').trim()
          )
        );
        if (btn) {
          btn.click();
          return { ok: true, via: 'spa_button_click' };
        }
        return { ok: false, reason: 'no_form_or_submit_button_found' };
      })(${JSON.stringify({selector, formIndex})})`)

      if (!submitInfo?.ok) {
        throw Object.assign(new Error('页面未找到可提交的表单或提交按钮'), {code: 'CDP_FORM_NOT_FOUND'})
      }

      await sleep(Math.max(350, Math.min(3000, Number(waitMs) || 600)))
      if (loadFired) {
        await sleep(300)
      }
    } finally {
      off()
    }

    const dom = await this._readRenderedDom(conn, tab)
    tab.currentUrl = dom.url || tab.currentUrl
    return {
      url: tab.currentUrl,
      status: 200,
      title: dom.title,
      html: dom.html,
      submit_via: submitInfo.via,
      engine: 'cdp',
      cdp_mode: this._mode
    }
  }

  async captureScreenshot({sessionId = 'default', url = null, fullPage = false} = {}) {
    this._touchIdleTimer()
    const {conn, tab} = await this._ensureTab(sessionId)
    if (url && (tab.currentUrl === 'about:blank' || tab.currentUrl !== url)) {
      await this._navigateAndWait(conn, tab, url)
    }
    const shot = await conn.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: Boolean(fullPage)
    }, {sessionId: tab.cdpSessionId, timeoutMs: 12_000})
    if (!shot?.data) {
      throw new Error('CDP Page.captureScreenshot returned empty payload')
    }
    return Buffer.from(shot.data, 'base64')
  }

  async downloadFile({sessionId = 'default', url} = {}) {
    this._touchIdleTimer()
    let cookieHeader = ''
    try {
      if (this._conn?.isOpen) {
        const tab = this._tabs.get(String(sessionId || 'default').slice(0, 96))
        if (tab) {
          const res = await this._conn.send('Network.getCookies', {urls: [url]}, {sessionId: tab.cdpSessionId, timeoutMs: 3000})
          const cookies = Array.isArray(res?.cookies) ? res.cookies : []
          cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
        }
      }
    } catch {}

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 20_000)
    try {
      const headers = cookieHeader ? {cookie: cookieHeader} : {}
      const {resp} = await safeFetchPublicUrl(url, {
        fetchImpl: this.fetchImpl,
        method: 'GET',
        headers,
        signal: controller.signal,
        allowLoopbackForTest: this.allowLoopbackForTest,
        verifyDns: this.fetchImpl === globalThis.fetch,
        protocolErrorCode: 'BROWSER_PROTOCOL_FORBIDDEN',
        hostErrorCode: 'BROWSER_REDIRECT_SSRF_BLOCKED',
        dnsErrorCode: 'BROWSER_DNS_SSRF_BLOCKED',
        redirectOverflowCode: 'BROWSER_TOO_MANY_REDIRECTS'
      })
      if (!resp.ok) {
        try { await resp.body?.cancel?.() } catch {}
        throw Object.assign(new Error(`下载失败：HTTP ${resp.status}`), {status: 502, code: 'BROWSER_DOWNLOAD_HTTP_ERROR'})
      }
      const bytes = await readResponseBoundedBytes(resp, this.maxDownloadBytes, 'BROWSER_DOWNLOAD_TOO_LARGE')
      return {
        bytes,
        content_type: String(resp.headers.get('content-type') || 'application/octet-stream'),
        used_session_cookies: Boolean(cookieHeader)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async _shutdownBrowser() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    this._tabs.clear()
    if (this._conn) {
      try { this._conn.close() } catch {}
      this._conn = null
    }
    if (this._proc) {
      const pid = this._proc.pid
      this._proc = null
      killProcessGroupSafe(pid)
    }
    if (this._usesTempProfile && this._activeProfileDir) {
      const dir = this._activeProfileDir
      this._activeProfileDir = null
      this._usesTempProfile = false
      setTimeout(() => {
        try { fs.rmSync(dir, {recursive: true, force: true}) } catch {}
      }, 800).unref?.()
    }
    this._mode = null
  }

  async close() {
    this._closed = true
    await this._shutdownBrowser()
  }
}
