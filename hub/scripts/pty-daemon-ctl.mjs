#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  DEFAULT_SCROLLBACK_BYTES,
  PtyClient,
  ensurePtyDaemonBinary,
  isAppleSiliconDarwin
} from '../src/pty-client.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_HUB_ROOT = path.resolve(__dirname, '..')
const LAUNCHD_LABEL = 'local.agent-console.pty-daemon'

export function resolveDaemonPaths({
  hubRoot = DEFAULT_HUB_ROOT,
  binPath,
  socketPath,
  pidFile,
  logsDir,
  plistPath,
  scrollbackBytes = DEFAULT_SCROLLBACK_BYTES
} = {}) {
  const root = path.resolve(hubRoot)
  const runDir = path.join(root, 'data', 'run')
  const resolvedLogsDir = path.resolve(logsDir || path.join(root, 'logs'))
  return {
    hubRoot: root,
    ptyDaemonDir: path.join(root, 'pty-daemon'),
    templatePath: path.join(root, 'pty-daemon', `${LAUNCHD_LABEL}.plist.template`),
    binPath: path.resolve(binPath || path.join(root, 'data', 'bin', 'pty-daemon')),
    socketPath: path.resolve(socketPath || process.env.PTY_DAEMON_SOCKET || path.join(runDir, 'pty.sock')),
    pidFile: path.resolve(pidFile || path.join(runDir, 'pty-daemon.pid')),
    outLogPath: path.join(resolvedLogsDir, 'pty-daemon.log'),
    errLogPath: path.join(resolvedLogsDir, 'pty-daemon-error.log'),
    plistPath: path.resolve(plistPath || path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`)),
    scrollbackBytes
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function probeDaemon(socketPath, timeoutMs = 1000) {
  if (!fs.existsSync(socketPath)) return null
  const client = new PtyClient({ socketPath, connectTimeoutMs: timeoutMs, requestTimeoutMs: timeoutMs })
  try {
    await client.connect()
    const info = await client.ping()
    return info
  } catch {
    return null
  } finally {
    client.disconnect()
  }
}

export function buildDaemon(opts = {}) {
  const paths = resolveDaemonPaths(opts)
  const res = ensurePtyDaemonBinary({
    ptyDaemonDir: paths.ptyDaemonDir,
    outPath: paths.binPath,
    forceRebuild: Boolean(opts.forceRebuild),
    goBin: opts.goBin
  })
  return {
    ok: true,
    bin: res.binPath,
    rebuilt: res.rebuilt,
    goos: res.goos,
    arch: res.arch
  }
}

export async function daemonStatus(opts = {}) {
  const paths = resolveDaemonPaths(opts)
  const ping = await probeDaemon(paths.socketPath, 1000)
  return {
    ok: true,
    running: Boolean(ping),
    socket: paths.socketPath,
    bin: paths.binPath,
    bin_exists: fs.existsSync(paths.binPath),
    pid: ping?.pid ?? null,
    arch: ping?.arch ?? null,
    version: ping?.version ?? null,
    session_count: ping?.session_count ?? 0,
    default_scrollback_bytes: ping?.default_scrollback_bytes ?? paths.scrollbackBytes
  }
}

export async function startDaemon(opts = {}) {
  const paths = resolveDaemonPaths(opts)
  const existing = await probeDaemon(paths.socketPath, 800)
  if (existing) {
    return {
      ok: true,
      already_running: true,
      socket: paths.socketPath,
      bin: paths.binPath,
      pid: existing.pid,
      arch: existing.arch,
      default_scrollback_bytes: existing.default_scrollback_bytes
    }
  }

  const built = buildDaemon(opts)
  const runDir = path.dirname(paths.socketPath)
  const logsDir = path.dirname(paths.outLogPath)
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(runDir, 0o700)
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })

  const outFd = fs.openSync(paths.outLogPath, 'a', 0o600)
  const errFd = fs.openSync(paths.errLogPath, 'a', 0o600)

  let child
  try {
    const daemonArgs = [
      '-socket', paths.socketPath,
      '-pidfile', paths.pidFile,
      '-scrollback', String(paths.scrollbackBytes)
    ]
    const useArchReset = isAppleSiliconDarwin() && process.arch !== 'arm64'
    const spawnCmd = useArchReset ? '/usr/bin/arch' : built.bin
    const spawnArgs = useArchReset ? ['-arm64', built.bin, ...daemonArgs] : daemonArgs
    child = spawn(
      spawnCmd,
      spawnArgs,
      {
        cwd: paths.hubRoot,
        detached: true,
        stdio: ['ignore', outFd, errFd]
      }
    )
    child.unref()
  } finally {
    try { fs.closeSync(outFd) } catch {}
    try { fs.closeSync(errFd) } catch {}
  }

  const deadline = Date.now() + (opts.waitMs ?? 5000)
  while (Date.now() < deadline) {
    const ping = await probeDaemon(paths.socketPath, 500)
    if (ping) {
      return {
        ok: true,
        started: true,
        socket: paths.socketPath,
        bin: built.bin,
        pid: ping.pid,
        arch: ping.arch,
        default_scrollback_bytes: ping.default_scrollback_bytes
      }
    }
    await sleep(50)
  }

  throw new Error(`pty-daemon failed to become ready at ${paths.socketPath} within timeout (spawned pid=${child?.pid})`)
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function stopDaemon(opts = {}) {
  const paths = resolveDaemonPaths(opts)
  let pid = null
  const ping = await probeDaemon(paths.socketPath, 800)
  if (ping?.pid) {
    pid = Number(ping.pid)
  } else if (fs.existsSync(paths.pidFile)) {
    const parsed = Number(fs.readFileSync(paths.pidFile, 'utf8').trim())
    if (Number.isInteger(parsed) && parsed > 1) pid = parsed
  }

  if (!pid || !isProcessAlive(pid)) {
    try { fs.rmSync(paths.socketPath, { force: true }) } catch {}
    try { fs.rmSync(paths.pidFile, { force: true }) } catch {}
    return { ok: true, stopped: false, already_stopped: true, pid: null }
  }

  try { process.kill(pid, 'SIGTERM') } catch {}
  const deadline = Date.now() + (opts.graceMs ?? 3000)
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await sleep(50)
  }
  if (isProcessAlive(pid)) {
    try { process.kill(pid, 'SIGKILL') } catch {}
    const killDeadline = Date.now() + 1000
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await sleep(30)
    }
  }
  try { fs.rmSync(paths.socketPath, { force: true }) } catch {}
  try { fs.rmSync(paths.pidFile, { force: true }) } catch {}
  return { ok: true, stopped: true, pid }
}

export function renderPlistTemplate(opts = {}) {
  const paths = resolveDaemonPaths(opts)
  const raw = fs.readFileSync(paths.templatePath, 'utf8')
  return raw
    .replaceAll('BIN_PATH', paths.binPath)
    .replaceAll('SOCKET_PATH', paths.socketPath)
    .replaceAll('PID_PATH', paths.pidFile)
    .replaceAll('HUB_PATH', paths.hubRoot)
    .replaceAll('OUT_PATH', paths.outLogPath)
    .replaceAll('ERR_PATH', paths.errLogPath)
    .replaceAll('<string>4194304</string>', `<string>${paths.scrollbackBytes}</string>`)
}

export function installDaemonPlist(opts = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('install-plist is only supported on macOS (launchd)')
  }
  const paths = resolveDaemonPaths(opts)
  let built = null
  if (!opts.skipBuild) {
    built = buildDaemon(opts)
  }

  const runDir = path.dirname(paths.socketPath)
  const logsDir = path.dirname(paths.outLogPath)
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(runDir, 0o700)
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.dirname(paths.plistPath), { recursive: true })

  const rendered = renderPlistTemplate(opts)
  const tmpPlist = `${paths.plistPath}.tmp.${process.pid}`
  fs.writeFileSync(tmpPlist, rendered, { mode: 0o600 })
  fs.renameSync(tmpPlist, paths.plistPath)
  execFileSync('plutil', ['-lint', paths.plistPath], { stdio: 'pipe' })

  let loaded = false
  if (!opts.dryRun && !opts.noLoad) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : Number(execFileSync('id', ['-u'], { encoding: 'utf8' }).trim())
    const domain = `gui/${uid}`
    try {
      execFileSync('launchctl', ['print', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore' })
      execFileSync('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore' })
    } catch {}

    let lastErr = null
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        execFileSync('launchctl', ['bootstrap', domain, paths.plistPath], { stdio: 'pipe' })
        loaded = true
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
      }
    }
    if (lastErr) {
      throw new Error(`launchctl bootstrap failed: ${String(lastErr.stderr || lastErr.message).trim()}`)
    }
  }

  return {
    ok: true,
    label: LAUNCHD_LABEL,
    plist: paths.plistPath,
    bin: built?.bin || paths.binPath,
    socket: paths.socketPath,
    loaded
  }
}

function parseCliArgs(argv) {
  const cmd = argv[0] || 'status'
  const opts = {}
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--force' || arg === '--rebuild') opts.forceRebuild = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--no-load') opts.noLoad = true
    else if (arg === '--skip-build') opts.skipBuild = true
    else if (arg === '--socket' && argv[i + 1]) opts.socketPath = argv[++i]
    else if ((arg === '--bin' || arg === '--out') && argv[i + 1]) opts.binPath = argv[++i]
    else if (arg === '--pidfile' && argv[i + 1]) opts.pidFile = argv[++i]
    else if (arg === '--plist' && argv[i + 1]) opts.plistPath = argv[++i]
    else if (arg === '--hub-root' && argv[i + 1]) opts.hubRoot = argv[++i]
    else if (arg === '--scrollback' && argv[i + 1]) opts.scrollbackBytes = Number(argv[++i])
  }
  return { cmd, opts }
}

async function main() {
  const { cmd, opts } = parseCliArgs(process.argv.slice(2))
  let res
  switch (cmd) {
    case 'build':
      res = buildDaemon(opts)
      break
    case 'start':
      res = await startDaemon(opts)
      break
    case 'stop':
      res = await stopDaemon(opts)
      break
    case 'status':
      res = await daemonStatus(opts)
      break
    case 'install-plist':
      res = installDaemonPlist(opts)
      break
    default:
      console.error(`Usage: pty-daemon-ctl.mjs <build|start|stop|status|install-plist> [--socket ...] [--bin ...] [--plist ...] [--dry-run]`)
      process.exit(2)
  }
  console.log(JSON.stringify(res, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(JSON.stringify({ ok: false, error: err.message }))
    process.exit(1)
  })
}
