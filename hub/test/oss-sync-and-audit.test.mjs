import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {syncOssRepository} from '../scripts/oss-sync.mjs'
import {auditPublicRepository} from '../scripts/audit-public-history.mjs'

const repoRoot = path.resolve(fileURLToPath(new URL('../../', import.meta.url)))
const sha256 = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex')

test('Dual-track OSS sync generates clean public Git repository, MIT icons, and passes full history audit', t => {
  const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-oss-sync-test-'))
  t.after(() => fs.rmSync(tmpTarget, {recursive: true, force: true}))

  const res = syncOssRepository({sourceRoot: repoRoot, targetRoot: tmpTarget, commit: true})
  assert.equal(res.ok, true)
  assert.equal(res.audit.ok, true)
  assert.deepEqual(res.audit.findings, [])
  assert.ok(res.ossHead)

  // Internal planning drafts in .ossignore must not exist in OSS target
  assert.equal(fs.existsSync(path.join(tmpTarget, '.ossignore')), false)
  assert.equal(fs.existsSync(path.join(tmpTarget, 'BRIEF.md')), false)
  assert.equal(fs.existsSync(path.join(tmpTarget, 'PLAN.md')), false)
  assert.equal(fs.existsSync(path.join(tmpTarget, 'hub/config.example.json')), true)

  // Web & Android icons in OSS target are valid PNGs and byte-identical
  for (const name of ['remote', 'dsh', 'codex', 'antigravity', 'gemini', 'claude', 'grok', 'hunyuan']) {
    const webIcon = path.join(tmpTarget, 'hub/src/dashboard/icons', `${name}.png`)
    const androidIcon = path.join(tmpTarget, 'android/app/src/main/res/drawable-nodpi', `ic_agent_${name}.png`)
    const buf = fs.readFileSync(webIcon)
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    assert.equal(sha256(webIcon), sha256(androidIcon))
  }

  // Re-running sync is idempotent and audit remains 100% clean
  const second = syncOssRepository({sourceRoot: repoRoot, targetRoot: tmpTarget, commit: true})
  assert.equal(second.ossHead, res.ossHead, 'idempotent sync produces no empty duplicate commit')
  const fullAudit = auditPublicRepository({repoDir: tmpTarget})
  assert.equal(fullAudit.ok, true)

  // Zero-plaintext salted SHA-256 custom-name gate catches leaked custom persona tokens in both worktree and commit history
  const canaryAscii = ['canary', 'custom', 'persona'].join('-')
  const canaryCjk = ['小', '测', '鱼'].join('')
  const canaryQuoted = `'${['测', '名'].join('')}'`
  const leakPath = path.join(tmpTarget, 'docs', 'canary-leak.md')
  fs.writeFileSync(leakPath, `custom=${canaryAscii} label=${canaryCjk} admin=${canaryQuoted}\n`, 'utf8')
  execFileSync('git', ['-C', tmpTarget, 'add', 'docs/canary-leak.md'])
  const wtAudit = auditPublicRepository({repoDir: tmpTarget, worktreeOnly: true})
  assert.equal(wtAudit.ok, false)
  assert.ok(wtAudit.findings.some(f => f.type === 'custom-identity-digest'))

  execFileSync('git', ['-C', tmpTarget, '-c', 'user.name=test', '-c', 'user.email=test@example.local', 'commit', '-m', 'test canary'], {
    env: {...process.env, AGENT_CONSOLE_OSS_SYNC: '1'}
  })
  const histAudit = auditPublicRepository({repoDir: tmpTarget})
  assert.equal(histAudit.ok, false)
  assert.ok(histAudit.findings.some(f => f.type === 'custom-identity-digest'))
})
