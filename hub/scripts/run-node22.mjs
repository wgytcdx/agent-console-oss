#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'

function isNode2213Plus(verStr) {
  const [maj, min] = String(verStr || '').split('.').map(Number)
  return maj > 22 || (maj === 22 && min >= 13)
}

function findNode22Binary() {
  if (isNode2213Plus(process.versions.node)) {
    return process.execPath
  }
  const home = os.homedir()
  const candidates = []
  if (process.env.HUB_NODE) candidates.push(process.env.HUB_NODE)

  const nvmVersionsDir = path.join(home, '.nvm', 'versions', 'node')
  if (fs.existsSync(nvmVersionsDir)) {
    try {
      const dirs = fs.readdirSync(nvmVersionsDir)
        .filter(d => /^v(\d+)\./.test(d))
        .sort((a, b) => b.localeCompare(a, undefined, {numeric: true}))
      for (const d of dirs) {
        if (isNode2213Plus(d.replace(/^v/, ''))) {
          candidates.push(path.join(nvmVersionsDir, d, 'bin', 'node'))
        }
      }
    } catch {}
  }

  candidates.push(
    '/opt/homebrew/opt/node@22/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/opt/node@22/bin/node',
    '/usr/local/opt/node/bin/node',
    '/usr/local/bin/node',
    path.join(home, '.volta', 'bin', 'node'),
    path.join(home, '.local', 'share', 'mise', 'shims', 'node'),
    path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin', 'node')
  )

  for (const bin of candidates) {
    if (!bin || !fs.existsSync(bin)) continue
    try {
      const check = spawnSync(bin, [
        '--disable-warning=ExperimentalWarning',
        '-e',
        'const [maj,min]=process.versions.node.split(".").map(Number); if(!(maj>22||(maj===22&&min>=13))) process.exit(1); require("node:sqlite");'
      ], {stdio: 'ignore', timeout: 3000})
      if (check.status === 0) return bin
    } catch {}
  }
  return null
}

const targetNode = findNode22Binary()
if (!targetNode) {
  console.error('❌ 未检测到可用的 Node.js >= 22.13.0（需内置 node:sqlite）。请安装 Node 22 LTS（如 nvm install 22 或 brew install node@22）。')
  process.exit(1)
}

const child = spawnSync(targetNode, ['--disable-warning=ExperimentalWarning', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env
})

if (child.signal) {
  process.kill(process.pid, child.signal)
}
process.exit(child.status ?? 0)
