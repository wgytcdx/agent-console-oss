export function quotaStatus(account, at=Date.now()) {
  const remaining=account.total===null ? null : account.total-account.used
  const expires=account.expires_at ? Date.parse(account.expires_at) : null
  let blocked='',alert=''
  if(expires!==null && expires<=at) blocked='账户已过期'
  else if(remaining!==null && account.stop_line!==null && remaining<account.stop_line) blocked='剩余额度低于止派线'
  else if(remaining!==null && account.stop_line!==null && remaining<=account.stop_line*1.1) alert='接近止派线'
  else if(expires!==null && expires-at<86400000) alert='24 小时内到期'
  return {...account,remaining,blocked,alert:blocked || alert}
}
