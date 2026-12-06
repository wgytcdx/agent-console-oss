#!/usr/bin/env node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {randomBytes} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {privateJson, root as defaultHubRoot} from '../src/config.mjs'
import {Ledger} from '../src/ledger.mjs'
import {NodeManager} from '../src/nodes.mjs'
import {inspectOnboardingStatus} from '../src/onboarding.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const defaultRepoRoot = path.resolve(__dirname, '..', '..')

function readHubVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(defaultRepoRoot, 'hub', 'package.json'), 'utf8'))
    return pkg.version ? `v${pkg.version}` : 'v0.13.2'
  } catch {
    return 'v0.13.2'
  }
}

function probeLocalMagpie(urlStr = 'http://127.0.0.1:3425') {
  return new Promise(resolve => {
    let u
    try { u = new URL('/v1/models', urlStr) } catch { return resolve(false) }
    const req = http.request({host: u.hostname, port: Number(u.port) || 3425, path: u.pathname, method: 'GET', timeout: 1200}, res => {
      res.resume()
      resolve((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 500)
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
    req.end()
  })
}

export function initializeHubWorkspace({hubRoot = defaultHubRoot, port = 42861} = {}) {
  const resolvedHubRoot = path.resolve(hubRoot)
  for (const sub of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(resolvedHubRoot, sub), {recursive: true, mode: 0o700})
  }
  const cfgPath = path.join(resolvedHubRoot, 'config.json')
  let created = false
  if (!fs.existsSync(cfgPath)) {
    const token = randomBytes(24).toString('hex')
    const initialConfig = {
      token,
      port,
      tailscaleIp: '',
      magpie: {
        enabled: false,
        url: 'http://127.0.0.1:3425'
      },
      externalAssets: {
        seedPreset: 'clean'
      },
      directProvider: {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'AGENT_CONSOLE_OPENAI_API_KEY',
        model: 'gpt-4o-mini'
      },
      notifications: {
        webhook: {
          enabled: false,
          url: '',
          format: 'auto'
        }
      },
      plugins: {
        disabledAgents: [],
        customAgents: []
      },
      phase1: {
        codexEnabled: false,
        admittedDshProviders: []
      },
      phase2: {
        agyEnabled: false,
        sweepEnabled: true
      }
    }
    fs.writeFileSync(cfgPath, JSON.stringify(initialConfig, null, 2) + '\n', {mode: 0o600})
    try { fs.chmodSync(cfgPath, 0o600) } catch {}
    created = true
  } else {
    try { fs.chmodSync(cfgPath, 0o600) } catch {}
  }
  const cfg = privateJson(cfgPath)
  return {created, cfgPath, port: cfg.port || port, cfg}
}

export function formatOnboardingTextReport(report, {cfgPath = 'hub/config.json', createdConfig = false} = {}) {
  const lines = []
  lines.push('============================================================')
  lines.push(`  Agent Console · 开箱即用环境自检与接入向导 (${readHubVersion()})`)
  lines.push('============================================================')
  if (createdConfig) {
    lines.push(`[✓] 已自动初始化私密配置：${cfgPath} (权限 0600，干净台账模式)`)
    lines.push('')
  }
  lines.push('一、控制台必须环境与必要条件（Required Prerequisites）')
  for (const item of report.required_prerequisites) {
    const icon = item.ok ? '✓' : '✗'
    lines.push(`  [${icon}] ${item.label}：${item.status}`)
    if (!item.ok && item.fix_hint) {
      lines.push(`      ↳ 修复指引：${item.fix_hint}`)
    }
  }
  lines.push(`  [*] 执行渠道最低要求：${report.summary.minimum_execution_rule}`)
  lines.push('')
  lines.push('二、可插拔选配组件（Optional Pluggable Modules）')
  for (const comp of report.optional_components) {
    const icon = comp.enabled ? '●' : '○'
    lines.push(`  [${icon}] [${comp.category}] ${comp.label} — ${comp.status}`)
  }
  lines.push('')
  lines.push('三、三步快速接入（Human & Agent Onboarding）')
  lines.push('  Step 1. 启动服务：npm --prefix hub start')
  lines.push(`  Step 2. 浏览器访问：${report.summary.mcp_http_endpoint.replace(/\/mcp$/, '')}`)
  lines.push(`          （一键查看配对口令：node -e "console.log(JSON.parse(require('fs').readFileSync('${cfgPath}','utf8')).token)"）`)
  lines.push('  Step 3. 挂载通用 MCP 协作服务到你的智能体：')
  lines.push(`          • Claude Code 一行命令：${report.mcp_client_configs.claude_code_cli}`)
  lines.push(`          • HTTP MCP 地址：${report.summary.mcp_http_endpoint}`)
  lines.push('          • 完整可粘贴提示词见：docs/agent-onboarding.md 或 Web 顶部「🧭 接入与插件」面板')
  lines.push('============================================================')
  return lines.join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const isInit = argv.includes('--init')
  const asJson = argv.includes('--json')
  const pIdx = argv.indexOf('--port')
  const rawPort = (pIdx >= 0 && argv[pIdx + 1]) ? Number(argv[pIdx + 1]) : (process.env.PORT ? Number(process.env.PORT) : 42861)
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 42861
  const hubRoot = process.env.HUB_HOME ? path.resolve(process.env.HUB_HOME) : defaultHubRoot
  const repoRoot = path.resolve(hubRoot, '..') === defaultRepoRoot ? defaultRepoRoot : path.resolve(hubRoot, '..')

  let createdConfig = false
  let cfg = {}
  const cfgPath = path.join(hubRoot, 'config.json')

  if (isInit) {
    const res = initializeHubWorkspace({hubRoot, port})
    createdConfig = res.created
    cfg = res.cfg
  } else if (fs.existsSync(cfgPath)) {
    try { cfg = privateJson(cfgPath) } catch {}
  }

  let ledger = null
  let nodes = null
  try {
    const dbFile = path.join(hubRoot, 'data', 'hub.db')
    if (!isInit && fs.existsSync(dbFile)) {
      ledger = new Ledger(hubRoot, () => {}, {cfg})
      nodes = new NodeManager(ledger.db, cfg)
    }
    const magpieUrl = cfg?.magpie?.url || 'http://127.0.0.1:3425'
    const liveMagpie = !isInit ? await probeLocalMagpie(magpieUrl) : false
    const effectiveCfg = liveMagpie
      ? {...cfg, magpie: {...(cfg?.magpie || {}), liveConnected: true}}
      : cfg
    const report = inspectOnboardingStatus({cfg: effectiveCfg, root: hubRoot, ledger, nodes, repoRootHint: repoRoot})
    if (asJson) {
      console.log(JSON.stringify({...report, created_config: createdConfig, config_path: cfgPath}, null, 2))
    } else {
      console.log(formatOnboardingTextReport(report, {cfgPath, createdConfig}))
    }
    if (!report.ok && !isInit) {
      process.exitCode = 1
    }
  } finally {
    try { ledger?.db?.close?.() } catch {}
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  void main()
}
