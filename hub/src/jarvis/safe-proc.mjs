import {spawn} from 'node:child_process'

export function killProcessGroup(child, {graceMs = 1500} = {}) {
  if (!child || !child.pid) return
  const pid = child.pid
  const sendSig = sig => {
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, sig)
      } else {
        child.kill(sig)
      }
    } catch {
      try { child.kill(sig) } catch {}
    }
  }
  sendSig('SIGTERM')
  const timer = setTimeout(() => {
    if (child.exitCode === null && !child.killed) {
      sendSig('SIGKILL')
    }
    try { child.stdout?.destroy?.() } catch {}
    try { child.stderr?.destroy?.() } catch {}
  }, Math.max(100, Number(graceMs) || 1500))
  timer.unref?.()
  child.once('exit', () => clearTimeout(timer))
}

export function runManagedCommand(command, args = [], {
  cwd = process.cwd(),
  env = process.env,
  stdinText = null,
  timeoutMs = 15_000,
  maxBytes = 256 * 1024,
  signal = null
} = {}) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      resolve({ok: false, exitCode: -1, stdout: '', stderr: err?.message || String(err), timedOut: false})
      return
    }

    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    let timedOut = false

    const finish = (exitCode, extraErr = '') => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = (Buffer.concat(errChunks).toString('utf8') + (extraErr ? `\n${extraErr}` : '')).trim()
      resolve({ok: exitCode === 0 && !timedOut, exitCode: exitCode ?? -1, stdout, stderr, timedOut})
    }

    const onAbort = () => {
      timedOut = true
      killProcessGroup(child, {graceMs: 400})
      finish(-1, 'aborted')
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, {once: true})
    }

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true
      killProcessGroup(child, {graceMs: 500})
      finish(-1, `timeout after ${timeoutMs}ms`)
    }, timeoutMs) : null
    timer?.unref?.()

    child.stdout?.on('data', chunk => {
      if (outBytes >= maxBytes) return
      const slice = outBytes + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - outBytes) : chunk
      outBytes += slice.length
      outChunks.push(slice)
    })
    child.stderr?.on('data', chunk => {
      if (errBytes >= maxBytes) return
      const slice = errBytes + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - errBytes) : chunk
      errBytes += slice.length
      errChunks.push(slice)
    })
    child.on('error', err => finish(-1, err?.message || String(err)))
    child.on('close', code => finish(code))

    if (stdinText !== null && child.stdin) {
      try {
        child.stdin.end(String(stdinText), 'utf8')
      } catch {}
    }
  })
}
