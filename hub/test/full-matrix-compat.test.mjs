import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {AliceMailbox} from '../src/alice.mjs'
import {seatbelt as codexSeatbelt} from '../src/adapters/codex-run.mjs'
import {archiveTaskMedia} from '../src/media-archive.mjs'
import {listTaskEvaluations} from '../src/image-eval.mjs'
import {clearDailyQuarantine, recordRouteFailure} from '../src/daily-quarantine.mjs'

function makeTinyPng(r = 64, g = 128, b = 220) {
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0)
    return Buffer.concat([len, t, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([
    0, r, g, b, r, g, b,
    0, b, g, r, b, g, r
  ])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, {recursive: true})
  execFileSync('/usr/bin/git', ['-C', dir, 'init', '-b', 'main'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# Matrix Repo\n')
  execFileSync('/usr/bin/git', ['-C', dir, 'add', '.'])
  execFileSync('/usr/bin/git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init'])
  return fs.realpathSync(dir)
}

const waitUntil = async (pred, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await pred()
    if (val) return val
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('waitUntil timed out')
}

test('full matrix compatibility: all 7 leads x all assignees x worktree x media x fanout x reassignment', async () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-full-matrix-')))
  const hubRoot = path.join(tmpBase, 'hub')
  const archiveRoot = path.join(tmpBase, 'archive')
  const repoDir = initGitRepo(path.join(tmpBase, 'sample-repo'))
  for (const sub of ['data', 'logs', 'workspaces', 'alice-inbox', 'alice-outbox']) {
    fs.mkdirSync(path.join(hubRoot, sub), {recursive: true, mode: 0o700})
  }
  fs.writeFileSync(path.join(hubRoot, 'data', 'quota-policy.json'), JSON.stringify({
    reconcileRemoteUsage: false,
    poolConcurrency: {antigravity: 4, codex: 4, dsh: 4, grok: 2}
  }))

  const nowIso = () => new Date().toISOString()
  const futureIso = new Date(Date.now() + 6 * 3600 * 1000).toISOString()
  const fakeSnapshot = () => ({
    collected_at: nowIso(),
    providers: [
      {id: 'codearts', off: false, models: ['glm-5.3', 'deepseek-v4.1-flash-1017']},
      {id: 'raccoon', off: false, models: ['sn-deepseek-v4-1-flash-1017']},
      {id: 'codex', off: false, models: ['gpt-6-luna', 'gpt-6.2-sol']},
      {id: 'antigravity', off: false, models: ['gemini-4-neon-high', 'claude-sonnet-5-5-high']}
    ],
    rows: [
      {
        provider: 'codearts',
        plan: 'free',
        healthy: true,
        availability: 'verified',
        account: 'u1',
        account_id: 'ca-1',
        provider_read_at: nowIso(),
        expiring_batches: [],
        windows: [{name: 'daily', pool: 'primary', duration_seconds: 86400, remaining_pct: 90, provider_read_at: nowIso(), resets_at_utc: futureIso}]
      },
      {
        provider: 'raccoon',
        plan: 'free',
        healthy: true,
        availability: 'verified',
        account: 'r1',
        account_id: 'rc-1',
        provider_read_at: nowIso(),
        expiring_batches: [],
        windows: [{name: 'daily', pool: 'primary', duration_seconds: 86400, remaining_pct: 85, provider_read_at: nowIso(), resets_at_utc: futureIso}]
      }
    ]
  })

  const observedBriefs = new Map()
  const agySessionCalls = []
  const issuedKeys = []
  let mockImgSeq = 0
  const nextDistinctPng = (r, g, b) => makeTinyPng((r + (++mockImgSeq) * 19) % 256, (g + mockImgSeq * 37) % 256, (b + mockImgSeq * 53) % 256)

  const cfg = {
    token: 'tok-exec-secret-123456',
    readOnlyToken: 'tok-ro-secret-654321',
    archiveDir: archiveRoot,
    phase1: {
      codexEnabled: true,
      codexRepositories: [repoDir],
      admittedDshProviders: ['codearts', 'raccoon']
    },
    phase2: {
      agyEnabled: true,
      codexFullRouting: true
    }
  }

  const ledger = new Ledger(hubRoot)
  // Ensure 远端协同 quota window is future so 远端协同 tasks dispatch cleanly
  ledger.db.prepare("UPDATE quota_accounts SET resets_at=? WHERE id='remote-collab'").run(futureIso)

  const dispatcher = new Dispatcher(ledger, cfg, () => {}, {
    root: hubRoot,
    source: {
      directory: tmpBase,
      snapshot: fakeSnapshot,
      usage: () => [],
      publicSnapshot: () => ({providers: [], rows: [], collected_at: nowIso()}),
      refresh: async () => {}
    },
    gateway: {
      issue: async (id, route) => {
        const k = {id: 'gk-' + id, key: 'sk-temp-' + id, route}
        issuedKeys.push(k)
        return k
      },
      revoke: async () => true
    },
    dshHealth: () => true,
    codexHealth: () => true,
    agyHealth: () => true,
    grokHealth: () => true,
    imageHealth: () => true,
    bailianImageHealth: () => true,
    codexRoute: () => ({kind: 'codex-free', provider: 'codex', model: 'gpt-6-luna', account: 'c1', account_id: 'c1', token_limit: 120000, cost_limit_usd: 0}),
    agyRoute: role => role === 'claude'
      ? {provider: 'antigravity', model: 'claude-sonnet-5-5-high'}
      : {provider: 'antigravity', model: 'gemini-4-neon-high'},
    executor: async ({task, cwd, workspace, brief, route, beforeRequest}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {brief, route, cwd})
      beforeRequest?.()
      if (cwd !== workspace && fs.existsSync(path.join(cwd, '.git'))) {
        fs.writeFileSync(path.join(cwd, `dsh-${task.id.slice(0, 6)}.txt`), `ok-${task.assignee}\n`)
      }
      const text = task.title.startsWith('第三方 AI 裁判')
        ? JSON.stringify({decision: 'approve', confidence: 'high', headline: '验证通过建议放行', reason: '无实质缺陷', action_note: '准予归档'})
        : `# DSH Reply (${task.assignee})\nLead=${task.lead}, Model=${route.provider}/${route.model}`
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), text + '\n')
      return {requests: 1, detail: 'DSH mock complete'}
    },
    codexExecutor: async ({task, cwd, workspace, brief, route, beforeRequest}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {brief, route, cwd})
      beforeRequest?.()
      if (task.assignee === 'codex' && cwd !== workspace) {
        // Verify Seatbelt profile grants read access to parent repo .git and write access to worktree gitdir!
        const sb = codexSeatbelt('/tmp/fake-home', cwd, 43111, {writeWorkspace: true, workspace, repoPath: task.repository})
        assert.match(sb, new RegExp(path.join(repoDir, '.git').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'Codex Seatbelt 必须包含源仓库 .git 只读挂载以支持 Worktree git 操作')
        assert.match(sb, /worktrees/, 'Codex Seatbelt 必须包含 worktree gitdir 写入挂载以支持 git index 更新')
        const statusOut = execFileSync('/usr/bin/git', ['-C', cwd, 'status', '--short'], {encoding: 'utf8'})
        assert.equal(typeof statusOut, 'string')
        fs.writeFileSync(path.join(cwd, `codex-${task.id.slice(0, 6)}.txt`), 'codex-worktree-ok\n')
      }
      const replyBody = task.assignee === 'codex-review'
        ? JSON.stringify({blockers: [], suggestions: ['保持现有结构整洁']})
        : `# Codex Reply (${task.assignee})\nLead=${task.lead}`
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), replyBody + '\n')
      return {detail: 'Codex mock complete'}
    },
    agyExecutor: async ({task, cwd, workspace, brief, route}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {brief, route, cwd})
      const sessFile = path.join(workspace, '.agy-session.json')
      let usedSavedSession = null
      if (fs.existsSync(sessFile)) {
        const parsed = JSON.parse(fs.readFileSync(sessFile, 'utf8'))
        const sameFamily = String(parsed.assignee || '').split('-')[0] === String(task.assignee || '').split('-')[0]
        if (sameFamily) usedSavedSession = parsed.conversation_id
      }
      agySessionCalls.push({taskId: task.id, assignee: task.assignee, usedSavedSession, model: route.model})
      if (task.task_type === 'image') {
        const outDir = path.join(workspace, 'outputs')
        fs.mkdirSync(outDir, {recursive: true})
        fs.writeFileSync(path.join(outDir, 'gen-01.png'), nextDistinctPng(240, 120, 60))
      } else if (cwd !== workspace && !task.assignee.endsWith('-plan')) {
        fs.writeFileSync(path.join(cwd, `agy-${task.assignee}-${task.id.slice(0, 6)}.txt`), 'agy-worktree-ok\n')
      }
      try { fs.rmSync(sessFile, {force: true}) } catch {}
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), `# AGY Reply (${task.assignee}/${route.model})\nLead=${task.lead}\n`)
      return {tokens: 321, detail: `agy (${route.model}) 已完成，tokens=321`}
    },
    grokExecutor: async ({task, workspace, brief}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {brief})
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), `# Grok Research\nLead=${task.lead}\n`)
      return {detail: 'Grok 免费线路已完成'}
    },
    imageExecutor: async ({task, workspace, route}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {route})
      const outDir = path.join(workspace, 'outputs')
      fs.mkdirSync(outDir, {recursive: true})
      fs.writeFileSync(path.join(outDir, 'gen-01.png'), nextDistinctPng(40, 180, 120))
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), `# CloudBase Image (${route?.model})\n`)
      return {ok: true, files: ['outputs/gen-01.png'], used: 1, billed: true, detail: `CloudBase 批生图已完成 (${route?.model})`}
    },
    bailianImageExecutor: async ({task, workspace, route}) => {
      observedBriefs.set(`${task.id}:${task.assignee}`, {route})
      const outDir = path.join(workspace, 'outputs')
      fs.mkdirSync(outDir, {recursive: true})
      fs.writeFileSync(path.join(outDir, 'bailian-01.png'), nextDistinctPng(180, 90, 210))
      fs.writeFileSync(path.join(workspace, 'REPLY.md'), `# Bailian Image (${route?.model})\n`)
      return {ok: true, files: ['outputs/bailian-01.png'], used: 1, detail: `百炼 (${route?.model}) 已完成`}
    },
    visionCaller: async ({task}) => ({
      verdict: {
        has_person: false,
        face_consistent: true,
        has_anomaly: false,
        anomalies: [],
        composition_score: 92,
        lighting_score: 90,
        score: 91,
        summary: `由 ${task.lead} 评图通过`
      },
      model: 'mock-vision-v1'
    })
  })
  const collaboration = dispatcher.collaboration = new Collaboration(ledger, dispatcher, cfg)
  const mailbox = new AliceMailbox(hubRoot, ledger, dispatcher)

  const ALL_LEADS = ['whale', 'alice', 'codex', 'gemini', 'claude', 'grok', 'cloudbase-image']
  const CODE_ASSIGNEES = ['whale', 'codex', 'gemini', 'claude']

  // =========================================================================
  // 1. Enumerate ALL 7 Leads across ALL General/Worktree/Text Assignees
  // =========================================================================
  for (let i = 0; i < ALL_LEADS.length; i++) {
    const lead = ALL_LEADS[i]
    const codeAssignee = CODE_ASSIGNEES[i % CODE_ASSIGNEES.length]

    // 1a) Repo worktree task for (lead, codeAssignee)
    const repoTask = ledger.tx(() => ledger.create({
      title: `[矩阵-代码] Lead=${lead} -> Exec=${codeAssignee}`,
      description: '在隔离 Git Worktree 中写入文件并通过验收',
      acceptance_criteria: '产出 REPLY.md 与代码变更',
      lead,
      assignee: codeAssignee,
      repository: repoDir
    }))
    dispatcher.start(repoTask.id)
    const settledRepo = await waitUntil(() => {
      const cur = ledger.task(repoTask.id)
      return cur.status === '待验收' ? cur : null
    })
    assert.equal(settledRepo.lead, lead)
    assert.equal(settledRepo.assignee, codeAssignee)
    assert.ok(settledRepo.artifacts.includes('REPLY.md'))
    assert.ok(settledRepo.artifacts.some(a => a.startsWith('repository/')), `${lead}->${codeAssignee} 应登记 repository/ 下的改动文件`)
    const diff = dispatcher.diffDetail(repoTask.id)
    assert.ok(diff?.summary?.changed_files >= 1, `${lead}->${codeAssignee} diffDetail 应读取到 Worktree 变更`)
    const approvedRepo = dispatcher.review(repoTask.id, 'approve', `${lead} 验收通过`, lead)
    assert.equal(approvedRepo.status, '已通过')

    // 1b) Grok text research task for every lead
    const grokTask = ledger.tx(() => ledger.create({
      title: `[矩阵-调研] Lead=${lead} -> Exec=grok`,
      description: '一句话文本调研兼容验证',
      lead,
      assignee: 'grok'
    }))
    dispatcher.start(grokTask.id)
    const settledGrok = await waitUntil(() => {
      const cur = ledger.task(grokTask.id)
      return cur.status === '待验收' ? cur : null
    })
    assert.ok(settledGrok.artifacts.includes('REPLY.md'))
    assert.equal(dispatcher.review(grokTask.id, 'approve', '调研通过', lead).status, '已通过')

    // 1c) 远端协同 general text receipt task for every lead
    const aliceText = ledger.tx(() => ledger.create({
      title: `[矩阵-飞书文本] Lead=${lead} -> Exec=alice`,
      description: '远端协同 常规文本回执兼容验证',
      lead,
      assignee: 'alice'
    }))
    dispatcher.start(aliceText.id)
    assert.equal(ledger.task(aliceText.id).status, '执行中')
    const afterReceipt = dispatcher.acceptAliceReceipt({
      task_id: aliceText.id,
      short: aliceText.id.slice(0, 8),
      body: `回执完成 (Lead=${lead})`,
      message_id: `msg-${lead}`
    })
    assert.equal(afterReceipt.status, '待验收')
    assert.equal(dispatcher.review(aliceText.id, 'approve', '飞书文本验收通过', lead).status, '已通过')
  }

  // =========================================================================
  // 2. Enumerate ALL 7 Leads x Image/Video Assignees + Auto Lead Evaluation + Dedup Archive
  // =========================================================================
  const IMAGE_MODES = [
    {name: 'cloudbase-image', assignee: 'cloudbase-image', spec: {count: 1}},
    {name: 'bailian-qwen', assignee: 'whale', spec: {count: 1, target_provider: 'bailian', target_model: 'qwen-image-2.1'}},
    {name: 'gemini-image', assignee: 'gemini', spec: {count: 1, target_provider: 'antigravity'}}
  ]
  for (let i = 0; i < ALL_LEADS.length; i++) {
    const lead = ALL_LEADS[i]
    const mode = IMAGE_MODES[i % IMAGE_MODES.length]
    const imgTask = ledger.tx(() => ledger.create({
      title: `[矩阵-生图] Lead=${lead} -> Mode=${mode.name}`,
      description: '生成一张极简测试图并由负责人自动评图',
      lead,
      assignee: mode.assignee,
      task_type: 'image',
      spec: mode.spec
    }))
    dispatcher.start(imgTask.id)
    const settledImg = await waitUntil(() => {
      const cur = ledger.task(imgTask.id)
      const evals = listTaskEvaluations(ledger.db, imgTask.id)
      return cur.status === '待验收' && evals.length > 0 ? {cur, evals} : null
    })
    assert.equal(settledImg.evals[0].evaluator_lead, lead, `生图自动评分记录必须归属当前任务负责人 ${lead}`)
    assert.equal(settledImg.evals[0].score, 91)

    const outArt = settledImg.cur.artifacts.find(a => a.startsWith('outputs/'))
    assert.ok(outArt)
    const arch1 = archiveTaskMedia(ledger, {
      hubRoot,
      archiveRoot,
      taskId: imgTask.id,
      selections: [outArt],
      category: '工作',
      scene: `矩阵-${lead}`
    })
    assert.equal(arch1.length, 1)
    // Duplicate archive call skips identical MD5 content!
    const arch2 = archiveTaskMedia(ledger, {
      hubRoot,
      archiveRoot,
      taskId: imgTask.id,
      selections: [outArt],
      category: '工作',
      scene: `矩阵-${lead}`
    })
    assert.equal(arch2.length, 0)
    assert.equal(arch2.skipped.length, 1)
    assert.equal(dispatcher.review(imgTask.id, 'approve', '图片评图与归档验证通过', lead).status, '已通过')
  }

  // Verify default whale image routing (without explicit target_provider, when no custom DSH mock overrides it)
  {
    const defaultWhaleDispatcher = new Dispatcher(ledger, cfg, () => {}, {
      root: hubRoot,
      source: {directory: tmpBase, snapshot: fakeSnapshot, usage: () => [], publicSnapshot: () => ({}), refresh: async () => {}},
      imageHealth: () => true,
      imageExecutor: async ({workspace, route}) => {
        const outDir = path.join(workspace, 'outputs')
        fs.mkdirSync(outDir, {recursive: true})
        fs.writeFileSync(path.join(outDir, 'gen-01.png'), makeTinyPng(10, 200, 100))
        fs.writeFileSync(path.join(workspace, 'REPLY.md'), `# Whale Default CloudBase (${route?.model})\n`)
        return {ok: true, files: ['outputs/gen-01.png'], used: 1, billed: true, detail: 'DSH默认关联生图完成'}
      },
      visionCaller: async ({task}) => ({verdict: {has_person: false, has_anomaly: false, score: 90, summary: 'ok'}, model: 'mock'})
    })
    const whaleDefImg = ledger.tx(() => ledger.create({
      title: 'DSH默认生图兜底测试',
      description: '未选子资产但上传了参考图进入 image 模式时应自动走混元生图而非纯文本 DSH',
      lead: 'whale',
      assignee: 'whale',
      task_type: 'image',
      spec: {count: 1}
    }))
    defaultWhaleDispatcher.start(whaleDefImg.id)
    const doneDef = await waitUntil(() => {
      const cur = ledger.task(whaleDefImg.id)
      return cur.status === '待验收' ? cur : null
    })
    assert.ok(doneDef.artifacts.includes('outputs/gen-01.png'), 'DSH默认生图模式必须真实产出 outputs/gen-01.png')

    // Verify codex rejects media tasks cleanly with codex_no_media
    const codexMedia = ledger.tx(() => ledger.create({
      title: 'Codex 媒体拦截测试',
      description: 'Codex 不应执行生图或生视频任务',
      lead: 'codex',
      assignee: 'codex',
      task_type: 'image'
    }))
    assert.throws(() => defaultWhaleDispatcher.start(codexMedia.id), err => err.code === 'codex_no_media')
  }

  // =========================================================================
  // 3. Enumerate ALL 7 Leads on Fanout/Split Parent Tasks (Including 远端协同-Only Browser Spec + busyAgents Check!)
  // =========================================================================
  for (const lead of ALL_LEADS) {
    const parent = ledger.tx(() => ledger.create({
      title: `[矩阵-扇出] Lead=${lead} 多通道生图视频`,
      description: '验证任意负责人均可拆解含 远端协同 专属资产的子任务且父任务不误标忙碌或死锁',
      lead,
      task_type: 'video',
      // Even if parent has 远端协同-browser spec fields, non-远端协同 lead must be able to split!
      spec: {target_asset_id: 'alice-flow-browser', execution_mode: 'alice_browser', count: 1}
    }))
    ledger.tx(() => ledger.split(parent.id, [
      {
        title: `子通道1 (${lead})`,
        description: 'CloudBase 通道',
        lead,
        assignee: 'cloudbase-image',
        task_type: 'image',
        spec: {channel: 'cloudbase-image', fanout_parent: parent.id, count: 1}
      },
      {
        title: `子通道2 (${lead})`,
        description: '远端协同 Flow 视频通道',
        lead,
        assignee: 'alice',
        task_type: 'video',
        spec: {channel: 'alice-flow', execution_mode: 'alice_browser', target_asset_id: 'alice-flow-browser', fanout_parent: parent.id, count: 1}
      }
    ], 'admin'))

    // Parent is in 执行中 with run_id === null -> busyAgents() MUST NOT falsely mark `lead` as busy!
    assert.equal(ledger.busyAgents().includes(lead), false, `扇出父任务等待子任务期间不得将负责人 ${lead} 误标为忙碌`)

    // Project 远端协同 mailbox and verify parent inbox has is_parent=true and NO leaf execution_mode
    mailbox.mark(parent.id)
    const kids = ledger.children(parent.id).map(c => ledger.task(c.id))
    for (const k of kids) mailbox.mark(k.id)
    mailbox.project()
    if (lead === 'alice') {
      const parentInbox = JSON.parse(fs.readFileSync(path.join(hubRoot, 'alice-inbox', `${parent.id}.json`), 'utf8'))
      assert.equal(parentInbox.is_parent, true)
      assert.equal(parentInbox.execution_mode, undefined, '远端协同 作为扇出父任务负责人时收件箱不得携带叶子 GPU execution_mode')
    }

    const cbKid = kids.find(k => k.assignee === 'cloudbase-image')
    const aliceKid = kids.find(k => k.assignee === 'alice')
    dispatcher.start(cbKid.id)
    dispatcher.start(aliceKid.id)
    await waitUntil(() => ledger.task(cbKid.id).status === '待验收')
    dispatcher.review(cbKid.id, 'approve', '子任务1通过', lead)

    // Parent cannot be approved while 2nd child is still 执行中
    assert.equal(ledger.task(parent.id).status, '执行中')

    // Deliver MP4 video file for 远端协同 child and submit
    const aliceWsOut = path.join(hubRoot, 'workspaces', aliceKid.id, 'outputs')
    fs.mkdirSync(aliceWsOut, {recursive: true})
    fs.writeFileSync(path.join(aliceWsOut, 'clip-01.mp4'), Buffer.from('00000018667479706d7034320000000069736f6d6d703432', 'hex'))
    dispatcher.submitAlice(aliceKid.id)
    assert.equal(ledger.task(aliceKid.id).status, '待验收')
    assert.throws(() => dispatcher.review(parent.id, 'approve', '抢先通过'), err => err.code === 'children_not_approved')

    dispatcher.review(aliceKid.id, 'approve', '子任务2视频通过', lead)
    assert.equal(ledger.task(parent.id).status, '待验收', `全部子任务通过后父任务 (Lead=${lead}) 应自动进入待验收`)
    const approvedParent = dispatcher.review(parent.id, 'approve', '父任务汇总通过', lead)
    assert.equal(approvedParent.status, '已通过')
    await dispatcher.recover()
    assert.equal(ledger.task(parent.id).status, '已通过', 'recover() 不得回退已验收扇出父任务')
  }

  // =========================================================================
  // 4. Cross-Executor Reassignment Matrix (Stale Expiring Pack, Session Isolation & Model Normalization)
  // =========================================================================
  // 4a) Expiring Raccoon task on whale quarantined -> reassigned across gemini, codex, claude, grok
  recordRouteFailure(ledger.db, {provider: 'antigravity', model: 'gemini-4-neon-high', status: 500, detail: 'upstream error 1'})
  recordRouteFailure(ledger.db, {provider: 'antigravity', model: 'gemini-4-neon-high', status: 500, detail: 'upstream error 2'})
  // Clear quarantine after testing that reassigning an expiring whale task doesn't leak Raccoon prompt into Gemini/Codex
  clearDailyQuarantine(ledger.db)

  for (const nextExec of ['gemini', 'codex', 'claude', 'grok']) {
    const expTask = ledger.tx(() => ledger.create({
      title: `[转派兼容] Raccoon 临期任务转派 -> ${nextExec}`,
      description: '原为商汤小浣熊临期任务，转派后不得残留旧模型硬性约束',
      lead: 'whale',
      assignee: 'whale',
      spec: {
        expiring_consume: true,
        target_asset_id: 'raccoon-expiring',
        target_provider: 'raccoon',
        target_model: 'sn-deepseek-v4-1-flash-1017',
        target_name: '商汤小浣熊临期包'
      }
    }))
    const reassigned = ledger.tx(() => ledger.assign(expTask.id, nextExec, 'admin'))
    assert.equal(reassigned.assignee, nextExec)
    dispatcher.start(expTask.id)
    await waitUntil(() => ledger.task(expTask.id).status === '待验收')
    const captured = observedBriefs.get(`${expTask.id}:${nextExec}`)
    assert.ok(captured, `应捕获 ${nextExec} 的实际输入 brief`)
    assert.equal(
      captured.brief.includes('sn-deepseek-v4-1-flash-1017'),
      false,
      `转派给 ${nextExec} 后 TASK.md 严禁继续注入原 whale 专属模型 sn-deepseek-v4-1-flash-1017 约束`
    )
  }

  // 4b) Claude interrupted with .agy-session.json -> reassigned to Gemini ignores Claude session; Gemini own session resumes!
  {
    const handoffTask = ledger.tx(() => ledger.create({
      title: 'Claude -> Gemini 跨家族断点隔离与同家族续跑测试',
      description: '验证跨模型家族转派不串用会话，同家族自动断点续跑',
      lead: 'alice',
      assignee: 'claude',
      repository: repoDir
    }))
    const ws = path.join(hubRoot, 'workspaces', handoffTask.id)
    fs.mkdirSync(ws, {recursive: true})
    fs.writeFileSync(path.join(ws, '.agy-session.json'), JSON.stringify({
      conversation_id: 'conv-claude-old-999',
      model: 'claude-opus-5-5-high',
      assignee: 'claude'
    }))
    ledger.tx(() => ledger.assign(handoffTask.id, 'gemini', 'admin'))
    dispatcher.start(handoffTask.id)
    await waitUntil(() => ledger.task(handoffTask.id).status === '待验收')
    const call1 = agySessionCalls.find(c => c.taskId === handoffTask.id)
    assert.equal(call1.usedSavedSession, null, 'Claude 会话转派给 Gemini 时不得串用 Claude 的 conversation_id')

    // Reject back to Gemini, plant a Gemini session checkpoint, and verify Gemini resumes it!
    dispatcher.review(handoffTask.id, 'reject', '模拟中断后同家族断点续跑', 'alice', {keepWorktree: true})
    fs.writeFileSync(path.join(ws, '.agy-session.json'), JSON.stringify({
      conversation_id: 'conv-gemini-202',
      model: 'gemini-4-neon-high',
      assignee: 'gemini',
      force_resume: true
    }))
    dispatcher.start(handoffTask.id)
    await waitUntil(() => ledger.task(handoffTask.id).status === '待验收')
    const call2 = agySessionCalls.filter(c => c.taskId === handoffTask.id).at(-1)
    assert.equal(call2.usedSavedSession, 'conv-gemini-202', '同属 Gemini 家族重试时应读取并续跑已保存会话')
    assert.equal(dispatcher.review(handoffTask.id, 'approve', '接续完成通过', 'alice').status, '已通过')
  }

  // 4c) Bailian image task reassigned to cloudbase-image normalizes model to hy-image-v3.5-preview
  {
    const imgReassign = ledger.tx(() => ledger.create({
      title: '百炼生图转派至混元批生图兼容验证',
      description: '验证 spec.model 为 qwen-mt-image-2.0 时转派 cloudbase-image 自动归一化为 hy-image-v3.5-preview',
      lead: 'gemini',
      assignee: 'whale',
      task_type: 'image',
      spec: {count: 1, model: 'qwen-mt-image-2.0', target_provider: 'bailian', target_model: 'qwen-mt-image-2.0'}
    }))
    ledger.tx(() => ledger.assign(imgReassign.id, 'cloudbase-image', 'admin'))
    dispatcher.start(imgReassign.id)
    await waitUntil(() => ledger.task(imgReassign.id).status === '待验收')
    assert.equal(observedBriefs.get(`${imgReassign.id}:cloudbase-image`)?.route?.model, 'hy-image-v3.5-preview')
  }

  // =========================================================================
  // 5. Dual-Blind Plan + Merge + Main + Read-Only Review Auto-Pipeline
  // =========================================================================
  {
    const collabTask = ledger.tx(() => ledger.create({
      title: '全自动双盲方案 + 只读代码审查兼容测试',
      description: '验证 Gemini + Codex 双盲独立方案汇总、主方案执行与只读审查自动通过闭环',
      lead: 'claude',
      assignee: 'gemini',
      repository: repoDir,
      auto_approve: true
    }))
    collaboration.configure(collabTask.id, {blind: true, review: true, sides: ['plan-gemini', 'plan-codex']})
    collaboration.launch(collabTask.id, 'plan')
    const closed = await waitUntil(() => {
      const cur = ledger.task(collabTask.id)
      return cur.status === '已通过' ? cur : null
    }, 6000)
    assert.equal(closed.status, '已通过')
    const cView = collaboration.view(collabTask.id)
    assert.equal(cView.jobs.some(j => j.kind === 'plan-gemini' && j.status === '已通过'), true)
    assert.equal(cView.jobs.some(j => j.kind === 'plan-codex' && j.status === '已通过'), true)
    assert.equal(cView.jobs.some(j => j.kind === 'merge' && j.status === '已通过'), true)
    assert.equal(cView.jobs.some(j => j.kind === 'review'), true)
  }

  await dispatcher.stop()
  ledger.db.close()
  fs.rmSync(tmpBase, {recursive: true, force: true})
})
