import {spawn} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_WORKER_SCRIPT = path.join(__dirname, 'local-tts-worker.py')
const DEFAULT_MODEL_ID = 'mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit'
const DEFAULT_VOICE_PACK = 'alice-lily'
const VALID_STYLES = new Set(['briefing', 'warm', 'neutral', 'playful'])
const STYLE_FILES = Object.freeze({
  briefing: 'ref-03-briefing.wav',
  warm: 'ref-02-warm.wav',
  neutral: 'ref-01-neutral.wav',
  playful: 'ref-04-playful.wav'
})

const DEFAULT_IDLE_SHUTDOWN_MS = 180_000
const DEFAULT_START_TIMEOUT_MS = 45_000
const DEFAULT_SYNTH_TIMEOUT_MS = 60_000
const MAX_CACHE_ENTRIES = 24
const MAX_CACHE_BYTES = 12 * 1024 * 1024
const MAX_TEXT_CHARS = 320

export function sanitizeTtsText(rawText) {
  const s = String(rawText ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[`*_~#>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  return s.length > MAX_TEXT_CHARS ? s.slice(0, MAX_TEXT_CHARS) : s
}

export class JarvisLocalTTSService {
  constructor({
    homeDir = os.homedir(),
    personalPolicyStore = null,
    pythonBin = null,
    workerScript = DEFAULT_WORKER_SCRIPT,
    modelId = DEFAULT_MODEL_ID,
    idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    synthTimeoutMs = DEFAULT_SYNTH_TIMEOUT_MS
  } = {}) {
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.personalPolicyStore = personalPolicyStore || null
    this.pythonBin = pythonBin || path.join(this.homeDir, '.jarvis', 'tts-venv', 'bin', 'python')
    this.workerScript = path.resolve(String(workerScript || DEFAULT_WORKER_SCRIPT))
    this.modelId = String(modelId || DEFAULT_MODEL_ID)
    this.idleShutdownMs = Math.max(5_000, Number(idleShutdownMs) || DEFAULT_IDLE_SHUTDOWN_MS)
    this.startTimeoutMs = Math.max(3_000, Number(startTimeoutMs) || DEFAULT_START_TIMEOUT_MS)
    this.synthTimeoutMs = Math.max(3_000, Number(synthTimeoutMs) || DEFAULT_SYNTH_TIMEOUT_MS)

    this._proc = null
    this._procVoicePack = null
    this._readyInfo = null
    this._bootPromise = null
    this._idleTimer = null
    this._pending = new Map()
    this._queue = Promise.resolve()
    this._closed = false

    // Bounded in-memory WAV LRU cache (instant replay for repeated utterances)
    this._cache = new Map()
    this._cacheBytes = 0
  }

  resolveVoicePolicy() {
    const raw = this.personalPolicyStore?.getPolicy?.()?.voice
    const engine = raw?.engine === 'system' ? 'system' : 'local_clone'
    const voicePack = typeof raw?.voice_pack === 'string' && /^[a-z0-9._-]{1,48}$/i.test(raw.voice_pack.trim())
      ? raw.voice_pack.trim()
      : DEFAULT_VOICE_PACK
    const style = VALID_STYLES.has(String(raw?.style || '').toLowerCase())
      ? String(raw.style).toLowerCase()
      : 'briefing'
    return {engine, voice_pack: voicePack, style}
  }

  resolveVoiceDir(voicePack = DEFAULT_VOICE_PACK) {
    const safePack = /^[a-z0-9._-]{1,48}$/i.test(String(voicePack || ''))
      ? String(voicePack)
      : DEFAULT_VOICE_PACK
    return path.join(this.homeDir, '.jarvis', 'voices', safePack)
  }

  listAvailableStyles(voicePack = DEFAULT_VOICE_PACK) {
    const dir = this.resolveVoiceDir(voicePack)
    if (!fs.existsSync(dir)) return []
    const out = []
    for (const [style, file] of Object.entries(STYLE_FILES)) {
      if (fs.existsSync(path.join(dir, file))) out.push(style)
    }
    return out
  }

  getStatus() {
    const policy = this.resolveVoicePolicy()
    const venvReady = fs.existsSync(this.pythonBin)
    const workerScriptReady = fs.existsSync(this.workerScript)
    const styles = this.listAvailableStyles(policy.voice_pack)
    const voicePackReady = styles.length > 0
    const available = venvReady && workerScriptReady && voicePackReady
    return {
      ok: true,
      available,
      engine: available ? policy.engine : 'system',
      configured_engine: policy.engine,
      voice_pack: policy.voice_pack,
      style: styles.includes(policy.style) ? policy.style : (styles[0] || 'briefing'),
      available_styles: styles,
      model_id: this.modelId,
      venv_ready: venvReady,
      voice_pack_ready: voicePackReady,
      worker_warm: Boolean(this._proc && this._proc.exitCode === null && this._readyInfo?.ready),
      load_ms: this._readyInfo?.load_ms ?? null,
      cache_entries: this._cache.size,
      idle_shutdown_seconds: Math.round(this.idleShutdownMs / 1000)
    }
  }

  _touchIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    if (!this._proc || this._closed) return
    this._idleTimer = setTimeout(() => {
      if (this._pending.size === 0) {
        this._killWorker('idle_timeout')
      } else {
        this._touchIdleTimer()
      }
    }, this.idleShutdownMs)
    this._idleTimer.unref?.()
  }

  _killWorker(reason = 'shutdown') {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer)
      this._idleTimer = null
    }
    const proc = this._proc
    this._proc = null
    this._procVoicePack = null
    this._readyInfo = null
    this._bootPromise = null

    for (const [id, item] of this._pending.entries()) {
      clearTimeout(item.timer)
      item.reject(Object.assign(new Error(`本地语音引擎已停止 (${reason})`), {code: 'LOCAL_TTS_STOPPED', status: 503}))
      this._pending.delete(id)
    }

    if (proc && proc.exitCode === null && !proc.killed) {
      try { proc.stdin?.end?.() } catch {}
      try { proc.kill('SIGTERM') } catch {}
      const hard = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        } catch {}
      }, 1500)
      hard.unref?.()
    }
  }

  async _ensureWorker(voicePack) {
    if (this._closed) {
      throw Object.assign(new Error('本地语音服务已关闭'), {status: 503, code: 'LOCAL_TTS_CLOSED'})
    }
    if (this._proc && this._proc.exitCode === null && this._procVoicePack === voicePack && this._readyInfo?.ready) {
      this._touchIdleTimer()
      return this._readyInfo
    }
    if (this._proc && this._procVoicePack !== voicePack) {
      this._killWorker('voice_pack_changed')
    }
    if (this._bootPromise) {
      return this._bootPromise
    }

    const voiceDir = this.resolveVoiceDir(voicePack)
    if (!fs.existsSync(this.pythonBin) || !fs.existsSync(this.workerScript) || this.listAvailableStyles(voicePack).length === 0) {
      throw Object.assign(
        new Error('本地 MLX 克隆语音环境或参考音频包未就绪'),
        {status: 503, code: 'LOCAL_TTS_UNAVAILABLE'}
      )
    }

    this._bootPromise = new Promise((resolve, reject) => {
      const child = spawn(this.pythonBin, [this.workerScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
          HOME: this.homeDir,
          PYTHONUNBUFFERED: '1',
          JARVIS_TTS_VOICE_DIR: voiceDir,
          JARVIS_TTS_MODEL_ID: this.modelId,
          TOKENIZERS_PARALLELISM: 'false',
          HF_HUB_DISABLE_PROGRESS_BARS: '1'
        }
      })

      this._proc = child
      this._procVoicePack = voicePack
      let settled = false
      let stderrTail = ''

      const startTimer = setTimeout(() => {
        if (settled) return
        settled = true
        this._killWorker('boot_timeout')
        reject(Object.assign(new Error('本地 MLX 语音引擎启动超时'), {status: 504, code: 'LOCAL_TTS_BOOT_TIMEOUT'}))
      }, this.startTimeoutMs)
      startTimer.unref?.()

      child.stderr.on('data', chunk => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800)
      })

      const rl = createInterface({input: child.stdout})
      rl.on('line', line => {
        let msg = null
        try {
          msg = JSON.parse(line)
        } catch {
          return
        }
        if (!settled && Object.prototype.hasOwnProperty.call(msg, 'ready')) {
          settled = true
          clearTimeout(startTimer)
          if (msg.ready) {
            this._readyInfo = msg
            this._touchIdleTimer()
            resolve(msg)
          } else {
            this._killWorker('boot_failed')
            reject(Object.assign(new Error(msg.error || '本地语音引擎初始化失败'), {status: 503, code: 'LOCAL_TTS_BOOT_FAILED'}))
          }
          return
        }
        if (msg.id && this._pending.has(msg.id)) {
          const entry = this._pending.get(msg.id)
          this._pending.delete(msg.id)
          clearTimeout(entry.timer)
          this._touchIdleTimer()
          if (msg.ok && typeof msg.wav_b64 === 'string') {
            entry.resolve(msg)
          } else {
            entry.reject(Object.assign(new Error(msg.error || '本地语音合成失败'), {status: 500, code: 'LOCAL_TTS_SYNTH_FAILED'}))
          }
        }
      })

      child.on('exit', code => {
        rl.close()
        if (!settled) {
          settled = true
          clearTimeout(startTimer)
          this._proc = null
          this._bootPromise = null
          reject(Object.assign(
            new Error(`本地语音引擎提前退出 (exit=${code})${stderrTail ? `: ${stderrTail.trim().slice(-200)}` : ''}`),
            {status: 503, code: 'LOCAL_TTS_EXITED'}
          ))
          return
        }
        if (this._proc === child) {
          this._killWorker(`exit_${code}`)
        }
      })

      child.on('error', err => {
        if (!settled) {
          settled = true
          clearTimeout(startTimer)
          this._killWorker('spawn_error')
          reject(Object.assign(err, {status: 503, code: 'LOCAL_TTS_SPAWN_ERROR'}))
        }
      })
    }).finally(() => {
      this._bootPromise = null
    })

    return this._bootPromise
  }

  _cacheGet(key) {
    const hit = this._cache.get(key)
    if (!hit) return null
    this._cache.delete(key)
    this._cache.set(key, hit)
    return hit
  }

  _cacheSet(key, entry) {
    const sz = entry.wavBuffer.length
    if (sz > MAX_CACHE_BYTES / 2) return
    if (this._cache.has(key)) {
      this._cacheBytes -= this._cache.get(key).wavBuffer.length
      this._cache.delete(key)
    }
    while (this._cache.size >= MAX_CACHE_ENTRIES || this._cacheBytes + sz > MAX_CACHE_BYTES) {
      const oldestKey = this._cache.keys().next().value
      if (!oldestKey) break
      this._cacheBytes -= this._cache.get(oldestKey).wavBuffer.length
      this._cache.delete(oldestKey)
    }
    this._cache.set(key, entry)
    this._cacheBytes += sz
  }

  async synthesize({text, style = null, voicePack = null, signal = null} = {}) {
    const cleanText = sanitizeTtsText(text)
    if (!cleanText) {
      throw Object.assign(new Error('缺少可朗读文本'), {status: 400, code: 'EMPTY_TTS_TEXT'})
    }
    const policy = this.resolveVoicePolicy()
    const resolvedPack = (typeof voicePack === 'string' && voicePack.trim()) ? voicePack.trim() : policy.voice_pack
    const resolvedStyle = VALID_STYLES.has(String(style || '').toLowerCase())
      ? String(style).toLowerCase()
      : policy.style

    const cacheKey = createHash('sha256')
      .update(`${resolvedPack}:${resolvedStyle}:${cleanText}`)
      .digest('hex')
      .slice(0, 24)

    const cached = this._cacheGet(cacheKey)
    if (cached) {
      return {
        ...cached,
        cached: true
      }
    }

    if (signal?.aborted) {
      throw Object.assign(new Error('语音合成已取消'), {status: 499, code: 'TTS_ABORTED'})
    }

    // Serialize synthesis onto the single GPU worker so M1 unified memory stays strictly bounded (<850 MB)
    const taskPromise = this._queue.then(async () => {
      if (signal?.aborted) {
        throw Object.assign(new Error('语音合成已取消'), {status: 499, code: 'TTS_ABORTED'})
      }
      const secondCache = this._cacheGet(cacheKey)
      if (secondCache) return {...secondCache, cached: true}

      await this._ensureWorker(resolvedPack)
      const proc = this._proc
      if (!proc || proc.exitCode !== null || !proc.stdin?.writable) {
        throw Object.assign(new Error('本地语音引擎未就绪'), {status: 503, code: 'LOCAL_TTS_UNAVAILABLE'})
      }

      const reqId = `tts-${randomUUID().slice(0, 10)}`
      const rawReply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pending.delete(reqId)
          reject(Object.assign(new Error('本地语音合成超时'), {status: 504, code: 'LOCAL_TTS_TIMEOUT'}))
        }, this.synthTimeoutMs)
        timer.unref?.()

        const onAbort = () => {
          if (this._pending.has(reqId)) {
            clearTimeout(timer)
            this._pending.delete(reqId)
            reject(Object.assign(new Error('语音合成已取消'), {status: 499, code: 'TTS_ABORTED'}))
          }
        }
        if (signal) {
          signal.addEventListener('abort', onAbort, {once: true})
        }

        this._pending.set(reqId, {
          timer,
          resolve: val => {
            if (signal) signal.removeEventListener('abort', onAbort)
            resolve(val)
          },
          reject: err => {
            if (signal) signal.removeEventListener('abort', onAbort)
            reject(err)
          }
        })

        proc.stdin.write(JSON.stringify({id: reqId, text: cleanText, style: resolvedStyle}) + '\n')
      })

      const wavBuffer = Buffer.from(rawReply.wav_b64, 'base64')
      const entry = {
        wavBuffer,
        durationMs: Number(rawReply.duration_ms || 0),
        generationMs: Number(rawReply.generation_ms || 0),
        sampleRate: Number(rawReply.sample_rate || 24000),
        style: String(rawReply.style || resolvedStyle),
        voicePack: resolvedPack,
        engine: 'mlx-qwen3-tts',
        cached: false
      }
      this._cacheSet(cacheKey, entry)
      return entry
    })

    // Ensure queue chain continues even if one request rejects
    this._queue = taskPromise.catch(() => {})
    return taskPromise
  }

  close() {
    this._closed = true
    this._killWorker('service_close')
    this._cache.clear()
    this._cacheBytes = 0
  }
}
