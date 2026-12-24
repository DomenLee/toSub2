import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Gift,
  KeyRound,
  LoaderCircle,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import "./gift-card.css";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(secret) {
  const cleaned = String(secret || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length ? new Uint8Array(bytes) : null;
}

async function generateTotpCode(secret, nowMs = Date.now()) {
  const keyBytes = decodeBase32(secret);
  if (!keyBytes || !window.crypto?.subtle) return null;
  const counter = Math.floor(nowMs / 1000 / 30);
  const counterBytes = new Uint8Array(8);
  let tmp = counter;
  for (let i = 7; i >= 0; i -= 1) {
    counterBytes[i] = tmp & 0xff;
    tmp = Math.floor(tmp / 256);
  }
  const cryptoKey = await window.crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await window.crypto.subtle.sign("HMAC", cryptoKey, counterBytes));
  const offset = sig[sig.length - 1] & 0x0f;
  const binary = ((sig[offset] & 0x7f) << 24)
    | ((sig[offset + 1] & 0xff) << 16)
    | ((sig[offset + 2] & 0xff) << 8)
    | (sig[offset + 3] & 0xff);
  const code = String(binary % 1_000_000).padStart(6, "0");
  const remaining = 30 - (Math.floor(nowMs / 1000) % 30);
  return { code, remaining };
}

function stripHtml(value) {
  return String(value || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractOtpFromText(text) {
  const raw = String(text || "");
  if (!raw) return "";
  const contextual = raw.match(/(?:code|otp|verification|passcode|pin|验证码|校验码|登录码)[^\d]{0,24}(\d{6})\b/i);
  if (contextual) return contextual[1];
  const standalone = raw.match(/\b(\d{6})\b/);
  return standalone ? standalone[1] : "";
}

function parseMailItem(entry, fallbackJson = null, index = 0) {
  if (!entry || typeof entry !== "object") return null;
  const directCode = [entry.code, entry.otp, entry.verification_code, entry.verificationCode, index === 0 ? fallbackJson?.code : "", index === 0 ? fallbackJson?.otp : ""]
    .map((v) => String(v || "").trim())
    .find((v) => /^\d{6}$/.test(v)) || "";
  const subject = String(entry.subject || entry.title || entry.mail_subject || "").trim();
  const from = String(entry.from || entry.sender || entry.mail_from || entry.address || "").trim();
  const date = String(entry.date || entry.received_at || entry.receivedAt || entry.created_at || entry.createdAt || entry.time || "").trim();
  const bodyRaw = entry.text || entry.body || entry.content || entry.html || entry.preview || entry.snippet || entry.message || "";
  const snippet = stripHtml(bodyRaw).slice(0, 360);
  const code = directCode || extractOtpFromText(`${subject} ${snippet}`);
  if (!code && !subject && !snippet) return null;
  return {
    id: String(entry.id || entry.uid || entry.message_id || `${index}-${subject}-${date}`).slice(0, 120),
    code,
    subject,
    from,
    date,
    snippet,
  };
}

function parseLatestMailPayload(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return { empty: true, code: "", items: [] };
  try {
    const json = JSON.parse(trimmed);
    const unwrapList = (obj) => {
      if (Array.isArray(obj)) return obj;
      if (!obj || typeof obj !== "object") return null;
      for (const key of ["messages", "emails", "items", "list", "mail", "mails", "records"]) {
        if (Array.isArray(obj[key])) return obj[key];
      }
      if (obj.data) {
        if (Array.isArray(obj.data)) return obj.data;
        if (typeof obj.data === "object") {
          for (const key of ["messages", "emails", "items", "list", "mail", "mails", "records"]) {
            if (Array.isArray(obj.data[key])) return obj.data[key];
          }
        }
      }
      return null;
    };
    const list = unwrapList(json);
    const rawItems = list
      ? list.slice(0, 3)
      : [json?.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : json];
    const items = rawItems.map((entry, idx) => parseMailItem(entry, json, idx)).filter(Boolean);
    if (!items.length) return { empty: true, code: "", items: [] };
    const topCode = items[0]?.code || "";
    return { empty: false, code: topCode, items };
  } catch {
    const clean = stripHtml(trimmed);
    const code = extractOtpFromText(clean);
    if (!clean && !code) return { empty: true, code: "", items: [] };
    return {
      empty: false,
      code,
      items: [{ id: "raw-0", code, subject: "", from: "", date: "", snippet: clean.slice(0, 360) }],
    };
  }
}

function maskEmailPreview(email) {
  const value = String(email || "").trim();
  const at = value.indexOf("@");
  if (at <= 1) return value || "专属账号";
  const local = value.slice(0, at);
  const domain = value.slice(at);
  const visible = local.slice(0, Math.min(3, local.length));
  return `${visible}••••${domain}`;
}

export default function GiftCardPage({ token }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [card, setCard] = useState(null);
  const [opened, setOpened] = useState(false);
  const [unwrapping, setUnwrapping] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showTotpSecret, setShowTotpSecret] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [totp, setTotp] = useState({ code: "", remaining: 30 });
  const [mailState, setMailState] = useState({
    loading: false,
    error: "",
    corsBlocked: false,
    empty: false,
    code: "",
    items: [],
    updatedAt: "",
  });
  const [showEarlierMails, setShowEarlierMails] = useState(false);
  const [autoRefreshMail, setAutoRefreshMail] = useState(true);
  const [streamState, setStreamState] = useState({
    active: false,
    code: "",
    statusText: "",
    elapsedSeconds: 0,
    error: "",
    updatedAt: "",
  });
  const copyTimerRef = useRef(null);
  const mailInFlightRef = useRef(false);
  const eventSourceRef = useRef(null);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = "ChatGPT Plus 专属礼品卡";
    return () => { document.title = previousTitle; };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    window.fetch(`/api/gift/${encodeURIComponent(token)}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "礼品卡不存在或已失效");
        if (active) setCard(data);
      })
      .catch((err) => {
        if (active) setError(err?.message || "无法加载礼品卡信息");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    if ((!opened && !unwrapping) || !card?.totpSecret) return undefined;
    let active = true;
    const tick = async () => {
      try {
        const next = await generateTotpCode(card.totpSecret);
        if (active && next) setTotp(next);
      } catch {
        // Ignore crypto failures
      }
    };
    void tick();
    const timer = setInterval(() => { void tick(); }, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [opened, unwrapping, card?.totpSecret]);

  const fetchLatestMail = useCallback(async ({ fresh = false } = {}) => {
    if (!card?.hasMailbox && !card?.mailApiUrl) return;
    if (mailInFlightRef.current) return;
    mailInFlightRef.current = true;
    setMailState((prev) => ({ ...prev, loading: true }));
    try {
      const endpoint = `/api/gift/${encodeURIComponent(token)}/mail${fresh ? "?fresh=1" : ""}`;
      const response = await window.fetch(endpoint, {
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        if (data.expired) setAutoRefreshMail(false);
        throw new Error(data.error || "该临时邮箱已失效");
      }
      const parsed = data.empty ? { empty: true, code: "", items: [] } : parseLatestMailPayload(data.raw || "");
      setMailState({
        loading: false,
        error: "",
        corsBlocked: false,
        ...parsed,
        updatedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      });
    } catch (err) {
      setMailState((prev) => ({
        ...prev,
        loading: false,
        corsBlocked: false,
        error: prev.items.length ? "" : (err?.message || "该临时邮箱已失效"),
      }));
    } finally {
      mailInFlightRef.current = false;
    }
  }, [token, card?.hasMailbox, card?.mailApiUrl]);

  const stopMailStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    setStreamState((prev) => ({ ...prev, active: false }));
  }, []);

  const startMailStream = useCallback(() => {
    if (!token || card?.mailMode !== "stream") return;
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    let receivedAnyEvent = false;
    let resolved = false;
    setStreamState((prev) => ({
      ...prev,
      active: true,
      error: "",
      statusText: "正在连接邮箱查询验证码…",
      elapsedSeconds: 0,
    }));
    const es = new EventSource(`/api/gift/${encodeURIComponent(token)}/mail?stream=1`);
    eventSourceRef.current = es;

    const handlePayload = (rawData, eventType = "message") => {
      receivedAnyEvent = true;
      let parsed = null;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        parsed = null;
      }
      if (eventType === "mail_error" || parsed?.status === "error" || parsed?.status === "expired" || parsed?.error) {
        resolved = true;
        es.close();
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        setStreamState((prev) => ({
          ...prev,
          active: false,
          error: parsed?.error || parsed?.message || "该临时邮箱已失效",
        }));
        return;
      }
      const directCode = [parsed?.code, parsed?.otp, parsed?.verification_code, parsed?.data?.code]
        .map((v) => String(v || "").trim())
        .find((v) => /^\d{6}$/.test(v)) || "";
      const extracted = directCode || (parsed?.status !== "polling" ? extractOtpFromText(parsed ? JSON.stringify(parsed) : rawData) : "");
      if (extracted) {
        resolved = true;
        es.close();
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        setStreamState({
          active: false,
          code: extracted,
          statusText: "验证码已获取",
          elapsedSeconds: Number(parsed?.elapsedSeconds || 0),
          error: "",
          updatedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
        });
        return;
      }
      setStreamState((prev) => ({
        ...prev,
        active: true,
        error: "",
        statusText: parsed?.message || prev.statusText || "正在查询邮箱，暂未收到验证码",
        elapsedSeconds: Number.isFinite(Number(parsed?.elapsedSeconds)) ? Number(parsed.elapsedSeconds) : prev.elapsedSeconds,
      }));
    };

    for (const evtName of ["message", "start", "progress", "code", "result", "done", "mail_error"]) {
      es.addEventListener(evtName, (evt) => handlePayload(evt.data || "", evtName));
    }
    es.onerror = () => {
      if (resolved) return;
      es.close();
      if (eventSourceRef.current === es) eventSourceRef.current = null;
      setStreamState((prev) => ({
        ...prev,
        active: false,
        error: receivedAnyEvent ? "" : "该临时邮箱已失效",
        statusText: receivedAnyEvent && !prev.code ? "本次查询已结束，暂未收到新验证码，请发送后点击「重新查询」" : prev.statusText,
      }));
    };
  }, [token, card?.mailMode]);

  useEffect(() => {
    if ((!opened && !unwrapping) || card?.mailMode !== "stream") return undefined;
    startMailStream();
    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [opened, unwrapping, card?.mailMode, startMailStream]);

  useEffect(() => {
    if ((!opened && !unwrapping) || card?.mailMode === "stream" || (!card?.hasMailbox && !card?.mailApiUrl)) return undefined;
    let stopped = false;
    let timer = null;
    const loop = async () => {
      await fetchLatestMail();
      if (!stopped && opened && autoRefreshMail) {
        timer = window.setTimeout(loop, 15_000);
      }
    };
    void loop();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [opened, unwrapping, card?.mailMode, card?.hasMailbox, card?.mailApiUrl, autoRefreshMail, fetchLatestMail]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const copyValue = useCallback(async (key, value) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(String(value));
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(""), 1800);
    } catch {
      // Fallback
    }
  }, []);

  const handleUnwrap = () => {
    if (unwrapping || opened) return;
    setUnwrapping(true);
    window.setTimeout(() => {
      setOpened(true);
      setUnwrapping(false);
    }, 320);
  };

  const formattedTotp = useMemo(() => {
    if (!totp.code || totp.code.length !== 6) return "------";
    return `${totp.code.slice(0, 3)} ${totp.code.slice(3)}`;
  }, [totp.code]);

  const promoBadge = card?.promoLabel || "Plus 正价账号";

  return (
    <main className="gift-page">
      <div className="gift-ambient" aria-hidden="true" />
      <div className="gift-shell">
        {loading ? (
          <section className="gift-loading-card" role="status">
            <LoaderCircle className="spin" size={26} />
            <p>正在准备您的专属礼品卡…</p>
          </section>
        ) : error ? (
          <section className="gift-error-card" role="alert">
            <div className="gift-error-icon"><Gift size={28} /></div>
            <h1>礼品卡不可用</h1>
            <p>{error}</p>
          </section>
        ) : !opened ? (
          <section className={`gift-sealed-card${unwrapping ? " unwrapping" : ""}`} aria-label="专属礼品卡">
            <div className="gift-foil-ribbon" aria-hidden="true" />
            <div className="gift-ribbon-band horizontal" aria-hidden="true" />
            <div className="gift-ribbon-band vertical" aria-hidden="true" />
            <div className="gift-sealed-top">
              <span className="gift-brand-pill">
                <Sparkles size={13} />
                ChatGPT Plus 礼品卡
              </span>
              <span className="gift-promo-tag">{promoBadge}</span>
            </div>

            <div className="gift-sealed-center">
              <div className="gift-wax-seal" aria-hidden="true">
                <Gift size={32} />
                {unwrapping && (
                  <span className="gift-sparkle-burst" aria-hidden="true">
                    <i /><i /><i /><i /><i /><i />
                  </span>
                )}
              </div>
              <h1>您收到一份专属账号礼品卡</h1>
              <p className="gift-sealed-subtitle">
                内含独立登录账号、密码{card.totpSecret ? "、实时 2FA 动态验证码" : ""}{(card.hasMailbox || card.mailApiUrl) ? "与实时邮件查收" : ""}
              </p>
              <div className="gift-preview-email">{maskEmailPreview(card.email)}</div>
            </div>

            <div className="gift-sealed-footer">
              <button
                type="button"
                className="gift-unwrap-button"
                onClick={handleUnwrap}
                disabled={unwrapping}
              >
                {unwrapping ? <LoaderCircle className="spin" size={18} /> : <Sparkles size={18} />}
                {unwrapping ? "正在拆卡…" : "立即拆开礼品卡"}
              </button>
              <span className="gift-sealed-note">请妥善保管账号凭据，勿向无关人员转发此链接</span>
            </div>
          </section>
        ) : (
          <section className="gift-opened-card" aria-label="已拆开的礼品卡">
            <header className="gift-opened-header">
              <div className="gift-opened-title-wrap">
                <div className="gift-opened-icon"><Gift size={20} /></div>
                <div>
                  <span className="gift-opened-eyebrow">CHATGPT PLUS GIFT CARD</span>
                  <h1>专属账号已就绪</h1>
                </div>
              </div>
              <div className="gift-opened-badges">
                <span className="gift-promo-tag solid">{promoBadge}</span>
              </div>
            </header>

            <div className="gift-section">
              <div className="gift-section-head">
                <span className="gift-section-title"><KeyRound size={15} />账号与密码</span>
                <button
                  type="button"
                  className="gift-mini-action"
                  onClick={() => copyValue("all", [card.email, card.password, card.totpSecret].filter(Boolean).join("----"))}
                >
                  {copiedKey === "all" ? <Check size={13} /> : <Copy size={13} />}
                  {copiedKey === "all" ? "已复制全部" : "一键复制"}
                </button>
              </div>
              <div className="gift-cred-grid">
                <div className="gift-cred-row">
                  <span className="gift-cred-label">登录邮箱</span>
                  <div className="gift-cred-value-wrap">
                    <code className="gift-cred-value">{card.email}</code>
                    <button
                      type="button"
                      className={`gift-copy-btn${copiedKey === "email" ? " copied" : ""}`}
                      onClick={() => copyValue("email", card.email)}
                    >
                      {copiedKey === "email" ? <Check size={14} /> : <Copy size={14} />}
                      {copiedKey === "email" ? "已复制" : "复制"}
                    </button>
                  </div>
                </div>
                <div className="gift-cred-row">
                  <span className="gift-cred-label">登录密码</span>
                  <div className="gift-cred-value-wrap">
                    <code className="gift-cred-value">
                      {card.password ? (showPassword ? card.password : "•".repeat(Math.min(16, Math.max(8, card.password.length)))) : "未设置密码"}
                    </code>
                    {card.password && (
                      <div className="gift-cred-actions">
                        <button
                          type="button"
                          className="gift-icon-btn"
                          onClick={() => setShowPassword((v) => !v)}
                          aria-label={showPassword ? "隐藏密码" : "显示密码"}
                          title={showPassword ? "隐藏密码" : "显示密码"}
                        >
                          {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                        <button
                          type="button"
                          className={`gift-copy-btn${copiedKey === "password" ? " copied" : ""}`}
                          onClick={() => copyValue("password", card.password)}
                        >
                          {copiedKey === "password" ? <Check size={14} /> : <Copy size={14} />}
                          {copiedKey === "password" ? "已复制" : "复制"}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {card.totpSecret && (
              <div className="gift-section gift-totp-section">
                <div className="gift-section-head">
                  <span className="gift-section-title"><ShieldCheck size={15} />实时一次性验证码（2FA）</span>
                  <span className="gift-totp-countdown">{totp.remaining} 秒后刷新</span>
                </div>
                <div className="gift-totp-box">
                  <div className="gift-totp-code-wrap">
                    <span className="gift-totp-code">{formattedTotp}</span>
                    <div className="gift-totp-bar" aria-hidden="true">
                      <span style={{ width: `${Math.max(4, (totp.remaining / 30) * 100)}%` }} />
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`gift-copy-btn primary${copiedKey === "totp" ? " copied" : ""}`}
                    onClick={() => copyValue("totp", totp.code)}
                    disabled={!totp.code}
                  >
                    {copiedKey === "totp" ? <Check size={15} /> : <Copy size={15} />}
                    {copiedKey === "totp" ? "已复制" : "复制验证码"}
                  </button>
                </div>
                <div className="gift-totp-secret-row">
                  <button type="button" className="gift-text-toggle" onClick={() => setShowTotpSecret((v) => !v)}>
                    {showTotpSecret ? "隐藏 2FA 密钥" : "查看 2FA 密钥"}
                  </button>
                  {showTotpSecret && (
                    <div className="gift-secret-inline">
                      <code>{card.totpSecret}</code>
                      <button
                        type="button"
                        className="gift-mini-action"
                        onClick={() => copyValue("totpSecret", card.totpSecret)}
                      >
                        {copiedKey === "totpSecret" ? <Check size={12} /> : <Copy size={12} />}
                        {copiedKey === "totpSecret" ? "已复制" : "复制密钥"}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {(card.hasMailbox || card.mailApiUrl) && card.mailMode === "stream" && (
              <div className="gift-section gift-mail-section">
                <div className="gift-section-head">
                  <span className="gift-section-title">
                    <Mail size={15} />
                    实时邮件验证码
                    {streamState.updatedAt && <span className="gift-mail-time">获取于 {streamState.updatedAt}</span>}
                  </span>
                  <div className="gift-mail-controls">
                    {streamState.active ? (
                      <button type="button" className="gift-mini-action" onClick={stopMailStream}>
                        停止查询
                      </button>
                    ) : (
                      <button type="button" className="gift-mini-action" onClick={startMailStream}>
                        <RefreshCw size={13} />
                        重新查询
                      </button>
                    )}
                  </div>
                </div>
                {streamState.code && (
                  <div className="gift-mail-otp-banner">
                    <div>
                      <span className="gift-mail-otp-label">最新邮件验证码</span>
                      <strong className="gift-mail-otp-code">{streamState.code}</strong>
                    </div>
                    <button
                      type="button"
                      className={`gift-copy-btn primary${copiedKey === "streamOtp" ? " copied" : ""}`}
                      onClick={() => copyValue("streamOtp", streamState.code)}
                    >
                      {copiedKey === "streamOtp" ? <Check size={14} /> : <Copy size={14} />}
                      {copiedKey === "streamOtp" ? "已复制" : "复制验证码"}
                    </button>
                  </div>
                )}
                {streamState.error ? (
                  <div className="gift-mail-fallback">
                    <p>{streamState.error}</p>
                  </div>
                ) : streamState.active ? (
                  <div className="gift-stream-status" role="status">
                    <span className="gift-stream-dot" aria-hidden="true" />
                    <span>
                      {streamState.statusText || "正在查询邮箱，暂未收到验证码"}
                      {streamState.elapsedSeconds > 0 ? `（已等待 ${streamState.elapsedSeconds} 秒）` : ""}
                    </span>
                  </div>
                ) : !streamState.code ? (
                  <div className="gift-mail-empty">
                    {streamState.statusText || "发送验证码后点击「重新查询」即可实时接收。"}
                  </div>
                ) : null}
              </div>
            )}

            {(card.hasMailbox || card.mailApiUrl) && card.mailMode !== "stream" && (
              <div className="gift-section gift-mail-section">
                <div className="gift-section-head">
                  <span className="gift-section-title">
                    <Mail size={15} />
                    最近邮件{mailState.items.length > 0 ? `（${mailState.items.length}）` : ""}
                    {mailState.updatedAt && <span className="gift-mail-time">更新于 {mailState.updatedAt}</span>}
                  </span>
                  <div className="gift-mail-controls">
                    <label className="gift-auto-toggle">
                      <input
                        type="checkbox"
                        checked={autoRefreshMail}
                        onChange={(e) => setAutoRefreshMail(e.target.checked)}
                      />
                      <span>自动刷新</span>
                    </label>
                    <button
                      type="button"
                      className="gift-mini-action"
                      onClick={() => void fetchLatestMail({ fresh: true })}
                      disabled={mailState.loading}
                    >
                      <RefreshCw size={13} className={mailState.loading ? "spin" : ""} />
                      刷新邮件
                    </button>
                  </div>
                </div>

                {mailState.error ? (
                  <div className="gift-mail-fallback">
                    <p>{mailState.error}</p>
                    {card.mailApiUrl && (
                      <a
                        className="gift-external-link"
                        href={card.mailApiUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink size={14} />
                        打开收件箱查看最新邮件
                      </a>
                    )}
                  </div>
                ) : mailState.empty || !mailState.items.length ? (
                  <div className="gift-mail-empty">
                    {mailState.loading ? "正在获取最新邮件…" : "暂无最新邮件，发送验证码后将自动刷新显示。"}
                  </div>
                ) : (
                  <div className="gift-mail-list">
                    {mailState.code && (
                      <div className="gift-mail-otp-banner">
                        <div>
                          <span className="gift-mail-otp-label">最新邮件验证码</span>
                          <strong className="gift-mail-otp-code">{mailState.code}</strong>
                        </div>
                        <button
                          type="button"
                          className={`gift-copy-btn primary${copiedKey === "mailOtp" ? " copied" : ""}`}
                          onClick={() => copyValue("mailOtp", mailState.code)}
                        >
                          {copiedKey === "mailOtp" ? <Check size={14} /> : <Copy size={14} />}
                          {copiedKey === "mailOtp" ? "已复制" : "复制验证码"}
                        </button>
                      </div>
                    )}
                    {(() => {
                      const latest = mailState.items[0];
                      const earlier = mailState.items.slice(1, 3);
                      return (
                        <>
                          <div className="gift-mail-card expanded">
                            <div className="gift-mail-row-head">
                              <span className="gift-mail-index latest">最新</span>
                              <span className="gift-mail-subject">{latest.subject || "（无主题邮件）"}</span>
                              {latest.code && <span className="gift-mail-code-pill">{latest.code}</span>}
                            </div>
                            {(latest.from || latest.date) && (
                              <div className="gift-mail-meta">
                                {latest.from && <span>{latest.from}</span>}
                                {latest.date && <span>{latest.date}</span>}
                              </div>
                            )}
                            {latest.snippet && <p className="gift-mail-snippet">{latest.snippet}</p>}
                          </div>
                          {earlier.length > 0 && (
                            <>
                              <button
                                type="button"
                                className="gift-mail-more-btn"
                                aria-expanded={showEarlierMails}
                                onClick={() => setShowEarlierMails((v) => !v)}
                              >
                                {showEarlierMails ? "收起更早邮件" : `查看更多（${earlier.length} 封更早邮件）`}
                              </button>
                              {showEarlierMails && (
                                <div className="gift-mail-earlier-list">
                                  {earlier.map((item, idx) => (
                                    <div key={item.id} className="gift-mail-card earlier">
                                      <div className="gift-mail-row-head">
                                        <span className="gift-mail-index">#{idx + 2}</span>
                                        <span className="gift-mail-subject">{item.subject || "（无主题邮件）"}</span>
                                        {item.code && <span className="gift-mail-code-pill">{item.code}</span>}
                                      </div>
                                      {(item.from || item.date) && (
                                        <div className="gift-mail-meta">
                                          {item.from && <span>{item.from}</span>}
                                          {item.date && <span>{item.date}</span>}
                                        </div>
                                      )}
                                      {item.snippet && <p className="gift-mail-snippet">{item.snippet}</p>}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}

            <footer className="gift-opened-footer">
              <span>
                登录地址：chatgpt.com
                {card.totpSecret && (card.hasMailbox || card.mailApiUrl)
                  ? " · 动态验证码与邮件均实时获取"
                  : card.totpSecret
                    ? " · 动态验证码由本地浏览器实时计算"
                    : (card.hasMailbox || card.mailApiUrl)
                      ? " · 邮件由页面实时获取"
                      : ""}
              </span>
            </footer>
          </section>
        )}
      </div>
    </main>
  );
}
