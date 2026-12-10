#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {evaluateReleasePreflight, formatReleasePreflightReport} from '../src/release-preflight.mjs'

const defaultRepoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))

function parseArgs(argv) {
  const opts = {
    json: false,
    strict: false,
    skipHub: false,
    repoRoot: defaultRepoRoot,
    targetRef: 'main',
    candidateRef: 'HEAD',
    remoteRef: 'origin/main',
    mainWorktreePath: null,
    hubUrl: process.env.AGENT_CONSOLE_URL || 'http://127.0.0.1:42861',
    hubToken: null,
    hubTimeoutMs: 2500,
    dirtyPatchFile: null,
    dirtyUntrackedFiles: null,
    help: false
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
    else if (arg === '--strict' || arg === '--fail-on-warn') opts.strict = true
    else if (arg === '--skip-hub') opts.skipHub = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--repo') opts.repoRoot = path.resolve(nextVal())
    else if (arg.startsWith('--repo=')) opts.repoRoot = path.resolve(arg.slice('--repo='.length))
    else if (arg === '--target') opts.targetRef = nextVal()
    else if (arg.startsWith('--target=')) opts.targetRef = arg.slice('--target='.length)
    else if (arg === '--candidate') opts.candidateRef = nextVal()
    else if (arg.startsWith('--candidate=')) opts.candidateRef = arg.slice('--candidate='.length)
    else if (arg === '--remote') opts.remoteRef = nextVal()
    else if (arg.startsWith('--remote=')) opts.remoteRef = arg.slice('--remote='.length)
    else if (arg === '--main-worktree') opts.mainWorktreePath = path.resolve(nextVal())
    else if (arg.startsWith('--main-worktree=')) opts.mainWorktreePath = path.resolve(arg.slice('--main-worktree='.length))
    else if (arg === '--hub-url') opts.hubUrl = nextVal()
    else if (arg.startsWith('--hub-url=')) opts.hubUrl = arg.slice('--hub-url='.length)
    else if (arg === '--hub-token') opts.hubToken = nextVal()
    else if (arg.startsWith('--hub-token=')) opts.hubToken = arg.slice('--hub-token='.length)
    else if (arg === '--hub-timeout-ms') opts.hubTimeoutMs = Math.max(200, Number(nextVal()) || 2500)
    else if (arg.startsWith('--hub-timeout-ms=')) opts.hubTimeoutMs = Math.max(200, Number(arg.slice('--hub-timeout-ms='.length)) || 2500)
    else if (arg === '--dirty-patch-file') opts.dirtyPatchFile = path.resolve(nextVal())
    else if (arg.startsWith('--dirty-patch-file=')) opts.dirtyPatchFile = path.resolve(arg.slice('--dirty-patch-file='.length))
    else if (arg === '--dirty-untracked') opts.dirtyUntrackedFiles = nextVal().split(',').map(s => s.trim()).filter(Boolean)
    else if (arg.startsWith('--dirty-untracked=')) opts.dirtyUntrackedFiles = arg.slice('--dirty-untracked='.length).split(',').map(s => s.trim()).filter(Boolean)
    else throw new Error(`未知参数: ${arg}`)
  }

  return opts
}

function printHelp() {
  console.log([
    'Jarvis 上线前一键 Dry-Run 发布检查器（默认只读 · 零副作用 · 零写入）',
    '',
    '用法:',
    '  npm --prefix hub run release:preflight',
    '  node hub/scripts/run-node22.mjs hub/scripts/release-preflight.mjs [选项]',
    '',
    '选项:',
    '  --json                      输出机器可读 JSON 报告',
    '  --target <ref>              目标基线分支（默认 main）',
    '  --candidate <ref>           待合入候选引用（默认 HEAD）',
    '  --remote <ref>              远端对照引用（默认 origin/main）',
    '  --repo <path>               仓库目录（默认当前仓库根）',
    '  --main-worktree <path>      指定主工作区路径（默认自动识别首个 worktree）',
    '  --hub-url <url>             运行中 Hub 地址（默认 http://127.0.0.1:42861）',
    '  --hub-token <token>         只读/执行 Bearer 令牌（默认只读探测环境/本地配置，不创建任何文件）',
    '  --skip-hub                  跳过运行中 Hub HTTP 探活（纯离线 Git 预演）',
    '  --dirty-patch-file <path>   指定离线补丁文件执行只读冲突预演（不触碰主工作区）',
    '  --dirty-untracked <a,b>     指定未跟踪文件路径列表检查路径碰撞',
    '  --strict                    存在 CONDITIONAL_GO 告警时也返回退出码 1（默认仅 NO_GO 返 1）',
    '  -h, --help                  显示帮助信息'
  ].join('\n'))
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  const dirtyPatch = opts.dirtyPatchFile ? fs.readFileSync(opts.dirtyPatchFile, 'utf8') : null
  const report = await evaluateReleasePreflight({
    repoRoot: opts.repoRoot,
    targetRef: opts.targetRef,
    candidateRef: opts.candidateRef,
    remoteRef: opts.remoteRef,
    mainWorktreePath: opts.mainWorktreePath,
    hubUrl: opts.hubUrl,
    hubToken: opts.hubToken,
    skipHub: opts.skipHub,
    hubTimeoutMs: opts.hubTimeoutMs,
    dirtyPatch,
    dirtyUntrackedFiles: opts.dirtyUntrackedFiles
  })

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatReleasePreflightReport(report))
  }

  const exitFail = report.decision === 'NO_GO' || (opts.strict && report.decision !== 'GO')
  process.exit(exitFail ? 1 : 0)
}

main().catch(err => {
  console.error(`[release-preflight] ERROR: ${err?.message || err}`)
  process.exit(1)
})
