import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fail, now} from './config.mjs'

const assetSeedMode = new WeakMap()
const assetSeedSpecs = new WeakMap()

export const EXTERNAL_ASSET_SEEDS = [
  {id:'cloudbase-hy-image',category:'image',name:'CloudBase 混元生图包',provider:'cloudbase',unit:'张',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:'cloudbase'},
  {id:'cloudbase-hunyuan',category:'llm',name:'CloudBase 混元 Token 池',provider:'cloudbase',unit:'tokens',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:'cloudbase'},
  {id:'colab-pro-plus',category:'gpu',name:'Colab Pro+ 计算单元',provider:'google-colab',unit:'CU',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:null},
  {id:'google-pro-nano',category:'image',name:'Google AI Pro · Nano 生图',provider:'google-pro',unit:'张/日',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:null},
  {id:'kaggle-gpu-t4x2',category:'gpu',name:'Kaggle GPU T4×2 周配额',provider:'kaggle',unit:'小时/周',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:null},
  {id:'bailian-qwen-mt-image',category:'expiring_pack',name:'百炼 qwen-mt-image 体验包',provider:'bailian',unit:'次',total:null,used:0,remaining:null,expires_at:null,resets_at:null,probe_key:null},
  {id:'bailian-qwen-image-21',category:'expiring_pack',name:'百炼 qwen-image-2.1 体验包',provider:'bailian',unit:'次',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'zhipu-starter-media',category:'expiring_pack',name:'智谱图像/视频入门包',provider:'zhipu',unit:'次',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'qiniu-conatus',category:'expiring_pack',name:'七牛云 Conatus 体验额度',provider:'qiniu',unit:'tokens/日',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'deepseek-cash',category:'cash',name:'DeepSeek 现金余额',provider:'deepseek',unit:'CNY',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'simular-box',category:'infra',name:'Simular 远程桌面沙盒',provider:'simular',unit:'积分',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'google-storage',category:'storage',name:'Google One + Drive 云存储',provider:'google',unit:'TB',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'alice-flow-browser',category:'video_image',name:'Flow · 生图/生视频（远端浏览器）',provider:'remote-collab',unit:'点',total:null,used:0,remaining:null,expires_at:null,probe_key:null},
  {id:'alice-gemini-browser',category:'video_image',name:'Gemini · 生图/生视频（远端浏览器）',provider:'remote-collab',unit:'限流制',total:null,used:0,remaining:null,expires_at:null,probe_key:null}
]

export const ALICE_BROWSER_ONLY_ASSET_IDS = new Set([
  'alice-flow-browser',
  'alice-gemini-browser'
])

export function isAliceBrowserOnlySpec(spec) {
  if (!spec || typeof spec !== 'object') return false
  if (ALICE_BROWSER_ONLY_ASSET_IDS.has(String(spec.target_asset_id || '').trim())) return true
  if (spec.execution_mode === 'alice_browser') return true
  if (spec.channel === 'alice-flow' || spec.channel === 'alice-gemini-web') return true
  if (String(spec.target_provider || '').trim() === 'remote-collab') return true
  return false
}

const VALID_STATUSES = new Set(['active', 'exhausted', 'expired', 'paused'])

function roundAmount(value) {
  return Number(Number(value).toFixed(6))
}

export function parseEnvFile(filePath) {
  const out = {}
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#')) continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const key = line.slice(0, eq).trim()
      let val = line.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      out[key] = val
    }
  } catch {}
  return out
}

export function resolveCloudbaseConfig({
  env = process.env,
  envFile = path.join(os.homedir(), 'cloudbase-dsh', '.env')
} = {}) {
  const fromFile = parseEnvFile(envFile)
  const rawPort = env?.CB_PORT ?? fromFile.CB_PORT ?? '8788'
  const parsedPort = Number.parseInt(String(rawPort).trim(), 10)
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 8788
  const rawKey = env?.CB_LOCAL_KEY ?? fromFile.CB_LOCAL_KEY ?? ''
  const localKey = typeof rawKey === 'string' ? rawKey.trim() : ''
  return {port, localKey}
}

export function ensureExternalAssets(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_assets (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      unit TEXT NOT NULL,
      total REAL,
      used REAL NOT NULL DEFAULT 0,
      remaining REAL,
      expires_at TEXT,
      resets_at TEXT,
      probe_key TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS external_asset_compensations (
      id TEXT PRIMARY KEY,
      asset_id TEXT NOT NULL,
      task_id TEXT,
      run_id TEXT,
      delta_used REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','dismissed')),
      error_message TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
  `)
  if (assetSeedMode.get(db) === false) return
  db.prepare("DELETE FROM external_assets WHERE id='google-ultra-flow'").run()
  db.prepare("UPDATE external_assets SET provider='google-colab' WHERE id='colab-pro-plus' AND provider='google-ultra'").run()
  db.prepare("UPDATE external_assets SET provider='remote-collab', name='Flow · 生图/生视频（远端浏览器）' WHERE id='alice-flow-browser' AND provider<>'remote-collab'").run()
  db.prepare("UPDATE external_assets SET provider='remote-collab', name='Gemini · 生图/生视频（远端浏览器）' WHERE id='alice-gemini-browser' AND provider<>'remote-collab'").run()
  const ts = now()
  const seed = db.prepare(`
    INSERT OR IGNORE INTO external_assets(
      id, category, name, provider, unit, total, used, remaining, expires_at, resets_at, probe_key, status, note, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `)
  for (const item of (assetSeedSpecs.get(db) || EXTERNAL_ASSET_SEEDS)) {
    seed.run(
      item.id,
      item.category,
      item.name,
      item.provider,
      item.unit,
      item.total ?? null,
      item.used ?? 0,
      item.remaining ?? null,
      item.expires_at ?? null,
      item.resets_at ?? null,
      item.probe_key ?? null,
      'active',
      item.note ?? '',
      ts
    )
  }
  const nowMs = Date.now()
  const activeRows = db.prepare("SELECT id, expires_at FROM external_assets WHERE status='active' AND expires_at IS NOT NULL").all()
  const markExpired = db.prepare("UPDATE external_assets SET status='expired', updated_at=? WHERE id=?")
  for (const r of activeRows) {
    const exp = Date.parse(r.expires_at)
    if (Number.isFinite(exp) && exp <= nowMs) {
      markExpired.run(ts, r.id)
    }
  }
}

export function configureExternalAssetSeeding(db, {seed = true, seeds = EXTERNAL_ASSET_SEEDS} = {}) {
  assetSeedMode.set(db, Boolean(seed))
  assetSeedSpecs.set(db, Array.isArray(seeds) ? seeds : EXTERNAL_ASSET_SEEDS)
  ensureExternalAssets(db)
}

export function isExternalAssetExpired(asset, nowMs = Date.now()) {
  if (!asset || typeof asset !== 'object') return true
  if (asset.status === 'expired' || asset.status === 'exhausted') return true
  if (asset.expires_at) {
    const exp = Date.parse(asset.expires_at)
    if (Number.isFinite(exp) && exp <= nowMs) return true
  }
  const total = asset.total == null ? null : Number(asset.total)
  const remaining = asset.remaining == null ? null : Number(asset.remaining)
  if (!asset.resets_at && Number.isFinite(total) && total > 0 && Number.isFinite(remaining) && remaining <= 0) {
    return true
  }
  return false
}

export function listExternalAssets(db, {expiringWithinH = null, includeExpired = true, date = new Date()} = {}) {
  ensureExternalAssets(db)
  const nowMs = +date
  let rows = db.prepare('SELECT * FROM external_assets ORDER BY rowid ASC').all()
  if (!includeExpired) {
    rows = rows.filter(row => !isExternalAssetExpired(row, nowMs))
  }
  if (expiringWithinH == null) return rows
  const windowMs = Number(expiringWithinH) * 3600000
  return rows.filter(row => {
    const exp = Date.parse(row.expires_at || '')
    return Number.isFinite(exp) && exp > nowMs && exp - nowMs <= windowMs
  })
}

export function getExternalAsset(db, id) {
  ensureExternalAssets(db)
  if (typeof id !== 'string' || !id.trim()) return null
  return db.prepare('SELECT * FROM external_assets WHERE id=?').get(id.trim()) || null
}

export function updateExternalAsset(db, id, patch = {}, {skipEnsure = false} = {}) {
  if (!skipEnsure) ensureExternalAssets(db)
  if (typeof id !== 'string' || !id.trim()) fail('缺少外部资产编号', 400, 'E_INVALID_ID')
  const row = db.prepare('SELECT * FROM external_assets WHERE id=?').get(id.trim())
  if (!row) fail('外部资产不存在', 404, 'E_NOT_FOUND')

  let nextUsed = Number(row.used ?? 0)
  let nextRemaining = row.remaining == null ? null : Number(row.remaining)
  let nextTotal = row.total == null ? null : Number(row.total)
  let nextExpiresAt = row.expires_at || null
  let nextResetsAt = row.resets_at || null

  const hasTotal = Object.hasOwn(patch, 'total')
  if (hasTotal) {
    if (patch.total !== null && (!Number.isFinite(Number(patch.total)) || Number(patch.total) < 0)) fail('total 数值无效', 400, 'E_RANGE')
    nextTotal = patch.total === null ? null : roundAmount(Number(patch.total))
  }
  for (const [key, value] of [['expires_at', patch.expires_at], ['resets_at', patch.resets_at]]) {
    if (!Object.hasOwn(patch, key)) continue
    if (value !== null && (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))) {
      fail(`${key} 时间无效`, 400, 'E_RANGE')
    }
    if (key === 'expires_at') nextExpiresAt = value === null ? null : new Date(value).toISOString()
    if (key === 'resets_at') nextResetsAt = value === null ? null : new Date(value).toISOString()
  }

  const total = nextTotal

  const deltaVal = patch.delta_used !== undefined ? patch.delta_used : patch.delta
  const hasDelta = deltaVal !== undefined && deltaVal !== null
  const hasUsed = patch.used !== undefined && patch.used !== null
  const hasRemaining = patch.remaining !== undefined && patch.remaining !== null

  if (hasTotal && total !== null && total < (hasUsed ? Number(patch.used) : nextUsed)) fail('total 不能小于已用量', 400, 'E_RANGE')

  if (hasDelta) {
    const delta = Number(deltaVal)
    if (!Number.isFinite(delta)) fail('delta_used 数值无效', 400, 'E_RANGE')
    nextUsed = roundAmount(nextUsed + delta)
    if (nextUsed < 0) fail('已用量不能小于 0', 400, 'E_RANGE')
    if (total !== null) {
      nextUsed = Math.min(total, nextUsed)
      nextRemaining = roundAmount(Math.max(0, total - nextUsed))
    } else if (nextRemaining !== null) {
      nextRemaining = roundAmount(Math.max(0, nextRemaining - delta))
    }
  }

  if (hasUsed) {
    const u = Number(patch.used)
    if (!Number.isFinite(u) || u < 0) fail('used 数值无效', 400, 'E_RANGE')
    nextUsed = roundAmount(u)
    if (!hasRemaining && total !== null) {
      nextRemaining = roundAmount(Math.max(0, total - nextUsed))
    }
  }

  if (hasRemaining) {
    const r = Number(patch.remaining)
    if (!Number.isFinite(r) || r < 0) fail('remaining 数值无效', 400, 'E_RANGE')
    nextRemaining = roundAmount(r)
    if (!hasUsed && !hasDelta && total !== null) {
      nextUsed = roundAmount(Math.max(0, total - nextRemaining))
    }
  }

  if (hasTotal && !hasUsed && !hasRemaining && !hasDelta) {
    nextRemaining = total === null ? null : roundAmount(Math.max(0, total - nextUsed))
  }

  let nextNote = row.note || ''
  if (patch.note !== undefined) {
    if (typeof patch.note !== 'string' || patch.note.length > 1000) fail('note 备注无效', 400)
    nextNote = patch.note.trim()
  }

  let nextStatus = row.status || 'active'
  if (patch.status !== undefined) {
    if (typeof patch.status !== 'string' || !VALID_STATUSES.has(patch.status)) fail('status 状态无效', 400)
    nextStatus = patch.status
  }

  const ts = now()
  db.prepare('UPDATE external_assets SET total=?, used=?, remaining=?, expires_at=?, resets_at=?, note=?, status=?, updated_at=? WHERE id=?')
    .run(nextTotal, nextUsed, nextRemaining, nextExpiresAt, nextResetsAt, nextNote, nextStatus, ts, row.id)
  return db.prepare('SELECT * FROM external_assets WHERE id=?').get(row.id)
}

export function registerExternalAsset(db, payload = {}) {
  ensureExternalAssets(db)
  for (const key of ['id', 'category', 'name', 'provider', 'unit']) {
    if (typeof payload[key] !== 'string' || !payload[key].trim()) fail(`缺少外部资产字段 ${key}`, 400, 'E_INVALID_ASSET')
  }
  const id = payload.id.trim()
  if (db.prepare('SELECT 1 FROM external_assets WHERE id=?').get(id)) fail('外部资产已存在', 409, 'E_EXISTS')
  const number = key => payload[key] == null ? null : Number(payload[key])
  const total = number('total')
  const used = payload.used == null ? 0 : number('used')
  const remaining = number('remaining')
  if ([total, used, remaining].some(value => value !== null && (!Number.isFinite(value) || value < 0))) fail('外部资产数值无效', 400, 'E_RANGE')
  if (total !== null && used > total) fail('total 不能小于已用量', 400, 'E_RANGE')
  for (const key of ['expires_at', 'resets_at']) {
    if (payload[key] !== undefined && payload[key] !== null &&
      (typeof payload[key] !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(payload[key]) || !Number.isFinite(Date.parse(payload[key])))) {
      fail(`${key} 时间无效`, 400, 'E_RANGE')
    }
  }
  const status = payload.status || 'active'
  if (!VALID_STATUSES.has(status)) fail('status 状态无效', 400, 'E_RANGE')
  const ts = now()
  db.prepare(`INSERT INTO external_assets(
    id, category, name, provider, unit, total, used, remaining, expires_at, resets_at, probe_key, status, note, updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, payload.category.trim(), payload.name.trim(), payload.provider.trim(), payload.unit.trim(), total, used,
    remaining ?? (total === null ? null : roundAmount(total - used)),
    payload.expires_at == null ? null : new Date(payload.expires_at).toISOString(),
    payload.resets_at == null ? null : new Date(payload.resets_at).toISOString(),
    typeof payload.probe_key === 'string' && payload.probe_key.trim() ? payload.probe_key.trim() : null,
    status, typeof payload.note === 'string' ? payload.note.trim() : '', ts)
  return getExternalAsset(db, id)
}

const VALID_COMP_STATUSES = new Set(['pending', 'applied', 'dismissed'])

export function recordAssetCompensation(db, {
  id = randomUUID(),
  asset_id,
  delta_used,
  task_id = null,
  run_id = null,
  error_message = '',
  note = '',
  created_at = now()
} = {}) {
  ensureExternalAssets(db)
  if (typeof asset_id !== 'string' || !asset_id.trim()) fail('缺少外部资产编号', 400, 'E_INVALID_ID')
  const delta = Number(delta_used)
  if (!Number.isFinite(delta) || delta <= 0) fail('补偿用量必须为正数', 400, 'E_RANGE')
  const compId = typeof id === 'string' && id.trim() ? id.trim() : randomUUID()
  const safeErr = String(error_message || '').slice(0, 500)
  const safeNote = String(note || '').slice(0, 1000)
  db.prepare(`
    INSERT OR IGNORE INTO external_asset_compensations(
      id, asset_id, task_id, run_id, delta_used, status, error_message, note, created_at, resolved_at
    ) VALUES(?,?,?,?,?,'pending',?,?,?,NULL)
  `).run(compId, asset_id.trim(), task_id || null, run_id || null, roundAmount(delta), safeErr, safeNote, created_at)
  return db.prepare('SELECT * FROM external_asset_compensations WHERE id=?').get(compId)
}

export function listAssetCompensations(db, {status = null, limit = 100} = {}) {
  ensureExternalAssets(db)
  const lim = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 100))
  if (status !== null && status !== undefined) {
    if (typeof status !== 'string' || !VALID_COMP_STATUSES.has(status)) fail('补偿状态无效', 400)
    return db.prepare('SELECT * FROM external_asset_compensations WHERE status=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(status, lim)
  }
  return db.prepare('SELECT * FROM external_asset_compensations ORDER BY created_at DESC, rowid DESC LIMIT ?').all(lim)
}

export function compensateExternalAsset(db, compensationOrId, {note = undefined} = {}) {
  ensureExternalAssets(db)
  const isObj = compensationOrId && typeof compensationOrId === 'object'
  const compId = isObj ? String(compensationOrId.id || '').trim() : String(compensationOrId || '').trim()
  if (!compId) fail('缺少补偿单号', 400, 'E_INVALID_ID')

  db.exec('BEGIN IMMEDIATE')
  try {
    let row = db.prepare('SELECT * FROM external_asset_compensations WHERE id=?').get(compId)
    if (!row && isObj) {
      const assetId = typeof compensationOrId.asset_id === 'string' ? compensationOrId.asset_id.trim() : ''
      const delta = Number(compensationOrId.delta_used)
      if (!assetId) fail('缺少外部资产编号', 400, 'E_INVALID_ID')
      if (!Number.isFinite(delta) || delta <= 0) fail('补偿用量必须为正数', 400, 'E_RANGE')
      db.prepare(`
        INSERT INTO external_asset_compensations(
          id, asset_id, task_id, run_id, delta_used, status, error_message, note, created_at, resolved_at
        ) VALUES(?,?,?,?,?,'pending',?,?,?,NULL)
      `).run(
        compId,
        assetId,
        compensationOrId.task_id || null,
        compensationOrId.run_id || null,
        roundAmount(delta),
        String(compensationOrId.error_message || '').slice(0, 500),
        String(compensationOrId.note || '').slice(0, 1000),
        compensationOrId.created_at || now()
      )
      row = db.prepare('SELECT * FROM external_asset_compensations WHERE id=?').get(compId)
    }
    if (!row) fail('待补偿记录不存在', 404, 'E_NOT_FOUND')
    if (row.status === 'applied') {
      const asset = db.prepare('SELECT * FROM external_assets WHERE id=?').get(row.asset_id) || null
      db.exec('COMMIT')
      return {applied: false, already_applied: true, compensation: row, asset}
    }
    if (row.status === 'dismissed') fail('该补偿记录已作废，无法重复执行', 409, 'E_COMPENSATION_DISMISSED')

    const existingAsset = db.prepare('SELECT * FROM external_assets WHERE id=?').get(row.asset_id)
    if (!existingAsset) fail('外部资产不存在', 404, 'E_NOT_FOUND')

    const patch = {delta_used: row.delta_used}
    if (typeof note === 'string' && note.trim()) {
      if (note.length > 1000) fail('note 备注无效', 400)
      patch.note = note.trim()
    }
    const asset = updateExternalAsset(db, row.asset_id, patch, {skipEnsure: true})
    const ts = now()
    const nextNote = typeof note === 'string' && note.trim() ? note.trim() : row.note
    db.prepare("UPDATE external_asset_compensations SET status='applied', note=?, resolved_at=? WHERE id=?")
      .run(nextNote, ts, row.id)
    const updatedComp = db.prepare('SELECT * FROM external_asset_compensations WHERE id=?').get(row.id)
    db.exec('COMMIT')
    return {applied: true, already_applied: false, compensation: updatedComp, asset}
  } catch (e) {
    try { db.exec('ROLLBACK') } catch {}
    throw e
  }
}

const bridgeProbeCache = new Map()

export async function probeCloudbaseBridge({
  fetchImpl = fetch,
  port = 8788,
  db = null,
  timeoutMs = 1200,
  force = false
} = {}) {
  const useCache = fetchImpl === fetch && !force
  const nowMs = Date.now()
  if (useCache) {
    const hit = bridgeProbeCache.get(port)
    if (hit && hit.value && nowMs - hit.at < 4000) {
      if (db && hit.value.total_tokens !== null && hit.value.total_tokens !== undefined) {
        try {
          ensureExternalAssets(db)
          const row = db.prepare('SELECT total, used FROM external_assets WHERE id=?').get('cloudbase-hunyuan')
          if (row && Number(row.used) !== hit.value.total_tokens) {
            const remaining = row.total == null ? null : roundAmount(Math.max(0, Number(row.total) - hit.value.total_tokens))
            db.prepare('UPDATE external_assets SET used=?, remaining=?, updated_at=? WHERE id=?')
              .run(hit.value.total_tokens, remaining, now(), 'cloudbase-hunyuan')
          }
        } catch {}
      }
      return hit.value
    }
    if (hit?.inflight) return hit.inflight
  }

  const runProbe = async () => {
    const base = `http://127.0.0.1:${port}`
    const requestJson = async pathname => {
      const res = await fetchImpl(`${base}${pathname}`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error'
      })
      if (!res.ok) {
        await res.body?.cancel?.().catch?.(() => {})
        throw new Error(`HTTP_${res.status}`)
      }
      return res.json()
    }

    const [healthRes, usageRes] = await Promise.allSettled([
      requestJson('/health'),
      requestJson('/usage.json')
    ])

    if (healthRes.status !== 'fulfilled' || !healthRes.value || typeof healthRes.value !== 'object') {
      return {online: false}
    }

    const healthData = healthRes.value
    const usageData = usageRes.status === 'fulfilled' && usageRes.value && typeof usageRes.value === 'object'
      ? usageRes.value
      : null

    const rawTokens = usageData?.total_tokens ?? usageData?.totalTokens ??
      usageData?.summary?.total_tokens ?? usageData?.tokens?.total ?? null
    const total_tokens = rawTokens !== null && Number.isFinite(Number(rawTokens)) && Number(rawTokens) >= 0
      ? Number(rawTokens)
      : null

    if (db && total_tokens !== null) {
      try {
        ensureExternalAssets(db)
        const row = db.prepare('SELECT total, used FROM external_assets WHERE id=?').get('cloudbase-hunyuan')
        if (row && Number(row.used) !== total_tokens) {
          const remaining = row.total == null ? null : roundAmount(Math.max(0, Number(row.total) - total_tokens))
          db.prepare('UPDATE external_assets SET used=?, remaining=?, updated_at=? WHERE id=?')
            .run(total_tokens, remaining, now(), 'cloudbase-hunyuan')
        }
      } catch {}
    }

    return {
      online: true,
      env: typeof healthData.env === 'string' ? healthData.env : null,
      models: Array.isArray(healthData.models) ? healthData.models.filter(m => typeof m === 'string') : [],
      total_tokens
    }
  }

  if (!useCache) return runProbe()
  const p = runProbe().then(val => {
    bridgeProbeCache.set(port, {at: Date.now(), value: val, inflight: null})
    return val
  }).finally(() => {
    const cur = bridgeProbeCache.get(port)
    if (cur?.inflight === p) cur.inflight = null
  })
  bridgeProbeCache.set(port, {at: 0, value: null, inflight: p})
  return p
}

export const ASSET_EXPIRING_WINDOW_MS = 7 * 24 * 3600000

export function collectExternalAssetHints(assets, date = new Date()) {
  if (!Array.isArray(assets) || !assets.length) return []
  const nowMs = +date
  const windowMs = ASSET_EXPIRING_WINDOW_MS
  const urgentMs = 24 * 3600000
  const hints = []
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue
    if (!asset.expires_at) continue
    const expiresMs = Date.parse(asset.expires_at)
    if (!Number.isFinite(expiresMs)) continue
    const diff = expiresMs - nowMs
    if (diff <= 0 || diff > windowMs) continue
    const remaining = asset.remaining != null
      ? Number(asset.remaining)
      : (asset.total != null ? Number(asset.total) - Number(asset.used || 0) : 0)
    if (!Number.isFinite(remaining) || remaining <= 0) continue
    hints.push({
      kind: 'expiring_batch',
      urgent: diff <= urgentMs,
      provider: asset.provider,
      title: asset.name,
      detail: `临期余量 ${remaining}${asset.unit ? ' ' + asset.unit : ''}，将于 ${asset.expires_at} 到期`,
      expires_at_utc: asset.expires_at
    })
  }
  return hints.sort((a, b) => a.expires_at_utc.localeCompare(b.expires_at_utc))
}

// Compatibility aliases
export const listAssets = listExternalAssets
export const getAsset = getExternalAsset
export const updateAsset = updateExternalAsset

export function deleteExternalAsset(db, id) {
  ensureExternalAssets(db)
  const cleanId = String(id || '').trim()
  if (!cleanId) fail('请提供资产 id', 400, 'invalid_asset_id')
  const info = db.prepare('DELETE FROM external_assets WHERE id=?').run(cleanId)
  if (!info.changes) fail('未找到该外部资产', 404, 'asset_not_found')
  return {deleted: true, id: cleanId}
}
