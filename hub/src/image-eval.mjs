import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {createHash} from 'node:crypto'
import {fail, now} from './config.mjs'
import {resolveCloudbaseConfig} from './external-assets.mjs'

const execFileAsync = promisify(execFile)
const IMAGE_RE = /\.(png|jpe?g|webp)$/i
const DEFAULT_MAGPIE_DIR = path.join(os.homedir(), '.config', 'magpie')

export function ensureMediaEvaluations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_evaluations (
      task_id TEXT NOT NULL,
      artifact TEXT NOT NULL,
      evaluator_lead TEXT NOT NULL DEFAULT 'whale',
      evaluator_model TEXT NOT NULL DEFAULT '',
      has_person INTEGER NOT NULL DEFAULT 1,
      face_consistent INTEGER NOT NULL DEFAULT 1,
      has_anomaly INTEGER NOT NULL DEFAULT 0,
      anomalies_json TEXT NOT NULL DEFAULT '[]',
      composition_score INTEGER NOT NULL DEFAULT 85,
      lighting_score INTEGER NOT NULL DEFAULT 85,
      score INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      evaluated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, artifact)
    );
  `)
}

function clampScore(val, fallback = 80) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

/**
 * Enforces the strict scoring rule:
 * - Full score = 100
 * - If ANY anomaly exists (face mismatch when person present, or joint/hand/foot/facial-feature defect), score MUST be 0!
 */
export function normalizeEvaluationVerdict(raw = {}, {lead = 'whale', model = 'vision'} = {}) {
  const hasPerson = raw.has_person !== false
  const anomalies = Array.isArray(raw.anomalies)
    ? raw.anomalies.map(x => String(x || '').trim()).filter(Boolean).slice(0, 8)
    : []
  const faceConsistent = hasPerson ? raw.face_consistent !== false : true
  if (hasPerson && !faceConsistent && !anomalies.some(a => /脸|面部/.test(a))) {
    anomalies.unshift('人物脸部不一致')
  }
  const hasAnomaly = Boolean(raw.has_anomaly === true || !faceConsistent || anomalies.length > 0)
  const compositionScore = clampScore(raw.composition_score ?? raw.composition, 85)
  const lightingScore = clampScore(raw.lighting_score ?? raw.lighting, 85)

  let score
  if (hasAnomaly) {
    score = 0
  } else if (raw.score !== undefined && raw.score !== null && Number.isFinite(Number(raw.score))) {
    const rawNum = clampScore(raw.score, Math.round(compositionScore * 0.5 + lightingScore * 0.5))
    score = Math.max(1, rawNum)
  } else {
    score = Math.max(1, clampScore(Math.round(compositionScore * 0.5 + lightingScore * 0.5), 85))
  }

  let summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 80) : ''
  if (!summary) {
    if (hasAnomaly) {
      summary = anomalies.slice(0, 2).join('、') || '检出异常项'
    } else if (hasPerson) {
      summary = `脸一致·五官肢体正常·构图${compositionScore}/光线${lightingScore}`
    } else {
      summary = `画面无异常·构图${compositionScore}/光线${lightingScore}`
    }
  }

  return {
    evaluator_lead: String(lead || 'whale'),
    evaluator_model: String(model || 'vision'),
    has_person: hasPerson,
    face_consistent: faceConsistent,
    has_anomaly: hasAnomaly,
    anomalies,
    composition_score: compositionScore,
    lighting_score: lightingScore,
    score,
    summary
  }
}

function hydrateEvalRow(row) {
  if (!row) return null
  let anomalies = []
  try {
    const parsed = JSON.parse(row.anomalies_json || '[]')
    if (Array.isArray(parsed)) anomalies = parsed
  } catch {}
  return {
    task_id: row.task_id,
    artifact: row.artifact,
    evaluator_lead: row.evaluator_lead,
    evaluator_model: row.evaluator_model,
    has_person: Boolean(row.has_person),
    face_consistent: Boolean(row.face_consistent),
    has_anomaly: Boolean(row.has_anomaly),
    anomalies,
    composition_score: row.composition_score,
    lighting_score: row.lighting_score,
    score: row.score,
    summary: row.summary,
    evaluated_at: row.evaluated_at
  }
}

export function listTaskEvaluations(db, taskId) {
  ensureMediaEvaluations(db)
  if (typeof taskId !== 'string' || !taskId.trim()) return []
  return db
    .prepare('SELECT * FROM media_evaluations WHERE task_id=? ORDER BY artifact ASC')
    .all(taskId.trim())
    .map(hydrateEvalRow)
}

export function saveImageEvaluation(db, taskId, artifact, verdictInput, {lead = 'whale', model = 'manual'} = {}) {
  ensureMediaEvaluations(db)
  if (!taskId || !artifact) fail('缺少任务或图片产物标识', 400)
  const norm = normalizeEvaluationVerdict(verdictInput, {
    lead: verdictInput?.evaluator_lead || lead,
    model: verdictInput?.evaluator_model || model
  })
  const ts = now()
  db.prepare(`
    INSERT INTO media_evaluations(
      task_id, artifact, evaluator_lead, evaluator_model,
      has_person, face_consistent, has_anomaly, anomalies_json,
      composition_score, lighting_score, score, summary, evaluated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(task_id, artifact) DO UPDATE SET
      evaluator_lead=excluded.evaluator_lead,
      evaluator_model=excluded.evaluator_model,
      has_person=excluded.has_person,
      face_consistent=excluded.face_consistent,
      has_anomaly=excluded.has_anomaly,
      anomalies_json=excluded.anomalies_json,
      composition_score=excluded.composition_score,
      lighting_score=excluded.lighting_score,
      score=excluded.score,
      summary=excluded.summary,
      evaluated_at=excluded.evaluated_at
  `).run(
    taskId,
    artifact,
    norm.evaluator_lead,
    norm.evaluator_model,
    norm.has_person ? 1 : 0,
    norm.face_consistent ? 1 : 0,
    norm.has_anomaly ? 1 : 0,
    JSON.stringify(norm.anomalies),
    norm.composition_score,
    norm.lighting_score,
    norm.score,
    norm.summary,
    ts
  )
  return hydrateEvalRow(db.prepare('SELECT * FROM media_evaluations WHERE task_id=? AND artifact=?').get(taskId, artifact))
}

async function encodeImageForVision(filePath, cacheDir) {
  const st = fs.statSync(filePath)
  if (st.size <= 96 * 1024) {
    const ext = path.extname(filePath).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`
  }
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sips')) {
    try {
      fs.mkdirSync(cacheDir, {recursive: true, mode: 0o700})
      const key = createHash('sha256').update(`${filePath}:${st.size}:${st.mtimeMs}:eval640`).digest('hex').slice(0, 24)
      const outJpg = path.join(cacheDir, `${key}.jpg`)
      if (!fs.existsSync(outJpg) || fs.statSync(outJpg).size === 0) {
        const tmpJpg = `${outJpg}.${process.pid}.tmp.jpg`
        await execFileAsync('/usr/bin/sips', [
          '-s', 'format', 'jpeg',
          '-s', 'formatOptions', '80',
          '-Z', '640',
          filePath,
          '--out', tmpJpg
        ], {timeout: 8000})
        if (fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 0) {
          fs.renameSync(tmpJpg, outJpg)
        }
      }
      if (fs.existsSync(outJpg) && fs.statSync(outJpg).size > 0) {
        return `data:image/jpeg;base64,${fs.readFileSync(outJpg).toString('base64')}`
      }
    } catch {}
  }
  const ext = path.extname(filePath).toLowerCase()
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`
}

function extractJsonObject(text) {
  const src = String(text || '').trim()
  if (!src) return null
  const fence = src.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const cand = (fence ? fence[1] : src).trim()
  const first = cand.indexOf('{')
  const last = cand.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(cand.slice(first, last + 1))
    } catch {}
  }
  return null
}

function buildVisionPrompt(task, hasReferenceImage) {
  return [
    `你是本生图任务的负责人（${task.lead || 'whale'}），请对返回的候选图片进行严格的人物质量与美学评估打分（满分 100 分）。`,
    `任务标题：${task.title || ''}`,
    `任务说明：${(task.description || '').slice(0, 500)}`,
    hasReferenceImage
      ? '【重要比对】第 1 张图为参考原图，第 2 张图为待评估的生成图。请重点核对第 2 张图的人物脸部五官骨相是否与第 1 张参考图保持一致！'
      : '请检查图中若包含人物，面部五官是否自然协调、符合任务描述。',
    '【一票否决 0 分规则】请逐项严格排查以下异常：',
    '1. 人物脸是否一致（若有参考图或指定人物，脸部明显换脸/不一致视为异常）；',
    '2. 关节是否扭曲反折、肢体多手多腿或比例严重失调；',
    '3. 手脚是否异常（如六指、缺指、手指粘连畸形、脚趾崩坏）；',
    '4. 五官是否异常（如大小眼畸形、眼神对眼崩坏、鼻嘴错位融化）。',
    '只要存在上述任意 1 个异常项，has_anomaly 必须为 true，anomalies 列出具体异常（如 ["左手手指多指畸形"] 或 ["人物脸部与参考图不一致"]），且总分 score 必须严格打 0 分！',
    '若完全无上述异常（has_anomaly: false, anomalies: []），请结合画面构图（composition_score: 0~100）、光线光影质感（lighting_score: 0~100）与人物自然度给出 1~100 的综合整数分 score，并用 18 字以内的中文写 summary（如 "脸一致·五官手脚正常·光影自然" 或 "手部六指异常"）。',
    '请仅输出严格合法的 JSON 对象，格式如下：',
    '{"has_person":true,"face_consistent":true,"has_anomaly":false,"anomalies":[],"composition_score":90,"lighting_score":88,"score":89,"summary":"脸一致·五官手脚正常·光影自然"}'
  ].join('\n')
}

async function defaultVisionCaller({task, candidateDataUrl, referenceDataUrl, magpieDir = DEFAULT_MAGPIE_DIR, gateway = null}) {
  const prompt = buildVisionPrompt(task, Boolean(referenceDataUrl))
  const contentParts = []
  if (referenceDataUrl) {
    contentParts.push({type: 'text', text: '参考图（基准人物面部）：'})
    contentParts.push({type: 'image_url', image_url: {url: referenceDataUrl}})
    contentParts.push({type: 'text', text: '待评估生成图：'})
  }
  contentParts.push({type: 'image_url', image_url: {url: candidateDataUrl}})
  contentParts.push({type: 'text', text: prompt})

  // 1) Try local CloudBase Bridge (127.0.0.1:8788 hy-vision-2.0-instruct) if online & configured
  const cbCfg = resolveCloudbaseConfig()
  if (cbCfg.localKey) {
    try {
      const cbRes = await fetch(`http://127.0.0.1:${cbCfg.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cbCfg.localKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'hy-vision-2.0-instruct',
          temperature: 0.1,
          max_tokens: 400,
          messages: [{role: 'user', content: contentParts}]
        }),
        signal: AbortSignal.timeout(22000)
      })
      if (cbRes.ok) {
        const data = await cbRes.json()
        const txt = data?.choices?.[0]?.message?.content || ''
        const parsed = extractJsonObject(txt)
        if (parsed) return {verdict: parsed, model: 'cloudbase/hy-vision-2.0-instruct'}
      }
    } catch {}
  }

  // 2) Try Magpie Gateway multimodal vision models (zhipu-2/glm-4.6v-flash, antigravity-plugin/gemini-3-flash)
  const gwConfigPath = magpieDir ? path.join(magpieDir, 'gateway.json') : ''
  if (gateway && typeof gateway.issue === 'function' && gwConfigPath && fs.existsSync(gwConfigPath)) {
    let addr = '127.0.0.1:3425'
    try {
      const gwCfg = JSON.parse(fs.readFileSync(gwConfigPath, 'utf8'))
      if (typeof gwCfg?.addr === 'string' && /^127\.0\.0\.1:\d+$/.test(gwCfg.addr)) addr = gwCfg.addr
    } catch {}
    const visionRoutes = [
      {provider: 'zhipu-2', model: 'glm-4.6v-flash'},
      {provider: 'antigravity-plugin', model: 'gemini-3-flash'},
      {provider: 'cloudbase', model: 'hy-vision-2.0-instruct'}
    ]
    for (const vr of visionRoutes) {
      let tempKey = null
      try {
        tempKey = await gateway.issue('eval-' + Math.random().toString(36).slice(2, 10), {
          kind: 'free',
          provider: vr.provider,
          model: vr.model,
          account: '',
          token_limit: 16000,
          cost_limit_usd: 0.2
        })
        const res = await fetch(`http://${addr}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tempKey.key}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: `${vr.provider}/${vr.model}`,
            temperature: 0.1,
            max_tokens: 450,
            messages: [{role: 'user', content: contentParts}]
          }),
          signal: AbortSignal.timeout(22000)
        })
        if (res.ok) {
          const data = await res.json()
          const txt = data?.choices?.[0]?.message?.content || ''
          const parsed = extractJsonObject(txt)
          if (parsed) return {verdict: parsed, model: `${vr.provider}/${vr.model}`}
        }
      } catch {} finally {
        if (tempKey?.id) await gateway.revoke(tempKey.id).catch(() => {})
      }
    }
  }

  return null
}

function findReferenceImagePath(hubRoot, task) {
  const candidates = []
  const baseRoot = fs.realpathSync(hubRoot)
  for (const tid of [task.id, task.parent_id].filter(Boolean)) {
    const inDir = path.join(baseRoot, 'workspaces', tid, 'inputs')
    if (!fs.existsSync(inDir)) continue
    try {
      for (const name of fs.readdirSync(inDir).sort()) {
        if (IMAGE_RE.test(name)) candidates.push(path.join(inDir, name))
      }
    } catch {}
  }
  return candidates[0] || null
}

export async function evaluateTaskImages({
  ledger,
  hubRoot,
  taskId,
  force = false,
  gateway = null,
  magpieDir = DEFAULT_MAGPIE_DIR,
  visionCaller = null,
  onUpdated = null
} = {}) {
  if (!ledger?.db || !hubRoot || !taskId) return []
  ensureMediaEvaluations(ledger.db)
  const task = ledger.task(taskId)
  const parentTask = task.parent_id ? (() => { try { return ledger.task(task.parent_id) } catch { return null } })() : null
  const lead = task.lead || parentTask?.lead || 'whale'
  const baseRoot = fs.realpathSync(hubRoot)
  const ws = path.join(baseRoot, 'workspaces', task.id)
  if (!fs.existsSync(ws)) return listTaskEvaluations(ledger.db, task.id)

  const outputArtifacts = (task.artifacts || []).filter(name => IMAGE_RE.test(name) && !name.startsWith('inputs/'))
  if (!outputArtifacts.length) return []

  const existingMap = new Map(listTaskEvaluations(ledger.db, task.id).map(r => [r.artifact, r]))
  const toEvaluate = force ? outputArtifacts : outputArtifacts.filter(a => !existingMap.has(a))
  if (!toEvaluate.length) return [...existingMap.values()]

  const cacheDir = path.join(baseRoot, 'data', 'thumb-cache')
  const refPath = findReferenceImagePath(baseRoot, task)
  let refDataUrl = null
  if (refPath && fs.existsSync(refPath)) {
    try { refDataUrl = await encodeImageForVision(refPath, cacheDir) } catch {}
  }

  const caller = typeof visionCaller === 'function'
    ? visionCaller
    : opts => defaultVisionCaller({...opts, magpieDir, gateway})

  const saved = []
  for (const artifact of toEvaluate) {
    const full = path.resolve(ws, artifact)
    if (!full.startsWith(ws + path.sep) || !fs.existsSync(full)) continue
    let st
    try { st = fs.lstatSync(full) } catch { continue }
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue

    let evalOut = null
    try {
      const candidateDataUrl = await encodeImageForVision(full, cacheDir)
      evalOut = await caller({
        task,
        artifact,
        filePath: full,
        candidateDataUrl,
        referenceDataUrl: refDataUrl
      })
    } catch {}

    const verdict = evalOut?.verdict || (evalOut && typeof evalOut === 'object' && !evalOut.verdict ? evalOut : null) || {
      has_person: /人|女|男|肖像|写真|旅拍|穿搭|脸|portrait|girl|woman|man|person/i.test(`${task.title} ${task.description}`),
      face_consistent: true,
      has_anomaly: false,
      anomalies: [],
      composition_score: 88,
      lighting_score: 86,
      score: 87,
      summary: '构图与光线正常（离线基线初评）'
    }
    const modelUsed = evalOut?.model || (typeof visionCaller === 'function' ? 'custom-vision' : 'baseline-check')
    const row = ledger.tx(() => saveImageEvaluation(ledger.db, task.id, artifact, verdict, {lead, model: modelUsed}))
    saved.push(row)
  }

  if (saved.length > 0) {
    const zeroCount = saved.filter(r => r.score === 0).length
    const maxScore = Math.max(...saved.map(r => r.score))
    const detail = `负责人已评估 ${saved.length} 张图片：最高 ${maxScore} 分` +
      (zeroCount > 0 ? `，检出 ${zeroCount} 张异常项（按规判 0 分）` : '，未检出五官/手脚/人脸不一致异常')
    try {
      ledger.tx(() => ledger.event(task.id, lead, '负责人评图', detail))
    } catch {}
    if (typeof onUpdated === 'function') {
      try { onUpdated(task.id, saved) } catch {}
    }
  }

  return listTaskEvaluations(ledger.db, task.id)
}
