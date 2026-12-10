#!/usr/bin/env node
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  DEFAULT_LIVE_HUB_URL,
  formatBootDrillReport,
  runIsolatedBootDrill
} from '../src/isolated-boot-drill.mjs'

const defaultRepoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))

function parseArgs(argv) {
  const opts = {
    json: false,
    help: false,
    repoRoot: defaultRepoRoot,
    serverScript: null,
    port: null,
    liveHubUrl: process.env.AGENT_CONSOLE_URL || DEFAULT_LIVE_HUB_URL,
    liveHubToken: null,
    skipLiveHub: false,
    liveHubTimeoutMs: 2500,
    startupTimeoutMs: 15000,
    shutdownTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    mainWorktreePath: null,
    tmpBaseDir: null,
    keepTmp: false
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const nextVal = () => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`参数 ${arg} 缺少取值`)
      i += 1
      return v
    }
    if (arg === '--json') opts.json = true
    else if (arg === '--skip-live-hub') opts.skipLiveHub = true
    else if (arg === '--keep-tmp') opts.keepTmp = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--repo') opts.repoRoot = path.resolve(nextVal())
    else if (arg.startsWith('--repo=')) opts.repoRoot = path.resolve(arg.slice('--repo='.length))
    else if (arg === '--server-script') opts.serverScript = path.resolve(nextVal())
    else if (arg.startsWith('--server-script=')) opts.serverScript = path.resolve(arg.slice('--server-script='.length))
    else if (arg === '--port') opts.port = Number(nextVal())
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice('--port='.length))
    else if (arg === '--live-hub-url') opts.liveHubUrl = nextVal()
    else if (arg.startsWith('--live-hub-url=')) opts.liveHubUrl = arg.slice('--live-hub-url='.length)
    else if (arg === '--live-hub-token') opts.liveHubToken = nextVal()
    else if (arg.startsWith('--live-hub-token=')) opts.liveHubToken = arg.slice('--live-hub-token='.length)
    else if (arg === '--main-worktree') opts.mainWorktreePath = path.resolve(nextVal())
    else if (arg.startsWith('--main-worktree=')) opts.mainWorktreePath = path.resolve(arg.slice('--main-worktree='.length))
    else if (arg === '--tmp-dir') opts.tmpBaseDir = path.resolve(nextVal())
    else if (arg.startsWith('--tmp-dir=')) opts.tmpBaseDir = path.resolve(arg.slice('--tmp-dir='.length))
    else if (arg === '--startup-timeout-ms') opts.startupTimeoutMs = Math.max(500, Number(nextVal()) || 15000)
    else if (arg.startsWith('--startup-timeout-ms=')) opts.startupTimeoutMs = Math.max(500, Number(arg.slice('--startup-timeout-ms='.length)) || 15000)
    else if (arg === '--shutdown-timeout-ms') opts.shutdownTimeoutMs = Math.max(500, Number(nextVal()) || 5000)
    else if (arg.startsWith('--shutdown-timeout-ms=')) opts.shutdownTimeoutMs = Math.max(500, Number(arg.slice('--shutdown-timeout-ms='.length)) || 5000)
    else if (arg === '--request-timeout-ms') opts.requestTimeoutMs = Math.max(500, Number(nextVal()) || 5000)
    else if (arg.startsWith('--request-timeout-ms=')) opts.requestTimeoutMs = Math.max(500, Number(arg.slice('--request-timeout-ms='.length)) || 5000)
    else if (arg === '--live-hub-timeout-ms') opts.liveHubTimeoutMs = Math.max(200, Number(nextVal()) || 2500)
    else if (arg.startsWith('--live-hub-timeout-ms=')) opts.liveHubTimeoutMs = Math.max(200, Number(arg.slice('--live-hub-timeout-ms='.length)) || 2500)
    else throw new Error(`未知参数: ${arg}`)
  }

  return opts
}

function printHelp() {
  console.log([
    'Jarvis 候选 Hub 隔离启动演练（临时 DB · 0600 配置 · 随机端口 · 零外部推送 · 零触碰证明）',
    '',
    '用法:',
    '  npm --prefix hub run release:boot-drill',
    '  node hub/scripts/run-node22.mjs hub/scripts/isolated-boot-drill.mjs [选项]',
    '',
    '选项:',
    '  --json                        输出机器可读 JSON 报告',
    '  --repo <path>                 候选仓库根路径（默认当前仓库根）',
    '  --server-script <path>        自定义 Hub 入口脚本（默认 <repo>/hub/src/server.mjs）',
    '  --port <n>                    指定隔离演练端口（严禁 42861；默认自动分配随机回环端口）',
    '  --live-hub-url <url>          运行中 Hub 地址用于前后零触碰对照（默认 http://127.0.0.1:42861）',
    '  --live-hub-token <token>      运行中 Hub 只读/执行令牌（可选，默认只读探测，绝不写文件）',
    '  --skip-live-hub               跳过运行中 Hub 探活对照（离线/CI 环境适用）',
    '  --main-worktree <path>        主工作区路径（默认自动识别首个 worktree）',
    '  --tmp-dir <path>              临时目录根路径（默认系统 os.tmpdir()）',
    '  --startup-timeout-ms <ms>     等待隔离 Hub 就绪超时（默认 15000）',
    '  --shutdown-timeout-ms <ms>    优雅关闭超时（默认 5000）',
    '  --request-timeout-ms <ms>     单次断言 HTTP 超时（默认 5000）',
    '  --keep-tmp                    保留临时目录以便排障（默认无论成败均自动清理）',
    '  -h, --help                    显示帮助信息'
  ].join('\n'))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  const report = await runIsolatedBootDrill({
    repoRoot: opts.repoRoot,
    serverScript: opts.serverScript,
    port: opts.port,
    liveHubUrl: opts.liveHubUrl,
    liveHubToken: opts.liveHubToken,
    skipLiveHub: opts.skipLiveHub,
    liveHubTimeoutMs: opts.liveHubTimeoutMs,
    startupTimeoutMs: opts.startupTimeoutMs,
    shutdownTimeoutMs: opts.shutdownTimeoutMs,
    requestTimeoutMs: opts.requestTimeoutMs,
    mainWorktreePath: opts.mainWorktreePath,
    tmpBaseDir: opts.tmpBaseDir || undefined,
    keepTmp: opts.keepTmp
  })

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatBootDrillReport(report))
  }

  process.exit(report.ok ? 0 : 1)
}

main().catch(err => {
  console.error(`[isolated-boot-drill] ERROR: ${err?.message || err}`)
  process.exit(1)
})
