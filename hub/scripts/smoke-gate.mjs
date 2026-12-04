#!/usr/bin/env node
// 合并/发布前冒烟门禁：一令跑完 hub/test/smoke.test.mjs 的主链路连通性检查。
// 用法（仓库根目录）：node hub/scripts/smoke-gate.mjs
// 退出码：全部链路通 → 0；任一链路不通 → 非零，禁止合并/发布。
// 门禁位置：见 hub/README.md「合并/发布检查清单」。
import {spawnSync} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {runDashboardUiSmoke} from '../src/ui-smoke.mjs'

const hubDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testFile = path.join(hubDir, 'test', 'smoke.test.mjs')
console.log('[smoke-gate] 跑主链路冒烟：生命周期 / 拆分扇出 / 额度门禁 / 派发队列 …')
const res = spawnSync(process.execPath, ['--test', testFile], {cwd: hubDir, stdio: 'inherit'})
if (res.error) {
  console.error('[smoke-gate] 启动测试失败：', res.error.message)
  process.exit(2)
}
if (res.status !== 0) {
  console.error('[smoke-gate] 门禁未通过（退出码 ' + res.status + '），禁止合并/发布，先修链路。')
  process.exit(res.status ?? 2)
}
if (!process.argv.includes('--skip-ui')) {
  const ui=await runDashboardUiSmoke()
  console.log('[smoke-gate] 页面实测',JSON.stringify(ui))
  if (!ui.passed && !ui.skipped) process.exitCode=1
}
if (!process.exitCode) console.log('[smoke-gate] 门禁通过。')
