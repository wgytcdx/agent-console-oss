import {EXTERNAL_ASSET_SEEDS} from '../../src/external-assets.mjs'
import {Ledger} from '../../src/ledger.mjs'

const entries = {
  'cloudbase-hy-image': {total: 240, used: 12},
  'cloudbase-hunyuan': {total: 2000000},
  'colab-pro-plus': {total: 8},
  'kaggle-gpu-t4x2': {total: 6},
  'bailian-qwen-mt-image': {total: 9, expires_at: '2040-04-07T00:00:00Z'},
  'bailian-qwen-image-21': {total: 4, expires_at: '2040-05-01T00:00:00Z'},
  'qiniu-conatus': {total: 32, expires_at: '2040-04-10T00:00:00Z'},
  'deepseek-cash': {total: 18},
  'simular-box': {total: 128},
  'alice-flow-browser': {remaining: 24, note: '浏览器测试资产'}
}

function applyFixtureSeeds(db) {
  const update = db.prepare(`UPDATE external_assets
    SET total=?, used=?, remaining=?, expires_at=?, note=? WHERE id=?`)
  for (const [id, patch] of Object.entries(entries)) {
    const total = patch.total ?? null
    const used = patch.used ?? 0
    const remaining = patch.remaining ?? (total == null ? null : total - used)
    update.run(total, used, remaining, patch.expires_at ?? null, patch.note ?? '', id)
  }
}

export function createAssetTestLedger(root) {
  const ledger = new Ledger(root)
  applyFixtureSeeds(ledger.db)
  return ledger
}

export const EXTERNAL_ASSET_TEST_SEEDS = EXTERNAL_ASSET_SEEDS.map(asset => {
  const patch = entries[asset.id] || {}
  const total = patch.total ?? asset.total ?? null
  const used = patch.used ?? 0
  return {...asset, ...patch, total, used, remaining: patch.remaining ?? (total == null ? null : total - used)}
})
