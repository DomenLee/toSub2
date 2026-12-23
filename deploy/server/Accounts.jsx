import React, { useEffect, useRef, useState } from "react";
import Modal from "./Dialog.jsx";
import { accountIsOnline, accountState } from "./account-state.js";
import { sessionFetch as fetch } from "./session.js";
import { AccountUsage, UsageWindows } from "./Usage.jsx";

async function request(token, endpoint, body, signal) {
  const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", "x-console-token": token }, body: JSON.stringify(body), signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `请求失败（HTTP ${response.status}），请刷新后重试`);
  return result;
}

export function WeeklyLimitTag({ item }) {
  if (item?.usage?.weeklyLimit !== true) return null;
  return <span className="weekly-limit-tag" title="仅有 7 天周额度，没有 5 小时额度">周限额</span>;
}

function Summary({ item, children }) {
  const online = accountIsOnline(item);
  const state = accountState({}, item);
  const needsReauth = item.reauthRequired === true;
  const quota = item.quota || {};
  const quotaAmount = value => typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(2)}` : "未提供";
  return <div className="linked-account-summary">
    <div className="linked-account-title"><strong>{item.email} · {item.accountID ? `账号 #${item.accountID}` : state.label}</strong><WeeklyLimitTag item={item} /></div>
    {item.status === "ready" && <>
      <div className="linked-account-detail-grid">
        <div><span>当前状态（可调度）</span><strong className={online ? "online" : "offline"}>{state.label}</strong></div>
        <div><span>重新授权</span><strong className={needsReauth ? "reauth" : "authorized"}>{needsReauth ? "需要重新授权" : "授权正常"}</strong></div>
        {quota.supported !== false && <><div><span>配置总额度</span><strong>{quota.total === 0 ? "不限额" : quotaAmount(quota.total)}</strong></div>
        <div><span>配置额度已用</span><strong>{quotaAmount(quota.used)}</strong></div></>}
        <div><span>所属分组</span><div className="linked-groups">{item.groups.length ? item.groups.map(group => <span key={group.id}>{group.name}（#{group.id}）</span>) : "未加入分组"}</div></div>
        <div><span>用户累计扣费</span><strong className="linked-cost">{item.userCost == null ? "暂不可用" : `$${item.userCost.toFixed(6)}`}</strong></div>
      </div>
      <p className="usage-note">统计本账号现存历史用量日志的用户实际扣费，与订阅额度、账号成本不同；不包含已清理的日志和影子账号用量。</p>
      {item.updatedAt && <p className="usage-note">更新于 {new Date(item.updatedAt).toLocaleString()}</p>}
      {children || <UsageWindows item={item} />}
    </>}
    {item.message && <p>{item.message}</p>}
    {(item.error || item.statsError) && <p className="dialog-error" role="alert">{item.error || item.statsError}</p>}
    {item.deleting && <p role="alert">该账号有未完成的删除，自动同步已暂停；请重新打开删除弹窗处理。</p>}
  </div>;
}

function AccountCredentials({ creds }) {
  const [copiedKey, setCopiedKey] = useState("");
  if (!creds?.email) return null;
  async function copyValue(key, text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(current => current === key ? "" : current), 1800);
    } catch {}
  }
  const mailTarget = creds.mailRequestBody || creds.mailApiUrl || "";
  const fullLine = creds.password
    ? [creds.email, creds.password, ...(mailTarget ? [mailTarget] : []), ...(creds.totpSecret ? [creds.totpSecret] : [])].join("----")
    : mailTarget
      ? (creds.totpSecret ? `${creds.email}----${mailTarget}----${creds.totpSecret}` : `${creds.email}----${mailTarget}`)
      : (creds.totpSecret ? `${creds.email}--------${creds.totpSecret}` : creds.email);
  const rows = [
    ["email", "账号邮箱", creds.email],
    ...(creds.emailRenamedFrom ? [["oldEmail", "原邮箱", creds.emailRenamedFrom]] : []),
    ["password", "登录密码", creds.password],
    ["totp", "2FA 密钥", creds.totpSecret],
    ["mail", "接码地址", mailTarget],
    ...(creds.currentPhone ? [["phone", "手机号", creds.currentPhone]] : []),
    ...(creds.proxyUrl ? [["proxy", "手动代理", creds.proxyUrl]] : []),
  ];
  return <div className="account-credentials-card">
    <div className="account-cred-head">
      <strong>账号登录资料</strong>
      <button type="button" className="secondary-button account-cred-copy-all" onClick={() => copyValue("all", fullLine)}>
        {copiedKey === "all" ? "已复制信息" : "复制信息"}
      </button>
    </div>
    <div className="account-cred-list">
      {rows.map(([key, label, value]) => <div key={key} className="account-cred-row">
        <span className="account-cred-label">{label}</span>
        {value
          ? <>
            <code className="account-cred-value">{value}</code>
            <button type="button" className="account-cred-copy" onClick={() => copyValue(key, value)}>
              {copiedKey === key ? "已复制" : "复制"}
            </button>
          </>
          : <span className="account-cred-empty">未配置</span>}
      </div>)}
    </div>
  </div>;
}

export function LinkedAccount({ token, job, children }) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [item, setItem] = useState(null);
  const [creds, setCreds] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionNotice, setSessionNotice] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    request(token, `/api/jobs/${job.id}/credentials`, {}, controller.signal).then(result => {
      if (!controller.signal.aborted && result?.email) setCreds(result);
    }).catch(() => {});
    request(token, "/api/linked-accounts", { ids: [job.id] }, controller.signal).then(result => {
      if (!controller.signal.aborted) setItem(result.items[0]);
    }).catch(failure => {
      if (!controller.signal.aborted) setError(`${job.email}：${failure.message}；请点击刷新重试。`);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, token, job.id, job.email, revision]);
  async function copySession() {
    if (sessionBusy) return;
    setSessionBusy(true);
    setSessionNotice("");
    try {
      const result = await request(token, "/api/account-session", { id: job.id });
      if (typeof result.session !== "string" || !result.session) throw new Error("Session 响应为空，请稍后重试");
      await navigator.clipboard.writeText(result.session);
      setSessionNotice(`${job.email}：完整 Session JSON 已复制`);
    } catch (failure) {
      setSessionNotice(`${job.email}：${failure.message}；请按提示处理后重试。`);
    } finally {
      setSessionBusy(false);
    }
  }
  return <>
    {children({
      detail: () => setOpen(true), copy: copySession, busy: !token || sessionBusy,
      notice: sessionNotice && <span role={sessionNotice.includes("已复制") ? "status" : "alert"} className={sessionNotice.includes("已复制") ? "account-copy-notice" : "dialog-error"}>{sessionNotice}</span>,
    })}
    {open && <Modal title="账号详情" onClose={() => setOpen(false)}>
      <AccountCredentials creds={creds} />
      {loading && <p role="status">正在读取 {job.email} 的关联账号…</p>}
      {error && <p className="dialog-error" role="alert">{error}</p>}
      {!loading && !error && item && <Summary item={item}><AccountUsage token={token} job={job} item={item} onChange={next => setItem(current => ({ ...current, ...next }))} /></Summary>}
      <div className="dialog-footer"><button type="button" className="secondary-button" disabled={loading} onClick={() => setRevision(current => current + 1)}>刷新账号状态</button></div>
    </Modal>}
  </>;
}

export function DeleteDialog({ token, jobs, onClose, onDeleted }) {
  const [items, setItems] = useState([]);
  const [results, setResults] = useState([]);
  const [linked, setLinked] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    const pending = new AbortController();
    setLoading(true);
    setError("");
    request(token, "/api/linked-accounts", { ids: jobs.map(job => job.id) }, pending.signal).then(result => {
      if (!pending.signal.aborted) setItems(result.items);
    }).catch(failure => {
      if (!pending.signal.aborted) setError(`选中任务（${jobs.map(job => job.email).join("、")}）：${failure.message}；请刷新关联信息后重试。`);
    }).finally(() => { if (!pending.signal.aborted) setLoading(false); });
    return () => pending.abort();
  }, [token, jobs, revision]);
  const completed = new Set(results.filter(item => item.deleted).map(item => item.id));
  const remaining = jobs.filter(job => !completed.has(job.id));
  const ready = !loading && !error && items.length === jobs.length && items.filter(item => !completed.has(item.id)).every(item => item.status !== "error");
  async function remove() {
    if (busy || !remaining.length || (linked && !ready)) return;
    setBusy(true);
    setError("");
    controller.current = new AbortController();
    try {
      const result = await request(token, "/api/jobs/delete-batch", { ids: remaining.map(job => job.id), deleteLinkedAccounts: linked, links: items.map(item => ({ id: item.id, accountID: item.accountID })) }, controller.current.signal);
      if (!Array.isArray(result.results)) throw new Error("删除响应异常，请刷新任务列表核对实际结果，不要重复删除");
      setResults(current => [...current.filter(item => completed.has(item.id)), ...result.results]);
      onDeleted(result.results.filter(item => item.deleted).map(item => item.id));
    } catch (failure) {
      if (!controller.current.signal.aborted) setError(`任务 ${remaining.map(job => job.email).join("、")}：${failure.message}；请求可能已执行，请先关闭弹窗并刷新列表核对，再重试。`);
    } finally { if (!controller.current.signal.aborted) setBusy(false); }
  }
  const finished = results.length > 0 && !remaining.length;
  const title = finished ? "删除完成" : results.length ? "删除结果" : "确认删除任务";
  const subtitle = results.length ? `已删除 ${completed.size} 条 · 待处理 ${remaining.length} 条` : `已选择 ${jobs.length} 条任务`;
  return <Modal title={title} subtitle={subtitle} busy={busy} onClose={onClose}>
    <div className="delete-content">
      {error && <p className="dialog-error" role="alert">{error}</p>}
      {!!results.length && <ul className="delete-results">{results.map(item => {
        const notice = item.warning || !item.deleted;
        return <li key={item.id} className={notice ? "needs-review" : ""}>
          <div role={notice ? "alert" : "status"}>
            <strong>{item.email}{item.accountID ? ` · 账号 #${item.accountID}` : ""}</strong>
            <span>{item.deleted ? item.remoteDeleted ? "关联账号和本地任务已删除" : "本地任务已删除" : "删除失败"}</span>
            {notice && <small>{item.warning || item.error}</small>}
          </div>
        </li>;
      })}</ul>}
      {!finished && <>
        <p className="delete-scope">删除本地任务会同时清理其授权文件和保存的登录资料。</p>
        <label className="delete-linked-choice">
          <input type="checkbox" checked={linked} disabled={busy} onChange={event => setLinked(event.target.checked)} />
          <span><strong>同时删除 Sub2API 中的关联账号</strong><small>默认仅删除本地任务。勾选后仅删除已核对的绑定账号，其 Spark 影子账号也会连带删除。此操作不可通过回滚镜像撤销。</small></span>
        </label>
        {loading && <p role="status">正在核对关联账号…</p>}
        {items.filter(item => !completed.has(item.id)).map(item => <Summary key={item.id} item={item} />)}
      </>}
    </div>
    <div className="dialog-footer">
      {!results.length && <button type="button" className="secondary-button" disabled={loading || busy} onClick={() => setRevision(current => current + 1)}>刷新关联信息</button>}
      <button type="button" className={finished ? "primary-button" : "cancel-button"} disabled={busy} onClick={onClose}>{remaining.length ? "取消" : "完成"}</button>
      {!!remaining.length && <button type="button" className="delete-button" disabled={busy || (linked && !ready)} onClick={remove}>{busy ? "正在删除…" : linked ? "删除任务及关联账号" : "仅删除本地任务"}</button>}
    </div>
  </Modal>;
}
