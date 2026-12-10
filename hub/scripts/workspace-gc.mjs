#!/usr/bin/env node
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {root} from '../src/config.mjs'
import {formatBytes,runWorkspaceGc} from '../src/workspace-gc.mjs'

function usage() {
  return [
    '用法: node hub/scripts/workspace-gc.mjs [选项]',
    '',
    '安全清理终态（已通过 / 已打回）且超期任务目录内的 repository/ 与嵌套 repo/ 子目录。',
    '严禁删除 outputs/、inputs/、REPLY.md、TASK.md、PROGRESS.md、child-artifacts/ 及任何非终态任务。',
    '',
    '选项:',
    '  --dry-run                   预演模式（默认），仅统计不删除任何文件',
    '  --apply                     显式启用真实清理（必须显式传入）',
    '  --retention-hours <N>       终态任务保留小时数（默认: 24）',
    '  --no-prune-git              清理后不执行 git worktree prune',
    '  --workspaces-dir <dir>      指定 workspaces 目录（默认: <HUB_HOME>/workspaces）',
    '  --db <file>                 指定 ledger.sqlite 路径（默认: <HUB_HOME>/data/ledger.sqlite）',
    '  --json                      以 JSON 格式输出完整统计',
    '  -h, --help                  显示帮助信息'
  ].join('\n')
}

export function parseWorkspaceGcArgs(argv) {
  let dryRun=true
  let sawDryRun=false
  let sawApply=false
  let retentionHours=24
  let pruneGitRepos=true
  let workspacesDir=path.join(root,'workspaces')
  let ledgerDbPath=path.join(root,'data','ledger.sqlite')
  let json=false
  let help=false

  for(let i=0;i<argv.length;i++) {
    const arg=argv[i]
    if(arg==='-h' || arg==='--help') {
      help=true
    } else if(arg==='--dry-run') {
      sawDryRun=true
      dryRun=true
    } else if(arg==='--apply') {
      sawApply=true
      dryRun=false
    } else if(arg==='--no-prune-git') {
      pruneGitRepos=false
    } else if(arg==='--json') {
      json=true
    } else if(arg==='--retention-hours' || arg.startsWith('--retention-hours=')) {
      const raw=arg.includes('=') ? arg.slice(arg.indexOf('=')+1) : argv[++i]
      const parsed=Number(raw)
      if(raw===undefined || raw==='' || !Number.isFinite(parsed) || parsed<0) {
        throw new Error(`--retention-hours 参数无效：${raw ?? '(缺失)'}`)
      }
      retentionHours=parsed
    } else if(arg==='--workspaces-dir' || arg.startsWith('--workspaces-dir=')) {
      const raw=arg.includes('=') ? arg.slice(arg.indexOf('=')+1) : argv[++i]
      if(!raw) throw new Error('--workspaces-dir 缺少目录路径')
      workspacesDir=path.resolve(raw)
    } else if(arg==='--db' || arg.startsWith('--db=')) {
      const raw=arg.includes('=') ? arg.slice(arg.indexOf('=')+1) : argv[++i]
      if(!raw) throw new Error('--db 缺少数据库文件路径')
      ledgerDbPath=path.resolve(raw)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }

  if(sawDryRun && sawApply) {
    throw new Error('不能同时传入 --dry-run 与 --apply')
  }

  return {help,dryRun,retentionHours,pruneGitRepos,workspacesDir,ledgerDbPath,json}
}

export function formatGcReport(result,{workspacesDir,retentionHours}) {
  const modeLabel=result.dryRun
    ? '[DRY-RUN 预演模式 · 未修改任何文件]'
    : '[APPLY 实际清理完成]'
  const actionVerb=result.dryRun ? '计划清理' : '已清理'
  const lines=[
    `=== Agent Console 工作区安全 GC ${modeLabel} ===`,
    `工作区目录: ${workspacesDir}`,
    `保留阈值:   ${retentionHours} 小时（仅限终态：已通过 / 已打回，且无活跃运行）`,
    `扫描目录:   ${result.scanned}`,
    `符合条件:   ${result.eligible}`,
    `${actionVerb}子目录: ${result.removedDirs.length}`,
    `${result.dryRun ? '预计释放' : '已释放空间'}: ${formatBytes(result.freedBytes)} (${result.freedBytes} B)`,
    `Git prune 仓库数: ${result.prunedRepos.length}`,
    `错误/跳过告警数: ${result.errors.length}`
  ]
  if(result.removedDirs.length) {
    lines.push('',`${actionVerb}明细（按体积降序，最多展示前 30 项）:`)
    const top=[...result.removedDirs].sort((a,b)=>b.bytes-a.bytes).slice(0,30)
    for(const item of top) {
      const tag=item.isWorktree ? ' [git-worktree]' : ''
      lines.push(`  - ${item.taskId}/${item.subdir}${tag}  (${formatBytes(item.bytes)})`)
    }
    if(result.removedDirs.length>top.length) {
      lines.push(`  ... 另有 ${result.removedDirs.length-top.length} 项`)
    }
  }
  if(result.prunedRepos.length) {
    lines.push('',`已执行 git worktree prune 的仓库:`)
    for(const repo of result.prunedRepos) lines.push(`  - ${repo}`)
  }
  if(result.errors.length) {
    lines.push('',`告警 / 错误明细:`)
    for(const err of result.errors) {
      lines.push(`  ! [${err.code || 'error'}] ${err.path || err.taskId || '-'}: ${err.message}`)
    }
  }
  lines.push(
    '',
    '保护策略: 已严格保留所有非终态任务及 outputs/、inputs/、REPLY.md、TASK.md、PROGRESS.md、child-artifacts/。'
  )
  if(result.dryRun) {
    lines.push('提示: 如确认以上清理范围无误，请显式传入 --apply 执行真实清理。')
  }
  return lines.join('\n')
}

const isDirectEntry=process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)
if(isDirectEntry) {
  try {
    const opts=parseWorkspaceGcArgs(process.argv.slice(2))
    if(opts.help) {
      console.log(usage())
      process.exit(0)
    }
    const result=runWorkspaceGc({
      workspacesDir:opts.workspacesDir,
      ledgerDbPath:opts.ledgerDbPath,
      retentionHours:opts.retentionHours,
      dryRun:opts.dryRun,
      pruneGitRepos:opts.pruneGitRepos
    })
    if(opts.json) {
      console.log(JSON.stringify(result,null,2))
    } else {
      console.log(formatGcReport(result,opts))
    }
    if(result.errors.length>0) process.exitCode=1
  } catch(e) {
    console.error(`工作区 GC 执行失败: ${e?.message || e}`)
    console.error(usage())
    process.exitCode=1
  }
}
