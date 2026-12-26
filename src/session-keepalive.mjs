import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  accountIdFromAccessToken,
  buildChangeEmailHeaders,
  runChangeEmail,
  waitForMailboxOtp,
} from "./change-email.mjs";
import { fetchMailboxOtpCandidates } from "./mail-otp.mjs";
import { browserIdentityForTlsProfile, TlsFingerprintTransport } from "./tls-transport.mjs";

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 60 * 60_000;
export const DEFAULT_KEEPALIVE_JITTER_MS = 5 * 60_000;
export const DEFAULT_KEEPALIVE_RETRY_DELAY_MS = 15 * 60_000;
export const DEFAULT_KEEPALIVE_CONCURRENCY = 2;
export const DEFAULT_KEEPALIVE_RELOGIN_COOLDOWN_MS = 24 * 60 * 60_000;

const SESSION_URL = "https://chatgpt.com/api/auth/session";
const ACCOUNTS_CHECK_URL = "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27";
const SUBSCRIPTIONS_URL = "https://chatgpt.com/backend-api/subscriptions";
const CUSTOMER_PORTAL_URL = "https://chatgpt.com/backend-api/payments/customer_portal";
const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const PROBE_TIMEOUT_MS = 25_000;

function pickPrimaryAccountEntry(checkJson) {
  const accounts = checkJson?.accounts;
  if (!accounts || typeof accounts !== "object") return { accountId: null, entry: null };
  const orderedIds = Array.isArray(checkJson.account_ordering) ? checkJson.account_ordering : [];
  const candidateIds = [
    ...orderedIds,
    ...Object.keys(accounts),
  ].filter((id, idx, list) => id && id !== "default" && list.indexOf(id) === idx && accounts[id]);
  let fallback = { accountId: null, entry: null };
  for (const id of candidateIds) {
    const entry = accounts[id];
    if (!fallback.entry) fallback = { accountId: id, entry };
    if (entry?.account?.structure === "personal") return { accountId: id, entry };
  }
  return fallback;
}

export function parseSubscriptionSnapshot(checkJson, subJson = null, checkedAt = new Date().toISOString()) {
  const { entry } = pickPrimaryAccountEntry(checkJson);
  const ent = subJson?.entitlement || entry?.entitlement || {};
  const lastSub = subJson?.last_active_subscription || entry?.last_active_subscription || {};
  const rawPlan = String(subJson?.plan_type || entry?.account?.plan_type || ent.subscription_plan || "").trim().toLowerCase();
  if (!rawPlan && !subJson && !entry) return null;
  const planType = rawPlan === "chatgptplusplan" ? "plus"
    : rawPlan === "chatgptproplan" ? "pro"
    : rawPlan === "chatgptteamplan" ? "team"
    : (rawPlan || "free");
  const activeDiscount = ent.discount || (Array.isArray(ent.applied_discounts) ? ent.applied_discounts[0] : null) || null;
  const isActive = typeof subJson?.is_active === "boolean"
    ? subJson.is_active
    : Boolean(ent.has_active_subscription);
  const priceCountry = String(subJson?.price_country || "").trim().toUpperCase() || null;
  const billingCurrency = String(subJson?.billing_currency || ent.billing_currency || "").trim().toUpperCase() || null;
  const platform = String(lastSub.purchase_origin_platform || "").trim().toLowerCase() || null;
  const isStripe = typeof subJson?.is_processor_stripe === "boolean"
    ? subJson.is_processor_stripe
    : Boolean(ent.is_eligible_for_cp || platform === "chatgpt_web");
  const willRenew = typeof subJson?.will_renew === "boolean"
    ? subJson.will_renew
    : (typeof lastSub.will_renew === "boolean" ? lastSub.will_renew : null);
  const isDelinquent = Boolean(subJson?.is_delinquent ?? ent.is_delinquent);
  const promoCampaign = typeof activeDiscount?.promo_campaign_id === "string" && activeDiscount.promo_campaign_id.trim()
    ? activeDiscount.promo_campaign_id.trim().slice(0, 64)
    : null;
  const discountPercent = activeDiscount?.discount_type === "percentage" && Number.isFinite(Number(activeDiscount?.amount))
    ? Number(activeDiscount.amount)
    : null;
  const plusPromo = entry?.eligible_promo_campaigns?.plus || null;
  const plusPromoMeta = plusPromo?.metadata || {};
  const eligiblePromo = plusPromo?.id ? {
    id: String(plusPromo.id).trim().slice(0, 80),
    label: String(plusPromoMeta.promotion_type_label || plusPromoMeta.title || plusPromo.id).trim().slice(0, 80),
    discountPercent: Number.isFinite(Number(plusPromoMeta?.discount?.percentage)) ? Number(plusPromoMeta.discount.percentage) : null,
    durationPeriods: Number.isFinite(Number(plusPromoMeta?.duration?.num_periods)) ? Number(plusPromoMeta.duration.num_periods) : null,
    durationPeriod: typeof plusPromoMeta?.duration?.period === "string" ? plusPromoMeta.duration.period : null,
    processor: typeof plusPromoMeta?.processor === "string" ? plusPromoMeta.processor : null,
    expiresAt: typeof plusPromo.offer_eligibility_expires_at === "string" ? plusPromo.offer_eligibility_expires_at : null,
  } : null;
  const isHalfPrice = Boolean(
    eligiblePromo && (
      eligiblePromo.discountPercent === 50
      || /50[-_]?pct[-_]?off|50[-_]?off|half/i.test(eligiblePromo.id)
    ),
  );
  return {
    planType,
    isActive,
    activeStart: typeof subJson?.active_start === "string" ? subJson.active_start : null,
    activeUntil: typeof subJson?.active_until === "string" ? subJson.active_until : (typeof ent.renews_at === "string" ? ent.renews_at : null),
    expiresAt: typeof ent.expires_at === "string" ? ent.expires_at : (typeof subJson?.active_until === "string" ? subJson.active_until : null),
    cancelsAt: typeof ent.cancels_at === "string" ? ent.cancels_at : null,
    willRenew,
    billingPeriod: typeof (subJson?.billing_period || ent.billing_period) === "string" ? (subJson?.billing_period || ent.billing_period) : null,
    priceCountry,
    billingCurrency,
    platform,
    isStripe,
    isDelinquent,
    promoCampaign,
    discountPercent,
    hasEligiblePromotion: Boolean(entry?.has_eligible_promotion || eligiblePromo),
    eligiblePromo,
    isHalfPrice,
    checkedAt,
  };
}

function isPermanentBanText(value) {
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated/i.test(String(value || ""));
}

async function fetchSubscriptionWithTransport(transport, { accessToken, cookieHeader, identity, now = Date.now }) {
  if (!accessToken) {
    return { subscription: null, expired: true, banned: false, status: 401, error: "会话缺少有效访问令牌，需要重新登录" };
  }
  const headers = {
    accept: "application/json",
    "accept-language": identity.acceptLanguage,
    authorization: `Bearer ${accessToken}`,
    cookie: cookieHeader,
    referer: "https://chatgpt.com/",
    "user-agent": identity.userAgent,
  };
  try {
    const checkRes = await transport.request("GET", ACCOUNTS_CHECK_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers,
    });
    const checkText = await checkRes.text();
    if (checkRes.status === 401) {
      let errJson = null;
      try { errJson = JSON.parse(checkText || "null"); } catch {}
      const code = String(errJson?.error?.code || errJson?.code || "").trim();
      const detail = `${code} ${errJson?.error?.message || errJson?.detail || checkText}`;
      const banned = isPermanentBanText(detail);
      return {
        subscription: null,
        expired: true,
        banned,
        status: 401,
        error: banned
          ? "账号已被封禁或停用"
          : (code ? `会话令牌已失效（${code}）` : "会话令牌已失效（HTTP 401）"),
      };
    }
    if (checkRes.status === 403) {
      if (isPermanentBanText(checkText)) {
        return { subscription: null, expired: true, banned: true, status: 403, error: "账号已被封禁或停用" };
      }
      return { subscription: null, expired: false, banned: false, status: 403, error: null };
    }
    if (!checkRes.ok) return { subscription: null, expired: false, banned: false, status: checkRes.status, error: null };
    const checkJson = JSON.parse(checkText || "null");
    if (!checkJson || typeof checkJson !== "object") return { subscription: null, expired: false, banned: false, status: checkRes.status, error: null };
    const { accountId, entry } = pickPrimaryAccountEntry(checkJson);
    if (entry?.account?.is_deactivated === true) {
      return { subscription: null, expired: true, banned: true, status: 200, error: "账号已被封禁或停用" };
    }
    let subJson = null;
    if (accountId) {
      try {
        const subRes = await transport.request("GET", `${SUBSCRIPTIONS_URL}?account_id=${encodeURIComponent(accountId)}`, {
          timeoutMs: PROBE_TIMEOUT_MS,
          retryRiskControl: false,
          retryProxyConnection: false,
          headers,
        });
        if (subRes.ok) {
          subJson = JSON.parse(await subRes.text() || "null");
        }
      } catch {}
    }
    return {
      subscription: parseSubscriptionSnapshot(checkJson, subJson, new Date(now()).toISOString()),
      expired: false,
      banned: false,
      status: 200,
      error: null,
    };
  } catch {
    return { subscription: null, expired: false, banned: false, status: 0, error: null };
  }
}

function cookieHeaderForUrl(cookies, url = SESSION_URL, nowMs = Date.now()) {
  const target = new URL(url);
  return (Array.isArray(cookies) ? cookies : [])
    .filter((cookie) => {
      if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string" || typeof cookie.domain !== "string") return false;
      const domain = cookie.domain.replace(/^\./, "").toLowerCase();
      const pathName = typeof cookie.path === "string" && cookie.path ? cookie.path : "/";
      const expires = Number(cookie.expires || 0);
      return (target.hostname === domain || target.hostname.endsWith(`.${domain}`))
        && target.pathname.startsWith(pathName)
        && (!cookie.secure || target.protocol === "https:")
        && (!expires || expires > nowMs);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

function mergeCookies(existing, updates) {
  const list = Array.isArray(existing) ? existing.map((item) => ({ ...item })) : [];
  if (!Array.isArray(updates) || !updates.length) return list;
  const keyOf = (item) => `${String(item.domain || "").replace(/^\./, "").toLowerCase()}|${item.path || "/"}|${item.name}`;
  const index = new Map(list.map((item, i) => [keyOf(item), i]));
  for (const cookie of updates) {
    if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") continue;
    const normalized = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain || "chatgpt.com",
      path: cookie.path || "/",
      secure: cookie.secure !== false,
      httpOnly: Boolean(cookie.httpOnly),
      ...(Number.isFinite(Number(cookie.expires)) && Number(cookie.expires) > 0 ? { expires: Number(cookie.expires) } : {}),
    };
    const key = keyOf(normalized);
    if (index.has(key)) list[index.get(key)] = normalized;
    else {
      index.set(key, list.length);
      list.push(normalized);
    }
  }
  return list;
}

async function writePrivateJsonAtomic(filePath, data) {
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(temp, filePath);
}

function sanitizeKeepaliveError(message) {
  return String(message || "保活同步失败")
    .replace(/(?:https?|socks5h?):\/\/\S+/gi, "<已隐藏地址>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

export async function probeChatgptSession({
  sessionPath,
  expectedEmail = "",
  proxyUrl = null,
  tlsProfile = null,
  now = Date.now,
}) {
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      expired: true,
      retryable: false,
      status: 0,
      error: error?.code === "ENOENT" ? "未找到网页会话文件，需要重新登录" : "网页会话文件读取失败，需要重新登录",
    };
  }
  if (!saved || saved.version !== 1 || !Array.isArray(saved.cookies) || !saved.cookies.length) {
    return { ok: false, expired: true, retryable: false, status: 0, error: "网页会话内容无效，需要重新登录" };
  }

  const effectiveProxy = proxyUrl !== undefined ? proxyUrl : (saved.proxy_url || null);
  const profile = String(tlsProfile || saved.tls_profile || process.env.TOSUB2_TLS_PROFILE || "chrome146").trim() || "chrome146";
  const cookieHeader = cookieHeaderForUrl(saved.cookies, SESSION_URL, now());
  if (!cookieHeader) {
    return { ok: false, expired: true, retryable: false, status: 0, error: "本地会话 Cookie 已过期，需要重新登录" };
  }

  const identity = browserIdentityForTlsProfile(profile);
  const transport = new TlsFingerprintTransport({ enabled: true, profile, cloudflareSolver: false });
  try {
    await transport.configure(effectiveProxy || null, { force: true });
    const response = await transport.request("GET", SESSION_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers: {
        accept: "application/json",
        "accept-language": identity.acceptLanguage,
        "cache-control": "no-cache",
        cookie: cookieHeader,
        pragma: "no-cache",
        referer: "https://chatgpt.com/",
        "user-agent": identity.userAgent,
      },
    });
    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      return { ok: false, expired: true, retryable: false, status: response.status, error: `会话已失效（HTTP ${response.status}）` };
    }
    if (response.status === 429 || response.status >= 500) {
      return { ok: false, expired: false, retryable: true, status: response.status, error: `上游暂时不可用（HTTP ${response.status}）` };
    }
    if (!response.ok) {
      return { ok: false, expired: false, retryable: true, status: response.status, error: `保活请求返回 HTTP ${response.status}` };
    }

    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, expired: false, retryable: true, status: response.status, error: "保活响应格式异常，稍后重试" };
    }
    const sessionEmail = String(payload?.user?.email || "").trim().toLowerCase();
    if (!sessionEmail) {
      return { ok: false, expired: true, retryable: false, status: response.status, error: "会话已退出登录状态" };
    }
    if (expectedEmail && sessionEmail !== expectedEmail.trim().toLowerCase()) {
      return { ok: false, expired: true, retryable: false, status: response.status, error: "会话返回邮箱与当前账号不一致" };
    }

    const accessToken = typeof payload?.accessToken === "string" ? payload.accessToken.trim() : "";
    const subCheck = await fetchSubscriptionWithTransport(transport, {
      accessToken,
      cookieHeader,
      identity,
      now,
    });
    if (subCheck.expired) {
      return {
        ok: false,
        expired: true,
        banned: Boolean(subCheck.banned),
        retryable: false,
        status: subCheck.status || 401,
        error: subCheck.error || "会话令牌已失效，需要重新登录",
      };
    }
    const subscription = subCheck.subscription;

    let exitInfo = null;
    if (effectiveProxy) {
      try {
        exitInfo = await transport.probeProxyExit("https://chatgpt.com/", effectiveProxy);
      } catch {
        exitInfo = null;
      }
    }

    const updatedCookies = mergeCookies(saved.cookies, response.headers?.transportCookies || []);
    await writePrivateJsonAtomic(sessionPath, {
      ...saved,
      updated_at: new Date(now()).toISOString(),
      email: sessionEmail,
      proxy_url: effectiveProxy || null,
      tls_profile: transport.identityProfile || profile,
      cookies: updatedCookies,
    });
    return {
      ok: true,
      expired: false,
      retryable: false,
      status: response.status,
      email: sessionEmail,
      proxyUrl: effectiveProxy || null,
      proxyIp: exitInfo?.ip || null,
      proxyCountry: exitInfo?.country || null,
      subscription,
    };
  } catch (error) {
    return {
      ok: false,
      expired: false,
      retryable: true,
      status: 0,
      error: sanitizeKeepaliveError(error?.message || "代理或网络连接失败"),
    };
  } finally {
    await transport.close().catch(() => {});
  }
}

export async function changeEmailWithSavedSession({
  sessionPath,
  oldEmail,
  newEmail,
  mailApiUrl,
  mailRequestBody = "",
  proxyUrl = undefined,
  tlsProfile = null,
  now = Date.now,
}) {
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  } catch {
    return { ok: false, status: "web_session_missing" };
  }
  if (!saved || saved.version !== 1 || !Array.isArray(saved.cookies) || !saved.cookies.length) {
    return { ok: false, status: "web_session_missing" };
  }
  const effectiveProxy = proxyUrl !== undefined ? proxyUrl : (saved.proxy_url || null);
  const profile = String(tlsProfile || saved.tls_profile || process.env.TOSUB2_TLS_PROFILE || "chrome146").trim() || "chrome146";
  const cookieHeader = cookieHeaderForUrl(saved.cookies, SESSION_URL, now());
  if (!cookieHeader) return { ok: false, status: "web_session_missing" };

  const identity = browserIdentityForTlsProfile(profile);
  const transport = new TlsFingerprintTransport({ enabled: true, profile, cloudflareSolver: false });
  try {
    await transport.configure(effectiveProxy || null, { force: true });
    const sessionRes = await transport.request("GET", SESSION_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers: {
        accept: "application/json",
        "accept-language": identity.acceptLanguage,
        "cache-control": "no-cache",
        cookie: cookieHeader,
        pragma: "no-cache",
        referer: "https://chatgpt.com/",
        "user-agent": identity.userAgent,
      },
    });
    if (sessionRes.status === 401 || sessionRes.status === 403) {
      return { ok: false, status: "reauth_required" };
    }
    if (!sessionRes.ok) return { ok: false, status: "web_session_missing" };
    let sessionPayload = null;
    try {
      sessionPayload = JSON.parse(await sessionRes.text() || "null");
    } catch {
      return { ok: false, status: "web_session_missing" };
    }
    const accessToken = typeof sessionPayload?.accessToken === "string" ? sessionPayload.accessToken.trim() : "";
    const accountId = accountIdFromAccessToken(accessToken);
    const didCookie = saved.cookies.find((c) => c && c.name === "oai-did" && typeof c.value === "string" && c.value.trim());
    const deviceId = didCookie ? didCookie.value.trim() : crypto.randomUUID();
    if (!accessToken || !accountId) return { ok: false, status: "missing_session" };

    let baselineKeys = [];
    let requireTimestamp = false;
    if (mailApiUrl) {
      try {
        const existing = await fetchMailboxOtpCandidates(mailApiUrl, {
          request: {
            method: mailRequestBody ? "POST" : "GET",
            body: mailRequestBody,
          },
        });
        baselineKeys = existing.map((candidate) => candidate.key);
      } catch {
        requireTimestamp = true;
      }
    }
    const notBefore = now();
    const outcome = await runChangeEmail({
      oldEmail,
      newEmail,
      session: {
        accessToken,
        accountId,
        deviceId,
        sessionId: crypto.randomUUID(),
      },
      request: async (method, targetPath, body, session) => {
        const headers = {
          ...buildChangeEmailHeaders({ ...session, targetPath }),
          "accept-language": identity.acceptLanguage,
          cookie: cookieHeader,
          origin: "https://chatgpt.com",
          referer: "https://chatgpt.com/",
          "user-agent": identity.userAgent,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        };
        const res = await transport.request(method, `https://chatgpt.com${targetPath}`, {
          timeoutMs: PROBE_TIMEOUT_MS,
          retryRiskControl: false,
          retryProxyConnection: false,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        let payload = {};
        try {
          payload = JSON.parse(await res.text() || "{}");
        } catch {}
        return { status: res.status, payload };
      },
      fetchOtp: () => waitForMailboxOtp({
        url: mailApiUrl,
        request: {
          method: mailRequestBody ? "POST" : "GET",
          body: mailRequestBody,
        },
        notBefore,
        baselineKeys,
        requireTimestamp,
      }),
    });
    if (outcome.ok) {
      const updatedCookies = mergeCookies(saved.cookies, sessionRes.headers?.transportCookies || []);
      await writePrivateJsonAtomic(sessionPath, {
        ...saved,
        updated_at: new Date(now()).toISOString(),
        email: String(newEmail).trim().toLowerCase(),
        proxy_url: effectiveProxy || null,
        tls_profile: transport.identityProfile || profile,
        cookies: updatedCookies,
      });
    }
    return outcome;
  } catch {
    return { ok: false, status: "exception" };
  } finally {
    await transport.close().catch(() => {});
  }
}

export async function fetchChatgptBillingPortal({
  sessionPath,
  expectedEmail = "",
  proxyUrl = null,
  tlsProfile = null,
  now = Date.now,
}) {
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(sessionPath, "utf8"));
  } catch {
    return { ok: false, retryable: false, error: "未找到有效的网页会话文件，请先重新登录" };
  }
  if (!saved || saved.version !== 1 || !Array.isArray(saved.cookies) || !saved.cookies.length) {
    return { ok: false, retryable: false, error: "网页会话内容无效，请先重新登录" };
  }
  const effectiveProxy = proxyUrl !== undefined ? proxyUrl : (saved.proxy_url || null);
  const profile = String(tlsProfile || saved.tls_profile || process.env.TOSUB2_TLS_PROFILE || "chrome146").trim() || "chrome146";
  const cookieHeader = cookieHeaderForUrl(saved.cookies, SESSION_URL, now());
  if (!cookieHeader) {
    return { ok: false, retryable: false, error: "本地会话 Cookie 已过期，请先重新登录" };
  }
  const identity = browserIdentityForTlsProfile(profile);
  const transport = new TlsFingerprintTransport({ enabled: true, profile, cloudflareSolver: false });
  try {
    await transport.configure(effectiveProxy || null, { force: true });
    const sessRes = await transport.request("GET", SESSION_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers: {
        accept: "application/json",
        "accept-language": identity.acceptLanguage,
        cookie: cookieHeader,
        referer: "https://chatgpt.com/",
        "user-agent": identity.userAgent,
      },
    });
    if (sessRes.status === 401 || sessRes.status === 403) {
      return { ok: false, retryable: false, error: `会话已失效（HTTP ${sessRes.status}），请先重新登录` };
    }
    if (!sessRes.ok) {
      return { ok: false, retryable: true, error: `获取会话失败（HTTP ${sessRes.status}）` };
    }
    const sessJson = JSON.parse(await sessRes.text() || "{}");
    const sessionEmail = String(sessJson?.user?.email || "").trim().toLowerCase();
    if (!sessionEmail || (expectedEmail && sessionEmail !== expectedEmail.trim().toLowerCase())) {
      return { ok: false, retryable: false, error: "当前会话已失效或与账号不匹配" };
    }
    const accessToken = typeof sessJson?.accessToken === "string" ? sessJson.accessToken.trim() : "";
    if (!accessToken) {
      return { ok: false, retryable: false, error: "无法读取访问令牌，请先重新登录" };
    }
    const portalRes = await transport.request("POST", CUSTOMER_PORTAL_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers: {
        accept: "application/json",
        "accept-language": identity.acceptLanguage,
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        cookie: cookieHeader,
        origin: "https://chatgpt.com",
        referer: "https://chatgpt.com/",
        "user-agent": identity.userAgent,
      },
      body: "{}",
    });
    const portalText = await portalRes.text();
    if (!portalRes.ok) {
      return {
        ok: false,
        retryable: portalRes.status >= 500 || portalRes.status === 429,
        error: portalRes.status === 400 || portalRes.status === 404
          ? "该账号不支持网页 Stripe 账单门户（可能为 Free、Google Play 或 Apple 渠道）"
          : `获取账单门户失败（HTTP ${portalRes.status}）`,
      };
    }
    let portalJson = null;
    try { portalJson = JSON.parse(portalText || "{}"); } catch {}
    const portalUrl = typeof portalJson?.url === "string" ? portalJson.url.trim() : "";
    let parsedUrl;
    try { parsedUrl = new URL(portalUrl); } catch { parsedUrl = null; }
    if (!parsedUrl || parsedUrl.protocol !== "https:") {
      return { ok: false, retryable: false, error: "账单门户返回地址无效" };
    }
    return { ok: true, url: parsedUrl.toString() };
  } catch (error) {
    return { ok: false, retryable: true, error: sanitizeKeepaliveError(error?.message || "代理或网络连接失败") };
  } finally {
    await transport.close().catch(() => {});
  }
}

function normalizeQuotaWindow(win) {
  if (!win || typeof win !== "object") return null;
  const usedRaw = Number(win.used_percent);
  const usedPercent = Number.isFinite(usedRaw) ? Math.max(0, Math.min(100, Math.round(usedRaw))) : null;
  const remainingPercent = usedPercent == null ? null : Math.max(0, 100 - usedPercent);
  const limitWindowSeconds = Number.isFinite(Number(win.limit_window_seconds)) ? Number(win.limit_window_seconds) : null;
  const resetAfterSeconds = Number.isFinite(Number(win.reset_after_seconds)) ? Math.max(0, Number(win.reset_after_seconds)) : null;
  const resetAtSec = Number(win.reset_at);
  const resetAt = Number.isFinite(resetAtSec) && resetAtSec > 0 ? new Date(resetAtSec * 1000).toISOString() : null;
  if (usedPercent == null && limitWindowSeconds == null && resetAt == null) return null;
  return {
    usedPercent,
    remainingPercent,
    limitWindowSeconds,
    resetAfterSeconds,
    resetAt,
  };
}

export function parseWhamUsageSnapshot(data, checkedAt = new Date().toISOString()) {
  if (!data || typeof data !== "object") return null;
  const rateLimit = data.rate_limit && typeof data.rate_limit === "object" ? data.rate_limit : {};
  const primaryWindow = normalizeQuotaWindow(rateLimit.primary_window);
  const secondaryWindow = normalizeQuotaWindow(rateLimit.secondary_window);
  const codeReviewRateLimit = data.code_review_rate_limit && typeof data.code_review_rate_limit === "object"
    ? {
        allowed: typeof data.code_review_rate_limit.allowed === "boolean" ? data.code_review_rate_limit.allowed : null,
        limitReached: Boolean(data.code_review_rate_limit.limit_reached),
        primaryWindow: normalizeQuotaWindow(data.code_review_rate_limit.primary_window),
        secondaryWindow: normalizeQuotaWindow(data.code_review_rate_limit.secondary_window),
      }
    : null;
  const additionalLimits = Array.isArray(data.additional_rate_limits)
    ? data.additional_rate_limits
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          limitName: String(item.limit_name || item.metered_feature || "附加额度").trim().slice(0, 80),
          allowed: typeof item.rate_limit?.allowed === "boolean" ? item.rate_limit.allowed : null,
          limitReached: Boolean(item.rate_limit?.limit_reached),
          primaryWindow: normalizeQuotaWindow(item.rate_limit?.primary_window),
          secondaryWindow: normalizeQuotaWindow(item.rate_limit?.secondary_window),
        }))
        .filter((item) => item.primaryWindow || item.secondaryWindow)
    : [];
  const rawCredits = data.credits && typeof data.credits === "object" ? data.credits : null;
  const credits = rawCredits
    ? {
        hasCredits: Boolean(rawCredits.has_credits),
        unlimited: Boolean(rawCredits.unlimited),
        overageLimitReached: Boolean(rawCredits.overage_limit_reached),
        balance: rawCredits.balance == null ? null : String(rawCredits.balance),
      }
    : null;
  const planType = typeof data.plan_type === "string" && data.plan_type.trim()
    ? data.plan_type.trim().toLowerCase()
    : null;
  return {
    planType,
    allowed: typeof rateLimit.allowed === "boolean" ? rateLimit.allowed : null,
    limitReached: Boolean(rateLimit.limit_reached),
    rateLimitReachedType: typeof data.rate_limit_reached_type === "string" ? data.rate_limit_reached_type : null,
    primaryWindow,
    secondaryWindow,
    codeReviewRateLimit: codeReviewRateLimit && (codeReviewRateLimit.primaryWindow || codeReviewRateLimit.secondaryWindow) ? codeReviewRateLimit : null,
    additionalLimits,
    credits,
    checkedAt,
  };
}

export async function fetchChatgptQuota({
  sessionPath,
  outputPath = null,
  expectedEmail = "",
  proxyUrl = null,
  tlsProfile = null,
  now = Date.now,
}) {
  let saved = null;
  try {
    const parsed = JSON.parse(await fs.readFile(sessionPath, "utf8"));
    if (parsed && parsed.version === 1 && Array.isArray(parsed.cookies) && parsed.cookies.length) {
      saved = parsed;
    }
  } catch {}

  let oauthCreds = null;
  if (!saved && outputPath) {
    try {
      const raw = JSON.parse(await fs.readFile(outputPath, "utf8"));
      const creds = raw?.accounts?.[0]?.credentials;
      if (creds && typeof creds.access_token === "string" && creds.access_token.trim()) {
        oauthCreds = {
          accessToken: creds.access_token.trim(),
          accountId: typeof creds.chatgpt_account_id === "string" ? creds.chatgpt_account_id.trim() : "",
        };
      }
    } catch {}
  }

  if (!saved && !oauthCreds) {
    return { ok: false, retryable: false, error: "未找到有效的网页会话或 OAuth 授权文件，请先重新登录或授权" };
  }
  const effectiveProxy = proxyUrl !== undefined ? proxyUrl : (saved?.proxy_url || null);
  const profile = String(tlsProfile || saved?.tls_profile || process.env.TOSUB2_TLS_PROFILE || "chrome146").trim() || "chrome146";
  const identity = browserIdentityForTlsProfile(profile);
  const transport = new TlsFingerprintTransport({ enabled: true, profile, cloudflareSolver: false });
  try {
    await transport.configure(effectiveProxy || null, { force: true });
    let accessToken = "";
    let cookieHeader = "";
    let accountId = "";

    if (saved) {
      cookieHeader = cookieHeaderForUrl(saved.cookies, SESSION_URL, now());
      if (!cookieHeader) {
        return { ok: false, retryable: false, error: "本地会话 Cookie 已过期，请先重新登录" };
      }
      const sessRes = await transport.request("GET", SESSION_URL, {
        timeoutMs: PROBE_TIMEOUT_MS,
        retryRiskControl: false,
        retryProxyConnection: false,
        headers: {
          accept: "application/json",
          "accept-language": identity.acceptLanguage,
          cookie: cookieHeader,
          referer: "https://chatgpt.com/",
          "user-agent": identity.userAgent,
        },
      });
      if (sessRes.status === 401 || sessRes.status === 403) {
        return { ok: false, retryable: false, error: `会话已失效（HTTP ${sessRes.status}），请先重新登录` };
      }
      if (!sessRes.ok) {
        return { ok: false, retryable: sessRes.status >= 500 || sessRes.status === 429, error: `会话校验返回 HTTP ${sessRes.status}` };
      }
      let sessJson = null;
      try { sessJson = await sessRes.json(); } catch {}
      accessToken = typeof sessJson?.accessToken === "string" ? sessJson.accessToken.trim() : "";
      const actualEmail = String(sessJson?.user?.email || "").trim().toLowerCase();
      if (!accessToken) {
        return { ok: false, retryable: false, error: "会话已过期，请先重新登录" };
      }
      if (expectedEmail && actualEmail && actualEmail !== String(expectedEmail).trim().toLowerCase()) {
        return { ok: false, retryable: false, error: "会话邮箱与当前账号不匹配" };
      }
    } else {
      accessToken = oauthCreds.accessToken;
      accountId = oauthCreds.accountId;
    }

    const usageHeaders = {
      accept: "application/json",
      "accept-language": identity.acceptLanguage,
      authorization: `Bearer ${accessToken}`,
      origin: "https://chatgpt.com",
      referer: "https://chatgpt.com/codex/settings/usage",
      "user-agent": identity.userAgent,
    };
    if (cookieHeader) usageHeaders.cookie = cookieHeader;
    if (accountId) usageHeaders["chatgpt-account-id"] = accountId;

    const usageRes = await transport.request("GET", WHAM_USAGE_URL, {
      timeoutMs: PROBE_TIMEOUT_MS,
      retryRiskControl: false,
      retryProxyConnection: false,
      headers: usageHeaders,
    });
    const usageText = await usageRes.text();
    if (usageRes.status === 401 || usageRes.status === 403) {
      return {
        ok: false,
        retryable: false,
        error: oauthCreds
          ? `OAuth 令牌已失效（HTTP ${usageRes.status}），请先点击「重新授权」刷新令牌后再查`
          : `额度接口鉴权失败（HTTP ${usageRes.status}），请重新登录后再查`,
      };
    }
    if (!usageRes.ok) {
      return {
        ok: false,
        retryable: usageRes.status >= 500 || usageRes.status === 429,
        error: `查询账号额度失败（HTTP ${usageRes.status}）`,
      };
    }
    let usageJson = null;
    try { usageJson = JSON.parse(usageText || "{}"); } catch {}
    const quota = parseWhamUsageSnapshot(usageJson, new Date(now()).toISOString());
    if (!quota) {
      return { ok: false, retryable: false, error: "上游未返回有效额度数据" };
    }
    return { ok: true, quota };
  } catch (error) {
    return { ok: false, retryable: true, error: sanitizeKeepaliveError(error?.message || "代理或网络连接失败") };
  } finally {
    await transport.close().catch(() => {});
  }
}

export function createSessionKeepalive({
  jobs,
  autoProxy,
  probeSession = probeChatgptSession,
  fetchBillingPortal = fetchChatgptBillingPortal,
  fetchQuotaFn = fetchChatgptQuota,
  reloginJob,
  saveJobMetadata,
  touch,
  appendJobLog = () => {},
  intervalMs = DEFAULT_KEEPALIVE_INTERVAL_MS,
  jitterMs = DEFAULT_KEEPALIVE_JITTER_MS,
  retryDelayMs = DEFAULT_KEEPALIVE_RETRY_DELAY_MS,
  reloginCooldownMs = DEFAULT_KEEPALIVE_RELOGIN_COOLDOWN_MS,
  concurrency = DEFAULT_KEEPALIVE_CONCURRENCY,
  checkPeriodMs = 60_000,
  now = Date.now,
}) {
  const inFlight = new Set();
  let active = 0;
  let timer = null;
  let stopped = false;

  function nextAt(baseMs, withJitter = true) {
    const jitter = withJitter && jitterMs > 0 ? crypto.randomInt(0, jitterMs + 1) : 0;
    return new Date(now() + baseMs + jitter).toISOString();
  }

  function clampKeepaliveAt(storedIso, lastIso = null) {
    const dueAt = Date.parse(storedIso || "");
    if (!Number.isFinite(dueAt)) return nextAt(intervalMs, true);
    const maxFutureAt = now() + intervalMs + jitterMs;
    const lastAt = Date.parse(lastIso || "");
    if (Number.isFinite(lastAt) && dueAt - lastAt > intervalMs + jitterMs) {
      return new Date(Math.min(dueAt, lastAt + intervalMs)).toISOString();
    }
    if (dueAt > maxFutureAt) return nextAt(intervalMs, true);
    return new Date(dueAt).toISOString();
  }

  function isExportedJob(job) {
    return Boolean(job?.exportedAt || job?.exported || (Array.isArray(job?.nurtureTags) && job.nurtureTags.includes("已导出")));
  }

  function isEligibleForAutoKeepalive(job) {
    if (!job || job.deleted || !job.nurture) return false;
    if (job.halfPriceMode === true || job.halfPriceUsed === true || isExportedJob(job)) return false;
    if (job.status !== "completed" || !job.sessionReady) return false;
    if (job.nurtureStatus === "expired" || job.nurtureStatus === "relogin" || job.nurtureStatus === "stopped") return false;
    const dueAt = Date.parse(job.nurtureNextKeepaliveAt || "");
    if (!Number.isFinite(dueAt)) return true;
    const lastAt = Date.parse(job.nurtureLastKeepaliveAt || job.completedAt || "");
    const effectiveDueAt = Number.isFinite(lastAt) && dueAt - lastAt > intervalMs + jitterMs
      ? lastAt + intervalMs
      : dueAt;
    return now() >= effectiveDueAt;
  }

  function canAutoRelogin(job, { manual = false } = {}) {
    if (!reloginJob) return false;
    if (job.autoRepairBlocked) return false;
    if (!job.password && !job.hasPasswordCredential && !(manual && job.mailApiUrl)) return false;
    if (manual) return true;
    if (isExportedJob(job) || job.nurtureStatus === "stopped") return false;
    if (job.autoRetryPaused) return false;
    const lastRelogin = Date.parse(job.nurtureLastAutoReloginAt || "");
    if (Number.isFinite(lastRelogin) && now() - lastRelogin < reloginCooldownMs) return false;
    return true;
  }

  async function readSavedProxy(sessionPath) {
    try {
      const saved = JSON.parse(await fs.readFile(sessionPath, "utf8"));
      return {
        proxyUrl: typeof saved?.proxy_url === "string" && saved.proxy_url.trim() ? saved.proxy_url.trim() : null,
        tlsProfile: typeof saved?.tls_profile === "string" && saved.tls_profile.trim() ? saved.tls_profile.trim() : null,
      };
    } catch {
      return { proxyUrl: null, tlsProfile: null };
    }
  }

  async function runJob(job, { manual = false } = {}) {
    if (!job || job.deleted || !job.nurture) return { ok: false, skipped: true, reason: "非养号任务" };
    if (!manual && job.nurtureStatus === "stopped") {
      job.nurtureNextKeepaliveAt = null;
      return { ok: false, skipped: true, status: "stopped", reason: "该账号已停止保活" };
    }
    if (job.status !== "completed" || !job.sessionReady) return { ok: false, skipped: true, reason: "账号尚未完成网页登录" };
    if (inFlight.has(job.id)) return { ok: false, skipped: true, reason: "保活同步正在进行中" };

    inFlight.add(job.id);
    active += 1;
    try {
      const savedMeta = await readSavedProxy(job.sessionPath);
      const hasCustomProxy = Boolean(job.proxyUrl);
      const initialProxy = hasCustomProxy ? job.proxyUrl : (savedMeta.proxyUrl || job.activeProxyUrl || null);

      let result = await probeSession({
        sessionPath: job.sessionPath,
        expectedEmail: job.email,
        proxyUrl: initialProxy,
        tlsProfile: savedMeta.tlsProfile,
        now,
      });

      // Only 711Proxy auto-proxy accounts fall back to a fresh same-region IP on connection errors.
      if (!result.ok && result.retryable && !hasCustomProxy && autoProxy?.isEnabled?.()) {
        const targetRegion = job.proxyCountry || autoProxy.getRegion?.() || "JP";
        const fallbackProxy = autoProxy.resolveProxyUrl(targetRegion);
        if (fallbackProxy && fallbackProxy !== initialProxy) {
          appendJobLog(
            job,
            `[keepalive] 原代理连接异常（${sanitizeKeepaliveError(result.error)}），正在使用同地区（${targetRegion}）新 IP 重试保活。\n`,
          );
          result = await probeSession({
            sessionPath: job.sessionPath,
            expectedEmail: job.email,
            proxyUrl: fallbackProxy,
            tlsProfile: savedMeta.tlsProfile,
            now,
          });
        }
      }

      if (job.deleted || !job.nurture) return { ok: false, skipped: true };

      const timestamp = new Date(now()).toISOString();
      if (result.ok) {
        job.nurtureStatus = "alive";
        job.nurtureLastKeepaliveAt = timestamp;
        job.nurtureNextKeepaliveAt = nextAt(intervalMs, true);
        job.nurtureKeepaliveCount = Number(job.nurtureKeepaliveCount || 0) + 1;
        if (result.subscription) job.nurtureSubscription = result.subscription;
        job.nurtureLastError = null;
        if (result.proxyUrl) {
          job.activeProxyUrl = result.proxyUrl;
          job.proxyProtected = true;
        }
        if (result.proxyIp) job.proxyIp = result.proxyIp;
        if (result.proxyCountry) job.proxyCountry = result.proxyCountry;
        appendJobLog(
          job,
          `[keepalive] 会话保活成功（累计 ${job.nurtureKeepaliveCount} 次${result.proxyIp ? `，出口 ${result.proxyIp}${result.proxyCountry ? ` · ${result.proxyCountry}` : ""}` : ""}）。\n`,
        );
        touch(job);
        await saveJobMetadata(job);
        return { ok: true, status: "alive" };
      }

      if (result.expired) {
        if (!manual && isExportedJob(job)) {
          job.nurtureStatus = "stopped";
          job.nurtureNextKeepaliveAt = null;
          job.nurtureLastError = null;
          appendJobLog(job, "[keepalive] 已导出账号当前会话已失效，已自动停止保活且不再重登。\n");
          touch(job);
          await saveJobMetadata(job);
          return { ok: false, status: "stopped", reason: "已导出账号当前会话已失效，已停止保活" };
        }
        if (!result.banned && canAutoRelogin(job, { manual })) {
          job.nurtureStatus = "relogin";
          job.nurtureLastAutoReloginAt = timestamp;
          job.nurtureNextKeepaliveAt = null;
          job.nurtureLastError = `${sanitizeKeepaliveError(result.error)}；正在后台自动使用密码与 2FA 重新登录`;
          appendJobLog(job, `[keepalive] ${job.nurtureLastError}。\n`);
          touch(job);
          await saveJobMetadata(job);
          try {
            await reloginJob(job);
            return { ok: false, reloginStarted: true, status: "relogin" };
          } catch (reloginError) {
            job.nurtureStatus = "expired";
            job.nurtureLastError = `会话已失效，自动重登启动失败：${sanitizeKeepaliveError(reloginError?.message)}`;
            touch(job);
            await saveJobMetadata(job);
            return { ok: false, status: "expired", error: job.nurtureLastError };
          }
        }
        job.nurtureStatus = "expired";
        job.nurtureNextKeepaliveAt = null;
        job.nurtureLastError = sanitizeKeepaliveError(result.error || "会话已失效，请重新登录");
        appendJobLog(job, `[keepalive] 会话已失效：${job.nurtureLastError}（未满足自动重登条件，等待人工处理）。\n`);
        touch(job);
        await saveJobMetadata(job);
        return { ok: false, status: "expired", error: job.nurtureLastError };
      }

      // Transient network/proxy error: keepalive retries after retryDelayMs without marking expired.
      const retryMinutes = Math.max(1, Math.round(retryDelayMs / 60_000));
      job.nurtureStatus = job.nurtureStatus === "alive" ? "alive" : "error";
      job.nurtureLastError = sanitizeKeepaliveError(result.error || "保活请求暂时失败，稍后重试");
      job.nurtureNextKeepaliveAt = nextAt(retryDelayMs, false);
      appendJobLog(job, `[keepalive] 本次保活暂未成功：${job.nurtureLastError}，将在 ${retryMinutes} 分钟后重试。\n`);
      touch(job);
      await saveJobMetadata(job);
      return { ok: false, retryable: true, status: job.nurtureStatus, error: job.nurtureLastError };
    } finally {
      inFlight.delete(job.id);
      active = Math.max(0, active - 1);
    }
  }

  async function tick() {
    if (stopped) return;
    const dueJobs = [];
    for (const job of jobs.values()) {
      if (inFlight.has(job.id)) continue;
      if (isEligibleForAutoKeepalive(job)) dueJobs.push(job);
    }
    dueJobs.sort((a, b) => (Date.parse(a.nurtureNextKeepaliveAt || 0) || 0) - (Date.parse(b.nurtureNextKeepaliveAt || 0) || 0));
    const availableSlots = Math.max(0, concurrency - active);
    const batch = dueJobs.slice(0, availableSlots);
    await Promise.all(batch.map((job) => runJob(job, { manual: false }).catch(() => {})));
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(async () => {
      await tick();
      schedule();
    }, checkPeriodMs);
    timer.unref?.();
  }

  async function refreshSubscription(job) {
    if (!job || job.deleted) return { ok: false, skipped: true, error: "账号不存在或已删除" };
    if (!job.sessionReady || !job.sessionPath) return { ok: false, skipped: true, error: "账号尚未完成网页登录" };
    if (inFlight.has(job.id)) return { ok: false, skipped: true, error: "该账号正在同步中" };
    inFlight.add(job.id);
    try {
      const savedMeta = await readSavedProxy(job.sessionPath);
      const hasCustomProxy = Boolean(job.proxyUrl);
      const initialProxy = hasCustomProxy ? job.proxyUrl : (savedMeta.proxyUrl || job.activeProxyUrl || null);
      let result = await probeSession({
        sessionPath: job.sessionPath,
        expectedEmail: job.email,
        proxyUrl: initialProxy,
        tlsProfile: savedMeta.tlsProfile,
        now,
      });
      if (!result.ok && result.retryable && !hasCustomProxy && autoProxy?.isEnabled?.()) {
        const targetRegion = job.proxyCountry || autoProxy.getRegion?.() || "JP";
        const fallbackProxy = autoProxy.resolveProxyUrl?.(targetRegion);
        if (fallbackProxy && fallbackProxy !== initialProxy) {
          result = await probeSession({
            sessionPath: job.sessionPath,
            expectedEmail: job.email,
            proxyUrl: fallbackProxy,
            tlsProfile: savedMeta.tlsProfile,
            now,
          });
        }
      }
      if (!result.ok) {
        return { ok: false, error: sanitizeKeepaliveError(result.error || "刷新订阅信息失败") };
      }
      if (result.proxyIp) job.proxyIp = result.proxyIp;
      if (result.proxyCountry) job.proxyCountry = result.proxyCountry;
      if (result.subscription) {
        job.nurtureSubscription = result.subscription;
        touch(job);
        await saveJobMetadata(job);
        return { ok: true, subscription: result.subscription };
      }
      return { ok: false, error: "上游暂未返回订阅信息，请稍后重试" };
    } finally {
      inFlight.delete(job.id);
    }
  }

  async function openBillingPortal(job) {
    if (!job || job.deleted || !job.sessionReady) return { ok: false, error: "账号尚未完成网页登录" };
    const savedMeta = await readSavedProxy(job.sessionPath);
    const hasCustomProxy = Boolean(job.proxyUrl);
    const initialProxy = hasCustomProxy ? job.proxyUrl : (savedMeta.proxyUrl || job.activeProxyUrl || null);
    let result = await fetchBillingPortal({
      sessionPath: job.sessionPath,
      expectedEmail: job.email,
      proxyUrl: initialProxy,
      tlsProfile: savedMeta.tlsProfile,
      now,
    });
    if (!result.ok && result.retryable && !hasCustomProxy && autoProxy?.isEnabled?.()) {
      const targetRegion = job.proxyCountry || autoProxy.getRegion?.() || "JP";
      const fallbackProxy = autoProxy.resolveProxyUrl?.(targetRegion);
      if (fallbackProxy && fallbackProxy !== initialProxy) {
        result = await fetchBillingPortal({
          sessionPath: job.sessionPath,
          expectedEmail: job.email,
          proxyUrl: fallbackProxy,
          tlsProfile: savedMeta.tlsProfile,
          now,
        });
      }
    }
    return result;
  }

  async function fetchQuota(job) {
    if (!job || job.deleted || (!job.sessionReady && !job.resultSaved)) return { ok: false, error: "账号尚未完成网页登录或 OAuth 授权" };
    const savedMeta = job.sessionReady ? await readSavedProxy(job.sessionPath) : { proxyUrl: null, tlsProfile: null };
    const hasCustomProxy = Boolean(job.proxyUrl);
    const initialProxy = hasCustomProxy
      ? job.proxyUrl
      : (savedMeta.proxyUrl || job.activeProxyUrl || (autoProxy?.isEnabled?.() ? autoProxy.resolveProxyUrl?.(job.proxyCountry || autoProxy.getRegion?.() || "US") : null) || null);
    let result = await fetchQuotaFn({
      sessionPath: job.sessionPath,
      outputPath: job.outputPath,
      expectedEmail: job.email,
      proxyUrl: initialProxy,
      tlsProfile: savedMeta.tlsProfile,
      now,
    });
    if (!result.ok && result.retryable && !hasCustomProxy && autoProxy?.isEnabled?.()) {
      const targetRegion = job.proxyCountry || autoProxy.getRegion?.() || "JP";
      const fallbackProxy = autoProxy.resolveProxyUrl?.(targetRegion);
      if (fallbackProxy && fallbackProxy !== initialProxy) {
        result = await fetchQuotaFn({
          sessionPath: job.sessionPath,
          outputPath: job.outputPath,
          expectedEmail: job.email,
          proxyUrl: fallbackProxy,
          tlsProfile: savedMeta.tlsProfile,
          now,
        });
      }
    }
    return result;
  }

  return {
    start() {
      if (stopped || timer) return;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    tick,
    trigger: (job) => runJob(job, { manual: true }),
    refreshSubscription,
    openBillingPortal,
    fetchQuota,
    isInFlight: (jobId) => inFlight.has(jobId),
    nextKeepaliveAt: () => nextAt(intervalMs, true),
    clampKeepaliveAt,
  };
}
