import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync, spawn} from 'node:child_process'
import net from 'node:net'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {normalizeQuotas} from '../src/magpie-sync.mjs'
import {listTodayQuarantined, recordRouteFailure} from '../src/daily-quarantine.mjs'
import {isTransientAgyAuthOrNetError} from '../src/adapters/agy.mjs'
import {classifyPackageArtifact} from '../src/output.mjs'

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

test('Codex 默认经 Magpie auto/gpt-6.2-sol 路由组调用（交由 Magpie 统一调度 Business/Plus 账户），且本地 Relay 429 不触发整日封禁', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v088-codex-'))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  fs.mkdirSync(path.join(root, 'workspaces'), {recursive: true})
  fs.mkdirSync(path.join(root, 'logs'), {recursive: true})
  const magpieDir = path.join(root, 'magpie')
  fs.mkdirSync(magpieDir, {recursive: true})
  fs.writeFileSync(path.join(magpieDir, 'logins.json'), JSON.stringify([
    {agent: 'codex', user: 'free@example.com', id: 'free-1', plan: 'free', on: true},
    {agent: 'codex', user: 'plus@example.com', id: 'plus-1', plan: 'plus', on: true},
    {agent: 'codex', user: 'biz@example.com · Team', id: 'team-1', plan: 'team', on: true}
  ]))
  fs.writeFileSync(path.join(magpieDir, 'settings.json'), JSON.stringify({codexAutoReset: []}))

  const ledger = new Ledger(root)
  t.after(() => {
    ledger.db.close()
    fs.rmSync(root, {recursive: true, force: true})
  })

  const nowDate = new Date()
  const readAt = new Date(nowDate.getTime() - 60_000).toISOString()
  const reset5h = new Date(nowDate.getTime() + 4 * 3600_000).toISOString()
  const reset7d = new Date(nowDate.getTime() + 5 * 86400_000).toISOString()

  let plus5hUsed = 81
  let team5hUsed = 0
  const makeSnapshot = () => normalizeQuotas({
    providers: {
      providers: [
        {id: 'codex-pool', name: '共享池', models: ['gpt-6.2-sol'], off: false},
        {id: 'codex', name: 'Codex', models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'], off: false}
      ],
      groups: [
        {
          id: 'auto-gpt-6-2-sol',
          name: 'GPT-6.2 Sol',
          members: ['codex/gpt-6.2-sol', 'codex-pool/gpt-6.2-sol'],
          accounts: ['codex/team-1', 'codex/plus-1']
        }
      ]
    },
    quotas: {
      'codex-pool/carpool': {
        quota: {provider: 'codex-pool', readAt, windows: []}
      },
      'codex/free@example.com': {
        quota: {
          provider: 'codex',
          plan: 'free',
          lapsed: true,
          readAt,
          windows: [{name: '5 hours', used: 5, resetsAt: reset5h}]
        }
      },
      'codex/plus@example.com': {
        quota: {
          provider: 'codex',
          plan: 'plus',
          readAt,
          windows: [
            {name: '5 hours', used: plus5hUsed, resetsAt: reset5h},
            {name: '7 days', used: 20, resetsAt: reset7d}
          ]
        }
      },
      'codex/biz@example.com · team': {
        quota: {
          provider: 'codex',
          plan: 'team',
          readAt,
          windows: [
            {name: '5 hours', used: team5hUsed, resetsAt: reset5h},
            {name: '7 days', used: 0, resetsAt: reset7d}
          ]
        }
      }
    }
  }, nowDate)

  const dispatcher = new Dispatcher(
    ledger,
    {phase1: {codexEnabled: true}, phase2: {codexFullRouting: true}},
    () => {},
    {
      root,
      source: {
        directory: magpieDir,
        snapshot: makeSnapshot,
        publicSnapshot: makeSnapshot,
        usage: () => []
      },
      codexHealth: () => true
    }
  )

  // 1) Even when Plus 5h is 81% used (19% left), Business (team) is ready and Hub delegates via auto/gpt-6.2-sol without locking a single account
  const recommended = dispatcher.recommend('codex')
  assert.equal(recommended.candidates.length, 1)
  assert.equal(recommended.candidates[0].provider, 'auto')
  assert.equal(recommended.candidates[0].model, 'gpt-6.2-sol')
  assert.equal(recommended.candidates[0].account, '')
  assert.equal(recommended.candidates[0].kind, 'auto-group')

  const picked = dispatcher.codexRoute()
  assert.equal(picked.provider, 'auto')
  assert.equal(picked.model, 'gpt-6.2-sol')
  assert.equal(picked.account, '')

  // 2) Only when all backing accounts in the auto group hit 100% used (0% remaining) does Hub block
  plus5hUsed = 100
  team5hUsed = 100
  assert.equal(dispatcher.codexRoute(), null, '全部底层账户额度耗尽时阻断派发')
  assert.equal(dispatcher.backupRouteFor('codex', new Set(['auto'])), null)

  // 3) Local Relay HTTP 429 guard must NOT quarantine codex/* for the day, while real upstream 429 does
  const ignoredLocal = recordRouteFailure(ledger.db, {
    provider: 'codex',
    model: 'gpt-6.2-sol',
    status: null,
    detail: 'Codex 未完成（退出 1，转发 32 次，Relay HTTP 429）',
    now: nowDate
  })
  assert.equal(ignoredLocal, null)
  assert.equal(listTodayQuarantined(ledger.db, nowDate).length, 0)

  assert.equal(isTransientAgyAuthOrNetError('failed to start conversation: backend returned an empty conversation id'), true)
})

test('常规研发任务 (#5248a6dd 模式) 剔除 node_modules、不做生图打分，并提供 Git 变更树与独立安装包流式下载', async t => {
  const port = await freePort()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v088-manifest-'))
  fs.mkdirSync(path.join(root, 'data'), {recursive: true})
  fs.mkdirSync(path.join(root, 'workspaces'), {recursive: true})
  fs.mkdirSync(path.join(root, 'logs'), {recursive: true})
  fs.mkdirSync(path.join(root, 'alice-inbox'), {recursive: true})
  fs.mkdirSync(path.join(root, 'alice-outbox', 'receipts'), {recursive: true})

  const execToken = 'exec-token-v088-secret-1234567890-abcdef'
  const roToken = 'ro-token-v088-secret-6543210987-fedcba'
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    port,
    token: execToken,
    tailscaleIp: '',
    phase1: {codexEnabled: true},
    phase2: {agyEnabled: false, sweepEnabled: false}
  }), {mode: 0o600})
  fs.writeFileSync(path.join(root, 'data', 'dashboard-auth.json'), JSON.stringify({
    token: roToken
  }), {mode: 0o600})

  const ledger = new Ledger(root)
  const task = ledger.tx(() => ledger.create({
    title: '优化实施：tracking-monitor-platform',
    description: '常规研发改造任务，包含嵌套 repo、截图与构建包',
    lead: 'whale',
    assignee: 'codex',
    task_type: 'general'
  }))

  const ws = path.join(root, 'workspaces', task.id)
  const repoDir = path.join(ws, 'repo')
  fs.mkdirSync(path.join(repoDir, 'src'), {recursive: true})
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'fake-pkg'), {recursive: true})
  fs.mkdirSync(path.join(ws, 'outputs'), {recursive: true})

  // Initialize nested git repo with baseline commit + follow-up commit (M, R, D) + untracked screenshot
  execFileSync('/usr/bin/git', ['init', '-b', 'main', repoDir])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.name', 'Test'])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'config', 'user.email', 'test@local'])
  fs.writeFileSync(path.join(repoDir, 'index.html'), '<h1>v1</h1>\n')
  fs.writeFileSync(path.join(repoDir, 'src', 'legacy.js'), 'export const old = 1;\nexport const keep = 2;\n')
  fs.writeFileSync(path.join(repoDir, 'src', 'obsolete.js'), 'export const removeMe = true;\n')
  fs.writeFileSync(path.join(repoDir, 'src', 'untouched.js'), 'export const stable = true;\n')
  execFileSync('/usr/bin/git', ['-C', repoDir, 'add', '.'])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'commit', '-m', 'init baseline'])

  // Follow-up commit: modify index.html, rename legacy.js -> modern.js, delete obsolete.js
  fs.writeFileSync(path.join(repoDir, 'index.html'), '<h1>v2 optimized</h1>\n<main>dashboard</main>\n')
  execFileSync('/usr/bin/git', ['-C', repoDir, 'mv', 'src/legacy.js', 'src/modern.js'])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'rm', 'src/obsolete.js'])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'add', '-A'])
  execFileSync('/usr/bin/git', ['-C', repoDir, 'commit', '-m', 'feat: optimize ui'])

  // Untracked QA screenshot + node_modules junk + deliverable APK / DMG / tar.gz
  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64'
  )
  fs.writeFileSync(path.join(repoDir, 'qa-dashboard.png'), tinyPng)
  fs.writeFileSync(path.join(repoDir, 'node_modules', 'fake-pkg', 'index.js'), 'module.exports = 1;\n')
  fs.writeFileSync(path.join(ws, 'REPLY.md'), '# 交付说明\n已完成改造。\n')
  const apkBytes = Buffer.from('PK\x03\x04FAKE_ANDROID_APK_PAYLOAD_0123456789ABCDEF')
  const dmgBytes = Buffer.from('FAKE_MACOS_DMG_INSTALLER_PAYLOAD_9876543210')
  const tgzBytes = Buffer.from('\x1f\x8b\x08\x00FAKE_RESOURCE_BUNDLE_TAR_GZ')
  fs.writeFileSync(path.join(ws, 'outputs', 'photo-helper-v0.8.8.apk'), apkBytes)
  fs.writeFileSync(path.join(ws, 'outputs', 'AgentConsole-macOS.dmg'), dmgBytes)
  fs.writeFileSync(path.join(ws, 'outputs', 'web-assets-bundle.tar.gz'), tgzBytes)

  // Simulate historical dirty DB row containing node_modules + stale media_evaluations
  const rawDirtyArtifacts = [
    'REPLY.md',
    'repo/index.html',
    'repo/src/modern.js',
    'repo/src/untouched.js',
    'repo/qa-dashboard.png',
    'repo/node_modules/fake-pkg/index.js',
    'repo/.DS_Store',
    'outputs/photo-helper-v0.8.8.apk',
    'outputs/AgentConsole-macOS.dmg',
    'outputs/web-assets-bundle.tar.gz'
  ]
  ledger.db.prepare("UPDATE tasks SET status='待验收', artifacts=? WHERE id=?").run(JSON.stringify(rawDirtyArtifacts), task.id)
  ledger.db.prepare(`
    INSERT INTO media_evaluations(task_id, artifact, evaluator_lead, evaluator_model, score, summary, evaluated_at)
    VALUES(?, 'repo/qa-dashboard.png', 'whale', 'baseline', 87, '旧误评记录', ?)
  `).run(task.id, new Date().toISOString())
  ledger.db.close()

  // Verify package classifier unit contracts
  assert.equal(classifyPackageArtifact('outputs/app.apk')?.installable_android, true)
  assert.equal(classifyPackageArtifact('outputs/Installer.dmg')?.installable_mac, true)
  assert.equal(classifyPackageArtifact('outputs/Bundle.app.zip')?.installable_mac, true)
  assert.equal(classifyPackageArtifact('outputs/assets.tar.gz')?.kind, 'archive')
  assert.equal(classifyPackageArtifact('repo/package.json'), null)

  // Boot live test Hub server pointing at temporary HUB_HOME
  const repoRootDir = fileURLToPath(new URL('../..', import.meta.url))
  const child = spawn(process.execPath, ['hub/src/server.mjs'], {
    cwd: repoRootDir,
    env: {...process.env, HUB_HOME: root},
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => {
    try { child.kill('SIGTERM') } catch {}
    fs.rmSync(root, {recursive: true, force: true})
  })

  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/health`, {headers: {Authorization: `Bearer ${execToken}`}})
      if (r.ok) break
    } catch {}
    await new Promise(r => setTimeout(r, 100))
  }

  // 1) Task view strips node_modules/.DS_Store AND suppresses media_evaluations on general R&D tasks!
  const taskRes = await fetch(`${base}/tasks/${task.id}`, {headers: {Authorization: `Bearer ${execToken}`}})
  assert.equal(taskRes.status, 200)
  const taskView = await taskRes.json()
  assert.equal(taskView.artifacts.some(a => a.includes('node_modules') || a.endsWith('.DS_Store')), false)
  assert.equal(taskView.media_evaluations, undefined, '常规研发任务严禁返回生图打分数据')

  // 2) Manifest endpoint returns independent packages + Git M/U/A/D/tracked entries + default_expanded=true (<=20 files)
  const manRes = await fetch(`${base}/api/dashboard/tasks/${task.id}/manifest`, {
    headers: {Authorization: `Bearer ${roToken}`}
  })
  assert.equal(manRes.status, 200)
  const manifest = await manRes.json()
  assert.equal(manifest.packages.length, 3)
  assert.deepEqual(
    manifest.packages.map(p => [p.file_name, p.kind, p.size_bytes]),
    [
      ['AgentConsole-macOS.dmg', 'mac', dmgBytes.length],
      ['photo-helper-v0.8.8.apk', 'apk', apkBytes.length],
      ['web-assets-bundle.tar.gz', 'archive', tgzBytes.length]
    ]
  )
  const byPath = new Map(manifest.entries.map(e => [e.path, e]))
  assert.equal(byPath.get('repo/index.html')?.status, 'modified')
  assert.equal(byPath.get('repo/src/modern.js')?.status, 'updated')
  assert.equal(byPath.get('repo/src/modern.js')?.old_path, 'repo/src/legacy.js')
  assert.equal(byPath.get('repo/src/obsolete.js')?.status, 'deleted')
  assert.equal(byPath.get('repo/src/untouched.js')?.status, 'tracked')
  assert.equal(byPath.get('repo/qa-dashboard.png')?.status, 'added')
  assert.equal(byPath.get('REPLY.md')?.status, 'added')
  assert.equal(manifest.summary.default_expanded, true, '<=20 个文件时默认展开目录树')

  // 3) Streaming package download (full 200 + Range 206 + HEAD + traversal rejection)
  const dlApk = await fetch(`${base}/tasks/${task.id}/download?name=${encodeURIComponent('outputs/photo-helper-v0.8.8.apk')}`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(dlApk.status, 200)
  assert.equal(dlApk.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.match(dlApk.headers.get('content-disposition') || '', /photo-helper-v0\.8\.8\.apk/)
  const gotApk = Buffer.from(await dlApk.arrayBuffer())
  assert.deepEqual(gotApk, apkBytes)

  const dlRange = await fetch(`${base}/api/dashboard/tasks/${task.id}/download?name=${encodeURIComponent('outputs/AgentConsole-macOS.dmg')}`, {
    headers: {
      Authorization: `Bearer ${roToken}`,
      Range: 'bytes=0-13'
    }
  })
  assert.equal(dlRange.status, 206)
  assert.equal(dlRange.headers.get('content-type'), 'application/x-apple-diskimage')
  assert.deepEqual(Buffer.from(await dlRange.arrayBuffer()), dmgBytes.subarray(0, 14))

  const badTraversal = await fetch(`${base}/tasks/${task.id}/download?name=${encodeURIComponent('../config.json')}`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(badTraversal.status, 403)

  // 4) Create a >20 file general task and verify default_expanded === false (collapsed tree by default)
  const largeCreateRes = await fetch(`${base}/tasks`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({title: '多文件项目验证', description: '超过 20 个文件默认折叠', lead: 'whale', assignee: 'codex', task_type: 'general'})
  })
  assert.equal(largeCreateRes.status, 200)
  const largeTask = await largeCreateRes.json()
  const largeWs = path.join(root, 'workspaces', largeTask.id, 'src')
  fs.mkdirSync(largeWs, {recursive: true})
  const manyArts = []
  for (let i = 1; i <= 25; i++) {
    const rel = `src/mod_${String(i).padStart(2, '0')}.js`
    fs.writeFileSync(path.join(root, 'workspaces', largeTask.id, rel), `export const v = ${i};\n`)
    manyArts.push(rel)
  }
  const patchDb = new Ledger(root)
  patchDb.db.prepare("UPDATE tasks SET status='待验收', artifacts=? WHERE id=?").run(JSON.stringify(manyArts), largeTask.id)
  patchDb.db.close()

  const largeManRes = await fetch(`${base}/tasks/${largeTask.id}/manifest`, {
    headers: {Authorization: `Bearer ${execToken}`}
  })
  assert.equal(largeManRes.status, 200)
  const largeManifest = await largeManRes.json()
  assert.equal(largeManifest.summary.total_files, 25)
  assert.equal(largeManifest.summary.default_expanded, false, '>20 个文件时默认折叠目录树')
})
