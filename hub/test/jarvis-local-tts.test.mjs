import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {JarvisLocalTTSService, sanitizeTtsText} from '../src/jarvis/local-tts.mjs'
import {PersonalPolicyStore} from '../src/jarvis/personal-policy.mjs'

function makeTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('JarvisLocalTTSService: mock worker synthesis, LRU cache hit, policy voice styles & clean shutdown', async t => {
  const rootDir = makeTmp(t, 'jarvis-tts-test-')
  const voiceDir = path.join(rootDir, '.jarvis', 'voices', 'alice-lily')
  fs.mkdirSync(voiceDir, {recursive: true})
  fs.writeFileSync(path.join(voiceDir, 'ref-03-briefing.wav'), Buffer.from('RIFF....WAVE'))
  fs.writeFileSync(path.join(voiceDir, 'ref-02-warm.wav'), Buffer.from('RIFF....WAVE'))

  // Mock worker script that speaks NDJSON protocol using Node itself (zero MLX model load in unit test)
  const mockWorker = path.join(rootDir, 'mock-tts-worker.mjs')
  fs.writeFileSync(mockWorker, `
import {createInterface} from 'node:readline'
let calls = 0
process.stdout.write(JSON.stringify({ready: true, model_id: 'mock-qwen3-tts', sample_rate: 24000, load_ms: 12, styles: ['briefing', 'warm']}) + '\\n')
const rl = createInterface({input: process.stdin})
rl.on('line', line => {
  const req = JSON.parse(line)
  calls += 1
  const fakeWav = Buffer.from('RIFF' + req.style + ':' + req.text + '#' + calls)
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    style: req.style || 'briefing',
    sample_rate: 24000,
    duration_ms: 1200,
    generation_ms: 15,
    wav_b64: fakeWav.toString('base64')
  }) + '\\n')
})
`, 'utf8')

  const policyStore = new PersonalPolicyStore({homeDir: rootDir})
  assert.deepEqual(policyStore.getPolicy().voice, {
    engine: 'local_clone',
    voice_pack: 'alice-lily',
    style: 'briefing'
  })
  policyStore.savePolicy({voice: {style: 'warm'}})
  assert.equal(policyStore.getPolicy().voice.style, 'warm')

  const svc = new JarvisLocalTTSService({
    homeDir: rootDir,
    personalPolicyStore: policyStore,
    pythonBin: process.execPath,
    workerScript: mockWorker,
    idleShutdownMs: 60_000
  })
  t.after(() => svc.close())

  const statusBefore = svc.getStatus()
  assert.equal(statusBefore.available, true)
  assert.equal(statusBefore.worker_warm, false)
  assert.deepEqual(statusBefore.available_styles, ['briefing', 'warm'])
  assert.equal(statusBefore.style, 'warm')

  assert.equal(sanitizeTtsText('```js\ncode\n``` 你好 **Alice** https://example.com'), '你好 Alice')

  const first = await svc.synthesize({text: '先说结论，任务已完成。'})
  assert.equal(first.cached, false)
  assert.equal(first.style, 'warm')
  assert.equal(first.sampleRate, 24000)
  assert.ok(first.wavBuffer.toString('utf8').includes('warm:先说结论，任务已完成。#1'))
  assert.equal(svc.getStatus().worker_warm, true)

  // Second identical synthesis hits in-memory LRU cache instantly (no second worker call!)
  const second = await svc.synthesize({text: '先说结论，任务已完成。'})
  assert.equal(second.cached, true)
  assert.equal(second.wavBuffer.toString('utf8'), first.wavBuffer.toString('utf8'))

  // Explicit style override synthesizes fresh with briefing
  const third = await svc.synthesize({text: '先说结论，任务已完成。', style: 'briefing'})
  assert.equal(third.cached, false)
  assert.equal(third.style, 'briefing')
  assert.ok(third.wavBuffer.toString('utf8').includes('briefing:先说结论，任务已完成。#2'))

  svc.close()
  assert.equal(svc.getStatus().worker_warm, false)
})
