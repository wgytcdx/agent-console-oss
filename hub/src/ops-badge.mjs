export function settledViewSpecStamp(spec) {
  return JSON.stringify([spec?.last_landed,spec?.release,spec?.test_gate])
}

export function taskUiSmoke(spec) {
  return spec?.release?.ui_smoke ?? spec?.last_landed?.ui_smoke
}

export function computeOpsBadge(task, checks=[], diffSummary=null, collabPipeline=null) {
  if(task.managed_job || task.status==='已打回') return null
  const {last_landed:landed={},release={}}=task.spec || {}
  const gate=landed?.test_gate ?? release?.test_gate ?? task.spec?.test_gate
  const commit=release?.commit || landed?.commit
  const summary=release?.summary || release?.build_summary
  const describe=value=>typeof value==='string' ? value : JSON.stringify(value)
  const badge=(text,tone,code)=>({text,tone,code,detail:[
    commit && `commit ${commit}`,
    gate && `test_gate ${describe(gate)}`,
    checks.length && `检查 ${checks.filter(c=>c.status==='pass').length}/${checks.length} 项通过`,
    summary && describe(summary),
    release?.push_detail,
    release?.error
  ].filter(Boolean).join(' · ')})

  if(release?.state==='failed' && ['merge','test'].includes(release.stage)) {
    return badge('落仓待处理','warn','land_failed')
  }
  if(release?.state==='failed') return badge('自动编译失败','err','build_failed')
  if(release?.state==='partial') return badge('自动发布部分完成','warn','release_partial')

  const mode=landed?.mode || release?.mode
  const merged=Boolean(task.spec?.last_landed || (release?.state==='succeeded' && commit))
  if(merged) {
    if(mode==='drain_restart' && release?.state==='running') {
      return badge('已合入 · 排空重启中','info','drain_restart_running')
    }
    const [label,code]=mode==='drain_restart' ? ['已重启','restarted'] :
      mode==='hot_assets' ? ['已合入 · 前端已热刷','hot_assets'] : ['已合入 · 免重启','hot_config']
    const segments=[label]
    if(taskUiSmoke(task.spec)?.passed===true) segments.push('已点过')
    const files=[task.artifacts,release?.packaged,release?.packaged_files].flat()
      .filter(file=>typeof file==='string' && !file.startsWith('inputs/'))
    if(release?.installed_app || files.some(file=>/\.app\.zip$/i.test(file))) segments.push('本机App已更新')
    if(files.some(file=>/\.apk$/i.test(file))) segments.push('OTA包就绪')
    const testsPassed=gate?.passed!==false && (gate || checks.some(c=>c.status==='pass'))
      && !checks.some(c=>c.status==='fail')
    if(task.status==='已通过' && testsPassed && (!release?.state || release.state==='succeeded')) {
      segments.push('验收绿灯')
    }
    return badge(segments.join(' · '),'ok',code)
  }

  if(release?.state==='running') {
    return badge('后台静默发布中','info','release_running')
  }

  const review=(collabPipeline?.jobs || []).filter(job=>job.kind==='review').at(-1)
  const reviewed=Boolean(collabPipeline?.resolution) || (['待验收','已通过'].includes(review?.status)
    && Array.isArray(review.verdict?.blockers) && review.verdict.blockers.length===0)
  const hasChanges=diffSummary?.changed_files>0
  const pending=['执行中','待验收','已分派'].includes(task.status)
  if(task.repository && (hasChanges || (!diffSummary && (task.worktree_path || (pending && !reviewed))))) {
    return badge(reviewed ? '副本里改的，不用重启 · 已查' : '副本里改的，不用重启',
      reviewed ? 'ok' : 'info','worktree_pending')
  }
  return reviewed && !hasChanges ? badge('已查','ok','reviewed') : null
}
