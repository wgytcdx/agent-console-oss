// 失败分类（纯函数，无副作用）：把一次失败运行的 detail 文本归入固定类别，
// 供 task_failures 记录、断路器计数与看板统计共用。分类只做记录与展示，
// 本身不改变任何派发/结算行为。
// 类别：gate 门禁拦截 / quota 额度与窗口 / auth 认证与登录态 /
//       timeout 超时 / infra 基础设施（连接/进程/网络）/ executor 执行器报错 / unknown 无信息
// 优先级顺序有语义：额度类文本先归 quota——额度窗口被门禁拦下时 detail 常同时
// 带「门禁」字样（如「没有通过门禁的额度窗口」），本质是额度问题而非门禁拦截；
// 纯门禁文本（空交付门禁拦截、就绪线等，不带额度关键词）仍归 gate。
const RULES = [
  ['quota', /额度|窗口|配额|余额|429|rate.?limit|quota|BLOCKED.*QUOTA|WINDOW_PROTECTION|STALE_QUOTA/i],
  ['gate', /门禁|拦截|拒绝派单|就绪线|not_ready|delivery_requires_diff/i],
  ['auth', /认证|登录|钥匙串|keychain|authentication|unauthorized|未登录|凭据|401|403/i],
  ['timeout', /超时|timeout|timed out|ETIMEDOUT|idle|ceiling/i],
  ['infra', /连接|ECONN|socket|spawn|ENOENT|EPIPE|进程|网络|断开|closed|reset|不可达|无响应|退出码/i],
]
export function classifyFailure(detail) {
  const text = String(detail || '')
  if (!text.trim()) return 'unknown'
  for (const [category, pattern] of RULES) {
    if (pattern.test(text)) return category
  }
  return 'executor'
}
// 计入断路器的类别：执行器自身的基础设施/健康类失败（非任务内容错误）
export const BREAKER_CATEGORIES = new Set(['infra', 'auth'])
