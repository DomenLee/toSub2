import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Dialog from "./Dialog.jsx";
import { accountIsOnline, accountNeedsReauth, accountState, configuredQuota } from "./account-state.js";
import { createRoot } from "react-dom/client";
import {
  Ban,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Filter,
  Gift,
  Globe2,
  KeyRound,
  ListPlus,
  LoaderCircle,
  LogIn,
  Mail,
  MailCheck,
  Menu,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  ShieldCheck,
  Smartphone,
  PhoneIncoming,
  Trash2,
  X,
} from "lucide-react";
import { pages, Profile, TaskBody, TaskTools, NurtureTools, CategoryTabs, BatchColorFilter, PoolList, SmsPoolList, cardStates, copyTextToClipboard, downloadCdkText, useRowMenu, journalTime, journalRows, isBlockedJob, accountCategory, recentBatchGroups } from "./Journal.jsx";
import GiftCardPage from "./GiftCard.jsx";
import "./styles.css";
import "./journal.css";

const POLL_INTERVAL_MS = 1000;
const POLL_INTERVAL_IDLE_MS = 2400;
const LUBAN_API_KEY_STORAGE_KEY = "chatgpt-onboarding.luban-api-key";
const LUBAN_SERVICE_ID_STORAGE_KEY = "chatgpt-onboarding.luban-service-id";
const SMS_PROVIDER_SETTINGS_KEY = "chatgpt-onboarding.sms-provider-settings-v1";
const MAIL_REQUEST_SETTINGS_KEY = "chatgpt-onboarding.mail-request-settings-v1";
const SUB2API_UPLOAD_SETTINGS_KEY = "chatgpt-onboarding.sub2api-upload-settings-v1";
const ACCOUNT_PROXY_STORAGE_KEY = "chatgpt-onboarding.account-proxy-v1";
const SMS_PROVIDER_EXTERNAL_LINKS = {
  luban: {
    href: "https://lubansms.com/",
    label: "点击获取 API 密钥",
  },
  smsbower: {
    href: "https://smsbower.app/cabinet/profile",
    label: "点击获取 API 密钥",
  },
};
const REGION_NAMES = typeof Intl.DisplayNames === "function"
  ? new Intl.DisplayNames(["zh-CN"], { type: "region" })
  : null;
const AUTO_PROXY_REGIONS = [
  { value: "JP", label: "日本（JP）", shortLabel: "日本" },
  { value: "US", label: "美国（US）", shortLabel: "美国" },
];
const NURTURE_PRESET_TAGS = ["pix", "upi", "gp", "已接码", "未接码", "Plus", "Free", "高活跃"];

function parseAccountUpdatePaste(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const parsed = {};
  const isMail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  const isUrl = (value) => /^https?:\/\/\S+$/i.test(value);
  const isTotp = (value) => {
    const compact = value.toUpperCase().replace(/[\s=]/g, "");
    return /^[A-Z2-7]{16,128}$/.test(compact);
  };

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.includes("----")) {
      const parts = line.split("----").map((part) => part.trim());
      if (parts[0] && isMail(parts[0]) && !parsed.email) parsed.email = parts[0];
      const rest = parts.slice(1);
      for (const part of rest) {
        if (!part) continue;
        if (isUrl(part) && parsed.mailApiUrl === undefined) {
          parsed.mailApiUrl = part;
        } else if (isTotp(part) && parsed.totpSecret === undefined && parsed.password !== undefined) {
          parsed.totpSecret = part.toUpperCase().replace(/[\s=]/g, "");
        } else if (parsed.password === undefined) {
          parsed.password = part;
        } else if (isTotp(part) && parsed.totpSecret === undefined) {
          parsed.totpSecret = part.toUpperCase().replace(/[\s=]/g, "");
        }
      }
      continue;
    }
    const labelMatch = /^(?:账号邮箱|账号|邮箱|email|account)\s*[:：]\s*(.+)$/i.exec(line);
    if (labelMatch) {
      const candidate = labelMatch[1].trim();
      if (isMail(candidate)) parsed.email = candidate;
      continue;
    }
    const pwdMatch = /^(?:登录密码|密码|password|pwd)\s*[:：]\s*(.+)$/i.exec(line);
    if (pwdMatch) {
      parsed.password = pwdMatch[1].trim();
      continue;
    }
    const totpMatch = /^(?:2fa\s*密钥|2fa密钥|2fa|totp\s*密钥|totp|密钥)\s*[:：]\s*(.+)$/i.exec(line);
    if (totpMatch) {
      const candidate = totpMatch[1].trim();
      if (candidate) parsed.totpSecret = candidate.toUpperCase().replace(/[\s=]/g, "");
      continue;
    }
    const urlMatch = /^(?:接码地址|取码地址|收码地址|接码|取码|mail\s*url|mailApiUrl)\s*[:：]\s*(.+)$/i.exec(line);
    if (urlMatch) {
      const candidate = urlMatch[1].trim();
      if (isUrl(candidate)) parsed.mailApiUrl = candidate;
      continue;
    }
  }
  return Object.keys(parsed).length ? parsed : null;
}

function syncMailApiUrlEmail(mailApiUrl, previousEmail, nextEmail) {
  const rawUrl = String(mailApiUrl || "").trim();
  const prev = String(previousEmail || "").trim();
  const next = String(nextEmail || "").trim();
  if (!rawUrl || !prev || !next || prev.toLowerCase() === next.toLowerCase()) return mailApiUrl;
  if (!/^https?:\/\/\S+$/i.test(rawUrl) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(prev) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next)) {
    return mailApiUrl;
  }
  const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rawPattern = new RegExp(escapeRegex(prev), "gi");
  if (rawPattern.test(rawUrl)) return rawUrl.replace(rawPattern, next);
  const encodedPrev = encodeURIComponent(prev);
  const encodedPattern = new RegExp(escapeRegex(encodedPrev), "gi");
  if (encodedPattern.test(rawUrl)) return rawUrl.replace(encodedPattern, encodeURIComponent(next));
  return mailApiUrl;
}

function normalizeAutoProxyRegionOption(value) {
  const code = String(value || "").trim().toUpperCase();
  return AUTO_PROXY_REGIONS.some((item) => item.value === code) ? code : "JP";
}

function autoProxyRegionLabel(value) {
  const code = normalizeAutoProxyRegionOption(value);
  return AUTO_PROXY_REGIONS.find((item) => item.value === code)?.shortLabel || code;
}

function formatProxyCountry(code) {
  const normalized = String(code || "").trim().toUpperCase();
  if (!normalized) return "";
  if (REGION_NAMES && /^[A-Z]{2}$/.test(normalized)) {
    try {
      const label = REGION_NAMES.of(normalized);
      if (label && label.toUpperCase() !== normalized) return `${label} (${normalized})`;
    } catch {
      // Fall back to raw ISO country code.
    }
  }
  return normalized;
}

function PoolOptions({ token, value, onChange, busy, legend = "号池设置 · 仅用于本批新建账号" }) {
  const [groups, setGroups] = useState(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setGroups(null);
    apiFetch(token, "/api/auto-sync/groups", { signal }).then(data => {
      if (signal.aborted) return;
      if (!Array.isArray(data.items)) throw new Error("分组数据格式异常");
      setGroups(data.items);
    }).catch(err => {
      if (!signal.aborted) setError(`号池分组读取失败：${err.message}。请刷新分组后重试。`);
    });
    return () => controller.abort();
  }, [token, revision]);

  const custom = value.poolGroupIds !== undefined;
  const selected = value.poolGroupIds ?? groups?.filter(group => group.defaultSelected).map(group => group.id) ?? [];
  const missing = groups && selected.filter(id => !groups.some(group => group.id === id));
  function toggle(id, checked) {
    const poolGroupIds = checked ? [...selected, id] : selected.filter(item => item !== id);
    onChange({ ...value, poolGroupIds });
  }

  return (
    <fieldset className="pool-options" disabled={busy}>
      <legend>{legend}</legend>
      <div className="pool-group-header">
        <strong>{custom ? "自选分组" : "默认分组"}{groups && ` · 已选 ${selected.length} 个`}</strong>
        {custom && <button type="button" onClick={() => onChange({ ...value, poolGroupIds: undefined })}>恢复默认</button>}
        <button type="button" disabled={!groups && !error} onClick={() => setRevision(current => current + 1)}>刷新分组</button>
      </div>
      <small>默认在入池时选择倍率 ≥ 1.8 的分组及所有专属分组。手动勾选后只加入所选分组。</small>
      {error ? <div role="alert" className="dialog-error">{error}</div> : !groups ? <small role="status">正在读取号池分组…</small> : (
        <div className="pool-groups">
          {groups.map(group => (
            <label key={group.id}>
              <input type="checkbox" checked={selected.includes(group.id)} onChange={event => toggle(group.id, event.target.checked)} />
              <span>{group.name} #{group.id} · {group.rate}×{group.exclusive && " · 专属"}</span>
            </label>
          ))}
        </div>
      )}
      {missing?.length > 0 && <div role="alert" className="dialog-error">分组 #{missing.join("、#")} 已不可用，请恢复默认后重新选择。</div>}
      {groups && !selected.length && <div role="alert" className="dialog-error">{groups.length ? "请至少选择一个分组，或在 Sub2API 配置默认分组后刷新。" : "暂无可用的 OpenAI 实体分组，请在 Sub2API 启用后刷新。"}</div>}
      <label className="pool-priority">
        <input type="checkbox" checked={value.forcePriority === true} onChange={event => onChange({ ...value, forcePriority: event.target.checked })} />
        <strong>开启强制优先</strong>
      </label>
      <small>优先使用本批新账号，不可用或并发已满时回退到组内其他账号。已有任务和账号保持原设置。</small>
    </fieldset>
  );
}

function App() {
  const giftMatch = typeof window !== "undefined"
    ? window.location.pathname.match(/^\/gift\/([A-Za-z0-9_-]{32,64})$/)
    : null;
  if (giftMatch) {
    return <GiftCardPage token={giftMatch[1]} />;
  }
  return <ConsoleApp />;
}

const VALID_CONSOLE_SCREENS = new Set(["tasks", "nurture", "halfprice", "pool", "smsPool", "overview", "usage"]);

function readScreenFromHash() {
  if (typeof window === "undefined") return "tasks";
  const hash = window.location.hash.replace(/^#\/?/, "").trim();
  return VALID_CONSOLE_SCREENS.has(hash) ? hash : "tasks";
}

function ConsoleApp() {
  const [screen, setScreenState] = useState(readScreenFromHash);
  const setScreen = useCallback((next) => {
    const resolved = VALID_CONSOLE_SCREENS.has(next) ? next : "tasks";
    setScreenState(resolved);
    if (typeof window !== "undefined") {
      const targetHash = resolved === "tasks" ? "" : `#${resolved}`;
      if (window.location.hash !== targetHash) {
        const nextUrl = `${window.location.pathname}${window.location.search}${targetHash}`;
        try {
          window.history.replaceState(null, "", nextUrl);
        } catch {
          window.location.hash = targetHash;
        }
      }
    }
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onHashChange = () => setScreenState(readScreenFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [showAllIssues, setShowAllIssues] = useState(false);
  const syncSection = useRef(null);
  const [filters, setFilters] = useState({ query: "", range: "all", status: "", category: "all", batchKey: "", sort: "operation_desc" });
  const [preferredView, setPreferredView] = useState(null);
  const [compact, setCompact] = useState(() => window.matchMedia?.("(max-width:760px)").matches || false);
  useEffect(() => {
    const media = window.matchMedia?.("(max-width:760px)");
    const update = () => setCompact(media.matches);
    media?.addEventListener("change", update);
    return () => media?.removeEventListener("change", update);
  }, []);
  const view = preferredView || (compact ? "cards" : "list");
  function changeFilter(key, value) {
    setFilters(current => ({
      ...current,
      [key]: value,
      ...(key === "category" && value === "pool" ? { batchKey: "" } : {}),
    }));
    setSelectedJobIds(new Set());
    setPage(1);
  }
  const [token, setToken] = useState("");
  const [features, setFeatures] = useState({});
  const [allRows, setJobs] = useState([]);
  const [linkedAccountDetails, setLinkedAccountDetails] = useState({});
  const [linkedAccountLoading, setLinkedAccountLoading] = useState(false);
  const [linkedAccountError, setLinkedAccountError] = useState("");
  const [linkedAccountUpdatedAt, setLinkedAccountUpdatedAt] = useState(null);
  const [linkedAccountRevision, setLinkedAccountRevision] = useState(0);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState("");
  const [batchSkipPool, setBatchSkipPool] = useState(false);
  const [batchSessionOnly, setBatchSessionOnly] = useState(false);
  const [batchNurture, setBatchNurture] = useState(false);
  const [batchHalfPrice, setBatchHalfPrice] = useState(false);
  const [batchHalfPriceCheckOnly, setBatchHalfPriceCheckOnly] = useState(true);
  const [batchAutoChangeEmail, setBatchAutoChangeEmail] = useState(true);
  const [batchAutoChangeEmailTier, setBatchAutoChangeEmailTier] = useState("temp");
  const [batchClearOtherSessions, setBatchClearOtherSessions] = useState(true);
  const [batchNurtureAuthorize, setBatchNurtureAuthorize] = useState(false);
  const [batchNurtureTags, setBatchNurtureTags] = useState([]);
  const [batchCustomTag, setBatchCustomTag] = useState("");
  const [batchPool, setBatchPool] = useState({});
  const showPool = features.poolOptions && !batchSkipPool && !batchSessionOnly && !batchNurture;
  const emptyGroups = showPool && batchPool.poolGroupIds?.length === 0;
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState("");
  const [enablePoolJobs, setEnablePoolJobs] = useState(null);
  const [quotaModal, setQuotaModal] = useState(null);
  const [enablePoolOptions, setEnablePoolOptions] = useState({});
  const [enablePoolBusy, setEnablePoolBusy] = useState(false);
  const [enablePoolError, setEnablePoolError] = useState("");
  const [enablePoolSkippedCount, setEnablePoolSkippedCount] = useState(0);
  const enablePoolEmptyGroups = Boolean(features.poolOptions) && enablePoolOptions.poolGroupIds?.length === 0;
  const batchAlert = useRef(null);
  useEffect(() => {
    if (batchError) batchAlert.current?.scrollIntoView?.({ block: "center" });
  }, [batchError]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [filterError, setFilterError] = useState("");
  const [emailFilter, setEmailFilter] = useState([]);
  const [error, setError] = useState("");
  const [expandedJobId, setExpandedJobId] = useState(null);
  const [selectedJobIds, setSelectedJobIds] = useState(() => new Set());
  const [bulkActionsOpen, setBulkActionsOpen] = useState(false);
  const [jobSelectionIndex, setJobSelectionIndex] = useState([]);
  const [hasJobSnapshot, setHasJobSnapshot] = useState(false);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [screenLoading, setScreenLoading] = useState(false);
  const screenSnapshotCache = useRef(new Map());
  const screenStateRef = useRef({});
  const prefetchTimerRef = useRef(null);
  const lastRenderedScreenRef = useRef("");
  const [debouncedQuery, setDebouncedQuery] = useState(filters.query);
  const [jobReadError, setJobReadError] = useState("");
  const [batchAction, setBatchAction] = useState("");
  const [batchChangeEmailOpen, setBatchChangeEmailOpen] = useState(false);
  const [batchChangeEmailTier, setBatchChangeEmailTier] = useState("temp");
  const [batchChangeEmailSkipRenamed, setBatchChangeEmailSkipRenamed] = useState(true);
  const [batchChangeEmailError, setBatchChangeEmailError] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [serverFiltered, setServerFiltered] = useState(false);
  const [serverTotalPages, setServerTotalPages] = useState(1);
  const [serverCategories, setServerCategories] = useState(null);
  const [serverNurtureStats, setServerNurtureStats] = useState({ total: 0, alive: 0, expired: 0, relogin: 0, pending: 0, error: 0 });
  const [serverNurtureTags, setServerNurtureTags] = useState([]);
  const [serverQuickCounts, setServerQuickCounts] = useState(null);
  const [nurtureStatusFilter, setNurtureStatusFilter] = useState("");
  const [nurtureTagFilter, setNurtureTagFilter] = useState("");
  const [exportStateFilter, setExportStateFilter] = useState("");
  const [healthFilter, setHealthFilter] = useState("");
  const [promoFilter, setPromoFilter] = useState("");
  const [usedFilter, setUsedFilter] = useState("");
  const [renamedFilter, setRenamedFilter] = useState("");
  const [shareBanner, setShareBanner] = useState(null);
  const [serverBatchGroups, setServerBatchGroups] = useState(null);
  const [serverBlocked, setServerBlocked] = useState(null);
  const [overviewIssueJobs, setOverviewIssueJobs] = useState([]);
  const isNurtureScreen = screen === "nurture" || screen === "halfprice";
  const activeQueryCategory = screen === "halfprice" ? "halfprice" : screen === "nurture" ? "nurture" : filters.category;
  const filteredRows = useMemo(
    () => (serverFiltered
      ? allRows
      : journalRows(allRows, { ...filters, category: activeQueryCategory, nurtureStatus: isNurtureScreen ? nurtureStatusFilter : "", tag: isNurtureScreen ? nurtureTagFilter : "", exportState: exportStateFilter, health: healthFilter, renamedFilter }, linkedAccountDetails)),
    [serverFiltered, allRows, filters, activeQueryCategory, isNurtureScreen, nurtureStatusFilter, nurtureTagFilter, exportStateFilter, healthFilter, renamedFilter, linkedAccountDetails],
  );
  const totalPages = serverFiltered
    ? Math.max(1, serverTotalPages)
    : Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const jobs = useMemo(
    () => (serverFiltered ? allRows : filteredRows.slice((currentPage - 1) * pageSize, currentPage * pageSize)),
    [serverFiltered, allRows, filteredRows, currentPage, pageSize],
  );
  const visibleIds = useRef(new Set());
  useEffect(() => { visibleIds.current = new Set(jobs.map(job => job.id)); }, [jobs]);
  const [stats, setStats] = useState({ active: 0, queued: 0, completed: 0 });
  const [smsSettings, setSmsSettings] = useState(readSmsProviderSettings);
  const [smsSettingsOpen, setSmsSettingsOpen] = useState(false);
  const [smsSettingsDraft, setSmsSettingsDraft] = useState(readSmsProviderSettings);
  const [smsSettingsError, setSmsSettingsError] = useState("");
  const [smsNumberOptions, setSmsNumberOptions] = useState([]);
  const [smsOptionsLoading, setSmsOptionsLoading] = useState(false);
  const [mailRequestSettings, setMailRequestSettings] = useState(readMailRequestSettings);
  const [mailRequestSettingsDraft, setMailRequestSettingsDraft] = useState(readMailRequestSettings);
  const [mailRequestSettingsOpen, setMailRequestSettingsOpen] = useState(false);
  const [mailRequestSettingsError, setMailRequestSettingsError] = useState("");
  const [mailRequestSettingsSaving, setMailRequestSettingsSaving] = useState(false);
  const [sub2apiSettings, setSub2apiSettings] = useState(readSub2ApiSettings);
  const [sub2apiSettingsDraft, setSub2apiSettingsDraft] = useState(readSub2ApiSettings);
  const [sub2apiGroups, setSub2apiGroups] = useState([]);
  const [sub2apiProxies, setSub2apiProxies] = useState([]);
  const [sub2apiSettingsOpen, setSub2apiSettingsOpen] = useState(false);
  const [sub2apiSettingsError, setSub2apiSettingsError] = useState("");
  const [sub2apiGroupsLoading, setSub2apiGroupsLoading] = useState(false);
  const [sub2apiSettingsSaving, setSub2apiSettingsSaving] = useState(false);
  const [sub2apiMonitorChecking, setSub2apiMonitorChecking] = useState(false);
  const [sub2apiMonitorStatus, setSub2apiMonitorStatus] = useState({
    configured: false,
    enabled: false,
    running: false,
    lastCheckAt: null,
    nextCheckAt: null,
    lastError: null,
    lastResult: null,
    intervalMinutes: 5,
  });
  const [uploadNotice, setUploadNotice] = useState("");
  const [toolbarFeedback, setToolbarFeedback] = useState("");
  const toolbarFeedbackTimer = useRef(null);
  function showToolbarFeedback(message) {
    setToolbarFeedback(message);
    if (toolbarFeedbackTimer.current) window.clearTimeout(toolbarFeedbackTimer.current);
    toolbarFeedbackTimer.current = window.setTimeout(() => setToolbarFeedback(""), 2600);
  }
  const [emailPool, setEmailPool] = useState({ available: null, reserved: 0, used: 0, blocked: 0, items: [] });
  const [emailPoolOpen, setEmailPoolOpen] = useState(false);
  const [emailPoolText, setEmailPoolText] = useState("");
  const [emailPoolProvider, setEmailPoolProvider] = useState("url");
  const [emailPoolTier, setEmailPoolTier] = useState("temp");
  const [emailPoolBusy, setEmailPoolBusy] = useState(false);
  const poolRead = useRef(null);
  const [emailPoolError, setEmailPoolError] = useState("");
  const [emailPoolNotice, setEmailPoolNotice] = useState("");
  const [emailPoolSelected, setEmailPoolSelected] = useState(() => new Set());
  const [accountProxyUrl, setAccountProxyUrl] = useState(() => readLocalTextSetting(ACCOUNT_PROXY_STORAGE_KEY));
  const [autoProxy, setAutoProxy] = useState({
    enabled: false,
    configured: false,
    provider: "711proxy",
    protocol: "http",
    host: "",
    port: 20000,
    username: "",
    hasPassword: false,
    region: "JP",
    updatedAt: null,
    error: null,
  });
  const [autoProxyOpen, setAutoProxyOpen] = useState(false);
  const [autoProxyBusy, setAutoProxyBusy] = useState(false);
  const [autoProxyError, setAutoProxyError] = useState("");
  const [autoProxyPaste, setAutoProxyPaste] = useState("");
  const [autoProxyPasteNotice, setAutoProxyPasteNotice] = useState("");
  const [autoProxyConfirmClear, setAutoProxyConfirmClear] = useState(false);
  const [autoProxyDraft, setAutoProxyDraft] = useState({
    enabled: true,
    protocol: "http",
    host: "",
    port: "20000",
    username: "",
    password: "",
    region: "JP",
  });

  useEffect(() => writeLocalJson(SMS_PROVIDER_SETTINGS_KEY, smsSettings), [smsSettings]);
  useEffect(() => writeLocalJson(MAIL_REQUEST_SETTINGS_KEY, mailRequestSettings), [mailRequestSettings]);
  useEffect(() => writeLocalJson(SUB2API_UPLOAD_SETTINGS_KEY, sub2apiSettings), [sub2apiSettings]);
  useEffect(() => writeLocalTextSetting(ACCOUNT_PROXY_STORAGE_KEY, accountProxyUrl.trim()), [accountProxyUrl]);

  useEffect(() => {
    let stopped = false;
    fetch("/api/bootstrap")
      .then(readResponse)
      .then((data) => {
        if (!stopped) {
          setToken(data.token);
          setFeatures(data.features || {});
        }
      })
      .catch((requestError) => setError(requestError.message));
    return () => {
      stopped = true;
    };
  }, []);

  async function pickupPool(email, signal) {
    const response = await fetch("/api/email-pool/pickup", {
      method: "POST",
      headers: { "content-type": "application/json", "x-console-token": token },
      body: JSON.stringify({ email }),
      signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "取件地址生成失败，请刷新邮箱池后重试");
    return result.url;
  }

  async function usePoolEmail(email, signal) {
    poolRead.current?.abort();
    const data = await apiFetch(token, "/api/email-pool/use", {
      method: "POST",
      body: JSON.stringify({ email }),
      signal,
    });
    if (!signal.aborted) setEmailPool(data);
  }

  async function removePool() {
    poolRead.current?.abort();
    setEmailPoolBusy(true);
    setEmailPoolError("");
    try {
      const data = await apiFetch(token, "/api/email-pool/delete", {
        method: "POST",
        body: JSON.stringify({ emails: [...emailPoolSelected] }),
      });
      setEmailPool(data);
      setEmailPoolSelected(new Set());
      setEmailPoolNotice(`已删除 ${data.deleted || 0} 个邮箱`);
    } catch (requestError) {
      setEmailPoolError(`删除所选邮箱（${[...emailPoolSelected].join("、")}）失败：${requestError.message}。请刷新邮箱池后重试。`);
    } finally {
      setEmailPoolBusy(false);
    }
  }

  const refreshEmailPool = useCallback(async () => {
    poolRead.current?.abort();
    const controller = new AbortController();
    poolRead.current = controller;
    try {
      const data = await apiFetch(token, "/api/email-pool", { signal: controller.signal });
      if (!controller.signal.aborted) {
        setEmailPool(data);
        setEmailPoolError("");
      }
    } catch (failure) {
      if (!controller.signal.aborted) setEmailPoolError(`邮箱池读取失败：${failure.message}。请点击刷新邮箱池重试。`);
    }
  }, [token]);

  useEffect(() => {
    if (!token || !features.emailChange) return;
    if (screen !== "pool" && !batchOpen && !batchChangeEmailOpen) return;
    refreshEmailPool();
    return () => poolRead.current?.abort();
  }, [token, features.emailChange, screen, batchOpen, batchChangeEmailOpen, refreshEmailPool]);

  const refreshAutoProxy = useCallback(async () => {
    if (!token || !features.autoProxy) return;
    try {
      const data = await apiFetch(token, "/api/auto-proxy");
      setAutoProxy(data);
    } catch (requestError) {
      setAutoProxy((current) => ({ ...current, error: requestError.message }));
    }
  }, [token, features.autoProxy]);

  useEffect(() => {
    if (!token || !features.autoProxy) return;
    void refreshAutoProxy();
  }, [token, features.autoProxy, refreshAutoProxy]);

  useEffect(() => {
    if (!autoProxyOpen) return undefined;
    const onKeyDown = (event) => {
      if (event.key === "Escape" && !autoProxyBusy) setAutoProxyOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [autoProxyOpen, autoProxyBusy]);

  function openAutoProxySettings() {
    setAutoProxyError("");
    setAutoProxyPaste("");
    setAutoProxyPasteNotice("");
    setAutoProxyConfirmClear(false);
    setAutoProxyDraft({
      enabled: autoProxy.configured ? Boolean(autoProxy.enabled) : true,
      protocol: autoProxy.protocol || "http",
      host: autoProxy.host || "",
      port: String(autoProxy.port || 20000),
      username: autoProxy.username || "",
      password: "",
      region: normalizeAutoProxyRegionOption(autoProxy.configured ? autoProxy.region : "JP"),
    });
    setAutoProxyOpen(true);
  }

  function apply711ProxyPaste() {
    const raw = autoProxyPaste.trim();
    if (!raw) return;
    setAutoProxyError("");
    try {
      let protocol = autoProxyDraft.protocol || "http";
      let host = "";
      let port = "20000";
      let rawUser = "";
      let password = "";
      if (/^(?:https?|socks5h?):\/\//i.test(raw)) {
        const parsed = new URL(raw);
        protocol = parsed.protocol.replace(/:$/, "").toLowerCase();
        host = parsed.hostname;
        port = parsed.port || "20000";
        rawUser = decodeURIComponent(parsed.username || "");
        password = decodeURIComponent(parsed.password || "");
      } else {
        const parts = raw.split(":");
        if (parts.length < 4) throw new Error("格式应为 host:port:username:password 或 http://username:password@host:port");
        host = parts[0].trim();
        port = parts[1].trim() || "20000";
        rawUser = parts[2].trim();
        password = parts.slice(3).join(":").trim();
      }
      const regionMatch = /(?:^|-)region-([A-Za-z]{2})(?=-|$)/i.exec(rawUser);
      const cleanUser = rawUser
        .replace(/-region-[A-Za-z]{2}(?=-|$)/gi, "")
        .replace(/-st-[^-]+(?=-|$)/gi, "")
        .replace(/-city-[^-]+(?=-|$)/gi, "")
        .replace(/-session-[A-Za-z0-9]+(?=-|$)/gi, "")
        .replace(/-sessTime-\d+(?=-|$)/gi, "")
        .replace(/-+$/g, "")
        .trim();
      const parsedRegion = regionMatch && AUTO_PROXY_REGIONS.some((item) => item.value === regionMatch[1].toUpperCase())
        ? regionMatch[1].toUpperCase()
        : null;
      setAutoProxyDraft((current) => ({
        ...current,
        protocol: ["http", "https", "socks5", "socks5h"].includes(protocol) ? protocol : "http",
        host,
        port,
        username: cleanUser,
        password,
        region: parsedRegion || normalizeAutoProxyRegionOption(current.region),
      }));
      setAutoProxyPaste("");
      setAutoProxyPasteNotice(
        parsedRegion
          ? `已解析主机、端口、子账户及地区（${autoProxyRegionLabel(parsedRegion)}），点击保存生效`
          : "已解析主机、端口与子账户信息，请确认代理地区后保存",
      );
    } catch (parseError) {
      setAutoProxyPasteNotice("");
      setAutoProxyError(parseError.message || "代理字符串解析失败");
    }
  }

  async function saveAutoProxySettings(event) {
    event.preventDefault();
    setAutoProxyBusy(true);
    setAutoProxyError("");
    try {
      const data = await apiFetch(token, "/api/auto-proxy", {
        method: "POST",
        body: JSON.stringify({
          enabled: Boolean(autoProxyDraft.enabled),
          protocol: autoProxyDraft.protocol,
          host: autoProxyDraft.host.trim(),
          port: autoProxyDraft.port.trim(),
          username: autoProxyDraft.username.trim(),
          password: autoProxyDraft.password,
          region: normalizeAutoProxyRegionOption(autoProxyDraft.region),
        }),
      });
      setAutoProxy(data);
      setAutoProxyOpen(false);
    } catch (requestError) {
      setAutoProxyError(requestError.message);
    } finally {
      setAutoProxyBusy(false);
    }
  }

  async function clearAutoProxySettings() {
    setAutoProxyBusy(true);
    setAutoProxyError("");
    try {
      const data = await apiFetch(token, "/api/auto-proxy/clear", { method: "POST" });
      setAutoProxy(data);
      setAutoProxyOpen(false);
    } catch (requestError) {
      setAutoProxyError(requestError.message);
    } finally {
      setAutoProxyBusy(false);
    }
  }

  useEffect(() => {
    if (!token) return;
    void apiFetch(token, "/api/mail-request-config", {
      method: "POST",
      body: JSON.stringify({ config: buildMailRequestConfig(mailRequestSettings) }),
    }).catch((requestError) => setError(requestError.message));
  }, [token]);

  useEffect(() => {
    if (!filters.query.trim()) {
      setDebouncedQuery("");
      return undefined;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(filters.query), 200);
    return () => window.clearTimeout(timer);
  }, [filters.query]);

  const prefetchScreen = useCallback((targetScreen) => {
    if (!token || !targetScreen || targetScreen === screen || targetScreen === "pool" || targetScreen === "smsPool") return;
    if (prefetchTimerRef.current) window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = window.setTimeout(() => {
      const saved = screenStateRef.current[targetScreen] || {};
      const targetPage = saved.page || 1;
      const targetCategory = targetScreen === "halfprice" ? "halfprice" : targetScreen === "nurture" ? "nurture" : (saved.category || "all");
      const params = new URLSearchParams();
      params.set("page", String(targetPage));
      if (saved.query && saved.query.trim()) params.set("query", saved.query.trim());
      if (saved.exportStateFilter) params.set("exportState", saved.exportStateFilter);
      if (saved.healthFilter) params.set("health", saved.healthFilter);
      if (targetCategory && targetCategory !== "all") params.set("category", targetCategory);
      if (saved.batchKey) params.set("batchKey", saved.batchKey);
      if (filters.sort && filters.sort !== "operation_desc") params.set("sort", filters.sort);
      const cacheKey = `${targetScreen}::${params.toString()}::`;
      const existing = screenSnapshotCache.current.get(cacheKey);
      if (existing && Date.now() - existing.savedAt < 15_000) return;
      void apiFetchWithEtag(token, `/api/jobs?${params.toString()}`, {}).then((result) => {
        if (!result || result.notModified || !result.data) return;
        const data = result.data;
        if (screenSnapshotCache.current.size >= 24) {
          const oldestKey = screenSnapshotCache.current.keys().next().value;
          if (oldestKey !== undefined) screenSnapshotCache.current.delete(oldestKey);
        }
        screenSnapshotCache.current.set(cacheKey, {
          savedAt: Date.now(),
          etag: result.etag || "",
          isServerFiltered: data.serverFiltered === true,
          jobs: Array.isArray(data.jobs) ? data.jobs : [],
          index: data.selection || data.jobs || [],
          size: data.pagination?.pageSize || 20,
          totalPages: Math.max(1, Number(data.pagination?.totalPages || 1)),
          categories: data.categories || null,
          quickCounts: data.quickCounts || null,
          nurtureStats: data.nurtureStats || null,
          nurtureTags: Array.isArray(data.nurtureTags) ? data.nurtureTags : null,
          batchGroups: Array.isArray(data.batchGroups) ? data.batchGroups : null,
          blocked: data.blocked || null,
          stats: data.stats || { active: 0, queued: 0, completed: 0 },
        });
      }).catch(() => {});
    }, 80);
  }, [token, screen, filters.sort]);

  const cancelPrefetchScreen = useCallback(() => {
    if (prefetchTimerRef.current) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!token) return undefined;
    let stopped = false;
    let timer;
    let currentEtag = "";
    let hasActiveTasks = false;
    const controller = new AbortController();
    const queryText = debouncedQuery.trim();
    const requestCategory = screen === "halfprice" ? "halfprice" : screen === "nurture" ? "nurture" : filters.category;
    const requestNurtureStatus = isNurtureScreen ? nurtureStatusFilter : "";
    const requestTag = isNurtureScreen ? nurtureTagFilter : "";
    const requestPromo = screen === "halfprice" ? promoFilter : "";
    const requestUsed = screen === "halfprice" ? usedFilter : "";
    const requestRenamed = renamedFilter;
    const params = new URLSearchParams();
    params.set("page", String(page));
    if (queryText) params.set("query", queryText);
    if (filters.range && filters.range !== "all") params.set("range", filters.range);
    if (filters.status && !isNurtureScreen) params.set("status", filters.status);
    if (requestNurtureStatus) params.set("nurtureStatus", requestNurtureStatus);
    if (requestTag) params.set("tag", requestTag);
    if (exportStateFilter) params.set("exportState", exportStateFilter);
    if (healthFilter) params.set("health", healthFilter);
    if (requestPromo) params.set("promoFilter", requestPromo);
    if (requestUsed) params.set("usedFilter", requestUsed);
    if (requestRenamed) params.set("renamedFilter", requestRenamed);
    if (requestCategory && requestCategory !== "all") params.set("category", requestCategory);
    if (filters.batchKey) params.set("batchKey", filters.batchKey);
    if (filters.sort && filters.sort !== "operation_desc") params.set("sort", filters.sort);
    const queryCacheKey = `${screen}::${params.toString()}::${emailFilter.join(",")}`;
    const rawCached = screenSnapshotCache.current.get(queryCacheKey);
    const cachedSnapshot = rawCached && (Date.now() - rawCached.savedAt < 30_000) ? rawCached : null;
    const switchingScreens = Boolean(lastRenderedScreenRef.current && lastRenderedScreenRef.current !== screen);
    if (cachedSnapshot) {
      currentEtag = cachedSnapshot.etag || "";
      hasActiveTasks = Boolean(cachedSnapshot.stats?.active || cachedSnapshot.stats?.queued || cachedSnapshot.stats?.waiting);
      setServerFiltered(cachedSnapshot.isServerFiltered);
      setJobs(cachedSnapshot.jobs);
      setJobSelectionIndex(cachedSnapshot.index);
      setPageSize(cachedSnapshot.size);
      setServerTotalPages(cachedSnapshot.totalPages);
      setServerCategories(cachedSnapshot.categories);
      if (cachedSnapshot.quickCounts) setServerQuickCounts(cachedSnapshot.quickCounts);
      if (cachedSnapshot.nurtureStats) setServerNurtureStats(cachedSnapshot.nurtureStats);
      if (Array.isArray(cachedSnapshot.nurtureTags)) setServerNurtureTags(cachedSnapshot.nurtureTags);
      setServerBatchGroups(cachedSnapshot.batchGroups);
      setServerBlocked(cachedSnapshot.blocked);
      setStats(cachedSnapshot.stats);
      setHasJobSnapshot(true);
      setScreenLoading(false);
      setJobsLoading(true);
    } else {
      setJobsLoading(true);
      setScreenLoading(switchingScreens);
    }
    const readCurrentPage = (useEtag = false) => emailFilter.length
      ? apiFetch(token, "/api/jobs/query", {
          method: "POST",
          body: JSON.stringify({
            page,
            emails: emailFilter,
            query: queryText,
            range: filters.range,
            status: isNurtureScreen ? "" : filters.status,
            nurtureStatus: requestNurtureStatus,
            tag: requestTag,
            exportState: exportStateFilter,
            health: healthFilter,
            promoFilter: requestPromo,
            usedFilter: requestUsed,
            renamedFilter: requestRenamed,
            category: requestCategory,
            batchKey: filters.batchKey,
            sort: filters.sort || "operation_desc",
          }),
          signal: controller.signal,
        }).then((data) => ({ notModified: false, data, etag: "" }))
      : apiFetchWithEtag(token, `/api/jobs?${params.toString()}`, {
          etag: useEtag ? currentEtag : "",
          signal: controller.signal,
        });
    const scheduleNext = () => {
      if (stopped) return;
      if (typeof document !== "undefined" && document.hidden) return;
      const delay = hasActiveTasks ? POLL_INTERVAL_MS : POLL_INTERVAL_IDLE_MS;
      timer = window.setTimeout(() => poll(false), delay);
    };
    const poll = async (isInitialFetch = false) => {
      try {
        const result = await readCurrentPage(!isInitialFetch);
        if (!stopped && result) {
          if (result.notModified) {
            setJobReadError("");
            lastRenderedScreenRef.current = screen;
          } else {
            const data = result.data;
            if (result.etag) currentEtag = result.etag;
            const isServerFiltered = data.serverFiltered === true;
            const nextJobs = Array.isArray(data.jobs) ? data.jobs : [];
            const index = data.selection || data.jobs || [];
            const size = data.pagination?.pageSize || 20;
            const totalPages = Math.max(1, Number(data.pagination?.totalPages || 1));
            const categories = data.categories || null;
            const batchGroups = Array.isArray(data.batchGroups) ? data.batchGroups : null;
            const blocked = data.blocked || null;
            const nextStats = data.stats || { active: 0, queued: 0, completed: 0 };
            hasActiveTasks = Boolean(nextStats.active || nextStats.queued || nextStats.waiting);
            setServerFiltered(isServerFiltered);
            setJobs(nextJobs);
            setJobSelectionIndex(index);
            setPageSize(size);
            setServerTotalPages(totalPages);
            setServerCategories(categories);
            if (data.quickCounts) setServerQuickCounts(data.quickCounts);
            if (data.nurtureStats) setServerNurtureStats(data.nurtureStats);
            if (Array.isArray(data.nurtureTags)) setServerNurtureTags(data.nurtureTags);
            setServerBatchGroups(batchGroups);
            setServerBlocked(blocked);
            setStats(nextStats);
            setHasJobSnapshot(true);
            setJobReadError("");
            lastRenderedScreenRef.current = screen;
            if (screenSnapshotCache.current.size >= 24) {
              const oldestKey = screenSnapshotCache.current.keys().next().value;
              if (oldestKey !== undefined) screenSnapshotCache.current.delete(oldestKey);
            }
            screenSnapshotCache.current.set(queryCacheKey, {
              savedAt: Date.now(),
              etag: currentEtag,
              isServerFiltered,
              jobs: nextJobs,
              index,
              size,
              totalPages,
              categories,
              quickCounts: data.quickCounts || null,
              nurtureStats: data.nurtureStats || null,
              nurtureTags: Array.isArray(data.nurtureTags) ? data.nurtureTags : null,
              batchGroups,
              blocked,
              stats: nextStats,
            });
          }
        }
      } catch (requestError) {
        if (!stopped && requestError?.name !== "AbortError") setJobReadError(requestError.message);
      } finally {
        if (!stopped) {
          if (isInitialFetch) {
            setJobsLoading(false);
            setScreenLoading(false);
          }
          scheduleNext();
        }
      }
    };
    const onVisibilityChange = () => {
      if (stopped || document.hidden) return;
      window.clearTimeout(timer);
      void poll(false);
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    poll(true);
    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [token, emailFilter, page, screen, debouncedQuery, filters.range, filters.status, filters.category, filters.batchKey, filters.sort, nurtureStatusFilter, nurtureTagFilter, exportStateFilter, healthFilter, promoFilter, usedFilter, renamedFilter]);

  useEffect(() => {
    if (!token || !features.sub2apiMonitor) return undefined;
    if (screen !== "tasks" && screen !== "overview") return undefined;
    let stopped = false;
    const load = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const data = await apiFetch(token, "/api/sub2api/monitor");
        if (!stopped) {
          setSub2apiMonitorStatus(data);
          setSub2apiSettings((current) => ({ ...current, monitorEnabled: Boolean(data.enabled) }));
        }
      } catch {}
    };
    void load();
    const timer = window.setInterval(load, 5_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [token, features.sub2apiMonitor, screen]);

  const pageJobIds = useMemo(() => jobs.map((job) => job.id), [jobs]);
  const linkedAccountIdKey = useMemo(() => jobSelectionIndex.map((job) => job.id).join(","), [jobSelectionIndex]);
  const linkedAccountStateKey = useMemo(() => jobSelectionIndex.map((job) => `${job.id}:${job.status}:${job.skipPool ? 1 : 0}`).join(","), [jobSelectionIndex]);
  const refreshLinkedAccounts = useCallback(() => setLinkedAccountRevision((current) => current + 1), []);
  const attentionJobIds = useMemo(() => {
    const source = serverFiltered ? jobSelectionIndex : allRows;
    return source
      .filter((job) => accountState(job, linkedAccountDetails[job.id]).attention)
      .map((job) => job.id);
  }, [serverFiltered, jobSelectionIndex, allRows, linkedAccountDetails]);
  const attentionJobIdsKey = useMemo(() => attentionJobIds.join(","), [attentionJobIds]);

  useEffect(() => {
    if (!token || !serverFiltered || screen !== "overview") return undefined;
    if (!attentionJobIds.length) {
      setOverviewIssueJobs([]);
      return undefined;
    }
    const controller = new AbortController();
    let stopped = false;
    void apiFetch(token, "/api/jobs/query", {
      method: "POST",
      body: JSON.stringify({ ids: attentionJobIds }),
      signal: controller.signal,
    }).then((data) => {
      if (!stopped && Array.isArray(data.jobs)) setOverviewIssueJobs(data.jobs);
    }).catch(() => {});
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [token, serverFiltered, screen, attentionJobIdsKey, linkedAccountRevision]);

  const issueRows = useMemo(() => {
    if (serverFiltered) {
      const byId = new Map();
      for (const job of overviewIssueJobs) byId.set(job.id, job);
      for (const job of allRows) if (!byId.has(job.id)) byId.set(job.id, job);
      const matched = attentionJobIds.map((id) => byId.get(id)).filter(Boolean);
      return journalRows(matched, { query: "", range: "all", status: "" });
    }
    return journalRows(
      allRows.filter(job => accountState(job, linkedAccountDetails[job.id]).attention),
      { query: "", range: "all", status: "" },
    );
  }, [serverFiltered, overviewIssueJobs, allRows, attentionJobIds, linkedAccountDetails]);
  const accountIssueCount = serverFiltered ? attentionJobIds.length : issueRows.length;
  const smsProviderDefinitions = Array.isArray(features.smsProviders) ? features.smsProviders : [];
  const activeSmsProvider = useMemo(
    () => resolveSmsProvider(smsProviderDefinitions, smsSettings),
    [smsProviderDefinitions, smsSettings],
  );
  const draftSmsProvider = useMemo(
    () => resolveSmsProvider(smsProviderDefinitions, smsSettingsDraft),
    [smsProviderDefinitions, smsSettingsDraft],
  );
  const selectedJobs = useMemo(
    () => jobSelectionIndex.filter((job) => selectedJobIds.has(job.id)),
    [jobSelectionIndex, selectedJobIds],
  );
  const downloadableSelectedCount = selectedJobs.filter((job) => job.canDownload).length;
  const allPageSelected = pageJobIds.length > 0 && pageJobIds.every((id) => selectedJobIds.has(id));
  const canDownloadSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && downloadableSelectedCount > 0;
  const canReauthorizeSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && selectedJobs.every((job) => job.canRegenerate || job.canRetry);
  const forceReloginSelectedCount = selectedJobs.filter((job) => job.canForceRelogin).length;
  const canForceReloginSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && forceReloginSelectedCount > 0;
  const canUploadSelected = selectedJobs.length > 0 && downloadableSelectedCount > 0;
  const totpSetupSelectedCount = selectedJobs.filter((job) => job.canSetupTotp).length;
  const canSetupTotpSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && totpSetupSelectedCount > 0;
  const passwordAddSelectedCount = selectedJobs.filter((job) => job.canAddPassword).length;
  const canAddPasswordSelected = selectedJobs.length > 0 && selectedJobs.length === selectedJobIds.size
    && passwordAddSelectedCount > 0;
  const enablePoolEligibleSelected = selectedJobs.filter((job) => (
    (job.nurture && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status))
    || (job.skipPool && !job.sessionOnly)
  ));
  const moveToNurtureEligibleSelected = selectedJobs.filter((job) => (
    (!job.nurture || job.halfPriceMode)
    && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)
  ));
  const keepaliveEligibleSelected = selectedJobs.filter((job) => job.nurture && job.sessionReady);
  const subscriptionEligibleSelected = selectedJobs.filter((job) => job.sessionReady);
  const authorizePhoneEligibleSelected = selectedJobs.filter((job) => ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status));
  const changeEmailEligibleSelected = selectedJobs.filter((job) => (
    job.canChangeEmail ?? ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)
  ));
  const changeEmailRenamedSelectedCount = changeEmailEligibleSelected.filter((job) => Boolean(job.emailRenamedFrom)).length;
  const changeEmailTargetSelected = batchChangeEmailSkipRenamed
    ? changeEmailEligibleSelected.filter((job) => !job.emailRenamedFrom)
    : changeEmailEligibleSelected;

  useEffect(() => {
    if (!token || !features.linkedAccounts) return undefined;
    const ids = linkedAccountIdKey ? linkedAccountIdKey.split(",").filter(Boolean) : [];
    if (!ids.length) {
      setLinkedAccountDetails({});
      setLinkedAccountLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    let timer;
    const refresh = async () => {
      setLinkedAccountLoading(true);
      try {
        const data = await apiFetch(token, "/api/linked-accounts", {
          method: "POST",
          body: JSON.stringify({ ids, includeStats: false }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const next = {};
        for (const item of Array.isArray(data.items) ? data.items : []) next[item.id] = item;
        setLinkedAccountDetails(next);
        setLinkedAccountError("");
        setLinkedAccountUpdatedAt(Date.now());
      } catch (requestError) {
        if (!controller.signal.aborted) setLinkedAccountError(requestError.message);
      } finally {
        if (!controller.signal.aborted) {
          setLinkedAccountLoading(false);
          timer = window.setTimeout(refresh, 15_000);
        }
      }
    };
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [token, features.linkedAccounts, linkedAccountIdKey, linkedAccountStateKey, linkedAccountRevision]);

  useEffect(() => {
    if (!selectedJobIds.size) setBulkActionsOpen(false);
  }, [selectedJobIds.size]);

  function openSmsSettings() {
    const draft = withSmsProviderDefaults(smsProviderDefinitions, smsSettings);
    setSmsSettingsDraft(draft);
    setSmsSettingsError("");
    setSmsSettingsOpen(true);
  }

  function openMailRequestSettings() {
    setMailRequestSettingsDraft({ ...mailRequestSettings });
    setMailRequestSettingsError("");
    setMailRequestSettingsOpen(true);
  }

  async function saveMailRequestSettings(event) {
    event.preventDefault();
    let config;
    try {
      config = buildMailRequestConfig(mailRequestSettingsDraft);
    } catch (requestError) {
      setMailRequestSettingsError(requestError.message);
      return;
    }
    setMailRequestSettingsSaving(true);
    setMailRequestSettingsError("");
    try {
      await apiFetch(token, "/api/mail-request-config", {
        method: "POST",
        body: JSON.stringify({ config }),
      });
      setMailRequestSettings(normalizeMailRequestSettings(mailRequestSettingsDraft));
      setMailRequestSettingsOpen(false);
    } catch (requestError) {
      setMailRequestSettingsError(requestError.message);
    } finally {
      setMailRequestSettingsSaving(false);
    }
  }

  function openSub2ApiSettings() {
    setSub2apiSettingsDraft({ ...sub2apiSettings, monitorEnabled: Boolean(sub2apiMonitorStatus.enabled) });
    setSub2apiSettingsError("");
    setSub2apiSettingsOpen(true);
  }

  async function loadSub2ApiOptions(settings = sub2apiSettingsDraft) {
    setSub2apiGroupsLoading(true);
    setSub2apiSettingsError("");
    try {
      const data = await apiFetch(token, "/api/sub2api/options", {
        method: "POST",
        body: JSON.stringify({ config: settings }),
      });
      setSub2apiGroups(Array.isArray(data.groups) ? data.groups : []);
      setSub2apiProxies(Array.isArray(data.proxies) ? data.proxies : []);
    } catch (requestError) {
      setSub2apiGroups([]);
      setSub2apiProxies([]);
      setSub2apiSettingsError(requestError.message);
    } finally {
      setSub2apiGroupsLoading(false);
    }
  }

  async function saveSub2ApiSettings(event) {
    event.preventDefault();
    const baseUrl = String(sub2apiSettingsDraft.baseUrl || "").trim();
    const adminApiKey = String(sub2apiSettingsDraft.adminApiKey || "").trim();
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      setSub2apiSettingsError("请输入 http:// 或 https:// 开头的 Sub2API 后端地址");
      return;
    }
    if (!adminApiKey) {
      setSub2apiSettingsError("请输入 Sub2API 管理员 API Key");
      return;
    }
    const nextSettings = {
      ...readSub2ApiSettings(sub2apiSettingsDraft),
      baseUrl: baseUrl.replace(/\/+$/, ""),
      adminApiKey,
    };
    setSub2apiSettingsSaving(true);
    try {
      const monitor = await apiFetch(token, "/api/sub2api/monitor", {
        method: "POST",
        body: JSON.stringify({ enabled: nextSettings.monitorEnabled, config: nextSettings }),
      });
      setSub2apiSettings(nextSettings);
      setSub2apiMonitorStatus(monitor);
      setSub2apiSettingsOpen(false);
      setSub2apiSettingsError("");
    } catch (requestError) {
      setSub2apiSettingsError(requestError.message);
    } finally {
      setSub2apiSettingsSaving(false);
    }
  }

  async function checkSub2ApiMonitorNow() {
    if (!sub2apiMonitorStatus.enabled || sub2apiMonitorChecking) return;
    setSub2apiMonitorChecking(true);
    setSub2apiSettingsError("");
    try {
      const data = await apiFetch(token, "/api/sub2api/monitor/check", { method: "POST" });
      setSub2apiMonitorStatus(data);
      setUploadNotice(formatMonitorResult(data.result));
      setError("");
    } catch (requestError) {
      if (sub2apiSettingsOpen) setSub2apiSettingsError(requestError.message);
      else setError(requestError.message);
    } finally {
      setSub2apiMonitorChecking(false);
    }
  }

  function setSub2ApiGroupChecked(groupId, checked) {
    setSub2apiSettingsDraft((current) => {
      const selected = new Set(current.groupIds);
      if (checked) selected.add(String(groupId));
      else selected.delete(String(groupId));
      return { ...current, groupIds: [...selected] };
    });
  }

  async function uploadSelected(ids, { inline = false } = {}) {
    if (!sub2apiSettings.baseUrl || !sub2apiSettings.adminApiKey) {
      openSub2ApiSettings();
      const message = "请先配置 Sub2API 后端地址、管理员 API Key 和目标号池";
      if (!inline) setUploadNotice(message);
      return { ok: false, tone: "error", message };
    }
    if (batchAction) return { ok: false, tone: "info", message: "当前有批量操作进行中，请稍候" };
    setBatchAction("upload");
    if (!inline) setUploadNotice("");
    try {
      const data = await apiFetch(token, "/api/sub2api/upload", {
        method: "POST",
        body: JSON.stringify({ ids, config: sub2apiSettings }),
      });
      const result = data.result || {};
      const created = result.account_created ?? result.success ?? data.uploaded;
      const failed = result.account_failed ?? result.failed ?? 0;
      const message = `已上传 ${created} 条${failed ? `，失败 ${failed} 条` : ""}${data.skipped ? `，跳过未完成任务 ${data.skipped} 条` : ""}`;
      if (!inline) {
        setUploadNotice(message);
        setSelectedJobIds(new Set());
        setError("");
      }
      return { ok: failed === 0, tone: failed > 0 ? "error" : "success", message };
    } catch (requestError) {
      const message = requestError.message || "上传号池失败";
      if (!inline) setError(message);
      return { ok: false, tone: "error", message: `上传失败：${message}` };
    } finally {
      setBatchAction("");
    }
  }

  async function loadSmsNumberOptions(settings = smsSettingsDraft) {
    const resolved = resolveSmsProvider(smsProviderDefinitions, settings);
    if (!resolved.definition?.optionsEndpoint) return;
    if (!String(resolved.config.apiKey || "").trim()) {
      setSmsSettingsError("请先填写 API Key");
      return;
    }
    setSmsOptionsLoading(true);
    setSmsSettingsError("");
    try {
      const data = await apiFetch(token, resolved.definition.optionsEndpoint, {
        method: "POST",
        body: JSON.stringify({ config: resolved.config }),
      });
      const options = Array.isArray(data.options) ? data.options : [];
      setSmsNumberOptions(options);
      const current = resolved.config.maxPrice
        ? options.find((option) => option.country === resolved.config.country) || options[0]
        : options[0];
      if (!current) throw new Error("当前没有可购买的国家号码");
      updateSmsProviderConfig(resolved.id, {
        country: current.country,
        maxPrice: String(current.price),
        countryLabel: formatSmsCountryName(current),
      });
    } catch (requestError) {
      setSmsNumberOptions([]);
      setSmsSettingsError(requestError.message);
    } finally {
      setSmsOptionsLoading(false);
    }
  }

  function updateSmsProviderConfig(providerId, values) {
    setSmsSettingsDraft((current) => ({
      ...current,
      configs: {
        ...(current.configs || {}),
        [providerId]: {
          ...(current.configs?.[providerId] || {}),
          ...values,
        },
      },
    }));
  }

  function saveSmsSettings(event) {
    event.preventDefault();
    const resolved = resolveSmsProvider(smsProviderDefinitions, smsSettingsDraft);
    if (!resolved.definition) {
      setSmsSettingsError("请选择接码平台");
      return;
    }
    const missing = resolved.definition.fields.find((field) => (
      field.required !== false && !String(resolved.config[field.key] || "").trim()
    ));
    if (missing) {
      setSmsSettingsError(`请填写${missing.label}`);
      return;
    }
    if (resolved.id === "custom") {
      const customEntries = inspectCustomSmsEntries(resolved.config.entries);
      if (customEntries.error) {
        setSmsSettingsError(customEntries.error);
        return;
      }
    }
    setSmsSettings(withSmsProviderDefaults(smsProviderDefinitions, smsSettingsDraft));
    setSmsSettingsOpen(false);
    setSmsSettingsError("");
  }

  useEffect(() => {
    const valid = new Set(jobSelectionIndex.map((job) => job.id));
    setSelectedJobIds((current) => {
      const next = new Set([...current].filter((id) => valid.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [jobSelectionIndex]);

  useEffect(() => {
    setExpandedJobId(null);
  }, [page]);

  async function createJob(event) {
    event.preventDefault();
    if (!email.trim() || busy) return;
    setBusy(true);
    try {
      const data = await apiFetch(token, "/api/jobs", {
        method: "POST",
        body: JSON.stringify({ email: email.trim(), proxyUrl: accountProxyUrl.trim() }),
      });
      setPage(1);
      setJobs((current) => mergeJobs([data.job], current));
      setEmail("");
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  function toggleBatchNurtureTag(tag) {
    const clean = String(tag || "").trim().slice(0, 24);
    if (!clean) return;
    setBatchNurtureTags((current) => {
      const exists = current.some((item) => item.toLowerCase() === clean.toLowerCase());
      if (exists) return current.filter((item) => item.toLowerCase() !== clean.toLowerCase());
      const next = current.filter((item) => {
        if (clean === "已接码" && item === "未接码") return false;
        if (clean === "未接码" && item === "已接码") return false;
        return true;
      });
      return next.length >= 12 ? next : [...next, clean];
    });
  }

  function addBatchCustomTag() {
    const clean = batchCustomTag.trim().slice(0, 24);
    if (!clean) return;
    setBatchNurtureTags((current) => (
      current.some((item) => item.toLowerCase() === clean.toLowerCase()) || current.length >= 12
        ? current
        : [...current, clean]
    ));
    setBatchCustomTag("");
  }

  async function createBatch(event) {
    event.preventDefault();
    if (!batchText.trim() || batchBusy || emptyGroups) return;
    setBatchError("");
    setBatchBusy(true);
    try {
      const data = await apiFetch(token, "/api/jobs/batch", {
        method: "POST",
        body: JSON.stringify({
          text: batchText,
          proxyUrl: accountProxyUrl.trim(),
          nurture: batchNurture || batchHalfPrice,
          ...(batchHalfPrice ? {
            halfPriceMode: true,
            halfPriceCheckOnly: batchHalfPriceCheckOnly,
            autoChangeEmail: batchHalfPriceCheckOnly ? false : batchAutoChangeEmail,
            autoChangeEmailTier: batchAutoChangeEmailTier,
          } : {}),
          ...((batchNurture || batchHalfPrice) ? {
            clearOtherSessions: batchHalfPrice ? false : batchClearOtherSessions,
            nurtureAuthorize: batchHalfPrice ? false : batchNurtureAuthorize,
          } : {}),
          ...((batchNurture || batchHalfPrice) && batchNurtureTags.length ? { nurtureTags: batchNurtureTags } : {}),
          skipPool: (batchNurture || batchHalfPrice) ? true : batchSkipPool,
          sessionOnly: (batchNurture || batchHalfPrice) ? true : batchSessionOnly,
          ...(showPool ? batchPool : {}),
        }),
      });
      const createdCount = Number(data.created || 0);
      const updatedCount = Number(data.updated || 0);
      const returnedJobs = Array.isArray(data.jobs) ? data.jobs : [];
      setPage(1);
      setJobs((current) => mergeJobs(returnedJobs, current));
      setScreen(batchHalfPrice ? "halfprice" : batchNurture ? "nurture" : "tasks");
      if (batchNurture || batchHalfPrice) setNurtureStatusFilter("");
      if (createdCount === 0 && updatedCount > 0 && returnedJobs.length === 1) {
        setFilters({ query: returnedJobs[0].email, range: "all", status: "", category: "all", batchKey: "" });
        setUploadNotice(`账号 ${returnedJobs[0].email} 已存在，已沿用原任务并为你定位（如需重跑请点击重新授权或强制重新登录）`);
      } else if (createdCount === 0 && updatedCount > 0) {
        setFilters({ query: "", range: "all", status: "", category: "all", batchKey: "" });
        setEmailFilter(returnedJobs.map((item) => item.email));
        setUploadNotice(`本次提交的 ${updatedCount} 个账号均已存在，已筛选展示原任务（未重复创建）`);
      } else {
        setFilters({ query: "", range: "all", status: "", category: "all", batchKey: "" });
        if (updatedCount > 0) {
          setUploadNotice(`已新增 ${createdCount} 个任务，${updatedCount} 个已有账号已沿用原任务`);
        }
      }
      setBatchText("");
      setBatchSkipPool(false);
      setBatchSessionOnly(false);
      setBatchNurture(false);
      setBatchNurtureTags([]);
      setBatchCustomTag("");
      setBatchPool({});
      setBatchError("");
      setBatchOpen(false);
      setError("");
    } catch (requestError) {
      setBatchError(requestError.message);
    } finally {
      setBatchBusy(false);
    }
  }

  function applyEmailFilter(event) {
    event.preventDefault();
    try {
      const emails = parseEmailFilter(filterText);
      setEmailFilter(emails);
      setSelectedJobIds(new Set());
      setExpandedJobId(null);
      setPage(1);
      setFilterError("");
      setFilterOpen(false);
    } catch (filterParseError) {
      setFilterError(filterParseError.message);
    }
  }

  function clearEmailFilter() {
    setEmailFilter([]);
    setFilterText("");
    setSelectedJobIds(new Set());
    setExpandedJobId(null);
    setPage(1);
    setFilterError("");
  }

  function toggleJobSelection(jobId) {
    setSelectedJobIds((current) => {
      const next = new Set(current);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }

  function toggleAllOnPage() {
    setSelectedJobIds((current) => {
      const next = new Set(current);
      pageJobIds.forEach((id) => {
        if (allPageSelected) next.delete(id);
        else next.add(id);
      });
      return next;
    });
  }

  async function downloadSelected() {
    if (!canDownloadSelected || batchAction) return;
    setBatchAction("download");
    try {
      const response = await fetch("/api/jobs/download-batch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "批量下载失败");
      await saveDownloadResponse(response, `sub2api-import-oauth-${downloadableSelectedCount}-accounts-${localTimestamp()}.json`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function reauthorizeSelected() {
    if (!canReauthorizeSelected || batchAction) return;
    setBatchAction("reauthorize");
    try {
      await apiFetch(token, "/api/jobs/reauthorize-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds], proxyUrl: accountProxyUrl.trim() }),
      });
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function setupTotpSelected() {
    if (!canSetupTotpSelected || batchAction) return;
    const skipped = selectedJobIds.size - totpSetupSelectedCount;
    const message = `确定为选中的 ${totpSetupSelectedCount} 个账号设置 2FA 吗？${skipped ? `另有 ${skipped} 个账号不符合条件，将自动跳过。` : ""}`;
    if (!window.confirm(message)) return;
    setBatchAction("setup-2fa");
    try {
      const data = await apiFetch(token, "/api/jobs/setup-2fa-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds], proxyUrl: accountProxyUrl.trim() }),
      });
      setUploadNotice(`已开始为 ${data.started} 个账号设置 2FA${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`);
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function addPasswordSelected() {
    if (!canAddPasswordSelected || batchAction) return;
    const skipped = selectedJobIds.size - passwordAddSelectedCount;
    const message = `确定为选中的 ${passwordAddSelectedCount} 个无密码账号生成并添加随机强密码吗？${skipped ? `另有 ${skipped} 个账号已有密码或不符合条件，将自动跳过。` : ""}`;
    if (!window.confirm(message)) return;
    setBatchAction("add-password");
    try {
      const data = await apiFetch(token, "/api/jobs/add-password-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds], proxyUrl: accountProxyUrl.trim() }),
      });
      setUploadNotice(`已开始为 ${data.started} 个账号添加密码${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`);
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function forceReloginSelected() {
    if (!canForceReloginSelected || batchAction) return;
    const skipped = selectedJobIds.size - forceReloginSelectedCount;
    const message = `确定让选中的 ${forceReloginSelectedCount} 个账号跳过刷新令牌，重新登录并授权吗？${skipped ? `另有 ${skipped} 个进行中账号将自动跳过。` : ""}`;
    if (!window.confirm(message)) return;
    setBatchAction("relogin");
    try {
      const data = await apiFetch(token, "/api/jobs/relogin-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds], proxyUrl: accountProxyUrl.trim() }),
      });
      setUploadNotice(`已开始重新登录并授权 ${data.started} 个账号${data.skipped ? `，跳过 ${data.skipped} 个` : ""}`);
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function copySelectedCredentials() {
    if (!selectedJobIds.size || batchAction) return;
    setBatchAction("copy-credentials");
    try {
      const ids = [...selectedJobIds];
      const response = await fetch("/api/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids, format: "account" }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "批量复制账密失败");
      const text = (await response.text()).replace(/^\uFEFF/, "").trimEnd();
      await copyTextToClipboard(text);
      const idSet = new Set(ids);
      const nowIso = new Date().toISOString();
      setJobs((current) => current.map((job) => (
        idSet.has(job.id)
          ? {
              ...job,
              exported: true,
              exportedAt: nowIso,
              ...(job.nurture
                ? {
                    nurtureTags: [...new Set([...(job.nurtureTags || []), "已导出"])],
                    nurtureStatus: "stopped",
                    nurtureNextKeepaliveAt: null,
                    nurtureLastError: null,
                  }
                : {}),
            }
          : job
      )));
      setSelectedJobIds(new Set());
      showToolbarFeedback(`已复制 ${ids.length} 个账号（已标记已导出）`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function copySelectedRawForSms() {
    if (!selectedJobIds.size || batchAction) return;
    setBatchAction("copy-sms");
    try {
      const ids = [...selectedJobIds];
      const response = await fetch("/api/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids, format: "sms", markExported: false }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "复制接码格式失败");
      const text = (await response.text()).replace(/^\uFEFF/, "").trimEnd();
      await copyTextToClipboard(text);
      setSelectedJobIds(new Set());
      showToolbarFeedback(`已复制 ${ids.length} 个账号（接码格式）`);
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function exportSelectedSource(format) {
    if (!selectedJobIds.size || batchAction) return;
    setBatchAction("source");
    try {
      const ids = [...selectedJobIds];
      const response = await fetch("/api/jobs/export-source", {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-token": token },
        body: JSON.stringify({ ids, ...(format === "credentials" || format === "account" ? { format } : {}) }),
      });
      if (!response.ok) throw new Error((await response.json()).error || "原始信息导出失败");
      await saveDownloadResponse(response, `chatgpt-account-source-${ids.length}-accounts-${localTimestamp()}.txt`);
      const idSet = new Set(ids);
      const nowIso = new Date().toISOString();
      setJobs((current) => current.map((job) => (
        idSet.has(job.id)
          ? {
              ...job,
              exported: true,
              exportedAt: nowIso,
              ...(job.nurture
                ? {
                    nurtureTags: [...new Set([...(job.nurtureTags || []), "已导出"])],
                    nurtureStatus: "stopped",
                    nurtureNextKeepaliveAt: null,
                    nurtureLastError: null,
                  }
                : {}),
            }
          : job
      )));
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function deleteSelected() {
    if (!selectedJobIds.size || batchAction) return;
    if (!window.confirm(`确定删除选中的 ${selectedJobIds.size} 条任务吗？对应的本地授权文件也会被删除。`)) return;
    setBatchAction("delete");
    try {
      await apiFetch(token, "/api/jobs/delete-batch", {
        method: "POST",
        body: JSON.stringify({ ids: [...selectedJobIds] }),
      });
      setJobs((current) => current.filter((job) => !selectedJobIds.has(job.id)));
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function cancelAllRunningJobs() {
    const runningCount = (stats.active || 0) + (stats.queued || 0) + (stats.waiting || 0);
    if (!runningCount || batchAction) return;
    if (!window.confirm(`确定停止全部 ${runningCount} 条进行中和排队任务吗？`)) return;
    setBatchAction("cancel-all");
    try {
      await apiFetch(token, "/api/jobs/cancel-all", { method: "POST" });
      setSelectedJobIds(new Set());
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  function openEnablePool(targetJobs, skippedCount = 0) {
    setEnablePoolJobs(targetJobs);
    setEnablePoolOptions({});
    setEnablePoolError("");
    setEnablePoolSkippedCount(skippedCount);
  }

  async function submitEnablePool(event) {
    event.preventDefault();
    if (!enablePoolJobs?.length || enablePoolBusy || enablePoolEmptyGroups) return;
    setEnablePoolBusy(true);
    setEnablePoolError("");
    try {
      const result = await apiFetch(token, "/api/jobs/enable-pool", {
        method: "POST",
        body: JSON.stringify({
          ids: enablePoolJobs.map((job) => job.id),
          ...(features.poolOptions ? enablePoolOptions : {}),
        }),
      });
      const updatedMap = new Map((result.jobs || []).map((job) => [job.id, job]));
      setJobs((current) => current.map((job) => updatedMap.get(job.id) || job));
      setJobSelectionIndex((current) => current.map((job) => updatedMap.get(job.id) || job));
      setSelectedJobIds(new Set());
      refreshLinkedAccounts();
      const failedList = Array.isArray(result.failed) ? result.failed : [];
      if (failedList.length) {
        const failedIds = new Set(failedList.map((item) => item.id));
        setEnablePoolJobs((current) => (current || []).filter((job) => failedIds.has(job.id)));
        setEnablePoolError(`已转入 ${updatedMap.size} 个账号，以下账号失败：${failedList.map((item) => `${item.email}（${item.error}）`).join("；")}`);
      } else {
        setUploadNotice(`已将 ${result.updated ?? updatedMap.size} 个账号转入号池，已完成授权的账号将自动同步。`);
        setEnablePoolJobs(null);
        setEnablePoolOptions({});
      }
    } catch (requestError) {
      setEnablePoolError(requestError.message);
    } finally {
      setEnablePoolBusy(false);
    }
  }

  async function moveToNurture(ids, { inline = false } = {}) {
    if (!ids.length || batchAction) return null;
    setBatchAction("move-to-nurture");
    if (!inline) setError("");
    try {
      const result = await apiFetch(token, "/api/jobs/move-to-nurture", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      const movedIds = new Set((result.jobs || []).map((job) => job.id));
      if (movedIds.size) {
        if (screen === "tasks" || screen === "halfprice") {
          setJobs((current) => current.filter((job) => !movedIds.has(job.id)));
          setJobSelectionIndex((current) => current.filter((job) => !movedIds.has(job.id)));
        }
        setSelectedJobIds((current) => new Set([...current].filter((id) => !movedIds.has(id))));
        refreshLinkedAccounts();
      }
      const failedList = Array.isArray(result.failed) ? result.failed : [];
      if (failedList.length) {
        const msg = `已转入养号列表 ${movedIds.size} 个账号，以下账号失败：${failedList.map((item) => `${item.email}（${item.error}）`).join("；")}`;
        if (!inline) setError(msg);
        return { ok: false, message: msg };
      }
      const msg = `已将 ${result.updated ?? movedIds.size} 个账号转入养号列表（原登录状态与资料已保留）。`;
      if (!inline) setUploadNotice(msg);
      return { ok: true, message: msg };
    } catch (requestError) {
      if (!inline) setError(requestError.message);
      return { ok: false, message: requestError.message };
    } finally {
      setBatchAction("");
    }
  }

  async function triggerKeepalive(ids, { inline = false } = {}) {
    if (!ids.length || batchAction) return null;
    setBatchAction("keepalive");
    if (!inline) setError("");
    try {
      const data = await apiFetch(token, "/api/jobs/keepalive", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      const updatedMap = new Map((data.jobs || []).map((job) => [job.id, job]));
      setJobs((current) => current.map((job) => updatedMap.get(job.id) || job));
      if (inline) {
        if (data.relogins) return { ok: true, tone: "info", message: "会话已失效，已自动触发重登" };
        if (data.failed?.length) {
          const reason = data.failed[0]?.error || "保活同步未成功";
          return { ok: false, tone: "error", message: `保活失败：${reason}` };
        }
        if (data.succeeded) return { ok: true, tone: "success", message: "保活成功，会话有效" };
        return { ok: true, tone: "info", message: "已触发保活同步" };
      }
      const parts = [];
      if (data.succeeded) parts.push(`保活成功 ${data.succeeded} 个`);
      if (data.relogins) parts.push(`已触发自动重登 ${data.relogins} 个`);
      if (data.failed?.length) parts.push(`未成功 ${data.failed.length} 个`);
      setUploadNotice(parts.length ? `保活同步完成：${parts.join("，")}` : "已触发保活同步");
      return { ok: true };
    } catch (requestError) {
      if (inline) return { ok: false, tone: "error", message: `保活失败：${requestError.message}` };
      setError(requestError.message);
      return { ok: false };
    } finally {
      setBatchAction("");
    }
  }

  async function triggerNurtureAuthorize(ids, { confirmBatch = false, inline = false } = {}) {
    if (!ids.length || batchAction) return null;
    if (confirmBatch) {
      const skipped = selectedJobIds.size - ids.length;
      const msg = `确定对选中的 ${ids.length} 个账号批量执行授权并自动绑定手机号吗？${skipped > 0 ? `另有 ${skipped} 个进行中账号将自动跳过。` : ""}`;
      if (!window.confirm(msg)) return null;
    }
    setBatchAction("nurture-authorize");
    if (!inline) setError("");
    try {
      const data = await apiFetch(token, "/api/jobs/nurture-authorize", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      const updatedMap = new Map((data.jobs || []).map((job) => [job.id, job]));
      setJobs((current) => current.map((job) => updatedMap.get(job.id) || job));
      if (inline) {
        if (data.started) return { ok: true, tone: "success", message: "已提交授权并自动绑手机" };
        const reason = data.failed?.[0]?.error || "当前不可启动授权";
        return { ok: false, tone: "error", message: `未启动：${reason}` };
      }
      const parts = [];
      if (data.started) parts.push(`已开始授权/绑手机 ${data.started} 个`);
      if (data.failed?.length) parts.push(`跳过 ${data.failed.length} 个`);
      const summary = parts.length ? parts.join("，") : "已提交授权/绑手机任务";
      if (confirmBatch) {
        setSelectedJobIds(new Set());
        showToolbarFeedback(summary);
      }
      setUploadNotice(parts.length ? `授权/绑手机任务已提交：${parts.join("，")}` : "已提交授权/绑手机任务");
      return { ok: true };
    } catch (requestError) {
      if (inline) return { ok: false, tone: "error", message: `提交授权失败：${requestError.message}` };
      setError(requestError.message);
      return { ok: false };
    } finally {
      setBatchAction("");
    }
  }

  function openBatchChangeEmail() {
    if (!changeEmailEligibleSelected.length || batchAction) return;
    setBatchChangeEmailError("");
    setBatchChangeEmailOpen(true);
    refreshEmailPool();
  }

  async function submitBatchChangeEmail(event) {
    event.preventDefault();
    if (!changeEmailTargetSelected.length || batchAction) return;
    setBatchAction("change-email");
    setBatchChangeEmailError("");
    setError("");
    try {
      const data = await apiFetch(token, "/api/jobs/change-email-batch", {
        method: "POST",
        body: JSON.stringify({
          ids: changeEmailEligibleSelected.map((job) => job.id),
          poolTier: batchChangeEmailTier,
          skipRenamed: batchChangeEmailSkipRenamed,
        }),
      });
      const updatedMap = new Map((data.jobs || []).map((job) => [job.id, job]));
      setJobs((current) => current.map((job) => updatedMap.get(job.id) || job));
      refreshEmailPool();
      setBatchChangeEmailOpen(false);
      setSelectedJobIds(new Set());
      const parts = [];
      if (data.started) parts.push(`已排队换绑 ${data.started} 个`);
      if (data.skipped) parts.push(`跳过 ${data.skipped} 个`);
      if (data.failed?.length) parts.push(`未启动 ${data.failed.length} 个（${data.failed[0]?.error || "请检查邮箱池"}）`);
      const summary = parts.join("，") || "已提交批量换绑任务";
      showToolbarFeedback(`已开始换绑 ${data.started || 0} 个`);
      setUploadNotice(`批量换绑邮箱已提交：${summary}`);
    } catch (requestError) {
      setBatchChangeEmailError(requestError.message);
    } finally {
      setBatchAction("");
    }
  }

  async function triggerSubscriptionRefresh(ids, { inline = false } = {}) {
    if (!ids.length || batchAction) return null;
    setBatchAction("subscription");
    if (!inline) setError("");
    try {
      const data = await apiFetch(token, "/api/jobs/nurture-subscription", {
        method: "POST",
        body: JSON.stringify({ ids }),
      });
      const updatedMap = new Map((data.jobs || []).map((job) => [job.id, job]));
      setJobs((current) => current.map((job) => updatedMap.get(job.id) || job));
      if (inline) {
        if (data.failed?.length) {
          const rawReason = String(data.failed[0]?.error || "请求失败");
          const hint = /token_expired|会话.*失效/i.test(rawReason) && !/重新获取/.test(rawReason)
            ? "，请重新获取 Session"
            : "";
          return { ok: false, tone: "error", message: `刷新订阅失败：${rawReason}${hint}` };
        }
        const updatedJob = updatedMap.get(ids[0]);
        const plan = String(updatedJob?.nurtureSubscription?.planType || "").trim();
        const planLabel = plan ? plan.replace(/^[a-z]/, (c) => c.toUpperCase()) : "";
        return { ok: true, tone: "success", message: planLabel ? `订阅已刷新：${planLabel}` : "订阅信息已刷新" };
      }
      const parts = [];
      if (data.succeeded) parts.push(`已更新 ${data.succeeded} 个`);
      if (data.failed?.length) parts.push(`未成功 ${data.failed.length} 个（${data.failed[0]?.error || "请检查会话"}）`);
      setUploadNotice(parts.length ? `订阅信息刷新完成：${parts.join("，")}` : "已刷新订阅信息");
      return { ok: true };
    } catch (requestError) {
      if (inline) return { ok: false, tone: "error", message: `刷新订阅失败：${requestError.message}` };
      setError(requestError.message);
      return { ok: false };
    } finally {
      setBatchAction("");
    }
  }

  async function openBillingPortal(job, { inline = false } = {}) {
    if (!job?.id || batchAction) return null;
    setBatchAction(`billing:${job.id}`);
    if (!inline) setError("");
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    try {
      const data = await apiFetch(token, `/api/jobs/${job.id}/billing-portal`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (!data?.url || !/^https:\/\//i.test(data.url)) {
        popup?.close?.();
        throw new Error("账单门户链接无效");
      }
      if (popup) {
        popup.location.replace(data.url);
      } else {
        window.open(data.url, "_blank", "noopener,noreferrer");
      }
      if (inline) return { ok: true, tone: "success", message: "已在新窗口打开账单门户" };
      setUploadNotice(`已在新窗口打开 ${job.email} 的 Stripe 账单门户`);
      return { ok: true };
    } catch (requestError) {
      popup?.close?.();
      if (inline) return { ok: false, tone: "error", message: `账单门户失败：${requestError.message}` };
      setError(requestError.message);
      return { ok: false };
    } finally {
      setBatchAction("");
    }
  }

  async function openQuotaDialog(job) {
    if (!token || !job?.id) return;
    setQuotaModal({ job, loading: true, data: null, error: "" });
    try {
      const result = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/quota`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      setQuotaModal((current) => (current?.job?.id === job.id
        ? { job, loading: false, data: result.quota || null, error: "" }
        : current));
    } catch (requestError) {
      setQuotaModal((current) => (current?.job?.id === job.id
        ? { job, loading: false, data: null, error: requestError.message || "查询账号额度失败" }
        : current));
    }
  }

  async function toggleHalfPriceUsed(job, { inline = false } = {}) {
    if (!token || !job?.id) return null;
    const nextUsed = !job.halfPriceUsed;
    if (!inline) setError("");
    try {
      const data = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/halfprice-used`, {
        method: "POST",
        body: JSON.stringify({ used: nextUsed }),
      });
      setJobs((current) => current.map((row) => (
        row.id === job.id
          ? {
              ...row,
              halfPriceUsed: data.halfPriceUsed,
              halfPriceUsedAt: data.halfPriceUsedAt,
              ...(nextUsed && row.nurture ? { nurtureStatus: "stopped", nurtureNextKeepaliveAt: null, nurtureLastError: null } : {}),
            }
          : row
      )));
      return { ok: true, used: nextUsed };
    } catch (requestError) {
      const message = requestError.message || "更新已使用状态失败";
      if (!inline) setError(message);
      return { ok: false, message };
    }
  }

  async function shareHalfPriceJob(job, { inline = false } = {}) {
    if (!token || !job?.id) return null;
    if (!inline) setError("");
    try {
      const data = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/share`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const url = `${window.location.origin}${data.path}`;
      let copied = false;
      try {
        await copyTextToClipboard(url);
        copied = true;
      } catch {
        copied = false;
      }
      setShareBanner({ email: job.email, url, copied });
      return { ok: true, url, copied };
    } catch (requestError) {
      const message = requestError.message || "生成礼品卡链接失败";
      if (!inline) setError(message);
      return { ok: false, message };
    }
  }

  function locateTask(id) {
    setDebouncedQuery(id);
    setFilters({ query: id, range: "all", status: "", category: "all", batchKey: "" });
    setSelectedJobIds(new Set());
    setPage(1);
    setScreen("tasks");
  }

  function renderJob(job) {
    return (
      <React.Fragment key={job.id}>
        <JobRow
          job={job}
          onLocate={screen === "overview" ? () => locateTask(job.id) : undefined}
          token={token}
          expanded={expandedJobId === job.id}
          onToggleLogs={() => setExpandedJobId((current) => current === job.id ? null : job.id)}
          onError={setError}
          selected={selectedJobIds.has(job.id)}
          onToggleSelected={() => toggleJobSelection(job.id)}
          selectionSupported={Boolean(features.bulkActions)}
          smsProviderAvailable={smsProviderDefinitions.length > 0}
          sms688Automatic={Boolean(features.sms688Automatic)}
          gptpluschSmsAutomatic={Boolean(features.gptpluschSmsAutomatic)}
          smsProvider={activeSmsProvider}
          onUpload={() => uploadSelected([job.id], { inline: true })}
          onKeepalive={job.nurture && job.sessionReady ? () => triggerKeepalive([job.id], { inline: true }) : undefined}
          onNurtureAuthorize={job.nurture && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status) ? () => triggerNurtureAuthorize([job.id], { inline: true }) : undefined}
          onRefreshSubscription={job.sessionReady ? () => triggerSubscriptionRefresh([job.id], { inline: true }) : undefined}
          onQueryQuota={(job.sessionReady || job.canDownload) ? () => openQuotaDialog(job) : undefined}
          onOpenBillingPortal={job.nurture && job.sessionReady && (!job.nurtureSubscription || job.nurtureSubscription.isStripe) ? () => openBillingPortal(job, { inline: true }) : undefined}
          onToggleHalfPriceUsed={job.halfPriceMode ? () => toggleHalfPriceUsed(job, { inline: true }) : undefined}
          onShareHalfPrice={() => shareHalfPriceJob(job, { inline: true })}
          onEnablePool={(job.nurture && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) || (job.skipPool && !job.sessionOnly) ? () => openEnablePool([job]) : undefined}
          onMoveToNurture={(!job.nurture || job.halfPriceMode) && ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status) ? () => moveToNurture([job.id], { inline: true }) : undefined}
          sub2apiUploadAvailable={Boolean(features.sub2apiUpload && sub2apiSettings.baseUrl && sub2apiSettings.adminApiKey)}
          totpSetupAvailable={Boolean(features.totpSetup)}
          passwordAddAvailable={Boolean(features.passwordAdd)}
          emailChangeAvailable={Boolean(features.emailChange)}
          emailPoolAvailable={emailPool.available || 0}
          onEmailPoolChanged={() => { refreshEmailPool(); }}
          onJobUpdated={(updatedJob) => {
            if (!updatedJob?.id) return;
            setJobs((current) => current.map((item) => (item.id === updatedJob.id ? updatedJob : item)));
            setJobSelectionIndex((current) => current.map((item) => (
              item.id === updatedJob.id
                ? {
                    ...item,
                    email: updatedJob.email,
                    status: updatedJob.status,
                    lastOperationAt: updatedJob.lastOperationAt,
                    canChangeEmail: updatedJob.canChangeEmail,
                    emailRenamedFrom: updatedJob.emailRenamedFrom || null,
                  }
                : item
            )));
            refreshLinkedAccounts();
          }}
          forceReloginAvailable={Boolean(features.forceRelogin)}
          accountProxyUrl={accountProxyUrl}
          linkedAccountEnabled={Boolean(features.linkedAccounts)}
          linkedAccount={linkedAccountDetails[job.id]}
          linkedAccountLoading={linkedAccountLoading}
        />
        {expandedJobId === job.id && (
          <tr className="log-row">
            <td colSpan="8"><JobLogs token={token} jobId={job.id} /></td>
          </tr>
        )}
      </React.Fragment>
    );
  }

  const categoryCounts = useMemo(() => {
    if (serverFiltered && serverCategories) return serverCategories;
    const pool = allRows.filter((job) => accountCategory(job) === "pool").length;
    return { all: allRows.length, pool, local: allRows.length - pool };
  }, [serverFiltered, serverCategories, allRows]);
  const batchGroups = useMemo(
    () => (serverFiltered && serverBatchGroups ? serverBatchGroups : recentBatchGroups(allRows)),
    [serverFiltered, serverBatchGroups, allRows],
  );
  useEffect(() => {
    if (filters.batchKey && !batchGroups.some((group) => group.key === filters.batchKey)) {
      setFilters((current) => ({ ...current, batchKey: "" }));
    }
  }, [batchGroups, filters.batchKey]);
  function selectBatchGroup(group) {
    setSelectedJobIds(new Set(group.jobIds));
    setBulkActionsOpen(true);
  }
  const blockedJobIds = useMemo(() => {
    const ids = new Set(serverFiltered && Array.isArray(serverBlocked?.jobIds) ? serverBlocked.jobIds : []);
    const source = serverFiltered ? jobSelectionIndex : allRows;
    for (const job of source) {
      if (isBlockedJob(job, linkedAccountDetails[job.id])) ids.add(job.id);
    }
    return [...ids];
  }, [serverFiltered, serverBlocked, jobSelectionIndex, allRows, linkedAccountDetails]);
  const prevBlockedCountRef = useRef(0);
  useEffect(() => {
    const prev = prevBlockedCountRef.current;
    prevBlockedCountRef.current = blockedJobIds.length;
    if (screen === "tasks" && filters.status === "blocked" && prev > 0 && blockedJobIds.length === 0) {
      setFilters((current) => (current.status === "blocked" ? { ...current, status: "" } : current));
      setPage(1);
    }
  }, [screen, filters.status, blockedJobIds.length]);
  function resetListFilters() {
    setFilters((current) => ({ ...current, query: "", range: "all", status: "", category: "all", batchKey: "" }));
    setEmailFilter([]);
    setNurtureStatusFilter("");
    setNurtureTagFilter("");
    setExportStateFilter("");
    setHealthFilter("");
    setPromoFilter("");
    setUsedFilter("");
    setRenamedFilter("");
    setPage(1);
  }
  function selectAllBlockedJobs() {
    if (!blockedJobIds.length) return;
    setSelectedJobIds(new Set(blockedJobIds));
    setBulkActionsOpen(true);
  }
  const snapshotStatus = jobReadError ? "任务列表暂时不可用" : "正在读取任务列表…";
  const failedJobCount = jobSelectionIndex.filter(job => job.status === "failed").length;
  const taskSummary = hasJobSnapshot ? (
    <span className="task-summary-items">
      <span>共 {jobSelectionIndex.length} 条任务</span>
      <span>号池 {categoryCounts.pool}</span>
      <span>非号池 {categoryCounts.local}</span>
      <span>已完成 {stats.completed || 0} 条</span>
      <span>失败 {failedJobCount} 条</span>
    </span>
  ) : snapshotStatus;
  const nurtureSummary = hasJobSnapshot ? (
    <span className="task-summary-items">
      <span>共 {serverNurtureStats.total ?? jobSelectionIndex.length} 个养号</span>
      <span>保活正常 {serverNurtureStats.alive ?? 0}</span>
      <span>会话失效 {serverNurtureStats.expired ?? 0}</span>
      {serverNurtureStats.relogin > 0 && <span>自动重登中 {serverNurtureStats.relogin}</span>}
      <span>每 1 小时自动同步保活</span>
    </span>
  ) : snapshotStatus;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-block"><img className="journal-mark" src="/favicon.svg?v=journal" width="24" height="28" alt="" /><strong>toSub2</strong>
          {features.linkedAccounts && <button type="button" className="sync-entry" onClick={() => {
            setScreen("overview");
            requestAnimationFrame(() => syncSection.current?.focus());
          }} title={accountIssueCount ? `查看 ${accountIssueCount} 个待处理账号` : "查看同步状态"}>自动同步{accountIssueCount > 0 && <b>{accountIssueCount}</b>}</button>}
          {features.autoProxy && <button
            type="button"
            className={`sync-entry proxy-entry ${autoProxy.enabled && autoProxy.configured ? "" : "inactive"}`}
            onClick={openAutoProxySettings}
            disabled={!token}
            title={autoProxy.enabled && autoProxy.configured ? `已启用 711Proxy 自动代理（${autoProxyRegionLabel(autoProxy.region)} · 每次授权随机 IP）` : "配置 711Proxy 自动代理"}
          >
            {autoProxy.enabled && autoProxy.configured ? `自动代理 · ${autoProxyRegionLabel(autoProxy.region)}` : "自动代理"}
          </button>}
        </div>
        <button
          type="button"
          className="mobile-nav-toggle"
          aria-expanded={mobileNavOpen}
          aria-controls="workspace-nav"
          onClick={() => setMobileNavOpen((open) => !open)}
        >
          <Menu size={16} />
          <span>{pages[screen]}</span>
          <ChevronDown size={14} className={mobileNavOpen ? "open" : ""} />
        </button>
        {mobileNavOpen && <div className="mobile-nav-backdrop" onClick={() => setMobileNavOpen(false)} aria-hidden="true" />}
        <nav id="workspace-nav" className={`journal-nav${mobileNavOpen ? " mobile-open" : ""}`} aria-label="工作台">{Object.entries(pages).filter(([key]) => {
          if (key === "smsPool") return features.smsCdkPool;
          if (key === "nurture" || key === "halfprice") return Boolean(features.nurture);
          return key === "tasks" || (key === "pool" ? features.emailChange : features.linkedAccounts);
        }).map(([key,title]) =>
          <button
            key={key}
            data-screen={key}
            type="button"
            aria-current={screen === key ? "page" : undefined}
            onMouseEnter={() => prefetchScreen(key)}
            onMouseLeave={cancelPrefetchScreen}
            onFocus={() => prefetchScreen(key)}
            onClick={() => {
              cancelPrefetchScreen();
              if (key !== screen) {
                screenStateRef.current[screen] = {
                  page,
                  exportStateFilter,
                  healthFilter,
                  query: filters.query,
                  batchKey: filters.batchKey,
                  category: filters.category,
                };
                const restored = screenStateRef.current[key] || {};
                const nextQuery = restored.query || "";
                setSelectedJobIds(new Set());
                setPage(restored.page || 1);
                setExportStateFilter(restored.exportStateFilter || "");
                setHealthFilter(restored.healthFilter || "");
                setDebouncedQuery(nextQuery);
                setFilters((current) => ({
                  ...current,
                  query: nextQuery,
                  batchKey: restored.batchKey || "",
                  ...(key === "tasks" ? { category: restored.category || "all" } : {}),
                }));
              }
              setScreen(key);
              setMobileNavOpen(false);
              if (key === "pool") refreshEmailPool();
            }}
          >
            <span>{title}</span>
            {screen === key && ((key === "pool" && emailPoolBusy) || (key !== "pool" && key !== "smsPool" && jobsLoading)) && (
              <LoaderCircle size={12} className="spin nav-loading-icon" aria-hidden="true" />
            )}
          </button>)}</nav>
        <Profile />
        {(jobsLoading || (screen === "pool" && emailPoolBusy)) && (
          <div className="workspace-loading-bar" role="progressbar" aria-label="正在加载数据" />
        )}
      </header>

      <section className="workspace">
        <div className="journal-crumb">工作台 <span>/</span> {pages[screen]}</div>
        {screen === "smsPool" ? <SmsPool token={token} /> : <div className="section-heading">
          <div><h1>{pages[screen]}</h1><p>{screen === "tasks"
            ? taskSummary
            : screen === "nurture" ? nurtureSummary
            : screen === "halfprice" ? <span className="nurture-summary-inline"><span>半价账号 {serverNurtureStats?.total ?? 0}</span><span>已确认半价 {serverNurtureStats?.halfPriceEligible ?? 0}</span><span>保活正常 {serverNurtureStats?.alive ?? 0}</span><span>自动登录 → 查半价 → 换绑 → 清空会话保活</span></span>
            : screen === "overview" ? "账号调度状态与待处理事项" : screen === "usage" ? "当前托管账号的已有额度快照" : `可用邮箱 ${emailPool.available ?? "—"} 个`}</p></div>
          {screen === "pool" ? <button className="primary-button" onClick={() => { setEmailPoolError(""); setEmailPoolNotice(""); setEmailPoolOpen(true); }}><Plus size={16} />导入邮箱</button>
            : screen === "halfprice" ? <button className="primary-button batch-add-button" onClick={() => { setBatchError(""); setBatchHalfPrice(true); setBatchHalfPriceCheckOnly(true); setBatchNurture(true); setBatchAutoChangeEmail(false); setBatchClearOtherSessions(false); setBatchNurtureAuthorize(false); setBatchSkipPool(true); setBatchSessionOnly(true); setBatchOpen(true); }} disabled={!token}><ListPlus size={16} />批量导入半价号</button>
            : screen === "nurture" ? <button className="primary-button batch-add-button" onClick={() => { setBatchError(""); setBatchHalfPrice(false); setBatchNurture(true); setBatchSkipPool(true); setBatchSessionOnly(true); setBatchOpen(true); }} disabled={!token}><ListPlus size={16} />批量导入养号</button>
            : <button className="primary-button batch-add-button" onClick={() => { setBatchError(""); setBatchHalfPrice(false); setBatchNurture(false); setBatchOpen(true); }} disabled={!token}><ListPlus size={16} />批量添加任务</button>}
        </div>}
        {error && (
          <div className="global-error" role="alert">
            <CircleAlert size={17} />
            <span>{error}</span>
            <button type="button" onClick={() => setError("")} title="关闭"><X size={16} /></button>
          </div>
        )}
        {jobReadError && <div className="global-error" role="alert">
          <CircleAlert size={17} />
          <span>任务列表读取失败：{jobReadError}。{hasJobSnapshot && "当前显示上次读取结果。"}正在自动重试。</span>
        </div>}
        <section hidden={screen !== "overview"} className="journal-overview">
        {features.linkedAccounts && (
          <AccountSummary
            jobs={jobSelectionIndex}
            hasSnapshot={hasJobSnapshot}
            details={linkedAccountDetails}
            loading={linkedAccountLoading}
            error={linkedAccountError}
            updatedAt={linkedAccountUpdatedAt}
            onRefresh={refreshLinkedAccounts}
          />
        )}
          {screen === "overview" && <section className="overview-issues" aria-labelledby="overview-issues-title">
            <header className="overview-section-header">
              <h2 id="overview-issues-title">需要处理的账号 <small>{accountIssueCount || ""}</small></h2>
              {accountIssueCount > 6 && <button className="overview-link" type="button" aria-expanded={showAllIssues}
                aria-controls="overview-issue-list" onClick={() => setShowAllIssues(current => !current)}>
                {showAllIssues ? "收起列表" : `查看全部 ${accountIssueCount} 个`}
                {showAllIssues ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>}
            </header>
            {accountIssueCount > 0 ? <div id="overview-issue-list" className="table-frame journal-table view-cards">
              <table aria-label="待处理账号卡片"><tbody>{(showAllIssues ? issueRows : issueRows.slice(0, 6)).map(renderJob)}</tbody></table>
            </div> : <p className="overview-empty">{!hasJobSnapshot ? snapshotStatus : linkedAccountError ? "账号状态读取失败，请刷新账号状态。" :
              linkedAccountLoading || jobSelectionIndex.some(job => !linkedAccountDetails[job.id]) ? "正在读取账号状态…" : "暂无需要处理的账号"}</p>}
            {selectedJobIds.size > 0 && <button className="overview-link" type="button"
              onClick={() => { setFilters({ query: "", range: "all", status: "", category: "all", batchKey: "" }); setPage(1); setScreen("tasks"); }}>
              在授权任务中管理已选的 {selectedJobIds.size} 项 <ChevronRight size={14} />
            </button>}
          </section>}
          <section className="overview-systems" ref={syncSection} tabIndex={-1} aria-label="任务与同步">
            <h2>任务与同步</h2>
        <div className="summary" aria-label="任务统计">
          <span>进行中 <strong>{hasJobSnapshot ? (stats.active || 0) : "—"}</strong></span><span>排队中 <strong>{hasJobSnapshot ? (stats.queued || 0) : "—"}</strong></span>
          <span>待人工 <strong>{hasJobSnapshot ? (stats.waiting || 0) : "—"}</strong></span><span>已完成 <strong>{hasJobSnapshot ? (stats.completed || 0) : "—"}</strong></span>
        </div>

        <div className="provider-toolbar sub2api-toolbar" aria-label="Sub2API 配置与号池监控">
          <div className="provider-heading"><Send size={17} /><strong>Sub2API</strong></div>
          <span className="provider-name">{sub2apiSettings.baseUrl || "未配置后端"}</span>
          <span className={`provider-ready ${sub2apiSettings.adminApiKey ? "" : "incomplete"}`}>
            {sub2apiSettings.adminApiKey ? <Check size={14} /> : <CircleAlert size={14} />}
            {sub2apiSettings.adminApiKey
              ? `${sub2apiSettings.groupIds.length ? `已配置 · ${sub2apiSettings.groupIds.length} 个号池` : "已配置 · 默认号池"}${sub2apiSettings.proxyId ? " · 已指定代理" : ""}`
              : "未完成配置"}
          </span>
          {features.sub2apiMonitor && (
            <span className={`provider-ready monitor-ready ${sub2apiMonitorStatus.enabled ? "" : "incomplete"}`}>
              {sub2apiMonitorStatus.running
                ? <LoaderCircle className="spin" size={14} />
                : sub2apiMonitorStatus.enabled ? <ShieldCheck size={14} /> : <CircleAlert size={14} />}
              {sub2apiMonitorStatus.running
                ? "正在巡检"
                : sub2apiMonitorStatus.enabled
                  ? `号池监控已启用${sub2apiMonitorStatus.lastCheckAt ? ` · ${formatRelativeMonitorTime(sub2apiMonitorStatus.lastCheckAt)}` : ""}`
                  : "号池监控未启用"}
            </span>
          )}
          {features.sub2apiMonitor && sub2apiMonitorStatus.enabled && (
            <button
              type="button"
              className="icon-button monitor-check-button"
              onClick={checkSub2ApiMonitorNow}
              disabled={sub2apiMonitorChecking || sub2apiMonitorStatus.running}
              title="立即检查 Sub2API 异常账号"
            >
              <RefreshCw className={sub2apiMonitorChecking || sub2apiMonitorStatus.running ? "spin" : ""} size={16} />
            </button>
          )}
          <button type="button" className="secondary-button provider-settings-button" onClick={openSub2ApiSettings} disabled={!token}>
            <Settings2 size={16} />配置
          </button>
        </div>

        <div className="provider-toolbar account-proxy-toolbar" aria-label="代理 IP 配置">
          <div className="provider-heading"><Globe2 size={17} /><strong>代理 IP</strong></div>
          <div className="account-proxy-input">
            <label className="provider-field account-proxy-field" title="可选手动覆盖代理；支持 http://、https://、socks5:// 和 socks5h://，用户名包含 -sid- 或 -session- 时自动轮换；留空则使用 711Proxy 自动代理或本地 IP">
              <Globe2 size={15} aria-hidden="true" />
              <input
                value={accountProxyUrl}
                onChange={(event) => setAccountProxyUrl(event.target.value)}
                placeholder={autoProxy.enabled && autoProxy.configured ? "留空默认使用 711Proxy 自动代理（可填手动代理覆盖）" : "socks5h://用户名:密码@主机:端口"}
                spellCheck="false"
                aria-label="代理 IP 地址"
              />
            </label>
          </div>
          <span className={`provider-ready ${accountProxyUrl.trim() || (autoProxy.enabled && autoProxy.configured) ? "" : "incomplete"}`}>
            {accountProxyUrl.trim() || (autoProxy.enabled && autoProxy.configured) ? <Check size={14} /> : <CircleAlert size={14} />}
            {accountProxyUrl.trim()
              ? "已配置手动代理，优先使用"
              : (autoProxy.enabled && autoProxy.configured
                ? `已启用 711Proxy（${autoProxyRegionLabel(autoProxy.region)} · 随机 IP）`
                : "未配置，使用本地 IP")}
          </span>
          {features.autoProxy && (
            <button
              type="button"
              className="secondary-button provider-settings-button"
              onClick={openAutoProxySettings}
              disabled={!token}
            >
              <Settings2 size={15} />711Proxy 自动代理
            </button>
          )}
          <a
            className="provider-external-link"
            href="https://docs.711proxy.com/cn/dai-li-chan-pin/dong-tai-zhu-zhai-dai-li-ip/ru-he-shi-yong-nin-de-dong-tai-zhu-zhai-dai-li-ip"
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink size={13} aria-hidden="true" />
            711Proxy 文档
          </a>
        </div>

          </section>
        </section>
        {/* journal-usage-panel */}
        {screen === "pool" && <PoolList pool={emailPool} selected={emailPoolSelected} setSelected={setEmailPoolSelected} busy={emailPoolBusy} notice={emailPoolNotice} error={emailPoolError} remove={removePool} pickup={pickupPool} useEmail={usePoolEmail} refresh={() => refreshEmailPool()} />}
        {uploadNotice && (
          <div className="global-success" role="status">
            <Check size={17} />
            <span>{uploadNotice}</span>
            <button type="button" onClick={() => setUploadNotice("")} title="关闭"><X size={16} /></button>
          </div>
        )}
        {shareBanner && (
          <div className="gift-share-banner" role="status">
            <Gift size={16} />
            <div className="gift-share-banner-body">
              <strong>{shareBanner.email} 的礼品卡链接</strong>
              <code>{shareBanner.url}</code>
            </div>
            <div className="gift-share-banner-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={async () => {
                  try {
                    await copyTextToClipboard(shareBanner.url);
                    setShareBanner((prev) => prev ? { ...prev, copied: true } : null);
                  } catch {}
                }}
              >
                {shareBanner.copied ? <Check size={14} /> : <Copy size={14} />}
                {shareBanner.copied ? "已复制链接" : "复制链接"}
              </button>
              <a className="primary-button gift-share-open-link" href={shareBanner.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={14} />打开礼品卡
              </a>
              <button type="button" className="icon-button" onClick={() => setShareBanner(null)} title="关闭"><X size={15} /></button>
            </div>
          </div>
        )}

        {(screen === "tasks" || isNurtureScreen) && <>
          {screen === "tasks" && <CategoryTabs value={filters.category} counts={categoryCounts} onChange={(value) => changeFilter("category", value)} />}
          <div className="quick-state-filter" role="group" aria-label="快捷状态筛选">
            <button
              type="button"
              className={`quick-state-chip${!exportStateFilter && !healthFilter && !usedFilter && !renamedFilter ? " active" : ""}`}
              aria-pressed={!exportStateFilter && !healthFilter && !usedFilter && !renamedFilter}
              onClick={() => { setExportStateFilter(""); setHealthFilter(""); setUsedFilter(""); setRenamedFilter(""); setPage(1); }}
            >
              <span>全部</span>
              {serverQuickCounts && <span className="tab-count">{serverQuickCounts.all ?? 0}</span>}
            </button>
            <button
              type="button"
              className={`quick-state-chip${exportStateFilter === "unexported" ? " active" : ""}`}
              aria-pressed={exportStateFilter === "unexported"}
              onClick={() => { setExportStateFilter((current) => current === "unexported" ? "" : "unexported"); setPage(1); }}
            >
              <span>未导出</span>
              {serverQuickCounts && <span className="tab-count">{serverQuickCounts.unexported ?? 0}</span>}
            </button>
            <button
              type="button"
              className={`quick-state-chip alive${healthFilter === "alive" ? " active" : ""}`}
              aria-pressed={healthFilter === "alive"}
              onClick={() => { setHealthFilter((current) => current === "alive" ? "" : "alive"); setPage(1); }}
            >
              <span>存活账号</span>
              {serverQuickCounts && <span className="tab-count">{serverQuickCounts.alive ?? 0}</span>}
            </button>
            <button
              type="button"
              className={`quick-state-chip dead${healthFilter === "dead" ? " active" : ""}`}
              aria-pressed={healthFilter === "dead"}
              onClick={() => { setHealthFilter((current) => current === "dead" ? "" : "dead"); setPage(1); }}
            >
              <span>失活账号</span>
              {serverQuickCounts && <span className="tab-count">{serverQuickCounts.dead ?? 0}</span>}
            </button>
            {screen === "halfprice" && (
              <>
                <span className="quick-filter-divider" aria-hidden="true" />
                <button
                  type="button"
                  className={`quick-state-chip${usedFilter === "unused" ? " active" : ""}`}
                  aria-pressed={usedFilter === "unused"}
                  onClick={() => { setUsedFilter((current) => current === "unused" ? "" : "unused"); setPage(1); }}
                >
                  <span>未使用</span>
                  <span className="tab-count">{serverNurtureStats?.unused ?? 0}</span>
                </button>
                <button
                  type="button"
                  className={`quick-state-chip used${usedFilter === "used" ? " active" : ""}`}
                  aria-pressed={usedFilter === "used"}
                  onClick={() => { setUsedFilter((current) => current === "used" ? "" : "used"); setPage(1); }}
                >
                  <span>已使用</span>
                  <span className="tab-count">{serverNurtureStats?.used ?? 0}</span>
                </button>
              </>
            )}
            <span className="quick-filter-divider" aria-hidden="true" />
            <button
              type="button"
              className={`quick-state-chip renamed${renamedFilter === "renamed" ? " active" : ""}`}
              aria-pressed={renamedFilter === "renamed"}
              onClick={() => { setRenamedFilter((current) => current === "renamed" ? "" : "renamed"); setPage(1); }}
            >
              <span>已换绑邮箱</span>
              <span className="tab-count">{serverQuickCounts?.renamed ?? serverNurtureStats?.renamed ?? 0}</span>
            </button>
            <button
              type="button"
              className={`quick-state-chip unrenamed${renamedFilter === "unrenamed" ? " active" : ""}`}
              aria-pressed={renamedFilter === "unrenamed"}
              onClick={() => { setRenamedFilter((current) => current === "unrenamed" ? "" : "unrenamed"); setPage(1); }}
            >
              <span>未换绑邮箱</span>
              <span className="tab-count">{serverQuickCounts?.unrenamed ?? serverNurtureStats?.unrenamed ?? 0}</span>
            </button>
          </div>
          {screen === "halfprice" && (
            <div className="batch-color-filter halfprice-promo-filter" role="group" aria-label="半价活动筛选">
              <span className="batch-color-label">半价活动</span>
              <div className="batch-color-chips">
                <button
                  type="button"
                  className="batch-color-chip"
                  aria-pressed={!promoFilter}
                  onClick={() => { setPromoFilter(""); setPage(1); }}
                >
                  <span>全部活动</span>
                  <span className="tab-count">{serverNurtureStats?.total ?? 0}</span>
                </button>
                <button
                  type="button"
                  className="batch-color-chip promo-chip"
                  aria-pressed={promoFilter === "any"}
                  onClick={() => { setPromoFilter(promoFilter === "any" ? "" : "any"); setPage(1); }}
                >
                  <span>全部半价</span>
                  <span className="tab-count">{serverNurtureStats?.promoCounts?.any ?? 0}</span>
                </button>
                <button
                  type="button"
                  className="batch-color-chip promo-chip"
                  aria-pressed={promoFilter === "1m"}
                  onClick={() => { setPromoFilter(promoFilter === "1m" ? "" : "1m"); setPage(1); }}
                >
                  <span>1个月半价</span>
                  <span className="tab-count">{serverNurtureStats?.promoCounts?.m1 ?? 0}</span>
                </button>
                <button
                  type="button"
                  className="batch-color-chip promo-chip"
                  aria-pressed={promoFilter === "2m"}
                  onClick={() => { setPromoFilter(promoFilter === "2m" ? "" : "2m"); setPage(1); }}
                >
                  <span>2个月半价</span>
                  <span className="tab-count">{serverNurtureStats?.promoCounts?.m2 ?? 0}</span>
                </button>
                <button
                  type="button"
                  className="batch-color-chip promo-chip"
                  aria-pressed={promoFilter === "3m"}
                  onClick={() => { setPromoFilter(promoFilter === "3m" ? "" : "3m"); setPage(1); }}
                >
                  <span>3个月半价</span>
                  <span className="tab-count">{serverNurtureStats?.promoCounts?.m3 ?? 0}</span>
                </button>
                {(serverNurtureStats?.promoCounts?.other ?? 0) > 0 && (
                  <button
                    type="button"
                    className="batch-color-chip promo-chip"
                    aria-pressed={promoFilter === "other"}
                    onClick={() => { setPromoFilter(promoFilter === "other" ? "" : "other"); setPage(1); }}
                  >
                    <span>其他半价</span>
                    <span className="tab-count">{serverNurtureStats?.promoCounts?.other ?? 0}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="batch-color-chip"
                  aria-pressed={promoFilter === "none"}
                  onClick={() => { setPromoFilter(promoFilter === "none" ? "" : "none"); setPage(1); }}
                >
                  <span>无半价</span>
                  <span className="tab-count">{serverNurtureStats?.promoCounts?.none ?? 0}</span>
                </button>
                {(serverNurtureStats?.promoCounts?.unknown ?? 0) > 0 && (
                  <button
                    type="button"
                    className="batch-color-chip"
                    aria-pressed={promoFilter === "unknown"}
                    onClick={() => { setPromoFilter(promoFilter === "unknown" ? "" : "unknown"); setPage(1); }}
                  >
                    <span>待查验</span>
                    <span className="tab-count">{serverNurtureStats?.promoCounts?.unknown ?? 0}</span>
                  </button>
                )}
              </div>
            </div>
          )}
          {(isNurtureScreen || filters.category !== "pool") && (
            <BatchColorFilter
              groups={batchGroups}
              value={filters.batchKey}
              onChange={(value) => changeFilter("batchKey", value)}
              onSelectGroup={features.bulkActions ? selectBatchGroup : undefined}
            />
          )}
          {isNurtureScreen && serverNurtureTags.length > 0 && (
            <div className="batch-color-filter nurture-tag-filter" role="group" aria-label="养号标签筛选">
              <span className="batch-color-label">标签筛选</span>
              <div className="batch-color-chips">
                <button
                  type="button"
                  className="batch-color-chip"
                  aria-pressed={!nurtureTagFilter}
                  onClick={() => { setNurtureTagFilter(""); setPage(1); }}
                >
                  全部标签
                </button>
                {serverNurtureTags.map((item) => (
                  <button
                    key={item.tag}
                    type="button"
                    className="batch-color-chip"
                    aria-pressed={nurtureTagFilter === item.tag}
                    onClick={() => { setNurtureTagFilter(nurtureTagFilter === item.tag ? "" : item.tag); setPage(1); }}
                  >
                    <span>{item.tag}</span>
                    <span className="tab-count">{item.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {screen === "tasks" && blockedJobIds.length > 0 && (
            <div className="blocked-cleanup-bar" role="region" aria-label="已封禁账号快捷筛选与清理">
              <button
                type="button"
                className={`blocked-filter-chip${filters.status === "blocked" ? " active" : ""}`}
                aria-pressed={filters.status === "blocked"}
                onClick={() => changeFilter("status", filters.status === "blocked" ? "" : "blocked")}
              >
                <Ban size={13} aria-hidden="true" />
                <span>已封禁 / 待清理</span>
                <span className="tab-count">{blockedJobIds.length}</span>
              </button>
              {filters.status === "blocked" && features.bulkActions && (
                <button type="button" className="blocked-select-all" onClick={selectAllBlockedJobs}>
                  <Check size={13} aria-hidden="true" />
                  全选待清理（{blockedJobIds.length}）
                </button>
              )}
              <span className="blocked-cleanup-hint">选中后可点击“批量删除”，按需勾选联动清理 Sub2API 关联账号</span>
            </div>
          )}
          {isNurtureScreen ? (
            <NurtureTools
              query={filters.query}
              nurtureStatus={nurtureStatusFilter}
              sort={filters.sort}
              onQueryChange={(value) => changeFilter("query", value)}
              onNurtureStatusChange={(value) => { setNurtureStatusFilter(value); setPage(1); }}
              onSortChange={(value) => changeFilter("sort", value)}
              view={view}
              setView={setPreferredView}
            />
          ) : (
            <TaskTools {...filters} change={changeFilter} view={view} setView={setPreferredView} />
          )}
        {features.bulkActions && jobs.length > 0 && (
          <div className={`selection-toolbar${selectedJobIds.size ? " has-selection" : " no-selection"}`}>
            <div className="selection-toolbar-main">
              <div className="selection-summary">
                {selectedJobIds.size ? (
                  <>
                    <span className="selection-count-badge">已选 <strong>{selectedJobIds.size}</strong> 项</span>
                    {downloadableSelectedCount > 0 && (
                      <span className="selection-meta-count">可下载 {downloadableSelectedCount}</span>
                    )}
                  </>
                ) : (
                  <span className="selection-page-count">当前页 {jobs.length} 条</span>
                )}
                <button type="button" className="selection-text-button" onClick={toggleAllOnPage} disabled={allPageSelected || !pageJobIds.length}>
                  本页全选
                </button>
                {!!selectedJobIds.size && (
                  <button type="button" className="selection-text-button selection-clear-button" onClick={() => setSelectedJobIds(new Set())}>
                    清除选择
                  </button>
                )}
                {toolbarFeedback && <span className="inline-action-pill" role="status"><Check size={12} />{toolbarFeedback}</span>}
              </div>
              <div className="bulk-actions">
                {features.cancelAll && Boolean(stats.active || stats.queued || stats.waiting) && (
                  <button
                    type="button"
                    className="stop-all-button"
                    onClick={cancelAllRunningJobs}
                    disabled={!(stats.active || stats.queued || stats.waiting) || Boolean(batchAction)}
                  >
                    {batchAction === "cancel-all" ? <LoaderCircle className="spin" size={15} /> : <Ban size={15} />}
                    停止全部
                  </button>
                )}
                {!!selectedJobIds.size && (
                  <>
                    {features.emailChange && changeEmailEligibleSelected.length > 0 && (
                      <button
                        type="button"
                        className="secondary-button bulk-button bulk-accent-blue"
                        onClick={openBatchChangeEmail}
                        disabled={Boolean(batchAction)}
                        title="从邮箱池按顺序分配新邮箱并排队批量换绑"
                      >
                        {batchAction === "change-email" ? <LoaderCircle className="spin" size={15} /> : <Mail size={15} />}
                        <span>换绑邮箱</span>
                        <em className="bulk-count-chip">{changeEmailEligibleSelected.length}</em>
                      </button>
                    )}
                    {authorizePhoneEligibleSelected.length > 0 && (
                      <button
                        type="button"
                        className="secondary-button bulk-button bulk-accent-emerald"
                        onClick={() => triggerNurtureAuthorize(authorizePhoneEligibleSelected.map((job) => job.id), { confirmBatch: true })}
                        disabled={Boolean(batchAction)}
                        title="批量执行 Codex OAuth 授权并自动绑定手机号"
                      >
                        {batchAction === "nurture-authorize" ? <LoaderCircle className="spin" size={15} /> : <Smartphone size={15} />}
                        <span>授权 / 绑手机</span>
                        <em className="bulk-count-chip">{authorizePhoneEligibleSelected.length}</em>
                      </button>
                    )}
                    {features.sourceExport && (
                      <>
                        <span className="bulk-divider" aria-hidden="true" />
                        <button
                          type="button"
                          className="secondary-button bulk-button bulk-copy-button"
                          onClick={copySelectedCredentials}
                          disabled={!selectedJobIds.size || Boolean(batchAction)}
                          title="一行一个 邮箱----密码----2FA密钥----取码地址 复制到剪贴板，并自动打上“已导出”标签"
                        >
                          {batchAction === "copy-credentials" ? <LoaderCircle className="spin" size={15} /> : <Copy size={15} />}
                          <span>复制账密</span>
                        </button>
                        <button
                          type="button"
                          className="secondary-button bulk-button bulk-copy-button"
                          onClick={copySelectedRawForSms}
                          disabled={!selectedJobIds.size || Boolean(batchAction)}
                          title="一行一个按 邮箱----密码----2FA密钥----邮箱URL（含手动代理时追加）复制到剪贴板，不标记“已导出”"
                        >
                          {batchAction === "copy-sms" ? <LoaderCircle className="spin" size={15} /> : <Smartphone size={15} />}
                          <span>复制去接码</span>
                        </button>
                      </>
                    )}
                    <button type="button" className="download-button bulk-button" onClick={downloadSelected} disabled={!canDownloadSelected || Boolean(batchAction)}>
                      {batchAction === "download" ? <LoaderCircle className="spin" size={15} /> : <Download size={15} />}
                      <span>批量下载</span>
                      {downloadableSelectedCount > 0 && <em className="bulk-count-chip on-primary">{downloadableSelectedCount}</em>}
                    </button>
                    <span className="bulk-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className={`bulk-more-toggle${bulkActionsOpen ? " active" : ""}`}
                      aria-expanded={bulkActionsOpen}
                      aria-controls="bulk-advanced-actions"
                      onClick={() => setBulkActionsOpen((current) => !current)}
                    >
                      {bulkActionsOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                      <span>{bulkActionsOpen ? "收起更多操作" : "更多批量操作"}</span>
                    </button>
                    <button type="button" className="delete-button bulk-button" onClick={deleteSelected} disabled={!selectedJobIds.size || Boolean(batchAction)}>
                      {batchAction === "delete" ? <LoaderCircle className="spin" size={15} /> : <Trash2 size={15} />}
                      <span>批量删除</span>
                    </button>
                  </>
                )}
              </div>
            </div>
            {!!selectedJobIds.size && (
              <div id="bulk-advanced-actions" className={`bulk-advanced-actions${bulkActionsOpen ? " open" : ""}`}>
                {(features.sourceExport || enablePoolEligibleSelected.length > 0 || features.sub2apiUpload) && (
                  <div className="bulk-drawer-group">
                    <span className="bulk-drawer-label">导出与号池</span>
                    <div className="bulk-drawer-buttons">
                      {features.sourceExport && (
                        <button type="button" className="secondary-button bulk-button" onClick={() => exportSelectedSource("account")} disabled={!selectedJobIds.size || Boolean(batchAction)} title="按 邮箱----密码----2FA密钥----取码地址 格式导出（不含代理）">
                          <FileText size={14} />导出账号
                        </button>
                      )}
                      {features.sourceExport && (
                        <button type="button" className="secondary-button bulk-button" onClick={() => exportSelectedSource()} disabled={!selectedJobIds.size || Boolean(batchAction)}>
                          {batchAction === "source" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                          导出原始信息
                        </button>
                      )}
                      {enablePoolEligibleSelected.length > 0 && (
                        <button
                          type="button"
                          className="secondary-button bulk-button bulk-primary-action"
                          onClick={() => openEnablePool(enablePoolEligibleSelected, selectedJobs.length - enablePoolEligibleSelected.length)}
                          disabled={Boolean(batchAction)}
                        >
                          <Send size={14} />
                          批量转入号池（{enablePoolEligibleSelected.length}）
                        </button>
                      )}
                      {moveToNurtureEligibleSelected.length > 0 && (
                        <button
                          type="button"
                          className="secondary-button bulk-button"
                          onClick={() => moveToNurture(moveToNurtureEligibleSelected.map((job) => job.id))}
                          disabled={Boolean(batchAction)}
                        >
                          {batchAction === "move-to-nurture" ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}
                          批量转入养号（{moveToNurtureEligibleSelected.length}）
                        </button>
                      )}
                      {features.sub2apiUpload && (
                        <button type="button" className="secondary-button bulk-button" onClick={() => uploadSelected([...selectedJobIds])} disabled={!canUploadSelected || Boolean(batchAction)}>
                          {batchAction === "upload" ? <LoaderCircle className="spin" size={14} /> : <Send size={14} />}
                          上传到 Sub2API
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {((isNurtureScreen && keepaliveEligibleSelected.length > 0) || subscriptionEligibleSelected.length > 0) && (
                  <div className="bulk-drawer-group">
                    <span className="bulk-drawer-label">状态维护</span>
                    <div className="bulk-drawer-buttons">
                      {isNurtureScreen && keepaliveEligibleSelected.length > 0 && (
                        <button
                          type="button"
                          className="secondary-button bulk-button"
                          onClick={() => triggerKeepalive(keepaliveEligibleSelected.map((job) => job.id))}
                          disabled={Boolean(batchAction)}
                        >
                          {batchAction === "keepalive" ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                          立即保活（{keepaliveEligibleSelected.length}）
                        </button>
                      )}
                      {subscriptionEligibleSelected.length > 0 && (
                        <button
                          type="button"
                          className="secondary-button bulk-button"
                          onClick={() => triggerSubscriptionRefresh(subscriptionEligibleSelected.map((job) => job.id))}
                          disabled={Boolean(batchAction)}
                        >
                          {batchAction === "subscription" ? <LoaderCircle className="spin" size={14} /> : <FileText size={14} />}
                          刷新订阅（{subscriptionEligibleSelected.length}）
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="bulk-drawer-group">
                  <span className="bulk-drawer-label">登录与安全</span>
                  <div className="bulk-drawer-buttons">
                    <button type="button" className="secondary-button bulk-button" onClick={reauthorizeSelected} disabled={!canReauthorizeSelected || Boolean(batchAction)}>
                      {batchAction === "reauthorize" ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                      批量重新授权
                    </button>
                    {features.forceRelogin && (
                      <button type="button" className="secondary-button bulk-button" onClick={forceReloginSelected} disabled={!canForceReloginSelected || Boolean(batchAction)}>
                        {batchAction === "relogin" ? <LoaderCircle className="spin" size={14} /> : <LogIn size={14} />}
                        批量重新登录并授权
                      </button>
                    )}
                    {features.totpSetup && (
                      <button type="button" className="secondary-button bulk-button" onClick={setupTotpSelected} disabled={!canSetupTotpSelected || Boolean(batchAction)}>
                        {batchAction === "setup-2fa" ? <LoaderCircle className="spin" size={14} /> : <ShieldCheck size={14} />}
                        批量设置 2FA
                      </button>
                    )}
                    {features.passwordAdd && (
                      <button type="button" className="secondary-button bulk-button" onClick={addPasswordSelected} disabled={!canAddPasswordSelected || Boolean(batchAction)}>
                        {batchAction === "add-password" ? <LoaderCircle className="spin" size={14} /> : <KeyRound size={14} />}
                        批量添加密码
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        <div className={`table-frame journal-table view-${view}${screen === "halfprice" ? " halfprice-table" : ""}${jobsLoading ? " is-loading" : ""}`} aria-busy={jobsLoading || undefined}>
          {jobsLoading && <div className="table-loading-bar" aria-hidden="true" />}
          <table>
            <thead>
              <tr>
                <th className="select-heading">
                  <input
                    type="checkbox"
                    checked={allPageSelected}
                    onChange={toggleAllOnPage}
                    disabled={!features.bulkActions || !pageJobIds.length}
                    aria-label="选择当前页全部任务"
                  />
                </th>
                <th>账号</th><th>登录方式</th><th>任务状态</th><th>{isNurtureScreen ? "保活状态" : "号池状态"}</th><th>最近操作</th><th>时间</th>
                <th className="actions-heading">操作</th>
              </tr>
            </thead>
            <TaskBody cards={view === "cards"}>
              {!hasJobSnapshot && <tr><td colSpan="8" role="status">{snapshotStatus}</td></tr>}
              {screenLoading && <SkeletonRows count={5} />}
              {!screenLoading && hasJobSnapshot && !jobs.length && (
                <EmptyState
                  nurture={screen === "nurture"}
                  halfprice={screen === "halfprice"}
                  filtered={Boolean(emailFilter.length || filters.query || (isNurtureScreen ? (nurtureStatusFilter || nurtureTagFilter || promoFilter || usedFilter) : filters.status) || renamedFilter || filters.range !== "all" || (screen === "tasks" && filters.category !== "all") || filters.batchKey || exportStateFilter || healthFilter)}
                  onResetFilters={resetListFilters}
                />
              )}
              {!screenLoading && jobs.map(renderJob)}
            </TaskBody>
          </table>
        </div>
        {features.pagination && totalPages > 1 && (
          <nav className="pagination" aria-label="任务分页">
            <button type="button" className="icon-button" onClick={() => setPage(currentPage - 1)} disabled={currentPage <= 1 || jobsLoading} title="上一页">
              <ChevronLeft size={17} />
            </button>
            <span className="pagination-status">
              {jobsLoading && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
              第 <strong>{currentPage}</strong> / {totalPages} 页
            </span>
            <button type="button" className="icon-button" onClick={() => setPage((current) => Math.min(totalPages, current + 1))} disabled={currentPage >= totalPages || jobsLoading} title="下一页">
              <ChevronRight size={17} />
            </button>
          </nav>
        )}
        </>}
        <footer className="journal-footer">toSub2　/　管理控制台</footer>
      </section>
      {smsSettingsOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSmsSettingsOpen(false);
        }}>
          <form className="batch-dialog sms-settings-dialog" onSubmit={saveSmsSettings} role="dialog" aria-modal="true" aria-labelledby="sms-settings-title">
            <div className="dialog-header">
              <div>
                <h2 id="sms-settings-title">接码平台配置</h2>
                <span>配置保存在当前浏览器</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setSmsSettingsOpen(false)} title="关闭">
                <X size={18} />
              </button>
            </div>

            <div className="provider-tabs" role="tablist" aria-label="选择接码平台">
              {smsProviderDefinitions.map((provider) => (
                <button
                  key={provider.id}
                  type="button"
                  role="tab"
                  aria-selected={draftSmsProvider.id === provider.id}
                  className={draftSmsProvider.id === provider.id ? "active" : ""}
                  onClick={() => {
                    setSmsSettingsDraft((current) => withSmsProviderDefaults(smsProviderDefinitions, {
                      ...current,
                      selectedProviderId: provider.id,
                    }));
                    setSmsSettingsError("");
                  }}
                >
                  {provider.name}
                </button>
              ))}
            </div>

            {draftSmsProvider.definition && (
              <div className="provider-config-section">
                <div className="provider-description-row">
                  <div className="provider-description">{draftSmsProvider.definition.description}</div>
                  {SMS_PROVIDER_EXTERNAL_LINKS[draftSmsProvider.id] && (
                    <a
                      className="provider-external-link"
                      href={SMS_PROVIDER_EXTERNAL_LINKS[draftSmsProvider.id].href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      {SMS_PROVIDER_EXTERNAL_LINKS[draftSmsProvider.id].label}
                    </a>
                  )}
                </div>
                <div className="provider-config-grid">
                  {draftSmsProvider.definition.fields.filter((field) => field.type !== "hidden").map((field) => (
                    <label key={field.key} className={`settings-field ${["price-select", "textarea"].includes(field.type) ? "wide-settings-field" : ""}`}>
                      <span>{field.label}</span>
                      {field.type === "price-select" ? (
                        <div className="price-select-row">
                          <div className="price-select-box">
                            <Settings2 size={15} />
                            <select
                              value={draftSmsProvider.config.country || ""}
                              onChange={(event) => {
                                const selected = smsNumberOptions.find((option) => option.country === event.target.value);
                                if (!selected) return;
                                updateSmsProviderConfig(draftSmsProvider.id, {
                                  country: selected.country,
                                  maxPrice: String(selected.price),
                                  countryLabel: formatSmsCountryName(selected),
                                });
                              }}
                              disabled={!smsNumberOptions.length || smsOptionsLoading}
                              aria-label="SMSBower 国家与价格"
                            >
                              {!smsNumberOptions.length && (
                                <option value={draftSmsProvider.config.country || ""}>
                                  {smsOptionsLoading ? "正在查询实时价格..." : "请先查询实时价格"}
                                </option>
                              )}
                              {smsNumberOptions.map((option) => (
                                <option key={option.country} value={option.country}>{formatSmsPriceOption(option)}</option>
                              ))}
                            </select>
                          </div>
                          <button
                            type="button"
                            className="price-refresh-button"
                            onClick={() => loadSmsNumberOptions()}
                            disabled={smsOptionsLoading || !draftSmsProvider.config.apiKey}
                          >
                            {smsOptionsLoading ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
                            {smsOptionsLoading ? "查询中" : "查询价格"}
                          </button>
                        </div>
                      ) : field.type === "textarea" ? (
                        <textarea
                          className="settings-textarea"
                          value={draftSmsProvider.config[field.key] || ""}
                          onChange={(event) => updateSmsProviderConfig(draftSmsProvider.id, { [field.key]: event.target.value })}
                          placeholder={field.placeholder}
                          rows="8"
                          autoComplete="off"
                          spellCheck="false"
                        />
                      ) : (
                        <div>
                          {field.type === "password" ? <KeyRound size={15} /> : <Settings2 size={15} />}
                          <input
                            type={field.type || "text"}
                            value={draftSmsProvider.config[field.key] || ""}
                            onChange={(event) => updateSmsProviderConfig(draftSmsProvider.id, { [field.key]: event.target.value })}
                            placeholder={field.placeholder}
                            autoComplete="off"
                            spellCheck="false"
                          />
                        </div>
                      )}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {smsSettingsError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{smsSettingsError}</div>}
            <div className="dialog-footer">
              <button type="button" className="cancel-button" onClick={() => setSmsSettingsOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={!draftSmsProvider.definition}>
                <Check size={17} />保存配置
              </button>
            </div>
          </form>
        </div>
      )}
      {mailRequestSettingsOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !mailRequestSettingsSaving) setMailRequestSettingsOpen(false);
        }}>
          <form className="batch-dialog mail-request-settings-dialog" onSubmit={saveMailRequestSettings} role="dialog" aria-modal="true" aria-labelledby="mail-request-settings-title">
            <div className="dialog-header">
              <div>
                <h2 id="mail-request-settings-title">邮件 API 请求配置</h2>
                <span>配置保存在当前浏览器，请求内容不会写入任务日志</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setMailRequestSettingsOpen(false)} disabled={mailRequestSettingsSaving} title="关闭">
                <X size={18} />
              </button>
            </div>

            <div className="provider-tabs mail-method-tabs" role="tablist" aria-label="邮件 API 请求方式">
              {["GET", "POST"].map((method) => (
                <button
                  key={method}
                  type="button"
                  role="tab"
                  aria-selected={mailRequestSettingsDraft.method === method}
                  className={mailRequestSettingsDraft.method === method ? "active" : ""}
                  onClick={() => setMailRequestSettingsDraft((current) => ({ ...current, method }))}
                >
                  {method}
                </button>
              ))}
            </div>

            <div className="provider-config-grid mail-request-config-grid">
              {mailRequestSettingsDraft.method === "POST" && (
                <label className="settings-field wide-settings-field">
                  <span className="mail-request-url-label">
                    统一 POST 请求 URL
                    <small>必填</small>
                  </span>
                  <input
                    className="mail-request-url-input"
                    type="url"
                    value={mailRequestSettingsDraft.url}
                    onChange={(event) => setMailRequestSettingsDraft((current) => ({ ...current, url: event.target.value }))}
                    placeholder="https://mail.example/api/messages"
                    autoComplete="off"
                    spellCheck="false"
                  />
                  <small>每个账号自己的请求体请在批量添加账号时一并导入</small>
                </label>
              )}
              <label className="settings-field wide-settings-field">
                <span>请求头 JSON</span>
                <textarea
                  className="settings-textarea"
                  value={mailRequestSettingsDraft.headersText}
                  onChange={(event) => setMailRequestSettingsDraft((current) => ({ ...current, headersText: event.target.value }))}
                  placeholder={'{"Authorization":"Bearer ...","Referer":"https://mail.example/"}'}
                  rows="7"
                  autoComplete="off"
                  spellCheck="false"
                />
              </label>
            </div>

            {mailRequestSettingsError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{mailRequestSettingsError}</div>}
            <div className="dialog-footer">
              <button type="button" className="cancel-button" onClick={() => setMailRequestSettingsOpen(false)} disabled={mailRequestSettingsSaving}>取消</button>
              <button type="submit" className="primary-button" disabled={mailRequestSettingsSaving || !token}>
                {mailRequestSettingsSaving ? <LoaderCircle className="spin" size={17} /> : <Check size={17} />}
                保存配置
              </button>
            </div>
          </form>
        </div>
      )}
      {autoProxyOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !autoProxyBusy) setAutoProxyOpen(false);
        }}>
          <form className="batch-dialog sub2api-settings-dialog auto-proxy-dialog" onSubmit={saveAutoProxySettings} role="dialog" aria-modal="true" aria-labelledby="auto-proxy-settings-title">
            <div className="dialog-header">
              <div>
                <h2 id="auto-proxy-settings-title">711Proxy 自动代理配置</h2>
                <span>动态住宅代理 · 支持日本（JP）/ 美国（US），每次授权自动分配独立随机 IP</span>
              </div>
              <button type="button" className="icon-button" onClick={() => !autoProxyBusy && setAutoProxyOpen(false)} disabled={autoProxyBusy} title="关闭"><X size={18} /></button>
            </div>
            <div className="provider-config-grid sub2api-config-grid auto-proxy-config-grid">
              <label className="settings-field wide-settings-field sub2api-monitor-toggle auto-proxy-enable-toggle">
                <input
                  type="checkbox"
                  checked={Boolean(autoProxyDraft.enabled)}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, enabled: event.target.checked }))}
                />
                <span>
                  <span className="auto-proxy-toggle-head">
                    <strong>启用 711Proxy 自动代理</strong>
                    <em className={`auto-proxy-state-pill ${autoProxyDraft.enabled ? "on" : "off"}`}>
                      {autoProxyDraft.enabled ? "已开启" : "已停用"}
                    </em>
                  </span>
                  <small>手动授权、重新授权与后台 401 自动重授权均默认生效；单次授权内固定同一 IP，风控自动换新 IP</small>
                </span>
              </label>

              <div className="auto-proxy-paste-card wide-settings-field">
                <label className="auto-proxy-paste-label" htmlFor="auto-proxy-paste-input">
                  <span>快速粘贴代理字符串（可选）</span>
                  <small>自动提取主机、端口、子账户与密码</small>
                </label>
                <div className="auto-proxy-paste-row">
                  <input
                    id="auto-proxy-paste-input"
                    type="text"
                    value={autoProxyPaste}
                    onChange={(event) => {
                      setAutoProxyPaste(event.target.value);
                      if (autoProxyPasteNotice) setAutoProxyPasteNotice("");
                    }}
                    placeholder="host:port:username:password 或 http://username:password@host:port"
                    spellCheck="false"
                  />
                  <button type="button" className="secondary-button" onClick={apply711ProxyPaste} disabled={!autoProxyPaste.trim() || autoProxyBusy}>解析填入</button>
                </div>
                {autoProxyPasteNotice && (
                  <p className="auto-proxy-paste-notice" role="status"><Check size={13} />{autoProxyPasteNotice}</p>
                )}
              </div>

              <div className="settings-field wide-settings-field auto-proxy-region-field">
                <span>代理地区</span>
                <div className="auto-proxy-region-group" role="group" aria-label="代理地区">
                  {AUTO_PROXY_REGIONS.map((item) => {
                    const selected = normalizeAutoProxyRegionOption(autoProxyDraft.region) === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        className={`auto-proxy-region-option${selected ? " active" : ""}`}
                        aria-pressed={selected}
                        onClick={() => setAutoProxyDraft((current) => ({ ...current, region: item.value }))}
                        disabled={autoProxyBusy}
                      >
                        <Globe2 size={14} />
                        <span className="auto-proxy-region-name">{item.shortLabel}</span>
                        <span className="auto-proxy-region-code">{item.value}</span>
                        {selected && <Check size={13} className="auto-proxy-region-check" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="settings-field wide-settings-field">
                <span>代理主机（Proxy Host）</span>
                <input
                  type="text"
                  value={autoProxyDraft.host}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, host: event.target.value }))}
                  placeholder="例如 global.711proxy.com 或 as.711proxy.com"
                  spellCheck="false"
                  required
                />
              </label>

              <label className="settings-field">
                <span>代理协议</span>
                <select
                  value={autoProxyDraft.protocol}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, protocol: event.target.value }))}
                >
                  <option value="http">HTTP（推荐）</option>
                  <option value="socks5h">SOCKS5H</option>
                  <option value="socks5">SOCKS5</option>
                  <option value="https">HTTPS</option>
                </select>
              </label>

              <label className="settings-field">
                <span>代理端口</span>
                <input
                  type="number"
                  min="1"
                  max="65535"
                  value={autoProxyDraft.port}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, port: event.target.value }))}
                  placeholder="20000（IP 套餐）/ 10000（GB 套餐）"
                  required
                />
              </label>

              <label className="settings-field">
                <span>子账户用户名</span>
                <input
                  type="text"
                  value={autoProxyDraft.username}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, username: event.target.value }))}
                  placeholder="711Proxy 子账户名"
                  spellCheck="false"
                  required
                />
              </label>

              <label className="settings-field">
                <span className="auto-proxy-password-label">
                  子账户密码
                  {autoProxy.hasPassword && <em className="auto-proxy-saved-badge">已加密保存</em>}
                </span>
                <input
                  type="password"
                  value={autoProxyDraft.password}
                  onChange={(event) => setAutoProxyDraft((current) => ({ ...current, password: event.target.value }))}
                  placeholder={autoProxy.hasPassword ? "留空保持原密码不变" : "输入 711Proxy 子账户密码"}
                  autoComplete="off"
                  required={!autoProxy.hasPassword}
                />
              </label>
            </div>

            <div className="auto-proxy-preview">
              <ShieldCheck size={14} />
              <span>
                出口会话格式：<code>{autoProxyDraft.username.trim() || "<子账户>"}-region-{normalizeAutoProxyRegionOption(autoProxyDraft.region)}-session-&lt;8位随机数字&gt;</code>；密码由服务端 AES-256-GCM 加密保存，不写入任务文件或日志。
              </span>
            </div>

            {autoProxyError && (
              <div className="dialog-error" role="alert">
                <CircleAlert size={15} />
                {autoProxyError}
              </div>
            )}

            <div className="dialog-actions sub2api-dialog-actions">
              {autoProxy.configured && (
                autoProxyConfirmClear ? (
                  <div className="auto-proxy-clear-confirm">
                    <button type="button" className="danger-button confirming" onClick={clearAutoProxySettings} disabled={autoProxyBusy}>
                      {autoProxyBusy ? "清除中..." : "确认清除"}
                    </button>
                    <button type="button" className="cancel-button" onClick={() => setAutoProxyConfirmClear(false)} disabled={autoProxyBusy}>
                      保留
                    </button>
                  </div>
                ) : (
                  <button type="button" className="danger-button" onClick={() => setAutoProxyConfirmClear(true)} disabled={autoProxyBusy}>
                    清除配置
                  </button>
                )
              )}
              <span className="dialog-actions-spacer" />
              <button type="button" className="cancel-button" onClick={() => setAutoProxyOpen(false)} disabled={autoProxyBusy}>
                取消
              </button>
              <button type="submit" className="primary-button" disabled={autoProxyBusy}>
                {autoProxyBusy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}
                {autoProxyBusy ? "保存中..." : "保存配置"}
              </button>
            </div>
          </form>
        </div>
      )}
      {sub2apiSettingsOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setSub2apiSettingsOpen(false);
        }}>
          <form className="batch-dialog sub2api-settings-dialog" onSubmit={saveSub2ApiSettings} role="dialog" aria-modal="true" aria-labelledby="sub2api-settings-title">
            <div className="dialog-header">
              <div>
                <h2 id="sub2api-settings-title">Sub2API 配置</h2>
                <span>管理员 Key 不写入任务文件或日志；启用监控后由本机服务保存</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setSub2apiSettingsOpen(false)} title="关闭"><X size={18} /></button>
            </div>
            <div className="provider-config-grid sub2api-config-grid">
              <label className="settings-field wide-settings-field">
                <span>Sub2API 后端地址</span>
                <input
                  type="url"
                  value={sub2apiSettingsDraft.baseUrl}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, baseUrl: event.target.value }))}
                  placeholder="例如 http://127.0.0.1:8080"
                  autoComplete="url"
                />
              </label>
              {features.sub2apiMonitor && (
                <label className="settings-field wide-settings-field sub2api-monitor-toggle">
                  <input
                    type="checkbox"
                    checked={Boolean(sub2apiSettingsDraft.monitorEnabled)}
                    onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, monitorEnabled: event.target.checked }))}
                  />
                  <span>
                    <strong>每 5 分钟监控异常账号</strong>
                    <small>只自动处理上次完整登录未人工输入密码、邮箱码或登录 2FA 的任务</small>
                  </span>
                </label>
              )}
              <label className="settings-field wide-settings-field">
                <span>管理员 API Key</span>
                <input
                  type="password"
                  value={sub2apiSettingsDraft.adminApiKey}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, adminApiKey: event.target.value }))}
                  placeholder="输入 sub2api 管理员 API Key"
                  autoComplete="off"
                />
              </label>
              <fieldset className="settings-field wide-settings-field sub2api-group-field">
                <legend>目标号池（可多选）</legend>
                <section className="sub2api-group-picker" aria-label="目标号池">
                  {sub2apiGroups.length ? sub2apiGroups.map((group) => {
                    const groupId = String(group.id);
                    return (
                      <label key={group.id} className="sub2api-group-option">
                        <input
                          type="checkbox"
                          checked={sub2apiSettingsDraft.groupIds.includes(groupId)}
                          onChange={(event) => setSub2ApiGroupChecked(groupId, event.target.checked)}
                        />
                        <span>{group.name}</span>
                        <small>ID: {group.id}</small>
                      </label>
                    );
                  }) : <div className="sub2api-group-empty">暂无可选号池</div>}
                </section>
                <section className="sub2api-group-selection" aria-label="号池选择操作">
                  <span>已选 {sub2apiSettingsDraft.groupIds.length} 个</span>
                  <button
                    type="button"
                    onClick={() => setSub2apiSettingsDraft((current) => ({ ...current, groupIds: sub2apiGroups.map((group) => String(group.id)) }))}
                    disabled={!sub2apiGroups.length || sub2apiGroups.every((group) => sub2apiSettingsDraft.groupIds.includes(String(group.id)))}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    onClick={() => setSub2apiSettingsDraft((current) => ({ ...current, groupIds: [] }))}
                    disabled={!sub2apiSettingsDraft.groupIds.length}
                  >
                    清空
                  </button>
                </section>
              </fieldset>
              <label className="settings-field wide-settings-field">
                <span>代理 IP</span>
                <select
                  value={sub2apiSettingsDraft.proxyId}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, proxyId: event.target.value }))}
                >
                  <option value="">使用账号原配置</option>
                  {sub2apiProxies.map((proxy) => <option key={proxy.id} value={String(proxy.id)}>{formatSub2ApiProxy(proxy)}</option>)}
                </select>
              </label>
              <label className="settings-field wide-settings-field">
                <span>Codex 指纹收敛</span>
                <select
                  value={sub2apiSettingsDraft.codexFingerprintMode}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, codexFingerprintMode: event.target.value }))}
                >
                  <option value="off">关闭（透传）</option>
                  <option value="device">仅设备</option>
                  <option value="session">设备+会话（推荐）</option>
                  <option value="full">完全收敛</option>
                </select>
              </label>
              <label className="settings-field">
                <span>并发数</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.concurrency}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, concurrency: event.target.value }))}
                  placeholder="留空使用账号原值"
                />
              </label>
              <label className="settings-field">
                <span>负载因子</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.loadFactor}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, loadFactor: event.target.value }))}
                  placeholder="留空使用账号原值"
                />
              </label>
              <label className="settings-field">
                <span>优先级</span>
                <input
                  type="number"
                  min="0"
                  max="10000"
                  step="1"
                  value={sub2apiSettingsDraft.priority}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, priority: event.target.value }))}
                  placeholder="留空使用账号原值"
                />
              </label>
              <label className="settings-field wide-settings-field">
                <span>允许使用的模型</span>
                <textarea
                  className="sub2api-model-textarea"
                  value={sub2apiSettingsDraft.modelWhitelist}
                  onChange={(event) => setSub2apiSettingsDraft((current) => ({ ...current, modelWhitelist: event.target.value }))}
                  placeholder={"每行一个模型，也支持逗号分隔，例如：\ngpt-5\ngpt-5-mini\ngpt-4.1"}
                  rows="5"
                  spellCheck="false"
                />
              </label>
            </div>
            <div className="dialog-hint">分组为空时，上传使用 Sub2API 默认号池，监控检查全部 OpenAI 账号；选择分组后只监控这些号池。Codex 指纹收敛会写入每个上传或巡检更新的 OpenAI OAuth 账号。</div>
            {features.sub2apiMonitor && sub2apiMonitorStatus.configured && (
              <div className={`sub2api-monitor-status ${sub2apiMonitorStatus.lastError ? "error" : ""}`}>
                <ShieldCheck size={15} />
                <span>{sub2apiMonitorStatus.lastError
                  ? `上次巡检失败：${sub2apiMonitorStatus.lastError}`
                  : sub2apiMonitorStatus.lastCheckAt
                    ? formatMonitorResult(sub2apiMonitorStatus.lastResult)
                    : "尚未执行号池巡检"}</span>
              </div>
            )}
            {sub2apiSettingsError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{sub2apiSettingsError}</div>}
            <div className="dialog-actions sub2api-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => loadSub2ApiOptions()} disabled={sub2apiGroupsLoading || !token}>
                {sub2apiGroupsLoading ? <LoaderCircle className="spin" size={16} /> : <RotateCcw size={16} />}读取配置
              </button>
              {features.sub2apiMonitor && sub2apiMonitorStatus.enabled && (
                <button type="button" className="secondary-button" onClick={checkSub2ApiMonitorNow} disabled={sub2apiMonitorChecking || sub2apiMonitorStatus.running}>
                  {sub2apiMonitorChecking || sub2apiMonitorStatus.running ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}立即检查
                </button>
              )}
              <span className="dialog-actions-spacer" />
              <button type="button" className="cancel-button" onClick={() => setSub2apiSettingsOpen(false)} disabled={sub2apiSettingsSaving}>取消</button>
              <button type="submit" className="primary-button" disabled={sub2apiSettingsSaving}>
                {sub2apiSettingsSaving ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}保存配置
              </button>
            </div>
          </form>
        </div>
      )}
      {batchChangeEmailOpen && (() => {
        const tierAvailable = batchChangeEmailTier === "long"
          ? (emailPool.availableLong ?? 0)
          : (emailPool.availableTemp ?? 0);
        const busySkipped = selectedJobIds.size - changeEmailEligibleSelected.length;
        return (
          <Dialog
            title="批量换绑邮箱"
            subtitle={`已选 ${selectedJobIds.size} 个账号 · 本次待换绑 ${changeEmailTargetSelected.length} 个`}
            busy={batchAction === "change-email"}
            onClose={() => { if (batchAction !== "change-email") setBatchChangeEmailOpen(false); }}
            onSubmit={submitBatchChangeEmail}
          >
            <div className="dialog-body">
              <fieldset className="pool-types">
                <legend>从邮箱池分配分类</legend>
                <div className="journal-switch">
                  <label>
                    <input
                      type="radio"
                      name="batch-change-email-tier"
                      value="temp"
                      checked={batchChangeEmailTier === "temp"}
                      disabled={batchAction === "change-email"}
                      onChange={() => setBatchChangeEmailTier("temp")}
                    />
                    <span>临时邮箱（默认 · 可用 {emailPool.availableTemp ?? 0}）</span>
                  </label>
                  <label>
                    <input
                      type="radio"
                      name="batch-change-email-tier"
                      value="long"
                      checked={batchChangeEmailTier === "long"}
                      disabled={batchAction === "change-email"}
                      onChange={() => setBatchChangeEmailTier("long")}
                    />
                    <span>长效邮箱（可用 {emailPool.availableLong ?? 0}）</span>
                  </label>
                </div>
              </fieldset>
              {changeEmailRenamedSelectedCount > 0 && (
                <label className="batch-option-check">
                  <input
                    type="checkbox"
                    checked={batchChangeEmailSkipRenamed}
                    disabled={batchAction === "change-email"}
                    onChange={(event) => setBatchChangeEmailSkipRenamed(event.target.checked)}
                  />
                  <span>
                    <strong>跳过已换绑邮箱的账号（{changeEmailRenamedSelectedCount} 个）</strong>
                    <small>避免重复消耗邮箱池；取消勾选将对已换绑账号再次换绑</small>
                  </span>
                </label>
              )}
              <p className="dialog-hint">
                将按顺序从所选分类邮箱池分配新邮箱并自动排队执行，超出并发上限的任务会自动排队。
                {busySkipped > 0 ? ` 另有 ${busySkipped} 个进行中账号将自动跳过。` : ""}
              </p>
              {tierAvailable < changeEmailTargetSelected.length && (
                <div className="dialog-error" role="status">
                  <CircleAlert size={15} />
                  当前分类仅剩 {tierAvailable} 个可用邮箱，少于待换绑数（{changeEmailTargetSelected.length}），提交后将按顺序尽量分配并跳过剩余账号。
                </div>
              )}
              {batchChangeEmailError && (
                <div className="dialog-error" role="alert"><CircleAlert size={15} />{batchChangeEmailError}</div>
              )}
              <div className="dialog-actions">
                <button type="button" className="cancel-button" disabled={batchAction === "change-email"} onClick={() => setBatchChangeEmailOpen(false)}>取消</button>
                <button
                  type="submit"
                  className="primary-button"
                  disabled={batchAction === "change-email" || !changeEmailTargetSelected.length || tierAvailable <= 0}
                >
                  {batchAction === "change-email" ? <LoaderCircle className="spin" size={16} /> : <Mail size={16} />}
                  开始批量换绑（{changeEmailTargetSelected.length} 个）
                </button>
              </div>
            </div>
          </Dialog>
        );
      })()}
      {emailPoolOpen && (
        <Dialog
          title="导入邮箱"
          subtitle={`可用 ${emailPool.available || 0} · 换绑中 ${emailPool.reserved || 0} · 已使用 ${emailPool.used || 0}`}
          busy={emailPoolBusy}
          initialFocus="#email-pool-import"
          onClose={() => { if (!emailPoolBusy) setEmailPoolOpen(false); }}
          onSubmit={async (event) => {
            event.preventDefault();
            poolRead.current?.abort();
            setEmailPoolBusy(true);
            setEmailPoolError("");
            setEmailPoolNotice("");
            try {
              const data = await apiFetch(token, "/api/email-pool/import", {
                method: "POST",
                body: JSON.stringify({ text: emailPoolText, provider: emailPoolProvider, tier: emailPoolTier }),
              });
              setEmailPool(data);
              setEmailPoolSelected(new Set());
              const issues = [...(data.errors || []), ...(data.skipped || [])];
              const summary = `已导入 ${data.imported || 0} 个，更新 ${data.updated || 0} 个`;
              setEmailPoolNotice(summary);
              if (issues.length) {
                const reasons = issues.map(item => `${item.email || "第 " + item.line + " 行"}：${item.error}`);
                setEmailPoolError(`${reasons.join("；")}。请保留需重试的记录，修正后重新导入。`);
              } else {
                setEmailPoolText("");
                setEmailPoolOpen(false);
              }
            } catch (requestError) {
              setEmailPoolError(requestError.message);
            } finally {
              setEmailPoolBusy(false);
            }
          }}
        >
          <div className="dialog-body">
            <fieldset className="pool-types"><legend>邮箱分类</legend><div className="journal-switch">{[["temp","临时邮箱"],["long","长效邮箱"]].map(([key,title]) => <label key={key}><input type="radio" name="pool-tier" checked={emailPoolTier === key} value={key} disabled={emailPoolBusy} onChange={() => setEmailPoolTier(key)} /><span>{title}</span></label>)}</div></fieldset>
            <fieldset className="pool-types"><legend>取件方式</legend><div className="journal-switch">{[["url","邮件 API"],["assurivo","assurivo"]].map(([key,title]) => <label key={key}><input type="radio" name="pool-provider" checked={emailPoolProvider === key} value={key} disabled={emailPoolBusy} onChange={() => setEmailPoolProvider(key)} /><span>{title}</span></label>)}</div></fieldset>
            <label className="batch-label" htmlFor="email-pool-import">邮箱列表 · 每行一个邮箱和取件信息</label>
            <textarea id="email-pool-import" className="change-mail-body email-pool-import" rows="6" spellCheck="false" disabled={emailPoolBusy} value={emailPoolText} onChange={(event) => setEmailPoolText(event.target.value)} placeholder={emailPoolProvider === "assurivo" ? "name@icloud.com----查询码" : "new@example.com----https://mail.example/api/latest?email=new@example.com\n另一行可以在地址后加 ----POST内容"} />
            <p className="dialog-hint">{emailPoolProvider === "assurivo" ? "assurivo 每行是“邮箱----查询码”。换绑时会向 assurivo.com 的 JSON 取件接口读取验证码。" : "取码地址每行是“邮箱----HTTP(S)取码地址”。"}换绑时选择“从邮箱池自动分配”，会按顺序取一个可用邮箱。查询码和取码地址不会出现在列表和日志里。</p>
            {emailPoolNotice && <p className="dialog-hint" role="status">{emailPoolNotice}</p>}
            {emailPoolError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{emailPoolError}</div>}
            <div className="dialog-actions">
              <button type="button" className="cancel-button" disabled={emailPoolBusy} onClick={() => setEmailPoolOpen(false)}>关闭</button>
              <button type="submit" className="primary-button" disabled={emailPoolBusy || !emailPoolText.trim()}>
                {emailPoolBusy ? <LoaderCircle className="spin" size={16} /> : <ListPlus size={16} />}导入{emailPoolText.trim() ? ` ${countBatchLines(emailPoolText)} 条` : ""}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {batchOpen && (
        <Dialog
          title={batchHalfPrice ? "批量导入半价账号" : batchNurture ? "批量导入养号账号" : "批量添加任务"}
          subtitle={batchHalfPrice
            ? `${countBatchLines(batchText)} 条 · 自动登录 → 查验半价资格 → 自动换绑邮箱 → 清空会话并进入 1 小时保活`
            : batchNurture
              ? `${countBatchLines(batchText)} 条 · 网页登录后保留 Session，每 1 小时自动同 IP/同地区保活`
              : `${countBatchLines(batchText)} 条，超出并发上限后自动排队`}
          busy={batchBusy}
          onClose={() => { setBatchOpen(false); setBatchHalfPrice(false); setBatchNurture(false); setBatchAutoChangeEmail(true); setBatchClearOtherSessions(true); setBatchNurtureAuthorize(false); }}
          onSubmit={createBatch}
          initialFocus="#batch-input"
        >
            <label className="batch-label" htmlFor="batch-input">账号列表 <span>{countBatchLines(batchText)} / 500 条</span></label>
            <textarea
              id="batch-input"
              value={batchText}
              disabled={batchBusy}
              onChange={(event) => setBatchText(event.target.value)}
              placeholder={mailRequestSettings.method === "POST"
                ? "a@example.com----eyJtYWlsYm94X2lkIjoiaWQtYSJ9\nb@example.com----账号密码----mailbox_id%3Did-b"
                : "name@icloud.com----https://mail.example/messages/name\nhttps://mail.example/messages/name2|账号密码|name2@example.co.uk|BASE32二步验证密钥\nBASE32二步验证密钥::name3@example.dev::账号密码"}
              spellCheck="false"
            />
            <details className="journal-help"><summary>查看导入格式</summary><p>
              {mailRequestSettings.method === "POST"
                ? "每行：邮箱----编码请求体，或 邮箱----密码----编码请求体；邮箱及可识别字段顺序不限"
                : "每行一个账号：自动识别邮箱、密码、邮件 API 和 2FA，字段顺序不限"}
            </p></details>
            {(batchNurture || batchHalfPrice) ? (
              <>
                <p className="batch-mode">
                  {batchHalfPrice
                    ? (batchHalfPriceCheckOnly
                        ? "当前模式 · 仅查验半价资格（自动登录 → 获取半价资格标签后结束，不换绑、不清空会话、不开启保活）"
                        : `当前模式 · 半价账号流水线（自动登录 → 查验半价资格 → 命中后自动从邮箱池换绑 → 清空其他会话并进入 1 小时保活；邮箱池可用 ${emailPool.available ?? 0} 个）`)
                    : "当前模式 · 养号保活（自动分批次，登录后保留 Session，每 1 小时保活，会话失效自动密码+2FA重登）"}
                </p>
                {batchHalfPrice && (
                  <>
                    <label className="batch-pool-option">
                      <input
                        type="checkbox"
                        checked={batchHalfPriceCheckOnly}
                        disabled={batchBusy}
                        onChange={(event) => {
                          const next = event.target.checked;
                          setBatchHalfPriceCheckOnly(next);
                          if (next) {
                            setBatchAutoChangeEmail(false);
                            setBatchClearOtherSessions(false);
                          } else {
                            setBatchAutoChangeEmail(true);
                            setBatchClearOtherSessions(true);
                          }
                        }}
                      />
                      <span>
                        <strong>仅导入并查验半价资格（推荐 · 默认开启）</strong>
                        <small>仅完成登录与半价资格识别并打标，不消耗邮箱池换绑、不清空会话、不开启 1 小时定时保活</small>
                      </span>
                    </label>
                    {!batchHalfPriceCheckOnly && (
                      <>
                        <label className="batch-pool-option">
                          <input
                            type="checkbox"
                            checked={batchAutoChangeEmail}
                            disabled={batchBusy}
                            onChange={(event) => setBatchAutoChangeEmail(event.target.checked)}
                          />
                          <span>
                            <strong>命中半价资格后自动从邮箱池换绑邮箱</strong>
                            <small>仅对确认有半价资格（如 Plus 1 个月 5 折）的账号消耗邮箱池换绑；无半价资格的账号自动标为“无半价”并跳过换绑</small>
                          </span>
                        </label>
                        {batchAutoChangeEmail && (
                          <div className="change-email-tier-row" role="radiogroup" aria-label="自动换绑邮箱分类">
                            <span className="change-email-tier-label">换绑邮箱分类</span>
                            <label>
                              <input type="radio" name="batch-halfprice-tier" checked={batchAutoChangeEmailTier === "temp"} disabled={batchBusy} onChange={() => setBatchAutoChangeEmailTier("temp")} />
                              <span>临时邮箱（默认 · 可用 {emailPool.availableTemp ?? 0}）</span>
                            </label>
                            <label>
                              <input type="radio" name="batch-halfprice-tier" checked={batchAutoChangeEmailTier === "long"} disabled={batchBusy} onChange={() => setBatchAutoChangeEmailTier("long")} />
                              <span>长效邮箱（可用 {emailPool.availableLong ?? 0}）</span>
                            </label>
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
                {!batchHalfPrice && (
                <label className="batch-pool-option">
                  <input
                    type="checkbox"
                    checked={batchClearOtherSessions}
                    disabled={batchBusy}
                    onChange={(event) => setBatchClearOtherSessions(event.target.checked)}
                  />
                  <span>
                    <strong>导入时清空其他会话（踢掉其他设备后自动重登）</strong>
                    <small>首次登录后自动调用全设备注销并立即同 IP 重登，仅保留本次干净会话；已开启 2FA 时会自动等待下一个 30 秒周期</small>
                  </span>
                </label>
                )}
                {!batchHalfPrice && (
                  <label className="batch-pool-option">
                    <input
                      type="checkbox"
                      checked={batchNurtureAuthorize}
                      disabled={batchBusy}
                      onChange={(event) => setBatchNurtureAuthorize(event.target.checked)}
                    />
                    <span>
                      <strong>导入时直接授权并自动绑手机号（仍留在养号池）</strong>
                      <small>勾选后会执行 Codex OAuth 并自动调用接码池绑定手机号，成功后自动打上“已接码”标签并继续 1 小时保活，不入号池</small>
                    </span>
                  </label>
                )}
                <div className="nurture-tag-picker">
                  <div className="nurture-tag-picker-head">
                    <strong>账号标签（可选，可多选）</strong>
                    <small>本批导入账号统一打标，支持在养号列表按标签筛选</small>
                  </div>
                  <div className="nurture-preset-tags" role="group" aria-label="预置养号标签">
                    {NURTURE_PRESET_TAGS.map((tag) => {
                      const active = batchNurtureTags.some((item) => item.toLowerCase() === tag.toLowerCase());
                      return (
                        <button
                          key={tag}
                          type="button"
                          className={`nurture-preset-tag${active ? " active" : ""}`}
                          aria-pressed={active}
                          disabled={batchBusy}
                          onClick={() => toggleBatchNurtureTag(tag)}
                        >
                          {active && <Check size={12} aria-hidden="true" />}
                          {tag}
                        </button>
                      );
                    })}
                  </div>
                  {batchNurtureTags.filter((tag) => !NURTURE_PRESET_TAGS.some((p) => p.toLowerCase() === tag.toLowerCase())).length > 0 && (
                    <div className="nurture-custom-selected">
                      {batchNurtureTags
                        .filter((tag) => !NURTURE_PRESET_TAGS.some((p) => p.toLowerCase() === tag.toLowerCase()))
                        .map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className="nurture-preset-tag active"
                            disabled={batchBusy}
                            onClick={() => toggleBatchNurtureTag(tag)}
                            title="点击移除标签"
                          >
                            {tag}
                            <X size={11} aria-hidden="true" />
                          </button>
                        ))}
                    </div>
                  )}
                  <div className="nurture-custom-tag-row">
                    <input
                      type="text"
                      value={batchCustomTag}
                      disabled={batchBusy}
                      maxLength={24}
                      placeholder="输入自定义标签后回车或点击添加…"
                      onChange={(event) => setBatchCustomTag(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          addBatchCustomTag();
                        }
                      }}
                    />
                    <button type="button" className="secondary-button" disabled={batchBusy || !batchCustomTag.trim()} onClick={addBatchCustomTag}>
                      添加标签
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <p className="batch-mode">{batchSessionOnly ? "当前模式 · 仅获取 Session" : batchSkipPool ? "当前模式 · 完成授权，跳过号池同步" : "默认模式 · 完成授权后自动同步到号池"}</p>
                <label className="batch-pool-option">
                  <input type="checkbox" checked={batchSkipPool} disabled={batchBusy} onChange={(event) => {
                    const checked = event.target.checked;
                    setBatchSkipPool(checked);
                    if (checked) setBatchSessionOnly(false);
                  }} />
                  <span><strong>不导入到号池</strong><small>只完成授权，不自动同步；可批量导出账密、2FA 和邮件接码资料。已有任务保持原设置。</small></span>
                </label>
                <label className="batch-pool-option session-only-option">
                  <input type="checkbox" checked={batchSessionOnly} disabled={batchBusy} onChange={(event) => {
                    const checked = event.target.checked;
                    setBatchSessionOnly(checked);
                    if (checked) setBatchSkipPool(false);
                  }} />
                  <span><strong>仅获取 Session</strong><small>仅通过网页授权获取最新 Session JSON，保存后可复制；不执行 Codex 授权，也不导入号池。</small></span>
                </label>
                {showPool && <PoolOptions token={token} value={batchPool} onChange={setBatchPool} busy={batchBusy} />}
              </>
            )}
            {batchError && <div className="dialog-error" role="alert" ref={batchAlert}><CircleAlert size={15} />{batchError}</div>}
            <div className="dialog-footer">
              <button type="button" className="cancel-button" onClick={() => { setBatchOpen(false); setBatchNurture(false); }} disabled={batchBusy}>取消</button>
              <button type="submit" className="primary-button" disabled={!batchText.trim() || batchBusy || emptyGroups || countBatchLines(batchText) > 500}>
                {batchBusy ? <LoaderCircle className="spin" size={17} /> : <ListPlus size={17} />}
                {batchBusy ? "正在创建…" : countBatchLines(batchText) ? `创建 ${countBatchLines(batchText)} 条${batchNurture ? "养号" : ""}任务` : "创建任务"}
              </button>
            </div>
        </Dialog>
      )}
      {quotaModal && (
        <Dialog
          title="账号可用额度"
          subtitle={quotaModal.job.email}
          busy={quotaModal.loading}
          onClose={() => setQuotaModal(null)}
        >
          <div className="quota-modal-body">
            {quotaModal.loading ? (
              <div className="quota-modal-loading">
                <LoaderCircle className="spin" size={20} />
                <span>正在实时查询 {quotaModal.job.email} 的可用额度…</span>
              </div>
            ) : quotaModal.error ? (
              <div className="dialog-error" role="alert">{quotaModal.error}</div>
            ) : quotaModal.data ? (() => {
              const q = quotaModal.data;
              const formatWindowLabel = (sec, fallback) => {
                if (!Number.isFinite(sec) || sec <= 0) return fallback;
                if (sec % 86400 === 0) return `${sec / 86400} 天额度窗口`;
                if (sec % 3600 === 0) return `${sec / 3600} 小时额度窗口`;
                return `${Math.round(sec / 60)} 分钟窗口`;
              };
              const formatCountdown = (sec) => {
                if (!Number.isFinite(sec) || sec <= 0) return "即将重置";
                const days = Math.floor(sec / 86400);
                const hours = Math.floor((sec % 86400) / 3600);
                const mins = Math.floor((sec % 3600) / 60);
                if (days > 0) return `${days} 天 ${hours} 小时后重置`;
                if (hours > 0) return `${hours} 小时 ${mins} 分钟后重置`;
                return `${Math.max(1, mins)} 分钟后重置`;
              };
              const renderWindowCard = (win, title) => {
                if (!win) return null;
                const rem = win.remainingPercent;
                const used = win.usedPercent;
                const tone = rem == null ? "neutral" : rem <= 20 ? "low" : rem <= 50 ? "mid" : "high";
                return (
                  <div className="quota-window-card" key={title}>
                    <div className="quota-window-head">
                      <strong>{title}</strong>
                      <span className={`quota-window-pct ${tone}`}>{rem == null ? "未知" : `剩余 ${rem}%`}</span>
                    </div>
                    <div className="quota-bar-track" aria-hidden="true">
                      <div className={`quota-bar-fill ${tone}`} style={{ width: `${rem == null ? 0 : rem}%` }} />
                    </div>
                    <div className="quota-window-meta">
                      <span>{used == null ? "已用未知" : `已用 ${used}%`}</span>
                      <span>
                        {win.resetAfterSeconds != null ? formatCountdown(win.resetAfterSeconds) : ""}
                        {win.resetAt ? ` · ${journalTime(win.resetAt)}` : ""}
                      </span>
                    </div>
                  </div>
                );
              };
              const planLabel = q.planType ? q.planType.toUpperCase() : "未知套餐";
              return (
                <>
                  <div className="quota-summary-row">
                    <span className="quota-plan-badge">{planLabel}</span>
                    <span className={`quota-status-pill ${q.limitReached || q.allowed === false ? "limited" : "available"}`}>
                      {q.limitReached || q.allowed === false ? "已触发限流" : "当前可用"}
                    </span>
                    {q.checkedAt && <span className="quota-checked-at">查询于 {journalTime(q.checkedAt)}</span>}
                  </div>
                  <div className="quota-window-list">
                    {renderWindowCard(q.primaryWindow, formatWindowLabel(q.primaryWindow?.limitWindowSeconds, "短周期额度窗口"))}
                    {renderWindowCard(q.secondaryWindow, formatWindowLabel(q.secondaryWindow?.limitWindowSeconds, "长周期额度窗口"))}
                    {q.codeReviewRateLimit?.primaryWindow && renderWindowCard(q.codeReviewRateLimit.primaryWindow, "Code Review 额度窗口")}
                    {Array.isArray(q.additionalLimits) && q.additionalLimits.map((extra, idx) => (
                      <React.Fragment key={`${extra.limitName}-${idx}`}>
                        {renderWindowCard(extra.primaryWindow, `${extra.limitName} · ${formatWindowLabel(extra.primaryWindow?.limitWindowSeconds, "主窗口")}`)}
                        {renderWindowCard(extra.secondaryWindow, `${extra.limitName} · ${formatWindowLabel(extra.secondaryWindow?.limitWindowSeconds, "周窗口")}`)}
                      </React.Fragment>
                    ))}
                    {!q.primaryWindow && !q.secondaryWindow && (
                      <p className="quota-empty-note">当前套餐暂未返回分段额度窗口信息。</p>
                    )}
                  </div>
                  {q.credits && (q.credits.hasCredits || q.credits.unlimited || (q.credits.balance && q.credits.balance !== "0")) && (
                    <div className="quota-credits-row">
                      <span>附加 Credits</span>
                      <strong>{q.credits.unlimited ? "无限" : (q.credits.balance ?? "0")}</strong>
                    </div>
                  )}
                </>
              );
            })() : null}
            <div className="dialog-footer">
              <button
                type="button"
                className="secondary-button"
                disabled={quotaModal.loading}
                onClick={() => openQuotaDialog(quotaModal.job)}
              >
                {quotaModal.loading ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                重新查询
              </button>
              <button type="button" className="primary-button" onClick={() => setQuotaModal(null)}>
                关闭
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {enablePoolJobs && (
        <Dialog
          title="转入号池"
          subtitle={`已选 ${enablePoolJobs.length} 个账号`}
          busy={enablePoolBusy}
          onClose={() => { if (!enablePoolBusy) setEnablePoolJobs(null); }}
          onSubmit={submitEnablePool}
        >
          <p className="dialog-hint">
            {enablePoolJobs.some((job) => job.nurture)
              ? "养号账号转入号池后，将停止 1 小时保活并立即自动排队执行 Codex OAuth 授权，授权完成后自动同步到所选 Sub2API 分组。"
              : "转入后将归类为“号池账号”，已完成授权的账号会立即自动同步到 Sub2API；未完成授权的账号会在授权完成后自动同步。"}
          </p>
          {enablePoolSkippedCount > 0 && (
            <p className="dialog-hint">已自动跳过 {enablePoolSkippedCount} 个已是号池账号或仅获取 Session 的任务。</p>
          )}
          <ul className="enable-pool-list" aria-label="待转入号池账号">
            {enablePoolJobs.map((job) => <li key={job.id}>{job.email}</li>)}
          </ul>
          {features.poolOptions && <PoolOptions token={token} value={enablePoolOptions} onChange={setEnablePoolOptions} busy={enablePoolBusy} legend="号池设置 · 仅用于新建号池账号" />}
          {enablePoolError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{enablePoolError}</div>}
          <div className="dialog-footer">
            <button type="button" className="cancel-button" onClick={() => setEnablePoolJobs(null)} disabled={enablePoolBusy}>取消</button>
            <button type="submit" className="primary-button" disabled={enablePoolBusy || enablePoolEmptyGroups}>
              {enablePoolBusy ? <LoaderCircle className="spin" size={16} /> : <Send size={16} />}
              {enablePoolBusy ? "正在转入…" : "确认转入号池"}
            </button>
          </div>
        </Dialog>
      )}
      {filterOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setFilterOpen(false);
        }}>
          <form className="batch-dialog filter-dialog" onSubmit={applyEmailFilter} role="dialog" aria-modal="true" aria-labelledby="filter-title">
            <div className="dialog-header">
              <div>
                <h2 id="filter-title">筛选账号</h2>
                <span>{countBatchLines(filterText)} 个邮箱</span>
              </div>
              <button type="button" className="icon-button" onClick={() => setFilterOpen(false)} title="关闭">
                <X size={18} />
              </button>
            </div>
            <label className="batch-label" htmlFor="filter-input">每行输入一个完整邮箱地址</label>
            <textarea
              id="filter-input"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              placeholder={"name1@icloud.com\nname2@icloud.com"}
              spellCheck="false"
              autoFocus
            />
            {filterError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{filterError}</div>}
            <div className="dialog-footer">
              <button type="button" className="cancel-button" onClick={() => setFilterOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={!filterText.trim() || countBatchLines(filterText) > 500}>
                <Filter size={17} />应用筛选
              </button>
            </div>
          </form>
        </div>
      )}
    </main>
  );
}

function EmptyState({ filtered = false, nurture = false, halfprice = false, onResetFilters }) {
  return (
    <tr>
      <td colSpan="8">
        <div className="empty-state">
          <div><Mail size={24} /></div>
          <h3>{filtered ? "没有匹配账号" : halfprice ? "暂无半价账号" : nurture ? "暂无养号账号" : "暂无授权任务"}</h3>
          <p>{filtered ? "试试其他邮箱、任务编号或筛选条件。" : halfprice ? "点击“批量导入半价号”添加账号，自动登录后查验半价资格、换绑邮箱、清空会话并进入 1 小时保活。" : nurture ? "点击“批量导入养号”添加账号，登录后每 1 小时自动同步保活。" : "点击“批量添加任务”添加账号。"}</p>
          {filtered && onResetFilters && (
            <button type="button" className="secondary-button empty-reset-button" onClick={onResetFilters}>
              重置筛选，查看全部账号
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function SkeletonRows({ count = 5 }) {
  return Array.from({ length: count }, (_, idx) => (
    <tr key={`skeleton-${idx}`} className="skeleton-row" aria-hidden="true">
      <td><span className="skeleton-bar skeleton-box" /></td>
      <td>
        <span className="skeleton-bar skeleton-lg" />
        <span className="skeleton-bar skeleton-sm" />
      </td>
      <td><span className="skeleton-bar skeleton-md" /></td>
      <td><span className="skeleton-bar skeleton-pill" /></td>
      <td><span className="skeleton-bar skeleton-md" /></td>
      <td><span className="skeleton-bar skeleton-lg" /></td>
      <td><span className="skeleton-bar skeleton-sm" /></td>
      <td><span className="skeleton-bar skeleton-pill" /></td>
    </tr>
  ));
}

function quotaAmount(value) {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(2)}` : "暂无";
}

function quotaPair(item) {
  const quota = item?.quota;
  if (!quota || quota.supported === false || (quota.total == null && quota.used == null)) return "";
  const used = quotaAmount(quota.used);
  return quota.total === 0 ? `已用 ${used} / 不限额` : `已用 ${used} / ${quotaAmount(quota.total)}`;
}

function AccountHealth({ job, item, loading }) {
  if (job.skipPool) return <span aria-label="不适用">—</span>;
  if (loading && !item) return <div className="account-health"><span className="account-health-pending">读取账号状态…</span></div>;
  if (!item) return null;
  const state = accountState(job, item);
  const message = item.error || item.message || (state.kind === "reauth"
    ? "在更多操作中重新授权。"
    : "打开账号详情核对绑定状态。");
  return (
    <div className="account-health">
      <span className={`account-health-pill ${state.kind}`}>{state.label}</span>
      {item.accountID && <span className="account-number">#{item.accountID}</span>}
      {quotaPair(item) && <span className="account-quota-chip">{quotaPair(item)}</span>}
      {state.attention && message && <p className="account-issue" role="alert"><span className="sr-only">{item.accountID ? `账号 #${item.accountID}` : shortId(job.id)}：</span>{message}</p>}
    </div>
  );
}

function AccountSummary({ jobs, hasSnapshot, details, loading, error, updatedAt, onRefresh }) {
  const poolJobs = jobs.filter((job) => accountCategory(job) === "pool");
  const localJobs = jobs.filter((job) => accountCategory(job) === "local");
  const items = poolJobs.map((job) => ({ job, item: details[job.id] })).filter(({ item }) => item);
  const onlineCount = items.filter(({ item }) => accountIsOnline(item)).length;
  const reauthCount = items.filter(({ job, item }) => accountNeedsReauth(job, item)).length;
  const issueCount = items.filter(({ job, item }) => accountState(job, item).attention).length;
  const totalQuota = configuredQuota(items.map(({ item }) => item), "total");
  const usedQuota = configuredQuota(items.map(({ item }) => item), "used");
  const unknownCount = poolJobs.length - items.length;
  return (
    <section className="account-summary" aria-label="账号概览">
      <div className="account-summary-grid">
        <div>
          <span>号池账号</span>
          <strong className={hasSnapshot ? undefined : "metric-unknown"}>{hasSnapshot ? poolJobs.length : "—"}</strong>
          {hasSnapshot && <small>非号池 {localJobs.length} · 共 {jobs.length}</small>}
        </div>
        <div><span>当前在线</span><strong className={items.length ? "online-value" : "metric-unknown"}>{items.length ? onlineCount : "—"}</strong></div>
        <div><span>需要处理</span><strong className={!items.length ? "metric-unknown" : issueCount ? "reauth-value" : ""}>{items.length ? issueCount : "—"}</strong></div>
        <div className="quota-metric"><span>配置总额度</span><strong>{totalQuota.text}</strong>{totalQuota.count > 0 && <small>覆盖 {totalQuota.count}/{jobs.length} 个账号</small>}</div>
      </div>
      <div className="overview-readout">
        <details>
          <summary>统计口径与明细</summary>
          <div className="overview-extra-metrics">
            <div><span>非号池账号</span> <strong>{hasSnapshot ? localJobs.length : "—"}</strong></div>
            <div><span>待重新授权</span> <strong>{items.length ? reauthCount : "—"}</strong></div>
            <div className="quota-metric"><span>配置额度已用</span><strong>{usedQuota.text}</strong>{usedQuota.count > 0 && <small>覆盖 {usedQuota.count}/{jobs.length} 个账号</small>}</div>
          </div>
          <p className="account-summary-note">OAuth 订阅额度未提供；累计扣费见账号详情。在线指账号可调度。{hasSnapshot && !poolJobs.length ? " 当前暂无号池账号。" : unknownCount > 0 ? ` ${unknownCount} 个号池账号状态待读取。` : ""}</p>
        </details>
        <div className="overview-update">
          <span>{updatedAt ? `更新于 ${new Date(updatedAt).toLocaleTimeString()}` : "等待账号快照"}</span>
          <button type="button" className="overview-link account-summary-refresh" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={14} className={loading ? "spin" : ""} />刷新
          </button>
        </div>
      </div>
      {error && <div className="account-summary-error" role="alert">账号状态读取失败：{error}；可点击刷新重试。</div>}
    </section>
  );
}

function EmailChangeWait({ until }) {
  const [now, setNow] = useState(Date.now);
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= until) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [until]);

  if (!seconds) return <div role="status">已满 25 小时，请查看换绑状态。</div>;
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return <div role="timer">距换绑复查还有 {parts.map((part) => String(part).padStart(2, "0")).join(":")}</div>;
}

function JobRow(props) {
  return <TaskRow {...props} />;
}

function formatSubscriptionPlatform(sub) {
  if (!sub) return "";
  const p = String(sub.platform || "").toLowerCase();
  if (!p || p === "chatgpt_not_purchased" || p === "not_purchased" || p === "none") return "";
  if (p.includes("android") || p.includes("google")) return "Google Play";
  if (p.includes("ios") || p.includes("apple")) return "App Store";
  if (sub.isStripe || p === "chatgpt_web") return "Web(Stripe)";
  return p || "";
}

function formatSubscriptionPlan(planType) {
  const key = String(planType || "").toLowerCase();
  if (key === "plus") return ["Plus", "plus"];
  if (key === "pro") return ["Pro", "pro"];
  if (key === "team") return ["Team", "team"];
  if (key === "enterprise") return ["Enterprise", "team"];
  return ["Free", "free"];
}

function NurtureSubscriptionBadge({ sub }) {
  if (!sub) return null;
  const [planLabel, planClass] = formatSubscriptionPlan(sub.planType);
  const countryCurrency = [sub.priceCountry, sub.billingCurrency].filter(Boolean).join("/");
  const platformLabel = formatSubscriptionPlatform(sub);
  const endIso = sub.cancelsAt || sub.activeUntil || sub.expiresAt || "";
  const endShort = endIso ? journalTime(endIso).slice(0, 10) : "";
  const endVerb = sub.cancelsAt ? "取消" : (sub.willRenew === false ? "到期" : "续费");
  const isFreePromo = sub.promoCampaign === "plus-1-month-free" || sub.discountPercent === 100;
  const eligiblePromoLabel = sub.isHalfPrice
    ? `半价资格${sub.eligiblePromo?.durationPeriods ? ` · ${sub.eligiblePromo.durationPeriods}个月5折` : " · 5折"}`
    : (sub.eligiblePromo?.label ? `促销 · ${sub.eligiblePromo.label}` : "");
  return (
    <div className="nurture-sub-line" title={endIso ? `到期/续费时间：${journalTime(endIso)}` : (sub.eligiblePromo?.id ? `命中活动：${sub.eligiblePromo.id}` : undefined)}>
      <span className={`nurture-plan-pill ${sub.isDelinquent ? "delinquent" : planClass}`}>
        {planLabel}{sub.isDelinquent ? " · 欠费" : ""}
      </span>
      {eligiblePromoLabel && <span className={`nurture-promo-pill${sub.isHalfPrice ? " halfprice" : ""}`}>{eligiblePromoLabel}</span>}
      {isFreePromo && <span className="nurture-promo-pill">首月免费</span>}
      {countryCurrency && <span className="nurture-sub-meta">{countryCurrency}</span>}
      {platformLabel && <span className="nurture-sub-meta">{platformLabel}</span>}
      {endShort && <span className="nurture-sub-meta">{endShort} {endVerb}</span>}
    </div>
  );
}

function isPermanentBanMessage(value) {
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated|do not have an account because it has been deleted|账号已被封禁|账号已封禁/i.test(String(value || ""));
}

function compactRowErrorMessage(value) {
  const raw = String(value || "");
  if (/(?:invalid|incorrect|wrong)[_\s-]*(?:username|email)[_\s-]*or[_\s-]*password/i.test(raw)) {
    return "账号或密码错误：请检查邮箱是否已换绑、密码是否修改，或账号已被封禁";
  }
  const full = extractResponseMessage(raw);
  if (!full) return "";
  if (isPermanentBanMessage(full)) return "账号已封禁或已停用";
  if (/^Login failed\. Please try again or seek help at https:\/\/help\.openai\.com\/?$/i.test(full.trim())) {
    return "登录被 OpenAI 拒绝（可能是密码错误、邮箱已换绑或账号受限，请查看日志核对）";
  }
  return full;
}

function NurtureHealth({ job }) {
  const status = job.nurtureStatus || (job.sessionReady ? "alive" : "pending");
  const isBanned = Boolean(job.autoRepairBlocked || isPermanentBanMessage(job.lastError) || isPermanentBanMessage(job.nurtureLastError));
  const labels = {
    alive: ["保活正常", "online"],
    stopped: ["已停止保活", "stopped"],
    expired: [isBanned ? "已封号" : "会话失效", "offline"],
    relogin: ["自动重登中", "pending"],
    error: ["同步异常", "reauth"],
    pending: ["待登录", "pending"],
  };
  const [label, kind] = labels[status] || labels.pending;
  const lastAt = job.nurtureLastKeepaliveAt ? journalTime(job.nurtureLastKeepaliveAt).slice(5) : "";
  const nextAt = status === "stopped" ? "" : (job.nurtureNextKeepaliveAt ? journalTime(job.nurtureNextKeepaliveAt).slice(5) : "");
  return (
    <div className="account-health nurture-health">
      <span className={`account-health-pill ${kind}`}>
        {(job.nurtureKeepaliveBusy || status === "relogin") && <LoaderCircle size={11} className="spin" />}
        {job.nurtureKeepaliveBusy ? "保活同步中" : label}
      </span>
      {job.nurtureKeepaliveCount > 0 && <span className="nurture-meta">已保活 {job.nurtureKeepaliveCount} 次</span>}
      {(lastAt || nextAt) && (
        <span className="nurture-meta">
          {lastAt ? `上次 ${lastAt}` : ""}{lastAt && nextAt ? " · " : ""}{nextAt ? `下次 ${nextAt}` : ""}
        </span>
      )}
      <NurtureSubscriptionBadge sub={job.nurtureSubscription} />
      {status !== "stopped" && !isBanned && job.nurtureLastError && <p className="account-issue" role="status">{job.nurtureLastError}</p>}
    </div>
  );
}

const TaskRow = React.memo(function TaskRow({ accountActions, onLocate, onKeepalive, onNurtureAuthorize, onRefreshSubscription, onQueryQuota, onOpenBillingPortal, onToggleHalfPriceUsed, onShareHalfPrice, onEnablePool, onMoveToNurture, onJobUpdated, job, token, expanded, onToggleLogs, onError, selected, onToggleSelected, selectionSupported, smsProviderAvailable, smsProvider, sms688Automatic, gptpluschSmsAutomatic, onUpload, sub2apiUploadAvailable, totpSetupAvailable, passwordAddAvailable, emailChangeAvailable, emailPoolAvailable, onEmailPoolChanged, forceReloginAvailable, accountProxyUrl, linkedAccountEnabled, linkedAccount, linkedAccountLoading }) {
  const terminal = ["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status);
  const [value, setValue] = useState("");
  const [smsCdk, setSmsCdk] = useState("");
  const [replacingCdk, setReplacingCdk] = useState(false);
  const [replaceCdkValue, setReplaceCdkValue] = useState("");
  const [inputError, setInputError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionBusyLabel, setActionBusyLabel] = useState("");
  const [mobileCollapsed, setMobileCollapsed] = useState(terminal);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [copyNotice, setCopyNotice] = useState(null);
  const [emailCopied, setEmailCopied] = useState(false);
  const [rowFlash, setRowFlash] = useState("");
  const [usedFeedback, setUsedFeedback] = useState("");
  const [shareFeedback, setShareFeedback] = useState("");
  const [proxyIpCopied, setProxyIpCopied] = useState(false);
  const copyNoticeTimer = useRef(null);
  const rowFlashTimer = useRef(null);
  const usedFeedbackTimer = useRef(null);
  const shareFeedbackTimer = useRef(null);

  function flashRowFeedback(message, tone = "success", durationMs) {
    if (message) {
      setCopyNotice({ message, tone });
      if (copyNoticeTimer.current) window.clearTimeout(copyNoticeTimer.current);
      const ttl = durationMs ?? (tone === "error" ? 6000 : tone === "info" ? 3200 : 2400);
      copyNoticeTimer.current = window.setTimeout(() => setCopyNotice(null), ttl);
    }
    const flashClass = tone === "error" ? "error" : "success";
    setRowFlash("");
    requestAnimationFrame(() => setRowFlash(flashClass));
    if (rowFlashTimer.current) window.clearTimeout(rowFlashTimer.current);
    rowFlashTimer.current = window.setTimeout(() => setRowFlash(""), 950);
  }
  const [changeEmailOpen, setChangeEmailOpen] = useState(false);
  const [changeEmail, setChangeEmail] = useState({ newEmail: "", mailApiUrl: "", mailRequestBody: "" });
  const [changeEmailError, setChangeEmailError] = useState("");
  const [updateAccountOpen, setUpdateAccountOpen] = useState(false);
  const [updateAccountLoading, setUpdateAccountLoading] = useState(false);
  const [updateAccountForm, setUpdateAccountForm] = useState({ email: "", password: "", totpSecret: "", mailApiUrl: "" });
  const [updateAccountPaste, setUpdateAccountPaste] = useState("");
  const [updateAccountError, setUpdateAccountError] = useState("");
  const updateAccountLoadId = useRef(0);
  const updateAccountMailSyncedEmail = useRef("");
  const [emailChangeMode, setEmailChangeMode] = useState(null);
  const [poolAvailable, setPoolAvailable] = useState(emailPoolAvailable || 0);
  const [poolTierCounts, setPoolTierCounts] = useState(null);
  const [changeEmailPoolTier, setChangeEmailPoolTier] = useState("temp");
  const changeMode = emailChangeMode || (poolAvailable > 0 ? "pool" : "api");
  const useEmailPool = changeMode === "pool";
  const useMailboxApi = changeMode === "api";
  const selectedPoolTierAvailable = poolTierCounts
    ? (changeEmailPoolTier === "long" ? poolTierCounts.long : poolTierCounts.temp)
    : poolAvailable;
  const actionsId = `job-actions-${job.id}`;
  const menu = useRowMenu(actionsOpen, setActionsOpen);

  useEffect(() => { setValue(""); setInputError(""); }, [job.status]);
  useEffect(() => {
    if (job.status !== "phone") setSmsCdk("");
    if (!["phone", "phone_otp"].includes(job.status)) {
      setReplacingCdk(false);
      setReplaceCdkValue("");
    }
  }, [job.status]);
  useEffect(() => {
    if (!terminal) setMobileCollapsed(false);
  }, [terminal]);
  useLayoutEffect(() => setActionsOpen(false), [job.status]);

  async function runTrackedAction(label, fn) {
    if (typeof fn !== "function") return null;
    setActionBusyLabel(label);
    setSubmitting(true);
    try {
      const result = await fn();
      if (result && typeof result === "object" && result.message) {
        flashRowFeedback(result.message, result.tone || (result.ok === false ? "error" : "success"));
      }
      return result;
    } catch (actionError) {
      flashRowFeedback(actionError?.message || "操作失败", "error");
      return { ok: false, error: actionError?.message || "操作失败" };
    } finally {
      setSubmitting(false);
      setActionBusyLabel("");
    }
  }

  async function copyEmail() {
    try {
      await copyTextToClipboard(job.email);
      setEmailCopied(true);
      window.setTimeout(() => setEmailCopied(false), 1800);
      flashRowFeedback("账号已复制", "success");
    } catch {
      flashRowFeedback(`复制失败，请手动选择账号：${job.email}`, "error");
    }
  }

  async function copyAccountInfo() {
    await runTrackedAction("正在读取账号信息…", async () => {
      try {
        const creds = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/credentials`, {
          method: "POST",
          body: JSON.stringify({}),
        });
        const mailTarget = creds.mailApiUrl || creds.mailRequestBody || "";
        const parts = [creds.email || job.email, creds.password || "", creds.totpSecret || ""];
        if (mailTarget) parts.push(mailTarget);
        await copyTextToClipboard(parts.join("----"));
        flashRowFeedback("账号信息已复制", "success");
      } catch (requestError) {
        flashRowFeedback(requestError.message || "复制账号信息失败", "error");
      }
    });
  }

  async function handleToggleHalfPriceUsed() {
    if (!onToggleHalfPriceUsed) return;
    const outcome = await onToggleHalfPriceUsed();
    if (outcome?.ok) {
      const label = outcome.used ? "已标记已用" : "已改为未使用";
      setUsedFeedback(label);
      if (usedFeedbackTimer.current) window.clearTimeout(usedFeedbackTimer.current);
      usedFeedbackTimer.current = window.setTimeout(() => setUsedFeedback(""), 1800);
      flashRowFeedback(label, "success");
    } else if (outcome?.message) {
      flashRowFeedback(outcome.message, "error");
    }
  }

  async function handleShareHalfPrice() {
    if (!onShareHalfPrice) return;
    const outcome = await onShareHalfPrice();
    if (outcome?.ok) {
      const label = outcome.copied ? "已复制链接" : "已生成链接";
      setShareFeedback(label);
      if (shareFeedbackTimer.current) window.clearTimeout(shareFeedbackTimer.current);
      shareFeedbackTimer.current = window.setTimeout(() => setShareFeedback(""), 2200);
      flashRowFeedback(outcome.copied ? "礼品卡链接已复制" : "礼品卡链接已生成", "success");
    } else if (outcome?.message) {
      flashRowFeedback(outcome.message, "error");
    }
  }

  async function copyProxyIp() {
    if (!job.proxyIp) return;
    try {
      await copyTextToClipboard(job.proxyIp);
      setProxyIpCopied(true);
      window.setTimeout(() => setProxyIpCopied(false), 1600);
      flashRowFeedback("代理 IP 已复制", "success");
    } catch {
      flashRowFeedback(`复制代理 IP 失败，请手动复制：${job.proxyIp}`, "error");
    }
  }

  async function sendInput(action, submittedValue = value) {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/input`, {
        method: "POST",
        body: JSON.stringify({ action, value: submittedValue }),
      });
      setValue("");
      setInputError("");
      onError("");
    } catch (requestError) {
      setInputError(`${job.email}：${requestError.message}`);
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function cancel() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/cancel`, { method: "POST" });
      flashRowFeedback("任务已取消", "info");
    } catch (requestError) {
      flashRowFeedback(`取消失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function retry() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/retry`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已重新加入任务队列", "info");
    } catch (requestError) {
      flashRowFeedback(`重试失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function regenerate() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/regenerate`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已发起重新授权", "info");
    } catch (requestError) {
      flashRowFeedback(`重新授权失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function forceRelogin() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/relogin`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback(job.sessionOnly ? "已开始重新获取 Session" : "已开始重新登录并授权", "info");
    } catch (requestError) {
      flashRowFeedback(`重新登录失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function setupTotp() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/setup-2fa`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已启动设置 2FA", "info");
    } catch (requestError) {
      flashRowFeedback(`设置 2FA 失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function rotateTotp() {
    if (!window.confirm(`确定在线更换 ${job.email} 的 2FA 密钥吗？将自动关闭原 2FA、重新生成并激活新 2FA 密钥，并自动更新本地保存与礼品卡。`)) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/rotate-2fa`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已启动更换 2FA", "info");
    } catch (requestError) {
      flashRowFeedback(`更换 2FA 失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function clearOtherSessions() {
    if (!window.confirm(`确定清空 ${job.email} 的其他设备会话吗？将触发 ChatGPT 全设备注销并使用已保存凭据重新登录建立干净会话。`)) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/clear-sessions`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已启动清空其他会话", "info");
    } catch (requestError) {
      flashRowFeedback(`清空会话失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function addPassword() {
    if (!window.confirm("确定为该账号生成并添加随机强密码吗？成功后会自动更新账号原始信息。")) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/add-password`, {
        method: "POST",
        body: JSON.stringify({ proxyUrl: accountProxyUrl.trim() }),
      });
      flashRowFeedback("已启动添加密码", "info");
    } catch (requestError) {
      flashRowFeedback(`添加密码失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function openUpdateAccount() {
    const loadId = ++updateAccountLoadId.current;
    setUpdateAccountError("");
    setUpdateAccountPaste("");
    setUpdateAccountForm({ email: job.email || "", password: "", totpSecret: "", mailApiUrl: "" });
    updateAccountMailSyncedEmail.current = job.email || "";
    setUpdateAccountLoading(true);
    setUpdateAccountOpen(true);
    try {
      const creds = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/credentials`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (updateAccountLoadId.current !== loadId) return;
      const loadedEmail = creds.email || job.email || "";
      updateAccountMailSyncedEmail.current = loadedEmail;
      setUpdateAccountForm({
        email: loadedEmail,
        password: creds.password || "",
        totpSecret: creds.totpSecret || "",
        mailApiUrl: creds.mailApiUrl || "",
      });
    } catch (requestError) {
      if (updateAccountLoadId.current !== loadId) return;
      setUpdateAccountError(requestError.message || "读取当前账号资料失败，可手动填写后保存");
    } finally {
      if (updateAccountLoadId.current === loadId) setUpdateAccountLoading(false);
    }
  }

  function handleUpdateAccountEmailChange(nextEmail) {
    setUpdateAccountForm((current) => {
      const syncedUrl = syncMailApiUrlEmail(current.mailApiUrl, updateAccountMailSyncedEmail.current, nextEmail);
      if (syncedUrl !== current.mailApiUrl) {
        updateAccountMailSyncedEmail.current = nextEmail.trim();
      }
      return {
        ...current,
        email: nextEmail,
        mailApiUrl: syncedUrl,
      };
    });
  }

  function applyUpdateAccountPaste() {
    const parsed = parseAccountUpdatePaste(updateAccountPaste);
    if (!parsed) {
      setUpdateAccountError("未识别到账号、密码、2FA 密钥或接码地址，请检查粘贴格式");
      return;
    }
    setUpdateAccountForm((current) => {
      const nextEmail = parsed.email !== undefined ? parsed.email : current.email;
      let nextMailApiUrl = parsed.mailApiUrl !== undefined ? parsed.mailApiUrl : current.mailApiUrl;
      if (parsed.mailApiUrl === undefined && parsed.email !== undefined) {
        const syncedUrl = syncMailApiUrlEmail(current.mailApiUrl, updateAccountMailSyncedEmail.current, nextEmail);
        if (syncedUrl !== current.mailApiUrl) {
          nextMailApiUrl = syncedUrl;
          updateAccountMailSyncedEmail.current = nextEmail.trim();
        }
      } else if (parsed.mailApiUrl !== undefined && nextEmail) {
        updateAccountMailSyncedEmail.current = nextEmail.trim();
      }
      return {
        email: nextEmail,
        password: parsed.password !== undefined ? parsed.password : current.password,
        totpSecret: parsed.totpSecret !== undefined ? parsed.totpSecret : current.totpSecret,
        mailApiUrl: nextMailApiUrl,
      };
    });
    setUpdateAccountPaste("");
    setUpdateAccountError("");
  }

  async function submitUpdateAccount(event) {
    event.preventDefault();
    setSubmitting(true);
    setUpdateAccountError("");
    try {
      const result = await apiFetch(token, `/api/jobs/${encodeURIComponent(job.id)}/update-account`, {
        method: "POST",
        body: JSON.stringify({
          email: updateAccountForm.email.trim(),
          password: updateAccountForm.password,
          totpSecret: updateAccountForm.totpSecret.trim(),
          mailApiUrl: updateAccountForm.mailApiUrl.trim(),
        }),
      });
      setUpdateAccountOpen(false);
      onJobUpdated?.(result.job);
      onError("");
      flashRowFeedback(
        result.remotePending
          ? "本地账号已更新，远程邮箱待重试"
          : result.remoteUpdated
            ? "账号与远程邮箱已更新"
            : "账号资料已更新",
      );
    } catch (requestError) {
      setUpdateAccountError(requestError.message || "更新账号资料失败");
    } finally {
      setSubmitting(false);
    }
  }

  async function openChangeEmail() {
    setChangeEmail({ newEmail: "", mailApiUrl: "", mailRequestBody: "" });
    setChangeEmailError("");
    setPoolAvailable(emailPoolAvailable || 0);
    setPoolTierCounts(null);
    setChangeEmailPoolTier("temp");
    setEmailChangeMode(null);
    setChangeEmailOpen(true);
    try {
      const data = await apiFetch(token, "/api/email-pool");
      setPoolAvailable(data.available || 0);
      if (typeof data.availableTemp === "number" || typeof data.availableLong === "number") {
        setPoolTierCounts({ temp: Number(data.availableTemp || 0), long: Number(data.availableLong || 0) });
      }
    } catch {
      setPoolAvailable(emailPoolAvailable || 0);
    }
  }

  async function submitChangeEmail(event) {
    event.preventDefault();
    setSubmitting(true);
    setChangeEmailError("");
    try {
      await apiFetch(token, `/api/jobs/${job.id}/change-email`, {
        method: "POST",
        body: JSON.stringify({
          usePool: useEmailPool,
          ...(useEmailPool ? { poolTier: changeEmailPoolTier } : {}),
          newEmail: useEmailPool ? "" : changeEmail.newEmail.trim(),
          mailApiUrl: useMailboxApi ? changeEmail.mailApiUrl.trim() : "",
          mailRequestBody: useMailboxApi ? changeEmail.mailRequestBody : "",
          proxyUrl: accountProxyUrl.trim(),
        }),
      });
      setChangeEmailOpen(false);
      onEmailPoolChanged?.();
      onError("");
    } catch (requestError) {
      setChangeEmailError(`${changeEmail.newEmail.trim() || job.email}：${requestError.message}`);
    } finally {
      setSubmitting(false);
    }
  }

  async function retryRemoteEmail() {
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/change-email`, {
        method: "POST",
        body: JSON.stringify({ retryRemote: true, retryApply: true }),
      });
      flashRowFeedback("已发起远程邮箱同步重试", "info");
    } catch (requestError) {
      flashRowFeedback(`远程同步失败：${requestError.message}`, "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function copyTotpSecret() {
    try {
      await copyTextToClipboard(job.totpSetupSecret || "");
      flashRowFeedback("2FA 密钥已复制", "success");
    } catch {
      flashRowFeedback("无法自动复制，请手动选择 2FA 密钥", "error");
    }
  }

  async function requestSmsNumber() {
    if (submitting || job.smsStatus === "requesting") return;
    if (gptpluschSmsAutomatic && !smsCdk.trim()) return;
    if (!gptpluschSmsAutomatic && !sms688Automatic && !smsProvider.ready) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/sms-number`, {
        method: "POST",
        body: JSON.stringify(gptpluschSmsAutomatic ? { cdk: smsCdk.trim() } : sms688Automatic ? {} : { providerId: smsProvider.id, config: smsProvider.config }),
      });
      setSmsCdk("");
      setInputError("");
      onError("");
    } catch (requestError) {
      setInputError(`${job.email}：${requestError.message}，请核对 ${gptpluschSmsAutomatic ? "短效接码 CDK 与接码状态" : sms688Automatic ? "SMS688 配置" : `${smsProvider.name} 配置`} 后重试`);
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function smsAction(action) {
    if (submitting) return;
    setSubmitting(true);
    setInputError("");
    try {
      await apiFetch(token, `/api/jobs/${job.id}/${action}`, { method: "POST", body: JSON.stringify({ pool: true }) });
    } catch (error) {
      setInputError(`${job.email}：${error.message}，请刷新当前账号状态后重试`);
    } finally { setSubmitting(false); }
  }

  async function replaceSmsCdk({ usePool = false } = {}) {
    if (submitting) return;
    if (!usePool && !replaceCdkValue.trim()) return;
    setSubmitting(true);
    try {
      await apiFetch(token, `/api/jobs/${job.id}/sms-number`, {
        method: "POST",
        body: JSON.stringify(usePool ? { pool: true, replace: true } : { cdk: replaceCdkValue.trim(), replace: true }),
      });
      setReplaceCdkValue("");
      setReplacingCdk(false);
      setInputError("");
      onError("");
    } catch (requestError) {
      setInputError(`${job.email}：${requestError.message}`);
      onError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function download() {
    try {
      const response = await fetch(`/api/jobs/${job.id}/download`, {
        headers: { "x-console-token": token },
      });
      if (!response.ok) throw new Error((await response.json()).error || "下载失败");
      await saveDownloadResponse(response, `${job.email}-sub2api-import-oauth-${localTimestamp()}.json`);
      flashRowFeedback("已开始下载凭据", "success");
    } catch (requestError) {
      flashRowFeedback(`下载失败：${requestError.message}`, "error");
    }
  }

  const operationAt = job.lastOperationAt || job.createdAt;
  const operationTime = journalTime(operationAt);
  const automaticPhone = (sms688Automatic || gptpluschSmsAutomatic) && (["phone", "phone_otp"].includes(job.status) || job.smsStatus === "switching");
  const inputConfig = automaticPhone ? null : getInputConfig(job.status, job.currentPhone);
  const isQueued = job.status === "queued";
  const isRunning = ["starting", "working", "finalizing", "refreshing", "totp_starting", "password_add_starting", "change_email_starting"].includes(job.status);
  const isWaitingInput = ["email_otp", "phone", "phone_otp", "change_email_otp", "totp_setup_otp"].includes(job.status);
  const isActiveTask = isQueued || isRunning || isWaitingInput;
  const activeTaskKind = isRunning ? "running" : isWaitingInput ? "waiting" : isQueued ? "queued" : "";
  const rowProgress = actionBusyLabel
    ? { active: true, indeterminate: true, percent: 60, tone: "running", label: actionBusyLabel }
    : job.nurtureKeepaliveBusy
      ? { active: true, indeterminate: true, percent: 65, tone: "running", label: "正在同步保活…" }
      : isRunning
        ? {
            active: true,
            indeterminate: true,
            percent: job.status === "finalizing" ? 88 : job.status === "working" ? 58 : 30,
            tone: "running",
            label: job.prompt || `${operationLabel(job.lastOperationType)}执行中…`,
          }
        : isWaitingInput
          ? { active: true, indeterminate: false, percent: 72, tone: "waiting", label: job.prompt || "等待验证处理…" }
          : isQueued
            ? {
                active: true,
                indeterminate: true,
                percent: 18,
                tone: "queued",
                label: job.queuePosition > 0 ? `排队中 · 前方 ${Math.max(0, job.queuePosition - 1)} 条` : "排队等待执行…",
              }
            : null;

  return (
    <tr className={`job-row status-${job.status}${isActiveTask ? " is-active-task" : ""}${rowProgress?.active ? " is-busy-action" : ""}${rowFlash === "error" ? " row-feedback-flash-error" : rowFlash ? " row-feedback-flash" : ""}${job.skipPool || (linkedAccountEnabled && linkedAccount && !linkedAccount.accountID) ? " pool-unlinked" : ""}${(job.skipPool || job.sessionOnly) && Number.isInteger(job.localBatchColor) && job.localBatchColor >= 0 && job.localBatchColor < 7 ? ` local-batch-color-${job.localBatchColor}` : ""}${mobileCollapsed ? " mobile-collapsed" : ""}`}>
      <td className="select-cell" data-label="选择">
        <label><input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelected}
          disabled={!selectionSupported}
          aria-label={`选择 ${job.email}`}
        /></label>
      </td>
      <td data-label="账号">
        <div className="account-cell">
          <div className="account-details">
            <div className="account-identity"><button className="identity-link" type="button" disabled={!accountActions} onClick={accountActions?.detail}><strong title={job.email}>{job.email}</strong></button><button type="button" className={`copy-account${emailCopied ? " is-copied" : ""}`} aria-label={`复制账号 ${job.email}`} onClick={copyEmail}>{emailCopied ? <Check size={13} /> : <Copy size={13} />}</button></div>
            {job.sessionOnly && accountActions && <button type="button" className="account-session-copy" disabled={accountActions.busy} onClick={accountActions.copy}>
              {accountActions.busy ? <LoaderCircle className="spin" size={13} /> : <Copy size={13} />}
              {accountActions.busy ? "正在获取 Session…" : "复制 Session"}
            </button>}
            <div className="account-meta"><span>{shortId(job.id)}</span></div>
            {job.emailRenamedFrom && <div className="account-renamed-from" title={`原邮箱：${job.emailRenamedFrom}`}>原 {job.emailRenamedFrom}</div>}
            {rowProgress?.active && (
              <div className={`row-progress-wrap tone-${rowProgress.tone}`} role="status" aria-live="polite">
                <div className="row-progress-track" aria-hidden="true">
                  <div
                    className={`row-progress-fill${rowProgress.indeterminate ? " indeterminate" : ""}`}
                    style={rowProgress.indeterminate ? undefined : { width: `${rowProgress.percent}%` }}
                  />
                </div>
                <span className="row-progress-label">
                  {rowProgress.tone === "running" && <LoaderCircle size={11} className="spin" />}
                  {rowProgress.label}
                </span>
              </div>
            )}
            {copyNotice?.message && (
              <div
                className={`account-copy-notice tone-${copyNotice.tone || "success"}`}
                role={copyNotice.tone === "error" ? "alert" : "status"}
              >
                {copyNotice.tone === "error"
                  ? <CircleAlert size={12} aria-hidden="true" />
                  : <Check size={12} aria-hidden="true" />}
                <span>{copyNotice.message}</span>
                <button
                  type="button"
                  className="account-copy-dismiss"
                  onClick={() => setCopyNotice(null)}
                  aria-label="关闭提示"
                >
                  <X size={11} />
                </button>
              </div>
            )}
            {accountActions?.notice}
          </div>
        </div>
      </td>
      <td data-label="登录方式">
        <div className="login-meta">
          {job.nurture ? <span className="local-account-tag">养号保活</span>
            : job.sessionOnly ? <span className="local-account-tag">仅获取 Session</span>
            : job.skipPool ? <span className="local-account-tag">仅授权 · 不入池</span>
            : <LoginMethodBadge job={job} />}
          <span className="card-operation">· {operationLabel(job.lastOperationType)}</span>
          {/* journal-weekly-tag */}
        </div>
        <div className="nurture-row-tags" aria-label="账号标签">
          <span
            className={`nurture-row-tag ${job.emailRenamedFrom ? "email-renamed" : "email-unrenamed"}`}
            title={job.emailRenamedFrom ? `原邮箱：${job.emailRenamedFrom}` : "尚未换绑邮箱"}
          >
            {job.emailRenamedFrom ? "已换绑邮箱" : "未换绑邮箱"}
          </span>
          {job.nurture && (Array.isArray(job.nurtureTags) ? job.nurtureTags : []).map((tag) => (
            <span
              key={tag}
              className={`nurture-row-tag${tag === "已接码" ? " verified" : tag === "未接码" ? " unverified" : tag === "已导出" ? " exported" : tag === "半价资格" ? " halfprice" : ""}`}
              title={tag === "已导出" && job.exportedAt ? `导出时间：${journalTime(job.exportedAt)}` : undefined}
            >
              {tag === "已导出" && job.exportedAt ? `已导出 ${journalTime(job.exportedAt).slice(5)}` : tag}
            </span>
          ))}
          {!job.nurture && job.exported && (
            <span
              className="nurture-row-tag exported"
              title={job.exportedAt ? `导出时间：${journalTime(job.exportedAt)}` : undefined}
            >
              {job.exportedAt ? `已导出 ${journalTime(job.exportedAt).slice(5)}` : "已导出"}
            </span>
          )}
        </div>
      </td>
      <td data-label="状态"><StatusBadge status={job.status} /></td>
      <td data-label={job.nurture ? "保活状态" : "号池状态"}>{job.nurture ? <NurtureHealth job={job} /> : (
        <div className="account-health-cell">
          {linkedAccountEnabled && !(job.skipPool && job.nurtureSubscription)
            ? <AccountHealth job={job} item={linkedAccount} loading={linkedAccountLoading} />
            : (!job.nurtureSubscription ? "—" : null)}
          {job.nurtureSubscription && <NurtureSubscriptionBadge sub={job.nurtureSubscription} />}
        </div>
      )}</td>
      <td className="step-cell" data-label="当前操作">
        <div className="step-header">
          <span className="operation-kind">{operationLabel(job.lastOperationType)}</span>
          {isRunning && (
            <span className="step-live-pill running">
              <LoaderCircle size={11} className="spin" />执行中
            </span>
          )}
          {isQueued && (
            <span className="step-live-pill queued">
              排队中{job.queuePosition > 0 ? ` · #${job.queuePosition}` : ""}
            </span>
          )}
          {isWaitingInput && (
            <span className="step-live-pill waiting">
              <span className="sms-live-dot" aria-hidden="true" />待处理
            </span>
          )}
          {isActiveTask && (
            <button
              type="button"
              className={`step-log-toggle${expanded ? " open" : ""}`}
              onClick={onToggleLogs}
              aria-expanded={expanded}
              title={expanded ? "收起实时日志" : "查看实时日志"}
            >
              <FileText size={11} />
              {expanded ? "收起日志" : "日志"}
            </button>
          )}
        </div>
        {!rowProgress?.active && job.prompt && (
          <div className="prompt-line">{job.prompt}</div>
        )}
        <div className="step-compact-meta">
          <span className={`step-result-tag status-${job.status}`}>
            {isRunning ? "执行中" : isWaitingInput ? "待处理" : isQueued ? "排队中" : job.status === "completed" ? "执行成功" : job.status === "failed" ? "执行失败" : job.status === "canceled" ? "已取消" : "已暂停"}
          </span>
          {(job.updatedAt || job.lastOperationAt) && (
            <span className="step-meta-time" title={`最近执行：${journalTime(job.updatedAt || job.lastOperationAt)}`}>
              更新 {journalTime(job.updatedAt || job.lastOperationAt).slice(5)}
            </span>
          )}
        </div>
        {job.lastLogLine && (
          <button
            type="button"
            className="step-mini-log"
            onClick={onToggleLogs}
            title={`最新日志（点击展开完整日志）：${job.lastLogLine}`}
          >
            {job.lastLogLine}
          </button>
        )}
        {(job.proxyIp || job.proxyCountry || (job.proxyProtected && isRunning)) && (
          <div className="proxy-protected-line">
            {job.proxyIp ? (
              <button
                type="button"
                className={`proxy-exit-ip${proxyIpCopied ? " copied" : ""}`}
                onClick={copyProxyIp}
                title={proxyIpCopied ? "已复制代理 IP" : `点击复制当前代理 IP：${job.proxyIp}`}
              >
                <code>{job.proxyIp}</code>
                {proxyIpCopied ? <Check size={11} /> : <Copy size={11} />}
              </button>
            ) : isRunning ? (
              <span className="proxy-exit-probing"><LoaderCircle size={11} className="spin" />检测出口 IP…</span>
            ) : null}
            {job.proxyCountry && (
              <span className="proxy-exit-country">
                <Globe2 size={11} />
                {formatProxyCountry(job.proxyCountry)}
              </span>
            )}
          </div>
        )}
        {inputError && <div className="row-error" role="alert"><CircleAlert size={13} aria-hidden="true" /><span>{inputError}</span></div>}
        {(() => {
          if (isRunning || isQueued) return null;
          const rawLastError = job.lastError && job.status !== "completed" ? extractResponseMessage(job.lastError) : "";
          const showLastError = Boolean(rawLastError && rawLastError !== String(job.prompt || "").trim());
          const compactLastError = showLastError ? compactRowErrorMessage(rawLastError) : "";
          const rawBlocked = job.autoRepairBlocked ? extractResponseMessage(job.autoRepairBlockedReason || "账号已不可用") : "";
          const compactBlocked = rawBlocked ? compactRowErrorMessage(rawBlocked) : "";
          const showBlockedSeparately = Boolean(
            job.autoRepairBlocked
            && !job.nurture
            && (!showLastError || compactBlocked !== compactLastError),
          );
          return (
            <>
              {showLastError && (
                <div className="row-error compact-row-error" title={rawLastError}>
                  <CircleAlert size={13} aria-hidden="true" />
                  <span>{compactLastError}</span>
                </div>
              )}
              {showBlockedSeparately && (
                <div className="row-error compact-row-error" title={rawBlocked}>
                  <CircleAlert size={13} aria-hidden="true" />
                  <span>号池监控已跳过：{compactBlocked}</span>
                </div>
              )}
            </>
          );
        })()}
        {job.autoRetryPaused && job.status !== "completed" && !isRunning && !isQueued && !String(job.prompt || "").includes("不再自动重试") && (
          <div className="row-error"><CircleAlert size={13} aria-hidden="true" /><span>{job.email} 已转人工处理，后续不再自动重试；请提交邮箱验证码，或手动重新授权。</span></div>
        )}
        {job.totpSetupError && !isRunning && !isQueued && (
          <div className="row-error"><CircleAlert size={13} aria-hidden="true" /><span>2FA：{extractResponseMessage(job.totpSetupError)}</span></div>
        )}
        {job.passwordAddError && !isRunning && !isQueued && (
          <div className="row-error"><CircleAlert size={13} aria-hidden="true" /><span>添加密码：{extractResponseMessage(job.passwordAddError)}</span></div>
        )}
        {job.emailChangeError && !isRunning && !isQueued && (
          /HTTP 403|begin_forbidden/i.test(String(job.emailChangeError)) ? (
            <div className="row-soft-hint" role="status" title={extractResponseMessage(job.emailChangeError)}>
              <span>换绑冷却中（OpenAI 403 风控限制，建议满 25 小时后重试）</span>
              {job.emailChangeReviewAt && <EmailChangeWait key={job.emailChangeReviewAt} until={job.emailChangeReviewAt} />}
            </div>
          ) : (
            <>
              <div className="row-error" role={job.status === "change_email_otp" ? "alert" : undefined}><CircleAlert size={13} aria-hidden="true" /><span>换绑邮箱：{extractResponseMessage(job.emailChangeError)}</span></div>
              {job.emailChangeReviewAt && <EmailChangeWait key={job.emailChangeReviewAt} until={job.emailChangeReviewAt} />}
            </>
          )
        )}
        {!job.emailChangeError && job.emailChangeReviewAt && <EmailChangeWait key={job.emailChangeReviewAt} until={job.emailChangeReviewAt} />}
        {job.pendingNewEmail && <div className="phone-target"><Mail size={13} />正在换绑到：<strong>{job.pendingNewEmail}</strong></div>}
        {job.mailApiError && job.status === "email_otp" && <div className="mail-error"><CircleAlert size={13} aria-hidden="true" /><span>{job.mailApiError}</span></div>}
        {job.currentPhone && ["working", "phone", "phone_otp"].includes(job.status) && (
          <div className="phone-target">
            <Smartphone size={13} />当前手机号：<strong>{job.currentPhone}</strong>
            {smsQuotaLabel(job) && <span className="sms-quota-meta">（{smsQuotaLabel(job)}）</span>}
          </div>
        )}
        {job.phoneError && <div className="phone-error"><CircleAlert size={13} />{job.phoneError}</div>}
        {(job.smsError || (job.smsStatus && !["idle", "unavailable"].includes(job.smsStatus))) && (() => {
          const isError = job.smsStatus === "error" || Boolean(job.smsError);
          const isSpinning = !isError && ["pool_checking", "requesting", "switching", "submitting"].includes(job.smsStatus);
          const isWaiting = !isError && ["number_acquired", "waiting_sms", "waiting_stock", "retrying", "switch_cooldown"].includes(job.smsStatus);
          const isActive = isSpinning || isWaiting;
          const isSwitching = !isError && ["switching", "waiting_stock", "retrying", "switch_cooldown"].includes(job.smsStatus);
          return (
            <div
              className={`sms-status${isError ? " error" : ""}${isActive ? " active" : ""}${isSwitching ? " switching" : ""}`}
              role={isError ? "alert" : "status"}
            >
              {isError
                ? <CircleAlert size={13} />
                : isSpinning
                  ? <LoaderCircle size={13} className="spin" />
                  : isWaiting
                    ? <span className="sms-live-dot" aria-hidden="true" />
                    : <PhoneIncoming size={13} />}
              <span>{isError ? `${job.email}：` : ""}{smsStatusText(job, gptpluschSmsAutomatic)}</span>
            </div>
          );
        })()}
        {job.status === "totp_setup_otp" && job.totpSetupSecret && (
          <div className="totp-setup-secret">
            <span>2FA 密钥</span>
            <code>{job.totpSetupSecret}</code>
            <button type="button" className="icon-button" onClick={copyTotpSecret} title="复制 2FA 密钥">
              <Copy size={15} />
            </button>
          </div>
        )}
        {automaticPhone && gptpluschSmsAutomatic && (
          <form
            className="inline-entry"
            aria-label="短效 CDK 自动手机号验证"
            autoComplete="off"
            onSubmit={event => {
              event.preventDefault();
              if (replacingCdk) void replaceSmsCdk();
              else if (job.status === "phone") void requestSmsNumber();
            }}
          >
            {job.status === "phone" && job.smsStatus === "pool_empty" ? (
              <>
                <div className="compact-input">
                  <Smartphone size={15} />
                  <input
                    type="text"
                    name="sms-cdk"
                    data-lpignore="true"
                    data-1p-ignore="true"
                    value={smsCdk}
                    onChange={(event) => setSmsCdk(event.target.value)}
                    placeholder="输入 OpenAI 短效接码 CDK"
                    aria-label={`${job.email} 的接码 CDK`}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={128}
                    disabled={submitting}
                  />
                </div>
                <button type="submit" className="platform-number-button" disabled={submitting || !smsCdk.trim()}>
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <PhoneIncoming size={15} />}取号并绑定
                </button>
                <span className="sms-hint">CDK 池暂无可用卡；输入 CDK 后自动取号并绑定当前账号。</span>
              </>
            ) : (
              <>
                {job.smsStatus === "error" && (
                  <span className="sms-hint error">
                    {job.smsSessionRetained ? "原 CDK 会话已保留，请按上方提示核对状态。" : "自动验证已暂停，请按上方提示处理或取消任务。"}
                  </span>
                )}
                {replacingCdk ? (
                  <>
                    <div className="compact-input">
                      <Smartphone size={15} />
                      <input
                        type="text"
                        name="replace-sms-cdk"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        value={replaceCdkValue}
                        onChange={(event) => setReplaceCdkValue(event.target.value)}
                        placeholder="输入新的短效接码 CDK"
                        aria-label={`${job.email} 的替换 CDK`}
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={128}
                        disabled={submitting}
                      />
                    </div>
                    <button type="submit" className="platform-number-button" disabled={submitting || !replaceCdkValue.trim()}>
                      {submitting ? <LoaderCircle className="spin" size={15} /> : <PhoneIncoming size={15} />}确认更换
                    </button>
                    <button type="button" className="text-action" disabled={submitting} onClick={() => void replaceSmsCdk({ usePool: true })}>
                      从卡池换新卡
                    </button>
                    <button type="button" className="text-action" disabled={submitting} onClick={() => { setReplacingCdk(false); setReplaceCdkValue(""); }}>
                      取消
                    </button>
                  </>
                ) : (
                  ["phone", "phone_otp"].includes(job.status) && (
                    <button type="button" className="text-action" disabled={submitting} onClick={() => setReplacingCdk(true)}>
                      <RotateCcw size={13} />更换 CDK
                    </button>
                  )
                )}
              </>
            )}
            {job.smsStatus === "error" && job.status === "phone" && !job.smsSessionRetained && <button type="button" className="platform-number-button" disabled={submitting} onClick={() => smsAction("sms-number")}>重试从 CDK 池取卡</button>}
            {job.smsStatus === "error" && (job.smsCanSwitch || job.smsRecoverSwitch) && <button type="button" className="platform-number-button" disabled={submitting} onClick={() => smsAction("sms-switch")}>{job.smsRecoverSwitch ? "查询换号结果" : "换号继续（原 CDK）"}</button>}
          </form>
        )}
        {automaticPhone && !gptpluschSmsAutomatic && (
          <div className="inline-entry" aria-label="SMS688 自动手机号验证">
            <span>{job.smsStatus === "error" ? "自动验证已暂停，请按提示处理或取消任务。" : "SMS688 自动填入手机号、查收验证码并提交验证。"}</span>
            {job.status === "phone" && job.smsStatus === "error" && (
              <button type="button" className="platform-number-button" onClick={requestSmsNumber} disabled={submitting}>
                {submitting ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}重试 SMS688 取号
              </button>
            )}
          </div>
        )}
        {inputConfig && (
          <div className="inline-entry">
            <div className="compact-input">
              {inputConfig.icon}
              <input
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && value && !submitting) sendInput(inputConfig.action);
                }}
                inputMode={inputConfig.inputMode}
                type={inputConfig.type || "text"}
                placeholder={inputConfig.placeholder}
                aria-label={inputConfig.placeholder}
                autoComplete={inputConfig.autoComplete || "one-time-code"}
              />
            </div>
            <button
              type="button"
              className="icon-button submit"
              onClick={() => sendInput(inputConfig.action)}
              disabled={!value || submitting}
              title={inputConfig.submitLabel}
            >
              {submitting ? <LoaderCircle className="spin" size={17} /> : <Send size={17} />}
            </button>
            {job.status === "email_otp" && (
              <button type="button" className="text-action" onClick={() => sendInput("resend_email", "")} disabled={submitting}>
                <RefreshCw size={14} />重发
              </button>
            )}
            {job.status === "phone_otp" && (
              <>
                <button type="button" className="text-action" onClick={() => sendInput("resend_phone", "")} disabled={submitting}>
                  <RefreshCw size={14} />重发
                </button>
                <button type="button" className="text-action" onClick={() => sendInput("change_phone", "")} disabled={submitting}>
                  <RotateCcw size={14} />换号
                </button>
              </>
            )}
            {job.status === "phone" && smsProviderAvailable && (
              <>
                <span className="input-separator" aria-hidden="true" />
                <button
                  type="button"
                  className="platform-number-button"
                  onClick={requestSmsNumber}
                  disabled={!smsProvider.ready || submitting || job.smsStatus === "requesting"}
                  title={smsProvider.ready ? `使用 ${smsProvider.name} 取号` : "请先完成接码平台配置"}
                >
                  {submitting || job.smsStatus === "requesting" ? <LoaderCircle className="spin" size={15} /> : <PhoneIncoming size={15} />}
                  {smsProvider.name || "平台"}取号
                </button>
              </>
            )}
          </div>
        )}
      </td>
      <td className="operation-time-cell" data-label="最近操作">
        <div className="card-foot">
          {linkedAccountEnabled && <span className={`card-health ${accountState(job, linkedAccount).kind}`}>{job.skipPool ? "仅授权" : accountState(job, linkedAccount).label}</span>}
          <time dateTime={operationTime === "—" ? undefined : operationAt} title={operationTime}>
            <span className="time-year">{operationTime.slice(0, -11)}</span>{operationTime.slice(-11)}
          </time>
          {accountActions && <button type="button" className="card-detail" onClick={accountActions.detail}>查看详情 <ChevronRight size={12} /></button>}
        </div>
        <small className="created-time">开始于 {journalTime(job.createdAt)}</small>
      </td>
      <td className="actions-cell" data-label="操作">
        <div className="row-actions-inline">
          {onToggleHalfPriceUsed && (
            <button
              type="button"
              className={`halfprice-row-btn used-toggle${job.halfPriceUsed ? " is-used" : ""}${usedFeedback ? " feedback-done" : ""}`}
              onClick={handleToggleHalfPriceUsed}
              title={job.halfPriceUsed ? (job.halfPriceUsedAt ? `已于 ${journalTime(job.halfPriceUsedAt)} 标记已使用，点击改为未使用` : "点击改为未使用") : "标记为已使用"}
            >
              <Check size={13} />
              {usedFeedback || (job.halfPriceUsed ? "已使用" : "标记已用")}
            </button>
          )}
          {onShareHalfPrice && (
            <button
              type="button"
              className={`halfprice-row-btn share-btn${shareFeedback ? " feedback-done" : ""}`}
              onClick={handleShareHalfPrice}
              title="生成并复制专属礼品卡分享链接"
            >
              {shareFeedback ? <Check size={13} /> : <Gift size={13} />}
              {shareFeedback || "分享"}
            </button>
          )}
          <button ref={menu.trigger} type="button" className="actions-toggle" aria-label={`更多操作 ${job.email}`} aria-expanded={actionsOpen} aria-controls={actionsId} onClick={() => setActionsOpen(v => !v)}><span aria-hidden="true">···</span><span className="sr-only">{actionsOpen ? "收起" : "更多"}</span></button>
        </div>
        <div id={actionsId} ref={menu.panel} className={`row-actions-extra${actionsOpen ? " open" : ""}`} onClick={e => {
          if (!e.target.closest("button")) return;
          menu.trigger.current?.focus();
          setActionsOpen(false);
        }}>
          <div className="row-actions-menu-head" title={job.email}>{job.email}</div>
          <div className="row-actions-group-label">信息与查询</div>
          {onLocate && <button type="button" onClick={onLocate}><ExternalLink size={15} />定位授权任务</button>}
          {accountActions && <button type="button" className="account-detail-button" onClick={accountActions.detail}><FileText size={15} />账号详情</button>}
          <button type="button" onClick={copyAccountInfo} disabled={submitting} title="按 邮箱----密码----2FA密钥----取码地址 格式复制账号信息">
            <Copy size={15} />复制账号信息
          </button>
          {terminal && (
            <button type="button" className="icon-button update-account-button" onClick={openUpdateAccount} disabled={submitting} title="编辑本地保存的账号邮箱、密码、2FA 密钥和接码地址" aria-label={`更新账号 ${job.email}`}>
              <Pencil size={15} />更新账号
            </button>
          )}
          {onQueryQuota && (
            <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在查询账号额度…", onQueryQuota)} disabled={submitting} title="实时查询当前账号 5 小时 / 7 天可用额度">
              <RefreshCw size={15} />查询账号额度
            </button>
          )}
          {onRefreshSubscription && (
            <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在刷新订阅信息…", onRefreshSubscription)} disabled={submitting || job.nurtureKeepaliveBusy} title="使用当前 Session 刷新套餐、渠道与到期时间">
              <FileText size={15} />刷新订阅
            </button>
          )}
          {onOpenBillingPortal && (
            <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在获取账单门户…", onOpenBillingPortal)} disabled={submitting} title="在新窗口打开该账号的 Stripe 账单门户（查看发票与支付方式）">
              <ExternalLink size={15} />查看账单
            </button>
          )}
          {!job.sessionOnly && accountActions && <button type="button" disabled={accountActions.busy} onClick={accountActions.copy}><Copy size={15} />{accountActions.busy ? "正在获取 Session…" : "复制 Session"}</button>}
          {job.canDownload && (
            <button type="button" className="download-button" onClick={download}>
              <Download size={15} />下载授权文件
            </button>
          )}
          {(onKeepalive || onNurtureAuthorize || onEnablePool || onMoveToNurture || (emailChangeAvailable && job.canChangeEmail) || (emailChangeAvailable && (job.emailChangeRemotePending || job.pendingNewEmail) && terminal) || (totpSetupAvailable && (job.canSetupTotp || job.canRotateTotp)) || (passwordAddAvailable && job.canAddPassword) || (job.canDownload && sub2apiUploadAvailable)) && (
            <>
              <div className="row-actions-divider" role="separator" />
              <div className="row-actions-group-label">安全与维护</div>
              {onKeepalive && (
                <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在执行保活同步…", onKeepalive)} disabled={submitting || job.nurtureKeepaliveBusy} title="立即使用当前 Session 与同地区 IP 同步保活">
                  <RefreshCw size={15} className={job.nurtureKeepaliveBusy ? "spin" : ""} />立即保活
                </button>
              )}
              {onNurtureAuthorize && (
                <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在提交授权并绑手机…", onNurtureAuthorize)} disabled={submitting} title="执行 Codex OAuth 授权并自动绑定手机号，完成后仍保留在养号池">
                  <Smartphone size={15} />授权并绑手机
                </button>
              )}
              {emailChangeAvailable && job.canChangeEmail && (
                <button type="button" className="icon-button change-email-button" onClick={openChangeEmail} disabled={submitting} title="换绑邮箱" aria-label={`换绑邮箱 ${job.email}`}>
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <MailCheck size={15} />}
                  换绑邮箱
                </button>
              )}
              {emailChangeAvailable && (job.emailChangeRemotePending || job.pendingNewEmail) && terminal && (
                <button type="button" className="icon-button" onClick={() => runTrackedAction("正在重试换绑收尾…", retryRemoteEmail)} disabled={submitting} title="重试完成换绑或更新远程邮箱">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
                  重试换绑收尾
                </button>
              )}
              {totpSetupAvailable && job.canSetupTotp && (
                <button type="button" className="icon-button" onClick={() => runTrackedAction("正在启动设置 2FA…", setupTotp)} disabled={submitting} title="设置 2FA" aria-label="设置 2FA">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}
                  设置 2FA
                </button>
              )}
              {totpSetupAvailable && job.canRotateTotp && (
                <button type="button" className="icon-button" onClick={() => runTrackedAction("正在启动更换 2FA…", rotateTotp)} disabled={submitting} title="在线关闭原 2FA 并重新生成绑定新的 2FA 密钥" aria-label="改 2FA">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <ShieldCheck size={15} />}
                  改 2FA
                </button>
              )}
              {terminal && (
                <button type="button" className="icon-button" onClick={() => runTrackedAction("正在启动清空其他会话…", clearOtherSessions)} disabled={submitting} title="调用全设备注销踢掉其他设备并重新建立干净会话" aria-label="清空其他会话">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <RotateCcw size={15} />}
                  清空其他会话
                </button>
              )}
              {passwordAddAvailable && job.canAddPassword && (
                <button type="button" className="icon-button" onClick={() => runTrackedAction("正在启动添加密码…", addPassword)} disabled={submitting} title="添加密码" aria-label="添加密码">
                  {submitting ? <LoaderCircle className="spin" size={15} /> : <KeyRound size={15} />}
                  添加密码
                </button>
              )}
              {onEnablePool && (
                <button type="button" className="enable-pool-button" onClick={onEnablePool} disabled={submitting} title="转为号池账号并触发同步">
                  <Send size={15} />转入号池
                </button>
              )}
              {onMoveToNurture && (
                <button type="button" className="keepalive-button" onClick={() => runTrackedAction("正在转入养号列表…", onMoveToNurture)} disabled={submitting} title="转入养号列表，保留原登录状态与资料，不修改 Sub2API">
                  <Send size={15} />转入养号
                </button>
              )}
              {job.canDownload && sub2apiUploadAvailable && (
                <button type="button" className="secondary-button" onClick={() => runTrackedAction("正在上传到号池…", onUpload)} disabled={submitting} title="上传到已配置的 Sub2API 号池">
                  <Send size={15} />上传
                </button>
              )}
            </>
          )}
          <div className="row-actions-divider" role="separator" />
          <div className="row-actions-group-label">任务控制</div>
          {job.canRegenerate && (
            <button type="button" className="regenerate-button" onClick={() => runTrackedAction("正在发起重新授权…", regenerate)} disabled={submitting} title="重新授权：优先使用刷新令牌，失效后自动重新登录">
              {submitting ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
              重新授权
            </button>
          )}
          {forceReloginAvailable && job.canForceRelogin && (
            <button type="button" className="relogin-button" onClick={() => runTrackedAction("正在发起重新登录…", forceRelogin)} disabled={submitting} title={job.sessionOnly ? "重新执行网页登录并获取最新 Session" : "跳过刷新令牌和旧检查点，完整重新登录后自动授权"}>
              {submitting ? <LoaderCircle className="spin" size={15} /> : <LogIn size={15} />}
              {job.sessionOnly ? "重新获取 Session" : "重新登录并授权"}
            </button>
          )}
          {job.canRetry && !(job.sessionOnly && forceReloginAvailable && job.canForceRelogin) && (
            <button type="button" className="retry-button" onClick={() => runTrackedAction("正在重新执行任务…", retry)} disabled={submitting}>
              {submitting ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
              {job.sessionOnly ? "重新获取 Session" : job.securityCheckRequired ? "手动重试" : job.canResume ? "继续流程" : "重新授权"}
            </button>
          )}
          <button type="button" className="account-collapse-toggle" onClick={() => setMobileCollapsed(v => !v)} aria-expanded={!mobileCollapsed}>{mobileCollapsed ? "展开任务进度" : "收起任务进度"}</button>
          <button type="button" className="icon-button" onClick={onToggleLogs} title={expanded ? "收起日志" : "查看日志"} aria-label={expanded ? "收起日志" : "查看日志"}>
            <FileText size={15} />
            {expanded ? "收起日志" : "查看日志"}
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          {!terminal && (
            <button type="button" className="icon-button danger" onClick={() => runTrackedAction("正在取消任务…", cancel)} disabled={submitting} title="取消任务">
              <Ban size={15} />
              取消任务
            </button>
          )}
        </div>
      </td>
      {changeEmailOpen && (
        <Dialog
          title="换绑邮箱"
          subtitle={job.email}
          busy={submitting}
          initialFocus="#change-email-input"
          onClose={() => { if (!submitting) setChangeEmailOpen(false); }}
          onSubmit={submitChangeEmail}
        >
          <div className="dialog-body">
            <div className="change-email-mode" role="radiogroup" aria-label="换绑邮箱来源">
              <label><input type="radio" name={`change-email-mode-${job.id}`} checked={useEmailPool} disabled={submitting || poolAvailable < 1} onChange={() => setEmailChangeMode("pool")} />从邮箱池自动分配{poolAvailable ? `（可用 ${poolAvailable} 个）` : "（暂无可用邮箱）"}</label>
              <label><input type="radio" name={`change-email-mode-${job.id}`} checked={changeMode === "manual"} disabled={submitting} onChange={() => setEmailChangeMode("manual")} />自定义邮箱，手动输入验证码</label>
              <label><input type="radio" name={`change-email-mode-${job.id}`} checked={useMailboxApi} disabled={submitting} onChange={() => setEmailChangeMode("api")} />自定义邮箱，使用取码地址</label>
            </div>
            {useEmailPool && (
              <div className="change-email-tier-row" role="radiogroup" aria-label="邮箱池分类">
                <span className="change-email-tier-label">邮箱分类</span>
                <label>
                  <input type="radio" name={`change-email-tier-${job.id}`} checked={changeEmailPoolTier === "temp"} disabled={submitting} onChange={() => setChangeEmailPoolTier("temp")} />
                  <span>临时邮箱（默认{poolTierCounts ? ` · 可用 ${poolTierCounts.temp}` : ""}）</span>
                </label>
                <label>
                  <input type="radio" name={`change-email-tier-${job.id}`} checked={changeEmailPoolTier === "long"} disabled={submitting} onChange={() => setChangeEmailPoolTier("long")} />
                  <span>长效邮箱{poolTierCounts ? `（可用 ${poolTierCounts.long}）` : ""}</span>
                </label>
              </div>
            )}
            <label className="batch-label" htmlFor="change-email-input">新邮箱</label>
            <input id="change-email-input" className="change-email-input" value={changeEmail.newEmail} autoComplete="off" spellCheck="false" disabled={submitting || useEmailPool} onChange={(event) => setChangeEmail((current) => ({ ...current, newEmail: event.target.value }))} placeholder="new@example.com" />
            {changeMode !== "manual" && (
              <>
                <label className="batch-label" htmlFor="change-mail-url">新邮箱取码地址</label>
                <input id="change-mail-url" className="change-email-input" value={changeEmail.mailApiUrl} autoComplete="off" spellCheck="false" disabled={submitting || useEmailPool} onChange={(event) => setChangeEmail((current) => ({ ...current, mailApiUrl: event.target.value }))} placeholder="https://mail.example/api/latest?email=new@example.com" />
                <label className="batch-label" htmlFor="change-mail-body">取码 POST 内容（GET 取码可留空）</label>
                <textarea id="change-mail-body" className="change-mail-body" rows="3" value={changeEmail.mailRequestBody} spellCheck="false" disabled={submitting || useEmailPool} onChange={(event) => setChangeEmail((current) => ({ ...current, mailRequestBody: event.target.value }))} />
              </>
            )}
            <p className="dialog-hint">
              {useEmailPool ? "将按邮箱池顺序分配下一个可用邮箱。" : useMailboxApi ? "将向填写的新邮箱发送换绑验证码，并通过取码地址读取。" : "发码后，请在当前账号行输入新邮箱收到的 6 位验证码。换绑成功后会清除旧取码地址。"}
              登录使用已保存的密码和 2FA 进入网页，不走 Codex 授权，也不读取登录邮箱验证码。已绑定的母账号只更新邮箱。
            </p>
            {changeEmailError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{changeEmailError}</div>}
            <div className="dialog-actions">
              <button type="button" className="cancel-button" disabled={submitting} onClick={() => setChangeEmailOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={submitting || (useEmailPool ? selectedPoolTierAvailable < 1 : !changeEmail.newEmail.trim() || (useMailboxApi && !changeEmail.mailApiUrl.trim()))}>
                {submitting ? <LoaderCircle className="spin" size={16} /> : <MailCheck size={16} />}开始换绑
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {updateAccountOpen && (
        <Dialog
          title="更新账号"
          subtitle={job.email}
          busy={submitting}
          initialFocus="#update-account-email"
          onClose={() => { if (!submitting) setUpdateAccountOpen(false); }}
          onSubmit={submitUpdateAccount}
        >
          <div className="dialog-body">
            <div className="update-account-paste-box">
              <label className="batch-label" htmlFor="update-account-paste">快捷粘贴识别（可选）</label>
              <textarea
                id="update-account-paste"
                className="change-mail-body"
                rows="3"
                value={updateAccountPaste}
                spellCheck="false"
                disabled={submitting || updateAccountLoading}
                onChange={(event) => setUpdateAccountPaste(event.target.value)}
                placeholder={"支持粘贴 账号----密码----2FA----接码地址，或：\n账号：new@example.com\n密码：xxx\n2FA 密钥：XXXX..."}
              />
              <div className="update-account-paste-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={submitting || updateAccountLoading || !updateAccountPaste.trim()}
                  onClick={applyUpdateAccountPaste}
                >
                  识别并填入下方
                </button>
              </div>
            </div>
            <label className="batch-label" htmlFor="update-account-email">账号邮箱</label>
            <input
              id="update-account-email"
              className="change-email-input"
              value={updateAccountForm.email}
              autoComplete="off"
              spellCheck="false"
              disabled={submitting || updateAccountLoading}
              onChange={(event) => handleUpdateAccountEmailChange(event.target.value)}
              placeholder="name@example.com"
            />
            <label className="batch-label" htmlFor="update-account-password">登录密码（留空则清除）</label>
            <input
              id="update-account-password"
              className="change-email-input"
              value={updateAccountForm.password}
              autoComplete="off"
              spellCheck="false"
              disabled={submitting || updateAccountLoading}
              onChange={(event) => setUpdateAccountForm((current) => ({ ...current, password: event.target.value }))}
              placeholder="登录密码"
            />
            <label className="batch-label" htmlFor="update-account-totp">2FA 密钥（Base32，留空则清除）</label>
            <input
              id="update-account-totp"
              className="change-email-input"
              value={updateAccountForm.totpSecret}
              autoComplete="off"
              spellCheck="false"
              disabled={submitting || updateAccountLoading}
              onChange={(event) => setUpdateAccountForm((current) => ({ ...current, totpSecret: event.target.value }))}
              placeholder="例如 XJKKECUQAUC3MPCE..."
            />
            <label className="batch-label" htmlFor="update-account-mail-url">接码地址（HTTP/HTTPS，留空则清除）</label>
            <input
              id="update-account-mail-url"
              className="change-email-input"
              value={updateAccountForm.mailApiUrl}
              autoComplete="off"
              spellCheck="false"
              disabled={submitting || updateAccountLoading}
              onChange={(event) => setUpdateAccountForm((current) => ({ ...current, mailApiUrl: event.target.value }))}
              placeholder="https://api.example.com/getcode?id=..."
            />
            <p className="dialog-hint">
              仅更新本地保存的账号、密码、2FA 密钥与接码地址，不会发起在线换绑；若已绑定号池母账号且修改了邮箱，会同步更新远程母账号邮箱。
            </p>
            {updateAccountError && <div className="dialog-error" role="alert"><CircleAlert size={15} />{updateAccountError}</div>}
            <div className="dialog-actions">
              <button type="button" className="cancel-button" disabled={submitting} onClick={() => setUpdateAccountOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={submitting || updateAccountLoading || !updateAccountForm.email.trim()}>
                {submitting ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />}保存更新
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </tr>
  );
}, (prev, next) => (
  prev.token === next.token
  && prev.expanded === next.expanded
  && prev.selected === next.selected
  && prev.selectionSupported === next.selectionSupported
  && prev.smsProviderAvailable === next.smsProviderAvailable
  && prev.smsProvider === next.smsProvider
  && prev.sms688Automatic === next.sms688Automatic
  && prev.gptpluschSmsAutomatic === next.gptpluschSmsAutomatic
  && prev.sub2apiUploadAvailable === next.sub2apiUploadAvailable
  && prev.totpSetupAvailable === next.totpSetupAvailable
  && prev.passwordAddAvailable === next.passwordAddAvailable
  && prev.emailChangeAvailable === next.emailChangeAvailable
  && prev.emailPoolAvailable === next.emailPoolAvailable
  && prev.forceReloginAvailable === next.forceReloginAvailable
  && prev.accountProxyUrl === next.accountProxyUrl
  && prev.linkedAccountEnabled === next.linkedAccountEnabled
  && prev.linkedAccountLoading === next.linkedAccountLoading
  && Boolean(prev.onLocate) === Boolean(next.onLocate)
  && Boolean(prev.accountActions) === Boolean(next.accountActions)
  && prev.accountActions?.busy === next.accountActions?.busy
  && prev.accountActions?.notice === next.accountActions?.notice
  && (prev.linkedAccount === next.linkedAccount || JSON.stringify(prev.linkedAccount) === JSON.stringify(next.linkedAccount))
  && (prev.job === next.job || JSON.stringify(prev.job) === JSON.stringify(next.job))
));

function JobLogs({ token, jobId }) {
  const [logs, setLogs] = useState("正在读取日志...");

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const data = await apiFetch(token, `/api/jobs/${jobId}/logs`);
        if (!stopped) setLogs(data.logs || "暂无日志");
      } catch (error) {
        if (!stopped) setLogs(`日志读取失败：${error.message}`);
      }
    };
    load();
    const timer = window.setInterval(load, 1_200);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [jobId, token]);

  return (
    <div className="log-panel">
      <div className="log-title"><FileText size={15} />协议日志</div>
      <pre>{logs}</pre>
    </div>
  );
}

function StatusBadge({ status }) {
  const config = {
    queued: ["排队中", <LoaderCircle size={14} />],
    starting: ["启动中", <LoaderCircle className="spin" size={14} />],
    working: ["处理中", <LoaderCircle className="spin" size={14} />],
    password: ["待密码", <KeyRound size={14} />],
    mfa_otp: ["待 2FA", <ShieldCheck size={14} />],
    totp_starting: ["准备 2FA", <LoaderCircle className="spin" size={14} />],
    password_add_starting: ["准备密码", <LoaderCircle className="spin" size={14} />],
    change_email_starting: ["准备换绑", <LoaderCircle className="spin" size={14} />],
    change_email_otp: ["待换绑验证码", <Mail size={14} />],
    totp_setup_otp: ["激活 2FA", <ShieldCheck size={14} />],
    email_otp: ["待邮箱码", <Mail size={14} />],
    phone: ["待手机号", <Smartphone size={14} />],
    phone_otp: ["待手机码", <Smartphone size={14} />],
    finalizing: ["生成中", <LoaderCircle className="spin" size={14} />],
    refreshing: ["刷新授权", <RefreshCw className="spin" size={14} />],
    completed: ["已完成", <Check size={14} />],
    failed: ["失败", <CircleAlert size={14} />],
    canceled: ["已取消", <Ban size={14} />],
    reauth_required: ["待重新授权", <RefreshCw size={14} />],
    resume_available: ["可继续", <RotateCcw size={14} />],
  }[status] || [status, null];
  return <span className={`status-badge ${status}`}>{config[1]}{config[0]}</span>;
}

function LoginMethodBadge({ job }) {
  if (job.loginMode === "password") {
    const methods = ["密码", job.autoEmailOtp ? "自动收码" : "", job.hasTotpKey ? "2FA" : ""].filter(Boolean);
    return (
      <span className="mail-mode password-mode">
        {job.hasTotpKey ? <ShieldCheck size={12} /> : <KeyRound size={12} />}
        {methods.join(" + ")}
      </span>
    );
  }
  if (job.autoEmailOtp) {
    return (
      <span className={`mail-mode ${["error", "timeout"].includes(job.mailStatus) ? "error" : ""}`}>
        {job.hasTotpKey ? <ShieldCheck size={12} /> : <MailCheck size={12} />}
        {job.hasTotpKey ? "自动收码 + 2FA" : "自动收码"}
      </span>
    );
  }
  if (job.loginMode === "manual") {
    return (
      <span className="mail-mode unknown-mode">
        <CircleAlert size={12} />旧任务资料未记录
      </span>
    );
  }
  if (!job.hasTotpKey) return <span className="mail-mode unknown-mode">未记录</span>;
  return (
    <span className="mail-mode">
      <ShieldCheck size={12} />邮箱码 + 2FA
    </span>
  );
}

function getInputConfig(status, currentPhone) {
  if (status === "password") {
    return { action: "password", placeholder: "输入账号密码", submitLabel: "提交密码", inputMode: "text", type: "password", autoComplete: "current-password", icon: <KeyRound size={15} /> };
  }
  if (status === "mfa_otp") {
    return { action: "mfa_otp", placeholder: "6 位 2FA 验证码", submitLabel: "提交 2FA 验证码", inputMode: "numeric", icon: <ShieldCheck size={15} /> };
  }
  if (status === "totp_setup_otp") {
    return { action: "totp_setup_otp", placeholder: "新 2FA 的 6 位验证码", submitLabel: "激活新的 2FA", inputMode: "numeric", icon: <ShieldCheck size={15} /> };
  }
  if (status === "change_email_otp") {
    return { action: "change_email_otp", placeholder: "6 位新邮箱换绑验证码", submitLabel: "提交换绑验证码", inputMode: "numeric", icon: <Mail size={15} /> };
  }
  if (status === "email_otp") {
    return { action: "email_otp", placeholder: "6 位邮箱验证码", submitLabel: "提交邮箱验证码", inputMode: "numeric", icon: <Mail size={15} /> };
  }
  if (status === "phone") {
    return { action: "phone", placeholder: "+60123456789", submitLabel: "发送手机验证码", inputMode: "tel", icon: <Smartphone size={15} /> };
  }
  if (status === "phone_otp") {
    return { action: "phone_otp", placeholder: currentPhone ? `${currentPhone} 的验证码` : "手机验证码", submitLabel: "提交手机验证码", inputMode: "numeric", icon: <Smartphone size={15} /> };
  }
  return null;
}

function smsQuotaLabel(job) {
  const parts = [];
  if (Number.isInteger(job?.smsAttempt) && job.smsAttempt >= 1) parts.push(`第 ${job.smsAttempt} 个号`);
  if (Number.isInteger(job?.smsRemainingSwitches) && job.smsRemainingSwitches >= 0) parts.push(`剩余 ${job.smsRemainingSwitches} 次换号`);
  return parts.join("，");
}

function smsStatusText(job, hideProviderPrefix = false) {
  const omitPrefix = hideProviderPrefix || job.smsProviderId === "gptplusch" || job.smsProviderName === "gptplusch" || job.smsProviderName === "自动接码";
  const providerName = job.smsProviderName || "接码平台";
  const prefix = omitPrefix ? "" : `${providerName}：`;
  if (job.smsError) {
    let message = String(job.smsError).replace(/^(?:gptplusch[:：]\s*)+/i, "");
    if (!omitPrefix) {
      while (message.startsWith(prefix)) message = message.slice(prefix.length);
    }
    return `${prefix}${message}`;
  }
  return {
    pool_checking: "正在从 CDK 池领取可用卡",
    pool_empty: "CDK 池暂无可用卡，请输入 CDK 或向卡池导入",
    waiting_stock: `${prefix}暂无可用号码，${Math.max(0, Math.ceil((Number(job.smsNextRetryAt) - Date.now()) / 1000))} 秒后自动重试`,
    retrying: `${prefix}原 CDK 会话已保留，${Math.max(0, Math.ceil((Number(job.smsNextRetryAt) - Date.now()) / 1000))} 秒后自动重试`,
    switch_cooldown: `${prefix}原 CDK 会话已保留，换号冷却中，${Math.max(0, Math.ceil((Number(job.smsNextRetryAt) - Date.now()) / 1000))} 秒后自动换号`,
    switching: `${prefix}原 CDK 会话已保留，正在自动换号`,
    requesting: `${prefix}正在获取手机号`,
    number_acquired: `${prefix}已获取手机号，正在发送验证码`,
    waiting_sms: `${prefix}验证码已发送，正在等待短信`,
    submitting: `${prefix}已收到验证码，正在自动提交`,
    submitted: `${prefix}验证码已自动提交`,
    manual_submitted: `${prefix}已停止自动读取，正在验证手动输入的验证码`,
    completed: `${prefix}手机验证已通过`,
  }[job.smsStatus] || `${prefix}处理中`;
}

async function saveDownloadResponse(response, fallbackName) {
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = downloadFilename(response.headers.get("content-disposition")) || fallbackName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
}

function downloadFilename(contentDisposition) {
  if (!contentDisposition) return "";
  const encodedMatch = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(contentDisposition);
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(contentDisposition);
  const rawName = encodedMatch?.[1] || plainMatch?.[1] || plainMatch?.[2] || "";
  try {
    return decodeURIComponent(rawName.trim().replace(/^"|"$/g, "")).replace(/[\\/]/g, "_");
  } catch {
    return rawName.trim().replace(/^"|"$/g, "").replace(/[\\/]/g, "_");
  }
}

function localTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatMonitorResult(result) {
  if (!result || typeof result !== "object") return "号池巡检已完成";
  const parts = [`检查 ${Number(result.checked || 0)} 条异常记录`];
  if (result.started) parts.push(`已启动自动修复 ${result.started} 条`);
  if (result.updated) parts.push(`已更新 ${result.updated} 条`);
  if (result.blocked) parts.push(`永久跳过 ${result.blocked} 条`);
  if (result.ineligible) parts.push(`需人工 ${result.ineligible} 条`);
  if (result.missingTask) parts.push(`本地无任务 ${result.missingTask} 条`);
  if (result.busy) parts.push(`正在运行 ${result.busy} 条`);
  if (result.cooldown) parts.push(`冷却中 ${result.cooldown} 条`);
  return parts.join("，");
}

function formatRelativeMonitorTime(value) {
  const elapsed = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "刚刚检查";
  if (elapsed < 60_000) return "刚刚检查";
  if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)} 分钟前检查`;
  return `${Math.floor(elapsed / (60 * 60_000))} 小时前检查`;
}

async function apiFetch(token, url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-console-token": token,
      ...(options.headers || {}),
    },
  });
  return readResponse(response);
}

async function apiFetchWithEtag(token, url, { etag = "", signal } = {}) {
  const headers = {
    "x-console-token": token,
  };
  if (etag) headers["if-none-match"] = etag;
  const response = await fetch(url, { headers, signal });
  const nextEtag = response.headers?.get?.("etag") || etag || "";
  if (response.status === 304) {
    return { notModified: true, data: null, etag: nextEtag };
  }
  const data = await readResponse(response);
  return { notModified: false, data, etag: nextEtag };
}

async function readResponse(response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败：HTTP ${response.status}`);
  return data;
}

function shortId(id) {
  return `任务 ${id.slice(0, 8)}`;
}

function operationLabel(type) {
  return ({
    initial_authorization: "首次授权",
    nurture: "养号登录",
    session_only: "仅获取 Session",
    reauthorize: "重新授权",
    relogin: "重新登录并授权",
    automatic_relogin: "号池自动重登并授权",
    resume: "继续中断流程",
    setup_2fa: "设置 2FA",
    rotate_2fa: "更换 2FA",
    clear_sessions: "清空其他会话",
    add_password: "添加密码",
    change_email: "换绑邮箱",
    enable_pool: "转入号池",
    account_update: "更新账号资料",
    proxy_update: "更新代理 IP",
  })[type] || "账号操作";
}

function countBatchLines(value) {
  return String(value || "").split(/\r?\n/).filter((line) => line.trim()).length;
}

function parseEmailFilter(value) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  if (!lines.length) throw new Error("请至少输入一个筛选邮箱");
  if (lines.length > 500) throw new Error("一次最多筛选 500 个邮箱");
  lines.forEach((email, index) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new Error(`第 ${index + 1} 行邮箱格式错误`);
    }
  });
  return [...new Set(lines)];
}

function extractResponseMessage(value) {
  const text = String(value || "").trim();
  const jsonAt = text.indexOf("{");
  if (jsonAt >= 0) {
    try {
      const payload = JSON.parse(text.slice(jsonAt));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`).trim();
    } catch {
      return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
    }
  }
  return text;
}

function readLocalSetting(key) {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function readLocalTextSetting(key) {
  let value = readLocalSetting(key).trim();
  for (let attempt = 0; attempt < 4 && value; attempt += 1) {
    if (!(value.startsWith('"') && value.endsWith('"'))) return value;
    try {
      const decoded = JSON.parse(value);
      if (typeof decoded !== "string") return value;
      value = decoded.trim();
    } catch {
      return value;
    }
  }
  return value;
}

function readSmsProviderSettings() {
  try {
    const stored = JSON.parse(window.localStorage.getItem(SMS_PROVIDER_SETTINGS_KEY) || "null");
    if (stored && typeof stored === "object" && stored.configs && typeof stored.configs === "object") {
      return stored;
    }
  } catch {}
  return {
    selectedProviderId: "luban",
    configs: {
      luban: {
        apiKey: readLocalSetting(LUBAN_API_KEY_STORAGE_KEY),
        serviceId: readLocalSetting(LUBAN_SERVICE_ID_STORAGE_KEY),
      },
    },
  };
}

function normalizeMailRequestSettings(value) {
  const stored = value && typeof value === "object" ? value : {};
  let headersText = typeof stored.headersText === "string" ? stored.headersText : "";
  if (!headersText && stored.headers && typeof stored.headers === "object" && !Array.isArray(stored.headers)) {
    headersText = JSON.stringify(stored.headers, null, 2);
  }
  return {
    method: String(stored.method || "GET").toUpperCase() === "POST" ? "POST" : "GET",
    url: typeof stored.url === "string" ? stored.url.trim() : "",
    headersText: headersText.trim() || "{}",
  };
}

function readMailRequestSettings(value) {
  try {
    const stored = value || JSON.parse(window.localStorage.getItem(MAIL_REQUEST_SETTINGS_KEY) || "null");
    return normalizeMailRequestSettings(stored);
  } catch {
    return normalizeMailRequestSettings({});
  }
}

function buildMailRequestConfig(settings) {
  const normalized = normalizeMailRequestSettings(settings);
  let headers;
  try {
    headers = JSON.parse(normalized.headersText || "{}");
  } catch {
    throw new Error("请求头必须是有效的 JSON 对象");
  }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("请求头必须是 JSON 对象，例如 {\"Authorization\":\"Bearer ...\"}");
  }
  if (normalized.method === "POST") {
    try {
      const parsedUrl = new URL(normalized.url);
      if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error();
    } catch {
      throw new Error("POST 模式必须填写有效的 HTTP 或 HTTPS 请求 URL");
    }
  }
  return {
    method: normalized.method,
    url: normalized.method === "POST" ? normalized.url : "",
    headers,
  };
}

function formatMailRequestSummary(settings) {
  try {
    const config = buildMailRequestConfig(settings);
    const headerCount = Object.keys(config.headers).length;
    return `${config.method === "POST" ? "已配置统一 URL · " : ""}${headerCount} 个请求头`;
  } catch {
    return "配置需要检查";
  }
}

function normalizeSub2ApiSettings(value) {
  const stored = value && typeof value === "object" ? value : {};
  const rawGroupIds = Array.isArray(stored.groupIds)
    ? stored.groupIds
    : String(stored.groupId || "").trim()
      ? [stored.groupId]
      : [];
  return {
    baseUrl: String(stored.baseUrl || ""),
    adminApiKey: String(stored.adminApiKey || ""),
    groupIds: [...new Set(rawGroupIds.map((id) => String(id).trim()).filter(Boolean))],
    proxyId: String(stored.proxyId || ""),
    concurrency: String(stored.concurrency ?? ""),
    loadFactor: String(stored.loadFactor ?? ""),
    priority: String(stored.priority ?? ""),
    modelWhitelist: String(stored.modelWhitelist || ""),
    codexFingerprintMode: ["off", "device", "session", "full"].includes(stored.codexFingerprintMode)
      ? stored.codexFingerprintMode
      : "session",
    monitorEnabled: stored.monitorEnabled === true,
  };
}

function readSub2ApiSettings(value) {
  try {
    const stored = value || JSON.parse(window.localStorage.getItem(SUB2API_UPLOAD_SETTINGS_KEY) || "null");
    if (stored && typeof stored === "object") return normalizeSub2ApiSettings(stored);
  } catch {}
  return normalizeSub2ApiSettings({});
}

function formatSub2ApiProxy(proxy) {
  const protocol = String(proxy.protocol || "http").replace(/:\/\/$/, "");
  const host = String(proxy.host || "");
  const port = proxy.port ? `:${proxy.port}` : "";
  const endpoint = host ? `${protocol}://${host}${port}` : "地址未知";
  const ip = String(proxy.ipAddress || "").trim();
  return `${proxy.name || `代理 ${proxy.id}`} | ${endpoint}${ip ? ` | 出口 IP：${ip}` : ""}`;
}

function withSmsProviderDefaults(definitions, settings) {
  const configs = { ...(settings?.configs || {}) };
  definitions.forEach((provider) => {
    const current = { ...(configs[provider.id] || {}) };
    provider.fields.forEach((field) => {
      if (!String(current[field.key] || "").trim() && field.defaultValue) current[field.key] = field.defaultValue;
    });
    configs[provider.id] = current;
  });
  const selectedProviderId = definitions.some((provider) => provider.id === settings?.selectedProviderId)
    ? settings.selectedProviderId
    : definitions[0]?.id || settings?.selectedProviderId || "luban";
  return { selectedProviderId, configs };
}

function resolveSmsProvider(definitions, settings) {
  const normalized = withSmsProviderDefaults(definitions, settings || {});
  const definition = definitions.find((provider) => provider.id === normalized.selectedProviderId) || null;
  const config = definition ? normalized.configs[definition.id] || {} : {};
  const requiredFieldsReady = Boolean(definition) && definition.fields.every((field) => (
    field.required === false || String(config[field.key] || "").trim()
  ));
  const customEntries = definition?.id === "custom" ? inspectCustomSmsEntries(config.entries) : null;
  const ready = requiredFieldsReady && !customEntries?.error;
  const summary = definition?.id === "custom"
    ? (customEntries?.count ? `${customEntries.count} 个号码` : "")
    : definition
    ? definition.fields
      .filter((field) => field.summary || field.summaryKey)
      .map((field) => config[field.summaryKey || field.key])
      .filter(Boolean)
      .join(" / ")
    : "";
  return {
    id: definition?.id || "",
    name: definition?.name || "",
    definition,
    config,
    ready,
    summary,
  };
}

function inspectCustomSmsEntries(value) {
  const lines = String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { count: 0, error: "请粘贴至少一条手机号和接码 API" };
  if (lines.length > 500) return { count: 0, error: "自定义接码一次最多导入 500 条" };
  const phones = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    const delimiterAt = lines[index].indexOf("----");
    if (delimiterAt < 0) return { count: 0, error: `第 ${index + 1} 行格式错误，请使用 手机号----接码API` };
    const phone = lines[index].slice(0, delimiterAt).trim();
    const apiUrl = lines[index].slice(delimiterAt + 4).trim();
    if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
      return { count: 0, error: `第 ${index + 1} 行手机号必须使用 +861871291167 这种国际格式` };
    }
    try {
      const parsed = new URL(apiUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("invalid protocol");
    } catch {
      return { count: 0, error: `第 ${index + 1} 行接码 API 必须是有效的 HTTP 或 HTTPS 地址` };
    }
    phones.add(phone);
  }
  return { count: phones.size, error: "" };
}

function formatSmsCountryName(option) {
  if (option.iso && REGION_NAMES) {
    try {
      return REGION_NAMES.of(option.iso) || option.title;
    } catch {}
  }
  return option.title || `国家 ${option.country}`;
}

function formatSmsPriceOption(option) {
  const name = formatSmsCountryName(option);
  return `${name} | 价格 ${option.price} | 库存 ${option.count}`;
}

function writeLocalJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private browsing modes may disable localStorage; the current tab still works.
  }
}

function writeLocalTextSetting(key, value) {
  try {
    window.localStorage.setItem(key, String(value || ""));
  } catch {
    // Private browsing modes may disable localStorage; the current tab still works.
  }
}

function mergeJobs(...groups) {
  const unique = new Map();
  groups.flat().forEach((job) => {
    if (!unique.has(job.id)) unique.set(job.id, job);
  });
  return [...unique.values()];
}

const appRoot = globalThis.__chatgptOnboardingRoot || createRoot(document.getElementById("root"));
globalThis.__chatgptOnboardingRoot = appRoot;
appRoot.render(<App />);


const SMS_EXTRACT_MODES = [
  { value: "mark_used", title: "标记为已使用（推荐）", detail: "状态变为已使用（手动提取），后台任务不再领走，且保留防重复导入记录。" },
  { value: "remove", title: "从卡池移除", detail: "直接从卡池删除这批 CDK，后台任务不再领走。" },
  { value: "keep", title: "仅导出，保留可用", detail: "只做备份或查看，不改变卡池状态，后台任务仍可能领走。" },
];

const SMS_EXTRACT_MODE_SUMMARY = {
  mark_used: "已标记为已使用",
  remove: "已从卡池移除",
  keep: "保留可用状态",
};

function SmsPool({ token }) {
  const [pool, setPool] = useState(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [notice, setNotice] = useState("");
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [importError, setImportError] = useState("");
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractCount, setExtractCount] = useState("20");
  const [extractMode, setExtractMode] = useState("mark_used");
  const [extractError, setExtractError] = useState("");
  const [extractNotice, setExtractNotice] = useState("");
  const [extractCopied, setExtractCopied] = useState(false);
  const [extractResult, setExtractResult] = useState(null);
  const pending = useRef(null);

  const refresh = useCallback(async () => {
    if (!token) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setReadError("");
    try {
      const data = await apiFetch(token, "/api/sms-pool", { signal: controller.signal });
      if (!controller.signal.aborted) setPool(data);
    } catch (error) {
      if (!controller.signal.aborted) setReadError(`读取接码 CDK 池失败：${error.message}。请刷新卡池重试。`);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void refresh();
    return () => pending.current?.abort();
  }, [refresh]);

  function close() {
    setOpen(false);
    setText("");
    setImportError("");
  }

  function openExtract() {
    const availableCount = Number(pool?.available || 0);
    setNotice("");
    setExtractCount(String(Math.min(20, Math.max(1, availableCount))));
    setExtractMode("mark_used");
    setExtractError("");
    setExtractNotice("");
    setExtractCopied(false);
    setExtractResult(null);
    setExtractOpen(true);
  }

  function closeExtract() {
    setExtractOpen(false);
    setExtractError("");
    setExtractNotice("");
    setExtractCopied(false);
    setExtractResult(null);
  }

  async function submit(event) {
    event.preventDefault();
    if (saving || !text.trim()) return;
    setSaving(true);
    setImportError("");
    setNotice("");
    try {
      const data = await apiFetch(token, "/api/sms-pool/import", { method: "POST", body: JSON.stringify({ text }) });
      setPool(data);
      setText("");
      setNotice(`已导入 ${data.added} 张，跳过重复 ${data.duplicate} 张`);
      if (data.errors?.length) {
        setImportError(data.errors.map(item => `第 ${item.line} 行：${item.error}`).join("；"));
      } else {
        close();
      }
      void refresh();
    } catch (error) {
      setImportError(`CDK 导入失败：${error.message}。请核对卡池记录后重试。`);
    } finally {
      setSaving(false);
    }
  }

  async function submitExtract(event) {
    event.preventDefault();
    if (saving) return;
    const count = Number(extractCount);
    if (!Number.isInteger(count) || count < 1) {
      setExtractError("请输入大于 0 的整数数量。");
      return;
    }
    setSaving(true);
    setExtractError("");
    setExtractNotice("");
    setNotice("");
    try {
      const data = await apiFetch(token, "/api/sms-pool/extract", {
        method: "POST",
        body: JSON.stringify({ count, mode: extractMode }),
      });
      setPool({ available: data.available, items: data.items });
      setExtractResult({
        extracted: data.extracted || [],
        count: data.count || 0,
        mode: data.mode || extractMode,
      });
      setNotice(`已提取 ${data.count} 张 CDK（${SMS_EXTRACT_MODE_SUMMARY[data.mode] || "完成"}）`);
    } catch (error) {
      setExtractError(`提取 CDK 失败：${error.message}。请刷新卡池后重试。`);
    } finally {
      setSaving(false);
    }
  }

  async function copyExtracted() {
    if (!extractResult?.extracted?.length) return;
    setExtractError("");
    setExtractNotice("");
    try {
      await copyTextToClipboard(extractResult.extracted.join("\n"));
      setExtractCopied(true);
      setExtractNotice(`已复制 ${extractResult.extracted.length} 张 CDK`);
      window.setTimeout(() => setExtractCopied(false), 1500);
    } catch {
      setExtractError("复制失败，请检查浏览器剪贴板权限或改用下载 TXT。");
    }
  }

  function downloadExtracted() {
    if (!extractResult?.extracted?.length) return;
    setExtractError("");
    setExtractNotice("");
    try {
      downloadCdkText(extractResult.extracted, "sms-cdk-extracted");
      setExtractNotice(`已下载 ${extractResult.extracted.length} 张 CDK`);
    } catch {
      setExtractError("下载 TXT 失败，请重试。");
    }
  }

  async function deleteCards(ids) {
    if (saving || !ids?.length) return false;
    setSaving(true);
    setReadError("");
    setNotice("");
    try {
      const data = await apiFetch(token, "/api/sms-pool/delete", { method: "POST", body: JSON.stringify({ ids }) });
      setPool(data);
      const skipped = data.skippedAssigned ? `，跳过 ${data.skippedAssigned} 张占用中的卡` : "";
      setNotice(`已删除 ${data.deleted} 张 CDK${skipped}`);
      return true;
    } catch (error) {
      setReadError(`批量删除 CDK 失败：${error.message}。请刷新卡池后重试。`);
      return false;
    } finally {
      setSaving(false);
    }
  }

  const availableCount = Number(pool?.available || 0);
  const parsedExtractCount = Number(extractCount);
  const canSubmitExtract = !saving && availableCount > 0 && Number.isInteger(parsedExtractCount) && parsedExtractCount >= 1 && parsedExtractCount <= availableCount;
  const summary = useMemo(() => pool && Object.entries(cardStates)
    .map(([state, label]) => `${label} ${pool.items.filter(item => item.status === state).length}`).join(" · "), [pool]);
  return <>
    <div className="section-heading sms-pool-heading">
      <div>
        <h1>{pages.smsPool}</h1>
        <p>{summary || (loading ? "正在读取卡池…" : "卡池数据暂不可用")}</p>
      </div>
      <div className="sms-pool-heading-actions">
        <button className="secondary-button" type="button" disabled={!token || loading || saving || availableCount === 0}
          onClick={openExtract}>
          <Download size={16} />提取 CDK
        </button>
        <button className="primary-button" type="button" disabled={!token || loading || saving}
          onClick={() => { setNotice(""); setOpen(true); }}>
          <Plus size={16} />导入 CDK
        </button>
      </div>
    </div>
    <SmsPoolList pool={pool} busy={loading || saving} refresh={refresh} onDelete={deleteCards} notice={open || extractOpen ? "" : notice}
      error={readError && (pool ? `${readError} 当前显示上次读取的记录。` : readError)} />
    {open && (
      <Dialog title="导入 CDK" subtitle={summary} busy={saving} initialFocus="#sms-pool-import" onClose={close} onSubmit={submit}>
        <label className="batch-label" htmlFor="sms-pool-import">CDK 列表 · 每行一张，最多 500 张</label>
        <textarea id="sms-pool-import" className="change-mail-body email-pool-import" rows={6}
          value={text} onChange={event => setText(event.target.value)} placeholder="粘贴接码 CDK"
          autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" disabled={saving} />
        {notice && <p role="status">{notice}</p>}
        {importError && <p className="dialog-error" role="alert">{importError}</p>}
        <div className="dialog-actions">
          <button type="button" className="cancel-button" disabled={saving} onClick={close}>取消</button>
          <button type="submit" className="primary-button" disabled={saving || !text.trim()}>
            {saving ? <LoaderCircle className="spin" size={16} /> : <ListPlus size={16} />}
            {saving ? "导入中…" : "确认导入"}
          </button>
        </div>
      </Dialog>
    )}
    {extractOpen && !extractResult && (
      <Dialog title="提取 CDK" subtitle={`当前可用 ${availableCount} 张`} busy={saving} initialFocus="#sms-pool-extract-count" onClose={closeExtract} onSubmit={submitExtract}>
        <label className="batch-label" htmlFor="sms-pool-extract-count">
          提取数量<span>最多 {availableCount} 张</span>
        </label>
        <input id="sms-pool-extract-count" className="sms-extract-input" type="number" min={1} max={Math.max(1, availableCount)} step={1}
          value={extractCount} onChange={event => { setExtractCount(event.target.value); setExtractError(""); }} disabled={saving} />
        <div className="sms-extract-presets" role="group" aria-label="快捷数量">
          {[10, 20, 50].map(preset => (
            <button key={preset} type="button" className="secondary-button" disabled={saving || preset > availableCount}
              onClick={() => { setExtractCount(String(preset)); setExtractError(""); }}>
              {preset} 张
            </button>
          ))}
          <button type="button" className="secondary-button" disabled={saving || availableCount === 0}
            onClick={() => { setExtractCount(String(availableCount)); setExtractError(""); }}>
            全部 ({availableCount})
          </button>
        </div>
        <fieldset className="pool-options sms-extract-modes" disabled={saving}>
          <legend>提取后处理方式</legend>
          {SMS_EXTRACT_MODES.map(option => (
            <label key={option.value} className="sms-extract-mode-option">
              <input type="radio" name="sms-extract-mode" value={option.value}
                checked={extractMode === option.value} onChange={() => setExtractMode(option.value)} />
              <span><strong>{option.title}</strong><small>{option.detail}</small></span>
            </label>
          ))}
        </fieldset>
        {extractError && <p className="dialog-error" role="alert">{extractError}</p>}
        <div className="dialog-actions">
          <button type="button" className="cancel-button" disabled={saving} onClick={closeExtract}>取消</button>
          <button type="submit" className="primary-button" disabled={!canSubmitExtract}>
            {saving ? <LoaderCircle className="spin" size={16} /> : <Download size={16} />}
            {saving ? "提取中…" : "确认提取"}
          </button>
        </div>
      </Dialog>
    )}
    {extractOpen && extractResult && (
      <Dialog title="提取结果" subtitle={`已提取 ${extractResult.count} 张 CDK · ${SMS_EXTRACT_MODE_SUMMARY[extractResult.mode] || "完成"}`}
        busy={false} initialFocus="#sms-pool-extract-copy" onClose={closeExtract}>
        <label className="batch-label" htmlFor="sms-pool-extract-output">已提取 CDK · 每行一张（关闭前请复制或下载）</label>
        <textarea id="sms-pool-extract-output" className="change-mail-body email-pool-import" rows={6} readOnly
          value={extractResult.extracted.join("\n")} autoComplete="off" spellCheck={false} data-lpignore="true" data-1p-ignore="true" />
        {extractNotice && <p role="status">{extractNotice}</p>}
        {extractError && <p className="dialog-error" role="alert">{extractError}</p>}
        <div className="dialog-actions">
          <button type="button" className="cancel-button" onClick={closeExtract}>关闭</button>
          <button type="button" className="secondary-button" onClick={downloadExtracted}>
            <Download size={16} />下载 TXT
          </button>
          <button id="sms-pool-extract-copy" type="button" className="primary-button" onClick={() => void copyExtracted()}>
            {extractCopied ? <Check size={16} /> : <Copy size={16} />}
            {extractCopied ? "已复制" : "一键复制全部"}
          </button>
        </div>
      </Dialog>
    )}
  </>;
}
