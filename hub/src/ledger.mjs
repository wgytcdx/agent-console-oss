import path from 'node:path'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { fail, now } from './config.mjs'

import {quotaStatus} from './quota.mjs'
import {classifyFailure} from './failure-taxonomy.mjs'
import {configureExternalAssetSeeding,ensureExternalAssets,isAliceBrowserOnlySpec} from './external-assets.mjs'
import {ensureMediaArchives} from './media-archive.mjs'
import {ensureMediaEvaluations} from './image-eval.mjs'
import {ensureNodeTables,isValidRepositoryPath,normalizeExecutionNode,projectNodeCompatibility,winAgentBlockReason} from './nodes.mjs'
import {PluginRegistry} from './plugin-registry.mjs'

export const agents = ['alice', 'whale', 'codex', 'dot', 'gemini', 'claude', 'dsh', 'codex-plan', 'codex-review', 'gemini-plan', 'claude-plan', 'grok', 'cloudbase-image']
const accounts = {alice:'remote-collab', whale:'whale', codex:'codex-sub', dot:'codex-magpie', gemini:'gemini', claude:'claude',
  'gemini-plan':'gemini', 'claude-plan':'claude',
  dsh:'dsh-magpie', 'codex-plan':'codex-magpie', 'codex-review':'codex-magpie', grok:null, 'cloudbase-image':null}
const taskTypes = new Set(['general', 'image', 'video'])
function parseSpec(raw) {
  try {
    const parsed = JSON.parse(raw || '{}')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  return {}
}
export const IGNORED_ARTIFACT_DIRS = new Set([
  '.git', 'repository', '.thumbs', 'node_modules', '.gradle', '.kotlin', '.idea',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.venv', 'venv',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
  'Pods', 'DerivedData', 'CMakeFiles'
])

export function isIgnoredArtifactPath(rel) {
  if (typeof rel !== 'string' || !rel) return true
  const parts = rel.split('/')
  const leaf = parts[parts.length - 1]
  if (!leaf || leaf === '.DS_Store' || leaf === '.gate-question.json' || leaf === '.sandbox-audit.json' || leaf.startsWith('.agy-')) return true
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]
    if (seg !== 'repository' && IGNORED_ARTIFACT_DIRS.has(seg)) return true
  }
  return false
}

export function isGenerativeMediaTask(task) {
  if (!task || typeof task !== 'object') return false
  if (task.task_type === 'image' || task.task_type === 'video') return true
  if (task.assignee === 'cloudbase-image') return true
  const sp = task.spec && typeof task.spec === 'object' ? task.spec : {}
  if (isAliceBrowserOnlySpec(sp)) return true
  return Boolean(sp.fanout_parent || sp.gpu_target)
}

export function parseManualModelSpec(rawModel,rawProvider='') {
  const provIn=typeof rawProvider==='string' ? rawProvider.trim() : ''
  const modIn=typeof rawModel==='string' ? rawModel.trim() : ''
  if(!modIn) return null
  if(modIn.length>140 || !/^[\w.@:+/-]+$/.test(modIn)) fail('手动指派模型名称格式无效',400,'invalid_manual_model')
  if(provIn) {
    if(provIn.length>64 || !/^[\w.-]+$/.test(provIn)) fail('模型渠道标识格式无效',400,'invalid_manual_model')
    const stripped=modIn.startsWith(provIn+'/') ? modIn.slice(provIn.length+1) : modIn
    if(!stripped) fail('手动指派模型名称不能为空',400,'invalid_manual_model')
    return {provider:provIn,model:stripped}
  }
  const slash=modIn.indexOf('/')
  if(slash>0) {
    const p=modIn.slice(0,slash), m=modIn.slice(slash+1)
    if(!p || !m || !/^[\w.-]+$/.test(p)) fail('手动指派模型格式无效，请使用 provider/model 或模型名',400,'invalid_manual_model')
    return {provider:p,model:m}
  }
  return {provider:'',model:modIn}
}

export function taskScope(task, managedJob) {
  if (managedJob || task.spec?.system_task === true || task.spec?.origin === 'sweep_auto') return 'system'
  return !task.parent_id && ['hub','sweep','system'].includes(task.created_by) ? 'system' : 'mine'
}

function hydrateTask(t) {
  const {spec_json, ...rest} = t
  let rawArts = []
  if (typeof t.artifacts === 'string' && t.artifacts) {
    try { rawArts = JSON.parse(t.artifacts) } catch { rawArts = [] }
  } else if (Array.isArray(t.artifacts)) {
    rawArts = t.artifacts
  }
  const cleanArts = Array.isArray(rawArts) ? rawArts.filter(a => typeof a === 'string' && !isIgnoredArtifactPath(a)) : []
  return {...rest, artifacts: cleanArts, spec: parseSpec(spec_json)}
}
export function field(value, name, required = true) {
  if (value == null && !required) return ''
  if (typeof value !== 'string' || value.length > 30000 || (required && !value.trim())) fail('字段无效 ' + name)
  return value.trim()
}
export function explainReviewStatusBlock(task, decision) {
  const actionLabel = decision === 'reject' ? '打回' : '验收通过'
  const status = task.status
  if (status === '待拆解') {
    return `当前状态为「待拆解」，任务尚未分派或执行完成，不能执行${actionLabel}（仅「待验收」态可验收/打回；请先指派执行人并派发执行）`
  }
  if (status === '已分派') {
    if (task.spec?.pending_question?.status === 'pending') {
      return `当前状态为「已分派（待门禁确认）」，任务正在等待门禁裁决且尚未交付，不能执行${actionLabel}（请先调用 /answer-question 完成门禁裁决，待执行完成进入「待验收」后再操作）`
    }
    if (task.paused_at) {
      return `当前状态为「已分派（已暂停）」，任务已暂停且尚未进入「待验收」，不能执行${actionLabel}（如需继续请调用 /dispatch 或 /resume，如需放弃请调用 /cancel）`
    }
    return `当前状态为「已分派」，任务尚未执行完成或上次运行已中断，不能执行${actionLabel}（仅「待验收」态可验收/打回；如需运行请调用 /dispatch，如需放弃请调用 /cancel）`
  }
  if (status === '执行中') {
    return `当前状态为「执行中」，任务仍在运行尚未结算进入「待验收」，不能执行${actionLabel}（请等待执行完成，或先调用 /pause / /cancel 中止当前运行）`
  }
  if (status === '已通过') {
    return `当前状态为「已通过」，任务已完成终态验收，无需重复${actionLabel}（如需重新合入或发布请调用 /land 或 /release）`
  }
  if (status === '已打回') {
    return `当前状态为「已打回」，任务不处于「待验收」态，不能重复${actionLabel}（如需重做请确认分派状态后调用 /dispatch）`
  }
  return `当前状态为「${status}」，仅「待验收」态可执行${actionLabel}`
}
function agent(value) { if (!agents.includes(value)) fail('未知 agent'); return value }


function migrate(db,file,existed) {
  const version=db.prepare('PRAGMA user_version').get().user_version
  if(version===1) return
  if(version!==0) throw new Error('不支持的账本版本')
  const backup=file+'.pre-v1.bak'
  if(existed && !fs.existsSync(backup)) {
    const tmp=backup+'.'+randomUUID()
    fs.closeSync(fs.openSync(tmp,'wx',0o600))
    try {
      db.prepare('VACUUM INTO ?').run(tmp)
      try {fs.linkSync(tmp,backup)} catch(e) {if(e.code!=='EEXIST') throw e}
    } finally {fs.unlinkSync(tmp)}
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if(db.prepare('PRAGMA user_version').get().user_version===0) {
      db.exec(fs.readFileSync(new URL('../migrations/001_route_and_reconcile.sql',import.meta.url),'utf8'))
    }
    db.exec('COMMIT')
  } catch(e) {db.exec('ROLLBACK');throw e}
}

export class Ledger {
  constructor(root, onEvent = () => {}, options = {}) {
    this.root=root
    this.accounts=accounts
    const file=path.join(root, 'data', 'ledger.sqlite')
    const existed=fs.existsSync(file)
    this.db = new DatabaseSync(file)
    this.onEvent = onEvent
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS quota_accounts (
        id TEXT PRIMARY KEY, agent TEXT NOT NULL, provider TEXT NOT NULL, total REAL, used REAL NOT NULL DEFAULT 0,
        unit TEXT NOT NULL, expires_at TEXT, resets_at TEXT, stop_line REAL, note TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, parent_id TEXT REFERENCES tasks, title TEXT NOT NULL, description TEXT NOT NULL, created_by TEXT NOT NULL DEFAULT 'admin',
        lead TEXT NOT NULL, assignee TEXT, status TEXT NOT NULL CHECK(status IN ('待拆解','已分派','执行中','待验收','已通过','已打回')),
        acceptance_criteria TEXT NOT NULL, artifacts TEXT NOT NULL DEFAULT '[]', log_ref TEXT, tokens_used INTEGER NOT NULL DEFAULT 0,
        quota_account_id TEXT REFERENCES quota_accounts, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        review_note TEXT NOT NULL DEFAULT '', reject_count INTEGER NOT NULL DEFAULT 0, run_id TEXT
      );
      CREATE TABLE IF NOT EXISTS task_events (id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks, ts TEXT NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON task_events(task_id,id);
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);
      CREATE TABLE IF NOT EXISTS alice_actions (task_id TEXT NOT NULL REFERENCES tasks, operation_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(task_id,operation_id));
      CREATE TABLE IF NOT EXISTS dispatch_queue (task_id TEXT PRIMARY KEY REFERENCES tasks);
      CREATE TABLE IF NOT EXISTS usage_entries (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks, account_id TEXT NOT NULL REFERENCES quota_accounts, tokens INTEGER, amount REAL NOT NULL, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_failures (id INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks, run_id TEXT, category TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', ts TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS failures_task ON task_failures(task_id,id);
    `)
    migrate(this.db,file,existed)
    const taskCols=this.db.prepare('PRAGMA table_info(tasks)').all().map(c=>c.name)
    if(!taskCols.includes('depends_on')) this.db.exec('ALTER TABLE tasks ADD COLUMN depends_on TEXT REFERENCES tasks(id)')
    if(!taskCols.includes('auto_approve')) this.db.exec('ALTER TABLE tasks ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0')
    if(!taskCols.includes('task_type')) this.db.exec("ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'general'")
    if(!taskCols.includes('spec_json')) this.db.exec("ALTER TABLE tasks ADD COLUMN spec_json TEXT NOT NULL DEFAULT '{}'")
    if(!taskCols.includes('execution_node')) this.db.exec("ALTER TABLE tasks ADD COLUMN execution_node TEXT NOT NULL DEFAULT 'mac'")
    if(!taskCols.includes('dead_lettered_at')) this.db.exec('ALTER TABLE tasks ADD COLUMN dead_lettered_at TEXT')
    if(!taskCols.includes('paused_at')) this.db.exec(`ALTER TABLE tasks ADD COLUMN paused_at TEXT;
      UPDATE tasks SET paused_at=(SELECT CASE WHEN event='已暂停' THEN ts END FROM task_events WHERE task_id=tasks.id AND event IN ('已暂停','执行中','创建','已通过','已打回','已终止') ORDER BY id DESC LIMIT 1)`)
    // 旧巡检仅在建议映射里登记新建任务，派发现有任务不会生成该映射。
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auto_sweep_state'").get()) {
      this.db.exec(`UPDATE tasks SET spec_json=json_set(spec_json,'$.origin','sweep_auto')
        WHERE id IN (SELECT j.value FROM auto_sweep_state AS s,json_each(CASE WHEN json_valid(s.value) THEN s.value END) AS j
          WHERE s.key GLOB 'sug:*' AND j.type='text') AND json_extract(spec_json,'$.origin') IS NULL`)
    }
    const runCols=this.db.prepare('PRAGMA table_info(task_runs)').all().map(c=>c.name)
    if(!runCols.includes('execution_node')) this.db.exec("ALTER TABLE task_runs ADD COLUMN execution_node TEXT NOT NULL DEFAULT 'mac'")
    if(!runCols.includes('gateway_key_expires_at')) this.db.exec('ALTER TABLE task_runs ADD COLUMN gateway_key_expires_at TEXT')
    if(!runCols.includes('agent')) this.db.exec('ALTER TABLE task_runs ADD COLUMN agent TEXT')
    const queueCols=this.db.prepare('PRAGMA table_info(dispatch_queue)').all().map(c=>c.name)
    if(!queueCols.includes('queued_at')) this.db.exec('ALTER TABLE dispatch_queue ADD COLUMN queued_at TEXT')
    if(!queueCols.includes('pool')) this.db.exec('ALTER TABLE dispatch_queue ADD COLUMN pool TEXT')
    if(!queueCols.includes('reason')) this.db.exec('ALTER TABLE dispatch_queue ADD COLUMN reason TEXT')
    if(!queueCols.includes('idempotency_key')) this.db.exec('ALTER TABLE dispatch_queue ADD COLUMN idempotency_key TEXT')
    if(!queueCols.includes('detail')) this.db.exec('ALTER TABLE dispatch_queue ADD COLUMN detail TEXT')
    const seed = this.db.prepare('INSERT OR IGNORE INTO quota_accounts(id,agent,provider,unit,expires_at,resets_at,note) VALUES(?,?,?,?,?,?,?)')
    seed.run('codex-sub','codex','codex-account','tokens',null,null,'实例配置提供额度信息')
    seed.run('remote-collab','alice','远端协同通道','次',null,null,'实例配置提供额度信息')
    seed.run('whale','whale','DSH 本机桥','次',null,null,'总量待补')
    seed.run('gemini','gemini','Antigravity Gemini','tokens',null,null,'Google AI Pro (agy-cli)')
    seed.run('claude','claude','Antigravity Claude','tokens',null,null,'Google AI Pro (agy-cli)')
    seed.run('dsh-magpie','dsh','Magpie','tokens',null,null,'受限 Key 精确计量')
    seed.run('codex-magpie','codex','Magpie','tokens',null,null,'受限 Key 精确计量')
    const hasCustomAccounts=Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='custom_quota_accounts'").get())
    const isCustomAcct=id=>hasCustomAccounts && Boolean(this.db.prepare('SELECT 1 FROM custom_quota_accounts WHERE id=?').get(id))
    for(const [legacyRows,targetId] of [
      [this.db.prepare("SELECT * FROM quota_accounts WHERE agent='codex' AND provider='codex-account' AND id<>'codex-sub'").all(),'codex-sub'],
      [this.db.prepare("SELECT * FROM quota_accounts WHERE agent='alice' AND unit='次' AND id<>'remote-collab'").all(),'remote-collab']
    ]) {
      for(const old of legacyRows) {
        if(isCustomAcct(old.id)) continue
        this.db.prepare(`UPDATE quota_accounts SET
          total=COALESCE(total,?), used=MAX(used,?), expires_at=COALESCE(expires_at,?),
          resets_at=COALESCE(resets_at,?), stop_line=COALESCE(stop_line,?) WHERE id=?`)
          .run(old.total,old.used ?? 0,old.expires_at,old.resets_at,old.stop_line,targetId)
        this.db.prepare('UPDATE tasks SET quota_account_id=? WHERE quota_account_id=?').run(targetId,old.id)
        this.db.prepare('UPDATE usage_entries SET account_id=? WHERE account_id=?').run(targetId,old.id)
        this.db.prepare('DELETE FROM quota_accounts WHERE id=?').run(old.id)
      }
    }
    this.db.prepare("UPDATE quota_accounts SET provider='Antigravity Gemini',note='Google AI Pro (agy-cli)' WHERE id='gemini' AND note='官方 API'").run()
    if (options && Object.hasOwn(options, 'externalAssetSeeds')) {
      configureExternalAssetSeeding(this.db, {seeds: options.externalAssetSeeds})
    } else if (options?.cfg?.externalAssets?.seedPreset === 'clean') {
      configureExternalAssetSeeding(this.db, {seed: false})
      ensureExternalAssets(this.db)
    } else {
      ensureExternalAssets(this.db)
    }
    this.plugins = options?.plugins || new PluginRegistry(this.db, options?.cfg || {}, {reservedIds: agents})
    ensureMediaArchives(this.db)
    ensureMediaEvaluations(this.db)
    ensureNodeTables(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sweep_runs (
        id TEXT PRIMARY KEY, local_day TEXT NOT NULL, created_at TEXT NOT NULL, items TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_created_idx ON tasks(created_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks(status);
      CREATE INDEX IF NOT EXISTS tasks_dead_letter_idx ON tasks(dead_lettered_at);
      CREATE INDEX IF NOT EXISTS runs_task_idx ON task_runs(task_id, reserved_at);
      CREATE INDEX IF NOT EXISTS task_runs_reserved_idx ON task_runs(reserved_at DESC);
      CREATE INDEX IF NOT EXISTS task_runs_state_idx ON task_runs(state);
      -- ASC index lets SQLite reverse-scan for ORDER BY created_at DESC, rowid DESC without a temp B-tree
      CREATE INDEX IF NOT EXISTS sweep_runs_created_idx ON sweep_runs(created_at);
      CREATE INDEX IF NOT EXISTS task_events_ts_idx ON task_events(ts);
    `)
    this._stmtTotalChanges = this.db.prepare('SELECT total_changes() AS c')
    this._stmtDataVersion = this.db.prepare('PRAGMA data_version')
    this._heartbeatDbWrites = 0
    Object.defineProperty(this.db, '_recordHeartbeatOnlyWrite', {
      value: fn => this.recordHeartbeatOnlyWrite(fn),
      configurable: true,
      enumerable: false
    })
    this._stmtListTasks = this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC,rowid DESC')
    this._listCache = {stamp: '', items: []}
  }
  get heartbeatDbWrites() {
    return this._heartbeatDbWrites
  }
  recordHeartbeatOnlyWrite(fn) {
    const before = this._stmtTotalChanges.get().c
    try {
      return fn()
    } finally {
      try {
        const after = this._stmtTotalChanges.get().c
        if (after > before) this._heartbeatDbWrites += (after - before)
      } catch {}
    }
  }
  dbStamp() {
    try {
      return `${this._stmtTotalChanges.get().c - this._heartbeatDbWrites}:${this._stmtDataVersion.get().data_version}`
    } catch {
      return String(Date.now())
    }
  }
  cacheVersion() {
    return this.dbStamp()
  }
  tx(fn) {
    // 可重入：已在外层事务内时直接执行，提交/回滚与事件广播由最外层负责
    if(this._txDepth) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this._txDepth = 1
    this.pending = []
    let result
    try {
      result = fn()
      this.db.exec('COMMIT')
    } catch (e) {
      this.pending = []
      try { this.db.exec('ROLLBACK') } catch {}
      throw e
    } finally {
      this._txDepth = 0
    }
    const evs = this.pending
    this.pending = []
    for (const ev of evs) this.onEvent(ev)
    return result
  }
  pruneOldTerminalEvents({retentionDays = 90, nowMs = Date.now()} = {}) {
    const cleanDays = Number.isFinite(Number(retentionDays)) && Number(retentionDays) >= 7
      ? Math.floor(Number(retentionDays))
      : 90
    const cutoffIso = new Date(nowMs - cleanDays * 86400_000).toISOString()
    let deleted = 0
    this.recordHeartbeatOnlyWrite(() => {
      const info = this.db.prepare(`
        DELETE FROM task_events
        WHERE ts < ?
          AND task_id IN (SELECT id FROM tasks WHERE status IN ('已通过', '已打回'))
      `).run(cutoffIso)
      deleted = Number(info?.changes || 0)
    })
    return deleted
  }
  event(id, actor, event, detail = '') {
    const ts = now()
    const row = this.db.prepare('INSERT INTO task_events(task_id,ts,actor,event,detail) VALUES(?,?,?,?,?)').run(id,ts,actor,event,detail)
    if(event!=='标题整理') this.db.prepare('UPDATE tasks SET updated_at=?,status_version=status_version+1 WHERE id=?').run(ts,id)
    this.pending.push({id:Number(row.lastInsertRowid),task_id:id,ts,actor,event,detail})
  }
  task(id) {
    const t = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id)
    if (!t) fail('找不到任务',404)
    return hydrateTask(t)
  }
  list() {
    const stamp = this.dbStamp()
    let base = this._listCache.items
    if (this._listCache.stamp !== stamp) {
      base = this._stmtListTasks.all().map(hydrateTask)
      this._listCache = {stamp, items: base}
    }
    const copy = base.map(t => ({...t}))
    Object.defineProperty(copy, '_fullListStamp', {value: stamp, enumerable: false})
    return copy
  }
  busyAgents() {
    return this.db.prepare("SELECT DISTINCT assignee FROM tasks WHERE status='执行中' AND run_id IS NOT NULL AND assignee IS NOT NULL").all().map(t=>t.assignee)
  }
  events(id) { this.task(id); return this.db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY id').all(id) }
  quotas() { return this.db.prepare('SELECT * FROM quota_accounts').all().map(a=>quotaStatus(a)) }
  validateAgent(value) {
    if (agents.includes(value)) return value
    if (this.plugins?.hasEnabledCustomAgent(value)) return value
    fail('未知 agent')
  }
  upsertQuotaAccount(input = {}) {
    const id = String(input.id || '').trim()
    if (!id || !/^[a-z0-9][a-z0-9_.-]{1,63}$/i.test(id)) fail('额度账户 id 格式无效', 400, 'invalid_account_id')
    const ag = String(input.agent || 'dsh').trim()
    const provider = String(input.provider || id).trim().slice(0, 80)
    const unit = String(input.unit || 'tokens').trim().slice(0, 24)
    const total = input.total === null || input.total === undefined || input.total === '' ? null : Number(input.total)
    if (total !== null && (!Number.isFinite(total) || total < 0)) fail('total 须为非负数或 null')
    const stopLine = input.stop_line === null || input.stop_line === undefined || input.stop_line === '' ? null : Number(input.stop_line)
    const note = String(input.note || '').trim().slice(0, 200)
    const expiresAt = typeof input.expires_at === 'string' && input.expires_at.trim() ? input.expires_at.trim() : null
    const resetsAt = typeof input.resets_at === 'string' && input.resets_at.trim() ? input.resets_at.trim() : null
    this.db.prepare(`
      INSERT INTO quota_accounts(id,agent,provider,total,unit,expires_at,resets_at,stop_line,note)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        agent=excluded.agent, provider=excluded.provider, total=excluded.total, unit=excluded.unit,
        expires_at=excluded.expires_at, resets_at=excluded.resets_at, stop_line=excluded.stop_line, note=excluded.note
    `).run(id, ag, provider, total, unit, expiresAt, resetsAt, stopLine, note)
    return quotaStatus(this.db.prepare('SELECT * FROM quota_accounts WHERE id=?').get(id))
  }
  deleteQuotaAccount(id) {
    const cleanId = String(id || '').trim()
    if (Object.values(accounts).includes(cleanId)) fail('系统基础额度账户不可删除，可将其 total/stop_line 置空', 409, 'protected_account')
    const info = this.db.prepare('DELETE FROM quota_accounts WHERE id=?').run(cleanId)
    if (!info.changes) fail('未找到该额度账户', 404, 'account_not_found')
    return {deleted: true, id: cleanId}
  }
  create(input, actor = 'admin', parent = null) {
    return this.tx(() => this._create(input, actor, parent))
  }
  _create(input, actor = 'admin', parent = null) {
    const id = randomUUID(), ts = now(), lead = this.validateAgent(input.lead ?? 'whale')
    const executionNode=normalizeExecutionNode(input.execution_node ?? input.node, {defaultValue:'mac'})
    const repository=input.repository == null || input.repository==='' ? null : field(input.repository,'repository')
    if(repository && !isValidRepositoryPath(repository,executionNode)) {
      fail(executionNode==='win' ? 'Win 节点 repository 需要绝对路径（POSIX/Windows）或远端 Git URL' : 'repository 需要绝对路径')
    }
    const dependsOn=input.depends_on == null || input.depends_on==='' ? null : field(input.depends_on,'depends_on')
    if(dependsOn) this.task(dependsOn)
    const autoApprove=input.auto_approve===true ? 1 : 0
    const taskType=input.task_type == null || input.task_type==='' ? 'general' : String(input.task_type).trim()
    if(!taskTypes.has(taskType)) fail('任务类型无效 task_type')
    if(executionNode==='win') {
      if(repository) {
        const compat=projectNodeCompatibility(repository)
        if(!compat.win_supported) fail(compat.win_block_reason || '该工程仅支持在 Mac 节点执行',400,'node_project_incompatible')
      }
      const agentBlock=winAgentBlockReason(input.assignee)
      if(agentBlock) fail(agentBlock,400,'node_agent_unsupported')
    }
    let specObj={}
    if(input.spec !== undefined && input.spec !== null) {
      if(typeof input.spec !== 'object' || Array.isArray(input.spec)) fail('spec 需要 JSON 对象')
      specObj={...input.spec}
      delete specObj.original_title
    }
    if(input.delivery_requires_diff===true) specObj.delivery_requires_diff=true
    if(typeof input.include_uncommitted==='boolean') specObj.include_uncommitted=input.include_uncommitted
    else if(typeof input.inherit_uncommitted==='boolean') specObj.include_uncommitted=input.inherit_uncommitted
    const rawBaseHead=typeof input.base_head==='string' ? input.base_head.trim()
      : (typeof input.baseline_ref==='string' ? input.baseline_ref.trim() : '')
    if(rawBaseHead) {
      if(rawBaseHead.length>160 || !/^[A-Za-z0-9._/@^~-]+$/.test(rawBaseHead)) fail('base_head 格式无效',400,'invalid_base_head')
      specObj.base_head=rawBaseHead
    }
    if(input.sandbox && typeof input.sandbox==='object' && !Array.isArray(input.sandbox)) {
      specObj.sandbox={...(specObj.sandbox && typeof specObj.sandbox==='object' ? specObj.sandbox : {}),...input.sandbox}
    }
    if(Array.isArray(input.read_only_paths)) specObj.read_only_paths=input.read_only_paths.filter(p=>typeof p==='string' && p.trim())
    if(input.allow_local_server===true) specObj.allow_local_server=true
    if(input.allow_headless_browser===true) specObj.allow_headless_browser=true
    if(input.allow_visual_check===true) specObj.allow_visual_check=true
    const rawManualModel=input.manual_model !== undefined ? input.manual_model : specObj.manual_model
    const rawManualProv=input.manual_provider !== undefined ? input.manual_provider : specObj.manual_provider
    if(rawManualModel !== undefined && rawManualModel !== null && String(rawManualModel).trim() !== '') {
      const parsedManual=parseManualModelSpec(String(rawManualModel),rawManualProv ? String(rawManualProv) : '')
      if(parsedManual) {
        if(parsedManual.provider) specObj.manual_provider=parsedManual.provider
        else delete specObj.manual_provider
        specObj.manual_model=parsedManual.model
      }
    } else if(rawManualModel === '' || rawManualModel === null) {
      delete specObj.manual_provider
      delete specObj.manual_model
    }
    if(isAliceBrowserOnlySpec(specObj) && input.assignee != null && input.assignee !== '' && input.assignee !== 'alice') {
      fail('该特殊生图/生视频资产（Flow / Gemini）仅支持指派给远端协同通道在浏览器操作界面间接执行',400,'alice_only_asset')
    }
    const specJson=JSON.stringify(specObj)
    if(specJson.length > 32768) fail('spec 过大')
    const description=field(input.description,'description',false)
    // Title and acceptance criteria are optional; a blank title falls back to the first line of the description.
    let title=field(input.title,'title',false)
    if(!title) {
      const first=description.split('\n').map(line=>line.replace(/^[#>*\-\s]+/,'').trim()).find(Boolean)
      if(!first) fail('请填写任务说明')
      title=[...first].slice(0,24).join('')+([...first].length>24?'…':'')
    }
    this.db.prepare('INSERT INTO tasks(id,created_by,parent_id,depends_on,auto_approve,title,description,lead,status,acceptance_criteria,created_at,updated_at,repository,task_type,spec_json,execution_node) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,actor || 'admin',parent,dependsOn,autoApprove,title,description,lead,'待拆解',field(input.acceptance_criteria,'acceptance_criteria',false),ts,ts,repository,taskType,specJson,executionNode)
    const createDetail=[
      parent ? '子任务' : dependsOn ? '前置依赖 #'+dependsOn.slice(0,8) : '',
      executionNode==='win' ? '节点: win' : '',
      specObj.manual_model ? `指定模型: ${specObj.manual_provider ? specObj.manual_provider+'/' : ''}${specObj.manual_model}` : ''
    ].filter(Boolean).join(' · ')
    this.event(id,actor,'创建',createDetail)
    if (input.assignee != null) this.assign(id,input.assignee,actor,{preserveManualModel:true})
    if (parent) this.syncParentStatus(parent, {reason: '新增未通过子任务，父任务恢复跟进子任务'})
    return this.task(id)
  }
  expect(id, ...states) {
    const t = this.task(id)
    if (!states.includes(t.status)) fail('当前状态为' + t.status,409)
    return t
  }
  setExecutionNode(id, executionNode, actor = 'admin') {
    const t = this.expect(id,'待拆解','已分派')
    const next = normalizeExecutionNode(executionNode)
    if(next==='win') {
      if(t.repository) {
        const compat=projectNodeCompatibility(t.repository)
        if(!compat.win_supported) fail(compat.win_block_reason || '该工程仅支持在 Mac 节点执行',400,'node_project_incompatible')
      }
      const agentBlock=winAgentBlockReason(t.assignee)
      if(agentBlock) fail(agentBlock,400,'node_agent_unsupported')
    }
    if(t.execution_node!==next) {
      this.db.prepare('UPDATE tasks SET execution_node=?,updated_at=? WHERE id=?').run(next,now(),id)
      this.event(id,actor,'切换节点',`${t.execution_node || 'mac'} -> ${next}`)
    }
    return this.task(id)
  }
  setRepository(id, rawRepository, actor = 'admin') {
    const t = this.expect(id,'待拆解','已分派','已打回')
    if(t.run_id) fail('任务存在进行中的运行，暂不可切换仓库',409)
    const executionNode = t.execution_node || 'mac'
    const nextRepo = rawRepository == null || String(rawRepository).trim() === '' ? null : field(rawRepository,'repository')
    if(nextRepo && !isValidRepositoryPath(nextRepo,executionNode)) {
      fail(executionNode==='win' ? 'Win 节点 repository 需要绝对路径（POSIX/Windows）或远端 Git URL' : 'repository 需要绝对路径')
    }
    if(nextRepo && t.assignee==='grok') {
      fail('Grok 仅接受文本调研任务，请留空 Git 仓库',400,'grok_text_only')
    }
    if(nextRepo && executionNode==='win') {
      const compat=projectNodeCompatibility(nextRepo)
      if(!compat.win_supported) fail(compat.win_block_reason || '该工程仅支持在 Mac 节点执行',400,'node_project_incompatible')
    }
    if(t.repository!==nextRepo) {
      this.db.prepare('UPDATE tasks SET repository=?,updated_at=?,status_version=status_version+1 WHERE id=?')
        .run(nextRepo,now(),id)
      const prevLabel=t.repository || '未绑仓'
      const nextLabel=nextRepo || '未绑仓'
      this.event(id,actor,'绑定仓库',`${prevLabel} -> ${nextLabel}`)
    }
    return this.task(id)
  }
  assign(id, assignee, actor = 'admin', {preserveManualModel = false} = {}) {
    const t = this.expect(id,'待拆解','已分派')
    this.validateAgent(assignee)
    if(t.execution_node==='win') {
      const agentBlock=winAgentBlockReason(assignee)
      if(agentBlock) fail(agentBlock,400,'node_agent_unsupported')
    }
    if(isAliceBrowserOnlySpec(t.spec) && assignee !== 'alice') {
      fail('该特殊生图/生视频资产（Flow / Gemini）仅支持指派给远端协同通道在浏览器操作界面间接执行',400,'alice_only_asset')
    }
    let nextSpecJson=null
    if(!preserveManualModel && t.assignee && t.assignee!==assignee && t.spec?.manual_model) {
      const nextSpec={...(t.spec || {})}
      delete nextSpec.manual_provider
      delete nextSpec.manual_model
      nextSpecJson=JSON.stringify(nextSpec)
    }
    if(nextSpecJson!==null) {
      this.db.prepare("UPDATE tasks SET assignee=?,quota_account_id=?,status='已分派',spec_json=? WHERE id=?")
        .run(assignee,this.accounts[assignee] ?? null,nextSpecJson,id)
    } else {
      this.db.prepare("UPDATE tasks SET assignee=?,quota_account_id=?,status='已分派' WHERE id=?")
        .run(assignee,this.accounts[assignee] ?? null,id)
    }
    this.event(id,actor,'已分派',assignee)
    return this.task(id)
  }
  setTaskModel(id, rawModel, actor = 'admin', rawProvider = '') {
    const t = this.expect(id,'待拆解','已分派','已打回')
    const nextSpec = {...(t.spec || {})}
    const trimmed = typeof rawModel === 'string' ? rawModel.trim() : ''
    if (!trimmed) {
      delete nextSpec.manual_provider
      delete nextSpec.manual_model
      this.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
        .run(JSON.stringify(nextSpec),now(),id)
      this.event(id,actor,'切换模型','恢复默认自动选模策略')
      return this.task(id)
    }
    const parsed = parseManualModelSpec(trimmed,rawProvider)
    if (parsed.provider) nextSpec.manual_provider = parsed.provider
    else delete nextSpec.manual_provider
    nextSpec.manual_model = parsed.model
    const label = parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model
    this.db.prepare('UPDATE tasks SET spec_json=?,updated_at=?,status_version=status_version+1 WHERE id=?')
      .run(JSON.stringify(nextSpec),now(),id)
    this.event(id,actor,'切换模型',`手动指派模型: ${label}`)
    return this.task(id)
  }
  children(id) { return this.db.prepare('SELECT id,status FROM tasks WHERE parent_id=?').all(id) }
  collectChildArtifacts(parentId,extraIds=[]) {
    const parent=this.task(parentId)
    const retained=parent.artifacts.filter(name=>!name.startsWith('child-artifacts/'))
    const ids=new Set([...this.children(parentId).map(child=>child.id),...extraIds])
    for(const id of ids) {
      const child=this.task(id)
      for(const name of child.artifacts) {
        if(/^outputs\//.test(name) && !name.includes('\\') && name.split('/').every(segment=>segment && segment!=='.' && segment!=='..')) {
          retained.push('child-artifacts/'+id+'/'+name)
        }
      }
    }
    const artifacts=JSON.stringify([...new Set(retained)])
    if(artifacts!==JSON.stringify(parent.artifacts)) this.db.prepare('UPDATE tasks SET artifacts=?,status_version=status_version+1 WHERE id=?').run(artifacts,parentId)
  }
  syncParentStatus(parentId, {actor = 'hub', reason = ''} = {}) {
    if (!parentId) return null
    const parent = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(parentId)
    if (!parent) return null
    const kids = this.children(parentId)
    if (!kids.length) return null
    const allApproved = kids.every(c => c.status === '已通过')
    if (allApproved) {
      if (parent.status === '执行中') {
        const r = parent.run_id
          ? this.db.prepare('SELECT id,state,idempotency_key FROM task_runs WHERE id=?').get(parent.run_id)
          : null
        const isStaleOrAliceParentRun = !parent.run_id ||
          !r ||
          r.state === 'settled' ||
          String(r.idempotency_key || '').startsWith('alice-recover:') ||
          (parent.assignee === 'alice' && r.state === 'launched')
        if (isStaleOrAliceParentRun) {
          if (parent.run_id) {
            if (r && String(r.idempotency_key || '').startsWith('alice-recover:')) {
              this.db.prepare("DELETE FROM task_runs WHERE id=? AND idempotency_key LIKE 'alice-recover:%'").run(parent.run_id)
            } else if (r && r.state !== 'settled') {
              this.db.prepare("UPDATE task_runs SET state='settled',outcome='complete',updated_at=? WHERE id=?").run(now(), parent.run_id)
            }
          }
          this.db.prepare("UPDATE tasks SET status='待验收',run_id=NULL WHERE id=?").run(parentId)
          this.collectChildArtifacts(parentId)
          this.event(parentId, actor, '待验收', reason || '全部直接子任务已通过')
          return this.task(parentId)
        }
      } else if (parent.status === '已分派' && !parent.run_id && parent.reject_count === 0) {
        this.db.prepare('DELETE FROM dispatch_queue WHERE task_id=?').run(parentId)
        this.db.prepare("UPDATE tasks SET status='待验收',run_id=NULL WHERE id=?").run(parentId)
        this.collectChildArtifacts(parentId)
        this.event(parentId, actor, '待验收', reason || '状态纠偏：全部直接子任务已通过，父任务恢复待验收')
        return this.task(parentId)
      }
      return null
    }
    if (parent.status === '待验收') {
      const pending = kids.filter(c => c.status !== '已通过').length
      this.db.prepare("UPDATE tasks SET status='执行中',run_id=NULL WHERE id=?").run(parentId)
      this.event(parentId, actor, '执行中', reason || `仍有 ${pending}/${kids.length} 个直接子任务未通过，父任务恢复跟进子任务`)
      return this.task(parentId)
    }
    return null
  }
  split(id, children, actor) {
    return this.tx(() => this._split(id, children, actor))
  }
  _split(id, children, actor) {
    const t = this.expect(id,'待拆解','已分派')
    const prior=this.children(id)
    if (!Array.isArray(children) || !children.length || children.length > 100 || (prior.length && !(t.reject_count && prior.every(c=>c.status==='已通过')))) fail('子任务清单无效或任务已拆分',409)
    this.validateAgent(t.lead)
    this.db.prepare("UPDATE tasks SET assignee=?,quota_account_id=?,status='执行中' WHERE id=?").run(t.lead,this.accounts[t.lead] ?? null,id)
    this.event(id,actor,'已分派',t.lead)
    this.event(id,actor,'执行中','跟进子任务')
    for (const child of children) {
      if (!child || typeof child !== 'object') fail('子任务无效')
      const created=this.create({...child,lead:child.lead ?? t.lead},actor,id)
      if(actor==='alice' && created.assignee) this.db.prepare('INSERT INTO dispatch_queue(task_id,queued_at,reason) VALUES(?,?,?)').run(created.id,now(),'alice_split')
    }
    return this.task(id)
  }
  begin(id, run = randomUUID()) {
    const t = this.expect(id,'已分派')
    if (this.children(id).some(c=>c.status !== '已通过')) fail('子任务尚未全部通过',409)
    this.db.prepare("UPDATE tasks SET status='执行中',run_id=?,log_ref=? WHERE id=?").run(run,'logs/'+id+'.log',id)
    this.event(id,'hub','执行中',t.assignee)
    return this.task(id)
  }
  finish(id, run, {tokens = null, amount = 0, artifacts = [], detail = '', error = false} = {}) {
    const t = this.expect(id,'执行中')
    if (t.run_id !== run || !run) fail('运行标识不匹配',409)
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0)) fail('计量值无效')
    // 空交付门禁：Dispatcher 通过 deliveryGate 注入核验钩子。实施类任务结算时若被判定为空交付，
    // 按未完成处理（退回已分派、不计用量、仅保留 inputs/ 产物），禁止零改动进入待验收。
    if(!error && typeof this.deliveryGate==='function') {
      let blockDetail=null
      try { blockDetail=this.deliveryGate(t,artifacts) } catch { blockDetail=null }
      if(blockDetail) {
        error=true
        detail=String(blockDetail)
        artifacts=artifacts.filter(a=>typeof a==='string' && a.startsWith('inputs/'))
        amount=null
      }
    }
    if(amount!==null && t.quota_account_id) {
      this.db.prepare('INSERT INTO usage_entries VALUES(?,?,?,?,?,?)').run(run,id,t.quota_account_id,tokens,amount,now())
      this.db.prepare('UPDATE quota_accounts SET used=used+? WHERE id=?').run(amount,t.quota_account_id)
    }
    const status = error ? '已分派' : '待验收'
    this.db.prepare('UPDATE tasks SET status=?,artifacts=?,tokens_used=tokens_used+?,run_id=NULL WHERE id=?').run(status,JSON.stringify(artifacts),tokens ?? 0,id)
    this.event(id,t.assignee,error ? '执行中断' : status,detail)
    // 失败分类记录（只记录不拦截）：失败结算统一归类入 task_failures，
    // 并通知 Dispatcher 的结算钩子（断路器计数等），钩子异常不影响结算本身。
    if(error) {
      const category=classifyFailure(detail)
      try { this.db.prepare('INSERT INTO task_failures(task_id,run_id,category,detail,ts) VALUES(?,?,?,?,?)').run(id,run,category,String(detail || '').slice(0,500),now()) } catch {}
      if(typeof this.settleHook==='function') { try { this.settleHook(t,{error:true,category}) } catch {} }
    } else if(typeof this.settleHook==='function') {
      try { this.settleHook(t,{error:false,category:null}) } catch {}
    }
    return this.task(id)
  }
  failures(id) { this.task(id); return this.db.prepare('SELECT * FROM task_failures WHERE task_id=? ORDER BY id').all(id) }
  // 连续失败数：以事件流为界——最近一次成功结算（'待验收' 事件）或最近一次
  // 死信重投（'死信重投' 事件）之后的 '执行中断' 事件数。用事件 id 排序，不依赖时间戳精度。
  consecutiveFailures(id) {
    const lastOk=this.db.prepare("SELECT max(id) AS m FROM task_events WHERE task_id=? AND event='待验收'").get(id)?.m ?? 0
    const lastClear=this.db.prepare("SELECT max(id) AS m FROM task_events WHERE task_id=? AND event='死信重投'").get(id)?.m ?? 0
    const bound=Math.max(lastOk || 0, lastClear || 0)
    return this.db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND event='执行中断' AND id>?").get(id,bound).n
  }
  deadLetters() {
    return this.db.prepare('SELECT * FROM tasks WHERE dead_lettered_at IS NOT NULL ORDER BY dead_lettered_at').all().map(hydrateTask)
  }
  // 审计账本（只读映射层）：把既有 task_events 统一成审计字段
  // {id, ts/time, actor, action, task_id/task, detail}，支持跨任务按序读取。
  // 旧事件原样映射、不改存储，events(id) 等既有消费方不受影响。
  auditEvents({taskId = null, since = null, limit = 200} = {}) {
    const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 2000) : 200
    let rows
    if (taskId) {
      this.task(taskId)
      rows = this.db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY id').all(taskId)
    } else if (since) {
      rows = this.db.prepare('SELECT * FROM task_events WHERE ts>=? ORDER BY ts,id LIMIT ?').all(since, lim)
    } else {
      rows = this.db.prepare('SELECT * FROM task_events ORDER BY id DESC LIMIT ?').all(lim).reverse()
    }
    return rows.map(r => ({id: r.id, ts: r.ts, time: r.ts, actor: r.actor, action: r.event, task_id: r.task_id, task: r.task_id, detail: r.detail}))
  }
  review(id, decision, note, actor = 'admin') {
    if (!['approve','reject'].includes(decision)) fail('验收动作无效')
    if (decision==='approve') {
      this.task(id)
      const kids=this.children(id)
      const unapproved=kids.filter(c=>c.status!=='已通过')
      if (unapproved.length>0) {
        fail(`尚有 ${unapproved.length}/${kids.length} 个直接子任务未通过（${unapproved.map(c=>'#'+c.id.slice(0,8)+':'+c.status).slice(0,5).join('、')}），父任务不可验收通过`,409,'children_not_approved')
      }
    }
    const t = this.task(id)
    if (t.status !== '待验收') fail(explainReviewStatusBlock(t, decision), 409, 'review_invalid_status')
    note = field(note,'review_note',decision==='reject')
    const reject = decision==='reject'
    this.db.prepare('UPDATE tasks SET status=?,review_note=?,reject_count=reject_count+? WHERE id=?').run(reject?'已打回':'已通过',note,Number(reject),id)
    this.event(id,actor,reject?'已打回':'已通过',note)
    if (reject) {
      this.assignAfterReject(id,t.assignee)
      if (t.parent_id) this.syncParentStatus(t.parent_id, {reason: '子任务已打回，父任务恢复跟进子任务'})
    } else if (t.parent_id) {
      this.syncParentStatus(t.parent_id, {reason: '全部直接子任务已通过'})
    }
    return this.task(id)
  }
  assignAfterReject(id, assignee) {
    this.db.prepare("UPDATE tasks SET status='已分派' WHERE id=?").run(id)
    this.event(id,'hub','已分派',assignee)
  }
}
