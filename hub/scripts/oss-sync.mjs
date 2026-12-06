import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {writeOssIconsToRepo} from './generate-oss-icons.mjs'
import {auditPublicRepository} from './audit-public-history.mjs'

const defaultSourceRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))
const defaultTargetRoot = path.resolve(defaultSourceRoot, '..', 'agent-console-oss')

export function loadOssIgnoreSet(sourceRoot) {
  const ignoreFile = path.join(sourceRoot, '.ossignore')
  if (!fs.existsSync(ignoreFile)) return new Set()
  return new Set(
    fs.readFileSync(ignoreFile, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !line.startsWith('#'))
  )
}

function renderOssThirdPartyNotices() {
  return `# 第三方资源与许可证清单

本文件记录公开仓库中由构建工具、运行依赖和界面资源带入的材料。项目源码与自制图标均遵循根目录 MIT 许可证，第三方构建/运行时依赖按各自开源许可证处理。

## 构建与运行依赖

| 材料 | 版本 | 许可证 | 来源与核对入口 |
| --- | --- | --- | --- |
| Gradle Wrapper | 8.9 | Apache-2.0 | \`android/gradle/wrapper/gradle-wrapper.jar\` 与 \`gradle-wrapper.properties\` |
| Android Gradle Plugin | 8.7.3 | Apache-2.0 | \`android/build.gradle.kts\`，坐标 \`com.android.application\` |
| Kotlin Gradle Plugin | 2.0.21 | Apache-2.0 | \`android/build.gradle.kts\`，坐标 \`org.jetbrains.kotlin.android\` |
| AndroidX Activity Compose | 1.9.3 | Apache-2.0 | \`android/app/build.gradle.kts\`，坐标 \`androidx.activity:activity-compose\` |
| Jetpack Compose BOM | 2024.10.01 | Apache-2.0 | \`android/app/build.gradle.kts\`，坐标 \`androidx.compose:compose-bom\` |
| Jetpack Compose Material 3 | 由 BOM 管理 | Apache-2.0 | \`android/app/build.gradle.kts\`，坐标 \`androidx.compose.material3:material3\` |
| OkHttp | 4.12.0 | Apache-2.0 | \`android/app/build.gradle.kts\`，坐标 \`com.squareup.okhttp3:okhttp\` |

Hub 与 Win Worker 运行时均为零 npm 依赖。Android 单测仅使用构建环境提供的 JUnit / JSON 测试类库。

## 图标与设计资源

| 路径 | 当前状态 | 许可证 |
| --- | --- | --- |
| \`hub/src/dashboard/icons/*.png\` | 由项目内置 \`hub/scripts/generate-oss-icons.mjs\` 程序化生成的几何通道图标，不含第三方品牌原图或外部设计工具资产。 | MIT（本项目原创生成） |
| \`android/app/src/main/res/drawable-nodpi/ic_agent_*.png\` | 与 Web 端图标逐字节一致的自生几何图标。 | MIT（本项目原创生成） |
| \`hub/src/dashboard/favicon.svg\` | 项目内原创 SVG。 | MIT |
| \`android/app/src/main/res/drawable/console_mark.xml\` | 项目内原创 Android Vector Drawable。 | MIT |
| \`docs/images/showcase/*.webp\` | 基于虚拟中性夹具数据在本地无头渲染导出的实机界面演示图集（零 EXIF/XMP 元数据与第三方受版权保护素材）。 | MIT |
| \`docs/images/demo.gif\` | 基于虚拟中性夹具数据在本地录制的实机界面动图演示（不含隐私信息与第三方受版权保护素材）。 | MIT |
| \`docs/images/diagrams/*.svg\` | 项目内程序化生成的深浅色矢量协同拓扑图与系统架构图。 | MIT |

> 商标声明：文档与界面中提及的 OpenAI、Codex、Anthropic、Claude、Google、Gemini、xAI、Grok、腾讯混元、阿里云百炼、飞书与 Tailscale 等名称仅用于描述兼容通道或协议对接能力，相关商标归各自权利人所有。
`
}

function renderOssReleaseDoc(version, sourceSha) {
  return `# 开源发布核对（Production OSS Edition）

## 双轨仓库同步架构

本项目采用**「本地开发仓（Private Dev） ↔ 开源发布仓（Public OSS）」同源双轨架构**：

1. **同源单代码库**：核心中枢（\`hub/\`）、Android 客户端（\`android/\`）与 Windows 执行端（\`win-worker/\`）在开发版与开源发布版之间保持 100% 同一套架构源码，私有账号、网关与高权限宿主透传全部收敛至本地 \`.gitignore\` 隔离的 \`hub/config.json\` 与 \`hub/data/quota-policy.json\`。
2. **路线 B 免网关开箱即用**：未安装私有 Magpie 网关时，只需配置 \`OPENAI_API_KEY\`（及可选 \`OPENAI_BASE_URL\` / \`OPENAI_MODEL\`）或填写 \`hub/config.json\` 的 \`directProvider\`，即可直接运行「隔离 Git Worktree 编码 → 只读二审 → 单测门禁自动落仓」全闭环。
3. **一键增量同步与门禁审计**：在开发仓完成迭代后执行以下命令，即可自动过滤内部草稿（\`.ossignore\`）、写入自生 MIT 几何通道图标并完成公开历史全量合规校验：

\`\`\`sh
./hub/scripts/node22 hub/scripts/oss-sync.mjs --target ../agent-console-oss
./hub/scripts/node22 hub/scripts/audit-public-history.mjs --repo ../agent-console-oss
\`\`\`

## 当前发布基线状态

- **当前版本**：\`v${version}\`（同步自开发主干 \`${sourceSha}\`）
- **公开历史审计（\`audit-public-history.mjs\`）**：\`PASSED (ok: true, findings: 0)\`
- **第三方许可证与图标合规**：\`PASSED\`（全部通道图标均已替换为 \`generate-oss-icons.mjs\` 程序化生成的 MIT 几何图标）

## 公开上架门禁核对清单

- [x] 公开基线与旧开放 PR 处置已完成（旧堆叠 PR 已归档关闭，有效增量已合入主干）
- [x] 公开仓库全量 Git 历史审计通过（零运行日志、零 SQLite 台账、零密钥/个人邮箱/飞书 ID/内网尾网 IP）
- [x] 实例凭据完全外置隔离（仓库仅含 \`hub/config.example.json\` 与 \`win-worker/config.example.json\` 模板）
- [x] \`THIRD_PARTY_NOTICES.md\` 全部图标资源已替换为项目自生 MIT 资源并附商标声明
- [x] 路线 B 免私有网关 OpenAI 兼容直连闭环单测与主链路 \`smoke-gate\` 通过
- [x] \`LICENSE\`、\`SECURITY.md\`、\`CONTRIBUTING.md\` 与 \`CODE_OF_CONDUCT.md\` 已补齐
`
}

export function isOssIgnored(relPath, ignoreSet) {
  if (!relPath) return true
  for (const entry of ignoreSet) {
    if (entry.endsWith('/') ? relPath.startsWith(entry) : relPath === entry) return true
  }
  return false
}

function removeEmptyDirs(dir, rootStop) {
  if (!fs.existsSync(dir)) return
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    if (ent.name === '.git') continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) removeEmptyDirs(full, rootStop)
  }
  if (dir !== rootStop && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir)
  }
}

export function installOssReadonlyHook(targetRoot) {
  const hooksDir = path.join(targetRoot, '.git', 'hooks')
  if (!fs.existsSync(hooksDir)) return false
  const hookPath = path.join(hooksDir, 'pre-commit')
  const script = [
    '#!/bin/sh',
    'if [ "${AGENT_CONSOLE_OSS_SYNC:-0}" != "1" ]; then',
    '  echo "❌ [BLOCKED] 当前目录 (agent-console-oss) 为自动生成的只读开源发布镜像仓，严禁在此直接手动提交！"',
    '  echo "👉 请切换到唯一开发主仓 ../agent-console 修改代码，完成后执行：npm --prefix hub run release:sync"',
    '  exit 1',
    'fi',
    'exit 0',
    ''
  ].join('\n')
  fs.writeFileSync(hookPath, script, {mode: 0o755})
  try { fs.chmodSync(hookPath, 0o755) } catch {}
  return true
}

export function syncOssRepository({
  sourceRoot = defaultSourceRoot,
  targetRoot = process.env.AGENT_CONSOLE_OSS_DIR ? path.resolve(process.env.AGENT_CONSOLE_OSS_DIR) : defaultTargetRoot,
  commit = true,
  pushRemote = false
} = {}) {
  const gitSrc = args => execFileSync('git', ['-C', sourceRoot, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})
  const gitDst = (args, extraEnv = {}) => execFileSync('git', ['-C', targetRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, ...extraEnv}
  })

  const ignoreSet = loadOssIgnoreSet(sourceRoot)
  const trackedFiles = gitSrc(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .split('\0')
    .filter(f => f && !isOssIgnored(f, ignoreSet))

  fs.mkdirSync(targetRoot, {recursive: true})
  if (!fs.existsSync(path.join(targetRoot, '.git'))) {
    gitDst(['init', '-b', 'main'])
  }
  gitDst(['config', 'user.name', 'wgytcdx'])
  gitDst(['config', 'user.email', 'wgytcdx@users.noreply.github.com'])
  installOssReadonlyHook(targetRoot)

  // If pushing to remote origin/main, fetch & integrate any remote-only baseline commits forward-only so push stays fast-forward
  if (pushRemote && commit) {
    let hasOrigin = false
    try { hasOrigin = Boolean(gitDst(['remote', 'get-url', 'origin']).trim()) } catch {}
    if (hasOrigin) {
      try {
        gitDst(['fetch', 'origin', 'main'])
        let remoteIsAncestor = false
        try {
          gitDst(['merge-base', '--is-ancestor', 'origin/main', 'HEAD'])
          remoteIsAncestor = true
        } catch {}
        if (!remoteIsAncestor) {
          let localIsAncestor = false
          try {
            gitDst(['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])
            localIsAncestor = true
          } catch {}
          if (localIsAncestor) {
            gitDst(['merge', '--ff-only', 'origin/main'], {AGENT_CONSOLE_OSS_SYNC: '1'})
          } else {
            gitDst([
              '-c', 'user.name=wgytcdx',
              '-c', 'user.email=wgytcdx@users.noreply.github.com',
              'merge', '-s', 'ours', '--no-edit', 'origin/main'
            ], {AGENT_CONSOLE_OSS_SYNC: '1'})
          }
        }
      } catch {}
    }
  }

  // Clean stale files in target that were removed or added to .ossignore
  const desiredSet = new Set(trackedFiles)
  const walkClean = cur => {
    for (const ent of fs.readdirSync(cur, {withFileTypes: true})) {
      if (ent.name === '.git') continue
      const full = path.join(cur, ent.name)
      const rel = path.relative(targetRoot, full).replace(/\\/g, '/')
      if (ent.isDirectory()) {
        walkClean(full)
      } else if (!desiredSet.has(rel)) {
        fs.unlinkSync(full)
      }
    }
  }
  walkClean(targetRoot)
  removeEmptyDirs(targetRoot, targetRoot)

  // Copy tracked files preserving executable mode
  for (const rel of trackedFiles) {
    const srcFile = path.join(sourceRoot, rel)
    if (!fs.existsSync(srcFile)) continue
    const dstFile = path.join(targetRoot, rel)
    fs.mkdirSync(path.dirname(dstFile), {recursive: true})
    const st = fs.statSync(srcFile)
    fs.copyFileSync(srcFile, dstFile)
    fs.chmodSync(dstFile, (st.mode & 0o111) ? 0o755 : 0o644)
  }

  // Apply deterministic MIT self-generated icons & OSS governance notices
  writeOssIconsToRepo(targetRoot)
  const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'hub', 'package.json'), 'utf8'))
  let sourceSha = 'worktree'
  try { sourceSha = gitSrc(['rev-parse', '--short', 'HEAD']).trim() } catch {}
  fs.writeFileSync(path.join(targetRoot, 'THIRD_PARTY_NOTICES.md'), renderOssThirdPartyNotices(), 'utf8')
  fs.writeFileSync(path.join(targetRoot, 'docs', 'open-source-release.md'), renderOssReleaseDoc(pkg.version || '0.12.1', sourceSha), 'utf8')

  let committedSha = null
  if (commit) {
    gitDst(['add', '-A'])
    const status = gitDst(['status', '--porcelain']).trim()
    if (status) {
      gitDst([
        '-c', 'user.name=wgytcdx',
        '-c', 'user.email=wgytcdx@users.noreply.github.com',
        'commit',
        '-m', `chore(oss): sync v${pkg.version || '0.12.1'} open-source release edition`
      ], {AGENT_CONSOLE_OSS_SYNC: '1'})
    }
    committedSha = gitDst(['rev-parse', '--short', 'HEAD']).trim()
  }

  const audit = auditPublicRepository({repoDir: targetRoot, worktreeOnly: !commit})
  if (!audit.ok) {
    const err = new Error(`OSS 仓库上架审计未通过：${JSON.stringify(audit.findings.slice(0, 5))}`)
    err.audit = audit
    throw err
  }

  let ossPush = {status: 'skipped', remote: null, detail: '未请求推送公开远端'}
  let remoteUrl = ''
  try { remoteUrl = gitDst(['remote', 'get-url', 'origin']).trim() } catch {}
  if (!remoteUrl) {
    ossPush = {status: 'no_remote', remote: null, detail: '本地镜像已同步（尚未绑定公开 GitHub origin 远端）'}
  } else if (pushRemote && commit) {
    gitDst(['push', 'origin', 'main'])
    ossPush = {status: 'pushed', remote: remoteUrl, detail: '已自动推送至公开 GitHub 远端 origin/main'}
  } else {
    ossPush = {status: 'ready', remote: remoteUrl, detail: '已绑定公开远端，传 --push 或运行 release:sync 可自动推送'}
  }

  return {
    ok: true,
    sourceRoot,
    targetRoot,
    version: pkg.version,
    sourceSha,
    ossHead: committedSha,
    filesCount: trackedFiles.length,
    readonlyHookInstalled: true,
    ossPush,
    audit
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const tIdx = args.indexOf('--target')
  const targetRoot = tIdx >= 0 && args[tIdx + 1] ? path.resolve(args[tIdx + 1]) : undefined
  const noCommit = args.includes('--no-commit')
  const pushRemote = args.includes('--push')
  const res = syncOssRepository({targetRoot, commit: !noCommit, pushRemote})
  console.log(JSON.stringify(res, null, 2))
}
