import test from 'node:test'
import assert from 'node:assert/strict'
import {runMinimalDemo} from '../scripts/demo-walkthrough.mjs'

test('Minimal zero-Magpie / zero-Feishu / zero-Android reproducible demo task passes end-to-end', async () => {
  const res = await runMinimalDemo({keepOpen: false, quiet: true})
  assert.equal(res.ok, true)
  assert.equal(res.emptyDeliveryBlocked, true)
  assert.equal(res.reviewBlockers, 0)
  assert.equal(res.tokensUsed, 1840)
  assert.notEqual(res.mergedHead, res.initialHead)
})
