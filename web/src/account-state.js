export function accountIsOnline(item) {
  return item?.status === "ready" && item.accountStatus === "active" && item.schedulable === true && !item.deleting && !item.reauthRequired;
}

export function accountNeedsReauth(job, item) {
  return job.status === "reauth_required" || item?.reauthRequired === true;
}

export function accountState(job, item) {
  if (job.sessionOnly) return { label: job.sessionReady ? "Session 已就绪" : "Session 待获取", kind: "pending", attention: false };
  if (job.skipPool || item?.status === "local") return { label: "未入池 · 仅授权", kind: "pending", attention: false };
  if (!item) return { label: "状态待读取", kind: "pending", attention: false };
  if (item.deleting) return { label: "删除待处理", kind: "offline", attention: true };
  if (item.status === "error") {
    const labels = { binding_mismatch: "绑定待核对", legacy_workspace: "旧工作区待修复", workspace_missing: "工作区待确认", workspace_mismatch: "工作区不一致", email_mismatch: "邮箱不一致" };
    return { label: labels[item.code] || "读取失败", kind: "offline", attention: true };
  }
  if (item.status === "missing") return { label: "关联账号不存在", kind: "offline", attention: true };
  if (item.syncStatus === "failed") return { label: "同步失败", kind: "offline", attention: true };
  if (item.status === "unlinked") return { label: job.status === "completed" ? "待同步" : "待完成授权", kind: "pending", attention: false };
  if (accountNeedsReauth(job, item)) return { label: "需重新授权", kind: "reauth", attention: true };
  if (accountIsOnline(item)) return { label: "在线", kind: "online", attention: false };
  return { label: "暂停 / 不可用", kind: "offline", attention: true };
}

export function configuredQuota(items, field) {
  const values = items.filter(item => item?.status === "ready" && item.quota?.supported !== false).map(item => item.quota?.[field]).filter(value => typeof value === "number" && Number.isFinite(value));
  if (!values.length) return { text: "未提供", count: 0 };
  const unlimited = field === "total" && values.includes(0);
  return { text: unlimited ? "含不限额" : `$${values.reduce((sum, value) => sum + value, 0).toFixed(2)}`, count: values.length };
}
