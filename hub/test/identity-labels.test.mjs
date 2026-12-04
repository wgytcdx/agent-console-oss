import test from 'node:test'
import assert from 'node:assert/strict'
import {identityLabels, publicIdentityLabels} from '../src/identity.mjs'

test('identity labels use neutral defaults and accept bounded instance overrides', () => {
  const defaults = identityLabels()
  assert.equal(defaults.agents.admin, '管理员')
  assert.equal(defaults.agents.whale, 'DSH')
  assert.equal(defaults.agents.dot, '本机 Codex')
  assert.equal(defaults.agents.alice, '远端协同')
  assert.equal(defaults.providers['codex-pool'], 'Codex 共享池')
  assert.equal(defaults.providers['codex-sub'], 'Codex 订阅账户')
  assert.equal(defaults.providers.direct, 'OpenAI 兼容直连')

  const labels = publicIdentityLabels({
    identityLabels: {
      agents: {admin: '运营管理员'},
      providers: {'codex-pool': '团队 Codex 池', ignored: 42}
    }
  })
  assert.equal(labels.agents.admin, '运营管理员')
  assert.equal(labels.providers['codex-pool'], '团队 Codex 池')
  assert.equal(labels.providers.ignored, undefined)
})

test('identity label overrides reject empty and oversized values', () => {
  const labels = identityLabels({
    identityLabels: {
      agents: {
        admin: ' ',
        hub: 'x'.repeat(81)
      }
    }
  })
  assert.equal(labels.agents.admin, '管理员')
  assert.equal(labels.agents.hub, 'Hub')
})
