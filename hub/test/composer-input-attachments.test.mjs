import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Ledger} from '../src/ledger.mjs'
import {Dispatcher} from '../src/dispatch.mjs'
import {Collaboration} from '../src/collaboration.mjs'
import {
  buildTaskInputFilesBrief,
  classifyInputAttachment,
  collectRemoteInputAttachments,
  inspectExistingWorkspaceInputs,
  MAX_SINGLE_INPUT_BYTES,
  MAX_TOTAL_INPUT_BYTES,
  parseInputAttachmentsPayload,
  removeTaskInputAttachment,
  writeTaskInputAttachments
} from '../src/input-attachments.mjs'
import {WinWorkerServer} from '../../win-worker/src/server.mjs'

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

function createTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-input-atts-'))
  for (const dir of ['data', 'workspaces', 'logs']) fs.mkdirSync(path.join(root, dir))
  const ledger = new Ledger(root)
  const dispatcher = new Dispatcher(ledger, {}, () => {}, {root})
  const collaboration = new Collaboration(ledger, dispatcher, {})
  dispatcher.collaboration = collaboration
  t.after(() => {
    try { ledger.db.close() } catch {}
    fs.rmSync(root, {recursive: true, force: true})
  })
  return {root, ledger, dispatcher, collaboration}
}

test('General task input attachments: classify, deduplicate CJK names, write Office/MD/Images, and remove cleanly', t => {
  const {root, ledger, dispatcher} = createTempEnv(t)

  assert.equal(classifyInputAttachment('需求规格_v2.docx')?.kind, 'word')
  assert.equal(classifyInputAttachment('排期容量表.xlsx')?.kind, 'excel')
  assert.equal(classifyInputAttachment('产品架构汇报.pptx')?.kind, 'ppt')
  assert.equal(classifyInputAttachment('CHANGELOG.md')?.kind, 'markdown')
  assert.equal(classifyInputAttachment('审计报告.pdf')?.kind, 'pdf')
  assert.equal(classifyInputAttachment('malware.exe'), null)

  const task = ledger.create({
    title: '研发任务挂载多类型文档与截图',
    description: '请结合输入附件分析并输出方案',
    assignee: 'codex',
    lead: 'whale'
  })
  assert.equal(task.task_type, 'general')
  assert.equal(task.assignee, 'codex')

  const parsed = parseInputAttachmentsPayload([
    {name: '粘贴图片.png', mime: 'image/png', data_base64: TINY_PNG.toString('base64')},
    {name: '粘贴图片.png', mime: 'image/png', data_base64: TINY_PNG.toString('base64')},
    {name: '2026Q4 研发需求书.docx', data_base64: Buffer.from('PK\x03\x04mock-docx').toString('base64')},
    {name: '容量排期表.xlsx', data_base64: Buffer.from('PK\x03\x04mock-xlsx').toString('base64')},
    {name: '路演材料.pptx', data_base64: Buffer.from('PK\x03\x04mock-pptx').toString('base64')},
    {name: '接口说明.md', mime: 'text/markdown', data_base64: Buffer.from('# 接口契约\n\n- POST /tasks\n').toString('base64')}
  ])

  assert.equal(parsed.length, 6)
  assert.equal(parsed[0].safeName, '粘贴图片.png')
  assert.equal(parsed[1].safeName, '粘贴图片_2.png')
  assert.equal(parsed[2].safeName, '2026Q4_研发需求书.docx')

  const written = writeTaskInputAttachments(ledger, dispatcher, root, task.id, parsed, 'admin')
  assert.equal(written.ok, true)
  assert.equal(written.files.length, 6)
  assert.equal(written.task.task_type, 'general', 'Adding images/docs must not force task_type to image')
  assert.equal(written.task.assignee, 'codex', 'Adding images/docs must preserve codex assignee')
  assert.ok(written.task.artifacts.includes('inputs/2026Q4_研发需求书.docx'))
  assert.ok(written.task.artifacts.includes('inputs/容量排期表.xlsx'))
  assert.ok(written.task.artifacts.includes('inputs/路演材料.pptx'))
  assert.ok(written.task.artifacts.includes('inputs/接口说明.md'))
  assert.equal(written.task.spec.reference_images.length, 2)

  // Verify TASK.md injection includes all attached files and worktree absolute hint when targetDir differs
  const ws = path.join(root, 'workspaces', task.id)
  const fakeWorktree = path.join(ws, 'worktree')
  fs.mkdirSync(fakeWorktree, {recursive: true})
  const brief = dispatcher.composeSelfContainedBrief(ledger.task(task.id), ws, {targetDir: fakeWorktree})
  assert.match(brief, /## 任务输入附件（共 6 项）/)
  assert.match(brief, /`inputs\/2026Q4_研发需求书\.docx` — Word 文档/)
  assert.match(brief, /`inputs\/容量排期表\.xlsx` — Excel 表格/)
  assert.match(brief, /`inputs\/路演材料\.pptx` — PPT 演示/)
  assert.match(brief, /`inputs\/接口说明\.md` — Markdown 文档/)
  assert.ok(brief.includes(path.join(fs.realpathSync(ws), 'inputs', '接口说明.md')))

  // Remove one attachment cleanly
  const afterDel = removeTaskInputAttachment(ledger, dispatcher, root, task.id, 'inputs/路演材料.pptx', 'admin')
  assert.equal(afterDel.ok, true)
  assert.equal(afterDel.task.artifacts.includes('inputs/路演材料.pptx'), false)
  assert.equal(fs.existsSync(path.join(ws, 'inputs', '路演材料.pptx')), false)
  assert.equal(inspectExistingWorkspaceInputs(root, task.id).count, 5)
})

test('Input attachment security & size boundaries: rejects >25MB single, >50MB total, traversal, secrets, scripts, and bad image headers', () => {
  assert.throws(() => parseInputAttachmentsPayload([
    {name: '../escape.md', data_base64: Buffer.from('bad').toString('base64')}
  ]), {status: 400, code: 'invalid_input_filename'})

  assert.throws(() => parseInputAttachmentsPayload([
    {name: '.env.production', data_base64: Buffer.from('SECRET=1').toString('base64')}
  ]), {status: 400, code: 'forbidden_input_filename'})

  assert.throws(() => parseInputAttachmentsPayload([
    {name: 'runner.sh', data_base64: Buffer.from('#!/bin/sh\n').toString('base64')}
  ]), {status: 400, code: 'unsupported_input_type'})

  assert.throws(() => parseInputAttachmentsPayload([
    {name: 'fake.png', mime: 'image/png', data_base64: Buffer.from('not-a-png').toString('base64')}
  ]), {status: 400, code: 'invalid_image_signature'})

  assert.throws(() => parseInputAttachmentsPayload([
    {name: 'xss.svg', mime: 'image/svg+xml', data_base64: Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')}
  ]), {status: 400, code: 'invalid_svg_content'})

  assert.throws(() => parseInputAttachmentsPayload([
    {name: 'too-big.pptx', data_base64: Buffer.alloc(MAX_SINGLE_INPUT_BYTES + 16, 1).toString('base64')}
  ]), {status: 413, code: 'input_file_too_large'})

  assert.throws(() => parseInputAttachmentsPayload(
    [{name: 'chunk.pdf', data_base64: Buffer.alloc(10 * 1024 * 1024, 2).toString('base64')}],
    {existingBytes: MAX_TOTAL_INPUT_BYTES - 5 * 1024 * 1024}
  ), {status: 413, code: 'input_total_too_large'})
})

test('Collaboration review packet excludes inputs/ from output deliverables', t => {
  const {root, ledger, dispatcher, collaboration} = createTempEnv(t)
  const task = ledger.create({title: '测试二审排除输入附件', description: '说明', assignee: 'whale'})
  const parsed = parseInputAttachmentsPayload([
    {name: '原始需求.md', data_base64: Buffer.from('# 原始需求输入').toString('base64')}
  ])
  writeTaskInputAttachments(ledger, dispatcher, root, task.id, parsed, 'admin')

  // Without any output deliverable (no REPLY.md, no patch, no outputs/*), packet() must still reject empty delivery!
  assert.throws(() => collaboration.packet(ledger.task(task.id)), {status: 409, code: 'collaboration_evidence'})

  // Once REPLY.md is produced, packet() succeeds and reviews REPLY.md without mixing inputs/原始需求.md as output
  fs.writeFileSync(path.join(root, 'workspaces', task.id, 'REPLY.md'), '# 已完成交付\n')
  ledger.db.prepare('UPDATE tasks SET artifacts=? WHERE id=?')
    .run(JSON.stringify(['REPLY.md', 'inputs/原始需求.md']), task.id)
  const pkt = collaboration.packet(ledger.task(task.id))
  assert.match(pkt.text, /已完成交付/)
  assert.doesNotMatch(pkt.text, /原始需求输入/)
})

test('WinWorkerServer syncs input_attachments into remote workspace inputs/ and blocks traversal', async t => {
  const {root, ledger, dispatcher} = createTempEnv(t)
  const task = ledger.create({title: 'Win 节点附件同步', description: '说明', assignee: 'dsh', execution_node: 'win'})
  const parsed = parseInputAttachmentsPayload([
    {name: '排期表.xlsx', data_base64: Buffer.from('xlsx-binary-content').toString('base64')},
    {name: '草图.png', mime: 'image/png', data_base64: TINY_PNG.toString('base64')}
  ])
  writeTaskInputAttachments(ledger, dispatcher, root, task.id, parsed, 'admin')
  const remoteAtts = collectRemoteInputAttachments(path.join(root, 'workspaces', task.id))
  assert.equal(remoteAtts.length, 2)

  const winRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'win-att-sync-'))
  t.after(() => fs.rmSync(winRoot, {recursive: true, force: true}))
  let inspectedFiles = []
  const worker = new WinWorkerServer({
    nodeId: 'win',
    tailscaleIp: '127.0.0.1',
    allowLoopbackTest: true,
    port: 0,
    token: 'test-win-token',
    workerRoot: winRoot,
    gitBinary: '/usr/bin/git'
  }, {
    customExecutors: {
      dsh: async ({workspace}) => {
        inspectedFiles = fs.readdirSync(path.join(workspace, 'inputs')).sort()
        fs.writeFileSync(path.join(workspace, 'REPLY.md'), 'Win 已读取附件\n')
        return {error: false, tokens: 42, detail: 'ok'}
      }
    }
  })

  await worker.executeDispatchedTask({
    task_id: task.id,
    run_id: 'run-win-att-1',
    node_id: 'win',
    title: task.title,
    description: task.description,
    assignee: 'dsh',
    brief: buildTaskInputFilesBrief(task, path.join(root, 'workspaces', task.id)),
    input_attachments: [
      ...remoteAtts,
      {name: '../evil.txt', content_base64: Buffer.from('nope').toString('base64')}
    ],
    route: {provider: 'workbuddy', model: 'deepseek-v4.1-flash', kind: 'free'}
  }, new AbortController())

  assert.deepEqual(inspectedFiles, ['排期表.xlsx', '草图.png'])
  assert.equal(fs.existsSync(path.join(winRoot, 'workspaces', task.id, 'evil.txt')), false)
})
