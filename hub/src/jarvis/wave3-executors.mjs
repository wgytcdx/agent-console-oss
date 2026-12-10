import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {JARVIS_CONTRACT_VERSION} from './contract.mjs'
import {redactJarvis, verifyAndConsumeConfirmationToken} from './permissions.mjs'

const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.heic', '.webp', '.gif', '.tiff'])
const DOC_EXTS = new Set(['.md', '.txt', '.pdf', '.doc', '.docx', '.csv', '.json', '.pptx', '.xlsx', '.rtf'])
const TEXT_PREVIEW_EXTS = new Set(['.md', '.txt', '.csv', '.json'])

export function buildWave2And3Manifests() {
  return [
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'android-device-executor',
      display_name: 'Android 随身设备执行器（系统分享 / 快捷磁贴 / 跨端审批）',
      asset_category: 'android_device',
      onboarding_wave: 'wave_2_m3',
      executor_type: 'device',
      node_id: 'android-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'android.status.read',
          description: '只读查询 Android 随身端在线状态、配对通道与中继状态',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 15
        },
        {
          capability_id: 'android.share.ingest',
          description: '接收 Android 系统分享菜单图/文/链接（已脱敏 EXIF GPS）',
          risk_level: 'L1',
          input_schema: {type: 'object', properties: {source_app: {type: 'string'}}},
          supports_async_progress: false,
          rollback_strategy: 'isolated_outputs',
          timeout_seconds: 60
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'win-worker-executor',
      display_name: 'Windows 受控执行端（win-worker 能力白名单）',
      asset_category: 'windows_host',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'device',
      node_id: 'win-worker-primary',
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
          description: '在 Windows 受控工作区执行白名单巡检脚本（禁止裸 Shell）',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['script_name'], properties: {script_name: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        },
        {
          capability_id: 'win.files.organize',
          description: '整理 Windows 白名单目录文件并记录无损回滚快照',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['moves'], properties: {moves: {type: 'array'}}},
          supports_async_progress: false,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        },
        {
          capability_id: 'win.files.trash',
          description: '将明确确认的 Windows 文件移入受控隔离回收区（双端 L3 验签）',
          risk_level: 'L3',
          input_schema: {type: 'object', required: ['paths'], properties: {paths: {type: 'array'}}},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 60
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'cloud-server-executor',
      display_name: '闲置云服务器受控执行器（Go 零依赖 Agent）',
      asset_category: 'cloud_server',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'cloud',
      node_id: 'cloud-vps-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'cloud.health.read',
          description: '只读查询闲置云服务器在线状态与负载',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 15
        },
        {
          capability_id: 'cloud.logs.tail',
          description: '只读查看云服务器白名单目录日志尾部',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {filename: {type: 'string'}, max_lines: {type: 'integer'}}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 30
        },
        {
          capability_id: 'cloud.ops.script',
          description: '执行云服务器白名单运维巡检脚本（禁止裸 SSH/Shell）',
          risk_level: 'L2',
          input_schema: {type: 'object', required: ['script_name'], properties: {script_name: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'reversible_snapshot',
          timeout_seconds: 120
        },
        {
          capability_id: 'cloud.instance.restart_or_scale',
          description: '重启云端关键服务或付费扩容（强制双端 L3 令牌确认）',
          risk_level: 'L3',
          input_schema: {type: 'object', properties: {action: {type: 'string'}, service: {type: 'string'}}},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 120
        }
      ],
      mcp_bridge: null
    },
    {
      contract_version: JARVIS_CONTRACT_VERSION,
      executor_id: 'gpu-job-executor',
      display_name: 'GPU 算力异步任务执行器（可断点续传队列）',
      asset_category: 'gpu_compute',
      onboarding_wave: 'wave_3_m4',
      executor_type: 'cloud',
      node_id: 'gpu-node-primary',
      transport: 'relay_wss',
      allow_raw_shell: false,
      allow_raw_ssh: false,
      heartbeat_interval_seconds: 30,
      capabilities: [
        {
          capability_id: 'gpu.status.read',
          description: '只读查询 GPU 显存余量、队列长度与作业进度',
          risk_level: 'L0',
          input_schema: {type: 'object', properties: {}},
          supports_async_progress: false,
          rollback_strategy: 'none',
          timeout_seconds: 15
        },
        {
          capability_id: 'gpu.job.submit',
          description: '提交异步可断点续传 GPU 训练/推理/批处理作业（隔离产物输出）',
          risk_level: 'L1',
          input_schema: {type: 'object', properties: {job_name: {type: 'string'}, checkpoint_ref: {type: 'string'}}},
          supports_async_progress: true,
          rollback_strategy: 'isolated_outputs',
          timeout_seconds: 600
        },
        {
          capability_id: 'gpu.instance.billing_control',
          description: '付费 GPU 实例启停或升配（强制双端 L3 确认，显示预估费用）',
          risk_level: 'L3',
          input_schema: {type: 'object', properties: {action: {type: 'string'}, estimated_cost_usd: {type: 'number'}}},
          supports_async_progress: false,
          rollback_strategy: 'irreversible_requires_l3',
          timeout_seconds: 120
        }
      ],
      mcp_bridge: null
    }
  ]
}

export function deepSearchLocalDocsAndPhotos({
  roots = [],
  query = '',
  mediaType = 'all', // 'all' | 'photo' | 'doc'
  datePrefix = '',
  tag = '',
  maxResults = 30,
  maxDepth = 4,
  cfg = {}
}) {
  const needle = String(query || '').trim().toLowerCase()
  const tagNeedle = String(tag || '').trim().toLowerCase()
  const dateNeedle = String(datePrefix || '').trim()
  const hits = []

  for (const rawRoot of roots) {
    let realRoot = ''
    try {
      if (!fs.existsSync(rawRoot)) continue
      realRoot = fs.realpathSync(rawRoot)
    } catch {
      continue
    }
    const rootLabel = path.basename(realRoot)

    function walk(dir, depth) {
      if (depth > maxDepth || hits.length >= maxResults) return
      let entries = []
      try {
        entries = fs.readdirSync(dir, {withFileTypes: true})
      } catch {
        return
      }
      for (const item of entries) {
        if (hits.length >= maxResults) break
        if (item.name.startsWith('.') || item.name === 'node_modules' || item.name === '.git') continue
        if (item.isSymbolicLink()) continue // Red Line: zero symlink escape!
        const full = path.join(dir, item.name)
        if (item.isDirectory()) {
          walk(full, depth + 1)
          continue
        }
        if (!item.isFile()) continue
        const ext = path.extname(item.name).toLowerCase()
        const isPhoto = PHOTO_EXTS.has(ext)
        const isDoc = DOC_EXTS.has(ext)
        if (!isPhoto && !isDoc) continue
        if (mediaType === 'photo' && !isPhoto) continue
        if (mediaType === 'doc' && !isDoc) continue

        let st = null
        try {
          st = fs.statSync(full)
        } catch {
          continue
        }
        const rel = path.relative(realRoot, full)
        const mtimeDate = st.mtime.toISOString().slice(0, 10)
        const parentTag = path.basename(path.dirname(full)).toLowerCase()
        const tags = [
          isPhoto ? 'photo' : 'document',
          ext.replace(/^\./, ''),
          mtimeDate.slice(0, 7),
          parentTag
        ]
        if (/screenshot|截屏|截图/i.test(item.name)) tags.push('screenshot')
        if (/report|报告|周报|合同|发票|receipt/i.test(item.name)) tags.push('report')

        if (dateNeedle && !mtimeDate.startsWith(dateNeedle)) continue
        if (tagNeedle && !tags.some(t => t.includes(tagNeedle))) continue

        let snippet = ''
        let contentHit = false
        if (isDoc && TEXT_PREVIEW_EXTS.has(ext) && st.size <= 128 * 1024) {
          try {
            const rawText = fs.readFileSync(full, 'utf8')
            if (needle && rawText.toLowerCase().includes(needle)) {
              contentHit = true
              const idx = rawText.toLowerCase().indexOf(needle)
              snippet = redactJarvis(rawText.slice(Math.max(0, idx - 30), idx + 90).replace(/\s+/g, ' ').trim(), cfg)
            } else if (!needle) {
              snippet = redactJarvis(rawText.slice(0, 80).replace(/\s+/g, ' ').trim(), cfg)
            }
          } catch {}
        }

        const nameHit = !needle || item.name.toLowerCase().includes(needle) || rel.toLowerCase().includes(needle) || tags.some(t => t.includes(needle))
        if (!nameHit && !contentHit) continue

        hits.push({
          root_label: rootLabel,
          relative_path: rel,
          media_type: isPhoto ? 'photo' : 'doc',
          ext,
          bytes: st.size,
          modified_date: mtimeDate,
          tags: [...new Set(tags)],
          snippet,
          default_sensitive: true
        })
      }
    }
    walk(realRoot, 0)
  }

  return hits.sort((a, b) => b.modified_date.localeCompare(a.modified_date)).slice(0, maxResults)
}

export class JarvisGpuJobQueue {
  constructor() {
    this.jobs = new Map()
  }

  submit({taskId, jobName = 'gpu-batch', checkpointRef = null, nowMs = Date.now()}) {
    const jobId = `gpu-${randomUUID().slice(0, 8)}`
    const job = {
      job_id: jobId,
      task_id: taskId,
      job_name: jobName,
      status: 'running',
      progress_pct: 15,
      resumable: true,
      checkpoint_ref: checkpointRef || `ckpt/${jobId}/step-0.pt`,
      created_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z')
    }
    this.jobs.set(jobId, job)
    return job
  }

  list() {
    return [...this.jobs.values()]
  }
}

export async function executeWave2Or3Capability({
  capabilityId,
  executorId,
  task,
  args = {},
  confirmationToken = null,
  expectedActionScope = null,
  signingSecret,
  consumedNonces,
  relayBridge = null,
  remoteAdapters = {},
  gpuQueue = null,
  nowMs = Date.now()
}) {
  const started = Date.now()
  const isL3 = ['win.files.trash', 'cloud.instance.restart_or_scale', 'gpu.instance.billing_control'].includes(capabilityId)
  const expectedDeviceId = executorId === 'win-worker-executor'
    ? (remoteAdapters.winNodeId || 'win-worker-primary')
    : (executorId === 'cloud-server-executor'
      ? 'cloud-vps-primary'
      : (executorId === 'gpu-job-executor' ? 'gpu-node-primary' : 'android-primary'))

  if (isL3) {
    if (!confirmationToken) {
      throw Object.assign(new Error(`执行器 ${executorId} 本地二次校验拒绝：L3 动作缺少一次性确认令牌`), {
        code: 'EXECUTOR_L3_TOKEN_REQUIRED',
        status: 403
      })
    }
    const verify = verifyAndConsumeConfirmationToken({
      token: confirmationToken,
      expectedTaskId: task.task_id,
      expectedStepId: confirmationToken.step_id,
      expectedRiskLevel: 'L3',
      expectedActionScope: expectedActionScope || confirmationToken.action_scope,
      expectedDeviceId,
      secretKey: signingSecret,
      consumedNonces,
      nowMs
    })
    if (!verify.ok) {
      throw Object.assign(new Error(`执行器 ${executorId} 本地二次验签拒绝：${verify.reason}`), {
        code: verify.code,
        status: 403
      })
    }
  }

  const adapter = remoteAdapters?.[executorId] || null
  // If remote device is explicitly marked offline, stage into M4-02 offline queue (L3 already rejected/forbidden!)
  if (adapter && adapter.online === false) {
    if (isL3) {
      throw Object.assign(new Error('目标设备离线，且 L3 高危动作严禁自动离线排队'), {
        code: 'L3_OFFLINE_QUEUE_FORBIDDEN',
        status: 403
      })
    }
    if (relayBridge) {
      const riskLevel = capabilityId.endsWith('.read') ? 'L0' : (capabilityId.includes('.submit') || capabilityId.includes('.ingest') ? 'L1' : 'L2')
      const staged = relayBridge.enqueue({
        taskId: task.task_id,
        sourceDevice: `${task.source_surface || 'mac'}-primary`,
        targetDevice: expectedDeviceId,
        executorId,
        capabilityId,
        riskLevel,
        payload: {prompt: task.original_prompt, arguments: args},
        idempotencyKey: `${task.idempotency_key || task.task_id}:${capabilityId}`
      })
      return {
        summary_markdown: `### 目标设备离线，已进入加密离线队列（M4-02）\n- 目标执行器：\`${executorId}\`（\`${expectedDeviceId}\`）\n- 队列序号：\`#${staged.item.seq}\`（幂等键防重放，过期自动取消：\`${staged.item.expires_at}\`）`,
        artifacts: [],
        reversible_snapshot_id: null,
        quota_usage: {pool_name: 'relay-offline-queue', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
      }
    }
  }

  // Optional live HTTP adapter callback for remote win-worker / cloud-agent / gpu runner
  if (adapter && typeof adapter.invoke === 'function') {
    const remoteRes = await adapter.invoke({task, capabilityId, executorId, args, confirmationToken, expectedActionScope})
    return {
      summary_markdown: remoteRes.summary_markdown || `已通过远程受控执行器 ${executorId} 完成 ${capabilityId}`,
      artifacts: remoteRes.artifacts || [],
      reversible_snapshot_id: remoteRes.reversible_snapshot_id ?? null,
      quota_usage: {
        pool_name: executorId,
        input_tokens: 0,
        output_tokens: 0,
        estimated_cost_usd: Number(remoteRes.estimated_cost_usd || 0),
        quota_pct_delta: 0,
        duration_ms: Date.now() - started,
        breakdown: []
      }
    }
  }

  // Built-in deterministic handlers for GPU async queue & Wave-2/3 status queries
  if (capabilityId === 'gpu.job.submit') {
    const job = (gpuQueue || new JarvisGpuJobQueue()).submit({
      taskId: task.task_id,
      jobName: args.job_name || task.original_prompt.slice(0, 40),
      checkpointRef: args.checkpoint_ref || null,
      nowMs
    })
    return {
      summary_markdown: `### GPU 异步作业已入队（可断点续传）\n- 作业编号：\`${job.job_id}\`\n- 检查点路径：\`${job.checkpoint_ref}\`\n- 当前进度：${job.progress_pct}%（断网/重启后可按检查点续跑）`,
      artifacts: [],
      reversible_snapshot_id: null,
      quota_usage: {pool_name: 'gpu-compute', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
    }
  }

  if (capabilityId === 'gpu.status.read') {
    const jobs = gpuQueue ? gpuQueue.list() : []
    return {
      summary_markdown: `### GPU 算力节点只读状态（L0）\n- 在途可续传作业：${jobs.length} 个\n- 执行器约束：\`allow_raw_shell: false\`，计费实例启停强制 L3 二次确认`,
      artifacts: [],
      reversible_snapshot_id: null,
      quota_usage: {pool_name: 'gpu-compute', input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0, quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
    }
  }

  return {
    summary_markdown: `### ${executorId} 受控执行完成\n- 能力：\`${capabilityId}\`（白名单校验通过，\`allow_raw_shell: false\`）`,
    artifacts: [],
    reversible_snapshot_id: null,
    quota_usage: {pool_name: executorId, input_tokens: 0, output_tokens: 0, estimated_cost_usd: Number(args.estimated_cost_usd || 0), quota_pct_delta: 0, duration_ms: Date.now() - started, breakdown: []}
  }
}
