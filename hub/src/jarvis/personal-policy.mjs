import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {assertSafeHomeSubpath, atomicWritePrivateJson, toTildeDisplay} from './safe-path.mjs'

export const DEFAULT_PERSONAL_POLICY = Object.freeze({
  schema_version: '1.0',
  backlog_hold: {
    active: false,
    label: '已解除过期第 11 轮硬编码暂停锁（支持通过策略随时重新加锁）',
    allow_auto_merge: true,
    allow_backlog_auto_resume: true,
    updated_at: null
  },
  preferred_harnesses: ['dsh', 'codex', 'claude', 'opencode', 'agy'],
  safe_directories: [],
  quiet_hours: {
    enabled: false,
    start_hour: 23,
    end_hour: 8
  },
  clipboard: {
    allow_read: true,
    allow_write: true
  },
  app_control: {
    allow_list_running: true,
    allow_open_apps: true,
    allow_reveal_in_finder: true,
    extra_allowed_apps: []
  },
  quota_alerts: {
    line_5h: false,
    line_7d: true,
    line_expiring: false
  },
  voice: {
    engine: 'local_clone',
    voice_pack: 'alice-lily',
    style: 'briefing'
  },
  harvester: {
    enabled: false,
    window_start_hour: 21,
    window_end_hour: 23,
    min_remaining_pct: 45,
    max_hours_to_reset: 3,
    reserve_floor_pct: 15,
    intensity: 'deep',
    enabled_plugins: ['code_audit', 'memory_distill', 'debate_research', 'ux_evolution'],
    audit_repos: [],
    audit_models: ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol'],
    research_topics: [],
    benchmark_models: ['auto/deepseek-v4.1-flash', 'auto/gpt-6.2-sol'],
    morning_digest_hour: 9,
    auto_open_pr: false,
    auto_create_work_order: true,
    pr_min_severity: 'medium',
    pr_draft: true
  }
})

const VALID_HARNESS_IDS = new Set(['dsh', 'codex', 'claude', 'opencode', 'agy', 'agent_console'])

export function normalizePersonalPolicy(raw = {}, {homeDir = os.homedir()} = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const bh = src.backlog_hold && typeof src.backlog_hold === 'object' ? src.backlog_hold : {}
  const qh = src.quiet_hours && typeof src.quiet_hours === 'object' ? src.quiet_hours : {}
  const cb = src.clipboard && typeof src.clipboard === 'object' ? src.clipboard : {}
  const ac = src.app_control && typeof src.app_control === 'object' ? src.app_control : {}
  const qa = src.quota_alerts && typeof src.quota_alerts === 'object' ? src.quota_alerts : {}
  const vc = src.voice && typeof src.voice === 'object' ? src.voice : {}

  const rawHarnesses = Array.isArray(src.preferred_harnesses) ? src.preferred_harnesses : DEFAULT_PERSONAL_POLICY.preferred_harnesses
  const harnesses = [...new Set(rawHarnesses.map(h => String(h || '').trim().toLowerCase()).filter(h => VALID_HARNESS_IDS.has(h)))]

  const safeDirs = []
  if (Array.isArray(src.safe_directories)) {
    for (const dir of src.safe_directories.slice(0, 24)) {
      try {
        const checked = assertSafeHomeSubpath(dir, {homeDir})
        if (!safeDirs.includes(checked.display_path)) safeDirs.push(checked.display_path)
      } catch {}
    }
  }

  const clampHour = (v, fb) => {
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fb
  }

  const extraApps = Array.isArray(ac.extra_allowed_apps)
    ? [...new Set(ac.extra_allowed_apps.map(a => String(a || '').trim()).filter(a => /^[A-Za-z0-9\u4e00-\u9fff ._+-]{1,64}$/.test(a)))].slice(0, 40)
    : []

  const hv = src.harvester && typeof src.harvester === 'object' ? src.harvester : {}
  const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,48}$/
  const clampPct = (v, fb, min = 5, max = 95) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fb
  }
  const enabledPlugins = Array.isArray(hv.enabled_plugins)
    ? [...new Set(hv.enabled_plugins.map(p => String(p || '').trim().toLowerCase()).filter(p => PLUGIN_ID_RE.test(p)))].slice(0, 24)
    : [...DEFAULT_PERSONAL_POLICY.harvester.enabled_plugins]
  const auditRepos = []
  if (Array.isArray(hv.audit_repos)) {
    for (const r of hv.audit_repos.slice(0, 8)) {
      try {
        const checked = assertSafeHomeSubpath(r, {homeDir})
        if (!auditRepos.includes(checked.display_path)) auditRepos.push(checked.display_path)
      } catch {}
    }
  }
  const sanitizeModelList = (arr, fb) => {
    if (!Array.isArray(arr)) return [...fb]
    const list = [...new Set(arr.map(m => String(m || '').trim()).filter(m => /^[A-Za-z0-9._:/@-]{2,120}$/.test(m)))].slice(0, 8)
    return list.length > 0 ? list : [...fb]
  }
  const researchTopics = Array.isArray(hv.research_topics)
    ? hv.research_topics.slice(0, 8).map(t => {
        if (typeof t === 'string') return t.trim().slice(0, 140)
        if (t && typeof t === 'object' && t.title) {
          return {
            title: String(t.title).trim().slice(0, 140),
            context: String(t.context || '').trim().slice(0, 4000),
            urls: Array.isArray(t.urls) ? t.urls.map(u => String(u || '').trim()).filter(u => /^https?:\/\//i.test(u)).slice(0, 3) : []
          }
        }
        return null
      }).filter(Boolean)
    : []

  return {
    schema_version: '1.0',
    backlog_hold: (() => {
      const active = bh.active !== undefined ? Boolean(bh.active) : DEFAULT_PERSONAL_POLICY.backlog_hold.active
      return {
        active,
        label: String(bh.label || DEFAULT_PERSONAL_POLICY.backlog_hold.label).trim().slice(0, 140),
        allow_auto_merge: bh.allow_auto_merge !== undefined ? Boolean(bh.allow_auto_merge) : !active,
        allow_backlog_auto_resume: bh.allow_backlog_auto_resume !== undefined ? Boolean(bh.allow_backlog_auto_resume) : !active,
        updated_at: typeof bh.updated_at === 'string' && bh.updated_at.trim() ? bh.updated_at.trim().slice(0, 40) : null
      }
    })(),
    preferred_harnesses: harnesses.length > 0 ? harnesses : [...DEFAULT_PERSONAL_POLICY.preferred_harnesses],
    safe_directories: safeDirs,
    quiet_hours: {
      enabled: qh.enabled === true,
      start_hour: clampHour(qh.start_hour, DEFAULT_PERSONAL_POLICY.quiet_hours.start_hour),
      end_hour: clampHour(qh.end_hour, DEFAULT_PERSONAL_POLICY.quiet_hours.end_hour)
    },
    clipboard: {
      allow_read: cb.allow_read !== false,
      allow_write: cb.allow_write !== false
    },
    app_control: {
      allow_list_running: ac.allow_list_running !== false,
      allow_open_apps: ac.allow_open_apps !== false,
      allow_reveal_in_finder: ac.allow_reveal_in_finder !== false,
      extra_allowed_apps: extraApps
    },
    quota_alerts: {
      line_5h: qa.line_5h === true,
      line_7d: qa.line_7d !== undefined ? Boolean(qa.line_7d) : DEFAULT_PERSONAL_POLICY.quota_alerts.line_7d,
      line_expiring: qa.line_expiring === true
    },
    voice: {
      engine: vc.engine === 'system' ? 'system' : 'local_clone',
      voice_pack: typeof vc.voice_pack === 'string' && /^[a-z0-9._-]{1,48}$/i.test(vc.voice_pack.trim())
        ? vc.voice_pack.trim()
        : DEFAULT_PERSONAL_POLICY.voice.voice_pack,
      style: ['briefing', 'warm', 'neutral', 'playful'].includes(String(vc.style || '').toLowerCase())
        ? String(vc.style).toLowerCase()
        : DEFAULT_PERSONAL_POLICY.voice.style
    },
    harvester: {
      enabled: hv.enabled === true,
      window_start_hour: clampHour(hv.window_start_hour, DEFAULT_PERSONAL_POLICY.harvester.window_start_hour),
      window_end_hour: clampHour(hv.window_end_hour, DEFAULT_PERSONAL_POLICY.harvester.window_end_hour),
      min_remaining_pct: clampPct(hv.min_remaining_pct, DEFAULT_PERSONAL_POLICY.harvester.min_remaining_pct, 20, 95),
      max_hours_to_reset: Number.isFinite(Number(hv.max_hours_to_reset)) ? Math.min(24, Math.max(0.5, Number(hv.max_hours_to_reset))) : DEFAULT_PERSONAL_POLICY.harvester.max_hours_to_reset,
      reserve_floor_pct: clampPct(hv.reserve_floor_pct, DEFAULT_PERSONAL_POLICY.harvester.reserve_floor_pct, 10, 50),
      intensity: ['standard', 'deep', 'burn_expiring'].includes(String(hv.intensity || '').toLowerCase())
        ? String(hv.intensity).toLowerCase()
        : DEFAULT_PERSONAL_POLICY.harvester.intensity,
      enabled_plugins: enabledPlugins,
      audit_repos: auditRepos,
      audit_models: sanitizeModelList(hv.audit_models, DEFAULT_PERSONAL_POLICY.harvester.audit_models),
      research_topics: researchTopics,
      benchmark_models: sanitizeModelList(hv.benchmark_models, DEFAULT_PERSONAL_POLICY.harvester.benchmark_models),
      morning_digest_hour: clampHour(hv.morning_digest_hour, DEFAULT_PERSONAL_POLICY.harvester.morning_digest_hour),
      auto_open_pr: hv.auto_open_pr === true,
      auto_create_work_order: hv.auto_create_work_order !== false,
      pr_min_severity: ['critical', 'high', 'medium', 'low'].includes(String(hv.pr_min_severity || '').toLowerCase())
        ? String(hv.pr_min_severity).toLowerCase()
        : DEFAULT_PERSONAL_POLICY.harvester.pr_min_severity,
      pr_draft: hv.pr_draft !== false
    }
  }
}

export class PersonalPolicyStore {
  constructor({homeDir = os.homedir(), policyFile = null} = {}) {
    this.homeDir = path.resolve(String(homeDir || os.homedir()))
    this.policyFile = policyFile
      ? path.resolve(policyFile)
      : path.join(this.homeDir, '.jarvis', 'policy.json')
    this._cache = {mtimeMs: -1, policy: null}
  }

  getPolicy({forceReload = false} = {}) {
    try {
      if (!fs.existsSync(this.policyFile)) {
        const def = normalizePersonalPolicy({}, {homeDir: this.homeDir})
        this._cache = {mtimeMs: 0, policy: def}
        return def
      }
      const st = fs.lstatSync(this.policyFile)
      if (st.isSymbolicLink() || !st.isFile()) {
        return normalizePersonalPolicy({}, {homeDir: this.homeDir})
      }
      if (!forceReload && this._cache.policy && this._cache.mtimeMs === st.mtimeMs) {
        return this._cache.policy
      }
      const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8'))
      const normalized = normalizePersonalPolicy(raw, {homeDir: this.homeDir})
      this._cache = {mtimeMs: st.mtimeMs, policy: normalized}
      return normalized
    } catch {
      return this._cache.policy || normalizePersonalPolicy({}, {homeDir: this.homeDir})
    }
  }

  savePolicy(patch = {}) {
    const current = this.getPolicy({forceReload: true})
    const merged = {
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      backlog_hold: {
        ...current.backlog_hold,
        ...(patch?.backlog_hold && typeof patch.backlog_hold === 'object'
          ? {
              ...patch.backlog_hold,
              updated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
            }
          : {})
      },
      quiet_hours: {
        ...current.quiet_hours,
        ...(patch?.quiet_hours && typeof patch.quiet_hours === 'object' ? patch.quiet_hours : {})
      },
      clipboard: {
        ...current.clipboard,
        ...(patch?.clipboard && typeof patch.clipboard === 'object' ? patch.clipboard : {})
      },
      app_control: {
        ...current.app_control,
        ...(patch?.app_control && typeof patch.app_control === 'object' ? patch.app_control : {})
      },
      quota_alerts: {
        ...current.quota_alerts,
        ...(patch?.quota_alerts && typeof patch.quota_alerts === 'object' ? patch.quota_alerts : {})
      },
      voice: {
        ...current.voice,
        ...(patch?.voice && typeof patch.voice === 'object' ? patch.voice : {})
      },
      harvester: {
        ...current.harvester,
        ...(patch?.harvester && typeof patch.harvester === 'object' ? patch.harvester : {})
      }
    }
    const normalized = normalizePersonalPolicy(merged, {homeDir: this.homeDir})
    atomicWritePrivateJson(this.policyFile, normalized, {dirMode: 0o700, fileMode: 0o600})
    try {
      const st = fs.lstatSync(this.policyFile)
      this._cache = {mtimeMs: st.mtimeMs, policy: normalized}
    } catch {
      this._cache = {mtimeMs: Date.now(), policy: normalized}
    }
    return {
      ok: true,
      policy_file: toTildeDisplay(this.policyFile, this.homeDir),
      policy: normalized
    }
  }

  isQuietHourNow(nowMs = Date.now()) {
    const qh = this.getPolicy().quiet_hours
    if (!qh.enabled) return false
    const hour = new Date(nowMs).getHours()
    if (qh.start_hour === qh.end_hour) return true
    if (qh.start_hour < qh.end_hour) {
      return hour >= qh.start_hour && hour < qh.end_hour
    }
    return hour >= qh.start_hour || hour < qh.end_hour
  }
}
