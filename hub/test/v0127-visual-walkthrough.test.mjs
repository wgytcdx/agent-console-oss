import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const css = fs.readFileSync(path.join(repoRoot, 'hub', 'src', 'dashboard', 'dashboard.css'), 'utf8')
const js = fs.readFileSync(path.join(repoRoot, 'hub', 'src', 'dashboard', 'dashboard.js'), 'utf8')

test('v0.12.7：aligned-card 不得被 contain:layout 隔离（否则 subgrid 失效导致额度卡片叠压）', () => {
  const rule = css.split('\n').find(l => /\.card:not\(#notif-panel\)/.test(l) && /contain:layout/.test(l))
  assert.ok(rule, '仍应保留卡片布局隔离性能优化')
  assert.match(rule, /:not\(\.aligned-card\)/)
  assert.match(css, /\.aligned-card\{grid-row:span 6;grid-template-rows:subgrid/)
})

test('v0.12.7：详情操作栏按「标签 + 控件」成组换行，窄屏单列铺满不横向溢出', () => {
  assert.match(js, /'detail-action-field'/)
  assert.doesNotMatch(js, /leftBar\.append\(make\('span','执行者','meta'\),assignIconSlot,sel,make\('span','节点','meta'\)/)
  assert.match(css, /@media \(max-width:640px\)\{\s*\.detail-action-bar\{flex-direction:column;align-items:stretch\}/)
})

test('v0.12.7：新建任务输入框内边距不被 textarea.composer-textarea 的 field 基础规则覆盖', () => {
  assert.match(css, /textarea\.composer-textarea\{width:100%;height:auto;min-height:112px;[^}]*padding:var\(--sp-3\) var\(--sp-4\)/)
})

test('v0.12.7：巡检 RSI 长标签可换行', () => {
  assert.match(css, /\.rsi-inline-chips \.tag\{[^}]*white-space:normal/)
})
