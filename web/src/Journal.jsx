import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Download, LayoutGrid, List, RefreshCw, Search, Trash2 } from "lucide-react";

export const pages = { overview: "账号概览", tasks: "授权任务", nurture: "养号列表", halfprice: "半价账号", usage: "分组额度", pool: "邮箱池", smsPool: "接码 CDK 池" };

const inactive = new Set(["queued", "completed", "failed", "reauth_required", "resume_available", "canceled"]);

export function TaskBody({ cards, children }) {
  const body = useRef(null);
  useLayoutEffect(() => {
    if (!cards || typeof ResizeObserver === "undefined") return;
    const grid = body.current;
    // Each item reserves its measured height plus the gutter in 2px grid tracks.
    const size = (row, height) => row.style.setProperty("--card-span", Math.max(1, Math.ceil((height + 10) / 2)));
    const resize = new ResizeObserver(entries => {
      for (const entry of entries) size(entry.target, entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height);
    });
    const watch = row => {
      size(row, row.getBoundingClientRect().height);
      resize.observe(row, { box: "border-box" });
    };
    for (const row of grid.children) watch(row);
    grid.dataset.packed = "";
    const changes = new MutationObserver(records => {
      for (const record of records) {
        for (const row of record.removedNodes) if (row.nodeType === 1) resize.unobserve(row);
        for (const row of record.addedNodes) if (row.nodeType === 1) watch(row);
      }
    });
    changes.observe(grid, { childList: true });
    return () => {
      changes.disconnect();
      resize.disconnect();
      delete grid.dataset.packed;
    };
  }, [cards]);
  return <tbody ref={body}>{children}</tbody>;
}

export function accountCategory(job) {
  return job?.skipPool || job?.sessionOnly ? "local" : "pool";
}

export function jobBatchKey(job) {
  if (accountCategory(job) !== "local") return "";
  if (typeof job?.localBatchId === "string" && job.localBatchId) return job.localBatchId;
  if (Number.isInteger(job?.localBatchColor) && job.localBatchColor >= 0 && job.localBatchColor < 7) return `color-${job.localBatchColor}`;
  return "";
}

export function recentBatchGroups(rows, limit = 7) {
  const map = new Map();
  for (const job of rows) {
    const key = jobBatchKey(job);
    if (!key) continue;
    const color = Number.isInteger(job.localBatchColor) && job.localBatchColor >= 0 && job.localBatchColor < 7 ? job.localBatchColor : 0;
    const created = Date.parse(job.createdAt) || 0;
    let group = map.get(key);
    if (!group) {
      group = { key, color, count: 0, latestAt: created, jobIds: [] };
      map.set(key, group);
    }
    group.count += 1;
    group.jobIds.push(job.id);
    if (created > group.latestAt) group.latestAt = created;
  }
  return [...map.values()].sort((a, b) => b.latestAt - a.latestAt).slice(0, limit);
}

export function isBlockedJob(job, detail = null) {
  if (job?.autoRepairBlocked) return true;
  if (detail?.repair?.status === "blocked") return true;
  const err = String(detail?.account?.error_message || detail?.repair?.message || "");
  return /account_(?:deactivated|deleted|suspended|disabled)|已确认封禁|永久停用/i.test(err);
}

export function journalRows(rows, { query, range, status, nurtureStatus = "", tag = "", exportState = "", health = "", renamedFilter = "", category = "all", batchKey = "", sort = "operation_desc" }, details = null) {
  const search = query.trim().toLowerCase();
  const tagFilter = String(tag || "").trim().toLowerCase();
  const day = 86_400_000;
  const offset = 8 * 3_600_000;
  const today = Math.floor((Date.now() + offset) / day) * day - offset;
  const since = range === "today" ? today : range === "week" ? today - 6 * day : 0;
  const time = job => Date.parse(job.lastOperationAt || job.createdAt) || 0;
  const createdTime = job => Date.parse(job.createdAt) || 0;
  return rows.filter(job => {
    if (category === "halfprice") {
      if (!job.halfPriceMode) return false;
    } else if (category === "nurture") {
      if (!job.nurture || job.halfPriceMode) return false;
    } else if (job.nurture) {
      return false;
    }
    if (category === "pool" && accountCategory(job) !== "pool") return false;
    if (category === "local" && accountCategory(job) !== "local") return false;
    if (batchKey && jobBatchKey(job) !== batchKey) return false;
    if (search && ![job.email, job.emailRenamedFrom, job.id, ...(Array.isArray(job.nurtureTags) ? job.nurtureTags : [])].some(value => String(value || "").toLowerCase().includes(search))) return false;
    if (tagFilter && !(Array.isArray(job.nurtureTags) && job.nurtureTags.some(t => String(t).toLowerCase() === tagFilter))) return false;
    const exported = Boolean(job.exported || job.exportedAt || (Array.isArray(job.nurtureTags) && job.nurtureTags.includes("已导出")));
    if (exportState === "unexported" && exported) return false;
    if (exportState === "exported" && !exported) return false;
    if (renamedFilter === "renamed" && !job.emailRenamedFrom) return false;
    if (renamedFilter === "unrenamed" && job.emailRenamedFrom) return false;
    if (health === "alive") {
      const alive = job.nurture
        ? (job.nurtureStatus || (job.sessionReady ? "alive" : "pending")) === "alive" && !isBlockedJob(job, details?.[job.id])
        : job.status === "completed" && !isBlockedJob(job, details?.[job.id]);
      if (!alive) return false;
    } else if (health === "dead") {
      const dead = isBlockedJob(job, details?.[job.id]) || (job.nurture ? (job.nurtureStatus === "expired" || job.status === "failed") : (job.status === "failed" || job.status === "reauth_required"));
      if (!dead) return false;
    }
    if (nurtureStatus) {
      const effectiveNurture = job.nurtureStatus || (job.sessionReady ? "alive" : "pending");
      if (effectiveNurture !== nurtureStatus) return false;
    }
    if (status === "blocked") {
      if (!isBlockedJob(job, details?.[job.id])) return false;
    } else if (status === "active") {
      if (inactive.has(job.status) || job.manualEmailWaiting) return false;
    } else if (status && job.status !== status) {
      return false;
    }
    return time(job) >= since;
  }).sort((a, b) => {
    if (sort === "created_desc") return createdTime(b) - createdTime(a) || time(b) - time(a);
    if (sort === "created_asc") return createdTime(a) - createdTime(b) || time(a) - time(b);
    return time(b) - time(a);
  });
}

export function Profile({ children }) {
  const [open, setOpen] = useState(false);
  const container = useRef(null);
  const trigger = useRef(null);
  useEffect(() => {
    if (!open) return;
    const outside = event => {
      if (!container.current?.contains(event.target)) setOpen(false);
    };
    const escape = event => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return <div ref={container} className="journal-profile">
    <span>管理控制台</span>
    {children && <button type="button" ref={trigger} className="profile-avatar" aria-label="管理员菜单"
      aria-expanded={open} onClick={() => setOpen(value => !value)}>A</button>}
    {open && <div className="profile-menu">{children}</div>}
  </div>;
}

export function Filter({ label, value, options, onChange }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const ref = useRef(null);
  const id = useId();
  const index = Math.max(0, options.findIndex(([key]) => key === value));

  useEffect(() => {
    if (!open) return;
    const outside = event => { if (!ref.current?.contains(event.target)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  function toggle() { setActive(index); setOpen(!open); }
  function select(i) { onChange(options[i][0]); setOpen(false); }
  function keydown(event) {
    if (["Escape", "Tab"].includes(event.key)) { setOpen(false); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(event.key)) return;
    event.preventDefault();
    if (!open) return toggle();
    if (event.key === "Enter" || event.key === " ") return select(active);
    if (event.key === "Home") setActive(0);
    else if (event.key === "End") setActive(options.length - 1);
    else setActive(Math.max(0, Math.min(options.length - 1, active + (event.key === "ArrowDown" ? 1 : -1))));
  }
  return <div className="journal-filter" ref={ref}>
    <button type="button" role="combobox" aria-label={label + "，" + options[index][1]} aria-expanded={open} aria-controls={id} aria-activedescendant={open ? id + active : undefined} onClick={toggle} onKeyDown={keydown}>{options[index][1]}<ChevronDown size={13} /></button>
    {open && <div role="listbox" id={id} aria-label={label}>{options.map(([key, text], i) => <div id={id+i} key={key} role="option" aria-selected={value === key} className={active === i ? "highlight" : ""} onMouseDown={e => e.preventDefault()} onClick={() => select(i)}>{text}{value === key && <Check size={14} />}</div>)}</div>}
  </div>;
}

const ranges = [["all", "全部时间"], ["week", "近 7 天"], ["today", "今天"]];
const statuses = [["", "全部状态"], ["completed", "已完成"], ["failed", "失败"], ["blocked", "已封禁 / 待清理"], ["queued", "排队中"], ["active", "进行中"], ["reauth_required", "待重新授权"], ["canceled", "已取消"]];
function SearchField({ name, label, value, onChange }) {
  const editing = useRef(false);
  function change(event) {
    const input = event.currentTarget;
    const native = event.nativeEvent;
    const typed = native.inputType && (native.inputType !== "insertReplacementText" || native.data != null);
    const manual = editing.current || native.isComposing || typed || input.value === "";
    editing.current = false;
    // Password managers can emit plain input/change events without a user edit.
    if (!manual) { input.value = value; return; }
    onChange(input.value);
  }
  return <form className="journal-search" role="search" aria-label={`${label}表单`} autoComplete="off" onSubmit={e => e.preventDefault()}>
    <Search size={15} />
    <input type="search" name={name} autoComplete="off" data-lpignore="true" data-1p-ignore="true"
      aria-label={label} placeholder={label} value={value} onChange={change}
      onKeyDown={event => { editing.current = (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) || ["Backspace", "Delete"].includes(event.key); }}
      onKeyUp={() => { editing.current = false; }} onBlur={() => { editing.current = false; }}
      onPaste={() => { editing.current = true; }} onCut={() => { editing.current = true; }}
      onDrop={() => { editing.current = true; }} onCompositionStart={() => { editing.current = true; }}
      onCompositionEnd={() => { editing.current = false; }} />
  </form>;
}
const categories = [["all", "全部"], ["pool", "号池账号"], ["local", "非号池账号"]];
export function CategoryTabs({ value, counts, onChange }) {
  const tabsRef = useRef([]);
  function onKeyDown(event, index) {
    let next = -1;
    if (event.key === "ArrowRight") next = (index + 1) % categories.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + categories.length) % categories.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = categories.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onChange(categories[next][0]);
    tabsRef.current[next]?.focus();
  }
  return <div className="account-category-tabs" role="tablist" aria-label="账号分类">
    {categories.map(([key, label], index) => (
      <button
        key={key}
        ref={el => { tabsRef.current[index] = el; }}
        type="button"
        role="tab"
        data-category={key}
        aria-selected={value === key}
        tabIndex={value === key ? 0 : -1}
        onClick={() => onChange(key)}
        onKeyDown={event => onKeyDown(event, index)}
      >
        <span>{label}</span>
        <span className="tab-count">{counts[key] ?? 0}</span>
      </button>
    ))}
  </div>;
}

export function BatchColorFilter({ groups, value, onChange, onSelectGroup }) {
  if (!groups.length) return null;
  const active = groups.find(group => group.key === value);
  return <div className="batch-color-filter" role="group" aria-label="最近颜色组筛选">
    <span className="batch-color-label">最近颜色组</span>
    <div className="batch-color-chips">
      <button type="button" className="batch-color-chip" aria-pressed={!value} onClick={() => onChange("")}>全部批次</button>
      {groups.map(group => {
        const timeLabel = group.latestAt ? journalTime(new Date(group.latestAt).toISOString()).slice(5) : `色组 ${group.color + 1}`;
        return <button
          key={group.key}
          type="button"
          className="batch-color-chip"
          data-batch-key={group.key}
          data-batch-color={group.color}
          aria-pressed={value === group.key}
          onClick={() => onChange(value === group.key ? "" : group.key)}
        >
          <span className={`batch-color-dot color-${group.color}`} aria-hidden="true" />
          <span>{timeLabel}</span>
          <span className="tab-count">{group.count}</span>
        </button>;
      })}
      {active && onSelectGroup && (
        <button type="button" className="batch-select-group" onClick={() => onSelectGroup(active)}>
          <Check size={13} aria-hidden="true" />
          全选该组（{active.count}）
        </button>
      )}
    </div>
  </div>;
}

const nurtureStatuses = [
  ["", "全部保活状态"],
  ["alive", "保活正常"],
  ["stopped", "已停止保活"],
  ["expired", "会话失效"],
  ["relogin", "自动重登中"],
  ["pending", "待登录"],
  ["error", "同步异常"],
];

const sortOptions = [
  ["operation_desc", "最近操作排序"],
  ["created_desc", "导入时间 · 最新"],
  ["created_asc", "导入时间 · 最早"],
];

export function NurtureTools({ query, nurtureStatus, sort = "operation_desc", onQueryChange, onNurtureStatusChange, onSortChange, view, setView }) {
  return <div className="journal-tools">
    <SearchField name="nurture-filter" label="搜索养号邮箱或任务编号" value={query} onChange={onQueryChange} />
    <Filter label="保活状态" value={nurtureStatus} options={nurtureStatuses} onChange={onNurtureStatusChange} />
    <Filter label="排序方式" value={sort || "operation_desc"} options={sortOptions} onChange={onSortChange} />
    <div className="journal-switch">{[["list", List, "列表视图"], ["cards", LayoutGrid, "卡片视图"]].map(([key, Icon, title]) => <button key={key} type="button" aria-label={title} title={title} aria-pressed={view === key} onClick={() => setView(key)}><Icon size={16} /></button>)}</div>
  </div>;
}

export function TaskTools({ query, range, status, sort = "operation_desc", change, view, setView }) {
  return <div className="journal-tools">
    <SearchField name="task-filter" label="搜索邮箱或任务编号" value={query} onChange={value => change("query", value)} />
    <Filter label="操作时间" value={range} options={ranges} onChange={v => change("range", v)} />
    <Filter label="任务状态" value={status} options={statuses} onChange={v => change("status", v)} />
    <Filter label="排序方式" value={sort || "operation_desc"} options={sortOptions} onChange={v => change("sort", v)} />
    <div className="journal-switch">{[["list", List, "列表视图"], ["cards", LayoutGrid, "卡片视图"]].map(([key, Icon, title]) => <button key={key} type="button" aria-label={title} title={title} aria-pressed={view === key} onClick={() => setView(key)}><Icon size={16} /></button>)}</div>
  </div>;
}

export function useRowMenu(open, setOpen) {
  const trigger = useRef(null), panel = useRef(null);
  useLayoutEffect(() => {
    if (!open) return;
    const el = panel.current, button = trigger.current;
    const place = () => {
      const box = button.getBoundingClientRect();
      if (box.bottom < 0 || box.top > window.innerHeight) return setOpen(false);
      const size = el.getBoundingClientRect();
      const below = innerHeight - box.bottom;
      const top = below < size.height + 8 && box.top > below ? box.top - size.height - 4 : box.bottom + 4;
      el.style.top = Math.max(6, Math.min(top, innerHeight - size.height - 6)) + "px";
      el.style.left = Math.max(6, Math.min(box.right - size.width, innerWidth - size.width - 6)) + "px";
    };
    const outside = e => { if (!el.contains(e.target) && !button.contains(e.target)) setOpen(false); };
    const escape = e => { if (e.key === "Escape") { setOpen(false); button.focus(); } };
    place();
    el.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, setOpen]);
  return { trigger, panel };
}

const timeFormat = new Intl.DateTimeFormat("sv-SE", { timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit" });
export function journalTime(value, fallback = "—") {
  const time = Date.parse(value);
  return Number.isFinite(time) ? timeFormat.format(time) : fallback;
}

export function PoolList({ pool, selected, setSelected, busy, remove, pickup, useEmail, error, notice, refresh }) {
  const [query, setQuery] = useState("");
  const [tierFilter, setTierFilter] = useState("all");
  const [opening, setOpening] = useState("");
  const [pickupError, setPickupError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const pending = useRef(null);
  useEffect(() => () => {
    pending.current?.controller.abort();
    pending.current?.popup?.close();
    pending.current = null;
  }, []);
  async function actOnEmail(email, action) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = { controller };
    setOpening(email);
    setPickupError("");
    setActionNotice("");
    try {
      if (action === "use") {
        await useEmail(email, controller.signal);
      } else {
        const url = new URL(await pickup(email, controller.signal));
        if (controller.signal.aborted) return;
        if (!["https:", "http:"].includes(url.protocol)) throw new Error("取件地址无效，请核对导入资料");
        await navigator.clipboard.writeText(url.href);
      }
      if (!controller.signal.aborted) setActionNotice(action === "use"
        ? `${email}：已标记使用，不再自动分配；仍可取件和复制取件地址。`
        : `${email}：取件地址已复制。`);
    } catch (failure) {
      if (!controller.signal.aborted) setPickupError(`${email}：${failure.message || "操作失败"}；请刷新核对状态，复制失败时可点击取件。`);
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setOpening("");
      }
    }
  }
  async function openMailbox(email) {
    if (pending.current) return;
    setPickupError("");
    setActionNotice("");
    const popup = window.open("about:blank", "_blank");
    if (!popup) {
      setPickupError(`${email}：新窗口被浏览器拦截，请允许本站弹窗后重试取件。`);
      return;
    }
    const controller = new AbortController();
    pending.current = { controller, popup };
    setOpening(email);
    try {
      popup.opener = null;
      popup.document.title = "正在打开取件页面…";
      const referrer = popup.document.createElement("meta");
      referrer.name = "referrer";
      referrer.content = "no-referrer";
      popup.document.head.append(referrer);
      const url = new URL(await pickup(email, controller.signal));
      if (controller.signal.aborted) return;
      if (!["https:", "http:"].includes(url.protocol)) throw new Error("取件地址无效，请核对导入资料");
      if (popup.closed) throw new Error("取件窗口已关闭，请再次点击取件");
      const link = popup.document.createElement("a");
      link.href = url.href;
      link.rel = "noreferrer";
      link.referrerPolicy = "no-referrer";
      popup.document.body.append(link);
      link.click();
      link.remove();
    } catch (failure) {
      popup.close();
      if (!controller.signal.aborted) {
        const message = failure.message || "取件失败，请稍后重试";
        setPickupError(message.startsWith(email + "：") ? message : `${email}：${message}。`);
      }
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setOpening("");
      }
    }
  }
  const allItems = pool.items || [];
  const longTotal = allItems.filter(item => (item.tier || "long") === "long").length;
  const tempTotal = allItems.filter(item => item.tier === "temp").length;
  const filtered = allItems.filter(item => {
    const itemTier = item.tier === "temp" ? "temp" : "long";
    if (tierFilter !== "all" && itemTier !== tierFilter) return false;
    return [item.email, item.reservedFor, item.usedFor].some(v => v?.toLowerCase().includes(query.toLowerCase().trim()));
  });
  const states = { available:"可用", reserved:"换绑中", used:"已使用", blocked:"已停用" };
  return <section className="pool-page" aria-label="邮箱池列表">
    <div className="pool-tier-filter" role="group" aria-label="邮箱分类筛选">
      <button type="button" className={`quick-state-chip${tierFilter === "all" ? " active" : ""}`} aria-pressed={tierFilter === "all"} onClick={() => setTierFilter("all")}><span>全部</span><span className="tab-count">{allItems.length}</span></button>
      <button type="button" className={`quick-state-chip${tierFilter === "temp" ? " active" : ""}`} aria-pressed={tierFilter === "temp"} onClick={() => setTierFilter("temp")}><span>临时邮箱</span><span className="tab-count">{tempTotal}</span></button>
      <button type="button" className={`quick-state-chip${tierFilter === "long" ? " active" : ""}`} aria-pressed={tierFilter === "long"} onClick={() => setTierFilter("long")}><span>长效邮箱</span><span className="tab-count">{longTotal}</span></button>
    </div>
    <div className="journal-tools"><SearchField name="pool-filter" label="搜索邮箱或换绑账号" value={query} onChange={setQuery} />
      <button className="secondary-button" type="button" onClick={refresh} disabled={busy}>刷新邮箱池</button>
      {!!selected.size && <button className="delete-button" type="button" disabled={busy} onClick={remove}>删除所选（{selected.size}）</button>}</div>
    {error && <p className="dialog-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {pickupError && <p className="dialog-error" role="alert">{pickupError}</p>}
    {actionNotice && <p role="status">{actionNotice}</p>}
    <table><thead><tr>{["选择","邮箱","状态","导入时间","使用时间","换绑账号"].map(t=><th key={t}>{t}</th>)}</tr></thead><tbody>{filtered.map(item => <tr key={item.email}>
      <td><label><input type="checkbox" aria-label={"选择邮箱 "+item.email} checked={selected.has(item.email)} disabled={busy || item.status==="reserved"} onChange={e=>{const next=new Set(selected); if(e.target.checked) next.add(item.email); else next.delete(item.email); setSelected(next);}} /></label></td>
      <td><div className="pool-email"><strong>{item.email}</strong><span className={`pool-tier-badge ${item.tier === "temp" ? "temp" : "long"}`}>{item.tier === "temp" ? "临时" : "长效"}</span><span className="pool-email-actions"><button type="button" className="pool-pickup" disabled={busy || !!opening || item.status !== "available"} aria-label={`使用 ${item.email}`} title="标记为已使用，不再自动分配" onClick={() => actOnEmail(item.email, "use")}>{item.manualUsed ? "已使用" : "使用"}</button><button type="button" className="pool-pickup" disabled={busy || !!opening} aria-label={`取件 ${item.email}`} onClick={() => openMailbox(item.email)}>{opening === item.email ? "打开中…" : "取件"}</button><button type="button" className="pool-pickup" disabled={busy || !!opening} aria-label={`复制取件地址 ${item.email}`} onClick={() => actOnEmail(item.email, "copy")}>复制取件地址</button></span></div><small>{item.provider==="assurivo" ? "assurivo" : "邮件 API"}{item.mailbox && " · "+item.mailbox}</small></td>
      <td data-label="状态"><span className={"pool-status "+item.status}>{states[item.status] || item.status}</span></td>
      <td data-label="导入时间">{journalTime(item.createdAt, "未记录")}</td><td data-label="使用时间">{journalTime(item.usedAt, item.status==="used"?"未记录":"—")}</td>
      <td data-label="换绑账号">{item.manualUsed ? "手动使用" : item.usedFor || item.reservedFor || "—"}</td></tr>)}</tbody></table>
    {!filtered.length && !error && <p className="journal-empty">{query ? "没有匹配的邮箱或换绑账号" : "暂无邮箱记录"}</p>}
  </section>;
}

export const cardStates = { available: "可用", assigned: "占用中", used: "已使用", scrapped: "已报废", review: "待核对" };

export async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {}
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  area.style.pointerEvents = "none";
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = typeof document.execCommand === "function" && document.execCommand("copy");
  } finally {
    area.remove();
  }
  if (!ok) throw new Error("clipboard unavailable");
}

export function downloadCdkText(cdks, prefix = "sms-cdk-pool") {
  const now = new Date();
  const pad = value => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const blob = new Blob([cdks.join("\n")], { type: "text/plain;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `${prefix}-${stamp}.txt`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export function SmsPoolList({ pool, busy, error, notice, refresh, onDelete }) {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("available");
  const [selected, setSelected] = useState([]);
  const [confirming, setConfirming] = useState(false);
  const [copiedId, setCopiedId] = useState("");
  const [bulkCopied, setBulkCopied] = useState(false);
  const [actionNotice, setActionNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const search = query.trim().toLowerCase();
  const filtered = (pool?.items || []).filter(item => (!status || item.status === status)
    && [item.cdk, item.tail, item.email].some(value => (value || "").toLowerCase().includes(search)));
  const filteredIds = new Set(filtered.map(item => item.id));
  const selectedIds = selected.filter(id => filteredIds.has(id));
  const selectedItems = filtered.filter(item => selectedIds.includes(item.id));
  const exportableCdks = selectedItems.map(item => item.cdk).filter(Boolean);
  const deletableSelectedIds = selectedItems.filter(item => item.status !== "assigned").map(item => item.id);
  const allSelected = filtered.length > 0 && selectedIds.length === filtered.length;

  useEffect(() => {
    setSelected(previous => previous.filter(id => (pool?.items || []).some(item => item.id === id)));
    setConfirming(false);
  }, [pool]);

  function toggleOne(id) {
    setConfirming(false);
    setActionError("");
    setSelected(previous => (previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]));
  }

  function toggleAll() {
    setConfirming(false);
    setActionError("");
    setSelected(allSelected ? [] : filtered.map(item => item.id));
  }

  async function copyCdk(item) {
    if (!item.cdk) return;
    setActionError("");
    try {
      await copyTextToClipboard(item.cdk);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId(current => (current === item.id ? "" : current)), 1500);
    } catch {
      setActionError("复制失败，请检查浏览器剪贴板权限或改用批量导出。");
    }
  }

  async function copySelected() {
    setActionError("");
    setActionNotice("");
    if (!exportableCdks.length) {
      setActionError("所选记录没有可复制的完整 CDK。");
      return;
    }
    try {
      await copyTextToClipboard(exportableCdks.join("\n"));
      setBulkCopied(true);
      setActionNotice(`已复制 ${exportableCdks.length} 张 CDK`);
      window.setTimeout(() => setBulkCopied(false), 1500);
    } catch {
      setActionError("批量复制失败，请检查浏览器剪贴板权限或改用批量导出。");
    }
  }

  function exportSelected() {
    setActionError("");
    setActionNotice("");
    if (!exportableCdks.length) {
      setActionError("所选记录没有可导出的完整 CDK。");
      return;
    }
    try {
      downloadCdkText(exportableCdks);
      setActionNotice(`已导出 ${exportableCdks.length} 张 CDK`);
    } catch {
      setActionError("批量导出失败，请重试。");
    }
  }

  async function confirmDelete() {
    if (!onDelete || !deletableSelectedIds.length || busy) return;
    setActionError("");
    setActionNotice("");
    const ok = await onDelete(deletableSelectedIds);
    if (ok) {
      setSelected([]);
      setConfirming(false);
    }
  }

  return <section className="pool-page sms-pool-page" aria-label="接码 CDK 池列表">
    <div className="journal-tools">
      <SearchField name="sms-pool-filter" label="搜索 CDK 或绑定账号" value={query} onChange={setQuery} />
      <Filter label="卡池状态" value={status} options={[["", "全部状态"], ...Object.entries(cardStates)]} onChange={setStatus} />
      <button className="secondary-button sms-pool-refresh" type="button" onClick={refresh} disabled={busy}>
        <RefreshCw size={14} className={busy ? "spin" : undefined} />刷新卡池
      </button>
      {selectedIds.length > 0 && (
        <div className="sms-pool-bulk-actions">
          <button className="secondary-button" type="button" onClick={() => void copySelected()} disabled={busy || !exportableCdks.length}>
            {bulkCopied ? <Check size={14} /> : <Copy size={14} />}批量复制 ({exportableCdks.length})
          </button>
          <button className="secondary-button" type="button" onClick={exportSelected} disabled={busy || !exportableCdks.length}>
            <Download size={14} />批量导出 ({exportableCdks.length})
          </button>
          {onDelete && deletableSelectedIds.length > 0 && (
            confirming ? (
              <>
                <button className="danger-button confirming" type="button" onClick={confirmDelete} disabled={busy}>
                  <Trash2 size={14} />确认删除 ({deletableSelectedIds.length})
                </button>
                <button className="secondary-button" type="button" onClick={() => setConfirming(false)} disabled={busy}>
                  取消
                </button>
              </>
            ) : (
              <button className="danger-button" type="button" onClick={() => setConfirming(true)} disabled={busy}>
                <Trash2 size={14} />批量删除 ({deletableSelectedIds.length})
              </button>
            )
          )}
        </div>
      )}
    </div>
    {error && <p className="dialog-error" role="alert">{error}</p>}
    {actionError && <p className="dialog-error" role="alert">{actionError}</p>}
    {notice && <p role="status">{notice}</p>}
    {actionNotice && <p role="status">{actionNotice}</p>}
    <table aria-label="接码 CDK 记录" aria-busy={busy}>
      <thead>
        <tr>
          <th className="pool-select-col">
            <input
              type="checkbox"
              aria-label="全选当前筛选的 CDK"
              checked={allSelected}
              disabled={!filtered.length || busy}
              onChange={toggleAll}
            />
          </th>
          {["卡密", "状态", "绑定账号", "更新时间"].map(title => <th key={title}>{title}</th>)}
        </tr>
      </thead>
      <tbody>
        {filtered.map(item => {
          const checked = selectedIds.includes(item.id);
          return <tr key={item.id}>
            <td className="pool-select-col" data-label="选择">
              <input
                type="checkbox"
                aria-label={`选择 CDK ${item.cdk || item.tail || item.id}`}
                checked={checked}
                disabled={busy}
                onChange={() => toggleOne(item.id)}
              />
            </td>
            <td data-label="卡密">
              <div className="sms-cdk-cell">
                <code className="sms-cdk-code">{item.cdk || `••••${item.tail || "—"}`}</code>
                {item.cdk && (
                  <button type="button" className="copy-account" aria-label={`复制 CDK ${item.cdk}`} onClick={() => void copyCdk(item)}>
                    {copiedId === item.id ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                )}
              </div>
            </td>
            <td data-label="状态"><span className={`pool-status ${item.status}`}>{cardStates[item.status] || "待核对"}</span></td>
            <td data-label="绑定账号">{item.email || "—"}</td>
            <td data-label="更新时间">{journalTime(item.updatedAt, "未记录")}</td>
          </tr>;
        })}
      </tbody>
    </table>
    {!filtered.length && !error && <p className="journal-empty" role="status">
      {!pool ? "正在读取卡池…" : search || status ? "没有符合筛选条件的 CDK" : "暂无接码 CDK 记录"}
    </p>}
  </section>;
}
