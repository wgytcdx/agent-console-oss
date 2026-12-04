const HOUR=3600000
const MINUTE=60000
const readOnlyAgents=new Set(['codex-plan','codex-review','gemini-plan','claude-plan'])

export function taskBudget(task) {
  const readOnly=readOnlyAgents.has(task?.assignee)
  const defaultCeiling=readOnly ? HOUR : (task?.assignee==='codex' ? 3 : 4)*HOUR
  const requested=task?.spec?.timeout_ms
  const maxCeilingMs=Number.isSafeInteger(requested) && requested>0 && requested<=2147483647
    ? Math.max(requested,defaultCeiling) : defaultCeiling
  return {readOnly,maxCeilingMs,idleTimeoutMs:(readOnly || ['dsh','whale'].includes(task?.assignee) ? 15 : 30)*MINUTE}
}
