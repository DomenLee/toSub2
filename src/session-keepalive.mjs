import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { browserIdentityForTlsProfile, TlsFingerprintTransport } from "./tls-transport.mjs";

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 60 * 60_000;
export const DEFAULT_KEEPALIVE_JITTER_MS = 5 * 60_000;
export const DEFAULT_KEEPALIVE_RETRY_DELAY_MS = 15 * 60_000;
export const DEFAULT_KEEPALIVE_CONCURRENCY = 2;
export const DEFAULT_KEEPALIVE_RELOGIN_COOLDOWN_MS = 24 * 60 * 60_000;

const SESSION_URL = "https://chatgpt.com/api/auth/session";
const PROBE_TIMEOUT_MS = 25_000;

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

export function createSessionKeepalive({
  jobs,
  autoProxy,
  probeSession = probeChatgptSession,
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
    if (isExportedJob(job)) return false;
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

  function canAutoRelogin(job) {
    if (!reloginJob) return false;
    if (isExportedJob(job) || job.nurtureStatus === "stopped") return false;
    if (job.autoRetryPaused || job.autoRepairBlocked) return false;
    if (!job.password && !job.hasPasswordCredential) return false;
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
    if (isExportedJob(job) || job.nurtureStatus === "stopped") {
      job.nurtureStatus = "stopped";
      job.nurtureNextKeepaliveAt = null;
      job.nurtureLastError = null;
      touch(job);
      await saveJobMetadata(job);
      return { ok: false, skipped: true, status: "stopped", reason: "账号已导出，已停止保活" };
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
        if (canAutoRelogin(job)) {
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
    isInFlight: (jobId) => inFlight.has(jobId),
    nextKeepaliveAt: () => nextAt(intervalMs, true),
    clampKeepaliveAt,
  };
}
