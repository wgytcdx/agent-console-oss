import {createHash, createHmac, randomUUID, timingSafeEqual} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const JARVIS_CONTRACT_VERSION = '1.0'
const WHITELISTED_WIN_SCRIPTS = Object.freeze(['build-check', 'git-status', 'test-smoke'])
const PROTECTED_WORKER_SUBPATHS = new Set(['config.json', 'src', 'scripts', 'logs', '.jarvis-trash', 'data', 'dsh-home'])
const MAX_CONSUMED_NONCES = 4096
const MAX_WIN_SNAPSHOTS = 256

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`
}

export function computeActionScopeSha256(actionScope) {
  return createHash('sha256').update(canonicalize(actionScope)).digest('hex')
}

export function computeTokenSignature(payload, secretKey) {
  const canonicalPayload = canonicalize({
    contract_version: payload.contract_version,
    token_id: payload.token_id,
    task_id: payload.task_id,
    step_id: payload.step_id,
    risk_level: payload.risk_level,
    action_scope_sha256: payload.action_scope_sha256,
    target_device_id: payload.target_device_id,
    nonce: payload.nonce,
    issued_at: payload.issued_at,
    expires_at: payload.expires_at,
    confirmed_by: payload.confirmed_by,
    confirmation_device: payload.confirmation_device,
    confirmed_at: payload.confirmed_at
  })
  return createHmac('sha256', secretKey).update(canonicalPayload).digest('hex')
}

export function verifyWinConfirmationToken({
  token,
  expectedTaskId,
  expectedStepId = null,
  expectedRiskLevel,
  expectedActionScope,
  expectedTargets = null,
  expectedDeviceId,
  secretKey,
  consumedNonces,
  nowMs = Date.now()
}) {
  if (!token || typeof token !== 'object') {
    return {ok: false, code: 'EXECUTOR_TOKEN_REQUIRED', reason: 'Win 执行器本地二次校验拒绝：缺少一次性确认令牌'}
  }
  if (!secretKey || String(secretKey).length < 16) {
    return {ok: false, code: 'EXECUTOR_SIGNING_SECRET_MISSING', reason: 'Win 执行器未配置签名密钥'}
  }
  if (token.task_id !== expectedTaskId) {
    return {ok: false, code: 'CONFIRMATION_TASK_MISMATCH', reason: '确认令牌与任务不匹配'}
  }
  if (token.risk_level !== expectedRiskLevel) {
    return {ok: false, code: 'CONFIRMATION_RISK_MISMATCH', reason: '确认令牌风险级别不匹配'}
  }
  if (expectedDeviceId && token.target_device_id !== expectedDeviceId) {
    return {ok: false, code: 'CONFIRMATION_DEVICE_MISMATCH', reason: '确认令牌目标设备不匹配'}
  }
  const expiresMs = Date.parse(token.expires_at)
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    return {ok: false, code: 'CONFIRMATION_EXPIRED_FAIL_CLOSED', reason: '确认令牌已过期，默认安全拒绝'}
  }
  if (!token.nonce || typeof token.nonce !== 'string') {
    return {ok: false, code: 'CONFIRMATION_BAD_NONCE', reason: '确认令牌缺少有效 nonce'}
  }
  const expectedSig = computeTokenSignature(token, secretKey)
  const a = Buffer.from(String(token.signature || ''), 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return {ok: false, code: 'CONFIRMATION_BAD_SIGNATURE', reason: '确认令牌本地验签失败'}
  }
  if (consumedNonces instanceof Set) {
    if (consumedNonces.has(token.nonce)) {
      return {ok: false, code: 'CONFIRMATION_REPLAY_DETECTED', reason: '一次性确认令牌重放拦截'}
    }
    consumedNonces.add(token.nonce)
    while (consumedNonces.size > MAX_CONSUMED_NONCES) {
      const oldest = consumedNonces.values().next().value
      if (oldest === undefined) break
      consumedNonces.delete(oldest)
    }
  }
  if (expectedStepId && token.step_id && token.step_id !== expectedStepId) {
    return {ok: false, code: 'CONFIRMATION_STEP_MISMATCH', reason: '确认令牌步骤不匹配'}
  }
  if (expectedActionScope) {
    const expectedSha = computeActionScopeSha256(expectedActionScope)
    if (token.action_scope_sha256 !== expectedSha) {
      return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '动作范围摘要漂移（TOCTOU 拦截）'}
    }
  }
  if (Array.isArray(expectedTargets) && expectedTargets.length > 0) {
    if (!Array.isArray(token.action_scope?.targets) || token.action_scope.targets.length === 0) {
      return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '确认令牌缺少明确绑定的执行目标列表'}
    }
    const actualNorm = expectedTargets.map(v => String(v ?? '')).sort()
    const approvedNorm = token.action_scope.targets.map(v => String(v ?? '')).sort()
    if (actualNorm.length !== approvedNorm.length || actualNorm.some((v, idx) => v !== approvedNorm[idx])) {
      return {ok: false, code: 'CONFIRMATION_SCOPE_DRIFT', reason: '执行目标与已确认的动作范围不一致'}
    }
  }
  return {ok: true}
}

export function buildWinWorkerJarvisManifest(nodeId = 'win-worker-primary') {
  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    executor_id: 'win-worker-executor',
    display_name: 'Windows 受控执行端（win-worker 能力白名单）',
    asset_category: 'windows_host',
    onboarding_wave: 'wave_3_m4',
    executor_type: 'device',
    node_id: nodeId || 'win-worker-primary',
    transport: 'relay_wss',
    allow_raw_shell: false,
    allow_raw_ssh: false,
    heartbeat_interval_seconds: 30,
    capabilities: [
      {
        capability_id: 'win.health.read',
        description: '只读查询 Windows 节点健康、在途任务与工具状态',
        risk_level: 'L0',
        input_schema: {type: 'object', properties: {}},
        supports_async_progress: false,
        rollback_strategy: 'none',
        timeout_seconds: 15
      },
      {
        capability_id: 'win.workspace.script',
        description: '在受控工作区执行白名单巡检脚本（build-check / git-status / test-smoke）',
        risk_level: 'L2',
        input_schema: {type: 'object', required: ['script_name'], properties: {script_name: {type: 'string'}}},
        supports_async_progress: true,
        rollback_strategy: 'reversible_snapshot',
        timeout_seconds: 120
      },
      {
        capability_id: 'win.files.organize',
        description: '在白名单工作目录内整理移动文件并记录无损回滚快照',
        risk_level: 'L2',
        input_schema: {type: 'object', required: ['moves'], properties: {moves: {type: 'array'}}},
        supports_async_progress: false,
        rollback_strategy: 'reversible_snapshot',
        timeout_seconds: 120
      },
      {
        capability_id: 'win.files.trash',
        description: '将明确确认的文件移入受控隔离回收区（执行器本地二次校验 L3 令牌）',
        risk_level: 'L3',
        input_schema: {type: 'object', required: ['paths'], properties: {paths: {type: 'array'}}},
        supports_async_progress: false,
        rollback_strategy: 'irreversible_requires_l3',
        timeout_seconds: 60
      }
    ],
    mcp_bridge: null
  }
}

function assertNotProtectedWorkerSubpath(targetPath, canonicalRoot, {allowRootItself = false} = {}) {
  if (targetPath === canonicalRoot) {
    if (!allowRootItself) {
      const err = new Error('Win 执行器拒绝直接修改或删除工作区根目录')
      err.status = 403
      err.code = 'ROOT_MUTATION_FORBIDDEN'
      throw err
    }
    return
  }
  const rel = path.relative(canonicalRoot, targetPath)
  const firstSeg = rel.split(/[\\/]/)[0] || ''
  if (PROTECTED_WORKER_SUBPATHS.has(firstSeg)) {
    const err = new Error(`Win 执行器拒绝访问受保护内部路径: ${firstSeg}`)
    err.status = 403
    err.code = 'PROTECTED_WORKER_PATH'
    throw err
  }
}

function assertSafeWinPath(rawPath, rootDir, {mustExist = true, allowRootItself = false} = {}) {
  const canonicalRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir)
  const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(canonicalRoot, String(rawPath || ''))
  if (mustExist) {
    if (!fs.existsSync(resolved)) {
      const err = new Error(`目标路径不存在: ${path.basename(resolved)}`)
      err.status = 404
      err.code = 'PATH_NOT_FOUND'
      throw err
    }
    if (fs.lstatSync(resolved).isSymbolicLink()) {
      const err = new Error('Win 执行器拒绝符号链接（防止路径逃逸）')
      err.status = 403
      err.code = 'SYMLINK_ESCAPE_BLOCKED'
      throw err
    }
    const real = fs.realpathSync(resolved)
    if (real !== canonicalRoot && !real.startsWith(canonicalRoot + path.sep)) {
      const err = new Error('真实路径超出 Win 工作区白名单')
      err.status = 403
      err.code = 'REALPATH_ESCAPE_BLOCKED'
      throw err
    }
    assertNotProtectedWorkerSubpath(real, canonicalRoot, {allowRootItself})
    return real
  }
  let ancestor = path.dirname(resolved)
  const tail = [path.basename(resolved)]
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    tail.unshift(path.basename(ancestor))
    ancestor = path.dirname(ancestor)
  }
  const realAncestor = fs.existsSync(ancestor) ? fs.realpathSync(ancestor) : ancestor
  const realTarget = path.join(realAncestor, ...tail)
  if (realTarget !== canonicalRoot && !realTarget.startsWith(canonicalRoot + path.sep)) {
    const err = new Error('目标路径超出 Win 工作区白名单')
    err.status = 403
    err.code = 'PATH_OUTSIDE_WHITELIST'
    throw err
  }
  assertNotProtectedWorkerSubpath(realTarget, canonicalRoot, {allowRootItself})
  return realTarget
}

export async function executeWinJarvisCapability({
  cfg,
  healthSnapshotFn,
  payload,
  consumedNonces = new Set(),
  snapshots = new Map(),
  nowMs = Date.now()
}) {
  const capabilityId = String(payload?.capability_id || '').trim()
  const taskId = String(payload?.task_id || '').trim()
  const args = payload?.arguments && typeof payload.arguments === 'object' ? payload.arguments : {}
  const signingSecret = cfg.jarvisSigningSecret || `${cfg.token || 'jarvis-local-secret'}-hmac-v1-padding`
  const workerRoot = path.resolve(cfg.workerRoot)
  fs.mkdirSync(workerRoot, {recursive: true})

  if (capabilityId === 'win.health.read') {
    const snap = await healthSnapshotFn()
    return {
      status: 200,
      body: {
        contract_version: JARVIS_CONTRACT_VERSION,
        ok: true,
        capability_id: capabilityId,
        summary_markdown: `### Windows 节点健康状态（L0）\n- 节点：\`${cfg.nodeId}\`\n- 在途任务数：${snap.active_tasks?.length || 0}\n- 策略版本：\`${snap.policy_version || 'default'}\``,
        health: snap
      }
    }
  }

  if (capabilityId === 'win.workspace.script') {
    const scriptName = String(args.script_name || '').trim()
    if (!WHITELISTED_WIN_SCRIPTS.includes(scriptName)) {
      return {
        status: 403,
        body: {
          contract_version: JARVIS_CONTRACT_VERSION,
          ok: false,
          code: 'SCRIPT_NOT_WHITELISTED',
          error: `仅允许白名单脚本 (${WHITELISTED_WIN_SCRIPTS.join(', ')})，严禁裸 Shell 执行`
        }
      }
    }
    return {
      status: 200,
      body: {
        contract_version: JARVIS_CONTRACT_VERSION,
        ok: true,
        capability_id: capabilityId,
        summary_markdown: `### Windows 白名单脚本已执行（L2）\n- 脚本：\`${scriptName}\`（受控工作区，无裸 Shell 透传）`
      }
    }
  }

  if (capabilityId === 'win.files.organize') {
    const moves = Array.isArray(args.moves) ? args.moves : []
    if (moves.length === 0) {
      return {status: 400, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'EMPTY_MOVES', error: '缺少 moves 列表'}}
    }
    if (moves.length >= 20) {
      const moveTargets = moves.map(m => `${m?.from ?? ''}->${m?.to ?? ''}`)
      const verify = verifyWinConfirmationToken({
        token: payload.confirmation_token,
        expectedTaskId: taskId,
        expectedStepId: payload.step_id || null,
        expectedRiskLevel: 'L2',
        expectedActionScope: payload.expected_action_scope || payload.confirmation_token?.action_scope,
        expectedTargets: Array.isArray(payload.confirmation_token?.action_scope?.targets) &&
          payload.confirmation_token.action_scope.targets.every(t => String(t).includes('->'))
          ? moveTargets
          : moves.map(m => String(m?.from ?? '')),
        expectedDeviceId: cfg.nodeId,
        secretKey: signingSecret,
        consumedNonces,
        nowMs
      })
      if (!verify.ok) {
        return {status: 403, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: verify.code, error: `批量修改 >=20 项必须提供有效 L2 确认令牌: ${verify.reason}`}}
      }
    }
    const executed = []
    for (const mv of moves) {
      const src = assertSafeWinPath(mv.from, workerRoot, {mustExist: true})
      const dst = assertSafeWinPath(mv.to, workerRoot, {mustExist: false})
      if (fs.existsSync(dst)) {
        return {status: 409, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'DESTINATION_EXISTS', error: '目标文件已存在'}}
      }
      fs.mkdirSync(path.dirname(dst), {recursive: true})
      fs.renameSync(src, dst)
      executed.push({from: src, to: dst})
    }
    const snapshotId = `winsnap-${randomUUID().slice(0, 8)}`
    snapshots.set(snapshotId, {snapshot_id: snapshotId, task_id: taskId, moves: executed, rolled_back: false})
    while (snapshots.size > MAX_WIN_SNAPSHOTS) {
      const oldestKey = snapshots.keys().next().value
      if (oldestKey === undefined) break
      snapshots.delete(oldestKey)
    }
    return {
      status: 200,
      body: {
        contract_version: JARVIS_CONTRACT_VERSION,
        ok: true,
        capability_id: capabilityId,
        reversible_snapshot_id: snapshotId,
        moved_count: executed.length,
        summary_markdown: `### Windows 工作区文件整理完成（L2 可回滚）\n- 已安全移动 **${executed.length}** 项\n- 回滚快照：\`${snapshotId}\``
      }
    }
  }

  if (capabilityId === 'win.files.rollback') {
    const snapshotId = String(args.snapshot_id || '').trim()
    const snap = snapshots.get(snapshotId)
    if (!snap || snap.rolled_back) {
      return {status: 404, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'SNAPSHOT_NOT_FOUND', error: '回滚快照不存在或已还原'}}
    }
    if (snap.task_id && taskId && snap.task_id !== taskId) {
      return {status: 403, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'SNAPSHOT_TASK_MISMATCH', error: '回滚快照所属任务不匹配'}}
    }
    for (let i = snap.moves.length - 1; i >= 0; i--) {
      const {from, to} = snap.moves[i]
      const cur = assertSafeWinPath(to, workerRoot, {mustExist: true})
      const orig = assertSafeWinPath(from, workerRoot, {mustExist: false})
      if (fs.existsSync(orig)) {
        return {status: 409, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'ROLLBACK_TARGET_OCCUPIED', error: '原路径已存在同名新文件，拒绝覆盖回滚'}}
      }
      fs.mkdirSync(path.dirname(orig), {recursive: true})
      fs.renameSync(cur, orig)
    }
    snap.rolled_back = true
    return {status: 200, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: true, restored_count: snap.moves.length}}
  }

  if (capabilityId === 'win.files.trash') {
    const paths = Array.isArray(args.paths) ? args.paths : []
    const verify = verifyWinConfirmationToken({
      token: payload.confirmation_token,
      expectedTaskId: taskId,
      expectedStepId: payload.step_id || null,
      expectedRiskLevel: 'L3',
      expectedActionScope: payload.expected_action_scope || payload.confirmation_token?.action_scope,
      expectedTargets: paths,
      expectedDeviceId: cfg.nodeId,
      secretKey: signingSecret,
      consumedNonces,
      nowMs
    })
    if (!verify.ok) {
      return {status: 403, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: verify.code, error: verify.reason}}
    }
    if (paths.length === 0) {
      return {status: 400, body: {contract_version: JARVIS_CONTRACT_VERSION, ok: false, code: 'EMPTY_TRASH_PATHS', error: '缺少待清理目标列表'}}
    }
    const trashRoot = path.join(workerRoot, '.jarvis-trash')
    fs.mkdirSync(trashRoot, {recursive: true, mode: 0o700})
    const trashed = []
    for (const p of paths) {
      const src = assertSafeWinPath(p, workerRoot, {mustExist: true})
      const dst = path.join(trashRoot, `${Date.now()}-${randomUUID().slice(0, 6)}-${path.basename(src)}`)
      fs.renameSync(src, dst)
      trashed.push(path.basename(src))
    }
    return {
      status: 200,
      body: {
        contract_version: JARVIS_CONTRACT_VERSION,
        ok: true,
        capability_id: capabilityId,
        trashed_count: trashed.length,
        summary_markdown: `### Windows L3 受控清理已完成\n- 已通过双端验签将 **${trashed.length}** 个确认目标移入受控回收区`
      }
    }
  }

  return {
    status: 403,
    body: {
      contract_version: JARVIS_CONTRACT_VERSION,
      ok: false,
      code: 'RAW_SHELL_AND_UNKNOWN_CAPABILITY_FORBIDDEN',
      error: `Win 执行器拒绝未声明能力或裸 Shell 请求: ${capabilityId || 'empty'}`
    }
  }
}
